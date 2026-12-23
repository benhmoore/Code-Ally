import { nextFrom } from '../pages/commandResult.js';
import { completeTodo, todoCommand } from '@agent/commands/TodoCommand.js';
import { ActivityEventType } from '@shared/index.js';
import { unchanged } from '../pages/confirmation.js';
import type { PageSource, Row } from '../pages/page.js';
import { GLYPHS } from '../theme/glyphs.js';
import { onActivity, question, runCommand, type SurfaceContext } from './context.js';

export const todosPage = ({ registry }: SurfaceContext): PageSource => ({
  subject: 'todos',
  subscribe: onActivity(registry, ActivityEventType.TODO_UPDATE),
  load: () => {
    const manager = registry.get('todo_manager');
    if (!manager) throw new Error('Todos are unavailable');
    const snapshot = () => manager.getTodos().map(todo => ({ ...todo }));
    const todos = snapshot();
    const unfinished = todos.filter(todo => todo.status !== 'completed');
    const completed = todos.filter(todo => todo.status === 'completed');
    const clear = (id: string, label: string, all?: string): Row =>
      ({ id, label, danger: true, run: { label: 'review', run: () => runCommand(registry, todoCommand, 'clear', { all }, 'root') } });
    const rows = [
      ...unfinished.map((todo, index): Row => ({
        id: `todo:${todo.id}`, label: `${GLYPHS.todo} ${index + 1}. ${todo.task}`,
        meta: todo.status === 'in_progress' ? 'in progress' : undefined,
        run: { label: 'complete', run: async () => {
          // Ally can change the list meanwhile.
          unchanged(todo, snapshot().find(({ id }) => id === todo.id));
          return nextFrom(completeTodo(manager, todo), 'stay');
        } },
      })),
      ...completed.map((todo): Row => ({ id: `todo:${todo.id}`, label: `${GLYPHS.todoDone} ${todo.task}`, unavailable: 'done' })),
    ];
    const actions: Row[] = [
      { id: 'add', label: 'Add a todo…', open: { verb: 'write', page: question(
        'Add a todo', { label: 'Todo', example: 'Write the release notes' }, { label: 'add', run: task => runCommand(registry, todoCommand, 'add', { task }, 'root') }) } },
    ];
    if (completed.length) actions.push(clear('clear', 'Clear completed todos…'));
    if (unfinished.length) actions.push(clear('all', 'Clear all todos…', 'all'));
    return { kind: 'list', title: 'Todos', meta: todos.length ? `${unfinished.length} open` : undefined,
      empty: 'No todos yet.', rows, actions };
  },
});
