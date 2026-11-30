# KeloNote（柯洛笔记）

[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)

[中文简介](#中文简介) | [English Introduction](#english-introduction)

---

## 中文简介

**KeloNote（柯洛笔记）** 是一款受 [Joplin](https://github.com/laurent22/joplin) 启发、基于 **Tauri 2.0 + Rust + SQLite (FTS5)** 构建的离线优先全平台 Markdown 笔记应用，专注**原生高性能、低内存占用、WebDAV 云端备份与 ZIP 压缩归档**。

### 核心特性
- **全平台原生与低占用**：复用操作系统原生 WebView，Rust 核心编译为原生机器码，覆盖 Windows、macOS（Apple Silicon / Intel）与 Linux（并支持扩展 Android / iOS）。
- **离线优先与高速检索**：本地 SQLite WAL 模式存储，内置 FTS5 全文索引，支持多级嵌套笔记本、标签筛选、待办事项（To-Do）、星标置顶与回收站。
- **实时分栏 Markdown 编辑器**：支持编辑 / 分栏 / 预览三模式切换、文档大纲跳转、笔记内查找（`Ctrl/Cmd+F`）、多行缩进、交互式待办复选框与深色/浅色主题。
- **ZIP 压缩备份与恢复**：内置 Deflate 压缩打包 `manifest.json` 及带 YAML Frontmatter 的 `notes/*.md`，支持一键导出与无损迁移。
- **WebDAV 云端备份同步**：原生支持坚果云（Nutstore）、Nextcloud、群晖 NAS、Alist 等标准 WebDAV 服务。

### GitHub Actions 手动构建与发布
1. 将本仓库推送至 GitHub，打开仓库的 **Actions** 页面。
2. 选择 **构建与发布 Release** 工作流，点击 **Run workflow**。
3. 填写发布版本号（默认 `1.0.0`，为全局唯一版本号来源），按需勾选 **是否发布 GitHub Release**，运行后即可自动编译各操作系统安装包并发布。

### 开源协议
本项目基于 [MIT License](LICENSE) 开源。

---

## English Introduction

**KeloNote** is an offline-first, cross-platform Markdown note-taking application inspired by [Joplin](https://github.com/laurent22/joplin) and built with **Tauri 2.0 + Rust + SQLite (FTS5)**. It focuses on **native high performance, low memory footprint, WebDAV cloud backup, and ZIP compressed archiving**.

### Key Features
- **Cross-Platform Native & Lightweight**: Uses the OS-native WebView with a compiled Rust core, supporting Windows, macOS (Apple Silicon & Intel), and Linux (with Tauri 2.0 mobile readiness for Android & iOS).
- **Offline-First & Fast Search**: Local SQLite WAL storage with FTS5 full-text search, nested notebooks, tags, to-dos, pinned notes, and trash management.
- **Live Split Markdown Editor**: Supports Edit / Split / Preview modes, document outline navigation, in-note find (`Ctrl/Cmd+F`), multi-line indentation, interactive task checkboxes, and Light / Dark themes.
- **ZIP Compressed Backup & Restore**: Exports Deflate-compressed `.zip` archives containing `manifest.json` and YAML-frontmatter `notes/*.md` files for lossless backup and migration.
- **WebDAV Cloud Backup**: Native Rust WebDAV client compatible with Nutstore, Nextcloud, Synology NAS, Alist, and other standard WebDAV servers.

### Manual Build & Release via GitHub Actions
1. Push this repository to GitHub and open the **Actions** tab.
2. Select the **构建与发布 Release** workflow and click **Run workflow**.
3. Enter the release version (default `1.0.0`, the single source of truth for the app version) and toggle whether to publish a GitHub Release.

### License
Released under the [MIT License](LICENSE).
