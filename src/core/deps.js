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
        }
      }
    }
  }

  await walk(root, 0)
  return { py, c }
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

  const { py, c } = await collectFiles(root)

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

  return {
    folder: root,
    pythonFiles: py.length,
    cFiles: c.length,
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
  listPythons,
  installPackages,
  watchFolder,
  watchedFolders,
  findPython,
  MODULE_TO_PACKAGE,
  STDLIB
}
