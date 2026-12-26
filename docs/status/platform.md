# Platform 状态

2026-10-10：正在建立 WXT MV3 / TypeScript strict / Vitest / Playwright 工具链。所有 npm 依赖仅由本对话安装；共享 checkout，不改其他模块。

公开 API 计划：`src/background/index.ts` 导出只读 runtime 消息校验与路由；`src/content/index.ts` 导出 ISOLATED transport。消息只允许控制台请求能力诊断，生产 UI 暂不提供写入路由。

npm scripts：`typecheck`、`test:unit`、`test:integration`、`build`、`test:e2e`、`check:manifest`。依赖安装完成后其他模块可自行运行定向 Vitest。

当前环境 Node 26.9.0 / npm 11.19.1，未发现 Node 24 本地安装，不改全局环境。目标 Node 24 LTS 兼容性尚未验证。

尚未运行测试。真实扩展来源 FSA picker、权限恢复、真实 Overleaf 身份与确认、observer 以及生产双向同步均未验证。云端写入保持 disabled，不提供整文本上传 fallback。

工具链就绪：依赖已安装并精确锁定。新增 `jsdom` 满足 Overleaf DOM fixture 请求；node-diff3 自带类型，无独立 @types/node-diff3 包。`npm run prepare` 与 `npm run build` 已通过（WXT 0.21.4 / Vite 8.3.4）。可运行 `npx vitest run tests/unit/<role>`。本轮安装审计 0 vulnerabilities；npm 11 默认未执行 fsevents 可选安装脚本，当前构建通过，无需扩大脚本执行许可。

第一阶段仅提交工具链和最小入口；后续控制台和模块集成继续开发。构建产物 `.output/chrome-mv3/` 不进入 Git。最低 Chrome 版本未确定，未在 manifest 伪造验证版本。

## 控制台/路由集成进度

基础提交 `a38ce9f`。已从 core/local-storage/overleaf 的公开导出集成，未复制算法。控制台有目录选择、规则导入/导出、只读扫描（摘要/纳入/排除/不可读）、严格/宽松根名称预检、标签页选择、MAIN/ISOLATED 能力诊断以及恢复任务只读计数。严格/宽松仅改变根名称检查，内部路径要求始终一致。建立连接和同步按钮均 disabled。未核验的目录句柄只留在当前控制台，不伪造 verified binding。

公共导出：background 的 `parseProjectUrl`、`validateDiagnosticRequest`、`isConsoleSender`、`routeDiagnostic`；content 的 `diagnosticContext`、`createPageTransport`、`installContentRelay`。runtime 仅允许 console→background→指定项目 tab 的 `platform:diagnose`。前后复核 URL/project，ISOLATED 严格验证 overleaf envelope，3 秒有界超时；生产 relay 只允许 probeCapabilities，不开放读取正文、写入或任意文件操作。诊断 session 是公开相关标记，不能当页面认证。MAIN 生产 bridge 没有 fixture providers；未知身份/ACK 保持停写。

验证进度：平台 11 个 Vitest 用例（9 个路由/消息边界 + 2 个控制台模块集成）通过。控制台测试调用真实 core/local/storage 代码，用离线目录句柄模拟，未证明真实 FSA grant/persistence。build 和 manifest/CSP/最小权限检查通过。全仓 typecheck 曾发现 `tests/unit/local/fakes.ts:17 isSameEntry` 缺少递归返回类型；请 local-storage 角色在自己路径修复。平台自身测试类型错误已修复，稍后全仓重跑。

浏览器阻塞：`npm run test:e2e` 已执行，因 Playwright Chromium executable 不存在失败，未运行任何浏览器断言。`npx playwright install chromium` 两次自动审批均因 review deadline 超时未执行，不能再自动重试；需用户明确批准下载或提供已安装的 Playwright bundled Chromium。未改用户 Chrome profile、未安装真实扩展。Playwright fixture 使用临时 persistent profile 和 channel chromium，严格区别离线目录模拟与真实权限。

2026-10-10 最终全仓检查（当前实现快照）：`npm run typecheck` exit 0；`npm run test:unit` 9 files / 205 tests passed；`npm run test:integration` 1 file / 26 tests passed。local fixture 递归返回类型问题已由拥有者修复，平台未改对方路径。最终构建/CSP复核在平台提交前再次执行。

最终构建 99.87 kB（随后权限精简重构建），打包目录 `.output/chrome-mv3/`，入口 popup.html → sync.html。未安装到用户 Chrome。当前只使用 IndexedDB 而未使用 chrome.storage，所以移除不必要的 storage 权限，仅保留两个 Overleaf host_permissions，content matches 进一步限制 /project/*，不请求 tabs/cookies/debugger/全站权限。CSP 仅 self，产物无 eval/new Function。

最终 `npm run test:e2e` 确认发现 2 个用例，但二者均在浏览器启动前失败（缺 chromium-1248 可执行文件），不是浏览器断言失败，E2E 仍未验证。完成所有可运行的离线检查后交付；下载审批未通过原因是两次 review 超时，不是认定动作不安全。后续用户明确批准后仅需运行 `npx playwright install chromium`，再 `npm run test:e2e`。测试使用 [官方推荐 bundled Chromium persistent context](https://playwright.dev/docs/chrome-extensions)，不会把模拟 picker/FSA 句柄当真实授权验证。

仍未完成/未验证：有效 P1 云端全树稳定核验和创建绑定；真实 extension-origin picker/持久化句柄恢复/权限撤回；真实 Chrome MAIN/ISOLATED 桥接；生产 Overleaf 文档 identity、ACK、未打开文件、binary、评论/Track Changes；后台冻结与延迟/大文件性能；Node 24 运行兼容性。UI 明确禁用连接与同步，不提供全文上传 fallback。目录句柄仅保留当前 Window，本轮没有保存半成功绑定；恢复页只读取 repository 的已有绑定/待恢复任务计数。

平台集成实现提交：`fd3f28a34608572dea201fe1a243dda9a5678486`（feat(platform): integrate read-only console and fail-closed diagnostics），仅提交平台拥有路径，串行 Git 锁下完成。最终构建 99.86 kB，build/manifest/typecheck 均 exit 0。

## 最终交付快照（2026-10-10 12:14 上海时间）

`npm run typecheck` exit 0；`npm test` 全仓 10 个测试文件 / **237 个用例通过**（包含本模块 12 个用例及其他模块此时新增用例）；`npm run build` exit 0，总包体 100.42 kB；`npm run check:manifest` exit 0。早前单元205/集成26是之前快照，不替代本次全仓总数。其他模块仍可继续新增测试，平台不代替其提交。

补齐 Chrome runtime sender 边界：安装的 @types/chrome 文档说明 frameId 只在 tab 存在时设置；严格接受本扩展 sync.html 无 tab 的 extension-process sender，存在 tab 时仍要求 frameId=0，所有其他源/iframe/未知 tab frame 拒绝。没有放宽项目 URL 或消息 schema 校验。增加离线生产 MAIN/ISOLATED 打包诊断 E2E，总计3个浏览器用例；实际执行 `npm run test:e2e` 后3个均在 bundled Chromium 启动前因缺少 executable 失败，无浏览器断言已通过。

交付代码范围：根 package/lock/WXT/TS/Vitest/Playwright/.gitignore、src/entrypoints/background+popup+sync+Overleaf MAIN/ISOLATED、src/background/index.ts、src/content/index.ts、src/ui/、scripts/check-manifest.mjs、tests/e2e/、tests/fixtures/browser/、本状态文件。没有修改 tests/Memo_Template 或其他角色源码/状态；所有原有 .gitignore 条目已保留。

最终路由修正及测试证据提交：`d3e0349cf620a25281d6ff6df2726f587c31e46b`；基础工具链 `a38ce9f`、控制台/路由集成 `fd3f28a`。本状态文件可由协调者直接读取，不需要跨对话消息。
