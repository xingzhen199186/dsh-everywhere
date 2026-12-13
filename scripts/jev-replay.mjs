#!/usr/bin/env node
/**
 * 离线回放：拿历史判定日志，按"当前策略（+ 可选覆盖）"重新判一遍，看哪些历史回合会改判。
 *
 * 用法：
 *   node scripts/jev-replay.mjs <verdicts.ndjson> [overrides.json] [--json]
 *
 * 全程不发网络请求：日志里存着当时的答案，这里只在本地重新走一遍决策。
 * 并入自 dsh-subagent-custom 的 bin/jev-replay.mjs（2026-12-13）。
 */
import { readFile } from 'node:fs/promises'
import process from 'node:process'
import { replayLog, renderReplayReport } from '../lib/subagent-routing/replay.mjs'

const args = process.argv.slice(2).filter((arg) => arg !== '--json')
const asJson = process.argv.includes('--json')
const [logPath, overridesPath] = args

if (!logPath) {
  console.error('用法：node scripts/jev-replay.mjs <verdicts.ndjson> [overrides.json] [--json]')
  process.exit(2)
}

try {
  const records = (await readFile(logPath, 'utf8'))
    .split('\n')
    .filter((line) => line.trim().length > 0)
    .map((line) => JSON.parse(line))
  const candidateInput = overridesPath === undefined ? {} : JSON.parse(await readFile(overridesPath, 'utf8'))
  const outcome = replayLog(records, candidateInput)
  if (asJson) {
    console.log(JSON.stringify(outcome, null, 2))
  } else {
    console.log(renderReplayReport(outcome))
  }
} catch (error) {
  console.error(`jev-replay: ${String(error?.message ?? error)}`)
  process.exit(1)
}
