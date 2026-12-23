import { ActivityEventType } from '../types/index.js';
import { ConnectionUnavailable } from './httpTransport.js';
import type { Connection } from '../config/modelConnections.js';
import { ModelClient, type ModelClientConfig, type SendOptions } from './ModelClient.js';
import type { Message } from '../types/index.js';
import { providerPinsConversation, type ModelProvider } from '../config/providers.js';
import { SEPARATOR } from '../utils/format.js';

export type TransportFactory = (provider: ModelProvider, config: ModelClientConfig) => ModelClient;

/** Stable client reference shared by agents, compaction, and background services.
 * Connection changes replace the transport for subsequent requests. Requests
 * already running retain their transport until they finish.
 */
export class ConfigurableModelClient extends ModelClient {
  private preferred = '';
  private backups: (Connection & { model: string; reasoningEffort?: string })[] = [];
  private cooldown = new Map<string, number>();

  setRoute(route: { preferred: Connection; fallbacks: (Connection & { model: string; reasoningEffort?: string })[] }) {
    this.preferred = route.preferred.name;
    this.backups = route.fallbacks;
    this.cooldown = new Map();
  }

  private client: ModelClient;
  private readonly retired = new Set<ModelClient>();
  private readonly active = new Map<ModelClient, number>();
  private readonly closingTransports = new WeakMap<ModelClient, Promise<void>>();
  private readonly pendingClosures = new Set<Promise<void>>();
  private readonly closeFailures: unknown[] = [];
  private closePromise?: Promise<void>;

  constructor(
    private provider: ModelProvider,
    private config: ModelClientConfig,
    private readonly factory: TransportFactory
  ) {
    super();
    this.client = factory(provider, config);
  }

  get providerId() {
    return this.client.providerId;
  }
  get capabilities() {
    return this.client.capabilities;
  }
  get modelName() {
    return this.client.modelName;
  }
  get endpoint() {
    return this.client.endpoint;
  }

  private replace(config: ModelClientConfig, provider = this.provider): void {
    if (this.closePromise) throw new Error('Model client is closed');
    const next = this.factory(provider, config);
    const previous = this.client;
    this.config = config;
    this.provider = provider;
    this.client = next;
    if (this.active.has(previous)) this.retired.add(previous);
    else this.closeTransport(previous);
  }

  private closeTransport(client: ModelClient): Promise<void> {
    const existing = this.closingTransports.get(client);
    if (existing) return existing;
    const operation = Promise.resolve().then(() => client.close?.());
    this.closingTransports.set(client, operation);
    this.pendingClosures.add(operation);
    void operation.then(
      () => this.pendingClosures.delete(operation),
      error => {
        this.pendingClosures.delete(operation);
        this.closeFailures.push(error);
      }
    );
    return operation;
  }

  setProvider(provider: ModelProvider): void {
    if (provider !== this.provider) this.replace({ ...this.config, supportsImages: undefined }, provider);
  }

  setApiKey(apiKey: string | null | undefined): void {
    if ((apiKey ?? undefined) !== this.config.apiKey) this.replace({ ...this.config, apiKey: apiKey ?? undefined });
  }

  private update<K extends keyof ModelClientConfig>(key: K, value: ModelClientConfig[K]): void {
    if (Object.is(this.config[key], value)) return;
    this.replace({ ...this.config, [key]: value });
  }

  setModelName(value: string) {
    this.update('modelName', value);
  }
  setEndpoint(value: string) {
    this.update('endpoint', value);
  }
  setTemperature(value: number | undefined) {
    this.update('temperature', value);
  }
  setContextSize(value: number) {
    this.update('contextSize', value);
  }
  setMaxTokens(value: number) {
    this.update('maxTokens', value);
  }
  setReasoningEffort(value: string | undefined) {
    this.update('reasoningEffort', value);
  }
  setSampling(value: ModelClientConfig['sampling']) {
    this.update('sampling', value);
  }
  override setSupportsImages(value: boolean | undefined) {
    this.update('supportsImages', value);
  }

  private async withClient<T>(run: (client: ModelClient) => Promise<T>): Promise<T> {
    if (this.closePromise) throw new Error('Model client is closed');
    const client = this.client;
    this.active.set(client, (this.active.get(client) ?? 0) + 1);
    try {
      return await run(client);
    } finally {
      const remaining = this.active.get(client)! - 1;
      if (remaining) this.active.set(client, remaining);
      else {
        this.active.delete(client);
        if (this.retired.delete(client)) this.closeTransport(client);
      }
    }
  }

  send(messages: readonly Message[], options: SendOptions) {
    if (
      !this.backups.length ||
      providerPinsConversation(this.provider) ||
      (options.providerState && options.providerState.kind !== 'chat')
    )
      return this.withClient(client => client.send(messages, options));

    // Snapshot the complete route before awaiting. A live edit affects only later requests.
    const { config, preferred, cooldown } = this;
    const candidates = [
      { name: preferred, backup: undefined },
      ...this.backups.filter(c => !providerPinsConversation(c.provider)).map(backup => ({ name: backup.name, backup })),
    ];
    const ready = candidates.filter(c => (cooldown.get(c.name) ?? 0) <= Date.now());
    const order = ready.length ? [...ready, ...candidates.filter(c => !ready.includes(c))] : candidates;
    return this.withClient(async primary => {
      for (const [index, { name, backup }] of order.entries()) {
        if (options.signal.aborted) return { role: 'assistant' as const, content: '', interrupted: true };
        const client = !backup
          ? primary
          : this.factory(backup.provider, {
              ...config,
              endpoint: backup.endpoint,
              modelName: backup.model,
              // Each backup carries its own remembered effort; absent means inherit.
              reasoningEffort: 'reasoningEffort' in backup ? backup.reasoningEffort : config.reasoningEffort,
              apiKey: backup.api_key ?? undefined,
              headers: undefined,
              supportsImages: undefined,
            });
        try {
          if (options.retryPolicy !== 'auxiliary' && (backup || index || cooldown.size > 0))
            (options.activityStream ?? config.activityStream)?.emit({
              id: 'model-route-' + Date.now(),
              type: ActivityEventType.STATUS_MESSAGE,
              timestamp: Date.now(),
              parentId: options.parentId,
              data: {
                message: 'Using ' + name + SEPARATOR + client.modelName,
                route: { connection: name, model: client.modelName, fallback: !!backup },
              },
            });
          const result = await client.send(messages, { ...options, allowFailover: index < order.length - 1 });
          if (!result.interrupted && !result.error) cooldown.delete(name);
          return result;
        } catch (error) {
          if (!(error instanceof ConnectionUnavailable)) throw error;
          cooldown.set(name, Date.now() + 30000);
        } finally {
          if (backup) await client.close?.();
        }
      }
      throw new Error('No available model connections.');
    });
  }
  override previewRequest(messages: readonly Message[], options: SendOptions) {
    return this.client.previewRequest(messages, options);
  }
  override getReplayedReasoningText(message: Message): string | undefined {
    return this.client.getReplayedReasoningText?.(message);
  }
  override countInput(messages: readonly Message[], options: SendOptions) {
    return this.withClient(client => client.countInput(messages, options));
  }
  override refreshPromptCache(messages: readonly Message[], options: SendOptions) {
    // No failover: only the transport that holds the cache entry can refresh it.
    return this.withClient(client => client.refreshPromptCache(messages, options));
  }
  override compactProviderState(messages: readonly Message[], options: SendOptions) {
    return this.withClient(client => client.compactProviderState(messages, options));
  }
  close(): Promise<void> {
    this.closePromise ??= Promise.resolve().then(async () => {
      for (const client of new Set([this.client, ...this.retired])) this.closeTransport(client);
      await Promise.allSettled(this.pendingClosures);
      this.retired.clear();
      if (this.closeFailures.length) throw new AggregateError(this.closeFailures, 'Model transport cleanup failed');
    });
    return this.closePromise;
  }
}
