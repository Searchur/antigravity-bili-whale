/**
 * 长期记忆倒排索引冒烟测试：验证 node:sqlite 经 process.getBuiltinModule 加载，
 * 并确认 rebuildIndex 建库与 indexCandidates 词法召回可正常往返。
 */
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { rebuildIndex, indexCandidates } from '../../src/memory/index.mjs'

test('node:sqlite DatabaseSync loads via getBuiltinModule', () => {
  const { DatabaseSync } = process.getBuiltinModule('node:sqlite')
  assert.equal(typeof DatabaseSync, 'function')
})

test('rebuildIndex builds a searchable index that indexCandidates recalls', t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ag-whale-memory-index-'))
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))

  const state = {
    revision: 7,
    memories: [
      { id: 'm1', text: '主人喜欢喝咖啡', active: true },
      { id: 'm2', text: '周末一起看电影', active: true },
      { id: 'm3', text: '这条已归档不应召回', active: false },
    ],
  }

  const res = rebuildIndex(dir, state)
  assert.equal(res.status, 'ok')
  assert.equal(res.revision, 7)
  assert.equal(res.entries, 2)
  assert.ok(fs.existsSync(path.join(dir, 'search.sqlite')))

  const hits = indexCandidates(dir, '咖啡')
  assert.ok(hits.includes('m1'))
  assert.ok(!hits.includes('m3'))
})
