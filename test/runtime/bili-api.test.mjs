/**
 * B 站公共请求层契约测试，使用隔离目录和模拟传输验证解析、缓存及保护状态。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createHash } from 'node:crypto'

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'whale-bili-contract-'))
process.env.BILI_WHALE_HOME = home
process.env.BILI_WHALE_CONFIG = path.join(home, 'config.json')
fs.writeFileSync(process.env.BILI_WHALE_CONFIG, JSON.stringify({ risk: { minGapMs: 0, writeGapSec: 0, dmGapSec: 0 } }))
delete process.env.BILI_NO_CACHE
delete process.env.BILI_TRAFFIC_TEST
const { apiGet, biliJson, requestBili, searchFeedVideos } = await import('../../src/bili/api.mjs')
const { createTrafficGuard } = await import('../../src/bili/traffic.mjs')
const { dataPathsFor } = await import('../../src/core/paths.mjs')

test('common Bili JSON keeps unsafe numeric identifiers exact', async t => {
  t.mock.method(globalThis, 'fetch', async () => new Response(
    '{"code":0,"data":{"id":9007199254740993}}',
    { headers: { 'content-type': 'application/json' } },
  ))
  const reply = await apiGet('https://api.bilibili.com/x/web-interface/nav', {}, { noCache: true })
  assert.equal(reply.data.id, '9007199254740993')
})

test('both legacy cooldown locations block guarded requests and preserve the last trigger', async () => {
  const directory = path.join(home, 'cooldowns')
  const paths = dataPathsFor(directory)
  const now = Date.now()
  fs.mkdirSync(path.dirname(paths.apiBan), { recursive: true })
  fs.writeFileSync(paths.legacyApiBan, JSON.stringify({ until: now + 60_000, endpoint: '/first' }))
  fs.writeFileSync(paths.apiBan, JSON.stringify({ until: now + 90_000, endpoint: '/second', why: 'fixture' }))
  const transport = async () => { throw Error('暂停期间不应触发传输') }
  const guard = createTrafficGuard({
    directory, now: () => now, transport,
  })
  assert.equal(guard.pauseStatus({}).cooldown.until, now + 90_000)
  assert.equal(guard.pauseStatus({}).cooldown.endpoint, '/second')
  await assert.rejects(guard.fetch('https://api.bilibili.com/x/web-interface/nav'), { code: 'BILI_TRAFFIC_PAUSED' })
  process.env.BILI_NO_CACHE = '1'
  try {
    await assert.rejects(requestBili('nav', { noCache: true, directory, transport }), { code: 'BILI_TRAFFIC_PAUSED' })
  } finally {
    delete process.env.BILI_NO_CACHE
  }
})

test('navigation cache isolates accounts and fresh verification bypasses hits', async () => {
  const directory = path.join(home, 'identity')
  let reads = 0
  const transport = async (_url, { headers }) => {
    const mid = headers.cookie === 'SESSDATA=fixture-a' ? 1 : 2
    return Response.json({ code: 0, data: { mid, version: ++reads } })
  }
  const options = { directory, transport, headers: { cookie: 'SESSDATA=fixture-a' } }
  const a = await requestBili('nav', options)
  const b = await requestBili('nav', { ...options, headers: { cookie: 'SESSDATA=fixture-b' } })
  const cached = await requestBili('nav', options)
  const fresh = await requestBili('nav', { ...options, noCache: true })
  assert.deepEqual([a.data.mid, b.data.mid, cached.source, fresh.data.version], [1, 2, 'cache', 3])
})

test('recommendation search cache isolates login sessions and respects the read cache switch', async () => {
  let calls = 0
  const criteria = { keyword: '测试推荐', order: 'pubdate', days: 7, account: '42' }
  const options = {
    directory: path.join(home, 'feed-cache'), headers: { cookie: 'SESSDATA=fixture-search-a' },
    keys: {
      img_url: '/aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa.png',
      sub_url: '/bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb.png',
    },
    transport: async url => {
      const { searchParams } = new URL(url)
      assert.equal(searchParams.get('keyword'), criteria.keyword)
      assert.equal(Number(searchParams.get('pubtime_end_s')) - Number(searchParams.get('pubtime_begin_s')), 7 * 86400)
      return Response.json({ code: 0, data: { version: ++calls } })
    },
  }
  assert.equal((await searchFeedVideos(criteria, options)).data.version, 1)
  assert.equal((await searchFeedVideos(criteria, options)).data.version, 1)
  assert.equal((await searchFeedVideos(criteria, { ...options, headers: { cookie: 'SESSDATA=fixture-search-b' } })).data.version, 2)
  process.env.BILI_NO_CACHE = '1'
  try { assert.equal((await searchFeedVideos(criteria, options)).data.version, 3) }
  finally { delete process.env.BILI_NO_CACHE }
  assert.equal((await searchFeedVideos(criteria, options)).data.version, 1)
})

test('metadata fallback preserves ordinary cooldown but exposes a simultaneous manual pause', async () => {
  for (const code of [10031, 12051]) {
    const directory = path.join(home, 'metadata-' + code)
    const headers = { cookie: 'SESSDATA=fixture-metadata' }
    const options = {
      directory, headers, ttlMs: 0, query: { aid: '9007199254740993' },
      keys: {
        img_url: '/aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa.png',
        sub_url: '/bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb.png',
      },
    }
    await requestBili('view', { ...options, transport: async () => Response.json({ code: 0, data: { title: '测试视频' } }) })
    const limited = await requestBili('view', { ...options,
      transport: async () => Response.json({ code }, { status: 429 }),
    })
    const { cooldown, manual } = createTrafficGuard({ directory }).pauseStatus(headers)
    assert.equal(cooldown.code, code)
    assert.equal(cooldown.label, '读取视频资料')
    if (code === 10031) {
      assert.equal(limited.source, 'stale')
      assert.equal(manual, null)
    } else {
      assert.equal(limited.ok, false)
      assert.equal(limited.kind, 'manual')
      assert.equal(limited.code, 12051)
      assert.equal(manual.code, 12051)
    }
  }
})

test('WBI preparation reports the navigation pause and never dispatches the signed lookup', async () => {
  const calls = []
  await assert.rejects(requestBili('search', {
    directory: path.join(home, 'signing-pause'), query: { keyword: '隔离夹具' },
    transport: async url => {
      calls.push(new URL(url).pathname)
      return Response.json({ code: 12051 })
    },
  }), error => error.code === 'BILI_TRAFFIC_PAUSED' && error.pause?.manual?.operation === 'nav')
  assert.deepEqual(calls, ['/x/web-interface/nav'])
})

test('transport failures classify timeouts without exposing the original exception', async () => {
  await assert.rejects(requestBili('nav', {
    directory: path.join(home, 'transport-error'),
    transport: async () => { throw new DOMException('SESSDATA=fixture-secret', 'TimeoutError') },
  }), error => {
    assert.equal(error.kind, 'timeout')
    assert.equal(error.code, 'BILI_REQUEST_TIMEOUT')
    assert.doesNotMatch(error.stack, /fixture-secret/)
    assert.equal(error.cause, undefined)
    return true
  })
})

test('a JSON platform error is surfaced on an XML endpoint', async () => {
  const directory = path.join(home, 'danmaku')
  const options = { directory, query: { cid: '9007199254740993' } }
  const normal = await requestBili('danmaku', { ...options,
    transport: async () => new Response('<i></i>', { headers: { 'content-type': 'text/xml' } }),
  })
  assert.equal(normal.ok, true)
  assert.equal(await normal.response.text(), '<i></i>')
  const limited = await requestBili('danmaku', { ...options,
    transport: async () => Response.json({ code: -352, message: '请求受限' }),
  })
  assert.equal(limited.ok, false)
  assert.equal(limited.kind, 'rate-limit')
  assert.equal(limited.code, -352)
  // -352 只冷却出事的接口路径，不形成全局冷却。
  const guard = createTrafficGuard({ directory })
  const status = guard.pauseStatus({})
  assert.equal(status.cooldown, null)
  assert.deepEqual(status.endpointCooldowns.map(item => [item.endpoint, item.code, item.label, item.scope]),
    [['/9007199254740993.xml', -352, '读取弹幕', 'endpoint']])
  assert.equal(guard.pauseStatus({}, '/9007199254740993.xml').cooldown.code, -352)
  await assert.rejects(requestBili('danmaku', { ...options,
    transport: async () => { throw Error('冷却中的接口不应发出请求') },
  }), { code: 'BILI_TRAFFIC_PAUSED', message: /【读取弹幕】触发接口风控/ })
  const other = await requestBili('nav', { directory, noCache: true, transport: async () => Response.json({ code: 0, data: {} }) })
  assert.equal(other.ok, true)
})

test('a non-successful HTTP response never provides playback data to JSON callers', async () => {
  const result = await biliJson('playUrl', {
    directory: path.join(home, 'playback-error'), query: { bvid: 'BV1fixture' },
    keys: {
      img_url: '/aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa.png',
      sub_url: '/bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb.png',
    },
    transport: async () => Response.json({ code: 0, data: { durl: [{ url: 'https://invalid.example/fixture' }] } }, { status: 503 }),
  })
  assert.equal(result.code, -1)
  assert.equal(result.data, undefined)
})

test('HTTP 503 with a success payload remains unconfirmed and cannot repeat', async () => {
  const directory = path.join(home, 'uncertain')
  let dispatched = 0
  const headers = { cookie: 'SESSDATA=fixture-write' }
  const options = {
    directory, headers, keys: null, body: new URLSearchParams({ oid: '9007199254740993', message: '测试' }),
    transport: async () => { dispatched++; return Response.json({ code: 0, message: 'fixture-write' }, { status: 503 }) },
  }
  const result = await requestBili('addComment', options)
  assert.equal(result.ok, false)
  assert.equal(result.rejected, false)
  assert.doesNotMatch(result.message, /fixture-write/)
  const state = createTrafficGuard({ directory }).status()
  assert.deepEqual(Object.values(state.operations).map(item => item.status), ['unknown'])
  await assert.rejects(requestBili('addComment', options), { code: 'BILI_TRAFFIC_PAUSED' })
  assert.equal(dispatched, 1)
})

const wbiKeys = {
  img_url: 'https://i0.hdslb.com/bfs/wbi/' + 'a'.repeat(32) + '.png',
  sub_url: 'https://i0.hdslb.com/bfs/wbi/' + 'b'.repeat(32) + '.png',
}

test('a navigation-only -352 does not block signed requests or the unsigned dynamic fallback', async () => {
  const directory = path.join(home, 'nav-scoped')
  const headers = { cookie: 'SESSDATA=fixture-nav-scoped' }
  const calls = []
  let navCode = 0
  const transport = async url => {
    const u = new URL(url)
    calls.push([u.pathname, u.searchParams.has('w_rid')])
    if (u.pathname === '/x/web-interface/nav') return Response.json({ code: navCode, data: { isLogin: true, wbi_img: wbiKeys } })
    return Response.json({ code: 0, data: { result: [] } })
  }
  // 先缓存一份导航响应，再让导航接口单独触发 -352。
  assert.equal((await requestBili('nav', { directory, headers, transport })).ok, true)
  navCode = -352
  assert.equal((await requestBili('nav', { directory, headers, transport, noCache: true })).code, -352)
  assert.equal(createTrafficGuard({ directory }).pauseStatus(headers).cooldown, null)

  calls.length = 0
  const search = await requestBili('search', { directory, headers, transport, query: { search_type: 'video', keyword: '测试' } })
  assert.equal(search.ok, true)
  assert.deepEqual(calls, [['/x/web-interface/wbi/search/type', true]])

  // 没有可用导航缓存时，动态详情走原有的无签名路径。
  calls.length = 0
  const detail = await requestBili('dynamicDetail', { directory, headers: { cookie: 'SESSDATA=fixture-nav-other' }, transport,
    query: { id: '1', features: 'itemOpusStyle' } })
  assert.equal(detail.ok, true)
  assert.deepEqual(calls, [['/x/polymer/web-dynamic/v1/detail', false]])
})

test('the first navigation -352 does not block the signed request that triggered it', async () => {
  const directory = path.join(home, 'nav-first-hit')
  const calls = []
  const transport = async url => {
    const u = new URL(url)
    calls.push(u.pathname)
    if (u.pathname === '/x/web-interface/nav') return Response.json({ code: -352 })
    return Response.json({ code: 0, data: {} })
  }
  const detail = await requestBili('dynamicDetail', { directory, transport, query: { id: '1', features: 'itemOpusStyle' } })
  assert.equal(detail.ok, true)
  assert.deepEqual(calls, ['/x/web-interface/nav', '/x/polymer/web-dynamic/v1/detail'])
})

test('WBI preparation preserves the global pause when the navigation cooldown lasts longer', async () => {
  const directory = path.join(home, 'nav-and-global')
  const calls = []
  const transport = async input => {
    const pathname = new URL(input).pathname
    calls.push(pathname)
    return pathname === '/x/web-interface/nav'
      ? Response.json({ code: -352 }, { headers: { 'retry-after': '600' } })
      : Response.json({ code: -412 })
  }
  await requestBili('nav', { directory, transport })
  await requestBili('popular', { directory, transport })
  const guard = createTrafficGuard({ directory })
  assert.equal(guard.pauseStatus({}, '/x/web-interface/nav').cooldown.scope, 'endpoint')
  await assert.rejects(requestBili('search', { directory, transport, query: { keyword: '测试' } }),
    error => error.code === 'BILI_TRAFFIC_PAUSED' && error.pause?.cooldown?.operation === 'popular')
  assert.deepEqual(calls, ['/x/web-interface/nav', '/x/web-interface/popular'])
})

test('WBI preparation does not fetch navigation keys for a cooling target endpoint', async () => {
  const directory = path.join(home, 'target-scoped')
  const query = { keyword: '测试' }
  await requestBili('search', { directory, keys: wbiKeys, query,
    transport: async () => Response.json({ code: -352 }) })
  const calls = []
  const transport = async url => {
    calls.push(url)
    return Response.json({ code: 0, data: { wbi_img: wbiKeys } })
  }
  await assert.rejects(requestBili('search', { directory, transport, query }),
    error => error.code === 'BILI_TRAFFIC_PAUSED' && error.pause?.cooldown?.operation === 'search')
  assert.deepEqual(calls, [])
})

test('refreshing only device cookies keeps metadata cache hits for the same account', async () => {
  const directory = path.join(home, 'ticket-cache')
  const options = { directory, query: { bvid: 'BV1fixture' }, keys: wbiKeys }
  const before = { cookie: 'SESSDATA=fixture-ticket; buvid4=old; bili_ticket=old.ticket.value' }
  const after = { cookie: 'SESSDATA=fixture-ticket; buvid4=new; bili_ticket=new.ticket.value' }
  await requestBili('view', { ...options, headers: before, transport: async () => Response.json({ code: 0, data: { title: '缓存视频' } }) })
  const hit = await requestBili('view', { ...options, headers: after, transport: async () => { throw Error('换票后应命中缓存') } })
  assert.deepEqual([hit.source, hit.data.title], ['cache', '缓存视频'])
  const other = await requestBili('view', { ...options, headers: { cookie: 'SESSDATA=fixture-other-account' },
    transport: async () => Response.json({ code: 0, data: { title: '另一个账号' } }) })
  assert.equal(other.data.title, '另一个账号')
})

test('an upgrade keeps existing metadata and recommendation caches available during cooldown', async () => {
  const directory = path.join(home, 'cache-upgrade')
  const { apiCache, feedSearchCache, traffic } = dataPathsFor(directory)
  const now = Date.now()
  const cookie = 'SESSDATA=fixture-upgrade; bili_jct=fixture-csrf'
  const query = { aid: '9007199254740993' }
  const search = { keyword: '测试推荐', order: 'pubdate', days: 7, account: '42' }
  const searchParams = { ...search, page: 1, search_type: 'video' }
  const writeLegacy = (file, id, params, payload) => {
    const sorted = [...new URLSearchParams(params)].sort(([a], [b]) => a.localeCompare(b))
    const key = 'v2:' + createHash('sha256').update(JSON.stringify([id, sorted, cookie, null])).digest('hex')
    fs.mkdirSync(path.dirname(file), { recursive: true })
    fs.writeFileSync(file, JSON.stringify({ [key]: { at: now - 1000, status: 200, payload } }))
  }
  writeLegacy(apiCache, 'view', query, { code: 0, data: query })
  writeLegacy(feedSearchCache, 'searchFeed', searchParams, { code: 0, data: { result: [] } })
  fs.mkdirSync(path.dirname(traffic), { recursive: true })
  fs.writeFileSync(traffic, JSON.stringify({ until: now + 60_000 }))

  const headers = { cookie: `${cookie}; buvid3=new-device; buvid4=device; bili_ticket=new.ticket.value` }
  const calls = []
  const transport = async url => { calls.push(url); throw Error('旧缓存可用时不应发出请求') }
  const options = { directory, transport, headers }
  const view = await requestBili('view', { ...options, query })
  assert.deepEqual([view.source, view.data], ['stale', query])
  assert.deepEqual(await searchFeedVideos(search, options), { code: 0, data: { result: [] } })
  for (const file of [apiCache, feedSearchCache]) {
    const entries = Object.entries(JSON.parse(fs.readFileSync(file, 'utf8')))
    assert.equal(entries.length, 1)
    assert.match(entries[0][0], /^v3:/)
    assert.equal(entries[0][1].at, now - 1000)
  }
  await assert.rejects(requestBili('view', { ...options, query, headers: { cookie: 'SESSDATA=other' } }),
    { code: 'BILI_TRAFFIC_PAUSED' })
  assert.deepEqual(calls, [])
})

test.after(() => fs.rmSync(home, { recursive: true, force: true }))
