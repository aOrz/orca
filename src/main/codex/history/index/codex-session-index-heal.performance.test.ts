import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import type * as FsSync from 'node:fs'
import type * as Fs from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, it, vi } from 'vitest'
import {
  runCodexSessionIndexHeal,
  type CodexSessionIndexHealOptions
} from './codex-session-index-heal'
import {
  collectPendingHealThreads,
  type CodexSessionIndexHealPaths
} from './codex-session-index-heal-state'

const ledgerWrites = vi.hoisted(() => ({ sync: 0, async: 0, failAsync: false }))

vi.mock('node:fs', async (original) => {
  const fs = await original<typeof FsSync>()
  return {
    ...fs,
    appendFileSync: (...args: Parameters<typeof fs.appendFileSync>) => {
      ledgerWrites.sync += 1
      fs.appendFileSync(...args)
    }
  }
})

vi.mock('node:fs/promises', async (original) => {
  const fs = await original<typeof Fs>()
  return {
    ...fs,
    appendFile: async (...args: Parameters<typeof fs.appendFile>) => {
      ledgerWrites.async += 1
      if (ledgerWrites.failAsync) {
        throw Object.assign(new Error('ledger write failed'), { code: 'EIO' })
      }
      return fs.appendFile(...args)
    }
  }
})

let root: string | undefined
afterEach(() => {
  Object.assign(ledgerWrites, { sync: 0, async: 0, failAsync: false })
  if (root) {
    rmSync(root, { recursive: true, force: true })
    root = undefined
  }
})

function createHealFixture(threadCount: number): CodexSessionIndexHealPaths {
  root = mkdtempSync(join(tmpdir(), 'orca-index-heal-'))
  const systemSessionsRoot = join(root, 'codex', 'sessions')
  const stateDir = join(root, 'backfill-state')
  mkdirSync(systemSessionsRoot, { recursive: true })
  mkdirSync(stateDir, { recursive: true })
  const paths = {
    auditLogPath: join(stateDir, 'audit.jsonl'),
    systemSessionsRoot,
    healLedgerPath: join(stateDir, 'index-heal-ledger.jsonl'),
    healMarkerPath: join(stateDir, 'index-heal-complete.json')
  }
  const audit = Array.from({ length: threadCount }, (_, index) => {
    const threadId = `0199a1b2-c3d4-7e5f-8a9b-${index.toString(16).padStart(12, '0')}`
    const target = join(systemSessionsRoot, `rollout-2025-01-01T10-00-00-${threadId}.jsonl`)
    return JSON.stringify({ action: 'hardlink', target, recordId: `record-${index}` })
  })
  writeFileSync(paths.auditLogPath, `${audit.join('\n')}\n`)
  return paths
}

const fakeAppServer: CodexSessionIndexHealOptions = {
  interBatchDelayMs: 0,
  buildInvocation: (_codexHomePath, timeoutMs) => ({
    command: 'codex',
    args: [],
    cliPath: null,
    timeoutMs
  }),
  runSession: async (_invocation, body) =>
    body({ request: async () => undefined, notify: () => undefined })
}

// Guards #60849: one sync ledger append per thread froze main for seconds under antivirus scans.
it('records each heal batch with one async ledger append', async () => {
  const paths = createHealFixture(120)

  const summary = await runCodexSessionIndexHeal(paths, fakeAppServer)

  expect(summary).toMatchObject({ outcome: 'completed', healedThreads: 120 })
  expect(ledgerWrites).toMatchObject({ sync: 0, async: 3 })
  // The reader must recognize every record the writer produced, or the next launch re-heals them.
  expect(await collectPendingHealThreads(paths)).toEqual([])
})

it('stops after a failed ledger append without certifying the pass', async () => {
  const paths = createHealFixture(120)
  ledgerWrites.failAsync = true

  const summary = await runCodexSessionIndexHeal(paths, fakeAppServer)

  expect(summary.outcome).toBe('aborted')
  expect(ledgerWrites).toMatchObject({ sync: 0, async: 1 })
  expect(existsSync(paths.healMarkerPath)).toBe(false)
  expect(await collectPendingHealThreads(paths)).toHaveLength(120)
})
