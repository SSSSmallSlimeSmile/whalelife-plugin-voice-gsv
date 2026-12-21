/*! 翻唱子插件（voice-gsv/hub）：配置、路径与父插件（嗓子）配置读写。
 *
 * 子插件装在 plugins/voice-gsv/sub/hub/，自己的配置走 ctx.config → plugins/voice-gsv/sub/hub/data/config.json；
 * 嗓子的配置在 plugins/voice-gsv/data/config.json，直接读写文件（父插件每次 reload 都会重新读盘）。
 */
import { existsSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

export const HERE = dirname(fileURLToPath(import.meta.url));
export const PARENT_DIR = resolve(HERE, "..", "..");
export const WL_ROOT = resolve(PARENT_DIR, "..", "..");
export const OWN_DATA = join(HERE, "data");
export const PARENT_DATA = join(PARENT_DIR, "data");
export const PARENT_CONFIG_FILE = join(PARENT_DATA, "config.json");
export const DEVICE_STATE_FILE = join(OWN_DATA, "device_state.json");
export const BUSY_FILE = join(OWN_DATA, "gsv_busy.json");
export const IS_WIN = process.platform === "win32";

export type VoicePolicy = {
  enabled: boolean;
  length_guard: boolean;
  max_chars: number;
  every_n: number;
  prob_enabled: boolean;
  prob_percent: number;
};

export type PanelParams = {
  temperature: number;
  top_k: number;
  top_p: number;
  cfg_rate: number;
  repetition_penalty: number;
  fragment_interval: number;
  seed: number;
  text_split_method: string;
};

export type CoverConfig = {
  python_path: string;
  ytdlp_python: string;
  asr_python: string;
  seed_vc_root: string;
  refs_dir: string;
  song_dirs: string;
  download_dir: string;
  out_dir: string;
  vocal_offset_db: number;
  zh_vocal_offset_db: number;
  wait_ms: number;
  zh_wait_ms: number;
  auto_download: boolean;
  cover_script: string;
  zh_cover_script: string;
  lyric_check_script: string;
  whisper_root: string;
  asr_site: string;
  ffmpeg: string;
  tmp_dir: string;
  ollama: string;
  zh_steps: number;
};

export type OwnConfig = {
  gsv_device: string;
  gsv_threads: number;
  voice_policy: VoicePolicy;
  panel_params: PanelParams;
  cover: CoverConfig;
};

export const POLICY_DEFAULTS: VoicePolicy = {
  enabled: true,
  length_guard: true,
  max_chars: 80,
  every_n: 1,
  prob_enabled: false,
  prob_percent: 50,
};

export const PANEL_DEFAULTS: PanelParams = {
  temperature: 0.8,
  top_k: 30,
  top_p: 0.8,
  cfg_rate: 0.6,
  repetition_penalty: 1.1,
  fragment_interval: 0.3,
  seed: -1,
  text_split_method: "cut5",
};

export const COVER_DEFAULTS: CoverConfig = {
  python_path: "",
  ytdlp_python: "",
  asr_python: "",
  seed_vc_root: "",
  refs_dir: "",
  song_dirs: "",
  download_dir: "D:/mp3/新增",
  out_dir: "",
  vocal_offset_db: -2.0,
  zh_vocal_offset_db: -2.0,
  wait_ms: 900000,
  zh_wait_ms: 2400000,
  auto_download: true,
  cover_script: "",
  zh_cover_script: "",
  lyric_check_script: "",
  whisper_root: "",
  asr_site: "",
  ffmpeg: "",
  tmp_dir: "",
  ollama: "http://127.0.0.1:11434",
  zh_steps: 8,
};

export const DEFAULTS: OwnConfig = {
  gsv_device: "cpu",
  gsv_threads: 16,
  voice_policy: { ...POLICY_DEFAULTS },
  panel_params: { ...PANEL_DEFAULTS },
  cover: { ...COVER_DEFAULTS },
};

function num(value: any, lo: number, hi: number, fallback: number, integer = false): number {
  const n = typeof value === "number" ? value : typeof value === "string" && value.trim() !== "" ? Number(value) : NaN;
  if (!Number.isFinite(n)) return fallback;
  const clamped = Math.max(lo, Math.min(hi, n));
  return integer ? Math.round(clamped) : clamped;
}

export function normBool(value: any, fallback: boolean): boolean {
  if (typeof value === "boolean") return value;
  if (typeof value === "string") return ["1", "true", "yes", "on", "是"].includes(value.trim().toLowerCase());
  if (typeof value === "number") return value !== 0;
  return fallback;
}

export function normalizePolicy(raw: any, base: VoicePolicy = POLICY_DEFAULTS): VoicePolicy {
  const r = raw && typeof raw === "object" ? raw : {};
  return {
    enabled: normBool(r.enabled, base.enabled),
    length_guard: normBool(r.length_guard, base.length_guard),
    max_chars: num(r.max_chars, 10, 2000, base.max_chars, true),
    every_n: num(r.every_n, 1, 50, base.every_n, true),
    prob_enabled: normBool(r.prob_enabled, base.prob_enabled),
    prob_percent: num(r.prob_percent, 0, 100, base.prob_percent, true),
  };
}

export function normalizePanelParams(raw: any, base: PanelParams = PANEL_DEFAULTS): PanelParams {
  const r = raw && typeof raw === "object" ? raw : {};
  const split = typeof r.text_split_method === "string" && /^cut[0-5]$/.test(r.text_split_method)
    ? r.text_split_method : base.text_split_method;
  return {
    temperature: num(r.temperature, 0.05, 2.0, base.temperature),
    top_k: num(r.top_k, 1, 200, base.top_k, true),
    top_p: num(r.top_p, 0, 1, base.top_p),
    cfg_rate: num(r.cfg_rate, 0, 2, base.cfg_rate),
    repetition_penalty: num(r.repetition_penalty, 0.5, 3.0, base.repetition_penalty),
    fragment_interval: num(r.fragment_interval, 0, 2.0, base.fragment_interval),
    seed: num(r.seed, -1, 2147483647, base.seed, true),
    text_split_method: split,
  };
}

function str(value: any, fallback: string): string {
  return typeof value === "string" ? value.trim() : fallback;
}

export function normalizeCover(raw: any, base: CoverConfig = COVER_DEFAULTS): CoverConfig {
  const r = raw && typeof raw === "object" ? raw : {};
  return {
    python_path: str(r.python_path, base.python_path),
    ytdlp_python: str(r.ytdlp_python, base.ytdlp_python),
    asr_python: str(r.asr_python, base.asr_python),
    seed_vc_root: str(r.seed_vc_root, base.seed_vc_root),
    refs_dir: str(r.refs_dir, base.refs_dir),
    song_dirs: str(r.song_dirs, base.song_dirs),
    download_dir: str(r.download_dir, base.download_dir),
    out_dir: str(r.out_dir, base.out_dir),
    vocal_offset_db: num(r.vocal_offset_db, -12, 0, base.vocal_offset_db),
    zh_vocal_offset_db: num(r.zh_vocal_offset_db, -12, 0, base.zh_vocal_offset_db),
    wait_ms: num(r.wait_ms, 60000, 3600000, base.wait_ms, true),
    zh_wait_ms: num(r.zh_wait_ms, 180000, 7200000, base.zh_wait_ms, true),
    auto_download: normBool(r.auto_download, base.auto_download),
    cover_script: str(r.cover_script, base.cover_script),
    zh_cover_script: str(r.zh_cover_script, base.zh_cover_script),
    lyric_check_script: str(r.lyric_check_script, base.lyric_check_script),
    whisper_root: str(r.whisper_root, base.whisper_root),
    asr_site: str(r.asr_site, base.asr_site),
    ffmpeg: str(r.ffmpeg, base.ffmpeg),
    tmp_dir: str(r.tmp_dir, base.tmp_dir),
    ollama: str(r.ollama, base.ollama) || base.ollama,
    zh_steps: num(r.zh_steps, 4, 32, base.zh_steps, true),
  };
}

export function normalizeDeviceValue(value: any): string {
  const v = String(value ?? "").trim().toLowerCase();
  if (v === "cpu" || v === "处理器") return "cpu";
  if (["gpu", "vulkan", "cuda", "显卡"].includes(v)) return "gpu";
  let m = /^(?:gpu|vulkan)\s*[:：]\s*(\d{1,2})$/.exec(v);
  if (m) return "gpu:" + m[1];
  return "";
}

export function normalizeOwn(raw: any): OwnConfig {
  const r = raw && typeof raw === "object" ? raw : {};
  const device = normalizeDeviceValue(r.gsv_device) || DEFAULTS.gsv_device;
  return {
    gsv_device: device,
    gsv_threads: num(r.gsv_threads, 1, 64, DEFAULTS.gsv_threads, true),
    voice_policy: normalizePolicy(r.voice_policy, DEFAULTS.voice_policy),
    panel_params: normalizePanelParams(r.panel_params, DEFAULTS.panel_params),
    cover: normalizeCover(r.cover, DEFAULTS.cover),
  };
}

export async function readOwn(ctx: any): Promise<OwnConfig> {
  let raw: any = {};
  try {
    raw = await ctx.config.read("config.json");
  } catch {
    raw = {};
  }
  return normalizeOwn(raw);
}

export async function writeOwn(ctx: any, cfg: OwnConfig): Promise<void> {
  await ctx.config.save("config.json", cfg);
}

export function ensureOwnData(): void {
  mkdirSync(OWN_DATA, { recursive: true });
}

function stamp(now = new Date()): string {
  const p = (n: number, w = 2) => String(n).padStart(w, "0");
  return `${now.getFullYear()}${p(now.getMonth() + 1)}${p(now.getDate())}-${p(now.getHours())}${p(now.getMinutes())}${p(now.getSeconds())}`;
}

export function backupFile(file: string, prefix: string): string {
  try {
    if (!existsSync(file)) return "";
    const dir = join(OWN_DATA, "backups");
    mkdirSync(dir, { recursive: true });
    const dest = join(dir, `${prefix}-${stamp()}.json`);
    writeFileSync(dest, readFileSync(file));
    return dest;
  } catch {
    return "";
  }
}

export function writeJsonAtomic(file: string, data: any): void {
  mkdirSync(dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
  writeFileSync(tmp, JSON.stringify(data, null, 2) + "\n", "utf8");
  renameSync(tmp, file);
}

export function parentConfigExists(): boolean {
  return existsSync(PARENT_CONFIG_FILE);
}

export function readParentConfig(): any {
  if (!parentConfigExists()) throw new Error(`找不到嗓子配置：${PARENT_CONFIG_FILE}`);
  let data: any;
  try {
    data = JSON.parse(readFileSync(PARENT_CONFIG_FILE, "utf8"));
  } catch (error: any) {
    throw new Error(`嗓子配置读不出来（${PARENT_CONFIG_FILE}）：${error?.message ?? error}`);
  }
  if (!data || typeof data !== "object" || Array.isArray(data)) throw new Error("嗓子配置格式不对");
  return data;
}

export function saveParentConfig(data: any): { backup: string; file: string } {
  const backup = backupFile(PARENT_CONFIG_FILE, "voice-gsv-config.before-hub");
  writeJsonAtomic(PARENT_CONFIG_FILE, data);
  return { backup, file: PARENT_CONFIG_FILE };
}

export function readDeviceState(): any {
  try {
    const data = JSON.parse(readFileSync(DEVICE_STATE_FILE, "utf8"));
    return data && typeof data === "object" ? data : {};
  } catch {
    return {};
  }
}

export function writeDeviceState(device: string, pid = 0): void {
  try {
    ensureOwnData();
    const label = normalizeDeviceValue(device).startsWith("gpu") ? "GPU" : "CPU";
    const arg = normalizeDeviceValue(device) === "cpu" ? "cpu"
      : normalizeDeviceValue(device).startsWith("gpu:") ? "vulkan:" + normalizeDeviceValue(device).split(":")[1] : "vulkan";
    writeJsonAtomic(DEVICE_STATE_FILE, {
      device: normalizeDeviceValue(device) || "cpu",
      label,
      arg,
      pid: Number(pid) || 0,
      at: Date.now(),
    });
  } catch {
    /* 状态写不进去只影响面板显示 */
  }
}

export function clearDeviceState(): void {
  try {
    unlinkSync(DEVICE_STATE_FILE);
  } catch {
    /* 本来就没有 */
  }
}

/** 把父插件 gsv.args 里的 --device / --threads 换成目标设备，其它参数原样保留。 */
export function applyDeviceArgs(args: any, device: string, threads: number): string[] {
  const dev = normalizeDeviceValue(device) || "cpu";
  const devArg = dev === "cpu" ? "cpu" : dev.startsWith("gpu:") ? "vulkan:" + dev.split(":")[1] : "vulkan";
  const list = Array.isArray(args) ? args.map((x) => String(x)) : [];
  const out: string[] = [];
  for (let i = 0; i < list.length; i += 1) {
    const low = list[i].toLowerCase();
    if (low === "--device" || low === "--threads") {
      i += 1;
      continue;
    }
    if (low.startsWith("--device=") || low.startsWith("--threads=")) continue;
    out.push(list[i]);
  }
  out.push("--device", devArg);
  if (devArg === "cpu") out.push("--threads", String(Math.max(1, Math.min(64, Math.round(threads || 16)))));
  return out;
}

export function deviceLabel(value: any): string {
  const dev = normalizeDeviceValue(value);
  if (!dev) return "";
  return dev.startsWith("gpu") ? "GPU" : "CPU";
}

export function gsvEndpoint(parentCfg: any): { base: string; host: string; port: number } {
  const g = parentCfg?.gsv && typeof parentCfg.gsv === "object" ? parentCfg.gsv : {};
  const port = Number(g.port) || 9880;
  const host = String(g.host || "127.0.0.1");
  let base = `http://${host}:${port}`;
  const top = String(parentCfg?.url || "").trim();
  if (top && /^http:\/\/(127\.0\.0\.1|localhost)(:\d+)?$/i.test(top)) base = top.replace(/\/+$/, "");
  return { base, host: host === "0.0.0.0" ? "127.0.0.1" : host, port };
}

export function allowDirs(parentCfg: any): string[] {
  const args = Array.isArray(parentCfg?.gsv?.args) ? parentCfg.gsv.args.map((x: any) => String(x)) : [];
  const dirs: string[] = [];
  for (let i = 0; i < args.length; i += 1) {
    const a = args[i];
    if (a === "--allow-path" && args[i + 1]) dirs.push(args[i + 1]);
    else if (a.startsWith("--allow-path=")) dirs.push(a.slice("--allow-path=".length));
  }
  return dirs.filter(Boolean);
}
