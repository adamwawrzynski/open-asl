import { afterEach, describe, expect, it } from 'vitest';
import { DEFAULT_REMOTE_TIMEOUT_MS } from '../src';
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

const manifestWith = (bots: unknown[]) => ({ v: 1, bots });
const entry = (endpoint: string, id = 'x') => ({ id, name: 'X', version: '1', endpoint });

describe('loadManifest: time limit', () => {
  it('gives up on a bot list that never answers, naming the address', async () => {
    const hang: typeof fetch = (_url, init) =>
      new Promise((_resolve, reject) => {
        init?.signal?.addEventListener('abort', () => reject(new Error('aborted')));
      });
    const t0 = Date.now();
    await expect(loadManifest('https://m.example/m.json', hang, { timeoutMs: 40 })).rejects.toThrow(/m\.example.*timed out/);
    expect(Date.now() - t0).toBeLessThan(2000);
  });

  it('passes a signal (the default limit) to every fetch', async () => {
    let signal: AbortSignal | null | undefined;
    const spy: typeof fetch = async (_url, init) => {
      signal = init?.signal;
      return new Response(JSON.stringify({ v: 1, bots: [] }));
    };
    await loadManifest('https://m.example/m.json', spy);
    expect(signal).toBeInstanceOf(AbortSignal);
    expect(DEFAULT_REMOTE_TIMEOUT_MS).toBeGreaterThan(0);
  });

  it('stops when the caller aborts', async () => {
    const hang: typeof fetch = (_url, init) =>
      new Promise((_resolve, reject) => {
        init?.signal?.addEventListener('abort', () => reject(new Error('aborted')));
      });
    const controller = new AbortController();
    setTimeout(() => controller.abort(), 20);
    await expect(loadManifest('https://m.example/m.json', hang, { signal: controller.signal })).rejects.toThrow(/aborted/);
  });
});

describe('loadManifest: addresses and responses', () => {
  it('refuses a bot list address with credentials, a query or a fragment, without echoing the password', async () => {
    const never: typeof fetch = async () => {
      throw new Error('must not fetch');
    };
    for (const bad of ['https://user:hunter2@m.example/m.json', 'https://m.example/m.json?key=1', 'https://m.example/m.json#x']) {
      const err = await loadManifest(bad, never).catch((e: Error) => e);
      expect(err).toBeInstanceOf(Error);
      expect((err as Error).message).not.toContain('hunter2');
      expect((err as Error).message).toContain('m.example');
    }
  });

  it('refuses a plain-http bot list on a remote host and accepts a local one', async () => {
    await expect(loadManifest('http://m.example/m.json', json(manifestWith([])))).rejects.toThrow(/http/);
    await expect(loadManifest('http://localhost:8787/m.json', json(manifestWith([])))).resolves.toHaveLength(0);
  });

  it('does not follow redirects', async () => {
    let redirect: RequestRedirect | undefined;
    const spy: typeof fetch = async (_url, init) => {
      redirect = init?.redirect;
      return new Response(JSON.stringify(manifestWith([])));
    };
    await loadManifest('https://m.example/m.json', spy);
    expect(redirect).toBe('error');
  });

  it('rejects a bot list larger than 1 MB, by its length header or by its body', async () => {
    const big = JSON.stringify(manifestWith([{ ...entry('e'), description: 'x'.repeat(1_100_000) }]));
    await expect(loadManifest('https://m.example/m.json', async () => new Response(big))).rejects.toThrow(/m\.example.*too large/);
    const lying: typeof fetch = async () => new Response('{}', { headers: { 'content-length': '5000000' } });
    await expect(loadManifest('https://m.example/m.json', lying)).rejects.toThrow(/too large/);
  });

  it('skips entries with credentials, a query or a fragment in the endpoint', async () => {
    const entries = await loadManifest(
      'https://m.example/m.json',
      json(manifestWith([entry('https://u:pw@b.example/x', 'a'), entry('https://b.example/x?k=1', 'b'), entry('https://b.example/x#f', 'c'), entry('https://b.example/ok', 'd')])),
    );
    expect(entries.map((e) => e.id)).toEqual(['d']);
    expect(entries.warnings).toHaveLength(3);
    for (const w of entries.warnings) expect(w).not.toContain('pw');
  });

  it('accepts http://localhost entries only from a bot list that is itself local', async () => {
    const list = manifestWith([entry('http://localhost:9000/a', 'a'), entry('http://127.0.0.1:9000/b', 'b'), entry('https://b.example/c', 'c')]);
    const remote = await loadManifest('https://m.example/m.json', json(list));
    expect(remote.map((e) => e.id)).toEqual(['c']);
    expect(remote.warnings).toHaveLength(2);
    expect(remote.warnings[0]).toMatch(/local/);
    const local = await loadManifest('http://localhost:8787/m.json', json(list));
    expect(local.map((e) => e.id)).toEqual(['a', 'b', 'c']);
    // A relative endpoint of a local list is local too.
    const rel = await loadManifest('http://127.0.0.1:8787/m.json', json(manifestWith([entry('bots/a', 'a')])));
    expect(rel.map((e) => e.endpoint)).toEqual(['http://127.0.0.1:8787/bots/a']);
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
