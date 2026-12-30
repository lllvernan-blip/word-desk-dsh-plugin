# 第三方许可与来源

本文件汇总随本仓库分发的第三方内容，以及构建期使用但不随插件分发的工具。各部分的版权归原作者所有。

## 1. ECDICT

- 项目：ECDICT — Free English to Chinese Dictionary Database
- 来源：https://github.com/skywind3000/ECDICT
- 许可证：MIT License
- 版权声明：`Copyright (c) 2025 Linwei`
- 许可原文：https://github.com/skywind3000/ECDICT/blob/master/LICENSE
- 本次核对：2026-12-03 通过 GitHub API 读取 `LICENSE`（blob sha `594da8a1009c6a9b96d0fe8d1689aa192cf187fe`，size 1063 bytes），并原样收录于下。

本仓库使用 ECDICT 的部分：

- `assets/wd/words-core.js` — 内置核心词库（ECDICT 快照 `d1ecbdf9ee2b920afb6f430ca6b6bb9f`）
- `assets/wd/content/words-extra.json` — 8 个补充词条（`anti-` / `bi-` / `semi-` / `super-` / `tele-` / `non-` / `pre-` / `trans-` 各一词）；释义、音标、词频与考试标签沿用 ECDICT 字段，词缀与 `affixConfidence` 由本项目切分生成
- 单词的中文释义、音标、词性、BNC/当代语料库词频、考试标签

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

## 2. Piper 声库：en_US-ljspeech-high

- 声库：`en_US-ljspeech-high`
- 发布仓库：rhasspy / piper-voices
- 来源：https://huggingface.co/rhasspy/piper-voices/tree/main/en/en_US/ljspeech/high
- 训练数据：LJ Speech Dataset — https://keithito.com/LJ-Speech-Dataset/
- 模型卡标注：`MODEL_CARD` 只声明了训练数据的许可证（`## Dataset` → `License: public domain`），**没有单独声明声库权重本身的许可**；piper-voices 仓库也未见仓库级 LICENSE 文件。此处不作推断。
- 参数：en_US、单说话人、high 音质、22,050 Hz

`MODEL_CARD` 原文摘要：

```text
# Model card for ljspeech (high)

* Language: en_US (English, United States)
* Speakers: 1
* Quality: high
* Samplerate: 22,050Hz

## Dataset

* URL: https://keithito.com/LJ-Speech-Dataset/
* License: public domain
```

说明：`MODEL_CARD` 将训练数据集标为 public domain；模型权重由 rhasspy/piper-voices 发布。若需要更严格的合规审查，建议同时核对 piper-voices 仓库自身的 LICENSE 与声库发布说明。

## 3. 构建期工具（不随插件分发）

以下工具只在生成音频时在本机运行，不进入本仓库，也不作为插件运行时依赖：

- `piper-tts` 1.8.0 — GPL-3.0-or-later — https://github.com/OHF-Voice/piper1-gpl
- `lameenc` 1.8.1 — LGPL-3.0 — https://github.com/chrisstaite/lameenc
- `onnxruntime` — MIT — https://github.com/microsoft/onnxruntime
- macOS `afconvert`、Python `audioop` — 用于解码参考音频与重采样

插件分发内容只包含这些工具输出的 MP3 文件和元数据，不包含上述工具的代码或二进制。

## 分义项发音试点

以下四段为 Dvortygirl 自录的美国英语发音，各文件页明确标注 PD-self（作者发布至公共领域）。项目随附的是 Ogg Vorbis → MP3（24 kHz 单声道）的转码文件，独立于合成词音包；原文件和转码文件的 SHA-256 都在 [录音清单](./assets/wd/content/pronunciation/sources.json)。

- record-noun-v1.mp3：[record-noun](https://commons.wikimedia.org/wiki/File:En-us-record-noun.ogg)
- record-verb-v1.mp3：[record-verb](https://commons.wikimedia.org/wiki/File:En-us-record-verb.ogg)
- read-present-v1.mp3：[read-present](https://commons.wikimedia.org/wiki/File:En-us-read.ogg)
- read-past-v1.mp3：[read-past](https://commons.wikimedia.org/wiki/File:En-us-read-past.ogg)
