import { Gunzip } from 'fflate';
import { scenarioById } from '@asl/content';
import { MIRROR } from '@asl/engine';
import type { Action, GameResult } from '@asl/engine';
import type { MatchDoc } from '@asl/platform';
import type { ScenarioDef } from '@asl/rules';
import { matchScenario } from './scenarios';

/** One recorded bot game, reduced to what a replay needs. The file contract is in `packages/bots/README.md`. */
export interface ReplayRecord {
  scenarioId: string;
  /** The recorded seed, without the mirror suffix (see `recordSeed`). */
  seed: string;
  mirror: boolean;
  los: 'grid' | 'pixel';
  rulesVersion: string;
  /** Balance option ids the game was played with (input to `applyBalance`); empty when the file has none. */
  balance: string[];
  /** Side id -> the name of the bot that played it. */
  botNames: Record<string, string>;
  actions: Action[];
  /** `null` for a game that was stopped at the action limit (see `capped`) or that has no result. */
  result: GameResult | null;
  /** The runner stopped the game at its action limit instead of playing it to the end. */
  capped: boolean;
}

export interface ParsedReplayFile {
  records: ReplayRecord[];
  errors: string[];
}

const isObject = (x: unknown): x is Record<string, unknown> => typeof x === 'object' && x !== null && !Array.isArray(x);

/** Why a parsed JSONL line is not a replayable record, or the record. */
function toRecord(raw: unknown): ReplayRecord | string {
  if (!isObject(raw)) return 'not a JSON object';
  if (raw.v !== 1) return `unsupported version ${JSON.stringify(raw.v)}`;
  const { scenarioId, seed, mirror, los, rulesVersion, bots, actions, result, balance } = raw;
  if (typeof scenarioId !== 'string' || typeof seed !== 'string') return 'missing scenarioId or seed';
  if (typeof mirror !== 'boolean') return 'missing mirror';
  if (los !== 'grid' && los !== 'pixel') return 'los must be "grid" or "pixel"';
  if (typeof rulesVersion !== 'string') return 'missing rulesVersion';
  if (!Array.isArray(actions) || !actions.every((a) => isObject(a) && typeof a.type === 'string')) return 'missing or malformed actions';
  if (balance !== undefined && balance !== null && !(Array.isArray(balance) && balance.every((b) => typeof b === 'string'))) return 'balance must be a list of strings';
  // A capped game or one without a result is still a recording: it replays to its last action.
  const noResult = result === null || result === undefined;
  if (!noResult && (!isObject(result) || (result.winner !== null && typeof result.winner !== 'string') || typeof result.reason !== 'string')) return 'malformed result';
  const botNames: Record<string, string> = {};
  if (isObject(bots)) for (const [side, bot] of Object.entries(bots)) if (isObject(bot) && typeof bot.name === 'string') botNames[side] = bot.name;
  return {
    scenarioId,
    seed,
    mirror,
    los,
    rulesVersion,
    balance: Array.isArray(balance) ? (balance as string[]) : [],
    botNames,
    actions: actions as Action[],
    result: noResult ? null : { winner: (result as Record<string, unknown>).winner as string | null, reason: (result as Record<string, unknown>).reason as string },
    capped: raw.capped === true,
  };
}

/**
 * Decompress a gzip file made of one or more members (concatenated gzip streams, which is how a runner appends one
 * record at a time). `gunzipSync` would silently stop after the first member, so the stream decoder is used. It keeps
 * whatever it decoded before a failure. Streaming does not notice a file cut inside the last member's header or
 * trailer, so the last member's own size field (the final four bytes) is checked against what it produced.
 */
function gunzipAll(bytes: Uint8Array): { data: Uint8Array; error: string | null } {
  const chunks: Uint8Array[] = [];
  let total = 0;
  let lastMemberAt = 0;
  const stream = new Gunzip((chunk) => {
    chunks.push(chunk);
    total += chunk.length;
  });
  // Called with the offset of each member after the first, before that member's output.
  stream.onmember = () => {
    lastMemberAt = total;
  };
  let error: string | null = null;
  try {
    stream.push(bytes, true);
  } catch (e) {
    error = `could not read the gzip file to its end (truncated or damaged): ${(e as Error).message}`;
  }
  if (!error) {
    const sizeField = bytes.length >= 4 ? new DataView(bytes.buffer, bytes.byteOffset, bytes.length).getUint32(bytes.length - 4, true) : -1;
    if (sizeField !== (total - lastMemberAt) >>> 0) error = 'could not read the gzip file to its end (truncated or damaged): the last member is incomplete';
  }
  const data = new Uint8Array(total);
  let at = 0;
  for (const c of chunks) {
    data.set(c, at);
    at += c.length;
  }
  return { data, error };
}

/**
 * Read a recorded-games file: JSON Lines, plain or gzipped (recognised by the `1f 8b` header; several concatenated
 * gzip members are read as one stream). Never throws; a record that cannot be used (other version, missing fields,
 * cut off mid-line or mid-gzip) is reported in `errors` and the other records are still returned.
 */
export function parseReplayFile(bytes: Uint8Array): ParsedReplayFile {
  const records: ReplayRecord[] = [];
  const errors: string[] = [];
  let data = bytes;
  let gzipError: string | null = null;
  if (bytes.length >= 2 && bytes[0] === 0x1f && bytes[1] === 0x8b) {
    const out = gunzipAll(bytes);
    data = out.data;
    gzipError = out.error;
    if (gzipError) errors.push(gzipError);
  }
  const lines = new TextDecoder().decode(data).split(/\r?\n/);
  let last = lines.length - 1;
  while (last >= 0 && lines[last]!.trim() === '') last--;
  let any = false;
  lines.forEach((text, i) => {
    if (text.trim() === '') return;
    any = true;
    let raw: unknown;
    try {
      raw = JSON.parse(text);
    } catch {
      // A line cut off by a damaged gzip is already explained by the gzip error.
      if (!(gzipError && i === last)) errors.push(`line ${i + 1}: not valid JSON${i === last ? ' (the file looks cut off)' : ''}`);
      return;
    }
    const rec = toRecord(raw);
    if (typeof rec === 'string') errors.push(`line ${i + 1}: ${rec}`);
    else records.push(rec);
  });
  if (!any && !gzipError) errors.push('empty file');
  return { records, errors };
}

/** The seed the engine replays this game with: a mirrored game (antithetic dice) carries the `MIRROR` suffix. */
export function recordSeed(rec: ReplayRecord): string {
  return rec.mirror ? rec.seed + MIRROR : rec.seed;
}

/** A match document for `ReplayBoard`: only the fields it reads matter, the rest are constants. */
export function recordToMatchDoc(rec: ReplayRecord): MatchDoc {
  const seats: MatchDoc['seats'] = {};
  for (const [side, name] of Object.entries(rec.botNames)) seats[side] = { uid: `bot:${side}`, displayName: name };
  return {
    mode: 'computer',
    status: 'complete',
    scenarioId: rec.scenarioId,
    scenarioTitle: scenarioById(rec.scenarioId)?.title ?? rec.scenarioId,
    balance: rec.balance,
    seed: recordSeed(rec),
    rulesetVersionHash: rec.rulesVersion,
    createdBy: '',
    playerIds: [],
    seats,
    summary: { turn: 0, phase: '', attacker: '', seq: rec.actions.length, toMove: null },
    actionCount: rec.actions.length,
    result: rec.result ? { winner: rec.result.winner, reason: rec.result.reason, winnerUid: null, loserUid: null } : null,
    createdAt: null,
    updatedAt: null,
    completedAt: null,
  };
}

/**
 * The scenario a record was played on, with its balance options applied (as the harness does on replay), or why it
 * cannot be had: the scenario is unknown to this build, or a balance option is unavailable (`applyBalance` throws for that;
 * it silently ignores ids that name no option of the scenario).
 */
export function recordScenario(rec: ReplayRecord): { scenario: ScenarioDef; problem?: undefined } | { scenario: null; problem: string } {
  if (!scenarioById(rec.scenarioId)) return { scenario: null, problem: `This game was recorded on the scenario “${rec.scenarioId}”, which this version of the app does not have, so it cannot be replayed.` };
  try {
    const scenario = matchScenario(rec.scenarioId, rec.balance);
    if (scenario) return { scenario };
  } catch (e) {
    return { scenario: null, problem: `The balance options of this game (${rec.balance.join(', ')}) cannot be applied: ${(e as Error).message}` };
  }
  return { scenario: null, problem: `Scenario “${rec.scenarioId}” is not available.` };
}

/** What to show where a winner would be, for a game that has none ("capped · no result"); null when it has a result. */
export function noResultLabel(rec: ReplayRecord): string | null {
  if (rec.result) return null;
  return rec.capped ? 'capped · no result' : 'no result';
}
