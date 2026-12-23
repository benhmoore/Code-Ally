/**
 * OAuth for one HTTP MCP server. The SDK owns discovery, registration, PKCE,
 * issuer checks, token exchange and refresh. This class owns storage, the
 * browser and the loopback callback.
 *
 * A browser opens only between `listen()` and `stopListening()`, so background
 * connections and tool calls can refresh tokens but never start a sign-in.
 */

import { randomBytes } from 'node:crypto';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import type {
  FetchLike,
  OAuthClientMetadata,
  OAuthClientProvider,
  OAuthDiscoveryState,
  StoredOAuthClientInformation,
  StoredOAuthTokens,
} from '@modelcontextprotocol/client';
import { logger } from '@services/Logger.js';
import type { MCPServerConfig } from './MCPConfig.js';
import type { MCPCredentialStore, MCPServerCredentials } from './MCPCredentialStore.js';
import { MCPError } from './MCPError.js';
import { isSecureOrLoopback } from './MCPServerSpec.js';

const SIGN_IN_TIMEOUT_MS = 5 * 60_000;
const CALLBACK_PATH = '/callback';

type OAuthCredentials = NonNullable<MCPServerCredentials['oauth']>;

function mergeScopes(...scopes: (string | null | undefined)[]): string {
  return [...new Set(scopes.flatMap(scope => scope?.split(' ') ?? []).filter(Boolean))].join(' ');
}

interface Refresh {
  offered: string;
  answer: Promise<Response>;
  /** Known once the server has answered. */
  issued?: StoredOAuthTokens;
}

export class MCPOAuthSession implements OAuthClientProvider {
  /** The SDK reached the authorization step, so the server does require OAuth. */
  challenged = false;
  /** The browser was sent to the authorization page and a callback is expected. */
  signInStarted = false;
  readonly sdkLogger = {
    debug: (...args: unknown[]) => logger.debug('[MCP OAuth]', ...args),
    info: (...args: unknown[]) => logger.debug('[MCP OAuth]', ...args),
    warn: (...args: unknown[]) => logger.debug('[MCP OAuth]', ...args),
    error: (...args: unknown[]) => logger.debug('[MCP OAuth]', ...args),
  };

  private server?: Server;
  private port = 0;
  private callback?: Promise<URLSearchParams>;
  private readonly stateValue = randomBytes(32).toString('base64url');
  private verifier?: string;
  private discovery?: OAuthDiscoveryState;
  private requestedScope?: string;
  /** Token set most recently offered to the SDK for a refresh. */
  private offeredRefreshToken?: string;
  private refresh: Refresh | undefined;

  constructor(
    private readonly name: string,
    private readonly config: MCPServerConfig,
    private readonly store: MCPCredentialStore,
    private readonly openSignIn: (url: string) => Promise<void>,
  ) {}

  // Loopback callback

  async listen(): Promise<void> {
    const fixedPort = this.config.oauth?.callbackPort;
    const preferred = fixedPort ?? (await this.read()).redirectPort ?? 0;
    let resolveCallback!: (params: URLSearchParams) => void;
    this.callback = new Promise(resolve => { resolveCallback = resolve; });
    const server = createServer((request, response) => {
      const url = new URL(request.url ?? '/', 'http://127.0.0.1');
      // Ignore stray requests rather than failing the sign-in they interrupt.
      if (request.method !== 'GET' || url.pathname !== CALLBACK_PATH || url.searchParams.get('state') !== this.stateValue) {
        response.writeHead(404).end();
        return;
      }
      const message = url.searchParams.has('code')
        ? 'Sign-in received. You can close this tab and return to Ally.'
        : 'Sign-in was not completed. Return to Ally for details.';
      response.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store', Connection: 'close' });
      response.end(message, () => resolveCallback(url.searchParams));
    });
    const bind = (port: number) => new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(port, '127.0.0.1', () => {
        server.off('error', reject);
        resolve();
      });
    });
    try {
      await bind(preferred);
    } catch (error) {
      if (fixedPort !== undefined || (error as NodeJS.ErrnoException).code !== 'EADDRINUSE') {
        throw new MCPError('AUTH_REQUIRED', `Could not listen for sign-in on port ${preferred}: ${(error as Error).message}`, this.name);
      }
      await bind(0);
    }
    this.port = (server.address() as AddressInfo).port;
    this.server = server;
  }

  async waitForCallback(signal: AbortSignal): Promise<URLSearchParams> {
    let onAbort: (() => void) | undefined;
    let timer: NodeJS.Timeout | undefined;
    try {
      return await Promise.race([
        this.callback!,
        new Promise<never>((_, reject) => {
          onAbort = () => reject(new MCPError('AUTH_REQUIRED', `Sign-in to "${this.name}" was canceled`, this.name));
          if (signal.aborted) onAbort();
          signal.addEventListener('abort', onAbort, { once: true });
          timer = setTimeout(
            () => reject(new MCPError('AUTH_REQUIRED', `Sign-in to "${this.name}" timed out after 5 minutes`, this.name)),
            SIGN_IN_TIMEOUT_MS,
          );
        }),
      ]);
    } finally {
      clearTimeout(timer);
      if (onAbort) signal.removeEventListener('abort', onAbort);
    }
  }

  stopListening(): void {
    this.server?.close();
    this.server?.closeAllConnections();
    this.server = undefined;
  }

  // Storage

  private async read(): Promise<OAuthCredentials> {
    return (await this.store.get(this.name, this.config)).oauth ?? {};
  }

  private patch(change: Partial<OAuthCredentials>): Promise<void> {
    return this.store.update(this.name, this.config, current => ({
      ...current,
      oauth: { ...current.oauth, ...change },
    }));
  }

  // OAuthClientProvider

  get redirectUrl(): string {
    return `http://127.0.0.1:${this.port}${CALLBACK_PATH}`;
  }

  get clientMetadata(): OAuthClientMetadata {
    return {
      client_name: 'Code Ally',
      redirect_uris: [this.redirectUrl],
      grant_types: ['authorization_code', 'refresh_token'],
      response_types: ['code'],
      token_endpoint_auth_method: 'none',
    };
  }

  state(): string {
    return this.stateValue;
  }

  async clientInformation(): Promise<StoredOAuthClientInformation | undefined> {
    const { oauth, oauthClientSecret } = await this.store.get(this.name, this.config);
    const clientId = this.config.oauth?.clientId;
    if (clientId) {
      return {
        client_id: clientId,
        ...(oauthClientSecret && { client_secret: oauthClientSecret }),
        ...(oauth?.client?.client_id === clientId && { issuer: oauth?.client?.issuer }),
      };
    }
    // Authorization servers match redirect URIs, so a new port needs a new client.
    if (this.server && oauth?.redirectPort !== this.port) return undefined;
    return oauth?.client;
  }

  async saveClientInformation(client: StoredOAuthClientInformation): Promise<void> {
    const clientId = this.config.oauth?.clientId;
    if (clientId) {
      if (client.client_id === clientId) await this.patch({ client: { client_id: clientId, issuer: client.issuer } });
      return;
    }
    await this.patch({ client, ...(this.server && { redirectPort: this.port }) });
  }

  async tokens(context?: { issuer: string }): Promise<StoredOAuthTokens | undefined> {
    const { tokens, pendingScope } = await this.read();
    // The stored grant is too narrow. Withhold it so this sign-in asks for more.
    if (this.server && pendingScope && !this.signInStarted) return undefined;
    if (context) this.offeredRefreshToken = tokens?.refresh_token;
    return tokens;
  }

  async saveTokens(tokens: StoredOAuthTokens): Promise<void> {
    const previous = (await this.read()).tokens;
    // Servers may omit `scope` when it matches the request.
    const scope = tokens.scope ?? this.requestedScope ?? previous?.scope;
    await this.patch({ tokens: { ...tokens, ...(scope && { scope }) }, pendingScope: undefined });
  }

  async redirectToAuthorization(url: URL): Promise<void> {
    const { tokens, pendingScope } = await this.read();
    const scope = url.searchParams.get('scope');
    if (!this.server || this.signInStarted) {
      const granted = new Set(tokens?.scope?.split(' '));
      if (tokens && scope?.split(' ').some(value => !granted.has(value))) {
        await this.patch({ pendingScope: mergeScopes(tokens.scope, scope) });
      }
      throw new MCPError(
        'AUTH_REQUIRED',
        this.signInStarted && this.server
          ? `"${this.name}" rejected the new sign-in`
          : `"${this.name}" needs you to sign in. Run /mcp start ${this.name}`,
        this.name,
      );
    }
    if (!isSecureOrLoopback(url)) {
      throw new MCPError('AUTH_REQUIRED', `"${this.name}" requested sign-in over an insecure URL`, this.name);
    }
    const requested = mergeScopes(scope, pendingScope);
    if (requested) url.searchParams.set('scope', requested);
    this.requestedScope = requested || undefined;
    this.signInStarted = true;
    await this.openSignIn(url.href);
  }

  saveCodeVerifier(verifier: string): void {
    this.verifier = verifier;
  }

  codeVerifier(): string {
    if (!this.verifier) throw new Error('No sign-in is in progress');
    return this.verifier;
  }

  saveDiscoveryState(state: OAuthDiscoveryState): void {
    this.discovery = state;
  }

  discoveryState(): OAuthDiscoveryState | undefined {
    this.challenged = true;
    return this.discovery;
  }

  async invalidateCredentials(scope: 'all' | 'client' | 'tokens' | 'verifier' | 'discovery'): Promise<void> {
    if (scope === 'all' || scope === 'verifier') this.verifier = undefined;
    if (scope === 'all' || scope === 'discovery') this.discovery = undefined;
    if (scope === 'all' || scope === 'client') await this.patch({ client: undefined });
    if (scope === 'all' || scope === 'tokens') {
      // Another call or Ally process may have rotated the token that was just
      // rejected. Its replacement is still good.
      const current = (await this.read()).tokens?.refresh_token;
      if (scope === 'tokens' && current && current !== this.offeredRefreshToken) return;
      await this.patch({ tokens: undefined });
    }
  }

  /**
   * Refresh tokens may be single use, so calls that were refused together share
   * one refresh. One that is late, and offers the used token or already its
   * successor, gets the same answer for as long as the server takes what it gave.
   */
  shareRefreshes(fetch: FetchLike): FetchLike {
    return async (url, init) => {
      const body = init?.body instanceof URLSearchParams ? init.body : undefined;
      const offered = body?.get('grant_type') === 'refresh_token' ? body.get('refresh_token') : undefined;
      if (!offered) {
        const response = await fetch(url, init);
        const used = new Headers(init?.headers).get('authorization')?.replace(/^bearer /i, '');
        // It has expired, or allows too little.
        if (used && used === this.refresh?.issued?.access_token && [401, 403].includes(response.status)) this.refresh = undefined;
        return response;
      }
      if (!this.refresh || ![this.refresh.offered, this.refresh.issued?.refresh_token].includes(offered)) {
        this.refresh = this.startRefresh(offered, fetch(url, init));
      }
      return (await this.refresh.answer).clone();
    };
  }

  private startRefresh(offered: string, request: Promise<Response>): Refresh {
    const forget = () => { if (this.refresh === refresh) this.refresh = undefined; };
    const refresh: Refresh = { offered, answer: request.then(async response => {
      if (response.ok) refresh.issued = await response.clone().json() as StoredOAuthTokens;
      else forget();
      return response;
    }).catch(error => {
      forget();
      throw error;
    }) };
    return refresh;
  }
}
