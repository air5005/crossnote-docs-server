# 本地文档站点

[TOC]

## 浏览目录

从左侧目录树打开文档。Markdown 使用 Crossnote 渲染，PDF 和 DOCX 会在阅读区打开对应的查看器。

## Mermaid 示例

```mermaid
flowchart TD
    A[从目录树选择文件] --> B{文件类型}
    B -->|Markdown| C[Crossnote 预览与编辑]
    B -->|PDF| D[浏览器 PDF 查看器]
    B -->|DOCX| E[Word 文档预览]
    C --> F[保存回原文件]
```

## 验证编辑

在浏览器中编辑下面这一行并保存，再用本机文本编辑器打开这份 `.md` 文件。

> 我在浏览器里编辑了这份文档。
