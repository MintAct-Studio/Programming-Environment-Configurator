'use strict'
/**
 * 内置命令行：在程序里跑 cmd 命令，输出实时回显。
 *
 * 行为跟普通终端一致（当前用户权限，不提升），只是把 stdout/stderr 收进
 * 环形缓冲并推给界面。同一时间只允许跑一条命令，避免输出串台。
 */
const { spawn } = require('node:child_process')
const { EventEmitter } = require('node:events')

const MAX_LINES = 2000
const emitter = new EventEmitter()
const lines = []

let child = null
let running = null

// 输出密集的命令（dir、pip -v）一次吐出上千行，逐行发 IPC 会把主进程刷爆，
// 攒 60ms 发一批。
const pending = []
let flushTimer = null

function scheduleFlush() {
  if (flushTimer) return
  flushTimer = setTimeout(() => {
    flushTimer = null
    if (!pending.length) return
    const batch = pending.splice(0, pending.length)
    emitter.emit('batch', batch)
  }, 60)
}


/**
 * 解码子进程输出。
 * 有的工具输出 UTF-8（python、git），有的输出 GBK（cmd 自带命令、部分国产软件），
 * 先按 UTF-8 试，出现替换字符再用 GBK 重解。
 */
function decodeChunk(buf) {
  const utf8 = buf.toString('utf8')
  if (!utf8.includes('\uFFFD')) return utf8
  try {
    return new TextDecoder('gbk').decode(buf)
  } catch {
    return utf8
  }
}
function push(type, text, extra = {}) {
  // 一条数据可能带多行，拆开存，滚动和着色都方便
  for (const part of String(text).replace(/\r\n/g, '\n').split('\n')) {
    if (!part && type !== 'cmd') continue
    const entry = { type, text: part, at: new Date().toISOString(), ...extra }
    lines.push(entry)
    if (lines.length > MAX_LINES) lines.splice(0, lines.length - MAX_LINES)
    pending.push(entry)
    scheduleFlush()
  }
}

/** 追加一条系统提示（不是命令输出） */
function note(text, level = 'info') {
  push('note', text, { level })
}

function isRunning() {
  return Boolean(child)
}

/**
 * 执行一条命令。
 * @param {{command: string, cwd?: string}} opts
 */
function run({ command, cwd }) {
  const cmd = String(command || '').trim()
  if (!cmd) throw new Error('命令为空')
  if (child) throw new Error('上一条命令还在运行')

  const workdir = cwd || process.cwd()
  push('cmd', cmd, { cwd: workdir })

  // /d 关闭 AutoRun，/s /c 保留引号语义，行为最接近用户手敲
  // 先把控制台代码页切到 UTF-8，否则 cmd 自带命令（ver/dir…）输出 GBK 会变乱码
  // 整条命令自己拼好再交给 cmd：让 Node 自动加引号会把内部引号转义成 \"，
  // cmd 不认这种转义，带路径的 python.exe 就会报"不是内部或外部命令"。
  const proc = spawn(process.env.ComSpec || 'cmd.exe', ['/d', '/s', '/c', `"${cmd}"`], {
    windowsVerbatimArguments: true,
    cwd: workdir,
    windowsHide: true,
    env: { ...process.env, PYTHONIOENCODING: 'utf-8', PYTHONUTF8: '1' }
  })
  child = proc
  running = { command: cmd, cwd: workdir, startedAt: Date.now() }

  proc.stdout.on('data', (d) => push('out', decodeChunk(d)))
  proc.stderr.on('data', (d) => push('err', decodeChunk(d)))

  proc.on('error', (err) => {
    push('err', err.message)
  })

  proc.on('close', (code) => {
    push('note', `退出码 ${code}　·　耗时 ${((Date.now() - running.startedAt) / 1000).toFixed(1)}s`, code === 0 ? 'ok' : 'error')
    child = null
    running = null
    emitter.emit('done', { code })
  })

  return { ok: true, command: cmd, cwd: workdir }
}

/** 终止当前命令（含子进程树） */
function kill() {
  if (!child) return { ok: false, error: '没有正在运行的命令' }
  try {
    // Windows 下 taskkill /T 才能连子进程一起收掉
    spawn('taskkill', ['/pid', String(child.pid), '/t', '/f'], { windowsHide: true })
  } catch {
    /* 忽略 */
  }
  return { ok: true }
}

function list(n = 800) {
  return lines.slice(-n)
}

function clear() {
  lines.length = 0
  emitter.emit('cleared')
  return { ok: true }
}

function onBatch(fn) {
  emitter.on('batch', fn)
  return () => emitter.off('batch', fn)
}

function onDone(fn) {
  emitter.on('done', fn)
  return () => emitter.off('done', fn)
}

module.exports = { run, kill, list, clear, note, isRunning, onBatch, onDone }
