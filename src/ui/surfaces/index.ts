/** The pages of every surface. The last one is in front, and Esc goes back through the others. */
import { confirm } from '../pages/confirmation.js';
import type { PageSource, SurfaceRequest } from '../pages/page.js';
import { configPage } from './config.js';
import { addConnectionPage, connectionsPage, modelPage } from './connections.js';
import type { SurfaceContext } from './context.js';
import { diagnosticsPage } from './diagnostics.js';
import { helpPage } from './help.js';
import { profileInstructionsPage, projectInstructionsPage } from './instructions.js';
import { marketplacePage } from './marketplace.js';
import { addServerPage, mcpPage } from './mcp.js';
import { memoryPage } from './memory.js';
import { objectivesPage } from './objectives.js';
import { processesPage } from './processes.js';
import { projectPage } from './project.js';
import { promptEditorPage } from './promptEditor.js';
import { newPromptPage, promptsPage } from './prompts.js';
import { rewindPage } from './rewind.js';
import { schedulesPage } from './schedules.js';
import { sessionsPage } from './sessions.js';
import { setupPage } from './setup.js';
import { skillsPage } from './skills.js';
import { todosPage } from './todos.js';
import { undoPage } from './undo.js';

export function surfacePages(request: SurfaceRequest, context: SurfaceContext): readonly PageSource[] {
  switch (request.kind) {
    case 'sessions': return [sessionsPage(context)];
    case 'model': return [modelPage(context, request.role)];
    case 'connections': return request.add ? [connectionsPage(context), addConnectionPage(context)] : [connectionsPage(context)];
    case 'config': return [configPage(context)];
    case 'mcp': return request.add ? [mcpPage(context), addServerPage(context)] : [mcpPage(context)];
    case 'marketplace': return [marketplacePage(context)];
    case 'skills': return [skillsPage(context)];
    case 'memory': return [memoryPage(context)];
    case 'todos': return [todosPage(context)];
    case 'processes': return [processesPage(context)];
    case 'schedules': return [schedulesPage(context)];
    case 'objectives': return [objectivesPage(context)];
    case 'prompts': return [promptsPage(context)];
    case 'newPrompt': return [newPromptPage(context)];
    case 'promptEditor': return [promptEditorPage(context, request)];
    case 'rewind': return [rewindPage(context)];
    case 'undo': return [undoPage(context)];
    case 'setup': return [setupPage(context)];
    case 'project': return [projectPage(context)];
    case 'projectInstructions': return [projectInstructionsPage(context)];
    case 'profileInstructions': return [profileInstructionsPage(context)];
    case 'diagnostics': return [diagnosticsPage(context)];
    case 'help': return [helpPage(context)];
    case 'confirm': return [confirm(request.confirmation)];
  }
}
