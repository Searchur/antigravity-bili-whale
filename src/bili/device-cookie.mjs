/**
 * B 站设备 Cookie 本地存储：读写 state/device.json 中的 buvid3、buvid4 与 bili_ticket，并合并进登录凭据。
 */
import fs from 'node:fs'
import path from 'node:path'
import { atomicWriteJson } from '../core/atomic-json.mjs'
import { diagnose } from '../core/diagnostics.mjs'
import { dataPathsFor } from '../core/data-paths.mjs'

const TEXT_FIELDS = ['buvid3', 'buvid4', 'bili_ticket']
const MAX_VALUE = 4096

/** 设备 Cookie 与登录凭据同处一个数据根目录，凭据文件位于根目录。 */
export function deviceFileFor(credentialsFile) {
  return dataPathsFor(path.dirname(path.resolve(credentialsFile))).deviceCookies
}

const safeText = value => typeof value === 'string' && value.length > 0 && value.length <= MAX_VALUE
  && !/[;\r\n\x00-\x1f\x7f]/.test(value) && !['undefined', 'null'].includes(value)

/** 只保留白名单字段；含请求头注入字符或类型不对的值一律丢弃。 */
function sanitize(input) {
  const result = {}
  for (const key of TEXT_FIELDS) {
    const value = typeof input?.[key] === 'string' ? input[key].trim() : input?.[key]
    if (safeText(value)) result[key] = value
  }
  const expires = Number(input?.bili_ticket_expires)
  if (result.bili_ticket && Number.isSafeInteger(expires) && expires > 0) result.bili_ticket_expires = expires
  else delete result.bili_ticket
  return result
}

/** 文件不存在或损坏时返回空对象；损坏只记录诊断，不阻断请求。 */
export function readDevice(file) {
  let raw
  try { raw = fs.readFileSync(file, 'utf8') }
  catch (error) {
    if (error.code !== 'ENOENT') diagnose('device-cookie-read', error)
    return {}
  }
  try {
    const data = JSON.parse(raw.replace(/^\uFEFF/, ''))
    if (!data || typeof data !== 'object' || Array.isArray(data)) throw Error('invalid device state')
    return sanitize(data)
  } catch (error) {
    diagnose('device-cookie-parse', error)
    return {}
  }
}

/** 与已有内容合并后原子写入；返回实际保存的内容。 */
export function saveDevice(file, data) {
  const merged = sanitize({ ...readDevice(file), ...data })
  atomicWriteJson(file, merged, { pretty: true, mode: 0o600 })
  return merged
}

/** 把设备 Cookie 合并进凭据；凭据文件里非空的 buvid3 优先，已过期的 bili_ticket 不再携带。 */
export function withDevice(credentials, device, now = Date.now()) {
  const base = credentials && typeof credentials === 'object' ? credentials : {}
  const merged = { ...base }
  for (const key of TEXT_FIELDS) {
    if (key === 'bili_ticket' && !(Number(device?.bili_ticket_expires) > now)) continue
    if (!String(base[key] ?? '').trim() && device?.[key]) merged[key] = device[key]
  }
  return merged
}
