/**
 * 记忆的时间语义：valid_from / valid_to / superseded_by。
 *
 * 为什么不做成「给七张表加列」——
 *
 *   那七张表是 meow-memory 的 schema。2026-12-03 已经定下原则：
 *   不改它的源码、不换掉它（升级会覆盖，而且它是别人的包）。
 *   可是「你改口了」这件事必须能被认出来，否则检索到一条 11 月的旧说法
 *   和一条 12 月的新说法，我只能二选一，选错了就是骗人。
 *
 * 好消息：这些时间语义**在数据里本来就存在**，只是从来没人算过。
 *
 *   - `created_at`   = 这条是什么时候学到的   → valid_from
 *   - `updated_at`   = 这条最后一次被改动的时间 → 归档/改写时刻 → valid_to（仅对非 active 有意义）
 *   - `editHistory_infoFrom` = `dream-update-dcd9e970-turnRange(238,296)` 这样的记账串
 *
 * 最后那个字段是钥匙。同一批（同一个会话 + 同一个轮次区间）里如果同时出现
 *
 *     dream-archive   project wilbot quotes  0mx62z29l
 *     dream-update    project wilbot quotes  0mx64q1y3   ← 新写的
 *
 * 那就是一次**明确的改口**：新的那条取代了旧的那条。这不是猜的，
 * 是 dream 自己写下来的账。本文档里所有 superseded_by 都只从这种账里推，
 * 推不出来就留空 —— 宁可没有，也不要编一条假的血缘。
 *
 * 实测（2026-12-04，真实库 1170 条）：216 条非 active 的 updated_at **全部**大于
 * created_at，且 23 个 dream 批次里有 4 个是「同批 archive + remember/update」。
 */

/**
 * 解析 editHistory_infoFrom。
 *
 * 格式（多条用 `;` 拼）：`<动作>-<会话前 8 位>-<turnRange(起,止)|turn(序号)>`
 * 例：`dream-update-dcd9e970-turnRange(238,296); jot-update-dcd9e970-turn(317)`
 *
 * 认不出来的返回 null 而不是瞎猜 —— 这个字段偶尔会有手写内容。
 */
function parseEdits(raw) {
  const text = String(raw || '').trim()
  if (!text) return []
  const out = []
  for (const part of text.split(';')) {
    const m = part.trim().match(/^([a-z][a-z-]*)-([0-9a-f]{8})-(turnRange|turn)\(([0-9,]+)\)$/)
    if (!m) continue
    out.push({
      action: m[1],              // dream-archive / dream-update / reflect-remember / jot-update …
      session: m[2],             // 会话 id 前 8 位
      span: m[3],                // 'turnRange' | 'turn'
      at: m[4],                  // '238,296' | '317'
    })
  }
  return out
}

/** 动作 → 「这条被写活了」还是「这条被弄死了」 */
function isWriteAction(action) {
  return /(?:^|-)remember$/.test(action) || /update$/.test(action)
}
function isKillAction(action) {
  return /archive$/.test(action) || /stale$/.test(action)
}

/**
 * 从「同一批动作」里推出改口关系。
 *
 * 一批 = 同一个会话 + 同一个轮次跨度。这一批里如果某个 (table, project, subcategory)
 * 同时有「被弄死的」和「新写的」，就是新旧替换。
 *
 * 为什么要求同一个 subcategory：project 表的 overview / decisions / ops 是三个
 * 不同的槽位，overview 的归档不代表 decisions 被同一条取代。要求同槽位能挡掉
 * 大量假的父子关系。
 */
function deriveSupersede(rows) {
  // 批次键 → 该批里所有动作
  const batches = new Map()
  for (const r of rows) {
    for (const e of r.edits) {
      const key = `${e.session}|${e.span}(${e.at})`
      let arr = batches.get(key)
      if (!arr) {
        arr = []
        batches.set(key, arr)
      }
      arr.push({ row: r, action: e.action })
    }
  }

  const supersededBy = new Map()  // 被取代的 id → 取代它的 id
  const supersedes = new Map()    // 取代者 id → [被取代的 id]

  for (const [key, items] of batches) {
    // 按 (table, project, subcategory) 分槽
    const slots = new Map()
    for (const it of items) {
      const r = it.row
      const slot = `${r.table}|${r.project}|${r.subcategory}`
      let s = slots.get(slot)
      if (!s) {
        s = { dead: [], live: [] }
        slots.set(slot, s)
      }
      if (isKillAction(it.action)) s.dead.push(r.id)
      else if (isWriteAction(it.action)) s.live.push(r.id)
    }
    for (const [, s] of slots) {
      if (!s.dead.length || !s.live.length) continue
      // 一个槽里新写了好几条时，取最后一条（sort 后最靠后的）；同一批里
      // 反复改同一条很常见，取谁当「最终版」都有风险，所以只在恰好一条时连。
      if (s.live.length !== 1) continue
      const survivor = s.live[0]
      for (const d of s.dead) {
        if (d === survivor) continue
        // 已经有了就不覆盖（先到先得，避免跨批次互相打架）
        if (!supersededBy.has(d)) supersededBy.set(d, survivor)
        const list = supersedes.get(survivor) || []
        if (!list.includes(d)) list.push(d)
        supersedes.set(survivor, list)
      }
    }
  }
  return { supersededBy, supersedes }
}

/**
 * @param {object} deps
 * @param {string} deps.dbPath   memory.db 的绝对路径
 * @param {Function} deps.log    (msg) => void
 * @param {Function} [deps.DatabaseSync]  注入用（单测），缺省走 node:sqlite
 */
export function createMemoryTime({ dbPath, log = () => {}, DatabaseSync = null } = {}) {
  const TABLE = ['soul', 'user', 'rules', 'project', 'fact', 'lesson', 'topic']

  let cache = { at: 0, value: null }
  const TTL_MS = 30 * 1000

  const stats = { reads: 0, lastReadAt: 0, lastMs: 0, lastError: '', rows: 0, links: 0 }

  function open() {
    if (!DatabaseSync) throw new Error('这个环境没有 node:sqlite')
    return new DatabaseSync(dbPath, { readOnly: true })
  }

  function readAll() {
    const db = open()
    try {
      const rows = []
      for (const t of TABLE) {
        // 每张表的列不完全一样（soul/user 没有 project，project 多 subcategory），
        // 所以必须现探列，不能硬写 select project。
        const cols = db.prepare(`pragma table_info(${t})`).all().map((c) => c.name)
        const pick = ['id', 'status', 'created_at', 'updated_at', 'editHistory_infoFrom', 'content', 'title']
        if (cols.includes('project')) pick.push('project')
        if (cols.includes('subcategory')) pick.push('subcategory')
        const sql = `select ${pick.join(',')} from ${t}`
        for (const r of db.prepare(sql).all()) {
          rows.push({
            table: t,
            id: String(r.id),
            status: String(r.status || 'active'),
            createdAt: Number(r.created_at) || 0,
            updatedAt: Number(r.updated_at) || 0,
            project: String(r.project || ''),
            subcategory: String(r.subcategory || ''),
            title: String(r.title || ''),
            content: String(r.content || ''),
            edits: parseEdits(r.editHistory_infoFrom),
          })
        }
      }
      return rows
    } finally {
      try { db.close() } catch {}
    }
  }

  function build() {
    const started = Date.now()
    const rows = readAll()
    const byId = new Map(rows.map((r) => [r.id, r]))
    const { supersededBy, supersedes } = deriveSupersede(rows)

    // 给每行挂上时间语义
    for (const r of rows) {
      r.validFrom = r.createdAt
      // 只有非 active 才有「结束时刻」；active 的行 updated_at 是最后一次改写，
      // 不是失效时刻，硬当 valid_to 会读成「它已经过期了」。
      r.validTo = r.status === 'active' ? 0 : r.updatedAt
      r.supersededBy = supersededBy.get(r.id) || ''
      r.supersedes = supersedes.get(r.id) || []
    }

    // 按 (table, project, subcategory) 分槽建时间线，只保留有 2 条以上的槽
    const chains = new Map()
    for (const r of rows) {
      const key = `${r.table}|${r.project}|${r.subcategory}`
      let c = chains.get(key)
      if (!c) {
        c = { table: r.table, project: r.project, subcategory: r.subcategory, items: [] }
        chains.set(key, c)
      }
      c.items.push(r)
    }
    const chainList = []
    for (const [, c] of chains) {
      if (c.items.length < 2) continue
      c.items.sort((a, b) => a.validFrom - b.validFrom)
      chainList.push(c)
    }
    chainList.sort((a, b) => b.items.length - a.items.length)

    // 「真改口链」—— 只从 supersededBy 的边走出去。
    //
    // 和上面 chainList 的区别很关键：chainList 是「同一个槽位有几版」（拿 fact 表说，
    // project=wilbot 这一槽有几百条**互不相干**的事实，按创建时间排下来毫无意义）。
    // 这里只认「A 明确取代了 B」这种边，10 条就是 10 条，没有就是没有。
    const liveRoots = rows.filter((r) => r.status === 'active' && r.supersedes.length > 0)
    const realChains = liveRoots.map((root) => {
      // 收集它（直接或间接）取代过的所有条目，按时间从旧到新摆在 root 前面。
      // 注意 root 可能一次取代好几条（实测 fact 表就有 1 取代 3 的例子），
      // 所以不能只顺着 supersedes[0] 走一条线 —— 那样链里只剩 root 自己。
      const older = []
      const seen = new Set([root.id])
      let frontier = root.supersedes.slice()
      for (let depth = 0; depth < 6 && frontier.length; depth += 1) {
        const next = []
        for (const id of frontier) {
          if (seen.has(id)) continue
          seen.add(id)
          const r = byId.get(id)
          if (!r) continue
          older.push(r)
          for (const pid of r.supersedes) next.push(pid)
        }
        frontier = next
      }
      older.sort((a, b) => a.validFrom - b.validFrom)
      return { root, items: [...older, root] }
    })
    realChains.sort((a, b) => b.root.validFrom - a.root.validFrom)

    const value = {
      rows,
      byId,
      chains: chainList,
      realChains,
      builtAt: Date.now(),
      links: supersededBy.size,
    }
    stats.rows = rows.length
    stats.links = supersededBy.size
    return value
  }

  function load(force = false) {
    const now = Date.now()
    if (!force && cache.value && now - cache.at < TTL_MS) return cache.value
    stats.reads += 1
    stats.lastReadAt = now
    const started = Date.now()
    try {
      const v = build()
      cache = { at: now, value: v }
      stats.lastMs = Date.now() - started
      stats.lastError = ''
      return v
    } catch (e) {
      stats.lastMs = Date.now() - started
      stats.lastError = String(e?.message || e)
      log(`记忆时间线读不了：${stats.lastError}`)
      return cache.value || { rows: [], byId: new Map(), chains: [], builtAt: 0, links: 0 }
    }
  }

  /** 一条记忆的完整血缘：它取代了谁、被谁取代了 */
  function history(id, { depth = 6 } = {}) {
    const v = load()
    const start = v.byId.get(String(id))
    if (!start) return { ok: false, why: `没找到这条记忆：${id}` }

    const up = []      // 往新的方向：谁取代了我
    let cur = start
    for (let i = 0; i < depth && cur.supersededBy; i += 1) {
      const next = v.byId.get(cur.supersededBy)
      if (!next) break
      up.push(next)
      cur = next
    }
    const down = []    // 往旧的方向：我取代了谁
    let frontier = [start]
    for (let i = 0; i < depth && frontier.length; i += 1) {
      const next = []
      for (const f of frontier) {
        for (const pid of f.supersedes) {
          const prev = v.byId.get(pid)
          if (prev && !down.includes(prev)) {
            down.push(prev)
            next.push(prev)
          }
        }
      }
      frontier = next
    }
    down.sort((a, b) => a.validFrom - b.validFrom)

    const chain = [...down, start, ...up]
    return {
      ok: true,
      id: start.id,
      table: start.table,
      project: start.project,
      subcategory: start.subcategory,
      length: chain.length,
      hasHistory: chain.length > 1,
      chain: chain.map((r) => ({
        id: r.id,
        status: r.status,
        validFrom: r.validFrom,
        validTo: r.validTo,
        title: r.title,
        content: r.content,
        isCurrent: r.status === 'active',
      })),
    }
  }

  /** 某个槽位（project + subcategory）的时间线原文 */
  function timeline({ table = '', project = '', subcategory = '', limit = 12 } = {}) {
    const v = load()
    const hit = v.chains.filter((c) => {
      if (table && c.table !== table) return false
      if (project && c.project !== project) return false
      if (subcategory && c.subcategory !== subcategory) return false
      return true
    })
    hit.sort((a, b) => b.items.length - a.items.length)
    return {
      ok: true,
      total: hit.length,
      chains: hit.slice(0, limit).map((c) => ({
        table: c.table,
        project: c.project,
        subcategory: c.subcategory,
        count: c.items.length,
        items: c.items.map((r) => ({
          id: r.id,
          status: r.status,
          validFrom: r.validFrom,
          validTo: r.validTo,
          supersededBy: r.supersededBy,
          content: r.content,
        })),
      })),
    }
  }

  return {
    load,
    history,
    timeline,
    status: () => ({
      dbPath,
      hasSqlite: !!DatabaseSync,
      ttlMs: TTL_MS,
      cached: !!cache.value,
      cachedRows: cache.value ? cache.value.rows.length : 0,
      chains: cache.value ? cache.value.chains.length : 0,
      links: stats.links,
      reads: stats.reads,
      lastReadAt: stats.lastReadAt,
      lastMs: stats.lastMs,
      lastError: stats.lastError,
    }),
    // 只给单测用
    _parseEdits: parseEdits,
    _deriveSupersede: deriveSupersede,
  }
}
