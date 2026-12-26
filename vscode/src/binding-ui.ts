import * as v from 'vscode';
import { basename } from 'node:path';
import { inspectBindings, resetBinding, type BindingInfo } from './bindings';
import { siteLabel } from '../../src/browser/site-label';

const mode = { auto: '自动双向', receive: '仅接收', preview: '仅检查' };
const modeLabel = (binding: BindingInfo) =>
  binding.kind === 'git' && binding.mode === 'receive' ? '自动接收，推送前确认' : mode[binding.mode];
const stateLabel = (binding: BindingInfo) =>
  binding.pendingSummary ? '本项目待核验' : binding.pending ? '同目录其他项目待核验'
    : binding.kind === 'browser' ? '配对已保存' : binding.paused ? '已暂停' : '未暂停';
type Item = v.QuickPickItem & { command?: 'detail' | 'reset' | 'back' | 'path' | 'reconnect'; binding?: BindingInfo };

/** 浏览已保存的记录。连接状态只由实际的工作窗口判断。 */
export async function manageBindings(
  home: string,
  root: string,
  onReleased?: (binding: BindingInfo) => Promise<void>,
  onReconnect?: (binding: BindingInfo) => Promise<void>,
  beforeRelease?: (binding: BindingInfo) => Promise<void>,
  options?: { currentOnly?: boolean; onRestart?: (binding: BindingInfo) => Promise<void> },
): Promise<void> {
  for (;;) {
    let records: BindingInfo[];
    let problems: string[];
    try {
      ({ bindings: records, problems } = await inspectBindings(home));
    } catch (error) {
      void v.window.showErrorMessage('无法读取绑定记录：' + (error instanceof Error ? error.message : String(error)));
      return;
    }
    if (options?.currentOnly && problems.length) {
      void v.window.showErrorMessage('部分绑定记录无法读取，暂不能重新开始。请检查备份后重试。');
      return;
    }
    if (options?.currentOnly) records = records.filter((binding) => binding.root === root);
    if (!records.length) {
      void v.window.showInformationMessage(problems.length
        ? '未能读取绑定记录，部分记录可能损坏。请检查备份后重试。'
        : options?.currentOnly
          ? '当前目录没有已保存的项目绑定或待核验操作。单文件临时连接可先断开，再重新配对。'
          : '没有已保存的项目绑定。断开会话不会自动解除绑定。');
      return;
    }
    records.sort((a, b) => Number(b.root === root) - Number(a.root === root));
    const choices: Item[] = records.map((binding) => ({
      label: (binding.kind === 'git' ? '$(git-branch) ' : '$(globe) ') + (basename(binding.root) || binding.root) +
        (binding.root === root ? ' · 当前目录' : ' · 其他目录'),
      description: stateLabel(binding) + ' · ' + modeLabel(binding) + ' · ' + binding.pairs.length + ' 对',
      detail: (binding.kind === 'git' ? 'Overleaf Git' : '浏览器') + ' · ' +
        siteLabel(binding.site) + ' · 项目 ' + binding.projectId + ' · ' + binding.root,
      command: 'detail',
      binding,
    }));
    if (problems.length) choices.unshift({
      label: '$(warning) 部分绑定记录无法读取',
      detail: '可浏览其余记录，修复前无法解除绑定。' + problems.join(' '),
    });
    const chosen = options?.currentOnly && records.length === 1 ? choices.find((x) => x.binding) : await v.window.showQuickPick(choices, {
      title: '管理绑定 · 选择一条已保存记录',
      placeHolder: '按目录、站点或项目 ID 搜索',
      matchOnDescription: true,
      matchOnDetail: true,
      ignoreFocusOut: true,
    });
    if (!chosen?.binding) return;
    const binding = chosen.binding;
    for (;;) {
      const details: Item[] = [
        { label: '$(info) 已保存的绑定', description: stateLabel(binding), detail: '保存记录与当前会话是两种状态。' },
        { label: '本地完整目录', description: binding.root, detail: '点击查看可换行的完整目录', command: 'path' },
        { label: '站点', description: siteLabel(binding.site) },
        { label: '项目 ID', description: binding.projectId },
        { label: '同步模式', description: modeLabel(binding) },
        ...(binding.pending && !binding.pendingSummary ? [{ label: '$(warning) 同目录其他项目有待核验操作',
          detail: '该操作将保留，请回到对应项目核对。' }] : []),
        ...(binding.branch ? [{ label: 'Git 分支', description: binding.branch }] : []),
        ...(onReconnect && root !== binding.root && !binding.pending && !problems.length
          ? [{
              label: '$(folder-opened) 换绑到当前目录',
              detail: binding.kind === 'git'
                ? '先为当前目录选择文件配对，成功前原绑定保留。'
                : '先在正确项目页重新配对，成功前原绑定保留。',
              command: 'reconnect' as const,
            }]
          : []),
        ...(problems.length ? [{ label: '$(warning) 部分绑定记录无法读取，暂不能解除', detail: problems.join(' ') }] : []),
        ...(!problems.length ? [{ label: '$(refresh) 解除绑定并重新开始',
          detail: '保留两端正文、备份和草稿，重新配对后检查差异。', command: 'reset' as const, binding }] : []),
        { label: '$(files) 文件配对 · ' + binding.pairs.length, kind: v.QuickPickItemKind.Separator },
        ...binding.pairs.map((pair) => ({
          label: pair.local,
          description: '↔ ' + pair.path + (('shelved' in pair && pair.shelved) ? ' · 已搁置' : ''),
          detail: pair.documentId && pair.documentId !== pair.path ? '网页文档 ID ' + pair.documentId : undefined,
        })),
        { label: '$(circle-slash) 已排除 · ' + binding.excluded.length, kind: v.QuickPickItemKind.Separator },
        ...binding.excluded.map((path) => ({ label: path })),
        { label: '', kind: v.QuickPickItemKind.Separator },
        { label: '$(arrow-left) 返回绑定列表', command: 'back' },
      ];
      const action = options?.currentOnly ? details.find((x) => x.command === 'reset') : await v.window.showQuickPick(details, {
        title: '绑定详情 · ' + (binding.kind === 'git' ? 'Overleaf Git' : '浏览器') + ' · ' + binding.projectId,
        placeHolder: '查看文件对应关系，或选择解除绑定',
        matchOnDescription: true,
        matchOnDetail: true,
        ignoreFocusOut: true,
      });
      if (!action || action.command === 'back') break;
      if (action.command === 'reconnect' && onReconnect && root !== binding.root &&
        !binding.pending && !problems.length) {
        try { await onReconnect(binding); }
        catch (error) {
          void v.window.showErrorMessage('无法开始换绑：' + (error instanceof Error ? error.message : String(error)));
        }
        return;
      }
      if (action.command === 'path') {
        await v.window.showInformationMessage('本地完整目录', { modal: true, detail: binding.root }, '返回');
        continue;
      }
      if (action.command === 'reset' && !problems.length) {
        const reconnect = options?.onRestart && binding.root === root ? '解除并重新连接' : undefined;
        const pending = binding.pendingSummary;
        const detail = [
          binding.kind === 'git' ? 'Overleaf Git' : '浏览器',
          '站点：' + siteLabel(binding.site),
          '项目 ID：' + binding.projectId,
          '本地目录：' + binding.root,
          '文件配对：' + binding.pairs.length + ' 对',
          ...(!binding.synthetic ? ['将重置该项目所有已保存的文件配对，包括当前没有打开的文件。'] : ['当前记录是单文件待核验操作。']),
          ...(pending ? ['本项目待核验：' + new Date(pending.time).toLocaleString() + ' · ' + pending.direction,
            ...pending.files.slice(0, 5).map((file) => '  ' + file),
            ...(pending.files.length > 5 ? ['共 ' + pending.files.length + ' 个文件，其余未列出。'] : [])]
            : ['本项目没有待核验操作。', ...(binding.pending ? ['同目录其他项目有待核验操作，将保留。'] : [])]),
          '保留两端正文、历史备份和合并草稿。重新连接后需重新配对和检查。',
          '打开中的旧对比或合并界面将失效，未保存的选择无法保留。',
          ...(pending ? ['本项目的未核验记录只归档，不会重新发送。'] : []),
          '同步依据和配对将重置。',
        ].join('\n');
        const selected = await v.window.showWarningMessage('解除绑定并重新开始？', { modal: true, detail },
          '解除绑定', ...(reconnect ? [reconnect] : []));
        if (!selected) { if (options?.currentOnly) return; continue; }
        try {
          await beforeRelease?.(binding);
          await resetBinding(home, binding);
        } catch (error) {
          void v.window.showErrorMessage('无法重新开始：' + (error instanceof Error ? error.message : String(error)));
          if (options?.currentOnly) return;
          break;
        }
        try {
          await onReleased?.(binding);
          if (selected === reconnect && options?.onRestart) {
            void v.window.showInformationMessage('旧绑定已解除。接下来重新连接，取消后可随时手动连接。');
            await options.onRestart(binding);
          } else void v.window.showInformationMessage('绑定已解除，正文和备份保留。');
        } catch (error) {
          void v.window.showErrorMessage('绑定已解除，但重新连接未完成：' +
            (error instanceof Error ? error.message : String(error)));
        }
        return;
      }
    }
  }
}
