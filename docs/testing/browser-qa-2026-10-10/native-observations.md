# 真实 Chrome 的只读 UI 证据摘要

2026-10-10（Asia/Shanghai），通过 CUA `cua.getApp('com.google.Chrome')` 和 native getAXState/点击，专用 QA 标签页。没有用 shell/Playwright/CDP 操作用户 Chrome，没有执行 JS 注入或安装扩展。下列是观察的去敏摘录，不是原始 AX 全树。

`chrome://extensions/` 搜索 `Overleaf`：显示“未找到任何搜索结果”。开发者模式原已打开，未切换。没有点击“加载未打包的扩展程序”，未改变权限、已安装扩展或个人资料。

`chrome://version/`：`Google Chrome 154.0.8037.59 (正式版本) (arm64)`；`macOS 版本27.0.1（版号26A434）`。与磁盘待重启版本区分，不保存个人资料路径、变体字符串或其他用户状态。

早期当前浏览器页面一度显示 `ERR_CONNECTION_CLOSED`，其后另一个已有 Overleaf 页面显示 “You're offline”。这些是短暂观察；指定项目稍后加载成功，不能据此声称指定项目一直离线或无法访问。

打开获准查看的测试项目后，页面标题为 `Memo_Template - Online LaTeX Editor Overleaf`；文件树 `main.tex`、`Overleaf-logo.jpg`、`texMemo.cls`；main.tex 为选中并有 Source Editor。未保存文本值。

点击 texMemo.cls 文件树行后：`row (selected) texMemo.cls`，`标签 (selected) texMemo.cls`，有 Source Editor。点击 Overleaf-logo.jpg 行后：`row (selected) Overleaf-logo.jpg`，`标签 (selected) Overleaf-logo.jpg`，显示 `图像 Overleaf-logo.jpg` 和 Download 链接。未点击下载、上传、编译、分享、菜单动作或输入正文。

最后重新选择 main.tex，确认 `row (selected) main.tex` 与 `标签 (selected) main.tex`，关闭本角色新开的 QA 浏览器标签页。没有关闭用户原有标签页。

上述观察仅证明网页 UI 文件可访问及切换。没有装载本扩展，所以无真实 extension-origin、MAIN/ISOLATED 诊断、文档身份 provider、服务端 ACK、云端字节或内容一致性证明。没有保存包含其他工作正文/账户信息的屏幕截图。
