# Crossnote Docs Server

把文档目录变成可搜索的浏览器文档库。Windows 管理窗口通过 SSH 接入多台 Linux 或 Mac，在同一个页面浏览本地和远端文件。本地 Markdown 可以直接编辑和保存。远端挂载按目录授予写回权限，支持文本、Word、Excel 和 PDF 网页编辑，以及拖拽上传、下载和重命名。

- [支持的文件](#支持的文件)
- [按平台启动](#按平台启动)
- [配置文档目录和端口](#配置文档目录和端口)
- [接入远程文档](#接入远程文档)
- [浏览和编辑文档](#浏览和编辑文档)
- [局域网部署](#局域网部署)
- [常见问题](#常见问题)
- [构建与发布](#构建与发布)

## 支持的文件

| 文件类型 | 浏览器中的操作与限制 |
| --- | --- |
| Markdown（`.md`、`.markdown`、`.mdx`） | 本地文件使用 Crossnote，支持 Mermaid、标题目录、相对路径图片和编辑保存。远端支持表格、标题链接和挂载目录内的 PNG、JPEG、SVG 等图片。开启编辑的挂载可保存到原文件。远端 Mermaid 以代码块显示。 |
| PDF（`.pdf`） | 支持点选替换或删除正文、添加文字、增删可识别水印，以及旋转和删除页面。编辑后可另存副本，开启写回的远端挂载可保存回原文件。 |
| Word（`.docx`） | 可切换「适应宽度」和「原始大小」，按标题级别在目录中跳转。开启写回的远端挂载可编辑正文和表格中的普通文字。字体、复杂表格和分页可能与桌面 Word 有差异。旧版 `.doc` 可先转换为 DOCX 或 PDF。 |
| Excel（`.xlsx`） | 支持查看和切换工作表、按行和列翻页。开启写回的远端挂载可编辑工作表中的单元格。预览大小上限为 16 MiB。旧版 `.xls` 可先另存为 XLSX。 |
| JSON（`.json`） | 可切换格式化、原文和自动换行。单文件预览上限为 16 MiB。 |
| JSON Lines（`.jsonl`） | 从 v1.0.7 起，本地和远端文件均按需分段读取，超过 16 MiB 也可直接打开。每页最多 100 行，支持前后翻页、格式化本页和自动换行。超长单行分段显示并保留原行号，无效 JSON 单独标记。 |
| XMind（`.xmind`） | 可切换工作表、折叠分支和缩放。支持 `content.json` 和 XMind 8 的 `content.xml` 文档，单文件预览上限为 32 MiB。 |

## 按平台启动

在 [GitHub Releases](https://github.com/air5005/crossnote-docs-server/releases) 展开所选版本的 **Assets**，下载对应平台的包。便携版带有 Node.js 和运行依赖，完整解压后即可启动。Lite 包和源码使用系统安装的 Node.js。

### Windows x64 便携版

1. 完整解压 `crossnote-docs-server-windows-x64.zip`，双击 `CrossnoteDocs.exe` 打开管理窗口。
2. 在「文档目录」输入本机路径，选择 Windows 提示的文件夹并按 Enter 添加，也可点「浏览…」选取。可重复添加多个目录，或用「选择 YAML…」载入已有配置。
3. 本机试用时，监听地址用 `127.0.0.1`，端口用 `8080`。点「启动服务」，等状态变为「运行中」后点「打开文档库」。
4. 修改目录、地址或端口后点「保存并应用」。运行中的服务会短暂重启，可在「运行日志」查看结果。

窗口默认把配置保存到 `%LOCALAPPDATA%\CrossnoteDocsServer\config.yaml`。已有配置时，也可在解压目录打开 PowerShell，任选一条命令启动管理窗口和后台服务。

```powershell
.\CrossnoteDocs.exe --start
.\CrossnoteDocs.exe --start ".\config.yaml"
```

点「最小化到托盘」后服务继续运行。双击通知区域的 Crossnote 图标可恢复管理窗口。关闭管理窗口或从托盘菜单选「退出」，会停止该窗口启动的服务。

### Linux x64 便携版

解压 `crossnote-docs-server-linux-x64.tar.gz` 后，在解压目录运行以下命令试用。

```bash
./start.sh ./examples
```

浏览器打开终端输出的网址，默认是 [http://127.0.0.1:8080](http://127.0.0.1:8080)。将 `./examples` 换成自己的文档目录，或用 `./start.sh --config ./config.yaml` 读取配置。按 `Ctrl+C` 结束前台服务。

长期运行可用 `crossnote.sh` 在普通用户权限下管理后台服务，需要系统提供 `flock`（通常来自 `util-linux`）。

```bash
./crossnote.sh start --config ./config.yaml
./crossnote.sh status
./crossnote.sh logs
./crossnote.sh logs -f
./crossnote.sh reload
./crossnote.sh stop
```

`start` 等待服务开始监听后返回终端。它也接受文档目录、`--host` 和 `--port` 参数。`reload` 会先校验配置，再用上次的启动参数重启。按 `Ctrl+C` 退出 `logs -f` 时，后台服务继续运行。

日志文件位于 `${XDG_STATE_HOME:-$HOME/.local/state}/crossnote-docs-server/` 下对应安装目录的 `service.log`，也可用 `CROSSNOTE_STATE_DIR` 指定状态目录。升级时先在旧目录执行 `./crossnote.sh stop`，再把配置复制到新目录。如果配置用了相对路径，复制后请核对它们仍指向原文档。

### macOS 通用便携版

下载 `crossnote-docs-server-macos.tar.gz`。一个包同时包含 Apple 芯片（arm64）与 Intel（x64）所需的 Node.js 和运行依赖，`start.sh` 会自动选择匹配的版本。内置的 Node.js 24 官方运行时要求 macOS 13.5 或更高版本。[Node.js 24 平台说明](https://github.com/nodejs/node/blob/v24.x/BUILDING.md#official-binary-platforms-and-toolchains)

完整解压后，在终端进入解压目录，任选一条命令启动。

```bash
./start.sh ./examples
./start.sh --config ./config.yaml
```

在浏览器打开终端输出的地址。macOS 版通过终端以前台方式运行，关闭服务时按 `Ctrl+C`。

### Lite 包与源码

`crossnote-docs-server-v<版本>-lite.zip` 包含项目源码和 Windows 启动器。使用 Lite 或源码前，请安装 **Node.js 22 或更高版本**，再进入项目根目录安装运行依赖。

```bash
npm install --omit=dev
```

更新源码时，如果沿用已有的 `node_modules`，请在工程根目录运行 `node scripts/patch-crossnote.mjs`，再重启文档服务，使 Crossnote 加载草稿预览支持。

从 Git 源码运行 PDF 编辑器时，安装依赖后执行 `npm run build:pdf-tool`，以 Go 1.26 或更高版本构建本机 PDF 处理组件。便携包和 Lite 包已包含对应组件。远端 PDF 在本机渲染和编辑，通过远端节点读取原文件或写回修改。

Windows PowerShell 若限制执行 `npm.ps1`，可用 `npm.cmd install --omit=dev`。安装完成后，Windows Lite 用户可双击 `CrossnoteDocs.exe`，源码用户可双击 `windows/start.cmd`。两者都能使用上面的 Windows 管理界面。源码也支持用 `windows\start.cmd "C:\path\config.yaml"` 打开指定配置。

Windows、Linux 和 macOS 都可在终端以前台方式启动。任选一条命令运行，Windows PowerShell 使用 `npm.cmd` 时，将示例里的 `npm` 替换为 `npm.cmd`。

```bash
npm start -- ./examples
npm start -- --config ./config.yaml
```

Linux Lite 或源码也可以用 `./crossnote.sh` 管理后台服务。

## 配置文档目录和端口

日常使用建议复制 [config.example.yaml](config.example.yaml) 为 `config.yaml`，再按需调整。Windows 管理窗口也可以直接编辑并保存这些设置。

```yaml
host: 127.0.0.1
port: 8080
directories:
  - ./examples
  # - ./manuals
```

| 设置 | 含义 |
| --- | --- |
| `host` | 监听 IP，默认 `127.0.0.1`。 |
| `port` | HTTP 端口，默认 `8080`。 |
| `directories` | 可用绝对路径，也可用相对 YAML 文件所在目录的路径。Windows 绝对路径可写成 `'D:\Docs'`。仅使用远程文档时，可在 Windows 管理窗口使用空列表 `[]`。命令行启动仍需本地目录。 |
| `remoteNodes` | Windows 管理窗口维护的 SSH 节点列表。每个节点包含名称、IP、SSH 端口、用户名、主机指纹、挂载目录和已保存的加密密码。 |

直接传入目录可以临时试跑。含空格的路径请加引号，命令行上的相对目录以当前终端目录为基准。

```bash
npm start -- "./Project Docs" ./manuals --port 8081
```

同时使用 YAML 和命令行时，`--host` 和 `--port` 覆盖 YAML 设置，命令行指定的文档目录追加到 YAML 的列表。

## 接入远程文档

从 `v1.0.6` 起，可以在 Windows 管理窗口接入 SSH 节点。下载 Windows x64 便携包，解压后打开 `CrossnoteDocs.exe` 即可开始配置。[下载最新正式版](https://github.com/air5005/crossnote-docs-server/releases/latest)

Windows 管理窗口可以通过 SSH 把远程目录接入当前文档库。支持 Linux x64、Linux ARM64、macOS Intel 和 macOS Apple Silicon。远端需要已经启用 SSH 密码登录、SFTP、远程命令执行和 SSH TCP 转发。使用能读取目标目录且主目录可写的普通账号即可。macOS 上需要开启「远程登录」，受隐私保护的目录还需要对应的系统权限。

Windows 便携版和 Lite 包均已内置四种架构的节点程序。便携版解压即可启动，Lite 需先安装 Node.js 和项目依赖。从源码启动时，请在 Windows 安装 Node.js 22 或更高版本和 Go 1.25 或更高版本，然后在项目根目录运行以下命令。

```powershell
npm.cmd install --omit=dev
npm.cmd run build:remote-node
.\windows\start.cmd
```

1. 在现有 Windows 管理窗口点「启动服务」，等状态变为「运行中」，再打开「远程节点」。
2. 填写显示名称、IP、SSH 端口（通常是 `22`）、用户名和密码。输入远程文档的绝对路径，例如 Linux 上的 `/srv/docs` 或 macOS 上的 `/Users/alex/Documents`，点「添加目录」加入列表。一个节点可添加多个目录。
3. 点「部署并连接」。首次连接时，将显示的 SHA256 指纹与服务器管理员通过可信渠道提供的值核对，一致后确认。管理端随后识别系统和 CPU、通过 SFTP 上传 Go 节点并启动。
4. 点「打开文档库」。在文件树的「全部」或「远端」视图里，远程目录按服务器 IP 分组。点击 IP 可收起或展开这台服务器的所有挂载目录。「查找文件」也可以打开远端文件。已打开的页面会定期同步节点状态，也可以点「刷新」。

节点只监听远端回环地址，文件流经 SSH 隧道返回。无需 SMB、远程管理窗口、Node.js 或额外入站端口。浏览和管理目录会复用当前连接。使用局域网监听地址时，能打开该文档库的访问者也能读取已接入的远程文档。

### 配置、重连和迁移

如果重连时提示「当前安装缺少对应平台的远程节点程序」或提示补齐某个文件，请从同版本 Windows 便携包或 Lite 包中，将 `runtime/remote-node` 整个目录复制到 `CrossnoteDocs.exe` 同级的 `runtime` 目录下。例如 Linux x64 对应 `runtime/remote-node/linux-x64/crossnote-node`。旧版请在主窗口先点「停止服务」再点「启动服务」，然后选中原节点点「重新连接」。从源码运行时，可在项目根目录执行 `npm.cmd run build:remote-node` 补齐 `dist/remote-node`。

连接成功后，节点自动写入主窗口「配置文件」所指 YAML 的 `remoteNodes` 列表。`host`、`port`、`username` 和 `fingerprint` 记录 SSH 连接信息，`roots` 记录各挂载的路径和标识。`passwordEncrypted` 保存 Windows DPAPI 为当前用户加密的密码。

| 密码框旁的提示 | 如何操作 |
| --- | --- |
| 已连接，无需重输 | 直接浏览、添加或修改挂载目录。框内的 `******` 是固定的状态提示。 |
| 密码已保存，可直接重新连接 | 本地服务重启或节点已断开，点「重新连接」即可。 |
| 已保存的密码不可用，请输入新密码 | 在密码框输入当前 SSH 密码，成功连接后会更新 YAML 中的密文。把配置复制到另一台电脑或另一个 Windows 账户后，也需要这样做一次。 |

从旧版升级时，如果 YAML 中还没有 `remoteNodes`，服务会自动导入同目录的 `<配置文件名>.remote.json`，保留节点指纹和目录标识。旧文件保留作备份。旧版没有记录密码，升级后的首次连接需要输入一次。要切换整套配置，在主窗口选择对应的 YAML，点「保存并应用」。

### 管理挂载目录

在「远程节点」选中节点，可添加目录，或选中列表内的路径进行修改、移除，最后点「保存目录」统一应用。在线节点会先检查整组路径均可访问，再更新文档库。离线时可以先保存，在下次连接时验证路径。移除目录只影响文档库中的挂载。

在线节点会根据 SSH 账号能看到的远程文件夹补全路径。例如输入 `/home/y` 后，可用方向键和 Enter 选择候选，继续输入 `/` 可查看下一级。离线节点可以用已保存的密码点「浏览目录…」。新建节点先填好 SSH 凭据。首次浏览成功后，继续输入也会出现候选。

### 编辑和替换远端文件

1. 在 Windows 管理窗口打开「远程节点」，选中节点及下方列表里的挂载目录。「允许编辑所选目录的文件」对新增目录默认勾选。按需调整后点「保存目录」，新节点点「部署并连接」。已有挂载按 YAML 中各自的权限设置加载。
2. 在本机通过回环地址打开文档库，例如 `http://127.0.0.1:13270`。所有格式共用这个目录写回权限。
3. Markdown、JSON、日志和其他 UTF-8 文本支持 `F2` 和 `Ctrl+S`。DOCX 可用「编辑文档」修改普通正文和表格中的文字，XLSX 可修改工作表的单元格。PDF 编辑器提供「保存到远端」。文件标签上也可以下载原文件，或用「替换文件」上传修改后的副本。

网页文本编辑支持 8 MiB 以内的 UTF-8 文件。替换支持 256 MiB 以内的普通文件。保存需要 SSH 账号可写原文件及其父目录。如果原文件版本已变化，网页会提示冲突并保留修改。安装新版管理端后需重新连接节点，以部署支持写回的节点程序。通过局域网地址访问文档库时，使用只读预览。

写回通过同目录原子替换完成，保留普通 POSIX 权限、属主和属组。需要保留扩展 ACL 或自定义文件属性时，请使用远端支持这些属性的编辑器。

### 在远端文件树上传、下载和改名

- **上传**。把本机文件或文件夹拖到高亮的远端目录，或从目录的「更多操作」打开上传窗口。支持批量上传，保留子目录和空目录，可查看进度和取消。同名文件会提示冲突并保留原文件。需要覆盖已有文件时，使用文档标签上的「替换文件」。
- **下载**。在 Windows 的 Chrome 或 Edge 中，可把远端文件或文件夹从文件树拖到资源管理器。也可以右键，在菜单中选择下载。单个文件按流传输，支持 HTTP Range 续传。目录按流生成 ZIP，保留子目录和空目录。归档沿用文件树的可见规则，跳过以点开头的隐藏项、`node_modules`、符号链接和特殊文件。
- **改名**。右键点击远端文件或文件夹，选「重命名」。新名称与同一级的现有条目冲突时，原条目会保留。

上传和改名要求挂载已启用写回，且 SSH 账号对目标目录有写权限。安装新版管理端后重新连接远端节点，然后刷新网页。

### 在文档库网页使用 SSH 终端

在运行服务的电脑上打开文档库网页，左侧「文件」选择「远端」，在对应 IP 下点击节点的 SSH 终端入口。终端和文档共用标签栏。可以输入命令、使用方向键、按 `Ctrl+C` 中断程序，以及复制、粘贴。切回文档会保留终端会话，关闭终端标签结束该会话。

从 Windows 管理窗口点「打开文档库」会为打开的浏览器标签授权。已连接的节点可以直接进入终端。文档挂载离线时，可用该节点已保存的密码单独建立终端连接。用书签或直接输入本机文档库地址时，可以在网页终端输入该节点的 SSH 密码登录。节点地址、账户和已确认的主机指纹由配置决定，命令以该 SSH 用户的权限执行。

共享到局域网的文档页面继续提供浏览和搜索。网页终端通过本机回环地址访问，例如 `http://127.0.0.1:13270`，端口以「运行日志」为准。

## 浏览和编辑文档

### 编辑 PDF 副本

1. 打开本地或远端 PDF，点击文档标题右侧的「编辑 PDF」。焦点在文档库工具栏时，也可以按 `F2`。阅读模式保留浏览器自带的搜索和打印功能。
2. 默认进入「编辑正文」。点页面里的文字，在右侧修改原文，或清空以删除。PDF 常把一句话拆成若干文字块，点选时会标出本次修改的范围。
3. 如果页面把文字绘制成轮廓，拖框完整选中一行。编辑器在本机识别选区并预填文字，可以校正识别结果，也可以直接输入替换内容。框选会移除框内完整的文字和矢量路径，请避开相邻图形。新文字会缩放以适应选区，导出后可以搜索和复制。纯扫描图片支持识别，替换需要可编辑的文字或轮廓。
4. 点击「应用并预览」，检查字形、位置和相邻文字。可以继续编辑或撤销上一步，再点「另存副本」下载。原 PDF 保留在原位置。
5. 操作菜单还提供水印、新增文字、旋转和删除页面。可选择当前页、全部页面或页码范围，例如 `1,3-5`。中文水印可设置位置、字号、角度和透明度。

编辑支持 64 MiB 以内的 PDF 和输出副本。带数字签名或加密的文件不支持正文修改。直接点选替换会尽量沿用原来的字体和样式，原字体缺字时可使用随包中文字体。移除水印可识别本工具添加的水印和标准 PDF 水印批注。

### 文件与标签

- **找文件。** 在左侧「文件」下选择「全部」「本地」或「远端」筛选目录树。浏览器会记住选择，切换来源时可继续阅读已打开的文档。顶部「查找文件」按文件名或相对路径搜索本地目录和在线的远端节点，结果会标出来源。磁盘上新增、移动或改名后，可以点文件列表上的「刷新」更新目录和本地搜索索引。
- **切换标签。** 文件在顶部标签里打开。切换标签时，文件树会展开父目录并高亮当前文件。长列表会尽量把当前文件滚到侧栏中间。首页的最近打开记录保存在当前浏览器，可点选重开。
- **调整侧栏。** 拖动文件树和阅读区之间的分隔线，或聚焦分隔线后按左右方向键。侧栏宽度保存在当前浏览器。小屏幕可点顶部「目录」展开侧栏。
- **编辑本地 Markdown。** 从 v1.0.8 起，打开文件后按 `F2` 进入纯文本编辑，再按一次即可预览当前草稿。切换文档标签时会保留草稿。点「保存」将修改写回原文件，点「撤销修改」可在确认后重新读取磁盘版本。支持编辑 8 MiB 以内的 UTF-8 文件，保存需要服务进程对文件有写入权限。[试用示例](examples/Welcome.md)
- **按章节阅读 Word。** 打开 DOCX 后点「目录」，按「标题 1」「标题 2」等样式或文档大纲级别跳转，跟随正文滚动标记当前章节。如果目录为空，可在 Word 里为章节标题应用正式标题样式。
- **查看 Excel 工作表。** 从左侧文件树或「查找文件」打开 `.xlsx`，用预览顶部的工作表切换和翻页控件查看数据。公式优先显示工作簿中保存的结果。预览不会重新计算公式，复杂样式、合并单元格和图表可能与桌面 Excel 不同。

| 快捷键 | 操作 |
| --- | --- |
| `F2` | 在源码和预览间切换。从 v1.0.9 起，切换时跟随正在阅读或编辑的段落，每个标签单独记住位置。源码区随文档面板宽度自动换行。 |
| `Ctrl+Z` / `⌘Z` | 在源码编辑区撤销上一步输入。 |
| `Ctrl+S` / `⌘S` | 保存当前 Markdown。 |
| `Ctrl+Enter` / `⌘Enter` | 保存 Markdown 并返回预览。编辑时单按 `Enter` 可换行。 |
| `Ctrl+P` / `⌘P` | 打开「查找文件」。 |
| `↑` / `↓`、`Enter` | 在查找结果中移动并打开所选文件。 |
| `Esc` | 关闭查找窗口。 |
| `←` / `→` | 焦点在标签栏时切换文档。 |
| `Alt+W` | 关闭当前标签。 |

## 局域网部署

默认只监听本机的 `127.0.0.1`。需要从同一局域网或受信任的 VPN 访问时，把 `host` 设为服务器的实际网卡 IP，或在命令行指定 `--host`。在 Linux 上可用 `ip -br address` 查看网卡地址。

```bash
./start.sh --config ./config.yaml --host 192.168.1.179 --port 8080
```

将 `192.168.1.179` 换成服务器的实际 IP，另一台设备在浏览器打开对应地址。需要监听所有 IPv4 网卡时可用 `0.0.0.0`，浏览器仍填写服务器实际 IP。系统防火墙应只允许可信来源访问该 TCP 端口。

服务通过 HTTP 提供访问，当前没有登录功能。能访问端口的人既可阅读文档，也可编辑权限允许的 Markdown。请将端口限制在可信网络，避免直接暴露到公网。

## 常见问题

| 现象 | 检查方法 |
| --- | --- |
| 浏览器打不开 | 先确认服务已开始监听。Windows 看「运行日志」，Linux 后台服务用 `./crossnote.sh status` 和 `./crossnote.sh logs`。如果日志提示端口占用，换一个未占用的端口，再按实际地址访问。 |
| 本机能打开，其他设备打不开 | 确认服务监听服务器 IP 或 `0.0.0.0`，对端使用服务器的实际 IP，再检查两端网络和防火墙。 |
| 目录为空或找不到文件 | 检查配置路径与读权限，再确认文件扩展名在支持表中。磁盘上的目录或文件变动后，可点「刷新」。 |
| Linux 启动时提示缺少 `flock` | 安装系统提供的 `util-linux`，或用 `./start.sh --config ./config.yaml` 以前台模式运行。 |
| 大目录首次启动较慢 | Linux 默认等待 Crossnote 初始化 120 秒。可运行 `CROSSNOTE_STARTUP_TIMEOUT_SECONDS=300 ./crossnote.sh start --config ./config.yaml` 延长等待，`reload` 会沿用该设置。 |
| macOS 拒绝打开下载的文件 | 确认压缩包来自本项目的 GitHub Releases，再按 Apple 的指引查看「系统设置 → 隐私与安全性」中的提示。[Apple 支持](https://support.apple.com/zh-cn/102445) |

## 构建与发布

维护者可在对应平台安装 Node.js 22 或更高版本和 Go 1.26 或更高版本，执行 `npm install --omit=dev`，再用 `npm run package:portable` 生成含 PDF 编辑组件的当前平台便携目录。Windows 还使用系统 .NET Framework C# 编译器构建启动器，并交叉编译四种远端节点程序。如果 Node.js 安装目录缺少发行包的 `LICENSE`，用 `npm run package:portable -- --node-license <对应版本的 LICENSE 路径>` 指定。macOS 本地打包生成当前架构的目录，发布工作流负责把两种架构合为一个通用包。

`npm test` 检查文件树、预览、SSH 节点和配置迁移，并在 Windows 上测试 DPAPI 密码保存与重连。Go 节点测试可在 `remote-node/` 下运行 `go test ./...`。推送打包相关改动到 `main` 后，Actions 会构建并提供测试用产物。发布正式下载包时按以下步骤操作。

1. 更新 `package.json` 的 `version`，提交并推送到 `main`。
2. 从包含该版本和发布工作流的提交创建匹配标签，例如 `1.0.11` 对应 `v1.0.11`。从 GitHub 网页或使用个人账号认证的 GitHub CLI 发布 Release。
3. GitHub Actions 从标签对应的提交构建和测试 Windows x64、Linux x64、macOS 通用版及 Lite 包，然后把四个下载包附加到该 Release 的 Assets。可在 [Actions](https://github.com/air5005/crossnote-docs-server/actions) 查看进度，或手动运行 `Build portable packages` 验证打包。

公开仓库使用 GitHub 标准托管运行器，构建免费。Actions 中转产物保留 1 天，Release 下载包单独保存。若仓库启用不可变 Release，须在草稿阶段添加附件后再发布。[GitHub Release 管理说明](https://docs.github.com/en/repositories/releasing-projects-on-github/managing-releases-in-a-repository)

## 上游项目

- [Crossnote](https://github.com/shd101wyy/crossnote) 提供 Markdown 预览、Mermaid 渲染和编辑。
- [docx-preview](https://github.com/VolodymyrBaydalka/docxjs) 提供浏览器内 DOCX 预览。
- PDF 编辑器使用 PDF.js 渲染页面、PDFium 替换正文、Tesseract.js 识别选区，水印与页面操作由 pdfcpu 处理。[PDF.js](https://github.com/mozilla/pdf.js) · [PDFium WebAssembly](https://github.com/embedpdf/embed-pdf-viewer/tree/main/packages/pdfium) · [Tesseract.js](https://github.com/naptha/tesseract.js) · [pdfcpu](https://github.com/pdfcpu/pdfcpu)
- 网页 SSH 终端使用 xterm.js 显示终端，ssh2 建立 SSH 连接。[xterm.js](https://github.com/xtermjs/xterm.js) · [ssh2](https://github.com/mscdex/ssh2)
