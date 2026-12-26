# Overleaf–Local Sync 技术路线

版本：0.1；调研日期：2026-10-09，文档更新日期：2026-10-10。需求依据：[REQUIREMENTS.md](REQUIREMENTS.md)。本文选定实现技术、模块边界、验证门槛及交付顺序；尚未安装依赖、编写扩展或进行写入实验。

调研分为四个并行方向：Chrome 文件访问与生命周期、Overleaf 源码适配、同步算法与状态恢复、扩展工具链及测试。选型依据主要为官方文档、规范和维护者源码。浏览器 API 有文档支持、Overleaf 源码存在相应机制、当前线上项目实际兼容，是三种不同证据，不互相替代。

## 1. 路线与决策

V1 是纯 Chrome MV3 扩展。用户在扩展控制台选择本地目录；按相对路径与云端配对；首次核验一致后保存共同基线；监听本地保存和云端变化；对文本做行级三方合并，再将局部事务提交到 Overleaf 编辑器。二进制由独立适配器整版本读写。云端页面和扩展控制台均需保持打开；不引入本地进程、Git 中转或自建协同服务器。

根名称宽松模式只是放宽本地根文件夹名与项目标题的比较。两种模式内部路径始终一致，使用同一套路径解析与忽略引擎；V1 不设计逐文件任意映射表或引用改写器。

| 决策 | 选用技术 | 原因/边界 | 需求 |
|---|---|---|---|
| T-01 构建与语言 | WXT（Vite 基础）＋ TypeScript strict，原生 HTML/CSS/TS UI | 多入口与 manifest 构建有现成支持；暂不引入 React/状态框架 | R-08、16、22 |
| T-02 JS 环境 | Node.js 24 LTS＋npm，安装阶段生成 package-lock.json，CI 用 npm ci | 可重现构建；本机已有 Node 26 不等于已配置目标环境 | 开发基础 |
| T-03 目录访问 | File System Access API，extension-origin Window 取得授权 | 目录句柄不经过网页，不要求本地程序 | R-01、03、13 |
| T-04 变化检测 | Window 中 FileSystemObserver；不可用时在控制台轮询 | 事件只标记疑似变化，恢复后补查 | R-16、20 |
| T-05 持久化 | IndexedDB＋idb | 原生支持结构化克隆句柄、Blob 与事务；不用 chrome.storage.sync 存基线 | R-17、19 |
| T-06 三方合并 | node-diff3，保留换行的行 token | 不自写 diff3、不尝试语义合并 | R-09～12 |
| T-07 两方差异 | diff（jsdiff）的数组/行差异 | 从当前云端到合并结果生成 ChangeSpec；不是三方合并替代品 | R-11 |
| T-08 忽略规则 | ignore（node-ignore） | 成熟 gitignore 风格匹配；只支持根级规则 | R-06～07 |
| T-09 内容摘要 | 小内容 Web Crypto SHA-256；大二进制 @noble/hashes 增量 SHA-256 | 原生 digest 不流式；纯 JS 增量避免 V1 引入 WASM CSP 例外 | R-04、14、20 |
| T-10 编辑器接入 | Overleaf 第三方 CodeMirror 扩展入口＋MAIN-world 小桥接 | 使用页面已有 CodeMirror 实例，局部 dispatch 进入正常编辑链路 | R-11、22 |
| T-11 消息与协调 | chrome.runtime 消息/Port、严格判别联合消息、Web Locks | 单一协调者；运行状态不依赖 SW 内存 | R-17、21 |
| T-12 测试 | Vitest＋本地 CodeMirror fixture＋Playwright bundled Chromium；真实 Chrome/Overleaf 手动 canary | mock 不能证明线上适配、目录授权和协同确认 | A-01～16 |

直接依赖在 P0 验证后、P1 建立工程时锁定精确版本及许可证，记录在 lockfile 和测试报告；本文件不把调研当天的版本号写成永久要求。node-diff3、ignore、@noble/hashes 为 MIT，idb 为 ISC，jsdiff 为 BSD 类许可，仍须在采用具体版本时核对 LICENSE 和传递依赖。Node 24 的 LTS 状态见[官方发布表](https://nodejs.org/en/about/previous-releases)，WXT 的多入口布局见[项目结构](https://wxt.dev/guide/essentials/project-structure)。

没有选择裸 Vite 是为了少维护扩展入口、manifest 与测试适配；没有选择自行实现 OT/CRDT 是因为只处理保存后的差异并复用 Overleaf；没有选择 hash-wasm 作为默认是为了保持 CSP 和打包简单。性能数据证明需要时再评估替换，而不是同时引入多套运行时。

## 2. 运行上下文与数据流

```mermaid
flowchart LR
  Disk[用户选定的本地目录] <--> Local[本地文件适配器]
  Local <--> Console[扩展同步控制台 Window]
  Console <--> DB[(IndexedDB 基线/任务/备份)]
  Console <--> Worker[Dedicated Worker 合并/哈希]
  Console <--> SW[MV3 Service Worker 路由/状态]
  SW <--> Isolated[Overleaf ISOLATED content script]
  Isolated <--> Main[MAIN bridge 与版本化适配器]
  Main <--> Editor[Overleaf CodeMirror/文件接口]
  Editor <--> Cloud[Overleaf 服务端]
```

控制台 `sync.html` 是扩展自己的页面，Window 负责目录选择、授权恢复、观察器生命周期和同步协调；计算密集型合并与哈希移到 Dedicated Worker。V1 观察器先放 Window，避免把 Worker 支持细节变成必要依赖。仅复制指定文件字节或纯文本给计算 worker，不向网页提供目录句柄。

MV3 service worker 负责安装/启动入口、打开控制台、绑定标签页与路由消息、badge 状态和可选 alarms 恢复提示。它不拥有持续目录观察器，不用无限 timer/保活技巧维持同步，不以全局变量保存唯一任务状态。官方生命周期说明 worker 可能在空闲后被终止；重建 Port 后读取持久任务。[Chrome 生命周期](https://developer.chrome.com/docs/extensions/develop/concepts/service-workers/lifecycle)。

同步控制台可在后台，但关闭、丢弃、冻结和 Chrome 退出会中止或延迟运行。普通 popup 仅显示状态和打开控制台，关闭 popup 不影响运行。Side Panel 可后续作为替代 UI，不能假设其关闭后仍活着。Offscreen API 不用作隐形常驻同步器，也不通过虚构 reason 绕过生命周期。[Offscreen 文档](https://developer.chrome.com/docs/extensions/reference/api/offscreen)。

FileSystemObserver 在 Chrome 133 桌面发布；相关 Chromium 绑定指向 Window/专用或共享 Worker，不能据此设计成 SW 常驻能力。一般 FileSystemHandle 的 Worker 暴露与实际权限行为另行验证，不在本文笼统断言所有 Worker 都可或不可读写目录。[Chrome 133 发布说明](https://developer.chrome.com/release-notes/133)、[观察器提案](https://github.com/whatwg/fs/blob/main/proposals/FileSystemObserver.md)。

单协调者使用 `navigator.locks` 的绑定级独占锁；另存 ownerEpoch 与 operationId 识别过期消息。普通超时不能强行偷锁，也不能只凭 heartbeat 到期让两个控制台同时写。锁用于同一扩展来源的协调，不锁住本地编辑器、Overleaf 协作者或另一个 Chrome profile。[Web Locks](https://developer.mozilla.org/en-US/docs/Web/API/Web_Locks_API)。

## 3. 本地适配器与连接实现

`LocalAdapter` 提供 `selectRoot`、`restoreRoot`、`queryAccess`、`listTree`、`readSnapshot`、`writeChecked`、`observe` 和受控文件树操作。选择目录只在明确点击中调用 `showDirectoryPicker({mode:'readwrite'})`，恢复后先 queryPermission，需授权时回控制台等待用户点击。句柄保存进 IndexedDB，不存为绝对路径、不放 chrome.storage JSON。是否在扩展来源中完整支持必须由 P0 实测。[File System Access](https://developer.chrome.com/docs/capabilities/web-apis/file-system-access)、[权限持久化](https://developer.chrome.com/blog/persistent-permissions-for-the-file-system-access-api)。

连接顺序是：解析项目身份 → 选择本地根 → 选择模式/内容规则/排除规则 → 列出两端树 → 过滤并检测路径冲突 → 配对 → 获取内容及修订证据 → 全量比较 → 复核变化 → 在一个 IndexedDB 事务中提交绑定和文件基线。失败仅保存诊断，不建立可写绑定。所有扫描均受取消信号控制。

根级默认规则和项目规则按固定次序送入 `ignore`，显式设置大小写敏感匹配，避免库默认忽略大小写改变“相对路径完全一致”的语义。路径用 `/`，目录有尾斜杠；先检查相对路径合法性再匹配，排除目录时遵守父目录与 negation 的规则。插件默认规则与本仓库 `.gitignore` 是两回事。规范与库行为见[Git gitignore](https://git-scm.com/docs/gitignore)、[node-ignore](https://github.com/kaelzhang/node-ignore)。

读取时捕获文件元数据和内容；文件在读取期间失效或有变化就重新取得 File 并有限重试。size/mtime 只能筛选候选。文件树路径冲突另行处理，不用内容相同掩盖大小写或 Unicode 路径问题；目录句柄的身份比较和嵌套根拒绝在 P0 验证。

文本用 `TextDecoder('utf-8', {fatal:true})`，先检查原始 BOM/换行风格；默认仅将 CRLF 转 LF形成逻辑文本，记录 rawHash、logicalHash 和本地换行风格。未知编码、混合行尾按需求拒绝，不使用替换字符容错。云端文档逻辑文本与可下载原始字节分别记录，不能将编辑器字符串当成原始下载字节。

小文件用 Web Crypto，一次获取完整 buffer；初值阈值 4 MiB。大文件按约 1 MiB 分块，用 `@noble/hashes` 增量哈希并在 worker 中计算；只引入 SHA-256 所需模块。初始二进制摘要相同后再逐块比较两端，避免把密码学摘要等价于绝对字节证明。[Web Crypto digest](https://developer.mozilla.org/en-US/docs/Web/API/SubtleCrypto/digest)、[noble-hashes](https://github.com/paulmillr/noble-hashes)。

写入使用 `createWritable`，先备份并核查目标快照，再写入和 close，最后重新读取。其提交行为不构成对所有外部编辑器的 compare-and-swap；不把 writeChecked 的名字当原子保证。读写结果不符时停止推进基线，保存诊断和已捕获版本；不得自动用“恢复”再次覆盖更新的内容。

默认逻辑文本模式的本地写回契约必须包含序列化：合并/云端下载得到 LF 逻辑文本 → 按该文件核验过的 localLineEnding 物化为 LF 或 CRLF → UTF-8编码 → 计算预期rawHash → createWritable写入并回读。末尾是否有换行由逻辑文本保留，不额外补行；二进制不做此转换，发给 CodeMirror 的仍为 LF逻辑文本。若本地换行风格在操作期间变化，重新核验，不用旧元数据覆盖。选择字节一致模式时，不得用logicalHash替代最终rawHash；若当前云端编辑链路不能保持该文件原始字节规则，就报告该模式不支持写入，而非悄悄退化为规范化比较。

## 4. 持久模型与消息契约

IndexedDB 经 `idb` 包装，schema 版本迁移保守执行；升级前保留旧库可导出路径，失败停写。不在一个 IDB transaction 中跨 await 等待网络，否则事务可能提前结束。大 Blob 与任务元数据分别存储，但引用关系在短事务内提交。`chrome.storage.local` 只存小型 UI 偏好/状态镜像。[idb](https://github.com/jakearchibald/idb)、[扩展存储来源](https://developer.chrome.com/docs/extensions/develop/concepts/storage-and-cookies)。

| Store | 主要字段与用途 |
|---|---|
| bindings | bindingId、origin/projectId、rootHandle、displayName、mode、contentPolicy、ignoreRules/version、schemaVersion、binaryPolicy、status |
| files | bindingId＋relativePath、remoteEntityId（若验证可得）、kind、baseContentRef、baseLogicalHash、lastVerifiedLocalRawHash、remoteRevisionEvidence、localLineEnding |
| contents | 内容地址化的文本/Blob，存长度、SHA-256、类型；只用于基线/备份/任务目标，不放云同步存储 |
| operations | opId、ownerEpoch、路径、操作种类、原 L/R 摘要与内容引用、目标引用、phase、attempt、确认与失败信息 |
| conflicts | base/local/remote refs、原因、用户候选结果和重新核验状态 |
| observations | 每绑定递增发现序号、origin、contentHash、continuityEpoch；离线/重建扫描打断可排序性 |
| backups | 文件/版本引用、来源、产生任务、保留原因、可清理状态 |

运行消息使用 TypeScript 判别联合并做运行时验证，类型声明不等于验证输入。信封包含 protocolVersion、sessionId、bindingId、requestId/opId、projectId、editorEpoch/docId（如适用）、payload 大小限制。接收未知字段组合、错误来源或过期任务时拒绝；不提供 eval、任意 URL fetch 或任意本地路径命令。

MAIN bridge 只接收 `probeCapabilities`、`readActiveDocument`、`applyTextChanges` 等最小命令；云端文件适配器可另提供枚举和指定文件传输。所有文件操作由扩展引擎根据已绑定清单发起，网页的 unsolicited 请求不能直接触发本地读写。

## 5. 文本合并与局部事务

先按 R-09 的 B/L/R 决策表消除无需合并的情形。需要合并时，使用 `node-diff3`，参数顺序明确为 local/base/remote，并用单侧变更测试防止误传。输入为保留 LF 终止符的行 token；空文件、末尾无换行、连续空行均可无损往返。合并时不忽略空白，不输出库默认的冲突标记到用户文件。[node-diff3](https://github.com/bhousel/node-diff3)。

启用库支持的相同修改去重，另外为同一锚点的不同插入、重复行歧义、移动块等增加保守冲突检测。库返回“无冲突”不是语义正确证明；算法语料包含双向交换 local/remote、不同行号位移和 EOF 情况。不能把 line-level 模式称为字符级精确合并。

V1 的附加判据明确为：两边在 B 的同一插入边界加入不同内容直接冲突；对于双边变更中的每个 hunk，以被改动旧片段及前后各3行构成完整锚定窗口，在 B 中计数，插入 hunk 使用两侧相邻上下文，文件首尾采用边界标记。窗口有多个匹配时逐步扩到各10行；仍不能唯一定位就判“重复上下文，需人工合并”。删除/新增组合不能可靠识别移动时不自动推断移动。窗口规则是有界、允许误报的保守检查，不声称穷举所有最优LCS对齐或理解修改意图；语料测试须包含长重复段落、相邻hunk、同内容双边插入以及扩窗后仍歧义的情况。

得到目标 M 后，用 `diff` 的数组差异将 R→M 转为一组 ChangeSpec。token 偏移转换为 JavaScript UTF-16 字符位置，与 CodeMirror 坐标对齐；用 emoji/代理对验证。所有范围相对同一 R，排除重叠、检查待删除片段，再作为一个事务 dispatch，而不是循环修改导致后续偏移失效。[jsdiff](https://github.com/kpdecker/jsdiff)、[CodeMirror 事务说明](https://codemirror.net/docs/guide/)。

MAIN 内维护 editorEpoch 和每次文档变化递增的 generation。控制台异步合并后发回预期 epoch/generation 和 patch；bridge 在同一同步调用中校验身份、generation、删除片段，再 dispatch，中间不得 await。校验失败重新抓取并重算。generation 只保护本页捕获至提交的时间窗，不是服务端修订号，也不是网页安全凭证。

云端确认后如又有合法新修改，不能仅因全文不等于 M 就判“提交失败”并重放。记录已确认操作及其对应修订，后续修改作为新变化处理；无法获得这种证据时进入待确认/恢复路径。

## 6. Overleaf 适配器：最先验证的风险点

源码参考快照固定为 `28ad3b03b71cb4311decdcb55c36b33ec10d72db`，该 SHA 在本次调研中可访问；不声称它是用户 SaaS 正在运行的版本，也不声称是永久最新提交。[源码提交](https://github.com/overleaf/overleaf/commit/28ad3b03b71cb4311decdcb55c36b33ec10d72db)。

### 6.1 可由源码支持的文本入口

在 MAIN world 监听 `UNSTABLE_editor:extensions`，取得页面导出的 CodeMirror 对象，向 extensions 数组加入自定义 ViewPlugin；在构造、更新、destroy 中捕获 EditorView 生命周期。晚注入时尝试源码提供的 `editor:extension-loaded` 通知重装载，但必须验证不会破坏其他扩展。不得把 npm 中另一个 CodeMirror 实例的类对象传入 Overleaf 造成实例不兼容。[第三方入口](https://github.com/overleaf/overleaf/blob/28ad3b03b71cb4311decdcb55c36b33ec10d72db/services/web/frontend/js/features/source-editor/extensions/third-party-extensions.ts)。

普通本地编辑事务会经 Overleaf 自身 realtime adapter 进入协作路径，这是从源码可作出的机制推断；ShareLatexOT 与 history-OT 两条路径均存在，必须测试当前站点实际路径。扩展不直接冒充 remote 事务，也不自行复刻 OT。入口明确 unsupported、可能无预警变化，因此按能力探测和适配器版本停写，不以页面能打开就判兼容。[实时桥接](https://github.com/overleaf/overleaf/blob/28ad3b03b71cb4311decdcb55c36b33ec10d72db/services/web/frontend/js/features/source-editor/extensions/realtime.ts)。

### 6.2 必须补齐的四个能力

| 能力 | 主选实现路线 | P0/P3 通过证据 | 未通过处理 |
|---|---|---|---|
| 当前文档身份 | 版本化适配器将文件树 entity ID、项目 ID、当前 DocumentContainer 与 view 生命周期交叉验证；UI 选中项仅辅助 | 切换/关闭/重开同名文档不会错配，内容一致性与身份同时检查 | 只读诊断，不发事务 |
| 服务端确认 | 适配私有文档模型的 pending/inflight/recentAck 和确认修订，并配合独立服务端内容核查 | 本页 dispatch、服务端 ack、刷新后内容与协作者可见结果对应；模拟 ack 丢失不重放 | 显示 submitted/unconfirmed，不推进基线 |
| 未打开文档 | 主选由用户为同步指定一个专用 Overleaf 项目标签页，在该页按清单串行激活文件并重新校验；用户编辑页不被抢焦点 | 后台/专用页打开文件、view重建、保存确认及恢复均通过 | 只声明已打开文件原型，不能交付整项目功能 |
| 文件树/二进制 | 适配器封装经验证的同源文件树、下载、multipart上传及结构操作；UI控制作为受控后备 | 文本和fileRef正确识别；二进制往返哈希；错项目、失败、替换竞态测试 | 禁用对应写能力，不伪装成功 |

第三方扩展事件只提供编辑器相关对象，不直接提供文档 ID、文件树、DocumentContainer 或 ack API。源码中的私有对象有 `getSnapshot/getVersion/getInflightOp/getPendingOp/getRecentAck` 等机制，但如何在当前站点安全取得并关联，是 P0 必须交付的证据，不能在开发时直接假定全局对象存在。[DocumentContainer](https://github.com/overleaf/overleaf/blob/28ad3b03b71cb4311decdcb55c36b33ec10d72db/services/web/frontend/js/features/ide-react/editor/document-container.ts)、[ShareJS 确认逻辑](https://github.com/overleaf/overleaf/blob/28ad3b03b71cb4311decdcb55c36b33ec10d72db/services/web/frontend/js/features/ide-react/editor/share-js-doc.ts)。

若无法访问可用私有状态，单文件“安静窗口＋重新读取服务器内容确认”的降级只可用于明确受限的原型；DOM 中没有 Saving 字样、本页内容回读或网络返回 200 都不是普遍的确认协议。自动并发模式不得仅靠这些启发式上线。无法建立可靠确认时应报告该能力受阻，不自动改为整文本上传。

### 6.3 文件通道与传输边界

在 P0 记录具体方法、URL 模式、参数、CSRF 来源、返回 schema、entity ID 与修订语义；都限制在用户所选实例/项目，不能在调研文档中猜出端点就当稳定 API。使用当前登录页面的合法会话，不导出 cookie；CSRF 处理仅限适配器内部，不存入日志。

浏览器扩展 runtime 消息采用 JSON 序列化，不能假设 ArrayBuffer/Blob 自动无损传输。V1 文件通道分块传递：MAIN↔ISOLATED 可用结构化克隆；经过 runtime 的部分编码为有界 base64/数字块，附 opId、chunkIndex、长度和总摘要，消费者实施背压；原型块上限 256 KiB，生产参数由内存测试确定。若改用扩展来源直接 fetch 下载，需独立验证 credentials/CORS/host permissions，不把它当免验证捷径。全部远端响应按不可信输入处理。[Chrome 消息机制](https://developer.chrome.com/docs/extensions/develop/concepts/messaging)。

普通 ZIP 导出可用于首次诊断和独立核查，不作为高频增量数据源或默认原子快照。若原型需要在浏览器内解析 ZIP，选择本地打包的 `fflate`，限制总解压字节、文件数、重复路径和越界路径；该依赖仅在端点验证确有需要时纳入。生产优先逐文件/修订读取。[fflate](https://github.com/101arrowz/fflate)。

## 7. 状态机、恢复与二进制策略

绑定级状态映射需求文档的用户状态；文件操作级持久状态为：

```text
PLANNED -> BACKED_UP -> REMOTE_SUBMITTED -> REMOTE_CONFIRMED
        -> LOCAL_WRITTEN -> VERIFIED -> COMMITTED

可从任何执行阶段进入 PAUSED / CONFLICT / UNCONFIRMED / FAILED。
纯下载无 REMOTE_SUBMITTED；纯上传仍需检查本地是否又变化。
```

副作用之前先在短 IDB 事务中保存操作意图与输入/目标引用，备份落地之后才能写。文本双边合并主路径先提交云端，再确认；此时本地若又修改，不能写回旧 M，须以本操作捕获的 L 与新本地快照、已确认云端结果重新比较。一个文件只允许一个未完成写操作，后来的触发合并成 dirty 标记。

COMMITTED 只在两端确认共有对应内容后更新基线；云端已确认、本地尚未写成功等状态单独持久化。没有跨文件/网络/磁盘的事务，不能称全项目原子同步；恢复按文件/结构批次的依赖顺序核查。

恢复时对照原内容、目标内容与实际内容：实际等于目标时验证并完成，不重放；实际仍等于原状态时依据远端证据决定是否可重试；实际是第三种内容时重新合并或冲突；若提交可能成功却没有可靠确认，保留 UNCONFIRMED。opId 只能做扩展内去重，不自动成为 Overleaf 服务端幂等键。

二进制不经过 diff3。单边变化直接选该端完整字节；两端相同去重；两端不同按 R-14 策略。不要比较本地 mtime 与云端 revision。可选“最近发现”仅使用同一协调者的连续观察序号，并在离线/冷启动/同一扫描发现双边变化时标记不可排序，回到用户预设方向或询问。自身写入与预期摘要匹配的事件不生成新观察版本。

二进制上传、删除和重命名不享有文本 OT 的保护。在检查到的公开结构更新路径里有服务内部锁/版本递增，但未看到调用者 expected-hash/revision 前置条件；这不等于 hosted 全系统没有其他保护，也不能据此承诺安全 CAS。覆盖前备份、重读目标、上传后回读只能降低风险；用户选择单版本策略本身允许舍弃另一版本，但不应谎称捕获了竞态窗口内从未读到的内容。[上传控制器](https://github.com/overleaf/overleaf/blob/28ad3b03b71cb4311decdcb55c36b33ec10d72db/services/web/app/src/Features/Uploads/ProjectUploadController.mjs)、[实体更新](https://github.com/overleaf/overleaf/blob/28ad3b03b71cb4311decdcb55c36b33ec10d72db/services/web/app/src/Features/Project/ProjectEntityMongoUpdateHandler.mjs)。

结构操作独立批次，V1 用户预览后执行；墓碑记录已确认的删除，读取失败不能创建墓碑。先验证目标不存在/身份一致再执行，处理中断时不把半批次当成功，不用内容哈希独自推断改名。

## 8. 性能与调度初值

以下是原型配置初值，不是基准结果：保存防抖 750 ms，每文件等待稳定最多 3 秒后重新评估；本地扫描/哈希并发 2，云端写操作串行，每项目同时一个写入任务。页面活跃且 observer 不可用时 5 秒扫描元数据，后台退化到 30 秒，所有恢复事件补做内容核验；正常情况下约每 10 分钟有界完整核验，可根据项目大小调整。

云端以已打开文档事务事件为快路径，文件树/未打开文件依赖已验证接口的低频扫描，初始不快于 30 秒并采用退避。这意味着未打开文档发现延迟可能更高；R-20 的 5 秒目标先仅对有事件通道的活动文本路径测试，不能外推至整项目。数据明确后修订产品时效。

Chrome alarms 只作恢复提示/活跃运行时唤醒信号，不承担秒级计时，设备休眠不会被它唤醒；启动检查并重建所需 alarm，不依赖较新版本的持久化选项。[Chrome alarms](https://developer.chrome.com/docs/extensions/reference/api/alarms)。

全量核验分批让出主线程；大文件分块并实施背压。合并耗时过长、内存预算不足或云端持续变化时暂停该文件并提示，不无限重算。备份按需求 200 MiB/20版初值实行引用计数清理，pending refs 不清理；通过 storage estimate 和捕获 QuotaExceededError双重处理，不保证浏览器存储永不被清理。

P95延迟、网络请求数、读写字节量、worker耗时、内存峰值、漏事件恢复和断点耗时写入测试报告。观察器只是降低重复扫描开销，不能替代一致性验证。

## 9. 权限与安全实现

host permissions 仅限实际支持的 `https://www.overleaf.com/*` / `https://overleaf.com/*`，content script 匹配进一步收窄为 `/project/*`；运行时确认 origin/projectId。使用 `storage`、必要的 `scripting` 和可选 `alarms`；能用返回的 tabId 路由就不请求宽泛 `tabs` 权限。权限清单在 P0 manifest 验证后冻结，不请求 cookies、debugger、nativeMessaging 或 `<all_urls>`。

Chrome content script 默认在 ISOLATED world，与 MAIN 不共享 JS 对象；单独将最小页面 bridge 打包注入 MAIN，隔离文件系统权限。[content scripts](https://developer.chrome.com/docs/extensions/develop/concepts/content-scripts)、[scripting](https://developer.chrome.com/docs/extensions/reference/api/scripting)。

MAIN 与页面处于同一世界，页面可以观察/伪造 bridge 消息；origin/source/session nonce 只能减少串线，不是抵御页面本身的认证边界。ISOLATED/扩展端仍须核验任务由扩展发起、目标属于绑定、消息尺寸和操作阶段合法。默认信任用户明确同步的 Overleaf 内容作为该项目数据，但不信任页面要求读取其他路径或执行代码的请求。

MV3 所有可执行代码本地打包，不加载 CDN、远程脚本或动态下载执行，不用 eval/new Function。noble-hashes 的选择避免了 V1 为 WASM 放宽 CSP；未来引入 WASM需重新审查。日志移除正文、二进制、token、cookie和认证请求头，诊断导出须可预览。[MV3 安全要求](https://developer.chrome.com/docs/extensions/develop/migrate/improve-security)。

## 10. 目录职责

下列源码/测试/脚本目录已经创建，当前为空；没有 `.gitkeep`。目录中的未来文件名只表示计划，不是已生成代码。WXT 将配置 `srcDir: 'src'`，入口放 `src/entrypoints/`。

```text
docs/                    需求与技术路线（已有文档）
research/                历史调研和只读核验记录（已有文件）
src/
  entrypoints/           WXT 的 background/content/popup/sync 页面入口
  background/            标签页注册、消息路由、badge/恢复提示
  content/               ISOLATED 中继及页面生命周期
  page-bridge/           MAIN 中 CodeMirror 及私有站点适配入口
  core/                  纯同步决策、三方合并、路径/范围、状态机
  adapters/
    local/               FSA 读写、观察、扫描和权限
    overleaf/            云端接口契约、能力探测和确认逻辑
  storage/               IndexedDB schema、日志、内容与备份
  ui/                    连接向导、控制台、差异和冲突视图
  shared/                消息 schema、数据类型、错误码
  workers/               合并与哈希计算 worker
public/                  未来打包的静态资源
scripts/                 将来的构建/审计辅助工具
tests/
  Memo_Template/         原有3文件样本，保持原样
  fixtures/              将来的离线编辑器、协议和边界语料
  unit/                  纯逻辑用例
  integration/           存储/适配器与故障恢复用例
  e2e/                   打包扩展浏览器用例
```

core 不依赖 Chrome 或 DOM；adapter 实现可替换；UI 不直接写文件/发云端编辑；page-bridge 不导入存储或本地适配器。空目录不能被 Git 记录，第一次加入实际文件时才进入版本控制，不为此制造占位代码。

## 11. 实施阶段与放行条件

| 阶段 | 实现内容 | 必须交付的证据 | 未通过时 |
|---|---|---|---|
| P0 能力原型 | 最小WXT扩展；目录选择/重启恢复；observer；Overleaf view、文档身份、提交确认；单个二进制往返；专用标签页方案 | 真实Chrome版本、适配器证据、受控测试项目记录、权限/断线/刷新结果；不把mock当通过 | 记录能力缺口；不能冻结“整项目自动同步已可行” |
| P1 只读连接 | 严格/宽松根模式、路径碰撞、ignore、内容规则、基线持久化 | A-01～04及授权失败、稳定扫描测试 | 保持只读；不自动修复差异 |
| P2 本地同步核心 | node-diff3包装、局部patch、状态机、备份/日志、二进制策略 | A-05～06、08～10、13的离线故障语料；恢复幂等 | 不接生产写入 |
| P3 手动端到端 | 选定文本局部编辑与确认、本地下载、二进制替换、用户预览结构批次、未打开文件 | A-07～11、16在真实测试副本通过；云端协作者结果可见 | 明确限制具体能力，不能偷用全文覆盖 |
| P4 自动运行 | observer防抖、补扫、后台/冻结/重启恢复、多标签去重、限流 | A-12～15、100/1,000文件基准；恢复日志 | 回退手动或降低频率，修订时效指标 |
| P5 发布准备 | 打包、权限/许可证检查、兼容性canary、用户状态与恢复说明 | 全部验收映射、已知限制、精确依赖和测试浏览器版本 | 不发布；发布本身需另行明确授权 |

P0 的单文件成功是风险验证，P3 整项目能力通过后才可称项目同步器。实现过程中不自动在用户当前正文中试写；使用现有样本的专用副本，并在原型测试任务中明确写入范围。此阶段没有执行这些实验，也没有生成 package.json或锁文件。

## 12. 测试与开发规则

Vitest测试核心纯函数；用 fake-indexeddb 或真实浏览器分别覆盖状态机/事务行为，二者结果不能互相替代。使用 WXT 提供的 fake browser 测消息分支，不把fake API成功当权限/生命周期成功。[WXT 单元测试](https://wxt.dev/guide/essentials/unit-testing)。

集成 fixture 应装真实 CodeMirror、模拟不稳定入口、文档切换及可控确认服务；对超时、重复事件、确认丢失、旧epoch消息、两次本地保存注入故障。不要仅测试实现中已经写死的返回值；主要断言是内容保存、操作不重复与基线推进条件。

E2E 用 Playwright 自带 Chromium 的 persistent context 加载构建扩展。官方文档指出不能把普通 Chrome/Edge 的命令行侧载当作通用测试方案。原生目录 picker与重授权需真实用户手势；CI可注入adapter或使用浏览器测试文件系统验证逻辑，但不能声称已覆盖真实目录许可。[Playwright 扩展测试](https://playwright.dev/docs/chrome-extensions)、[WXT E2E](https://wxt.dev/guide/essentials/e2e-testing.html)。

发布前在本机真实 Chrome 和专用 Overleaf 项目手动 canary：双端不同段落、重叠修改、binary替换、评论/Track Changes、关页与断网、未打开文档、提交未知及重连。不将真实账户凭证放CI，不对真实账户运行自动大规模写入。

P1起配置 `typecheck`、`test:unit`、`test:integration`、`build`、`test:e2e` 和 `check:manifest` 等 npm scripts；这些命令是计划接口，目前不可运行。CI顺序为 npm ci → 类型与核心测试 → 构建/manifest/CSP检查 → 浏览器测试；依赖更新审查许可证/包体积/运行时兼容，产物不提交。npm lockfile用来固定依赖树，不能替代源码兼容实测。[npm ci](https://docs.npmjs.com/cli/commands/npm-ci/)、[TypeScript strict](https://www.typescriptlang.org/tsconfig/strict)。

项目主要语言为TypeScript。如出现Python辅助审计或语料生成脚本，用 uv 管理，避免引入无关Python运行时依赖到产品。Git提交遵循用户要求：修改完成并检查后，获得许可再commit；初始化仓库不代表允许提交或推送。

## 13. 研发前应持续跟踪的未决风险

最重要的未决项是 Overleaf 的文档身份与可靠提交确认，其次是未打开文件和文件树接口、扩展来源下的目录权限与观察器、后台控制台的冻结行为。它们各自有具体 P0/P3门槛；不通过时应该收缩承诺或重新评估，不堆更多合并算法掩盖接入问题。

当前不承诺跨任意本地编辑器原子写入、不承诺二进制真实全局最新、不承诺自动保留所有Overleaf评论/修订元数据，也不承诺私有接口跨版本稳定。对这些边界，已经选定的产品行为分别是保存后同步与备份、不可排序时明确兜底、兼容性检查停写、版本化适配器和发布前canary。

旧研究与正式文档冲突时，以需求文档为功能依据、本文为工程决策依据。后续发现新的平台限制应同时更新验收条件、能力状态与用户可见说明，而不是仅在代码里增加隐藏回退。
