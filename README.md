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

## 验证 Markdown

打开 `examples/Welcome.md`，查看标题目录和 Mermaid 图。在预览界面编辑并保存，然后用文本编辑器打开同一份 Markdown，确认修改已写回磁盘。

## 部署范围

服务面向本机使用，监听 `127.0.0.1`。直接使用原有目录和文件。PDF 和 DOCX 提供预览，Markdown 提供编辑。旧版 Word 文件可先转换为 `.docx` 或 PDF。

## 上游项目

- [Crossnote 0.9.44](https://github.com/shd101wyy/crossnote/tree/0.9.44) 提供 Markdown 预览、Mermaid 渲染和编辑。
- [docx-preview](https://github.com/VolodymyrBaydalka/docxjs) 提供浏览器内 DOCX 预览。
运行 `npm test` 可以检查文件树、Markdown 保存转发和 PDF 分段读取。测试使用本地模拟的 Crossnote 服务。实际渲染可用示例 Markdown 和目录中的 PDF、DOCX 在浏览器中检查。

