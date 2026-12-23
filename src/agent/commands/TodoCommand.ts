import type { TodoItem, TodoManager } from '@services/TodoManager.js';
import { plural } from '@ui/theme/format.js';
import { GLYPHS } from '@ui/theme/glyphs.js';
import { ask, failure, notice, open, report, type CommandResult } from './CommandResult.js';
import { action, service, type CommandContext, type CommandSpec } from './spec.js';

const todosOf = (context: CommandContext) => service(context, 'todo_manager', 'The todo list');

/** By what it is and not by where it stands, because Ally changes the list too. */
export function completeTodo(todos: TodoManager, { id }: TodoItem): CommandResult {
  const completed = todos.completeTodoById(id);
  return completed ? notice(`Completed ${completed.task}`) : failure('This todo is no longer in the list');
}

export const todoCommand: CommandSpec = {
  name: 'todo',
  description: 'See and change the todo list',
  category: 'Todos',
  scope: 'primary-conversation',
  actions: [
    action({ run: () => open({ kind: 'todos' }) }),
    action({
      name: 'list',
      description: 'List the todos with their numbers',
      run(_, context) {
        const todos = todosOf(context);
        const unfinished = todos.getIncompleteTodos();
        const completed = todos.getCompletedTodos();
        if (!unfinished.length && !completed.length) return report('No todos yet. Use `/todo add <task>` to add one.');
        return report([
          '**Todos**', '',
          ...unfinished.map(({ task, status }, index) => `${index + 1}. ${task}${status === 'in_progress' ? ' (in progress)' : ''}`),
          ...(completed.length ? ['', '**Completed**', '', ...completed.map(({ task }) => `- ${GLYPHS.todoDone} ${task}`)] : []),
        ].join('\n'));
      },
    }),
    action({
      name: 'add',
      description: 'Add a todo',
      args: [{ name: 'task', rest: true }],
      run({ task }, context) {
        todosOf(context).addTodos([task]);
        return notice(`Added ${task}`);
      },
    }),
    action({
      name: 'complete',
      description: 'Complete a todo by its number in the list',
      args: [{ name: 'number' }],
      run({ number }, context) {
        const todos = todosOf(context);
        const unfinished = todos.getIncompleteTodos();
        const chosen = /^\d+$/.test(number) ? unfinished[Number(number) - 1] : undefined;
        if (chosen) return completeTodo(todos, chosen);
        return failure(unfinished.length ? `No open todo ${number}. Use a number from 1 to ${unfinished.length}.` : 'There are no open todos');
      },
    }),
    action({
      name: 'clear',
      description: 'Clear the completed todos, or all of them',
      args: [{ name: 'all', optional: true, complete: ['all'] }],
      run({ all }, context) {
        if (all && all.toLowerCase() !== 'all') return failure(`Unexpected "${all}"`, '/todo clear [all]');
        const todos = todosOf(context);
        const cleared = all ? todos.getTodos() : todos.getCompletedTodos();
        if (!cleared.length) return notice(all ? 'There are no todos' : 'There are no completed todos');
        const unfinished = cleared.filter(({ status }) => status !== 'completed').length;
        return ask({
          question: all ? 'Clear all todos?' : 'Clear completed todos?',
          effect: `${plural(cleared.length, 'todo')} will be removed from the list${unfinished ? `, ${unfinished} of them unfinished` : ''}.`,
          verb: 'Clear',
          details: { text: cleared.map(({ status, task }) => `${status === 'completed' ? GLYPHS.todoDone : GLYPHS.todo} ${task}`).join('\n') },
        }, async () => notice(`Cleared ${plural(todos.clearTodos(!!all), 'todo')}`));
      },
    }),
  ],
};
