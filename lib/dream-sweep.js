/**
 * 自动整理：让 wilbot 的话题不用人点按钮就能被压成记忆。
 *
 * 为什么自己写这一层，而不是用 meow-memory 自带的扫描：
 *   1. 它有一道 24 小时硬门（`windowNeedsDream` 第一行
 *      `if (now - w.last_event_time > 24*36e5) return false`）。对反复聊的会话合理，
 *      对「一个话题一个会话」的 wilbot 完全不适用 —— 本机 41 个话题里 40 个被它挡在外面。
 *   2. 它不判断会话目录还在不在。本机 40 个话题的日志早被删了，它每轮都去唤醒、
 *      每轮都 not found 空转。
 *   3. 它一轮只起一个，名额被那些死 id 占着。
 *   改 node_modules 会被下次升级覆盖（2026-12-03 已确认），所以这一层放在自己这边。
 *
 * 四道闸（顺序就是执行顺序，越前面的越便宜）：
 *   1. 会话目录不存在        → 跳过。日志都没了，唤醒也没内容。
 *   2. 日志里没有真实消息    → 跳过。只被插件注入过、没说过话的空会话。
 *   3. 没有比上次整理更新的消息 → 跳过。整理过且没新内容，别重复烧模型。
 *   4. 连续失败 3 次         → 跳过。坏掉的不无限重试，等有新消息再试。
 *
 * 判定依据是「日志里最后一条真实消息的时间」，不是文件 mtime，也不是
 * 「最近 24 小时」—— mtime 会被插件写日志、被 dream 注入自己弄脏。
 */

import { existsSync, readFileSync, writeFileSync, renameSync, mkdirSync, appendFileSync } from 'node:fs'
import { join } from 'node:path'

const SWEEP_INTERVAL_MS = 15 * 60 * 1000
const FIRST_SWEEP_DELAY_MS = 30 * 1000
const MAX_PER_ROUND = 2
const MAX_FAILURES = 3
const LOG_MAX_BYTES = 512 * 1024

/** 噪音行：注入、时间上下文、记忆插件标记。和 index.js 的 isNoiseLine 保持一致。 */
const NOISE = [
  /^\[/,
  /^Current runtime context/,
  /^Time sampled while preparing/,
  /^\[meow-memory/,
  /^\[dsh-/,
  /^<[a-z-]+>/,
  /^执行记忆反思任务/,
  /^可能相关的记忆/,
]

function isNoise(text) {
  const s = String(text || '').trim()
  if (!s) return true
  for (const re of NOISE) if (re.test(s)) return true
  return false
}

function eventTime(event) {
  const raw =
    event?.time ?? event?.at ?? event?.ts ?? event?.data?.time ?? event?.data?.at ?? event?.data?.ts ?? 0
  const n = Number(raw)
  return Number.isFinite(n) && n > 0 ? n : 0
}

/**
 * 从事件流里取「真实对话」的两个指标：
 *   lastTime —— 最后一条真实消息的时间（毫秒）
 *   count    —— 真实消息条数（用户 + 助手有正文的）
 * 注入的 user/message 有 source.kind，不是 'user' 的一律不算。
 */
export function summarizeEvents(events) {
  const list = Array.isArray(events) ? events : []
  let lastTime = 0
  let count = 0
  for (const event of list) {
    if (!event || typeof event.type !== 'string') continue
    if (event.type === 'user/message') {
      const kind = event.data?.source?.kind
      if (kind !== undefined && kind !== 'user') continue
      const body = (Array.isArray(event.data?.content) ? event.data.content : [])
        .filter((b) => b && b.type === 'text')
        .map((b) => String(b.text || ''))
        .join(' ')
      if (isNoise(body)) continue
      count += 1
      const t = eventTime(event)
      if (t > lastTime) lastTime = t
    } else if (event.type === 'assistant/message') {
      const body = (Array.isArray(event.data?.message?.content) ? event.data.message.content : [])
        .filter((b) => b && b.type === 'text')
        .map((b) => String(b.text || ''))
        .join(' ')
      if (isNoise(body)) continue
      count += 1
      const t = eventTime(event)
      if (t > lastTime) lastTime = t
    }
  }
  return { lastTime, count }
}

function emptyState() {
  return {
    version: 1,
    updatedAt: 0,
    // 每条会话的记账：上次整理时看到的最后消息时间、连续失败次数、最后一次结果
    sessions: {},
    // 最近几轮的概览，给面板和 /status 看
    rounds: [],
    totals: { swept: 0, skipped: 0, failed: 0 },
  }
}

/**
 * @param {{ dataDir: string, log?: (msg: string) => void }} io
 * @param {{
 *   listWatched: () => Array<{ sessionId: string, title?: string }>,
 *   sessionDirOf: (id: string) => Promise<string|undefined>,
 *   readEvents: (id: string) => Promise<any[]|null>,
 *   agentsGet?: (id: string) => any,
 *   agentsResume?: (id: string) => Promise<any>,
 *   canDream?: (agent: any) => boolean,
 *   runDream?: (agent: any) => Promise<{ ok: boolean, text?: string, why?: string }>,
 * }} deps
 */
export function createDreamSweep(io, deps) {
  const dataDir = String(io.dataDir || '')
  const stateFile = join(dataDir, 'dream-sweep.json')
  const logFile = join(dataDir, 'dream-sweep.log')

  const pushLog = (msg) => {
    const line = `[${new Date().toISOString()}] ${msg}`
    try {
      if (typeof io.log === 'function') io.log(`dream-sweep: ${msg}`)
    } catch {}
    // 单独写一份到磁盘：插件对外端点是 401 的（requestRejection），
    // 本机脚本打不了，所以「到底跑没跑、结果是什么」只能靠这个文件自证。
    try {
      if (existsSync(logFile)) {
        const info = readFileSync(logFile)
        if (info.length > LOG_MAX_BYTES) writeFileSync(logFile, '', 'utf8')
      }
      appendFileSync(logFile, line + '\n', 'utf8')
    } catch {}
  }

  const readState = () => {
    try {
      if (!existsSync(stateFile)) return emptyState()
      const raw = JSON.parse(readFileSync(stateFile, 'utf8'))
      const base = emptyState()
      return {
        ...base,
        ...raw,
        sessions: raw && typeof raw.sessions === 'object' && raw.sessions ? raw.sessions : {},
        rounds: Array.isArray(raw?.rounds) ? raw.rounds : [],
        totals: { ...base.totals, ...(raw?.totals || {}) },
      }
    } catch {
      return emptyState()
    }
  }

  const writeState = (state) => {
    try {
      mkdirSync(dataDir, { recursive: true })
      const tmp = `${stateFile}.tmp-${process.pid}-${Date.now().toString(36)}`
      writeFileSync(tmp, JSON.stringify(state, null, 2), 'utf8')
      renameSync(tmp, stateFile)
    } catch (e) {
      pushLog(`状态落盘失败：${String((e && e.message) || e)}`)
    }
  }

  const state = readState()
  let running = false
  let timer = null
  let firstTimer = null

  /**
   * 判一条会话该不该整理。返回 { action: 'sweep' | 'skip', reason, lastTime, count }
   * 纯判断，不碰网络也不碰模型 —— 单独抽出来是为了能单测。
   */
  const decide = async (sessionId) => {
    const entry = state.sessions[sessionId] || null

    // 闸 4 放最前面：试过 3 次都失败的不再花任何查询开销。
    if (entry && entry.failures >= MAX_FAILURES) {
      return { action: 'skip', reason: 'gave-up', failures: entry.failures }
    }

    // 闸 1：目录在不在。sessionDirOf 内部已经做过路径逃逸校验。
    let dir
    try {
      dir = await deps.sessionDirOf(sessionId)
    } catch {
      dir = undefined
    }
    if (!dir) return { action: 'skip', reason: 'no-dir' }

    // 闸 2：日志里有真实消息吗。
    let events = null
    try {
      events = await deps.readEvents(sessionId)
    } catch {
      events = null
    }
    const { lastTime, count } = summarizeEvents(events)
    if (count === 0) return { action: 'skip', reason: 'no-content' }

    // 第一次见到这条会话：只记基线，不立刻整理。
    // 理由：本机有 41 个历史话题，第一次启用就把它们全过一遍等于一次烧 41 次模型调用，
    // 而且它们大多早就被整理过了。从「以后有新消息」开始管就够。
    if (!entry || !(entry.baselineTime > 0)) {
      return { action: 'baseline', reason: 'first-seen', lastTime, count }
    }

    // 闸 3：有没有比上次整理更新。
    if (lastTime > 0 && lastTime <= entry.baselineTime) {
      return { action: 'skip', reason: 'already-done', lastTime, count }
    }

    return { action: 'sweep', reason: '', lastTime, count }
  }

  /** 唤醒一个可能已经休眠的话题，拿到活着的 agent。先 agents.get，没有再 resume。 */
  const wake = async (sessionId) => {
    let agent = null
    try {
      if (typeof deps.agentsGet === 'function') agent = deps.agentsGet(sessionId)
    } catch {}
    if (agent) return { agent, via: 'live' }
    if (typeof deps.agentsResume !== 'function') return { agent: null, via: 'no-resume' }
    try {
      const resumed = await deps.agentsResume(sessionId)
      const got = resumed && resumed.agent ? resumed.agent : resumed
      if (got) return { agent: got, via: 'resume' }
      return { agent: null, via: 'resume-empty' }
    } catch (e) {
      return { agent: null, via: `resume-failed: ${String((e && e.message) || e)}` }
    }
  }

  /**
   * 跑一轮。返回 { scanned, swept, skipped, failed, details }
   * 整个过程不抛 —— 调用方是定时器，抛出去会把宿主拖走。
   */
  const runOnce = async (options = {}) => {
    const reason = String(options.reason || 'timer')
    if (running) return { ok: false, why: '上一轮还没跑完' }
    running = true
    const startedAt = Date.now()
    const details = []
    let scanned = 0
    let swept = 0
    let skipped = 0
    let failed = 0

    try {
      let watched = []
      try {
        watched = deps.listWatched() || []
      } catch (e) {
        pushLog(`列会话失败：${String((e && e.message) || e)}`)
        return { ok: false, why: '列会话失败' }
      }

      for (const item of watched) {
        if (swept >= MAX_PER_ROUND) break
        const sessionId = String(item && item.sessionId ? item.sessionId : '')
        if (!sessionId) continue
        scanned += 1

        let verdict
        try {
          verdict = await decide(sessionId)
        } catch (e) {
          verdict = { action: 'skip', reason: `decide-error: ${String((e && e.message) || e)}` }
        }

        if (verdict.action === 'baseline') {
          state.sessions[sessionId] = {
            baselineTime: verdict.lastTime,
            failures: 0,
            lastAt: Date.now(),
            lastResult: 'baseline',
            lastReason: 'first-seen',
          }
          skipped += 1
          details.push({ sessionId, action: 'baseline', lastTime: verdict.lastTime })
          continue
        }

        if (verdict.action !== 'sweep') {
          skipped += 1
          details.push({ sessionId, action: 'skip', reason: verdict.reason })
          continue
        }

        // 到这里才花真正的代价：唤醒 + /dream
        const woken = await wake(sessionId)
        if (!woken.agent) {
          failed += 1
          const prev = state.sessions[sessionId] || { failures: 0 }
          state.sessions[sessionId] = {
            ...prev,
            failures: (prev.failures || 0) + 1,
            lastAt: Date.now(),
            lastResult: 'failed',
            lastReason: `wake: ${woken.via}`,
          }
          details.push({ sessionId, action: 'wake-failed', via: woken.via })
          pushLog(`唤醒失败 ${sessionId.slice(0, 13)}：${woken.via}`)
          continue
        }

        if (typeof deps.canDream === 'function' && !deps.canDream(woken.agent)) {
          failed += 1
          const prev = state.sessions[sessionId] || { failures: 0 }
          state.sessions[sessionId] = {
            ...prev,
            failures: (prev.failures || 0) + 1,
            lastAt: Date.now(),
            lastResult: 'failed',
            lastReason: 'no-dream-command',
          }
          details.push({ sessionId, action: 'no-dream-command' })
          pushLog(`${sessionId.slice(0, 13)} 没有 /dream 命令`)
          continue
        }

        let result = { ok: false, why: '没有 runDream' }
        try {
          result = (await deps.runDream(woken.agent)) || result
        } catch (e) {
          result = { ok: false, why: String((e && e.message) || e) }
        }

        if (result.ok) {
          swept += 1
          state.sessions[sessionId] = {
            baselineTime: verdict.lastTime,
            failures: 0,
            lastAt: Date.now(),
            lastResult: 'swept',
            lastReason: '',
            lastText: String(result.text || '').slice(0, 200),
          }
          details.push({ sessionId, action: 'swept', via: woken.via, text: result.text || '' })
          pushLog(`整理完成 ${sessionId.slice(0, 13)}（${woken.via}）：${String(result.text || '').slice(0, 80)}`)
        } else {
          failed += 1
          const prev = state.sessions[sessionId] || { failures: 0 }
          state.sessions[sessionId] = {
            ...prev,
            failures: (prev.failures || 0) + 1,
            lastAt: Date.now(),
            lastResult: 'failed',
            lastReason: String(result.why || '未说明'),
          }
          details.push({ sessionId, action: 'dream-failed', why: result.why || '' })
          pushLog(`整理失败 ${sessionId.slice(0, 13)}：${String(result.why || '').slice(0, 120)}`)
        }
      }

      const ms = Date.now() - startedAt
      state.updatedAt = Date.now()
      state.rounds.push({ at: Date.now(), reason, scanned, swept, skipped, failed, ms })
      if (state.rounds.length > 20) state.rounds = state.rounds.slice(-20)
      state.totals.swept += swept
      state.totals.skipped += skipped
      state.totals.failed += failed
      writeState(state)
      pushLog(`这一轮（${reason}）：扫了 ${scanned}，整理 ${swept}，跳过 ${skipped}，失败 ${failed}，${ms}ms`)
      return { ok: true, scanned, swept, skipped, failed, ms, details }
    } catch (e) {
      pushLog(`跑一轮炸了：${String((e && e.stack) || e)}`)
      return { ok: false, why: String((e && e.message) || e) }
    } finally {
      running = false
    }
  }

  const start = () => {
    if (timer) return
    // 启动补跑：关掉 DSH 期间积压的，开机后补上。30 秒是给宿主把会话索引准备好的时间。
    firstTimer = setTimeout(() => {
      void runOnce({ reason: 'startup' })
    }, FIRST_SWEEP_DELAY_MS)
    if (firstTimer && typeof firstTimer.unref === 'function') firstTimer.unref()
    timer = setInterval(() => {
      void runOnce({ reason: 'timer' })
    }, SWEEP_INTERVAL_MS)
    if (timer && typeof timer.unref === 'function') timer.unref()
    pushLog(`自动整理已启动：启动 30 秒后补跑一次，之后每 15 分钟一轮，每轮最多 ${MAX_PER_ROUND} 个`)
  }

  const stop = () => {
    if (firstTimer) {
      try {
        clearTimeout(firstTimer)
      } catch {}
      firstTimer = null
    }
    if (timer) {
      try {
        clearInterval(timer)
      } catch {}
      timer = null
    }
  }

  const status = () => {
    const rounds = state.rounds.slice(-5)
    const last = rounds.length ? rounds[rounds.length - 1] : null
    const watching = Object.keys(state.sessions).length
    return {
      running,
      intervalMs: SWEEP_INTERVAL_MS,
      maxPerRound: MAX_PER_ROUND,
      lastSweepAt: last ? last.at : 0,
      lastRound: last,
      totals: state.totals,
      watching,
      rounds,
      logFile,
    }
  }

  return { start, stop, runOnce, status, decide, state, _reset: () => { state.sessions = {} } }
}
