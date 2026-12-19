import { ActivityEventType } from '@shared/index.js';
import type { ActivityStream } from '@services/ActivityStream.js';
import { redactSensitiveConfigCommandsInText } from '@config/configCommandPrivacy.js';
import { generateMessageId } from '@utils/id.js';

export function confirmActivity(stream: ActivityStream, text: string): void {
  const message = redactSensitiveConfigCommandsInText(text).replace(/\s+/g, ' ').trim();
  stream.emit({
    id: generateMessageId(),
    type: ActivityEventType.STATUS_MESSAGE,
    timestamp: Date.now(),
    data: { message, transient: true },
  });
}
