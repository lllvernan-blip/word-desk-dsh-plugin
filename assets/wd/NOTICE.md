# 开源许可与第三方声明

本文件随分发包（网页版 `dist/` 与 DSH 插件版 `assets/wd/`）一同提供，说明应用代码、词库数据与音频的版权及第三方许可。

## 一、应用代码

- 网页独立站（`word-desk`）：MIT License（详见仓库根目录 `LICENSE`）
- DSH 插件版（`word-desk-dsh-plugin`）：MIT License（详见仓库根目录 `LICENSE`）
- 前端运行时零第三方 JS/CSS 依赖，无 CDN 外链。

## 二、词库数据：ECDICT（MIT License）

以下词条数据源自 [ECDICT](https://github.com/skywind3000/ECDICT)（快照 `d1ecbdf9ee2b920afb6f430ca6b6bb9f`，770,611 行）：

- `words-core.js`：内置核心 3,000 词（其中 `balance` / `engineer` / `flower` / `honor` / `moral` / `opinion` 清空非真词缀；`still` / `mean` 补齐常用主释义与词性）
- `content/words-extra.json`：8 个补充词条（`anti-` / `bi-` / `semi-` / `super-` / `tele-` / `non-` / `pre-` / `trans-` 各一词），沿用 ECDICT 字段并由本项目切分词缀
- 仅网页版 `content/extension/*.json`：6 个按需加载的考试标签词包（`cet46`、`kaoyan`、`abroad`、`gre`、`tem8`、`phd`）

说明：ECDICT 的中文释义按其 README 自述系多年间从公开词表整理而成，其 MIT 许可覆盖 ECDICT 本身的整理成果与代码；底层词条最初来源未逐条澄清。本项目不对其底层原创性作额外担保。

### ECDICT MIT 许可全文

```text
MIT License

Copyright (c) 2025 Linwei

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
```

## 三、分义项真人发音（4 条，Public Domain / PD-self）

`content/pronunciation/` 下的 `record-noun-v1.mp3`、`record-verb-v1.mp3`、`read-present-v1.mp3`、`read-past-v1.mp3` 由 **Dvortygirl** 自录并以 **PD-self** 发布于 Wikimedia Commons，本项目仅转码为 24 kHz 单声道 MP3。原文件与分发文件 SHA-256 见 `./content/pronunciation/sources.json`。

- `record-noun-v1.mp3`：[File:En-us-record-noun.ogg](https://commons.wikimedia.org/wiki/File:En-us-record-noun.ogg)
- `record-verb-v1.mp3`：[File:En-us-record-verb.ogg](https://commons.wikimedia.org/wiki/File:En-us-record-verb.ogg)
- `read-present-v1.mp3`：[File:En-us-read.ogg](https://commons.wikimedia.org/wiki/File:En-us-read.ogg)
- `read-past-v1.mp3`：[File:En-us-read-past.ogg](https://commons.wikimedia.org/wiki/File:En-us-read-past.ogg)

## 四、合成发音音频与声库现状

- **网页版 `audio/`**：72 个 Range 分片、14,451 词，22,050 Hz 单声道 MP3（目标 17 kbps），由构建期 Piper TTS 与 `en_US-ljspeech-medium` 离线生成。
- **插件版 `audio-neural/`**：100 个内部分片、3,400 词，24,000 Hz 单声道 MP3（目标 18 kbps），由构建期 `piper-tts 1.8.0` 与 `en_US-ljspeech-high` 离线生成后重编码。
- **训练数据**：[LJ Speech Dataset](https://keithito.com/LJ-Speech-Dataset/)，依据声库 `MODEL_CARD` 标注为 **Public Domain**。
- **声库模型权重授权现状**：`rhasspy/piper-voices` 的 `MODEL_CARD` 仅声明了训练数据集为公共领域，**未单独声明模型权重本身的许可证**，仓库也未见仓库级 `LICENSE` 文件；此处不作额外推断。如需更严格商用合规审查，请以发布方最新说明为准。

## 五、构建期工具（不随分发包提供）

`piper-tts`（GPL-3.0 / GPL-3.0-or-later）、`lameenc`（LGPL-3.0）、`onnxruntime`（MIT）仅在离线生成音频时运行，不进入分发包，也不是运行时依赖。
