import { test, expect, vi, afterEach } from 'vitest';
import { allowedSite, CLOUD, EXTENSION_ID, MAX_FRAME, project, SITE, validPage, type Page } from '../../../src/browser/protocol';
import { commitment, credential, exchangeKey, secureChannel } from '../../../src/browser/channel';
import { download } from '../../../src/browser/download';
const projectId = 'b'.repeat(24),
  documentId = 'd'.repeat(24);
const url = SITE + '/project/' + projectId;
const page: Page = {
  projectId,
  documentId,
  path: 'main.tex',
  text: '你好\n',
  blocked: '',
  editorEpoch: crypto.randomUUID(),
  generation: 0,
};
afterEach(() => vi.unstubAllGlobals());
test('pin origin, project and document without confusing site URLs', () => {
  expect(project(url + '?show=editor')).toBe(projectId);
  for (const bad of [
    url.replace('https', 'http'),
    url.replace(new URL(SITE).hostname, new URL(SITE).hostname + '.invalid'),
    url + '/other',
    url.replace(new URL(SITE).hostname, 'another.example.org'),
  ])
    expect(() => project(bad)).toThrow();
  expect(validPage(page)).toBe(true);
  for (const input of [
    { documentId: '..' },
    { path: '../a.tex' },
    { path: 'a.js' },
    { path: '\u202eabc.tex' },
    { text: '\ud800' },
    { text: 'x'.repeat(262145) },
    { documentId: '' },
  ])
    expect(validPage({ ...page, ...input })).toBe(false);
  expect(validPage({ ...page, documentId: '', path: '', blocked: '仅预览' })).toBe(true);
});

test('only the configured third-party origin and exact official origin are trusted', () => {
  expect(allowedSite(SITE)).toBe(true);
  expect(allowedSite(CLOUD)).toBe(true);
  expect(project(CLOUD + '/project/' + projectId)).toBe(projectId);
  for (const site of [
    'https://overleaf.com',
    'https://www.overleaf.com.evil.example',
    'http://www.overleaf.com',
    'https://other.overleaf.com',
    'https://www.overleaf.com:444',
    'https://another.example.org',
    null,
  ]) expect(allowedSite(site)).toBe(false);
  for (const bad of [
    'https://overleaf.com/project/' + projectId,
    'https://www.overleaf.com.evil.example/project/' + projectId,
    'https://user@www.overleaf.com/project/' + projectId,
    'https://www.overleaf.com:444/project/' + projectId,
  ]) expect(() => project(bad)).toThrow();
});

test('both endpoints compare the same authorization and authenticate frames in sequence', async () => {
  const [server, browser] = await Promise.all([exchangeKey(), exchangeKey()]);
  const challenge = await commitment(server.publicKey, server.nonce);
  const context = [EXTENSION_ID, challenge, server.publicKey, server.nonce, browser.publicKey, browser.nonce];
  const [code, chrome] = await Promise.all([
    secureChannel('code', server.privateKey, browser.publicKey, context),
    secureChannel('chrome', browser.privateKey, server.publicKey, context),
  ]);
  const choice = { site: SITE, projectId, scope: 'project' as const };
  const matching = await code.comparison(choice);
  expect(matching).toBe(await chrome.comparison(choice));
  expect(matching).not.toBe(await chrome.comparison({ ...choice, site: CLOUD }));
  expect(matching).not.toBe(await chrome.comparison({ ...choice, scope: 'single' }));
  expect(matching).not.toBe(await chrome.comparison({ ...choice, projectId: 'c'.repeat(24) }));
  const frames: string[] = [];
  const output = (frame: string) => frames.push(frame);
  const fullFrame = { text: 'a'.repeat(MAX_FRAME - 11) };
  await Promise.all([code.send({ ok: true }, output, MAX_FRAME), code.send(fullFrame, output, MAX_FRAME)]);
  const first = frames[0]!;
  const changed = (first[0] === 'A' ? 'B' : 'A') + first.slice(1);
  await expect(chrome.receive(changed, MAX_FRAME)).rejects.toThrow();
  expect(await chrome.receive(first, MAX_FRAME)).toEqual({ ok: true });
  await expect(chrome.receive(first, MAX_FRAME)).rejects.toThrow();
  expect(await chrome.receive(frames[1]!, MAX_FRAME)).toEqual(fullFrame);
  await expect(code.send({ text: fullFrame.text + '!' }, output, MAX_FRAME)).rejects.toThrow(/消息超过限制/);
});

test('a channel created with a different saved credential fails authenticated reads', async () => {
  const [server, browser] = await Promise.all([exchangeKey(), exchangeKey()]);
  const [code, chrome] = await Promise.all([
    secureChannel('code', server.privateKey, browser.publicKey, [], credential()),
    secureChannel('chrome', browser.privateKey, server.publicKey, [], credential()),
  ]);
  let wire = '';
  await code.send({ kind: 'ping' }, (frame) => { wire = frame; }, MAX_FRAME);
  await expect(chrome.receive(wire, MAX_FRAME)).rejects.toThrow();
});

test('isolated download refuses a different origin or project before fetching', async () => {
  const fetch = vi.fn();
  vi.stubGlobal('fetch', fetch);
  for (const location of [
    new URL('https://another.example.org/project/' + projectId),
    new URL('http://' + new URL(SITE).host + '/project/' + projectId),
    new URL(SITE + '/project/' + 'a'.repeat(24)),
    new URL(SITE + '/project/' + projectId + '/other'),
  ]) {
    vi.stubGlobal('location', location);
    expect((await download(page, SITE)).server).toBe('unavailable');
  }
  vi.stubGlobal('location', new URL(url));
  expect((await download(page, 'https://another.example.org')).server).toBe('unavailable');
  expect((await download(page, CLOUD)).server).toBe('unavailable');
  vi.stubGlobal('location', new URL(CLOUD + '/project/' + projectId));
  expect((await download(page, SITE)).server).toBe('unavailable');
  expect(fetch).not.toHaveBeenCalled();
});

test.each([SITE, CLOUD])('isolated download uses the bound %s origin', async (site) => {
  vi.stubGlobal('location', new URL(site + '/project/' + projectId));
  const fetch = vi.fn(async (path: string) =>
    Object.defineProperty(new Response(page.text, {
      headers: { 'content-type': 'text/plain; charset=UTF-8' },
    }), 'url', { value: path }),
  );
  vi.stubGlobal('fetch', fetch);
  expect((await download(page, site)).server).toBe('match');
  expect(fetch).toHaveBeenCalledWith(
    site + '/project/' + projectId + '/doc/' + documentId + '/download',
    expect.objectContaining({ cache: 'no-store', redirect: 'manual', mode: 'same-origin' }),
  );
});

test.each([
  'match',
  'different',
  'redirect',
  'html',
  'wrong-name',
  'login',
  'invalid',
  'large',
  'content-type',
  'mixed',
])('isolated read validates %s', async (kind) => {
  vi.stubGlobal('location', new URL(url));
  const fetch = vi.fn(async (path: string) => {
    const body =
      kind === 'match'
        ? '你好\r\n'
        : kind === 'html'
          ? '<html>'
          : kind === 'login'
            ? '<form action="/">'
            : kind === 'invalid'
              ? new Uint8Array([0xff])
              : kind === 'large'
                ? 'x'.repeat(1048577)
                : kind === 'mixed'
                  ? 'a\r\nb\n'
                  : 'x';
    const response = new Response(body, {
      headers: {
        'content-type': kind === 'content-type' ? 'text/html' : 'text/plain; charset=UTF-8',
        'content-disposition':
          kind === 'wrong-name' ? 'attachment; filename="other.tex"' : 'attachment; filename="main.tex"',
      },
    });
    return Object.defineProperties(response, {
      url: { value: path },
      redirected: { value: kind === 'redirect' },
    });
  });
  vi.stubGlobal('fetch', fetch);
  expect((await download(page, SITE)).server).toBe(['match', 'different'].includes(kind) ? kind : 'unavailable');
  expect(fetch).toHaveBeenCalledWith(
    url + '/doc/' + documentId + '/download',
    expect.objectContaining({ cache: 'no-store', redirect: 'manual', mode: 'same-origin' }),
  );
  await download({ ...page, documentId: '../../another' }, SITE);
  expect(fetch).toHaveBeenCalledTimes(1);
});
