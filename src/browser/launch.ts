import { PORTS, probe, type Candidate, type Choice, type Target } from './client';
import { bind, Session } from './session';
import { CLOUD, SITE, HEALTH_PATH, HEALTH_VERSION_HEADER, VERSION, project, sameTarget, type Scope } from './protocol';
import { PANEL, type PanelCommand, type PanelState } from './connection-view';

const ALARM = 'overleaf-sync-discovery';
const allowed = (c: Candidate, target: Target) =>
  (c.offer.manual && c.offer.targets.length === 0) || c.offer.targets.some(t => sameTarget(t, target));

type ProjectPage = Target & { tab: number; ready: boolean };
type Panel = {
  port: chrome.runtime.Port;
  tab: number;
  state: PanelState;
  version: number;
  skipManual: boolean;
  selected: boolean;
  chooseAgain: boolean;
  editorIssue?: string;
};
type Connection = {
  candidate: Candidate;
  page: ProjectPage;
  choice: Choice;
  panel?: Panel;
  session?: Session;
  approve?: (value: boolean) => void;
  ready: boolean;
  snapshot?: Pick<PanelState, 'identity' | 'diagnostic' | 'navigation'>;
};

const views = new Set<Panel>();
const connections = new Map<number, Connection>();
const shownBadges = new Map<number, string>();
let knownTabs = new Set<number>();
const retryAfter = new Map<number, number>();
let scan: Promise<void> | undefined;
let scanAgain = false;
let timer: ReturnType<typeof setTimeout> | undefined;
let burstUntil = 0;
let discoveryRevision = 0;

function target(tab: chrome.tabs.Tab): ProjectPage | undefined {
  if (tab.id === undefined || !tab.url) return;
  try {
    return { tab: tab.id, site: new URL(tab.url).origin, projectId: project(tab.url), ready: tab.status === 'complete' };
  } catch { return; }
}
async function pages() {
  const tabs = await chrome.tabs.query({ url: [SITE + '/project/*', CLOUD + '/project/*'] });
  return tabs.flatMap(tab => target(tab) ?? []);
}
async function badge(tab: number, state = '') {
  if (shownBadges.get(tab) === state) return;
  if (state) shownBadges.set(tab, state);
  else shownBadges.delete(tab);
  const short = state === '已连接' ? '已连' : state === '已断开' ? '暂停' : state ? '选择' : '';
  await Promise.all([
    chrome.action.setBadgeText({ tabId: tab, text: short }),
    chrome.action.setTitle({ tabId: tab, title: state ? 'Overleaf 文件同步 · ' + state : '连接 VS Code' }),
  ]).catch(() => {});
}
function send(view: Panel, patch: Partial<PanelState> = {}) {
  if (!views.has(view)) return;
  view.state = { ...view.state, ...patch };
  try { view.port.postMessage(view.state); } catch { /* The panel may have closed during this update. */ }
}
function sendFor(tab: number, patch: Partial<PanelState>) {
  for (const view of views) if (view.tab === tab) send(view, patch);
}
function assigned(page: ProjectPage) {
  return [...connections.values()].find(c => sameTarget(c.page, page));
}
function refreshSoon() {
  burstUntil = Date.now() + 25_000;
  if (timer) clearTimeout(timer);
  timer = setTimeout(() => { timer = undefined; void discover(); }, 300);
}
function schedule(eligible: boolean, waiting = eligible) {
  if (!eligible) {
    if (timer) clearTimeout(timer);
    timer = undefined;
    return chrome.alarms.clear(ALARM);
  }
  if (!waiting && timer) {
    clearTimeout(timer);
    timer = undefined;
  }
  const waitingPanel = [...views].some(v => knownTabs.has(v.tab) && !connections.has(v.tab));
  if (waiting && !timer && (Date.now() < burstUntil || waitingPanel)) {
    timer = setTimeout(() => { timer = undefined; void discover(); }, 4000);
  }
  // Chrome 116 alarms run at a one-minute minimum. Keep trying while project
  // pages are open even when Chrome suspends the background worker.
  return ensureAlarm();
}
async function ensureAlarm() {
  if (!(await chrome.alarms.get(ALARM))) await chrome.alarms.create(ALARM, { periodInMinutes: 1 });
}
function end(c: Connection, manual = false) {
  if (connections.get(c.page.tab) !== c) return;
  connections.delete(c.page.tab);
  c.session?.close();
  c.candidate.close();
  c.approve?.(false);
  const rejected = !c.ready && c.panel && (c.panel.skipManual || c.panel.state.asked);
  if (rejected) c.panel!.skipManual = true;
  const status = rejected ? '连接请求已停止。如需继续，请重新查找 VS Code。' :
    manual ? '本次已断开，下次打开项目时自动连接。' :
    c.ready ? '连接已断开，正在等待重新连接…' : '连接未完成。请核对项目并重试。';
  if (c.ready) for (const view of views) if (view.tab === c.page.tab) {
    view.selected = false;
    view.chooseAgain = false;
    send(view, { window: undefined, windows: [] });
  }
  sendFor(c.page.tab, { connected: false, connecting: false, confirming: undefined, asked: false, status, tone: '' });
  void badge(c.page.tab, manual ? '已断开' : '');
  if (c.ready || manual) refreshSoon();
  else void schedule(knownTabs.size > 0).catch(() => {});
}
function start(c: Candidate, page: ProjectPage, scope: Scope, panel?: Panel) {
  const busyPort = [...connections.values()].some(active => active.candidate.port === c.port);
  if (!page.ready || assigned(page) || busyPort ||
      (!panel && (c.offer.manual || c.offer.paused || (retryAfter.get(page.tab) ?? 0) > Date.now()))) return false;
  const choice = { site: page.site, projectId: page.projectId, scope, ...(c.offer.paused ? { resume: true as const } : {}) };
  const connection: Connection = { candidate: c, page, choice, ...(panel ? { panel } : {}), ready: false };
  connections.set(page.tab, connection);
  sendFor(page.tab, { connecting: true, status: '正在核对连接对象…', tone: '', scope, asked: false });
  void complete(connection);
  return true;
}
async function complete(c: Connection) {
  const { candidate, page, panel } = c;
  const open = () => connections.get(page.tab) === c;
  try {
    const binding = await bind(page.tab, page);
    if (!open()) return;
    if (panel) delete panel.editorIssue;
    if (!panel) {
      // Verify that the match is still unique after reading the page identity.
      const current = (await pages()).filter(p => sameTarget(p, page));
      if (current.length !== 1 || current[0]?.tab !== page.tab || !current[0].ready || !binding.page.documentId || !open())
        throw Error('项目标签页尚未就绪。');
    }
    const session = new Session(binding, patch => {
      if (!open()) return;
      c.snapshot = { ...c.snapshot, ...patch };
      sendFor(page.tab, patch);
    });
    c.session = session;
    c.snapshot = { identity: session.identity };
    sendFor(page.tab, c.snapshot);
    if (panel) void session.diagnose();
    await candidate.connect(c.choice, async sas => {
      if (!panel || !open() || !views.has(panel)) return false;
      return await new Promise<boolean>(resolve => {
        c.approve = resolve;
        send(panel, {
          confirming: { id: crypto.randomUUID(), sas },
          status: '等待确认连接…',
          tone: '',
        });
      });
    }, req => session.handle(req), manual => {
      if (open() && panel && candidate.offer.manual && !c.ready) panel.skipManual = true;
      end(c, manual);
    });
    if (!open()) return;
    c.ready = true;
    retryAfter.delete(page.tab);
    void badge(page.tab, '已连接');
    sendFor(page.tab, {
      connected: true, connecting: false, asked: false, confirming: undefined, tone: 'good',
      status: c.choice.scope === 'project' ? '已连接 · 整个项目' : '已连接 · 仅当前文件',
    });
    if ([...views].some(v => v.tab === page.tab)) await session.diagnose();
  } catch {
    if (!open()) return;
    if (!panel) retryAfter.set(page.tab, Date.now() + 4000);
    if (panel) {
      if (!c.session) panel.editorIssue = '无法核对编辑器。请登录并打开项目中的源文件，必要时刷新后重试。';
      if (c.approve) panel.skipManual = true;
    }
    end(c);
    if (panel?.editorIssue) send(panel, { status: panel.editorIssue, tone: 'bad' });
  }
}
function choose(panel: Panel, page: ProjectPage, all: ProjectPage[], offers: Candidate[], retained: Set<Candidate>) {
  const c = assigned(page);
  if (c && c.page.tab !== page.tab) {
    send(panel, { status: '这个项目已在另一个标签页连接。', tone: '', windows: [] });
    return;
  }
  if (c) return;
  const valid = offers.filter(c => allowed(c, page));
  const options = valid.map(c => ({
    id: c.offer.windowId, port: c.port, label: c.offer.label, scopes: c.offer.allowedScopes,
    manual: c.offer.manual, paused: c.offer.paused,
  }));
  const selected = valid.find(c => c.offer.windowId === panel.state.window);
  if (panel.selected && panel.state.window && !selected) panel.chooseAgain = true;
  const chosen = selected ?? (!panel.chooseAgain && valid.length === 1 ? valid[0] : undefined);
  const scope = chosen && !chosen.offer.allowedScopes.includes(panel.state.scope)
    ? chosen.offer.allowedScopes[0] ?? 'project' : panel.state.scope;
  const status = !page.ready ? '正在等待项目页加载…' : panel.editorIssue ?? (
    panel.skipManual && !chosen?.offer.paused ? '连接请求已停止。如需继续，请重新查找 VS Code。' :
    chosen?.offer.paused ? '本次已断开，下次打开项目时自动连接。' :
    chosen ? '请核对站点、项目与连接范围。' :
    panel.chooseAgain ? '原 VS Code 窗口已变化，请重新选择。' :
    options.length ? '请选择要连接的 VS Code 窗口。' :
    offers.some(c => c.offer.manual) ? '此 VS Code 连接请求对应其他项目。请核对项目 ID 和站点。' :
    '等待 VS Code 的连接请求…');
  send(panel, { windows: options, window: chosen?.offer.windowId, scope, status, tone: panel.editorIssue ? 'bad' : '' });
  if (!chosen?.offer.manual || panel.skipManual || !page.ready) return;
  const hasOtherPanel = [...views].some(v => v !== panel && all.some(p => p.tab === v.tab && allowed(chosen, p)));
  if ((!hasOtherPanel || panel.selected) && start(chosen, page, scope, panel)) retained.add(chosen);
}
// Failed WebSocket handshakes slow down future handshakes in Chromium.
// Check availability first. The HTTP response grants no project access.
async function availablePeer(port: number) {
  if (!(PORTS as readonly number[]).includes(port)) return;
  try {
    const health = await fetch('http://127.0.0.1:' + port + HEALTH_PATH, {
      method: 'HEAD', credentials: 'omit', redirect: 'error', cache: 'no-store',
      signal: AbortSignal.timeout(1200),
    });
    if (health.status === 204 && health.headers.get(HEALTH_VERSION_HEADER) === String(VERSION))
      return await probe(port);
  } catch { /* A missing local listener is normal while the workspace is closed. */ }
}
async function scanProjects() {
  const revision = discoveryRevision;
  const all = await pages();
  knownTabs = new Set(all.map(p => p.tab));
  for (const view of views) if (!knownTabs.has(view.tab)) clear(view);
  if (!all.some(p => !assigned(p))) {
    await schedule(all.length > 0, false);
    return;
  }
  const used = new Set([...connections.values()].map(c => c.candidate.port));
  const candidates = (await Promise.all(PORTS.filter(port => !used.has(port)).map(availablePeer)))
    .filter((value): value is Candidate => value !== undefined);
  const retained = new Set<Candidate>();
  try {
    if (revision !== discoveryRevision) return;
    for (const view of views) {
      const page = all.find(p => p.tab === view.tab);
      if (page) choose(view, page, all, candidates, retained);
    }
    const automatic = candidates.filter(c => c.offer.trusted && !c.offer.manual && !c.offer.paused);
    const matches = automatic.map(c => ({ c, tabs: all.filter(p => allowed(c, p)) }));
    for (const page of all) {
      if (assigned(page) || [...views].some(v => v.tab === page.tab && (v.chooseAgain || v.selected))) continue;
      const peers = matches.filter(entry => entry.tabs.includes(page));
      const [first] = peers;
      if (peers.length === 1 && first?.tabs.length === 1) {
        if (start(first.c, page, 'project')) retained.add(first.c);
      } else {
        const paused = candidates.some(c => c.offer.paused && allowed(c, page));
        void badge(page.tab, peers.length ? '请选择项目标签页或窗口' : paused ? '已断开' : '');
      }
    }
  } finally {
    for (const c of candidates) if (!retained.has(c)) c.close();
    await schedule(true, all.some(p => !assigned(p)));
  }
}
async function scanRequests() {
  try {
    while (scanAgain) {
      scanAgain = false;
      try { await scanProjects(); }
      catch { await schedule(knownTabs.size > 0 || views.size > 0).catch(() => {}); }
    }
  } finally {
    scan = undefined;
  }
}
function discover() {
  scanAgain = true;
  scan ??= scanRequests();
  return scan;
}
async function diagnose(view: Panel) {
  const version = ++view.version;
  const current = connections.get(view.tab)?.session;
  if (current) {
    send(view, { identity: current.identity });
    await current.diagnose();
    return;
  }
  try {
    const page = target(await chrome.tabs.get(view.tab));
    if (!page) throw Error();
    const binding = await bind(view.tab, page);
    if (version !== view.version || !views.has(view) || connections.has(view.tab)) return;
    delete view.editorIssue;
    const preview = new Session(binding, patch => {
      if (version === view.version && !connections.has(view.tab)) send(view, patch);
    });
    send(view, { identity: preview.identity });
    if (preview.identity.blocked) {
      const { blocked, pullOnly } = preview.identity;
      send(view, { status: (pullOnly ? '网页禁止写入 · ' : '仅预览 · ') + blocked, tone: 'bad' });
    }
    await preview.diagnose();
  } catch {
    if (view.version !== version || connections.has(view.tab)) return;
    view.editorIssue = '请在支持的站点打开项目编辑页和源文件，必要时登录或刷新后重新检查。';
    send(view, { status: view.editorIssue, tone: 'bad', identity: undefined });
  }
}
async function receive(view: Panel, command: PanelCommand) {
  if (!views.has(view) || !command || typeof command !== 'object') return;
  const connection = connections.get(view.tab);
  if (command.kind === 'diagnose') return diagnose(view);
  if (command.kind === 'disconnect' && connection?.ready) {
    // Stop dispatch immediately while the transport sends the authenticated
    // disconnect signal. VS Code records the pause for this open workspace.
    connection.session?.close();
    sendFor(view.tab, { status: '正在断开连接…', tone: '' });
    connection.candidate.disconnect();
    return;
  }
  if (command.kind === 'confirm' && connection?.panel === view && connection.approve &&
      view.state.confirming?.id === command.id && !view.state.asked) {
    const confirm = connection.approve;
    delete connection.approve;
    send(view, { confirming: undefined, asked: true, status: '等待 VS Code 确认…' });
    confirm(true);
    return;
  }
  if (command.kind === 'cancel') {
    view.skipManual = true;
    if (connection?.panel !== view || connection.ready) return;
    if (connection.approve) {
      const reject = connection.approve;
      delete connection.approve;
      send(view, { confirming: undefined, asked: false, status: '正在取消连接…' });
      reject(false);
    } else end(connection);
    return;
  }
  if (command.kind === 'select') {
    if ((command.scope !== 'project' && command.scope !== 'single') ||
        (command.window !== undefined && !view.state.windows.some(c => c.id === command.window)) ||
        connection?.ready || view.state.asked) return;
    discoveryRevision++;
    view.skipManual = false;
    view.selected = true;
    view.chooseAgain = false;
    if (connection?.panel === view) end(connection);
    send(view, { window: command.window, scope: command.scope });
    await discover();
    return;
  }
  if (command.kind === 'discover') {
    view.skipManual = false;
    await discover();
    return;
  }
  if (command.kind !== 'connect' || connection || command.window !== view.state.window) return;
  const selected = view.state.windows.find(w => w.id === command.window);
  if (!selected) return;
  const c = await availablePeer(selected.port);
  if (!views.has(view) || selected.id !== view.state.window) {
    c?.close();
    return;
  }
  if (!c || c.offer.windowId !== selected.id) {
    c?.close();
    view.chooseAgain = true;
    send(view, { window: undefined, status: '原 VS Code 窗口已变化，请重新选择。' });
    await discover();
    return;
  }
  try {
    if (c.offer.manual && view.skipManual) return;
    const page = target(await chrome.tabs.get(view.tab));
    if (page?.ready && allowed(c, page) && c.offer.allowedScopes.includes(view.state.scope) &&
        start(c, page, view.state.scope, view)) return;
  } finally {
    if (connections.get(view.tab)?.candidate !== c) c.close();
  }
}

chrome.runtime.onConnect.addListener(port => {
  const url = port.sender?.url;
  const prefix = chrome.runtime.getURL('pair.html') + '#';
  const value = url?.startsWith(prefix) ? url.slice(prefix.length) : '';
  if (port.name !== PANEL || port.sender?.id !== chrome.runtime.id || !/^\d+$/.test(value)) {
    port.disconnect();
    return;
  }
  const tab = Number(value);
  if (!Number.isSafeInteger(tab)) { port.disconnect(); return; }
  const view: Panel = { port, tab, version: 0, skipManual: false, selected: false, chooseAgain: false, state: {
    status: '正在识别项目页…', tone: '', windows: [], scope: 'project', connecting: false, connected: false, asked: false,
  } };
  views.add(view);
  port.onMessage.addListener((msg: PanelCommand) => {
    void receive(view, msg).catch(() => send(view, { status: '无法连接。请核对项目并重新尝试。', tone: 'bad' }));
  });
  port.onDisconnect.addListener(() => {
    views.delete(view);
    const current = connections.get(tab);
    if (current?.panel === view) {
      if (!current.ready) end(current);
      else delete current.panel;
    }
  });
  const current = connections.get(tab);
  if (current?.ready) send(view, { ...current.snapshot, connected: true, tone: 'good', scope: current.choice.scope,
    status: current.choice.scope === 'project' ? '已连接 · 整个项目' : '已连接 · 仅当前文件' });
  else send(view);
  void diagnose(view);
  void discover();
});
chrome.action.onClicked.addListener(async tab => {
  if (tab.id !== undefined) await chrome.tabs.create({ url: chrome.runtime.getURL('pair.html#' + tab.id) }).catch(() => {});
});
function clear(view: Panel, status = '请在支持的站点打开项目编辑页和源文件，必要时登录或刷新后重新检查。') {
  view.version++;
  view.skipManual = false;
  view.selected = false;
  view.chooseAgain = false;
  delete view.editorIssue;
  send(view, { identity: undefined, diagnostic: undefined, navigation: undefined, window: undefined, windows: [],
    confirming: undefined, asked: false, connecting: false, connected: false, status, tone: '' });
}
chrome.tabs.onUpdated.addListener((id, change, tab) => {
  const connection = connections.get(id);
  const page = target(tab);
  if (!page && !knownTabs.has(id) && !connection && ![...views].some(v => v.tab === id)) return;
  if (change.status === 'loading' || change.url) {
    discoveryRevision++;
    retryAfter.delete(id);
    if (connection && (change.status === 'loading' || !page || !sameTarget(connection.page, page)))
      end(connection);
    if (!connections.has(id)) {
      void badge(id);
      for (const view of views) if (view.tab === id)
        clear(view, page ? '正在等待项目页加载…' : undefined);
    }
  }
  if (!page) {
    if (change.url) refreshSoon();
    return;
  }
  if (change.status === 'complete' || change.url) {
    discoveryRevision++;
    refreshSoon();
    if (page.ready) for (const view of views) if (view.tab === id) void diagnose(view);
  }
});
chrome.tabs.onRemoved.addListener(id => {
  const connection = connections.get(id);
  const related = knownTabs.delete(id) || !!connection || [...views].some(v => v.tab === id);
  if (!related) return;
  discoveryRevision++;
  shownBadges.delete(id);
  retryAfter.delete(id);
  if (connection) end(connection);
  for (const view of views) if (view.tab === id)
    clear(view, '原项目标签页已关闭。请从对应项目页重新打开扩展。');
  refreshSoon();
});
chrome.tabs.onActivated.addListener(() => {
  for (const c of connections.values()) c.session?.changed();
});
chrome.alarms.onAlarm.addListener(alarm => { if (alarm.name === ALARM) void discover(); });
chrome.runtime.onStartup.addListener(refreshSoon);
chrome.runtime.onInstalled.addListener(refreshSoon);
