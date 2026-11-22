/**
 * 工作台历史会话的本地检索索引。
 *
 * ── 为什么要有这个东西 ───────────────────────────────────────────
 * 原来的检索是把每个会话的整段日志交给 sessionQuery.filterEvents 字面扫描。
 * 本机 31 个 session.v4.jsonl.zstd 共 92.5 MB，filterEvents 每次都要把多帧
 * zstd 全部解压再回放，实测：搜一个不存在的词要 5634 ms，搜「壁纸」2637 ms。
 *
 * 但解压出来是 290 MB 文本，其中真正的人话只有 1.4 MB —— 剩下全是工具调用、
 * 注入消息、JSON 外壳。所以这里只抽「用户说的话」和「助手回的正文」，
 * 存成几十 KB 的 JSON 索引，之后搜索就是纯内存 indexOf。
 *
 * 实测（2026-11-14，本机）：
 *   冷建（解压 92 MB + 抽正文 + 落盘）  3665 ms  ← 只发生在第一次
 *   索引文件合计                         2.3 MB
 *   热载（读回索引）                     15 ms
 *   搜索一次                             0.5 – 0.8 ms
 *
 * ── 为什么不用官方 FTS5 ──────────────────────────────────────────
 * `@deepseek-ai/dsh-session-query-sqlite` 写死 tokenize = 'unicode61'，
 * 而这个分词器把一整段连续中文当成一个 token：
 *   「今天早上我看了那个壁纸，效果不错 CSS selector bug」
 *   → ["bug","css","selector","今天早上我看了那个壁纸","效果不错"]
 * 于是搜「壁纸」「工作台」全部 0 命中，只有把整句一字不差打进去才命中。
 * 换成 trigram 能切中文，但建 290 MB 索引要 79.6 秒，查询 155–261 ms，
 * 比现在这条路慢两个数量级。所以中文检索不能指望 FTS5 默认分词器。
 *
 * ── 其它设计约束 ────────────────────────────────────────────────
 * 1. 索引是纯缓存：删掉、损坏、版本变了，都只是重建，绝不影响正本会话日志。
 * 2. 任何一步失败都不抛 —— 调用方要能安静地降级回 filterEvents。
 * 3. 只读会话日志，从不写回；索引目录里只有它自己的子目录。
 */

import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

/** 索引格式版本。改了抽取逻辑就加一，老文件会整体重建。 */
const INDEX_VERSION = 1

/** 索引目录名（放在 wilbot 的 plugins-data 下）。 */
const INDEX_DIR_NAME = 'search-index'

const collapse = (s) => String(s || '').replace(/\s+/g, ' ').trim()

/**
 * 从一条原始会话事件里抽出「值得检索的正文」。
 *
 * 只认两种：
 *   - user/message，且 source.kind 为 undefined 或 'user'
 *     （kind 是 plugin:xxx / time-context / runtime-context 的都是框架注入，
 *      界面上也已经整条丢弃，见 client.js 的 eventToMessage）
 *   - assistant/message 的 content 里 type === 'text' 的块
 * 工具调用（tool-call / tool/result）、推理过程（reasoning）一律不进索引：
 * 它们占体积的 99%，但对「上次那个事是什么」这类检索没有帮助。
 */
function extractDoc(event) {
  if (!event || typeof event !== 'object') return null
  const type = event.type
  if (type === 'user/message') {
    const kind = event.data?.source?.kind
    if (kind !== undefined && kind !== 'user') return null
    const text = collapse(
      (event.data?.content || [])
        .filter((b) => b && b.type === 'text')
        .map((b) => String(b.text || ''))
        .join(' '),
    )
    if (!text) return null
    return { role: 'u', text }
  }
  if (type === 'assistant/message') {
    const text = collapse(
      (event.data?.message?.content || [])
        .filter((b) => b && b.type === 'text')
        .map((b) => String(b.text || ''))
        .join(' '),
    )
    if (!text) return null
    return { role: 'a', text }
  }
  return null
}

/** 事件时间戳（不同版本字段名不完全一致，按可能性依次取）。 */
function eventTime(event) {
  const raw = event?.time ?? event?.at ?? event?.ts ?? event?.data?.time ?? event?.data?.at
  const n = typeof raw === 'number' ? raw : Date.parse(String(raw || ''))
  return Number.isFinite(n) ? n : 0
}

export function createSearchIndex({ dataDir, log } = {}, { readEvents = null } = {}) {
  const say = (msg) => {
    try {
      log?.(msg)
    } catch {}
  }
  const dir = join(dataDir, INDEX_DIR_NAME)

  const stats = {
    enabled: false,
    built: 0, // 本次进程里重建过的会话数
    reused: 0, // 直接命中已有索引的会话数
    docs: 0, // 索引里的正文条数
    bytes: 0, // 索引文件合计大小
    buildMs: 0, // 最近一次建索引耗时
    searchMs: 0, // 最近一次搜索耗时
    searches: 0,
    lastError: '',
  }

  /** 内存里的索引：sessionId -> { stamp, docs: [[seq, role, text, time]] } */
  const cache = new Map()
  let priming = null

  const fileOf = (sessionId) => join(dir, `${sessionId}.json`)

  /**
   * 这一条会话现在的索引是不是还有效。
   * stamp 由调用方给：优先文件 mtime+size（会话日志一追加就变），
   * 拿不到文件时退回会话的 updatedAt。
   */
  const isFresh = (sessionId, stamp) => {
    const hit = cache.get(sessionId)
    return !!(hit && hit.stamp === stamp && hit.docs)
  }

  /** 从磁盘读回索引文件（热启动走这条，15 ms 级别）。 */
  const loadFromDisk = (sessionId, stamp) => {
    const file = fileOf(sessionId)
    if (!existsSync(file)) return null
    try {
      const parsed = JSON.parse(readFileSync(file, 'utf8'))
      if (!parsed || parsed.version !== INDEX_VERSION) return null
      if (parsed.stamp !== stamp) return null // 会话变了，索引过期
      if (!Array.isArray(parsed.docs)) return null
      const docs = parsed.docs.map((d, i) => [Number(d[0] ?? i), String(d[1] || 'a'), String(d[2] || ''), Number(d[3] || 0)])
      return { stamp, docs }
    } catch {
      return null
    }
  }

  const saveToDisk = (sessionId, entry) => {
    try {
      mkdirSync(dir, { recursive: true })
      writeFileSync(fileOf(sessionId), JSON.stringify({ version: INDEX_VERSION, stamp: entry.stamp, docs: entry.docs }), 'utf8')
      return true
    } catch (e) {
      stats.lastError = String(e?.message || e)
      return false
    }
  }

  /** 真正去读一次会话日志并抽正文。这是唯一慢的一步。 */
  const build = async (sessionId, stamp) => {
    if (typeof readEvents !== 'function') return null
    let events = null
    try {
      events = await readEvents(sessionId)
    } catch (e) {
      stats.lastError = String(e?.message || e)
      return null
    }
    // 读不出来就**不缓存**，直接算建失败（进 missing，调用方走降级）。
    // 这里千万不能存一个「0 条正文」的空索引：stamp 没变的话它再也不会重建，
    // 那条会话就永久搜不到了 —— 沉默地少搜几条，比慢更糟。
    if (!Array.isArray(events)) {
      stats.lastError = stats.lastError || '会话日志读不出来'
      return null
    }
    const list = Array.isArray(events) ? events : []
    const docs = []
    let seq = 0
    for (const event of list) {
      const doc = extractDoc(event)
      if (!doc) continue
      docs.push([seq++, doc.role, doc.text, eventTime(event)])
    }
    const entry = { stamp, docs }
    cache.set(sessionId, entry)
    saveToDisk(sessionId, entry)
    stats.built += 1
    stats.docs += docs.length
    return entry
  }

  /**
   * 确保这批会话的索引是最新的。
   * sessions: [{ sessionId, stamp }]；stamp 变了才重建，没变的直接读盘或复用内存。
   *
   * 返回里带 `missing` —— 建不出索引的那些会话（日志读不出来、服务没挂载、
   * 文件损坏……）。调用方必须拿它去走降级路径：沉默地少搜几条会话，
   * 比慢更糟 —— 用户会得到「没找到」这个错误结论。
   * 永不抛。
   */
  /**
   * 把控制权还给事件循环一次。
   *
   * 为什么必须有这个：`readEvents` → `sq.readSession()` 内部是**同步**的
   * zstd 解压 + structuredClone + 逐事件快照（2026-11-18 实测：单个 29.5MB
   * 的会话日志同步解压就要 762ms）。建索引的循环如果一口气跑完，整段
   * 时间 Host 事件循环是死的 —— 前端所有 HTTP 请求都排队，表现就是
   * 用户「新一天打开面板，消息发不出去、输入框打不进字」。
   */
  const yieldNow = () => new Promise((resolve) => setImmediate(resolve))

  const ensure = async (sessions, options = {}) => {
    const startedAt = Date.now()
    const missing = []
    let changed = 0
    let reused = 0
    // yieldEvery=1 表示每建/读一个会话就让出一次事件循环。
    // 默认 0 = 老行为（一口气跑完），只有预热路径才需要打开。
    const yieldEvery = Math.max(0, Number(options.yieldEvery) || 0)
    for (const item of Array.isArray(sessions) ? sessions : []) {
      const sessionId = String(item?.sessionId || '')
      if (!sessionId) continue
      const stamp = String(item?.stamp ?? '')
      if (isFresh(sessionId, stamp)) {
        reused += 1
        // 内存里有、但磁盘上的索引文件被别人删了（用户清缓存、或整个目录被删）：
        // 补写一份回去。否则这一轮全靠内存，下次重启还得重头解压 92 MB。
        if (!existsSync(fileOf(sessionId))) saveToDisk(sessionId, cache.get(sessionId))
        continue
      }
      const fromDisk = loadFromDisk(sessionId, stamp)
      if (fromDisk) {
        cache.set(sessionId, fromDisk)
        reused += 1
        continue
      }
      changed += 1
      const entry = await build(sessionId, stamp)
      if (!entry) missing.push(sessionId)
      if (yieldEvery > 0 && (changed % yieldEvery) === 0) await yieldNow()
    }
    stats.enabled = true
    stats.built = changed
    stats.reused = reused
    if (changed) stats.buildMs = Date.now() - startedAt
    // 统计每次都要重算：热载路径（changed === 0）走的是「直接从磁盘读回」，
    // 那时 docs 还是 0，状态页会显示成「有 31 个会话但 0 条正文」，很误导。
    recountDocs()
    recountBytes()
    return { changed, ms: Date.now() - startedAt, missing }
  }

  /** 索引文件合计大小 + 正文条数（只统计当前内存里的）。 */
  let bytesDirty = true
  const recountBytes = () => {
    let total = 0
    try {
      for (const name of readdirSync(dir)) {
        try {
          total += statSync(join(dir, name)).size
        } catch {}
      }
    } catch {}
    stats.bytes = total
    bytesDirty = false
  }

  const recountDocs = () => {
    let n = 0
    for (const entry of cache.values()) n += entry.docs.length
    stats.docs = n
    return n
  }

  /**
   * 载入时预热：把已知会话的索引提前建好，第一次搜索就不用等 3.6 秒。
   *
   * **每个会话之间让出一次事件循环**（yieldEvery = 1）。2026-11-18 实测：
   * 20 个最近会话同步解压合计 1654ms，期间 setInterval(10ms) 一次都没触发
   * ——整段时间 Host 是死的，前端连 `/session` 都拿不到响应，用户看到的是
   * 「新一天打开面板，输入框打不进字」。这一分片之后，同一段活仍要 1.6 秒，
   * 但被切成了 20 段，中间能处理请求。
   */
  const prime = (sessions) => {
    if (priming) return priming
    priming = (async () => {
      await ensure(sessions, { yieldEvery: 1 })
      recountDocs()
      if (bytesDirty) recountBytes()
      say(`检索索引就绪：${cache.size} 个会话 / ${stats.docs} 条正文 / ${(stats.bytes / 1024).toFixed(0)} KB（${stats.buildMs} ms 建了 ${stats.built} 个）`)
      return stats
    })().catch((e) => {
      stats.lastError = String(e?.message || e)
      say(`检索索引预热失败，将降级为字面扫描：${stats.lastError}`)
      return stats
    })
    return priming
  }

  /**
   * 在已索引的会话里搜一个词。
   *
   * 语义和原来 filterEvents 那条路一致：子串、不区分大小写、
   * 一条会话最多报两条命中（避免某个长会话把结果全占了）。
   * 返回 null 表示索引不可用，调用方应该降级。
   */
  const search = (keyword, { sessionIds = null, perSession = 2, limit = 8 } = {}) => {
    const word = String(keyword || '').trim()
    const needle = word.toLowerCase()
    if (!needle) return []
    const startedAt = Date.now()
    const hits = []
    const allow = Array.isArray(sessionIds) ? new Set(sessionIds.map(String)) : null
    for (const [sessionId, entry] of cache) {
      if (allow && !allow.has(sessionId)) continue
      let taken = 0
      for (const [seq, role, text, time] of entry.docs) {
        const at = text.toLowerCase().indexOf(needle)
        if (at < 0) continue
        let around = text
        if (at > 60) around = '…' + text.slice(Math.max(0, at - 40), at + 120) + '…'
        else if (text.length > 180) around = text.slice(0, 180) + '…'
        hits.push({ sessionId, seq, role, time, text: around })
        taken += 1
        if (taken >= perSession) break
      }
      if (hits.length >= limit) break
    }
    stats.searchMs = Date.now() - startedAt
    stats.searches += 1
    return hits.slice(0, limit)
  }

  /** 某个会话的索引是否已就绪（就绪才敢用 search 代替字面扫描）。 */
  const has = (sessionId) => {
    const hit = cache.get(String(sessionId || ''))
    return !!(hit && Array.isArray(hit.docs))
  }

  /**
   * 清掉索引目录（面板/调试用，绝不碰会话正本）。
   */
  const reset = () => {
    cache.clear()
    stats.built = 0
    stats.reused = 0
    stats.docs = 0
    stats.bytes = 0
    priming = null
    try {
      if (existsSync(dir)) rmSync(dir, { recursive: true, force: true })
      return { ok: true, dir }
    } catch (e) {
      return { ok: false, why: String(e?.message || e) }
    }
  }

  return {
    dir,
    ensure,
    prime,
    search,
    reset,
    has,
    recoverable: true,
    isReady: () => cache.size > 0,
    status: () => ({ ...stats, sessions: cache.size, dir }),
  }
}
