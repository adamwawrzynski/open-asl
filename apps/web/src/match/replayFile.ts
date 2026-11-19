import { gunzipSync } from 'fflate';
import { scenarioById } from '@asl/content';
import { MIRROR } from '@asl/engine';
import type { Action, GameResult } from '@asl/engine';
import type { MatchDoc } from '@asl/platform';

/** One recorded bot game, reduced to what a replay needs. The file contract is in `packages/bots/README.md`. */
export interface ReplayRecord {
  scenarioId: string;
  /** The recorded seed, without the mirror suffix (see `recordSeed`). */
  seed: string;
  mirror: boolean;
  los: 'grid' | 'pixel';
  rulesVersion: string;
  /** Side id -> the name of the bot that played it. */
  botNames: Record<string, string>;
  actions: Action[];
  result: GameResult | null;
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
  if (raw.capped) return 'the game was capped, not played to the end';
  const { scenarioId, seed, mirror, los, rulesVersion, bots, actions, result } = raw;
  if (typeof scenarioId !== 'string' || typeof seed !== 'string') return 'missing scenarioId or seed';
  if (typeof mirror !== 'boolean') return 'missing mirror';
  if (los !== 'grid' && los !== 'pixel') return 'los must be "grid" or "pixel"';
  if (typeof rulesVersion !== 'string') return 'missing rulesVersion';
  if (!Array.isArray(actions) || !actions.every((a) => isObject(a) && typeof a.type === 'string')) return 'missing or malformed actions';
  if (result === null || result === undefined) return 'the game has no result';
  if (!isObject(result) || (result.winner !== null && typeof result.winner !== 'string') || typeof result.reason !== 'string') return 'malformed result';
  const botNames: Record<string, string> = {};
  if (isObject(bots)) for (const [side, bot] of Object.entries(bots)) if (isObject(bot) && typeof bot.name === 'string') botNames[side] = bot.name;
  return {
    scenarioId,
    seed,
    mirror,
    los,
    rulesVersion,
    botNames,
    actions: actions as Action[],
    result: { winner: result.winner as string | null, reason: result.reason },
  };
}

/**
 * Read a recorded-games file: JSON Lines, plain or gzipped (recognised by the `1f 8b` header). Never throws; a record
 * that cannot be used (other version, missing fields, capped or unfinished, cut off mid-line) is reported in `errors`
 * and the other records are still returned.
 */
export function parseReplayFile(bytes: Uint8Array): ParsedReplayFile {
  const records: ReplayRecord[] = [];
  const errors: string[] = [];
  let data = bytes;
  if (bytes.length >= 2 && bytes[0] === 0x1f && bytes[1] === 0x8b) {
    try {
      data = gunzipSync(bytes);
    } catch (e) {
      return { records, errors: [`could not read the gzip file (truncated or damaged): ${(e as Error).message}`] };
    }
  }
  const lines = new TextDecoder().decode(data).split(/\r?\n/);
  let any = false;
  lines.forEach((text, i) => {
    if (text.trim() === '') return;
    any = true;
    let raw: unknown;
    try {
      raw = JSON.parse(text);
    } catch {
      errors.push(`line ${i + 1}: not valid JSON${i === lines.length - 1 ? ' (the file looks cut off)' : ''}`);
      return;
    }
    const rec = toRecord(raw);
    if (typeof rec === 'string') errors.push(`line ${i + 1}: ${rec}`);
    else records.push(rec);
  });
  if (!any) errors.push('empty file');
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
    balance: [],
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
