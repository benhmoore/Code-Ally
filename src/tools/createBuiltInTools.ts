import { ObjectiveStateTool } from './ObjectiveStateTool.js';
import type { Config } from '../types/index.js';
import type { ActivityStream } from '../services/ActivityStream.js';
import type { BaseTool } from './BaseTool.js';
import { SendMessageTool } from './SendMessageTool.js';
import { AgentTool } from './AgentTool.js';
import { AskUserQuestionTool } from './AskUserQuestionTool.js';
import { BashOutputTool } from './BashOutputTool.js';
import { BashTool } from './BashTool.js';
import { BlockObjectiveTool } from './BlockObjectiveTool.js';
import { CancelAgentTool } from './CancelAgentTool.js';
import { CleanupCallTool } from './CleanupCallTool.js';
import { CompleteObjectiveTool } from './CompleteObjectiveTool.js';
import { ApplyPatchTool } from './ApplyPatchTool.js';
import { ExactTextEditTool } from './ExactTextEditTool.js';
import { EnterPlanModeTool } from './EnterPlanModeTool.js';
import { ExitPlanModeTool } from './ExitPlanModeTool.js';
import { FormatTool } from './FormatTool.js';
import { GlobTool } from './GlobTool.js';
import { GrepTool } from './GrepTool.js';
import { KillShellTool } from './KillShellTool.js';
import { LintTool } from './LintTool.js';
import { ListModelsTool } from './ListModelsTool.js';
import { LsTool } from './LsTool.js';
import { ToolSearchTool } from './ToolSearchTool.js';
import { MemoryTool } from './MemoryTool.js';
import { McpSetupTool } from './McpSetupTool.js';
import { ReadTool } from './ReadTool.js';
import { ReadCheckpointTool } from './ReadCheckpointTool.js';
import { ReadHistoryTool } from './ReadHistoryTool.js';
import { ReconcileEffectTool } from './ReconcileEffectTool.js';
import { ScheduledTasksTool } from './ScheduledTasksTool.js';
import { SessionsTool } from './SessionsTool.js';
import { SkillTool } from './SkillTool.js';
import { StageChangesTool } from './StageChangesTool.js';
import { TodoWriteTool } from './TodoWriteTool.js';
import { TerminalTool } from './TerminalTool.js';
import { TreeTool } from './TreeTool.js';
import { WaitTool } from './WaitTool.js';
import { WatchTool } from './WatchTool.js';
import { WebFetchTool } from './WebFetchTool.js';
import { WebSearchTool } from './WebSearchTool.js';
import { WritePlanTool } from './WritePlanTool.js';
import { WriteTool } from './WriteTool.js';

/**
 * Construct the canonical built-in tool catalog in provider-visible order.
 *
 * Keep construction here so CLI startup, request snapshots, and model
 * evaluations exercise exactly the same schemas. Contextual MCP/plugin tools
 * are appended by their respective managers after this catalog is created.
 */
export function createBuiltInTools(
  activityStream: ActivityStream,
  config: Readonly<Config>,
  options: { editSurface?: 'unified' | 'exact' } = {}
): BaseTool[] {
  return [
    new BashTool(activityStream, config),
    new BashOutputTool(activityStream),
    new KillShellTool(activityStream),
    new TerminalTool(activityStream),
    new CancelAgentTool(activityStream),
    new WaitTool(activityStream),
    new WatchTool(activityStream),
    new CompleteObjectiveTool(activityStream),
    new ObjectiveStateTool(activityStream),
    new BlockObjectiveTool(activityStream),
    new ReconcileEffectTool(activityStream),
    new ReadTool(activityStream),
    new ReadCheckpointTool(activityStream),
    new ReadHistoryTool(activityStream),
    new WriteTool(activityStream),
    options.editSurface === 'exact'
      ? new ExactTextEditTool(activityStream)
      : new ApplyPatchTool(activityStream),
    new GlobTool(activityStream),
    new GrepTool(activityStream),
    new LsTool(activityStream),
    new ToolSearchTool(activityStream),
    new TreeTool(activityStream),
    new AgentTool(activityStream),
    new ListModelsTool(activityStream),
    new SendMessageTool(activityStream),
    new CleanupCallTool(activityStream),
    new TodoWriteTool(activityStream),
    new SessionsTool(activityStream),
    new LintTool(activityStream),
    new FormatTool(activityStream),
    new StageChangesTool(activityStream),
    new AskUserQuestionTool(activityStream),
    new WebFetchTool(activityStream),
    new WebSearchTool(activityStream),
    new SkillTool(activityStream),
    new MemoryTool(activityStream),
    new ScheduledTasksTool(activityStream),
    new EnterPlanModeTool(activityStream),
    new ExitPlanModeTool(activityStream),
    new WritePlanTool(activityStream),
    new McpSetupTool(activityStream),
  ];
}
