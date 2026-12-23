/** Keep the application state in step with the activity stream. */
import type { Agent } from '@agent/Agent.js';
import type { AppState, AppActions } from '../contexts/AppContext.js';
import { useConversationActivity } from './activity/useConversationActivity.js';
import { useConfigurationActivity } from './activity/useConfigurationActivity.js';

export function useActivitySubscriptions(state: AppState, actions: AppActions, agent: Agent): void {
  useConversationActivity(state, actions, agent);
  useConfigurationActivity(actions);
}
