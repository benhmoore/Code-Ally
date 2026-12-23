/**
 * Show one thing at the bottom of the screen: the agent's first request, else
 * the surface the user opened, else the composer.
 *
 * All of them stay mounted. What is covered keeps its state and comes back as
 * it was, without anyone having to save it.
 */
import React from 'react';
import { Box } from 'ink';
import type { PermissionMode } from '../../security/PermissionMode.js';
import type { ModelClient } from '../../llm/ModelClient.js';
import type { Config } from '@shared/index.js';
import { agentFleetLabels } from '../components/AgentFleetView.js';
import { PermissionPrompt } from '../components/PermissionPrompt.js';
import { PlanApprovalPrompt } from '../components/PlanApprovalPrompt.js';
import type { BackgroundAgentInfo } from '../hooks/useBackgroundAgents.js';
import { KeyScope, useKeys } from '../keys/KeyRouter.js';
import type { DialogController } from './DialogController.js';
import { FormRequest } from './FormRequest.js';
import type { AgentRequest } from './requestInbox.js';
import { useArmed } from './useArmed.js';

interface RequestViewProps {
  agents?: BackgroundAgentInfo[];
  modelClient?: ModelClient;
  config?: Partial<Config>;
  permissionMode?: PermissionMode;
  requestedPermissionMode?: PermissionMode;
  onPermissionModeCycle?: () => void;
}

export interface DialogHostProps extends RequestViewProps {
  dialogs: DialogController;
  /** What the running turn is doing. */
  status: React.ReactNode;
  /** Shown here while the composer, which has its own place for it, is covered. */
  notice?: React.ReactNode;
  /** The open user surface. */
  surface?: React.ReactNode;
  /** The composer. */
  children: React.ReactNode;
}

function Layer({ shown, children }: { shown: boolean; children: React.ReactNode }) {
  return <Box flexDirection="column" display={shown ? 'flex' : 'none'}>{children}</Box>;
}

export function DialogHost({ dialogs, status, notice, surface, children, ...view }: DialogHostProps) {
  const { requests } = dialogs;
  const head = requests[0];
  const { armed, bringForward } = useArmed(head?.id, surface ? 'surface' : 'composer');
  useKeys('request', action => {
    if (action !== 'next') return false;
    bringForward();
    dialogs.next();
    return true;
  }, requests.length > 1);

  return (
    <Box flexDirection="column">
      {/* A row that is there with or without a notice, so the options below never move under the pointer. */}
      {(head || surface) && <Box height={1}>{notice}</Box>}
      <Box flexDirection="column">{status}</Box>
      {requests.map(item => (
        <Layer key={item.id} shown={item === head}>
          <KeyScope scope="request" active={item === head}>
            <RequestView {...view} item={item} dialogs={dialogs} front={item === head} armed={armed}/>
          </KeyScope>
        </Layer>
      ))}
      <Layer shown={!head && !!surface}><KeyScope scope="surface">{surface}</KeyScope></Layer>
      <Layer shown={!head && !surface}>{children}</Layer>
    </Box>
  );
}

/** Named as in the list of agents, so that it can be found there. */
function askerOf(agentId: string | undefined, agents: BackgroundAgentInfo[]): string {
  const at = agents.findIndex(({ subAgent }) => subAgent.getInstanceId() === agentId);
  return agentFleetLabels(agents)[at] ?? 'Another agent';
}

function RequestView({ item, dialogs, front, armed, agents = [], modelClient, config, ...permission }: RequestViewProps & {
  item: AgentRequest;
  dialogs: DialogController;
  front: boolean;
  armed: boolean;
}) {
  const shared = { armed, queueLength: dialogs.requests.length };
  switch (item.kind) {
    case 'permission':
      return <PermissionPrompt {...shared} {...permission} request={item.request} modelClient={modelClient} config={config} visible={front}
        asker={item.request.delegated ? askerOf(item.request.agentId, agents) : undefined}
        onAnswer={(choice, instruction) => dialogs.answer(item, { choice, instruction })}/>;
    case 'plan':
      return <PlanApprovalPrompt {...shared} config={config} request={item.request} onAnswer={answer => dialogs.answer(item, answer)}/>;
    case 'form':
      return <FormRequest {...shared} request={item.request} onAnswer={answer => dialogs.answer(item, answer)}/>;
  }
}
