import { clearCommand } from './ClearCommand.js';
import { CommandRegistry } from './CommandRegistry.js';
import { compactCommand } from './CompactCommand.js';
import { configCommand } from './ConfigCommand.js';
import { connectionsCommand } from './ConnectionsCommand.js';
import { debugCommand } from './DebugCommand.js';
import { dirsCommand } from './DirsCommand.js';
import { exitCommand } from './ExitCommand.js';
import { focusCommand } from './FocusCommand.js';
import { helpCommand } from './HelpCommand.js';
import { instructionsCommand } from './InstructionsCommand.js';
import { marketplaceCommand } from './MarketplaceCommand.js';
import { mcpCommand } from './MCPCommand.js';
import { memoryCommand } from './MemoryCommand.js';
import { modelCommand } from './ModelCommand.js';
import { openCommand } from './OpenCommand.js';
import { processesCommand } from './ProcessesCommand.js';
import { projectCommand } from './ProjectCommand.js';
import { promptCommand } from './PromptCommand.js';
import { renameCommand } from './RenameCommand.js';
import { resumeCommand } from './ResumeCommand.js';
import { rewindCommand } from './RewindCommand.js';
import { runCommand } from './RunCommand.js';
import { scheduleCommand } from './ScheduleCommand.js';
import { skillCommand } from './SkillCommand.js';
import { todoCommand } from './TodoCommand.js';
import { undoCommand } from './UndoCommand.js';

/** The commands of Ally itself, for plugins to add theirs to. */
export const createCommandRegistry = (): CommandRegistry => new CommandRegistry([
  clearCommand,
  compactCommand,
  configCommand,
  connectionsCommand,
  debugCommand,
  dirsCommand,
  exitCommand,
  focusCommand,
  helpCommand,
  instructionsCommand,
  marketplaceCommand,
  mcpCommand,
  memoryCommand,
  modelCommand,
  openCommand,
  processesCommand,
  projectCommand,
  promptCommand,
  renameCommand,
  resumeCommand,
  rewindCommand,
  runCommand,
  scheduleCommand,
  skillCommand,
  todoCommand,
  undoCommand,
]);
