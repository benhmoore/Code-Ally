/**
 * BashTool - Execute shell commands safely
 *
 * Executes bash commands with timeout, streaming output, and security validation.
 */

import { rgPath } from '@vscode/ripgrep';
import path from 'node:path';
import { consumeAutoReadCommand, spawnReadCommand, type ReadCommandPlan } from '../security/ReadCommandPlan.js';
import { BaseTool } from './BaseTool.js';
import { ToolCapability } from './ToolCapability.js';
import { ToolResult, FunctionDefinition, Config, ActivityEventType } from '../types/index.js';
import { ActivityStream } from '../services/ActivityStream.js';
import { ChildProcess } from 'child_process';
import { TIMEOUT_LIMITS, TOOL_OUTPUT_ESTIMATES } from '../config/toolDefaults.js';
import { formatError } from '../utils/errorUtils.js';
import { CircularBuffer } from '../services/BashProcessManager.js';
import { spawnBashCommand, waitForBashClose, waitForBashSpawn } from '../utils/bashProcess.js';

/**
 * Whitelist of safe environment variables to pass to spawned processes.
 * This prevents leaking sensitive data (API keys, tokens) to subprocesses.
 */
const SAFE_ENV_VARS = [
  'PATH',
  'HOME',
  'USER',
  'SHELL',
  'LANG',
  'LC_ALL',
  'LC_CTYPE',
  'TMPDIR',
  'TMP',
  'TEMP',
  'NODE_ENV',
  'TZ',
  'PWD',
  'OLDPWD',
];

const MAX_CAPTURE_BYTES = 4 * 1024 * 1024;
const MAX_STREAM_CHUNK_BYTES = 64 * 1024;

function combineOutputStreams(stdout: string, stderr: string): string {
  if (stdout && stderr) {
    return `stdout:\n${stdout}${stdout.endsWith('\n') ? '' : '\n'}stderr:\n${stderr}`;
  }
  return stdout || stderr;
}

class BoundedOutputBuffer {
  private chunks: string[] = [];
  private head = 0;
  private bytes = 0;

  constructor(private readonly maxBytes: number = MAX_CAPTURE_BYTES) {}

  clear(): void { this.chunks = []; this.head = 0; this.bytes = 0; }

  append(value: string): void {
    if (!value) return;
    let chunk = value;
    let byteLength = Buffer.byteLength(chunk);
    if (byteLength > this.maxBytes) {
      chunk = Buffer.from(chunk).subarray(byteLength - this.maxBytes).toString('utf8');
      byteLength = Buffer.byteLength(chunk);
      this.chunks = [];
      this.head = 0;
      this.bytes = 0;
    }
    this.chunks.push(chunk);
    this.bytes += byteLength;
    while (this.bytes > this.maxBytes && this.head < this.chunks.length) {
      this.bytes -= Buffer.byteLength(this.chunks[this.head]!);
      this.head += 1;
    }
    if (this.head > 1024 && this.head * 2 > this.chunks.length) {
      this.chunks = this.chunks.slice(this.head);
      this.head = 0;
    }
  }

  toString(): string {
    return this.chunks.slice(this.head).join('');
  }
}

/**
 * Detect a shell control operator that backgrounds a command. Operators used
 * for logical AND, combined pipes, and file-descriptor redirection also contain
 * `&`, but do not detach the supervised shell and must remain valid.
 */
function hasUnmanagedBackgroundOperator(command: string): boolean {
  let quote: "'" | '"' | null = null;
  let escaped = false;

  for (let index = 0; index < command.length; index++) {
    const char = command[index]!;
    if (escaped) {
      escaped = false;
      continue;
    }
    if (char === '\\' && quote !== "'") {
      escaped = true;
      continue;
    }
    if (quote) {
      if (char === quote) quote = null;
      continue;
    }
    if (char === "'" || char === '"') {
      quote = char;
      continue;
    }
    if (char !== '&') continue;

    const previous = command[index - 1];
    const next = command[index + 1];
    if (next === '&') {
      index++;
      continue;
    }
    if (previous === '&' || previous === '|' || previous === '>' || next === '>') {
      continue;
    }
    return true;
  }

  return false;
}

export class BashTool extends BaseTool {
  readonly name = 'bash';
  readonly description =
    'Execute shell commands. Use for running scripts, system operations, building/testing code';
  readonly usageGuidance = `**When to use bash:**
- Use shell commands to run builds, tests, package managers, scripts, and processes.
- Preserve the exit status of checks. Use && for dependent steps and an EXIT trap for cleanup so a successful cleanup cannot mask a failed check.
- Do not create, delete, overwrite, or rewrite project source files through shell commands. Use write for new files and apply-patch for every existing text-file change.
- Never terminate a process merely because it occupies a desired port. Stop only a process handle or PID created and recorded by the current session; otherwise choose another free endpoint.
- For a server or watcher, set run_in_background=true and leave shell background operators such as & out of the command; the tool owns the process lifecycle.
- If apply-patch fails, re-read the exact target and retry with a smaller bounded edit. Never delete and recreate a file to bypass patch validation.`;
  readonly capabilities = [ToolCapability.ShellExec] as const;
  getShellCommand(args: Record<string, any>): string | null {
    return typeof args.command === 'string' ? args.command : null;
  }

  override effectOutcomeFor(
    args: Record<string, any>,
    result: ToolResult,
  ): 'succeeded' | 'failed' | 'unknown' {
    // A normal non-zero process exit is a definitive command outcome. Reserve
    // reconciliation for transport/system loss, timeout, or interruption,
    // where Code Ally may not have observed whether an effect was applied.
    if (!result.success && result.error_type === 'command_failed') return 'failed';
    return super.effectOutcomeFor(args, result);
  }
  readonly streamsOutput = true; // Output is emitted via emitOutputChunk() during execution

  private config?: Config;

  constructor(activityStream: ActivityStream, config?: Config) {
    super(activityStream);
    this.config = config;
  }

  /**
   * Update runtime config used for command defaults such as bash_timeout.
   */
  setConfig(config: Config): void {
    this.config = config;
  }

  /**
   * Validate BashTool arguments
   */
  validateArgs(args: Record<string, unknown>): { valid: boolean; error?: string; error_type?: string; suggestion?: string } | null {
    // Skip timeout validation for background processes (timeout is ignored)
    const runInBackground = args.run_in_background === true;

    if (
      runInBackground
      && typeof args.command === 'string'
      && hasUnmanagedBackgroundOperator(args.command)
    ) {
      return {
        valid: false,
        error: 'run_in_background already manages the process; the command must not contain a shell background operator (&)',
        error_type: 'validation_error',
        suggestion: 'Remove the background operator from command and keep run_in_background=true',
      };
    }

    // Validate timeout parameter (only for foreground processes)
    if (!runInBackground && args.timeout !== undefined && args.timeout !== null) {
      const timeout = Number(args.timeout);
      if (isNaN(timeout) || (timeout <= 0 && timeout !== -1)) {
        return {
          valid: false,
          error: 'timeout must be a positive number (in seconds)',
          error_type: 'validation_error',
          suggestion: 'Example: timeout=30 (30 seconds)',
        };
      }
      if (timeout > TIMEOUT_LIMITS.MAX / 1000) {
        return {
          valid: false,
          error: `timeout cannot exceed ${TIMEOUT_LIMITS.MAX / 1000} seconds`,
          error_type: 'validation_error',
          suggestion: 'Use run_in_background for longer commands.',
        };
      }
    }

    // Validate command length
    if (args.command !== undefined && args.command !== null && typeof args.command === 'string') {
      if (args.command.length === 0) {
        return {
          valid: false,
          error: 'command cannot be empty',
          error_type: 'validation_error',
          suggestion: 'Example: command="ls -la"',
        };
      }
      if (args.command.length > 10000) {
        return {
          valid: false,
          error: 'command is too long (max 10000 characters)',
          error_type: 'validation_error',
          suggestion: 'Consider breaking into smaller commands or using a script file',
        };
      }
    }

    return null;
  }

  /**
   * Provide custom function definition for better LLM guidance
   */
  getFunctionDefinition(): FunctionDefinition {
    const defaultTimeoutSeconds = this.config?.bash_timeout ?? TIMEOUT_LIMITS.DEFAULT / 1000;
    return {
      type: 'function',
      function: {
        name: this.name,
        description: this.description,
        parameters: {
          type: 'object',
          properties: {
            command: {
              type: 'string',
              description: 'Bash with pipefail and bundled rg. Use non-interactive flags, stdin is closed. '
                + (process.platform === 'darwin' ? 'macOS BSD grep lacks -P. ' : '')
                + 'Check project dependencies first (e.g. python3 -c "import PIL" for Pillow).',
            },
            timeout: {
              type: 'integer',
              description: `Foreground wait in seconds (default ${defaultTimeoutSeconds}, max ${TIMEOUT_LIMITS.MAX / 1000}, -1 disables). On expiry the same command continues supervised in the background.`,
            },
            output_mode: {
              type: 'string',
              enum: ['full', 'last_line', 'exit_code_only'],
              description: 'Returned output (default: full).',
            },
            working_dir: {
              type: 'string',
              format: 'local-path',
              description: 'Working directory (default: current).',
            },
            run_in_background: {
              type: 'boolean',
              description: 'Run non-blocking; required for servers and watchers. Returns shell_id. Do not also add a shell & operator.',
            },
            blocks_completion: {
              type: 'boolean',
              description: 'Background task must finish before objective completion (default false).',
            },
          },
          required: ['command'],
        },
      },
    };
  }

  protected async executeImpl(args: any): Promise<ToolResult> {
    // Capture parameters
    this.captureParams(args);

    // Extract and validate parameters
    const command = args.command as string;
    const runInBackground = args.run_in_background === true;
    const blocksCompletion = runInBackground && args.blocks_completion === true;
    const timeout = runInBackground ? Infinity : this.validateTimeout(args.timeout);
    const outputMode = (args.output_mode as string) || 'full';
    const workingDir = (args.working_dir as string) || process.cwd();

    // Validate output_mode parameter
    if (!['full', 'last_line', 'exit_code_only'].includes(outputMode)) {
      return this.formatErrorResponse(
        `Invalid output_mode: ${outputMode}`,
        'validation_error',
        'Valid values are: "full", "last_line", "exit_code_only"'
      );
    }

    if (!command) {
      return this.formatErrorResponse(
        'command parameter is required',
        'validation_error',
        'Example: bash(command="ls -la")'
      );
    }

    // Security validation
    const securityCheck = this.validateCommand(command);
    if (!securityCheck.valid) {
      return this.formatErrorResponse(
        securityCheck.error!,
        'security_error',
        securityCheck.suggestion
      );
    }

    const readAdmission = await consumeAutoReadCommand(args, workingDir);
    if (readAdmission.kind === 'rejected') {
      return this.formatErrorResponse(readAdmission.reason, 'policy_denied');
    }
    const readPlan = readAdmission.kind === 'approved' ? readAdmission.plan : undefined;

    // Branch on execution mode
    if (runInBackground) {
      return this.executeCommand(command, workingDir, Infinity, outputMode, this.currentAbortSignal, readPlan, true, blocksCompletion);
    } else {
      // Existing foreground execution
      try {
        const result = await this.executeCommand(command, workingDir, timeout, outputMode, this.currentAbortSignal, readPlan);
        return result;
      } catch (error) {
        return this.formatErrorResponse(
          formatError(error),
          'system_error'
        );
      }
    }
  }

  /**
   * Create sanitized environment for spawned processes
   * Filters environment to only include whitelisted variables
   */
  private getSafeEnvironment(): NodeJS.ProcessEnv {
    const safeEnv: NodeJS.ProcessEnv = {};
    for (const key of SAFE_ENV_VARS) {
      if (process.env[key] !== undefined) {
        safeEnv[key] = process.env[key];
      }
    }
    // Tool-launched commands never receive an interactive terminal. These
    // conventional switches make common CLIs fail or choose defaults instead
    // of opening an askpass helper, editor, pager, or credential prompt.
    Object.assign(safeEnv, {
      CI: '1',
      NO_COLOR: '1',
      FORCE_COLOR: '0',
      PATH: [safeEnv.PATH, path.dirname(rgPath)].filter(Boolean).join(path.delimiter),
      GIT_TERMINAL_PROMPT: '0',
      GCM_INTERACTIVE: 'Never',
      SSH_ASKPASS_REQUIRE: 'never',
      PAGER: 'cat',
      GIT_PAGER: 'cat',
      SYSTEMD_PAGER: 'cat',
      EDITOR: 'false',
      VISUAL: 'false',
    });
    return safeEnv;
  }

  /**
   * Validate timeout parameter
   */
  private validateTimeout(timeout: any): number {
    if (timeout === undefined || timeout === null) {
      // Use config bash_timeout (in seconds), convert to milliseconds
      const configTimeoutSec = this.config?.bash_timeout ?? TIMEOUT_LIMITS.DEFAULT / 1000;
      return configTimeoutSec * 1000;
    }

    // Handle -1 for no timeout (infinite)
    if (timeout === -1) {
      return Infinity;
    }

    const timeoutMs = Number(timeout) * 1000;
    if (isNaN(timeoutMs) || timeoutMs <= 0) {
      // Use config bash_timeout (in seconds), convert to milliseconds
      const configTimeoutSec = this.config?.bash_timeout ?? TIMEOUT_LIMITS.DEFAULT / 1000;
      return configTimeoutSec * 1000;
    }

    return Math.min(timeoutMs, TIMEOUT_LIMITS.MAX);
  }

  /**
   * Validate command for security issues
   */
  private validateCommand(
    command: string
  ): { valid: boolean; error?: string; suggestion?: string } {
    // Match dangerous command targets, not string prefixes. A substring check
    // for `rm -rf /` also matches every absolute descendant such as /tmp/x,
    // turning ordinary isolated-test cleanup into a false security failure.
    const disallowedCommands: Array<{ label: string; pattern: RegExp }> = [
      { label: 'rm -rf /', pattern: /\brm\s+-rf\s+\/(?=$|[\s;&|])/ },
      { label: 'rm -rf /*', pattern: /\brm\s+-rf\s+\/\*(?=$|[\s;&|])/ },
      { label: 'mkfs', pattern: /\bmkfs(?:\.[a-z0-9_-]+)?\b/i },
      { label: 'dd if=/dev/zero', pattern: /\bdd\s+[^\n;&|]*\bif=\/dev\/zero\b/ },
      { label: ':(){:|:&};:', pattern: /:\(\)\{:\|:&\};:/ },
    ];

    for (const disallowed of disallowedCommands) {
      if (disallowed.pattern.test(command)) {
        return {
          valid: false,
          error: `Command contains disallowed pattern: ${disallowed.label}`,
          suggestion: 'This command is blocked for safety reasons',
        };
      }
    }

    return { valid: true };
  }

  /**
   * Check if command is likely interactive (pre-execution)
   */
  private checkInteractiveCommand(command: string): { isInteractive: boolean; suggestion?: string } {
    const patterns = [
      { pattern: /^npm\s+create(?!\s+(-y|--yes)(?:\s|$))/, suggestion: 'Add -y flag: npm create -y vite@latest myapp -- --template react-ts' },
      { pattern: /^npm\s+init(?!\s+(-y|--yes))/, suggestion: 'Use: npm init -y' },
      { pattern: /^npx\s+create-[^\s]+(?!.*(-y|--yes))/, suggestion: 'Many create-* tools support -y flag' },
      { pattern: /^(apt-get|apt)\s+install(?!\s+.*-y)/, suggestion: 'Add -y flag' },
      { pattern: /^(vi|vim|nano|emacs|less|more)\s/, suggestion: 'Text editors are interactive' },
      { pattern: /^(python3?|node|irb|php)$/, suggestion: 'Use with -c flag or script file' },
    ];

    for (const { pattern, suggestion } of patterns) {
      if (pattern.test(command.trim())) {
        return { isInteractive: true, suggestion };
      }
    }
    return { isInteractive: false };
  }

  /**
   * Execute a command with streaming output
   */
  private async executeCommand(
    command: string,
    workingDir: string,
    timeout: number,
    outputMode: string = 'full',
    abortSignal?: AbortSignal,
    readPlan?: ReadCommandPlan,
    initiallyBackground = false,
    blocksCompletion = false,
  ): Promise<ToolResult> {
    const stdoutBuffer = new BoundedOutputBuffer();
    const stderrBuffer = new BoundedOutputBuffer();
    let returnCode: number | null = null;
    let timedOut = false;
    const registry = this.getExecutionRegistry();
    const processManager = registry.get('bash_process_manager');
    const ownerId = this.currentExecutionContext?.agentId;
    const activityStream = this.currentExecutionContext?.activityStream ?? this.activityStream;
    const backgroundOutput = new CircularBuffer(10000, MAX_CAPTURE_BYTES);
    const shellId = `shell-${Date.now()}-${Math.random().toString(36).slice(2, 9)}`;
    const startTime = Date.now();

    // Check for known interactive patterns
    const interactiveCheck = this.checkInteractiveCommand(command);
    if (interactiveCheck.isInteractive) {
      return this.formatErrorResponse(
        `Command appears to be interactive and may hang`,
        'validation_error',
        interactiveCheck.suggestion
      );
    }

    return new Promise((resolve) => {
      // Spawn process
      // Use 'ignore' for stdin to prevent hanging on interactive prompts
      // Use detached: true on Unix to create a new process group for proper cleanup
      // Note: env is filtered to prevent leaking sensitive environment variables
      const spawnOptions = {
        cwd: workingDir,
        stdio: ['ignore', 'pipe', 'pipe'] as ['ignore', 'pipe', 'pipe'],
        detached: process.platform !== 'win32',
        env: this.getSafeEnvironment(),
      };
      let intermediateNonzero: { status: number; step: string } | undefined;
      const child: ChildProcess = readPlan
        ? spawnReadCommand(readPlan, spawnOptions)
        : spawnBashCommand(command, spawnOptions, initiallyBackground ? undefined : observed => {
            intermediateNonzero ??= observed;
          });

      const cancellation = new AbortController();
      const abortHandler = () => cancellation.abort();
      let backgrounded = false;
      let closed = false;
      let unregisterForeground: (() => void) | undefined;
      let admissionError: string | undefined;
      let timeoutHandle: NodeJS.Timeout | null = null;
      const detach = (): boolean => {
        if (backgrounded || closed || !child.pid || child.exitCode !== null || child.signalCode !== null
          || cancellation.signal.aborted || abortSignal?.aborted || !processManager) return false;
        try {
          processManager.addProcess({ id: shellId, ownerId, pid: child.pid, command, process: child,
            outputBuffer: backgroundOutput, startTime, status: 'running', exitCode: null,
            exitSignal: null, terminationSignal: null, blocksCompletion, exitTime: null });
        } catch (error) { admissionError = formatError(error); throw error; }
        backgrounded = true;
        stdoutBuffer.clear();
        stderrBuffer.clear();
        if (timeoutHandle) clearTimeout(timeoutHandle);
        abortSignal?.removeEventListener('abort', abortHandler);
        unregisterForeground?.();
        registry.get('background_task_registry')?.markWatched(shellId);
        resolve(this.formatSuccessResponse({ shell_id: shellId, pid: child.pid, command,
          message: `Command continues in background: ${shellId}`, blocks_completion: blocksCompletion }));
        return true;
      };

      if (abortSignal) {
        if (abortSignal.aborted) {
          // Already aborted, kill immediately
          abortHandler();
        } else {
          // Listen for future abort
          abortSignal.addEventListener('abort', abortHandler);
        }
      }

      // The timeout releases the foreground wait; the existing process remains supervised.
      timeoutHandle = Number.isFinite(timeout)
        ? setTimeout(() => {
            if (child.exitCode !== null || child.signalCode !== null) return;
            try { if (detach()) return; }
            catch { /* The original deadline remains authoritative if supervision is full. */ }
            timedOut = true;
            cancellation.abort();
          }, timeout)
        : null;

      // Handle stdout
      if (child.stdout) {
        child.stdout.on('data', (data: Buffer) => {
          const chunk = data.toString();
          backgroundOutput.append(chunk);
          if (backgrounded) return;
          stdoutBuffer.append(chunk);
          this.emitOutputChunk(Buffer.byteLength(chunk) > MAX_STREAM_CHUNK_BYTES
            ? Buffer.from(chunk).subarray(-MAX_STREAM_CHUNK_BYTES).toString('utf8')
            : chunk);
        });
      }

      // Handle stderr
      if (child.stderr) {
        child.stderr.on('data', (data: Buffer) => {
          const chunk = data.toString();
          backgroundOutput.append(chunk);
          if (backgrounded) return;
          stderrBuffer.append(chunk);
          this.emitOutputChunk(Buffer.byteLength(chunk) > MAX_STREAM_CHUNK_BYTES
            ? Buffer.from(chunk).subarray(-MAX_STREAM_CHUNK_BYTES).toString('utf8')
            : chunk);
        });
      }

      // Handle process exit
      const cleanup = () => {
        closed = true;
        unregisterForeground?.();
        if (timeoutHandle) clearTimeout(timeoutHandle);
        abortSignal?.removeEventListener('abort', abortHandler);
      };
      const completeBackground = (code: number | null): void => {
        const info = processManager?.getProcess(shellId);
        if (!info || info.status === 'exited') return;
        info.status = 'exited';
        info.exitCode = code;
        info.exitSignal = child.signalCode;
        info.exitTime = Date.now();
        activityStream.emit({ id: `bg-exit-${shellId}`, type: ActivityEventType.BACKGROUND_PROCESS_EXIT,
          timestamp: Date.now(), data: { shellId, exitCode: code, exitSignal: child.signalCode, command } });
      };
      void waitForBashSpawn(child).then(() => {
        if (closed || cancellation.signal.aborted || abortSignal?.aborted) return;
        if (initiallyBackground) {
          try {
            if (detach()) return;
            admissionError ??= 'Background process supervision is unavailable';
          } catch { /* Admission failure still owns and reaps the untracked child. */ }
          cancellation.abort();
        } else if (processManager) {
          try { unregisterForeground = processManager.registerForeground(shellId, ownerId, detach); }
          catch { /* Shutdown will cancel this still-foreground operation through its owner. */ }
        }
      }, () => {});
      void waitForBashClose(child, cancellation.signal, TIMEOUT_LIMITS.GRACEFUL_SHUTDOWN_DELAY).then((code) => {
        cleanup();
        if (backgrounded) {
          completeBackground(code);
          return;
        }
        if (admissionError && initiallyBackground) {
          resolve(this.formatErrorResponse(admissionError, 'system_error'));
          return;
        }

        returnCode = code;

        // Check if killed due to abort
        if (abortSignal?.aborted) {
          const stdout = stdoutBuffer.toString();
          const stderr = stderrBuffer.toString();
          resolve(
            this.formatErrorResponse(
              'Command interrupted by user',
              'interrupted',
              undefined,
              {
                content: stdout,
                stderr,
                display_content: combineOutputStreams(stdout, stderr),
                return_code: returnCode,
              },
            )
          );
          return;
        }

        if (timedOut) {
          const stdout = stdoutBuffer.toString();
          const stderr = stderrBuffer.toString();
          resolve(this.formatErrorResponse(
            `Command timed out after ${timeout / 1000} seconds`,
            'timeout_error',
            'Increase timeout or explicitly use run_in_background for a supervised long-lived process',
            {
              content: stdout,
              stderr,
              display_content: combineOutputStreams(stdout, stderr),
              return_code: returnCode,
            },
          ));
          return;
        }

        // Join chunks once for final output (O(n) vs O(n²) string concatenation)
        const stdout = stdoutBuffer.toString();
        const stderr = stderrBuffer.toString();

        // Only an observed zero exit code establishes success.
        if (returnCode !== 0) {
          const reason = returnCode === null
            ? `Command terminated ${child.signalCode ? `by signal ${child.signalCode}` : 'without an exit code'}`
            : `Command exited with code ${returnCode}`;
          resolve(
            this.formatErrorResponse(
              reason,
              'command_failed',
              undefined,
              {
                content: stdout,
                stderr,
                display_content: combineOutputStreams(stdout, stderr),
                return_code: returnCode,
              },
            )
          );
        } else {
          // Success - format output based on mode
          let content = stdout;
          if (outputMode === 'last_line') {
            const lines = stdout.trim().split('\n');
            content = lines[lines.length - 1] || '';
          } else if (outputMode === 'exit_code_only') {
            content = `Exit code: ${returnCode ?? 0}`;
          }

          // Include both stdout and stderr
          // (stderr may contain warnings even on success)
          resolve(
            this.formatSuccessResponse({
              content, // Human-readable output for LLM (formatted based on mode)
              stderr: stderr, // Warnings/info that appeared on stderr
              return_code: returnCode ?? 0,
              ...(intermediateNonzero && {
                warning: `An earlier step returned nonzero (${intermediateNonzero.status}, at or after \`${intermediateNonzero.step}\`) ` +
                  'before Bash exited 0. Verify which steps ran.',
              }),
            })
          );
        }
      }, (error: Error) => {
        cleanup();
        if (backgrounded) {
          backgroundOutput.append(`Process error: ${error.message}`);
          completeBackground(child.exitCode);
          return;
        }
        resolve(
          this.formatErrorResponse(
            `Failed to execute command: ${error.message}`,
            'system_error'
          )
        );
      });
    });
  }

  /**
   * Format subtext for display in UI
   * Shows: [command_snippet] - [timeout/background] - [description]
   */
  formatSubtext(args: Record<string, any>): string | null {
    const command = args.command as string;
    const description = args.description as string;
    const runInBackground = args.run_in_background === true;

    if (!command) {
      return null;
    }

    // Lead with the human-readable intent when the model supplied one; fall back
    // to the command itself (first 40 chars) when it didn't. The exact timeout is
    // mechanism, not intent — it lives in the verbose args preview, not here.
    let label = description;
    if (!label) {
      label = command.length > 40 ? command.substring(0, 40) + '...' : command;
    }

    // Background is a mode the user should see; the timeout it would override isn't.
    return runInBackground ? `${label} - background` : label;
  }

  /**
   * Get parameters shown in subtext
   * BashTool surfaces the description (or command) and background mode in subtext;
   * timeout is intentionally left out so it still appears in the verbose args preview.
   */
  getSubtextParameters(): string[] {
    return ['command', 'run_in_background', 'description'];
  }

  /**
   * Get truncation guidance for bash output
   */
  getTruncationGuidance(): string {
    return 'Use grep, head, tail, sed, or awk to filter/narrow the output in your command';
  }

  /**
   * Get estimated output size for bash commands
   */
  getEstimatedOutputSize(): number {
    return TOOL_OUTPUT_ESTIMATES.BASH;
  }

  /**
   * Persist the command output as plain terminal text rather than the structured
   * ToolResult envelope. Bash stores stdout in content and stderr separately,
   * so preserve both streams for later grep/tail/sed inspection.
   */
  getPersistableOutput(result: ToolResult | string): string | null {
    if (typeof result === 'string') {
      return result;
    }

    const stdout = typeof result.content === 'string' ? result.content : '';
    const stderr = typeof result.stderr === 'string' ? result.stderr : '';

    const combined = combineOutputStreams(stdout, stderr);
    if (combined) return combined;

    return super.getPersistableOutput(result);
  }

  /**
   * Custom result preview for bash tool
   */
  getResultPreview(result: ToolResult, maxLines: number = 3): string[] {
    if (!result.success) {
      return super.getResultPreview(result, maxLines);
    }

    const lines: string[] = [];

    // Show return code
    const returnCode = result.return_code ?? -1;
    const status = returnCode === 0 ? '✓' : '✗';
    lines.push(`${status} Exit code: ${returnCode}`);

    // Show first few lines of stdout
    const output = result.content || '';
    if (output) {
      const outputLines = output.split('\n').slice(0, maxLines - 1);
      lines.push(...outputLines);

      if (output.split('\n').length > maxLines - 1) {
        lines.push('...');
      }
    }

    // Show stderr if present and no stdout (warnings/info on success)
    if (!output && result.stderr) {
      const stderrLines = result.stderr.split('\n').slice(0, maxLines - 1);
      lines.push(...stderrLines);

      if (result.stderr.split('\n').length > maxLines - 1) {
        lines.push('...');
      }
    }

    return lines;
  }
}
