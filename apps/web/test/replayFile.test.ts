import { describe, expect, it } from 'vitest';
import { gzipSync, strToU8 } from 'fflate';
import { newGame, scenarioById } from '@asl/content';
import type { Action } from '@asl/engine';
import { buildReplay } from '../src/match/replayTimeline';
import { parseReplayFile, recordSeed, recordToMatchDoc, type ReplayRecord } from '../src/match/replayFile';

const sc = scenarioById('sk-s7')!;

/** A line as the bot runner writes it: the fields the parser reads plus ones it must ignore. */
function line(over: Record<string, unknown> = {}): string {
  return JSON.stringify({
    v: 1,
    scenarioId: 'sk-s7',
    seed: 'abc',
    mirror: false,
    los: 'grid',
    rulesVersion: 'r1',
    bots: { a: { name: 'Random', id: 'random', version: '1' }, b: { name: 'Passive' } },
    actions: [{ type: 'endPhase' }],
    result: { winner: 'a', reason: 'objective' },
    extra: { ignored: true },
    ...over,
  });
}

const enc = (s: string) => strToU8(s);

describe('parseReplayFile', () => {
  it('reads two JSONL records and ignores the fields it does not need', () => {
    const out = parseReplayFile(enc(`${line()}\n${line({ seed: 'def', mirror: true })}\n`));
    expect(out.errors).toEqual([]);
    expect(out.records).toHaveLength(2);
    expect(out.records[0]).toEqual({
      scenarioId: 'sk-s7',
      seed: 'abc',
      mirror: false,
      los: 'grid',
      rulesVersion: 'r1',
      botNames: { a: 'Random', b: 'Passive' },
      actions: [{ type: 'endPhase' }],
      result: { winner: 'a', reason: 'objective' },
    });
    expect(out.records[1]!.mirror).toBe(true);
  });

  it('reads the same file gzipped, recognised by its header', () => {
    const text = `${line()}\n${line({ seed: 'def' })}\n`;
    const plain = parseReplayFile(enc(text));
    const zipped = parseReplayFile(gzipSync(enc(text)));
    expect(zipped.errors).toEqual([]);
    expect(zipped.records).toEqual(plain.records);
  });

  it('reports a record with another version and keeps the rest', () => {
    const out = parseReplayFile(enc(`${line()}\n{"v":2}\n${line({ seed: 'z' })}\n`));
    expect(out.records.map((r) => r.seed)).toEqual(['abc', 'z']);
    expect(out.errors).toHaveLength(1);
    expect(out.errors[0]).toContain('line 2');
  });

  it('reports a record missing a required field', () => {
    const out = parseReplayFile(enc(`${line({ actions: undefined })}\n${line({ seed: 3 })}\n${line()}\n`));
    expect(out.records).toHaveLength(1);
    expect(out.errors).toHaveLength(2);
  });

  it('reports a truncated last line and keeps the records before it', () => {
    const cut = line({ seed: 'cut' }).slice(0, 40);
    const out = parseReplayFile(enc(`${line()}\n${cut}`));
    expect(out.records).toHaveLength(1);
    expect(out.errors).toHaveLength(1);
    expect(out.errors[0]).toContain('line 2');
  });

  it('reports an empty file', () => {
    for (const bytes of [new Uint8Array(0), enc('\n \n')]) {
      const out = parseReplayFile(bytes);
      expect(out.records).toEqual([]);
      expect(out.errors).toEqual(['empty file']);
    }
  });

  it('reports a truncated single-member gzip without throwing', () => {
    const zipped = gzipSync(enc(`${line()}\n${line({ seed: 'def' })}\n`));
    for (const cut of [12, 5, 1]) {
      const out = parseReplayFile(zipped.slice(0, zipped.length - cut));
      expect(out.errors.length).toBeGreaterThan(0);
      expect(out.errors[0]).toMatch(/gzip/);
    }
  });

  describe('gzip with one member per record', () => {
    const members = (...seeds: string[]) => seeds.map((seed) => gzipSync(enc(line({ seed }) + '\n')));
    const concat = (parts: Uint8Array[]) => {
      const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
      let at = 0;
      for (const p of parts) {
        out.set(p, at);
        at += p.length;
      }
      return out;
    };

    it('reads every member, not only the first', () => {
      for (const seeds of [['a', 'b'], ['a', 'b', 'c']]) {
        const out = parseReplayFile(concat(members(...seeds)));
        expect(out.errors).toEqual([]);
        expect(out.records.map((r) => r.seed)).toEqual(seeds);
      }
    });

    it('still reads a single member and plain JSONL', () => {
      expect(parseReplayFile(concat(members('a'))).records.map((r) => r.seed)).toEqual(['a']);
      expect(parseReplayFile(enc(line({ seed: 'p' }) + '\n')).records.map((r) => r.seed)).toEqual(['p']);
    });

    it('keeps the earlier records and reports an error when the last member is cut off, wherever the cut falls', () => {
      const [a, b, c] = members('a', 'b', 'c') as [Uint8Array, Uint8Array, Uint8Array];
      // Inside the header, the compressed data, and the trailer of the last member.
      for (const keep of [1, 5, 10, 14, c.length - 20, c.length - 8, c.length - 4, c.length - 1]) {
        const out = parseReplayFile(concat([a, b, c.slice(0, keep)]));
        expect(out.records.map((r) => r.seed).slice(0, 2), `keep ${keep}`).toEqual(['a', 'b']);
        // A cut inside the trailer leaves the last record's data whole, so it may be kept; the error still shows.
        expect(out.records.length, `keep ${keep}`).toBeLessThanOrEqual(keep >= c.length - 8 ? 3 : 2);
        expect(out.errors, `keep ${keep}`).toHaveLength(1);
        expect(out.errors[0]).toMatch(/gzip/);
      }
    });

    it('treats a file that stops between members as complete', () => {
      const [a, b] = members('a', 'b') as [Uint8Array, Uint8Array];
      const out = parseReplayFile(concat([a, b]));
      expect(out.errors).toEqual([]);
    });
  });

  it('refuses a game that was capped or has no result', () => {
    const out = parseReplayFile(enc(`${line({ result: null })}\n${line({ capped: true })}\n${line()}\n`));
    expect(out.records).toHaveLength(1);
    expect(out.errors).toHaveLength(2);
  });

  it('reports a bad line but still reads the lines after it', () => {
    const out = parseReplayFile(enc(`not json\n${line()}\n`));
    expect(out.records).toHaveLength(1);
    expect(out.errors).toHaveLength(1);
  });
});

describe('recordToMatchDoc', () => {
  const rec: ReplayRecord = {
    scenarioId: 'sk-s7',
    seed: 'abc',
    mirror: false,
    los: 'grid',
    rulesVersion: 'r1',
    botNames: { a: 'Random', b: 'Passive' },
    actions: [],
    result: { winner: 'a', reason: 'objective' },
  };

  it('gives a mirrored game the mirror seed suffix', () => {
    expect(recordSeed(rec)).toBe('abc');
    expect(recordSeed({ ...rec, mirror: true })).toBe('abc!mirror');
    expect(recordToMatchDoc({ ...rec, mirror: true }).seed).toBe('abc!mirror');
  });

  it('fills what the replay board reads', () => {
    const doc = recordToMatchDoc(rec);
    expect(doc.mode).toBe('computer');
    expect(doc.status).toBe('complete');
    expect(doc.scenarioId).toBe('sk-s7');
    expect(doc.scenarioTitle).toBe(sc.title);
    expect(doc.result).toMatchObject({ winner: 'a', reason: 'objective' });
    expect(doc.seats.a?.displayName).toBe('Random');
    expect(doc.seats.b?.displayName).toBe('Passive');
    expect(doc.actionCount).toBe(0);
  });

  it('keeps a drawn game as a result with no winner', () => {
    expect(recordToMatchDoc({ ...rec, result: { winner: null, reason: 'turn limit' } }).result).toMatchObject({ winner: null, reason: 'turn limit' });
  });
});

describe('a recorded game replays through the engine', () => {
  it.each([false, true])('reconstructs 40 actions from the seed (mirror: %s)', (mirror) => {
    const seed = 'replay-file-test';
    const gameSeed = mirror ? seed + '!mirror' : seed;
    const { engine, state: s0 } = newGame(sc, gameSeed);
    let state = s0;
    const actions: Action[] = [];
    let n = 0;
    while (actions.length < 40 && !state.result) {
      const owner = engine.currentDecision(state)!.owner;
      const legal = engine.legalActions(state, owner);
      const a = legal[(n++ * 7) % legal.length]!;
      actions.push(a);
      state = engine.submit(state, a).state;
    }
    const rec: ReplayRecord = { scenarioId: sc.id, seed, mirror, los: 'pixel', rulesVersion: 'x', botNames: {}, actions, result: { winner: null, reason: 'test' } };
    const parsed = parseReplayFile(enc(JSON.stringify({ v: 1, ...rec, bots: {} }) + '\n')).records[0]!;
    const replay = buildReplay(sc, recordSeed(parsed), parsed.actions);
    expect(replay.error).toBeNull();
    expect(replay.frames).toHaveLength(actions.length + 1);
    expect(actions.length).toBe(40);
  });
});
