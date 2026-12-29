import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { chromium } from 'playwright';
import { WebSocket } from 'ws';
import { startBrowserhand, startFixtures, type BrowserhandInstance, type FixtureServer } from '../eval/harness.js';
import { makeClient } from './client.js';

let bh: BrowserhandInstance;
let fx: FixtureServer;
let api: ReturnType<typeof makeClient>;

beforeAll(async () => {
  fx = await startFixtures();
  bh = await startBrowserhand();
  api = makeClient(bh.baseUrl);
});

afterAll(async () => {
  await bh?.close();
  await fx?.close();
});

describe('CDP proxy', () => {
  it('lets Playwright connect over CDP, open a page and take a screenshot', async () => {
    const { body } = await api.json<{ sessionId: string; connectUrl: string }>('POST', '/v1/sessions', {});
    const browser = await chromium.connectOverCDP(body.connectUrl, { timeout: 10_000 });
    try {
      const page = await browser.contexts()[0]!.newPage();
      await page.goto(fx.url('login.html'));
      expect(await page.title()).toBe('Sign in');
      const png = await page.screenshot();
      expect(png.subarray(1, 4).toString()).toBe('PNG');
    } finally {
      await browser.close();
      await api.json('DELETE', `/v1/sessions/${body.sessionId}`);
    }
  });
});

/** Open a raw CDP client; `closed` resolves with the close code and reason. */
async function connectRaw(url: string, headers: Record<string, string> = {}) {
  const ws = new WebSocket(url, { headers });
  const closed = new Promise<{ code: number; reason: string }>((resolve) => {
    ws.on('close', (code, reason) => resolve({ code, reason: reason.toString() }));
  });
  await new Promise<void>((resolve, reject) => {
    ws.once('open', () => resolve());
    ws.once('error', reject);
  });
  return { ws, closed };
}

/** Send one CDP command and resolve with the parsed reply. */
function command(ws: WebSocket, method: string): Promise<{ id: number; result?: unknown }> {
  return new Promise((resolve) => {
    ws.once('message', (data) => resolve(JSON.parse(data.toString())));
    ws.send(JSON.stringify({ id: 1, method }));
  });
}

async function createSession(instance: BrowserhandInstance) {
  const res = await makeClient(instance.baseUrl).json<{ sessionId: string; connectUrl: string }>(
    'POST',
    '/v1/sessions',
    {},
  );
  return res.body;
}

describe('CDP proxy session lifecycle', () => {
  const sessionClosed = { code: 1008, reason: 'session_closed' };

  it('closes the connection when the session is deleted', async () => {
    const { sessionId, connectUrl } = await createSession(bh);
    const { ws, closed } = await connectRaw(connectUrl);
    expect((await command(ws, 'Browser.getVersion')).result).toBeDefined();

    await api.json('DELETE', `/v1/sessions/${sessionId}`);
    expect(await closed).toEqual(sessionClosed);
  });

  it('counts client traffic as activity and closes the connection on idle sweep', async () => {
    const { sessionId, connectUrl } = await createSession(bh);
    const { ws, closed } = await connectRaw(connectUrl);
    const session = bh.pool.get(sessionId);

    await new Promise((resolve) => setTimeout(resolve, 200));
    const idleBefore = session.idleMs;
    await command(ws, 'Browser.getVersion');
    expect(session.idleMs).toBeLessThan(idleBefore);

    Object.defineProperty(session, 'idleMs', { get: () => session.idleTimeoutMs });
    await bh.pool['sweepIdle']();
    expect(await closed).toEqual(sessionClosed);
  });

  it('closes the connection when the pool stops', async () => {
    const other = await startBrowserhand();
    try {
      const { connectUrl } = await createSession(other);
      const { closed } = await connectRaw(connectUrl);
      await other.pool.stop();
      expect(await closed).toEqual(sessionClosed);
    } finally {
      await other.close();
    }
  });
});

describe('CDP proxy auth', () => {
  const apiKey = 'test-key';
  const headers = { authorization: `Bearer ${apiKey}` };
  let secured: BrowserhandInstance;
  let connectUrl: string;

  beforeAll(async () => {
    secured = await startBrowserhand({ BROWSERHAND_API_KEY: apiKey });
    const res = await fetch(`${secured.baseUrl}/v1/sessions`, {
      method: 'POST',
      headers: { ...headers, 'content-type': 'application/json' },
      body: '{}',
    });
    expect(res.status).toBe(201);
    connectUrl = ((await res.json()) as { connectUrl: string }).connectUrl;
  });

  afterAll(async () => {
    await secured?.close();
  });

  it('rejects a WebSocket without the token', async () => {
    await expect(connectRaw(connectUrl)).rejects.toThrow('401');
  });

  it('rejects a percent-encoded path without the token', async () => {
    await expect(connectRaw(connectUrl.replace('/v1/', '/%761/'))).rejects.toThrow('401');
  });

  it('lets Playwright connect with the token', async () => {
    const browser = await chromium.connectOverCDP(connectUrl, { headers, timeout: 10_000 });
    expect(browser.isConnected()).toBe(true);
    await browser.close();
  });
});
