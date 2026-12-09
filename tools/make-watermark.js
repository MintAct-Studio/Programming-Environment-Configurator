'use strict'
/**
 * 生成 / 重新生成水印文件。
 *
 *   node tools/make-watermark.js
 *   node tools/make-watermark.js --id=mintact-001
 *
 * 注意：改了密钥或格式，旧水印会全部失效，程序会拒绝启动。
 */
const fs = require('node:fs')
const path = require('node:path')

const wm = require('../src/core/watermark')

const args = process.argv.slice(2)
const idArg = args.find((a) => a.startsWith('--id='))

const out = path.join(__dirname, '..', 'assets', 'watermark.dat')
const content = wm.create({ id: idArg ? idArg.split('=')[1] : undefined })

fs.writeFileSync(out, content, 'utf8')
console.log('已写入', out)
console.log(content.trim())

const check = wm.verify()
console.log('\n自检:', check.ok ? '通过' : `失败（${check.reason}）`)
process.exit(check.ok ? 0 : 1)
