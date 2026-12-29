import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { chromium } from 'playwright';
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
