/**
 * Constants pinned to vendor/claude-code behavior. Centralized so that bumping
 * vendor only requires updating one file when these numbers change.
 *
 * VENDOR DEPENDENCY (2.1.153)
 */

/**
 * Map a webview thinkingLevel string to a max-thinking-tokens budget.
 *
 * Webview only emits two values (vendor webview/index.js line 2043):
 *   "off"        -> thinking disabled
 *   "default_on" -> thinking enabled
 *
 * Vendor's getMaxThinkingTokensForModel (extension.js line 286) maps any
 * non-"off" value to a fixed 31999 token budget. The finer-grained "low/
 * medium/high/xhigh" tiers are a separate persisted `effortLevel` setting
 * (CLI `--effort`), not exposed through this request.
 */
export function thinkingLevelToTokens(level: string): number {
  return level === "off" ? 0 : 31999;
}
