import * as v from 'vscode';
import { projectLabel, siteLabel } from '../../src/browser/site-label';
import { join } from 'node:path';
import { writeFile, readdir } from 'node:fs/promises';
import { localFiles, sourceZip, exportSources, tex } from './local';
import { type Binding, type Pair, pair, setPairs, binding, Store, browserDir, read, withLock } from './store';
import type { Backup } from './browser/sync';
import { Remote, GitFailure, projectId, type Snapshot } from './git';
import { pairing } from './pairing';
import { assertNoNestedPairConflicts, consumeGitResetId, gitResetId, gitResetMatches, inspectBindings, listBindings, previewGitBinding, projectGuardDir, withBindingIndex, withBindingRoots, type BindingInfo } from './bindings';
import { confirmSwitch } from './switch';
import { CLOUD } from '../../src/browser/protocol';
import { FILE_TYPES, type FileType } from '../../src/shared/file-types';

export const risk = 'Git 推送可能让 Overleaf 批注和修订错位或丢失。依赖审阅功能时请改为仅检查。';
export const modes = { auto: '自动双向', receive: '自动接收，推送前确认', preview: '仅检查' };
export const tokenKey = (id: string) => 'overleafSync.token.' + id;
export async function enterToken(context: v.ExtensionContext, id: string) {
  const token = await v.window.showInputBox({
    title: 'Overleaf Git 令牌',
    password: true,
    ignoreFocusOut: true,
    prompt: '在 Overleaf 账户设置生成 Git 令牌，留空使用系统凭据。请勿粘贴账户密码。',
  });
  if (token === undefined) return false;
  if (token && /[\s\0]/.test(token)) throw new Error('令牌包含空白字符。');
  if (token) await context.secrets.store(tokenKey(id), token);
  else await context.secrets.delete(tokenKey(id));
  return true;
}
export function gitFor(store: Store, token?: string) {
  return new Remote(join(store.dir, 'repo.git'), projectId(store.id), token);
}
export async function withProgress<T>(title: string, fn: () => Promise<T>) {
  return v.window.withProgress({ location: v.ProgressLocation.Notification, title, cancellable: false }, fn);
}
export function names(s: Snapshot) {
  return [...s.files.keys()].filter((f) => /\.(?:tex|bib|md|txt|cls)$/i.test(f));
}
export function label(p: Pair) {
  return p.local + '  ↔  ' + p.cloud;
}
async function zip(root: string) {
  const paths = await localFiles(root, true);
  const approved = await v.window.showQuickPick(
    paths.map((label) => ({ label, picked: true })),
    {
      title: '创建源码 ZIP · 请核对清单，移除私密文件和编译产物',
      canPickMany: true,
      ignoreFocusOut: true,
    },
  );
  if (!approved?.length) return;
  const dest = await v.window.showSaveDialog({
    title: '保存源码包，再通过 Overleaf 网页新建项目',
    filters: { ZIP: ['zip'] },
  });
  if (!dest || dest.scheme !== 'file') return;
  const bytes = await sourceZip(
    root,
    approved.map((x) => x.label),
  );
  await writeFile(dest.fsPath, bytes, { flag: 'wx' });
  void v.window.showInformationMessage(
    '已生成源码包。通过 Overleaf 的 New Project → Upload Project 上传，再选择「连接现有项目」。',
  );
}
export async function chooseMappings(uri: v.Uri, root: string, s: Snapshot, old: Pair[] = [], project = '', types?: FileType[], existing = false, allowEmpty = false) {
  const left = await localFiles(root),
    right = names(s),
    initial = old.slice();
  if (!allowEmpty && !old.length && !existing && (!left.length || !right.length))
    throw new Error('两端均须已有支持的文本文件，才能建立配对。');
  if (!old.length && !existing) initial.push(...left.filter(
    (l) => right.includes(l) && !old.some((p) => p.local === l || p.cloud === l),
  ).map((name) => pair(name, name)));
  const selected = await pairing(uri, {
    source: 'Overleaf Git', project, locals: left,
    files: right.map((path) => ({ path, documentId: path })),
    pairs: initial.map((p) => ({ local: p.local, path: p.cloud, documentId: p.cloud })),
    excluded: [], filtered: 0, allowEmpty: allowEmpty || existing || !!old.length, canExclude: false,
    types: types ?? [...FILE_TYPES],
  });
  if (!selected) return;
  const pairs = selected.pairs.map((p) =>
    old.find((previous) => previous.local === p.local && previous.cloud === p.path)
      ?? pair(tex(p.local), tex(p.path)),
  );
  return { pairs, types: selected.types };
}
export async function connect(
  context: v.ExtensionContext,
  home: string,
  root: string,
  expected?: BindingInfo,
  restartProject?: string,
  switchProject?: string,
) {
  if (expected && (expected.kind !== 'git' || expected.site !== CLOUD))
    throw Error('请选择 Overleaf Git 绑定。');
  if ([expected, restartProject, switchProject].filter(Boolean).length > 1)
    throw Error('连接请求无效，请重新选择。');
  const action = expected || restartProject || switchProject ? '连接现有项目 · 配对本地和云端文件' : await v.window.showQuickPick(
    ['连接现有项目 · 配对本地和云端文件', '从 Overleaf 下载完整项目到当前空目录', '从本地创建源码 ZIP'],
    { title: '连接 Overleaf' },
  );
  if (!action) return;
  if (action.includes('ZIP')) {
    await zip(root);
    return;
  }
  const download = action.startsWith('从 Overleaf');
  if (download && (await readdir(root)).length)
    throw new Error('下载请使用空目录。已有文件请选择「连接现有项目」。');
  const url = switchProject ?? restartProject ?? expected?.projectId ?? await v.window.showInputBox({
    title: 'Overleaf 项目地址',
    prompt: '从 Integrations → Git 复制地址，或粘贴项目页面 URL。不要在地址中放令牌。',
    validateInput: (text) => {
      try {
        projectId(text);
        return undefined;
      } catch (e) {
        return (e as Error).message;
      }
    },
  });
  if (!url) return;
  const id = projectId(url),
    store = new Store(home, id);
  if (expected) {
    const original = (await listBindings(home)).find((record) =>
      record.kind === 'git' && record.site === expected.site && record.projectId === id &&
      record.root === expected.root && record.revision === expected.revision);
    if (!original) throw Error('选中的绑定已变化，请重新打开管理绑定。');
  }
  const prior = await store.withLock(async () => {
    const value = await store.config();
    if (expected && !(await listBindings(home)).some((record) =>
      record.kind === 'git' && record.site === expected.site && record.projectId === id &&
      record.root === expected.root && record.revision === expected.revision))
      throw Error('选中的绑定已变化，请重新打开管理绑定。');
    return value;
  });
  let switched = !!switchProject;
  // A disconnected browser can still have an uncertain write. Offer the same
  // explicit recovery flow as an active session, scoped to this project/root.
  const readRecords = async () => {
    const current = await inspectBindings(home);
    if (!current.problems.length) return current.bindings;
    // Earlier records may lack a root field. This fallback only explains a
    // block in a known directory; it can never authorize archival.
    for (const dir of [root, prior?.root].filter((value): value is string => !!value)) {
      const pending = await read<Backup>(join(browserDir(home, dir), 'pending.json')).catch(() => undefined);
      if (typeof pending?.site === 'string' && /^https:\/\/[a-z0-9.-]+$/.test(pending.site) &&
          /^[a-f0-9]{24}$/.test(pending.page?.projectId ?? ''))
        throw Error('目录 ' + dir + ' 的浏览器项目 ' + projectLabel(pending.site, pending.page.projectId) +
          ' 存在未决待核验记录，无法读取，请先检查绑定和备份。');
    }
    throw Error('存在未决待核验记录。' +
      (current.problems.find((problem) => problem.includes('目录 ')) ??
        '部分绑定或待核验记录无法读取，请先检查绑定和备份。'));
  };
  const inspected = await readRecords();
  const source = inspected.find((record) =>
    record.kind === 'browser' && record.site === CLOUD && record.projectId === id &&
    record.root === root && !!record.pendingSummary);
  if (source) {
    const otherPending = inspected.find((record) => record !== source && !!record.pendingSummary &&
      (record.root === root || (record.site === CLOUD && record.projectId === id)));
    if (otherPending) throw Error('当前目录或项目还有其他待核验操作，请先核对各自的绑定和备份。');
    if (!(await confirmSwitch(home, source))) return;
    switched = true;
  } else if (inspected.some((record) =>
    record.kind === 'browser' && record.root === root && !!record.pendingSummary)) {
    throw Error('当前目录有其他浏览器项目的待核验操作，请先核对该项目和备份。');
  }
  const resetId = await gitResetId(home, root);
  const resetMatches = !!resetId && await gitResetMatches(home, root, CLOUD, id);
  if (restartProject && prior) throw Error('项目已重新绑定，请在管理绑定中核对。');
  if (expected && (!prior || prior.root !== expected.root))
    throw Error('选中的绑定已变化，请重新打开管理绑定。');
  const browserRecords = async () => (await listBindings(home)).filter((record) =>
    record.kind === 'browser' &&
    ((record.site === CLOUD && record.projectId === id) || record.root === root || record.root === prior?.root),
  );
  const otherRecords = await browserRecords();
  const sameBrowser = otherRecords.some((record) =>
    record.site === CLOUD && record.projectId === id && record.root === root);
  const roots = [
    ...(prior && prior.root !== root ? [prior.root, root] : [root]),
    ...otherRecords.filter((record) => record.site === CLOUD && record.projectId === id).map((record) => record.root),
  ];
  const projectGuard = projectGuardDir(home, CLOUD, id);
  const browserDetail = otherRecords.length
    ? [
        '现有浏览器配对记录会保留，不会被改写，也不会自动启动。',
        ...otherRecords.slice(0, 8).map((record) =>
          siteLabel(record.site) + ' · 项目 ' + record.projectId + ' · ' + record.root + ' · ' + record.pairs.length + ' 对'),
        ...(otherRecords.length > 8 ? ['另有 ' + (otherRecords.length - 8) + ' 条浏览器记录，可在「管理绑定」查看。'] : []),
        '如其他窗口也在同步相同文件，请先核对并停止重复写入。',
      ]
    : [];
  const checkPending = async (onlyBrowserProject = false) => {
    const current = await readRecords();
    const sameDir = (a: string, b: string) => a.normalize('NFC').toLowerCase() === b.normalize('NFC').toLowerCase();
    const pending = current.find((record) => !!record.pendingSummary &&
      ((record.kind === 'browser' && ((record.site === CLOUD && record.projectId === id) ||
          roots.some((dir) => sameDir(record.root, dir)))) ||
        (!onlyBrowserProject && roots.some((dir) => sameDir(record.root, dir)))));
    if (pending) {
      const project = pending.kind === 'browser'
        ? '浏览器项目 ' + projectLabel(pending.site, pending.projectId)
        : 'Overleaf Git 项目 ' + pending.projectId;
      throw Error('目录 ' + pending.root + ' 的 ' + project + ' 存在未决记录，请回到该项目重新连接核验。');
    }
  };
  const checkOtherGit = async (pairs: readonly { local: string; shelved?: boolean }[] = prior?.root === root ? prior.pairs : []) => {
    const records = await listBindings(home);
    const other = records.find((record) =>
      record.kind === 'git' && record.root === root && record.projectId !== id && !record.paused);
    if (other)
      throw Error('当前目录已有未暂停的 Overleaf Git 项目 ' + other.projectId +
        '。可在「管理绑定」查看并解除，若存在待核验记录，请先回原项目核对。');
    assertNoNestedPairConflicts(records, root, pairs, { kind: 'git', site: CLOUD, projectId: id });
  };
  const configure = async () => {
    if (prior) {
      if (prior.root === root && !download) {
        // A different transport may have changed either side since this
        // binding was last used. Preserve mappings, not the old common text.
        if (switched || resetMatches || (sameBrowser && !prior.pending)) {
          if (prior.pending) throw Error('此 Git 项目也有待核验操作，请先核对。');
          await checkPending();
          if (!switched && !resetMatches &&
              await v.window.showWarningMessage('此项目保留了浏览器配对，先以仅检查模式连接 Git？', {
                modal: true,
                detail: '保留两种连接的配对和备份。浏览器与 Git 的上次同步依据可能不同，连接后先核对当前差异。',
              }, '仅检查并继续') !== '仅检查并继续') return;
          return withBindingIndex(home, () => withLock(projectGuard, () => withBindingRoots(home, roots, () => store.withLock(async () => {
            await checkPending();
            await checkOtherGit();
            if (JSON.stringify(await browserRecords()) !== JSON.stringify(otherRecords) ||
                JSON.stringify(await store.config()) !== JSON.stringify(prior) ||
                await gitResetId(home, root) !== resetId ||
                (!!resetId && await gitResetMatches(home, root, CLOUD, id)) !== resetMatches)
              throw Error('绑定或待核验状态已变化，请重新连接。');
            const fresh = { ...previewGitBinding(prior), paused: false };
            await store.save(fresh);
            if (resetId && resetMatches) await consumeGitResetId(home, root, resetId).catch(() => undefined);
            return fresh;
          }))));
        }
        await checkPending(true);
        if (!prior.paused) return prior;
        const choice = await v.window.showWarningMessage(
          '此项目在当前目录已暂停。是否恢复同步？',
          { modal: true, detail: [
            'Overleaf 官网 · Git · 项目 ' + id,
            '当前目录 ' + root,
            '原模式 ' + modes[prior.mode] + ' · ' + prior.pairs.length + ' 对文件',
            ...(prior.pending ? ['存在 Git 未决记录。恢复后将先检查该记录，不能跳过核验。'] : []),
            '恢复后按原模式检查，保持暂停则保留现状。',
          ].join('\n') },
          '恢复同步', '保持暂停',
        );
        if (!choice) return;
        if (choice === '保持暂停') return prior;
        if (choice !== '恢复同步') return;
        await checkPending(true);
        return withBindingIndex(home, () => withLock(projectGuard, () => withBindingRoots(home, roots, () => store.withLock(async () => {
          await checkPending(true);
          await checkOtherGit();
          if (JSON.stringify(await browserRecords()) !== JSON.stringify(otherRecords))
            throw Error('浏览器配对记录已变化，请重新连接并核对。');
          if (JSON.stringify(await store.config()) !== JSON.stringify(prior))
            throw Error('项目记录已变化，请重新连接。');
          const resumed = { ...prior, paused: false };
          await store.save(resumed);
          return resumed;
        }))));
      }
      if (prior.pending) throw Error(
        '原目录 ' + prior.root + ' 的 Overleaf Git 项目存在未决记录，请回到原目录重新连接并核验，再换绑。'
      );
      await checkPending();
      await checkOtherGit();
      if (
        (await v.window.showWarningMessage(
          '将 Overleaf Git 项目换绑到当前文件夹？',
          { modal: true, detail: [
            '站点 ' + CLOUD + ' · 项目 ' + id,
            '原目录 ' + prior.root,
            '当前目录 ' + root,
            '原模式 ' + modes[prior.mode] + ' · ' + (prior.paused ? '已暂停' : '未暂停') + ' · ' + prior.pairs.length + ' 对',
            ...prior.pairs.slice(0, 8).map(label),
            ...(prior.pairs.length > 8 ? ['另有 ' + (prior.pairs.length - 8) + ' 对，可在「管理绑定」查看完整清单。'] : []),
            '旧配对会在新配对最终确认后替换，原目录文件和已有备份保留。',
            '新绑定默认仅检查。旧目录的其他窗口发现换绑后将停止定时同步。',
            ...browserDetail,
          ].join('\n') },
          '继续选择新配对',
        )) !== '继续选择新配对'
      )
        return;
    } else {
      await checkPending();
      await checkOtherGit();
      if (!switched && browserDetail.length &&
          (await v.window.showWarningMessage('当前项目或目录已有浏览器配对记录。', {
            modal: true, detail: browserDetail.join('\n'),
          }, '继续连接 Git')) !== '继续连接 Git') return;
    }
    const get = async () => {
      const git = gitFor(store, await context.secrets.get(tokenKey(id)));
      return withProgress('读取 Overleaf 项目', async () => ({
        git,
        s: await withBindingRoots(home, roots, () => store.withLock(async () => {
          await checkPending();
          if (JSON.stringify(await store.config()) !== JSON.stringify(prior)) throw Error('项目记录已变化，请重新连接。');
          return git.fetch();
        })),
      }));
    };
    const result = await get().catch(async (e) => {
      if (!(e instanceof GitFailure) || e.kind !== 'auth') throw e;
      if (await enterToken(context, id)) return get();
    });
    if (!result) return;
    if (download) {
      const list = [root, ...[...result.s.files.keys()].slice(0, 12), result.s.files.size > 12 ? '…' : ''];
      if (
        (await v.window.showInformationMessage(
          '下载 ' + result.s.files.size + ' 个文件到当前空目录？',
          { modal: true, detail: list.join('\n') },
          '下载',
        )) !== '下载'
      )
        return;
      await withBindingRoots(home, roots, () => store.withLock(async () => {
        await checkPending();
        if (JSON.stringify(await store.config()) !== JSON.stringify(prior)) throw Error('项目记录已变化，请重新连接。');
        if ((await readdir(root)).length) throw Error('目标目录已变化，请重新连接。');
        await withProgress('导出完整项目', () => exportSources(result.git, result.s, root));
      }));
    }
    const selection = await chooseMappings(context.extensionUri, root, result.s, [], id, undefined, false, true);
    if (!selection) return;
    const { pairs, types } = selection;
    const b = binding(id, root);
    b.branch = result.s.branch;
    setPairs(b, pairs);
    b.types = types;
    const restarting = !!resetId || !!restartProject || switched || sameBrowser;
    const mode = restarting || !pairs.length ? { key: 'preview' as const, label: modes.preview } : await v.window.showQuickPick(
      (prior ? (['preview', 'receive', 'auto'] as Binding['mode'][]) : Object.keys(modes) as Binding['mode'][]).map((key) => ({
        key,
        label: modes[key],
        description: prior ? (key === 'preview' ? '默认 · 先核对换绑后的文件' : '') : key === 'auto' ? '默认 · 无冲突时自动写入两端' : '',
      })),
      { title: '选择本项目同步模式 · 之后可单独修改', ignoreFocusOut: true },
    );
    if (!mode) return;
    b.mode = mode.key;
    const detail = [
      root,
      'Overleaf · ' + id + ' · ' + result.s.branch,
      ...(prior ? ['原目录 ' + prior.root + ' · 新目录 ' + root] : []),
      mode.label + ' · 每 5 分钟',
      ...(restarting ? ['重新开始后先检查差异，稍后可更改同步模式。'] : []),
      ...pairs.slice(0, 8).map(label),
      ...browserDetail,
      risk,
    ].join('\n');
    if (
      (await v.window.showWarningMessage(
        pairs.length ? (prior ? '确认换绑 ' : '确认连接 ') + pairs.length + ' 对文件并立即检查？'
          : (prior ? '确认换绑并暂不配对文本文件？' : '确认连接并暂不配对文本文件？'),
        { modal: true, detail },
        prior ? '确认换绑' : '连接',
      )) !== (prior ? '确认换绑' : '连接')
    )
      return;
    const latest = await withProgress('复核 Overleaf 项目', () =>
      withBindingRoots(home, roots, () => store.withLock(async () => {
        await checkPending();
        if (JSON.stringify(await store.config()) !== JSON.stringify(prior))
          throw Error('项目记录已变化，请重新连接。');
        return result.git.fetch();
      })),
    );
    if (latest.head !== result.s.head || pairs.some((p) => !names(latest).includes(p.cloud)))
      throw Error('远端文件清单已变化，请重新配对。');
    await withBindingIndex(home, () => withLock(projectGuard, () => withBindingRoots(home, roots, () => store.withLock(async () => {
      await checkPending();
      await checkOtherGit(pairs);
      if (await gitResetId(home, root) !== resetId)
        throw Error('项目重新开始状态已变化，请重新连接。');
      if (JSON.stringify(await store.config()) !== JSON.stringify(prior))
        throw Error('项目记录已变化，请重新连接。');
      if (JSON.stringify(await browserRecords()) !== JSON.stringify(otherRecords))
        throw Error('浏览器配对记录已变化，请重新连接并核对。');
      const locals = await localFiles(root);
      if (pairs.some((p) => !locals.includes(p.local)))
        throw Error('本地文件清单已变化，请重新配对。');
      if (await result.git.fetchedHead() !== latest.head)
        throw Error('本地 Git 快照已变化，请重新配对。');
      await store.save(b);
      // Failure to retire the marker only keeps a later connection in the
      // conservative preview mode; it must not make a saved binding vanish.
      if (resetId && resetMatches) await consumeGitResetId(home, root, resetId).catch(() => undefined);
    }))));
    return b;
  };
  return configure();
}
