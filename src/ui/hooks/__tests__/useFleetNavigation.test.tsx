import React, { useEffect, useState } from 'react';
import { EventEmitter } from 'node:events';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { KEY, mount, Owner, render } from '../../components/__tests__/helpers/keys.js';
import { useFleetNavigation } from '../useFleetNavigation.js';
import { ActivityProvider } from '../../contexts/ActivityContext.js';
import { ActivityStream } from '@services/ActivityStream.js';
import { ServiceRegistry } from '@services/ServiceRegistry.js';
import { frozenConversation, EMPTY_CONVERSATION } from '../useConversationSelector.js';
import type { Agent } from '@agent/Agent.js';
import { useKeys } from '../../keys/KeyRouter.js';
import type { BackgroundAgentTask } from '@services/BackgroundAgentManager.js';
import { ActivityEventType } from '@shared/index.js';

class Stdout extends EventEmitter { columns = 100; rows = 30; write = () => true; }
const mounted: Array<{ unmount: () => void }> = [];
afterEach(() => { mounted.splice(0).forEach(item => item.unmount()); vi.restoreAllMocks(); });
function agent(name: string) {
  const source = frozenConversation({ ...EMPTY_CONVERSATION, messages: [{ id: name, role: 'user', content: name }] });
  const controls = { ...source, setToolCallsExpanded: vi.fn(), toggleToolCallExpanded: vi.fn() };
  return { isProcessing: () => true, getSession: () => controls, getTokenManager: () => ({ getCurrentTokenCount: () => 10 }) } as unknown as Agent;
}

describe('fleet conversation ownership', () => {
  it('retains frozen completed children across pool reuse and returns to root only after removal', async () => {
    const main = agent('root');
    const child = agent('child');
    const completed = { ...EMPTY_CONVERSATION, messages: [{ id: 'frozen', role: 'user' as const, content: 'frozen child' }] };
    let tasks = [{ id: 'task', subAgent: child, status: 'running' }] as BackgroundAgentTask[];
    const stream = new ActivityStream();
    const manager = { listTasks: () => tasks };
    vi.spyOn(ServiceRegistry.getInstance(), 'get').mockImplementation(name => name === 'background_agent_manager' ? manager as any : null);
    let fleet!: ReturnType<typeof useFleetNavigation>;
    function Harness() {
      const [activeAgentId, setActiveAgentId] = useState('main');
      const [foreground, setForeground] = useState({ agent: main, id: 'main' });
      const current = useFleetNavigation({ activeAgentId, primaryAgent: main, foregroundAgent: foreground.agent, foregroundAgentId: foreground.id, notify: () => {},
        actions: { setActiveAgentId, resetTranscriptView: () => {} },
        selectForegroundConversation: (selected, id) => setForeground({ agent: selected, id }),
        returnToPrimaryConversation: () => setForeground({ agent: main, id: 'main' }) });
      useEffect(() => { fleet = current; });
      return null;
    }
    const instance = render(<ActivityProvider activityStream={stream}><Harness/></ActivityProvider>,
      { stdout: new Stdout() as unknown as NodeJS.WriteStream, debug: true, exitOnCtrlC: false, patchConsole: false });
    mounted.push(instance);
    await vi.waitFor(() => expect(fleet).toBeDefined());
    fleet.handleEnterAgent(1);
    await vi.waitFor(() => expect(fleet.isChildSelected).toBe(true));
    expect(fleet.conversationControls).toBe(child.getSession());
    fleet.conversationControls!.setToolCallsExpanded(true);
    expect(child.getSession().setToolCallsExpanded).toHaveBeenCalledWith(true);
    expect(main.getSession().setToolCallsExpanded).not.toHaveBeenCalled();
    tasks = [{ id: 'task', subAgent: child, status: 'done', completedView: completed, completedTokens: 12 }] as BackgroundAgentTask[];
    stream.emit({ id: 'done', type: ActivityEventType.AGENT_BACKGROUND_COMPLETE, timestamp: Date.now(), data: {} });
    await vi.waitFor(() => expect(fleet.completedChild).toBe(true));
    expect(fleet.conversationControls).toBeUndefined();
    expect(fleet.conversationSource.getSnapshot()).toBe(completed);
    child.getSession = () => main.getSession(); // Pool reuse must not change the selected history.
    expect(fleet.conversationSource.getSnapshot()).toBe(completed);
    tasks = [];
    stream.emit({ id: 'removed', type: ActivityEventType.AGENT_BACKGROUND_COMPLETE, timestamp: Date.now(), data: {} });
    await vi.waitFor(() => expect(fleet.isChildSelected).toBe(false));
    expect(fleet.conversationSource).toBe(main.getSession());
  });

  it('Ctrl+B backgrounds only shell commands owned by the selected conversation', async () => {
    const main = agent('root'); const child = agent('child');
    child.getInstanceId = () => 'selected-child-owner';
    const backgroundForeground = vi.fn(() => 2);
    const task = {id:'agent-child',status:'running',subAgent:child};
    const manager = {listTasks:()=>[task]};
    const stream = new ActivityStream();
    vi.spyOn(ServiceRegistry.getInstance(),'get').mockImplementation(name => name==='background_agent_manager' ? manager as any : name==='bash_process_manager' ? {backgroundForeground} as any : null);
    let fleet!: ReturnType<typeof useFleetNavigation>;
    const notify = vi.fn();
    function Harness() { fleet=useFleetNavigation({notify,activeAgentId:'agent-child',primaryAgent:main,foregroundAgent:child,foregroundAgentId:'agent-child',actions:{setActiveAgentId:vi.fn(),resetTranscriptView:vi.fn()},selectForegroundConversation:vi.fn(),returnToPrimaryConversation:vi.fn()}); return null; }
    mounted.push(render(<ActivityProvider activityStream={stream}><Harness/></ActivityProvider>,{stdout:new Stdout() as unknown as NodeJS.WriteStream,debug:true,exitOnCtrlC:false,patchConsole:false}));
    await vi.waitFor(()=>expect(fleet).toBeDefined());
    fleet.handleBackgroundCommand();
    expect(backgroundForeground).toHaveBeenCalledWith('selected-child-owner');
    expect(notify).toHaveBeenLastCalledWith('Moved 2 commands to the background');
    expect(fleet.isChildSelected).toBe(true);
    task.status='done';
    stream.emit({id:'complete',type:ActivityEventType.AGENT_BACKGROUND_COMPLETE,timestamp: Date.now(), data: {} });
    await vi.waitFor(()=>expect(fleet.completedChild).toBe(true));
    fleet.handleBackgroundCommand();
    expect(backgroundForeground).toHaveBeenCalledOnce();
    expect(notify).toHaveBeenLastCalledWith('No command is running');
  });

  it('never displays the pooled agent or root history when a completed snapshot is unavailable', async () => {
    const main = agent('root');
    const reused = agent('unrelated pooled work');
    const manager = { listTasks: () => [{ id: 'done', status: 'done', subAgent: reused }] };
    vi.spyOn(ServiceRegistry.getInstance(), 'get').mockImplementation(name => name === 'background_agent_manager' ? manager as any : null);
    let current!: ReturnType<typeof useFleetNavigation>;
    function Harness() {
      const fleet = useFleetNavigation({ activeAgentId: 'done', primaryAgent: main, foregroundAgent: reused, foregroundAgentId: 'done', notify: () => {},
        actions: { setActiveAgentId: () => {}, resetTranscriptView: () => {} }, selectForegroundConversation: () => {}, returnToPrimaryConversation: () => {} });
      useEffect(() => { current = fleet; });
      return null;
    }
    mounted.push(render(<ActivityProvider activityStream={new ActivityStream()}><Harness/></ActivityProvider>,
      { stdout: new Stdout() as unknown as NodeJS.WriteStream, debug: true, exitOnCtrlC: false, patchConsole: false }));
    await vi.waitFor(() => expect(current).toBeDefined());
    expect(current.conversationSource.getSnapshot().messages).toEqual([]);
    expect(current.conversationControls).toBeUndefined();
  });
});

describe('the list of agents', () => {
  type Task = Pick<BackgroundAgentTask, 'id' | 'status'>;
  function setup(tasks: Task[], view = 'main') {
    const main = agent('root');
    const agents = tasks.map(({ id }) => agent(id));
    const cancelTask = vi.fn();
    const manager = { listTasks: () => tasks.map((task, index) => ({ ...task, subAgent: agents[index] })), cancelTask };
    vi.spyOn(ServiceRegistry.getInstance(), 'get').mockImplementation(name => name === 'background_agent_manager' ? manager as any : null);
    const seen = { fleet: undefined as unknown as ReturnType<typeof useFleetNavigation>, view, composer: [] as string[] };
    const actions = { resetTranscriptView: () => {} };
    function Harness() {
      const [activeAgentId, setActiveAgentId] = useState(view);
      const [foreground, setForeground] = useState({ agent: main, id: 'main' });
      const fleet = useFleetNavigation({ activeAgentId, primaryAgent: main, foregroundAgent: foreground.agent, foregroundAgentId: foreground.id, notify: () => {},
        actions: { ...actions, setActiveAgentId },
        selectForegroundConversation: (selected, id) => setForeground({ agent: selected, id }),
        returnToPrimaryConversation: () => setForeground({ agent: main, id: 'main' }) });
      useEffect(() => { seen.fleet = fleet; seen.view = activeAgentId; });
      useKeys('composer', (_action, { input }) => { seen.composer.push(input); return true; });
      return null;
    }
    const stream = new ActivityStream();
    const press = mount(<ActivityProvider activityStream={stream}><Harness/><Owner scope="app"/></ActivityProvider>);
    const change = (update: () => void) => {
      update();
      stream.emit({ id: 'change', type: ActivityEventType.AGENT_END, timestamp: Date.now(), data: {} });
    };
    const open = async () => { await press(); seen.fleet.handleEnterFleet(); await press(); };
    return { press, open, seen, cancelTask, change };
  }
  const tasks: Task[] = [{ id: 'one', status: 'done' }, { id: 'two', status: 'running' }, { id: 'three', status: 'running' }];

  it('opens on the agent in view, or the first one that runs, or the first', async () => {
    for (const [list, view, index] of [[tasks, 'three', 3], [tasks, 'main', 2], [[{ id: 'one', status: 'done' }], 'main', 1]] as const) {
      const { open, seen } = setup([...list], view);
      await open();
      expect(seen.fleet).toMatchObject({ fleetFocused: true, fleetSelectedIndex: index });
    }
    const none = setup([]);
    await none.open();
    expect(none.seen.fleet.fleetFocused).toBe(false);
  });

  it('gives the keys back once a conversation is chosen', async () => {
    const { press, open, seen } = setup(tasks);
    await open();
    await press(KEY.down, KEY.down, KEY.enter);
    expect(seen.view).toBe('three');
    expect(seen.fleet.fleetFocused).toBe(false);
    await press('hi');
    expect(seen.composer).toEqual(['hi']);
  });

  it('leaves at the top and with Escape, and passes on what it has no use for', async () => {
    const { press, open, seen } = setup(tasks);
    await open();
    await press('a');
    expect(seen.composer).toEqual(['a']);
    expect(seen.fleet.fleetFocused).toBe(true);
    await press(KEY.escape);
    expect(seen.fleet.fleetFocused).toBe(false);
    await open();
    await press(KEY.up, KEY.up);
    expect(seen.fleet).toMatchObject({ fleetFocused: true, fleetSelectedIndex: 0 });
    await press(KEY.up);
    expect(seen.fleet.fleetFocused).toBe(false);
  });

  it('stays on the selected agent while others come and go', async () => {
    const list = [...tasks];
    const { press, open, seen, cancelTask, change } = setup(list);
    await open();
    change(() => { list.shift(); });
    await vi.waitFor(() => expect(seen.fleet.backgroundAgents).toHaveLength(2));
    expect(seen.fleet.fleetSelectedIndex).toBe(1);
    await press('x');
    expect(cancelTask).toHaveBeenCalledExactlyOnceWith('two');
    change(() => { list.shift(); });
    await vi.waitFor(() => expect(seen.fleet.backgroundAgents).toHaveLength(1));
    expect(seen.fleet).toMatchObject({ fleetFocused: true, fleetSelectedIndex: 0 });
  });

  it('stops an agent, and goes back when it was in view', async () => {
    const { press, open, seen, cancelTask } = setup(tasks, 'two');
    await open();
    await press('x');
    expect(cancelTask).toHaveBeenCalledExactlyOnceWith('two');
    expect(seen.view).toBe('main');
  });
});
