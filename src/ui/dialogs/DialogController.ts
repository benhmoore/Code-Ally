/** What is open: the requests of the agent, each answered once, and the surface the user opened. */
import { useCallback, useMemo, useRef, useState } from 'react';
import { PermissionChoice } from '@agent/TrustManager.js';
import type { PlanApprovalResponse } from '@services/PlanModeManager.js';
import { ActivityEventType, type FormRequest, type FormValues } from '@shared/index.js';
import { sendTerminalNotification } from '../../utils/terminal.js';
import type { PermissionRequest } from '../components/PermissionPrompt.js';
import type { PlanApprovalRequest } from '../components/PlanApprovalPrompt.js';
import { useActivityStreamContext } from '../contexts/ActivityContext.js';
import { useActivityEvent } from '../hooks/useActivityEvent.js';
import type { SurfaceRequest } from '../pages/page.js';
import { inboxReducer, type AgentRequest, type InboxAction } from './requestInbox.js';

export interface RequestAnswer {
  /** The instruction belongs to `instruct` and is empty otherwise. */
  permission: { choice: PermissionChoice; instruction: string };
  plan: PlanApprovalResponse;
  form: { data: FormValues } | { cancelled: true };
}

export interface DialogController {
  readonly requests: readonly AgentRequest[];
  /** Every opening has an id of its own, so opening the same surface again starts it afresh. */
  readonly surface?: { id: number; request: SurfaceRequest };
  /** Open a surface in place of the one that is open. */
  open(surface: SurfaceRequest): void;
  close(): void;
  /** Look at the next waiting request. */
  next(): void;
  /** Send the one answer to a request and close it. A second answer does nothing. */
  answer<K extends AgentRequest['kind']>(request: Extract<AgentRequest, { kind: K }>, answer: RequestAnswer[K]): void;
}

/** `onInstruct` gets the instance id of the agent that asked. */
export function useDialogController(onInstruct: (instruction: string, agentId: string | undefined) => void): DialogController {
  const stream = useActivityStreamContext();
  const [requests, setRequests] = useState<readonly AgentRequest[]>([]);
  // Ahead of the rendered state when several events arrive between renders.
  const current = useRef(requests);
  const update = useCallback((action: InboxAction) => {
    current.current = inboxReducer(current.current, action);
    setRequests(current.current);
  }, []);
  const add = (request: AgentRequest) => {
    update({ type: 'added', request });
    sendTerminalNotification();
  };
  const withdraw = (event: { data: { requestId?: string } }) => {
    if (event.data.requestId) update({ type: 'withdrawn', id: event.data.requestId });
  };

  useActivityEvent(ActivityEventType.PERMISSION_REQUEST, ({ data }) =>
    add({ kind: 'permission', id: data.requestId, request: data as PermissionRequest }));
  useActivityEvent(ActivityEventType.PLAN_APPROVAL_REQUEST, ({ data }) =>
    add({ kind: 'plan', id: data.requestId, request: data as PlanApprovalRequest }));
  useActivityEvent(ActivityEventType.TOOL_FORM_REQUEST, ({ data }) =>
    add({ kind: 'form', id: data.requestId, request: data as FormRequest }));
  useActivityEvent(ActivityEventType.PERMISSION_PHASE, ({ data }) =>
    update({ type: 'phase', id: data.requestId, phase: data.phase }));
  useActivityEvent(ActivityEventType.PERMISSION_RESPONSE, withdraw);
  useActivityEvent(ActivityEventType.PERMISSION_DISMISSED, withdraw);
  useActivityEvent(ActivityEventType.PLAN_APPROVAL_RESPONSE, withdraw);
  useActivityEvent(ActivityEventType.PLAN_APPROVAL_DISMISSED, withdraw);
  useActivityEvent(ActivityEventType.TOOL_FORM_RESPONSE, withdraw);
  useActivityEvent(ActivityEventType.TOOL_FORM_CANCEL, withdraw);
  useActivityEvent(ActivityEventType.TOOL_FORM_DISMISSED, withdraw);

  const instruct = useRef(onInstruct);
  instruct.current = onInstruct;

  const [surface, setSurface] = useState<DialogController['surface']>();
  const open = useCallback((request: SurfaceRequest) => setSurface(previous => ({ id: (previous?.id ?? 0) + 1, request })), []);
  const close = useCallback(() => setSurface(undefined), []);

  return useMemo<DialogController>(() => {
    const respond = (requestId: string, type: ActivityEventType, data: object) =>
      stream.emit({ id: `response_${requestId}`, type, timestamp: Date.now(), data: { requestId, ...data } });
    return {
      requests,
      surface,
      open,
      close,
      next: () => update({ type: 'next' }),
      answer: (request, answer) => {
        if (!current.current.some(item => item.id === request.id)) return;
        update({ type: 'withdrawn', id: request.id });
        // The signature pairs each kind of request with its answer.
        const sent = { ...request, answer } as { [K in AgentRequest['kind']]: Extract<AgentRequest, { kind: K }> & { answer: RequestAnswer[K] } }[AgentRequest['kind']];
        switch (sent.kind) {
          case 'permission': {
            const { choice, instruction } = sent.answer;
            // The agent reads the instruction when the denial returns control to it.
            if (choice === PermissionChoice.INSTRUCT) instruct.current(instruction, sent.request.agentId);
            respond(request.id, ActivityEventType.PERMISSION_RESPONSE, { choice });
            return;
          }
          case 'plan':
            respond(request.id, ActivityEventType.PLAN_APPROVAL_RESPONSE, sent.answer);
            return;
          case 'form':
            respond(request.id, 'cancelled' in sent.answer ? ActivityEventType.TOOL_FORM_CANCEL : ActivityEventType.TOOL_FORM_RESPONSE, sent.answer);
        }
      },
    };
  }, [requests, surface, open, close, stream, update]);
}
