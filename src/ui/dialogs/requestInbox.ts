/** What the agent is waiting for, oldest first. Only an answer or a withdrawal removes a request. */
import type { FormRequest, PermissionPhase } from '@shared/index.js';
import { joined } from '@utils/format.js';
import type { PermissionRequest } from '../components/PermissionPrompt.js';
import type { PlanApprovalRequest } from '../components/PlanApprovalPrompt.js';
import { hint, hintText } from '../keys/KeyHints.js';

export type AgentRequest =
  | { kind: 'permission'; id: string; request: PermissionRequest }
  | { kind: 'plan'; id: string; request: PlanApprovalRequest }
  | { kind: 'form'; id: string; request: FormRequest };

/** Whether the agent has stopped for the answer, rather than working on something else meanwhile. */
export const isWaiting = (item: AgentRequest): boolean =>
  item.kind !== 'permission' || (item.request.phase !== 'working' && item.request.phase !== 'reconsidering');

/** Beside the title of a request when there are more, itself included. `tabTaken` when Tab does something else in it. */
export const queueLabel = (length: number, tabTaken = false): string | undefined =>
  length > 1 ? joined(`${length} waiting`, !tabTaken && hintText(hint('request', 'next'))) : undefined;

export type InboxAction =
  | { type: 'added'; request: AgentRequest }
  /** Answered, or no longer needed by the agent. */
  | { type: 'withdrawn'; id: string }
  | { type: 'phase'; id: string; phase: PermissionPhase }
  /** Put the first request last, to look at the one behind it. */
  | { type: 'next' };

export function inboxReducer(state: readonly AgentRequest[], action: InboxAction): readonly AgentRequest[] {
  switch (action.type) {
    case 'added':
      return state.some(item => item.id === action.request.id) ? state : [...state, action.request];
    case 'withdrawn':
      return state.some(item => item.id === action.id) ? state.filter(item => item.id !== action.id) : state;
    case 'phase':
      return state.map(item =>
        item.kind === 'permission' && item.id === action.id
          ? { ...item, request: { ...item.request, phase: action.phase } }
          : item
      );
    case 'next':
      return state.length > 1 ? [...state.slice(1), state[0]!] : state;
  }
}
