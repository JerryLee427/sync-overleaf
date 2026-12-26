# Core 开发状态

2026-10-10：纯 TypeScript 同步核心实现完成，定向测试与严格类型检查均已实际通过。仅写 `src/core/`、`tests/unit/core/` 和本文件；未修改 package/lock、共享契约、其他模块或 `tests/Memo_Template/`。

## 公共 API

全部从 `src/core/index.ts` 导出，可预期失败统一为共享 `Result<T>`。类型定义由该入口导出，调用方不需要导入内部文件。

| 函数 | 返回值 / 使用边界 |
|---|---|
| `validateRelativePath(path: string)` | `Result<string>`，原字符串，不正规化；拒绝绝对路径、Windows drive 前缀、反斜杠、控制字符、空段、`.` / `..` |
| `compareProjectRoots(localName, remoteName, mode)` | `Result<RootComparison>`，`matches/namesEqual/requireIdenticalRelativePaths`；严格模式逐字符同名，宽松模式只放宽根名；`ok: true` 不等于名称匹配，必须读取 `matches` |
| `detectPathCollisions(paths, options?)` | `Result<PathCollision[]>`；输入为文件路径，也检查隐含父目录。默认按潜在大小写不敏感＋NFC目标报告风险；不改名。显式选项 `caseSensitive/unicodeNormalization` |
| `createIgnoreMatcher(config)` | `Result<IgnoreMatcher>`；matcher 的 `test(path, isDirectory?)` 返回 `Result<{ignored, unignored}>`，`ignores(...)` 返回 `Result<boolean>`。先验证路径，case sensitive。`rules` 为不可变配置快照 |
| `decodeText(bytes, policy='utf8-lf')` | `Result<DecodedText>`：`text` 始终为 LF 逻辑文本，`rawText` 是原始解码文本，`comparisonText` 按 policy 选择，`lineEnding` 保留LF/CRLF，`policy`。无换行文件默认LF；严格拒绝BOM、非UTF8、裸CR、混合换行 |
| `encodeText(text, lineEnding)` | `Result<Uint8Array>`；只接受 LF 逻辑文本，不补/去EOF换行、不丢弃空白；拒绝未配对代理字符，防止UTF8编码静默替换 |
| `reconcileText({base, local, remote})` | `Result<TextReconciliation>`：`action = unchanged/local-to-remote/remote-to-local/converged/merged`，`target/writeLocal/writeRemote/requiresVerification`。冲突返回 `ok:false`，错误码 `TEXT_CONFLICT_*`，无冲突标记文本 |
| `buildTextChanges(before, after)` | `Result<TextChange[]>`，同一before快照的升序、非重叠UTF16坐标；携带 `expectedDeleted`，保护emoji代理对；jsdiff行数组差异＋块内相同Unicode前后缀裁剪 |
| `chooseBinaryVersion({base, local, remote, fallback?, ordering?, preferLatestObserved?})` | `Result<BinaryChoice>`，`action = unchanged/converged/adopt-local/adopt-remote/ask`，`source/reason/writeLocal/writeRemote`；逐字节比较，不复制/写入版本。默认不可排序为 `ok:true, action:'ask'`，不得当作同步成功 |

`DEFAULT_IGNORE_RULES` 也从入口导出。默认包含 `.git/`、`.DS_Store`、`.overleaf-syncignore` 和常见LaTeX临时文件；PDF/bbl/bib/cls/sty不全局排除。完全自定义模式替代默认临时规则；配置文件本身仍默认排除，但用户可显式重新包含。目录重新包含遵守gitignore父目录规则，不自动加载项目 `.gitignore`。

三方合并调用 node-diff3，顺序固定local/base/remote，保留行终止符并开启相同修改去重。双边不同文本时逐hunk检查重叠、同锚点不同插入和基线定位：完整旧片段＋前后3行上下文，逐步扩到10行，文件边界作为锚。共享hunk也必须有唯一上下文。delete/insert无法可靠解释的移动组合停止自动合并。相邻变化若库仍报不确定也保守冲突，允许误报。

二进制排序只有两种显式证据：调用者已经验证的 `verified-edit-order`（newer＋非空evidence），或用户启用 `preferLatestObserved` 后的 `continuous-observation`。后者必须连续观察、相同epoch、不同扫描batch、不同有效安全整数sequence，且reason明确为 `observed-order`，不代表实际编辑先后。同一扫描/冷启动/断续/不同epoch不可排序；此时按明确配置的local/remote兜底或默认ask。没有mtime/revision/ZIP时间比较或删除处理。

## 真实执行的检查

依赖由platform统一安装：node-diff3 3.2.1 / diff 9.0.0 / ignore 7.0.12；无需额外依赖。实现对照已安装包的导出/类型以及 [node-diff3官方API](https://github.com/bhousel/node-diff3#3-way-diff-and-merging)，未使用CDN或在线运行代码。

`./node_modules/.bin/vitest run tests/unit/core`：4个测试文件、113个用例全部通过，最终验证退出码0。覆盖空文件、EOF、空行、emoji、严格UTF8、CRLF写回、前文新增位置变化、相同修改去重、不同段落合并、重叠/同锚点/长重复窗口/扩窗成功/共享歧义hunk/移动冲突、ignore重新包含与大小写、路径碰撞及binary默认ask/断续观察/同一扫描。

`./node_modules/.bin/tsc --ignoreConfig --noEmit --strict --noUncheckedIndexedAccess --exactOptionalPropertyTypes --skipLibCheck --esModuleInterop --module ESNext --moduleResolution Bundler --target ES2022 --lib ES2022,DOM src/core/index.ts tests/unit/core/*.test.ts`：退出码0。使用目标工具链的strict、noUncheckedIndexedAccess、exactOptionalPropertyTypes检查本模块与测试。当前TypeScript对命令行指定文件要求 `--ignoreConfig`，已按实际工具行为调整。验证运行环境为Node 26.9.0 / TypeScript 7.0.2；Node 24兼容性未验证。全仓typecheck/build由platform执行。

## 集成边界及未验证事项

纯核心不依赖Chrome/DOM、无I/O、无提交/基线推进权限。`requiresVerification` 只提醒调用者验证；适配器必须重读目标、备份、核验身份/epoch/generation、确认提交后才能推进基线。byte-exact模式中的CRLF逻辑文本不能直接证明编辑器通道保持原始字节；通道无法保证时应停写，不能据此函数成功放开写入。

真实Chrome/Overleaf身份、权限、未打开文档、服务端确认、协作者可见性、评论/Track Changes、FSA竞态和浏览器生命周期均未由本模块验证。资源上限/大项目性能尚未基准测试；文本合并为保守行级，不承诺语义正确或穷举所有LCS歧义。符号链接、目录授权和结构预览由适配器/协调者负责，路径字符串函数无法验证实体身份。

对其他模块的请求：请使用公开Result及类型，上述 root `matches:false` / binary `action:'ask'` / 文本 `ok:false` 都必须停相应写入。配置改变需重新核验，不自动传播排除项删除。无需共享契约或依赖变更。

Git：实现及测试已提交 `c8205263e58b4a87bec6e21669e054ea9ba32d26`（`feat(core): implement conservative text and binary sync decisions`），仅13个本人拥有文件。提交时原子获取 `/private/tmp/sync-overleaf-git-commit.lock`，检查index为空、显式add、检查staged diff，并由同shell trap释放锁；无push、分支切换或其他模块改动。本记录随后单独提交为状态更新，准确实现哈希以上述commit为准。
