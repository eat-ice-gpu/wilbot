# 上架 DSH 插件市场：三步（全都只需要网页，不用命令行）

> 结论先说：**能上，而且别人装的时候不需要 git**。
> 走「GitHub Release 附件 tarball」这条路 —— 市场目录里 1274 个插件就是这么发的。

---

## 为什么不是「发 npm」

也能发，但你想省事：npm 需要账号 + 2FA + `npm publish`，这台机器两样都没有。
GitHub Release 附件这条路完全不需要命令行，网页上传 tgz 就行，而且**市场会优先展示它**而不是源码构建命令。

---

## 第 1 步：GitHub 建仓库 + 传代码（约 5 分钟）

1. 打开 https://github.com/new
2. **Repository name** 填 `wilbot`
3. 选 **Public**（私有仓库市场索引不到）
4. **不要**勾 "Add a README file" / .gitignore / license —— 本地都有，勾了会冲突
5. 点 **Create repository**
6. 在新仓库页面点 **uploading an existing file**

要传的**只有这些**（`.bak-20261107`、`_smoke_dbg.mjs`、`_tmp` 都不要传）：

```
package.json
index.js
client.js
cordis.patch.yml
README.md
LICENSE
icon.png
.gitignore
lib/backup.js
lib/bili-channel.js
lib/bili-duty.js
lib/daily.js
lib/qq-channel.js
lib/search-index.js
tools/install-mobile.sh
tools/smoke-client.mjs
```

提交信息写 `wilbot 0.1.2`。

然后：仓库首页右侧 **About** 齿轮 ⚙ → **Topics** 填 `dsh-plugin` → 保存。

> ✅ `package.json` 里的 GitHub 用户名已经是 `eat-ice-gpu`（3 处：`repository.url`、`homepage`、`bugs.url`），不用改。

---

## 第 2 步：发一个 Release，把 tgz 传成附件（约 3 分钟）

这一步是整个方案的关键——**有了它，别人装的时候才不需要 git**。

1. 仓库页面右侧 **Releases** → **Draft a new release**
2. **Choose a tag** 输入 `v0.1.2` → 点 **Create new tag on publish**
3. **Release title** 填 `wilbot 0.1.2`
4. 描述随便写（比如「首次公开发布」）
5. 把 `wilbot-0.1.2.tgz` 拖进 **Attach binaries** 框
   - 这是 `pnpm pack` 的产物（在打包输出目录里，文件名 `wilbot-<版本>.tgz`）
   - 找不到就重新跑一次 `pnpm pack`
6. 点 **Publish release**

> ⚠️ 文件名有两种选择，**只能选一种**：
> - **不带版本号**（推荐）：把附件改名成 `wilbot.tgz`，yml 里用 `releases/latest/download/wilbot.tgz` —— 以后发新版不用改 yml
> - **带版本号**：`wilbot-0.1.2.tgz`，yml 里必须钉住 tag：`releases/download/v0.1.2/wilbot-0.1.2.tgz`
>
> `latest/download/` 只在请求时解析 latest，**文件名是照字面取的**。带版本号的附件名配 `latest/download/` 会在你下次发版当天 404，而且没人会察觉。

---

## 第 3 步：等满 1 天，然后提 PR（约 2 分钟）

CI 会查询仓库创建时间，**不满 1 天直接拒**。可以先去干别的。

满 1 天后：

1. 打开 https://github.com/awesome-dsh-plugin/awesome-dsh-plugin
2. 进 `data/plugins/` 目录 → **Add file** → **Create new file**
3. 文件名：`你的GitHub用户名__wilbot.yml`（**两个下划线**）
4. 内容用仓库里 `awesome-plugin-entry.yml`（里面已经是 `eat-ice-gpu`），存成 `data/plugins/eat-ice-gpu__wilbot.yml`
5. 提交 PR，标题 `Add wilbot`

CI 会依次检查：条目数 ≤3 → `dsh.bundle` 存在 → 仓库年龄 → awesome-lint。
**任何一项不过，它会在 PR 里写清楚要改什么**，改完推到同一分支即可，不用重开 PR。

---

## 我这边已经替你处理掉的坑

| 检查项 | 状态 |
| --- | --- |
| `dsh.bundle` 声明（只写 `dsh.client` 会被拒） | ✅ `"bundle": { "patch": "./cordis.patch.yml" }` |
| peer 范围排除预发布版本 | ✅ 实测本机 `0.2.1-rc.3` 与未来 `0.2.2-rc.x` 都在范围内（原来的 `>=0.2.0-rc.2` **匹配不到** `0.2.1-rc.3`，是个静默 ERESOLVE 陷阱） |
| icon 是 SVG（会被拒） | ✅ 改成 180×180 `icon.png` |
| `tarball` 指向别的仓库（会被拒） | ✅ 模板里 tarball 与 url 同仓库，这是市场代码里硬校验的 |
| 描述里的 `: ` 破坏 YAML | ✅ 描述用单行、无冒号+空格 |
| 装了不能用（缺配置） | ✅ v0.1.2 自举：建目录 / 自动接记忆库 / 缺 QQ 和 B站凭证时只是对应功能不可用 |
| 从源码装需要 git | ✅ 走 tarball 附件就绕过了，实测 pnpm 装本地 tgz 只需 707ms |

---

## 提 PR 之后

- 改代码 → 网页重传对应文件即可（Git 条目装的是最新提交）
- 发新版 → 再发一个 Release，附件同样命名规则
- PR 上出现 `held: author` 标签不是被拒，是等你改。改完推同一分支 + 留**一条**评论说明即可（反复推送不会更快）
