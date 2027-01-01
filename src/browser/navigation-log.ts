import type { Attempt } from './editor';
import { diagnosticLines } from './checks';

const reasons = {
  ready: '目标已稳定',
  waiting: '等待编辑器',
  input: '检测到用户输入',
  foreign: '出现非目标文档',
  reopen: '目标再次打开或模型被替换',
  timeout: '打开超时',
  before: '原文或文件树已变化',
  missing: '缺少按 ID 打开接口',
  rejected: '打开接口异常且未确认目标',
  wrongResult: '接口返回其他文档',
  blocked: '目标编辑状态受限',
  tab: '切换了标签页',
  script: '页面调用无结果',
  tree: '项目或清单校验失败',
  identity: '当前视图身份不符',
  readback: '切换后视图再次变化',
  save: '原稿独立下载未通过',
  source: '原稿编辑状态受限',
  idle: '未开始切换',
};
export type Reason = keyof typeof reasons;
export class NavigationError extends Error {
  constructor(readonly code: Reason) {
    super(reasons[code]);
  }
}
export type Stage =
  | '开始批次'
  | '核对清单'
  | '核对当前页'
  | '核对原稿'
  | '打开目标'
  | '复核目标'
  | '恢复原文档'
  | '写前检查'
  | '独立回读';
const allowed = (s: unknown, choices: string[]) =>
  typeof s === 'string' && choices.includes(s) ? s : '未知';
const count = (x: unknown) =>
  typeof x === 'number' && Number.isSafeInteger(x) && x >= 0 ? String(x) : '缺失';
export const resultCode = (a: Attempt): Reason => (Object.hasOwn(reasons, a.result) ? a.result : 'script');
function describe(a: Attempt) {
  const fields = ['readable', 'id', 'path', 'epoch', 'attached', 'stable'] as const;
  return [
    '打开耗时 ' + count(a.duration) + ' ms · 采样 ' + count(a.polls) + ' 次',
    '同目标 ' +
      count(a.target) +
      ' · 新打开或未标明 ' +
      count(a.newDoc) +
      ' · 重复通知 ' +
      count(a.repeat) +
      ' · 异目标 ' +
      count(a.foreign),
    '打开接口 ' +
      allowed(a.api, ['pending', 'resolved', 'rejected', 'threw', 'unused']) +
      ' · 输入 ' +
      (a.input
        ? allowed(a.input, ['keydown', 'pointerdown', 'beforeinput', 'compositionstart', 'paste', 'drop'])
        : '无'),
    fields
      .map((key) => key + ' = ' + (a[key] === true ? 'true' : a[key] === false ? 'false' : '缺失'))
      .join(' · '),
    diagnosticLines(a.flags ?? {}),
  ].join('\n');
}
// Only fixed labels and sanitized values from the site enter the panel or clipboard.
export type NavigationSummary = { navigation: string; failure?: { title: string; text: string } };
export class NavigationLog {
  private summary: NavigationSummary = { navigation: '暂无切换' };
  constructor(private publish: (summary: NavigationSummary) => void = () => {}) {}
  stage: Stage = '开始批次';
  attempt: Attempt | undefined;
  private since = performance.now();
  private seq = 0;
  private failed = false;
  start() {
    this.seq++;
    this.since = performance.now();
    this.failed = false;
    this.attempt = undefined;
    this.summary = { navigation: '暂无切换' };
    this.stage = '开始批次';
    this.record('idle');
  }
  record(reason: Reason, failed = false) {
    if (this.failed) return;
    const header =
      '批次 ' +
      this.seq +
      ' · ' +
      this.stage +
      ' · ' +
      reasons[reason] +
      ' · ' +
      Math.round(performance.now() - this.since) +
      ' ms';
    const text = [header, this.attempt ? describe(this.attempt) : '未发起打开请求'].join('\n');
    this.summary = { ...this.summary, navigation: text };
    if (failed) {
      this.failed = true;
      this.summary.failure = { title: '最近切换失败 · ' + reasons[reason], text };
    }
    this.publish(this.summary);
  }
}
