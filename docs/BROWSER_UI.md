# 浏览器同步界面验收

以 [Git 版冲突侧栏](testing/vscode-0.2.1/conflicts.png) 为基准。两种连接共用状态灯、标题、动作、时间、文件配对分隔线、图标、冲突入口和设置入口。沿用编辑器主题与字号，常用宽度 172–276 px，边距约 10–16 px，主按钮高约 31 px。172 × 500 的首屏须容纳主操作和至少两对常规文件。

标题先报故障或待核验，再显示进度、冲突、待处理和一致。模式可点击，项目身份可悬停或从设置查看。只显示实际完成的检查时间和接收、推送数。仅检查时主按钮检查全部，其他模式立即同步。零对时主按钮打开文件配对，有可处理差异时显示「批量处理」。忙时禁用重复操作。三个连接入口均在 136–276 px 单行显示，并保留完整的悬停提示和无障碍名称。

优先显示异常、冲突和未决项，其次是单边变化，最后是一致。异名映射显示目标，长路径可悬停，重名文件应能区分。文件名和冲突入口打开真实差异，更多菜单按当前配对操作。保留所有写前确认。设置提供模式、详情、备份和断开。单文件方向明确，等待、取消、无配对、断线和异常均有下一步。操作须可用键盘，更新后保持对应焦点。

0.5.0 的独立文件配对页应区分本地与网页文件，支持查看、调整并确认映射。文件对比页固定显示本地和网页路径，浏览器同步方向可在页面中选择，写入前仍须确认和备份。Git 合并页固定显示两侧来源和实际路径，宽屏左右排列，窄屏上下排列时各区块仍显示来源。正文滚动后路径栏仍可见。浏览器连接显示当前站点，避免混淆第三方平台与 Overleaf 官网。新界面的线上验证范围见[验收记录](../vscode/TESTING.md)。

Chrome 首屏明确项目、文档、配对输入、连接状态和服务器摘要。连接后提醒保留两页。完整诊断可展开，失败摘要单独保留。测试浅色、深色、窄屏和侧栏高对比模式，检查溢出、状态排序、按钮路由与键盘焦点。

在仓库根目录执行 `npm run package:pair`，再执行 `node vscode/test/browser-ui.mjs`。需要 Playwright Chromium，可通过 PLAYWRIGHT_BROWSERS_PATH 指定缓存。测试仅使用离线样本，在输出的临时目录查看渲染图。执行 `npm run test:pair` 核对实际配对、命令与读写。

0.5.0 的离线示例包括[文件对比浅色](testing/vscode-0.5.0/compare-light.png)、[文件对比深色](testing/vscode-0.5.0/compare-dark.png)、[文件配对浅色](testing/vscode-0.5.0/pairing-light.png)、[文件配对深色](testing/vscode-0.5.0/pairing-dark.png)、[文件配对窄屏](testing/vscode-0.5.0/pairing-narrow.png)和 [Git 审阅](testing/vscode-0.5.0/review-980.png)。

0.4.1 的离线混合状态示例（左为 Git，右为第三方平台）见 [172 px 浅色](testing/vscode-0.4.1/mixed-172-light.png) 和 [276 px 深色](testing/vscode-0.4.1/mixed-276-dark.png)，配对页见 [Chrome 浅色示例](testing/vscode-0.4.1/chrome-820-light.png)。只复测侧栏可执行 `node vscode/test/browser-ui.mjs --sidebar-only`。
