/**
 * CLI 诊断工具 `whois`：按 UID 查询 B 站账号昵称与签名（只读），走无需 WBI 签名的名片接口以避开空间接口风控。
 */
import { biliJson } from '../../bili/api.mjs'
import { biliHeaders, loadCred } from '../../bili/cookie.mjs'

const headers = biliHeaders(loadCred())
for (const mid of process.argv.slice(2)) {
  const d = await biliJson('ownerCard', { headers, query: { mid } })
  if (d.code !== 0) { console.log(`UID ${mid}：code=${d.code} ${d.message}`); continue }
  const card = d.data?.card ?? {}
  console.log(`UID ${mid}  →  昵称【${card.name}】  签名：${String(card.sign ?? '').slice(0, 60)}`)
}
