import { expect, it } from 'vitest';
import { commandSession } from './helpers/commandSession.js';
import { resultText } from './helpers/resultText.js';

it('lists scheduled tasks as compact details, not a wide table', async () => {
  const task = {
    id: 'sched-1782068055821-73754010',
    title: 'Start Safari',
    enabled: true,
    project_dir: '/tmp/project',
    profile: 'default',
    schedule: { type: 'daily', time: '14:00', timezone: 'America/Chicago', grace_minutes: 10 },
    run_prompt: 'Start Safari.',
    policy_preset: 'none',
    next_run_at: '2026-06-22T19:00:00.000Z',
    last_run_at: '2026-06-21T19:00:18.000Z',
    last_status: 'success',
    history: [],
  };
  const { run } = commandSession({ scheduled_task_manager: { listCurrentProject: async () => [task] } });
  const text = resultText(await run('/schedule list'));
  expect(text).toContain('**Start Safari**');
  expect(text).toContain('ID: `sched-1782068055821-73754010`');
  expect(text).toContain('Schedule: daily 14:00 America/Chicago');
  expect(text).not.toContain('|');
});
