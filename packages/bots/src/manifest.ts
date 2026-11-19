import type { BotRuntime } from './types';
import { registerBot } from './registry';
import { DEFAULT_REMOTE_TIMEOUT_MS, checkEndpointUrl, isLocalUrl, remoteBot, type RemoteOptions } from './remote';
import { BodyTooLargeError, REMOTE_PREFIX, displayAddress, isRecord, readTextLimited } from './util';

export type BotLevel = 'easy' | 'medium' | 'hard';

/** One bot a manifest lists (see README: "Manifest"). */
export interface ManifestEntry {
  id: string;
  name: string;
  version: string;
  description?: string;
  level?: BotLevel;
  endpoint: string;
  params?: Record<string, unknown>;
  paramsHash?: string;
  rating?: { global?: number; perScenario?: Record<string, number> };
  supports?: { scenarios?: string[] };
}

export interface BotManifest {
  v: 1;
  bots: ManifestEntry[];
}

/** What a list of entries or bots carries besides its items: what was skipped, and why. */
export interface WithWarnings {
  warnings: string[];
}

const ID_PATTERN = /^[a-z0-9._-]{1,40}$/;
const LEVELS: readonly string[] = ['easy', 'medium', 'hard'];

/** The most a bot list may weigh. */
export const MAX_MANIFEST_BYTES = 1024 * 1024;

/** `url` as an absolute address: a relative one is taken against the page the code runs in, when there is one. */
function absolute(url: string): URL {
  const base = (globalThis as { location?: { href: string } }).location?.href;
  return new URL(url, base);
}

function parseEntry(raw: unknown, manifestUrl: URL): ManifestEntry | string {
  if (!isRecord(raw)) return 'not an object';
  const { id, name, version, endpoint, level, description, params, paramsHash, rating, supports } = raw;
  if (typeof id !== 'string' || !ID_PATTERN.test(id)) return `bad id ${JSON.stringify(id)} (use ${ID_PATTERN.source})`;
  if (typeof name !== 'string' || !name) return `"${id}": missing name`;
  if (typeof version !== 'string') return `"${id}": missing version`;
  if (typeof endpoint !== 'string' || !endpoint) return `"${id}": missing endpoint`;
  let resolved: string;
  try {
    resolved = new URL(endpoint, manifestUrl).href;
  } catch {
    return `"${id}": endpoint is not a valid address`;
  }
  const refused = checkEndpointUrl(resolved);
  if (refused) return `"${id}": ${refused}`;
  // A bot list on the internet must not point the player's browser at services on their own machine.
  if (isLocalUrl(new URL(resolved)) && !isLocalUrl(manifestUrl)) return `"${id}": a bot list that is not on this machine may not list a local address (${displayAddress(resolved)})`;
  const scenarios = isRecord(supports) && Array.isArray(supports['scenarios']) ? supports['scenarios'].filter((s): s is string => typeof s === 'string') : undefined;
  const ratings = isRecord(rating)
    ? {
        ...(typeof rating['global'] === 'number' ? { global: rating['global'] } : {}),
        ...(isRecord(rating['perScenario']) ? { perScenario: Object.fromEntries(Object.entries(rating['perScenario']).filter((e): e is [string, number] => typeof e[1] === 'number')) } : {}),
      }
    : undefined;
  return {
    id,
    name,
    version,
    endpoint: resolved,
    ...(typeof description === 'string' ? { description } : {}),
    ...(typeof level === 'string' && LEVELS.includes(level) ? { level: level as BotLevel } : {}),
    ...(isRecord(params) ? { params } : {}),
    ...(typeof paramsHash === 'string' ? { paramsHash } : {}),
    ...(ratings ? { rating: ratings } : {}),
    ...(scenarios ? { supports: { scenarios } } : {}),
  };
}

/**
 * Fetches a manifest and returns its valid entries (relative `endpoint`s are resolved against the manifest's
 * address). An entry that is malformed, has a bad id or an endpoint that is not allowed (including a local one from a
 * list that is not local itself) is skipped; the returned array's `warnings` say why. A manifest address that is not
 * allowed (same rules as a bot address), one that cannot be fetched in `timeoutMs` (default 30 s), is redirected, is
 * larger than 1 MB or has another `v` rejects. `signal` aborts the request early.
 */
export async function loadManifest(
  url: string,
  fetchImpl: typeof fetch = fetch,
  opts: { timeoutMs?: number; signal?: AbortSignal } = {},
): Promise<ManifestEntry[] & WithWarnings> {
  let manifestUrl: URL;
  try {
    manifestUrl = absolute(url);
  } catch {
    throw new Error(`Bot list address "${displayAddress(url)}" is not a valid URL`);
  }
  const refused = checkEndpointUrl(manifestUrl.href);
  if (refused) throw new Error(`Bot list address: ${refused}`);
  const timeoutMs = opts.timeoutMs ?? DEFAULT_REMOTE_TIMEOUT_MS;
  const timeout = AbortSignal.timeout(timeoutMs);
  const signal = opts.signal ? AbortSignal.any([opts.signal, timeout]) : timeout;
  let raw: unknown;
  try {
    const res = await fetchImpl(manifestUrl.href, { signal, redirect: 'error' });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    raw = JSON.parse(await readTextLimited(res, MAX_MANIFEST_BYTES));
  } catch (e) {
    let why = e instanceof Error ? e.message : String(e);
    if (opts.signal?.aborted) why = 'aborted';
    else if (timeout.aborted) why = `timed out after ${timeoutMs} ms`;
    else if (e instanceof BodyTooLargeError) why = `the list is too large (${e.message})`;
    throw new Error(`Could not load the bot list ${manifestUrl.href}: ${why}`);
  }
  if (!isRecord(raw) || raw['v'] !== 1) throw new Error(`${manifestUrl.href}: unsupported manifest version (expected v: 1)`);
  if (!Array.isArray(raw['bots'])) throw new Error(`${manifestUrl.href}: "bots" must be a list`);
  const entries: ManifestEntry[] = [];
  const warnings: string[] = [];
  for (const item of raw['bots'] as unknown[]) {
    const parsed = parseEntry(item, manifestUrl);
    if (typeof parsed === 'string') warnings.push(`Skipped a bot in ${manifestUrl.href}: ${parsed}`);
    else entries.push(parsed);
  }
  return Object.assign(entries, { warnings });
}

/** "Heuristic R1 (hard, ~1480)": the name with the level and global rating when the manifest has them. */
export function manifestLabel(e: ManifestEntry): string {
  const bits = [e.level, e.rating?.global !== undefined ? `~${Math.round(e.rating.global)}` : undefined].filter(Boolean);
  return bits.length ? `${e.name} (${bits.join(', ')})` : e.name;
}

/**
 * Connects every entry through `remoteBot` and registers it as `remote:<id>`. An entry whose endpoint cannot be
 * reached is skipped (see `warnings` on the result): the rest still register.
 */
export async function registerManifestBots(entries: ManifestEntry[], opts: RemoteOptions = {}): Promise<BotRuntime[] & WithWarnings> {
  const settled = await Promise.allSettled(entries.map((e) => remoteBot(e.endpoint, opts)));
  const bots: BotRuntime[] = [];
  const warnings: string[] = [];
  settled.forEach((r, i) => {
    const entry = entries[i]!;
    if (r.status === 'rejected') {
      warnings.push(`Skipped ${entry.id}: ${r.reason instanceof Error ? r.reason.message : String(r.reason)}`);
      return;
    }
    const listed = entry.supports?.scenarios;
    const bot: BotRuntime = {
      ...r.value,
      id: `${REMOTE_PREFIX}${entry.id}`,
      name: manifestLabel(entry),
      // The manifest may narrow what the bot's own /describe allows.
      supports: listed ? (scenario, side) => listed.includes(scenario.id) && r.value.supports(scenario, side) : r.value.supports,
    };
    registerBot(bot);
    bots.push(bot);
  });
  return Object.assign(bots, { warnings });
}
