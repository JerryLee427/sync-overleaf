import { test, expect } from 'vitest';
import { build } from 'esbuild';
import { createRequire } from 'node:module';

test('binding management confirms restart, preserves cancellation and supports transfer', async () => {
  const bundle = await build({
    entryPoints: ['src/binding-ui.ts'], bundle: true, write: false, platform: 'node', format: 'cjs',
    plugins: [{
      name: 'test-bindings',
      setup(builder) {
        builder.onResolve({ filter: /^vscode$/ }, () => ({ path: 'vscode', namespace: 'mock' }));
        builder.onResolve({ filter: /^\.\/bindings$/ }, () => ({ path: 'bindings', namespace: 'mock' }));
        builder.onLoad({ filter: /vscode/, namespace: 'mock' }, () => ({ contents: 'module.exports=globalThis.__bindingVscode', loader: 'js' }));
        builder.onLoad({ filter: /bindings/, namespace: 'mock' }, () => ({ contents: 'module.exports=globalThis.__bindingStore', loader: 'js' }));
      },
    }],
  });
  const module = { exports: {} };
  const binding = {
    kind: 'browser', site: 'https://latex.example.org', projectId: 'a'.repeat(24),
    root: '/work/paper', mode: 'preview', paused: false, pending: false,
    pairs: [{ local: 'main.tex', path: 'main.tex', documentId: 'b'.repeat(24) }],
    excluded: ['notes.tex'], revision: '1',
  };
  let records = [binding], stages = [], prompts = [], releases = [], callbacks = [], problems = [], reconnects = [], errors = [], notices = [], resettingError;
  globalThis.__bindingStore = {
    inspectBindings: async () => ({ bindings: records, problems }),
    resetBinding: async (_, item) => { if (resettingError) throw Error(resettingError); releases.push(item); records = []; },
  };
  globalThis.__bindingVscode = {
    QuickPickItemKind: { Separator: -1 },
    window: {
      showQuickPick: async (choices) => {
        prompts.push(choices);
        const next = stages.shift();
        if (next === 'detail') return choices.find((x) => x.command === 'detail');
        if (next === 'detail-git') return choices.find((x) => x.command === 'detail' && x.binding.kind === 'git');
        if (next === 'release') return choices.find((x) => x.command === 'reset');
        if (next === 'reconnect') return choices.find((x) => x.command === 'reconnect');
        return undefined;
      },
      showWarningMessage: async (title, options) => {
        notices.push({ title, detail: options.detail });
        const next = stages.shift();
        return next === 'confirm' ? '解除绑定' : next === 'restart' ? '解除并重新连接' : undefined;
      },
      showInformationMessage: () => {}, showErrorMessage: (e) => { errors.push(e); },
    },
  };
  try {
    new Function('module', 'exports', 'require', bundle.outputFiles[0].text)(module, module.exports, createRequire(import.meta.url));
    stages = ['detail', 'release', 'cancel'];
    await module.exports.manageBindings('/tmp/home', '/work/paper', async (b) => callbacks.push(b));
    expect(releases).toHaveLength(0);
    expect(callbacks).toHaveLength(0);
    expect(prompts[1].some((x) => x.label === 'main.tex' && x.description === '↔ main.tex')).toBe(true);
    expect(prompts[1].some((x) => x.label === 'notes.tex')).toBe(true);
    prompts = [];
    stages = ['detail', 'release', 'confirm'];
    await module.exports.manageBindings('/tmp/home', '/work/paper', async (b) => callbacks.push(b));
    expect(releases).toEqual([binding]);
    expect(callbacks).toEqual([binding]);
    records = [{ ...binding, pending: true }];
    prompts = [];
    stages = ['detail'];
    await module.exports.manageBindings('/tmp/home', '/work/paper');
    expect(prompts[1].some((x) => x.command === 'reset')).toBe(true);
    expect(prompts[1].some((x) => x.label.includes('同目录其他项目有待核验操作'))).toBe(true);
    records = [{ ...binding, pending: true }]; stages = ['cancel']; prompts = []; notices = [];
    await module.exports.manageBindings('/tmp/home', '/work/paper', undefined, undefined, undefined,
      { currentOnly: true, onRestart: async (b) => reconnects.push(b) });
    expect(notices[0].detail).toContain('本项目没有待核验操作');
    expect(notices[0].detail).toContain('同目录其他项目有待核验操作，将保留');
    expect(notices[0].detail).not.toContain('未核验记录只归档');
    const pending = { ...binding, pending: true, pendingSummary: { time: 1730000000000, direction: '本地 → 网页', files: ['main.tex'] } };
    records = [pending]; stages = ['cancel']; prompts = []; notices = [];
    await module.exports.manageBindings('/tmp/home', '/work/paper', undefined, undefined, undefined,
      { currentOnly: true, onRestart: async (b) => reconnects.push(b) });
    expect(prompts).toHaveLength(0);
    expect(notices[0].detail).toContain('本地 → 网页');
    expect(notices[0].detail).toContain('main.tex');
    expect(notices[0].detail).toContain('未核验记录只归档，不会重新发送');
    records = [{ ...pending, pendingSummary: { ...pending.pendingSummary, files: Array.from({ length: 9 }, (_, i) => `file-${i}.tex`) } }];
    stages = ['cancel']; notices = [];
    await module.exports.manageBindings('/tmp/home', '/work/paper', undefined, undefined, undefined,
      { currentOnly: true, onRestart: async (b) => reconnects.push(b) });
    expect(notices[0].detail).toContain('共 9 个文件');
    expect(notices[0].detail).toContain('file-4.tex');
    expect(notices[0].detail).not.toContain('file-5.tex');
    expect(releases).toHaveLength(1);
    records = [pending]; stages = ['restart']; notices = [];
    await module.exports.manageBindings('/tmp/home', '/work/paper', async (b) => callbacks.push(b), undefined, undefined,
      { currentOnly: true, onRestart: async (b) => reconnects.push(b) });
    expect(releases.at(-1)).toEqual(pending);
    expect(reconnects.at(-1)).toEqual(pending);
    records = [pending]; stages = ['confirm']; prompts = []; notices = []; resettingError = '正在操作';
    await module.exports.manageBindings('/tmp/home', '/work/paper', undefined, undefined, undefined,
      { currentOnly: true, onRestart: async (b) => reconnects.push(b) });
    expect(notices).toHaveLength(1);
    expect(errors.at(-1)).toContain('正在操作');
    resettingError = undefined;
    releases = [binding]; reconnects = [];
    records = [binding];
    problems = [];
    stages = ['detail', 'reconnect'];
    prompts = [];
    await module.exports.manageBindings('/tmp/home', '/work/other', undefined, async (b) => reconnects.push(b));
    expect(reconnects).toEqual([binding]);
    expect(releases).toEqual([binding]);
    expect(prompts[1].find((x) => x.command === 'reconnect').detail).toContain('原绑定保留');
    const oldGit = { ...binding, kind: 'git', root: '/work/old-paper', paused: false };
    records = [binding, oldGit];
    stages = ['detail-git', 'reconnect'];
    prompts = [];
    await module.exports.manageBindings('/tmp/home', '/work/paper', undefined, async (b) => reconnects.push(b));
    expect(reconnects.at(-1)).toEqual(oldGit);
    expect(prompts[1].find((x) => x.command === 'reconnect').detail).toContain('成功前原绑定保留');
    expect(releases).toEqual([binding]);
    records = [binding];
    stages = ['detail', 'release', 'confirm'];
    prompts = [];
    await module.exports.manageBindings('/tmp/home', '/work/paper', undefined, undefined, async () => { throw Error('正在操作'); });
    expect(errors.at(-1)).toContain('正在操作');
    expect(releases).toHaveLength(1);
    records = [binding];
    problems = ['一条记录无法读取。'];
    prompts = [];
    stages = ['detail'];
    await module.exports.manageBindings('/tmp/home', '/work/paper');
    expect(prompts[0].some((x) => x.label.includes('无法读取'))).toBe(true);
    expect(prompts[1].some((x) => x.command === 'reset')).toBe(false);
    prompts = []; notices = [];
    await module.exports.manageBindings('/tmp/home', '/work/paper', undefined, undefined, undefined,
      { currentOnly: true, onRestart: async (b) => reconnects.push(b) });
    expect(prompts).toHaveLength(0);
    expect(notices).toHaveLength(0);
    expect(errors.at(-1)).toContain('暂不能重新开始');
  } finally {
    delete globalThis.__bindingVscode;
    delete globalThis.__bindingStore;
  }
});
