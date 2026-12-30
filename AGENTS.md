# 单词场景练习台（Word Desk） · DSH 插件 — 仓库地图

给接手的人和 agent 看。用户怎么装看 [README](./README.md)，版权归属看 [NOTICE](./NOTICE.md)。

这份文件只放**很少变的东西**：每个文件干什么、改哪里要动哪里。会变的数字（体积、条数、版本）不放这里，它们各自只有一处定义，由 `test/docs.mjs` 盯着。

## 是什么

DeepSeek Harness 插件，支持词缀拆解背词和场景对话练习。在 DSH 里以同源 iframe 打开一个静态练习站，通过一次性令牌的桥接调用宿主自己的 LLM。

两半：

- **Host 半** `lib/index.js` — 注册 `/wd/` 静态路由、签发一次性令牌、把页面发来的对话转给 `ctx.llm.stream`，并解析该用哪个 provider/model。
- **浏览器半** `lib/client.js` — 在 DSH 里注册两个入口（右侧栏页签、左侧栏整页），把页面装进 iframe，并代理页面与 Host 之间的消息。

`assets/wd/` 是练习站本体，最初从 Word Desk 网页版带入，此后两边已各自演进、出现明显分叉，除由同步脚本镜像的页面、样式、逻辑与分义项录音外，插件特有能力不回同步到网页版。

共享内容（词根表 `content/roots.json` 与 `roots-data.js`）需要按需手动同步。源房在 word-desk 仓库的 `tools/build-roots.py`，它拿那边的种子 roots.json 当底，按规则把可透明拆解的内置词补进 `words`。要改词根去那边改、重新生成，再把 `content/roots.json`、`roots-data.js` 和三件套的最后一步（`content/manifest.json` 里的 `roots.version` / `roots.count`、`sw.js` 的缓存版本）一起同步过来，少一步用户就拿不到新表。

## AI Coding 标准工作流（SDD 规范驱动 + AI-DLC 人工审批 + 可选 TDD）

1. **确认需求**。收到目标后，先静默只读 README、项目规则和相关源码，归纳目标、范围与验收标准，主动追问缺失或有歧义的内容。等用户确认后再推进。
2. **先审文档**。新功能或大改动先在仓库的 `docs/` 下创建或更新 `PRD.md`（需求与验收标准）、`ARCHITECTURE.md`（技术方案与架构合写）、`ROADMAP.md`（阶段、交付物与验收条件）。用户批准三份文档后才能编码。小修补可在任务中简记改法和验证方式，按一个阶段处理。
3. **按规范实现**。遵守本仓 AGENTS、RULES 中的编码、Git、测试质量和安全约定，以及下文的同步要求。核心业务逻辑默认采用 TDD，先写测试并确认按预期失败，再实现、跑通并重构。UI 和探索性原型可灵活安排测试顺序，仍须验证。
4. **逐阶段验收**。按路线图推进，每阶段列出已完成功能、测试结果、可体验的成果与操作步骤、风险和下一步。等待用户明确验收通过，才能进入下一阶段。
5. **最终交付**。核对文档与实现一致，提供可复跑的验证命令、实际结果和测试报告，列明失败项、未验证项及原因。

**变更管理**贯穿全程。已确认范围内的日常实现细节由 AI 自主决定。发现需求不合理、方案不可行或范围扩大时，立即暂停相关工作，说明原因、影响和备选方案，更新相关文档并标明待确认的变更，等用户确认后再继续。

## 文件地图

<!-- files:begin -->
- `lib/index.js` — Host 半：静态路由、令牌、LLM 桥接、provider/model 解析、插件行配置端点
- `lib/client.js` — 浏览器半：三个入口的注册、iframe 容器、消息代理、插件行配置界面
- `cordis.patch.yml` — 插件的 profile 补丁，声明往宿主里插入 `word-desk-bridge` 这一行
- `package.json` — 包元数据、`dsh` 字段（bundle patch / client 平台）、scripts、`files` 白名单
- `scripts/pack.mjs` — 打包分发件：`npm pack`、逐文件核对、校验本机痕迹、出 sha256
- `tools/check-drift.mjs` — 跨仓漂移检查：比对插件与源仓 word-desk 的词库、词根表、图标等副本
- `tools/mirror-hashes.json` — 共享页面和义项录音的 SHA-256 校验，跟镜像一起提交
- `tools/secret-scan.mjs` — 凭据扫描工具
- `test/harness.mjs` — 从 `assets/wd/` 真实源码里抽函数文本进 vm 跑，其余测试共用
- `test/sw-baseline.mjs` — Host 半的主测试：路由、令牌、桥接、模型解析、插件行配置
- `test/web-data.mjs` — 词库与音频索引的数据完整性
- `test/web-scene.mjs` — 场景练习的纯逻辑（词形、整词匹配、完成度、复习合并）
- `test/docs.mjs` — 本文件与 README 的腐化检查：路径、命令、版本号、文件清单
- `test/drift-check.mjs` — 漂移检查脚本自身的契约：三类结论与退出码
- `assets/wd/index.html` — 练习站入口页
- `assets/wd/app.js` — 练习站主程序，与 `index.html` 和 `styles.css` 均由独立站维护源镜像，先改网页源，在网页仓运行 `node tools/sync-plugin.mjs --write --plugin-root <插件仓路径>`
- `assets/wd/env.js` — DSH 平台适配层（neural 音频、桥接挂载、场景层嵌入）
- `assets/wd/scene.js` — 场景对话
- `assets/wd/words.js`、`assets/wd/words-core.js` — 词库本体（`words-core.js` 自动生成，勿手改）
- `assets/wd/styles.css`、`assets/wd/scene.css` — 样式
- `assets/wd/sw.js` — Service Worker，`app.js`/样式走网络优先
- `assets/wd/content/` — 词根、例句、敏感词、扩展词
- `assets/wd/audio-neural/` — MP3 音频分片与索引；Host 暴露旧单词 MP3 URL，所以索引换代不改浏览器缓存地址
- `locale/zh.json`、`locale/en.json` — 插件在 DSH 里的显示名与说明
- `.github/workflows/test.yml` — CI，跑 `npm run test:all`
- `README.md` — 给装着用的人：安装、模型设置、更新
- `NOTICE.md`、`THIRD_PARTY_LICENSES.md` — 第三方来源与许可
<!-- files:end -->

## 改一处要同步的另一处

| 动了什么 | 必须一起改 | 谁会发现 |
| --- | --- | --- |
| 新增或删除 `lib/` `test/` `scripts/` `tools/` 下的文件 | 上面的文件地图 | `test/docs.mjs` |
| `package.json` 的 `version` | README 里所有 tgz 文件名 | `test/docs.mjs` |
| `package.json` 的 scripts | README 里点名的每条命令 | `test/docs.mjs` |
| 加入新的第三方数据、音频、声库 | `NOTICE.md` + `THIRD_PARTY_LICENSES.md` | 人工，没有自动闸门 |
| 词库条数或列结构 | `test/web-data.mjs` 的断言 | `npm test` |
| `lib/client.js` 的 `inject` 数组 | `test/sw-baseline.mjs` 里那条入口断言 | `npm test` |
| provider/model 的解析顺序 | README「第一次打开」一节 | 人工 |
| 安装方式或分发渠道 | README「快速安装」整节 | 人工 |

## 三条硬约束

1. **`cordis.patch.yml` 里不许写 provider/model。** 写了就只在作者机器上成立，别人装完调不通模型。解析在 `lib/index.js` 的 `resolveModelRoute`，顺序是插件设置 → 宿主默认模型 → 第一个有模型的 provider。
2. **`dsh.profile.bundles` 是 DSH 启动时的快照。** 改了插件清单要重启整个 DSH，刷新页面没用。
3. **本机是 `link:` 安装。** `~/.dsh/profiles/desktop/node_modules/word-desk-dsh-plugin` 原版可能由软链装载。当前目录是独立轻量版，不要替换原安装来跑测试。

## 已知的坑

- **Git 地址这条路对普通 Windows 用户走不通，跟插件无关。** DSH 把任务交给 pnpm 之前先自己跑一遍 `git ls-remote` 探主机，`githubConnectionTimeoutMs` 默认 5000 ms；机器没有 git 时这一步直接 ENOENT。DSH 自带文档的原话是「只通过 Git 检查」。改用 npm 包名或本地 tgz，两条都不碰 git。
- **DSH 的「安装源」只管 npm registry**，选了镜像对 Git 地址无效，两条通道不同。
- **`dsh.client.platform` 写的是 `web`**，桌面端能用，macOS 与 Windows 都实机验证过。
- **`.view-practice` 和 `.train-sheet` 是阅读列布局**，靠 `max-width` 加 `margin: 0 auto` 居中。`body.is-session` 下 `.views` 变成 flex 列，这两层成了 flex item，auto 外边距会取消拉伸，宽度退化成内容宽度。内嵌要铺满必须显式写 `width: 100%`，只放开 `max-width` 不够，改动在 `assets/wd/styles.css` 末尾那段内嵌样式里。
- **不要靠改宿主外壳来适配宽度。** 试过在 `lib/client.js` 里清祖先节点的 `max-width`，无效，已还原。宿主给的就是阅读列宽度，这个宽度由它在自己的容器里决定，与我们无关。

## 常见任务

- **跑全部测试**：`npm run test:all`
- **查跨仓漂移**：`npm run check:drift`，工作区默认使用同级的 `../site`，也可 `npm run check:drift -- --source <路径>`；源仓不在场就跳过并退出 0
- **打分发件**：`npm run pack:plugin`，产物在 `dist/`
- **改词库**：`assets/wd/words-core.js` 是生成物，重新生成后要重新应用文件头记的四条手改备忘
- **发版**：验收通过且需要发布时，改 `version` → 跑 `test:all` → `pack:plugin` → 提交 → 推送 → 把新 tgz 发给用的人


分义项录音和授权清单从 `../site/dist/content/pronunciation/` 同步，由网页仓 `tools/sync-plugin.mjs` 管理；不存在上层工作区也能运行。检查时用 `--check --plugin-root <插件仓路径>`。更新现有安装前先导出备份并完全退出 DSH，不能在宿主运行时替换链接目录。
