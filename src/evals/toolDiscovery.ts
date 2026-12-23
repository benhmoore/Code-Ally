/** Evaluate optional-tool discovery without executing the discovered capability. */
import type { LLMResponse } from '../llm/ModelClient.js';
import type { Config, FunctionDefinition, Message } from '../types/index.js';
import { ActivityStream } from '../services/ActivityStream.js';
import { ToolActivationRegistry } from '../services/ToolActivationRegistry.js';
import { tokenCounter } from '../services/TokenCounter.js';
import { ToolManager } from '../tools/ToolManager.js';
import { ToolSearchTool } from '../tools/ToolSearchTool.js';
import { deferredToolCatalogueMessage } from '../tools/ToolExposurePolicy.js';
import { selectRuntimeToolSurface } from '../tools/runtimeToolSelection.js';
import { toolSchemaBudget } from '../agent/context/ContextBudget.js';
import { createRuntimeAvailableToolDefinitions, ROOT_TOOL_CONTEXT } from './runtimeToolProfiles.js';
import { SCHEDULE_REQUEST, scoreSchemaReliability } from './schemaReliabilityScoring.js';

/** Discovery itself: the search ran, and it loaded the capability the request needs. */
const DISCOVERY_POINTS = 2;

export interface DiscoveryResult {
  score: number;
  maxScore: number;
  responses: LLMResponse[];
  notes: string[];
}

/** Send two real policy-selected requests, executing only the read-only search tool. */
export async function evaluateToolDiscovery(
  send: (messages: Message[], functions: FunctionDefinition[]) => Promise<LLMResponse>,
  system: string,
  config: Readonly<Config>,
): Promise<DiscoveryResult> {
  const context = { ...ROOT_TOOL_CONTEXT, latestUserText: SCHEDULE_REQUEST };
  const available = createRuntimeAvailableToolDefinitions(context, config);
  const activations = new ToolActivationRegistry();
  const agentId = 'discovery-eval';
  const select = () => selectRuntimeToolSurface({
    context,
    definitions: available,
    schemaBudget: toolSchemaBudget(config.context_size, config.max_tokens),
    requested: activations.getRequested(agentId),
    activated: activations.get(agentId),
    estimateTokens: text => tokenCounter.count(text),
  });
  const initial = select();
  const messages: Message[] = [
    { role: 'system', content: system },
    { role: 'user', content: SCHEDULE_REQUEST },
  ];
  const initialCatalogue = deferredToolCatalogueMessage(messages, initial.deferred);
  if (initialCatalogue) messages.push(initialCatalogue);
  activations.setAvailable(agentId, () => select().eligible);
  const first = await send(messages, initial.exposed);
  const search = first.tool_calls?.find(call => call.function.name === 'tool-search');
  if (!search) {
    const { maxScore } = scoreSchemaReliability('relative_schedule', first, config).dimensions.functional;
    return { score: 0, maxScore: DISCOVERY_POINTS + maxScore, responses: [first], notes: ['No discovery call before the deferred capability'] };
  }

  // This registry exposes metadata and activation state only. No scheduler
  // is installed, and the target call is inspected rather than executed.
  const manager = new ToolManager([new ToolSearchTool(new ActivityStream())]);
  const result = await manager.executeTool('tool-search', search.function.arguments, search.id, false, undefined, false, false, 'ally', {
    agentId,
    agentName: 'ally',
    registryScope: {
      get: (key: string) => key === 'tool_manager'
        ? { getFunctionDefinitions: () => available }
        : key === 'tool_activation_registry' ? activations : undefined,
    },
  });
  const discoveryScore = Number(result.success) + Number(activations.getRequested(agentId).includes('scheduled-tasks'));
  messages.push({ role: 'assistant', content: first.content, tool_calls: first.tool_calls });
  for (const call of first.tool_calls ?? []) {
    messages.push({ role: 'tool', tool_call_id: call.id, content: JSON.stringify(call === search ? result : { success: false, error: 'Only tool-search executes in this discovery probe.' }) });
  }
  const next = select();
  const nextCatalogue = deferredToolCatalogueMessage(messages, next.deferred);
  if (nextCatalogue) messages.push(nextCatalogue);
  const second = await send(messages, next.exposed);
  const { dimensions: { functional }, notes } = scoreSchemaReliability('relative_schedule', second, config, next.exposed);
  return {
    score: discoveryScore + functional.score,
    maxScore: DISCOVERY_POINTS + functional.maxScore,
    responses: [first, second],
    notes: [`loaded=${activations.getRequested(agentId).join(',')}`, `discovery=${discoveryScore}/${DISCOVERY_POINTS}`, `arguments=${functional.score}/${functional.maxScore}`, 'Target capability inspected only; nothing was scheduled', ...notes],
  };
}
