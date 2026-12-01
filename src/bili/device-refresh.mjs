/**
 * B 站设备 Cookie 获取与刷新：缺少 buvid3、buvid4 时请求设备标识接口，bili_ticket 临近到期时重新签发；失败只记诊断不阻断主流程。
 */
import crypto from 'node:crypto'
import { diagnose } from '../core/diagnostics.mjs'
import { dataPathsFor } from '../core/data-paths.mjs'
import { WHALE_HOME } from '../core/paths.mjs'
import { requestBili } from './api.mjs'
import { biliHeaders } from './cookie.mjs'
import { readDevice, saveDevice } from './device-cookie.mjs'

// 网页端签发 bili_ticket 的公开参数，见 docs/bilibili-api.md 的 genWebTicket 一行。
const TICKET_HMAC_KEY = 'XgwSnGZ1p'
const TICKET_KEY_ID = 'ec02'
/** 距离到期不足 12 小时才刷新。 */
export const TICKET_REFRESH_MS = 12 * 60 * 60 * 1000

const fileOf = directory => dataPathsFor(directory ?? WHALE_HOME).deviceCookies
const cookieSafe = value => typeof value === 'string' && value.length > 0 && value.length <= 4096 && !/[;\r\n\x00-\x1f\x7f\s]/.test(value)

/** hexsign = HMAC-SHA256(key, "ts" + 秒级时间戳)。 */
export function ticketSign(ts) {
  return crypto.createHmac('sha256', TICKET_HMAC_KEY).update('ts' + ts).digest('hex')
}

/** 缺少 buvid3 或 buvid4 时请求一次设备标识；已齐全时不发请求。 */
export async function ensureDevice({ headers = biliHeaders(), directory, transport, signal } = {}) {
  const file = fileOf(directory)
  const current = readDevice(file)
  if (current.buvid3 && current.buvid4) return { status: 'present', device: current }
  const result = await requestBili('fingerSpi', { headers, directory, transport, signal })
  const b3 = result.data?.b_3, b4 = result.data?.b_4
  if (!result.ok || !cookieSafe(b3) || !cookieSafe(b4)) return { status: 'failed', code: result.code ?? null }
  return { status: 'saved', device: saveDevice(file, { buvid3: current.buvid3 || b3, buvid4: b4 }) }
}

/** bili_ticket 缺失或距到期不足 12 小时时重新签发；失败时保留旧值。 */
export async function ensureTicket({ headers = biliHeaders(), directory, transport, signal, now = Date.now } = {}) {
  const file = fileOf(directory)
  const current = readDevice(file)
  if (current.bili_ticket && current.bili_ticket_expires - now() > TICKET_REFRESH_MS) return { status: 'fresh', device: current }
  const ts = Math.floor(now() / 1000)
  const result = await requestBili('genWebTicket', { headers, directory, transport, signal,
    query: { key_id: TICKET_KEY_ID, hexsign: ticketSign(ts), 'context[ts]': ts, csrf: '' } })
  const ticket = result.data?.ticket
  const created = Number(result.data?.created_at), ttl = Number(result.data?.ttl)
  if (!result.ok || !cookieSafe(ticket) || !/^[\w-]+\.[\w-]+\.[\w-]+$/.test(ticket) || !(ttl > 0)) {
    return { status: 'failed', code: result.code ?? null }
  }
  const issuedAt = Number.isSafeInteger(created) && created > 0 ? created : ts
  return { status: 'saved', device: saveDevice(file, { bili_ticket: ticket, bili_ticket_expires: (issuedAt + ttl) * 1000 }) }
}

/** 依次补齐设备标识和票据；任一步失败只记录诊断，返回各步状态。 */
export async function refreshDeviceCookies(options = {}) {
  const outcome = {}
  for (const [name, step] of [['device', ensureDevice], ['ticket', ensureTicket]]) {
    try { outcome[name] = (await step(options)).status }
    catch (error) {
      outcome[name] = 'error'
      diagnose('device-cookie-' + name, Object.assign(Error('设备 Cookie 获取失败'), { code: error.code ?? error.name }))
    }
    if (outcome[name] === 'failed') diagnose('device-cookie-' + name, Object.assign(Error('设备 Cookie 获取失败'), { code: 'PLATFORM_REJECTED' }))
  }
  return outcome
}
