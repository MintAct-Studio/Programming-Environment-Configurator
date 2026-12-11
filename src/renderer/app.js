'use strict'

/**
 * 独立窗口模式：同一个页面被拖出后，用 ?detached=<栏目> 打开，
 * 只显示对应栏目，其余全部隐藏。数据来自主窗口通过 sync:set 广播的快照。
 */
const DETACHED_PANEL = new URLSearchParams(location.search).get('detached') || ''
if (DETACHED_PANEL) {
  document.body.dataset.panel = DETACHED_PANEL
  document.documentElement.classList.add('is-detached')
}
const isDetached = () => Boolean(DETACHED_PANEL)

const state = {
  permission: null,
  hardware: null,
  scenarios: [],
  selected: new Set(),
  overrides: {},
  versionChoices: {},
  showLocations: false,
  plan: null,
  status: null
}

const $ = (sel) => document.querySelector(sel)

/** 带占位符的模板翻译：T('共 {n} 项', { n: 5 }) */
const T = (template, vars) => window.i18n.tf(template, vars)

/**
 * 界面语言：加载词典并翻译当前 DOM，绑定右上角的语言切换。
 * 默认英语；切换语言后写入设置并刷新窗口，保证所有已渲染内容重新按新语言生成。
 */
async function setupLocale() {
  const lang = await window.i18n.init().catch(() => 'en')
  const sel = $('#langSelect')
  if (!sel) return lang
  sel.value = lang
  sel.addEventListener('change', async (e) => {
    const next = e.target.value
    if (next === lang) return
    await window.autoed.setSettings({ locale: next }).catch(() => {})
    location.reload()
  })
  return lang
}

/* ---------- 小工具 ---------- */

function el(tag, className, text) {
  const node = document.createElement(tag)
  if (className) node.className = className
  if (text !== undefined) node.textContent = text
  return node
}

let toastTimer = null
function toast(message) {
  const box = $('#toast')
  box.textContent = message
  box.classList.add('is-visible')
  clearTimeout(toastTimer)
  toastTimer = setTimeout(() => box.classList.remove('is-visible'), 3600)
}

function formatSize(mb) {
  if (!mb) return '—'
  return mb >= 1024 ? `${(mb / 1024).toFixed(1)} GB` : `${Math.round(mb)} MB`
}

/* ---------- 权限徽章 ---------- */

function renderPermission(permission) {
  const badge = $('#permissionBadge')
  badge.className = `badge badge--${permission.tone}`
  badge.textContent = permission.title
  badge.title = permission.detail
}

/* ---------- 设备卡片 ---------- */

function hwCard(label, value, sub) {
  const card = el('div', 'hw-card')
  card.append(el('div', 'hw-card__label', label), el('div', 'hw-card__value', value))
  if (sub) card.append(el('div', 'hw-card__sub', sub))
  return card
}

function renderHardware(hw) {
  const grid = $('#hwGrid')
  grid.innerHTML = ''

  const cpu = hw.cpu || {}
  grid.append(
    hwCard(
      '处理器',
      cpu.name || '未知',
      cpu.cores ? T('{cores} 核 {threads} 线程 · {mhz} MHz', { cores: cpu.cores, threads: cpu.threads, mhz: cpu.maxMHz }) : ''
    )
  )

  const ram = hw.ram || {}
  grid.append(
    hwCard(
      '内存',
      ram.totalGB ? `${ram.totalGB} GB` : '未知',
      ram.stickCount
        ? ram.maxSpeedMHz
          ? T('{n} 条 · {mhz} MHz', { n: ram.stickCount, mhz: ram.maxSpeedMHz })
          : T('{n} 条', { n: ram.stickCount })
        : ''
    )
  )

  let gpuName = '未检测到独立显卡'
  let gpuSub = ''
  if (hw.nvidia) {
    gpuName = hw.nvidia.name
    if (hw.vramGB) {
      gpuSub = hw.nvidia.driverVersion
        ? T('显存约 {gb} GB · 驱动 {driver}', { gb: hw.vramGB, driver: hw.nvidia.driverVersion })
        : T('显存约 {gb} GB', { gb: hw.vramGB })
    } else {
      gpuSub = T('NVIDIA · 显存未知')
    }
  } else if (hw.gpus && hw.gpus.length) {
    gpuName = hw.gpus[0].name
    gpuSub = T('集显 / 未识别为 NVIDIA')
  }
  grid.append(hwCard('显卡', gpuName, gpuSub))

  const disk = (hw.disks && hw.disks[0]) || null
  // 显示「安装盘」的剩余空间；取不到安装盘再退回第一个盘。
  // 之前写死 D 盘，装到别的盘时这里会显示错。
  const rootLetter = (($('#installRoot') && $('#installRoot').value.trim().match(/^([A-Za-z]):/) || [])[1] || '').toUpperCase()
  const letterKey =
    rootLetter && hw.byLetter && hw.byLetter[`${rootLetter}:`]
      ? `${rootLetter}:`
      : hw.byLetter
        ? Object.keys(hw.byLetter)[0]
        : null
  const freeGB = letterKey ? hw.byLetter[letterKey].freeGB : null
  const freeDrive = letterKey ? letterKey.replace(':', '') : ''
  grid.append(
    hwCard(
      '存储',
      hw.hasSsd ? 'SSD / NVMe' : disk ? disk.media || '磁盘' : '未知',
      disk
        ? `${String(disk.model || '').trim()}${
            freeGB !== null ? ` · ${T('{drive} 盘剩余 {gb} GB', { drive: freeDrive, gb: freeGB })}` : ''
          }`
        : ''
    )
  )

  const os = hw.os || {}
  // os.arch 可能是 "64 位" 或 "x64"，取数字再用模板，避免出现 "64 位-bit"
  const archRaw = String(os.arch || '')
  const archDigits = (archRaw.match(/\d+/) || [])[0]
  let osSub = archRaw
  if (os.build) {
    osSub = archDigits ? T('构建 {build} · {arch} 位', { build: os.build, arch: archDigits }) : `${os.build} · ${archRaw}`.trim()
  }
  grid.append(hwCard('操作系统', os.caption || '未知', osSub))
}

function renderHwNotes(plan) {
  const list = $('#hwNotes')
  list.innerHTML = ''
  for (const note of plan.notes || []) {
    list.append(el('li', '', typeof note === 'string' ? T(note) : T(note.text, note.vars)))
  }
}

/* ---------- 场景 ---------- */

function renderScenarios(scenarios) {
  const grid = $('#scenarioGrid')
  grid.innerHTML = ''
  for (const scenario of scenarios) {
    const card = el('button', 'scenario')
    card.type = 'button'
    card.dataset.id = scenario.id
    card.append(
      el('div', 'scenario__icon', scenario.icon),
      el('div', 'scenario__name', scenario.name),
      el('div', 'scenario__desc', scenario.desc)
    )
    card.addEventListener('click', () => toggleScenario(scenario.id))
    grid.append(card)
  }
}

function toggleScenario(id) {
  // 独立窗口里改选：转发给主窗口，由它重建方案后再广播回来
  if (isDetached()) {
    window.autoed.syncAction({ type: 'toggle-scenario', id })
    return
  }

  if (state.selected.has(id)) state.selected.delete(id)
  else state.selected.add(id)

  document.querySelectorAll('.scenario').forEach((node) => {
    node.classList.toggle('is-active', state.selected.has(node.dataset.id))
  })

  refreshPlan()
}

/* ---------- 方案 ---------- */

const FIT_LABEL = { optimal: '最优', good: '可用', tight: '勉强' }

async function refreshPlan() {
  const body = $('#planBody')
  const summary = $('#planSummary')

  if (state.selected.size === 0) {
    body.innerHTML = ''
    body.append(el('p', 'empty', '选择上面至少一个方向，这里会给出针对这台机器的方案。'))
    summary.textContent = ''
    $('#usageBar').hidden = true
    $('#exportBtn').disabled = true
    $('#installBtn').disabled = true
    state.plan = null
    return
  }

  const plan = await window.autoed.buildPlan({
    scenarioIds: [...state.selected],
    installRoot: $('#installRoot').value.trim(),
    overrides: state.overrides,
    versions: state.versionChoices
  })
  state.plan = plan
  renderPlan(plan)
  pushSync()
}

function renderUsage(plan) {
  const bar = $('#usageBar')
  bar.innerHTML = ''
  if (!plan.usage || !plan.usage.length) {
    bar.hidden = true
    return
  }
  bar.hidden = false

  for (const entry of plan.usage) {
    const chip = el('div', 'usage-chip')
    if (entry.enough === false) chip.classList.add('is-tight')
    chip.append(el('strong', '', entry.drive))
    chip.append(el('span', '', T('预计 +{size}', { size: formatSize(entry.sizeMB) })))
    if (entry.freeGB !== null) chip.append(el('span', '', T('· 剩余 {gb} GB', { gb: entry.freeGB })))
    chip.title = entry.names.join('、')
    bar.append(chip)
  }
}

function renderPlan(plan) {
  const body = $('#planBody')
  body.innerHTML = ''
  renderUsage(plan)

  if (!plan.components.length) {
    body.append(el('p', 'empty', '这台机器的条件不满足所选方向的任何组件，请查看下方原因。'))
  } else {
    const table = el('table', 'plan-table')
    const head = el('thead')
    const headRow = el('tr')
    const titles = ['组件', '版本', '适配', '体积']
    if (state.showLocations) titles.splice(3, 0, '安装位置')
    for (const title of titles) headRow.append(el('th', '', title))
    head.append(headRow)
    table.append(head)

    const tbody = el('tbody')
    for (const comp of plan.components) {
      const row = el('tr')

      const nameCell = el('td')
      nameCell.append(el('div', 'comp-name', comp.name))
      nameCell.append(el('div', 'comp-why', comp.why))
      if (comp.note) nameCell.append(el('div', 'comp-note', T(comp.note, comp.noteVars)))

      const versionCell = el('td')
      if (Array.isArray(comp.versions) && comp.versions.length) {
        const wrap = el('div', 'ver-wrap')
        const select = el('select', 'ver-select')
        select.dataset.id = comp.id
        for (const v of comp.versions) {
          const opt = el('option', '', v.label || v.id)
          opt.value = v.id
          if (v.id === comp.versionId) opt.selected = true
          select.append(opt)
        }
        select.addEventListener('change', () => onVersionChange(comp, select.value))
        wrap.append(select)
        if (comp.versionNote) wrap.append(el('div', 'ver-note', T(comp.versionNote, comp.versionNoteVars)))
        versionCell.append(wrap)
      } else {
        versionCell.append(el('div', 'comp-version', comp.version))
      }
      if (comp.requiresAdmin) versionCell.append(el('div', 'tag tag--admin', '需要管理员'))
      if (comp.manualInstall) versionCell.append(el('div', 'tag tag--admin', '需手动下载'))

      const fitCell = el('td')
      fitCell.append(el('span', `tag tag--${comp.fit}`, FIT_LABEL[comp.fit] || comp.fit))

      const sizeCell = el('td', 'comp-version', formatSize(comp.sizeMB))

      row.append(nameCell, versionCell, fitCell)

      if (state.showLocations) {
        const locCell = el('td')
        if (comp.locationEditable) {
          const input = el('input', 'loc-input')
          input.type = 'text'
          input.value = comp.targetPath
          input.spellcheck = false
          input.dataset.id = comp.id
          input.addEventListener('change', () => onLocationChange(comp, input))
          locCell.append(input)
        } else {
          const fixed = el('div', 'loc-fixed')
          fixed.append(el('span', '', '🔒'))
          const box = el('div')
          box.append(el('div', 'loc-fixed__path', comp.targetPath))
          box.append(el('div', '', comp.locationNote || '该组件无法选择安装位置'))
          fixed.append(box)
          locCell.append(fixed)
        }
        row.append(locCell)
      }

      row.append(sizeCell)
      tbody.append(row)
    }
    table.append(tbody)
    body.append(table)
  }

  // 需要手动下载的组件：给出为什么不由程序下载，以及完整的下载与导入步骤
  for (const comp of plan.components.filter((c) => c.manualInstall)) {
    body.append(renderManualBox(comp))
  }

  if (plan.skipped.length) {
    const box = el('div', 'skipped')
    box.append(el('strong', '', `已跳过 ${plan.skipped.length} 项`))
    const ul = el('ul')
    for (const item of plan.skipped) ul.append(el('li', '', `${item.name}：${item.reason}`))
    box.append(ul)
    body.append(box)
  }

  $('#planSummary').textContent = plan.totals.count
    ? T('共 {n} 项 · 约 {size} · 预计 {min} 分钟', {
        n: plan.totals.count,
        size: formatSize(plan.totals.sizeMB),
        min: plan.totals.minutes
      })
    : ''

  $('#exportBtn').disabled = plan.components.length === 0
  $('#installBtn').disabled = plan.components.length === 0
}

/** 切换组件版本：更新计划、重算体积与时长，然后重绘 */
function onVersionChange(comp, versionId) {
  const plan = state.plan
  if (!plan) return
  const item = plan.components.find((c) => c.id === comp.id)
  if (!item) return

  const hit = (item.versions || []).find((v) => v.id === versionId)
  if (!hit) return

  item.versionId = hit.id
  item.version = hit.label || hit.id
  item.versionNote = hit.note || null
  item.versionNoteVars = hit.noteVars || null
  if (typeof hit.sizeMB === 'number') item.sizeMB = hit.sizeMB
  state.versionChoices[comp.id] = hit.id

  // 重算总计
  const totalMB = plan.components.reduce((s, c) => s + (c.sizeMB || 0), 0)
  plan.totals.sizeMB = totalMB
  plan.totals.minutes = totalMB > 0 ? Math.max(2, Math.round(totalMB / 300 + plan.components.length * 1.5)) : 0

  renderPlan(plan)
}

function renderManualBox(comp) {
  const box = el('div', 'manual-box')

  const head = el('div', 'manual-box__head')
  head.append(el('span', 'manual-box__badge', '需手动下载'))
  head.append(el('strong', '', comp.name))
  box.append(head)

  box.append(el('p', 'manual-box__why', comp.manual.why))

  const steps = el('ol', 'manual-box__steps')
  for (const step of comp.manual.steps) steps.append(el('li', '', step))
  box.append(steps)

  const actions = el('div', 'manual-box__actions')

  const openBtn = el('button', 'ghost ghost--sm', '打开下载页')
  openBtn.addEventListener('click', () => window.autoed.openManualUrl(comp.manual.downloadPage))
  actions.append(openBtn)

  const importBtn = el('button', 'ghost ghost--sm', '导入已下载的目录')
  importBtn.addEventListener('click', async () => {
    const result = await window.autoed.importManual({
      id: comp.id,
      installRoot: $('#installRoot').value.trim()
    })
    if (result.ok) {
      toast(`${comp.name} 已导入（${result.version}），code 命令可用`)
      await loadDiagnostics()
      if (!$('#diagnosticsPanel').hidden) {
        $('#diagnosticsPanel').scrollIntoView({ behavior: 'smooth', block: 'start' })
      }
    } else if (!result.canceled) {
      toast(result.error || '导入失败')
    }
  })
  actions.append(importBtn)

  box.append(actions)
  return box
}

async function onLocationChange(comp, input) {
  const value = input.value.trim()
  const check = await window.autoed.validatePath(value)

  input.classList.toggle('is-invalid', !check.ok)

  if (!check.ok) {
    toast(check.error)
    input.value = comp.targetPath
    return
  }
  if (check.warning) toast(check.warning)

  if (value === comp.targetPath) return
  state.overrides[comp.id] = value
  await refreshPlan()
}

/* ---------- 诊断 ---------- */

async function loadDiagnostics() {
  const root = $('#installRoot').value.trim()
  const status = await window.autoed.getStatus(root)
  state.status = status
  renderDiagnostics(status)
}

function renderDiagnostics(status) {
  const body = $('#diagBody')
  body.innerHTML = ''

  if (!status.components.length) {
    body.append(el('p', 'empty', `${status.installRoot || '该目录'} 下还没有 AutoED 安装的组件。`))
    $('#diagSummary').textContent = ''
    return
  }

  const pathInfo = status.pathInfo
  const summary = [
    T('共 {n} 项', { n: status.components.length }),
    T('占用 {size}', { size: formatSize(status.totalMB) })
  ]
  if (pathInfo) summary.push(`PATH ${pathInfo.length}/${pathInfo.hardLimit}`)

  const sumEl = $('#diagSummary')
  sumEl.textContent = summary.join(' · ')
  sumEl.className = 'hint'
  if (pathInfo && pathInfo.level === 'over') {
    sumEl.classList.add('path-over')
    sumEl.title = `用户 PATH 已超过 ${pathInfo.hardLimit} 字符，可能被 Windows 截断，建议清理失效目录`
  } else if (pathInfo && pathInfo.level === 'warn') {
    sumEl.classList.add('path-warn')
    sumEl.title = `用户 PATH 接近 ${pathInfo.softLimit} 字符上限，再加组件有被截断的风险`
  } else if (pathInfo) {
    sumEl.title = `用户 PATH 共 ${pathInfo.entries} 条，长度正常`
  }

  const grid = el('div', 'diag-grid')
  for (const item of status.components) {
    const row = el('div', 'diag-row')

    row.append(el('div', 'diag-row__name', item.id))

    const pathBox = el('div')
    pathBox.append(el('div', 'diag-row__path', item.path))
    if (!item.exists) pathBox.append(el('div', 'diag-row__meta diag-missing', '目录不存在（可能被手动删除或移动）'))
    row.append(pathBox)

    const meta = el('div', 'diag-row__meta')
    meta.textContent = item.version || '未知版本'
    if (item.binDir && item.binDir !== item.path) meta.append(el('div', '', item.binDir))

    // 多版本（Python）：逐版本列出，可一键切换默认
    if (item.variants && Object.keys(item.variants).length > 1) {
      const box = el('div', 'diag-variants')
      for (const [ver, v] of Object.entries(item.variants)) {
        const line = el('div', 'diag-variant')
        const active = String(item.binDir || '').toLowerCase() === String(v.binDir || '').toLowerCase()
        line.append(el('span', 'diag-variant__ver', `v${ver}`))
        line.append(el('span', 'diag-variant__path', v.path || ''))
        if (active) {
          line.append(el('span', 'diag-variant__tag', '默认'))
        } else {
          const btn = el('button', 'ghost ghost--sm', '设为默认')
          btn.addEventListener('click', () => setDefaultVariant(item, ver, btn))
          line.append(btn)
        }
        box.append(line)
      }
      meta.append(box)
    }
    row.append(meta)

    const actions = el('div', 'diag-row__actions')
    const moveBtn = el('button', 'ghost ghost--sm', '迁移')
    moveBtn.disabled = !item.exists
    moveBtn.addEventListener('click', () => migrate(item))

    const reinstallBtn = el('button', 'ghost ghost--sm', '重装')
    reinstallBtn.title = '按当前记录的版本重新下载并覆盖安装'
    reinstallBtn.addEventListener('click', () => reinstall(item))

    const removeBtn = el('button', 'ghost ghost--sm danger', '卸载')
    removeBtn.addEventListener('click', () => uninstall(item))

    actions.append(moveBtn, reinstallBtn, removeBtn)
    row.append(actions)

    grid.append(row)
  }
  body.append(grid)

  // 装的东西是不是真的会被用上——异步检查，不拖慢列表渲染
  checkCommandResolution()
}

/** 检查几个关键命令实际解析到哪个目录 */
async function checkCommandResolution() {
  const host = $('#diagBody')
  const old = host.querySelector('.diag-warn')
  if (old) old.remove()

  const root = $('#installRoot').value.trim()
  const res = await window.autoed.resolution(root).catch(() => null)
  if (!res || !res.ok) return

  const bad = res.rows.filter((r) => !r.ok)
  if (!bad.length) return

  const box = el('div', 'diag-warn')
  box.append(el('div', 'diag-warn__title', `有 ${bad.length} 个命令没指向 AutoED 装的版本`))
  box.append(el('div', 'hint', '这通常是 PATH 里有更早的同名程序（常见：微软商店的 python 占位程序）。'))

  for (const r of bad) {
    const line = el('div', 'diag-warn__row')
    line.append(el('code', 'diag-warn__cmd', r.command))
    line.append(el('span', 'diag-warn__actual', r.actual || '未找到'))
    const btn = el('button', 'ghost ghost--sm', '修正')
    btn.addEventListener('click', () => fixResolution(r, btn))
    line.append(btn)
    box.append(line)
  }
  host.prepend(box)
}

async function fixResolution(row, btn) {
  btn.disabled = true
  btn.textContent = '修正中…'
  try {
    const res = await window.autoed.fixResolution({
      installRoot: $('#installRoot').value.trim(),
      id: row.id
    })
    if (res.ok) {
      toast(`${row.command} 已指向 AutoED 的版本，新开的终端生效`)
      await loadDiagnostics()
    } else if (res.blockedByMachinePath) {
      toast('冲突来自系统级 PATH，修改需要管理员权限')
    } else {
      toast(res.error || '修正失败')
    }
  } catch (err) {
    toast('修正失败：' + (err.message || '未知错误'))
  } finally {
    btn.disabled = false
    btn.textContent = '修正'
  }
}

async function migrate(item) {
  const picked = await window.autoed.pickPath(`选择 ${item.id} 的新位置`)
  if (picked.canceled || !picked.path) return

  const check = await window.autoed.validatePath(picked.path)
  if (!check.ok) {
    toast(check.error)
    return
  }

  toast(`正在把 ${item.id} 从 ${item.path} 迁移到 ${picked.path}…`)
  const result = await window.autoed.migrate({
    installRoot: $('#installRoot').value.trim(),
    id: item.id,
    toPath: picked.path
  })

  if (result.ok) {
    toast(result.unchanged ? '位置没有变化' : `已迁移到 ${result.to}`)
    await loadDiagnostics()
    await refreshPlan()
  } else {
    toast(result.error)
  }
}

async function uninstall(item) {
  const result = await window.autoed.uninstall({
    installRoot: $('#installRoot').value.trim(),
    id: item.id
  })

  if (result.ok) {
    const size = result.sizeMB >= 1024 ? `${(result.sizeMB / 1024).toFixed(1)} GB` : `${result.sizeMB} MB`
    toast(`已卸载 ${item.id}，释放 ${size}`)
    await loadDiagnostics()
    if (state.selected.size) await refreshPlan()
  } else if (!result.canceled) {
    toast(result.error || '卸载失败')
  }
}

/** 把某个 Python 版本设为默认（PATH 顺序决定 python 指向谁） */
async function setDefaultVariant(item, version, btn) {
  const original = btn.textContent
  btn.disabled = true
  btn.textContent = '切换中…'
  try {
    const res = await window.autoed.prioritize({
      installRoot: $('#installRoot').value.trim(),
      id: item.id,
      version
    })
    if (res.ok) {
      toast(res.changed ? `已把 Python ${version} 设为默认（新开的终端生效）` : `Python ${version} 本来就是默认`)
      if (res.warning) toast(res.warning)
      await loadDiagnostics()
    } else {
      toast(res.error || '切换失败')
    }
  } catch (err) {
    toast('切换失败：' + (err.message || '未知错误'))
  } finally {
    btn.disabled = false
    btn.textContent = original
  }
}

/** 重装：按现有记录重新下载并覆盖安装 */
async function reinstall(item) {
  const root = $('#installRoot').value.trim()
  const ok = window.confirm(
    `重装 ${item.id}？\n\n会重新下载 ${item.version || '当前记录的版本'}，覆盖到\n${item.path}\n\n目录里的其他文件不会被删除。`
  )
  if (!ok) return

  toast(`正在重装 ${item.id}…`)
  const res = await window.autoed
    .reinstall({ installRoot: root, id: item.id })
    .catch((e) => ({ ok: false, error: e.message }))

  if (res.ok) {
    toast(`${item.id} 重装完成`)
    await loadDiagnostics()
    if (state.selected.size) await refreshPlan()
  } else {
    toast(res.error || '重装失败')
  }
}

/* ---------- 自动更新 ---------- */

let updateInfo = { status: 'idle' }

function renderUpdateButton(info) {
  updateInfo = info
  const btn = $('#updateBtn')
  if (!btn) return

  switch (info.status) {
    case 'available':
      btn.hidden = false
      btn.disabled = false
      btn.textContent = `更新 ${info.version}`
      btn.title = `发现新版本 ${info.version}，点击下载`
      break
    case 'downloading':
      btn.hidden = false
      btn.disabled = true
      btn.textContent = `下载中 ${info.percent || 0}%`
      break
    case 'ready':
      btn.hidden = false
      btn.disabled = false
      btn.textContent = '待重启更新'
      btn.title = '点击选择何时重启'
      break
    default:
      // checking / none / dev / unsupported / error / idle：不显示
      btn.hidden = true
      break
  }
}

async function onUpdateClick() {
  if (updateInfo.status === 'available') {
    const state = await window.autoed.downloadUpdate()
    renderUpdateButton(state)
    return
  }
  if (updateInfo.status === 'ready') {
    $('#updateDialogText').textContent = `新版本 ${updateInfo.version} 已下载完成，重启后生效。安装组件的过程不会被中断。`
    $('#updateDialog').hidden = false
  }
}

async function restartForUpdate() {
  $('#updateDialog').hidden = true
  const result = await window.autoed.installUpdate()
  if (!result.ok) toast(result.error || '重启失败')
}

window.autoed.onUpdateState(renderUpdateButton)

/* ---------- 安装 ---------- */

const progressRows = new Map()

function ensureRow(id, name) {
  if (progressRows.has(id)) return progressRows.get(id)

  const wrap = el('div', 'progress-item')
  const head = el('div', 'progress-item__head')
  const status = el('span', 'progress-item__status', '○')
  const nameEl = el('span', 'progress-item__name', name)
  head.append(status, nameEl)

  const msg = el('div', 'progress-item__msg', '等待中')
  const bar = el('div', 'progress-bar')
  const fill = el('div', 'progress-bar__fill')
  bar.append(fill)

  wrap.append(head, msg, bar)
  $('#progressList').append(wrap)

  const row = { wrap, status, nameEl, msg, bar, fill }
  progressRows.set(id, row)
  return row
}

function setRowState(row, value, text) {
  row.wrap.classList.remove('is-running', 'is-done', 'is-failed', 'is-skipped')
  row.wrap.classList.add(`is-${value}`)
  if (text) row.msg.textContent = text
}

function handleInstallEvent(event) {
  const summary = $('#progressSummary')

  switch (event.type) {
    case 'install-start':
      progressRows.clear()
      $('#progressList').innerHTML = ''
      summary.textContent = `共 ${event.total} 个组件`
      break

    case 'component-start': {
      const row = ensureRow(event.id, event.name)
      setRowState(row, 'running', '准备中…')
      summary.textContent = `正在安装 ${event.index + 1}/${event.total}`
      break
    }

    case 'component-progress': {
      const row = ensureRow(event.id, event.name)
      if (typeof event.percent === 'number') {
        row.fill.style.width = `${event.percent}%`
        row.msg.textContent = `${event.message} ${event.percent.toFixed(0)}%`
      } else {
        row.msg.textContent = event.message || ''
        if (event.phase === 'extract' || event.phase === 'path' || event.phase === 'verify') row.fill.style.width = '100%'
      }
      break
    }

    case 'component-done': {
      const row = ensureRow(event.id, event.name)
      row.fill.style.width = '100%'
      setRowState(row, 'done', `${event.version || '已安装'}　→　${event.path}`)
      row.status.textContent = '✓'
      break
    }

    case 'component-skipped': {
      const row = ensureRow(event.id, event.name)
      row.bar.hidden = true
      setRowState(row, 'skipped', event.reason)
      row.status.textContent = '–'
      break
    }

    case 'component-manual': {
      const row = ensureRow(event.id, event.name)
      row.bar.hidden = true
      setRowState(row, 'skipped', `${event.reason}（见上方下载说明）`)
      row.status.textContent = '⬇'
      break
    }

    case 'component-failed': {
      const row = ensureRow(event.id, event.name)
      setRowState(row, 'failed', event.reason)
      row.status.textContent = '✗'
      break
    }

    case 'rollback-start':
      summary.textContent = `安装失败，正在回滚 ${event.count} 项改动…`
      break

    case 'rollback-done':
      summary.textContent = '已回滚，系统保持原状'
      break

    case 'install-done':
      summary.textContent = '安装完成'
      break

    default:
      break
  }
}

window.autoed.onInstallProgress(handleInstallEvent)

async function startInstall(skipConfirm = false) {
  if (!state.plan || !state.plan.components.length) return

  const root = $('#installRoot').value.trim()
  const names = state.plan.components.map((c) => `${c.name} → ${c.targetPath}`).join('\n· ')
  const usage = (state.plan.usage || [])
    .map(
      (u) =>
        T('{drive}: 预计 +{size}', { drive: u.drive, size: formatSize(u.sizeMB) }) +
        (u.freeGB !== null ? T('（剩余 {gb} GB）', { gb: u.freeGB }) : '')
    )
    .join('\n')

  const confirmed = skipConfirm || window.confirm(
    `即将安装 ${state.plan.components.length} 个组件：\n\n· ${names}\n\n预计占用：\n${usage}\n\n安装会修改当前用户的 PATH 环境变量（不需要管理员权限）。继续？`
  )
  if (!confirmed) return

  $('#progressPanel').hidden = false
  $('#installBtn').disabled = true
  $('#exportBtn').disabled = true
  $('#progressPanel').scrollIntoView({ behavior: 'smooth', block: 'start' })

  const result = await window.autoed.startInstall({ plan: state.plan, installRoot: root })

  $('#installBtn').disabled = false
  $('#exportBtn').disabled = false

  if (result.ok) {
    toast('全部组件安装完成')
    await loadDiagnostics()
  } else if (result.error) {
    toast(`安装未开始：${result.error}`)
  } else {
    toast('安装失败并已回滚，详情见下方进度')
  }
}

/* ---------- 新手教程 / 注意事项 ---------- */

const NOTES = [
  {
    icon: '🛡',
    title: '系统权限：它会改什么、不会改什么',
    items: [
      '默认走<strong>便携模式</strong>，全程不弹 UAC，不需要管理员权限。',
      '只写<strong>当前用户的 PATH</strong>（注册表 HKCU\\Environment），不碰系统级 PATH。',
      '不写系统目录、不改系统设置、不安装 Windows 服务、不产生卸载注册项。',
      'C/C++ 使用 <strong>MinGW-w64（GCC）</strong>，不安装 MSVC —— 因此全程不需要任何提权操作。',
      'PATH 有<strong>长度保护</strong>：超过 1800 字符会提醒，超过 3000 字符直接拒绝写入，避免被 Windows 截断后连累其它软件。',
      '每个组件都能随时<strong>迁移 / 重装 / 卸载</strong>，卸载会同时清掉 PATH 条目。'
    ]
  },
  {
    icon: '🌐',
    title: '网络：连不上 GitHub 怎么办',
    items: [
      '内置<strong>镜像自动测速</strong>：直连、ghfast、geekertao、ghproxy 四路并发测速，选最快的下载，支持断点续传。',
      '如果所在网络需要代理：打开顶部<strong>「高级 → 网络」</strong>填上代理地址（如 http://127.0.0.1:7890），版本查询和文件下载都会走它。',
      'GitHub 接口不可用时，程序会自动回退到<strong>内置版本清单</strong>，仍然可以安装，不会白屏。',
      'VS Code 不由本程序下载：微软只提供单一 CDN，实测约 0.3 MB/s，改成「打开下载页 → 导入已下载的目录」。',
      '合规提醒：使用任何网络代理或加速工具，请遵守当地法律法规和所在网络的管理规定。'
    ]
  },
  {
    icon: '🧩',
    title: '版本可以自己选',
    items: [
      '<strong>Python</strong> 可选 3.13 / 3.12 / 3.11 / 3.10；<strong>Node.js</strong> 可选 LTS / 22 / 20 / 18。',
      '<strong>PyTorch</strong> 可选「自动匹配」或指定 CUDA 12.8 / 12.6 / 13.0；自动匹配会按显卡和驱动挑。',
      '在推荐方案里直接改下拉框，<strong>装的就是你选的那个版本</strong>，体积和时间也会跟着重算。',
      '数据方向默认 Python 3.12（预编译包最全），AI 方向默认 3.11（深度学习生态最成熟）。',
      '每个 Python 版本装在<strong>独立目录</strong>（python\\3.12、python\\3.11、…），互不覆盖，卸载一个也不会带走别的。',
      '新装的版本会自动成为默认（PATH 里排最前）。想换回来：诊断窗口的 Python 行里，点对应版本的「<strong>设为默认</strong>」。'
    ]
  },
  {
    icon: '📦',
    title: '装完之后还能做什么',
    items: [
      '<strong>诊断窗口</strong>：每行显示路径、版本、体积，可一键迁移、重装、卸载。',
      '<strong>软件库</strong>：Notepad++、Neovim、ripgrep、GitHub CLI、DBeaver 可直接安装（带版本选择）；PyCharm、IDEA、Postman、Docker 等给出官方地址。',
      '<strong>环境锁</strong>：把当前环境导出成一个文件，别人拿到就能装成一模一样；也能读入别人的锁，勾选要补的组件一键重建。',
      '<strong>日志</strong>：出问题先「导出日志」，「解析日志文件」能认出网络、证书、限流、磁盘、权限等常见报错并给处理办法。'
    ]
  },
  {
    icon: '🔲',
    title: '界面：栏目可以拖出来',
    items: [
      '每个栏目右上角有个 <strong>⤢</strong>：点一下，或者按住标题栏<strong>拖到窗口外</strong>，就会变成独立窗口。',
      '适合双屏：把「推荐方案」拖到副屏，主屏继续看设备信息。',
      '<strong>诊断</strong>本身就是一个独立窗口，不占主界面。',
      '独立窗口里的选择会和主窗口同步；关掉它不影响任何正在进行的安装。'
    ]
  },
  {
    icon: '🧭',
    title: '可能遇到的现象与处理办法',
    items: [
      '首次打开时几秒没有反应：硬件检测要启动 PowerShell 并查询 CIM，期间界面显示骨架屏，属正常现象。',
      '装完 VS Code 后 <strong>code 命令不生效</strong>：PATH 只在新建进程时读取，重开一个终端即可。',
      '<strong>cmake --version</strong> 与安装记录不一致：w64devkit 自带一份 CMake 且排在 PATH 前面，两者都能正常构建。',
      '杀毒软件拦截：正式发布的安装包已做<strong>代码签名</strong>；若仍被拦，请把 AutoED 加入白名单后运行。',
      '安装中途失败：会自动<strong>回滚</strong>本次对 PATH 和目录的改动，不会留下半套环境。',
      '显存读不到时按保守策略处理：可能把可用的 NVIDIA 显卡判成 CPU 模式，方案里能看到对应说明。'
    ]
  },
  {
    icon: '💡',
    title: '几条使用建议',
    items: [
      '安装位置优先选<strong>非系统盘</strong>（AutoED 会自动挑剩余空间最大的盘），单个深度学习环境就可能占几 GB。',
      '同一个方向装一次就够，已安装的组件重复执行会被跳过或覆盖。',
      '搬动组件请用诊断里的「<strong>迁移</strong>」按钮，不要自己剪切文件夹 —— 否则 PATH 会指向不存在的路径。',
      '诊断窗口顶部会显示 <strong>PATH 用量</strong>（如 357/3000）。变黄说明快满，该清理失效目录了。'
    ]
  }
]

let tutorialFirstRun = false

function renderTutorial() {
  const body = $('#tutorialBody')
  if (body.childElementCount) return

  for (const section of NOTES) {
    const box = el('div', 'note-section')
    const title = el('div', 'note-section__title')
    title.append(el('span', 'note-section__icon', section.icon))
    title.append(el('span', '', section.title))
    box.append(title)

    const ul = el('ul')
    for (const item of section.items) {
      const li = el('li')
      // 内容由本文件维护，允许用 <strong> 强调关键词。
      // 整条作为 key 翻译（含标签），否则 DOM 层会把它拆成多个文本节点各翻各的。
      li.innerHTML = window.i18n.t(item)
      ul.append(li)
    }
    box.append(ul)
    body.append(box)
  }
}

function openTutorial(firstRun) {
  tutorialFirstRun = Boolean(firstRun)
  renderTutorial()
  $('#tutorialOk').textContent = firstRun ? '我已了解，开始使用' : '知道了'
  $('#tutorial').hidden = false
}

async function closeTutorial() {
  $('#tutorial').hidden = true
  await window.autoed.setSettings({ notesSeen: true })

  const btn = $('#notesBtn')
  const wasHidden = btn.hidden
  btn.hidden = false

  // 第一次收起时，让新出现的入口闪红三次，把注意力引过去
  if (tutorialFirstRun && wasHidden) {
    btn.classList.add('flash-red')
    btn.addEventListener('animationend', () => btn.classList.remove('flash-red'), { once: true })
    toast('以后随时可以点左上角「注意事项」重新查看')
  }
  tutorialFirstRun = false
}

/* ---------- 启动 ---------- */

/* ---------- 独立窗口 ---------- */

const PANEL_LABEL = {
  hw: '设备信息',
  scenarios: '你要做什么',
  plan: '推荐方案',
  support: '助力发电',
  diag: '诊断'
}

async function initDetached(params) {
  await setupLocale()
  const panel = DETACHED_PANEL
  const stage = (s) => {
    window.__stage = s
  }
  document.title = `AutoED · ${PANEL_LABEL[panel] || panel}`

  try {
    stage('settings')
    const settings = await window.autoed.getSettings()
    state.defaultInstallRoot = settings.defaultInstallRoot || ''
    $('#installRoot').value = settings.lastInstallRoot || settings.defaultInstallRoot || ''
    stage('settings-done')

    // 只有「设备信息」「你要做什么」需要硬件探测；诊断/方案/助力发电不需要，
    // 否则独立窗口会白等好几秒
    if (panel === 'hw' || panel === 'scenarios') {
      const data = await window.autoed.probe()
      state.permission = data.permission
      state.hardware = data.hardware
      state.scenarios = data.scenarios
    }

    if (panel === 'hw') {
      renderPermission(state.permission)
      renderHardware(state.hardware)
      const blank = await window.autoed.buildPlan({
        scenarioIds: [],
        installRoot: $('#installRoot').value.trim()
      })
      renderHwNotes(blank)
    }

    if (panel === 'scenarios') {
      renderScenarios(state.scenarios)
      const sync = await window.autoed.syncGet()
      applySelection(sync.selection || [])
      window.autoed.onSyncChanged((s) => applySelection(s.selection || []))
    }

    if (panel === 'plan') {
      const sync = await window.autoed.syncGet()
      applySelection(sync.selection || [])
      if (sync.plan) {
        state.plan = sync.plan
        renderPlan(sync.plan)
      } else {
        $('#planBody').innerHTML = '<p class="empty">主窗口还没有生成方案。先在那里选一个方向。</p>'
      }
      window.autoed.onSyncChanged((s) => {
        applySelection(s.selection || [])
        if (s.plan) {
          state.plan = s.plan
          renderPlan(s.plan)
        }
      })
    }

    if (panel === 'diag') {
      stage('diag')
      const root = $('#installRoot') ? $('#installRoot').value.trim() : ''
      if (!root) throw new Error('安装目录为空，无法读取诊断信息')
      await loadDiagnostics()
      stage('diag-done')
      window.autoed.onSyncChanged(() => loadDiagnostics())
      window.autoed.onInstallProgress((ev) => {
        if (ev.type === 'component-done' || ev.type === 'component-failed') loadDiagnostics()
      })
    }

    window.autoed.notifyReady()
  } catch (err) {
    const msg = err && err.message ? err.message : String(err)
    console.error('[detached]', err)
    // 独立窗口里 toast 是隐藏的，错误必须写进面板，否则用户只看到一片空白
    const host = $('#diagBody') || $('#planBody') || $('main')
    if (host) host.innerHTML = `<p class="empty">加载失败：${msg}</p>`
  }
}

function applySelection(ids) {
  state.selected = new Set(ids)
  document.querySelectorAll('.scenario').forEach((node) => {
    node.classList.toggle('is-active', state.selected.has(node.dataset.id))
  })
}

/* ---------- 拖出成独立窗口 ---------- */

const DETACHABLE = [
  { panel: 'hw', section: '#panel-hw' },
  { panel: 'scenarios', section: '#panel-scenarios' },
  { panel: 'plan', section: '#panel-plan' },
  { panel: 'support', section: '#panel-support' }
]

function setupDetach() {
  if (isDetached()) return

  for (const d of DETACHABLE) {
    const section = $(d.section)
    if (!section) continue

    const headBox = section.querySelector('.panel__head')
    const handle = headBox || section
    handle.classList.add('drag-handle')

    const btn = el('button', 'ghost ghost--sm detach-btn', '⤢')
    btn.title = '点击或按住拖出，成为独立窗口'
    btn.setAttribute('aria-label', `把${PANEL_LABEL[d.panel]}拖出成独立窗口`)
    btn.addEventListener('click', (e) => {
      e.stopPropagation()
      window.autoed.detachPanel({ panel: d.panel }).catch(() => {})
    })

    if (headBox) {
      // 统一收进右侧工具区，避免把「重新检测」之类的按钮挤到标题旁边
      let tools = headBox.querySelector('.panel__tools')
      if (!tools) {
        tools = el('div', 'panel__tools')
        ;[...headBox.children].forEach((child) => {
          if (child.tagName !== 'H2') tools.append(child)
        })
        headBox.append(tools)
      }
      tools.append(btn)
    } else {
      // 助力发电这种没有标题栏的，按钮浮在右上角
      section.classList.add('panel--floating-btn')
      section.append(btn)
    }

    // 拖拽：pointer capture 保证在窗口外松手也能收到 pointerup
    let start = null
    handle.addEventListener('pointerdown', (e) => {
      if (e.button !== 0) return
      if (e.target.closest('button, input, select, a, textarea')) return
      start = { x: e.screenX, y: e.screenY }
      try {
        handle.setPointerCapture(e.pointerId)
      } catch {}
      section.classList.add('is-dragging')
    })
    handle.addEventListener('pointerup', (e) => {
      if (!start) return
      const dx = e.screenX - start.x
      const dy = e.screenY - start.y
      start = null
      section.classList.remove('is-dragging')
      if (Math.abs(dx) < 40 && Math.abs(dy) < 40) return
      window.autoed
        .detachPanel({ panel: d.panel, x: e.screenX, y: e.screenY })
        .then((res) => {
          if (res && res.ok) toast(`已在独立窗口中打开「${PANEL_LABEL[d.panel]}」`)
        })
        .catch(() => {})
    })
    handle.addEventListener('pointercancel', () => {
      start = null
      section.classList.remove('is-dragging')
    })
  }
}

/** 把主窗口的状态推给已打开的独立窗口 */
function pushSync(patch = {}) {
  if (isDetached()) return
  window.autoed.syncSet({
    selection: [...state.selected],
    installRoot: $('#installRoot') ? $('#installRoot').value.trim() : '',
    plan: state.plan,
    ...patch
  })
}

async function init() {
  const params = new URLSearchParams(location.search)
  if (isDetached()) return initDetached(params)

  await setupLocale()

  try {
    const data = await window.autoed.probe()

    state.permission = data.permission
    state.hardware = data.hardware
    state.scenarios = data.scenarios

    renderPermission(data.permission)
    renderHardware(data.hardware)
    renderScenarios(data.scenarios)

    // 面板拖出与跨窗口同步（独立窗口里不启用）
    setupDetach()
    window.autoed.onSyncAction((action) => {
      if (!action) return
      if (action.type === 'toggle-scenario') toggleScenario(action.id)
    })
    $('#installRoot').addEventListener('change', () => pushSync())

    const blank = await window.autoed.buildPlan({ scenarioIds: [], installRoot: $('#installRoot').value.trim() })
    renderHwNotes(blank)

    if (params.get('locations') === '1') {
      state.showLocations = true
      $('#customizeBtn').textContent = '隐藏位置'
    }
    const demo = params.get('demo')
    if (demo) {
      for (const id of demo.split(',').map((s) => s.trim()).filter(Boolean)) {
        if (state.scenarios.some((s) => s.id === id)) state.selected.add(id)
      }
      document.querySelectorAll('.scenario').forEach((node) => {
        node.classList.toggle('is-active', state.selected.has(node.dataset.id))
      })
      await refreshPlan()
    }

    if (params.get('diag') === '1') {
      $('#diagnosticsPanel').hidden = false
      await loadDiagnostics()
    }

    if (params.get('toastdemo') === '1') {
      setTimeout(() => {
        showMissingCard({
          title: '检测到 2 个依赖未安装',
          body: 'pygame、pillow　·　点击查看并安装',
          folder: 'D:\AutoED\film\_deptest',
          packages: ['pygame', 'pillow'],
          pythonExe: '',
          installRoot: ''
        })
      }, 1200)
    }

    // 主进程可能在界面就绪前就已经报过缺失，这里轮询补拉一次
    ;(async () => {
      for (let i = 0; i < 6; i += 1) {
        const last = await window.autoed.depsLastMissing().catch(() => null)
        if (last && last.count && Date.now() - (last.at || 0) < 180000) {
          showMissingCard(last)
          break
        }
        await new Promise((r) => setTimeout(r, 1500))
      }
    })()

    // 启动时主动拉一次任务表：主进程可能在界面就绪前就已经建过任务了
    refreshTasks()
      .then(() => {
        if (railTasks.some((t) => t.status === 'running')) $('#taskRail').hidden = false
      })
      .catch(() => {})

    if (params.get('software') === '1') openSoftware()
    if (params.get('models') === '1') openModels()
    if (params.get('console') === '1') {
      openConsole().then(async () => {
        const cmd = params.get('concmd')
        if (cmd) {
          await window.autoed.consoleRun({ command: cmd, cwd: document.querySelector('#installRoot').value.trim() })
        }
      })
    }
    if (params.get('deps') === '1') {
      openDeps()
      const df = params.get('depsfolder')
      if (df) {
        const tryScan = async () => {
          await loadPythons()
          document.querySelector('#depsFolder').value = df
          await scanDeps()
        }
        tryScan()
      }
    }
    if (params.get('advanced') === '1') openAdvanced()

    const lockPath = params.get('lock')
    if (lockPath) {
      openAdvanced()
      window.autoed
        .readLock(lockPath)
        .then((res) => {
          if (res && res.ok) renderLockResult(res)
          else if (res && res.error) toast('读取环境锁失败：' + res.error)
        })
        .catch(() => {})
    }

    // 开发用：?installone=ninja —— 只装一个小组件，用来截取真实的安装进度画面
    const installOne = params.get('installone')
    if (installOne) {
      const status = await window.autoed.getStatus($('#installRoot').value.trim())
      const rec = (status.components || []).find((c) => c.id === installOne)
      if (rec) {
        const built = await window.autoed.planFromLock({
          lock: {
            installRoot: $('#installRoot').value.trim(),
            components: [{ id: installOne, name: rec.id, version: rec.version, relativePath: null }]
          },
          ids: [installOne],
          installRoot: $('#installRoot').value.trim()
        })
        if (built && built.ok) {
          state.plan = built.plan
          // 故意不 await：让界面先就绪，截图才能拍到"安装进行中"
          startInstall(true).catch(() => {})
        }
      }
    }

    // 新手教程：首次启动弹出一次，之后收进"注意事项"按钮
    const settings = await window.autoed.getSettings()
    // 安装目录：有历史记录就用历史，否则用探测出来的默认值（不写死 D:）
    state.defaultInstallRoot = settings.defaultInstallRoot || ''
    state.installRoot = settings.lastInstallRoot || settings.defaultInstallRoot || ''
    if (!$('#installRoot').value.trim()) $('#installRoot').value = state.installRoot
    // 硬件卡片里的「剩余空间」要按安装盘算，但渲染时设置还没读出来，这里补一次
    if (state.hardware) renderHardware(state.hardware)
    const force = params.get('tutorial')
    if (force === '1') {
      openTutorial(true)
    } else if (force === '0') {
      $('#notesBtn').hidden = false
    } else if (!settings.notesSeen) {
      openTutorial(true)
    } else {
      $('#notesBtn').hidden = false
    }

    // 更新状态：静默获取，有新版才亮出按钮
    window.autoed
      .updateState()
      .then(renderUpdateButton)
      .catch(() => {})

    if (params.get('install') === '1') {
      await startInstall(true)
      window.autoed.notifyReady()
      return
    }

    window.autoed.notifyReady()
  } catch (err) {
    $('#permissionBadge').className = 'badge badge--warn'
    $('#permissionBadge').textContent = '检测失败'
    toast(`检测失败：${err.message}`)
  }
}

$('#exportBtn').addEventListener('click', async () => {
  if (!state.plan) return
  const result = await window.autoed.exportPlan(state.plan)
  if (result.saved) toast(`方案已导出：${result.filePath}`)
})

$('#installBtn').addEventListener('click', () => startInstall(false))

$('#redetect').addEventListener('click', init)

$('#installRoot').addEventListener('change', () => {
  state.overrides = {}
  if (state.selected.size) refreshPlan()
  if (!$('#diagnosticsPanel').hidden) loadDiagnostics()
})

$('#customizeBtn').addEventListener('click', () => {
  state.showLocations = !state.showLocations
  $('#customizeBtn').textContent = state.showLocations ? '隐藏位置' : '自定义位置'
  if (state.plan) renderPlan(state.plan)
})

// 诊断改为独立窗口：状态、迁移、卸载、重装都在那个窗口里操作
$('#diagBtn').addEventListener('click', async () => {
  const res = await window.autoed.detachPanel({ panel: 'diag' }).catch(() => null)
  if (!res || !res.ok) {
    // 极端情况下退回到主窗口内联显示
    const panel = $('#diagnosticsPanel')
    panel.hidden = false
    await loadDiagnostics()
    panel.scrollIntoView({ behavior: 'smooth', block: 'start' })
  }
})

$('#diagRefresh').addEventListener('click', loadDiagnostics)

$('#notesBtn').addEventListener('click', () => openTutorial(false))
$('#tutorialOk').addEventListener('click', closeTutorial)

$('#updateBtn').addEventListener('click', onUpdateClick)
$('#updateLater').addEventListener('click', () => {
  $('#updateDialog').hidden = true
  toast('已推迟更新，重启程序后仍可选择立即生效')
})
$('#updateNow').addEventListener('click', restartForUpdate)

// 助力发电：交给系统浏览器打开（主进程有域名白名单）
const supportBtn = $('#supportBtn')
if (supportBtn) {
  supportBtn.addEventListener('click', async () => {
    supportBtn.disabled = true
    try {
      const res = await window.autoed.openExternal('https://afdian.com/a/MinthavePower')
      if (res && res.ok === false) {
        toast(`链接没能打开：${res.error || '未知原因'}。可手动访问 afdian.com/a/MinthavePower`)
      }
    } catch {
      toast('链接没能打开，可手动访问 afdian.com/a/MinthavePower')
    } finally {
      setTimeout(() => { supportBtn.disabled = false }, 800)
    }
  })
}

/* ---------------- 软件库 ---------------- */

// 只放官方地址。体积与安装方式按官方当前分发形式标注，改版后可能需要更新。
const SOFTWARE = [
  {
    name: 'PyCharm Community',
    vendor: 'JetBrains',
    tag: 'Python IDE',
    size: '约 900 MB',
    admin: '需管理员',
    portable: '无便携版',
    why: 'Python 专用 IDE：调试器、重构、虚拟环境管理都比编辑器顺手。社区版免费。',
    tip: '官方只提供 .exe 安装器。想避开 UAC：先装 JetBrains Toolbox，再从 Toolbox 里装 PyCharm，它会落在用户目录下。',
    url: 'https://www.jetbrains.com/pycharm/download/'
  },
  {
    name: 'IntelliJ IDEA Community',
    vendor: 'JetBrains',
    tag: 'Java / Kotlin IDE',
    size: '约 1.2 GB',
    admin: '需管理员',
    portable: '无便携版',
    why: 'Java、Kotlin、Spring 生态最完整的 IDE。社区版免费，和 PyCharm 操作习惯一致。',
    tip: '同一个 Toolbox 可以同时管理 PyCharm 和 IDEA，升级也由它负责。',
    url: 'https://www.jetbrains.com/idea/download/'
  },
  {
    name: 'JetBrains Toolbox',
    vendor: 'JetBrains',
    tag: 'IDE 管理器',
    size: '约 30 MB',
    admin: '免管理员',
    portable: '用户目录',
    why: '用它装 JetBrains 系列 IDE，全部落在 %LOCALAPPDATA%，不写系统目录、不弹 UAC。',
    tip: '这是让 PyCharm 免管理员安装的最省事路径。',
    url: 'https://www.jetbrains.com/toolbox-app/'
  },
  {
    name: 'Postman',
    vendor: 'Postman',
    tag: '接口调试',
    size: '约 300 MB',
    admin: '免管理员',
    portable: '用户目录',
    why: '调后端接口、存请求集合、生成代码片段。写 Web 后端时几乎必用。',
    url: 'https://www.postman.com/downloads/'
  },
  {
    name: 'Docker Desktop',
    vendor: 'Docker',
    tag: '容器',
    size: '约 600 MB',
    admin: '需管理员',
    portable: '无便携版',
    why: '跑数据库、消息队列、部署测试环境最省事。',
    tip: '需要管理员权限，且要先启用 WSL2。它和 AutoED 的「零管理员」理念冲突，按需再装。',
    url: 'https://www.docker.com/products/docker-desktop/'
  },
  {
    name: 'Windows Terminal',
    vendor: 'Microsoft',
    tag: '终端',
    size: '约 20 MB',
    admin: '免管理员',
    portable: '商店安装',
    why: '比系统自带控制台好用得多：多标签、分屏、字体和配色都能调。',
    url: 'https://apps.microsoft.com/detail/9n0dx20hk701'
  }
]

function renderLinkCard(s) {
  const card = el('div', 'soft-item')

  const head = el('div', 'soft-item__head')
  head.append(el('div', 'soft-item__name', s.name))
  head.append(el('div', 'soft-item__tag', s.tag))
  card.append(head)

  const meta = el('div', 'soft-item__meta')
  meta.append(el('span', 'chip', s.size))
  meta.append(el('span', `chip ${s.admin === '免管理员' ? 'chip--ok' : 'chip--warn'}`, s.admin))
  meta.append(el('span', 'chip', s.portable))
  card.append(meta)

  card.append(el('div', 'soft-item__why', s.why))
  if (s.tip) card.append(el('div', 'soft-item__tip', s.tip))

  const actions = el('div', 'soft-item__actions')
  const btn = el('button', 'ghost ghost--sm', '打开下载页')
  btn.addEventListener('click', async () => {
    btn.disabled = true
    try {
      const res = await window.autoed.openManualUrl(s.url)
      if (res && res.ok === false) toast(`打不开：${res.error || '未知原因'}`)
    } catch {
      toast('打不开下载页，可手动访问 ' + s.url)
    } finally {
      setTimeout(() => { btn.disabled = false }, 800)
    }
  })
  actions.append(btn)
  card.append(actions)

  return card
}

/** 可直装软件的卡片：版本下拉 + 安装 + 进度 */
function renderInstallCard(app) {
  const card = el('div', 'soft-item soft-item--install')
  card.dataset.appId = app.id

  const head = el('div', 'soft-item__head')
  head.append(el('div', 'soft-item__name', app.name))
  head.append(el('div', 'soft-item__tag', app.sizeHint || ''))
  card.append(head)

  const meta = el('div', 'soft-item__meta')
  meta.append(el('span', 'chip chip--ok', '免管理员'))
  meta.append(el('span', 'chip', '解压即用'))
  meta.append(el('span', 'chip', '可直装'))
  card.append(meta)

  card.append(el('div', 'soft-item__why', app.desc))

  const row = el('div', 'soft-install-row')
  const select = el('select', 'ver-select')
  select.disabled = true
  const placeholder = el('option', '', '读取版本…')
  placeholder.value = ''
  select.append(placeholder)
  row.append(select)

  const btn = el('button', 'primary ghost--sm', '安装')
  btn.disabled = true
  row.append(btn)
  card.append(row)

  const status = el('div', 'soft-status')
  card.append(status)

  // 异步拉版本列表
  window.autoed
    .appVersions(app.id)
    .then((res) => {
      if (!res.ok) {
        status.textContent = `读不到版本列表：${res.error}`
        status.classList.add('soft-status--err')
        return
      }
      select.innerHTML = ''
      for (const v of res.versions) {
        const label = /^v/i.test(v.version) ? v.version : `v${v.version}`
        const opt = el('option', '', label)
        opt.value = v.version
        select.append(opt)
      }
      select.disabled = false
      btn.disabled = false
    })
    .catch(() => {
      status.textContent = '读不到版本列表（网络或 GitHub 限流）'
      status.classList.add('soft-status--err')
    })

  btn.addEventListener('click', async () => {
    const version = select.value
    if (!version) return
    btn.disabled = true
    select.disabled = true
    status.className = 'soft-status'
    status.textContent = '准备中…'
    try {
      const root = $('#installRoot').value.trim() || state.defaultInstallRoot || ''
      const res = await window.autoed.installApp({ appId: app.id, version, installRoot: root })
      if (res.ok) {
        status.className = 'soft-status soft-status--ok'
        status.textContent = `已装到 ${res.path}`
      } else {
        status.className = 'soft-status soft-status--err'
        status.textContent = res.error || '安装失败'
      }
    } catch (err) {
      status.className = 'soft-status soft-status--err'
      status.textContent = '安装失败：' + (err.message || '未知错误')
    } finally {
      btn.disabled = false
      select.disabled = false
    }
  })

  return card
}

function renderSoftware() {
  const body = $('#softBody')
  if (body.dataset.rendered) return

  // 1) 可直接安装
  const secA = el('div', 'soft-section')
  const headA = el('div', 'soft-section__head')
  headA.append(el('div', 'soft-section__title', '可直接安装'))
  headA.append(el('span', 'hint', '自动下载官方压缩包、校验并解压到你设定的目录'))
  secA.append(headA)
  const gridA = el('div', 'soft-grid')
  const loading = el('div', 'soft-item')
  loading.append(el('div', 'soft-item__why', '正在读取软件目录…'))
  gridA.append(loading)
  secA.append(gridA)
  body.append(secA)

  window.autoed
    .appCatalog()
    .then((apps) => {
      gridA.innerHTML = ''
      for (const app of apps) gridA.append(renderInstallCard(app))
    })
    .catch(() => {
      gridA.innerHTML = ''
      gridA.append(el('div', 'soft-item__why', '读取软件目录失败，请检查网络'))
    })

  // 2) 只能跳转下载页
  const secB = el('div', 'soft-section')
  const headB = el('div', 'soft-section__head')
  headB.append(el('div', 'soft-section__title', '其他软件（跳转官方下载页）'))
  headB.append(el('span', 'hint', '体积大或没有官方压缩包，用浏览器下载更快'))
  secB.append(headB)
  const gridB = el('div', 'soft-grid')
  for (const s of SOFTWARE) gridB.append(renderLinkCard(s))
  secB.append(gridB)
  body.append(secB)

  body.dataset.rendered = '1'
}

function openSoftware() {
  renderSoftware()
  $('#software').hidden = false
}

function closeSoftware() {
  $('#software').hidden = true
}

$('#softBtn').addEventListener('click', openSoftware)
$('#softClose').addEventListener('click', closeSoftware)
$('#software').addEventListener('click', (e) => {
  if (e.target.id === 'software') closeSoftware()
})
document.addEventListener('keydown', (e) => {
  if (e.key === 'Escape' && !$('#software').hidden) closeSoftware()
})

// ---------------- 模型库 ----------------

let modelState = { categories: [], models: [], modelsRoot: null }
let modelCategory = 'all'

function pickLang(obj) {
  if (!obj) return ''
  if (typeof obj === 'string') return obj
  const lang = window.i18n && window.i18n.lang
  return obj[lang] || obj.en || obj.zh || ''
}

function modelCard(m) {
  const card = el('div', 'model-card')
  if (m.installed) card.classList.add('is-ready')

  const top = el('div', 'model-card__top')
  top.append(el('div', 'model-card__name', m.name))
  top.append(el('div', 'model-card__vendor', m.vendor))
  card.append(top)

  card.append(el('div', 'model-card__desc', pickLang(m.desc)))

  const meta = el('div', 'model-card__meta')
  if (m.params && m.params !== '—') meta.append(el('span', 'model-tag', m.params))
  meta.append(el('span', 'model-tag', `${m.sizeMB >= 1024 ? (m.sizeMB / 1024).toFixed(1) + ' GB' : m.sizeMB + ' MB'}`))
  meta.append(el('span', 'model-tag', m.license))
  if (m.channel === 'github') meta.append(el('span', 'model-tag model-tag--ok', T('可直接下载')))
  else meta.append(el('span', 'model-tag model-tag--warn', T('需手动下载')))
  if (m.installed) meta.append(el('span', 'model-tag model-tag--ready', T('已就绪')))
  card.append(meta)

  const progress = el('div', 'model-card__progress', '')
  const actions = el('div', 'model-card__actions')

  if (!m.installed && m.channel === 'github') {
    const btn = el('button', 'primary', T('下载'))
    btn.addEventListener('click', async () => {
      btn.disabled = true
      const res = await window.autoed
        .modelsInstall({ id: m.id, installRoot: $('#installRoot').value.trim() })
        .catch((e) => ({ ok: false, error: e.message }))
      btn.disabled = false
      if (res.ok) {
        progress.textContent = ''
        await loadModels()
      } else {
        progress.textContent = res.error || T('下载失败')
      }
    })
    actions.append(btn)
  }

  if (!m.installed && m.channel === 'page') {
    const open = el('button', 'ghost', T('打开下载页'))
    open.addEventListener('click', () => window.autoed.modelsOpenPage(m.id))
    actions.append(open)

    const imp = el('button', 'ghost', T('登记已下载'))
    imp.addEventListener('click', async () => {
      const res = await window.autoed
        .modelsImport({ id: m.id, installRoot: $('#installRoot').value.trim() })
        .catch((e) => ({ ok: false, error: e.message }))
      if (res.ok) await loadModels()
      else if (!res.canceled) progress.textContent = res.error || T('登记失败')
    })
    actions.append(imp)
  }

  if (m.installed) {
    const reveal = el('button', 'ghost', T('打开所在目录'))
    reveal.addEventListener('click', () =>
      window.autoed.modelsReveal({ id: m.id, installRoot: $('#installRoot').value.trim() })
    )
    actions.append(reveal)

    const del = el('button', 'ghost', T('移除'))
    del.addEventListener('click', async () => {
      del.disabled = true
      const res = await window.autoed
        .modelsRemove({ id: m.id, installRoot: $('#installRoot').value.trim() })
        .catch((e) => ({ ok: false, error: e.message }))
      del.disabled = false
      if (res.ok) await loadModels()
      else progress.textContent = res.error || T('移除失败')
    })
    actions.append(del)
  }

  card.append(actions)
  card.append(progress)
  card.dataset.modelId = m.id
  return card
}

function renderModelNav() {
  const nav = $('#modelsNav')
  nav.innerHTML = ''

  const counts = {}
  for (const m of modelState.models) counts[m.category] = (counts[m.category] || 0) + 1

  const all = el('div', 'models__navitem')
  all.append(el('span', 'ico', '🗂'))
  all.append(el('span', '', T('全部模型')))
  all.append(el('span', 'cnt', String(modelState.models.length)))
  if (modelCategory === 'all') all.classList.add('is-active')
  all.addEventListener('click', () => {
    modelCategory = 'all'
    renderModelNav()
    renderModelList()
  })
  nav.append(all)

  for (const c of modelState.categories) {
    const item = el('div', 'models__navitem')
    item.append(el('span', 'ico', c.icon || '•'))
    item.append(el('span', '', pickLang(c.name)))
    item.append(el('span', 'cnt', String(counts[c.id] || 0)))
    if (modelCategory === c.id) item.classList.add('is-active')
    item.addEventListener('click', () => {
      modelCategory = c.id
      renderModelNav()
      renderModelList()
    })
    nav.append(item)
  }
}

function renderModelList() {
  const list = $('#modelsList')
  list.innerHTML = ''
  const items = modelState.models.filter((m) => modelCategory === 'all' || m.category === modelCategory)
  if (!items.length) {
    list.append(el('div', 'model-card__desc', T('这个类别下还没有模型')))
    return
  }
  for (const m of items) list.append(modelCard(m))
}

async function loadModels() {
  const res = await window.autoed
    .modelsCatalog($('#installRoot').value.trim())
    .catch((e) => ({ ok: false, error: e.message }))
  if (!res.ok) {
    $('#modelsList').innerHTML = ''
    $('#modelsList').append(el('div', 'model-card__desc', res.error || T('读取模型清单失败')))
    return
  }
  modelState = { categories: res.categories || [], models: res.models || [], modelsRoot: res.modelsRoot }
  renderModelNav()
  renderModelList()
  const ready = modelState.models.filter((m) => m.installed).length
  $('#modelsRootHint').textContent = modelState.modelsRoot
    ? `${T('模型目录')}：${modelState.modelsRoot}　·　${T('已就绪')} ${ready}/${modelState.models.length}`
    : ''
}

function openModels() {
  $('#models').hidden = false
  loadModels()
}

function closeModels() {
  $('#models').hidden = true
}

$('#modelBtn').addEventListener('click', openModels)
$('#modelsClose').addEventListener('click', closeModels)
$('#models').addEventListener('click', (e) => {
  if (e.target.id === 'models') closeModels()
})
document.addEventListener('keydown', (e) => {
  if (e.key === 'Escape' && !$('#models').hidden) closeModels()
})

// 下载进度回填到对应卡片
if (window.autoed.onModelsProgress) {
  window.autoed.onModelsProgress((p) => {
    const card = document.querySelector(`.model-card[data-model-id="${p.id}"]`)
    if (!card) return
    const line = card.querySelector('.model-card__progress')
    if (line) line.textContent = p.message || ''
  })
}

// 安装进度：把主进程推来的 phase/percent 写回对应卡片
if (window.autoed.onAppProgress) {
  window.autoed.onAppProgress((p) => {
    const card = document.querySelector(`.soft-item--install[data-app-id="${p.appId}"]`)
    if (!card) return
    const status = card.querySelector('.soft-status')
    if (!status) return
    status.className = 'soft-status'
    const pct = typeof p.percent === 'number' ? ` ${Math.round(p.percent)}%` : ''
    status.textContent = `${p.message || p.phase}${pct}`
  })
}

/* ---------------- 高级面板：网络 / 日志 / 环境锁 ---------------- */

function openAdvanced() {
  $('#advanced').hidden = false
  loadAdvancedState()
}
function closeAdvanced() {
  $('#advanced').hidden = true
}

async function loadAdvancedState() {
  try {
    const s = await window.autoed.advancedState()
    $('#proxyInput').value = s.proxy || ''
    const st = $('#proxyStatus')
    st.className = 'adv-note'
    st.textContent = s.proxy ? `当前使用代理：${s.proxy}` : '当前：跟随系统（未设置代理）'
    $('#logFileHint').textContent = s.logFile ? `日志文件：${s.logFile}` : '日志文件：尚未创建'
  } catch (err) {
    const st = $('#proxyStatus')
    st.textContent = '读取设置失败：' + (err.message || '未知错误')
    st.className = 'adv-note adv-note--err'
  }
}

async function saveProxy(value) {
  const st = $('#proxyStatus')
  st.className = 'adv-note'
  st.textContent = '正在应用…'
  try {
    const res = await window.autoed.setProxy(value)
    if (!res.ok) {
      st.className = 'adv-note adv-note--err'
      st.textContent = res.error || '设置失败'
      return
    }
    st.className = 'adv-note adv-note--ok'
    st.textContent = res.proxy ? `已启用代理：${res.proxy}` : '已改为跟随系统'
    toast(res.proxy ? '代理已启用' : '已关闭代理')
  } catch (err) {
    st.className = 'adv-note adv-note--err'
    st.textContent = '设置失败：' + (err.message || '未知错误')
  }
}

function renderLogResult(res) {
  const box = $('#logResult')
  box.hidden = false
  box.innerHTML = ''
  if (!res.ok) {
    box.append(el('div', 'adv-note adv-note--err', res.error || '解析失败'))
    return
  }
  box.append(el('div', '', res.verdict))
  box.append(
    el('div', 'adv-note', `${res.stats.lines} 行 · 报错 ${res.stats.errorLines} 行 · 警告 ${res.stats.warnLines} 行`)
  )
  for (const m of res.matches) {
    const item = el('div')
    const head = el('div')
    head.append(el('strong', '', `【${m.title}】`))
    head.append(el('span', 'adv-note', ` 命中 ${m.count} 次`))
    item.append(head)
    item.append(el('div', 'adv-note', m.meaning))
    const ul = el('ul', 'adv-fix')
    for (const f of m.fix) ul.append(el('li', '', f))
    item.append(ul)
    if (m.samples?.length) item.append(el('div', 'adv-sample', m.samples[0]))
    box.append(item)
  }
}

let lockCtx = null

function renderLockResult(res) {
  const box = $('#lockResult')
  box.hidden = false
  box.innerHTML = ''
  if (!res.ok) {
    box.append(el('div', 'adv-note adv-note--err', res.error || '读取失败'))
    return
  }
  lockCtx = res
  const { lock, rows } = res
  const made = (lock.createdAt || '').slice(0, 19).replace('T', ' ')
  box.append(el('div', '', `来自 ${lock.tool || 'AutoED'} ${lock.toolVersion || ''} · 创建于 ${made}`))

  const table = el('table', 'adv-table')
  const head = el('tr')
  for (const t of ['', '组件', '锁里要求', '当前', '状态']) head.append(el('th', '', t))
  table.append(head)

  for (const r of rows) {
    const tr = el('tr')
    const pick = el('td')
    const cb = document.createElement('input')
    cb.type = 'checkbox'
    cb.className = 'adv-check'
    cb.value = r.id
    // 已一致的不勾选——重建是「可选项」，默认只处理有问题的
    cb.checked = r.status !== 'ok'
    pick.append(cb)
    tr.append(pick)

    tr.append(el('td', '', r.name))
    tr.append(el('td', '', r.want || '-'))
    tr.append(el('td', '', r.have || '未安装'))
    tr.append(
      r.status === 'ok'
        ? el('td', 'adv-ok', '一致')
        : r.status === 'version'
          ? el('td', 'adv-drift', '版本不同')
          : el('td', 'adv-miss', '缺失')
    )
    table.append(tr)
  }
  box.append(table)

  const actions = el('div', 'adv-row adv-row--top')
  const pickAll = el('button', 'ghost ghost--sm', '全选待处理')
  pickAll.addEventListener('click', () => {
    const boxes = box.querySelectorAll('input.adv-check')
    boxes.forEach((cb, i) => {
      cb.checked = rows[i].status !== 'ok'
    })
  })
  const rebuild = el('button', 'primary ghost--sm', '按锁重建所选')
  rebuild.addEventListener('click', () => rebuildFromLock(box, rebuild))
  actions.append(pickAll, rebuild)
  box.append(actions)
  box.append(el('div', 'adv-note', '只重建勾选的组件；已经一致的不必重装。'))
}

/** 按勾选项生成计划，然后复用首页那条安装流水线 */
async function rebuildFromLock(box, btn) {
  if (!lockCtx) return
  const ids = [...box.querySelectorAll('input.adv-check:checked')].map((cb) => cb.value)
  if (!ids.length) {
    toast('先勾选要重建的组件')
    return
  }

  const original = btn.textContent
  btn.disabled = true
  btn.textContent = '准备中…'
  try {
    const res = await window.autoed.planFromLock({
      lock: lockCtx.lock,
      ids,
      installRoot: lockCtx.installRoot
    })
    if (!res.ok) {
      toast('无法生成计划：' + (res.error || '未知错误'))
      return
    }
    state.plan = res.plan
    $('#installRoot').value = res.plan.installRoot
    closeAdvanced()
    await startInstall(true)
  } catch (err) {
    toast('重建失败：' + (err.message || '未知错误'))
  } finally {
    btn.disabled = false
    btn.textContent = original
  }
}

$('#advBtn').addEventListener('click', openAdvanced)
$('#advClose').addEventListener('click', closeAdvanced)
$('#advanced').addEventListener('click', (e) => {
  if (e.target.id === 'advanced') closeAdvanced()
})

$('#proxySave').addEventListener('click', () => saveProxy($('#proxyInput').value.trim()))
$('#proxyClear').addEventListener('click', () => {
  $('#proxyInput').value = ''
  saveProxy('')
})

$('#logExport').addEventListener('click', async () => {
  const res = await window.autoed.exportLog().catch((e) => ({ ok: false, error: e.message }))
  if (res.ok) toast(`日志已导出：${res.filePath}`)
  else if (!res.canceled) toast('导出失败：' + (res.error || '未知错误'))
})

$('#logParse').addEventListener('click', async () => {
  const res = await window.autoed.parseLog().catch((e) => ({ ok: false, error: e.message }))
  if (res.canceled) return
  renderLogResult(res)
})

$('#lockExport').addEventListener('click', async () => {
  const root = $('#installRoot').value.trim()
  const res = await window.autoed.exportLock(root).catch((e) => ({ ok: false, error: e.message }))
  if (res.ok) toast(`环境锁已导出（${res.count} 个组件）`)
  else if (!res.canceled) toast('导出失败：' + (res.error || '未知错误'))
})

$('#lockRead').addEventListener('click', async () => {
  const res = await window.autoed.readLock().catch((e) => ({ ok: false, error: e.message }))
  if (res.canceled) return
  renderLockResult(res)
})

document.addEventListener('keydown', (e) => {
  if (e.key === 'Escape' && !$('#advanced').hidden) closeAdvanced()
})

init()

// ---------------- 右侧任务边栏 ----------------

let railTasks = []

function taskStateLabel(status) {
  if (status === 'running') return T('进行中')
  if (status === 'done') return T('完成')
  if (status === 'failed') return T('失败')
  return status
}

function renderRail() {
  const list = $('#railList')
  if (!list) return
  list.innerHTML = ''
  if (!railTasks.length) {
    list.append(el('div', 'rail-item__msg', T('还没有任务')))
    return
  }
  for (const t of railTasks) {
    const box = el('div', 'rail-item')
    if (t.status === 'done') box.classList.add('rail-item--done')
    if (t.status === 'failed') box.classList.add('rail-item--failed')

    const top = el('div', 'rail-item__top')
    top.append(el('div', 'rail-item__title', t.title || t.kind))
    const state = el('span', `rail-item__state rail-item__state--${t.status === 'running' ? 'run' : t.status}`, taskStateLabel(t.status))
    top.append(state)
    box.append(top)

    const bar = el('div', 'rail-bar')
    const fill = el('div', 'rail-bar__fill')
    fill.style.width = `${t.status === 'done' ? 100 : t.percent || 0}%`
    bar.append(fill)
    box.append(bar)

    box.append(el('div', 'rail-item__msg', t.message || `${t.percent || 0}%`))
    list.append(box)
  }
}

function openRail() {
  $('#taskRail').hidden = false
  refreshTasks()
}

function closeRail() {
  $('#taskRail').hidden = true
}

async function refreshTasks() {
  const list = await window.autoed.tasksList().catch(() => [])
  railTasks = Array.isArray(list) ? list : []
  renderRail()
}

if (window.autoed.onTasksUpdate) {
  window.autoed.onTasksUpdate((list) => {
    railTasks = Array.isArray(list) ? list : []
    // 有新任务时自动展开边栏
    if (railTasks.some((t) => t.status === 'running')) $('#taskRail').hidden = false
    renderRail()
  })
}

$('#taskBtn').addEventListener('click', () => {
  if ($('#taskRail').hidden) openRail()
  else closeRail()
})
$('#railClose').addEventListener('click', closeRail)
$('#railClear').addEventListener('click', async () => {
  railTasks = (await window.autoed.tasksClear().catch(() => [])) || []
  renderRail()
})

// ---------------- 依赖体检 ----------------

let depsResult = null

function renderDepsResult() {
  const box = $('#depsResult')
  box.innerHTML = ''
  if (!depsResult) return

  const r = depsResult
  box.append(
    el(
      'div',
      'dep-hint',
      `${T('扫描')} ${r.pythonFiles} 个 .py、${r.cFiles} 个 C/C++ 文件` +
        (r.interpreter ? `　·　${T('检查环境')}：${r.interpreter}` : `　·　${T('未找到 Python 解释器')}`)
    )
  )

  // Python
  const py = el('div', 'dep-block')
  py.append(el('div', 'dep-block__title', T('Python 缺失的包')))
  if (r.pythonError) {
    py.append(el('div', 'dep-hint', `${T('检查失败')}：${r.pythonError}`))
  } else if (!r.missingPython.length) {
    py.append(el('div', 'dep-block__empty', T('没有缺失，环境是齐的')))
  } else {
    for (const m of r.missingPython) {
      const row = el('div', 'dep-row')
      const cb = document.createElement('input')
      cb.type = 'checkbox'
      cb.checked = true
      cb.dataset.package = m.package
      cb.dataset.module = m.module
      row.append(cb)
      row.append(el('span', 'dep-row__name', m.module))
      if (m.package !== m.module) row.append(el('span', 'dep-row__to', `→ pip install ${m.package}`))
      row.append(el('span', 'dep-row__files', `${m.fileCount} 处：${m.files.join(', ')}`))
      py.append(row)
    }
    const actions = el('div', 'dep-actions')
    const btn = el('button', 'primary', T('安装所选'))
    btn.addEventListener('click', async () => {
      const pkgs = [...py.querySelectorAll('input[type=checkbox]:checked')].map((x) => x.dataset.package)
      if (!pkgs.length) return
      btn.disabled = true
      const res = await window.autoed
        .depsInstall({ pythonExe: $('#depsPython').value, packages: pkgs })
        .catch((e) => ({ ok: false, error: e.message }))
      btn.disabled = false
      if (res.ok) {
        await scanDeps()
      } else {
        toast(`${T('安装失败')}：${res.error || ''}`)
      }
    })
    actions.append(btn)
    py.append(actions)
  }
  box.append(py)

  // C
  const cbox = el('div', 'dep-block')
  cbox.append(el('div', 'dep-block__title', T('C/C++ 缺失的头文件')))
  if (!r.missingC.length) {
    cbox.append(el('div', 'dep-block__empty', T('没有缺失')))
  } else {
    for (const m of r.missingC) {
      const row = el('div', 'dep-row dep-row--c')
      row.append(el('span', 'dep-row__name', `<${m.header}>`))
      row.append(el('span', 'dep-row__to', m.hint))
      row.append(el('span', 'dep-row__files', `${m.fileCount} 处`))
      cbox.append(row)
    }
    cbox.append(el('div', 'dep-hint', T('这些库需要自行编译安装，AutoED 只负责找出来。')))
  }
  box.append(cbox)

  // CMake / CLion
  const cm = r.cmake
  if (cm) {
    const cbox2 = el('div', 'dep-block')
    cbox2.append(el('div', 'dep-block__title', T('CMake 依赖（CLion）')))

    if (!cm.detected && !cm.missing.length) {
      cbox2.append(el('div', 'dep-hint', T('未检测到 CMake 项目')))
    } else {
      const tc = cm.toolchain || {}
      const tcText = [
        `cmake ${tc.cmake ? '✓' : '✗'}`,
        `${T('编译器')} ${tc.compiler ? '✓' : '✗'}`,
        `${T('构建器')} ${tc.builder ? '✓' : '✗'}`
      ].join('　·　')
      cbox2.append(el('div', 'dep-hint', `${T('工具链')}：${tcText}`))

      if (cm.vcpkg && cm.vcpkg.length) {
        cbox2.append(el('div', 'dep-hint', `vcpkg.json：${cm.vcpkg.join(', ')}`))
      }

      if (!cm.missing.length) {
        cbox2.append(el('div', 'dep-block__empty', T('CMake 依赖都能找到')))
      } else {
        for (const m of cm.missing) {
          const row = el('div', 'dep-row dep-row--c')
          row.append(el('span', 'dep-row__name', m.name))
          row.append(el('span', 'dep-row__to', m.hint || ''))
          row.append(el('span', 'dep-row__files', `${m.fileCount} 处`))
          cbox2.append(row)
        }
        cbox2.append(
          el('div', 'dep-hint', T('这些是 CMake 包，需要 vcpkg 或官方 SDK 安装后配置 CMAKE_PREFIX_PATH；AutoED 只负责找出来。'))
        )
      }
    }
    box.append(cbox2)
  }
}

async function loadPythons() {
  const res = await window.autoed.depsPythons().catch(() => ({ ok: false }))
  const sel = $('#depsPython')
  sel.innerHTML = ''
  if (!res.ok || !res.list.length) {
    sel.append(new Option(T('没找到可用的 Python'), ''))
    return
  }
  for (const p of res.list) sel.append(new Option(p.label, p.path))
}

async function scanDeps() {
  const folder = $('#depsFolder').value.trim()
  if (!folder) {
    toast(T('先选一个项目目录'))
    return
  }
  const res = await window.autoed
    .depsScan({ folder, pythonExe: $('#depsPython').value, installRoot: $('#installRoot').value.trim() })
    .catch((e) => ({ ok: false, error: e.message }))
  if (!res.ok) {
    $('#depsResult').innerHTML = ''
    $('#depsResult').append(el('div', 'dep-hint', `${T('扫描失败')}：${res.error}`))
    return
  }
  depsResult = res.result
  renderDepsResult()
}

function openDeps() {
  $('#deps').hidden = false
  renderIdeProjects()
  if (!$('#depsPython').options.length) loadPythons()
  window.autoed.depsWatched().then((r) => {
    if (r && r.ok && depsResult) $('#depsWatch').checked = r.list.includes(depsResult.folder)
  })
}

function closeDeps() {
  $('#deps').hidden = true
}

$('#depsBtn').addEventListener('click', openDeps)
$('#depsClose').addEventListener('click', closeDeps)
$('#deps').addEventListener('click', (e) => {
  if (e.target.id === 'deps') closeDeps()
})
$('#depsPick').addEventListener('click', async () => {
  const res = await window.autoed.depsPickFolder().catch(() => ({ ok: false }))
  if (res.ok) {
    $('#depsFolder').value = res.folder
    scanDeps()
  }
})
$('#depsScanBtn').addEventListener('click', scanDeps)
$('#depsWatch').addEventListener('change', async (e) => {
  const folder = depsResult && depsResult.folder
  if (!folder) {
    e.target.checked = false
    toast(T('先扫描一次再开启监视'))
    return
  }
  await window.autoed
    .depsWatch({
      folder,
      enable: e.target.checked,
      pythonExe: $('#depsPython').value,
      installRoot: $('#installRoot').value.trim()
    })
    .catch(() => {})
})

// 监视目录有变化：主进程已经扫过并发过系统通知，这里只同步界面
if (window.autoed.onDepsChanged) {
  window.autoed.onDepsChanged((evt) => {
    if (!evt || !evt.result) return
    if (!depsResult || evt.folder !== depsResult.folder) return
    depsResult = evt.result
    if (!$('#deps').hidden) renderDepsResult()
  })
}

// 用户点了系统通知的横幅：把面板打开到那个目录
if (window.autoed.onDepsFocus) {
  window.autoed.onDepsFocus(async (payload) => {
    const folder = payload && payload.folder
    $('#deps').hidden = false
    if (folder) $('#depsFolder').value = folder
    if (payload && payload.result) {
      depsResult = payload.result
      renderDepsResult()
    } else {
      await loadPythons()
      await scanDeps()
    }
  })
}

// 通知开关：跟随设置
;(async () => {
  const box = $('#depsNotify')
  if (!box) return
  const s = await window.autoed.getSettings().catch(() => ({}))
  box.checked = s.notifyMissingDeps !== false
  box.addEventListener('change', async (e) => {
    await window.autoed.setSettings({ notifyMissingDeps: e.target.checked }).catch(() => {})
  })
})()

$('#depsTestNotify').addEventListener('click', async () => {
  const res = await window.autoed
    .depsTestNotify({ count: 2, names: 'pygame、pillow', folder: $('#depsFolder').value.trim() })
    .catch((e) => ({ ok: false, reason: e.message }))
  if (!res.ok) toast(`${T('通知发送失败')}：${res.reason || ''}`)
})

// ---------------- 内置控制台 / 监控 ----------------

const CONSOLE_MAX_LINES = 800
let conHistory = []
let conHistoryIdx = -1
let conRunning = false
let monTimer = null

function termLine(type, text, level) {
  const box = $('#term')
  const line = document.createElement('span')
  let cls = 'term__line'
  if (type === 'cmd') cls += ' term__line--cmd'
  else if (type === 'err') cls += ' term__line--err'
  else if (type === 'note') cls += level === 'ok' ? ' term__line--ok' : ' term__line--note'
  else if (type === 'log') cls += ` term__line--log-${level || 'info'}`
  line.className = cls
  line.textContent = text
  box.append(line)

  while (box.childElementCount > CONSOLE_MAX_LINES) box.removeChild(box.firstChild)
  box.scrollTop = box.scrollHeight
}

function setConRunning(on) {
  conRunning = on
  $('#conStop').disabled = !on
  $('#termPrompt').textContent = on ? '…' : '>'
}

async function runCommand() {
  const input = $('#termCmd')
  const command = input.value.trim()
  if (!command || conRunning) return
  input.value = ''
  conHistory.unshift(command)
  conHistory = conHistory.slice(0, 50)
  conHistoryIdx = -1

  setConRunning(true)
  const res = await window.autoed.consoleRun({ command, cwd: $('#installRoot').value.trim() }).catch((e) => ({ ok: false, error: e.message }))
  if (!res.ok) {
    termLine('err', res.error || '执行失败')
    setConRunning(false)
  }
}

function renderMonitor(s) {
  const setBar = (id, percent, label, meta, warnAt = 75, hotAt = 90) => {
    const box = $(id)
    box.classList.toggle('mon--warn', percent >= warnAt && percent < hotAt)
    box.classList.toggle('mon--hot', percent >= hotAt)
    box.querySelector('b').textContent = label
    box.querySelector('.mon__bar i').style.width = `${Math.min(100, percent)}%`
    box.querySelector('.mon__meta').textContent = meta
  }

  setBar('#monCpu', s.cpu.percent, `${s.cpu.percent}%`, `${s.cpu.cores} 核 · ${s.cpu.model}`.slice(0, 40), 70, 90)
  setBar('#monMem', s.mem.percent, `${s.mem.percent}%`, `${s.mem.usedGB} / ${s.mem.totalGB} GB`, 75, 92)

  if (s.gpu) {
    const pct = s.gpu.memTotalMB ? Math.round((s.gpu.memUsedMB / s.gpu.memTotalMB) * 100) : s.gpu.util
    setBar(
      '#monGpu',
      pct,
      `${s.gpu.util}%`,
      `${s.gpu.name} · 显存 ${(s.gpu.memUsedMB / 1024).toFixed(1)}/${(s.gpu.memTotalMB / 1024).toFixed(1)} GB` +
        (s.gpu.tempC ? ` · ${s.gpu.tempC}°C` : ''),
      80,
      95
    )
  } else {
    const box = $('#monGpu')
    box.querySelector('b').textContent = '—'
    box.querySelector('.mon__bar i').style.width = '0%'
    box.querySelector('.mon__meta').textContent = '未检测到 NVIDIA 显卡'
  }

  const disk = $('#monDisk')
  disk.querySelector('b').textContent = s.disks.length ? `${s.disks[0].freeGB} GB` : '—'
  disk.querySelector('.mon__meta').textContent = s.disks.map((d) => `${d.drive}: 剩 ${d.freeGB} GB / ${d.totalGB} GB`).join('　')

  $('#conInfo').innerHTML =
    `<b>${T('安装目录')}</b> ${s.installRoot || '—'}<br>` +
    `<b>${T('日志文件')}</b> ${s.logFile || '—'}<br>` +
    `<b>${T('运行时长')}</b> ${s.uptimeHours} h`
}

async function tickMonitor() {
  if ($('#console').hidden) return
  const s = await window.autoed.monitorSample().catch(() => null)
  if (s && s.ok) renderMonitor(s)
}

async function openConsole() {
  $('#console').hidden = false
  const lines = await window.autoed.consoleList().catch(() => [])
  const term = $('#term')
  term.innerHTML = ''
  for (const l of lines.slice(-300)) termLine(l.type, l.text, l.level)
  term.scrollTop = term.scrollHeight

  await tickMonitor()
  if (monTimer) clearInterval(monTimer)
  monTimer = setInterval(tickMonitor, 1500)
  $('#termCmd').focus()
}

function closeConsole() {
  $('#console').hidden = true
  if (monTimer) {
    clearInterval(monTimer)
    monTimer = null
  }
}

$('#consoleBtn').addEventListener('click', openConsole)
$('#conClose').addEventListener('click', closeConsole)
$('#console').addEventListener('click', (e) => {
  if (e.target.id === 'console') closeConsole()
})
$('#conClear').addEventListener('click', async () => {
  await window.autoed.consoleClear().catch(() => {})
  $('#term').innerHTML = ''
})
$('#conStop').addEventListener('click', async () => {
  await window.autoed.consoleKill().catch(() => {})
})

$('#termCmd').addEventListener('keydown', (e) => {
  if (e.key === 'Enter') {
    e.preventDefault()
    runCommand()
  } else if (e.key === 'ArrowUp') {
    e.preventDefault()
    if (conHistory.length && conHistoryIdx < conHistory.length - 1) {
      conHistoryIdx += 1
      $('#termCmd').value = conHistory[conHistoryIdx]
    }
  } else if (e.key === 'ArrowDown') {
    e.preventDefault()
    if (conHistoryIdx > 0) {
      conHistoryIdx -= 1
      $('#termCmd').value = conHistory[conHistoryIdx]
    } else {
      conHistoryIdx = -1
      $('#termCmd').value = ''
    }
  } else if (e.key === 'l' && e.ctrlKey) {
    e.preventDefault()
    $('#conClear').click()
  }
})

if (window.autoed.onConsoleLines) {
  window.autoed.onConsoleLines((batch) => {
    if ($('#console').hidden || !Array.isArray(batch)) return
    for (const entry of batch) {
      termLine(entry.type, entry.text, entry.level)
      if (entry.type === 'note') setConRunning(false)
    }
  })
}

// ---------------- 右下角通知横幅 ----------------


let lastMissingKey = ''
let lastMissingAt = 0

function showMissingCard(payload) {
  if (!payload) return
  // 同一条内容 30 秒内只弹一次（IPC 事件和启动补拉可能同时送到）
  const key = `${payload.folder || ''}|${(payload.packages || []).join(',')}`
  const now = Date.now()
  if (key === lastMissingKey && now - lastMissingAt < 30000) return
  lastMissingKey = key
  lastMissingAt = now
  showToastCard({
    title: payload.title,
    body: payload.body,
    folder: payload.folder ? `${T('检查目录')}：${payload.folder}` : '',
    count: payload.count,
    onOpen: () => {
      if (payload.folder) $('#depsFolder').value = payload.folder
      openDeps()
      if (payload.folder) scanDeps()
    },
    onInstall: () => {
      if (payload.packages && payload.packages.length) {
        installViaConsole({
          packages: payload.packages,
          pythonExe: payload.pythonExe,
          installRoot: payload.installRoot
        })
      } else {
        // 只有 CMake 库时没法自动装，打开面板看具体命令
        if (payload.folder) $('#depsFolder').value = payload.folder
        openDeps()
        if (payload.folder) scanDeps()
      }
    },
    installLabel:
      payload.packages && payload.packages.length ? T('立即安装') : T('查看详情')
  })
}
function showToastCard({ title, body, folder, count, onOpen, onInstall, installLabel }) {
  const stack = $('#toastStack')
  if (!stack) return

  const card = el('div', 'tcard')
  card.append(el('div', 'tcard__icon', '!'))

  const bodyBox = el('div', 'tcard__body')
  bodyBox.append(el('div', 'tcard__title', title || ''))
  bodyBox.append(el('div', 'tcard__text', body || ''))
  if (folder) bodyBox.append(el('div', 'tcard__meta', folder))

  // 「安装 / 稍后」按钮
  if (typeof onInstall === 'function') {
    const actions = el('div', 'tcard__actions')
    const go = el('button', 'tcard__btn tcard__btn--primary', installLabel || T('立即安装'))
    go.addEventListener('click', (e) => {
      e.stopPropagation()
      onInstall()
      dismiss()
    })
    const later = el('button', 'tcard__btn', T('稍后'))
    later.addEventListener('click', (e) => {
      e.stopPropagation()
      dismiss()
    })
    actions.append(go, later)
    bodyBox.append(actions)
  }

  card.append(bodyBox)

  const close = el('button', 'tcard__close', '×')
  close.addEventListener('click', (e) => {
    e.stopPropagation()
    dismiss()
  })
  card.append(close)

  let timer = null
  function dismiss() {
    clearTimeout(timer)
    card.classList.add('tcard--out')
    setTimeout(() => card.remove(), 200)
  }

  card.addEventListener('click', () => {
    if (typeof onOpen === 'function') onOpen()
    else $('#depsBtn').click()
    dismiss()
  })

  stack.append(card)
  // 最多同时显示 3 条
  while (stack.childElementCount > 3) stack.firstChild.remove()
  timer = setTimeout(dismiss, 9000)
}

// 界面就绪前主进程可能已经报过缺失，这里补一次
;(async () => {
  const last = await window.autoed.depsLastMissing().catch(() => null)
  if (last && Date.now() - (last.at || 0) < 120000) showMissingCard(last)
})()

if (window.autoed.onDepsMissing) {
  window.autoed.onDepsMissing((payload) => {
    showMissingCard(payload)
  })
}

// ---------------- 通过控制台安装依赖 ----------------

async function installViaConsole({ packages, pythonExe, installRoot }) {
  if (!packages || !packages.length) return
  closeDeps()
  await openConsole()
  termLine('note', `${T('开始安装')}：${packages.join(', ')}`)
  const res = await window.autoed
    .depsInstallConsole({
      packages,
      pythonExe,
      installRoot: installRoot || $('#installRoot').value.trim()
    })
    .catch((e) => ({ ok: false, error: e.message }))
  if (!res.ok) {
    termLine('err', res.error || T('安装失败'))
    return
  }
}

// 开机扫描后用户点了「立即安装」
if (window.autoed.onDepsAutoinstall) {
  window.autoed.onDepsAutoinstall(async (payload) => {
    if (!payload) return
    if (payload.folder) $('#depsFolder').value = payload.folder
    if (payload.result) depsResult = payload.result
    if (!payload.packages || !payload.packages.length) {
      openDeps()
      await loadPythons()
      if (payload.folder) await scanDeps()
      return
    }
    $('#deps').hidden = true
    await installViaConsole({
      packages: payload.packages,
      pythonExe: payload.pythonExe,
      installRoot: payload.installRoot
    })
  })
}

// 装完之后刷新面板
if (window.autoed.onDepsInstalled) {
  window.autoed.onDepsInstalled(async () => {
    if ($('#depsFolder').value.trim()) await scanDeps()
  })
}

// 开机自启开关
;(async () => {
  const box = $('#depsAutostart')
  if (!box) return
  const st = await window.autoed.autostartGet().catch(() => ({ ok: false }))
  box.checked = Boolean(st && st.enabled)
  box.addEventListener('change', async (e) => {
    const res = await window.autoed.autostartSet(e.target.checked).catch(() => ({ ok: false }))
    if (!res.ok) {
      toast(`${T('设置失败')}：${res.reason || ''}`)
      e.target.checked = !e.target.checked
      return
    }
    toast(e.target.checked ? T('已开启开机自动检测') : T('已关闭开机自动检测'))
  })
})()

// ---------------- 开机依赖提示弹窗 ----------------

let pendingPrompt = null

function showDepsPrompt(payload) {
  if (!payload) return
  pendingPrompt = payload
  const box = $('#depsPrompt')
  $('#promptTitle').textContent = `${T('检测到')} ${payload.total} ${T('个依赖未安装')}`
  $('#promptSub').textContent = payload.sumLine || ''
  $('#promptDetail').textContent = payload.detail || ''
  const multi = Boolean(payload.multi)
  $('#promptHint').textContent = multi
    ? T('涉及多个项目，请逐个处理：点「打开依赖面板」按项目查看并安装。')
    : payload.canInstall
      ? T('点「立即安装」会打开内置控制台，在里面执行 pip 安装 Python 包。')
      : T('这些是 CMake 库，需要用 vcpkg 或官方 SDK 安装，点「查看详情」会打开依赖面板并给出命令。')
  $('#promptGo').textContent = multi ? T('打开依赖面板') : payload.canInstall ? T('立即安装') : T('查看详情')
  box.hidden = false
}

function closeDepsPrompt() {
  $('#depsPrompt').hidden = true
}

$('#promptLater').addEventListener('click', closeDepsPrompt)
$('#promptGo').addEventListener('click', async () => {
  const p = pendingPrompt
  closeDepsPrompt()
  if (!p) return
  if (p.multi || !p.canInstall || !(p.packages && p.packages.length)) {
    if (p.folder) $('#depsFolder').value = p.folder
    openDeps()
    await loadPythons()
    if (p.folder) await scanDeps()
    return
  }
  if (p.canInstall && p.packages && p.packages.length) {
    await installViaConsole({
      packages: p.packages,
      pythonExe: p.pythonExe,
      installRoot: p.installRoot
    })
  } else {
    if (p.folder) $('#depsFolder').value = p.folder
    openDeps()
    await loadPythons()
    if (p.folder) await scanDeps()
  }
})

if (window.autoed.onDepsPrompt) {
  window.autoed.onDepsPrompt((payload) => showDepsPrompt(payload))
}

// 界面就绪前主进程可能已经弹过提示，这里补拉一次
;(async () => {
  for (let i = 0; i < 8; i += 1) {
    const last = await window.autoed.depsLastPrompt().catch(() => null)
    if (last) {
      showDepsPrompt(last)
      break
    }
    await new Promise((r) => setTimeout(r, 1500))
  }
})()

// ---------------- 检测到的 IDE 项目 ----------------

async function renderIdeProjects() {
  const box = $('#depsIde')
  if (!box) return
  const res = await window.autoed.depsJetbrains().catch((e) => ({ ok: false, error: e.message, list: [] }))
  box.innerHTML = ''
  box.hidden = false
  if (!res.ok || !res.list.length) {
    box.append(el('div', 'deps__label', res.ok ? T('没检测到 IDE 项目') : `${T('IDE 项目读取失败')}：${res.error || ''}`))
    return
  }
  box.append(el('div', 'deps__label', T('检测到这些 IDE 项目')))
  for (const p of res.list.slice(0, 4)) {
    const row = el('div', 'ide-row')
    row.append(el('span', 'ide-row__tag', p.ide))
    row.append(el('span', 'ide-row__name', `${p.name}　${p.path}`))
    const go = el('button', 'ghost ghost--sm', T('监视这个项目'))
    go.addEventListener('click', async () => {
      $('#depsFolder').value = p.path
      await scanDeps()
      if (!$('#depsWatch').checked) {
        $('#depsWatch').checked = true
        $('#depsWatch').dispatchEvent(new Event('change'))
      }
      toast(`${T('已开始监视')}：${p.name}`)
    })
    row.append(go)
    box.append(row)
  }
}

// 全局监视开关
;(async () => {
  const box = $('#depsGlobal')
  if (!box) return
  const s = await window.autoed.getSettings().catch(() => ({}))
  box.checked = s.watchGlobal !== false
  box.addEventListener('change', async (e) => {
    await window.autoed.setSettings({ watchGlobal: e.target.checked }).catch(() => {})
    toast(e.target.checked ? T('已开启全局监视') : T('已关闭全局监视'))
  })
})()

// ---------------- 守护进程状态 ----------------

async function refreshDaemonStatus() {
  const res = await window.autoed.daemonStatus().catch(() => null)
  if (!res || !res.ok) return
  const dot = $('#daemonDot')
  const text = $('#daemonText')
  const btn = $('#daemonStartBtn')
  dot.className = `dot ${res.running ? 'dot--on' : 'dot--off'}`
  let uptime = ''
  if (res.running && res.startedAt) {
    const mins = Math.max(0, Math.round((Date.now() - new Date(res.startedAt).getTime()) / 60000))
    uptime = mins >= 60 ? `　·　${Math.floor(mins / 60)}h${mins % 60}m` : `　·　${mins}m`
  }
  text.textContent = res.running
    ? `${T('后台监视中')}（pid ${res.pid}${uptime}）`
    : T('后台监视未运行，保存文件不会触发检查')
  btn.textContent = res.running ? T('已在运行') : T('启动监视')
  btn.disabled = res.running
}

$('#daemonStartBtn').addEventListener('click', async () => {
  $('#daemonStartBtn').disabled = true
  $('#daemonText').textContent = T('正在启动…')
  await window.autoed.daemonStart().catch(() => {})
  setTimeout(refreshDaemonStatus, 1600)
})

// 打开面板时刷新一次
const _openDeps = openDeps
openDeps = function () {
  _openDeps()
  refreshDaemonStatus()
}
