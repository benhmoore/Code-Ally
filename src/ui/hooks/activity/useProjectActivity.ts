/** Terminal activity domain: project. */
import { ActivityEventType } from '@shared/index.js';
import type { ActivitySubscriptionContext } from './ActivitySubscriptionContext.js';
import { useDomainActivityEvent } from './useDomainActivityEvent.js';

export function useProjectActivity({ actions, modal, lifetime }: ActivitySubscriptionContext) {
  useDomainActivityEvent(
    ActivityEventType.PROJECT_WIZARD_REQUEST,
    () => {
      modal.setProjectWizardOpen(true);
    },
    lifetime
  );

  useDomainActivityEvent(
    ActivityEventType.PROJECT_WIZARD_COMPLETE,
    () => {
      modal.setProjectWizardOpen(false);
      actions.addMessage({
        role: 'assistant',
        content: '✓ ALLY.md has been created successfully!',
      });
    },
    lifetime
  );

  useDomainActivityEvent(
    ActivityEventType.PROJECT_WIZARD_SKIP,
    () => {
      modal.setProjectWizardOpen(false);
      actions.addMessage({
        role: 'assistant',
        content: 'Project configuration skipped. You can run /project init anytime.',
      });
    },
    lifetime
  );
}
