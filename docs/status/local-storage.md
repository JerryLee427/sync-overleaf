# local-storage 开发状态

2026-10-10：本角色离线实现已完成，定向 Vitest 66 个用例通过，TypeScript strict 检查通过。未验证真实 Chrome 目录授权，不能称 P0 真实目录实验通过。

公开 API 已实现：`src/adapters/local/index.ts` 导出 `selectLocalRoot(options?) -> Promise<Result<LocalDirectoryHandle>>`、`createLocalAdapter(rootHandle, options?) -> LocalAdapter`、`scanStableLocalProject(adapter, options?)`、句柄结构类型和 `validateLocalPath`；adapter 提供 `queryAccess(mode?)`、用户手势内 `requestAccess(mode?)`、`listTree({signal?, include?})`、`readFile(path, {signal?})`、`writeFileChecked(request)`、`watch(callback, options?)`、`dispose()`。所有可预期错误返回 shared `Result<T>`。恢复句柄只查询权限，不自动弹授权。`listTree` 的 `include` 在进入目录前执行，请用 core ignore matcher 包装；扫描默认单文件／累计 100 MiB、10,000 entries，上限为原型预算而非实测支持承诺。

`src/storage/index.ts` 导出 `openSyncRepository(options?) -> Promise<Result<SyncRepository>>`。repository 的 `createVerifiedBinding({binding,rootHandle,baselines,verification})` 原子保存绑定与全文基线；`getBinding/listBindings/readBaseline/listBaselines` 读取领域数据；`beginOperation` 写入不可复用的意图，`saveBackup(opId,epoch,snapshot,source?)` 返回 `{backupId}`，可直接接入 `writeFileChecked.backup`；随后 `markRemoteSubmitted` → `recordRemoteConfirmation(opId,epoch,SaveEvidence,remoteHash)` → `recordLocalWritten(opId,epoch,FileSnapshot)` → `verifyOperation(opId,epoch,currentLocal,currentRemoteHash)` → `commitOperation`。纯下载可从备份直接记录独立的远端确认。`stopOperation/listRecoverableOperations` 保留不确定状态，`listBackups/exportBackup/pruneCompletedBackups/close` 管理备份。具体入参见 `src/storage/types.ts`；remoteHash 是绑定比较规则的摘要（utf8-lf 文本为逻辑 LF 哈希）。禁止通过未确认操作推进基线，持久恢复没有自动重放 API。

事务只等待 IDB 请求，不跨网络／文件 I/O。storage 使用 core 公开的 `detectPathCollisions` 检查文件和隐含父目录；没有修改核心算法。`src/workers/index.ts` 导出分块 SHA-256 和可释放 dedicated-worker 客户端；adapter 在 Window 中对超过 4 MiB 的捕获字节默认使用 worker，小内容 Web Crypto，worker 不可创建时增量主线程 fallback。watch 支持 Window observer、5 秒前台／30 秒后台轮询以及默认 10 分钟内容复核提示，返回 handle 可 dispose；事件只标 dirty，恢复需调用完整扫描。

依赖：按协作约定由 platform 安装 `idb`、`@noble/hashes`、`vitest`、`fake-indexeddb`；本角色不改 package 或 lock。

备份初值每绑定 200 MiB、每文件保留 20 个已完成操作的版本；同一操作的双端不同备份一起保留。commit 在同一事务中推进基线与修剪已完成历史，待确认任务／未完成操作引用的内容不清理。达到容量上限先暂停；storage estimate 只是前置建议，实际 IDB QuotaExceededError 仍使整个事务失败。确认丢失不能通过 paused → failed 绕过；未知／残缺 schema、正文基线或备份丢失均停写。

2026-10-10 12:16（Asia/Shanghai）验证：`node_modules/.bin/vitest run tests/unit/local tests/integration/storage`：2 个测试文件、66 个用例全部通过；`node_modules/.bin/tsc --noEmit --pretty false`：退出码 0。测试环境 Node 26.9.0、Vitest 5.0.3、fake-indexeddb 6.2.5、idb 8.0.4。覆盖同 size/mtime 的变化、原子保存、更改期间扫描、备份前置与外部保存、写后变化、关闭失败、观察器退化／释放、权限异步撤回、逻辑 LF＋原始 CRLF、持久重开、重复意图、多连接任务互斥、确认遗漏、容量／QuotaExceededError、损坏内容及备份保留。测试使用 adapter fakes 与 fake-indexeddb，未把 fake 句柄 structured clone 当成 Chrome 原生许可证据。

Git 源码／测试提交：`02b7f19`（`feat(local): add checked filesystem adapter and durable sync journal`），12 个本人拥有的文件。提交前获取 `/private/tmp/sync-overleaf-git-commit.lock` 目录锁，确认 index 空、显式添加归属目录、检查 staged diff，再 commit；同一 shell trap 已释放锁。未创建 worktree、未切换分支、未修改 tests/Memo_Template、未提交依赖或其他模块文件。构建和整仓集成由 platform 最后执行；本角色已跑严格类型检查，不自行控制用户浏览器。

写入边界：覆盖前必须持久备份，备份后重读当前文件；写后回读核验。仍存在外部编辑器在检查与 close 之间保存的窗口，不承诺跨编辑器 CAS。未知目录许可、读失败及恢复待确认任务不映射成成功或空树。

待验证：真实 extension-origin picker 用户手势、句柄跨重启 structured clone、权限撤回／恢复、Window FileSystemObserver、后台冻结与轮询时效、真实大文件性能。未申请新 Chrome 权限、未安装扩展、未写线上项目。

后续真实 canary：由用户点击扩展控制台选择专用本地副本；保存句柄后关闭并重开控制台，先 queryAccess，只有用户点击才 requestAccess；撤回权限时 listTree/readFile 必须报 permission-required；同时记录 Window observer 是否存在及 fallback 模式，再在副本中触发原子保存／后台冻结／关闭控制台。这些必须在 extension-origin 真实 Chrome 中执行，离线测试没有替代。worker 在真实扩展 CSP 中启动、大文件内存／耗时和句柄嵌套根 resolve 语义仍待该轮验证。结构新增／删除／改名尚无本角色的写 API，operation journal 拒绝 structure kind，避免绕过预览确认。
