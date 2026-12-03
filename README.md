# Word Desk · DSH 插件

Word Desk 是 DeepSeek Harness（DSH）的背单词 + 场景对话插件：在 DSH 内以同源 iframe 打开 Word Desk 静态站点，通过一次性令牌的 LLM 桥接，实现场景练习与多轮对话。

## 环境要求

- DeepSeek Harness（DSH）**0.2.2-rc.5**（当前适配版本）。
- 桌面端使用：DSH Desktop。

## 安装

> 桌面端限制：桌面端的 `desktop` profile 由 Electron 独占，命令行 `dsh plugin --profile desktop ...` 会被拒绝。桌面端请始终用应用内「插件 → 添加插件」。下面的命令行写法仅适用于 `web` / `tui` 等自建 profile。

### 方式 A：从本机目录安装（无需发布）

1. 打开 DSH →「插件」（或「设置 → 插件」）→「添加插件」→「安装第三方插件」。
2. 在“包名或地址”里填入本仓库的**绝对路径**，例如 `/Users/you/Projects/word-desk-dsh-plugin`。
3. 安装并启用。

命令行等价（非桌面 profile）：

```sh
dsh plugin --profile web add link:/Users/you/Projects/word-desk-dsh-plugin
```

### 方式 B：从 GitHub 仓库安装（push 之后可用）

1. 把本仓库推送到 GitHub。
2. 应用内「添加插件」填入仓库地址，例如 `https://github.com/lllvernan-blip/word-desk-dsh-plugin`，或 `github:lllvernan-blip/word-desk-dsh-plugin`（可用 `#<commit-sha>` 钉住提交）。
3. 安装并启用。

命令行等价：

```sh
dsh plugin --profile web add github:lllvernan-blip/word-desk-dsh-plugin
```

> 若首次安装提示 `ERR_PNPM_GIT_DEP_PREPARE_NOT_ALLOWED` / `ERR_PNPM_IGNORED_BUILDS`，按提示把对应 key 加到该 profile 的 `pnpm-workspace.yaml` 的 `allowBuilds` 下重试。本仓库没有构建脚本，通常不会触发。

### 方式 C：从 npm 安装（尚未发布）

本插件**尚未发布到 npm**。发布后可用包名 `word-desk-dsh-plugin` 安装：

```sh
dsh plugin --profile web add word-desk-dsh-plugin
```

或应用内「添加插件」直接填包名。

## 启用与刷新

- 安装后在插件列表确认该插件处于**已启用**状态。
- 如界面提示需要重启或刷新，按提示操作。启用后会出现 Word Desk 的入口（右侧栏页签、顶栏入口，以及左侧栏的整页）。

## 首次使用：配置

插件通过 DSH 的 `ctx.llm.stream` 调用模型，默认配置在 `cordis.patch.yml`：

```yaml
config:
  provider: deepseek-account
  model: deepseek-flash
```

- 需要在 DSH 中已登录 / 配置好 `deepseek-account` 账号，并可使用 `deepseek-flash` 模型。
- 想换 provider/model：不要改安装包内的 `cordis.patch.yml`（重装会被覆盖），而是在所用 profile 的 `cordis.patch.yml` 里按 id 覆盖：

```yaml
- id: word-desk-bridge
  config:
    provider: <your-provider>
    model: <your-model>
```

## 目录结构

| 路径 | 说明 |
| --- | --- |
| `lib/index.js` | Host 半：注册 `/wd` 静态路由、一次性令牌桥接、调用 LLM |
| `lib/client.js` | Client 半（预构建）：注册侧栏页签 / 顶栏入口 / 左侧栏页面 |
| `assets/wd/` | Word Desk 静态站点与单词音频（约 22MB，3400+ 文件） |
| `cordis.patch.yml` | bundle patch：插入 `word-desk-bridge` 并带默认 provider/model |
| `package.json` | `dsh` 字段声明 bundle 与 client |

## 已知限制

- 目前仅在**桌面端**验证通过。
- 面向 DSH **0.2.2-rc.5**；peer 依赖 `@deepseek-ai/dsh-llm` 要求 `>=0.2.2-rc.5 <0.3.0`（并标记为 optional）。
- `assets/wd/` 体积较大（约 22MB，其中 3400 个音频约 14MB），首次安装 / 克隆会慢一些。

## 开发

- `lib/*.js` 是**预构建产物**，本仓库不包含构建脚本。
- 修改源码后，需要在你自己的开发环境重新构建并替换 `lib/`；直接改 `lib/` 也可以，但请自行保证正确性。

## License

本插件的桥接代码（`lib/`、`cordis.patch.yml`）采用 [MIT](./LICENSE)。

`assets/wd/` 是从 Word Desk 网页版带入的静态站点，其中的词库（ECDICT，MIT）、发音音频与声库等第三方内容遵循各自许可证，逐项列在 [NOTICE.md](./NOTICE.md)。
