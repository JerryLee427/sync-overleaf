# Browser QA 实测报告

日期：2026-10-10，Asia/Shanghai。测试源码 HEAD 为 `8fa1c762e415c11b6ac6594305be3043b5eb66b5`，其代码与协调复核 `b400c61` 相同，后续提交为协调文档。开始时工作区干净。browser-qa 仅新增自己的测试/报告；未修改生产代码、现有 E2E、package、lock 或配置，未安装依赖，未修改原始 Memo_Template 或线上项目内容。

结论：只读控制台的独立模拟集成测试通过；watch 未遵守 ignore 的问题已经用真实磁盘副本和模拟 FSA 句柄复现。真实打包扩展测试因缺少 Playwright bundled Chromium 尚未执行断言。真实 Chrome 可以只读查看指定云端项目，但未安装本扩展，不能据此验收线上桥接/身份/ACK 或双向同步。

## 环境与证据

Node `26.9.0`、npm `11.19.1`、Playwright `1.64.0`、Vitest `5.0.3`。真实 Chrome `chrome://version` 经 CUA 显示运行版本 `154.0.8037.59 (arm64)`、macOS `27.0.1 (26A434)`。磁盘 Chrome Info.plist 是 `155.0.8059.39`，工具栏显示重启更新提示，因此报告使用实际运行版本。未重启或改变用户 profile。

Playwright 预期路径 `~/Library/Caches/ms-playwright/chromium-1248/chrome-mac-arm64/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing` 不存在。未重试此前平台两次审批超时的浏览器下载，也未用普通 Chrome 命令行侧载替代 bundled Chromium。CUA 浏览器连接清单只有 in-app/MCP Apps，真实 Chrome UI 通过 native CUA 访问，不使用 Playwright/CDP 操作用户浏览器。

独立结果见 [qa-results.json](qa-results.json)；样本字节证据见 [fixture-hashes.json](fixture-hashes.json)；真实 UI 观察的去敏摘要见 [native-observations.md](native-observations.md)。没有保存用户的原始 AX 全树、正文、cookie、凭证、请求头或截图中的其他工作信息。Playwright startup traces 位于忽略的 `test-results/`，只证明启动失败，未作为页面通过证据。

## 实际执行结果

| 范围/命令 | 结果 | 证据边界 |
|---|---|---|
| `npm run test:e2e` | 环境阻塞：3 个用例均 exit 1 / executable missing | 全部在 launchPersistentContext 前失败，浏览器断言 0 个执行 |
| `node_modules/.bin/vitest run --config tests/browser-qa/vitest.config.ts --reporter=verbose --reporter=json --outputFile=docs/testing/browser-qa-2026-10-10/qa-results.json` | 8 个测试 / 2 文件通过 | jsdom UI、Node 真实磁盘、模拟 FSA/权限；包含已知缺陷的复现测试，不表示该产品行为通过 |
| `node_modules/.bin/tsc --noEmit --pretty false` | exit 0 | 全仓静态类型检查，含本角色新增测试 |
| `node_modules/.bin/playwright test --config tests/browser-qa/playwright.config.ts --list` | exit 0，发现 4 个新增用例 | 只证明测试发现，不是执行通过 |
| `node_modules/.bin/playwright test --config tests/browser-qa/playwright.config.ts` | 环境阻塞：4 个用例全部启动前失败，exit 1 | API availability、popup 关闭、模拟真实字节扫描、reload/取消均无浏览器断言执行 |
| 原始样本→专用副本 SHA-256 与逐字节比较 | 通过，3 文件 / 106,001 bytes | 本地文件证据；未重新下载云端字节，也不证明云端一致 |
| CUA 查看线上指定 Memo_Template | 只读观察通过 | 看见三文件、切换 cls、JPG 预览、恢复 main.tex；无扩展能力诊断 |

首次新增 Vitest 运行 3 个测试断言失败：jsdom DOMException 与 Error 的 realm 差异导致模拟取消显示 generic I/O；恢复事件先后覆盖了提示文本。修正测试夹具为同 realm named Error，并按实际复核提示断言后重跑通过；没有修改生产异常映射或恢复实现。浏览器原生 AbortError 仍需打包测试，不能用该修正宣称原生行为通过。

## 验收映射与状态

| 用例 | 结果分类 | 实际验证 |
|---|---|---|
| popup→console、关闭 popup 后控制台仍在 | 环境阻塞 | 现有/新增 Playwright 均未启动；新增用例可重跑 |
| 连接/同步 disabled | 模拟通过 | mountConsole + 当前 HTML；真实扩展尚未安装 |
| 严格同根/不同根拒绝，宽松预检通过 | 模拟通过 | 真实模块导出的 core/local 与 jsdom UI；不构成有效连接 A-01/A-02 |
| 默认 aux 排除、自定义规则、JPG negation 重新包含 | 模拟通过 | 副本读取、保留 JPG 原文件、写调用 0；不证明云端同规则 |
| 扫描中编辑规则 | 模拟通过 | 在途扫描使用一次规则快照，下一次点击应用才重新扫描；JPG 未删除 |
| 文本/cls/JPG size 与 SHA-256 | 模拟通过＋本地字节通过 | 原始三文件真实字节，独立 Node crypto oracle；原生 FSA 句柄被模拟 |
| picker 取消/保留当前选择/可重扫 | 模拟通过 | 注入 AbortError；不证明原生 picker 对话框 |
| 扫描中取消与重扫 | 模拟通过 | gate 暂停枚举读取，取消后清单不完整，再次全扫成功 |
| 权限丢失/恢复可见需复核 | 模拟通过 | denied 模拟不被映射空树，不自动 requestPermission；真实权限撤回/浏览器冻结未测 |
| 原子保存/变化提示/释放后停止 | 本地磁盘＋模拟句柄通过 | 在专用副本 main.tex 上 rename 替换，轮询提示 needsRevalidation；非 Chrome FileSystemObserver 证据 |
| ignore 与 watch 观察范围一致 | **失败，已复现** | 大型默认排除 .git 仍被枚举、重复 tree-too-large，详见下文 |
| extension-origin 原生 picker/permission/API | 环境阻塞 | 缺 bundled Chromium、用户 Chrome 未加载扩展；API 函数存在不等于授权成功 |
| 真实句柄持久保存/重开恢复 | **未实现** | 生产选择目录只保留当前 Window；库具备存储能力，但控制台未创建绑定/恢复句柄，不能归因于浏览器不支持 |
| 线上 MAIN/ISOLATED 只读诊断 | 环境阻塞 | 用户 Chrome 未加载扩展；普通网页可访问不证明桥接 |
| 文档身份/可靠 ACK、未打开文件、云端树/binary、真实连接/同步 | **未实现/待验证** | 未注入 fixture 身份/ACK，未开放写门禁，未上传/编辑测试项目 |
| service worker 错误、打包 console pageerror、后台冻结/大文件性能 | 环境阻塞/未执行 | 缺实际扩展上下文；不据 Node shim 时间推断 Chrome 性能 |

## 已复现缺陷 QA-01（P2）

当默认排除的 `.git/` 含 10,001 个条目而实际同步范围只有三文件时，带 matcher include 的 `listTree` 成功，纳入 3 个普通文件且不枚举 `.git` 子项；随后无 include 的 watch poll 却反复进入 `.git`，触发默认 10,000 entries 上限。两个轮询周期累计至少枚举 20,002 个条目，重复发出 `tree-too-large`，没有文件写调用。轮询间隔在测试中缩为 1 ms，只为快速复现重试，未修改生产 5 秒/30 秒配置。

复现入口为 `tests/browser-qa/watch-scope.test.ts` 第一项。它明确断言当前坏行为以保留可重现证据；修复后此测试应由 QA 改为期望范围一致的回归测试，不能把“复现测试绿灯”计为 ignore 功能通过。

代码原因：`src/ui/console.ts:56` 的扫描传 include matcher，而 `src/ui/console.ts:91` 建立 watch 没有范围快照；`src/adapters/local/index.ts:254` 的 poll 直接 `listTree({ signal })`，`LocalWatchOptions` 尚无 include。observer 路径也递归观察整个根且回调未过滤路径；这只是源码证据，没有真实 observer 复现。

建议交 local-storage/platform 修复：使 watch 和扫描共享 immutable include 范围；规则应用时 dispose 旧 watch 并用新规则重建元数据基线；排除目录先剪枝，不以提高上限掩盖重复扫描；observer 有路径证据时过滤范围，信息不足时给出保守复核提示。重跑真实大排除目录 canary、规则变化和取消/权限丢失场景。browser-qa 未修改生产模块。

## 后续复测

本报告保留当时的环境与结果。归档时已隐去测试项目 URL，将结果文件中的路径改为仓库相对路径，并移除过期的临时目录和审批记录。最新执行情况见[浏览器测试状态](../../status/browser-qa.md)，复现步骤见[测试说明](../../../tests/browser-qa/README.md)。
