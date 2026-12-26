import type { ApplyTextRequest } from '../shared/contracts';
import { isRelativeDocumentPath, MAX_TEXT_LENGTH } from '../adapters/overleaf/protocol';
import { validateLogicalText } from '../core/text';

// The build embeds one explicitly configured third-party site in both extensions.
declare const __OVERLEAF_SYNC_ORIGIN__: string | undefined;
export const SITE =
  typeof __OVERLEAF_SYNC_ORIGIN__ === 'string' ? __OVERLEAF_SYNC_ORIGIN__ : 'https://latex.example.org';
export const CLOUD = 'https://www.overleaf.com';
export const allowedSite = (site: unknown): site is string => site === SITE || site === CLOUD;
export const EXTENSION_ID = 'knfgfamcennaklfimocpikmclgjhnphe';
export const SOCKET_PATH = '/overleaf-sync-v1';
export const MAX_FRAME = 4 * 1024 * 1024;
export const uuid = (s: unknown): s is string => typeof s === 'string' && /^[a-f0-9-]{36}$/.test(s);
export const objectId = (s: unknown): s is string => typeof s === 'string' && /^[a-f0-9]{24}$/i.test(s);
export function project(url: string) {
  const u = new URL(url);
  const id = /^\/project\/([a-f0-9]{24})\/?$/i.exec(u.pathname)?.[1];
  if (!allowedSite(u.origin) || !id || u.username || u.password)
    throw Error('请在支持的项目编辑页打开源文件。');
  return id;
}
export interface Page {
  projectId: string;
  documentId: string;
  path: string;
  text: string;
  editorEpoch: string;
  generation: number;
  // Unknown identity, mode or permission always has a non-empty reason.
  blocked: string;
  pullOnly?: boolean;
}
export interface Snapshot extends Page {
  server: 'match' | 'different' | 'unavailable';
}
export interface RemoteFile {
  documentId: string;
  path: string;
}
export function sameFile(a: RemoteFile, b: RemoteFile) {
  return a.path === b.path && a.documentId === b.documentId;
}
export function safeTex(path: unknown): path is string {
  return (
    isRelativeDocumentPath(path) &&
    /\.(?:tex|bib|md|txt|cls)$/i.test(path) &&
    !/[\u202a-\u202e\u2066-\u2069:]/.test(path) &&
    path.split('/').every((p) => !/^\.git$/i.test(p) && !/[. ]$/.test(p))
  );
}
export function validFile(f: Partial<RemoteFile> | undefined): f is RemoteFile {
  return !!f && objectId(f.documentId) && safeTex(f.path);
}
export const fold = (s: string) => s.normalize('NFC').toLowerCase();
export function clean(files: RemoteFile[]) {
  const names = new Map<string, string>(),
    bad = new Set<string>(),
    ids = new Set<string>(),
    repeated = new Set<string>();
  const paths = files.filter((f) => safeTex(f.path));
  for (const { path, documentId } of paths) {
    if (ids.has(documentId)) repeated.add(documentId);
    ids.add(documentId);
    let prefix = '';
    for (const part of path.split('/')) {
      prefix += prefix ? '/' + part : part;
      const key = fold(prefix),
        prior = names.get(key);
      const name = prefix + (prefix === path ? '' : '/');
      if (prior !== undefined && (prior !== name || prefix === path)) bad.add(key);
      names.set(key, name);
    }
  }
  return paths.filter(({ path, documentId }) => {
    if (repeated.has(documentId)) return false;
    let prefix = '';
    for (const part of path.split('/')) {
      prefix += prefix ? '/' + part : part;
      if (bad.has(fold(prefix))) return false;
    }
    return true;
  });
}
export type ProjectRequest =
  { kind: 'catalog' | 'begin' | 'finish' } | { kind: 'fetch' | 'focus'; file: RemoteFile };
export type AssetRequest =
  | { kind: 'asset-list' }
  | { kind: 'asset-open'; path: string; version: string }
  | { kind: 'asset-read'; id: string; offset: number }
  | { kind: 'asset-start'; path: string; expected: string | null; size: number }
  | { kind: 'asset-chunk'; id: string; offset: number; data: string }
  | { kind: 'asset-commit'; id: string }
  | { kind: 'asset-close'; id: string };
export type EditorRequest = { kind: 'read' } | { kind: 'apply'; before: Page; patch: ApplyTextRequest };
export type Request = EditorRequest | ProjectRequest | AssetRequest;
export type Outcome =
  | { kind: 'tree'; projectId: string; files: RemoteFile[]; excluded: number; canOpen: boolean }
  | { kind: 'copy'; file: RemoteFile; text: string; issue: string; active: boolean }
  | { kind: 'ok' }
  | { kind: 'paused'; reason: string }
  | { kind: 'page'; snapshot: Snapshot }
  | { kind: 'submitted' }
  | { kind: 'uncertain' }
  | { kind: 'stale' }
  | AssetOutcome;
export type AssetOutcome =
  | { kind: 'asset-tree'; projectId: string; files: { path: string; version: string; size?: number }[]; folders: string[] }
  | { kind: 'asset-opened'; id: string; size: number }
  | { kind: 'asset-data'; id: string; offset: number; data: string; done: boolean }
  | { kind: 'asset-started'; id: string }
  | { kind: 'asset-error'; reason: string; uncertain?: boolean };
export function validPage(x: Partial<Page> | null | undefined): x is Page {
  return (
    !!x &&
    objectId(x.projectId) &&
    (objectId(x.documentId) || x.documentId === '') &&
    (x.path === '' ||
      (isRelativeDocumentPath(x.path) &&
        /\.(?:tex|bib|md|txt|cls)$/i.test(x.path) &&
        !/[\u202a-\u202e\u2066-\u2069]/.test(x.path))) &&
    uuid(x.editorEpoch) &&
    Number.isSafeInteger(x.generation) &&
    x.generation! >= 0 &&
    typeof x.blocked === 'string' &&
    x.blocked.length <= 200 &&
    !/[\x00-\x1f]/.test(x.blocked) &&
    (x.pullOnly === undefined || typeof x.pullOnly === 'boolean') &&
    ((!!x.blocked && !x.pullOnly) || (!!x.path && !!x.documentId)) &&
    (!x.pullOnly || !!x.blocked) &&
    typeof x.text === 'string' &&
    x.text.length <= MAX_TEXT_LENGTH &&
    !x.text.includes('\0') &&
    validateLogicalText(x.text).ok
  );
}
export function samePage(a: Page, b: Page) {
  return (
    a.projectId === b.projectId &&
    a.documentId === b.documentId &&
    a.path === b.path &&
    a.editorEpoch === b.editorEpoch &&
    a.generation === b.generation &&
    a.text === b.text &&
    !!a.pullOnly === !!b.pullOnly &&
    a.blocked === b.blocked
  );
}
export type Scope = 'project' | 'single';
export const transcript = (role: 'chrome' | 'code', a: string, b: string, site = SITE, scope: Scope = 'project') =>
  'overleaf-sync-v1|' + site + '|' + EXTENSION_ID + '|' + role + '|' + a + '|' + b + '|' + scope;
