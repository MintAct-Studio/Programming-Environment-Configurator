'use strict'
/**
 * 依赖体检：扫项目里的源码，找出本机缺的 Python 包 / C 头文件。
 *
 * 用法场景：在 PyCharm 里写 `import pygame`，本机没装 pygame —— 保存后
 * 这个模块重新扫描，界面就会提示"缺 pygame"，一键装进指定的 Python 环境。
 *
 * 只做识别与安装建议，不修改用户的源码。
 */
const fs = require('node:fs')
const fsp = require('node:fs/promises')
const path = require('node:path')
const os = require('node:os')
const { spawn } = require('node:child_process')

const MAX_FILES = 400
const MAX_DEPTH = 6
const SKIP_DIRS = new Set([
  'node_modules', '.git', 'venv', '.venv', 'env', '__pycache__',
  'dist', 'build', '.idea', '.vscode', 'site-packages'
])

/** Python 标准库 / 内置模块，不需要安装 */
const STDLIB = new Set([
  'os', 'sys', 're', 'json', 'math', 'time', 'datetime', 'random', 'io', 'abc',
  'argparse', 'asyncio', 'base64', 'binascii', 'bisect', 'calendar', 'cmath',
  'collections', 'concurrent', 'contextlib', 'copy', 'csv', 'ctypes', 'dataclasses',
  'decimal', 'difflib', 'email', 'enum', 'errno', 'functools', 'gc', 'getpass',
  'glob', 'gzip', 'hashlib', 'heapq', 'hmac', 'html', 'http', 'importlib', 'inspect',
  'itertools', 'logging', 'lzma', 'mimetypes', 'multiprocessing', 'operator',
  'pathlib', 'pickle', 'platform', 'pprint', 'queue', 'secrets', 'select',
  'shelve', 'shlex', 'shutil', 'signal', 'socket', 'sqlite3', 'ssl', 'stat',
  'statistics', 'string', 'struct', 'subprocess', 'sysconfig', 'tempfile',
  'textwrap', 'threading', 'timeit', 'tkinter', 'traceback', 'types', 'typing',
  'unittest', 'urllib', 'uuid', 'venv', 'warnings', 'weakref', 'xml', 'zipfile',
  'zlib', '__future__', 'builtins'
])

/** import 名 → pip 包名（不一致的才写在这里） */
const MODULE_TO_PACKAGE = {
  cv2: 'opencv-python',
  PIL: 'pillow',
  sklearn: 'scikit-learn',
  skimage: 'scikit-image',
  bs4: 'beautifulsoup4',
  yaml: 'pyyaml',
  dotenv: 'python-dotenv',
  Crypto: 'pycryptodome',
  jwt: 'pyjwt',
  serial: 'pyserial',
  usb: 'pyusb',
  git: 'gitpython',
  docx: 'python-docx',
  pptx: 'python-pptx',
  openpyxl: 'openpyxl',
  grpc: 'grpcio',
  zmq: 'pyzmq',
  psutil: 'psutil',
  wx: 'wxpython',
  fitz: 'pymupdf',
  imageio_ffmpeg: 'imageio-ffmpeg',
  soundfile: 'soundfile',
  librosa: 'librosa',
  whisper: 'openai-whisper',
  transformers: 'transformers',
  datasets: 'datasets',
  accelerate: 'accelerate',
  peft: 'peft',
  diffusers: 'diffusers',
  onnxruntime: 'onnxruntime',
  insightface: 'insightface',
  face_recognition: 'face-recognition',
  pygame: 'pygame',
  pyglet: 'pyglet',
  arcade: 'arcade',
  flask: 'flask',
  django: 'django',
  fastapi: 'fastapi',
  uvicorn: 'uvicorn',
  requests: 'requests',
  httpx: 'httpx',
  aiohttp: 'aiohttp',
  selenium: 'selenium',
  playwright: 'playwright',
  pytest: 'pytest',
  numpy: 'numpy',
  pandas: 'pandas',
  matplotlib: 'matplotlib',
  scipy: 'scipy',
  torch: 'torch',
  torchvision: 'torchvision',
  tensorflow: 'tensorflow',
  keras: 'keras',
  jax: 'jax',
  openai: 'openai',
  anthropic: 'anthropic',
  langchain: 'langchain',
  tiktoken: 'tiktoken',
  sentencepiece: 'sentencepiece',
  tqdm: 'tqdm',
  rich: 'rich',
  click: 'click',
  pydantic: 'pydantic'
}

/** 常见第三方 C 头文件 → 需要装的组件（给出提示用） */
const C_HEADER_HINTS = {
  'curl/curl.h': 'libcurl（w64devkit 不带，需自行编译或换 MSYS2）',
  'sqlite3.h': 'SQLite 开发包',
  'zlib.h': 'zlib 开发包',
  'openssl/ssl.h': 'OpenSSL 开发包',
  'SDL2/SDL.h': 'SDL2 开发包',
  'raylib.h': 'raylib',
  'GL/gl.h': 'OpenGL 头文件（通常随显卡驱动或 MinGW 提供）'
}

/** 递归收集源码文件（跳过依赖目录，限深度和数量） */
async function collectFiles(root) {
  const py = []
  const c = []
  const cmake = []
  let count = 0

  async function walk(dir, depth) {
    if (depth > MAX_DEPTH || count > MAX_FILES) return
    let entries
    try {
      entries = await fsp.readdir(dir, { withFileTypes: true })
    } catch {
      return
    }
    for (const ent of entries) {
      if (count > MAX_FILES) return
      const full = path.join(dir, ent.name)
      if (ent.isDirectory()) {
        if (SKIP_DIRS.has(ent.name.toLowerCase())) continue
        await walk(full, depth + 1)
      } else if (ent.isFile()) {
        const ext = path.extname(ent.name).toLowerCase()
        if (ext === '.py') {
          py.push(full)
          count += 1
        } else if (['.c', '.h', '.cpp', '.hpp', '.cc'].includes(ext)) {
          c.push(full)
          count += 1
        } else if (ext === '.cmake' || ent.name === 'CMakeLists.txt' || ent.name === 'vcpkg.json') {
          cmake.push(full)
          count += 1
        }
      }
    }
  }

  await walk(root, 0)
  return { py, c, cmake }
}

/** 从 Python 源码里抽 import 的顶层模块名 */
function parsePythonImports(src) {
  const out = new Set()
  const importRe = /^\s*(?:from\s+([A-Za-z_][\w.]*)\s+import|import\s+([^\n#]+))/gm
  let m
  while ((m = importRe.exec(src))) {
    if (m[1]) {
      out.add(m[1].split('.')[0])
    } else if (m[2]) {
      for (const part of m[2].split(',')) {
        const name = part.trim().split(/\s+as\s+/)[0].trim()
        if (/^[A-Za-z_][\w.]*$/.test(name)) out.add(name.split('.')[0])
      }
    }
  }
  return out
}

/** 从 C/C++ 源码里抽 #include <...> 的第三方头文件 */
function parseCIncludes(src) {
  const out = new Set()
  const re = /^\s*#\s*include\s*<([^>]+)>/gm
  let m
  while ((m = re.exec(src))) {
    const h = m[1].trim()
    // 标准 C/C++ 头（没有目录分隔符且不以 .h 结尾的也当成标准头）
    if (!h.includes('/') && !h.startsWith('sys/')) out.add(h)
    else out.add(h)
  }
  return out
}

/** 找本机可用的 Python 解释器（优先装在这个环境里的） */
async function findPython(installRoot) {
  const candidates = []
  if (installRoot) {
    const pyRoot = path.join(installRoot, 'python')
    try {
      for (const ent of await fsp.readdir(pyRoot, { withFileTypes: true })) {
        if (ent.isDirectory()) candidates.push(path.join(pyRoot, ent.name, 'python.exe'))
      }
    } catch {
      /* 没有 */
    }
    candidates.push(path.join(installRoot, 'python', 'python.exe'))
    try {
      for (const ent of await fsp.readdir(path.join(installRoot, 'venvs'), { withFileTypes: true })) {
        if (ent.isDirectory()) {
          candidates.push(path.join(installRoot, 'venvs', ent.name, 'Scripts', 'python.exe'))
        }
      }
    } catch {
      /* 没有 */
    }
  }
  for (const c of candidates) {
    if (fs.existsSync(c)) return c
  }
  return null
}

/** 列出本机可用的 Python 解释器（供界面选择用哪个环境检查） */
async function listPythons(installRoot) {
  const out = []
  const push = (p, label) => {
    if (p && fs.existsSync(p) && !out.some((x) => x.path === p)) out.push({ path: p, label })
  }
  if (!installRoot) return out

  const venvRoot = path.join(installRoot, 'venvs')
  try {
    for (const ent of await fsp.readdir(venvRoot, { withFileTypes: true })) {
      if (!ent.isDirectory()) continue
      push(path.join(venvRoot, ent.name, 'Scripts', 'python.exe'), `venv: ${ent.name}`)
    }
  } catch {
    /* 没有 venvs */
  }

  const pyRoot = path.join(installRoot, 'python')
  try {
    for (const ent of await fsp.readdir(pyRoot, { withFileTypes: true })) {
      if (ent.isDirectory()) {
        push(path.join(pyRoot, ent.name, 'python.exe'), `Python ${ent.name}`)
      }
    }
  } catch {
    /* 没有 */
  }
  push(path.join(pyRoot, 'bin', 'python.exe'), 'Python (uv)')
  push(path.join(pyRoot, 'python.exe'), 'Python')
  return out
}

/* ------------------------- CMake / CLion ------------------------- */

/** find_package 名称 → vcpkg 包名 / 安装提示 */
const CMAKE_HINTS = {
  OpenCV: 'vcpkg install opencv4',
  Qt5: 'Qt5 SDK 或 vcpkg install qt5-base',
  Qt6: 'Qt6 SDK 或 vcpkg install qtbase',
  SDL2: 'vcpkg install sdl2',
  SDL: 'vcpkg install sdl2',
  Boost: 'vcpkg install boost',
  SFML: 'vcpkg install sfml',
  glfw3: 'vcpkg install glfw3',
  GLFW: 'vcpkg install glfw3',
  Vulkan: 'Vulkan SDK',
  CUDA: 'CUDA Toolkit',
  OpenGL: '通常随显卡驱动提供',
  GLEW: 'vcpkg install glew',
  spdlog: 'vcpkg install spdlog',
  fmt: 'vcpkg install fmt',
  nlohmann_json: 'vcpkg install nlohmann-json',
  'yaml-cpp': 'vcpkg install yaml-cpp',
  protobuf: 'vcpkg install protobuf',
  gRPC: 'vcpkg install grpc',
  Eigen3: 'vcpkg install eigen3',
  PCL: 'vcpkg install pcl',
  VTK: 'vcpkg install vtk',
  FFmpeg: 'vcpkg install ffmpeg',
  GTest: 'vcpkg install gtest',
  Catch2: 'vcpkg install catch2',
  pybind11: 'vcpkg install pybind11',
  ZLIB: 'vcpkg install zlib',
  OpenSSL: 'vcpkg install openssl',
  CURL: 'vcpkg install curl',
  SQLite3: 'vcpkg install sqlite3',
  Threads: null
}

/** 从 CMakeLists / *.cmake 里抽 find_package 与 pkg_check_modules */
function parseCmakeDeps(src) {
  const out = new Set()
  const fp = /\bfind_package\s*\(\s*([A-Za-z_][\w.-]*)/g
  let m
  while ((m = fp.exec(src))) out.add(m[1])
  const pc = /\bpkg_check_modules\s*\(\s*[A-Za-z_][\w]*\s+([^)]+)\)/g
  while ((m = pc.exec(src))) {
    for (const part of m[1].split(/\s+/)) {
      if (/^[A-Za-z_][\w.+-]*$/.test(part) && !/^(REQUIRED|QUIET|IMPORTED_TARGET)$/.test(part)) out.add(part)
    }
  }
  return out
}

/** CMake 的搜索前缀：环境变量 + vcpkg + 安装目录 + 常见 SDK 位置 */
function cmakePrefixes(installRoot) {
  const dirs = []
  const push = (p) => {
    if (p && fs.existsSync(p) && !dirs.includes(p)) dirs.push(p)
  }
  for (const p of String(process.env.CMAKE_PREFIX_PATH || '').split(';')) push(p.trim())
  if (installRoot) {
    push(path.join(installRoot, 'vcpkg', 'installed', 'x64-windows'))
    push(path.join(installRoot, 'vcpkg', 'installed', 'x86-windows'))
    push(path.join(installRoot, 'msys64', 'mingw64'))
    push(installRoot)
  }
  for (const p of ['C:\\vcpkg\\installed\\x64-windows', 'C:\\Qt', 'C:\\Program Files\\OpenCV',
    'C:\\Program Files\\opencv', 'C:\\Program Files\\NVIDIA GPU Computing Toolkit\\CUDA',
    'C:\\Program Files (x86)\\Microsoft Visual Studio']) push(p)
  return dirs
}

/** 在若干前缀里找某个包的 CMake 配置文件（限深度、限量） */
async function findCmakePackage(name, dirs, deadline = Infinity) {
  const targets = [
    `${name}Config.cmake`,
    `${name.toLowerCase()}-config.cmake`,
    `${name.toLowerCase()}Config.cmake`
  ]
  let visited = 0

  async function walk(dir, depth) {
    if (depth > 4 || visited > 1200 || Date.now() > deadline) return false
    let entries
    try {
      entries = await fsp.readdir(dir, { withFileTypes: true })
    } catch {
      return false
    }
    for (const ent of entries) {
      if (visited > 1200 || Date.now() > deadline) return false
      visited += 1
      const full = path.join(dir, ent.name)
      if (ent.isFile() && targets.includes(ent.name)) return true
      if (ent.isDirectory()) {
        const lower = ent.name.toLowerCase()
        if (lower === 'node_modules' || lower === '.git' || lower === 'src' || lower === 'build') continue
        if (await walk(full, depth + 1)) return true
      }
    }
    return false
  }

  for (const d of dirs) {
    if (await walk(d, 0)) return true
  }
  return false
}

/** 工具链检查：cmake / 编译器 / 构建器 */
function checkToolchain() {
  const which = (names) => {
    const exts = process.platform === 'win32' ? ['.exe', '.cmd', '.bat'] : ['']
    for (const dir of String(process.env.PATH || '').split(path.delimiter)) {
      for (const n of names) {
        for (const ext of exts) {
          const full = path.join(dir, n + ext)
          if (fs.existsSync(full)) return full
        }
      }
    }
    return null
  }
  return {
    cmake: which(['cmake']),
    compiler: which(['g++', 'clang++', 'cl']),
    builder: which(['ninja', 'mingw32-make', 'make'])
  }
}

/* ------------------------- IDE 项目发现 ------------------------- */

/**
 * 从 JetBrains 的 recentProjects.xml 里读出最近打开的项目目录。
 * PyCharm / CLion / IDEA 都是这个格式，路径里的 $USER_HOME$ 要展开。
 */
async function jetbrainsProjects() {
  const out = []
  const seen = new Set()
  const base = path.join(os.homedir(), 'AppData', 'Roaming', 'JetBrains')
  const expand = (p) =>
    String(p)
      .replace(/^\$USER_HOME\$/i, os.homedir())
      .replace(/\//g, path.sep)

  let dirs = []
  try {
    dirs = await fsp.readdir(base, { withFileTypes: true })
  } catch {
    return out
  }

  for (const ent of dirs) {
    if (!ent.isDirectory()) continue
    const ide = ent.name
    // air / consentOptions 这类不是 IDE 目录，跳过
    if (!/^(PyCharm|CLion|IDEA|IntelliJIdea|WebStorm|GoLand|Rider|DataGrip|RustRover|PhpStorm|RubyMine)/i.test(ide)) continue

    const file = path.join(base, ide, 'options', 'recentProjects.xml')
    const raw = await fsp.readFile(file, 'utf8').catch(() => null)
    if (!raw) continue

    // entry key="$USER_HOME$/CLionProjects/untitled"
    const re = /<entry\s+key="([^"]+)"/g
    let m
    while ((m = re.exec(raw))) {
      const full = expand(m[1])
      if (seen.has(full)) continue
      if (!fs.existsSync(full)) continue
      seen.add(full)
      out.push({
        path: full,
        name: path.basename(full),
        ide: ide.replace(/\d{4}\.\d+.*$/, '').replace(/^(PyCharm|CLion|IDEA|IntelliJ.*)$/i, '$1')
      })
    }
  }
  return out
}

/* ------------------------- 全局项目发现 ------------------------- */

const HEAVY_DIRS = new Set([
  'include', 'lib', 'libs', 'bin', 'obj', 'share', 'jbr', 'w64devkit', 'cpython-3.12.16-windows-x86_64-none',
  'site-packages', 'dist-info', 'cmake', 'modules', 'packages', 'node_modules', 'migrations',
  'windows', 'program files', 'program files (x86)', 'programdata', '$recycle.bin',
  'system volume information', 'node_modules', '.git', '.svn', 'venv', '.venv', 'env',
  'site-packages', '__pycache__', '.idea', '.vscode', 'build', 'dist', 'out', 'target',
  'appdata', 'cache', 'temp', 'tmp', 'recovery', 'perflogs'
])

/**
 * 一个目录像不像"项目"。
 * 除了源码，也认 IDE 标记（.idea / .vscode）和虚拟环境 ——
 * 很多项目源码在 src/ 里，顶层只有 .idea 和 venv。
 */
async function looksLikeProject(dir) {
  let entries
  try {
    entries = await fsp.readdir(dir, { withFileTypes: true })
  } catch {
    return null
  }
  let score = 0
  const names = new Set()
  let pyFiles = 0
  let cFiles = 0
  for (const e of entries) {
    names.add(e.name.toLowerCase())
    if (!e.isFile()) continue
    const ext = path.extname(e.name).toLowerCase()
    if (ext === '.py') pyFiles += 1
    else if (['.c', '.cpp', '.cc'].includes(ext)) cFiles += 1
    // 头文件不算分：include 目录里成千上万个 .h 会污染结果
  }
  // 封顶，避免 "文件越多分越高" 把库目录顶到最前面
  score += Math.min(pyFiles, 3) * 2
  score += Math.min(cFiles, 3) * 2
  const hasManifest =
    names.has('pyproject.toml') || names.has('requirements.txt') || names.has('setup.py') || names.has('pipfile')
  if (names.has('cmakelists.txt')) score += 4
  if (hasManifest) score += 3
  // IDE / 环境标记：源码可能在子目录里，这些标记是更强的信号
  if (names.has('.idea')) score += 4
  if (names.has('.vscode')) score += 1
  if (names.has('venv') || names.has('.venv') || names.has('env')) score += 2
  if (names.has('.git')) score += 2
  return score >= 3 ? score : null
}

/** 项目自带的解释器优先 */
async function projectInterpreter(dir) {
  const candidates = [
    path.join(dir, '.venv', 'Scripts', 'python.exe'),
    path.join(dir, 'venv', 'Scripts', 'python.exe'),
    path.join(dir, 'env', 'Scripts', 'python.exe'),
    path.join(dir, '.venv', 'bin', 'python'),
    path.join(dir, 'venv', 'bin', 'python')
  ]
  for (const p of candidates) {
    if (fs.existsSync(p)) return p
  }
  return null
}

/** 全局扫描的根目录：用户目录 + 各固定盘（浅层） */
function globalRoots() {
  const roots = [os.homedir()]
  if (process.platform === 'win32') {
    for (let i = 68; i <= 90; i += 1) {
      const letter = String.fromCharCode(i)
      const p = `${letter}:\\`
      if (fs.existsSync(p)) roots.push(p)
    }
  }
  return [...new Set(roots)]
}

/**
 * 全局发现项目（限定深度与时间，跳过系统/依赖目录）。
 * @param {object} opts
 * @param {string[]} [opts.roots]
 * @param {number} [opts.maxDepth]
 * @param {number} [opts.maxProjects]
 * @param {number} [opts.budgetMs]
 */
async function discoverProjects(opts = {}) {
  const roots = opts.roots || globalRoots()
  const exclude = (opts.excludePaths || []).map((p) => path.resolve(p).toLowerCase())
  const isExcluded = (p) => exclude.some((e) => path.resolve(p).toLowerCase().startsWith(e))
  const maxDepth = opts.maxDepth || 4
  const maxProjects = opts.maxProjects || 40
  const budget = Date.now() + (opts.budgetMs || 6000)
  const found = []
  const seen = new Set()
  let visited = 0

  async function walk(dir, depth) {
    if (found.length >= maxProjects) return
    if (Date.now() > budget) return
    if (visited > 4000) return
    visited += 1

    if (isExcluded(dir)) return
    const score = await looksLikeProject(dir)
    if (score) {
      if (!seen.has(dir)) {
        seen.add(dir)
        found.push({ folder: dir, name: path.basename(dir), score })
      }
      // 项目内部不再往下挖
      return
    }

    if (depth >= maxDepth) return

    let entries
    try {
      entries = await fsp.readdir(dir, { withFileTypes: true })
    } catch {
      return
    }
    for (const e of entries) {
      if (!e.isDirectory()) continue
      const lower = e.name.toLowerCase()
      if (HEAVY_DIRS.has(lower)) continue
      if (lower.startsWith('.')) continue
      await walk(path.join(dir, e.name), depth + 1)
    }
  }

  for (const r of roots) {
    await walk(r, 0)
    if (found.length >= maxProjects || Date.now() > budget) break
  }

  // 给每个项目配解释器（自带的优先）
  const out = []
  for (const p of found) {
    const hasManifest = await fsp
      .access(path.join(p.folder, 'requirements.txt'))
      .then(() => true)
      .catch(() =>
        fsp
          .access(path.join(p.folder, 'pyproject.toml'))
          .then(() => true)
          .catch(() => false)
      )
    out.push({ ...p, hasManifest, pythonExe: await projectInterpreter(p.folder) })
  }
  return out.sort((a, b) => b.score - a.score).slice(0, maxProjects)
}
/** 一次性问 Python：这些模块哪些没装 */
function checkPythonModules(pythonExe, modules) {
  return new Promise((resolve, reject) => {
    const script = [
      'import importlib.util, json, sys',
      'mods = json.loads(sys.argv[1])',
      'res = {}',
      'for m in mods:',
      '    try:',
      '        res[m] = importlib.util.find_spec(m) is not None',
      '    except Exception:',
      '        res[m] = False',
      'print(json.dumps(res))'
    ].join('\n')

    const child = spawn(pythonExe, ['-c', script, JSON.stringify(modules)], {
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe']
    })
    let out = ''
    let err = ''
    child.stdout.on('data', (d) => {
      out += d.toString()
    })
    child.stderr.on('data', (d) => {
      err += d.toString()
    })
    child.on('error', reject)
    child.on('close', (code) => {
      if (code !== 0) return reject(new Error(err.trim() || `Python 退出码 ${code}`))
      try {
        resolve(JSON.parse(out.trim().split('\n').pop()))
      } catch (e) {
        reject(new Error('解析 Python 输出失败'))
      }
    })
  })
}

/** 扫描一个项目目录，返回缺失依赖 */
async function scan({ folder, installRoot, pythonExe }) {
  const root = path.resolve(folder)
  const stat = await fsp.stat(root).catch(() => null)
  if (!stat || !stat.isDirectory()) throw new Error('目录不存在')

  const { py, c, cmake } = await collectFiles(root)

  // Python：统计模块 → 需要它的文件
  const moduleFiles = new Map()
  for (const file of py.slice(0, MAX_FILES)) {
    const src = await fsp.readFile(file, 'utf8').catch(() => '')
    if (!src) continue
    for (const mod of parsePythonImports(src)) {
      if (STDLIB.has(mod)) continue
      if (!moduleFiles.has(mod)) moduleFiles.set(mod, [])
      moduleFiles.get(mod).push(path.relative(root, file))
    }
  }

  const interpreter = pythonExe || (await findPython(installRoot))
  let missingPython = []
  let checkedPython = false
  let pythonError = null

  if (interpreter && moduleFiles.size) {
    checkedPython = true
    try {
      const present = await checkPythonModules(interpreter, [...moduleFiles.keys()])
      for (const [mod, files] of moduleFiles) {
        if (!present[mod]) {
          missingPython.push({
            module: mod,
            package: MODULE_TO_PACKAGE[mod] || mod,
            files: files.slice(0, 5),
            fileCount: files.length
          })
        }
      }
    } catch (err) {
      pythonError = err.message
    }
  }

  // C/C++：只识别第三方头
  const headerFiles = new Map()
  for (const file of c.slice(0, MAX_FILES)) {
    const src = await fsp.readFile(file, 'utf8').catch(() => '')
    if (!src) continue
    for (const h of parseCIncludes(src)) {
      // 标准头：不带目录的那一批（stdio.h、stdlib.h …）直接跳过
      const isStd = /^[a-z_]+\.h$/.test(h) || h.startsWith('bits/') || h.startsWith('sys/')
      if (isStd) continue
      if (!headerFiles.has(h)) headerFiles.set(h, [])
      headerFiles.get(h).push(path.relative(root, file))
    }
  }

  const cMissing = []
  if (installRoot) {
    const incDirs = [
      path.join(installRoot, 'w64devkit', 'x86_64-w64-mingw32', 'include'),
      path.join(installRoot, 'w64devkit', 'include')
    ].filter((d) => fs.existsSync(d))

    for (const [h, files] of headerFiles) {
      const found = incDirs.some((d) => fs.existsSync(path.join(d, ...h.split('/'))))
      if (!found) {
        cMissing.push({
          header: h,
          files: files.slice(0, 5),
          fileCount: files.length,
          hint: C_HEADER_HINTS[h] || '第三方库，需要自行安装'
        })
      }
    }
  }

  // ---- CMake / CLion ----
  const cmakeNames = new Map()
  let vcpkgDeps = []
  for (const file of cmake.slice(0, 40)) {
    const src = await fsp.readFile(file, 'utf8').catch(() => '')
    if (!src) continue
    if (path.basename(file) === 'vcpkg.json') {
      try {
        const doc = JSON.parse(src.replace(/^\uFEFF/, ''))
        const add = (d) => {
          const n = typeof d === 'string' ? d : d && d.name
          if (n && !vcpkgDeps.includes(n)) vcpkgDeps.push(n)
        }
        for (const d of doc.dependencies || []) add(d)
        for (const [n, v] of Object.entries(doc['features'] || {})) {
          for (const d of (v && v.dependencies) || []) add(d)
        }
      } catch {
        /* vcpkg.json 格式不对就跳过 */
      }
      continue
    }
    for (const name of parseCmakeDeps(src)) {
      if (!cmakeNames.has(name)) cmakeNames.set(name, [])
      cmakeNames.get(name).push(path.relative(root, file))
    }
  }

  const cmakeMissing = []
  const cmakeFound = []
  if (cmakeNames.size) {
    const prefixes = cmakePrefixes(installRoot)
    // 整个 CMake 检查最多花 3 秒；超时的包标成"未确认"，不误报成缺失
    const deadline = Date.now() + 3000
    for (const [name, files] of cmakeNames) {
      if (name === 'Threads') continue // 内置，永远有
      const budgetLeft = Date.now() < deadline
      const ok = budgetLeft ? await findCmakePackage(name, prefixes, deadline) : true
      const row = {
        name,
        files: files.slice(0, 4),
        fileCount: files.length,
        hint: CMAKE_HINTS[name] === undefined ? 'CMake 包，需自行安装并配置 CMAKE_PREFIX_PATH' : CMAKE_HINTS[name],
        inVcpkg: vcpkgDeps.some((d) => d.toLowerCase().startsWith(name.toLowerCase()))
      }
      if (ok) cmakeFound.push(row)
      else cmakeMissing.push(row)
    }
  }

  return {
    folder: root,
    pythonFiles: py.length,
    cFiles: c.length,
    cmake: {
      detected: cmake.some((f) => path.basename(f) === 'CMakeLists.txt'),
      files: cmake.length,
      found: cmakeFound,
      missing: cmakeMissing,
      vcpkg: vcpkgDeps,
      toolchain: checkToolchain()
    },
    interpreter,
    pythonError,
    checkedPython,
    modules: [...moduleFiles.keys()].sort(),
    missingPython,
    missingC: cMissing
  }
}

/** 装 Python 包 */
function installPackages({ pythonExe, packages, onProgress }) {
  return new Promise((resolve, reject) => {
    if (!pythonExe) return reject(new Error('没找到可用的 Python 解释器'))
    if (!packages || !packages.length) return reject(new Error('没有要安装的包'))

    onProgress({ phase: 'install', percent: 5, message: `准备安装 ${packages.length} 个包` })
    const args = ['-m', 'pip', 'install', '--disable-pip-version-check', ...packages]
    const child = spawn(pythonExe, args, { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] })

    let out = ''
    const onData = (d) => {
      const text = d.toString()
      out += text
      const line = text.split(/\r?\n/).filter(Boolean).pop() || ''
      // 粗略进度：按安装阶段推进，pip 本身不提供百分比
      if (/Collecting|Downloading/i.test(line)) onProgress({ phase: 'install', percent: 35, message: line.trim().slice(0, 80) })
      else if (/Installing|Building/i.test(line)) onProgress({ phase: 'install', percent: 75, message: line.trim().slice(0, 80) })
    }
    child.stdout.on('data', onData)
    child.stderr.on('data', onData)

    child.on('error', reject)
    child.on('close', (code) => {
      if (code === 0) {
        onProgress({ phase: 'done', percent: 100, message: '安装完成' })
        return resolve({ ok: true, output: out })
      }
      reject(new Error((out.trim().split(/\r?\n/).slice(-5).join('\n')) || `pip 退出码 ${code}`))
    })
  })
}

/** 监听目录，源码变化时回调（用于"保存即检测"） */
const watchers = new Map()

function watchFolder(folder, onChange) {
  const root = path.resolve(folder)
  if (watchers.has(root)) return watchers.get(root)

  let timer = null
  let watcher
  try {
    watcher = fs.watch(root, { recursive: true }, (_event, filename) => {
      if (!filename) return
      if (!/\.(py|c|h|cpp|hpp|cc)$/i.test(filename)) return
      clearTimeout(timer)
      timer = setTimeout(() => onChange({ folder: root, changed: filename }), 1500)
    })
  } catch (err) {
    throw new Error(`无法监听 ${root}：${err.message}`)
  }

  const stop = () => {
    clearTimeout(timer)
    watcher.close()
    watchers.delete(root)
  }
  watchers.set(root, stop)
  return stop
}

function watchedFolders() {
  return [...watchers.keys()]
}

module.exports = {
  scan,
  jetbrainsProjects,
  discoverProjects,
  listPythons,
  installPackages,
  watchFolder,
  watchedFolders,
  findPython,
  MODULE_TO_PACKAGE,
  STDLIB
}
