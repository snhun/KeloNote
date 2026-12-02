# KeloNote（柯洛笔记）

[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)

[中文简介](#中文简介) | [English Introduction](#english-introduction)

---

## 中文简介

**KeloNote（柯洛笔记）** 是一款受 [Joplin](https://github.com/laurent22/joplin) 启发、基于 **Tauri 2.0 + Rust + SQLite (FTS5)** 构建的**绿色便携、离线优先**跨平台 Markdown 笔记应用，支持 **Windows、Linux 与 Android**，专注**原生高性能、低内存占用、数据随目录便携迁移、WebDAV 云端备份与 ZIP 压缩归档**。

### 核心特性
- **绿色软件与无感迁移**：桌面端默认将全部数据保存在程序同级 `data/` 目录（含 `kelonote.sqlite3` 笔记数据库、`settings.json` 主题/界面/WebDAV 配置及 Windows `webview2/` 缓存），不污染系统盘与注册表；重装系统、更换电脑或拷贝至 U 盘后直接双击即可无缝继续使用。若安装在只读系统目录或运行于 Android 平台，则自动使用系统应用私有目录确保稳定运行。
- **跨平台原生与低占用**：复用操作系统原生 WebView，Rust 核心编译为原生机器码，提供 Windows 绿色免安装 ZIP 与安装包、Linux（AppImage / deb）以及 Android（arm64 APK）。
- **离线优先与高速检索**：本地 SQLite WAL 模式存储，内置 FTS5 全文索引，支持多级嵌套笔记本、标签筛选、待办事项（To-Do）、星标置顶与回收站一键撤销。
- **三模式 Markdown 编辑器与大纲**：支持编辑 / 分栏 / **所见即所得（WYSIWYG）** 三模式切换、GFM Callout 提示框、滚动联动文档大纲、笔记内查找与替换（`Ctrl+F` / `Ctrl+H`）、多行缩进、剪贴板截图自动压缩粘贴与选中文字粘贴 URL 自动成链、选中文本符号成对包裹、交互式待办复选框、拖拽笔记卡片至笔记本移动、单篇导出 Markdown / HTML、右键/长按操作菜单、桌面系统托盘、「关闭时最小化到托盘」与单实例防多开唤起、应用设置中心（字号/行距/主题/语言/托盘，快捷键 `Ctrl+,`）以及中/英双语即时切换。
- **Android 移动端适配**：支持安全区（异形屏/状态栏）自适应、触控零延迟交互、侧边栏/列表抽屉切换以及长按呼出操作菜单。
- **多级目录树与 ZIP 备份恢复**：支持目录树层级引导线与多维度排序，支持单/多 `.md` 文件及文件夹（含子文件夹）按目录树自动导入；内置 Deflate 压缩打包 `manifest.json` 与 `notes/*.md`，支持无损迁移。
- **WebDAV 云端备份同步**：原生支持坚果云（Nutstore）、Nextcloud、群晖 NAS、Alist 等标准 WebDAV 服务。

### 桌面端绿色目录结构
```text
KeloNote/
├── KeloNote.exe          # Windows 主程序（Linux 为 AppImage 同级目录）
└── data/
    ├── kelonote.sqlite3  # 笔记、笔记本、标签与 FTS5 全文索引数据库
    ├── settings.json     # 主题、视图偏好、折叠状态与 WebDAV 配置
    └── webview2/         # Windows WebView2 本地缓存（自动隔离在目录内）
```

### GitHub Actions 手动构建与发布
1. 将本仓库推送至 GitHub，打开仓库的 **Actions** 页面。
2. 选择 **构建与发布 Release** 工作流，点击 **Run workflow**。
3. 填写发布版本号（默认 `1.0.0`，为全局唯一版本号来源），按需勾选 **是否发布 GitHub Release**，运行后即可自动编译 Windows（绿色便携版与安装包）、Linux（AppImage / deb）以及 Android（APK）安装包。

### 开源协议
本项目基于 [MIT License](LICENSE) 开源（Copyright (c) 2026 `snhun@qq.com`）。

---

## English Introduction

**KeloNote** is a **portable, offline-first**, cross-platform Markdown note-taking application inspired by [Joplin](https://github.com/laurent22/joplin) and built with **Tauri 2.0 + Rust + SQLite (FTS5)** for **Windows, Linux, and Android**. It focuses on **native high performance, low memory footprint, self-contained portable data storage, WebDAV cloud backup, and ZIP compressed archiving**.

### Key Features
- **True Portable / Green Mode**: On desktop, stores all notes (`data/kelonote.sqlite3`), app preferences & WebDAV settings (`data/settings.json`), and Windows WebView2 profile (`data/webview2/`) inside a `data/` folder right next to the application (`KeloNote.exe` or `.AppImage`). Automatically uses the OS private app-data directory when installed in a read-only location or running on Android.
- **Cross-Platform Native & Lightweight**: Uses the OS-native WebView with a compiled Rust core, shipping a ready-to-run Windows portable ZIP alongside Windows/Linux installers and an Android APK.
- **Offline-First & Fast Search**: Local SQLite WAL storage with FTS5 full-text search, nested notebooks, tags, to-dos, pinned notes, and trash management.
- **3-Mode Markdown Editor & Outline**: Supports Edit / Split / **WYSIWYG** modes, GFM Callout blocks, scroll-spy document outline, in-note find & replace (`Ctrl+F` / `Ctrl+H`), multi-line indentation, smart clipboard image compression paste, URL auto-linking & selection wrapping, interactive task checkboxes, drag-and-drop note-to-notebook moving, single-note Markdown / HTML export, right-click / long-press context menus, desktop system tray with Close-to-Tray and single-instance window focus, App Settings (`Ctrl+,`), and instant Chinese / English UI switching.
- **Android Touch Ready**: Safe-area inset support, fast touch response, responsive drawer navigation, and long-press context menus.
- **Nested Folder Import & ZIP Backup**: Supports directory tree guide lines, multi-mode tree sorting, recursive folder/subfolder Markdown import into nested notebooks, and Deflate-compressed `.zip` archives for lossless backup and migration.
- **WebDAV Cloud Backup**: Native Rust WebDAV client compatible with Nutstore, Nextcloud, Synology NAS, Alist, and other standard WebDAV servers.

### Manual Build & Release via GitHub Actions
1. Push this repository to GitHub and open the **Actions** tab.
2. Select the **构建与发布 Release** workflow and click **Run workflow**.
3. Enter the release version (default `1.0.0`, the single source of truth for the app version) and toggle whether to publish a GitHub Release to build Windows, Linux, and Android APK packages automatically.

### License
Released under the [MIT License](LICENSE) (Copyright (c) 2026 `snhun@qq.com`).
