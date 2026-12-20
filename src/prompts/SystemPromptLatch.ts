import { createSystemReminder } from '../utils/messageUtils.js';
import type { Message } from '../types/index.js';
import type { ContextSection } from './systemMessages.js';

/**
 * Holds the system prompt byte-stable for a cache epoch.
 *
 * msg[0] precedes the whole conversation, so rewriting it re-bills everything
 * after it. The prompt is therefore written once per epoch; context that
 * changes afterwards (a branch switch, an edited instruction file) reaches the
 * model as an appended reminder instead, which only costs the new tail.
 *
 * `told` is what the model has been shown for each section, whether through the
 * latched prompt or an earlier reminder. Diffing against it, not against the
 * latched prompt, means a state is announced once and a revert is announced too.
 */
export class SystemPromptLatch {
  private epoch: string | undefined;
  private prompt = '';
  private told = new Map<string, string>();

  reset(): void {
    this.epoch = undefined;
  }

  /**
   * @param relatch rebuild even inside the epoch (msg[0] is gone, e.g. after a resume)
   * @param build renders the full prompt from the sections; only called when latching
   */
  async resolve(input: {
    epoch: string;
    relatch: boolean;
    sections: readonly ContextSection[];
    build: () => Promise<string>;
  }): Promise<{ prompt: string; update?: Message }> {
    const fresh = new Map(input.sections.map(section => [section.name, section.text]));
    if (input.relatch || input.epoch !== this.epoch) {
      this.epoch = input.epoch;
      this.prompt = await input.build();
      this.told = fresh;
      return { prompt: this.prompt };
    }

    const changed = [...fresh].filter(([name, text]) => text !== (this.told.get(name) ?? ''));
    if (changed.length === 0) return { prompt: this.prompt };
    this.told = fresh;
    return { prompt: this.prompt, update: contextUpdateReminder(changed) };
  }
}

function contextUpdateReminder(changed: ReadonlyArray<readonly [string, string]>): Message {
  const lines = changed.map(([name, text]) => text.trim()
    ? `[${name}]\n${text.trim()}`
    : `[${name}] removed; it no longer applies`);
  const reminder = createSystemReminder(
    `Session context changed since the system prompt was written. Current values of the changed sections:\n\n${lines.join('\n\n')}`,
    true,
  );
  reminder.metadata = { ...reminder.metadata, promptContextUpdate: true };
  return reminder;
}
