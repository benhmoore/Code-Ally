import { PERMISSION_MODES, type PermissionMode } from '../../security/PermissionMode.js';
import { PermissionChoice } from '@agent/TrustManager.js';
import type { PermissionDecision } from '@shared/index.js';
import { joined } from '@utils/format.js';

export const permissionModeLabel = (mode: PermissionMode): string =>
  ({
    manual: 'Manual',
    auto: 'Auto',
    'allow-all': 'Allow-all',
  })[mode];

/** `agent` is the delegate that is asking, when it is not Ally itself. */
export const permissionChoiceLabel = (choice: PermissionChoice, delegated = false): string =>
  ({
    [PermissionChoice.ALLOW]: 'Allow',
    [PermissionChoice.ALWAYS_ALLOW]: 'Allow this target',
    [PermissionChoice.ALLOW_TASK]: 'Allow this tool until the task ends',
    [PermissionChoice.DENY]: 'Deny',
    [PermissionChoice.INSTRUCT]: `Tell ${delegated ? 'the agent' : 'Ally'} what to do instead…`,
  })[choice];

/** What Enter does with a choice, for the footer. */
export const permissionChoiceVerb = (choice: PermissionChoice): string =>
  ({
    [PermissionChoice.ALLOW]: 'allow',
    [PermissionChoice.ALWAYS_ALLOW]: 'allow',
    [PermissionChoice.ALLOW_TASK]: 'allow',
    [PermissionChoice.DENY]: 'deny',
    [PermissionChoice.INSTRUCT]: 'send',
  })[choice];

/** The shortcut follows requested mode so an Auto fallback is never a hidden toggle. */
export function nextPermissionMode(mode: PermissionMode): PermissionMode {
  return PERMISSION_MODES[(PERMISSION_MODES.indexOf(mode) + 1) % PERMISSION_MODES.length]!;
}

/** Commands stay inspectable even when they contain terminal control bytes. */
export function visiblePermissionText(text: string): string {
  return text.replace(
    /[\x00-\x08\x0b-\x1f\x7f-\x9f\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/g,
    character => {
      const code = character.charCodeAt(0);
      return code <= 0xff
        ? `\\x${code.toString(16).padStart(2, '0')}`
        : `\\u${code.toString(16).padStart(4, '0')}`;
    }
  );
}

export function commandSummary(explanation: PermissionDecision['explanation']): string | undefined {
  if (typeof explanation !== 'object' || typeof explanation?.text !== 'string') return;
  return visiblePermissionText(explanation.text).replace(/\s+/g, ' ').trim() || undefined;
}

/** Successful approvals stay in the audit record without adding a row to chat. */
export function permissionDecisionText(decision: PermissionDecision | undefined): string | undefined {
  if (!decision || (decision.source !== 'shadow' && decision.verdict === 'allow')) return undefined;
  const verdict = { allow: 'approved', ask: 'requested approval', deny: 'denied' }[decision.verdict];
  const label = decision.source === 'shadow' ? `Shadow review: ${verdict}` : `Auto ${verdict}`;
  return visiblePermissionText(joined(label, decision.reviewerModel, decision.reason)).replace(/\s+/g, ' ');
}
