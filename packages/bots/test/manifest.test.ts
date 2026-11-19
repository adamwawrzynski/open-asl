import { afterEach, describe, expect, it } from 'vitest';
import { findBot, loadManifest, registerManifestBots, unregisterBot, BOTS } from '../src';
import { fakeBot, type FakeBot } from './fakeServer';

const json = (body: unknown): typeof fetch => async () => new Response(JSON.stringify(body), { status: 200 });

describe('loadManifest', () => {
  it('resolves a relative endpoint against the manifest address', async () => {
    const entries = await loadManifest(
      'https://models.example/rl/manifest.json',
      json({ v: 1, bots: [{ id: 'h1', name: 'H1', version: '1', endpoint: 'bots/h1' }, { id: 'abs', name: 'A', version: '1', endpoint: 'https://other.example/a' }] }),
    );
    expect(entries.map((e) => e.endpoint)).toEqual(['https://models.example/rl/bots/h1', 'https://other.example/a']);
    expect(entries.warnings).toEqual([]);
  });

  it('rejects an unsupported manifest version', async () => {
    await expect(loadManifest('https://m.example/m.json', json({ v: 2, bots: [] }))).rejects.toThrow(/version/);
  });

  it('skips an entry with a bad id and reports a warning', async () => {
    const entries = await loadManifest(
      'https://m.example/m.json',
      json({ v: 1, bots: [{ id: 'Bad ID!', name: 'x', version: '1', endpoint: 'e' }, { id: 'good', name: 'Good', version: '1', endpoint: 'e' }] }),
    );
    expect(entries.map((e) => e.id)).toEqual(['good']);
    expect(entries.warnings).toHaveLength(1);
    expect(entries.warnings[0]).toContain('Bad ID!');
  });

  it('skips an entry whose endpoint is plain http on a remote host', async () => {
    const entries = await loadManifest('https://m.example/m.json', json({ v: 1, bots: [{ id: 'x', name: 'x', version: '1', endpoint: 'http://evil.example/x' }] }));
    expect([...entries]).toEqual([]);
    expect(entries.warnings).toHaveLength(1);
  });

  it('fails with the address when the manifest cannot be fetched', async () => {
    const fail: typeof fetch = async () => new Response('no', { status: 404 });
    await expect(loadManifest('https://m.example/m.json', fail)).rejects.toThrow(/m\.example.*404/);
  });
});

describe('registerManifestBots', () => {
  let srv: FakeBot | null = null;
  afterEach(async () => {
    unregisterBot('remote:h1');
    unregisterBot('remote:down');
    await srv?.close();
    srv = null;
  });

  it('registers remote:<id> so findBot finds it, with level and rating in the name', async () => {
    srv = await fakeBot('whatever');
    const bots = await registerManifestBots([{ id: 'h1', name: 'Heuristic R1', version: '1', level: 'hard', endpoint: srv.base, rating: { global: 1480 } }]);
    expect(bots.map((b) => b.id)).toEqual(['remote:h1']);
    expect(findBot('remote:h1')).toBe(bots[0]);
    expect(findBot('remote:h1')!.name).toBe('Heuristic R1 (hard, ~1480)');
  });

  it('skips an unreachable entry with a warning and registers the rest', async () => {
    srv = await fakeBot('ok');
    const dead = await fakeBot('dead');
    const deadBase = dead.base;
    await dead.close();
    const bots = await registerManifestBots([
      { id: 'down', name: 'Down', version: '1', endpoint: deadBase },
      { id: 'h1', name: 'H1', version: '1', endpoint: srv.base },
    ]);
    expect(bots.map((b) => b.id)).toEqual(['remote:h1']);
    expect(bots.warnings).toHaveLength(1);
    expect(findBot('remote:down')).toBeUndefined();
  });
});

describe('findBot', () => {
  it('knows only own keys of the registry', () => {
    expect(findBot('random')).toBe(BOTS['random']);
    expect(findBot('toString')).toBeUndefined();
    expect(findBot('__proto__')).toBeUndefined();
  });
});
