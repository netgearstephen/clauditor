import { describe, it, expect, beforeEach, afterEach, inject } from 'vitest'
import { existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { tmpdir } from 'node:os'
import { execFileSync } from 'node:child_process'

/**
 * CLAUDITOR_NO_ROTATION=1 exempts one session from rotation, driven through the
 * built hooks. Each case runs with the variable unset too, so an inert fixture
 * cannot pass for a working exemption.
 */

const CWD = '/home/user/project-a'
const SESSION = 'no-rotation-0001'
const ENCODED = CWD.replace(/[^a-zA-Z0-9]/g, '-').replace(/-+/g, '-')
const REPLY = `## Mission\nShip it.\n${'x'.repeat(200)}\n[clauditor-banked-handoff]`

describe('CLAUDITOR_NO_ROTATION, end to end', { timeout: 30_000 }, () => {
  let home: string
  let transcript: string

  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), 'clauditor-no-rotation-'))
    // Where Claude Code keeps it: PostToolUse finds it by session id alone.
    const project = join(home, '.claude', 'projects', ENCODED)
    mkdirSync(project, { recursive: true })
    transcript = join(project, `${SESSION}.jsonl`)
    const timestamp = new Date().toISOString()
    const recs: unknown[] = [{ type: 'user', cwd: CWD, timestamp }]
    for (let i = 0; i < 70; i++) {
      recs.push({
        type: 'assistant',
        timestamp,
        message: {
          model: 'claude-opus-5',
          usage: {
            input_tokens: 10,
            output_tokens: 20,
            cache_creation_input_tokens: 0,
            cache_read_input_tokens: i < 10 ? 1000 : 400_000,
          },
        },
      })
    }
    writeFileSync(transcript, recs.map((r) => JSON.stringify(r)).join('\n'))
  })

  afterEach(() => {
    rmSync(home, { recursive: true, force: true })
  })

  function run(hook: string, input: Record<string, unknown>, value?: string) {
    const out = execFileSync('node', [resolve(inject('distDir'), 'hooks', `${hook}.js`)], {
      input: JSON.stringify({
        session_id: SESSION,
        transcript_path: transcript,
        cwd: CWD,
        ...input,
      }),
      encoding: 'utf-8',
      env: {
        ...process.env,
        HOME: home,
        CLAUDITOR_SOCK_DIR: join(home, 'no-cc-socks'),
        ...(value === undefined ? {} : { CLAUDITOR_NO_ROTATION: value }),
      },
      timeout: 30_000,
    })
    return JSON.parse(out || '{}')
  }

  const journalDir = () => join(home, '.clauditor', 'journals', ENCODED)
  const pending = () => join(journalDir(), 'pending-handoff.md')
  const marker = () => join(home, '.clauditor', 'banked', `${SESSION}.json`)

  function markBanked(): void {
    mkdirSync(join(home, '.clauditor', 'banked'), { recursive: true })
    writeFileSync(
      marker(),
      JSON.stringify({ bankedAt: Date.now(), cwd: CWD, peakContext: 210_000, handoffPath: '' })
    )
  }

  const stop = { hook_event_name: 'Stop', stop_hook_active: false }
  const reply = { hook_event_name: 'Stop', stop_hook_active: true, last_assistant_message: REPLY }
  const toolCall = { hook_event_name: 'PreToolUse', tool_name: 'Task', tool_input: {} }
  const toolDone = {
    hook_event_name: 'PostToolUse',
    tool_name: 'Read',
    tool_input: { file_path: '/tmp/x' },
    tool_response: {},
  }
  const compacted = { hook_event_name: 'PostCompact', compact_summary: 'Did the thing.'.repeat(30) }

  it('never asks for a bank at Stop above the gate', () => {
    expect(run('stop', stop, '1').decision).toBeUndefined()
    expect(existsSync(marker())).toBe(false)
    expect(run('stop', stop).decision).toBe('block')
  })

  it('stores no handoff from a reply carrying the bank marker', () => {
    run('stop', reply, '1')
    expect(existsSync(pending())).toBe(false)
    expect(existsSync(marker())).toBe(false)
    run('stop', reply)
    expect(existsSync(pending())).toBe(true)
  })

  it('banks nothing from a compaction summary', () => {
    run('post-compact', compacted, '1')
    expect(existsSync(pending())).toBe(false)
    run('post-compact', compacted)
    expect(existsSync(pending())).toBe(true)
  })

  it('refuses no tool call after a bank', () => {
    markBanked()
    expect(run('pre-tool-use', toolCall, '1').decision).toBeUndefined()
    expect(run('pre-tool-use', toolCall).decision).toBe('block')
  })

  it('sends no mid-turn rotation nudge', () => {
    expect(JSON.stringify(run('post-tool-use', toolDone, '1'))).not.toContain('ROTATION DUE')
    // The exempt run really did reach the health check, whose 30s throttle
    // would otherwise silence the control run below.
    rmSync(join(home, '.clauditor', 'health-check-ts.json'))
    expect(JSON.stringify(run('post-tool-use', toolDone))).toContain('ROTATION DUE')
  })

  it('neither offers nor uses up a banked handoff at session start', () => {
    run('stop', reply)
    const start = { session_id: 'no-rotation-next', hook_event_name: 'SessionStart' }
    const state = () => readFileSync(join(journalDir(), 'state.json'), 'utf-8')
    const before = state()
    expect(run('session-start', start, '1').systemMessage).toBeUndefined()
    expect(state()).toBe(before)
    run('session-start', start)
    expect(state()).not.toBe(before)
  })

  it.each(['true', '0', ''])('rotates as normal when set to %j, since only 1 counts', (value) => {
    expect(run('stop', stop, value).decision).toBe('block')
  })
})
