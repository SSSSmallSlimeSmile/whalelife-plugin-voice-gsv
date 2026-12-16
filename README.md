# 嗓子（voice-gsv）

在本机把文字念出来：启动 gsv.cpp 引擎、合成单句、播放，或者让回复自动念。

> 前提：需要一份 gsv.cpp 的 Windows 完整包（约 3 GB，内含模型、文本前端和内嵌 Python），以及你自己的一段参考音。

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

**语气**（可选）：同一个声音想读出不同口气，就存成多条——「音色名」填一样的，「语气」各填一个（比如 furina 的「温柔」「慵懒」），各配自己那段带那种口气的参考音。引擎没有情绪参数，语气全靠参考音带：那段音频什么调，它照着念什么调。念的时候 `voice` 写 `名字@语气`（如 `furina@温柔`）；只写 `名字` 就取没语气的那条，没有就取第一条。

找不到文件时，也可以直接在音色库的「参考音频」里填完整路径。

## 用起来

### 念一句

页面上点「念一句试试」听固定试音句；聊天页每条回复旁边那颗「念」按钮念那条回复。

没声音时按顺序查：页面报错 → 引擎端口和合成地址 → 当前音色的参考音和原文 → 宿主电脑的音量和输出设备。

### 调音台（手动合成、试音色）

「调音台」页签：选音色、填一句文字（≤300 字），调步数 / 种子 / 温度 / 语种等参数，合成完就地播放，还可以和最近几次对比。
对齐的是引擎 /docs 的 TtsRequest：**留空的参数交给引擎用它自己的默认值**，插件不替它编。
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
| `speak` | ask | 合成一段话（200 字以内），可选本机播放，返回 `[[voice:路径]]` |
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

## 设置项

`data/config.json`：顶层是语音参数，`gsv` 里是进程参数。

```json
{
  "enabled": true,
  "auto_scope": "f9",
  "url": "http://127.0.0.1:9880",
  "voice_name": "furina",
  "voices": [{ "name": "furina", "ref_audio": "...\\refs\\furina_ref23.wav", "prompt_text": "...", "prompt_lang": "zh" }],
  "ref_audio": "...\\refs\\furina_ref23.wav",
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
| `gsv.auto_start` | `false` | 跟随宿主启动。常驻占显存，默认关 |
| `gsv.start_wait_ms` | `180000` | `gsv_start(wait:true)` 等 ready 的上限 |
| `gsv.idle_stop_minutes` | `15` | 闲置多少分钟自动停引擎（0 = 不停）；下一次要合成会自动再拉起。只停本机、本插件拉起的那只 |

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

每条是 `{ name, tone?, ref_audio, prompt_text, prompt_lang }`：`tone` 是语气（可空，最多 16 字符，不含 `@` 和空白）。有 `tone` 的条目键写作 `名字@语气`（例 `furina@温柔`），`voice_name` 和 `voice` 参数都用这个键；`name` + `tone` 合起来才唯一。

`speak` 可以带 `voice` 参数单次指定，不改配置。`prompt_text` 必须跟音频逐字对应，写错了音色会飘——这层没法自动校验。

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

复现参数：`voice=kanturbo`、`sample_steps=4`、`speed_factor=1.1`、`text_split_method=cut5`、`seed=20261127`，参考音 `furina_ref23.wav` 及其文本。

## 许可与来源

本插件没有上游仓库，是从我们自己的环境里搬进 WhaleLife 的，GPT-SoVITS 服务、参考音和参数都出自本机。引擎部分是 [gsv.cpp](https://github.com/KakaruHayate/gsv.cpp)，许可见其仓库。

| 文件 | 干什么 |
|---|---|
| `index.ts` | 配置、引擎启停、合成（本地与云端）、播放、工具、路由、自动念 |
| `speech.ts` | 纯函数：`forSpeech` 清洗、`splitForSpeech` 分段、`fixWavHeader` 修头、`joinUrl` |
| `voices.ts` | 云端音色探测 |
| `ui.ts` | 配置页 |

版本变更见 [CHANGELOG.md](CHANGELOG.md)。
