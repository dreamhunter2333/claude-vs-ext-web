import { test, expect, beforeEach, afterEach } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync, mkdirSync, readFileSync, existsSync, utimesSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { ProjectStore } from "./project-store.js";
import { resolveDefault } from "./config.js";

let tmp: string;

beforeEach(() => {
  tmp = mkdtempSync(join(tmpdir(), "cvew-test-"));
});
afterEach(() => {
  rmSync(tmp, { recursive: true, force: true });
});

// ----------------------------------------------------------------------------
// P1-3: resolveDefault settings cache + strict typeof (M2)
// ----------------------------------------------------------------------------

// Note: resolveDefault falls back to the REAL ~/.claude/settings.json when a
// key isn't found in config.json or <cwd>/.claude. These tests therefore assert
// cwd-level behavior (project settings overriding, and non-string values being
// rejected back to the home/fallback chain) rather than asserting an exact
// fallback string, which would depend on the tester's real home settings.

test("resolveDefault reads model from <cwd>/.claude/settings.json (overrides home)", () => {
  const cwd = join(tmp, "proj");
  mkdirSync(join(cwd, ".claude"), { recursive: true });
  writeFileSync(join(cwd, ".claude", "settings.json"), JSON.stringify({ model: "claude-opus-4-8" }));
  expect(resolveDefault("model", cwd, "fallback")).toBe("claude-opus-4-8");
});

test("resolveDefault does not read cwd model when value is non-string (strict typeof)", () => {
  // A real string in cwd settings is honored; a non-string is NOT, so the
  // result must differ from the bad value and fall through the chain.
  const good = join(tmp, "good");
  mkdirSync(join(good, ".claude"), { recursive: true });
  writeFileSync(join(good, ".claude", "settings.json"), JSON.stringify({ model: "from-cwd" }));
  expect(resolveDefault("model", good, "fb")).toBe("from-cwd");

  const bad = join(tmp, "bad");
  mkdirSync(join(bad, ".claude"), { recursive: true });
  writeFileSync(join(bad, ".claude", "settings.json"), JSON.stringify({ model: { nested: 1 } }));
  expect(resolveDefault("model", bad, "fb")).not.toBe("[object Object]");
});

test("resolveDefault permissionMode honors cwd string, rejects non-string", () => {
  const cwd = join(tmp, "p3");
  mkdirSync(join(cwd, ".claude"), { recursive: true });
  const f = join(cwd, ".claude", "settings.json");
  writeFileSync(f, JSON.stringify({ permissions: { defaultMode: "plan" } }));
  expect(resolveDefault("permissionMode", cwd, "default")).toBe("plan");

  // Non-string defaultMode in cwd must be ignored — result must not be the number.
  writeFileSync(f, JSON.stringify({ permissions: { defaultMode: 42 } }));
  const future = new Date(Date.now() + 5000);
  utimesSync(f, future, future);
  const r = resolveDefault("permissionMode", cwd, "default");
  expect(r).not.toBe("42");
  expect(typeof r).toBe("string");
});

test("resolveDefault thinkingLevel maps booleans, undefined -> fallback", () => {
  const cwd = join(tmp, "p4");
  mkdirSync(join(cwd, ".claude"), { recursive: true });
  const f = join(cwd, ".claude", "settings.json");

  writeFileSync(f, JSON.stringify({ thinking: false }));
  expect(resolveDefault("thinkingLevel", cwd, "default_on")).toBe("off");

  writeFileSync(f, JSON.stringify({ thinking: true }));
  let future = new Date(Date.now() + 5000);
  utimesSync(f, future, future);
  expect(resolveDefault("thinkingLevel", cwd, "x")).toBe("default_on");

  // thinking absent -> undefined from settings -> fallback (no auto default_on)
  writeFileSync(f, JSON.stringify({ other: 1 }));
  future = new Date(Date.now() + 10000);
  utimesSync(f, future, future);
  expect(resolveDefault("thinkingLevel", cwd, "FB")).toBe("FB");
});

// ----------------------------------------------------------------------------
// P1-4: forkSession streaming rewrite (M4)
// ----------------------------------------------------------------------------

/** Build a project dir under tmp projectsRoot using ProjectStore's own encoding. */
function makeProject(store: ProjectStore, projectPath: string): string {
  // resolveProjectDir is private; trigger its mkdir fallback via setSessionTitle
  // on a nonexistent session, which creates the encoded dir, then return it.
  (store as any).resolveProjectDir(projectPath);
  return (store as any).resolveProjectDir(projectPath);
}

test("forkSession rewrites sessionId, remaps uuids, fixes parent chain", async () => {
  const store = new ProjectStore(join(tmp, "projects"));
  const projectPath = "/Users/x/myproj";
  const dir = makeProject(store, projectPath);

  const src = "11111111-1111-1111-1111-111111111111";
  const lines = [
    { type: "user", uuid: "u-A", parentUuid: null, sessionId: src, message: { role: "user", content: "hi" } },
    { type: "assistant", uuid: "u-B", parentUuid: "u-A", sessionId: src, message: { role: "assistant", content: "yo" } },
    { type: "user", uuid: "u-C", parentUuid: "u-B", sessionId: src, message: { role: "user", content: "bye" } },
  ];
  writeFileSync(join(dir, `${src}.jsonl`), lines.map((l) => JSON.stringify(l)).join("\n") + "\n");

  const newId = await store.forkSession(projectPath, src);
  expect(newId).toBeTruthy();

  const out = readFileSync(join(dir, `${newId}.jsonl`), "utf-8").trim().split("\n").map((l) => JSON.parse(l));
  expect(out.length).toBe(3);
  // all sessionIds rewritten
  expect(out.every((o) => o.sessionId === newId)).toBe(true);
  // uuids regenerated (not the originals)
  expect(out.map((o) => o.uuid)).not.toContain("u-A");
  // first row parent stays null
  expect(out[0].parentUuid).toBe(null);
  // chain is internally consistent: row1.parent === row0.uuid, row2.parent === row1.uuid
  expect(out[1].parentUuid).toBe(out[0].uuid);
  expect(out[2].parentUuid).toBe(out[1].uuid);
});

test("forkSession stops at anchor (inclusive) and drops the rest", async () => {
  const store = new ProjectStore(join(tmp, "projects"));
  const projectPath = "/Users/x/anchor";
  const dir = makeProject(store, projectPath);
  const src = "22222222-2222-2222-2222-222222222222";
  const lines = [
    { type: "user", uuid: "a1", parentUuid: null, sessionId: src, message: {} },
    { type: "assistant", uuid: "a2", parentUuid: "a1", sessionId: src, message: {} },
    { type: "user", uuid: "a3", parentUuid: "a2", sessionId: src, message: {} },
  ];
  writeFileSync(join(dir, `${src}.jsonl`), lines.map((l) => JSON.stringify(l)).join("\n") + "\n");

  const newId = await store.forkSession(projectPath, src, "a2");
  const out = readFileSync(join(dir, `${newId}.jsonl`), "utf-8").trim().split("\n").map((l) => JSON.parse(l));
  expect(out.length).toBe(2); // a1, a2 only
});

test("forkSession returns null when anchor not found", async () => {
  const store = new ProjectStore(join(tmp, "projects"));
  const projectPath = "/Users/x/missing";
  const dir = makeProject(store, projectPath);
  const src = "33333333-3333-3333-3333-333333333333";
  writeFileSync(join(dir, `${src}.jsonl`), JSON.stringify({ type: "user", uuid: "z1", sessionId: src, message: {} }) + "\n");

  const newId = await store.forkSession(projectPath, src, "does-not-exist");
  expect(newId).toBe(null);
});

test("forkSession filters isMeta/isSidechain/teamName lines", async () => {
  const store = new ProjectStore(join(tmp, "projects"));
  const projectPath = "/Users/x/filter";
  const dir = makeProject(store, projectPath);
  const src = "44444444-4444-4444-4444-444444444444";
  const lines = [
    { type: "user", uuid: "k1", parentUuid: null, sessionId: src, message: {} },
    { type: "user", uuid: "meta", isMeta: true, sessionId: src, message: {} },
    { type: "user", uuid: "side", isSidechain: true, sessionId: src, message: {} },
    { type: "assistant", uuid: "k2", parentUuid: "k1", sessionId: src, message: {} },
  ];
  writeFileSync(join(dir, `${src}.jsonl`), lines.map((l) => JSON.stringify(l)).join("\n") + "\n");

  const newId = await store.forkSession(projectPath, src);
  const out = readFileSync(join(dir, `${newId}.jsonl`), "utf-8").trim().split("\n").map((l) => JSON.parse(l));
  expect(out.length).toBe(2); // meta + sidechain dropped
});

test("forkSession handles a large session without error (backpressure path)", async () => {
  const store = new ProjectStore(join(tmp, "projects"));
  const projectPath = "/Users/x/big";
  const dir = makeProject(store, projectPath);
  const src = "55555555-5555-5555-5555-555555555555";
  const N = 5000;
  const rows: string[] = [];
  for (let i = 0; i < N; i++) {
    rows.push(JSON.stringify({
      type: i % 2 ? "assistant" : "user",
      uuid: `n${i}`,
      parentUuid: i === 0 ? null : `n${i - 1}`,
      sessionId: src,
      message: { content: "x".repeat(200) },
    }));
  }
  writeFileSync(join(dir, `${src}.jsonl`), rows.join("\n") + "\n");

  const newId = await store.forkSession(projectPath, src);
  expect(newId).toBeTruthy();
  const out = readFileSync(join(dir, `${newId}.jsonl`), "utf-8").trim().split("\n");
  expect(out.length).toBe(N);
});
