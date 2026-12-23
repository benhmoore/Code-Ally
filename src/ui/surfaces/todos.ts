import { TodoCommand } from '@agent/commands/TodoCommand.js';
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
    const run = (args: string[], to?: 'stay' | 'root') => runCommand(new TodoCommand(), registry, args, to);
    const todos = snapshot();
    const unfinished = todos.filter(todo => todo.status !== 'completed');
    const completed = todos.filter(todo => todo.status === 'completed');
    const clear = (id: string, label: string, args: string[]): Row =>
      ({ id, label, danger: true, run: { label: 'review', run: () => run(args, 'root') } });
    const rows: Row[] = [
      ...unfinished.map((todo): Row => ({
        id: `todo:${todo.id}`, label: `${GLYPHS.todo} ${todo.task}`,
        meta: todo.status === 'in_progress' ? 'in progress' : undefined,
        run: { label: 'complete', run: async () => {
          // The command counts unfinished todos, and Ally can change them meanwhile.
          const now = snapshot().filter(item => item.status !== 'completed');
          const position = now.findIndex(item => item.id === todo.id);
          unchanged(todo, now[position]);
          return run(['complete', String(position)]);
        } },
      })),
      ...completed.map((todo): Row => ({ id: `todo:${todo.id}`, label: `${GLYPHS.todoDone} ${todo.task}`, unavailable: 'done' })),
      { id: 'add', label: 'Add a todo…', open: { verb: 'write', page: question(
        'Add a todo', { placeholder: 'What needs doing' }, { label: 'add', run: task => run(['add', task], 'root') }) } },
    ];
    if (completed.length) rows.push(clear('clear', 'Clear completed todos…', ['clear']));
    if (unfinished.length) rows.push(clear('all', 'Clear all todos…', ['clear', 'all']));
    return { kind: 'list', title: 'Todos', meta: todos.length ? `${unfinished.length} open` : undefined,
      text: todos.length ? undefined : 'No todos yet.', rows };
  },
});
