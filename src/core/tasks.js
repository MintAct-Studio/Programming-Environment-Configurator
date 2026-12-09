'use strict'
/**
 * 任务表：进程内所有"会跑一段时间"的操作都登记在这里。
 *
 * 组件安装、模型下载、依赖安装共用一张表，界面右侧的边栏直接读它，
 * 这样不管操作从哪个入口发起，用户都能在一个地方看到全部进度。
 */
const { EventEmitter } = require('node:events')

const emitter = new EventEmitter()
const tasks = new Map()

let seq = 0

function now() {
  return Date.now()
}

function snapshot() {
  return [...tasks.values()]
    .sort((a, b) => b.startedAt - a.startedAt)
    .map((t) => ({ ...t }))
}

function emit() {
  emitter.emit('change', snapshot())
}

/** 新建任务，返回 id */
function create({ kind = 'task', title = '', total = null } = {}) {
  seq += 1
  const id = `t${seq}-${Date.now().toString(36)}`
  tasks.set(id, {
    id,
    kind,
    title,
    message: '',
    percent: 0,
    status: 'running',
    startedAt: now(),
    endedAt: null,
    total
  })
  emit()
  return id
}

/** 更新任务（只覆盖传入的字段） */
function update(id, patch = {}) {
  const t = tasks.get(id)
  if (!t) return
  Object.assign(t, patch, { updatedAt: now() })
  // 百分比只增不减，避免多阶段任务来回跳
  if (typeof patch.percent === 'number') {
    t.percent = Math.max(0, Math.min(100, Math.round(patch.percent)))
  }
  emit()
}

/** 结束任务 */
function finish(id, status = 'done', message = '') {
  const t = tasks.get(id)
  if (!t) return
  t.status = status
  t.endedAt = now()
  if (message) t.message = message
  if (status === 'done') t.percent = 100
  emit()
}

function remove(id) {
  if (tasks.delete(id)) emit()
}

function clearFinished() {
  for (const [id, t] of tasks) {
    if (t.status !== 'running') tasks.delete(id)
  }
  emit()
}

/** 只保留最近 N 条，避免长跑后无限堆积 */
function prune(max = 50) {
  const done = [...tasks.values()]
    .filter((t) => t.status !== 'running')
    .sort((a, b) => (b.endedAt || 0) - (a.endedAt || 0))
  for (const t of done.slice(max)) tasks.delete(t.id)
}

function list() {
  return snapshot()
}

function onChange(fn) {
  emitter.on('change', fn)
  return () => emitter.off('change', fn)
}

module.exports = { create, update, finish, remove, clearFinished, list, onChange, prune }
