import { describe, expect, it } from 'vitest';
import { CORE_TOOL_NAMES, TOOL_SEARCH_TOOL_NAME, renderDeferredToolCatalogue } from '@tools/ToolExposurePolicy.js';
import { selectRuntimeToolSurface, type RuntimeToolSelectionContext } from '@tools/runtimeToolSelection.js';
import {
  ToolSurfaceStabilizer, earlySurfaceTools,
} from '@tools/ToolSurfaceStabilizer.js';
import type { FunctionDefinition } from '../../types/index.js';

const estimate = (text: string) => Math.ceil(text.length / 4);
const def = (name: string, size = 100): FunctionDefinition => ({
  type: 'function',
  function: { name, description: `Does ${name}. ${'x'.repeat(size)}`, parameters: { type: 'object', properties: {} } },
}) as FunctionDefinition;

const names = ['bash-output', 'kill-shell', 'wait', 'cancel-agent', 'cleanup-call', 'read-checkpoint', 'read-history',
  'write-plan', 'exit-plan-mode', 'web-fetch', 'tree', 'scheduled-tasks', 'mcp_a', 'mcp_b', 'mcp_c'];
const universe = [...CORE_TOOL_NAMES, ...names, TOOL_SEARCH_TOOL_NAME, 'cancel-approval'].map(n => def(n));
const idle: RuntimeToolSelectionContext = { planModeActive: false };

function run(
  stabilizer: ToolSurfaceStabilizer,
  opts: {
    context?: RuntimeToolSelectionContext; activated?: string[]; requested?: string[]; budget?: number;
    pinned?: string[]; epoch?: string; disallowed?: string[]; universe?: FunctionDefinition[];
    early?: string[]; seedBudget?: number; deferUntilRequested?: (name: string) => boolean;
  } = {},
) {
  const defs = opts.universe ?? universe;
  const fresh = selectRuntimeToolSurface({
    context: opts.context ?? idle, definitions: defs, schemaBudget: opts.budget ?? 1_000_000,
    activated: opts.activated, requested: opts.requested, pinned: opts.pinned,
    disallowed: opts.disallowed, estimateTokens: estimate,
  });
  const result = stabilizer.stabilize({
    deferUntilRequested: opts.deferUntilRequested,
    epoch: opts.epoch ?? 'p/m/none', universe: defs, fresh,
    early: opts.early ?? earlySurfaceTools({ delegated: false, interactive: true }),
    disallowed: opts.disallowed, estimateTokens: estimate,
    ...(opts.seedBudget === undefined ? {} : { schemaBudget: opts.seedBudget }),
  });
  return { fresh, result, names: result.exposed.map(d => d.function.name) };
}

describe('earlySurfaceTools', () => {
  it('omits plan tools for delegates and cancel-approval when nobody can be asked', () => {
    const delegated = earlySurfaceTools({ delegated: true, interactive: false });
    expect(delegated).not.toContain('write-plan');
    expect(delegated).not.toContain('cancel-approval');
    expect(earlySurfaceTools({ delegated: false, interactive: true })).toEqual(
      expect.arrayContaining(['send-message', 'wait', 'write-plan', 'exit-plan-mode', 'cancel-approval']));
  });
});

describe('ToolSurfaceStabilizer', () => {
  it('sends state-dependent tools from the first request and never changes on state flips', () => {
    const s = new ToolSurfaceStabilizer();
    const first = run(s);
    expect(first.names).toEqual(expect.arrayContaining(['send-message', 'bash-output', 'kill-shell', 'wait',
      'cancel-agent', 'cleanup-call', 'read-checkpoint', 'read-history', 'write-plan', 'exit-plan-mode', 'cancel-approval']));
    const contexts: RuntimeToolSelectionContext[] = [
      { planModeActive: true, hasPersistentAgent: true, hasToolResults: true, hasCheckpoint: true,
        backgroundTasks: [{ kind: 'shell', status: 'running' }, { kind: 'agent', status: 'running' }] },
      { planModeActive: false, backgroundTasks: [] },
      { planModeActive: true, backgroundTasks: [{ kind: 'shell', status: 'done' }] },
    ];
    for (const context of contexts) {
      expect(run(s, { context }).names).toEqual(first.names);
    }
  });

  it('is sorted by name and byte-identical across requests', () => {
    const s = new ToolSurfaceStabilizer();
    const a = run(s);
    expect(a.names).toEqual([...a.names].sort());
    const b = run(s, { activated: ['mcp_a'], requested: ['mcp_a'] });
    expect(b.names).toEqual([...b.names].sort());
    expect(run(s).result.exposed.map(d => JSON.stringify(d))).toEqual(b.result.exposed.map(d => JSON.stringify(d)));
  });

  it('only grows: tool-search batch replacement and LRU pressure never shrink it', () => {
    const s = new ToolSurfaceStabilizer();
    const base = run(s, { budget: 1 });
    const withA = run(s, { budget: 1, requested: ['mcp_a', 'mcp_b'], activated: ['mcp_a', 'mcp_b'] });
    expect(withA.names).toEqual(expect.arrayContaining(['mcp_a', 'mcp_b']));
    const replaced = run(s, { budget: 1, requested: ['mcp_c'], activated: ['mcp_c'] });
    expect(replaced.names).toEqual(expect.arrayContaining([...withA.names, 'mcp_c']));
    // Adaptive would have evicted the earlier batch under this budget.
    expect(replaced.fresh.exposed.map(d => d.function.name)).not.toContain('mcp_a');
    expect(replaced.names.length).toBeGreaterThanOrEqual(base.names.length + 3);
  });

  it('keeps required/pinned and approval tools once sent', () => {
    const s = new ToolSurfaceStabilizer();
    run(s, { pinned: ['web-fetch'] });
    expect(run(s).names).toContain('web-fetch');
  });

  it('catalogue lists exactly the tools not transmitted', () => {
    const s = new ToolSurfaceStabilizer();
    const first = run(s);
    const sent = new Set(first.names);
    expect(first.result.deferred.map(t => t.name).sort()).toEqual(
      ['mcp_a', 'mcp_b', 'mcp_c', 'tree', 'web-fetch'].filter(n => !sent.has(n)).sort());
    const second = run(s, { requested: ['tree'], activated: ['tree'] });
    expect(second.result.deferred.map(t => t.name)).not.toContain('tree');
    const sent2 = new Set(second.names);
    for (const t of second.result.deferred) expect(sent2.has(t.name)).toBe(false);
    expect(renderDeferredToolCatalogue(second.result.deferred)).not.toContain('- tree:');
  });

  it('intent-gated tools are not seeded early but stick once transmitted', () => {
    const s = new ToolSurfaceStabilizer();
    expect(run(s).names).not.toContain('scheduled-tasks');
    const asked = run(s, { context: { ...idle, latestUserText: 'schedule this daily' }, requested: ['scheduled-tasks'] });
    expect(asked.names).toContain('scheduled-tasks');
    expect(run(s, { context: { ...idle, latestUserText: 'hello' } }).names).toContain('scheduled-tasks');
  });

  it('trust disallow and unregistered tools are removed immediately', () => {
    const s = new ToolSurfaceStabilizer();
    expect(run(s).names).toContain('wait');
    expect(run(s, { disallowed: ['wait', 'mcp_*'] }).names).not.toContain('wait');
    // Allowed again later: returns (additive growth).
    expect(run(s).names).toContain('wait');
    const without = universe.filter(d => d.function.name !== 'tree' && d.function.name !== 'kill-shell');
    run(s, { requested: ['tree'] });
    const gone = run(s, { universe: without });
    expect(gone.names).not.toContain('tree');
    expect(gone.names).not.toContain('kill-shell');
  });

  it('resets on a new epoch (compaction generation or model switch) and may shrink', () => {
    const s = new ToolSurfaceStabilizer();
    run(s, { requested: ['mcp_a'], activated: ['mcp_a'] });
    expect(run(s).names).toContain('mcp_a');
    const afterCompaction = run(s, { epoch: 'p/m/ckpt-1' });
    expect(afterCompaction.names).not.toContain('mcp_a');
    run(s, { epoch: 'p/m/ckpt-1', requested: ['mcp_b'] });
    expect(run(s, { epoch: 'p/other-model/ckpt-1' }).names).not.toContain('mcp_b');
  });

  it('preserves access to extensions, pinned tools and already loaded schemas', () => {
    const opts = {
      seedBudget: 1_000_000, pinned: ['mcp_b'], deferUntilRequested: (name: string) => name.startsWith('mcp_'),
    };
    const s = new ToolSurfaceStabilizer();
    const first = run(s, opts);
    expect(first.names).toContain('mcp_b');
    expect(first.result.deferred.map(t => t.name)).toContain('mcp_a');
    const loaded = run(s, { ...opts, requested: ['mcp_a'] });
    expect(loaded.names).toContain('mcp_a');
    expect(run(s, opts).names).toEqual(loaded.names);
    const fallback = run(new ToolSurfaceStabilizer(), { ...opts, disallowed: [TOOL_SEARCH_TOOL_NAME] });
    expect(fallback.names).toContain('mcp_a');
    expect(fallback.names).not.toContain(TOOL_SEARCH_TOOL_NAME);
  });

  it('seeds every tool that fits the budget, so nothing needs loading and tool-search is not sent', () => {
    const stabilizer = new ToolSurfaceStabilizer();
    const first = run(stabilizer, { budget: 500, seedBudget: 1_000_000 });
    expect(first.fresh.exposed.map(d => d.function.name)).toContain(TOOL_SEARCH_TOOL_NAME);
    expect(first.names).toEqual(universe.map(d => d.function.name).filter(n => n !== TOOL_SEARCH_TOOL_NAME).sort());
    expect(first.result.deferred).toEqual([]);
    // Later adaptive selections still list tool-search; the surface must not change.
    expect(run(stabilizer, { budget: 500, seedBudget: 1_000_000, context: { planModeActive: true } }).names).toEqual(first.names);
  });

  it('keeps what does not fit discoverable, and tool-search stays once sent', () => {
    const stabilizer = new ToolSurfaceStabilizer();
    const big = def('mcp_huge', 40_000);
    const defs = [...universe, big];
    const first = run(stabilizer, { universe: defs, seedBudget: 5_000 });
    expect(first.names).not.toContain('mcp_huge');
    expect(first.names).toContain(TOOL_SEARCH_TOOL_NAME);
    expect(first.result.deferred.map(t => t.name)).toEqual(['mcp_huge']);
    const loaded = run(stabilizer, { universe: defs, seedBudget: 5_000, requested: ['mcp_huge'] });
    expect(loaded.names).toEqual([...first.names, 'mcp_huge'].sort());
    expect(loaded.names).toContain(TOOL_SEARCH_TOOL_NAME);
  });

  it('seeds the cheapest schemas first, so one server\'s large tools cannot crowd out the rest', () => {
    const stabilizer = new ToolSurfaceStabilizer();
    // Large tools whose names sort ahead of everything else.
    const large = ['aaa_mcp_1', 'aaa_mcp_2', 'aaa_mcp_3'].map(n => def(n, 4_000));
    const defs = [...universe, ...large];
    const small = universe.map(d => d.function.name).filter(n => n !== TOOL_SEARCH_TOOL_NAME);
    const smallTokens = universe.filter(d => d.function.name !== TOOL_SEARCH_TOOL_NAME)
      .reduce((sum, d) => sum + estimate(JSON.stringify(d)), 0);
    // Room for every small tool, or for one large tool plus some small ones.
    const first = run(stabilizer, { universe: defs, seedBudget: smallTokens + 500 });
    expect(first.names).toEqual(expect.arrayContaining(small));
    for (const d of large) expect(first.names).not.toContain(d.function.name);
    expect(first.result.deferred.map(t => t.name).sort()).toEqual(['aaa_mcp_1', 'aaa_mcp_2', 'aaa_mcp_3']);
  });

  it('adaptive selection is untouched by the stabilizer module (state exclusions still apply)', () => {
    const fresh = selectRuntimeToolSurface({
      context: idle, definitions: universe, schemaBudget: 1_000_000, estimateTokens: estimate,
    });
    const exposed = fresh.exposed.map(d => d.function.name);
    expect(exposed).not.toContain('wait');
    expect(exposed).not.toContain('write-plan');
    expect(exposed).not.toContain('send-message');
  });
});
