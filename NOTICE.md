# 第三方来源与许可

本插件随附的词库、音频和构建流程中使用了以下第三方成果。逐项列明来源、许可证和用途；凡不属于本插件自有的部分，版权归原作者。

`assets/wd/` 最初从 Word Desk 网页版带入，此后两边已各自演进：页面、样式、主程序、分义项录音与 `NOTICE.md` 与网页仓保持同步，插件特有能力（场景对话、神经语音分片与宿主桥接）独立维护。下列路径按本仓库结构列示。

## 一、随插件分发的第三方数据

### ECDICT

- 项目：ECDICT — Free English to Chinese Dictionary Database
- 地址：https://github.com/skywind3000/ECDICT
- 许可证：MIT License，Copyright (c) 2025 Linwei（已核对仓库 LICENSE 原文）
- 本项目用到的部分：
  - `assets/wd/words-core.js` — 内置核心词库，取自 ECDICT 快照 `d1ecbdf9ee2b920afb6f430ca6b6bb9f`（770,611 行），选词口径为 frq/bnc 最小非零排名；另含手改备忘记录的词缀清空与 `still` / `mean` 主释义校正
  - `assets/wd/content/words-extra.json` — 8 个补充词条（anti- / bi- / semi- / super- / tele- / non- / pre- / trans- 各一词）；释义、音标、词频与考试标签沿用 ECDICT 字段，词缀与 `affixConfidence` 由本项目切分生成
  - 单词的中文释义、音标、词性、BNC/当代语料库词频、考试标签，均来自 ECDICT

关于释义本身的来源：ECDICT 的中文释义不是它原创的。按其仓库 README 自述，数据是多年间从公开资料整理而来，包括一份 EDictAZ.txt 词表、四六级至 GRE 的考试词汇表、以及 Linux 下的开源字典 `cdict-1.0-1.rpm`（mdict 主词库也由 cdict 转换得到），之后按 BNC 前 16 万词校对补全。ECDICT 的 MIT 覆盖它自己的整理成果与代码；底层词条最初取自哪部词典、各自什么版权状态，ECDICT 侧没有逐条澄清。本仓库只是原样转分发 ECDICT 的数据，没有再做加工。

ECDICT 的 MIT 许可证要求保留版权声明和许可声明。完整 MIT 文本、版权行与来源见 [THIRD_PARTY_LICENSES.md](./THIRD_PARTY_LICENSES.md)。

## 二、随插件分发的音频

`assets/wd/audio-neural/` 下为单词发音音频，3,400 条 MP3 发音合并成 100 个分片，音频共约 6.11 MiB。原发音由 piper-tts 1.8.0 与 `en_US-ljspeech-high` 声库在构建期离线生成。索引见同目录的 `index.json`。轻量版只重编码现有成品音源，不换声库或增加网络服务；维持 24 kHz 单声道，由 LAME 转码成平均目标 18 kbps。

### 合成引擎：piper-tts

- 项目：piper-tts 1.8.0（Piper TTS 的 Python 包）
- 地址：https://github.com/OHF-Voice/piper1-gpl
- 许可证：**GPL-3.0-or-later**
- 使用方式：**仅在本机作为构建工具运行，不随插件分发，也不作为插件的运行时依赖。** 插件只包含它输出的音频文件，不包含引擎代码。

### 声库：en_US-ljspeech-high

- 来源：https://huggingface.co/rhasspy/piper-voices/tree/main/en/en_US/ljspeech/high
- MODEL_CARD 标注：en_US、单说话人、high 音质、22,050 Hz；Dataset License 为 **public domain**
- 处理：22,050 Hz 单声道 → 24,000 Hz 单声道，由 LAME 转码成平均目标 18 kbps 的 MP3。

### 声库训练数据：LJ Speech Dataset

- 地址：https://keithito.com/LJ-Speech-Dataset/
- 许可证：**Public Domain**（依据 piper-voices 的 `MODEL_CARD`）
- 说明：LJSpeech 的公共领域状态指的是训练数据集本身；声库模型文件的许可由发布方（piper-voices）决定，不因训练数据是公共领域而自动变为公共领域。完整来源与说明见 [THIRD_PARTY_LICENSES.md](./THIRD_PARTY_LICENSES.md)。

### 分义项录音：Dvortygirl（4 条）

`assets/wd/content/pronunciation/` 下的 `read-past-v1.mp3`、`read-present-v1.mp3`、`record-noun-v1.mp3`、`record-verb-v1.mp3` 由 Dvortygirl 自录，并在 Wikimedia Commons 各文件页以 **PD-self** 发布到公共领域；应用内的 MP3 是 Ogg Vorbis 转成 24 kHz 单声道 MP3。原文件和分发文件的 SHA-256 见 [录音清单](./assets/wd/content/pronunciation/sources.json)，逐条链接与许可原文见 [第三方许可](./THIRD_PARTY_LICENSES.md#分义项发音试点)。

## 三、不属于第三方、由本项目自行生成的部分

以下数据由本项目自己的处理管线生成，不引用外部词库的许可义务，但其中词条仍源自 ECDICT（见第一节）：

- `assets/wd/content/roots.json`、`assets/wd/roots-data.js` — 词根释义与切分结果。词根释义、变体表与同形异源注释由本项目人工编订，词条切分由 word-desk 仓库的 `tools/build-roots.py` 按规则自动生成（以该仓库的种子 roots.json 为底）；本仓库从 `word-desk/dist/content/roots.json` 与 `word-desk/dist/roots-data.js` 同步而来
- `assets/wd/content/examples.json` — 例句
- `assets/wd/content/sensitive.json` — 屏蔽词表
- `assets/wd/icons/*.png` — 应用图标
- `assets/wd/app.js`、`assets/wd/styles.css`、`assets/wd/index.html`、`assets/wd/scene.js`、`assets/wd/scene.css`、`assets/wd/sw.js`、`assets/wd/words.js` — 应用代码与样式
- `lib/`、`cordis.patch.yml` — 本插件的 DSH 桥接代码

## 四、未使用的第三方代码

插件前端无任何第三方 JavaScript 或 CSS 依赖，没有 CDN 引用，分发内容中不含 node_modules 或打包器运行时。

## 五、构建期工具（不随插件分发）

音频生成使用以下工具，仅在本机运行，不随插件分发，也不作为插件运行时依赖：

- `piper-tts 1.8.0` — 语音合成（GPL-3.0-or-later）
- `lameenc 1.8.1` — MP3 编码（LGPL-3.0）
- macOS `afconvert`、Python `audioop` — 参考音频解码与重采样

---

如需联系或认为此处标注有遗漏、错误，请提 issue。
