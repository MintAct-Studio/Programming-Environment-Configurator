'use strict'
/**
 * 水印校验。
 *
 * 程序启动时读 assets/watermark.dat，用内嵌密钥校验 HMAC。
 * 文件缺失、被改动、格式不对 —— 一律拒绝启动（锁死），不给"跳过"选项。
 *
 * 说明：密钥编译在程序里，铁了心逆向是能提取的。这个机制的作用是
 * **防止随手改文件**，不是防专业破解。要更强的保护只能上服务器校验。
 */
const fs = require('node:fs')
const path = require('node:path')
const crypto = require('node:crypto')

const FORMAT = 'MEC-WM-1'
const PRODUCT = '模型环境控制器'

// 拆开放，避免整串 key 直接躺在源码里被 grep 到
const K1 = 'mec.watermark'
const K2 = '2026'
const K3 = 'mintact-studio'
const SECRET = crypto.createHash('sha256').update(`${K1}:${K2}:${K3}`).digest()

function sign(payloadB64) {
  return crypto.createHmac('sha256', SECRET).update(payloadB64).digest('hex')
}

/** 水印文件位置：优先 app 目录，开发时退到仓库根 */
function watermarkPath() {
  const candidates = []
  try {
    const { app } = require('electron')
    candidates.push(path.join(app.getAppPath(), 'assets', 'watermark.dat'))
  } catch {
    /* 非 electron 环境（单测/工具） */
  }
  candidates.push(path.join(__dirname, '..', '..', 'assets', 'watermark.dat'))
  for (const p of candidates) {
    if (fs.existsSync(p)) return p
  }
  return candidates[0]
}

/**
 * 校验水印。
 * @returns {{ok: boolean, reason?: string, payload?: object, path?: string}}
 */
function verify() {
  const file = watermarkPath()

  let raw
  try {
    raw = fs.readFileSync(file, 'utf8')
  } catch {
    return { ok: false, reason: '水印文件不存在', path: file }
  }

  const lines = raw.replace(/\r\n/g, '\n').split('\n').filter((l) => l.trim())
  if (lines.length < 3) {
    return { ok: false, reason: '水印文件格式损坏', path: file }
  }

  const [format, payloadB64, mac] = lines
  if (format !== FORMAT) {
    return { ok: false, reason: '水印版本不匹配', path: file }
  }

  const expect = sign(payloadB64)
  const a = Buffer.from(String(mac).trim(), 'utf8')
  const b = Buffer.from(expect, 'utf8')
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) {
    return { ok: false, reason: '水印签名校验失败（文件被修改过）', path: file }
  }

  let payload
  try {
    payload = JSON.parse(Buffer.from(payloadB64, 'base64').toString('utf8'))
  } catch {
    return { ok: false, reason: '水印内容无法解析', path: file }
  }

  if (payload.product !== PRODUCT) {
    return { ok: false, reason: '水印与本程序不匹配', path: file }
  }

  return { ok: true, payload, path: file }
}

/** 生成一份水印内容（工具脚本用） */
function create({ id, issued } = {}) {
  const payload = {
    product: PRODUCT,
    edition: 'community',
    id: id || crypto.randomBytes(8).toString('hex'),
    issued: issued || new Date().toISOString(),
    v: 1
  }
  const payloadB64 = Buffer.from(JSON.stringify(payload), 'utf8').toString('base64')
  return `${FORMAT}\n${payloadB64}\n${sign(payloadB64)}\n`
}

module.exports = { verify, create, watermarkPath, FORMAT, PRODUCT }
