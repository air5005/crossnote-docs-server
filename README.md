# Crossnote Docs Server

在 Windows 或 Linux 上启动文档服务，在浏览器中打开指定目录。可以同时添加多个目录，并在整个文档库中查找文件。

| 文件类型 | 浏览器中的操作 |
| --- | --- |
| Markdown (`.md`、`.markdown`、`.mdx`) | 使用和 Markdown Preview Enhanced 相同的 Crossnote 预览，显示 Mermaid、标题目录和相对路径图片。编辑后保存回原文件。 |
| PDF (`.pdf`) | 使用浏览器的 PDF 查看器在页面内阅读。 |
| Word (`.docx`) | 使用 `docx-preview` 阅读。右侧「目录」按 Word 标题级别导航。字体、复杂表格和分页可能和桌面 Word 有差异。 |
| JSON (`.json`) | 格式化和查看原文，可切换自动换行。 |
| JSON Lines (`.jsonl`) | 按行编号分页查看，可切换原文、格式化和自动换行。无效行单独标记。预览上限为 16 MiB。 |
| XMind (`.xmind`) | 查看思维导图，可切换工作表、折叠分支和缩放。支持 `content.json` 和 XMind 8 的 `content.xml` 文档。 |

## 启动

### 便携版

便携包内含 Node.js 和运行依赖。把压缩包完整解压后直接启动，使用者无需安装 Node.js 或运行 `npm install`。

- **Windows x64** 解压 ZIP，双击 `CrossnoteDocs.exe`。管理窗口直接打开，服务在后台运行。
- **Linux x64** 解压 tar.gz，进入解压出的目录，运行 `./start.sh /srv/docs`，也可以用 `./start.sh --config ./config.yaml`。

维护者可在对应平台使用 Node.js 22 或更高版本运行 `npm install --omit=dev`，再运行 `npm run package:portable` 生成 `dist/` 下的便携目录。如果本机的 Node.js 安装目录不包含发行包的 `LICENSE`，用 `npm run package:portable -- --node-license <对应版本的 LICENSE 路径>` 指定。Windows 打包需要系统的 .NET Framework C# 编译器。压缩整个便携目录即可分发。

### 从源码启动

从源码启动需要 Node.js 22 或更高版本。在项目根目录运行 `npm install`，Windows PowerShell 可用 `npm.cmd install`。

### Windows 管理界面

双击 `windows/start.cmd`。在窗口内选择要监听的目录，填写监听 IP 和端口，然后启动服务。界面可停止服务、增删目录、打开浏览器和查看服务日志。修改配置后点击「保存并应用」，运行中的服务会短暂重启。关闭窗口会停止由该窗口启动的服务。

点击窗口右上方的「最小化到托盘」，文档服务会继续运行。双击 Windows 通知区域里的 Crossnote 图标可恢复窗口，也可以右键选择「打开管理窗口」或「退出」。选择「退出」会停止该窗口启动的服务。

配置默认保存在 `%LOCALAPPDATA%\CrossnoteDocsServer\config.yaml`。也可以从命令行运行 `windows\start.cmd "C:\path\config.yaml"` 使用已有的配置文件。

如果已有配置，可以运行 `CrossnoteDocs.exe --start` 打开窗口并立即启动服务。可在 `--start` 后传入 YAML 路径。

### Linux 命令行和 YAML

可以传入一个或多个文档目录：

```bash
npm start -- /srv/docs /srv/manuals --port 8080
```

也可从 `config.example.yaml` 复制一份，修改监听和目录。例如在 `config.yaml` 中写入：

```yaml
host: 192.168.1.179
port: 8080
directories:
  - /srv/docs
  - /srv/manuals
```

```bash
npm start -- --config ./config.yaml
```

YAML 中的相对路径以配置文件所在目录为基准。命令行的 `--host` 和 `--port` 覆盖 YAML 设置，命令行目录会追加到 YAML 列表中。只在本机试跑时，可以用 `npm start -- ./examples` 后打开 [http://127.0.0.1:8080](http://127.0.0.1:8080)。

### Linux 后台服务和日志

Linux 便携包解压后，可在普通用户权限下通过 `crossnote.sh` 管理后台服务。`start` 支持与前台相同的目录、`--config`、`--host` 和 `--port` 参数。

```bash
./crossnote.sh start --config ./config.yaml
./crossnote.sh status
./crossnote.sh logs
./crossnote.sh logs -f
./crossnote.sh reload
./crossnote.sh stop
```

`start` 等待服务开始监听后返回终端。修改 YAML 后运行 `reload`，脚本会验证配置，再使用上次的启动参数重启服务。`logs` 显示最近的日志，`logs -f` 实时追踪。按 `Ctrl+C` 可退出实时查看，文档服务会继续运行。

日志写入 `${XDG_STATE_HOME:-$HOME/.local/state}/crossnote-docs-server/` 下对应安装目录的 `service.log`，也可用 `CROSSNOTE_STATE_DIR` 指定私有状态目录。`./start.sh` 仍可用于临时前台运行。管理脚本使用 Linux 的 `flock` 命令（Fedora 的 util-linux 软件包提供）。

Linux 启动时默认等待 Crossnote 初始化 120 秒。文档较多或位于较慢的挂载盘时，可用 `CROSSNOTE_STARTUP_TIMEOUT_SECONDS=300 ./crossnote.sh start --config ./config.yaml` 延长等待。`reload` 会沿用启动时的设置。

Linux 上每个文档目录的监听扫描会等待上一轮结束。文件变更只会更新已有预览的 Markdown，批量复制或同步文件时无需为每份文档创建渲染引擎。服务启动日志会分别显示文档服务和 Crossnote 渲染进程的 PID。

## 通过 Linux 服务器 IP 访问

先用 `ip -br address` 查看服务器网卡的 IP。下面用 `192.168.1.179` 举例，请换成服务器的实际 IP。

```bash
npm start -- /srv/docs --host 192.168.1.179 --port 8080
```

在同一局域网的电脑打开 `http://192.168.1.179:8080`。如果使用 NetBird 等 VPN，也可以将 `--host` 设为服务器的 VPN IP。需要监听所有 IPv4 网卡时用 `--host 0.0.0.0`，浏览器仍填写服务器实际 IP。如果启用了系统防火墙，允许可信来源访问指定的 TCP 端口。

## 浏览和编辑文档

把鼠标移到左侧文件树与阅读区之间的分隔线，按住左右拖动即可调整宽度。键盘聚焦分隔线后，也可以按左右键调整。宽度保存在当前浏览器。

在顶部点击「查找文件」或按 `Ctrl+P`（macOS 为 `⌘P`）。按文件名或相对路径查找，未展开的子目录也会匹配。多目录的查找结果显示所属目录。用方向键选择结果，按 Enter 打开。打开多个文件后，可以在顶部标签之间切换或通过 `×` 关闭。

打开文件或切换标签时，左侧文件树会展开相应目录、滚动到当前文件并高亮该文件。

首页显示最近打开的文件和可用快捷键。最近记录保存在当前浏览器，点选后可以重新打开。按 `Alt+W` 可以关闭当前标签。

服务启动时会扫描目录并在内存建立文件索引。之后的查找使用内存索引，索引过期后会在后台更新。在磁盘上新增、移动或改名后，点击文件列表上的「刷新」可立即重新建立索引。

打开 `examples/Welcome.md`，查看标题目录和 Mermaid 图。右键选择「编辑 Markdown」→「在预览中编辑」。保存后，用文本编辑器打开同一份 Markdown，确认修改已写回磁盘。

Word 预览默认「适应宽度」。浏览器宽度变化或开关目录时，页面会跟随阅读区调整。可在预览上方切换「原始大小」。点「目录」可展开章节导航，正文滚动时会标记当前章节。目录使用「标题 1」「标题 2」等样式和文档中的大纲级别。如果标题只用了加粗或字号，可以在 Word 中应用正式标题样式。浏览器中的导航独立于 Word 文档正文里的自动目录字段。

运行 `npm test` 可以检查文件树、文件查找、Markdown 编辑桥接、PDF 分段读取和服务器 IP 访问。测试使用本地模拟的 Crossnote 服务。实际渲染可用示例 Markdown 和目录中的 PDF、DOCX 在浏览器中检查。

## 部署范围

默认监听 `127.0.0.1`。按需用 `--host` 向局域网或 VPN 开放。当前没有登录功能，能访问此端口的人可以查看文档和编辑 Markdown，请把端口限制在可信网络。PDF 和 DOCX 提供预览。旧版 Word 文件可先转换为 `.docx` 或 PDF。

## 发布新版本

1. 修改 `package.json` 中的 `version`，提交并推送到 `main`。
2. 从包含该版本的提交创建对应标签，例如版本 `1.0.5` 对应 `v1.0.5`，然后在 GitHub Releases 发布。
3. GitHub Actions 会从标签对应的提交构建并测试 Windows x64、Linux x64 和 Lite 包，完成后自动添加到该 Release 的 Assets。可以在 Actions 查看进度。手动运行 `Build portable packages` 可以先验证打包。

公开仓库使用标准托管 Runner，构建免费。Actions 的中转产物保留 1 天，Release 下载包可长期保留。请从 GitHub 网页或使用个人账号认证的 GitHub CLI 发布。若仓库启用了不可变 Release，需在草稿阶段添加附件后再发布。

## 上游项目

- [Crossnote 0.9.44](https://github.com/shd101wyy/crossnote/tree/0.9.44) 提供 Markdown 预览、Mermaid 渲染和编辑。
- [docx-preview](https://github.com/VolodymyrBaydalka/docxjs) 提供浏览器内 DOCX 预览。
