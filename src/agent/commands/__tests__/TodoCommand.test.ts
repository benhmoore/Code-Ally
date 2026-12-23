import { expect, it } from 'vitest';
import { ActivityStream } from '@services/ActivityStream.js';
import { TodoManager } from '@services/TodoManager.js';
import { commandSession } from './helpers/commandSession.js';
import { resultText } from './helpers/resultText.js';

function setup() {
  const todos = new TodoManager(new ActivityStream());
  todos.setTodos([todos.createTodoItem('Done before', 'completed'), todos.createTodoItem('First', 'pending'), todos.createTodoItem('Second', 'pending')]);
  return { todos, ...commandSession({ todo_manager: todos }) };
}
const open = (todos: TodoManager) => todos.getIncompleteTodos().map(({ task }) => task);

it('numbers the open todos from 1 and completes by that number', async () => {
  const { run, todos } = setup();
  expect(resultText(await run('/todo list'))).toMatch(/^1\. First$[^]*^2\. Second$[^]*Done before/m);
  expect(await run('/todo complete 1')).toEqual({ kind: 'notice', text: 'Completed First' });
  expect(open(todos)).toEqual(['Second']);
});

it.each(['0', '3', '1.5', 'First'])('refuses %s as a number', async number => {
  const { run, todos } = setup();
  expect(await run(`/todo complete ${number}`)).toMatchObject({ kind: 'error', message: expect.stringContaining('from 1 to 2') });
  expect(open(todos)).toEqual(['First', 'Second']);
});

it('adds what was typed, quotes included', async () => {
  const { run, todos } = setup();
  await run(`/todo add Fix  "a b" in Ben's file`);
  expect(open(todos)).toContain(`Fix  "a b" in Ben's file`);
});

it('clears the completed ones, or all and says how many are unfinished', async () => {
  const { run, confirm, todos } = setup();
  await confirm('/todo clear');
  expect(open(todos)).toEqual(['First', 'Second']);
  expect(await run('/todo clear all')).toMatchObject({ question: { effect: '2 todos will be removed from the list, 2 of them unfinished.' } });
  await confirm('/todo clear all');
  expect(await run('/todo clear all')).toEqual({ kind: 'notice', text: 'There are no todos' });
});
