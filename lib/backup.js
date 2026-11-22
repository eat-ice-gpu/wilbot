/**
 * 数据文件的自动备份（2026-11-13 用户点单「先做数据自动备份」）。
 *
 * 为什么要这个东西：
 *   `plugins-data/wilbot/` 下四个 json 原来是**零备份**——
 *   `state.json` 存着常驻会话指针（测试时被顶走过一次，靠手动改回），
 *   `duty-state.json` 存着草稿池和已经刷过哪些视频的记录，
 *   而 `/session/delete` 是真删磁盘、没有回收站。
 *   也就是说：任何一次写坏，就直接没了，只能靠记忆重建。
 *
 * 做法（有三条刻意的取舍）：
 *   1. **写之前存，不是写之后存。** 保存的是「这次写入会覆盖掉的那份」，
 *      所以哪怕新内容写坏了，上一版好的还在。
 *   2. **按内容哈希去重。** 值班那套状态在一次运行里会写好几次，
 *      不去重会瞬间铺满备份目录；内容没变就不存第二份。
 *   3. **每个文件最多留 N 份（默认 10），只删最旧的。**
 *      不做无上限堆积，也不做整目录打包——回滚时要能一眼挑出是哪一份。
 *
 * 备份落在 `<dataDir>/backups/`，文件名形如 `state.20261113-221345.json`，
 * 新文件叫 `state.json`，两者一眼能对上。
 */
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, readdirSync, statSync, unlinkSync, writeFileSync } from 'node:fs'
import { basename, dirname, join, resolve, sep } from 'node:path'

/** 每个文件保留多少份。10 份 × 几 KB，占不了多少地方，但够回溯。 */
const DEFAULT_KEEP = 10

/**
 * 只有这些名字的备份允许被还原回去（白名单，绝不按用户传的路径乱写）。
 *
 * ⚠️ 这里是**唯一**的名单：`status()` 统计、`list()` 列表、`restore()` 还原全按它过滤。
 * 也就是说「index.js 里调了 keepBeforeWrite(file)」还不够 —— 不加进这个集合，
 * 那些备份存了却看不见也拿不回来。2026-11-20 体检时就踩在这上面：
 * persona 一直在存（10 份），但面板不显示、restore 报「这个文件不允许还原：persona」。
 * 以后新增可备份文件，两处必须同时改。
 */
export const RESTORABLE = new Set([
  'channels',
  'state',
  'duty',
  'duty-state',
  'persona',
  // 2026-11-21：派活任务表与每日蒸馏结果也开始备份。
  // dispatch-jobs 记着派出去但没干完的活（重启后要能告诉用户「那几件断了」）；
  // daily 是昨天压出来的那段摘要，重算要读一堆会话日志，值钱。
  'dispatch-jobs',
  'daily',
])

const pad2 = (n) => String(n).padStart(2, '0')

/** `2026-11-13 22:13:45` → `20261113-221345`。文件名里带秒，不用毫秒，读起来更像人写的。 */
function stamp(d) {
  return (
    `${d.getFullYear()}${pad2(d.getMonth() + 1)}${pad2(d.getDate())}` +
    `-${pad2(d.getHours())}${pad2(d.getMinutes())}${pad2(d.getSeconds())}`
  )
}

function hashOf(buf) {
  return createHash('sha256').update(buf).digest('hex').slice(0, 16)
}

export function createBackup({ dataDir, keep = DEFAULT_KEEP, log = () => {} } = {}) {
  const dir = join(dataDir, 'backups')
  const limit = Math.max(1, Math.min(50, Number(keep) || DEFAULT_KEEP))

  /** 这个文件的所有备份，最新的在前。 */
  function listFor(base) {
    try {
      return readdirSync(dir)
        .filter((n) => n.startsWith(`${base}.`) && n.endsWith('.json'))
        .map((n) => {
          const full = join(dir, n)
          const st = statSync(full)
          return { name: n, path: full, size: st.size, mtime: st.mtimeMs }
        })
        .sort((a, b) => b.mtime - a.mtime)
    } catch {
      return []
    }
  }

  /** 超量的只删最旧的。返回删掉几个。 */
  function prune(base) {
    let removed = 0
    for (const item of listFor(base).slice(limit)) {
      try {
        unlinkSync(item.path)
        removed += 1
      } catch {}
    }
    return removed
  }

  /**
   * 在覆盖 `file` 之前调一次。
   * 返回 `{ ok, name?, skipped?, why? }` —— 调用方不该因为备份失败就不写，
   * 所以这里永远不抛，只报告。
   */
  function snapshot(file) {
    try {
      if (!file || !existsSync(file)) return { ok: false, why: '文件还不存在，没什么可备份的' }
      const raw = readFileSync(file)
      const base = basename(file).replace(/\.json$/i, '')
      const hash = hashOf(raw)

      // 和最近一份内容一样就不存了——值班状态一次运行会写好几遍，全存会刷屏。
      const newest = listFor(base)[0]
      if (newest) {
        try {
          if (hashOf(readFileSync(newest.path)) === hash) {
            return { ok: true, skipped: true, name: newest.name }
          }
        } catch {}
      }

      mkdirSync(dir, { recursive: true })
      let name = `${base}.${stamp(new Date())}.json`
      // 同一秒内连写两次（少见，但 import 时清理脏值会撞上）就加编号。
      let n = 2
      while (existsSync(join(dir, name))) {
        name = `${base}.${stamp(new Date())}-${n}.json`
        n += 1
      }

      const target = join(dir, name)
      writeFileSync(target, raw)
      prune(base)
      return { ok: true, name, bytes: raw.length }
    } catch (e) {
      const why = String((e && e.message) || e)
      try {
        log(`备份失败（${basename(String(file))}）：${why}`)
      } catch {}
      return { ok: false, why }
    }
  }

  /** 给界面看的概览：每个文件几份、最近一次什么时候。 */
  function status() {
    const byBase = {}
    let total = 0
    try {
      for (const name of readdirSync(dir)) {
        if (!name.endsWith('.json')) continue
        const base = name.split('.')[0]
        if (!RESTORABLE.has(base)) continue
        const full = join(dir, name)
        let st
        try {
          st = statSync(full)
        } catch {
          continue
        }
        total += 1
        const row = byBase[base] || (byBase[base] = { base, count: 0, latest: 0, bytes: 0 })
        row.count += 1
        row.bytes += st.size
        if (st.mtimeMs > row.latest) row.latest = st.mtimeMs
      }
    } catch {}
    return {
      dir,
      keep: limit,
      total,
      files: Object.values(byBase).sort((a, b) => a.base.localeCompare(b.base)),
    }
  }

  /** 列出某个文件的全部备份（给「还原」列表用）。 */
  function list(base) {
    const b = String(base || '').trim()
    if (!RESTORABLE.has(b)) return []
    return listFor(b).map((x) => ({ name: x.name, size: x.size, at: x.mtime }))
  }

  /**
   * 把某份备份还原回原来的文件。
   * 只认白名单里的名字 + 只认 backups 目录里的文件，绝不按外部传的路径写。
   *
   * 返回 `{ ok, name, target, needsReload, why? }`。
   */
  function restore(name) {
    const n = String(name || '').trim()
    if (!/^[a-z-]+\.\d{8}-\d{6}(-\d+)?\.json$/.test(n)) {
      return { ok: false, why: `备份文件名不合法：${n || '（空）'}` }
    }
    const base = n.split('.')[0]
    if (!RESTORABLE.has(base)) return { ok: false, why: `这个文件不允许还原：${base}` }

    const root = resolve(dir)
    const src = resolve(root, n)
    if (!src.startsWith(root + sep) || dirname(src) !== root) {
      return { ok: false, why: '备份文件跑到目录外面去了，拒绝操作' }
    }
    if (!existsSync(src)) return { ok: false, why: `找不到这份备份：${n}` }

    const target = join(dataDir, `${base}.json`)
    try {
      // 还原之前先把当前状态存一份——还原本身也可能是个错误决定。
      snapshot(target)
      writeFileSync(target, readFileSync(src))
      log(`已把 ${n} 还原到 ${basename(target)}`)
      return {
        ok: true,
        name: n,
        target: basename(target),
        // duty.json / duty-state.json 是启动时读进内存的，光改磁盘不会立刻生效。
        needsReload: base === 'duty' || base === 'duty-state',
      }
    } catch (e) {
      return { ok: false, why: String((e && e.message) || e) }
    }
  }

  return { dir, keep: limit, snapshot, status, list, restore }
}
