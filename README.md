# wilbot

住在 DSH 里的聊天面板：左侧栏一个一级入口，点开是一整页「像 QQ 一样的聊天界面」＋「对外通道」两分区。

- **聊天分区**：常驻一个会话（她是同一个人，记得你），可以开新话题；支持图片 / 文件 / 表情 / 粘贴 / 拖拽。
- **对外分区**：QQ 通道（走 SnowLuma / OneBot v11）、B 站通道（看视频、起草评论草稿、值班刷视频＋私信推荐）。
- **中枢**：工作台注入（她每一步都知道工作台最近在聊什么）、`workbench_recall` 检索、`dispatch` 把活派到后台干、每天自动整理前一天。

---

## 安装

包名 `wilbot`，三种装法任选（都是 DSH 插件页「添加插件」里填）：

| 填什么 | 说明 |
| --- | --- |
| `wilbot` | 从 npm 装（若已发布） |
| `github:you/wilbot` | 从 Git 仓库装 |
| `wilbot` | npm 名（发布到 npm 后可用） |
| `github:owner/wilbot` | **GitHub 仓库**（市场里点安装走的就是这条） |
| `F:\path\to\wilbot-0.1.2.tgz` | **本地压缩包绝对路径**（离线分发用这个） |
| `F:\path\to\wilbot` | 本地目录绝对路径（开发时用） |

> 本地路径必须是**绝对路径**；相对路径会被拒绝（`a local path must be absolute`）。

装完在插件页启用，然后 **Ctrl+R 刷新页面**（客户端 JS 只在页面加载时跑一次），左侧栏出现纸飞机图标即可。

## 装完就能用（插件自己做的事）

**不需要手动建目录、也不需要手动接记忆库。** 插件第一次启动时会自己做：

1. **建工作目录**：`homeDir` 为空时按 `<工作区上级>/wilbot` → `~/wilbot` 的顺序取第一个可用的，不存在就建出来。
2. **接记忆库**：往上找最多 4 层，看见哪个目录里有 `.dsh-meow/memory.db` 就把 `<homeDir>\.dsh-meow` 联接过去（Windows 用 junction，不需要管理员权限）。找不到就按全新环境处理——从零开始记，不报错。
3. **建数据目录**：`$DSH_HOME/plugins-data/wilbot/`（或 `dataDir` 指定的地方），里面放会话登记、草稿池、备份、头像、检索索引。

开机自检的结果可以在 `/wilbot/api/session` 的 `bootstrap` 字段里看到：

```json
{ "home": "…\\wilbot", "created": true, "linked": true, "linkTarget": "…\\.dsh-meow", "why": "" }
```

`created` / `linked` 就是「这次装的时候替你建了什么」。

## 手机 / 另一台机器上一条命令装好

如果这台机器的 DSH 跟电脑在同一局域网，且电脑上跑着记忆同步服务（默认 8787），可以在手机终端里：

```sh
curl -fsSL "http://<电脑IP>:8787/wilbot-install.sh?token=<令牌>" | sh
```

它会把最新的 `wilbot-*.tgz` 拉下来、解包、建工作目录、接记忆库、挂进 profile 的 `node_modules` 和 `dsh.profile.bundles`，然后告诉你重启 DSH。

没有 tar 的环境（比如某些 PRoot）会自动退到用 node 内置 zlib 解包。

## 首次安装后要做的两件事（都可以不做）

1. **QQ 通道**：需要先装 [SnowLuma](https://github.com/SnowLuma/SnowLuma)（OneBot v11 实现），并让它的配置目录名是 `~/snowluma`（默认），或者在插件配置里把 `snowlumaHome` 填成实际路径；再把**你自己的 QQ 号**填进 `allowPrivate`（留空 = 谁都不回）。
2. **B 站通道**：需要一份 B 站凭证（`$DSH_HOME/bili-watch/credential.json`，装了 `dsh-bili-watch` 就会自动生成）。没有凭证时 B 站卡片会显示「未登录」，其它功能不受影响。

## 配置项

都在 `cordis.patch.yml` 的 `config` 段，也可在插件页的设置里改：

| 键 | 默认 | 作用 |
| --- | --- | --- |
| `dataDir` | 空（= `$DSH_HOME/plugins-data/wilbot`） | 数据根目录 |
| `apiPrefix` | `/wilbot/api` | 面板接口前缀 |
| `homeDir` | 空（= `~/wilbot`） | 话题会话的工作目录 |
| `snowlumaHome` | 空（= `~/snowluma`） | SnowLuma 安装位置 |
| `allowPrivate` | `[]` | 允许私聊的 QQ 号，空 = 谁都不回 |
| `thinTools` | `true` | 三层架构：收走闲聊层「会动手」的工具，只留读文件 + `dispatch` |
| `memoryHabits` | `true` | 在近况里附一段「什么时候该自己记」的记忆纪律 |

## 数据与权限

- 数据全部落在 `dataDir`（默认 `$DSH_HOME/plugins-data/wilbot`）：`state.json`（会话登记）、`channels.json`、`duty.json` / `duty-state.json`（B 站值班）、`persona.json`、`avatars/`、`search-index/`、`backups/`。
- **不做任何自动对外动作**：B 站的评论必须先攒成草稿，由人在面板上点确认才发；私信收件人只认面板上填的号。
- 面板接口只接受**本机回环**请求（`127.0.0.1` / `localhost` / `::1`），跨站写请求还需要 `content-type: application/json`。手机要访问请把 wilbot 装到手机自己的 DSH 上，而不是从浏览器远程开电脑的界面。

## 已知限制

- 聊天气泡按纯文本渲染，不解析 Markdown（`**加粗**` 会原样显示）。
- 回复是「一次性吐出整段」，不是逐句蹦。
- DSH 关掉她就不在了（没有常驻进程）。
- B 站新号（节操值 < 71 或未绑手机）发评论会进审核队列，别人看不到。

## 许可

MIT，见 [LICENSE](./LICENSE)。
