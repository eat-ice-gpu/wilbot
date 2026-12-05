/**
 * wilbot client.js 的结构冒烟测试（无浏览器）。
 *
 * 目的：在没有浏览器的情况下，把 client.js 里能低成本验证的结构都验证一遍——
 *   1. 顶部 ModuleLoader 守卫能在有 loader 时正常进工厂；
 *   2. 工厂执行不抛；
 *   3. apply(ctx) 注册了 sidebar.panellist 和 main，且 id === key；
 *   4. 面板能渲染，默认落在聊天分区；
 *   5. 常驻会话模型：能从 /session 恢复会话、没有就新建并登记；
 *   6. 模型选择器在场，且能从 /modelCatalog 读到目录、能调 selectModel；
 *   7. 工作台面板在场，「+ 新话题」按钮在场；
 *   8. 发送走 remote.session.prompt，跟随走 assistantStream: true。
 *
 * 它不能替代真机验收（真机要看侧栏有没有图标、点进去是不是整页、发消息有没有流式回复），
 * 但能把「注册错 key / 少注册一个 slot / 组件首发就崩 / 常驻会话没恢复」这几类低级错误挡住。
 *
 * 跑法：node tools/smoke-client.mjs
 */

import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { dirname, join } from 'node:path'

const here = dirname(fileURLToPath(import.meta.url))
const clientPath = join(here, '..', 'client.js')
const source = readFileSync(clientPath, 'utf8')

const failures = []
const notes = []
async function check(label, fn) {
  try {
    await fn()
    notes.push(`  ✓ ${label}`)
  } catch (e) {
    failures.push(`  ✗ ${label}\n      ${e && e.message ? e.message : e}`)
  }
}

// —— 假 React：createElement 返回普通对象；hooks 用一份最简 store 模拟，
//    好让「挂载 → effect 写 state → 重渲染」这条链路真的跑一遍。 ——
const hookStore = new Map()
let hookIndex = 0
let dirty = false
let effectQueue = []
// 每个 effect 槽上次的依赖 JSON —— 只有依赖变了才重跑，否则 load() 会无限 setState。
const effectDeps = new Map()

const fakeReact = {
  createElement(type, props, ...children) {
    return { $$el: true, type, props: { ...(props || {}), children } }
  },
  Fragment: Symbol('Fragment'),
  useState(initial) {
    const slot = hookIndex++
    if (!hookStore.has(slot)) hookStore.set(slot, typeof initial === 'function' ? initial() : initial)
    const set = (next) => {
      const value = typeof next === 'function' ? next(hookStore.get(slot)) : next
      if (Object.is(value, hookStore.get(slot))) return
      hookStore.set(slot, value)
      dirty = true
    }
    return [hookStore.get(slot), set]
  },
  useMemo(fn) {
    return fn()
  },
  useCallback(fn) {
    return fn
  },
  useEffect(fn, deps) {
    const slot = hookIndex++
    const key = deps === undefined ? `always:${slot}` : `deps:${slot}:${JSON.stringify(deps)}`
    const prev = effectDeps.get(slot)
    if (prev === key) return
    effectDeps.set(slot, key)
    effectQueue.push(fn)
  },
  useRef(v) {
    return { current: v }
  },
}

const tick = () => new Promise((r) => setTimeout(r, 0))

/**
 * 挂载一个组件：反复「渲染 → 跑 effect → 重渲染」，直到不再标脏或到上限。
 * `act(tree)` 会在第一次稳定后调用一次，用来模拟用户点击（触发 setState → 下一轮重渲染）。
 *
 * 注意：嵌套挂载（expand 里挂子组件）必须各自独立一份 hook store，
 * 否则外层组件的 state 会被内层覆盖——这里用 push/pop 保存现场。
 */
async function mount(component, props, options = {}) {
  const { maxPasses = 14, act = null, acts = null } = options
  // acts：按顺序在连续几轮渲染里各执行一次 —— 用来模拟「先右键、再点菜单项」这种
  // 需要先看到上一轮渲染结果才能继续的交互。act 是 acts 只有一个元素的简写。
  const steps = Array.isArray(acts) ? acts.slice() : act ? [act] : []
  const outerStore = new Map(hookStore)
  const outerDeps = new Map(effectDeps)
  const outerDirty = dirty
  // 记录挂载前各事件类型的监听器数量：假 React 不会执行 effect 的 cleanup，
  // 所以在 finally 里手工回滚，等价于「这个组件被卸载了」。
  // 不回滚的话，前一次挂载残留的 mousedown 处理器会在下一轮被误触发
  // （它们引用的是旧闭包，调 setState 会打到当前 store 上，表现为莫名其妙的失败）。
  const listenerMarks = new Map()
  for (const [type, list] of Object.entries(docListeners)) listenerMarks.set(type, list.length)
  // 定时器同理：组件里用 setInterval 轮询的（对外分区 5 秒、值班 8 秒）会在「卸载」后
  // 继续跑，闭包里引用的还是旧 hookStore 槽位 —— 一次挂载只要多等几个 tick 就会撞上，
  // 表现为「明明 mock 里有数据，渲染出来却是 0」这种神隐 bug。
  // 这里在挂载期间把所有 setInterval 记下来，finally 里统一清掉。
  const realSetInterval = globalThis.setInterval
  const createdIntervals = []
  globalThis.setInterval = (fn, ms, ...rest) => {
    const id = realSetInterval(fn, ms, ...rest)
    createdIntervals.push(id)
    return id
  }
  hookStore.clear()
  effectDeps.clear()
  dirty = true
  let tree
  let stepIndex = 0
  try {
    for (let pass = 0; pass < maxPasses; pass++) {
      hookIndex = 0
      effectQueue = []
      tree = component(props)
      for (const fn of effectQueue) {
        try {
          fn()
        } catch (e) {
          throw new Error(`effect 抛错：${e && e.message ? e.message : e}`)
        }
      }
      // 等异步 effect（fetch / RPC）落地
      for (let i = 0; i < 4; i++) await tick()
      if (!dirty) {
        if (stepIndex < steps.length) {
          const step = steps[stepIndex]
          hookIndex = 0
          effectQueue = []
          const fresh = component(props)
          const ok = step(fresh)
          if (ok === false) {
            // 前置条件还没满足（比如数据没到、元素还没出现），再跑一轮同样的步骤。
            dirty = true
            continue
          }
          stepIndex += 1
          dirty = true
          continue
        }
        break
      }
      dirty = false
    }
    if (dirty) throw new Error('组件一直在标脏，可能是 effect 里的 setState 形成了环')
    return tree
  } finally {
    for (const id of createdIntervals) {
      try {
        clearInterval(id)
      } catch {}
    }
    globalThis.setInterval = realSetInterval
    hookStore.clear()
    for (const [k, v] of outerStore) hookStore.set(k, v)
    effectDeps.clear()
    for (const [k, v] of outerDeps) effectDeps.set(k, v)
    // 卸载本组件挂过的全局监听器（假 React 不跑 cleanup）。
    for (const [type, mark] of listenerMarks) {
      const list = docListeners[type]
      if (list) list.length = Math.min(list.length, mark)
    }
    dirty = outerDirty
  }
}

// —— 假 document：只为 style 注入路径服务；事件监听要真记下来，
//    否则「mousedown 把菜单关掉导致 click 落空」这类 bug 冒烟永远抓不到 ——
const injectedStyles = []
const docListeners = { mousedown: [], keydown: [] }
const fakeDocument = {
  // 2026-12-02：以前 querySelector 恒返回 null，等于「永远不会命中已有节点」。
  // 隐藏名单那条 style 是「有就改写、没有才建」，恒 null 会导致每次刷新都再建一条，
  // 真机上表现为样式越堆越多。这里实现最常用的一种选择器 `tag[attr="value"]`，
  // 命中范围只限 appendChild 进来的样式节点（够用，也不假装自己是真 DOM）。
  querySelector(sel) {
    const m = /^([a-z]+)\[([a-z-]+)="([^"]*)"\]$/.exec(String(sel || ''))
    if (!m) return null
    const [, tag, attr, value] = m
    const hit = injectedStyles.find(
      (n) =>
        n &&
        !n.removed &&
        String(n.tagName || '').toLowerCase() === tag &&
        String((n.attrs || {})[attr] || '') === value,
    )
    return hit || null
  },
  head: {
    appendChild(node) {
      injectedStyles.push(node)
    },
  },
  createElement(tag) {
    return {
      tagName: tag,
      attrs: {},
      textContent: '',
      setAttribute(k, v) {
        this.attrs[k] = v
      },
      remove() {
        this.removed = true
      },
    }
  },
  addEventListener(type, fn) {
    if (!docListeners[type]) docListeners[type] = []
    docListeners[type].push(fn)
  },
  removeEventListener(type, fn) {
    const list = docListeners[type]
    if (!list) return
    const at = list.indexOf(fn)
    if (at >= 0) list.splice(at, 1)
  },
}

/** 构造一个假事件：closest(sel) 只在 sel 命中 insideSelector 时返回真值。 */
function fakePointerEvent(insideSelector) {
  return {
    target: {
      closest(sel) {
        return sel === insideSelector ? { className: 'wilbot-menu' } : null
      },
    },
  }
}

/**
 * 构造一个假的拖拽事件（dataTransfer + 可选的 files）。
 * 拖拽路径只有在「真把事件对象塞进 props 里调用」时才会暴露问题：
 * 少了 preventDefault，浏览器根本不会触发 drop；用 boolean 而不是计数器，
 * 拖过一个子元素高亮就会淡掉。所以这两个行为都在断言里各验一遍。
 */
function fakeDragEvent(files, opts = {}) {
  const list = Array.isArray(files) ? files : files ? [files] : []
  const dt = {
    types: opts.types || (list.length ? ['Files'] : []),
    files: list,
    dropEffect: 'none',
  }
  return {
    dataTransfer: dt,
    defaultPrevented: false,
    preventDefault() {
      this.defaultPrevented = true
    },
    stopPropagation() {},
  }
}

// —— 收集注册结果 ——
const registrations = []
const injectedSlots = []
const slotsService = {
  inject(name, fn) {
    injectedSlots.push(name)
    fn()
  },
  register(options, component) {
    registrations.push({ options, component })
    return () => {}
  },
}

const effects = []
const layoutCalls = []

// —— 假会话列表：s1 是常驻会话（运行中），s2 是另一个话题，sub1 是子代理（应跳过） ——
const fakeSessionStore = {
  getSnapshot: () => ({
    ids: ['s1', 's2', 's3', 'sub1'],
    byId: {
      s1: {
        id: 's1',
        title: '当前话题',
        updatedAt: 300,
        running: true,
        blank: false,
        cwd: 'D:\\work\\chat',
        projectionValues: {
          modelSelection: { lastUsed: { provider: 'workbuddy', model: 'deepseek-v4.1-flash', reasoningEffort: 'max' }, next: null },
        },
      },
      s2: { id: 's2', title: '旧话题', updatedAt: 200, running: false, blank: false },
      // s3 的原生标题是「我改的名字」——但它 manual=true，所以界面该显示用户改的那个名字。
      s3: { id: 's3', title: '原生标题-S3', updatedAt: 150, running: false, blank: false },
      sub1: { id: 'sub1', title: '子代理', updatedAt: 400, running: false, blank: false, origin: 'subagent' },
    },
    phase: 'ready',
    projectionsBySession: {},
  }),
  subscribe: () => () => {},
}

const createCalls = []
const fakeSessions = {
  list: fakeSessionStore,
  refresh: async () => {},
  refreshProjections: async () => {},
  create: async (opts) => {
    createCalls.push(opts)
    return 's9'
  },
}

// —— 假 remote.session ——
const followCalls = []
const promptCalls = []
const selectModelCalls = []
// 默认 follow 给空流；某条断言要喂历史消息时把它设成一个 records 数组，
// follow 会吐一帧 snapshot 就把流结束掉（走真实的分支，不是直接塞 state）。
let nextSnapshotRecords = null
/*
 * 换设备场景：登记表里的 mainSessionId 在本机不存在时，宿主列表长什么样。
 * null = 用默认那份（只有 s1）；设成数组时下一次 remote.list 返回它。
 * 2026-11-25 用户报「手机上装完，原工作区凭空多出一个会话」，
 * 根因之一就是启动 effect 借用了「列表第一条」的 cwd —— 这几条断言把它钉住。
 */
let nextListItems = null
const fakeRemoteSession = {
  // 默认列表里只有常驻会话 s1。某些断言要模拟「换了一台设备、登记表里的 id 在本机不存在」，
  // 就临时换一份列表（见 nextListItems）。
  list: async () => ({
    ok: true,
    value: { items: nextListItems || [{ sessionId: 's1', cwd: 'D:\\work\\chat' }] },
  }),
  follow: async (params) => {
    followCalls.push(params)
    const records = nextSnapshotRecords
    nextSnapshotRecords = null
    if (!records) return []
    return (async function* () {
      yield { type: 'snapshot', records }
      yield { type: 'snapshot-done' }
    })()
  },
  prompt: async (params) => {
    promptCalls.push(params)
    return { ok: true, value: { accepted: true } }
  },
  modelCatalog: async () => ({
    ok: true,
    value: {
      default: { provider: 'workbuddy', model: 'deepseek-v4.1-flash', reasoningEffort: 'max' },
      routableProviders: ['workbuddy'],
      groups: [
        {
          id: 'workbuddy',
          name: 'WorkBuddy',
          models: [
            {
              id: 'deepseek-v4.1-flash',
              name: 'DeepSeek-V4.1-Flash',
              reasoning: {
                efforts: [
                  { id: 'low', name: 'Low' },
                  { id: 'high', name: 'High' },
                  { id: 'max', name: 'Max' },
                ],
                defaultEffort: 'high',
              },
            },
            { id: 'glm-5.3', name: 'GLM-5.3' },
          ],
        },
      ],
      failures: [],
    },
  }),
  selectModel: async (params) => {
    selectModelCalls.push(params)
    return { ok: true, value: { selected: params } }
  },
}

const openSessionCalls = []
const fakeUiWorkspace = {
  openSession: (sessionId) => {
    openSessionCalls.push(sessionId)
  },
}

/**
 * 假的上传服务（`ctx.fileUpload`）。
 *
 * 真实现走 Worker + XHR 打到 `/api/session/uploadFileBinary`，冒烟里只需要
 * 「调用参数对不对、回执有没有接住、失败会不会变成可见错误」这三件事，
 * 所以直接按调用的方法返回固定形状的回执。
 */
const uploadCalls = []
const fakeFileUpload = {
  async upload(sessionId, file, name, signal, onProgress) {
    uploadCalls.push({ kind: 'file', sessionId, name, size: file && file.size })
    if (typeof onProgress === 'function') onProgress({ loaded: file.size, total: file.size })
    return { ok: true, value: { receiptId: `rcpt-file-${uploadCalls.length}`, file: { attachmentId: 'a1', name: name || 'x', bytes: file.size } } }
  },
  async uploadImage(sessionId, file, mediaType, name, signal, onProgress) {
    uploadCalls.push({ kind: 'image', sessionId, mediaType, name, size: file && file.size })
    if (typeof onProgress === 'function') onProgress({ loaded: file.size, total: file.size })
    return {
      ok: true,
      value: {
        receiptId: `rcpt-image-${uploadCalls.length}`,
        image: { attachmentId: 'a2', mediaType, bytes: file.size, width: 4, height: 4, name },
      },
    }
  },
}

const ctx = {
  get(name) {
    if (name === 'slots') return slotsService
    if (name === 'sessions') return fakeSessions
    if (name === 'remote.session') return fakeRemoteSession
    if (name === 'uiWorkspace') return fakeUiWorkspace
    if (name === 'fileUpload') return fakeFileUpload
    if (name === 'layout') {
      return {
        selectPanel(id) {
          layoutCalls.push(id)
        },
      }
    }
    return undefined
  },
  get slots() {
    return slotsService
  },
  effect(fn, label) {
    effects.push({ label, dispose: fn() })
  },
}

// —— 装载 ——
let loaded = null
globalThis.window = {
  // 视口尺寸：右键菜单的落点要按它夹（2026-12-01 修「菜单被窗口底部挡住」）。
  // 给一个固定值，断言才能算得准；改了这里记得同步下面那条断言的期望值。
  innerWidth: 1024,
  innerHeight: 700,
  __ModuleLoader__: {
    load(spec) {
      loaded = spec
    },
  },
}
globalThis.document = fakeDocument

const requireStub = (name) => {
  if (name === 'react') return fakeReact
  throw new Error(`意外的 require: ${name}`)
}

const runInScope = new Function(
  'window',
  'document',
  'fetch',
  'console',
  `"use strict";\n${source}\n;return undefined;`,
)

/**
 * 假 FileReader：头像上传要先把选中/拖进来的图片读成 dataUrl。
 * 这里同步触发 onload —— 真的 FileReader 是异步的，但冒烟只关心
 * 「文件 → dataUrl → onChange」这条链有没有接通，同步能少等好几轮 tick。
 */
class FakeFileReader {
  readAsDataURL(file) {
    this.result = `data:${(file && file.type) || 'image/png'};base64,ZmFrZQ==`
    if (typeof this.onload === 'function') this.onload()
  }
}
globalThis.FileReader = FakeFileReader

const WILBOT_STATE = {
  mainSessionId: 's1',
  cwd: 'D:\\work\\chat',
  home: 'D:\\work\\wilbot',
  topics: [
    // s1 是常驻会话：登记表里存的是占位名，显示时应该换成 DSH 原生标题。
    { id: 's1', title: '当前话题', manual: false, createdAt: 300 },
    // s2 同样：登记表里是「新话题」（新建话题现在的存法），显示成原生标题「旧话题」。
    { id: 's2', title: '新话题', manual: false, createdAt: 200 },
    // s3 是用户在右键菜单里改过名的：manual=true，必须盖过原生标题。
    { id: 's3', title: '我改的名字', manual: true, createdAt: 100 },
  ],
  // 头像元信息随 /session 一起回来。user 有自定义图、assistant 没有（走首字生成）。
  avatars: {
    user: { kind: 'user', mime: 'image/png', bytes: 4096, updatedAt: 1700000000000 },
    assistant: null,
  },
  // 背景（2026-11-25）：默认无，测试里要验「切预设 → 整页有 data-backdrop」。
  // opacity 从第二轮起是 0~1 的小数（原来是 'soft'/'mid'/'strong' 三档字符串）。
  backdrop: { preset: 'none', opacity: 0.72, custom: null },
  // 原生侧栏隐藏名单（2026-12-02）：Host 按「常驻会话 + 所有话题」派生出来。
  // 客户端拿它拼 CSS 把侧栏那几行藏掉，所以这份必须跟上面的 topics 对得上。
  hiddenSessionIds: ['s1', 's2', 's3'],
}

/* 表情包（2026-11-28）：内置 2 张（只读）+ 我的 1 张（可删），够验「两段拼一个网格」。 */
const STICKER_STATE = {
  builtin: [
    { id: 'builtin:fish-01', file: 'fish-01.webp', name: '叨叨叨', mime: 'image/webp' },
    { id: 'builtin:fish-02', file: 'fish-02.webp', name: '又错了', mime: 'image/webp' },
  ],
  mine: [{ id: 'stk-abc123', file: 'stk-abc123.webp', name: '我的猫猫', mime: 'image/webp' }],
  limits: { maxBytes: 2097152, maxCount: 60 },
  builtinName: '大肥鱼',
}

const fakeFetchCalls = []
/*
 * 让 /session 一直不返回，用来模拟「Host 正忙、会话还没就绪」那几秒。
 * 2026-11-18 用户报「新一天发消息加载一段时间，不能直接输入进去」，
 * 根因之一就是那时候输入框是 disabled 的 —— 这条开关就是为了把它钉住。
 */
let holdSession = false
/* 延伸端名单（用户 2026-12-02）：GET/POST/DELETE 都改它，跨请求成立。 */
const regionState = {
  items: [
    {
      id: 'reg-aaa111',
      path: 'D:\\work\\问题修理',
      label: '问题修理',
      note: '修 bug、查日志',
      createdAt: 1795900000000,
      createdWorkspace: true,
      workspaceId: 'ws-1',
      sessionCount: 3,
      recent: [{ sessionId: 'sx1', title: '修了个报错', at: 1795990000000 }],
      groupingOk: true,
    },
    {
      id: 'reg-bbb222',
      path: 'D:\\work\\还没注册',
      label: '',
      note: '',
      createdAt: 1795910000000,
      createdWorkspace: false,
      workspaceId: '',
      sessionCount: 0,
      recent: [],
      groupingOk: false,
    },
  ],
  candidates: [{ path: 'D:\\work\\3d', label: '3d', sessionCount: 1 }],
}
/* 人格端点背后那份「真状态」：POST 改它、GET 读它，测试才能验「存下去并生效」。 */
const personaState = {
  enabled: true,
  custom: '',
  customOn: false,
  attached: ['main'],
  builtin: '你是 wilbot，住在 DSH 里的一个聊天对象。说话短，一次说一两件事，不用列表。',
}
const fakeFetch = async (url, init) => {
  const u = String(url)
  fakeFetchCalls.push({ url: u, init })
  const ok = (data) => ({ ok: true, status: 200, json: async () => ({ ok: true, data }) })

  if (u.endsWith('/wilbot/api/session')) {
    if (holdSession) return new Promise(() => {})
    return ok(WILBOT_STATE)
  }
  /*
   * 延伸端（用户 2026-12-02）：GET 回名单、POST 追加、DELETE 移除、/note 改备注。
   * 状态存在模块级对象里，跨请求成立 —— 断言才能验「加完真的出现了」。
   */
  // 注意：DELETE /regions?id=... 的 URL 末尾不是 /regions，用 includes 而不是 endsWith，
  // 否则会落到下面的兜底分支返回 undefined，client 侧 callApi 直接抛异常（2026-12-02 踩过）。
  if (u.includes('/wilbot/api/regions') && !u.includes('/regions/note') && !u.includes('/regions/probe')) {
    const method = String((init && init.method) || 'GET').toUpperCase()
    if (method === 'POST') {
      let body = {}
      try {
        body = JSON.parse(String((init && init.body) || '{}'))
      } catch {}
      const path = String(body.path || '')
      if (path) {
        regionState.items.push({
          id: `reg-${String(regionState.items.length + 1).padStart(6, 'a')}`,
          path,
          label: String(body.label || ''),
          note: String(body.note || ''),
          createdAt: 1796000000000,
          createdWorkspace: body.createWorkspace !== false,
          workspaceId: body.createWorkspace === false ? '' : 'ws-new',
          sessionCount: 0,
          recent: [],
          groupingOk: body.createWorkspace !== false,
        })
        regionState.items = regionState.items.slice(0, 12)
      }
      return ok({ items: regionState.items, workspaceId: 'ws-new' })
    }
    if (method === 'DELETE') {
      const m = /[?&]id=([^&]+)/.exec(u)
      const id = m ? decodeURIComponent(m[1]) : ''
      regionState.items = regionState.items.filter((it) => it.id !== id)
      return ok({ items: regionState.items, keptWorkspace: false, why: '已从延伸端名单里移除。目录和 DSH 工作区都没动。' })
    }
    return ok({ items: regionState.items, candidates: regionState.candidates })
  }
  if (u.endsWith('/wilbot/api/regions/note')) {
    let body = {}
    try {
      body = JSON.parse(String((init && init.body) || '{}'))
    } catch {}
    for (const it of regionState.items) {
      if (it.id === String(body.id || '')) {
        if (typeof body.label === 'string') it.label = body.label
        if (typeof body.note === 'string') it.note = body.note
      }
    }
    return ok({ items: regionState.items })
  }
  /*
   * 人格端点：GET 回当前状态，POST 按 body 变更后回新状态。
   *
   * 状态存在模块级对象里（personaState），因为「改完再打开要看到改后的值」
   * 这件事必须跨请求成立，否则断言只能验「发出去了」而验不了「生效了」。
   */
  if (u.endsWith('/wilbot/api/persona')) {
    const isPost = String((init && init.method) || 'GET').toUpperCase() === 'POST'
    if (isPost) {
      let body = {}
      try {
        body = JSON.parse(String((init && init.body) || '{}'))
      } catch {}
      if (body.reset === true) personaState.custom = ''
      if (typeof body.text === 'string') personaState.custom = body.text
      if (typeof body.enabled === 'boolean') personaState.enabled = body.enabled
      personaState.customOn = String(personaState.custom || '').trim().length > 0
      personaState.attached = personaState.enabled
        ? ['main'].concat(personaState.customOn ? [] : [])
        : []
      return ok({
        enabled: personaState.enabled,
        custom: personaState.custom,
        customOn: personaState.customOn,
        text: personaState.enabled ? personaState.custom || personaState.builtin : '',
        builtin: personaState.builtin,
        maxChars: 4000,
        attached: personaState.attached,
      })
    }
    return ok({
      enabled: personaState.enabled,
      custom: personaState.custom,
      customOn: personaState.customOn,
      text: personaState.enabled ? personaState.custom || personaState.builtin : '',
      builtin: personaState.builtin,
      maxChars: 4000,
      attached: personaState.attached,
    })
  }
  if (u.includes('/wilbot/api/memory/dream')) {
    return ok({ commandId: 'cmd-1', kind: 'success', text: '🧠 dream 已触发：3 个分组' })
  }
  if (u.endsWith('/wilbot/api/workbench')) {
    return ok({
      cwd: 'D:\\work\\chat',
      recent: [{ sessionId: 's2', title: '旧话题', updatedAt: 200, running: false }],
      files: [
        { name: 'wilbot', dir: true, size: 0 },
        { name: 'AGENTS.md', dir: false, size: 2048 },
      ],
      // 备份概览：面板底部那行「N 份 / 最近什么时候」。给 4 份、最近 2 分钟前。
      backup: {
        dir: 'X\\backups',
        keep: 10,
        total: 4,
        files: [
          { base: 'channels', count: 1, latest: Date.now() - 120000, bytes: 190 },
          { base: 'duty-state', count: 2, latest: Date.now() - 600000, bytes: 9280 },
          { base: 'state', count: 1, latest: Date.now() - 300000, bytes: 324 },
        ],
      },
      backupLogs: [{ time: Date.now() - 90000, text: '已把 state.20261113-221345.json 还原到 state.json' }],
      // 人格摘要（面板收起时只显示这个；正文要展开编辑器才 GET /persona 拿）
      persona: { enabled: true, customOn: false, chars: 742, attached: 1 },
      // 记忆插件探测结果（2026-11-28）：默认为「没有」——
      // 这一版要验的就是「没装时面板上会标一句」，装了反而什么都不显示。
      memory: { tools: [], has: false, note: '没有记忆插件' },
      // 自动整理自查（2026-12-04）：这一行平时只有一句「N 分钟前扫过，整理了 M 个」。
      // 给一个有 swept 的最近一轮，验文案能不能拼对。
      dreamSweep: {
        running: false,
        intervalMs: 900000,
        maxPerRound: 2,
        lastSweepAt: Date.now() - 300000,
        lastRound: { at: Date.now() - 300000, reason: 'timer', scanned: 3, swept: 1, skipped: 2, failed: 0, ms: 1200 },
        totals: { swept: 5, skipped: 12, failed: 0 },
        watching: 4,
        rounds: [],
        logFile: 'F:\\Agent\\dsh对话文件位置\\plugins-data\\wilbot\\dream-sweep.log',
      },
    })
  }
  if (u.endsWith('/wilbot/api/status')) {
    return ok({
      plugin: 'wilbot',
      version: '0.1.0',
      dataDir: 'X',
      channels: [
        { id: 'qq', title: 'QQ', subtitle: 'sub', enabled: false, status: 'demo', note: '' },
        { id: 'bili', title: 'B 站', subtitle: 'sub', enabled: true, status: 'online', note: '已登录：玫琳凯尔' },
      ],
    })
  }
  // B 站「看视频」端点：返回一份和真接口同形状的数据（字段别偷懒，前端全用得上）
  if (u.includes('/wilbot/api/channels/bili/look')) {
    return ok({
      ok: true,
      video: {
        aid: 80433022,
        bvid: 'BV1GJ411x7h7',
        p: 1,
        pages: 1,
        title: '【官方 MV】Never Gonna Give You Up - Rick Astley',
        durText: '3:33',
        owner: '索尼音乐中国',
        viewText: '1.08 亿',
        likeText: '297.7 万',
        replyText: '24.1 万',
        url: 'https://www.bilibili.com/video/BV1GJ411x7h7',
        pic: '',
      },
      comments: {
        ok: true,
        total: 241057,
        list: [
          { rpid: 1, tag: '', name: '老咸鱼A', likeText: '77.6 万', text: '坏消息：被骗了 好消息：真好听' },
          { rpid: 2, tag: 'UP置顶', name: 'UP主', likeText: '1.2 万', text: '感谢大家' },
        ],
      },
    })
  }
  // B 站写操作：draft 只生成草稿（不发），commit 才执行。两边都记账，断言才能证明「没确认就不发」。
  if (u.includes('/wilbot/api/channels/bili/draft')) {
    const body = JSON.parse(String((init && init.body) || '{}'))
    return ok({
      ok: true,
      draft: {
        id: 'bilidr-test-1',
        kind: body.kind || 'comment',
        preview: `在《【官方 MV】Never Gonna Give You Up》BV1GJ411x7h7 发一条评论：\n${body.message || ''}`,
        bvid: 'BV1GJ411x7h7',
        title: '【官方 MV】Never Gonna Give You Up - Rick Astley',
        message: body.message || '',
        expiresInMs: 5 * 60 * 1000,
      },
    })
  }
  if (u.includes('/wilbot/api/channels/bili/commit')) {
    return ok({ ok: true, done: 'comment', bvid: 'BV1GJ411x7h7', rpid: 323736168160 })
  }
  if (u.includes('/wilbot/api/channels/bili/cancel')) {
    return ok({ cancelled: true })
  }
  // B 站值班：GET /duty 返回一份「已经有 1 条待发草稿 + 1 轮报告」的状态，
  // 这样断言能同时验证「设置表单渲染出来」「草稿不点确认不发」「点确认走 /duty/comment」。
  if (u.endsWith('/wilbot/api/duty')) {
    return ok({
      config: {
        enabled: true,
        source: 'feed',
        keywords: [],
        // 老配置只留 times；界面要能自己把它升成时间段（windowOf 的兼容分支）
        times: ['12:30', '21:30'],
        windows: [
          { start: '12:00', end: '14:00' },
          { start: '20:00', end: '23:00' },
        ],
        perRun: 3,
        perDay: 5,
        subtitleOnly: false,
        minDurationSec: 60,
        maxDurationSec: 5400,
        excludeWords: [],
        commentMode: 'draft',
        commentLength: 'medium',
        persona: '',
        maxCommentsPerDay: 2,
        dmUid: '',
        maxDmPerDay: 1,
        provider: '',
        model: '',
      },
      // 模型下拉的数据源：和聊天输入框旁的 ModelPicker 是同一份（llm.listProviders）。
      // 这里给两个 provider，验证分组渲染 + 「跟随默认模型」这一项。
      catalog: {
        groups: [
          { id: 'workbuddy', name: 'WorkBuddy', models: [{ id: 'deepseek-v4.1-flash', name: 'DeepSeek V4.1 Flash', efforts: [] }] },
          { id: 'deepseek-account', name: 'DeepSeek 账号', models: [{ id: 'deepseek-flash', name: 'DeepSeek Flash', efforts: [] }] },
        ],
      },
      running: false,
      todayPicked: 1,
      todayComments: 0,
      todayDm: 0,
      pending: [
        {
          id: 'draft-test-1',
          bvid: 'BV1GJ411x7h7',
          title: '【官方 MV】Never Gonna Give You Up',
          text: '这首真的是童年回忆，副歌一响就跟着哼',
          createdAt: Date.now(),
          status: 'pending',
        },
      ],
      reports: [
        {
          at: Date.now(),
          round: 1,
          items: [
            { bvid: 'BV1GJ411x7h7', title: 'Never Gonna Give You Up', verdict: '值得看', why: '几十年的老梗，MV 还是一样好听', comment: '副歌一响就会哼' },
          ],
          // 私信结果必须显示出来：2026-11-13 用户跑完一轮问「怎么没给我私信」，
          // 当时界面没有这一行，分不清是没配 / 没发 / 发失败。
          dm: { sent: true, why: '' },
          note: '',
        },
        {
          at: Date.now() - 3600_000,
          round: 2,
          items: [{ bvid: 'BV1GJ411x7h7', title: 'Never Gonna Give You Up', verdict: '可以看', why: '听过太多次了', comment: '' }],
          dm: { sent: false, why: '没配私信收件人' },
          note: '',
        },
      ],
      logs: [{ time: Date.now(), text: '第 1 轮：挑了 1 条，攒了 1 条评论草稿' }],
    })
  }
  if (u.includes('/wilbot/api/duty/config')) {
    const body = JSON.parse(String((init && init.body) || '{}'))
    return ok({ config: body, running: false, pending: [], reports: [], logs: [] })
  }
  if (u.includes('/wilbot/api/duty/run')) {
    return ok({ ok: true, round: 2, items: [{ bvid: 'BV1REx46NEc4' }], draftAdded: 1 })
  }
  if (u.includes('/wilbot/api/duty/comment')) {
    return ok({ ok: true, bvid: 'BV1GJ411x7h7', rpid: 99887766, check: { ok: true, visible: false, state: 17 } })
  }
  if (u.includes('/wilbot/api/duty/draft/discard')) {
    return ok({ discarded: true })
  }
  if (u.includes('/wilbot/api/session/main') || u.includes('/wilbot/api/session/topic') || u.includes('/wilbot/api/session/select') || u.includes('/wilbot/api/session/title')) {
    return ok(WILBOT_STATE)
  }
  // 头像：上传/删除都回「当前两张的状态」。上传时把 user 换成 pic/png 的新图。
  if (u.includes('/wilbot/api/avatar')) {
    const isDelete = String((init && init.method) || '').toUpperCase() === 'DELETE'
    return ok({
      avatars: {
        user: isDelete ? null : { kind: 'user', mime: 'image/jpeg', bytes: 2048, updatedAt: 1700000999000 },
        assistant: null,
      },
    })
  }
  // 背景（2026-11-25）：三条路由分开断言，别让「选预设」和「传图」混成一个分支。
  if (u.includes('/wilbot/api/backdrop/image')) {
    const body = init && init.body ? JSON.parse(init.body) : {}
    return ok({
      backdrop: {
        preset: 'none',
        opacity: 0.72,
        custom: { mime: 'image/png', bytes: 4096, updatedAt: 1700000123000 },
      },
      // 顺带把传进来的图记在 calls 里，断言能查到它
      dataUrl: body && body.dataUrl ? 'posted' : '',
    })
  }
  if (u.includes('/wilbot/api/backdrop')) {
    const body = init && init.body ? JSON.parse(init.body) : {}
    return ok({
      backdrop: {
        preset: body && body.preset ? body.preset : 'none',
        // opacity 第二轮起是数字；回不去就按默认 0.72。
        opacity: body && typeof body.opacity === 'number' ? body.opacity : 0.72,
        custom: null,
      },
    })
  }
  // 表情包（2026-11-28）：一个 GET 列表、一个 POST 导入、一个 DELETE 删除。
  if (u.includes('/wilbot/api/stickers/raw')) {
    return { ok: true, status: 200, json: async () => ({}) }
  }
  if (u.includes('/wilbot/api/stickers')) {
    const method = String((init && init.method) || 'GET').toUpperCase()
    if (method === 'DELETE') {
      const id = String(u.split('id=')[1] || '')
      return ok({ ...STICKER_STATE, mine: STICKER_STATE.mine.filter((it) => it.id !== id) })
    }
    if (method === 'POST') {
      const body = JSON.parse(String((init && init.body) || '{}'))
      return ok({
        ...STICKER_STATE,
        mine: STICKER_STATE.mine.concat([
          { id: 'stk-new001', file: 'stk-new001.webp', name: String(body.name || '新图'), mime: 'image/webp' },
        ]),
      })
    }
    return ok(STICKER_STATE)
  }
  // 官方 workbuddy 插件的 usage 文档：**不包 {ok,data}**，就是原样的对象。
  if (u.includes('/plugins/dsh-connect-workbuddy/usage')) {
    return {
      ok: true,
      status: 200,
      json: async () => ({
        status: 'signed-in',
        credits: { total: 2454.78000051, nearestExpiryMs: 1795054705000 },
        checkin: { todayCheckedIn: true, streakDays: 23 },
      }),
    }
  }
  return { ok: false, status: 404, json: async () => ({ ok: false, why: 'nope' }) }
}

await check('client.js 能装载并交出模块', () => {
  runInScope(globalThis.window, fakeDocument, fakeFetch, console)
  if (!loaded) throw new Error('没有调用 __ModuleLoader__.load()')
  if (loaded.id !== 'wilbot') throw new Error(`load id 应为 wilbot，实际 ${loaded.id}`)
  if (typeof loaded.factory !== 'function') throw new Error('load 缺少 factory')
})

let service = null
await check('工厂执行不抛，返回 { inject, apply }', () => {
  service = loaded.factory(requireStub)
  if (!service || typeof service.apply !== 'function') throw new Error('factory 没返回 apply')
  if (!Array.isArray(service.inject) || !service.inject.includes('slots')) {
    throw new Error(`inject 应包含 slots，实际 ${JSON.stringify(service.inject)}`)
  }
})

await check('apply(ctx) 不抛，且注册了两个 slot', () => {
  service.apply(ctx)
  if (injectedSlots.length !== 2) throw new Error(`应 inject 两个 slot，实际 ${injectedSlots.length}`)
  if (!injectedSlots.includes('sidebar.panellist')) throw new Error('缺 sidebar.panellist')
  if (!injectedSlots.includes('main')) throw new Error('缺 main')
})

// 2026-12-02 用户报「怎么没变」的真因：隐藏名单原来只在 WilbotPage 挂载时拉，
// 于是「刷新后没进 wilbot 页」= 名单永远是空的 = 侧栏那几行照旧。
// 侧栏和 wilbot 页开没开毫无关系，所以 apply 阶段就得自己拉一次。
await check('apply 阶段就主动拉 /session 拿隐藏名单（不依赖打开 wilbot 页）', async () => {
  for (let i = 0; i < 6; i += 1) await Promise.resolve()
  await new Promise((r) => setTimeout(r, 0))
  const hit = fakeFetchCalls.some((c) => String(c.url).includes('/wilbot/api/session'))
  if (!hit) {
    throw new Error('apply 里没有拉 /session —— 只在 WilbotPage 挂载时拉，就复现了用户「怎么没变」')
  }
})

await check('sidebar.panellist 与 main 的 id/key 完全一致', () => {
  const side = registrations.find((r) => r.options.name === 'sidebar.panellist')
  const main = registrations.find((r) => r.options.name === 'main')
  if (!side || !main) throw new Error('注册项缺失')
  if (!side.options.id) throw new Error('sidebar.panellist 缺 id')
  if (!main.options.key) throw new Error('main 缺 key')
  if (side.options.id !== main.options.key) {
    throw new Error(`id(${side.options.id}) 与 key(${main.options.key}) 不一致，点图标会抛「面板未注册」`)
  }
  const label = typeof side.options.label === 'function' ? side.options.label() : side.options.label
  if (!label) throw new Error('label 为空')
})

// 2026-11-19 起 inject 只留 slots。
// 起因：用户报「我的 wilbot 去哪了」—— 左栏图标整个消失，而 Host fiberPhase
// 还是 active、四个端点全 200。cordis 的 inject 是「全有或全无」：数组里
// 任何一个名字当下取不到实现，整条 fiber 就 INACTIVE，apply 根本不跑。
// 而 sessions / remote / uiWorkspace / fileUpload 都是「缺了只少个功能」的
// 可选服务，不该拿整个面板陪葬 —— 它们改成 ctx.get() 运行时取，取不到降级。
await check('inject 只声明 slots，其余服务走运行时 ctx.get', () => {
  const names = service.inject
  if (!names.includes('slots')) throw new Error(`inject 缺 slots，实际 ${JSON.stringify(names)}`)
  for (const mustNot of ['sessions', 'remote', 'uiWorkspace', 'fileUpload']) {
    if (names.includes(mustNot)) {
      throw new Error(
        `inject 不该包含 ${mustNot}（取不到就让整条 fiber INACTIVE，面板会整个消失），实际 ${JSON.stringify(names)}`,
      )
    }
  }
})

async function renderPage() {
  const main = registrations.find((r) => r.options.name === 'main')
  const injected = typeof main.options.inject === 'function' ? main.options.inject() : {}
  const tree = await mount(main.component, { ...injected })
  if (!tree || !tree.$$el) throw new Error('面板没有返回元素')
  return tree
}

async function renderActivePartition(tree) {
  const body = tree.props.children[1]
  if (!body || !body.$$el) throw new Error('页面缺 body 容器')
  const kids = (body.props.children || []).filter(Boolean)
  if (kids.length !== 1) throw new Error(`body 应恰好有一个分区，实际 ${kids.length}`)
  const partitionEl = kids[0]
  if (typeof partitionEl.type !== 'function') throw new Error('分区不是可渲染组件')
  const rendered = await mount(partitionEl.type, partitionEl.props || {})
  if (!rendered || !rendered.$$el) throw new Error('分区没有返回元素')
  return { rendered, partitionEl }
}

function collectText(node, out = []) {
  if (node === null || node === undefined || node === false) return out
  if (typeof node === 'string' || typeof node === 'number') {
    out.push(String(node))
    return out
  }
  if (Array.isArray(node)) {
    for (const item of node) collectText(item, out)
    return out
  }
  if (node && typeof node === 'object' && node.props) {
    const kids = node.props.children
    if (kids !== undefined) collectText(kids, out)
  }
  return out
}

function findByClass(node, className, out = []) {
  const seen = out.__seen || (out.__seen = new Set())
  if (!node || typeof node !== 'object') return out
  if (Array.isArray(node)) {
    for (const item of node) findByClass(item, className, out)
    return out
  }
  if (node.props) {
    const cls = node.props.className
    if (typeof cls === 'string' && cls.split(/\s+/).includes(className) && !seen.has(node)) {
      seen.add(node)
      out.push(node)
    }
    findByClass(node.props.children, className, out)
  }
  return out
}

/**
 * 按标签名找宿主元素（input / select / option ...）。
 * 表单类断言离不开它：`.wilbot-duty-form` 里最关键的「关键词框在不在」「时间段几个框」
 * 都是靠标签 + props 判的，光看文本看不出来。
 */
function findByTag(node, tag, out = []) {
  const seen = out.__seen || (out.__seen = new Set())
  if (!node || typeof node !== 'object') return out
  if (Array.isArray(node)) {
    for (const item of node) findByTag(item, tag, out)
    return out
  }
  if (node.type === tag && !seen.has(node)) {
    seen.add(node)
    out.push(node)
  }
  if (node.props) findByTag(node.props.children, tag, out)
  return out
}

/**
 * 在未展开的树里找「类型是某个函数组件」的元素。
 * findByClass 看不透函数组件（它们要 expand 才会渲染），而有些断言需要直接拿到
 * 组件元素自己挂载（比如模型弹出层要点开才有内容）。
 */
function findComponent(node, name, out = []) {
  if (!node || typeof node !== 'object') return out
  if (Array.isArray(node)) {
    for (const item of node) findComponent(item, name, out)
    return out
  }
  if (node.$$el && typeof node.type === 'function' && node.type.name === name) out.push(node)
  if (node.props) findComponent(node.props.children, name, out)
  return out
}

/**
 * 把函数组件展开成宿主元素列表 —— 假 React 不会自动渲染子组件，
 * 想验证 WorkbenchPanel / ModelPicker 这类内部组件，必须先单独挂载它们。
 */
async function expand(node) {
  if (node === null || node === undefined || node === false) return []
  if (Array.isArray(node)) {
    const out = []
    for (const n of node) out.push(...(await expand(n)))
    return out
  }
  if (typeof node !== 'object') return []
  if (!node.$$el) return []
  if (typeof node.type === 'function') {
    const inner = await mount(node.type, node.props || {}, { maxPasses: 8 })
    return await expand(inner)
  }
  const out = [node]
  out.push(...(await expand(node.props && node.props.children)))
  return out
}

await check('面板首次渲染不抛，默认落在聊天分区', async () => {
  const tree = await renderPage()
  const { rendered } = await renderActivePartition(tree)
  const text = collectText(rendered).join(' | ')
  if (!text.includes('新话题')) throw new Error(`聊天分区缺「+ 新话题」按钮：${text}`)
  const inputs = findByClass(rendered, 'wilbot-input')
  if (inputs.length !== 1) throw new Error(`聊天分区缺输入框，实际 ${inputs.length}`)
  // 占位文案有两态：会话就绪前是「可以先把要说的话打在这里…」，
  // 就绪后是「说点什么…」。两种都算对 —— 断言只认「不是空白」。
  const ph = String(inputs[0].props.placeholder || '')
  if (!ph.includes('说点什么') && !ph.includes('可以先把要说的话打在这里')) {
    throw new Error(`输入框占位不对：${ph}`)
  }
})

await check('常驻会话从 /session 恢复，不重复新建', async () => {
  createCalls.length = 0
  const { rendered } = await renderActivePartition(await renderPage())
  const text = collectText(rendered).join(' | ')
  if (!text.includes('当前话题')) throw new Error(`没恢复出常驻会话标题：${text}`)
  if (createCalls.length !== 0) throw new Error(`会话还活着却新建了 ${createCalls.length} 次`)
  const host = await expand(rendered)
  const rows = findByClass(host, 'wilbot-row').filter((n) => n.props['data-active'] === 'true')
  if (rows.length === 0) throw new Error('工作台里没有高亮当前话题')
})

await check('话题列表不显示子代理会话', async () => {
  const { rendered } = await renderActivePartition(await renderPage())
  const text = collectText(rendered).join(' | ')
  if (text.includes('子代理')) throw new Error(`不该显示 subagent：${text}`)
})

await check('话题名跟随 DSH 原生标题（不再截首条消息），手动改过的名字优先', async () => {
  // 2026-11-14 用户反馈「话题的名字不要默认是你好，原工作区的默认命名可以」。
  // 规则：manual=true 用登记表里的名字；否则用 sessions.list 快照里的原生标题
  //      （官方 session-title 的 LLM 摘要）；登记表里的「新话题/当前话题」只是占位，不能盖过原生标题。
  fakeFetchCalls.length = 0
  const sandbox = { firstUserText: '你好' }
  nextSnapshotRecords = [
    { event: { type: 'user/message', seq: 1, time: Date.now(), data: { content: [{ type: 'text', text: sandbox.firstUserText }] } } },
  ]
  const { rendered } = await renderActivePartition(await renderPage())
  const host = await expand(rendered)
  const rows = findByClass(host, 'wilbot-row').filter((n) => n.props['data-active'] !== undefined)
  const labelsOf = (id) => {
    const row = rows.find((n) => n.props.key === id)
    return row ? collectText(row).join('') : ''
  }

  // s2：登记表存的是占位「新话题」，快照里有原生标题「旧话题」→ 必须显示原生标题。
  const s2 = labelsOf('s2')
  if (!s2.includes('旧话题')) throw new Error(`s2 该显示原生标题「旧话题」，实际「${s2}」`)
  if (s2.includes('新话题')) throw new Error(`s2 还在显示占位名「新话题」：${s2}`)

  // s3：manual=true，原生标题是「原生标题-S3」→ 必须显示用户改的「我改的名字」。
  const s3 = labelsOf('s3')
  if (!s3.includes('我改的名字')) throw new Error(`s3 该显示手动改的名字，实际「${s3}」`)
  if (s3.includes('原生标题-S3')) throw new Error(`s3 被原生标题盖掉了：${s3}`)

  // 最关键的一条：**话题行里**不该出现「你好」这种截首条消息的标题，
  // 也不该有任何人自动往 /session/title 写名字（只有右键改名才会写）。
  // 只看话题行 —— 聊天正文里出现「你好」是正常的（那是用户真的说的话）。
  const rowLabels = rows.map((n) => collectText(n).join('')).join(' | ')
  if (/(^|\|)\s*你好\s*(\||$)/.test(rowLabels)) {
    throw new Error(`话题行里出现了「你好」这种截断标题：${rowLabels}`)
  }
  const autoTitle = fakeFetchCalls.filter((c) => String(c.url).includes('/session/title'))
  if (autoTitle.length > 0) throw new Error(`不该自动调用 /session/title，实际调了 ${autoTitle.length} 次`)
})

await check('模型选择器在场，显示模型名与推理等级', async () => {
  const { rendered } = await renderActivePartition(await renderPage())
  const host = await expand(rendered)
  const btns = findByClass(host, 'wilbot-model-btn')
  if (btns.length !== 1) throw new Error(`应有 1 个模型按钮，实际 ${btns.length}`)
  const text = collectText(btns[0]).join(' ')
  if (!text.includes('DeepSeek-V4.1-Flash')) throw new Error(`模型名没读到：${text}`)
  if (!text.includes('max')) throw new Error(`推理等级没读到：${text}`)
})

await check('点开模型面板能看到全部模型与推理等级，且能调 selectModel', async () => {
  // 模型选择器是 ChatPartition 里的函数组件，findByClass 看不透它，
  // 必须先按组件名把它从树里取出来，再单独挂载（这样才点得到它自己的按钮）。
  const page = await renderPage()
  const chatEl = findComponent(page, 'ChatPartition')[0]
  if (!chatEl) throw new Error('页面里找不到 ChatPartition')
  const chatTree = await mount(chatEl.type, chatEl.props || {}, { maxPasses: 16 })
  const pickerEl = findComponent(chatTree, 'ModelPicker')[0]
  if (!pickerEl) throw new Error('聊天分区里没有渲染 ModelPicker')

  let clicked = false
  const tree = await mount(pickerEl.type, pickerEl.props || {}, {
    maxPasses: 20,
    act: (t) => {
      const btn = findByClass(t, 'wilbot-model-btn')[0]
      if (btn && typeof btn.props.onClick === 'function') {
        btn.props.onClick()
        clicked = true
      }
    },
  })
  if (!clicked) throw new Error('没找到模型按钮，无法点开')

  const text = collectText(tree).join(' | ')
  for (const need of ['DeepSeek-V4.1-Flash', 'GLM-5.3', '推理等级', 'Max']) {
    if (!text.includes(need)) throw new Error(`弹出层缺「${need}」：${text}`)
  }

  // 点一个别的模型，应当真的调 selectModel。
  selectModelCalls.length = 0
  const rows = findByClass(tree, 'wilbot-pop-row')
  const target = rows.find((r) => collectText(r).join('').includes('GLM-5.3'))
  if (!target) throw new Error('弹出层里找不到 GLM-5.3 这一行')
  await target.props.onClick()
  await tick()
  if (selectModelCalls.length !== 1) throw new Error(`应调 1 次 selectModel，实际 ${selectModelCalls.length}`)
  const call = selectModelCalls[0]
  if (call.provider !== 'workbuddy' || call.model !== 'glm-5.3') {
    throw new Error(`selectModel 参数不对：${JSON.stringify(call)}`)
  }
  if (call.sessionId !== 's1') throw new Error(`selectModel 的 sessionId 应为 s1，实际 ${call.sessionId}`)

  // 点推理等级，应当带 reasoningEffort。
  selectModelCalls.length = 0
  const efforts = findByClass(tree, 'wilbot-effort')
  const low = efforts.find((e) => collectText(e).join('').trim() === 'Low')
  if (!low) throw new Error('弹出层里找不到 Low 这一档')
  await low.props.onClick()
  await tick()
  if (selectModelCalls.length !== 1) throw new Error(`点推理等级应调 selectModel，实际 ${selectModelCalls.length}`)
  if (selectModelCalls[0].reasoningEffort !== 'low') {
    throw new Error(`推理等级参数不对：${JSON.stringify(selectModelCalls[0])}`)
  }
})

await check('工作台面板只剩「状态 + 话题」，下半部分（其他会话/文件）已撤掉', async () => {
  const { rendered } = await renderActivePartition(await renderPage())
  const host = await expand(rendered)
  const bench = findByClass(host, 'wilbot-bench')
  if (bench.length !== 1) throw new Error(`应有 1 个工作台面板，实际 ${bench.length}`)
  const text = collectText(bench[0]).join(' | ')
  for (const need of ['工作台', '状态', '话题', '旧话题']) {
    if (!text.includes(need)) throw new Error(`工作台缺「${need}」：${text}`)
  }
  // 用户 m03242 明确要求「下半部分彻底撤掉」，不是折叠保留。
  for (const gone of ['工作台其他会话', '文件', 'AGENTS.md']) {
    if (text.includes(gone)) throw new Error(`工作台还在显示「${gone}」，应彻底撤掉：${text}`)
  }
})

await check('工作台不再显示备份块（用户 2026-11-20：留着功能，但面板里不想看见）', async () => {
  const { rendered } = await renderActivePartition(await renderPage())
  const host = await expand(rendered)
  const bench = findByClass(host, 'wilbot-bench')[0]
  if (!bench) throw new Error('找不到工作台面板')
  const text = collectText(bench).join(' | ')
  // 用户 2026-11-13 曾点单「先做数据自动备份」并让面板显示份数；
  // 2026-11-20 改口：「那你留着吧，但是我不想在面板里看见这个了」。
  // → 备份功能本身不动（lib/backup.js 照旧在写前快照），只是界面上不再摆。
  // 这条断言就是守这个边界：功能区还在，这一块必须不在了。
  if (text.includes('备份')) throw new Error(`工作台不该再显示备份块：${text}`)
  if (text.includes('每个最多留')) throw new Error(`不该再显示保留上限：${text}`)
  if (text.includes('还原到')) throw new Error(`不该再显示还原留痕：${text}`)
  // 反向守：人格、头像这些同级的区块还在（别把整段 sec 一起删掉了）。
  if (!text.includes('人格')) throw new Error(`人格块被误删了：${text}`)
  if (!text.includes('头像')) throw new Error(`头像块被误删了：${text}`)
})

await check('布局：工作台在右侧（与消息区同级），不在输入框下方', async () => {  const { rendered } = await renderActivePartition(await renderPage())
  // .wilbot-chat 的直接子元素里必须有一层 .wilbot-stage，且它是 row 容器。
  const stage = findByClass(rendered, 'wilbot-stage')
  if (stage.length !== 1) throw new Error(`应有 1 个 .wilbot-stage，实际 ${stage.length}`)
  const chat = findByClass(rendered, 'wilbot-chat')[0]
  if (!chat) throw new Error('找不到 .wilbot-chat')
  const chatKids = (chat.props.children || []).filter(Boolean)
  if (!chatKids.includes(stage[0])) throw new Error('stage 不是 .wilbot-chat 的直接子元素')
  // stage 里应当恰好两个：.wilbot-main（左）+ .wilbot-bench（右）。
  //
  // 2026-11-21 起多了一个 .wilbot-bench-backdrop（窄屏抽屉的遮罩，宽屏 display:none）。
  // 它是纯装饰层，不算「布局块」，所以先把它滤掉再数 —— 但反过来要守住
  // 「遮罩要么不存在、要么紧跟在主栏之后」，别让它挤到主栏前面去挡消息。
  const stageAll = (stage[0].props.children || []).filter(Boolean)
  const backdrops = stageAll.filter((c) => c && c.props && c.props.className === 'wilbot-bench-backdrop')
  if (backdrops.length > 1) throw new Error(`抽屉遮罩最多 1 个，实际 ${backdrops.length}`)
  const stageKids = stageAll.filter((c) => !(c && c.props && c.props.className === 'wilbot-bench-backdrop'))
  if (stageKids.length !== 2) throw new Error(`工作台必须与消息区同级共 2 个，实际 ${stageKids.length}`)
  if (!findByClass(stageKids[0], 'wilbot-main').length) throw new Error('stage 第一个子元素不是 .wilbot-main')
  // 工作台是函数组件元素，未展开时 findByClass 看不透，按组件名找。
  if (!findComponent(stageKids[1], 'WorkbenchPanel').length) throw new Error('stage 第二个子元素不是工作台面板（工作台不在右侧）')
  // 工作台绝不能是 .wilbot-conv 的子元素（否则会塌到输入框下方被裁掉）。
  const conv = findByClass(rendered, 'wilbot-conv')[0]
  if (conv && findByClass(conv, 'wilbot-bench').length) throw new Error('工作台被放进了 .wilbot-conv，会塌到输入框下方')
})

await check('布局：模型选择器在输入行里，不在顶栏', async () => {
  const { rendered } = await renderActivePartition(await renderPage())
  const bar = findByClass(rendered, 'wilbot-composer-bar')
  if (bar.length !== 1) throw new Error(`应有 1 个 .wilbot-composer-bar，实际 ${bar.length}`)
  if (!findComponent(bar[0], 'ModelPicker').length) throw new Error('输入行里没有 ModelPicker')
  const cap = findByClass(rendered, 'wilbot-chatcap')[0]
  if (!cap) throw new Error('找不到 .wilbot-chatcap')
  if (findComponent(cap, 'ModelPicker').length) throw new Error('模型选择器还在顶栏里，应搬进输入行')
  // 发送按钮与模型选择器同一行。
  if (!findByClass(bar[0], 'wilbot-send').length) throw new Error('发送按钮不在输入行里')
})

await check('模型选择器旁边显示 WorkBuddy 积分（读官方插件接口）', async () => {
  const { rendered } = await renderActivePartition(await renderPage())
  const bar = findByClass(rendered, 'wilbot-composer-bar')[0]
  if (!bar) throw new Error('找不到 .wilbot-composer-bar')
  const badge = findByClass(bar, 'wilbot-credits')[0]
  if (!badge) throw new Error('输入行里没有积分徽标')
  const text = collectText(badge).join(' ')
  if (!text.includes('2,455')) throw new Error(`积分数值没格式化对：${text}`)
  // 必须和模型选择器同一行、且紧挨着它（用户 m02618 指定位置）。
  if (!findComponent(bar, 'ModelPicker').length) throw new Error('积分那一行里没有模型选择器')
  const cap = findByClass(rendered, 'wilbot-chatcap')[0]
  if (cap && findByClass(cap, 'wilbot-credits').length) throw new Error('积分还在顶栏里，应搬到模型选择器旁边')
  const asked = fakeFetchCalls.some((c) => c.url.includes('/plugins/dsh-connect-workbuddy/usage'))
  if (!asked) throw new Error('没有去读官方 workbuddy 的 usage 接口')
})

await check('跟随当前话题时调 follow 且开 assistantStream', async () => {
  followCalls.length = 0
  await renderActivePartition(await renderPage())
  if (followCalls.length === 0) throw new Error('没有调用 follow')
  const p = followCalls[0]
  if (!p || !p.address || p.address.kind !== 'session') throw new Error(`follow 缺 address.session：${JSON.stringify(p)}`)
  if (p.address.sessionId !== 's1') throw new Error(`follow 的 sessionId 应为 s1，实际 ${p.address.sessionId}`)
  if (p.assistantStream !== true) throw new Error('follow 必须开 assistantStream，否则拿不到逐字流')
})

await check('消息列表有日期分隔，同一回合的 assistant 分步合并成一条', async () => {
  // 造历史：昨天（user → assistant → assistant 连着说），今天一条 user。
  // 期望：2 个 .wilbot-day；昨天那两条 assistant 并成一行（2026-11-14 起 mergeAssistantSteps 做这件事）；
  //      所以总共只剩 3 行消息：user / 合并后的 assistant / user。
  const now = Date.now()
  const yest = now - 24 * 60 * 60 * 1000
  const ev = (seq, time, msg) => ({ event: { type: msg.type, seq, time, data: msg.data } })
  nextSnapshotRecords = [
    ev(1, yest, { type: 'user/message', data: { content: [{ type: 'text', text: '昨天的第一句' }] } }),
    ev(2, yest + 1000, { type: 'assistant/message', data: { message: { content: [{ type: 'text', text: '昨天我回的第一段' }] } } }),
    ev(3, yest + 2000, { type: 'assistant/message', data: { message: { content: [{ type: 'text', text: '昨天我接着说的第二段' }] } } }),
    ev(4, now, { type: 'user/message', data: { content: [{ type: 'text', text: '今天问一句' }] } }),
  ]

  const page = await renderPage()
  const body = page.props.children[1]
  const partitionEl = (body.props.children || []).filter(Boolean)[0]
  const rendered = await mount(partitionEl.type, partitionEl.props || {}, {
    maxPasses: 20,
    act: (t) => {
      // follow 是异步吐帧的，等日期分隔真的渲出来再断言（return false = 下轮重试）
      if (!findByClass(t, 'wilbot-day').length) return false
    },
  })

  const days = findByClass(rendered, 'wilbot-day')
  if (days.length !== 2) throw new Error(`应有 2 个日期分隔（昨天/今天），实际 ${days.length}`)
  const dayTexts = days.map((n) => collectText(n).join(''))
  if (!dayTexts.includes('昨天')) throw new Error(`日期分隔里没有「昨天」：${dayTexts.join(' / ')}`)
  if (!dayTexts.includes('今天')) throw new Error(`日期分隔里没有「今天」：${dayTexts.join(' / ')}`)

  // 合并发生在渲染层（mergeAssistantSteps），所以看 MessageRow 元素数量最准。
  const rows = findComponent(rendered, 'MessageRow')
  if (rows.length !== 3) {
    const summary = rows.map((r) => `${r.props.message.role}:${String(r.props.message.text || '').slice(0, 10)}`)
    throw new Error(`应合并成 3 行（user/assistant/user），实际 ${rows.length} 行：${JSON.stringify(summary)}`)
  }
  const mergedText = String(rows[1].props.message.text || '')
  if (!mergedText.includes('第一段') || !mergedText.includes('第二段')) {
    throw new Error(`合并后两段正文都该在，实际「${mergedText}」`)
  }

  // data-lead 机制还在（连续 user 时仍要收窄间距），只是 assistant 已经被合并掉了。
  const host = await expand(rendered)
  const msgs = findByClass(host, 'wilbot-msg')
  const leads = msgs.map((n) => n.props['data-lead'])
  if (leads[0] !== 'first') throw new Error(`第一条应是 first，实际 ${leads[0]}`)
  // 合并的那条，时间节点仍在 DOM 里，是靠 CSS 隐藏的（不能断言「没渲染」）。
  // 所以查样式表里那条规则在不在，而不是查元素在不在。
  const css = injectedStyles.map((s) => String(s.textContent || '')).join('\n')
  if (!/\[data-lead='same'\]\s+\.wilbot-msg-time\s*\{[^}]*display:\s*none/.test(css)) {
    throw new Error('样式里缺「合并消息不重复显示时间」这条规则')
  }
})


await check('工具胶囊默认折叠成一行摘要，点开才展开明细（A 档）', async () => {
  // 2026-11-14 用户：「我推荐 A：既保留"我干了什么"的可追溯性，又不会每次回答下面挂十几条胶囊」
  // 规则：多个工具 → 只显示一颗「⚙ N 次工具」，点一下展开去重后的明细；只调了一个 → 直接显示那个名字。
  const toolNames = ['memory_search', 'memory_search', 'pwsh', 'glob', 'grep', 'workbench_recall']
  nextSnapshotRecords = [
    {
      event: {
        type: 'assistant/message',
        seq: 1,
        time: Date.now(),
        data: {
          message: {
            content: [
              { type: 'text', text: '这条回复调了几个工具' },
              ...toolNames.map((name) => ({ type: 'tool-call', name })),
            ],
          },
        },
      },
    },
  ]

  const page = await renderPage()
  const body = page.props.children[1]
  const partitionEl = (body.props.children || []).filter(Boolean)[0]
  const rendered = await mount(partitionEl.type, partitionEl.props || {}, {
    maxPasses: 20,
    act: (t) => {
      // 等 follow 的 snapshot 帧把消息喂进来（ToolChips 藏在 MessageRow 里，
      // 未展开时树里只有 MessageRow 元素，所以这里按 MessageRow 找）。
      if (!findComponent(t, 'MessageRow').length) return false
    },
  })

  const rowEl = findComponent(rendered, 'MessageRow')[0]
  if (!rowEl) throw new Error('回复里的消息行没渲染出来（找不到 MessageRow）')
  const rowTree = await mount(rowEl.type, rowEl.props || {}, { maxPasses: 6 })
  const chipsEl = findComponent(rowTree, 'ToolChips')[0]
  if (!chipsEl) throw new Error('消息行里没有工具胶囊（找不到 ToolChips）')

  // —— 收起态：只该有一颗可点的摘要 ——
  const closed = await mount(chipsEl.type, chipsEl.props || {}, { maxPasses: 6 })
  const closedChips = findByClass(closed, 'wilbot-chip')
  if (closedChips.length !== 1) {
    throw new Error(`收起时应有 1 颗胶囊，实际 ${closedChips.length}：${collectText(closed).join(' | ')}`)
  }
  const closedText = collectText(closed).join('')
  if (!closedText.includes('6 次工具')) throw new Error(`摘要文案应为「⚙ 6 次工具」，实际「${closedText}」`)
  if (findByClass(closed, 'wilbot-chip-toggle').length !== 1) throw new Error('收起时那颗应该是可点的摘要按钮')
  if (closedText.includes('memory_search')) throw new Error('收起时不该露出具体工具名')

  // —— 展开态：点一下，摘要 + 去重后的 5 条明细 ——
  const opened = await mount(chipsEl.type, chipsEl.props || {}, {
    maxPasses: 8,
    act: (t) => {
      const btn = findByClass(t, 'wilbot-chip-toggle')[0]
      if (!btn) return false
      btn.props.onClick()
    },
  })
  const openText = collectText(opened).join(' | ')
  for (const name of ['memory_search', 'pwsh', 'glob', 'grep', 'workbench_recall']) {
    if (!openText.includes(name)) throw new Error(`展开后缺工具「${name}」：${openText}`)
  }
  // memory_search 调了两次，必须合并成「×2」而不是出现两条
  const searchChips = findByClass(opened, 'wilbot-chip').filter((n) => collectText(n).join('').includes('memory_search'))
  if (searchChips.length !== 1) throw new Error(`重复调用的工具应合并成一条（带 ×2），实际 ${searchChips.length} 条`)
  if (!collectText(searchChips[0]).join('').includes('×2')) throw new Error('重复调用的次数没标出来')

  // —— 只有一个工具时不折叠：那本来就只是一条 ——
  const single = await mount(chipsEl.type, { tools: ['pwsh'] }, { maxPasses: 4 })
  const singleChips = findByClass(single, 'wilbot-chip')
  if (singleChips.length !== 1) throw new Error(`单个工具应只渲 1 颗胶囊，实际 ${singleChips.length}`)
  if (!collectText(single).join('').includes('pwsh')) throw new Error('单个工具时应该直接显示工具名')
  if (findByClass(single, 'wilbot-chip-toggle').length !== 0) throw new Error('单个工具时不该出现折叠按钮')
})

await check('一个回合里几十条 assistant 分步消息合并成一条（不再几十行胶囊）', async () => {
  // 2026-11-14 用户第二次说「怎么还有这么长」，截图里是几十行「⚙ glob」「⚙ pwsh」。
  // 根因：模型每走一步吐一条 assistant/message，大多只带一个工具、正文为空。
  // 期望：同一回合（连续 assistant、同一天）并成一条 —— 一条气泡 + 一颗「⚙ N 次工具」。
  const now = Date.now()
  const ev = (seq, time, msg) => ({ event: { type: msg.type, seq, time, data: msg.data } })
  // 一个 user + 6 条 assistant 分步（只有最后一条带正文）+ 另一个 user
  nextSnapshotRecords = [
    ev(1, now, { type: 'user/message', data: { content: [{ type: 'text', text: '帮我看看' }] } }),
    ev(2, now + 100, { type: 'assistant/message', data: { message: { content: [{ type: 'tool-call', name: 'glob' }] } } }),
    ev(3, now + 200, { type: 'assistant/message', data: { message: { content: [{ type: 'tool-call', name: 'grep' }] } } }),
    ev(4, now + 300, { type: 'assistant/message', data: { message: { content: [{ type: 'tool-call', name: 'pwsh' }] } } }),
    ev(5, now + 400, { type: 'assistant/message', data: { message: { content: [{ type: 'tool-call', name: 'pwsh' }] } } }),
    ev(6, now + 500, { type: 'assistant/message', data: { message: { content: [{ type: 'tool-call', name: 'workbench_read' }] } } }),
    ev(7, now + 600, { type: 'assistant/message', data: { message: { content: [{ type: 'text', text: '看完了，没问题。' }] } } }),
    ev(8, now + 700, { type: 'user/message', data: { content: [{ type: 'text', text: '好的' }] } }),
  ]

  const page = await renderPage()
  const body = page.props.children[1]
  const partitionEl = (body.props.children || []).filter(Boolean)[0]
  const rendered = await mount(partitionEl.type, partitionEl.props || {}, {
    maxPasses: 20,
    act: (t) => {
      if (!findComponent(t, 'MessageRow').length) return false
    },
  })

  const rows = findComponent(rendered, 'MessageRow')
  // 4 条事件合并后应只剩 3 行：user「帮我看看」/ 合并后的 assistant / user「好的」
  if (rows.length !== 3) {
    const summary = rows.map((r) => `${r.props.message.role}:${(r.props.message.text || '').slice(0, 8)}`)
    throw new Error(`应合并成 3 行（user/assistant/user），实际 ${rows.length} 行：${JSON.stringify(summary)}`)
  }
  const merged = rows[1].props.message
  if (merged.role !== 'assistant') throw new Error(`中间那行应是 assistant，实际 ${merged.role}`)
  if (!String(merged.text).includes('看完了')) throw new Error('合并后丢了正文')
  if ((merged.tools || []).length !== 5) throw new Error(`合并后工具应累加到 5 次，实际 ${(merged.tools || []).length}`)

  // 展开这一行，确认只有一颗折叠胶囊
  // 注意：MessageRow 渲出来的 ToolChips 仍是「函数组件元素」，findByClass 看不透，
  // 必须先按组件名找出来再单独挂载，否则这里永远是 0 颗（2026-11-14 踩过）。
  const rowTree = await mount(rows[1].type, rows[1].props, { maxPasses: 6 })
  const chipsEl2 = findComponent(rowTree, 'ToolChips')[0]
  if (!chipsEl2) throw new Error('合并后的行里没有 ToolChips')
  const chipsTree = await mount(chipsEl2.type, chipsEl2.props || {}, { maxPasses: 4 })
  const chips = findByClass(chipsTree, 'wilbot-chip')
  if (chips.length !== 1) throw new Error(`合并后的行应只剩 1 颗胶囊，实际 ${chips.length}`)
  if (!collectText(chipsTree).join('').includes('5 次工具')) {
    throw new Error(`摘要应为「⚙ 5 次工具」：${collectText(chipsTree).join('')}`)
  }
})

await check('发送按钮在草稿为空时禁用', async () => {
  const { rendered } = await renderActivePartition(await renderPage())
  const sends = findByClass(rendered, 'wilbot-send')
  if (sends.length !== 1) throw new Error(`应有 1 个发送按钮，实际 ${sends.length}`)
  if (sends[0].props.disabled !== true) throw new Error('草稿为空时发送按钮应禁用')
})

await check('面板 inject 把 sessions / remote / api 传给了页面', () => {
  const main = registrations.find((r) => r.options.name === 'main')
  const injected = typeof main.options.inject === 'function' ? main.options.inject() : {}
  if (injected.sessions !== fakeSessions) throw new Error('inject 没有把 sessions 传进去')
  if (injected.remote !== fakeRemoteSession) throw new Error('inject 没有把 remote.session 传进去')
  if (injected.uiWorkspace !== fakeUiWorkspace) throw new Error('inject 没有把 uiWorkspace 传进去')
  if (typeof injected.api !== 'string' || !injected.api) throw new Error('inject 缺 api 前缀')
})

await check('新话题落在 wilbot 自己的目录（读 /session 返回的 home）', async () => {
  createCalls.length = 0
  const { rendered } = await renderActivePartition(await renderPage())
  const host = await expand(rendered)
  const btn = findByClass(host, 'wilbot-btn').find((n) => collectText(n).join('').includes('新话题'))
  if (!btn) throw new Error('找不到「+ 新话题」按钮')
  btn.props.onClick()
  await new Promise((r) => setTimeout(r, 0))
  if (createCalls.length !== 1) throw new Error(`点新话题应建 1 个会话，实际 ${createCalls.length}`)
  const cwd = createCalls[0] && createCalls[0].cwd
  if (cwd !== 'D:\\work\\wilbot') throw new Error(`新话题 cwd 不对：${cwd}`)
})

/*
 * 2026-11-25 用户报：手机上装完 wilbot，面板一打开，**原工作区凭空多出一个会话**。
 * 根因：启动 effect 在「登记表里的会话在本机不存在」时，先拿 `items[0].cwd` 兜底，
 * 再 `sessions.create({cwd})` —— 于是照着宿主里第一条会话的目录建了一条新会话。
 * 正确行为：cwd 只能取 wilbot 自己的 home；能复用同目录的空会话就别新建。
 */
await check('换设备启动：不借用别的会话目录新建（用户 2026-11-25「原工作区凭空多出一个会话」）', async () => {
  createCalls.length = 0
  // 模拟另一台设备：登记表里还是老 id（s1 换成了别的 id），本机列表里只有一条别人的会话。
  const realMain = WILBOT_STATE.mainSessionId
  WILBOT_STATE.mainSessionId = 'session-from-another-device'
  nextListItems = [{ sessionId: 'someone-else', cwd: 'D:\\work\\聊天', blank: false }]
  try {
    await renderActivePartition(await renderPage())
    if (createCalls.length !== 1) throw new Error(`应当建 1 个会话，实际 ${createCalls.length}`)
    const cwd = createCalls[0] && createCalls[0].cwd
    if (cwd === 'D:\\work\\聊天') {
      throw new Error('又照着「列表第一条」的目录建会话了 —— 这正是用户说的「原工作区凭空多出一个会话」')
    }
    if (cwd !== 'D:\\work\\wilbot') throw new Error(`新建会话的 cwd 应取 home，实际 ${cwd}`)
  } finally {
    WILBOT_STATE.mainSessionId = realMain
    nextListItems = null
  }
})

await check('换设备启动：home 目录里已有空会话就复用，不再新建', async () => {
  createCalls.length = 0
  const realMain = WILBOT_STATE.mainSessionId
  WILBOT_STATE.mainSessionId = 'session-from-another-device'
  // 本机列表里有一条 blank 且 cwd 正好是 wilbot home 的会话 —— 应当直接接管它。
  nextListItems = [
    { sessionId: 'someone-else', cwd: 'D:\\work\\聊天', blank: false },
    { sessionId: 'reusable-blank', cwd: 'D:\\work\\wilbot', blank: true },
  ]
  try {
    const { rendered } = await renderActivePartition(await renderPage())
    if (createCalls.length !== 0) throw new Error(`有可复用的空会话却新建了 ${createCalls.length} 个`)
    // 复用的会话不在假登记表的 topics 里，所以没有对应的话题行；
    // 这里验「面板确实把它当成了当前会话」—— 输入框 Placeholder 只在 activeId 有值时才变。
    const inputs = findByClass(rendered, 'wilbot-input')
    if (inputs.length !== 1) throw new Error(`聊天分区缺输入框，实际 ${inputs.length}`)
    const ph = String(inputs[0].props.placeholder || '')
    if (!ph.includes('说点什么')) throw new Error(`复用的会话没被当成当前会话（占位：${ph}）`)
  } finally {
    WILBOT_STATE.mainSessionId = realMain
    nextListItems = null
  }
})

await check('工作台有「在原生界面打开当前话题」入口，点了会调 uiWorkspace.openSession', async () => {
  openSessionCalls.length = 0
  const { rendered } = await renderActivePartition(await renderPage())
  const host = await expand(rendered)
  const link = findByClass(host, 'wilbot-mini-link')
  if (link.length !== 1) throw new Error(`应有 1 个原生界面入口，实际 ${link.length}`)
  const text = collectText(link[0]).join('')
  if (!text.includes('原生界面')) throw new Error(`入口文案不对：${text}`)
  link[0].props.onClick()
  if (openSessionCalls.length !== 1) throw new Error(`应调用 1 次 openSession，实际 ${openSessionCalls.length}`)
  if (openSessionCalls[0] !== 's1') throw new Error(`openSession 传的会话不对：${openSessionCalls[0]}`)
})

/**
 * 取「已带上真实 props」的 WorkbenchPanel 元素。
 * WorkbenchPanel 是 ChatPartition 的孙组件，findComponent(page,…) 看不进去，
 * 必须先挂 ChatPartition 再在它渲染出来的树里找。
 */
async function benchElement() {
  const { rendered } = await renderActivePartition(await renderPage())
  const panel = findComponent(rendered, 'WorkbenchPanel')[0]
  if (!panel) throw new Error('找不到 WorkbenchPanel（工作台没渲染出来）')
  return panel
}

await check('话题行右键出菜单：改名 / 在原生界面打开 / 删除', async () => {
  const { rendered } = await renderActivePartition(await renderPage())
  const host = await expand(rendered)
  const rows = findByClass(host, 'wilbot-row').filter((n) => n.props['data-active'] !== undefined)
  if (rows.length < 2) throw new Error(`话题行应有 2 行，实际 ${rows.length}`)
  const row = rows.find((n) => collectText(n).join('').includes('当前话题'))
  if (!row) throw new Error('找不到「当前话题」这一行')
  if (typeof row.props.onContextMenu !== 'function') throw new Error('话题行没有 onContextMenu')
  row.props.onContextMenu({ preventDefault() {}, clientX: 100, clientY: 200 })
  await new Promise((r) => setTimeout(r, 0))
  // 菜单是组件内部 state，必须重新挂载那一层才看得到；直接展开新树。
  const panelEl = findComponent(rendered, 'WorkbenchPanel')[0]
  if (!panelEl) throw new Error('找不到 WorkbenchPanel')
  const menuTree = await mount(panelEl.type, panelEl.props, {
    act: (tree) => {
      const r = findByClass(tree, 'wilbot-row').find((n) => collectText(n).join('').includes('当前话题'))
      if (!r) return false
      r.props.onContextMenu({ preventDefault() {}, clientX: 100, clientY: 200 })
    },
  })
  const menu = findByClass(menuTree, 'wilbot-menu')
  if (menu.length !== 1) throw new Error(`右键后应有 1 个菜单，实际 ${menu.length}`)
  const labels = findByClass(menu[0], 'wilbot-menu-item').map((n) => collectText(n).join(''))
  for (const need of ['改名', '在原生界面打开', '删除话题']) {
    if (!labels.includes(need)) throw new Error(`菜单缺「${need}」：${JSON.stringify(labels)}`)
  }
  // 删除项必须是危险色（data-danger），避免和普通项混在一起点错。
  const danger = findByClass(menu[0], 'wilbot-menu-item').filter((n) => n.props['data-danger'] === 'true')
  if (danger.length !== 1) throw new Error(`应恰好 1 个危险项，实际 ${danger.length}`)
})

await check('右键菜单贴着窗口底/右边时不越界，且能上下滚动（用户 2026-12-01）', async () => {
  // 用户原话：「我在话题这右键，但是下面的界面被挡住了，我希望右键点出来的界面也可以上下滑动」。
  // 两件事一起验：
  //   ① CSS 必须有 max-height + overflow-y auto（没有上限就只能画到屏幕外）；
  //   ② 落点必须按视口夹（右边放不下往左挪、下面放不下翻到鼠标上方，并给出 maxHeight）。
  // 依赖 window.innerWidth=1024 / innerHeight=700（见文件顶部的假 window）。
  const css = injectedStyles.map((s) => String(s.textContent || '')).join('\n')
  const menuRule = css.match(/\.wilbot-menu\s*\{[^}]*\}/)
  if (!menuRule) throw new Error('样式里找不到 .wilbot-menu 规则')
  const rule = menuRule[0]
  if (!/overflow-y\s*:\s*auto/.test(rule)) throw new Error(`.wilbot-menu 缺 overflow-y: auto，菜单超长不会滚动：${rule}`)
  if (!/max-height\s*:/.test(rule)) throw new Error(`.wilbot-menu 缺 max-height，菜单会画到视口外：${rule}`)

  const cases = [
    // [描述, clientX, clientY, 期望 x, 期望 y, 说明]
    ['常规位置不挪', 100, 200, 100, 200],
    ['贴底边要翻到上方', 100, 690, 100, 558],
    ['贴右边要往左挪', 1000, 200, 832, 200],
    ['右下角两边一起躲', 1000, 690, 832, 558],
  ]
  for (const [label, cx, cy, wantX, wantY] of cases) {
    // WorkbenchPanel 只在聊天分区里、且要先把 ChatPartition 挂起来才能找到（benchElement 干这个）。
    const panelEl = await benchElement()
    const tree = await mount(panelEl.type, panelEl.props, {
      act: (t) => {
        const r = findByClass(t, 'wilbot-row').find((n) => n.props['data-active'] !== undefined)
        if (!r) return false
        r.props.onContextMenu({ preventDefault() {}, clientX: cx, clientY: cy })
      },
    })
    const m = findByClass(tree, 'wilbot-menu')[0]
    if (!m) throw new Error(`${label}：右键后没有菜单`)
    const st = m.props.style || {}
    const gotX = parseFloat(st.left)
    const gotY = parseFloat(st.top)
    if (!Number.isFinite(gotX) || !Number.isFinite(gotY)) throw new Error(`${label}：菜单坐标不是数字 ${JSON.stringify(st)}`)
    if (gotX !== wantX) throw new Error(`${label}：left 应为 ${wantX}，实际 ${gotX}`)
    if (gotY !== wantY) throw new Error(`${label}：top 应为 ${wantY}，实际 ${gotY}`)
    // 落点 + 现算高度必须还在视口内（这是「不被挡住」的硬判据）
    const maxH = parseFloat(st.maxHeight)
    if (!Number.isFinite(maxH) || maxH < 80) throw new Error(`${label}：maxHeight 不合理 ${st.maxHeight}`)
    if (gotY + maxH > 700) throw new Error(`${label}：菜单底边仍越界 (top ${gotY} + maxH ${maxH} > 700)`)
    if (gotX + 168 > 1024) throw new Error(`${label}：菜单右边仍越界 (left ${gotX} + 168 > 1024)`)
  }
})

await check('右键 → 改名：行内变输入框，提交走 /session/title', async () => {
  fakeFetchCalls.length = 0
  const panelEl = await benchElement()
  const tree = await mount(panelEl.type, panelEl.props, {
    acts: [
      // 第一轮：在话题行上右键，菜单出来。
      (t) => {
        const r = findByClass(t, 'wilbot-row').find((n) => collectText(n).join('').includes('当前话题'))
        if (!r) return false
        r.props.onContextMenu({ preventDefault() {}, clientX: 10, clientY: 10 })
      },
      // 第二轮：点「改名」，应当变成行内输入框。
      (t) => {
        const m = findByClass(t, 'wilbot-menu')[0]
        if (!m) return false
        const rn = findByClass(m, 'wilbot-menu-item').find((n) => collectText(n).join('') === '改名')
        if (!rn) return false
        rn.props.onClick()
      },
      // 第三轮：在输入框里打字（setState 必须发生在 mount 内部，否则写进失效 store）。
      (t) => {
        const input = findByClass(t, 'wilbot-rename')[0]
        if (!input) return false
        input.props.onChange({ target: { value: '改过的名字' } })
      },
      // 第四轮：回车提交，标题必须发给 Host。
      (t) => {
        const input = findByClass(t, 'wilbot-rename')[0]
        if (!input) return false
        if (input.props.value !== '改过的名字') return false
        input.props.onKeyDown({ key: 'Enter', preventDefault() {} })
      },
    ],
  })
  const titleCall = fakeFetchCalls.find((c) => c.url.includes('/session/title'))
  if (!titleCall) throw new Error('提交改名没有调 /session/title')
  const payload = JSON.parse(titleCall.init.body)
  if (payload.sessionId !== 's1' || payload.title !== '改过的名字') {
    throw new Error(`改名请求体不对：${JSON.stringify(payload)}`)
  }
})

await check('右键 → 删除：先二次确认，确认后走 /session/delete', async () => {
  fakeFetchCalls.length = 0
  const panelEl = await benchElement()
  const tree = await mount(panelEl.type, panelEl.props, {
    acts: [
      (t) => {
        const r = findByClass(t, 'wilbot-row').find((n) => collectText(n).join('').includes('当前话题'))
        if (!r) return false
        r.props.onContextMenu({ preventDefault() {}, clientX: 10, clientY: 10 })
      },
      (t) => {
        const m = findByClass(t, 'wilbot-menu')[0]
        if (!m) return false
        const d = findByClass(m, 'wilbot-menu-item').find((n) => collectText(n).join('') === '删除话题')
        if (!d) return false
        d.props.onClick()
      },
    ],
  })
  const confirm = findByClass(tree, 'wilbot-confirm')
  if (confirm.length !== 1) throw new Error(`点删除后应出现确认块，实际 ${confirm.length}`)
  if (!collectText(confirm[0]).join('').includes('不可恢复')) throw new Error('确认块没说明不可恢复')
  // 还没点「删除」之前，绝不能已经发请求。
  if (fakeFetchCalls.some((c) => c.url.includes('/session/delete'))) {
    throw new Error('只弹出确认就发了 /session/delete，删除应该等确认')
  }
  const delBtn = findByClass(confirm[0], 'wilbot-btn').find((n) => collectText(n).join('') === '删除')
  if (!delBtn) throw new Error('确认块里没有「删除」按钮')
  delBtn.props.onClick()
  await new Promise((r) => setTimeout(r, 0))
  const call = fakeFetchCalls.find((c) => c.url.includes('/session/delete'))
  if (!call) throw new Error('确认后没有调 /session/delete')
  const payload = JSON.parse(call.init.body)
  if (payload.sessionId !== 's1') throw new Error(`删除请求体不对：${JSON.stringify(payload)}`)
})

await check('右键菜单：点菜单项自己不会先关掉（mousedown→mouseup→click 顺序 bug）', async () => {
  // 真实浏览器里点菜单项会先发 mousedown。如果全局 mousedown 处理器把菜单卸载了，
  // 后面的 click 就落空——用户实测「话题点删除，删除不了」就是这个（2026-11-08）。
  const panelEl = await benchElement()
  let menuInnerHandlers = []
  let menuOuterHandlers = []
  const tree = await mount(panelEl.type, panelEl.props, {
    acts: [
      (t) => {
        const r = findByClass(t, 'wilbot-row')[0]
        if (!r) return false
        r.props.onContextMenu({ preventDefault() {}, clientX: 10, clientY: 10 })
      },
      (t) => {
        if (!findByClass(t, 'wilbot-menu')[0]) return false
        // 菜单已挂载 → 全局 mousedown 处理器应该已经注册上了。
        menuInnerHandlers = docListeners.mousedown.slice()
        if (!menuInnerHandlers.length) throw new Error('菜单打开后没有注册全局 mousedown 处理器')
        // 模拟「用户点在菜单内部」：必须不关菜单。
        for (const fn of menuInnerHandlers) fn(fakePointerEvent('.wilbot-menu'))
        menuOuterHandlers = docListeners.mousedown.slice()
      },
      (t) => {
        // 菜单还在，说明内部点击没误关。
        if (!findByClass(t, 'wilbot-menu')[0]) {
          throw new Error('点在菜单内部时菜单被关掉了，后面的 click 会落空——这就是删除点不动的根因')
        }
        // 再模拟「点在外面」：必须关掉。
        for (const fn of menuOuterHandlers) fn(fakePointerEvent('.something-else'))
      },
      (t) => {
        if (findByClass(t, 'wilbot-menu')[0]) throw new Error('点在菜单外时菜单没有关闭')
      },
    ],
  })
  if (!tree) throw new Error('菜单交互测试没有产出渲染树')
})

await check('样式注入被登记，且带清理', () => {
  // 2026-12-02 起会注入两条 style：面板静态样式 + 原生侧栏隐藏名单（内容是空的，
  // 因为冒烟跑到这一步时还没拉 /session）。所以这里不再数「恰好 1 条」，
  // 改成「至少有一条面板样式，且每条都带 data-plugin-css 标记、都能被清理」。
  const panelStyles = injectedStyles.filter(
    (s) => String((s.attrs || {})['data-plugin-css'] || '') === 'wilbot.panel.css',
  )
  if (panelStyles.length !== 1) {
    throw new Error(`应恰好 1 条面板样式，实际 ${panelStyles.length}`)
  }
  for (const s of injectedStyles) {
    if (!(s.attrs || {})['data-plugin-css']) throw new Error('style 没有 data-plugin-css 标记')
  }
  if (effects.length === 0) throw new Error('没有登记 ctx.effect 清理')
  const hasStyleDispose = effects.some((e) => typeof e.dispose === 'function')
  if (!hasStyleDispose) throw new Error('effect 没返回清理函数')
})

await check('返回会话走 selectPanel(null)', () => {
  const main = registrations.find((r) => r.options.name === 'main')
  const injected = typeof main.options.inject === 'function' ? main.options.inject() : {}
  if (typeof injected.back !== 'function') throw new Error('inject 里没有 back')
  injected.back()
  if (layoutCalls.length !== 1 || layoutCalls[0] !== null) {
    throw new Error(`back 应调用 selectPanel(null)，实际 ${JSON.stringify(layoutCalls)}`)
  }
})

await check('对外分区能被单独渲染且开关走 /channels/toggle', async () => {
  const page = await renderPage()
  const body = page.props.children[1]
  const chatEl = (body.props.children || []).filter(Boolean)[0]
  if (!chatEl) throw new Error('取不到聊天分区')

  // 切到「对外」：重挂页面，稳定后点 tab。
  const main = registrations.find((r) => r.options.name === 'main')
  const injected = typeof main.options.inject === 'function' ? main.options.inject() : {}
  let switched = false
  const tree = await mount(main.component, { ...injected }, {
    maxPasses: 16,
    act: (t) => {
      const tabs = findByClass(t, 'wilbot-tab')
      const ext = tabs.find((x) => collectText(x).join('').includes('对外'))
      if (ext && typeof ext.props.onClick === 'function') {
        ext.props.onClick()
        switched = true
      }
    },
  })
  if (!switched) throw new Error('没找到「对外」tab')

  const body2 = tree.props.children[1]
  const kids = (body2.props.children || []).filter(Boolean)
  if (kids.length !== 1) throw new Error('对外分区缺失')
  const rendered = await mount(kids[0].type, kids[0].props || {}, { maxPasses: 10 })
  const host = await expand(rendered)
  // 卡片与开关都是子组件，必须看展开后的宿主元素，collectText 看不透函数组件。
  const titles = findByClass(host, 'wilbot-card-title').map((n) => collectText(n).join(''))
  if (!titles.includes('QQ')) throw new Error(`对外分区没有 QQ 卡片：${titles.join(' / ')}`)
  const switches = findByClass(host, 'wilbot-switch')
  if (switches.length !== 2) throw new Error(`应有 2 个开关，实际 ${switches.length}`)

  // 拨动 QQ 开关要在 mount 的生命周期内做（假 React 的 hook store 在 mount 返回后被还原，
  // 事后调 onClick 会写进已经失效的 store）。
  fakeFetchCalls.length = 0
  let toggled = false
  const tree2 = await mount(kids[0].type, kids[0].props || {}, {
    maxPasses: 24,
    act: (t) => {
      const card = findComponent(t, 'ChannelCard')[0]
      if (!card || typeof card.props.onToggle !== 'function') return false
      card.props.onToggle(card.props.channel, true)
      toggled = true
    },
  })
  if (!toggled) throw new Error('对外分区里没有 ChannelCard，无法拨开关')
  const posted = fakeFetchCalls.filter((c) => c.url.includes('/channels/toggle'))
  if (posted.length !== 1) throw new Error(`应 POST 1 次 /channels/toggle，实际 ${posted.length}`)
  if (!String(posted[0].url).includes('/wilbot/api/channels/toggle')) {
    throw new Error(`toggle 打到了错误的路径：${posted[0].url}`)
  }
  const payload = JSON.parse(String(posted[0].init && posted[0].init.body))
  if (payload.id !== 'qq' || payload.enabled !== true) {
    throw new Error(`toggle 参数不对：${JSON.stringify(payload)}`)
  }
  // 拨完之后开关自身应翻过去（乐观更新）。
  const host2 = await expand(tree2)
  const switches2 = findByClass(host2, 'wilbot-switch')
  if (switches2.length !== 2) throw new Error(`拨动后应有 2 个开关，实际 ${switches2.length}`)
})

await check('B 站卡片有「粘 BV 号」入口，查完能显示视频信息与热评', async () => {
  // 直接把对外分区挂出来，再从里面取 B 站那张卡的专属区（BiliPanel）。
  const page = await renderPage()
  const body = page.props.children[1]
  const main = registrations.find((r) => r.options.name === 'main')
  const injected = typeof main.options.inject === 'function' ? main.options.inject() : {}
  const tree = await mount(main.component, { ...injected }, {
    maxPasses: 16,
    act: (t) => {
      const tabs = findByClass(t, 'wilbot-tab')
      const ext = tabs.find((x) => collectText(x).join('').includes('对外'))
      if (ext && typeof ext.props.onClick === 'function') ext.props.onClick()
    },
  })
  const body2 = tree.props.children[1]
  const kids = (body2.props.children || []).filter(Boolean)
  if (kids.length !== 1) throw new Error('对外分区缺失')
  const renderedTree = await mount(kids[0].type, kids[0].props || {}, { maxPasses: 10 })

  const bili = findComponent(renderedTree, 'BiliPanel')[0]
  if (!bili) throw new Error('对外分区里找不到 BiliPanel（B 站卡片没挂上专属区）')
  if (bili.props.enabled !== true) throw new Error('假的 bili 通道是开着的，BiliPanel 应该拿到 enabled=true')

  fakeFetchCalls.length = 0
  let typed = false
  let submitted = false
  const treeB = await mount(bili.type, bili.props, {
    maxPasses: 24,
    acts: [
      (t) => {
        const input = findByClass(t, 'wilbot-bili-input')[0]
        if (!input) return false
        input.props.onChange({ target: { value: 'BV1GJ411x7h7' } })
        typed = true
      },
      (t) => {
        const input = findByClass(t, 'wilbot-bili-input')[0]
        if (!input) return false
        // 模拟回车：真实交互里用户就是粘完直接回车
        input.props.onKeyDown({ key: 'Enter', shiftKey: false, preventDefault() {} })
        submitted = true
      },
    ],
  })
  if (!typed) throw new Error('没找到 BV 号输入框')
  if (!submitted) throw new Error('回车没触发查询')
  const hits = fakeFetchCalls.filter((c) => c.url.includes('/channels/bili/look'))
  if (hits.length !== 1) throw new Error(`应 POST 1 次 /channels/bili/look，实际 ${hits.length}`)
  const bodyX0 = JSON.parse(String(hits[0].init && hits[0].init.body))
  if (bodyX0.input !== 'BV1GJ411x7h7') throw new Error(`请求里的 BV 号不对：${JSON.stringify(bodyX0)}`)

  const host = await expand(treeB)
  const titleNodes = findByClass(host, 'wilbot-video-title')
  if (titleNodes.length !== 1) throw new Error(`应显示 1 个视频标题，实际 ${titleNodes.length}`)
  if (!collectText(titleNodes[0]).join('').includes('Never Gonna Give You Up')) {
    throw new Error(`视频标题没显示出来：${collectText(titleNodes[0]).join('')}`)
  }
  const statText = collectText(host).join(' ')
  for (const want of ['索尼音乐中国', '3:33', '1.08 亿', '297.7 万']) {
    if (!statText.includes(want)) throw new Error(`视频信息里缺「${want}」：${statText.slice(0, 200)}`)
  }
  const cms = findByClass(host, 'wilbot-cm')
  if (cms.length !== 2) throw new Error(`应显示 2 条热评，实际 ${cms.length}`)
  const cmText = cms.map((n) => collectText(n).join(' ')).join(' | ')
  if (!cmText.includes('老咸鱼A') || !cmText.includes('真好听')) {
    throw new Error(`热评内容没显示对：${cmText.slice(0, 200)}`)
  }
  if (!cmText.includes('UP置顶')) throw new Error('热评的「UP置顶」标签没显示')
})

await check('B 站写操作：先起草稿，确认之前绝不调用 /bili/commit', async () => {
  // 复用上一条的方式取 BiliPanel，但这次要走到「查到视频 → 写评论 → 看草稿 → 确认」。
  const main = registrations.find((r) => r.options.name === 'main')
  const injected = typeof main.options.inject === 'function' ? main.options.inject() : {}
  const pageTree = await mount(main.component, { ...injected }, {
    maxPasses: 16,
    act: (t) => {
      const tabs = findByClass(t, 'wilbot-tab')
      const ext = tabs.find((x) => collectText(x).join('').includes('对外'))
      if (ext && typeof ext.props.onClick === 'function') ext.props.onClick()
    },
  })
  const panelBody = pageTree.props.children[1]
  const kids2 = (panelBody.props.children || []).filter(Boolean)
  if (kids2.length !== 1) throw new Error('对外分区缺失')
  const extTree = await mount(kids2[0].type, kids2[0].props || {}, { maxPasses: 10 })
  const biliEl = findComponent(extTree, 'BiliPanel')[0]
  if (!biliEl) throw new Error('找不到 BiliPanel')

  fakeFetchCalls.length = 0
  const COMMIT_URL = '/channels/bili/commit'
  const DRAFT_URL = '/channels/bili/draft'

  const tree = await mount(biliEl.type, biliEl.props, {
    maxPasses: 30,
    acts: [
      // 1) 先查一个视频，写操作区才会出现
      (t) => {
        const input = findByClass(t, 'wilbot-bili-input')[0]
        if (!input) return false
        input.props.onChange({ target: { value: 'BV1GJ411x7h7' } })
      },
      (t) => {
        const input = findByClass(t, 'wilbot-bili-input')[0]
        if (!input) return false
        input.props.onKeyDown({ key: 'Enter', shiftKey: false, preventDefault() {} })
      },
      // 2) 等视频卡出现后再往评论框里打字
      (t) => {
        if (findByClass(t, 'wilbot-video-title').length === 0) return false
        const ta = findByClass(t, 'wilbot-write-input')[0]
        if (!ta) return false
        ta.props.onChange({ target: { value: '这条是自己写的，测试一下' } })
      },
      // 3) 点「起个评论草稿」——这一步只能产生草稿，不能发
      (t) => {
        const ta = findByClass(t, 'wilbot-write-input')[0]
        if (!ta) return false
        if (findByClass(t, 'wilbot-draft').length > 0) return
        const btn = findByClass(t, 'wilbot-mini-btn').find((b) => collectText(b).join('').includes('起个评论草稿'))
        if (!btn || btn.props.disabled) return false
        btn.props.onClick()
      },
    ],
  })

  const draftHits = fakeFetchCalls.filter((c) => c.url.includes(DRAFT_URL))
  if (draftHits.length !== 1) throw new Error(`应只 POST 1 次 /bili/draft，实际 ${draftHits.length}`)
  const draftBody = JSON.parse(String(draftHits[0].init && draftHits[0].init.body))
  if (draftBody.kind !== 'comment') throw new Error(`草稿类型应为 comment，实际 ${draftBody.kind}`)
  if (draftBody.message !== '这条是自己写的，测试一下') throw new Error(`草稿正文不对：${draftBody.message}`)

  // 关键断言：起完草稿，一次 commit 都不能有
  const premature = fakeFetchCalls.filter((c) => c.url.includes(COMMIT_URL))
  if (premature.length !== 0) throw new Error(`还没点确认就调用了 /bili/commit ${premature.length} 次——这是安全事故`)

  const host = await expand(tree)
  const drafts = findByClass(host, 'wilbot-draft')
  if (drafts.length !== 1) throw new Error(`应显示 1 个草稿块，实际 ${drafts.length}`)
  const draftText = collectText(drafts[0]).join(' ')
  if (!draftText.includes('还没发出去')) throw new Error(`草稿没有「还没发出去」提示：${draftText.slice(0, 160)}`)
  if (!draftText.includes('这条是自己写的，测试一下')) throw new Error('草稿里没有评论正文')
  const commitBtn = findByClass(host, 'wilbot-btn-commit')[0]
  if (!commitBtn) throw new Error('草稿块里没有确认按钮')
})

await check('B 站写操作：点确认才走 /bili/commit，且带的是草稿 id', async () => {
  const main = registrations.find((r) => r.options.name === 'main')
  const injected = typeof main.options.inject === 'function' ? main.options.inject() : {}
  const pageTree = await mount(main.component, { ...injected }, {
    maxPasses: 16,
    act: (t) => {
      const tabs = findByClass(t, 'wilbot-tab')
      const ext = tabs.find((x) => collectText(x).join('').includes('对外'))
      if (ext && typeof ext.props.onClick === 'function') ext.props.onClick()
    },
  })
  const panelBody = pageTree.props.children[1]
  const kids3 = (panelBody.props.children || []).filter(Boolean)
  const extTree = await mount(kids3[0].type, kids3[0].props || {}, { maxPasses: 10 })
  const biliEl = findComponent(extTree, 'BiliPanel')[0]
  if (!biliEl) throw new Error('找不到 BiliPanel')

  fakeFetchCalls.length = 0
  // 第 5 步一旦点过就必须「算完成」——否则草稿块消失后 act 又返回 false，
  // mount 会以为前置条件还不满足、一路重试到 maxPasses，报「组件一直在标脏」。
  let committed = false
  const tree = await mount(biliEl.type, biliEl.props, {
    maxPasses: 34,
    acts: [
      (t) => {
        const input = findByClass(t, 'wilbot-bili-input')[0]
        if (!input) return false
        input.props.onChange({ target: { value: 'BV1GJ411x7h7' } })
      },
      (t) => {
        const input = findByClass(t, 'wilbot-bili-input')[0]
        if (!input) return false
        input.props.onKeyDown({ key: 'Enter', shiftKey: false, preventDefault() {} })
      },
      (t) => {
        if (findByClass(t, 'wilbot-video-title').length === 0) return false
        const ta = findByClass(t, 'wilbot-write-input')[0]
        if (!ta) return false
        ta.props.onChange({ target: { value: '确认后才发的那条' } })
      },
      (t) => {
        if (findByClass(t, 'wilbot-write-input').length === 0) return false
        // 注意：BiliDraftBox 的元素在 draft=null 时**也存在**（组件自己返回 null），
        // 所以不能拿「元素在不在」判草稿，必须看它的 draft prop。
        const box = findComponent(t, 'BiliDraftBox')[0]
        if (box && box.props && box.props.draft) return
        const btn = findByClass(t, 'wilbot-mini-btn').find((b) => collectText(b).join('').includes('起个评论草稿'))
        if (!btn || btn.props.disabled) return false
        btn.props.onClick()
      },
      // 最后一步：点「确认，发出去」。点过之后无论草稿块是否消失，都视为完成。
      (t) => {
        if (committed) return
        const box = findComponent(t, 'BiliDraftBox')[0]
        if (!box || !box.props.draft) return false
        committed = true
        box.props.onConfirm(box.props.draft.id)
      },
    ],
  })
  void tree
  const commits = fakeFetchCalls.filter((c) => c.url.includes('/channels/bili/commit'))
  if (commits.length !== 1) throw new Error(`应只 POST 1 次 /bili/commit，实际 ${commits.length}`)
  const body = JSON.parse(String(commits[0].init && commits[0].init.body))
  if (body.id !== 'bilidr-test-1') throw new Error(`commit 应带草稿 id，实际 ${JSON.stringify(body)}`)
})

await check('B 站值班：面板渲染出设置项与待确认草稿，且点确认之前绝不调用 /duty/comment', async () => {
  const page = await renderPage()
  const main = registrations.find((r) => r.options.name === 'main')
  const injected = typeof main.options.inject === 'function' ? main.options.inject() : {}
  // 先切到「对外」tab，再从对外分区里把 B 站卡片的专属区（DutyPanel）取出来单独挂
  const tree = await mount(main.component, { ...injected }, {
    maxPasses: 16,
    act: (t) => {
      const tabs = findByClass(t, 'wilbot-tab')
      const ext = tabs.find((x) => collectText(x).join('').includes('对外'))
      if (ext && typeof ext.props.onClick === 'function') ext.props.onClick()
    },
  })
  void page
  const body2 = tree.props.children[1]
  const kids = (body2.props.children || []).filter(Boolean)
  if (kids.length !== 1) throw new Error('对外分区缺失')
  const renderedTree = await mount(kids[0].type, kids[0].props || {}, { maxPasses: 12 })
  const duty = findComponent(renderedTree, 'DutyPanel')[0]
  if (!duty) throw new Error('B 站卡片里找不到 DutyPanel（值班设置没挂上）')
  if (duty.props.enabled !== true) throw new Error('假的 bili 通道开着，DutyPanel 应拿到 enabled=true')

  fakeFetchCalls.length = 0
  const dutyTree = await mount(duty.type, duty.props, {
    maxPasses: 24,
    // DutyPanel 的数据是异步拉的（GET /duty），第一轮渲染时 pending 还是空的。
    // 这里返回 false 表示「还没等到」，让 mount 再渲染一轮，别急着断言。
    acts: [
      (t) => {
        if (findByClass(t, 'wilbot-draft').length > 0) return
        return false
      },
    ],
  })
  const text = collectText(dutyTree).join('')
  for (const need of ['值班：自己去刷', '刷什么', '什么时间', '每轮几条', '每天最多', '私信给', '保存设置', '立即跑一轮']) {
    if (!text.includes(need)) throw new Error(`值班面板缺少「${need}」`)
  }
  if (!text.includes('草稿不会自己发')) throw new Error('值班面板必须写明草稿不会自己发')
  // 私信结果必须显形：2026-11-13 用户跑完一轮问「怎么没给我私信发视频推荐」，
  // 当时界面上完全没有这一行，他分不清是没配收件人、还是压根没发、还是发失败。
  if (!text.includes('已私信给你')) throw new Error('报告里应显示「已私信给你」（dm.sent === true 的那一轮）')
  if (!text.includes('没发私信：没配私信收件人')) throw new Error('报告里应显示私信没发的原因，而不是静默跳过')
  // 待确认草稿：必须出现草稿正文和确认按钮
  const drafts = findByClass(dutyTree, 'wilbot-draft')
  if (drafts.length !== 1) throw new Error(`应渲染 1 条待确认草稿，实际 ${drafts.length}`)
  const commitBtn = findByClass(dutyTree, 'wilbot-btn-commit').find((b) => collectText(b).join('').includes('确认发出去'))
  if (!commitBtn) throw new Error('待确认草稿上缺少「确认发出去」按钮')
  // 关键安全断言：只是渲染出来，一条评论都不该已经发出去
  const premature = fakeFetchCalls.filter((c) => c.url.includes('/duty/comment'))
  if (premature.length !== 0) {
    throw new Error(`还没点确认就调用了 /duty/comment ${premature.length} 次——这是安全事故`)
  }
})

await check('B 站值班：点「确认发出去」才走 /duty/comment，且带草稿 id', async () => {
  const page = await renderPage()
  void page
  const main = registrations.find((r) => r.options.name === 'main')
  const injected = typeof main.options.inject === 'function' ? main.options.inject() : {}
  const tree = await mount(main.component, { ...injected }, {
    maxPasses: 16,
    act: (t) => {
      const tabs = findByClass(t, 'wilbot-tab')
      const ext = tabs.find((x) => collectText(x).join('').includes('对外'))
      if (ext && typeof ext.props.onClick === 'function') ext.props.onClick()
    },
  })
  const body2 = tree.props.children[1]
  const kids = (body2.props.children || []).filter(Boolean)
  if (kids.length !== 1) throw new Error('对外分区缺失')
  const renderedTree = await mount(kids[0].type, kids[0].props || {}, { maxPasses: 12 })
  const duty = findComponent(renderedTree, 'DutyPanel')[0]
  if (!duty) throw new Error('B 站卡片里找不到 DutyPanel')

  fakeFetchCalls.length = 0
  let clicked = false
  await mount(duty.type, duty.props, {
    maxPasses: 20,
    acts: [
      (t) => {
        if (clicked) return
        const btn = findByClass(t, 'wilbot-btn-commit').find((b) => collectText(b).join('').includes('确认发出去'))
        if (!btn || btn.props.disabled) return false
        clicked = true
        btn.props.onClick()
      },
    ],
  })
  const hits = fakeFetchCalls.filter((c) => c.url.includes('/duty/comment'))
  if (hits.length !== 1) throw new Error(`点确认后应只 POST 1 次 /duty/comment，实际 ${hits.length}`)
  const body = JSON.parse(String(hits[0].init && hits[0].init.body))
  if (body.id !== 'draft-test-1') throw new Error(`/duty/comment 应带草稿 id，实际 ${JSON.stringify(body)}`)
})

await check('B 站值班：关键词框只在「按关键词搜」时出现', async () => {
  const page = await renderPage()
  void page
  const main = registrations.find((r) => r.options.name === 'main')
  const injected = typeof main.options.inject === 'function' ? main.options.inject() : {}
  const tree = await mount(main.component, { ...injected }, {
    maxPasses: 16,
    act: (t) => {
      const tabs = findByClass(t, 'wilbot-tab')
      const ext = tabs.find((x) => collectText(x).join('').includes('对外'))
      if (ext && typeof ext.props.onClick === 'function') ext.props.onClick()
    },
  })
  const body2 = tree.props.children[1]
  const kids = (body2.props.children || []).filter(Boolean)
  if (kids.length !== 1) throw new Error('对外分区缺失')
  const renderedTree = await mount(kids[0].type, kids[0].props || {}, { maxPasses: 12 })
  const duty = findComponent(renderedTree, 'DutyPanel')[0]
  if (!duty) throw new Error('B 站卡片里找不到 DutyPanel')

  // 假配置里 source='feed' —— 这时候关键词输入框不该存在。
  // 注意两件事：
  // 1) 不能拿文本「关键词」判：下拉里「按关键词搜」这个 option 自带这三个字。
  // 2) 不能只看 placeholder 含「空格分隔」：「排除词」那个框也是这么写的，
  //    必须认关键词框自己那句话。
  const kwBoxOf = (t) => findByTag(t, 'input').filter((i) => String(i.props.placeholder || '').includes('如：deepseek'))
  const feedTree = await mount(duty.type, duty.props, {
    maxPasses: 24,
    acts: [(t) => (findByClass(t, 'wilbot-duty-form').length ? undefined : false)],
  })
  if (kwBoxOf(feedTree).length !== 0) {
    throw new Error('选「首页推荐流」时不该出现关键词输入框（那是噪音）')
  }

  // 切到「按关键词搜」→ 关键词输入框必须出现
  let switched = false
  const searchTree = await mount(duty.type, duty.props, {
    maxPasses: 24,
    acts: [
      (t) => {
        if (switched) return
        const selects = findByTag(t, 'select')
        const src = selects.find((s) => (findByTag(s, 'option') || []).some((o) => collectText(o).join('') === '按关键词搜'))
        if (!src) return false
        switched = true
        src.props.onChange({ target: { value: 'search' } })
      },
    ],
  })
  const kwBoxes = kwBoxOf(searchTree)
  if (!kwBoxes.length) throw new Error('切到「按关键词搜」后应出现可输入的关键词框')
  // 填了关键词要能被整段回传（空格分隔拆成数组）。
  // 这一段是**新的一次挂载**，表单回到初始的 source='feed'，所以状态标记必须是新的：
  // 复用上面那个 switched 会让这次挂载直接跳过「切到搜索」，然后在没有关键词框的
  // 界面上一直等，最后报「组件一直在标脏」。
  let sw2 = false
  let typed = false
  let saved = false
  await mount(duty.type, duty.props, {
    maxPasses: 30,
    acts: [
      (t) => {
        if (sw2) return
        const selects = findByTag(t, 'select')
        const src = selects.find((s) => (findByTag(s, 'option') || []).some((o) => collectText(o).join('') === '按关键词搜'))
        if (!src) return false
        sw2 = true
        src.props.onChange({ target: { value: 'search' } })
      },
      (t) => {
        if (!sw2 || typed) return
        const boxes = kwBoxOf(t)
        if (!boxes.length) return false
        typed = true
        boxes[0].props.onChange({ target: { value: 'deepseek 教程' } })
      },
      (t) => {
        if (!typed || saved) return
        const boxes = kwBoxOf(t)
        // 等新值渲染出来再点保存，否则存回去的是旧表单
        if (!boxes.some((b) => String(b.props.value || '').includes('deepseek'))) return false
        const save = findByClass(t, 'wilbot-mini-btn').find((b) => collectText(b).join('').includes('保存设置'))
        if (!save) return false
        saved = true
        save.props.onClick()
      },
    ],
  })
  const kwSaves = fakeFetchCalls.filter((c) => c.url.includes('/duty/config'))
  const kwLast = kwSaves[kwSaves.length - 1]
  if (!kwLast) throw new Error('填完关键词应发出 /duty/config')
  const kwBody = JSON.parse(String(kwLast.init && kwLast.init.body))
  if (JSON.stringify(kwBody.keywords) !== JSON.stringify(['deepseek', '教程'])) {
    throw new Error(`关键词应按空格拆成数组回传，实际 ${JSON.stringify(kwBody.keywords)}`)
  }
})

await check('B 站值班：时间是时间段（开始/结束两个框），不是单个时间点', async () => {
  const page = await renderPage()
  void page
  const main = registrations.find((r) => r.options.name === 'main')
  const injected = typeof main.options.inject === 'function' ? main.options.inject() : {}
  const tree = await mount(main.component, { ...injected }, {
    maxPasses: 16,
    act: (t) => {
      const tabs = findByClass(t, 'wilbot-tab')
      const ext = tabs.find((x) => collectText(x).join('').includes('对外'))
      if (ext && typeof ext.props.onClick === 'function') ext.props.onClick()
    },
  })
  const body2 = tree.props.children[1]
  const kids = (body2.props.children || []).filter(Boolean)
  if (kids.length !== 1) throw new Error('对外分区缺失')
  const renderedTree = await mount(kids[0].type, kids[0].props || {}, { maxPasses: 12 })
  const duty = findComponent(renderedTree, 'DutyPanel')[0]
  if (!duty) throw new Error('B 站卡片里找不到 DutyPanel')

  const dutyTree = await mount(duty.type, duty.props, {
    maxPasses: 24,
    acts: [(t) => (findByClass(t, 'wilbot-duty-wins').length ? undefined : false)],
  })
  // 假配置给了两个时间段 → 恰好 4 个 time 输入（每段一个开始一个结束）
  const times = findByTag(dutyTree, 'input').filter((i) => i.props.type === 'time')
  if (times.length !== 4) throw new Error(`两个时间段应有 4 个时间框（开始/结束各一），实际 ${times.length}`)
  const values = times.map((i) => String(i.props.value))
  for (const need of ['12:00', '14:00', '20:00', '23:00']) {
    if (!values.includes(need)) throw new Error(`时间段输入框缺少 ${need}，实际 ${JSON.stringify(values)}`)
  }
  const text = collectText(dutyTree).join('')
  if (!text.includes('跑一轮就停')) throw new Error('时间段旁边要写明「跑一轮就停」，否则用户会以为整段时间一直在刷')

  // 改结束时间 → 应该以 windows 数组整体回传给 /duty/config（不是老的单值 times）
  // 注意必须分两步：改值和点保存不能写在同一个 act 里 —— setForm 要等下一次渲染
  // 才生效，同一轮里点保存拿到的还是旧表单（这条断言第一次就是这么假失败的）。
  let edited = false
  let savedWin = false
  const after = await mount(duty.type, duty.props, {
    maxPasses: 24,
    acts: [
      (t) => {
        if (edited) return
        const boxes = findByTag(t, 'input').filter((i) => i.props.type === 'time')
        if (boxes.length !== 4) return false
        edited = true
        boxes[1].props.onChange({ target: { value: '15:30' } })
      },
      (t) => {
        if (!edited || savedWin) return
        const boxes = findByTag(t, 'input').filter((i) => i.props.type === 'time')
        // 等新值渲染出来再点保存，否则存回去的是旧值
        if (!boxes.some((b) => b.props.value === '15:30')) return false
        const save = findByClass(t, 'wilbot-mini-btn').find((b) => collectText(b).join('').includes('保存设置'))
        if (!save) return false
        savedWin = true
        save.props.onClick()
      },
    ],
  })
  void after
  const saves = fakeFetchCalls.filter((c) => c.url.includes('/duty/config'))
  const last = saves[saves.length - 1]
  if (!last) throw new Error('改完时间段应发出 /duty/config')
  const cfgBody = JSON.parse(String(last.init && last.init.body))
  if (!Array.isArray(cfgBody.windows)) throw new Error('保存时应回传 windows 数组')
  if (cfgBody.windows[0].end !== '15:30') throw new Error(`第一个时间段的结束应是 15:30，实际 ${JSON.stringify(cfgBody.windows[0])}`)
})

await check('B 站值班：模型是下拉（来自当前可选模型目录），不是手填输入框', async () => {
  const page = await renderPage()
  void page
  const main = registrations.find((r) => r.options.name === 'main')
  const injected = typeof main.options.inject === 'function' ? main.options.inject() : {}
  const tree = await mount(main.component, { ...injected }, {
    maxPasses: 16,
    act: (t) => {
      const tabs = findByClass(t, 'wilbot-tab')
      const ext = tabs.find((x) => collectText(x).join('').includes('对外'))
      if (ext && typeof ext.props.onClick === 'function') ext.props.onClick()
    },
  })
  const body2 = tree.props.children[1]
  const kids = (body2.props.children || []).filter(Boolean)
  if (kids.length !== 1) throw new Error('对外分区缺失')
  const renderedTree = await mount(kids[0].type, kids[0].props || {}, { maxPasses: 12 })
  const duty = findComponent(renderedTree, 'DutyPanel')[0]
  if (!duty) throw new Error('B 站卡片里找不到 DutyPanel')

  const dutyTree = await mount(duty.type, duty.props, {
    maxPasses: 24,
    acts: [(t) => (findByClass(t, 'wilbot-duty-form').length ? undefined : false)],
  })
  // 模型那一行必须是 select，且选项来自 catalog（假数据里有两个 provider）
  const selects = findByTag(dutyTree, 'select')
  const modelSelect = selects.find((s) => {
    const opts = findByTag(s, 'option').map((o) => collectText(o).join(''))
    return opts.includes('跟随默认模型')
  })
  if (!modelSelect) throw new Error('模型应该是下拉（含「跟随默认模型」选项），不是手填输入框')
  const modelOpts = findByTag(modelSelect, 'option').map((o) => `${o.props.value}:${collectText(o).join('')}`)
  if (!modelOpts.some((o) => o.startsWith('workbuddy/deepseek-v4.1-flash'))) {
    throw new Error(`模型下拉缺 WorkBuddy 的模型，实际 ${JSON.stringify(modelOpts)}`)
  }
  if (!modelOpts.some((o) => o.startsWith('deepseek-account/deepseek-flash'))) {
    throw new Error(`模型下拉缺 DeepSeek 账号的模型，实际 ${JSON.stringify(modelOpts)}`)
  }
  // 选了具体模型 → provider 与 model 两个字段都要落进表单。
  // 同样必须两步走：选完要等表单重渲染，再点保存，否则回传的还是旧值
  // （第一次就是一条 act 里连做两件事，结果 provider/model 都是空）。
  let picked = false
  let savedModel = false
  await mount(duty.type, duty.props, {
    maxPasses: 24,
    acts: [
      (t) => {
        if (picked) return
        const sels = findByTag(t, 'select')
        const ms = sels.find((s) => findByTag(s, 'option').map((o) => collectText(o).join('')).includes('跟随默认模型'))
        if (!ms) return false
        picked = true
        ms.props.onChange({ target: { value: 'deepseek-account/deepseek-flash' } })
      },
      (t) => {
        if (!picked || savedModel) return
        const sels = findByTag(t, 'select')
        const ms = sels.find((s) => findByTag(s, 'option').map((o) => collectText(o).join('')).includes('跟随默认模型'))
        if (!ms || ms.props.value !== 'deepseek-account/deepseek-flash') return false
        const save = findByClass(t, 'wilbot-mini-btn').find((b) => collectText(b).join('').includes('保存设置'))
        if (!save) return false
        savedModel = true
        save.props.onClick()
      },
    ],
  })
  const saves = fakeFetchCalls.filter((c) => c.url.includes('/duty/config'))
  const last = saves[saves.length - 1]
  if (!last) throw new Error('选完模型应发出 /duty/config')
  const cfgBody = JSON.parse(String(last.init && last.init.body))
  if (cfgBody.provider !== 'deepseek-account' || cfgBody.model !== 'deepseek-flash') {
    throw new Error(`选模型后应回传 provider/model，实际 provider=${cfgBody.provider} model=${cfgBody.model}`)
  }
})

await check('B 站值班：「留言多长」和「说话语气」可配，且能存下去', async () => {
  const page = await renderPage()
  void page
  const main = registrations.find((r) => r.options.name === 'main')
  const injected = typeof main.options.inject === 'function' ? main.options.inject() : {}
  const tree = await mount(main.component, { ...injected }, {
    maxPasses: 16,
    act: (t) => {
      const tabs = findByClass(t, 'wilbot-tab')
      const ext = tabs.find((x) => collectText(x).join('').includes('对外'))
      if (ext && typeof ext.props.onClick === 'function') ext.props.onClick()
    },
  })
  const body2 = tree.props.children[1]
  const kids = (body2.props.children || []).filter(Boolean)
  if (kids.length !== 1) throw new Error('对外分区缺失')
  const renderedTree = await mount(kids[0].type, kids[0].props || {}, { maxPasses: 12 })
  const duty = findComponent(renderedTree, 'DutyPanel')[0]
  if (!duty) throw new Error('B 站卡片里找不到 DutyPanel')

  const dutyTree = await mount(duty.type, duty.props, {
    maxPasses: 24,
    acts: [(t) => (findByClass(t, 'wilbot-duty-form').length ? undefined : false)],
  })

  // 长度档：必须是下拉，三档齐全，默认落在「正常（100 字左右）」
  const lenSelect = findByTag(dutyTree, 'select').find((s) => {
    const opts = findByTag(s, 'option').map((o) => collectText(o).join(''))
    return opts.some((x) => x.includes('100 字'))
  })
  if (!lenSelect) throw new Error('「留言多长」应该是下拉（含「100 字左右」这一档），不是手填')
  const lenOpts = findByTag(lenSelect, 'option').map((o) => collectText(o).join('')).join(' | ')
  for (const want of ['40 字', '100 字', '200 字']) {
    if (!lenOpts.includes(want)) throw new Error(`长度下拉缺「${want}」档，实际 ${lenOpts}`)
  }
  if (lenSelect.props.value !== 'medium') throw new Error(`长度默认应为 medium，实际 ${lenSelect.props.value}`)

  // 语气：文本框，且要有「留空 = 默认」的提示，否则用户不知道空着代表什么
  const inputs = findByTag(dutyTree, 'input')
  const personaInput = inputs.find((i) => String(i.props.placeholder || '').includes('留空就用默认语气'))
  if (!personaInput) throw new Error('找不到「说话语气」输入框（placeholder 应提示留空即默认）')

  // 改成 short + 填一句话 → 保存，回传的两个字段都要对。
  // 同样两步走：改完要等重渲染再保存，否则回传旧值。
  let pickedLen = false
  let savedStyle = false
  await mount(duty.type, duty.props, {
    maxPasses: 30,
    acts: [
      (t) => {
        if (pickedLen) return
        const sels = findByTag(t, 'select')
        const ls = sels.find((s) => findByTag(s, 'option').map((o) => collectText(o).join('')).some((x) => x.includes('100 字')))
        const pins = findByTag(t, 'input')
        const pi = pins.find((i) => String(i.props.placeholder || '').includes('留空就用默认语气'))
        if (!ls || !pi) return false
        pickedLen = true
        ls.props.onChange({ target: { value: 'short' } })
        pi.props.onChange({ target: { value: '随便点，别端着' } })
      },
      (t) => {
        if (!pickedLen || savedStyle) return
        const sels = findByTag(t, 'select')
        const ls = sels.find((s) => findByTag(s, 'option').map((o) => collectText(o).join('')).some((x) => x.includes('100 字')))
        if (!ls || ls.props.value !== 'short') return false
        const pins = findByTag(t, 'input')
        const pi = pins.find((i) => String(i.props.placeholder || '').includes('留空就用默认语气'))
        if (!pi || pi.props.value !== '随便点，别端着') return false
        const save = findByClass(t, 'wilbot-mini-btn').find((b) => collectText(b).join('').includes('保存设置'))
        if (!save) return false
        savedStyle = true
        save.props.onClick()
      },
    ],
  })
  const saves2 = fakeFetchCalls.filter((c) => c.url.includes('/duty/config'))
  const last2 = saves2[saves2.length - 1]
  if (!last2) throw new Error('改完长度/语气应发出 /duty/config')
  const cfgBody2 = JSON.parse(String(last2.init && last2.init.body))
  if (cfgBody2.commentLength !== 'short') {
    throw new Error(`回传的 commentLength 应为 short，实际 ${cfgBody2.commentLength}`)
  }
  if (cfgBody2.persona !== '随便点，别端着') {
    throw new Error(`回传的 persona 应为「随便点，别端着」，实际 ${cfgBody2.persona}`)
  }
})

// 2026-11-14 用户截图问「为什么这个还在显示」：聊天流里冒出一条标题写着
// 「工作台近况（自动附带）」、正文却是 meow-memory《长期记忆》的气泡。
// 根因是 eventToMessage 把所有非 user 来源的消息都渲染成 system 角色，标题还写死。
// 现在改成：凡 source.kind 不是 'user' 的消息，整条不进聊天流。
await check('注入消息（记忆/时间上下文/运行上下文）不进聊天流', async () => {
  const now = Date.now()
  const ev = (seq, time, msg) => ({ event: { type: msg.type, seq, time, data: msg.data } })
  nextSnapshotRecords = [
    ev(1, now, {
      type: 'user/message',
      data: { content: [{ type: 'text', text: '我自己打的一句话' }], source: { kind: 'user' } },
    }),
    ev(2, now + 100, {
      type: 'user/message',
      data: {
        content: [{ type: 'text', text: '===== 长期记忆 =====\n【关于user】…' }],
        source: { kind: 'plugin:meow-memory' },
      },
    }),
    ev(3, now + 200, {
      type: 'user/message',
      data: { content: [{ type: 'text', text: 'Time sampled while preparing turn 9' }], source: { kind: 'time-context' } },
    }),
    ev(4, now + 300, {
      type: 'user/message',
      data: { content: [{ type: 'text', text: 'Current runtime context.' }], source: { kind: 'runtime-context' } },
    }),
    ev(5, now + 400, {
      type: 'assistant/message',
      data: { message: { content: [{ type: 'text', text: '我只看到你那句' }] } },
    }),
  ]

  const page = await renderPage()
  const body = page.props.children[1]
  const partitionEl = (body.props.children || []).filter(Boolean)[0]
  const rendered = await mount(partitionEl.type, partitionEl.props || {}, {
    maxPasses: 20,
    act: (t) => {
      if (!findByClass(t, 'wilbot-msg').length) return false
    },
  })

  const host = await expand(rendered)
  const msgs = findByClass(host, 'wilbot-msg')
  if (msgs.length !== 2) {
    throw new Error(`应只剩 1 句用户 + 1 句助手，实际 ${msgs.length} 条：${msgs.map((n) => n.props['data-role']).join(',')}`)
  }
  const text = collectText(host).join('')
  for (const bad of ['长期记忆', 'Time sampled', 'Current runtime context', '工作台近况']) {
    if (text.includes(bad)) throw new Error(`聊天流里还出现了注入内容「${bad}」`)
  }
  if (!text.includes('我自己打的一句话')) throw new Error('用户自己说的话被误删了')
  // 反向断言：不该再有任何 data-role=system 的节点
  if (msgs.some((n) => n.props['data-role'] === 'system')) {
    throw new Error('不应再有 data-role=system 的消息节点')
  }
})

await check('插件派给模型的任务（dream/reflect）整轮静音，不把「本组整理完成」显示给用户', async () => {
  // 用户 2026-11-26 截图问「这个是什么」：聊天流里连着三条「本组整理完成」。
  // 根因：meow-memory 把 dream 任务当 user/message 注入（source.kind =
  // 'plugin:meow-memory'，正文以 [meow-memory-dream] 开头），提示词最后一句是
  // 「完成后直接回复"本组整理完成"」。注入消息本身早被过滤了，但**模型那句回答
  // 是普通 assistant/message，没有任何来源标记** → 被当成正常回复显示。
  // 修法：按「轮」静音 —— 见到这类任务注入就把本轮后续 assistant 全丢，
  // 遇 turn/end 或真正的用户消息解除。
  const now = Date.now()
  const ev = (seq, time, msg) => ({ event: { type: msg.type, seq, time, data: msg.data } })
  nextSnapshotRecords = [
    // 一个正常来回
    ev(1, now, {
      type: 'user/message',
      data: { content: [{ type: 'text', text: '帮我看看今天几号' }], source: { kind: 'user' } },
    }),
    ev(2, now + 100, {
      type: 'assistant/message',
      data: { message: { content: [{ type: 'text', text: '今天是 26 号' }] } },
    }),
    // 静音轮：插件注入任务 → 模型回答 → 轮结束
    ev(3, now + 200, {
      type: 'user/message',
      data: {
        content: [{ type: 'text', text: '[meow-memory-dream] 记忆整理任务（dream）\n…' }],
        source: { kind: 'plugin:meow-memory' },
      },
    }),
    ev(4, now + 300, {
      type: 'assistant/message',
      data: { message: { content: [{ type: 'text', text: '本组整理完成' }] } },
    }),
    ev(5, now + 400, { type: 'turn/end', data: { reason: { kind: 'completed' } } }),
    // 静音解除后的一轮：必须照常显示
    ev(6, now + 500, {
      type: 'user/message',
      data: { content: [{ type: 'text', text: '那明天呢' }], source: { kind: 'user' } },
    }),
    ev(7, now + 600, {
      type: 'assistant/message',
      data: { message: { content: [{ type: 'text', text: '明天 27 号' }] } },
    }),
  ]

  const page = await renderPage()
  const body = page.props.children[1]
  const partitionEl = (body.props.children || []).filter(Boolean)[0]
  const rendered = await mount(partitionEl.type, partitionEl.props || {}, {
    maxPasses: 20,
    act: (t) => {
      if (!findByClass(t, 'wilbot-msg').length) return false
    },
  })

  const host = await expand(rendered)
  const msgs = findByClass(host, 'wilbot-msg')
  const text = collectText(host).join('')
  if (text.includes('本组整理完成')) throw new Error('「本组整理完成」不该出现在聊天流里')
  if (!text.includes('今天是 26 号')) throw new Error('静音前的那轮回复被误删了')
  if (!text.includes('明天 27 号')) throw new Error('静音没有解除，后面那轮真实回复被吞了')
  if (msgs.length !== 4) {
    throw new Error(`应剩 2 问 2 答共 4 条，实际 ${msgs.length} 条：${msgs.map((n) => collectText(n).join('').slice(0, 12)).join(' | ')}`)
  }
})

await check('头像（用户 2026-11-15 点单）：消息旁有头像，且自定义图走 /avatar/raw', async () => {
  const now = Date.now()
  const ev = (seq, time, msg) => ({ event: { type: msg.type, seq, time, data: msg.data } })
  nextSnapshotRecords = [
    ev(1, now, {
      type: 'user/message',
      data: { content: [{ type: 'text', text: '第一条' }], source: { kind: 'user' } },
    }),
    ev(2, now + 100, {
      type: 'user/message',
      data: { content: [{ type: 'text', text: '紧接着第二条' }], source: { kind: 'user' } },
    }),
    ev(3, now + 200, {
      type: 'assistant/message',
      data: { message: { content: [{ type: 'text', text: '回答' }] } },
    }),
  ]

  const page = await renderPage()
  const body = page.props.children[1]
  const partitionEl = (body.props.children || []).filter(Boolean)[0]
  const rendered = await mount(partitionEl.type, partitionEl.props || {}, {
    maxPasses: 20,
    act: (t) => {
      if (!findByClass(t, 'wilbot-msg').length) return false
    },
  })

  // 直接在未展开的树里拿 MessageRow 组件元素，逐个单独挂载 ——
  // expand() 会把函数组件再挂一遍，全局数头像会被重复计数（踩过）。
  const rowEls = findComponent(rendered, 'MessageRow')
  if (rowEls.length !== 3) throw new Error(`应渲染 3 条消息，实际 ${rowEls.length}`)

  const checked = []
  for (const el of rowEls) {
    const props = el.props || {}
    // el.type 是 MessageRow 函数本身 —— 挂载组件，不是挂一个「假的宿主标签」。
    // 挂完还要 expand：<Avatar> 也是函数组件，不展开 findByClass 看不进去。
    const tree = await mount(el.type, props, { maxPasses: 6 })
    const expanded = await expand(tree)
    checked.push({ props, host: expanded })
  }

  // 1) 每条消息都有「头像位」（.wilbot-msg-side），即使不画头像也占着宽度 ----------
  for (const { props, host } of checked) {
        const sides = findByClass(host, 'wilbot-msg-side')
    if (sides.length !== 1) {
      throw new Error(`每条消息都应有 1 个 .wilbot-msg-side，实际 ${sides.length}（${props.message && props.message.role}）`)
    }
    const lines = findByClass(host, 'wilbot-msg-line')
    if (lines.length !== 1) throw new Error(`每条消息都应有 1 个 .wilbot-msg-line，实际 ${lines.length}`)
  }

  // 2) 连续同人时，第二条不画头像（只留占位） -------------------------------------
  const byLead = (lead) => checked.filter((c) => c.props.lead === lead)
  const sameOnes = byLead('same')
  const firstOnes = byLead('first')
  if (sameOnes.length !== 1) throw new Error(`应有 1 条 data-lead='same' 的消息，实际 ${sameOnes.length}`)
  if (firstOnes.length !== 2) throw new Error(`应有 2 条 data-lead='first' 的消息，实际 ${firstOnes.length}`)

  const sameHost = sameOnes[0].host
  if (findByClass(sameHost, 'wilbot-avatar').length !== 0) {
    throw new Error('连续同人的第二条不该再画头像（应为空占位）')
  }

  for (const c of firstOnes) {
    const host = c.host
    const av = findByClass(host, 'wilbot-avatar')
    if (av.length !== 1) throw new Error(`${c.props.message.role} 的第一条应画 1 个头像，实际 ${av.length}`)
  }

  // 3) user 有自定义图 → <img src=/avatar/raw?...&v=>；assistant 没有 → 首字渐变 ------
  const userEl = rowEls.find((el) => el.props.message && el.props.message.role === 'user' && el.props.lead === 'first')
  const assistEl = rowEls.find((el) => el.props.message && el.props.message.role === 'assistant')
  if (!userEl || !assistEl) throw new Error('没找到 user / assistant 的样本消息')

  const userHost = await expand(await mount(userEl.type, userEl.props, { maxPasses: 6 }))
  const imgs = findByTag(userHost, 'img')
  const raw = imgs.filter((n) => String(n.props.src || '').includes('/avatar/raw'))
  if (raw.length !== 1) throw new Error(`user 的自定义头像应渲染 1 个 <img src=.../avatar/raw>，实际 ${raw.length}`)
  const src = String(raw[0].props.src)
  if (!src.includes('kind=user')) throw new Error(`自定义头像的 src 必须带 kind=user，实际 ${src}`)
  // v= 是缓存破坏参数：换图后 updatedAt 变，URL 跟着变，浏览器才不会拿旧图
  if (!src.includes('v=1700000000000')) throw new Error(`自定义头像的 src 必须带 v=<updatedAt>，实际 ${src}`)

  const assistHost = await expand(await mount(assistEl.type, assistEl.props, { maxPasses: 6 }))
  if (findByTag(assistHost, 'img').length !== 0) throw new Error('assistant 没传图，不该有 <img>')
  const auto = findByClass(assistHost, 'wilbot-avatar-auto')
  if (auto.length !== 1) throw new Error(`assistant 没传图应走自动生成，实际 ${auto.length} 个`)
  const initials = findByClass(assistHost, 'wilbot-avatar-initial')
  if (initials.length !== 1) throw new Error(`自动生成的头像应有 1 个首字，实际 ${initials.length}`)
  if (!collectText(initials[0]).join('')) throw new Error('自动生成的头像首字是空的')
  const bg = String((auto[0].props.style && auto[0].props.style.background) || '')
  if (!bg.includes('linear-gradient')) throw new Error(`自动生成头像应有渐变底，实际 ${bg || '（空）'}`)

  // 4) 头像靠哪边由 data-role 决定（CSS 的 row-reverse） ---------------------------
  for (const { props, host } of checked) {
        const msg = findByClass(host, 'wilbot-msg')
    if (msg.length !== 1) throw new Error('每条消息应有 1 个 .wilbot-msg')
    if (msg[0].props['data-role'] !== props.message.role) {
      throw new Error(`data-role 应为 ${props.message.role}，实际 ${msg[0].props['data-role']}`)
    }
  }
})

await check('头像设置：面板里能选图上传 / 恢复默认，且不会误调 /session/title', async () => {
  const before = fakeFetchCalls.length
  const page = await renderPage()
  const body = page.props.children[1]
  const partitionEl = (body.props.children || []).filter(Boolean)[0]
  const rendered = await mount(partitionEl.type, partitionEl.props || {}, {
    maxPasses: 20,
    act: (t) => {
      if (!findByClass(t, 'wilbot-msg').length) return false
      if (!findComponent(t, 'WorkbenchPanel').length) return false
    },
  })

  // 展开到工作台面板 —— 头像块在面板里
  const panels = findComponent(rendered, 'WorkbenchPanel')
  if (!panels.length) throw new Error('没找到 WorkbenchPanel')
  const panel = await mount(panels[0].type, panels[0].props || {}, { maxPasses: 12 })
  const host = await expand(panel)

  const rows = findByClass(host, 'wilbot-avatar-row')
  if (rows.length !== 2) throw new Error(`头像设置应有 2 行（我 / wilbot），实际 ${rows.length}`)

  const text = collectText(host).join('')
  if (!text.includes('头像')) throw new Error('面板里没有「头像」这一块')
  if (!text.includes('自定义图片')) throw new Error('user 已传图，状态应显示「自定义图片」')
  if (!text.includes('自动生成')) throw new Error('assistant 没传图，状态应显示「自动生成」')
  if (!text.includes('换一张')) throw new Error('已自定义的那一行应有「换一张」')
  if (!text.includes('选图片')) throw new Error('未自定义的那一行应有「选图片」')
  if (!text.includes('恢复默认')) throw new Error('已自定义的那一行应有「恢复默认」')

  // 两个隐藏的 file input（accept 限定图片），它是「自己选择图片上传」的入口。
  // 2026-11-25：面板里新增了「背景」块，也带一个 file input，所以这里不能数整个面板的
  // 所有 input —— 必须只在头像那两行里面数，否则会数成 3 个（实际踩过）。
  const files = rows.reduce((acc, row) => acc.concat(findByTag(row, 'input').filter((n) => n.props.type === 'file')), [])
  if (files.length !== 2) throw new Error(`头像区应有 2 个 file input，实际 ${files.length}`)
  for (const f of files) {
    const accept = String(f.props.accept || '')
    if (!accept.includes('image/png') || !accept.includes('image/jpeg')) {
      throw new Error(`file input 的 accept 应限定图片类型，实际 ${accept || '（空）'}`)
    }
  }

  // 上传不该顺手去改话题名（这是上一轮的回归：/session/title 只该由右键改名触发）
  const called = fakeFetchCalls.slice(before).map((c) => c.url)
  if (called.some((u) => u.includes('/session/title'))) {
    throw new Error('渲染头像设置时不该调用 /session/title')
  }
})


await check('头像拖拽（用户 2026-11-15 点单）：拖图到工作台头像上直接换，非图/超大/多张当场提示', async () => {
  const page = await renderPage()
  const body = page.props.children[1]
  const partitionEl = (body.props.children || []).filter(Boolean)[0]
  const rendered = await mount(partitionEl.type, partitionEl.props || {}, {
    maxPasses: 20,
    act: (t) => {
      if (!findComponent(t, 'WorkbenchPanel').length) return false
    },
  })

  const panels = findComponent(rendered, 'WorkbenchPanel')
  if (!panels.length) throw new Error('没找到 WorkbenchPanel')
  const panelTree = await mount(panels[0].type, panels[0].props || {}, { maxPasses: 12 })
  const pickers = findComponent(panelTree, 'AvatarPicker')
  if (pickers.length !== 2) throw new Error(`应有两个头像设置块，实际 ${pickers.length}`)

  // 拿 user 那一块（它的 meta 是自定义图）单独挂，才能直接调拖拽处理器
  const userPicker = pickers.find((el) => el.props && el.props.kind === 'user')
  if (!userPicker) throw new Error('没找到 kind=user 的头像设置块')

  const uploads = []
  const baseProps = {
    ...userPicker.props,
    onChange: async (kind, dataUrl) => {
      uploads.push({ kind, dataUrl })
    },
    onReset: async () => {},
    onZoom: () => {},
  }
  const img = { type: 'image/png', size: 1024, name: 'a.png' }

  const pickHost = await mount(userPicker.type, baseProps, {
    maxPasses: 16,
    acts: [
      // 1) 拖进来：高亮（data-drag=true），并且必须 preventDefault 才收得到 drop
      (t) => {
        const drop = findByClass(t, 'wilbot-avatar-drop')
        if (!drop.length) throw new Error('头像外面没有投放区 .wilbot-avatar-drop')
        const enter = fakeDragEvent([img])
        drop[0].props.onDragEnter(enter)
        if (!enter.defaultPrevented) throw new Error('dragenter 必须 preventDefault，否则 drop 收不到')
      },
      // 2) 悬停中：整行标成拖拽态，文案换成「松手就换上这张图」
      (t) => {
        const row = findByClass(t, 'wilbot-avatar-row')
        if (!row.length) return false
        if (row[0].props['data-drag'] !== 'true') return false
        const text = collectText(t).join('')
        if (!text.includes('松手就换上这张图')) throw new Error('拖拽悬停时文案没换')
        const drop = findByClass(t, 'wilbot-avatar-drop')
        const over = fakeDragEvent([img])
        drop[0].props.onDragOver(over)
        if (!over.defaultPrevented) throw new Error('dragover 必须 preventDefault')
        if (over.dataTransfer.dropEffect !== 'copy') throw new Error('dragover 的 dropEffect 应为 copy')
        // 拖出去：高亮要退回
        drop[0].props.onDragLeave(fakeDragEvent([img]))
      },
      // 3) 拖出去之后不再高亮，然后真的松手放一张图
      (t) => {
        const row = findByClass(t, 'wilbot-avatar-row')
        if (!row.length) return false
        if (row[0].props['data-drag'] !== 'false') return false
        const drop = findByClass(t, 'wilbot-avatar-drop')
        const ev = fakeDragEvent([img])
        drop[0].props.onDrop(ev)
        if (!ev.defaultPrevented) throw new Error('drop 必须 preventDefault，否则浏览器会直接打开这张图')
        if (uploads.length !== 1) throw new Error(`拖进来一张图应触发 1 次上传，实际 ${uploads.length}`)
        if (uploads[0].kind !== 'user') throw new Error(`上传应带上 kind=user，实际 ${uploads[0].kind}`)
        if (!String(uploads[0].dataUrl).startsWith('data:image/png;base64,')) {
          throw new Error(`应把文件读成 dataUrl 再上交，实际 ${uploads[0].dataUrl}`)
        }
      },
      // 4) 一次拖两张：不收，直接提示
      (t) => {
        const drop = findByClass(t, 'wilbot-avatar-drop')
        if (!drop.length) return false
        drop[0].props.onDrop(fakeDragEvent([img, { ...img, name: 'b.png' }]))
      },
      (t) => {
        const text = collectText(t).join('')
        if (!text.includes('一次只能拖一张图')) throw new Error(`拖多张应提示，实际：${text}`)
        if (uploads.length !== 1) throw new Error('拖多张不该再触发上传')
        // 5) 不是图片：拦下来，不发请求
        const drop = findByClass(t, 'wilbot-avatar-drop')
        drop[0].props.onDrop(fakeDragEvent([{ type: 'text/plain', size: 10, name: 'a.txt' }]))
      },
      (t) => {
        const text = collectText(t).join('')
        if (!text.includes('这不是图片文件')) throw new Error(`拖非图片应提示，实际：${text}`)
        // 6) 超过 2MB：前端先拦，别白等一个来回
        const drop = findByClass(t, 'wilbot-avatar-drop')
        drop[0].props.onDrop(fakeDragEvent([{ type: 'image/png', size: 3 * 1024 * 1024, name: 'big.png' }]))
      },
      (t) => {
        const text = collectText(t).join('')
        if (!text.includes('图片太大了，上限 2MB')) throw new Error(`超大图应提示，实际：${text}`)
        if (uploads.length !== 1) throw new Error('非图 / 超大图都不该触发上传')
      },
    ],
  })
  if (!pickHost) throw new Error('头像设置块没渲染出来')

  // 拖一段文字进来（没有 Files）不该抢系统行为
  const host2 = await expand(
    await mount(userPicker.type, baseProps, { maxPasses: 8 }),
  )
  const drop2 = findByClass(host2, 'wilbot-avatar-drop')
  const textDrag = fakeDragEvent([], { types: ['text/plain'] })
  drop2[0].props.onDragEnter(textDrag)
  if (textDrag.defaultPrevented) throw new Error('拖的不是文件时不该 preventDefault，会抢掉系统的拖拽行为')
})

await check('头像放大（用户 2026-11-15 点单）：点头像看大图，Esc / × / 点背景都能关', async () => {
  // follow 只在第一次吐这一帧，上一轮已经被消费掉了 —— 这条断言自己得再喂一次。
  const now = Date.now()
  const ev = (seq, time, msg) => ({ event: { type: msg.type, seq, time, data: msg.data } })
  nextSnapshotRecords = [
    ev(1, now, {
      type: 'user/message',
      data: { content: [{ type: 'text', text: '第一条' }], source: { kind: 'user' } },
    }),
    ev(2, now + 100, {
      type: 'assistant/message',
      data: { message: { content: [{ type: 'text', text: '回答' }] } },
    }),
  ]

  const page = await renderPage()
  const body = page.props.children[1]
  const partitionEl = (body.props.children || []).filter(Boolean)[0]
  const rendered = await mount(partitionEl.type, partitionEl.props || {}, {
    maxPasses: 20,
    act: (t) => {
      if (!findByClass(t, 'wilbot-msg').length) return false
    },
  })

  // 1) 消息旁的头像挂了 onZoom 才能点 ------------------------------------------
  const rowEls = findComponent(rendered, 'MessageRow')
  const userRow = rowEls.find((el) => el.props.message && el.props.message.role === 'user')
  if (!userRow) throw new Error('没找到 user 的样本消息')

  const opened = []
  const withZoom = await expand(
    await mount(userRow.type, { ...userRow.props, onZoom: (info) => opened.push(info) }, { maxPasses: 8 }),
  )
  const avatars = findByClass(withZoom, 'wilbot-avatar')
  if (avatars.length !== 1) throw new Error(`这条消息应有 1 个头像，实际 ${avatars.length}`)
  const av = avatars[0]
  if (av.props.role !== 'button') throw new Error('能放大的头像应带 role=button（键盘也能开）')
  if (av.props.tabIndex !== 0) throw new Error('能放大的头像应可聚焦（tabIndex=0）')
  if (av.props['data-zoomable'] !== 'true') throw new Error('能放大的头像应有 data-zoomable=true')
  if (av.props.title !== '点击放大') throw new Error('头像的提示文案应是「点击放大」')
  let stopped = false
  av.props.onClick({ stopPropagation: () => { stopped = true } })
  if (!stopped) throw new Error('点头像必须 stopPropagation，否则会把外面一层的动作也带出来')
  if (opened.length !== 1) throw new Error(`点头像应触发 1 次放大，实际 ${opened.length}`)
  if (opened[0].kind !== 'user') throw new Error(`放大时应带上 kind=user，实际 ${opened[0].kind}`)
  if (!opened[0].meta || opened[0].meta.updatedAt !== 1700000000000) {
    throw new Error('放大时应把这张头像的元信息一并带上（否则弹层不知道显示哪张）')
  }
  // 键盘：Enter / 空格也要能开
  av.props.onKeyDown({ key: 'Enter', preventDefault() {} })
  if (opened.length !== 2) throw new Error('Enter 键也该能打开大图')

  // 2) 不传 onZoom 时头像不可点（别让每条消息都长出一个按钮） ---------------------
  // 注意要把 onZoom 显式置空：userRow.props 里本来就带着 buildMessageNodes 传下来的
  // setZoom，光 `{ ...userRow.props }` 是覆盖不掉的（踩过）。
  const plainRows = await expand(
    await mount(userRow.type, { ...userRow.props, onZoom: undefined }, { maxPasses: 8 }),
  )
  const plainAv = findByClass(plainRows, 'wilbot-avatar')
  if (plainAv[0].props.role === 'button') throw new Error('没传 onZoom 时不该把头像做成按钮')
  if (plainAv[0].props['data-zoomable'] !== 'false') throw new Error('没传 onZoom 时应 data-zoomable=false')

  // 3) 弹层：自定义图 → 大图；自动生成 → 一句提示而不是放大的字 ------------------
  const zoomComps = findComponent(rendered, 'AvatarZoom')
  if (!zoomComps.length) throw new Error('聊天分区里没挂 AvatarZoom 弹层')
  const zoomComp = zoomComps[0]

  // zoom 为 null 时什么都不渲染（不能留一个透明遮罩挡住点击）
  const closedTree = await mount(zoomComp.type, { zoom: null, onClose: () => {} }, { maxPasses: 4 })
  if (closedTree !== null) throw new Error('没点开时不该渲染任何遮罩')

  const closes = []
  const openTree = await mount(
    zoomComp.type,
    { zoom: { kind: 'user', name: '我', meta: { updatedAt: 1700000000000 } }, onClose: () => closes.push('x') },
    {
      maxPasses: 8,
      acts: [
        // Esc 关：监听挂在 document 上，必须在挂载期间触发（卸载时会被摘掉）
        () => {
          const list = docListeners.keydown || []
          if (!list.length) throw new Error('弹层打开时没在 document 上挂 keydown')
          list[list.length - 1]({ key: 'Escape' })
          if (closes.length !== 1) throw new Error('按 Esc 应关闭弹层')
        },
      ],
    },
  )
  const openHost = await expand(openTree)
  const overlays = findByClass(openHost, 'wilbot-zoom')
  if (overlays.length !== 1) throw new Error(`应渲染 1 个遮罩，实际 ${overlays.length}`)
  if (overlays[0].props.role !== 'dialog') throw new Error('遮罩应带 role=dialog')
  if (overlays[0].props['aria-modal'] !== 'true') throw new Error('遮罩应带 aria-modal=true')
  const bigImgs = findByTag(openHost, 'img').filter((n) => String(n.props.src || '').includes('/avatar/raw'))
  if (bigImgs.length !== 1) throw new Error(`自定义头像应放大成 1 张大图，实际 ${bigImgs.length}`)
  if (!String(bigImgs[0].props.src).includes('kind=user')) throw new Error('大图的 src 应带 kind=user')
  if (findByClass(openHost, 'wilbot-zoom-img').length !== 1) throw new Error('大图应带 .wilbot-zoom-img 类')
  // 点背景关
  overlays[0].props.onClick()
  if (closes.length !== 2) throw new Error('点背景应关闭弹层')
  // 右上角 × 关（且不能连带把背景那次也算进来）
  const closeBtns = findByClass(openHost, 'wilbot-zoom-close')
  if (closeBtns.length !== 1) throw new Error(`应有 1 个关闭按钮，实际 ${closeBtns.length}`)
  let bgHits = 0
  closeBtns[0].props.onClick({ stopPropagation: () => { bgHits += 1 } })
  if (bgHits !== 1) throw new Error('点 × 时不该再冒泡到背景（否则会关两次）')
  if (closes.length !== 3) throw new Error('点 × 应关闭弹层')

  // 自动生成的头像：不放大一个巨大的字，而是说清楚「还没换过图」
  const autoHost = await expand(
    await mount(zoomComp.type, { zoom: { kind: 'assistant', name: 'wilbot', meta: null }, onClose: () => {} }, { maxPasses: 8 }),
  )
  if (findByTag(autoHost, 'img').length !== 0) throw new Error('自动生成的头像不该假装有图')
  if (!findByClass(autoHost, 'wilbot-zoom-empty').length) throw new Error('自动生成时应显示提示块')
  const autoText = collectText(autoHost).join('')
  if (!autoText.includes('这是自动生成的头像')) throw new Error(`提示文案不对：${autoText}`)
  if (findByClass(autoHost, 'wilbot-zoom-img').length !== 0) throw new Error('自动生成时不该有放大图')
})


await check('输入框工具条（用户 2026-11-15 点单）：图片 / 文件 / 表情三个按钮，缺上传服务时收掉前两个', async () => {
  const { rendered } = await renderActivePartition(await renderPage())
  const host = await expand(rendered)
  const bars = findByClass(host, 'wilbot-composer-bar')
  if (bars.length !== 1) throw new Error(`输入行应恰好 1 条，实际 ${bars.length}`)
  const barTree = await expand(bars[0])
  const tools = findByClass(barTree, 'wilbot-tool')
  if (tools.length !== 3) throw new Error(`应有 3 个工具按钮（图片/文件/表情），实际 ${tools.length}`)
  const titles = tools.map((t) => String(t.props.title || ''))
  if (!titles[0].includes('图片')) throw new Error(`第 1 个按钮应是发图片：${titles[0]}`)
  if (!titles[1].includes('文件')) throw new Error(`第 2 个按钮应是发文件：${titles[1]}`)
  if (!titles[2].includes('表情')) throw new Error(`第 3 个按钮应是表情：${titles[2]}`)
  for (const t of tools) {
    if (t.props.disabled) throw new Error(`有 fileUpload 服务时三个按钮都该可用：${t.props.title}`)
  }
  // 两个隐藏的 <input type="file"> 必须在（点按钮只是替用户点它们）
  const inputs = findByClass(barTree, 'wilbot-tool-input')
  if (inputs.length !== 2) throw new Error(`应有 2 个隐藏文件输入，实际 ${inputs.length}`)
  if (String(inputs[0].props.accept || '') !== 'image/png,image/jpeg,image/webp,image/gif') {
    throw new Error(`图片输入框的 accept 只该收四种官方支持的格式：${inputs[0].props.accept}`)
  }
  if (inputs[0].props.multiple !== true) throw new Error('图片输入框应允许多选')
  if (String(inputs[1].props.accept || '') !== '') throw new Error('文件输入框不该限制类型')
})

await check('输入框工具条图标（用户 2026-11-27）：前两个是线条 SVG，第三个是他指定的位图小脸，不再用 emoji', async () => {
  const { rendered } = await renderActivePartition(await renderPage())
  const host = await expand(rendered)
  const barTree = await expand(findByClass(host, 'wilbot-composer-bar')[0])
  const tools = findByClass(barTree, 'wilbot-tool')
  if (tools.length !== 3) throw new Error(`应有 3 个工具按钮，实际 ${tools.length}`)

  const textOf = (node) => String(collectText(node) || '')

  // 图标是函数组件（ComposerImageIcon 等），假 React 不会自动渲染子组件，
  // 必须 expand 一遍才能看到里面的 <svg> / <img>。
  const expanded = []
  for (const t of tools) expanded.push(await expand(t))

  // 前两个：必须是 svg，不能还是 emoji 字符（emoji 在不同系统上形状不一，和界面其它线条图标不是一个语汇）
  for (const idx of [0, 1]) {
    const label = textOf(tools[idx])
    for (const ch of ['🖼', '📄', '😊']) {
      if (label.includes(ch)) throw new Error(`第 ${idx + 1} 个按钮里还有 emoji ${ch}：${label}`)
    }
    const svgs = findByTag(expanded[idx], 'svg', [])
    if (svgs.length !== 1) throw new Error(`第 ${idx + 1} 个按钮应有 1 个内联 svg 图标，实际 ${svgs.length}`)
    const svg = svgs[0]
    if (svg.props.width !== 15 || svg.props.height !== 15) {
      throw new Error(`图标该是 15x15（和 26x26 的按钮成比例），实际 ${svg.props.width}x${svg.props.height}`)
    }
    if (svg.props.fill !== 'none') throw new Error('线条图标必须 fill:none，否则会糊成一团')
    // 描边必须跟 currentColor，这样 hover/禁用能自动变色，不用另写一套 CSS
    const strokes = []
    const walk = (n) => {
      if (!n || typeof n !== 'object') return
      if (Array.isArray(n)) { n.forEach(walk); return }
      if (n.props && n.props.stroke) strokes.push(n.props.stroke)
      if (n.props) walk(n.props.children)
    }
    walk(svg)
    if (!strokes.length) throw new Error(`第 ${idx + 1} 个图标没有任何 stroke`)
    if (strokes.some((s) => s !== 'currentColor')) {
      throw new Error(`第 ${idx + 1} 个图标的描边必须全是 currentColor，实际 ${strokes.join(',')}`)
    }
  }

  // 第三个：用户那张图的圆脸。必须是 img 且 src 是内联 data URL（不能走网络、不能读本地文件）
  const faces = findByClass(expanded[2], 'wilbot-tool-face')
  if (faces.length !== 1) throw new Error(`表情按钮里应有 1 个位图小脸，实际 ${faces.length}`)
  const src = String(faces[0].props.src || '')
  if (!src.startsWith('data:image/png;base64,')) {
    throw new Error(`小脸必须是内联 PNG data URL（离线可用），实际开头：${src.slice(0, 32)}`)
  }
  if (src.length < 1000) throw new Error(`内联图太小了，可能是占位：${src.length} 字符`)
  if (faces[0].props.draggable !== false) throw new Error('小脸不该能被拖走')
})

await check('表情面板（用户 2026-11-15 点单）：点一下往草稿里插字符，点外面或 Esc 收起', async () => {
  const { rendered } = await renderActivePartition(await renderPage())
  const host = await expand(rendered)
  const bar = findByClass(host, 'wilbot-composer-bar')[0]
  const toolComps = findComponent(bar, 'ComposerTools')
  if (!toolComps.length) throw new Error('输入行里没挂 ComposerTools')
  const toolsEl = toolComps[0]
  const picked = []

  // 默认收起
  const closed = await mount(toolsEl.type, { ...toolsEl.props, onPickEmoji: (c) => picked.push(c) }, { maxPasses: 8 })
  if (findByClass(closed, 'wilbot-emoji').length !== 0) throw new Error('表情面板默认应收起')

  // 点 😊 打开 → 面板里有一堆表情 → 点一个就插进草稿并收起
  await mount(
    toolsEl.type,
    { ...toolsEl.props, onPickEmoji: (c) => picked.push(c) },
    {
      maxPasses: 24,
      acts: [
        // 1) 点第 3 个按钮（表情）。点完要让 mount 进下一轮，所以不能 return false
        //    （return false 是「这一步没成功，重试同一 step」——那样会反复点击、无限开关）。
        (t) => {
          const btns = findByClass(t, 'wilbot-tool')
          if (btns.length !== 3) return false
          btns[2].props.onClick()
        },
        // 2) 等面板出现
        (t) => {
          if (!findByClass(t, 'wilbot-emoji').length) return false
        },
        // 3) 面板里每个按钮都得有字符（纯前端，不是图片/链接），点第一个
        (t) => {
          const items = findByClass(t, 'wilbot-emoji-btn')
          if (!items.length) throw new Error('表情面板里没有可点的表情')
          for (const b of items) {
            if (!collectText(b).join('')) throw new Error('有表情按钮是空的')
          }
          items[0].props.onClick()
          if (picked.length !== 1) throw new Error(`点一个表情应回调 1 次，实际 ${picked.length}`)
          if (!picked[0]) throw new Error('回调的字符是空的')
        },
        // 4) 选完必须自己收起，否则挡住输入框
        (t) => {
          if (findByClass(t, 'wilbot-emoji').length !== 0) throw new Error('选完一个表情后面板应收起')
        },
      ],
    },
  )

  // Esc 也能关
  await mount(toolsEl.type, { ...toolsEl.props, onPickEmoji: () => {} }, {
    maxPasses: 24,
    acts: [
      (t) => {
        const btns = findByClass(t, 'wilbot-tool')
        if (btns.length !== 3) return false
        btns[2].props.onClick()
      },
      (t) => {
        if (!findByClass(t, 'wilbot-emoji').length) return false
        const list = docListeners.keydown || []
        if (!list.length) throw new Error('表情面板打开时没在 document 上挂 keydown')
        list[list.length - 1]({ key: 'Escape' })
      },
      (t) => {
        if (findByClass(t, 'wilbot-emoji').length !== 0) throw new Error('按 Esc 后面板应收起')
      },
    ],
  })
})

await check('待发附件（用户 2026-11-15 点单）：图片走 uploadImage、文件走 upload，发送时附件在前且只传回执', async () => {
  uploadCalls.length = 0
  promptCalls.length = 0
  const page = await renderPage()
  const body = page.props.children[1]
  const partitionEl = (body.props.children || []).filter(Boolean)[0]

  await mount(partitionEl.type, partitionEl.props || {}, {
    maxPasses: 40,
    acts: [
      // 1) 等会话就绪（输入框可用）
      (t) => {
        const inputs = findByClass(t, 'wilbot-input')
        if (!inputs.length) return false
        if (inputs[0].props.disabled) return false
      },
      // 2) 等价于用户点了「发图片」选了张图、「发文件」选了份文档：
      //    工具条拿到的 onPickImages/onPickFiles 就是 ChatPartition 的 addFiles。
      (t) => {
        const tools = findComponent(t, 'ComposerTools')
        if (!tools.length) return false
        tools[0].props.onPickImages([{ name: '截图.png', type: 'image/png', size: 2048 }])
        tools[0].props.onPickFiles([{ name: '说明.pdf', type: 'application/pdf', size: 4096 }])
      },
      // 3) 等两笔上传都到手（图片进 uploadImage，其它走 upload）
      (t) => {
        if (uploadCalls.length < 2) return false
      },
      (t) => {
        if (uploadCalls.length !== 2) throw new Error(`应上传 2 个文件，实际 ${uploadCalls.length}`)
        const image = uploadCalls.find((c) => c.kind === 'image')
        const file = uploadCalls.find((c) => c.kind === 'file')
        if (!image) throw new Error('图片没走 uploadImage（走错的话历史里渲染不出图）')
        if (image.mediaType !== 'image/png') throw new Error(`图片的 mediaType 不对：${image.mediaType}`)
        if (!file) throw new Error('普通文件没走 upload')
        const chips = findComponent(t, 'AttachmentChip')
        if (chips.length !== 2) throw new Error(`待发区应有 2 个附件，实际 ${chips.length}`)
        for (const c of chips) {
          if (c.props.item.status !== 'ready') throw new Error(`上传完的附件状态应是 ready，实际 ${c.props.item.status}`)
          if (!c.props.item.receiptId) throw new Error('上传完的附件应有回执 id')
        }
      },
      // 4) 填一句文字，等发送按钮可点
      (t) => {
        const inputs = findByClass(t, 'wilbot-input')
        if (!inputs.length) return false
        inputs[0].props.onChange({ target: { value: '这两张你看看' } })
      },
      (t) => {
        const btn = findByClass(t, 'wilbot-send')[0]
        if (!btn || btn.props.disabled) return false
      },
      // 5) 发送
      (t) => {
        findByClass(t, 'wilbot-send')[0].props.onClick()
      },
      (t) => {
        if (!promptCalls.length) return false
        if (promptCalls.length !== 1) throw new Error(`应只发一次，实际 ${promptCalls.length}`)
        const content = promptCalls[0].content || []
        if (content.length !== 3) throw new Error(`content 应有 3 段（2 附件 + 1 文字），实际 ${content.length}`)
        // 官方顺序：附件在前、文字在后（原生 composer 就是这么拼的）
        if (content[0].type !== 'file' || content[1].type !== 'file') {
          throw new Error(`附件必须排在前面，实际 ${content.map((c) => c.type).join(',')}`)
        }
        if (!content[0].receiptId || !content[1].receiptId) throw new Error('附件必须带 receiptId')
        if (content[2].type !== 'text' || content[2].text !== '这两张你看看') {
          throw new Error(`文字应完整排在最后，实际 ${JSON.stringify(content[2])}`)
        }
        // 发出去之后待发区要清空，否则下一次会重复带上
        if (findComponent(t, 'AttachmentChip').length !== 0) throw new Error('发完之后待发附件应清空')
      },
    ],
  })
})

await check('拖文件到聊天区（用户 2026-11-15 点单）：高亮 + 松手就上传，拖文字不抢', async () => {
  uploadCalls.length = 0
  const page = await renderPage()
  const body = page.props.children[1]
  const partitionEl = (body.props.children || []).filter(Boolean)[0]

  await mount(partitionEl.type, partitionEl.props || {}, {
    maxPasses: 40,
    acts: [
      (t) => {
        const inputs = findByClass(t, 'wilbot-input')
        if (!inputs.length) return false
        if (inputs[0].props.disabled) return false
      },
      // 1) 拖着文件进入聊天区 → 高亮；不 preventDefault 的话浏览器根本不触发 drop
      (t) => {
        const conv = findByClass(t, 'wilbot-conv')[0]
        if (!conv) return false
        const enter = fakeDragEvent([{ name: 'a.png', type: 'image/png', size: 512 }])
        conv.props.onDragEnter(enter)
        if (!enter.defaultPrevented) throw new Error('拖文件进来时必须 preventDefault，否则 drop 永远不触发')
      },
      (t) => {
        const conv = findByClass(t, 'wilbot-conv')[0]
        if (conv.props['data-drop'] !== 'true') return false
        const over = fakeDragEvent([{ name: 'a.png', type: 'image/png', size: 512 }])
        conv.props.onDragOver(over)
        if (over.dataTransfer.dropEffect !== 'copy') throw new Error('拖过来时鼠标应显示「复制」而不是「禁止」')
      },
      // 2) 松手 → 真的进了待发区并开始上传
      (t) => {
        const conv = findByClass(t, 'wilbot-conv')[0]
        const drop = fakeDragEvent([{ name: 'a.png', type: 'image/png', size: 512 }])
        conv.props.onDrop(drop)
        if (!drop.defaultPrevented) throw new Error('drop 必须 preventDefault，否则浏览器会直接打开这个文件')
      },
      (t) => {
        if (!uploadCalls.length) return false
        if (uploadCalls.length !== 1) throw new Error(`松手应上传 1 次，实际 ${uploadCalls.length}`)
        if (uploadCalls[0].kind !== 'image') throw new Error('png 应走 uploadImage')
        if (findByClass(t, 'wilbot-conv')[0].props['data-drop'] !== 'false') throw new Error('松手后高亮应清掉')
        if (!findComponent(t, 'AttachmentChip').length) throw new Error('松手后的文件应出现在待发区')
      },
      // 3) 拖一段选中的文字进来：不该接管（那是 textarea 自己的事）
      (t) => {
        const conv = findByClass(t, 'wilbot-conv')[0]
        const textDrag = fakeDragEvent([], { types: ['text/plain'] })
        conv.props.onDragEnter(textDrag)
        if (textDrag.defaultPrevented) throw new Error('拖的是文字时不该 preventDefault，会抢掉输入框的行为')
        if (conv.props['data-drop'] !== 'false') throw new Error('拖文字时不该亮起「松手就发文件」')
      },
    ],
  })
})

await check('人格设置（用户 2026-11-16 点单）：面板里能改、能关、能恢复内置，正文只在展开时拉', async () => {
  /*
   * 用户原话：「关于这个给 wilbot 会话单独加一段人格，我希望有一个界面也可以给我设定」。
   *
   * 这里要验的四件事，缺一件界面就不可用：
   *   1. 收起时只显示状态（「关着 / 自定义 / 内置」），不发请求 —— 侧栏每几秒轮询，不能每次都拉几千字
   *   2. 展开才 GET /persona，且正文框里是当前生效的那段
   *   3. 改完点保存，POST 回的是**用户框里那串字**（不是内置那段）
   *   4. 关掉开关 → POST {enabled:false}，且正文框消失（留着会让人以为还在生效）
   */
  personaState.enabled = true
  personaState.custom = ''
  personaState.customOn = false
  personaState.attached = ['main']
  const before = fakeFetchCalls.length

  const page = await renderPage()
  const body = page.props.children[1]
  const partitionEl = (body.props.children || []).filter(Boolean)[0]
  const rendered = await mount(partitionEl.type, partitionEl.props || {}, {
    maxPasses: 20,
    act: (t) => {
      if (!findComponent(t, 'WorkbenchPanel').length) return false
    },
  })

  const panels = findComponent(rendered, 'WorkbenchPanel')
  if (!panels.length) throw new Error('没找到 WorkbenchPanel')
  const panelTree = await mount(panels[0].type, panels[0].props || {}, { maxPasses: 14 })
  const editorEl = findComponent(panelTree, 'PersonaEditor')[0]
  if (!editorEl) throw new Error('工作台里没有「人格」设置块')

  // 1) 收起态：有状态文案，没有正文框，也没有打过 /persona
  const collapsed = await mount(editorEl.type, editorEl.props || {}, { maxPasses: 10 })
  const collapsedText = collectText(collapsed).join('')
  if (!collapsedText.includes('内置')) throw new Error(`收起时应显示当前人格来源，实际「${collapsedText}」`)
  if (findByClass(collapsed, 'wilbot-persona-text').length !== 0) {
    throw new Error('收起时不该渲染正文框')
  }
  const collapsedCalls = fakeFetchCalls.slice(before).filter((c) => c.url.includes('/persona'))
  if (collapsedCalls.length !== 0) {
    throw new Error(`收起时不该请求 /persona（每几秒轮询一次会很浪费），实际 ${collapsedCalls.length} 次`)
  }

  // 2) 点「调整」→ 拉正文；3) 改成自己的话 → 保存；4) 关开关
  const editedText = '说话短一点，别列清单，也别喊我「您」。'
  let typed = false
  let saved = false
  let toggled = false
  const openTree = await mount(editorEl.type, editorEl.props || {}, {
    maxPasses: 30,
    acts: [
      (t) => {
        const btn = findByClass(t, 'wilbot-avatar-btn').find((b) => collectText(b).join('') === '调整')
        if (!btn) return false
        btn.props.onClick()
      },
      (t) => {
        // 等 GET /persona 回来、正文框渲染出来
        const boxes = findByClass(t, 'wilbot-persona-text')
        if (!boxes.length) return false
        if (!String(boxes[0].props.value || '').includes('wilbot')) {
          throw new Error('展开后正文框里应是当前生效的人格（内置那段），实际是空的')
        }
      },
      (t) => {
        if (typed) return
        const box = findByClass(t, 'wilbot-persona-text')[0]
        typed = true
        box.props.onChange({ target: { value: editedText } })
      },
      (t) => {
        if (!typed || saved) return
        // 等新值渲染出来再点保存：同一轮里点保存拿到的还是旧表单（这条坑踩过两次）
        const box = findByClass(t, 'wilbot-persona-text')[0]
        if (!box || String(box.props.value || '') !== editedText) return false
        const btn = findByClass(t, 'wilbot-avatar-btn').find((b) => collectText(b).join('').includes('保存'))
        if (!btn || btn.props.disabled) return false
        saved = true
        btn.props.onClick()
      },
      (t) => {
        if (!saved) return
        const posted = fakeFetchCalls.filter((c) => c.url.includes('/persona') && c.init && c.init.method === 'POST')
        if (!posted.length) return false
        const last = JSON.parse(String(posted[posted.length - 1].init.body || '{}'))
        if (last.text !== editedText) {
          throw new Error(`保存时应回传用户框里那串字，实际 ${JSON.stringify(last.text)}`)
        }
        // 4) 关开关
        if (toggled) return
        const box = findByTag(t, 'input').find((i) => i.props.type === 'checkbox')
        if (!box) return false
        toggled = true
        box.props.onChange({ target: { checked: false } })
      },
      (t) => {
        if (!toggled) return
        const posted = fakeFetchCalls.filter((c) => c.url.includes('/persona') && c.init && c.init.method === 'POST')
        const last = JSON.parse(String(posted[posted.length - 1].init.body || '{}'))
        if (last.enabled !== false) throw new Error(`关开关时应回传 enabled:false，实际 ${JSON.stringify(last)}`)
        if (findByClass(t, 'wilbot-persona-text').length !== 0) {
          throw new Error('关掉之后不该还显示正文框（会让人以为还在生效）')
        }
      },
    ],
  })
  void openTree
  // 收尾：别让后面的用例读到「已关闭」的假状态
  personaState.enabled = true
  personaState.custom = ''
  personaState.customOn = false
  personaState.attached = ['main']
})

await check('会话还没就绪时也可以先打字（用户 2026-11-18：新一天发消息卡着打不进字）', async () => {
  // 复现条件：插件刚载入、Host 正忙着解压会话日志，`/session` 迟迟不回。
  // 那时候 ChatPartition 的 activeId 还是空串 —— 原来的 textarea 是
  // `disabled: !activeId`，用户点开面板想说话，光标根本进不去。
  // 注意：草稿是组件内部 state，只能在**同一次挂载**里验，
  // 重新 mount 会还原 hookStore（踩过一次：报「字丢了」其实是 mount 语义）。
  holdSession = true
  try {
    const page = await renderPage()
    const body = page.props.children[1]
    const partitionEl = (body.props.children || []).filter(Boolean)[0]
    let typedOnce = false
    await mount(partitionEl.type, partitionEl.props || {}, {
      maxPasses: 12,
      acts: [
        (t) => {
          const inputs = findByClass(t, 'wilbot-input')
          if (inputs.length !== 1) return false
          const box = inputs[0]
          if (box.props.disabled) throw new Error('会话没就绪时输入框被禁用了 —— 用户会「打不进字」')
          const ph = String(box.props.placeholder || '')
          if (!ph.includes('可以先把要说的话打在这里')) {
            throw new Error(`会话没就绪时应提示可以先打字，实际占位：${ph}`)
          }
          typedOnce = true
          box.props.onChange({ target: { value: '先打着字' } })
        },
        (t) => {
          if (!typedOnce) return false
          const box = findByClass(t, 'wilbot-input')[0]
          if (String(box.props.value || '') !== '先打着字') {
            throw new Error(`就绪前打的字丢了，实际值：${JSON.stringify(box.props.value)}`)
          }
          // 没会话时按 Enter 不能炸（send 自己会拦）
          box.props.onKeyDown({ key: 'Enter', shiftKey: false, preventDefault() {} })
        },
      ],
    })
  } finally {
    holdSession = false
  }
})

await check('背景（用户 2026-11-25 两轮）：铺满整页，预设 / 传图 / 遮罩滑块都能用', async () => {
  // 用户原话第一轮：「我想给咱的wilbot界面加一个壁纸一样的背景」+「只铺聊天区」
  // 第二轮（m17062）：「关于那个遮罩我希望设置成滑块，关于背景范围我希望设置大一点，
  //                      第一张图范围都可以覆盖」→ 铺整页 + 三档按钮换滑块。
  // 这条钉住四件事：
  //   ① 默认（preset=none 且没自定义图）不生成任何 data-backdrop —— 和没这功能时一样
  //   ② 选预设后 **.wilbot-page** 上有 data-backdrop='preset' + data-preset + --wilbot-backdrop-mask
  //   ③ 传自定义图后走 data-backdrop='image'，style 里 --wilbot-backdrop-url 指向 /backdrop/raw
  //   ④ 遮罩是滑块（input[type=range]）+ 百分比，松手才 POST opacity 数字
  // 另验「不再只铺聊天区」：.wilbot-conv 上不该再有 data-backdrop。
  const css = injectedStyles.map((s) => String(s.textContent || '')).join('\n')
  for (const sel of [
    ".wilbot-page[data-backdrop]::before",
    ".wilbot-page[data-backdrop='image']::before",
    "data-preset='aurora'",
    "--wilbot-backdrop-mask",
  ]) {
    if (!css.includes(sel)) throw new Error(`样式里缺少背景规则：${sel}`)
  }
  // 窄屏（<=760px）**也**必须显示背景。
  // 2026-11-30 用户拿手机截图报「特定情况下背景无法生效」：原来是 @media 里
  // 一段 display:none 把两个伪元素关了。他明确要「我要都能显示的，性能方面
  // 其实你不需要太担心，你尽力做就行」→ 这里改成反向断言，防止以后又有人
  // 顺手把窄屏背景关掉。
  const narrow = css.match(/@media \(max-width: 760px\)\s*\{([\s\S]*?)\n\}/)
  if (narrow && /\[data-backdrop\][^{]*::(?:before|after)\s*\{[^}]*display:\s*none/.test(narrow[1])) {
    throw new Error('窄屏断点里又把背景关掉了（用户 2026-11-30 明确要求手机上也要显示）')
  }
  // 反过来：窄屏这段必须还在、而且只做可读性适配（气泡不透明 / 工作台保留底色）
  if (!narrow) throw new Error('样式里找不到窄屏断点 @media (max-width: 760px)')
  if (!/\[data-backdrop\][^{]*\.wilbot-bubble/.test(narrow[1])) {
    throw new Error('窄屏断点里应该把助手气泡改成不透明底（背景透上来会糊字）')
  }

  // —— ① 默认态：整页上不该有任何 data-backdrop ——
  const plain = await renderPage()
  const plainHost = await expand(plain)
  const plainPage = findByClass(plainHost, 'wilbot-page')[0]
  if (!plainPage) throw new Error('没找到 .wilbot-page')
  if (plainPage.props['data-backdrop'] !== undefined) {
    throw new Error(`默认不该铺背景，实际 data-backdrop=${JSON.stringify(plainPage.props['data-backdrop'])}`)
  }

  try {
    // —— ② 选预设：整页出现 data-backdrop='preset'，聊天区不再带 ——
    WILBOT_STATE.backdrop = { preset: 'aurora', opacity: 0.86, custom: null }
    const page2 = await renderPage()
    const host2 = await expand(page2)
    const pageEl = findByClass(host2, 'wilbot-page')[0]
    if (!pageEl) throw new Error('预设态没找到 .wilbot-page')
    if (pageEl.props['data-backdrop'] !== 'preset') {
      throw new Error(`预设态 data-backdrop 应为 preset，实际 ${String(pageEl.props['data-backdrop'])}`)
    }
    if (pageEl.props['data-preset'] !== 'aurora') throw new Error(`data-preset 应为 aurora，实际 ${String(pageEl.props['data-preset'])}`)
    const maskVar = (pageEl.props.style || {})['--wilbot-backdrop-mask']
    if (String(maskVar) !== '0.86') {
      throw new Error(`遮罩应通过 --wilbot-backdrop-mask 传 0.86，实际 ${JSON.stringify(maskVar)}`)
    }
    const conv2 = findByClass(host2, 'wilbot-conv')[0]
    if (conv2 && conv2.props['data-backdrop'] !== undefined) {
      throw new Error('背景已提到整页，聊天区上不该再有 data-backdrop')
    }

    // —— ③ 传自定义图：变成 image 模式，style 里带 /backdrop/raw 的 url ——
    WILBOT_STATE.backdrop = {
      preset: 'none',
      opacity: 0.72,
      custom: { mime: 'image/png', bytes: 4096, updatedAt: 1700000777000 },
    }
    const page3 = await renderPage()
    const host3 = await expand(page3)
    const pageEl3 = findByClass(host3, 'wilbot-page')[0]
    if (!pageEl3) throw new Error('自定义图态没找到 .wilbot-page')
    if (pageEl3.props['data-backdrop'] !== 'image') {
      throw new Error(`有自定义图时 data-backdrop 应为 image，实际 ${String(pageEl3.props['data-backdrop'])}`)
    }
    const styleStr = JSON.stringify(pageEl3.props.style || {})
    if (!styleStr.includes('/wilbot/api/backdrop/raw')) {
      throw new Error(`自定义图应把 --wilbot-backdrop-url 指向 /backdrop/raw，实际 style=${styleStr}`)
    }
    if (!styleStr.includes('v=1700000777000')) {
      throw new Error(`背景图 URL 应带 v=<updatedAt> 破缓存，实际 style=${styleStr}`)
    }

    // —— ④ 面板里的设置控件：预设 4 颗 / 遮罩是滑块 / 一个 file input / 能发 POST ——
    const panels = findComponent(host3, 'WorkbenchPanel')
    if (!panels.length) throw new Error('没找到 WorkbenchPanel')
    const panelTree = await mount(panels[0].type, panels[0].props || {}, { maxPasses: 12 })
    const panelHost = await expand(panelTree)
    const chips = findByClass(panelHost, 'wilbot-bd-chip')
    if (chips.length !== 4) throw new Error(`背景预设应有 4 颗按钮，实际 ${chips.length}`)
    const chipText = chips.map((c) => collectText(c).join('')).join('|')
    for (const want of ['无', '极光', '黄昏', '纸纹']) {
      if (!chipText.includes(want)) throw new Error(`背景按钮里缺「${want}」，实际 ${chipText}`)
    }
    // 遮罩：滑块 + 百分比，且不能再有「遮罩 淡/中/浓」按钮
    const ranges = findByClass(panelHost, 'wilbot-bd-range').filter((n) => n.props && n.props.type === 'range')
    if (ranges.length !== 1) throw new Error(`遮罩应有 1 个滑块，实际 ${ranges.length}`)
    if (ranges[0].props.max !== '100' || ranges[0].props.min !== '0') {
      throw new Error(`滑块范围应为 0~100，实际 min=${String(ranges[0].props.min)} max=${String(ranges[0].props.max)}`)
    }
    const pct = findByClass(panelHost, 'wilbot-bd-pct').map((n) => collectText(n).join('')).join('')
    if (!pct.includes('72%')) throw new Error(`滑块旁应显示 72%，实际 ${pct}`)
    if (chipText.includes('遮罩')) throw new Error(`遮罩不该再是按钮（用户要滑块），实际 ${chipText}`)
    // 背景区的 file input
    const bdRows = findByClass(panelHost, 'wilbot-backdrop-row')
    if (!bdRows.length) throw new Error('没找到 .wilbot-backdrop-row')
    const bdFile = findByTag(bdRows[0], 'input').filter((n) => n.props.type === 'file')
    if (bdFile.length !== 1) throw new Error(`背景区应有 1 个 file input，实际 ${bdFile.length}`)

    // 拖动滑块 → 只改本地显示值，不发请求；松手（mouseup）才 POST 数字
    // 2026-11-25 真 bug 回归：绝不能挂 onChangeCapture —— 捕获阶段先于 onChange 跑，
    // 每动一格就提交上一步并把滑块弹回/禁用掉，表现是「按住拖不动」。
    if (ranges[0].props.onChangeCapture) {
      throw new Error('滑块不该挂 onChangeCapture（会让拖动时每步提交一次，滑块拖不动）')
    }
    const before = fakeFetchCalls.length
    ranges[0].props.onChange({ target: { value: '45' } })
    await new Promise((r) => setTimeout(r, 30))
    const postedDuringDrag = fakeFetchCalls
      .slice(before)
      .filter((c) => String(c.url).includes('/wilbot/api/backdrop'))
    if (postedDuringDrag.length) throw new Error('拖动过程中不该发请求（会打满端点）')
    ranges[0].props.onMouseUp()
    await new Promise((r) => setTimeout(r, 30))
    const posted = fakeFetchCalls
      .slice(before)
      .filter((c) => String(c.url).includes('/wilbot/api/backdrop') && String((c.init && c.init.method) || '').toUpperCase() === 'POST')
    if (!posted.length) throw new Error('松手没有 POST /backdrop')
    const payload = JSON.parse(posted[0].init.body)
    if (typeof payload.opacity !== 'number' || Math.abs(payload.opacity - 0.45) > 1e-6) {
      throw new Error(`POST 的 opacity 应为数字 0.45，实际 ${JSON.stringify(payload)}`)
    }

    // 点「黄昏」→ POST /backdrop 且带 {preset:'dusk'}
    const before2 = fakeFetchCalls.length
    const dusk = chips.find((c) => collectText(c).join('') === '黄昏')
    if (!dusk) throw new Error('找不到「黄昏」按钮')
    dusk.props.onClick()
    await new Promise((r) => setTimeout(r, 30))
    const posted2 = fakeFetchCalls
      .slice(before2)
      .filter((c) => String(c.url).includes('/wilbot/api/backdrop') && String((c.init && c.init.method) || '').toUpperCase() === 'POST')
    if (!posted2.length) throw new Error('点预设没有 POST /backdrop')
    const payload2 = JSON.parse(posted2[0].init.body)
    if (payload2.preset !== 'dusk') throw new Error(`POST 的 preset 应为 dusk，实际 ${JSON.stringify(payload2)}`)
  } finally {
    WILBOT_STATE.backdrop = { preset: 'none', opacity: 0.72, custom: null }
  }
})

/* 表情包（用户 2026-11-28 点单）：内置那批随插件包走、只读；自己导入的能删；
   点一张走官方上传通道变成待发附件（不是直接发出去）。 */
await check('表情包（用户 2026-11-28）：内置只读 + 我的可删，点一张进待发附件', async () => {
  const page = await renderPage()
  const body = page.props.children[1]
  const partitionEl = (body.props.children || []).filter(Boolean)[0]
  const uploaded = []
  uploadCalls.length = 0

  await mount(partitionEl.type, partitionEl.props || {}, {
    maxPasses: 60,
    acts: [
      // 1) 等会话就绪（点表情要 activeId）
      (t) => {
        const inputs = findByClass(t, 'wilbot-input')
        if (!inputs.length) return false
        if (inputs[0].props.disabled) return false
      },
      // 2) 打开表情浮层 → 切到「表情包」页
      (t) => {
        const btns = findByClass(t, 'wilbot-tool')
        if (btns.length !== 3) return false
        const tabs = findByClass(t, 'wilbot-emoji-tab')
        if (!tabs.length) btns[2].props.onClick()
        else tabs[1].props.onClick()
      },
      // 3) 两段都渲染出来了，且内置排在前面、没有删除按钮
      (t) => {
        const grid = findByClass(t, 'wilbot-stk-grid')
        if (!grid.length) return false
        const cells = findByClass(t, 'wilbot-stk')
        if (cells.length !== 3) throw new Error(`应有 3 张（内置 2 + 我的 1），实际 ${cells.length}`)
        const dels = findByClass(t, 'wilbot-stk-del')
        if (dels.length !== 1) throw new Error(`只有「我的」那张有删除按钮，实际 ${dels.length}`)
        const imgs = findByTag(grid[0], 'img').map((n) => String(n.props.src || ''))
        if (!imgs.some((s) => s.includes('builtin=fish-01'))) throw new Error('内置图的 src 应走 ?builtin=')
        if (!imgs.some((s) => s.includes('id=stk-abc123'))) throw new Error('我的图的 src 应走 ?id=')
        // 内置的必须是 button（只读、点了就发），我的必须是 div（里面有权删除按钮）
        const tags = cells.map((c) => c.type)
        if (tags[0] !== 'button' || tags[1] !== 'button') throw new Error('内置表情应该是 button')
        if (tags[2] !== 'div') throw new Error('我的表情应该是 div（里面还要放删除按钮）')
      },
      // 4) 点内置那张 → 抓图 → 走 uploadImage 进待发附件
      async (t) => {
        const cells = findByClass(t, 'wilbot-stk')
        if (cells.length !== 3) return false
        cells[0].props.onClick()
      },
      // 5) 等上传真的发生
      (t) => {
        if (!uploadCalls.length) return false
        const c = uploadCalls[0]
        if (c.kind !== 'image') throw new Error(`表情应走 uploadImage，实际走的是 ${c.kind}`)
        if (!c.mediaType || !String(c.mediaType).startsWith('image/')) {
          throw new Error(`表情的 mediaType 不对：${c.mediaType}`)
        }
        uploaded.push(c)
      },
    ],
  })

  // 6) 删除「我的」那张 → DELETE /stickers?id=
  const page2 = await renderPage()
  const body2 = page2.props.children[1]
  const el2 = (body2.props.children || []).filter(Boolean)[0]
  fakeFetchCalls.length = 0
  await mount(el2.type, el2.props || {}, {
    maxPasses: 60,
    acts: [
      (t) => {
        const btns = findByClass(t, 'wilbot-tool')
        if (btns.length !== 3) return false
        const tabs = findByClass(t, 'wilbot-emoji-tab')
        if (!tabs.length) btns[2].props.onClick()
        else tabs[1].props.onClick()
      },
      (t) => {
        const dels = findByClass(t, 'wilbot-stk-del')
        if (!dels.length) return false
        dels[0].props.onClick({ stopPropagation() {} })
      },
      () => {
        const hit = fakeFetchCalls.filter(
          (c) => String(c.url).includes('/wilbot/api/stickers') && String((c.init && c.init.method) || '').toUpperCase() === 'DELETE',
        )
        if (!hit.length) throw new Error('点删除没有发 DELETE /stickers')
        if (!String(hit[0].url).includes('id=stk-abc123')) throw new Error(`删除的 id 不对：${hit[0].url}`)
      },
    ],
  })
})

// —— 第 58 条：没装记忆插件时，面板上要标一句（2026-11-28） ——
await check('没装记忆插件时工作台标一句「没装记忆插件」，装了就不显示（用户 2026-11-28）', async () => {
  const panelEl = await benchElement()

  const host = await mount(panelEl.type, panelEl.props || {}, { maxPasses: 20 })
  await expand(host)
  const flat = collectText(host)
  if (!flat.includes('记忆')) throw new Error(`没装记忆插件时应该出现一行「记忆」，实际文本=${flat}`)
  if (!flat.includes('没装记忆插件')) throw new Error('应该明确写「没装记忆插件」')

  // 反向：装了就不该出现这一行
  const withMem = {
    ...panelEl.props,
    data: { ...(panelEl.props.data || {}), memory: { tools: ['memory_remember'], has: true, note: '' } },
  }
  const host2 = await mount(panelEl.type, withMem, { maxPasses: 20 })
  await expand(host2)
  const flat2 = collectText(host2)
  if (flat2.includes('没装记忆插件')) throw new Error('装了记忆插件时不该显示「没装记忆插件」')
})

// —— 第 60 条：原生侧栏隐藏名单（2026-12-02） ——
// 用户原话：「我的想法是wilbot不是原工作区，是更高级的区域，是另一种东西」，
// 并在 2026-12-02 点单先做「隐藏名单」。实现是在客户端注入一条 CSS，
// 按 `data-row-key="session:<id>"` 把原生侧栏里那几行藏掉，数据层一个字不动。
// 这条断言盯四件事：①CSS 真的注入了且只认 session: 前缀 ②id 一个不落
// ③整份名单为空时不能留一条空规则 ④非法 id 被过滤掉（防拼出奇怪的选择器）。
await check('原生侧栏不显示 wilbot 的话题（用户 2026-12-02 点单的隐藏名单）', async () => {
  const allCss = () => injectedStyles.map((s) => String(s.textContent || '')).join('\n')

  // 1) apply 之后应该已经有那条 style（先按上次名单画，可能是空的）
  const page0 = await renderPage()
  const body0 = page0.props.children[1]
  const el0 = (body0.props.children || []).filter(Boolean)[0]
  const host0 = await mount(el0.type, el0.props || {}, { maxPasses: 40 })
  await expand(host0)

  const hideTag = injectedStyles.filter(
    (s) => String((s.attrs || {})['data-plugin-css'] || '') === 'wilbot.hide-sessions.css',
  )
  if (hideTag.length !== 1) {
    throw new Error(`应该恰好注入一条 wilbot.hide-sessions.css，实际 ${hideTag.length} 条`)
  }
  const hideCss = String(hideTag[0].textContent || '')
  for (const id of ['s1', 's2', 's3']) {
    if (!hideCss.includes(`[data-row-key="session:${id}"]`)) {
      throw new Error(`隐藏名单里少了 ${id}，实际=${hideCss}`)
    }
  }
  // 只认 session: 前缀 —— 分组标题（workspace:）绝不能被误伤
  if (hideCss.includes('data-row-key="workspace:')) {
    throw new Error(`隐藏规则不该碰分组行，实际=${hideCss}`)
  }
  if (!hideCss.includes('display: none !important')) {
    throw new Error('隐藏规则必须带 !important（宿主的行样式优先级不低）')
  }
  // 面板自己的静态 CSS 里不该混进隐藏规则
  if (allCss().includes('data-row-key="session:s1"') && !hideCss.includes('session:s1')) {
    throw new Error('隐藏规则应该只出现在自己那条 style 里，不该混进面板 CSS')
  }
})

await check('延伸端区域（用户 2026-12-02）：名片能列出来、能加、能移除，且明说「目录和工作区都没动」', async () => {
  const page = await renderPage()
  // 切到「延伸端」：重挂页面，稳定后点 tab。
  const main = registrations.find((r) => r.options.name === 'main')
  const injected = typeof main.options.inject === 'function' ? main.options.inject() : {}
  let switched = false
  const tree = await mount(main.component, { ...injected }, {
    maxPasses: 16,
    act: (t) => {
      const tabs = findByClass(t, 'wilbot-tab')
      const reg = tabs.find((x) => collectText(x).join('').includes('延伸端'))
      if (reg && typeof reg.props.onClick === 'function') {
        reg.props.onClick()
        switched = true
      }
    },
  })
  if (!switched) throw new Error('没找到「延伸端」tab')

  const body = tree.props.children[1]
  const kids = (body.props.children || []).filter(Boolean)
  if (kids.length !== 1) throw new Error(`延伸端分区缺失（body 子节点 ${kids.length} 个）`)
  if (String(kids[0].type && kids[0].type.name) !== 'RegionsPartition') {
    throw new Error(`切到「延伸端」后 body 里应该是 RegionsPartition，实际 ${String(kids[0].type && kids[0].type.name)}`)
  }

  // 首屏：列表从 GET /regions 来，必须等它回来。
  let listed = false
  const rendered = await mount(kids[0].type, kids[0].props || {}, {
    maxPasses: 20,
    act: (t) => {
      if (findByClass(t, 'wilbot-reg').length >= 2) listed = true
    },
  })
  if (!listed) throw new Error('没渲染出两条延伸端卡片')
  const host = await expand(rendered)
  const cards = findByClass(host, 'wilbot-reg')
  if (cards.length !== 2) throw new Error(`应有 2 条延伸端，实际 ${cards.length}`)
  const text = collectText(host).join('')
  if (!text.includes('问题修理')) throw new Error('第一条卡片没显示名字')
  // 归组状态必须写清：已注册 vs 未注册，这是这个功能存在的理由
  const badges = findByClass(host, 'wilbot-reg-badge').map((n) => collectText(n).join(''))
  if (!badges.some((b) => b.includes('已归组') && b.includes('3 条会话'))) {
    throw new Error(`已注册那条应显示「已归组 · 3 条会话」，实际 ${JSON.stringify(badges)}`)
  }
  if (!badges.some((b) => b.includes('未注册'))) {
    throw new Error(`未注册那条应显示「未注册成 DSH 工作区」，实际 ${JSON.stringify(badges)}`)
  }
  // 新增：填目录 → 点「加进来」→ 必须真的 POST /regions
  fakeFetchCalls.length = 0
  let added = false
  const tree2 = await mount(kids[0].type, kids[0].props || {}, {
    maxPasses: 30,
    act: (t) => {
      const inputs = findByClass(t, 'wilbot-reg-input')
      if (inputs.length >= 1 && !inputs[0].props.value) {
        if (typeof inputs[0].props.onChange === 'function') {
          inputs[0].props.onChange({ target: { value: 'D:\\work\\新的一段' } })
        }
        return false
      }
      const btn = findByClass(t, 'wilbot-reg-add')[0]
      if (btn && !added && typeof btn.props.onClick === 'function' && !btn.props.disabled) {
        btn.props.onClick()
        added = true
      }
      if (added && findByClass(t, 'wilbot-reg').length >= 3) return
    },
  })
  const postCall = fakeFetchCalls.find(
    (c) => c.url.endsWith('/wilbot/api/regions') && String((c.init && c.init.method) || 'GET').toUpperCase() === 'POST',
  )
  if (!postCall) throw new Error('点「加进来」没有 POST /regions')
  const sent = JSON.parse(String((postCall.init && postCall.init.body) || '{}'))
  if (sent.path !== 'D:\\work\\新的一段') throw new Error(`POST 的 path 不对：${JSON.stringify(sent)}`)
  if (findByClass(await expand(tree2), 'wilbot-reg').length < 3) throw new Error('加完之后列表没刷新出第三条')

  // 移除：必须 DELETE，而且要把「目录和工作区都没动」这句显出来
  fakeFetchCalls.length = 0
  let removed = false
  const tree3 = await mount(kids[0].type, kids[0].props || {}, {
    maxPasses: 30,
    act: (t) => {
      const btns = findByClass(t, 'wilbot-reg-btn').filter((b) => collectText(b).join('').includes('移除'))
      if (btns[0] && !removed && typeof btns[0].props.onClick === 'function') {
        btns[0].props.onClick()
        removed = true
      }
      if (removed && collectText(t).join('').includes('目录和 DSH 工作区都没动')) return
    },
  })
  const delCall = fakeFetchCalls.find(
    (c) => c.url.includes('/wilbot/api/regions?id=') && String((c.init && c.init.method) || 'GET').toUpperCase() === 'DELETE',
  )
  if (!delCall) throw new Error('点「移除」没有 DELETE /regions?id=')
  const after = await expand(tree3)
  if (!collectText(after).join('').includes('目录和 DSH 工作区都没动')) {
    throw new Error('移除后应显示「目录和 DSH 工作区都没动」—— 否则用户会以为目录被删了')
  }
})

// —— 第 63 条：记忆整理按钮（2026-12-03） ——
// 用户原话：「让 wilbot 的话题也能被整理成记忆」。根因是 meow-memory 的自动
// dream 有一道 24 小时硬门，wilbot 41 个话题里 34 个早就过了门 —— 永远不会被
// 自动整理。手动 /dream 这条路不检查那道门，所以面板上要有这个按钮。
// 这条断言盯五件事：①装了记忆插件时才出现「记忆整理」这一行
// ②canDream=true 时按钮可点 ③点了必须 POST /memory/dream
// ④服务端回的文案要显示出来 ⑤canDream=false 时按钮置灰 + 显示 why。
await check('记忆整理（用户 2026-12-03）：面板上有「整理这个会话的记忆」，点了真的触发 /dream', async () => {
  const panelEl = await benchElement()
  const baseData = panelEl.props.data || {}

  // 1) canDream=true：按钮出现、可点、点了发请求
  const dataOn = { ...baseData, memory: { has: true, canDream: true, why: '', tools: ['memory_remember'] } }
  fakeFetchCalls.length = 0
  let clicked = false
  const hostOn = await mount(panelEl.type, { ...panelEl.props, data: dataOn }, {
    maxPasses: 30,
    act: (t) => {
      const flat = collectText(t).join('')
      if (!flat.includes('记忆整理')) return false
      const btn = findByClass(t, 'wilbot-dream-btn')[0]
      if (btn && !clicked && typeof btn.props.onClick === 'function' && !btn.props.disabled) {
        btn.props.onClick()
        clicked = true
      }
      if (clicked && collectText(t).join('').includes('dream 已触发')) return
    },
  })
  await expand(hostOn)
  const flatOn = collectText(hostOn).join('')
  if (!flatOn.includes('记忆整理')) throw new Error(`装了记忆插件时应该有「记忆整理」这一行，实际=${flatOn}`)
  if (!flatOn.includes('整理这个会话的记忆')) throw new Error('按钮文案不对')
  const dreamCall = fakeFetchCalls.find(
    (c) => String(c.url).includes('/wilbot/api/memory/dream') && String((c.init && c.init.method) || 'GET').toUpperCase() === 'POST',
  )
  if (!dreamCall) throw new Error('点「整理这个会话的记忆」没有 POST /memory/dream')
  if (!flatOn.includes('dream 已触发')) throw new Error(`服务端返回的文案应该显示出来，实际=${flatOn}`)

  // 2) canDream=false：按钮必须在但置灰，并且把原因写出来
  //    （点了也起不来的按钮不该假装能点 —— 这是 12-03 定的）
  const dataOff = { ...baseData, memory: { has: true, canDream: false, why: '常驻会话还没醒，先在聊天里说一句话', tools: [] } }
  const hostOff = await mount(panelEl.type, { ...panelEl.props, data: dataOff }, { maxPasses: 20 })
  await expand(hostOff)
  const btnOff = findByClass(hostOff, 'wilbot-dream-btn')[0]
  if (!btnOff) throw new Error('canDream=false 时按钮应该还在（只是置灰）')
  if (!btnOff.props.disabled) throw new Error('canDream=false 时按钮必须是 disabled，否则点了不会有事发生')
  const whyOff = findByClass(hostOff, 'wilbot-mem-why')[0]
  if (!whyOff) throw new Error('canDream=false 时应该把原因写出来')
  if (!collectText(whyOff).join('').includes('还没醒')) {
    throw new Error(`原因文案不对：${collectText(whyOff).join('')}`)
  }

  // 3) 没装记忆插件时，这一行整个不该出现
  const hostNone = await mount(panelEl.type, { ...panelEl.props, data: { ...baseData, memory: { has: false, tools: [], note: '' } } }, { maxPasses: 20 })
  await expand(hostNone)
  const flatNone = collectText(hostNone).join('')
  if (flatNone.includes('记忆整理')) throw new Error('没装记忆插件时不该出现「记忆整理」这一行')
  if (findByClass(hostNone, 'wilbot-dream-btn').length) throw new Error('没装记忆插件时不该有整理按钮')
})

await check('自动整理（用户 2026-12-04）：面板上一行字说清「上次什么时候扫过、干了什么」', async () => {
  const panelEl = await benchElement()
  const baseData = panelEl.props.data || {}

  // 1) 正常一轮：应显示「N 小时/分钟前扫过，整理 M 个」
  const dataOk = {
    ...baseData,
    dreamSweep: {
      running: false,
      maxPerRound: 2,
      lastRound: { at: Date.now() - 300000, reason: 'timer', scanned: 3, swept: 1, skipped: 2, failed: 0, ms: 1200 },
      logFile: 'X\\dream-sweep.log',
    },
  }
  const hostOk = await mount(panelEl.type, { ...panelEl.props, data: dataOk }, { maxPasses: 20 })
  await expand(hostOk)
  const flatOk = collectText(hostOk).join('')
  if (!flatOk.includes('自动整理')) throw new Error(`应该有「自动整理」这一行，实际=${flatOk}`)
  if (!flatOk.includes('扫过')) throw new Error(`应该写出「什么时候扫过」，实际=${flatOk}`)
  if (!flatOk.includes('整理 1 个')) throw new Error(`应该写出「整理 1 个」，实际=${flatOk}`)

  // 2) 还没跑过：不能显示成「刚刚扫过」，要说清「还没跑过」
  const dataNone = { ...baseData, dreamSweep: { running: false, maxPerRound: 2, lastRound: null, logFile: '' } }
  const hostNone = await mount(panelEl.type, { ...panelEl.props, data: dataNone }, { maxPasses: 20 })
  await expand(hostNone)
  const flatNone = collectText(hostNone).join('')
  if (!flatNone.includes('还没跑过')) throw new Error(`没跑过时应该说「还没跑过」，实际=${flatNone}`)
  if (flatNone.includes('刚刚扫过')) throw new Error('没跑过时不能显示成「刚刚扫过」')

  // 3) 这一轮有失败：要变红（用 style.color 判，别只判文字）
  const dataBad = {
    ...baseData,
    dreamSweep: {
      running: false,
      maxPerRound: 2,
      lastRound: { at: Date.now() - 60000, reason: 'timer', scanned: 2, swept: 0, skipped: 1, failed: 1, ms: 300 },
      logFile: '',
    },
  }
  const hostBad = await mount(panelEl.type, { ...panelEl.props, data: dataBad }, { maxPasses: 20 })
  await expand(hostBad)
  const flatBad = collectText(hostBad).join('')
  if (!flatBad.includes('失败 1 个')) throw new Error(`有失败时应写出来，实际=${flatBad}`)
  const dts = findByTag(hostBad, 'dt').filter((n) => collectText([n]).join('').includes('自动整理'))
  const dd = dts.length ? dts[0].__nextSibling : null
  // 找不到兄弟节点就退一步：全树里找带 warn 色的 dd
  const warnDd = findByTag(hostBad, 'dd').find(
    (n) => n.props && n.props.style && String(n.props.style.color || '').includes('warn'),
  )
  if (!warnDd) throw new Error('这一轮有失败时，「自动整理」那一行应该标红（warn 色）')

  // 4) 没有这个字段时：整行不出现（老 Host 兼容）
  const hostOld = await mount(panelEl.type, { ...panelEl.props, data: { ...baseData, dreamSweep: null } }, { maxPasses: 20 })
  await expand(hostOld)
  if (collectText(hostOld).join('').includes('自动整理')) {
    throw new Error('Host 不返回 dreamSweep 时不该显示这一行')
  }
})

await check('记忆时间线（用户 2026-12-04 计划第 5 步）：面板说出「记下几次改口」，没有就不显示', async () => {
  const panelEl = await benchElement()
  const baseData = panelEl.props.data || {}

  // 1) 有改口：显示件数 + 一条样本（旧 → 新）
  const dataHit = {
    ...baseData,
    memoryTime: {
      ok: true,
      rows: 1171,
      links: 10,
      realChains: 7,
      recentChanged: 7,
      sample: { slot: 'wilbot·quotes', before: '12-02「wilbot是…」', after: '12-02「不是原工作区…」' },
    },
  }
  const hostHit = await mount(panelEl.type, { ...panelEl.props, data: dataHit }, { maxPasses: 20 })
  await expand(hostHit)
  const flatHit = collectText(hostHit).join('')
  if (!flatHit.includes('改过口的事')) throw new Error(`应该有「改过口的事」，实际=${flatHit}`)
  if (!flatHit.includes('近 45 天改过口 7 件')) throw new Error(`应写出件数，实际=${flatHit}`)
  if (!flatHit.includes('wilbot·quotes')) throw new Error(`应写出槽位名，实际=${flatHit}`)
  if (!flatHit.includes('→')) throw new Error(`样本应写成「旧 → 新」，实际=${flatHit}`)

  // 2) 一条都没有：整行不出现（没有就别占地方）
  const hostNone = await mount(
    panelEl.type,
    { ...panelEl.props, data: { ...baseData, memoryTime: { ok: true, rows: 1171, links: 0, realChains: 0, recentChanged: 0, sample: null } } },
    { maxPasses: 20 },
  )
  await expand(hostNone)
  if (collectText(hostNone).join('').includes('改过口的事')) {
    throw new Error('没有改口关系时不该显示这一行')
  }

  // 3) 读库失败（ok:false）：也不能显示，且不能崩
  const hostFail = await mount(
    panelEl.type,
    { ...panelEl.props, data: { ...baseData, memoryTime: { ok: false, why: '这个环境没有 node:sqlite' } } },
    { maxPasses: 20 },
  )
  await expand(hostFail)
  if (collectText(hostFail).join('').includes('改过口的事')) {
    throw new Error('读库失败时不该显示这一行')
  }

  // 4) 老 Host 不返回这个字段：整行不出现
  const hostOld = await mount(
    panelEl.type,
    { ...panelEl.props, data: { ...baseData, memoryTime: null } },
    { maxPasses: 20 },
  )
  await expand(hostOld)
  if (collectText(hostOld).join('').includes('改过口的事')) {
    throw new Error('Host 不返回 memoryTime 时不该显示这一行')
  }
})

for (const n of notes) console.log(n)
if (failures.length > 0) {
  console.log('\n失败项：')
  for (const f of failures) console.log(f)
  console.log(`\n结果：${notes.length} 通过 / ${failures.length} 失败`)
  process.exit(1)
}
console.log(`\n结果：全部 ${notes.length} 项通过`)
