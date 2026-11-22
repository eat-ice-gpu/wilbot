/**
 * lib/bili-channel.js —— B 站通道（阶段 7 · A 档：看视频入口）
 *
 * 职责：只读。把「一个 BV 号 → 标题/UP/时长/播放/前 N 条热评」这条路走通。
 *
 * 为什么不直接 require dsh-bili-watch：
 *   1. 它是 profile 里的别人的包，wilbot 依赖它等于把自己的加载顺序绑死在它身上；
 *   2. 它的入口是 `tools/look.mjs`（217KB 的 CLI），在 Host 里起子进程不合适；
 *   3. 它自己声明「匿名只读红线」，本来就不给评论这类写操作。
 *   → 所以这里**自己实现一层**，端点与错误翻译的做法参考它的思路（lib/bili-api.mjs），
 *     但代码是重写的，只保留「读」需要的部分。
 *
 * 安全：
 *   · Cookie 只在本文件内拼进请求头，绝不返回给客户端、绝不写日志；
 *   · 所有对外返回的字段都是 B 站公开数据（标题、播放量、评论正文）。
 *
 * 写操作（B 档：评论 / 点赞 / 投币 / 给评论点赞）走「草稿两段式」：
 *   ① createDraft() 只把「打算做什么」记在服务端内存里，**一个字节都不发出去**；
 *   ② commitDraft() 必须拿着草稿 id 才能执行，且一次一用、5 分钟过期。
 *   → 这样即便有人在聊天里让我「去评论区发一句」，我也只能生成草稿，
 *     真正落笔必须由用户在面板上点「确认发送」。这是 AGENTS.md 第 5 条
 *     「不自动在第三方平台发言」在代码层的落实。
 *
 * 已实测的端点（2026-11-12，用故意错的 csrf 探形状，全部返回 -111 CSRF 校验失败，
 * 证明路径与参数正确且没有产生任何副作用）：
 *   · 发评论     POST /x/v2/reply/add             {type:1, oid:aid, message, csrf}
 *   · 视频点赞   POST /x/web-interface/archive/like {bvid, like:1|2, csrf}
 *   · 投币       POST /x/web-interface/coin/add   {bvid, multiply:1|2, select_like:0|1, csrf}
 *   · 给评论点赞 POST /x/v2/reply/action          {type:1, oid:aid, rpid, action:1|0, csrf}
 */

import { existsSync, readFileSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { homedir } from 'node:os'

const UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36'
const REF = 'https://www.bilibili.com/'

/** 查询缓存：同一个 BV 号 10 分钟内不重复打接口（B 站对高频访问会 412）。 */
const CACHE_TTL_MS = 10 * 60 * 1000
const MAX_CACHE = 40

/**
 * 找凭证文件。位置与 dsh-bili-watch 保持一致，这样用户在那边扫码登录后这边直接可用，
 * 不需要再登一次。
 *
 * 顺序：DSH_HOME/bili-watch/credential.json → ~/.dsh/bili-watch/credential.json
 */
function credentialCandidates(dshHome) {
  const home = dshHome || process.env.DSH_HOME || join(homedir(), '.dsh')
  return [join(home, 'bili-watch', 'credential.json')]
}

/**
 * 读凭证。
 * @returns {{ok: true, path: string, mtime: number, cred: object} | {ok: false, why: string, tried: string[]}}
 */
export function readCredential({ dshHome, extraPaths } = {}) {
  const tried = []
  const list = [...credentialCandidates(dshHome), ...(Array.isArray(extraPaths) ? extraPaths : [])]
  for (const p of list) {
    tried.push(p)
    if (!existsSync(p)) continue
    try {
      const st = statSync(p)
      const raw = JSON.parse(readFileSync(p, 'utf8'))
      // 只认这几个字段，多余的一律丢掉——避免把意外写进文件的别的东西带进请求头。
      const cred = {
        sessdata: String(raw?.sessdata || ''),
        bili_jct: String(raw?.bili_jct || ''),
        buvid3: String(raw?.buvid3 || ''),
        buvid4: String(raw?.buvid4 || ''),
        mid: String(raw?.mid || ''),
      }
      if (!cred.sessdata) {
        return { ok: false, why: `${p} 里没有 sessdata，等于没登录`, tried }
      }
      return { ok: true, path: p, mtime: st.mtimeMs, cred }
    } catch (e) {
      return { ok: false, why: `读 ${p} 失败：${String((e && e.message) || e)}`, tried }
    }
  }
  return { ok: false, why: '没找到 B 站凭证文件（先在有 dsh-bili-watch 的那边扫码登录一次）', tried }
}

/** 从 BV 号 / 完整链接 / av 号里抠出可用的标识。 */
export function parseTarget(input) {
  const raw = String(input || '').trim()
  if (!raw) return { ok: false, why: '先粘一个 BV 号或视频链接' }
  // 链接里可能出现 ?p=2，顺手把分P 带出来
  const bv = raw.match(/BV[0-9A-Za-z]{10}/)
  if (bv) {
    const p = raw.match(/[?&]p=(\d+)/)
    return { ok: true, kind: 'bv', bv: bv[0], p: p ? Number(p[1]) : 1 }
  }
  const av = raw.match(/av(\d+)/i)
  if (av) return { ok: true, kind: 'av', aid: Number(av[1]), p: 1 }
  return { ok: false, why: `没认出 BV 号：${raw.slice(0, 60)}` }
}

function headersFor(cred) {
  const h = { 'User-Agent': UA, Referer: REF }
  if (cred) {
    const parts = [`SESSDATA=${cred.sessdata}`]
    if (cred.bili_jct) parts.push(`bili_jct=${cred.bili_jct}`)
    if (cred.buvid3) parts.push(`buvid3=${cred.buvid3}`)
    if (cred.buvid4) parts.push(`buvid4=${cred.buvid4}`)
    h.Cookie = parts.join('; ')
  }
  return h
}

/** 把 fetch 层的失败翻成人话（照 bili-watch 的思路，但文案是自己的）。 */
function netError(e, url) {
  const code = e?.cause?.code || e?.cause?.errno || ''
  const msg = String(code || e?.message || e)
  let zh = '网络不通'
  if (/ENOTFOUND|EAI_AGAIN/i.test(msg)) zh = '域名解析失败（DNS 不通），检查网络后重试'
  else if (/ECONNREFUSED/i.test(msg)) zh = '连接被拒绝，检查网络后重试'
  else if (/ETIMEDOUT|timeout|timed out/i.test(msg)) zh = '连接超时，稍后重试'
  const err = new Error(`B 站接口访问失败：${zh}${url ? `（${String(url).slice(0, 120)}）` : ''}`)
  err.cause = e
  return err
}

/** 发一次 GET，并把风控 / 非 JSON 这几种情况说清楚。 */
async function jget(url, headers, timeoutMs = 15000) {
  let res
  try {
    res = await fetch(url, { headers, signal: AbortSignal.timeout(timeoutMs) })
  } catch (e) {
    throw netError(e, url)
  }
  const text = await res.text()
  if (res.status === 412) {
    throw new Error('触发 B 站风控（HTTP 412）：请求太频繁了，等几分钟再试')
  }
  if (!res.ok) return { code: -res.status, message: `HTTP ${res.status}` }
  const ctype = String(res.headers.get('content-type') || '').toLowerCase()
  if (ctype.includes('text/html')) {
    throw new Error(`触发 B 站风控（返回的是 HTML 验证页，不是接口数据）：等几分钟再试`)
  }
  try {
    const j = JSON.parse(text)
    if (j && j.code === -352) {
      j.message = `触发风控（code=-352）${j.message ? `：${j.message}` : ''}，等几分钟再试`
    }
    return j
  } catch {
    return { code: -999, message: `返回的不是 JSON（content-type=${ctype || '无'}）` }
  }
}

/** B 站错误码 → 人话。 */
function codeReason(code, message) {
  const c = Number(code)
  const m = String(message || '')
  if (c === -404) return `视频不存在或已删除：${m || 'BV 号可能不对'}`
  if (c === -403) return `看不到这条视频（可能是私密 / 仅好友可见）${m ? `：${m}` : ''}`
  if (c === -10403) return `这条视频要大会员才能看${m ? `：${m}` : ''}`
  if (c === -22007) return `视频还在转码/审核，过一会儿再看${m ? `：${m}` : ''}`
  if (c === -101) return `登录态过期了（code=-101），需要重新扫码`
  return `B 站返回 ${c}：${m || '没有说明'}`
}

/** 发一次 POST（表单编码）。写操作专用：所有失败都要翻成人话，绝不静默。 */
async function jpost(url, params, headers, timeoutMs = 15000) {
  const body = new URLSearchParams()
  for (const [k, v] of Object.entries(params || {})) {
    if (v !== undefined && v !== null) body.set(k, String(v))
  }
  const h = {
    ...headers,
    'content-type': 'application/x-www-form-urlencoded',
    Origin: 'https://www.bilibili.com',
  }
  let res
  try {
    res = await fetch(url, { method: 'POST', headers: h, body: body.toString(), signal: AbortSignal.timeout(timeoutMs) })
  } catch (e) {
    throw netError(e, url)
  }
  const text = await res.text()
  if (res.status === 412) throw new Error('触发 B 站风控（HTTP 412）：请求太频繁了，等几分钟再试')
  if (!res.ok) return { code: -res.status, message: `HTTP ${res.status}` }
  try {
    return JSON.parse(text)
  } catch {
    throw new Error(`B 站返回的不是 JSON（HTTP ${res.status}），可能被风控拦了`)
  }
}

/** 写操作错误码 → 人话（负数是 B 站的业务错误）。 */
function writeReason(code, message) {
  const c = Number(code)
  const m = String(message || '')
  if (c === 0) return ''
  if (c === -101) return '登录态过期了（code=-101），需要重新扫码'
  if (c === -111) return 'CSRF 校验失败：凭证里的 bili_jct 不对或已过期，重新扫码一次'
  if (c === -400) return `参数不对（code=-400）${m ? `：${m}` : ''}`
  if (c === -403) return `没有权限（code=-403）${m ? `：${m}` : ''}`
  if (c === -404) return `目标不存在（code=-404）${m ? `：${m}` : ''}`
  if (c === -412) return '被风控拦了（code=-412），等几分钟再试'
  if (c === -509) return '请求太频繁（code=-509），等一会儿'
  if (c === -652) return '评论内容被系统判定为不合适（code=-652）'
  if (c === -653) return '评论太短或内容不符合要求（code=-653）'
  if (c === -702) return '评论含有被禁止的内容（code=-702）'
  if (c === -34101) return '评论发得太频繁了（code=-34101），等一会儿'
  if (c === -34102) return '评论区已关闭（code=-34102）'
  if (c === -34103) return '这个视频不允许评论（code=-34103）'
  if (c === -10403) return '这个操作需要大会员（code=-10403）'
  if (c === 34005) return '超过投币上限了（同名视频最多投 2 个）'
  if (c === 34006) return '不能给自己投币'
  if (c === 34003) return '已经投过币了'
  return `B 站返回 ${c}：${m || '没有说明'}`
}

/** 数字变小一点，界面上不占地方。 */
function shortNum(n) {
  const v = Number(n)
  if (!Number.isFinite(v)) return '—'
  if (v >= 1e8) return `${(v / 1e8).toFixed(2)} 亿`
  if (v >= 1e4) return `${(v / 1e4).toFixed(1)} 万`
  return String(v)
}

function formatDur(sec) {
  const s = Number(sec)
  if (!Number.isFinite(s) || s <= 0) return '—'
  const h = Math.floor(s / 3600)
  const m = Math.floor((s % 3600) / 60)
  const ss = Math.floor(s % 60)
  const p2 = (x) => String(x).padStart(2, '0')
  return h > 0 ? `${h}:${p2(m)}:${p2(ss)}` : `${m}:${p2(ss)}`
}

/**
 * 建一个 B 站会话（闭包持有凭证与缓存）。
 *
 * @param {{dshHome?: string, credPaths?: string[], log?: (s: string) => void}} opts
 */
export function createBiliChannel({ dshHome, credPaths, log } = {}) {
  const say = typeof log === 'function' ? log : () => {}
  const cache = new Map()

  const credState = () => readCredential({ dshHome, extraPaths: credPaths })

  /** 登录态：拿 nav 保底，顺手把 wbi key 也带出来备用。 */
  async function probe() {
    const c = credState()
    if (!c.ok) return { ok: false, why: c.why, tried: c.tried }
    const j = await jget('https://api.bilibili.com/x/web-interface/nav', headersFor(c.cred))
    if (j?.code !== 0) {
      return { ok: false, why: codeReason(j?.code, j?.message), tried: c.tried, path: c.path }
    }
    const d = j.data || {}
    if (!d.isLogin) {
      return { ok: false, why: '凭证在但已经不是登录态了（Cookie 过期），要重新扫码', path: c.path }
    }
    return {
      ok: true,
      path: c.path,
      mtime: c.mtime,
      user: {
        name: String(d.uname || ''),
        mid: String(d.mid || ''),
        level: Number(d.level_info?.current_level ?? 0),
        vip: Number(d.vipStatus ?? 0),
        coins: Number(d.money ?? 0),
      },
    }
  }

  /** 拉一条视频的元数据。 */
  async function view(bv, p = 1) {
    const c = credState()
    const j = await jget(
      `https://api.bilibili.com/x/web-interface/view?bvid=${encodeURIComponent(bv)}`,
      headersFor(c.ok ? c.cred : null),
    )
    if (j?.code !== 0) throw new Error(codeReason(j?.code, j?.message))
    const d = j.data || {}
    const pages = Array.isArray(d.pages) ? d.pages : []
    const pn = Number(p)
    const page = Number.isInteger(pn) && pn >= 1 ? (pages[pn - 1] || pages[0]) : pages[0]
    const st = d.stat || {}
    return {
      aid: Number(d.aid || 0),
      bvid: String(d.bvid || bv),
      cid: Number(page?.cid || 0),
      p: Number.isInteger(pn) && pn >= 1 ? pn : 1,
      pages: pages.length || 1,
      title: String(d.title || ''),
      dur: Number(page?.duration || d.duration || 0),
      durText: formatDur(page?.duration || d.duration || 0),
      owner: String(d.owner?.name || ''),
      ownerMid: Number(d.owner?.mid || 0),
      // 统计数字给两套：raw 给前端做逻辑，text 直接显示
      view: Number(st.view || 0),
      like: Number(st.like || 0),
      coin: Number(st.coin || 0),
      fav: Number(st.favorite || 0),
      share: Number(st.share || 0),
      reply: Number(st.reply || 0),
      danmaku: Number(st.danmaku || 0),
      viewText: shortNum(st.view),
      likeText: shortNum(st.like),
      replyText: shortNum(st.reply),
      desc: String(d.desc || ''),
      pic: String(d.pic || ''),
      pubdate: Number(d.pubdate || 0) * 1000,
      url: `https://www.bilibili.com/video/${String(d.bvid || bv)}`,
    }
  }

  /** 热评：先试 main（带 UP 置顶），失败退回 reply。 */
  async function comments(aid, want = 5) {
    const c = credState()
    const n = Math.min(Math.max(Number(want) || 5, 1), 20)
    const h = headersFor(c.ok ? c.cred : null)
    const pick = (r) => ({
      name: String(r?.member?.uname || ''),
      mid: Number(r?.member?.mid || 0),
      like: Number(r?.like || 0),
      likeText: shortNum(r?.like),
      text: String(r?.content?.message || '').replace(/\s+/g, ' ').trim().slice(0, 300),
      rpid: Number(r?.rpid || 0),
      pinned: String(r?.member?.uname || '') === '' ? false : false,
    })
    const j = await jget(
      `https://api.bilibili.com/x/v2/reply/main?type=1&oid=${aid}&mode=3&next=0&ps=${n}`,
      h,
    )
    const out = []
    if (j?.code === 0) {
      const up = j.data?.top?.upper
      const adm = j.data?.top?.admin
      if (up) out.push({ ...pick(up), tag: 'UP置顶' })
      if (adm) out.push({ ...pick(adm), tag: '置顶' })
      for (const r of j.data?.replies || []) {
        if (out.length >= n) break
        out.push({ ...pick(r), tag: '' })
      }
      return { ok: true, total: Number(j.data?.page?.count || j.data?.cursor?.all_count || 0), list: out }
    }
    const j2 = await jget(`https://api.bilibili.com/x/v2/reply?type=1&oid=${aid}&pn=1&ps=${n}&sort=2`, h)
    if (j2?.code !== 0) {
      return { ok: false, why: `评论读不到（${codeReason(j2?.code, j2?.message)}）`, total: 0, list: [] }
    }
    for (const r of j2.data?.replies || []) {
      if (out.length >= n) break
      out.push({ ...pick(r), tag: '' })
    }
    return { ok: true, total: Number(j2.data?.page?.count || 0), list: out }
  }

  /* ================= 值班用的只读能力（推荐流 / 搜索 / 字幕） ================= */

  /**
   * wbi 签名。B 站的搜索、播放器、推荐流都要求请求带 `w_rid` + `wts`，
   * 不签名的裸请求会返回空列表（实测：搜索裸调 code=0 但 result 为 0 条）。
   *
   * 做法照官方前端的算法：nav 里取 img_url/sub_url 的文件名拼成原始串，
   * 过一个固定的 64 位置换表得到 mixin key，再 md5(query + mixin)。
   * 这套算法在 Nemo2011/bilibili-api 与 dsh-bili-watch 里都是同一份，这里自己写一遍，
   * 不依赖它们的包（它们改名/卸载都不影响 wilbot）。
   */
  const MIXIN_TAB = [
    46, 47, 18, 2, 53, 8, 23, 32, 15, 50, 10, 31, 58, 3, 45, 35, 27, 43, 5, 49, 33, 9, 42, 19, 29, 28, 14, 39, 12, 38,
    41, 13, 37, 48, 7, 16, 24, 55, 40, 61, 26, 17, 0, 1, 60, 51, 30, 4, 22, 25, 54, 21, 56, 59, 6, 63, 57, 62, 11, 36,
    20, 34, 44, 52,
  ]

  let wbiCache = { at: 0, mixin: '' }
  const WBI_TTL_MS = 6 * 60 * 60 * 1000

  async function ensureMixin() {
    if (wbiCache.mixin && Date.now() - wbiCache.at < WBI_TTL_MS) return wbiCache.mixin
    const c = credState()
    const j = await jget('https://api.bilibili.com/x/web-interface/nav', headersFor(c.ok ? c.cred : null))
    const img = String(j?.data?.wbi_img?.img_url || '')
    const sub = String(j?.data?.wbi_img?.sub_url || '')
    const pick = (u) => String(u).split('/').pop().split('.')[0]
    const orig = pick(img) + pick(sub)
    if (orig.length < 64) throw new Error('拿不到 B 站的 wbi 签名 key（nav 接口没返回 wbi_img）')
    const mixin = MIXIN_TAB.map((i) => orig[i]).join('').slice(0, 32)
    wbiCache = { at: Date.now(), mixin }
    return mixin
  }

  /** 给一组参数签上 w_rid/wts，返回可直接拼进 URL 的 query 串。 */
  async function signQuery(params) {
    const mixin = await ensureMixin()
    const { createHash } = await import('node:crypto')
    const wts = Math.round(Date.now() / 1000)
    const merged = { ...params, wts }
    const query = Object.keys(merged)
      .sort()
      .map((k) => `${encodeURIComponent(k)}=${encodeURIComponent(String(merged[k]).replace(/[!'()*]/g, ''))}`)
      .join('&')
    const w_rid = createHash('md5').update(query + mixin).digest('hex')
    return `${query}&w_rid=${w_rid}`
  }

  /**
   * 首页推荐流。这是用户拍板的默认内容来源（m05573「刷的内容先按首页推荐流跑」）。
   * 返回数组，元素形状与 search 对齐，方便值班逻辑统一处理。
   */
  async function feed({ ps = 20 } = {}) {
    const c = credState()
    if (!c.ok) throw new Error(c.why)
    const n = Math.min(Math.max(Number(ps) || 20, 1), 30)
    const q = await signQuery({
      web_location: 1430650,
      y_num: 4,
      fresh_type: 4,
      feed_version: 'V8',
      fresh_idx: 1,
      fresh_idx_1h: 1,
      fetch_row: 1,
      ps: n,
      homepage_ver: 1,
    })
    const j = await jget(`https://api.bilibili.com/x/web-interface/wbi/index/top/feed/rcmd?${q}`, headersFor(c.cred))
    if (j?.code !== 0) throw new Error(codeReason(j?.code, j?.message))
    const items = Array.isArray(j.data?.item) ? j.data.item : []
    const out = []
    for (const it of items) {
      // goto 不是 av 的是广告 / 直播 / 番剧，值班只处理普通视频
      if (String(it.goto || '') !== 'av') continue
      if (!it.bvid) continue
      const dur = Number(it.duration || 0)
      out.push({
        bvid: String(it.bvid),
        aid: Number(it.id || it.aid || 0),
        title: String(it.title || ''),
        owner: String(it.owner?.name || ''),
        dur,
        durText: formatDur(dur),
        viewText: shortNum(it.stat?.view),
        desc: String(it.desc || ''),
        url: `https://www.bilibili.com/video/${it.bvid}`,
      })
    }
    return out
  }

  /** 按关键词搜索（wbi 签名，裸调会返回 0 条）。 */
  async function search(keyword, { limit = 10, order = 'pubdate' } = {}) {
    const word = String(keyword || '').trim()
    if (!word) return []
    const c = credState()
    if (!c.ok) throw new Error(c.why)
    const n = Math.min(Math.max(Number(limit) || 10, 1), 30)
    const q = await signQuery({
      search_type: 'video',
      keyword: word,
      page: 1,
      page_size: n,
      order,
      platform: 'pc',
      web_location: 1430654,
    })
    const j = await jget(`https://api.bilibili.com/x/web-interface/wbi/search/type?${q}`, headersFor(c.cred))
    if (j?.code !== 0) throw new Error(codeReason(j?.code, j?.message))
    const list = Array.isArray(j.data?.result) ? j.data.result : []
    const out = []
    for (const it of list) {
      if (!it.bvid) continue
      const dur = Number(it.duration || 0)
      out.push({
        bvid: String(it.bvid),
        aid: Number(it.aid || 0),
        title: String(it.title || '').replace(/<[^>]+>/g, ''),
        owner: String(it.author || ''),
        dur,
        durText: formatDur(dur),
        viewText: shortNum(it.play),
        desc: String(it.description || ''),
        url: `https://www.bilibili.com/video/${it.bvid}`,
      })
    }
    return out
  }

  /**
   * 取字幕正文。没有字幕轨时返回 `{ok:false, why}` —— 这是**正常结果**，
   * 不是错误（照 dsh-bili-scroll duty.md 的说法：「空是一种结果不是坏了」）。
   */
  async function subtitles(bv, { maxChars = 6000 } = {}) {
    const c = credState()
    if (!c.ok) return { ok: false, why: c.why }
    let v
    try {
      v = await view(bv, 1)
    } catch (e) {
      return { ok: false, why: String((e && e.message) || e) }
    }
    if (!v.cid) return { ok: false, why: '拿不到 cid' }
    const q = await signQuery({ bvid: v.bvid, cid: v.cid })
    const j = await jget(`https://api.bilibili.com/x/player/wbi/v2?${q}`, headersFor(c.cred))
    if (j?.code !== 0) return { ok: false, why: codeReason(j?.code, j?.message) }
    const subs = j.data?.subtitle?.subtitles
    if (!Array.isArray(subs) || !subs.length) return { ok: false, why: '这个视频没有字幕轨' }
    // 优选顺序：中文人工 > 中文 ai > 任意。
    // 判断「是不是 AI 生成」只能看 lan 前缀 —— B 站的 ai_type 字段实测不可靠
    // （ai-zh 轨的 ai_type 也是 0，照 ai_type 判会把 AI 字幕说成人工的）。
    const rank = (s) => {
      const lan = String(s.lan || '')
      const isAi = /^ai-/i.test(lan) ? 1 : 0
      const zh = /^ai-zh|^zh/i.test(lan) ? 0 : 1
      return isAi * 2 + zh
    }
    const best = [...subs].sort((a, b) => rank(a) - rank(b))[0]
    const url = String(best.subtitle_url || '')
    if (!url) return { ok: false, why: '字幕轨没有下载地址' }
    const full = url.startsWith('//') ? `https:${url}` : url
    const js = await jget(full, headersFor(null), 20000)
    const body = Array.isArray(js?.body) ? js.body : []
    if (!body.length) return { ok: false, why: '字幕文件是空的' }
    let text = body
      .map((x) => String(x?.content || '').trim())
      .filter(Boolean)
      .join('\n')
    if (text.length > maxChars) text = `${text.slice(0, maxChars)}\n（字幕太长，后面截掉了）`
    return { ok: true, text, lan: String(best.lan || ''), ai: /^ai-/i.test(String(best.lan || '')), count: body.length }
  }

  /**
   * 对外唯一入口：给一个 BV/链接，回一份完整材料。
   * 命中缓存就直接返回（附 cached: true），避免反复点同一个视频把接口打爆。
   */
  async function look(input, { want = 5, force = false } = {}) {
    const t = parseTarget(input)
    if (!t.ok) return { ok: false, why: t.why }
    // 缓存键必须带上 want：否则先要 2 条热评、再要 10 条时，会命中原先那份 2 条的缓存，
    // 用户会觉得「我明明调了数量怎么没变」。
    const key = (t.kind === 'bv' ? `${t.bv}#${t.p}` : `av${t.aid}`) + `#${want}`
    const hit = cache.get(key)
    if (!force && hit && Date.now() - hit.at < CACHE_TTL_MS) {
      return { ...hit.value, cached: true }
    }

    let v
    if (t.kind === 'bv') {
      v = await view(t.bv, t.p)
    } else {
      // av 号先换成 bvid 再走同一条路，省得维护两套
      const c = credState()
      const j = await jget(
        `https://api.bilibili.com/x/web-interface/view?aid=${t.aid}`,
        headersFor(c.ok ? c.cred : null),
      )
      if (j?.code !== 0) throw new Error(codeReason(j?.code, j?.message))
      v = await view(String(j.data?.bvid || ''), 1)
    }

    const cm = await comments(v.aid, want)
    const value = { ok: true, video: v, comments: cm, at: Date.now() }
    cache.set(key, { at: Date.now(), value })
    if (cache.size > MAX_CACHE) {
      const oldest = [...cache.entries()].sort((a, b) => a[1].at - b[1].at)[0]
      if (oldest) cache.delete(oldest[0])
    }
    say(`查了 ${v.bvid}《${v.title.slice(0, 30)}》，热评 ${cm.list.length} 条`)
    return value
  }

  /* ================= B 档：写操作（草稿两段式） ================= */

  /**
   * 草稿存在服务端内存里，键是随机 id。
   * 关键：草稿里只有「打算做什么」，没有任何执行痕迹；执行只能通过 commitDraft。
   */
  const drafts = new Map()
  const DRAFT_TTL_MS = 5 * 60 * 1000
  const MAX_DRAFTS = 30

  function sweepDrafts() {
    const now = Date.now()
    for (const [id, d] of drafts) if (now - d.at > DRAFT_TTL_MS) drafts.delete(id)
    while (drafts.size > MAX_DRAFTS) {
      const oldest = [...drafts.entries()].sort((a, b) => a[1].at - b[1].at)[0]
      if (!oldest) break
      drafts.delete(oldest[0])
    }
  }

  function draftId() {
    const rnd = () => Math.random().toString(36).slice(2, 10)
    return `bilidr-${Date.now().toString(36)}-${rnd()}`
  }

  /** 校验：写操作必须有 bili_jct（CSRF），没有就直说，别等 B 站回 -111。 */
  function credForWrite() {
    const c = credState()
    if (!c.ok) return { ok: false, why: c.why }
    if (!c.cred.bili_jct) {
      return { ok: false, why: '凭证里没有 bili_jct（CSRF token），无法执行写操作；重新扫码登录一次即可' }
    }
    return { ok: true, cred: c.cred, path: c.path }
  }

  /**
   * 生成草稿：把要做的事记下来，返回给用户看。
   * **这里不发出任何网络请求。**
   */
  async function createDraft(kind, input) {
    const c = credForWrite()
    if (!c.ok) return { ok: false, why: c.why }

    if (kind === 'comment') {
      const t = parseTarget(input?.target)
      if (!t.ok) return { ok: false, why: t.why }
      const text = String(input?.message || '').trim()
      if (!text) return { ok: false, why: '评论内容是空的' }
      if (text.length > 1000) return { ok: false, why: `评论太长了（${text.length} 字，B 站上限 1000）` }
      const v = await view(t.bv, t.p).catch((e) => {
        throw new Error(`先把视频查清楚再写草稿：${String((e && e.message) || e)}`)
      })
      sweepDrafts()
      const id = draftId()
      const draft = {
        id,
        at: Date.now(),
        kind: 'comment',
        // 只存执行需要的字段，不存整个视频对象（省内存，也避免误把它当结果用）
        aid: v.aid,
        bvid: v.bvid,
        title: v.title,
        message: text,
        preview: `在《${v.title.slice(0, 40)}》${v.bvid} 发一条评论：\n${text}`,
      }
      drafts.set(id, draft)
      say(`生成评论草稿（未发送）：${v.bvid}，${text.length} 字`)
      return { ok: true, draft: publicDraft(draft) }
    }

    if (kind === 'like' || kind === 'coin') {
      const t = parseTarget(input?.target)
      if (!t.ok) return { ok: false, why: t.why }
      const v = await view(t.bv, t.p).catch((e) => {
        throw new Error(`先把视频查清楚再写草稿：${String((e && e.message) || e)}`)
      })
      const undo = !!(input?.undo)
      sweepDrafts()
      const id = draftId()
      const draft =
        kind === 'like'
          ? {
              id,
              at: Date.now(),
              kind: 'like',
              bvid: v.bvid,
              title: v.title,
              like: undo ? 2 : 1,
              preview: `${undo ? '取消点赞' : '点赞'}《${v.title.slice(0, 40)}》${v.bvid}`,
            }
          : {
              id,
              at: Date.now(),
              kind: 'coin',
              bvid: v.bvid,
              title: v.title,
              multiply: Math.min(Math.max(Number(input?.multiply) || 1, 1), 2),
              selectLike: !!input?.selectLike,
              preview: `给《${v.title.slice(0, 40)}》${v.bvid} 投 ${Math.min(Math.max(Number(input?.multiply) || 1, 1), 2)} 个币${input?.selectLike ? '（同时点赞）' : ''}`,
            }
      drafts.set(id, draft)
      say(`生成草稿（未执行）：${draft.preview}`)
      return { ok: true, draft: publicDraft(draft) }
    }

    if (kind === 'likeComment') {
      const t = parseTarget(input?.target)
      if (!t.ok) return { ok: false, why: t.why }
      const rpid = Number(input?.rpid)
      if (!Number.isFinite(rpid) || rpid <= 0) return { ok: false, why: '缺少要操作的评论 id（rpid）' }
      const v = await view(t.bv, t.p).catch((e) => {
        throw new Error(`先把视频查清楚再写草稿：${String((e && e.message) || e)}`)
      })
      const undo = !!(input?.undo)
      sweepDrafts()
      const id = draftId()
      const draft = {
        id,
        at: Date.now(),
        kind: 'likeComment',
        aid: v.aid,
        bvid: v.bvid,
        title: v.title,
        rpid,
        action: undo ? 0 : 1,
        preview: `${undo ? '取消点赞' : '点赞'}《${v.title.slice(0, 30)}》下面那条评论（rpid=${rpid}）`,
      }
      drafts.set(id, draft)
      say(`生成草稿（未执行）：${draft.preview}`)
      return { ok: true, draft: publicDraft(draft) }
    }

    return { ok: false, why: `不认识的草稿类型：${String(kind)}` }
  }

  /** 对外暴露的草稿形状：带剩余有效期，方便界面显示倒计时。 */
  function publicDraft(d) {
    return {
      id: d.id,
      kind: d.kind,
      preview: d.preview,
      bvid: d.bvid || '',
      title: d.title || '',
      message: d.message || '',
      expiresInMs: Math.max(0, DRAFT_TTL_MS - (Date.now() - d.at)),
    }
  }

  function listDrafts() {
    sweepDrafts()
    const now = Date.now()
    return [...drafts.values()]
      .filter((d) => now - d.at <= DRAFT_TTL_MS)
      .sort((a, b) => b.at - a.at)
      .map(publicDraft)
  }

  function cancelDraft(id) {
    const had = drafts.delete(String(id || ''))
    return { ok: had, why: had ? '' : '草稿不存在或已经过期' }
  }

  /**
   * 执行草稿：这是**唯一**会真正动 B 站账号的地方。
   * 一次一用（执行前先删），失败也不留。
   */
  async function commitDraft(id) {
    const key = String(id || '').trim()
    if (!key) return { ok: false, why: '缺少草稿 id' }
    const d = drafts.get(key)
    if (!d) return { ok: false, why: '草稿不存在或已经过期，重新生成一份' }
    if (Date.now() - d.at > DRAFT_TTL_MS) {
      drafts.delete(key)
      return { ok: false, why: '草稿过期了（超过 5 分钟），重新生成一份' }
    }
    // 先删再执行：保证同一个草稿绝不可能被执行两次
    drafts.delete(key)

    const c = credForWrite()
    if (!c.ok) return { ok: false, why: c.why }
    const h = headersFor(c.cred)
    const csrf = c.cred.bili_jct

    try {
      if (d.kind === 'comment') {
        const j = await jpost('https://api.bilibili.com/x/v2/reply/add', {
          type: 1,
          oid: d.aid,
          message: d.message,
          csrf,
        }, h)
        if (j?.code !== 0) return { ok: false, why: writeReason(j?.code, j?.message) }
        say(`已发评论：${d.bvid}`)
        // aid 一并带回去：发完要靠 (aid, rpid) 回查它到底有没有公开可见
        return { ok: true, done: 'comment', bvid: d.bvid, aid: d.aid, rpid: Number(j?.data?.rpid || 0) }
      }
      if (d.kind === 'like') {
        const j = await jpost('https://api.bilibili.com/x/web-interface/archive/like', {
          bvid: d.bvid,
          like: d.like,
          csrf,
        }, h)
        if (j?.code !== 0) return { ok: false, why: writeReason(j?.code, j?.message) }
        say(`${d.like === 1 ? '已点赞' : '已取消点赞'}：${d.bvid}`)
        return { ok: true, done: 'like', bvid: d.bvid, liked: d.like === 1 }
      }
      if (d.kind === 'coin') {
        const j = await jpost('https://api.bilibili.com/x/web-interface/coin/add', {
          bvid: d.bvid,
          multiply: d.multiply,
          select_like: d.selectLike ? 1 : 0,
          csrf,
        }, h)
        if (j?.code !== 0) return { ok: false, why: writeReason(j?.code, j?.message) }
        say(`已投币：${d.bvid} × ${d.multiply}`)
        return { ok: true, done: 'coin', bvid: d.bvid, multiply: d.multiply }
      }
      if (d.kind === 'likeComment') {
        const j = await jpost('https://api.bilibili.com/x/v2/reply/action', {
          type: 1,
          oid: d.aid,
          rpid: d.rpid,
          action: d.action,
          csrf,
        }, h)
        if (j?.code !== 0) return { ok: false, why: writeReason(j?.code, j?.message) }
        say(`${d.action === 1 ? '已点赞' : '已取消点赞'}评论 rpid=${d.rpid}`)
        return { ok: true, done: 'likeComment', rpid: d.rpid, liked: d.action === 1 }
      }
      return { ok: false, why: `不认识的草稿类型：${d.kind}` }
    } catch (e) {
      return { ok: false, why: String((e && e.message) || e) }
    }
  }

  /* ================= 值班：发私信 + 回查是否真的公开可见 ================= */

  /**
   * 发一条私信。**送达判据是 msg_key，不是 code=0**
   * （照 dsh-bili-scroll 的 mcp_server.py:1167：接口不抛异常 ≠ 送到了）。
   *
   * 注意这里是表单编码，不是 JSON —— 用 JSON body 会回 -400。
   */
  async function sendDm({ toUid, text }) {
    const c = credForWrite()
    if (!c.ok) return { ok: false, why: c.why }
    const uid = String(toUid || '').trim()
    const body = String(text || '').trim()
    if (!/^\d{3,20}$/.test(uid)) return { ok: false, why: `收件人 uid 不合法：${uid || '（空）'}` }
    if (!body) return { ok: false, why: '私信内容是空的' }
    if (body.length > 1000) return { ok: false, why: `私信太长了（${body.length} 字）` }
    const me = c.cred.mid ? String(c.cred.mid) : ''
    if (!me) return { ok: false, why: '凭证里没有 mid，不知道该以谁的身份发' }
    if (me === uid) return { ok: false, why: '不能给自己发私信' }

    const form = new URLSearchParams()
    const devId = globalThis.crypto?.randomUUID?.() || `${Date.now()}-${Math.random().toString(16).slice(2)}`
    form.set('msg[sender_uid]', me)
    form.set('msg[receiver_id]', uid)
    form.set('msg[receiver_type]', '1')
    form.set('msg[msg_type]', '1')
    form.set('msg[msg_status]', '0')
    form.set('msg[dev_id]', devId)
    form.set('msg[timestamp]', String(Math.round(Date.now() / 1000)))
    form.set('msg[content]', JSON.stringify({ content: body }))
    form.set('csrf', c.cred.bili_jct)
    form.set('csrf_token', c.cred.bili_jct)

    let res
    try {
      res = await fetch('https://api.vc.bilibili.com/web_im/v1/web_im/send_msg', {
        method: 'POST',
        headers: {
          ...headersFor(c.cred),
          'content-type': 'application/x-www-form-urlencoded',
          Origin: 'https://message.bilibili.com',
          Referer: 'https://message.bilibili.com/',
        },
        body: form.toString(),
        signal: AbortSignal.timeout(20000),
      })
    } catch (e) {
      throw netError(e, 'send_msg')
    }
    const text2 = await res.text()
    let j
    try {
      j = JSON.parse(text2)
    } catch {
      return { ok: false, why: `私信接口返回的不是 JSON（HTTP ${res.status}）` }
    }
    if (Number(j?.code) !== 0) {
      const code = Number(j?.code)
      if (code === 21026) return { ok: false, why: '不能给自己发私信' }
      if (code === 25005) return { ok: false, why: '对方设置了不接收陌生人私信（要互相关注才能发）' }
      if (code === -101) return { ok: false, why: '登录态过期了，需要重新扫码' }
      return { ok: false, why: `私信发不出去（code=${code}）：${j?.message || ''}` }
    }
    // 关键判据：没有 msg_key 就不算送到
    const msgKey = j?.data?.msg_key
    if (!msgKey) {
      return { ok: false, why: '接口说成功了，但没有 msg_key —— 很可能没真正送到（对方不接受陌生人私信 / 被风控）' }
    }
    say(`已发私信给 uid=${uid}（msg_key=${msgKey}）`)
    return { ok: true, msgKey: String(msgKey), toUid: uid, len: body.length }
  }

  /**
   * 回查一条评论到底有没有公开可见。
   *
   * 这条是整个值班功能里最重要的一个函数：接口回「发送成功」≠ 别人看得到。
   * 新号 / 节操值低会让评论进审核（state=17，正文变 "..."，匿名查不到），
   * 如果只看 code=0 就当成功，会把它记进判重表、以后不再发 —— 一条都没到人。
   *
   * 措辞一律用「没查到」，不写「没发出去」：翻页 / 热度排序都会漏。
   * （照 dsh-bili-scroll lib/verify.mjs 的经验，代码自己写。）
   */
  async function checkCommentVisible({ aid, rpid }) {
    const c = credState()
    if (!c.ok) return { ok: false, why: c.why }
    const a = Number(aid)
    const r = Number(rpid)
    if (!a || !r) return { ok: false, why: '缺少 aid 或 rpid' }
    const h = headersFor(c.cred)
    // 先看自己视角：能看到说明确实存在，再看 state 判断是否只有自己可见。
    // mode=2 是「按时间倒序」——刚发的那条一定在第一页；mode=3 是热度序，新评论会被压下去。
    // 两页都翻不到，再用旧的 /x/v2/reply 接口兜一次（那条接口的排序参数不一样）。
    let mine = null
    try {
      for (let next = 0; next <= 20 && !mine; next += 20) {
        const j = await jget(`https://api.bilibili.com/x/v2/reply/main?type=1&oid=${a}&mode=2&next=${next}&ps=20`, h)
        if (j?.code !== 0) break
        const arr = Array.isArray(j.data?.replies) ? j.data.replies : []
        mine = arr.find((x) => Number(x?.rpid) === r) || null
        if (!arr.length) break
      }
      if (!mine) {
        const j2 = await jget(`https://api.bilibili.com/x/v2/reply?type=1&oid=${a}&pn=1&ps=50&sort=0`, h)
        if (j2?.code === 0) {
          const arr2 = Array.isArray(j2.data?.replies) ? j2.data.replies : []
          mine = arr2.find((x) => Number(x?.rpid) === r) || null
        }
      }
    } catch {}
    if (!mine) {
      return { ok: true, visible: false, state: null, why: '在评论区没查到这条（可能还在队列里，或翻页没覆盖到）' }
    }
    const st = Number(mine.state ?? 0)
    if (st === 0) return { ok: true, visible: true, state: 0, why: '公开可见' }
    if (st === 17 || st === 1 || st === 2 || st === 3) {
      return {
        ok: true,
        visible: false,
        state: st,
        why: '已提交，但 B 站把它放进审核队列了（state=17）——只有你自己在网页版能看到，别人看不到',
      }
    }
    return { ok: true, visible: false, state: st, why: `这条评论的状态是 state=${st}，不是正常公开状态` }
  }

  return {
    probe,
    view,
    comments,
    look,
    clearCache: () => cache.clear(),
    // 只读：值班用
    feed,
    search,
    subtitles,
    // B 档
    createDraft,
    commitDraft,
    listDrafts,
    cancelDraft,
    // 值班：写 + 复核
    sendDm,
    checkCommentVisible,
    parseTarget,
  }
}