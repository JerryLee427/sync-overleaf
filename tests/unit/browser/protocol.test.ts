import { test, expect, vi, afterEach } from 'vitest';
import { allowedSite, CLOUD, project, SITE, transcript, validPage, type Page } from '../../../src/browser/protocol';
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

test('the selected site is authenticated in both handshake directions', () => {
  expect(transcript('chrome', 'a', 'b')).toBe(transcript('chrome', 'a', 'b', SITE));
  for (const role of ['chrome', 'code'] as const) {
    expect(transcript(role, 'a', 'b', SITE)).toContain('|' + SITE + '|');
    expect(transcript(role, 'a', 'b', CLOUD)).toContain('|' + CLOUD + '|');
    expect(transcript(role, 'a', 'b', CLOUD)).not.toBe(transcript(role, 'a', 'b', SITE));
  }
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
