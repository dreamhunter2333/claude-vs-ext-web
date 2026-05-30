/**
 * ProjectStore: per-project disk operations and sidecar metadata.
 *
 * Owns everything that talks to ~/.claude/projects/<encoded>/ — session JSONL
 * discovery/loading, custom titles, hidden sessions, forking. Kept separate
 * from SessionManager so the runtime (process + ws + lifecycle) does not
 * concern itself with file IO.
 *
 * Caches: listDiskSessions and extractSessionSummary results are memoized
 * against file mtime to make repeated UI polling cheap.
 */

import { v4 as uuid } from "uuid";
import {
  readdirSync,
  statSync,
  readFileSync,
  openSync,
  readSync,
  closeSync,
  createReadStream,
  writeFileSync,
  existsSync,
  mkdirSync,
  renameSync,
} from "fs";
import { createInterface } from "readline";
import { readdir, rename } from "fs/promises";
import { join, normalize, relative } from "path";
import { homedir } from "os";
import { once } from "events";

export interface DiskSessionEntry {
  id: string;
  lastModified: number;
  fileSize: number;
  summary: string | null;
  gitBranch: string | null;
  isCurrentWorkspace: boolean;
}

export interface ProjectMeta {
  hidden: string[];
  titles: Record<string, string>;
}

interface CachedListing {
  dirMtime: number;
  entries: DiskSessionEntry[];
  cachedAt: number;
}

interface CachedSummary {
  fileMtime: number;
  summary: string | null;
}

const LIST_TTL_MS = 5_000;
const HEAD_READ_BYTES = 8_192;
const SUMMARY_MAX_LEN = 200;
const ENCODED_PREFIX_LIMIT = 200;
const SESSION_ID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const LIST_CACHE_MAX = 200;
const SUMMARY_CACHE_MAX = 1_000;

/** Bounded Map that drops the oldest insertion when over capacity (FIFO/LRU-ish). */
function lruSet<K, V>(map: Map<K, V>, key: K, value: V, max: number): void {
  if (map.has(key)) map.delete(key);
  map.set(key, value);
  if (map.size > max) {
    const oldest = map.keys().next().value;
    if (oldest !== undefined) map.delete(oldest);
  }
}

export class ProjectStore {
  private listCache = new Map<string, CachedListing>(); // key: projectDir
  private summaryCache = new Map<string, CachedSummary>(); // key: filePath

  constructor(private projectsRoot: string = join(homedir(), ".claude", "projects")) {}

  /** List visible sessions for a project, applying custom titles and hide list. */
  listDiskSessions(projectPath: string): DiskSessionEntry[] {
    try {
      const projectDir = this.findProjectDir(this.encodeProjectPath(projectPath));
      if (!projectDir) return [];

      const dirStat = this.safeStat(projectDir);
      const dirMtime = dirStat?.mtime.getTime() ?? 0;

      const cached = this.listCache.get(projectDir);
      if (cached && cached.dirMtime === dirMtime && Date.now() - cached.cachedAt < LIST_TTL_MS) {
        return cached.entries;
      }

      const meta = this.readProjectMeta(projectDir);
      const hidden = new Set(meta.hidden);

      const sessions: DiskSessionEntry[] = [];
      let files: string[];
      try {
        files = readdirSync(projectDir);
      } catch {
        return [];
      }

      for (const file of files) {
        if (!file.endsWith(".jsonl")) continue;
        const sessionId = file.slice(0, -6);
        if (!SESSION_ID_RE.test(sessionId)) continue;
        if (hidden.has(sessionId)) continue;

        const filePath = join(projectDir, file);
        const stat = this.safeStat(filePath);
        if (!stat || stat.size === 0) continue;

        const customTitle = meta.titles[sessionId];
        const summary = customTitle ?? this.extractSessionSummary(filePath, stat.size, stat.mtime.getTime());

        sessions.push({
          id: sessionId,
          lastModified: stat.mtime.getTime(),
          fileSize: stat.size,
          summary,
          gitBranch: null,
          isCurrentWorkspace: true,
        });
      }

      sessions.sort((a, b) => b.lastModified - a.lastModified);
      this.listCache.set(projectDir, { dirMtime, entries: sessions, cachedAt: Date.now() });
      // LRU bound: drop oldest when above LIST_CACHE_MAX.
      if (this.listCache.size > LIST_CACHE_MAX) {
        const oldest = this.listCache.keys().next().value;
        if (oldest !== undefined && oldest !== projectDir) this.listCache.delete(oldest);
      }
      return sessions;
    } catch {
      return [];
    }
  }

  /** Soft-delete: hide a sessionId from disk listings. */
  hideSession(projectPath: string, sessionId: string): boolean {
    const projectDir = this.resolveProjectDir(projectPath);
    if (!projectDir) return false;
    const meta = this.readProjectMeta(projectDir);
    if (!meta.hidden.includes(sessionId)) {
      meta.hidden.push(sessionId);
      this.writeProjectMeta(projectDir, meta);
      this.listCache.delete(projectDir);
    }
    return true;
  }

  /** Persist a custom title. onlyIfNoCustomTitle skips when user has already named the session. */
  setSessionTitle(projectPath: string, sessionId: string, title: string, onlyIfNoCustomTitle?: boolean): boolean {
    const projectDir = this.resolveProjectDir(projectPath);
    if (!projectDir) return false;
    const meta = this.readProjectMeta(projectDir);
    if (onlyIfNoCustomTitle && meta.titles[sessionId]) return false;
    meta.titles[sessionId] = title;
    this.writeProjectMeta(projectDir, meta);
    this.listCache.delete(projectDir);
    return true;
  }

  getSessionTitle(projectPath: string, sessionId: string): string | null {
    const projectDir = this.resolveProjectDir(projectPath);
    if (!projectDir) return null;
    return this.readProjectMeta(projectDir).titles[sessionId] || null;
  }

  /**
   * Build a new transcript jsonl from the source session up to (and including)
   * anchorMessageUuid. Mirrors vendor's transcript reconstruction:
   * - Drops `isMeta`, `isSidechain`, `teamName` entries (those are private to the
   *   original session and would confuse vendor's transcript renderer).
   * - Rewrites each line's `sessionId` to the new id so resume routes correctly.
   * - Generates fresh per-line uuids and remaps `parentUuid` to keep the chain
   *   internally consistent (but preserves the anchor message's content).
   * - Writes via tmp + rename for atomicity.
   */
  async forkSession(projectPath: string, sourceSessionId: string, anchorMessageUuid?: string): Promise<string | null> {
    const projectDir = this.resolveProjectDir(projectPath);
    if (!projectDir) return null;
    const sourcePath = join(projectDir, `${sourceSessionId}.jsonl`);
    if (!existsSync(sourcePath)) return null;

    const newId = uuid();
    const destPath = join(projectDir, `${newId}.jsonl`);
    const tmpPath = `${destPath}.tmp`;

    // Stream the source twice: pass 1 builds the uuid remap (and detects the
    // anchor); pass 2 rewrites lines into the tmp file. Avoids reading the whole
    // file into memory at once. The uuidMap still holds one short string pair
    // per message, so peak memory is O(message count), not fully constant —
    // but far below the old readFileSync + split/filter (~3-4x file size).
    const streamLines = (onLine: (obj: Record<string, any>) => "stop" | void) => new Promise<void>((resolve, reject) => {
      const rl = createInterface({ input: createReadStream(sourcePath, { encoding: "utf-8" }) });
      let stopped = false;
      rl.on("line", (line) => {
        if (stopped || !line.trim()) return;
        let obj: Record<string, any>;
        try { obj = JSON.parse(line); } catch { return; }
        if (obj.isMeta || obj.isSidechain || obj.teamName) return;
        if (onLine(obj) === "stop") {
          stopped = true;
          rl.close();
        }
      });
      rl.on("close", () => resolve());
      rl.on("error", reject);
    });

    try {
      const uuidMap = new Map<string, string>();
      let hitAnchor = false;
      await streamLines((obj) => {
        if (obj.uuid) uuidMap.set(obj.uuid, uuid());
        if (anchorMessageUuid && obj.uuid === anchorMessageUuid) {
          hitAnchor = true;
          return "stop";
        }
      });
      if (anchorMessageUuid && !hitAnchor) {
        console.error(`[forkSession] anchor uuid ${anchorMessageUuid} not found in ${sourceSessionId}`);
        return null;
      }

      // Pass 2: rewrite into tmp, honoring writable backpressure. When
      // out.write() reports a full buffer we pause the reader and resume on
      // drain, so a huge session can't balloon the write buffer in memory.
      const { createWriteStream } = await import("fs");
      const out = createWriteStream(tmpPath, { encoding: "utf-8" });
      await new Promise<void>((resolve, reject) => {
        const rl = createInterface({ input: createReadStream(sourcePath, { encoding: "utf-8" }) });
        let stopped = false;
        let draining = false;
        const finish = (err?: Error) => {
          if (err) { reject(err); return; }
          out.end((e?: Error | null) => e ? reject(e) : resolve());
        };
        out.on("error", finish);
        rl.on("line", (line) => {
          if (stopped || !line.trim()) return;
          let obj: Record<string, any>;
          try { obj = JSON.parse(line); } catch { return; }
          if (obj.isMeta || obj.isSidechain || obj.teamName) return;

          const copy: Record<string, any> = { ...obj };
          copy.sessionId = newId;
          if (typeof obj.uuid === "string") {
            const fresh = uuidMap.get(obj.uuid);
            if (fresh) copy.uuid = fresh;
          }
          if (typeof obj.parentUuid === "string") {
            copy.parentUuid = uuidMap.get(obj.parentUuid) ?? null;
          }
          const ok = out.write(JSON.stringify(copy) + "\n");
          if (anchorMessageUuid && obj.uuid === anchorMessageUuid) {
            stopped = true;
            rl.close();
            return;
          }
          // Backpressure: pause until drain. readline may emit a few already-
          // buffered lines after pause(), so guard with `draining` to register
          // exactly one drain listener per pause cycle (avoids leak warnings).
          if (!ok && !draining) {
            draining = true;
            rl.pause();
            once(out, "drain").then(() => { draining = false; rl.resume(); }).catch(finish);
          }
        });
        rl.on("close", () => finish());
        rl.on("error", finish);
      });

      await rename(tmpPath, destPath);
      this.listCache.delete(projectDir);
      return newId;
    } catch (err) {
      console.error(`[forkSession] failed:`, err);
      return null;
    }
  }

  /** Load user/assistant messages from a session JSONL, formatted as the webview expects. */
  loadSessionMessages(projectPath: string, sessionId: string): Array<Record<string, unknown>> {
    try {
      const projectDir = this.findProjectDir(this.encodeProjectPath(projectPath));
      if (!projectDir) return [];
      const filePath = join(projectDir, `${sessionId}.jsonl`);
      const content = readFileSync(filePath, "utf-8");
      const lines = content.split("\n").filter((l) => l.trim());

      const messages: Array<Record<string, unknown>> = [];
      for (const line of lines) {
        try {
          const obj = JSON.parse(line);
          if (obj.type !== "user" && obj.type !== "assistant") continue;
          if (obj.isMeta || obj.isSidechain || obj.teamName) continue;
          messages.push({
            type: obj.type,
            uuid: obj.uuid,
            session_id: obj.sessionId,
            message: obj.message,
            parent_tool_use_id: null,
            timestamp: obj.timestamp,
          });
        } catch {
          // skip unparseable lines
        }
      }
      return messages;
    } catch {
      return [];
    }
  }

  // ---- internals ----

  private safeStat(p: string) {
    try { return statSync(p); } catch { return null; }
  }

  private resolveProjectDir(projectPath: string): string | null {
    const encoded = this.encodeProjectPath(projectPath);
    const dir = this.findProjectDir(encoded);
    if (dir) return dir;
    const fallback = join(this.projectsRoot, encoded);
    try {
      mkdirSync(fallback, { recursive: true });
      return fallback;
    } catch {
      return null;
    }
  }

  private readProjectMeta(projectDir: string): ProjectMeta {
    const metaPath = join(projectDir, ".web-cc-meta.json");
    try {
      const raw = readFileSync(metaPath, "utf-8");
      const obj = JSON.parse(raw);
      return {
        hidden: Array.isArray(obj.hidden) ? obj.hidden : [],
        titles: obj.titles && typeof obj.titles === "object" ? obj.titles : {},
      };
    } catch {
      return { hidden: [], titles: {} };
    }
  }

  private writeProjectMeta(projectDir: string, meta: ProjectMeta): void {
    const metaPath = join(projectDir, ".web-cc-meta.json");
    const tmpPath = `${metaPath}.tmp`;
    try {
      // Atomic: write to tmp + rename so a crash mid-write can't leave a
      // half-written meta file. On POSIX rename is atomic within the same fs.
      writeFileSync(tmpPath, JSON.stringify(meta, null, 2), "utf-8");
      renameSync(tmpPath, metaPath);
    } catch (err) {
      console.error(`[writeProjectMeta] failed:`, err);
    }
  }

  /** Mirrors claude.exe's project-path encoding: non-alnum -> "-". */
  private encodeProjectPath(projectPath: string): string {
    return normalize(projectPath).replace(/[^a-zA-Z0-9]/g, "-");
  }

  private findProjectDir(encoded: string): string | null {
    try {
      const exactPath = join(this.projectsRoot, encoded);
      try {
        readdirSync(exactPath);
        return exactPath;
      } catch {
        // Long paths get truncated + suffixed by claude.exe; prefix-match.
        if (encoded.length <= ENCODED_PREFIX_LIMIT) return null;
        const prefix = encoded.slice(0, ENCODED_PREFIX_LIMIT);
        const dirs = readdirSync(this.projectsRoot, { withFileTypes: true });
        for (const d of dirs) {
          if (d.isDirectory() && d.name.startsWith(prefix + "-")) {
            return join(this.projectsRoot, d.name);
          }
        }
        return null;
      }
    } catch {
      return null;
    }
  }

  /** Cached against (filePath, mtime). Reads only the first HEAD_READ_BYTES. */
  private extractSessionSummary(filePath: string, fileSize: number, mtime: number): string | null {
    const cached = this.summaryCache.get(filePath);
    if (cached && cached.fileMtime === mtime) return cached.summary;

    const summary = this.readSummaryFromHead(filePath, fileSize);
    lruSet(this.summaryCache, filePath, { fileMtime: mtime, summary }, SUMMARY_CACHE_MAX);
    return summary;
  }

  private readSummaryFromHead(filePath: string, fileSize: number): string | null {
    try {
      const buf = Buffer.alloc(Math.min(HEAD_READ_BYTES, fileSize));
      const fd = openSync(filePath, "r");
      try {
        const bytesRead = readSync(fd, buf, 0, buf.length, 0);
        if (bytesRead === 0) return null;
        const head = buf.toString("utf-8", 0, bytesRead);
        for (const line of head.split("\n")) {
          if (!line.trim()) continue;
          const text = this.tryExtractText(line);
          if (text) return text.length > SUMMARY_MAX_LEN ? text.slice(0, SUMMARY_MAX_LEN) + "…" : text;
        }
        return null;
      } finally {
        closeSync(fd);
      }
    } catch {
      return null;
    }
  }

  private tryExtractText(line: string): string | null {
    try {
      const obj = JSON.parse(line);
      if (obj.type === "user" && obj.message) {
        const content = obj.message.content;
        if (typeof content === "string") return content;
        if (Array.isArray(content)) {
          for (const part of content) {
            if (part.type === "text" && typeof part.text === "string") {
              const text = part.text.replace(/\n/g, " ").trim();
              if (text) return text;
            }
          }
        }
      }
      if (obj.type === "queue-operation" && obj.content) {
        const text = String(obj.content).replace(/\n/g, " ").trim();
        if (text) return text;
      }
    } catch {
      // skip
    }
    return null;
  }

  // ---- @-mention file search ----

  /**
   * Walk projectDir up to maxDepth, returning entries whose basename or relative
   * path matches `pattern` (case-insensitive substring). Skips common build /
   * dependency directories. Caller-supplied pattern is the only user input here;
   * we always resolve paths through `relative()` so escape via "../" cannot
   * leak names from outside projectDir into the result set.
   */
  async listProjectFiles(
    projectDir: string,
    pattern: string,
    maxDepth = 4,
    maxFiles = 200,
  ): Promise<Array<{ path: string; name: string; type: "file" | "directory" }>> {
    const results: Array<{ path: string; name: string; type: "file" | "directory" }> = [];
    const ignoreDirs = new Set([
      "node_modules", ".git", ".svn", ".hg", "dist", "build", ".next",
      "__pycache__", ".venv", "venv", ".cache", "coverage",
    ]);
    const lowerPattern = pattern.toLowerCase();

    const walk = async (dir: string, depth: number) => {
      if (depth > maxDepth || results.length >= maxFiles) return;
      let entries;
      try {
        entries = await readdir(dir, { withFileTypes: true });
      } catch {
        return;
      }
      for (const entry of entries) {
        if (results.length >= maxFiles) break;
        if (entry.name.startsWith(".") && entry.name !== ".claude") continue;
        if (ignoreDirs.has(entry.name)) continue;
        const relPath = relative(projectDir, join(dir, entry.name));
        const isDir = entry.isDirectory();
        if (!lowerPattern || entry.name.toLowerCase().includes(lowerPattern) || relPath.toLowerCase().includes(lowerPattern)) {
          results.push({ path: relPath, name: entry.name, type: isDir ? "directory" : "file" });
        }
        if (isDir) await walk(join(dir, entry.name), depth + 1);
      }
    };

    await walk(projectDir, 0);
    return results;
  }
}
