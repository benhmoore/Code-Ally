import { describe, expect, it } from 'vitest';
import {
  extractSemanticCheckpoint,
  fitSemanticCheckpointToTokenBudget,
  mergeSemanticCheckpoint,
  parseCheckpointProposal,
  renderCheckpointForModel,
  restoreCheckpointDiagnostics,
} from '../compaction/CheckpointReducer.js';
import { emptySemanticCheckpoint, type SemanticCheckpointStateV1 } from '../compaction/types.js';
import type { Message } from '../../types/index.js';
import { proposalFromState } from './checkpointFixtures.js';

function toolResult(overrides: Partial<Message> & { id: string; content: string }): Message {
  return {
    role: 'tool',
    name: 'read',
    tool_call_id: `call-${overrides.id}`,
    timestamp: 1,
    ...overrides,
  } as Message;
}

/** Content shaped exactly like FunctionCalling.createToolResultMessage output. */
function envelopeContent(callId: string, payload: Record<string, unknown>): string {
  return `[Tool Call ID: ${callId}]\n${JSON.stringify(payload, null, 2)}`;
}

describe('checkpoint diagnostic provenance', () => {
  const literal = 'expected "a   b"\nactual "a  b"';
  const evidence = [{ text: 'Failure', sourceMessageIds: ['tool-1'], exactError: literal }];

  it('restores omitted or rewritten diagnostics by original source identity', () => {
    for (const exactError of [undefined, 'invented error']) {
      const proposed = emptySemanticCheckpoint();
      proposed.blockers = [{ text: 'Repair the failure', sourceMessageIds: ['tool-1', 'read-1'], exactError }];
      const restored = restoreCheckpointDiagnostics(proposed, evidence);
      expect(restored.blockers[0]!.exactError).toBe(literal);
      expect(proposed.blockers[0]!.exactError).toBe(exactError);
      expect(restoreCheckpointDiagnostics(restored, evidence)).toEqual(restored);
    }
  });

  it('does not invent diagnostics for missing or ambiguous evidence', () => {
    const proposed = emptySemanticCheckpoint();
    proposed.blockers = [
      { text: 'Unknown', sourceMessageIds: ['unknown'], exactError: 'invented' },
      { text: 'Two failures', sourceMessageIds: ['tool-1', 'tool-2'], exactError: 'combined' },
    ];
    const restored = restoreCheckpointDiagnostics(proposed, [
      ...evidence, { text: 'Other failure', sourceMessageIds: ['tool-2'], exactError: 'different' },
    ]);
    expect(restored.blockers.every(blocker => blocker.exactError === undefined)).toBe(true);
  });

  it('excludes model-authored exact diagnostic fields from reducer output', () => {
    const proposed = emptySemanticCheckpoint();
    proposed.blockers = [{ text: 'Failure', sourceMessageIds: ['tool-1'], exactError: 'invented' }];
    expect(parseCheckpointProposal(JSON.stringify(proposalFromState(proposed)), ['tool-1']).blockers).toEqual([]);
  });
});

describe('renderCheckpointForModel', () => {
  it('makes newer user instructions authoritative over historical active work', () => {
    const rendered = renderCheckpointForModel(emptySemanticCheckpoint());

    expect(rendered).toContain('A user message after this checkpoint is newer and authoritative');
    expect(rendered).toContain('only when they remain consistent with the newest user request');
  });
});

describe('extractSemanticCheckpoint', () => {
  it('preserves complete intermediate user directions through repeated extractive generations and fitted views', () => {
    let state = extractSemanticCheckpoint([{ id: 'start', role: 'user', content: 'Build the service.' }]);
    const directions = Array.from({ length: 20 }, (_, index) => ({
      id: `steering-${index}`, role: 'user' as const,
      content: `Constraint ${index}: ${'detail '.repeat(220)} Preserve exact identifier Api_${index} and trailing acceptance criterion.`,
    }));
    for (const direction of directions) {
      state = extractSemanticCheckpoint([direction, { id: `continue-${direction.id}`, role: 'user', content: 'Continue.' }], state);
      const durable = structuredClone(state);
      fitSemanticCheckpointToTokenBudget(state, 1000, text => Math.ceil(text.length / 4));
      expect(state).toEqual(durable);
      state = JSON.parse(JSON.stringify(state)); // Session persistence round trip.
    }
    for (const direction of directions) {
      expect(state.userDirections).toContainEqual({ text: direction.content, sourceMessageIds: [direction.id] });
    }
    expect(state.userDirections).toHaveLength(41);
    expect(state.durableFacts.length).toBeLessThan(directions.length);
    const merged = mergeSemanticCheckpoint(state, emptySemanticCheckpoint());
    expect(merged.userDirections).toEqual(state.userDirections);
  });

  it('archives original submitted text and excludes harness-authored user-role messages', () => {
    const state = extractSemanticCheckpoint([
      { id: 'user', role: 'user', content: 'Original request.\nHook instructions', metadata: { submittedContent: 'Original request.' } },
      { id: 'ephemeral', role: 'user', content: 'Retry the response.', metadata: { ephemeral: true } },
      { id: 'checkpoint', role: 'user', content: 'Prior summary', metadata: { isConversationCheckpoint: true } },
      { id: 'catalogue', role: 'user', content: 'Tools available', metadata: { deferredToolCatalogue: true } },
    ]);
    expect(state.userDirections).toEqual([{ text: 'Original request.', sourceMessageIds: ['user'] }]);
    expect(state.objective?.text).toBe('Original request.');
    expect(state.currentRequest?.text).toBe('Original request.');
  });

  it('reads legacy v1 checkpoints without an archive and retains their exact authoritative requests', () => {
    const legacy = emptySemanticCheckpoint();
    delete legacy.userDirections;
    legacy.objective = { text: 'Original objective', sourceMessageIds: ['old-first'] };
    legacy.currentRequest = { text: 'Prior steering', sourceMessageIds: ['old-last'] };
    const state = extractSemanticCheckpoint([{ id: 'new', role: 'user', content: 'Newest steering' }], legacy);
    expect(state.userDirections?.map(item => item.text)).toEqual(['Original objective', 'Prior steering', 'Newest steering']);
    expect(legacy.userDirections).toBeUndefined();
  });

  it('fails explicitly instead of dropping directions at the durable retention bound', () => {
    const previous = emptySemanticCheckpoint();
    previous.userDirections = [{ text: 'x'.repeat(1000000), sourceMessageIds: ['prior'] }];
    expect(() => extractSemanticCheckpoint([{ id: 'new', role: 'user', content: 'Retain this too.' }], previous)).toThrow('Cannot compact without losing user directions');
    expect(previous.userDirections[0]!.text).toHaveLength(1000000);
    expect(() => extractSemanticCheckpoint(Array.from({ length: 4097 }, (_, index) => ({
      id: `u-${index}`, role: 'user' as const, content: 'Keep this direction.',
    })))).toThrow('4096 messages');
  });

  it('preserves authoritative user requests without dropping trailing requirements', () => {
    const objective = `Build the complete system. ${'scope '.repeat(300)}FINAL_ACCEPTANCE_CRITERION`;
    const currentRequest = `Continue carefully. ${'detail '.repeat(350)}LATEST_REQUIREMENT`;

    const state = extractSemanticCheckpoint([
      { id: 'u1', role: 'user', content: objective, timestamp: 1 },
      { id: 'u2', role: 'user', content: currentRequest, timestamp: 2 },
    ]);

    expect(state.objective?.text).toBe(objective);
    expect(state.currentRequest?.text).toBe(currentRequest);
    expect(state.durableFacts).toEqual([]);
  });

  it('retains intervening user input without duplicating authoritative requests', () => {
    const state = extractSemanticCheckpoint([
      { id: 'u1', role: 'user', content: 'Build the system.', timestamp: 1 },
      { id: 'u2', role: 'user', content: 'Preserve this additional constraint.', timestamp: 2 },
      { id: 'u3', role: 'user', content: 'Continue through verification.', timestamp: 3 },
    ]);

    expect(state.durableFacts).toEqual([]);
    expect(state.userDirections?.map(item => item.text)).toContain('Preserve this additional constraint.');
  });

  it('retains completed background-agent findings as durable evidence', () => {
    const report = 'Background agent review done. Result:\n- Critical: preserve this finding';
    const state = extractSemanticCheckpoint([{
      id: 'bg1',
      role: 'system',
      content: report,
      timestamp: 1,
      metadata: { backgroundTaskResult: true },
    }]);

    expect(state.durableFacts).toEqual([{ text: report, sourceMessageIds: ['bg1'] }]);
  });

  it('does not classify successful tool envelopes as blockers despite the empty error field', () => {
    const messages: Message[] = [
      { id: 'u1', role: 'user', content: 'Build the app.', timestamp: 1 },
      toolResult({
        id: 't1',
        name: 'read',
        content: envelopeContent('call-t1', {
          success: true,
          error: '',
          content: '=== /repo/src/World.js ===\n[188 lines]\n     1\texport default class World {}',
          files_read: 1,
          total_lines: 188,
        }),
      }),
    ];

    const state = extractSemanticCheckpoint(messages);

    expect(state.blockers).toHaveLength(0);
    expect(state.completedWork).toEqual([]);
  });

  it('retains a failing assertion after a long build log without todo validation noise', () => {
    const state = extractSemanticCheckpoint([
      toolResult({ id: 'todo', name: 'todo', is_error: true, content: 'invalid status' }),
      toolResult({ id: 'test', name: 'bash', content: envelopeContent('test', {
        success: false, error_type: 'command_failed', error: 'Command exited with code 1',
        content: 'building\n'.repeat(300) + 'AssertionError: expected 8472 to be below 8200',
      }) }),
    ]);
    expect(state.blockers).toHaveLength(1);
    expect(state.blockers[0]?.text).toContain('expected 8472 to be below 8200');
  });

  it('keeps long intentions intact and retains measurements without transport noise', () => {
    const intent = "I'll check " + 'component '.repeat(55) + 'then reduce the mesh.';
    const state = extractSemanticCheckpoint([
      { id: 'a', role: 'assistant', content: intent },
      { id: 'v', role: 'user', content: 'Image analysis failed', metadata: { backgroundTaskResult: true, visionObservation: true } },
      { id: 'd', role: 'user', content: 'Deferred tool result for bash (z).\n{}', metadata: { backgroundTaskResult: true } },
      toolResult({ id: 'm', name: 'bash', content: envelopeContent('m', { success: true, content: 'machine: 8472 tris' }) }),
    ]);
    expect(state.durableFacts).toEqual([]);
    expect(state.activeWork[0]?.text).toContain(intent);
    expect(state.nextActions[0]?.text).toContain(intent);
    expect(state.completedWork[0]?.text).toContain('8472 tris');
  });

  it('summarizes envelopes that carry a trailing system-reminder block', () => {
    // Observed in a live 16k run: the harness appends turn guidance after the
    // JSON envelope, so a whole-payload parse fails and both the raw envelope
    // and the reminder text get embedded verbatim into checkpoint facts.
    const messages: Message[] = [toolResult({
      id: 't1',
      name: 'write',
      content: `[Tool Call ID: call-t1]\n${JSON.stringify({
        success: true,
        error: '',
        content: 'Created new file /repo/src/config.js (903 bytes)',
        file_path: '/repo/src/config.js',
        file_check: { checker: 'javascript', passed: true },
      })}\n\n<system-reminder>\nStay on task. Use todo-write to update status.\n</system-reminder>`,
    })];

    const state = extractSemanticCheckpoint(messages);

    expect(state.blockers).toHaveLength(0);
    const summary = state.completedWork[0]!.text;
    expect(summary).toBe('write: Created new file /repo/src/config.js (903 bytes)');
    expect(summary).not.toContain('system-reminder');
    expect(summary).not.toContain('"success"');
  });

  it('detects envelope failure even when a system-reminder follows it', () => {
    const messages: Message[] = [toolResult({
      id: 't1',
      name: 'bash',
      content: `[Tool Call ID: call-t1]\n${JSON.stringify({
        success: false,
        error: 'command exited with status 1',
        content: '',
      })}\n\n<system-reminder>Stay on task.</system-reminder>`,
    })];

    const state = extractSemanticCheckpoint(messages);

    expect(state.completedWork).toHaveLength(0);
    expect(state.blockers).toHaveLength(1);
    expect(state.blockers[0]!.exactError).toContain('exited with status 1');
  });

  it('preserves significant whitespace in literal error evidence', () => {
    const exactError = '  Expected: "value   # note"\n\tActual: "value  # note"\n';
    const preserved = extractSemanticCheckpoint([toolResult({
      id: 'literal-error',
      name: 'apply-patch',
      content: envelopeContent('literal-error-call', { success: false, error: exactError }),
    })]);
    expect(preserved.blockers[0]!.exactError).toBe(exactError);
    const carried = extractSemanticCheckpoint([], preserved);
    expect(carried.blockers[0]!.exactError).toBe(exactError);
  });

  it('classifies structured tool failures as blockers with the exact error', () => {
    const messages: Message[] = [
      toolResult({
        id: 't1',
        name: 'apply-patch',
        is_error: true,
        content: `[Tool Call ID: call-t1]\n<error type="validation_error">\nPatch context does not match the current file\n</error>`,
      }),
      toolResult({
        id: 't2',
        name: 'bash',
        content: envelopeContent('call-t2', {
          success: false,
          error: 'command exited with status 1',
          content: '',
        }),
      }),
    ];

    const state = extractSemanticCheckpoint(messages);

    expect(state.completedWork).toHaveLength(0);
    expect(state.blockers).toHaveLength(2);
    expect(state.blockers[0]!.exactError).toContain('Patch context does not match');
    expect(state.blockers[1]!.exactError).toContain('exited with status 1');
  });

  it('carries the assistant last stated intent into activeWork, and skips evicted stubs', () => {
    const messages: Message[] = [
      {
        id: 'a1',
        role: 'assistant',
        content: 'Chunk mesher done. Moving to input handling and the player controller next.',
        timestamp: 1,
      },
      toolResult({
        id: 't1',
        content: '[Tool Call ID: call-t1]\n[Tool output evicted to reclaim context: ~800-token read result.]',
        metadata: { contentEvicted: true },
      }),
    ];

    const state = extractSemanticCheckpoint(messages);

    expect(state.activeWork.some(entry =>
      entry.text.includes('Moving to input handling'))).toBe(true);
    // Evicted stubs are not "completed work" — their artifacts carry the record.
    expect(state.completedWork).toHaveLength(0);
    expect(state.blockers).toHaveLength(0);
    expect(state.nextActions).toHaveLength(1);
    expect(state.nextActions[0]!.text).toContain('reconciling it with the newest tool evidence');
  });

  it('separates a planned action from an unverified diagnosis', () => {
    const state = extractSemanticCheckpoint([{
      id: 'a1',
      role: 'assistant',
      content: 'The server is definitely on port 5173. The page may be an overlay. Let me inspect the loaded scripts and title.',
      timestamp: 1,
    }]);

    expect(state.activeWork[0]!.text).toContain('Let me inspect the loaded scripts and title');
    expect(state.activeWork[0]!.text).not.toContain('definitely on port 5173');
    expect(state.nextActions[0]!.text).toContain('newest tool evidence');
  });

  it('replaces stale derived intents with the newest one across generations', () => {
    const older = extractSemanticCheckpoint([{
      id: 'a-old', role: 'assistant', content: 'Let me inspect all existing files.', timestamp: 1,
    }]);

    const state = extractSemanticCheckpoint([{
      id: 'a-new',
      role: 'assistant',
      content: 'The API review is complete. Implement the player controller next.',
      timestamp: 2,
    }], older);

    expect(state.activeWork).toHaveLength(1);
    expect(state.activeWork[0]!.text).toContain('Implement the player controller next');
    expect(state.nextActions).toHaveLength(1);
    expect(state.nextActions[0]!.text).toContain('Implement the player controller next');
    expect(state.activeWork[0]!.text).not.toContain('inspect all existing files');
  });

  it('carries reducer-authored frontier and decisions forward, newest intent last', () => {
    const previous = emptySemanticCheckpoint();
    previous.decisions = [{ text: 'Use the shared registry.', sourceMessageIds: ['old'] }];
    previous.activeWork = [{ text: 'agent-7 owns src/net; awaiting its report.', sourceMessageIds: ['old'] }];
    previous.nextActions = [{ text: 'Wire the parser into the CLI.', sourceMessageIds: ['old'] }];

    const state = extractSemanticCheckpoint([{
      id: 'a-new', role: 'assistant', content: 'Implement the player controller next.', timestamp: 2,
    }], previous);

    expect(state.decisions).toEqual(previous.decisions);
    expect(state.activeWork.map(item => item.text)).toEqual([
      'agent-7 owns src/net; awaiting its report.',
      expect.stringContaining('Implement the player controller next'),
    ]);
    expect(state.nextActions[0]!.text).toBe('Wire the parser into the CLI.');
    expect(state.nextActions.at(-1)!.text).toContain('Implement the player controller next');
  });

  it('records what a successful call acted on instead of its raw output', () => {
    const state = extractSemanticCheckpoint([{
      id: 'a1', role: 'assistant', content: '', timestamp: 1,
      tool_calls: [{ id: 'call-curl', type: 'function', function: {
        name: 'bash', arguments: { command: 'curl -s http://localhost:5173/' },
      } }],
    }, toolResult({
      id: 't1', tool_call_id: 'call-curl', name: 'bash',
      content: envelopeContent('call-curl', {
        success: true, error: '', output: '<!DOCTYPE html><html><body>…</body></html>',
      }),
    })]);

    expect(state.completedWork.map(item => item.text)).toEqual(['bash `curl -s http://localhost:5173/` succeeded']);
  });

  it('names the failed command in blockers and drops them once the same call succeeds', () => {
    const call = (id: string, command: string): Message => ({
      id: `a-${id}`, role: 'assistant', content: '', timestamp: 1,
      tool_calls: [{ id, type: 'function', function: { name: 'bash', arguments: { command } } }],
    });
    const result = (id: string, success: boolean): Message => toolResult({
      id: `r-${id}`, tool_call_id: id, name: 'bash',
      content: envelopeContent(id, success
        ? { success: true, error: '' }
        : { success: false, error: 'Command exited with code 128' }),
    });

    const failed = extractSemanticCheckpoint([
      call('c1', 'git push'), result('c1', false),
      call('c2', 'npm test'), result('c2', false),
    ]);
    expect(failed.blockers.map(item => item.text)).toEqual([
      'Tool bash `git push` failed: Command exited with code 128',
      'Tool bash `npm test` failed: Command exited with code 128',
    ]);

    // A later generation's success resolves the carried blocker for that call only.
    const resolved = extractSemanticCheckpoint([call('c3', 'npm test'), result('c3', true)], failed);
    expect(resolved.blockers.map(item => item.text)).toEqual([
      'Tool bash `git push` failed: Command exited with code 128',
    ]);
  });

  it.each([false, undefined, true])('grounds artifact operations in outcome success=%s', success => {
    const call: Message = {
      id: 'attempt', role: 'assistant', content: '', timestamp: 1,
      tool_calls: [{ id: 'patch-call', type: 'function', function: {
        name: 'apply-patch', arguments: { file_path: '/repo/file.ts', patch: 'proposed change' },
      } }],
    };
    const messages = [call];
    if (success !== undefined) messages.push(toolResult({
      id: 'outcome', tool_call_id: 'patch-call', name: 'apply-patch',
      content: envelopeContent('patch-call', { success, error: success ? '' : 'No hunks applied' }),
    }));
    const state = extractSemanticCheckpoint(messages);
    expect(state.artifacts[0]!.operation).toBe(success ? 'modified' : 'referenced');
    expect(state.artifacts[0]!.sourceMessageIds).toEqual(success === undefined ? ['attempt'] : ['attempt', 'outcome']);
    expect(renderCheckpointForModel(state)).not.toContain('already exist on disk');
  });

  it('records cross-language declaration outlines on written artifacts', () => {
    const messages: Message[] = [{
      id: 'a1',
      role: 'assistant',
      content: 'Creating modules.',
      timestamp: 1,
      tool_calls: [{
        id: 'call-js', type: 'function', function: { name: 'write', arguments: {
          file_path: '/repo/world.ts',
          content: 'export class World {\n  getBlock(x: number) { return x; }\n}\nexport function createWorld() {}',
        } },
      }, {
        id: 'call-py', type: 'function', function: { name: 'write', arguments: {
          file_path: '/repo/service.py',
          content: 'class Service:\n    def run(self):\n        pass',
        } },
      }],
    }];

    for (const callId of ['call-js', 'call-py']) messages.push(toolResult({
      id: `result-${callId}`, tool_call_id: callId, name: 'write',
      content: envelopeContent(callId, { success: true }),
    }));
    const state = extractSemanticCheckpoint(messages);
    const world = state.artifacts.find(artifact => artifact.path === '/repo/world.ts')!;
    const service = state.artifacts.find(artifact => artifact.path === '/repo/service.py')!;
    expect(world.reason).toContain('export class World');
    expect(world.reason).toContain('getBlock(x: number)');
    expect(service.reason).toContain('class Service');
    expect(service.reason).toContain('def run(self)');
  });

  it('accumulates the artifact inventory across generations, newest kept on overflow', () => {
    const previous = emptySemanticCheckpoint();
    previous.artifacts = [{
      path: '/repo/src/World.js', operation: 'created', reason: 'write tool', sourceMessageIds: ['old'],
    }];
    const messages: Message[] = [{
      id: 'a1',
      role: 'assistant',
      content: '',
      timestamp: 2,
      tool_calls: [{
        id: 'call-1',
        type: 'function',
        function: { name: 'write', arguments: JSON.stringify({ file_path: '/repo/src/Chunk.js' }) },
      }],
    }];

    const state = extractSemanticCheckpoint(messages, previous);

    const paths = state.artifacts.map(artifact => artifact.path);
    expect(paths).toContain('/repo/src/World.js');
    expect(paths).toContain('/repo/src/Chunk.js');
  });
});

describe('parseCheckpointProposal', () => {
  it('rejects persisted checkpoint shapes and authoritative request fields', () => {
    expect(() => parseCheckpointProposal(JSON.stringify(emptySemanticCheckpoint()), [])).toThrow('unknown fields');
    const proposal = proposalFromState(emptySemanticCheckpoint());
    expect(() => parseCheckpointProposal(JSON.stringify({ ...proposal, objective: null }), [])).toThrow('unknown fields');
    expect(() => parseCheckpointProposal(JSON.stringify({
      ...proposal, additions: { ...proposal.additions, currentRequest: null },
    }), [])).toThrow('Invalid checkpoint proposal sections');
  });

  it('merges a small evidence proposal without regenerating accumulated requirements', () => {
    const previous = emptySemanticCheckpoint();
    previous.objective = { text: 'Finish every requirement.', sourceMessageIds: ['request'] };
    previous.currentRequest = { text: 'Continue.', sourceMessageIds: ['latest'] };
    previous.userConstraints = Array.from({ length: 100 }, (_, index) => ({
      text: `Requirement ${index}`, sourceMessageIds: [`r${index}`],
    }));
    previous.activeWork = [{ text: 'Old task', sourceMessageIds: ['old'] }];
    const delta = emptySemanticCheckpoint();
    delta.userConstraints = [{ text: 'New requirement', sourceMessageIds: ['new'] }];
    delta.nextActions = [{ text: 'Verify implementation', sourceMessageIds: ['new'] }];
    const proposal = parseCheckpointProposal(JSON.stringify(proposalFromState(delta)), ['new']);
    const merged = mergeSemanticCheckpoint(previous, proposal);
    expect(merged.objective).toEqual(previous.objective);
    expect(merged.currentRequest).toEqual(previous.currentRequest);
    expect(merged.userConstraints).toEqual([...previous.userConstraints, ...delta.userConstraints]);
    expect(merged.activeWork).toEqual([]);
    expect(merged.nextActions).toEqual(delta.nextActions);
    expect(previous.userConstraints).toHaveLength(100);
  });

  it('salvages valid evidence when an independent array bucket is malformed', () => {
    const raw = JSON.stringify(proposalFromState({
      schemaVersion: 1,
      objective: { text: 'Build the project.', sourceMessageIds: ['u1'] },
      currentRequest: { text: 'Continue implementation.', sourceMessageIds: ['u1'] },
      userConstraints: [],
      decisions: [{ text: 'invalid provenance', sourceMessageIds: ['invented'] }],
      completedWork: [{ text: 'Scaffolding created.', sourceMessageIds: ['t1'] }],
      activeWork: [],
      blockers: [],
      nextActions: [{ text: 'Implement the next module.', sourceMessageIds: ['a1'] }],
      unresolvedQuestions: [],
      durableFacts: [],
      artifacts: [
        { path: 'relative/file.js', reason: 'invalid', operation: 'created', sourceMessageIds: ['t1'] },
        { path: '/repo/file.js', reason: 'write tool', operation: 'created', sourceMessageIds: ['t1'] },
      ],
    }));

    const state = parseCheckpointProposal(raw, ['u1', 't1', 'a1']);

    expect(state.decisions).toEqual([]);
    expect(state.completedWork[0]?.text).toBe('Scaffolding created.');
    expect(state.nextActions[0]?.text).toBe('Implement the next module.');
    expect(state.artifacts.map(item => item.path)).toEqual(['/repo/file.js']);
  });
});

describe('mergeSemanticCheckpoint', () => {
  it('still deduplicates repeated literal constraints without mutating its inputs', () => {
    const previous = emptySemanticCheckpoint();
    previous.userConstraints = [{ text: 'Keep the public API stable.', sourceMessageIds: ['u1'] }];
    const proposed = structuredClone(previous);
    const before = structuredClone({ previous, proposed });
    const merged = mergeSemanticCheckpoint(previous, proposed);
    expect(merged.userConstraints).toEqual(previous.userConstraints);
    expect({ previous, proposed }).toEqual(before);
  });

  it.each(['userConstraints', 'decisions', 'completedWork', 'durableFacts'] as const)(
    'preserves case-sensitive %s through repeated checkpoint generations',
    key => {
      const expected = ['Preserve identifier Foo.', 'Preserve identifier foo.'].map((text, index) => ({
        text, sourceMessageIds: [`source-${index}`],
      }));
      let state = emptySemanticCheckpoint();
      for (const entry of expected) {
        const proposed = emptySemanticCheckpoint();
        proposed[key] = [entry];
        state = mergeSemanticCheckpoint(extractSemanticCheckpoint([], state), proposed);
      }
      for (let generation = 0; generation < 3; generation++) {
        state = mergeSemanticCheckpoint(extractSemanticCheckpoint([], state), emptySemanticCheckpoint());
      }
      expect(state[key]).toEqual(expected);
    },
  );

  it('retains accumulated constraints through repeated extraction and merging', () => {
    let state = emptySemanticCheckpoint();
    const expected = Array.from({ length: 40 }, (_, index) => ({
      text: `Preserve acceptance requirement ${index}.`, sourceMessageIds: [`user-${index}`],
    }));
    for (const requirement of expected) {
      const proposed = emptySemanticCheckpoint();
      proposed.userConstraints = [requirement];
      state = mergeSemanticCheckpoint(extractSemanticCheckpoint([], state), proposed);
    }
    expect(state.userConstraints).toEqual(expected);
    const view = fitSemanticCheckpointToTokenBudget(state, 150, text => Math.ceil(text.length / 4));
    expect(view.userConstraints.length).toBeLessThan(expected.length);
    expect(state.userConstraints).toEqual(expected);
  });

  it('preserves deterministic request identity when a reducer omits it', () => {
    const previous = emptySemanticCheckpoint();
    previous.objective = { text: 'Build the complete system.', sourceMessageIds: ['u1'] };
    previous.currentRequest = { text: 'Continue after the interruption.', sourceMessageIds: ['u2'] };

    const merged = mergeSemanticCheckpoint(previous, emptySemanticCheckpoint());

    expect(merged.objective).toEqual(previous.objective);
    expect(merged.currentRequest).toEqual(previous.currentRequest);
  });

  it('preserves the deterministic frontier when a reducer omits it entirely', () => {
    const previous = emptySemanticCheckpoint();
    previous.activeWork = [{ text: 'Implement the queue API.', sourceMessageIds: ['a1'] }];
    previous.nextActions = [{ text: 'Then verify the public contract.', sourceMessageIds: ['a1'] }];

    const merged = mergeSemanticCheckpoint(previous, emptySemanticCheckpoint());

    expect(merged.activeWork).toEqual(previous.activeWork);
    expect(merged.nextActions).toEqual(previous.nextActions);
  });

  it('accepts a non-empty replacement frontier from the reducer', () => {
    const previous = emptySemanticCheckpoint();
    previous.activeWork = [{ text: 'Implement the queue API.', sourceMessageIds: ['a1'] }];
    previous.nextActions = [{ text: 'Then verify the public contract.', sourceMessageIds: ['a1'] }];
    const proposed = emptySemanticCheckpoint();
    proposed.blockers = [{
      text: 'The migration test still fails.',
      exactError: 'schema version mismatch',
      sourceMessageIds: ['t1'],
    }];

    const merged = mergeSemanticCheckpoint(previous, proposed);

    expect(merged.activeWork).toEqual([]);
    expect(merged.nextActions).toEqual([]);
    expect(merged.blockers).toEqual(proposed.blockers);
  });
});

describe('fitSemanticCheckpointToTokenBudget', () => {
  const estimate = (text: string) => Math.ceil(text.length / 4);

  function crowdedState(): SemanticCheckpointStateV1 {
    const state = emptySemanticCheckpoint();
    state.completedWork = Array.from({ length: 12 }, (_, index) => ({
      text: `completed step ${index}: ${'detail '.repeat(40)}`,
      sourceMessageIds: [`m-${index}`],
    }));
    state.durableFacts = Array.from({ length: 6 }, (_, index) => ({
      text: `fact ${index}: ${'detail '.repeat(40)}`,
      sourceMessageIds: [`f-${index}`],
    }));
    state.artifacts = Array.from({ length: 40 }, (_, index) => ({
      path: `/repo/src/module-${index}.ts`,
      operation: 'created' as const,
      reason: 'write tool',
      sourceMessageIds: [`a-${index}`],
    }));
    return state;
  }

  it('sacrifices fact text before the artifact inventory', () => {
    const fitted = fitSemanticCheckpointToTokenBudget(crowdedState(), 1_500, estimate);

    // Facts were trimmed while the file inventory survived intact.
    expect(fitted.artifacts).toHaveLength(40);
    expect(fitted.completedWork.length).toBeLessThan(12);
  });

  it('keeps a usable artifact floor even under extreme pressure', () => {
    const fitted = fitSemanticCheckpointToTokenBudget(crowdedState(), 400, estimate);

    expect(fitted.artifacts.length).toBeGreaterThanOrEqual(3);
    // The survivors are the newest entries.
    expect(fitted.artifacts.at(-1)!.path).toBe('/repo/src/module-39.ts');
  });

  it('never truncates authoritative requests to fit derived checkpoint state', () => {
    const state = crowdedState();
    const objective = `Objective: ${'requirement '.repeat(120)}FINAL_OBJECTIVE_REQUIREMENT`;
    const currentRequest = `Current: ${'constraint '.repeat(80)}FINAL_CURRENT_REQUIREMENT`;
    state.objective = { text: objective, sourceMessageIds: ['objective'] };
    state.currentRequest = { text: currentRequest, sourceMessageIds: ['current'] };

    const fitted = fitSemanticCheckpointToTokenBudget(state, 1_200, estimate);

    expect(fitted.objective?.text).toBe(objective);
    expect(fitted.currentRequest?.text).toBe(currentRequest);
    expect(estimate(renderCheckpointForModel(fitted))).toBeLessThanOrEqual(1_200);
  });
});

describe('mergeSemanticCheckpoint', () => {
  it('deduplicates artifacts keeping the newest occurrence of each path/operation', () => {
    const previous = emptySemanticCheckpoint();
    previous.artifacts = [
      { path: '/repo/a.ts', operation: 'created', reason: 'write tool', sourceMessageIds: ['old-a'] },
      { path: '/repo/b.ts', operation: 'created', reason: 'write tool', sourceMessageIds: ['old-b'] },
    ];
    const proposed = emptySemanticCheckpoint();
    proposed.artifacts = [
      { path: '/repo/a.ts', operation: 'created', reason: 'rewritten', sourceMessageIds: ['new-a'] },
    ];

    const merged = mergeSemanticCheckpoint(previous, proposed);

    expect(merged.artifacts).toHaveLength(2);
    const entryA = merged.artifacts.find(artifact => artifact.path === '/repo/a.ts');
    expect(entryA?.sourceMessageIds).toEqual(['new-a']);
  });
});
