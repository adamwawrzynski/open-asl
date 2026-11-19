import type { Action } from '@asl/engine';
import { BodyTooLargeError, REMOTE_PREFIX, derivedSeed, displayAddress, isRecord, readTextLimited } from './util';
import type { BotDescription, BotInit, BotRuntime, BotSession } from './types';

/** Options for talking to a remote bot (see README: "Remote bots"). */
export interface RemoteOptions {
  fetchImpl?: typeof fetch;
  /** Per-request limit; default 30 s. */
  timeoutMs?: number;
  /** Extra request headers, e.g. an API key. */
  headers?: Record<string, string>;
}

/** The answer of `GET {base}/describe` (protocol version 1). */
export interface RemoteDescribe {
  v: 1;
  id: string;
  name: string;
  version: string;
  params: Record<string, unknown>;
  paramsHash: string;
  supports?: { scenarios?: string[] };
}

export const DEFAULT_REMOTE_TIMEOUT_MS = 30_000;

/** The most a bot's answer may weigh (`/describe`, `/start`, `/choose`, `/end`). */
export const MAX_REMOTE_BODY_BYTES = 256 * 1024;

const LOCAL_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]']);

/** Whether `url` points at this machine (what an `http:` address may do, and what a remote bot list may not list). */
export function isLocalUrl(url: URL): boolean {
  return LOCAL_HOSTS.has(url.hostname);
}

/**
 * Null when `url` is an endpoint a bot may be reached at, else why not. `http:` is for localhost only; credentials,
 * a query string and a fragment are refused (a key belongs in the `headers` option). The reason names the address
 * without any password.
 */
export function checkEndpointUrl(url: string): string | null {
  const shown = displayAddress(url);
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return `"${shown}" is not a valid URL`;
  }
  const bare = `${parsed.protocol}//${parsed.host}${parsed.pathname}`;
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') return `"${shown}" must be an https: address (http: only for localhost)`;
  if (parsed.protocol === 'http:' && !isLocalUrl(parsed)) {
    return `"${shown}" uses plain http: browsers block it as mixed content, so only https: addresses (or http://localhost) work`;
  }
  if (parsed.username || parsed.password) return `"${bare}" must not contain a user name or password`;
  if (parsed.search || parsed.hash) return `"${bare}" must not have a query string or a fragment`;
  return null;
}

const trimSlash = (s: string): string => s.replace(/\/+$/, '');

/** One HTTP exchange with a bot; every failure is an `Error` naming the address. */
async function call(base: string, path: string, init: { method: 'GET' | 'POST'; body?: unknown }, opts: RemoteOptions, signal?: AbortSignal): Promise<unknown> {
  const url = `${trimSlash(base)}${path}`;
  const timeoutMs = opts.timeoutMs ?? DEFAULT_REMOTE_TIMEOUT_MS;
  const timeout = AbortSignal.timeout(timeoutMs);
  const combined = signal ? AbortSignal.any([signal, timeout]) : timeout;
  const doFetch = opts.fetchImpl ?? fetch;
  let res: Response;
  try {
    res = await doFetch(url, {
      method: init.method,
      headers: { ...(init.body !== undefined ? { 'content-type': 'application/json' } : {}), ...opts.headers },
      body: init.body !== undefined ? JSON.stringify(init.body) : undefined,
      signal: combined,
      redirect: 'error',
    });
  } catch (e) {
    if (signal?.aborted) throw new Error(`Request to ${url} was aborted`);
    if (timeout.aborted) throw new Error(`Request to ${url} timed out after ${timeoutMs} ms`);
    throw new Error(`Could not reach ${url}: ${e instanceof Error ? e.message : String(e)}`);
  }
  if (!res.ok) throw new Error(`${url} answered HTTP ${res.status}`);
  let text: string;
  try {
    text = await readTextLimited(res, MAX_REMOTE_BODY_BYTES);
  } catch (e) {
    if (signal?.aborted) throw new Error(`Request to ${url} was aborted`);
    if (timeout.aborted) throw new Error(`Request to ${url} timed out after ${timeoutMs} ms`);
    if (e instanceof BodyTooLargeError) throw new Error(`${url} answered a body that is too large (${e.message})`);
    throw new Error(`${url} did not answer with JSON`);
  }
  try {
    return JSON.parse(text);
  } catch {
    throw new Error(`${url} did not answer with JSON`);
  }
}

function parseDescribe(base: string, raw: unknown): RemoteDescribe {
  const where = `${trimSlash(base)}/describe`;
  if (!isRecord(raw) || raw['v'] !== 1) throw new Error(`${where}: unsupported protocol version (expected v: 1)`);
  const { id, name, version, params, paramsHash, supports } = raw;
  if (typeof id !== 'string' || !id || typeof name !== 'string' || !name || typeof version !== 'string') {
    throw new Error(`${where}: "id", "name" and "version" must be strings`);
  }
  const scenarios = isRecord(supports) && Array.isArray(supports['scenarios']) ? supports['scenarios'].filter((s): s is string => typeof s === 'string') : undefined;
  return {
    v: 1,
    id,
    name,
    version,
    params: isRecord(params) ? params : {},
    paramsHash: typeof paramsHash === 'string' ? paramsHash : '',
    ...(scenarios ? { supports: { scenarios } } : {}),
  };
}

/**
 * A bot served over HTTP+JSON (protocol v1, see README). Calls `GET {base}/describe` once; each game and side then
 * gets its own session (`/start`, `/choose` per decision, `/end`). The bot only ever receives the redacted view that
 * `decide` builds. A network failure, a non-2xx answer, a non-JSON body, a timeout or an index outside `legal`
 * rejects with an `Error` that names the address: callers show it and pause, they do not substitute another bot.
 */
export async function remoteBot(base: string, opts: RemoteOptions = {}): Promise<BotRuntime> {
  const refused = checkEndpointUrl(base);
  if (refused) throw new Error(refused);
  const info = parseDescribe(base, await call(base, '/describe', { method: 'GET' }, opts));
  const description: BotDescription = { params: info.params, paramsHash: info.paramsHash };
  const scenarios = info.supports?.scenarios;
  return {
    id: `${REMOTE_PREFIX}${info.id}`,
    name: info.name,
    version: info.version,
    describe: () => description,
    supports: (scenario) => !scenarios || scenarios.includes(scenario.id),
    start: async (init: BotInit): Promise<BotSession> => {
      const session = crypto.randomUUID();
      // The bot never gets the game seed (the dice come from it): only a value derived per (game, side, bot).
      const seed = derivedSeed(init.seed, init.side, `${REMOTE_PREFIX}${info.id}`);
      await call(
        base,
        '/start',
        { method: 'POST', body: { session, scenarioId: init.scenario.id, side: init.side, seed, ...(init.balance ? { balance: init.balance } : {}) } },
        opts,
      );
      return {
        choose: async ({ view, legal, budgetMs, signal }): Promise<Action> => {
          const answer = await call(base, '/choose', { method: 'POST', body: { session, view, legal, seed, ...(budgetMs !== undefined ? { budgetMs } : {}) } }, opts, signal);
          const index = isRecord(answer) ? answer['index'] : undefined;
          const picked = typeof index === 'number' && Number.isInteger(index) ? legal[index] : undefined;
          if (!picked) throw new Error(`${trimSlash(base)}/choose answered index ${String(index)}, outside the ${legal.length} legal actions`);
          return picked;
        },
        dispose: () => {
          // Best effort: the game does not wait for the bot to clean up.
          void call(base, '/end', { method: 'POST', body: { session } }, opts).catch(() => {});
        },
      };
    },
  };
}
