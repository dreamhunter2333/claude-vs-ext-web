import { v4 as uuid } from "uuid";
import { WebSocket } from "ws";
import { ClaudeProcess } from "./claude-process.js";
import { resolveDefault } from "./config.js";
import { ProjectStore } from "./project-store.js";
import { thinkingLevelToTokens } from "./vendor-constants.js";

/**
 * Minimal shape of vendor's initialize control_response payload
 * (vendor/claude-code/extension.js, sent on `subtype:"initialize"`).
 * Only the fields we actually read are typed; the rest stay opaque.
 */
export interface ClaudeInitConfig {
  commands?: unknown[];
  models?: unknown[];
  agents?: unknown[];
  permission_mode?: string;
  [key: string]: unknown;
}

export interface BackgroundTask {
  task_id: string;
  tool_use_id?: string;
  description?: string;
  status: "running" | "completed" | "failed" | "stopped";
  started_at: number;
  completed_at?: number;
}

export interface PlanCommentRecord {
  id: string;
  text: string;
  ts: number;
}

/** One pending outbound control_request: how to resolve/reject when claude.exe replies. */
interface PendingControl {
  resolve: (resp: unknown) => void;
  reject: (err: Error) => void;
}

/** A pending permission_request forwarded to the webview. */
interface PendingPermission {
  /** The serverReqId we sent to the webview. */
  serverReqId: string;
  /** The claude.exe-side request_id we'll echo back in the control_response. */
  claudeReqId: string;
  /** vendor's can_use_tool request carries tool_use_id; SDK requires response.toolUseID echo. */
  toolUseId?: string;
  /**
   * vendor's can_use_tool request also carries agent_id. Newer SDK echoes
   * `agentID` alongside `toolUseID` in the control_response (vendor 2.1.153
   * processControlRequest). Echo it preventively even if current vendor
   * doesn't require it yet.
   */
  agentId?: string;
  /**
   * Raw claude.exe request body. Retained so reconnecting websockets can be
   * replayed the prompt without re-querying claude. Stored as
   * Record<string, any> because vendor fields evolve and we forward them all.
   */
  request: Record<string, any>;
}

export interface Session {
  channelId: string;
  projectPath: string;
  process: ClaudeProcess;
  wsConnections: Set<WebSocket>;
  permissionMode: string;
  model: string;
  thinkingLevel: string;
  state: "running" | "idle" | "closed";
  /** serverReqId -> permission entry. */
  pendingControlRequests: Map<string, PendingPermission>;
  /** claude.exe initialize response (commands, models, etc.) */
  claudeConfig: ClaudeInitConfig | null;
  /** Effective settings cache, populated by get_settings after initialize. */
  claudeSettings: Record<string, unknown> | null;
  _claudeConfigResolvers: Array<(config: ClaudeInitConfig | null) => void>;
  /** request_id (we generated) -> pending entry, for outbound control_requests */
  _pendingOutboundControl: Map<string, PendingControl>;
  /** sessionId from claude.exe (used for reconnect matching) */
  resumeId?: string;
  /** Timer for idle session cleanup after all WS disconnect */
  idleTimer?: ReturnType<typeof setTimeout>;
  /** ms timestamp of last idle-timer reset; used by maybeResetIdleTimer to throttle. */
  _lastIdleReset?: number;
  /** Cumulative usage snapshot from latest assistant message */
  lastUsage?: { input_tokens?: number; output_tokens?: number; cache_creation_input_tokens?: number; cache_read_input_tokens?: number };
  /**
   * webview-side requestId -> outbound control_request id, so a
   * `cancel_request` from the webview can reject the matching pending control
   * request. Cleared on response/timeout/reject.
   */
  webviewToControl: Map<string, string>;
  /**
   * In-memory background task registry, populated from claude io_messages.
   * Bounded to BACKGROUND_TASKS_MAX entries: completed/failed/stopped tasks
   * are pruned in insertion order (oldest first) when over capacity.
   */
  backgroundTasks: Map<string, BackgroundTask>;
  /** In-memory plan comments per channel (server can't render markdown preview, but stores user-attached notes) */
  planComments: PlanCommentRecord[];
}

// Clean up sessions 30 minutes after the last websocket disconnect.
const IDLE_TIMEOUT_MS = 30 * 60 * 1000;

/**
 * Minimum interval between idleTimer resets driven by claude.exe activity.
 * Streamed assistant output can emit dozens of messages per second; resetting
 * a 30-minute timer on every one is pure churn. 30s of slack on a 30-min
 * timeout is negligible.
 */
const IDLE_RESET_THROTTLE_MS = 30_000;

/** Max retained background tasks per session. Completed ones get pruned first. */
const BACKGROUND_TASKS_MAX = 100;

/**
 * A running background task with no terminal event after this long is treated
 * as a zombie and may be evicted once the session is over BACKGROUND_TASKS_MAX
 * (P6). Set well above any realistic task duration so live work is never lost.
 */
const BACKGROUND_TASK_TTL_MS = 60 * 60 * 1000;

/**
 * If claude.exe hasn't returned its `initialize` response within this window,
 * treat the spawn as unhealthy (wrong binary, hang on a TTY, bad --resume) and
 * terminate it instead of leaving the webview on "Loading…". Must be larger
 * than refreshClaudeSettings' own 5s round-trip so a slow-but-healthy init
 * isn't killed mid-handshake.
 */
const INIT_WATCHDOG_MS = 20_000;

export class SessionManager {
  private sessions = new Map<string, Session>();
  /** Reverse index for permission control_request serverReqId -> Session. */
  private permissionIndex = new Map<string, Session>();

  constructor(public readonly projectStore: ProjectStore = new ProjectStore()) {}

  createSession(
    channelId: string,
    projectPath: string,
    options?: { model?: string; permissionMode?: string; resume?: string; thinkingLevel?: string; initialWs?: WebSocket }
  ): Session {
    // Defensive: destroy stale session with same channelId to prevent orphan processes
    if (this.sessions.has(channelId)) {
      console.log(`[session] destroying stale session channelId=${channelId} before creating new one`);
      this.destroySession(channelId);
    }

    const proc = new ClaudeProcess();
    const session: Session = {
      channelId,
      projectPath,
      process: proc,
      wsConnections: new Set(),
      permissionMode: options?.permissionMode || resolveDefault("permissionMode", projectPath, "default"),
      model: options?.model || resolveDefault("model", projectPath, ""),
      thinkingLevel: options?.thinkingLevel || resolveDefault("thinkingLevel", projectPath, "default_on"),
      state: "running",
      pendingControlRequests: new Map(),
      claudeConfig: null,
      claudeSettings: null,
      _claudeConfigResolvers: [],
      _pendingOutboundControl: new Map(),
      resumeId: options?.resume || undefined,
      backgroundTasks: new Map(),
      planComments: [],
      webviewToControl: new Map(),
    };

    // Register session and attach initial WS BEFORE spawning claude binary.
    // If claude exits immediately (e.g. resume session not found), the result
    // message must reach the webview — otherwise it stays stuck on "Loading...".
    this.sessions.set(channelId, session);
    if (options?.initialWs) {
      session.wsConnections.add(options.initialWs);
    }

    // thinkingLevel is set later via set_max_thinking_tokens control_request,
    // matching vendor behavior. Not passed at spawn.
    proc.spawn({
      cwd: projectPath,
      model: session.model,
      permissionMode: session.permissionMode,
      resume: options?.resume,
      effort: resolveDefault("effort", projectPath, ""),
    });

    // Send initialize request to claude.exe to get commands/models/agents.
    proc.writeStdin({
      type: "control_request",
      request_id: uuid(),
      request: { subtype: "initialize" },
    });

    proc.on("message", (msg: any) => {
      // Activity keepalive: if an idle timer is running (ws all gone), reset
      // it so the session survives as long as claude.exe keeps producing.
      // Throttled — see IDLE_RESET_THROTTLE_MS for why.
      this.maybeResetIdleTimer(session);

      if (msg.type !== "assistant" && msg.type !== "system") {
        console.log(`[claude:${channelId.slice(0, 8)}] msg type=${msg.type}`, msg.type === "control_request" ? `subtype=${msg.request?.subtype}` : "");
      }
      if (msg.type === "control_response") {
        const reqId = msg.response?.request_id;
        const pending = reqId ? session._pendingOutboundControl.get(reqId) : undefined;
        if (pending) {
          session._pendingOutboundControl.delete(reqId);
          if (msg.response?.subtype === "success") {
            pending.resolve(msg.response);
          } else {
            // VENDOR DEPENDENCY (2.1.153): failed control_response may carry
            // pending_permission_requests that claude.exe expects the host to
            // process (vendor extension.js request(): `if(B.pending_permission_requests)
            // this.processPendingPermissionRequests(...)`).
            const pendingPerms = msg.response?.pending_permission_requests;
            if (Array.isArray(pendingPerms) && pendingPerms.length > 0) {
              try {
                for (const perm of pendingPerms) {
                  this.handleControlRequest(session, perm);
                }
              } catch (e) {
                console.error(`[claude:${channelId.slice(0, 8)}] processPendingPermissions failed:`, e);
              }
            }
            pending.reject(new Error(msg.response?.error || "control_request failed"));
          }
          return;
        }
        // initialize response (carries commands/agents/models)
        if (msg.response?.subtype === "success" && msg.response?.response?.commands) {
          session.claudeConfig = msg.response.response as ClaudeInitConfig;
          console.log(`[claude:${channelId.slice(0, 8)}] initialized with ${session.claudeConfig.commands?.length || 0} commands`);

          if (session.claudeConfig.permission_mode) {
            session.permissionMode = session.claudeConfig.permission_mode;
          }

          // Refresh claudeSettings AND register the thinking-token budget
          // BEFORE resolving the config waiters, so the first update_state
          // broadcast reflects state claude has actually applied — not an
          // optimistic local value the webview might act on before claude
          // registered it (P2). handleLaunch then builds an init state from
          // settled state.
          //
          // VENDOR DEPENDENCY (2.1.153): vendor extension calls query.getSettings()
          // immediately after initializationResult() and pushes via update_state;
          // spawnClaude passes maxThinkingTokens: getMaxThinkingTokensForModel(thinkingLevel).
          (async () => {
            try {
              await this.refreshClaudeSettings(session);
            } catch (err) {
              console.error(`[claude:${channelId.slice(0, 8)}] get_settings failed:`, err);
            }
            try {
              await this.sendControlRequest(session, {
                subtype: "set_max_thinking_tokens",
                max_thinking_tokens: thinkingLevelToTokens(session.thinkingLevel),
              }, 5000);
            } catch (err) {
              console.warn(`[claude:${channelId.slice(0, 8)}] post-init set_max_thinking_tokens failed:`, err);
            }
            // Resolve waiters only after settings + thinking budget are settled.
            for (const resolve of session._claudeConfigResolvers) resolve(session.claudeConfig);
            session._claudeConfigResolvers = [];
          })();
          return;
        }
        return;
      }
      if (msg.type === "control_request") {
        this.handleControlRequest(session, msg);
        return;
      }

      // Capture session_id for reconnect matching
      if (msg.session_id && !session.resumeId) {
        session.resumeId = msg.session_id;
        console.log(`[claude:${channelId.slice(0, 8)}] captured resumeId=${msg.session_id}`);
      }

      // Capture token usage from assistant messages so get_context_usage can answer.
      if (msg.type === "assistant" && msg.message?.usage) {
        session.lastUsage = msg.message.usage;
      }

      // Track background tasks if claude emits structured task lifecycle events.
      if (msg.type === "background_task" && msg.task_id) {
        const existing = session.backgroundTasks.get(msg.task_id);
        session.backgroundTasks.set(msg.task_id, {
          task_id: msg.task_id,
          tool_use_id: msg.tool_use_id || existing?.tool_use_id,
          description: msg.description || existing?.description,
          status: msg.status || existing?.status || "running",
          started_at: existing?.started_at || Date.now(),
          completed_at: msg.status && msg.status !== "running" ? Date.now() : existing?.completed_at,
        });
        this.pruneBackgroundTasks(session);
      }

      // Synthesize proactive_suggestions_update request; skip raw io_message broadcast.
      if (msg.type === "proactive_suggestions" && Array.isArray(msg.suggestions)) {
        this.broadcast(session, {
          type: "from-extension",
          message: {
            type: "request",
            channelId,
            requestId: uuid(),
            request: { type: "proactive_suggestions_update", suggestions: msg.suggestions },
          },
        });
        return;
      }

      this.broadcast(session, {
        type: "from-extension",
        message: { type: "io_message", channelId, message: msg, done: false },
      });

      // VENDOR DEPENDENCY: webview processMessage only updates permissionMode from
      // {type:"system", subtype:"status"} io_messages.
      if (msg.type === "system" && msg.subtype === "init") {
        this.broadcast(session, {
          type: "from-extension",
          message: {
            type: "io_message",
            channelId,
            message: { type: "system", subtype: "status", permissionMode: session.permissionMode },
            done: false,
          },
        });
      }
    });

    const onTerminated = (reason: string, isError: boolean) => {
      this.finalizeTermination(session, reason, isError);
    };

    // Init watchdog: if the initialize handshake never completes, the spawn is
    // unhealthy. Terminate so onTerminated broadcasts the error result + unblocks
    // the webview, rather than waiting out waitForClaudeConfig with a live-but-
    // stuck process. claudeConfig is set the moment initialize succeeds.
    const initWatchdog = setTimeout(() => {
      if (session.state === "closed" || session.claudeConfig) return;
      console.error(`[claude:${channelId.slice(0, 8)}] init watchdog fired after ${INIT_WATCHDOG_MS}ms; terminating unhealthy spawn`);
      proc.kill();
      onTerminated(`claude failed to initialize within ${INIT_WATCHDOG_MS}ms`, true);
    }, INIT_WATCHDOG_MS);

    proc.on("exit", (code: number | null) => {
      clearTimeout(initWatchdog);
      onTerminated(`claude process exited (code ${code ?? "null"})`, code !== 0);
    });

    proc.on("error", (err: Error) => {
      clearTimeout(initWatchdog);
      console.error(`[claude:${channelId.slice(0, 8)}] proc error:`, err);
      onTerminated(`claude process error: ${err.message}`, true);
    });

    proc.on("stderr", (line: string) => {
      console.error(`[claude:${channelId.slice(0, 8)}] ${line}`);
    });

    return session;
  }

  /**
   * Forward a permission_request from claude.exe to the webview. If no ws is
   * attached, the request stays in pendingControlRequests; claude.exe will
   * block until the user reconnects and approves (or until the 1h idle timer
   * destroys the session). Auto-approving here would silently bypass plan /
   * askForPermission modes, which is unsafe.
   */
  private handleControlRequest(session: Session, msg: any): void {
    const serverReqId = uuid();
    const claudeReqId = msg.request_id;
    const req = msg.request || {};
    // VENDOR DEPENDENCY (2.1.153): claude.exe's can_use_tool control_request
    // carries tool_use_id + agent_id; SDK requires control_response.response to
    // echo them as `toolUseID` + `agentID` (vendor extension.js
    // processControlRequest line ~160).
    const toolUseId: string | undefined = req.tool_use_id || req.toolUseID || undefined;
    const agentId: string | undefined = req.agent_id || req.agentID || undefined;
    session.pendingControlRequests.set(serverReqId, { serverReqId, claudeReqId, toolUseId, agentId, request: req });
    this.permissionIndex.set(serverReqId, session);

    // Transform claude.exe's permission_request shape to webview's expected format.
    // Forward the full vendor 2.1.153 field set so future UI work (blocked_path
    // explanations, agent attribution, etc.) has the data available.
    this.broadcast(session, {
      type: "from-extension",
      message: {
        type: "request",
        channelId: session.channelId,
        requestId: serverReqId,
        request: {
          type: "tool_permission_request",
          toolName: req.tool_name || req.toolName || "",
          inputs: req.input || req.inputs || {},
          suggestions: req.permission_suggestions || req.suggestions || [],
          blockedPath: req.blocked_path,
          decisionReason: req.decision_reason,
          title: req.title,
          displayName: req.display_name,
          description: req.description,
          toolUseId,
          agentId,
        },
      },
    });
  }

  findSessionByControlRequestId(serverReqId: string): Session | undefined {
    return this.permissionIndex.get(serverReqId);
  }

  /** Resolves with claude config or null on timeout/exit. */
  async waitForClaudeConfig(session: Session, timeout = 30_000): Promise<ClaudeInitConfig | null> {
    if (session.claudeConfig) return session.claudeConfig;
    return new Promise((resolve) => {
      const wrapper = (config: ClaudeInitConfig | null) => {
        clearTimeout(timer);
        resolve(config);
      };
      const timer = setTimeout(() => {
        const idx = session._claudeConfigResolvers.indexOf(wrapper);
        if (idx >= 0) session._claudeConfigResolvers.splice(idx, 1);
        console.log(`[waitForClaudeConfig] TIMEOUT after ${timeout}ms`);
        resolve(null);
      }, timeout);
      session._claudeConfigResolvers.push(wrapper);
    });
  }

  respondToControlRequest(session: Session, serverReqId: string, response: unknown): void {
    const entry = session.pendingControlRequests.get(serverReqId);
    if (!entry) {
      // Observability: silently dropping these (e.g. duplicate webview send after
      // reconnect) used to make permission-flow bugs impossible to diagnose.
      console.warn(`[respondToControlRequest] unknown serverReqId=${serverReqId} on channel=${session.channelId.slice(0,8)} — dropped`);
      return;
    }
    session.pendingControlRequests.delete(serverReqId);
    this.permissionIndex.delete(serverReqId);
    // VENDOR DEPENDENCY (2.1.153): SDK extension.js wraps canUseTool result as
    // `{...result, toolUseID: z.request.tool_use_id, agentID: z.request.agent_id}`.
    // Without these echoes, claude.exe can't correlate the permission decision
    // back to the in-flight tool call.
    const echo: Record<string, unknown> = { toolUseID: entry.toolUseId };
    if (entry.agentId !== undefined) echo.agentID = entry.agentId;
    const payload = (response && typeof response === "object")
      ? { ...(response as Record<string, unknown>), ...echo }
      : { ...echo, result: response };
    session.process.writeStdin({
      type: "control_response",
      response: { subtype: "success", request_id: entry.claudeReqId, response: payload },
    });
  }

  /**
   * Send a control_request to claude.exe and wait for its response.
   *
   * `webviewRequestId`, when provided, is recorded so a follow-up
   * `cancel_request` from the webview (referencing the same requestId) can
   * abort the in-flight control request via cancelWebviewRequest.
   */
  sendControlRequest(
    session: Session,
    request: Record<string, unknown>,
    timeout = 10_000,
    webviewRequestId?: string,
  ): Promise<unknown> {
    const requestId = uuid();
    return new Promise((resolve, reject) => {
      const finish = () => {
        if (webviewRequestId !== undefined && session.webviewToControl.get(webviewRequestId) === requestId) {
          session.webviewToControl.delete(webviewRequestId);
        }
      };
      const timer = setTimeout(() => {
        session._pendingOutboundControl.delete(requestId);
        finish();
        reject(new Error(`control_request timed out after ${timeout}ms`));
      }, timeout);
      // Register BEFORE writing stdin so a fast claude.exe response (same tick)
      // cannot arrive before we're listening for it.
      session._pendingOutboundControl.set(requestId, {
        resolve: (resp) => { clearTimeout(timer); finish(); resolve(resp); },
        reject: (err) => { clearTimeout(timer); finish(); reject(err); },
      });
      if (webviewRequestId !== undefined) {
        session.webviewToControl.set(webviewRequestId, requestId);
      }
      session.process.writeStdin({
        type: "control_request",
        request_id: requestId,
        request,
      });
    });
  }

  /**
   * Cancel an in-flight control_request previously initiated for the given
   * webview requestId. Rejects the pending promise so the caller's
   * `.catch`/error path runs immediately instead of waiting out the timeout.
   * Returns true if a matching request was found.
   *
   * Note: claude.exe currently has no `cancel` control subtype, so the
   * outbound request continues running on the claude side and its eventual
   * response is silently dropped by the missing entry in _pendingOutboundControl.
   */
  cancelWebviewRequest(session: Session, webviewRequestId: string): boolean {
    const controlId = session.webviewToControl.get(webviewRequestId);
    if (!controlId) return false;
    const pending = session._pendingOutboundControl.get(controlId);
    session._pendingOutboundControl.delete(controlId);
    session.webviewToControl.delete(webviewRequestId);
    if (pending) {
      const err = new Error("cancelled by webview");
      (err as any).cancelled = true; // P10: lets ClaudeBridge.forward skip stub fallback
      pending.reject(err);
    }
    return true;
  }

  /**
   * Refresh session.claudeSettings via get_settings control_request.
   * Vendor calls this after initialize and after every writeUserSettingsAndPush.
   */
  async refreshClaudeSettings(session: Session): Promise<Record<string, unknown> | null> {
    try {
      const resp: any = await this.sendControlRequest(session, { subtype: "get_settings" }, 5000);
      const payload = resp?.response ?? null;
      session.claudeSettings = payload;
      return payload;
    } catch (err) {
      console.error(`[claude:${session.channelId.slice(0, 8)}] refreshClaudeSettings:`, err);
      return null;
    }
  }

  getSession(channelId: string): Session | undefined {
    return this.sessions.get(channelId);
  }

  findRunningSessionByResumeId(resumeId: string): Session | undefined {
    for (const session of this.sessions.values()) {
      if (session.state !== "closed" && session.resumeId === resumeId) return session;
    }
    return undefined;
  }

  /**
   * Idempotent session teardown. Single source of truth for both the
   * process-exit path (onTerminated) and the explicit close path
   * (destroySession): reject in-flight control_requests, resolve config
   * waiters, drop permission-index entries, broadcast the terminal result,
   * then delete the session once no ws remain.
   *
   * P5 + Pnew-A: previously destroySession set state="closed" and deleted the
   * session WITHOUT rejecting _pendingOutboundControl or resolving
   * _claudeConfigResolvers; the later process `exit` then hit onTerminated's
   * `state==="closed"` guard and skipped that cleanup entirely, so callers
   * (callClaude / waitForClaudeConfig) hung to their own 10-30s timeouts.
   * Routing both paths through here closes that gap.
   *
   * `deferDeleteIfWs` lets the caller keep a still-attached ws alive long
   * enough to receive the broadcast result + any rollback microtasks before
   * the session is dropped (see detachWs).
   */
  private finalizeTermination(session: Session, reason: string, isError: boolean): void {
    if (session.state === "closed") return; // idempotent
    session.state = "closed";
    if (session._claudeConfigResolvers.length > 0) {
      for (const resolve of session._claudeConfigResolvers) resolve(null);
      session._claudeConfigResolvers = [];
    }
    // Reject every in-flight control_request so callers fail fast instead of
    // waiting out their individual timeouts.
    if (session._pendingOutboundControl.size > 0) {
      const err = new Error(reason);
      for (const pending of session._pendingOutboundControl.values()) pending.reject(err);
      session._pendingOutboundControl.clear();
    }
    // Drop any pending permission requests from the reverse index.
    for (const reqId of session.pendingControlRequests.keys()) {
      this.permissionIndex.delete(reqId);
    }
    this.broadcast(session, {
      type: "from-extension",
      message: {
        type: "io_message",
        channelId: session.channelId,
        message: { type: "result", subtype: isError ? "error" : "success", is_error: isError },
        done: true,
      },
    });

    // If no WS connections remain, clean up. Defer the actual delete to a
    // macrotask: rejecting _pendingOutboundControl above schedules rollback
    // microtasks (rollbackField -> broadcastToSession) that must still find
    // this session in the map. setImmediate runs after those microtasks drain,
    // so the corrective broadcast reaches the (about-to-close) ws first. This
    // is the same deferral detachWs relies on — now applied to the process-exit
    // path too (P5). Identity guard: skip if channelId was reused.
    if (session.wsConnections.size === 0 && this.sessions.get(session.channelId) === session) {
      this.clearIdleTimer(session);
      setImmediate(() => {
        if (this.sessions.get(session.channelId) === session && session.wsConnections.size === 0) {
          this.sessions.delete(session.channelId);
        }
      });
    }
  }

  destroySession(channelId: string): void {
    const session = this.sessions.get(channelId);
    if (!session) return;
    this.clearIdleTimer(session);
    // Settle waiters/pending BEFORE flipping state to "closed", otherwise the
    // process `exit` event would hit finalizeTermination's idempotent guard and
    // skip cleanup (the P5 + Pnew-A defect). Run finalize first (broadcasts
    // result, rejects pending, resolves config waiters), then kill the process —
    // its later exit is a harmless no-op via the guard.
    this.finalizeTermination(session, "session closed by client", false);
    session.process.kill();
    // destroySession is an explicit teardown: drop the session unconditionally,
    // even if ws are still attached (finalizeTermination only auto-deletes when
    // ws==0). Defer to a macrotask so finalize's rollback/broadcast microtasks
    // still find the session. Identity guard against channelId reuse.
    setImmediate(() => {
      if (this.sessions.get(channelId) === session) this.sessions.delete(channelId);
    });
  }

  private startIdleTimer(session: Session): void {
    this.clearIdleTimer(session);
    session.idleTimer = setTimeout(() => {
      if (this.sessions.get(session.channelId) !== session) return;
      console.log(`[session] idle timeout reached, destroying channelId=${session.channelId}`);
      this.destroySession(session.channelId);
    }, IDLE_TIMEOUT_MS);
    // Refresh throttle anchor so subsequent maybeResetIdleTimer calls back off.
    session._lastIdleReset = Date.now();
  }

  /**
   * Reset the idle timer at most once per IDLE_RESET_THROTTLE_MS. Called from
   * the hot claude.exe message path. No-op when no idle timer is running
   * (i.e. websockets are still attached).
   */
  private maybeResetIdleTimer(session: Session): void {
    if (!session.idleTimer) return;
    if (session._lastIdleReset !== undefined && Date.now() - session._lastIdleReset < IDLE_RESET_THROTTLE_MS) return;
    this.startIdleTimer(session);
  }

  private clearIdleTimer(session: Session): void {
    if (session.idleTimer) {
      clearTimeout(session.idleTimer);
      session.idleTimer = undefined;
    }
  }

  /**
   * Cap session.backgroundTasks at BACKGROUND_TASKS_MAX. Drops *completed*
   * tasks first (insertion order = oldest first). If still over cap after that,
   * evicts running tasks whose started_at is older than BACKGROUND_TASK_TTL_MS
   * — a task that never received a terminal event in that window is treated as
   * a zombie (P6), so missing lifecycle events can't grow the Map without
   * bound. Recent running tasks are still kept; only truly stale ones go.
   */
  private pruneBackgroundTasks(session: Session): void {
    if (session.backgroundTasks.size <= BACKGROUND_TASKS_MAX) return;
    const overflow = session.backgroundTasks.size - BACKGROUND_TASKS_MAX;
    let dropped = 0;
    // Pass 1: drop terminal (completed/failed/stopped) tasks, oldest first.
    for (const [id, t] of session.backgroundTasks) {
      if (dropped >= overflow) break;
      if (t.status !== "running") {
        session.backgroundTasks.delete(id);
        dropped++;
      }
    }
    if (dropped >= overflow) return;

    // Pass 2: still over cap — evict only *stale* running tasks (zombies that
    // never received a terminal event). Bound growth without dropping live work.
    const now = Date.now();
    let zombies = 0;
    for (const [id, t] of session.backgroundTasks) {
      if (dropped >= overflow) break;
      if (t.status === "running" && now - t.started_at > BACKGROUND_TASK_TTL_MS) {
        session.backgroundTasks.delete(id);
        dropped++;
        zombies++;
      }
    }
    if (zombies > 0) {
      console.warn(`[backgroundTasks] channel=${session.channelId.slice(0,8)} evicted ${zombies} stale running task(s) older than ${BACKGROUND_TASK_TTL_MS}ms (no terminal event)`);
    }
    if (dropped < overflow) {
      // All remaining over-cap tasks are running AND recent; keep them rather
      // than dropping live lifecycle tracking. Log once per overflow event.
      console.warn(`[backgroundTasks] channel=${session.channelId.slice(0,8)} size=${session.backgroundTasks.size} exceeds cap ${BACKGROUND_TASKS_MAX}; remaining over-cap entries are recent running tasks, retaining them`);
    }
  }

  listSessions(): Array<{ channelId: string; projectPath: string; state: string }> {
    return Array.from(this.sessions.values()).map((s) => ({
      channelId: s.channelId,
      projectPath: s.projectPath,
      state: s.state,
    }));
  }

  // ---- disk operations delegated to ProjectStore ----

  listDiskSessions(projectPath: string) {
    return this.projectStore.listDiskSessions(projectPath);
  }
  hideSession(projectPath: string, sessionId: string): boolean {
    return this.projectStore.hideSession(projectPath, sessionId);
  }
  setSessionTitle(projectPath: string, sessionId: string, title: string, onlyIfNoCustomTitle?: boolean): boolean {
    return this.projectStore.setSessionTitle(projectPath, sessionId, title, onlyIfNoCustomTitle);
  }
  getSessionTitle(projectPath: string, sessionId: string): string | null {
    return this.projectStore.getSessionTitle(projectPath, sessionId);
  }
  forkSession(projectPath: string, sourceSessionId: string, anchorMessageUuid?: string): Promise<string | null> {
    return this.projectStore.forkSession(projectPath, sourceSessionId, anchorMessageUuid);
  }
  loadSessionMessages(projectPath: string, sessionId: string) {
    return this.projectStore.loadSessionMessages(projectPath, sessionId);
  }

  // ---- ws lifecycle ----

  attachWs(channelId: string, ws: WebSocket): void {
    const session = this.sessions.get(channelId);
    if (!session) return;
    this.clearIdleTimer(session);
    session.wsConnections.add(ws);
    // Replay pending tool_permission_requests so a webview that
    // reconnected mid-prompt gets the request again. Without this, claude.exe
    // blocks indefinitely waiting for a permission decision the UI never asked.
    this.replayPendingPermissionsTo(session, ws);
  }

  /** Re-send every active permission_request to `ws`. Used on reconnect/reattach. */
  replayPendingPermissionsTo(session: Session, ws: WebSocket): void {
    if (session.pendingControlRequests.size === 0) return;
    if (ws.readyState !== WebSocket.OPEN) return;
    for (const entry of session.pendingControlRequests.values()) {
      const req = entry.request;
      try {
        ws.send(JSON.stringify({
          type: "from-extension",
          message: {
            type: "request",
            channelId: session.channelId,
            requestId: entry.serverReqId,
            request: {
              type: "tool_permission_request",
              toolName: req.tool_name || req.toolName || "",
              inputs: req.input || req.inputs || {},
              suggestions: req.permission_suggestions || req.suggestions || [],
              blockedPath: req.blocked_path,
              decisionReason: req.decision_reason,
              title: req.title,
              displayName: req.display_name,
              description: req.description,
              toolUseId: entry.toolUseId,
              agentId: entry.agentId,
            },
          },
        }));
      } catch (err) {
        console.error(`[replayPendingPermissions] ws.send failed:`, err);
      }
    }
  }

  detachWs(channelId: string, ws: WebSocket): void {
    const session = this.sessions.get(channelId);
    if (!session) return;
    session.wsConnections.delete(ws);

    if (session.wsConnections.size === 0) {
      if (session.state === "closed") {
        // When claude.exe already exited, _pendingOutboundControl
        // rejections fire on microtasks that may still run (rollbackField etc.).
        // Defer the session deletion to a macrotask so those rollback
        // microtasks find the session, broadcast the corrective state to the
        // (still-open at the moment of broadcast) ws, and only then we drop.
        setImmediate(() => {
          if (this.sessions.get(channelId) === session && session.wsConnections.size === 0) {
            this.sessions.delete(channelId);
          }
        });
      } else {
        this.startIdleTimer(session);
      }
    }
  }

  broadcastToSession(channelId: string, data: unknown): void {
    const session = this.sessions.get(channelId);
    if (session) this.broadcast(session, data);
  }

  /**
   * Send the same payload to every connected websocket. Serialize once and
   * isolate per-socket failures so one stuck/closed client cannot block others.
   */
  private broadcast(session: Session, data: unknown): void {
    const msg = JSON.stringify(data);
    for (const ws of session.wsConnections) {
      if (ws.readyState !== WebSocket.OPEN) continue;
      try {
        ws.send(msg);
      } catch (err) {
        console.error(`[broadcast] ws.send failed:`, err);
      }
    }
  }
}
