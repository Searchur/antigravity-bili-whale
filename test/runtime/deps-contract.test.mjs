/**
 * `deps --json` 输出契约测试：每个检测项都携带稳定 key，供控制台卡片与 selftest 按 key 匹配。
 */
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'

const KNOWN_KEYS = ['bili-login', 'ffmpeg', 'node', 'node-bin', 'data-dir', 'rate', 'night', 'traffic']
// rate 所在的探测块出错时会被静默跳过，因此不强制要求出现
const REQUIRED_KEYS = KNOWN_KEYS.filter(key => key !== 'rate')

test('deps --json tags every item with a known stable key and omits account when not logged in', t => {
  const whaleHome = fs.mkdtempSync(path.join(os.tmpdir(), 'ag-whale-deps-contract-'))
  t.after(() => fs.rmSync(whaleHome, { recursive: true, force: true }))
  const wrapper = path.join(whaleHome, 'offline-deps.mjs')
  fs.writeFileSync(wrapper, `
    globalThis.fetch = async () => { throw new Error('Network disabled in test') }
    await import(${JSON.stringify(new URL('../../src/cli/commands/deps.mjs', import.meta.url).href)})
  `)

  const result = spawnSync(process.execPath, [wrapper, '--json'], {
    encoding: 'utf8',
    timeout: 60_000,
    windowsHide: true,
    env: { ...process.env, BILI_WHALE_HOME: whaleHome, BILI_WHALE_CONFIG: path.join(whaleHome, 'config.json') },
  })
  assert.equal(result.error, undefined)
  assert.ok([0, 3].includes(result.status), `unexpected exit ${result.status}: ${result.stderr}`)

  const { items } = JSON.parse(result.stdout)
  assert.ok(Array.isArray(items))
  for (const item of items) {
    assert.equal(typeof item.key, 'string')
    assert.ok(KNOWN_KEYS.includes(item.key), `unknown deps key: ${item.key}`)
  }
  const keys = new Set(items.map(item => item.key))
  for (const key of REQUIRED_KEYS) assert.ok(keys.has(key), `missing deps key: ${key}`)

  const login = items.find(item => item.key === 'bili-login')
  assert.equal(login.ok, false)
  assert.equal(Object.hasOwn(login, 'account'), false)
})

test('a navigation-only -352 defers login verification instead of asking for a new QR login', t => {
  const whaleHome = fs.mkdtempSync(path.join(os.tmpdir(), 'ag-whale-deps-nav-'))
  t.after(() => fs.rmSync(whaleHome, { recursive: true, force: true }))
  const configFile = path.join(whaleHome, 'config.json')
  fs.writeFileSync(configFile, JSON.stringify({ risk: { minGapMs: 0 } }))
  fs.writeFileSync(path.join(whaleHome, 'credentials.json'), JSON.stringify({ sessdata: 'fixture-deps-session', bili_jct: 'a'.repeat(32) }))
  const wrapper = path.join(whaleHome, 'nav-limited-deps.mjs')
  fs.writeFileSync(wrapper, `
    globalThis.fetch = async input => {
      if (new URL(input).pathname === '/x/web-interface/nav') return Response.json({ code: -352 })
      throw new Error('Network disabled in test')
    }
    await import(${JSON.stringify(new URL('../../src/cli/commands/deps.mjs', import.meta.url).href)})
  `)
  // 第一次由网络返回 -352，第二次命中导航接口冷却；两次结论应一致。
  for (let round = 0; round < 2; round++) {
    const result = spawnSync(process.execPath, [wrapper, '--json'], {
      encoding: 'utf8', timeout: 60_000, windowsHide: true,
      env: { ...process.env, BILI_WHALE_HOME: whaleHome, BILI_WHALE_CONFIG: configFile },
    })
    assert.equal(result.error, undefined)
    const { items } = JSON.parse(result.stdout)
    const login = items.find(item => item.key === 'bili-login')
    const traffic = items.find(item => item.key === 'traffic')
    assert.equal(login.paused, true, `round ${round}: ${login.detail}`)
    assert.match(login.detail, /导航接口触发平台风控/)
    assert.doesNotMatch(login.detail + login.fix, /重新扫码登录|全局请求保护已暂停/)
    assert.equal(traffic.ok, true, `round ${round}: ${traffic.detail}`)
  }
})
