import { TodoCommand } from '@agent/commands/TodoCommand.js';
import { ActivityEventType } from '@shared/index.js';
import { confirm } from '../pages/confirmation.js';
import type { PageSource, Row } from '../pages/page.js';
import { plural } from '../theme/format.js';
import { GLYPHS } from '../theme/glyphs.js';
import { onActivity, question, runCommand, unchanged, type SurfaceContext } from './context.js';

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
    const clear = (id: string, label: string, cleared: typeof todos, effect: string, act: () => ReturnType<typeof run>): Row => ({
      id, label: `${label}…`, danger: true,
      open: { verb: 'review', page: confirm({
        question: `${label}?`, effect, verb: 'Clear',
        details: { text: cleared.map(todo => `${GLYPHS.bullet} ${todo.task}`).join('\n') },
        run: act,
      }) },
    });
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
        'Add a todo', { placeholder: 'What needs doing' }, 'add', task => run(['add', task], 'root')) } },
    ];
    if (completed.length) rows.push(clear('clear', 'Clear completed todos', completed,
      `${plural(completed.length, 'todo')} will be removed from the list.`, async () => {
        unchanged(completed, snapshot().filter(todo => todo.status === 'completed'));
        return run(['clear'], 'root');
      }));
    if (unfinished.length) rows.push(clear('all', 'Clear all todos', todos,
      `${plural(todos.length, 'todo')} will be removed, ${unfinished.length} of them unfinished.`, async () => {
        unchanged(todos, snapshot());
        return run(['clear', 'all'], 'root');
      }));
    return { kind: 'list', title: 'Todos', meta: todos.length ? `${unfinished.length} open` : undefined,
      text: todos.length ? undefined : 'No todos yet.', rows };
  },
});
