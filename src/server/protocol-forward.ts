/**
 * ProtocolForwarder: single source of truth for every webview request.
 *
 * VENDOR DEPENDENCY (vendor/claude-code/extension.js + vendor/claude-code/webview/index.js).
 *
 * Three kinds of entries:
 *   1. forward: subtype + mapReq -> claude.exe control_request, then mapResp
 *   2. stub:    synthesize the response locally (mock); claude.exe never sees it
 *   3. forward + stubOnError: try claude.exe first, fall back to stub on failure
 *
 * Why one table for all of these: the protocol contract — request shape,
 * response shape, field-name mapping — belongs in one place. Business logic
 * (file IO, session lookups, in-memory state) stays in message-handler.
 *
 * When upgrading vendor, re-grep:
 *   - request({subtype:" in extension.js   (SDK->claude wrappers)
 *   - case"<type>"               in extension.js   (webview->ext routing table at line ~282)
 *   - type:"<type>"              in webview/index.js (webview emit sites)
 * and reconcile against this file.
 *
 * Stateless and dependency-free by design: callers handle session lookup,
 * sending the control_request, and dispatching the response.
 */

export type RequestMapper = (req: any) => Record<string, any>;

/** A response-shaper closure. Given the claude payload (or null for stub), return the *_response object the webview wants. */
export type ResponseShaper = (claudeResp: any, request: any) => Record<string, any>;

/** Static stub object or a per-request synthesizer. */
export type Stub = Record<string, any> | ((req: any) => Record<string, any>);

export interface ForwardSpec {
  /** claude.exe control_request subtype. Omit for stub-only entries. */
  subtype?: string;
  /** Map webview request fields to claude subtype fields. Omit if no fields. */
  mapReq?: RequestMapper;
  /** Per-request timeout in ms (default 10000). Only relevant when subtype is set. */
  timeout?: number;
  /** Response shaper. Defaults to {type:`${webviewType}_response`, ...payload}. */
  mapResp?: ResponseShaper;
  /**
   * Synthesized response. If both subtype and stub are set, the stub is the
   * fallback when the claude.exe call fails (timeout / no session / error).
   * If only stub is set, claude.exe is never contacted.
   */
  stub?: Stub;
}

/** What a translated outbound request looks like, ready to be handed to sessionManager. */
export interface ClaudeRequest {
  subtype: string;
  body: Record<string, any>;
  timeout: number;
}

export class ProtocolForwarder {
  constructor(private readonly table: Record<string, ForwardSpec> = DEFAULT_FORWARD_TABLE) {}

  has(webviewType: string): boolean {
    return webviewType in this.table;
  }

  /** True if the spec wants a real claude.exe round-trip. */
  needsClaude(webviewType: string): boolean {
    return !!this.table[webviewType]?.subtype;
  }

  /** True if the spec has a stub (used as primary or as fallback). */
  hasStub(webviewType: string): boolean {
    return !!this.table[webviewType]?.stub;
  }

  toClaudeRequest(webviewType: string, request: any): ClaudeRequest | null {
    const spec = this.table[webviewType];
    if (!spec || !spec.subtype) return null;
    return {
      subtype: spec.subtype,
      body: spec.mapReq ? spec.mapReq(request) : {},
      timeout: spec.timeout ?? 10000,
    };
  }

  /** Build the *_response object from a claude.exe control_response. */
  toWebviewResponse(webviewType: string, claudeResp: any, request: any): Record<string, any> {
    const spec = this.table[webviewType];
    const payload = claudeResp?.response ?? claudeResp ?? {};
    if (spec?.mapResp) return spec.mapResp(payload, request);
    // No explicit shaper: spread the payload as-is. This is usually fine for
    // empty setter responses, but risky when the claude.exe payload has its
    // own `type` field (would clash with `${webviewType}_response`). Only warn
    // on that real conflict, and only outside production to keep logs quiet.
    if (
      process.env.NODE_ENV !== "production"
      && payload && typeof payload === "object"
      && typeof (payload as any).type === "string"
      && (payload as any).type !== `${webviewType}_response`
    ) {
      console.warn(`[protocol-forward] ${webviewType}: payload.type "${(payload as any).type}" conflicts with envelope type; spreading verbatim`);
    }
    return { type: `${webviewType}_response`, ...payload };
  }

  /** Build a stub response (mock) for the given webview type. Returns null if no stub configured. */
  buildStub(webviewType: string, request: any): Record<string, any> | null {
    const spec = this.table[webviewType];
    if (!spec?.stub) return null;
    const body = typeof spec.stub === "function" ? spec.stub(request) : spec.stub;
    return { type: `${webviewType}_response`, ...body };
  }

  /** Build the typed *_response we send back when forwarding fails (so the webview unblocks). */
  errorResponse(webviewType: string, err: unknown): Record<string, any> {
    return {
      type: `${webviewType}_response`,
      success: false,
      error: err instanceof Error ? err.message : String(err),
    };
  }
}

// ---------------------------------------------------------------------------
// DEFAULT_FORWARD_TABLE
// ---------------------------------------------------------------------------
//
// Sources for each entry:
//   [vendor:wrap]   = SDK wrapper at extension.js line 158-159 (request({subtype:..}))
//   [vendor:route]  = webview->ext routing case at extension.js line ~282
//   [vendor:wv]     = webview emit site at webview/index.js
//
// If an entry has no [vendor:*] tag it means we synthesized a contract that
// vendor doesn't expose (rare, e.g. pure local stubs for VSCode-only features).
//
// Stub-only entries return a hard-coded shape; no claude.exe contact.

const ok = { success: true } as const;

export const DEFAULT_FORWARD_TABLE: Record<string, ForwardSpec> = {
  // ====================================================================
  // Real forwards: webview -> claude.exe
  // ====================================================================

  // Rewind. webview {userMessageId, dryRun} -> claude {user_message_id, dry_run}.
  // Response carries `removed` / `messages` etc; pass through for the webview.
  // [vendor:wrap] rewind_files
  rewind_code: {
    subtype: "rewind_files",
    mapReq: (r) => ({ user_message_id: r.userMessageId, dry_run: !!r.dryRun }),
    mapResp: (payload) => ({ type: "rewind_code_response", ...(payload as Record<string, unknown>) }),
    timeout: 15000,
  },
  rewind_files: {
    subtype: "rewind_files",
    mapReq: (r) => ({ user_message_id: r.userMessageId, dry_run: !!r.dryRun }),
    mapResp: (payload) => ({ type: "rewind_files_response", ...(payload as Record<string, unknown>) }),
    timeout: 15000,
  },

  // Mode/model toggles. [vendor:wrap]
  set_permission_mode: {
    subtype: "set_permission_mode",
    mapReq: (r) => ({ mode: r.mode }),
  },
  set_model: {
    subtype: "set_model",
    mapReq: (r) => ({ model: r.model }),
  },
  set_max_thinking_tokens: {
    subtype: "set_max_thinking_tokens",
    mapReq: (r) => ({ max_thinking_tokens: r.maxThinkingTokens }),
  },

  // Context usage. [vendor:wrap]
  get_context_usage: {
    subtype: "get_context_usage",
    timeout: 5000,
  },

  // Ultrareview. [vendor:wrap]
  ultrareview_launch: {
    subtype: "ultrareview_launch",
    mapReq: (r) => ({ args: r.args, confirm: r.confirm ?? false }),
    mapResp: (payload) => ({ type: "ultrareview_launch_response", ...(payload as Record<string, unknown>) }),
    timeout: 30000,
  },

  // Submit feedback. [vendor:wrap] vendor sends {description, surface}; webview puts
  // channelId inside request body — handleRequest normalizes that for us.
  submit_feedback: {
    subtype: "submit_feedback",
    mapReq: (r) => ({ description: r.description, surface: r.surface ?? "ide" }),
    mapResp: (payload) => ({
      type: "submit_feedback_response",
      feedbackId: (payload as any)?.feedback_id ?? (payload as any)?.feedbackId,
      error: (payload as any)?.unavailable_reason ?? (payload as any)?.error,
    }),
    timeout: 15000,
  },

  // Apply flag settings: [vendor:wrap] vendor's writeUserSettingsAndPush calls
  // query.applyFlagSettings({settings}) after disk write. We forward as-is.
  apply_flag_settings: {
    subtype: "apply_flag_settings",
    mapReq: (r) => ({ settings: r.settings }),
  },

  // Get current effective settings from claude.exe.
  // [vendor:wrap] used after applyFlagSettings to refresh cachedClaudeSettings.
  get_settings: {
    subtype: "get_settings",
    timeout: 5000,
  },

  // ====================================================================
  // Stub-only entries: webview emits these, but claude.exe has no
  // matching subtype, or the operation is meaningful only in a VSCode
  // host. Returning a stable success keeps the webview unblocked.
  // ====================================================================

  // Auth / OAuth: server runs with --allow-dangerously-skip-permissions
  // so we report "logged in" and accept any oauth/login attempt.
  // [vendor:wv] login, submit_oauth_code, etc.
  login: { stub: ok },
  submit_oauth_code: { stub: ok },
  get_auth_status: {
    stub: { status: { isLoggedIn: true, account: null, source: "server" } },
  },

  // MCP auth (web has no MCP host). [vendor:wv]
  authenticate_mcp_server: { stub: ok },
  clear_mcp_server_auth: { stub: ok },
  submit_mcp_oauth_callback_url: { stub: ok },

  // Optional MCP integrations [vendor:wv]
  ensure_chrome_mcp_enabled: { stub: ok },
  disable_chrome_mcp: { stub: ok },
  enable_jupyter_mcp: { stub: ok },
  disable_jupyter_mcp: { stub: ok },
  ask_debugger_help: { stub: ok },
  toggle_remote_control: { stub: ok },

  // Plugin marketplace (out of scope; empty success). [vendor:route]
  list_plugins: { stub: { plugins: [], available: [] } },
  list_marketplaces: { stub: { marketplaces: [] } },
  install_plugin: { stub: ok },
  uninstall_plugin: { stub: ok },
  set_plugin_enabled: { stub: ok },
  add_marketplace: { stub: ok },
  remove_marketplace: { stub: ok },
  refresh_marketplace: { stub: ok },

  // VSCode-only: editor / terminal / git / browser host. Web has no
  // counterpart, so we accept and discard. [vendor:route]
  open_file: { stub: ok },
  open_diff: { stub: ok },
  open_content: { stub: ok },
  open_markdown_preview: { stub: ok },
  open_terminal: { stub: ok },
  open_claude_in_terminal: { stub: ok },
  show_claude_terminal_setting: { stub: ok },
  open_output_panel: { stub: ok },
  open_in_editor: { stub: ok },
  open_config: { stub: ok },
  open_config_file: { stub: ok },
  open_folder: { stub: ok },
  open_folder_in_new_window: { stub: ok },
  open_help: { stub: ok },
  open_file_diffs: { stub: ok },
  create_new_browser_tab: { stub: ok },
  create_new_conversation: { stub: ok },
  new_conversation_tab: { stub: ok },
  rename_tab: { stub: ok },
  create_worktree: { stub: ok },
  checkout_branch: { stub: ok },
  update_skipped_branch: { stub: ok },
  teleport_session: { stub: ok },
  exec: { stub: ok },
  insert_at_mention: { stub: ok },
  toggle_dictation: { stub: ok },
  start_speech_to_text: { stub: ok },
  stop_speech_to_text: { stub: ok },
  // apply_settings is implemented as a business handler in message-handler.ts —
  // it requires disk IO (~/.claude/settings.json read-merge-write) and a
  // follow-up apply_flag_settings + get_settings round-trip to claude.exe.
  check_git_status: { stub: ok },

  // Banners / notifications [vendor:route]
  dismiss_onboarding: { stub: ok },
  dismiss_terminal_banner: { stub: ok },
  dismiss_review_upsell_banner: { stub: ok },
  show_notification: { stub: ok },

  // Read-only host probes the web has no value to provide.
  get_current_selection: { stub: { selection: null } },
  get_terminal_contents: { stub: { contents: null } },
  get_mcp_servers: { stub: { servers: [] } },
  list_remote_sessions: { stub: { sessions: [] } },

  // No-op reachables that previously had explicit cases.
  log_event: { stub: {} },
  update_session_state: { stub: ok },
  set_mcp_server_enabled: { stub: ok },
  reconnect_mcp_server: { stub: ok },
  close_plan_preview: { stub: ok },

  // Telemetry. Vendor SDK forwards these to claude.exe; we accept locally
  // (no claude.exe handler exists for them as webview-originated requests),
  // but if you want them to reach claude, add a subtype here.
  message_rated: { stub: ok },
};
