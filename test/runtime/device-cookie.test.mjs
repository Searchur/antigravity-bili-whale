/**
 * 设备 Cookie 回归测试：验证 buvid3、buvid4 与 bili_ticket 的获取、存储、合并、脱敏及登录和后台守护的自动补齐。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'whale-device-cookie-'))
process.env.BILI_WHALE_HOME = home
process.env.BILI_WHALE_CONFIG = path.join(home, 'config.json')
fs.writeFileSync(process.env.BILI_WHALE_CONFIG, JSON.stringify({ risk: { minGapMs: 0, writeGapSec: 0, dmGapSec: 0 } }))
delete process.env.BILI_TRAFFIC_TEST
const { readDevice, saveDevice, withDevice, deviceFileFor } = await import('../../src/bili/device-cookie.mjs')
const { ensureDevice, ensureTicket, refreshDeviceCookies, ticketSign, TICKET_REFRESH_MS } = await import('../../src/bili/device-refresh.mjs')
const { biliHeaders, loadCred, redactBiliMessage } = await import('../../src/bili/cookie.mjs')
const { dataPathsFor } = await import('../../src/core/data-paths.mjs')
const { createTrafficGuard } = await import('../../src/bili/traffic.mjs')
const { createApiHandlers } = await import('../../src/console/api-handlers.mjs')
const { startScheduler } = await import('../../src/daemon/scheduler.mjs')

const credentials = { sessdata: 'fixture-device-session-0001', bili_jct: 'a'.repeat(32) }
const b3 = 'D9656DA8-9BEF-F464-5B72-C4849AFD336379044infoc'
const b4 = 'F6E0FD4B-520C-1902-4F7B-E461D8D1F5AB79044-024072309-666onEZSnlHVPjoRp4kDYg=='
const ticket = 'eyJhbGciOiJIUzI1NiJ9.eyJleHAiOjF9.c2lnbmF0dXJl'

let seq = 0
function dir(t) {
  const directory = path.join(home, 'case-' + ++seq)
  fs.mkdirSync(directory, { recursive: true })
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }))
  return { directory, file: dataPathsFor(directory).deviceCookies }
}

test('device cookies are fetched once when missing and refetched after corruption', async t => {
  const { directory, file } = dir(t)
  const calls = []
  const transport = async url => { calls.push(new URL(url).pathname); return Response.json({ code: 0, data: { b_3: b3, b_4: b4 } }) }
  assert.equal((await ensureDevice({ directory, transport })).status, 'saved')
  assert.deepEqual(readDevice(file), { buvid3: b3, buvid4: b4 })
  assert.equal((await ensureDevice({ directory, transport })).status, 'present')
  assert.deepEqual(calls, ['/x/frontend/finger/spi'])

  fs.writeFileSync(file, '{broken')
  assert.deepEqual(readDevice(file), {})
  assert.equal((await ensureDevice({ directory, transport })).status, 'saved')
  assert.equal(calls.length, 2)
})

test('a platform rejection or unsafe value never writes device cookies', async t => {
  const { directory, file } = dir(t)
  assert.equal((await ensureDevice({ directory, transport: async () => Response.json({ code: -1 }) })).status, 'failed')
  assert.equal((await ensureDevice({ directory, transport: async () => Response.json({ code: 0, data: { b_3: 'x;evil=1', b_4: b4 } }) })).status, 'failed')
  assert.equal(fs.existsSync(file), false)
  saveDevice(file, { buvid3: b3, buvid4: 'bad\r\nvalue', bili_ticket: ticket })
  // 不带到期时间的票据与含注入字符的值都会被丢弃。
  assert.deepEqual(readDevice(file), { buvid3: b3 })
})

test('loadCred merges device cookies, prefers the credential buvid3 and skips an expired ticket', t => {
  const { directory, file } = dir(t)
  const credFile = path.join(directory, 'credentials.json')
  assert.equal(deviceFileFor(credFile), file)
  fs.writeFileSync(credFile, JSON.stringify({ ...credentials, buvid3: 'from-credentials' }))
  saveDevice(file, { buvid3: b3, buvid4: b4, bili_ticket: ticket, bili_ticket_expires: Date.now() + 86_400_000 })
  const merged = loadCred(credFile)
  assert.equal(merged.buvid3, 'from-credentials')
  assert.equal(merged.buvid4, b4)
  assert.equal(merged.bili_ticket, ticket)
  const cookie = biliHeaders(merged).cookie
  assert.match(cookie, /SESSDATA=fixture-device-session-0001/)
  assert.match(cookie, new RegExp('buvid4=' + b4.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')))
  assert.match(cookie, /bili_ticket=eyJ/)

  assert.equal(withDevice(credentials, { bili_ticket: ticket, bili_ticket_expires: 1000 }, 2000).bili_ticket, undefined)
  const redacted = redactBiliMessage(`buvid4=${b4}&bili_ticket=${ticket}`)
  assert.doesNotMatch(redacted, /F6E0FD4B|eyJhbGci/)
})

test('bili_ticket is signed with HMAC-SHA256, refreshed only near expiry and kept on failure', async t => {
  const { directory, file } = dir(t)
  assert.equal(ticketSign(1700000000), 'bb79f0d980ffbb51597aa1a3e8b55603025cc1322ac766f4c1a98852e6182514')
  const now = 1700000000_000
  const requests = []
  const transport = async (url, options) => {
    const u = new URL(url)
    requests.push({ path: u.pathname, method: options.method, query: Object.fromEntries(u.searchParams) })
    return Response.json({ code: 0, data: { ticket, created_at: 1700000000, ttl: 259200 } })
  }
  assert.equal((await ensureTicket({ directory, transport, now: () => now })).status, 'saved')
  assert.deepEqual(requests, [{
    path: '/bapis/bilibili.api.ticket.v1.Ticket/GenWebTicket', method: 'POST',
    query: { key_id: 'ec02', hexsign: ticketSign(1700000000), 'context[ts]': '1700000000', csrf: '' },
  }])
  assert.equal(readDevice(file).bili_ticket_expires, (1700000000 + 259200) * 1000)
  // 票据签发按读取计入预算，不留下写入去重记录。
  const state = createTrafficGuard({ directory }).status()
  assert.deepEqual(state.operations, {})

  const expires = readDevice(file).bili_ticket_expires
  assert.equal((await ensureTicket({ directory, transport, now: () => expires - TICKET_REFRESH_MS - 1 })).status, 'fresh')
  assert.equal(requests.length, 1)

  const failing = async () => Response.json({ code: 400, message: 'bad' })
  assert.equal((await ensureTicket({ directory, transport: failing, now: () => expires - 1000 })).status, 'failed')
  assert.equal(readDevice(file).bili_ticket, ticket)
})

test('refreshDeviceCookies reports each step and swallows transport errors', async t => {
  const { directory } = dir(t)
  const outcome = await refreshDeviceCookies({ directory, transport: async () => { throw Error('offline') } })
  assert.deepEqual(outcome, { device: 'error', ticket: 'error' })
})

test('the scheduler refreshes device cookies only when signed in and not globally paused', async t => {
  const { directory } = dir(t)
  const credentialsFile = path.join(directory, 'credentials.json')
  fs.writeFileSync(credentialsFile, JSON.stringify(credentials))
  const calls = []
  const deviceRefresh = async options => { calls.push(options.headers.cookie); return { device: 'saved', ticket: 'saved' } }
  const start = () => startScheduler({}, { whaleHome: directory, cwd: directory, biliMjs: 'unused', credentialsFile, deviceRefresh })

  const guard = createTrafficGuard({ directory, transport: async () => Response.json({ code: -412 }) })
  await guard.fetch('https://api.bilibili.com/x/web-interface/popular', { headers: { cookie: 'SESSDATA=' + credentials.sessdata } })
  let scheduler = start()
  try { assert.equal((await scheduler.refreshDevice()).status, 'skipped') } finally { scheduler.stop() }
  assert.deepEqual(calls, [])

  fs.rmSync(dataPathsFor(directory).traffic)
  saveDevice(dataPathsFor(directory).deviceCookies, { buvid4: b4 })
  scheduler = start()
  try { await scheduler.refreshDevice() } finally { scheduler.stop() }
  assert.equal(calls.length, 1)
  assert.match(calls[0], /SESSDATA=fixture-device-session-0001/)
  assert.match(calls[0], /buvid4=/)
})

test('a successful QR login triggers a background device refresh that cannot fail the login', async t => {
  for (const failing of [false, true]) {
    const { directory } = dir(t)
    const credFile = path.join(directory, 'credentials.json')
    const refreshed = Promise.withResolvers()
    const api = createApiHandlers({
      whaleHome: directory, cfgFile: path.join(directory, 'config.json'), credFile,
      personaFile: path.join(directory, 'persona.md'), ipcClient: async () => ({ running: false }),
      deviceRefresh: async options => {
        refreshed.resolve(options)
        if (failing) throw Error('spi offline')
        return { device: 'saved', ticket: 'saved' }
      },
      qrFetch: async url => {
        const u = String(url)
        if (u.includes('/qrcode/generate')) return Response.json({ code: 0, data: { url: 'https://passport.bilibili.com/login', qrcode_key: 'fixture' } })
        if (u.includes('/qrcode/poll')) return Response.json({ code: 0, data: { code: 0 } }, { headers: [
          ['set-cookie', `SESSDATA=${credentials.sessdata}; Path=/`], ['set-cookie', `bili_jct=${credentials.bili_jct}; Path=/`],
        ] })
        if (u.includes('/x/web-interface/nav')) return Response.json({ code: 0, data: { isLogin: true, mid: 12345, uname: 'fixture' } })
        throw Error('Unexpected fixture request: ' + u)
      },
    })
    t.after(() => api.dispose())
    const { id } = await api.qrStart()
    await new Promise(resolve => setTimeout(resolve, 2100))
    const state = await api.qrPoll(id)
    assert.equal(state.status, 'success')
    const options = await refreshed.promise
    assert.match(options.headers.cookie, /SESSDATA=fixture-device-session-0001/)
    assert.equal(fs.existsSync(credFile), true)
  }
})

test.after(() => fs.rmSync(home, { recursive: true, force: true }))
