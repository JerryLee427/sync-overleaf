import * as v from 'vscode';
import { archiveForSwitch, type BindingInfo } from './bindings';
import { siteLabel } from '../../src/browser/site-label';

/**
 * The operation remains an uncertain historical record after this confirmation.
 * The caller must supply the selected record from inspectBindings, not a
 * directory-wide pending flag.
 */
export async function confirmSwitch(
  home: string,
  source: BindingInfo,
  stillCurrent: () => boolean = () => true,
  onReview?: () => Promise<unknown>,
  contextNote?: string,
): Promise<boolean> {
  const pending = source.pendingSummary;
  if (!pending || !source.pendingRevision)
    throw Error('无法确定待核验操作属于该项目，请在管理绑定中检查。');
  const archive = '归档未决记录并切换连接方式';
  const review = '返回原连接核验';
  const result = await v.window.showWarningMessage('上次同步结果仍待核验', {
    modal: true,
    detail: [
      (source.kind === 'git' ? 'Overleaf Git' : '浏览器') + ' · ' + siteLabel(source.site),
      '项目 ID：' + source.projectId,
      '本地目录：' + source.root,
      ...(contextNote ? [contextNote] : []),
      '上次操作：' + new Date(pending.time).toLocaleString() + ' · ' + pending.direction,
      ...pending.files.slice(0, 5).map((file) => '  ' + file),
      ...(pending.files.length > 5 ? ['共 ' + pending.files.length + ' 个文件，其余未列出。'] : []),
      '上次写入的结果未知。归档不会撤回已到达网页的内容，也不会重发。',
      '原配对、两端正文、备份和已保存草稿会保留。切换后先检查差异，由你决定如何处理。',
      '确认归档后，即使取消新连接，未决记录也仍会保留在归档中。',
    ].join('\n'),
  }, review, archive);
  if (result === review) {
    if (!stillCurrent()) throw Error('连接已变化，请重新检查后再核验。');
    if (onReview) await onReview();
    else void v.window.showInformationMessage('请在原目录重新连接原项目，打开待核验文件核对两端。也可在侧栏「备份管理」查看写前备份。');
    return false;
  }
  if (result !== archive) return false;
  if (!stillCurrent()) throw Error('连接已变化，请重新检查后再切换。');
  await archiveForSwitch(home, source);
  void v.window.showInformationMessage('未决记录已归档，结果仍为未知。接下来可连接并检查差异。');
  return true;
}
