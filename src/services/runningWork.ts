/** What runs in the background and ends together with Ally. */
import { plural } from '../utils/format.js';
import type { ServiceRegistry } from './ServiceRegistry.js';

export interface RunningWork {
  /** `2 agents and 1 command` */
  summary: string;
  /** What each of them is about. */
  subjects: string[];
}

const KINDS = [['agent', 'agents'], ['command', 'commands'], ['watch', 'watches']] as const;
const list = new Intl.ListFormat('en');

export function runningWork(registry: ServiceRegistry): RunningWork | undefined {
  const tasks = registry.get('background_task_registry');
  const work = [
    ...tasks?.list().filter(task => task.status === 'running').map(task => tasks.arrivalOf(task)) ?? [],
    ...registry.get('terminal_sessions')?.running().map(subject => ({ from: 'command', subject })) ?? [],
  ];
  if (!work.length) return undefined;
  const counts = KINDS.flatMap(([kind, kinds]) => {
    const count = work.filter(({ from }) => from === kind).length;
    return count ? [plural(count, kind, kinds)] : [];
  });
  return { summary: list.format(counts), subjects: work.map(({ subject }) => subject) };
}
