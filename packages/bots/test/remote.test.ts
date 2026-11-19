import { afterEach, describe, expect, it } from 'vitest';
import { newGame, scenarioById } from '@asl/content';
import { redactState } from '@asl/rules';
import type { SideId } from '@asl/engine';
import { REMOTE_PREFIX, checkEndpointUrl, decide, derivedSeed, isRecord, remoteBot, rngFor } from '../src';
import { fakeBot, type FakeBot } from './fakeServer';

const servers: FakeBot[] = [];
const serve = async (...args: Parameters<typeof fakeBot>) => {
  const s = await fakeBot(...args);
  servers.push(s);
  return s;
};
afterEach(async () => {
  await Promise.all(servers.splice(0).map((s) => s.close()));
});

const sc = scenarioById('sk-s7')!;

describe('remoteBot', () => {
  it('describes itself from /describe with a remote: id', async () => {
    const srv = await serve('fake', { supports: { scenarios: ['sk-s7'] } });
    const bot = await remoteBot(srv.base);
    expect(bot.id).toBe('remote:fake');
    expect(bot.name).toBe('Fake fake');
    expect(bot.version).toBe('2.1');
    expect(bot.describe()).toEqual({ params: { k: 1 }, paramsHash: 'abc123' });
    expect(bot.supports(sc, sc.sides[0]!.side)).toBe(true);
    expect(bot.supports(scenarioById('sk-s35')!, sc.sides[0]!.side)).toBe(false);
  });

  it('plays 40 legal actions of sk-s7 through decide', async () => {
    const srv = await serve();
    const bot = await remoteBot(srv.base);
    const { engine, state: s0 } = newGame(sc, 's', { los: 'grid' });
    const sides = sc.sides.map((s) => s.side);
    const sessions = new Map<SideId, Awaited<ReturnType<typeof bot.start>>>();
    const rands = new Map<SideId, () => number>();
    for (const side of sides) {
      sessions.set(side, await bot.start({ scenario: sc, side, engine, seed: 's' }));
      rands.set(side, rngFor('s', side, 'x'));
    }
    let state = s0;
    let played = 0;
    while (!state.result && played < 40) {
      const side = engine.currentDecision(state)!.owner;
      const a = await decide(engine, state, side, sessions.get(side)!, { rand: rands.get(side)! });
      expect(a).not.toBeNull();
      expect(engine.validate(state, a!)).toBeNull();
      state = engine.submit(state, a!).state;
      played++;
    }
    expect(played).toBe(40);
    const starts = srv.seen.filter((s) => s.path === '/start');
    expect(starts).toHaveLength(2);
    expect(starts[0]!.body).toMatchObject({ scenarioId: 'sk-s7', side: sides[0], seed: derivedSeed('s', sides[0]!, 'remote:fake') });
    expect(starts[0]!.body['balance']).toBeUndefined();
    expect(starts[0]!.body['session']).not.toBe(starts[1]!.body['session']);
    for (const s of sessions.values()) s.dispose();
  });

  it('sends the balance when the init has one', async () => {
    const srv = await serve();
    const bot = await remoteBot(srv.base);
    const { engine } = newGame(sc, 's', { los: 'grid' });
    await bot.start({ scenario: sc, side: sc.sides[0]!.side, engine, seed: 's', balance: ['ger'] });
    expect(srv.seen.find((s) => s.path === '/start')!.body['balance']).toEqual(['ger']);
  });

  it('sends only the redacted view, never the opponent units (lma-4)', async () => {
    const lma = scenarioById('lma-4')!;
    const { engine, state } = newGame(lma, 's', { los: 'grid' });
    const side = engine.currentDecision(state)!.owner;
    const srv = await serve();
    const session = await (await remoteBot(srv.base)).start({ scenario: lma, side, engine, seed: 's' });
    await decide(engine, state, side, session);
    const sent = srv.seen.find((s) => s.path === '/choose')!.body;
    const expected = JSON.parse(JSON.stringify(redactState(engine, state, side))) as unknown;
    expect(sent['view']).toEqual(expected);
    // The redaction really removed something, so the comparison above is not vacuous.
    expect(JSON.stringify(sent['view'])).not.toBe(JSON.stringify(state));
    expect(sent['seed']).toBe(derivedSeed('s', side, 'remote:fake'));
    session.dispose();
  });

  describe('seed', () => {
    const SECRET = 'SECRET-GAME-SEED-4711';

    it('never sends the raw game seed, in /start or /choose, only a derived one used consistently', async () => {
      const srv = await serve();
      const { engine, state } = newGame(sc, SECRET, { los: 'grid' });
      const side = engine.currentDecision(state)!.owner;
      const session = await (await remoteBot(srv.base)).start({ scenario: sc, side, engine, seed: SECRET });
      await decide(engine, state, side, session);
      await decide(engine, state, side, session);
      session.dispose();
      await expect.poll(() => srv.seen.some((s) => s.path === '/end')).toBe(true);
      expect(srv.seen.length).toBeGreaterThanOrEqual(4);
      for (const s of srv.seen) expect(JSON.stringify(s.body)).not.toContain(SECRET);
      const seeds = srv.seen.filter((s) => s.path === '/start' || s.path === '/choose').map((s) => s.body['seed']);
      expect(seeds).toHaveLength(3);
      expect(new Set(seeds).size).toBe(1);
      expect(seeds[0]).toBe(derivedSeed(SECRET, side, 'remote:fake'));
    });

    it('is deterministic for the same game/side/bot and differs by side or bot', async () => {
      const seedOf = async (id: string, side: SideId, seed: string) => {
        const srv = await serve(id);
        const { engine } = newGame(sc, seed, { los: 'grid' });
        await (await remoteBot(srv.base)).start({ scenario: sc, side, engine, seed });
        return srv.seen.find((s) => s.path === '/start')!.body['seed'];
      };
      const [a, b] = sc.sides.map((x) => x.side) as [SideId, SideId];
      const base = await seedOf('one', a, SECRET);
      expect(await seedOf('one', a, SECRET)).toBe(base);
      expect(await seedOf('one', b, SECRET)).not.toBe(base);
      expect(await seedOf('two', a, SECRET)).not.toBe(base);
      expect(await seedOf('one', a, 'other-seed')).not.toBe(base);
    });
  });

  async function oneChoice(srv: FakeBot, opts?: Parameters<typeof remoteBot>[1], signal = new AbortController().signal) {
    const { engine, state } = newGame(sc, 's', { los: 'grid' });
    const side = engine.currentDecision(state)!.owner;
    const session = await (await remoteBot(srv.base, opts)).start({ scenario: sc, side, engine, seed: 's' });
    return session.choose({ view: redactState(engine, state, side), legal: engine.legalActions(state, side), rand: Math.random, signal });
  }

  it('rejects an index outside the legal list, naming the address', async () => {
    const srv = await serve();
    srv.nextChoose = { index: 9999 };
    await expect(oneChoice(srv)).rejects.toThrow(srv.base);
    srv.nextChoose = { index: -1 };
    await expect(oneChoice(srv)).rejects.toThrow(/index/);
  });

  it('rejects a non-JSON answer and a 500, naming the address', async () => {
    const srv = await serve();
    srv.nextChoose = { raw: 'not json' };
    await expect(oneChoice(srv)).rejects.toThrow(srv.base);
    srv.nextChoose = { status: 500 };
    await expect(oneChoice(srv)).rejects.toThrow(new RegExp(`${srv.base}.*500`));
  });

  it('rejects when the port is closed', async () => {
    const srv = await fakeBot();
    const base = srv.base;
    await srv.close();
    await expect(remoteBot(base)).rejects.toThrow(base);
  });

  it('rejects a server that answers too slowly', async () => {
    const srv = await serve();
    const bot = await remoteBot(srv.base, { timeoutMs: 50 });
    srv.delayMs = 300;
    const { engine } = newGame(sc, 's', { los: 'grid' });
    await expect(bot.start({ scenario: sc, side: sc.sides[0]!.side, engine, seed: 's' })).rejects.toThrow(/timed out/);
  });

  it('aborts the request when the signal aborts', async () => {
    const srv = await serve();
    const { engine, state } = newGame(sc, 's', { los: 'grid' });
    const side = engine.currentDecision(state)!.owner;
    const session = await (await remoteBot(srv.base)).start({ scenario: sc, side, engine, seed: 's' });
    srv.delayMs = 2000;
    const controller = new AbortController();
    const pending = session.choose({ view: redactState(engine, state, side), legal: engine.legalActions(state, side), rand: Math.random, signal: controller.signal });
    setTimeout(() => controller.abort(), 30);
    const t0 = Date.now();
    await expect(pending).rejects.toThrow(/abort/i);
    expect(Date.now() - t0).toBeLessThan(1000);
  });

  it('sends /end on dispose without waiting', async () => {
    const srv = await serve();
    const bot = await remoteBot(srv.base);
    const { engine } = newGame(sc, 's', { los: 'grid' });
    const session = await bot.start({ scenario: sc, side: sc.sides[0]!.side, engine, seed: 's' });
    const sessionId = srv.seen.find((s) => s.path === '/start')!.body['session'];
    expect(session.dispose()).toBeUndefined();
    await expect.poll(() => srv.seen.find((s) => s.path === '/end')?.body).toEqual({ session: sessionId });
  });

  it('passes extra headers on every request', async () => {
    const calls: Headers[] = [];
    const fetchImpl: typeof fetch = async (input, init) => {
      calls.push(new Headers(init?.headers));
      return new Response(JSON.stringify({ v: 1, id: 'h', name: 'H', version: '1', params: {}, paramsHash: 'x' }), { status: 200 });
    };
    await remoteBot('https://bot.example/api', { fetchImpl, headers: { authorization: 'Bearer t' } });
    expect(calls[0]!.get('authorization')).toBe('Bearer t');
  });

  it('refuses plain http except for localhost', async () => {
    await expect(remoteBot('http://example.com/bot')).rejects.toThrow(/http/);
    expect(checkEndpointUrl('http://example.com')).toMatch(/mixed content/i);
    expect(checkEndpointUrl('http://localhost:8787')).toBeNull();
    expect(checkEndpointUrl('http://127.0.0.1:1')).toBeNull();
    expect(checkEndpointUrl('https://bot.example')).toBeNull();
    expect(checkEndpointUrl('ftp://x')).not.toBeNull();
    expect(checkEndpointUrl('nonsense')).not.toBeNull();
  });

  it('refuses credentials, a query string and a fragment in an address, without echoing the password', async () => {
    for (const bad of ['https://user:hunter2@bot.example/api', 'https://bot.example/api?key=abc', 'https://bot.example/api#frag', 'http://localhost:1/x?y=1']) {
      const refused = checkEndpointUrl(bad);
      expect(refused, bad).not.toBeNull();
      expect(refused).not.toContain('hunter2');
      expect(refused).toContain(bad.includes('hunter2') ? 'bot.example' : bad.replace(/[?#].*$/, ''));
      await expect(remoteBot(bad)).rejects.toThrow(/./);
    }
    expect(checkEndpointUrl('https://bot.example/api/v1/')).toBeNull();
  });

  it('never follows a redirect', async () => {
    const seen: (RequestRedirect | undefined)[] = [];
    const fetchImpl: typeof fetch = async (_input, init) => {
      seen.push(init?.redirect);
      return new Response(JSON.stringify({ v: 1, id: 'h', name: 'H', version: '1', params: {}, paramsHash: 'x' }));
    };
    await remoteBot('https://bot.example/api', { fetchImpl });
    expect(seen).toEqual(['error']);
  });

  it('rejects an answer larger than 256 KB, by its length header or by its body, naming the address', async () => {
    const huge = JSON.stringify({ v: 1, id: 'h', name: 'H', version: '1', params: { pad: 'x'.repeat(300_000) }, paramsHash: 'x' });
    await expect(remoteBot('https://bot.example/api', { fetchImpl: async () => new Response(huge) })).rejects.toThrow(/bot\.example.*too large/);
    const lying: typeof fetch = async () => new Response('{}', { headers: { 'content-length': '999999' } });
    await expect(remoteBot('https://bot.example/api', { fetchImpl: lying })).rejects.toThrow(/too large/);
  });

  it('exports the remote: prefix and a record check', () => {
    expect(REMOTE_PREFIX).toBe('remote:');
    expect(isRecord({})).toBe(true);
    expect(isRecord([])).toBe(false);
    expect(isRecord(null)).toBe(false);
  });
});
