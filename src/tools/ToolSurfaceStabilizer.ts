import type { FunctionDefinition } from '../types/index.js';
import { matchesAnyToolGlob } from './toolNameAliases.js';
import { TOOL_SEARCH_TOOL_NAME, type ToolExposureResult } from './ToolExposurePolicy.js';

/**
 * Keeps the transmitted tool schemas byte-stable for providers that cache the
 * request prefix.
 *
 * Providers render tools before system and messages, so ANY change to the tool
 * set (add, remove, reorder) invalidates the whole cached prefix. The adaptive
 * policy in ToolExposurePolicy recomputes the surface every request from live
 * state, which is right for small local contexts but makes a cached provider
 * re-bill the entire conversation whenever a shell starts or an approval
 * queues. In stable mode the surface instead only GROWS within a "surface
 * epoch" and is sent in a deterministic order.
 *
 * Execution never gates on exposure: a call to a state-dependent tool in the
 * wrong state is refused by the tool itself with an error result, so sending
 * a schema that is momentarily inapplicable is safe (verified per tool, see
 * the classification below).
 */

/**
 * Classification of the adaptive policy's exclusions.
 *
 * TRANSIENT STATE (sent from the first request, so a state flip changes
 * nothing; each refuses gracefully with a validation/user error when called in
 * the wrong state):
 *  - send-message: unknown recipient -> error result.
 *  - bash-output / kill-shell: unknown or exited shell id -> error result.
 *  - wait: unknown ids -> MissingBackgroundTasks error result; `all` with no
 *    running work returns immediately.
 *  - cancel-agent: unknown or finished agent -> error result.
 *  - cleanup-call: unknown ids are reported as not found.
 *  - read-checkpoint / read-history: "no checkpoint yet" / no session -> error.
 *  - write-plan / exit-plan-mode: "only available during plan mode" -> error.
 *    Root agents only: delegates do not plan, and sticky-on-first-need covers
 *    the odd case.
 *  - cancel-approval (injected by the Agent, not a registered tool): "No
 *    matching queued approval" -> error. Only when a human can be asked.
 *
 * FIXED FOR THE RUN (never sent, so not listed here; they stay excluded by the
 * Agent before the stabilizer sees the universe): delegated-agent exclusions
 * (todo tools, main-agent-only tools), run-policy exclusions (durable
 * objective tools, interactive tools and plan-mode entry in automatic runs),
 * the agent's allowedTools restriction, and trust-manager disallow patterns.
 * Prompt-intent heuristics (scheduled-tasks, watch, sessions) are not state;
 * they only decide catalogue vs transmitted for NEW additions and are sticky
 * once transmitted.
 */
export const STATE_DEPENDENT_TOOLS: readonly string[] = [
  'send-message', 'cleanup-call', 'read-checkpoint', 'read-history',
  'bash-output', 'kill-shell', 'wait', 'cancel-agent',
];
export const PLAN_MODE_TOOLS: readonly string[] = ['write-plan', 'exit-plan-mode'];
export const CANCEL_APPROVAL_TOOL = 'cancel-approval';

/** Names to include in an epoch's first surface when present in the universe. */
export function earlySurfaceTools(options: { delegated: boolean; interactive: boolean }): string[] {
  return [
    ...STATE_DEPENDENT_TOOLS,
    ...(options.delegated ? [] : PLAN_MODE_TOOLS),
    ...(options.interactive ? [CANCEL_APPROVAL_TOOL] : []),
  ];
}

export interface ToolSurfaceStabilizerInput {
  /** Surface epoch identity: changes at compaction generation or model/provider switch. */
  epoch: string;
  /**
   * Every tool the agent could ever be given in this run: fixed exclusions
   * already applied, state exclusions not. Trust disallow is applied here.
   */
  universe: readonly FunctionDefinition[];
  /** The adaptive selection for the current state. */
  fresh: ToolExposureResult;
  /** State-dependent tools to include from the epoch's first request. */
  early: readonly string[];
  /**
   * Schema token budget for the epoch's first surface. Every eagerly loaded tool that
   * fits is sent from the start: loading one later through tool-search would
   * change the surface and re-bill the whole cached prefix, while sending it
   * early costs only cached reads. Optional on-demand tools stay discoverable.
   */
  schemaBudget?: number;
  /** Optional schemas to leave discoverable until activated. Core, pinned and requested tools always win. */
  deferUntilRequested?: (name: string) => boolean;
  disallowed?: readonly string[];
  estimateTokens: (text: string) => number;
}

export class ToolSurfaceStabilizer {
  private epoch: string | undefined;
  private sent = new Set<string>();

  /** Names transmitted so far in the current epoch. */
  getSentNames(): readonly string[] {
    return [...this.sent];
  }

  reset(): void {
    this.epoch = undefined;
    this.sent.clear();
  }

  stabilize(input: ToolSurfaceStabilizerInput): ToolExposureResult {
    if (input.epoch !== this.epoch) {
      this.epoch = input.epoch;
      this.sent.clear();
    }
    const disallowed = input.disallowed ?? [];
    const universe = new Map(input.universe
      .filter(definition => !matchesAnyToolGlob(definition.function.name, disallowed))
      .map(definition => [definition.function.name, definition]));

    // Safety-relevant removal is immediate: tools that are no longer
    // registered or are newly disallowed leave the surface.
    for (const name of [...this.sent]) if (!universe.has(name)) this.sent.delete(name);

    const seeding = this.sent.size === 0;
    for (const definition of input.fresh.exposed) {
      const name = definition.function.name;
      // Discovery is decided below from what this surface still lacks.
      if (name !== TOOL_SEARCH_TOOL_NAME && universe.has(name)) this.sent.add(name);
    }
    for (const name of input.early) if (universe.has(name)) this.sent.add(name);
    if (seeding && input.schemaBudget !== undefined) this.seed(universe, input.schemaBudget, input.estimateTokens, input.deferUntilRequested);
    // tool-search joins once something is left to discover and then stays for
    // the epoch; removing it would change the surface as much as adding it.
    const undiscovered = [...universe.keys()].some(name => name !== TOOL_SEARCH_TOOL_NAME && !this.sent.has(name));
    if (undiscovered && universe.has(TOOL_SEARCH_TOOL_NAME)) this.sent.add(TOOL_SEARCH_TOOL_NAME);

    const exposed = [...this.sent].sort().map(name => universe.get(name)!);
    // Deferred = discoverable but not transmitted. The fresh catalogue already
    // honours state and intent eligibility; sticky/early tools just leave it.
    const deferred = input.fresh.deferred.filter(tool => !this.sent.has(tool.name)
      && tool.name !== TOOL_SEARCH_TOOL_NAME);
    const exposedTokens = exposed.reduce((sum, definition) =>
      sum + input.estimateTokens(JSON.stringify(definition)), 0);
    return { exposed, deferred, exposedTokens };
  }

  /**
   * Fill the epoch's first surface with the rest of the universe while it fits
   * the budget, cheapest schemas first (name breaks ties). Cost order keeps
   * the most tools loaded per token and stops one server's large schemas —
   * which would otherwise sort together by their shared name prefix — from
   * crowding out everything else; whatever does not fit stays discoverable.
   */
  private seed(
    universe: ReadonlyMap<string, FunctionDefinition>,
    budget: number,
    estimateTokens: (text: string) => number,
    deferUntilRequested?: (name: string) => boolean,
  ): void {
    const tokens = (name: string) => estimateTokens(JSON.stringify(universe.get(name)));
    let used = [...this.sent].filter(name => name !== TOOL_SEARCH_TOOL_NAME)
      .reduce((sum, name) => sum + tokens(name), 0);
    const canDiscover = universe.has(TOOL_SEARCH_TOOL_NAME);
    const rest = [...universe.keys()]
      .filter(name => name !== TOOL_SEARCH_TOOL_NAME && !this.sent.has(name))
      .filter(name => !canDiscover || !deferUntilRequested?.(name))
      .map(name => ({ name, cost: tokens(name) }))
      .sort((a, b) => a.cost - b.cost || (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    for (const { name, cost } of rest) {
      if (used + cost > budget) continue;
      this.sent.add(name);
      used += cost;
    }
  }
}
