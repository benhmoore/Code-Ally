/** What the saved endpoints answer, for as long as a surface is open. */
import { ENDPOINT_RULE, parseEndpoint } from '@config/endpoint.js';
import { formatConfigValue, settingName } from '@config/metadata.js';
import { requireConnection, type Connection, type Target } from '@config/modelConnections.js';
import { isOpenAIEndpoint, type ModelProvider } from '@config/providers.js';
import { offeredEfforts } from '@llm/ProviderAdapter.js';
import { discoverConnection, enabledConnections, problemOf, type Discovery } from '@services/modelCatalog.js';
import type { ServiceRegistry } from '@services/ServiceRegistry.js';
import { doubtfulModelQuestion } from '@agent/commands/ModelCommand.js';
import { confirm } from '../pages/confirmation.js';
import type { Next, Page, PageSource, TextField } from '../pages/page.js';
import { plural } from '@utils/format.js';

const effortKey = ({ connection, model }: Target) => JSON.stringify([connection, model]);

/** A slow endpoint never holds back the others. */
export class Endpoints {
  readonly results = new Map<string, Discovery>();
  /** By connection and model. */
  private readonly efforts = new Map<string, string[] | undefined>();
  private readonly checks = new Map<string, symbol>();
  private readonly listeners = new Set<() => void>();
  private first?: Promise<unknown>;

  constructor(readonly registry: ServiceRegistry) {}

  get config() { return this.registry.getRequired('config_manager').getConfig(); }

  readonly subscribe = (changed: () => void): (() => void) => {
    this.listeners.add(changed);
    return () => this.listeners.delete(changed);
  };

  /** Ask every enabled endpoint once per visit. Resolves with the first answer. */
  start(): Promise<unknown> {
    return this.first ??= Promise.race(enabledConnections(this.config).map(entry => this.check(entry)));
  }

  async check(entry: Connection, signal?: AbortSignal): Promise<Discovery> {
    const check = Symbol(entry.name);
    this.checks.set(entry.name, check);
    const result = await discoverConnection(entry, signal);
    if (this.checks.get(entry.name) === check && !signal?.aborted) {
      this.results.set(entry.name, result);
      this.changed();
    }
    return result;
  }

  /** What an endpoint said, asking it if it has not answered yet. */
  async resultOf(connection: string, signal?: AbortSignal): Promise<Discovery> {
    const result = this.results.get(connection) ?? await this.check(requireConnection(this.config, connection), signal);
    signal?.throwIfAborted();
    return result;
  }

  forget(name: string): void {
    this.checks.delete(name);
    this.results.delete(name);
  }

  /** The reasoning efforts of a model. Finding out can need its server. */
  async effortsOf(target: Target, signal?: AbortSignal): Promise<string[]> {
    const known = this.efforts.get(effortKey(target));
    if (known) return known;
    const found = this.results.get(target.connection)?.models.find(model => model.name === target.model);
    const efforts = await offeredEfforts(requireConnection(this.config, target.connection), target.model, found, signal);
    signal?.throwIfAborted();
    this.efforts.set(effortKey(target), efforts);
    return efforts;
  }

  /** The same if it is known already. Otherwise the page is read again once it is. */
  knownEfforts(target: Target): string[] | undefined {
    const key = effortKey(target);
    if (!this.efforts.has(key)) {
      this.efforts.set(key, undefined);
      void this.effortsOf(target).catch(() => this.efforts.set(key, [])).then(() => this.changed());
    }
    return this.efforts.get(key);
  }

  private changed(): void {
    this.listeners.forEach(listener => listener());
  }
}

/** Finding out what a model can do takes as long as loading it. */
export const CHECKING_MODEL = 'Checking the model';

/** Go on with a model, after asking about it where it may not do. `asked` is whether that question is still open. */
export async function orAsk(model: string, doubt: string | undefined, signal: AbortSignal, go: (signal: AbortSignal, asked: boolean) => Promise<Next>): Promise<Next> {
  return doubt
    ? { to: 'page', page: confirm({ ...doubtfulModelQuestion(model, doubt), abortable: true, progress: CHECKING_MODEL, run: signal => go(signal, true) }) }
    : go(signal, false);
}

/** Asked wherever a server is added, above the kinds there are. */
export const PROVIDER_QUESTION = 'Which kind of server runs your models?';

/** In a few words, for beside a name. */
export function statusOf(result?: Discovery): string {
  if (!result) return 'checking…';
  if (result.error) return `unavailable (${result.error})`;
  return result.supported ? plural(result.models.length, 'model') : 'does not list its models';
}

/** Pages that follow the endpoints as they answer. */
export const live = (endpoints: Endpoints, subject: string, load: () => Page): PageSource => ({
  subject,
  subscribe: endpoints.subscribe,
  load: () => {
    void endpoints.start();
    return load();
  },
});

/** Read what an endpoint has, or say which address did not answer and why. */
export async function reach(entry: Connection, signal: AbortSignal): Promise<Discovery> {
  const result = await discoverConnection(entry, signal);
  signal.throwIfAborted();
  if (result.error) throw new Error(problemOf(result));
  return result;
}

export const validateEndpoint = (text: string): string | undefined =>
  parseEndpoint(text) === undefined ? ENDPOINT_RULE : undefined;

/** Whether a server gets a key, and from where. */
export const keyStatus = ({ provider, endpoint, api_key }: Pick<Connection, 'provider' | 'endpoint' | 'api_key'>): string => {
  if (!api_key && provider === 'anthropic') return 'from ANTHROPIC_API_KEY';
  if (!api_key && provider === 'openai-responses' && isOpenAIEndpoint(endpoint) && process.env.OPENAI_API_KEY?.trim())
    return 'from OPENAI_API_KEY';
  return formatConfigValue('api_key', api_key);
};

/** The key of an endpoint is never shown, so an empty field has to say what it means. */
export const keyField = (provider: ModelProvider, saved = false): TextField => ({
  kind: 'text', id: 'key', label: settingName('api_key'), secret: true, optional: true,
  hint: saved ? 'Leave empty to keep the saved key. A new address needs its own.'
    : provider === 'openai-responses' ? 'Leave empty to use OPENAI_API_KEY at api.openai.com'
    : provider === 'anthropic' ? 'Leave empty to use ANTHROPIC_API_KEY'
    : 'Leave empty if the server needs none',
});
