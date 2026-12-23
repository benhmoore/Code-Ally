/** Keep the application state in step with the activity stream. */
import type { Agent } from '@agent/Agent.js';
import type { Config } from '@shared/index.js';
import type { AppActions } from '../contexts/AppContext.js';
import { useConversationActivity } from './activity/useConversationActivity.js';
import { useConfigurationActivity } from './activity/useConfigurationActivity.js';

export function useActivitySubscriptions(config: Config, actions: AppActions, agent: Agent): void {
  useConversationActivity(config, actions, agent);
  useConfigurationActivity(actions);
}
