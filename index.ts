/*! WhaleLife「嗓子」插件：GPT-SoVITS（gsv.cpp）语音合成 + 进程托管 + 念出来。
 *
 * 0.3.0 起把原「嘴巴」插件合进来，一个插件管五件事：
 *   引擎启停（gsv_server.exe）· 单句合成（speak）· 文本清洗分段 + 播放（mouth_say）
 *   网页端的「念」按钮（/plugins/voice-gsv/say）· 聊天自动念（auto_scope）
 * 合成地址与参考音沿用原先两个插件里调好的参数，字段名跟 api_v2 一致，gsv.cpp 也认。
 */
import type { Context } from "../../core/context.ts";
import { execFile, spawn, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import { existsSync, openSync, readSync, closeSync, readFileSync, realpathSync, statSync } from "node:fs";
import { mkdir, writeFile, open, readdir, readFile, readlink, stat, rename, lstat, realpath, unlink } from "node:fs/promises";
import { createConnection } from "node:net";
import { createHash } from "node:crypto";
import { request } from "node:http";
import { join, dirname, basename, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { readBody, renderPage, sanitize, mdToHtml, TONE_PROMPT_DEFAULT, TONE_PROMPT_SEGMENTS_DEFAULT, TONE_PROMPT_SOURCE_DEFAULT, SEMI_WORDS_DEFAULT } from "./ui.ts";
import { probeVoices } from "./voices.ts";
import { forSpeech, splitForSpeech, fixWavHeader, joinUrl, KEEP_DEFAULT } from "./speech.ts";
import { checkDeploy, deployStatus, hashLocal, rootFromExe, startInstall, ENGINE_ASSET } from "./deploy.ts";
import { trainPrecheck, trainStart, trainStop, trainOverview, webuiStart, webuiStop } from "./train.ts";
import { normalizeVoicePolicy, cleanReply, evaluatePolicy, describePolicy, busyByOther, applyNoEnglish, type VoicePolicy } from "./voice-clean.ts";
import { SPEAK_GUIDE, SPEAK_GUIDE_KEY } from "./guide.ts";

const HERE = dirname(fileURLToPath(import.meta.url));
/** 平台开关：这块代码在 Windows 上靠 powershell/taskkill，别的平台走 /proc + ss。 */
const IS_WIN = process.platform === "win32";

/** 宿主「使用配置」里嗓子自己那条 tts 模型的 id；engine 选它 = 走本地引擎。 */
const SELF_TTS_ID = "voice-gsv";

/** speak 单段合成字数上限：约 50 秒，QQ 单条语音条放得下。超出的长文按句切段，逐段合成并返回多行 [[voice:...]]。 */

const DEFAULTS = {
  enabled: true,
  /** 自动念总开关。默认关着：勾上才自动出声。 */
  auto_read: false,
  auto_scope: "f9",
  url: "http://127.0.0.1:9880",
  ref_audio: "",
  prompt_text: "或许我也曾向往过这种力量，但那更像是一种讽刺。",
  text_lang: "auto",
  prompt_lang: "zh",
  speed: 1.1,
  voice: "",
  voice_name: "",
  /** 挑情绪用的对话模型 id；空 = 用宿主第一个可用的对话模型。 */
  tone_model: "",
  /** 让对话模型挑情绪最多等多久（毫秒）；超时就当它没给出决定。 */
  tone_timeout_ms: 8000,
  /** 「音色」页的「自动合成新情绪」：勾上才在点名一个库里没有的情绪时去素材库现造一条（默认勾上）。 */
  auto_ensure_tone: true,
  /** 语音规则：判断一条回复要不要发语音（只给 /api/clean 和 voice_clean 用，不拦发送）。默认关：想说就说。 */
  voice_policy: { enabled: false, length_guard: true, max_chars: 80, every_n: 1, prob_enabled: false, prob_percent: 50 } as VoicePolicy,
  /** 短句额外重抽几次取最长（0 = 只合一遍，默认）。尾部加静音已经兜住截断，想更保险再往上调。 */
  short_retry: 0,
  /** 情绪素材库根目录（按音色分目录，每份一个 list.txt：wav路径|角色|语言|文本）。自动造情绪时从这里挑参考音。 */
  tone_source_dir: "K:\\GPT-SoVITS\\genshin",
  /** 「情绪」页可编辑的提示词；空 = 用内置那份。{{tones}} 换成可选情绪清单。 */
  tone_prompt: "",
  tone_prompt_segments: "",
  tone_prompt_source: "",
  /** semi 档的情绪识别词（每行「情绪: 词, 词」）；空 = 用内置那份 SEMI_WORDS_DEFAULT。 */
  semi_words: "",
  /** 合成完在末尾补多少毫秒静音（0 = 不补）。给收尾留呼吸，免得听着像被截。 */
  tail_silence_ms: 300,
  /** 段与段之间的静音（秒，0–3，交给引擎的 fragment_interval）；null = 不传，用引擎默认（实测 0.3 秒）。 */
  fragment_interval: null as number | null,
  /** speak 长文自动分段：每段最多多少字（默认 180，50–600）。超了就按句切多段，每段一行 [[voice:...]]。 */
  speak_part_chars: 180,
  /** 调音台参数预设：一组调好的采样参数存成一个名字。 */
  tune_presets: [] as { name: string; params: Record<string, unknown> }[],
  sync_default_refer: true,
  voices: [] as { name: string; ref_audio: string; prompt_text?: string; prompt_lang?: string }[],
  sample_steps: 4,
  max_chars: 110,
  /** 同一句话 + 同一套参数命中就复用已有的 wav，不重调引擎。 */
  synth_cache: true,
  /** 句子级流水：第一句合成完就出声，播的时候下一句已经在合成。默认开。 */
  pipe_sentences: true,
  /** 新的一段进来就掐掉正在念的那句（连排队一起清）。默认关，保持排队的老行为。 */
  interrupt_reading: false,
  /** 原样交给引擎、不做中文化的英文缩写（页面上能改）。默认那几个单位按英文词组念。 */
  pronounce_keep: [...KEEP_DEFAULT] as string[],
  /** 强制按中文念的词，写「词」或「词=读法」；同一词两边都写时这一份优先。 */
  pronounce_cn: ["ms=毫秒", "px=像素", "pt=磅", "cm=厘米", "mm=毫米"] as string[],
  timeout_ms: 120_000,
  out_dir: join(HERE, "data", "out"),
  out_keep_days: 7,
  out_max_files: 300,
  engine: "local",
  cloud_model: "",
  cloud_path: "/tools/tts",
  cloud_url: "https://api.deepseek.com/v1/tools/tts",
  cloud_key: "",
  cloud_voice: "stella",
  cloud_format: "wav",
  cloud_timeout_ms: 60_000,
  /** 原版 WebUI（9874）也随宿主一起关闭，默认开。 */
  webui_stop_on_exit: true,
  gsv: {
    auto_start: false,
    /** 闲置多少分钟后自动停引擎（0 = 不停）。停了之后下一次要合成会自动再拉起来。 */
    idle_stop_minutes: 15,
    stop_on_exit: true,
    exe: "",
    args: [] as string[],
    cwd: "",
    host: "127.0.0.1",
    port: 9880,
    log: "",
    start_wait_ms: 180_000,
    sidecar_port: 0,
    sidecar_exe: "",
    sidecar_script: "",
  },
};

type GsvConfig = typeof DEFAULTS.gsv;
type Config = Omit<typeof DEFAULTS, "gsv"> & { gsv: GsvConfig };

// 只清本实例自己生成、且没被动过的音频。saveWav 的命名是 13 位时间戳 '-' 4 位 base36 随机 + .wav。
// 归属靠登记表 data/owned.json：saveWav 写完记一条 { name, size, mtime, ino }。清理只动
// 「登记过」且「现在这份文件和登记时一模一样」的文件 ——
//   * 没登记的：可能是用户放的，也可能是另一个实例（共用同一个输出目录）生成的 —— 认不出归属就不碰；
//   * 登记过但对不上的（ino / size / mtime 变了）：同名文件被替换过，不碰。
// 旧文件（0.7.1 之前登记表里只存了名字的）：mtime 与文件名里那串时间戳对得上才升级成带指纹的条目，否则不认。
// 用户放进输出目录的参考音、别的 WAV 一律不碰；ref_audio / voices[].ref_audio 即使认得出也排除。
// 路径或保留策略无效时整轮跳过。
const OWN_WAV = /^\d{13}-[0-9a-z]{4}\.wav$/i;
const OWNED_FILE = join(HERE, "data", "owned.json");
type OwnedEntry = { name: string; size: number; mtime: number; ino: number };
type OwnedMap = Record<string, OwnedEntry[]>;
let ownedCache: OwnedMap | null = null;

function loadOwned(): OwnedMap {
  if (!ownedCache) {
    let raw: any = {};
    try { raw = JSON.parse(readFileSync(OWNED_FILE, "utf8")); } catch { raw = {}; }
    const map: OwnedMap = {};
    if (raw && typeof raw === "object") {
      for (const [dir, list] of Object.entries<any>(raw)) {
        if (!Array.isArray(list)) continue;
        const entries: OwnedEntry[] = [];
        for (const one of list) {
          if (one && typeof one === "object" && typeof one.name === "string") {
            entries.push({ name: String(one.name), size: Number(one.size) || 0, mtime: Number(one.mtime) || 0, ino: Number(one.ino) || 0 });
          } else if (typeof one === "string") {
            // 旧格式（只有名字）：mtime 跟文件名里那串时间戳对得上才认作当时写下的原物，顺便补上指纹
            if (!OWN_WAV.test(one)) continue;
            try {
              const st = statSync(join(dir, one));
              const ts = Number(one.slice(0, 13));
              if (Number.isFinite(ts) && Math.abs(st.mtimeMs - ts) <= 120_000) {
                entries.push({ name: one, size: st.size, mtime: Math.round(st.mtimeMs), ino: st.ino });
              }
            } catch { /* 文件已经不在了 */ }
          }
        }
        map[dir] = entries;
      }
    }
    ownedCache = map;
  }
  return ownedCache;
}
async function saveOwned() {
  try {
    await mkdir(dirname(OWNED_FILE), { recursive: true });
    await writeFile(OWNED_FILE, JSON.stringify(ownedCache ?? {}));
  } catch { /* 清单写不进去只影响下次归属判断，不影响合成 */ }
}
function ownedEntriesFor(dir: string): OwnedEntry[] {
  const map = loadOwned();
  return Array.isArray(map[resolve(dir)]) ? map[resolve(dir)] : [];
}
/** 这个文件是不是「本实例登记过、且没被动过」的原物。 */
function isOwnFile(entry: OwnedEntry, info: { size: number; mtimeMs: number; ino: number }): boolean {
  return entry.ino === info.ino && entry.size === info.size && entry.mtime === Math.round(info.mtimeMs);
}
/** saveWav 写完顺手登记一笔（带文件指纹），以后清理才认得出是自家产物、且没被动过。 */
export async function noteOwned(dir: string, name: string) {
  let info: any;
  try { info = await stat(join(dir, name)); } catch { return; }
  const map = loadOwned();
  const key = resolve(dir);
  const list = Array.isArray(map[key]) ? map[key] : (map[key] = []);
  const entry: OwnedEntry = { name, size: info.size, mtime: Math.round(info.mtimeMs), ino: info.ino };
  const at = list.findIndex((one) => one.name === name);
  if (at >= 0) list[at] = entry;
  else {
    list.push(entry);
    if (list.length > 2000) list.splice(0, list.length - 2000);
  }
  await saveOwned();
}
/** 清掉之后从清单里划掉。 */
async function forgetOwned(dir: string, names: string[]) {
  if (!names.length) return;
  const map = loadOwned();
  const key = resolve(dir);
  const list = map[key];
  if (!Array.isArray(list)) return;
  const gone = new Set(names);
  map[key] = list.filter((one) => !gone.has(one.name));
  await saveOwned();
}

export async function cleanOutput(settings: Partial<Config>, signal: AbortSignal, warn: (message: string) => void) {
  const { out_dir = DEFAULTS.out_dir, out_keep_days = DEFAULTS.out_keep_days,
    out_max_files = DEFAULTS.out_max_files } = settings;
  if (typeof out_dir !== "string" || !out_dir.trim() || !Number.isFinite(out_keep_days)
    || out_keep_days <= 0 || !Number.isSafeInteger(out_max_files) || out_max_files < 1)
    throw new Error("输出目录、保留天数或数量上限无效");
  const root = resolve(out_dir);
  if (dirname(root) === root) throw new Error("不能清理磁盘根目录");
  const cutoff = Date.now() - out_keep_days * 86_400_000;
  const files: { path: string; mtime: number; ino: number }[] = [];
  try {
    if ((await lstat(root)).isSymbolicLink() || !samePath(await realpath(root), root))
      throw new Error("输出目录含路径链接，跳过清理");
  } catch (error: any) {
    if (error?.code === "ENOENT") return 0;
    throw error;
  }
  const keep: string[] = [];
  const keepRef = (value: unknown) => {
    if (typeof value === "string" && value.trim()) keep.push(resolve(value.trim()));
  };
  keepRef((settings as any).ref_audio);
  const voiceList: any[] = Array.isArray((settings as any).voices) ? (settings as any).voices : [];
  for (const one of voiceList) keepRef(one?.ref_audio);
  const isKept = (path: string) => keep.some((one) => samePath(one, path));
  const ownedByName = new Map(ownedEntriesFor(root).map((one) => [one.name, one] as const));
  for (const entry of await readdir(root, { withFileTypes: true })) {
    if (signal.aborted) return 0;
    if (!entry.isFile()) continue;
    const path = resolve(root, entry.name);
    if (dirname(path) !== root || isKept(path)) continue;
    try {
      const info = await lstat(path);
      if (!info.isFile()) continue;
      const ownedEntry = ownedByName.get(entry.name);
      if (!ownedEntry || !isOwnFile(ownedEntry, info)) continue; // 没登记 / 登记过但被动过：不碰
      files.push({ path, mtime: info.mtimeMs, ino: info.ino });
    } catch (error: any) {
      warn(`输出文件检查失败：${entry.name}（${error.message}）`);
    }
  }
  // 按时间升序先处理全部过期文件，再按实际剩余数量淘汰最旧的。
  files.sort((a, b) => a.mtime - b.mtime || a.path.localeCompare(b.path));
  let removed = 0;
  const removedNames: string[] = [];
  let remaining = files.length;
  for (const file of files) {
    if (signal.aborted || (file.mtime >= cutoff && remaining <= out_max_files)) break;
    try {
      const current = await lstat(file.path);
      if (!current.isFile() || current.ino !== file.ino || current.mtimeMs !== file.mtime
        || !samePath(await realpath(file.path), file.path)) continue;
      if (signal.aborted) break;
      await unlink(file.path);
      removed++;
      removedNames.push(basename(file.path));
      remaining--;
    } catch (error: any) {
      if (error.code === "ENOENT") {
        remaining--;
        continue;
      }
      warn(`输出文件删除失败：${basename(file.path)}（${error.message}）`);
    }
  }
  await forgetOwned(root, removedNames);
  return removed;
}
const safe = <A, S>(fn: (args: A, session: S) => Promise<unknown> | unknown) =>
  async (args: A, session: S) => {
    try {
      return await fn(args, session);
    } catch (error: any) {
      return `错误：${error?.message ?? String(error)}`;
    }
  };

/** 装了「耳朵」插件没有：它注册 ear_* 那几个工具。只给页面上「只 F9」那一档做依据。 */
async function hasEar(tools: any): Promise<boolean> {
  try {
    const list = (await tools.list()) as any[];
    return Array.isArray(list) && list.some((one) => String(one?.function?.name ?? one?.name ?? "").startsWith("ear_"));
  } catch {
    return false;
  }
}

function replyJson(res: any, code: number, body: any) {
  const text = JSON.stringify(body);
  res.writeHead(code, { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" });
  res.end(text);
}

/** 正在播的那个 powershell 子进程。PlaySync 会一直阻塞到播完，所以掐它就是掐声音。 */
let CURRENT_PLAY: ChildProcess | null = null;

/** Linux 上的播放器候选：按顺序试，第一个能起的就用。 */
const LINUX_PLAYERS: Array<[string, (file: string) => string[]]> = [
  ["paplay", (file) => [file]],
  ["aplay", (file) => ["-q", file]],
  ["ffplay", (file) => ["-nodisp", "-autoexit", "-loglevel", "error", file]],
  ["mpv", (file) => ["--no-video", "--really-quiet", file]],
];

function playFile(file: string): Promise<void> {
  if (!IS_WIN) {
    return new Promise((resolve, reject) => {
      const tryAt = (i: number): void => {
        if (i >= LINUX_PLAYERS.length) {
          reject(new Error("播放失败：没找到能用的播放器（试过 paplay / aplay / ffplay / mpv）"));
          return;
        }
        const [bin, argv] = LINUX_PLAYERS[i];
        const child = spawn(bin, argv(file), { stdio: "ignore" });
        let settled = false;
        child.once("error", () => {
          if (settled) return;
          settled = true;
          tryAt(i + 1);
        });
        child.once("exit", (code: number | null, signal: string | null) => {
          if (settled) return;
          settled = true;
          if (CURRENT_PLAY === child) CURRENT_PLAY = null;
          if (code === 0 || signal) resolve();
          else reject(new Error(`播放失败：${bin} 退出码 ${code}`));
        });
        CURRENT_PLAY = child;
      };
      tryAt(0);
    });
  }
  return new Promise((resolve, reject) => {
    const child = execFile(
      "powershell.exe",
      ["-NoProfile", "-Command", `(New-Object System.Media.SoundPlayer '${file}').PlaySync()`],
      { windowsHide: true, timeout: 180_000 },
      (error) => {
        if (CURRENT_PLAY === child) CURRENT_PLAY = null;
        if (error) reject(new Error(`播放失败：${error.message}`));
        else resolve();
      },
    );
    CURRENT_PLAY = child;
  });
}

/** 等一个子进程真的退出，超时返回 false。 */
function waitExit(child: ChildProcess, ms: number): Promise<boolean> {
  if (child.exitCode !== null || child.signalCode !== null) return Promise.resolve(true);
  return new Promise((resolve) => {
    const timer = setTimeout(() => resolve(child.exitCode !== null || child.signalCode !== null), ms);
    child.once("exit", () => {
      clearTimeout(timer);
      resolve(true);
    });
  });
}

/**
 * 掐掉正在念的那一句。被终止的播放会让 playFile reject。
 * 先按手里的子进程句柄杀——那是自己 spawn 出来的，不靠 PID 猜；200ms 没退才走 taskkill 兜底，
 * 那条按 PID 打，所以把映像名钉成 powershell.exe，免得打到系统把同一个号发给了别人。
 * 全程异步：原来是 execFileSync，最坏能把事件循环卡住 8 秒。
 */
async function stopPlayback(): Promise<boolean> {
  const child = CURRENT_PLAY;
  CURRENT_PLAY = null;
  if (!child || child.exitCode !== null || child.signalCode !== null) return false;
  try { child.kill(); } catch {}
  if (await waitExit(child, 200)) return true;
  if (!child.pid) return false;
  if (!IS_WIN) {
    try { child.kill("SIGKILL"); } catch {}
    return true;
  }
  // 兜底：连子树一起。实测只调 child.kill() 有时那句 PlaySync 还活着，新的一句上来会两句叠着响。
  await new Promise<void>((resolve) => {
    execFile(
      "taskkill.exe",
      ["/T", "/F", "/PID", String(child.pid), "/FI", "IMAGENAME eq powershell.exe"],
      { windowsHide: true, timeout: 8_000 },
      () => resolve(),
    );
  });
  return true;
}

/** 端口有没有人在听。只看 TCP 连通，不问对方是谁。 */
function portOpen(port: number, host = "127.0.0.1", timeoutMs = 800): Promise<boolean> {
  return new Promise((resolve) => {
    const sock = createConnection({ port, host });
    const done = (v: boolean) => {
      try { sock.destroy(); } catch {}
      resolve(v);
    };
    sock.setTimeout(timeoutMs);
    sock.once("connect", () => done(true));
    sock.once("timeout", () => done(false));
    sock.once("error", () => done(false));
  });
}

/** 按端口找 PID。netstat 是系统自带的，不依赖 PowerShell 编码。 */
function pidByPort(port: number, timeout = 15_000): Promise<number[]> {
  return new Promise((resolve, reject) => {
    if (!IS_WIN) {
      execFile("ss", ["-ltnp"], { timeout }, (err, stdout) => {
        if (err || !stdout.trim()) return reject(new Error(`无法确认端口 ${port} 的监听进程：${err?.message ?? "ss 没有输出"}`));
        const pids = new Set<number>();
        for (const line of stdout.split(/\r?\n/)) {
          const cols = line.trim().split(/\s+/);
          if (cols.length < 5 || cols[0] !== "LISTEN") continue;
          const local = cols[3] ?? "";
          const at = local.lastIndexOf(":");
          if (at < 0 || Number(local.slice(at + 1)) !== port) continue;
          for (const m of line.matchAll(/pid=(\d+)/g)) {
            const pid = Number(m[1]);
            if (Number.isInteger(pid) && pid > 0) pids.add(pid);
          }
        }
        resolve([...pids]);
      });
      return;
    }
    execFile("netstat.exe", ["-ano", "-p", "TCP"], { windowsHide: true, timeout }, (err, stdout) => {
      if (err || !stdout.trim()) return reject(new Error(`无法确认端口 ${port} 的监听进程：${err?.message ?? "netstat 没有输出"}`));
      const pids = new Set<number>();
      for (const line of stdout.split(/\r?\n/)) {
        const cols = line.trim().split(/\s+/);
        if (cols.length < 5) continue;
        if (cols[3] !== "LISTENING") continue;
        const local = cols[1] ?? "";
        if (!local.endsWith(`:${port}`)) continue;
        const pid = Number(cols[4]);
        if (Number.isInteger(pid) && pid > 0) pids.add(pid);
      }
      resolve([...pids]);
    });
  });
}

/** 文本前端（text_sidecar）的位置。引擎自己不会拉它，以前是手动起的，重启就哑。
 *  端口：显式配置 > 引擎参数里 --sidecar 那个 > 9882
 *  程序/脚本：显式配置 > 从 gsv_server.exe 往上找带 python\python.exe 的那层 */
function sidecarPlan(cfg: GsvConfig) {
  const args = Array.isArray(cfg.args) ? cfg.args : [];
  const at = args.indexOf("--sidecar");
  const spec = at >= 0 ? String(args[at + 1] ?? "") : "";
  const fromSpec = Number((spec.split(":").pop() ?? "").trim()) || 0;
  const port = Number(cfg.sidecar_port) || fromSpec || 9882;

  let exe = String(cfg.sidecar_exe ?? "").trim();
  let script = String(cfg.sidecar_script ?? "").trim();
  if (!exe || !script) {
    let dir = cfg.exe ? dirname(cfg.exe) : "";
    for (let i = 0; i < 5 && dir; i += 1) {
      if (IS_WIN) {
        const py = join(dir, "python", "python.exe");
        const sc = join(dir, "frontend", "text_sidecar.py");
        if (existsSync(py) && existsSync(sc)) {
          if (!exe) exe = py;
          if (!script) script = sc;
          break;
        }
      } else {
        const sc = [join(dir, "tools", "text_sidecar.py"), join(dir, "frontend", "text_sidecar.py")].find((p) => existsSync(p)) ?? "";
        if (sc) {
          const py = [join(dir, ".venv-sidecar", "bin", "python"), join(dir, "venv", "bin", "python")].find((p) => existsSync(p)) ?? "python3";
          if (!exe) exe = py;
          if (!script) script = sc;
          break;
        }
      }
      const up = dirname(dir);
      if (up === dir) break;
      dir = up;
    }
  }
  return { port, exe, script };
}

/** text_sidecar 那四个目录变量。引擎包自带那份模型就在 <runtime>/models/frontend 下。
 *  规则两条：调用方显式设过的一律不动；目录（或里面那个标志文件）不在就不设。 */
function modelsDirOfArgs(cfg: GsvConfig): string {
  const a = Array.isArray(cfg.args) ? cfg.args : [];
  for (let i = 0; i < a.length - 1; i += 1) if (a[i] === "--models" && a[i + 1]) return String(a[i + 1]);
  return "";
}

function frontendEnv(script: string, modelsDir = ""): Record<string, string> {
  const out: Record<string, string> = {};
  if (!script) return out;
  const runtime = dirname(dirname(script));           // <runtime>/frontend/text_sidecar.py → <runtime>
  let root = join(runtime, "models", "frontend");
  if (!existsSync(root) && modelsDir) {
    // Linux 源码布局：script 在 <repo>/tools 下，模型在 --models 指的运行时目录里
    const alt = join(modelsDir, "frontend");
    if (existsSync(alt)) root = alt;
  }
  const put = (key: string, path: string, marker?: string) => {
    if (process.env[key]) return;
    if (!existsSync(marker ? join(path, marker) : path)) return;
    out[key] = path;
  };
  put("GSV_G2PW_MODEL", join(root, "g2pw"), "g2pW.onnx");
  put("GSV_BERT_DIR", join(root, "bert_tokenizer"), "vocab.txt");
  put("NLTK_DATA", join(root, "nltk_data"));
  put("GSV_FAST_LANGDETECT", join(root, "fast_langdetect"), "lid.176.bin");
  return out;
}

/** 读 /health。端口没通、对面不是这个服务、回的不是 JSON，一律 null。 */
function readHealth(port: number, host = "127.0.0.1", timeoutMs = 1500): Promise<any | null> {
  return new Promise((resolve) => {
    const req = request({ host, port, path: "/health", method: "GET", timeout: timeoutMs }, (res) => {
      let body = "";
      res.setEncoding("utf8");
      res.on("data", (chunk) => { if (body.length < 8192) body += chunk; });
      res.on("end", () => { try { resolve(JSON.parse(body)); } catch { resolve(null); } });
    });
    req.on("timeout", () => { req.destroy(); resolve(null); });
    req.on("error", () => resolve(null));
    req.end();
  });
}

async function gsvStatus(cfg: GsvConfig) {
  const open = await portOpen(cfg.port, cfg.host);
  const pids = open ? await pidByPort(cfg.port).catch(() => []) : [];
  const plan = sidecarPlan(cfg);
  const sidecarOpen = plan.port ? await portOpen(plan.port, cfg.host) : false;
  const health = sidecarOpen && plan.port ? await readHealth(plan.port, cfg.host) : null;
  return {
    open,
    pids,
    sidecar: {
      port: plan.port,
      open: sidecarOpen,
      configured: Boolean(plan.exe && plan.script),
      ready: health?.ready === true,
      warm_ms: health?.warm_ms ?? null,
    },
  };
}

/** 拉起文本前端。跟引擎是两个进程，各自独立停。 */
async function sidecarStart(cfg: GsvConfig, logger: { info: (m: string) => void; warn: (m: string) => void }) {
  const plan = sidecarPlan(cfg);
  if (await portOpen(plan.port, cfg.host)) return { started: false, reason: "已经在跑了", port: plan.port };
  if (!plan.exe || !plan.script) return { started: false, reason: "找不到文本前端的程序或脚本（设置里「文本前端」那两格）", port: plan.port };

  let handle: any = null;
  if (cfg.log) {
    await mkdir(dirname(cfg.log), { recursive: true }).catch(() => {});
    await writeFile(cfg.log, `[${new Date().toISOString()}] ===== text_sidecar start =====\n`, { flag: "a" }).catch(() => {});
    handle = await open(cfg.log, "a").catch(() => null);
  }
  const env = frontendEnv(plan.script, modelsDirOfArgs(cfg));
  const child = spawn(plan.exe, [plan.script, "--port", String(plan.port)], {
    cwd: dirname(plan.script),
    windowsHide: true,
    detached: true,
    env: { ...process.env, ...env },
    stdio: ["ignore", handle ? handle.fd : "ignore", handle ? handle.fd : "ignore"],
  });
  try {
    await once(child, "spawn");
    child.unref();
  } catch (error) {
    logger.warn(`文本前端启动失败：${error instanceof Error ? error.message : String(error)}`);
    throw error;
  } finally {
    if (handle) await handle.close().catch(() => {});
  }
  const envKeys = Object.keys(env);
  logger.info(`文本前端启动中，端口 ${plan.port}，pid=${child.pid ?? "?"}${envKeys.length ? `，已带 ${envKeys.join("/")}` : ""}`);
  await rememberStart(child, plan.port, plan.exe);
  return { started: true, pid: child.pid ?? null, port: plan.port, env: envKeys };
}

/** 拉起服务。detached，输出追加进日志，不等模型加载完。 */
async function gsvStart(cfg: GsvConfig, logger: { info: (m: string) => void; warn: (m: string) => void }) {
  if (await portOpen(cfg.port, cfg.host)) {
    // 引擎活着、文本前端单独死了的情况：补起来，别当成"什么都不用做"
    const sidecar = await sidecarStart(cfg, logger).catch((error: any) => ({
      started: false,
      reason: String(error?.message ?? error),
      port: 0,
    }));
    return { started: false, reason: "已经在跑了", sidecar };
  }
  if (!cfg.exe) throw new Error("没配引擎可执行文件（设置里「引擎程序」那一格）");

  let handle: any = null;
  if (cfg.log) {
    await mkdir(dirname(cfg.log), { recursive: true }).catch(() => {});
    handle = await open(cfg.log, "a").catch(() => null);
    const stamp = `[${new Date().toISOString()}] ===== whalelife start =====\n`;
    await writeFile(cfg.log, stamp, { flag: "a" }).catch(() => {});
  }

  const child = spawn(cfg.exe, cfg.args, {
    cwd: cfg.cwd || dirname(cfg.exe),
    windowsHide: true,
    detached: true,
    stdio: ["ignore", handle ? handle.fd : "ignore", handle ? handle.fd : "ignore"],
  });
  try {
    await once(child, "spawn");
    child.unref();
  } finally {
    if (handle) await handle.close().catch(() => {});
  }
  logger.info(`GSV 启动中，pid=${child.pid ?? "?"}`);
  await rememberStart(child, cfg.port, cfg.exe);
  const sidecar = await sidecarStart(cfg, logger).catch((error: any) => ({
    started: false,
    reason: String(error?.message ?? error),
    port: 0,
  }));
  return { started: true, pid: child.pid ?? null, sidecar };
}

/** 进程映像名。tasklist 读不到（已经退了、权限不够）就回空串。 */
function imageName(pid: number): Promise<string> {
  return new Promise((resolve) => {
    if (!IS_WIN) {
      readlink(`/proc/${pid}/exe`).then((s) => resolve(basename(s))).catch(() => resolve(""));
      return;
    }
    execFile("tasklist.exe", ["/FI", `PID eq ${pid}`, "/FO", "CSV", "/NH"], { windowsHide: true, timeout: 10_000 }, (err, stdout) => {
      if (err || !stdout) return resolve("");
      const line = stdout.split(/\r?\n/).map((one) => one.trim()).find(Boolean) ?? "";
      const hit = /^"([^"]+)"/.exec(line);
      resolve(hit ? hit[1] : "");
    });
  });
}

/** 进程的可执行文件全路径。读不到（已经退了、权限不够）回空串。 */
function imagePath(pid: number): Promise<string> {
  return new Promise((resolve) => {
    if (!IS_WIN) {
      readlink(`/proc/${pid}/exe`).then((s) => resolve(s.trim())).catch(() => resolve(""));
      return;
    }
    const cmd = `(Get-Process -Id ${pid} -ErrorAction Stop).Path`;
    execFile("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", cmd], { windowsHide: true, timeout: 15_000 }, (err, stdout) => {
      if (err || !stdout) return resolve("");
      resolve(stdout.trim().replace(/^"|"$/g, ""));
    });
  });
}

/** 本实例亲手拉起来过的进程。杀之前先对这份账——光比程序路径，分不开两个共用同一套 runtime 的实例。 */
const START_RECORD = join(HERE, "data", "started.json");
type StartRecord = { pid: number; port: number; exe: string; at: string; started?: string };
let recordError = "";
function processStarted(pid: number): Promise<string> {
  return new Promise((resolve) => {
    if (!IS_WIN) {
      readFile(`/proc/${pid}/stat`, "utf8")
        .then((s) => {
          const rest = s.slice(s.lastIndexOf(")") + 2).split(" ");
          const started = rest[19] ?? "";
          resolve(/^\d+$/.test(started) ? started : "");
        })
        .catch(() => resolve(""));
      return;
    }
    execFile("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command",
      `(Get-Process -Id ${pid} -ErrorAction Stop).StartTime.ToUniversalTime().Ticks.ToString()`],
      { windowsHide: true, timeout: 10_000 }, (err, stdout) => resolve(!err && /^\d+$/.test(stdout.trim()) ? stdout.trim() : ""));
  });
}
let startRecords: StartRecord[] = (() => {
  try {
    const raw = JSON.parse(readFileSync(START_RECORD, "utf8"));
    if (!Array.isArray(raw) || raw.some((one: any) => !Number.isSafeInteger(one?.pid) || one.pid <= 0 ||
      !Number.isInteger(one.port) || one.port < 1 || one.port > 65535 || typeof one.exe !== "string" ||
      (one.started !== undefined && (typeof one.started !== "string" || !/^\d+$/.test(one.started)))))
      throw new Error("启动记录格式无效");
    return raw;
  } catch (error: any) {
    if (error?.code !== "ENOENT") recordError = "启动记录损坏或无法读取，拒绝停止服务";
    return [];
  }
})();

let recordSave = Promise.resolve();
async function saveStartRecords() {
  const snapshot = JSON.stringify(startRecords.slice(-20), null, 2);
  recordSave = recordSave.catch(() => {}).then(async () => {
    if (recordError) throw new Error(recordError);
    await mkdir(dirname(START_RECORD), { recursive: true });
    const temp = START_RECORD + "." + process.pid + ".tmp";
    await writeFile(temp, snapshot, "utf8");
    await rename(temp, START_RECORD);
  });
  await recordSave;
}

/** 记下自己拉起来的那个 pid。 */
async function rememberStart(child: ChildProcess, port: number, exe: string) {
  const pid = child.pid;
  if (!pid) return;
  const started = await processStarted(pid);
  if (!started || child.exitCode !== null || child.signalCode !== null)
    throw new Error(`无法确认新进程 ${pid} 的启动时间或进程已退出，未登记归属`);
  startRecords = startRecords.filter((one) => one.pid !== pid);
  startRecords.push({ pid, port, exe, at: new Date().toISOString(), started });
  await saveStartRecords();
}

/** 自己拉起来的 pid 名单（按端口过滤）。空集合不授予停止其他进程的权限。 */
function ownPids(port?: number) {
  const live = new Set<number>();
  for (const one of startRecords) if (port === undefined || one.port === port) live.add(one.pid);
  return live;
}

async function forgetStart(pids: number[]) {
  if (!pids.length) return;
  const gone = new Set(pids);
  const left = startRecords.filter((one) => !gone.has(one.pid));
  if (left.length === startRecords.length) return;
  startRecords = left;
  await saveStartRecords();
}

function samePath(a: string, b: string) {
  if (!IS_WIN) {
    try { return Boolean(a) && Boolean(b) && realpathSync(a) === realpathSync(b); }
    catch { return Boolean(a) && Boolean(b) && resolve(a) === resolve(b); }
  }
  const n = (one: string) => one.trim().replace(/^"|"$/g, "").replace(/\//g, "\\").toLowerCase();
  return Boolean(a) && Boolean(b) && n(a) === n(b);
}

/** 读某个 PID 的可执行文件全路径。读不到返回空串。 */
function processPath(pid: number): Promise<string> {
  return new Promise((resolve) => {
    if (!IS_WIN) {
      readlink(`/proc/${pid}/exe`).then((s) => resolve(s.trim())).catch(() => resolve(""));
      return;
    }
    execFile("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command",
      `(Get-Process -Id ${pid} -ErrorAction Stop).Path`],
      { windowsHide: true, timeout: 10_000 }, (err, stdout) => resolve(!err && stdout ? stdout.trim().replace(/^"|"$/g, "") : ""));
  });
}

/**
 * 人工确认一个已经在跑的 PID，给它补一条含启动时间的登记。
 * 只补账，不额外授予权限：之后仍然走 killPort 那套「句柄 + 启动时间 + 路径」核对。
 * 路径或端口对不上一律不收（宁可停下不了，也不认错人）。
 */
async function adoptPid(cfg: GsvConfig, pid: number): Promise<string> {
  if (!Number.isSafeInteger(pid) || pid <= 0) return `PID ${pid} 不是有效进程号，没收编`;
  if (startRecords.some((one) => one.pid === pid && one.started)) return "";
  const plan = sidecarPlan(cfg);
  const spots = [{ port: cfg.port, exe: cfg.exe, label: "引擎" }];
  if (plan.port && plan.port !== cfg.port && plan.exe) spots.push({ port: plan.port, exe: plan.exe, label: "文本前端" });
  const wanted = spots.map((one) => one.port).join("/");
  for (const spot of spots) {
    if (!spot.exe) continue;
    if (!(await pidByPort(spot.port)).includes(pid)) continue;
    const real = await processPath(pid);
    if (!samePath(real, spot.exe)) return `PID ${pid} 的程序是 ${real || "(读不到)"}，跟本实例的 ${spot.label} 对不上，没收编`;
    const started = await processStarted(pid);
    if (!started) return `读不到 PID ${pid} 的启动时间，没收编`;
    startRecords = startRecords.filter((one) => one.pid !== pid);
    startRecords.push({ pid, port: spot.port, exe: spot.exe, at: new Date().toISOString(), started });
    await saveStartRecords();
    return `已把人认下的 PID ${pid} 补登记为${spot.label}（端口 ${spot.port}）`;
  }
  return `PID ${pid} 不在 ${wanted} 上监听，不像是本实例的进程，没收编`;
}

/**
 * 按端口杀，但先认人：映像名对不上就不动它（端口被别的程序占着也不能一锅端）。
 * 给了期望路径时再比一次可执行文件全路径——两个实例都是 gsv_server.exe，光看进程名分不出谁是谁。
 * 杀完回查端口，真空了才算停——taskkill 失败不再谎报「已结束」。
 */
async function killPort(port: number, match: ((name: string) => boolean) | null, expectedPath = "", own = new Set<number>()) {
  const pids = await pidByPort(port);
  const refused: { pid: number; name: string; port: number }[] = [];
  const targets: number[] = [];
  // Linux 上 /proc/<pid>/exe 是真实二进制名（venv 的 python 会显示 python3.12），
  // 名字对不上没关系——下面还有 realpath 核对 expectedPath；Windows 那边没有这层才靠名字。
  const wantName = IS_WIN && expectedPath ? basename(expectedPath).toLowerCase() : "";
  for (const pid of pids) {
    const name = await imageName(pid);
    if (!name) {
      refused.push({ pid, name: "(读不到进程名)", port });
      continue;
    }
    if (wantName ? name.toLowerCase() !== wantName : !match || !match(name)) {
      refused.push({ pid, name: wantName ? `${name}，期望 ${basename(expectedPath)}` : name, port });
      continue;
    }
    // 同一台机器上可能还开着别人那份 gsv_server.exe：路径必须对上，读不到也当认不出
    if (!expectedPath) {
      refused.push({ pid, name: `${name}，找不到本实例的程序路径，认不出归属`, port });
      continue;
    }
    const record = startRecords.find((one) => one.pid === pid && one.port === port);
    if (recordError || !own.has(pid) || !record?.started || !samePath(record.exe, expectedPath)) {
      refused.push({ pid, name: recordError || name + "，缺少含启动时间的本实例记录，拒绝按路径猜归属", port });
      continue;
    }
    // Linux 没有 Process 句柄可锁：动手前按 /proc 现读一次，启动时间和可执行文件路径都得跟记录对得上，
    // 否则就是旧记录撞上了复用的 PID——一律拒绝，不动别人的进程。
    if (!IS_WIN) {
      const liveStarted = await processStarted(pid);
      if (!liveStarted || liveStarted !== record.started) {
        refused.push({ pid, name: name + `，启动时间对不上（记录 ${record.started}，实际 ${liveStarted || "读不到"}），拒绝停止`, port });
        continue;
      }
      const livePath = await processPath(pid);
      if (!samePath(livePath, expectedPath)) {
        refused.push({ pid, name: `${name}，程序路径对不上（${livePath || "读不到"}），拒绝停止`, port });
        continue;
      }
    }
    // 固定 Process 句柄后核对身份，通过同一对象结束，避免检查后 taskkill 的 PID 复用窗口。
    const quote = (value: string) => "'" + value.replace(/'/g, "''") + "'";
    const cmd = "$ErrorActionPreference='Stop'; $target=Get-Process -Id " + pid +
      "; $handle=$target.Handle; if ($target.StartTime.ToUniversalTime().Ticks.ToString() -ne " + quote(record.started) +
      " -or $target.Path -ine " + quote(expectedPath) + ") { throw '进程身份不匹配' }; $target.Kill()";
    const killed = await new Promise<boolean>((resolve) => {
      if (!IS_WIN) {
        try { process.kill(pid, "SIGTERM"); resolve(true); } catch { resolve(false); }
        return;
      }
      execFile("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", cmd],
        { windowsHide: true, timeout: 5_000 }, (err) => resolve(!err));
    });
    if (killed) targets.push(pid);
    else refused.push({ pid, name: name + "，身份校验或停止失败", port });
  }
  const deadline = Date.now() + 5000;
  while (targets.length && Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, Math.max(1, Math.min(200, deadline - Date.now()))));
    const remaining = deadline - Date.now();
    if (remaining <= 0) break;
    if (!(await pidByPort(port, remaining)).length) return { stopped: true, pids: targets, refused };
  }
  return { stopped: false, pids: targets, refused };
}

/** 引擎和文本前端都停。两个端口各杀一次，主引擎先走。映像名对不上的拒绝动。 */
async function gsvStop(cfg: GsvConfig, trust: number[] = []) {
  const adopted: string[] = [];
  for (const pid of trust) {
    const one = await adoptPid(cfg, pid);
    if (one) adopted.push(one);
  }
  const plan = sidecarPlan(cfg);
  const want = cfg.exe ? basename(cfg.exe).toLowerCase() : "";
  const main = await killPort(cfg.port, want ? (name) => name.toLowerCase() === want : null, cfg.exe, ownPids(cfg.port));
  const side = !plan.port || plan.port === cfg.port
    ? { stopped: false, pids: [] as number[], refused: [] as any[] }
    : plan.exe
      ? await killPort(plan.port, (name) => /^python/i.test(name), plan.exe, ownPids(plan.port))
      : { stopped: false, pids: [] as number[], refused: [] as any[] };
  await forgetStart([...(main.stopped ? main.pids : []), ...(side.stopped ? side.pids : [])]);
  return {
    stopped: main.stopped || side.stopped,
    adopted,
    pids: [...main.pids, ...side.pids],
    refused: [...main.refused, ...side.refused],
    sidecarStopped: side.stopped,
    sidecarPids: side.pids,
    sidecarSkipped: plan.port && plan.port !== cfg.port && !plan.exe
      ? `文本前端的程序路径推不出来（引擎程序那一格可能填错了），端口 ${plan.port} 上的进程没动`
      : "",
  };
}

/** 停服务的回执：杀掉的、被拒绝的都写出来，不把「没动」说成「已结束」。 */
function stopMessage(r: { stopped: boolean; adopted?: string[]; pids: number[]; refused: { pid: number; name: string; port: number }[]; sidecarSkipped?: string }, cfg: GsvConfig) {
  const parts: string[] = [];
  for (const one of r.adopted ?? []) parts.push(one);
  if (r.sidecarSkipped) parts.push(r.sidecarSkipped);
  if (r.pids.length) parts.push(`已尝试结束 PID ${r.pids.join(", ")}。${r.stopped ? "至少一个目标端口已确认释放" : "未能确认目标端口已释放，进程可能已退出"}`);
  for (const one of r.refused) parts.push(`端口 ${one.port} 上的 PID ${one.pid} 没动：${one.name}`);
  if (!parts.length) {
    const ports = [...new Set([cfg.port, sidecarPlan(cfg).port])];
    return `端口 ${ports.join("、")} 未发现监听进程，没什么可停的`;
  }
  return parts.join("；");
}

/** 等引擎真就绪：看 /health 报的 ready，不是端口通了就算。超时返回当时的状态。 */
async function waitSidecar(cfg: GsvConfig, ms: number) {
  const plan = sidecarPlan(cfg);
  if (!plan.port) return { port: 0, health: null as any, ready: false, configured: false };
  const deadline = Date.now() + ms;
  let health: any = null;
  do {
    health = await readHealth(plan.port, cfg.host).catch(() => null);
    if (health?.ready) return { port: plan.port, health, ready: true, configured: true };
    await new Promise((r) => setTimeout(r, 1000));
  } while (Date.now() < deadline);
  return { port: plan.port, health, ready: false, configured: true };
}

async function waitEngine(cfg: GsvConfig, ms: number) {
  const deadline = Date.now() + ms;
  let portUp = false;
  let health: any = null;
  while (true) {
    health = await readHealth(cfg.port, cfg.host);
    if (health && (health.engine === "ready" || health.ready === true)) return { ready: true, portUp: true, health };
    if (!portUp) portUp = await portOpen(cfg.port, cfg.host);
    if (Date.now() >= deadline) return { ready: false, portUp, health };
    await new Promise((r) => setTimeout(r, 1500));
  }
}

/** 支持 ${ENV:NAME} 形式的引用，凭据本身不必写进任何配置文件 */
function expand(value: unknown): string {
  const raw = typeof value === "string" ? value.trim() : "";
  const hit = /^\$\{ENV:([A-Za-z_][A-Za-z0-9_]*)\}$/.exec(raw);
  return hit ? String(process.env[hit[1]] ?? "").trim() : raw;
}

export async function apply(ctx: Context) {
  let cfg: Config = { ...DEFAULTS } as Config;
  let g: GsvConfig = DEFAULTS.gsv;
  let busy = false;
  /** 合成缓存：key → wav 路径。同文本同参数直接复用，不重调引擎。 */
  const synthCache = new Map<string, string>();
  /** 最近一次真用到引擎的时间；闲置自动停靠它判断。 */
  let lastEngineUse = Date.now();
  /** 正在合成中的请求数（调音台也走这条路）——有合成在跑就不许自动停引擎。 */
  let activeSynth = 0;
  /** 按需拉起引擎中：并发请求等同一个启动，不重复 spawn。 */
  let engineStarting = false;
  // 队列项带语速和音色：排队的那句不该被按默认参数重念一遍。
  const queue: { text: string; speed?: number; voice?: string }[] = [];
  /** 每次「掐断」加一。合成/播放的循环带着本轮号，号一变就知道自己该收手了。 */
  let gen = 0;
  const CANCELLED = "念话被打断";

  // 清理参数存坏了（0、负数、非数字）就落回默认值，不让整轮清理停摆。
  function cleanLimit(value: any, fallback: number, max: number): number {
    const n = typeof value === "number" ? value : (typeof value === "string" && value.trim() !== "" ? Number(value) : NaN);
    return Number.isFinite(n) && n >= 1 ? Math.min(max, Math.round(n)) : fallback;
  }
  function cleanTailSilence(value: any): number {
    const n = typeof value === "number" ? value : (typeof value === "string" && value.trim() !== "" ? Number(value) : NaN);
    return Number.isFinite(n) && n >= 0 ? Math.min(2000, Math.round(n)) : DEFAULTS.tail_silence_ms;
  }
  /** speak 每段字数：50–600；坏值回落 180。 */
  function cleanSpeakPartChars(value: any): number {
    const n = typeof value === "number" ? value : (typeof value === "string" && value.trim() !== "" ? Number(value) : NaN);
    return Number.isFinite(n) && n >= 1 ? Math.min(600, Math.max(50, Math.round(n))) : DEFAULTS.speak_part_chars;
  }
  /** fragment_interval：空/坏值都算「没设」，返回 null 不传给引擎。 */
  function cleanFragmentInterval(value: any): number | null {
    const n = typeof value === "number" ? value : (typeof value === "string" && value.trim() !== "" ? Number(value) : NaN);
    return Number.isFinite(n) && n >= 0 ? Math.round(Math.min(3, n) * 100) / 100 : null;
  }
  async function readSettings() {
    const saved = await ctx.config.read<any>("config.json");
    if (!saved || typeof saved !== "object" || Array.isArray(saved)) throw new Error("嗓子配置读取失败");
    // 宿主也会把读取失败表示为 {}。仅在空快照时区分首次使用、空对象和读坏的配置。
    if (!Object.keys(saved).length) {
      try {
        const raw = JSON.parse(readFileSync(join(HERE, "data", "config.json"), "utf8"));
        if (!raw || typeof raw !== "object" || Array.isArray(raw) || Object.keys(raw).length)
          throw new Error("配置快照不一致");
      } catch (error: any) {
        if (error?.code !== "ENOENT") throw new Error("嗓子配置读取失败，请检查配置后重试");
      }
    }
    const out: any = { ...saved };
    out.out_keep_days = cleanLimit(out.out_keep_days, DEFAULTS.out_keep_days, 365);
    out.out_max_files = cleanLimit(out.out_max_files, DEFAULTS.out_max_files, 200000);
    out.tail_silence_ms = cleanTailSilence(out.tail_silence_ms);
    out.fragment_interval = cleanFragmentInterval(out.fragment_interval);
    out.speak_part_chars = cleanSpeakPartChars(out.speak_part_chars);
    return out;
  }

  async function reload() {
    const flat = await readSettings();
    cfg = {
      ...DEFAULTS,
      ...flat,
      gsv: { ...DEFAULTS.gsv, ...((flat.gsv as Partial<GsvConfig>) ?? {}) },
    };
    cfg.voice_policy = normalizeVoicePolicy((cfg as any).voice_policy);
    cfg.pronounce_keep = normalizeKeep((cfg as any).pronounce_keep);
    cfg.pronounce_cn = normalizeKeep((cfg as any).pronounce_cn);
    g = cfg.gsv;
    return cfg;
  }
  const initial = await reload().catch(error => {
    ctx.logger.warn(`嗓子暂未载入配置：${error.message}`);
    return null;
  });

  ctx.effect(() => {
    let running = false;
    let interval: ReturnType<typeof setInterval> | undefined;
    const sweep = async () => {
      if (running || ctx.signal.aborted) return;
      running = true;
      try {
        const settings = await readSettings();
        if (ctx.signal.aborted) return;
        const count = await cleanOutput(settings, ctx.signal, message => ctx.logger.warn(message));
        if (count) ctx.logger.info(`嗓子输出目录已清理 ${count} 个 WAV 文件`);
      } catch (error: any) {
        ctx.logger.warn(`嗓子输出目录清理失败：${error.message}`);
      } finally {
        running = false;
      }
    };
    const first = setTimeout(() => {
      if (ctx.signal.aborted) return;
      void sweep();
      interval = setInterval(sweep, 6 * 60 * 60 * 1000);
      interval.unref();
    }, 60_000);
    first.unref();
    return () => {
      clearTimeout(first);
      if (interval) clearInterval(interval);
    };
  });

  // 闲置自动停：引擎常驻约 3 GB 内存，闲久了自动关掉；下一次要合成时 ensureEngine 会再拉起来。
  // 只管「本地引擎 + 本实例启动的那个」；正在念/正在合成/正在拉起时不动手。0 = 不停。
  ctx.effect(() => {
    let stopping = false; // 上一次停引擎还没收尾就不再进一轮
    let idleRetryAt = 0;   // 这一轮没停成（例如端口上是别人的进程）就隔 5 分钟再试，别每分钟重复折腾
    const timer = setInterval(async () => {
      if (stopping) return;
      try {
        if (ctx.signal.aborted) return;
        const minutes = Number(g.idle_stop_minutes ?? 0);
        if (!(minutes > 0)) return;
        if (busy || queue.length || activeSynth > 0 || engineStarting) return;
        if (!engineIsLocal()) return;
        const target = engineTarget(cfg);
        if (!target.managed) return;
        if (Date.now() - lastEngineUse < minutes * 60_000) return;
        // 引擎不在听了不一定就没事——它崩了/被外面停了时文本前端可能还挂着（几百 MB）。
        // 原来这里直接 return，sidecar 就成了没人收的孤儿；现在只要有一个还在听就一起停。
        const scPlan = sidecarPlan(g);
        const engineOpen = await portOpen(target.port, target.host);
        const sideOpen = scPlan.port && scPlan.port !== g.port ? await portOpen(scPlan.port, g.host) : false;
        if (!engineOpen && !sideOpen) { idleRetryAt = 0; return; }
        if (Date.now() < idleRetryAt) return;
        stopping = true;
        try {
          ctx.logger?.info?.(engineOpen
            ? `嗓子引擎闲置超过 ${minutes} 分钟，自动停机`
            : `嗓子引擎已不在（${target.host}:${target.port}），但文本前端还在（端口 ${scPlan.port}），闲置收掉`);
          const r = await gsvStop(g);
          referSync = { ok: false, at: 0, key: "", error: "空闲自动停引擎后需重新同步默认音色" };
          if (!r.stopped) {
            idleRetryAt = Date.now() + 5 * 60_000;
            ctx.logger?.warn?.(`嗓子闲置停引擎没停成：${JSON.stringify(r.refused ?? [])}（5 分钟后再试）`);
          }
        } finally {
          stopping = false;
        }
      } catch (error: any) {
        ctx.logger?.warn?.(`嗓子闲置停引擎失败：${error?.message ?? error}`);
      }
    }, 60_000);
    timer.unref?.();
    return () => clearInterval(timer);
  });

  /** 白名单归一：数组或逗号/空白分隔的字符串都认，去空去重、截断。 */
  function normalizeKeep(raw: unknown): string[] {
    const list = Array.isArray(raw) ? raw : typeof raw === "string" ? raw.split(/[,，;；\s]+/) : [];
    const out: string[] = [];
    for (const one of list) {
      const word = String(one ?? "").trim();
      if (!word || out.includes(word)) continue;
      out.push(word.slice(0, 24));
      if (out.length >= 40) break;
    }
    return out;
  }

  /** 占一个新代际号，同时掐掉旧的：取号是同步的，掐是异步的。
   *  取号必须排在 await 之前——两条并发的请求要是等 cancelSpeech 加完号才去读 gen，
   *  会读到同一个号，两边的检查一起放行，结果是两句一起响。 */
  function beginSpeech(): { mine: number; halted: Promise<void> } {
    const mine = ++gen;
    queue.length = 0;
    return { mine, halted: stopPlayback().then(() => undefined, () => undefined) };
  }

  /** 掐掉正在念的和排队的。gen 加一，正在跑的那轮合成/播放循环到下一个 await 点就知道收手。
   *  返回的 promise 等到播放子进程真的没了才落定——要接着开新的一句，就得等它。 */
  function cancelSpeech(): Promise<void> {
    gen += 1;
    queue.length = 0;
    return stopPlayback().then(() => undefined, () => undefined);
  }

  /** 等当前持有者收手，同时让更新的请求淘汰正在等待的请求。 */
  async function waitIdle(mine: number, ms = 4000) {
    const deadline = Date.now() + ms;
    while (busy && mine === gen && Date.now() < deadline) await new Promise((r) => setTimeout(r, 50));
  }

  function pump() {
    if (busy) return;
    busy = true;
    void (async () => {
      try {
        while (queue.length) {
          const next = queue.shift() as { text: string; speed?: number; voice?: string };
          try {
            await speakText(next.text, next.speed, next.voice);
          } catch (error: any) {
            const msg = String(error?.message ?? error);
            if (msg === CANCELLED) ctx.logger?.info?.("嗓子：这一段被新的一句顶掉了");
            else ctx.logger?.warn?.(`嗓子自动念失败：${msg}`);
          }
        }
      } finally {
        busy = false;
      }
    })();
  }

  /**
   * 一段的第一行是不是列表项。原来那版要求标记后面必须跟空白或结尾，
   * 于是「1、改代码」这种中文顿号直接接字的写法漏判了——整条清单被当成正文念。
   */
  const LIST_LINE = /^(?:[-*+•·](?:\s|$)|\d{1,2}[.)](?:\s|$)|\d{1,2}、(?![ \t]*\d))/;
  const RULE_LINE = /^(?:(?:-\s*){3,}|(?:\*\s*){3,}|(?:_\s*){3,})$/;
  const LIST_INDENT = /^(?: {2}|\t)/;

  /**
   * 取回复的开头一段。空行分段，跳过只有代码/表格的块；开头是清单就跳过清单、念清单后面那段正文。
   * 原先是只取第一个非空块——可它常常只是一句引子（「两件事都查了：」），听起来像半截被截断。
   * 现在接着往后拼，凑够一句完整的话（或有 12 字以上并落到句末）才停，最长 80 字。取不到返回空串。
   */
  function leadParagraph(input: string): string {
    const budget = Math.min(Math.max(20, Number(cfg.max_chars) || 110), 80);
    // 句末判定：中文句末标点，或英文句号（字母数字后那个点）。行尾的引号、括号不算句末，剥掉再看。
    const TAIL = /[」』”’）)\]】》]+$/;
    const isEnd = (s: string) => {
      const t = s.trim().replace(TAIL, "");
      return /[。！？!?…]$/.test(t) || /[A-Za-z0-9)]\.$/.test(t);
    };
    // 第一段本身就超预算时：截到预算内最后一个句末；找不到句末退到最后一个逗号，再不行硬截。
    const clipLead = (text: string): string => {
      const head = text.slice(0, budget);
      for (let i = head.length - 1; i > budget * 0.4; i -= 1) {
        if (/[。！？!?…]/.test(head[i])) return head.slice(0, i + 1);
      }
      for (let i = head.length - 1; i > budget * 0.4; i -= 1) {
        if (/[，,、；;：:]/.test(head[i])) return head.slice(0, i);
      }
      const space = head.lastIndexOf(" ");
      if (space > budget * 0.4) return head.slice(0, space);
      return head.replace(TAIL, "");
    };
    let out = "";
    let inList = false;
    for (const block of String(input ?? "").split(/\n\s*\n/)) {
      const lines = block.split(/\r?\n/);
      const first = lines.find((line) => line.trim() && !RULE_LINE.test(line.trim()));
      if (first === undefined) {
        inList = false;
        continue;
      }
      // 整块都是标题行（「## 小标题」那种）：标题不念，往后找正文。
      if (lines.every((line) => !line.trim() || /^#{1,6}\s/.test(line.trim()))) {
        inList = false;
        continue;
      }
      inList = inList && LIST_INDENT.test(first);
      let inBody = false;
      const body = lines.filter((line) => {
        const trimmed = line.trim();
        if (RULE_LINE.test(trimmed)) return false;
        if (inBody) return true;
        if (LIST_LINE.test(trimmed)) {
          inList = true;
          return false;
        }
        if (inList && LIST_INDENT.test(line)) return false;
        inList = false;
        inBody = true;
        return true;
      }).join("\n");
      const clean = forSpeech(body, cfg.pronounce_keep, cfg.pronounce_cn).trim();
      if (!clean) continue;
      const meat = clean.replace(/代码略|表格略/g, "").replace(/[\s\p{P}\p{S}]/gu, "");
      if (meat.length < 2) continue;
      let piece = clean;
      let clipped = false;
      if (!out && piece.length > budget) {
        piece = clipLead(piece);
        clipped = true;
      }
      if (out && out.length + 1 + piece.length > budget) break;
      const sep = out ? (isEnd(out) || /[，,、；;：:]$/.test(out) ? "" : "，") : "";
      out = out ? out + sep + piece : piece;
      if (out.length >= budget || clipped) break;
      if (out.length >= 12 && isEnd(piece)) break;
    }
    return out.replace(/[，,、；;：:]+$/, "");
  }

  function enqueue(text: string, speed?: number, voice?: string) {
    if (cfg.interrupt_reading && (busy || queue.length)) {
      // 勾了「新的顶掉旧的」：掐掉正在念的，排队的也一起清，然后只念这一句。
      // 这里不等它落定——pump 起来还要先合成（几百毫秒），等合成完那个播放进程早没了。
      void cancelSpeech();
    }
    enqueuePending(text, speed, voice);
  }

  /** 已处理过打断的请求直接入队，保留原来的代际号与待播队列。 */
  function enqueuePending(text: string, speed?: number, voice?: string) {
    if (queue.length >= 2) queue.shift();
    queue.push({ text, speed, voice });
    pump();
  }

  /** 引擎是不是「本地那种」：选 local，或者选了宿主里嗓子自己那条 tts 模型（插件调用协议）。 */
  function engineIsLocal(source = cfg): boolean {
    const e = String(source.engine ?? "local").trim();
    if (!e || e === "local") return true;
    return e === "tts:" + SELF_TTS_ID;
  }

  /** 选了宿主里「嗓子自己那条」模型时：先向宿主核实它还活着（删了/停用了会抛），并跟随它的地址。
   *  返回 null = engine 就是 local，独立本地运行，不看宿主模型。 */
  function selfModelBase(source: Config): string | null {
    const e = String(source.engine ?? "local").trim();
    if (e !== "tts:" + SELF_TTS_ID) return null;
    const link = ctx.models.connection(SELF_TTS_ID);
    if (link.type !== "tts") throw new Error(`模型配置「${link.name}」不是文字转语音类型`);
    const proto = String(link.protocol ?? "");
    if (proto !== "voice-gsv") throw new Error(`引擎选的是嗓子自己那条模型，但它的协议是 ${proto || "空"}`);
    const base = String(link.base_url ?? "").trim().replace(/\/+$/, "");
    if (!base) throw new Error("嗓子模型没有配置合成地址");
    const url = new URL(base);
    if (!/^https?:\/\//i.test(base) || url.username || url.password || url.search || url.hash)
      throw new Error("嗓子模型地址需要可拼接接口路径的 HTTP 或 HTTPS 地址");
    return base;
  }

  /** 本地合成基地址：选宿主模型就用它的 base_url，否则用 cfg.url。 */
  function localBase(source: Config): string {
    return selfModelBase(source) ?? String(source.url || "").replace(/\/+$/, "");
  }

  // 模型地址用于请求和探测。进程的启动参数、PID 归属仍由本机配置决定。
  function engineTarget(source: Config) {
    const g = source.gsv;
    const bound = selfModelBase(source);
    if (!bound) return { host: g.host, port: g.port, base: String(source.url || "").replace(/\/+$/, ""), managed: true, launch: g };
    const url = new URL(bound);
    const host = url.hostname.replace(/^\[|\]$/g, "");
    const port = Number(url.port || (url.protocol === "https:" ? 443 : 80));
    return { host, port, base: bound, managed: host === g.host && port === g.port, launch: g };
  }

  async function engineStatus(source: Config) {
    const target = engineTarget(source);
    const { host, port } = target;
    if (target.managed) return { ...await gsvStatus(target.launch), host, port, base: target.base };
    return { host, port, open: await portOpen(port, host), pids: [], sidecar: null, base: target.base };
  }

  async function startEngine(target: ReturnType<typeof engineTarget>) {
    const g = target.launch;
    if (!target.managed) {
      if (await portOpen(target.port, target.host))
        return { started: false as const, reason: `绑定引擎已在运行（${target.host}:${target.port}）` };
      throw new Error(`绑定地址 ${target.host}:${target.port} 与本机启动配置 ${g.host}:${g.port} 不一致，未启动本机进程`);
    }
    const r = await gsvStart(g, { info: (m) => ctx.logger.info(m), warn: (m) => ctx.logger.warn(m) });
    // 刚拉起来（或本来就开着）的引擎从这一刻起算闲置，别让旧的时间戳马上把它停掉。
    lastEngineUse = Date.now();
    return r;
  }

  /** 本地引擎不在时：开了「闲置自动停」就按需拉起来并等端口通；没开则什么都不做，调用方照旧报没在跑。 */
  async function ensureEngine(source: Config) {
    const target = engineTarget(source);
    if (!target.managed) return;
    if (await portOpen(target.port, target.host)) return;
    if (!(Number(source.gsv.idle_stop_minutes) > 0)) return;
    const waitMs = Number(source.gsv.start_wait_ms) || 180_000;
    if (engineStarting) {
      const deadline = Date.now() + waitMs;
      while (engineStarting && Date.now() < deadline) await new Promise((r) => setTimeout(r, 500));
      return;
    }
    engineStarting = true;
    try {
      ctx.logger?.info?.("嗓子引擎不在（闲置停过），按需拉起…");
      await startEngine(target);
      const deadline = Date.now() + waitMs;
      while (Date.now() < deadline && !ctx.signal.aborted) {
        if (await portOpen(target.port, target.host)) {
          ctx.logger?.info?.("嗓子引擎已就绪");
          return;
        }
        await new Promise((r) => setTimeout(r, 1500));
      }
      throw new Error(`按需拉起嗓子引擎超时（${waitMs} ms 内 ${target.port} 端口没通），看日志：${source.gsv.log || ""}`);
    } finally {
      engineStarting = false;
    }
  }

  /** 合成缓存的键：文本 + 音色（参考音那几样）+ 语速 + 步数 + 语种 + 引擎地址。任一不同就不算同一句。 */
  function cacheKeyFor(source: Config, base: string | undefined, text: string, speed: number | undefined, voiceName: string | undefined): string {
    if (!base || source.synth_cache === false) return "";
    const picked = resolveVoice(source, voiceName);
    return JSON.stringify([
      base, text, Number(speed ?? source.speed), picked.ref_audio, picked.prompt_text, picked.prompt_lang,
      source.text_lang, String(source.voice ?? ""), Number(source.sample_steps) || 0,
      cleanFragmentInterval(source.fragment_interval),
    ]);
  }
  function cacheStore(key: string, file: string) {
    if (!key) return;
    synthCache.delete(key);
    synthCache.set(key, file);
    while (synthCache.size > 300) synthCache.delete(synthCache.keys().next().value as string);
  }

  /** 云端合成要的三样：地址、key、音色。配了 tts 模型就用模型配置，否则用本插件自己填的。 */
  function cloudTarget(cfg: Config) {
    const engine = String(cfg.engine ?? "local").trim();
    const id = engine.startsWith("tts:")
      ? engine.slice(4).trim()
      : String(cfg.cloud_model ?? "").trim();
    if (id) {
      const link = ctx.models.connection(id);
      if (link.type !== "tts") throw new Error(`模型配置「${link.name}」不是文字转语音类型`);
      if (link.protocol !== "openai-compatible") throw new Error(`「${link.name}」的协议是 ${link.protocol}，嗓子云端只认 OpenAI 兼容的 /tools/tts`);
      const key = expand(link.api_key);
      if (!key) throw new Error(`模型配置「${link.name}」里没有可用的 key`);
      return {
        url: joinUrl(link.base_url, String(cfg.cloud_path || "/tools/tts")),
        key,
        voice: String(cfg.cloud_voice || "stella"),
        where: `模型配置「${link.name}」`,
      };
    }
    // 只用本插件自己填的凭据。宿主主配置里的 key 属于那个 provider，
    // 不该被拿来打插件自设的地址——要复用宿主的模型凭据，请在引擎里选一个 tts 模型。
    const key = expand(cfg.cloud_key);
    if (!key) {
      throw new Error("没填云端 Key。要复用宿主里的模型凭据，请在「引擎」里选一个 tts 模型；用自定义地址就得自己填 Key");
    }
    return {
      url: String(cfg.cloud_url || "https://api.deepseek.com/v1/tools/tts"),
      key,
      voice: String(cfg.cloud_voice || "stella"),
      where: "本插件自己填的地址",
    };
  }

  async function synthCloud(cfg: Config, text: string) {
    const target = cloudTarget(cfg);
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), Number(cfg.cloud_timeout_ms) || 60_000);
    try {
      const res = await fetch(target.url, {
        method: "POST",
        headers: { Authorization: "Bearer " + target.key, "Content-Type": "application/json" },
        body: JSON.stringify({
          text,
          voice_id: target.voice,
          format: String(cfg.cloud_format || "wav"),
          filter_markdown: true,
        }),
        signal: controller.signal,
      });
      if (!res.ok) {
        const detail = await res.text().catch(() => "");
        throw new Error(`云端合成失败 HTTP ${res.status}：${detail.slice(0, 160)}`);
      }
      const raw = Buffer.from(await res.arrayBuffer());
      if (raw.length < 1000) throw new Error("云端返回的音频太小，可能合成失败");
      return fixWavHeader(raw);
    } catch (error: any) {
      if (controller.signal.aborted) throw new Error("云端合成超时");
      if (typeof error?.message === "string" && error.message.startsWith("云端")) throw error;
      throw new Error(`连不上云端合成（${target.url}）：${error?.message ?? error}`);
    } finally {
      clearTimeout(timer);
    }
  }

  /** 音色条目的键：有情绪就是「名字@情绪」，没情绪就是名字本身。 */
  /** 情绪 → 采样参数预设：挂在 voices 条目上的可选参数。念这个情绪时自动带上；调用方显式传的仍优先。 */
  const TONE_PARAM_SPEC: [string, number, number, boolean][] = [
    ["speed", 0.5, 2, false],
    ["sample_steps", 0, 32, true],
    ["temperature", 0, 2, false],
    ["top_p", 0, 1, false],
    ["top_k", 0, 200, true],
    ["cfg_rate", 0, 3, false],
    ["repetition_penalty", 0, 5, false],
  ];
  function toneParams(raw: any): Record<string, number> {
    const out: Record<string, number> = {};
    if (!raw || typeof raw !== "object") return out;
    for (const [key, min, max, int] of TONE_PARAM_SPEC) {
      const v = raw[key];
      if (v === undefined || v === null || v === "") continue;
      const n = Number(v);
      if (!Number.isFinite(n)) continue;
      const c = Math.min(max, Math.max(min, n));
      out[key] = int ? Math.round(c) : Math.round(c * 100) / 100;
    }
    return out;
  }
  function voiceKey(one: any): string {
    const name = String(one?.name || "").trim();
    const tone = String(one?.tone || "").trim();
    return tone ? `${name}@${tone}` : name;
  }

  /** 在音色库里按键找：先精确认键；没带「@」时按名字找（优先没情绪的，其次第一条有情绪的）。
   *  「名字@auto」/「名字@random」= 不锁定具体情绪，按名字找、回落本色。 */
  function findVoice(list: any[], want: string): any {
    const key = String(want || "").trim().replace(/@(semi[+_-]?auto|auto|random|semi)$/i, "");
    if (!key) return undefined;
    const usable = (Array.isArray(list) ? list : []).filter((one) => one && String(one.ref_audio || ""));
    const exact = usable.find((one) => voiceKey(one) === key);
    if (exact) return exact;
    if (key.indexOf("@") >= 0) {
      const { base, tone } = splitVoiceWant(key);
      return tone ? matchingTone(usable, base, tone) : undefined;
    }
    const same = usable.filter((one) => String(one.name || "").trim() === key);
    return same.find((one) => !String(one.tone || "").trim()) || same[0];
  }

  /** 按名字取一套参考音；没配名字或名字对不上，就退回顶层那对 ref_audio / prompt_text。 */
  function resolveVoice(source: any, want?: string) {
    const list: any[] = Array.isArray(source?.voices) ? source.voices : [];
    const name = String(want ?? source?.voice_name ?? "").trim();
    const hit = name ? findVoice(list, name) : undefined;
    if (hit && String(hit.ref_audio || "")) {
      return {
        name: voiceKey(hit),
        ref_audio: String(hit.ref_audio),
        prompt_text: String(hit.prompt_text ?? ""),
        prompt_lang: String(hit.prompt_lang || source?.prompt_lang || "zh"),
        params: toneParams(hit.params),
      };
    }
    // 显式点名某个音色但库里没有 → 报错，别静默用别的嗓子
    const asked = String(want ?? "").trim();
    if (asked) {
      const names = list.map((one) => voiceKey(one)).filter(Boolean);
      throw new Error(`没有这个音色：${asked}。现有音色：${names.length ? names.join("、") : "（空）"}`);
    }
    return {
      name: "",
      ref_audio: String(source?.ref_audio || ""),
      prompt_text: String(source?.prompt_text || ""),
      prompt_lang: String(source?.prompt_lang || "zh"),
      params: {} as Record<string, number>,
    };
  }

  /** 情绪选择：档位直接写在 voice_name / 调用方传的 voice 里，没有单独的情绪模式开关。
   *  嗓子引擎没有 emotion 参数，情绪全靠参考音带：库里每个「名字@情绪」条目各配一段带那种口气的参考音。
   *  规则（手动永远优先）：
   *  - ① 明确写「名字@情绪」→ 照它来。
   *  - ② 「名字@auto」→ 对话模型按文字挑；挑不到 / 答「无」/ 失败 → 本色。
   *  - ③ 「名字@random」→ 从该音色已有情绪里随机抽一条（避开上一次用过的）。
   *  - ④ 只写「名字」（不带 @）→ 本色。
   *  - 该音色一条情绪都没存过 → 本色。 */
  const toneCache = new Map<string, string>();
  /** 每个音色上一次用的情绪：随机时先避开它，别连着几轮同一个调。 */
  const lastTonePick = new Map<string, string>();
  function splitVoiceWant(name: string): { base: string; tone: string } {
    const s = String(name || "").trim();
    const at = s.indexOf("@");
    return at > 0 ? { base: s.slice(0, at), tone: s.slice(at + 1) } : { base: s, tone: "" };
  }
  /** 情绪档位关键字：auto（模型挑）、semi（词表）、semi_auto（先词表后模型）、random（随机）。勘 2026-12-20 */
  function normToneMode(raw: string): string {
    const s = String(raw || "").trim().toLowerCase().replace(/[\s+_-]/g, "");
    if (s === "semiauto") return "semi_auto";
    if (s === "auto" || s === "random" || s === "semi") return s;
    return "";
  }
  function tonesOfBase(list: any[], base: string): string[] {
    const seen: string[] = [];
    for (const one of Array.isArray(list) ? list : []) {
      if (String(one?.name || "").trim() !== base) continue;
      const t = String(one?.tone || "").trim();
      if (t && !normToneMode(t) && seen.indexOf(t) < 0) seen.push(t);
    }
    return seen;
  }
  /** 明显带情绪的句子不走模型：省时间也省一次调用。只有该音色真有这条情绪时才用。
   *  词表来自配置 semi_words（每行「情绪: 词, 词」），空 = 用内置那份 SEMI_WORDS_DEFAULT。勘 2026-12-20 */
  function parseSemiWords(raw: any): [string, string[]][] {
    const src = String(raw ?? "").trim() || SEMI_WORDS_DEFAULT;
    const out: [string, string[]][] = [];
    for (const line of src.split(/\r?\n/)) {
      const m = line.match(/^\s*([^:：]+)[:：](.*)$/);
      if (!m) continue;
      const tone = m[1].trim();
      const words = m[2].split(/[,，、;；\s]+/).map((w) => w.trim()).filter(Boolean);
      if (tone && words.length) out.push([tone, words]);
    }
    return out;
  }
  function quickTone(text: string, tones: string[], rawWords?: any): string {
    const t = String(text || "");
    if (!t) return "";
    const lower = t.toLowerCase();
    for (const [tone, words] of parseSemiWords(rawWords)) {
      const actual = tones.includes(tone) ? tone : tones.find(t => t.toLowerCase() === tone.toLowerCase());
      if (!actual) continue;
      if (words.some(w => lower.includes(w.toLowerCase()))) return actual;
    }
    return "";
  }
  /** 把「情绪」页可编辑的提示词填成真文本：{{tones}} / {{tone}} / {{hint}} 逐个换掉；
   *  带 tones 的模板里没写 {{tones}} 就在末尾补一份清单，免得模型不知道能挑哪些。 */
  function fillTonePrompt(tpl: any, fallback: string, vars: Record<string, string>): string {
    const raw = String(tpl ?? "").trim();
    const base = raw || fallback;
    let out = base;
    for (const k of Object.keys(vars)) out = out.split("{{" + k + "}}").join(vars[k] ?? "");
    if (vars.tones !== undefined && base.indexOf("{{tones}}") < 0) out += "\n可选情绪只有这些：" + vars.tones + "。";
    return out;
  }
  /** 让对话模型挑情绪。返回：情绪词（挑到了）/ ""（模型说「无」，想用本色）/ null（没给出决定：没模型、失败、回复空）。 */
  async function pickToneByModel(cfg: Config, base: string, tones: string[], text: string): Promise<string | null> {
    const promptNow = fillTonePrompt(cfg.tone_prompt, TONE_PROMPT_DEFAULT, { tones: tones.join("、") });
    const sig = [String(cfg.tone_model || ""), base, tones.join(","), promptNow, text].join("|");
    const hit = toneCache.get(sig);
    if (hit !== undefined) return hit;
    try {
      const choices = (ctx.models?.list?.("chat") ?? []).filter((one: any) => one && one.callable !== false);
      const wanted = String(cfg.tone_model || "").trim();
      const matched = wanted
        ? choices.find((one: any) => one.id === wanted || one.model === wanted || one.name === wanted)
        : undefined;
      if (wanted && !matched) {
        ctx.logger?.warn?.(`嗓子：设置的挑情绪模型「${wanted}」不在可用对话模型里，这一句改用第一个可用的（${choices[0]?.id ?? "无"}）`);
      }
      const pick = matched ?? choices[0];
      if (!pick) {
        ctx.logger?.warn?.("嗓子：没有可用的对话模型，这一句按本色念");
        return null;
      }
      const controller = new AbortController();
      const rawTimeout = Number(cfg.tone_timeout_ms);
      const toneTimeout = Number.isFinite(rawTimeout) && rawTimeout > 0
        ? Math.min(30000, Math.max(200, Math.round(rawTimeout)))
        : 8000;
      const timer = setTimeout(() => controller.abort(), toneTimeout);
      let reply: any;
      try {
        reply = await ctx.llm.chat({
          model: pick.id,
          max_tokens: 256,
          signal: controller.signal,
          messages: [
            { role: "system", content: promptNow },
            { role: "user", content: String(text).slice(0, 300) },
          ],
        } as any);
      } finally {
        clearTimeout(timer);
      }
      const raw = String(reply?.text ?? "").trim().replace(/[「」『』"'“”‘’\s。.,，!！?？]/g, "");
      if (!raw) return null;
      if (raw === "无") {
        if (toneCache.size >= 200) toneCache.clear();
        toneCache.set(sig, "");
        return "";
      }
      const chosen = tones.find((t) => t === raw) || tones.find((t) => raw.indexOf(t) >= 0) || "";
      if (toneCache.size >= 200) toneCache.clear();
      toneCache.set(sig, chosen);
      return chosen;
    } catch (error: any) {
      ctx.logger?.warn?.(`嗓子：模型挑情绪失败，这一句按本色念（${error?.message ?? error}）`);
      return null;
    }
  }
  /** 一句多情绪：让对话模型按段给情绪，返回与 parts 等长的情绪词数组（空串 = 本色）；给不出就 null。 */
  async function pickTonesByModelSegments(cfg: Config, base: string, tones: string[], parts: string[]): Promise<string[] | null> {
    try {
      const choices = (ctx.models?.list?.("chat") ?? []).filter((one: any) => one && one.callable !== false);
      const wanted = String(cfg.tone_model || "").trim();
      const matched = wanted ? choices.find((one: any) => one.id === wanted || one.model === wanted || one.name === wanted) : undefined;
      const pick = matched ?? choices[0];
      if (!pick) return null;
      const rawTimeout = Number(cfg.tone_timeout_ms);
      const toneTimeout = Number.isFinite(rawTimeout) && rawTimeout > 0 ? Math.min(30000, Math.max(200, Math.round(rawTimeout))) : 8000;
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), toneTimeout);
      let reply: any;
      try {
        reply = await ctx.llm.chat({
          model: pick.id,
          max_tokens: 800,
          signal: controller.signal,
          messages: [
            { role: "system", content: fillTonePrompt(cfg.tone_prompt_segments, TONE_PROMPT_SEGMENTS_DEFAULT, { tones: tones.join("、") }) },
            { role: "user", content: JSON.stringify(parts.map((s, i) => (i + 1) + ". " + s)) },
          ],
        } as any);
      } finally {
        clearTimeout(timer);
      }
      const raw = String(reply?.text ?? "").trim();
      const start = raw.indexOf("[");
      const end = raw.lastIndexOf("]");
      if (start < 0 || end <= start) {
        ctx.logger?.warn?.("嗓子：分段挑情绪没拿到 JSON 数组", { reply: raw.slice(0, 200) });
        return null;
      }
      let arr: any;
      try { arr = JSON.parse(raw.slice(start, end + 1)); } catch {
        ctx.logger?.warn?.("嗓子：分段挑情绪 JSON 解析失败", { reply: raw.slice(start, start + 200) });
        return null;
      }
      if (!Array.isArray(arr) || arr.length !== parts.length) {
        ctx.logger?.warn?.("嗓子：分段挑情绪条数对不上", { want: parts.length, got: Array.isArray(arr) ? arr.length : -1 });
        return null;
      }
      ctx.logger?.info?.("嗓子：分段挑情绪", { parts: parts.length, picked: arr });
      return arr.map((one) => {
        const s = String(one ?? "").trim().replace(/[「」『』"'\s。.,，!！?？]/g, "");
        if (!s || s === "无") return "";
        return tones.find((t) => t === s) || tones.find((t) => s.indexOf(t) >= 0) || "";
      });
    } catch (error: any) {
      ctx.logger?.warn?.(`嗓子：分段挑情绪失败，这一句按单一情绪念（${error?.message ?? error}）`);
      return null;
    }
  }
  /** 这一次念，实际用哪个 voice 名（可能带 @情绪）。见上面「情绪选择」的说明。 */
  async function resolveTone(cfg: Config, text: string, voiceName?: string): Promise<string | undefined> {
    const want = String(voiceName ?? "").trim();
    const effective = want || String(cfg.voice_name || "").trim();
    const parts = splitVoiceWant(effective);
    const tone = parts.tone.toLowerCase();
    // ① 明确写了一个情绪（不是 auto / random / semi / semi_auto）→ 照它来：手动永远优先
    if (parts.tone && !normToneMode(tone)) {
      if (parts.base) lastTonePick.set(parts.base, parts.tone);
      return effective || voiceName;
    }
    if (!parts.base) return voiceName;
    const list: any[] = Array.isArray(cfg.voices) ? cfg.voices : [];
    const tones = tonesOfBase(list, parts.base);
    if (!tones.length) return parts.base;
    const mode = normToneMode(tone);
    // ② semi → 只按识别词快筛；命中就用，没命中 → 本色（不调模型、不随机）
    if (mode === "semi") {
      const quick = quickTone(text, tones, (cfg as any).semi_words);
      if (quick) { lastTonePick.set(parts.base, quick); return `${parts.base}@${quick}`; }
      return parts.base;
    }
    // ③ semi_auto → 先按识别词快筛；没命中再让对话模型挑；挑不到 / 失败 → 本色。勘 2026-12-20
    if (mode === "semi_auto") {
      const quick = quickTone(text, tones, (cfg as any).semi_words);
      if (quick) { lastTonePick.set(parts.base, quick); return `${parts.base}@${quick}`; }
      const picked = await pickToneByModel(cfg, parts.base, tones, text);
      if (picked) { lastTonePick.set(parts.base, picked); return `${parts.base}@${picked}`; }
      return parts.base;
    }
    // ④ auto → 只让对话模型挑（不过词表）；挑到就用，答「无」/ 无模型 / 失败 → 本色
    if (mode === "auto") {
      const picked = await pickToneByModel(cfg, parts.base, tones, text);
      if (picked) { lastTonePick.set(parts.base, picked); return `${parts.base}@${picked}`; }
      return parts.base;
    }
    // ③ random → 从该音色已有情绪里随机抽一条（避开上一次用过的）
    if (tone === "random") {
      const lastPick = lastTonePick.get(parts.base);
      const pool = tones.length > 1 && lastPick ? tones.filter((t) => t !== lastPick) : tones;
      const chosen = pool[Math.floor(Math.random() * pool.length)] || tones[0];
      lastTonePick.set(parts.base, chosen);
      return `${parts.base}@${chosen}`;
    }
    // ④ 没有 @（本色）→ 本色
    return parts.base;
  }

  // ── 自动造情绪：找素材 → 临时配置试合成 → 成功后入库 ──
  // 素材库：<tone_source_dir>/<音色>/list.txt，每行 wav路径|角色|语言|文本。勘 2026-12-18
  const toneEnsureTried = new Map<string, { at: number; reason: string; coolMs: number }>();
  const TONE_ENSURE_COOL_MS = 6 * 3600 * 1000;      // 素材/模型层面没结果：重试也一样，锁 6 小时
  const TONE_ENSURE_COOL_TEMP_MS = 5 * 60 * 1000;   // 临时故障（模型超时、试合成失败）：只锁 5 分钟
  /** 等新情绪最多多久：超时先按本色念，后台接着造，造好下句直接命中。 */
  const TONE_ENSURE_WAIT_MS = 1500;
  /** 正在后台造的情绪：key → 那次 ensureTone 的 promise。已有在造的不再干等。 */
  const toneEnsurePending = new Map<string, Promise<any>>();
  /** 新造情绪的账本 data/tone-ensure-log.json（最近 200 条）；试音样本在 data/tone-samples/（留最近 100 个）。 */
  const TONE_LOG_FILE = join(HERE, "data", "tone-ensure-log.json");
  const TONE_SAMPLE_DIR = join(HERE, "data", "tone-samples");
  const TONE_LOG_MAX = 200;
  const TONE_SAMPLE_MAX = 100;
  const TONE_COOL_FILE = join(HERE, "data", "tone-ensure-cool.json");
  const toneKey = (base: string, tone: string) => base + "@" + tone.toLowerCase();
  async function readToneJson(file: string): Promise<any[]> {
    try {
      const rows = JSON.parse(await readFile(file, "utf8"));
      if (Array.isArray(rows)) return rows;
      throw new Error("不是数组");
    } catch (error: any) {
      if (file === TONE_LOG_FILE && error?.code && error.code !== "ENOENT") throw error;
      if (error?.code !== "ENOENT") ctx.logger.warn(`读取 ${basename(file)} 失败：${error.message}`);
      return [];
    }
  }
  async function writeToneJson(file: string, rows: any[]) {
    await mkdir(dirname(file), { recursive: true });
    const tmp = file + ".tmp";
    await writeFile(tmp, JSON.stringify(rows, null, 2), "utf8");
    await rename(tmp, file);
  }
  // 造情绪串行，冷却只在失败时落盘。坏记录不阻塞其余情绪，写不下仍用内存。
  const coolReady = readToneJson(TONE_COOL_FILE).then((rows) => {
    for (const row of rows) {
      if (typeof row?.key !== "string" || typeof row.reason !== "string" || !row.reason ||
          !Number.isSafeInteger(row.at) || ![TONE_ENSURE_COOL_MS, TONE_ENSURE_COOL_TEMP_MS].includes(row.coolMs)) continue;
      const age = Date.now() - row.at;
      if (age < 0 || age >= row.coolMs) continue;
      toneEnsureTried.set(row.key, { at: row.at, reason: row.reason, coolMs: row.coolMs });
    }
  });
  async function saveToneCool() {
    for (const [key, tried] of toneEnsureTried) {
      if (Date.now() - tried.at >= tried.coolMs) toneEnsureTried.delete(key);
    }
    await writeToneJson(TONE_COOL_FILE, Array.from(toneEnsureTried, ([key, value]) => ({ key, ...value })))
      .catch(error => ctx.logger.warn(`冷却只在内存生效：${error.message}`));
  }
  let toneLogChain: Promise<void> = Promise.resolve();
  function editToneLog(edit: (rows: any[]) => boolean | Promise<boolean>): Promise<void> {
    const run = toneLogChain.then(async () => {
      const rows = await readToneJson(TONE_LOG_FILE);
      if (await edit(rows)) await writeToneJson(TONE_LOG_FILE, rows.slice(-TONE_LOG_MAX));
    });
    toneLogChain = run.catch(error => ctx.logger.warn(`新情绪账本写入失败：${error.message}`));
    return run;
  }
  function appendToneLog(entry: Record<string, any>): Promise<void> {
    return editToneLog(rows => { rows.push({ reviewed: false, ...entry }); return true; }).catch(() => {});
  }
  function validSampleName(name: string) {
    return /^\d+_[A-Za-z0-9\u4e00-\u9fff_-]{1,60}_tone_[A-Za-z0-9\u4e00-\u9fff_-]{1,16}\.wav$/i.test(name);
  }
  async function checkToneDir(dir: string) {
    const actual = await realpath(dir);
    if ((await lstat(dir)).isSymbolicLink() || !(IS_WIN ? samePath(actual, resolve(dir)) : actual === resolve(dir))) {
      throw new Error("情绪目录含路径链接");
    }
  }
  /** 时间戳是生成时间。占用时留到下次重试，继续清理下一个最旧的文件。 */
  async function saveToneSample(base: string, tone: string, buf: Buffer, kind?: string): Promise<string> {
    const file = join(TONE_SAMPLE_DIR, String(Date.now()) + (kind ? "_" + kind : "") + "_" + base + "_tone_" + tone + ".wav");
    try {
      await mkdir(TONE_SAMPLE_DIR, { recursive: true });
      await checkToneDir(TONE_SAMPLE_DIR);
      await writeFile(file, buf, { flag: "wx" });
    } catch (error: any) { ctx.logger.warn(`试音样本未保存：${error.message}`); return ""; }
    try {
      const all = (await readdir(TONE_SAMPLE_DIR)).filter(validSampleName)
        .sort((a, b) => parseInt(a, 10) - parseInt(b, 10));
      let excess = all.length - TONE_SAMPLE_MAX;
      for (const old of all) {
        if (excess <= 0) break;
        if (old === basename(file)) continue;
        try { await unlink(join(TONE_SAMPLE_DIR, old)); excess--; }
        catch (error: any) { if (error.code === "ENOENT") excess--; else ctx.logger.warn(`试音样本暂时删不了：${error.message}`); }
      }
    } catch (error: any) { ctx.logger.warn(`试音样本清理失败：${error.message}`); }
    return file;
  }
  /** 新造的情绪真念出来了：把实际合成并应用的那句存成试听样本，替掉「这是新情绪试音」的短试音。只换第一次。勘 2026-12-21 */
  async function noteToneApplied(voiceName: string | undefined, text: string, file: string): Promise<void> {
    const at = String(voiceName ?? "").lastIndexOf("@");
    if (at <= 0) return;
    const base = String(voiceName).slice(0, at);
    const tone = String(voiceName).slice(at + 1);
    if (!base || !tone) return;
    const rows = await readToneJson(TONE_LOG_FILE);
    // 只认这个情绪最新的一条成功记录；它已经换过样本就不再动（别落到更旧的、已撤掉的条目上）。勘 2026-12-22
    const hit = [...rows].reverse().find(e => e?.ok === true && e?.base === base && e?.tone === tone);
    if (!hit || hit.applied === true) return;
    let buf: Buffer;
    try { buf = await readFile(file); } catch { return; }
    if (buf.length <= 44) return;
    const sample = await saveToneSample(base, tone, buf, "applied");
    if (!sample) return;
    const name = basename(sample);
    const old = String(hit.sample ?? "");
    const key = Number(hit.at) || 0;
    let set = false;
    try {
      await editToneLog(arr => {
        const target = arr.find(e => e?.ok === true && e?.base === base && e?.tone === tone && (Number(e?.at) || 0) === key);
        if (!target || target.applied === true) return false;
        target.sample = name;
        target.sampleBytes = buf.length;
        target.applied = true;
        target.appliedAt = Date.now();
        target.appliedText = String(text || "").slice(0, 120);
        set = true;
        return true;
      });
    } catch (error) {
      await unlink(sample).catch(() => {});   // 账本没写进去，样本也别留
      throw error;
    }
    if (!set) { await unlink(sample).catch(() => {}); return; }
    // 旧的试音样本没人再指了才删
    if (old && old !== name && validSampleName(old)) {
      const now = await readToneJson(TONE_LOG_FILE);
      if (!now.some(e => String(e?.sample ?? "") === old)) {
        try { await unlink(join(TONE_SAMPLE_DIR, old)); } catch (error: any) { if (error.code !== "ENOENT") ctx.logger.warn(`旧试音样本未删除：${error.message}`); }
      }
    }
  }
  /** 检索词：整个词 + 中文两字片段（英文词至少 3 个字母）。 */
  function toneKeywords(tone: string, hint: string): string[] {
    const out: string[] = [];
    const push = (w: string) => { const s = String(w || "").trim(); if (s.length >= 2 && out.indexOf(s) < 0) out.push(s); };
    for (const word of `${tone} ${hint}`.split(/[^A-Za-z0-9\u4e00-\u9fff]+/)) {
      if (!word) continue;
      if (/^[A-Za-z0-9]+$/.test(word)) { if (word.length >= 3) push(word.toLowerCase()); continue; }
      if (word.length <= 4) push(word);
      for (let i = 0; i + 2 <= word.length; i += 1) push(word.slice(i, i + 2));
    }
    return out;
  }
  /** 收录时给「semi 情绪识别词」留的候选：情绪词本身 + hint 里 2–6 字的短词。不自动写进表，等人在记录板点「写入识别词」。勘 2026-12-21 */
  function toneKwCandidates(tone: string, hint: string): string[] {
    const out: string[] = [tone];
    const push = (w: string) => { if (w.length >= 2 && w.length <= 12 && !out.includes(w)) out.push(w); };
    for (const chunk of String(hint || "").split(/[^A-Za-z0-9\u4e00-\u9fff]+/)) {
      if (chunk.length >= 2 && chunk.length <= 6) push(chunk);
      else if (chunk.length > 6) { for (let i = 0; i + 2 <= chunk.length; i += 1) push(chunk.slice(i, i + 2)); }
    }
    return out.slice(0, 10);
  }
  /** 只读 wav 头算时长（读 64KB 解析 fmt/data 块）。比 inspectWav 快得多——素材库有 1300 多条，整份全量读会把插件心跳卡死。 */
  function wavSecondsFast(file: string): number {
    try {
      const fd = openSync(file, "r");
      try {
        const head = Buffer.alloc(64 * 1024);
        const n = readSync(fd, head, 0, head.length, 0);
        if (n < 44) return 0;
        if (head.toString("ascii", 0, 4) !== "RIFF" || head.toString("ascii", 8, 12) !== "WAVE") return 0;
        let at = 12; let rate = 0; let bits = 16; let ch = 1; let dataSize = 0;
        while (at + 8 <= n) {
          const id = head.toString("ascii", at, at + 4);
          const size = head.readUInt32LE(at + 4);
          at += 8;
          if (id === "fmt " && at + 16 <= n) {
            ch = head.readUInt16LE(at + 2);
            rate = head.readUInt32LE(at + 4);
            bits = head.readUInt16LE(at + 14);
          } else if (id === "data") { dataSize = size; break; }
          at += size + (size % 2);
        }
        if (!rate || !dataSize) return 0;
        return dataSize / (rate * Math.max(1, ch) * Math.max(1, bits / 8));
      } finally { closeSync(fd); }
    } catch { return 0; }
  }
  /** 素材库里这条音色的候选行（wav 在、文本 4–30 字）——时长等选出来再量，别在这 1300 条上全读。 */
  function readToneSource(dir: string, base: string): { path: string; text: string; lang: string }[] {
    const file = join(dir, base, "list.txt");
    if (!existsSync(file)) return [];
    const out: { path: string; text: string; lang: string }[] = [];
    for (const line of readFileSync(file, "utf8").split(/\r?\n/)) {
      const parts = line.split("|");
      if (parts.length < 4) continue;
      const wav = parts[0].trim();
      const text = parts[parts.length - 1].trim();
      if (!wav || !existsSync(wav)) continue;
      if (text.length < 4 || text.length > 30) continue;
      const langRaw = String(parts[2] || "").trim().toUpperCase();
      const lang = langRaw === "EN" ? "en" : langRaw === "JA" || langRaw === "JP" ? "ja" : "zh";
      out.push({ path: wav, text, lang });
    }
    return out;
  }
  // 部分模型不理会 abort，必须同时结束等待，避免堵住整条 ensure 队列。
  async function toneChat(cfgNow: Config, system: string, user: string, maxTokens: number, ms: number) {
    const choices = (ctx.models?.list?.("chat") ?? []).filter((one: any) => one && one.callable !== false);
    const wanted = String(cfgNow.tone_model || "").trim();
    const pick = choices.find((one: any) => wanted && [one.id, one.model, one.name].includes(wanted)) ?? choices[0];
    if (!pick) throw new Error("没有可用的对话模型");
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const timeout = new Promise<never>((_, reject) => {
        timer = setTimeout(() => { reject(new Error(`模型超时（${ms / 1000} 秒）`)); controller.abort(); }, ms);
      });
      const reply: any = await Promise.race([timeout, ctx.llm.chat({
        model: pick.id, max_tokens: maxTokens, signal: controller.signal,
        messages: [{ role: "system", content: system }, { role: "user", content: user }],
      } as any)]);
      if (typeof reply?.text !== "string" || !reply.text.trim()) throw new Error("模型返回空内容");
      return reply.text.trim() as string;
    } finally { clearTimeout(timer); }
  }
  /** 保留模型的一基编号，0 明确表示没有合适的素材。 */
  async function pickToneSourceByModel(cfgNow: Config, tone: string, hint: string, pool: { text: string }[]): Promise<number> {
    const lines = pool.slice(0, 400).map((one, i) => `${i + 1}. ${one.text}`).join("\n");
    const system = fillTonePrompt(cfgNow.tone_prompt_source, TONE_PROMPT_SOURCE_DEFAULT, { tone, hint: hint ? `（${hint}）` : "" });
    const answer = await toneChat(cfgNow, system, lines, 256, 20000);
    if (!/^\d+$/.test(answer) || Number(answer) > Math.min(400, pool.length)) throw new Error("模型返回的素材编号无效");
    return Number(answer);
  }
  /** 新造情绪的识别词候选交给对话模型筛：只在候选里删/并，不增补，情绪词本身永远留。
   *  返回 null = 没拿到可用结果（无模型 / 超时 / 答得不像），调用方退回未滤的切片并标 kwFiltered=false。勘 2026-12-21 */
  async function filterToneKwByModel(cfgNow: Config, tone: string, hint: string, cands: string[]): Promise<string[] | null> {
    try {
      const answer = await toneChat(cfgNow,
        "给语音情绪筛识别词。只保留候选中能代表这个情绪的词，情绪名本身必留。只输出一行，最多 5 个，逗号分隔，不许改字或解释。",
        `情绪：${tone}${hint ? `（提示：${hint}）` : ""}\n候选：${cands.join("、")}`, 160, 12000);
      const kept = answer.split(/[,，、]/).map(w => w.trim());
      if (/[\r\n]/.test(answer) || kept.length > 5 || !kept.includes(tone) || kept.some(w => !cands.includes(w))) return null;
      return [...new Set([tone, ...kept])];
    } catch { return null; }
  }
  /** 造情绪串行，试合成期间允许设置页保存。 */
  let ensureToneChain: Promise<any> = Promise.resolve();
  /** 改 config.json 的写入口（造情绪入库 / 失败回滚 / 设置页 /save）都从这里排队走。
   *  原先各自「读一份 → 改 → 整份写回」，两边撞上时后写的会把先写的改动盖掉。只串本进程。 */
  let configWriteChain: Promise<any> = Promise.resolve();
  function withConfigWrite<T>(fn: () => Promise<T>): Promise<T> {
    const run = configWriteChain.then(fn, fn);
    configWriteChain = run.catch(() => null);
    return run;
  }
  function matchingTone(list: any[], base: string, tone: string) {
    const matches = list.filter(v => String(v?.name ?? "").trim() === base && String(v?.tone ?? "").trim().toLowerCase() === tone.toLowerCase());
    return matches.find(v => String(v.tone).trim() === tone) ?? matches[0];
  }
  function ensureOff(key: string) {
    return `「音色」页的「自动合成新情绪」没勾，不现造 ${key}；先勾上，或在「音色」页手动存一条`;
  }
  function usesRef(raw: any, path: string) {
    const refs = [raw.ref_audio, ...(Array.isArray(raw.voices) ? raw.voices.map((v: any) => v?.ref_audio) : [])];
    return refs.some(ref => typeof ref === "string" && ref.trim() && samePath(resolve(ref.trim()), resolve(path)));
  }
  function cachedToneFailure(key: string) {
    const tried = toneEnsureTried.get(key);
    if (!tried) return;
    const left = tried.coolMs - (Date.now() - tried.at);
    if (left > 0) return { ok: false, reason: `${tried.reason}（冷却中，约 ${Math.ceil(left / 1000)} 秒后再试）`, cached: true };
    toneEnsureTried.delete(key);
  }
  let toneGateVersion = 0;
  function ensureTone(baseIn: string, toneIn: string, hintIn?: string): Promise<any> {
    const version = toneGateVersion;
    const run = ensureToneChain.then(() => ensureToneInner(baseIn, toneIn, hintIn, version));
    ensureToneChain = run.catch(() => null);
    return run;
  }
  async function ensureToneInner(baseIn: string, toneIn: string, hintIn: string | undefined, version: number): Promise<any> {
    const startedAt = Date.now();
    const base = String(baseIn || "").trim();
    const tone = String(toneIn || "").trim();
    const hint = String(hintIn ?? "").trim().slice(0, 200);
    if (!base || !tone) return { ok: false, reason: "缺音色名或情绪名" };
    if (normToneMode(tone)) return { ok: false, reason: `${tone} 不是情绪名` };
    // 超长直接拒：以前先 slice(0,16) 再校验，点名超过 16 字的会被静默截成另一个名字去造
    if (tone.length > 16) return { ok: false, reason: `情绪名太长（${tone.length} 个字，最多 16 个）` };
    // 两个名字都会被拼进参考音的文件名/目录：只许中文、字母、数字、_、-，挡掉 ../ 之类穿出目录
    if (!/^[A-Za-z0-9\u4e00-\u9fff_-]{1,16}$/.test(tone) || !/^[A-Za-z0-9\u4e00-\u9fff_-]{1,40}$/.test(base)) {
      return { ok: false, reason: "音色名或情绪名里有不支持的字符（只许中文、字母、数字、_ 与 -）" };
    }
    const key = toneKey(base, tone);
    const voice = `${base}@${tone}`;
    await coolReady;
    const fail = async (reason: string, coolMs = TONE_ENSURE_COOL_MS) => {
      if (version !== toneGateVersion) return { ok: false, reason: ensureOff(voice) };
      const cached = cachedToneFailure(key);
      if (cached) return cached;
      const at = Date.now();
      toneEnsureTried.set(key, { at, reason, coolMs });
      await Promise.all([saveToneCool(), appendToneLog({ at, base, tone, ok: false, reason, ms: at - startedAt, coolMs })]);
      return { ok: false, reason };
    };
    // 排队、等模型和试音期间都可能关开关、换引擎、删底色或手工补上同名项。
    function stopReason(settings: Config) {
      const list = Array.isArray(settings.voices) ? settings.voices : [];
      const hit = matchingTone(list, base, tone);
      if (hit) return hit.ref_audio ? { ok: true, existed: true, voice: voiceKey(hit) } : { ok: false, reason: `${voice} 没配参考音频` };
      if (settings.auto_ensure_tone !== true || version !== toneGateVersion) return { ok: false, reason: ensureOff(voice) };
      if (!list.some(v => String(v?.name ?? "").trim() === base && v?.ref_audio)) {
        return { ok: false, reason: `库里没有音色「${base}」，先在「音色」页给它存一条参考音` };
      }
      if (!engineIsLocal(settings)) return { ok: false, reason: "当前合成走云端引擎，新情绪的参考音用不上，不现造" };
    }
    let dest = "";
    let stage = "读取配置";
    try {
      const now = await reload();
      const stop = stopReason(now);
      if (stop) return stop;
      const cached = cachedToneFailure(key);
      if (cached) return cached;
      stage = "读取素材";
      const sourceDir = String(now.tone_source_dir || DEFAULTS.tone_source_dir);
      const src = readToneSource(sourceDir, base);
      if (!src.length) return fail(`素材库里没有「${base}」的可选素材（${join(sourceDir, base, "list.txt")}）`);

      stage = "挑选素材";
      // ① 关键词命中：先按命中词数排序，在前 60 条里挑时长合适的。
      const kws = toneKeywords(tone, hint);
      const hits = src.filter((one) => kws.some((k) => one.text.toLowerCase().indexOf(k) >= 0));
      let chosen: { path: string; text: string; seconds: number; lang?: string } | null = null;
      let how = "";
      if (hits.length) {
        // 命中的词越多越像；同分取更长的。只碰上一两个虚词（「有点」）的那种不算数，交给模型挑。
        const scored = hits.slice(0, 400).map((one) => {
          const t = one.text.toLowerCase();
          let score = 0;
          for (const k of kws) if (t.indexOf(k) >= 0) score += 1;
          return { ...one, score };
        }).sort((a, b) => b.score - a.score);
        if ((scored[0]?.score ?? 0) < 2) {
          const n = await pickToneSourceByModel(now, tone, hint, hits);
          if (!n) return fail(`素材库里没找到像「${tone}」的台词`);
          const one = hits[n - 1];
          const secs = wavSecondsFast(one.path);
          if (secs >= 2 && secs <= 12) { chosen = { ...one, seconds: secs }; how = "模型挑(命中)"; }
        } else {
          // 先取命中词最多的那档，再在同分里挑时长合适的（之前只按 score 排序、却取了前 60 里最长的，等于分高的会被长的挤掉）。勘 2026-12-22
          const topScore = scored[0].score;
          for (const one of scored.slice(0, 60)) {
            if (one.score < topScore) continue;
            const secs = wavSecondsFast(one.path);
            if (secs < 2 || secs > 12) continue;
            if (!chosen || secs > chosen.seconds) chosen = { ...one, seconds: secs };
          }
          if (chosen) how = "关键词";
        }
      }
      // ② 没有可用的关键词命中时，从全库选。
      if (!chosen) {
        const stop = stopReason(await reload());
        if (stop) return stop;
        const n = await pickToneSourceByModel(now, tone, hint, src);
        if (!n) return fail(`素材库里没找到像「${tone}」的台词`);
        const one = src[n - 1];
        const secs = wavSecondsFast(one.path);
        if (secs < 2 || secs > 12) return fail(`模型挑的素材时长 ${secs.toFixed(1)} 秒，不在 2–12 秒`);
        chosen = { ...one, seconds: secs };
        how = "模型挑";
      }

      // ③ 独占创建本轮参考音。试音只给这一调用传临时配置，不暴露给 speak 和设置页。
      stage = "准备参考音";
      const again = await reload();
      const beforeTrial = stopReason(again);
      if (beforeTrial) return beforeTrial;
      const refsDir = allowDirs(again.gsv)[0];
      if (!refsDir) return fail("启动参数里没有 --allow-path，参考音放不进引擎能读的目录", TONE_ENSURE_COOL_TEMP_MS);
      const destDir = join(refsDir, "cand");
      await mkdir(destDir, { recursive: true });
      await checkToneDir(destDir);
      const audio = await readFile(chosen.path);
      for (let i = 1; i <= 30; i++) {
        const file = join(destDir, `${base}_tone_${tone}${i === 1 ? "" : "_" + i}.wav`);
        if (usesRef(again, file)) continue;
        const handle = await open(file, "wx").catch(error => {
          if (error.code === "EEXIST") return null;
          throw error;
        });
        if (!handle) continue;
        dest = file;
        try { await handle.writeFile(audio); } finally { await handle.close(); }
        break;
      }
      if (!dest) throw new Error("参考音文件名已占满");
      const entry = { name: base, tone, ref_audio: dest, prompt_text: chosen.text, prompt_lang: String(chosen.lang || "zh") };
      stage = "试合成";
      if (version !== toneGateVersion) return { ok: false, reason: ensureOff(voice) };
      const target = engineTarget(again);
      await ensureEngine(again);
      const beforeSynth = stopReason(await reload());
      if (beforeSynth) return beforeSynth;
      const trial = { ...again, voices: [...again.voices, entry] };
      const buf = await synthWithTailCheck(trial, target.base, "这是新情绪的试音，用这个语气多说两句，听听是不是这个味道。", undefined, voice);
      if (!buf || buf.length <= 44) throw new Error("试合成没有拿到 wav");
      const afterTrial = stopReason(await reload());
      if (afterTrial) return afterTrial;
      const kwRaw = toneKwCandidates(tone, hint);
      const kwPicked = kwRaw.length > 1 ? await filterToneKwByModel(again, tone, hint, kwRaw) : null;
      const kwFilter = kwRaw.length <= 1 ? "skipped" : (kwPicked ? "model" : "failed");

      // ④ 只在最终写入时占用配置队列，同名撤掉也必须等成功记录落盘。
      stage = "新情绪入库";
      return await withConfigWrite(async () => {
        const raw = await readSettings();
        const latest = { ...DEFAULTS, ...raw, gsv: { ...DEFAULTS.gsv, ...raw.gsv } };
        const stop = stopReason(latest);
        if (stop) return stop;
        if (allowDirs(latest.gsv)[0] !== refsDir) throw new Error("参考音目录已更改");
        await ctx.config.save("config.json", { ...raw, voices: [...raw.voices, entry] });
        dest = "";
        await reload().catch(error => ctx.logger.warn(`新情绪已入库，刷新配置失败：${error.message}`));
        const sample = await saveToneSample(base, tone, buf);
        const seconds = Number(chosen.seconds.toFixed(2));
        await appendToneLog({ at: Date.now(), base, tone, ok: true, how, ms: Date.now() - startedAt, text: chosen.text, from: chosen.path, seconds, sample: sample ? basename(sample) : "", sampleBytes: buf.length, kw: kwPicked ?? kwRaw, kwFiltered: !!kwPicked, kwFilter });
        ctx.logger?.info?.(`嗓子：新情绪已入库 ${voice}（${how} · ${seconds} 秒）`);
        return { ok: true, voice, how, sample, source: { from: chosen.path, text: chosen.text, seconds }, sampleBytes: buf.length };
      });
    } catch (error: any) {
      if (version !== toneGateVersion) return { ok: false, reason: ensureOff(voice) };
      return fail(`${stage}失败：${error?.message ?? error}`, TONE_ENSURE_COOL_TEMP_MS);
    } finally {
      if (dest) await withConfigWrite(async () => {
        if (usesRef(await readSettings(), dest)) return;
        await checkToneDir(dirname(dest));
        await unlink(dest);
      }).catch(error => ctx.logger.warn(`参考音未清理：${error.message}`));
    }
  }

  /** 调用方写了「名字@情绪」而库里没有 → 先试自动造一条（ensureTone）。返 { voice, created }：created 为真说明刚入库，调用方要重读配置。 */
  async function ensureVoiceToneIfUnknown(wantValue?: string): Promise<{ voice?: string; created: boolean; pending?: boolean }> {
    const want = String(wantValue ?? "").trim();
    if (!want || want.indexOf("@") < 0) return { voice: wantValue, created: false };
    const at = want.indexOf("@");
    const base = want.slice(0, at).trim();
    const tone = want.slice(at + 1).trim();
    if (!base || !tone) throw new Error("缺音色名或情绪名");
    if (normToneMode(tone)) return { voice: `${base}@${tone}`, created: false };
    const now = await reload();
    const hit = matchingTone(Array.isArray(now.voices) ? now.voices : [], base, tone);
    if (hit?.ref_audio) return { voice: voiceKey(hit), created: false };
    if (now.auto_ensure_tone !== true) throw new Error(ensureOff(`${base}@${tone}`));
    const key = toneKey(base, tone);
    await coolReady;
    const cached = cachedToneFailure(key);
    if (cached) throw new Error(`没有这个音色：${want}。自动造一条也没成：${cached.reason}`);
    // 已经在后台造这一条：不再干等，这一句先按本色念
    if (toneEnsurePending.has(key)) return { voice: base, created: false, pending: true };
    const job = ensureTone(base, tone, "").catch(error => ({ ok: false, reason: String(error?.message ?? error) }));
    toneEnsurePending.set(key, job);
    void job.finally(() => { if (toneEnsurePending.get(key) === job) toneEnsurePending.delete(key); });
    // 只等 TONE_ENSURE_WAIT_MS：没造完就先回本色，后台接着造；造好了下次直接命中（账本里留着结果）
    let timer: ReturnType<typeof setTimeout> | undefined;
    const race = await new Promise<{ timeout: boolean; got: any }>((resolve) => {
      timer = setTimeout(() => resolve({ timeout: true, got: null }), TONE_ENSURE_WAIT_MS);
      job.then((r) => { if (timer) clearTimeout(timer); resolve({ timeout: false, got: r }); });
    });
    if (race.timeout) return { voice: base, created: false, pending: true };
    const got: any = race.got;
    if (got?.ok) return { voice: String(got.voice || key), created: !got.existed };
    // 造不出来就把原因说出来——只丢一句「没有这个音色」，叫的人分不清是素材没有还是引擎没起
    if (got?.reason) throw new Error(`没有这个音色：${want}。自动造一条也没成：${got.reason}`);
    return { voice: wantValue, created: false };
  }

  /**
   * 配置里点名的音色，库里查不到。
   * 不报错——配置过期不该让整条语音全废——但要说出来，不能悄悄用别的嗓子。
   */
  function staleVoice(source: any): string {
    const name = String(source?.voice_name || "").trim();
    if (!name) return "";
    const list: any[] = Array.isArray(source?.voices) ? source.voices : [];
    const hit = findVoice(list, name);
    if (hit) return "";
    const names = list.map((one) => voiceKey(one)).filter(Boolean);
    return `配置里的音色「${name}」不在库里，现在用的是顶层那对参考音。库里有：${names.length ? names.join("、") : "（空）"}。`;
  }

  /** 启动参数里的 --allow-path 目录。引擎只让读这些目录下的文件，别的路径回 403。 */
  function allowDirs(settings = g): string[] {
    const list: string[] = Array.isArray(settings.args) ? (settings.args as string[]) : [];
    const dirs: string[] = [];
    for (let i = 0; i < list.length - 1; i += 1) {
      if (list[i] === "--allow-path" && list[i + 1]) dirs.push(list[i + 1]);
    }
    return dirs;
  }

  function normPath(one: string): string {
    return String(one || "").replace(/[\\/]+/g, "\\").replace(/\\+$/, "").toLowerCase();
  }

  /** 只做字符串比较，不碰文件系统：跟 gsv_server 自己的 allow-path 判断口径一致（大小写不敏感）。 */
  function underAllowPath(path: string, dirs: string[]): boolean {
    // 先 resolve 折叠 ".."：normPath 只做字符串比较，用 "..\..\" 能穿出放行目录。勘 2026-12-18
    const target = normPath(resolve(String(path || "")));
    return dirs.some((dir) => {
      const base = normPath(resolve(String(dir || "")));
      if (!base) return false;
      return target === base || target.startsWith(base + "\\");
    });
  }

  /**
   * 读一个 wav 的头，算出时长、采样率、静音占比。
   * 只是为了让「检查参考音」能说人话，不参与合成。读不动就返回 null。
   */
  function inspectWav(path: string) {
    try {
      const buf = readFileSync(path);
      if (buf.length < 44) return null;
      if (buf.toString("ascii", 0, 4) !== "RIFF" || buf.toString("ascii", 8, 12) !== "WAVE") return null;
      let at = 12;
      let fmt: { tag: number; channels: number; rate: number; bits: number } | null = null;
      let dataAt = 0;
      let dataSize = 0;
      while (at + 8 <= buf.length) {
        const id = buf.toString("ascii", at, at + 4);
        const size = buf.readUInt32LE(at + 4);
        at += 8;
        if (id === "fmt " && at + 16 <= buf.length) {
          fmt = {
            tag: buf.readUInt16LE(at),
            channels: buf.readUInt16LE(at + 2),
            rate: buf.readUInt32LE(at + 4),
            bits: buf.readUInt16LE(at + 14),
          };
        } else if (id === "data") {
          dataAt = at;
          dataSize = Math.min(size, buf.length - at);
          break;
        }
        at += size + (size % 2);
      }
      if (!fmt || !dataAt || !dataSize || !fmt.rate || !fmt.channels) return null;
      const frameBytes = Math.max(1, (fmt.bits / 8) * fmt.channels);
      const frames = Math.floor(dataSize / frameBytes);
      const seconds = frames / fmt.rate;
      // 静音占比：20ms 一帧，看每帧 RMS 是否低于 0.5%（-46 dB）。只认 8/16 位 PCM，别的算不出就不给。
      let silence: number | null = null;
      if ((fmt.bits === 16 || fmt.bits === 8) && fmt.tag === 1) {
        const chunk = Math.max(1, Math.round(fmt.rate * 0.02));
        let silent = 0;
        let total = 0;
        for (let f = 0; f + chunk <= frames; f += chunk) {
          let sum = 0;
          for (let i = 0; i < chunk; i += 1) {
            const off = dataAt + (f + i) * frameBytes;
            for (let c = 0; c < fmt.channels; c += 1) {
              const p = off + c * (fmt.bits / 8);
              if (p + fmt.bits / 8 > buf.length) break;
              const v = fmt.bits === 16 ? buf.readInt16LE(p) / 32768 : (buf[p] - 128) / 128;
              sum += v * v;
            }
          }
          const rms = Math.sqrt(sum / (chunk * fmt.channels));
          if (rms < 0.005) silent += 1;
          total += 1;
        }
        silence = total ? silent / total : null;
      }
      return { bytes: buf.length, rate: fmt.rate, channels: fmt.channels, bits: fmt.bits, tag: fmt.tag, seconds, silence };
    } catch {
      return null;
    }
  }

  /**
   * 尾部静音判据：wav 最后 N 毫秒的 RMS。
   * gsv.cpp 偶尔会把最后一个字尾裁掉（同一句话每次时长不一样，尾 20ms 还在响就断了）。
   * 正常收尾那段是静音（RMS ~0.002），被裁的 0.02~0.04。只认 8/16 位 PCM，算不出返回 null。
   */
  const TAIL_CUT_RMS = 0.012;
  function tailRmsOf(buf: Buffer, ms = 20): number | null {
    try {
      if (buf.length < 44 || buf.toString("ascii", 0, 4) !== "RIFF" || buf.toString("ascii", 8, 12) !== "WAVE") return null;
      let at = 12;
      let fmt: { tag: number; channels: number; rate: number; bits: number } | null = null;
      let dataAt = 0;
      let dataSize = 0;
      while (at + 8 <= buf.length) {
        const id = buf.toString("ascii", at, at + 4);
        const size = buf.readUInt32LE(at + 4);
        at += 8;
        if (id === "fmt " && at + 16 <= buf.length) {
          fmt = { tag: buf.readUInt16LE(at), channels: buf.readUInt16LE(at + 2), rate: buf.readUInt32LE(at + 4), bits: buf.readUInt16LE(at + 14) };
        } else if (id === "data") {
          dataAt = at;
          dataSize = Math.min(size, buf.length - at);
          break;
        }
        at += size + (size % 2);
      }
      if (!fmt || !dataAt || !dataSize || !fmt.rate || !fmt.channels) return null;
      if (fmt.tag !== 1 || (fmt.bits !== 16 && fmt.bits !== 8)) return null;
      const frameBytes = Math.max(1, (fmt.bits / 8) * fmt.channels);
      const frames = Math.floor(dataSize / frameBytes);
      const chunk = Math.min(frames, Math.max(1, Math.round(fmt.rate * (ms / 1000))));
      if (chunk < 1) return null;
      let sum = 0;
      for (let f = frames - chunk; f < frames; f += 1) {
        const off = dataAt + f * frameBytes;
        for (let c = 0; c < fmt.channels; c += 1) {
          const p = off + c * (fmt.bits / 8);
          if (p + fmt.bits / 8 > buf.length) break;
          const v = fmt.bits === 16 ? buf.readInt16LE(p) / 32768 : (buf[p] - 128) / 128;
          sum += v * v;
        }
      }
      return Math.sqrt(sum / (chunk * fmt.channels));
    } catch {
      return null;
    }
  }

  /**
   * 收尾衰减判据：不只看「最后 20ms 安静」，而是看尾部有没有一路衰减到近零。
   * 把尾部 250ms 切成 10ms 帧，从最后一个还有声的帧（>=0.02）起往后看：
   *   - 不许回升（后帧 > 前帧 x1.3 + 0.003）
   *   - 最后一帧要 < 0.006
   * 返回 null = 读不出（不是 8/16 位 PCM）。
   */
  const TAIL_LAND = 0.006;
  const TAIL_LOUD = 0.02;
  const TAIL_RISE_MUL = 1.3;
  const TAIL_RISE_ADD = 0.003;
  function tailDecayOf(buf: Buffer): { ok: boolean; last: number; rises: number } | null {
    try {
      if (buf.length < 44 || buf.toString("ascii", 0, 4) !== "RIFF" || buf.toString("ascii", 8, 12) !== "WAVE") return null;
      let at = 12;
      let fmt: { tag: number; channels: number; rate: number; bits: number } | null = null;
      let dataAt = 0;
      let dataSize = 0;
      while (at + 8 <= buf.length) {
        const id = buf.toString("ascii", at, at + 4);
        const size = buf.readUInt32LE(at + 4);
        at += 8;
        if (id === "fmt " && at + 16 <= buf.length) {
          fmt = { tag: buf.readUInt16LE(at), channels: buf.readUInt16LE(at + 2), rate: buf.readUInt32LE(at + 4), bits: buf.readUInt16LE(at + 14) };
        } else if (id === "data") {
          dataAt = at;
          dataSize = Math.min(size, buf.length - at);
          break;
        }
        at += size + (size % 2);
      }
      if (!fmt || !dataAt || !dataSize || !fmt.rate || !fmt.channels) return null;
      if (fmt.tag !== 1 || (fmt.bits !== 16 && fmt.bits !== 8)) return null;
      const frameBytes = Math.max(1, (fmt.bits / 8) * fmt.channels);
      const frames = Math.floor(dataSize / frameBytes);
      const per = Math.max(1, Math.round(fmt.rate * 0.01));
      const n = Math.min(25, Math.floor(frames / per));
      if (n < 3) return null;
      const seq: number[] = [];
      for (let k = 0; k < n; k += 1) {
        const startF = frames - (n - k) * per;
        let sum = 0;
        for (let f = startF; f < startF + per; f += 1) {
          const off = dataAt + f * frameBytes;
          for (let c = 0; c < fmt.channels; c += 1) {
            const pp = off + c * (fmt.bits / 8);
            if (pp + fmt.bits / 8 > buf.length) break;
            const v = fmt.bits === 16 ? buf.readInt16LE(pp) / 32768 : (buf[pp] - 128) / 128;
            sum += v * v;
          }
        }
        seq.push(Math.sqrt(sum / (per * fmt.channels)));
      }
      const last = seq[seq.length - 1];
      let firstLoud = -1;
      for (let i = seq.length - 1; i >= 0; i -= 1) { if (seq[i] >= TAIL_LOUD) { firstLoud = i; break; } }
      if (firstLoud < 0) return { ok: last < TAIL_LAND, last, rises: 0 };
      let rises = 0;
      for (let i = Math.max(1, firstLoud + 1); i < seq.length; i += 1) {
        if (seq[i] > seq[i - 1] * TAIL_RISE_MUL + TAIL_RISE_ADD) rises += 1;
      }
      return { ok: rises === 0 && last < TAIL_LAND, last, rises };
    } catch {
      return null;
    }
  }

  /** 哪份更干净：回升越少越好，最后一帧越低越好。读不出算最差。 */
  function tailScoreOf(buf: Buffer): number {
    const d = tailDecayOf(buf);
    if (!d) return Number.POSITIVE_INFINITY;
    return d.rises * 0.02 + d.last;
  }

  /** 收尾一路衰减到近零（读不出就放行）。 */
  function tailClean(buf: Buffer): boolean {
    const d = tailDecayOf(buf);
    return d === null || d.ok;
  }

  /**
   * 强制收尾：从最后一个还有声的 10ms 帧起，把到结尾那一段乘余弦淡出，落到零。
   * 合成结果重抽几次仍没一路衰减时才用。读不出 / 不是 8-16 位 PCM → 原样返回。
   */
  function forceTailDecay(buf: Buffer): Buffer {
    const out = Buffer.from(buf);
    try {
      let at = 12;
      let fmt: { tag: number; channels: number; rate: number; bits: number } | null = null;
      let dataAt = 0;
      let dataSize = 0;
      while (at + 8 <= out.length) {
        const id = out.toString("ascii", at, at + 4);
        const size = out.readUInt32LE(at + 4);
        at += 8;
        if (id === "fmt " && at + 16 <= out.length) fmt = { tag: out.readUInt16LE(at), channels: out.readUInt16LE(at + 2), rate: out.readUInt32LE(at + 4), bits: out.readUInt16LE(at + 14) };
        else if (id === "data") { dataAt = at; dataSize = Math.min(size, out.length - at); break; }
        at += size + (size % 2);
      }
      if (!fmt || !dataAt || !dataSize || !fmt.rate || !fmt.channels) return buf;
      if (fmt.tag !== 1 || (fmt.bits !== 16 && fmt.bits !== 8)) return buf;
      const frameBytes = Math.max(1, (fmt.bits / 8) * fmt.channels);
      const frames = Math.floor(dataSize / frameBytes);
      const per = Math.max(1, Math.round(fmt.rate * 0.01));
      const n = Math.min(25, Math.floor(frames / per));
      if (n < 3) return buf;
      let lastLoud = -1;
      for (let k = n - 1; k >= 0 && lastLoud < 0; k -= 1) {
        const startF = frames - (n - k) * per;
        let sum = 0;
        for (let f = startF; f < startF + per; f += 1) {
          const off = dataAt + f * frameBytes;
          for (let c = 0; c < fmt.channels; c += 1) {
            const pp = off + c * (fmt.bits / 8);
            const v = fmt.bits === 16 ? out.readInt16LE(pp) / 32768 : (out[pp] - 128) / 128;
            sum += v * v;
          }
        }
        if (Math.sqrt(sum / (per * fmt.channels)) >= TAIL_LOUD) lastLoud = k;
      }
      if (lastLoud < 0) return buf;
      let startF = frames - (n - lastLoud) * per;
      const minFade = Math.max(1, Math.round(fmt.rate * 0.02));
      if (frames - startF < minFade) startF = frames - minFade;
      if (startF < 0) startF = 0;
      const span = Math.max(1, frames - startF);
      for (let f = startF; f < frames; f += 1) {
        const gain = 0.5 * (1 + Math.cos(Math.PI * ((f - startF) / span)));
        const off = dataAt + f * frameBytes;
        for (let c = 0; c < fmt.channels; c += 1) {
          const p = off + c * (fmt.bits / 8);
          if (p + fmt.bits / 8 > out.length) break;
          if (fmt.bits === 16) {
            const v = Math.round(out.readInt16LE(p) * gain);
            out.writeInt16LE(Math.max(-32768, Math.min(32767, v)), p);
          } else {
            out[p] = Math.max(0, Math.min(255, Math.round(128 + (out[p] - 128) * gain)));
          }
        }
      }
      return out;
    } catch {
      return buf;
    }
  }

  /**
   * 末尾补一段静音：给收尾留呼吸，不是「话说完就断」。
   * 只认 16 位 PCM（引擎回的就是）；补完末尾确确实实是 0。读不出就原样返回。
   */
  function padTailSilence(buf: Buffer, ms = 300): Buffer {
    try {
      if (buf.length < 44 || buf.toString("ascii", 0, 4) !== "RIFF" || buf.toString("ascii", 8, 12) !== "WAVE") return buf;
      let at = 12;
      let fmt: { channels: number; rate: number; bits: number } | null = null;
      let dataAt = 0;
      let dataSize = 0;
      while (at + 8 <= buf.length) {
        const id = buf.toString("ascii", at, at + 4);
        const size = buf.readUInt32LE(at + 4);
        if (id === "fmt ") fmt = { channels: buf.readUInt16LE(at + 10), rate: buf.readUInt32LE(at + 12), bits: buf.readUInt16LE(at + 22) };
        else if (id === "data") { dataAt = at + 8; dataSize = Math.min(size, buf.length - at - 8); break; }
        at += 8 + size + (size % 2);
      }
      if (!fmt || !dataAt || !dataSize || fmt.bits !== 16 || !fmt.channels || !fmt.rate) return buf;
      const frameBytes = 2 * fmt.channels;
      const bytes = Math.round((fmt.rate * ms) / 1000) * frameBytes;
      if (bytes <= 0) return buf;
      const out = Buffer.alloc(buf.length + bytes); // 多出来的部分天然是 0
      buf.copy(out, 0, 0, dataAt + dataSize);
      out.writeUInt32LE(dataSize + bytes, dataAt - 4);              // data chunk 大小
      const riffSize = Math.min(out.length - 8, 0xffffffff);
      out.writeUInt32LE(riffSize, 4);                               // RIFF 大小
      return out;
    } catch {
      return buf;
    }
  }

  /**
   * 检查当前这套参考音到底能不能用。只读，不落盘、不调引擎。
   * 判据都来自「引擎会怎么用这份文件」，不是审美评分。
   */
  function checkRefer(want?: string) {
    const dirs = allowDirs();
    let picked: { name: string; ref_audio: string; prompt_text: string; prompt_lang: string };
    try {
      picked = resolveVoice(cfg, want);
    } catch (error: any) {
      return { ok: false, error: String(error?.message ?? error) };
    }
    const path = String(picked.ref_audio || "");
    const prompt = String(picked.prompt_text || "");
    const issues: { level: "fail" | "warn"; text: string }[] = [];
    const info = path ? inspectWav(path) : null;
    const exists = !!path && existsSync(path);
    const inAllow = path ? underAllowPath(path, dirs) : false;

    if (!path) issues.push({ level: "fail", text: "没配参考音频，念不了。填一个 wav 路径，或者从音色库里选一套。" });
    else if (!exists) issues.push({ level: "fail", text: "文件不存在。路径写错了，或者那个 wav 被挪走了。" });
    if (path && exists && !inAllow) {
      issues.push({
        level: "fail",
        text: dirs.length
          ? "这个文件不在启动参数的 --allow-path 里，引擎会回 403。把它的目录加进 --allow-path，或者换一个在目录里的文件。"
          : "启动参数里没有 --allow-path，引擎什么参考音都不认。先在「引擎」页的启动参数里加 --allow-path。",
      });
    }
    if (!prompt.trim()) issues.push({ level: "fail", text: "「这段音频说的是什么」是空的。引擎要拿它对齐音频，空着不出声。" });
    if (info) {
      if (info.seconds > 0 && info.seconds < 5) {
        issues.push({ level: "warn", text: `只有 ${info.seconds.toFixed(2)} 秒。太短的话模型学到的音色偏紧，10–20 秒比较稳。` });
      }
      if (info.seconds > 30) issues.push({ level: "warn", text: `${info.seconds.toFixed(1)} 秒偏长，引擎按整段对齐，长段里带停顿容易拖音。` });
      if (info.rate && info.rate < 32000) issues.push({ level: "warn", text: `采样率 ${info.rate} Hz 偏低，gsv.cpp 是 48k 那一档，会重采样。` });
      if (info.silence != null && info.silence > 0.3) {
        issues.push({ level: "warn", text: `静音占了 ${(info.silence * 100).toFixed(1)}%。参考音里空的部分，模型也会当特征学进去。` });
      }
      const chars = Array.from(prompt.trim()).length;
      if (chars && info.seconds > 0) {
        const perSec = chars / info.seconds;
        if (perSec < 1.2 || perSec > 9) {
          issues.push({
            level: "warn",
            text: `文本 ${chars} 字对 ${info.seconds.toFixed(2)} 秒音频，语速大约 ${perSec.toFixed(1)} 字/秒。正常中文是 3–6，差太远多半是那行字跟音频不是同一段，音色会飘。`,
          });
        }
      }
    } else if (path && exists) {
      issues.push({ level: "warn", text: "读不出 wav 头（不是标准 RIFF/PCM？），时长和静音占比这两项没法判断。" });
    }

    return {
      ok: true,
      name: picked.name,
      refAudio: path,
      promptText: prompt,
      promptChars: Array.from(prompt.trim()).length,
      exists,
      inAllowPath: inAllow,
      allowDirs: dirs,
      bytes: info?.bytes ?? 0,
      wav: info ? { seconds: Number(info.seconds.toFixed(3)), rate: info.rate, channels: info.channels, bits: info.bits, silence: info.silence == null ? null : Number(info.silence.toFixed(3)) } : null,
      issues,
      pass: !issues.some((one) => one.level === "fail"),
    };
  }

  /** 引擎记住的默认参考音。gsv.cpp 重启后是空的，所以这份只在同一个引擎进程期间可信。 */
  let referSync: { ok: boolean; at: number; key: string; error: string } = { ok: false, at: 0, key: "", error: "" };
  const REFER_RETRY_MS = 60_000;

  /**
   * 把当前音色设成引擎的默认参考音。设过之后 /tts 可以不带 ref_audio_path 与 prompt_text，
   * 少两个每轮都要逐字对上的字段（写错一个字音色就飘）。
   */
  function referKey(base: string, picked: ReturnType<typeof resolveVoice>) {
    return JSON.stringify([base, picked.ref_audio, picked.prompt_text, picked.prompt_lang]);
  }

  function referStatus(cfg: Config, base: string) {
    const picked = resolveVoice(cfg);
    if (!engineIsLocal(cfg) || cfg.sync_default_refer === false || !picked.ref_audio
      || referSync.key !== referKey(base, picked)) return { ok: false, at: 0, error: "" };
    return { ok: referSync.ok, at: referSync.at, error: referSync.error };
  }

  async function syncRefer(cfg: Config, base: string, force = false): Promise<boolean> {
    if (!engineIsLocal(cfg) || cfg.sync_default_refer === false) return false;
    const picked = resolveVoice(cfg);
    if (!picked.ref_audio) return false;
    const key = referKey(base, picked);
    if (!force && referSync.key === key && Date.now() - referSync.at < REFER_RETRY_MS) return referSync.ok;
    try {
      const res = await fetch(`${base}/change_refer`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          refer_wav_path: picked.ref_audio,
          prompt_text: picked.prompt_text,
          prompt_lang: picked.prompt_lang,
        }),
        signal: AbortSignal.timeout(15_000),
      });
      if (!res.ok) {
        const detail = await res.text().catch(() => "");
        throw new Error(`HTTP ${res.status} ${detail.slice(0, 80)}`.trim());
      }
      referSync = { ok: true, at: Date.now(), key, error: "" };
      ctx.logger?.info?.(`默认音色已同步到引擎：${picked.name || picked.ref_audio}`);
    } catch (error: any) {
      referSync = { ok: false, at: Date.now(), key, error: String(error?.message ?? error) };
      ctx.logger?.warn?.(`默认音色没同步上：${referSync.error}`);
    }
    return referSync.ok;
  }

  async function synth(cfg: Config, target: string | undefined, text: string, speedOverride?: number, voiceName?: string, seed?: number): Promise<Buffer> {
    if (target === undefined) return synthCloud(cfg, text);
    // POST JSON：整段文本不进 URL。gsv.cpp 只收 JSON 体，不收 form（实测 form 报 bad json）。
    const picked = resolveVoice(cfg, voiceName);
    if (!picked.ref_audio) throw new Error("没配参考音频，念不了");
    const preset = picked.params || {};
    const base: Record<string, unknown> = {
      text,
      text_lang: cfg.text_lang,
      text_split_method: "cut5",
      media_type: "wav",
      speed_factor: Number(speedOverride ?? preset.speed ?? cfg.speed),
      ...(seed !== undefined ? { seed } : {}),
      ...(String(cfg.voice || "").trim() ? { voice: String(cfg.voice).trim() } : {}),
      ...(Number(cfg.sample_steps) > 0 ? { sample_steps: Number(cfg.sample_steps) } : {}),
      ...(cleanFragmentInterval(cfg.fragment_interval) !== null ? { fragment_interval: cleanFragmentInterval(cfg.fragment_interval) } : {}),
    };
    // 情绪预设的参数（speed 已在上面用掉）；调用方显式传的语速仍优先。
    for (const [key, value] of Object.entries(preset)) {
      if (key !== "speed") base[key] = value;
    }
    const withRef = {
      ref_audio_path: picked.ref_audio,
      prompt_lang: picked.prompt_lang,
      prompt_text: picked.prompt_text,
    };
    const pickedKey = referKey(target, picked);
    const omitRef = cfg.sync_default_refer !== false && referSync.ok && referSync.key === pickedKey;
    ctx.logger?.info?.(`合成：${omitRef ? "引擎已记默认音色，不带参考音字段" : "带参考音字段"}`);
    try {
      return await postTts(cfg, target, { ...base, ...(omitRef ? {} : withRef) });
    } catch (error: any) {
      if (!omitRef) throw error;
      // 引擎可能重启过，默认参考音跟着丢了。清掉标记，带上字段重打一次，顺手补一次同步。
      referSync = { ok: false, at: 0, key: "", error: "引擎可能重启过，默认音色丢了" };
      ctx.logger?.warn?.(`引擎没记住默认音色（${error?.message ?? error}），这一句改带参考音重打`);
      const buf = await postTts(cfg, target, { ...base, ...withRef });
      void syncRefer(cfg, target, true);
      return buf;
    }
  }

  /**
   * 合成 + 尾部截断兜底：尾 20ms 还在响就换一个随机 seed 再合一次（最多两次），取收尾最干净那份。
   * 引擎侧（gsv.cpp）会随机把最后一个字尾裁掉，插件这边只能重抽。
   */
  async function synthWithTailCheck(cfg: Config, target: string | undefined, text: string, speedOverride?: number, voiceName?: string): Promise<Buffer> {
    if (target === undefined) return synth(cfg, target, text, speedOverride, voiceName);
    let best = await synth(cfg, target, text, speedOverride, voiceName);
    // 短句（≤24 字）引擎给的时长随机性大（同一句 1.3~2.2 秒），短的那版听感像尾字被吞。再合成一遍，明显更长（>8%）就取它。
    const shortRetry = Math.min(4, Math.max(0, Math.round(Number(cfg.short_retry) || 0)));
    if (shortRetry > 0 && text.replace(/\s/g, "").length <= 24) {
      // 短句多抽几次取最长：同 seed 时长可复现，换 seed 在 1.4~2.4 秒之间跳（实测），短的那版听着像尾字被吞。次数由 short_retry 定。
      for (let i = 0; i < shortRetry; i += 1) {
        try {
          const again = await synth(cfg, target, text, speedOverride, voiceName, Math.floor(Math.random() * 2147483646) + 1);
          if (again.length > best.length) best = again;
        } catch (error: any) {
          ctx.logger?.warn?.(`短句二次合成失败：${error?.message ?? error}`);
          break;
        }
      }
    }
    if (tailClean(best)) return padTailSilence(best, cfg.tail_silence_ms);
    ctx.logger?.warn?.(`合成收尾疑似没落零（尾 250ms 帧 ${JSON.stringify(tailDecayOf(best))}），换 seed 重试：${text.slice(0, 20)}`);
    for (let i = 0; i < 2; i += 1) {
      try {
        const seed = Math.floor(Math.random() * 2147483646) + 1;
        const again = await synth(cfg, target, text, speedOverride, voiceName, seed);
        if (tailScoreOf(again) < tailScoreOf(best)) best = again;
        if (tailClean(best)) break;
      } catch (error: any) {
        ctx.logger?.warn?.(`尾部兜底重合成失败：${error?.message ?? error}`);
        break;
      }
    }
    // 重抽也不干净：直接把尾巴强制淡出到零，不再赌运气
    if (!tailClean(best)) {
      const faded = forceTailDecay(best);
      if (tailClean(faded)) {
        ctx.logger?.warn?.(`尾部仍没落零，已强制淡出收尾：${text.slice(0, 20)}`);
        return padTailSilence(faded, cfg.tail_silence_ms);
      }
    }
    return padTailSilence(best, cfg.tail_silence_ms);
  }

  /** 真发一次 /tts，回音频字节。错误按类型翻成人话。 */
  async function postTts(cfg: Config, base: string, payload: Record<string, unknown>): Promise<Buffer> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), Number(cfg.timeout_ms) || 120_000);
    try {
      const res = await fetch(`${base}/tts`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(payload),
        signal: controller.signal,
      });
      if (!res.ok) {
        const detail = await res.text().catch(() => "");
        throw new Error(`语音合成失败 HTTP ${res.status}：${detail.slice(0, 120)}`);
      }
      const buf = Buffer.from(await res.arrayBuffer());
      if (buf.length < 1000) throw new Error("返回的音频太小，可能合成失败");
      return buf;
    } catch (error: any) {
      if (controller.signal.aborted) throw new Error("语音合成超时");
      if (typeof error?.message === "string" && error.message.startsWith("语音合成失败")) throw error;
      if (typeof error?.message === "string" && error.message.includes("音频太小")) throw error;
      throw new Error(`连不上 GPT-SoVITS（${base}）：${error?.message ?? error}`);
    } finally {
      clearTimeout(timer);
    }
  }

  async function saveWav(cfg: Config, buf: Buffer): Promise<string> {
    await mkdir(cfg.out_dir, { recursive: true });
    const file = join(cfg.out_dir, `${Date.now()}-${Math.random().toString(36).slice(2, 6)}.wav`);
    await writeFile(file, buf);
    await noteOwned(cfg.out_dir, basename(file));
    return file;
  }

  /** 单句：合成一段，落盘，可选播放。 */
  async function speakOne(cfg: Config, text: string, wantPlay: boolean, speed?: number, voiceName?: string) {
    const mine = gen;
    const check = () => {
      if (wantPlay && mine !== gen) throw new Error(CANCELLED);
    };
    voiceName = await resolveTone(cfg, text, voiceName);
    const target = engineIsLocal(cfg) ? engineTarget(cfg) : null;
    // 缓存命中：同一句、同一套参数，已有 wav 就直接复用，不调引擎也不拉起它。
    const key = cacheKeyFor(cfg, target?.base, text, speed, voiceName);
    const cached = key ? synthCache.get(key) : undefined;
    if (cached && existsSync(cached)) {
      check();
      lastEngineUse = Date.now();
      if (wantPlay) {
        try {
          await playFile(cached);
        } finally {
          check();
        }
      }
      return cached;
    }
    if (target) {
      if (!resolveVoice(cfg, voiceName).ref_audio) throw new Error("没配参考音频，念不了");
      await ensureEngine(cfg);
      if (!(await portOpen(target.port, target.host))) {
        throw new Error(`GPT-SoVITS 没在跑（${target.host}:${target.port}）。${target.managed ? "用 gsv_start 起它。" : "请检查绑定地址。"}`);
      }
      if (cfg.sync_default_refer !== false && (!referSync.ok || referSync.key !== referKey(target.base, resolveVoice(cfg)))) {
        await syncRefer(cfg, target.base);
      }
    }
    check();
    activeSynth += 1;
    let buf: Buffer;
    try {
      buf = await synthWithTailCheck(cfg, target?.base, text, speed, voiceName);
      lastEngineUse = Date.now();
    } finally {
      activeSynth -= 1;
    }
    check();
    const file = await saveWav(cfg, buf);
    cacheStore(key, file);
    await noteToneApplied(voiceName, text, file).catch(error => ctx.logger.warn(`实际念的样本未保存：${error.message}`));
    if (wantPlay) {
      check();
      try {
        await playFile(file);
      } finally {
        check();
      }
    }
    return file;
  }

  /** 长文：清洗、分段、逐段合成播放。 */
  async function speakText(rawText: string, speed?: number, voiceName?: string) {
    const mine = gen;
    const check = () => {
      if (mine !== gen) throw new Error(CANCELLED);
    };
    const cfg = await reload();
    check();
    const clean = forSpeech(rawText, cfg.pronounce_keep, cfg.pronounce_cn);
    if (!clean) throw new Error("这段话过滤后没什么可念的");
    // 只在「清洗后只剩代码/表格占位」时才拒念。原来的门槛是剩余字数 < 6，
    // 结果「嗓子合好了。」这种五个字的短句也被当成空话挡掉了。
    const meat = clean.replace(/代码略|表格略/g, "").replace(/[，。！？；、\s]/g, "");
    if (meat.length < 2 && /代码略|表格略/.test(clean)) throw new Error("这段只有代码和表格，没什么可念的");
    const parts = splitForSpeech(clean, Number(cfg.max_chars) || 110);
    // 一句多情绪：选的是 auto + 模型挑 + 文本切成多段时，让对话模型逐段给情绪；
    // 给得出就逐段用各自「名字@情绪」的参考音，给不出就退回单一情绪。
    let partVoices: string[] | null = null;
    const wantVoice = String(voiceName ?? "").trim() || String(cfg.voice_name || "").trim();
    const wantParts = splitVoiceWant(wantVoice);
    const wantMode = normToneMode(wantParts.tone);
    if ((wantMode === "auto" || wantMode === "semi" || wantMode === "semi_auto") && parts.length > 1) {
      const tones = tonesOfBase(Array.isArray(cfg.voices) ? (cfg.voices as any[]) : [], wantParts.base);
      if (wantMode === "semi" || wantMode === "semi_auto") {
        if (tones.length) {
          const each = parts.map((p) => quickTone(p, tones, (cfg as any).semi_words));
          let filled = each;
          // semi_auto：词表没命中的段再交给模型挑（一次调用给全部段）；还挑不到就本色
          if (wantMode === "semi_auto" && each.some((t) => !t) && tones.length > 1) {
            const byModel = await pickTonesByModelSegments(cfg, wantParts.base, tones, parts);
            if (byModel) filled = each.map((t, i) => t || byModel[i] || "");
          }
          // 各段结果一样就不分段（省一次合成）；直接把整句定成那一个情绪，下面 resolveTone 就不会再问一遍模型。
          if (new Set(filled).size > 1) partVoices = filled.map((t) => (t ? `${wantParts.base}@${t}` : wantParts.base));
          else if (filled.length) voiceName = filled[0] ? `${wantParts.base}@${filled[0]}` : wantParts.base;
        }
      } else if (tones.length > 1) {
        const each = await pickTonesByModelSegments(cfg, wantParts.base, tones, parts);
        // 各段一样也不分段：直接定成整句那一个情绪（顺带省掉下面 resolveTone 再问一次模型）
        if (each) {
          if (new Set(each).size > 1) partVoices = each.map((t) => (t ? `${wantParts.base}@${t}` : wantParts.base));
          else if (each.length) voiceName = each[0] ? `${wantParts.base}@${each[0]}` : wantParts.base;
        }
      }
    }
    if (!partVoices) voiceName = await resolveTone(cfg, rawText, voiceName);
    check();
    const endpoint = engineIsLocal(cfg) ? localBase(cfg) : undefined;
    if (endpoint !== undefined) {
      const firstVoice = partVoices ? partVoices[0] : voiceName;
      if (!resolveVoice(cfg, firstVoice).ref_audio) throw new Error("没配参考音频，念不了");
      await ensureEngine(cfg);
    }
    await mkdir(cfg.out_dir, { recursive: true });
    check();
    const started = Date.now();
    // 一段 → 一个 wav 路径：同文本同参数命中缓存就复用已有文件，不调引擎。
    const partFile = async (text: string, useVoice?: string): Promise<string> => {
      const v = useVoice ?? voiceName;
      const key = cacheKeyFor(cfg, endpoint, text, speed, v);
      const hit = key ? synthCache.get(key) : undefined;
      if (hit && existsSync(hit)) {
        lastEngineUse = Date.now();
        return hit;
      }
      activeSynth += 1;
      let buf: Buffer;
      try {
        buf = await synthWithTailCheck(cfg, endpoint, text, speed, v);
        lastEngineUse = Date.now();
      } finally {
        activeSynth -= 1;
      }
      const file = await saveWav(cfg, buf);
      cacheStore(key, file);
      // 长文分段（/say、mouth_say 走这条）以前只在单句 speakOne 里记 applied，试听样本换不过来；这里也记。勘 2026-12-22
      await noteToneApplied(v, text, file).catch(error => ctx.logger.warn(`实际念的样本未保存：${error.message}`));
      return file;
    };
    const voiceAt = (at: number): string | undefined => (partVoices ? partVoices[at] : voiceName);
    // 句子级流水：先把第一句合成出来，开始播的时候第二句已经在合成。
    // 等待从「每句都等」变成「只等第一句」，接缝是一个完整的 wav 顺序播，
    // 不做波形拼接——那样容易把头写坏，也不做交叉淡化。
    const piped = cfg.pipe_sentences !== false && parts.length > 1;
    if (piped) {
      const take = (at: number) => partFile(parts[at], voiceAt(at)).then((file) => ({ file } as const), (error) => ({ error } as const));
      let pending = take(0);
      for (let i = 0; i < parts.length; i += 1) {
        const now = await pending;
        check();
        if ("error" in now) throw now.error;
        if (i + 1 < parts.length) pending = take(i + 1);
        check();
        try {
          await playFile(now.file);
        } finally {
          check();
        }
      }
    } else {
      for (let i = 0; i < parts.length; i += 1) {
        const part = parts[i];
        check();
        const file = await partFile(part, voiceAt(i));
        check();
        try {
          await playFile(file);
        } finally {
          check();
        }
      }
    }
    check();
    return {
      ok: true,
      segments: parts.length,
      piped,
      chars: clean.length,
      ms: Date.now() - started,
      preview: clean.slice(0, 60),
    };
  }

  // ── 工具 ──────────────────────────────────────────────
  /** 把语音使用设定写进当前会话背景：换模型/换人格也自动带着这些约定。尽力而为，失败不挡工具。 */
  // 已经写过背景的会话（本进程内记住），免得每次 speak 都去排队读一次会话。
  const speakGuideSaved = new Set<string>();
  // 写背景失败过的会话 → 上次失败的时刻；60 秒内不再重试（免得每次 speak 都白等 2 秒）。
  const speakGuideMiss = new Map<string, number>();
  const SPEAK_GUIDE_RETRY_MS = 60000;
  /** 把语音使用设定写进当前会话背景：换模型/换人格也自动带着这些约定。尽力而为，失败不挡工具。
   *  返回会话背景里是否已有这份约定（有的话工具结果就不再重复贴全文）。 */
  const rememberSpeakGuide = async (session: any): Promise<boolean> => {
    try {
      if (!session || session.contextScope) return false;
      const sessionId = typeof session.id === "string" ? session.id.trim() : "";
      const persona = typeof session.personaId === "string" ? session.personaId.trim() : "";
      if (!sessionId || !persona) return false;
      const memo = sessionId + "|" + persona;
      if (speakGuideSaved.has(memo)) return true;
      const missed = speakGuideMiss.get(memo);
      if (missed !== undefined && Date.now() - missed < SPEAK_GUIDE_RETRY_MS) return false;
      const sessions = (ctx as any).sessions;
      if (typeof sessions?.appendContext !== "function") return false;
      // 写背景走宿主的存储队列，最多等 2 秒：慢或卡住就不等它，照旧在结果里附全文。
      // 临时轮（transientContext）也照写：写的是插件里固定的约定文案，不是这一轮抓来的外部资料。
      let timer: any = null;
      let error: any = null;
      const receipt: any = await Promise.race([
        Promise.resolve(sessions.appendContext({ sessionId, persona, key: SPEAK_GUIDE_KEY, parts: [SPEAK_GUIDE], author: "plugin" }))
          .catch((e: any) => { error = e; return null; }),
        new Promise<null>((resolve) => { timer = setTimeout(() => resolve(null), 2000); }),
      ]).finally(() => { if (timer) clearTimeout(timer); });
      if (error && error.code === "CONTEXT_KEY_CONFLICT") {
        // 背景里已有同一稳定键、但内容不同（guide 文案改过）：约定在背景里，只是旧一版；不再反复贴全文。
        speakGuideSaved.add(memo);
        speakGuideMiss.delete(memo);
        return true;
      }
      if (!receipt || !receipt.id) {
        // 失败或超时：记下时刻，60 秒内不再重试（这段时间照旧在结果里附全文）。
        speakGuideMiss.set(memo, Date.now());
        if (speakGuideMiss.size > 200) {
          const oldest = speakGuideMiss.keys().next().value;
          if (oldest !== undefined) speakGuideMiss.delete(oldest);
        }
        return false;
      }
      speakGuideMiss.delete(memo);
      speakGuideSaved.add(memo);
      if (speakGuideSaved.size > 500) {
        const oldest = speakGuideSaved.values().next().value;
        if (oldest !== undefined) speakGuideSaved.delete(oldest);
      }
      return true;
    } catch {
      /* ignore */
    }
    return false;
  };
  /** 会话背景里已有约定时，工具结果只提一句，不再重复贴全文。 */
  const SPEAK_GUIDE_BG_NOTE = "语音使用约定已在本会话背景里（voice-gsv），不再重复贴。";
  /** 工具结果附上语音使用设定：会话背景里已有就只提一句，没有（或写不进去）才附全文。 */
  const withSpeakGuide = (text: string, guideInBackground = false): string => {
    const body = String(text ?? "");
    if (!body || body.includes(SPEAK_GUIDE)) return body;
    return body + "\n\n" + (guideInBackground ? SPEAK_GUIDE_BG_NOTE : SPEAK_GUIDE);
  };
  // speak 的 voice 描述里把当前可选的「名字@情绪」列出来，调用方挑情绪时才知道有哪些。
  let voiceHint = "";
  try {
    const hv = (await reload()).voices as any[];
    const bases = Array.from(new Set(hv.map((x) => String(x?.name || "")).filter(Boolean)));
    const tones = hv.filter((x) => String(x?.tone || "").trim()).map((x) => `${x.name}@${x.tone}`);
    voiceHint = `不带情绪：${bases.join("、")}${tones.length ? "；带情绪：" + tones.join("、") : ""}`;
  } catch {}
  // 语音标记清洗 + 语音规则判断（从子插件 sub/hub 迁进来）。safe：只读不写，纯函数。
  ctx.tools.register({
    name: "voice_clean",
    description:
      "整理准备发出去的回复文本，并按嗓子的语音规则判断这一条该不该发语音："
      + "去掉写成文字的假工具调用（speak(text=\"…\", voice=\"…\")、mouth_say(...)、voice_send_qq(...)）、"
      + "去掉 [[voice:...]]/<voice:...> 这类会被当成假标记的写法、去掉括号里的动作/神态描写、去掉结尾引导对方接话的反问钩子；"
      + "语音规则默认关着（想说就说），勾上后才按长度上限 / 每 N 条发 1 条 / 概率开关 / 翻唱是否占用嗓子出结论。"
      + "返回里的「清洗后的正文」就是要发给用户看的文字。",
    schema: {
      type: "object",
      properties: {
        text: { type: "string", description: "要清洗的回复全文" },
        count: { type: "integer", description: "可选：这是本次会话的第几条回复，默认 1" },
        roll: { type: "number", description: "可选：概率掷点 0–100，不填则随机" },
        user_text: { type: "string", description: "可选：用户这条消息的原话（开了「回复禁止掺英文」时，用来判断他这轮是不是明确要英文）" },
      },
      required: ["text"],
    },
    danger: "safe",
    run: async (args: any) => {
      const cleaned = cleanReply(String(args?.text ?? ""));
      const cfg = await reload();
      const countIn = Math.trunc(Number(args?.count ?? 1));
      const count = Number.isFinite(countIn) && countIn >= 1 ? countIn : 1;
      const rollIn = Number(args?.roll);
      const roll = Number.isFinite(rollIn) ? Math.max(0, Math.min(99.999, rollIn)) : Math.random() * 100;
      const gate = applyNoEnglish(cfg.voice_policy, cleaned.text, String(args?.user_text ?? ""));
      const verdict = evaluatePolicy(cfg.voice_policy, gate.text, count, { roll });
      return [
        "清洗后的正文：",
        gate.text || "（空）",
        "",
        `去掉：假工具调用 ${cleaned.removed.calls} 处 · 语音标记 ${cleaned.removed.markers} 处 · 括号描写 ${cleaned.removed.stage} 处 · 结尾钩子 ${cleaned.removed.hooks} 句`
          + (gate.enabled ? ` · 英文 ${gate.allowed ? "保留（用户要英文）" : "删掉 " + gate.removed + " 处"}` : ""),
        `语音规则（${describePolicy(cfg.voice_policy)}）：${verdict.sendVoice ? "这次可以发语音" : "这次只发文字"} —— ${verdict.reason}（第 ${count} 条，掷点 ${roll.toFixed(1)}）`,
      ].join("\n");
    },
  });

  // ---- 嗓子：语音任务回执 + 防复读 ----
  // 接到语音任务后、合成语音前，先在当前 QQ 聊天里回一句「收到，这就用语音说：xxx」；同一轮只回一次，不跟着复读。
  const voiceNorm = (s: string) => String(s || "").toLowerCase()
    .replace(/\[\[\s*voice\s*[:：][^\]]*\]\]/gi, "")
    .replace(/[\s，,。.！!？?；;：:、…~～"'“”‘’（）()【】\[\]《》<>—\-_=*#]/g, "");
  const voiceGrams = (n: string) => {
    const set = new Set<string>();
    const chars = Array.from(n);
    for (let i = 0; i < chars.length - 1; i++) set.add(chars[i] + chars[i + 1]);
    return set;
  };
  const voiceOverlap = (a: Set<string>, b: Set<string>) => {
    if (!a.size || !b.size) return 0;
    let hit = 0;
    for (const g of a) if (b.has(g)) hit++;
    return hit / (a.size + b.size - hit);
  };
  const voiceClip = (s: string, n = 24) => {
    const chars = Array.from(s.replace(/\s+/g, " ").trim());
    return chars.length > n ? chars.slice(0, n).join("") + "…" : chars.join("");
  };
  /** 语音文本自身防复读：折叠相邻重复片段、去掉重复/近似重复的句子，重复度压到 20% 以内。 */
  const trimVoiceRepeats = (raw: string) => {
    let out = String(raw ?? "");
    if (!out.trim()) return out;
    for (let pass = 0; pass < 3; pass++) {
      const next = out.replace(/([^\n]{2,30}?)\1+/g, (m, unit: string) => (/[\p{L}\p{N}]/u.test(unit) ? unit : m));
      if (next === out) break;
      out = next;
    }
    const sentences = out.split(/(?<=[。！？!?；;\n])/).map((s) => s.trim()).filter(Boolean);
    const kept: string[] = [], seen: Set<string>[] = [], exact = new Set<string>();
    for (const s of sentences) {
      const n = voiceNorm(s);
      if (n && (exact.has(n) || (n.length >= 8 && seen.some((g) => voiceOverlap(voiceGrams(n), g) >= 0.72)))) continue;
      if (n) { exact.add(n); if (n.length >= 8) seen.push(voiceGrams(n)); }
      kept.push(s);
    }
    return kept.join("").replace(/\n{3,}/g, "\n\n").trim();
  };
  const lastVoiceBySession = new Map<string, { norm: string; grams: Set<string>; at: number }>();
  const voiceAckedTurns = new WeakMap<object, boolean>();
  const buildVoiceAck = (text: string) => {
    const plain = String(text || "")
      .replace(/\[\[\s*voice\s*[:：][^\]]*\]\]/gi, "")
      .replace(/<[^>]+>/g, "")
      .replace(/\s+/g, " ")
      .trim();
    return `收到，这就用语音说：${voiceClip(plain, 24)}`;
  };
  const announceVoiceTask = async (session: any, text: string): Promise<{ ack: string; sent: boolean }> => {
    const ack = buildVoiceAck(text);
    const sig = session?.signal;
    if (sig && typeof sig === "object" && voiceAckedTurns.has(sig)) return { ack, sent: true };
    const pick = (k: string) => (typeof session?.[k] === "string" ? String(session[k]).trim() : "");
    const sessionId = pick("id"), peer = pick("peer"), channel = pick("channel");
    const qq: any = (ctx as any).get?.("qq");
    let sent = false;
    try {
      if (qq && sessionId && (channel === "qq" || peer.startsWith("direct:"))) {
        const userId = peer.startsWith("direct:") ? peer.slice(7) : pick("sender");
        if (/^\d{5,12}$/.test(userId) && typeof qq.sendText === "function") {
          const nonce = `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`;
          const r: any = await qq.sendText(
            { userId, text: ack, messageId: `voice-ack:${createHash("sha256").update(sessionId + ack + nonce).digest("hex").slice(0, 24)}` },
            { sessionId, signal: session?.signal, modelGenerated: true, transient: session?.transientContext === true, acknowledgement: true },
          );
          sent = r?.status === "sent";
        }
      } else if (qq && sessionId && (String(channel).startsWith("qq-group") || peer.startsWith("group:"))) {
        const groupId = peer.startsWith("group:") ? peer.slice(6) : "";
        if (/^\d{5,12}$/.test(groupId) && typeof qq.sendGroupText === "function") {
          const nonce = `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`;
          await qq.sendGroupText(
            { groupId, text: ack, actionId: `voice-ack:${createHash("sha256").update(sessionId + ack + nonce).digest("hex").slice(0, 24)}` },
            { signal: session?.signal },
          );
          sent = true;
        }
      }
    } catch { sent = false; }
    if (sent && sig && typeof sig === "object") voiceAckedTurns.set(sig, true);
    return { ack, sent };
  };
  const checkVoiceRepeat = (sessionId: string, text: string): number => {
    const prev = lastVoiceBySession.get(sessionId);
    if (!prev) return 0;
    if (Date.now() - prev.at > 30 * 60 * 1000) return 0;
    const norm = voiceNorm(text);
    if (!norm) return 0;
    if (norm === prev.norm) return 1;
    return voiceOverlap(voiceGrams(norm), prev.grams);
  };
  const markVoiceSpoken = (sessionId: string, text: string) => {
    const norm = voiceNorm(text);
    if (!sessionId || !norm) return;
    if (lastVoiceBySession.size >= 500) {
      const oldest = lastVoiceBySession.keys().next().value;
      if (oldest !== undefined) lastVoiceBySession.delete(oldest);
    }
    lastVoiceBySession.set(sessionId, { norm, grams: voiceGrams(norm), at: Date.now() });
  };

  ctx.tools.register({
    name: "speak",
    description:
      "把一段话合成为语音。play 为 true 时同时在本机音箱播放。返回一行或几行 [[voice:路径]] 标记，把标记原样写进回复，页面上会出现播放器。"
      + "对方说「用语音说 / 用语音读 / 用语音讲 / 用语音念 / 发条语音 / 语音回复」时必须调用本工具，不能只回文字；"
      + "也不许把调用写成文字（如 speak(text=\"…\", voice=\"…\")）——写成文字不算调用，对方收不到语音。"
      + "QQ 群聊/私聊里把返回的 [[voice:...]] 原样写进最终回复，插件会把它当语音条发出（QQ 里通常 play 设 false，免得电脑音箱也念一遍）。"
      + "text 字数不限：要念完整内容就整段传进来，只放要念的台词本身；超过每段字数上限（默认 180 字，可在「念出来」页改）会自动分成多段合成，每段返回一行 [[voice:...]]，把这几行全部原样写进回复即可。",
    schema: {
      type: "object",
      properties: {
        text: { type: "string", description: "要念的话，字数不限（长文自动分段合成，每段一行语音标记）" },
        play: { type: "boolean", description: "是否立即播放，默认 true" },
        speed: { type: "number", description: "语速倍率，默认按配置" },
        voice: { type: "string", description: `音色名（设置页里那套参考音的名字）。带情绪时写「名字@情绪」。不填就用当前音色；音色设为 auto / semi / semi_auto / random 时按那档挑（auto=模型挑，semi=只认词表，semi_auto=先词表后模型，random=随机）。当前可选 —— ${voiceHint}` },
      },
      required: ["text"],
    },
    danger: "ask",
    run: safe(async (args: any, session: any) => {
      let cfg = await reload();
      let text = String(args?.text ?? "").trim();
      if (!text) throw new Error("text 不能为空");
      const guideInBackground = await rememberSpeakGuide(session);
      const withGuide = (t: string) => withSpeakGuide(t, guideInBackground);
      const sessionId = typeof session?.id === "string" ? session.id : "";
      // 防复读：同一会话 30 分钟内，与上一条语音重复度 ≥72% 就拒绝再合成。
      const repeatRate = checkVoiceRepeat(sessionId, text);
      if (repeatRate >= 0.72) {
        return withGuide(`没合成：这段和上一条语音重复度 ${Math.round(repeatRate * 100)}%（≥72% 算复读），嗓子拒绝复读。必须换一段新的内容，不要重复上一条。`);
      }
      // 本条语音自身也去重：相邻重复片段折叠，重复/近似重复的句子只留一次。
      text = trimVoiceRepeats(text);
      if (!text) throw new Error("text 不能为空");
      const wantPlay = args?.play !== false;
      const warn = staleVoice(cfg);
      // 字数不限：长文按句切成每段 ~speak_part_chars 字（默认 180，约 50 秒，QQ 单条语音条也放得下），逐段合成，每段一行 [[voice:...]]。
      const totalChars = Array.from(text).length;
      const partChars = cleanSpeakPartChars(cfg.speak_part_chars);
      const parts = totalChars > partChars ? splitForSpeech(text, partChars) : [text];
      const clip = (s: string, n = 40) => {
        const chars = Array.from(s);
        return chars.length > n ? chars.slice(0, n).join("") + "…" : s;
      };
      // 播放这条路只有一把钥匙：跟 /say、mouth_say 共用 busy。
      // 不然两边各自起一个播放器，CURRENT_PLAY 只记得住后一个，先响的那句就掐不掉了。
      // 先看锁、再决定造不造情绪：上一段还在念又不许打断时，不该先花几十秒造完才报「还在念」。
      let mine = gen;
      if (wantPlay && (busy || queue.length)) {
        if (!cfg.interrupt_reading) throw new Error("上一段还在念，等它念完再试");
        const begun = beginSpeech();
        mine = begun.mine;
        await begun.halted;
        await waitIdle(mine);
        if (mine !== gen) throw new Error(CANCELLED);
      }
      // 未知情绪先试音，成功才入库。
      const ensured = await ensureVoiceToneIfUnknown(args?.voice);
      const wantVoice = ensured.voice;
      // 等待期间也可能由其它请求补上同名项。
      if (ensured.created || (wantVoice?.includes("@") && !findVoice(cfg.voices, wantVoice))) cfg = await reload();
      // 超时不干等：这一句先用本色念，后台接着造，造好了下次直接命中
      const pendingNote = ensured.pending ? "\n注意：这条情绪库里没有，正在后台现造；这一句先用本色念。" : "";
      // 接到语音任务、合成前：先在对方聊天里说「收到，这就用语音说：xxx」。同一轮只发一次，不跟最终回复重复。
      const announced = await announceVoiceTask(session, text);
      const ackNote = announced.sent
        ? `回执已先发出：${announced.ack}\n最终回复里不要再写这句回执，只把下面语音标记原样写进回复。`
        : `先在回复第一行原样写这句回执：${announced.ack}\n再把下面语音标记原样写进回复。`;
      if (!wantPlay) {
        const files: string[] = [];
        for (const part of parts) files.push(await speakOne(cfg, part, false, args?.speed, wantVoice));
        markVoiceSpoken(sessionId, text);
        const lines = files.map((file) => `[[voice:${file}]]`).join("\n");
        const multi = files.length > 1;
        return withGuide(`${ackNote}\n${multi ? `已生成（共 ${totalChars} 字，自动分成 ${files.length} 段，每段一条语音条）：` : "已生成："}${clip(text)}\n把下面${multi ? `这 ${files.length} 行都` : "这行"}原样放进回复就能在页面里播放：\n${lines}${warn ? "\n注意：" + warn : ""}${pendingNote}`);
      }
      // 造情绪的几十秒里可能有新的一句进来：后到的已经接了手（gen 变了）就让位；还在收尾就排队。
      if (mine !== gen) throw new Error(CANCELLED);
      if (busy || queue.length) {
        enqueuePending(text, args?.speed, wantVoice);
        return withGuide(`${ackNote}\n已排队：${clip(text)}\n上一段还在收尾，轮到这一句且合成成功时会在本机播放。后续请求可能将它顶掉。这次回执没有播放入口标记。${warn ? "\n注意：" + warn : ""}${pendingNote}`);
      }
      const files: string[] = [];
      busy = true;
      try {
        for (const part of parts) files.push(await speakOne(cfg, part, true, args?.speed, wantVoice));
      } finally {
        busy = false;
        if (queue.length) pump();
      }
      markVoiceSpoken(sessionId, text);
      const lines = files.map((file) => `[[voice:${file}]]`).join("\n");
      const multi = files.length > 1;
      return withGuide(`${ackNote}\n已播放${multi ? `（共 ${totalChars} 字，分 ${files.length} 段）` : ""}：${clip(text)}\n把下面${multi ? `这 ${files.length} 行都` : "这行"}原样放进回复就能在页面里播放：\n${lines}${warn ? "\n注意：" + warn : ""}${pendingNote}`);
    }),
  });

  // NapCat 的语音条只吃 16 位 PCM 单声道 WAV：24 位 / WAVE_FORMAT_EXTENSIBLE 会被 QQ 插件放行、
  // 但卡在 pending（结果 unknown），对方收不到。这里把发不了的格式转成 16 位单声道再发；能发的原样不动。
  function toSendableWav(raw: Buffer): { bytes: Buffer; converted: boolean; note: string } {
    const bad = (): never => { throw new Error("不是有效的 WAV 文件"); };
    if (raw.length < 12 || raw.toString("ascii", 0, 4) !== "RIFF" || raw.toString("ascii", 8, 12) !== "WAVE") bad();
    let fmt: { tag: number; ch: number; rate: number; bits: number } | null = null;
    let dataOff = -1, dataLen = 0;
    let p = 12;
    while (p + 8 <= raw.length) {
      const id = raw.toString("ascii", p, p + 4);
      const size = raw.readUInt32LE(p + 4);
      const body = p + 8;
      if (id === "fmt " && body + 16 <= raw.length) {
        let tag = raw.readUInt16LE(body);
        if (tag === 0xfffe && body + 26 <= raw.length) tag = raw.readUInt16LE(body + 24); // EXTENSIBLE：取子格式
        fmt = { tag, ch: raw.readUInt16LE(body + 2), rate: raw.readUInt32LE(body + 4), bits: raw.readUInt16LE(body + 14) };
      } else if (id === "data") {
        dataOff = body; dataLen = Math.min(size, raw.length - body); break;
      }
      p = body + size + (size & 1);
    }
    if (!fmt || dataOff < 0 || !fmt.rate) throw new Error("不是有效的 WAV 文件");
    const f: { tag: number; ch: number; rate: number; bits: number } = fmt;
    if (f.tag === 1 && f.bits === 16 && f.ch === 1) return { bytes: raw, converted: false, note: "" };
    if ((f.tag !== 1 && f.tag !== 3) || ![16, 24, 32].includes(f.bits) || f.ch < 1 || f.ch > 8)
      throw new Error(`这个 WAV 是格式 ${f.tag} / ${f.bits} 位 / ${f.ch} 声道，转不成 16 位 PCM`);
    const { ch, bits } = f;
    const bps = bits / 8;
    const frames = Math.floor(dataLen / (bps * ch));
    if (!frames) throw new Error("WAV 里没有音频数据");
    const out = Buffer.alloc(44 + frames * 2);
    const read = (off: number): number => {
      if (f.tag === 3) return raw.readFloatLE(off);
      if (bits === 16) return raw.readInt16LE(off) / 32768;
      if (bits === 24) return raw.readIntLE(off, 3) / 8388608;
      return raw.readInt32LE(off) / 2147483648;
    };
    for (let i = 0; i < frames; i++) {
      let sum = 0;
      for (let c = 0; c < ch; c++) sum += read(dataOff + (i * ch + c) * bps);
      const v = Math.max(-1, Math.min(1, sum / ch));
      out.writeInt16LE(Math.max(-32768, Math.min(32767, Math.round(v * 32767))), 44 + i * 2);
    }
    out.write("RIFF", 0, "ascii"); out.writeUInt32LE(36 + frames * 2, 4); out.write("WAVE", 8, "ascii");
    out.write("fmt ", 12, "ascii"); out.writeUInt32LE(16, 16); out.writeUInt16LE(1, 20); out.writeUInt16LE(1, 22);
    out.writeUInt32LE(f.rate, 24); out.writeUInt32LE(f.rate * 2, 28); out.writeUInt16LE(2, 32); out.writeUInt16LE(16, 34);
    out.write("data", 36, "ascii"); out.writeUInt32LE(frames * 2, 40);
    return { bytes: out, converted: true, note: `原文件 ${bits} 位/${ch} 声道，已转 16 位单声道再发` };
  }

  // 把嗓子合成好的 WAV 作为 QQ 私聊语音条发出去。私聊回复里的 [[voice:…]] 只在网页里渲染播放器，
  // QQ 端要语音条得走 QQ 插件的出站语音接口（qq.sendMedia 的 voice 段，需要 QQ ≥ 0.23）。
  // 上一次语音条发送的动作（按 会话|收件人|音频哈希）：结果未知时，同一动作用原参数重试要沿用同一个 actionId。
  const voiceSendMem = new Map<string, { actionId: string; status: string }>();
  ctx.tools.register({
    name: "voice_send_qq",
    description:
      "把嗓子合成好的 WAV 作为 QQ 私聊语音条发给当前好友（QQ 插件的语音出站接口；需要 QQ ≥ 0.23 且会话有完全权限）。"
      + "默认发给当前私聊会话的好友，也可给 userId 指定。返回 QQ 的真实发送回执：status=sent 且 confirmed=true 才算确认发出；"
      + "结果未知时不要换 actionId 重发。不是 16 位 PCM 单声道的 WAV（24 位、EXTENSIBLE、多声道等）会自动转成 16 位单声道再发。",
    schema: {
      type: "object",
      properties: {
        path: { type: "string", description: "WAV 完整路径（只认嗓子 data 目录下的文件）" },
        userId: { type: "string", description: "可选：收件人 QQ 号，省略用当前私聊会话的发送者" },
        actionId: { type: "string", description: "可选：稳定动作 ID；同一个动作重试保持同一个 ID" },
      },
      required: ["path"],
    },
    danger: "ask",
    run: safe(async (args: any, session: any) => {
      const raw = String(args?.path ?? "").trim();
      if (!raw) throw new Error("缺少语音路径");
      const target = resolve(raw);
      const dataRoot = resolve(HERE, "data");
      if (!(target === dataRoot || target.startsWith(dataRoot + sep))) throw new Error("路径不在允许范围（只认嗓子 data 目录里的文件）");
      if (!/\.wav$/i.test(target)) throw new Error("只发 WAV 语音（QQ 语音条要 WAV）");
      const st = statSync(target);
      if (!st.isFile()) throw new Error("不是文件");
      if (st.size > 25 * 1024 * 1024) throw new Error("语音超过 25 MiB，QQ 语音条发不了");
      const rawBytes = await readFile(target);
      const wav = toSendableWav(rawBytes);
      const bytes = wav.bytes;
      const id = createHash("sha256").update(bytes).digest("hex");
      const qq: any = (ctx as any).get?.("qq");
      if (!qq || qq.outboundVoiceApiVersion !== "1.0.0")
        throw new Error("QQ 插件不支持私聊语音条（要 0.23.0+，且 QQ 接入已启用）");
      const pick = (k: string) => (typeof session?.[k] === "string" ? String(session[k]).trim() : "");
      const peer = pick("peer");
      const sessionId = pick("id");
      if (!sessionId) throw new Error("缺少会话 id");
      let userId = String(args?.userId ?? "").trim();
      if (!userId) {
        // 只在能确认是 QQ 私聊的会话里自动取收件人（channel=qq 且 peer=direct:号码）；其它会话必须显式给 userId。
        if (pick("channel").toLowerCase() !== "qq" || !/^direct:\d+$/.test(peer))
          throw new Error("拿不到收件 QQ 号：当前不是可确认的 QQ 私聊会话；要发请显式给 userId");
        userId = peer.slice(7);
      }
      if (!/^\d{5,12}$/.test(userId)) throw new Error("收件 QQ 号无效：给 5–12 位数字的 userId");
      const memKey = `${sessionId}|${userId}|${id}`;
      const prevSend = voiceSendMem.get(memKey);
      let actionId = String(args?.actionId ?? "").trim();
      let reusedAction = false;
      if (!actionId) {
        if (prevSend && prevSend.status === "uncertain") { actionId = prevSend.actionId; reusedAction = true; }
        else actionId = `voice-${id.slice(0, 16)}-${Date.now().toString(36)}`;
      }
      const receipt: any = await qq.sendMedia({
        sessionId, userId, actionId,
        ...(session?.personaId ? { personaId: String(session.personaId) } : {}),
        parts: [{ type: "voice", id, mime: "audio/wav", base64: bytes.toString("base64") }],
      }, { signal: ctx.signal });
      const summary = JSON.stringify(receipt ?? null).slice(0, 300);
      const sentOk = receipt?.status === "sent" && receipt?.confirmed === true;
      voiceSendMem.delete(memKey);
      voiceSendMem.set(memKey, { actionId, status: sentOk ? "sent" : receipt?.status === "uncertain" ? "uncertain" : "failed" });
      while (voiceSendMem.size > 200) voiceSendMem.delete(voiceSendMem.keys().next().value as string);
      if (sentOk) {
        const parts: any[] = Array.isArray(receipt?.parts) ? receipt.parts : [];
        const mid = parts.find((p: any) => p && p.messageId)?.messageId ?? receipt?.receipts?.[0]?.messageId ?? receipt?.messageId ?? "?";
        return `语音条已发出：${basename(target)} → ${userId}（消息 ID ${mid}，动作 ${actionId}${wav.converted ? "，" + wav.note : ""}）`;
      }
      if (receipt?.status === "uncertain")
        return `发送结果未知（动作 ${actionId}${reusedAction ? "，沿用上次结果未知的动作" : ""}）：${summary}。`
          + `不要换动作 ID 重发：同一动作重试请原样传 actionId:"${actionId}"；不传 actionId 用同样参数再试也会沿用这个动作 ID。`;
      return `没发出去（${receipt?.status ?? "无回执"}）：${summary}`;
    }),
  });

  // 给耳朵插件调用的入口：耳朵说完话拿到回复，交到这里念出来。
  // "F9 说完自动念"这件事归耳朵，念的实现归嗓子，两个插件各管一段。
  ctx.tools.register({
    name: "mouth_say",
    description:
      "把一段文字念出来：自动去掉代码块、表格、图片标记、链接和文件路径，长文按句子分段播放。由耳朵插件在拿到回复后调用。",
    schema: {
      type: "object",
      properties: { text: { type: "string", description: "要念的内容" } },
      required: ["text"],
    },
    danger: "safe",
    run: safe(async (args: any) => {
      const cfg = await reload();
      const text = String(args?.text ?? "").trim();
      if (!text) return "没做：没有文本。";
      if (!cfg.enabled) return "嗓子的「念出来」是关着的，没出声。";
      enqueue(text);
      return "已交给嗓子念。";
    }),
  });

  ctx.tools.register({
    name: "gsv_status",
    description: "查语音服务在不在：端口通不通、占用端口的 PID 是哪些。",
    schema: { type: "object", properties: {} },
    danger: "safe",
    run: safe(async () => {
      const s = await engineStatus(await reload());
      if (!s.sidecar) return `绑定引擎${s.open ? "在运行" : "连不上"}（${s.host}:${s.port}）`;
      const sc = s.sidecar.open
      ? s.sidecar.ready
        ? `在跑且已就绪（预热 ${s.sidecar.warm_ms ?? "?"} ms）`
        : "在跑，还在预热（这时合成会 503/500）"
      : s.sidecar.configured
        ? "没起"
        : "没配";
      if (!s.open) return `未在运行（${s.host}:${s.port} 连不上）；文本前端${sc}（端口 ${s.sidecar.port}）`;
      return `在运行（${s.host}:${s.port}），PID：${s.pids.join(", ") || "查不到"}；文本前端${sc}（端口 ${s.sidecar.port}）`;
    }),
  });

  ctx.tools.register({
    name: "gsv_start",
    description:
      "按配置拉起语音服务（gsv_server.exe），默认不等模型加载完就返回。wait 为 true 时等 /health 报 ready，最多 3 分钟。",
    schema: {
      type: "object",
      properties: { wait: { type: "boolean", description: "是否等到 /health 报 ready，默认 false" } },
    },
    danger: "ask",
    run: safe(async (args: any) => {
      const cfg = await reload();
      const target = engineTarget(cfg);
      const g = target.launch;
      const r = await startEngine(target);
      if (!r.started) {
        const sc: any = (r as any).sidecar;
        if (sc?.started) {
          const side = await waitSidecar(g, g.start_wait_ms);
          return side.ready
            ? `引擎本来就在跑（${g.host}:${g.port}）；文本前端刚才没在，已经补起并就绪（端口 ${sc.port}，预热 ${side.health?.warm_ms ?? "?"} ms）。`
            : `引擎本来就在跑（${g.host}:${g.port}）；文本前端刚才没在，补起来了但 ${Math.round(g.start_wait_ms / 1000)} 秒内没报 ready（端口 ${sc.port}），这时英文和多语种合成会 503/500。`;
        }
        return `没做：${r.reason}${sc && sc.reason ? `（文本前端：${sc.reason}）` : ""}`;
      }
      const scNote = r.sidecar?.started ? `，文本前端也起了（端口 ${r.sidecar.port}）` : `，文本前端没起：${r.sidecar?.reason ?? "未知"}（它不在，英文和多语种会 500）`;
      if (args?.wait !== true) return `已拉起（pid=${r.pid ?? "?"}）${scNote}，模型加载要几十秒，用 gsv_status 看。`;
      const up = await waitEngine(g, g.start_wait_ms);
      if (!up.portUp) return `已拉起，但 ${Math.round(g.start_wait_ms / 1000)} 秒内端口还没通，看日志 ${g.log}`;
      if (!up.ready) return `端口通了，但引擎没报 ready（${JSON.stringify(up.health)}），看日志 ${g.log}`;
      // 引擎 ready 不等于能合成：文本前端还在预热时 /g2p 会 503。这里是等两端都 ready 才说「已就绪」。
      const side = await waitSidecar(g, g.start_wait_ms);
      if (side.configured && !side.ready) {
        return `引擎已就绪（${g.host}:${g.port}），但文本前端 ${Math.round(g.start_wait_ms / 1000)} 秒内没报 ready（端口 ${side.port}，最后一次读数 ${JSON.stringify(side.health)}），这时英文和多语种合成会 503/500。看日志 ${g.log}`;
      }
      const scState = side.ready
        ? `，文本前端已就绪（预热 ${side.health?.warm_ms ?? "?"} ms）`
        : "，没配文本前端（英文和多语种会 500）";
      const synced = await syncRefer(cfg, target.base, true);
      const { error } = referStatus(cfg, target.base);
      return `已就绪（${g.host}:${g.port}）${scState}${synced ? "，默认音色已同步" : error ? `，默认音色没同步上：${error}` : ""}`;
    }),
  });

  ctx.tools.register({
    name: "gsv_stop",
    description:
      "按端口找 PID 并结束语音服务进程（连子进程一起）。只停本实例亲手拉起来的那些；旧版登记缺启动时间时会拒绝，把 PID 填进 trust_pid 人工确认一次。",
    schema: {
      type: "object",
      properties: {
        trust_pid: {
          type: ["number", "array"],
          items: { type: "number" },
          description: "人工确认过的 PID（可给一个或多个）：路径和端口都对得上才补登记，然后照常停。",
        },
      },
    },
    danger: "ask",
    run: safe(async (args: any) => {
      await reload();
      const raw = args?.trust_pid;
      const trust = (Array.isArray(raw) ? raw : raw === undefined || raw === null ? [] : [raw])
        .map((one: any) => Number(one))
        .filter((one: number) => Number.isSafeInteger(one) && one > 0);
      const r = await gsvStop(g, trust);
      referSync = { ok: false, at: 0, key: "", error: "发出停止请求后需重新同步默认音色" };
      return stopMessage(r, g);
    }),
  });

  // ── 网页 ──────────────────────────────────────────────
  ctx.web.page(
    "/plugins/voice-gsv/",
    async (_req: any, res: any) => {
      const cfg = await reload().catch((error: any) => {
        ctx.logger.warn(`嗓子设置页：${error?.message ?? error}`);
        return null;
      });
      if (!cfg) {
        res.writeHead(503, { "Content-Type": "text/plain; charset=utf-8", "Cache-Control": "no-store" });
        return res.end("嗓子配置读取失败，请检查配置后刷新。");
      }
      const state = await engineStatus(cfg).catch((error: any) => {
        ctx.logger.warn(`嗓子设置页：${error?.message ?? error}`);
        return null;
      });
      const status = { open: state?.open ?? false, pids: state?.pids ?? [], earInstalled: await hasEar(ctx.tools) };
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" });
      let ttsModels: any[] = [];
      try {
        ttsModels = ctx.models.list("tts");
      } catch (error: any) {
        ctx.logger?.warn?.(`嗓子设置页：读不到宿主 TTS 模型列表：${String(error?.message ?? error)}`);
        ttsModels = [];
      }
      let chatModels: any[] = [];
      try {
        chatModels = ctx.models.list("chat");
      } catch (error: any) {
        ctx.logger?.warn?.(`嗓子设置页：读不到宿主对话模型列表：${String(error?.message ?? error)}`);
      }
      // 状态栏显示绑定目标，监听地址表单仍保留本机启动配置。
      let aboutHtml = "";
      try {
        aboutHtml = mdToHtml(readFileSync(join(HERE, "README.md"), "utf8"));
      } catch (error: any) {
        ctx.logger?.warn?.(`嗓子设置页：读不到 README.md：${String(error?.message ?? error)}`);
      }
      let html = renderPage(cfg, status, ttsModels, aboutHtml, chatModels);
      if (!state || !state.sidecar) {
        const label = state
          ? `绑定引擎${state.open ? "在运行" : "连不上"}（${state.host}:${state.port}）`
          : "绑定模型不可用，请检查模型配置";
        html = html.replace(/(id="state">)[^<]*/, (_, tag) => tag + label);
      }
      res.end(html);
    },
    { title: "嗓子", navigation: true },
  );

  ctx.web.api("/plugins/voice-gsv/status", async (_req: any, res: any) => {
    try {
      const cfg = await reload();
      const { base, ...status } = await engineStatus(cfg);
      return replyJson(res, 200, {
        ok: true,
        status,
        referSync: referStatus(cfg, base),
        voiceWarning: staleVoice(cfg),
      });
    } catch (error: any) {
      return replyJson(res, 500, { ok: false, error: error?.message ?? String(error) });
    }
  });

  ctx.web.api("/plugins/voice-gsv/start", async (_req: any, res: any) => {
    try {
      const target = engineTarget(await reload());
      const g = target.launch;
      const r = await startEngine(target);
      return replyJson(res, 200, {
        ok: true,
        started: r.started,
        message: r.started
          ? `已发出启动命令（pid=${r.pid ?? "?"}）。模型加载要几十秒，稍后刷新状态。日志：${g.log}`
          : `没有启动：${r.reason}`,
      });
    } catch (error: any) {
      return replyJson(res, 500, { ok: false, error: error?.message ?? String(error) });
    }
  });

  ctx.web.api("/plugins/voice-gsv/stop", async (req: any, res: any) => {
    try {
      await reload();
      const body: any = await readBody(req);
      const trust = (Array.isArray(body?.trust_pid) ? body.trust_pid : body?.trust_pid === undefined || body?.trust_pid === null ? [] : [body.trust_pid])
        .map((one: any) => Number(one))
        .filter((one: number) => Number.isSafeInteger(one) && one > 0);
      const r = await gsvStop(g, trust);
      referSync = { ok: false, at: 0, key: "", error: "发出停止请求后需重新同步默认音色" };
      return replyJson(res, 200, {
        ok: true,
        stopped: r.stopped,
        message: stopMessage(r, g),
      });
    } catch (error: any) {
      return replyJson(res, 500, { ok: false, error: error?.message ?? String(error) });
    }
  });

  // 把当前音色设成引擎的默认参考音。引擎重启后要重设一次；正常由 speakOne / gsv_start 自动做。
  ctx.web.api("/plugins/voice-gsv/sync-refer", async (_req: any, res: any) => {
    try {
      const cfg = await reload();
      const base = localBase(cfg);
      await syncRefer(cfg, base, true);
      const current = referStatus(cfg, base);
      return replyJson(res, 200, {
        ok: true,
        synced: current.ok,
        referSync: current,
      });
    } catch (error: any) {
      return replyJson(res, 500, { ok: false, error: error?.message ?? String(error) });
    }
  });

  const sayHandler = async (req: any, res: any) => {
    try {
      const body = await readBody(req);
      const text = String(body?.text ?? "").trim();
      if (!text) return replyJson(res, 400, { ok: false, error: "没有要念的文字" });
      // 可选的 voice：调用方指定「名字」或「名字@情绪」；空 = 跟配置走（本色）。
      const voiceWant = String(body?.voice ?? "").trim() || undefined;
      await reload();
      if (busy || queue.length) {
        if (cfg.interrupt_reading) {
          // 勾了「新的顶掉旧的」：先同步占号，再掐旧的，最后等旧的那句真没了，免得两句叠响。
          // 占号排在 await 之前，并发的两条请求才会一个留下、另一个被判 CANCELLED。
          const { mine, halted } = beginSpeech();
          await halted;
          await waitIdle(mine);
          if (mine !== gen) throw new Error(CANCELLED);
          if (busy) {
            // 旧的合成请求还没回来，收手要几百毫秒到几秒。等不到就交给队列，
            // 别让这一句凭空消失——它已经被掐掉一次了，不该再吃掉第二条。
            enqueuePending(text, undefined, voiceWant);
            return replyJson(res, 200, { ok: true, queued: true, text: "上一段还在收尾，这一句排在它后面接着念。" });
          }
        } else {
          ctx.logger?.warn?.("念话请求", { status: "busy", chars: text.length });
          return replyJson(res, 409, { ok: false, error: "上一段还在念，等它念完" });
        }
      }
      busy = true;
      try {
        ctx.logger?.info?.("念话请求", { status: "start", chars: text.length, preview: text.slice(0, 40) });
        const r = await speakText(text, undefined, voiceWant);
        ctx.logger?.info?.("念话请求", { status: "ok", chars: r.chars, segments: r.segments, ms: r.ms });
        return replyJson(res, 200, r);
      } finally {
        busy = false;
        if (queue.length) pump();
      }
    } catch (error: any) {
      const msg = String(error?.message ?? error);
      if (msg === CANCELLED) return replyJson(res, 200, { ok: false, cancelled: true, error: "这一段被新的一句顶掉了" });
      ctx.logger?.warn?.("念话请求", { status: "fail", error: msg });
      return replyJson(res, 500, { ok: false, error: msg });
    }
  };
  // 宿主只允许本插件 id 下的路由，所以没法保留旧的 /plugins/mouth/say 别名；
  // 聊天页那颗「念」按钮已经跟着改成打这一条。
  ctx.web.api("/plugins/voice-gsv/say", sayHandler);

  ctx.web.api("/plugins/voice-gsv/test", async (_req: any, res: any) => {
    try {
      await reload();
      if (busy || queue.length) {
        if (cfg.interrupt_reading) {
          const { mine, halted } = beginSpeech();
          await halted;
          await waitIdle(mine);
          if (mine !== gen) throw new Error(CANCELLED);
          if (busy) {
            enqueuePending("嗓子通了，我是勘。这句话是用来试音色的。");
            return replyJson(res, 200, { ok: true, queued: true, text: "上一段还在收尾，试音句排在它后面念。" });
          }
        } else return replyJson(res, 409, { ok: false, error: "上一段还在念，等它念完" });
      }
      busy = true;
      try {
        const r = await speakText("嗓子通了，我是勘。这句话是用来试音色的。");
        return replyJson(res, 200, { ...r, text: `念完了：${r.segments} 段，${r.chars} 字，用时 ${(r.ms / 1000).toFixed(1)} 秒。` });
      } finally {
        busy = false;
        if (queue.length) pump();
      }
    } catch (error: any) {
      if (error?.message === CANCELLED) return replyJson(res, 200, { ok: false, cancelled: true, error: "这一段被新的一句顶掉了" });
      return replyJson(res, 500, { ok: false, error: error?.message ?? String(error) });
    }
  });

  // 调音台：手动合成一句，参数对齐引擎 /docs 的 TtsRequest。返回 wav 路径和 /api/media 地址。
  // 留空的参数不传，让引擎用它自己的默认值——不替它编默认值。
  ctx.web.api("/plugins/voice-gsv/tune", async (req: any, res: any) => {
    try {
      const body: any = await readBody(req);
      await reload();
      const text = String(body?.text ?? "").trim().slice(0, 300);
      if (!text) return replyJson(res, 400, { ok: false, error: "没有要合成的文字" });
      if (!engineIsLocal(cfg)) return replyJson(res, 400, { ok: false, error: "调音台只走本地引擎；云端请用「念出来」那页" });
      const target = engineTarget(cfg);
      const typedVoice = String(body?.voice ?? "").trim() || undefined;
      const voiceName = await resolveTone(cfg, text, typedVoice);
      const picked = resolveVoice(cfg, voiceName);
      if (!picked.ref_audio) throw new Error("没配参考音频，念不了");
      const pickNum = (value: any, min: number, max: number, int = false): number | undefined => {
        if (value === undefined || value === null || value === "") return undefined;
        const n = Number(value);
        if (!Number.isFinite(n)) return undefined;
        const clamped = Math.min(max, Math.max(min, n));
        return int ? Math.round(clamped) : Math.round(clamped * 100) / 100;
      };
      const payload: Record<string, unknown> = {
        text,
        text_lang: /^(auto|zh|en|ja|ko|yue)$/.test(String(body?.text_lang ?? "")) ? String(body.text_lang) : cfg.text_lang,
        text_split_method: /^cut[0-5]$/.test(String(body?.text_split_method ?? "")) ? String(body.text_split_method) : "cut5",
        media_type: "wav",
        speed_factor: pickNum(body?.speed, 0.5, 2) ?? (picked.params?.speed ?? (Number(cfg.speed) || 1.1)),
        sample_steps: pickNum(body?.sample_steps, 0, 32, true) ?? (picked.params?.sample_steps ?? (Number(cfg.sample_steps) || 4)),
        seed: pickNum(body?.seed, -1, 2147483647, true) ?? -1,
        ref_audio_path: picked.ref_audio,
        prompt_lang: picked.prompt_lang,
        prompt_text: picked.prompt_text,
      };
      const optional: [string, number, number, boolean][] = [
        ["temperature", 0, 2, false],
        ["top_p", 0, 1, false],
        ["top_k", 0, 200, true],
        ["cfg_rate", 0, 3, false],
        ["repetition_penalty", 0, 5, false],
        ["fragment_interval", 0, 3, false],
      ];
      for (const [key, min, max, int] of optional) {
        const value = pickNum(body?.[key], min, max, int) ?? picked.params?.[key];
        if (value !== undefined) payload[key] = value;
      }
      if (/^(off|auto|f4|f8|f16)$/.test(String(body?.dbcache ?? ""))) payload.dbcache = String(body.dbcache);
      if (/^[012]$/.test(String(body?.dit_uncond_reuse ?? ""))) payload.dit_uncond_reuse = Number(body.dit_uncond_reuse);
      if (String(cfg.voice ?? "").trim()) payload.voice = String(cfg.voice).trim();
      const started = Date.now();
      activeSynth += 1;
      let buf: Buffer;
      try {
        await ensureEngine(cfg);
        if (!(await portOpen(target.port, target.host))) throw new Error(`GPT-SoVITS 没在跑（${target.host}:${target.port}）`);
        buf = await postTts(cfg, target.base, payload);
        lastEngineUse = Date.now();
        // 尾部兜底：收尾没有一路衰减到近零就换 seed 再打一次，取更干净那份
        for (let i = 0; i < 2 && !tailClean(buf); i += 1) {
          const b2 = await postTts(cfg, target.base, { ...payload, seed: Math.floor(Math.random() * 2147483646) + 1 });
          if (tailScoreOf(b2) < tailScoreOf(buf)) buf = b2;
        }
        if (!tailClean(buf)) buf = forceTailDecay(buf);
        buf = padTailSilence(buf, cfg.tail_silence_ms);
      } finally {
        activeSynth -= 1;
      }
      const file = await saveWav(cfg, buf);
      const info = inspectWav(file);
      return replyJson(res, 200, {
        ok: true,
        file,
        url: "/api/media?path=" + encodeURIComponent(file),
        ms: Date.now() - started,
        bytes: buf.length,
        seconds: info ? Number(info.seconds.toFixed(2)) : null,
        voice: picked.name || "",
        params: payload,
      });
    } catch (error: any) {
      return replyJson(res, 500, { ok: false, error: error?.message ?? String(error) });
    }
  });

  // 自动造一条情绪：库里没有就找素材 → 试合成 → 入库。勘 2026-12-18
  ctx.web.api("/plugins/voice-gsv/tone/ensure", async (req: any, res: any) => {
    try {
      const body: any = await readBody(req);
      const r = await ensureTone(String(body?.base ?? ""), String(body?.tone ?? ""), String(body?.hint ?? ""));
      return replyJson(res, r.ok ? 200 : 400, r);
    } catch (error: any) {
      return replyJson(res, 500, { ok: false, reason: String(error?.message ?? error) });
    }
  });

  // 新造情绪的账本：给「情绪」页的「新造情绪记录」看。最近 80 条倒序；带上现在库里还留不留着这条、试音样本还在不在、失败冷却还剩多久。勘 2026-12-21
  ctx.web.api("/plugins/voice-gsv/tone/log", async (_req: any, res: any) => {
    try {
      const cur = (await reload().catch(() => null)) ?? cfg;
      const list: any[] = Array.isArray(cur.voices) ? cur.voices : [];
      const has = (base: string, tone: string) => list.some((v: any) => String(v?.name ?? "").trim() === base && String(v?.tone ?? "").trim() === tone);
      await Promise.all([coolReady, toneLogChain]);
      const arr = await readToneJson(TONE_LOG_FILE);
      const entries = arr.slice(-80).reverse().map((e: any) => {
        const base = String(e?.base ?? "");
        const tone = String(e?.tone ?? "");
        const tried = toneEnsureTried.get(toneKey(base, tone));
        const coolLeft = e?.ok === false && tried && tried.at === e.at ? Math.max(0, tried.coolMs - (Date.now() - tried.at)) : 0;
        const sample = String(e?.sample ?? "");
        const sampleName = validSampleName(sample) ? sample : "";
        return {
          at: Number(e?.at) || 0,
          base, tone,
          ok: e?.ok === true,
          how: String(e?.how ?? ""),
          ms: Number(e?.ms) || 0,
          text: String(e?.text ?? ""),
          kw: Array.isArray(e?.kw) ? (e.kw as any[]).map((x) => String(x ?? "")).filter(Boolean).slice(0, 12) : [],
          kwFiltered: e?.kwFiltered === true,
          kwFilter: e?.kwFilter === "model" || e?.kwFilter === "skipped" || e?.kwFilter === "failed" ? e.kwFilter : (e?.kwFiltered === true ? "model" : "failed"),
          seconds: Number.isFinite(Number(e?.seconds)) ? Number(e.seconds) : null,
          reason: String(e?.reason ?? ""),
          sample: sampleName,
          hasSample: !!sampleName && existsSync(join(TONE_SAMPLE_DIR, sampleName)),
          exists: has(base, tone),
          cooling: coolLeft > 0,
          coolLeftMs: coolLeft,
          applied: e?.applied === true,
          appliedText: String(e?.appliedText ?? ""),
          reviewed: e?.reviewed === true,
        };
      });
      return replyJson(res, 200, { ok: true, entries });
    } catch (error: any) {
      return replyJson(res, 500, { ok: false, error: String(error?.message ?? error) });
    }
  });

  // 已阅：给账本里一条打 reviewed=true，页面把它从「待看」收进「历史」。不动 voices、不删文件。勘 2026-12-21
  ctx.web.api("/plugins/voice-gsv/tone/review", async (req: any, res: any) => {
    try {
      const body: any = await readBody(req);
      const at = Number(body?.at) || 0;
      const base = String(body?.base ?? "").trim();
      const tone = String(body?.tone ?? "").trim();
      if (!at && !(base && tone)) return replyJson(res, 400, { ok: false, error: "缺要标已阅的条目" });
      let marked = 0;
      await editToneLog(arr => {
        for (const e of arr) {
          const hit = (!at || Number(e?.at) === at) && (!base || e?.base === base) && (!tone || e?.tone === tone);
          if (!hit) continue;
          if (e.reviewed !== true) { e.reviewed = true; marked += 1; }
        }
        return marked > 0;
      });
      return replyJson(res, 200, { ok: true, marked });
    } catch (error: any) {
      return replyJson(res, 500, { ok: false, error: String(error?.message ?? error) });
    }
  });

  // 撤掉一条自动造出来的情绪：从 config 的 voices 删掉这一条，清掉 cand 里那份参考音（只认 cand 目录）和试音样本。
  ctx.web.api("/plugins/voice-gsv/tone/remove", async (req: any, res: any) => {
    try {
      const body: any = await readBody(req);
      const base = String(body?.base ?? "").trim();
      const tone = String(body?.tone ?? "").trim();
      if (!base || !tone) return replyJson(res, 400, { ok: false, error: "缺音色名或情绪名" });
      if (!/^[A-Za-z0-9\u4e00-\u9fff_-]{1,40}$/.test(base) || !/^[A-Za-z0-9\u4e00-\u9fff_-]{1,16}$/.test(tone)) {
        return replyJson(res, 400, { ok: false, error: "音色名或情绪名不对" });
      }
      let wavDeleted = false;
      const deletedSamples: string[] = [];
      let reviewed = 0;
      const removed = await withConfigWrite(async () => {
        const cur = await readSettings();
        const list: any[] = Array.isArray(cur.voices) ? cur.voices : [];
        const hit = list.find(v => String(v?.name ?? "").trim() === base && String(v?.tone ?? "").trim() === tone);
        const ref = String(hit?.ref_audio ?? "");
        const root = allowDirs({ ...DEFAULTS.gsv, ...cur.gsv })[0];
        const file = resolve(ref);
        const dir = dirname(file);
        if (hit) {
          // 同名项可能已换成手工参考音，不能据旧账本撤掉替换项。
          const stem = `${base}_tone_${tone}`;
          const name = basename(file);
          const expected = root && resolve(root, "cand");
          if (!expected || !(IS_WIN ? samePath(dir, expected) : dir === expected) || !name.startsWith(stem) ||
              !/^(?:_\d+)?\.wav$/i.test(name.slice(stem.length))) return null;
          try {
            await checkToneDir(dir);
            if (!(await lstat(file)).isFile()) return null;
          } catch (error: any) { if (error.code !== "ENOENT") throw error; }
          const next = { ...cur, voices: list.filter(v => v !== hit) };
          await ctx.config.save("config.json", next);
          if (!usesRef(next, file)) {
            try { await unlink(file); wavDeleted = true; }
            catch (error: any) { if (error.code !== "ENOENT") ctx.logger.warn(`参考音未删除：${error.message}`); }
          }
        }
        await editToneLog(async arr => {
          for (const e of arr) {
            if (e?.base !== base || e?.tone !== tone) continue;
            if (e.reviewed !== true) { e.reviewed = true; reviewed++; }
            const sn = String(e.sample ?? "");
            if (!validSampleName(sn) || !sn.endsWith(`_${base}_tone_${tone}.wav`)) continue;
            try {
              await checkToneDir(TONE_SAMPLE_DIR);
              await unlink(join(TONE_SAMPLE_DIR, sn));
              deletedSamples.push(sn);
            } catch (error: any) { if (error.code !== "ENOENT") ctx.logger.warn(`样本未删除：${error.message}`); }
          }
          return reviewed > 0;
        });
        return !!hit;
      });
      if (removed === null) return replyJson(res, 400, { ok: false, error: "参考音不在 cand 目录内或不是自动生成的文件，未撤掉" });
      if (removed) await reload().catch(() => null);
      return replyJson(res, 200, { ok: true, removed, wavDeleted, deletedSamples, reviewed });
    } catch (error: any) {
      return replyJson(res, 500, { ok: false, error: String(error?.message ?? error) });
    }
  });

  // 把新造情绪的识别词写进 semi 词表：半自动，页面点了才写。按情绪合并去重；semi_words 为空（用内置表）时先从内置那份抄起，别把原表丢了。勘 2026-12-21
  ctx.web.api("/plugins/voice-gsv/tone/kw", async (req: any, res: any) => {
    try {
      const body: any = await readBody(req);
      const tone = String(body?.tone ?? "").trim();
      if (normToneMode(tone) || !/^[A-Za-z0-9\u4e00-\u9fff_-]{1,16}$/.test(tone)) return replyJson(res, 400, { ok: false, error: "情绪名不对" });
      const rawWords = Array.isArray(body?.words) ? body.words : typeof body?.words === "string" ? body.words.split(/[,，、;；\s]+/).filter(Boolean) : [];
      const wordsIn: string[] = rawWords.map((w: any) => typeof w === "string" ? w.trim() : "");
      if (!wordsIn.length || wordsIn.some(w => !/^[A-Za-z0-9\u4e00-\u9fff_-]{2,12}$/.test(w) && w !== tone)) {
        return replyJson(res, 400, { ok: false, error: "请填情绪名或 2–12 字的识别词，只许中文、字母、数字、_ 与 -" });
      }
      const added = await withConfigWrite(async () => {
        const cur = await readSettings();
        const src = String(cur.semi_words ?? "").trim() || SEMI_WORDS_DEFAULT;
        const lines = src.split(/\r?\n/).map((x) => x.trim()).filter(Boolean);
        const have = new Set<string>();
        let lineIdx = -1;
        for (let i = 0; i < lines.length; i++) {
          const m = lines[i].match(/^([^:：]+)[:：](.*)$/);
          if (!m || m[1].trim().toLowerCase() !== tone.toLowerCase()) continue;
          if (lineIdx < 0) lineIdx = i;
          for (const w of m[2].split(/[,，、;；\s]+/)) if (w) have.add(w.toLowerCase());
        }
        const fresh: string[] = [];
        for (const w of wordsIn) {
          if (have.has(w.toLowerCase())) continue;
          have.add(w.toLowerCase());
          fresh.push(w);
        }
        if (!fresh.length) return [];
        if (lineIdx < 0) lines.push(tone + ": " + fresh.join(", "));
        else lines[lineIdx] += (/[:：]$/.test(lines[lineIdx]) ? " " : ", ") + fresh.join(", ");
        const nextText = lines.join("\n");
        if (nextText.length > 4000 || /[<>]/.test(nextText)) return null;
        await ctx.config.save("config.json", { ...cur, semi_words: nextText });
        return fresh;
      });
      if (!added) return replyJson(res, 400, { ok: false, error: "识别词全表太长（超过 4000 字）或含不支持的字符" });
      if (added.length) await reload().catch(() => null);
      return replyJson(res, 200, { ok: true, added, tone });
    } catch (error: any) {
      return replyJson(res, 500, { ok: false, error: String(error?.message ?? error) });
    }
  });

  // 语音规则 + 清洗（2026-12-22 从子插件 sub/hub 迁进来）。只是「问一句」，不拦发送。
  ctx.web.api("/plugins/voice-gsv/api/clean", async (req: any, res: any) => {
    try {
      const body: any = await readBody(req);
      const raw = String(body?.text ?? "");
      const cleaned = cleanReply(raw);
      const cfg = await reload();
      const countIn = Math.trunc(Number(body?.count ?? 1));
      const count = Number.isFinite(countIn) && countIn >= 1 ? countIn : 1;
      const rollIn = Number(body?.roll);
      const roll = body?.roll !== undefined && body?.roll !== null && body?.roll !== "" && Number.isFinite(rollIn)
        ? Math.max(0, Math.min(99.999, rollIn))
        : Math.random() * 100;
      const gate = applyNoEnglish(cfg.voice_policy, cleaned.text, String(body?.user_text ?? ""));
      const verdict = evaluatePolicy(cfg.voice_policy, gate.text, count, { roll });
      return replyJson(res, 200, {
        ok: true,
        data: {
          raw,
          text: gate.text,
          removed: cleaned.removed,
          english: { enabled: gate.enabled, allowed: gate.allowed, removed: gate.removed },
          verdict: { send_voice: verdict.sendVoice, reason: verdict.reason },
          roll,
          count,
          policy_text: describePolicy(cfg.voice_policy),
          busy_other: busyByOther(),
        },
      });
    } catch (error: any) {
      return replyJson(res, 500, { ok: false, error: `清洗失败：${error?.message ?? String(error)}` });
    }
  });

  ctx.web.api("/plugins/voice-gsv/save", async (req: any, res: any) => {
    try {
      const body = await readBody(req);
      const { top, gsv } = sanitize(body);
      if (!Object.keys(top).length && !Object.keys(gsv).length) throw new Error("没有可保存的字段");
      // 跟造情绪的入库/回滚排同一条队：各读了一份旧配置再整份写回，会互相盖掉。
      const merged = await withConfigWrite(async () => {
        const saved = await readSettings();
        // 页面编辑库/词表时带上打开时的值。旧调用方仍可按原格式显式替换。
        if (Array.isArray(top.voices) && top.voices.length > Math.max(40, saved.voices?.length ?? 0)) {
          throw new Error("音色库超过 40 条，请先精简再添加");
        }
        const previous = body?.previous;
        if (top.voices && Array.isArray(previous?.voices)) {
          const snapshot = (voices: any[]) => JSON.stringify(sanitize({ voices }).top.voices);
          if (snapshot(previous.voices) !== snapshot(saved.voices ?? [])) throw new Error("音色库已变化，请刷新后再编辑");
        }
        if ("semi_words" in top && typeof previous?.semi_words === "string") {
          const words = (s: string) => (String(s || "").trim() || SEMI_WORDS_DEFAULT).replace(/\r\n/g, "\n");
          if (words(previous.semi_words) !== words(saved.semi_words)) throw new Error("识别词表已变化，请刷新后再编辑");
        }
        const next: any = { ...saved, ...top };
        if (Object.keys(gsv).length) next.gsv = { ...((saved?.gsv as any) ?? {}), ...gsv };
        // 旧配置里存着的坏值存不进 top，但会留在 next 里；写盘前顺手纠回默认。
        next.out_keep_days = cleanLimit(next.out_keep_days, DEFAULTS.out_keep_days, 365);
        next.out_max_files = cleanLimit(next.out_max_files, DEFAULTS.out_max_files, 200000);
        next.tail_silence_ms = cleanTailSilence(next.tail_silence_ms);
        next.fragment_interval = cleanFragmentInterval(next.fragment_interval);
        next.speak_part_chars = cleanSpeakPartChars(next.speak_part_chars);
        await ctx.config.save("config.json", next);
        if (top.auto_ensure_tone === false) toneGateVersion++;
        return next;
      });
      await reload();
      return replyJson(res, 200, { ok: true, saved: [...Object.keys(top), ...Object.keys(gsv).map((k) => "gsv." + k)], effective: { out_keep_days: merged.out_keep_days, out_max_files: merged.out_max_files } });
    } catch (error: any) {
      return replyJson(res, 400, { ok: false, error: error?.message ?? String(error) });
    }
  });

  // 音色页「上传 wav」：前端把文件读成 base64 发过来，写到第一个 --allow-path 目录（参考音目录）。
  // 只收 wav、上限 20 MB；同名不覆盖，自动加 -1/-2 后缀。不碰别处的文件。
  ctx.web.api("/plugins/voice-gsv/upload-ref", async (req: any, res: any) => {
    try {
      // 读 body 之前先看 Content-Length：base64 后 20MB 的 wav 大约 27MB，超过 30MB 直接拒，别整包读进内存
      const declared = Number(req?.headers?.["content-length"] ?? 0);
      if (Number.isFinite(declared) && declared > 30 * 1024 * 1024) {
        return replyJson(res, 413, { ok: false, error: "文件太大（上限 20 MB）。" });
      }
      const body: any = await readBody(req);
      const dir = allowDirs()[0] || "";
      if (!dir) return replyJson(res, 400, { ok: false, error: "启动参数里没有 --allow-path，不能上传到参考音目录。" });
      const name = String(body?.name ?? "").trim().replace(/[\\/:*?"<>|]/g, "_").slice(-80);
      if (!/\.wav$/i.test(name)) return replyJson(res, 400, { ok: false, error: "只收 .wav 文件。" });
      let b64 = String(body?.data ?? "");
      const at = b64.indexOf("base64,");
      if (at >= 0) b64 = b64.slice(at + 7);
      const buf = Buffer.from(b64, "base64");
      if (buf.length < 44 || buf.toString("ascii", 0, 4) !== "RIFF" || buf.toString("ascii", 8, 12) !== "WAVE") {
        return replyJson(res, 400, { ok: false, error: "这不是 wav 文件（缺 RIFF/WAVE 头）。" });
      }
      if (buf.length > 20 * 1024 * 1024) return replyJson(res, 400, { ok: false, error: "文件太大（上限 20 MB）。" });
      await mkdir(dir, { recursive: true });
      const stem = name.replace(/\.wav$/i, "");
      if (!stem) return replyJson(res, 400, { ok: false, error: "文件名不能只有 .wav。" });
      let file = join(dir, name);
      for (let i = 1; existsSync(file) && i < 50; i += 1) file = join(dir, `${stem}-${i}.wav`);
      if (existsSync(file)) return replyJson(res, 409, { ok: false, error: "同名文件太多了，先清一下目录。" });
      await writeFile(file, buf);
      return replyJson(res, 200, { ok: true, path: file, name: basename(file), bytes: buf.length });
    } catch (error: any) {
      return replyJson(res, 500, { ok: false, error: error?.message ?? String(error) });
    }
  });

  // 试听参考音：只放行 --allow-path 目录下的 .wav，返回二进制（给页面 <audio> 用）。
  // 试听参考音走 <audio src> 的 GET；ctx.web.api 只注册 POST，所以这条挂在 page（GET）上，不传 entry 就不进导航。勘 2026-12-18
  ctx.web.page("/plugins/voice-gsv/ref-audio", async (req: any, res: any) => {
    try {
      const u = new URL(String(req?.url ?? ""), "http://x");
      const want = String(u.searchParams.get("path") ?? "").trim();
      if (!want) { res.writeHead(400, { "content-type": "text/plain; charset=utf-8" }); res.end("缺 path"); return; }
      if (!underAllowPath(want, allowDirs())) { res.writeHead(403, { "content-type": "text/plain; charset=utf-8" }); res.end("不在放行目录里"); return; }
      if (!/\.wav$/i.test(want) || !existsSync(want)) { res.writeHead(404, { "content-type": "text/plain; charset=utf-8" }); res.end("找不到"); return; }
      const buf = readFileSync(want);
      res.writeHead(200, { "content-type": "audio/wav", "content-length": buf.length, "cache-control": "no-store" });
      res.end(buf);
    } catch (error: any) {
      res.writeHead(500, { "content-type": "text/plain; charset=utf-8" });
      res.end(String(error?.message ?? error));
    }
  });

  // 新造情绪的试音样本：GET 给页面 <audio> 播放。只认 data/tone-samples/ 里的 wav（按文件名取，不许带路径）。
  ctx.web.page("/plugins/voice-gsv/tone-sample", async (req: any, res: any) => {
    try {
      const u = new URL(String(req?.url ?? ""), "http://x");
      const name = u.searchParams.get("name") ?? "";
      if (!validSampleName(name)) { res.writeHead(400, { "content-type": "text/plain; charset=utf-8" }); res.end("样本名无效"); return; }
      const file = join(TONE_SAMPLE_DIR, name);
      await checkToneDir(TONE_SAMPLE_DIR);
      if (!(await lstat(file)).isFile()) { res.writeHead(404); res.end("找不到"); return; }
      const buf = await readFile(file);
      res.writeHead(200, { "content-type": "audio/wav", "content-length": buf.length, "cache-control": "no-store" });
      res.end(buf);
    } catch (error: any) {
      if (error?.code === "ENOENT") { res.writeHead(404, { "content-type": "text/plain; charset=utf-8" }); res.end("找不到"); return; }
      res.writeHead(500, { "content-type": "text/plain; charset=utf-8" });
      res.end(String(error?.message ?? error));
    }
  });

  ctx.web.api("/plugins/voice-gsv/voices", async (_req: any, res: any) => {
    try {
      const found = await probeVoices(cloudTarget(await reload()));
      return replyJson(res, 200, { ok: true, ...found });
    } catch (error: any) {
      return replyJson(res, 500, { ok: false, error: error?.message ?? String(error) });
    }
  });

  // 参考音目录里的 wav：给页面挑音色用。只读，不落盘。
  ctx.web.api("/plugins/voice-gsv/refs", async (_req: any, res: any) => {
    try {
      await reload();
      const argsList: string[] = Array.isArray(g.args) ? g.args : [];
      const dirs: string[] = [];
      for (let i = 0; i < argsList.length - 1; i += 1) {
        if (argsList[i] === "--allow-path" && argsList[i + 1]) dirs.push(argsList[i + 1]);
      }
      if (cfg.ref_audio) dirs.unshift(dirname(cfg.ref_audio));
      const known: any[] = Array.isArray(cfg.voices) ? (cfg.voices as any[]) : [];
      // 目录里每个 wav 识别出来的文本（data/ref-texts.json）。识别自音频，可能有错字，
      // 只给页面回填用，不入库、不参与合成。
      let hints: Record<string, any> = {};
      try {
        hints = JSON.parse(readFileSync(join(HERE, "data", "ref-texts.json"), "utf8")) || {};
      } catch {
        hints = {};
      }
      const used = new Set<string>();
      const items: any[] = [];
      for (const dir of dirs) {
        if (!dir || used.has(dir)) continue;
        used.add(dir);
        const files = await readdir(dir).catch(() => [] as string[]);
        for (const name of files.sort()) {
          if (!/.wav$/i.test(name)) continue;
          const path = join(dir, name);
          const info = await stat(path).catch(() => null);
          if (!info || !info.isFile()) continue;
          const hit = known.find((one) => one && String(one.ref_audio || "") === path);
          const hint = hints[name] && typeof hints[name] === "object" ? hints[name] : {};
          items.push({
            name,
            path,
            bytes: info.size,
            registered: Boolean(hit),
            voice: hit ? voiceKey(hit) : "",
            hint: typeof hint.text === "string" ? hint.text : "",
            hint_note: typeof hint.note === "string" ? hint.note : "",
          });
        }
      }
      return replyJson(res, 200, {
        ok: true,
        dirs: dirs.filter((one, at) => dirs.indexOf(one) === at),
        items,
        voices: known.map((one) => ({ name: one?.name ?? "", tone: one?.tone ?? "", ref_audio: one?.ref_audio ?? "", prompt_text: one?.prompt_text ?? "", prompt_lang: one?.prompt_lang ?? "", params: one?.params ?? null })),
        current: String(cfg.voice_name || ""),
      });
    } catch (error: any) {
      return replyJson(res, 500, { ok: false, error: error?.message ?? String(error) });
    }
  });

  // 打开文件夹：只给「引擎」页那两个按钮用。只认固定几个目录，不收任意路径；只弹资源管理器，不动文件。
  ctx.web.api("/plugins/voice-gsv/open-folder", async (req: any, res: any) => {
    try {
      await reload();
      const body: any = await readBody(req);
      const which = String(body?.which ?? "voices");
      const argsList: string[] = Array.isArray(g.args) ? (g.args as string[]) : [];
      let modelsDir = "";
      for (let i = 0; i < argsList.length - 1; i += 1) {
        if (argsList[i] === "--models" && argsList[i + 1]) modelsDir = argsList[i + 1];
      }
      if (!modelsDir && g.exe) modelsDir = join(dirname(g.exe), "..", "models");
      if (!modelsDir) return replyJson(res, 400, { ok: false, error: "启动参数里没有 --models，推不出模型目录。" });
      const dir = which === "root" ? modelsDir : which === "refs" ? (allowDirs()[0] || "") : join(modelsDir, "voices");
      if (!dir) return replyJson(res, 400, { ok: false, error: "没有可打开的目录：启动参数里没有 --allow-path。" });
      if (!existsSync(dir)) return replyJson(res, 404, { ok: false, error: "目录不存在：" + dir });
      spawn(IS_WIN ? "explorer.exe" : "xdg-open", [dir], { detached: true, stdio: "ignore" }).unref();
      return replyJson(res, 200, { ok: true, dir });
    } catch (error: any) {
      return replyJson(res, 500, { ok: false, error: error?.message ?? String(error) });
    }
  });

  // 检查参考音：文件在不在、在不在 --allow-path 里、时长/静音占比、文本对不对得上。只读。
  ctx.web.api("/plugins/voice-gsv/check-ref", async (req: any, res: any) => {
    try {
      await reload();
      const body = await readBody(req);
      const want = String((body as any)?.voice ?? "").trim();
      const report = checkRefer(want || undefined);
      return replyJson(res, report.ok === false ? 400 : 200, report);
    } catch (error: any) {
      return replyJson(res, 500, { ok: false, error: error?.message ?? String(error) });
    }
  });

  // 问引擎：现在认识哪几个模型包（音色名）。只读，不动配置。
  ctx.web.api("/plugins/voice-gsv/engine-models", async (_req: any, res: any) => {
    try {
      const cfg = await reload();
      const base = joinUrl(localBase(cfg), "/models");
      const ctrl = new AbortController();
      const timer = setTimeout(() => ctrl.abort(), 6000);
      const started = Date.now();
      let body: any;
      try {
        const answer = await fetch(base, { signal: ctrl.signal });
        if (!answer.ok) throw new Error(`引擎回了 HTTP ${answer.status}`);
        body = await answer.json();
      } finally {
        clearTimeout(timer);
      }
      const list: any[] = Array.isArray(body?.voices) ? body.voices : [];
      return replyJson(res, 200, {
        ok: true,
        elapsedMs: Date.now() - started,
        current: String(body?.current ?? ""),
        configured: String(cfg.voice || ""),
        modelsDir: String(body?.models_dir ?? ""),
        names: list.map((one) => ({
          name: String(one?.name ?? ""),
          complete: Boolean(String(one?.ar || "") && String(one?.cond || "") && String(one?.dit || "")),
        })),
      });
    } catch (error: any) {
      const msg = error?.name === "AbortError" ? "引擎 6 秒没回话，可能没起或者卡住了。" : error?.message ?? String(error);
      return replyJson(res, 200, { ok: false, error: msg });
    }
  });

  // ── 音色训练：数据集检查 / 开训（训练→合并→导出→注册一条龙）/ 停止 / 状态 ──
  ctx.web.api("/plugins/voice-gsv/train/overview", async (_req: any, res: any) => {
    try {
      return replyJson(res, 200, await trainOverview());
    } catch (error: any) {
      return replyJson(res, 500, { ok: false, error: error?.message ?? String(error) });
    }
  });

  ctx.web.api("/plugins/voice-gsv/train/precheck", async (req: any, res: any) => {
    try {
      const body: any = await readBody(req);
      return replyJson(res, 200, await trainPrecheck(String(body?.dataset ?? "")));
    } catch (error: any) {
      return replyJson(res, 500, { ok: false, error: error?.message ?? String(error) });
    }
  });

  ctx.web.api("/plugins/voice-gsv/train/start", async (req: any, res: any) => {
    try {
      const body: any = await readBody(req);
      const r = await trainStart(body ?? {});
      return replyJson(res, r.ok ? 200 : 400, r);
    } catch (error: any) {
      return replyJson(res, 500, { ok: false, error: error?.message ?? String(error) });
    }
  });

  ctx.web.api("/plugins/voice-gsv/train/stop", async (req: any, res: any) => {
    try {
      const body: any = await readBody(req);
      const r = await trainStop(String(body?.id ?? ""));
      return replyJson(res, r.ok ? 200 : 400, r);
    } catch (error: any) {
      return replyJson(res, 500, { ok: false, error: error?.message ?? String(error) });
    }
  });

  ctx.web.api("/plugins/voice-gsv/train/webui/start", async (_req: any, res: any) => {
    try {
      const r = await webuiStart();
      return replyJson(res, r.ok ? 200 : 400, r);
    } catch (error: any) {
      return replyJson(res, 500, { ok: false, error: error?.message ?? String(error) });
    }
  });

  ctx.web.api("/plugins/voice-gsv/train/webui/stop", async (_req: any, res: any) => {
    try {
      const r = await webuiStop();
      return replyJson(res, r.ok ? 200 : 400, r);
    } catch (error: any) {
      return replyJson(res, 500, { ok: false, error: error?.message ?? String(error) });
    }
  });

  // ── 部署：检查 + 安装 ──────────────────────────────────
  // 给别人的那一半。缺哪件说哪件；能自动下的只有 GitHub 上那个 15MB 的引擎包，
  // 3.4G 的模型不在那儿，插件不下、也不假装能下——只把清单摊出来。
  ctx.web.api("/plugins/voice-gsv/deploy/check", async (req: any, res: any) => {
    try {
      await reload();
      const body: any = await readBody(req);
      const root = String(body?.root ?? "").trim();
      const report = await checkDeploy({ exe: String(g.exe ?? ""), root });
      return replyJson(res, 200, report);
    } catch (error: any) {
      return replyJson(res, 500, { ok: false, error: error?.message ?? String(error) });
    }
  });

  ctx.web.api("/plugins/voice-gsv/deploy/hash", async (req: any, res: any) => {
    try {
      const body: any = await readBody(req);
      const zip = String(body?.zip ?? "").trim();
      if (!zip) return replyJson(res, 400, { ok: false, error: "缺少本地包路径" });
      return replyJson(res, 200, { ok: true, ...(await hashLocal(zip)) });
    } catch (error: any) {
      return replyJson(res, 400, { ok: false, error: error?.message ?? String(error) });
    }
  });

  ctx.web.api("/plugins/voice-gsv/deploy/start", async (req: any, res: any) => {
    try {
      await reload();
      const body: any = await readBody(req);
      const root = String(body?.root ?? "").trim() || rootFromExe(String(g.exe ?? ""));
      if (!root) return replyJson(res, 400, { ok: false, error: "先填解包根目录，或者填好引擎程序让它能推出来" });
      if (String(body?.mode ?? "engine") === "engine") {
        const into = join(root, "runtime", "gsv");
        const r = startInstall({ url: ENGINE_ASSET.url, sha256: ENGINE_ASSET.sha256, root, into, extract: true });
        return replyJson(res, 200, { ok: true, mode: "engine", ...r, note: "这个包只有 exe 和四个 ggml DLL；sidecar、python、模型都在完整包里，需另行准备" });
      }
      const zip = String(body?.zip ?? "").trim();
      if (!zip) return replyJson(res, 400, { ok: false, error: "本地安装要给出 zip 的完整路径" });
      const r = startInstall({ zip, sha256: String(body?.sha256 ?? "").trim() || undefined, root, extract: true });
      return replyJson(res, 200, { ok: true, mode: "local", ...r });
    } catch (error: any) {
      return replyJson(res, 400, { ok: false, error: error?.message ?? String(error) });
    }
  });

  ctx.web.api("/plugins/voice-gsv/deploy/status", async (_req: any, res: any) => {
    return replyJson(res, 200, { ok: true, job: deployStatus(), engine: ENGINE_ASSET });
  });

  // ── 伴随行为 ──────────────────────────────────────────
  // 网页里打字也念。F9 那几轮由耳朵调 mouth_say，这里跳过，免得念两遍。
  /** 宿主给临时资料回合写的占位话，念出来只是一句噪音。 */
  const TRANSIENT_NOTE = "本轮使用了临时资料，完整回复不保存；实际动作及结果以已保存的工具回执为准。";
  function stripTransientNote(input: string): string {
    const text = String(input ?? "").split(TRANSIENT_NOTE).join("").trim();
    // 措辞若有微调（全半角、换行），按特征整句丢掉
    return text
      .split(/(?<=[。！？!?\n])/)
      .filter((line) => !(line.includes("临时资料") && line.includes("回执为准")))
      .join("")
      .trim();
  }

  ctx.on("channel/reply", async (ev: any) => {
    try {
      if (ev?.role !== "assistant") return;
      if (ev?.origin?.platform === "ear") return;
      await reload();
      if (!cfg.enabled) return;
      // 自动念默认关着：勾了才出声，网页里的回复才念。
      if (!cfg.auto_read) return;
      // 「只 F9」这一档网页不念：那几轮由耳朵调 mouth_say 念，这里再念就重复了。
      const scope = String(cfg.auto_scope || "f9");
      if (scope !== "all" && scope !== "lead") return;
      // 「只念开头」那一档：截到第一段，长回复不至于念上好几分钟。
      const raw = stripTransientNote(String(ev?.text ?? ""));
      const text = scope === "lead" ? leadParagraph(raw) : raw.trim();
      if (!text) return;
      enqueue(text);
    } catch (error: any) {
      ctx.logger?.warn?.(`嗓子：这一句没念成，${error?.message ?? String(error)}`);
    }
  });

  // 伴随 WhaleLife 启动：只补缺，不重复拉起。默认关着，手动点。
  ctx.on("whalelife/ready", async () => {
    let target: ReturnType<typeof engineTarget>;
    try {
      const cfg = await reload();
      if (!cfg.gsv.auto_start) return;
      target = engineTarget(cfg);
    } catch (error: any) {
      ctx.logger.warn(`GSV 未拉起：${error?.message ?? error}`);
      return;
    }
    if (await portOpen(target.port, target.host)) {
      ctx.logger.info(`GSV 已在运行，不重复拉起（${target.host}:${target.port}）`);
      return;
    }
    const r = await startEngine(target).catch((error: any) => ({
      started: false,
      reason: error?.message ?? String(error),
    }));
    ctx.logger.info(r.started ? `GSV 已随主程序拉起（pid=${(r as any).pid ?? "?"}）` : `GSV 未拉起：${(r as any).reason ?? "?"}`);
  });

  // 两项「随宿主关闭」都按关闭那一刻的配置判：只在载入时看一次的话，页面里改的开关要重载才作数。
  ctx.on("whalelife/shutdown", async () => {
    try {
      const now = await reload().catch(() => initial);
      if (!now || now.gsv.stop_on_exit === false) return;
      const r = await gsvStop(g);
      ctx.logger.info(stopMessage(r, g));
    } catch (error: any) {
      ctx.logger.warn(`GSV 停止状态无法确认：${error?.message ?? error}`);
    }
  });

  // 原版 WebUI 是 detached 起的，宿主退了它还留着。默认跟着宿主一起收掉（设置里能关）。
  ctx.on("whalelife/shutdown", async () => {
    try {
      const now = await reload().catch(() => initial);
      if (!now || now.webui_stop_on_exit === false) return;
      const r = await webuiStop();
      if (r?.stopped) ctx.logger.info(`原版 WebUI 随宿主关闭（收了 ${r.stopped} 个进程）`);
    } catch (error: any) {
      ctx.logger.warn(`原版 WebUI 随宿主关闭失败：${error?.message ?? String(error)}`);
    }
  });

  // 给别的插件用：按 voice 键里的档位（情绪 / @auto / @random / 本色）决定这一句用哪个 voice 键（可能带 @情绪）。
  // 和网页念共用上面那套 resolveTone —— 两条路选的情绪才一样。
  ctx.provide?.("voice.tone", {
    apiVersion: "1.0.0",
    // 给别的插件用：把本机引擎叫起来（闲置自动停过、或者引擎自己挂了）。
    // QQ 群那条是直接打 9880 的，不走嗓子的按需拉起；合成前 fetch 失败时会先调这个再重试一次。勘 2026-12-18
    ensureEngine: async (): Promise<any> => {
      try {
        const now = (await reload().catch(() => null)) ?? cfg;
        await ensureEngine(now);
        const t = engineTarget(now);
        const open = await portOpen(t.port, t.host);
        if (open) lastEngineUse = Date.now(); // 别的插件（QQ 群）在用引擎也算「在用」，别被闲置停掉。勘 2026-12-18
        return open ? { ok: true, base: t.base } : { ok: false, reason: `引擎端口没在听（${t.host}:${t.port}）` };
      } catch (error: any) {
        return { ok: false, reason: String(error?.message ?? error) };
      }
    },
    // 库里没有的情绪现找素材造一条（零样本，不用训练）。返回 { ok, voice, existed?, reason? }。勘 2026-12-18
    ensure: async (base: string, tone: string, hint?: string): Promise<any> => {
      try {
        return await ensureTone(base, tone, hint);
      } catch (error: any) {
        return { ok: false, reason: String(error?.message ?? error) };
      }
    },
    pick: async (text: string, voiceName?: string): Promise<string> => {
      const now = (await reload().catch(() => null)) ?? cfg;
      const asked = String(voiceName ?? "").trim() || String(now.voice_name ?? "").trim();
      try {
        const picked = await resolveTone(now, String(text ?? ""), String(voiceName ?? "").trim() || undefined);
        return picked ? String(picked) : asked;
      } catch (error: any) {
        ctx.logger?.warn?.(`嗓子：给调用方挑情绪失败，按要求原样返回（${error?.message ?? error}）`);
        return asked;
      }
    },
    // 分段挑：给一串 text 段，返回每段该用的 voice 键（可能带 @情绪），长度与 parts 一致。
    // 语音键是 auto 时只调一次模型（pickTonesByModelSegments）；其它按 resolveTone 逐段来。
    pickMany: async (parts: string[], voiceName?: string): Promise<string[]> => {
      const list = Array.isArray(parts) ? parts.map((x: any) => String(x ?? "")) : [];
      const now = (await reload().catch(() => null)) ?? cfg;
      const want = String(voiceName ?? "").trim() || String(now.voice_name ?? "").trim();
      const vp = splitVoiceWant(want);
      const asked = want;
      const same = list.map(() => asked);
      try {
        const wantMode = normToneMode(vp.tone);
        if (!vp.base || (wantMode !== "auto" && wantMode !== "semi" && wantMode !== "semi_auto")) return same;
        const voices = Array.isArray(now.voices) ? (now.voices as any[]) : [];
        const tones = tonesOfBase(voices, vp.base);
        if (!tones.length) return same;
        if (wantMode === "semi" || wantMode === "semi_auto") {
          // semi：每段各自查识别词表，命中用该情绪、没命中回本色（不调模型）
          // semi_auto：没命中的段再问模型（一次调用拿全部段）
          const each = list.map((part) => quickTone(part, tones, (now as any).semi_words));
          let filled = each;
          if (wantMode === "semi_auto" && each.some((t) => !t) && tones.length > 1) {
            const byModel = await pickTonesByModelSegments(now, vp.base, tones, list);
            if (byModel) filled = each.map((t, i) => t || byModel[i] || "");
          }
          return filled.map((t) => (t ? `${vp.base}@${t}` : vp.base));
        }
        if (list.length > 1) {
          const each = await pickTonesByModelSegments(now, vp.base, tones, list);
          if (each) return each.map((t) => (t ? `${vp.base}@${t}` : vp.base));
        }
        const out: string[] = [];
        for (const part of list) {
          const picked = await resolveTone(now, part, want);
          out.push(picked ? String(picked) : asked);
        }
        return out;
      } catch (error: any) {
        ctx.logger?.warn?.(`嗓子：分段挑情绪失败，按原样返回（${error?.message ?? error}）`);
        return same;
      }
    },
  });

  if (initial) ctx.logger?.info?.(
    `嗓子就绪（引擎 ${engineIsLocal() ? "本地 " + cfg.url : "云端 " + cfg.cloud_voice}，自动念 ${cfg.auto_read ? (cfg.auto_scope === "all" ? "全部" : cfg.auto_scope === "lead" ? "只念开头" : "只 F9") : "关"}）`,
  );
}
