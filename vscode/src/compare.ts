import * as v from 'vscode';
import { page, resources } from './webview';
import type { Location } from './locations';

export type CompareData = {
  localPath: string;
  remotePath: string;
  local: string;
  remote: string;
  source: string;
  status: string;
  decide?: boolean;
  merge?: boolean;
  acknowledge?: boolean;
  at?: Location;
};
export type CompareDecision = 'push' | 'pull' | 'merge' | 'skip';
export type CompareActions = {
  apply: (direction: 'push' | 'pull') => Promise<boolean>;
  merge: () => Promise<boolean>;
};

/** Open a read-only comparison or wait for a single direction decision. */
export async function compare(uri: v.Uri, data: CompareData, actions?: CompareActions): Promise<CompareDecision | undefined> {
  if (actions && (!data.decide || data.acknowledge)) throw Error('比较操作配置无效。');
  const name = data.localPath.split(/[\\/]/).pop() || '文件';
  const panel = v.window.createWebviewPanel('overleafSync.compare', '文件对比 · ' + name, v.ViewColumn.Active, {
    ...resources(uri),
    retainContextWhenHidden: true,
  });
  let finish: ((decision?: CompareDecision) => void) | undefined;
  let settled = false, busy = false, initialized = false, disposed = false;
  const result = new Promise<CompareDecision | undefined>((resolve) => (finish = resolve));
  const relay = panel.webview.onDidReceiveMessage((message: unknown) => {
    if (!message || typeof message !== 'object' || !('kind' in message)) return;
    const m = message as { kind: unknown; decision?: unknown };
    if (m.kind === 'ready') {
      if (initialized || disposed) return;
      initialized = true;
      void panel.webview.postMessage(actions ? { kind: 'init', data, direct: true } : { kind: 'init', data });
    } else if (actions && initialized && !disposed && !settled && !busy && m.kind === 'decide' &&
      (m.decision === 'push' || m.decision === 'pull' || m.decision === 'merge' || m.decision === 'skip')) {
      const decision = m.decision;
      if (decision === 'skip') {
        settled = true;
        finish?.('skip');
        panel.dispose();
        return;
      }
      busy = true;
      void panel.webview.postMessage({ kind: 'busy' });
      void (async () => {
        try {
          const done = decision === 'merge' ? await actions.merge() : await actions.apply(decision);
          if (disposed) return;
          if (done) {
            settled = true;
            finish?.(decision === 'merge' ? undefined : decision);
            panel.dispose();
          } else {
            await panel.webview.postMessage({ kind: 'retry', message: '已取消，仍可选择版本。' });
          }
        } catch (error) {
          if (!disposed) await panel.webview.postMessage({ kind: 'retry', message: error instanceof Error ? error.message : String(error) });
        } finally {
          busy = false;
        }
      })();
    } else if ((data.decide || data.acknowledge) && !settled && m.kind === 'decide' &&
      !actions &&
      (m.decision === 'skip' || m.decision === 'cancel' ||
        (!data.acknowledge && data.decide && (m.decision === 'push' || m.decision === 'pull' ||
          (m.decision === 'merge' && data.merge))))) {
      settled = true;
      finish?.(m.decision === 'cancel' ? undefined : m.decision);
      void panel.webview.postMessage({ kind: 'settled', decision: m.decision });
    }
  });
  panel.onDidDispose(() => {
    disposed = true;
    relay.dispose();
    if (!settled) {
      settled = true;
      finish?.(undefined);
    }
  });
  panel.webview.html = page(panel.webview, uri, 'compare', body);
  if (!data.decide && !data.acknowledge) return undefined;
  return result;
}

const body = `
  <header class="mast">
    <div class="toolbar">
      <div class="title"><h1>文件对比</h1><span id="status" class="muted"></span></div>
      <div class="navigation" aria-label="差异导航">
        <span id="count" role="status">正在比较…</span>
        <button id="previous" class="outline" title="上一处差异" aria-label="上一处差异">↑</button>
        <button id="next" class="outline" title="下一处差异" aria-label="下一处差异">↓</button>
      </div>
    </div>
    <p id="statusDetail" class="muted" role="status" hidden></p>
    <div class="columns" aria-label="文件来源">
      <section class="column local"><span class="badge">本地</span><span class="path" id="localPath"></span></section>
      <section class="column remote"><span class="badge">网页</span><span class="path" id="remotePath"></span><span id="source" class="muted"></span></section>
    </div>
    <div id="directions" class="directions" hidden>
      <div id="choiceGrid" class="choiceGrid" aria-label="保留版本" hidden>
        <div class="choiceCell"><button id="push" class="outline">保留本地，推送到网页</button></div>
        <div class="choiceCell"><button id="pull" class="outline">保留网页，接收到本地</button></div>
      </div>
      <div class="decisionBar">
        <span id="prompt">选择要保留的版本</span>
        <button id="merge" class="outline" hidden>逐行合并</button>
        <button id="skip">跳过</button>
        <button id="cancel" hidden>取消</button>
        <span id="selected" role="status"></span>
      </div>
    </div>
  </header>
  <main id="content" aria-label="文件正文对比" tabindex="0"></main>`;
