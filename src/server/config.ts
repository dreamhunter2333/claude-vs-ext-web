import { readFileSync, writeFileSync, existsSync, statSync } from "fs";
import { join, dirname } from "path";
import { fileURLToPath } from "url";
import { execSync } from "child_process";
import { homedir } from "os";

const __dirname = dirname(fileURLToPath(import.meta.url));
const PROJECT_ROOT = join(__dirname, "../..");
const CONFIG_PATH = join(PROJECT_ROOT, "config.json");

// Vendor directory containing the copied Claude Code extension
const VENDOR_EXTENSION_PATH = join(PROJECT_ROOT, "vendor/claude-code");
const VENDOR_BINARY_NAME = process.platform === "win32" ? "claude.exe" : "claude";
const VENDOR_BINARY_PATH = join(VENDOR_EXTENSION_PATH, "resources/native-binary", VENDOR_BINARY_NAME);

// If vendor binary doesn't exist or isn't executable on this platform, fall back to system claude
function resolveClaudeBinaryPath(): string {
  try {
    if (existsSync(VENDOR_BINARY_PATH)) {
      // Check if it's actually runnable (e.g. not a macOS binary on Linux)
      execSync(`"${VENDOR_BINARY_PATH}" --version`, { timeout: 5000, stdio: "ignore" });
      return VENDOR_BINARY_PATH;
    }
  } catch {
    // vendor binary not usable
  }
  // Fall back to system PATH
  try {
    const systemPath = execSync("which claude", { timeout: 5000, encoding: "utf-8" }).trim();
    if (systemPath) return systemPath;
  } catch {}
  // Last resort: hope "claude" is on PATH at runtime
  return "claude";
}

export interface Config {
  port: number;
  projects: {
    roots: string[];
    manual: string[];
    scanDepth: number;
  };
  defaults: {
    permissionMode: string;
    model: string;
    /** "off" | "default_on" — sent to claude.exe via set_max_thinking_tokens after spawn. */
    thinkingLevel: string;
    /** "low" | "medium" | "high" | "xhigh" — passed as --effort at spawn. Empty string disables. */
    effort: string;
  };
  // Computed from vendor directory, not stored in config.json
  readonly extensionPath: string;
  readonly claudeBinaryPath: string;
}

interface StoredConfig {
  port: number;
  projects: {
    roots: string[];
    manual: string[];
    scanDepth: number;
  };
  defaults: {
    permissionMode: string;
    model: string;
    thinkingLevel: string;
    effort: string;
  };
}

const DEFAULT_STORED_CONFIG: StoredConfig = {
  port: 7860,
  projects: { roots: [], manual: [], scanDepth: 1 },
  defaults: {
    // Empty string means "do not override" — claude.exe falls back to
    // ~/.claude/settings.json, then <cwd>/.claude/settings.json. Set a value
    // here only when you want server-wide enforcement.
    permissionMode: "",
    model: "",
    thinkingLevel: "",
    effort: "",
  },
};

let cachedConfig: Config | null = null;

const RESOLVED_BINARY_PATH = resolveClaudeBinaryPath();

function toConfig(stored: StoredConfig): Config {
  return {
    ...stored,
    extensionPath: VENDOR_EXTENSION_PATH,
    claudeBinaryPath: RESOLVED_BINARY_PATH,
  };
}

export function getConfig(): Config {
  if (cachedConfig) return cachedConfig;
  if (!existsSync(CONFIG_PATH)) {
    writeFileSync(CONFIG_PATH, JSON.stringify(DEFAULT_STORED_CONFIG, null, 2));
    cachedConfig = toConfig(DEFAULT_STORED_CONFIG);
    return cachedConfig;
  }
  const raw = readFileSync(CONFIG_PATH, "utf-8");
  const parsed = JSON.parse(raw);
  // Deep-merge defaults block so a stale config.json still gets new keys
  // (thinkingLevel / effort) at their defaults.
  const stored: StoredConfig = {
    ...DEFAULT_STORED_CONFIG,
    ...parsed,
    defaults: { ...DEFAULT_STORED_CONFIG.defaults, ...(parsed.defaults || {}) },
    projects: { ...DEFAULT_STORED_CONFIG.projects, ...(parsed.projects || {}) },
  };
  cachedConfig = toConfig(stored);
  return cachedConfig;
}

/**
 * Cache parsed settings.json by path, invalidated on mtime change. resolveDefault
 * is on the init/reconnect hot path and was re-reading both <cwd>/.claude and
 * ~/.claude settings.json synchronously on every call (up to 8 reads per init
 * request). Caching collapses that to a stat() per call after the first parse.
 */
interface CachedSettings {
  mtimeMs: number;
  parsed: any;
}
const settingsCache = new Map<string, CachedSettings>();

/** Read + parse a settings.json with mtime-keyed caching. Returns null if absent/unreadable. */
function readSettingsCached(path: string): any {
  let mtimeMs: number;
  try {
    mtimeMs = statSync(path).mtimeMs;
  } catch {
    settingsCache.delete(path);
    return null;
  }
  const hit = settingsCache.get(path);
  if (hit && hit.mtimeMs === mtimeMs) return hit.parsed;
  try {
    const parsed = JSON.parse(readFileSync(path, "utf-8"));
    settingsCache.set(path, { mtimeMs, parsed });
    return parsed;
  } catch {
    settingsCache.delete(path);
    return null;
  }
}

/**
 * Resolve the effective default for a single setting:
 *   1. server config.json `defaults.<key>` (if non-empty)
 *   2. <cwd>/.claude/settings.json
 *   3. ~/.claude/settings.json
 *   4. fallback
 *
 * Matches the "config overrides only when explicitly set" strategy: leave
 * config.json defaults blank and claude.exe (and us) will read user settings.
 */
export function resolveDefault(
  key: "model" | "permissionMode" | "thinkingLevel" | "effort",
  cwd?: string,
  fallback = "",
): string {
  const cfg = getConfig().defaults[key];
  if (cfg) return cfg;

  // claude settings.json mapping for the values we care about
  const fromSettings = (raw: any): string | undefined => {
    if (!raw || typeof raw !== "object") return undefined;
    if (key === "model") return typeof raw.model === "string" ? raw.model : undefined;
    if (key === "permissionMode") {
      const v = raw.permissions?.defaultMode;
      return typeof v === "string" ? v : undefined;
    }
    if (key === "thinkingLevel") {
      if (raw.thinking === false) return "off";
      if (raw.thinking === true) return "default_on";
      return undefined;
    }
    if (key === "effort") return typeof raw.effortLevel === "string" ? raw.effortLevel : undefined;
    return undefined;
  };

  if (cwd) {
    const project = fromSettings(readSettingsCached(join(cwd, ".claude", "settings.json")));
    if (project) return project;
  }
  const home = fromSettings(readSettingsCached(join(homedir(), ".claude", "settings.json")));
  if (home) return home;
  return fallback;
}

export function updateConfig(partial: Partial<StoredConfig>): Config {
  const current = getConfig();
  const updatedStored: StoredConfig = {
    port: partial.port ?? current.port,
    projects: partial.projects ?? current.projects,
    defaults: partial.defaults ?? current.defaults,
  };
  writeFileSync(CONFIG_PATH, JSON.stringify(updatedStored, null, 2));
  cachedConfig = toConfig(updatedStored);
  return cachedConfig;
}
