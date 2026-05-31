import { ChildProcess, spawn } from "child_process";
import { createInterface } from "readline";
import { EventEmitter } from "events";
import { v4 as uuid } from "uuid";
import { getConfig } from "./config.js";

export interface ClaudeProcessOptions {
  cwd: string;
  /** Empty string / undefined -> don't pass --model; let claude.exe read settings. */
  model?: string;
  permissionMode?: string;
  resume?: string;
  /** "low" | "medium" | "high" | "xhigh"; empty -> let claude.exe read settings. */
  effort?: string;
}

export class ClaudeProcess extends EventEmitter {
  private process: ChildProcess | null = null;
  private _exited = false;

  get exited(): boolean {
    return this._exited;
  }

  spawn(options: ClaudeProcessOptions): void {
    const config = getConfig();
    // Order and shape mirror vendor extension.js base args (line 156):
    //   --output-format stream-json --verbose --input-format stream-json
    //   --allow-dangerously-skip-permissions
    //   --permission-prompt-tool stdio
    //
    // `-p` is intentionally omitted: vendor 2.1.153 infers non-interactive mode
    // from `--input-format stream-json`, and passing `-p` alongside it causes
    // the binary to read prompt-from-argv instead of stdin.
    //
    // Thinking budget is intentionally NOT set in spawn args. The server sends
    // a `set_max_thinking_tokens` control_request immediately after `initialize`
    // succeeds (see session-manager), mirroring vendor spawnClaude's
    // maxThinkingTokens; later UI toggles re-send it.
    const args: string[] = [
      "--output-format", "stream-json",
      "--verbose",
      "--input-format", "stream-json",
      "--allow-dangerously-skip-permissions",
      "--permission-prompt-tool", "stdio",
    ];

    if (options.model) args.push("--model", options.model);
    if (options.permissionMode) args.push("--permission-mode", options.permissionMode);
    if (options.effort) args.push("--effort", options.effort);
    if (options.resume) args.push("--resume", options.resume);

    this.process = spawn(config.claudeBinaryPath, args, {
      cwd: options.cwd,
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
      env: { ...process.env },
    });

    // Parse stdout as newline-delimited JSON
    const rl = createInterface({ input: this.process.stdout! });
    rl.on("line", (line: string) => {
      if (!line.trim()) return;
      try {
        const msg = JSON.parse(line);
        this.emit("message", msg);
      } catch {
        // Non-JSON output, emit as raw
        this.emit("stderr", line);
      }
    });

    // Capture stderr
    const stderrRl = createInterface({ input: this.process.stderr! });
    stderrRl.on("line", (line: string) => {
      this.emit("stderr", line);
    });

    this.process.on("exit", (code, signal) => {
      this._exited = true;
      this.emit("exit", code, signal);
    });

    this.process.on("error", (err) => {
      this._exited = true;
      this.emit("error", err);
    });
  }

  writeStdin(message: object): void {
    if (!this.process || this._exited) return;
    const line = JSON.stringify(message) + "\n";
    this.process.stdin!.write(line);
  }

  interrupt(): void {
    if (!this.process || this._exited) return;
    this.writeStdin({
      type: "control_request",
      request_id: uuid(),
      request: { subtype: "interrupt" },
    });
  }

  kill(): void {
    if (!this.process || this._exited) return;
    this.process.kill();
    this._exited = true;
  }
}
