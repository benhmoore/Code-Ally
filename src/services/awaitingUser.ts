import { ActivityEventType } from '../types/index.js';
import type { ActivityStream } from './ActivityStream.js';

/** Show that a running call waits for the user for as long as `ask` does. */
export async function whileAwaitingUser<T>(stream: ActivityStream, callId: string | undefined, ask: () => Promise<T>): Promise<T> {
  const say = (awaiting: boolean) => {
    if (callId) stream.emit({ id: callId, type: ActivityEventType.TOOL_AWAITING_USER, timestamp: Date.now(), data: { awaiting } });
  };
  say(true);
  try {
    return await ask();
  } finally {
    say(false);
  }
}
