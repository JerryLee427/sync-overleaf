import { execFile } from 'node:child_process';
import { mkdir } from 'node:fs/promises';
import { isAbsolute, join } from 'node:path';
import { safePath, tex, uniquePaths } from './local';

export type Tree = Map<string, { oid: string; mode: string }>;
export type Snapshot = { head: string; branch: string; files: Tree };
export function projectId(input: string): string {
  const m =
    /^(?:https:\/\/(?:(?:git@)?git\.overleaf\.com\/|(?:www\.)?overleaf\.com\/project\/))?([a-f0-9]{24})(?:\.git)?\/?$/i.exec(
      input.trim(),
    );
  if (!m) throw new Error('请输入 Overleaf 项目链接、Git 地址或项目 ID，地址中不能包含令牌。');
  return m[1]!.toLowerCase();
}

export class GitFailure extends Error {
  constructor(
    readonly kind: 'auth' | 'offline' | 'rejected' | 'limited' | 'other',
    message: string,
  ) {
    super(message);
  }
}
function failure(msg: string, op: string) {
  if (/429|too many requests|rate limit/i.test(msg))
    return new GitFailure('limited', 'Overleaf 限流，将延长检查间隔。');
  if (
    /authentication|credentials|401|403|askpass|password|permission denied|repository .*not found/i.test(msg)
  )
    return new GitFailure('auth', '无法访问项目。请检查项目权限和 Overleaf Git 令牌。');
  if (/non-fast-forward|fetch first|rejected|failed to push some refs|stale info/i.test(msg))
    return new GitFailure('rejected', '云端版本发生变化或拒绝了推送，请重新检查。');
  if (/resolve host|connect|timed out|timeout|reset by peer|hung up|network|ECONN/i.test(msg))
    return new GitFailure('offline', '无法连接 Overleaf，稍后重试。');
  return new GitFailure('other', 'Git 操作失败（' + op + '）。请核对 Git 安装、凭据、项目权限及磁盘空间。');
}

export class Remote {
  private readonly url: string;
  private branch?: string;
  constructor(
    readonly dir: string,
    project: string,
    private readonly token?: string,
  ) {
    // Local transports are only constructed by the test harness. UI accepts project IDs only.
    this.url = isAbsolute(project) && !token ? project : 'https://git@git.overleaf.com/' + projectId(project);
  }
  private async git(args: string[], input?: Buffer): Promise<Buffer> {
    const net = ['fetch', 'push', 'ls-remote'].includes(args[0]!);
    const env: NodeJS.ProcessEnv = {};
    for (const [key, val] of Object.entries(process.env))
      if (!/^(?:GIT_|VSCODE_GIT_|SSH_ASKPASS)/i.test(key)) env[key] = val;
    Object.assign(env, {
      LC_ALL: 'C',
      GIT_TERMINAL_PROMPT: '0',
      GIT_CONFIG_NOSYSTEM: '1',
      GIT_CONFIG_GLOBAL: process.platform === 'win32' ? 'NUL' : '/dev/null',
      GIT_AUTHOR_NAME: 'Overleaf File Sync',
      GIT_COMMITTER_NAME: 'Overleaf File Sync',
      GIT_AUTHOR_EMAIL: 'sync@localhost',
      GIT_COMMITTER_EMAIL: 'sync@localhost',
      GIT_ALLOW_PROTOCOL: isAbsolute(this.url) ? 'file' : 'https',
    });
    const opts = [
      '-c',
      'core.hooksPath=disabled-hooks',
      '-c',
      'http.followRedirects=false',
      '-c',
      'maintenance.auto=false',
    ];
    if (net && this.token) {
      env.OVERLEAF_SYNC_TOKEN = this.token;
      // The helper reads a process-local value. No credentials in URLs, argv, files or diagnostics.
      opts.push(
        '-c',
        'credential.helper=!f() { if test "$1" = get; then printf "password=%s\\n" "$OVERLEAF_SYNC_TOKEN"; fi; }; f',
      );
    } else if (net && process.platform === 'darwin' && !isAbsolute(this.url))
      opts.push('-c', 'credential.helper=osxkeychain');
    return new Promise<Buffer>((resolve, reject) => {
      const child = execFile(
        'git',
        [...opts, ...args],
        {
          cwd: this.dir,
          env,
          encoding: 'buffer',
          timeout: 60000,
          maxBuffer: 105 * 1024 * 1024,
          windowsHide: true,
        },
        (err, stdout, stderr) => {
          if (err) reject(failure(err.killed ? 'timeout' : stderr.toString(), args[0]!));
          else resolve(stdout);
        },
      );
      child.stdin?.on('error', () => {}).end(input);
    });
  }
  private async string(...args: string[]) {
    return (await this.git(args)).toString().trim();
  }
  async fetch(): Promise<Snapshot> {
    await mkdir(this.dir, { recursive: true, mode: 0o700 });
    if (!this.branch) {
      await this.git(['init', '--bare', '--quiet']);
      const result = await this.string('ls-remote', '--symref', this.url, 'HEAD');
      const ref = /^ref: refs\/heads\/(main|master)\s+HEAD$/m.exec(result);
      if (!ref) throw new Error('未发现受支持的 Overleaf 默认分支。');
      this.branch = ref[1]!;
    }
    await this.git(['fetch', '--quiet', '--no-tags', this.url, 'refs/heads/' + this.branch]);
    const head = await this.string('rev-parse', '--verify', 'FETCH_HEAD^{commit}');
    const raw = await this.git(['ls-tree', '-rz', head]);
    const files: Tree = new Map();
    for (const line of new TextDecoder('utf-8', { fatal: true }).decode(raw).split('\0')) {
      if (!line) continue;
      const m = /^(100644|100755) blob ([0-9a-f]+)\t(.+)$/.exec(line);
      if (!m) throw new Error('云端包含链接、子模块或不支持的文件名。');
      const name = safePath(m[3]!);
      files.set(name, { mode: m[1]!, oid: m[2]! });
    }
    uniquePaths([...files.keys()]);
    return { head, branch: this.branch, files };
  }
  /** Read the snapshot already fetched locally without contacting the server. */
  async fetchedHead() {
    return this.string('rev-parse', '--verify', 'FETCH_HEAD^{commit}');
  }
  async read(s: Snapshot, path: string) {
    const file = s.files.get(path);
    if (!file) throw new Error('云端文件缺失。');
    return this.git(['cat-file', 'blob', file.oid]);
  }
  async prepare(s: Snapshot, edits: Map<string, Buffer>) {
    if (!edits.size) throw new Error('拒绝空提交。');
    await this.git(['read-tree', s.head]);
    const records: string[] = [];
    for (const [name, bytes] of edits) {
      const f = s.files.get(tex(name));
      if (!f) throw new Error('只能修改已有文件。');
      const oid = (await this.git(['hash-object', '-w', '--stdin'], bytes)).toString().trim();
      records.push(f.mode + ' ' + oid + '\t' + name + '\0');
    }
    await this.git(['update-index', '-z', '--index-info'], Buffer.from(records.join('')));
    const tree = await this.string('write-tree');
    const changed = (await this.git(['diff-tree', '-r', '--no-commit-id', '--name-only', '-z', s.head, tree]))
      .toString()
      .split('\0')
      .filter(Boolean);
    if (changed.length !== edits.size || changed.some((p) => !edits.has(p)))
      throw new Error('Git 变更路径与配对清单不一致，已停止。');
    return this.string('commit-tree', tree, '-p', s.head, '-m', 'Sync paired LaTeX documents');
  }
  /** Prepare one ordinary project file without changing any other tree entry. */
  async prepareAsset(s: Snapshot, path: string, bytes: Buffer) {
    safePath(path);
    uniquePaths([...s.files.keys()].filter((name) => name !== path).concat(path));
    await this.git(['read-tree', s.head]);
    const oid = (await this.git(['hash-object', '-w', '--stdin'], bytes)).toString().trim();
    const mode = s.files.get(path)?.mode ?? '100644';
    await this.git(['update-index', '-z', '--index-info'], Buffer.from(mode + ' ' + oid + '\t' + path + '\0'));
    const tree = await this.string('write-tree');
    const changed = (await this.git(['diff-tree', '-r', '--no-commit-id', '--name-only', '-z', s.head, tree]))
      .toString().split('\0').filter(Boolean);
    if (changed.length !== 1 || changed[0] !== path)
      throw new Error('Git 文件变更与确认清单不一致，已停止。');
    return this.string('commit-tree', tree, '-p', s.head, '-m', 'Transfer selected project file');
  }
  async push(snapshot: Snapshot, commit: string) {
    await this.git(['push', '--porcelain', this.url, commit + ':refs/heads/' + snapshot.branch]);
  }
  async wasAccepted(commit: string, head: string) {
    if (!/^[a-f0-9]{40,64}$/.test(commit)) throw new Error('任务记录损坏。');
    return (await this.string('merge-base', commit, head)) === commit;
  }
}
