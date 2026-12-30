# 单词场景练习台（Word Desk） · DSH 插件

单词场景练习台是 DeepSeek Harness（DSH）插件，支持词缀拆解背词和场景对话练习。

- **词缀拆解背词**。按前缀或后缀选词，结合拆解提示猜词义，再核对答案。练词和点读无需调用模型。
- **场景对话练习**。将新词归入生活场景，再用这些词与模型进行多轮对话。学习进度保存在本机，使用模型时，相关词汇、释义或对话内容会发送给 DSH 配置的模型服务。

## 系统架构

```mermaid
flowchart LR
    subgraph SITE["独立网页源仓 (site/dist)"]
        S_UI["共享核心 (app.js / index.html / styles.css)"]
        S_MEDIA["分义项录音 (content/pronunciation)"]
    end

    subgraph DSH_CLIENT["DSH 浏览器半 (lib/client.js)"]
        ENTRY["两入口挂载 (右侧栏 / 左侧栏整页)"]
        IFRAME["同源 iframe (/wd/)"]
        PROXY["postMessage 与 /wd-bridge 代理"]
    end

    subgraph WD_WEB["练习站前端 (assets/wd)"]
        BRIDGE_JS["/wd/bridge.js (一次性令牌注入)"]
        SCENE["场景层 (env.js / scene.js)"]
        SW["Service Worker 离线缓存"]
    end

    subgraph DSH_HOST["DSH Host 半 (lib/index.js)"]
        STATIC["静态路由 /wd/* + 分片切片音频 (100 个 pack-slim)"]
        TOKEN["令牌签发与单次消费轮换"]
        ROUTE["三级模型路由 (插件配置 -> 宿主默认 -> 首个可用)"]
        LLM["ctx.llm.stream"]
    end

    S_UI -. "sync-plugin.mjs + mirror-hashes.json 镜像同步" .-> WD_WEB
    S_MEDIA -. "check-drift.mjs 跨仓漂移检查" .-> WD_WEB
    ENTRY --> IFRAME
    IFRAME --> WD_WEB
    STATIC --> IFRAME
    TOKEN --> BRIDGE_JS
    SCENE --> BRIDGE_JS
    BRIDGE_JS -- "postMessage (ask / cancel)" --> PROXY
    PROXY -- "RPC (/wd-bridge)" --> TOKEN
    TOKEN --> ROUTE --> LLM
```

## 安装

先看你属于哪种机器，再往下走：

| 你的机器 | 走哪条 |
| --- | --- |
| Windows，或者从没装过 git | **本地 tgz**，见路线一 |
| macOS / Linux，有 git，网络能正常访问 GitHub | **仓库地址**，见路线二；想省事也可以直接用 tgz |
| 网络连不上 GitHub | **本地 tgz** |

两条路装出来的插件完全一样，区别只在安装那一步要不要碰网络和 git。

### 路线一：本地 tgz（不需要网络，不需要 git）

这个插件可以用**一个文件**分发：`word-desk-dsh-plugin-0.1.5.tgz`（约 6 MiB）。不需要 Git、不需要 SSH key、不需要 npm / pnpm 命令，也不需要改任何配置文件。

### 你会收到

- `word-desk-dsh-plugin-0.1.5.tgz`（不要解压）
- 需要核对文件时，再对照同目录的 `word-desk-dsh-plugin-0.1.5.tgz.sha256`

### 四步装好

1. 把 tgz 保存到电脑上，例如「下载」文件夹。**不要解压。**
2. 打开 DSH 桌面端 → 左侧「插件」→ 右上「添加插件」→「安装第三方插件」。
3. 在“包名或地址”里粘贴 tgz 的完整路径：
   - Windows：在文件资源管理器里按住 **Shift** 右键点这个 tgz →「复制文件地址」，回到 DSH 粘贴；如果两端带英文引号，把引号删掉。
   - macOS：在访达里按住 **Option** 右键点这个 tgz →「拷贝 … 为路径名」，再粘贴。
   - Windows 示例：`C:\Users\你的名字\Downloads\word-desk-dsh-plugin-0.1.5.tgz`
   - macOS 示例：`/Users/你的名字/Downloads/word-desk-dsh-plugin-0.1.5.tgz`
   - 如果粘贴后提示路径不存在，先把 tgz 放到 `D:\WordDesk\` 这类简单路径（不要带引号）再复制一次。
4. 点「安装」→ 完成后点「立即启用」。若界面提示重启或刷新，按提示做一次。

如果插件列表里已经有一个异常或旧版的 Word Desk，先把它移除，再按上面步骤安装 tgz；不要和 GitHub 安装混用。

装好后，可从右侧栏页签或左侧栏整页入口打开「单词场景练习台」。

### 第一次打开：模型设置（同样不用改文件）

插件不预设任何 provider / model。默认行为是自动使用这台 DSH 当前的默认模型；如果这台 DSH 还没有可用模型，单词场景练习台会直接提示你：

1. 打开「插件」→ 找到「单词场景练习台」 → 点进 `word-desk-bridge` 这一行。
2. 在 provider / model 下拉里选一个可用组合，点「保存」。
3. 下拉是空的，说明这台 DSH 还没登录或添加模型账号：先到 DSH 设置里登录模型，再回到这一行点「重新读取」。
4. 保存后下一次对话即生效，不需要重启，也不需要编辑任何 yml 文件。

配置会由插件页自动写进当前 profile；不要手动改插件包里的 `cordis.patch.yml`。

### 路线二：用 GitHub 地址装

直说前提：这条路对机器有要求，不满足就是装不上，不是插件的问题。

**前提一：这台机器上有 `git`。** Windows 默认不装 git，没装的情况下 pnpm 第一步就报：

```text
'git' 不是内部或外部命令，也不是可运行的程序
ERR_PNPM_GIT_RESOLVE_FAILED ... git ls-remote failed
```

**前提二：网络能正常访问 GitHub。** 能连但很慢同样失败，pnpm 会在解析阶段就判超时。实测过一台直连的机器：`git ls-remote` 十秒内传不到 2 KB，git 自己放弃，DSH 把结果翻译成「无法访问 GitHub，请尝试其他安装来源」。

两个前提都在的情况下，走法：插件 → 添加插件 → 选「Git 仓库 / 包名」→ 粘贴地址 → 安装。

注意「安装源」那个下拉管的是 **npm registry**，选中国大陆镜像源只会让按包名安装变快，对 GitHub 地址无效，两者是不同通道。

其他分发方式为什么不用：

- **npm 包名**：本包刻意保留 `private: true`，没有发布到 npm，所以不能按包名安装。
- **`git+ssh://` 地址**：DSH 能识别这种地址，但 pnpm 仍要求这台机器已有可用的 SSH key、`known_hosts` 和仓库权限；不具备这些条件的人无法完成。
- **本地源码目录**：也能装，但需要先有整个仓库目录。tgz 是单文件、带版本号，最适合转发。

### 更新

收到新的 tgz 后：先在插件列表移除旧版，再按上面四步安装新 tgz，然后完整退出并重新启动 DSH（不能只刷新页面）。先导出旧版进度；不要热切换正在使用的插件目录。不要依赖 GitHub 地址自动更新。

### 安装体量（实测）

- 本版安装资料以未压缩的 `plugin/` 文件夹交付。正式分发时，按下文可选命令生成安装包；打包报告列实际下载和解包体积。
- 3,400 条内置发音保留在 100 个分片（约 6.11 MiB）；DSH仍为每个词返回标准 MP3，不需要额外音频服务。
- 本机 tgz 安装不下载仓库；pnpm 解包在 1 秒左右完成（不含 DSH 自身检查）。

## 环境要求

- DeepSeek Harness（DSH）**0.4.0-rc.1**（当前适配版本）。
- 桌面端使用：DSH Desktop。桌面端的 `desktop` profile 由 Electron 独占，命令行 `dsh plugin --profile desktop ...` 会被拒绝；桌面端请始终用应用内「插件 → 添加插件」。

## 开发者：其它安装方式

以下写法仅适用于 `web` / `tui` 等自建 profile，或已具备对应网络/工具链的开发者。

```sh
# 本机源码目录
dsh plugin --profile web add link:/absolute/path/to/word-desk-dsh-plugin

# 本机 tgz
dsh plugin --profile web add /absolute/path/to/word-desk-dsh-plugin-0.1.5.tgz

# GitHub（仅在 HTTPS 可访问时）
dsh plugin --profile web add github:lllvernan-blip/word-desk-dsh-plugin
```

若首次安装提示 `ERR_PNPM_GIT_DEP_PREPARE_NOT_ALLOWED` / `ERR_PNPM_IGNORED_BUILDS`，按提示把对应 key 加到该 profile 的 `pnpm-workspace.yaml` 的 `allowBuilds` 下重试。本仓库没有构建脚本，通常不会触发。

## 启用与刷新

- 安装后在插件列表确认该插件处于**已启用**状态。
- 如界面提示需要重启或刷新，按提示操作。启用后会出现「单词场景练习台」的入口（右侧栏页签、左侧栏的整页）。
- 更新需要手动操作：GitHub 上的新提交不会自动同步，也没有更新提示。分发版以新的 tgz 为准。

## 模型路由：运行时自适应

- `cordis.patch.yml` **不携带** provider / model。
- 每次请求按以下顺序选择路由：
  1. 在插件页 `word-desk-bridge` 行里显式保存的 provider / model；
  2. 这台 DSH 的默认模型（`agentDefaultModel`）；
  3. 这台 DSH 已注册的第一个带可用模型的 provider。
- 插件页的模型下拉来自宿主实际暴露的 provider 路由与模型清单，不需要手填 yml。
- 三条都找不到时，页面会给出可操作提示（去哪里选、下拉为空时先去登录模型），而不是底层报错。
- 宿主没有暴露模型清单时，插件页仍提供手动填写 provider / model 并保存的入口。

## 目录结构

| 路径 | 说明 |
| --- | --- |
| `AGENTS.md` | 仓库地图：每个文件干什么、改一处要同步哪一处 |
| `lib/index.js` | Host 半：注册 `/wd` 静态路由、一次性令牌桥接、调用 LLM、模型路由解析 |
| `lib/client.js` | Client 半（预构建）：注册侧栏页签 / 左侧栏页面 / 插件页的模型选择 |
| `locale/`、`icon.svg` | DSH 读取的插件显示名、描述与图标 |
| `assets/wd/` | 单词场景练习台静态站点与单词音频（包含音频分片，不含几千个散装文件） |
| `cordis.patch.yml` | bundle patch：只插入 `word-desk-bridge`，不带模型默认值 |
| `scripts/pack.mjs` | 可重复执行的打包与校验脚本，产物在 `dist/` |
| `tools/check-drift.mjs` | 跨仓漂移检查：比对插件与源仓 word-desk 的词库、词根表、图标等副本 |
| `package.json` | `dsh` 字段声明 bundle 与 client |
| `test/` | 测试套件与源码抽取工具 |

## 打包（维护者）

```sh
npm run pack:plugin              # 跑全部测试 → npm pack → 校验内容与体积 → 写 sha256
npm run pack:plugin -- --skip-tests
```

产物：

- `dist/word-desk-dsh-plugin-<version>.tgz`
- `dist/word-desk-dsh-plugin-<version>.tgz.sha256`
- `dist/pack-report.json`（文件数、解包/打包体积、哈希）

脚本会逐项核对 `package.json` 的 `files`、必需的 `lib/` / `assets/` / `locale/` 文件、3,400 个发音索引和每个分片内的字节范围，并拒绝 `test/`、`.demo-video/`、`node_modules/` 等本机内容。

## 已知限制

- 已在 **macOS 桌面端**和 **Windows 桌面端**完成实机验证：Host 静态路由返回 200、`/wd/bridge.js` 正常注入一次性令牌、插件行 `enabled: true`。Windows 那台缺 git，走的是本地 tgz。
- 面向 DSH **0.4.0-rc.1**；peer 依赖 `@deepseek-ai/dsh-llm` 要求 `>=0.2.2-rc.5 <0.5.0-0`（并标记为 optional）。
- 发音从原声源以更低码率压制，词数和音源不变，音质并非无损。词库仍随插件安装，播过的发音仍可缓存。
- 插件界面文案目前为中文；`locale/` 只影响 DSH 插件列表里的名称与描述。

## 开发

- `lib/*.js` 是**预构建产物**，本仓库不包含构建脚本。
- 修改源码后，需要在你自己的开发环境重新构建并替换 `lib/`；直接改 `lib/` 也可以，但请自行保证正确性。

### 测试

全部用 Node 自带的测试运行器，零依赖，克隆下来就能跑：

```sh
npm test           # 路由、一次性令牌桥接、模型路由、Service Worker 缓存
npm run test:web   # 词库数据完整性、场景判定纯逻辑
npm run test:docs  # 文档防腐：路径、命令、版本号、文件清单
npm run test:all   # 上面几套一起跑，CI 用的就是这个
```

`test/harness.mjs` 从 `assets/wd/` 的真实源码里把函数文本抽出来，放进裸 vm 上下文执行，所以被测的是会上线的那份代码，不是另写一份复刻实现。

`npm run smoke` 会用真实端口起 Host 路由（优先 4321），留给手动浏览器验证。

### 跨仓漂移检查

精简工作区：`app.js`、`index.html`、`styles.css` 只改 `../site/dist/` 中的一份，在网页仓运行 `node tools/sync-plugin.mjs --write --plugin-root <插件仓路径>`，并同步递增两端的 `sw.js` 缓存版本。镜像及校验清单 `tools/mirror-hashes.json` 一起纳入插件仓；插件独有的场景、普通发音与桥接逻辑不参与镜像。

插件里的词表、词根表、图标等是从独立站源仓 word-desk 手工复制过来的，复制动作没有记录，源仓改了插件没跟只能靠人记得核。这个脚本替人做这件事：

```sh
npm run check:drift                                  # 本工作区默认使用同级 ../site
npm run check:drift -- --source /path/to/word-desk   # 或直接给路径
WORD_DESK_SOURCE=/path/to/word-desk npm run check:drift
```

输出分三类：一致、漂移（应当一致却不一致）、有意分叉（两边各自实现，只提示不算错）。退出码：0 表示没有漂移（源仓不在场时会说明并跳过），1 表示查到了漂移，2 表示命令行用错了。

脚本只读：不写任何文件，不同步任何东西。查到的漂移要不要把源仓的 dist 追平，由你自己决定。

改动推上去后 GitHub Actions 会跑 `npm run test:all`，见 `.github/workflows/test.yml`。

## License

本插件的桥接代码（`lib/`、`cordis.patch.yml`）采用 [MIT](./LICENSE)。

`assets/wd/` 是从单词场景练习台网页版带入的静态站点，其中的词库（ECDICT，MIT）、发音音频与声库等第三方内容遵循各自许可证，逐项列在 [NOTICE.md](./NOTICE.md)。

练词和点读不会自动请求模型。只有主动点「用模型归入场景」或主动进入相关场景对话操作时才需要模型；分组按钮会注明本轮词和释义会发给 DSH 模型。
