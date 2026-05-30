import { WebSocket } from "ws";
import { v4 as uuid } from "uuid";
import { SessionManager } from "./session-manager.js";
import { resolveDefault } from "./config.js";
import { ClaudeBridge } from "./claude-bridge.js";
import { thinkingLevelToTokens } from "./vendor-constants.js";
import { execFile } from "child_process";
import { mkdir, readFile, writeFile, rename } from "fs/promises";
import { homedir } from "os";
import { join } from "path";

type Req = Record<string, any>;
type Respond = (response: Record<string, unknown>) => void;

/**
 * Whitelist of keys we accept from a webview apply_settings request. Anything
 * else (notably `hooks`, which can execute arbitrary commands at next claude
 * startup) is silently dropped. Mirrors the user-facing UI surface area of the
 * vendor settings panel rather than the full settings.json schema, intentionally.
 *
 * VENDOR DEPENDENCY (2.1.153): keep in sync with the keys vendor's
 * writeUserSettingsAndPush callers actually emit from the webview.
 */
const ALLOWED_SETTINGS_KEYS = new Set<string>([
  "model",
  "thinking",
  "thinkingLevel",
  "effortLevel",
  "permissions",
  "theme",
  "verbose",
  "telemetry",
  "outputStyle",
  "spinnerVerbs",
  "alwaysThinkingEnabled",
  "preferredNotifChannel",
  "autoCompactEnabled",
  "shiftEnterKeyBindingInstalled",
  "diffTool",
  "env",
  "permissionsMode",
  "defaultMode",
]);

export class MessageHandler {
  constructor(
    private sessionManager: SessionManager,
    private bridge: ClaudeBridge = new ClaudeBridge(sessionManager),
  ) {}

  /**
   * Process-wide tail of in-flight settings writes. Each apply_settings call
   * chains onto this, guaranteeing read-merge-write happens serially across
   * concurrent webview requests / multiple sessions sharing the same
   * ~/.claude/settings.json file.
   */
  private settingsWriteChain: Promise<unknown> = Promise.resolve();

  handleInbound(ws: WebSocket, msg: any): string | undefined {
    // Hot-path log: keep it cheap. Avoid JSON.stringify on every io_message.
    const sub = msg.type === "request" ? msg.request?.type
      : msg.type === "io_message" ? msg.message?.type
      : "";
    console.log(`[ws] inbound: ${msg.type}${sub ? ` ${sub}` : ""}`);

    switch (msg.type) {
      case "launch_claude":
        return this.handleLaunch(ws, msg);
      case "io_message":
        this.handleIoMessage(msg);
        break;
      case "interrupt_claude":
        this.handleInterrupt(msg);
        break;
      case "close_channel":
        this.handleClose(msg);
        break;
      case "request":
        this.handleRequest(ws, msg);
        break;
      case "response":
        this.handleResponse(msg);
        break;
      case "cancel_request":
        this.handleCancelRequest(msg);
        break;
      default:
        console.log(`[ws] unknown message type: ${msg.type}`);
    }
  }

  /** Returns the actual server-side channelId (may differ from msg.channelId on reconnect) */
  handleLaunch(ws: WebSocket, msg: any): string {
    const { channelId, resume, cwd, model, permissionMode, thinkingLevel } = msg;
    console.log(`[launch] channelId=${channelId}, resume=${resume}, cwd=${cwd}, permissionMode=${permissionMode}, model=${model}`);

    let existing = this.sessionManager.getSession(channelId);
    if ((!existing || existing.state === "closed") && resume) {
      existing = this.sessionManager.findRunningSessionByResumeId(resume);
    }

    if (existing && existing.state !== "closed") {
      const serverChannelId = existing.channelId;
      console.log(`[launch] reattaching existing session serverChannelId=${serverChannelId}`);

      // P7: send channel_remap BEFORE attachWs replays pending permission
      // requests. attachWs->replayPendingPermissionsTo tags each request with
      // channelId=serverChannelId; if the webview still thinks its channel is
      // the old `channelId`, it would drop those replayed requests as belonging
      // to an unknown channel. Remapping first ensures the webview recognizes
      // serverChannelId before the replay arrives.
      if (channelId !== serverChannelId) {
        ws.send(JSON.stringify({
          type: "channel_remap",
          webviewChannelId: channelId,
          serverChannelId,
        }));
      }

      this.sessionManager.attachWs(serverChannelId, ws);

      if (existing.claudeConfig) {
        const initState = this.buildInitResponse(serverChannelId, cwd);
        initState.state.initialPermissionMode = existing.permissionMode;
        ws.send(JSON.stringify({
          type: "from-extension",
          message: {
            type: "request",
            channelId: serverChannelId,
            requestId: uuid(),
            request: {
              type: "update_state",
              state: initState.state,
              config: existing.claudeConfig,
            },
          },
        }));
      }

      // VENDOR DEPENDENCY: webview only reads permissionMode from system/status io_messages.
      ws.send(JSON.stringify({
        type: "from-extension",
        message: {
          type: "io_message",
          channelId: serverChannelId,
          message: { type: "system", subtype: "status", permissionMode: existing.permissionMode },
          done: false,
        },
      }));

      return serverChannelId;
    }

    // Distinguish "absent" from explicit "default".
    //   - Absent / empty string: webview never set a mode; resolve through
    //     config.json -> ~/.claude/settings.json fallback chain.
    //   - "default" (or any other vendor mode): respect the user's explicit
    //     choice and pass through to claude.exe as-is.
    const effectivePermissionMode = (!permissionMode)
      ? resolveDefault("permissionMode", cwd, "default")
      : permissionMode;

    const session = this.sessionManager.createSession(channelId, cwd, {
      model,
      permissionMode: effectivePermissionMode,
      resume,
      thinkingLevel,
      initialWs: ws,
    });

    this.sessionManager.waitForClaudeConfig(session).then((claudeConfig) => {
      const effectiveConfig = claudeConfig || { commands: [], models: [], agents: [] };
      const initState = this.buildInitResponse(channelId, cwd);
      initState.state.initialPermissionMode = effectivePermissionMode;
      this.sessionManager.broadcastToSession(channelId, {
        type: "from-extension",
        message: {
          type: "request",
          channelId,
          requestId: uuid(),
          request: {
            type: "update_state",
            state: initState.state,
            config: effectiveConfig,
          },
        },
      });

      // VENDOR DEPENDENCY: webview only reads permissionMode from system/status io_messages.
      if (resume) {
        this.sessionManager.broadcastToSession(channelId, {
          type: "from-extension",
          message: {
            type: "io_message",
            channelId,
            message: { type: "system", subtype: "status", permissionMode: effectivePermissionMode },
            done: false,
          },
        });
      }
    }).catch((err) => {
      console.error(`[launch] waitForClaudeConfig error:`, err);
    });
    return channelId;
  }

  private handleIoMessage(msg: any): void {
    const session = this.sessionManager.getSession(msg.channelId);
    if (!session) return;
    session.process.writeStdin(msg.message);
  }

  private handleInterrupt(msg: any): void {
    const session = this.sessionManager.getSession(msg.channelId);
    if (!session) return;
    session.process.interrupt();
  }

  private handleClose(msg: any): void {
    this.sessionManager.destroySession(msg.channelId);
  }

  /**
   * Webview aborted a request. Reject the matching in-flight
   * control_request so the caller's error path runs immediately instead of
   * waiting out the timeout. Both `requestId` (preferred) and `targetRequestId`
   * are accepted because vendor 2.1.153 uses both shapes across emit sites.
   */
  private handleCancelRequest(msg: any): void {
    const reqId: string | undefined = msg.targetRequestId || msg.requestId;
    if (!reqId) return;
    const session = msg.channelId ? this.sessionManager.getSession(msg.channelId) : undefined;
    if (!session) return;
    const cancelled = this.sessionManager.cancelWebviewRequest(session, reqId);
    if (cancelled) {
      console.log(`[ws] cancelled in-flight request ${reqId} on channel ${msg.channelId.slice(0,8)}`);
    }
  }

  private handleRequest(ws: WebSocket, msg: any): void {
    const { requestId, request, cwd } = msg;
    if (!request || typeof request.type !== "string") {
      console.error(`[ws] malformed request: missing request.type`);
      return;
    }
    // VENDOR DEPENDENCY (2.1.153): several sendRequest sites in webview/index.js
    // put channelId inside request body (open_markdown_preview, remove_plan_comment,
    // close_plan_preview, generate_session_title, message_rated, submit_feedback)
    // instead of at the envelope top level. Normalize both forms here.
    const channelId: string | undefined = msg.channelId ?? request.channelId;
    const respond: Respond = (response) => {
      console.log(`[ws] respond: ${response.type}`, requestId);
      ws.send(JSON.stringify({
        type: "from-extension",
        message: { type: "response", requestId, response },
      }));
    };

    const handler = this.businessHandlers[request.type];
    if (handler) {
      // P9: pass requestId so handlers that call bridge.callClaude directly
      // (submit_feedback, get_context_usage, ...) can register it for
      // cancel_request, same as the forward path below.
      handler.call(this, channelId ?? "", request, respond, cwd, requestId);
      return;
    }

    // Everything else flows through the protocol-forward table (real forwards
    // and pure stubs uniformly). On unknown types, return typed not_implemented.
    if (this.bridge.has(request.type)) {
      // Pass requestId so a follow-up cancel_request can abort the in-flight
      // claude.exe call.
      this.bridge.forward(request.type, channelId ?? "", request, requestId).then(respond);
      return;
    }
    console.log(`[ws] unhandled request type: ${request.type} -> not_implemented`);
    respond({ type: `${request.type}_response`, success: false, error: "not_implemented" });
  }

  /**
   * Business-logic dispatch: types whose handling needs local state, file IO,
   * or bespoke async behavior. Anything not here falls through to the
   * protocol-forward table (forward to claude.exe or stub).
   */
  private readonly businessHandlers: Record<
    string,
    (this: MessageHandler, channelId: string, request: Req, respond: Respond, cwd?: string, requestId?: string) => void
  > = {
    init: this.handleInit,
    get_asset_uris: this.handleGetAssetUris,
    get_claude_state: this.handleGetClaudeState,
    list_sessions_request: this.handleListSessions,
    delete_session: this.handleDeleteSession,
    rename_session: this.handleRenameSession,
    generate_session_title: this.handleGenerateTitle,
    fork_conversation: this.handleForkConversation,
    submit_feedback: this.handleSubmitFeedback,
    apply_settings: this.handleApplySettings,
    get_session_request: this.handleGetSession,
    get_plan_comments: this.handleGetPlanComments,
    remove_plan_comment: this.handleRemovePlanComment,
    list_files_request: this.handleListFiles,
    open_url: this.handleOpenUrl,
    set_permission_mode: this.handleSetPermissionMode,
    set_model: this.handleSetModel,
    set_thinking_level: this.handleSetThinkingLevel,
    get_context_usage: this.handleGetContextUsage,
    request_usage_update: this.handleRequestUsageUpdate,
  };

  // ---- handlers ----

  private handleInit(channelId: string, _request: Req, respond: Respond, cwd?: string): void {
    // buildInitResponse already computes a session-aware initialPermissionMode
    // (session.permissionMode || resolveDefault). Do NOT override it here — an
    // init request after a webview reconnect must preserve the current session
    // mode, not snap back to the resolved default.
    respond(this.buildInitResponse(channelId, cwd));
  }

  private handleGetAssetUris(_channelId: string, _request: Req, respond: Respond): void {
    respond({ type: "get_asset_uris_response", uris: this.getAssetUris() });
  }

  private handleGetClaudeState(channelId: string, _request: Req, respond: Respond): void {
    const s = channelId ? this.sessionManager.getSession(channelId) : undefined;
    respond({ type: "get_claude_state_response", config: s?.claudeConfig || null, state: {} });
  }

  // ---- session disk operations ----

  private handleListSessions(channelId: string, request: Req, respond: Respond, cwd?: string): void {
    const s = channelId ? this.sessionManager.getSession(channelId) : undefined;
    const projectPath = s?.projectPath || request?.cwd || cwd || "";
    const sessions = projectPath ? this.sessionManager.listDiskSessions(projectPath) : [];
    respond({ type: "list_sessions_response", sessions });
  }

  private handleDeleteSession(channelId: string, request: Req, respond: Respond, cwd?: string): void {
    const s = channelId ? this.sessionManager.getSession(channelId) : undefined;
    const projectPath = s?.projectPath || cwd || "";
    const ok = !!(projectPath && request.sessionId &&
      this.sessionManager.hideSession(projectPath, request.sessionId));
    respond({ type: "delete_session_response", success: ok });
  }

  private handleRenameSession(channelId: string, request: Req, respond: Respond, cwd?: string): void {
    const s = channelId ? this.sessionManager.getSession(channelId) : undefined;
    const projectPath = s?.projectPath || cwd || "";
    const ok = !!(projectPath && request.sessionId &&
      this.sessionManager.setSessionTitle(projectPath, request.sessionId, request.title || "", request.onlyIfNoCustomTitle));
    respond({ type: "rename_session_response", success: ok });
  }

  private handleGenerateTitle(channelId: string, request: Req, respond: Respond, cwd?: string): void {
    const s = channelId ? this.sessionManager.getSession(channelId) : undefined;
    const projectPath = s?.projectPath || cwd || "";
    const description = (request.description || "").toString();
    const title = description ? description.slice(0, 60).replace(/\s+/g, " ").trim() : null;
    if (title && projectPath && s?.resumeId) {
      this.sessionManager.setSessionTitle(projectPath, s.resumeId, title, true);
    }
    respond({ type: "generate_session_title_response", title });
  }

  private handleForkConversation(channelId: string, request: Req, respond: Respond, cwd?: string): void {
    const s = channelId ? this.sessionManager.getSession(channelId) : undefined;
    const projectPath = s?.projectPath || cwd || "";
    // VENDOR DEPENDENCY (2.1.153): webview sends {forkedFromSession, resumeSessionAt}.
    const sourceId = request.forkedFromSession || request.sourceSessionId || request.sessionId || s?.resumeId;
    const anchor = request.resumeSessionAt || request.messageUuid || request.anchorMessageUuid;
    if (!projectPath || !sourceId) {
      respond({ type: "fork_conversation_response", success: false, sessionId: null });
      return;
    }
    this.sessionManager.forkSession(projectPath, sourceId, anchor)
      .then((newId) => respond({ type: "fork_conversation_response", success: !!newId, sessionId: newId }))
      .catch((err) => {
        console.error(`[fork_conversation] failed:`, err);
        respond({ type: "fork_conversation_response", success: false, sessionId: null });
      });
  }

  private handleSubmitFeedback(channelId: string, request: Req, respond: Respond, _cwd?: string, requestId?: string): void {
    // Forward to claude.exe; vendor's submit_feedback control_request returns
    // {feedbackId, error}. On no-session or claude error, surface error to UI.
    // P9: pass requestId so an in-flight feedback submission is cancelable.
    this.bridge.callClaude("submit_feedback", channelId, request, requestId)
      .then((r: any) => {
        const payload = r?.response ?? r ?? {};
        respond({
          type: "submit_feedback_response",
          feedbackId: payload.feedbackId,
          error: payload.error,
        });
      })
      .catch((err) => {
        respond({ type: "submit_feedback_response", error: String(err) });
      });
  }

  /**
   * Persist settings to ~/.claude/settings.json (read-merge-write), then ask
   * claude.exe to apply the flag subset and refresh cached effective settings.
   * Mirrors vendor extension.js writeUserSettingsAndPush.
   *
   * Security: the patch is filtered through ALLOWED_SETTINGS_KEYS before any
   * disk write — keys like `hooks` (arbitrary command execution at next
   * claude startup) must never originate from a webview request.
   *
   * Concurrency: only the disk read-merge-write is serialized through
   * settingsWriteChain so two simultaneous apply_settings calls cannot
   * interleave reads/writes and lose a change. The per-session claude sync +
   * broadcast run OFF the chain (P3) so one slow claude can't block other
   * sessions' settings writes.
   *
   * VENDOR DEPENDENCY (2.1.153): A value of `null` means "delete this key"
   * (vendor: `if(H===null)delete K[O]; else K[O]=H`).
   */
  private handleApplySettings(channelId: string, request: Req, respond: Respond): void {
    const rawIncoming = (request.settings && typeof request.settings === "object") ? request.settings : {};
    const incoming = this.sanitizeSettings(rawIncoming);
    const dropped = Object.keys(rawIncoming).filter((k) => !(k in incoming));
    if (dropped.length > 0) {
      console.warn(`[apply_settings] dropped disallowed keys: ${dropped.join(", ")}`);
    }

    // P3: serialize ONLY the disk read-merge-write through settingsWriteChain.
    // The trailing claude.exe sync (apply_flag_settings, up-to-10s IPC),
    // refresh, and broadcast are per-session and must NOT hold the global
    // chain — otherwise one slow/hung claude blocks settings writes for every
    // other session. They run after the disk write resolves, off the chain.
    const diskWrite = this.settingsWriteChain.then(() => this.applySettingsToDisk(incoming));
    this.settingsWriteChain = diskWrite.catch(() => undefined);

    diskWrite
      .then(async (mergedSettings) => {
        try {
          await this.bridge.callClaude("apply_flag_settings", channelId, { settings: incoming });
        } catch (err) {
          console.warn(`[apply_settings] apply_flag_settings failed:`, err);
        }
        const s = channelId ? this.sessionManager.getSession(channelId) : undefined;
        if (s) {
          await this.sessionManager.refreshClaudeSettings(s);
          this.broadcastUpdateState(channelId, s);
        }
        respond({ type: "apply_settings_response", settings: mergedSettings });
      })
      .catch((err) => {
        console.error(`[apply_settings] pipeline failed:`, err);
        respond({ type: "apply_settings_response", error: String(err) });
      });
  }

  /** Keep only ALLOWED_SETTINGS_KEYS. Returns a new object. */
  private sanitizeSettings(patch: Record<string, unknown>): Record<string, unknown> {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(patch)) {
      if (ALLOWED_SETTINGS_KEYS.has(k)) out[k] = v;
    }
    return out;
  }

  /**
   * Atomically merge into ~/.claude/settings.json. Returns the merged settings.
   *
   * A10 hardening: takes an O_EXCL lockfile so a concurrent writer (claude.exe
   * itself, another web server instance, an external tool) cannot interleave
   * its read-modify-write between our readFile and rename. We retry with
   * back-off up to LOCK_TIMEOUT_MS, then forcibly steal a stale lock older
   * than LOCK_STALE_MS to recover from a crashed previous holder.
   *
   * P11 hardening: only ENOENT collapses to "{}". Other read errors abort the
   * write (never overwrite on a transient failure); corrupt JSON is quarantined
   * aside rather than silently discarded.
   */
  private async applySettingsToDisk(patch: Record<string, unknown>): Promise<Record<string, unknown>> {
    const dir = process.env.CLAUDE_CONFIG_DIR || join(homedir(), ".claude");
    const path = join(dir, "settings.json");
    const lockPath = `${path}.lock`;
    await mkdir(dir, { recursive: true });

    await this.acquireLock(lockPath);
    try {
      // P11: only a genuinely-absent file (ENOENT) may be treated as "{}". A
      // transient read error (EIO, EACCES, file-handle exhaustion) or corrupt
      // JSON must NOT collapse to empty — doing so would let the subsequent
      // write overwrite settings.json with just `patch`, permanently destroying
      // every existing key. On read error: abort the write. On parse error:
      // quarantine the unparseable file (rename aside) so the user can recover
      // it, then proceed from "{}" — the bad file already could not be honored.
      let current: Record<string, unknown> = {};
      let raw: string | null = null;
      try {
        raw = await readFile(path, "utf-8");
      } catch (err: any) {
        if (err?.code === "ENOENT") {
          raw = null; // legitimate first write
        } else {
          throw new Error(`refusing to overwrite settings.json: read failed (${err?.code || err})`);
        }
      }
      if (raw !== null) {
        try {
          const parsed = JSON.parse(raw);
          current = (parsed && typeof parsed === "object") ? parsed : {};
        } catch (err) {
          const quarantine = `${path}.corrupt-${process.pid}`;
          await rename(path, quarantine).catch(() => undefined);
          console.error(`[apply_settings] settings.json was unparseable; quarantined to ${quarantine}, starting fresh:`, err);
          current = {};
        }
      }
      for (const [k, v] of Object.entries(patch)) {
        if (v === null) delete current[k];
        else current[k] = v;
      }
      const tmp = `${path}.tmp`;
      await writeFile(tmp, JSON.stringify(current, null, 2) + "\n", "utf-8");
      await rename(tmp, path);
      return current;
    } finally {
      await this.releaseLock(lockPath);
    }
  }

  /**
   * Acquire an O_EXCL lockfile around the settings.json read-modify-write.
   *
   * Steal policy:
   *   1. Holder PID is dead (ESRCH): steal immediately.
   *   2. PID is unknowable (empty/non-numeric lockfile, read race): steal if
   *      the lock's mtime is older than LOCK_STALE_MS.
   *   3. Holder PID is alive (kill ok, or EPERM = exists under another uid):
   *      normally do NOT steal — BUT the critical section is only a few file
   *      ops (always << LOCK_STALE_MS), so a lock whose mtime is older than
   *      LOCK_STALE_MS cannot belong to a healthy current holder. It is a stale
   *      lock whose recorded PID has since been reused by an unrelated live
   *      process (PID recycling, container PID namespaces). Steal it too (P4).
   *      Without this, a reused-PID stale lock spins to LOCK_TIMEOUT and the
   *      whole apply_settings fails instead of recovering.
   */
  private async acquireLock(lockPath: string): Promise<void> {
    const LOCK_TIMEOUT_MS = 5_000;
    const LOCK_STALE_MS = 30_000;
    const POLL_MS = 50;
    const start = Date.now();
    const { writeFile: wf, stat, unlink, readFile: rf } = await import("fs/promises");
    while (true) {
      try {
        await wf(lockPath, String(process.pid), { flag: "wx" });
        return;
      } catch (err: any) {
        if (err.code !== "EEXIST") throw err;
        let stolen = false;
        // holderState: "alive" -> steal only if mtime-stale; "dead" -> steal;
        // "unknown" -> mtime fallback.
        let holderState: "alive" | "dead" | "unknown" = "unknown";
        try {
          const pid = parseInt((await rf(lockPath, "utf-8")).trim(), 10);
          if (Number.isInteger(pid) && pid > 0 && pid !== process.pid) {
            try {
              process.kill(pid, 0);
              holderState = "alive";
            } catch (e: any) {
              holderState = e.code === "ESRCH" ? "dead" : "alive"; // EPERM => exists under another uid
            }
          } else if (pid === process.pid) {
            holderState = "alive"; // our own lock (shouldn't happen with wx, but don't steal it)
          }
        } catch {
          // lock disappeared mid-read, or unreadable pid — treat as unknown.
          holderState = "unknown";
        }

        if (holderState === "dead") {
          await unlink(lockPath).catch(() => undefined);
          stolen = true;
        } else {
          // "unknown" and "alive" both fall back to the mtime-stale heuristic.
          // For "alive" this recovers from PID-reuse: a healthy holder never
          // keeps the lock longer than the few-op critical section, so a
          // >LOCK_STALE_MS mtime proves the live PID is not really our holder.
          try {
            const st = await stat(lockPath);
            if (Date.now() - st.mtime.getTime() > LOCK_STALE_MS) {
              await unlink(lockPath).catch(() => undefined);
              stolen = true;
            }
          } catch {
            // lock disappeared between EEXIST and stat — race; retry
          }
        }

        if (stolen) continue;
        if (Date.now() - start > LOCK_TIMEOUT_MS) {
          throw new Error(`settings.json lock timeout after ${LOCK_TIMEOUT_MS}ms`);
        }
        await new Promise((r) => setTimeout(r, POLL_MS));
      }
    }
  }

  private async releaseLock(lockPath: string): Promise<void> {
    const { unlink } = await import("fs/promises");
    await unlink(lockPath).catch(() => undefined);
  }

  /** Push fresh init state + config to all ws clients on a channel. */
  private broadcastUpdateState(channelId: string, session: { claudeConfig: Record<string, unknown> | null }): void {
    const initState = this.buildInitResponse(channelId);
    this.sessionManager.broadcastToSession(channelId, {
      type: "from-extension",
      message: {
        type: "request",
        channelId,
        requestId: uuid(),
        request: {
          type: "update_state",
          state: initState.state,
          config: session.claudeConfig ?? { commands: [], models: [], agents: [] },
        },
      },
    });
  }

  private handleGetSession(channelId: string, request: Req, respond: Respond, cwd?: string): void {
    const s = channelId ? this.sessionManager.getSession(channelId) : undefined;
    const projPath = s?.projectPath || cwd || "";
    const sessionMessages = projPath && request.sessionId
      ? this.sessionManager.loadSessionMessages(projPath, request.sessionId)
      : [];
    respond({ type: "get_session_response", messages: sessionMessages, sessionDiffs: [] });
  }

  // ---- plan comments ----

  private handleGetPlanComments(channelId: string, _request: Req, respond: Respond): void {
    const s = this.sessionManager.getSession(channelId);
    respond({ type: "get_plan_comments_response", comments: s?.planComments || [] });
  }

  private handleRemovePlanComment(channelId: string, request: Req, respond: Respond): void {
    const s = this.sessionManager.getSession(channelId);
    if (s) s.planComments = s.planComments.filter((c) => c.id !== request.commentId);
    respond({ type: "remove_plan_comment_response", success: true });
  }

  // ---- file listing for @-mentions ----

  private handleListFiles(channelId: string, request: Req, respond: Respond, cwd?: string): void {
    const s = channelId ? this.sessionManager.getSession(channelId) : undefined;
    const projectDir = s?.projectPath || cwd || process.cwd();
    const pattern = request.pattern || "";
    this.sessionManager.projectStore.listProjectFiles(projectDir, pattern)
      .then((files) => respond({ type: "list_files_request_response", files }))
      .catch(() => respond({ type: "list_files_request_response", files: [] }));
  }

  // ---- system integrations ----

  private handleOpenUrl(_channelId: string, request: Req, respond: Respond): void {
    let parsed: URL | null = null;
    try {
      parsed = typeof request.url === "string" ? new URL(request.url) : null;
    } catch {
      parsed = null;
    }
    if (!parsed || (parsed.protocol !== "http:" && parsed.protocol !== "https:")) {
      respond({ type: "open_url_response", success: false });
      return;
    }
    const href = parsed.href;
    if (process.platform === "win32") {
      execFile("cmd", ["/c", "start", "", href]);
    } else {
      execFile("open", [href]);
    }
    respond({ type: "open_url_response", success: true });
  }

  // ---- mode/model/thinking toggles: optimistic local mutation, async sync. ----

  private handleSetPermissionMode(channelId: string, request: Req, respond: Respond): void {
    const s = this.sessionManager.getSession(channelId);
    const previous = s?.permissionMode;
    const attempted = request.mode;
    if (s) s.permissionMode = attempted;
    this.bridge.callClaude("set_permission_mode", channelId, request)
      .catch((err) => this.rollbackField(channelId, "permissionMode", previous, attempted, err));
    respond({ type: "set_permission_mode_response", success: true });
  }

  private handleSetModel(channelId: string, request: Req, respond: Respond): void {
    const s = this.sessionManager.getSession(channelId);
    const previous = s?.model;
    const attempted = request.model;
    if (s) s.model = attempted;
    this.bridge.callClaude("set_model", channelId, request)
      .catch((err) => this.rollbackField(channelId, "model", previous, attempted, err));
    respond({ type: "set_model_response", success: true });
  }

  private handleSetThinkingLevel(channelId: string, request: Req, respond: Respond): void {
    const s = this.sessionManager.getSession(channelId);
    const level = request.thinkingLevel || request.level || "default_on";
    if (s) {
      const previous = s.thinkingLevel;
      s.thinkingLevel = level;
      const maxThinkingTokens = thinkingLevelToTokens(level);
      this.bridge.callClaude("set_max_thinking_tokens", channelId, { maxThinkingTokens })
        .catch((err) => this.rollbackField(channelId, "thinkingLevel", previous, level, err));
    }
    respond({ type: "set_thinking_level_response", success: true });
  }

  // ---- context usage: forward, fall back to cached lastUsage on failure ----

  private handleGetContextUsage(channelId: string, request: Req, respond: Respond, _cwd?: string, requestId?: string): void {
    // P9: pass requestId so an in-flight usage query is cancelable.
    this.bridge.callClaude("get_context_usage", channelId, request, requestId)
      .then((r: any) => respond({ type: "get_context_usage_response", usage: r?.response ?? r }))
      .catch(() => {
        const s = this.sessionManager.getSession(channelId);
        respond({ type: "get_context_usage_response", usage: s?.lastUsage ?? null });
      });
  }

  private handleRequestUsageUpdate(channelId: string, _request: Req, respond: Respond): void {
    const s = this.sessionManager.getSession(channelId);
    if (s?.lastUsage) {
      this.sessionManager.broadcastToSession(channelId, {
        type: "from-extension",
        message: { type: "usage_update", utilization: s.lastUsage },
      });
    }
    respond({ type: "request_usage_update_response", success: true });
  }

  // ---- rollbacks for optimistic mode/model toggles ----

  /**
   * Common rollback path for permissionMode / model / thinkingLevel after an
   * optimistic local mutation got rejected by claude.exe. Handles the lost-race
   * case (user moved on past `attempted` before the rejection arrived) and
   * picks the right webview update channel per field:
   *
   *   - permissionMode: system/status io_message (vendor processMessage's only
   *     way to learn about mode changes mid-session).
   *   - model / thinkingLevel: update_state request (vendor webview's signal-
   *     based reactive update path).
   */
  private rollbackField(
    channelId: string,
    field: "permissionMode" | "model" | "thinkingLevel",
    previous: string | undefined,
    attempted: string,
    err: unknown,
  ): void {
    const s = this.sessionManager.getSession(channelId);
    if (!s || previous === undefined) return;
    const current = s[field];
    if (current !== attempted) {
      console.error(`[rollback ${field}] rejected but value changed since (now ${current}); skipping:`, err);
      return;
    }
    console.error(`[rollback ${field}] claude rejected, rolling back to ${previous}:`, err);
    s[field] = previous;

    if (field === "permissionMode") {
      this.sessionManager.broadcastToSession(channelId, {
        type: "from-extension",
        message: {
          type: "io_message",
          channelId,
          message: { type: "system", subtype: "status", permissionMode: previous },
          done: false,
        },
      });
      return;
    }

    // VENDOR DEPENDENCY: webview's update_state handler assigns config directly to
    // a signal. If claudeConfig is null (rollback fired before initialize), use
    // the same fallback shape handleLaunch uses to keep the UI from going blank.
    const fallbackConfig = s.claudeConfig ?? { commands: [], models: [], agents: [] };
    const initState = this.buildInitResponse(channelId);
    if (field === "model") initState.state.modelSetting = previous;
    else initState.state.thinkingLevel = previous;
    this.sessionManager.broadcastToSession(channelId, {
      type: "from-extension",
      message: {
        type: "request",
        channelId,
        requestId: uuid(),
        request: { type: "update_state", state: initState.state, config: fallbackConfig },
      },
    });
  }

  private handleResponse(msg: any): void {
    const { requestId, channelId, response } = msg;
    if (response?.type === "tool_permission_response") {
      let session = channelId ? this.sessionManager.getSession(channelId) : undefined;
      if (!session) session = this.sessionManager.findSessionByControlRequestId(requestId);
      if (!session) {
        console.log(`[response] no session found for tool_permission_response, requestId=${requestId}`);
        return;
      }
      this.sessionManager.respondToControlRequest(session, requestId, response.result || response);
    }
  }

  private buildInitResponse(channelId?: string, cwd?: string): any {
    const session = channelId ? this.sessionManager.getSession(channelId) : undefined;
    const effectiveCwd = session?.projectPath || cwd || "";
    return {
      type: "init_response",
      state: {
        defaultCwd: effectiveCwd,
        openNewInTab: false,
        showTerminalBanner: false,
        showReviewUpsellBanner: false,
        isOnboardingEnabled: false,
        isOnboardingDismissed: true,
        authStatus: { isLoggedIn: true },
        modelSetting: session?.model || resolveDefault("model", effectiveCwd, "claude-sonnet-4-5"),
        thinkingLevel: session?.thinkingLevel || resolveDefault("thinkingLevel", effectiveCwd, "default_on"),
        initialPermissionMode: session?.permissionMode || resolveDefault("permissionMode", effectiveCwd, "default"),
        allowDangerouslySkipPermissions: true,
        platform: process.platform,
        speechToTextEnabled: false,
        marketplaceType: "none",
        useCtrlEnterToSend: false,
        chromeMcpState: { status: "disconnected" },
        browserIntegrationSupported: false,
        debuggerMcpState: { status: "disconnected" },
        jupyterMcpState: { status: "disconnected" },
        remoteControlState: { enabled: false },
        spinnerVerbsConfig: null,
        settings: { permissions: { allow: [], deny: [], ask: [] } },
        // VENDOR DEPENDENCY (2.1.153): webview reads claudeSettings?.effective.permissions
        // unconditionally — `.effective` is not optional, so we must always provide it.
        // Real settings come from claude.exe get_settings (cached on session); fall back
        // to an empty effective block when not yet populated (pre-initialize).
        claudeSettings: this.shapeClaudeSettings(session?.claudeSettings),
        currentRepo: null,
        experimentGates: {},
      },
    };
  }

  /**
   * Produce a claudeSettings object that always has `.effective.permissions`.
   * If claude.exe's get_settings response is available, spread its top level
   * (model/effortLevel/etc.) and ensure effective+permissions exist.
   */
  private shapeClaudeSettings(raw: Record<string, unknown> | null | undefined): Record<string, unknown> {
    const empty = { allow: [], deny: [], ask: [] };
    if (!raw || typeof raw !== "object") {
      return {
        effective: { permissions: empty },
        permissions: empty,
      };
    }
    const r = raw as any;
    return {
      ...r,
      effective: {
        ...(r.effective || {}),
        permissions: r.effective?.permissions || r.permissions || empty,
      },
      permissions: r.permissions || empty,
    };
  }

  private getAssetUris(): Record<string, { light: string; dark: string }> {
    return {
      clawd: { light: "/resources/clawd.svg", dark: "/resources/clawd.svg" },
      "welcome-art": {
        light: "/resources/welcome-art-light.svg",
        dark: "/resources/welcome-art-dark.svg",
      },
      "clawd-with-grad-cap": {
        light: "/resources/ClawdWithGradCap.png",
        dark: "/resources/ClawdWithGradCap.png",
      },
      "onboarding-highlight-text": {
        light: "/resources/HighlightText.jpg",
        dark: "/resources/HighlightText.jpg",
      },
      "onboarding-accept-mode": {
        light: "/resources/AcceptMode.jpg",
        dark: "/resources/AcceptMode.jpg",
      },
      "onboarding-plan-mode": {
        light: "/resources/PlanMode.jpg",
        dark: "/resources/PlanMode.jpg",
      },
    };
  }
}
