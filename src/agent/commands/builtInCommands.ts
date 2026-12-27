import { clearCommand } from './ClearCommand.js';
import { CommandRegistry } from './CommandRegistry.js';
import { compactCommand } from './CompactCommand.js';
import { configCommand } from './ConfigCommand.js';
import { connectionsCommand } from './ConnectionsCommand.js';
import { debugCommand } from './DebugCommand.js';
import { dirsCommand } from './DirsCommand.js';
import { exitCommand } from './ExitCommand.js';
import { helpCommand } from './HelpCommand.js';
import { instructionsCommand } from './InstructionsCommand.js';
import { mcpCommand } from './MCPCommand.js';
import { memoryCommand } from './MemoryCommand.js';
import { modelCommand } from './ModelCommand.js';
import { openCommand } from './OpenCommand.js';
import { peersCommand, msgCommand } from './PeerCommands.js';
import { processesCommand } from './ProcessesCommand.js';
import { projectCommand } from './ProjectCommand.js';
import { renameCommand } from './RenameCommand.js';
import { resumeCommand } from './ResumeCommand.js';
import { rewindCommand } from './RewindCommand.js';
import { skillCommand } from './SkillCommand.js';
import { todoCommand } from './TodoCommand.js';
import { usageCommand } from './UsageCommand.js';
import { undoCommand } from './UndoCommand.js';

export const createCommandRegistry = (): CommandRegistry => new CommandRegistry([
  clearCommand,
  compactCommand,
  configCommand,
  connectionsCommand,
  debugCommand,
  dirsCommand,
  exitCommand,
  helpCommand,
  instructionsCommand,
  mcpCommand,
  memoryCommand,
  modelCommand,
  openCommand,
  peersCommand,
  msgCommand,
  processesCommand,
  projectCommand,
  renameCommand,
  resumeCommand,
  rewindCommand,
  skillCommand,
  todoCommand,
  undoCommand,
  usageCommand,
]);
