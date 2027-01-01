import * as v from 'vscode';
import { basename, join } from 'node:path';
import type { Row } from './engine';
import type { Binding } from './store';
import { locations, locationLabel, type Location } from './locations';
import { parts } from './regions';
import { page, resources } from './webview';
import { modes } from './wizard';
import { differenceLines } from './difference-lines';

type Problem = { row: Row; positions: Location[]; differenceLines?: number | null };
const normalized = (name: string) => name.normalize('NFC').toLowerCase();
const clock = (stamp?: number) =>
  stamp
    ? new Date(stamp).toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit', hour12: false })
    : '—';

export class Sidebar implements v.WebviewViewProvider {
  b?: Binding;
  browser?: import('./browser/ui').BrowserModel;
  folder?: { relative: string; invalid?: boolean };
  state = '未连接';
  detail?: string;
  inspectedAt?: number;
  private view?: v.WebviewView;
  private byId = new Map<string, Problem>();
  private lensChange = new v.EventEmitter<void>();
  private marker: v.TextEditorDecorationType;
  private boundary: v.TextEditorDecorationType;

  constructor(
    private readonly context: v.ExtensionContext,
    private readonly open: (id: string, at?: Location) => Promise<void>,
  ) {
    const indicator = {
      gutterIconPath: v.Uri.joinPath(context.extensionUri, 'assets', 'conflict.svg'),
      gutterIconSize: 'contain',
      overviewRulerColor: new v.ThemeColor('editorError.foreground'),
      overviewRulerLane: v.OverviewRulerLane.Right,
    };
    // A missing local hunk belongs between lines. Keep the adjacent line unshaded.
    this.boundary = v.window.createTextEditorDecorationType(indicator);
    this.marker = v.window.createTextEditorDecorationType({
      ...indicator,
      isWholeLine: true,
      light: { backgroundColor: '#d9454517' },
      dark: { backgroundColor: '#ff726022' },
    });
    context.subscriptions.push(
      this.marker,
      this.boundary,
      this.lensChange,
      v.window.registerWebviewViewProvider('overleafSync.files', this),
      v.window.onDidChangeVisibleTextEditors(() => this.decorate()),
      v.workspace.onDidChangeTextDocument((e) => {
        if (this.b && e.contentChanges.length && this.find(e.document)) {
          this.decorate();
          this.lensChange.fire();
        }
      }),
      v.languages.registerCodeLensProvider(
        { scheme: 'file', pattern: '**/*.[tT][eE][xX]' },
        {
          onDidChangeCodeLenses: this.lensChange.event,
          provideCodeLenses: (doc) =>
            this.ranges(doc).map(
              ({ range, id, at }) =>
                new v.CodeLens(new v.Range(range.start, range.start), {
                  title: '$(warning) Overleaf 冲突 · ' + locationLabel(at) + '　查看差异',
                  command: 'overleafSync.openReview',
                  arguments: [id, at],
                }),
            ),
        },
      ),
    );
  }

  private find(doc: v.TextDocument) {
    const b = this.b;
    if (!b || doc.uri.scheme !== 'file') return;
    const file = normalized(doc.uri.fsPath);
    const pair = b.pairs.find((p) => !p.shelved && normalized(join(b.root, p.local)) === file);
    if (pair) return this.byId.get(pair.id);
  }
  private ranges(doc: v.TextDocument) {
    const hit = this.find(doc);
    if (
      !hit?.positions.length ||
      !hit.row.status.includes('冲突') ||
      doc.getText().replace(/\r\n/g, '\n') !== hit.row.review?.local
    )
      return [];
    return hit.positions.map((at) => {
      const first = Math.min(doc.lineCount - 1, Math.max(0, at.local.start - (at.local.count ? 1 : 2)));
      const last = Math.min(doc.lineCount - 1, first + Math.max(0, at.local.count - 1));
      return { range: new v.Range(first, 0, last, doc.lineAt(last).text.length), id: hit.row.pair.id, at };
    });
  }
  private decorate() {
    for (const editor of v.window.visibleTextEditors) {
      const ranges = this.ranges(editor.document);
      for (const marker of [this.marker, this.boundary]) {
        editor.setDecorations(
          marker,
          ranges
            .filter(({ at }) => (at.local.count === 0) === (marker === this.boundary))
            .map(({ range, at }) => ({ range, hoverMessage: 'Overleaf 冲突 · ' + locationLabel(at) })),
        );
      }
    }
  }
  set rows(rows: Row[]) {
    this.byId.clear();
    for (const row of rows) {
      let positions: Location[] = [];
      if (row.review && /冲突|首次待对齐/.test(row.status)) {
        const blocks = parts(row.review);
        positions = locations(blocks).filter((_, i) => blocks[i]!.open);
      }
      const count = row.review ? differenceLines(row.review.local, row.review.remote) : undefined;
      this.byId.set(row.pair.id, { row, positions, differenceLines: count });
    }
  }
  locate(id: string, index?: number) {
    const p = this.byId.get(id);
    return index === undefined ? undefined : p?.positions[index];
  }
  snapshot(id: string) {
    const info = this.byId.get(id);
    return info?.positions.length ? info.row : undefined;
  }
  conflictCount() {
    return (
      this.b?.pairs.reduce((total, p) => {
        const info = this.byId.get(p.id);
        return total + (!p.shelved && info?.row.status.includes('冲突') ? info.positions.length : 0);
      }, 0) ?? 0
    );
  }
  refresh() {
    this.decorate();
    this.lensChange.fire();
    this.send();
  }
  private send() {
    const v = this.view,
      b = this.b;
    if (!v) return;
    const warning = this.conflictCount();
    v.badge = warning ? { value: warning, tooltip: warning + ' 处冲突' } : undefined;
    const files = b?.pairs.map((p) => {
      const info = this.byId.get(p.id);
      const status = p.shelved ? '已搁置' : (info?.row.status ?? '待检查');
      return {
        id: p.id,
        local: p.local,
        cloud: p.cloud,
        status,
        differenceLines: p.shelved ? undefined : info?.differenceLines,
        positions: p.shelved ? [] : (info?.positions.map(locationLabel) ?? []),
      };
    });
    const issue = /待复核|离线|限流|失败|需授权|被拒|无法/.test(this.state);
    void v.webview.postMessage({
      kind: 'model',
      folder: this.folder,
      browser: this.browser,
      state: this.state,
      warning,
      issue: issue || this.state === '浏览器已断开' ? this.detail : undefined,
      files,
      project: b && {
        name: basename(b.root) === b.project ? 'Overleaf 项目' : basename(b.root),
        id: b.project,
        mode: b.mode === 'receive' ? '自动接收' : modes[b.mode],
        pending: !!b.pending,
        minutes: b.minutes,
        paused: b.paused,
        last: clock(this.inspectedAt ?? b.checked),
        next:
          b.paused || b.needsAuth
            ? '—'
            : clock(b.nextAttempt ?? (b.checked ? b.checked + b.minutes * 60000 : undefined)),
      },
    });
  }
  resolveWebviewView(view: v.WebviewView) {
    this.view = view;
    view.webview.options = resources(this.context.extensionUri);
    const messages = view.webview.onDidReceiveMessage(async (msg) => {
      if (msg?.kind === 'ready') {
        this.send();
        return;
      }
      if (msg?.kind !== 'action') return;
      const { name, id, index } = msg;
      if (name === 'browserDisconnect' && id === 'reconnect') {
        await v.commands.executeCommand('overleafSync.browserDisconnect', 'reconnect');
        return;
      }
      if (name === 'browserReview' || name === 'browserMore') {
        if (typeof id === 'string' && this.browser?.project?.rows.some((r) => r.local === id))
          await v.commands.executeCommand('overleafSync.' + name, id);
        return;
      }
      if (
        [
          'sync',
          'connect',
          'manage',
          'settings',
          'bindings',
          'restart',
          'backups',
          'transfer',
          'selectFolder',
          'browserProject',
          'browserManage',
          'browserMode',
          'browserSync',
          'browserBatch',
          'browserConnect',
          'browserCheck',
          'browserPush',
          'browserPull',
          'browserDisconnect',
          'browserArchive',
          'browserBackups',
        ].includes(name)
      ) {
        await v.commands.executeCommand('overleafSync.' + name);
        return;
      }
      if (!this.b?.pairs.some((p) => p.id === id)) return;
      if (name === 'more') await v.commands.executeCommand('overleafSync.review', id);
      if (name === 'open') await this.open(id, this.locate(id, index));
    });
    view.onDidDispose(() => {
      messages.dispose();
      if (this.view === view) this.view = undefined;
    });
    view.webview.html = page(
      view.webview,
      this.context.extensionUri,
      'sidebar',
      '<main id="app" aria-label="Overleaf 文件同步"></main>',
    );
  }
}
