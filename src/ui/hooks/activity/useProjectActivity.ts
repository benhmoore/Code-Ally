/** Terminal activity domain: project. */
import { ActivityEventType } from '@shared/index.js';
import type { ActivitySubscriptionContext } from './ActivitySubscriptionContext.js';
import { confirmActivity } from '@services/confirmActivity.js';
import { useDomainActivityEvent } from './useDomainActivityEvent.js';

export function useProjectActivity({ activityStream, modal, lifetime }: ActivitySubscriptionContext) {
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
      confirmActivity(activityStream, 'Created ALLY.md');
    },
    lifetime
  );

  useDomainActivityEvent(
    ActivityEventType.PROJECT_WIZARD_SKIP,
    () => {
      modal.setProjectWizardOpen(false);
      confirmActivity(activityStream, 'Project setup skipped');
    },
    lifetime
  );
}
