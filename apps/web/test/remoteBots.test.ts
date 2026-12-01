// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { unregisterBot } from '@asl/bots';
import { BOT_ENDPOINTS_KEY, findRemoteBot, forgetRemoteBots } from '../src/ai/remoteBots';

const DEAD_LIST = 'https://dead.example/bots.json';
const GOOD_LIST = 'https://good.example/bots.json';

const json = (body: unknown) => new Response(JSON.stringify(body), { status: 200 });

/** A network where dead.example never answers (and ignores the abort signal) and good.example lists one bot. */
function stubNetwork() {
  const urls: string[] = [];
  vi.stubGlobal(
    'fetch',
    vi.fn((input: string | URL | Request) => {
      const url = String(input);
      urls.push(url);
      if (url.startsWith('https://dead.example')) return new Promise<Response>(() => {});
      if (url === GOOD_LIST) return Promise.resolve(json({ v: 1, bots: [{ id: 'wanted', name: 'Wanted', version: '3', endpoint: 'https://good.example/wanted' }] }));
      if (url === 'https://good.example/wanted/describe') return Promise.resolve(json({ v: 1, id: 'wanted', name: 'Wanted', version: '3', params: {}, paramsHash: 'h' }));
      return Promise.resolve(new Response('{}', { status: 404 }));
    }),
  );
  return urls;
}

beforeEach(() => {
  forgetRemoteBots();
  localStorage.setItem(BOT_ENDPOINTS_KEY, JSON.stringify({ endpoints: [], manifests: [DEAD_LIST, GOOD_LIST] }));
});
afterEach(() => {
  unregisterBot('remote:wanted');
  vi.unstubAllGlobals();
  localStorage.clear();
  forgetRemoteBots();
});

describe('findRemoteBot', () => {
  it('returns the wanted bot as soon as it is registered, without waiting for a dead bot list', async () => {
    const urls = stubNetwork();
    const outcome = await Promise.race([
      findRemoteBot('remote:wanted').then((b) => b?.id ?? null),
      new Promise<string>((resolve) => setTimeout(() => resolve('still waiting'), 3000)),
    ]);
    expect(outcome).toBe('remote:wanted');
    // The dead list was asked (and is still pending), the good one answered.
    expect(urls).toContain(DEAD_LIST);
  });

  it('gives up on a bot that is not there once every saved address has answered or timed out', async () => {
    vi.stubGlobal('fetch', vi.fn(() => Promise.resolve(new Response('{}', { status: 404 }))));
    await expect(findRemoteBot('remote:nobody')).resolves.toBeNull();
  });

  it('hands every list request an abort signal, so a dead list ends by itself', async () => {
    const signals: (AbortSignal | null | undefined)[] = [];
    vi.stubGlobal(
      'fetch',
      vi.fn((_input: unknown, init?: RequestInit) => {
        signals.push(init?.signal);
        return new Promise<Response>(() => {});
      }),
    );
    void findRemoteBot('remote:nobody');
    await vi.waitFor(() => expect(signals.length).toBe(2));
    for (const s of signals) expect(s).toBeInstanceOf(AbortSignal);
  });
});
