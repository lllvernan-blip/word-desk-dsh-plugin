# Word Desk · DSH 插件

Word Desk 是 DeepSeek Harness（DSH）的背单词 + 场景对话插件：在 DSH 内以同源 iframe 打开 Word Desk 静态站点，通过一次性令牌的 LLM 桥接，实现场景练习与多轮对话。

## 环境要求

- DeepSeek Harness（DSH）**0.2.2-rc.5**（当前适配版本）。
- 桌面端使用：DSH Desktop。

## 安装

> 本插件只支持从 GitHub 仓库或本机目录安装，没有发布到 npm。

> 桌面端限制：桌面端的 `desktop` profile 由 Electron 独占，命令行 `dsh plugin --profile desktop ...` 会被拒绝。桌面端请始终用应用内「插件 → 添加插件」。下面的命令行写法仅适用于 `web` / `tui` 等自建 profile。

### 方式 A：从本机目录安装（无需发布）

1. 打开 DSH →「插件」（或「设置 → 插件」）→「添加插件」→「安装第三方插件」。
2. 在“包名或地址”里填入本仓库的**绝对路径**，例如 `/Users/you/Projects/word-desk-dsh-plugin`。
3. 安装并启用。

命令行等价（非桌面 profile）：

```sh
dsh plugin --profile web add link:/Users/you/Projects/word-desk-dsh-plugin
```

### 方式 B：从 GitHub 仓库安装

1. 应用内「添加插件」填入仓库地址，例如 `https://github.com/lllvernan-blip/word-desk-dsh-plugin`，或 `github:lllvernan-blip/word-desk-dsh-plugin`（可用 `#<commit-sha>` 钉住提交）。
2. 安装并启用。

命令行等价：

```sh
dsh plugin --profile web add github:lllvernan-blip/word-desk-dsh-plugin
```

> 若首次安装提示 `ERR_PNPM_GIT_DEP_PREPARE_NOT_ALLOWED` / `ERR_PNPM_IGNORED_BUILDS`，按提示把对应 key 加到该 profile 的 `pnpm-workspace.yaml` 的 `allowBuilds` 下重试。本仓库没有构建脚本，通常不会触发。

### 首次安装体量

以下为 `git archive` 打包与解包的实测值（安装时需要先从 GitHub 下载，下载耗时取决于网络）：

- 打包下载约 **13.8 MB**（gzip 压缩后；未压缩 tar 为 18.8 MB）；解包后 **16.2 MB**、**3,430 个文件**。
- 其中 `assets/wd/` 占 3,419 个文件、15.4 MB，包括 3,400 个单词发音 MP3（合计 13.6 MB）。
- 本机解包耗时不到 1 秒（两次实测 0.28 秒、0.37 秒；不含下载与 pnpm 解析依赖）。

## 启用与刷新

- 安装后在插件列表确认该插件处于**已启用**状态。
- 如界面提示需要重启或刷新，按提示操作。启用后会出现 Word Desk 的入口（右侧栏页签、顶栏入口，以及左侧栏的整页）。
- 更新需要手动操作：GitHub 上的新提交不会自动同步，也没有更新提示。下面的说明只适用于**从 GitHub 安装且安装时没有钉 commit** 的情况；用本机目录 `link:` 安装的不适用，改完源目录后重启即可。
  - 命令行 profile：执行 `dsh plugin --profile web update word-desk-dsh-plugin`（把 `web` 换成实际 profile）后重启。
  - DSH Desktop：先在插件列表移除本插件，再按原地址重新添加后重启。
  - 这两种方式在 GitHub 安装上是否一定能拉到最新 commit 尚未逐一实测；更新前可把安装地址钉到目标 commit（`#<commit-sha>`）再装，确保拿到的是预期版本。

## 首次使用：配置 provider / model

插件通过 DSH 的 `ctx.llm.stream` 调用模型，`cordis.patch.yml` 带出的默认值是：

```yaml
config:
  provider: deepseek-account
  model: deepseek-flash
```

这两个默认值只在作者的 DSH 环境里保证存在。若你的 DSH 没有这个 provider 或 model，场景对话会提示「当前 DSH 里找不到插件配置的 provider 或 model，请检查插件配置里的 provider 和 model」。

插件没有独立的设置页，但两个值都可以改。最省事的是在 DSH 的插件页里改（见下一节）；也可以直接改 DSH profile 的 patch 文件：

1. 找到当前 profile 的 patch 文件（DSH 主目录默认 `~/.dsh`，可用 `$DSH_HOME` 覆盖）：
   - 桌面端：`~/.dsh/profiles/desktop/cordis.patch.yml`
   - Web / TUI：`~/.dsh/profiles/web/cordis.patch.yml`（把 `web` 换成你正在使用的 profile 名）
2. 在文件末尾追加下面两项，把尖括号换成你的 DSH 里实际可用的值：

```yaml
- id: word-desk-bridge
  config:
    provider: <your-provider>
    model: <your-model>
```

   不知道填什么？照抄同一文件里 `agent-default-model` 条目的 `provider` 和 `model`，那就是你的 DSH 当前默认模型。

3. 保存。DSH 会监听 profile patch 并自动热重载，通常约 2 秒后生效；若仍提示配置错误，重启 DSH 再试。

不要改插件包内的 `cordis.patch.yml`：从 GitHub 安装时它位于包管理器缓存，更新或重装会被覆盖。

### 在插件页里改（推荐）

DSH 0.2.2-rc.5 及以上可以在应用内改这两个值，不用碰 patch 文件：

1. 打开「插件」页 → 找到 Word Desk → 点进 `word-desk-bridge` 这一行。
2. 在行页面里改 `provider` 和 `model`，点「保存」。

保存后写入的就是上面那份 profile patch，两个字段是 volatile 的，DSH 直接把新值提交进正在运行的引用，不需要重启插件，下一次对话即生效。

## 目录结构

| 路径 | 说明 |
| --- | --- |
| `lib/index.js` | Host 半：注册 `/wd` 静态路由、一次性令牌桥接、调用 LLM |
| `lib/client.js` | Client 半（预构建）：注册侧栏页签 / 顶栏入口 / 左侧栏页面 / 插件页的 provider、model 配置 |
| `locale/`、`icon.svg` | DSH 读取的插件显示名、描述与图标 |
| `assets/wd/` | Word Desk 静态站点与单词音频（3,419 个文件，约 15.4 MB） |
| `cordis.patch.yml` | bundle patch：插入 `word-desk-bridge` 并带默认 provider/model |
| `package.json` | `dsh` 字段声明 bundle 与 client |
| `test/` | 测试套件与源码抽取工具（见下方「测试」） |

## 已知限制

- 目前仅在**桌面端**验证通过。
- 面向 DSH **0.2.2-rc.5**；peer 依赖 `@deepseek-ai/dsh-llm` 要求 `>=0.2.2-rc.5 <0.3.0`（并标记为 optional）。
- `assets/wd/` 体积较大（约 15.4 MB，其中 3,400 个发音 MP3 约 13.6 MB），首次安装 / 克隆会比纯代码插件慢。

## 开发

- `lib/*.js` 是**预构建产物**，本仓库不包含构建脚本。
- 修改源码后，需要在你自己的开发环境重新构建并替换 `lib/`；直接改 `lib/` 也可以，但请自行保证正确性。

### 测试

全部用 Node 自带的测试运行器，零依赖，克隆下来就能跑：

```sh
npm test           # 路由、一次性令牌桥接、Service Worker 缓存，32 条
npm run test:web   # 词库数据完整性、场景判定纯逻辑，23 条
npm run test:all   # 上面两套一起跑，CI 用的就是这个
```

`test/harness.mjs` 从 `assets/wd/` 的真实源码里把函数文本抽出来，放进裸 vm 上下文执行，所以被测的是会上线的那份代码，不是另写一份复刻实现。

`npm run smoke` 会用真实端口起 Host 路由（优先 4321），留给手动浏览器验证。

改动推上去后 GitHub Actions 会跑 `npm run test:all`，见 `.github/workflows/test.yml`。

## License

本插件的桥接代码（`lib/`、`cordis.patch.yml`）采用 [MIT](./LICENSE)。

`assets/wd/` 是从 Word Desk 网页版带入的静态站点，其中的词库（ECDICT，MIT）、发音音频与声库等第三方内容遵循各自许可证，逐项列在 [NOTICE.md](./NOTICE.md)。
