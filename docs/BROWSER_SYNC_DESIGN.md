# 用浏览器连接 VS Code 与在线 LaTeX 编辑器

> 0.3.0 已完成[第三方平台单文件线上验收](../vscode/TESTING.md)。当前的连接、诊断与复测见[浏览器使用说明](BROWSER_SYNC.md)。以下保留早期调研与设计。文中由剪贴板传递一次性配对信息的方案对应 0.8.2 及更早版本。

## 官网适配的离线研究

2026-12-26，围绕 Overleaf 官网的编辑器兼容性进行了三组离线模拟。测试使用隔离页面、自写模拟数据和本地依赖，没有访问真实站点或读取用户文件。官网浏览器连接仍属实验功能，线上验收结果见[验收记录](../vscode/TESTING.md)。

第一组使用 jsdom 和 CodeMirror 6，模拟编辑器扩展事件、局部事务及两种协作适配器形状。模拟中的只读状态不能单凭 `dispatch` 保护，调用前仍需检查身份、权限和模型。实验不包含上游适配器的完整实现，不能证明服务器已经接受或保存内容。[Overleaf 自定义扩展文档](https://docs.overleaf.com/navigating-in-the-editor/vim-and-emacs-keybinding/providing-custom-vim-key-bindings)将相关接口标为不受官方支持，并提示可能变化。[上游扩展入口](https://github.com/overleaf/overleaf/blob/e039ad26c5bf5422eb57b89fc7e57c75055e631d/services/web/frontend/js/features/source-editor/extensions/third-party-extensions.ts)与[协作扩展](https://github.com/overleaf/overleaf/blob/e039ad26c5bf5422eb57b89fc7e57c75055e631d/services/web/frontend/js/features/source-editor/extensions/realtime.ts)可供核查。

第二组在隔离 Chromium 中使用离线样本比较 DOM、选区、复制、粘贴和编辑器事务。虚拟滚动时 DOM 只含部分正文，不能把可见文本或 DOM 选区当作全文。模拟的并发修改可能被全选替换覆盖。第三组对模拟权限、审阅与协作状态进行保护判断，并用模拟响应检查下载验证。错误项目、重定向、HTML、错误文件名、403 和无效编码均未被视作成功回读。这些结果均限于样本，无法证明官网服务器的实时行为、多人协作、批注或修订安全。

该研究不构成官方对插件的支持。使用时应遵守 [Overleaf 使用条款和可接受使用政策](https://www.overleaf.com/legal)，由用户主动连接当前项目，不在后台抓取其他项目。

2026-12-24 · 技术调研和实现建议 · 本地基准 `f8b38c3`，VS Code 扩展 0.2.1

**建议给现有 VS Code 插件增加「浏览器连接」，先在第三方平台测试项目上验证当前打开的一个 `.tex` 文件。** 本地文件、合并、审阅和备份仍由 VS Code 管理。Chrome 扩展只负责识别网页中的源文件、读取正文、提交局部编辑和核对服务器上的内容。此路径不使用 Overleaf Git、GitHub 或本地 Git 仓库。已有 Git 连接可以继续使用，同一份文件只启用一种连接。

第一次使用时，在 Chrome 正常登录第三方平台，打开项目和 `main.tex`。在 VS Code 里将本地文件与这个标签页的当前文档配对，例如把 `paper.tex` 配给 `main.tex`。之后在 VS Code 保存并点击「检查差异」，预览后点「应用到两端」。合作者继续用原网页。若已切换到别的章节，侧栏应提示「请在浏览器中打开 main.tex」。首版不接管键盘、不自动切换文件，也不承诺关掉网页后仍能同步。

## 现有代码能做什么

| 位置 | 已实现 | 浏览器接入需要补的部分 |
| --- | --- | --- |
| [VS Code 入口](../vscode/src/extension.ts)和[连接向导](../vscode/src/wizard.ts) | 单个可信本地目录、不同路径的一对一配对、侧栏、手动检查、打开项目和默认每 5 分钟检查。另有整包下载及本地源码 ZIP 导出 | 向导选择 Git 或浏览器。浏览器模式不索要 Git 令牌，不继承全项目下载或定时推送 |
| [同步引擎](../vscode/src/engine.ts)和[远端 Git](../vscode/src/git.ts) | 在插件私有裸仓库拉取、读文件、准备限定路径的提交、正常推送再回读。首次不一致要审阅。推送被拒后可重新计算 | 提取 `decide` 的比对逻辑。Git 保留按项目提交及提交历史检查，浏览器单独处理单文件读写和未决状态 |
| [三方合并](../src/core/merge.ts)、[局部差异](../src/core/changes.ts)和[冲突审阅](../vscode/src/review.ts) | 用共同稿、本地稿和远端稿按行合并，保守处理同处改动、重复上下文和疑似移动。支持逐块裁定和手改 | 复用。审阅指纹再纳入站点、远端文档 ID 和当前编辑器状态，失效后保留草稿并重新计算 |
| [本地文件](../vscode/src/local.ts)和[项目存储](../vscode/src/store.ts) | 路径检查、写前复核、临时文件替换、写后校验、备份、未决操作和写锁 | 分离 Git 与浏览器记录。旧记录仍按 Git 读取。锁应覆盖同一项目或本地文件的不同连接，避免两个窗口并行写入 |
| [Chrome 页面桥](../src/page-bridge/controller.ts)、[消息转发](../src/content/index.ts)和[网页适配器](../src/adapters/overleaf/index.ts) | WXT、Manifest V3、捕获 CodeMirror、检查文档代次和局部变更。测试环境能读写，发布入口只允许能力诊断 | 真实身份和确认依赖尚缺，生产版拒绝读写。文件树和二进制操作也未接通。保留现有保护，独立实现站点适配 |

## 为什么从第三方平台开始

最初选择的第三方平台基于 Overleaf 社区版开发。浏览器沿用已有登录态，适合这一环境。调研时只读查看了当时已打开的获准测试项目，确认选中的 `main.tex` 有独立的「下载」菜单。未执行下载、安装扩展、注入脚本或改动线上正文。当时尚未实测扩展入口及下载响应，后续结果见文首验收记录。

Overleaf Cloud 要独立判断。官方 Git 属于高级功能，项目所有者有相应权益时，其他项目成员也可能继续使用。官方使用政策对公开支持的接口和自动化访问有限制。下述扩展入口在源码里标为不受支持，不能据此承诺个人会员到期后可以在官网长期自动运行。Cloud 的实现应单独核对适用规则和能力，保留有权益时的 Git 选项。第三方平台须按各自规定和实际部署判断。[Git 权益](https://docs.overleaf.com/getting-started/free-and-premium-plans/premium-features) · [Overleaf 可接受使用政策](https://www.overleaf.com/legal)

## 网页读写的关键证据

下列链接固定在本次检查的 [Overleaf 上游源码 e039ad2](https://github.com/overleaf/overleaf/tree/e039ad26c5bf5422eb57b89fc7e57c75055e631d/services/web)。它给出了可验证的技术路径，两个实际站点仍可能使用不同版本。

**1. 找到真正的编辑器。** 上游预留了 `UNSTABLE_editor:extensions` 事件，允许扩展注册页面提供的 CodeMirror 6 `ViewPlugin`。已有原型使用这个入口。另一路线是从 `window.overleaf.unstable.store` 用 `get` 读取 `editor.view`、`editor.open_doc_id` 和 `editor.open_doc_name`。首轮用两处信息相互核对。获取全文用 `view.state.doc.toString()`，只取网页可见行会漏掉长文档内容。写入时对当前网页稿和合并目标求差异，用一次 `view.dispatch({ changes })` 提交普通局部编辑，由网页自己的协作模块处理。避开模拟按键、修改 HTML、全选粘贴及自行实现协作协议。[第三方扩展入口](https://github.com/overleaf/overleaf/blob/e039ad26c5bf5422eb57b89fc7e57c75055e631d/services/web/frontend/js/features/source-editor/extensions/third-party-extensions.ts#L6-L55) · [对外暴露的字段](https://github.com/overleaf/overleaf/blob/e039ad26c5bf5422eb57b89fc7e57c75055e631d/services/web/frontend/js/shared/context/ide-context.tsx#L24-L45) · [值读取方法](https://github.com/overleaf/overleaf/blob/e039ad26c5bf5422eb57b89fc7e57c75055e631d/services/web/frontend/js/features/ide-react/scope-value-store/react-scope-value-store.ts#L164-L166) · [协作模块](https://github.com/overleaf/overleaf/blob/e039ad26c5bf5422eb57b89fc7e57c75055e631d/services/web/frontend/js/features/source-editor/extensions/realtime.ts#L65-L90) · [CodeMirror 编辑事务](https://codemirror.net/docs/guide/)

**2. 防止把新文件名和旧正文配到一起。** 上游先设置文档 ID 和名称，再异步打开文档，随后还会在同一个视图上调用 `view.setState`。此外 `editor.ready` 在这个版本只是兼容占位值。切换中立即废弃旧快照，等待打开事件和新模型就绪，核对绑定的站点、项目 ID、文件树的文件 ID 与路径、当前文档 ID、视图及其本轮实例。发生重载、重新挂载或身份不明时暂停，单靠名称、延时或内容相同都不足以区分两个章节。[打开顺序](https://github.com/overleaf/overleaf/blob/e039ad26c5bf5422eb57b89fc7e57c75055e631d/services/web/frontend/js/features/ide-react/context/editor-manager-context.tsx#L455-L475) · [状态重建](https://github.com/overleaf/overleaf/blob/e039ad26c5bf5422eb57b89fc7e57c75055e631d/services/web/frontend/js/features/source-editor/hooks/use-codemirror-scope.ts#L339-L382) · [占位字段](https://github.com/overleaf/overleaf/blob/e039ad26c5bf5422eb57b89fc7e57c75055e631d/services/web/frontend/js/features/ide-react/context/ide-react-context.tsx#L51-L57) · [文件树标识](https://github.com/overleaf/overleaf/blob/e039ad26c5bf5422eb57b89fc7e57c75055e631d/services/web/frontend/js/features/file-tree/components/file-tree-item/file-tree-item-inner.tsx#L83-L94)

**3. 区分普通编辑和审阅。** 上游的普通写权限和只能提建议的权限都可能让编辑器可输入。首版只允许经验证的正常源代码编辑模式。遇到只读、审阅、修订、批注影响范围不明、中文输入法正在组字、连接异常或多个候选编辑器时，停止写入并说明原因。不得自动关闭他人的修订设置。[可编辑条件](https://github.com/overleaf/overleaf/blob/e039ad26c5bf5422eb57b89fc7e57c75055e631d/services/web/frontend/js/features/source-editor/hooks/use-codemirror-scope.ts#L442-L448) · [源代码与可视化模式](https://github.com/overleaf/overleaf/blob/e039ad26c5bf5422eb57b89fc7e57c75055e631d/services/web/frontend/js/features/ide-react/context/editor-properties-context.tsx#L98-L100)

**4. 用服务器正文核对结果。** `doc:saved` 仅带文档 ID，经过延迟触发。所查 ShareJS 代码的一条分支还会在检查服务端错误之前发出 `saved`。可用它触发复查，不能只靠它报告成功。上游文件树的单文档下载会经过项目读权限检查，返回服务器最新正文。上游自身也用这条路径对比编辑器与服务器。另一处工具栏下载直接读取编辑器内存，不能用来独立复核。[保存事件](https://github.com/overleaf/overleaf/blob/e039ad26c5bf5422eb57b89fc7e57c75055e631d/services/web/frontend/js/features/ide-react/editor/document-container.ts#L867-L883) · [错误处理顺序](https://github.com/overleaf/overleaf/blob/e039ad26c5bf5422eb57b89fc7e57c75055e631d/services/web/frontend/js/vendor/libs/sharejs.js#L1148-L1164) · [文件树下载](https://github.com/overleaf/overleaf/blob/e039ad26c5bf5422eb57b89fc7e57c75055e631d/services/web/frontend/js/features/file-tree/contexts/file-tree-actionable.tsx#L515-L529) · [权限检查](https://github.com/overleaf/overleaf/blob/e039ad26c5bf5422eb57b89fc7e57c75055e631d/services/web/app/src/router.mjs#L605-L609) · [服务器返回值](https://github.com/overleaf/overleaf/blob/e039ad26c5bf5422eb57b89fc7e57c75055e631d/services/web/app/src/Features/DocumentUpdater/DocumentUpdaterController.mjs#L15-L35) · [上游比对示例](https://github.com/overleaf/overleaf/blob/e039ad26c5bf5422eb57b89fc7e57c75055e631d/services/web/frontend/js/features/ide-react/hooks/use-debug-diff-tracker.ts#L28-L36) · [编辑区下载](https://github.com/overleaf/overleaf/blob/e039ad26c5bf5422eb57b89fc7e57c75055e631d/services/web/frontend/js/features/source-editor/components/toolbar/download-file-button.tsx#L8-L16)

在站点允许且已确认前述下载行为时，由扩展隔离环境对已绑定文件做同源、禁用缓存的独立读取。限制请求目标和大小，拒绝重定向、登录页、非预期类型和无效编码。拿不到独立回读时只展示预览或「待核验」。可以用用户新下载的同项目源码作人工复核。单文档下载只证明某个时点服务器返回的内容，无法证明具体哪一次写操作成功、获得了什么版本号，或已经永久落盘。

## 技术选型与接入位置

```text
本地已保存的 .tex ↔ VS Code 插件 ↔ 本机 WebSocket ↔ Chrome 扩展
                       │                               ├─ 页面脚本 ↔ CodeMirror ↔ 网站原有协作服务
                  合并、审阅、备份                       └─ 隔离脚本 → 同一文档的服务器只读副本
```

**选 VS Code 作为唯一的本地写入方。** 它能检查当前窗口里未保存的文档和版本，也能继续处理外部程序修改的磁盘文件。纯 Chrome 方案可以沿用[浏览器目录适配器](../src/adapters/local/index.ts)，但无法直接知道 VS Code 里是否有未保存的改动。现有 [Overleaf Workshop](https://github.com/overleaf-workshop/Overleaf-Workshop) 可作独立客户端的参考，其单点登录场景说明涉及转交 Cookie。本方案让网页登录留在浏览器内。[VS Code API](https://code.visualstudio.com/api/references/vscode-api#TextDocument) · [Chrome 文件授权](https://developer.chrome.com/docs/capabilities/web-apis/file-system-access)

**本机通信首选 WebSocket。** 在可信的本地工作区启用浏览器模式时，由 VS Code 扩展临时监听 `127.0.0.1` 的随机端口。用户把包含端口和高强度一次性随机凭据的配对信息从 VS Code 交给扩展自己的界面。校验扩展来源，双方用成熟库做随机挑战和双向身份验证，成功前不发送稿件。秘密不进网址、网页脚本或日志。每个会话绑定唯一工作区、站点、项目、标签页、页面实例和文件对。退出后停止监听。若部署要求禁止本机监听，可改用 Native Messaging，代价是安装和注册本机宿主，再连接已运行的 VS Code 窗口。[Chrome WebSocket](https://developer.chrome.com/docs/extensions/how-to/web-platform/websockets) · [Native Messaging](https://developer.chrome.com/docs/extensions/develop/concepts/native-messaging)

**Chrome 只做指定网页的有限操作。** 后台负责通信和授权，隔离脚本校验消息、执行受限回读，主页面脚本只接触编辑器。网页消息一律视作不可信，不能指定本机路径、网络地址、任意代码或自动发起本地写入。桥接编号只用于对应请求。后台可随时休眠，短期会话信息可放在扩展的 `storage.session`，正文和未决任务留在 VS Code。断线恢复时先重新核验，再决定是否继续。[扩展隔离环境](https://developer.chrome.com/docs/extensions/develop/concepts/content-scripts) · [消息安全](https://developer.chrome.com/docs/extensions/develop/security-privacy/stay-secure) · [会话存储](https://developer.chrome.com/docs/extensions/reference/api/storage)

**站点和存储都要分开。** 现有 [WXT 清单](../wxt.config.ts)、[主页面入口](../src/entrypoints/overleaf-main.content.ts)、[隔离入口](../src/entrypoints/overleaf.content.ts)、[URL 校验](../src/background/index.ts)、[控制台](../src/ui/console.ts)、[页面桥](../src/page-bridge/controller.ts)和[清单检查](../scripts/check-manifest.mjs)都涉及域名。统一限定到已启用的站点和项目页。浏览器模式单独解析项目链接，始终保留来源域名，避免把第三方平台的项目 ID 送往官方 Git 服务。建议按 `origin + projectId` 分隔存储，文件对记录 `remoteDocId + remotePath + localPath`。模式切换时先处理未决操作，再重新对齐，禁止沿用未经核验的旧基线。

## 一次同步怎样执行

将上次核对一致的共同稿记为 B，磁盘上已保存的本地稿为 L，网页编辑器全文为 E，服务器独立回读的正文为 S。统一以严格 UTF-8 解码，比较时换行转为 LF，本地写回保留原换行风格。保留空格、注释和文末换行。仅在 E 与 S 相同且身份稳定时，才把它们当作本轮远端稿 R。若不同，先等待网页完成发送或接收，再重新读取，超时则暂停。

| 对比结果 | 处理方式 |
| --- | --- |
| L 与 R 一致 | 复核后记录共同稿，无需写入 |
| 没有 B 且两份不一致 | 首次对齐，打开现有逐块审阅界面 |
| 只改了本地 | 预览从 R 到 L 的局部编辑，确认后提交至网页 |
| 只改了网页 | 核对本地仍为原稿且没有未保存内容，备份后写回本地 |
| 两边都改了 | 以 B 做三方合并。能安全合并时预览合并稿，重叠或歧义交由用户裁定 |
| 任一端缺失、未打开或身份改变 | 暂停该配对。不把缺失解释成删除，也不自行创建同名文件 |

1. **写前。** 在 VS Code 持锁记录操作 ID、配对、输入全文和目标，完成备份。重新检查磁盘内容、编辑器未保存状态和版本。在页面将文档身份、编辑器实例、变更计数、原全文以及各个待替换片段再次比对，最后一次检查和提交之间不等待异步任务。
2. **提交。** 需要双向写入时先改网页。每次只对一个文档做一笔局部事务，沿用原型的 UTF-16 边界、拒绝整篇替换、最多 256 处变更及 262,144 个 UTF-16 码元限制。浏览器的[限制](../src/adapters/overleaf/protocol.ts)与本地 2 MiB 限制不同，预览前检查两者和消息大小。写入后立即读 E，若网站过滤或改变了编辑，暂停复核。
3. **复核。** 等待同文档保存提示或短暂退避，再做有次数上限的独立回读。E、S 与目标一致后才能继续写回本地。再次核对本地未变化，写回后重读。最终两端一致才更新 B，显示「内容已核对」及时间。若此间合作者又改了正文，保留所有版本并重新比较。
4. **恢复。** 连接丢失、网页刷新或后台重启时记录「待核验」。恢复后先只读检查，目标已经存在则继续核对，结果不明时保留草稿让用户处理。不得重放旧补丁、伪造版本号或把内容摘要当作服务端回执。此方法不能消除服务器并发窗口，尤其无法保证同一段落的同时修改在语义上正确。

建议给[共享协议](../src/shared/contracts.ts)新增独立的「服务器内容相符」证据，记录文件身份、目标摘要和核对时间。保留已有 `SaveEvidence.confirmed` 对真实关联版本的要求。Git 的 `head`、`commit` 和 `wasAccepted` 只留在 Git 流程。浏览器依次使用「读取当前稿、读取服务器稿、按快照提交、核对结果」四个操作，避免把某个标签页里看不到的文件误报为云端已删除。

## 已完成的验证与下一步

本地运行 `npm test` 通过 241 项，`npm --prefix vscode test` 通过 34 项。额外在临时目录用 jsdom、真实 CodeMirror、上游第三方扩展入口和本仓库的页面桥做了离线实验。入口依赖的编辑器导出简化到实验所需对象，身份由测试提供，未连接服务器。用本地样本的内存副本模拟双方编辑，本地改标题、网页改引言保留了两处改动，只需一个局部补丁。改同一标题产生冲突。协作者先编辑、同一视图重建状态及扩展重新挂载都会使旧快照失效。模拟缺少回执时保持待核验，同一操作再次提交没有重复插入。样本未改写。

| 实施顺序 | 通过条件 | 尚未通过时 |
| --- | --- | --- |
| 一、第三方平台只读验证 | 实际加载扩展，在获准的测试项目对比编辑器全文、文件树单文档下载和本地稿。切换两个同名甚至同内容文件，重建视图、打开评论框，验证绑定无误 | 只显示检测结果。若旧版缺少接口，先评估部署方支持的接口或人工复核 |
| 二、单文件往返 | 在可丢弃的测试文件加一行唯一的 LaTeX 注释，服务器回读、独立会话及刷新后均能看到。再在网页改另一行，本地收到，重复检查零写入，撤销和恢复可用 | 不开放自动写入，失败保留备份 |
| 三、并发与故障 | 同时修改同一处、写后立即断网、切项目、未保存本地稿、权限变化、后台重启、中文和超长文档均无误写或重复插入。逐项核对评论和修订 | 未验证的情形保持只读 |
| 四、保存后同步和多文件 | 本地保存事件、外部文件变更及页面变更只触发重新比较，合并短时间内的重复通知。多个文件按配对串行处理，未打开的先等待。官网按自己的适用规则和版本另行验收 | 保留手动单文件模式，不承诺后台全项目同步 |

建议把第一项作为首个可演示成果。在 VS Code 中点击「检查差异」，能准确展示测试项目当前文件与本地稿的差异。刻意在检查中途切换到同名文件时，预览必须失效，不能把新文件当成原稿继续处理。
