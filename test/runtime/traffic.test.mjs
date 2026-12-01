/**
 * B 站请求保护回归测试：验证限流冷却、人工暂停与跨进程状态读取。
 */
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { createTrafficGuard, RISK_DEFAULTS } from '../../src/bili/traffic.mjs'

const start = Date.UTC(2026, 10, 28, 5)
const headers = { cookie: 'SESSDATA=fixture-whale' }
const loginUrl = 'https://api.bilibili.com/x/web-interface/nav'

function fixture(t, transport) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'whale-traffic-test-'))
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }))
  let time = start
  const advance = ms => { time += ms }
  const open = () => createTrafficGuard({
    directory, transport, now: () => time, sleep: async ms => advance(ms),
    settings: () => ({ ...RISK_DEFAULTS, minGapMs: 0, writeGapSec: 0 }),
  })
  return { open, advance }
}

test('10031 persists a cooldown and blocks other requests until Retry-After expires', async t => {
  const { open, advance } = fixture(t, async url => url === loginUrl
    ? Response.json({ code: 0 })
    : Response.json({ code: 10031 }, { headers: { 'Retry-After': '900' } }))
  await open().fetch('https://api.bilibili.com/x/v3/fav/resource/deal?csrf=fixture-secret', {
    method: 'POST', headers, body: 'rid=123',
  })

  const guard = open()
  await assert.rejects(guard.fetch(loginUrl, { headers }), {
    code: 'BILI_TRAFFIC_PAUSED', message: /【收藏视频】触发请求限流/,
  })
  const { cooldown, manual } = guard.pauseStatus(headers)
  assert.equal(cooldown.until, start + 900_000)
  assert.equal(cooldown.endpoint, '/x/v3/fav/resource/deal')
  assert.equal(cooldown.method, 'POST')
  assert.equal(cooldown.code, 10031)
  assert.equal(cooldown.summary, '触发请求限流')
  assert.equal(manual, null)
  advance(899_999)
  await assert.rejects(guard.fetch(loginUrl, { headers }), { code: 'BILI_TRAFFIC_PAUSED' })
  advance(1)
  assert.equal((await (await guard.fetch(loginUrl, { headers })).json()).code, 0)
  assert.equal(guard.pauseStatus(headers).cooldown, null)
})

test('12051 pauses the affected session until it is reviewed and manually resumed', async t => {
  const { open, advance } = fixture(t, async url => Response.json({ code: url === loginUrl ? 0 : 12051 }))
  await open().fetch('https://api.bilibili.com/x/v2/reply/add?w_rid=fixture-secret', {
    method: 'POST', headers, body: 'message=fixture',
  })

  advance(7_200_000)
  const guard = open()
  await assert.rejects(guard.fetch(loginUrl, { headers }), {
    code: 'BILI_TRAFFIC_PAUSED', message: /【发表评论或回复】触发重复评论限制/,
  })
  const otherHeaders = { cookie: 'SESSDATA=fixture-other' }
  assert.equal((await (await guard.fetch(loginUrl, { headers: otherHeaders })).json()).code, 0)
  assert.equal(guard.pauseStatus(otherHeaders).manual, null)
  const { manual, cooldown } = guard.pauseStatus(headers)
  assert.equal(manual.endpoint, '/x/v2/reply/add')
  assert.equal(manual.method, 'POST')
  assert.equal(manual.code, 12051)
  assert.equal(manual.summary, '触发重复评论限制')
  assert.equal(cooldown, null)

  await guard.resume(headers)
  assert.equal(open().pauseStatus(headers).manual, null)
  assert.equal((await (await open().fetch(loginUrl, { headers })).json()).code, 0)
})

const profileUrl = 'https://api.bilibili.com/x/space/wbi/acc/info?mid=1'
const popularUrl = 'https://api.bilibili.com/x/web-interface/popular'

test('-352 cools down only the affected endpoint and doubles within an hour of expiry', async t => {
  let profileCode = -352
  const { open, advance } = fixture(t, async url => Response.json({ code: url.startsWith(profileUrl) ? profileCode : 0 }))
  await open().fetch(profileUrl, { headers })

  const guard = open()
  await assert.rejects(guard.fetch(profileUrl, { headers }), {
    code: 'BILI_TRAFFIC_PAUSED', message: /【读取账号资料】触发接口风控，仅暂停该接口/,
  })
  assert.equal((await (await guard.fetch(loginUrl, { headers })).json()).code, 0)
  const status = guard.pauseStatus(headers)
  assert.equal(status.cooldown, null)
  assert.deepEqual(status.endpointCooldowns.map(item => [item.endpoint, item.code, item.until, item.label]),
    [['/x/space/wbi/acc/info', -352, start + 300_000, '读取账号资料']])
  // 后台调度只看全局冷却；带路径查询才会看到接口冷却。
  assert.equal(guard.pauseReason(headers), null)
  assert.match(guard.pauseReason(headers, '/x/space/wbi/acc/info'), /触发接口风控/)

  // 冷却结束不到 1 小时再次触发：时长翻倍。
  advance(300_000)
  await guard.fetch(profileUrl, { headers })
  assert.equal(guard.pauseStatus(headers).endpointCooldowns[0].until, start + 300_000 + 600_000)

  // 冷却结束满 1 小时后再次触发：重新从 5 分钟算起。
  advance(600_000 + 3_600_000)
  await guard.fetch(profileUrl, { headers })
  const restartedAt = start + 300_000 + 600_000 + 3_600_000
  assert.equal(guard.pauseStatus(headers).endpointCooldowns[0].until, restartedAt + 300_000)

  // 冷却到期后该接口成功一次即移除记录。
  advance(300_000)
  profileCode = 0
  assert.equal((await (await guard.fetch(profileUrl, { headers })).json()).code, 0)
  assert.deepEqual(guard.pauseStatus(headers).endpointCooldowns, [])
  assert.equal(guard.status().endpointCooldowns, undefined)
})

test('IP-level limits stay global and any success after expiry resets the global streak', async t => {
  const { open, advance } = fixture(t, async url => url === popularUrl
    ? Response.json({ code: -412 })
    : Response.json({ code: 0 }))
  await open().fetch(popularUrl, { headers })
  const guard = open()
  await assert.rejects(guard.fetch(loginUrl, { headers }), { code: 'BILI_TRAFFIC_PAUSED', message: /触发请求限流/ })
  assert.equal(guard.pauseStatus(headers).cooldown.until, start + 300_000)

  advance(300_000)
  assert.equal((await (await guard.fetch(loginUrl, { headers })).json()).code, 0)
  assert.equal(guard.status().streak, 0)
  await guard.fetch(popularUrl, { headers })
  assert.equal(guard.pauseStatus(headers).cooldown.until, start + 600_000)
})

test('HTTP 412 with -352 is still treated as a global limit', async t => {
  const { open } = fixture(t, async () => Response.json({ code: -352 }, { status: 412 }))
  await open().fetch(profileUrl, { headers })
  const status = open().pauseStatus(headers)
  assert.equal(status.cooldown.code, -352)
  assert.deepEqual(status.endpointCooldowns, [])
})

test('request reservations add up to 50% random jitter on top of the minimum gap', async t => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'whale-traffic-jitter-'))
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }))
  let time = start
  const gaps = []
  for (const [random, minGapMs] of [[0, 1000], [0.5, 1000], [1, 1000], [0.7, 0]]) {
    const guard = createTrafficGuard({
      directory, transport: async () => Response.json({ code: 0 }), now: () => time, sleep: async ms => { time += ms },
      random: () => random, settings: () => ({ ...RISK_DEFAULTS, minGapMs, writeGapSec: 0 }),
    })
    time = Math.max(time, guard.status().nextAt ?? 0)
    const slot = time
    await guard.fetch(loginUrl + '?n=' + gaps.length, { headers })
    gaps.push(guard.status().nextAt - slot)
  }
  assert.deepEqual(gaps, [1000, 1250, 1500, 0])
})

test('a registered read-only POST counts as a read and is not deduplicated as a write', async t => {
  const seen = []
  const { open } = fixture(t, async (_url, options) => { seen.push('readOnly' in options); return Response.json({ code: 0 }) })
  const ticketUrl = 'https://api.bilibili.com/bapis/bilibili.api.ticket.v1.Ticket/GenWebTicket?key_id=ec02'
  const guard = open()
  await guard.fetch(ticketUrl, { method: 'POST', headers, readOnly: true })
  await guard.fetch(ticketUrl, { method: 'POST', headers, readOnly: true })
  const state = guard.status()
  const [account] = Object.values(state.accounts)
  assert.deepEqual([account.readDay, account.writeDay, Object.keys(state.operations).length], [2, 0, 0])
  assert.equal(account.lastWrite, undefined)
  assert.deepEqual(seen, [false, false])
})

test('streaks reset only on genuine success, including a complete XML body', async t => {
  const danmakuUrl = 'https://comment.bilibili.com/42.xml'
  let mode = 'limit'
  const { open, advance } = fixture(t, async url => {
    if (mode === 'limit') return Response.json({ code: url === danmakuUrl ? -352 : -412 })
    if (mode === 'error') return Response.json({ code: 0 }, { status: 503 })
    if (mode === 'interrupted') {
      const body = new ReadableStream({ pull: controller => controller.error(Error('连接中断')) })
      return new Response(body, { headers: { 'content-type': 'text/xml' } })
    }
    return new Response('<i></i>', { headers: { 'content-type': 'text/xml' } })
  })
  const guard = open()
  await guard.fetch(danmakuUrl, { headers, responseType: 'xml' })
  await guard.fetch(popularUrl, { headers })
  assert.equal(guard.status().streak, 1)
  assert.equal(guard.status().endpointCooldowns['/42.xml'].streak, 1)

  // 冷却到期后，503 响应体里的 code: 0 不算成功，连续次数保持。
  advance(300_000)
  mode = 'error'
  await guard.fetch(danmakuUrl, { headers, responseType: 'xml' })
  await guard.fetch(loginUrl, { headers })
  assert.equal(guard.status().streak, 1)
  assert.equal(guard.status().endpointCooldowns['/42.xml'].streak, 1)

  // 响应头成功但正文中断，同样不算成功。
  mode = 'interrupted'
  const interrupted = await guard.fetch(danmakuUrl, { headers, responseType: 'xml' })
  assert.equal(interrupted.status, 200)
  await assert.rejects(interrupted.arrayBuffer(), /连接中断/)
  assert.equal(guard.status().streak, 1)
  assert.equal(guard.status().endpointCooldowns['/42.xml'].streak, 1)

  // 弹幕 XML 成功读取后，接口冷却与全局连续次数都清零。
  mode = 'ok'
  const complete = await guard.fetch(danmakuUrl, { headers, responseType: 'xml' })
  assert.equal(await complete.text(), '<i></i>')
  assert.equal(guard.status().streak, 0)
  assert.equal(guard.status().endpointCooldowns, undefined)
})

test('an ordinary XML response is returned before its body completes', { timeout: 2000 }, async t => {
  let finishBody
  const body = new ReadableStream({ start: controller => {
    finishBody = () => {
      controller.enqueue(new TextEncoder().encode('<i></i>'))
      controller.close()
    }
  } })
  const { open } = fixture(t, async () => new Response(body, { headers: { 'content-type': 'text/xml' } }))
  const response = await open().fetch('https://comment.bilibili.com/42.xml', { responseType: 'xml' })
  finishBody()
  assert.equal(await response.text(), '<i></i>')
})

test('a late XML body cannot clear a newer global cooldown', async t => {
  const danmakuUrl = 'https://comment.bilibili.com/42.xml'
  const bodyStarted = Promise.withResolvers()
  const bodyFinished = Promise.withResolvers()
  const { open, advance } = fixture(t, async url => {
    if (url !== danmakuUrl) return Response.json({ code: -412 })
    const body = new ReadableStream({ async pull(controller) {
      bodyStarted.resolve()
      await bodyFinished.promise
      controller.enqueue(new TextEncoder().encode('<i></i>'))
      controller.close()
    } })
    return new Response(body, { headers: { 'content-type': 'text/xml' } })
  })

  const guard = open()
  await guard.fetch(popularUrl)
  advance(300_000)
  const response = guard.fetch(danmakuUrl, { responseType: 'xml' })
  await bodyStarted.promise
  try {
    // 模拟前一个进程的派发租约已过期，允许另一个请求触发新的冷却。
    advance(35_000)
    await open().fetch(popularUrl)
    advance(600_000)
  } finally {
    bodyFinished.resolve()
  }
  assert.equal(await (await response).text(), '<i></i>')
  assert.equal(guard.status().streak, 2)
})

test('a delayed dispatch keeps the jittered gap before the next request', async t => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'whale-traffic-delay-'))
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }))
  let time = start
  let lateness = 500
  const sent = []
  const guard = createTrafficGuard({
    directory, now: () => time, random: () => 1,
    // 第一次等待额外拖延 500 毫秒，模拟前一个请求晚于预留时间槽发出。
    sleep: async ms => { time += ms + lateness; lateness = 0 },
    settings: () => ({ ...RISK_DEFAULTS, minGapMs: 1000, writeGapSec: 0 }),
    transport: async () => { sent.push(time); return Response.json({ code: 0 }) },
  })
  await guard.fetch(loginUrl + '?n=1', { headers })
  await guard.fetch(loginUrl + '?n=2', { headers })
  assert.deepEqual([sent[0] - start, sent[1] - sent[0]], [500, 1500])
})

test('a delayed write transaction starts the jittered gap at the actual send', async t => {
  for (const writeFails of [false, true]) {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'whale-traffic-write-delay-'))
    t.after(() => fs.rmSync(directory, { recursive: true, force: true }))
    let time = start
    const sent = []
    const guard = createTrafficGuard({
      directory, now: () => time, random: () => 1, sleep: async ms => { time += ms },
      settings: () => ({ ...RISK_DEFAULTS, minGapMs: 1000 }),
      transport: async (_url, options) => {
        sent.push(time)
        if (writeFails && options.method === 'POST') throw Error('连接中断')
        return Response.json({ code: 0 })
      },
    })
    const write = guard.fetch('https://api.bilibili.com/x/v2/reply/add', {
      method: 'POST', headers, body: 'message=fixture',
      dispatch: async invoke => {
        time += 5000
        return invoke()
      },
    })
    if (writeFails) await assert.rejects(write, /发送结果不确定/)
    else await write
    await guard.fetch(loginUrl, { headers })
    assert.deepEqual([sent[0] - start, sent[1] - sent[0]], [5000, 1500])
  }
})
