'use strict'
/**
 * 实时监控：CPU / 内存 / 显卡 / 磁盘。
 *
 * 只在界面打开监控页时按秒采样，不做后台常驻采集——
 * 一个装环境的工具没必要一直占着 CPU。
 */
const os = require('node:os')
const fs = require('node:fs')
const { execFile } = require('node:child_process')

let prevCpu = null
let gpuName = null

function cpuTimes() {
  let idle = 0
  let total = 0
  for (const c of os.cpus()) {
    for (const k of Object.keys(c.times)) total += c.times[k]
    idle += c.times.idle
  }
  return { idle, total }
}

/** CPU 使用率（两次采样差值，首次返回 0） */
function cpuPercent() {
  const now = cpuTimes()
  if (!prevCpu) {
    prevCpu = now
    return 0
  }
  const idleDiff = now.idle - prevCpu.idle
  const totalDiff = now.total - prevCpu.total
  prevCpu = now
  if (totalDiff <= 0) return 0
  return Math.max(0, Math.min(100, Math.round((1 - idleDiff / totalDiff) * 100)))
}

function nvidiaSample() {
  return new Promise((resolve) => {
    execFile(
      'nvidia-smi',
      ['--query-gpu=name,utilization.gpu,memory.used,memory.total,temperature.gpu', '--format=csv,noheader,nounits'],
      { windowsHide: true, timeout: 2500 },
      (err, stdout) => {
        if (err || !stdout) return resolve(null)
        const line = stdout.trim().split('\n')[0]
        const parts = line.split(',').map((s) => s.trim())
        if (parts.length < 5) return resolve(null)
        gpuName = parts[0]
        resolve({
          name: parts[0],
          util: Number(parts[1]) || 0,
          memUsedMB: Number(parts[2]) || 0,
          memTotalMB: Number(parts[3]) || 0,
          tempC: Number(parts[4]) || null
        })
      }
    )
  })
}

function diskFree(drive) {
  try {
    const st = fs.statfsSync(`${drive}:\\`)
    const free = (Number(st.bavail) * Number(st.bsize)) / 1024 ** 3
    const total = (Number(st.blocks) * Number(st.bsize)) / 1024 ** 3
    return {
      drive,
      freeGB: Math.round(free * 10) / 10,
      totalGB: Math.round(total * 10) / 10,
      usedPercent: total > 0 ? Math.round(((total - free) / total) * 100) : 0
    }
  } catch {
    return null
  }
}

/**
 * 采一帧。
 * @param {string} [installRoot] 用来决定要显示哪几个盘
 */
async function sample(installRoot) {
  const totalMem = os.totalmem()
  const freeMem = os.freemem()
  const usedGB = (totalMem - freeMem) / 1024 ** 3
  const totalGB = totalMem / 1024 ** 3

  const gpu = await nvidiaSample()

  // 系统盘 + 安装盘
  const drives = new Set(['C'])
  const m = /^([A-Za-z]):/.exec(String(installRoot || ''))
  if (m) drives.add(m[1].toUpperCase())
  const disks = [...drives].map(diskFree).filter(Boolean)

  return {
    at: Date.now(),
    cpu: {
      percent: cpuPercent(),
      cores: os.cpus().length,
      model: (os.cpus()[0] && os.cpus()[0].model) || ''
    },
    mem: {
      usedGB: Math.round(usedGB * 10) / 10,
      totalGB: Math.round(totalGB * 10) / 10,
      percent: Math.round((usedGB / totalGB) * 100)
    },
    gpu,
    disks,
    uptimeHours: Math.round((os.uptime() / 3600) * 10) / 10,
    processCount: (() => {
      try {
        return process.getActiveResourcesInfo().length
      } catch {
        return null
      }
    })()
  }
}

module.exports = { sample }
