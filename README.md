# <img src="./kan.png" width="64" height="64" align="middle" alt="勘"> 嗓子（voice-gsv）

在本机把文字念出来：启动 gsv.cpp 引擎、合成单句、播放，或者让回复自动念。

同一个声音挂多种情绪（`名字@情绪`，如 `小满@慵懒`），念的时候自己挑或用模型挑——见[「情绪」](#情绪)。

> 前提：需要一份 gsv.cpp 的 Windows 完整包（约 3 GB，内含模型、文本前端和内嵌 Python），以及你自己的一段参考音。

> **平台**：Windows 和 Linux（x86_64）同一份插件。Linux 上端口查 `ss -ltnp`、进程查 `/proc`、播放按 paplay / aplay / ffplay / mpv 挑第一个能起的。引擎和模型要自己备（见下面「Linux 怎么装」），已在 WSL2 Ubuntu 24.04 实测：引擎加载、文本前端、单句合成、启停都通。

## 子插件：翻唱（voice-gsv/hub）

**先装嗓子，再装翻唱子插件。** 翻唱（`plugins/voice-gsv/sub/hub/`，完整 ID `voice-gsv/hub`，v0.3.10）不再随嗓子发行包内置，要在插件商店单独安装；没有嗓子用不了。它早先由 AstrBot 三合一插件 `astrbot_plugin_voice_hub` 移植而来。设置页在侧边栏「翻唱」（`/plugins/voice-gsv/hub/settings`），停用或卸载子插件都不影响嗓子本体。

子插件用到的嗓子接口（`voice.tone` 服务 apiVersion `1.0.0`、`data/config.json` 字段、引擎 HTTP 端点、浏览器共享的 localStorage 键）、向后兼容约定和冒烟清单，写在[公开接口约定-翻唱.md](公开接口约定-翻唱.md)。

- **嗓子设置面板**：参考音 / 参考文本 / 参考语种 / 输出语种 / 语速 / 采样步数 + 合成参数（temperature、top_k、top_p、cfg_rate、repetition_penalty、fragment_interval、seed、text_split_method）+ 合成试听 + 参考音试听。参考音与合成参数保存时写回嗓子配置（写前备份到 `sub/hub/data/backups/`）并调引擎 `/change_refer`；本子插件的参数存在 `sub/hub/data/config.json`。
- **运行设备切换（CPU / GPU）**：改写嗓子配置 `gsv.args` 里的 `--device` / `--threads`（写前备份）→ 停旧引擎 → 叫嗓子按需拉起新引擎 → 等 `/health` 就绪 → 同步默认参考音。`gpu` 走 Vulkan，显存不够起不来时切回 CPU 即可。
- **翻唱**：工具 `cover_list_songs` / `cover_voices` / `cover_song` / `song_download`。翻唱＝demucs 分离 + Seed-VC 换音色 + 混回伴奏；音色可以选嗓子里的音色（含情绪音色，如 `furina@慵懒`、`sandrone@生气`；只写情绪名唯一命中时也认）或 refs 目录的 wav 文件名。**曲库里没有这首歌（或只有纯音乐/伴奏/无人声）时**：先去哔哩哔哩搜索并用 yt-dlp 提取音频，再去 GD 音乐台（`music-api.gdstudio.xyz`，网易云/QQ/酷我/酷狗/咪咕）兜底，下载到 `download_dir`，统一存成 mp3，按标题关键词 + Whisper 歌词检测过滤掉纯音乐/伴奏/无人声版本，确认有人声后直接拿去翻唱。成品用 `[[voice:路径]]` 标记交给模型贴进回复，页面上就是播放器。
- **语音标记清洗**：去假 `[[voice:...]]`/`<voice:...>` 标记、括号里的动作/神态描写、结尾引导对方接话的反问钩子，再按语音规则（总开关 / 长度上限 / 每 N 条发 1 条 / 概率开关 / 嗓子被翻唱占用）判断这次发不发语音。宿主目前没有「发送前改写回复」的钩子，所以这块以函数 + `POST /plugins/voice-gsv/hub/api/clean` + 工具 `voice_clean` 提供（语音规则与清洗已迁回嗓子本体，见上）。
- **语音使用设定自动载入（0.8.17 / 0.8.18）**：任何模型调用 `speak` 时，工具结果末尾与当前会话背景都会自动带上「语音使用设定」（`guide.ts`）：明确要求语音必须真调工具、只把 `[[voice:...]]` 原样贴进回复、绝不许把调用写成文字（`speak(text="…", voice="…")` 之类）、QQ 里 `play:false`。**0.8.18 起 text 字数不限**：对方让读多长就整段传，不要摘要删减；超过约 180 字自动按句分段合成，每段返回一行 `[[voice:...]]`，把几行全部贴进回复即可。`voice-clean.ts` 另提供三个可复用纯函数：`takeLiteralVoiceCalls`（摘出写成文字的假调用并返回删掉后的正文与其中的 text/voice）、`speechTextForVoice`、`parseVoiceRequest`；`cleanReply` / `voice_clean` / `/api/clean` 也会清掉假调用（`removed.calls`）。渠道插件（QQ 群 / 私聊）可在发送前调用它们：删掉假调用，再拿里面的 `text` 真去合成语音——嗓子自己不改回复。

**翻唱依赖**（都能在 `sub/hub/data/config.json` 的 `cover` 段里改）：

| 依赖 | 默认怎么找 | 干什么 |
|---|---|---|
| 翻唱 Python | `plugins/voice/data/seed-vc/.venv`（`WHALELIFE_SING_PYTHON` 可覆盖） | 跑 `scripts/cover.py`、`scripts/cover_zh.py`（demucs、Seed-VC、pyworld） |
| 识别 / yt-dlp Python | `D:/AI/AstrBot/backend/python/python.exe`（`asr_python` / `ytdlp_python`） | 歌词检测 `scripts/lyric_check.py`、B 站下载 `python -m yt_dlp`；faster_whisper 从 `C:/Users/2/.astrbot/data/site-packages` 加进 `sys.path`（`asr_site` 可改） |
| ffmpeg | PATH 里的 `ffmpeg` | 转 mp3 / 压缩发送 |
| Whisper 模型 | `D:/AI/whisper-models`（`whisper_root`） | faster-whisper large-v3-turbo |
| 音色 refs | `plugins/voice/data/seed-vc/refs`（`refs_dir`） | Seed-VC 换音色的参考音（`anke.wav`、`futiya_22s.wav` 等） |
| 嗓子引擎 | 读嗓子配置（`url` / `gsv.port`），经 `voice.tone.ensureEngine` 按需拉起 | 面板试听、设备切换 |

**接口一览**（前缀 `/plugins/voice-gsv/hub`，`ctx.web.api` 都是 POST，`/api/ref-audio` 是 GET）：

`/api/state` · `/api/save` · `/api/test` · `/api/device` · `/api/policy` · `/api/clean` · `/api/cover/list` · `/api/cover/voices` · `/api/cover/download` · `/api/cover/sing`（后台任务）· `/api/cover/job` · `/api/cover/cancel` · `/api/ref-audio?path=`

**目录**：`sub/hub/scripts/`（随包的 Python 脚本：`cover.py` 翻唱、`lyric_check.py` 歌词检测，环境变量注入在 `cover.ts` 的 `childEnv`）、`sub/hub/views/settings.html`（设置页模板）、`sub/hub/data/`（运行数据：配置、备份、翻唱成品 `cover/out`、临时目录、缓存——不随包发布）。

## Linux 怎么装

插件包跟 Windows 是同一份，缺的是引擎与模型：

1. **引擎**：[gsv.cpp 发布页](https://github.com/KakaruHayate/gsv.cpp/releases) 下 `gsv.cpp-Linux-x64-vulkan.zip`（v0.1.3，约 46 MB，里面是 `gsv_server` 和 `libggml*.so`），解到 `~/gsv/runtime/gsv/`。
2. **文本前端**：`python3 -m venv ~/gsv-venv`，`pip install -r frontend/requirements-zh.txt`（要英/日/韩再装 `requirements-multi.txt` 里那几个，至少 `fast-langdetect`、`split-lang`、`wordsegment`）；脚本用 gsv.cpp 源码里的 `tools/text_sidecar.py`。
3. **模型**：Hugging Face `KakaruHayate/GSV.CPP` 那套 GGUF（约 3.4 GB，`models/` 连同 `models/frontend/` 的 g2pw、bert_tokenizer、nltk_data、fast_langdetect），跟 Windows 是同一套文件。
4. **设置页**：引擎程序指 `gsv_server`；启动参数 `--models <模型目录> --device vulkan`（没显卡就用 `cpu`）` --host 127.0.0.1 --port 9880 --sidecar 127.0.0.1:9882 --allow-path <参考音目录>`；「文本前端」两格填 venv 的 python 和 `text_sidecar.py`。

「部署」页和「训练」页是 Windows 专用的（PowerShell / GPT-SoVITS 路径），Linux 上跳过它们，照上面手填即可。

## 装之前

| 东西 | 怎么准备 |
|---|---|
| gsv.cpp Windows 完整包 | 上游 [Hugging Face 仓库](https://huggingface.co/KakaruHayate/GSV.CPP) 下载 `windows/GSV.CPP-win64-0.1.0.zip`（约 3 GB） |
| 一段中文参考音 | 10–20 秒单人 WAV，背景安静、少停顿 |
| 参考音对应的原文 | 照录音逐字填，写完先听一遍核对 |

[GitHub 发布页](https://github.com/KakaruHayate/gsv.cpp/releases) 另有独立引擎包和补丁包，给已有完整包用。首次部署请用完整包。

引擎是 ggml/Vulkan，不吃 CUDA。本机实测热启动（RTX 5070 Laptop 8G）：5 字 383–566 ms、34 字 1044–1249 ms、98 字 7199 ms。常驻约 8.4 GB 显存，所以默认不随宿主自启。

除了引擎本体，还有一个「文本前端」（`text_sidecar.py`）负责多语种和数字处理。它少了就不出声或报 500。插件会把两者一起起停，不用单独管。

## 怎么装

下面以 `C:\GSV` 做解包根目录、`C:\GSV\refs` 放参考音为例，换成自己的路径即可。

### 1. 填引擎路径

启用插件，打开「嗓子」设置页的「引擎」页签：

- 「引擎程序」填 `C:\GSV\runtime\gsv\gsv_server.exe`。还没解包也可以先填目标路径。
- 「工作目录」可留空，默认用程序所在目录。
- 「启动参数」一行一个，选项和值各占一行：

```text
--models
C:\GSV\runtime\models
--host
127.0.0.1
--port
9880
--sidecar
127.0.0.1:9882
--allow-path
C:\GSV\refs
```

带空格的路径直接占一行，不用加引号。`--allow-path` 必须包含参考音所在目录，否则引擎回 403。

再把「监听地址」「端口」设成与启动参数一致；到「念出来」页选本地引擎，把「合成地址」设为 `http://127.0.0.1:9880`，勾上「允许念出来（总开关）」，点「保存」。

### 2. 检查或安装引擎

打开「部署」页签，填「根目录」（示例 `C:\GSV`，其下应有 `runtime`）。留空时插件会按「引擎程序」往上推三级。

- 「检查缺什么」会核对 17 个文件的存在和大小下限：1 个 exe、4 个 DLL、1 个文本前端脚本、1 个 Python exe、7 个 GGUF 和 3 个前端数据文件。
- 还没解包，就把完整 ZIP 的路径填进「完整包路径」，点「从本地包安装」。确认框会显示大小、SHA-256 和目标路径的来源。插件先解到临时目录，确认引擎文件后再合并；合并会覆盖同名文件，失败时可能留下部分改动，装前先备份。装完会自动再检查一次。

### 3. 启动服务

点顶部「启动服务」，加载期间可以点「刷新状态」，状态条显示「在运行」就表示端口通了。是否能合成要到试音那一步才知道。

改了已运行引擎的启动参数（包括 `--allow-path`）要停止再启动，保存不会自动重启。

### 4. 存一套音色

1. 把 WAV 放进 `--allow-path` 那个目录，在「音色」页点「读目录」，从下拉框选一个。
2. 填「音色名」（最多 40 字符，不带空格）和「这段音频说的是什么」，点「存成音色」。
3. 点「检查参考音」核对一遍，见下节。

**情绪**（可选）：同一个声音想读出不同口气，就存成多条——「音色名」填一样的，「情绪」各填一个（比如 小满 的「温柔」「慵懒」），各配自己那段带那种口气的参考音。引擎没有情绪参数，情绪全靠参考音带：那段音频什么调，它照着念什么调。念的时候 `voice` 写 `名字@情绪`（如 `小满@温柔`）；只写 `名字` 就取没情绪的那条，没有就取第一条。

找不到文件时，也可以直接在音色库的「参考音频」里填完整路径。

## 用起来

### 念一句

页面上点「念一句试试」听固定试音句；聊天页每条回复旁边那颗「念」按钮念那条回复。

没声音时按顺序查：页面报错 → 引擎端口和合成地址 → 当前音色的参考音和原文 → 宿主电脑的音量和输出设备。

### 调音台（手动合成、试音色）

「调音台」页签：选音色、填一句文字（≤300 字），调步数 / 种子 / 温度 / 语种等参数，合成完就地播放，还可以和最近几次对比。
对齐的是引擎 /docs 的 TtsRequest：**留空的参数交给引擎用它自己的默认值**，插件不替它编。
参数可以存成预设（调音台里存、载入、删；最多 20 条，同名覆盖；存进 config 的 `tune_presets`）。
调音台只走本地引擎；合成出的 wav 一样落在输出目录，按保留天数清理。

### 自动念

「念出来」页的「自动念」默认关闭。勾上后在「什么时候出声」选一档：

| 档位 | 行为 |
|---|---|
| `f9` | 只念按 F9 说话那几轮。这一档由「耳朵」调念话工具，没装耳朵时该选项不可选 |
| `all` | 每句回复都念，网页打字也念 |
| `lead` | 只念回复的开头。从第一段起往后拼，凑够一句完整的话（至少 12 字、落到句末）或到 80 字就停——原先是只取第一段，可第一段常是「两件事都查了：」这种引子，听着像被截断。开头只有代码或表格的块跳过，开头是清单就先跳过清单念后面的正文 |

手动点「念」或试音不受这个开关影响。

别的插件想自己决定何时念，不用加接口：自己判断时机，调 `mouth_say` 工具或 `POST /plugins/voice-gsv/say`，并把 `auto_read` 关掉，免得念两遍。

### 工具

| 工具 | 危险级 | 说明 |
|---|---|---|
| `speak` | ask | 合成一段话（字数不限；超过约 180 字自动分段合成），可选本机播放，返回一行或几行 `[[voice:路径]]` |
| `mouth_say` | safe | 念出来：清洗 → 分段 → 逐段合成播放。耳朵插件拿到回复后调它 |
| `gsv_status` | safe | 服务在不在、端口通不通、PID |
| `gsv_start` | ask | 拉起引擎。`wait:true` 时等引擎和文本前端都报 ready（各最多 `start_wait_ms`，默认 3 分钟） |
| `gsv_stop` | ask | 按端口找 PID，连子进程一起结束 |

### 路由

```text
GET  /plugins/voice-gsv/             配置页
POST /plugins/voice-gsv/status       引擎状态
POST /plugins/voice-gsv/start        启动引擎
POST /plugins/voice-gsv/stop         停止引擎
POST /plugins/voice-gsv/say          念一段文字
POST /plugins/voice-gsv/tune         调音台：手动合成一句（参数对齐引擎 /docs，不落配置）
POST /plugins/voice-gsv/test         念固定试音句
POST /plugins/voice-gsv/voices       读云端合法音色
POST /plugins/voice-gsv/refs         列参考音目录里的 wav
POST /plugins/voice-gsv/check-ref    检查当前音色的参考音（只读，不调引擎）
POST /plugins/voice-gsv/save         保存（{ top: {...}, gsv: {...} }）
POST /plugins/voice-gsv/sync-refer   把当前音色设成引擎默认参考音
```

宿主只放行本插件 id 下的路由，旧的 `/plugins/mouth/say` 没有别名。

## 情绪

嗓子引擎没有 emotion 参数：情绪全靠参考音带出来。所以「情绪」不是引擎的开关，而是音色库里的一类条目——同一个声音配多段不同口气的参考音，键写作 `名字@情绪`（如 `小满@慵懒`）。一个音色挂几种情绪、各叫什么，看你自己库里存了什么。

### 怎么存一条情绪

1. 「音色」页填参考音（wav 路径）和它**逐字对应**的文本；
2. 「音色名」填已有音色（如 `小满`），「情绪（可选）」填一个词（最多 16 字，不能带 `@`，也不能叫 `auto`——那是关键字，保存时会被清掉）；
3. 点「存成音色」，下拉里就会多出「小满 · 慵懒」。

参考音越短越平，念出来越虚；10–20 秒、口气明显的音频最稳。不用训练，零样本。

### 库里没有的情绪：现造一条（零样本）

调用方写了一个库里没有的情绪（QQ 群的 `[[say@情绪名=一句描述:…]]`，或 `POST /plugins/voice-gsv/tone/ensure`），会走这条路：

1. 去素材库 `<tone_source_dir>/<音色>/list.txt`（每行 `wav路径|角色|语言|文本`，默认 `K:\GPT-SoVITS\genshin`）里找文本对得上的台词；
2. 关键词命中（命中的不同词 ≥2 个）就用，取时长最长那条；只碰上虚词（「有点」）或没命中 → 让「挑情绪的对话模型」从候选里挑一条；
3. 复制 wav 到 `--allow-path` 第一个目录下的 `cand/<音色>_tone_<情绪>.wav`，在 `voices` 里加一条 `{ name, tone, ref_audio, prompt_text }`；
4. 试合成一句「这是新情绪试音。」——念得出来才算成；念不出来把条目撤回去。

- 这一步**不是训练**：情绪是参考音带出来的，零样本克隆就行。训练页那套 LoRA 学的是音色，不是情绪。
- 试过没找到的记 6 小时，期间不再重试。
- 造出来的情绪进了 `voices`，之后 `名字@情绪` 直接能选、自动挑情绪的候选也会带上它。
- 接口：`POST /plugins/voice-gsv/tone/ensure`，body `{ base, tone, hint? }`，回 `{ ok, voice, how, source }`。


### 念的时候用哪个情绪（优先级从高到低）

| # | 情形 | 这一句用 |
|---|---|---|
| ① | 调用方明确写 `小满@撒娇` | 照它来（手动永远优先） |
| ② | 写 `小满@auto` | 只让对话模型按要念的字挑；它答「无」/ 挑不出 / 失败 = 本色 |
| ③ | 写 `小满@semi` | 只按「semi 情绪识别词」快筛（不调模型）：命中哪个词就用哪个情绪，没命中 = 本色 |
| ④ | 写 `小满@semi_auto` | 先按识别词快筛，命中就用那个情绪；没命中再让对话模型挑；挑不出 / 失败 = 本色 |
| ⑤ | 写 `小满@random` | 从该音色已有情绪里随机抽一条（避开上一次用过的） |
| ⑥ | 只写 `小满`（不带 @） | 本色；不调模型、不随机 |
| ⑦ | 该音色一条情绪都没存过 | 本色 |

- 「音色」页和「调音台」都是「先选音色、再选情绪」两个下拉：本色 / `auto` / `semi` / `semi+auto` / `random` / 具体情绪。
- `speak(voice: "小满@生气")` 单次指定，不改配置；`小满@auto`、`小满@semi`、`小满@semi_auto`、`小满@random` 同样可以单次传。`@semi+auto` / `@semi-auto` 也认（统一当作 `semi_auto`）。
- 没指定时用「音色」页存的那套（`voice_name`），它写的就是哪个档位（`小满` / `小满@auto` / `小满@semi` / `小满@semi_auto` / `小满@random` / `小满@撒娇`）。没有单独的「情绪由谁选」设置。

### 明显带情绪的句子不调模型（关键词快筛）

- 档位选 `semi`（`小满@semi`）：只按「情绪」页的「semi 情绪识别词」快筛——句子里命中哪个词就用哪个情绪，都没命中 = 本色。**不调模型、不随机**，零延迟零 token。
- 档位选 `semi+auto`（`小满@semi_auto`）：先过同一份词表，命中了就直接用（省 1~2 秒和一次调用）；没命中才让对话模型挑，还挑不出就本色。
- 档位是 `auto` 时**不**过词表：每一句都交给对话模型。
- 词表一行一条「情绪: 词, 词」（情绪要属于该音色已存的情绪），按行顺序取**先命中**的。内置一份预设（生气 / 委屈 / 慌张 / 兴奋 / 得意 / 轻快 / 慵懒 / 害羞 / 安抚 / 撒娇 十类）。
- 只在该音色真的存了那种情绪时才生效；没存的跳过。
- 词表保存在 `semi_words`，留空或原样保存 = 用内置那份（`ui.ts` 的 `SEMI_WORDS_DEFAULT`）。
- 也能**按段**：长句切成多段时每一段各自查词表（命中用该情绪、没命中回本色），各段结果不一样就逐段用各自的参考音合成（QQ 群聊里 `[[say@semi:…]]` 同样按句分段查）。
- `semi+auto` 也按段：每段先查词表，没命中的段再一次性交给对话模型挑（`[[say@semi_auto:…]]` 也行）。

### 「情绪」页

| 控件 | 含义 |
|---|---|
| 挑情绪的对话模型 | 只在档位是 `auto` 或 `semi+auto` 且词表没命中时用到。留空 = 宿主第一个可用的对话模型 |
| 挑情绪最多等多久（毫秒） | 默认 8000，超时算模型没给决定（按本色念）；范围 200–30000 |
| 各音色已存的情绪 | 从 `voices` 现读，加一条情绪这里就多一条 |
| 短句多抽几遍 | 只对 ≤24 字的短句生效：多抽几次取最长那份（0–4，默认 0 = 只合一遍） |
| 末尾补静音（毫秒） | 合成完在末尾补多少毫秒静到零的空白（默认 300；0 = 不补） |
| 情绪素材库根目录 | 「现造情绪」去哪找参考音：`<这个目录>/<音色>/list.txt`（默认 `K:\GPT-SoVITS\genshin`） |
| semi 情绪识别词 | `semi` 和 `semi+auto` 读它：一行一条「情绪: 词, 词」，先命中先算；没命中 = 本色。留空或原样保存 = 用内置那份 |
| ① 挑情绪 / ② 分段挑情绪 / ③ 现造情绪挑参考音 | 三处给对话模型的提示词，都可以改。占位符：`{{tones}}` 换成该音色已存的情绪清单（模板里不写它，会在末尾自动补一份清单）、`{{tone}}` 情绪名、`{{hint}}` 描述。留空或原样保存 = 用内置那份；改坏了不影响手动写 `名字@情绪` 那条路 |

模型挑过的那句按「模型 + 音色 + 情绪表 + 原文」缓存，同样的字不会反复问模型；挑中的情绪会记成「上一次用过」，随机时先避开它。

### 情绪 → 采样参数预设

参考音决定「什么口气」，采样参数只能让情绪再活一点（快慢、起伏）。所以给每条情绪挂一份可选参数，念它时自动带上：

- **在「音色」页存音色的那个表单里**填「情绪参数预设」，写法 `speed=0.95, top_k=8`；
- 或者到「情绪」页最下面那块文本域，一行一条：`撒娇: speed=0.95, top_k=8`（冒号后留空 = 清掉这条的参数；没列出来的不动）。
- 可用的键与范围：`speed` 0.5–2 · `sample_steps` 0–32 · `temperature` 0–2 · `top_p` 0–1 · `top_k` 0–200 · `cfg_rate` 0–3 · `repetition_penalty` 0–5。超范围会夹回去，非数字丢掉。
- 生效范围：`speak` / 念话 / 调音台 都会带上；**调用方显式传的语速仍优先**（`speed=...` 参数 > 预设 > 全局默认）。
- 一条情绪没填预设 = 只用参考音，跟以前一样。

### 一句里多个情绪（分段）

当档位是 `auto`、而且文本被切成多段（长回复按 `max_chars` 切）时，会让对话模型**逐段**挑情绪，再每段用各自「名字@情绪」的参考音合成。给得出就用；给不出（超时、模型没按格式回、条数对不上）就用单一情绪。

- 和其他挑情绪共用同一个模型、同一个超时（`tone_timeout_ms`，默认 8000；模型挑一次实测 2–6 秒）。
- QQ 群里也接了分段：`[[say@…]]` 里写 `@auto`（或嗓子 `voice_name` 是 `名字@auto` 且没写死情绪）时，长句按句末标点切段（最多 4 段），经 `voice.tone` 的 `pickMany` 逐段挑，各段用各自参考音合成后拼成一条 wav 发出；各段挑到的一样就不分段。`[[say@random:…]]` 是整句随机抽一条，不分段。
- 日志里会有「嗓子：分段挑情绪」一行，带每段挑到的情绪词。
- 「本色」或点名 `小满@撒娇` 时不走分段，照旧一个情绪念完。

### QQ 群聊里的情绪

- 群回复里直接写 `[[say@慵懒:要说的话]]`——里面写的情绪优先；群提示词会附一份当前可选情绪（从嗓子配置现读）。写了库里没有的情绪：按同名音色的本色念，日志里会记一条，不会悄悄换成默认参考音。
- 没写 `@` 就按嗓子的设置走：嗓子的 `voice_name` 设成 `名字@auto` / `名字@random` 时，群语音会通过 `voice.tone` 服务按 ②③ 挑；设成本色时就不带情绪。

## 设置项

`data/config.json`：顶层是语音参数，`gsv` 里是进程参数。

```json
{
  "enabled": true,
  "auto_scope": "f9",
  "url": "http://127.0.0.1:9880",
  "voice_name": "小满",
  "voices": [{ "name": "小满", "ref_audio": "...\\refs\\小满_ref.wav", "prompt_text": "...", "prompt_lang": "zh" }],
  "ref_audio": "...\\refs\\小满_ref.wav",
  "prompt_text": "参考音频对应的原文",
  "text_lang": "auto",
  "prompt_lang": "zh",
  "speed": 1.1,
  "max_chars": 110,
  "sync_default_refer": true,
  "pipe_sentences": true,
  "engine": "local",
  "gsv": {
    "auto_start": false,
    "stop_on_exit": true,
    "exe": "...\\gsv\\gsv_server.exe",
    "args": ["--models", "...", "--device", "vulkan:0", "--host", "127.0.0.1", "--port", "9880",
             "--sidecar", "127.0.0.1:9882", "--allow-path", "...\\refs"],
    "cwd": "...\\GSV\\runtime\\gsv",
    "host": "127.0.0.1",
    "port": 9880,
    "log": "...\\logs\\whalelife_9880.log",
    "start_wait_ms": 180000
  }
}
```

| 字段 | 默认 | 说明 |
|---|---|---|
| `auto_read` | `false` | 自动念总开关 |
| `auto_scope` | `f9` | 自动念的档位，见上表 |
| `speed` | `1.1` | 语速倍率 |
| `max_chars` | `110` | 每段最多多少字，超了按句切 |
| `pipe_sentences` | `true` | 句子级流水，见「已知短板」 |
| `sync_default_refer` | `true` | 第一次念话前把当前音色同步给引擎，之后省略两个字段 |
| `out_keep_days` | `7` | 输出目录里的 wav 保留几天，过期即清（1–365） |
| `out_max_files` | `300` | 输出目录最多留几个 wav，超了从最旧的删（1–200000） |
| `synth_cache` | `true` | 同一句 + 同一套参数复用已合成的 wav，不重调引擎 |
| `tone_model` | 空 | 挑情绪用的对话模型 id；空 = 宿主第一个可用的对话模型 |
| `tone_timeout_ms` | `8000` | 模型挑情绪最多等多久，超时算没给决定（200–30000） |
| `tone_prompt` | 空 | 一句给一个情绪的提示词（空 = 内置；支持 `{{tones}}`） |
| `tone_prompt_segments` | 空 | 分段挑情绪的提示词（空 = 内置；支持 `{{tones}}`） |
| `tone_prompt_source` | 空 | 现造情绪时从素材库挑参考音的提示词（空 = 内置；支持 `{{tone}}` / `{{hint}}`） |
| `short_retry` | `0` | 短句（≤24 字）多抽几次取最长（0–4）；0 = 只合一遍 |
| `tail_silence_ms` | `300` | 合成完末尾补多少毫秒静音到零（0–2000）；0 = 不补 |
| `tone_source_dir` | `K:\GPT-SoVITS\genshin` | 「现造情绪」的素材库根目录（`<目录>/<音色>/list.txt`） |
| `gsv.auto_start` | `false` | 跟随宿主启动。常驻占显存，默认关 |
| `gsv.start_wait_ms` | `180000` | `gsv_start(wait:true)` 等 ready 的上限 |
| `gsv.idle_stop_minutes` | `15` | 闲置多少分钟自动停引擎（0 = 不停）；下一次要合成会自动再拉起。只停本机、本插件拉起的那只；引擎已不在、文本前端还挂着时也会被收掉 |

旧配置里的 `python` 键已不再读（那时引擎叫 `gsv.python`，换 gsv.cpp 后改名）。

文本前端由插件管理，端口取显式 `sidecar_port` > 引擎参数里的 `--sidecar` > 9882；程序从 `gsv_server.exe` 往上找 `python\python.exe` 和 `frontend\text_sidecar.py`，也可用 `sidecar_exe` / `sidecar_script` 指定。引擎活着而前端单独死了，`gsv_start` 会把前端补起来并在回执里写明补的是哪一头。

### 输出目录会自己清

每次念话存的 wav 都在 `data/out`。启动 60 秒后清一次，之后每 6 小时一次：先删超过 `out_keep_days`（默认 7 天）的，剩下的还多于 `out_max_files`（默认 300 个）就从最旧的往下删。

**只清能确认是插件自己生成的**：`saveWav` 写完会在 `data/owned.json` 里登记一笔，清理时只认登记过的。0.7.0 及以前生成、没登记的老文件，要文件名严格是 `13位时间戳-4位小写字母数字.wav`（如 `1797353223365-8fb3.wav`）且文件修改时间和名字里的时间戳相差不到 2 分钟才认。认不出归属的文件一律保留——共享目录里你自己放的同名样式备份不会被删。你放进输出目录的参考音、别的 WAV 一律不动；配置里 `ref_audio` 和 `voices[].ref_audio` 指到的文件即使认得出也排除。目录是链接、路径对不上时整轮跳过。被删掉的那几条，聊天记录里 `[[voice:…]]` 就点不开了。

## 边界：做什么、不做什么

### 念之前会清洗

`forSpeech` 去掉：代码块（换成「代码略」）、行内代码、`[[img:]]` / `[[voice:]]` 标记、图片语法、链接（保留文字）、裸 URL、表格（换成「表格略」）、Windows 路径（换成「（略）」）、Markdown 强调符和标题井号。然后按 `max_chars` 切段，逐段合成播放。

拒念只有一种情况：清洗后只剩代码或表格占位。以前是「剩余不足 6 字就拒」，结果「嗓子合好了。」这种短句也被挡掉，已改。

### 中英混排

`text_lang` 默认 `auto`，由引擎按句判语种：纯英文词按英文念。把它设成 `zh` 会把整段当中文、字母按中文音素硬拼（「K 盘」「4.3 GB」就念歪了）。0.6.3 起不再把正文里被中文夹住的单字母替换成近似音，单字母只在你显式加入「强制按中文念」名单时才逐字母拼读。

`forSpeech` 只改「送进去会读歪」的几类：数字、盘符、被中文夹住的单个字母、箭头。成句英文不动。缩写怎么念由两栏名单决定，在「念出来」页：

- **原样念（`pronounce_keep`）**：这些词交给引擎按英文念。默认 `GB MB KB TB GiB MiB KiB ms px pt cm mm`，逗号分隔，最多 40 个，每项只收字母数字和 `_.+-`。
- **强制按中文念（`pronounce_cn`）**：不管前后有没有汉字都读中文，默认空。每项写「词」或「词=读法」：只写词时先查内置表（`ms`→毫秒、`GB`→吉字节、`JSON`→杰森，不分大小写），查不到就逐字母近似；写「词=读法」就用你给的，比如 `NapCat=耐普卡特`。

两边都写了同一个词，中文那份优先。注意连带效果：把 `K` 放进中文名单后，「K 盘」的盘符规则就轮不上（先被换成「开」）。要保留「本地磁盘」的意思，写 `K盘=本地磁盘`，别写裸 `K`。

不在名单里的词：贴着中文按中文读，纯英文上下文原样给引擎。数字始终中文化（4.3 → 四点三）。

### 过滤

- 念之前会跳过 `origin.platform === "ear"` 的回复事件，免得跟耳朵那条路念两遍。
- 新的一段进来时默认排队：正在念的那句一定念完，队列超过两条丢最老的。勾上「新的顶掉旧的」（`interrupt_reading`，代码默认关）改成当场掐掉旧的；被掐那轮返回 `{ok:false, cancelled:true}`，不算报错。

### 停服务只停自己拉起的那个

`gsv_stop` 连过三道核对，任何一道不过就不动，并在回执里写明：

1. 程序全路径要等于配置里那一格（两个实例都叫 `gsv_server.exe`，光比名字分不开）
2. 端口上的 PID 要在本实例的 `data/started.json` 账上
3. 账上缺「启动时间」的老记录，一律拒绝——宁可停不下来，也不认错人
4. Linux 上动手前从 `/proc/<pid>` 现读启动时间与可执行文件路径，也要和账上那条记录一致；读不到或不一致同样拒绝（旧记录碰上被复用的 PID 时不会误停）

你确认过某个 PID 就是本实例的引擎，可以用 `gsv_stop({ trust_pid: [19288] })` 补登记后停。收编只补账，不多给权限；PID 没在本实例端口上监听、路径对不上、读不到启动时间这三种情形都会拒收。

### 云端

「云端」页可选一个 tts 模型，走宿主公开的 `ctx.models.connection(id)` 拿地址和凭据；也可以填自定义地址，那就必须填本插件自己的 Key，缺了直接报错。两者不会混用，不会去读宿主里别的 provider 的 Key。

## 已知短板

- **句子级流水在这台机器上收益接近零。** 148 字切两句、热态下：串行 28.1 s、流水 29.5 s，出声延迟都是等第一句合成的一秒。原因是合成比播放快一个数量级，瓶颈在播放。云端、步数调高、句子特别长时才可能有用。勾着不亏，别指望它把长文变快。
- **参考音里长停顿会被学进去。** 开头怪音多半来自这里。要改得动引擎侧，见下条。
- **两处引擎侧补丁，gsv.cpp 重装会丢**（部署页「检查」会逐条告警）：
  - `fast_langdetect` 目录要做 junction，否则 `text_lang` 填 `en` / `auto` 会 500。
  - `frontend.py` 的日语误判补丁：含拉丁字母的句子会走自动分段，短的纯汉字片段被判成 `ja`，念出来像日语。补丁让不含假名的 `ja` 段回退成 `zh`。原件备份在 `runtime/frontend/frontend/frontend.py.bak-langfix`。
- **`/tts` 只收 POST JSON。** 表单体报 `bad json`；GET 也认但长文本会撞 URL 长度上限。
- **云端那条路没在真浏览器里点过整轮**：`/voices`、试念都验过接口，页面那一跳没试。
- 文本前端起来后一直不 ready 的超时分支没造出场景，它跟 ready 分支共用同一份判断。

## 音色从哪来（流程图）

两种来源，终点都是「念出来 / 调音台试听」：

```text
【零样本 · 快，立刻能用】
  10–20 秒 单人无背景录音 + 逐字文本
      │ 音色页 →「读目录」选它 → 填音色名 + 这段说的什么 →「存成音色」
      ▼
  voices/<音色>  ──▶  念出来 / 调音台 / speak 的 voice 参数

【训练 · 慢，音色更像本人】
  一堆录音（每段 3–10 秒，同一个人）
      │ ① GPT-SoVITS 原版 WebUI（http://127.0.0.1:9874，训练页有「打开原版 WebUI」按钮）
      │    切分 → 转写文字 → 校对 → 生成特征
      ▼
  GPT_SoVITS\logs\<数据集>\   （2-name2text.txt · 3-bert · 4-cnhubert · 6-name2semantic.tsv 齐了才算）
      │ ② 嗓子 →「训练」页：选数据集，填新音色名、epochs →「开始训练」
      │    训练 LoRA → 合并 LoRA → 导出 GGUF（cond + dit）→ 注册 voices/<音色>/manifest.json
      ▼
  引擎 /models 出现新音色  ──▶  调音台试听  ──▶  念出来
```

**WebUI 怎么起**（只在第 0 步预处理时用一下）：

```text
cd K:\GPT-SoVITS\repo
K:\GPT-SoVITS\venv\Scripts\python.exe webui.py
→ http://127.0.0.1:9874
```

训练页上有「打开原版 WebUI」「启动 WebUI」「停止 WebUI」「刷新 WebUI 状态」：没起时点「启动 WebUI」，插件会在后台拉起它（detached，宿主重载不受影响），起来后它会自己开一个浏览器页；「刷新 WebUI 状态」只查 9874 端口有没有人在听。
WebUI 默认**跟随 WhaleLife 宿主关闭**（训练页「关闭 WhaleLife 时一并关掉原版 WebUI」勾选框，默认勾着）：宿主退出时把 9874 的进程一并收掉——它是 detached 起的，不关就会留在后台占内存。
训练很吃内存（训练进程 8 GB 上下）：16 GB 机器开始前先停掉嗓子引擎和别的吃内存的程序，训练页内存不够也会直接拒绝开始。
**gradio 补丁会改 venv 里的文件**：这台机的 gradio 4.44.1 和 starlette 1.x 不兼容（页面 500），插件在起 WebUI 前会检查 `venv\Lib\site-packages\gradio\routes.py`，还是旧的 `TemplateResponse(template, ...)` 签名就自动改成新的，原件备份成 `routes.py.bak-starlette`（只在没有备份时写一次）。这一步直接改的是 venv 里的第三方包；重装 gradio 后补丁会丢，下次起 WebUI 会再补。版本对不上、认不出来的不动，启动回执里会如实写出来。

## 音色库

`voices` 是一组参考音，`voice_name` 选当前用哪套。念的时候按名字取，取不到就退回顶层的 `ref_audio` / `prompt_text`，所以老的单项配置照样能用。

每条是 `{ name, tone?, ref_audio, prompt_text, prompt_lang, params? }`：`tone` 是情绪（可空，最多 16 字符，不含 `@` 和空白）；`params` 是这一条情绪可选的采样参数预设（见下面「情绪 → 采样参数预设」）。有 `tone` 的条目键写作 `名字@情绪`（例 `小满@温柔`），`voice_name` 和 `voice` 参数都用这个键；`name` + `tone` 合起来才唯一。

`speak` 可以带 `voice` 参数单次指定，不改配置。`prompt_text` 必须跟音频逐字对应，写错了音色会飘——这层没法自动校验。

### 上传、试听、改名、删

- **上传**：「音色」页选一个 `.wav`（≤20 MB），POST `/plugins/voice-gsv/upload-ref` 存进第一个 `--allow-path` 目录（重名自动加 `-1` / `-2` 后缀），回填到「参考音目录」框里。
- **试听**：音色库选中一条 →「试听参考音」，走 `GET /plugins/voice-gsv/ref-audio?path=…`（只放行 `--allow-path` 里的 wav；带 `..` 的路径先 resolve 再判）。
- **改名 / 改情绪**：选中一条改「音色名」「情绪」再存——改的是库里的条目，不动 wav 文件。
- **删**：「删掉选中的」只把它从 `voices` 里去掉，wav 文件不动。

### 检查参考音

音色页那个按钮只读、不调引擎，查的是「引擎会怎么用这份文件」，不是审美：

| 检查项 | 判定 |
|---|---|
| 文件在不在、是否在 `--allow-path` 里 | 不在白名单引擎直接 403 |
| `prompt_text` 是否为空 | 空着引擎不出声 |
| 时长 | 短于 5 秒、长于 30 秒都提示 |
| 静音占比 | 20 ms 一帧、RMS 低于 0.5% 算静音；超过 30% 提示 |
| 字数与时长比 | 正常中文 3–6 字/秒，差太远多半那行字跟音频不是同一段 |
| 采样率 | 低于 32k 会重采样 |
| 容器格式 | 不是标准 RIFF/PCM 就说明时长和静音占比判断不了，不硬猜 |

结果分两档：`fail` 是会让它念不出来的，`warn` 是能念但音色会偏。`/refs` 只读目录，不写不删。

## 随包的试听句

`demo/kan-demo.wav`（5.68 秒，48 kHz 单声道 16 bit）是插件自己合成的一句：

> 我是勘。这一声是随包带的试听，用的就是卡座上的音色。

只含合成音频，不含任何声音素材——它由参考音现算出来，不是从谁的录音里剪的，所以随包分发不涉及素材许可。

**它不能当参考音用。** 拿它去喂模型等于让它学自己，会越训越糊。想配自己的音色，仍需自备 10–20 秒单人无背景录音加逐字文本。

复现参数：`voice=kanturbo`、`sample_steps=4`、`speed_factor=1.1`、`text_split_method=cut5`、`seed=20261127`，参考音 `voice_ref.wav` 及其文本。

## 许可与来源

本插件以 MIT 许可发布，见 [LICENSE](LICENSE)。

本插件没有上游仓库，是从我们自己的环境里搬进 WhaleLife 的，GPT-SoVITS 服务、参考音和参数都出自本机。引擎部分是 [gsv.cpp](https://github.com/KakaruHayate/gsv.cpp)，许可见其仓库。

| 文件 | 干什么 |
|---|---|
| `index.ts` | 配置、引擎启停、合成（本地与云端）、播放、工具、路由、自动念 |
| `speech.ts` | 纯函数：`forSpeech` 清洗、`splitForSpeech` 分段、`fixWavHeader` 修头、`joinUrl` |
| `voices.ts` | 云端音色探测 |
| `ui.ts` | 配置页 |

版本变更见 [CHANGELOG.md](CHANGELOG.md)。
