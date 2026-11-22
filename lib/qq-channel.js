/**
 * QQ 通道 —— 把 wilbot 接到 QQ 上。
 *
 * 链路：QQ ⇄ SnowLuma（OneBot v11 实现，本机 HTTP 3000 / WS 3001）⇄ 本文件 ⇄ DSH 会话
 *
 * 三条设计约束（都是踩过坑换来的）：
 * 1) **不硬编码 token**。SnowLuma 的 OneBot 配置按账号分文件 `config/onebot_<QQ号>.json`，
 *    HTTP 与 WebSocket 各有一个不同的 accessToken；换号后硬编码必然 401（retcode 1401）。
 *    所以这里每次启动都重新扫配置、再逐个候选真发一次 `get_login_info` 验一遍。
 * 2) **不用 @snowluma/sdk**。Node 22+ 的全局 WebSocket 支持第二参数 `{ headers }`，
 *    OneBot 的鉴权就是三个请求头，自己连就够了，少一个依赖少一处坑。
 * 3) **只服务登记过的人**。默认只允许 `allow.private` 里的 QQ 私聊，
 *    别人的消息直接丢掉并在日志里留痕，避免这个号被当成公共机器人。
 */

import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { homedir } from 'node:os'
import { spawn } from 'node:child_process'

// SnowLuma 的默认安装位置：官方安装器放在用户主目录下的 `snowluma`。
// 2026-11-21 起不再写死某个人的绝对路径（那会让别人装上就报错）。
// 需要指定就传 homeDir，或让调用方通过 setHomeProvider 动态给。
const DEFAULT_HOME = join(homedir(), 'snowluma')
const PROBE_TIMEOUT_MS = 4000
const RECONNECT_MIN_MS = 2000
const RECONNECT_MAX_MS = 30000
const MAX_LOG = 40
const MAX_REPLY_CHARS = 1800

// 自动拉起 SnowLuma 的参数。
// ⚠️ 不 spawn `launcher.bat`：它最后一行是 `pause`，后台跑会挂一个永远等按键的黑窗。
// 直接 exec `node.exe index.mjs` 效果一样、没有窗口；node.exe 是 v24.22.1，满足
// check-node-version.cjs 的 `^24.22.1 || >=26.12.1`。
const LAUNCH_ENTRY = 'index.mjs'
const LAUNCH_COOLDOWN_MS = 60000
const LAUNCH_WAIT_MS = 30000
const LAUNCH_POLL_MS = 1000

/* ------------------------------------------------------------------ */
/* SnowLuma 配置发现                                                    */
/* ------------------------------------------------------------------ */

/**
 * 从 `config/onebot_<uin>.json` 里读出这个账号的 HTTP 与 WS 端点。
 * 返回 `[{ uin, file, http:{host,port,token}|null, ws:{host,port,token,role}|null }]`。
 */
export function readSnowLumaEndpoints(homeDir) {
  const dir = join(String(homeDir || DEFAULT_HOME), 'config')
  if (!existsSync(dir)) return []
  let names = []
  try {
    names = readdirSync(dir)
  } catch {
    return []
  }
  const out = []
  for (const name of names) {
    if (!/^onebot_\d+\.json$/.test(name)) continue
    let cfg
    try {
      cfg = JSON.parse(readFileSync(join(dir, name), 'utf8'))
    } catch {
      continue
    }
    const uin = name.replace(/^onebot_/, '').replace(/\.json$/, '')
    const networks = (cfg && cfg.networks) || {}
    const http = Array.isArray(networks.httpServers) ? networks.httpServers[0] : undefined
    const ws = Array.isArray(networks.wsServers) ? networks.wsServers[0] : undefined
    if (!http && !ws) continue
    out.push({
      uin,
      file: join(dir, name),
      http: http
        ? {
            host: String(http.host || '127.0.0.1'),
            port: Number(http.port || 3000),
            token: String(http.accessToken || ''),
          }
        : null,
      ws: ws
        ? {
            host: String(ws.host || '127.0.0.1'),
            port: Number(ws.port || 3001),
            token: String(ws.accessToken || ''),
            role: String(ws.role || 'Universal'),
          }
        : null,
    })
  }
  return out
}

const httpBase = (http) => `http://${http.host}:${http.port}`

/** 真发一次 OneBot 请求，用来验 token 与端口。返回 `{ ok, data | why }`。 */
async function onebotHttp(http, action, params, timeoutMs = PROBE_TIMEOUT_MS) {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), timeoutMs)
  if (typeof timer?.unref === 'function') timer.unref()
  try {
    const res = await fetch(`${httpBase(http)}/${action}`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        ...(http.token ? { authorization: `Bearer ${http.token}` } : {}),
      },
      body: JSON.stringify(params || {}),
      signal: controller.signal,
    })
    const text = await res.text()
    let body
    try {
      body = JSON.parse(text)
    } catch {
      return { ok: false, why: `${action} 返回的不是 JSON（HTTP ${res.status}）：${text.slice(0, 120)}` }
    }
    if (res.status === 401 || body?.retcode === 1401) {
      return { ok: false, why: `${action} 被拒绝：token 不对（HTTP ${res.status} / retcode ${body?.retcode}）` }
    }
    if (body?.status !== 'ok' || body?.retcode !== 0) {
      return {
        ok: false,
        why: `${action} 失败：retcode=${body?.retcode} ${body?.message || body?.wording || ''}`.trim(),
      }
    }
    return { ok: true, data: body.data }
  } catch (e) {
    return { ok: false, why: `${action} 连不上 ${httpBase(http)}：${String((e && e.message) || e)}` }
  } finally {
    clearTimeout(timer)
  }
}

/**
 * 逐个候选验一遍，返回第一个连得上的。
 * 全失败时把每个候选的失败原因都带回去，方便界面上直接看出是「没启动」还是「token 不对」。
 */
export async function discoverEndpoint({ homeDir, preferUin } = {}) {
  const home = String(homeDir || DEFAULT_HOME)
  const list = readSnowLumaEndpoints(home)
  if (list.length === 0) {
    return {
      ok: false,
      why: `没找到 SnowLuma 的 OneBot 配置（${join(home, 'config', 'onebot_<QQ号>.json')}）。先把 SnowLuma 启动一次，它会生成这个文件。`,
      tried: [],
    }
  }
  const ordered = preferUin
    ? [...list].sort((a, b) => (a.uin === String(preferUin) ? -1 : b.uin === String(preferUin) ? 1 : 0))
    : list
  const tried = []
  for (const item of ordered) {
    if (!item.http) {
      tried.push({ uin: item.uin, why: '这个账号没配 HTTP 服务器' })
      continue
    }
    const result = await onebotHttp(item.http, 'get_login_info', {})
    if (result.ok) return { ok: true, endpoint: item, self: result.data, tried }
    tried.push({ uin: item.uin, why: result.why })
  }
  return {
    ok: false,
    why: `所有候选端点都连不上：${tried.map((t) => `${t.uin} → ${t.why}`).join('；')}`,
    tried,
  }
}

/* ------------------------------------------------------------------ */
/* OneBot 消息 → 纯文本                                                 */
/* ------------------------------------------------------------------ */

/** OneBot v11 的 message 可能是字符串（CQ 码）或分段数组，统一压成纯文本。 */
export function segmentsToText(message) {
  if (typeof message === 'string') {
    return message
      .replace(/\[CQ:face,[^\]]*\]/g, '[表情]')
      .replace(/\[CQ:image,[^\]]*\]/g, '[图片]')
      .replace(/\[CQ:record,[^\]]*\]/g, '[语音]')
      .replace(/\[CQ:at,qq=([^,\]]+)[^\]]*\]/g, '@$1')
      .replace(/\[CQ:[^\]]*\]/g, '')
      .trim()
  }
  if (!Array.isArray(message)) return ''
  const parts = []
  for (const seg of message) {
    if (!seg || typeof seg !== 'object') continue
    const data = seg.data || {}
    switch (seg.type) {
      case 'text':
        parts.push(String(data.text || ''))
        break
      case 'at':
        parts.push(`@${data.name || data.qq || ''}`)
        break
      case 'face':
        parts.push('[表情]')
        break
      case 'image':
        parts.push('[图片]')
        break
      case 'record':
        parts.push('[语音]')
        break
      default:
        break
    }
  }
  return parts.join('').trim()
}

/** 长回复按段落切开，避免 QQ 单条消息过长被吞。 */
export function splitReply(text, limit = MAX_REPLY_CHARS) {
  const raw = String(text || '').trim()
  if (!raw) return []
  if (raw.length <= limit) return [raw]
  const out = []
  let rest = raw
  while (rest.length > limit) {
    let cut = rest.lastIndexOf('\n', limit)
    if (cut < limit * 0.5) cut = limit
    out.push(rest.slice(0, cut))
    rest = rest.slice(cut).replace(/^\n+/, '')
  }
  if (rest) out.push(rest)
  return out
}

/* ------------------------------------------------------------------ */
/* 通道本体                                                             */
/* ------------------------------------------------------------------ */

/**
 * @param {object} options
 * @param {string} options.dataDir             wilbot 的数据目录（绑定表落这里）
 * @param {(name:string)=>any} options.lookup  取值兜底（不检查 inject）
 * @param {string} [options.homeDir]           SnowLuma 根目录
 * @param {(msg:string)=>void} [options.log]   转给插件日志
 */
export function createQQChannel({ dataDir, lookup, homeDir, log } = {}) {
  const bindFile = join(String(dataDir || '.'), 'qq.json')
  const snowHome = String(homeDir || DEFAULT_HOME)

  const state = {
    running: false,
    phase: 'idle', // idle | connecting | online | error | stopped
    error: '',
    uin: '',
    nickname: '',
    socket: null,
    bindings: {},
    logs: [],
    lastEventAt: 0,
    inFlight: 0,
    reconnectMs: RECONNECT_MIN_MS,
    reconnectTimer: null,
    stoppedByUser: false,
    autoStartTried: false, // 这一轮连接是否已经试过自动拉起 SnowLuma
    launching: false,
    launchedAt: 0,
    replies: new Map(), // sessionId -> { target, text }
  }

  /* 由 index.js 注入的三个取值器 */
  let homeProvider = null
  let mainSessionProvider = null
  let allowProvider = null
  // 自动拉起 SnowLuma：默认开，配置里可以关掉（有人自己用 launcher.bat 管进程时不必插手）
  let autoStartEnabled = true

  const pushLog = (line) => {
    state.logs.push({ time: Date.now(), text: String(line) })
    if (state.logs.length > MAX_LOG) state.logs.splice(0, state.logs.length - MAX_LOG)
    try {
      log?.(line)
    } catch {}
  }

  /* ------------------------- 绑定表 ------------------------- */

  const readBindings = () => {
    try {
      if (!existsSync(bindFile)) return {}
      const parsed = JSON.parse(readFileSync(bindFile, 'utf8'))
      return parsed && typeof parsed.bindings === 'object' && parsed.bindings ? parsed.bindings : {}
    } catch {
      return {}
    }
  }

  const writeBindings = () => {
    try {
      mkdirSync(dirname(bindFile), { recursive: true })
      writeFileSync(
        bindFile,
        JSON.stringify({ version: 1, updatedAt: new Date().toISOString(), bindings: state.bindings }, null, 2),
        'utf8',
      )
    } catch (e) {
      pushLog(`绑定表写盘失败：${String((e && e.message) || e)}`)
    }
  }

  state.bindings = readBindings()

  /* ------------------------- 发消息 ------------------------- */

  const endpointRef = { http: null }

  const sendPrivate = async (userId, text) => {
    if (!endpointRef.http) return { ok: false, why: '通道还没连上，没有 HTTP 端点' }
    for (const piece of splitReply(text)) {
      const r = await onebotHttp(
        endpointRef.http,
        'send_private_msg',
        { user_id: Number(userId), message: [{ type: 'text', data: { text: piece } }] },
        15000,
      )
      if (!r.ok) {
        pushLog(`发到 ${userId} 失败：${r.why}`)
        return r
      }
    }
    return { ok: true }
  }

  /* ------------------------- 收到消息 ------------------------- */

  const ensureSession = async (key, title) => {
    const bound = state.bindings[key]
    if (bound) return bound

    const controller = lookup('sessionController')
    const sessions = lookup('sessions')
    const home = typeof homeProvider === 'function' ? String(homeProvider() || '') : ''

    let sessionId = ''
    if (controller && typeof controller.create === 'function') {
      const created = await controller.create(home ? { cwd: home } : {})
      sessionId = String(created?.sessionId || '')
    } else if (sessions && typeof sessions.create === 'function') {
      sessionId = String((await sessions.create(home ? { cwd: home } : {}))) || ''
    }
    if (!sessionId) throw new Error('建不出会话（sessions / sessionController 都拿不到）')

    state.bindings[key] = sessionId
    writeBindings()
    pushLog(`给 ${title || key} 开了一个新会话：${sessionId}`)
    return sessionId
  }

  const isAllowedPrivate = (userId) => {
    const list = typeof allowProvider === 'function' ? allowProvider() : []
    if (!Array.isArray(list) || list.length === 0) return false
    return list.map((x) => String(x)).includes(String(userId))
  }

  const handleMessage = async (event) => {
    if (event?.post_type !== 'message') return
    const selfId = String(event.self_id ?? '')
    const userId = String(event.user_id ?? '')
    if (selfId && userId && selfId === userId) return // 自己发的，丢掉

    const messageType = String(event.message_type || '')
    const text = segmentsToText(event.message ?? event.raw_message)
    if (!text) return

    state.lastEventAt = Date.now()

    if (messageType !== 'private') {
      pushLog(`收到${messageType === 'group' ? '群' : messageType}消息（暂不接群聊），已忽略`)
      return
    }
    if (!isAllowedPrivate(userId)) {
      pushLog(`收到未授权 QQ ${userId} 的私聊，已忽略（要放行请把它加进 allow.private）`)
      return
    }

    const nickname = String(event.sender?.nickname || event.sender?.card || userId)
    const key = `private:${userId}`
    let sessionId = ''
    try {
      const main = typeof mainSessionProvider === 'function' ? String(mainSessionProvider() || '') : ''
      sessionId = main || (await ensureSession(key, `QQ ${nickname}`))
    } catch (e) {
      pushLog(`找不到可用会话：${String((e && e.message) || e)}`)
      return
    }

    const controller = lookup('sessionController')
    if (!controller || typeof controller.prompt !== 'function') {
      pushLog('sessionController 不可用，消息没法送进会话')
      return
    }

    // 记下这条消息该回给谁；等 assistant 把话说完了再发回去。
    state.replies.set(sessionId, { target: userId, text: '' })
    state.inFlight += 1

    const requestId = `wilbot-qq-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`
    pushLog(`${nickname}：${text.slice(0, 60)}`)
    // sessionController.prompt(request, signal) 内部第一行就是 signal.throwIfAborted()
    // （Host 侧 apictl-host.js 的 prompt 实现），传 undefined 会抛
    // "Cannot read properties of undefined (reading 'throwIfAborted')"。
    // 它只需要一个 Admission 阶段的取消信号，真正跑回合是 followup 之后异步进行的，
    // 所以这里给个 20 秒的守卫就够，超时只是放弃这次投递，不影响已经排进队列的回合。
    const admission = new AbortController()
    const admissionTimer = setTimeout(() => admission.abort(), 20000)
    if (admissionTimer && typeof admissionTimer.unref === 'function') admissionTimer.unref()
    try {
      const result = await controller.prompt(
        {
          requestId,
          sessionId,
          mode: 'queue',
          content: [{ type: 'text', text }],
          clientTimeZone: 'Asia/Shanghai',
        },
        admission.signal,
      )
      if (result && result.accepted === false) {
        pushLog(`消息没被接受：${JSON.stringify(result).slice(0, 160)}`)
        state.inFlight = Math.max(0, state.inFlight - 1)
      }
    } catch (e) {
      pushLog(`送进会话失败：${String((e && e.message) || e)}`)
      state.inFlight = Math.max(0, state.inFlight - 1)
      // 投递失败说明这一轮根本不会开始，别把「回给谁」留在表里，
      // 否则下一条无关消息的 turn/end 会拿这条空记录去回话。
      state.replies.delete(sessionId)
    } finally {
      clearTimeout(admissionTimer)
    }
  }

  /* ------------------------- 收回话 ------------------------- */

  const collectAssistant = (sessionId, event) => {
    const pending = state.replies.get(sessionId)
    if (!pending || !pending.target) return
    const blocks = event?.data?.message?.content
    if (!Array.isArray(blocks)) return
    for (const block of blocks) {
      if (block && block.type === 'text' && block.text) pending.text += block.text
    }
  }

  const flushReply = async (sessionId) => {
    const pending = state.replies.get(sessionId)
    if (!pending || !pending.target) return
    const text = String(pending.text || '').trim()
    const target = pending.target
    pending.text = ''
    state.inFlight = Math.max(0, state.inFlight - 1)
    if (!text) return
    const r = await sendPrivate(target, text)
    if (r.ok) pushLog(`回给 ${target}：${text.slice(0, 60)}`)
  }

  /** 由 index.js 挂在 `session/event` 上。 */
  const onSessionEvent = (session, event) => {
    if (!state.running) return
    const sessionId = String(session?.id || session?.sessionId || '')
    if (!sessionId) return
    if (event?.type === 'turn/start') {
      const pending = state.replies.get(sessionId)
      if (pending) pending.text = ''
      return
    }
    if (event?.type === 'assistant/message') {
      collectAssistant(sessionId, event)
      return
    }
    if (event?.type === 'turn/end') void flushReply(sessionId)
  }

  /* ------------------------- WebSocket ------------------------- */

  const detachSocket = () => {
    const socket = state.socket
    state.socket = null
    if (!socket) return
    try {
      socket.onopen = null
      socket.onmessage = null
      socket.onclose = null
      socket.onerror = null
      socket.close()
    } catch {}
  }

  const scheduleReconnect = () => {
    if (state.stoppedByUser || state.reconnectTimer) return
    const delay = state.reconnectMs
    state.reconnectMs = Math.min(RECONNECT_MAX_MS, Math.round(state.reconnectMs * 1.6))
    state.reconnectTimer = setTimeout(() => {
      state.reconnectTimer = null
      void connect()
    }, delay)
    if (typeof state.reconnectTimer?.unref === 'function') state.reconnectTimer.unref()
  }

  /**
   * 点开关就自动把 SnowLuma 拉起来，省掉「去双击 launcher.bat」这一步。
   *
   * 三条约束：
   * 1) 只在真的连不上时才拉 —— 它已经在跑的时候再 spawn 一个会抢同一个 3000 端口。
   * 2) 有冷却期 —— 连不上时 connect() 会自动重连，不能每次重连都 spawn 一个新进程。
   * 3) 不 spawn launcher.bat（末尾 `pause` 会挂黑窗），直接 exec `node.exe index.mjs`。
   *
   * @returns {Promise<{launched:boolean, why?:string}>}
   */
  const launchSnowLuma = async () => {
    const nodeExe = join(snowHome, 'node.exe')
    const entry = join(snowHome, LAUNCH_ENTRY)
    if (!existsSync(nodeExe) || !existsSync(entry)) {
      return { launched: false, why: `没找到 ${nodeExe} 或 ${entry}，没法自动启动 SnowLuma` }
    }
    if (state.launching) return { launched: false, why: '已经在启动了' }
    const since = Date.now() - (state.launchedAt || 0)
    if (state.launchedAt && since < LAUNCH_COOLDOWN_MS) {
      return { launched: false, why: `${Math.ceil((LAUNCH_COOLDOWN_MS - since) / 1000)} 秒内刚启动过一次，先不重复拉` }
    }
    // 关键守卫：先真的探一次。SnowLuma 已经在跑时再 spawn 一个，
    // 新实例会抢不到 3000/5099 端口而降级（实测日志：port 5099 is in use, using 5100），
    // 两个实例同时往同一个 QQ 进程注入只会互相干扰。
    const alive = await discoverEndpoint({ homeDir: snowHome })
    if (alive.ok) return { launched: false, why: 'SnowLuma 已经在跑了，不用再启动' }

    state.launching = true
    state.launchedAt = Date.now()
    try {
      const child = spawn(nodeExe, [LAUNCH_ENTRY], {
        cwd: snowHome,
        detached: true,
        stdio: 'ignore',
        windowsHide: true,
      })
      // 主进程不该因为 SnowLuma 崩了就跟着受影响：解绑 + 吞掉 spawn 期错误。
      child.on('error', (e) => pushLog(`启动 SnowLuma 失败：${String((e && e.message) || e)}`))
      child.unref()
      pushLog(`已自动启动 SnowLuma（pid ${child.pid ?? '?'}），等它就绪…`)
      return { launched: true }
    } catch (e) {
      return { launched: false, why: `启动 SnowLuma 失败：${String((e && e.message) || e)}` }
    } finally {
      state.launching = false
    }
  }

  /**
   * 连不上时先试着把 SnowLuma 拉起来，再轮询等它开端口。
   * 用户视角就是「点开开关 → 转几秒 → 变绿」。
   */
  const waitForSnowLuma = async () => {
    const deadline = Date.now() + LAUNCH_WAIT_MS
    let lastWhy = ''
    while (Date.now() < deadline) {
      if (state.stoppedByUser) return { ok: false, why: '通道被关掉了' }
      const found = await discoverEndpoint({ homeDir: snowHome })
      if (found.ok) return found
      lastWhy = found.why
      await new Promise((r) => {
        const t = setTimeout(r, LAUNCH_POLL_MS)
        if (typeof t?.unref === 'function') t.unref()
      })
    }
    return { ok: false, why: lastWhy || '等了 30 秒 SnowLuma 还没起来' }
  }

  const connect = async () => {
    if (state.stoppedByUser) return
    state.phase = 'connecting'
    state.error = ''

    let found = await discoverEndpoint({ homeDir: snowHome })
    if (!found.ok) {
      // 连不上 → 试着自动拉起 SnowLuma，再等它就绪。
      // autoStart 关掉时退回「报错 + 重连」的老行为。
      if (autoStartEnabled && !state.autoStartTried) {
        state.autoStartTried = true
        const launched = await launchSnowLuma()
        if (launched.launched) {
          pushLog('正在等 SnowLuma 开端口…')
          found = await waitForSnowLuma()
          if (found.ok) pushLog('SnowLuma 起来了')
        } else if (launched.why) {
          pushLog(launched.why)
        }
      }
      if (!found.ok) {
        state.phase = 'error'
        state.error = found.why
        pushLog(found.why)
        scheduleReconnect()
        return
      }
    }
    state.autoStartTried = false

    const endpoint = found.endpoint
    state.uin = endpoint.uin
    state.nickname = String(found.self?.nickname || '')
    endpointRef.http = endpoint.http
    pushLog(`连上 SnowLuma：账号 ${endpoint.uin}${state.nickname ? `（${state.nickname}）` : ''}`)

    if (!endpoint.ws) {
      state.phase = 'error'
      state.error =
        '这个账号没配 WebSocket 服务器（只配了 HTTP），收不到消息。请在 SnowLuma 的 OneBot 设置里开一个 WS 服务器。'
      pushLog(state.error)
      scheduleReconnect()
      return
    }

    const url = `ws://${endpoint.ws.host}:${endpoint.ws.port}/`
    let socket
    try {
      socket = new WebSocket(url, {
        headers: {
          'User-Agent': 'OneBot/11',
          'X-Self-ID': endpoint.uin,
          'X-Client-Role': endpoint.ws.role || 'Universal',
          ...(endpoint.ws.token ? { Authorization: `Bearer ${endpoint.ws.token}` } : {}),
        },
      })
    } catch (e) {
      state.phase = 'error'
      state.error = `WebSocket 建不起来：${String((e && e.message) || e)}`
      pushLog(state.error)
      scheduleReconnect()
      return
    }

    state.socket = socket

    socket.onopen = () => {
      if (state.socket !== socket) return
      state.running = true
      state.phase = 'online'
      state.error = ''
      state.reconnectMs = RECONNECT_MIN_MS
      pushLog('QQ 通道已就绪，可以收消息了')
    }

    socket.onmessage = (raw) => {
      if (state.socket !== socket) return
      let payload
      try {
        payload = JSON.parse(typeof raw?.data === 'string' ? raw.data : String(raw?.data ?? ''))
      } catch {
        return
      }
      if (Array.isArray(payload)) {
        for (const item of payload) void handleMessage(item)
        return
      }
      if (payload?.post_type === 'message') {
        void handleMessage(payload)
        return
      }
      if (payload?.post_type === 'meta_event' && payload.meta_event_type === 'lifecycle') {
        pushLog(`SnowLuma lifecycle：${payload.sub_type || ''}`)
      }
    }

    socket.onerror = () => {
      if (state.socket !== socket) return
      pushLog(`WebSocket 出错（${url}）`)
    }

    socket.onclose = () => {
      if (state.socket !== socket) return
      state.socket = null
      state.running = false
      if (state.stoppedByUser) {
        state.phase = 'stopped'
        return
      }
      state.phase = 'error'
      if (!state.error) state.error = 'WebSocket 断开了（SnowLuma 是不是关了？）'
      pushLog(state.error)
      scheduleReconnect()
    }
  }

  /* ------------------------- 对外接口 ------------------------- */

  const status = () => ({
    phase: state.phase,
    running: state.running,
    error: state.error,
    uin: state.uin,
    nickname: state.nickname,
    bindings: Object.keys(state.bindings).length,
    inFlight: state.inFlight,
    lastEventAt: state.lastEventAt,
    autoStart: autoStartEnabled,
    launching: state.launching,
    launchedAt: state.launchedAt,
    logs: state.logs.slice(-12),
  })

  const start = async () => {
    if (state.running || state.phase === 'connecting') return status()
    state.stoppedByUser = false
    // 每次用户主动开都重新给一次自动拉起的机会（冷却期仍然生效，防连点）
    state.autoStartTried = false
    if (state.reconnectTimer) {
      clearTimeout(state.reconnectTimer)
      state.reconnectTimer = null
    }
    await connect()
    return status()
  }

  const stop = () => {
    state.stoppedByUser = true
    if (state.reconnectTimer) {
      clearTimeout(state.reconnectTimer)
      state.reconnectTimer = null
    }
    detachSocket()
    state.running = false
    state.phase = 'stopped'
    state.inFlight = 0
    state.replies.clear()
    pushLog('QQ 通道已关闭')
    return status()
  }

  /** 给面板一个「发条消息试试」的自检口子。 */
  const selfTest = async (text) => {
    const list = typeof allowProvider === 'function' ? allowProvider() : []
    const target = Array.isArray(list) && list.length ? String(list[0]) : ''
    if (!target) return { ok: false, why: '没配置 allow.private，不知道该发给谁' }
    if (!endpointRef.http) return { ok: false, why: '通道还没连上' }
    return sendPrivate(target, text || 'wilbot 通道自检：这条是机器发的，收到说明发消息这一半是通的。')
  }

  return {
    start,
    stop,
    status,
    selfTest,
    onSessionEvent,
    // 调试用：不经过 WebSocket 直接喂一条 OneBot 事件。
    // 排查「消息进不来 / 送进会话失败」时能少一层变量。
    // 故意不挂 HTTP 端点：这个入口能伪造任意用户消息驱动 AI，只留给本地 node 脚本用。
    _feed: (event) => handleMessage(event),
    setHomeProvider: (fn) => {
      homeProvider = typeof fn === 'function' ? fn : null
    },
    setMainSessionProvider: (fn) => {
      mainSessionProvider = typeof fn === 'function' ? fn : null
    },
    setAllowProvider: (fn) => {
      allowProvider = typeof fn === 'function' ? fn : null
    },
    /** 关掉「连不上就自动拉起 SnowLuma」的行为（默认是开的）。 */
    setAutoStart: (value) => {
      autoStartEnabled = value !== false
    },
    /** 手动触发一次自动拉起（诊断面板用）。 */
    launchSnowLuma,
  }
}
