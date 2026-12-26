# Chrome 扩展原型测试

从仓库根目录运行，依赖由 `npm ci` 安装。下列测试无需 Overleaf 账户，也不接触真实在线项目。

## 运行测试

```sh
npm run typecheck
npm run test:browser-qa
```

[控制台测试](console.test.ts)使用 jsdom 和模拟的文件系统句柄，验证扫描、忽略规则、取消、权限变化和只读状态。[目录监听测试](watch-scope.test.ts)使用临时磁盘副本验证原子保存及停止监听。该套件单独运行，避免每次 `npm test` 都创建一万多个测试文件。

**已知问题 QA-01**　第一条监听测试断言可以复现轮询误扫被忽略的 `.git/` 目录、反复触发条目上限的行为。修复时应把它改为验证轮询和扫描遵守相同的忽略规则。细节见[原始测试报告](../../docs/testing/browser-qa-2026-10-10/REPORT.md)。

## 在测试浏览器运行打包扩展

首次使用时，如缺少锁定版本的浏览器，运行 `npx playwright install --no-shell chromium`。使用临时缓存时，安装和运行两步须使用同一个 `PLAYWRIGHT_BROWSERS_PATH`。

```sh
npm run build
npm run check:manifest
npm run test:e2e
npm run test:browser-qa:e2e
```

[基础测试](../e2e/extension.spec.ts)验证弹窗、控制台和模拟项目的能力诊断。[补充测试](packaged.spec.ts)验证弹窗关闭、扩展页面 API、文件内容校验、刷新和取消。每个用例使用独立的 Chromium 配置。模拟目录选择器只能验证扩展收到句柄后的行为，原生授权和线上写入需要另行验证。

## 样本和真实项目

三份虚构样本位于 [tests/fixtures/Memo_Template](../fixtures/Memo_Template/)，包含 TeX 正文、类文件和 PNG 图片。[磁盘辅助代码](disk-fixture.ts)只复制这三份文件，测试结束后清理各自的临时副本。旧版的[摘要记录](../../docs/testing/browser-qa-2026-10-10/fixture-hashes.json)保留当时的样本信息，无法用于核对现有样本。

需要人工联调时，可将真实工作目录放在 Git 忽略的 `tests/local-projects/`，或在本机的 `.git/info/exclude` 中单独排除已有目录。自动化测试不依赖这些目录。请勿把在线项目克隆、登录信息或浏览器配置提交到开发仓库。

[最近验证记录](../../docs/status/browser-qa.md) · [浏览器连接方案](../../docs/BROWSER_SYNC_DESIGN.md)
