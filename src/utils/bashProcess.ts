import { spawn, type ChildProcess, type SpawnOptions } from 'node:child_process';

/** A nonzero status seen between steps. Subshells are invisible, so `step` may only be the last visible command. */
interface IntermediateStatus {
  status: number;
  step: string;
}

/** What was seen while a command ran. Complete once the process closes. */
export interface StepObservation {
  firstNonzero?: IntermediateStatus;
  /** The command ended with a pipeline whose only fault is that a reader was stopped once a later stage had enough. */
  endedWithCutReader?: boolean;
}

/** Status 1 from these means "no match" or "different", not failure. */
const PREDICATE = /^(?:(?:rg|grep|egrep|fgrep|diff|cmp|test|\[|\[\[)\s|git grep\s)/;
/** SIGPIPE from these means a later stage, such as head, had enough output. */
const READER = /^(?:rg|grep|egrep|fgrep|cat|sed|find|ls|sort|git (?:grep|log|diff|show|ls-files))(?:\s|$)/;
export const SIGPIPE_STATUS = 141;

// Runs before each command, and may run midway through a pipeline. It must use
// only compound commands: a simple command, even an assignment, overwrites the
// caller's PIPESTATUS, and a fork makes Bash 3.2 lose the running pipeline's status.
// So it only collects text, for at most 20 failures, and REPORT sends it at exit.
// The last four steps are kept so each stage of a short pipeline can be named.
const OBSERVER = [
  'for __ally_status in "$?:${PIPESTATUS[*]}"; do',
  'case "$__ally_status/${__ally_count-}" in 0:*|*/xxxxxxxxxxxxxxxxxxxx) ;;',
  '*) for __ally_count in "${__ally_count-}x"; do for __ally_log in',
  '"${__ally_log-}$__ally_status\x1f${__ally_step4-}\x1f${__ally_step3-}\x1f${__ally_step2-}\x1f${__ally_step-}\x1e";',
  'do case x in x) ;; esac; done; done ;;',
  'esac; done;',
  'for __ally_step4 in "${__ally_step3-}"; do for __ally_step3 in "${__ally_step2-}"; do',
  'for __ally_step2 in "${__ally_step-}"; do for __ally_step in "${BASH_COMMAND:0:200}"; do case x in x) ;; esac;',
  'done; done; done; done',
].join(' ');

// A command that sets its own EXIT trap replaces this one and is not observed.
const REPORT = 'if [[ -S /dev/fd/3 ]]; then builtin printf %s "${__ally_log-}" >&3; fi';

const withoutSpaces = (text: string) => text.replace(/\s+/g, '');

function observeRecord(record: string, command: string, observation: StepObservation): void {
  observation.endedWithCutReader = false;
  const [head, ...steps] = record.split('\x1f');
  const match = /^(\d+):([\d ]*)$/.exec(head!);
  if (!match) return;
  const report = (status: number, step: string) => {
    observation.firstNonzero ??= { status, step: step.replace(/\s+/g, ' ').trim().slice(0, 120) };
  };
  const status = Number(match[1]);
  const stages = match[2]!.split(' ').map(Number);
  const names = steps.slice(-stages.length);
  // Subshell stages leave no step, so trust the pairing only when the command
  // really contains this pipeline.
  const pipeline = withoutSpaces(names.join('|'));
  const paired = names.length === stages.length && names.every(Boolean) &&
    withoutSpaces(command).includes(pipeline);
  if (stages.length > 1 && !paired) return report(status, steps.at(-1) ?? '');

  // As with pipefail, the last failing stage is the one to name.
  for (let index = stages.length - 1; index >= 0; index--) {
    const stage = stages[index]!;
    const name = names[index] ?? '';
    if (stage === 0 || (stage === 1 && PREDICATE.test(name))) continue;
    if (stage === SIGPIPE_STATUS && index < stages.length - 1 && READER.test(name)) continue;
    return report(stage, name);
  }
  // Only at the very end of the command is it certain that no later step was skipped.
  observation.endedWithCutReader = status === SIGPIPE_STATUS &&
    withoutSpaces(command).replace(/;$/, '').endsWith(pipeline);
}

/**
 * Run a model-supplied shell command under one deterministic Bash contract.
 *
 * Node's `shell: true` selects `/bin/sh` on Unix and reports only the final
 * pipeline stage's status. That can turn `tests | tail` into a successful tool
 * result when the tests failed. Bash with pipefail makes every shell-backed
 * tool observe the same conservative success invariant: every pipeline stage
 * completed successfully unless the command explicitly handles a failure.
 * Profiles are disabled so user startup files cannot change automation.
 */
export function spawnBashCommand(
  command: string,
  options: SpawnOptions,
  observation?: StepObservation,
): ChildProcess {
  // ERR and errexit both miss a failed non-final member of an && list.
  // DEBUG sees the previous status before the next top-level command runs.
  // Observe without changing cleanup, interpreting stderr, or overriding
  // an EXIT trap the caller sets. Node supplies a Unix socket for the extra pipe.
  const observe = observation && process.platform !== 'win32' &&
    Array.isArray(options.stdio) && options.stdio.length === 3;
  const script = observe
    ? `trap '${REPORT}' EXIT; trap '${OBSERVER}' DEBUG; ${command}`
    : command;
  const child = spawn('bash', ['--noprofile', '--norc', '-o', 'pipefail', '-c', script], {
    ...options,
    ...(observe && Array.isArray(options.stdio) && { stdio: [...options.stdio, 'pipe'] }),
    shell: false,
  });
  if (observe) {
    const channel = child.stdio[3];
    let buffered = '';
    channel?.on('data', (chunk: Buffer) => {
      const records = (buffered + chunk.toString()).split('\x1e');
      // Records are short; never retain unbounded output from a command writing to this descriptor.
      buffered = records.pop()!.slice(0, 4_000);
      for (const record of records) observeRecord(record, command, observation!);
    });
    channel?.on('error', () => { /* Diagnostic only, e.g. a user-closed descriptor. */ });
  }
  return child;
}

/** Hand off ownership only after spawn succeeds; failed spawn settles on close. */
export function waitForBashSpawn(child: ChildProcess): Promise<void> {
  return new Promise((resolve, reject) => {
    const onSpawn = () => {
      child.removeListener('error', onError);
      resolve();
    };
    const onError = (error: Error) => {
      child.removeListener('spawn', onSpawn);
      child.once('close', () => reject(error));
    };
    child.once('spawn', onSpawn);
    child.once('error', onError);
  });
}

/** Signal a detached Unix process group, or the direct child on other platforms. */
export function signalBashProcess(child: ChildProcess, signal: NodeJS.Signals): boolean {
  if (process.platform !== 'win32' && child.pid && child.pid > 0) {
    try {
      process.kill(-child.pid, signal);
      return true;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ESRCH') throw error;
    }
  }
  return child.kill(signal);
}

/**
 * Observe a newly spawned command through close, including cancellation cleanup.
 * Attach immediately after spawn. Abort requests termination; it is not evidence
 * of exit. A non-cooperating child is escalated after the grace period. Neither
 * sending a signal nor receiving an error substitutes for confirmed close.
 */
export function waitForBashClose(
  child: ChildProcess,
  signal: AbortSignal,
  gracefulTimeoutMs = 5000,
): Promise<number | null> {
  return new Promise((resolve, reject) => {
    let failure: Error | undefined;
    let escalation: ReturnType<typeof setTimeout> | undefined;
    const send = (requested: NodeJS.Signals) => {
      try { signalBashProcess(child, requested); }
      catch (error) { failure ??= error as Error; }
    };
    const abort = () => {
      send('SIGTERM');
      escalation = setTimeout(() => send('SIGKILL'), gracefulTimeoutMs);
    };
    const onError = (error: Error) => { failure ??= error; };
    const onClose = (code: number | null) => {
      clearTimeout(escalation);
      signal.removeEventListener('abort', abort);
      child.removeListener('error', onError);
      if (failure) reject(failure);
      else resolve(signal.aborted ? null : code);
    };
    child.on('error', onError);
    child.once('close', onClose);
    if (signal.aborted) abort();
    else signal.addEventListener('abort', abort, { once: true });
  });
}
