/** Connect a model server and choose how Ally works with it. Nothing is saved before the last page. */
import { needsSetup } from '../../cli/validation.js';
import { parseEndpoint } from '@config/endpoint.js';
import { connections, credentials } from '@config/modelConnections.js';
import { settingName } from '@config/metadata.js';
import { getModelProvider, MODEL_PROVIDERS, type ModelProvider } from '@config/providers.js';
import { identityChangeBlock } from '@services/modelIdentity.js';
import { doubtAbout, type Discovery } from '@services/modelCatalog.js';
import { notifySelection } from '@services/ModelConnections.js';
import { applyRuntimeConfigUpdates } from '@services/RuntimeConfigSync.js';
import { SetupWizard, type SetupConfig } from '@services/SetupWizard.js';
import { formatError } from '@utils/errorUtils.js';
import { PERMISSION_MODE_LABELS, PERMISSION_MODES, type PermissionMode } from '../../security/PermissionMode.js';
import { textOf } from '../pages/formState.js';
import { page, type Next, type PageSource, type Row, type Verb } from '../pages/page.js';
import { question, type SurfaceContext } from './context.js';
import { CHECKING_MODEL, keyField, keyStatus, orAsk, PROVIDER_QUESTION, reach, validateEndpoint } from './endpoints.js';
import { MODEL_EXAMPLE } from './model.js';
import { joined, plural } from '@utils/format.js';

const STEPS = ['Provider', 'Server', 'Model', 'Context size', 'Permission mode', 'Review'] as const;
const PERMISSION_DETAILS: Record<PermissionMode, string> = {
  manual: 'Ally asks before protected operations.',
  auto: 'The primary model reviews actions, and Ally asks when it is not sure.',
  'allow-all': 'Ally never asks. Choose it only where you trust everything it can reach.',
};

/** Every page has the same title, and says which step it is. */
const step = (name: (typeof STEPS)[number]) => ({ title: 'Setup', meta: joined(`${STEPS.indexOf(name) + 1} of ${STEPS.length}`, name) });

export function setupPage({ registry }: Pick<SurfaceContext, 'registry'>): PageSource {
  const manager = registry.getRequired('config_manager');
  const wizard = new SetupWizard(manager);
  const config = manager.getConfig();
  const usedProvider = config.provider ?? 'ollama';
  /** What has been chosen so far, starting from the settings there are. */
  const draft: SetupConfig = {
    ...credentials(connections(config)[0]!),
    model: config.model ?? '', context_size: config.context_size, permission_mode: config.permission_mode,
  };
  /** What the review has to mention about the model. */
  let note: string | undefined;
  /** Settings that are saved, though they may not be in use yet. */
  let saved: string | undefined;

  /** What a row or a form does that goes on to the next page. */
  const lead = <T>(next: (value: T, signal: AbortSignal) => Promise<PageSource>, progress?: string): Verb<T> => ({
    label: 'continue', abortable: true, progress, run: async (value, signal) => ({ to: 'page', page: await next(value, signal) }),
  });

  const save = async (): Promise<Next> => {
    const wanted = JSON.stringify(draft);
    try {
      const block = identityChangeBlock(registry, draft);
      if (block) throw new Error(block);
      // Settings that could not be put to use are not written a second time.
      if (saved !== wanted) await wizard.applySetupConfig(draft);
      saved = wanted;
      const committed = manager.getConfig();
      applyRuntimeConfigUpdates(registry, committed);
      notifySelection(registry, committed);
    } catch (error) {
      throw new Error(`${saved === wanted ? 'Settings saved, but they are not in use yet' : 'Settings were not saved'}: ${formatError(error)}`, { cause: error });
    }
    return { to: 'close', notice: `Ready with ${draft.model}` };
  };

  const review = page('review', () => {
    const follows = draft.provider !== usedProvider && config.service_model && !config.model_connections?.service;
    return {
      kind: 'list', ...step('Review'),
      text: [note, follows && 'The background model will follow the primary model.'].filter(Boolean).join(' ') || undefined,
      facts: [
        { label: settingName('provider'), value: getModelProvider(draft.provider).label },
        { label: settingName('endpoint'), value: draft.endpoint },
        { label: settingName('api_key'), value: keyStatus(draft) },
        { label: settingName('model'), value: draft.model },
        { label: settingName('context_size'), value: plural(draft.context_size, 'token') },
        { label: settingName('permission_mode'), value: PERMISSION_MODE_LABELS[draft.permission_mode] },
      ],
      rows: [{ id: 'save', label: 'Save these settings', run: { label: 'save', run: save } }],
    };
  });

  const permissions = page('permissions', () => ({
    kind: 'list', ...step('Permission mode'),
    selected: draft.permission_mode,
    rows: PERMISSION_MODES.map((mode): Row => ({
      id: mode, label: PERMISSION_MODE_LABELS[mode], detail: PERMISSION_DETAILS[mode], current: mode === config.permission_mode,
      run: lead(async () => {
        draft.permission_mode = mode;
        return review;
      }),
    })),
  }));

  const contextSize = page('context sizes', () => ({
    kind: 'list', ...step('Context size'),
    text: 'A larger window uses more memory. Match the setting of your server.',
    selected: String(draft.context_size),
    rows: wizard.getContextSizeOptions(config.context_size).map(({ value, label }): Row => ({
      id: String(value), label, current: value === config.context_size,
      run: lead(async () => {
        draft.context_size = value;
        return permissions;
      }),
    })),
  }));

  /** Go on with a model, unless it cannot do the work. */
  const take = (found: Discovery): Verb<string> => ({
    label: 'continue', abortable: true, progress: CHECKING_MODEL,
    run: async (name, signal) => {
      const { tools, note: untold } = await wizard.inspectModel({ ...draft, model: name }, found.models.find(item => item.name === name), signal);
      signal.throwIfAborted();
      if (tools === 'unsupported') throw new Error(`${name} does not support tools. Choose another model.`);
      const doubt = doubtAbout(found, name) ?? (tools === 'unknown' ? untold : undefined);
      return orAsk(name, doubt, signal, async (_, asked) => {
        draft.model = name;
        note = doubt;
        return { to: 'page', page: contextSize, replace: asked };
      });
    },
  });

  const model = (found: Discovery): PageSource => page('models', () => ({
    kind: 'list', ...step('Model'),
    text: found.models.length ? undefined
      : found.supported ? 'The server has no models yet. Install one and go back, or enter its name.' : 'The server does not list its models.',
    selected: `model:${draft.model}`,
    rows: found.models.map(({ name }): Row => {
      const verb = take(found);
      return { id: `model:${name}`, label: name, current: name === config.model, run: { ...verb, run: (_, signal) => verb.run(name, signal) } };
    }),
    actions: [{ id: 'manual', label: 'Enter a model name…', open: { verb: 'type', page: question(
      step('Model'), { label: 'Model name', example: MODEL_EXAMPLE, initial: found.models.length ? undefined : draft.model }, take(found)) } }],
  }));

  const server = (provider: ModelProvider): PageSource => {
    // Neither an address nor a key means anything to another kind of server.
    const known = provider === usedProvider ? config : undefined;
    return page('server', () => ({
      kind: 'form', ...step('Server'), layout: 'stack',
      text: getModelProvider(provider).label,
      fields: [
        { kind: 'text', id: 'endpoint', label: settingName('endpoint'), initial: known?.endpoint || getModelProvider(provider).endpoint,
          validate: validateEndpoint },
        keyField(provider, !!known?.api_key),
      ],
      submit: lead(async (values, signal) => {
        const endpoint = parseEndpoint(textOf(values, 'endpoint'))!;
        const api_key = textOf(values, 'key') || (known?.endpoint === endpoint && known.api_key) || null;
        const found = await reach({ name: 'setup', provider, endpoint, api_key }, signal);
        Object.assign(draft, { provider, endpoint, api_key });
        return model(found);
      }, 'Connecting'),
    }));
  };

  return {
    ...page('setup', () => ({
      kind: 'list', ...step('Provider'),
      text: PROVIDER_QUESTION,
      selected: draft.provider,
      rows: MODEL_PROVIDERS.map(({ value, label, endpoint }): Row => ({
        id: value, label, detail: value === usedProvider && config.endpoint || endpoint, current: value === usedProvider,
        open: { verb: 'continue', page: server(value) },
      })),
    })),
    leaving: () => needsSetup(manager.getConfig())
      ? { question: 'Leave setup?', effect: 'Ally cannot answer until a model is chosen.', verb: 'Leave', danger: false }
      : undefined,
  };
}
