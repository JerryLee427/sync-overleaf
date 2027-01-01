import { node, button, hint } from './ui.js';
import { siteLabel } from '../../src/browser/site-label';
const api = acquireVsCodeApi(),
  app = document.getElementById('app');
function control(parent, label, cmd, cls = '', icon, id, index) {
  const b = button(parent, label, () => api.postMessage({ kind: 'action', name: cmd, id, index }), cls, icon);
  b.dataset.key = JSON.stringify([cmd, id, index, cls]);
  return b;
}
function heading(tone, text) {
  const header = node(app, 'header', tone);
  const title = node(header, 'h2');
  title.setAttribute('role', 'status');
  node(title, 'span', 'signal');
  node(title, 'span', '', text);
  return header;
}
function syncFolder(folder, busy) {
  if (!folder || typeof folder.relative !== 'string') return;
  const section = node(app, 'section', 'syncFolder');
  node(section, 'span', 'syncFolderLabel', '同步文件夹');
  const fullPath = folder.relative ? folder.relative + '/' : '工作区根目录';
  const b = hint(control(section, '', 'selectFolder', 'syncFolderButton'),
    '同步文件夹 · ' + fullPath + (folder.invalid ? ' · 目录不可用，点击重新选择' : ' · 点击更改'));
  const ns = 'http://www.w3.org/2000/svg';
  const svg = document.createElementNS(ns, 'svg');
  svg.setAttribute('viewBox', '0 0 24 24');
  svg.setAttribute('class', 'icon');
  svg.setAttribute('aria-hidden', 'true');
  const path = document.createElementNS(ns, 'path');
  path.setAttribute('d', 'M3 5h7l2 2h9v12H3z');
  svg.append(path);
  b.append(svg);
  node(b, 'span', 'syncFolderPath', fullPath);
  node(b, 'span', 'syncFolderChange', folder.invalid ? '重新选择' : '更改');
  b.disabled = !!busy;
  if (folder.invalid) node(section, 'p', 'failure syncFolderFailure', '文件夹不可用，同步已暂停。请重新选择。');
}
function welcomeDescription(button, id, text, emphasis) {
  const description = node(app, 'p', 'optionDescription');
  description.id = id;
  button.setAttribute('aria-describedby', id);
  if (emphasis) node(description, 'strong', '', emphasis);
  description.append(document.createTextNode(text));
}
function mode(header, text, cmd, tip) {
  const b = hint(control(header, '', cmd, 'mode'), tip);
  node(b, 'span', '', text);
}
function metrics(header, entries) {
  const times = node(header, 'div', 'times');
  for (const [key, value] of entries) {
    const item = node(times, 'div');
    node(item, 'span', '', key);
    node(item, key.includes('检查') ? 'time' : 'span', 'value', value);
  }
}
function issue(parent, detail, message = '请检查连接与项目状态，确认后重试。') {
  node(parent, 'p', 'failure', message);
  if (detail && detail !== message) {
    const more = node(parent, 'details', 'diagnostic');
    node(more, 'summary', '', '详细诊断');
    node(more, 'p', '', detail);
  }
}
function browserIssue(detail) {
  return /未捕获编辑器生命周期/.test(detail)
    ? '网页编辑器识别失败。请先确认网页内容已保存，刷新项目页，再点「重新连接」。'
    : detail || '未能完成检查，请检查连接后重试。';
}
function file(parent, f, browser) {
  const ready = /^已(同步|一致)/.test(f.status),
    conflict = browser ? f.kind === 'conflict' : f.status.includes('冲突'),
    shelved = f.status === '已搁置';
  const tone =
    conflict || ['hold', 'error'].includes(f.kind)
      ? 'danger'
      : ready
        ? 'success'
        : shelved
          ? 'quiet'
          : 'warn';
  const box = node(parent, 'article', 'file ' + tone);
  const row = node(box, 'div', 'fileHead');
  const cmd = browser ? 'browserReview' : 'open';
  const title = f.local + ' ↔ ' + f.cloud + (browser ? ' · ' + f.documentId + ' · ' + f.status : '');
  const name = hint(control(row, '', shelved ? 'more' : cmd, 'fileName', 'file', f.id), title);
  node(name, 'strong', '', f.display ?? f.local);
  hint(
    control(row, '', browser ? 'browserMore' : 'more', 'moreActions', 'more', f.id),
    f.local + ' 更多操作',
  );
  if (f.cloud !== f.local) node(box, 'div', 'remoteName', '↔ ' + f.cloud).title = f.cloud;
  if (!conflict) node(box, 'div', 'fileState', browser ? f.label : f.status).title = f.status;
  if (f.differenceLines === null)
    node(box, 'div', 'fileState', '差异行数未统计 · 点击查看');
  else if (Number.isSafeInteger(f.differenceLines) && f.differenceLines >= 0)
    node(box, 'div', 'fileState', f.differenceLines + ' 行差异');
  if (f.positions.length) {
    const list = node(box, 'div', 'locations');
    f.positions.forEach((text, i) => {
      const jump = control(list, '', cmd, 'tinted jump', 'right', f.id, browser ? undefined : i);
      const body = node(jump, 'span');
      for (const line of text.split(' · ')) node(body, 'span', '', line);
      hint(jump, '比较 ' + f.local + ' ' + text);
    });
  }
}
function fileList(rows, browser = false) {
  const head = node(app, 'div', 'sectionTitle');
  node(head, 'h3', '', '文件配对');
  node(head, 'span', 'count', rows.length);
  control(head, '管理', browser ? 'browserManage' : 'manage', 'manage');
  const files = node(app, 'div', 'files');
  if (!rows.length)
    node(files, 'p', 'muted', browser ? '暂无配对。点「管理」重扫文件并选择对应关系。' : '点击管理添加配对');
  for (const f of rows) file(files, f, browser);
  control(app, '设置与恢复', 'settings', 'settings', 'gear');
}
function git(m) {
  const p = m.project,
    syncing = m.state === '同步中…';
  const tone = m.issue
    ? 'danger'
    : p.paused
      ? 'quiet'
      : syncing
        ? 'info'
        : m.warning
          ? 'danger'
          : m.state.includes('已核验')
            ? 'success'
            : 'warn';
  const status = heading(
    tone,
    m.warning && !m.issue && !p.paused && !syncing ? m.warning + ' 处冲突' : m.state,
  );
  mode(status, p.mode + ' · ' + p.minutes + ' 分钟', 'settings', p.name + ' · ' + p.id + ' · 项目设置与恢复');
  if (m.issue) issue(status, m.issue);
  control(
    status,
    p.paused ? '恢复设置' : syncing ? '同步中…' : '立即同步',
    p.paused ? 'settings' : 'sync',
    'primary wide',
    p.paused ? 'gear' : 'sync',
  ).disabled = syncing;
  control(status, '切换到浏览器连接', 'browserProject', 'wide outline switchConnection', 'link').disabled = syncing;
  metrics(status, [
    ['上次检查', p.last],
    ['下次检查', p.next],
  ]);
  if (m.issue || p.pending || m.state.includes('待核验')) control(status, '重新开始', 'restart', 'settings', 'gear');
  const priority = (f) => (f.status.includes('冲突') ? 0 : /^已(一致|同步|搁置)/.test(f.status) ? 2 : 1);
  fileList(m.files.sort((a, b) => priority(a) - priority(b)));
}

const rank = {
  hold: 0,
  error: 1,
  conflict: 2,
  first: 3,
  pull: 4,
  push: 4,
  checking: 5,
  verified: 6,
  equal: 6,
};
const label = {
  hold: '待核验 · 点击复查',
  first: '首次不同 · 请审阅',
  pull: '待接收',
  push: '待推送',
  equal: '已一致',
};
function project(b, q) {
  const rows = q.rows
    .map((r) => ({
      ...r,
      id: r.local,
      cloud: r.path,
      label: label[r.kind] ?? (r.status.startsWith('请先核对 ') ? '等待其他文件核验' : r.status),
      positions: r.kind === 'conflict' ? ['查看冲突差异'] : [],
    }))
    .sort((a, b) => rank[a.kind] - rank[b.kind]);
  // Prefer the nearest distinguishing directory for repeated basenames.
  const occurrences = new Map();
  const segmentKey = (leaf, depth, directory) => JSON.stringify([leaf, depth, directory]);
  for (const r of rows) {
    const parts = r.local.split('/').reverse();
    for (let depth = 1; depth < parts.length; depth++) {
      const key = segmentKey(parts[0], depth, parts[depth]);
      occurrences.set(key, (occurrences.get(key) ?? 0) + 1);
    }
  }
  const seen = new Map();
  for (const r of rows) {
    if ([...r.local].length <= 18) continue;
    const parts = r.local.split('/');
    const leaf = [...parts.pop()];
    const name =
      leaf.length <= 12 ? leaf.join('') : leaf.slice(0, 4).join('') + '…' + leaf.slice(-7).join('');
    const index = parts.findLastIndex(
      (part, i) => occurrences.get(segmentKey(leaf.join(''), parts.length - i, part)) === 1,
    );
    const directory = [...(parts[index] ?? parts.at(-1) ?? '')];
    const key =
      directory.length <= 5
        ? directory.join('')
        : directory.slice(0, 2).join('') + '…' + directory.slice(-2).join('');
    const short = parts.length ? key + (index === parts.length - 1 ? '/' : '/…/') + name : name;
    const duplicate = seen.get(short) ?? 0;
    seen.set(short, duplicate + 1);
    r.display = duplicate ? '(' + (duplicate + 1) + ') ' + short : short;
  }
  const count = (kind) => rows.filter((r) => r.kind === kind).length;
  const n = rows.length,
    hold = count('hold'),
    broken = count('error'),
    conflicts = count('conflict');
  const equal = count('equal'),
    pending = n - equal,
    pull = count('pull'),
    push = count('push');
  const error = b.state === '需重新检查' || b.detail.includes('未能恢复原选择');
  const [tone, title] = error
    ? ['danger', '需要重新检查']
    : hold
      ? ['danger', hold + ' 个文件待核验']
      : broken
        ? ['danger', broken + ' 个文件异常']
        : b.busy
          ? ['info', /正在|等待|复查|写入/.test(b.state) ? b.state : '处理中…']
          : conflicts
            ? ['danger', conflicts + ' 个文件冲突']
            : !n
              ? ['quiet', '尚未配对']
              : pending
                ? ['warn', pending + ' 个文件待处理']
                : q.checked
                  ? ['success', '全部一致']
                  : ['quiet', '等待检查'];
  const status = heading(tone, title);
  const source = b.source || '第三方平台';
  const identity = q.projectId ? source + ' · 项目 ID ' + q.projectId + (q.site ? ' · ' + siteLabel(q.site) : '') : '等待项目身份核验';
  if (q.configured !== false)
    mode(status, source + ' · ' + q.mode, 'browserMode', identity + ' · ' + q.mode + ' · 更改同步模式');
  else node(status, 'p', 'muted', source).title = identity;
  if (error) {
    issue(status, b.detail, browserIssue(b.detail));
    if (hold) node(status, 'p', 'failure', hold + ' 个文件的写入仍待核验，请核对后处理，勿重复发送。');
  }
  else if (b.state === '查看写前备份') node(status, 'p', 'muted', b.detail);
  if (q.canOpen === false) node(status, 'p', 'failure', '缺少自动打开接口。请在单文件模式处理。');
  if (error) control(status, '重新连接', 'browserDisconnect', 'wide outline', 'link', 'reconnect');
  if (b.source === 'Overleaf 官网')
    control(status, '切换到 Overleaf Git', 'connect', 'wide outline switchConnection', 'cloud').disabled = b.busy;
  const checkedAt = q.checked || b.previousChecked;
  const time = checkedAt
    ? new Date(checkedAt).toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit', hour12: false })
    : '—';
  const timeLabel = !q.checked && b.previousChecked ? '上次检查（重连前）' : '上次检查';
  if (!n) {
    if (checkedAt) metrics(status, [[timeLabel, time]]);
    node(
      status,
      'p',
      'muted',
      b.busy ? '请在上方列表核对文件。' : '选择要同步的文件。确认配对不会改写正文。',
    );
    control(status, '选择文件配对', 'browserManage', 'primary wide', 'link');
    if (error) control(status, '重新开始', 'restart', 'settings', 'gear');
    control(app, '设置与恢复', 'settings', 'settings', 'gear');
    return;
  }
  const preview = q.mode === '仅检查' || error || !!hold;
  control(
    status,
    b.busy ? '处理中…' : preview ? '检查全部' : '立即同步',
    preview ? 'browserCheck' : 'browserSync',
    'primary wide',
    'sync',
  );
  metrics(status, [
    [timeLabel, time],
    ['一致 / 有差异', q.checked ? equal + ' / ' + (pull + push + count('first') + conflicts) : '—'],
    ['待接收 / 待推送', q.checked ? pull + ' / ' + push : '—'],
  ]);
  if (error || hold) control(status, '重新开始', 'restart', 'settings', 'gear');
  const batch = rows.some((r) => ['pull', 'push', 'first', 'conflict'].includes(r.kind));
  if (batch || !preview) {
    const links = node(status, 'div', 'inlineActions');
    if (!preview) control(links, '检查全部', 'browserCheck');
    if (batch) control(links, '批量处理', 'browserBatch');
  }
  fileList(rows, true);
}
function browser(b) {
  if (!b.connected) {
    const top = heading('info', b.state || '等待 Chrome 连接');
    node(top, 'p', '', b.detail);
    control(top, '取消连接', 'browserDisconnect', 'wide outline');
  } else if (b.project) project(b, b.project);
  else {
    const top = heading(
      /冲突|核验|需重新检查/.test(b.state)
        ? 'danger'
        : b.busy
          ? 'info'
          : b.state === '内容已核对'
            ? 'success'
            : 'warn',
      b.state,
    );
    const info = node(top, 'p', 'muted', (b.source || '第三方平台') + ' · 单文件');
    info.title = b.remote;
    node(top, 'strong', '', b.local).title = b.local;
    if (b.file && b.local !== b.file) node(top, 'div', 'muted', '↔ ' + b.file).title = b.remote;
    if (b.state === '需重新检查') issue(top, b.detail, browserIssue(b.detail));
    else node(top, 'p', 'muted', b.detail);
    if (b.state === '需重新检查') control(top, '重新连接', 'browserDisconnect', 'wide outline', 'link', 'reconnect');
    control(top, b.busy ? '处理中…' : '检查差异', 'browserCheck', 'primary wide', 'sync');
    if (b.source === 'Overleaf 官网')
      control(top, '切换到 Overleaf Git', 'connect', 'wide outline switchConnection', 'cloud').disabled = b.busy;
    control(top, '网页 → 本地', 'browserPull', 'wide outline direction', 'down').disabled = !b.canPull;
    control(top, '本地 → 网页', 'browserPush', 'wide outline direction', 'down').disabled = !b.canPush;
    if (b.canArchive) control(top, '已人工核对，归档未决记录', 'browserArchive', 'wide');
    if (/核验|需重新检查/.test(b.state)) control(top, '重新开始', 'restart', 'settings', 'gear');
    control(app, '设置与恢复', 'settings', 'settings', 'gear');
  }
  if (b.busy) for (const button of app.querySelectorAll('button')) button.disabled = true;
}
let pendingFocus;
function restoreFocus(focus) {
  const target = [...app.querySelectorAll('button')].find((b) => b.dataset.key === focus);
  pendingFocus = target?.disabled ? focus : undefined;
  if (target && !target.disabled) target.focus({ preventScroll: true });
}
function render(m) {
  const focus = document.activeElement?.dataset.key ?? pendingFocus;
  app.replaceChildren();
  app.className = m.browser && !m.browser.passive ? 'browser' : '';
  syncFolder(m.folder, !m.folder?.invalid && (m.browser?.busy || m.state === '同步中…'));
  if (m.folder?.invalid) {
    control(app, '备份管理', 'backups', 'bindings', 'clock');
    restoreFocus(focus);
    return;
  }
  if (m.browser && !m.browser.passive) browser(m.browser);
  else if (m.project) git(m);
  else {
    app.className = 'welcome';
    const passive = m.browser?.passive ? m.browser : undefined;
    heading(m.issue ? 'warn' : 'quiet', passive?.state ||
      (m.state === '浏览器已断开' ? '连接已断开' : '连接论文项目'));
    node(app, 'p', 'muted', passive?.detail || m.issue || '打开本地文件夹，选择要同步的文本文件。');
    if (passive?.passive === 'paused')
      control(app, '重新连接', 'browserDisconnect', 'primary wide', 'link', 'reconnect');
    const browserButton = hint(
      control(app, '浏览器连接项目', 'browserProject', 'primary wide', 'link'),
      '浏览器连接项目 · 在 Chrome 连接页选择整个项目或仅当前文件',
    );
    welcomeDescription(browserButton, 'browserDescription', '用 Chrome 同步项目或单个文件，无需会员。第三方网站不保证同步成功。');
    const gitButton = hint(
      control(app, 'Overleaf Git / ZIP', 'connect', 'primary wide', 'cloud'),
      'Overleaf Git / ZIP · 连接或新建项目',
    );
    welcomeDescription(gitButton, 'gitDescription', '免费导出 ZIP，手动上传。', 'Git 同步需 Overleaf 会员。');
    if (m.state === '浏览器已断开' || m.issue) {
      const restart = control(app, '重新开始', 'restart', 'settings', 'gear');
      welcomeDescription(restart, 'restartDescription', '解除当前项目绑定并重新配对，保留备份。');
    }
  }
  if (m.project || m.browser?.connected)
    control(app, '文件传输', 'transfer', 'bindings', 'file').disabled = !!m.browser?.busy || m.state === '同步中…';
  const bindings = control(app, '管理绑定', 'bindings', 'bindings', 'gear');
  bindings.disabled = !!m.browser?.busy;
  if (app.className === 'welcome') welcomeDescription(bindings, 'bindingsDescription', '查看或解除本地文件夹与网页项目的绑定。');
  const backups = control(app, '备份管理', 'backups', 'bindings', 'clock');
  backups.disabled = !!m.browser?.busy;
  if (app.className === 'welcome') welcomeDescription(backups, 'backupsDescription', '查看、恢复或删除备份。');
  restoreFocus(focus);
}
window.addEventListener('message', ({ data }) => {
  if (data.kind === 'model') render(data);
});
api.postMessage({ kind: 'ready' });
