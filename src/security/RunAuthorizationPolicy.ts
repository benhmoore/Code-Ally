/**
 * Run authorization policy - the single evaluator for "may this run call this
 * tool" decisions.
 *
 * One policy shape serves two callers with different defaults:
 *
 * - `--allowed-tools` / `--disallowed-tools` install it non-strictly: named
 *   tools are pre-approved, denied tools are refused, and everything else
 *   falls through to the ordinary trust machinery.
 * - Evaluations install it strictly: anything the policy does not name is
 *   denied, so a model under test keeps to the tools it was given.
 *
 * The evaluator itself is pure and knows nothing about that difference. It
 * reports `allow`, `deny`, or `defer`, and the caller decides what `defer`
 * means for the run it is authorizing.
 */

import { matchesAnyToolGlob } from '../tools/toolNameAliases.js';

export type CommandRule = {
  /**
   * Only literal match kinds exist. There is deliberately no `regex` kind:
   * an allow-rule expressed as a regex is fail-open (`.*` grants everything),
   * and the matcher below treats any unrecognized kind as no match.
   */
  match: 'exact' | 'prefix';
  value: string;
};

export interface RunAuthorizationPolicy {
  /** Tool name globs pre-approved for this run. */
  allowed_tools?: string[];
  /** Tool name globs this run can never call. Checked first, always wins. */
  disallowed_tools?: string[];
  allowed_bash_commands?: CommandRule[];
}

/** Why the evaluator reached its verdict. Stable, used as error reason codes. */
export type RunAuthorizationReason =
  | 'policy.disallowed_tools'
  | 'policy.allowed_bash_commands'
  | 'policy.allowed_tools';

export interface RunAuthorizationDecision {
  verdict: 'allow' | 'deny' | 'defer';
  reason: RunAuthorizationReason;
}

/**
 * Decide what a policy says about one tool call.
 *
 * Order matters and is deliberate: denials are evaluated before any grant, so
 * a policy can never be widened by adding an allow entry.
 *
 * @param policy - The installed policy.
 * @param toolName - Tool name in any accepted spelling.
 * @param command - Shell command for bash-style calls, empty otherwise.
 */
export function evaluateRunAuthorization(
  policy: RunAuthorizationPolicy,
  toolName: string,
  command: string
): RunAuthorizationDecision {
  if (matchesAnyToolGlob(toolName, policy.disallowed_tools ?? [])) {
    return { verdict: 'deny', reason: 'policy.disallowed_tools' };
  }

  if (command && matchesCommandRules(command, policy.allowed_bash_commands ?? [])) {
    return { verdict: 'allow', reason: 'policy.allowed_bash_commands' };
  }

  if (matchesAnyToolGlob(toolName, policy.allowed_tools ?? [])) {
    return { verdict: 'allow', reason: 'policy.allowed_tools' };
  }

  return {
    verdict: 'defer',
    reason: command ? 'policy.allowed_bash_commands' : 'policy.allowed_tools',
  };
}

/** The command-line surface that builds a non-strict policy. */
export interface RunAuthorizationFlags {
  allowedTools?: string[];
  disallowedTools?: string[];
}

/**
 * Build the run policy from the command-line flags, or undefined when none
 * were given.
 */
export function policyFromFlags(flags: RunAuthorizationFlags): RunAuthorizationPolicy | undefined {
  const hasLists = Boolean(flags.allowedTools?.length || flags.disallowedTools?.length);
  if (!hasLists) return undefined;
  return {
    allowed_tools: flags.allowedTools,
    disallowed_tools: flags.disallowedTools,
  };
}

/**
 * The tools a command of a plugin may use without asking. `Bash(git diff:*)`
 * names what a shell command begins with, as Claude Code writes it. Any other
 * condition cannot be kept to, so such a tool is left out and asks as usual.
 */
export function policyFromToolList(tools: readonly string[]): RunAuthorizationPolicy {
  const allowed: string[] = [];
  const commands: CommandRule[] = [];
  for (const tool of tools) {
    const conditional = /^\s*([^()]+)\((.*)\)\s*$/s.exec(tool);
    if (!conditional) {
      if (tool.trim()) allowed.push(tool);
      continue;
    }
    if (conditional[1]!.trim().toLowerCase() !== 'bash') continue;
    const [, start, wildcard] = /^(.*?)(:?\*)?$/s.exec(conditional[2]!.trim())!;
    if (start) commands.push(...(wildcard === ':*'
      ? [{ match: 'exact' as const, value: start }, { match: 'prefix' as const, value: `${start} ` }]
      : [{ match: wildcard ? 'prefix' as const : 'exact' as const, value: start }]));
  }
  return { allowed_tools: allowed, allowed_bash_commands: commands };
}

/**
 * Allow-list matcher for shell commands. Exhaustive by design: only the two
 * literal match kinds grant anything, and every other value - an unknown kind,
 * a typo, a rule smuggled into a hand-edited store - returns false. There is
 * no regex branch, because a regex allow-rule fails open.
 */
function matchesCommandRules(command: string, rules: readonly CommandRule[]): boolean {
  return rules.some((rule) => {
    switch (rule?.match) {
      case 'exact':
        return command === rule.value;
      case 'prefix':
        return command.startsWith(rule.value);
      default:
        return false;
    }
  });
}
