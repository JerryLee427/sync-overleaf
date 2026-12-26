import { randomUUID } from 'node:crypto';
import { dirname, join } from 'node:path';
import { CLOUD } from '../../src/browser/protocol';
import { projectGuardDir } from './bindings';
import { reconcileText } from '../../src/core/merge';
import type { DecodedText } from '../../src/core/text';
import { decode, encode, missing, readLocal, replace, sha, type Dirty } from './local';
import { GitFailure, Remote, type Snapshot } from './git';
import { bindingGeneration, type Binding, type Journal, type Pair, Store, withLock } from './store';
import { enabledFile } from '../../src/shared/file-types';

export interface Review {
  id: string;
  draftId?: string;
  fingerprint: string;
  local: string;
  remote: string;
  base?: string;
  target?: string;
}
export interface Row {
  pair: Pair;
  status: string;
  review?: Review;
}
export interface Choice {
  id: string;
  fingerprint: string;
  text: string;
}
export interface Run {
  inspect?: boolean;
  choice?: Choice;
  active?: () => boolean;
}
export interface Report {
  rows: Row[];
  head: string;
  pushed?: string;
  count: number;
}
export function fingerprint(pair: Pair, l: DecodedText, r: DecodedText) {
  return sha(JSON.stringify([pair.id, pair.local, pair.cloud, pair.base, l.rawText, r.rawText,
    ...(pair.draftId ? [pair.draftId] : [])]));
}
function verify(pair: Pair, text: string, s: Snapshot) {
  pair.base = text;
  pair.revision = s.head;
  pair.verified = Date.now();
  delete pair.hold;
}
function decide(p: Pair, l: DecodedText, r: DecodedText, run: Run): Row {
  const local = l.text,
    remote = r.text,
    base = p.base;
  const review: Review = { id: p.id, ...(p.draftId ? { draftId: p.draftId } : {}),
    local, remote, base, fingerprint: fingerprint(p, l, r) };
  const row = (status: string, target?: string): Row => ({ pair: p, status, review: { ...review, target } });
  if (run.choice?.id === p.id) {
    if (run.choice.fingerprint !== review.fingerprint)
      throw new Error('审阅期间稿件已变化。已保留草稿，请重新比较后提交。');
    return row('已裁定', run.choice.text);
  }
  if (local === remote) return row('已一致', local);
  if (p.hold) return row(p.hold);
  if (base === undefined) return row('首次待对齐');
  const plan = reconcileText({ base, local, remote });
  if (!plan.ok) return row('冲突 · 请审阅');
  const a = plan.value;
  return row(a.writeRemote ? (a.writeLocal ? '双向合并' : '待推送') : '待接收', a.target);
}

export class Engine {
  constructor(
    readonly store: Store,
    readonly git: Remote,
    private readonly dirty: Dirty = () => false,
    private readonly root?: string,
    private readonly expectedGeneration?: string,
  ) {}
  // Re-read the remote tree and recalculate once. Never resend the old commit or an old review.
  async synchronize(run: Run = {}): Promise<Report> {
    try {
      return await this.run(run);
    } catch (e) {
      if (
        !(e instanceof GitFailure) ||
        e.kind !== 'rejected' ||
        run.choice ||
        run.inspect ||
        run.active?.() === false
      )
        throw e;
      return this.run(run);
    }
  }
  private async finish(b: Binding, s: Snapshot, run: Run) {
    const pending = b.pending!;
    const accepted =
      pending.commit && pending.head !== s.head
        ? await this.git.wasAccepted(pending.commit, s.head).catch(() => undefined)
        : false;
    // A rejected push invalidates the whole batch, including any receive-only steps.
    const receipt = pending.commit
      ? await Promise.all(
          pending.steps
            .filter((t) => decode(Buffer.from(t.beforeRemote)).text !== t.target)
            .map(
              async (t) => s.files.has(t.cloud) && decode(await this.git.read(s, t.cloud)).text === t.target,
            ),
        )
      : [];
    if (pending.commit && !accepted && !receipt.every(Boolean)) {
      if (accepted === undefined) throw new Error('无法核实上次推送，暂停写入并保留待确认记录。');
      delete b.pending;
      await this.store.save(b);
      return;
    }
    for (const t of pending.steps) {
      const p = b.pairs.find((p) => p.id === t.id)!;
      if (!s.files.has(p.cloud)) {
        p.hold = '云端文件缺失 · 等待复核';
        continue;
      }
      const r = decode(await this.git.read(s, p.cloud)).text;
      if (r !== t.target) {
        p.hold = '提交后云端又有修改 · 请审阅';
        continue;
      }
      const file = join(b.root, p.local);
      let l;
      try {
        l = await readLocal(b.root, p.local);
      } catch (e) {
        if (!missing(e)) throw e;
        p.hold = '本地文件缺失 · 等待复核';
        continue;
      }
      if (l.text !== t.target) {
        if (!pending.manual && b.mode !== pending.mode) {
          p.hold = '项目设置已变化 · 请审阅';
          continue;
        }
        if (this.dirty(file) || l.rawText !== t.beforeLocal || run.active?.() === false) {
          p.hold = '写回前本地变化 · 请审阅';
          continue;
        }
        await replace(b.root, p.local, l, t.target, (f) => this.dirty(f) || run.active?.() === false);
      }
      const end = await readLocal(b.root, p.local);
      if (end.text !== t.target || this.dirty(file)) {
        p.hold = '本地版本已变 · 请审阅';
        continue;
      }
      verify(p, t.target, s);
    }
    delete b.pending;
    await this.store.save(b);
  }
  async run(run: Run = {}): Promise<Report> {
    const execute = () => this.store.withLock(async () => {
      const b = await this.store.config();
      if (!b) throw new Error('请先连接项目。');
      if (this.root && b.root !== this.root) throw new Error('项目的本地绑定已发生变化。');
      if (this.expectedGeneration !== undefined && bindingGeneration(b) !== this.expectedGeneration)
        throw new Error('项目绑定已重新开始，请在当前窗口重新连接。');
      if (b.paused && !run.inspect) throw new Error('项目已暂停。');
      if (run.choice && !b.pairs.some((p) => p.id === run.choice!.id && !p.shelved))
        throw new Error('配对已改变。');
      try {
        const s = await this.git.fetch();
        if (b.branch && s.branch !== b.branch) throw new Error('云端默认分支变化，请重新核对项目。');
        b.branch = s.branch;
        if (b.pending) {
          if (run.inspect || b.paused || run.active?.() === false)
            throw new Error('上次同步尚待核对，请先恢复并立即同步。');
          await this.finish(b, s, run);
        }
        const result = await this.plan(b, s, run);
        if (!run.inspect) {
          b.checked = Date.now();
          delete b.failures;
          delete b.nextAttempt;
          delete b.needsAuth;
          await this.store.save(b);
          await this.store.log(
            '检查 ' + result.rows.length + ' 对 · 更新 ' + result.count + ' 对 · ' + result.head.slice(0, 10),
          );
        }
        return result;
      } catch (e) {
        if (!run.inspect) {
          b.failures = (b.failures ?? 0) + 1;
          if (e instanceof GitFailure && e.kind === 'auth') b.needsAuth = true;
          if (e instanceof GitFailure && e.kind === 'rejected' && b.failures >= 3) b.paused = true;
          b.nextAttempt =
            Date.now() +
            (e instanceof GitFailure && e.kind === 'limited' ? 600000 : 30000) *
              Math.pow(2, Math.min(5, b.failures - 1));
          await this.store.save(b);
          await this.store.log('未完成 · ' + (e instanceof GitFailure ? e.kind : '需复核'));
        }
        throw e;
      }
    });
    const projectGuard = projectGuardDir(dirname(this.store.dir), CLOUD, this.store.id);
    return withLock(projectGuard, () => this.root ? this.store.withWorkspace(this.root, execute) : execute());
  }
  private async plan(b: Binding, s: Snapshot, run: Run): Promise<Report> {
    const rows: Row[] = [],
      updates = new Map<string, Buffer>();
    const job: Journal = {
      id: randomUUID(),
      time: Date.now(),
      head: s.head,
      root: b.root,
      steps: [],
      mode: b.mode,
      manual: !!run.choice,
    };
    for (const p of b.pairs) {
      const selected = run.choice?.id === p.id;
      const skip = (status: string) => {
        if (selected) throw new Error(status);
        rows.push({ pair: p, status });
      };
      if (!enabledFile(p.local, b.types) || !enabledFile(p.cloud, b.types)) {
        skip('已暂停 · 文件类型未启用');
        continue;
      }
      if (p.shelved) {
        skip('已搁置');
        continue;
      }
      if (!s.files.has(p.cloud)) {
        skip('云端缺失 · 可搁置');
        continue;
      }
      if (this.dirty(join(b.root, p.local))) {
        skip('等待保存');
        continue;
      }
      let l: DecodedText, r: DecodedText;
      try {
        l = await readLocal(b.root, p.local);
        r = decode(await this.git.read(s, p.cloud));
      } catch (e) {
        skip(missing(e) ? '本地缺失 · 可搁置' : '无法读取 · 请核对文件和编码');
        continue;
      }
      const row = decide(p, l, r, run);
      rows.push(row);
      const target = row.review?.target;
      if (target === undefined || run.inspect || (run.choice && !selected)) continue;
      if (l.text === target && r.text === target) {
        verify(p, target, s);
        row.status = '已一致';
        continue;
      }
      if (!selected && (b.mode === 'preview' || (b.mode === 'receive' && r.text !== target))) {
        row.status += ' · 待确认';
        continue;
      }
      encode(target, l);
      if (r.text !== target) updates.set(p.cloud, encode(target, r));
      job.steps.push({
        id: p.id,
        local: p.local,
        cloud: p.cloud,
        beforeLocal: l.rawText,
        beforeRemote: r.rawText,
        target,
      });
    }
    const report: Report = { rows, head: s.head, count: 0 };
    if (!job.steps.length) return report;
    if (updates.size) job.commit = await this.git.prepare(s, updates);
    await this.store.archive(job);
    b.pending = job;
    await this.store.save(b);
    const stillValid = async () => {
      for (const t of job.steps) {
        if ((await readLocal(b.root, t.local)).rawText !== t.beforeLocal || this.dirty(join(b.root, t.local)))
          return false;
      }
      return run.active?.() !== false;
    };
    let ready = false;
    try {
      ready = await stillValid();
    } finally {
      if (!ready) {
        delete b.pending;
        await this.store.save(b);
      }
    }
    if (!ready) throw new Error('本地版本变化或任务暂停，已取消旧计划。');
    if (job.commit) {
      await this.git.push(s, job.commit);
      report.pushed = job.commit;
    }
    // Read the server, not a local tracking ref. If the outcome is uncertain leave the journal intact.
    const after = await this.git.fetch();
    report.head = after.head;
    await this.finish(b, after, run);
    for (const row of rows) {
      const t = job.steps.find((t) => t.id === row.pair.id);
      if (!t) continue;
      if (row.pair.hold || row.pair.base !== t.target || row.pair.revision !== after.head) {
        row.status = row.pair.hold ?? '待重新检查';
        delete row.review;
        continue;
      }
      row.status = '已同步';
      delete row.review;
      report.count++;
    }
    return report;
  }
}
