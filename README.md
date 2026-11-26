# Crossnote Docs Server

在 Windows 或 Linux 上启动一个本地文档站点，用浏览器直接打开指定目录。左侧目录树统一访问 Markdown、PDF 和 Word，右侧按文件类型显示内容。

| 文件类型 | 浏览器中的操作 |
| --- | --- |
| Markdown (`.md`、`.markdown`、`.mdx`) | 使用和 Markdown Preview Enhanced 相同的 Crossnote 预览，显示 Mermaid、标题目录和相对路径图片。编辑后保存回原文件。 |
| PDF (`.pdf`) | 使用浏览器的 PDF 查看器在页面内阅读。 |
| Word (`.docx`) | 使用 `docx-preview` 阅读。字体、复杂表格和分页可能和桌面 Word 有差异。 |

## 启动

需要 Node.js 22 或更高版本。先在项目根目录安装依赖，再指定要浏览的文档目录。

Windows PowerShell

```powershell
npm.cmd install
npm.cmd start -- 'D:\Docs' --port 8080
```

Linux

```bash
npm install
npm start -- /srv/docs --port 8080
```

用浏览器打开 [http://127.0.0.1:8080](http://127.0.0.1:8080)。路径含空格时，用引号括起来。先用示例文档试跑，可以把上面命令中的文档路径替换为 `./examples`。

## 通过 Linux 服务器 IP 访问

先用 `ip -br address` 查看服务器网卡的 IP。下面用 `192.168.1.179` 举例，请换成服务器的实际 IP。

```bash
npm start -- /srv/docs --host 192.168.1.179 --port 8080
```

在同一局域网的电脑打开 `http://192.168.1.179:8080`。如果使用 NetBird 等 VPN，也可以将 `--host` 设为服务器的 VPN IP。需要监听所有 IPv4 网卡时用 `--host 0.0.0.0`，浏览器仍填写服务器实际 IP。如果启用了系统防火墙，允许可信来源访问指定的 TCP 端口。

## 浏览和编辑文档

在顶部点击「查找文件」或按 `Ctrl+P`（macOS 为 `⌘P`）。按文件名或相对路径查找 Markdown、PDF 和 DOCX，未展开的子目录也会匹配。用方向键选择结果，按 Enter 打开。打开多个文件后，可以在顶部标签之间切换或通过 `×` 关闭。

首页显示最近打开的文件和可用快捷键。最近记录保存在当前浏览器，点选后可以重新打开。按 `Alt+W` 可以关闭当前标签。

服务启动时会扫描目录并在内存建立文件索引。之后的查找使用内存索引，索引过期后会在后台更新。在磁盘上新增、移动或改名后，点击文件列表上的「刷新」可立即重新建立索引。

打开 `examples/Welcome.md`，查看标题目录和 Mermaid 图。右键选择「编辑 Markdown」→「在预览中编辑」。保存后，用文本编辑器打开同一份 Markdown，确认修改已写回磁盘。

运行 `npm test` 可以检查文件树、文件查找、Markdown 编辑桥接、PDF 分段读取和服务器 IP 访问。测试使用本地模拟的 Crossnote 服务。实际渲染可用示例 Markdown 和目录中的 PDF、DOCX 在浏览器中检查。

## 部署范围

默认监听 `127.0.0.1`。按需用 `--host` 向局域网或 VPN 开放。当前没有登录功能，能访问此端口的人可以查看文档和编辑 Markdown，请把端口限制在可信网络。PDF 和 DOCX 提供预览。旧版 Word 文件可先转换为 `.docx` 或 PDF。

## 上游项目

- [Crossnote 0.9.44](https://github.com/shd101wyy/crossnote/tree/0.9.44) 提供 Markdown 预览、Mermaid 渲染和编辑。
- [docx-preview](https://github.com/VolodymyrBaydalka/docxjs) 提供浏览器内 DOCX 预览。

