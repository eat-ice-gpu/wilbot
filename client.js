/**
 * wilbot —— Client 半边（网页进程这一侧）。
 *
 * 这一份文件负责两件事，正好对应用户说的「两个功能分区」：
 *   ① 注册左侧栏一级入口（`sidebar.panellist` 的图标）+ 整页（`main` 的 keyed 面板）；
 *   ② 页面本体：聊天分区、对外分区。
 *
 * 两个 slot 的 id / key 必须完全一致——侧栏按钮点下去就是拿这个 id 去
 * `main` 里找面板，找不到会抛错且不改变当前选中页。
 *
 * 几条官方硬规矩（踩了就白屏，别改）：
 *   · 不许 require `@deepseek-ai/dsh-client-ui-primitives` 或任何 Harness 客户端包，
 *     所以图标、开关、卡片、下拉全部自己画；
 *   · 不许 iframe / 独立 HTML / 替换 app root；
 *   · 所有副作用（样式、定时器、监听）都要在 `apply` 里 `ctx.effect` 登记，卸载时回收；
 *   · 视觉只用主题 token（`--dsw-alias-*`），这样跟着深浅色走。
 *
 * 会话模型（2026-11-08 改）：
 *   不是「一屏会话列表」，而是**一个常驻的 wilbot 会话**（一间屋子）+
 *   右上角「新话题」按钮。每个话题 = 一个独立 DSH 会话 = 独立上下文，
 *   但都落在同一个工作台目录，记忆库天然共享。
 *   常驻会话的 id 落在 Host 侧 `plugins-data/wilbot/state.json`，刷新不丢。
 */

// 变量名必须带插件前缀：DSH 会把所有插件的 client.js 拼进同一个脚本作用域，
// 与 dsh-bili-watch/client.js 里的 `const MODULE_LOADER` 重名会直接 SyntaxError，
// 导致整个 bundle 的插件（含本插件）全部 activate 失败。
const WILBOT_MODULE_LOADER =
  typeof window !== 'undefined' &&
  window.__ModuleLoader__ &&
  typeof window.__ModuleLoader__.load === 'function'
    ? window.__ModuleLoader__
    : (() => {
        throw new Error(
          '[wilbot] 需要 DSH ≥ 0.2.0-rc.2：当前宿主没有 window.__ModuleLoader__，插件面板无法注册。请升级 DSH 后重试。',
        )
      })()

WILBOT_MODULE_LOADER.load({
  id: 'wilbot',
  factory: (require) => {
    const React = require('react')
    const h = React.createElement
    const { useEffect, useMemo, useRef, useState, useCallback } = React

    // 面板接口前缀，与 Host 半边 cordis.patch.yml 里的 apiPrefix 保持一致。
    const API = '/wilbot/api'
    // 侧栏图标 id 与 main 面板 key：两者必须相同。
    const PANEL_ID = 'wilbot'
    const CSS_TAG = 'wilbot.panel.css'
    // 原生侧栏隐藏名单的样式标签（用户 2026-12-02 点单）。单独一份、内容动态生成，
    // 因为要按 session id 逐条拼选择器；面板样式那份是静态的，不该混在一起。
    const HIDE_CSS_TAG = 'wilbot.hide-sessions.css'

    /* ==================================================================== */
    /* 样式                                                                  */
    /* ==================================================================== */

    const CSS = `
/* ======================================================================
   自己的样式变量（2026-11-13）
   app.asar 里 128 个 --dsw-alias-* token 中没有 shadow / radius / motion
   这一类（只有 --dsw-alias-illustration-shadow，是插画专用的）。所以要
   做阴影、圆角、动效时长只能硬编码。硬编码本身没问题，散落在各处才是问题：
   切到浅色主题时黑色的阴影会糊成一块脏印子，到时候要满文件找。
   集中在这里，换主题只改这一处。
   ====================================================================== */
.wilbot-page {
  --wilbot-shadow-pop: 0 8px 24px rgb(0 0 0 / 0.18);
  --wilbot-shadow-pop-strong: 0 8px 28px rgba(0, 0, 0, 0.22);
  --wilbot-ease: cubic-bezier(0.22, 0.61, 0.36, 1);
  --wilbot-dur-fast: 120ms;
  --wilbot-dur-mid: 180ms;
  display: flex;
  flex-direction: column;
  height: 100%;
  min-height: 0;
  overflow: hidden;
  /* 背景图/遮罩现在是页面级的两个伪元素，必须有个定位祖先（2026-11-25 改）。 */
  position: relative;
  color: var(--dsw-alias-label-primary);
  background: var(--dsw-alias-bg-base);
  font-size: var(--dsh-content-font-size, 14px);
  line-height: 1.6;
}

/* ---------- 顶栏 ---------- */
.wilbot-head {
  display: flex;
  align-items: center;
  gap: 12px;
  flex: 0 0 auto;
  height: 46px;
  padding: 0 12px 0 16px;
  border-bottom: 1px solid var(--dsw-alias-border-l1);
  background: var(--dsw-alias-bg-base);
}
.wilbot-brand {
  display: flex;
  align-items: center;
  gap: 8px;
  font-weight: 600;
  font-size: var(--dsh-content-font-size-secondary, 13px);
  letter-spacing: 0.02em;
  color: var(--dsw-alias-label-primary);
}
.wilbot-brand-mark {
  display: inline-flex;
  align-items: center;
  color: var(--dsw-alias-brand-primary);
}
.wilbot-tabs {
  display: flex;
  align-items: center;
  gap: 2px;
  margin-left: 6px;
}
.wilbot-tab {
  appearance: none;
  border: 0;
  background: transparent;
  color: var(--dsw-alias-label-tertiary);
  font: inherit;
  font-size: var(--dsh-content-font-size-secondary, 13px);
  padding: 4px 10px;
  border-radius: 6px;
  cursor: pointer;
}
.wilbot-tab:hover { background: var(--dsw-alias-interactive-bg-hover); color: var(--dsw-alias-label-secondary); }
.wilbot-tab[aria-selected='true'] {
  background: var(--dsw-alias-interactive-bg-active);
  color: var(--dsw-alias-label-primary);
  font-weight: 500;
}
.wilbot-head-right { display: flex; align-items: center; gap: 8px; margin-left: auto; }

.wilbot-btn {
  appearance: none;
  display: inline-flex;
  align-items: center;
  gap: 5px;
  height: 26px;
  padding: 0 10px;
  border: 1px solid var(--dsw-alias-border-l2);
  border-radius: 6px;
  background: transparent;
  color: var(--dsw-alias-label-secondary);
  font: inherit;
  font-size: var(--dsh-content-font-size-secondary, 13px);
  cursor: pointer;
  white-space: nowrap;
}
.wilbot-btn:hover { background: var(--dsw-alias-interactive-bg-hover); color: var(--dsw-alias-label-primary); }
.wilbot-btn[data-primary='true'] {
  border-color: transparent;
  background: var(--dsw-alias-brand-primary);
  color: var(--dsw-alias-label-primary-inverted);
}
.wilbot-btn[data-primary='true']:hover { opacity: 0.88; }
.wilbot-btn:disabled { opacity: 0.45; cursor: default; }
.wilbot-iconbtn {
  appearance: none;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 26px;
  height: 26px;
  border: 0;
  border-radius: 6px;
  background: transparent;
  color: var(--dsw-alias-label-tertiary);
  cursor: pointer;
}
.wilbot-iconbtn:hover { background: var(--dsw-alias-interactive-bg-hover); color: var(--dsw-alias-label-primary); }
.wilbot-iconbtn[aria-pressed='true'] { background: var(--dsw-alias-interactive-bg-active); color: var(--dsw-alias-label-primary); }
/* 面板里的文字链接按钮：话题不注册工作区，这是跳去原生界面的兜底出口。 */
.wilbot-mini-link {
  appearance: none;
  margin-top: 6px;
  padding: 2px 0;
  border: 0;
  background: transparent;
  color: var(--dsw-alias-label-tertiary);
  font-size: 11px;
  text-align: left;
  cursor: pointer;
}
.wilbot-mini-link:hover { color: var(--dsw-alias-state-business-primary); text-decoration: underline; }

/* 记忆整理（用户 2026-12-03）：一个和 .wilbot-mini-link 同款的小文字按钮，
   但**不复用它的 class** —— .wilbot-mini-link 是「打开原生界面」那唯一入口的标记，
   冒烟靠它计数，混用会让断言数错（头像行那次已经吃过一次亏）。 */
.wilbot-mem-dd {
  display: flex;
  flex-direction: column;
  align-items: flex-start;
  gap: 3px;
}
.wilbot-mem-btn {
  appearance: none;
  padding: 2px 0;
  border: 0;
  background: transparent;
  color: var(--dsw-alias-label-tertiary);
  font-size: 11px;
  text-align: left;
  cursor: pointer;
}
.wilbot-mem-btn:hover:not(:disabled) {
  color: var(--dsw-alias-state-business-primary);
  text-decoration: underline;
}
.wilbot-mem-btn:disabled { opacity: 0.5; cursor: default; }
.wilbot-mem-why {
  font-size: 10.5px;
  line-height: 1.5;
  color: var(--dsw-alias-label-tertiary);
}
.wilbot-mem-msg {
  font-size: 10.5px;
  line-height: 1.5;
  color: var(--dsw-alias-state-business-primary);
  word-break: break-all;
}

/* 备份块底部那两行还原痕迹。极小、灰、只放最近两条，不抢「状态」的位置。 */
.wilbot-backup-logs {
  margin-top: 6px;
  font-size: 10.5px;
  line-height: 1.6;
  color: var(--dsw-alias-label-tertiary);
  word-break: break-all;
}
.wilbot-kv dd[data-ok='false'] { color: var(--dsw-alias-state-warn-primary); }

/* ---------- 背景设置（工作台面板里的「背景」块） ---------- */
/* 和头像行同构（预览/说明在左、按钮在右），但**故意不复用 .wilbot-avatar-row**：
   那个 class 是「头像两行」的标记，冒烟按它数行数，混用会让断言数成 3 行。
   2026-11-25 实际踩过一次（结果 52 通过 / 1 失败）。 */
.wilbot-backdrop-row {
  display: flex;
  align-items: flex-start;
  gap: 9px;
  padding: 2px 0;
  flex-wrap: wrap;
}
.wilbot-backdrop-row .wilbot-avatar-meta { flex: 1 1 100%; }
.wilbot-backdrop-row .wilbot-avatar-acts { flex-direction: row; gap: 8px; margin-left: auto; }

/* ---------- 头像设置（工作台面板里的「头像」块） ---------- */
/* 一行 = 预览 + 名字/状态 + 右侧按钮组。高度跟 34px 头像对齐。 */
.wilbot-avatar-row {
  display: flex;
  align-items: center;
  gap: 9px;
  padding: 5px 0;
}
.wilbot-avatar-row + .wilbot-avatar-row {
  border-top: 1px solid color-mix(in srgb, var(--dsw-alias-border-l2) 50%, transparent);
}
.wilbot-avatar-meta { flex: 1 1 auto; min-width: 0; }
.wilbot-avatar-name {
  font-size: 12px;
  line-height: 1.4;
  color: var(--dsw-alias-label-primary);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.wilbot-avatar-sub {
  font-size: 10.5px;
  line-height: 1.4;
  color: var(--dsw-alias-label-tertiary);
}
.wilbot-avatar-err {
  font-size: 10.5px;
  line-height: 1.4;
  color: var(--dsw-alias-state-warn-primary);
  word-break: break-all;
}
.wilbot-avatar-acts { display: flex; flex-direction: column; align-items: flex-end; gap: 2px; flex: none; }
/* 头像行自己的按钮：小号文字按钮，和 .wilbot-mini-link 视觉一致但**不复用它的 class** ——
   .wilbot-mini-link 是「打开原生界面」那个入口的标记，冒烟靠它计数，混用会让断言数错。 */
.wilbot-avatar-btn {
  appearance: none;
  border: none;
  background: none;
  padding: 0;
  font: inherit;
  font-size: 11px;
  line-height: 1.5;
  color: var(--dsw-alias-label-tertiary);
  text-align: right;
  cursor: pointer;
}
.wilbot-avatar-btn:hover { color: var(--dsw-alias-state-business-primary); text-decoration: underline; }
.wilbot-avatar-btn:disabled { opacity: 0.5; cursor: default; text-decoration: none; }

/* ---------- 人格编辑器（工作台面板里的「人格」块） ---------- */
/* 收起时只有一行：状态文字 + 右侧「调整」按钮。展开才露出开关和正文框。 */
.wilbot-persona { display: flex; flex-direction: column; gap: 6px; }
.wilbot-persona-bar { display: flex; align-items: center; gap: 8px; }
.wilbot-persona-state {
  font-size: 11.5px;
  line-height: 1.5;
  color: var(--dsw-alias-label-secondary);
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.wilbot-persona-grow { flex: 1 1 auto; }
.wilbot-persona-body { display: flex; flex-direction: column; gap: 6px; }
.wilbot-persona-row {
  display: flex;
  align-items: flex-start;
  gap: 6px;
  font-size: 11px;
  line-height: 1.6;
  color: var(--dsw-alias-label-tertiary);
  cursor: pointer;
}
.wilbot-persona-row input[type='checkbox'] { margin: 2px 0 0; flex: none; }
/* 正文框：等宽不合适（大段中文），但行高要够、要能上下拉伸。
   resize:vertical —— 侧栏只有 220px 宽，横着拉会挤坏整个面板。 */
.wilbot-persona-text {
  box-sizing: border-box;
  width: 100%;
  min-height: 96px;
  max-height: 320px;
  padding: 6px 7px;
  border: 1px solid var(--dsw-alias-border-l2);
  border-radius: 8px;
  background: var(--dsw-alias-bg-layer-2);
  color: var(--dsw-alias-label-primary);
  font-family: inherit;
  font-size: 11.5px;
  line-height: 1.65;
  resize: vertical;
}
.wilbot-persona-text:focus {
  outline: none;
  border-color: var(--dsw-alias-state-business-primary);
}
.wilbot-persona-text:disabled { opacity: 0.6; }
.wilbot-persona-count {
  font-size: 10.5px;
  line-height: 1.4;
  color: var(--dsw-alias-label-tertiary);
  text-align: right;
}
.wilbot-persona-notice {
  font-size: 10.5px;
  line-height: 1.5;
  color: var(--dsw-alias-state-success-primary);
}
.wilbot-persona-hint {
  font-size: 10.5px;
  line-height: 1.5;
  color: var(--dsw-alias-label-tertiary);
}

/* 拖拽投放区（用户 2026-11-15 点单：「拖拽图片到工作台头像上加载」）。
   只有圆形头像本身是投放区，不是整行 —— 整行都高亮的话，鼠标划过文字也会亮，
   看起来像整行都能放，实际松手却没反应。 */
.wilbot-avatar-drop {
  flex: none;
  display: flex;
  padding: 3px;
  margin: -3px;
  border-radius: 50%;
  /* 平时透明：不加这一层，高亮时会出现「先变大再小」的跳动 */
  box-shadow: 0 0 0 0 transparent;
  transition: box-shadow var(--wilbot-dur-fast) var(--wilbot-ease),
    background var(--wilbot-dur-fast) var(--wilbot-ease);
}
.wilbot-avatar-row[data-drag='true'] .wilbot-avatar-drop {
  background: color-mix(in srgb, var(--dsw-alias-state-business-primary) 12%, transparent);
  box-shadow: 0 0 0 2px color-mix(in srgb, var(--dsw-alias-state-business-primary) 55%, transparent);
}
/* 可点放大：只给手型光标和一点点缩放反馈，不加边框（34px 的圆加边框会显脏） */
.wilbot-avatar[data-zoomable='true'] {
  cursor: zoom-in;
  transition: transform var(--wilbot-dur-fast) var(--wilbot-ease);
}
.wilbot-avatar[data-zoomable='true']:hover { transform: scale(1.06); }
.wilbot-avatar[data-zoomable='true']:focus-visible {
  outline: 2px solid var(--dsw-alias-state-business-primary);
  outline-offset: 2px;
}

/* 放大层：压暗背景 + 居中大图。点任意处关闭，所以整层都挂 onClick。 */
.wilbot-zoom {
  position: fixed;
  inset: 0;
  z-index: 80;
  display: flex;
  align-items: center;
  justify-content: center;
  background: rgb(0 0 0 / 0.62);
  animation: wilbot-zoom-in var(--wilbot-dur-fast) var(--wilbot-ease);
}
.wilbot-zoom-inner {
  position: relative;
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: 10px;
  max-width: 80vw;
  max-height: 82vh;
}
/* 最大不超过屏幕 70%：头像原图可能很大，铺满整屏会糊成一团 */
.wilbot-zoom-img {
  display: block;
  max-width: min(70vw, 520px);
  max-height: 70vh;
  width: auto;
  height: auto;
  border-radius: 14px;
  background: var(--dsw-alias-bg-layer-2);
  box-shadow: var(--wilbot-shadow-pop-strong);
}
.wilbot-zoom-empty {
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: 10px;
  padding: 18px 22px;
  border-radius: 14px;
  background: var(--dsw-alias-bg-layer-2);
  box-shadow: var(--wilbot-shadow-pop-strong);
}
.wilbot-zoom-tip {
  font-size: 12px;
  color: var(--dsw-alias-label-tertiary);
  white-space: nowrap;
}
.wilbot-zoom-name {
  font-size: 12px;
  color: rgb(255 255 255 / 0.82);
  text-shadow: 0 1px 2px rgb(0 0 0 / 0.6);
}
.wilbot-zoom-close {
  position: absolute;
  top: -34px;
  right: -6px;
  appearance: none;
  border: none;
  background: transparent;
  color: rgb(255 255 255 / 0.8);
  font-size: 22px;
  line-height: 1;
  padding: 2px 6px;
  cursor: pointer;
}
.wilbot-zoom-close:hover { color: #fff; }
@keyframes wilbot-zoom-in { from { opacity: 0; } to { opacity: 1; } }

/* ---------- 主体 ---------- */
.wilbot-body { flex: 1 1 auto; min-height: 0; display: flex; }

/* ---------- 聊天 ---------- */
/* 结构：.wilbot-chat(column) > 顶条 cap + .wilbot-stage(row) > [.wilbot-main(column), .wilbot-bench]
   2026-11-07 教训：最初把工作台直接挂在 .wilbot-chat 下、而 .wilbot-chat 是 column，
   结果工作台被排到输入框下方、又被 .wilbot-page 的 overflow:hidden 整块裁掉，
   用户看到的是「点不了 / 不在右边 / 不能折叠 / 不能上下滑动」四个症状，
   其实是同一个根因。左右分栏必须有一层 row 容器（.wilbot-stage）。 */
.wilbot-chat {
  flex: 1 1 auto;
  min-width: 0;
  min-height: 0;
  display: flex;
  flex-direction: column;
}
.wilbot-stage {
  flex: 1 1 auto;
  min-width: 0;
  min-height: 0;
  display: flex;
  flex-direction: row;
}
.wilbot-main {
  flex: 1 1 auto;
  min-width: 0;
  min-height: 0;
  display: flex;
  flex-direction: column;
}
.wilbot-conv { flex: 1 1 auto; min-height: 0; display: flex; flex-direction: column; position: relative; }

/* ---------- 整页背景（用户 2026-11-25 点单，两轮改过） ----------
   第一轮只铺 .wilbot-conv，结果顶栏、顶栏下面那条「当前话题」条、底部输入区
   都还是纯色，看起来像三块补丁。用户 m17062「背景范围我希望设置大一点，
   第一张图范围都可以覆盖」→ 改成铺整个 .wilbot-page。

   实现还是三层叠放：
      .wilbot-page[data-backdrop]::before  → 图（或纯 CSS 预设）
      .wilbot-page[data-backdrop]::after   → 遮罩（保证字能看清）
      直接子元素（顶栏/聊天区/工作台）提升 z-index 1 浮在两层之上

   遮罩颜色必须用 --dsw-alias-bg-base，不能写死 #fff/#000：
   写死之后换浅色主题，深色遮罩会把整个页面糊成一块脏印子。
   遮罩浓度由 --wilbot-backdrop-mask 传进来（滑块给 0~1 的浮点数）。 */
.wilbot-page[data-backdrop]::before,
.wilbot-page[data-backdrop]::after {
  content: '';
  position: absolute;
  inset: 0;
  pointer-events: none;
}
.wilbot-page[data-backdrop]::before {
  z-index: 0;
  background-position: center;
  background-size: cover;
  background-repeat: no-repeat;
}
.wilbot-page[data-backdrop]::after {
  z-index: 0;
  background: var(--dsw-alias-bg-base);
  opacity: var(--wilbot-backdrop-mask, 0.72);
}
/* 自定义图 */
.wilbot-page[data-backdrop='image']::before {
  background-image: var(--wilbot-backdrop-url);
}

/* 四个内置预设：纯 CSS 画的，不增加包体、不联网、不依赖任何图床。 */
.wilbot-page[data-backdrop='preset'][data-preset='aurora']::before {
  background:
    radial-gradient(120% 80% at 20% 0%, #7dd3fc 0%, transparent 60%),
    radial-gradient(110% 90% at 85% 15%, #a78bfa 0%, transparent 62%),
    radial-gradient(120% 100% at 50% 100%, #34d399 0%, transparent 60%),
    linear-gradient(160deg, #0f172a, #1e293b);
}
.wilbot-page[data-backdrop='preset'][data-preset='dusk']::before {
  background:
    radial-gradient(100% 70% at 15% 10%, #fb923c 0%, transparent 58%),
    radial-gradient(120% 90% at 85% 20%, #f472b6 0%, transparent 60%),
    linear-gradient(180deg, #fde68a 0%, #fca5a5 45%, #7c3aed 100%);
}
.wilbot-page[data-backdrop='preset'][data-preset='grain']::before {
  background-color: #202124;
  background-image:
    repeating-linear-gradient(45deg, rgb(255 255 255 / 0.035) 0 1px, transparent 1px 3px),
    repeating-linear-gradient(-45deg, rgb(0 0 0 / 0.05) 0 1px, transparent 1px 4px),
    radial-gradient(120% 100% at 30% 0%, rgb(148 163 184 / 0.28) 0%, transparent 65%);
}

/* 背景之上的一切内容都要浮起来，否则会被两层伪元素盖住、点都点不到。 */
.wilbot-page[data-backdrop] > * { position: relative; z-index: 1; }

/* 顶栏 / 输入区原来是纯色底，铺了背景之后要撤掉，否则会切出两道硬边。 */
.wilbot-page[data-backdrop] .wilbot-head,
.wilbot-page[data-backdrop] .wilbot-composer,
.wilbot-page[data-backdrop] .wilbot-bench { background: transparent; }

/* 壁纸下气泡要更实一点：助手气泡平时是 72% 透明混合底，花纹会从长回复里透出来。
   提到 88% 之后既有层次又不糊字（见 .wilbot-msg[data-role='assistant'] 那段注释）。 */
.wilbot-page[data-backdrop] .wilbot-msg[data-role='assistant'] .wilbot-bubble {
  background: color-mix(in srgb, var(--dsw-alias-bg-layer-1) 88%, transparent);
}
/* 输入框本体保持不透明：压在壁纸上的一条半透明输入区读不清内容。
   （注意只让 .wilbot-composer-inner 保持底色，外层 .wilbot-composer 已经透明了） */
.wilbot-page[data-backdrop] .wilbot-composer-inner { background: var(--dsw-alias-bg-layer-1); }

/* 窄屏（<=760px）也照常显示背景。
   这里原来是一段 display:none，理由写的是「手机掉帧 + 小屏没氛围」——
   2026-11-30 用户拿手机截图报「特定情况下背景无法生效」，问清楚后他明确要
   「我要都能显示的，性能方面其实你不需要太担心，你尽力做就行」，所以：
     · 背景不再关，只做「别让花纹把字糊掉」的适配
     · 气泡回到不透明底（长回复压在花纹上要读得清）
     · 工作台在窄屏是浮层抽屉，它自己保留底色，否则抽屉内容全浮在花纹上
     · 顶栏 / 输入区仍然透明，否则整页背景被切出两道硬边
   性能这块真正的开销是那张自定义大图，已经在传图前压过一版
   （见 shrinkBackdropImage：长边超过 2000px 就先缩再传）；纯 CSS 预设是渐变，几乎零成本。 */
@media (max-width: 760px) {
  .wilbot-page[data-backdrop] .wilbot-msg[data-role='assistant'] .wilbot-bubble {
    background: var(--dsw-alias-bg-layer-1);
  }
  .wilbot-page[data-backdrop] .wilbot-bench { background: var(--dsw-alias-bg-layer-1); }
}

/* ---------- 背景设置（工作台“外观”小节） ---------- */
.wilbot-bd-row { display: flex; gap: 6px; flex-wrap: wrap; }
.wilbot-bd-chip {
  appearance: none;
  border: 1px solid var(--dsw-alias-border-l2);
  background: var(--dsw-alias-bg-layer-2);
  color: var(--dsw-alias-label-secondary);
  font: inherit;
  font-size: 11.5px;
  padding: 4px 9px;
  border-radius: 7px;
  cursor: pointer;
}
.wilbot-bd-chip:hover { background: var(--dsw-alias-interactive-bg-hover); }
.wilbot-bd-chip[aria-pressed='true'] {
  border-color: var(--dsw-alias-brand-primary);
  color: var(--dsw-alias-label-primary);
  background: color-mix(in srgb, var(--dsw-alias-brand-primary) 14%, transparent);
}
/* 预设的小色卡：让人不用点开就知道长什么样。 */
.wilbot-bd-swatch {
  display: inline-block;
  width: 14px;
  height: 14px;
  border-radius: 4px;
  margin-right: 5px;
  vertical-align: -2px;
  border: 1px solid var(--dsw-alias-border-l1);
}
.wilbot-bd-swatch[data-preset='aurora'] { background: linear-gradient(160deg, #7dd3fc, #a78bfa 55%, #34d399); }
.wilbot-bd-swatch[data-preset='dusk'] { background: linear-gradient(180deg, #fde68a, #fb923c 45%, #7c3aed); }
.wilbot-bd-swatch[data-preset='grain'] { background: repeating-linear-gradient(45deg, #3f3f46 0 3px, #27272a 3px 6px); }
.wilbot-bd-note { font-size: 10.5px; color: var(--dsw-alias-label-tertiary); margin-top: 2px; }
/* 遮罩浓度滑块（2026-11-25 第二轮：用户要把三档按钮改成滑块） */
.wilbot-bd-label { font-size: 11.5px; color: var(--dsw-alias-label-secondary); flex: none; }
.wilbot-bd-range {
  flex: 1 1 auto;
  min-width: 0;
  height: 16px;
  accent-color: var(--dsw-alias-brand-primary);
  cursor: pointer;
}
.wilbot-bd-range:disabled { opacity: 0.4; cursor: default; }
.wilbot-bd-pct {
  flex: none;
  min-width: 32px;
  text-align: right;
  font-size: 11px;
  font-variant-numeric: tabular-nums;
  color: var(--dsw-alias-label-tertiary);
}

/* 窄屏抽屉遮罩。宽屏上根本不渲染出可见效果 —— 默认 display:none，
   只有 <=760px 那个断点里才铺开（见文件末尾的窄屏段）。 */
.wilbot-bench-backdrop { display: none; }

.wilbot-chatcap {
  display: flex;
  align-items: center;
  gap: 8px;
  flex: 0 0 auto;
  padding: 8px 20px;
  border-bottom: 1px solid var(--dsw-alias-border-l1);
  font-size: var(--dsh-content-font-size-secondary, 13px);
  color: var(--dsw-alias-label-tertiary);
  min-height: 34px;
}
.wilbot-chatcap-title {
  color: var(--dsw-alias-label-secondary);
  font-weight: 500;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  max-width: 48%;
}
.wilbot-chatcap-sep { color: var(--dsw-alias-border-l3); }
.wilbot-chatcap-spacer { flex: 1 1 auto; }

.wilbot-msgs {
  flex: 1 1 auto;
  min-height: 0;
  overflow-y: auto;
  padding: 4px 20px 12px;
  scrollbar-width: thin;
  scrollbar-color: var(--dsh-scrollbar-thumb, var(--dsw-alias-border-l3)) transparent;
}
.wilbot-msgs::-webkit-scrollbar { width: var(--dsh-scrollbar-width, 8px); }
.wilbot-msgs::-webkit-scrollbar-thumb {
  background: var(--dsh-scrollbar-thumb, var(--dsw-alias-border-l3));
  border-radius: 999px;
}
.wilbot-msgs-inner {
  display: flex;
  flex-direction: column;
  /* 18px 是「不同人之间」的间距。同一个人的连续消息由 data-lead 收紧到 6px，
     否则我一次回复被切成三段时，看起来像三次独立发言（2026-11-13 A 档）。 */
  gap: 18px;
  max-width: var(--dsh-chat-content-width, 820px);
  margin: 0 auto;
  padding-top: 14px;
}

.wilbot-msg { display: flex; flex-direction: column; gap: 6px; min-width: 0; }
/* data-lead='same' = 上面那条跟自己同一个人说的，间距收到 6px；
   data-lead='first' = 换人了或者跨天了，保持大间距。 */
.wilbot-msg[data-lead='same'] { margin-top: -12px; }
/* 一条消息 = 左边头像位 + 右边内容（气泡 + 时间）。
   头像位固定宽度，即使这一条不显示头像也占着，气泡才不会左右跳（2026-11-15）。 */
.wilbot-msg-line { display: flex; align-items: flex-start; gap: 9px; min-width: 0; }
.wilbot-msg-side { flex: none; width: 34px; display: flex; justify-content: center; }
.wilbot-msg-body { display: flex; flex-direction: column; gap: 6px; min-width: 0; max-width: min(100%, 680px); }
/* 我（user）的话靠右：整行反向排列，头像自然跑到右边去。 */
.wilbot-msg[data-role='user'] .wilbot-msg-line { flex-direction: row-reverse; }
.wilbot-msg[data-role='user'] .wilbot-msg-body { align-items: flex-end; }
.wilbot-msg[data-role='assistant'] .wilbot-msg-body { align-items: flex-start; }
.wilbot-msg[data-role='user'] { align-items: flex-end; }
.wilbot-msg[data-role='assistant'] { align-items: flex-start; }

/* ---- 头像 ---- */
.wilbot-avatar {
  flex: none;
  border-radius: 50%;
  overflow: hidden;
  display: flex;
  align-items: center;
  justify-content: center;
  user-select: none;
  /* 极淡的一圈描边：深浅主题下纯色块都会显得「贴」在背景上 */
  box-shadow: inset 0 0 0 1px color-mix(in srgb, var(--dsw-alias-border-l2) 60%, transparent);
}
.wilbot-avatar-img { width: 100%; height: 100%; object-fit: cover; display: block; }
.wilbot-avatar-auto { color: #fff; }
.wilbot-avatar-initial {
  font-weight: 600;
  line-height: 1;
  letter-spacing: 0;
  /* 首字是中文时字号略缩一点点更好看，用 text-box 不支持就靠 transform 兜 */
  transform: translateY(0.5px);
}
.wilbot-bubble {
  max-width: min(100%, 680px);
  padding: 9px 13px;
  border-radius: 12px;
  white-space: pre-wrap;
  overflow-wrap: anywhere;
  word-break: break-word;
  font-size: var(--dsh-content-font-size, 14px);
  /* 1.75：长回复（尤其我的消息）读起来不挤。原来用默认行高，密集中文段几乎贴在一起。 */
  line-height: 1.75;
}
.wilbot-msg[data-role='user'] .wilbot-bubble {
  background: var(--dsw-alias-bg-layer-2);
  border: 1px solid var(--dsw-alias-border-l2);
  color: var(--dsw-alias-label-primary);
  border-bottom-right-radius: 4px;
}
/* 助手消息：原来 padding:0 + background:transparent，等于一串裸字漂在背景上。
   长回复时读不出「从哪开始」到「到哪结束」。这里给一层很淡的底 + 圆角 + 内边距，
   让文字有边界；仍然不是蓝色气泡那种 QQ 风（那会让这一页和 DSH 其它地方割裂）。
   用 color-mix 对 bg-layer-1 做低透明度混合，深浅主题都能自适应。 */
.wilbot-msg[data-role='assistant'] .wilbot-bubble {
  padding: 8px 12px;
  background: color-mix(in srgb, var(--dsw-alias-bg-layer-1) 72%, transparent);
  border: 1px solid color-mix(in srgb, var(--dsw-alias-border-l1) 70%, transparent);
  border-radius: 12px;
  color: var(--dsw-alias-label-primary);
  border-bottom-left-radius: 4px;
}
/* 系统注入的样式已作废（2026-11-14）：注入消息现在整条不进聊天流，
   见 eventToMessage 里的 kind !== 'user' 分支。
   这一段留着是因为 .wilbot-msg-head 还被工具 chips 用到，删了会连带丢样式。 */
.wilbot-msg-head {
  display: flex;
  align-items: center;
  gap: 6px;
  font-size: 11px;
  color: var(--dsw-alias-label-tertiary);
}
.wilbot-msg-tools { display: flex; flex-wrap: wrap; gap: 4px; }
.wilbot-chip {
  display: inline-flex;
  align-items: center;
  gap: 3px;
  max-width: 260px;
  padding: 1px 7px;
  border: 1px solid var(--dsw-alias-border-l2);
  border-radius: 999px;
  background: var(--dsw-alias-bg-layer-1);
  color: var(--dsw-alias-label-tertiary);
  font-size: 11px;
  line-height: 1.6;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
/* 可点的那颗（「⚙ 12 次工具」）：做成按钮但外观仍是胶囊，别让它抢视觉。 */
.wilbot-chip-toggle {
  appearance: none;
  font-family: inherit;
  cursor: pointer;
  transition: border-color var(--wilbot-dur-fast, 120ms) var(--wilbot-ease, ease),
    color var(--wilbot-dur-fast, 120ms) var(--wilbot-ease, ease);
}
.wilbot-chip-toggle:hover { border-color: var(--dsw-alias-brand-primary); color: var(--dsw-alias-label-secondary); }
.wilbot-chip-toggle[data-open='true'] { color: var(--dsw-alias-label-secondary); }
.wilbot-chip-caret { font-size: 9px; line-height: 1; opacity: 0.8; }
.wilbot-msg-time { font-size: 11px; color: var(--dsw-alias-label-tertiary); }
/* 同一个人连续说话时，中间那几条不重复显示时间（否则一眼看去像很多条独立消息）。 */
.wilbot-msg[data-lead='same'] .wilbot-msg-time { display: none; }

/* ---------- 日期分隔（2026-11-13 A 档） ---------- */
/* 跨天的对话原来完全看不出来：三天前的消息和刚才的消息长得一样。
   每天第一条前面插一条细线 + 日期，滚动时能知道「这里换天了」。 */
.wilbot-day {
  display: flex;
  align-items: center;
  gap: 10px;
  margin: 6px 0 2px;
  color: var(--dsw-alias-label-tertiary);
  font-size: 11px;
}
.wilbot-day::before,
.wilbot-day::after {
  content: '';
  flex: 1 1 auto;
  height: 1px;
  background: color-mix(in srgb, var(--dsw-alias-border-l1) 80%, transparent);
}
.wilbot-day span { flex: 0 0 auto; letter-spacing: 0.03em; }

.wilbot-live {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  font-size: 11px;
  color: var(--dsw-alias-label-tertiary);
}
.wilbot-typing {
  display: inline-block;
  width: 6px;
  height: 6px;
  border-radius: 999px;
  background: var(--dsw-alias-state-success-primary);
  animation: wilbot-pulse 1.1s ease-in-out infinite;
}
@keyframes wilbot-pulse { 0%, 100% { opacity: 0.35; } 50% { opacity: 1; } }

/* ======================================================================
   B 档：动效（2026-11-13）
   都是纯 CSS，不碰 JSX 结构。最后统一用 prefers-reduced-motion 兜底 ——
   系统里开了「减少动态效果」的人（晕动症用户）会全部关掉。
   ====================================================================== */

/* 新消息进入：轻微淡入 + 上浮 3px。幅度刻意做小，长对话里频繁出现时不会晃眼。 */
@keyframes wilbot-msg-in {
  from { opacity: 0; transform: translateY(3px); }
  to { opacity: 1; transform: none; }
}
.wilbot-msg { animation: wilbot-msg-in var(--wilbot-dur-mid) var(--wilbot-ease) both; }

/* 日期分隔淡入，比消息再慢一点，避免和消息的动画打架。 */
@keyframes wilbot-day-in {
  from { opacity: 0; }
  to { opacity: 1; }
}
.wilbot-day { animation: wilbot-day-in var(--wilbot-dur-mid) var(--wilbot-ease) both; }

/* 工作台侧栏展开/收起：原来 width 是瞬间跳变的，面板像「啪」一下出现。
   只在 width / border 上做过渡（不碰 flex-basis，避免和 flex 布局打架）。 */
.wilbot-bench {
  transition:
    width var(--wilbot-dur-mid) var(--wilbot-ease),
    border-left-color var(--wilbot-dur-fast) linear;
}

/* 右键菜单 / 模型选择弹层：从贴近触发处缩放入场。 */
@keyframes wilbot-pop-in {
  from { opacity: 0; transform: scale(0.96) translateY(-2px); }
  to { opacity: 1; transform: none; }
}
.wilbot-menu,
.wilbot-pop { animation: wilbot-pop-in var(--wilbot-dur-fast) var(--wilbot-ease) both; }

/* 按钮与可点行的 hover 过渡：现在是硬切，鼠标扫过一排按钮会闪。 */
.wilbot-tab,
.wilbot-mini-btn,
.wilbot-btn,
.wilbot-send,
.wilbot-row,
.wilbot-menu-item,
.wilbot-pop-row {
  transition:
    background-color var(--wilbot-dur-fast) linear,
    border-color var(--wilbot-dur-fast) linear,
    color var(--wilbot-dur-fast) linear,
    opacity var(--wilbot-dur-fast) linear;
}

/* 流式输出：光标形状的脉冲方块，跟在正在生成的文字后面。 */
@keyframes wilbot-caret {
  0%, 45% { opacity: 1; }
  55%, 100% { opacity: 0.15; }
}
.wilbot-caret {
  display: inline-block;
  width: 2px;
  height: 1em;
  margin-left: 2px;
  vertical-align: -0.15em;
  background: var(--dsw-alias-brand-primary);
  animation: wilbot-caret 1s steps(1, end) infinite;
}

/* 系统里开了「减少动态效果」：全部关掉，只保留状态变化本身。 */
@media (prefers-reduced-motion: reduce) {
  .wilbot-msg,
  .wilbot-day,
  .wilbot-menu,
  .wilbot-pop,
  .wilbot-zoom,
  .wilbot-emoji { animation: none; }
  .wilbot-bench { transition: none; }
  .wilbot-tab,
  .wilbot-mini-btn,
  .wilbot-btn,
  .wilbot-send,
  .wilbot-tool,
  .wilbot-row,
  .wilbot-menu-item,
  .wilbot-pop-row,
  .wilbot-avatar-drop,
  .wilbot-avatar { transition: none; }
  /* 关掉动效时也不该再缩放：那本身就是动效 */
  .wilbot-avatar[data-zoomable='true']:hover { transform: none; }
  .wilbot-typing,
  .wilbot-caret { animation: none; }
}

/* ---------- 窄屏（手机 / 分屏窗口）----------
 *
 * 用户 2026-11-21：「我要的是插件，在手机上安装好，然后自动配置好环境，
 * 就能使用，就跟插件市场里的一样」。装得上但界面挤成一团就不算「能用」，
 * 所以这里补三个断点。原来整份样式里只有上面那个 prefers-reduced-motion，
 * 一个宽度断点都没有。
 *
 * 三档：
 *   1080px 以下：工作台从 220 收到 190，去掉多余内边距
 *   760px  以下：**工作台变成底部抽屉**（不能在右边，手机屏幕窄到放不下两栏），
 *                正文左右内边距收到 12px，气泡最大宽度放到 92%
 *   520px  以下：顶栏标题让位、工具条按钮缩小、输入区贴底
 *
 * 为什么抽屉要「浮起来」而不是往下挤：手机上纵向空间最贵，
 * 工作台是偶尔看一眼的东西，占住就不该常驻。
 */
@media (max-width: 1080px) {
  .wilbot-bench { width: 190px; }
  .wilbot-composer { padding-left: 14px; padding-right: 14px; }
}

@media (max-width: 760px) {
  /* 主栏独占，工作台改成浮层抽屉 */
  .wilbot-stage { position: relative; }
  .wilbot-bench {
    position: absolute;
    top: 0;
    right: 0;
    bottom: 0;
    width: min(78vw, 260px);
    z-index: 20;
    box-shadow: var(--wilbot-shadow-pop);
  }
  /* 收起来时彻底不挡点击（只设 width:0 的话绝对定位还在） */
  .wilbot-bench[data-collapsed='true'] {
    width: 0;
    box-shadow: none;
    pointer-events: none;
  }
  /* 抽屉遮罩：只在窄屏出现，点一下收起 */
  .wilbot-bench-backdrop {
    display: block;
    position: absolute;
    inset: 0;
    z-index: 19;
    background: rgb(0 0 0 / 0.28);
  }
  .wilbot-composer { padding-left: 12px; padding-right: 12px; }
  .wilbot-msgs-inner { padding-left: 12px; padding-right: 12px; }
  /* 气泡放宽：窄屏上 680px 上限没意义，反而把每行字数压得太少 */
  .wilbot-msg-body { max-width: 92%; }
  .wilbot-chatcap { padding-left: 12px; padding-right: 12px; }
}

@media (max-width: 520px) {
  /* 顶栏：标题可以被压缩，标签不能被挤走 */
  .wilbot-chatcap-title { max-width: 38%; }
  .wilbot-tool { width: 30px; height: 30px; }
  .wilbot-emoji { width: min(78vw, 288px); }
  .wilbot-zoom-img { max-width: 92vw; }
  .wilbot-hint { display: none; }
  /* 输入区贴住底部安全区（iPhone 的 home 条） */
  .wilbot-composer {
    padding-bottom: calc(10px + env(safe-area-inset-bottom, 0px));
  }
}

.wilbot-tip {
  margin: 12vh auto 0;
  max-width: 460px;
  text-align: center;
  color: var(--dsw-alias-label-tertiary);
  font-size: var(--dsh-content-font-size-secondary, 13px);
  line-height: 1.9;
}
.wilbot-tip-title {
  display: block;
  margin-bottom: 6px;
  color: var(--dsw-alias-label-secondary);
  font-size: var(--dsh-content-font-size, 14px);
  font-weight: 500;
}

/* ---------- 输入区 ---------- */
.wilbot-composer {
  flex: 0 0 auto;
  padding: 10px 20px calc(14px + var(--dsh-composer-dock-inset, 0px));
  border-top: 1px solid var(--dsw-alias-border-l1);
  background: var(--dsw-alias-bg-base);
}
.wilbot-composer-inner {
  display: flex;
  flex-direction: column;
  gap: 6px;
  max-width: var(--dsh-chat-content-width, 820px);
  margin: 0 auto;
  padding: 8px 10px 8px 12px;
  border: 1px solid var(--dsw-alias-border-l2);
  border-radius: 12px;
  background: var(--dsw-alias-bg-layer-1);
}
.wilbot-composer-inner:focus-within { border-color: var(--dsw-alias-brand-primary); }
/* 输入行底部：模型名 + 推理等级在左，发送在右（与原生 composer 同构）。 */
.wilbot-composer-bar {
  display: flex;
  align-items: center;
  gap: 8px;
  min-height: 26px;
}
.wilbot-composer-spacer { flex: 1 1 auto; }
.wilbot-input {
  flex: 1 1 auto;
  min-height: 24px;
  max-height: 168px;
  padding: 4px 0;
  border: 0;
  outline: none;
  resize: none;
  background: transparent;
  color: var(--dsw-alias-label-primary);
  font: inherit;
  font-size: var(--dsh-content-font-size, 14px);
  line-height: 1.6;
}
.wilbot-input::placeholder { color: var(--dsw-alias-label-tertiary); }
.wilbot-send {
  appearance: none;
  flex: 0 0 auto;
  height: 26px;
  padding: 0 12px;
  border: 0;
  border-radius: 7px;
  background: var(--dsw-alias-brand-primary);
  color: var(--dsw-alias-label-primary-inverted);
  font: inherit;
  font-size: var(--dsh-content-font-size-secondary, 13px);
  font-weight: 500;
  cursor: pointer;
}
.wilbot-send:disabled { opacity: 0.4; cursor: default; }
.wilbot-hint {
  max-width: var(--dsh-chat-content-width, 820px);
  margin: 6px auto 0;
  font-size: 11px;
  color: var(--dsw-alias-label-tertiary);
  display: flex;
  gap: 10px;
}

/* ---------- 输入框工具条（图片 / 文件 / 表情，2026-11-15） ---------- */
.wilbot-tools {
  position: relative;
  display: flex;
  align-items: center;
  gap: 2px;
  flex: 0 0 auto;
}
/* 两个 <input type="file"> 藏起来：点按钮只是替用户点它们。 */
.wilbot-tool-input { display: none; }
.wilbot-tool {
  appearance: none;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 26px;
  height: 26px;
  padding: 0;
  border: 0;
  border-radius: 6px;
  background: transparent;
  color: var(--dsw-alias-label-secondary);
  font-size: 15px;
  line-height: 1;
  cursor: pointer;
  transition: background var(--wilbot-dur-fast) var(--wilbot-ease);
}
.wilbot-tool:hover:not(:disabled) {
  background: var(--dsw-alias-interactive-bg-hover);
  color: var(--dsw-alias-label-primary);
}
.wilbot-tool:disabled { opacity: 0.35; cursor: default; }
.wilbot-tool:focus-visible {
  outline: 2px solid var(--dsw-alias-brand-primary);
  outline-offset: 1px;
}
/* 工具条图标（2026-11-27）：前两个是内联 SVG（stroke: currentColor，自动跟按钮变色），
   第三个是用户指定的位图小脸。都按 15px 摆平，SVG 要 display:block 否则基线会把图标顶高。 */
.wilbot-tool svg { width: 15px; height: 15px; display: block; }
.wilbot-tool-face {
  width: 18px;
  height: 18px;
  display: block;
  border-radius: 50%;
  object-fit: cover;
  /* 位图不跟 currentColor，禁用时靠这层灰度补一点视觉反馈 */
  transition: filter var(--wilbot-dur-fast) var(--wilbot-ease);
}
.wilbot-tool:disabled .wilbot-tool-face { filter: grayscale(1); }

/* 表情面板：往上弹（输入框在底部，往下弹会出屏）。 */
.wilbot-emoji {
  position: absolute;
  bottom: calc(100% + 8px);
  left: -6px;
  z-index: 40;
  width: 288px;
  max-height: 260px;
  overflow-y: auto;
  padding: 8px;
  border: 1px solid var(--dsw-alias-border-l2);
  border-radius: 10px;
  background: var(--dsw-alias-bg-layer-1);
  box-shadow: var(--wilbot-shadow-pop);
  animation: wilbot-pop-in var(--wilbot-dur-fast) var(--wilbot-ease);
}
.wilbot-emoji-group + .wilbot-emoji-group { margin-top: 6px; }
.wilbot-emoji-title {
  margin: 2px 0 4px 3px;
  font-size: 10.5px;
  color: var(--dsw-alias-label-tertiary);
}
.wilbot-emoji-grid {
  display: grid;
  grid-template-columns: repeat(10, 1fr);
  gap: 2px;
}
.wilbot-emoji-btn {
  appearance: none;
  padding: 3px 0;
  border: 0;
  border-radius: 6px;
  background: transparent;
  font-size: 17px;
  line-height: 1.15;
  cursor: pointer;
}
.wilbot-emoji-btn:hover { background: var(--dsw-alias-interactive-bg-hover); }

/* 表情面板顶部的两个页签（2026-11-28：表情包和一排 emoji 放同一个浮层里，
   不另开一个按钮 —— 工具条已经三个了，再加会让输入行更挤）。 */
.wilbot-emoji-tabs {
  display: flex;
  gap: 4px;
  margin: -2px 0 6px;
  padding-bottom: 6px;
  border-bottom: 1px solid var(--dsw-alias-border-l3);
}
.wilbot-emoji-tab {
  appearance: none;
  padding: 3px 9px;
  border: 0;
  border-radius: 6px;
  background: transparent;
  color: var(--dsw-alias-label-secondary);
  font-family: inherit;
  font-size: 11.5px;
  cursor: pointer;
}
.wilbot-emoji-tab[data-active='true'] {
  background: var(--dsw-alias-interactive-bg-hover);
  color: var(--dsw-alias-label-primary);
}
.wilbot-emoji-tab-count {
  margin-left: 4px;
  font-size: 10px;
  color: var(--dsw-alias-label-tertiary);
}

/* 表情包网格：3 列，格子是方的。内置与「我的」拼在同一张网里，
   只有「我的」那张在悬停时冒出删除按钮。 */
.wilbot-stk-grid {
  display: grid;
  grid-template-columns: repeat(3, 1fr);
  gap: 6px;
}
.wilbot-stk {
  position: relative;
  appearance: none;
  padding: 0;
  border: 1px solid var(--dsw-alias-border-l3);
  border-radius: 8px;
  background: var(--dsw-alias-bg-layer-2);
  aspect-ratio: 1 / 1;
  overflow: hidden;
  cursor: pointer;
}
.wilbot-stk:hover { border-color: var(--dsw-alias-brand-primary); }
.wilbot-stk:disabled { opacity: 0.5; cursor: default; }
.wilbot-stk img {
  display: block;
  width: 100%;
  height: 100%;
  object-fit: contain;
}
.wilbot-stk-del {
  position: absolute;
  top: 2px;
  right: 2px;
  width: 16px;
  height: 16px;
  padding: 0;
  border: 0;
  border-radius: 50%;
  background: rgb(0 0 0 / 0.55);
  color: #fff;
  font-size: 11px;
  line-height: 16px;
  cursor: pointer;
  opacity: 0;
}
.wilbot-stk:hover .wilbot-stk-del { opacity: 1; }
.wilbot-stk-bar {
  display: flex;
  align-items: center;
  gap: 6px;
  margin-bottom: 6px;
}
.wilbot-stk-note {
  flex: 1 1 auto;
  min-width: 0;
  font-size: 10.5px;
  color: var(--dsw-alias-label-tertiary);
}
.wilbot-stk-add {
  flex: none;
  appearance: none;
  padding: 3px 8px;
  border: 1px solid var(--dsw-alias-border-l2);
  border-radius: 6px;
  background: transparent;
  color: var(--dsw-alias-label-secondary);
  font-family: inherit;
  font-size: 11px;
  cursor: pointer;
}
.wilbot-stk-add:hover {
  border-color: var(--dsw-alias-brand-primary);
  color: var(--dsw-alias-brand-primary);
}
.wilbot-stk-add:disabled { opacity: 0.4; cursor: default; }
.wilbot-stk-drop {
  border-radius: 8px;
  outline: 2px dashed transparent;
  outline-offset: 2px;
}
.wilbot-stk-drop[data-drag='true'] {
  outline-color: var(--dsw-alias-brand-primary);
  background: color-mix(in srgb, var(--dsw-alias-brand-primary) 8%, transparent);
}
.wilbot-emoji-msg {
  margin: 6px 0 0;
  font-size: 10.5px;
  color: var(--dsw-alias-label-tertiary);
}
.wilbot-emoji-msg[data-kind='error'] { color: var(--dsw-alias-state-error-primary); }

/* ---------- 待发附件条（输入框上方） ---------- */
.wilbot-atts-bar {
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
  padding-bottom: 2px;
}
.wilbot-chip-att {
  display: inline-flex;
  align-items: center;
  gap: 7px;
  max-width: 240px;
  padding: 4px 5px 4px 4px;
  border: 1px solid var(--dsw-alias-border-l2);
  border-radius: 8px;
  background: var(--dsw-alias-bg-layer-2);
}
.wilbot-chip-att[data-status='error'] {
  border-color: var(--dsw-alias-state-error-primary);
}
.wilbot-chip-att-img {
  flex: 0 0 auto;
  width: 30px;
  height: 30px;
  border-radius: 5px;
  object-fit: cover;
}
.wilbot-chip-att-icon {
  flex: 0 0 auto;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 30px;
  height: 30px;
  border-radius: 5px;
  background: var(--dsw-alias-bg-layer-3);
  font-size: 15px;
}
.wilbot-chip-att-main {
  display: flex;
  flex-direction: column;
  min-width: 0;
  gap: 1px;
}
.wilbot-chip-att-name {
  overflow: hidden;
  font-size: 12px;
  color: var(--dsw-alias-label-primary);
  text-overflow: ellipsis;
  white-space: nowrap;
}
.wilbot-chip-att-sub { font-size: 10.5px; color: var(--dsw-alias-label-tertiary); }
.wilbot-chip-att[data-status='error'] .wilbot-chip-att-sub { color: var(--dsw-alias-state-error-primary); }
.wilbot-chip-att-x {
  appearance: none;
  flex: 0 0 auto;
  width: 18px;
  height: 18px;
  padding: 0;
  border: 0;
  border-radius: 50%;
  background: transparent;
  color: var(--dsw-alias-label-tertiary);
  font-size: 13px;
  line-height: 1;
  cursor: pointer;
}
.wilbot-chip-att-x:hover {
  background: var(--dsw-alias-interactive-bg-hover);
  color: var(--dsw-alias-label-primary);
}

/* ---------- 消息里的附件 ---------- */
.wilbot-atts {
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
  margin-bottom: 6px;
}
.wilbot-att-img {
  max-width: min(100%, 320px);
  max-height: 260px;
  border: 1px solid var(--dsw-alias-border-l1);
  border-radius: 10px;
  cursor: zoom-in;
  object-fit: contain;
  background: var(--dsw-alias-bg-layer-2);
}
.wilbot-att-file {
  display: inline-flex;
  align-items: center;
  gap: 7px;
  max-width: 320px;
  padding: 6px 9px;
  border: 1px solid var(--dsw-alias-border-l1);
  border-radius: 9px;
  background: var(--dsw-alias-bg-layer-1);
}
.wilbot-att-icon { flex: 0 0 auto; font-size: 14px; }
.wilbot-att-name {
  overflow: hidden;
  font-size: 12.5px;
  color: var(--dsw-alias-label-primary);
  text-overflow: ellipsis;
  white-space: nowrap;
}
.wilbot-att-size { flex: 0 0 auto; font-size: 10.5px; color: var(--dsw-alias-label-tertiary); }
.wilbot-att-loading {
  display: inline-flex;
  align-items: center;
  gap: 8px;
  max-width: 320px;
  padding: 6px 9px;
  border: 1px dashed var(--dsw-alias-border-l2);
  border-radius: 9px;
  font-size: 12px;
  color: var(--dsw-alias-label-tertiary);
}

/* 拖文件到聊天区时的高亮（2026-11-15）：整片区域描边，松手就挂到待发列表。 */
.wilbot-conv[data-drop='true']::after {
  content: '松手就发这个文件';
  position: absolute;
  inset: 8px;
  z-index: 30;
  display: flex;
  align-items: center;
  justify-content: center;
  border: 2px dashed var(--dsw-alias-brand-primary);
  border-radius: 12px;
  background: color-mix(in srgb, var(--dsw-alias-bg-base) 78%, transparent);
  color: var(--dsw-alias-label-secondary);
  font-size: var(--dsh-content-font-size-secondary, 13px);
  pointer-events: none;
}

/* ---------- 模型选择器 ---------- */
.wilbot-model { position: relative; }
.wilbot-model-btn {
  appearance: none;
  display: inline-flex;
  align-items: center;
  gap: 6px;
  height: 26px;
  max-width: 300px;
  padding: 0 8px;
  border: 1px solid transparent;
  border-radius: 6px;
  background: transparent;
  color: var(--dsw-alias-label-secondary);
  font: inherit;
  font-size: var(--dsh-content-font-size-secondary, 13px);
  cursor: pointer;
}
.wilbot-model-btn:hover { background: var(--dsw-alias-interactive-bg-hover); border-color: var(--dsw-alias-border-l2); }
.wilbot-model-name { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.wilbot-model-effort {
  padding: 0 5px;
  border-radius: 4px;
  background: var(--dsw-alias-bg-layer-2);
  color: var(--dsw-alias-label-tertiary);
  font-size: 11px;
  line-height: 16px;
}
.wilbot-pop {
  position: absolute;
  /* 选择器现在位于输入行底部，弹层必须朝上开，否则会被窗口底边裁掉。 */
  bottom: calc(100% + 6px);
  left: 0;
  z-index: 40;
  width: 340px;
  max-height: 60vh;
  display: flex;
  flex-direction: column;
  border: 1px solid var(--dsw-alias-border-l2);
  border-radius: 10px;
  background: var(--dsw-alias-bg-layer-2);
  box-shadow: var(--wilbot-shadow-pop-strong);
  overflow: hidden;
}
.wilbot-pop-head {
  padding: 8px 12px;
  border-bottom: 1px solid var(--dsw-alias-border-l1);
  font-size: 11px;
  color: var(--dsw-alias-label-tertiary);
}
.wilbot-pop-body { overflow-y: auto; padding: 6px; }
.wilbot-pop-group { padding: 6px 8px 3px; font-size: 11px; color: var(--dsw-alias-label-tertiary); }
.wilbot-pop-row {
  appearance: none;
  display: flex;
  align-items: center;
  gap: 8px;
  width: 100%;
  padding: 6px 8px;
  border: 0;
  border-radius: 6px;
  background: transparent;
  color: var(--dsw-alias-label-secondary);
  font: inherit;
  font-size: var(--dsh-content-font-size-secondary, 13px);
  text-align: left;
  cursor: pointer;
}
.wilbot-pop-row:hover { background: var(--dsw-alias-interactive-bg-hover); }
.wilbot-pop-row[data-active='true'] { color: var(--dsw-alias-label-primary); font-weight: 500; }
.wilbot-pop-row-main { flex: 1 1 auto; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.wilbot-pop-check { color: var(--dsw-alias-state-success-primary); font-size: 12px; }
.wilbot-pop-badge {
  padding: 0 5px;
  border-radius: 4px;
  font-size: 10px;
  line-height: 15px;
  border: 1px solid var(--dsw-alias-border-l2);
  color: var(--dsw-alias-label-tertiary);
}
.wilbot-pop-foot {
  display: flex;
  align-items: center;
  gap: 6px;
  flex-wrap: wrap;
  padding: 8px 12px;
  border-top: 1px solid var(--dsw-alias-border-l1);
}
.wilbot-effort {
  appearance: none;
  padding: 2px 9px;
  border: 1px solid var(--dsw-alias-border-l2);
  border-radius: 999px;
  background: transparent;
  color: var(--dsw-alias-label-tertiary);
  font: inherit;
  font-size: 11px;
  cursor: pointer;
}
.wilbot-effort[data-active='true'] {
  border-color: var(--dsw-alias-brand-primary);
  color: var(--dsw-alias-label-primary);
  background: var(--dsw-alias-bg-layer-1);
}
.wilbot-pop-why { padding: 8px 12px; font-size: 11px; color: var(--dsw-alias-state-warn-primary); }

/* ---------- 输入行里的积分 ---------- */
.wilbot-credits {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  height: 22px;
  padding: 0 7px;
  border: 1px solid var(--dsw-alias-border-l2);
  border-radius: 999px;
  font-size: 11px;
  color: var(--dsw-alias-label-tertiary);
  white-space: nowrap;
  flex: 0 0 auto;
}
.wilbot-credits-value { font-variant-numeric: tabular-nums; }
.wilbot-credits-dot {
  width: 5px;
  height: 5px;
  border-radius: 999px;
  background: var(--dsw-alias-state-warn-primary);
}

/* ---------- 右侧工作台 ---------- */
.wilbot-bench {
  flex: 0 0 auto;
  /* 220px：下半部分（其他会话 / 文件）撤掉之后只剩「状态 + 话题」，
     268px 显得空，右侧留白太多（用户 2026-11-08 反馈过面板太宽）。 */
  width: 220px;
  display: flex;
  flex-direction: column;
  min-height: 0;
  border-left: 1px solid var(--dsw-alias-border-l1);
  background: var(--dsw-alias-bg-layer-1);
  overflow: hidden;
}
.wilbot-bench[data-collapsed='true'] { width: 0; border-left: 0; overflow: hidden; }
.wilbot-bench-head {
  display: flex;
  align-items: center;
  gap: 6px;
  flex: 0 0 auto;
  height: 34px;
  padding: 0 10px 0 12px;
  border-bottom: 1px solid var(--dsw-alias-border-l1);
  font-size: 11px;
  color: var(--dsw-alias-label-tertiary);
  letter-spacing: 0.04em;
}
.wilbot-bench-body { flex: 1 1 auto; min-height: 0; overflow-y: auto; padding: 4px 0 12px; }
.wilbot-sec { padding: 8px 12px 4px; }
.wilbot-sec-title {
  display: flex;
  align-items: center;
  gap: 6px;
  margin-bottom: 6px;
  font-size: 11px;
  color: var(--dsw-alias-label-tertiary);
  letter-spacing: 0.04em;
}
.wilbot-sec-count { color: var(--dsw-alias-border-l4); }
.wilbot-row {
  appearance: none;
  display: flex;
  align-items: baseline;
  gap: 6px;
  width: 100%;
  padding: 4px 6px;
  margin: 0 -6px;
  border: 0;
  border-radius: 5px;
  background: transparent;
  color: var(--dsw-alias-label-secondary);
  font: inherit;
  font-size: 12px;
  text-align: left;
  cursor: pointer;
}
.wilbot-row:hover { background: var(--dsw-alias-interactive-bg-hover); }
.wilbot-row[data-active='true'] { background: var(--dsw-alias-interactive-bg-active); color: var(--dsw-alias-label-primary); }
/* 当前话题的左侧竖条（2026-11-13 A 档）：原来只靠底色区分，深色主题下 active 和 hover
   几乎一样、扫一眼看不出「我现在在哪条」。用 inset 阴影画，不占布局、不会让文字抖动。 */
.wilbot-row[data-active='true'] {
  box-shadow: inset 2px 0 0 var(--dsw-alias-brand-primary);
}
.wilbot-row-main { flex: 1 1 auto; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.wilbot-row-meta { flex: 0 0 auto; font-size: 10px; color: var(--dsw-alias-label-tertiary); }

/* ---------- 话题右键菜单 ---------- */
.wilbot-menu {
  position: fixed;
  z-index: 60;
  min-width: 132px;
  /* 2026-12-01 用户：「我在话题这右键，但是下面的界面被挡住了，我希望右键点出来的
     界面也可以上下滑动」。原来这里只有一个 min-width，没有高度上限也没有滚动条，
     菜单一长就直接画到视口外面（fixed 定位，父级的 overflow 裁不到，只能靠这里挡）。
     现在：最高 300px / 不超过视口 60%，超了就自己滚。 */
  max-height: min(60vh, 300px);
  overflow-y: auto;
  overscroll-behavior: contain;
  padding: 4px;
  border: 1px solid var(--dsw-alias-border-l2);
  border-radius: 8px;
  background: var(--dsw-alias-bg-layer-2);
  box-shadow: var(--wilbot-shadow-pop);
  font-size: 12px;
}
.wilbot-menu-item {
  appearance: none;
  display: block;
  width: 100%;
  padding: 6px 8px;
  border: 0;
  border-radius: 5px;
  background: transparent;
  color: var(--dsw-alias-label-secondary);
  font: inherit;
  font-size: 12px;
  text-align: left;
  cursor: pointer;
}
.wilbot-menu-item:hover { background: var(--dsw-alias-interactive-bg-hover); color: var(--dsw-alias-label-primary); }
.wilbot-menu-item[data-danger='true'] { color: var(--dsw-alias-state-error-primary); }
.wilbot-menu-item[data-danger='true']:hover { background: var(--dsw-alias-interactive-bg-hover); }
.wilbot-menu-sep { height: 1px; margin: 4px 2px; background: var(--dsw-alias-border-l1); }

/* 行内改名 */
.wilbot-rename {
  display: block;
  width: 100%;
  box-sizing: border-box;
  padding: 3px 6px;
  margin: 0 -6px;
  border: 1px solid var(--dsw-alias-state-business-primary);
  border-radius: 5px;
  background: var(--dsw-alias-bg-base);
  color: var(--dsw-alias-label-primary);
  font: inherit;
  font-size: 12px;
  outline: none;
}

/* 删除确认 */
.wilbot-confirm {
  margin: 6px 0 2px;
  padding: 8px;
  border: 1px solid var(--dsw-alias-border-l2);
  border-radius: 8px;
  background: var(--dsw-alias-bg-module-platform);
}
.wilbot-confirm-text { font-size: 12px; color: var(--dsw-alias-label-secondary); line-height: 1.5; }
.wilbot-confirm-actions { display: flex; gap: 6px; margin-top: 8px; }
.wilbot-confirm-actions .wilbot-btn { height: 24px; padding: 0 10px; font-size: 12px; }
.wilbot-btn-danger {
  border-color: var(--dsw-alias-state-error-primary) !important;
  color: var(--dsw-alias-state-error-primary);
}
.wilbot-kv {
  display: grid;
  grid-template-columns: 52px 1fr;
  gap: 2px 8px;
  font-size: 12px;
  color: var(--dsw-alias-label-secondary);
}
.wilbot-kv dt { color: var(--dsw-alias-label-tertiary); font-size: 11px; }
.wilbot-kv dd { margin: 0; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.wilbot-dot {
  display: inline-block;
  width: 6px;
  height: 6px;
  border-radius: 999px;
  background: var(--dsw-alias-border-l3);
  flex: 0 0 auto;
}
.wilbot-dot[data-on='true'] { background: var(--dsw-alias-state-success-primary); }
.wilbot-dot[data-status='demo'] { background: var(--dsw-alias-state-warn-primary); }

/* ---------- 对外分区 ---------- */
.wilbot-scroll { flex: 1 1 auto; min-height: 0; overflow-y: auto; padding: 18px 20px; }
.wilbot-pane { max-width: 720px; margin: 0 auto; display: flex; flex-direction: column; gap: 12px; }
.wilbot-note { color: var(--dsw-alias-label-tertiary); font-size: var(--dsh-content-font-size-secondary, 13px); }

/* ---- 延伸端（用户 2026-12-02：wilbot 是更高一层，原工作区是它伸出去的一端） ---- */
.wilbot-reg-grid { display: grid; grid-template-columns: 1fr; gap: 10px; }
.wilbot-reg {
  display: flex; flex-direction: column; gap: 6px;
  padding: 12px 14px; border-radius: 10px;
  border: 1px solid var(--dsw-alias-border-secondary, rgb(0 0 0 / 0.1));
  background: var(--dsw-alias-bg-layer-1);
  transition: border-color var(--wilbot-dur-fast) var(--wilbot-ease), box-shadow var(--wilbot-dur-fast) var(--wilbot-ease);
}
.wilbot-reg:hover { border-color: var(--dsw-alias-border-primary, rgb(0 0 0 / 0.2)); box-shadow: var(--wilbot-shadow-pop); }
.wilbot-reg-head { display: flex; align-items: baseline; gap: 8px; min-width: 0; }
.wilbot-reg-name { font-size: 13.5px; font-weight: 600; color: var(--dsw-alias-label-primary); white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.wilbot-reg-badge {
  flex: none; font-size: 10px; line-height: 1; padding: 3px 6px; border-radius: 999px;
  color: var(--dsw-alias-label-tertiary); background: var(--dsw-alias-interactive-bg-hover);
}
.wilbot-reg-badge[data-ok='true'] { color: var(--dsw-alias-state-success-primary, #2e8b57); }
.wilbot-reg-badge[data-ok='false'] { color: var(--dsw-alias-state-warn-primary); }
.wilbot-reg-path { font-size: 11px; color: var(--dsw-alias-label-tertiary); word-break: break-all; font-family: var(--dsh-font-mono, ui-monospace, monospace); }
.wilbot-reg-note { font-size: 12px; color: var(--dsw-alias-label-secondary); }
.wilbot-reg-recent { font-size: 11.5px; color: var(--dsw-alias-label-tertiary); }
.wilbot-reg-acts { display: flex; gap: 6px; margin-top: 2px; }
.wilbot-reg-btn {
  appearance: none; border: none; cursor: pointer; font-family: inherit;
  font-size: 11.5px; padding: 4px 9px; border-radius: 6px;
  color: var(--dsw-alias-label-secondary); background: var(--dsw-alias-interactive-bg-hover);
}
.wilbot-reg-btn:hover { color: var(--dsw-alias-label-primary); }
.wilbot-reg-btn[data-danger='true']:hover { color: var(--dsw-alias-state-error-primary, #c0392b); }
.wilbot-reg-form { display: grid; grid-template-columns: 92px 1fr; gap: 8px 10px; align-items: center; }
.wilbot-reg-form label { font-size: 12px; color: var(--dsw-alias-label-secondary); }
.wilbot-reg-form input {
  width: 100%; box-sizing: border-box; font-family: inherit; font-size: 12.5px;
  padding: 6px 8px; border-radius: 6px;
  border: 1px solid var(--dsw-alias-border-secondary, rgb(0 0 0 / 0.12));
  background: var(--dsw-alias-bg-layer-2, var(--dsw-alias-bg-layer-1));
  color: var(--dsw-alias-label-primary);
}
.wilbot-reg-form input:focus { outline: none; border-color: var(--dsw-alias-brand-primary); }
.wilbot-reg-chips { display: flex; flex-wrap: wrap; gap: 6px; }
.wilbot-reg-chip {
  appearance: none; cursor: pointer; font-family: inherit; font-size: 11.5px;
  padding: 4px 9px; border-radius: 999px; border: none;
  color: var(--dsw-alias-label-secondary); background: var(--dsw-alias-interactive-bg-hover);
}
.wilbot-reg-chip:hover { color: var(--dsw-alias-state-business-primary); }
.wilbot-card {
  display: flex;
  align-items: flex-start;
  gap: 10px;
  padding: 12px 14px;
  border: 1px solid var(--dsw-alias-border-l1);
  border-radius: 10px;
  background: var(--dsw-alias-bg-layer-1);
}
.wilbot-card-main { flex: 1 1 auto; min-width: 0; display: flex; flex-direction: column; gap: 3px; }
.wilbot-card-title { font-size: var(--dsh-content-font-size, 14px); font-weight: 500; }
.wilbot-card-sub { font-size: 12px; color: var(--dsw-alias-label-tertiary); }
.wilbot-card-note { font-size: 11px; color: var(--dsw-alias-state-warn-label); }
.wilbot-switch {
  appearance: none;
  position: relative;
  flex: 0 0 auto;
  width: 34px;
  height: 20px;
  margin-top: 3px;
  border: 0;
  border-radius: 999px;
  background: var(--dsw-alias-border-l3);
  cursor: pointer;
  transition: background 0.15s ease;
}
.wilbot-switch::after {
  content: '';
  position: absolute;
  top: 2px;
  left: 2px;
  width: 16px;
  height: 16px;
  border-radius: 999px;
  background: var(--dsw-alias-bg-base);
  transition: transform 0.15s ease;
}
.wilbot-switch[aria-checked='true'] { background: var(--dsw-alias-state-success-primary); }
.wilbot-switch[aria-checked='true']::after { transform: translateX(14px); }

/* 通道卡片的实时状态灯：关着 / 连接中 / 已连上 / 出错 */
.wilbot-dot[data-status='off'] { background: var(--dsw-alias-border-l3); }
.wilbot-dot[data-status='connecting'] { background: var(--dsw-alias-state-warn-primary); }
.wilbot-dot[data-status='online'] { background: var(--dsw-alias-state-success-primary); }
.wilbot-dot[data-status='error'] { background: var(--dsw-alias-state-error-primary); }

/* 通道日志：等宽小字，最多显示最近几行 */
.wilbot-logs {
  margin-top: 4px;
  padding: 6px 8px;
  border-radius: 6px;
  background: var(--dsw-alias-bg-module-platform);
  font-family: var(--dsh-code-font-family, ui-monospace, SFMono-Regular, Menlo, monospace);
  font-size: 11px;
  line-height: 1.6;
  color: var(--dsw-alias-label-tertiary);
  overflow-wrap: anywhere;
}
.wilbot-log-line { display: flex; gap: 6px; }
.wilbot-log-time { flex: 0 0 auto; color: var(--dsw-alias-label-caption); }
/* 最新一条加粗一点：用户扫一眼就知道现在处于哪一步 */
.wilbot-log-line[data-latest='true'] { color: var(--dsw-alias-label-secondary); }
.wilbot-log-line[data-latest='true'] .wilbot-log-time { color: var(--dsw-alias-label-tertiary); font-weight: 600; }
.wilbot-card-actions { display: flex; gap: 6px; margin-top: 2px; }
.wilbot-mini-btn {
  appearance: none;
  padding: 3px 9px;
  border: 1px solid var(--dsw-alias-border-l2);
  border-radius: 6px;
  background: transparent;
  color: var(--dsw-alias-label-secondary);
  font-size: 11px;
  cursor: pointer;
}
.wilbot-mini-btn:hover { background: var(--dsw-alias-interactive-bg-hover); color: var(--dsw-alias-label-primary); }
.wilbot-mini-btn[disabled] { opacity: 0.45; cursor: not-allowed; }

.wilbot-meta { display: grid; grid-template-columns: auto 1fr; gap: 3px 12px; font-size: 12px; color: var(--dsw-alias-label-secondary); }
.wilbot-meta dt { color: var(--dsw-alias-label-tertiary); font-size: 11px; }
.wilbot-meta dd { margin: 0; overflow-wrap: anywhere; }

/* ---------- B 站通道：粘 BV 号 → 视频卡 + 热评 ---------- */
.wilbot-bili { display: flex; flex-direction: column; gap: 10px; margin-top: 10px; }
.wilbot-bili-row { display: flex; gap: 8px; }
.wilbot-bili-input {
  flex: 1 1 auto;
  min-width: 0;
  padding: 7px 10px;
  border: 1px solid var(--dsw-alias-border-l2);
  border-radius: 8px;
  background: var(--dsw-alias-bg-base);
  color: var(--dsw-alias-label-primary);
  font-size: 13px;
  font-family: inherit;
}
.wilbot-bili-input:focus { outline: none; border-color: var(--dsw-alias-state-business-primary); }
.wilbot-bili-go {
  flex: 0 0 auto;
  padding: 7px 14px;
  border: 1px solid var(--dsw-alias-state-business-primary);
  border-radius: 8px;
  background: var(--dsw-alias-state-business-primary);
  color: var(--dsw-alias-label-primary-inverted);
  font-size: 13px;
  cursor: pointer;
}
.wilbot-bili-go[disabled] { opacity: 0.5; cursor: not-allowed; }

/* 视频卡：左边缩略图，右边信息 */
.wilbot-video {
  display: flex;
  gap: 12px;
  padding: 10px;
  border: 1px solid var(--dsw-alias-border-l2);
  border-radius: 10px;
  background: var(--dsw-alias-bg-layer-1);
}
.wilbot-video-pic {
  flex: 0 0 auto;
  width: 128px;
  height: 80px;
  border-radius: 6px;
  object-fit: cover;
  background: var(--dsw-alias-bg-layer-3);
}
.wilbot-video-main { flex: 1 1 auto; min-width: 0; display: flex; flex-direction: column; gap: 3px; }
.wilbot-video-title {
  font-size: 13px;
  font-weight: 600;
  color: var(--dsw-alias-label-primary);
  line-height: 1.4;
  display: -webkit-box;
  -webkit-line-clamp: 2;
  -webkit-box-orient: vertical;
  overflow: hidden;
}
.wilbot-video-sub { font-size: 11px; color: var(--dsw-alias-label-tertiary); }
.wilbot-video-stats { display: flex; flex-wrap: wrap; gap: 10px; font-size: 11px; color: var(--dsw-alias-label-secondary); }
.wilbot-video-stats b { font-weight: 600; color: var(--dsw-alias-label-primary); }
.wilbot-video-actions { display: flex; gap: 6px; margin-top: 2px; }

/* 热评条目 */
.wilbot-cm { display: flex; flex-direction: column; gap: 2px; padding: 7px 9px; border-radius: 8px; background: var(--dsw-alias-bg-module-platform); }
.wilbot-cm-head { display: flex; gap: 6px; align-items: baseline; font-size: 11px; color: var(--dsw-alias-label-tertiary); }
.wilbot-cm-name { color: var(--dsw-alias-label-secondary); font-weight: 600; }
.wilbot-cm-body { font-size: 12px; line-height: 1.55; color: var(--dsw-alias-label-primary); overflow-wrap: anywhere; }

/* ---------- B 档：写操作草稿（必须先点确认才真发） ---------- */
.wilbot-write { display: flex; flex-direction: column; gap: 8px; padding: 10px; border: 1px solid var(--dsw-alias-border-l2); border-radius: 9px; background: var(--dsw-alias-bg-layer-1); }
.wilbot-write-cap { font-size: 11px; color: var(--dsw-alias-label-tertiary); }
.wilbot-write-cap b { color: var(--dsw-alias-state-warn-primary); font-weight: 600; }
.wilbot-write-actions { display: flex; gap: 6px; flex-wrap: wrap; }
.wilbot-write textarea.wilbot-write-input {
  width: 100%; min-height: 56px; max-height: 160px; resize: vertical; box-sizing: border-box;
  padding: 7px 9px; font: inherit; font-size: 12px; line-height: 1.55;
  color: var(--dsw-alias-label-primary); background: var(--dsw-alias-bg-base);
  border: 1px solid var(--dsw-alias-border-l2); border-radius: 7px; outline: none;
}
.wilbot-write textarea.wilbot-write-input:focus { border-color: var(--dsw-alias-state-business-primary); }
/* 草稿预览：故意用「准信 (draft)」的视觉——左边一条虚竖线，让人一眼看出还没发出去 */
.wilbot-draft { display: flex; flex-direction: column; gap: 4px; padding: 8px 10px; border-left: 3px dashed var(--dsw-alias-state-warn-primary); border-radius: 6px; background: var(--dsw-alias-bg-module-platform); }
.wilbot-draft-text { font-size: 12px; line-height: 1.6; white-space: pre-wrap; overflow-wrap: anywhere; color: var(--dsw-alias-label-primary); }
.wilbot-draft-note { font-size: 11px; color: var(--dsw-alias-label-tertiary); }
.wilbot-btn-commit { border-color: var(--dsw-alias-state-warn-primary) !important; color: var(--dsw-alias-state-warn-primary); font-weight: 600; }

/* ---------- B 站值班（主动刷 + 攒草稿） ---------- */
.wilbot-bili-stack { display: flex; flex-direction: column; gap: 10px; }
.wilbot-duty { display: flex; flex-direction: column; gap: 10px; padding: 10px; border: 1px solid var(--dsw-alias-border-l2); border-radius: 9px; background: var(--dsw-alias-bg-layer-1); }
.wilbot-duty-head { display: flex; align-items: center; gap: 8px; }
.wilbot-duty-title { font-size: 12px; font-weight: 600; color: var(--dsw-alias-label-primary); }
.wilbot-duty-stat { font-size: 11px; color: var(--dsw-alias-label-tertiary); }
.wilbot-duty-form { display: grid; grid-template-columns: 78px 1fr; gap: 6px 8px; align-items: center; }
.wilbot-duty-form > label { font-size: 11px; color: var(--dsw-alias-label-tertiary); }
.wilbot-duty-form input[type='text'], .wilbot-duty-form input[type='number'], .wilbot-duty-form select {
  width: 100%; box-sizing: border-box; padding: 5px 7px; font: inherit; font-size: 12px;
  color: var(--dsw-alias-label-primary); background: var(--dsw-alias-bg-base);
  border: 1px solid var(--dsw-alias-border-l2); border-radius: 6px; outline: none;
}
.wilbot-duty-form input:focus, .wilbot-duty-form select:focus { border-color: var(--dsw-alias-state-business-primary); }
/* 时间段：一行 = 开始 → 结束 [×]，外面还能加一段 */
.wilbot-duty-wins { display: flex; flex-direction: column; gap: 5px; align-items: flex-start; }
.wilbot-duty-win { display: flex; gap: 5px; align-items: center; }
.wilbot-duty-form input[type='time'] {
  width: auto; box-sizing: border-box; padding: 4px 6px; font: inherit; font-size: 12px;
  color: var(--dsw-alias-label-primary); background: var(--dsw-alias-bg-base);
  border: 1px solid var(--dsw-alias-border-l2); border-radius: 6px; outline: none;
}
.wilbot-duty-form input[type='time']:focus { border-color: var(--dsw-alias-state-business-primary); }
.wilbot-duty-win-sep { font-size: 11px; color: var(--dsw-alias-label-tertiary); }
.wilbot-duty-note { grid-column: 2; font-size: 10.5px; line-height: 1.45; color: var(--dsw-alias-label-tertiary); }
.wilbot-duty-hint { grid-column: 1 / -1; font-size: 11px; line-height: 1.5; color: var(--dsw-alias-label-tertiary); }
.wilbot-duty-hint b { color: var(--dsw-alias-state-warn-primary); font-weight: 600; }
.wilbot-duty-actions { display: flex; gap: 6px; flex-wrap: wrap; align-items: center; }
.wilbot-duty-list { display: flex; flex-direction: column; gap: 6px; }
.wilbot-report-item { display: flex; flex-direction: column; gap: 2px; }
.wilbot-report { display: flex; flex-direction: column; gap: 3px; padding: 7px 9px; border-radius: 7px; background: var(--dsw-alias-bg-module-platform); }
.wilbot-report-head { display: flex; gap: 6px; align-items: center; font-size: 11px; color: var(--dsw-alias-label-tertiary); }
.wilbot-report-title { font-size: 12px; color: var(--dsw-alias-label-primary); overflow-wrap: anywhere; }
.wilbot-verdict { flex: none; padding: 0 5px; border-radius: 4px; font-size: 10px; line-height: 16px; border: 1px solid var(--dsw-alias-border-l2); color: var(--dsw-alias-label-secondary); }
.wilbot-verdict[data-v='值得看'] { border-color: var(--dsw-alias-state-success-primary); color: var(--dsw-alias-state-success-primary); }
.wilbot-verdict[data-v='不值当'] { border-color: var(--dsw-alias-border-l3); color: var(--dsw-alias-label-tertiary); }
.wilbot-report-why { font-size: 11px; line-height: 1.5; color: var(--dsw-alias-label-secondary); overflow-wrap: anywhere; }
.wilbot-duty-log { max-height: 96px; overflow: auto; font-family: var(--dsh-code-font-family, ui-monospace, monospace); font-size: 11px; line-height: 1.6; }
.wilbot-duty-log-line { display: flex; gap: 6px; color: var(--dsw-alias-label-tertiary); }
.wilbot-duty-log-line span:first-child { flex: none; opacity: 0.7; }

.wilbot-error {
  margin: 0 20px 8px;
  padding: 7px 11px;
  border: 1px solid var(--dsw-alias-state-error-primary);
  border-radius: 8px;
  color: var(--dsw-alias-state-error-primary);
  font-size: 12px;
}
`

    /* ==================================================================== */
    /* 图标（自绘，禁止 require 宿主图标库）                                   */
    /* ==================================================================== */

    function WilbotIcon({ size }) {
      const s = Number(size) || 16
      return h(
        'svg',
        {
          width: s,
          height: s,
          viewBox: '0 0 16 16',
          fill: 'none',
          'aria-hidden': 'true',
          style: { display: 'block' },
        },
        h('path', {
          d: 'M14.2 2.1 1.9 7.1c-.6.3-.6 1.1.1 1.3l3.4 1 .9 3.3c.2.7 1 .8 1.4.2l1.6-2.2 3 2.2c.5.4 1.2.1 1.3-.5l1.5-9.4c.1-.6-.5-1.1-.9-.9Z',
          stroke: 'currentColor',
          strokeWidth: '1.2',
          strokeLinejoin: 'round',
        }),
        h('path', { d: 'M5.4 9.4 12 4.6l-4.4 5.6', stroke: 'currentColor', strokeWidth: '1.2', strokeLinejoin: 'round' }),
      )
    }

    function CloseIcon() {
      return h(
        'svg',
        {
          width: 14,
          height: 14,
          viewBox: '0 0 14 14',
          fill: 'none',
          'aria-hidden': 'true',
          style: { display: 'block' },
        },
        h('path', { d: 'M3.5 3.5 10.5 10.5M10.5 3.5 3.5 10.5', stroke: 'currentColor', strokeWidth: '1.4', strokeLinecap: 'round' }),
      )
    }

    function PanelIcon() {
      return h(
        'svg',
        {
          width: 14,
          height: 14,
          viewBox: '0 0 14 14',
          fill: 'none',
          'aria-hidden': 'true',
          style: { display: 'block' },
        },
        h('rect', { x: 1.5, y: 2.5, width: 11, height: 9, rx: 1.5, stroke: 'currentColor', strokeWidth: '1.2' }),
        h('path', { d: 'M8.5 2.5v9', stroke: 'currentColor', strokeWidth: '1.2' }),
      )
    }

    /* ------------------------------------------------------------------ */
    /* 输入框工具条图标（2026-11-27 用户要求换掉 emoji）                     */
    /*                                                                    */
    /* 原来三个按钮写的是 🖼 📄 😊 三个彩色 emoji：不同系统渲染成不同形状，   */
    /* 跟界面其它自绘线条图标不是一个语汇。前两个换成线条图标（和上面这些   */
    /* 同一个 stroke: currentColor 体系，悬停/禁用自动跟着变色）；第三个表情 */
    /* 用户指定用他那张蓝色小人的脸，是彩色位图，只能内联成 data URL。       */
    /* ------------------------------------------------------------------ */

    // 相框 + 山 + 太阳（15px 下能一眼认出是「图片」，不画细节）
    function ComposerImageIcon() {
      return h(
        'svg',
        {
          width: 15,
          height: 15,
          viewBox: '0 0 16 16',
          fill: 'none',
          'aria-hidden': 'true',
          style: { display: 'block' },
        },
        h('rect', { x: 1.8, y: 2.8, width: 12.4, height: 10.4, rx: 2, stroke: 'currentColor', strokeWidth: '1.5' }),
        h('circle', { cx: 5.6, cy: 6.5, r: 1.15, stroke: 'currentColor', strokeWidth: '1.3' }),
        // 山：从左下往上一道折线，收在右边界里，避免描边溢出被裁
        h('path', {
          d: 'M2.9 11.9 6.3 8.8l2.4 2.1 2-1.8 2.4 2.2',
          stroke: 'currentColor',
          strokeWidth: '1.5',
          strokeLinecap: 'round',
          strokeLinejoin: 'round',
        }),
      )
    }

    // 纸页 + 右上折角 + 三条横线
    function ComposerFileIcon() {
      return h(
        'svg',
        {
          width: 15,
          height: 15,
          viewBox: '0 0 16 16',
          fill: 'none',
          'aria-hidden': 'true',
          style: { display: 'block' },
        },
        h('path', {
          d: 'M9.3 2.2H5.2A1.7 1.7 0 0 0 3.5 3.9v8.2a1.7 1.7 0 0 0 1.7 1.7h5.6a1.7 1.7 0 0 0 1.7-1.7V5.9L9.3 2.2Z',
          stroke: 'currentColor',
          strokeWidth: '1.5',
          strokeLinejoin: 'round',
        }),
        h('path', { d: 'M9.3 2.4v3.5h3.1', stroke: 'currentColor', strokeWidth: '1.5', strokeLinejoin: 'round' }),
        h('path', { d: 'M5.7 8.7h4.6M5.7 11.1h3.1', stroke: 'currentColor', strokeWidth: '1.4', strokeLinecap: 'round' }),
      )
    }

    // 用户那张「吃白饭的蓝色大肥鱼」只截了头部、裁成圆形、缩到 48px、量化到 128 色
    // （原图 480x454 彩色插画，整张缩进 15px 只会是一团蓝，只有脸部还认得出）。
    // 放在代码里内联是为了不走网络、不依赖插件目录可读；2908 字符 base64。
    const EMOJI_FACE_SRC =
      'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAADAAAAAwCAMAAABg3Am1AAABM2lDQ1BJQ0MgUHJvZmlsZQAAeJx9kT1LA0EQhh8PG79A0dIiZRolKqggNol6aKOcERKtLpcPheTuuLuQWNv6I+ysLUVIncJCEKzE3yAWtvG9pLiInC/MzrOzszuzu2DkkIx5aLlRYJn5TKl8nmFMthP6pGsCvt/iEV5X/slL01S1Fjryn7IoUHEdWRUvNUbcjbky4tuYg6JVEN+Js40xroxxJ/IjcT/Od/wg5ndxsdVsO0nfzNbcs1P5kmyZEAuTPBn2OabIgajDFRGXoj1RiE8Tm2vNT9jQWMBTxCMQm1pp0Vb+LyXvefMBu73BYPCUxI568LAF049JLLsDCzPQf/btwB6GJmVGvQ5f9zBXhsUX7bn4WyP5i5S7bg/vaqpnj4Z6r6nzQ1wcVkXr5FhjM+2zfgAKfk3dYblBywAAAYBQTFRFYm6qi5fFG1hnISEwpaCrJCkwJChQYm+nIy1Sl5afYmeSDCA5apqmoqizJypDWF+Ry5qU0tzeur293uPh58K6MzddN0BpmZnMs2907OzsPk2Ae4awf3//M2YAYlpfQUBFWVtxVVVrAP//V2OWAAAA9urlTlmM/Pj1bHaoZ2uV7tbSOkR2/f39REp3MDVU9OPbdHaRUVZyMTtqzcnMJipQYW2ijIiP8LWur6ivdoOza2Zx78rGXGukd3R41dTYk5WnJSY3TEdN2trlrpaVzrOvAwMK+vv7RUyDtrW6hXiLsrrIZFpsiomnPz9/pZelgXh6uMTPmZWYHCNKf39/GBktVFVbRTxIAAB/yrzIqqqq/f39VVWq49viVmOTxqqlzJiUVVVVV2SU2sS8U1uUZnavZ3ap/f3+q4qPAAD/U2GTZm+U2uLmLjRdWmWXJidF+vr69/X3HSE1e4SPBgYxPz8/PEFaCgcj5qynP39/QkdzGx1HWFN/XWN5JR07anmpjmJjSHpxowAAAIB0Uk5TFP8R4vFrxp1omdgaDFwjVf/gGGf/mZsF/ymbcgIF/5tnLQH+AP7+/f7+//4F/vz//f79/v3+/f/+/v3//Pz9//7//v///Gv/+f////8E///9/voC/fj+Av8DxwP/dP//A8b/GGrFm/8BJWz/cZzFJFX//gwE/f//BHH/Dvz0K/+z7vgAAAAE9UlEQVR42nWWZX/bOhSHVRjzLjNYsiwz13Fjh9tQkzKta9eO8d7xHX/1eyTbadpt54Xzs/N/dEBHgPCY6S/gMfnNne2UUpq2p8/8+Rd8WNDHNWhMvgWPE1MmATElFbukgN3+5TzG174IwDj6H4kXOXVKozBmksxNkqTHoFn5HNCxPhdHpE7SbmQ/c2TNd13XkCTOXP8NLxwHdPzPdhjROukymzEGgGwYGiDCy/59fP4ooON/aT2hKak4kuNqch6OLGuaLPG4LuH/xgEdz1EaxoTYL2XXF8PmCUiyIQl7kEeFCn3o1FIvNuchcm1ML2VZSFJwK/OB8niSMO3WHXNeE/pMJYSKUhCXRHmRyJeGIak/dEwj08tKqVQKQCqIQMp93efVRVjXt7bTmKQkhPE1l2cpgX5C6HNp9rN/7do9DkACcbtOIs3QwAwZopgolZQxZf5bvg5BIV3XaZqQuucYGlQeCgRDF3qpyDz/valvIB3foSRO6zYvOQw/Kk4m9MeDKj/GCDzADNQWbabxbIPjAMz5uAt0D/EpSNrTTNay0Y8BcWQczQLhbS+hdVspPh4CjD+MQWjwLyz7vr+CfqKJRyp9VgBaAQQBYxJjhHqxYDNP99EcSUi3PyEXXl1tBAQA2Bahqi0pEjOymNAdb4naFbkAZIdlLgK+3mSlTwmB5SdiYrxOaDtdmy5lIgGEQwfUEuN6W7IjAADZZMa8APYRXXpmK/KoEHJn6AQw1xlgdzwBcCcGfIdkEE0qinxYH6NBWSDUsAewQYdkeqpSr8fsgAWIrNl57/PHfAxVgRQzoh81qKValHhhdaoRwjgBQwSyHAMGlNABkxn0a4ltEpUMa7X1aqvVqnl3ueMALTlcWQDyJq9KJe4zu28znsGwtr5e64VN1Rpwtwpakww3n3yoNNsRMS+FXofFFc/j4VNKVFWdVcMMOCtpxgiQ+3lRPLoUcbF4s9RZbh2xE6JTml00gyYZWdmjBAbNxCNAHdi8FqfQm+VR98w7CQQN3d5KaFHOAlA3GTMg61vo3PLyqJfdNijatdYwD0w92G1AUS1IYbrHOg6E9BH9etIcrUPDI2vV1mreDmpjb2/vcpO/WNZBU41g5d5eQfh0BpTLUuBHS62pWKUWB3Y/7b2emZnZtfLgqA3NeBqje8992ckAxahtNmbBv8VFn36c4dbMAJL2nLOmO4nRAv5e9kWrl8vKepPwgnANbdw9AqhRMzJ/xgtoA9/MtoYAmtHu7IJeAERtZEBRXErjZYQ3EJ7Eb3xX4RtRWTZ7d0VIQnBwGfSv1RFgLz/CN/jeegOfdBa9xe6zoOT01DwibgfNmW/Vw/E/nHx3Q2zGk/hi+wqlDz3YeHvxbJayEFnqaP7Stap5Dm9k2/0WvsBbLO12u1WPWuSYUeo5ZnXVPAGx5AfKCj+AwB5WnsZ0jIBJhle1Ua2avp0fQdmRdVUQixXT9Z1UNLSwpFZzkmFSrfqmeQGfO34o0kVHm9f8ahx5qlgG0apv+q/sxferpnkaP//s2L0ywdeqZgKSDH+Pa0lUNU3f99/7q08u4q3PD/YfHpTLHHArdbLTjgaVHdt3Tb8VhycwfvHFqwM6Bciy+TIUWZjr4ar/1v9wBv7Z+Nrl5Oats+7bp09DQneo8ypqm08evcP4K7cZjP/mhfv46LsnLbjOUHvqzNxVXvQj15//AanRnLAOBkElAAAAAElFTkSuQmCC'

    // 表情按钮：圆形小脸。位图不像线条图标那样能跟 currentColor，所以悬停效果
    // 只靠按钮自己的底色变化（.wilbot-tool:hover）。
    function ComposerEmojiIcon() {
      return h('img', {
        src: EMOJI_FACE_SRC,
        alt: '',
        className: 'wilbot-tool-face',
        'aria-hidden': 'true',
        draggable: false,
      })
    }

    /* ==================================================================== */
    /* 小工具                                                                */
    /* ==================================================================== */

    async function callApi(path, init) {
      const res = await fetch(API + path, {
        headers: { 'content-type': 'application/json' },
        ...init,
      })
      let body = null
      try {
        body = await res.json()
      } catch {}
      if (!res.ok || body?.ok !== true) {
        throw new Error(body?.why || `接口 ${path} 返回 ${res.status}`)
      }
      return body.data
    }

    const postApi = (path, payload) =>
      callApi(path, { method: 'POST', body: JSON.stringify(payload || {}) })

    /** GET 版：/persona、/backup/list 这类只读接口用。 */
    const getApi = (path) => callApi(path, { method: 'GET' })

    /* ---------------- 原生侧栏隐藏名单（用户 2026-12-02 点单） ---------------- */

    /**
     * 把要藏的 session 拼成一段 CSS。
     *
     * 依据（读 app.asar 里的 ui-workspace-client 确认过）：
     *   会话行  `data-row-key="session:<sessionId>"`（SessionNodeItem）
     *   分组行  `data-row-key="workspace:<工作区 key>"`，未分组是空串
     * 所以我们只认 session: 前缀，永远不会误伤分组标题。
     *
     * 为什么用 CSS 而不是去改 DSH：数据层那三条路都走不通（归档会让会话跑不了
     * 模型步；attachSession 要求 cwd 严格等于 workspace.path；改 asar 升级即覆盖）。
     * 这条最温和 —— DSH 哪天改了 DOM，结果是「那几行又冒出来」，不会坏别的东西。
     */
    function buildHideCss(ids) {
      const list = Array.isArray(ids) ? ids : []
      // session id 由 Host 生成，带连字符；这里再收一次口，避免拼出奇怪的属性选择器。
      const safe = list
        .filter((id) => typeof id === 'string' && /^[A-Za-z0-9._:-]{1,120}$/.test(id))
        .map((id) => `[data-row-key="session:${id}"]`)
      if (safe.length === 0) return ''
      return [
        '/* 用户 2026-12-02：wilbot 是更高一层的区域，不该在原生工作区列表里再出现一份。 */',
        `${safe.join(',\n')} { display: none !important; }`,
      ].join('\n')
    }

    /**
     * 当前生效的隐藏名单（Host 侧 `GET /session` 的 `hiddenSessionIds`）。
     * 放模块级而不是组件 state：这份名单只影响一条 <style>，不需要触发重渲染，
     * 每多一个 state 就多一次父组件重渲染 → 子组件重建的风险（2026-11-25 的死循环）。
     */
    let HIDDEN_SESSION_IDS = []

    // 侧栏 DOM 的观察器（用户 2026-12-02）。只用来在侧栏重画后补一次「未分组」的收拾，
    // 不修改 DOM 结构，所以不会招来无限回调。
    let hideObserver = null

    /** 名单变了就重画 CSS，返回实际生效条数（面板自检用）。 */
    function refreshHideCss() {
      return applyHideCss(HIDDEN_SESSION_IDS)
    }

    /** 新建话题后立刻把它加进名单，不用等重新拉 /session。 */
    function rememberHiddenSession(id) {
      if (!id || HIDDEN_SESSION_IDS.includes(id)) return
      HIDDEN_SESSION_IDS = HIDDEN_SESSION_IDS.concat([id])
      syncHiddenRows()
    }

    /** 删掉话题后把它移出名单，否则选择器会一直挂着一个不存在的 id。 */
    function forgetHiddenSession(id) {
      if (!id) return
      const next = HIDDEN_SESSION_IDS.filter((x) => x !== id)
      if (next.length === HIDDEN_SESSION_IDS.length) return
      HIDDEN_SESSION_IDS = next
      syncHiddenRows()
    }

    /**
     * 行藏掉之后，「未分组」那个分组标题会孤零零挂在侧栏上（DSH 是按数据层的
     * stray 分组，它不知道我们把这些行藏了）。用户 2026-12-02 抱怨的就是这一块，
     * 所以这里补一手：未分组底下剩下的会话如果全在名单里，就把分组标题也一起藏掉。
     *
     * 只做「藏」不「删」：一旦名单变了（新建了别的东西），下一次 sweep 会把标题放回来。
     * 用 getAttribute 而不是读计算样式 —— 假的 DOM（冒烟）里没有 getComputedStyle，
     * 而名单是我们自己算的，比问浏览器更确定。
     */
    function sweepUngrouped() {
      if (typeof document === 'undefined' || typeof document.querySelectorAll !== 'function') return false
      let rows
      try {
        rows = Array.prototype.slice.call(document.querySelectorAll('[data-row-key]'))
      } catch {
        return false
      }
      if (!rows.length) return false
      const keyOf = (el) => {
        try {
          return typeof el.getAttribute === 'function' ? String(el.getAttribute('data-row-key') || '') : ''
        } catch {
          return ''
        }
      }
      const hideSet = new Set(HIDDEN_SESSION_IDS)
      let changed = false
      // 双保险：CSS 那条 <style> 已经能把行藏掉，但万一它没生效（样式被后加载的
      // 规则盖掉、或者宿主哪天改成 shadow root），这里再按 DOM 直接把 display 关掉。
      // 两条路都失效的可能性很低，而一旦失效用户看到的就是「怎么没变」。
      for (let i = 0; i < rows.length; i += 1) {
        const k = keyOf(rows[i])
        if (k.indexOf('session:') !== 0) continue
        const id = k.slice('session:'.length)
        if (!hideSet.has(id)) continue
        try {
          if (rows[i].style.display !== 'none') {
            rows[i].style.display = 'none'
            changed = true
          }
        } catch {}
      }
      for (let i = 0; i < rows.length; i += 1) {
        const head = rows[i]
        if (keyOf(head) !== 'workspace:') continue // 未分组 = key 为空串
        // 往下数这个分组的会话行，撞到下一个分组标题就停
        const kids = []
        for (let j = i + 1; j < rows.length; j += 1) {
          const k = keyOf(rows[j])
          if (k.indexOf('session:') !== 0) break
          kids.push(k.slice('session:'.length))
        }
        const allHidden = kids.length > 0 && kids.every((id) => hideSet.has(id))
        try {
          if (allHidden) {
            head.style.display = 'none'
            changed = true
          } else if (head.style.display === 'none') {
            head.style.display = ''
          }
        } catch {}
      }
      return changed
    }

    /** 每次名单或 DOM 变动后：先画 CSS，再收拾「未分组」标题。都吞异常。 */
    function syncHiddenRows() {
      try {
        refreshHideCss()
      } catch {}
      try {
        sweepUngrouped()
      } catch {}
    }

    /**
     * 给面板自检用的状态：名单几条、DOM 里有没有 data-row-key 这种行。
     *
     * 刻意只报这两个数，不去判断「某一行到底藏没藏」——
     * 判断那个要 getComputedStyle，而它在真机上又有层叠/继承的坑，
     * 报错了反而误导。domSeen === 0 就足够说明「选择器对不上」了。
     */
    function hideStats() {
      let domSeen = 0
      try {
        if (typeof document !== 'undefined' && typeof document.querySelectorAll === 'function') {
          domSeen = document.querySelectorAll('[data-row-key]').length
        }
      } catch {}
      return { ids: HIDDEN_SESSION_IDS.length, domSeen }
    }

    /**
     * 盯住侧栏，DSH 自己重画（展开/折叠/新建）之后补一次收拾。
     *
     * 独立成函数是因为有两个入口：插件 apply 时（用户可能压根不进 wilbot 页）
     * 和 WilbotPage 挂载时（那时才拿到权威名单）。
     */
    function ensureHideObserver() {
      if (hideObserver) return
      if (typeof document === 'undefined' || typeof MutationObserver !== 'function') return
      if (!document.body) return
      try {
        // 观察整棵 body 而不是「侧栏容器」：侧栏很容易被 DSH 整个换掉（切分组、
        // 展开折叠、换了工作区），容器一换，挂在旧容器上的观察器就永远收不到消息，
        // 而这正是「过一会儿又冒出来」的来源。整棵 body 广一点，但这回调很轻
        // （只扫一遍带 data-row-key 的行），而且被下面的节流兜住。
        hideObserver = new MutationObserver(() => {
          try {
            scheduleSync()
          } catch {}
        })
        hideObserver.observe(document.body, { childList: true, subtree: true })
      } catch {}
    }

    // 节流：DOM 抖动很密，一帧最多补一次，避免观察器回调里再触发自己。
    let syncPending = false
    function scheduleSync() {
      if (syncPending) return
      syncPending = true
      const run = () => {
        syncPending = false
        try {
          syncHiddenRows()
        } catch {}
      }
      try {
        if (typeof requestAnimationFrame === 'function') requestAnimationFrame(run)
        else {
          const tick = (typeof window !== 'undefined' && window.setTimeout) || setTimeout
          tick(run, 60)
        }
      } catch {
        run()
      }
    }

    /**
     * 从 Host 拉权威名单并落地。
     *
     * 2026-12-02 修：原来只在 WilbotPage 挂载时拉，于是「刷新后没进 wilbot 页」就等于
     * 名单永远是空的 —— 用户报「怎么没变」就是这个。侧栏那几行和 wilbot 页有没有打开
     * 毫无关系，所以 apply 阶段就得自己拉一次。
     */
    async function loadHiddenSessions() {
      try {
        const saved = await callApi('/session')
        if (!saved || !Array.isArray(saved.hiddenSessionIds)) return false
        HIDDEN_SESSION_IDS = saved.hiddenSessionIds.slice()
        syncHiddenRows()
        ensureHideObserver()
        return true
      } catch {
        return false
      }
    }

    function applyHideCss(ids) {
      const text = buildHideCss(ids)
      if (typeof document === 'undefined') return 0
      let style =
        typeof document.querySelector === 'function'
          ? document.querySelector(`style[data-plugin-css="${HIDE_CSS_TAG}"]`)
          : null
      if (!text) {
        if (style) style.remove()
        return 0
      }
      if (!style) {
        style = document.createElement('style')
        style.setAttribute('data-plugin-css', HIDE_CSS_TAG)
        if (document.head) document.head.appendChild(style)
      }
      style.textContent = text
      return String(text).split('[data-row-key=').length - 1
    }

    function pad2(n) {
      return String(n).padStart(2, '0')
    }

    function formatClock(ms) {
      const d = new Date(Number(ms) || Date.now())
      return `${pad2(d.getHours())}:${pad2(d.getMinutes())}`
    }

    /**
     * 日期分隔用的 key / 文案（2026-11-13 A 档）。
     * key 只用来判「换天了没有」，文案给人看：
     *   今天 / 昨天 / 今年内 `M月D日 周三` / 跨年 `2025年12月31日 周三`。
     */
    function messageDayKey(ms) {
      const d = new Date(Number(ms) || 0)
      if (!Number(ms)) return ''
      return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`
    }

    function dayLabelOf(ms) {
      const v = Number(ms) || Date.now()
      const d = new Date(v)
      const now = new Date()
      const week = ['周日', '周一', '周二', '周三', '周四', '周五', '周六'][d.getDay()]
      const yest = new Date(now.getFullYear(), now.getMonth(), now.getDate() - 1)
      if (messageDayKey(v) === messageDayKey(now.getTime())) return '今天'
      if (messageDayKey(v) === messageDayKey(yest.getTime())) return '昨天'
      if (d.getFullYear() === now.getFullYear()) return `${d.getMonth() + 1}月${d.getDate()}日 ${week}`
      return `${d.getFullYear()}年${d.getMonth() + 1}月${d.getDate()}日 ${week}`
    }

    /**
     * 通道日志的时间戳：给「刚才 / N 分钟前 / N 小时前」，超过一天才退回时钟。
     *
     * 为什么不用纯 HH:MM：用户会把两小时前的旧报错看成「现在的状态」
     * （2026-11-11 实测：22:43 的连接失败日志，在 22:44 已经连上之后仍被当成故障）。
     */
    function formatAgo(ms) {
      const v = Number(ms) || 0
      if (!v) return ''
      const diff = Date.now() - v
      if (diff < 0) return formatClock(v)
      const min = Math.floor(diff / 60000)
      if (min < 1) return '刚刚'
      if (min < 60) return `${min} 分钟前`
      const hour = Math.floor(min / 60)
      if (hour < 24) return `${hour} 小时前`
      return `${new Date(v).getMonth() + 1}/${new Date(v).getDate()}`
    }

    function formatDay(ms) {
      const v = Number(ms) || 0
      if (!v) return ''
      const d = new Date(v)
      const now = new Date()
      if (d.toDateString() === now.toDateString()) return formatClock(v)
      return `${d.getMonth() + 1}/${d.getDate()}`
    }

    function formatSize(bytes) {
      const n = Number(bytes) || 0
      if (n < 1024) return `${n} B`
      if (n < 1024 * 1024) return `${(n / 1024).toFixed(0)} KB`
      return `${(n / 1024 / 1024).toFixed(1)} MB`
    }

    /** 积分显示：四位以上加千分位，小数最多两位（和官方面板一致）。 */
    function formatCredits(value) {
      const n = Number(value)
      if (!Number.isFinite(n)) return '—'
      const fixed = Math.abs(n) >= 100 ? n.toFixed(0) : n.toFixed(2)
      const [int, dec] = fixed.split('.')
      const grouped = int.replace(/\B(?=(\d{3})+(?!\d))/g, ',')
      return dec ? `${grouped}.${dec}` : grouped
    }

    /** 积分悬停说明：总额 + 最近到期 + 签到状态，全部来自插件自己的 usage 文档。 */
    function creditsTitle(credits, checkin) {
      const parts = []
      if (credits.accountName) parts.push(credits.accountName)
      parts.push(`WorkBuddy 积分合计 ${formatCredits(credits.total)}`)
      if (credits.nearestExpiryMs) {
        parts.push(`最近到期 ${new Date(Number(credits.nearestExpiryMs)).toLocaleDateString()}`)
      }
      if (checkin) {
        if (checkin.todayCheckedIn) {
          parts.push(`今日已签到${checkin.streakDays ? `，连续 ${checkin.streakDays} 天` : ''}`)
        } else {
          parts.push('今日还未签到')
        }
      }
      return parts.join(' · ')
    }

    /** 从官方 workbuddy 插件的两个接口里取积分；插件没装/未登录就返回 null。
     *
     *  该路由自带回环守卫（Host 必须匹配监听地址、Origin 缺省或同机），
     *  面板是本地同源 fetch，天然满足；拿不到就当没有，不报错也不占位。 */
    const CREDITS_API = '/plugins/dsh-connect-workbuddy/usage'

    async function fetchCredits() {
      try {
        const res = await fetch(CREDITS_API, { headers: { accept: 'application/json' } })
        if (!res || !res.ok) return null
        const body = await res.json()
        if (!body || typeof body !== 'object') return null
        if (body.status && body.status !== 'signed-in') return null
        const credits = body.credits
        if (!credits || credits.total === undefined) return null
        return {
          total: credits.total,
          nearestExpiryMs: credits.nearestExpiryMs,
          checkin: body.checkin || null,
          accountName: body.accountName || '',
        }
      } catch {
        return null
      }
    }

    function makeRequestId() {
      try {
        if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
          return crypto.randomUUID()
        }
      } catch {}
      return `wilbot-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`
    }

    function clientTimeZone() {
      try {
        const tz = new Intl.DateTimeFormat().resolvedOptions().timeZone
        return typeof tz === 'string' && tz ? tz : undefined
      } catch {
        return undefined
      }
    }

    /** RPC 返回 `{ok, value|error}`，转成值或抛错。 */
    function unwrap(result, fallback) {
      if (result && result.ok === true) return result.value
      const err = result && result.error
      const why = err ? `${err.code || 'error'}: ${err.message || ''}` : fallback
      throw new Error(why)
    }

    /* ==================================================================== */
    /* 消息渲染                                                              */
    /* ==================================================================== */

    /* ---- 附件（2026-11-15 用户要「像 QQ 一样」能发图片和文件） ----
       两条来源：
       ① 自己刚发的图：本地 FileReader 读出来的 dataUrl，直接当预览，不重复拉；
       ② 历史消息里的图：日志里只存 `{attachment:{attachmentId, mediaType, ...}}`，
          像素要靠 `remote.session.attachment()` 换 base64 回来。
       拉过的按 `sessionId:attachmentId` 缓存 —— 滚动、重渲染、跨话题切回来都不再重复拉。 */
    const attachmentSrcCache = new Map()

    // 官方只认这四种图片（与 Host 的 imageUploadValue 校验一致），
    // 其余格式（bmp/tiff…）按普通文件发，别硬塞进 uploadImage 里等它报错。
    const IMAGE_MEDIA_TYPES = ['image/png', 'image/jpeg', 'image/webp', 'image/gif']

    function formatBytes(bytes) {
      const n = Number(bytes)
      if (!Number.isFinite(n) || n <= 0) return ''
      if (n < 1024) return `${n} B`
      if (n < 1024 * 1024) return `${(n / 1024).toFixed(n < 10 * 1024 ? 1 : 0)} KB`
      return `${(n / 1024 / 1024).toFixed(1)} MB`
    }

    function readFileAsDataUrl(file) {
      return new Promise((resolve, reject) => {
        try {
          const reader = new FileReader()
          reader.onload = () => resolve(String(reader.result || ''))
          reader.onerror = () => reject(reader.error || new Error('读不出这个文件'))
          reader.readAsDataURL(file)
        } catch (e) {
          reject(e)
        }
      })
    }

    /* 背景图上传前先缩一遍（用户 2026-11-30：手机也要显示背景，性能让我自己看着办）。
       原图 4000x3000 存成 8MB 塞进 state，每次打开页面浏览器都要解码一整张大图，
       手机上是真会卡。这里把长边压到 2000px、转 webp 0.86，通常 8MB → 300~800KB，
       屏上看不出差别（背景是 cover 铺满，本来就要裁）。
       任何一步拿不到能力（老浏览器 / 冒烟里的假环境）就原样返回，绝不因为优化把上传弄挂。 */
    const BACKDROP_SHRINK_MAX_EDGE = 2000
    const BACKDROP_SHRINK_SKIP_BYTES = 700 * 1024

    function shrinkBackdropImage(file) {
      const readRaw = () => readFileAsDataUrl(file)
      try {
        // GIF 不碰：canvas 只能留下一帧，动图会被我压成静止图。
        if (String(file.type || '') === 'image/gif') return readRaw()
        const canCanvas =
          typeof document !== 'undefined' &&
          typeof document.createElement === 'function' &&
          typeof Image === 'function'
        if (!canCanvas) return readRaw()
        // 已经又小又窄的就不重编码了：重编码只会更糊，省不下什么
        const alreadySmall = Number(file.size || 0) <= BACKDROP_SHRINK_SKIP_BYTES
        return new Promise((resolve) => {
          const url = typeof URL !== 'undefined' && URL.createObjectURL ? URL.createObjectURL(file) : ''
          if (!url) return resolve(readRaw())
          const done = (out) => {
            try { URL.revokeObjectURL(url) } catch {}
            resolve(out || readRaw())
          }
          const img = new Image()
          img.onload = () => {
            try {
              const w = img.naturalWidth || img.width || 0
              const h = img.naturalHeight || img.height || 0
              const maxEdge = Math.max(w, h)
              if (!(maxEdge > 0)) return done(null)
              const scale = Math.min(1, BACKDROP_SHRINK_MAX_EDGE / maxEdge)
              const keepOriginal = scale >= 1 && alreadySmall
              if (keepOriginal) return done(null)
              const tw = Math.max(1, Math.round(w * scale))
              const th = Math.max(1, Math.round(h * scale))
              const canvas = document.createElement('canvas')
              if (!canvas || typeof canvas.getContext !== 'function') return done(null)
              canvas.width = tw
              canvas.height = th
              const g = canvas.getContext('2d')
              if (!g || typeof g.drawImage !== 'function') return done(null)
              g.drawImage(img, 0, 0, tw, th)
              let out = ''
              try { out = String(canvas.toDataURL('image/webp', 0.86) || '') } catch {}
              if (!out || out.indexOf('data:image/webp') !== 0) {
                try { out = String(canvas.toDataURL('image/jpeg', 0.88) || '') } catch { out = '' }
              }
              // 缩完反而更大就还是用原图（小图重编码会变大）。
              // 原图转成 base64 大约膨胀 4/3，拿这个当基准比。
              const rawApprox = Math.round(Number(file.size || 0) * 1.37)
              if (!out || (rawApprox > 0 && out.length >= rawApprox * 1.1)) return done(null)
              done(out)
            } catch {
              done(null)
            }
          }
          img.onerror = () => done(null)
          img.src = url
        })
      } catch {
        return readRaw()
      }
    }

    /** 一条附件长什么样：图片按图渲染（要异步换 base64），普通文件按筹码渲染。 */
    function AttachmentView({ remote, sessionId, item, onZoom }) {
      const [src, setSrc] = useState('')
      const [failed, setFailed] = useState('')

      const attachment = (item && item.attachment) || {}
      const isImage = !!(item && item.kind === 'image')
      const name = attachment.name || (item && item.name) || (isImage ? '图片' : '文件')
      const mediaType = attachment.mediaType || ''
      const bytes = Number(attachment.bytes || (item && item.bytes) || 0)
      const attachmentId = attachment.attachmentId || ''
      const localPreview = (item && item.previewUrl) || ''

      useEffect(() => {
        if (!isImage) return undefined
        if (localPreview) {
          setSrc(localPreview)
          return undefined
        }
        if (!attachmentId) {
          setFailed('这条附件缺标识，读不出来')
          return undefined
        }
        const key = `${sessionId}:${attachmentId}`
        const cached = attachmentSrcCache.get(key)
        if (cached) {
          setSrc(cached)
          return undefined
        }
        if (!remote || typeof remote.attachment !== 'function') {
          setFailed('当前客户端读不到图片')
          return undefined
        }
        let cancelled = false
        void (async () => {
          try {
            const result = await remote.attachment({ sessionId, attachment })
            if (cancelled) return
            if (result && result.ok === false) {
              setFailed((result.error && result.error.message) || '读不到这张图')
              return
            }
            const data = result && result.value ? result.value.data : ''
            if (!data) {
              setFailed('这张图读不出来')
              return
            }
            const url = `data:${mediaType || 'image/png'};base64,${data}`
            attachmentSrcCache.set(key, url)
            setSrc(url)
          } catch (e) {
            if (!cancelled) setFailed(String((e && e.message) || e))
          }
        })()
        return () => {
          cancelled = true
        }
      }, [remote, sessionId, attachmentId, mediaType, isImage, localPreview])

      if (!isImage) {
        return h(
          'div',
          { className: 'wilbot-att-file', title: name },
          h('span', { className: 'wilbot-att-icon' }, '📄'),
          h('span', { className: 'wilbot-att-name' }, name),
          bytes ? h('span', { className: 'wilbot-att-size' }, formatBytes(bytes)) : null,
        )
      }

      if (failed) {
        return h(
          'div',
          { className: 'wilbot-att-file', title: failed },
          h('span', { className: 'wilbot-att-icon' }, '🖼'),
          h('span', { className: 'wilbot-att-name' }, name),
          h('span', { className: 'wilbot-att-size' }, '读不出来'),
        )
      }

      if (!src) {
        return h(
          'div',
          { className: 'wilbot-att-loading' },
          h('span', null, name),
          h('span', null, '读取中…'),
        )
      }

      return h('img', {
        className: 'wilbot-att-img',
        src,
        alt: name,
        title: name,
        draggable: 'false',
        onClick: () => {
          if (typeof onZoom === 'function') onZoom({ src, name })
        },
      })
    }

    /** 把一条 SessionWireEvent 变成界面要的 {key, role, text, tools, time, files}。 */
    function eventToMessage(event) {
      const seq = Number(event?.seq) || 0
      const time = Number(event?.time) || Date.now()
      const data = event?.data || {}

      if (event?.type === 'user/message') {
        const parts = []
        const files = []
        for (const block of Array.isArray(data.content) ? data.content : []) {
          if (!block) continue
          if (block.type === 'text' && typeof block.text === 'string') parts.push(block.text)
          // 附件块：图片和文件在日志里是同一种形状，只有 type 字段不同，
          // 都带一个 `attachment` 对象（attachmentId / mediaType / bytes / name）。
          else if ((block.type === 'image' || block.type === 'file') && block.attachment) {
            files.push({ kind: block.type, attachment: block.attachment })
          }
        }
        const text = parts.join('\n').trim()
        // 纯图片（没打字）也是一条真消息，不能再当成空消息丢掉。
        if (!text && files.length === 0) return null
        // 凡是不是「用户亲手打的」消息，一律不进聊天流。
        //
        // 2026-11-14 用户截图问「为什么这个还在显示」：他看到一条标着
        // 「工作台近况（自动附带）」的气泡，内容是 meow-memory 的《长期记忆》。
        // 根因是这一行原来把所有 source.kind !== 'user' 的消息都当成 system 角色渲染，
        // 而标题写死成「工作台近况」—— 于是记忆注入、时间上下文、skill 目录、
        // agent 指令全都被套上这个错标题显示出来了。
        // 实测本机所有会话里 user/message 的来源分布：user 661 / plugin:meow-memory 468 /
        // time-context 449 / runtime-context 154 / tool-jobs 55 / agent-instructions 40 /
        // model-selection 35 / skill-catalog 34 / repeat-tool-reminder 2 / dsh-bili-watch 1
        // —— 非 user 的全是注入，没有一条是用户自己说的话，所以直接丢掉不影响任何真实对话。
        const kind = data.source?.kind
        if (kind && kind !== 'user') return null
        return { key: `u${seq}`, role: 'user', text, tools: [], time, files }
      }

      if (event?.type === 'assistant/message') {
        const content = Array.isArray(data?.message?.content) ? data.message.content : []
        const parts = []
        const tools = []
        for (const block of content) {
          if (!block) continue
          if (block.type === 'text' && typeof block.text === 'string') parts.push(block.text)
          else if (block.type === 'tool-call' && block.name) tools.push(String(block.name))
        }
        const text = parts.join('\n').trim()
        if (!text && tools.length === 0) return null
        return { key: `a${seq}`, role: 'assistant', text, tools, time }
      }

      return null
    }

    function appendMessages(list, items) {
      if (!items.length) return list
      const seen = new Set(list.map((m) => m.key))
      const add = []
      for (const item of items) {
        if (!item || seen.has(item.key)) continue
        seen.add(item.key)
        add.push(item)
      }
      return add.length ? list.concat(add) : list
    }

    /**
     * 「这条回复里我调过什么工具」。
     *
     * 2026-11-14 用户吐槽「每次回答下面挂十几条胶囊」→ 默认收成一行摘要，
     * 点一下才展开明细（A 档）。只调了一个工具时不折叠 —— 那本来就只是一条。
     */
    function ToolChips({ tools }) {
      const [open, setOpen] = useState(false)
      if (!Array.isArray(tools) || tools.length === 0) return null
      // 去重后按次数排序：用户关心的是「调了哪些」，重复的用 ×N 表达更省地方。
      const counts = new Map()
      for (const name of tools) counts.set(name, (counts.get(name) || 0) + 1)
      const entries = [...counts.entries()]
      if (entries.length === 1) {
        const [name, n] = entries[0]
        return h(
          'div',
          { className: 'wilbot-msg-tools' },
          h('span', { className: 'wilbot-chip' }, n > 1 ? `⚙ ${name} ×${n}` : `⚙ ${name}`),
        )
      }
      const toggle = h(
        'button',
        {
          type: 'button',
          className: 'wilbot-chip wilbot-chip-toggle',
          'data-open': open ? 'true' : 'false',
          'aria-expanded': open ? 'true' : 'false',
          title: open ? '收起工具明细' : '展开看调了哪些工具',
          onClick: () => setOpen((v) => !v),
        },
        `⚙ ${tools.length} 次工具`,
        h('span', { className: 'wilbot-chip-caret' }, open ? '▴' : '▾'),
      )
      if (!open) return h('div', { className: 'wilbot-msg-tools' }, toggle)
      return h(
        'div',
        { className: 'wilbot-msg-tools' },
        toggle,
        entries.map(([name, n], i) =>
          h('span', { key: `${name}-${i}`, className: 'wilbot-chip' }, n > 1 ? `⚙ ${name} ×${n}` : `⚙ ${name}`),
        ),
      )
    }

    /* ==================================================================== */
    /* 头像（用户 2026-11-15 点单：像 QQ/微信那样，只在消息旁）              */
    /* ==================================================================== */

    /**
     * 自动生成头像的配色。同一个名字永远得到同一种颜色（按字符码求和取模），
     * 这样不认识的名字也不会每次刷新换一个颜色。
     */
    const AVATAR_PALETTE = [
      ['#5B8DEF', '#3D6FD9'], // 蓝
      ['#F0913E', '#D9722A'], // 橙
      ['#54B98A', '#379A6B'], // 绿
      ['#B57BE0', '#9655C6'], // 紫
      ['#E0668C', '#C24771'], // 粉
      ['#4FA8B8', '#368694'], // 青
      ['#D4A72C', '#B08A1A'], // 金
      ['#7B8FA6', '#5C7189'], // 灰蓝
    ]

    /** 取名字的「首字」：中文取第一个字，英文取首字母，emoji/其它取第一个字符。 */
    function avatarInitial(name) {
      const s = String(name || '').trim()
      if (!s) return '?'
      // 去掉常见的前缀/空白/符号，避免头像上出现一个标点
      const cleaned = s.replace(/^[\s@#$·•\-_*]+/, '')
      const ch = (cleaned || s).slice(0, 1)
      return ch || '?'
    }

    /** 按名字挑一组渐变色 —— 同名恒同色。 */
    function avatarColors(name) {
      const s = String(name || '')
      let sum = 0
      for (let i = 0; i < s.length; i++) sum = (sum + s.charCodeAt(i) * (i + 1)) % 100003
      return AVATAR_PALETTE[sum % AVATAR_PALETTE.length]
    }

    /**
     * 一个头像。
     *
     * @param kind    'user' | 'assistant'
     * @param meta    `{ mime, updatedAt }` 或 null —— null 表示没自定义图，走自动生成
     * @param name    自动生成时取首字 + 定色用的名字
     * @param size    像素（默认 34）
     *
     * 自定义图用 <img> 直连 `/avatar/raw?kind=...&v=updatedAt`：
     *   · `v` 让换图后 URL 变，浏览器不会拿缓存里的旧图；
     *   · 走 <img> 而不是 background-image，是为了 alt/加载失败时能退回自动生成。
     */
    function Avatar({ kind, meta, name, size, onZoom }) {
      const px = Number(size) || 34
      const box = { width: `${px}px`, height: `${px}px` }
      const [c1, c2] = avatarColors(name)

      /*
       * 点击放大（用户 2026-11-15 点单：「可以点击头像图片放大查看」）。
       *
       * 只加 onClick，不包一层 <button>：按钮自带 padding/border/outline，
       * 塞进 34px 的圆里会把图挤小，而且消息流里几十个按钮对键盘遍历也是噪音。
       * 这里用 role="button" + tabIndex 保住「键盘也能开」，视觉上只多一个 cursor。
       */
      const zoomable = typeof onZoom === 'function'
      const zoomProps = zoomable
        ? {
            onClick: (e) => {
              // 点头像不该把外面那一层的动作带出来（消息、侧栏行都可能挂 onClick）
              if (e && typeof e.stopPropagation === 'function') e.stopPropagation()
              onZoom({ kind, name: name || kind, meta: meta || null })
            },
            onKeyDown: (e) => {
              if (e && (e.key === 'Enter' || e.key === ' ')) {
                if (typeof e.preventDefault === 'function') e.preventDefault()
                onZoom({ kind, name: name || kind, meta: meta || null })
              }
            },
            role: 'button',
            tabIndex: 0,
            title: '点击放大',
          }
        : null

      if (meta && meta.updatedAt) {
        return h(
          'div',
          {
            className: 'wilbot-avatar',
            'data-kind': kind,
            'data-zoomable': zoomable ? 'true' : 'false',
            style: box,
            ...zoomProps,
          },
          h('img', {
            className: 'wilbot-avatar-img',
            src: `${API}/avatar/raw?kind=${encodeURIComponent(kind)}&v=${meta.updatedAt}`,
            alt: name || kind,
            draggable: 'false',
          }),
        )
      }

      // 自动生成：圆底 + 斜向渐变 + 首字。不用 SVG，纯 CSS 就行，
      // 而且字号能跟 size 联动（0.42 倍看起来最平衡）。
      return h(
        'div',
        {
          className: 'wilbot-avatar wilbot-avatar-auto',
          'data-kind': kind,
          'data-zoomable': zoomable ? 'true' : 'false',
          style: { ...box, background: `linear-gradient(135deg, ${c1}, ${c2})` },
          title: name || '',
          ...zoomProps,
        },
        h('span', { className: 'wilbot-avatar-initial', style: { fontSize: `${Math.round(px * 0.42)}px` } }, avatarInitial(name)),
      )
    }

    /**
     * 放大看头像（用户 2026-11-15 点单：「可以点击头像图片放大查看」）。
     *
     * 为什么自动生成的头像不放大首字：那张「图」本来就不存在，把一个字母放到
     * 半屏大只会像个 bug。这里直接说清楚「还没有自定义图片」，比放一个巨大的字有用。
     *
     * 关闭方式三条都支持：点任意处、按 Esc、点右上角的 ×。
     */
    /**
     * 放大看一张图。
     *
     * 2026-11-15 用户先点单「点头像放大查看」，随后又要「图片发出去能看大图」，
     * 两件事共用这个弹层，只是数据源不同：
     *   · 头像：`{kind, name, meta}`，像素走 /avatar/raw；
     *   · 聊天里的图：`{src, name}`，像素已经是 data URL（或本地预览），直接用。
     * `zoom.src` 存在就按普通图片渲染，不再去猜 kind。
     */
    function AvatarZoom({ zoom, onClose }) {
      const open = !!zoom
      useEffect(() => {
        if (!open) return undefined
        const onKey = (e) => {
          if (e && e.key === 'Escape') onClose()
        }
        document.addEventListener('keydown', onKey)
        return () => document.removeEventListener('keydown', onKey)
      }, [open, onClose])

      if (!open) return null
      const isSrc = typeof zoom.src === 'string' && zoom.src !== ''
      const custom = isSrc || !!(zoom.meta && zoom.meta.updatedAt)
      const label = zoom.name || zoom.kind || '图片'
      // 注意：这行是「无论如何都求值」的，所以必须先把 meta 判掉。
      // 2026-11-15 踩过：自动生成的头像 meta 是 null，走到这里就
      // `Cannot read properties of null (reading 'updatedAt')`，
      // 连 auto 分支都渲染不出来（冒烟里正是这条挂了）。
      const src = isSrc
        ? zoom.src
        : zoom.meta
          ? `${API}/avatar/raw?kind=${encodeURIComponent(zoom.kind)}&v=${zoom.meta.updatedAt}`
          : ''
      return h(
        'div',
        {
          className: 'wilbot-zoom',
          role: 'dialog',
          'aria-modal': 'true',
          'aria-label': isSrc ? `${label} 的大图` : `${label} 的头像`,
          onClick: onClose,
        },
        h(
          'div',
          { className: 'wilbot-zoom-inner' },
          custom
            ? h('img', {
                className: 'wilbot-zoom-img',
                src,
                alt: label,
                draggable: 'false',
              })
            : h(
                'div',
                { className: 'wilbot-zoom-empty' },
                h(Avatar, { kind: zoom.kind, meta: null, name: label, size: 96 }),
                h('div', { className: 'wilbot-zoom-tip' }, '这是自动生成的头像，还没换过图片'),
              ),
          h('div', { className: 'wilbot-zoom-name' }, label),
          h(
            'button',
            {
              type: 'button',
              className: 'wilbot-zoom-close',
              'aria-label': '关闭',
              onClick: (e) => {
                if (e && typeof e.stopPropagation === 'function') e.stopPropagation()
                onClose()
              },
            },
            '×',
          ),
        ),
      )
    }

    function MessageRow({ message, lead, avatars, peerName, onZoom, remote, sessionId, onImage }) {
      if (!message) return null
      // lead：'first' = 换人了/跨天了，正常间距；'same' = 上面那条跟自己同一个人说，
      // 间距收窄、并且不重复显示时间（2026-11-13 A 档）。
      const leadAttr = lead === 'same' ? 'same' : 'first'
      const isUser = message.role === 'user'
      const kind = isUser ? 'user' : 'assistant'
      // 同一个人连续说话时，头像只在第一条显示，后面留一个等宽占位 ——
      // 不然气泡会因为少了头像而整体往内挪，看起来一跳一跳的。
      const showAvatar = leadAttr !== 'same'
      const files = Array.isArray(message.files) ? message.files : []
      return h(
        'div',
        { className: 'wilbot-msg', 'data-role': message.role, 'data-lead': leadAttr },
        h(
          'div',
          { className: 'wilbot-msg-line' },
          h(
            'div',
            { className: 'wilbot-msg-side' },
            showAvatar
              ? h(Avatar, {
                  kind,
                  meta: avatars ? avatars[kind] : null,
                  name: isUser ? '我' : peerName || 'wilbot',
                  size: 34,
                  onZoom,
                })
              : null,
          ),
          h(
            'div',
            { className: 'wilbot-msg-body' },
            message.tools && message.tools.length
              ? h('div', { className: 'wilbot-msg-head' }, h(ToolChips, { tools: message.tools }))
              : null,
            // 附件放在气泡外面（图片本身有圆角，再套一层气泡会多一圈边框）。
            files.length
              ? h(
                  'div',
                  { className: 'wilbot-atts' },
                  files.map((item, i) =>
                    h(AttachmentView, {
                      key: `${message.key}-att-${i}`,
                      remote,
                      sessionId,
                      item,
                      onZoom: onImage,
                    }),
                  ),
                )
              : null,
            message.text ? h('div', { className: 'wilbot-bubble' }, message.text) : null,
            h('div', { className: 'wilbot-msg-time' }, formatClock(message.time)),
          ),
        ),
      )
    }

    /**
     * 同一回合里连续的 assistant 消息合并成一条。
     *
     * 2026-11-14 用户第二次说「怎么还有这么长」。上一版只把**单条消息里**的多个工具折叠了，
     * 但真正长的地方不是这个：一个回合里 `assistant/message` 有几十条——模型每走一步吐一条，
     * 大多只带一个工具、正文是空的，界面上就成了几十行「⚙ glob」「⚙ pwsh」。
     *
     * 合并规则：连续两条都是 assistant、且同一天 → 并成一条（正文空行相接、工具累加、
     * 时间取最后一条）。一个回合因此只剩一条气泡 + 一颗「⚙ N 次工具」。
     * 遇到 user 消息就断开，所以不会把两个回合粘一起。
     */
    function mergeAssistantSteps(messages) {
      const out = []
      for (const m of messages) {
        if (!m) continue
        const prev = out[out.length - 1]
        const sameTurn =
          prev &&
          prev.role === 'assistant' &&
          m.role === 'assistant' &&
          messageDayKey(prev.time) === messageDayKey(m.time)
        if (!sameTurn) {
          out.push(m)
          continue
        }
        const texts = [prev.text, m.text].filter(Boolean)
        out[out.length - 1] = {
          ...prev,
          text: texts.join('\n\n'),
          tools: (prev.tools || []).concat(m.tools || []),
          time: m.time || prev.time,
        }
      }
      return out
    }

    /**
     * 消息列表 → 带「日期分隔 + 连续合并」的渲染节点。
     *
     * 两件事都在渲染层做，不动 messages 数据：
     * 1. 每天的第一条前面插一个 .wilbot-day（跨天的对话原来完全看不出断点）。
     * 2. 给每条算出 data-lead：跟上一条同 role 且同一天 → 'same'，否则 'first'。
     *
     * 合并 assistant 分步消息在 mergeAssistantSteps 里，先做。
     *
     * system（历史遗留角色）：现在 eventToMessage 已经不再产出它了——
     * 注入消息整条丢弃（2026-11-14）。这里保留判断只为兼容旧数据不炸。
     */
    function buildMessageNodes(messages, avatars, peerName, onZoom, remote, sessionId, onImage) {
      const nodes = []
      let lastKey = ''
      let lastRole = ''
      const merged = mergeAssistantSteps(messages)
      for (let i = 0; i < merged.length; i++) {
        const m = merged[i]
        if (!m) continue
        const dayKey = messageDayKey(m.time)
        if (dayKey && dayKey !== lastKey) {
          nodes.push(h('div', { className: 'wilbot-day', key: `day-${dayKey}` }, h('span', null, dayLabelOf(m.time))))
          lastKey = dayKey
          lastRole = '' // 换天了，重新开始算连续
        }
        const same = m.role !== 'system' && m.role === lastRole
        // avatars / peerName 一路透传到 MessageRow —— 头像要跟着每条消息画
        // （2026-11-15 用户点单：像 QQ/微信那样只加在消息旁）。
        // remote / sessionId 是给附件用的：历史图片要靠 remote.attachment() 换回像素。
        nodes.push(
          h(MessageRow, {
            key: m.key,
            message: m,
            lead: same ? 'same' : 'first',
            avatars,
            peerName,
            onZoom,
            remote,
            sessionId,
            onImage,
          }),
        )
        lastRole = m.role
      }
      return nodes
    }

    /* ==================================================================== */
    /* 模型 + 推理等级选择器                                                  */
    /* ==================================================================== */

    /**
     * 当前选择的来源：
     *   会话 projection `modelSelection` = { lastUsed, next }，
     *   `next` 是用户刚选、还没被请求 header 确认的，优先于 `lastUsed`。
     */
    function readSelection(row) {
      const proj = row && row.projectionValues ? row.projectionValues.modelSelection : undefined
      const pick = (proj && (proj.next || proj.lastUsed)) || null
      return pick && pick.provider && pick.model ? pick : null
    }

    function modelNameOf(catalog, selection) {
      if (!catalog || !selection) return ''
      for (const group of catalog.groups || []) {
        if (group.id !== selection.provider) continue
        for (const model of group.models || []) {
          if (model.id === selection.model) return model.name || model.id
        }
      }
      return selection.model
    }

    function reasoningOf(catalog, selection) {
      if (!catalog || !selection) return null
      for (const group of catalog.groups || []) {
        if (group.id !== selection.provider) continue
        for (const model of group.models || []) {
          if (model.id === selection.model) return model.reasoning || null
        }
      }
      return null
    }

    function ModelPicker({ catalog, selection, items, busy, onSelect, onRefresh }) {
      const [open, setOpen] = useState(false)
      const [why, setWhy] = useState('')
      const boxRef = useRef(null)

      useEffect(() => {
        if (!open) return undefined
        const onDown = (e) => {
          const node = boxRef.current
          if (node && node.contains && node.contains(e.target)) return
          setOpen(false)
        }
        const onKey = (e) => {
          if (e.key === 'Escape') setOpen(false)
        }
        document.addEventListener('mousedown', onDown)
        document.addEventListener('keydown', onKey)
        if (typeof onRefresh === 'function') onRefresh()
        return () => {
          document.removeEventListener('mousedown', onDown)
          document.removeEventListener('keydown', onKey)
        }
      }, [open, onRefresh])

      const reasoning = reasoningOf(catalog, selection)
      const efforts = (reasoning && reasoning.efforts) || []
      const currentEffort = selection && selection.reasoningEffort ? selection.reasoningEffort : ''
      const groups = (catalog && catalog.groups) || []
      const label = modelNameOf(catalog, selection) || (selection && selection.model) || '默认模型'

      const choose = async (provider, model) => {
        setWhy('')
        try {
          await onSelect({ provider, model })
        } catch (e) {
          setWhy(String((e && e.message) || e))
        }
      }

      const chooseEffort = async (effortId) => {
        if (!selection) return
        setWhy('')
        try {
          await onSelect({ provider: selection.provider, model: selection.model, reasoningEffort: effortId })
        } catch (e) {
          setWhy(String((e && e.message) || e))
        }
      }

      return h(
        'div',
        { className: 'wilbot-model', ref: boxRef },
        h(
          'button',
          {
            type: 'button',
            className: 'wilbot-model-btn',
            title: '选择模型与推理等级',
            onClick: () => setOpen((v) => !v),
            'aria-haspopup': 'menu',
            'aria-expanded': open ? 'true' : 'false',
          },
          h('span', { className: 'wilbot-model-name' }, label),
          currentEffort
            ? h('span', { className: 'wilbot-model-effort' }, currentEffort)
            : null,
        ),
        open
          ? h(
              'div',
              { className: 'wilbot-pop', role: 'menu' },
              h('div', { className: 'wilbot-pop-head' }, '选择模型（只改这一条会话，不动全局默认）'),
              h(
                'div',
                { className: 'wilbot-pop-body' },
                groups.length === 0
                  ? h('div', { className: 'wilbot-pop-why' }, '还读不到模型目录，稍等一下或点开重试。')
                  : groups.map((group) =>
                      h(
                        'div',
                        { key: group.id },
                        h('div', { className: 'wilbot-pop-group' }, group.name || group.id),
                        (group.models || []).map((model) =>
                          h(
                            'button',
                            {
                              key: `${group.id}/${model.id}`,
                              type: 'button',
                              role: 'menuitem',
                              className: 'wilbot-pop-row',
                              'data-active':
                                selection && selection.provider === group.id && selection.model === model.id
                                  ? 'true'
                                  : 'false',
                              disabled: busy,
                              onClick: () => void choose(group.id, model.id),
                            },
                            h('span', { className: 'wilbot-pop-row-main' }, model.name || model.id),
                            model.badge && model.badge.text
                              ? h('span', { className: 'wilbot-pop-badge' }, model.badge.text)
                              : null,
                            selection && selection.provider === group.id && selection.model === model.id
                              ? h('span', { className: 'wilbot-pop-check' }, '✓')
                              : null,
                          ),
                        ),
                      ),
                    ),
              ),
              efforts.length
                ? h(
                    'div',
                    { className: 'wilbot-pop-foot' },
                    h('span', { style: { fontSize: '11px', color: 'var(--dsw-alias-label-tertiary)' } }, '推理等级'),
                    efforts.map((effort) =>
                      h(
                        'button',
                        {
                          key: effort.id,
                          type: 'button',
                          className: 'wilbot-effort',
                          'data-active': currentEffort === effort.id ? 'true' : 'false',
                          disabled: busy || !selection,
                          title: effort.description || effort.name || effort.id,
                          onClick: () => void chooseEffort(effort.id),
                        },
                        effort.name || effort.id,
                      ),
                    ),
                  )
                : null,
              why ? h('div', { className: 'wilbot-pop-why' }, why) : null,
            )
          : null,
      )
    }

    /* ==================================================================== */
    /* 右侧工作台                                                            */
    /* ==================================================================== */

    /**
     * 头像设置：一行一个（我 / wilbot）。
     *
     * 用户 2026-11-15 拍板「头像先用着自动生成的，但要有自己选择图片上传的功能」，
     * 所以这里既要能换图，也要能一键退回自动生成 —— 否则换丑了就下不来了。
     *
     * 读图用 FileReader.readAsDataURL 转成 data URL 再 POST：
     * 走 JS 而不是 <form> 文件上传，是因为 Host 侧只有一个 JSON 端点，没有 multipart 解析。
     */
    function AvatarPicker({ kind, label, meta, onChange, onReset, busy, onZoom }) {
      const inputRef = useRef(null)
      const [error, setError] = useState('')
      // 拖拽状态：`drag > 0` 表示有东西悬在这个头像上（dragenter/dragleave 会成对乱序喷，
      // 必须用计数器，不能用一个 boolean —— 拖过一个子元素就会淡掉）。
      const [drag, setDrag] = useState(0)
      // 拖进来的如果是文件，必须 preventDefault 才允许 drop；
      // 不是文件（比如选中一段文字拖进来）就一声不响地放过，别抢系统行为。
      const acceptsDrag = (e) => {
        const dt = e && e.dataTransfer
        if (!dt) return false
        const types = dt.types
        if (types && typeof types.includes === 'function') return types.includes('Files')
        return !!(dt.files && dt.files.length)
      }

      const pick = () => {
        setError('')
        if (inputRef.current && typeof inputRef.current.click === 'function') inputRef.current.click()
      }

      /** 文件 → dataUrl → 交给上层上传。选图和拖拽共用这一段。 */
      const submitFile = (file) => {
        if (!file) return
        if (!/^image\//.test(String(file.type || ''))) {
          setError('这不是图片文件')
          return
        }
        // Host 侧上限 2MB，前端先拦一次：等传上去再被拒，用户要白等一个来回
        if (Number(file.size || 0) > 2 * 1024 * 1024) {
          setError('图片太大了，上限 2MB')
          return
        }
        setError('')
        const reader = new FileReader()
        reader.onload = () => {
          const dataUrl = String(reader.result || '')
          if (!dataUrl) {
            setError('读不出这张图')
            return
          }
          Promise.resolve(onChange(kind, dataUrl)).catch((err) => {
            setError(String((err && err.message) || err))
          })
        }
        reader.onerror = () => setError('读这张图失败了')
        reader.readAsDataURL(file)
      }

      const onFile = (e) => {
        const file = e && e.target && e.target.files && e.target.files[0]
        // 选同一个文件第二次不会触发 change，所以每次都要把 value 清空
        try {
          if (e && e.target) e.target.value = ''
        } catch {}
        submitFile(file)
      }

      const onDragEnter = (e) => {
        if (!acceptsDrag(e)) return
        if (typeof e.preventDefault === 'function') e.preventDefault()
        setDrag((n) => n + 1)
      }

      const onDragOver = (e) => {
        if (!acceptsDrag(e)) return
        // dragover 必须 preventDefault，否则浏览器会拒绝 drop（默认是「导航到这个文件」）
        if (typeof e.preventDefault === 'function') e.preventDefault()
        try {
          if (e.dataTransfer) e.dataTransfer.dropEffect = 'copy'
        } catch {}
      }

      const onDragLeave = (e) => {
        if (!acceptsDrag(e)) return
        if (typeof e.preventDefault === 'function') e.preventDefault()
        setDrag((n) => (n > 0 ? n - 1 : 0))
      }

      const onDrop = (e) => {
        if (!acceptsDrag(e)) return
        if (typeof e.preventDefault === 'function') e.preventDefault()
        setDrag(0)
        const files = (e.dataTransfer && e.dataTransfer.files) || []
        // 一次只收一张：界面上一行就是一个头像，收多张没法决定用哪张
        if (files.length > 1) {
          setError('一次只能拖一张图')
          return
        }
        submitFile(files[0])
      }

      const customized = !!(meta && meta.updatedAt)

      return h(
        'div',
        { className: 'wilbot-avatar-row', 'data-drag': drag > 0 ? 'true' : 'false' },
        h(
          'div',
          {
            className: 'wilbot-avatar-drop',
            onDragEnter,
            onDragOver,
            onDragLeave,
            onDrop,
          },
          h(Avatar, { kind, meta, name: label, size: 34, onZoom }),
        ),
        h(
          'div',
          { className: 'wilbot-avatar-meta' },
          h('div', { className: 'wilbot-avatar-name' }, label),
          h(
            'div',
            { className: 'wilbot-avatar-sub' },
            drag > 0 ? '松手就换上这张图' : customized ? '自定义图片' : '自动生成',
          ),
          error ? h('div', { className: 'wilbot-avatar-err' }, error) : null,
        ),
        h('input', {
          ref: inputRef,
          type: 'file',
          accept: 'image/png,image/jpeg,image/webp,image/gif',
          style: { display: 'none' },
          onChange: onFile,
        }),
        h(
          'div',
          { className: 'wilbot-avatar-acts' },
          h(
            'button',
            { type: 'button', className: 'wilbot-avatar-btn', disabled: busy, onClick: pick },
            busy ? '处理中…' : customized ? '换一张' : '选图片',
          ),
          customized
            ? h(
                'button',
                { type: 'button', className: 'wilbot-avatar-btn', disabled: busy, onClick: () => onReset(kind) },
                '恢复默认',
              )
            : null,
        ),
      )
    }

    /* ==================================================================== */
    /* 聊天区背景设置（用户 2026-11-25 点单）                                 */
    /* ==================================================================== */

    /** 四个预设的人话名字。none 是「不要背景」。 */
    const BACKDROP_PRESETS = [
      { id: 'none', label: '无', hint: '保持现在的纯色底' },
      { id: 'aurora', label: '极光', hint: '冷色渐变' },
      { id: 'dusk', label: '黄昏', hint: '暖色渐变' },
      { id: 'grain', label: '纸纹', hint: '深色细纹' },
    ]

    /*
     * 遮罩浓度（2026-11-25 第二轮）：用户 m17062 明确要「设置成滑块」。
     * 原来的三档按钮换成 0~100 的滑杆 —— 三档没法微调，他觉得浓的偏黑、淡的不够。
     * 存的是 0~1 的小数（Host 侧 normBackdropOpacity 认这个）。
     */
    const BACKDROP_MASK_MIN = 0
    const BACKDROP_MASK_MAX = 100
    const BACKDROP_MASK_DEFAULT = 72

    /** 0~1 的浮点 → 显示用的整数百分比；脏值回默认。 */
    const maskPercent = (value) => {
      const n = typeof value === 'number' ? value : Number(value)
      if (!Number.isFinite(n)) return BACKDROP_MASK_DEFAULT
      return Math.min(BACKDROP_MASK_MAX, Math.max(BACKDROP_MASK_MIN, Math.round(n * 100)))
    }

    /**
     * 背景设置：选预设 / 传图 / 调遮罩浓度。
     *
     * 为什么分两个上行端点而不是一个：预设/浓度只是改元信息（小 JSON），
     * 传图是几 MB 的 base64，两者的 body 上限差 4 倍，混在一起会让
     * readJsonBody 的闸门只能取大的那个。
     *
     * 用户拍板「只铺聊天区」，所以这里没有任何「整页」选项。
     */
    function BackdropPicker({ value, onChange, onUpload, onRemove, busy }) {
      const inputRef = useRef(null)
      const [error, setError] = useState('')
      const cur = value || { preset: 'none', opacity: 'mid', custom: null }
      const hasImage = !!(cur.custom && cur.custom.updatedAt)
      // 有自定义图时「预设」那排仍然可点 —— 点任意非 none 预设会顺手把图删掉
      // （Host 侧就是这样实现的）。UI 上要说一句，否则用户以为点了没反应。
      const mode = hasImage ? 'image' : cur.preset === 'none' ? 'none' : 'preset'

      const pick = () => {
        setError('')
        if (inputRef.current && typeof inputRef.current.click === 'function') inputRef.current.click()
      }

      const submitFile = (file) => {
        if (!file) return
        if (!/^image\//.test(String(file.type || ''))) {
          setError('这不是图片文件')
          return
        }
        // Host 上限 8MB，前端先拦一次：等传上去再被拒，用户要白等一个来回
        if (Number(file.size || 0) > 8 * 1024 * 1024) {
          setError('图片太大了，上限 8MB')
          return
        }
        setError('')
        // 先缩再传：手机也要显示背景，原图直接铺上去又大又糊（见 shrinkBackdropImage 注释）。
        // shrinkBackdropImage 在任何一步失败时都会退回原图，所以这里不需要额外兜底。
        Promise.resolve(shrinkBackdropImage(file))
          .then((dataUrl) => {
            if (!String(dataUrl || '')) {
              setError('读不出这张图')
              return
            }
            return Promise.resolve(onUpload(String(dataUrl)))
          })
          .catch((err) => {
            setError(String((err && err.message) || err))
          })
      }

      const onFile = (e) => {
        const file = e && e.target && e.target.files && e.target.files[0]
        try {
          if (e && e.target) e.target.value = ''
        } catch {}
        submitFile(file)
      }

      const setPreset = (id) => {
        setError('')
        Promise.resolve(onChange({ preset: id })).catch((err) => setError(String((err && err.message) || err)))
      }

      // 滑块拖动时只改本地显示值，松手才发请求 —— 拖一下发一次会打满端点。
      // 用 ref 存待提交的值：onMouseUp 拿到的可能是「拖动前那次渲染」的闭包，
      // 直接读 state 会读到 null（2026-11-25 冒烟里就是这么挂的）。
      const [maskLocal, setMaskLocal] = useState(null)
      const maskPending = useRef(null)
      if (typeof maskPending.current === 'undefined') maskPending.current = null
      const maskShown = maskLocal === null ? maskPercent(cur.opacity) : maskLocal
      const commitMask = () => {
        const pending = maskPending.current
        if (pending === null) return
        maskPending.current = null
        // 不在这里 setMaskLocal(null)：提交会触发父组件重渲染，如果同时把本地值清掉，
        // 滑块会先弹回旧位置、等响应回来再跳到新位置 —— 看着像「拖了没反应」。
        // 交给下面那个 effect：等服务端值真的变了再清本地覆盖。
        setError('')
        Promise.resolve(onChange({ opacity: pending / 100 })).catch((err) =>
          setError(String((err && err.message) || err)),
        )
      }
      // 服务端值变了（提交成功 / 别处改了）→ 撤掉本地覆盖，滑块回到真实值。
      useEffect(() => {
        setMaskLocal(null)
        maskPending.current = null
      }, [cur.opacity])
      // 鼠标在滑块外面松开也要落库（拖出边界松手时 input 收不到 mouseup）。
      const commitRef = useRef(commitMask)
      commitRef.current = commitMask
      useEffect(() => {
        const onUp = () => {
          if (maskPending.current !== null) commitRef.current()
        }
        document.addEventListener('mouseup', onUp)
        document.addEventListener('touchend', onUp)
        return () => {
          document.removeEventListener('mouseup', onUp)
          document.removeEventListener('touchend', onUp)
        }
      }, [])

      return h(
        'div',
        { className: 'wilbot-backdrop-row' },
        h(
          'div',
          { className: 'wilbot-avatar-meta' },
          h(
            'div',
            { className: 'wilbot-bd-row' },
            BACKDROP_PRESETS.map((p) =>
              h(
                'button',
                {
                  key: p.id,
                  type: 'button',
                  className: 'wilbot-bd-chip',
                  title: p.hint,
                  'aria-pressed': cur.preset === p.id && !hasImage ? 'true' : 'false',
                  disabled: busy,
                  onClick: () => setPreset(p.id),
                },
                p.id === 'none' ? null : h('span', { className: 'wilbot-bd-swatch', 'data-preset': p.id }),
                p.label,
              ),
            ),
          ),
          h(
            'div',
            { className: 'wilbot-bd-row', style: { marginTop: '6px' }, 'data-slider': 'mask' },
            h('span', { className: 'wilbot-bd-label' }, '遮罩'),
            h('input', {
              type: 'range',
              className: 'wilbot-bd-range',
              min: String(BACKDROP_MASK_MIN),
              max: String(BACKDROP_MASK_MAX),
              step: '1',
              value: String(maskShown),
              disabled: busy,
              title: '往右拉遮罩更浓，字更清楚、图更淡',
              'aria-label': '遮罩浓度',
              'aria-valuetext': `${maskShown}%`,
              onChange: (e) => {
                const n = Number(e && e.target && e.target.value)
                if (!Number.isFinite(n)) return
                maskPending.current = n
                setMaskLocal(n)
              },
              /*
               松手才落库：拖动期间每次 onChange 都发请求会把端点打满。
               2026-11-25 第二轮修的真 bug：这里原来还挂了 onChangeCapture: commitMask。
               捕获阶段先于 onChange 跑，于是每拖一小步都在「提交上一步的值」——
               提交会弹回滑块 + 父组件 setBackdropBusy(true) 把它 disabled 掉，
               表现就是「按住拖不动」，用户当场报了这个问题。
               现在只靠「动作结束」类事件提交，且在 document 上兜一层：
               拖出滑块边界再松手时 input 自己收不到 mouseup。
              */
              onMouseUp: commitMask,
              onTouchEnd: commitMask,
              onKeyUp: commitMask,
              // 键盘改完用 Tab 移开焦点也要落库。
              onBlur: commitMask,
            }),
            h('span', { className: 'wilbot-bd-pct' }, `${maskShown}%`),
          ),
          h(
            'div',
            { className: 'wilbot-bd-note' },
            mode === 'image'
              ? '正在用你的图片。点上面任意预设会换掉它。'
              : mode === 'preset'
                ? '正在用内置预设。也可以传一张自己的图。'
                : '背景会铺满整个 wilbot 页面，手机上也是。建议传图前先挑竖版，铺满效果更好。',
          ),
          error ? h('div', { className: 'wilbot-avatar-err' }, error) : null,
        ),
        h('input', {
          ref: inputRef,
          type: 'file',
          accept: 'image/png,image/jpeg,image/webp,image/gif',
          style: { display: 'none' },
          onChange: onFile,
        }),
        h(
          'div',
          { className: 'wilbot-avatar-acts' },
          h(
            'button',
            { type: 'button', className: 'wilbot-avatar-btn', disabled: busy, onClick: pick },
            busy ? '处理中…' : hasImage ? '换一张图' : '选一张图',
          ),
          hasImage
            ? h(
                'button',
                { type: 'button', className: 'wilbot-avatar-btn', disabled: busy, onClick: () => onRemove() },
                '删掉图',
              )
            : null,
        ),
      )
    }

    /* ==================================================================== */
    /* 人格编辑器（2026-11-16 用户：「我希望有一个界面也可以给我设定」）        */
    /* ==================================================================== */

    /**
     * 人格 / 说话风格。
     *
     * 三种状态要说清（界面上不能让人猜）：
     *   - 关：不注册任何 section，用 DSH 官方默认人格（助手腔）
     *   - 内置：用插件自带那段「聊天对象」人格
     *   - 自定义：用户自己写的
     *
     * 正文只在展开时拉一次（GET /persona）：它可能几千字，不能跟着 /workbench 轮询走。
     */
    function PersonaEditor({ summary, onSaved }) {
      const [open, setOpen] = useState(false)
      const [text, setText] = useState('')
      const [builtin, setBuiltin] = useState('')
      const [maxChars, setMaxChars] = useState(4000)
      const [enabled, setEnabled] = useState(true)
      const [busy, setBusy] = useState(false)
      const [error, setError] = useState('')
      const [notice, setNotice] = useState('')
      // 已经拉过没有：避免每次重渲染都往回打请求。
      const loadedRef = useRef(false)

      const applyPayload = (d) => {
        if (!d) return
        /*
         * 框里放**当前真正生效的那段**（`text`），不是只放自定义部分。
         *
         * 一开始我这里是 setText(d.custom)：内置状态下框是空的，用户点开「人格」
         * 只看见一个空框加一句占位提示 —— 想改也不知道现在到底在用什么。
         * 用户点这个入口就是要「看看现在是什么、顺手改两句」，那就得先看见。
         * 代价是「原样保存内置那段」会把它变成自定义（内容一模一样，行为不变）。
         */
        setText(String(d.text || ''))
        setBuiltin(String(d.builtin || ''))
        setMaxChars(Number(d.maxChars) || 4000)
        setEnabled(d.enabled !== false)
      }

      const load = () => {
        setError('')
        void getApi('/persona')
          .then((d) => {
            applyPayload(d)
            loadedRef.current = true
          })
          .catch((e) => setError(String((e && e.message) || e)))
      }

      const toggleOpen = () => {
        const next = !open
        setOpen(next)
        setNotice('')
        // 第一次展开才拉正文；之后展开用内存里的，用户改动不会被覆盖。
        if (next && !loadedRef.current) load()
      }

      const save = async (patch) => {
        setBusy(true)
        setError('')
        setNotice('')
        try {
          const d = await postApi('/persona', patch)
          applyPayload(d)
          loadedRef.current = true
          if (typeof onSaved === 'function') onSaved(d)
          return true
        } catch (e) {
          setError(String((e && e.message) || e))
          return false
        } finally {
          setBusy(false)
        }
      }

      const cur = summary || {}
      const stateLabel = !enabled ? '关着（用 DSH 官方默认人格）' : cur.customOn ? '自定义' : '内置'

      return h(
        'div',
        { className: 'wilbot-persona' },
        h(
          'div',
          { className: 'wilbot-persona-bar' },
          h('span', { className: 'wilbot-persona-state' }, stateLabel),
          h('span', { className: 'wilbot-persona-grow' }),
          h(
            'button',
            { type: 'button', className: 'wilbot-avatar-btn', onClick: toggleOpen },
            open ? '收起' : '调整',
          ),
        ),
        open
          ? h(
              'div',
              { className: 'wilbot-persona-body' },
              h(
                'label',
                { className: 'wilbot-persona-row' },
                h('input', {
                  type: 'checkbox',
                  checked: enabled,
                  disabled: busy,
                  onChange: (e) => {
                    const next = !!(e.target && e.target.checked)
                    setEnabled(next)
                    void save({ enabled: next })
                  },
                }),
                h('span', null, '用我自己的说话方式（关掉就退回官方默认人格）'),
              ),
              // 关掉时把正文藏起来：留着会让人以为「还在生效」。
              enabled
                ? [
                    h('textarea', {
                      key: 'ta',
                      className: 'wilbot-persona-text',
                      value: text,
                      rows: 8,
                      maxLength: maxChars,
                      disabled: busy,
                      placeholder: '留空就用内置那段（像个会聊天的人，不像个助手）。写你自己的话也行。',
                      onChange: (e) => setText(String(e.target.value || '')),
                    }),
                    h(
                      'div',
                      { key: 'cnt', className: 'wilbot-persona-count' },
                      `${text.length} / ${maxChars}`,
                    ),
                  ]
                : null,
              error ? h('div', { className: 'wilbot-avatar-err' }, error) : null,
              notice ? h('div', { className: 'wilbot-persona-notice' }, notice) : null,
              h(
                'div',
                { className: 'wilbot-avatar-acts' },
                h(
                  'button',
                  {
                    type: 'button',
                    className: 'wilbot-avatar-btn',
                    disabled: busy || !enabled,
                    onClick: async () => {
                      const ok = await save({ text })
                      if (ok) setNotice('已保存，下一条消息就生效')
                    },
                  },
                  busy ? '保存中…' : '保存',
                ),
                h(
                  'button',
                  {
                    type: 'button',
                    className: 'wilbot-avatar-btn',
                    disabled: busy || !enabled || !text.trim(),
                    title: '清空自己写的，退回内置那段',
                    onClick: async () => {
                      const ok = await save({ reset: true })
                      if (ok) setNotice('已恢复成内置那段')
                    },
                  },
                  '恢复内置',
                ),
                h(
                  'button',
                  {
                    type: 'button',
                    className: 'wilbot-avatar-btn',
                    disabled: busy,
                    title: '把内置那段填进输入框，可以照着改',
                    onClick: () => {
                      setText(builtin)
                      setNotice('已把内置那段填进来，改完点保存')
                    },
                  },
                  '照着改',
                ),
              ),
              h(
                'div',
                { className: 'wilbot-persona-hint' },
                `已经挂到 ${Number(cur.attached) || 0} 个会话上`,
              ),
            )
          : null,
      )
    }

    function WorkbenchPanel({
      data,
      error,
      onRefresh,
      onSwitch,
      onCollapse,
      topics,
      activeId,
      running,
      blank,
      onOpenNative,
      onRename,
      onDelete,
      onOpenTopicNative,
      avatars,
      onAvatarChange,
      onAvatarReset,
      onZoom,
      backdrop,
      onBackdropChange,
      onBackdropUpload,
      onBackdropRemove,
      personaInfo,
      onPersonaSaved,
      hiddenState,
    }) {
      const cwd = (data && data.cwd) || ''
      // 记忆插件有没有装（2026-11-28）：没装记忆插件时，近况里只会告诉她
      // 「你现在没有跨会话记忆」，面板上也标一句，免得用户以为它记得。
      const memInfo = (data && data.memory) || null
      // 自动整理的自查（2026-12-04）：跑过几轮、整理了几个。
      // 只显示「最近一次扫过是什么时候、这一轮干了什么」，正常时一行字，
      // 异常（比如一直 failed）才变红 —— 平时不该占地方。
      const sweepInfo = (data && data.dreamSweep) || null
      const sweepLine = (() => {
        if (!sweepInfo) return ''
        const last = sweepInfo.lastRound || null
        if (!last) return '还没跑过（启动 30 秒后会先扫一次）'
        const ago = (() => {
          const ms = Date.now() - Number(last.at || 0)
          if (!Number.isFinite(ms) || ms < 0) return ''
          if (ms < 60 * 1000) return '刚刚'
          if (ms < 60 * 60 * 1000) return `${Math.floor(ms / 60000)} 分钟前`
          if (ms < 24 * 60 * 60 * 1000) return `${Math.floor(ms / 3600000)} 小时前`
          return `${Math.floor(ms / 86400000)} 天前`
        })()
        const parts = []
        if (ago) parts.push(`${ago}扫过`)
        if (last.swept > 0) parts.push(`整理 ${last.swept} 个`)
        if (last.skipped > 0) parts.push(`跳过 ${last.skipped} 个`)
        if (last.failed > 0) parts.push(`失败 ${last.failed} 个`)
        return parts.join('，') || '扫过了，没有需要整理的'
      })()
      const sweepBad = !!(sweepInfo && sweepInfo.lastRound && sweepInfo.lastRound.failed > 0)
      /*
       * 记忆时间线（2026-12-04 计划第 5 步）：显示「记忆里已经记下几次改口」。
       *
       * 刻意只显示一句计数 + 一个样本，不做成时间线浏览器 ——
       * 那是诊断工具，不是每天要看的东西。要看全的去 /wilbot/api/memory/timeline。
       */
      const timeInfo = (data && data.memoryTime) || null
      const timeLine = (() => {
        if (!timeInfo || timeInfo.ok !== true) return ''
        const n = Number(timeInfo.recentChanged || 0)
        if (!n) return `记忆里 ${timeInfo.rows || 0} 条，没发现最近改过口的事`
        const sample = timeInfo.sample
        if (!sample) return `记忆里 ${timeInfo.rows || 0} 条，近 45 天改过口 ${n} 件`
        const bits = [`近 45 天改过口 ${n} 件`]
        if (sample.before) bits.push(`${sample.slot}：${sample.before} → ${sample.after}`)
        else bits.push(`${sample.slot}：${sample.after}`)
        return bits.join('｜')
      })()
      /*
       * 记忆整理（用户 2026-12-03：「让 wilbot 的话题也能被整理成记忆」）。
       *
       * 为什么要有这个按钮：meow-memory 的自动 dream 有一道 24 小时硬门，
       * 而 wilbot 那 41 个话题里有 34 个早就过了 24 小时 —— 它们永远不会被
       * 自动整理。手动 /dream 这条路径不检查那道门，所以只能由人点一下。
       *
       * 点完这个请求，服务端调的是官方 `commands.execute(agent, '/dream')`，
       * 也就是和你在输入框里敲 `/dream` 完全同一条路。
       */
      const doDream = async () => {
        if (dreamBusy) return
        setDreamBusy(true)
        setDreamMsg('')
        try {
          const r = await callApi('/memory/dream', { method: 'POST', body: '{}' })
          const text = String((r && r.text) || '').trim()
          setDreamMsg(text || '整理已经开始了，几分钟后刷新看看')
        } catch (e) {
          setDreamMsg(`没点成：${String((e && e.message) || e)}`)
        } finally {
          setDreamBusy(false)
          // 起来之后面板拉一次，让状态行能看到「整理中」。
          if (typeof onRefresh === 'function') void onRefresh()
        }
      }
      // 备份状态不再显示（用户 2026-11-20：「我不想在面板里看见这个了」）。
      // `data.backup` / `data.backupLogs` 接口照旧返回，需要时去 /wilbot/api/backup 看。
      // 右键菜单：{ id, x, y }，同时只开一个。坐标是视口的 fixed 定位。
      const [menu, setMenu] = useState(null)
      // 行内改名：{ id, value }，null 表示没有在改名。
      const [editing, setEditing] = useState(null)
      // 删除确认：正在二次确认的 sessionId。
      const [armDelete, setArmDelete] = useState('')
      // 头像上传中（一张一张来，避免连点把 /avatar 打两次）
      const [avatarBusy, setAvatarBusy] = useState('')
      // 背景上传中（换图要读几 MB 的 base64 + 落盘，按钮上要能看见在忙）
      const [backdropBusy, setBackdropBusy] = useState(false)
      // 记忆整理（2026-12-03）：点一下触发一次 /dream。
      // dream 要跑几分钟，所以这里只管「请求发出去了没」，结果靠 onRefresh 轮询看。
      const [dreamBusy, setDreamBusy] = useState(false)
      const [dreamMsg, setDreamMsg] = useState('')

      useEffect(() => {
        if (!menu) return undefined
        const close = (e) => {
          // 点在菜单自己身上时不能关：浏览器事件顺序是 mousedown → mouseup → click，
          // 如果 mousedown 就把菜单卸载掉，后面的 click 会落空，三项菜单全都点不动。
          // 2026-11-08 用户实测「话题点删除，删除不了」就是这个原因。
          const target = e && e.target
          if (target && typeof target.closest === 'function' && target.closest('.wilbot-menu')) return
          setMenu(null)
        }
        const onKey = (e) => {
          if (e.key === 'Escape') setMenu(null)
        }
        document.addEventListener('mousedown', close)
        document.addEventListener('keydown', onKey)
        return () => {
          document.removeEventListener('mousedown', close)
          document.removeEventListener('keydown', onKey)
        }
      }, [menu])

      // 右键菜单的落点：2026-12-01 用户反馈「下面的界面被挡住了」。
      // CSS 已经给了 max-height + overflow-y（长了能滚），但位置本身也得躲开窗口边：
      //   ① 右边放不下就向左挪；
      //   ② 下面放不下就翻到鼠标上方；
      //   ③ 最后再按「落点到窗口底还剩多少」算一个 maxHeight，保证永远不越界
      //      —— 菜单有几项是写死的，但写死的数字以后还会变，不能靠估。
      const MENU_EST_HEIGHT = 132
      const MENU_EST_WIDTH = 168
      const MENU_GAP = 8
      const clampMenuPos = (rawX, rawY) => {
        const vw = typeof window !== 'undefined' && Number(window.innerWidth) > 0 ? Number(window.innerWidth) : 0
        const vh = typeof window !== 'undefined' && Number(window.innerHeight) > 0 ? Number(window.innerHeight) : 0
        let x = Number(rawX) || 0
        let y = Number(rawY) || 0
        if (vw > 0) {
          if (x + MENU_EST_WIDTH + MENU_GAP > vw) x = x - MENU_EST_WIDTH
          if (x < MENU_GAP) x = MENU_GAP
        }
        if (vh > 0) {
          const spaceBelow = vh - y - MENU_GAP
          const spaceAbove = y - MENU_GAP
          if (spaceBelow < MENU_EST_HEIGHT && spaceAbove > spaceBelow) y = y - MENU_EST_HEIGHT
          if (y < MENU_GAP) y = MENU_GAP
        }
        let maxH = 0
        if (vh > 0) maxH = Math.max(80, vh - y - MENU_GAP)
        return { x, y, maxH }
      }

      const openMenu = (e, id) => {
        if (e && typeof e.preventDefault === 'function') e.preventDefault()
        const pos = clampMenuPos(Number(e && e.clientX) || 0, Number(e && e.clientY) || 0)
        setMenu({ id, x: pos.x, y: pos.y, maxH: pos.maxH })
      }

      const startRename = (t) => {
        setMenu(null)
        setEditing({ id: t.id, value: t.title || '' })
      }

      const commitRename = async () => {
        if (!editing) return
        const id = editing.id
        const value = String(editing.value || '').trim()
        setEditing(null)
        if (!value) return
        await onRename(id, value)
      }

      const askDelete = (id) => {
        setMenu(null)
        setArmDelete(id)
      }

      const doDelete = async (id) => {
        setArmDelete('')
        await onDelete(id)
      }

      const menuTopic = menu ? (topics || []).find((t) => t.id === menu.id) : null

      return h(
        'div',
        { className: 'wilbot-bench' },
        h(
          'div',
          { className: 'wilbot-bench-head' },
          h('span', null, '工作台'),
          h(
            'button',
            {
              type: 'button',
              className: 'wilbot-iconbtn',
              style: { marginLeft: 'auto', width: 22, height: 22 },
              title: '刷新',
              'aria-label': '刷新工作台',
              onClick: () => void onRefresh(),
            },
            '↻',
          ),
          // 面板自己也能收起（顶栏那个按钮同样能收），从面板这边收更顺手。
          typeof onCollapse === 'function'
            ? h(
                'button',
                {
                  type: 'button',
                  className: 'wilbot-iconbtn',
                  style: { width: 22, height: 22 },
                  title: '收起工作台',
                  'aria-label': '收起工作台',
                  onClick: () => onCollapse(),
                },
                '»',
              )
            : null,
        ),
        h(
          'div',
          { className: 'wilbot-bench-body' },
          error ? h('div', { className: 'wilbot-sec' }, h('div', { className: 'wilbot-card-note' }, error)) : null,

          h(
            'div',
            { className: 'wilbot-sec' },
            h('div', { className: 'wilbot-sec-title' }, '状态'),
            h(
              'dl',
              { className: 'wilbot-kv' },
              h('dt', null, '工作台目录'),
              h('dd', { title: cwd }, cwd ? cwd.split(/[\\/]/).filter(Boolean).pop() || cwd : '—'),
              h('dt', null, '会话'),
              h('dd', null, running ? '运行中' : blank ? '空，可开聊' : '待命'),
              h('dt', null, '话题'),
              h('dd', null, `${(topics || []).length} 个`),
              // 记忆：没装记忆插件时这是一条要紧信息（它会真的记不住），
              // 装了就不显示这一行 —— 天天看着「有记忆」没有任何用处。
              memInfo && memInfo.has === false
                ? h('dt', null, '记忆')
                : null,
              memInfo && memInfo.has === false
                ? h(
                    'dd',
                    {
                      style: { color: 'var(--dsw-alias-state-warn-primary)' },
                      title: '这台机器没装记忆插件（meow-memory 之类）。装一个之后她才能真的跨会话记住你。',
                    },
                    '没装记忆插件',
                  )
                : null,
              /*
               * 装着记忆插件时，给一条「整理记忆」的出路（2026-12-03）。
               *
               * 为什么需要：自动整理的 24 小时门把老话题全挡住了，
               * wilbot 里 41 个话题有 34 个永远不会被自动整理。
               * 手动这条路不检查那道门，所以得有个按钮。
               *
               * canDream=false 时按钮置灰并把 why 写成 title —— 
               * 点了也起不来的按钮不该假装能点。
               */
              memInfo && memInfo.has === true
                ? h('dt', null, '记忆整理')
                : null,
              memInfo && memInfo.has === true
                ? h(
                    'dd',
                    { className: 'wilbot-mem-dd' },
                    h(
                      'button',
                      {
                        type: 'button',
                        className: 'wilbot-mem-btn wilbot-dream-btn',
                        disabled: dreamBusy || !memInfo.canDream,
                        title: memInfo.canDream
                          ? '把当前话题的聊天记录整理进记忆库（和你在输入框里敲 /dream 一样）'
                          : `现在点不了：${memInfo.why || '条件不满足'}`,
                        onClick: () => void doDream(),
                      },
                      dreamBusy ? '正在触发…' : '整理这个会话的记忆',
                    ),
                    memInfo.canDream ? null : h('span', { className: 'wilbot-mem-why' }, memInfo.why || ''),
                    dreamMsg ? h('div', { className: 'wilbot-mem-msg' }, dreamMsg) : null,
                  )
                : null,
              // 侧栏过滤（用户 2026-12-02）：只在「不放心」时才说一句，平时静默。
              // 判据刻意留得粗 —— 见 hideStatsOf 里的注释：拿不到计算样式，
              // 就不假装能精确判断「这一行到底藏没藏」。
              // 自动整理（2026-12-04）：一行字说清「上次什么时候扫的、干了什么」。
              // 平时安静；只有这一轮有失败才标红 —— 别让人天天看到一个红条。
              sweepInfo
                ? h('dt', null, '自动整理')
                : null,
              sweepInfo
                ? h(
                    'dd',
                    {
                      style: sweepBad ? { color: 'var(--dsw-alias-state-warn-primary)' } : undefined,
                      title: sweepInfo.logFile
                        ? `每 15 分钟一轮，每轮最多 ${sweepInfo.maxPerRound} 个。详细日志：${sweepInfo.logFile}`
                        : '',
                    },
                    sweepLine,
                  )
                : null,
              hiddenState && hiddenState.ids === 0
                ? h('dt', null, '侧栏过滤')
                : null,
              hiddenState && hiddenState.ids === 0
                ? h(
                    'dd',
                    {
                      style: { color: 'var(--dsw-alias-state-warn-primary)' },
                      title: '名单是空的。刷新一次页面（Ctrl+R）大概率就能好。',
                    },
                    '名单没拉到',
                  )
                : null,
              hiddenState && hiddenState.ids > 0 && hiddenState.domSeen === 0
                ? h('dt', null, '侧栏过滤')
                : null,
              hiddenState && hiddenState.ids > 0 && hiddenState.domSeen === 0
                ? h(
                    'dd',
                    {
                      style: { color: 'var(--dsw-alias-state-warn-primary)' },
                      title: `名单里有 ${hiddenState.ids} 个会话，但一个 data-row-key 都没找到 —— 多半是 DSH 升级改了侧栏的行属性名，选择器失效了。`,
                    },
                    '规则没挂上',
                  )
                : null,
              // 记忆时间线（2026-12-04）：一句话说清「记忆里有没有你改过口的事」。
              // 只在真的推出了改口关系时才显示 —— 没有就整行不出现，别占地方。
              timeInfo && timeInfo.ok === true && Number(timeInfo.recentChanged || 0) > 0
                ? h('dt', null, '改过口的事')
                : null,
              timeInfo && timeInfo.ok === true && Number(timeInfo.recentChanged || 0) > 0
                ? h(
                    'dd',
                    {
                      title: `检出 ${timeInfo.links || 0} 条「新版本取代旧版本」的关系（共 ${timeInfo.realChains || 0} 条链）。完整时间线：/wilbot/api/memory/timeline`,
                    },
                    timeLine,
                  )
                : null,
            ),
            // 兜底出口：话题不注册工作区，所以在原生侧栏里看不到，只能从这里跳。
            typeof onOpenNative === 'function'
              ? h(
                  'button',
                  {
                    type: 'button',
                    className: 'wilbot-mini-link',
                    title: '在 DSH 原生会话界面打开当前话题',
                    onClick: () => onOpenNative(),
                  },
                  '在原生界面打开当前话题 ↗',
                )
              : null,
          ),

          /*
           * 头像（用户 2026-11-15 点单）。
           *
           * 放在面板里而不是顶栏：换头像是一次性的设置动作，
           * 不该占掉聊天界面上任何一块常用区域。
           */
          h(
            'div',
            { className: 'wilbot-sec' },
            h('div', { className: 'wilbot-sec-title' }, '头像'),
            h(AvatarPicker, {
              kind: 'user',
              label: '我',
              meta: avatars ? avatars.user : null,
              busy: avatarBusy === 'user',
              onZoom,
              onChange: async (kind, dataUrl) => {
                setAvatarBusy(kind)
                try {
                  await onAvatarChange(kind, dataUrl)
                } finally {
                  setAvatarBusy('')
                }
              },
              onReset: async (kind) => {
                setAvatarBusy(kind)
                try {
                  await onAvatarReset(kind)
                } finally {
                  setAvatarBusy('')
                }
              },
            }),
            h(AvatarPicker, {
              kind: 'assistant',
              label: 'wilbot',
              meta: avatars ? avatars.assistant : null,
              busy: avatarBusy === 'assistant',
              onZoom,
              onChange: async (kind, dataUrl) => {
                setAvatarBusy(kind)
                try {
                  await onAvatarChange(kind, dataUrl)
                } finally {
                  setAvatarBusy('')
                }
              },
              onReset: async (kind) => {
                setAvatarBusy(kind)
                try {
                  await onAvatarReset(kind)
                } finally {
                  setAvatarBusy('')
                }
              },
            }),
          ),

          /*
           * 背景（用户 2026-11-25：「我想给咱的wilbot界面加一个壁纸一样的背景」）。
           *
           * 放工作台不占聊天区：换背景是一次性设置，和头像同理。
           * 范围第二轮改成铺整页（m17062「背景范围我希望设置大一点」），
           * 这里只是设置入口，实际铺不铺由 WilbotPage 上的 data-backdrop 决定。
           */
          h(
            'div',
            { className: 'wilbot-sec' },
            h('div', { className: 'wilbot-sec-title' }, '背景'),
            h(BackdropPicker, {
              value: backdrop,
              busy: backdropBusy,
              onChange: async (patch) => {
                setBackdropBusy(true)
                try {
                  await onBackdropChange(patch)
                } finally {
                  setBackdropBusy(false)
                }
              },
              onUpload: async (dataUrl) => {
                setBackdropBusy(true)
                try {
                  await onBackdropUpload(dataUrl)
                } finally {
                  setBackdropBusy(false)
                }
              },
              onRemove: async () => {
                setBackdropBusy(true)
                try {
                  await onBackdropRemove()
                } finally {
                  setBackdropBusy(false)
                }
              },
            }),
          ),

          /*
           * 备份：面板上不显示了（用户 2026-11-20 原话「那你留着吧，但是我不想在
           * 面板里看见这个了」）。
           *
           * 重要：**只撤界面，不撤功能**。`lib/backup.js` 照旧在每次写配置前存快照
           * （coordis.patch.yml 的 backupKeep 也没动），只是不再往侧栏里摆份数。
           *
           * 当初这块的原始设计（记在这里免得以后又加回来再想一遍）：
           * - 不做还原列表：还原是「退回到某一份过去的状态」，放在天天看的侧栏里，
           *   误点的代价比得到的方便大。面板只负责回答「我的东西有没有存着」。
           * - 真要还原走 `/wilbot/api/backup/restore`（有白名单 + 路径校验）；
           *   想看现有多少份走 `/wilbot/api/backup`。三个接口都还在。
           *
           * 顺带记一个已知缺陷：`lib/backup.js` 的 RESTORABLE 白名单里没有
           * 'persona'，所以 persona 的备份虽然存了，但 status() 不统计、restore
           * 会拒绝。要还原人格只能手工拷文件。修法是把 'persona' 加进白名单。
           */

          /*
           * 人格 / 说话风格（用户 2026-11-16 点单）。
           *
           * 用户原话：「感觉在wilbot聊天达不到我想要的效果，我想要的是那种日常聊天的感觉」
           * 然后：「我希望有一个界面也可以给我设定」。
           *
           * 这块只在**打开时才去拉正文**（GET /persona）：轮询 /workbench 只带摘要
           * （开关 / 是否自定义 / 多少字 / 挂到几个会话上），正文动辄几千字，
           * 塞进几秒一次的轮询里纯属浪费带宽。
           */
          h(
            'div',
            { className: 'wilbot-sec' },
            h(
              'div',
              { className: 'wilbot-sec-title' },
              '人格',
              h(
                'span',
                { className: 'wilbot-sec-count' },
                personaInfo && personaInfo.enabled === false
                  ? '关'
                  : personaInfo && personaInfo.customOn
                    ? '自定义'
                    : '内置',
              ),
            ),
            h(PersonaEditor, {
              summary: personaInfo,
              onSaved: onPersonaSaved,
            }),
          ),

          h(
            'div',
            { className: 'wilbot-sec' },
            h(
              'div',
              { className: 'wilbot-sec-title' },
              '话题',
              h('span', { className: 'wilbot-sec-count' }, `${(topics || []).length}`),
            ),
            (topics || []).map((t) => {
              // 正在改名的那一行换成输入框，回车提交、Esc 取消、失焦提交。
              if (editing && editing.id === t.id) {
                return h('input', {
                  key: t.id,
                  className: 'wilbot-rename',
                  value: editing.value,
                  autoFocus: true,
                  onChange: (e) => setEditing({ id: t.id, value: e.target.value }),
                  onKeyDown: (e) => {
                    if (e.key === 'Enter') {
                      if (typeof e.preventDefault === 'function') e.preventDefault()
                      void commitRename()
                    } else if (e.key === 'Escape') {
                      setEditing(null)
                    }
                  },
                  onBlur: () => void commitRename(),
                })
              }
              return h(
                'button',
                {
                  key: t.id,
                  type: 'button',
                  className: 'wilbot-row',
                  'data-active': t.id === activeId ? 'true' : 'false',
                  title: `${t.title || '（未命名话题）'}\n右键可改名 / 删除`,
                  onClick: () => onSwitch(t.id),
                  onContextMenu: (e) => openMenu(e, t.id),
                },
                h('span', { className: 'wilbot-row-main' }, t.title || '（未命名话题）'),
                h('span', { className: 'wilbot-row-meta' }, formatDay(t.createdAt)),
              )
            }),
            (topics || []).length === 0 ? h('div', { className: 'wilbot-card-sub' }, '还没有话题') : null,
            // 删除二次确认放在话题列表下方的独立块，避免行内堆叠把列表挤变形。
            armDelete
              ? h(
                  'div',
                  { className: 'wilbot-confirm' },
                  h(
                    'div',
                    { className: 'wilbot-confirm-text' },
                    `确认删除「${((topics || []).find((t) => t.id === armDelete) || {}).title || '（未命名话题）'}」？`,
                    h('br'),
                    '会话记录会从磁盘删掉，不可恢复。',
                  ),
                  h(
                    'div',
                    { className: 'wilbot-confirm-actions' },
                    h(
                      'button',
                      {
                        type: 'button',
                        className: 'wilbot-btn wilbot-btn-danger',
                        onClick: () => void doDelete(armDelete),
                      },
                      '删除',
                    ),
                    h(
                      'button',
                      { type: 'button', className: 'wilbot-btn', onClick: () => setArmDelete('') },
                      '取消',
                    ),
                  ),
                )
              : null,
          ),
        ),
        // 右键菜单本身：fixed 定位，点任何地方都关（mousedown 全局监听）。
        // maxHeight 是 openMenu 按「落点到窗口底还剩多少」现算的，双保险：
        // CSS 的 max-height: min(60vh,300px) 管常规情况，这里的行内值管贴边情况。
        menu && menuTopic
          ? h(
              'div',
              {
                className: 'wilbot-menu',
                style: menu.maxH
                  ? { left: `${menu.x}px`, top: `${menu.y}px`, maxHeight: `${menu.maxH}px` }
                  : { left: `${menu.x}px`, top: `${menu.y}px` },
                role: 'menu',
              },
              h(
                'button',
                {
                  type: 'button',
                  className: 'wilbot-menu-item',
                  onClick: () => startRename(menuTopic),
                },
                '改名',
              ),
              typeof onOpenTopicNative === 'function'
                ? h(
                    'button',
                    {
                      type: 'button',
                      className: 'wilbot-menu-item',
                      onClick: () => {
                        const id = menuTopic.id
                        setMenu(null)
                        onOpenTopicNative(id)
                      },
                    },
                    '在原生界面打开',
                  )
                : null,
              h('div', { className: 'wilbot-menu-sep' }),
              h(
                'button',
                {
                  type: 'button',
                  className: 'wilbot-menu-item',
                  'data-danger': 'true',
                  onClick: () => askDelete(menuTopic.id),
                },
                '删除话题',
              ),
            )
          : null,
      )
    }

    /* ==================================================================== */
    /* 输入框工具条（2026-11-15 用户：「我希望可以像qq一样有这个」）           */
    /* ==================================================================== */

    /* 表情：QQ 那排按钮里的 😊。DSH 没有表情面板的底层能力，这里只做「点一下
       往输入框里插一个字符」—— 不联网、不下载、不依赖任何表情包服务。
       选集刻意窄：常用社交表情 + 少量手势，够打字用，不铺满屏幕。 */
    const EMOJI_GROUPS = [
      { name: '常用', items: ['😀', '😄', '😁', '😊', '🙂', '😉', '😍', '😘', '😜', '🤔', '😅', '😂', '🤣', '😭', '😢', '😡', '🥺', '😴'] },
      { name: '手势', items: ['👍', '👎', '👏', '🙏', '🤝', '💪', '👌', '✌️', '👋', '🤞'] },
      { name: '其它', items: ['❤️', '🔥', '✨', '🎉', '💡', '✅', '❌', '⚠️', '⭐', '🚀'] },
    ]

    /**
     * 一条待发附件。
     *
     * 状态机（和官方 composer 同构）：
     *   选进来 → `uploading`（立刻开始传）→ `ready`（拿到 receiptId，可以发）
     *                                    ↘ `error`（就地显示原因，可删掉重来）
     *
     * 为什么选进来就传、而不是等点发送才传：大图要几秒，等点发送才转圈会让人以为卡死；
     * 而且官方 prompt 允许「只带附件、不带文字」，提前传完点发送是瞬时的。
     */
    function AttachmentChip({ item, onRemove }) {
      const uploading = item.status === 'uploading'
      const failed = item.status === 'error'
      const pct =
        uploading && item.total ? Math.min(100, Math.round((Number(item.loaded || 0) / item.total) * 100)) : 0
      return h(
        'div',
        {
          className: 'wilbot-chip-att',
          'data-kind': item.kind,
          'data-status': item.status || 'ready',
          title: item.error || item.name,
        },
        item.kind === 'image' && item.previewUrl
          ? h('img', { className: 'wilbot-chip-att-img', src: item.previewUrl, alt: item.name, draggable: 'false' })
          : h('span', { className: 'wilbot-chip-att-icon' }, item.kind === 'image' ? '🖼' : '📄'),
        h(
          'span',
          { className: 'wilbot-chip-att-main' },
          h('span', { className: 'wilbot-chip-att-name' }, item.name),
          h(
            'span',
            { className: 'wilbot-chip-att-sub' },
            failed
              ? item.error || '上传失败'
              : uploading
                ? pct
                  ? `上传中 ${pct}%`
                  : '上传中…'
                : formatBytes(item.bytes) || '已就绪',
          ),
        ),
        h(
          'button',
          {
            type: 'button',
            className: 'wilbot-chip-att-x',
            'aria-label': `移除 ${item.name}`,
            title: '不要这个了',
            onClick: () => onRemove(item.id),
          },
          '×',
        ),
      )
    }

    /**
     * 这次拖拽事件里到底有没有文件。
     *
     * 只有真拖文件才接管：拖一段选中的文字进来时 `types` 是 `['text/plain']`，
     * 那还该由 textarea 自己处理（插到光标处），抢过来反而不能用。
     * 有些浏览器在 dragenter 阶段 `files` 还是空的，所以先看 `types` 再退回看 `files`。
     */
    function hasFileDrag(e) {
      const dt = e && e.dataTransfer
      if (!dt) return false
      const types = dt.types
      if (types && typeof types.includes === 'function' && types.includes('Files')) return true
      if (types && typeof types.indexOf === 'function' && types.indexOf('Files') >= 0) return true
      return !!(dt.files && dt.files.length)
    }

    /**
     * 输入框上方那排按钮。
     *
     * 只做三样有底层支撑的：图片、文件、表情。
     * QQ 那排里还有截图/语音/邮件 —— DSH 没有任何对应能力，硬做只能骗人，
     * 所以干脆不摆按钮（用户 2026-11-15 问过一轮，当时就说清了这三档）。
     */
    function ComposerTools({
      disabled,
      imageDisabled,
      fileDisabled,
      onPickImages,
      onPickFiles,
      onPickEmoji,
      stickers,
      stickerBusy,
      stickerMsg,
      onPickSticker,
      onAddStickers,
      onRemoveSticker,
    }) {
      const imgRef = useRef(null)
      const fileRef = useRef(null)
      const stkRef = useRef(null)
      const [emoji, setEmoji] = useState(false)
      // 浮层里两页：'emoji' 一排字符 / 'stk' 表情包（内置 + 我的）。
      const [pane, setPane] = useState('emoji')
      // 拖图到表情包区域时的高亮计数（不用 boolean：拖过子元素会连发 leave）。
      const [drag, setDrag] = useState(0)
      const boxRef = useRef(null)
      // 没传 imageDisabled/fileDisabled 时退回统一开关，调用方少写两个参数也不出错。
      const noImage = imageDisabled === undefined ? !!disabled : !!imageDisabled
      const noFile = fileDisabled === undefined ? !!disabled : !!fileDisabled

      useEffect(() => {
        if (!emoji) return undefined
        const onDown = (e) => {
          const node = boxRef.current
          if (node && node.contains && node.contains(e.target)) return
          setEmoji(false)
        }
        const onKey = (e) => {
          if (e.key === 'Escape') setEmoji(false)
        }
        document.addEventListener('mousedown', onDown)
        document.addEventListener('keydown', onKey)
        return () => {
          document.removeEventListener('mousedown', onDown)
          document.removeEventListener('keydown', onKey)
        }
      }, [emoji])

      const btn = (key, label, title, onClick, off) =>
        h(
          'button',
          {
            key,
            type: 'button',
            className: 'wilbot-tool',
            title,
            'aria-label': title,
            disabled: !!off,
            onClick,
          },
          label,
        )

      return h(
        'div',
        { className: 'wilbot-tools', ref: boxRef },
        // 两个隐藏的 input 常驻：点按钮只是触发它们，不用每次点击都新建 DOM 节点。
        h('input', {
          ref: imgRef,
          type: 'file',
          accept: IMAGE_MEDIA_TYPES.join(','),
          multiple: true,
          className: 'wilbot-tool-input',
          onChange: (e) => {
            const files = Array.from((e.target && e.target.files) || [])
            // 选完立刻清空 value：同一个文件选第二次也得能触发 onChange。
            if (e.target) e.target.value = ''
            if (files.length) onPickImages(files)
          },
        }),
        h('input', {
          ref: fileRef,
          type: 'file',
          multiple: true,
          className: 'wilbot-tool-input',
          onChange: (e) => {
            const files = Array.from((e.target && e.target.files) || [])
            if (e.target) e.target.value = ''
            if (files.length) onPickFiles(files)
          },
        }),
        btn(
          'img',
          h(ComposerImageIcon, null),
          '发图片（也可以直接粘贴或拖进来）',
          () => {
            if (imgRef.current) imgRef.current.click()
          },
          noImage,
        ),
        btn(
          'file',
          h(ComposerFileIcon, null),
          '发文件',
          () => {
            if (fileRef.current) fileRef.current.click()
          },
          noFile,
        ),
        btn('emoji', h(ComposerEmojiIcon, null), '表情', () => setEmoji((v) => !v), !!disabled),
        emoji
          ? h(
              'div',
              { className: 'wilbot-emoji', role: 'dialog', 'aria-label': '表情' },
              // 两页页签。表情包那一页的角标显示总张数（内置 + 我的），
              // 让人一眼知道里面有多少东西，不用点开数。
              h(
                'div',
                { className: 'wilbot-emoji-tabs' },
                h(
                  'button',
                  {
                    type: 'button',
                    className: 'wilbot-emoji-tab',
                    'data-active': pane === 'emoji' ? 'true' : 'false',
                    onClick: () => setPane('emoji'),
                  },
                  '表情',
                ),
                h(
                  'button',
                  {
                    type: 'button',
                    className: 'wilbot-emoji-tab',
                    'data-active': pane === 'stk' ? 'true' : 'false',
                    onClick: () => setPane('stk'),
                  },
                  '表情包',
                  h('span', { className: 'wilbot-emoji-tab-count' }, String((stickers && stickers.builtin ? stickers.builtin.length : 0) + (stickers && stickers.mine ? stickers.mine.length : 0))),
                ),
              ),
              pane === 'emoji'
                ? EMOJI_GROUPS.map((group) =>
                    h(
                      'div',
                      { key: group.name, className: 'wilbot-emoji-group' },
                      h('div', { className: 'wilbot-emoji-title' }, group.name),
                      h(
                        'div',
                        { className: 'wilbot-emoji-grid' },
                        group.items.map((ch) =>
                          h(
                            'button',
                            {
                              key: ch,
                              type: 'button',
                              className: 'wilbot-emoji-btn',
                              onClick: () => {
                                onPickEmoji(ch)
                                setEmoji(false)
                              },
                            },
                            ch,
                          ),
                        ),
                      ),
                    ),
                  )
                : h(
                    'div',
                    {
                      className: 'wilbot-stk-drop',
                      'data-drag': drag > 0 ? 'true' : 'false',
                      onDragEnter: (e) => {
                        if (e && e.preventDefault) e.preventDefault()
                        setDrag((n) => n + 1)
                      },
                      onDragOver: (e) => {
                        // 不 preventDefault 浏览器不会触发 drop。
                        if (e && e.preventDefault) e.preventDefault()
                        if (e && e.dataTransfer) e.dataTransfer.dropEffect = 'copy'
                      },
                      onDragLeave: () => setDrag((n) => (n > 0 ? n - 1 : 0)),
                      onDrop: (e) => {
                        if (e && e.preventDefault) e.preventDefault()
                        setDrag(0)
                        const files = Array.from((e && e.dataTransfer && e.dataTransfer.files) || [])
                        if (files.length) onAddStickers(files)
                      },
                    },
                    h(
                      'div',
                      { className: 'wilbot-stk-bar' },
                      h(
                        'span',
                        { className: 'wilbot-stk-note' },
                        String((stickers && stickers.builtin ? stickers.builtin.length : 0) + (stickers && stickers.mine ? stickers.mine.length : 0)),
                        ' 张 · 拖图进来也能加',
                      ),
                      h('input', {
                        ref: stkRef,
                        type: 'file',
                        accept: IMAGE_MEDIA_TYPES.join(','),
                        multiple: true,
                        className: 'wilbot-tool-input',
                        onChange: (e) => {
                          const files = Array.from((e.target && e.target.files) || [])
                          if (e.target) e.target.value = ''
                          if (files.length) onAddStickers(files)
                        },
                      }),
                      h(
                        'button',
                        {
                          type: 'button',
                          className: 'wilbot-stk-add',
                          disabled: !!stickerBusy,
                          onClick: () => {
                            if (stkRef.current) stkRef.current.click()
                          },
                        },
                        stickerBusy ? '处理中…' : '＋ 导入',
                      ),
                    ),
                    // 内置（只读）排前面：装好插件不用做任何事就有得用，
                    // 自己导入的跟在后面。
                    h(
                      'div',
                      { className: 'wilbot-stk-grid' },
                      (stickers && stickers.builtin ? stickers.builtin : []).map((it) =>
                        h(
                          'button',
                          {
                            key: it.id,
                            type: 'button',
                            className: 'wilbot-stk',
                            title: it.name || it.file,
                            disabled: !!stickerBusy,
                            onClick: () => onPickSticker({ ...it, builtin: true }),
                          },
                          h('img', {
                            src: `${API}/stickers/raw?builtin=${encodeURIComponent(it.file)}`,
                            alt: it.name || it.file,
                            draggable: false,
                            loading: 'lazy',
                          }),
                        ),
                      ),
                      (stickers && stickers.mine ? stickers.mine : []).map((it) =>
                        h(
                          'div',
                          {
                            key: it.id,
                            className: 'wilbot-stk',
                            title: it.name || it.id,
                            // 「我的」那批是 div 不是 button（里面还要放一个删除按钮，
                            // button 嵌 button 是非法 HTML），所以自己挂 role + 键盘。
                            role: 'button',
                            tabIndex: 0,
                            'aria-disabled': stickerBusy ? 'true' : 'false',
                            onClick: () => {
                              if (!stickerBusy) onPickSticker(it)
                            },
                            onKeyDown: (e) => {
                              if (!stickerBusy && (e.key === 'Enter' || e.key === ' ')) {
                                if (e.preventDefault) e.preventDefault()
                                onPickSticker(it)
                              }
                            },
                          },
                          h('img', {
                            src: `${API}/stickers/raw?id=${encodeURIComponent(it.id)}`,
                            alt: it.name || it.id,
                            draggable: false,
                            loading: 'lazy',
                          }),
                          h(
                            'button',
                            {
                              type: 'button',
                              className: 'wilbot-stk-del',
                              title: '删掉这张',
                              onClick: (e) => {
                                if (e && e.stopPropagation) e.stopPropagation()
                                onRemoveSticker(it.id)
                              },
                            },
                            '×',
                          ),
                        ),
                      ),
                    ),
                    stickerMsg && stickerMsg.text
                      ? h(
                          'div',
                          { className: 'wilbot-emoji-msg', 'data-kind': stickerMsg.kind === 'error' ? 'error' : 'ok' },
                          stickerMsg.text,
                        )
                      : null,
                  ),
            )
          : null,
      )
    }

    /* ==================================================================== */
    /* 聊天分区                                                              */
    /* ==================================================================== */

    function ChatPartition({ services, benchOpen, onToggleBench, backdrop, onBackdropChange }) {
      const sessions = services && services.sessions
      const remote = services && services.remote
      const api = services && services.api
      // 官方上传服务。缺了它（旧宿主）工具条上的图片/文件按钮自动隐藏，
      // 表情还能用 —— 纯前端的东西不依赖任何服务。
      const fileUpload = services && services.fileUpload

      const [booted, setBooted] = useState(false)
      const [bootError, setBootError] = useState('')
      const [record, setRecord] = useState({ mainSessionId: '', cwd: '', topics: [] })
      const [list, setList] = useState({ ids: [], byId: {}, phase: 'pending' })
      const [activeId, setActiveId] = useState('')
      const [messages, setMessages] = useState([])
      const [live, setLive] = useState({ active: false, text: '', tools: [] })
      const [error, setError] = useState('')
      const [draft, setDraft] = useState('')
      const [busy, setBusy] = useState(false)
      const [catalog, setCatalog] = useState(null)
      const [credits, setCredits] = useState(null)
      const [bench, setBench] = useState({ loading: true, error: '', data: null })
      const [switchBusy, setSwitchBusy] = useState(false)
      // 头像：`{ user: meta|null, assistant: meta|null }`，null = 还没自定义（前端走首字生成）。
      // 像素不走这里，`<Avatar>` 用 <img src="/avatar/raw?kind=...&v=updatedAt"> 直连。
      const [avatars, setAvatars] = useState({})
      // 放大查看头像：`{ kind, name, meta }`，null = 没开。
      // 放在 ChatPartition 而不是每个 Avatar 里，是为了全页只允许开一个弹层。
      const [zoom, setZoom] = useState(null)
      // 待发附件（2026-11-15）。选进来就开始传，发出去之前一直挂在输入框上方。
      const [attachments, setAttachments] = useState([])
      // 拖拽文件到整块聊天区时的高亮计数（同 AvatarPicker 用计数器，不用 boolean）。
      const [dropDepth, setDropDepth] = useState(0)

      const listRef = useRef(null)
      const activeRef = useRef('')
      listRef.current = list
      activeRef.current = activeId

      const rows = list && list.byId ? list.byId : {}
      const activeRow = activeId ? rows[activeId] : undefined
      const topics = record.topics || []

      /* ---- 列表快照订阅（与主界面同一份数据） ---- */
      useEffect(() => {
        const store = sessions && sessions.list
        if (!store || typeof store.getSnapshot !== 'function') return undefined
        const read = () => setList(store.getSnapshot())
        read()
        let off
        if (typeof store.subscribe === 'function') off = store.subscribe(read)
        if (typeof sessions.refresh === 'function') {
          try {
            void sessions.refresh()
          } catch {}
        }
        return () => {
          try {
            if (typeof off === 'function') off()
          } catch {}
        }
      }, [sessions])

      /* ---- 模型目录（一次性） ---- */
      const loadCatalog = useCallback(async () => {
        if (!remote || typeof remote.modelCatalog !== 'function') return
        try {
          const result = await remote.modelCatalog()
          if (result && result.ok === true) setCatalog(result.value)
        } catch {}
      }, [remote])

      useEffect(() => {
        void loadCatalog()
      }, [loadCatalog])

      /* ---- 工作台数据 ---- */
      const loadBench = useCallback(async () => {
        try {
          const data = await callApi('/workbench')
          setBench({ loading: false, error: '', data })
        } catch (e) {
          setBench({ loading: false, error: String((e && e.message) || e), data: null })
        }
      }, [])

      useEffect(() => {
        void loadBench()
      }, [loadBench])

      /* ---- 附件：选进来就开始传 ------------------------------------------
         图片走 `fileUpload.uploadImage`（Host 会顺手记下宽高，历史里能直接渲染成图），
         其它文件走 `fileUpload.upload`。两者都回 `{ok, value:{receiptId, ...}}`，
         发消息时把 receiptId 带上才算「附上了」。

         为什么不把图片直接塞进 prompt（官方也允许 `{type:'image', data:base64}`）：
         那样每发一次都要把整张图塞进消息体，几 MB 的截图会把请求拖很久；
         走上传只传一个回执 ID，发送是瞬时的。
         官方 composer 也是这么分的：上传成功用 `{type:'file', receiptId}`，
         没传成功的图才退回内联 base64。 */
      const uploadsRef = useRef(null)
      if (!uploadsRef.current) uploadsRef.current = new Map()

      const patchAttachment = useCallback((id, patch) => {
        setAttachments((prev) => prev.map((it) => (it.id === id ? { ...it, ...patch } : it)))
      }, [])

      const uploadOne = useCallback(
        async (item, sessionId) => {
          const svc = fileUpload
          if (!svc || typeof svc.uploadImage !== 'function' || typeof svc.upload !== 'function') {
            patchAttachment(item.id, { status: 'error', error: '当前宿主没有上传能力' })
            return
          }
          const controller = typeof AbortController === 'function' ? new AbortController() : null
          if (controller && uploadsRef.current) uploadsRef.current.set(item.id, controller)
          const onProgress = (p) => {
            const loaded = Number((p && p.loaded) || 0)
            const total = Number((p && p.total) || item.bytes || 0)
            patchAttachment(item.id, { status: 'uploading', loaded, total })
          }
          try {
            const name = item.file && item.file.name ? item.file.name : undefined
            const result =
              item.kind === 'image'
                ? await svc.uploadImage(
                    sessionId,
                    item.file,
                    item.mediaType || 'image/png',
                    name,
                    controller ? controller.signal : undefined,
                    onProgress,
                  )
                : await svc.upload(
                    sessionId,
                    item.file,
                    name,
                    controller ? controller.signal : undefined,
                    onProgress,
                  )
            if (!result || result.ok === false) {
              const err = (result && result.error) || {}
              throw new Error(err.message || '上传失败')
            }
            const value = (result && result.value) || {}
            if (!value.receiptId) throw new Error('上传没有回执')
            const meta = value.image || value.file || {}
            patchAttachment(item.id, {
              status: 'ready',
              receiptId: String(value.receiptId),
              bytes: Number(meta.bytes || item.bytes || 0),
              error: '',
            })
          } catch (e) {
            if (controller && controller.signal.aborted) return
            if (e && e.name === 'AbortError') return
            patchAttachment(item.id, { status: 'error', error: String((e && e.message) || e) })
          } finally {
            if (uploadsRef.current) uploadsRef.current.delete(item.id)
          }
        },
        [fileUpload, patchAttachment],
      )

      /** 把选/拖/粘贴进来的文件挂到待发列表，并立刻开始上传。 */
      const addFiles = useCallback(
        (files) => {
          const list = Array.from(files || []).filter(Boolean)
          if (!list.length) return
          const target = activeRef.current || ''
          if (!target) {
            setError('会话还没准备好，稍等一下再发')
            return
          }
          setError('')
          const added = []
          for (const file of list) {
            const mediaType = String(file.type || '')
            // 只有官方认的四种图片走 uploadImage，其它（bmp/tiff/svg…）当普通文件发，
            // 别硬塞进 uploadImage 里等它抛 UnsupportedImageMediaTypeError。
            const kind = IMAGE_MEDIA_TYPES.includes(mediaType) ? 'image' : 'file'
            added.push({
              id: `att-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`,
              kind,
              file,
              name: file.name || (kind === 'image' ? '图片' : '文件'),
              bytes: Number(file.size || 0),
              mediaType,
              status: 'uploading',
              loaded: 0,
              total: Number(file.size || 0),
              receiptId: '',
              error: '',
              previewUrl: '',
            })
          }
          setAttachments((prev) => prev.concat(added))
          for (const item of added) {
            if (item.kind === 'image') {
              void readFileAsDataUrl(item.file)
                .then((url) => patchAttachment(item.id, { previewUrl: url }))
                .catch(() => {})
            }
            void uploadOne(item, target)
          }
        },
        [uploadOne, patchAttachment],
      )

      /** 去掉一条待发附件（上传中的顺手取消，别让它在后台白跑）。 */
      const removeAttachment = useCallback((id) => {
        const controller = uploadsRef.current ? uploadsRef.current.get(id) : null
        if (controller && typeof controller.abort === 'function') {
          try {
            controller.abort()
          } catch {}
        }
        if (uploadsRef.current) uploadsRef.current.delete(id)
        setAttachments((prev) => prev.filter((it) => it.id !== id))
      }, [])

      /** 表情：追加到草稿末尾。不做「插到光标处」——textarea 受控组件里
          维护 selectionStart 得额外存一份光标位置，容易在受控重渲染后错位；
          表情基本都是连着打，追加足够用。 */
      const insertEmoji = useCallback((ch) => {
        setDraft((prev) => `${prev || ''}${ch}`)
      }, [])

      /* ---- 表情包图库（用户 2026-11-28 点单） ----------------------------
         内置那批随插件包走（`assets/stickers/`，只读），自己导入的在
         `plugins-data/wilbot/stickers/`（能删）。界面上拼成一个网格，
         不让人感知到是两个库 —— 只有「我的」那张会冒出删除按钮。 */
      const [stk, setStk] = useState({ builtin: [], mine: [], limits: { maxBytes: 2097152, maxCount: 60 }, builtinName: '' })
      const [stkBusy, setStkBusy] = useState(false)
      const [stkMsg, setStkMsg] = useState(null)
      // 拖图到表情包区域的高亮计数（和头像一样用计数器，不用 boolean）。
      const [stkDrag, setStkDrag] = useState(0)

      const loadStickers = useCallback(async () => {
        try {
          const data = await getApi('/stickers')
          if (data && Array.isArray(data.builtin)) setStk(data)
        } catch {
          // 读不到就空着，不影响 emoji 那一页。
        }
      }, [])

      useEffect(() => {
        void loadStickers()
      }, [loadStickers])

      /** 导入一批图到「我的」。逐张转 dataUrl 再 POST，失败一张不拦后面的。 */
      const addStickers = useCallback(
        async (files) => {
          const list = Array.from(files || []).filter(Boolean)
          if (!list.length) return
          const limit = Number(stk.limits && stk.limits.maxBytes) || 2 * 1024 * 1024
          setStkBusy(true)
          setStkMsg(null)
          let added = 0
          const fails = []
          for (const file of list) {
            try {
              if (!IMAGE_MEDIA_TYPES.includes(String(file.type || ''))) {
                fails.push(`${file.name || '这个文件'} 不是 png/jpeg/webp/gif`)
                continue
              }
              if (Number(file.size || 0) > limit) {
                fails.push(`${file.name || '这张图'} 超过 ${Math.round(limit / 1024 / 1024)}MB`)
                continue
              }
              const dataUrl = await readFileAsDataUrl(file)
              const data = await postApi('/stickers', { dataUrl, name: String(file.name || '').replace(/\.[^.]+$/, '') })
              if (data && Array.isArray(data.mine)) setStk(data)
              added += 1
            } catch (e) {
              fails.push(`${file.name || '这张图'}：${String((e && e.message) || e)}`)
            }
          }
          setStkBusy(false)
          if (added) setStkMsg({ kind: 'ok', text: `已导入 ${added} 张` })
          if (fails.length) setStkMsg({ kind: 'error', text: fails.slice(0, 2).join('；') })
        },
        [stk.limits],
      )

      const removeSticker = useCallback(async (id) => {
        setStkMsg(null)
        try {
          const data = await callApi(`/stickers?id=${encodeURIComponent(id)}`, { method: 'DELETE' })
          if (data && Array.isArray(data.mine)) setStk(data)
        } catch (e) {
          setStkMsg({ kind: 'error', text: String((e && e.message) || e) })
        }
      }, [])

      /** 点一张表情 → 走官方上传通道变成待发附件（不直接发出去）。 */
      const pickSticker = useCallback(
        async (item) => {
          if (!item) return
          const target = activeRef.current || ''
          if (!target) {
            setStkMsg({ kind: 'error', text: '会话还没准备好，稍等一下' })
            return
          }
          setStkBusy(true)
          setStkMsg(null)
          try {
            const url = item.builtin
              ? `${API}/stickers/raw?builtin=${encodeURIComponent(item.file)}`
              : `${API}/stickers/raw?id=${encodeURIComponent(item.id)}`
            const res = await fetch(url)
            if (!res.ok) throw new Error(`取图失败（HTTP ${res.status}）`)
            const blob = await res.blob()
            const mime = String(blob.type || item.mime || 'image/webp')
            const name = `${item.name || item.id}.${mime.includes('png') ? 'png' : mime.includes('gif') ? 'gif' : 'webp'}`
            let file = blob
            // File 构造在旧宿主/测试环境里可能不存在 —— 退化成给 Blob 挂个 name。
            try {
              file = new File([blob], name, { type: mime })
            } catch {
              try {
                Object.defineProperty(blob, 'name', { value: name })
              } catch {}
            }
            addFiles([file])
            setStkMsg({ kind: 'ok', text: '已加到待发' })
          } catch (e) {
            setStkMsg({ kind: 'error', text: String((e && e.message) || e) })
          } finally {
            setStkBusy(false)
          }
        },
        [addFiles],
      )

      /* ---- WorkBuddy 积分：进面板取一次，之后每 60 秒刷一次，
              页面不可见时跳过，卸载时清掉定时器。 ---- */
      useEffect(() => {
        let alive = true
        const tick = async () => {
          if (!alive) return
          try {
            if (typeof document !== 'undefined' && document.visibilityState === 'hidden') return
          } catch {}
          const next = await fetchCredits()
          if (alive) setCredits(next)
        }
        void tick()
        const timer = setInterval(() => void tick(), 60000)
        // Node 里（冒烟测试）这个定时器会挂住进程；浏览器里没有 unref，忽略即可。
        try {
          if (timer && typeof timer.unref === 'function') timer.unref()
        } catch {}
        return () => {
          alive = false
          clearInterval(timer)
        }
      }, [])

      /* ---- 启动：恢复常驻会话，没有就开一个 ---- */
      useEffect(() => {
        let cancelled = false
        const run = async () => {
          try {
            const saved = await callApi('/session')
            if (cancelled) return
            setRecord(saved)
            // /session 顺带把头像元信息带回来了，别再单独打一次 /avatar。
            if (saved && saved.avatars) setAvatars(saved.avatars)

            let sessionId = (saved && saved.mainSessionId) || ''
            let cwd = (saved && saved.cwd) || ''

            // 用 remote.list 核对这条会话还在不在（列表快照可能还没就绪）。
            let items = []
            try {
              const listed = await remote.list({})
              items = listed && listed.ok ? (listed.value && listed.value.items) || [] : []
            } catch {}
            const alive = sessionId && items.some((it) => it && it.sessionId === sessionId)

            // 没有登记过 cwd 时才去猜 —— 但**绝不能**借用「列表里第一条会话」的 cwd。
            // 2026-11-25 用户在手机上装完 wilbot，面板一打开，他的原工作区里就凭空
            // 多出一个会话：因为下面这行 fallback 把「列表里第一条会话」的目录当成了
            // wilbot 的目录，随后 sessions.create({ cwd }) 就照着它建在了原工作区。
            // wilbot 的会话该落在它自己的 home —— Host 的 /session 会带回来，
            // 而且 bootstrapHome() 在插件载入时已经把这个目录建好了。
            if (!cwd) cwd = (saved && saved.home) || ''

            if (!alive) {
              if (typeof sessions.create !== 'function') throw new Error('sessions.create 不可用')
              // 建在哪：**永远优先 wilbot 自己的 home**。
              // 2026-11-25 用户报「手机上装完，原工作区凭空多出一个会话」——
              // 就是因为这里用了 cwd（它可能来自旧的登记、也可能被下面的兜底
              // 猜成了「列表第一条的目录」），于是会话被建到了别人的工作区里。
              const createCwd = (saved && saved.home) || cwd
              // 已经有一条落在同一目录里的空会话，就接管它，别再建一条 ——
              // 换设备 / 清过登记表时，侧栏里不该越攒越多同样的空会话。
              const reuse =
                createCwd &&
                items.find(
                  (it) =>
                    it &&
                    it.sessionId &&
                    it.origin !== 'subagent' &&
                    it.blank === true &&
                    it.cwd === createCwd,
                )
              sessionId = reuse ? reuse.sessionId : await sessions.create(createCwd ? { cwd: createCwd } : {})
              if (cancelled) return
              const next = await postApi('/session/main', { sessionId, cwd: createCwd, title: '当前话题' })
              if (cancelled) return
              setRecord(next)
            } else if (cwd && cwd !== saved.cwd) {
              try {
                const next = await postApi('/session/main', {
                  sessionId,
                  cwd,
                  title: (saved.topics || []).find((t) => t.id === sessionId)?.title || '当前话题',
                })
                if (!cancelled) setRecord(next)
              } catch {}
            }

            if (cancelled) return
            setActiveId(sessionId)
            setBooted(true)
          } catch (e) {
            if (cancelled) return
            setBootError(String((e && e.message) || e))
            setBooted(true)
          }
        }
        void run()
        return () => {
          cancelled = true
        }
      }, [remote, sessions])

      /* ---- 跟随当前话题的消息流 ---- */
      useEffect(() => {
        if (!activeId || !remote || typeof remote.follow !== 'function') return undefined
        let cancelled = false
        const ac = new AbortController()

        setMessages([])
        setLive({ active: false, text: '', tools: [] })
        setError('')

        /*
         * 「插件派给模型的任务」这一轮不显示。
         *
         * 2026-11-26 用户截图问「这个是什么」：聊天流里连续三条「本组整理完成」。
         * 根因是 meow-memory 会把 dream/reflect 任务当成一条 user/message 注入会话
         * （source.kind = 'plugin:meow-memory'，正文以 `[meow-memory-dream]` 开头），
         * 而那条提示词的最后一句就是「完成后直接回复"本组整理完成"」。
         * 我们早就把这类注入消息本身过滤掉了（见 eventToMessage 里的 kind 判断），
         * 但**模型的回答是普通 assistant/message，没有来源标记** —— 于是它被当成
         * 正常回复显示出来。用户看到的是自己的 AI 在自言自语记日记。
         *
         * 所以这里按「轮」静音：收到这类任务注入 → 本轮后续的 assistant 消息全丢；
         * 遇到 turn/end 或一条真正的用户消息就解除。用用户消息兜底是必须的 ——
         * 万一注入的轮没跑起来（例如已整理过被跳过），静音状态不能一直挂着，
         * 否则会把下一轮真实回答也吞掉。
         */
        const TASK_INJECTION = /^\[meow-memory-(?:dream|reflect)\]/
        let muteTask = false
        /** 事件 → 该渲染的消息（null = 不渲染）。顺序敏感，snapshot 与实时流共用。 */
        const ingest = (event) => {
          if (!event || !event.type) return null
          if (event.type === 'turn/end') {
            muteTask = false
            return null
          }
          if (event.type === 'user/message') {
            const kind = event?.data?.source?.kind
            if (kind === undefined || kind === 'user') {
              muteTask = false
              return eventToMessage(event)
            }
            const text = (Array.isArray(event?.data?.content) ? event.data.content : [])
              .filter((b) => b && b.type === 'text' && typeof b.text === 'string')
              .map((b) => b.text)
              .join('')
            if (TASK_INJECTION.test(text.trim())) muteTask = true
            return null
          }
          if (event.type === 'assistant/message' && muteTask) return null
          return eventToMessage(event)
        }

        const run = async () => {
          try {
            const stream = await remote.follow(
              {
                address: { kind: 'session', sessionId: activeId },
                activate: true,
                assistantStream: true,
                maxMessages: 200,
              },
              ac.signal,
            )
            for await (const frame of stream) {
              if (cancelled) break
              if (!frame || !frame.type) continue

              if (frame.type === 'snapshot') {
                const items = []
                for (const rec of Array.isArray(frame.records) ? frame.records : []) {
                  const msg = ingest(rec && rec.event)
                  if (msg) items.push(msg)
                }
                setMessages(appendMessages([], items))
                setLive({ active: false, text: '', tools: [] })
                continue
              }

              if (frame.type === 'assistant-stream') {
                const chunk = frame.frame && frame.frame.chunk
                if (!chunk) continue
                // 静音轮里连光标都别闪：那不是回答用户。
                if (muteTask) continue
                if (chunk.type === 'text-delta') {
                  const add = String(chunk.text || '')
                  setLive((prev) => ({ ...prev, active: true, text: prev.text + add }))
                } else if (chunk.type === 'tool-call-delta' && chunk.name) {
                  const name = String(chunk.name)
                  setLive((prev) =>
                    prev.tools.includes(name)
                      ? { ...prev, active: true }
                      : { ...prev, active: true, tools: prev.tools.concat([name]) },
                  )
                }
                continue
              }

              if (frame.type === 'event') {
                const event = frame.event
                if (!event) continue
                if (event.type === 'assistant/message') {
                  setLive({ active: false, text: '', tools: [] })
                }
                const msg = ingest(event)
                if (msg) setMessages((prev) => appendMessages(prev, [msg]))
              }
            }
          } catch (e) {
            if (cancelled) return
            const why = String((e && e.message) || e)
            if (/abort/i.test(why)) return
            setError(why)
          }
        }

        void run()
        return () => {
          cancelled = true
          try {
            ac.abort()
          } catch {}
        }
      }, [activeId, remote])

      /* ---- 切换话题时刷新工作台 ---- */
      useEffect(() => {
        if (!activeId) return
        void loadBench()
      }, [activeId, loadBench])

      /* ---- 发送 ----
         2026-11-15 起支持带附件：`content` 顺序照官方来（附件在前、文字在后），
         附件只传回执 `{type:'file', receiptId}` —— 图片走 uploadImage 已经在 Host
         那边登记成图了，这里再塞 base64 只会让请求变大。
         纯附件（不打字）也能发：Host 的校验是「有非空文本 or 有附件」即通过。 */
      const send = useCallback(async () => {
        const text = String(draft || '').trim()
        if (!activeId || !remote || busy) return
        const ready = attachments.filter((it) => it.status === 'ready' && it.receiptId)
        const pending = attachments.filter((it) => it.status === 'uploading')
        if (!text && ready.length === 0) {
          // 还有在传的附件时，别让人以为按了没反应。
          if (pending.length) setError('还在上传，稍等一下再发')
          return
        }
        if (pending.length) {
          setError('还在上传，稍等一下再发')
          return
        }
        const broken = attachments.filter((it) => it.status === 'error')
        if (broken.length) {
          setError(`有 ${broken.length} 个附件没传上去，先删掉或者重选`)
          return
        }
        setBusy(true)
        setError('')
        const sentAttachments = ready
        setDraft('')
        setAttachments([])
        try {
          const content = [
            ...ready.map((it) => ({ type: 'file', receiptId: it.receiptId })),
            ...(text ? [{ type: 'text', text }] : []),
          ]
          const result = await remote.prompt({
            requestId: makeRequestId(),
            sessionId: activeId,
            mode: 'queue',
            content,
            clientTimeZone: clientTimeZone(),
          })
          if (result && result.ok === false) {
            const err = result.error || {}
            throw new Error(`${err.code || 'error'}: ${err.message || '发送失败'}`)
          }
        } catch (e) {
          setError(String((e && e.message) || e))
          // 发失败了把刚清掉的东西放回去：文字、附件都得还回去，不然要重传一遍。
          setDraft(text)
          setAttachments(sentAttachments)
        } finally {
          setBusy(false)
        }
      }, [draft, activeId, remote, busy, attachments])

      /* ---- 新话题 ---- */
      const newTopic = useCallback(async () => {
        if (!sessions || typeof sessions.create !== 'function') return
        setSwitchBusy(true)
        setError('')
        try {
          // 新话题落在 wilbot 自己的目录（Host 的 /session 会带回来 home）。
          // home 为空时才退回当前话题的 cwd —— 至少不会建到一个不存在的地方。
          const cwd = (record && record.home) || (record && record.cwd) || (activeRow && activeRow.cwd) || ''
          const sessionId = await sessions.create(cwd ? { cwd } : {})
          if (!sessionId) throw new Error('新建会话失败')
          // 不再传 title：新话题的名字由 DSH 原生 session-title 生成（首条消息后就有了）。
          const next = await postApi('/session/topic', { sessionId, cwd })
          setRecord(next)
          setActiveId(sessionId)
          // 新话题要立刻从原生侧栏消失（用户 2026-12-02 的要求：wilbot 是更高一层的
          // 区域，不该在原生工作区列表里再出现一份）。Host 的 /session/topic 不回名单，
          // 所以这里手动加一条，下次拉 /session 会覆盖成权威版本。
          rememberHiddenSession(sessionId)
        } catch (e) {
          setError(String((e && e.message) || e))
        } finally {
          setSwitchBusy(false)
        }
      }, [sessions, record, activeRow])

      /* ---- 切换话题 ---- */
      const switchTopic = useCallback(
        (sessionId) => {
          if (!sessionId || sessionId === activeId) return
          setActiveId(sessionId)
          void postApi('/session/select', { sessionId })
            .then((next) => setRecord(next))
            .catch(() => {})
        },
        [activeId],
      )

      /* ---- 给某条话题改名 ----
         只改 wilbot 登记表里的标题（Host 的 /session/title），不动 DSH 会话 header。
         改完把 next 写回 record，面板立刻刷新，不用等下一次 /session。 */
      const renameTopic = useCallback(
        async (sessionId, title) => {
          if (!sessionId) return
          const text = String(title || '').trim()
          if (!text) return
          try {
            const next = await postApi('/session/title', { sessionId, title: text })
            setRecord(next)
          } catch (e) {
            setError(String((e && e.message) || e))
          }
        },
        [],
      )

      /* ---- 头像：换图 / 退回自动生成 ----
         dataUrl 由 AvatarPicker 用 FileReader 读好再传进来；
         Host 侧的 POST /avatar 会做三道闸（kind 白名单 / MIME / 2MB），
         失败时抛异常，由 AvatarPicker 就地显示，不弹全局错误条。 */
      const uploadAvatar = useCallback(async (kind, dataUrl) => {
        const result = await postApi('/avatar', { kind, dataUrl })
        if (result && result.avatars) setAvatars(result.avatars)
      }, [])

      const resetAvatar = useCallback(async (kind) => {
        const result = await callApi(`/avatar?kind=${encodeURIComponent(kind)}`, { method: 'DELETE' })
        if (result && result.avatars) setAvatars(result.avatars)
      }, [])

      /* ---- 背景（2026-11-25） ----
         状态在 WilbotPage 上（因为要铺整页），这里只负责把用户的动作
         转发出去。三个动作打到三个不同端点：
           改预设/浓度 → POST /backdrop（小 JSON）
           传图        → POST /backdrop/image（几 MB base64，单独放宽 body 上限）
           删图        → DELETE /backdrop/image
         不做乐观更新 —— 背景是纯展示，慢半秒没感觉，但状态和磁盘不一致
         会让人以为「点了没反应」。 */
      const saveBackdrop = useCallback(
        async (patch) => {
          if (typeof onBackdropChange === 'function') await onBackdropChange(patch)
        },
        [onBackdropChange],
      )

      const uploadBackdrop = useCallback(
        async (dataUrl) => {
          if (typeof onBackdropChange === 'function') await onBackdropChange({ dataUrl })
        },
        [onBackdropChange],
      )

      const removeBackdrop = useCallback(async () => {
        if (typeof onBackdropChange === 'function') await onBackdropChange({ removeImage: true })
      }, [onBackdropChange])

      /* ---- 真删一条话题 ----
         走 Host 的 /session/delete：停 agent → flush → detach → 删磁盘目录 →
         从登记表移除。删的是当前话题时，切到剩下第一条。 */
      const deleteTopic = useCallback(
        async (sessionId) => {
          if (!sessionId) return
          setSwitchBusy(true)
          setError('')
          try {
            const next = await postApi('/session/delete', { sessionId })
            setRecord(next)
            // 会话已经删掉了，选择器里不该再留它的 id（留着只是白占字符，
            // 但一旦 DSH 复用了同一个 id，就会把无辜的新会话也藏掉）。
            forgetHiddenSession(sessionId)
            if (activeId === sessionId) {
              const fallback = next && next.mainSessionId ? next.mainSessionId : ''
              setActiveId(fallback)
            }
            void loadBench()
          } catch (e) {
            setError(String((e && e.message) || e))
          } finally {
            setSwitchBusy(false)
          }
        },
        [activeId, loadBench],
      )

      /* ---- 在原生会话界面打开当前话题 ----
         话题会话不注册成工作区（用户要「侧栏干净」），所以原生侧栏里看不到它们。
         这个按钮是兜底出口：uiWorkspace.openSession 会 retain 该会话、切成主视图、
         并把 main 面板切回 conversation —— 就是原生侧栏点一条会话的效果。 */
      const openInNative = useCallback(() => {
        const target = activeId
        if (!target) {
          setError('还没有活动会话')
          return
        }
        const ws = services && services.uiWorkspace
        if (!ws || typeof ws.openSession !== 'function') {
          setError('原生界面入口不可用（uiWorkspace 服务没拿到）')
          return
        }
        try {
          ws.openSession(target)
        } catch (e) {
          setError(String((e && e.message) || e))
        }
      }, [activeId, services])

      /* ---- 在原生界面打开指定话题（右键菜单里用） ---- */
      const openTopicInNative = useCallback(
        (sessionId) => {
          if (!sessionId) return
          const ws = services && services.uiWorkspace
          if (!ws || typeof ws.openSession !== 'function') {
            setError('原生界面入口不可用（uiWorkspace 服务没拿到）')
            return
          }
          try {
            ws.openSession(sessionId)
          } catch (e) {
            setError(String((e && e.message) || e))
          }
        },
        [services],
      )

      /* ---- 改模型 ---- */
      const selectModel = useCallback(
        async (pick) => {
          if (!remote || typeof remote.selectModel !== 'function') throw new Error('selectModel 不可用')
          if (!activeId) throw new Error('还没有活动会话')
          const payload = { sessionId: activeId, provider: pick.provider, model: pick.model }
          if (pick.reasoningEffort) payload.reasoningEffort = pick.reasoningEffort
          const result = await remote.selectModel(payload)
          if (result && result.ok === false) {
            const err = result.error || {}
            throw new Error(`${err.code || 'error'}: ${err.message || '切换失败'}`)
          }
          try {
            if (typeof sessions.refreshProjections === 'function') await sessions.refreshProjections(activeId)
            else if (typeof sessions.refresh === 'function') await sessions.refresh()
          } catch {}
          void loadCatalog()
        },
        [remote, activeId, sessions, loadCatalog],
      )

      /* ---- 标题：跟随 DSH 原生的自动命名，不再自己截首条消息 ----
         2026-11-14 用户反馈「话题的名字不要默认是你好，原工作区的默认命名可以」。
         旧实现在这里把首条用户消息的前 20 字当成话题名发给 /session/title，
         所以打一句「你好」话题就永远叫「你好」。
         现在改成：自动名一律用 DSH 自己生成的标题（sessions.list 快照里的
         title / displayTitle，来自官方 session-title 的 LLM 摘要，例如「你好问候」），
         只有用户在右键菜单里手动改过名的（manual: true）才用登记表里那个名字。
         —— 好处是再也不用猜「这句算不算标题」，也不会把寒暄写进话题列表。 */

      /** DSH 原生标题（快照里拿，没就绪时为空串）。 */
      const nativeTitleOf = (sessionId) => {
        const row = sessionId ? rows[sessionId] : null
        const raw = row && (row.title || row.displayTitle)
        return typeof raw === 'string' ? raw.trim() : ''
      }

      /** 一条话题最终显示成什么：手动改过的优先，否则一律用 DSH 原生标题。 */
      const resolveTopicTitle = (topic) => {
        if (!topic) return nativeTitleOf(activeId) || '新话题'
        if (topic.manual === true && topic.title) return topic.title
        // 非手动名（包括「新话题」「当前话题」和旧版自动截出来的「你好」）
        // 一律不显示：只认 DSH 原生 title，还没生成就先叫「新话题」。
        return nativeTitleOf(topic.id) || '新话题'
      }

      // 面板拿到的 topics 已经换成「该显示的名字」，面板里不用再判断一次口径。
      const shownTopics = topics.map((t) => ({ ...t, title: resolveTopicTitle(t) }))

      /* ---- 自动滚到底 ---- */
      const scrollRef = useRef(null)
      useEffect(() => {
        const node = scrollRef.current
        if (!node) return
        node.scrollTop = node.scrollHeight
      }, [messages, live])

      /* ---- 渲染 ---- */
      const selection = readSelection(activeRow)
      const checkin = credits && credits.checkin ? credits.checkin : null
      const running = !!(activeRow && activeRow.running)
      const blank = !!(activeRow && activeRow.blank)
      const activeTopic = topics.find((t) => t.id === activeId)
      // 顶栏标题和话题列表用同一口径：手动改过的优先，否则用 DSH 原生标题。
      const topicTitle = resolveTopicTitle(activeTopic)
      // 背景在 WilbotPage 那一层铺整页（2026-11-25 第二轮），这里不再算
      // backdropActive、也不再往 .wilbot-conv 上挂属性。

      const cap = h(
        'div',
        { className: 'wilbot-chatcap' },
        h('span', { className: 'wilbot-dot', 'data-on': running ? 'true' : 'false' }),
        h('span', { className: 'wilbot-chatcap-title', title: topicTitle }, topicTitle),
        h('span', { className: 'wilbot-chatcap-sep' }, '·'),
        h('span', null, running ? '运行中' : '待命'),
        h('span', { className: 'wilbot-chatcap-spacer' }),
        h(
          'button',
          {
            type: 'button',
            className: 'wilbot-btn',
            disabled: switchBusy || !booted,
            onClick: () => void newTopic(),
            title: '开一个新的话题（独立上下文，仍在同一个工作台）',
          },
          '+ 新话题',
        ),
      )

      const body = h(
        'div',
        { className: 'wilbot-msgs', ref: scrollRef },
        h(
          'div',
          { className: 'wilbot-msgs-inner' },
          messages.length === 0 && !live.active && !bootError
            ? h(
                'div',
                { className: 'wilbot-tip' },
                h('span', { className: 'wilbot-tip-title' }, booted ? '说说看' : '正在准备会话…'),
                booted
                  ? '这里是你的常驻会话，我带着这个工作台的记忆在这等你。'
                  : '第一次进来会先开一条专属会话，稍等一秒。',
              )
            : null,
          // remote / sessionId 传进去是为了历史消息里的图片：日志只存 attachment 引用，
          // 像素得靠 remote.attachment() 换 base64 回来（2026-11-15 加图片消息）。
          // onImage 用同一个 setZoom：点开的是大图，AvatarZoom 认 `zoom.src` 这一支。
          buildMessageNodes(messages, avatars, 'wilbot', setZoom, remote, activeId, setZoom),
          // 正在流式回复的那条也要有头像，否则回复过程中头像会「突然出现」。
          // 结构和 MessageRow 内部保持一致（左头像 + 右内容）。
          live.active || live.text
            ? h(
                'div',
                { className: 'wilbot-msg', 'data-role': 'assistant', 'data-lead': 'first' },
                h(
                  'div',
                  { className: 'wilbot-msg-line' },
                  h(
                    'div',
                    { className: 'wilbot-msg-side' },
                    h(Avatar, {
                      kind: 'assistant',
                      meta: avatars ? avatars.assistant : null,
                      name: 'wilbot',
                      size: 34,
                      onZoom: setZoom,
                    }),
                  ),
                  h(
                    'div',
                    { className: 'wilbot-msg-body' },
                    live.tools.length ? h('div', { className: 'wilbot-msg-head' }, h(ToolChips, { tools: live.tools })) : null,
                    live.text
                      ? h('div', { className: 'wilbot-bubble' }, live.text, h('span', { className: 'wilbot-caret' }))
                      : null,
                    h('div', { className: 'wilbot-live' }, h('span', { className: 'wilbot-typing' }), '正在回复…'),
                  ),
                ),
              )
            : null,
        ),
      )

      const readyCount = attachments.filter((it) => it.status === 'ready').length
      const uploadingCount = attachments.filter((it) => it.status === 'uploading').length
      const canSend =
        !!activeId && !busy && uploadingCount === 0 && (String(draft).trim() !== '' || readyCount > 0)

      const composer = h(
        'div',
        { className: 'wilbot-composer' },
        h(
          'div',
          { className: 'wilbot-composer-inner' },
          // 待发附件（2026-11-15）。放在输入框上方，和原生 composer 一致：
          // 先看得到「我附了什么」，再输入文字。
          attachments.length
            ? h(
                'div',
                { className: 'wilbot-atts-bar' },
                attachments.map((item) =>
                  h(AttachmentChip, { key: item.id, item, onRemove: removeAttachment }),
                ),
              )
            : null,
          h('textarea', {
            className: 'wilbot-input',
            rows: 1,
            value: draft,
            placeholder: activeId
              ? '说点什么…（Enter 发送，Shift + Enter 换行）'
              : '可以先把要说的话打在这里，会话准备好就能发',
            onChange: (e) => setDraft(e.target.value),
            onKeyDown: (e) => {
              if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent?.isComposing) {
                e.preventDefault()
                void send()
              }
            },
            // 直接从剪贴板粘图/粘文件（截图后 Ctrl+V 就能发，不用先存盘）。
            onPaste: (e) => {
              const items = (e.clipboardData && e.clipboardData.files) || []
              const files = Array.from(items)
              if (files.length) {
                e.preventDefault()
                addFiles(files)
              }
            },
            // 2026-11-18：这里原来写的是 `disabled: !activeId`。
            // 但「会话还没准备好」那几秒，正是 Host 忙（插件载入时解压会话日志）
            // 的时候 —— 用户打开面板想说话，发现输入框是灰的、打不进字，
            // 就是他说的「新一天发消息会加载一段时间，不能直接输入进去」。
            // 现在永远允许输入：先把字打进草稿，等 activeId 就绪再按发送。
            // 真的没会话时 send() 自己会拦（它开头就判 activeId）。
          }),
          // 模型选择器放在输入行里（不在顶栏）——这正是原生 composer 的排法：
          // 模型名 + 推理等级在左、发送在右，与输入框同一条底边。
          h(
            'div',
            { className: 'wilbot-composer-bar' },
            // 工具条（用户 2026-11-15：「我希望可以像qq一样有这个」）：
            // 图片 / 文件 / 表情三个按钮，放在模型选择器左边。
            // 没有 fileUpload 服务（旧宿主）时只保留表情 —— 那个纯前端，不依赖任何服务。
            h(ComposerTools, {
              disabled: !activeId || busy,
              imageDisabled: !activeId || busy || !fileUpload,
              fileDisabled: !activeId || busy || !fileUpload,
              onPickImages: addFiles,
              onPickFiles: addFiles,
              onPickEmoji: insertEmoji,
              stickers: stk,
              stickerBusy: stkBusy,
              stickerMsg: stkMsg,
              onPickSticker: pickSticker,
              onAddStickers: addStickers,
              onRemoveSticker: removeSticker,
            }),
            h(ModelPicker, {
              catalog,
              selection,
              busy: switchBusy,
              onSelect: selectModel,
              onRefresh: loadCatalog,
            }),
            // WorkBuddy 积分紧挨着模型选择器（用户 m02618 指定位置）。
            // 直接读官方 dsh-connect-workbuddy 插件自己的接口，不自己算；
            // 插件没装或未登录就整块不渲染。
            credits && credits.total !== undefined
              ? h(
                  'span',
                  {
                    className: 'wilbot-credits',
                    title: creditsTitle(credits, checkin),
                  },
                  h('span', { className: 'wilbot-credits-value' }, formatCredits(credits.total)),
                  checkin && checkin.todayCheckedIn === false
                    ? h('span', { className: 'wilbot-credits-dot', title: '今日签到未领' })
                    : null,
                )
              : null,
            h('span', { className: 'wilbot-composer-spacer' }),
            h(
              'button',
              {
                type: 'button',
                className: 'wilbot-send',
                disabled: !canSend,
                onClick: () => void send(),
              },
              busy ? '发送中' : '发送',
            ),
          ),
        ),
        h(
          'div',
          { className: 'wilbot-hint' },
          h('span', null, running ? '我正在处理上一条，新的会排队' : '我在这里能读工作台的文件、跑命令'),
          // 右侧显示「新话题会落在哪」——也就是 Host 给的 home。
          // 不要显示 record.cwd：那是常驻会话（可能还是老目录）的 cwd，
          // 2026-11-08 用户看到它一直是「聊天」以为改造没生效。
          h(
            'span',
            { style: { marginLeft: 'auto' }, title: record.home || record.cwd || '' },
            record.home ? `话题存在 ${record.home}` : record.cwd || '',
          ),
        ),
      )

      return h(
        'div',
        { className: 'wilbot-chat' },
        cap,
        bootError || error
          ? h('div', { className: 'wilbot-error' }, bootError || error)
          : null,
        // 放大查看头像（用户 2026-11-15 点单）。挂在这一层而不是某个头像旁边：
        // `position: fixed` 的弹层跟挂载位置无关，挂在根上才能盖住整个聊天区。
        h(AvatarZoom, { zoom, onClose: () => setZoom(null) }),
        // 左右分栏：左「消息 + 输入」，右「工作台」。这一层必须是 row，
        // 见 CSS 里 .wilbot-stage 的注释（否则工作台塌到输入框下面被裁掉）。
        h(
          'div',
          { className: 'wilbot-stage' },
          h(
            'div',
            { className: 'wilbot-main' },
            h(
              'div',
              {
                className: 'wilbot-conv',
                'data-drop': dropDepth > 0 ? 'true' : 'false',
                // 背景属性已提到外层 .wilbot-page（2026-11-25 第二轮：铺整页）。
                // 聊天区这里只管拖拽和消息渲染。
                // 整块聊天区都能接文件（2026-11-15）：拖着资源管理器里的图往窗口里一扔就行，
                // 不用先点按钮。dragenter/dragleave 会对子元素反复触发，所以用计数器而不是 boolean。
                onDragEnter: (e) => {
                  if (!hasFileDrag(e)) return
                  e.preventDefault()
                  setDropDepth((n) => n + 1)
                },
                onDragOver: (e) => {
                  if (!hasFileDrag(e)) return
                  // 不 preventDefault 浏览器就不认这个投放区，drop 永远不触发。
                  e.preventDefault()
                  if (e.dataTransfer) e.dataTransfer.dropEffect = 'copy'
                },
                onDragLeave: (e) => {
                  if (!hasFileDrag(e)) return
                  setDropDepth((n) => (n > 0 ? n - 1 : 0))
                },
                onDrop: (e) => {
                  if (!hasFileDrag(e)) return
                  e.preventDefault()
                  setDropDepth(0)
                  const files = Array.from((e.dataTransfer && e.dataTransfer.files) || [])
                  if (files.length) addFiles(files)
                },
              },
              body,
              composer,
            ),
          ),
          benchOpen
            ? h('div', {
                // 窄屏（<=760px）时工作台是浮层抽屉，必须有个遮罩把聊天区压暗，
                // 点一下收起 —— 手机上「抽屉外面点一下就关」是肌肉记忆。
                // 宽屏上这个元素 display:none，等于不存在（见 CSS）。
                className: 'wilbot-bench-backdrop',
                'aria-hidden': 'true',
                onClick: onToggleBench,
              })
            : null,
          benchOpen
            ? h(WorkbenchPanel, {
                data: bench.data,
                error: bench.error,
                onRefresh: loadBench,
                onSwitch: switchTopic,
                onCollapse: onToggleBench,
                onOpenNative: openInNative,
                onRename: renameTopic,
                onDelete: deleteTopic,
                onOpenTopicNative: openTopicInNative,
                topics: shownTopics,
                activeId,
                running,
                blank,
                avatars,
                onAvatarChange: uploadAvatar,
                onAvatarReset: resetAvatar,
                onZoom: setZoom,
                // 侧栏过滤自检（2026-12-02）：只在异常时报一句，正常不显示。
                hiddenState: hideStats(),
                // 背景（2026-11-25）：整页铺，设置仍放面板里，不占聊天区。
                backdrop,
                onBackdropChange: async (patch) => {
                  await saveBackdrop(patch)
                },
                onBackdropUpload: async (dataUrl) => {
                  await uploadBackdrop(dataUrl)
                },
                onBackdropRemove: async () => {
                  await removeBackdrop()
                },
                // 人格摘要（开关 / 是否自定义 / 多少字 / 挂到几个会话上）。
                // 正文由编辑器展开时自己 GET /persona 拉。
                personaInfo: (bench.data && bench.data.persona) || null,
                onPersonaSaved: () => {
                  // 存完刷新一下工作台：摘要是 /workbench 带回来的。
                  void loadBench()
                },
              })
            : null,
        ),
      )
    }

    /* ==================================================================== */
    /* 对外分区                                                              */
    /* ==================================================================== */

    function ChannelCard({ channel, onToggle, onSelfTest, onDiagnose, busy, children }) {
      const on = !!channel.enabled
      const live = channel.live || null
      // 最新的在最上面：用户看日志是为了知道「现在怎么样」，不是翻历史。
      // 每条带相对时间（刚刚 / N 分钟前），免得把旧报错当成当前故障。
      const logs = live && Array.isArray(live.logs) ? live.logs.slice(-6).reverse() : []
      return h(
        'div',
        { className: 'wilbot-card' },
        h('span', { className: 'wilbot-dot', 'data-on': on ? 'true' : 'false', 'data-status': channel.status || '' }),
        h(
          'div',
          { className: 'wilbot-card-main' },
          h('div', { className: 'wilbot-card-title' }, channel.title),
          h('div', { className: 'wilbot-card-sub' }, channel.subtitle),
          channel.note ? h('div', { className: 'wilbot-card-note' }, channel.note) : null,
          logs.length
            ? h(
                'div',
                { className: 'wilbot-logs' },
                logs.map((line, i) =>
                  h(
                    'div',
                    { key: `${line.time}-${i}`, className: 'wilbot-log-line', 'data-latest': i === 0 ? 'true' : 'false' },
                    h('span', { className: 'wilbot-log-time' }, formatAgo(line.time)),
                    h('span', null, line.text),
                  ),
                ),
              )
            : null,
          on && (onSelfTest || onDiagnose)
            ? h(
                'div',
                { className: 'wilbot-card-actions' },
                onSelfTest
                  ? h(
                      'button',
                      {
                        type: 'button',
                        className: 'wilbot-mini-btn',
                        disabled: !!busy || !live || !live.running,
                        onClick: () => onSelfTest(channel),
                      },
                      '发条测试消息',
                    )
                  : null,
                onDiagnose
                  ? h(
                      'button',
                      { type: 'button', className: 'wilbot-mini-btn', disabled: !!busy, onClick: () => onDiagnose(channel) },
                      '诊断',
                    )
                  : null,
              )
            : null,
          // 通道自己的专属区（B 站的「粘 BV 号 + 视频卡 + 热评」长在这里）
          children || null,
        ),
        h('button', {
          type: 'button',
          className: 'wilbot-switch',
          role: 'switch',
          'aria-checked': on ? 'true' : 'false',
          'aria-label': `${channel.title} 开关`,
          onClick: () => onToggle(channel, !on),
        }),
      )
    }

    /**
     * B 站通道的专属区：粘 BV 号 → 视频卡 + 热评。
     *
     * 这一块是「看视频」的入口：它自己不去下载/转写，只把元数据拉回来。
     * 真要看字幕/听写/抽帧，还是让聊天那边调现有的 bili_watch 工具——
     * 两条路不重复，这里负责「我知道你说的是哪个视频」。
     */
    /**
     * B 站写操作的「草稿 → 确认」块。
     *
     * 界面上的规矩（也是安全模型的一部分）：
     *   · 草稿用虚线左边框 + 「还没发出去」文案，视觉上一眼区分于已发送；
     *   · 确认按钮用 warn 色，不跟「看视频」那种日常按钮长一样；
     *   · 只有点了这里，「/bili/commit」才会真的动 B 站账号。
     */
    function BiliDraftBox({ api, draft, busy, error, onConfirm, onCancel, onEdit }) {
      if (!draft) return null
      const remainMin = Math.max(0, Math.round((draft.expiresInMs || 0) / 60000))
      return h(
        'div',
        { className: 'wilbot-draft' },
        h('div', { className: 'wilbot-draft-note' }, '草稿 · 还没发出去'),
        h('div', { className: 'wilbot-draft-text' }, draft.message || draft.preview),
        h(
          'div',
          { className: 'wilbot-draft-note' },
          `${remainMin > 0 ? `${remainMin} 分钟内有效` : '即将过期'} · 点「确认」才会真的发到 B 站`,
        ),
        error ? h('div', { className: 'wilbot-draft-note', style: { color: 'var(--dsw-alias-state-error-primary)' } }, error) : null,
        h(
          'div',
          { className: 'wilbot-write-actions' },
          h('button', { type: 'button', className: 'wilbot-mini-btn wilbot-btn-commit', disabled: busy, onClick: () => void onConfirm(draft.id) }, busy ? '发送中…' : '确认，发出去'),
          h('button', { type: 'button', className: 'wilbot-mini-btn', disabled: busy, onClick: () => void onCancel(draft.id) }, '算了'),
          onEdit ? h('button', { type: 'button', className: 'wilbot-mini-btn', disabled: busy, onClick: () => void onEdit(draft) }, '改一下') : null,
        ),
      )
    }

    /**
     * B 站「值班」面板：让我自己去刷，刷完把想法攒成草稿，你点确认才真发。
     *
     * 两个安全设计写在界面上而不是只写在代码里：
     * 1. 「立即跑一轮」只会采集 + 判断 + 攒草稿，不会发任何东西
     * 2. 草稿必须点「确认发出去」才走 /duty/comment；发完还会回查是不是真的公开可见
     *    （这个号节操值低，B 站会先审后发，接口回 0 不代表别人看得见）
     */
    // 时间段：老配置只有 times（时间点）没有 windows，界面上要能直接改，
    // 所以把「12:30」升成「12:30-13:30」——和 lib/bili-duty.js 里的兼容逻辑保持一致，
    // 否则界面上会看到空的时间段而引擎里却在按另一份数据跑。
    function windowsOf(config) {
      const c = config || {}
      const list = Array.isArray(c.windows) ? c.windows.filter((w) => w && w.start && w.end) : []
      if (list.length) return list
      const times = Array.isArray(c.times) ? c.times : []
      const out = []
      for (const t of times) {
        const m = /^(\d{1,2}):(\d{2})$/.exec(String(t).trim())
        if (!m) continue
        const h = Number(m[1])
        const mi = Number(m[2])
        const endH = Math.min(h + 1, 23)
        const end = `${String(endH).padStart(2, '0')}:${String(endH === h ? Math.min(mi + 59, 59) : mi).padStart(2, '0')}`
        if (end > t) out.push({ start: t, end })
      }
      return out.length ? out : [{ start: '12:00', end: '14:00' }]
    }

    function DutyPanel({ api, enabled, onLog }) {
      const [st, setSt] = useState(null)
      const [error, setError] = useState('')
      const [notice, setNotice] = useState('')
      const [busy, setBusy] = useState('')
      const [form, setForm] = useState(null)

      const applyState = useCallback((data) => {
        if (!data) return
        const d = data.data || data
        setSt(d)
        // 表单只在第一次拿到数据时初始化，之后用户改了就不要再被轮询覆盖。
        // 老配置里只有 times（时间点）没有 windows，界面要能直接改起来：
        // 这里把 times 转成「那一刻起 1 小时」的窗口，和引擎里的兼容逻辑一致。
        setForm((prev) => prev || { ...(d.config || {}), windows: windowsOf(d.config) })
      }, [])

      const load = useCallback(async () => {
        try {
          const data = await callApi('/duty')
          applyState(data)
          setError('')
        } catch (e) {
          setError(String((e && e.message) || e))
        }
      }, [applyState])

      useEffect(() => {
        if (!enabled) return undefined
        void load()
        // 跑一轮可能要几分钟（要取字幕、要等模型），所以界面上要能自己长出进度
        const timer = setInterval(() => {
          void load()
        }, 8000)
        if (timer && typeof timer.unref === 'function') timer.unref()
        return () => clearInterval(timer)
      }, [enabled, load])

      const patch = useCallback((k, v) => {
        setForm((prev) => ({ ...(prev || {}), [k]: v }))
      }, [])

      const save = useCallback(async () => {
        if (!form) return
        setBusy('save')
        setError('')
        setNotice('')
        try {
          const data = await postApi('/duty/config', form)
          applyState(data)
          setNotice('设置已保存')
          if (onLog) onLog('值班设置已保存')
        } catch (e) {
          setError(String((e && e.message) || e))
        } finally {
          setBusy('')
        }
      }, [api, form, applyState, onLog])

      const runNow = useCallback(async () => {
        setBusy('run')
        setError('')
        setNotice('开始跑了：先刷、再读字幕、再让模型判断，这要几分钟…')
        try {
          const data = await callApi('/duty/run', { method: 'POST', body: JSON.stringify({}) })
          const r = data.data || data
          setNotice(
            r && r.ok === false
              ? `没跑成：${r.why || '未知原因'}`
              : `这一轮挑了 ${(r.items || []).length} 条${r.draftAdded ? `，攒了 ${r.draftAdded} 条草稿` : ''}`,
          )
          await load()
          if (onLog) onLog('值班跑了一轮')
        } catch (e) {
          setError(String((e && e.message) || e))
          setNotice('')
        } finally {
          setBusy('')
        }
      }, [api, load, onLog])

      const confirmOne = useCallback(
        async (id) => {
          setBusy(`c-${id}`)
          setError('')
          try {
            const data = await callApi('/duty/comment', { method: 'POST', body: JSON.stringify({ id }) })
            const d = data.data || data
            const c = d && d.check
            if (c && c.visible) setNotice('发出去了，而且确认公开可见。')
            else if (c && c.state) setNotice(`已提交，但 B 站把它放进审核了（state=${c.state}）—— 只有你自己在网页版能看到。`)
            else setNotice('已提交。不过评论区里没查到这条，可能还在队列里。')
            await load()
          } catch (e) {
            setError(String((e && e.message) || e))
          } finally {
            setBusy('')
          }
        },
        [api, load],
      )

      const discardOne = useCallback(
        async (id) => {
          setBusy(`d-${id}`)
          setError('')
          try {
            await callApi('/duty/draft/discard', { method: 'POST', body: JSON.stringify({ id }) })
            await load()
          } catch (e) {
            setError(String((e && e.message) || e))
          } finally {
            setBusy('')
          }
        },
        [api, load],
      )

      if (!enabled) {
        return h('div', { className: 'wilbot-card-note' }, '打开开关后，我可以自己去刷 B 站，把想说的话攒成草稿给你看')
      }

      const cfg = (form || (st && st.config) || {})
      const pending = (st && Array.isArray(st.pending) ? st.pending : []) || []
      const reports = (st && Array.isArray(st.reports) ? st.reports : []) || []
      const logs = (st && Array.isArray(st.logs) ? st.logs : []) || []
      const running = !!(st && st.running)

      return h(
        'div',
        { className: 'wilbot-duty' },
        h(
          'div',
          { className: 'wilbot-duty-head' },
          h('span', { className: 'wilbot-duty-title' }, '值班：自己去刷'),
          h(
            'span',
            { className: 'wilbot-duty-stat' },
            running
              ? '· 正在跑…'
              : `· 今天挑了 ${(st && st.todayPicked) || 0} 条 · 发了 ${(st && st.todayComments) || 0} 条评论`,
          ),
        ),
        h(
          'div',
          { className: 'wilbot-duty-form' },
          h('label', null, '刷什么'),
          h(
            'select',
            { value: cfg.source || 'feed', onChange: (e) => patch('source', e.target.value) },
            h('option', { value: 'feed' }, '首页推荐流'),
            h('option', { value: 'search' }, '按关键词搜'),
          ),
          // 关键词只在「按关键词搜」时才出现 —— 选首页推荐流时它没用，摆在那儿只是噪音。
          cfg.source === 'search' ? h('label', null, '关键词') : null,
          cfg.source === 'search'
            ? h('input', {
                type: 'text',
                value: Array.isArray(cfg.keywords) ? cfg.keywords.join(' ') : '',
                placeholder: '空格分隔，如：deepseek 教程',
                onChange: (e) => patch('keywords', String(e.target.value).split(/\s+/).filter(Boolean)),
              })
            : null,
          // 时间段而不是时间点：一轮要 1~3 分钟（抓流 → 拉字幕 → 模型判断），
          // 定死一个时刻只能保证「那一刻开工」，结果晚一两分钟才出；窗口还能补跑
          // （9:00 没开机，10:00 打开只要还在窗口里就补上）。
          h('label', null, '什么时间'),
          h(
            'div',
            { className: 'wilbot-duty-wins' },
            (Array.isArray(cfg.windows) && cfg.windows.length ? cfg.windows : [{ start: '12:00', end: '14:00' }]).map((w, wi) =>
              h(
                'div',
                { key: `w-${wi}`, className: 'wilbot-duty-win' },
                h('input', {
                  type: 'time',
                  value: w.start || '',
                  'aria-label': `第 ${wi + 1} 个时间段的开始`,
                  onChange: (e) => {
                    const next = (cfg.windows || []).slice()
                    next[wi] = { ...next[wi], start: e.target.value }
                    patch('windows', next)
                  },
                }),
                h('span', { className: 'wilbot-duty-win-sep' }, '→'),
                h('input', {
                  type: 'time',
                  value: w.end || '',
                  'aria-label': `第 ${wi + 1} 个时间段的结束`,
                  onChange: (e) => {
                    const next = (cfg.windows || []).slice()
                    next[wi] = { ...next[wi], end: e.target.value }
                    patch('windows', next)
                  },
                }),
                (cfg.windows || []).length > 1
                  ? h(
                      'button',
                      {
                        type: 'button',
                        className: 'wilbot-mini-btn',
                        title: '删掉这个时间段',
                        onClick: () => patch('windows', (cfg.windows || []).filter((_, i) => i !== wi)),
                      },
                      '×',
                    )
                  : null,
              ),
            ),
            (cfg.windows || []).length < 4
              ? h(
                  'button',
                  {
                    type: 'button',
                    className: 'wilbot-mini-btn',
                    onClick: () => patch('windows', [...(cfg.windows || []), { start: '20:00', end: '22:00' }]),
                  },
                  '+ 加一段',
                )
              : null,
          ),
          h('span', { className: 'wilbot-duty-note' }, '在这段时间里跑一轮就停；当时没开机，开机后只要还在窗口内会补跑'),
          h('label', null, '每轮几条'),
          h('input', {
            type: 'number',
            min: 1,
            max: 10,
            value: cfg.perRun == null ? 3 : cfg.perRun,
            onChange: (e) => patch('perRun', Number(e.target.value)),
          }),
          h('label', null, '每天最多'),
          h('input', {
            type: 'number',
            min: 1,
            max: 30,
            value: cfg.perDay == null ? 5 : cfg.perDay,
            onChange: (e) => patch('perDay', Number(e.target.value)),
          }),
          h('label', null, '排除词'),
          h('input', {
            type: 'text',
            value: Array.isArray(cfg.excludeWords) ? cfg.excludeWords.join(' ') : '',
            placeholder: '标题含这些词就跳过，空格分隔',
            onChange: (e) => patch('excludeWords', String(e.target.value).split(/\s+/).filter(Boolean)),
          }),
          h('label', null, '每天留言'),
          h('input', {
            type: 'number',
            min: 0,
            max: 10,
            value: cfg.maxCommentsPerDay == null ? 2 : cfg.maxCommentsPerDay,
            onChange: (e) => patch('maxCommentsPerDay', Number(e.target.value)),
          }),
          h('label', null, '留言多长'),
          // 长度档决定模型写评论的字数上限（40 / 100 / 200 字）。
          h(
            'select',
            {
              value: cfg.commentLength === 'short' || cfg.commentLength === 'long' ? cfg.commentLength : 'medium',
              onChange: (e) => patch('commentLength', String(e.target.value)),
            },
            h('option', { value: 'short' }, '短一点（40 字以内）'),
            h('option', { value: 'medium' }, '正常（100 字左右）'),
            h('option', { value: 'long' }, '长一点（200 字以内）'),
          ),
          h('label', null, '说话语气'),
          // 留空 = 默认的「像真人说话，就事论事」。填了会整段塞进任务开头。
          h('input', {
            type: 'text',
            value: cfg.persona || '',
            placeholder: '留空就用默认语气；如：随便点、别端着，像在群里吐槽',
            onChange: (e) => patch('persona', String(e.target.value)),
          }),
          h('label', null, '私信给'),
          h('input', {
            type: 'text',
            value: cfg.dmUid || '',
            placeholder: '收件人 uid（留空 = 不发私信）',
            onChange: (e) => patch('dmUid', String(e.target.value).replace(/[^\d]/g, '')),
          }),
          h('label', null, '用哪个模型'),
          // 下拉列出「你现在真正能选的模型」——清单来自 Host 的 llm.listProviders/listModels，
          // 和聊天输入框旁边那个选择器是同一份数据。手填模型名的旧做法会把已经不存在的
          // 名字留在配置里，一跑就 NO_ADAPTER 整轮白跑。
          (() => {
            const groups = (st && st.catalog && Array.isArray(st.catalog.groups) ? st.catalog.groups : [])
            if (!groups.length) {
              return h('span', { className: 'wilbot-duty-note' }, '读不到模型目录（跟随默认模型）')
            }
            const cur = cfg.provider && cfg.model ? `${cfg.provider}/${cfg.model}` : ''
            // 配置里钉的模型可能不在当前可用清单里（换过 provider），也得让它显示出来，
            // 否则下拉会默默跳到第一项，用户以为自己选的还是原来那个。
            const known = groups.some((g) => (g.models || []).some((m) => `${g.id}/${m.id}` === cur))
            return h(
              'select',
              {
                value: cur,
                onChange: (e) => {
                  const v = String(e.target.value)
                  if (!v) {
                    patch('provider', '')
                    patch('model', '')
                    return
                  }
                  const i = v.indexOf('/')
                  patch('provider', v.slice(0, i))
                  patch('model', v.slice(i + 1))
                },
              },
              h('option', { value: '' }, '跟随默认模型'),
              cur && !known ? h('option', { value: cur }, `${cur}（当前配置，已不在可选清单里）`) : null,
              groups.map((g) =>
                h(
                  'optgroup',
                  { key: g.id, label: g.name || g.id },
                  (g.models || []).map((m) => h('option', { key: `${g.id}/${m.id}`, value: `${g.id}/${m.id}` }, m.name || m.id)),
                ),
              ),
            )
          })(),
          h('label', null, '没字幕时'),
          h(
            'select',
            {
              value: cfg.subtitleOnly ? 'skip' : 'desc',
              onChange: (e) => patch('subtitleOnly', e.target.value === 'skip'),
            },
            h('option', { value: 'desc' }, '靠标题和简介判断（推荐）'),
            h('option', { value: 'skip' }, '直接跳过'),
          ),
          h(
            'div',
            { className: 'wilbot-duty-hint' },
            '刷到后我会读字幕、给每个视频定一档（值得看 / 可以看 / 不值当），有想说的话就攒成评论草稿。',
            h('b', null, ' 草稿不会自己发 —— 你得在这里点确认。'),
          ),
        ),
        h(
          'div',
          { className: 'wilbot-duty-actions' },
          h('button', { type: 'button', className: 'wilbot-mini-btn', disabled: !!busy, onClick: () => void save() }, busy === 'save' ? '保存中…' : '保存设置'),
          h('button', { type: 'button', className: 'wilbot-mini-btn', disabled: !!busy || running, onClick: () => void runNow() }, busy === 'run' ? '正在跑…' : '立即跑一轮'),
        ),
        notice ? h('div', { className: 'wilbot-duty-hint' }, notice) : null,
        error ? h('div', { className: 'wilbot-duty-hint', style: { color: 'var(--dsw-alias-state-error-primary)' } }, error) : null,
        pending.length
          ? h(
              'div',
              { className: 'wilbot-duty-list' },
              h('div', { className: 'wilbot-duty-stat' }, `攒了 ${pending.length} 条评论草稿，等你过目`),
              pending.map((d) =>
                h(
                  'div',
                  { key: d.id, className: 'wilbot-draft' },
                  h('div', { className: 'wilbot-draft-note' }, `草稿 · 还没发出去 · ${d.title || d.bvid}`),
                  h('div', { className: 'wilbot-draft-text' }, d.text),
                  h(
                    'div',
                    { className: 'wilbot-write-actions' },
                    h(
                      'button',
                      { type: 'button', className: 'wilbot-mini-btn wilbot-btn-commit', disabled: !!busy, onClick: () => void confirmOne(d.id) },
                      busy === `c-${d.id}` ? '发送中…' : '确认发出去',
                    ),
                    h(
                      'button',
                      { type: 'button', className: 'wilbot-mini-btn', disabled: !!busy, onClick: () => void discardOne(d.id) },
                      '不要',
                    ),
                  ),
                ),
              ),
            )
          : null,
        reports.length
          ? h(
              'div',
              { className: 'wilbot-duty-list' },
              h('div', { className: 'wilbot-duty-stat' }, '最近几轮'),
              reports.slice(0, 3).map((r, ri) =>
                h(
                  'div',
                  { key: `${r.at || ri}`, className: 'wilbot-report' },
                  h(
                    'div',
                    { className: 'wilbot-report-head' },
                    h('span', null, `第 ${r.round || '?'} 轮`),
                    h('span', null, r.note || `${(r.items || []).length} 条`),
                  ),
                  // 私信有没有发出去，必须显示出来：2026-11-13 用户跑完一轮问「怎么没给我私信」，
                  // 当时界面完全没有这一行，看不出是「没配」还是「没发」还是「发失败」。
                  r.dm && r.dm.sent
                    ? h('div', { className: 'wilbot-report-why' }, '已私信给你')
                    : r.dm && r.dm.why
                      ? h('div', { className: 'wilbot-report-why' }, `没发私信：${r.dm.why}`)
                      : null,
                  (r.items || []).map((it) =>
                    h(
                      'div',
                      { key: it.bvid, className: 'wilbot-report-item' },
                      h(
                        'div',
                        { className: 'wilbot-report-head' },
                        h('span', { className: 'wilbot-verdict', 'data-v': it.verdict }, it.verdict),
                        h('span', { className: 'wilbot-report-title' }, it.title || it.bvid),
                      ),
                      it.why ? h('div', { className: 'wilbot-report-why' }, it.why) : null,
                      it.comment ? h('div', { className: 'wilbot-report-why' }, `想说的：${it.comment}`) : null,
                    ),
                  ),
                ),
              ),
            )
          : null,
        logs.length
          ? h(
              'div',
              { className: 'wilbot-duty-log' },
              logs
                .slice()
                .reverse()
                .slice(0, 6)
                .map((l, i) => h('div', { key: `${l.time}-${i}`, className: 'wilbot-duty-log-line' }, h('span', null, formatAgo(l.time)), h('span', null, l.text))),
            )
          : null,
      )
    }

    function BiliPanel({ api, enabled, onLog }) {
      const [input, setInput] = useState('')
      const [busy, setBusy] = useState(false)
      const [error, setError] = useState('')
      const [data, setData] = useState(null)
      const [want, setWant] = useState(5)
      // 写操作：草稿与它自己的错误分开存，别把「查视频」的错误和「发评论」的错误混在一起
      const [draft, setDraft] = useState(null)
      const [writeBusy, setWriteBusy] = useState(false)
      const [writeError, setWriteError] = useState('')
      // 发完之后 B 站到底有没有让这条评论公开可见 —— 不能只看「接口返回成功」。
      // 新号（节操值 <71 / 未绑手机）的评论会进审核队列：state=17，只有本人看得见。
      const [writeCheck, setWriteCheck] = useState(null)
      const [commentText, setCommentText] = useState('')

      const look = useCallback(
        async (raw, opts) => {
          const text = String(raw ?? '').trim()
          if (!text) {
            setError('先粘一个 BV 号或视频链接')
            return
          }
          setBusy(true)
          setError('')
          try {
            const body = JSON.stringify({ input: text, want, force: !!(opts && opts.force) })
            const res = await fetch(`${api}/channels/bili/look`, {
              method: 'POST',
              headers: { 'content-type': 'application/json' },
              body,
            })
            const payload = await res.json()
            if (!res.ok || payload?.ok !== true) throw new Error(payload?.why || `查失败（HTTP ${res.status}）`)
            setData(payload.data)
            if (onLog) onLog(`看了 ${payload.data.video.bvid}`)
          } catch (e) {
            setError(String((e && e.message) || e))
          } finally {
            setBusy(false)
          }
        },
        [api, want, onLog],
      )

      /** 任何写操作都先走这里：它只生成草稿，绝不执行。 */
      const makeDraft = useCallback(
        async (payload) => {
          setWriteBusy(true)
          setWriteError('')
          setWriteCheck(null) // 新草稿 = 新一轮，把上一轮的发后状态清掉，别两张结论并排显示
          try {
            const res = await fetch(`${api}/channels/bili/draft`, {
              method: 'POST',
              headers: { 'content-type': 'application/json' },
              body: JSON.stringify(payload),
            })
            const j = await res.json()
            if (!res.ok || j?.ok !== true) throw new Error(j?.why || `生成草稿失败（HTTP ${res.status}）`)
            setDraft(j.data.draft)
            if (onLog) onLog(`草稿：${j.data.draft.preview.split('\n')[0]}`)
          } catch (e) {
            setWriteError(String((e && e.message) || e))
          } finally {
            setWriteBusy(false)
          }
        },
        [api, onLog],
      )

      const confirmDraft = useCallback(
        async (id) => {
          setWriteBusy(true)
          setWriteError('')
          setWriteCheck(null)
          try {
            const res = await fetch(`${api}/channels/bili/commit`, {
              method: 'POST',
              headers: { 'content-type': 'application/json' },
              body: JSON.stringify({ id }),
            })
            const j = await res.json()
            if (!res.ok || j?.ok !== true) throw new Error(j?.why || `发送失败（HTTP ${res.status}）`)
            setDraft(null)
            setCommentText('')
            // 评论要等回查结果再决定显示什么，别一句话「已执行」糊弄过去。
            setWriteCheck(j.data && j.data.check ? { ...j.data.check, done: j.data.done } : null)
            if (onLog) onLog(`已执行：${j.data.done}`)
          } catch (e) {
            setWriteError(String((e && e.message) || e))
          } finally {
            setWriteBusy(false)
          }
        },
        [api, onLog],
      )

      const cancelDraft = useCallback(
        async (id) => {
          setWriteError('')
          try {
            const res = await fetch(`${api}/channels/bili/cancel`, {
              method: 'POST',
              headers: { 'content-type': 'application/json' },
              body: JSON.stringify({ id }),
            })
            // 取消失败也不是大事（草稿 5 分钟自己过期），照样把界面清掉
            void res
          } catch {}
          setDraft(null)
        },
        [api],
      )

      if (!enabled) {
        return h('div', { className: 'wilbot-card-note' }, '打开开关后，这里可以粘 BV 号看视频信息与热评')
      }

      const v = data && data.video ? data.video : null
      const cm = data && data.comments ? data.comments : null

      return h(
        'div',
        { className: 'wilbot-bili' },
        h(
          'div',
          { className: 'wilbot-bili-row' },
          h('input', {
            className: 'wilbot-bili-input',
            type: 'text',
            value: input,
            placeholder: '粘 BV 号或视频链接，回车',
            onChange: (e) => setInput(e.target.value),
            onKeyDown: (e) => {
              if (e.key === 'Enter' && !e.shiftKey) {
                e.preventDefault()
                void look(input)
              }
            },
          }),
          h(
            'button',
            { type: 'button', className: 'wilbot-bili-go', disabled: busy, onClick: () => void look(input) },
            busy ? '查…' : '看',
          ),
        ),
        error ? h('div', { className: 'wilbot-card-note', style: { color: 'var(--dsw-alias-state-error-primary)' } }, error) : null,
        v
          ? h(
              'div',
              { className: 'wilbot-video' },
              v.pic ? h('img', { className: 'wilbot-video-pic', src: v.pic, alt: '', referrerPolicy: 'no-referrer' }) : null,
              h(
                'div',
                { className: 'wilbot-video-main' },
                h('div', { className: 'wilbot-video-title', title: v.title }, v.title),
                h('div', { className: 'wilbot-video-sub' }, `${v.owner} · ${v.durText}${v.pages > 1 ? ` · P${v.p}${v.pages}` : ''}`),
                h(
                  'div',
                  { className: 'wilbot-video-stats' },
                  h('span', null, '播放 ', h('b', null, v.viewText)),
                  h('span', null, '点赞 ', h('b', null, v.likeText)),
                  h('span', null, '评论 ', h('b', null, v.replyText)),
                ),
                h(
                  'div',
                  { className: 'wilbot-video-actions' },
                  h(
                    'button',
                    {
                      type: 'button',
                      className: 'wilbot-mini-btn',
                      onClick: () => {
                        if (typeof window !== 'undefined' && window.open) window.open(v.url, '_blank', 'noopener')
                      },
                    },
                    '在 B 站打开 ↗',
                  ),
                  h(
                    'button',
                    {
                      type: 'button',
                      className: 'wilbot-mini-btn',
                      onClick: () => {
                        // 复制到剪贴板，用户可以直接粘到聊天框里让我细看
                        const t = `看这个视频：${v.url}`
                        if (typeof navigator !== 'undefined' && navigator.clipboard) {
                          void navigator.clipboard.writeText(t).catch(() => {})
                        }
                      },
                    },
                    '复制链接',
                  ),
                  h(
                    'button',
                    { type: 'button', className: 'wilbot-mini-btn', disabled: busy, onClick: () => void look(v.bvid, { force: true }) },
                    '刷新',
                  ),
                ),
              ),
            )
          : null,
        // 写操作区：只有「已经查到某个视频」时才出现，否则连按钮都不给
        v
          ? h(
              'div',
              { className: 'wilbot-write' },
              h('div', { className: 'wilbot-write-cap' }, '写点什么 · ', h('b', null, '所有这些都只生成草稿，不会自己发出去')),
              h('textarea', {
                className: 'wilbot-write-input',
                value: commentText,
                placeholder: '给这个视频写条评论…（写完点「起个草稿」）',
                onChange: (e) => setCommentText(e.target.value),
              }),
              h(
                'div',
                { className: 'wilbot-write-actions' },
                h(
                  'button',
                  {
                    type: 'button',
                    className: 'wilbot-mini-btn',
                    disabled: writeBusy || !commentText.trim(),
                    onClick: () => void makeDraft({ kind: 'comment', target: v.bvid, message: commentText }),
                  },
                  '起个评论草稿',
                ),
                h(
                  'button',
                  {
                    type: 'button',
                    className: 'wilbot-mini-btn',
                    disabled: writeBusy || !!draft,
                    onClick: () => void makeDraft({ kind: 'like', target: v.bvid }),
                  },
                  '点赞',
                ),
                h(
                  'button',
                  {
                    type: 'button',
                    className: 'wilbot-mini-btn',
                    disabled: writeBusy || !!draft,
                    onClick: () => void makeDraft({ kind: 'coin', target: v.bvid, multiply: 1 }),
                  },
                  '投 1 个币',
                ),
                h(
                  'button',
                  {
                    type: 'button',
                    className: 'wilbot-mini-btn',
                    disabled: writeBusy || !!draft,
                    onClick: () => void makeDraft({ kind: 'coin', target: v.bvid, multiply: 2, selectLike: true }),
                  },
                  '投 2 个币 + 点赞',
                ),
              ),
              writeError ? h('div', { className: 'wilbot-draft-note', style: { color: 'var(--dsw-alias-state-error-primary)' } }, writeError) : null,
              // 发完之后的状态：只有 state=0 才是「别人能看到」。
              // state=17/1/2/3 = 进了审核队列，只有你自己在网页版「最新」里看得见。
              writeCheck && writeCheck.done === 'comment'
                ? h(
                    'div',
                    {
                      className: 'wilbot-draft-note',
                      style: {
                        color: writeCheck.visible
                          ? 'var(--dsw-alias-state-success-primary)'
                          : 'var(--dsw-alias-state-warn-primary)',
                      },
                    },
                    writeCheck.visible
                      ? '已发出，评论区能看到了'
                      : writeCheck.state
                        ? `已提交，但 B 站正在审核（state=${writeCheck.state}）——只有你自己看得见，别人看不到`
                        : '已提交，但在评论区没查到这条（可能进审核了，也可能只是翻页没翻到）',
                  )
                : null,
              h(BiliDraftBox, {
                api,
                draft,
                busy: writeBusy,
                error: '',
                onConfirm: confirmDraft,
                onCancel: cancelDraft,
                onEdit: (d) => {
                  // 「改一下」= 把正文退回输入框、丢掉旧草稿，逼用户重新起一份
                  if (d && d.message) setCommentText(d.message)
                  void cancelDraft(d && d.id)
                },
              }),
            )
          : null,
        cm && cm.ok && cm.list.length
          ? h(
              'div',
              { className: 'wilbot-bili' },
              h(
                'div',
                { className: 'wilbot-card-note' },
                `热评 ${cm.list.length} 条（共 ${cm.total ? cm.total.toLocaleString() : '—'} 条）`,
              ),
              cm.list.map((c, i) =>
                h(
                  'div',
                  { key: `${c.rpid || i}`, className: 'wilbot-cm' },
                  h(
                    'div',
                    { className: 'wilbot-cm-head' },
                    c.tag ? h('span', { className: 'wilbot-chip' }, c.tag) : null,
                    h('span', { className: 'wilbot-cm-name' }, c.name || '匿名'),
                    h('span', null, `赞 ${c.likeText}`),
                  ),
                  h('div', { className: 'wilbot-cm-body' }, c.text),
                ),
              ),
            )
          : cm && !cm.ok
            ? h('div', { className: 'wilbot-card-note' }, cm.why || '评论读取失败')
            : null,
      )
    }

    /*
     * 延伸端分区（用户 2026-12-02 点单）。
     *
     * 「wilbot 不是原工作区，是更高级的区域，原工作区是它伸出去的一端」——
     * 所以这一页不是「工作区列表」，而是「我手下有哪几端、各自干什么、最近在那儿弄过什么」。
     * 三个动作：加一条（顺手注册成 DSH 工作区，派生会话才会自动归组）、
     * 改备注、从名单里移除（只移除名单，目录和工作区都不动）。
     */
    function RegionsPartition() {
      const [state, setState] = useState({ loading: true, error: '', items: [], candidates: [] })
      const [busy, setBusy] = useState(false)
      const [form, setForm] = useState({ path: '', label: '', note: '', createWorkspace: true })
      const [editId, setEditId] = useState('')
      const [editNote, setEditNote] = useState('')

      const load = useCallback(async () => {
        try {
          const data = await callApi('/regions')
          // notice 要跨刷新留着：removeOne 先写它、紧接着 load() 会整块覆盖 state，
          // 不显式带上就会「提示闪一下就没了」（冒烟第 62 条就是这么抓到的）。
          setState((p) => ({
            loading: false,
            error: '',
            items: Array.isArray(data?.items) ? data.items : [],
            candidates: Array.isArray(data?.candidates) ? data.candidates : [],
            notice: p.notice || '',
          }))
        } catch (e) {
          setState((p) => ({
            loading: false,
            error: String((e && e.message) || e),
            items: [],
            candidates: [],
            notice: p.notice || '',
          }))
        }
      }, [])

      useEffect(() => {
        void load()
      }, [load])

      const add = useCallback(async () => {
        const path = String(form.path || '').trim()
        if (!path) {
          setState((p) => ({ ...p, error: '目录不能为空' }))
          return
        }
        setBusy(true)
        try {
          await postApi('/regions', {
            path,
            label: form.label,
            note: form.note,
            createWorkspace: form.createWorkspace !== false,
          })
          setForm({ path: '', label: '', note: '', createWorkspace: true })
          setState((p) => ({ ...p, error: '' }))
          await load()
        } catch (e) {
          setState((p) => ({ ...p, error: String((e && e.message) || e) }))
        } finally {
          setBusy(false)
        }
      }, [form, load])

      const removeOne = useCallback(
        async (id) => {
          setBusy(true)
          try {
            const data = await callApi(`/regions?id=${encodeURIComponent(id)}`, { method: 'DELETE' })
            setState((p) => ({ ...p, error: '', items: Array.isArray(data?.items) ? data.items : p.items }))
            // Host 明确说了「目录和工作区都没动」，这句话得让人看见，否则会以为删掉了东西。
            if (data && data.why) setState((p) => ({ ...p, notice: data.why }))
            await load()
          } catch (e) {
            setState((p) => ({ ...p, error: String((e && e.message) || e) }))
          } finally {
            setBusy(false)
          }
        },
        [load],
      )

      // 备注就地改：只发一次 POST（Host 侧按 path 去重后不新建，这里改成走 rename 语义太重，
      // 干脆「删掉旧条目 + 用同样 path 重加」太脏 —— 所以 editNote 走的是同一个 POST：
      // Host 发现 path 已存在会报 400，因此这里只允许改 label/note 的条目用下面的 saveNote。
      const saveNote = useCallback(
        async (item) => {
          setBusy(true)
          try {
            await postApi('/regions/note', { id: item.id, label: item.label, note: editNote })
            setEditId('')
            setEditNote('')
            await load()
          } catch (e) {
            setState((p) => ({ ...p, error: String((e && e.message) || e) }))
          } finally {
            setBusy(false)
          }
        },
        [editNote, load],
      )

      const items = state.items || []
      const candidates = state.candidates || []

      return h(
        'div',
        { className: 'wilbot-scroll' },
        h(
          'div',
          { className: 'wilbot-pane' },
          state.error ? h('div', { className: 'wilbot-error', style: { margin: 0 } }, state.error) : null,
          // 移除之后 Host 会回一句「目录和工作区都没动」—— 必须让人看见，
          // 否则用户会以为点「移除」把目录删了（这功能最容易引起误会的一点）。
          state.notice ? h('div', { className: 'wilbot-note', style: { margin: 0 } }, state.notice) : null,
          h(
            'div',
            { className: 'wilbot-note' },
            '延伸端 = 我手下能干活的目录。加一条之后，我派活时就能指名交给它，任务真在那个目录里跑，派生出来的会话会被 DSH 自动归进对应的分组 —— 你点开原生侧栏就能看到它躺在那儿。',
          ),

          // —— 新加一条 ——
          h(
            'div',
            { className: 'wilbot-sec' },
            h('div', { className: 'wilbot-sec-title' }, '加一条延伸端'),
            h(
              'div',
              { className: 'wilbot-reg-form' },
              h('label', { key: 'l1' }, '目录'),
              h('input', {
                key: 'i1',
                type: 'text',
                placeholder: 'F:\\Agent\\dsh总工作区\\问题修理',
                className: 'wilbot-reg-input',
                value: form.path,
                onChange: (e) => setForm((p) => ({ ...p, path: e.target.value })),
              }),
              h('label', { key: 'l2' }, '名字'),
              h('input', {
                key: 'i2',
                type: 'text',
                placeholder: '问题修理（可省略，默认用目录名）',
                value: form.label,
                onChange: (e) => setForm((p) => ({ ...p, label: e.target.value })),
              }),
              h('label', { key: 'l3' }, '用途'),
              h('input', {
                key: 'i3',
                type: 'text',
                placeholder: '修 bug、查日志（可省略）',
                value: form.note,
                onChange: (e) => setForm((p) => ({ ...p, note: e.target.value })),
              }),
            ),
            h(
              'div',
              { className: 'wilbot-reg-acts' },
              h(
                'button',
                { type: 'button', className: 'wilbot-reg-btn wilbot-reg-add', disabled: busy, onClick: add },
                busy ? '处理中…' : '加进来',
              ),
            ),
            candidates.length
              ? h(
                  'div',
                  null,
                  h('div', { className: 'wilbot-note', style: { marginTop: '8px' } }, '或者从现有工作区里挑：'),
                  h(
                    'div',
                    { className: 'wilbot-reg-chips' },
                    candidates.map((c) =>
                      h(
                        'button',
                        {
                          key: c.path,
                          type: 'button',
                          className: 'wilbot-reg-chip',
                          title: c.path,
                          disabled: busy,
                          onClick: () => setForm((p) => ({ ...p, path: c.path, label: p.label || c.label || '' })),
                        },
                        c.label || c.path.split(/[\\/]/).filter(Boolean).slice(-1)[0] || c.path,
                      ),
                    ),
                  ),
                )
              : null,
          ),

          // —— 已有列表 ——
          items.length === 0
            ? h('div', { className: 'wilbot-note' }, state.loading ? '正在读取…' : '还没加过延伸端。')
            : h(
                'div',
                { className: 'wilbot-reg-grid' },
                items.map((it) =>
                  h(
                    'div',
                    { key: it.id, className: 'wilbot-reg' },
                    h(
                      'div',
                      { className: 'wilbot-reg-head' },
                      h('span', { className: 'wilbot-reg-name' }, it.label || it.path.split(/[\\/]/).filter(Boolean).slice(-1)[0] || it.path),
                      h(
                        'span',
                        { className: 'wilbot-reg-badge', 'data-ok': it.groupingOk ? 'true' : 'false' },
                        it.groupingOk ? `已归组 · ${it.sessionCount} 条会话` : '未注册成 DSH 工作区',
                      ),
                    ),
                    h('div', { className: 'wilbot-reg-path' }, it.path),
                    it.note ? h('div', { className: 'wilbot-reg-note' }, it.note) : null,
                    it.recent && it.recent.length
                      ? h(
                          'div',
                          { className: 'wilbot-reg-recent' },
                          `最近在弄：${it.recent.map((x) => x.title || '未命名').join('、')}`,
                        )
                      : null,
                    editId === it.id
                      ? h(
                          'div',
                          { className: 'wilbot-reg-acts' },
                          h('input', {
                            type: 'text',
                            value: editNote,
                            placeholder: '用途备注',
                            style: { flex: '1 1 auto' },
                            onChange: (e) => setEditNote(e.target.value),
                          }),
                          h(
                            'button',
                            { type: 'button', className: 'wilbot-reg-btn', disabled: busy, onClick: () => saveNote(it) },
                            '保存',
                          ),
                          h(
                            'button',
                            { type: 'button', className: 'wilbot-reg-btn', onClick: () => { setEditId(''); setEditNote('') } },
                            '取消',
                          ),
                        )
                      : h(
                          'div',
                          { className: 'wilbot-reg-acts' },
                          h(
                            'button',
                            {
                              type: 'button',
                              className: 'wilbot-reg-btn',
                              onClick: () => {
                                setEditId(it.id)
                                setEditNote(it.note || '')
                              },
                            },
                            '改备注',
                          ),
                          h(
                            'button',
                            {
                              type: 'button',
                              className: 'wilbot-reg-btn',
                              'data-danger': 'true',
                              disabled: busy,
                              onClick: () => removeOne(it.id),
                            },
                            '移除',
                          ),
                        ),
                  ),
                ),
              ),
        ),
      )
    }

    function ExternalPartition() {
      const [state, setState] = useState({ loading: true, error: '', data: null })
      const [busy, setBusy] = useState(false)
      const [diag, setDiag] = useState(null)

      const load = useCallback(async () => {
        try {
          const data = await callApi('/status')
          setState({ loading: false, error: '', data })
        } catch (e) {
          setState({ loading: false, error: String((e && e.message) || e), data: null })
        }
      }, [])

      useEffect(() => {
        void load()
      }, [load])

      // QQ 通道连着的时候每 5 秒拉一次状态：状态灯、日志、在回几条都靠它刷新。
      useEffect(() => {
        const timer = setInterval(() => {
          if (typeof document !== 'undefined' && document.visibilityState === 'hidden') return
          void load()
        }, 5000)
        if (typeof timer?.unref === 'function') timer.unref()
        return () => clearInterval(timer)
      }, [load])

      const onToggle = useCallback(
        async (channel, next) => {
          setState((prev) => {
            const data = prev.data
            if (!data) return prev
            return {
              ...prev,
              data: {
                ...data,
                channels: data.channels.map((c) => (c.id === channel.id ? { ...c, enabled: next } : c)),
              },
            }
          })
          setBusy(true)
          try {
            const data = await postApi('/channels/toggle', { id: channel.id, enabled: next })
            setState((prev) => ({ ...prev, error: '', data: { ...(prev.data || {}), channels: data.channels } }))
          } catch (e) {
            setState((prev) => ({ ...prev, error: String((e && e.message) || e) }))
            void load()
          } finally {
            setBusy(false)
          }
        },
        [load],
      )

      const onSelfTest = useCallback(async () => {
        setBusy(true)
        try {
          await postApi('/channels/qq/selftest', {})
          setState((prev) => ({ ...prev, error: '' }))
          void load()
        } catch (e) {
          setState((prev) => ({ ...prev, error: String((e && e.message) || e) }))
        } finally {
          setBusy(false)
        }
      }, [load])

      const onDiagnose = useCallback(async () => {
        setBusy(true)
        try {
          const data = await callApi('/channels/qq/diagnose')
          setDiag(data)
          setState((prev) => ({ ...prev, error: '' }))
        } catch (e) {
          setState((prev) => ({ ...prev, error: String((e && e.message) || e) }))
        } finally {
          setBusy(false)
        }
      }, [])

      const data = state.data
      return h(
        'div',
        { className: 'wilbot-scroll' },
        h(
          'div',
          { className: 'wilbot-pane' },
          state.error ? h('div', { className: 'wilbot-error', style: { margin: 0 } }, state.error) : null,
          h(
            'div',
            { className: 'wilbot-note' },
            state.loading
              ? '正在读取…'
              : '每个通道是一个独立开关。打开它，我就能在那一边出现；关掉就彻底断开。QQ 需要本机的 SnowLuma 先登着；B 站用你那个号登录，打开后可以粘 BV 号看视频与热评。',
          ),
          (data && data.channels ? data.channels : []).map((c) =>
            h(
              ChannelCard,
              {
                key: c.id,
                channel: c,
                busy,
                onToggle: (ch, next) => void onToggle(ch, next),
                onSelfTest: c.id === 'qq' ? () => void onSelfTest() : null,
                onDiagnose: c.id === 'qq' ? () => void onDiagnose() : null,
              },
              // B 站卡片的专属区（值班设置 + 粘 BV 号 → 视频卡 + 热评）
              c.id === 'bili'
                ? h(
                    'div',
                    { className: 'wilbot-bili-stack' },
                    h(DutyPanel, { api: API, enabled: !!c.enabled }),
                    h(BiliPanel, { api: API, enabled: !!c.enabled }),
                  )
                : null,
            ),
          ),
          diag
            ? h(
                'div',
                { className: 'wilbot-logs' },
                h('div', null, `SnowLuma 目录：${diag.snowlumaHome || '—'}`),
                h('div', null, `放行的 QQ：${(diag.allowPrivate || []).join('、') || '（没有，谁都不回）'}`),
                h(
                  'div',
                  null,
                  diag.ok
                    ? `能连上：${diag.self && diag.self.uin ? diag.self.uin : ''}${diag.self && diag.self.nickname ? `（${diag.self.nickname}）` : ''}`
                    : `连不上：${diag.why || '原因不明'}`,
                ),
                (diag.endpoints || []).map((e, i) => h('div', { key: `ep-${i}` }, `候选 ${e.uin} → ${e.why}`)),
                h('div', null, `通道现状：${(diag.live && diag.live.phase) || '—'}`),
              )
            : null,
          data
            ? h(
                'dl',
                { className: 'wilbot-meta' },
                h('dt', null, '插件版本'),
                h('dd', null, data.version || '—'),
                h('dt', null, '数据目录'),
                h('dd', null, data.dataDir || '—'),
                h('dt', null, '接口前缀'),
                h('dd', null, API),
              )
            : null,
        ),
      )
    }

    /* ==================================================================== */
    /* 整页                                                                  */
    /* ==================================================================== */

    /*
     * 背景状态提在 WilbotPage 这一层（2026-11-25 第二轮）：
     * 用户 m17062「背景范围我希望设置大一点，第一张图范围都可以覆盖」
     * → 背景从「只铺聊天区」改成铺整个 .wilbot-page，
     *   所以状态和属性都得挂到页面根节点上，聊天分区只负责把读到的值报上来。
     */
    function WilbotPage(props) {
      const [tab, setTab] = useState('chat')
      const [benchOpen, setBenchOpen] = useState(true)
      // 浓度默认 0.72（= 原 mid 档）；滑块给 0~1 的小数。
      // 状态放在这一层而不是 ChatPartition：2026-11-25 第二轮背景要铺满整页，
      // 顶栏 + 输入区 + 右侧工作台都得看到同一个值。
      const [backdrop, setBackdrop] = useState({ preset: 'none', opacity: 0.72, custom: null })

      /*
       * 背景的唯一写入口。四种 payload：
       *   { __replace }   → 启动时把 /session 带回来的初值灌进来，不发请求
       *   { dataUrl }     → POST /backdrop/image（几 MB base64，Host 侧单独放宽了 body 上限）
       *   { removeImage } → DELETE /backdrop/image
       *   其余            → POST /backdrop（preset / opacity 这类小 JSON）
       * 每次都拿响应里的 backdrop 覆盖本地状态，不做乐观更新 —— 背景是纯展示，
       * 慢半秒没感觉；但状态与磁盘不一致会让人以为「点了没反应」。
       */
      const onBackdropChange = useCallback(async (payload) => {
        const body = payload || {}
        if (body.__replace) {
          setBackdrop(body.__replace)
          return
        }
        let result = null
        if (body.dataUrl !== undefined) result = await postApi('/backdrop/image', { dataUrl: body.dataUrl })
        else if (body.removeImage) result = await callApi('/backdrop/image', { method: 'DELETE' })
        else result = await postApi('/backdrop', body)
        if (result && result.backdrop) setBackdrop(result.backdrop)
      }, [])

      /*
       * 背景初值：这一层是背景状态的唯一归属，所以自己也去 /session 拉一次。
       *
       * 不靠 ChatPartition 转发：它只在「聊天」分区挂着，切到「对外」时会被卸掉；
       * 而且子组件在 mount 时回头调父组件的 setState，会让父组件重渲染、子组件
       * 重建、effect 再跑一遍 —— 冒出「组件一直在标脏」的死循环（2026-11-25 撞过）。
       * 这里用空依赖的 effect，一个挂载周期只拉一次。
       */
      useEffect(() => {
        let cancelled = false
        void (async () => {
          try {
            const saved = await callApi('/session')
            if (cancelled) return
            if (saved && saved.backdrop) setBackdrop(saved.backdrop)
            // 原生侧栏隐藏名单（用户 2026-12-02）：Host 已经把「常驻会话 + 所有话题」
            // 派生好了，这里接住就立刻重画那条 <style>，不等用户去点刷新。
            if (saved && Array.isArray(saved.hiddenSessionIds)) {
              HIDDEN_SESSION_IDS = saved.hiddenSessionIds.slice()
              syncHiddenRows()
              // 侧栏由 DSH 自己渲染，随时可能因为展开/折叠/新建而重画。
              // 观察器统一由 ensureHideObserver 管（apply 阶段也会调一次），
              // 这里只保证它已经挂上。
              ensureHideObserver()
            }
          } catch {}
        })()
        return () => {
          cancelled = true
        }
      }, [])

      const services = useMemo(
        () => ({
          sessions: props.sessions,
          remote: props.remote,
          api: props.api,
          uiWorkspace: props.uiWorkspace,
          fileUpload: props.fileUpload,
        }),
        [props.sessions, props.remote, props.api, props.uiWorkspace, props.fileUpload],
      )

      const tabs = useMemo(
        () => [
          { id: 'chat', label: '聊天' },
          { id: 'regions', label: '延伸端' },
          { id: 'external', label: '对外' },
        ],
        [],
      )

      const back = () => {
        try {
          props.back?.()
        } catch {}
      }

      // 背景要不要铺：预设为 none 且没有自定义图 = 完全不铺（伪元素不生成，和没这功能一样）。
      // 有自定义图时 preset 是什么都无所谓 —— 图优先（Host 侧选预设会顺手删图）。
      const backdropCustom = !!(backdrop && backdrop.custom && backdrop.custom.updatedAt)
      const backdropActive = !!(
        backdrop &&
        ((backdrop.preset && backdrop.preset !== 'none') || backdropCustom)
      )
      const backdropMask =
        backdrop && Number.isFinite(Number(backdrop.opacity))
          ? Math.min(1, Math.max(0, Number(backdrop.opacity)))
          : 0.72

      return h(
        'div',
        {
          className: 'wilbot-page',
          /*
           * 背景（用户 2026-11-25 两轮要求：先「加个壁纸一样的背景」，再
           * 「范围设置大一点，第一张图范围都可以覆盖」→ 从聊天区提到整页）。
           *
           * 用一个 data-backdrop 表达三态而不是三个布尔：
           *   'image'   → 有自定义图，走 --wilbot-backdrop-url
           *   'preset'  → 内置纯 CSS 预设，靠 data-preset 选哪个
           *   undefined → 完全不铺
           * CSS 只认属性不认 JS 状态，所以刷新后不会先闪一下纯色再出图。
           */
          'data-backdrop': backdropActive ? (backdropCustom ? 'image' : 'preset') : undefined,
          'data-preset': backdropActive && !backdropCustom ? backdrop.preset : undefined,
          style: backdropActive
            ? {
                '--wilbot-backdrop-mask': String(backdropMask),
                ...(backdropCustom
                  ? { '--wilbot-backdrop-url': `url("${API}/backdrop/raw?v=${backdrop.custom.updatedAt}")` }
                  : {}),
              }
            : undefined,
        },
        h(
          'div',
          { className: 'wilbot-head' },
          h(
            'div',
            { className: 'wilbot-brand' },
            h('span', { className: 'wilbot-brand-mark' }, h(WilbotIcon, { size: 17 })),
            h('span', null, 'wilbot'),
          ),
          h(
            'div',
            { className: 'wilbot-tabs', role: 'tablist' },
            tabs.map((t) =>
              h(
                'button',
                {
                  key: t.id,
                  type: 'button',
                  role: 'tab',
                  className: 'wilbot-tab',
                  'aria-selected': tab === t.id ? 'true' : 'false',
                  onClick: () => setTab(t.id),
                },
                t.label,
              ),
            ),
          ),
          h(
            'div',
            { className: 'wilbot-head-right' },
            tab === 'chat'
              ? h(
                  'button',
                  {
                    type: 'button',
                    className: 'wilbot-iconbtn',
                    'aria-pressed': benchOpen ? 'true' : 'false',
                    'aria-label': benchOpen ? '收起工作台面板' : '展开工作台面板',
                    title: benchOpen ? '收起工作台面板' : '展开工作台面板',
                    onClick: () => setBenchOpen((v) => !v),
                  },
                  h(PanelIcon),
                )
              : null,
            h(
              'button',
              {
                type: 'button',
                className: 'wilbot-iconbtn',
                'aria-label': '返回会话',
                title: '返回会话',
                onClick: back,
              },
              h(CloseIcon),
            ),
          ),
        ),
        h(
          'div',
          { className: 'wilbot-body' },
          tab === 'chat'
            ? h(ChatPartition, {
                services,
                benchOpen,
                onToggleBench: () => setBenchOpen((v) => !v),
                // 背景状态在 WilbotPage 上（要铺整页），ChatPartition 只负责转发动作。
                backdrop,
                onBackdropChange,
              })
            : tab === 'regions'
              ? h(RegionsPartition)
              : h(ExternalPartition),
        ),
      )
    }

    /* ==================================================================== */
    /* 注册                                                                  */
    /* ==================================================================== */

    return {
      // inject 里只留 slots —— 它是「没有就真的没法注册任何界面」的那一个。
      //
      // 2026-11-19：这里原来是 ['slots','sessions','remote','uiWorkspace']，
      // 结果用户报「我的 wilbot 去哪了」：左侧栏图标整个消失，而 Host 侧
      // fiberPhase 还是 active、四个端点全 200。原因就是 cordis 的 inject
      // 是「全有或全无」—— 数组里任何一个名字当下取不到实现，整条 fiber
      // 就 INACTIVE，apply 根本不跑，图标与整页都不会注册。
      // 而 sessions / remote / uiWorkspace / fileUpload 全都是「缺了只是少个
      // 功能」的可选服务（聊天列表空、文件按钮隐藏），不该拿整个面板来陪葬。
      //
      // 现在除 slots 外一律走 ctx.get(name) 在运行时取：cordis 的 get 不要求
      // inject（只查 store），取不到回 undefined，各处自己降级。
      // 注意不能再写 `|| ctx.sessions` 这种属性访问兜底 —— 没 inject 时
      // 读 ctx.xxx 会抛 `cannot get property "xxx" without inject`。
      inject: ['slots'],
      apply(ctx) {
        // 样式：按包名前缀挂一个 <style>，卸载时摘掉。
        if (typeof document !== 'undefined' && !document.querySelector(`style[data-plugin-css="${CSS_TAG}"]`)) {
          const style = document.createElement('style')
          style.setAttribute('data-plugin-css', CSS_TAG)
          style.textContent = CSS
          document.head.appendChild(style)
          if (typeof ctx.effect === 'function') {
            ctx.effect(
              () => () => {
                try {
                  style.remove()
                } catch {}
              },
              'wilbot: 面板样式',
            )
          }
        }

        // 原生侧栏隐藏名单（用户 2026-12-02）：先按上一次拿到的名单画一遍，
        // 然后**主动去拉一次权威名单** —— 不能等 WilbotPage 挂载：
        // 用户刷新完页面如果直接待在侧栏、不进 wilbot 页，那个组件根本不渲染，
        // 名单就一直是空的（用户 2026-12-02 报「怎么没变」就是这儿）。
        try {
          syncHiddenRows()
          // 拉一次权威名单；失败就 3 秒后补一次（插件 activation 有时比 Host 路由早）。
          void loadHiddenSessions().then((ok) => {
            if (ok) return
            try {
              const tick = (typeof window !== 'undefined' && window.setTimeout) || setTimeout
              tick(() => {
                void loadHiddenSessions()
              }, 3000)
            } catch {}
          })
          if (typeof window !== 'undefined') {
            // DSH 首屏渲染比插件 activation 晚，锚点可能还不存在；
            // 一帧后再试一次（只补 observer，不重复拉接口）。
            const tick = window.setTimeout || setTimeout
            tick(() => {
              try {
                ensureHideObserver()
              } catch {}
            }, 1200)
          }
          if (typeof ctx.effect === 'function') {
            ctx.effect(
              () => () => {
                // 卸载时把那条动态 <style> 摘掉，否则侧栏那几行会一直藏着，
                // 而插件已经没了 —— 下次 DSH 升级排查时这是最容易被当成 bug 的状态。
                try {
                  const el =
                    typeof document !== 'undefined' && typeof document.querySelector === 'function'
                      ? document.querySelector(`style[data-plugin-css="${HIDE_CSS_TAG}"]`)
                      : null
                  if (el) el.remove()
                  if (hideObserver) hideObserver.disconnect()
                  hideObserver = null
                  HIDDEN_SESSION_IDS = []
                } catch {}
              },
              'wilbot: 侧栏隐藏名单',
            )
          }
        } catch {}

        const slots = typeof ctx.get === 'function' ? ctx.get('slots') : undefined
        if (!slots || typeof slots.inject !== 'function') return

        // ① 左侧栏一级入口。label 用 thunk 才能跟着语言切换重读。
        slots.inject('sidebar.panellist', () =>
          slots.register(
            {
              name: 'sidebar.panellist',
              id: PANEL_ID,
              order: 12,
              label: () => 'wilbot',
            },
            WilbotIcon,
          ),
        )

        // ② 整页。key 必须等于上面的 id，否则点图标会抛「找不到面板」。
        slots.inject('main', () =>
          slots.register(
            {
              name: 'main',
              key: PANEL_ID,
              inject: () => ({
                api: API,
                // 下面这些全是可选服务，一律只走 ctx.get。
                // 注意：不要再写 `|| ctx.xxx` 兜底 —— 没 inject 时读 ctx.xxx
                // 会抛 `cannot get property "xxx" without inject`，而这里一旦抛，
                // 整个面板就渲染失败（2026-11-19 那次「wilbot 不见了」的教训）。
                // 聊天分区的两个数据源：sessions 提供列表快照（与主界面同一份），
                // remote.session 提供 follow/prompt/page/modelCatalog/selectModel。
                sessions: typeof ctx.get === 'function' ? ctx.get('sessions') : undefined,
                remote: typeof ctx.get === 'function' ? ctx.get('remote.session') : undefined,
                // 「在原生界面打开」：uiWorkspace.openSession 会 retain 该会话、
                // 把它设成主视图并 selectPanel(null) 回到会话页 —— 正是原生
                // 侧栏点一条会话的效果。缺这个服务时按钮自动隐藏。
                uiWorkspace:
                  typeof ctx.get === 'function' ? ctx.get('uiWorkspace') : undefined,
                // 官方上传服务（`@deepseek-ai/dsh-client-file-upload` 的 fileUpload）。
                // 2026-11-15 用户要「像 QQ 一样」的图片/文件按钮：DSH 本来就有这套
                // 链路，没必要自己拼 XHR —— upload() 传文件、uploadImage() 传图，
                // 都回 `{ok, value:{receiptId, ...}}`，prompt 里带 receiptId 就能发。
                // 缺这个服务时工具条的图片/文件按钮自动隐藏。
                //
                // 只走 ctx.get：它不要求 inject（cordis 的 get 直接查 store），
                // 而 `ctx.fileUpload` 这种属性访问在没 inject 时会抛
                // `cannot get property "fileUpload" without inject`。
                fileUpload:
                  typeof ctx.get === 'function' ? ctx.get('fileUpload') : undefined,
                // `selectPanel(null)` = 回到会话界面（官方语义：null 选中 Conversation
                // 且不改变当前会话）。不要自己去拼返回按钮的逻辑。
                back: () => {
                  try {
                    const layout = typeof ctx.get === 'function' ? ctx.get('layout') : undefined
                    layout?.selectPanel?.(null)
                  } catch {}
                },
              }),
            },
            WilbotPage,
          ),
        )
      },
    }
  },
})
