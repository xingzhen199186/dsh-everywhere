/**
 * 跑测试。CI 上串行，本机并行。
 *
 * 为什么分两种：Node 22 的测试运行器在并发子进程下会偶发
 * `Unable to deserialize cloned data due to invalid or unsupported version`
 * ——是 runner 自己的 IPC 报错，不是断言失败（2026-11-29 实测：并发红、串行全绿）。
 * 本机为了让反馈快，保留并行；CI 只求稳，串行约 80 秒，仍在 15 分钟预算内。
 */
import { spawn } from 'node:child_process'

const args = ['--test']
if (process.env.CI) args.push('--test-concurrency=1')
args.push('test/*.test.mjs')

const child = spawn(process.execPath, args, { stdio: 'inherit' })
child.on('exit', (code) => process.exit(code ?? 1))
