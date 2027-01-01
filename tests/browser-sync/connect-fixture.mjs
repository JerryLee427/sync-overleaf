import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { compileFunction } from 'node:vm';
import { setTimeout as delay } from 'node:timers/promises';
import { browserSite } from '../../scripts/browser-site.mjs';

const require = createRequire(new URL('../../vscode/package.json', import.meta.url));
const { buildSync } = require('esbuild');
const WebSocket = require('ws');
const extensionId = 'knfgfamcennaklfimocpikmclgjhnphe';

export function memoryTrust(records = new Map()) {
  return {
    get: async (key) => records.get(key),
    store: async (key, value) => { records.set(key, value); },
    delete: async (key) => { records.delete(key); },
  };
}

// Use the production client and a real loopback socket. Supply only the
// browser boundary (Origin header and per-profile credential storage).
let client;
function nodeClient() {
  if (client) return client;
  const output = buildSync({
    entryPoints: ['src/browser/client.ts'], bundle: true, platform: 'node', format: 'cjs', write: false,
    define: { __OVERLEAF_SYNC_ORIGIN__: JSON.stringify(browserSite()) },
  }).outputFiles[0].text;
  const module = { exports: {} };
  class ExtensionSocket extends WebSocket {
    constructor(url) {
      super(url, { origin: 'chrome-extension://' + extensionId });
    }
  }
  compileFunction(output, ['require', 'module', 'exports', 'WebSocket'])(require, module, module.exports, ExtensionSocket);
  client = module.exports;
  return client;
}

export async function manualCandidates(store = memoryTrust()) {
  const { PORTS, probe } = nodeClient();
  const results = await Promise.all(PORTS.map((port) => probe(port, store)));
  const manual = [];
  for (const candidate of results) {
    if (!candidate) continue;
    if (candidate.offer.manual) manual.push(candidate);
    else candidate.close();
  }
  return manual;
}

export async function manualOfferAvailable() {
  const candidates = await manualCandidates();
  for (const candidate of candidates) candidate.close();
  return candidates.length > 0;
}

export async function waitForManualOffer(store = memoryTrust()) {
  const deadline = Date.now() + 8000;
  do {
    const candidates = await manualCandidates(store);
    if (candidates.length === 1) return candidates[0];
    for (const candidate of candidates) candidate.close();
    assert.equal(candidates.length, 0, 'the test must select a unique manual connection');
    await delay(50);
  } while (Date.now() < deadline);
  assert.fail('no manual browser connection was offered');
}

export async function openConnectionPage(browser, tabId) {
  const page = await browser.newPage();
  await page.goto('chrome-extension://' + extensionId + '/pair.html#' + tabId);
  return page;
}

export async function chooseConnection(panel, scope = 'project') {
  await panel.locator('form').waitFor({ state: 'visible' });
  await panel.locator('input[name="scope"][value="' + scope + '"]').check();
}

export async function confirmConnection(panel) {
  await panel.locator('#confirm').click();
}

export async function stopConnection(panel) {
  await panel.locator('#stop').click();
  await panel.locator('#stop').waitFor({ state: 'hidden' });
}
