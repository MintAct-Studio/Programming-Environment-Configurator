# 模型环境控制器 · 技术总览

> 一句话：**把「装环境」这件事从一次性手工操作，变成可复现、可诊断、可回滚的工程流程。**
>
> 版本 0.11.4　|　Windows 10/11 x64　|　MIT　|　中文 / English / 日本語 / 한국어 / Русский / Français

---

## 目录

1. [为什么需要它](#1-为什么需要它)
2. [三条不可妥协的约束](#2-三条不可妥协的约束)
3. [架构](#3-架构)
4. [功能全景](#4-功能全景)
5. [高级模式](#5-高级模式)
6. [扩展与二次开发](#6-扩展与二次开发)
7. [已知边界](#7-已知边界)

---

## 1. 为什么需要它

让 AI 帮你装环境，通常能装成功，但拿不到三个性质：

| 性质 | 现状 | 后果 |
|---|---|---|
| **可复现** | 每次装的版本不同 | 换台机器环境就变，问题无法复现 |
| **不互相覆盖** | 后装的版本覆盖前一个 | 项目 A 能跑，项目 B 崩了 |
| **可诊断** | 出错只有一大段报错 | 不知道是 PATH、版本还是权限问题 |

本工具针对的正是这三点：**做出的每个决定都有记录，装上的每个东西都能验证，出问题有据可查。**

---

## 2. 三条不可妥协的约束

这三条写死在代码里，不是可选项。

### 2.1 零管理员权限

- **只用 HKCU**：PATH 写入 `HKCU\Environment`，绝不碰 `HKLM`
- **不做提权**：程序全程以当前用户身份运行，不请求 UAC
- **安装目录用户可写**：默认放在非系统盘的用户可写位置

> 遇到需要管理员的场景（比如系统级服务），程序会**明确告诉你做不到**，而不是弹 UAC 让你点"是"。

### 2.2 默认不写系统盘

安装根目录的选取顺序（`src/core/drive.js`）：

```
1. 已存在环境目录的盘（优先复用，且识别旧名 AutoED-env）
2. 剩余空间 ≥ 8 GB 的非系统盘中最大的那个
3. 兜底：%USERPROFILE%\ModelEnv
```

C 盘只有在**用户显式选择**时才会被使用。

### 2.3 可复现

- 每个组件装到 `<安装根>/<组件>/<版本>/`，版本之间物理隔离
- 安装完成后写入状态登记表 `state.json`
- 可导出环境锁 `modelenv.lock.json`，在另一台机器上重建

---

## 3. 架构

### 3.1 进程模型

程序由**三种运行形态**组成，同一个可执行文件按启动参数切换：

```
┌────────────────────────────────────────────────────────────────┐
│  ModelEnv.exe                                                   │
├────────────────────────────────────────────────────────────────┤
│                                                                 │
│  ① 主界面进程      ModelEnv.exe                                  │
│     ├── 主进程 main.js ── 硬件探测 / 安装编排 / IPC 网关(67 个)   │
│     └── 渲染进程 renderer/ ── UI、依赖面板、控制台、任务边栏      │
│                                                                 │
│  ② 守护进程        ModelEnv.exe --watch-daemon                   │
│     无窗口，开机自启，持续监视 → 发现缺失 → 弹系统通知            │
│                                                                 │
│  ③ 提示窗口        ModelEnv.exe --scan-only                      │
│     无主界面，扫一次 → 有缺失弹桌面小窗 → 退出                    │
│                                                                 │
└────────────────────────────────────────────────────────────────┘
```

三者互不阻塞：

- **主界面**关闭不影响守护进程（`ensureDaemon()` 只保证它活着，不重启、不杀）
- **守护进程**崩溃不会导致主界面异常
- 通知里的「安装依赖项」按钮通过自定义协议 `modelenv://install` 拉起主界面，扫描进程随即退出

### 3.2 模块分层

`src/core/` 下 27 个模块，按职责分四层：

**采集层**

| 模块 | 职责 |
|---|---|
| `hardware.js` | CPU / 内存 / 显卡（含真实显存与驱动版本）/ 磁盘。全部走 CIM，不依赖 `wmic`（Win11 24H2 起已移除） |
| `permission.js` | 权限四态探测（见 5.1） |
| `drive.js` | 盘符枚举与安装根选取 |

**决策层**

| 模块 | 职责 |
|---|---|
| `recommend.js` | 规则引擎：硬约束过滤 → 加权排序 → 输出可解释的推荐 |
| `validate.js` | 安装前的路径合法性、磁盘空间校验 |
| `layout.js` | 组件安装位置解析 |

**执行层**

| 模块 | 职责 |
|---|---|
| `net.js` | 下载器：断点续传（`.part`）、多镜像回退、SHA256 校验 |
| `http.js` | 统一 HTTP 入口（代理、超时、重试） |
| `archive.js` | 解压（zip / tar.xz / 7z） |
| `installer.js` | 安装编排：下载 → 校验 → 解压 → 写入 PATH → 登记 |
| `ps.js` | 调用系统自带 PowerShell 的统一入口 |
| `paths.js` | 用户级 PATH 管理（HKCU） |
| `migrate.js` | 组件迁移：换目录并同步 PATH 与状态 |
| `uninstall.js` | 卸载（只删自己装的） |

**能力层**

| 模块 | 职责 |
|---|---|
| `deps.js` | 依赖体检：Python import / C 头文件 / CMake `find_package` / vcpkg |
| `models.js` | 模型库：分类、下载、登记本地文件、移除 |
| `console.js` | 内置命令行：`cmd /c` 执行 + 批量回显 + 编码自适应 |
| `monitor.js` | 实时监控：CPU / 内存 / 显卡 / 磁盘 |
| `tasks.js` | 任务表：所有长任务统一登记，边栏读它 |
| `state.js` | 已安装组件状态注册表 |
| `lockfile.js` | 环境锁读写与差异比对 |
| `verify.js` | 供应链校验（三层，见 5.3） |
| `watermark.js` | 水印 HMAC 校验 |
| `logger.js` | 环形缓冲 + 按天落盘 |
| `logparse.js` | 把报错翻译成「是什么问题、怎么修」 |
| `apps.js` | 可直装软件目录 |
| `fsutil.js` | 长路径、磁盘空间等文件系统小工具 |

### 3.3 一次安装的完整数据流

```
① 探测         hardware.js  ──>  CPU / GPU / 内存 / 磁盘
                                  │
② 选择方向      用户勾选场景（web / backend / data / ai / cpp）
                                  │
③ 生成方案      recommend.js ──>  硬约束过滤（显存不够就不推 CUDA 版）
                                  │  加权排序（镜像可用性、体积、安装耗时）
                                  ▼
                             推荐表：组件 / 版本 / 适配度 / 体积
                                  │
④ 确认路径      drive.js + validate.js ──> 盘符、剩余空间、路径合法性
                                  │
⑤ 逐个安装      installer.js
                  ├─ net.js     多镜像测速 → 选最快 → 断点续传
                  ├─ verify.js  三层校验（签名 / 哈希 / 跨镜像比对）
                  ├─ archive.js 解压到 <root>/<组件>/<版本>/
                  ├─ paths.js   写 HKCU\Environment
                  └─ state.js   登记 { id, version, path, at }
                                  │
⑥ 全部完成      可导出 modelenv.lock.json（环境锁）
```

任一步失败：**中止并清理**，不会留下装了一半的环境。

### 3.4 存储布局

```
<安装根>\                      默认 D:\ModelEnv（旧的 D:\AutoED-env 也能识别）
├── git-min\  uv\  python\  node\  ...   组件，按版本分子目录
├── venvs\                              Python 虚拟环境（每项一个）
├── models\                             AI 模型
│   ├── vision\  speaker\  tts\ ...     按类别
│   └── index.json                     模型登记表
└── .autoed\                            程序私有数据
    ├── state.json                     已安装组件
    ├── cache\                         下载缓存（可安全删除）
    └── logs\                          按天滚动日志
```

**所有数据都在安装根内**，删除该目录 = 完全卸载（除 PATH 记录）。

### 3.5 完整性与安全

| 机制 | 实现 | 触发时机 |
|---|---|---|
| **水印校验** | `assets/watermark.dat` = 格式行 + base64(payload) + HMAC-SHA256 | 每次启动；失败则进入锁定界面，不创建主窗口 |
| **供应链三层校验** | ① Authenticode 签名 ② 哈希基线 `checksums.json` ③ 跨镜像比对 | 每次下载后；任一失败即删除文件并中止 |
| **PATH 只写 HKCU** | `HKCU\Environment\Path`，去重、可回滚 | 安装 / 卸载 / 迁移 |
| **日志脱敏** | 导出时过滤用户名、路径中的隐私片段 | 用户点「导出日志」 |

水印的定位要说清楚：**密钥编译在程序里，它挡的是"随手改文件"，不是专业逆向。** 要更强只能上服务端校验。

---

## 4. 功能全景

### 4.1 硬件感知与方案推荐

- 读**真实显存**和**驱动版本**，不只看 GPU 名字
- 5 个方向：网页/前端、后端服务、数据分析、机器学习、C/C++
- 推荐结果**可解释**：每个组件标注「最优 / 可用 / 不推荐」及原因
- 显存不足时**不会**推荐 CUDA 版 PyTorch，而是给 CPU 版并说明原因

### 4.2 环境安装

内置 11 个组件：

```
Git (MinGit)  uv  Python  Node.js LTS  pnpm  VS Code
CMake  Ninja  w64devkit (MinGW-w64/GCC)  PyTorch (CPU)  PyTorch (CUDA)
```

- **版本矩阵**：Python 3.10–3.13、Node 18–22、CUDA 11.8 / 12.x
- **物理隔离**：每个版本独立目录，卸载一个不影响另一个
- **全流程可中断恢复**：下载走 `.part`，断网后继续

### 4.3 软件库

可直接安装的常用工具：Notepad++、Neovim、ripgrep、GitHub CLI、DBeaver。

### 4.4 模型库

6 个类别、17 个模型：

| 类别 | 数量 | 代表 |
|---|---|---|
| 视觉 | 4 | YOLOv8n/s、Real-ESRGAN、InsightFace buffalo_l |
| 声纹 | 3 | CAM++、WeSpeaker、ECAPA-TDNN |
| 语音合成 | 3 | Piper、CosyVoice、MeloTTS |
| 语音识别 | 3 | Whisper、Paraformer、SenseVoice |
| 向量检索 | 2 | bge-small-zh、text2vec |
| 大语言模型 | 2 | Qwen2.5-0.5B / 1.5B |

两种获取方式，按网络实际情况分流：

- **可直接下载**（4 个）：走镜像 + 断点续传，落在 `<root>\models\<类别>\<id>\`
- **需手动下载**（13 个）：HuggingFace / ModelScope 国内基本连不上，给官方地址，下好后「登记已下载」

移除时区分来源：**本程序装的才删文件，登记的外部路径只取消登记。**

### 4.5 依赖体检

这是使用频率最高的功能。

**Python**

```
源码 → 提取 import → 过滤 60+ 标准库 → 映射包名 → 用指定解释器查缺
     → 列出缺失包 → 一键 pip install（在内置控制台里执行，输出可见）
```

- 包名映射：`PIL→pillow`、`cv2→opencv-python`、`bs4→beautifulsoup4`… 共 60+ 条
- **解释器可选**：面板下拉列出所有 venv；项目自带 `.venv` 时自动优先
- 同一项目换解释器结果不同——这是正确行为，不是 bug

**C / C++ / CLion**

```
CMakeLists.txt → find_package(...) / pkg_check_modules(...)
vcpkg.json     → dependencies
源码           → #include <...>
     ↓
在 CMAKE_PREFIX_PATH / vcpkg / QTDIR 等前缀里找 <Pkg>Config.cmake
     ↓
报告：缺哪个包 + 对应的 vcpkg 安装命令 + 工具链状态（cmake/编译器/构建器）
```

C/C++ 库**只识别不自动装**——没有通用包管理器，`vcpkg install` 可能编译几十分钟。给命令，由你决定。

### 4.6 全局监视（默认开启）

不需要配置任何目录。

```
扫描用户目录 + 各磁盘前 4 层
     ↓ 识别：顶层有源码 / CMakeLists / .idea / .venv / .git / requirements.txt
     ↓ 跳过：Windows、Program Files、node_modules、site-packages、w64devkit、jbr…
     ↓ 排除：程序自身目录与环境目录
项目列表（典型 10–20 个）
     ↓ 每个挂一个递归监听
保存文件 → 1.5 秒防抖 → 重新扫描 → 缺失则通知
```

每隔 45 秒重新发现一次：**新项目自动纳入、删掉的自动解绑**，无需手动维护。

### 4.7 通知

三通道，按可用性降级：

```
① Windows 系统通知（WinRT ToastNotification）
     带「安装依赖项 / 不安装」两个按钮
     ↓ 点安装 → modelenv://install → 拉起主界面 → 打开控制台 → pip 执行
② 桌面右下角小窗（系统通知不可用时）
     同样的两个按钮，20 秒自动关闭
③ 应用内弹窗（主程序启动时发现缺失）
     列出目录与包名，按钮随内容变化（能装给「立即安装」，只能手动装给「查看详情」）
```

防打扰：同一批缺失 60 秒内只提醒一次；开机扫描最多补报 3 个项目。

### 4.8 内置控制台 + 实时监控

左侧监控：CPU、内存、显卡（利用率 / 显存 / 温度，走 `nvidia-smi`）、磁盘剩余，1.5 秒刷新。

右侧是真命令行：

- `cmd /d /s /c` 实际执行，非日志窗口
- **编码自适应**：UTF-8 直通，GBK 自动重解（`dir` 这类中文输出不乱码）
- 输出按 60ms 批量推送（`dir` 一次上千行也不卡）
- `↑↓` 翻历史、`Ctrl+L` 清屏、停止按钮 `taskkill /t` 连子进程

### 4.9 任务边栏

组件安装、模型下载、pip 依赖安装**统一登记到一张任务表**，右侧滑出显示：

```
安装 3 个组件                [进行中]
█████████░░░░░░  46%   下载 uv 0.13.7

下载模型 YOLOv8n             [完成]
████████████████ 100%   模型就绪
```

有任务自动展开，失败变红。主进程广播 `tasks:update`，界面只做渲染。

### 4.10 诊断、迁移、卸载

- **诊断**：PATH 用量、命令实际解析到哪个路径、版本一致性
- **迁移**：把已装组件换到另一个盘，同步 PATH 与状态记录
- **卸载**：只删自己装的（比对 `state.json` 与安装根）
- **日志解读**：把一大段报错翻译成「是什么问题、怎么修」

### 4.11 环境锁

导出 `modelenv.lock.json`：

```json
{
  "lockVersion": 1,
  "tool": "ModelEnv",
  "components": [{ "id": "python", "version": "3.12.16", "path": "..." }],
  "hardware": { "cpu": "...", "gpu": { "vramGB": 6 } }
}
```

另一台机器导入 → 逐项比对 → 缺什么装什么，版本不同会标出来。

### 4.12 多语言

523 条词条 × 6 种语言，词条对齐由 `npm run i18n:check` 在 CI 里强制校验。

---

## 5. 高级模式

### 5.1 权限四态模型

不靠"能不能写"来猜，而是明确区分：

| 状态 | 含义 | 程序行为 |
|---|---|---|
| `portable` | 普通用户，可写 HKCU | 正常全功能 |
| `elevation-blocked` | UAC 关闭且非交互会话 | 提示可能受限 |
| `already-elevated` | 已提权 | 正常（但不主动用权限） |
| `admin-filtered` | 管理员组但未提权 | 正常（HKCU 仍可写） |

**任何状态下都不请求提权**，状态只影响提示文案。

### 5.2 网络：多镜像与代理

GitHub 直链在部分网络下不可达，所以下载器支持：

- **镜像回退**：`ghfast.top` / `ghfile.geekertao.top` / `ghproxy.net`，逐个尝试
- **并行测速**：启动时探测各镜像延迟，记录最快的一个
- **断点续传**：`.part` 文件 + Range 请求
- **HTTP 代理**：跟随系统 / 手动 / 直连三选一

npm 与 Electron 二进制走 `npmmirror`。

### 5.3 供应链三层校验

```
① Authenticode 签名  → 是不是官方签的
② 哈希基线           → 是不是预期的那份（checksums.json）
③ 跨镜像比对         → 两个镜像下到的是不是同一个东西
```

**任一失败：删除已下载文件，中止安装，报错说明哪一层没过。**

### 5.4 守护进程的边界

| 参数 | 值 | 说明 |
|---|---|---|
| 扫描深度 | 4 层 | 更深的项目需要手动添加 |
| 单次预算 | 8 秒 / 30 个项目 | 超时返回已找到的 |
| 发现周期 | 45 秒 | 新项目自动纳入 |
| 重建监听 | 10 分钟 | 兜底休眠唤醒后 `fs.watch` 静默失效 |
| 异常策略 | 记录不退出 | `uncaughtException` / `unhandledRejection` |
| 初始补报 | 最多 3 个 | 开机时已存在的缺失 |

### 5.5 命令行开关

开发与自动化用（共 33 个，下表是常用的）：

| 开关 | 作用 |
|---|---|
| `--watch-daemon` | 守护进程模式（无界面，常驻） |
| `--scan-only` | 扫一次就退出 |
| `--install-deps=<file>` | 读取待安装清单并执行 |
| `--show-deps` / `--show-models` / `--show-console` / `--show-diag` / `--show-software` / `--show-advanced` | 启动即打开对应面板 |
| `--demo=<scenario>` | 预填场景，便于演示 |
| `--screenshot=<path>` / `--shot-delay=<ms>` / `--shot-scroll` | 截图回归 |
| `--no-tutorial` | 跳过引导 |
| `--install-one=<id>` | 只装单个组件（测试用） |
| `--test-notify` / `--task-demo` / `--toast-demo` | 通知与边栏的自测 |

### 5.6 便携模式

用 `ModelEnv-x.y.z-portable.exe` 启动时，electron-builder 会注入
`PORTABLE_EXECUTABLE_DIR`，程序据此把用户数据写到 exe 同级目录，
不碰 `%APPDATA%`。同一个可执行文件，exe 形态自动切换行为。

---

## 6. 扩展与二次开发

### 6.1 目录结构

```
src/
├── main/         主进程、preload、扫描窗口 preload
├── renderer/     UI（index.html / app.js / styles.css / locked.html / scan.html）
├── core/         27 个核心模块（不含 DOM、不含 UI）
├── data/         components.json / scenarios.json / models.json / checksums.json / releases.json
└── i18n/         6 种语言词条
tools/            构建、签名、校验、图标生成、水印生成
```

### 6.2 常用脚本

| 脚本 | 用途 |
|---|---|
| `npm start` | 开发运行 |
| `npm run dist` | 打包（未签名） |
| `npm run sign:artifacts` | 签名并重算 `latest.yml` |
| `npm run build:signed` | 上面两步合一 |
| `npm run i18n:check` | 六语词条对齐校验（CI 必跑） |
| `npm run watermark:make` | 重新生成水印 |
| `npm run verify:sources` | 校验所有下载源可达性 |
| `python tools/make-icon.py` | 重新生成图标 |

### 6.3 新增一个组件

1. 在 `src/data/components.json` 加条目（id / 名称 / 版本 / 下载地址 / 校验 / 安装方式）
2. 在 `src/core/installer.js` 的安装分支里处理对应 `kind`
3. 在 `recommend.js` 的规则里加入推荐条件
4. 跑 `npm run verify:sources` 确认下载源可用

### 6.4 打包与签名

- electron-builder 生成 NSIS 安装包 + portable
- 签名与构建分离：`dist` 不签名（构建环境可能无法访问时间戳服务器），`sign:artifacts` 单独签并重算 `latest.yml`
- CI 三道检查：依赖安装、六语词条对齐、私钥泄漏扫描

---

## 7. 已知边界

诚实列出做不到的事：

| 边界 | 原因 | 应对 |
|---|---|---|
| **不自动装 C/C++ 库** | 没有通用包管理器，`vcpkg install` 可能编译数十分钟 | 给出可直接复制的命令 |
| **不检测 pip 之外的语言依赖** | Node / Rust / Go 的依赖由各自工具链管理 | 后续按需扩展 |
| **水印挡不住逆向** | 密钥在程序内 | 定位是"防误改"，不是 DRM |
| **全局监视有深度上限** | 全盘遍历代价过高 | 深目录可手动添加；或用「监视这个项目」 |
| **系统通知依赖 Windows 设置** | 专注助手 / 通知关闭时会静默丢弃 | 自动降级到桌面小窗 |
| **签名是自签证书** | 未购买商业证书 | SmartScreen 会提示"未知发布者"，选"仍要运行" |
| **不支持多用户共享安装** | 设计为单用户 HKCU 模式 | 每个用户各装一份 |

---

## 附：术语表

| 术语 | 含义 |
|---|---|
| **安装根** | 所有组件的父目录，默认 `D:\ModelEnv` |
| **环境锁** | `modelenv.lock.json`，记录一份环境的确切构成 |
| **守护进程** | `--watch-daemon` 启动的无界面进程，开机到关机持续监视 |
| **水印** | `assets/watermark.dat`，HMAC 签名的完整性凭据 |
| **任务表** | 进程内所有长任务的统一登记，边栏读取 |
| **三层校验** | 签名 → 哈希基线 → 跨镜像比对 |

---

*本文档描述的行为对应 0.11.4。代码即文档：`src/core/*.js` 每个文件头部都有职责说明。*
