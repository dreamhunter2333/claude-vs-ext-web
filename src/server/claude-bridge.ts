/**
 * ClaudeBridge: runtime glue between webview requests and claude.exe.
 *
 * For each webview request type the protocol-forward table specifies one of:
 *   - subtype only      -> forward to claude.exe, shape the response
 *   - stub only         -> synthesize the response locally; never touch claude
 *   - subtype + stub    -> forward, with stub as fallback on failure
 *
 * Always resolves (errors are wrapped as typed *_response with success:false)
 * so the webview's pending request never hangs.
 *
 * Layering:
 *   protocol-forward.ts  -- protocol contract (table + shaping; pure)
 *   claude-bridge.ts     -- runtime orchestration (session + send + fallback)
 *   message-handler.ts   -- business logic (file IO, local state, lifecycle)
 */

import { SessionManager } from "./session-manager.js";
import { ProtocolForwarder } from "./protocol-forward.js";

export class ClaudeBridge {
  constructor(
    private sessionManager: SessionManager,
    private forwarder: ProtocolForwarder = new ProtocolForwarder(),
  ) {}

  /** True if the protocol table handles this webview request type at all. */
  has(webviewType: string): boolean {
    return this.forwarder.has(webviewType);
  }

  /**
   * Full pipeline. Always resolves with the *_response the webview expects.
   *
   *   stub-only entry        -> return stub
   *   forward + no stub      -> claude.exe; on error return typed error response
   *   forward + stub         -> claude.exe; on error fall back to stub
   */
  async forward(webviewType: string, channelId: string, request: any, webviewRequestId?: string): Promise<Record<string, any>> {
    const needsClaude = this.forwarder.needsClaude(webviewType);

    if (!needsClaude) {
      // Pure stub
      const stub = this.forwarder.buildStub(webviewType, request);
      return stub ?? this.forwarder.errorResponse(webviewType, new Error("not_implemented"));
    }

    try {
      const claudeResp = await this.callClaude(webviewType, channelId, request, webviewRequestId);
      return this.forwarder.toWebviewResponse(webviewType, claudeResp, request);
    } catch (err) {
      // P10: a webview-initiated cancellation must NOT be masked as a normal
      // stub fallback — otherwise the UI sees a successful empty/default
      // response instead of learning the request was cancelled. Surface it as
      // a typed cancelled response and skip buildStub.
      if ((err as any)?.cancelled) {
        return { type: `${webviewType}_response`, success: false, cancelled: true };
      }
      console.error(`[bridge:${webviewType}] failed:`, err);
      const stub = this.forwarder.buildStub(webviewType, request);
      return stub ?? this.forwarder.errorResponse(webviewType, err);
    }
  }

  /**
   * Translate + send only. Returns the raw claude.exe control_response.
   * For callers that need to merge the response with extra local state
   * (e.g. message-handler's fallback to cached usage).
   *
   * `webviewRequestId`, when provided, lets a later `cancel_request` reject
   * this in-flight call early. Throws on no-spec, no-session,
   * timeout, claude error, or cancellation.
   */
  async callClaude(webviewType: string, channelId: string, request: any, webviewRequestId?: string): Promise<any> {
    const claudeReq = this.forwarder.toClaudeRequest(webviewType, request);
    if (!claudeReq) throw new Error(`no forward subtype for ${webviewType}`);
    const session = this.sessionManager.getSession(channelId);
    if (!session) throw new Error("no session");
    return this.sessionManager.sendControlRequest(
      session,
      { subtype: claudeReq.subtype, ...claudeReq.body },
      claudeReq.timeout,
      webviewRequestId,
    );
  }
}
