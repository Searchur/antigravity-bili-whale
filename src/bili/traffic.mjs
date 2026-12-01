/**
 * B 站全局流量与防风控守卫：执行带抖动的最小请求间隔、全局与按接口的退避熔断、日预算限制与带保护 fetch 封装。
 */
import { diagnose } from '../core/diagnostics.mjs'
import { localDay } from '../core/local-date.mjs'
import { atomicWriteJson } from '../core/atomic-json.mjs'
import { exactJson } from '../core/json-exact.mjs'
import fs from 'node:fs'
import path from 'node:path'
import crypto from 'node:crypto'
import { setTimeout as delay } from 'node:timers/promises'
import { WHALE_HOME, configPath, dataPathsFor } from '../core/paths.mjs'
import { biliCode, isEndpointScoped, isExplicitRejection, isJsonContentType, isRateLimit, requiresManual } from './response.mjs'
import { biliOperationLabel } from './endpoints.mjs'
import { redactBiliMessage } from './cookie.mjs'

export const RISK_DEFAULTS = { minGapMs: 1500, readHourly: 600, readDaily: 3000, writeHourly: 12, writeDaily: 30, writeGapSec: 120, dmGapSec: 60 }
const digest = value => crypto.createHash('sha256').update(value).digest('hex')
const BASE_COOLDOWN_MS = 300000
const MAX_COOLDOWN_MS = 1800000
// 接口冷却结束满 1 小时后，再次触发时连续次数从零重新计算。
const ENDPOINT_STREAK_RESET_MS = 3600000
const cooldownMs = streak => Math.min(MAX_COOLDOWN_MS, BASE_COOLDOWN_MS * 2 ** (streak - 1))
const scopedOf = s => s.endpointCooldowns && typeof s.endpointCooldowns === 'object' && !Array.isArray(s.endpointCooldowns) ? s.endpointCooldowns : {}
export function riskSettings() {
  let cfg = {}
  try { cfg = JSON.parse(fs.readFileSync(configPath, 'utf8')).risk ?? {} } catch(e) { if(e.code!=='ENOENT'){diagnose('traffic-config-read',e);throw new TrafficError('请求保护配置无法读取，已停止网络请求')} }
  const result = { ...RISK_DEFAULTS }
  const GAP_KEYS = new Set(['dmGapSec', 'writeGapSec', 'minGapMs'])
  for (const key of Object.keys(result)) {
    const n = Number(cfg[key])
    if (Number.isFinite(n) && (n > 0 || GAP_KEYS.has(key))) result[key] = Math.max(0, Math.floor(n))
  }
  const inTest = Boolean(process.env.NODE_TEST_CONTEXT)
  result.minGapMs = Math.max(inTest ? 0 : 300, Number(result.minGapMs) || 0)
  result.writeGapSec = Math.max(inTest ? 0 : 5, Number(result.writeGapSec) || 0)
  result.dmGapSec = Math.max(0, Number(result.dmGapSec) || 0)
  return result
}
const isBili = u => u.hostname === 'bilibili.com' || u.hostname.endsWith('.bilibili.com')
export class TrafficError extends Error { constructor(message) { super(message); this.name = 'TrafficError'; this.code = 'BILI_TRAFFIC_PAUSED' } }

function describePause(item, kind = 'cooldown') {
  if (!item) return null
  let endpoint = item.endpoint
  if (typeof endpoint !== 'string') endpoint = null
  else if (/^https?:/i.test(endpoint)) {
    try { endpoint = new URL(endpoint).pathname } catch { endpoint = null }
  } else endpoint = endpoint.split(/[?#]/, 1)[0]
  const label = biliOperationLabel(item.operation, item.method, endpoint)
  const summary = kind === 'manual'
    ? item.code === 12051 ? '触发重复评论限制' : '触发登录或安全验证限制'
    : kind === 'endpoint' ? '触发接口风控，仅暂停该接口' : '触发请求限流'
  return { ...item, endpoint, ...(label ? { label } : {}),
    ...(kind === 'endpoint' ? { scope: 'endpoint' } : {}),
    summary,
    ...(item.reason ? { reason: redactBiliMessage(item.reason) } : {}) }
}

// 每个本地插件数据目录共用一份状态与进程锁，由 CLI 子进程与
// 后台守护共享；锁仅覆盖预留与更新，绝不覆盖网络 I/O。
export function createTrafficGuard({ directory, transport = (...a) => globalThis.fetch(...a), settings = riskSettings, now = Date.now, sleep = delay, random = Math.random } = {}) {
  const { traffic: stateFile, apiBan, legacyApiBan } = dataPathsFor(directory)
  const lockFile = stateFile + '.lock'
  function read() {
    try { const s = JSON.parse(fs.readFileSync(stateFile, 'utf8')); if (!s || typeof s !== 'object'||Array.isArray(s)||['until','nextAt','lastDispatch'].some(k=>s[k]!==undefined&&!Number.isFinite(s[k]))) throw Error('invalid state'); return s }
    catch (e) { if (e.code === 'ENOENT') return {}; throw new TrafficError('请求保护状态损坏，请检查 state/traffic.json；已停止网络请求') }
  }
  async function locked(fn) {
    fs.mkdirSync(path.dirname(stateFile), { recursive: true })
    const deadline = Date.now() + 10000
    let fd
    while (fd === undefined) {
      try { fd = fs.openSync(lockFile, 'wx'); fs.writeFileSync(fd, JSON.stringify({ pid: process.pid })) }
      catch (e) {
        if (e.code !== 'EEXIST') { if(fd!==undefined){try{fs.closeSync(fd);fs.unlinkSync(lockFile)}catch(cleanup){diagnose('traffic-lock-cleanup',cleanup)}}throw e }
        try {
          const age = Date.now() - fs.statSync(lockFile).mtimeMs
          let pid
          try { pid = JSON.parse(fs.readFileSync(lockFile, 'utf8')).pid } catch(e) { if(e.code!=='ENOENT')diagnose('traffic-lock-metadata',e) }
          let dead = false
          if (Number.isInteger(pid) && pid > 0) { try { process.kill(pid, 0) } catch (x) { dead = x.code === 'ESRCH' } }
          if (dead || (!pid && age > 10000)) { fs.unlinkSync(lockFile); continue }
        } catch(e) { if(e.code!=='ENOENT'){diagnose('traffic-lock-inspect',e);throw new TrafficError('请求保护锁无法检查，已停止网络请求')} }
        if (Date.now() >= deadline) throw new TrafficError('请求保护锁繁忙，本次停止；请稍后再试')
        await delay(25)
      }
    }
    try {
      const s = read(), result = fn(s)
      atomicWriteJson(stateFile, s, { mode: 0o600 })
      return result
    } finally {
      try { fs.closeSync(fd) } catch {}
      try { fs.unlinkSync(lockFile) } catch (e) { if (e?.code !== 'ENOENT') diagnose('traffic-lock-cleanup', e) }
    }
  }
  function readLegacyCooldown(file) {
    try {
      const legacy = JSON.parse(fs.readFileSync(file, 'utf8'))
      if (!legacy || typeof legacy !== 'object' || Array.isArray(legacy) || !Number.isFinite(Number(legacy.until ?? 0))) throw Error('invalid ban')
      return { until: Number(legacy.until ?? 0), endpoint: legacy.endpoint ?? null, reason: legacy.why ?? null }
    } catch (e) {
      if (e.code !== 'ENOENT') {
        diagnose('traffic-ban-read', e)
        throw new TrafficError('历史风控状态无法读取，已停止网络请求')
      }
      return null
    }
  }
  /** 全局冷却；传入接口路径时一并考虑该路径的接口冷却，取截止时间最晚的一项。 */
  function activeCooldown(s, pathname) {
    const current = {
      ...s.riskRequest,
      until: s.until ?? 0,
      endpoint: s.riskRequest?.endpoint ?? s.riskEndpoint ?? null,
      reason: s.reason ?? null,
    }
    const candidates = [current, readLegacyCooldown(apiBan), readLegacyCooldown(legacyApiBan)]
    const global = candidates.reduce((latest, item) =>
      item && item.until > (latest?.until ?? now()) ? item : latest, null)
    const scoped = pathname ? scopedOf(s)[pathname] : null
    if (scoped && Number(scoped.until) > Math.max(now(), Number(global?.until ?? 0))) return describePause(scoped, 'endpoint')
    return describePause(global)
  }
  function endpointCooldowns(s) {
    return Object.values(scopedOf(s)).filter(item => Number(item?.until) > now())
      .sort((a, b) => a.until - b.until).map(item => describePause(item, 'endpoint'))
  }
  function blocked(s, account, pathname) {
    const manual = describePause(s.manual?.[account], 'manual')
    if (manual) {
      const operation = manual.label ?? manual.endpoint ?? '未记录的操作'
      throw Object.assign(new TrafficError(`【${operation}】${manual.summary}，需要人工处理。处理后运行 traffic resume --go`), { pause: { manual, cooldown: null } })
    }
    const cooldown = activeCooldown(s, pathname)
    if (cooldown) {
      const operation = cooldown.label ?? cooldown.endpoint ?? '未记录的操作'
      throw Object.assign(new TrafficError(`【${operation}】${cooldown.summary}，${new Date(cooldown.until).toISOString()} 后再试（${cooldown.reason ?? '平台限制'}）`), { pause: { cooldown, manual: null } })
    }
  }
  function identity(headers) {
    const cookie = new Headers(headers).get('cookie') ?? ''
    return digest(((cookie.match(/(?:^|;)\s*SESSDATA=([^;]*)/i) ?? [])[1] ?? cookie) || 'anonymous')
  }
  async function fingerprint(url, body) {
    const ignored = /^(csrf|csrf_token|wts|w_rid|rnd|timestamp|msg\[timestamp\]|msg\[dev_id\])$/
    const raw = body instanceof URLSearchParams ? body.toString() : typeof body === 'string' ? body : null
    if (body instanceof FormData) {
      const parts=[]
      for (const [key,value] of body) if (!ignored.test(key)) parts.push([key,typeof value==='string'?value:digest(Buffer.from(await value.arrayBuffer()))])
      return digest(url.origin+url.pathname+JSON.stringify(parts.sort(([a],[b])=>a.localeCompare(b))))
    }
    if (raw === null) return digest(url.pathname + ':' + String(body))
    let value
    try { value = JSON.stringify(JSON.parse(raw), (k, v) => ignored.test(k) ? undefined : v) }
    catch { value = new URLSearchParams([...new URLSearchParams(raw)].filter(([k]) => !ignored.test(k)).sort(([a],[b]) => a.localeCompare(b))).toString() }
    return digest(url.origin + url.pathname + ':' + value)
  }
  async function guarded(input, options = {}) {
    const url = new URL(typeof input === 'string' || input instanceof URL ? input : input.url)
    if (!isBili(url)) return transport(input, options)
    const headers = options.headers ?? input.headers ?? {}, account = identity(headers)
    const method = String(options.method ?? input.method ?? 'GET').toUpperCase()
    // 登记为无外发副作用的 POST（如签发浏览器票据）按读取计数，不参与写入去重与写入间隔。
    const writing = options.readOnly !== true && !['GET','HEAD','OPTIONS'].includes(method)
    const body = options.body ?? (writing && input instanceof Request ? await input.clone().text() : undefined)
    const operation = writing ? await fingerprint(url, body) : null
    const id = operation ? account.slice(0,16) + ':' + operation : null
    const cfg = settings()
    let timestamp = now()
    const waitDeadline=timestamp+Math.min(180000,Math.max(0,Number(options.waitWriteMs)||0))
    const requestToken = crypto.randomUUID()
    let reservation
    for (;;) {
    timestamp=now()
    try { reservation = await locked(s => {
      blocked(s, account, url.pathname)
      s.accounts ??= {}; s.operations ??= {}
      const a = s.accounts[account] ??= {}
      const date = localDay(timestamp)
      if (a.date !== date) Object.assign(a, { date, readDay: 0, writeDay: 0 })
      if (!a.hourAt || timestamp - a.hourAt >= 3600000) Object.assign(a, { hourAt: timestamp, readHour: 0, writeHour: 0 })
      for (const [key, item] of Object.entries(s.operations)) if (item.status !== 'unknown' && item.status !== 'pending' && timestamp - item.at > 86400000) delete s.operations[key]
      if (writing) {
        if (s.operations[id]) throw new TrafficError(`相同操作已提交或结果待核查，禁止重复发送；操作 ID：${id}`)
        if (Object.keys(s.operations).length >= 2000) throw new TrafficError('发送记录已满，请先核查未确认操作')
        const gap = (url.pathname.endsWith('/send_msg') ? cfg.dmGapSec : cfg.writeGapSec) * 1000
        if (a.lastWrite && timestamp - a.lastWrite < gap && !url.pathname.endsWith('/reply/del')) throw Object.assign(new TrafficError('写操作冷却中，请稍后再发送'), { cooldownMs: a.lastWrite + gap - timestamp })
        if ((a.writeHour ?? 0) >= cfg.writeHourly || (a.writeDay ?? 0) >= cfg.writeDaily) throw new TrafficError('已达到本地写操作预算，本次不发送')
      } else if ((a.readHour ?? 0) >= cfg.readHourly || (a.readDay ?? 0) >= cfg.readDaily) throw new TrafficError('已达到本地读取预算，请等待预算窗口恢复')
      const slot = Math.max(timestamp, Number(s.nextAt ?? 0))
      if (slot - timestamp > 30000) throw new TrafficError('请求队列已满，本次停止')
      // 在最小间隔上附加最多 50% 的随机抖动，避免请求节奏过于规律。
      const jitter = Math.min(1, Math.max(0, Number(random()) || 0))
      const gapMs = cfg.minGapMs + Math.floor(jitter * cfg.minGapMs * 0.5)
      s.nextAt = slot + gapMs
      if (writing) { a.writeHour=(a.writeHour??0)+1; a.writeDay=(a.writeDay??0)+1; a.lastWrite=timestamp; s.operations[id]={at:timestamp,status:'pending',endpoint:url.pathname} }
      else { a.readHour=(a.readHour??0)+1; a.readDay=(a.readDay??0)+1 }
      return { slot, gapMs }
    })
      break
    } catch(e) {
      if(!e.cooldownMs || now()+e.cooldownMs>waitDeadline || !options.waitWriteMs) throw e
      await sleep(e.cooldownMs)
      options.signal?.throwIfAborted()
    }
    }
    let dispatchedAt
    let verifyRawBody = false
    const finishDispatch = s => {
      if (dispatchedAt !== undefined) s.lastDispatch = Math.max(Number(s.lastDispatch ?? 0), dispatchedAt)
      if (s.active?.token === requestToken) delete s.active
    }
    const startedAt=now(), timing={}
    let phase='queue'
    try {
      await sleep(Math.max(0, reservation.slot-now()))
      options.signal?.throwIfAborted()
      for (;;) {
        const wait = await locked(s => {
          blocked(s, account, url.pathname)
          if (s.active && Number(s.active.until)>now()) {
            let dead=false
            try { process.kill(s.active.pid,0) } catch(e) {dead=e.code==='ESRCH'}
            if(!dead) return 100
          }
          // 使用本次预留时算出的带抖动间隔，避免排队延迟把抖动吞掉、退回固定 minGapMs。
          const claimAt = now()
          const remaining = Math.max(0, Number(s.lastDispatch ?? 0) + reservation.gapMs - claimAt)
          if (remaining) return remaining
          s.lastDispatch = claimAt
          s.active = { token: requestToken, pid: process.pid, until: claimAt + 35000 }
          verifyRawBody = Boolean(s.streak || scopedOf(s)[url.pathname])
          return 0
        })
        if (!wait) break
        await sleep(wait)
        options.signal?.throwIfAborted()
      }
      const signal = options.signal ? AbortSignal.any([options.signal, AbortSignal.timeout(30000)]) : AbortSignal.timeout(30000)
      const {dispatch:lifeDispatch,waitWriteMs,operation,responseType,readOnly,...transportOptions}=options
      phase='transport';timing.queuedMs=now()-startedAt
      const invoke = () => {
        // 外发事务可能先等待进程锁，网络请求仍在事务回调内直接发出。
        dispatchedAt = now()
        return transport(input, { ...transportOptions, signal })
      }
      const response = await (lifeDispatch?lifeDispatch(invoke):invoke())
      timing.transportMs=now()-startedAt-timing.queuedMs
      phase='response-body'
      const jsonResponse = responseType === 'json' || isJsonContentType(response.headers?.get('content-type'))
      let payload, bodyError
      let rawVerified = false
      try {
        if (jsonResponse) {
          payload = await exactJson(response.clone())
        } else if (response.ok && verifyRawBody) {
          // 只有可能清除旧冷却记录时才验证正文读完，保留普通请求的流式响应。
          const rawBody = response.clone().body
          if (rawBody) {
            for await (const _chunk of rawBody) {}
          }
          rawVerified = true
        }
      } catch (error) {
        bodyError = String(error.code ?? error.name ?? 'error').replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 60)
        diagnose(jsonResponse ? 'traffic-response-json' : 'traffic-response-body', error)
      }
      timing.bodyMs=now()-startedAt-timing.queuedMs-timing.transportMs
      phase='state-commit'
      const code = biliCode(payload)
      const request = { endpoint: url.pathname, method, http: response.status, code,
        ...(operation ? { operation } : {}) }
      const risk = isRateLimit(response.status, code)
      const succeeded = response.ok && (jsonResponse ? code === 0 : rawVerified)
      const session = (new Headers(headers).get('cookie')?.match(/(?:^|;)\s*SESSDATA=([^;]+)/i) ?? [])[1]
      const authenticated = !!session && !['undefined','null'].includes(session)
      const manual = requiresManual(response.status, code, authenticated)
      const retry = response.headers?.get('retry-after')
      const retryMs = retry ? (/^\d+(\.\d+)?$/.test(retry) ? Number(retry)*1000 : Math.max(0, Date.parse(retry)-now())) : 0
      await locked(s => {
        finishDispatch(s)
        const waitMs = Number.isFinite(retryMs) ? retryMs : 0
        const reason = `HTTP ${request.http}，错误码 ${request.code ?? '未知'}`
        const scoped = scopedOf(s)
        // 清理早已失效的接口冷却，避免状态文件无限增长。
        for (const [key, item] of Object.entries(scoped)) if (now() - Number(item?.until ?? 0) >= ENDPOINT_STREAK_RESET_MS) delete scoped[key]
        if (risk && isEndpointScoped(response.status, code)) {
          const previous = scoped[url.pathname]
          const streak = Math.min(8, Number(previous?.streak ?? 0) + 1)
          scoped[url.pathname] = { ...request, streak, reason,
            until: Math.max(Number(previous?.until ?? 0), now() + Math.max(waitMs, cooldownMs(streak))) }
        } else if (risk) {
          s.streak = Math.min(8, Number(s.streak ?? 0)+1)
          s.until = Math.max(Number(s.until??0),now()+Math.max(waitMs,cooldownMs(s.streak)))
          s.reason = reason
          s.riskEndpoint = request.endpoint
          s.riskRequest = request
        } else if (succeeded && dispatchedAt !== undefined) {
          // 只清除发送前已到期的冷却，避免延迟完成的请求清除更新的限流记录。
          if (dispatchedAt >= Number(s.until ?? 0)) s.streak = 0
          if (scoped[url.pathname] && dispatchedAt >= Number(scoped[url.pathname].until)) delete scoped[url.pathname]
        }
        if (Object.keys(scoped).length) s.endpointCooldowns = scoped
        else delete s.endpointCooldowns
        if (manual) {
          s.manual ??= {}
          s.manual[account] = { ...request, at: now() }
        }
        if (id && s.operations?.[id]) {
          if (response.ok && code === 0) s.operations[id].status = 'confirmed'
          else if (isExplicitRejection(response.status, code)) delete s.operations[id]
          else s.operations[id].status = 'unknown'
        }
        s.last = { at: now(), ...request, phase:bodyError?'response-body-error':'complete',...(bodyError?{errorCode:bodyError}:{}),elapsedMs:now()-startedAt,...timing }
      })
      return response
    } catch (e) {
      try {
        await locked(s => {
          s.last={at:now(),endpoint:url.pathname,method,phase,elapsedMs:now()-startedAt,...timing,errorCode:String(e.code??e.name??'error').replace(/[^a-zA-Z0-9_-]/g,'').slice(0,60)}
          finishDispatch(s)
          if (id) {
            if (dispatchedAt === undefined) delete s.operations[id]
            else if (s.operations[id]) s.operations[id].status = 'unknown'
          }
        })
      } catch (lockErr) { diagnose('traffic-catch-commit', lockErr) }
      if (dispatchedAt !== undefined && writing) throw new TrafficError(`发送结果不确定，已禁止自动重发。请回读核查；操作 ID：${id}`)
      throw e
    }
  }
  const inflight = new Map()
  // 不传接口路径时只检查全局冷却与人工暂停，后台调度据此决定是否整体停摆。
  const assertAvailable = (headers, pathname) => blocked(read(), identity(headers), pathname)
  return {
    fetch: (input, options={}) => {
      const url=new URL(typeof input==='string'||input instanceof URL ? input : input.url)
      if (!isBili(url) || String(options.method??input.method??'GET').toUpperCase()!=='GET' || options.signal) return guarded(input,options)
      const key=identity(options.headers??input.headers??{})+':'+url.href
      if(!inflight.has(key)) inflight.set(key,guarded(input,options).finally(()=>inflight.delete(key)))
      return inflight.get(key).then(r=>r.clone())
    },
    status: () => read(),
    pauseStatus: (headers, pathname) => {
      const state = read()
      return {
        cooldown: activeCooldown(state, pathname),
        manual: describePause(state.manual?.[identity(headers)], 'manual'),
        endpointCooldowns: endpointCooldowns(state),
      }
    },
    assertAvailable,
    pauseReason: (headers, pathname) => { try { assertAvailable(headers, pathname); return null } catch (error) { return error.message } },
    resume: headers => locked(s => { if (s.manual) delete s.manual[identity(headers)] }),
    resolve: (id, outcome) => locked(s => { if (!s.operations?.[id]) throw new TrafficError('找不到操作 ID'); if (outcome === 'not-sent') delete s.operations[id]; else if (outcome === 'confirmed') s.operations[id].status='confirmed'; else throw new TrafficError('outcome 必须是 confirmed 或 not-sent') }),
  }
}
let singleton
export function trafficGuard() { return singleton ??= createTrafficGuard({ directory: WHALE_HOME }) }
export function guardedFetch(input, options = {}) {
  // 测试夹具可显式替换 fetch 并退出保护；生产环境始终生效。
  // 设置 BILI_NO_CACHE 不会关闭全局流量与防风控保护。
  const { transport, directory, ...request } = options
  if (process.env.BILI_TRAFFIC_TEST === '1' && process.env.NODE_TEST_CONTEXT) {
    const { dispatch, operation, responseType, waitWriteMs, readOnly, ...transportOptions } = request
    const invoke = () => (transport ?? globalThis.fetch)(input, transportOptions)
    return dispatch ? dispatch(invoke) : invoke()
  }
  const guard = transport || directory ? createTrafficGuard({ directory: directory ?? WHALE_HOME, transport }) : trafficGuard()
  return guard.fetch(input, request)
}
