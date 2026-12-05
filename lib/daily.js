/**
 * 每日蒸馏（用户 2026-11-20 点单的第三件）。
 *
 * 要解决的问题：现在的「近况」只看得到**此刻**——工作台最近 5 个会话的最后一句话。
 * 用户隔了一天回来问「昨天我们弄到哪了」，她答不上来，因为跨天之后那些会话的
 * 「最后在说」还是同一句（昨天的），但没有任何东西把「昨天整体做了什么」留下。
 *
 * 做法：跨天第一次活动时，把**前一天**的材料收起来，交给模型压成 3~5 句，
 * 存进 `daily.json`，此后每次装配都把最近两天的摘要带进上下文。
 *
 * 三条刻意的设计（都是被坑过的）：
 *   1. **同一天只蒸一次**。`status` 里记 `lastDate`，等于今天就直接返回；
 *      并发调用靠 `running` 单飞（面板每 8 秒轮询一次，不单飞会同时发一堆）。
 *   2. **绝不抛**。它挂在 `buildDigest()` 里，抛了就把近况整段带崩 ——
 *      近况是每步都用的东西，不能因为一个后台整理任务而失效。
 *   3. **失败了不反复重试**。记 `lastError` 和 `attemptedAt`，同一天内不再重试，
 *      否则每次装配都去开一个临时会话，白烧 token（模型服务挂掉时会雪崩）。
 */
import { readFileSync, writeFileSync, renameSync, mkdirSync } from 'node:fs'
import { join, dirname } from 'node:path'

const KEEP_DAYS = 14

/** 本地时区的 YYYY-MM-DD（不能用 toISOString：那是 UTC，晚上 8 点后会算成前一天）。 */
export function dayKey(date = new Date()) {
  const y = date.getFullYear()
  const m = String(date.getMonth() + 1).padStart(2, '0')
  const d = String(date.getDate()).padStart(2, '0')
  return `${y}-${m}-${d}`
}

function shiftDay(key, delta) {
  const [y, m, d] = key.split('-').map(Number)
  const t = new Date(y, (m || 1) - 1, d || 1)
  t.setDate(t.getDate() + delta)
  return dayKey(t)
}

/**
 * @param {object} opts
 * @param {string} opts.dataDir           数据目录
 * @param {(file: string) => void} [opts.beforeWrite]  写盘前备份（复用 index.js 的 keepBeforeWrite）
 * @param {(line: string) => void} [opts.log]
 */
export function createDaily({ dataDir, beforeWrite, log } = {}) {
  const file = join(dataDir, 'daily.json')

  const empty = () => ({ version: 1, lastDate: '', days: [], lastError: '', attemptedAt: 0 })
  const read = () => {
    try {
      const raw = JSON.parse(readFileSync(file, 'utf8'))
      const days = Array.isArray(raw?.days) ? raw.days : []
      return {
        version: 1,
        lastDate: typeof raw?.lastDate === 'string' ? raw.lastDate : '',
        days: days
          .filter((d) => d && typeof d.date === 'string' && typeof d.text === 'string')
          .map((d) => ({ date: d.date, text: String(d.text), at: Number(d.at || 0), model: !!d.model })),
        lastError: typeof raw?.lastError === 'string' ? raw.lastError : '',
        attemptedAt: Number(raw?.attemptedAt || 0),
      }
    } catch {
      // 读坏/不存在都当空 —— 这不是关键数据，不能因此让近况整段失效。
      return empty()
    }
  }

  let state = read()
  let running = null

  const save = () => {
    try {
      if (typeof beforeWrite === 'function') beforeWrite(file)
    } catch {}
    try {
      mkdirSync(dirname(file), { recursive: true })
      // 原子写：写一半被打断的话，第二天读到的会是被截断的 JSON。
      const tmp = `${file}.tmp-${process.pid}-${Date.now().toString(36)}`
      writeFileSync(tmp, JSON.stringify(state, null, 2), 'utf8')
      renameSync(tmp, file)
    } catch (e) {
      try {
        log?.(`每日蒸馏写盘失败：${String(e?.message || e)}`)
      } catch {}
    }
  }

  /** 最近两天的摘要，给上下文用。没有就返回空数组。 */
  const recent = (limit = 2) =>
    state.days
      .slice()
      .sort((a, b) => (a.date < b.date ? 1 : -1))
      .slice(0, limit)

  const status = () => ({
    lastDate: state.lastDate,
    days: state.days.length,
    latest: state.days.length ? state.days[state.days.length - 1].date : '',
    lastError: state.lastError,
    today: dayKey(),
  })

  /**
   * 跨天第一次活动时蒸一次。
   *
   * ⚠ 2026-11-21 修过一个设计缺陷：最早只蒸「昨天」，于是**隔了几天没聊**的用户
   * 每次开机都得到「昨天没什么可记的」，然后把今天标成已处理 —— 中间那几天
   * 就永远蒸不出来了。现在改成蒸「上次处理之后到昨天」的整段（最多 7 天），
   * 第一次安装则回填最近 7 天。
   *
   * @param {object} input
   * @param {(text: string) => Promise<{ok: boolean, text?: string, why?: string}>} input.ask  交给模型的压缩器
   * @param {(fromKey: string, toKey: string) => Promise<{text: string, date?: string}>} input.collect
   *        收集 [fromKey, toKey] 区间的原始材料；date = 材料里最新那天的日期
   * @returns {Promise<{ok: boolean, why?: string, text?: string, skipped?: boolean}>}
   */
  const maybeDistill = async ({ ask, collect } = {}) => {
    const today = dayKey()
    // 同一天只蒸一次。今天已经蒸过 → 直接走开。
    if (state.lastDate === today) return { ok: true, skipped: true, why: '今天已经整理过了' }
    // 今天试过且失败了 → 不再重试（模型服务挂掉时每步都开个临时会话会雪崩）。
    if (state.attemptedAt && dayKey(new Date(state.attemptedAt)) === today && state.lastError) {
      return { ok: false, skipped: true, why: `今天已经试过：${state.lastError}` }
    }
    if (running) return running
    running = (async () => {
      const startedAt = Date.now()
      state.attemptedAt = startedAt
      // 起点：上次处理过的那天之后；第一次跑（lastDate 为空）回填 7 天。
      const fromBase = /^\d{4}-\d{2}-\d{2}$/.test(state.lastDate) ? shiftDay(state.lastDate, 1) : shiftDay(today, -7)
      // 终点固定是昨天（今天还在过，不蒸）。
      const to = shiftDay(today, -1)
      const from = fromBase > to ? to : fromBase
      try {
        const got = typeof collect === 'function' ? await collect(from, to) : null
        // collect 允许返回字符串，也允许返回 { text, date }。
        //
        // ⚠ 2026-12-01 修的真 bug：原来是
        //     const material = String((got && got.text) || got || '')
        // 没材料时 collectRange 返回的是 { text: '', date: '' }，`got.text` 是空串（假值），
        // `||` 于是落到了对象本身 → String(对象) = '[object Object]'（15 个字符、非空）。
        // 后果是一连串：下面「没什么可记的」那句提前返回永远不触发 → 这串垃圾被当成
        // 材料交给模型 → 模型给不出摘要 → 兜底逻辑又把这段「材料」截短存进 daily.json。
        // 实测 10 天里有 7 天是 '[object Object]'。所以这里必须按类型判断，不能靠 ||。
        const gotText = typeof got === 'string'
          ? got
          : got && typeof got.text === 'string'
            ? got.text
            : ''
        const material = gotText
        if (!material.trim()) {
          state.lastDate = today
          state.lastError = ''
          save()
          return { ok: true, skipped: true, why: `${from} 到 ${to} 没什么可记的` }
        }
        const span = from === to ? from : `${from} ~ ${to}`
        // 2026-12-04 改成四栏（用户 m21861 的原话：「记录已经全了…真的问题是压成 3 句时
        // 该保哪 3 句」，并指出现在的摘要「只保住了知识点，把情绪、为什么这么决定、
        // 卡在哪丢了」）。四栏里最要紧的是最后一栏 —— 保留他自己的原话，这是别处补不回的。
        const prompt = [
          `把下面这份「${span} 的记录」压成四栏，供第二天的自己回看。`,
          '',
          '严格按这四行输出，每行以「推进：」「定了：」「卡住：」「你说过的：」开头：',
          '推进：这件事做到哪一步了（一到两句）',
          '定了：定下了什么决定，以及为什么这么定',
          '卡住：还有什么没做完、卡在哪、当时打算怎么弄',
          '你说过的：引用他自己的原话，一到两句，用「」包起来。只挑最能代表他态度的，不要转述。',
          '',
          '要求：某一栏没有内容就写「无」，不要编；不要客套；不要写「用户」两个字，直接写事。',
          '如果这几天是同一件事在推进，四栏都围绕这件事写。',
          '直接输出这四行，不要标题、不要 markdown。',
          '',
          material.slice(0, 6000),
        ].join('\n')
        const r = typeof ask === 'function' ? await ask(prompt) : { ok: false, why: '没有模型可用' }
        const text = r && r.ok ? String(r.text || '').trim() : ''
        // 存在哪一天下面：材料里最新那天（没有就用昨天）。
        const stampDate = (got && typeof got.date === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(got.date) ? got.date : to)
        if (!text) {
          // 没有模型也要留下东西：直接把材料截短存下来，比什么都没有强。
          state.days = state.days.filter((d) => d.date !== stampDate)
          state.days.push({ date: stampDate, text: material.slice(0, 1200), at: Date.now(), model: false })
          state.lastDate = today
          state.lastError = String((r && r.why) || '模型没给出摘要')
          save()
          log?.(`每日蒸馏没有模型摘要，先存了原始记录：${state.lastError}`)
          return { ok: true, text: state.days[state.days.length - 1].text, why: state.lastError }
        }
        state.days = state.days.filter((d) => d.date !== stampDate)
        state.days.push({ date: stampDate, text, at: Date.now(), model: true })
        state.days.sort((a, b) => (a.date < b.date ? -1 : 1))
        if (state.days.length > KEEP_DAYS) state.days = state.days.slice(-KEEP_DAYS)
        state.lastDate = today
        state.lastError = ''
        save()
        log?.(`每日蒸馏完成：${span} → 记在 ${stampDate}，${text.length} 字，耗时 ${Date.now() - startedAt}ms`)
        return { ok: true, text }
      } catch (e) {
        state.lastError = String(e?.message || e)
        save()
        log?.(`每日蒸馏失败：${state.lastError}`)
        return { ok: false, why: state.lastError }
      } finally {
        running = null
      }
    })()
    return running
  }

  return { file, maybeDistill, recent, status, dayKey, shiftDay }
}
