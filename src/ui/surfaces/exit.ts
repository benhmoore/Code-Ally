import { isDeepStrictEqual } from 'node:util';
import { runningWork, type RunningWork } from '@services/runningWork.js';
import type { ServiceRegistry } from '@services/ServiceRegistry.js';
import { confirmationPage } from '../pages/confirmation.js';
import type { PageSource } from '../pages/page.js';

/** Programs in a terminal and work that is just starting announce nothing, so look instead of listening. */
const LOOK_MS = 250;

/** Asked before leaving stops work. It says what runs now, and stays when that has ended, so that Enter never reaches the prompt instead. */
export const exitPage = (registry: ServiceRegistry, exit: () => void): PageSource => {
  let shown: RunningWork | undefined;
  return {
    subject: 'running work',
    subscribe: changed => {
      const timer = setInterval(() => {
        if (!isDeepStrictEqual(runningWork(registry), shown)) changed();
      }, LOOK_MS);
      return () => clearInterval(timer);
    },
    load: () => {
      const work = shown = runningWork(registry);
      return confirmationPage({
        question: work ? `Exit and stop ${work.summary}?` : 'Exit Ally?',
        effect: work ? 'What runs in the background ends together with Ally.' : 'Nothing runs in the background any more.',
        verb: 'Exit',
        danger: work !== undefined,
        details: work && { text: work.subjects.join('\n') },
        run: async () => {
          exit();
          return { to: 'close' };
        },
      });
    },
  };
};
