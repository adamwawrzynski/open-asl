import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import type { Action, GameState } from '@asl/engine';
import { randomBot } from '../src';

export interface Seen {
  path: string;
  body: Record<string, unknown>;
}

export interface FakeBot {
  base: string;
  seen: Seen[];
  /** Milliseconds every response is held back. */
  delayMs: number;
  /** The next `/choose` answers with this instead of a legal index. */
  nextChoose: { status?: number; raw?: string; index?: number } | null;
  close(): Promise<void>;
}

const read = (req: IncomingMessage): Promise<string> =>
  new Promise((resolve, reject) => {
    let data = '';
    req.on('data', (c: Buffer) => (data += c.toString('utf8')));
    req.on('end', () => resolve(data));
    req.on('error', reject);
  });

/** A remote bot speaking protocol v1 on a random local port; it picks with the built-in random bot. */
export async function fakeBot(id = 'fake', describeExtra: Record<string, unknown> = {}): Promise<FakeBot> {
  const seen: Seen[] = [];
  const handle: FakeBot = { base: '', seen, delayMs: 0, nextChoose: null, close: async () => {} };
  const send = (res: ServerResponse, status: number, body: string) => {
    res.writeHead(status, { 'content-type': 'application/json' });
    res.end(body);
  };
  const server: Server = createServer((req, res) => {
    void (async () => {
      const path = (req.url ?? '').split('?')[0] ?? '';
      const raw = await read(req);
      const body = raw ? (JSON.parse(raw) as Record<string, unknown>) : {};
      seen.push({ path, body });
      if (handle.delayMs > 0) await new Promise((r) => setTimeout(r, handle.delayMs));
      if (req.method === 'GET' && path === '/describe') {
        return send(res, 200, JSON.stringify({ v: 1, id, name: `Fake ${id}`, version: '2.1', params: { k: 1 }, paramsHash: 'abc123', ...describeExtra }));
      }
      if (path === '/start' || path === '/end') return send(res, 200, '{}');
      if (path === '/choose') {
        const next = handle.nextChoose;
        if (next) {
          handle.nextChoose = null;
          if (next.status) return send(res, next.status, 'boom');
          if (next.raw !== undefined) return send(res, 200, next.raw);
          return send(res, 200, JSON.stringify({ index: next.index }));
        }
        const legal = body['legal'] as Action[];
        const session = await randomBot.start(undefined as never);
        const picked = await session.choose({ view: body['view'] as GameState, legal, rand: Math.random, signal: new AbortController().signal });
        return send(res, 200, JSON.stringify({ index: legal.indexOf(picked) }));
      }
      send(res, 404, '{}');
    })().catch((e: unknown) => send(res, 500, String(e)));
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  handle.base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  handle.close = () => new Promise<void>((resolve) => { server.closeAllConnections(); server.close(() => resolve()); });
  return handle;
}
