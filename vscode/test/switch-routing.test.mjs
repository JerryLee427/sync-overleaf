import { test, expect } from 'vitest';
import { build } from 'esbuild';
import { createRequire } from 'node:module';

test('uncertain operation requires explicit consent and preserves the chosen project identity', async () => {
  const bundle = await build({
    entryPoints: ['src/switch.ts'], bundle: true, write: false, platform: 'node', format: 'cjs',
    plugins: [{
      name: 'switch-test',
      setup(builder) {
        builder.onResolve({ filter: /^vscode$/ }, () => ({ path: 'vscode', namespace: 'mock' }));
        builder.onResolve({ filter: /^\.\/bindings$/ }, () => ({ path: 'bindings', namespace: 'mock' }));
        builder.onLoad({ filter: /vscode/, namespace: 'mock' }, () =>
          ({ contents: 'module.exports=globalThis.__switchVscode', loader: 'js' }));
        builder.onLoad({ filter: /bindings/, namespace: 'mock' }, () =>
          ({ contents: 'module.exports=globalThis.__switchBindings', loader: 'js' }));
      },
    }],
  });
  const item = {
    kind: 'browser', site: 'https://www.overleaf.com', projectId: 'a'.repeat(24),
    root: '/work/paper', revision: '1', pendingRevision: '2', pending: true,
    pendingSummary: { time: 1730000000000, direction: '本地 → 网页', files: ['main.tex'] },
    pairs: [], excluded: [], mode: 'preview', paused: false,
  };
  let answer, notice, archived = [], info = [];
  globalThis.__switchVscode = { window: {
    showWarningMessage: async (title, options, ...actions) => {
      notice = { title, detail: options.detail, actions };
      return answer;
    },
    showInformationMessage: (text) => info.push(text),
  } };
  globalThis.__switchBindings = { archiveForSwitch: async (...args) => { archived.push(args); } };
  const module = { exports: {} };
  try {
    new Function('module', 'exports', 'require', bundle.outputFiles[0].text)(
      module, module.exports, createRequire(import.meta.url),
    );
    const { confirmSwitch } = module.exports;
    for (const choice of [undefined, '取消', '返回原连接核验']) {
      answer = choice;
      expect(await confirmSwitch('/tmp/storage', item)).toBe(false);
      expect(archived).toEqual([]);
    }
    expect(info).toHaveLength(1);
    expect(notice.title).toContain('待核验');
    expect(notice.detail).toContain(item.projectId);
    expect(notice.detail).toContain(item.root);
    expect(notice.detail).toContain('main.tex');
    expect(notice.detail).toContain('结果未知');
    expect(notice.detail).toContain('不会重发');
    expect(notice.actions).toEqual(['返回原连接核验', '归档未决记录并切换连接方式']);
    answer = undefined;
    await confirmSwitch('/tmp/storage', item, () => true, undefined, '网页项目身份尚未识别');
    expect(notice.detail).toContain('网页项目身份尚未识别');
    let reviewed = false;
    answer = '返回原连接核验';
    expect(await confirmSwitch('/tmp/storage', item, () => true, async () => { reviewed = true; })).toBe(false);
    expect(reviewed).toBe(true);
    expect(archived).toEqual([]);
    answer = '归档未决记录并切换连接方式';
    await expect(confirmSwitch('/tmp/storage', item, () => false)).rejects.toThrow(/连接已变化/);
    expect(archived).toEqual([]);
    expect(await confirmSwitch('/tmp/storage', item, () => true)).toBe(true);
    expect(archived).toEqual([['/tmp/storage', item]]);
    await expect(confirmSwitch('/tmp/storage', { ...item, pendingSummary: undefined })).rejects.toThrow(/无法确定/);
    expect(archived).toHaveLength(1);
  } finally {
    delete globalThis.__switchVscode;
    delete globalThis.__switchBindings;
  }
});
