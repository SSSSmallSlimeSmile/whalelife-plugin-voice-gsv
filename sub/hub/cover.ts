/*! 翻唱模块：曲库扫描、上网找歌/下载（B 站优先，GD 音乐台兜底）、歌词检测、
 * 普通翻唱（Seed-VC 换音色）与中文翻唱（Whisper 识词 → LLM 译词 → GSV 逐字唱 → 混回伴奏）。
 *
 * 逻辑从 AstrBot 的 song_cover 插件移植；实际干活的是随包附带的 Python 脚本（scripts/）。
 * 曲库里没有歌、或者只有纯音乐/伴奏时，自动联网找带人声歌词的版本（B 站 → GD 音乐台）。
 */
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, readdir, readFile, rename, rmdir, stat, unlink, writeFile } from "node:fs/promises";
import { basename, dirname, extname, join, resolve } from "node:path";
import {
  BUSY_FILE, HERE, IS_WIN, OWN_DATA, WL_ROOT, ensureOwnData, gsvEndpoint, normalizeDeviceValue, readOwn,
  readParentConfig,
} from "./config.ts";
import type { CoverConfig, OwnConfig } from "./config.ts";

const AUDIO_EXTS = new Set([".mp3", ".wav", ".flac", ".m4a", ".ogg", ".wma", ".aac", ".opus", ".ape"]);
const UA = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";
const GD_API = "https://music-api.gdstudio.xyz/api.php";
const GD_SOURCES = ["netease", "tencent", "kuwo", "kugou", "migu"];
const BILI_SEARCH = "https://api.bilibili.com/x/web-interface/search/type";

const VOICE_ALIASES: Record<string, string> = {
  安可: "anke", anke: "anke",
  芙提雅: "futiya_22s", 芙提娅: "futiya_22s", 弗提亚: "futiya_22s", futiya: "futiya_22s",
  futiya22: "futiya_22s", futiya_22s: "futiya_22s", futiya8: "futiya", 音色: "yinse_15s", yinse: "yinse_15s",
};
const VOICE_LABELS: Record<string, string> = {
  "anke.wav": "安可", "futiya_22s.wav": "芙提雅（22秒版，默认）", "futiya.wav": "芙提雅（8秒版）", "yinse_15s.wav": "音色（早期）",
};

const BAD_WORDS = [
  "伴奏", "纯音乐", "纯音", "instrumental", "karaoke", "卡拉ok", "消音", "铃声", "彩铃",
  "dj版", "remix", "变速", "0.8x", "1.2x", "片段", "试听", "翻自", "吉他版", "吉他曲",
  "钢琴版", "钢琴曲", "鼓谱", "教学", "教程", "mmd", "配布", "模型", "翻跳", "舞蹈",
  "演奏", "翻奏", "弹奏", "手书", "ai翻唱", "ai cover", "utau", "鬼畜",
  "纯享版", "无人声", "消原唱", "off vocal", "off-vocal", "backing track", "bgm",
  "背景音乐", "轻音乐", "八音盒", "music box", "陶笛", "古筝", "二胡", "指弹", "fingerstyle",
  "piano", "助眠", "白噪音", "lofi", "lo-fi", "配乐",
];
const INSTR_WORDS = [
  "纯音乐", "纯音", "纯享", "伴奏", "无人声", "消原唱", "消音", "卡拉ok", "karaoke",
  "instrumental", "inst.", "inst版", "off vocal", "off-vocal", "offvocals", "backing track",
  "bgm", "背景音乐", "轻音乐", "钢琴", "piano", "八音盒", "music box", "陶笛", "古筝", "二胡",
  "笛子", "箫", "指弹", "fingerstyle", "演奏", "翻奏", "弹奏", "助眠", "白噪音", "lofi", "lo-fi",
  "吉他曲", "小提琴", "大提琴", "管弦", "交响", "铃声", "彩铃", "试听", "鼓谱", "伴奏带",
];
const GOOD_WORDS = ["无损", "hi-res", "hires", "hi res", "音质", "vocal", "原曲", "完整版", "演唱"];

// ── 小工具 ──────────────────────────────────────────────

export function cleanLabel(name: string): string {
  return String(name ?? "").replace(/[\[\]【】]/g, "").trim();
}

export function safeName(s: string): string {
  const out = String(s ?? "").replace(/[\\/:*?"<>|\r\n\t]+/g, "_").replace(/^[ .]+|[ .]+$/g, "");
  return out.slice(0, 80) || "song";
}

export function htmlDecode(s: string): string {
  return String(s ?? "")
    .replace(/&#x([0-9a-f]+);/gi, (_, h) => String.fromCodePoint(parseInt(h, 16)))
    .replace(/&#(\d+);/g, (_, d) => String.fromCodePoint(Number(d)))
    .replace(/&nbsp;/g, " ")
    .replace(/&quot;/g, "\"")
    .replace(/&#39;|&apos;/g, "'")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&amp;/g, "&");
}

function normTitle(s: string): string {
  let x = htmlDecode(String(s ?? ""));
  x = x.replace(/<[^>]+>/g, "").toLowerCase();
  return x.replace(/[\s\-_·•・.,，。!！?？'"“”‘’()（）\[\]【】《》]/g, "");
}

export function isInstrumental(name: string, artist = ""): boolean {
  const low = `${name ?? ""} ${artist ?? ""}`.toLowerCase();
  return INSTR_WORDS.some((w) => low.includes(w));
}

export function playBonus(play: any): number {
  const p = Number(play);
  if (!Number.isFinite(p) || p < 1) return 0;
  return Math.max(0, Math.min(60, (Math.log10(p) - 1.5) * 20));
}

export function scoreSong(name: string, artist: string, query: string, play: number | string = 0): number {
  const qn = normTitle(query);
  const tn = normTitle(name);
  if (!tn) return -1e9;
  let score = 0;
  const tokens = String(query ?? "").toLowerCase().split(/[\s,，、/]+/).filter(Boolean);
  if (tn === qn) score += 100;
  else if (qn && tn.includes(qn)) score += 60;
  else {
    const titleLow = String(name ?? "").toLowerCase();
    const artistLow = String(artist ?? "").toLowerCase();
    const hit = tokens.filter((t) => titleLow.includes(t) || artistLow.includes(t)).length;
    if (hit) {
      score += hit * 15;
      const uniq = [...new Set(tokens)];
      if (uniq.length && uniq.every((t) => titleLow.includes(t))) score += 30;
    } else if (qn.length >= 2) {
      const big: string[] = [];
      for (let i = 0; i < qn.length - 1; i += 1) big.push(qn.slice(i, i + 2));
      const frac = big.filter((b) => tn.includes(b)).length / Math.max(1, big.length);
      score += frac >= 0.3 ? frac * 30 : -40;
    } else score -= 40;
  }
  for (const t of tokens) if (t && String(artist ?? "").toLowerCase().includes(t)) score += 20;
  const low = `${name ?? ""} ${artist ?? ""}`.toLowerCase();
  if (BAD_WORDS.some((w) => low.includes(w))) score -= 200;
  score += Math.min(24, 8 * GOOD_WORDS.filter((w) => low.includes(w)).length);
  score += playBonus(play);
  return score;
}

export function parseDuration(v: any): number {
  if (typeof v === "number") return Math.trunc(v);
  const s = String(v ?? "").trim();
  if (!s) return 0;
  if (s.includes(":")) {
    let sec = 0;
    for (const n of (s.match(/\d+/g) ?? []).map(Number)) sec = sec * 60 + n;
    return sec;
  }
  return Number(s.replace(/\D/g, "") || 0);
}

function clampInt(v: any, lo: number, hi: number, fallback: number): number {
  const n = Number(v);
  if (!Number.isFinite(n)) return fallback;
  return Math.max(lo, Math.min(hi, Math.trunc(n)));
}

/** 片段试听：start_seconds 起点（秒，默认 0 = 从头）；preview_seconds 只取多少秒（0/省略 = 整首，上限 600）。 */
function clipParams(args: any): { start: number; preview: number } {
  const pos = (v: any) => { const x = Number(v); return Number.isFinite(x) && x > 0 ? Math.floor(x) : 0; };
  const start = Math.min(36000, pos(args?.start_seconds));
  const preview = Math.min(600, pos(args?.preview_seconds ?? args?.preview_sec));
  return { start, preview };
}

// ── 设置解析 ────────────────────────────────────────────

export type ResolvedCover = {
  python: string;
  ytdlpPython: string;
  asrPython: string;
  seedVcRoot: string;
  refsDir: string;
  songDirs: string[];
  downloadDir: string;
  outDir: string;
  coverScript: string;
  zhScript: string;
  lyricScript: string;
  waitMs: number;
  zhWaitMs: number;
  vocalOffsetDb: number;
  zhVocalOffsetDb: number;
  autoDownload: boolean;
  ffmpeg: string;
  tmpDir: string;
  pinyinMap: string;
  gsvUrl: string;
  ollama: string;
  llmModel: string;
  zhSteps: number;
  whisperRoot: string;
  asrSite: string;
};

function firstExisting(list: string[]): string {
  for (const p of list) if (p && existsSync(p)) return p;
  return "";
}

/** 本机 AstrBot 的 Python：带 yt_dlp（B 站下载要用）；faster_whisper 在 AstrBot 的 site-packages 里，脚本自己会加进 sys.path。 */
const ASTRBOT_PY = firstExisting([
  process.env.WHALELIFE_ASTRBOT_PY || "",
  "D:/AstrBot/backend/python/python.exe",
  "D:/AI/AstrBot/backend/python/python.exe",
]);

let ytdlpCache: { key: string; bin: string } | null = null;

function pythonHasModule(bin: string, moduleName: string): boolean {
  if (!bin || !existsSync(bin)) return false;
  try {
    const r = spawnSync(bin, ["-c", `import ${moduleName}`], { timeout: 20_000, windowsHide: true, stdio: "ignore" });
    return r.status === 0;
  } catch {
    return false;
  }
}

/** 挑一个真的能 `import yt_dlp` 的 Python 去跑 B 站下载（seed-vc 的 venv 里没有 yt_dlp）。 */
function resolveYtdlpPython(c: CoverConfig, asrPython: string, python: string): string {
  const explicit = c.ytdlp_python || process.env.WHALELIFE_YTDLP_PYTHON || "";
  const key = [explicit, asrPython, python].join("|");
  if (ytdlpCache && ytdlpCache.key === key) return ytdlpCache.bin;
  const cands = [explicit, asrPython, ASTRBOT_PY, python].filter(Boolean);
  let bin = "";
  for (const cand of cands) {
    if (pythonHasModule(cand, "yt_dlp")) {
      bin = cand;
      break;
    }
  }
  if (!bin) bin = explicit || asrPython || python;
  ytdlpCache = { key, bin };
  return bin;
}

export function resolveCover(own: OwnConfig, parentCfg: any): ResolvedCover {
  const c: CoverConfig = own.cover;
  const seedVcRoot = c.seed_vc_root || process.env.WHALELIFE_SING_ROOT || join(WL_ROOT, "plugins", "voice", "data", "seed-vc");
  const python = c.python_path || process.env.WHALELIFE_SING_PYTHON
    || join(seedVcRoot, ".venv", IS_WIN ? "Scripts/python.exe" : "bin/python");
  // 识别（Whisper 歌词检测 / 中文翻唱识词 / LLM 译词）优先用带 faster_whisper 的 AstrBot Python；脚本会自己把 AstrBot site-packages 加进 sys.path。
  const asrPython = c.asr_python || process.env.WHALELIFE_ASTRBOT_PY
    || (existsSync(ASTRBOT_PY) ? ASTRBOT_PY : "")
    || firstExisting([python])
    || python;
  const ytdlpPython = resolveYtdlpPython(c, asrPython, python);
  const refsDir = c.refs_dir || join(seedVcRoot, "refs");
  const songsRaw = c.song_dirs || process.env.WHALELIFE_SONG_DIRS || join(WL_ROOT, "plugins", "voice", "data", "songs");
  const songDirs = songsRaw.split(";").map((x) => x.trim()).filter(Boolean);
  const endpoint = gsvEndpoint(parentCfg);
  return {
    python,
    ytdlpPython,
    asrPython,
    seedVcRoot,
    refsDir,
    songDirs,
    downloadDir: c.download_dir || process.env.WHALELIFE_DOWNLOAD_DIR || (songDirs[0] ? join(songDirs[0], "新增") : join(OWN_DATA, "cover", "download")),
    outDir: c.out_dir || join(OWN_DATA, "cover", "out"),
    coverScript: c.cover_script || join(HERE, "scripts", "cover.py"),
    zhScript: c.zh_cover_script || join(HERE, "scripts", "cover_zh.py"),
    lyricScript: c.lyric_check_script || join(HERE, "scripts", "lyric_check.py"),
    waitMs: c.wait_ms,
    zhWaitMs: c.zh_wait_ms,
    vocalOffsetDb: c.vocal_offset_db,
    zhVocalOffsetDb: c.zh_vocal_offset_db,
    autoDownload: c.auto_download !== false,
    ffmpeg: c.ffmpeg || process.env.WHALELIFE_FFMPEG || "ffmpeg",
    tmpDir: c.tmp_dir || join(OWN_DATA, "tmp"),
    pinyinMap: join(HERE, "assets", "pinyin_map.json"),
    gsvUrl: endpoint.base,
    ollama: c.ollama || "http://127.0.0.1:11434",
    llmModel: c.llm_model,
    zhSteps: c.zh_steps,
    whisperRoot: c.whisper_root || process.env.WHALELIFE_WHISPER_ROOT || firstExisting([join(process.env.USERPROFILE || process.env.HOME || "", ".cache", "huggingface", "hub")]),
    asrSite: c.asr_site || "",
  };
}

/** 把嗓子配置里的基础音色（不含情绪）整理成中文翻唱脚本能用的音色表，键是小写音色名（furina、sandrone …）。 */
export function voiceRefsForChinese(parentCfg: any): Record<string, { name?: string; ref: string; prompt: string }> {
  const out: Record<string, { name?: string; ref: string; prompt: string }> = {};
  const voices: any[] = Array.isArray(parentCfg?.voices) ? parentCfg.voices : [];
  const add = (key: string, name: string, ref: string, prompt: string) => {
    const k = key.trim().toLowerCase();
    if (!k || !ref) return;
    if (!out[k]) out[k] = { name, ref: ref.replace(/\\/g, "/"), prompt };
  };
  for (const v of voices) {
    if (!v || typeof v !== "object") continue;
    if (String(v.tone || "").trim()) continue; // 带情绪的参考音不拿来唱整首
    const nm = String(v.name || "").trim();
    if (!nm) continue;
    add(nm, nm, String(v.ref_audio || ""), String(v.prompt_text || ""));
  }
  if (!Object.keys(out).length && parentCfg?.ref_audio) {
    const nm = String(parentCfg?.voice_name || "default").replace(/@.*$/, "") || "default";
    add(nm, nm, String(parentCfg.ref_audio), String(parentCfg.prompt_text || ""));
  }
  return out;
}

export function childEnv(s: ResolvedCover, parentCfg: any, extra: Record<string, string> = {}): NodeJS.ProcessEnv {
  const refs = voiceRefsForChinese(parentCfg);
  return {
    ...process.env,
    PYTHONIOENCODING: "utf-8",
    PYTHONUTF8: "1",
    WHALELIFE_TMP: s.tmpDir,
    TMP: s.tmpDir,
    TEMP: s.tmpDir,
    TMPDIR: s.tmpDir,
    WHALELIFE_SING_ROOT: s.seedVcRoot,
    WHALELIFE_SING_PYTHON: s.python,
    WHALELIFE_ASTRBOT_PY: s.asrPython,
    WHALELIFE_FFMPEG: s.ffmpeg,
    WHALELIFE_GSV_URL: s.gsvUrl,
    WHALELIFE_GSV_BUSY_FILE: BUSY_FILE,
    WHALELIFE_ZH_CACHE: join(OWN_DATA, "zh_cache"),
    WHALELIFE_COVER_CACHE: join(OWN_DATA, "cover", "cache"),
    WHALELIFE_PINYIN_MAP: s.pinyinMap,
    WHALELIFE_WHISPER_ROOT: s.whisperRoot,
    ...(s.asrSite ? { WHALELIFE_ASR_SITE: s.asrSite } : {}),
    ...(Object.keys(refs).length ? { WHALELIFE_VOICE_REFS_JSON: JSON.stringify(refs) } : {}),
    WHALELIFE_SING_OLLAMA: s.ollama,
    ...(s.llmModel ? { WHALELIFE_SING_LLM: s.llmModel } : {}),
    ...extra,
  };
}

export async function ensureCoverDirs(s: ResolvedCover): Promise<void> {
  ensureOwnData();
  for (const dir of [s.outDir, s.downloadDir, s.tmpDir, join(OWN_DATA, "zh_cache"), dirname(s.outDir)]) {
    try {
      await mkdir(dir, { recursive: true });
    } catch {
      /* 目录建不了的话后面跑脚本会给出更具体的报错 */
    }
  }
}

// ── 子进程 ──────────────────────────────────────────────

export type RunResult = { code: number | null; output: string; timedOut: boolean };

const liveChildren = new Set<ChildProcess>();

function killTree(child: ChildProcess): void {
  try {
    if (IS_WIN && child.pid) {
      const killer = spawn("taskkill", ["/PID", String(child.pid), "/T", "/F"], { windowsHide: true, stdio: "ignore" });
      killer.on("error", () => undefined);
      return;
    }
    child.kill("SIGKILL");
  } catch {
    /* 已经退出了 */
  }
}

export function killAllCoverChildren(): void {
  for (const c of [...liveChildren]) killTree(c);
  liveChildren.clear();
}

export function runProcess(
  cmd: string,
  args: string[],
  opts: { cwd?: string; env?: NodeJS.ProcessEnv; timeoutMs?: number; signal?: AbortSignal; onLine?: (line: string) => void } = {},
): Promise<RunResult> {
  return new Promise((resolveDone) => {
    let child: ChildProcess;
    try {
      child = spawn(cmd, args, {
        cwd: opts.cwd,
        env: opts.env,
        windowsHide: true,
        stdio: ["ignore", "pipe", "pipe"],
      });
    } catch (error: any) {
      resolveDone({ code: -1, output: `spawn 失败：${error?.message ?? error}`, timedOut: false });
      return;
    }
    liveChildren.add(child);
    let output = "";
    let pendingLine = "";
    let timedOut = false;
    let settled = false;
    const feed = (chunk: Buffer) => {
      const text = chunk.toString("utf8");
      output += text;
      if (output.length > 200_000) output = output.slice(-120_000);
      if (opts.onLine) {
        pendingLine += text;
        const parts = pendingLine.split(/\r?\n/);
        pendingLine = parts.pop() ?? "";
        for (const line of parts) if (line.trim()) opts.onLine(line.slice(0, 300));
      }
    };
    child.stdout?.on("data", feed);
    child.stderr?.on("data", feed);
    let timer: NodeJS.Timeout | undefined;
    const finish = (code: number | null) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      opts.signal?.removeEventListener("abort", onAbort);
      liveChildren.delete(child);
      resolveDone({ code, output, timedOut });
    };
    const stop = () => {
      if (child.exitCode === null && child.signalCode === null) killTree(child);
    };
    const onAbort = () => stop();
    if (opts.timeoutMs && opts.timeoutMs > 0) {
      timer = setTimeout(() => {
        timedOut = true;
        stop();
      }, opts.timeoutMs);
      timer.unref?.();
    }
    if (opts.signal) {
      if (opts.signal.aborted) stop();
      else opts.signal.addEventListener("abort", onAbort, { once: true });
    }
    child.on("error", (error) => {
      output += `\n${error?.message ?? error}`;
      finish(-1);
    });
    child.on("close", (code) => finish(code));
  });
}

// ── 曲库扫描 / 找歌 ─────────────────────────────────────

export type SongRow = { path: string; name: string; stem: string; dir: string; size: number };

let songsCache: { at: number; rows: SongRow[] } | null = null;

export async function scanSongs(s: ResolvedCover, force = false): Promise<SongRow[]> {
  if (!force && songsCache && Date.now() - songsCache.at < 60_000) return songsCache.rows;
  const rows: SongRow[] = [];
  const seen = new Set<string>();
  const walk = async (dir: string, root: string) => {
    let entries: any[];
    try {
      entries = await readdir(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const ent of entries) {
      const full = join(dir, String(ent.name));
      if (ent.isDirectory()) {
        await walk(full, root);
      } else if (ent.isFile() && AUDIO_EXTS.has(extname(full).toLowerCase())) {
        try {
          const info = await stat(full);
          const key = resolve(full).toLowerCase();
          if (seen.has(key)) continue;
          seen.add(key);
          rows.push({
            path: full,
            name: basename(full),
            stem: cleanLabel(basename(full, extname(full))),
            dir: root,
            size: info.size,
          });
        } catch {
          /* 读不到就跳过 */
        }
      }
    }
  };
  for (const d of s.songDirs) await walk(d, d);
  rows.sort((a, b) => a.stem.localeCompare(b.stem, "zh-CN"));
  songsCache = { at: Date.now(), rows };
  return rows;
}

export function findSong(query: string, rows: SongRow[]): { song: SongRow | null; cands: SongRow[] } {
  const q = String(query ?? "").trim().replace(/^[《"'“]+|[》"'”]+$/g, "");
  if (!q) return { song: null, cands: rows };
  const ql = q.toLowerCase();
  const exact = rows.filter((r) => r.name.toLowerCase() === ql || r.stem.toLowerCase() === ql || r.path.toLowerCase() === ql);
  if (exact.length) return { song: exact[0], cands: exact };
  const part = rows.filter((r) => r.stem.toLowerCase().includes(ql) || r.name.toLowerCase().includes(ql));
  if (part.length === 1) return { song: part[0], cands: part };
  if (part.length) return { song: null, cands: part.slice(0, 15) };
  const squash = (x: string) => x.replace(/[\s\-_（）()\[\]【】]/g, "");
  const q2 = squash(ql);
  const part2 = q2 ? rows.filter((r) => squash(r.stem.toLowerCase()).includes(q2)) : [];
  if (part2.length === 1) return { song: part2[0], cands: part2 };
  return { song: null, cands: part2.slice(0, 15) };
}

function asSong(fetched: { path: string; size?: number }, query: string): SongRow {
  const p = fetched.path;
  const file = basename(p);
  const stem = existsSync(p) ? cleanLabel(basename(p, extname(p))) : safeName(query);
  return { path: p, name: file, stem, dir: dirname(p), size: Number(fetched.size) || 0 };
}

// ── 歌词检测 ────────────────────────────────────────────

const lyricCache = new Map<string, boolean | null>();

export async function checkHasLyrics(s: ResolvedCover, parentCfg: any, path: string): Promise<boolean | null> {
  let key: string;
  try {
    const info = await stat(path);
    key = `${resolve(path)}|${Math.trunc(info.mtimeMs)}`;
  } catch {
    return null;
  }
  if (lyricCache.has(key)) return lyricCache.get(key) ?? null;
  let res: boolean | null = null;
  if (existsSync(s.lyricScript) && existsSync(s.asrPython)) {
    const run = await runProcess(s.asrPython, ["-u", s.lyricScript, path, "--max-sec", "120"], {
      env: childEnv(s, parentCfg),
      timeoutMs: 240_000,
    });
    const lines = run.output.split(/\r?\n/).map((x) => x.trim()).reverse();
    for (const line of lines) {
      if (!line.startsWith("{")) continue;
      try {
        const j = JSON.parse(line);
        if (j.has_lyrics !== null && j.has_lyrics !== undefined) res = Boolean(j.has_lyrics);
      } catch {
        /* 不是 JSON 行 */
      }
      break;
    }
  }
  lyricCache.set(key, res);
  return res;
}

// ── 上网找歌 / 下载 ─────────────────────────────────────

let biliCookie = "";
let biliCookieAt = 0;

async function biliHeaders(): Promise<Record<string, string>> {
  if (!biliCookie || Date.now() - biliCookieAt > 30 * 60_000) {
    try {
      const r = await fetch("https://www.bilibili.com/", { headers: { "User-Agent": UA }, signal: AbortSignal.timeout(15_000) });
      const getSetCookie = (r.headers as any).getSetCookie;
      const cs: string[] = typeof getSetCookie === "function" ? getSetCookie.call(r.headers) : [];
      biliCookie = cs.map((c) => c.split(";")[0]).join("; ");
      biliCookieAt = Date.now();
    } catch {
      /* 拿不到 cookie 也试着直接搜 */
    }
  }
  return {
    "User-Agent": UA,
    "Referer": "https://www.bilibili.com/",
    "Accept-Language": "zh-CN,zh;q=0.9",
    ...(biliCookie ? { Cookie: biliCookie } : {}),
  };
}

export async function biliSearch(query: string): Promise<any[]> {
  const url = `${BILI_SEARCH}?search_type=video&keyword=${encodeURIComponent(query)}`;
  let data: any;
  try {
    const r = await fetch(url, { headers: await biliHeaders(), signal: AbortSignal.timeout(20_000) });
    data = await r.json();
  } catch {
    return [];
  }
  if (Number(data?.code) !== 0) return [];
  const out: any[] = [];
  for (const it of data?.data?.result ?? []) {
    if (!it?.bvid) continue;
    const title = htmlDecode(String(it.title ?? "").replace(/<[^>]+>/g, "")).trim();
    out.push({
      bvid: String(it.bvid),
      title,
      author: String(it.author ?? ""),
      duration: parseDuration(it.duration),
      play: Number(it.play) || 0,
    });
  }
  return out;
}

async function biliDownload(s: ResolvedCover, parentCfg: any, bvid: string, dest: string): Promise<boolean> {
  const tmpdir = join(dirname(dest), "_bili_tmp");
  await mkdir(tmpdir, { recursive: true });
  const tpl = join(tmpdir, "audio.%(ext)s");
  const url = `https://www.bilibili.com/video/${bvid}`;
  const run = await runProcess(
    s.ytdlpPython,
    ["-m", "yt_dlp", "-f", "bestaudio/best", "--no-playlist", "--no-warnings", "-o", tpl, url],
    { env: childEnv(s, parentCfg), timeoutMs: 300_000 },
  );
  let ok = false;
  if (run.code === 0) {
    try {
      const names = await readdir(tmpdir);
      const srcs = names.filter((n) => [".m4a", ".webm", ".mp3", ".aac", ".ogg", ".flac", ".wav"].includes(extname(n).toLowerCase()));
      if (srcs.length) {
        const ranked: { p: string; size: number }[] = [];
        for (const n of srcs) {
          try {
            ranked.push({ p: join(tmpdir, n), size: (await stat(join(tmpdir, n))).size });
          } catch {
            /* ignore */
          }
        }
        ranked.sort((a, b) => b.size - a.size);
        const src = ranked[0]?.p;
        if (src) {
          if (extname(src).toLowerCase() === ".mp3") {
            await rename(src, dest);
            ok = true;
          } else {
            const ff = await runProcess(
              s.ffmpeg,
              ["-y", "-hide_banner", "-loglevel", "error", "-i", src, "-vn", "-ac", "2", "-ar", "44100",
                "-codec:a", "libmp3lame", "-b:a", "192k", dest],
              { timeoutMs: 240_000 },
            );
            if (ff.code === 0 && existsSync(dest) && (await stat(dest)).size > 50 * 1024) ok = true;
            if (!ok) {
              const alt = dest.replace(/\.[^./\\]+$/, extname(src));
              await rename(src, alt);
              ok = existsSync(alt) && (await stat(alt)).size > 50 * 1024;
            }
          }
        }
      }
    } catch {
      ok = false;
    }
  }
  try {
    for (const n of await readdir(tmpdir)) await unlink(join(tmpdir, n)).catch(() => undefined);
  } catch {
    /* ignore */
  }
  try {
    await rmdir(tmpdir);
  } catch {
    /* 非空或被占用就算了，下次再用 */
  }
  return ok;
}

function destPath(s: ResolvedCover, query: string): string {
  return join(s.downloadDir, safeName(query) + ".mp3");
}

async function findExistingDownload(s: ResolvedCover, query: string): Promise<string | null> {
  const base = safeName(query);
  for (const ext of [".mp3", ".m4a", ".wav", ".flac", ".ogg"]) {
    const p = join(s.downloadDir, base + ext);
    try {
      if ((await stat(p)).size > 50 * 1024) return p;
    } catch {
      /* 继续找 */
    }
  }
  return null;
}

async function downloadUrl(url: string, dest: string, timeoutMs = 120_000): Promise<void> {
  await mkdir(dirname(dest), { recursive: true });
  const tmp = `${dest}.part`;
  try {
    const r = await fetch(url, {
      headers: { "User-Agent": UA, "Referer": "https://music.gdstudio.xyz/" },
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!r.ok) throw new Error(`HTTP ${r.status}`);
    const buf = Buffer.from(await r.arrayBuffer());
    if (buf.length < 50 * 1024) throw new Error(`文件过小（${buf.length} 字节）`);
    await writeFile(tmp, buf);
    await rename(tmp, dest);
  } finally {
    await unlink(tmp).catch(() => undefined);
  }
}

async function gdJson(url: string): Promise<any> {
  const r = await fetch(url, {
    headers: { "User-Agent": UA, "Referer": "https://music.gdstudio.xyz/", "Accept": "application/json,text/plain,*/*" },
    signal: AbortSignal.timeout(15_000),
  });
  if (!r.ok) {
    const err: any = new Error(`GD HTTP ${r.status}`);
    err.status = r.status;
    throw err;
  }
  return r.json();
}

const gdDeadSources = new Set<string>();

async function gdSearch(query: string): Promise<any[]> {
  const q = encodeURIComponent(query);
  const rows: any[] = [];
  for (const source of GD_SOURCES) {
    if (gdDeadSources.has(source)) continue;
    let data: any = null;
    for (let attempt = 0; attempt < 2; attempt += 1) {
      try {
        data = await gdJson(`${GD_API}?types=search&source=${source}&name=${q}&count=6&pages=1`);
        break;
      } catch (error: any) {
        if (error?.status === 400) {
          gdDeadSources.add(source);
          break;
        }
        if (error?.status === 429) {
          await new Promise((r) => setTimeout(r, 3000));
          continue;
        }
        break;
      }
    }
    if (!Array.isArray(data)) continue;
    const got: any[] = [];
    for (const it of data) {
      if (!it || typeof it !== "object" || !it.id) continue;
      let artist = it.artist;
      if (Array.isArray(artist)) artist = artist.join(" / ");
      if (isInstrumental(String(it.name ?? ""), String(artist ?? ""))) continue;
      got.push({
        id: String(it.id),
        name: String(it.name ?? ""),
        artist: String(artist ?? ""),
        album: String(it.album ?? ""),
        source: String(it.source || source),
      });
    }
    if (got.length) {
      rows.push(...got);
      if (got.some((r) => scoreSong(r.name, r.artist, query) > 0)) break;
    }
    await new Promise((r) => setTimeout(r, 600));
  }
  return rows;
}

async function gdDownload(s: ResolvedCover, parentCfg: any, query: string): Promise<any | null> {
  const rows = await gdSearch(query);
  if (!rows.length) return null;
  rows.sort((a, b) => scoreSong(b.name, b.artist, query) - scoreSong(a.name, a.artist, query));
  const dest = destPath(s, query);
  let tried = 0;
  for (const cand of rows) {
    if (scoreSong(cand.name, cand.artist, query) < 0) continue;
    if (isInstrumental(cand.name, cand.artist)) continue;
    tried += 1;
    if (tried > 3) break;
    for (const br of [320, 128]) {
      let j: any;
      try {
        j = await gdJson(`${GD_API}?types=url&source=${encodeURIComponent(cand.source)}&id=${encodeURIComponent(cand.id)}&br=${br}`);
      } catch {
        continue;
      }
      const u = String(j?.url ?? "").trim();
      if (!u) continue;
      try {
        await downloadUrl(u, dest);
      } catch {
        continue;
      }
      if ((await checkHasLyrics(s, parentCfg, dest)) === false) {
        await unlink(dest).catch(() => undefined);
        break;
      }
      return {
        ok: true, path: dest, title: cand.name, artist: cand.artist,
        source: `gd/${cand.source}`, br, size: (await stat(dest)).size,
      };
    }
  }
  return null;
}

/** B 站优先，GD 音乐台兜底；返回第一个确认有人声歌词的版本。 */
export async function onlineFetch(s: ResolvedCover, parentCfg: any, query: string, source = "auto"): Promise<any> {
  const q = String(query ?? "").trim().replace(/^[《"'“]+|[》"'”]+$/g, "");
  if (!q) return { ok: false, reason: "没给歌名" };
  const src = String(source || "auto").toLowerCase();
  const existing = await findExistingDownload(s, q);
  if (existing) {
    if ((await checkHasLyrics(s, parentCfg, existing)) !== false) {
      return {
        ok: true, path: existing, title: q, artist: "", source: "已存在",
        size: (await stat(existing)).size, cached: true,
      };
    }
    await unlink(existing).catch(() => undefined);
  }
  if (["auto", "bili", "bilibili", "b站"].includes(src)) {
    try {
      let rows = await biliSearch(q);
      rows = rows.filter((r) => r.duration >= 20 && r.duration <= 900 && !isInstrumental(r.title, r.author));
      rows.sort((a, b) => scoreSong(b.title, b.author, q, b.play) - scoreSong(a.title, a.author, q, a.play));
      const dest = destPath(s, q);
      let tried = 0;
      for (const cand of rows) {
        if (scoreSong(cand.title, cand.author, q, cand.play) < 0) continue;
        tried += 1;
        if (tried > 3) break;
        if (await biliDownload(s, parentCfg, cand.bvid, dest)) {
          if ((await checkHasLyrics(s, parentCfg, dest)) === false) {
            await unlink(dest).catch(() => undefined);
            continue;
          }
          return {
            ok: true, path: dest, title: cand.title, artist: cand.author,
            source: `bili/${cand.bvid}`, size: (await stat(dest)).size,
          };
        }
      }
    } catch {
      /* B 站失败就继续试 GD */
    }
  }
  if (["auto", "gd", "gdstudio", "music"].includes(src)) {
    try {
      const res = await gdDownload(s, parentCfg, q);
      if (res) return res;
    } catch {
      /* ignore */
    }
  }
  return { ok: false, reason: "哔哩哔哩和 GD 音乐台都没有找到带人声歌词的可下载版本" };
}

// ── 音色 ────────────────────────────────────────────────

export async function refNames(s: ResolvedCover): Promise<string[]> {
  try {
    return (await readdir(s.refsDir)).filter((n) => /\.wav$/i.test(n)).sort();
  } catch {
    return [];
  }
}

export function findVoice(s: ResolvedCover, names: string[], query: any): string | null {
  if (!names.length) return null;
  const q = String(query ?? "").trim().replace(/^[《"'“]+|[》"'”]+$/g, "");
  if (!q) {
    for (const cand of ["futiya_22s.wav", "futiya.wav"]) if (names.includes(cand)) return cand;
    return names[0];
  }
  const ql = q.toLowerCase();
  const alias = VOICE_ALIASES[ql];
  if (alias) {
    const hit = names.find((n) => n.toLowerCase().includes(alias));
    if (hit) return hit;
  }
  const exact = names.find((n) => n.toLowerCase() === ql + ".wav");
  if (exact) return exact;
  const part = names.find((n) => n.toLowerCase().includes(ql));
  if (part) return part;
  return null;
}

export function zhVoiceId(name: string | null): string {
  return (name ? basename(name, extname(name)) : "").toLowerCase() || "furina";
}

// ── 工具结果文案 ────────────────────────────────────────

function labelVoice(name: string): string {
  return { "anke.wav": "安可", "futiya_22s.wav": "芙提雅", "futiya.wav": "芙提雅", "yinse_15s.wav": "音色" }[name]
    ?? basename(name, extname(name));
}

// ── 翻唱服务 ────────────────────────────────────────────

export type CoverHooks = {
  /** 让嗓子引擎确保在运行（含闲置/崩溃后拉起），返回是否成功。 */
  ensureEngine?: () => Promise<{ ok: boolean; reason?: string } | boolean>;
  /** 嗓子 /health 是否就绪。 */
  engineHealthy?: () => Promise<boolean>;
  /** 改词模型桥（宿主对话模型）的地址；替代 Ollama 地址。 */
  llmBridgeUrl?: () => Promise<string>;
  /** 这一趟中文翻唱用哪个改词模型（跟随对话模型 / 手动选择，由 index.ts 解析）。 */
  llmModelFor?: (own: OwnConfig) => Promise<string> | string;
  log?: (message: string, extra?: unknown) => void;
};

type Ctx = { get?: (name: string, strict?: boolean) => any; config: any; logger?: any };

export class CoverService {
  ctx: Ctx;
  hooks: CoverHooks;
  busy = "";
  child: ChildProcess | null = null;
  private jobSignal: AbortSignal | null = null;
  /** 本次任务被 killCurrent()（页面「中止当前任务」/ 插件卸载）中止过；下一次任务开始时清零。 */
  cancelRequested = false;

  constructor(ctx: Ctx, hooks: CoverHooks = {}) {
    this.ctx = ctx;
    this.hooks = hooks;
  }

  private log(msg: string, extra?: unknown) {
    if (this.hooks.log) this.hooks.log(msg, extra);
    else this.ctx.logger?.info?.(msg, extra);
  }

  async context(): Promise<{ own: OwnConfig; parent: any; s: ResolvedCover }> {
    const own = await readOwn(this.ctx);
    let parent: any = {};
    try {
      parent = readParentConfig();
    } catch {
      parent = {};
    }
    const s = resolveCover(own, parent);
    if (this.hooks.llmBridgeUrl) {
      try {
        s.ollama = await this.hooks.llmBridgeUrl();
      } catch (error: any) {
        this.log(`[voice-hub] 改词模型桥不可用，中文改词会失败：${String(error?.message ?? error)}`);
      }
    }
    if (this.hooks.llmModelFor) {
      try {
        s.llmModel = String((await this.hooks.llmModelFor(own)) ?? "").trim();
      } catch (error: any) {
        this.log(`[voice-hub] 改词模型解析失败：${String(error?.message ?? error)}`);
      }
    }
    return { own, parent, s };
  }

  async panelInfo(): Promise<any> {
    const { own, parent, s } = await this.context();
    let songs = 0;
    try {
      songs = (await scanSongs(s)).length;
    } catch {
      songs = 0;
    }
    const names = await refNames(s);
    return {
      busy: this.busy,
      songs,
      songDirs: s.songDirs,
      refsDir: s.refsDir,
      voices: names,
      downloadDir: s.downloadDir,
      outDir: s.outDir,
      python: s.python,
      pythonOk: existsSync(s.python),
      asrPython: s.asrPython,
      asrPythonOk: existsSync(s.asrPython),
      ytdlpPython: s.ytdlpPython,
      coverScriptOk: existsSync(s.coverScript),
      zhScriptOk: existsSync(s.zhScript),
      lyricScriptOk: existsSync(s.lyricScript),
      autoDownload: s.autoDownload,
      gsvUrl: s.gsvUrl,
      device: normalizeDeviceValue(own.gsv_device) || "cpu",
      llmModel: s.llmModel,
    };
  }

  async listSongs(args: any): Promise<string> {
    const { s } = await this.context();
    const kw = String(args?.keyword ?? "").trim().toLowerCase();
    const limit = clampInt(args?.limit, 1, 200, 60);
    let rows = await scanSongs(s);
    if (kw) rows = rows.filter((r) => r.stem.toLowerCase().includes(kw) || r.name.toLowerCase().includes(kw));
    if (!rows.length) return "曲库里没有找到歌曲（扫描目录：" + s.songDirs.join("、") + "）。";
    const shown = rows.slice(0, limit);
    const lines = shown.map((r, i) => `${i + 1}. ${r.stem}`);
    const more = rows.length > shown.length ? `\n……还有 ${rows.length - shown.length} 首没列出，可以用关键词过滤。` : "";
    return `曲库里共 ${rows.length} 首歌：\n` + lines.join("\n") + more;
  }

  async voicesText(): Promise<string> {
    const { s } = await this.context();
    const names = await refNames(s);
    if (!names.length) return `音色目录里没有 WAV：${s.refsDir}`;
    const lines = names.map((n) => `- ${n}：${VOICE_LABELS[n] ?? n}`);
    return "可用音色（cover_song 的 voice 填文件名或中文名都行）：\n" + lines.join("\n");
  }

  async download(args: any): Promise<string> {
    const { s, parent } = await this.context();
    const q = String(args?.song ?? "").trim();
    if (!q) return "要下载哪首歌？请把歌名说清楚。";
    if (this.busy) return `正在${this.busy === "zh" ? "中文翻唱" : this.busy === "cover" ? "翻唱" : "下载"}上一首，等它结束再来（一次只能处理一首）。`;
    this.busy = "download";
    try {
      await ensureCoverDirs(s);
      const res = await onlineFetch(s, parent, q, String(args?.source || "auto"));
      if (!res.ok) {
        return `网上没找到《${q}》带歌词可唱的版本：${res.reason}。纯音乐/伴奏/无人声的版本会被过滤掉；`
          + "可以换个歌名或加上歌手名再试，或直接告诉用户只找到纯音乐/伴奏、唱不了，请用户换一首带歌词的歌。";
      }
      const title = res.title || q;
      const who = res.artist || "";
      const mb = (Number(res.size) || 0) / 1048576;
      const extra = res.cached ? "（之前下过，直接复用）" : "";
      return `已从 ${res.source} 下载《${title}》${who ? `（${who}）` : ""}，保存到 ${res.path}（${mb.toFixed(1)} MB）${extra}。`
        + `现在可以调 cover_song，song 参数填「${q}」来翻唱。`;
    } finally {
      this.busy = "";
    }
  }

  /** 本地优先；本地只有纯音乐/伴奏或没有时，联网找带人声歌词的版本。 */
  async resolveCoverSong(s: ResolvedCover, parent: any, songQ: string): Promise<{ song: SongRow | null; err: string }> {
    const rows = await scanSongs(s);
    const { song, cands } = findSong(songQ, rows);
    const okLocal = async (c: SongRow): Promise<boolean> => {
      if (isInstrumental(c.stem)) return false;
      return (await checkHasLyrics(s, parent, c.path)) !== false;
    };
    if (song && await okLocal(song)) return { song, err: "" };
    if (song) {
      for (const c of cands) {
        if (c === song) continue;
        if (await okLocal(c)) return { song: c, err: "" };
      }
      if (s.autoDownload) {
        const online = await onlineFetch(s, parent, songQ);
        if (online.ok) return { song: asSong(online, songQ), err: "" };
      }
      return {
        song: null,
        err: `《${song.stem}》是纯音乐/伴奏（没有歌词人声），唱不了；上网也没找到带人声的版本。`
          + "回复用户时说明这首是纯音乐/伴奏唱不了，请用户换一首有歌词的歌。",
      };
    }
    const good: SongRow[] = [];
    for (const c of cands) if (await okLocal(c)) good.push(c);
    if (good.length === 1) return { song: good[0], err: "" };
    if (good.length > 1) {
      const names = good.slice(0, 10).map((c) => `《${c.stem}》`).join("、");
      return { song: null, err: `「${songQ}」匹配到多首歌：${names}，请把歌名说完整一点。` };
    }
    if (s.autoDownload) {
      const online = await onlineFetch(s, parent, songQ);
      if (online.ok) return { song: asSong(online, songQ), err: "" };
    }
    if (cands.length) {
      const names = cands.slice(0, 6).map((c) => `《${c.stem}》`).join("、");
      return {
        song: null,
        err: `「${songQ}」在曲库里只找到纯音乐/伴奏（${names}），上网也没找到带人声歌词的版本。`
          + "回复用户时说明只找到纯音乐/伴奏唱不了，请用户换一首带歌词的歌。",
      };
    }
    return {
      song: null,
      err: `曲库里没有「${songQ}」这首歌，上网也没找到带人声歌词的可下载版本。`
        + "可以调 cover_list_songs 看看有哪些，或请用户换个歌名。",
    };
  }

  private async compressForSend(s: ResolvedCover, parent: any, final: string): Promise<string> {
    let size = 0;
    try {
      size = (await stat(final)).size;
    } catch {
      return final;
    }
    if (size <= 6 * 1024 * 1024) return final;
    const mp3 = final.replace(/\.[^./\\]+$/, "") + "_send.mp3";
    const run = await runProcess(s.ffmpeg, [
      "-y", "-hide_banner", "-loglevel", "error", "-i", final, "-vn", "-ac", "2",
      "-ar", "44100", "-codec:a", "libmp3lame", "-b:a", "96k", mp3,
    ], { timeoutMs: 300_000, env: childEnv(s, parent) });
    if (run.code === 0 && existsSync(mp3) && (await stat(mp3)).size > 1024) return mp3;
    return final;
  }

  /** 翻唱期间盯着嗓子引擎：脚本为了排障会 taskkill 引擎，这里负责叫父插件把它拉回来。 */
  private startEngineCaretaker(): () => void {
    let stopped = false;
    let checking = false;
    const tick = async () => {
      if (stopped || checking) return;
      checking = true;
      try {
        const healthy = this.hooks.engineHealthy ? await this.hooks.engineHealthy() : true;
        if (!healthy && !stopped) await this.hooks.ensureEngine?.();
      } catch {
        /* 下一轮再试 */
      } finally {
        checking = false;
      }
    };
    const timer = setInterval(tick, 5000);
    timer.unref?.();
    return () => {
      stopped = true;
      clearInterval(timer);
    };
  }

  async coverSong(args: any, signal?: AbortSignal): Promise<string> {
    const songQ = String(args?.song ?? "").trim();
    if (!songQ) return "要唱哪首歌？请告诉歌名（可以先调 cover_list_songs 看看曲库里有什么）。";
    if (this.busy) return "正在唱上一首，等它唱完再来（一次只能翻唱一首）。";
    this.cancelRequested = false;
    this.busy = "cover";
    try {
      const { s, parent } = await this.context();
      if (!existsSync(s.coverScript)) return `找不到翻唱脚本：${s.coverScript}`;
      await ensureCoverDirs(s);
      const { song, err } = await this.resolveCoverSong(s, parent, songQ);
      if (!song) return err;
      const names = await refNames(s);
      const refName = findVoice(s, names, args?.voice);
      if (!refName) return `没有叫「${args?.voice}」的音色。可用：${names.join("、")}`;
      const pitch = clampInt(args?.pitch, -12, 12, 0);
      const steps = clampInt(args?.steps, 10, 60, 30);
      const { start: clipStart, preview: clipSec } = clipParams(args);
      const remixOnly = Boolean(args?.remix_only);
      const voiceStem = basename(refName, extname(refName));
      const safeSong = song.stem.replace(/[^\w\u4e00-\u9fff.-]+/g, "_").slice(0, 60);
      const outPath = join(s.outDir, `${safeSong}_${voiceStem}${clipSec ? "_片段" : ""}${remixOnly ? "_重混" : ""}.wav`);
      this.log(`[voice-hub] 开始翻唱 ${song.path} -> ${outPath} (${refName})`);
      const started = Date.now();
      const run = await runProcess(s.python, [
        "-u", s.coverScript,
        "--input", song.path,
        "--ref", join(s.refsDir, refName),
        "--out", outPath,
        "--steps", String(steps),
        "--pitch", String(pitch),
        "--vocal-offset-db", String(s.vocalOffsetDb),
        ...(clipSec || clipStart ? ["--start", String(clipStart), "--duration", String(clipSec)] : []),
        ...(remixOnly ? ["--remix-only"] : []),
      ], {
        env: childEnv(s, parent),
        timeoutMs: s.waitMs,
        signal,
        onLine: (line) => this.log(`[cover] ${line}`),
      });
      const elapsed = (Date.now() - started) / 1000;
      if (this.cancelRequested) return `翻唱《${song.stem}》已取消，没有成品。`;
      if (run.timedOut) return `翻唱《${song.stem}》超时（超过 ${Math.floor(s.waitMs / 1000)} 秒），已中止。`;
      if (run.code !== 0) {
        const tail = run.output.trim().split(/\r?\n/).slice(-4).join("\n");
        return `翻唱《${song.stem}》失败（退出码 ${run.code}）：${tail.slice(-400)}`;
      }
      const m = /^OUTPUT:\s*(.+\.wav)\s*$/m.exec(run.output);
      const final = m ? m[1].trim() : outPath;
      if (!existsSync(final) || (await stat(final)).size < 1024) return `翻唱跑完了但没有产出有效音频：${final}`;
      const sendPath = await this.compressForSend(s, parent, final);
      const sizeMb = (await stat(final)).size / 1048576;
      const noAcc = run.output.includes("NO_ACCOMPANIMENT");
      this.log(`[voice-hub] 翻唱完成 ${final} (${sizeMb.toFixed(1)}MB, ${elapsed.toFixed(0)}s)`);
      return `翻唱《${song.stem}》${clipSec ? "试听片段" : ""}已完成（成品 ${sizeMb.toFixed(1)} MB，用时 ${elapsed.toFixed(0)} 秒）${clipSec ? `（片段：${clipStart} 秒起，取 ${clipSec} 秒）` : ""}。`
        + (clipSec ? "这是试听片段，用户满意后可以去掉 preview_seconds 再唱整首。\n" : "")
        + "把下面这一行原样放进回复里，页面上会出现播放器：\n"
        + `[[voice:${sendPath}]]\n`
        + (noAcc ? "（注意：这首歌是清唱素材，本身没有伴奏，成品只有人声；可以换一首带伴奏的歌，或把同名伴奏文件放在歌曲旁边再唱。）\n" : "")
        + "回复用户时不要播报歌名、音色、用时，也不要说「唱完了，××，××的嗓子」，贴完播放器标记后说一两句自然的话或点评；事后不要重复调用。";
    } finally {
      this.busy = "";
    }
  }

  async coverChinese(args: any, signal?: AbortSignal): Promise<string> {
    const songQ = String(args?.song ?? "").trim();
    if (!songQ) return "要中文翻唱哪首歌？请告诉歌名（可以先调 cover_list_songs 看看曲库里有什么）。";
    if (this.busy) return "正在唱上一首，等它唱完再来（一次只能翻唱一首）。";
    this.cancelRequested = false;
    this.busy = "zh";
    let stopCaretaker: (() => void) | null = null;
    try {
      const { s, parent } = await this.context();
      if (!existsSync(s.zhScript)) return `找不到中文翻唱脚本：${s.zhScript}`;
      await ensureCoverDirs(s);
      const { song, err } = await this.resolveCoverSong(s, parent, songQ);
      if (!song) return err;
      const names = await refNames(s);
      const voiceId = zhVoiceId(findVoice(s, names, args?.voice));
      const voiceLabel = voiceId;
      const pitch = clampInt(args?.pitch, -12, 12, 0);
      const polish = args?.polish === undefined || args?.polish === null ? true : Boolean(args.polish);
      const lyricsArg = String(args?.lyrics ?? "").trim();
      const { start: clipStart, preview: clipSec } = clipParams(args);
      const remixOnly = Boolean(args?.remix_only);
      const safeSong = song.stem.replace(/[^\w\u4e00-\u9fff.-]+/g, "_").slice(0, 60);
      const outPath = join(s.outDir, `${safeSong}_中文翻唱_${voiceId}${clipSec ? "_片段" : ""}${remixOnly ? "_重混" : ""}.wav`);
      const draftOnly = Boolean(args?.preview_lyrics);
      const draftPath = join(s.outDir, "drafts", `${safeSong}_${voiceId}${clipSec ? `_${clipStart}_${clipSec}` : ""}_draft.json`);

      // 中文翻唱要逐句调嗓子 /tts：先确保引擎在跑，翻唱过程中由 caretaker 负责被脚本结束后拉回来。
      try {
        if (this.hooks.engineHealthy && !(await this.hooks.engineHealthy())) await this.hooks.ensureEngine?.();
      } catch {
        /* 引擎没起来时脚本会报具体错误 */
      }
      stopCaretaker = this.startEngineCaretaker();

      const cmd = [
        "-u", s.zhScript,
        "--input", song.path,
        "--out", outPath,
        "--voice", voiceId,
        "--pitch", String(pitch),
        "--steps", String(s.zhSteps),
        "--vocal-offset-db", String(s.zhVocalOffsetDb),
        "--title", song.stem,
      ];
      cmd.push("--lyrics-draft", draftPath);
      if (draftOnly) cmd.push("--draft-only");
      if (lyricsArg) cmd.push("--text", lyricsArg);
      else if (!polish) cmd.push("--no-polish");
      if (clipSec || clipStart) cmd.push("--start", String(clipStart), "--duration", String(clipSec));
      if (remixOnly) cmd.push("--remix-only");
      this.log(`[voice-hub] 开始中文翻唱 ${song.path} -> ${outPath} (${voiceLabel}, polish=${polish})`);
      const started = Date.now();
      const run = await runProcess(s.python, cmd, {
        env: childEnv(s, parent),
        timeoutMs: s.zhWaitMs,
        signal,
        onLine: (line) => this.log(`[cover-zh] ${line}`),
      });
      const elapsed = (Date.now() - started) / 1000;
      if (this.cancelRequested) return `中文翻唱《${song.stem}》已取消，没有成品。`;
      if (run.timedOut) return `中文翻唱《${song.stem}》超时（超过 ${Math.floor(s.zhWaitMs / 1000)} 秒），已中止。`;
      if (run.code !== 0) {
        const tail = run.output.trim().split(/\r?\n/).slice(-6).join("\n");
        return `中文翻唱《${song.stem}》失败（退出码 ${run.code}）：${tail.slice(-500)}`;
      }
      if (draftOnly) {
        let draft: any = null;
        try {
          if (existsSync(draftPath)) draft = JSON.parse(await readFile(draftPath, "utf8"));
        } catch {
          draft = null;
        }
        if (!draft || !Array.isArray(draft.units) || !draft.units.length) {
          return `歌词草稿没写出来（${draftPath}）；尾巴：${run.output.trim().split(/\r?\n/).slice(-4).join("\n").slice(-300)}`;
        }
        const lines = draft.units.map((u: any, k: number) => `${k + 1}. ${u.zh || "（空）"}　←　${u.orig || ""}`).join("\n");
        this.log(`[voice-hub] 中文翻唱歌词草稿《${song.stem}》${draft.units.length} 句，用时 ${elapsed.toFixed(0)}s`);
        return `中文翻唱《${song.stem}》的歌词草稿出来了（${draft.units.length} 句，${elapsed.toFixed(0)} 秒，还没开始唱）：\n` +
          lines +
          `\n\n左边是要唱的中文、右边是原唱听出来的词。先给用户看这份词：` +
          `有听错/想改的地方就让用户说怎么改，或直接让用户确认。` +
          `确认后调 cover_song_chinese（song 照旧，可带 voice / pitch / preview_seconds / start_seconds）：` +
          `要改词就带上 lyrics（改好的每句用 | 分隔，按上面的顺序），不用改就不带 lyrics。这块草稿会被直接复用，不会再识别一遍。`;
      }
      const m = /^OUTPUT:\s*(.+\.wav)\s*$/m.exec(run.output);
      const final = m ? m[1].trim() : outPath;
      if (!existsSync(final) || (await stat(final)).size < 1024) return `中文翻唱跑完了但没有产出有效音频：${final}`;
      const noAcc = run.output.includes("NO_ACCOMPANIMENT");
      let lyricsTxt = "";
      const lm = /^LYRICS_FILE:\s*(.+?)\s*$/m.exec(run.output);
      if (lm) {
        try {
          const lf = lm[1].trim();
          if (existsSync(lf)) lyricsTxt = (await readFile(lf, "utf8")).trim();
        } catch {
          lyricsTxt = "";
        }
      }
      const sendPath = await this.compressForSend(s, parent, final);
      const sizeMb = (await stat(final)).size / 1048576;
      this.log(`[voice-hub] 中文翻唱完成 ${final} (${sizeMb.toFixed(1)}MB, ${elapsed.toFixed(0)}s)`);
      let reply = `中文翻唱《${song.stem}》${clipSec ? "试听片段" : ""}已完成（成品 ${sizeMb.toFixed(1)} MB，用时 ${elapsed.toFixed(0)} 秒）${clipSec ? `（片段：${clipStart} 秒起，取 ${clipSec} 秒）` : ""}。`
        + (clipSec ? "这是试听片段，用户满意后可以去掉 preview_seconds 再唱整首。\n" : "")
        + "把下面这一行原样放进回复里，页面上会出现播放器：\n"
        + `[[voice:${sendPath}]]\n`;
      if (noAcc) reply += "（注意：这首歌是清唱素材，本身没有伴奏，成品只有人声；可以换一首带伴奏的歌，或把同名伴奏文件放在歌曲旁边再唱。）\n";
      if (lyricsTxt) {
        if (lyricsTxt.length > 1600) lyricsTxt = lyricsTxt.slice(0, 1600).trimEnd() + "\n……";
        reply += "中文歌词：\n" + lyricsTxt + "\n";
      }
      reply += "回复用户时不要播报歌名、音色、用时（不要说「唱完了，××，××的嗓子」），贴完播放器标记（和歌词）后说一两句自然的话即可；事后不要重复调用。";
      return reply;
    } finally {
      stopCaretaker?.();
      this.busy = "";
    }
  }

  killCurrent(): void {
    this.cancelRequested = true;
    const c = this.child;
    if (c) killTree(c);
    // coverSong / coverChinese / 下载都走 runProcess，真正的子进程记在 liveChildren 里；一次只跑一个任务，全收掉即可。
    killAllCoverChildren();
    this.child = null;
    this.jobSignal = null;
  }
}
