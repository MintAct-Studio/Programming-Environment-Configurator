# 更新日志

格式参考 [Keep a Changelog](https://keepachangelog.com/zh-CN/1.1.0/)，版本号遵循语义化版本。

## [0.11.0] — 2026-12-09

### 变更

- **正式更名**：`AutoED` → `ModelEnv`（显示名仍是「模型环境控制器」）
  - exe 名 `ModelEnv.exe`、appId `org.modelenv.app`、安装包 `ModelEnv-x.y.z-x64.exe`、快捷方式「模型环境控制器」
  - 旧版设置（`%APPDATA%\autoed`）会在首次启动时自动迁移到新目录
  - 旧环境目录 `D:\AutoED-env` 仍能被识别并复用，不会让老用户的 PATH 失联
  - 环境锁文件名 `modelenv.lock.json`，旧的 `autoed.lock.json` 仍可读

### 新增

- **水印校验（启动锁）**：`assets/watermark.dat` 用 HMAC 校验
  - 文件缺失、被改一个字节、格式不对 —— 程序直接进入锁定界面并退出，没有"跳过"选项
  - `npm run watermark:make` 重新生成（改了密钥或格式会让旧水印全部失效）
  - 说明：密钥编译在程序里，能挡住随手改文件，挡不住专业逆向；要更强只能上服务端校验

- **依赖体检**：扫描项目里的 `.py` / `.c` / `.cpp`，比对本机已装的东西
  - Python：提取 import，映射到 pip 包名（`PIL`→`pillow`、`cv2`→`opencv-python` …），
    用你选定的解释器查缺，一键 `pip install`
  - C/C++：识别第三方头文件（如 `curl/curl.h`），对照 w64devkit 的 include 目录找缺
  - **监视目录**：勾选后保存文件即自动重扫，缺依赖会弹提示并打开面板
  - 内置 60+ 标准库白名单，不会把 `os` / `json` 这类误报成缺失

- **内置控制台 + 实时监控**：顶栏「控制台」
  - 左侧：CPU / 内存 / 显卡（含显存与温度，走 nvidia-smi）/ 磁盘剩余，1.5 秒刷新一次
  - 右侧：真正的命令行，直接 `cmd /c` 执行，输出实时回显
  - 自动判编码：Python/Git 的 UTF-8 和 cmd 自带命令的 GBK 都能正确显示
  - 输出按 60ms 批量推送（`dir` 这种一次上千行也不会卡住主进程）
  - 支持 ↑↓ 翻命令历史、Ctrl+L 清屏、停止当前命令（taskkill 连子进程一起收）
- **开机自动检测依赖**：登录时检查已监视的项目目录
  - 发现缺失弹系统对话框「立即安装 / 稍后」，选安装才动手
  - 点安装后主窗口置顶，pip 命令在**内置控制台**里执行，输出实时可见
  - 面板里的「开机自动检测」开关用登录项实现（HKCU，不需要管理员）
  - 缺失提醒带「立即安装 / 稍后」两个按钮，同一内容 30 秒内不重复弹
- **CLion / CMake 依赖检测**
  - 解析 `CMakeLists.txt`、`*.cmake` 里的 `find_package()` 与 `pkg_check_modules()`
  - 解析 `vcpkg.json` 声明的依赖
  - 在 CMAKE_PREFIX_PATH、vcpkg 目录、常见 SDK 路径里找 `<Pkg>Config.cmake` 判断是否可用
  - 报告工具链状态：cmake / 编译器 / 构建器是否齐备
  - 缺的包给出 vcpkg 安装命令提示（只识别不自动装，C 库没有通用的包管理方式）
  - CMake 库的缺失也纳入开机检测：弹窗区分「Python 能自动装」与「CMake 要手动装」
  - 只有 CMake 缺失时按钮变成「查看详情」，直接打开依赖面板并给出 vcpkg 命令
  - CMake 搜索加 3 秒预算与路径收敛，扫描从数十秒降到 1 秒内
- **开机只跑扫描模块（`--scan-only`）**
  - 登录时不开主界面，只扫描已监视目录，扫完就退出
  - 发现缺失：弹 Windows 系统通知（带「安装依赖项 / 不安装」两个按钮）
  - 点「安装依赖项」→ 通过 `modelenv://install` 拉起完整程序，自动打开控制台并执行 pip
  - 点「不安装」→ 记住这次拒绝；下次正常打开程序时会在应用内再问一遍
  - 系统通知不可用时退回到桌面右下角的小提示窗口
- **任务边栏**：右侧滑出，集中显示所有正在跑/跑完的安装
  - 组件安装、模型下载、pip 依赖安装都登记在同一张表里
  - 有任务开始时自动展开；显示进度条、阶段文字、成功/失败状态
  - 顶部「任务」按钮随时开合，「清空」只清掉已结束的
## [0.10.0] — 2026-11-16

### 新增

- **模型库**：顶栏新增「模型库」，按 AI 模型类别管理本地模型
  - 六个类别：视觉、声纹、语音合成（TTS）、语音识别（ASR）、向量检索、大语言模型
  - 内置 17 个模型，标注参数量、体积、许可证与来源
  - 能直连官方的（YOLOv8n/s、Real-ESRGAN、InsightFace buffalo_l）一键下载，走镜像 + 断点续传
  - 只能网页下载的（HuggingFace / ModelScope）给出官方地址，下好后可「登记已下载」把本地目录登记进来
  - 已就绪/未就绪状态、打开所在目录、移除（只删本程序装的那份，登记的外部路径只取消登记）
  - 模型落在 `<安装目录>\models\<类别>\<模型 id>\`，登记表是 `models\index.json`

### 变更

- **改名为「模型环境控制器」**（英文 Model Environment Controller）
  - 界面标题、窗口标题、安装包显示名、README 全部更新，六种语言都有对应译名
  - **内部标识保持不变**：exe 名 `AutoED.exe`、appId `org.autoed.app`、`%APPDATA%\autoed`、默认环境目录 `D:\AutoED-env`、`autoed.lock.json`
  - 原因：改这些会让老用户的设置、PATH 记录、已装组件全部失联

## [0.9.0] — 2026-11-07

首个公开版本。

### 新增

- **界面多语言**：默认英语，可切换中文 / 日本語 / 한국어 / Русский / Français
  - 六种语言各 445 条译文，覆盖界面、诊断、日志解读与教程正文
  - 采用 gettext 思路，中文原文即 key，新增文案不需要维护一套 key 表
  - 缺失条目按「当前语言 → 英语 → 原文」回退，不会出现空白
- **默认安装目录按盘符探测**：优先复用已有环境，其次选剩余空间最大的非系统盘，都没有才退到用户目录
  - 之前写死 `D:\AutoED-env`，在没有 D 盘的机器上会直接失败
- **`sign:artifacts` 脚本**：打包与签名拆成两步，签名后自动重算 `latest.yml` 哈希

### 修复

- `readSettings()` 遇到带 BOM 的 JSON 会抛错，导致所有设置（安装目录、语言、教程状态）静默丢失
- 存储卡片固定读取 D 盘剩余空间，装到别的盘时显示错误
- 系统位数显示成 `64 位-bit`（`os.arch` 本身已带单位）
- 俄语等长文案把顶栏按钮挤成两行

### 变更

- `build-signed.ps1` 默认不盖时间戳：electron-builder 在未配置时间戳时会硬编码回退到
  `timestamp.digicert.com`，该域名在国内基本不可达，会让整个打包失败。
  需要时间戳时用 `-TimestampUrl` 显式指定。
- `build-signed.ps1` 不再写死本机 Node 路径，改为从 PATH 查找

### 已知限制

- 使用自签开发证书，Windows SmartScreen 会提示「未知发布者」
- 自动更新未配置（`build.publish` 为占位地址）
- 界面长尾文案（部分日志解读分支）尚未覆盖全部六种语言

## 更早的版本

0.1.0 – 0.8.0 为内部迭代，未公开发布。主要能力演进：

- 硬件探测、规则引擎、四通道安装编排、PATH 保护
- 诊断窗口（迁移 / 重装 / 卸载）、软件库、环境锁
- 下载源三层校验（数字签名 / 哈希基线 / 多镜像比对）
- 代码签名与私钥存储方案

[0.10.0]: https://github.com/MintAct-Studio/Programming-Environment-Configurator/releases/tag/0.10.0
[0.9.0]: https://github.com/MintAct-Studio/Programming-Environment-Configurator/releases/tag/0.9.0
