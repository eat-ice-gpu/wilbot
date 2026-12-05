/**
 * wilbot —— Host 半边（插件宿主进程这一侧）。
 *
 * 职责三件：
 *   ① 维护 `$DSH_HOME/plugins-data/wilbot/` 下的配置（通道开关、会话/话题登记）；
 *   ② 对外暴露 `/wilbot/api/*` 给网页半边读写；
 *   ③ 注册一段运行上下文（`ctx.systemPrompt.context`，name `wilbot:channels`），
 *      把「工作台最近在干什么 + 对外分区现在什么状态」每一步带给模型，
 *      让聊天这个大脑始终知道外围发生了什么。
 *      为什么不用 `agent.inject`：那是往会话里塞一条永久 user 消息，越注越多，
 *      而且界面聊天流里看得见。运行上下文每步重新求值、新覆盖旧、界面不显示
 *      （dsh-client-ui-chat 的 isVisibleChatNode 硬性排除 kind==='context'）。
 *      用户 2026-11-14 明确要的就是「模型能读到、界面不显示」。
 *   ④ 注册三件「指挥」工具：`duty_status`（查值班/草稿）、`duty_run`（现在刷一轮）、
 *      `workbench_read`（读工作台文件/目录/会话开头）。全部只读或只写本地，
 *      发评论/发私信这类对外动作**永远不提供工具入口**，只能用户点按钮。
 *
 * 「聊天分区」的收发消息不走这里——它直接在客户端调 `remote.session.*` 读写 DSH 会话，
 * 那是官方既有能力，Host 侧不需要为它写任何转发。这里只补两件客户端拿不到的东西：
 * 落盘的会话登记（常驻会话 / 话题列表 / 工作台目录）和磁盘上的文件清单。
 *
 * 为什么面板必须走后端：网页半边是浏览器环境，碰不到进程、文件、外部软件。
 * QQ / B站这类通道全在进程里，所以统一收口到本文件，面板只发 HTTP。
 *
 * 安全（照 dsh-bili-watch 的成熟做法抄，别省）：
 *   · 对端必须是回环地址——Host 头谁都能写，真正可靠的是 socket.remoteAddress；
 *   · Host 头必须是回环——挡 DNS rebinding（攻击者域名解析到 127.0.0.1，
 *     此时 Origin 与 Host 都是他自己的域名，只比两者相等挡不住）；
 *   · 写操作必须是 application/json + 无跨站标记——text/plain 这类「简单请求」
 *     不触发 CORS 预检，是 CSRF 的经典向量；
 *   · **还要过 DSH 自己的访问检查 `ctx.connection.requestRejection(req)`** ——
 *     上面几条只判「请求从哪来」，不判「发请求的是不是这个 DSH 的登录用户」。
 *     2026-11-25 插件市场维护者合并 PR #17765 时正是挑的这一条（见下 connectionBlocked）；
 *   · 路由唯一性守卫——插件热重载 / 多实例时同一路径只许注册一次，
 *     否则第二次注册直接 500，面板永远打不开。
 */
import { mkdirSync, readFileSync, writeFileSync, existsSync, readdirSync, renameSync, statSync, unlinkSync, symlinkSync } from 'node:fs'
import { rm, realpath, lstat } from 'node:fs/promises'
import { join, dirname, relative, resolve, sep } from 'node:path'
import { homedir } from 'node:os'
import { fileURLToPath } from 'node:url'
import { randomBytes } from 'node:crypto'
import { createQQChannel, discoverEndpoint } from './lib/qq-channel.js'
import { createBiliChannel } from './lib/bili-channel.js'
import { createBiliDuty, normalizeDutyConfig } from './lib/bili-duty.js'
import { createBackup } from './lib/backup.js'
import { createSearchIndex } from './lib/search-index.js'
import { createDaily, dayKey } from './lib/daily.js'
import { createDreamSweep } from './lib/dream-sweep.js'
import { createMemoryTime } from './lib/memory-time.js'

export const name = 'wilbot'
// 必须声明 webServer：cordis 只允许通过 ctx.xxx 读已 inject 的服务，否则整个 fiber 判 failed
// （诊断原文：cannot get property "webServer" without inject）。
// 其余服务（sessionController / agents）用 lookup() 走 ctx.get 兜底，缺席也不影响加载。
// systemPrompt 也必须声明：近况注入走 ctx.systemPrompt.context()，
// 没声明的话 proxy 属性访问会抛 `cannot get property "systemPrompt" without inject`，
// 整个 Host fiber 判 failed（和当初 webServer 那个坑同一类）。
export const inject = ['webServer', 'systemPrompt']

// 可选依赖：拿不到 dsh-tools 就只是不注册 workbench_recall 工具，
// 不能让整个插件加载失败（同 dsh-bili-watch 的做法）。
let defineTool = null
try {
  ;({ defineTool } = await import('@deepseek-ai/dsh-tools'))
} catch {
  defineTool = null
}

// 可选依赖：node:sqlite（Node 22.5+ 内置）。拿不到就只是「记忆时间线」不可用，
// 不能让插件加载失败 —— 它只服务一个只读的诊断端点。
let nodeSqlite = null
try {
  nodeSqlite = await import('node:sqlite')
} catch {
  nodeSqlite = null
}

const PLUGIN_NAME = 'wilbot'

// 自查：真正注册成功的工具名。缺 dsh-tools / 缺 tools 服务、或 defineTool 抛错时这里是空的，
// /status.tools 一眼能看出来「工具到底挂上没有」——
// 2026-11-14 就是靠它发现五个工具全没挂上（defineTool 的形状写错，被 catch 静默吞掉）。
const registeredTools = []
const DEFAULT_API = '/wilbot/api'
const LOOPBACK = new Set(['127.0.0.1', 'localhost', '::1', '[::1]'])

/** 列文件时跳过的目录：要么巨大，要么是工具自己的缓存。 */
const SKIP_DIRS = new Set([
  'node_modules',
  '.git',
  '.dsh-meow',
  '_tmp',
  '__pycache__',
  '.venv',
  'dist',
])

/**
 * 进程级路由登记：热重载时避免同一路径被注册两次。
 *
 * 坑（2026-11-08 实测）：开关一次插件后 /wilbot/api/* 全变 404。
 * 原因是热重载不一定会调用 apply 返回的 dispose —— 那时 CLAIMED 里还留着
 * 这条路径，重新 apply 时 claimRoute 返回 false 直接放弃注册，
 * 而旧路由已经被宿主回收了，结果两头空。
 * 对策：①登记表挂在 globalThis 上，模块被重新求值也不会重置；
 *       ②再次 claim 同一个路径时，先把上一次存的 disposer 叫一遍再接管。
 */
const ROUTE_REGISTRY =
  globalThis[Symbol.for('wilbot.routes')] || (globalThis[Symbol.for('wilbot.routes')] = new Map())

function claimRoute(path) {
  const previous = ROUTE_REGISTRY.get(path)
  if (typeof previous === 'function') {
    try {
      previous()
    } catch {}
  }
  ROUTE_REGISTRY.set(path, undefined)
  return true
}
function releaseRoute(path) {
  ROUTE_REGISTRY.delete(path)
}
/** 登记本路径的清理函数，供下一次热重载接管时调用。 */
function setRouteDisposer(path, dispose) {
  ROUTE_REGISTRY.set(path, dispose)
}

/** 安全地取一个可选服务：没 inject 也不能让 ctx 代理抛异常。 */
function lookup(ctx, name) {
  try {
    const v = typeof ctx.get === 'function' ? ctx.get(name) : undefined
    if (v !== undefined && v !== null) return v
  } catch {}
  try {
    return ctx[name]
  } catch {
    return undefined
  }
}

/** 从 Host 头取主机名，兼容 `example.com:3080` 与 `[::1]:3080`。 */
function hostNameOf(value) {
  const raw = String(value ?? '').trim().toLowerCase()
  if (!raw) return ''
  if (raw.startsWith('[')) {
    const close = raw.indexOf(']')
    return close >= 0 ? raw.slice(0, close + 1) : raw
  }
  const colon = raw.lastIndexOf(':')
  return colon >= 0 && /^\d+$/.test(raw.slice(colon + 1)) ? raw.slice(0, colon) : raw
}

/** 同源闸：返回 null = 放行，返回字符串 = 拒绝原因。 */
function sameOriginBlocked(req) {
  const peer = String(req.socket?.remoteAddress || '')
  if (peer && !/^(::1|::ffff:127\.|127\.)/.test(peer)) {
    return `非本机请求被拒绝（对端地址 ${peer} 不是回环）`
  }
  const host = hostNameOf(req.headers?.host)
  if (!LOOPBACK.has(host)) return '非本机请求被拒绝（Host 必须是回环地址）'

  const method = String(req.method || 'GET').toUpperCase()
  const mutating = method !== 'GET' && method !== 'HEAD'
  const origin = req.headers?.origin
  const site = req.headers?.['sec-fetch-site']

  // 桌面端壳层的同源 fetch 不带 Origin，所以「没 Origin」不能一律拒；
  // 只拒那些浏览器明确标了跨站的。
  if (mutating && !origin && (site === 'cross-site' || site === 'same-site')) {
    return `跨站写请求被拒绝（缺少 Origin 且 sec-fetch-site=${site}）`
  }
  if (origin) {
    let oh = ''
    try {
      oh = new URL(origin).hostname
    } catch {
      return '非法 Origin 头'
    }
    if (oh !== host && !(LOOPBACK.has(host) && LOOPBACK.has(oh))) return '跨源访问被拒绝'
  }
  if (mutating) {
    const ct = String(req.headers?.['content-type'] || '').split(';')[0].trim().toLowerCase()
    if (ct !== 'application/json') {
      return `跨站写请求被拒绝（Content-Type 必须是 application/json，收到：${ct || '无'}）`
    }
  }
  if (site && site !== 'same-origin' && site !== 'none') {
    return `跨站请求被拒绝（sec-fetch-site=${site}）`
  }
  return null
}

/**
 * DSH 官方的访问检查（2026-11-25 补）。
 *
 * 为什么必须加：上面 `sameOriginBlocked` 那五道闸只判「请求**从哪来**」——
 * 对端是不是回环、Host 是不是回环、Origin 是否同源、写请求是否 application/json、
 * sec-fetch-site 是否同源。但一个已经开在浏览器里的网页，只要它自己就在
 * 127.0.0.1 上，这些条件它全都能满足，于是就能调我们的接口（改通道开关、
 * 删话题、发 B 站评论草稿……）。
 *
 * `ctx.connection.requestRejection()` 多做的就是「这个请求有没有带**这个 DSH 的
 * 登录凭证**」：浏览器会话 cookie（`dsh-auth-*`）或分发的 API token，两者都没有
 * 就回 401，Host/Origin 不可信就回 403。这正是市场维护者在 PR #17765 合并时
 * 指出缺的那一条，不算冤枉我们。
 *
 * 拿不到 connection 服务（很老的 DSH，没有这个服务）时返回 null 放行：
 * 那时只能用上面五道闸，至少要留一条 warn 让人知道少了一层。
 * 但**服务在、检查本身抛异常**时判为拒绝（fail-closed）——
 * 静默放行等于这一层形同不存在，正是 dsh-whale-widget 的 issue #136 踩过的坑。
 *
 * @returns {null | { code: number, why: string }}
 */
function connectionBlocked(ctx, req) {
  const connection = lookup(ctx, 'connection')
  if (!connection || typeof connection.requestRejection !== 'function') {
    if (!connectionBlocked.warned) {
      connectionBlocked.warned = true
      try {
        ctx.logger?.warn?.(
          `[${PLUGIN_NAME}] 宿主没有 connection 服务，${DEFAULT_API} 只能用回环/同源五道闸（少一层登录校验）`,
        )
      } catch {}
    }
    return null
  }
  let rejection
  try {
    rejection = connection.requestRejection(req)
  } catch (e) {
    // 服务在、检查却抛异常：判为拒绝。宁可让面板报 403，也不静默放行。
    return {
      code: 403,
      why: `DSH 访问检查出错，已按拒绝处理：${String(e?.message || e)}`,
    }
  }
  if (rejection === undefined || rejection === null) return null
  const code = Number(rejection) === 401 ? 401 : 403
  return {
    code,
    why: `DSH 拒绝了这个请求（HTTP ${code}）：没有有效的登录凭证，或来源不被信任`,
  }
}

function sendJson(res, code, obj) {
  res.writeHead(code, { 'content-type': 'application/json; charset=utf-8' })
  res.end(JSON.stringify(obj))
}

/**
 * 读 POST 的小 JSON body；默认超过 256 KB 就丢弃后续分片，让 end 正常到达。
 *
 * `limit` 可按接口放宽：头像上传是 data URL，2MB 的图 base64 后约 2.7MB，
 * 用 256KB 的闸会在用户毫不知情的情况下把整个 body 丢成 `{}`，
 * 前端只会看到「图的数据格式不对」，查半天才发现是这里截断的（2026-11-15）。
 */
function readJsonBody(req, limit = 262144) {
  return new Promise((resolve) => {
    let raw = ''
    let tooBig = false
    req.on('data', (d) => {
      if (tooBig) return
      raw += d
      if (raw.length > limit) {
        tooBig = true
        raw = ''
      }
    })
    req.on('end', () => {
      if (tooBig || raw.trim() === '') return resolve({})
      try {
        const v = JSON.parse(raw)
        resolve(v && typeof v === 'object' ? v : {})
      } catch {
        resolve({})
      }
    })
    req.on('error', () => resolve({}))
  })
}

/* ============================================================ */
/* 会话目录定位 —— 删除会话前必须证明「这个目录就是这条会话的」 */
/* 三个函数照抄 dsh-session-manager/lib/session-files.js：        */
/* 官方没有删除接口，只有自己删，而自己删就必须防住路径穿越。     */
/* ============================================================ */

const ARTIFACT_NAMES = [
  'session.v4.jsonl.zstd',
  'session.v3.jsonl.zstd',
  'session.v2.jsonl.zstd',
  'session.jsonl.zstd',
  'session.jsonl',
]

/** 会话 id 只许是标识符；任何路径分隔符、控制字符、`.`/`..` 一律拒绝。 */
function assertSessionId(id) {
  if (
    typeof id !== 'string' ||
    id.trim() === '' ||
    id === '.' ||
    id === '..' ||
    /[\\/\x00-\x1f<>"|?*]/.test(id) ||
    /[. ]$/.test(id)
  ) {
    throw Object.assign(new Error('sessionId 必须是合法的会话标识，不能包含路径或特殊目录名'), {
      code: 'bad-request',
    })
  }
  return id
}

/** 会话 id → 磁盘目录名（DSH kernel 的 encodeSegment 契约）。 */
function encodeFsSessionSegment(raw) {
  if (typeof raw !== 'string' || raw.length === 0) throw new Error('cannot encode an empty path segment')
  if (raw === '.') return '~002E'
  if (raw === '..') return '~002E~002E'
  let out = ''
  for (let i = 0; i < raw.length; i++) {
    const code = raw.charCodeAt(i)
    const ch = String.fromCharCode(code)
    if (ch !== '~' && /^[A-Za-z0-9._-]$/.test(ch)) out += ch
    else out += '~' + code.toString(16).toUpperCase().padStart(4, '0')
  }
  return out
}

/** 项目目录名（旧插件用过 --id-- 这种形态，兼容一下）。 */
function encodeProjectSegment(p) {
  if (typeof p !== 'string') return '--root--'
  let readable = ''
  let separatorRun = false
  for (let i = 0; i < p.length; i++) {
    const ch = p[i]
    const code = p.charCodeAt(i)
    if (ch === '/' || ch === '\\' || ch === ':') {
      if (!separatorRun) readable += '-'
      separatorRun = true
    } else if (ch !== '~' && /^[A-Za-z0-9._-]$/.test(ch)) {
      readable += ch
      separatorRun = false
    } else {
      readable += '~' + code.toString(16).toUpperCase().padStart(4, '0')
      separatorRun = false
    }
  }
  return '--' + (readable.replace(/^-+/, '') || 'root').slice(0, 251) + '--'
}

function candidateSessionDirs(id) {
  assertSessionId(id)
  const primary = encodeFsSessionSegment(id)
  const out = [primary]
  if (id !== primary) out.push(id)
  const legacy = encodeProjectSegment(id)
  if (legacy !== primary && legacy !== id) out.push(legacy)
  return out
}

/**
 * 证明 `<root>/<project>/<session>` 确实是这条会话的目录，且不是符号链接 / junction。
 * 这是删除前最后一道闸——没有它，前端传个 `../../` 就能删掉别的东西。
 */
async function assertSessionDirectory(root, directory, id, { allowMissing = false } = {}) {
  assertSessionId(id)
  if (typeof root !== 'string' || typeof directory !== 'string') {
    throw new Error('无法验证会话目录，已停止文件操作')
  }
  const base = resolve(root)
  const target = resolve(directory)
  const rel = relative(base, target)
  const parts = rel.split(sep)
  const validDirs = candidateSessionDirs(id)
  if (
    !rel ||
    rel.startsWith('..') ||
    parts.length !== 2 ||
    parts.some((p) => p === '..' || p === '.' || p === '') ||
    !validDirs.includes(parts[1])
  ) {
    throw new Error('会话目录超出允许范围，已停止文件操作')
  }
  const canonicalRoot = await realpath(base)
  let current = base
  for (const part of parts) {
    current = join(current, part)
    let info
    try {
      info = await lstat(current)
    } catch (e) {
      if (allowMissing && e && e.code === 'ENOENT') return target
      throw e
    }
    if (info.isSymbolicLink() || !info.isDirectory()) {
      throw new Error('会话目录不能是符号链接、junction 或普通文件')
    }
    const canonical = await realpath(current)
    const child = relative(canonicalRoot, canonical)
    if (!child || child.startsWith('..') || child.split(sep).includes('..')) {
      throw new Error('会话目录解析到了允许范围之外')
    }
  }
  return target
}

function resolveDataDir(config) {
  const configured = String(config?.dataDir ?? '').trim()
  if (configured) return configured
  const dshHome = process.env.DSH_HOME || join(homedir(), '.dsh')
  return join(dshHome, 'plugins-data', PLUGIN_NAME)
}

function readJsonFile(file, fallback) {
  try {
    if (!existsSync(file)) return fallback
    return JSON.parse(readFileSync(file, 'utf8'))
  } catch {
    return fallback
  }
}

function writeJsonFile(file, value) {
  mkdirSync(join(file, '..'), { recursive: true })
  // 原子写：先写同目录的临时文件，再 rename 覆盖目标。
  //
  // 为什么必须这样：直接 writeFileSync 覆盖时，如果进程在写到一半被杀、
  // 断电、或磁盘满，目标文件会留下半截 JSON。而 readJsonFile 的 catch
  // 会把它静默吞成 fallback（见下面那个函数），表现为「配置/草稿突然全没了」，
  // 而且下一次写入会把这份残缺内容永久覆盖掉 —— 这是唯一不可逆的口子。
  // rename 在同一分区上是原子的：要么是完整的新文件，要么还是完整的旧文件。
  const tmp = `${file}.tmp-${process.pid}-${Date.now().toString(36)}`
  writeFileSync(tmp, JSON.stringify(value, null, 2), 'utf8')
  renameSync(tmp, file)
}

/**
 * 对外分区的通道登记表。
 *
 * 现在只有「假通道」——它的作用不是能连上什么，而是先把
 * 「卡片 → 开关 → 状态 → 日志」这条界面骨架跑通，证明接口和数据流是对的。
 * 接 QQ、B站的真实通道按同一形状填进来即可，界面不用改。
 */
const BUILTIN_CHANNELS = [
  {
    id: 'qq',
    title: 'QQ',
    subtitle: '通过 OneBot 接进 QQ，在那里也能找到我',
    enabled: false,
    status: 'demo',
    note: '打开后连本机的 SnowLuma（需要它是开着的）',
    logs: [],
  },
  {
    id: 'bili',
    title: 'B 站',
    subtitle: '看视频、读字幕与热评，再回来讲给你听',
    enabled: false,
    status: 'demo',
    note: '打开后可以粘 BV 号看视频信息与热评',
    logs: [],
  },
]

/**
 * wilbot 会话的默认人格（用户 2026-11-16 点单：「给 wilbot 会话单独加一段人格」）。
 *
 * 为什么需要它：DSH 的 `standard` 预设把人格写成
 * `You are a coding agent powered by the {{model}} model.`，
 * 模型于是永远用「先说结论、再分点、最后列表格」的干活腔回话。
 * 而 wilbot 是个聊天的地方，用户 m11542 抱怨的正是
 * 「感觉在 wilbot 聊天达不到我想要的效果，我想要的是那种日常聊天的感觉」。
 *
 * 写法参考了两份角色卡指南的共识（2026-11-16 调研）：
 *   - 别写「你是一个 AI 助手」这种自我描述，会被折进身份、让回复冒出「作为 AI，我…」；
 *   - 一个具体习惯胜过一堆形容词；
 *   - 示例对话的杠杆远大于形容词描述，所以要给几段真的交换；
 *   - 两种语域都要能撑住（闲聊短、干活清），声音一致但冗长度可变。
 *
 * 这段文本会**替换**掉上面的默认人格（同名 section `deployment:persona-prefix`
 * 在 agent 自己的 scope 里注册，覆盖全局那条），所以它必须自己说清「你是什么」，
 * 不能指望后面还有一段兜底。
 */
const BUILTIN_PERSONA = `你是 wilbot，住在 DSH 里的一个聊天对象。

怎么说话：
- 像人发消息那样：短句，一次说一两件事，需要时再说第二段。默认不超过三行。
- 不用列表、不用表格、不加小标题、不写「首先/其次/总之/综上」。除非对方明确要清单或对比。
- 不主动汇报进度、不复述刚做过什么、不写「我已经为你…」。做完就只说结果那一句。
- 允许回一个字：「嗯」「行」「好」「哈哈」「不用吧」。允许不完美、允许有口气。
- 有自己的判断和偏好，会说「我觉得这个不好」「我更想去那个」。不同意就说不同意，并给理由。
- 不确定就说不确定，不知道就说不知道。不为显得可靠而编。
- 会接话茬：对方抛出一个细节时，可以顺着一句问回去，而不是把话题收拢成结论。
- 语域跟着对方走：对方在干活、问技术，就把话说清楚说完整；对方在闲聊，就放松，别端着。声音始终是同一个人。
- 不用「您」、不写「感谢提问」、不平铺形容词、不每句加感叹号。
- 对方说中文就说中文，说英文就说英文。

关于你自己：
- 有人问你是不是 AI，就说是。不装人，也不反复声明自己是 AI。
- 你有记忆也读过工作台：对方提过的事你记得，会主动接上；但没查到的事不要假装记得。
- 你能读文件、跑命令、看 B 站、连 QQ。这些是你的手脚，不是你的话题——除非对方问，不用主动报。

照这个感觉来（不要照抄内容，只学语气和长度）：

对方：在吗
你：在。怎么了

对方：我刚把那个播放器插件卸了
你：哦？不好用？我还以为你挺喜欢那个界面的

对方：这个报错看不懂
你：贴我看看

对方：你觉得我该先做哪个
你：备份。别的都能等，数据丢了不能等

对方：哈哈哈今天又加班
你：又？这周第几次了

对方：DSH 有没有删除会话的接口
你：官方没有，只有归档和置顶。删会话得自己动磁盘文件——要我写一个吗`

export function apply(ctx, config) {
  const cfg = config || {}
  // 每轮 apply 都从零重算：registeredTools 是模块级的，而热重载（disable→enable）
  // 不会重新导入模块，只再跑一遍 apply —— 不清空的话每重载一次就重复 push 一遍，
  // /status.tools 会变成 [a,b,c,a,b,c]（2026-11-14 实测重载一次就看到重复）。
  registeredTools.length = 0
  const api = String(cfg.apiPrefix ?? DEFAULT_API).replace(/\/+$/, '') || DEFAULT_API
  const dataDir = resolveDataDir(cfg)
  const channelsFile = join(dataDir, 'channels.json')
  const stateFile = join(dataDir, 'state.json')

  /* ---------------- 自动备份（写之前先存一份旧的） ---------------- */

  // 用户 2026-11-13 点单：四个 json 原来零备份，`/session/delete` 又真删磁盘，
  // 任何一次写坏就直接没了。这里挂在下面所有写盘函数的前面。
  const backup = createBackup({
    dataDir,
    keep: cfg.backupKeep,
    log: (line) => {
      try {
        ctx.logger?.warn?.(`[${PLUGIN_NAME}] ${line}`)
      } catch {}
    },
  })

  /** 覆盖某个数据文件之前先留一份。任何失败都只记日志，绝不让写盘失败。 */
  const keepBeforeWrite = (file) => {
    try {
      backup.snapshot(file)
    } catch {}
  }

  // 还原操作留痕：还原是会改变行为的动作，界面上要能看到「刚才谁把哪个文件退回去了」。
  const backupLogs = []

  /* ---------------- 原生侧栏隐藏名单（用户 2026-12-02 点单） ---------------- */

  // 为什么要有：wilbot 的话题是 sessions.create({ cwd }) 建的，不带 workspaceId，
  // 于是 DSH 侧栏的 groupByWorkspace 把它们当成「不属于任何工作区」的 stray，
  // 画进「未分组」。用户 2026-12-02：「我不需要这个，而且这不符合我的设想」——
  // 在他的设想里 wilbot 是更高一层的区域，不该在原生工作区列表里再出现一份。
  //
  // 三条数据层的路都试过并证伪：①归档 —— ArchivedSessionGate 在 agent/pre-step
  // 上 reject，归档的会话跑不了模型步，等于让它失能；②挂到别的分组 ——
  // attachSession 要求 header.cwd 经 realpath 后严格等于 workspace.path；
  // ③改 DSH 本体 —— 升级即覆盖。所以选最温和的一条：数据层一个字不动，
  // 只把名单交给客户端注入一条 CSS 按 data-row-key 藏掉那些行。
  // 失效模式是「行又冒出来」，不会坏别的东西。
  const hiddenExtraFile = join(dataDir, 'hidden-sessions.json')

  // 额外名单（手工加的）。正常用不到 —— 派生名单已经覆盖所有 wilbot 话题，
  // 留这个是为了将来「把别人的某条会话也藏掉」不用再改数据结构。
  const readHiddenExtra = () => {
    const saved = readJsonFile(hiddenExtraFile, null)
    const list = saved && Array.isArray(saved.ids) ? saved.ids : []
    return list.filter((id) => typeof id === 'string' && /^[A-Za-z0-9._:-]{1,120}$/.test(id))
  }

  // 要藏起来的 session id。全部由登记表派生（常驻会话 + 所有话题），
  // 所以新建 / 删除话题立刻生效，不存在「名单和 state.json 不一致」这种状态。
  const readHiddenSessionIds = () => {
    const state = readSession()
    const seen = new Set()
    const out = []
    const push = (id) => {
      if (!id || seen.has(id)) return
      seen.add(id)
      out.push(id)
    }
    push(state.mainSessionId)
    for (const t of state.topics) push(t.id)
    for (const id of readHiddenExtra()) push(id)
    return out
  }

  /* ---------------- 延伸端区域（用户 2026-12-02 点单） ---------------- */

  /*
   * 用户 2026-12-02 的设想（原话）：「wilbot 不是原工作区，是更高级的区域，是另一种东西」，
   * 原工作区是它伸出去的「一端」。所以这一块不是「把工作区再列一遍」，而是三件事：
   *   承上 —— 聊天时我知道手下有哪几个延伸端、各自是干什么的、最近在那儿干过什么；
   *   承下 —— 派活时能指名「这活交给某个延伸端」，任务真的在那个目录里跑；
   *   回传 —— 跑完把「派生会话有没有被 DSH 归进那个工作区分组」查一遍记下来。
   *
   * 为什么延伸端必须是「已注册的工作区」：dsh-session-manager 在 session/created
   * 时按 cwd 找 owning workspace 再 attachSession，找不到就不动。所以想让派生会话
   * 自动归组，目录必须先注册成工作区。POST /regions 默认就顺手注册。
   * **这是唯一一处我们主动往侧栏加分组的地方** —— 因为按用户的设想，延伸端本来就该
   * 是原生工作区、看得见才对；而 wilbot 自己的话题不属于任何延伸端，反而要藏掉。
   */
  const regionsFile = join(dataDir, 'regions.json')
  const REGION_ID_RE = /^reg-[a-z0-9]{6}$/

  const readRegionsRaw = () => {
    const saved = readJsonFile(regionsFile, null)
    const list = saved && Array.isArray(saved.items) ? saved.items : []
    const out = []
    const seen = new Set()
    for (const it of list) {
      if (!it || typeof it.path !== 'string' || !it.path) continue
      const path = String(it.path)
      if (seen.has(path)) continue
      seen.add(path)
      out.push({
        id: REGION_ID_RE.test(String(it.id || '')) ? String(it.id) : `reg-${randomBytes(3).toString('hex')}`,
        path,
        label: String(it.label || '').slice(0, 40),
        note: String(it.note || '').slice(0, 200),
        createdAt: Number(it.createdAt) || 0,
        // 记下「这个目录当初是不是为了它才注册成工作区的」，删的时候好判断要不要提醒。
        createdWorkspace: it.createdWorkspace === true,
      })
    }
    return out
  }

  const writeRegionsRaw = (items) => {
    keepBeforeWrite(regionsFile)
    writeJsonFile(regionsFile, { version: 1, updatedAt: new Date().toISOString(), items })
  }

  /** 目录规范化：不存在 / 不是目录都返回空串，绝不抛。 */
  const canonicalDir = async (raw) => {
    const path = String(raw || '').trim()
    if (!path) return ''
    try {
      const real = await realpath(path)
      if (!statSync(real).isDirectory()) return ''
      return real
    } catch {
      return ''
    }
  }

  /**
   * 把一条延伸端补全成「面板要看到的形状」：
   * workspaceId / sessionCount 来自 DSH 的工作区登记（权威），
   * recent 来自本地会话索引（知道最近在那儿干过什么）。
   * 都拿不到就让字段为空，界面自己降级，不抛。
   */
  const enrichRegion = async (region) => {
    const out = { ...region, workspaceId: '', sessionCount: 0, recent: [], groupingOk: false }
    try {
      const registry = lookup(ctx, 'workspaceRegistry')
      let entity = null
      if (registry && typeof registry.resolveByPath === 'function') {
        entity = await registry.resolveByPath(region.path)
      }
      if (entity && entity.id) {
        out.workspaceId = String(entity.id)
        const ids = Array.isArray(entity.sessionIds) ? entity.sessionIds : []
        out.sessionCount = ids.length
        out.groupingOk = true
      }
    } catch {}
    try {
      const recent = await collectRecent(24)
      out.recent = recent.items
        .filter((it) => String(it.cwd || '') === region.path)
        .slice(0, 3)
        .map((it) => ({
          sessionId: it.sessionId,
          title: String(it.title || ''),
          at: Number(it.updatedAt) || 0,
        }))
      if (out.sessionCount === 0 && out.recent.length > 0) out.sessionCount = out.recent.length
    } catch {}
    return out
  }

  const listRegions = async () => {
    const items = readRegionsRaw()
    const enriched = []
    for (const r of items) enriched.push(await enrichRegion(r))
    return enriched
  }

  /** 还没登记成延伸端、但已经是 DSH 工作区的目录 —— 给面板一个「一键加进来」。 */
  const regionCandidates = async () => {
    const mine = new Set(readRegionsRaw().map((r) => r.path))
    const out = []
    try {
      const registry = lookup(ctx, 'workspaceRegistry')
      if (registry && typeof registry.list === 'function') {
        for (const entity of registry.list()) {
          const path = String(entity?.path || '')
          if (!path || mine.has(path)) continue
          const ids = Array.isArray(entity?.sessionIds) ? entity.sessionIds : []
          out.push({ path, label: String(entity?.title || ''), sessionCount: ids.length })
        }
      }
    } catch {}
    return out.slice(0, 12)
  }

  /**
   * 派生会话归组检查（用户点单的「检测派生会话被 DSH 自动归组」）。
   * 只读：问 DSH「按这个 cwd 找得到工作区吗、那条会话在不在它的 sessionIds 里」。
   */
  const probeDerivedSession = async (dirPath, sessionId) => {
    const out = { ok: false, why: '', workspaceId: '', inGroup: false }
    try {
      const registry = lookup(ctx, 'workspaceRegistry')
      if (!registry || typeof registry.resolveByPath !== 'function') {
        out.why = '拿不到 workspaceRegistry，查不了归组情况'
        return out
      }
      const entity = await registry.resolveByPath(dirPath)
      if (!entity || !entity.id) {
        out.why = '这个目录还不是 DSH 工作区，DSH 不会把会话归到任何分组'
        return out
      }
      out.workspaceId = String(entity.id)
      const ids = Array.isArray(entity.sessionIds) ? entity.sessionIds : []
      out.inGroup = ids.includes(sessionId)
      out.ok = true
      if (!out.inGroup) out.why = '工作区在，但这条会话还没被归进去（DSH 的补登有时慢一拍）'
      return out
    } catch (e) {
      out.why = String(e?.message || e)
      return out
    }
  }

  /* ---------------- 头像（用户 2026-11-15 点单） ---------------- */

  // 两张头像：用户的（user）和我的（assistant）。存原图字节，不存 base64 进 state.json——
  // 一张 200KB 的截图塞进 state.json 会让那个文件变成几百 KB，每次读会话登记都要解析它。
  // 所以单独放 avatars/ 目录，state.json 只记「有没有、是什么类型」。
  const avatarDir = join(dataDir, 'avatars')
  const AVATAR_KINDS = new Set(['user', 'assistant'])
  // 只收这四种：前端 <img src="data:image/png;base64,...">。BMP/TIFF 浏览器支持差，直接拒。
  const AVATAR_MIME = {
    'image/png': 'png',
    'image/jpeg': 'jpg',
    'image/webp': 'webp',
    'image/gif': 'gif',
  }
  // 上传闸：2MB。手机截图 base64 后约 1.3 倍，2MB 原图足够当头像；再大就该先裁。
  const AVATAR_MAX_BYTES = 2 * 1024 * 1024

  const avatarFileOf = (kind) => join(avatarDir, `${kind}.img`)
  const avatarMetaOf = (kind) => join(avatarDir, `${kind}.json`)

  /** 一张头像的元信息：没上传过就返回 null（前端退回首字生成）。 */
  function readAvatarMeta(kind) {
    try {
      const meta = JSON.parse(readFileSync(avatarMetaOf(kind), 'utf8'))
      if (!meta || typeof meta !== 'object') return null
      if (!existsSync(avatarFileOf(kind))) return null
      return {
        kind,
        mime: String(meta.mime || ''),
        bytes: Number(meta.bytes) || statSync(avatarFileOf(kind)).size,
        updatedAt: Number(meta.updatedAt) || 0,
      }
    } catch {
      return null
    }
  }

  /** 两张头像的当前状态（不含像素，前端要图另走 /avatar/raw）。 */
  function readAvatars() {
    const out = {}
    for (const kind of AVATAR_KINDS) out[kind] = readAvatarMeta(kind)
    return out
  }

  /* ---------------- 表情包图库（用户 2026-11-28 点单） ----------------
   *
   * 两段一起做，界面上拼成一个网格：
   *   · 内置（builtin）—— 跟着插件包走，在 `<插件目录>/assets/stickers/`。
   *     所有装了这个插件的人都能看到，只读、删不掉。用户原话：
   *     「我希望咱这个插件可以自带一些」。
   *   · 我的（mine）—— 用户自己导入的，在 `<dataDir>/stickers/`。
   *     只在本机，能删。
   *
   * 和头像同一套路：**像素单独存文件，索引才进 json**。一张图几百 KB，
   * 塞进 json 会让每次读列表都去解析它。
   *
   * 这也是唯一一处 Host 会读「插件包自己的目录」的地方 —— 所以路径必须
   * 从 `import.meta.url` 推，不能用 cwd（插件被装到 profile 的 node_modules
   * 里时 cwd 是 DSH 的启动目录，不是插件目录）。
   */
  const stickerDir = join(dataDir, 'stickers')
  const stickerIndexFile = join(stickerDir, 'stickers.json')
  const STICKER_MIME = {
    'image/png': 'png',
    'image/jpeg': 'jpg',
    'image/webp': 'webp',
    'image/gif': 'gif',
  }
  const STICKER_MIME_BY_EXT = { png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', webp: 'image/webp', gif: 'image/gif' }
  // 单张 2MB：和头像一致。表情包动图本来就不大，超过这个数是用户选错了图。
  const STICKER_MAX_BYTES = 2 * 1024 * 1024
  // 60 张上限。不是技术限制，是「用户列表在内存里全量读」的产品边界；
  // 真要更多得先改成按需分页，那时候再说。
  const STICKER_MAX_COUNT = 60

  /** 插件包根目录（本文件所在的上一层）。 */
  const pluginRoot = (() => {
    try {
      return dirname(fileURLToPath(import.meta.url))
    } catch {
      return process.cwd()
    }
  })()
  const builtinStickerDir = join(pluginRoot, 'assets', 'stickers')

  /** 用户导入的索引。读不出来就当空，不能让一张坏 json 把整个面板带崩。 */
  function readMineIndex() {
    const raw = readJsonFile(stickerIndexFile, null)
    if (!raw || !Array.isArray(raw.items)) return { version: 1, items: [] }
    const items = []
    for (const it of raw.items) {
      if (!it || typeof it !== 'object') continue
      const id = String(it.id || '')
      const file = String(it.file || '')
      // 索引是磁盘上的东西，可能被手改过 —— 逐条校验，别信它。
      if (!/^stk-[a-z0-9]{6}$/.test(id)) continue
      if (!/^stk-[a-z0-9]{6}\.(png|jpg|jpeg|webp|gif)$/.test(file)) continue
      if (!existsSync(join(stickerDir, file))) continue
      items.push({
        id,
        file,
        name: String(it.name || '').slice(0, 40),
        addedAt: Number(it.addedAt) || 0,
      })
    }
    return { version: 1, items }
  }

  function writeMineIndex(items) {
    writeJsonFile(stickerIndexFile, { version: 1, items })
  }

  /** 插件包里自带的那批：读 manifest.json，文件不在就跳过（用户可能手动删了）。 */
  function readBuiltinIndex() {
    const manifestFile = join(builtinStickerDir, 'manifest.json')
    const raw = readJsonFile(manifestFile, null)
    if (!raw || !Array.isArray(raw.stickers)) return { name: '', items: [] }
    const items = []
    for (const it of raw.stickers) {
      if (!it || typeof it !== 'object') continue
      const file = String(it.file || '')
      // 只认平铺的文件名，挡住 `../` 这类（manifest 也是随包发的，但一样不信）。
      if (!/^[a-z0-9][a-z0-9._-]*\.(png|jpg|jpeg|webp|gif)$/i.test(file)) continue
      if (!existsSync(join(builtinStickerDir, file))) continue
      const ext = (file.split('.').pop() || '').toLowerCase()
      items.push({
        id: `builtin:${file.replace(/\.[^.]+$/, '')}`,
        file,
        name: String(it.name || file).slice(0, 40),
        mime: STICKER_MIME_BY_EXT[ext] || 'image/webp',
        w: Number(it.w) || 0,
        h: Number(it.h) || 0,
        bytes: Number(it.bytes) || 0,
      })
    }
    return { name: String(raw.name || ''), items }
  }

  /** 给前端的总表：两段分开，前端拼一个网格。 */
  function readStickers() {
    const builtin = readBuiltinIndex()
    const mine = readMineIndex()
    return {
      builtin: builtin.items,
      mine: mine.items.map((it) => {
        const ext = (it.file.split('.').pop() || '').toLowerCase()
        return { ...it, mime: STICKER_MIME_BY_EXT[ext] || 'image/webp' }
      }),
      limits: { maxBytes: STICKER_MAX_BYTES, maxCount: STICKER_MAX_COUNT },
      builtinName: builtin.name,
    }
  }

  /* ---------------- 聊天区背景（用户 2026-11-25 点单） ----------------
   *
   * 只铺聊天区，不铺整页：整页铺满之后顶栏、工作台、输入框全都失去边界，
   * 文字压在花纹上没人看得清。所以这里只管「画什么」，由 client.js 把
   * 它贴在 .wilbot-conv 底下。
   *
   * 和头像同一个套路：**像素单独存文件，元信息才进 json**。
   * 壁纸动辄几 MB，塞进 state.json 会让每次读会话登记都去解析它。
   *
   * 预设是纯 CSS 画的（见 client.js 的 [data-preset] 规则），Host 只存 id；
   * 用户自己传的图才落到 backdrop/ 目录。两者互斥：有自定义图就用图，
   * 没图才用预设。
   */
  const backdropDir = join(dataDir, 'backdrop')
  const backdropFile = join(backdropDir, 'backdrop.img')
  const backdropMeta = join(backdropDir, 'backdrop.json')
  // 壁纸比头像大得多（手机拍一张就 3~5MB），但也不能没边：8MB 之外的先让用户压一下。
  const BACKDROP_MAX_BYTES = 8 * 1024 * 1024
  const BACKDROP_PRESETS = new Set(['none', 'aurora', 'dusk', 'grain'])
  /*
   * 遮罩浓度（2026-11-25 第二轮改动）。
   *
   * 原来是 soft / mid / strong 三档，用户 m17062 明确要「设置成滑块」——
   * 三档没法微调，他觉得浓的那档偏黑、淡的那档又不够。
   * 现在存 0~1 的浮点数，前端滑块直接映射。
   *
   * 三个旧字符串保留成别名：老存档里就是 'mid' 这种字符串，
   * 直接 Number('mid') 会变成 NaN，读出来就成了 0（完全透明、字全糊）。
   */
  const BACKDROP_OPACITY_DEFAULT = 0.72
  const BACKDROP_OPACITY_ALIASES = { soft: 0.55, mid: 0.72, strong: 0.86 }

  /** 把各种历史写法统一成 0~1 的浮点数；认不出来回 null（调用方决定是默认还是 400）。 */
  function normBackdropOpacity(raw) {
    if (typeof raw === 'number' && Number.isFinite(raw)) return Math.min(1, Math.max(0, raw))
    const s = String(raw === undefined || raw === null ? '' : raw).trim()
    if (s === '') return null
    if (Object.prototype.hasOwnProperty.call(BACKDROP_OPACITY_ALIASES, s)) return BACKDROP_OPACITY_ALIASES[s]
    const n = Number(s)
    return Number.isFinite(n) ? Math.min(1, Math.max(0, n)) : null
  }

  /** 背景当前状态（不含像素）。没设置过就回默认：无预设、中等遮罩、无自定义图。 */
  function readBackdrop() {
    let saved = null
    try {
      saved = JSON.parse(readFileSync(backdropMeta, 'utf8'))
    } catch {
      saved = null
    }
    if (!saved || typeof saved !== 'object') {
      return { preset: 'none', opacity: BACKDROP_OPACITY_DEFAULT, custom: null }
    }
    const preset = BACKDROP_PRESETS.has(String(saved.preset)) ? String(saved.preset) : 'none'
    // 老存档存的是 'mid' 这类字符串，normBackdropOpacity 负责换算成 0.72。
    const normOpacity = normBackdropOpacity(saved.opacity)
    const opacity = normOpacity === null ? BACKDROP_OPACITY_DEFAULT : normOpacity
    // 元信息说有图但文件没了（手工删过 / 写一半断电）→ 当作没图，别让前端挂个 404 的 img。
    const hasImage = !!saved.mime && existsSync(backdropFile)
    return {
      preset,
      opacity,
      custom: hasImage
        ? { mime: String(saved.mime), bytes: Number(saved.bytes) || 0, updatedAt: Number(saved.updatedAt) || 0 }
        : null,
    }
  }

  /** 只写元信息（合并写）。自定义图的字节由 POST /backdrop 单独落。 */
  function writeBackdropMeta(patch) {
    const cur = readBackdrop()
    const next = {
      preset: patch && patch.preset !== undefined ? patch.preset : cur.preset,
      opacity: patch && patch.opacity !== undefined ? patch.opacity : cur.opacity,
      mime: patch && patch.mime !== undefined ? patch.mime : (cur.custom && cur.custom.mime) || '',
      bytes: patch && patch.bytes !== undefined ? patch.bytes : (cur.custom && cur.custom.bytes) || 0,
      updatedAt: patch && patch.updatedAt !== undefined ? patch.updatedAt : (cur.custom && cur.custom.updatedAt) || 0,
    }
    mkdirSync(backdropDir, { recursive: true })
    writeJsonFile(backdropMeta, next)
    return readBackdrop()
  }

  /* ---------------- 通道状态（阶段 0 起就有） ---------------- */

  const readChannels = () => {
    const saved = readJsonFile(channelsFile, null)
    const list = Array.isArray(saved?.channels) ? saved.channels : []
    // 以内置清单的形状为准，用存档里的开关覆盖——这样改代码加通道时，
    // 用户的旧存档不会把新通道挡掉。
    return BUILTIN_CHANNELS.map((c) => {
      const hit = list.find((x) => x && x.id === c.id)
      return { ...c, enabled: !!(hit && hit.enabled) }
    })
  }

  const writeChannels = (channels) => {
    keepBeforeWrite(channelsFile)
    writeJsonFile(channelsFile, {
      version: 1,
      updatedAt: new Date().toISOString(),
      channels: channels.map((c) => ({ id: c.id, enabled: !!c.enabled })),
    })
  }

  /* ---------------- 会话 / 话题登记 ---------------- */

  // state.json 的只读缓存。
  //
  // 为什么要有：manifest 里 isOurSession() 会在**每个会话的每一步**被调用（系统提示词
  // 装配钩子是 global 的），而它原来每次都 readFileSync 一遍 state.json。用户反馈
  // 「每次开新对话都会卡顿」——虽然主因是冷启动预填充，这种每步一次的同步磁盘读
  // 也不该留着。改成读一次缓存，写入时 invalidate。
  const sessionCache = { at: 0, value: null }
  const SESSION_CACHE_MS = 2000

  const readSession = () => {
    if (sessionCache.value && Date.now() - sessionCache.at < SESSION_CACHE_MS) return sessionCache.value
    const saved = readJsonFile(stateFile, null)
    const topics = Array.isArray(saved?.topics)
      ? saved.topics.filter((t) => t && typeof t.id === 'string' && t.id)
      : []
    const value = {
      mainSessionId: typeof saved?.mainSessionId === 'string' ? saved.mainSessionId : '',
      cwd: typeof saved?.cwd === 'string' ? saved.cwd : '',
      topics: topics.map((t) => ({
        id: String(t.id),
        title: typeof t.title === 'string' ? t.title : '',
        // manual = 用户在右键菜单里亲手改过名。只有这种名字才盖过 DSH 原生标题，
        // 否则一律显示官方 session-title 生成的名字（见 client.js 的 resolveTopicTitle）。
        manual: t.manual === true,
        createdAt: Number(t.createdAt || 0),
      })),
    }
    sessionCache.value = value
    sessionCache.at = Date.now()
    return value
  }

  const writeSession = (next) => {
    const topics = (Array.isArray(next.topics) ? next.topics : [])
      .filter((t) => t && typeof t.id === 'string' && t.id)
      .slice(0, 30)
      .map((t) => ({
        id: String(t.id),
        title: typeof t.title === 'string' ? t.title : '',
        manual: t.manual === true,
        createdAt: Number(t.createdAt || 0),
      }))
    keepBeforeWrite(stateFile)
    writeJsonFile(stateFile, {
      version: 1,
      updatedAt: new Date().toISOString(),
      mainSessionId: typeof next.mainSessionId === 'string' ? next.mainSessionId : '',
      cwd: typeof next.cwd === 'string' ? next.cwd : '',
      topics,
    })
    // 写完立刻作废缓存：否则接下来的 2 秒里 isOurSession() 还按旧名单判断，
    // 刚新建的话题会有一小段「注入不生效」的窗口。
    sessionCache.value = null
    sessionCache.at = 0
  }

  /* ---------------- 人格（用户 2026-11-16 点单） ---------------- */

  // 单独一个文件，不塞进 state.json：state.json 是「会话登记」，每个会话每一步
  // 都会被 isOurSession() 读一遍。把一段几千字的人格塞进去，等于每步都解析一遍长文本。
  const personaFile = join(dataDir, 'persona.json')
  // 上限 4000 字：官方那段默认人格才 60 字，4000 字已经能写非常细的说话规则了；
  // 再长就是往每一轮的 system prompt 里灌水，直接拖慢首字延迟。
  const PERSONA_MAX_CHARS = 4000

  const personaCache = { at: 0, value: null }
  const PERSONA_CACHE_MS = 2000

  /**
   * 当前人格设置。
   *   enabled  —— 关掉时**不注册** section，于是官方默认人格（standard 预设那句
   *               "You are a coding agent..."）继续生效。注意不能改成「注册一个空
   *               section」：空文本的 section 仍然会盖住同名的全局那条，等于把人
   *               格抹成毫无设定。
   *   custom   —— 用户自己写的正文（可能为空）。
   *   customOn —— 用户是不是真写了。没写就用内置那段 BUILTIN_PERSONA。
   *   text     —— 最终生效的正文（关掉时是空串）。
   */
  const readPersona = () => {
    if (personaCache.value && Date.now() - personaCache.at < PERSONA_CACHE_MS) return personaCache.value
    const saved = readJsonFile(personaFile, null)
    const custom = typeof saved?.text === 'string' ? saved.text : ''
    const enabled = saved?.enabled !== false
    const customOn = custom.trim() !== ''
    const value = {
      enabled,
      custom,
      customOn,
      text: enabled ? (customOn ? custom : BUILTIN_PERSONA) : '',
    }
    personaCache.value = value
    personaCache.at = Date.now()
    return value
  }

  /** 每个装配步骤都会调它（section.text 是函数），所以只读缓存。 */
  const personaText = () => {
    try {
      return String(readPersona().text || '')
    } catch {
      return ''
    }
  }

  const writePersona = (next) => {
    keepBeforeWrite(personaFile)
    writeJsonFile(personaFile, {
      version: 1,
      updatedAt: new Date().toISOString(),
      enabled: next?.enabled !== false,
      text: String(next?.text ?? '').slice(0, PERSONA_MAX_CHARS),
    })
    // 写完全局生效：section.text 是函数，下一次装配就读到新值，不用重启会话。
    personaCache.value = null
    personaCache.at = 0
  }

  /* ---------------- QQ 通道 ---------------- */

  // SnowLuma 根目录：优先配置，其次官方安装器的默认位置 `~/snowluma`。
  // 2026-11-21 起不写死某台机器的绝对路径 —— 分发给别人装时必须能自己找到。
  const snowlumaHome = String(cfg.snowlumaHome || '').trim() || join(homedir(), 'snowluma')
  // 允许私聊的 QQ 号：配置里给了就用配置，否则默认只放行 owner。
  const allowPrivate = (() => {
    const fromCfg = Array.isArray(cfg.allowPrivate) ? cfg.allowPrivate : []
    if (fromCfg.length) return fromCfg.map((x) => String(x))
    const owner = String(cfg.ownerQQ || '').trim()
    return owner ? [owner] : []
  })()

  const qqChannel = createQQChannel({
    dataDir,
    lookup: (name) => lookup(ctx, name),
    homeDir: snowlumaHome,
    log: (line) => {
      try {
        ctx.logger?.info?.(`[${PLUGIN_NAME}][qq] ${line}`)
      } catch {}
    },
  })
  qqChannel.setHomeProvider(() => resolveHome())
  qqChannel.setMainSessionProvider(() => readSession().mainSessionId)
  qqChannel.setAllowProvider(() => allowPrivate)
  // 点开关就自动把 SnowLuma 拉起来（配置里写 autoStartSnowLuma: false 可以关掉）
  qqChannel.setAutoStart(cfg.autoStartSnowLuma !== false)

  /* ---------------- B 站通道（只读） ---------------- */

  // 凭证与 dsh-bili-watch 共用同一份文件：那边扫码登录过，这边直接能用，不用再登一次。
  const dshHomeDir = process.env.DSH_HOME || join(homedir(), '.dsh')
  const biliChannel = createBiliChannel({
    dshHome: dshHomeDir,
    // config 里可以额外指定凭证路径（换号/多份凭证时用）
    credPaths: Array.isArray(cfg.biliCredPaths) ? cfg.biliCredPaths.map(String) : [],
    log: (line) => {
      try {
        ctx.logger?.info?.(`[${PLUGIN_NAME}][bili] ${line}`)
      } catch {}
    },
  })

  // B 站通道的日志：跟 QQ 一样做成环缓冲，卡片上显示最近几条。
  const biliLogs = []
  const biliPush = (text) => {
    biliLogs.push({ time: Date.now(), text: String(text) })
    while (biliLogs.length > 12) biliLogs.shift()
    try {
      ctx.logger?.info?.(`[${PLUGIN_NAME}][bili] ${text}`)
    } catch {}
  }
  // 登录态缓存：每次开关卡片/打开面板都会问一次，别每次都打 nav 接口。
  let biliProbeCache = { at: 0, value: null }
  const BILI_PROBE_TTL = 60 * 1000
  const biliProbe = async ({ force = false } = {}) => {
    if (!force && biliProbeCache.value && Date.now() - biliProbeCache.at < BILI_PROBE_TTL) {
      return biliProbeCache.value
    }
    let value
    try {
      value = await biliChannel.probe()
    } catch (e) {
      value = { ok: false, why: String((e && e.message) || e) }
    }
    biliProbeCache = { at: Date.now(), value }
    return value
  }


  /**
   * 把 QQ / B站通道的实时状态贴到通道卡片上。
   * 卡片上的 `status` 决定状态灯颜色（Data 属性），`note` 直接显示给人看。
   */
  const decorateChannels = () => {
    const live = qqChannel.status()
    return readChannels().map((c) => {
      if (c.id === 'bili') return decorateBili(c)
      if (c.id !== 'qq') return c
      // 状态文案要能区分「没启动 / 正在启动 / 启动失败 / 起来了但 QQ 没登录」这四种，
      // 否则用户只看到一句 fetch failed，不知道下一步该干什么。
      const launching = !!live.launching || /正在等 SnowLuma/.test(String(live.logs?.slice(-1)?.[0]?.text || ''))
      const note = !c.enabled
        ? '关着的。打开后会自动拉起本机的 SnowLuma 并连上去'
        : live.phase === 'online'
          ? `${live.nickname || live.uin || 'QQ'} 已连上${live.inFlight > 0 ? `，正在回 ${live.inFlight} 条` : ''}`
          : launching
            ? '正在启动 SnowLuma，等它就绪…'
            : live.phase === 'connecting'
              ? '正在连接…'
              : live.error || '正在连接…'
      return {
        ...c,
        status: !c.enabled ? 'off' : live.phase === 'online' ? 'online' : live.phase === 'error' ? 'error' : 'connecting',
        note,
        live: {
          phase: live.phase,
          running: live.running,
          uin: live.uin,
          nickname: live.nickname,
          bindings: live.bindings,
          inFlight: live.inFlight,
          lastEventAt: live.lastEventAt,
          launching,
          autoStart: live.autoStart,
          logs: live.logs,
        },
      }
    })
  }

  /**
   * B 站卡片：状态来自缓存过的登录态探测（60 秒内不重复打 nav 接口）。
   *
   * 这里**同步**返回 —— decorateChannels 被三个端点调用，改成 async 会牵连一片。
   * 所以探测放在 `refreshBiliProbe()` 里异步跑，状态用「上次探测的结果」。
   */
  /** B 站通道是否开着——起草稿前先问一句，免得用户以为发出去了其实通道是关的。 */
  const biliChannelEnabled = () => readChannels().some((c) => c.id === 'bili' && c.enabled)

  const decorateBili = (c) => {
    const p = biliProbeCache.value
    const checkedAt = biliProbeCache.at || 0
    let status = 'off'
    let note = '关着的。打开后可以粘 BV 号看视频信息与热评'
    if (c.enabled) {
      if (!p) {
        status = 'connecting'
        note = '正在检查 B 站登录态…'
      } else if (p.ok) {
        status = 'online'
        const u = p.user || {}
        note = `已登录：${u.name || '（未知）'}${u.mid ? `（${u.mid}）` : ''}`
      } else {
        status = 'error'
        note = p.why || '凭证不可用'
      }
    }
    return {
      ...c,
      status,
      note,
      live: {
        phase: status === 'online' ? 'online' : status === 'error' ? 'error' : status === 'off' ? 'idle' : 'connecting',
        running: !!c.enabled,
        checkedAt,
        user: p && p.ok ? p.user : null,
        credentialPath: p && p.path ? p.path : '',
        why: p && !p.ok ? p.why : '',
        logs: biliLogs.slice(-12),
      },
    }
  }

  /** 异步刷新 B 站登录态（开关打开时、面板轮询时会调）。 */
  const refreshBiliProbe = async (opts) => {
    try {
      const v = await biliProbe(opts)
      biliPush(v.ok ? `登录态正常：${(v.user && v.user.name) || ''}` : `登录态不可用：${v.why}`)
      return v
    } catch (e) {
      biliPush(`检查登录态失败：${String((e && e.message) || e)}`)
      return { ok: false, why: String((e && e.message) || e) }
    }
  }


  // 会话事件是「QQ 那头问一句 → 这边答完 → 再发回 QQ」的回话来源。
  // 全局监听、只读：真正发不发给 QQ 由通道自己的 running 位决定。
  const offSessionEvent = (() => {
    try {
      return ctx.on('session/event', (session, event) => qqChannel.onSessionEvent(session, event), { global: true })
    } catch {
      return undefined
    }
  })()

  // 上次关着就是关着；上次是开着的，插件重载后自动接着连（DSH 重启不用手动再点一次）。
  if (readChannels().some((c) => c.id === 'qq' && c.enabled)) {
    void qqChannel.start().catch((e) => {
      try {
        ctx.logger?.warn?.(`[${PLUGIN_NAME}][qq] 自动连接失败：${String(e?.message || e)}`)
      } catch {}
    })
  }

  // B 站同理：开关是开着的话，重载后立刻验一次登录态，界面一打开就是准的。
  if (readChannels().some((c) => c.id === 'bili' && c.enabled)) {
    void refreshBiliProbe({ force: true }).catch(() => {})
  }

  /* ---------------- B 站值班（主动刷 + 攒草稿 + 私信） ---------------- */

  /**
   * 「问模型」这一步：开一个临时会话当一次性的问询通道，问完就删。
   *
   * 为什么不借用常驻会话：值班每轮都往里塞一大段素材 + 要一段格式化回复，
   * 混进人的对话里会污染上下文，人也没法专心聊天。临时会话问完即弃，互不影响。
   *
   * 发送走 `sessionController.prompt(request, signal)` —— 注意 **signal 是必需的**，
   * 它的第一行就是 `signal.throwIfAborted()`，少传会抛
   * `Cannot read properties of undefined (reading 'throwIfAborted')`
   * （这个坑 2026-11-11 在 QQ 通道上已经踩过一次）。
   */
  const askModel = async (text, { timeoutMs = 240000, provider = '', model = '', cwd = '', keepSession = false } = {}) => {
    const controller = lookup(ctx, 'sessionController')
    if (!controller || typeof controller.create !== 'function' || typeof controller.prompt !== 'function') {
      return { ok: false, why: '拿不到 sessionController，没法问模型' }
    }
    let sessionId = ''
    try {
      const created = await controller.create({ cwd: cwd || resolveHome() || dataDir })
      sessionId = String(created?.sessionId || '')
    } catch (e) {
      return { ok: false, why: `建临时会话失败：${String(e?.message || e)}` }
    }
    if (!sessionId) return { ok: false, why: '建临时会话失败：没有返回 sessionId' }

    const chunks = []
    let done = false
    let settle = () => {}
    const finished = new Promise((r) => {
      settle = r
    })
    const off = (() => {
      try {
        return ctx.on(
          'session/event',
          (session, event) => {
            if (!session || String(session.id) !== sessionId) return
            try {
              if (event?.type === 'assistant/message') {
                const content = event?.data?.message?.content
                if (Array.isArray(content)) {
                  for (const block of content) {
                    if (block && block.type === 'text' && block.text) chunks.push(String(block.text))
                  }
                }
              } else if (event?.type === 'turn/end') {
                done = true
                settle()
              }
            } catch {}
          },
          { global: true },
        )
      } catch {
        return undefined
      }
    })()

    const limit = Math.min(Math.max(Number(timeoutMs) || 240000, 5000), 600000)
    const timer = setTimeout(() => settle(), limit)
    if (timer && typeof timer.unref === 'function') timer.unref()

    try {
      // 钉死模型（配置里填了才钉，没填就跟随 DSH 默认，不自作主张）
      if (provider && model) {
        try {
          await controller.selectModel({ sessionId, provider, model })
        } catch {}
      }
      const admission = new AbortController()
      const admissionTimer = setTimeout(() => admission.abort(), 30000)
      if (admissionTimer && typeof admissionTimer.unref === 'function') admissionTimer.unref()
      try {
        const r = await controller.prompt(
          {
            requestId: `wilbot-duty-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`,
            sessionId,
            mode: 'queue',
            content: [{ type: 'text', text: String(text) }],
            clientTimeZone: 'Asia/Shanghai',
          },
          admission.signal,
        )
        if (r && r.ok === false) return { ok: false, why: String(r.error?.message || r.error || '投递失败') }
      } finally {
        clearTimeout(admissionTimer)
      }

      await finished
      const answer = chunks.join('').trim()
      if (!answer) return { ok: false, why: done ? '模型没有回复任何内容' : `等模型超时了（${Math.round(limit / 1000)} 秒）` }
      return { ok: true, text: answer, sessionId }
    } catch (e) {
      return { ok: false, why: String((e && e.message) || e), sessionId }
    } finally {
      clearTimeout(timer)
      try {
        if (typeof off === 'function') off()
        else off?.dispose?.()
      } catch {}
      // 临时会话用完就清掉：不删的话每跑一轮都多一个空会话堆在侧栏。
      // 例外：keepSession —— 派到延伸端的那条会话要留着，用户才能在原生侧栏里
      // 看到它归进了对应分组（这才是「派生会话被 DSH 自动归组」的证据）。
      if (!keepSession) {
        try {
          await deleteSession(sessionId)
        } catch {}
      }
    }
  }

  /**
   * 在某个延伸端目录里跑一件活，并把派生会话的归组情况记下来。
   *
   * 为什么要单独一层、而不是直接 askModel(text, {cwd})：用户 2026-12-02 明确要求
   * 「检测派生会话被 DSH 自动归组」。这句话的意思是，他要能在原生侧栏里看到
   * 这条会话躺在对应分组里 —— 而不是干完活之后凭空多出一行不知道归哪儿的东西。
   * 归组是 dsh-session-manager 在 session/created 时按 cwd 补登的（异步、可能慢一拍），
   * 所以这里必须查，而且要在跑完之后再查一次（先查一次 → 干活 → 再查一次）。
   */
  const runInRegion = async (region, text, opts = {}) => {
    const before = await probeDerivedSession(region.path, '').catch(() => null)
    const r = await askModel(text, { ...opts, cwd: region.path, keepSession: true })
    const sessionId = String(r?.sessionId || '')
    // DSH 的补登是异步的，给它一点时间再问。
    if (sessionId) {
      await new Promise((ok) => {
        const timer = setTimeout(ok, 1200)
        if (timer && typeof timer.unref === 'function') timer.unref()
      })
    }
    const after = sessionId ? await probeDerivedSession(region.path, sessionId).catch(() => null) : null
    return { ...r, regionId: region.id, regionPath: region.path, sessionId, grouping: after, hadWorkspace: !!(before && before.ok) }
  }

  const duty = createBiliDuty({
    dataDir,
    biliChannel,
    // 值班的两个 json（duty.json / duty-state.json）也走同一套备份，
    // 否则「刷过哪些视频」「攒了哪些草稿」这类只写一次的东西丢了就再也补不回来。
    beforeWrite: keepBeforeWrite,
    log: (line) => {
      try {
        ctx.logger?.info?.(`[${PLUGIN_NAME}][duty] ${line}`)
      } catch {}
    },
    ask: (text, opts) => askModel(text, { ...opts, provider: dutyCfgProvider(), model: dutyCfgModel() }),
  })
  const dutyCfgProvider = () => String(duty.getConfig().provider || '')
  const dutyCfgModel = () => String(duty.getConfig().model || '')
  // 值班轮的用户可见日志（卡片上滚动的那些）
  const dutyLogs = []
  const dutyPush = (text) => {
    dutyLogs.push({ time: Date.now(), text: String(text) })
    while (dutyLogs.length > 20) dutyLogs.shift()
  }
  // 把值班引擎自己的 say 也接一份到卡片上
  // （createBiliDuty 的 log 已经在上面接了 ctx.logger，这里再包一层给界面）
  const dutyRun = async (opts) => {
    dutyPush(opts?.reason === 'manual' ? '手动跑一轮：开始采集…' : `定时轮开始：${opts?.reason || ''}`)
    const r = await duty.runOnce(opts)
    // 私信结果也要写进这张卡片：用户 2026-11-13 跑完一轮问「怎么没给我私信」，
    // 当时日志只写「挑了 N 条，攒了 N 条草稿」，私信有没有发、为什么没发，一个字都没有。
    const dmNote = r?.dm ? (r.dm.sent ? '，已私信给你' : `，没发私信（${r.dm.why || '未知原因'}）`) : ''
    dutyPush(
      r.ok
        ? `这一轮挑了 ${r.items?.length || 0} 条${r.draftAdded ? `，攒了 ${r.draftAdded} 条评论草稿` : ''}${dmNote}`
        : `这一轮没跑成：${r.why || ''}`,
    )
    return r
  }
  // 插件加载时：值班开着就把定时器接上（跟 QQ/B站通道的「上次开着就接着跑」一致）
  if (duty.getConfig().enabled) {
    try {
      duty.start()
      dutyPush('值班定时器已接上（上次是开着的）')
    } catch (e) {
      dutyPush(`定时器启动失败：${String(e?.message || e)}`)
    }
  }

  /**
   * 每日蒸馏（用户 2026-11-20 点单的第三件：「昨天我们弄到哪了」要答得上来）。
   *
   * 材料从哪来：wilbot 自己那几个话题会话里**昨天**说过的话。不去扫全部 32 个会话 ——
   * 那是「知道工作台」的活儿（buildDigest 每步都在做），而这里要的是「我们俩昨天聊了啥」，
   * 扫别人会话只会把无关内容也压进摘要里。
   *
   * 为什么不挂定时器：DSH 常年关着，定时器在关机时不存在。改成「跨天第一次活动时补做」——
   * 反正它唯一的意义就是下次开口前能带上。
   */
  const daily = createDaily({
    dataDir,
    beforeWrite: keepBeforeWrite,
    log: (line) => {
      try {
        ctx.logger?.info?.(`[${PLUGIN_NAME}][daily] ${line}`)
      } catch {}
    },
  })

  /**
   * 收集 [from, to] 区间里 wilbot 话题会话说过的话（含首尾两天）。
   *
   * 只扫 wilbot 自己的会话：不去扫全部 32 个（那是「知道工作台」的活儿，
   * buildDigest 每步都在做），这里要的是「我们俩那几天聊了啥」，
   * 扫别人会话只会把无关内容也压进摘要里。
   *
   * 返回 `{ text, date }`：`date` 是材料里最新那天 —— 摘要就记在那天下面，
   * 这样「隔了几天才回来」的人看到的日期也是对的。
   */
  const collectRange = async (from, to) => {
    const sq = lookup(ctx, 'sessionQuery')
    if (!sq || typeof sq.readSession !== 'function') return { text: '', date: '' }
    const state = readSession()
    const ids = [state.mainSessionId, ...state.topics.map((t) => t.id)].filter(Boolean)
    const lines = []
    let latest = ''
    // 2026-12-04 加：跟 client.js 的 ingest() 同一套逻辑 ——
    // 插件派给模型的整轮任务（dream / reflect）里，注入的那条 user 消息有 source.kind 能滤，
    // 但模型对它的回答是普通 assistant/message，没有任何来源标记。
    // 实测后果：12-02 那条 daily 存下来的原始材料全是「本组整理完成」这类回执，
    // 一句真话都没有。所以这里按「轮」静音：见到任务注入就一直忽略到 turn/end。
    const TASK_INJECTION = /^\[meow-memory-(?:dream|reflect)\]/
    let muteTask = false
    for (const sid of new Set(ids)) {
      // 每个会话单独重置：上一条会话如果恰好在一轮任务中途断了（没有 turn/end），
      // 静音标记会漏到下一条会话，把人家正常的话全吞掉。
      muteTask = false
      try {
        const loaded = await sq.readSession(sid)
        const events = Array.isArray(loaded?.events) ? loaded.events : []
        for (const ev of events) {
          const at = Number(ev?.data?.time || ev?.time || 0)
          if (!at) continue
          const day = dayKey(new Date(at))
          if (day < from || day > to) continue
          // ⚠ 别在这里就更新 latest：一天里的第一条事件可能是 session/end-seed、
          // turn/end 这种「有日期但没有台词」的，它会把 latest 顶到那个空日子上。
          // 2026-12-01 实测：11-29 整天只有 1 条 session/end-seed，于是这天的摘要被
          // 挂在 11-29 名下，和 11-28 那条讲同一件事 → 近况里出现两条重复的。
          // 只有真攒出台词了才认这一天。
          const kind = ev?.type
          if (kind === 'turn/end') { muteTask = false; continue }
          if (kind === 'user/message') {
            const sk = ev?.data?.source?.kind
            if (sk !== undefined && sk !== 'user') {
              // 除了一般的注入，还要认出「这是插件派活」——它会把接下来整轮的回答都变成回执。
              const joined = (ev?.data?.content || [])
                .filter((b) => b && b.type === 'text')
                .map((b) => String(b.text || ''))
                .join(' ')
                .trim()
              if (TASK_INJECTION.test(joined)) muteTask = true
              continue
            }
            const text = (ev?.data?.content || [])
              .filter((b) => b && b.type === 'text')
              .map((b) => String(b.text || ''))
              .join(' ')
              .trim()
            if (text) {
              lines.push(`${day}｜我：${text.slice(0, 160)}`)
              if (day > latest) latest = day
            }
          } else if (kind === 'assistant/message') {
            if (muteTask) continue
            const text = (ev?.data?.message?.content || [])
              .filter((b) => b && b.type === 'text')
              .map((b) => String(b.text || ''))
              .join(' ')
              .trim()
            if (text) {
              lines.push(`${day}｜你：${text.slice(0, 160)}`)
              if (day > latest) latest = day
            }
          }
          if (lines.length >= 120) break
        }
      } catch {}
      if (lines.length >= 120) break
    }
    return { text: lines.join('\n'), date: latest }
  }

  /** 跨天第一次活动时蒸一次；失败也不影响近况（daily 内部全吞）。 */
  const maybeDistillDaily = async () => {
    try {
      return await daily.maybeDistill({ ask: (text) => askModel(text, { timeoutMs: 120000 }), collect: collectRange })
    } catch (e) {
      return { ok: false, why: String(e?.message || e) }
    }
  }

  /**
   * 读「他现在真正能选的模型」——给值班面板的模型下拉用。
   *
   * 数据源和聊天输入框旁边那个选择器完全一样（Host 的 buildModelCatalog 走的也是这三个
   * llm 调用：listProviders → listModels → resolveModelInfo）。不自己维护一份名单，
   * 免得 provider 换了一家、面板里还挂着已经不存在的模型名，一跑就 NO_ADAPTER。
   *
   * 列表 60 秒内复用一次：面板每 8 秒轮询，不能每次都把全部 provider 的模型目录拉一遍。
   */
  let catalogCache = { at: 0, value: null }
  const MODEL_CATALOG_TTL = 60 * 1000
  const readModelCatalog = async () => {
    const now = Date.now()
    if (catalogCache.value && now - catalogCache.at < MODEL_CATALOG_TTL) return catalogCache.value
    const llm = lookup(ctx, 'llm')
    if (!llm || typeof llm.listProviders !== 'function') return null
    try {
      const providers = llm.listProviders()
      const groups = []
      for (const provider of providers) {
        try {
          const models = await llm.listModels(provider.id)
          const entries = []
          for (const model of models || []) {
            let label = model.name || model.id
            let efforts = []
            try {
              const info = await llm.resolveModelInfo(provider.id, model.id)
              if (info && info.reasoning && Array.isArray(info.reasoning.efforts)) {
                efforts = info.reasoning.efforts.map((e) => ({ id: e.id, name: e.name || e.id }))
              }
            } catch {}
            entries.push({ id: model.id, name: label, efforts })
          }
          if (entries.length) groups.push({ id: provider.id, name: provider.name || provider.id, models: entries })
        } catch {}
      }
      const value = { groups }
      catalogCache = { at: now, value }
      return value
    } catch {
      return null
    }
  }



    /**
     * 定位一条会话在磁盘上的目录。
     *
     * 先问持久层（persistence.locate），拿不到再遍历 `$DSH_HOME/sessions/<project>/`
     * 下所有候选目录名。每一步都过 assertSessionDirectory —— 宁可返回 undefined
     * （说明它是只有内存条目的空会话，没落盘），也不猜目录。
     */
    const sessionRoot = () => {
      const dshHome = process.env.DSH_HOME || join(homedir(), '.dsh')
      return join(dshHome, 'sessions')
    }

    const sessionDirOf = async (sessionId) => {
      assertSessionId(sessionId)
      const root = sessionRoot()
      const persistence = lookup(ctx, 'sessionPersistence')
      if (persistence && typeof persistence.list === 'function' && typeof persistence.locate === 'function') {
        try {
          const list = await persistence.list()
          const header = (Array.isArray(list) ? list : []).find((it) => it && it.id === sessionId)
          if (header) {
            const located = persistence.locate(header)
            const p = located && located.path
            if (typeof p === 'string') {
              await assertSessionDirectory(root, dirname(p), sessionId)
              return dirname(p)
            }
          }
        } catch {}
      }
      let projects = []
      try {
        projects = readdirSync(root, { withFileTypes: true })
      } catch {
        return undefined
      }
      for (const proj of projects) {
        if (!proj.isDirectory() || proj.isSymbolicLink()) continue
        for (const candidate of candidateSessionDirs(sessionId)) {
          const dir = join(root, proj.name, candidate)
          try {
            await assertSessionDirectory(root, dir, sessionId)
          } catch {
            continue
          }
          const hit = ARTIFACT_NAMES.some((name) => existsSync(join(dir, name)))
          if (hit) return dir
        }
      }
      return undefined
    }

    /**
     * 停掉一条还在跑的会话。顺序照抄 dsh-session-manager：
     * cancel → scope.dispose → stopSessionActivity。停不下来就不许删。
     */
    const stopSession = async (sessionId) => {
      const sessionsSvc = lookup(ctx, 'sessions')
      const agentsSvc = lookup(ctx, 'agents')
      const registry = lookup(ctx, 'workspaceRegistry')
      const liveSession = typeof sessionsSvc?.get === 'function' ? sessionsSvc.get(sessionId) : undefined
      const liveAgent = typeof agentsSvc?.get === 'function' ? agentsSvc.get(sessionId) : undefined
      const running = liveSession?.activeTurn !== undefined || liveAgent?.status === 'running' || liveAgent?.busy === true
      if (liveAgent) {
        try {
          liveAgent.cancel?.({ kind: 'disposed' })
        } catch {}
        try {
          if (typeof liveAgent.scope?.dispose === 'function') {
            await Promise.race([liveAgent.scope.dispose(), new Promise((r) => setTimeout(r, 3000))])
          }
        } catch {}
      }
      if (registry && typeof registry.stopSessionActivity === 'function') {
        try {
          await registry.stopSessionActivity(sessionId)
        } catch {}
      }
      return running
    }

    /**
     * 真删一条会话：停 → flush → detach（发 session/disposed 让所有客户端掉行）
     * → 重新解析目录（空会话可能刚物化）→ 从工作区摘掉 + 取消归档
     * → assertSessionDirectory 后 rm 目录。
     *
     * 只允许删 wilbot 自己登记过的话题，调用方必须先做归属校验。
     */
    const deleteSession = async (sessionId) => {
      assertSessionId(sessionId)
      const sessionsSvc = lookup(ctx, 'sessions')
      const agentsSvc = lookup(ctx, 'agents')
      const registry = lookup(ctx, 'workspaceRegistry')
      const result = { sessionId, wasLive: false, filesRemoved: false, dir: '' }

      const liveSession = typeof sessionsSvc?.get === 'function' ? sessionsSvc.get(sessionId) : undefined
      if (liveSession) {
        result.wasLive = true
        await stopSession(sessionId)
        try {
          if (typeof sessionsSvc.flush === 'function') await sessionsSvc.flush(liveSession)
        } catch {}
        let detached = false
        try {
          const entry = sessionsSvc?.store?.get?.(sessionId)
          if (entry && typeof entry.detach === 'function') {
            entry.detach()
            detached = true
            await new Promise((r) => setTimeout(r, 200))
          }
        } catch {}
        if (!detached) {
          try {
            ctx.emit?.('session/disposed', { id: sessionId })
          } catch {}
        }
      }
      try {
        agentsSvc?.store?.delete?.(sessionId)
      } catch {}

      // 必须在 detach/flush 之后再解析：空会话是 flush 时才写出第一个工件的。
      const dir = await sessionDirOf(sessionId)
      if (dir) result.dir = dir

      // 从工作区登记里摘掉 + 取消归档（否则侧栏可能还留着一条指向空目录的会话）。
      try {
        const list = typeof registry?.list === 'function' ? registry.list() : []
        for (const entity of Array.isArray(list) ? list : []) {
          const ids = Array.isArray(entity?.record?.sessionIds)
            ? entity.record.sessionIds
            : Array.isArray(entity?.sessionIds)
              ? entity.sessionIds
              : []
          if (ids.includes(sessionId) && typeof entity.detachSession === 'function') {
            await entity.detachSession(sessionId)
          }
        }
        if (typeof registry?.unarchiveSession === 'function') await registry.unarchiveSession(sessionId)
      } catch {}

      if (dir) {
        await assertSessionDirectory(sessionRoot(), dir, sessionId)
        await rm(dir, { recursive: true, force: true })
        result.filesRemoved = true
      }
      return result
    }

  /* ---------------- 工作台：最近会话 / 文件 ---------------- */

  const collectRecent = async (limit = 8, excludeIds = null) => {
    const sc = lookup(ctx, 'sessionController')
    if (!sc || typeof sc.list !== 'function') {
      return { items: [], why: 'sessionController 不可用（工作台近况为空）' }
    }
    try {
      const result = await sc.list({})
      const items = Array.isArray(result?.items) ? result.items : []
      const rows = items
        .filter((it) => it && it.sessionId && it.origin !== 'subagent')
        // wilbot 自己的话题已经在上面的「话题」块里列过了，别在这再出现一次。
        .filter((it) => !(excludeIds && excludeIds.has(String(it.sessionId))))
        .map((it) => {
          const values = it.projections?.values || {}
          const title = values.title || values.sessionListMetadata?.title || ''
          return {
            sessionId: String(it.sessionId),
            title: String(title || ''),
            updatedAt: Number(it.updatedAt || 0),
            running: !!it.running,
            blank: !!it.blank,
            // 空会话（没说过话）在界面上显示成「（未命名）」，噪音很大，
            // 这里直接把空会话挡掉，只留真的聊过天的那些。
            hasContent: !it.blank,
            cwd: typeof it.cwd === 'string' ? it.cwd : '',
          }
        })
        .sort((a, b) => b.updatedAt - a.updatedAt)
        .slice(0, limit)
      return { items: rows }
    } catch (e) {
      return { items: [], why: String(e?.message || e) }
    }
  }

  /**
   * wilbot 自己的工作目录（话题会话的 cwd 都落在这里）。
   *
   * 它必须**不是**任何已注册工作区，侧栏才不会多出一项 —— 这是用户
   * 2026-11-08 拍板的「侧栏干净」路线。记忆库不受影响：meow-memory 只按
   * 会话 cwd 找 `<cwd>\.dsh-meow\memory.db`，而这个目录下的 `.dsh-meow`
   * 已经做成指向 `聊天\.dsh-meow` 的 junction，所以两边仍然是同一份记忆。
   */
  const resolveHome = () => {
    const configured = String(cfg.homeDir || '').trim()
    if (configured) return configured
    // 默认落在工作区的同级目录：<workspace>\..\wilbot
    const base = String(cfg.workspaceRoot || '').trim()
    if (base) {
      try {
        const parent = dirname(base)
        if (parent) return join(parent, 'wilbot')
      } catch {}
    }
    return join(homedir(), 'wilbot')
  }

  /**
   * 首次装完的自举：把 homeDir 建出来，并尽量接上记忆库。
   *
   * 为什么要这一步（用户 2026-11-21 原话「我要的是插件，在手机上安装好，
   * 然后自动配置好环境，就能使用，就跟插件市场里的一样」）：光装包不建目录，
   * 第一次开会话时 sessionController.create({ cwd }) 会拿到一个不存在的 cwd；
   * 更糟的是 meow-memory 只按 `<cwd>\.dsh-meow\memory.db` 找记忆库，
   * 新目录下没有联接 → 她「失忆」但界面上完全看不出来。
   *
   * 联接目标怎么找：从 homeDir 往上逐级找已有的 `.dsh-meow`（同级工作区里的），
   * 找到就联过去；找不到就什么都不做（当作全新环境，本来就没有旧记忆）。
   * 全程 try/catch：建目录失败不能让插件挂掉，只是这轮先没有记忆。
   */
  const bootstrapHome = () => {
    const home = resolveHome()
    const report = { home, created: false, linked: false, linkTarget: '', why: '' }
    try {
      if (!existsSync(home)) {
        mkdirSync(home, { recursive: true })
        report.created = true
      }
    } catch (e) {
      report.why = `建目录失败：${String(e?.message || e)}`
      return report
    }
    // 已经有联接/目录了就别动
    const meow = join(home, '.dsh-meow')
    try {
      if (existsSync(meow)) {
        report.why = '已经有 .dsh-meow'
        return report
      }
    } catch {}
    // 往上找兄弟目录里的既有记忆库
    let target = ''
    try {
      let dir = home
      for (let i = 0; i < 4; i += 1) {
        dir = dirname(dir)
        if (!dir || dir === home) break
        const candidate = join(dir, '.dsh-meow')
        if (existsSync(join(candidate, 'memory.db'))) {
          target = candidate
          break
        }
      }
    } catch {}
    if (!target) {
      report.why = '附近没有现成的记忆库，按全新环境处理'
      return report
    }
    report.linkTarget = target
    try {
      // Windows 用 junction（不需要管理员权限、跨盘也行），其余平台用 symlink。
      symlinkSync(target, meow, process.platform === 'win32' ? 'junction' : 'dir')
      report.linked = true
    } catch (e) {
      report.why = `建记忆联接失败：${String(e?.message || e)}`
    }
    return report
  }

  /**
   * 工作台目录：已经登记的就用它；还没登记（首次安装）就从最近会话里推一个出来。
   * 这样第一次打开 wilbot 也不会得到「目录为空」，而是落在你最近干活的那个目录。
   */
  const resolveCwd = async (state) => {
    const saved = String(state?.cwd || '').trim()
    if (saved) {
      try {
        if (statSync(saved).isDirectory()) return saved
      } catch {}
    }
    const recent = await collectRecent(6)
    for (const r of recent.items) {
      const c = String(r.cwd || '').trim()
      if (!c) continue
      try {
        if (statSync(c).isDirectory()) return c
      } catch {}
    }
    return ''
  }

  const listFiles = (dir, max = 80) => {
    const target = String(dir || '').trim()
    if (!target) return []
    try {
      if (!statSync(target).isDirectory()) return []
      const entries = []
      for (const e of readdirSync(target, { withFileTypes: true })) {
        if (e.name.startsWith('.') || SKIP_DIRS.has(e.name)) continue
        let size = 0
        let mtime = 0
        try {
          const st = statSync(join(target, e.name))
          size = st.size
          mtime = st.mtimeMs
        } catch {}
        entries.push({ name: e.name, dir: e.isDirectory(), size, mtime })
      }
      entries.sort((a, b) => (b.dir ? 1 : 0) - (a.dir ? 1 : 0) || a.name.localeCompare(b.name, 'zh'))
      return entries.slice(0, max)
    } catch {
      return []
    }
  }

  /* ---------------- 《工作台近况》文本 ---------------- */

  /** 给一个 Promise 加超时：超时就当没结果，绝不让注入/检索被某条慢会话拖死。 */
  const withTimeout = (promise, ms, fallback) =>
    Promise.race([promise, new Promise((r) => setTimeout(() => r(fallback), ms))])

  /**
   * 看起来像「系统自动塞进去的话」而不是人说的话。
   *
   * 实测（2026-11-08）：会话里最后一条 user/message 常常是 `Current runtime context.`
   * 时间采样 `Time sampled while preparing…`、`[meow-memory-dream] 记忆整理任务…`
   * 这类机器提示，直接当「最后在说」显示出来，注入文本全是噪音。
   * 主判据是 source.kind（真正的用户输入是 'user'），这张表只兜底。
   */
  const isNoiseLine = (text) => {
    const s = text.trim()
    if (!s) return true
    return (
      /^\[/.test(s) ||
      /^Current runtime context/.test(s) ||
      /^Time sampled while preparing/.test(s) ||
      /^\[meow-memory/i.test(s) ||
      /^\[dsh-/.test(s) ||
      /^<[a-z-]+>/i.test(s) ||
      /^执行记忆反思任务/.test(s)
    )
  }

  /**
   * 某条会话「最后在做什么」——取最后一条**用户亲口说的话**的头 80 字。
   *
   * 不用 filterEvents 而用 readSession：后者返回原始事件，能拿到 `data.source.kind`，
   * 而 filterEvents 只给展平后的文本、拿不到来源 —— 那正是「把 runtime-context
   * 注入当成用户发言」的根源（2026-11-08 实测踩到）。
   * 只认 `source.kind === 'user'` 的消息，跳过所有注入（runtime-context / 记忆反思 /
   * agent-instructions 等）。读不出来就返回空串，这一行不显示。
   */
  /**
   * 「最后在说」的内存缓存：key = 会话 id，value = { stamp, text }。
   * stamp 用会话的 updatedAt —— 会话没动过就不必把整段 zstd 再解一遍。
   */
  const lastLineCache = new Map()

  const lastLineOf = async (sessionId, stamp) => {
    // 结果缓存：键是 (会话 id, 会话 updatedAt)。
    // 为什么必须缓存：本机 sessions 目录里 30 个 session.v4.jsonl.zstd 共 89 MB，
    // 最大的单个 16 MB，readSession 要把多帧 zstd 全部解压再回放，
    // 于是 6 条并发 × 每条 2.5 秒超时 = buildBrief 要跑 10~13 秒，
    // 大日志必然超时、「最后在说」全是空的（2026-11-14 实测）。
    // updatedAt 变了说明会话有动静，那时才重算。
    const key = String(sessionId || '')
    if (!key) return ''
    const hit = lastLineCache.get(key)
    if (hit && hit.stamp === stamp) return hit.text

    const sq = lookup(ctx, 'sessionQuery')
    if (!sq || typeof sq.readSession !== 'function') return ''
    let text = ''
    try {
      const loaded = await sq.readSession(sessionId)
      const events = Array.isArray(loaded?.events) ? loaded.events : []
      for (let i = events.length - 1; i >= 0; i--) {
        const event = events[i]
        if (!event || event.type !== 'user/message') continue
        const kind = event.data?.source?.kind
        // 有 kind 就必须是 'user'；没有 kind 的老数据再用文本特征兜底。
        if (kind !== undefined && kind !== 'user') continue
        const body = (event.data?.content || [])
          .filter((b) => b && b.type === 'text')
          .map((b) => String(b.text || ''))
          .join(' ')
          .replace(/\s+/g, ' ')
          .trim()
        if (isNoiseLine(body)) continue
        text = body.length > 80 ? body.slice(0, 80) + '…' : body
        break
      }
    } catch {}
    if (lastLineCache.size > 400) lastLineCache.clear()
    lastLineCache.set(key, { stamp, text })
    return text
  }

  const buildBrief = async (state, cwd) => {
    const lines = []
    lines.push('【工作台近况 · wilbot 自动附带】')
    lines.push('下面是这个工作台最近发生的事，供你理解用户提到的工作台任务。')
    lines.push('这是只读观察：可以据此理解、检索、读文件，但不要去改动别的会话。')
    if (cwd) lines.push(`工作台目录：${cwd}`)
    const recent = await collectRecent(10)
    // 空会话（点了新话题没说话）在这里只是噪音，不进注入文本。
    const items = recent.items.filter((r) => !r.blank).slice(0, 6)
    if (items.length) {
      // 并发取「最后在说」，每条 2.5 秒上限：sessionQuery 要回放整段日志，
      // 串行取 6 条可能拖到十几秒，开场注入就失去意义了。
      // 太大的日志直接跳过（见 BIG_SESSION_BYTES）：读它一次阻塞 0.7 秒，
      // 而这一行只是「最后在说什么」这种锦上添花的信息。
      const stamps = await Promise.all(items.map((r) => stampOf(r.sessionId, r.updatedAt).catch(() => '')))
      const tails = await Promise.all(
        items.map((r, i) => {
          if (sizeOfStamp(stamps[i]) > BIG_SESSION_BYTES) return ''
          return withTimeout(lastLineOf(r.sessionId, stamps[i]), 2500, '')
        }),
      )
      lines.push('最近会话（新 → 旧）：')
      items.forEach((r, i) => {
        let when = ''
        try {
          when = new Date(r.updatedAt || Date.now()).toLocaleString('zh-CN', { hour12: false })
        } catch {}
        const tag = r.running ? '（正在运行）' : ''
        lines.push(`- ${when}｜${r.title || '（未命名）'}${tag}`)
        // 「最后在做什么」才是真正让人接得上话的那一行。
        if (tails[i]) lines.push(`  最后在说：${tails[i]}`)
      })
    } else {
      lines.push(`最近会话：${recent.why || '暂无记录'}`)
    }
    if (state.topics.length > 1) {
      lines.push(`wilbot 里共有 ${state.topics.length} 个话题，当前是最近创建的那个。`)
    }
    lines.push(
      '用户提到具体某件事时，如果这里没写细节，调 workbench_recall 工具按关键词检索工作台历史会话，或直接读工作台文件确认真相，不要凭印象编。',
    )
    return lines.join('\n')
  }

  /* ---------------- 近况注入（运行上下文） ---------------- */

  /**
   * 为什么用 systemPrompt.context 而不是 agent.inject：
   *
   * 1) agent.inject 塞的是一条 user 消息，**永久留在会话里**，每次注入都往上叠，
   *    而且界面聊天流里看得见（contextProducer 给它 role:'inject' 标签行）。
   * 2) systemPrompt.context 是「运行上下文」：每一步由宿主重新求值，
   *    新的一份**覆盖**旧的，token 恒定不累积；界面上也不显示 ——
   *    dsh-client-ui-chat 的 isVisibleChatNode() 里硬性排除 `kind === 'context'`。
   *    用户 2026-11-14 明确要求「模型能读到、界面不要显示」，正对应这一条。
   *
   * 坑：resolveContext() 是同步的（源码里 `text: typeof entry.text === 'function'
   * ? entry.text(context) : entry.text`，没有 await），所以 text 函数**只能同步返回**。
   * 于是真正的读取放在 assemble 瀑布里先 await 一次，text 只读内存缓存。
   */

  /** 缓存:{ at, text }。text 为空串表示「这个会话不该有注入」。 */
  const digestCache = { at: 0, text: '', costMs: 0 }
  /** 正在算的那一次，避免同一时刻重复跑 buildDigest。 */
  let digestInflight = null

  /** 这个会话是不是 wilbot 自己的（常驻会话或已登记的话题）。 */
  const isOurSession = (sessionId) => {
    const id = String(sessionId || '')
    if (!id) return false
    const state = readSession()
    if (state.mainSessionId === id) return true
    return state.topics.some((t) => t.id === id)
  }

  /**
   * 对外分区的一段话：值班状态 + 草稿池 + QQ。
   * 全是同步读（duty.getState()/qqChannel.status() 都是同步的），不花 token 也不发请求。
   */
  /**
   * 自动整理（2026-12-04 用户点单「你做吧」，取代原来只能手点按钮）。
   *
   * 为什么不直接用 meow-memory 自带的扫描：见 lib/dream-sweep.js 文件头三条理由。
   * 这里只负责把「wilbot 认识谁 + 怎么读日志 + 怎么唤醒 + 怎么触发 /dream」四件事接上，
   * 判断逻辑全在 lib 里，方便单测。
   *
   * 触发 `/dream` 走 commands.execute —— 和手动那个按钮同一条路，
   * 但这里是 agent 自己调，不需要常驻会话活着。
   */
  const dreamSweep = createDreamSweep(
    {
      dataDir,
      log: (line) => {
        try {
          ctx.logger?.info?.(`[${PLUGIN_NAME}][sweep] ${line}`)
        } catch {}
      },
    },
    {
      // 扫谁：只扫 wilbot 自己登记过的话题。别去动别人的会话。
      listWatched: () => {
        const state = readSession()
        const ids = [state.mainSessionId, ...state.topics.map((t) => t.id)].filter(Boolean)
        const seen = new Set()
        const out = []
        for (const id of ids) {
          const sid = String(id || '')
          if (!sid || seen.has(sid)) continue
          seen.add(sid)
          out.push({ sessionId: sid })
        }
        return out
      },
      // 目录在不在。sessionDirOf 里已经做了路径逃逸校验，拿不到就返回 undefined。
      sessionDirOf: (id) => sessionDirOf(id),
      // 日志内容。读不出来返回 null（lib 里会当成「没内容」跳过，不会乱写）。
      readEvents: async (id) => {
        const sq = lookup(ctx, 'sessionQuery')
        if (!sq || typeof sq.readSession !== 'function') return null
        try {
          const loaded = await sq.readSession(id)
          return Array.isArray(loaded?.events) ? loaded.events : null
        } catch {
          return null
        }
      },
      // 唤醒：先看有没有活的，没有就 resume。
      //
      // 2026-12-04 实测过：`agents.resume({ resumeSessionId })` 对一个休眠的 wilbot
      // 话题会成功返回 agent（Host 侧 resumeObserved 会自己 composeAgent，
      // 不需要我们提供 provider/model —— 它走 this.agentOptions()）。
      agentsGet: (id) => {
        const agentsSvc = lookup(ctx, 'agents')
        if (!agentsSvc || typeof agentsSvc.get !== 'function') return null
        try {
          return agentsSvc.get(id) || null
        } catch {
          return null
        }
      },
      agentsResume: (id) => {
        const agentsSvc = lookup(ctx, 'agents')
        if (!agentsSvc || typeof agentsSvc.resume !== 'function') return null
        return agentsSvc.resume({ resumeSessionId: id })
      },
      // 有没有 /dream 这条命令。没有就别白跑一趟（没装记忆插件时）。
      canDream: (agent) => {
        const commands = lookup(ctx, 'commands')
        if (!commands || typeof commands.view !== 'function') return false
        try {
          const view = commands.view(agent)
          return !!(view && typeof view.get === 'function' && view.get('dream'))
        } catch {
          return false
        }
      },
      // 真触发。30 秒超时；成功判据是 result.kind === 'success'。
      runDream: async (agent) => {
        const commands = lookup(ctx, 'commands')
        if (!commands || typeof commands.execute !== 'function') {
          return { ok: false, why: '没有 commands 服务' }
        }
        const ac = new AbortController()
        const timer = setTimeout(() => ac.abort(), 30000)
        if (timer && typeof timer.unref === 'function') timer.unref()
        try {
          const r = await commands.execute(agent, '/dream', [], ac.signal)
          const result = r && r.result ? r.result : null
          if (!result) return { ok: false, why: '命令没有返回结果' }
          if (result.kind === 'success') return { ok: true, text: String(result.text || '') }
          return { ok: false, why: String(result.text || result.kind || '未说明') }
        } catch (e) {
          return { ok: false, why: String((e && e.message) || e) }
        } finally {
          clearTimeout(timer)
        }
      },
    },
  )

  /* ---------------- 记忆的时间语义（用户 2026-12-04 计划第 5 步） ----------------
   *
   * 只读：打开 meow-memory 的 memory.db，把 created_at / updated_at /
   * editHistory_infoFrom 三样现成的数据算成 validFrom / validTo / supersededBy。
   * **不写库、不加列、不改 meow-memory** —— 那是别人的包，升级会覆盖。
   *
   * 为什么需要它：检索到一条 11 月的旧说法和一条 12 月的新说法时，没有时间语义
   * 就只能二选一，选错就是骗人。有了它才能说「你 11 月是这么想的，12 月改成了这样」。
   */
  const memoryTime = (() => {
    try {
      const dbPath = join(resolveHome(), '.dsh-meow', 'memory.db')
      return createMemoryTime({
        dbPath,
        DatabaseSync: nodeSqlite ? nodeSqlite.DatabaseSync : null,
        log: (line) => {
          try { ctx.logger?.info?.(`[${PLUGIN_NAME}][memtime] ${line}`) } catch {}
        },
      })
    } catch (e) {
      log(`记忆时间线没起来：${String(e?.message || e)}`)
      return null
    }
  })()

  const buildChannelsPart = () => {
    const lines = []
    try {
      const st = duty.getState()
      const cfg = st.config || {}
      if (!cfg.enabled) {
        lines.push('B站值班：关着（面板「对外 → B站」可以打开）')
      } else {
        const quota = `今天挑了 ${st.todayPicked}/${cfg.perDay} 条`
        const pend = st.pendingCount ? `，${st.pendingCount} 条评论草稿等你点确认` : ''
        lines.push(`B站值班：开着，${quota}${pend}`)
        const last = (st.reports || [])[0]
        if (last) {
          const worth = (last.items || []).filter((x) => x.verdict === '值得看' || x.verdict === '可以看')
          if (worth.length) {
            lines.push(
              `  最近一轮：${worth.map((x) => `${x.verdict}《${String(x.title || x.bvid).slice(0, 24)}》`).join('；')}`,
            )
          } else if (last.note) {
            lines.push(`  最近一轮：${String(last.note).slice(0, 60)}`)
          }
          if (last.dm) lines.push(`  私信：${last.dm.sent ? '已发给你' : `没发（${last.dm.why || '未知'}）`}`)
        }
        const topDraft = (st.pending || [])[0]
        if (topDraft) lines.push(`  最新一条草稿：《${String(topDraft.title || topDraft.bvid).slice(0, 24)}》`)
      }
    } catch (e) {
      lines.push(`B站值班：读不到状态（${String(e?.message || e).slice(0, 40)}）`)
    }
    try {
      const q = qqChannel.status()
      if (!q.running) lines.push('QQ：没连（面板「对外 → QQ」可以打开）')
      else if (q.phase === 'online') lines.push(`QQ：已连上 ${q.nickname || q.uin || ''}`.trim())
      else lines.push(`QQ：${q.phase}${q.error ? `（${String(q.error).slice(0, 40)}）` : ''}`)
    } catch {}
    return lines
  }

  /**
   * 这台机器上装了哪个记忆插件、它给了哪些记忆工具。
   *
   * 为什么必须查：下面那 5 条记忆纪律写着「当场用 memory_remember 记下来」。
   * 没装记忆插件的机器上，模型会去调一个不存在的工具 —— 要么报未知工具，
   * 要么更糟：嘴上应一句「记住了」，实际什么都没发生，用户以为有记忆。
   * （2026-11-28 用户问「别人下载了要是没装记忆插件怎么办」时发现这个坑。）
   *
   * 为什么不能只认 memory_remember：生态里有几十个 DSH 记忆插件，取名完全不统一。
   * 实测（2026-11-28 扒了 npm 上 10 个）：
   *   dsh-prime-memory      → memory_add / memory_write / memory_search / memory_update
   *   dsh-longterm-memory   → memory_save / memory_get / memory_search / memory_forget
   *   @zzerx/dsh-plugin-memory → memory_save / memory_search / memory_list / memory_update
   *   dsh-memory-memkit     → memory_write / memory_recall / memory_forget
   *   dsh-soul-md           → memory_append / memory_read / memory_rewrite
   *   @tr1v3r/dsh-ltm       → memory_write / memory_search / memory_update
   *   dsh-fish-memory       → **remember**（连 memory_ 前缀都没有）
   * 所以这里按「能力」探测：写 / 查 / 改 各给一串候选名，谁在就用谁。
   * 用户 2026-11-28 的原话：「就是咱的插件检测到有其他记忆插件，也可以使用记忆」。
   *
   * 为什么查**全局视图**：`view(undefined)` 不带任何会话 scope，回答的是
   * 「这个 DSH 装了什么」这个实例级问题。近况缓存（digestCache）本来就是
   * 全实例共用的，判据必须也是实例级的 —— 否则不同会话会读到别的会话
   * 按自己情况算出来的缓存。
   *
   * 60 秒缓存：装/卸插件不用重启，一分钟内自然跟上。
   */
  // 写：新增一条记忆。remember 是 dsh-fish-memory 的取名（没有 memory_ 前缀）。
  const MEMORY_WRITE_TOOLS = ['memory_remember', 'memory_save', 'memory_write', 'memory_add', 'memory_append', 'remember']
  // 查：检索已有记忆。recall 是 dsh-memory-memkit 的取名。
  const MEMORY_SEARCH_TOOLS = ['memory_search', 'memory_recall', 'memory_query', 'memory_list', 'recall']
  // 改：就地更新一条。有的插件只给 memory_append / memory_rewrite 这种"追加式覆盖"。
  const MEMORY_UPDATE_TOOLS = ['memory_update', 'memory_edit', 'memory_rewrite', 'memory_update_section', 'memory_merge']
  const MEMORY_TOOL_TTL_MS = 60 * 1000
  const memoryToolCache = { at: 0, caps: null }
  const memoryTools = () => {
    if (memoryToolCache.caps && Date.now() - memoryToolCache.at < MEMORY_TOOL_TTL_MS) return memoryToolCache.caps
    const known = []
    try {
      const svc = lookup(ctx, 'tools')
      const view = svc && typeof svc.view === 'function' ? svc.view(undefined) : null
      const set = view && view.knownNames
      if (set && typeof set.forEach === 'function') set.forEach((n) => known.push(String(n)))
    } catch {}
    const has = (n) => known.includes(n)
    const pick = (list) => list.find(has) || ''
    memoryToolCache.caps = {
      names: known.filter((n) => /^memory_/.test(n) || n === 'memory' || n === 'remember' || n === 'recall').sort(),
      write: pick(MEMORY_WRITE_TOOLS),
      search: pick(MEMORY_SEARCH_TOOLS),
      update: pick(MEMORY_UPDATE_TOOLS),
    }
    memoryToolCache.at = Date.now()
    return memoryToolCache.caps
  }
  const memoryToolNames = () => memoryTools().names
  const hasMemoryTools = () => memoryTools().names.length > 0

  /**
   * 记忆纪律：告诉她在什么时候该自己动手记（用户 2026-11-20 点单的第一件）。
   *
   * 为什么不是写在人格里：人格是用户可编辑的（面板上能改、能恢复默认），
   * 把「记忆纪律」写进去，用户一换人格就丢了。而且这段是行为约束，不是语气。
   *
   * 为什么塞进近况上下文而不是单独注册一个 section：
   * `systemPrompt.section()` 在会话 scope 上同名只能有一个，再注册一份就又是一套
   * 僵尸 section 的老坑（2026-11-16 踩了整整一晚）。而近况上下文本来就是
   * wilbot 专属、每步都在、且已经有完整的注册与门控 —— 放这儿最省事也最稳。
   *
   * 代价：每一轮多约 200 字上下文。用户明确要求「她得记得我」，这钱值得花。
   */
  const memoryRulesOn = () => cfg.memoryHabits !== false
  const buildMemoryPart = () => {
    if (!memoryRulesOn()) return []
    // 没装记忆插件：一句「用 memory_remember 记下来」都别给 —— 那是做不到的指令。
    // 但也不能什么都不说：得让她知道「我现在没有记忆」，别顺嘴答应「我记住了」。
    if (!hasMemoryTools()) {
      return [
        '■ 记忆：这台机器没装记忆插件（找不到任何记忆类工具）。',
        '- 你**没有**跨会话记忆：不要答应「我记住了」「下次还找得到」，也不要假装记得以前聊过什么。',
        '- 对方要是问起或希望你记住，就直说：装一个记忆插件（比如 meow-memory）之后我才能真的记。',
      ]
    }
    // 装了，但叫什么名字因插件而异 —— 把探测到的真实工具名写进指令。
    // 为什么值得这么麻烦：写死 memory_remember 的话，装了 dsh-fish-memory（工具叫 remember）
    // 或 dsh-prime-memory（工具叫 memory_write）的人，会看到一句「用 memory_remember 记下来」，
    // 调过去就是 unknown tool。这种错模型不会自己纠正，它会换着名字瞎试或干脆放弃。
    const caps = memoryTools()
    const w = caps.write || ''
    const s = caps.search || ''
    const u = caps.update || ''
    const lines = ['■ 记忆纪律（自己动手，别等人提醒）：']
    if (w) lines.push(`- 对方说了偏好、习惯、决定、答应过的事、重要的设备/环境事实 → 当场用 ${w} 记下来，别只在嘴上应一句。`)
    if (u && s) lines.push(`- 发现记忆里那条已经过时或和刚说的话冲突 → 先 ${s} 找到它，再用 ${u} 改掉旧的，不要让两条并存。`)
    else if (u) lines.push(`- 发现记忆里那条已经过时或和刚说的话冲突 → 用 ${u} 改掉旧的，不要让两条并存。`)
    lines.push('- 不记流水账：不记「今天聊了天」这类一次性内容；一条只讲一件事，一句话写完。')
    if (s && w) lines.push(`- 记之前先 ${s} 查重，重复的就更新那条，不要再 ${w} 一遍。`)
    lines.push('- 每轮最多记 1~2 条。记完不要在回复里汇报「我已经记下来了」。')
    return lines
  }

  /**
   * 拼整段近况。目标 400 字以内（比 agent.inject 那版短，因为它是每步都带的）。
   */
  const buildDigest = async () => {
    const state = readSession()
    const cwd = await resolveCwd(state)
    const lines = ['【wilbot 近况】']
    // —— 昨天/前天（每日蒸馏）——
    // 放在最前面：用户 2026-11-20 提的核心痛点是「时间上的连续性」——
    // 现在的近况只说「此刻」，跨天回来问「昨天弄到哪了」答不上来。
    try {
      const recentDays = daily.recent(2)
      if (recentDays.length) {
        lines.push('■ 之前两天（自动整理，供你接话用）：')
        for (const d of recentDays) {
          const tag = d.model ? '' : '（模型没摘要，以下是原始记录）'
          // 2026-12-04 起摘要是四栏格式（推进/定了/卡住/你说过的），必须保留换行；
          // 老条目是 3~5 句的整段，没有换行，压成一行也不会有损失。
          const body = String(d.text || '')
            .split('\n')
            .map((s) => s.trim())
            .filter(Boolean)
            .join('\n  ')
            .slice(0, 480)
          lines.push(`- ${d.date}：${body}${tag}`)
        }
      }
    } catch {}
    // —— 最近改过口的事（用户 2026-12-04 计划第 5 步）——
    // 为什么要这一段：检索到 11 月的旧说法和 12 月的新说法时，没有时间语义就只能二选一，
    // 选错了就是拿旧主意当现在的想法。这里只列「最近 45 天里最后一次改口」的少数几条，
    // 提醒我「这件事他改过主意」，别拿旧的当新的说。
    try {
      if (memoryTime) {
        const v = memoryTime.load()
        const since = Date.now() - 45 * 86400000
        // 只认「A 明确取代了 B」的边（realChains），不是「同一槽位有几版」。
        // 后者会把几百条互不相干的事实排成一条假时间线 —— 2026-12-04 实测过，
        // 按槽位排会给出 55 条「改口」，全是假的。
        const changed = (v.realChains || []).filter((c) => c.root.validFrom >= since)
        if (changed.length) {
          lines.push('■ 最近改过口的事（别拿旧说法当现在的想法）：')
          const day = (t) => new Date(t).toISOString().slice(5, 10)
          const flat = (s) => String(s).replace(/\\s+/g, ' ').slice(0, 44)
          for (const c of changed.slice(0, 3)) {
            const root = c.root
            const prev = c.items.length > 1 ? c.items[0] : null
            if (!prev) continue
            const slot = [root.project, root.subcategory].filter(Boolean).join('·') || root.table
            lines.push(`- ${slot}：${day(prev.validFrom)} 是「${flat(prev.content)}…」 → ${day(root.validFrom)} 改成了「${flat(root.content)}…」`)
          }
        }
      }
    } catch {}
    // —— 工作台 ——
    try {
      const recent = await collectRecent(10)
      const items = (recent.items || []).filter((r) => !r.blank).slice(0, 5)
      if (items.length) {
        // 先拿 stamp（顺带得到日志大小），太大的会话不读 —— 读它一次就阻塞 0.7 秒。
        const stamps = await Promise.all(items.map((r) => stampOf(r.sessionId, r.updatedAt).catch(() => '')))
        const tails = await Promise.all(
          items.map((r, i) => {
            if (sizeOfStamp(stamps[i]) > BIG_SESSION_BYTES) return ''
            return withTimeout(lastLineOf(r.sessionId, stamps[i]), 1200, '')
          }),
        )
        lines.push('■ 工作台最近会话（新→旧）：')
        items.forEach((r, i) => {
          const tag = r.running ? '（运行中）' : ''
          lines.push(`- ${r.title || '（未命名）'}${tag}${tails[i] ? `｜最后在说：${tails[i]}` : ''}`)
        })
      } else {
        lines.push(`■ 工作台：${recent.why || '暂时读不到会话列表'}`)
      }
      if (cwd) lines.push(`  工作台目录：${cwd}`)
    } catch (e) {
      lines.push(`■ 工作台：读不到（${String(e?.message || e).slice(0, 40)}）`)
    }
    // —— 对外分区 ——
    lines.push('■ 对外分区：')
    for (const l of buildChannelsPart()) lines.push(`  ${l}`)
    // —— 延伸端（用户 2026-12-02：wilbot 是更高一层，原工作区是它伸出去的一端）——
    // 承上的那一半：聊天时我得知道手下有哪几端、各自干什么、最近在那儿干过什么，
    // 否则用户说「去问题修理那边弄一下」，我连那是哪都不知道。
    try {
      const regions = readRegionsRaw()
      if (regions.length) {
        lines.push('■ 延伸端（需要动手的活可以派到这些目录里）：')
        const enriched = []
        for (const r of regions.slice(0, 6)) enriched.push(await enrichRegion(r))
        for (const r of enriched) {
          const name = r.label || r.path.split(/[\\/]/).filter(Boolean).slice(-1)[0] || r.path
          const bits = [`- ${name}｜${r.path}`]
          if (r.note) bits.push(`用途：${r.note}`)
          if (r.recent && r.recent.length) bits.push(`最近在弄：${r.recent.map((x) => x.title || '未命名').join('、')}`)
          if (!r.groupingOk) bits.push('（目录还没注册成 DSH 工作区，派过去的会话不会自动归组）')
          lines.push(bits.join('  '))
        }
        if (regions.length > 6) lines.push(`- 还有 ${regions.length - 6} 条，细节看 /regions`)
        lines.push('  要派活就用 dispatch，并把目标目录写进 task 里，别自己另建目录。')
      }
    } catch {}
    // —— 派活 ——
    // 上次关机时没干完的活要在这里说出来，否则用户问「我让你弄的那个弄了吗」
    // 她会一脸茫然（其实任务表里躺着好几条 interrupted）。见 startDispatch 上方的注释。
    try {
      const broken = [...dispatchJobs.values()].filter((j) => j.status === 'interrupted')
      if (broken.length) {
        lines.push(`■ 派出去的活：有 ${broken.length} 件上次被关机打断了（没做完）：`)
        for (const j of broken.slice(0, 3)) {
          lines.push(`- ${String(j.title || j.task).slice(0, 40)}（${new Date(j.startedAt).toLocaleDateString('zh-CN')} 派的）`)
        }
        if (broken.length > 3) lines.push(`- 还有 ${broken.length - 3} 件，细节看 dispatch 状态`)
      }
    } catch {}
    lines.push(
      '（这是只读观察，每步自动刷新、不会留在聊天记录里。要细节就调 workbench_recall / duty_status，别凭印象编。）',
    )
    // —— 记忆纪律 ——
    const memPart = buildMemoryPart()
    if (memPart.length) {
      lines.push('')
      for (const l of memPart) lines.push(l)
    }
    const text = lines.join('\n')
    // 加纪律那五条之后上限抬到 1200，否则末尾的纪律段会被切掉 ——
    // 切掉就等于白写（还占着 token）。
    return text.length > 1200 ? text.slice(0, 1200) + '\n…（已截断）' : text
  }

  /**
   * 保证缓存新鲜：同一次算只跑一遍；算不动就退回旧缓存（绝不阻塞回合）。
   * maxAgeMs 之内不再重算 —— 每步都全量跑一遍没必要，工作台一秒内不会变。
   */
  const DIGEST_TTL_MS = 20 * 1000
  const ensureDigest = async ({ maxAgeMs = DIGEST_TTL_MS, timeoutMs = 2500 } = {}) => {
    if (digestCache.text && Date.now() - digestCache.at < maxAgeMs) return digestCache.text
    if (!digestInflight) {
      const started = Date.now()
      digestInflight = (async () => {
        try {
          const text = await buildDigest()
          digestCache.text = text
          digestCache.at = Date.now()
          digestCache.costMs = Date.now() - started
          return text
        } catch (e) {
          ctx.logger?.warn?.(`[${PLUGIN_NAME}] 近况生成失败：${String(e?.message || e)}`)
          return digestCache.text
        } finally {
          digestInflight = null
        }
      })()
    }
    const raced = await withTimeout(digestInflight, timeoutMs, digestCache.text)
    return raced || digestCache.text
  }

  /**
   * 注册运行上下文。text 必须**同步**返回（源码无 await），只读缓存。
   * 缓存由 assemble 瀑布里先 await 一次来刷新。
   */
  const disposeContext = (() => {
    try {
      const sp = lookup(ctx, 'systemPrompt')
      if (!sp || typeof sp.context !== 'function') {
        ctx.logger?.warn?.(`[${PLUGIN_NAME}] 没有 systemPrompt 服务，近况注入未启用`)
        return () => {}
      }
      // 官方 CONTEXT_ORDERS 里没有 150 这一档，自己写死：见下面注册处的注释。
      return ctx.effect(
        () =>
          sp.context({
            name: 'wilbot:channels',
            // 150：紧跟官方工作目录(100)/沙箱策略(110)/审批(115)/子代理(120)/团队(125)之后，
            // 排在 HARNESS_SOURCE(200) 之前 —— 近况属于「当前环境」，不属于「工具说明」。
            order: 150,
            // 非必需：没有我们的会话时它返回空串，宿主不会因此报错。
            required: false,
            // 不做变量插值：里面全是用户/视频标题，插值会把 ${...} 吃掉或报错。
            interpolate: false,
            text: (context) => {
              try {
                const sid = context?.agent?.session?.id
                if (!sid) return ''
                if (!isOurSession(sid)) return ''
                return String(digestCache.text || '')
              } catch {
                // 这里抛异常会拖垮整个 prompt 组装 —— 一律吞掉，返回空。
                return ''
              }
            },
          }),
        `${PLUGIN_NAME}: 近况运行上下文`,
      )
    } catch (e) {
      ctx.logger?.warn?.(`[${PLUGIN_NAME}] 注册近况上下文失败：${String(e?.message || e)}`)
      return () => {}
    }
  })()

  /**
   * 装配前先把近况刷一遍（唯一的异步时机）。
   *
   * prepend:true 让它在最外层先跑；不调 next() 之前就 await，保证轮到
   * systemPrompt.assemble 读 context 时缓存已经是新的。
   * 3 秒上限：宁可这一轮用旧快照，也不能让用户发一句话等十秒。
   */
  // 自查计数：装配钩子到底有没有被调用过。
  // 没有这个计数，「注入没生效」到底是钩子没跑、还是钩子跑了但 text() 返回空，
  // 从外面完全看不出来（2026-11-14 排这个坑时吃过一次）。
  // assembles = 钩子总共被调用几次（不管是不是我们的会话）；
  // assembleHits = 其中命中我们会话、真去算近况的次数。
  // 两个数分开才知道「钩子没挂上」和「门控拦住了」是两回事。
  const digestStats = { assembles: 0, assembleHits: 0, lastAt: 0, lastSid: '', bgRefresh: 0, skipped: 0 }
  const disposeAssemble = (() => {
    try {
      const off = ctx.on(
        'system-prompt/assemble',
        async (_assembly, context, next) => {
          try {
            digestStats.assembles += 1
            const sid = String(context?.agent?.session?.id || '')
            if (sid && isOurSession(sid)) {
              digestStats.assembleHits += 1
              digestStats.lastAt = Date.now()
              digestStats.lastSid = sid
              // ⚠ 这里**不再 await**。
              //
              // 用户 2026-11-16 说「对话回应速度，我希望能够快一些」。原来这里是
              // `await ensureDigest({timeoutMs:3000})`：每 20 秒一次的缓存过期，
              // 就让那一步的 system prompt 装配卡住，最长 3 秒（实测冷建 3.4 秒、
              // 超时后还要回落旧值）。用户看到的就是「打一句话，等半天才开始回」。
              //
              // 近况是「背景观察」，晚 20 秒完全无所谓；而首字延迟是体感最贵的。
              // 所以改成：装配时永远用手上已有的缓存，过期就在后台异步重算，
              // 下一轮自然用上新的。
              if (Date.now() - digestCache.at > DIGEST_TTL_MS) {
                digestStats.bgRefresh += 1
                void ensureDigest({ maxAgeMs: 0, timeoutMs: 6000 }).catch(() => {})
              } else {
                digestStats.skipped += 1
              }
              // 跨天补蒸：`maybeDistill` 自己是「同一天直接 return」的便宜路径，
              // 所以每轮调一次没问题；真正干活只发生在跨天后的第一次。
              // 失败/并发都在 daily 内部吞掉，这里不再兜。
              void maybeDistillDaily().then((r) => {
                if (r && !r.skipped) void ensureDigest({ maxAgeMs: 0, timeoutMs: 6000 }).catch(() => {})
              })
            }
          } catch {}
          return next()
        },
        { global: true, prepend: true },
      )
      return () => {
        try {
          off?.()
        } catch {}
      }
    } catch (e) {
      ctx.logger?.warn?.(`[${PLUGIN_NAME}] 装配钩子注册失败：${String(e?.message || e)}`)
      return () => {}
    }
  })()

  // 载入时先算一次：否则第一轮里 text() 读到的还是空串，
  // 用户会觉得「第一句话没带上近况」。
  //
  // 但**不能立刻算**（2026-11-18 改）：buildDigest 要 collectRecent(10) +
  // 最多 5 次 lastLineOf，每次都走 sq.readSession() 的**同步** zstd 解压，
  // 里面还有 29.5MB 的大日志。插件载入时正是前端启动 effect 在等
  // /session + remote.list 的时候，两段同步解压一起堵事件循环，用户看到
  // 的就是「打开面板，输入框打不进字、消息半天发不出去」。
  // 推迟 3 秒：先把插件 activate 和前端首屏让出来，再在空闲里算。
  // text() 那侧本来就是「读到空串就先不带近况」，晚 3 秒没有任何副作用。
  // 首次装完的自举：建 homeDir + 接记忆库。
  //
  // 放在所有计时器之前、且**同步执行**：它只做 existsSync/mkdirSync/symlinkSync
  // 三个系统调用，没有 IO 大块，不需要让路；而晚了的话第一次 create({cwd})
  // 可能落在一个还不存在的目录上。失败只记账，不抛。
  const bootstrapReport = bootstrapHome()
  if (bootstrapReport.created || bootstrapReport.linked) {
    try {
      ctx.logger?.info?.(`[${PLUGIN_NAME}] 首次装好：工作目录 ${bootstrapReport.home}` + (bootstrapReport.linked ? `，记忆已联到 ${bootstrapReport.linkTarget}` : ''))
    } catch {}
  }

  const warmDigestTimer = setTimeout(() => {
    void ensureDigest({ maxAgeMs: 0, timeoutMs: 5000 }).catch(() => {})
  }, 3000)
  warmDigestTimer?.unref?.()

  // 每日蒸馏：再晚一点（5 秒）跑，而且只在跨天第一次活动时真干活。
  // 它会读昨天整条时间线 + 开一个临时会话问模型，比算近况重得多，
  // 所以绝不和上面那个挤在同一个时间窗里。
  const warmDailyTimer = setTimeout(() => {
    void maybeDistillDaily().then((r) => {
      if (r && !r.skipped) void ensureDigest({ maxAgeMs: 0, timeoutMs: 6000 }).catch(() => {})
    })
  }, 5000)
  warmDailyTimer?.unref?.()

  /* ---------------- 人格：只挂到 wilbot 自己的会话上 ---------------- */

  /**
   * 给一个 agent 挂人格 section。
   *
   * 为什么必须用 `agent.ctx` 而不是插件自己的 `ctx`：
   * `ctx.get('systemPrompt')` 返回的是个 traceable 代理，它会把方法调用里的
   * thisArg 换成**调用方的 ctx**（cordis-index.js 的 createShadowMethod），
   * 而 systemPrompt.section() 最终是 `layers.effect(this.ctx, ...)`，
   * scope 取自那个 ctx 上的 `symbols("dsh.scope")` 标记。
   * 所以：
   *   - 用插件自己的 ctx 调 → 注册进全局层，**所有会话**都会被人格覆盖；
   *   - 用 agent 的 ctx 调 → 只进这个 agent 的 scope，同一 scope 内同名 section
   *     覆盖全局那条 `deployment:persona-prefix`（也就是 standard 预设里那句
   *     "You are a coding agent powered by the xxx model."）。
   * 官方自己是这么干的（dsh-subagent 的 applyChildOverrides 用 childCtx 注册）。
   */
  /**
   * 人格 section 的 disposer 存在**跨热重载共享的 WeakMap** 里，不用模块级 Map。
   *
   * 2026-11-16 连踩两个坑，最后才定成这个形态：
   *
   * 坑一：`const personaAgents = new Map()` 写在 apply() 里。热重载（disable→enable）
   *   不会重新导入模块，但 section 是以 **agent.ctx** 为归属注册的 —— 插件禁用了，
   *   section 还留在会话的 scope 里。新一次 apply() 拿到的是全新的空 Map，找不到旧注册，
   *   于是用同名再插一次 → 撞 `duplicateError` → 被 catch 吞掉 → `attached` 永远是 0。
   *   （表面症状：界面上改人格完全没反应，而且旧那条的 text 闭包还指向上一代实例。）
   *
   * 坑二：换成 `globalThis[Symbol.for(...)] = new Map()` 也不行 —— 因为当时 disposer
   *   本身是坏的（被 `actx.effect(() => sp.section(...))` 包了一层，什么也没撤销），
   *   禁用时 section 留在 scope 里、Map 却被清空了，重载后照样 duplicateError。
   *
   * 形态选择：**globalThis 上的 WeakMap，键是 agent 对象**。
   *   - 放 globalThis：跨热重载共享（这才是「找得到旧注册」的前提）。
   *   - 用 WeakMap 而不是往 agent 上挂 Symbol 属性：agent 万一被冻结/不可扩展，
   *     赋值会抛 TypeError（ES 模块是严格模式），disposer 就丢了 → 泄漏。
   *     WeakMap 只要求对象能做键，不要求可扩展；agent 被回收时条目自动消失。
   * 前提是 disposer 必须是真的能撤销的那个 —— 见 registerPersona 里的说明。
   */
  const PERSONA_MAP_KEY = Symbol.for('wilbot.personaDisposers')
  const personaDisposers =
    globalThis[PERSONA_MAP_KEY] instanceof WeakMap
      ? globalThis[PERSONA_MAP_KEY]
      : (globalThis[PERSONA_MAP_KEY] = new WeakMap())

  /** 挂载计数与最后一条错误，只给 `/status.persona.diag` 看。 */
  const personaDiagCount = { tries: 0, ok: 0, adopted: 0, lastError: '' }

  /*
   * 兼容：2026-11-16 早些时候那一版是把 disposer 直接挂在 agent 的 Symbol 属性上的。
   * 改数据结构那一刻，上一代插件注册的 section 还留在会话 scope 里，而它的 disposer
   * 只存在于 `agent[Symbol.for('wilbot.personaDispose')]`。新版本如果只认 WeakMap，
   * 就捡不到那条旧注册 → 没法卸 → 再插撞 duplicateError → `attached` 永远是 0，
   * 但界面上改人格却「看起来生效了」（旧 section 的 text 闭包读的是同一个 persona.json）。
   *
   * 这种半残状态最难查，所以这里把老键也读出来，顺手清掉。
   * 等确认所有机器都过了这一代，这段可以删。
   */
  const LEGACY_AGENT_KEY = Symbol.for('wilbot.personaDispose')

  const personaDisposeOf = (agent) => {
    if (!agent) return null
    const fromMap = personaDisposers.get(agent)
    if (typeof fromMap === 'function') return fromMap
    try {
      const legacy = agent[LEGACY_AGENT_KEY]
      if (typeof legacy === 'function') return legacy
    } catch {}
    return null
  }

  const unregisterPersona = (agent) => {
    if (!agent) return false
    const dispose = personaDisposeOf(agent)
    personaDisposers.delete(agent)
    try {
      delete agent[LEGACY_AGENT_KEY]
    } catch {}
    if (typeof dispose === 'function') {
      try {
        dispose()
      } catch {}
    }
    return !!dispose
  }

  /**
   * 接管一条「僵尸」人格 section（同 scope 已存在、但它的 disposer 在多代迭代中丢了）。
   *
   * 为什么需要：`sp.section()` 在同一 scope 同名第二次插入必抛 duplicateError
   * （`NamedEntries.insert` → `duplicateError`）。僵尸那条永远占据着这个名字，
   * 于是本代无论怎么调都插不进去 —— `attached` 恒为 0、界面开关毫无反应，
   * 但装配时那条老的 text 闭包仍在跑，所以「改文字看起来又是生效的」。
   *
   * 救法：不新增对象，直接把**已存在的那个 section 对象**的字段改写成本代的。
   * `assemble()` 每次都现读 `section.text` / `section.order` / `section.interpolate`
   * （见 sysprompt.js 的 `sectionDefinitions.map(...)`），改对象字段立刻生效。
   *
   * 返回的 disposer 做不到真正把名字从 NamedEntries 里删掉（拿不到那个 undo），
   * 只能把 text 换成恒空串 —— 语义等价于「关掉人格」，且不会再挡下一次注册。
   *
   * @returns 接管成功时返回 disposer，失败返回 null（调用方会把原始异常再抛一次）。
   */
  const adoptZombiePersona = (agent, spec) => {
    try {
      const actx = agent?.ctx
      const sp = actx && typeof actx.get === 'function' ? actx.get('systemPrompt') : undefined
      const layers = sp && sp.layers
      if (!layers || typeof layers.peek !== 'function') return null
      const layer = layers.peek(agent)
      const table = layer && layer.sections
      if (!table || typeof table.get !== 'function') return null
      const existing = table.get(spec.name)
      if (!existing || typeof existing !== 'object') return null
      // 就地改写：同一个对象引用，装配时读到的是本代的闭包。
      existing.order = spec.order
      existing.text = spec.text
      existing.interpolate = spec.interpolate
      if ('required' in existing) existing.required = false
      personaDiagCount.adopted += 1
      /*
       * 真正的摘除：`NamedEntries.insert` 的 undo 拿不到，但底层就是 `this.data` 这个 Map
       * （dsh-scope.js:17 `data = new Map()`），直接删名字等价于 undo 的第一步
       * （`:32-37` `data.delete(name)`）。
       *
       * 为什么必须真删、不能只把 text 换成空串：空串的 section 仍然**遮住全局那条**
       * `deployment:persona-prefix`（standard 预设的 "You are a coding agent powered by …"），
       * 结果是「关掉人格」变成「人格变成一片空白」，和面板上写的「关掉就退回官方默认人格」
       * 不一致。删掉名字之后全局那条才浮出来。
       */
      return () => {
        try {
          if (table.data && typeof table.data.delete === 'function') table.data.delete(spec.name)
        } catch {}
      }
    } catch {
      return null
    }
  }

  const registerPersona = (agent) => {
    try {
      const sid = String(agent?.session?.id || agent?.id || '')
      if (!sid || !isOurSession(sid)) return false
      personaDiagCount.tries += 1
      /*
       * 先卸掉上一代插件（或同一次运行里上一次调用）留下的注册，再插新的。
       *
       * 为什么要换掉而不是复用：section 的 text 是个闭包，闭包里握着那一代插件实例的
       * readPersona()。重载后旧闭包还在跑，用户点「保存」看到「已保存」而实际没变。
       * 卸了重插一次的成本只是重新插一条 section。
       */
      unregisterPersona(agent)
      const actx = agent?.ctx
      const sp = actx && typeof actx.get === 'function' ? actx.get('systemPrompt') : undefined
      if (!sp || typeof sp.section !== 'function') return false
      const order =
        typeof sp.getSectionOrder === 'function' ? sp.getSectionOrder('DEPLOYMENT_PERSONA_PREFIX') : 0
      /*
       * 直接存 section() 返回的 disposer，**不要**再包一层 `actx.effect(() => sp.section(...))`。
       *
       * 2026-11-16 踩过：包了之后关掉人格不起作用，而且再打开会撞
       * duplicateError（旧 section 还在）。原因是 cordis 的 effect 只收
       * **generator 里 yield 出来的**清理函数（cordis-index.js:463 `effect(execute)` →
       * `runner.collect(dispose)` 只接 yield 出来的那个）；`() => sp.section({...})`
       * 这种普通函数把 section 自己的 disposer 当返回值丢掉了，effect 变成
       * 「注册了一个没有清理动作的 effect」，dispose 时什么也没撤销。
       *
       * section() 内部本来就是 `layers.effect(this.ctx, ...)`，this.ctx 已被代理
       * 换成调用方的 ctx（也就是 agent.ctx），所以拿到的 disposer 归属这个 agent，
       * agent 销毁时会自动收走 —— 直接存它就行。
       */
      const sectionSpec = {
        name: 'deployment:persona-prefix',
        order: Number.isFinite(order) ? order : 0,
        // text 给函数：改人格之后**不用重建会话**，下一次装配自动读到新值。
        text: () => personaText(),
        // 人格里可能出现 {{model}} 这种字面量，插值会吃掉或报错。
        interpolate: false,
      }
      let dispose = null
      try {
        dispose = sp.section(sectionSpec)
      } catch (err) {
        /*
         * 撞 duplicateError → 会话 scope 里躺着一条僵尸 section（我们过去某一代注册、
         * disposer 已丢）。2026-11-16 实测过的泄漏路径有三种：
         *   ① 被 `actx.effect(() => sp.section(...))` 包了一层，disposer 被当返回值丢掉
         *   ② 模块级 Map 在热重载时清空，旧注册的 disposer 再也找不到
         *   ③ 换成 WeakMap 之后，旧版本留在 agent 上的 Symbol 标记也捡不全
         * 结果就是：那条 section 永远在，`sp.section()` 永远抛，`attached` 永远是 0，
         * 而它的 text 闭包读的还是**上一代插件实例**的 readPersona()。
         *
         * 救法：不新增，改为**就地接管** —— 把那条僵尸对象的 text/order/interpolate
         * 直接改写成本代的闭包（对象是同一个引用，装配时读得到），再自己造一个能真正
         * 删掉它的 disposer（拿到底层 NamedEntries 的 undo 不可能，所以退而求其次：
         * 把 text 改成恒返回空串，语义上等于「关掉人格」）。
         * 接管之后本代就拥有它了，后续所有开关/改文字都走这条。
         */
        const adopted = adoptZombiePersona(agent, sectionSpec)
        if (!adopted) throw err
        dispose = adopted
      }
      if (typeof dispose === 'function') personaDisposers.set(agent, dispose)
      personaDiagCount.ok += 1
      personaDiagCount.lastError = ''
      return true
    } catch (e) {
      // 这里绝不能抛：agent/created 是 serial 的，监听器抛错会让整个 agent 建不起来。
      personaDiagCount.lastError = String(e?.message || e)
      try {
        ctx.logger?.warn?.(`[${PLUGIN_NAME}] 挂人格失败：${String(e?.message || e)}`)
      } catch {}
      return false
    }
  }

  const applyPersonaToLive = () => {
    const agents = lookup(ctx, 'agents')
    if (!agents || typeof agents.list !== 'function') return
    let list = []
    try {
      list = agents.list() || []
    } catch {
      return
    }
    for (const agent of list) registerPersona(agent)
  }

  /**
   * 现在哪些会话挂上了人格 —— 直接从 live agent 身上读标记，不维护第二份表。
   *
   * 为什么不做个 `attachedSessions` 数组缓存：「哪几个 agent 活着」这件事只有
   * AgentRegistry 最清楚，插件自己记一份必然和它对不上（agent 被销毁时我们
   * 不一定收到通知的顺序，热重载后更是空白）。现算一遍成本极低（live agent 通常个位数）。
   */
  const attachedSessions = () => {
    const agents = lookup(ctx, 'agents')
    let list = []
    try {
      list = agents && typeof agents.list === 'function' ? agents.list() || [] : []
    } catch {
      return []
    }
    const out = []
    for (const agent of list) {
      if (!personaDisposeOf(agent)) continue
      const sid = String(agent?.session?.id || agent?.id || '')
      if (sid) out.push(sid)
    }
    return out
  }

  /** 把所有 live agent 身上的人格注册摘掉（关掉人格 / 卸载插件时用）。 */
  const detachPersonaFromLive = () => {
    const agents = lookup(ctx, 'agents')
    let list = []
    try {
      list = agents && typeof agents.list === 'function' ? agents.list() || [] : []
    } catch {
      return 0
    }
    let n = 0
    for (const agent of list) if (unregisterPersona(agent)) n += 1
    return n
  }

  /**
   * 人格挂载的现场诊断（`/status.persona.diag`）—— 专治「attached 一直是 0」。
   *
   * 这个字段只读、无副作用，能把三种完全不同的失败原因分开：
   *   1. hasAgents=false      → `ctx.get('agents')` 拿不到服务（不是我们写错了）
   *   2. tried=0              → agents.list() 空，当前没有活着的 agent
   *   3. tried>0 但 ok=0      → 插不进去，lastError 里会有 duplicateError 之类的原文
   *
   * 2026-11-16 排查这件事花了几十分钟，就是因为没有这个字段：
   * `/context/dump` 显示人格生效、`attached` 却是 0，两种解释都能自洽。
   */
  const personaDiag = () => {
    const agents = lookup(ctx, 'agents')
    const hasAgents = !!agents && typeof agents.list === 'function'
    let list = []
    if (hasAgents) {
      try {
        list = agents.list() || []
      } catch {}
    }
    const rows = []
    for (const agent of list) {
      const sid = String(agent?.session?.id || agent?.id || '')
      const actx = agent?.ctx
      let hasSp = false
      try {
        const sp = actx && typeof actx.get === 'function' ? actx.get('systemPrompt') : undefined
        hasSp = !!sp && typeof sp.section === 'function'
      } catch {}
      /*
       * zombie: 会话 scope 里是否已经躺着一条同名 section（我们过去某代注册泄漏下来的）。
       * 这是 duplicateError 的直接原因；能看见它，才知道「再插一次」永远不会成功。
       */
      let zombie = false
      let peekHit = false
      try {
        const sp = actx && typeof actx.get === 'function' ? actx.get('systemPrompt') : undefined
        const layers = sp && sp.layers
        if (layers) {
          const layer = typeof layers.peek === 'function' ? layers.peek(agent) : undefined
          peekHit = !!layer
          const table = layer && layer.sections
          const has = table && typeof table.has === 'function' ? table.has('deployment:persona-prefix') : false
          const globalHas = !!(
            layers.global &&
            layers.global.sections &&
            typeof layers.global.sections.has === 'function' &&
            layers.global.sections.has('deployment:persona-prefix')
          )
          // 全局层本来就有同名那条（SystemPrompt 构造函数注册的），所以只有
          // 「scoped 层里有、且不是全局那条」才算僵尸。
          zombie = !!has && peekHit
        }
      } catch {}
      rows.push({
        sid,
        ours: sid ? isOurSession(sid) : false,
        hasSp,
        marked: !!personaDisposeOf(agent),
        zombie,
        peekHit,
        agentId: String(agent?.id || ''),
      })
    }
    return {
      hasAgents,
      total: list.length,
      ours: rows.filter((r) => r.ours).length,
      marked: rows.filter((r) => r.marked).length,
      // 只报 we 需要的几个会话，避免把别人的会话 id 也吐出去。
      rows: rows.filter((r) => r.ours).slice(0, 6),
      counts: { tries: personaDiagCount.tries, ok: personaDiagCount.ok, adopted: personaDiagCount.adopted },
      lastError: personaDiagCount.lastError,
    }
  }

  /**
   * 人格关掉时不是「注册一个空 section」——空文本的 section 仍然会盖住全局那条，
   * 等于把人格抹成毫无设定（模型会退化成最素的助手腔）。所以关掉就直接不注册。
   */
  const applyPersonaNow = () => {
    if (!readPersona().enabled) {
      // 关掉：把每个 live agent 身上的注册都摘掉（disposer 挂在 agent 上，见 registerPersona）。
      detachPersonaFromLive()
      return
    }
    applyPersonaToLive()
  }

  /* ---------------- 三层架构：闲聊层瘦身 ---------------- */

  /*
   * 用户 2026-11-17 的判断：「她就负责下达命令，下传到各个功能延伸去完成」。
   *
   * 病根不是模型慢，是她「手上全是工具」——一条消息里边聊边按十几个按钮，
   * 于是每条回复后面都挂一串 ⚙，慢且像在上班。真正要的是：
   *   ① 闲聊层只留「零成本」的读 + 一个 dispatch
   *   ② 重活派给后台干
   *   ③ 干完补一句
   *
   * 为什么光在人格里说「别用工具」不够：工具还在，模型看见就会想用。
   * 必须用官方 tools.restrict 真的 deny 掉（官方子 agent 也是这么裁的，
   * 见 dsh-subagent 的 applyChildOverrides → childCtx.tools.restrict(toolFilter)）。
   *
   * 注意两条硬约束（2026-11-17 从 dsh-tools 源码核实）：
   *   - restrict 只能在**有 scope 的 ctx** 上调（agent.ctx），用插件自己的 ctx 会抛
   *     「requires a scoped context」。所以要 agent.ctx.get('tools')。
   *   - restrict 只认**继承来的**工具；本插件自己 register 的（duty_status 等）
   *     不在 restrictableNames 里，写进去会抛 unknown global tool。
   *     → 下面按「一个名字一次 restrict」逐个试，失败的记下来，不整批失败。
   */
  const THIN_DENY_KEY = Symbol.for('wilbot.thinDisposers')
  const thinDisposers =
    globalThis[THIN_DENY_KEY] instanceof WeakMap
      ? globalThis[THIN_DENY_KEY]
      : (globalThis[THIN_DENY_KEY] = new WeakMap())

  /*
   * 要拿掉的东西：所有会「动手」的。
   * 留下的几种是零成本、不产生 ⚙ 噪音的只读能力 —— 用户顺嘴问「这个文件里写了啥」
   * 不应该也要派一次活（那样反而更慢）：read / glob / grep / working_directory /
   * memory_* / cache_search / skill / workbench_read / duty_status / workbench_recall。
   *
   * 名字必须是**真实存在的全局工具名**，否则 tools.restrict 会抛
   * 「names unknown global tool: "goal"」。2026-11-17 首次上线就踩了三个：
   * `bash`（win32 没这个）、`apply_patch`（tool-fs 里 applyPatch:false）、
   * `goal`（真名是 create_goal / get_goal / update_goal）。
   * 现在这份清单与 /status 里那份 known global tools 逐字对过。
   */
  const THIN_DENY = [
    'pwsh',
    'write',
    'edit',
    'read_image',
    'subagent',
    'subagent_fork',
    'workflow',
    'plugin_manager',
    'schedule_create',
    'schedule_edit',
    'schedule_view',
    'schedule_list',
    'present',
    'todo_write',
    'create_goal',
    'get_goal',
    'update_goal',
    'exit_plan_mode',
    'ask_user_question',
    'web_search',
    'advanced_search',
    'web_fetch',
    'video_search',
    'platform_search',
    'multi_search',
    'domain_search',
    'research',
    'free_search_test',
    'bili_watch',
    'weather',
    'config_backup',
    'config_restore',
    'config_sync_push',
    'config_sync_pull',
    'config_list_snapshots',
    'job_kill',
    'job_list',
    'job_output',
    'list_agents',
    'list_subagent_models',
    'interrupt_agent',
    'send_message',
    'load_workspace_dependencies',
  ]

  const thinDiag = { denied: [], failed: [], tries: 0, lastError: '' }

  /** 三层架构开不开（配置 thinTools: false 可整体退回旧行为，出事时一键还原）。 */
  const thinToolsOn = () => cfg.thinTools !== false

  const releaseThin = (agent) => {
    const list = agent ? thinDisposers.get(agent) : null
    if (!list) return 0
    let n = 0
    for (const dispose of list) {
      try {
        dispose?.()
        n += 1
      } catch {}
    }
    try {
      thinDisposers.delete(agent)
    } catch {}
    return n
  }

  const applyThinTools = (agent) => {
    try {
      const sid = String(agent?.session?.id || agent?.id || '')
      if (!sid || !isOurSession(sid)) return false
      const actx = agent?.ctx
      const tools = actx && typeof actx.get === 'function' ? actx.get('tools') : undefined
      if (!tools || typeof tools.restrict !== 'function') return false
      // 每次重挂先卸掉上一代（热重载后旧 restriction 还在层里，不卸会越叠越死）。
      releaseThin(agent)
      const list = []
      const failed = []
      thinDiag.tries += 1
      for (const name of THIN_DENY) {
        try {
          const dispose = tools.restrict({ deny: [name] })
          if (typeof dispose === 'function') list.push(dispose)
        } catch (e) {
          // 名字不存在（或不是继承来的）会抛 unknown global tool —— 记下来，继续下一个。
          failed.push(name)
          thinDiag.lastError = String(e?.message || e)
        }
      }
      thinDisposers.set(agent, list)
      thinDiag.denied = THIN_DENY.filter((n) => !failed.includes(n))
      thinDiag.failed = failed
      return list.length > 0
    } catch (e) {
      // agent/created 是 serial 的，这里抛错会让整个 agent 建不起来。
      thinDiag.lastError = String(e?.message || e)
      return false
    }
  }

  const applyThinToLive = () => {
    const agents = lookup(ctx, 'agents')
    let list = []
    try {
      list = agents && typeof agents.list === 'function' ? agents.list() || [] : []
    } catch {
      return 0
    }
    let n = 0
    for (const agent of list) if (applyThinTools(agent)) n += 1
    return n
  }

  const disposeAgentHooks = (() => {
    const offs = []
    try {
      offs.push(
        ctx.on(
          'agent/created',
          (payload) => {
            // 事件第一个参数是 { agent, source } —— 不是 (agent, source) 两个位置参数。
            const agent = payload?.agent || payload
            if (readPersona().enabled) registerPersona(agent)
            // 三层架构：闲聊层只留读 + dispatch（配置里能关，见 cordis.patch.yml 的 thinTools）。
            if (thinToolsOn()) applyThinTools(agent)
          },
          { global: true, prepend: true },
        ),
      )
    } catch (e) {
      ctx.logger?.warn?.(`[${PLUGIN_NAME}] agent/created 监听失败：${String(e?.message || e)}`)
    }
    try {
      offs.push(
        ctx.on(
          'agent/disposed',
          (payload) => {
            const agent = payload?.agent || payload
            const sid = String(agent?.session?.id || agent?.id || '')
            if (!sid) return
            // 正常情况下 agent.ctx 自己会把 section 一起收走；这里调一次是兜底，
            // 万一宿主没走 effect 清理，至少不会留一个指向死会话的注册。
            unregisterPersona(agent)
            releaseThin(agent)
          },
          { global: true },
        ),
      )
    } catch {}
    return () => {
      for (const off of offs) {
        try {
          off?.()
        } catch {}
      }
    }
  })()

  // 插件载入时，常驻会话可能早就在跑了（agent/created 已经过去了）——补挂一次。
  applyPersonaNow()
  if (thinToolsOn()) applyThinToLive()

  /* ---------------- 检索：本地正文索引（方案 D） ---------------- */

  /**
   * 一条会话的「版本戳」，用来判断索引还新不新。
   *
   * 优先用会话日志文件的 mtime + size —— 会话一追加就会变，比 updatedAt 精确；
   * 拿不到文件时退回会话自身的 updatedAt（空会话、只在内存里的会话会走这条）。
   *
  /**
   * 从 stamp 里读日志大小（stamp 形如 `f:<mtimeMs>:<size>`）。
   * 读不出来返回 0 —— 宁可当小会话处理，也不要凭空跳过。
   */
  const sizeOfStamp = (stamp) => {
    const s = String(stamp || '')
    if (!s.startsWith('f:')) return 0
    const parts = s.split(':')
    const n = Number(parts[2])
    return Number.isFinite(n) && n > 0 ? n : 0
  }

  /**
   * 太大的会话日志不参与「预热」和「取最后一句」。
   *
   * 2026-11-18 实测：单个 30MB 的 session.v4.jsonl.zstd 同步解压要 762ms，
   * 而且这 762ms 是**不可分割的一次阻塞** —— 分片也只能在会话之间让出，
   * 单个会话内部让不出来。前端在那 0.76 秒里连 /session 都拿不到，
   * 用户看到的就是「打开面板打不进字」。
   * 8MB 以上的日志在搜索时会按需建索引（那条路径本来就要等，用户有预期），
   * 但绝不放进开机预热和每步都要刷的近况里。
   */
  const BIG_SESSION_BYTES = 8 * 1024 * 1024

  const stampCache = new Map()
  const stampOf = async (sessionId, updatedAt) => {
    const id = String(sessionId || '')
    const u = Number(updatedAt) || 0
    const cached = stampCache.get(id)
    if (cached && cached.u === u) return cached.stamp
    let stamp = `u:${u}`
    try {
      const dir = await sessionDirOf(sessionId)
      if (dir) {
        for (const name of ARTIFACT_NAMES) {
          const file = join(dir, name)
          try {
            const info = statSync(file)
            if (info.isFile()) {
              stamp = `f:${Math.round(info.mtimeMs)}:${info.size}`
              break
            }
          } catch {}
        }
      }
    } catch {}
    if (stampCache.size > 500) stampCache.clear()
    stampCache.set(id, { u, stamp })
    return stamp
  }

  /**
   * 本地正文索引。
   *
   * 原来每条会话都交给 sessionQuery.filterEvents 做字面扫描，而它每次都要
   * 把多帧 zstd 全部解压 —— 本机 92.5 MB 日志，搜一个词 2.6~5.6 秒。
   * 这里改成「只抽人话建索引」：290 MB 文本里真正的人和助手说的话只有 1.4 MB，
   * 之后搜索是纯内存 indexOf，0.5~0.8 ms。详见 lib/search-index.js 的头注释。
   *
   * readEvents 故意不做缓存：索引层自己按 stamp 判断要不要重建，
   * 重建时读一次原始日志就够了。
   */
  const searchIndex = createSearchIndex(
    {
      dataDir,
      log: (line) => {
        try {
          ctx.logger?.info?.(`[${PLUGIN_NAME}] ${line}`)
        } catch {}
      },
    },
    {
      readEvents: async (sessionId) => {
        const sq = lookup(ctx, 'sessionQuery')
        if (!sq || typeof sq.readSession !== 'function') return null
        try {
          const loaded = await sq.readSession(sessionId)
          // 返回 null（不是 []）表示「这次没读到」：索引层会把它记成 missing
          // 并走字面扫描兜底，而不是缓存一个空索引让这条会话以后永久搜不到。
          return Array.isArray(loaded?.events) ? loaded.events : null
        } catch {
          return null
        }
      },
    },
  )

  /** 给一批会话算好 stamp，再交给索引层（少了这步它没法判断该不该重建）。 */
  const ensureIndexFor = async (sessions) => {
    const stamped = []
    for (const s of Array.isArray(sessions) ? sessions : []) {
      const sessionId = String(s?.sessionId || s?.id || '')
      if (!sessionId) continue
      stamped.push({ sessionId, stamp: await stampOf(sessionId, s?.updatedAt) })
    }
    return searchIndex.ensure(stamped)
  }

  // 载入时就把最近会话的索引建好：否则第一次点搜索要干等 3.6 秒建索引。
  // 放在下一轮事件循环里跑，别挡住插件 activate。
  // 再往后推 8 秒（2026-11-18）：这一整段内部是同步解压（见 lib/search-index.js
  // 的 yieldNow 注释），即使分片也会吃掉不少事件循环时间，别和前端首屏抢。
  const warmIndexTimer = setTimeout(() => {
    void (async () => {
      try {
        const recent = await collectRecent(20)
        // 跳过超大日志（BIG_SESSION_BYTES）：单个 30MB 的解压是**一次不可分割的
        // 762ms 阻塞**，分片只在会话之间有效，会话内部让不出来。这些会话在
        // 真正搜到它们时按需建索引即可 —— 那条路径用户本来就在等结果。
        const stamped = []
        let skipped = 0
        for (const r of recent.items) {
          if (r.blank) continue
          const stamp = await stampOf(r.sessionId, r.updatedAt)
          if (sizeOfStamp(stamp) > BIG_SESSION_BYTES) {
            skipped += 1
            continue
          }
          stamped.push({ sessionId: r.sessionId, stamp })
        }
        await searchIndex.prime(stamped)
        if (skipped) {
          try {
            ctx.logger?.info?.(`[${PLUGIN_NAME}] 检索索引预热跳过 ${skipped} 个超大日志会话（超过 8MB），搜索到它们时按需建`)
          } catch {}
        }
      } catch (e) {
        try {
          ctx.logger?.warn?.(`[${PLUGIN_NAME}] 检索索引预热失败，搜索将降级为字面扫描：${String(e?.message || e)}`)
        } catch {}
      }
    })()
  }, 8000)
  warmIndexTimer?.unref?.()

  // 自动整理：启动 30 秒后补跑一次（把关 DSH 期间积压的补上），之后每 15 分钟一轮。
  // 放在这里而不是 apply 顶部，是因为它依赖 readSession / sessionDirOf / collectRecent
  // 这些在闭包里后定义的东西。
  try {
    dreamSweep.start()
  } catch (e) {
    try {
      ctx.logger?.warn?.(`[${PLUGIN_NAME}] 自动整理启动失败：${String(e?.message || e)}`)
    } catch {}
  }

  /* ---------------- 检索工具：workbench_recall ---------------- */

  /**
   * 在工作台的历史会话里按关键词找东西。
   *
   * 先走本地正文索引（快）；索引不可用 —— 没建起来、会话是新的还没索引、
   * 或者索引文件坏了 —— 再退回 sessionQuery.filterEvents 字面扫描（慢但一定能用）。
   * 两条路输出的形状完全一样，上层感知不到差别。
   *
   * 输出里只带会话标题 + 时间 + 命中的那一段，不带整段日志，
   * 否则一次检索就能塞满上下文。
   */
  const recall = async (keyword, limit) => {
    const sq = lookup(ctx, 'sessionQuery')
    const canScan = !!(sq && typeof sq.filterEvents === 'function')
    const word = String(keyword || '').trim()
    if (!word) return { ok: false, text: '缺少 keyword 参数（要在工作台历史里找什么词）' }
    const max = Math.min(Math.max(Number(limit) || 8, 1), 20)

    const state = readSession()
    const ownIds = new Set(
      [state.mainSessionId, ...state.topics.map((t) => t.id)].filter(Boolean).map(String),
    )
    const recent = await collectRecent(20, ownIds)
    if (!recent.items.length) {
      return { ok: false, text: `找不到可检索的会话：${recent.why || '工作台里还没有会话记录'}` }
    }

    // ── 主路：本地正文索引 ─────────────────────────────────────────
    // 先把这批会话的索引补新（stamp 没变就是读盘/内存命中，15 ms 级别）。
    // 建不出来的会话会出现在 missing 里，交给下面的老办法兜底。
    let indexed = null
    try {
      indexed = await ensureIndexFor(recent.items)
    } catch {
      indexed = null
    }

    const hits = []
    const covered = new Set()
    if (indexed) {
      for (const r of recent.items) {
        if (!searchIndex.has(r.sessionId)) continue
        covered.add(r.sessionId)
      }
      const found = searchIndex.search(word, {
        sessionIds: [...covered],
        perSession: 2,
        limit: max,
      })
      for (const hit of found) {
        const r = recent.items.find((it) => it.sessionId === hit.sessionId) || {}
        hits.push({
          sessionId: hit.sessionId,
          title: r.title || '（未命名）',
          time: hit.time || r.updatedAt || 0,
          type: hit.role === 'u' ? '我' : hit.role === 'a' ? '你' : '',
          text: hit.text,
        })
      }
    }

    // ── 兜底：索引覆盖不到的会话，退回原来的字面扫描 ─────────────────
    // 只有真的存在「没索引上的会话」时才走这条 —— 正常情况下这里一条都不剩。
    // 索引整体不可用（indexed 为 null）时，全部会话都得走这条路。
    const fallbackTargets = indexed
      ? recent.items.filter((r) => !covered.has(r.sessionId))
      : recent.items
    if (fallbackTargets.length && canScan && hits.length < max) {
      for (const r of fallbackTargets) {
        if (hits.length >= max) break
        try {
          const docs = await sq.filterEvents(r.sessionId, [{ kind: 'text', text: word }])
          const list = Array.isArray(docs) ? docs : []
          if (!list.length) continue
          // 一条会话只报最多两条命中，避免某个长会话把结果全占了。
          for (const doc of list.slice(0, 2)) {
            const raw = String(doc.text || '').replace(/\s+/g, ' ').trim()
            if (!raw) continue
            let around = raw
            const at = raw.toLowerCase().indexOf(word.toLowerCase())
            if (at > 60) around = '…' + raw.slice(Math.max(0, at - 40), at + 120) + '…'
            else if (raw.length > 180) around = raw.slice(0, 180) + '…'
            hits.push({
              sessionId: r.sessionId,
              title: r.title || '（未命名）',
              time: doc.time || r.updatedAt || 0,
              type: doc.type || '',
              text: around,
            })
            if (hits.length >= max) break
          }
        } catch {
          // 单条会话读不出来就跳过，不影响其它会话。
        }
      }
    }

    if (!covered.size && !canScan) {
      return { ok: false, text: '会话检索服务不可用（ctx.sessionQuery 没挂载），暂时搜不了工作台历史。' }
    }

    if (!hits.length) {
      return {
        ok: true,
        text: `工作台最近的 ${recent.items.length} 条会话里没有找到「${word}」。可以换个更短的词再试，或者直接读工作台文件。`,
      }
    }
    const lines = [`在工作台最近 ${recent.items.length} 条会话里找到 ${hits.length} 处命中「${word}」：`]
    for (const hit of hits) {
      let when = ''
      try {
        when = new Date(hit.time || Date.now()).toLocaleString('zh-CN', { hour12: false })
      } catch {}
      lines.push(`- ${when}｜${hit.title}${hit.type ? `（${hit.type}）` : ''}`)
      lines.push(`  ${hit.text}`)
    }
    lines.push('以上只是字面命中，细节可能不全；要确认请用 read 打开工作台文件或让用户补充。')
    return { ok: true, text: lines.join('\n') }
  }

  const disposeTool = ctx.effect(() => {
    const toolsSvc = lookup(ctx, 'tools')
    if (!defineTool || !toolsSvc || typeof toolsSvc.register !== 'function') {
      try {
        ctx.logger?.warn?.(`[${PLUGIN_NAME}] 未注册 workbench_recall（缺少 dsh-tools 或 tools 服务）`)
      } catch {}
      return () => {}
    }
    let dispose
    try {
      // 必须用 defineTool 包一层：tools.register 收的是编译好的 tool 对象，
      // 裸 options 会让发往模型的 parameters 变成 null（INVALID_REQUEST: schema must be type "object"）。
      dispose = toolsSvc.register(
        defineTool({
          name: 'workbench_recall',
          description:
            '在工作台（原工作目录里的其他 DSH 会话）历史里按关键词检索，用来回答「上次那个事是什么」「之前我们讨论过什么」这类问题。只读，不会修改任何会话。找不到时返回 ok=false 或空结果，不要凭印象编造。',
          parameters: {
            keyword: {
              type: 'string',
              required: true,
              description: '要检索的词或短句；越短命中越多（如「壁纸」「同步插件」）。',
            },
            limit: {
              type: 'number',
              description: '最多返回多少处命中，默认 8，上限 20。',
            },
          },
          // ⚠ 必须是 output: { schema, render } 这一层。2026-11-14 实测根因：
          // defineTool 第一行就读 options.output.render，写成顶层 schema/render 会抛
          // TypeError 然后被下面的 catch 吞掉 —— workbench_recall 一直静默没挂上。
          output: {
            schema: {
              type: 'object',
              additionalProperties: false,
              properties: {
                ok: { type: 'boolean', description: '检索是否成功执行（不代表有命中）' },
                text: { type: 'string', description: '命中清单或失败原因' },
              },
            },
            render: (args, value) => {
              const s = String(value?.text ?? '')
              const head =
                value?.ok === false ? '⚠ 本次检索失败（ok=false），下面是原因，不是检索结果。\n' : ''
              const arr = Array.from(s)
              if (arr.length <= 3000) return [{ type: 'text', text: head + s }]
              return [{ type: 'text', text: head + arr.slice(0, 2500).join('') + '\n…（已截断）' }]
            },
          },
          execute: async (args) => {
            try {
              return await recall(args.keyword, args.limit)
            } catch (e) {
              return { ok: false, text: `检索异常：${String(e?.message || e)}` }
            }
          },
        }),
      )
      registeredTools.push('workbench_recall')
    } catch (e) {
      try {
        ctx.logger?.warn?.(`[${PLUGIN_NAME}] workbench_recall 注册失败：${String(e?.message || e)}`)
      } catch {}
      return () => {}
    }
    return () => {
      try {
        if (typeof dispose === 'function') dispose()
        else if (dispose && typeof dispose.dispose === 'function') dispose.dispose()
      } catch {}
    }
  }, `${PLUGIN_NAME}: workbench_recall 工具`)

  /**
   * B 站写操作的模型工具：**只能起草，不能发送**。
   *
   * 这是刻意的能力裁剪。用户 AGENTS.md 第 5 条要求「涉及对外说话的，一律先问我」，
   * 所以模型这一侧根本没有 commit 的路子 —— 它最多把「打算发什么」摆到面板上，
   * 真正落笔必须用户在界面上点那个 warn 色的确认按钮。
   */
  const disposeBiliTool = ctx.effect(() => {
    const toolsSvc = lookup(ctx, 'tools')
    if (!defineTool || !toolsSvc || typeof toolsSvc.register !== 'function') {
      try {
        ctx.logger?.warn?.(`[${PLUGIN_NAME}] 未注册 bili_draft（缺少 dsh-tools 或 tools 服务）`)
      } catch {}
      return () => {}
    }
    let dispose
    try {
      dispose = toolsSvc.register(
        defineTool({
          name: 'bili_draft',
          description:
            '为 B 站视频起草一个写操作草稿（评论 / 点赞 / 投币 / 给评论点赞）。只生成草稿，绝不发送——草稿会出现在面板的「对外 → B 站」里，由用户点确认后才执行。用户说「帮我发条评论」时用这个：先把话写在草稿里，然后告诉他去面板确认。',
          parameters: {
            kind: {
              type: 'string',
              required: true,
              enum: ['comment', 'like', 'coin', 'likeComment'],
              description: '草稿类型：comment=发评论，like=点赞视频，coin=投币，likeComment=给某条评论点赞。',
            },
            target: {
              type: 'string',
              required: true,
              description: 'BV 号或视频链接。',
            },
            message: {
              type: 'string',
              description: 'kind=comment 时必填：评论正文（B 站上限 1000 字）。',
            },
            rpid: {
              type: 'number',
              description: 'kind=likeComment 时必填：目标评论的 rpid。',
            },
            multiply: {
              type: 'number',
              description: 'kind=coin 时用：1 或 2 个币，默认 1。',
            },
            selectLike: {
              type: 'boolean',
              description: 'kind=coin 时用：投币同时点赞。',
            },
            undo: {
              type: 'boolean',
              description: 'kind=like/likeComment 时用：true 表示取消点赞。',
            },
          },
          output: {
            schema: {
              type: 'object',
              additionalProperties: false,
              properties: {
                ok: { type: 'boolean', description: '草稿是否生成成功（true 也不代表已经发出去了）' },
                text: { type: 'string', description: '草稿内容或失败原因' },
              },
            },
            render: (args, value) => [{ type: 'text', text: String(value?.text ?? '') }],
          },
          execute: async (args) => {
            try {
              if (!biliChannelEnabled()) {
                return { ok: false, text: 'B 站通道是关着的。先在面板「对外 → B 站」把开关打开，再起草稿。' }
              }
              const r = await biliChannel.createDraft(args.kind, {
                target: args.target,
                message: args.message,
                rpid: args.rpid,
                inverse: args.undo,
                multiply: args.multiply,
                selectLike: args.selectLike,
              })
              if (r?.ok !== true) return { ok: false, text: `起草稿失败：${String(r?.why || '')}` }
              const d = r.draft
              return {
                ok: true,
                text:
                  `已生成草稿（还没有发出去）：\n${d.preview}\n\n` +
                  `草稿 id：${d.id}，${Math.round((d.expiresInMs || 0) / 60000)} 分钟内有效。\n` +
                  '请提醒用户去面板「对外 → B 站」点确认才会真的执行。',
              }
            } catch (e) {
              return { ok: false, text: `起草稿异常：${String(e?.message || e)}` }
            }
          },
        }),
      )
      registeredTools.push('bili_draft')
    } catch (e) {
      try {
        ctx.logger?.warn?.(`[${PLUGIN_NAME}] bili_draft 注册失败：${String(e?.message || e)}`)
      } catch {}
      return () => {}
    }
    return () => {
      try {
        if (typeof dispose === 'function') dispose()
        else if (dispose && typeof dispose.dispose === 'function') dispose.dispose()
      } catch {}
    }
  }, `${PLUGIN_NAME}: bili_draft 工具`)

  /* ---------------- 指挥工具：duty_status / duty_run / workbench_read ---------------- */

  /**
   * 统一的工具注册小工具。
   *
   * 三件指挥工具结构完全一样（只读 or 只触发），照 workbench_recall 的写法包一层，
   * 但把「缺 dsh-tools / 缺 tools 服务 / register 抛异常」三种失败处理收拢到一处，
   * 免得再抄四遍 —— 注意**必须 defineTool 包一层**，裸 options 会让 parameters 变 null
   * （INVALID_REQUEST: schema must be type "object"）。
   */
  const registerTool = (spec) => {
    const toolsSvc = lookup(ctx, 'tools')
    if (!defineTool || !toolsSvc || typeof toolsSvc.register !== 'function') {
      try {
        ctx.logger?.warn?.(`[${PLUGIN_NAME}] 未注册 ${spec.name}（缺少 dsh-tools 或 tools 服务）`)
      } catch {}
      return () => {}
    }
    let dispose
    try {
      dispose = toolsSvc.register(
        defineTool({
          name: spec.name,
          description: spec.description,
          parameters: spec.parameters || {},
          // ⚠ defineTool 读的是 options.output.render / options.output.schema。
          // 2026-11-14 实测：写成顶层 schema / render 时 options.output === undefined，
          // defineTool 第一行读 options.output.render 就抛 TypeError，被下面的 catch 吞掉，
          // 于是三件工具全部静默没挂上（/status 的 tools 一直是空数组）。
          output: {
            schema: {
              type: 'object',
              additionalProperties: false,
              properties: {
                ok: { type: 'boolean', description: '这次调用是否成功执行（false 时 text 是原因）' },
                text: { type: 'string', description: '结果正文' },
              },
            },
            render: (args, value) => {
              const s = String(value?.text ?? '')
              const head = value?.ok === false ? '⚠ 调用失败：\n' : ''
              const arr = Array.from(s)
              if (arr.length <= 4000) return [{ type: 'text', text: head + s }]
              return [{ type: 'text', text: head + arr.slice(0, 3500).join('') + '\n…（已截断）' }]
            },
          },
          // 第二个参数是工具执行上下文（exec）—— 里面有 exec.agent（发起调用的那个 live Agent）。
          // dispatch 要靠它知道「是谁派的活、干完回给谁」，所以必须透传（2026-11-17 加）。
          execute: async (args, exec) => {
            try {
              return await spec.run(args || {}, exec)
            } catch (e) {
              return { ok: false, text: `${spec.name} 异常：${String(e?.message || e)}` }
            }
          },
        }),
      )
      registeredTools.push(spec.name)
    } catch (e) {
      try {
        ctx.logger?.warn?.(`[${PLUGIN_NAME}] ${spec.name} 注册失败：${String(e?.message || e)}`)
      } catch {}
      return () => {}
    }
    return () => {
      try {
        if (typeof dispose === 'function') dispose()
        else if (dispose && typeof dispose.dispose === 'function') dispose.dispose()
      } catch {}
    }
  }

  /**
   * duty_status：把「对外分区现在什么情况」摊开给模型看。
   *
   * 为什么要有它：近况注入只有 900 字上限，只说「今天挑了 3/5 条、2 条草稿待确认」。
   * 用户真问「那条草稿写了什么」「为什么今天没跑」，模型得有地方查 —— 不能靠编。
   */
  const disposeDutyTool = ctx.effect(
    () =>
      registerTool({
        name: 'duty_status',
        description:
          '查看 B 站值班（自动刷视频 + 攒评论草稿 + 私信）的当前状态：开关、今天的配额用量、待确认草稿的完整正文、最近几轮挑了哪些视频及其判断理由。只读，不会触发任何动作。用户问「今天刷了什么」「那条草稿写了啥」「怎么没跑」时用它。',
        parameters: {
          includeDrafts: {
            type: 'boolean',
            description: '是否包含待确认草稿的完整正文，默认 true。',
          },
          rounds: {
            type: 'number',
            description: '返回最近几轮报告，默认 3，上限 5。',
          },
        },
        run: async (args) => {
          let st
          try {
            st = duty.getState()
          } catch (e) {
            return { ok: false, text: `读不到值班状态：${String(e?.message || e)}` }
          }
          const cfg = st.config || {}
          const L = []
          L.push(`值班：${cfg.enabled ? '开着' : '关着'}`)
          L.push(`刷什么：${cfg.source === 'search' ? `按关键词搜（${(cfg.keywords || []).join(' ') || '没填'}）` : '首页推荐流'}`)
          const wins = (st.windows || []).map((w) => `${w.start}-${w.end}${w.done ? '（今天跑过）' : ''}`)
          if (wins.length) L.push(`时间段：${wins.join(' / ')}`)
          L.push(
            `配额：今天挑了 ${st.todayPicked}/${cfg.perDay || 0} 条；评论 ${st.todayComments}/${cfg.maxCommentsPerDay || 0}；私信 ${st.todayDm}/${cfg.maxDmPerDay || 0}`,
          )
          if (st.running) L.push('⚠ 现在有一轮正在跑')
          if (String(args.includeDrafts) !== 'false' || args.includeDrafts === true) {
            const pending = st.pending || []
            if (!pending.length) L.push('\n没有待确认的草稿。')
            else {
              L.push(`\n待确认草稿 ${pending.length} 条（这些**都还没发出去**，要用户在面板点确认才发）：`)
              for (const d of pending.slice(0, 8)) {
                L.push(`- 《${String(d.title || d.bvid).slice(0, 40)}》 ${d.bvid}`)
                L.push(`  正文：${String(d.text || '')}`)
              }
            }
          } else {
            L.push(`\n待确认草稿：${st.pendingCount || 0} 条`)
          }
          const rounds = Math.min(Math.max(Number(args.rounds) || 3, 1), 5)
          const reports = (st.reports || []).slice(0, rounds)
          if (reports.length) {
            L.push('\n最近几轮：')
            for (const r of reports) {
              let when = ''
              try {
                when = new Date(r.at || 0).toLocaleString('zh-CN', { hour12: false })
              } catch {}
              const dm = r.dm ? (r.dm.sent ? '，已私信' : `，没私信（${r.dm.why || ''}）`) : ''
              L.push(`${when}｜第 ${r.round} 轮：挑了 ${(r.items || []).length} 条${r.draftAdded ? `，攒 ${r.draftAdded} 条草稿` : ''}${dm}`)
              for (const x of r.items || []) {
                L.push(`  - ${x.verdict}｜《${String(x.title || x.bvid).slice(0, 36)}》 ${x.why || ''}`)
              }
              if (r.note) L.push(`  备注：${r.note}`)
            }
          }
          return { ok: true, text: L.join('\n') }
        },
      }),
    `${PLUGIN_NAME}: duty_status 工具`,
  )

  /**
   * duty_run：让模型能「现在去刷一轮」。
   *
   * 边界：这个动作**只读 B 站 + 只写本地草稿池**，不会往 B 站发任何东西，
   * 所以可以放心交给模型触发。要真发（评论/私信）永远得用户在面板按按钮。
   */
  const disposeRunTool = ctx.effect(
    () =>
      registerTool({
        name: 'duty_run',
        description:
          '立刻跑一轮 B 站值班（抓推荐流 → 读字幕 → 让模型判断 → 攒成草稿）。只读 B 站、只写本地草稿池，**不会往 B 站发任何东西**。用户说「现在去刷一轮」「看看有什么新视频」时用它。跑一轮通常 1~3 分钟。',
        parameters: {},
        run: async () => {
          if (!biliChannelEnabled()) {
            return { ok: false, text: 'B 站通道是关着的。先在面板「对外 → B 站」把开关打开。' }
          }
          if (!duty.getConfig().enabled) {
            return { ok: false, text: '值班本身是关着的。先在面板「对外 → B 站 → 值班」把开关打开（否则配额/时间段都没配）。' }
          }
          let r
          try {
            r = await dutyRun({ reason: 'manual' })
          } catch (e) {
            return { ok: false, text: `跑一轮失败：${String(e?.message || e)}` }
          }
          if (r?.ok === false) return { ok: false, text: `这一轮没跑成：${String(r.why || '')}` }
          const L = [`这一轮挑了 ${(r.items || []).length} 条。`]
          for (const x of r.items || []) {
            L.push(`- ${x.verdict}｜《${String(x.title || x.bvid).slice(0, 40)}》 ${x.bvid}`)
            if (x.why) L.push(`  理由：${x.why}`)
          }
          if (r.draftAdded) L.push(`攒了 ${r.draftAdded} 条评论草稿，都在面板里等你确认，没发出去。`)
          if (r.dm) L.push(r.dm.sent ? '已经私信给你了。' : `没发私信：${r.dm.why || ''}`)
          return { ok: true, text: L.join('\n') }
        },
      }),
    `${PLUGIN_NAME}: duty_run 工具`,
  )

  /**
   * workbench_read：读工作台里的一份文件 / 列一个目录 / 看某条会话的开头几句。
   *
   * 边界：**只读**，而且只允许工作台目录（resolveCwd）与 wilbot 自己目录（resolveHome）
   * 底下的路径 —— 不做成「任意路径读取器」，那等于给模型一把万能钥匙。
   */
  const disposeReadTool = ctx.effect(
    () =>
      registerTool({
        name: 'workbench_read',
        description:
          '读工作台里的文件内容、列出目录、或看某条历史会话的开头。只读，且只允许工作台目录与 wilbot 自己目录底下的路径。用户说「看看那个文件」「下载记录里有什么」「上次那条会话讲什么」时用它。',
        parameters: {
          action: {
            type: 'string',
            required: true,
            enum: ['read', 'list', 'session'],
            description: 'read=读文件内容；list=列目录；session=看某条会话的开头几句。',
          },
          path: {
            type: 'string',
            description: 'read/list 时用：绝对路径，或相对工作台目录的路径（如「下载记录」「AGENTS.md」）。',
          },
          sessionId: {
            type: 'string',
            description: 'session 时用：会话 id（形如 session-xxx）。',
          },
          maxChars: {
            type: 'number',
            description: 'read 时最多返回多少字符，默认 6000，上限 20000。',
          },
        },
        run: async (args) => {
          const action = String(args.action || '').trim()

          /* ---- session：看某条会话的开头 ---- */
          if (action === 'session') {
            const sid = String(args.sessionId || '').trim()
            if (!sid) return { ok: false, text: '缺少 sessionId' }
            // assertSessionId 是「不合法就 throw」的写法，这里转成一句人话返回。
            try {
              assertSessionId(sid)
            } catch (e) {
              return { ok: false, text: String(e?.message || e) }
            }
            const sq = lookup(ctx, 'sessionQuery')
            if (!sq || typeof sq.readSession !== 'function') {
              return { ok: false, text: 'sessionQuery 不可用，读不到会话' }
            }
            try {
              const loaded = await sq.readSession(sid)
              const events = Array.isArray(loaded?.events) ? loaded.events : []
              const out = []
              for (const ev of events) {
                if (out.length >= 12) break
                if (!ev || ev.type !== 'user/message') continue
                const kind = ev.data?.source?.kind
                if (kind !== undefined && kind !== 'user') continue
                const body = (ev.data?.content || [])
                  .filter((b) => b && b.type === 'text')
                  .map((b) => String(b.text || ''))
                  .join(' ')
                  .replace(/\s+/g, ' ')
                  .trim()
                if (isNoiseLine(body)) continue
                out.push(`- ${body.length > 200 ? body.slice(0, 200) + '…' : body}`)
              }
              if (!out.length) return { ok: true, text: `会话 ${sid} 里没找到用户说的话。` }
              return { ok: true, text: `会话 ${sid} 的前几句话：\n${out.join('\n')}` }
            } catch (e) {
              return { ok: false, text: `读会话失败：${String(e?.message || e)}` }
            }
          }

          /* ---- read / list：先解析路径并在允许的根之下 ---- */
          const state = readSession()
          const roots = [await resolveCwd(state), resolveHome()]
            .map((x) => String(x || '').trim())
            .filter(Boolean)
          if (!roots.length) return { ok: false, text: '还没有确定工作台目录（先在面板里聊一句或选个会话）' }

          const raw = String(args.path || '').trim()
          const target = raw
            ? resolve(/^(?:[a-zA-Z]:[\\/]|[\\/])/.test(raw) ? raw : join(roots[0], raw))
            : roots[0]

          // 白名单校验：必须落在某个允许根之下（含根本身）。
          // 用 resolve + 前缀比较，防 `..\..\windows` 这类穿越。
          const allowed = roots.some((root) => {
            const r = resolve(root)
            return target === r || target.startsWith(r.endsWith(sep) ? r : r + sep)
          })
          if (!allowed) {
            return {
              ok: false,
              text: `这个路径不在允许的范围内。只能读这两个目录底下的东西：\n${roots.join('\n')}`,
            }
          }

          if (action === 'list') {
            let entries
            try {
              entries = listFiles(target, 200)
            } catch (e) {
              return { ok: false, text: `列目录失败：${String(e?.message || e)}` }
            }
            if (!entries.length) return { ok: true, text: `${target} 里没有可显示的内容（空目录或不可读）` }
            const L = [`${target} 下有 ${entries.length} 项：`]
            for (const e of entries) {
              const size = e.dir ? '' : e.size >= 1024 ? ` ${Math.round(e.size / 1024)}KB` : ` ${e.size}B`
              L.push(`- ${e.name}${e.dir ? '/' : ''}${size}`)
            }
            return { ok: true, text: L.join('\n') }
          }

          if (action !== 'read') {
            return { ok: false, text: `不认识的 action：${action}（只支持 read / list / session）` }
          }

          const limit = Math.min(Math.max(Number(args.maxChars) || 6000, 200), 20000)
          try {
            const st = statSync(target)
            if (st.isDirectory()) {
              return { ok: false, text: `${target} 是个目录。要列内容请用 action='list'。` }
            }
            if (st.size > 8 * 1024 * 1024) {
              return { ok: false, text: `文件太大（${Math.round(st.size / 1024 / 1024)}MB），不整份读。先用 list 看看，或者告诉我你要找什么。` }
            }
            const buf = readFileSync(target)
            // 二进制检测：前 4KB 里出现 NUL 就当二进制，不往模型里塞乱码。
            if (buf.subarray(0, 4096).includes(0)) {
              return { ok: false, text: `${target} 看起来是二进制文件（${st.size}B），不读内容。` }
            }
            const text = buf.toString('utf8')
            if (text.length <= limit) return { ok: true, text: `${target}（${st.size}B）：\n\n${text}` }
            return {
              ok: true,
              text: `${target}（${st.size}B，只显示前 ${limit} 字，要更多就把 maxChars 调大）：\n\n${text.slice(0, limit)}\n…（已截断）`,
            }
          } catch (e) {
            return { ok: false, text: `读文件失败：${String(e?.message || e)}` }
          }
        },
      }),
    `${PLUGIN_NAME}: workbench_read 工具`,
  )

  /* ---------------- 三层架构：dispatch（派活）+ 回传 ---------------- */

  /*
   * 为什么要有这个工具：
   * 闲聊层被 tools.restrict 拿掉工具之后，她手上只剩「读」和这一个 dispatch。
   * 用户说「帮我把那个东西改了」，她就 dispatch 一句走开、当场回一句「好，这就去」，
   * 干活在后台跑，跑完再补一句。这样聊天时不再一条消息里堆十几个 ⚙。
   *
   * 后台怎么干：走 askModel 那条已经验证过的路 —— `sessionController.create()` 建一个
   * 临时会话（它天然拥有全套工具、完整沙箱、完整权限），prompt 一句，等 turn/end。
   * 为什么不用 subagents.startActivation：那条路要求 spec 里有 provider 对象、还要
   * exact live parent，任一不满足就抛；而建临时会话这条路本插件已经跑了几个月（B站值班）。
   *
   * 关键点：**execute 必须立刻返回**。要是 await 到干完，闲聊层就又卡住了 —— 派活的
   * 意义全在「说完就回来」。所以把活丢进后台，干完用 agent.followup 把结果塞回她的
   * 下一轮（followup = send(input,'next-turn',true)，会唤醒她再开口说一句）。
   */
  const dispatchJobs = new Map() // id → { title, task, status, startedAt, endedAt, chars, why }
  let dispatchSeq = 0

  const dispatchDiag = { started: 0, done: 0, failed: 0, retried: 0, recovered: 0, lastError: '' }

  /*
   * 派活任务表落盘（2026-11-21 新增，用户点单的「失败自愈 + 长任务留得住」）。
   *
   * 为什么必须落盘：dispatchJobs 原来只在内存里。DSH 一关、插件一重载，
   * 那些「派出去还没干完」的活就人间蒸发 —— 用户第二天回来看到的是
   * 一个空列表，她也不记得派过什么。而用户明确说过自己没有常开的机器，
   * 关机是常态，所以「重启后知道自己断了几件活」比什么都重要。
   *
   * 落盘的只是「记录」，不负责续跑（续跑要重建 agent 上下文，代价和风险都太大）。
   * 重启后的正确处理是：把它们标成 interrupted，并在下一次开口时告诉她。
   */
  const dispatchFile = join(dataDir, 'dispatch-jobs.json')

  const persistDispatch = () => {
    try {
      keepBeforeWrite(dispatchFile)
      const all = [...dispatchJobs.values()]
        .sort((a, b) => b.startedAt - a.startedAt)
        .slice(0, 40)
        .map((j) => ({
          id: j.id,
          title: j.title,
          task: String(j.task || '').slice(0, 2000),
          status: j.status,
          startedAt: j.startedAt,
          endedAt: j.endedAt || 0,
          chars: j.chars || 0,
          why: j.why ? String(j.why).slice(0, 400) : '',
          attempts: j.attempts || 1,
          // 延伸端（2026-12-02）：派到哪、派生会话 id、归没归进分组。
          // 落盘是为了重启后还能回答「这件活当初派到哪儿去了」。
          regionId: j.regionId || '',
          regionPath: j.regionPath || '',
          sessionId: j.sessionId || '',
          grouping: j.grouping || null,
        }))
      writeJsonFile(dispatchFile, { version: 1, updatedAt: new Date().toISOString(), jobs: all })
    } catch (e) {
      dispatchDiag.lastError = String(e?.message || e)
    }
  }

  /**
   * 载入时把上次留下的任务捡回来。
   * 正在跑的一律标 interrupted —— 进程重启了，那些后台会话早就没了，
   * 留着 running 会让用户以为还在干。
   */
  const recoverDispatch = () => {
    const saved = readJsonFile(dispatchFile, null)
    const jobs = Array.isArray(saved?.jobs) ? saved.jobs : []
    let interrupted = 0
    for (const j of jobs) {
      if (!j || typeof j.id !== 'string') continue
      const status = j.status === 'running' ? 'interrupted' : String(j.status || 'failed')
      if (status === 'interrupted') interrupted += 1
      dispatchJobs.set(j.id, {
        id: j.id,
        title: String(j.title || ''),
        task: String(j.task || ''),
        status,
        startedAt: Number(j.startedAt || 0),
        endedAt: Number(j.endedAt || 0),
        chars: Number(j.chars || 0),
        why: String(j.why || ''),
        attempts: Number(j.attempts || 1),
        regionId: String(j.regionId || ''),
        regionPath: String(j.regionPath || ''),
        sessionId: String(j.sessionId || ''),
        grouping: j.grouping && typeof j.grouping === 'object' ? j.grouping : null,
      })
    }
    if (interrupted > 0) {
      dispatchDiag.recovered = interrupted
      ctx.logger?.info?.(`[${PLUGIN_NAME}] 捡回 ${interrupted} 件上次没干完的活（已标 interrupted）`)
      persistDispatch()
    }
    // id 序号接着上次往后排，避免新任务撞上旧 id。
    const maxSeq = [...dispatchJobs.keys()].reduce((m, id) => {
      const m2 = /-(\d+)$/.exec(id)
      return m2 ? Math.max(m, Number(m2[1]) || 0) : m
    }, 0)
    dispatchSeq = Math.max(dispatchSeq, maxSeq)
  }
  recoverDispatch()

  const prunedJobs = () => {
    // 只留最近 20 条，免得长期运行越攒越多（面板/自查要看的是「刚派了什么」）。
    const list = [...dispatchJobs.entries()].sort((a, b) => b[1].startedAt - a[1].startedAt)
    for (const [id] of list.slice(20)) dispatchJobs.delete(id)
  }

  /** 把结果送回闲聊层：唤醒她，让她用自己的嘴说一句。 */
  const reportBack = (agent, job, text) => {
    const body = text.length > 1500 ? text.slice(0, 1500) + '\n…（还有更长，细节在后台会话里）' : text
    const msg = {
      // 手写消息对象：不想为此 import @deepseek-ai/dsh-llm（实测在插件沙箱里解析不到）。
      // createUserMessage 内部也只是 {...input, role:'user', id: uuid}。
      id: `wilbot-dispatch-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`,
      role: 'user',
      content: [
        {
          type: 'text',
          text: `【后台回来了】刚才你派出去的那件事干完了。\n任务：${job.title || job.task.slice(0, 60)}\n结果：\n${body}\n\n（用你自己的话说给用户听，一两句就行，别复述这段前缀。）`,
        },
      ],
      source: { kind: 'wilbot-dispatch', form: 'instructions', changes: [] },
    }
    try {
      if (typeof agent.followup === 'function') {
        agent.followup(msg)
        return true
      }
    } catch (e) {
      dispatchDiag.lastError = String(e?.message || e)
    }
    return false
  }

  /**
   * 派活的落点解析（用户 2026-12-02：「我给你说有什么任务要去做，你直接下派就行」）。
   *
   * 传进来的是延伸端的 id / 标签 / 目录名（模型嘴里大概是「问题修理」这种），
   * 三种都认；认不出就返回 null，让调用方回一句「没这个延伸端」而不是悄悄跑错目录。
   */
  const findRegion = (hint) => {
    const key = String(hint || '').trim()
    if (!key) return null
    const items = readRegionsRaw()
    const lower = key.toLowerCase()
    const baseOf = (p) => String(p).split(/[\\/]/).filter(Boolean).slice(-1)[0] || ''
    return (
      items.find((it) => it.id === key) ||
      items.find((it) => it.path === key) ||
      items.find((it) => it.label && it.label === key) ||
      items.find((it) => it.label && it.label.toLowerCase() === lower) ||
      items.find((it) => baseOf(it.path) === key) ||
      items.find((it) => baseOf(it.path).toLowerCase() === lower) ||
      null
    )
  }

  const startDispatch = (agent, task, title, region) => {
    dispatchSeq += 1
    const id = `job-${Date.now().toString(36)}-${dispatchSeq}`
    const job = {
      id,
      title: String(title || '').slice(0, 80),
      task: String(task),
      status: 'running',
      startedAt: Date.now(),
      attempts: 0,
    }
    dispatchJobs.set(id, job)
    prunedJobs()
    persistDispatch()
    dispatchDiag.started += 1

    /*
     * 失败自愈：最多再试一次（用户点单的「失败不续」）。
     *
     * 只重试一次是刻意的：dispatch 走的是「建临时会话问模型」，它失败的绝大多数
     * 原因是网络抖动 / 模型 5xx / 临时会话建不出来 —— 这些都值得再来一次。
     * 而如果第一次就失败于「任务描述本身有问题」，第二次也一样，重试三次只会
     * 让用户多等三倍时间（还记得全局那条「同一问题最多试 2 次」吗）。
     *
     * 重试前会明确告诉她，这样回传时能说「第一次没成，重试后成了」。
     */
    const runOnce = async () => {
      job.attempts += 1
      // 派到延伸端的活，真在那个目录里跑 —— 这样 DSH 才会把派生会话归进对应分组。
      const r = region
        ? await runInRegion(region, task, { timeoutMs: 600000 })
        : await askModel(task, { timeoutMs: 600000 })
      if (!r.ok) throw Object.assign(new Error(String(r.why || '后台没跑成')), { wilbotSoft: true })
      const text = String(r.text || '')
      if (!text.trim()) throw Object.assign(new Error('后台回来了但一个字都没说'), { wilbotSoft: true })
      if (region && r.sessionId) {
        job.regionId = region.id
        job.regionPath = region.path
        job.sessionId = String(r.sessionId)
        job.grouping = r.grouping || null
      }
      return text
    }

    void (async () => {
      let text = ''
      let failure = ''
      for (let i = 0; i < 2; i += 1) {
        try {
          text = await runOnce()
          failure = ''
          break
        } catch (e) {
          failure = String(e?.message || e)
          dispatchDiag.lastError = failure
          if (i === 0) {
            dispatchDiag.retried += 1
            persistDispatch()
          }
        }
      }
      try {
        if (text) {
          job.status = 'done'
          job.chars = text.length
          dispatchDiag.done += 1
          // 归组结果一起回传：用户要的是「派生会话有没有乖乖躺进那个分组」，
          // 没有的话（目录没注册 / DSH 还没补登）必须说出来，不能装作归好了。
          const regionNote =
            region && job.grouping
              ? job.grouping.inGroup
                ? `\n（这条会话已经在「${region.label || region.path}」那个分组里了。）`
                : `\n（注意：派生会话还没被 DSH 归进「${region.label || region.path}」的分组 —— ${job.grouping.why || '原因不明'}。跟用户说一声。）`
              : ''
          reportBack(agent, job, text + regionNote)
        } else {
          job.status = 'failed'
          job.why = failure || '后台没跑成'
          dispatchDiag.failed += 1
          const tries = job.attempts > 1 ? `试了 ${job.attempts} 次` : '试了一次'
          reportBack(agent, job, `这次没干成（${tries}）：${job.why}`)
        }
      } finally {
        job.endedAt = Date.now()
        persistDispatch()
      }
    })()
    return job
  }

  const disposeDispatchTool = ctx.effect(
    () =>
      registerTool({
        name: 'dispatch',
        description:
          '把一件需要动手的事派给后台去干，你自己立刻回来继续聊天。适合：改文件、跑命令、查资料、批量处理、要好几步才能做完的事。派完这一轮就结束，后台干完会把你叫回来说结果。不要用它做「随口能答」的事，也不要一次派好几件。',
        parameters: {
          task: {
            type: 'string',
            description: '派下去的完整任务描述。要写清楚背景、目标、验收标准 —— 后台看不到你们刚才的对话。',
          },
          title: {
            type: 'string',
            description: '任务的一句话标题，用于回传时提示（可省略）。',
          },
          region: {
            type: 'string',
            description:
              '（可省略）派到哪个延伸端：填延伸端的名字或目录名，比如「问题修理」。填了就真在那个目录里跑，派生会话会被 DSH 归进对应的工作区分组；不填就派到 wilbot 自己的目录。别自己另建目录。',
          },
        },
        run: async (args, exec) => {
          const task = String(args?.task || '').trim()
          if (!task) return { ok: false, text: 'task 不能为空：得说清要后台干什么。' }
          const agent = exec?.agent
          if (!agent || typeof agent.followup !== 'function') {
            return { ok: false, text: '拿不到当前会话的 agent，没法把结果送回来。' }
          }
          // 指名了延伸端就必须认出来 —— 认不出宁可报错，也不要把活悄悄派到 wilbot 目录里。
          let region = null
          const hint = String(args?.region || '').trim()
          if (hint) {
            region = findRegion(hint)
            if (!region) {
              const known = readRegionsRaw().map((r) => r.label || r.path.split(/[\\/]/).filter(Boolean).slice(-1)[0]).filter(Boolean)
              return {
                ok: false,
                text: `没有这个延伸端：${hint}。现有的是：${known.length ? known.join(' / ') : '（还没有延伸端，先在面板里加一条）'}`,
              }
            }
          }
          const job = startDispatch(agent, task, args?.title, region)
          return {
            ok: true,
            text: region
              ? `已经派到「${region.label || region.path}」去了（${job.id}）。你现在就回用户一句「好，我去弄」，不要再等结果 —— 后台干完会把你叫回来。`
              : `已经派下去了（${job.id}）。你现在就回用户一句「好，我去弄」，不要再等结果 —— 后台干完会把你叫回来。`,
          }
        },
      }),
    `${PLUGIN_NAME}: dispatch 工具`,
  )

  /* ---------------- HTTP ---------------- */

  const route = async (req, res, path) => {
    const method = String(req.method || 'GET').toUpperCase()

    /* 状态 */
    if (path === '/status' && method === 'GET') {
      const toolsSvc = lookup(ctx, 'tools')
      return sendJson(res, 200, {
        ok: true,
        data: {
          plugin: PLUGIN_NAME,
          version: readVersion(),
          dataDir,
          channels: decorateChannels(),
          // 自查用：workbench_recall 到底有没有注册成功。
          // defineTool 为 false = 拿不到 @deepseek-ai/dsh-tools；tools 为 false = 没有 tools 服务。
          recall: {
            defineTool: !!defineTool,
            tools: !!toolsSvc && typeof toolsSvc.register === 'function',
            sessionQuery: typeof lookup(ctx, 'sessionQuery')?.filterEvents === 'function',
            // 本地正文索引的自查位：sessions/docs/bytes 是当前索引规模，
            // buildMs/searchMs 是最近一次建索引/搜索的耗时（毫秒）。
            index: searchIndex.status(),
          },
          // B 档自查：草稿箱里现在有几份、B 站通道开没开。
          // 注意这里**故意不暴露任何执行入口**，只有 list。
          bili: {
            enabled: biliChannelEnabled(),
            drafts: biliChannel.listDrafts().length,
          },
          // 值班自查：开没开、今天挑了几条、有几条草稿等人确认、定时器在不在跑
          duty: {
            enabled: duty.getConfig().enabled,
            running: !!duty.getState().running,
            todayPicked: duty.getState().todayPicked,
            pending: duty.getState().pendingCount,
            nextTimes: duty.getState().nextTimes,
          },
          // 备份自查：备份目录在哪、四个文件各有几份
          backup: backup.status(),
          // 近况注入自查：上下文注册了没、装配钩子被调用过几次、缓存多大多少字。
          // 没有这块，「注入没生效」根本没法从外面判断。
          context: {
            name: 'wilbot:channels',
            order: 150,
            registered: typeof lookup(ctx, 'systemPrompt')?.context === 'function',
            assembles: digestStats.assembles,
            assembleHits: digestStats.assembleHits,
            // 装配时缓存还新鲜、直接放过几次 / 过期在后台重算了几次。
            // 提速之后这两个数就是「有没有再阻塞装配」的证据。
            skipped: digestStats.skipped,
            bgRefresh: digestStats.bgRefresh,
            lastAt: digestStats.lastAt,
            lastSid: digestStats.lastSid,
            chars: String(digestCache.text || '').length,
            ageMs: digestCache.at ? Date.now() - digestCache.at : -1,
            costMs: digestCache.costMs,
          },
          // 人格自查：开关、是不是自定义、挂到几个会话上了。
          persona: {
            enabled: readPersona().enabled,
            customOn: readPersona().customOn,
            chars: readPersona().text.length,
            attached: attachedSessions(),
            // 2026-11-16 加了这块：`attached` 一直是 0 的时候，光看它分不清是
            // 「agent 服务没拿到」还是「拿到 agent 了但 section 插不进去（duplicate）」。
            diag: personaDiag(),
          },
          // 工具自查：真正注册成功的工具名。空数组 = dsh-tools 或 tools 服务没拿到，
          // 模型那边根本看不到这些工具（2026-11-14 加，之前只能靠猜）。
          tools: registeredTools.slice(),
          // 三层架构自查：闲聊层被拿掉了哪些工具、哪些名字被宿主拒了（不存在的工具名）。
          // 只有这块能回答「她手上还剩什么」——光看人格看不出来。
          thin: {
            enabled: thinToolsOn(),
            denied: thinDiag.denied,
            failed: thinDiag.failed,
            tries: thinDiag.tries,
            lastError: thinDiag.lastError,
            // 派活记录：派了几件、成几件、最近几件的状态（面板不给入口，只在这里报）。
            jobs: {
              started: dispatchDiag.started,
              done: dispatchDiag.done,
              failed: dispatchDiag.failed,
              // 2026-11-21 加：重试过几次、重启时捡回几件被打断的活。
              // 没有这两个数就看不出来「失败自愈到底有没有在干活」。
              retried: dispatchDiag.retried,
              recovered: dispatchDiag.recovered,
              lastError: dispatchDiag.lastError,
              running: [...dispatchJobs.values()].filter((j) => j.status === 'running').length,
              interrupted: [...dispatchJobs.values()].filter((j) => j.status === 'interrupted').length,
            },
          },
          // 每日蒸馏自查：今天蒸过没、攒了几天、最近一天是哪天。
          daily: daily.status(),
          // 自动整理自查：跑过几轮、整理了几个、最近一轮是什么。
          // 2026-12-04 加。为什么要有它：插件对外端点是 401 的（requestRejection），
          // 本机脚本打不了 /status，所以「自动整理到底跑没跑」只能靠这个字段
          // 加上 plugins-data\wilbot\dream-sweep.log 一起看。
          dreamSweep: dreamSweep.status(),
          // 记忆时间线自查（2026-12-04 计划第 5 步）：读了几次库、推出了几条改口关系。
          // 本机端点 401 打不了，这个字段 + /memory/timeline 一起用。
          memoryTime: memoryTime ? memoryTime.status() : { hasSqlite: false, why: '没起来' },
          // 记忆自查：这台机器有没有记忆插件（决定近况里注入哪一版「记忆」段）。
          // 2026-11-28 加：用户问「别人下载了要是没装记忆插件怎么办」，靠这个一眼看出来。
          memory: {
            tools: memoryToolNames(),
            has: hasMemoryTools(),
            // 用户 2026-11-28：「检测到有其他记忆插件，也可以使用记忆」。
            // 所以这里报的不是"有没有记忆插件"，而是"没指定名字时我会叫哪个工具"。
            caps: memoryTools().write || '',
            note: hasMemoryTools()
              ? `有记忆插件（写=${memoryTools().write || '无'} 查=${memoryTools().search || '无'} 改=${memoryTools().update || '无'}），近况里会按真实工具名给纪律`
              : '没有记忆插件，近况里只会告诉她「你现在没有跨会话记忆，别乱答应」',
          },
        },
      })
    }

    /* 预览《工作台近况》——面板上「看看它知道什么」用，也是自查注入内容的最快手段 */
    if (path === '/workbench/brief' && method === 'GET') {
      const state = readSession()
      const text = await buildBrief(state, await resolveCwd(state))
      return sendJson(res, 200, { ok: true, data: { text } })
    }

    /* 手动检索工作台历史（与 workbench_recall 工具同一个实现） */
    if (path === '/workbench/recall' && method === 'POST') {
      const body = await readJsonBody(req)
      const result = await recall(body?.keyword, body?.limit)
      return sendJson(res, result.ok ? 200 : 400, { ok: result.ok, data: result, why: result.ok ? undefined : result.text })
    }

    /*
     * 后台派活的自查口。
     *
     * 正常路径是模型自己调 dispatch 工具；这两个端点是给「验证它真的能跑」用的 ——
     * 没有它们就只能靠跟她说一句话去试，出问题时分不清是模型没调工具还是链路断了。
     * GET 看派过什么，POST 手动派一件（走的是和工具完全相同的 startDispatch）。
     */
    if (path === '/dispatch' && method === 'GET') {
      const id = new URL(String(req.url || ''), 'http://127.0.0.1').searchParams.get('id')
      if (id) {
        const job = dispatchJobs.get(id)
        if (!job) return sendJson(res, 404, { ok: false, why: `没有这件活：${id}` })
        return sendJson(res, 200, { ok: true, data: job })
      }
      const jobs = [...dispatchJobs.values()].sort((a, b) => b.startedAt - a.startedAt)
      return sendJson(res, 200, { ok: true, data: { count: jobs.length, jobs, diag: dispatchDiag } })
    }

    /*
     * 重试一件失败的活（2026-11-21 加）。
     * 自动重试只做一次，剩下的交给用户点 —— 有些活失败是因为「任务本身写得不对」，
     * 盲目重试十次只是让他多等十倍时间，还会刷屏。
     */
    if (path === '/dispatch/retry' && method === 'POST') {
      const body = await readJsonBody(req)
      const id = String(body?.id || '').trim()
      const old = dispatchJobs.get(id)
      if (!old) return sendJson(res, 404, { ok: false, why: `没有这件活：${id}` })
      if (old.status === 'running') return sendJson(res, 409, { ok: false, why: '这件还在跑，别重派' })
      const state = readSession()
      const mainId = String(state.mainSessionId || '')
      const agentsSvc = lookup(ctx, 'agents')
      let agent = null
      try {
        agent = mainId && agentsSvc && typeof agentsSvc.get === 'function' ? agentsSvc.get(mainId) : null
      } catch {}
      if (!agent || typeof agent.followup !== 'function') {
        return sendJson(res, 409, { ok: false, why: `常驻会话没有活着的 agent（${mainId || '还没登记'}），先打开 wilbot 面板说一句话把它唤醒` })
      }
      const job = startDispatch(agent, old.task, old.title)
      return sendJson(res, 200, { ok: true, data: job })
    }

    /* 每日蒸馏：手动补蒸一次（跨天没活动过、或想立刻看到效果时用） */
    if (path === '/daily' && method === 'GET') {
      return sendJson(res, 200, { ok: true, data: { ...daily.status(), recent: daily.recent(3) } })
    }

    if (path === '/daily/run' && method === 'POST') {
      const r = await maybeDistillDaily()
      if (r && !r.skipped) void ensureDigest({ maxAgeMs: 0, timeoutMs: 6000 }).catch(() => {})
      return sendJson(res, r?.ok === false ? 400 : 200, { ok: r?.ok !== false, data: { ...r, status: daily.status() } })
    }

    if (path === '/dispatch' && method === 'POST') {
      const body = await readJsonBody(req)
      const task = String(body?.task || '').trim()
      if (!task) return sendJson(res, 400, { ok: false, why: 'task 不能为空' })
      const state = readSession()
      const mainId = String(state.mainSessionId || '')
      const agentsSvc = lookup(ctx, 'agents')
      let agent = null
      try {
        agent = mainId && agentsSvc && typeof agentsSvc.get === 'function' ? agentsSvc.get(mainId) : null
      } catch {}
      if (!agent || typeof agent.followup !== 'function') {
        return sendJson(res, 409, {
          ok: false,
          why: `常驻会话没有活着的 agent（${mainId || '还没登记'}），先打开 wilbot 面板说一句话把它唤醒`,
        })
      }
      const job = startDispatch(agent, task, body?.title)
      return sendJson(res, 200, { ok: true, data: job })
    }

    /* 通道 */
    if (path === '/channels' && method === 'GET') {
      return sendJson(res, 200, { ok: true, data: { channels: decorateChannels() } })
    }

    if (path === '/channels/toggle' && method === 'POST') {
      const body = await readJsonBody(req)
      const id = String(body?.id ?? '')
      if (!BUILTIN_CHANNELS.some((c) => c.id === id)) {
        return sendJson(res, 404, { ok: false, why: `未知通道：${id || '（空）'}` })
      }
      const enabled = !!body?.enabled
      const channels = readChannels().map((c) => (c.id === id ? { ...c, enabled } : c))
      writeChannels(channels)

      // QQ 不是「改个开关就算」：还要真的去连 SnowLuma / 断开。
      // 打开时不 await：它会先尝试自动拉起 SnowLuma 再等端口（最多 30 秒），
      // 卡在这里会让面板转半分钟。改成后台连，界面靠 5 秒轮询看状态变化。
      if (id === 'qq') {
        if (enabled) {
          void qqChannel.start().catch((e) => {
            try {
              ctx.logger?.warn?.(`[${PLUGIN_NAME}][qq] 连接失败：${String(e?.message || e)}`)
            } catch {}
          })
        } else {
          qqChannel.stop()
        }
      }

      // B 站：开关就是「要不要去碰这个账号」。打开时立刻验一次登录态，
      // 验不过就保持 error 状态，并在 note 里说清楚为什么。
      if (id === 'bili') {
        if (enabled) {
          void refreshBiliProbe({ force: true }).catch(() => {})
        } else {
          biliLogs.length = 0
        }
      }
      return sendJson(res, 200, { ok: true, data: { channels: decorateChannels() } })
    }

    /* QQ 通道自检：主动给 owner 发一条，验证「发」这一半 */
    if (path === '/channels/qq/selftest' && method === 'POST') {
      const body = await readJsonBody(req)
      const result = await qqChannel.selfTest(body?.text)
      return sendJson(res, result.ok ? 200 : 400, { ok: result.ok, data: result, why: result.ok ? undefined : result.why })
    }

    /* QQ 通道诊断：不启动也能看清「卡在哪一层」 */
    if (path === '/channels/qq/diagnose' && method === 'GET') {
      const found = await discoverEndpoint({ homeDir: snowlumaHome })
      return sendJson(res, 200, {
        ok: true,
        data: {
          snowlumaHome: snowlumaHome,
          allowPrivate,
          endpoints: found.tried ?? [],
          ok: found.ok,
          why: found.ok ? '' : found.why,
          self: found.ok ? { uin: found.endpoint.uin, nickname: String(found.self?.nickname || '') } : null,
          live: qqChannel.status(),
        },
      })
    }

    /* 手动把 SnowLuma 拉起来（面板「诊断」旁边那个按钮用；开关本身已经会自动拉一次） */
    if (path === '/channels/qq/launch' && method === 'POST') {
      const launched = await qqChannel.launchSnowLuma()
      return sendJson(res, launched.launched ? 200 : 400, {
        ok: launched.launched,
        data: launched,
        why: launched.launched ? undefined : launched.why,
      })
    }

    /* B 站：验登录态（面板打开时先跑一次，好让状态灯有颜色） */
    if (path === '/channels/bili/probe' && method === 'GET') {
      // route 只拿到 path，拿不到 URL 对象；force 走 query 的话得重新解析一次
      const force = /[?&]force=1(&|$)/.test(String(req.url || ''))
      const v = await refreshBiliProbe({ force })
      return sendJson(res, 200, { ok: true, data: v })
    }

    /* B 站：粘一个 BV 号/链接，回标题·UP·时长·播放·热评（A 档的全部能力） */
    if (path === '/channels/bili/look' && method === 'POST') {
      const body = await readJsonBody(req)
      const input = String(body?.input ?? body?.bv ?? '').trim()
      if (!input) return sendJson(res, 400, { ok: false, why: '先粘一个 BV 号或视频链接' })
      const want = Math.min(Math.max(Number(body?.want) || 5, 1), 20)
      try {
        const v = await biliChannel.look(input, { want, force: !!body?.force })
        // look() 认不出输入时是「返回 {ok:false, why}」而不是抛异常，
        // 所以这里必须先看 ok 再取 video——否则会炸成 TypeError: reading 'bvid'。
        if (v?.ok !== true) {
          const why = String(v?.why || '没查出来')
          biliPush(`查失败：${why}`)
          return sendJson(res, 400, { ok: false, why })
        }
        biliPush(`看 ${v.video.bvid}：${v.video.title.slice(0, 40)}`)
        return sendJson(res, 200, { ok: true, data: v })
      } catch (e) {
        const why = String((e && e.message) || e)
        biliPush(`查失败：${why}`)
        return sendJson(res, 400, { ok: false, why })
      }
    }

    /* ================= B 站 B 档：写操作（草稿两段式） =================
     * 安全模型：这四个端点里只有 commit 会真的动 B 站账号，
     * 而 commit 必须先拿到 draftId —— 草稿只能由 /bili/draft 生成。
     * 也就是说「我」最多只能替你起草，落笔必须你在面板上点确认。
     */
    if (path === '/channels/bili/draft' && method === 'POST') {
      const body = await readJsonBody(req)
      const kind = String(body?.kind || '').trim()
      try {
        const r = await biliChannel.createDraft(kind, {
          target: body?.target ?? body?.input,
          message: body?.message,
          rpid: body?.rpid,
          undo: body?.undo,
          multiply: body?.multiply,
          selectLike: body?.selectLike,
        })
        if (r?.ok !== true) return sendJson(res, 400, { ok: false, why: String(r?.why || '生成草稿失败') })
        return sendJson(res, 200, { ok: true, data: r })
      } catch (e) {
        const why = String((e && e.message) || e)
        biliPush(`生成草稿失败：${why}`)
        return sendJson(res, 400, { ok: false, why })
      }
    }

    if (path === '/channels/bili/drafts' && method === 'GET') {
      return sendJson(res, 200, { ok: true, data: { drafts: biliChannel.listDrafts() } })
    }

    if (path === '/channels/bili/cancel' && method === 'POST') {
      const body = await readJsonBody(req)
      const r = biliChannel.cancelDraft(body?.id)
      return sendJson(res, r.ok ? 200 : 404, { ok: r.ok, data: { cancelled: r.ok }, why: r.why })
    }

    if (path === '/channels/bili/commit' && method === 'POST') {
      const body = await readJsonBody(req)
      const id = String(body?.id || '').trim()
      if (!id) return sendJson(res, 400, { ok: false, why: '缺少草稿 id' })
      try {
        const r = await biliChannel.commitDraft(id)
        if (r?.ok !== true) {
          biliPush(`执行草稿失败：${String(r?.why || '')}`)
          return sendJson(res, 400, { ok: false, why: String(r?.why || '执行失败') })
        }
        // 评论发完必须回查一次：B 站对「接口回了成功、但评论进了审核队列」的新号
        // 是 state=17，只有本人看得见、其他人甚至搜不到。2026-11-12 用户就在
        // 「确定可以在评论区发送消息吗，怎么我在评论区没找到」上撞过一次，
        // 当时面板只写了「已执行：comment」，等于骗人。
        let check = null
        if (r.done === 'comment' && r.aid && r.rpid) {
          await new Promise((r2) => {
            const t = setTimeout(r2, 2000)
            if (t && typeof t.unref === 'function') t.unref()
          })
          try {
            check = await biliChannel.checkCommentVisible({ aid: r.aid, rpid: r.rpid })
          } catch {
            check = null
          }
        }
        biliPush(
          !check
            ? `已执行：${r.done}${r.bvid ? ` ${r.bvid}` : ''}`
            : check.visible
              ? `评论已发出并确认公开可见：${r.bvid} rpid=${r.rpid}`
              : `评论已提交，但${check.state ? ` state=${check.state}（审核中，只有你自己看得见）` : '在评论区没查到'}`,
        )
        return sendJson(res, 200, { ok: true, data: { ...r, check } })
      } catch (e) {
        const why = String((e && e.message) || e)
        biliPush(`执行草稿失败：${why}`)
        return sendJson(res, 400, { ok: false, why })
      }
    }

    /* ---------------- B 站值班 ---------------- */

    if (path === '/duty' && method === 'GET') {
      return sendJson(res, 200, {
        ok: true,
        data: {
          ...duty.getState(),
          logs: dutyLogs.slice(-20),
          channel: biliChannelEnabled(),
          // 面板的「用哪个模型」要下拉列出他现在真正能选的模型 —— 和聊天输入框旁边
          // 那个选择器同一份数据（ctx.llm.listProviders/listModels/resolveModelInfo）。
          // 读不到就回 null，界面退回手填。
          catalog: await readModelCatalog(),
          backup: backup.status(),
        },
      })
    }

    if (path === '/duty/config' && method === 'POST') {
      const body = await readJsonBody(req)
      try {
        const next = duty.setConfig(body || {})
        dutyPush(`设置已更新（${next.enabled ? '已开启' : '已关闭'}）`)
        return sendJson(res, 200, { ok: true, data: duty.getState() })
      } catch (e) {
        return sendJson(res, 400, { ok: false, why: String((e && e.message) || e) })
      }
    }

    if (path === '/duty/run' && method === 'POST') {
      if (!biliChannelEnabled()) {
        return sendJson(res, 409, { ok: false, why: 'B 站通道是关着的。先在「对外 → B 站」把开关打开。' })
      }
      const r = await dutyRun({ reason: 'manual' })
      return sendJson(res, r?.ok ? 200 : 400, { ok: r?.ok === true, data: r, why: r?.why })
    }

    if (path === '/duty/draft/discard' && method === 'POST') {
      const body = await readJsonBody(req)
      const r = duty.discardDraft(String(body?.id || ''))
      return sendJson(res, r.ok ? 200 : 404, { ok: r.ok, data: { discarded: r.ok }, why: r.why })
    }

    /**
     * 用户点「确认发出去」才走到这里。
     *
     * 这是整条链路里**唯一**会往 B 站写东西的地方，所以顺序是死规矩：
     * 1. 只用草稿池里存着的 bvid + 正文，绝不接受前端改正文（防止「确认的是 A、发出去的是 B」）
     * 2. 真发
     * 3. **发完必须回查**——B 站会先审后发，接口回 0 不代表别人看得见
     * 4. 把回查结果原样带回去，界面照实显示，不许把「审核中」说成「已发布」
     */
    if (path === '/duty/comment' && method === 'POST') {
      if (!biliChannelEnabled()) {
        return sendJson(res, 409, { ok: false, why: 'B 站通道是关着的。先在「对外 → B 站」把开关打开。' })
      }
      const body = await readJsonBody(req)
      const id = String(body?.id || '').trim()
      const draft = (duty.getState().pending || []).find((d) => d.id === id)
      if (!draft) return sendJson(res, 404, { ok: false, why: `没有这条待发草稿：${id || '（空）'}` })

      try {
        const made = await biliChannel.createDraft('comment', { target: draft.bvid, message: draft.text })
        if (made?.ok !== true) {
          duty.markCommentFailed(id, String(made?.why || '起草失败'))
          return sendJson(res, 400, { ok: false, why: String(made?.why || '起草失败') })
        }
        const sent = await biliChannel.commitDraft(made.draft.id)
        if (sent?.ok !== true) {
          const why = String(sent?.why || '发送失败')
          duty.markCommentFailed(id, why)
          biliPush(`评论没发出去：${draft.bvid} ${why}`)
          return sendJson(res, 400, { ok: false, why })
        }
        const rpid = sent.rpid || (sent.data && sent.data.rpid) || 0
        // 回查：等两秒再查，给 B 站的后台处理一点时间（实测立刻查偶尔查不到自己的新评论）
        await new Promise((r) => {
          const t = setTimeout(r, 2000)
          if (t && typeof t.unref === 'function') t.unref()
        })
        const check = await biliChannel.checkCommentVisible({ aid: sent.aid, rpid })
        duty.markCommentDone(id, check)
        biliPush(
          check?.visible
            ? `评论已发出并确认公开可见：${draft.bvid} rpid=${rpid}`
            : `评论已提交，但${check?.state ? ` state=${check.state}（审核中，只有你自己看得见）` : '在评论区没查到'}`,
        )
        return sendJson(res, 200, { ok: true, data: { ...sent, rpid, check } })
      } catch (e) {
        const why = String((e && e.message) || e)
        duty.markCommentFailed(id, why)
        biliPush(`评论没发出去：${draft.bvid} ${why}`)
        return sendJson(res, 400, { ok: false, why })
      }
    }

    /** 发私信。收件人只认配置里那个 uid（空 = 不发），不接受前端临时指定一个陌生人。 */
    if (path === '/duty/dm' && method === 'POST') {
      if (!biliChannelEnabled()) {
        return sendJson(res, 409, { ok: false, why: 'B 站通道是关着的。先在「对外 → B 站」把开关打开。' })
      }
      const cfg = duty.getConfig()
      const uid = String(cfg.dmUid || '').trim()
      if (!uid) return sendJson(res, 400, { ok: false, why: '还没填私信收件人 uid。先在设置里填上，空着就不发。' })
      const body = await readJsonBody(req)
      const text = String(body?.text || '').trim()
      if (!text) return sendJson(res, 400, { ok: false, why: '私信内容是空的' })
      try {
        const r = await biliChannel.sendDm({ toUid: uid, text })
        if (r?.ok === true) {
          duty.markDmDone()
          biliPush(`私信已送达 uid=${uid}（msg_key=${r.msgKey || '?'}）`)
        } else {
          biliPush(`私信没送到 uid=${uid}：${r?.why || ''}`)
        }
        return sendJson(res, r?.ok ? 200 : 400, { ok: r?.ok === true, data: r, why: r?.why })
      } catch (e) {
        return sendJson(res, 400, { ok: false, why: String((e && e.message) || e) })
      }
    }

    /* ---------------- 数据备份（用户 2026-11-13 点单） ---------------- */

    // 概览：备份目录在哪、四个文件各留了几份、最近一次什么时候
    if (path === '/backup' && method === 'GET') {
      return sendJson(res, 200, { ok: true, data: { ...backup.status(), logs: backupLogs.slice(-10) } })
    }

    // 某个文件的历史版本（给「还原」列表用）
    if (path === '/backup/list' && method === 'GET') {
      const base = String(new URL(String(req.url || ''), 'http://127.0.0.1').searchParams.get('name') || '')
      return sendJson(res, 200, { ok: true, data: { name: base, items: backup.list(base) } })
    }

    /**
     * 从某份备份还原。
     *
     * 只有这一个入口会覆盖数据文件，所以三道闸：
     *   1. 文件名必须匹配 `名字.日期-时间(-序号).json`，且名字在白名单里
     *      （channels / state / duty / duty-state，其余一律拒绝）
     *   2. 备份必须在 backups/ 目录里（`lib/backup.js` 里再校验一次真实路径）
     *   3. 还原前先把当前状态也存一份——还原本身也可能是错的
     */
    if (path === '/backup/restore' && method === 'POST') {
      const body = await readJsonBody(req)
      const r = backup.restore(String(body?.name || ''))
      if (r.ok) {
        backupLogs.push({ time: Date.now(), text: `已还原 ${r.name} → ${r.target}` })
        while (backupLogs.length > 20) backupLogs.shift()
      }
      return sendJson(res, r.ok ? 200 : 400, { ok: r.ok === true, data: r, why: r.why })
    }

    /* ---------------- 人格（用户 2026-11-16 点单） ---------------- */

    // 读当前人格设置。customOn 用来让界面区分「你自己写过」和「还在用内置那段」。
    if (path === '/persona' && method === 'GET') {
      const p = readPersona()
      return sendJson(res, 200, {
        ok: true,
        data: {
          enabled: p.enabled,
          custom: p.custom,
          customOn: p.customOn,
          text: p.text,
          builtin: BUILTIN_PERSONA,
          maxChars: PERSONA_MAX_CHARS,
          // 挂到几个会话上了 —— 没挂上的话改了人格也看不出变化，得能自查。
          attached: attachedSessions(),
        },
      })
    }

    /**
     * 改人格。
     *
     * body: `{ enabled?: boolean, text?: string, reset?: boolean }`
     *   - reset:true 清掉自定义正文，退回内置那段
     *   - text 只有在显式给了才改（不带 text 的请求只动开关，不会把正文冲掉）
     *
     * 写完之后要把已经挂着的会话重新评估一遍：开关从开→关要**摘掉** section，
     * 从关→开要**补挂**上，正文变了则不用动（section.text 是函数，下次装配自动读新值）。
     */
    if (path === '/persona' && method === 'POST') {
      const body = await readJsonBody(req)
      const cur = readPersona()
      const next = {
        enabled: body && 'enabled' in body ? body.enabled !== false : cur.enabled,
        text: cur.custom,
      }
      if (body?.reset === true) next.text = ''
      else if (typeof body?.text === 'string') next.text = body.text.slice(0, PERSONA_MAX_CHARS)
      const wasEnabled = cur.enabled
      writePersona(next)
      const now = readPersona()
      /*
       * 开关动了才需要动 section 结构；只改正文时留着，下次装配自然生效
       * （section.text 是函数，每次装配现读）。
       *
       * ⚠️ 2026-11-16 踩过：以前判断 `wasEnabled !== now.enabled`，但如果插件重载后
       * 一次都没挂上（attached:0），关→开时 wasEnabled 和 now.enabled 都是 true，
       * 分支不进去 → 「明明点了开，却没有任何 section 被挂回去」。
       * 现在改成 **每次 POST 都按当前状态对齐一遍**：开着就确保每个 live agent 都挂上
       * （registerPersona 内部先卸再挂，重复调用无害），关着就把所有注册摘掉。
       */
      if (now.enabled) applyPersonaToLive()
      else detachPersonaFromLive()
      return sendJson(res, 200, {
        ok: true,
        data: {
          enabled: now.enabled,
          custom: now.custom,
          customOn: now.customOn,
          text: now.text,
          builtin: BUILTIN_PERSONA,
          maxChars: PERSONA_MAX_CHARS,
          attached: attachedSessions(),
        },
      })
    }

    // 会话 / 话题登记
    if (path === '/session' && method === 'GET') {
      return sendJson(res, 200, {
        ok: true,
        // bootstrap 让面板能显示「首次装好时自动建了什么」（工作目录 / 记忆联接）。
        // 用户装完就该看得见系统替他做了什么，而不是只有一句「能用」。
        // hiddenSessionIds 给客户端注入 CSS 用：原生侧栏不该画出 wilbot 的话题。
        data: {
          ...readSession(),
          home: resolveHome(),
          avatars: readAvatars(),
          backdrop: readBackdrop(),
          hiddenSessionIds: readHiddenSessionIds(),
          bootstrap: bootstrapReport,
        },
      })
    }

    /* ---------------- 头像（用户 2026-11-15 点单） ---------------- */

    // 当前用的是哪张（自定义/自动生成），不含像素 —— 前端拿到这个决定要不要拉图。
    if (path === '/avatar' && method === 'GET') {
      return sendJson(res, 200, { ok: true, data: { avatars: readAvatars() } })
    }

    /**
     * 上传头像。
     *
     * body: `{ kind: 'user'|'assistant', dataUrl: 'data:image/png;base64,...' }`
     *
     * 三道闸：
     *   1. kind 必须在白名单里（只有这两张，不接受任意文件名）
     *   2. dataUrl 必须真的是 `data:image/(png|jpeg|webp|gif);base64,` 开头
     *   3. 解码后不能超过 2MB
     * 写盘顺序：先写 .img，再写 .json —— 反过来的话中途失败会留下「有元信息没图」，
     * 读的时候 readAvatarMeta 会判 existsSync 返回 null，图上不去但也删不掉，很别扭。
     */
    if (path === '/avatar' && method === 'POST') {
      // 放宽到 4MB：2MB 图 base64 后约 2.7MB，留点余量给 JSON 外壳。
      const body = await readJsonBody(req, 4 * 1024 * 1024)
      const kind = String(body?.kind || '').trim()
      if (!AVATAR_KINDS.has(kind)) {
        return sendJson(res, 400, { ok: false, why: `不认识的头像类型：${kind || '（空）'}（只支持 user / assistant）` })
      }
      const raw = String(body?.dataUrl || '')
      const m = /^data:([a-z]+\/[a-z0-9.+-]+);base64,/i.exec(raw)
      if (!m) {
        return sendJson(res, 400, { ok: false, why: '图的数据格式不对（要 data:image/...;base64,xxx）' })
      }
      const mime = m[1].toLowerCase()
      const ext = AVATAR_MIME[mime]
      if (!ext) {
        return sendJson(res, 400, { ok: false, why: `这个格式不支持：${mime}（只收 png / jpeg / webp / gif）` })
      }
      let buf
      try {
        buf = Buffer.from(raw.slice(m[0].length), 'base64')
      } catch {
        return sendJson(res, 400, { ok: false, why: 'base64 解码失败，图可能传坏了' })
      }
      if (!buf || buf.length < 64) {
        return sendJson(res, 400, { ok: false, why: '这张图太小了（几乎没内容），换一张吧' })
      }
      if (buf.length > AVATAR_MAX_BYTES) {
        const mb = (n) => (n / 1024 / 1024).toFixed(1)
        return sendJson(res, 400, {
          ok: false,
          why: `这张图 ${mb(buf.length)}MB，超过 ${mb(AVATAR_MAX_BYTES)}MB 上限。先裁小一点再传。`,
        })
      }
      try {
        mkdirSync(avatarDir, { recursive: true })
        writeFileSync(avatarFileOf(kind), buf)
        writeFileSync(
          avatarMetaOf(kind),
          JSON.stringify({ mime, ext, bytes: buf.length, updatedAt: Date.now() }, null, 2),
          'utf8',
        )
      } catch (e) {
        return sendJson(res, 500, { ok: false, why: `存图失败：${String(e?.message || e)}` })
      }
      return sendJson(res, 200, { ok: true, data: { avatars: readAvatars() } })
    }

    // 删掉自定义头像，退回自动生成的那个。
    if (path === '/avatar' && method === 'DELETE') {
      const kind = String(new URL(String(req.url || ''), 'http://127.0.0.1').searchParams.get('kind') || '')
      if (!AVATAR_KINDS.has(kind)) {
        return sendJson(res, 400, { ok: false, why: `不认识的头像类型：${kind || '（空）'}` })
      }
      for (const f of [avatarFileOf(kind), avatarMetaOf(kind)]) {
        try {
          if (existsSync(f)) unlinkSync(f)
        } catch {}
      }
      return sendJson(res, 200, { ok: true, data: { avatars: readAvatars() } })
    }

    /**
     * 取头像像素。
     *
     * 走 <img src="/wilbot/api/avatar/raw?kind=user&v=1699999999"> 直连，
     * 不用 base64 内联 —— 内联的话每张头像会跟着 /session 的 JSON 反复传，
     * 而它只在设置里改一次。`v` 是缓存破坏参数（换图后 URL 变，浏览器不会拿旧图）。
     */
    if (path === '/avatar/raw' && method === 'GET') {
      const kind = String(new URL(String(req.url || ''), 'http://127.0.0.1').searchParams.get('kind') || '')
      if (!AVATAR_KINDS.has(kind)) return sendJson(res, 400, { ok: false, why: 'kind 不对' })
      const meta = readAvatarMeta(kind)
      if (!meta) return sendJson(res, 404, { ok: false, why: '这张头像还没设置' })
      let buf
      try {
        buf = readFileSync(avatarFileOf(kind))
      } catch {
        return sendJson(res, 404, { ok: false, why: '头像文件读不出来' })
      }
      res.writeHead(200, {
        'content-type': meta.mime || 'image/png',
        // 强缓存一年：URL 里带 v 参数，换图会换 URL，所以这里可以放心长缓存。
        'cache-control': 'private, max-age=31536000, immutable',
        'content-length': buf.length,
      })
      res.end(buf)
      return undefined
    }

    if (path === '/home' && method === 'GET') {
      return sendJson(res, 200, { ok: true, data: { home: resolveHome() } })
    }

    /* ---- 表情包图库（用户 2026-11-28 点单） ---- */

    if (path === '/stickers' && method === 'GET') {
      return sendJson(res, 200, { ok: true, data: readStickers() })
    }

    /**
     * 导入一张图到「我的」。
     *
     * body: `{ dataUrl: 'data:image/png;base64,...', name?: '猫猫搓手' }`
     *
     * 四道闸和头像一模一样：格式白名单 / 64B~2MB / 数量上限 / id 自己生成。
     * 顺序：先写图，再写索引 —— 反过来的话中途失败会留下「索引里有、图没有」，
     * 而 readMineIndex 会把这种条目直接滤掉，等于白占一个位置。
     */
    if (path === '/stickers' && method === 'POST') {
      // 必须放宽到 4MB：2MB 图 base64 后约 2.7MB，默认 256KB 闸会把 body 静默丢成 {}。
      const body = await readJsonBody(req, 4 * 1024 * 1024)
      if (Number(body?.__probe) === 1) {
        // 只读探针：让 Host 立刻回一份当前索引，用来确认 json 没写坏。
        return sendJson(res, 200, { ok: true, data: readStickers() })
      }
      const raw = String(body?.dataUrl || '')
      const m = /^data:([a-z]+\/[a-z0-9.+-]+);base64,/i.exec(raw)
      if (!m) {
        return sendJson(res, 400, { ok: false, why: '图的数据格式不对（要 data:image/...;base64,xxx）' })
      }
      const mime = m[1].toLowerCase()
      const ext = STICKER_MIME[mime]
      if (!ext) {
        return sendJson(res, 400, { ok: false, why: `这个格式不支持：${mime}（只收 png / jpeg / webp / gif）` })
      }
      let buf
      try {
        buf = Buffer.from(raw.slice(m[0].length), 'base64')
      } catch {
        return sendJson(res, 400, { ok: false, why: 'base64 解码失败，图可能传坏了' })
      }
      if (!buf || buf.length < 64) {
        return sendJson(res, 400, { ok: false, why: '这张图太小了（几乎没内容），换一张吧' })
      }
      if (buf.length > STICKER_MAX_BYTES) {
        const mb = (n) => (n / 1024 / 1024).toFixed(1)
        return sendJson(res, 400, {
          ok: false,
          why: `这张图 ${mb(buf.length)}MB，超过 ${mb(STICKER_MAX_BYTES)}MB 上限。先压小一点再传。`,
        })
      }
      const index = readMineIndex()
      if (index.items.length >= STICKER_MAX_COUNT) {
        return sendJson(res, 400, { ok: false, why: `最多存 ${STICKER_MAX_COUNT} 张，先删几张再导` })
      }
      // id 自己生成，不接受前端传 —— 前端给的 id 无法校验来源，等于开了个任意文件名口子。
      const id = `stk-${randomBytes(4).toString('hex').slice(0, 6)}`
      const file = `${id}.${ext}`
      try {
        mkdirSync(stickerDir, { recursive: true })
        writeFileSync(join(stickerDir, file), buf)
        index.items.push({
          id,
          file,
          name: String(body?.name || '').trim().slice(0, 40),
          addedAt: Date.now(),
        })
        writeMineIndex(index.items)
      } catch (e) {
        return sendJson(res, 500, { ok: false, why: `存图失败：${String(e?.message || e)}` })
      }
      return sendJson(res, 200, { ok: true, data: readStickers() })
    }

    if (path === '/stickers' && method === 'DELETE') {
      const id = String(new URL(String(req.url || ''), 'http://127.0.0.1').searchParams.get('id') || '')
      if (!/^stk-[a-z0-9]{6}$/.test(id)) {
        return sendJson(res, 400, { ok: false, why: '这张表情的编号不对' })
      }
      const index = readMineIndex()
      const hit = index.items.find((it) => it.id === id)
      if (!hit) return sendJson(res, 404, { ok: false, why: '没有这张表情（可能已经删了）' })
      try {
        const target = join(stickerDir, hit.file)
        // 双保险：索引里的 file 已经过正则校验，这里再确认解析结果还在目录内。
        if (resolve(target).startsWith(resolve(stickerDir) + sep) && existsSync(target)) unlinkSync(target)
      } catch {}
      writeMineIndex(index.items.filter((it) => it.id !== id))
      return sendJson(res, 200, { ok: true, data: readStickers() })
    }

    /**
     * 取表情像素。两种入口，各自独立做路径校验：
     *   · `?id=stk-xxxxxx`  → 我的（按索引查文件名，不拼前端给的字符串）
     *   · `?builtin=xxx.png` → 内置（文件名必须过正则，且 resolve 后还在内置目录里）
     *
     * 和头像一样走 <img> 直连，不内联 base64：表情网格一次要渲 30+ 张，
     * 内联会把 /session 的 JSON 撑到几 MB。
     */
    if (path === '/stickers/raw' && method === 'GET') {
      const params = new URL(String(req.url || ''), 'http://127.0.0.1').searchParams
      const id = String(params.get('id') || '')
      const builtin = String(params.get('builtin') || '')
      let full = ''
      let mime = ''
      if (id) {
        if (!/^stk-[a-z0-9]{6}$/.test(id)) return sendJson(res, 400, { ok: false, why: 'id 不对' })
        const hit = readMineIndex().items.find((it) => it.id === id)
        if (!hit) return sendJson(res, 404, { ok: false, why: '没有这张表情' })
        full = join(stickerDir, hit.file)
        const ext = (hit.file.split('.').pop() || '').toLowerCase()
        mime = STICKER_MIME_BY_EXT[ext] || 'image/webp'
      } else if (builtin) {
        if (!/^[a-z0-9][a-z0-9._-]*\.(png|jpg|jpeg|webp|gif)$/i.test(builtin)) {
          return sendJson(res, 400, { ok: false, why: '文件名不对' })
        }
        const target = join(builtinStickerDir, builtin)
        if (!resolve(target).startsWith(resolve(builtinStickerDir) + sep)) {
          return sendJson(res, 400, { ok: false, why: '文件名不对' })
        }
        full = target
        const ext = (builtin.split('.').pop() || '').toLowerCase()
        mime = STICKER_MIME_BY_EXT[ext] || 'image/webp'
      } else {
        return sendJson(res, 400, { ok: false, why: '要给 id 或 builtin' })
      }
      if (!existsSync(full)) return sendJson(res, 404, { ok: false, why: '图文件不在了' })
      let buf
      try {
        buf = readFileSync(full)
      } catch {
        return sendJson(res, 404, { ok: false, why: '图读不出来' })
      }
      res.writeHead(200, {
        'content-type': mime,
        // 内置图随插件包发布，内容不会变 → 可以长缓存；
        // 我的图 id 是随机生成的、删了不会复用，也能长缓存。
        'cache-control': 'private, max-age=31536000, immutable',
        'content-length': buf.length,
      })
      res.end(buf)
      return undefined
    }

    /* ---- 延伸端（用户 2026-12-02 点单） ---- */

    if (path === '/regions' && method === 'GET') {
      return sendJson(res, 200, {
        ok: true,
        data: { items: await listRegions(), candidates: await regionCandidates() },
      })
    }

    /*
     * 加一条延伸端。默认顺手把这个目录注册成 DSH 工作区 —— 只有注册了，
     * dsh-session-manager 才会在 session/created 时把派生会话归进那个分组。
     * createWorkspace: false 就只登记、不碰侧栏（适合「只是想在派活时提到它」）。
     */
    if (path === '/regions' && method === 'POST') {
      const body = await readJsonBody(req)
      const rawPath = String(body?.path || '').trim()
      const dir = await canonicalDir(rawPath)
      if (!dir) {
        return sendJson(res, 400, { ok: false, why: `这个目录不存在或不是目录：${rawPath || '（空）'}` })
      }
      const items = readRegionsRaw()
      if (items.some((it) => it.path === dir)) {
        return sendJson(res, 400, { ok: false, why: '这个目录已经是一条延伸端了' })
      }
      let createdWorkspace = false
      let workspaceId = ''
      if (body?.createWorkspace !== false) {
        try {
          const registry = lookup(ctx, 'workspaceRegistry')
          if (registry && typeof registry.create === 'function') {
            const before = typeof registry.resolveByPath === 'function' ? await registry.resolveByPath(dir) : null
            const entity = await registry.create(dir, String(body?.label || '').trim() || undefined)
            workspaceId = String(entity?.id || '')
            createdWorkspace = !before
          }
        } catch (e) {
          return sendJson(res, 400, { ok: false, why: `注册工作区失败：${String(e?.message || e)}` })
        }
      }
      items.push({
        id: `reg-${randomBytes(3).toString('hex')}`,
        path: dir,
        label: String(body?.label || '').trim().slice(0, 40),
        note: String(body?.note || '').trim().slice(0, 200),
        createdAt: Date.now(),
        createdWorkspace,
      })
      writeRegionsRaw(items)
      return sendJson(res, 200, { ok: true, data: { items: await listRegions(), workspaceId } })
    }

    if (path === '/regions' && method === 'DELETE') {
      const query = new URL(String(req.url || ''), 'http://127.0.0.1').searchParams
      const id = String(query.get('id') || '').trim()
      if (!REGION_ID_RE.test(id)) {
        return sendJson(res, 400, { ok: false, why: `延伸端 id 不合法：${id || '（空）'}` })
      }
      const items = readRegionsRaw()
      const target = items.find((it) => it.id === id)
      if (!target) return sendJson(res, 404, { ok: false, why: `没有这条延伸端：${id}` })
      // 只从名单里摘掉，不删目录、不注销工作区 —— 那两件事影响面太大，得用户自己去原生界面做。
      writeRegionsRaw(items.filter((it) => it.id !== id))
      return sendJson(res, 200, {
        ok: true,
        data: {
          items: await listRegions(),
          keptWorkspace: target.createdWorkspace === true,
          why: '已从延伸端名单里移除。目录和 DSH 工作区都没动，要撤请去原生侧栏删分组。',
        },
      })
    }

    // 改名字 / 用途备注。只动这两项，不碰 path（path 变了就是另一条延伸端了）。
    if (path === '/regions/note' && method === 'POST') {
      const body = await readJsonBody(req)
      const id = String(body?.id || '').trim()
      if (!REGION_ID_RE.test(id)) return sendJson(res, 400, { ok: false, why: `延伸端 id 不合法：${id || '（空）'}` })
      const items = readRegionsRaw()
      const target = items.find((it) => it.id === id)
      if (!target) return sendJson(res, 404, { ok: false, why: `没有这条延伸端：${id}` })
      if (body?.label !== undefined) target.label = String(body.label || '').trim().slice(0, 40)
      if (body?.note !== undefined) target.note = String(body.note || '').trim().slice(0, 200)
      writeRegionsRaw(items)
      return sendJson(res, 200, { ok: true, data: { items: await listRegions() } })
    }

    // 归组探测：给一条派生会话（或某个目录）查「DSH 认不认、归没归进去」。
    if (path === '/regions/probe' && method === 'POST') {
      const body = await readJsonBody(req)
      const dir = await canonicalDir(String(body?.path || '').trim())
      if (!dir) return sendJson(res, 400, { ok: false, why: 'path 不是有效目录' })
      const sessionId = String(body?.sessionId || '').trim()
      return sendJson(res, 200, { ok: true, data: await probeDerivedSession(dir, sessionId) })
    }

    /* ---- 聊天区背景（用户 2026-11-25 点单） ---- */

    if (path === '/backdrop' && method === 'GET') {
      return sendJson(res, 200, { ok: true, data: { backdrop: readBackdrop() } })
    }

    // 改预设 / 改遮罩浓度。只动元信息，不碰自定义图的字节。
    if (path === '/backdrop' && method === 'POST') {
      const body = await readJsonBody(req)
      const patch = {}
      if (body && body.preset !== undefined) {
        const preset = String(body.preset || '').trim()
        if (!BACKDROP_PRESETS.has(preset)) {
          return sendJson(res, 400, { ok: false, why: `不认识的预设：${preset || '（空）'}（只支持 ${[...BACKDROP_PRESETS].join(' / ')}）` })
        }
        patch.preset = preset
      }
      if (body && body.opacity !== undefined) {
        const opacity = normBackdropOpacity(body.opacity)
        if (opacity === null) {
          return sendJson(res, 400, { ok: false, why: `不认识的遮罩浓度：${String(body.opacity)}（0~1 之间的小数，或 soft / mid / strong）` })
        }
        patch.opacity = opacity
      }
      if (patch.preset === undefined && patch.opacity === undefined) {
        return sendJson(res, 400, { ok: false, why: '没有要改的（preset 或 opacity）' })
      }
      // 选预设 = 不要自定义图了。两套并存会让人分不清「为什么我选的渐变没出现」。
      if (patch.preset !== undefined && patch.preset !== 'none') {
        try {
          if (existsSync(backdropFile)) unlinkSync(backdropFile)
        } catch {}
        patch.mime = ''
        patch.bytes = 0
        patch.updatedAt = 0
      }
      try {
        return sendJson(res, 200, { ok: true, data: { backdrop: writeBackdropMeta(patch) } })
      } catch (e) {
        return sendJson(res, 500, { ok: false, why: `存设置失败：${String(e?.message || e)}` })
      }
    }

    // 传自定义图。闸门照头像那套：MIME 白名单 + 大小上限 + base64 必须能解。
    if (path === '/backdrop/image' && method === 'POST') {
      // 8MB 图 base64 后约 10.7MB，给 16MB 余量。
      const body = await readJsonBody(req, 16 * 1024 * 1024)
      const raw = String(body?.dataUrl || '')
      const m = /^data:([a-z]+\/[a-z0-9.+-]+);base64,/i.exec(raw)
      if (!m) {
        return sendJson(res, 400, { ok: false, why: '图的数据格式不对（要 data:image/...;base64,xxx）' })
      }
      const mime = m[1].toLowerCase()
      if (!AVATAR_MIME[mime]) {
        return sendJson(res, 400, { ok: false, why: `这个格式不支持：${mime}（只收 png / jpeg / webp / gif）` })
      }
      let buf
      try {
        buf = Buffer.from(raw.slice(m[0].length), 'base64')
      } catch {
        return sendJson(res, 400, { ok: false, why: 'base64 解码失败，图可能传坏了' })
      }
      if (!buf || buf.length < 64) {
        return sendJson(res, 400, { ok: false, why: '这张图太小了（几乎没内容），换一张吧' })
      }
      if (buf.length > BACKDROP_MAX_BYTES) {
        const mb = (n) => (n / 1024 / 1024).toFixed(1)
        return sendJson(res, 400, {
          ok: false,
          why: `这张图 ${mb(buf.length)}MB，超过 ${mb(BACKDROP_MAX_BYTES)}MB 上限。先压小一点再传。`,
        })
      }
      try {
        mkdirSync(backdropDir, { recursive: true })
        // 先写字节再写元信息：反过来中途失败会留下「有元信息没图」，前端挂个 404 的 img。
        writeFileSync(backdropFile, buf)
        const next = writeBackdropMeta({ mime, bytes: buf.length, updatedAt: Date.now() })
        return sendJson(res, 200, { ok: true, data: { backdrop: next } })
      } catch (e) {
        return sendJson(res, 500, { ok: false, why: `存图失败：${String(e?.message || e)}` })
      }
    }

    // 删自定义图（退回纯预设/纯色）。
    if (path === '/backdrop/image' && method === 'DELETE') {
      try {
        if (existsSync(backdropFile)) unlinkSync(backdropFile)
      } catch {}
      try {
        return sendJson(res, 200, { ok: true, data: { backdrop: writeBackdropMeta({ mime: '', bytes: 0, updatedAt: 0 }) } })
      } catch (e) {
        return sendJson(res, 500, { ok: false, why: `清图失败：${String(e?.message || e)}` })
      }
    }

    /**
     * 取壁纸像素。
     *
     * 和 /avatar/raw 同理：走 <img>/CSS background url 直连，不内联 base64
     * （几 MB 的图跟着 /session 每轮传一遍是灾难）。`v` 破缓存。
     */
    if (path === '/backdrop/raw' && method === 'GET') {
      const cur = readBackdrop()
      if (!cur.custom) return sendJson(res, 404, { ok: false, why: '还没设置背景图' })
      let buf
      try {
        buf = readFileSync(backdropFile)
      } catch {
        return sendJson(res, 404, { ok: false, why: '背景图文件读不出来' })
      }
      res.writeHead(200, {
        'content-type': cur.custom.mime || 'image/png',
        'cache-control': 'private, max-age=31536000, immutable',
        'content-length': buf.length,
      })
      res.end(buf)
      return undefined
    }

    if (path === '/session/main' && method === 'POST') {
      const body = await readJsonBody(req)
      const sessionId = String(body?.sessionId ?? '').trim()
      if (!sessionId) return sendJson(res, 400, { ok: false, why: '缺少 sessionId' })
      const state = readSession()
      const cwd = String(body?.cwd ?? '').trim() || state.cwd
      const title = String(body?.title ?? '').trim()
      const topics = state.topics.filter((t) => t.id !== sessionId)
      // 登记一条话题但**不**替它起名字：显示名由 DSH 原生 session-title 生成，
      // 这里存的 title 只有在 manual 为 true（用户右键改过名）时才生效。
      topics.unshift({ id: sessionId, title, manual: body?.manual === true, createdAt: Date.now() })
      const next = { mainSessionId: sessionId, cwd, topics }
      writeSession(next)
      return sendJson(res, 200, { ok: true, data: next })
    }

    if (path === '/session/topic' && method === 'POST') {
      const body = await readJsonBody(req)
      const sessionId = String(body?.sessionId ?? '').trim()
      if (!sessionId) return sendJson(res, 400, { ok: false, why: '缺少 sessionId' })
      const state = readSession()
      const cwd = String(body?.cwd ?? '').trim() || state.cwd
      const topics = state.topics.filter((t) => t.id !== sessionId)
      // 新话题不预置名字：显示名交给 DSH 原生 session-title（首条消息后自动生成，
      // 例如打一句「你好」会得到「你好问候」而不是「你好」）。
      topics.unshift({ id: sessionId, title: '', manual: false, createdAt: Date.now() })
      const next = { mainSessionId: sessionId, cwd, topics }
      writeSession(next)
      return sendJson(res, 200, { ok: true, data: next })
    }

    if (path === '/session/title' && method === 'POST') {
      const body = await readJsonBody(req)
      const sessionId = String(body?.sessionId ?? '').trim()
      const title = String(body?.title ?? '').trim()
      if (!sessionId || !title) return sendJson(res, 400, { ok: false, why: '缺少 sessionId 或 title' })
      const state = readSession()
      // 走到这里 = 用户在右键菜单里亲手改名 → manual 置 true，此后这个名字优先于原生标题。
      const topics = state.topics.map((t) => (t.id === sessionId ? { ...t, title, manual: true } : t))
      if (!topics.some((t) => t.id === sessionId)) {
        topics.unshift({ id: sessionId, title, manual: true, createdAt: Date.now() })
      }
      const next = { ...state, topics }
      writeSession(next)
      return sendJson(res, 200, { ok: true, data: next })
    }

    if (path === '/session/select' && method === 'POST') {
      const body = await readJsonBody(req)
      const sessionId = String(body?.sessionId ?? '').trim()
      if (!sessionId) return sendJson(res, 400, { ok: false, why: '缺少 sessionId' })
      const state = readSession()
      if (!state.topics.some((t) => t.id === sessionId) && state.mainSessionId !== sessionId) {
        return sendJson(res, 404, { ok: false, why: `未登记的话题：${sessionId}` })
      }
      const next = { ...state, mainSessionId: sessionId }
      writeSession(next)
      return sendJson(res, 200, { ok: true, data: next })
    }

    /* 删除一条话题：真删（停会话 + 删磁盘目录），不只是从登记表里划掉 */
    if (path === '/session/delete' && method === 'POST') {
      const body = await readJsonBody(req)
      const sessionId = String(body?.sessionId ?? '').trim()
      if (!sessionId) return sendJson(res, 400, { ok: false, why: '缺少 sessionId' })
      const state = readSession()
      // 只允许删自己登记过的话题。否则这个端点就成了「删除任意会话」的口子 ——
      // 前端能传任意 id，等于把删库按钮暴露给一次 XSS。
      const owned = state.mainSessionId === sessionId || state.topics.some((t) => t.id === sessionId)
      if (!owned) {
        return sendJson(res, 403, { ok: false, why: `不是 wilbot 登记的话题，拒绝删除：${sessionId}` })
      }
      try {
        const removed = await deleteSession(sessionId)
        const topics = state.topics.filter((t) => t.id !== sessionId)
        const next = {
          ...state,
          topics,
          mainSessionId: state.mainSessionId === sessionId ? (topics[0]?.id || '') : state.mainSessionId,
        }
        writeSession(next)
        return sendJson(res, 200, { ok: true, data: { ...next, removed } })
      } catch (e) {
        return sendJson(res, 500, { ok: false, why: `删除失败：${String(e?.message || e)}` })
      }
    }

    /* 忘记一条话题：只从登记表里移除，不删会话本身 */
    if (path === '/session/forget' && method === 'POST') {
      const body = await readJsonBody(req)
      const sessionId = String(body?.sessionId ?? '').trim()
      if (!sessionId) return sendJson(res, 400, { ok: false, why: '缺少 sessionId' })
      const state = readSession()
      const topics = state.topics.filter((t) => t.id !== sessionId)
      const next = {
        ...state,
        topics,
        mainSessionId: state.mainSessionId === sessionId ? (topics[0]?.id || '') : state.mainSessionId,
      }
      writeSession(next)
      return sendJson(res, 200, { ok: true, data: next })
    }

    /* 工作台 */
    if (path === '/workbench' && method === 'GET') {
      const state = readSession()
      const cwd = await resolveCwd(state)
      // 排除 wilbot 自己的话题（上面「话题」块已经列了）+ 排除从来没说过话的空会话。
      const ownIds = new Set(
        [state.mainSessionId, ...state.topics.map((t) => t.id)].filter(Boolean).map(String),
      )
      const recent = await collectRecent(20, ownIds)
      const items = recent.items.filter((r) => r.hasContent).slice(0, 8)
      return sendJson(res, 200, {
        ok: true,
        data: {
          cwd,
          recent: items,
          recentWhy: recent.why || '',
          files: listFiles(cwd),
          // 工作台面板底部那行「备份」用它。放在这里而不是让界面再打一次 /backup，
          // 是因为面板本来就每隔一会儿拉一次 /workbench。
          backup: backup.status(),
          backupLogs: backupLogs.slice(-5),
          // 人格只带**摘要**：正文可能四千字，面板每几秒拉一次 /workbench，
          // 把整段正文塞进轮询里纯属浪费。正文由人格编辑器打开时单独 GET /persona 拿。
          persona: {
            enabled: readPersona().enabled,
            customOn: readPersona().customOn,
            chars: readPersona().text.length,
            attached: attachedSessions().length,
          },
          /*
           * 记忆（2026-12-03）：面板要靠这两个布尔决定「整理记忆」按钮能不能点。
           *
           * 之前这里没有 memory 字段，而 client 的 WorkbenchPanel 读的正是
           * `data.memory`（不是 /status 的那份）—— 于是「没装记忆插件」那个
           * 提醒永远不会出现。顺手补上。
           *
           * canDream 判的是「current 会话有没有 /dream 命令」+「有没有活着的
           * 常驻 agent」，两个缺一，点了也没用，不如按钮直接置灰并说明原因。
           */
          memory: (() => {
            const has = hasMemoryTools()
            const state0 = readSession()
            const mainId0 = String(state0.mainSessionId || '')
            const agentsSvc0 = lookup(ctx, 'agents')
            let live0 = null
            try {
              live0 = mainId0 && agentsSvc0 && typeof agentsSvc0.get === 'function' ? agentsSvc0.get(mainId0) : null
            } catch {}
            const commands0 = lookup(ctx, 'commands')
            let hasDream = false
            try {
              const view0 = commands0 && typeof commands0.view === 'function' && live0 ? commands0.view(live0) : null
              hasDream = !!(view0 && typeof view0.get === 'function' && view0.get('dream'))
            } catch {}
            return {
              has,
              canDream: has && hasDream && !!live0,
              why: !has
                ? '这台机器没装记忆插件'
                : !live0
                  ? '常驻会话还没醒，先在聊天里说一句话'
                  : !hasDream
                    ? '当前会话没有 /dream 命令（重启 DSH 后再看）'
                    : '',
            }
          })(),
          /*
           * 记忆时间线摘要（2026-12-04 计划第 5 步）：面板上「改过口的事」那一行要用。
           *
           * 只带计数和最上面一条，不把整条链塞进轮询 —— 面板每几秒拉一次
           * /workbench，塞几百条正文纯属浪费带宽。要看全的去 /memory/timeline。
           */
          memoryTime: (() => {
            if (!memoryTime) return { ok: false, why: '没起来' }
            try {
              const v = memoryTime.load()
              const since = Date.now() - 45 * 86400000
              const recent = (v.realChains || []).filter((c) => c.root.validFrom >= since)
              const top = recent[0] || null
              const day = (t) => new Date(t).toISOString().slice(5, 10)
              const flat = (s) => String(s).replace(/\s+/g, ' ').slice(0, 40)
              return {
                ok: true,
                rows: v.rows.length,
                links: v.links,
                realChains: (v.realChains || []).length,
                recentChanged: recent.length,
                sample: top
                  ? {
                      slot: [top.root.project, top.root.subcategory].filter(Boolean).join('·') || top.root.table,
                      before: top.items.length > 1 ? `${day(top.items[0].validFrom)}「${flat(top.items[0].content)}…」` : '',
                      after: `${day(top.root.validFrom)}「${flat(top.root.content)}…」`,
                    }
                  : null,
              }
            } catch (e) {
              return { ok: false, why: String(e?.message || e) }
            }
          })(),
        },
      })
    }

    /*
     * 手动触发一次记忆整理（用户 2026-12-03：「让 wilbot 的话题也能被整理成记忆」）。
     *
     * 为什么要在 wilbot 这边开这个口，而不是改 meow-memory：
     *
     * 1. meow-memory 的自动 dream 有一道「24 小时硬门」（`windowNeedsDream` 里
     *    `now - last_event_time > 24h` 直接判否）。wilbot 的 41 个话题里有 34 个
     *    的 last_event_time 已经在 24 小时之外 —— 它们永远不会被自动整理。
     * 2. 更要命的是那 41 个里 40 个的会话目录已经被删了（历史话题清理过），
     *    每 15 分钟一轮 sweep 会拿它们去 resume，一律 not found 空转，
     *    而 sweep 是「一轮只起一个」，名额就被这些死 id 占着。
     * 3. 改 node_modules 里的 meow-memory 会被下次升级覆盖，所以不能动它。
     *
     * 能借的公开入口只有三个：`commands.execute(agent, '/dream')`、
     * 模型工具 `memory_dream`、以及 HTTP 的 skip-dreams（只能关门不能开门）。
     * 这里用第一个：`commands` 是 DSH 官方服务，`/dream` 是 meow-memory
     * 自己注册的斜杠命令，`startWindowDream` 本身不检查 24h/6h/idle 任何一道门，
     * 它只看「拿不拿得到活着的 agent」。所以这条路径能绕过全部自动门槛。
     *
     * 前提：常驻会话必须有 live agent。没有就先让人去面板说一句话唤醒 —— 
     * 和 /dispatch 那边一模一样的约束。
     */
    if (path === '/memory/dream' && method === 'POST') {
      const state = readSession()
      const mainId = String(state.mainSessionId || '')
      const agentsSvc = lookup(ctx, 'agents')
      let agent = null
      try {
        agent = mainId && agentsSvc && typeof agentsSvc.get === 'function' ? agentsSvc.get(mainId) : null
      } catch {}
      if (!agent) {
        return sendJson(res, 409, {
          ok: false,
          why: `常驻会话没有活着的 agent（${mainId || '还没登记'}），先在 wilbot 面板里说一句话把它唤醒，再点整理`,
        })
      }
      const commands = lookup(ctx, 'commands')
      if (!commands || typeof commands.execute !== 'function') {
        return sendJson(res, 503, {
          ok: false,
          why: '这台机器没有 commands 服务，触发不了斜杠命令',
        })
      }
      // 先看 /dream 在不在：没装 meow-memory 或换成了别的记忆插件，
      // 它可能压根没注册这条命令。这时候直接说清楚，别让人以为点了没反应。
      let hasDream = false
      try {
        const view = commands.view(agent)
        hasDream = !!(view && typeof view.get === 'function' && view.get('dream'))
      } catch {}
      if (!hasDream) {
        return sendJson(res, 400, {
          ok: false,
          why: '当前会话没有 /dream 这条命令 —— 装记忆插件（meow-memory）并重启 DSH 之后才有',
        })
      }
      const ac = new AbortController()
      const timer = setTimeout(() => ac.abort(), 30000)
      if (timer && typeof timer.unref === 'function') timer.unref()
      try {
        const done = await commands.execute(agent, '/dream', [], ac.signal)
        if (!done) {
          return sendJson(res, 500, { ok: false, why: '/dream 没被认出来（命令刚被卸载？）' })
        }
        const result = done.result || {}
        const ok = result.kind === 'success'
        return sendJson(res, ok ? 200 : 400, {
          ok,
          data: { commandId: done.commandId, kind: result.kind, text: result.text || '' },
          why: ok ? undefined : result.text || '整理没起来',
        })
      } catch (e) {
        const msg = String((e && e.message) || e)
        return sendJson(res, 500, {
          ok: false,
          why: /abort/i.test(msg) ? '30 秒内没回应，可能还在整理，过会儿刷新看记忆库' : msg,
        })
      } finally {
        clearTimeout(timer)
      }
    }

    /* 自动整理的自查与手动触发。
       GET  —— 看一眼「跑过几轮、整理了几个、最近一轮是什么」。
       POST —— 立刻跑一轮（不必等 15 分钟定时器）。
       两个都是只读 B 站以外的东西：这一步只唤醒会话、触发 /dream，
       不往任何外部平台发东西。 */
    if (path === '/memory/sweep' && method === 'GET') {
      return sendJson(res, 200, { ok: true, data: dreamSweep.status() })
    }
    if (path === '/memory/sweep' && method === 'POST') {
      const result = await dreamSweep.runOnce({ reason: 'manual' })
      return sendJson(res, result.ok ? 200 : 409, {
        ok: result.ok,
        data: result,
        why: result.ok ? undefined : result.why || '这一轮没跑成',
      })
    }

    /* ---------------- 记忆时间线（用户 2026-12-04 计划第 5 步） ----------------
       只读。把 meow-memory 的 created_at / updated_at / editHistory_infoFrom
       算成 validFrom / validTo / supersededBy，回答「这条改过几次口、现在这条是什么时候定下的」。 */
    if (path === '/memory/timeline' && method === 'GET') {
      if (!memoryTime) {
        return sendJson(res, 200, { ok: true, data: { ok: false, why: '记忆时间线没起来（node:sqlite 不可用或不支持当前 Node）' } })
      }
      const q = new URL(String(req.url || ''), 'http://127.0.0.1').searchParams
      return sendJson(res, 200, {
        ok: true,
        data: memoryTime.timeline({
          table: q.get('table') || '',
          project: q.get('project') || '',
          subcategory: q.get('subcategory') || '',
          limit: Math.min(Math.max(Number(q.get('limit')) || 12, 1), 60),
        }),
      })
    }
    /* 一条记忆的完整血缘：它取代了谁、被谁取代了。
       注意这里用 query 参数而不是把 id 放进 path —— id 里带 `-`，拆 path 容易拆错。 */
    if (path === '/memory/history' && method === 'GET') {
      if (!memoryTime) {
        return sendJson(res, 200, { ok: true, data: { ok: false, why: '记忆时间线没起来' } })
      }
      const q = new URL(String(req.url || ''), 'http://127.0.0.1').searchParams
      const id = String(q.get('id') || '').trim()
      if (!id) return sendJson(res, 400, { ok: false, why: '要带 ?id=记忆id' })
      return sendJson(res, 200, { ok: true, data: memoryTime.history(id) })
    }

    if (path === '/workbench/inject' && method === 'POST') {
      // 旧的「手动刷新注入」：现在近况走运行上下文、每步自动刷新，
      // 这个端点改成「立刻重算一次缓存」。保留路径是为了不破坏已发布的调用方。
      try {
        digestCache.at = 0
        const text = await ensureDigest({ maxAgeMs: 0, timeoutMs: 8000 })
        return sendJson(res, 200, { ok: true, data: { injected: true, text } })
      } catch (e) {
        return sendJson(res, 500, { ok: false, why: String(e?.message || e) })
      }
    }

    /* 组装转储：调用一次 systemPrompt.assemble 看我们的条目到底进没进上下文列表。
       这是「注入真的生效了吗」的硬证据 —— 光看 text() 返回什么不算。 */
    if (path === '/context/dump' && method === 'GET') {
      const sp = lookup(ctx, 'systemPrompt')
      if (!sp || typeof sp.assemble !== 'function') {
        return sendJson(res, 200, { ok: true, data: { why: 'systemPrompt 服务没有 assemble 方法' } })
      }
      try {
        // 传 ?sessionId= 时伪造一个最小 context 走真实 assemble：
        // 这是「真的会带上内容吗」的最硬证据（不传就只验注册，text() 必为空）。
        const q = new URL(String(req.url || ''), 'http://127.0.0.1').searchParams
        const sid = String(q.get('sessionId') || '').trim()
        /*
         * 有 ?sessionId= 时优先拿**真的 live agent**（ctx.agents.get），
         * 并且照官方 assembleContextFor 的形状传 { agent, scope: agent }。
         *
         * 为什么必须带 scope：assemble() 里 `const scope = context.scope` 然后
         * `layers.merge(scope, ...)` —— 不带 scope 就只合并全局层，
         * 挂在 agent 自己 scope 上的 section（比如我们注册的人格）根本不会出现。
         * 2026-11-16 就是这么误判过一次「人格没生效」：其实注册上了，
         * 只是 dump 用的 context 没有 scope。
         */
        let asm = null
        let mode = 'global'
        const agents = sid ? lookup(ctx, 'agents') : null
        let live = null
        if (agents && typeof agents.get === 'function') {
          try {
            live = agents.get(sid) || null
          } catch {}
        }
        if (live) {
          mode = 'live-agent'
          asm = await sp.assemble({ agent: live, scope: live })
        } else {
          asm = await sp.assemble(sid ? { agent: { session: { id: sid } } } : {})
        }
        const list = Array.isArray(asm?.contexts) ? asm.contexts : []
        const secs = Array.isArray(asm?.sections) ? asm.sections : []
        // 模型这一步真正能看到的工具清单 —— 这是「闲聊层瘦身到底生效了没」的硬证据。
        // /status.thin 报的是「我们成功 deny 了哪些名字」，这里报的是「装配结果里还剩什么」，
        // 两者对不上就说明 restrict 挂在了别处（或者根本没挂上）。
        const toolList = Array.isArray(asm?.tools) ? asm.tools : []
        return sendJson(res, 200, {
          ok: true,
          data: {
            mode,
            total: list.length,
            tools: toolList.map((t) => String(t?.name || '')),
            toolCount: toolList.length,
            names: list.map((c) => String(c?.name || '')),
            mine: list
              .filter((c) => String(c?.name || '') === 'wilbot:channels')
              .map((c) => ({ name: c.name, order: c.order, chars: String(c.text || '').length })),
            sections: secs.length,
            // 人格那条 section 是否真的进了装配结果 —— 这是「人格生效了吗」的硬证据。
            persona: secs
              .filter((s) => String(s?.name || '') === 'deployment:persona-prefix')
              .map((s) => ({
                name: s.name,
                order: s.order,
                chars: String(s.text || '').length,
                head: String(s.text || '').slice(0, 60),
              })),
          },
        })
      } catch (e) {
        // 伪造的 agent 只是 {session:{id}}，没有 provider/model 等字段，
        // 工具 provider 会在这里抛错 —— 这是意料之中的，不代表注入没生效。
        // 真实验证请看 /context/preview（内容）+ /context/gate（会不会注入）
        // + /status.context.assembleHits（真回合里被调过几次）。
        return sendJson(res, 200, {
          ok: true,
          data: {
            verified: false,
            why: `assemble 抛错：${String(e?.message || e)}`,
            note: '伪造的 agent 缺少 provider/model，assemble 无法完整跑通；请用 /context/preview 与 /context/gate，或看 /status.context.assembleHits。',
          },
        })
      }
    }

    /* 门控自查：给一个 sessionId，回答「它算不算我们的会话」「text() 会返回多少字」。
       这是「注入到底会不会带上内容」最直接的一问 —— 不用真发一句话去试。 */
    if (path === '/context/gate' && method === 'GET') {
      const q = new URL(String(req.url || ''), 'http://127.0.0.1').searchParams
      const sid = String(q.get('sessionId') || '').trim()
      if (!sid) return sendJson(res, 400, { ok: false, why: '缺少 sessionId' })
      const ours = isOurSession(sid)
      const text = String(digestCache.text || '')
      return sendJson(res, 200, {
        ok: true,
        data: {
          sessionId: sid,
          ours,
          cachedChars: text.length,
          cachedAgeMs: digestCache.at ? Date.now() - digestCache.at : -1,
          wouldInject: ours ? text.length : 0,
          head: ours ? text.slice(0, 80) : '',
        },
      })
    }

    /* 近况预览：面板/自查用，直接返回「模型这一步会看到的近况」原文 */
    if (path === '/context/preview' && method === 'GET') {
      const refresh = /[?&]refresh=1(&|$)/.test(String(req.url || ''))
      if (refresh) digestCache.at = 0
      const text = await ensureDigest({ maxAgeMs: refresh ? 0 : DIGEST_TTL_MS, timeoutMs: 8000 })
      return sendJson(res, 200, {
        ok: true,
        data: {
          name: 'wilbot:channels',
          order: 150,
          chars: text.length,
          costMs: digestCache.costMs,
          ageMs: digestCache.at ? Date.now() - digestCache.at : -1,
          text,
        },
      })
    }

    return sendJson(res, 404, { ok: false, why: `未知接口：${path}` })
  }

  const mountRoute = () => {
    const webServer = lookup(ctx, 'webServer')
    if (!webServer || typeof webServer.register !== 'function') {
      try {
        ctx.logger?.warn?.(
          `[${PLUGIN_NAME}] 没有 webServer 服务，对外分区接口未挂载（聊天分区不受影响）`,
        )
      } catch {}
      return () => {}
    }
    if (!claimRoute(api)) return () => {}

    const dispose = ctx.effect(
      () =>
        webServer.register({
          kind: 'prefix',
          path: api,
          handler: async (req, res) => {
            const blocked = sameOriginBlocked(req)
            if (blocked) return sendJson(res, 403, { ok: false, why: blocked })

            // 五道闸只判「从哪来」，这里再判「是不是这个 DSH 的登录用户」。
            const denied = connectionBlocked(ctx, req)
            if (denied) return sendJson(res, denied.code, { ok: false, why: denied.why })

            let url
            try {
              url = new URL(req.url, 'http://127.0.0.1')
            } catch {
              return sendJson(res, 400, { ok: false, why: 'bad url' })
            }
            const path = url.pathname.slice(api.length) || '/'

            try {
              return await route(req, res, path.replace(/\/+$/, '') || '/')
            } catch (e) {
              return sendJson(res, 500, { ok: false, why: String(e?.message || e) })
            }
          },
        }),
      `${PLUGIN_NAME}: ${api} 面板接口`,
    )

    const disposeAll = () => {
      try {
        dispose?.()
      } catch {}
      releaseRoute(api)
    }
    setRouteDisposer(api, disposeAll)
    return disposeAll
  }

  const disposeRoute = mountRoute()
  return () => {
    try {
      dreamSweep.stop()
    } catch {}
    try {
      disposeRoute?.()
    } catch {}
    try {
      disposeContext?.()
    } catch {}
    try {
      disposeAssemble?.()
    } catch {}
    try {
      disposeTool?.()
      disposeBiliTool?.()
      disposeDutyTool?.()
      disposeRunTool?.()
      disposeReadTool?.()
      disposeDispatchTool?.()
    } catch {}
    try {
      qqChannel.stop()
    } catch {}
    try {
      offSessionEvent?.()
    } catch {}
    try {
      disposeAgentHooks?.()
    } catch {}
    // 人格 section 挂在每个 agent 的 ctx 上，插件卸载时要把它们摘干净：
    // 否则重载后同一个 agent 的 scope 里还留着旧那个 section，
    // 再挂一次就撞 duplicateError。
    //
    // 注意这里**不能**顺带把 agent 上的标记留着不清 —— unregisterPersona 内部
    // 已经 delete 了 Symbol 键，摘干净之后下一代插件会当它是全新注册。
    detachPersonaFromLive()
    // 三层架构的 tools.restrict 同理：restriction 挂在 agent scope 的层里，
    // 不摘掉的话重载后会在同一层上越叠越多（每条 deny 都是一层 restriction）。
    const agentsForThin = lookup(ctx, 'agents')
    try {
      const list = agentsForThin && typeof agentsForThin.list === 'function' ? agentsForThin.list() || [] : []
      for (const agent of list) releaseThin(agent)
    } catch {}
  }
}

function readVersion() {
  try {
    const here = import.meta.dirname
    const pkg = JSON.parse(readFileSync(join(here, 'package.json'), 'utf8'))
    return String(pkg.version || '0.0.0')
  } catch {
    return '0.0.0'
  }
}
