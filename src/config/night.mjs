/**
 * 作息窗口配置默认值、合并策略与磁盘读取入口。
 */
import fs from 'node:fs'
import { WHALE_HOME, configPath, dataPathsFor } from '../core/paths.mjs'

export const NIGHT_DEFAULTS = Object.freeze({
  windows: [{ start: '00:00', end: '24:00', wakes: 5 }],
  skipChance: 0.2,
  minGapMin: 10,
  maxVideos: 5,
  deepWatchMax: 3,
  maxWakesPerDay: 5,
})

export function mergeNightConfig({ user = {}, defaults = NIGHT_DEFAULTS } = {}) {
  return { merged: { ...defaults, ...user }, migrated: false }
}

// 配置文件路径统一经 dataPathsFor 解析，尊重 BILI_WHALE_CONFIG 覆盖，自定义数据目录落到该目录下的 config.json
const configFile = (home) => dataPathsFor(home, { cfgFile: process.env.BILI_WHALE_CONFIG || (home === WHALE_HOME ? configPath : undefined) }).config

export function readNightConfig(home = WHALE_HOME) {
  let user = {}
  try {
    const whole = JSON.parse(fs.readFileSync(configFile(home), 'utf8'))
    user = whole?.night ?? {}
  } catch {}
  return { ...NIGHT_DEFAULTS, ...user }
}
