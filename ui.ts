/*! WhaleLife「嗓子」插件页：引擎启停 + 语音参数 + 自动念，一页管完。 */

export async function readBody(req: any): Promise<any> {
  return new Promise((resolve) => {
    let raw = "";
    req.on("data", (chunk: any) => {
      raw += chunk;
    });
    req.on("end", () => {
      try {
        resolve(raw ? JSON.parse(raw) : {});
      } catch {
        resolve({});
      }
    });
    req.on("error", () => resolve({}));
  });
}

import { ENGINE_ASSET } from "./deploy.ts";

/** gsv.cpp 的正式发布页：引擎包、patch 包、Linux 包都在这里。 */
const ENGINE_RELEASES = "https://github.com/KakaruHayate/gsv.cpp/releases";

const bool = (v: any) => v === true || v === "on" || v === "true";
const text = (v: any) => String(v ?? "").trim();

/** 「情绪」页三处可编辑提示词的内置版本。页面文本框里看到的就是这份；原样存回时存空（= 跟内置走）。 */
export const TONE_PROMPT_DEFAULT = "你在给一段文字挑朗读情绪。可选情绪只有这些：{{tones}}。只回答其中一个词的原文，不要解释、不要标点。拿不准就回答「无」。";
export const TONE_PROMPT_SEGMENTS_DEFAULT = "你在给一段文字的每一小段挑朗读情绪。可选情绪只有这些：{{tones}}。逐段回答，只输出一个 JSON 字符串数组，长度和给出的段数一样，每项是那一段对应的情绪词原文；这一段没什么情绪就写「无」。不要解释、不要代码块围栏。";
export const TONE_PROMPT_SOURCE_DEFAULT = "下面是一个配音素材库里的台词片段，每行前面是编号。要挑一条说话口气最像「{{tone}}」{{hint}}的。只回答编号，不要解释、不要标点；没有合适的就回答 0。";

/** 「semi」档的内置识别词：每行「情绪: 词, 词」。情绪名要在该音色自己存过的情绪里才生效；按行顺序，先命中的算。 */
export const SEMI_WORDS_DEFAULT = [
  "生气: 气死, 气炸, 太过分, 欺负人, 可恶, 火大, 烦死, 恼火, 生气, 受不了, 受够了",
  "委屈: 呜呜, 想哭, 哭死, 好委屈, 好惨, 委屈, 难过, 伤心, 别不理我, 心酸, 委屈巴巴",
  "慌张: 怎么办呀, 糟了, 完蛋, 急死, 不好了, 慌了, 来不及",
  "兴奋: 太棒了, 哇塞, 好耶, 太好了, 超棒, 激动, 兴奋, 期待",
  "得意: 厉害吧, 猜猜, 佩服我吧, 得意, 骄傲, 了不起",
  "轻快: 哈哈, 开森, 好开心, 开心, 笑死, 嘿嘿, 嘻嘻, 快乐",
  "慵懒: 好困, 想睡, 躺平, 没劲, 累了, 困死, 懒得, 好累",
  "害羞: 害羞, 脸红, 别看我, 不好意思, 羞死",
  "安抚: 别怕, 不怕, 没事的, 慢慢来, 我在呢, 别紧张, 放心",
  "撒娇: 好不好嘛, 人家, 抱抱, 亲亲, 嘤嘤嘤",
].join("\n");

/** 只认数字和数字字符串：true、[1] 这类被 Number() 变成 1 的值一律拒绝。 */
const numberOnly = (v: any): number => (typeof v === "number" ? v : typeof v === "string" && v.trim() !== "" ? Number(v) : NaN);

/** 返回 { top, gsv }：顶层是语音参数，gsv 是服务进程那一组。 */
/** 情绪参数预设的整形：只认这几个键，超范围夹回来，非数字丢掉。 */
export function toneParamsOf(raw: any): Record<string, number> {
  const out: Record<string, number> = {};
  if (!raw || typeof raw !== "object") return out;
  const spec: [string, number, number, boolean][] = [
    ["speed", 0.5, 2, false],
    ["sample_steps", 0, 32, true],
    ["temperature", 0, 2, false],
    ["top_p", 0, 1, false],
    ["top_k", 0, 200, true],
    ["cfg_rate", 0, 3, false],
    ["repetition_penalty", 0, 5, false],
  ];
  for (const [key, min, max, int] of spec) {
    const v = (raw as any)[key];
    if (v === undefined || v === null || v === "") continue;
    const n = Number(v);
    if (!Number.isFinite(n)) continue;
    const c = Math.min(max, Math.max(min, n));
    out[key] = int ? Math.round(c) : Math.round(c * 100) / 100;
  }
  return out;
}

export function sanitize(input: any): { top: Record<string, unknown>; gsv: Record<string, unknown> } {
  const raw = input && typeof input === "object" ? input : {};
  // 页面提交的是 { top, gsv } 两段；直接 POST 平铺字段也认。
  const nested = raw.top && typeof raw.top === "object" ? raw.top : null;
  const nestedGsv = raw.gsv && typeof raw.gsv === "object" ? raw.gsv : null;
  const src: any = nested || nestedGsv ? { ...(nested ?? {}), ...(nestedGsv ?? {}) } : raw;
  const top: Record<string, unknown> = {};
  const gsv: Record<string, unknown> = {};

  for (const key of ["enabled", "auto_start", "stop_on_exit"]) {
    if (key in src) {
      const target = key === "enabled" ? top : gsv;
      target[key] = bool(src[key]);
    }
  }
  if ("webui_stop_on_exit" in src) top.webui_stop_on_exit = bool(src.webui_stop_on_exit);
  if ("url" in src) {
    const value = text(src.url);
    if (value) top.url = value.replace(/\/+$/, "");
  }
  if ("ref_audio" in src) top.ref_audio = text(src.ref_audio);
  if ("prompt_text" in src) top.prompt_text = text(src.prompt_text);
  if ("text_lang" in src) {
    const value = text(src.text_lang) || "auto";
    if (/^[A-Za-z_]{2,12}$/.test(value)) top.text_lang = value;
  }
  if ("prompt_lang" in src) {
    const value = text(src.prompt_lang) || "zh";
    if (/^[A-Za-z_]{2,12}$/.test(value)) top.prompt_lang = value;
  }
  if ("speed" in src) {
    const n = Number(src.speed);
    if (Number.isFinite(n)) top.speed = Math.min(2, Math.max(0.5, Math.round(n * 10) / 10));
  }
  if ("voice" in src) {
    const value = text(src.voice);
    if (!value || /^[A-Za-z0-9_.-]{1,64}$/.test(value)) top.voice = value;
  }
  if ("voice_name" in src) {
    const value = text(src.voice_name);
    if (!value || /^[^\s]{1,40}$/.test(value)) top.voice_name = value;
  }
  if ("tone_model" in src) {
    const value = text(src.tone_model);
    if (!value || /^[A-Za-z0-9_.:-]{1,80}$/.test(value)) top.tone_model = value;
  }
  if ("tone_timeout_ms" in src) {
    const n = numberOnly(src.tone_timeout_ms);
    if (Number.isFinite(n) && n > 0) top.tone_timeout_ms = Math.min(30000, Math.max(200, Math.round(n)));
  }
  if ("short_retry" in src) {
    const n = numberOnly(src.short_retry);
    if (Number.isFinite(n) && n >= 0) top.short_retry = Math.min(4, Math.max(0, Math.round(n)));
  }
  if ("speak_part_chars" in src) {
    const n = numberOnly(src.speak_part_chars);
    if (Number.isFinite(n) && n >= 1) top.speak_part_chars = Math.min(600, Math.max(50, Math.round(n)));
  }
  if ("tail_silence_ms" in src) {
    const n = numberOnly(src.tail_silence_ms);
    if (Number.isFinite(n) && n >= 0) top.tail_silence_ms = Math.min(2000, Math.max(0, Math.round(n)));
  }
  if ("fragment_interval" in src) {
    const raw = text(src.fragment_interval);
    if (raw === "") top.fragment_interval = null;
    else {
      const n = numberOnly(raw);
      if (Number.isFinite(n) && n >= 0) top.fragment_interval = Math.round(Math.min(3, Math.max(0, n)) * 100) / 100;
    }
  }
  if ("tone_source_dir" in src) {
    const value = text(src.tone_source_dir);
    if (value.length <= 300 && !/[<>|"]/.test(value)) top.tone_source_dir = value;
  }
  if ("semi_words" in src) {
    const value = text(src.semi_words);
    if (value.length <= 4000 && !/[<>]/.test(value)) top.semi_words = value === SEMI_WORDS_DEFAULT ? "" : value;
  }
  for (const [key, def] of [["tone_prompt", TONE_PROMPT_DEFAULT], ["tone_prompt_segments", TONE_PROMPT_SEGMENTS_DEFAULT], ["tone_prompt_source", TONE_PROMPT_SOURCE_DEFAULT]] as [string, string][]) {
    if (!(key in src)) continue;
    const value = text((src as any)[key]);
    if (value.length <= 2000 && !/[<>]/.test(value)) top[key] = value === def ? "" : value;
  }
  // 语音规则（「语音规则」页的 6 个控件；默认关）。页面按 vp_* 平铺提交，直接 POST 也认 voice_policy 对象。
  {
    const vpObj: any = src.voice_policy && typeof src.voice_policy === "object" ? src.voice_policy : null;
    const vpFlat = ["vp_enabled", "vp_length_guard", "vp_max_chars", "vp_every_n", "vp_prob_enabled", "vp_prob_percent", "vp_no_english"].some((k) => k in src);
    if (vpObj || vpFlat) {
      const pick = (flatKey: string, objKey: string) => (flatKey in src ? src[flatKey] : vpObj ? vpObj[objKey] : undefined);
      const clampInt = (v: any, lo: number, hi: number, fb: number) => {
        const n = numberOnly(v);
        return Number.isFinite(n) ? Math.min(hi, Math.max(lo, Math.round(n))) : fb;
      };
      top.voice_policy = {
        enabled: bool(pick("vp_enabled", "enabled")),
        length_guard: bool(pick("vp_length_guard", "length_guard")),
        max_chars: clampInt(pick("vp_max_chars", "max_chars"), 10, 2000, 80),
        every_n: clampInt(pick("vp_every_n", "every_n"), 1, 50, 1),
        prob_enabled: bool(pick("vp_prob_enabled", "prob_enabled")),
        prob_percent: clampInt(pick("vp_prob_percent", "prob_percent"), 0, 100, 50),
        no_english: bool(pick("vp_no_english", "no_english")),
      };
    }
  }
  if ("tune_presets" in src) {
    const list = Array.isArray(src.tune_presets) ? src.tune_presets : [];
    const kept: { name: string; params: Record<string, unknown> }[] = [];
    const numSpec: [string, number, number, boolean][] = [
      ["speed", 0.5, 2, false], ["sample_steps", 0, 32, true], ["temperature", 0, 2, false],
      ["top_p", 0, 1, false], ["top_k", 0, 200, true], ["cfg_rate", 0, 3, false],
      ["repetition_penalty", 0, 5, false], ["seed", -1, 2147483647, true],
    ];
    for (const one of list) {
      if (!one || typeof one !== "object") continue;
      const pname = text((one as any).name).replace(/[\s@<>]/g, "").slice(0, 24);
      if (!pname) continue;
      const rawp = (one as any).params && typeof (one as any).params === "object" ? (one as any).params : {};
      const params: Record<string, unknown> = {};
      for (const [k, mn, mx, int] of numSpec) {
        const v = numberOnly(rawp[k]);
        if (!Number.isFinite(v)) continue;
        const c = Math.min(mx, Math.max(mn, v));
        params[k] = int ? Math.round(c) : Math.round(c * 100) / 100;
      }
      if (/^(auto|zh|en|ja|ko|yue)$/.test(text(rawp.text_lang))) params.text_lang = text(rawp.text_lang);
      if (/^cut[0-5]$/.test(text(rawp.text_split_method))) params.text_split_method = text(rawp.text_split_method);
      if (/^(off|auto|f4|f8|f16)$/.test(text(rawp.dbcache))) params.dbcache = text(rawp.dbcache);
      kept.push({ name: pname, params });
      if (kept.length >= 20) break;
    }
    top.tune_presets = kept;
  }
  if ("voices" in src) {
    const list = Array.isArray(src.voices) ? src.voices : [];
    if (!Array.isArray(src.voices)) throw new Error("音色库格式不对");
    for (const one of list) {
      const tone = text(one?.tone);
      if (tone.length > 16 || /[\\/:*?"<>|@\s]/.test(tone) || /^(auto|random|semi|semiauto)$/i.test(tone.replace(/[+_-]/g, ""))) {
        throw new Error("情绪名不能是档位名、超过 16 字或含不支持的字符");
      }
    }
    top.voices = list
      .filter((one: any) => one && typeof one === "object")
      .map((one: any) => ({
        name: text(one.name).replace(/[\\/:*?"<>|@]/g, "").slice(0, 40),
        tone: text(one.tone),
        ref_audio: text(one.ref_audio),
        prompt_text: text(one.prompt_text),
        prompt_lang: /^[A-Za-z_]{2,12}$/.test(text(one.prompt_lang)) ? text(one.prompt_lang) : "zh",
        params: toneParamsOf(one.params),
      }))
      .filter((one: any) => one.name && one.ref_audio);
  }
  if ("sample_steps" in src) {
    const n = Number(src.sample_steps);
    if (Number.isFinite(n)) top.sample_steps = Math.min(32, Math.max(0, Math.round(n)));
  }
  if ("pronounce_keep" in src) {
    const raw = (src as any).pronounce_keep;
    const list = Array.isArray(raw) ? raw : String(raw ?? "").split(/[,，;；\s]+/);
    const seen: string[] = [];
    for (const one of list) {
      const word = String(one ?? "").trim();
      if (!word || !/^[A-Za-z0-9_.+\-]{1,24}$/.test(word) || seen.includes(word)) continue;
      seen.push(word);
      if (seen.length >= 40) break;
    }
    top.pronounce_keep = seen;
  }
  if ("pronounce_cn" in src) {
    const raw = (src as any).pronounce_cn;
    const list = Array.isArray(raw) ? raw : String(raw ?? "").split(/[,，;；\s]+/);
    const seen: string[] = [];
    for (const one of list) {
      const word = String(one ?? "").trim();
      if (!word || !/^[A-Za-z0-9_.+\-]{1,24}(=\S{1,16})?$/.test(word) || seen.includes(word)) continue;
      seen.push(word);
      if (seen.length >= 40) break;
    }
    top.pronounce_cn = seen;
  }
  if ("max_chars" in src) {
    const n = Number(src.max_chars);
    if (Number.isFinite(n)) top.max_chars = Math.min(200, Math.max(40, Math.round(n)));
  }
  if ("out_keep_days" in src) {
    const n = numberOnly(src.out_keep_days);
    if (Number.isFinite(n) && n > 0) top.out_keep_days = Math.min(365, Math.max(1, Math.round(n)));
  }
  if ("out_max_files" in src) {
    const n = numberOnly(src.out_max_files);
    if (Number.isFinite(n) && n >= 1) top.out_max_files = Math.min(200000, Math.max(1, Math.round(n)));
  }
  if ("engine" in src) {
    const value = text(src.engine);
    if (value === "local" || value === "deepseek") top.engine = value;
    else if (/^tts:[A-Za-z0-9_.-]{1,64}$/.test(value)) top.engine = value;
  }
  if ("sync_default_refer" in src) top.sync_default_refer = bool(src.sync_default_refer);
  if ("pipe_sentences" in src) top.pipe_sentences = bool(src.pipe_sentences);
  if ("interrupt_reading" in src) top.interrupt_reading = bool(src.interrupt_reading);
  if ("auto_read" in src) top.auto_read = bool(src.auto_read);
  if ("synth_cache" in src) top.synth_cache = bool(src.synth_cache);
  if ("auto_ensure_tone" in src) top.auto_ensure_tone = bool(src.auto_ensure_tone);
  if ("auto_scope" in src) {
    const value = text(src.auto_scope).toLowerCase();
    if (value === "f9" || value === "all" || value === "lead") top.auto_scope = value;
  }
  if ("cloud_url" in src) {
    const value = text(src.cloud_url);
    if (value) top.cloud_url = value.replace(/\/+$/, "");
  }
  if ("cloud_model" in src) top.cloud_model = text(src.cloud_model);
  if ("cloud_path" in src) {
    const value = text(src.cloud_path);
    if (value) top.cloud_path = value.startsWith("/") ? value : "/" + value;
  }
  if ("cloud_key" in src) top.cloud_key = text(src.cloud_key);
  if ("cloud_voice" in src) {
    const value = text(src.cloud_voice);
    if (/^[a-z0-9_.-]{2,32}$/i.test(value)) top.cloud_voice = value;
  }

  if ("exe" in src) gsv.exe = text(src.exe);
  if ("cwd" in src) gsv.cwd = text(src.cwd);
  if ("log" in src) gsv.log = text(src.log);
  if ("host" in src) {
    const value = text(src.host);
    if (/^[A-Za-z0-9_.:-]{1,64}$/.test(value)) gsv.host = value;
  }
  if ("port" in src) {
    const n = Math.round(Number(src.port));
    if (Number.isFinite(n) && n >= 1 && n <= 65535) gsv.port = n;
  }
  if ("start_wait_ms" in src) {
    const n = Math.round(Number(src.start_wait_ms));
    if (Number.isFinite(n)) gsv.start_wait_ms = Math.min(600_000, Math.max(10_000, n));
  }
  if ("idle_stop_minutes" in src) {
    const n = numberOnly(src.idle_stop_minutes);
    if (Number.isFinite(n)) gsv.idle_stop_minutes = Math.min(1440, Math.max(0, Math.round(n)));
  }
  if ("args" in src) {
    const raw = src.args;
    const lines = Array.isArray(raw) ? raw : String(raw ?? "").split(/\r?\n/);
    const list = lines.length === 1 && !Array.isArray(raw)
      ? text(raw).split(/\s+/).filter(Boolean)
      : lines.map((one: unknown) => text(one).replace(/^(["'])(.*)\1$/, "$2")).filter(Boolean);
    gsv.args = list.slice(0, 32);
  }
  return { top, gsv };
}

const STYLE = `
:root{--vg-accent:#7c5cff;--vg-a-ink:#6d4aff;--vg-a-hover:#5a37e8;--vg-a-rgb:124,92,255;--vg-muted:#6e7481;--vg-card-bg:rgba(124,92,255,.018);--vg-card-bd:rgba(124,92,255,.13)}
html[data-theme="fresh"]{--vg-accent:#0f8a80;--vg-a-ink:#0c6f68;--vg-a-hover:#0a5b55;--vg-a-rgb:15,138,128;--vg-muted:#5d7b7c;--vg-card-bg:rgba(15,138,128,.010);--vg-card-bd:rgba(15,138,128,.09);--accent:#0f8a80;--accent-hover:#0c6f68;--accent-soft:#e2f4f1;--text:#22383a;--muted:#5d7b7c;--line:#d8eae7;--bg:#f2f9f7;--surface:#ffffff}
body,body *{transition:background-color .32s ease,color .32s ease,border-color .32s ease,box-shadow .32s ease}
@media (prefers-reduced-motion:reduce){body,body *{transition:none}}
.vg-theme{display:inline-flex;gap:2px;padding:2px;border:1px solid var(--line);border-radius:9px;background:rgba(127,127,127,.06)}
.vg-theme-btn{appearance:none;border:0;background:transparent;color:var(--muted);font:inherit;font-size:12.5px;line-height:1.4;padding:5px 11px;border-radius:7px;cursor:pointer;font-family:inherit}
.vg-theme-btn:hover{color:var(--text)}
.vg-theme-btn.on{background:var(--vg-accent);color:#fff;font-weight:600}
main.page{max-width:none;margin:0;padding:0}
.panel-body .pg-row{display:block;margin:0}
.panel-body .pg-label{display:block!important;font-size:15px!important;font-weight:700!important;color:inherit;margin:0 0 10px;line-height:1.45}
.panel-body .pg-row input[type=text],.panel-body .pg-row input[type=password],.panel-body .pg-row input[type=number],.panel-body .pg-row select,.panel-body .pg-row textarea{display:block;width:100%;box-sizing:border-box;padding:10px 13px;font-size:14px;line-height:1.4;border-radius:8px;border:1px solid rgba(127,127,127,.35);background:transparent;color:inherit;font-family:inherit}
.panel-body .pg-row input:focus,.panel-body .pg-row select:focus,.panel-body .pg-row textarea:focus{outline:none;border-color:var(--vg-accent);box-shadow:0 0 0 3px rgba(var(--vg-a-rgb),.12)}
.panel-body .pg-row input:disabled,.panel-body .pg-row select:disabled{opacity:.55;cursor:not-allowed}
.panel-body .pg-check{display:flex!important;align-items:center;gap:10px}
.panel-body .pg-check .pg-label{margin:0}
.panel-body .pg-pair{display:grid;grid-template-columns:1fr 1fr;column-gap:36px;margin:0 0 30px}
.panel-body .pg-pair>.pg-item:only-child{grid-column:1/-1}
.panel-body .pg-item{min-width:0}
.panel-body .pg-pg>.pg-item{margin:0 0 26px}
.panel-body .pg-hint{margin:10px 0 0;font-size:13.5px;line-height:1.72;color:var(--vg-muted)}
.panel-body .pg-hint a{color:var(--vg-a-ink);font-weight:600;text-decoration:underline;text-underline-offset:2px}
.panel-body .pg-hint a:hover{color:var(--vg-a-hover)}
.pg-actions{display:flex;align-items:center;gap:12px;margin-left:auto}
.pg-state{margin:0 0 22px;padding:14px 16px;border-radius:10px;font-size:14px;line-height:1.7;border:1px solid transparent}
.pg-state.on{background:rgba(5,150,105,.10);border-color:rgba(5,150,105,.35);color:#047857}
.pg-state.off{background:rgba(127,127,127,.10);border-color:rgba(127,127,127,.35);color:#5f6673}
.pg-result{margin:22px 0 0;padding:14px 16px;border-radius:10px;font-size:14px;line-height:1.7;white-space:pre-wrap;word-break:break-word;border:1px solid transparent}
.pg-result.wait{background:rgba(var(--vg-a-rgb),.10);border-color:rgba(var(--vg-a-rgb),.35);color:var(--vg-a-ink)}
.pg-result.ok{background:rgba(5,150,105,.10);border-color:rgba(5,150,105,.35);color:#047857}
.pg-result.err{background:rgba(220,38,38,.10);border-color:rgba(220,38,38,.35);color:#b91c1c}
.pg-tip{margin:0 0 26px;padding:14px 16px;border-radius:10px;font-size:13px;line-height:1.75;background:rgba(var(--vg-a-rgb),.08);border:1px solid rgba(var(--vg-a-rgb),.25);color:var(--vg-a-ink)}
.pg-card{margin:0 0 16px;padding:16px 18px 18px;border:1px solid var(--vg-card-bd);border-radius:12px;background:var(--vg-card-bg)}
.pg-card>.pg-card-h{margin:0 0 14px;font-size:15px;font-weight:700;display:flex;align-items:baseline;gap:8px;flex-wrap:wrap}
.pg-card-h small{font-weight:400;color:var(--vg-muted);font-size:12.5px}
.panel-body .pg-card .pg-item{margin:0 0 18px}
.panel-body .pg-card .pg-item:last-child{margin-bottom:0}
.panel-body .pg-card .pg-pair{margin:0 0 18px}
.panel-body .pg-card .pg-pair:last-child{margin-bottom:0}
.pg-sub{margin:0 0 14px;font-size:13px;font-weight:700;color:var(--vg-muted);letter-spacing:.06em}
.pg-fieldset{margin:0 0 18px;padding:14px 16px 16px;border:1px solid rgba(127,127,127,.30);border-radius:10px;background:rgba(127,127,127,.05)}
.pg-fieldset>legend{padding:0 8px;font-size:13px;font-weight:700;color:var(--vg-muted);letter-spacing:.04em}
.pg-fieldset>textarea{width:100%;box-sizing:border-box}
.pg-btns{display:flex;gap:12px;flex-wrap:wrap;margin:0 0 10px}
.pg-hint .btn{margin-left:8px;padding:3px 10px;font-size:12px}
.pg-voice-list{display:flex;flex-direction:column;gap:6px}
.pg-voice-row{text-align:left;padding:8px 12px;font-size:13.5px;line-height:1.5;border-radius:8px;border:1px solid rgba(127,127,127,.28);background:transparent;color:inherit;cursor:pointer;font-family:inherit}
.pg-voice-row:hover{background:rgba(127,127,127,.10)}
.pg-voice-row.on{border-color:var(--vg-accent);background:rgba(var(--vg-a-rgb),.12);color:var(--vg-a-ink);font-weight:700}
.pg-tone-log{display:flex;flex-direction:column;gap:6px}
.pg-tone-log-row{padding:8px 12px;font-size:13.5px;line-height:1.6;border-radius:8px;border:1px solid rgba(127,127,127,.28)}
.pg-tone-log-row.bad{opacity:.72;border-style:dashed}
.pg-tone-log-head{display:flex;gap:8px;align-items:center;flex-wrap:wrap}
.pg-tone-log-row audio{width:100%;margin-top:6px}
.pg-tone-hist summary{cursor:pointer;font-size:13px;opacity:.8;margin:4px 0}
.btn:disabled{opacity:.45;cursor:not-allowed}
.pg-tabs{display:flex;gap:4px;flex-wrap:wrap;margin-right:auto}
.pg-tab{padding:7px 13px;font-size:14px;line-height:1.2;border-radius:8px;border:1px solid transparent;background:transparent;color:inherit;cursor:pointer;font-family:inherit;opacity:.7}
.pg-tab:hover{opacity:1;background:rgba(127,127,127,.10)}
.pg-tab.on{opacity:1;font-weight:700;background:rgba(var(--vg-a-rgb),.12);border-color:rgba(var(--vg-a-rgb),.35);color:var(--vg-a-ink)}
.pg-pg{display:block}
.pg-pg[hidden]{display:none!important}
@media(max-width:760px){.panel-body .pg-pair{grid-template-columns:1fr}}
`;

const VOICE_NAMES: Record<string, string> = {
  stella: "stella　海星，女声",
  tide: "tide　暗潮，男声",
};

/** 宿主「使用配置」里嗓子自己那条 tts 模型的 id；选了它按本地引擎算。 */
const SELF_TTS_ID = "voice-gsv";

function engineOptions(current: any, list: any[], esc: (v: any) => string): string {
  const now = String(current ?? "").trim() || "local";
  const rows = [
    `<option value="local"${now === "local" ? " selected" : ""}>本地 gsv.cpp（自己的音色）</option>`,
    `<option value="deepseek"${now === "deepseek" ? " selected" : ""}>DeepSeek 云端（stella / tide）</option>`,
  ];
  for (const one of Array.isArray(list) ? list : []) {
    const id = String(one?.id ?? "");
    if (!id) continue;
    const value = "tts:" + id;
    const label = String(one?.name ?? "") || String(one?.model ?? "") || id;
    rows.push(`<option value="${esc(value)}"${value === now ? " selected" : ""}>文字转语音 · ${esc(label)}（${esc(String(one?.provider ?? ""))}）</option>`);
  }
  if (now !== "local" && now !== "deepseek" && !rows.some((row) => row.includes(`value="${esc(now)}"`))) {
    rows.push(`<option value="${esc(now)}" selected>（当前配置里没有这条：${esc(now)}）</option>`);
  }
  return rows.join("");
}

function voiceOptions(current: any): string {
  const now = String(current ?? "stella").trim() || "stella";
  const list = ["stella", "tide"];
  if (!list.includes(now)) list.push(now);
  return list
    .map((one) => `<option value="${one}"${one === now ? " selected" : ""}>${VOICE_NAMES[one] ?? one}</option>`)
    .join("");
}

const ABOUT_STYLE = `
.about-md{line-height:1.75;font-size:14px;max-width:980px}
.about-md h1{font-size:20px;margin:0 0 8px}
.about-md h2{font-size:16px;margin:24px 0 8px;padding-bottom:6px;border-bottom:1px solid rgba(127,127,127,.25)}
.about-md h3{font-size:14px;margin:16px 0 6px}
.about-md h4{font-size:13.5px;margin:12px 0 4px}
.about-md p{margin:8px 0}
.about-md ul,.about-md ol{margin:8px 0;padding-left:22px}
.about-md li{margin:3px 0}
.about-md code{font-family:ui-monospace,Consolas,monospace;font-size:12.5px;background:rgba(127,127,127,.14);padding:1px 5px;border-radius:4px}
.about-md pre{background:rgba(127,127,127,.10);border:1px solid rgba(127,127,127,.2);border-radius:8px;padding:10px 12px;overflow:auto}
.about-md pre code{background:transparent;padding:0}
.about-md table{border-collapse:collapse;margin:10px 0;font-size:13px;display:block;overflow:auto}
.about-md th,.about-md td{border:1px solid rgba(127,127,127,.3);padding:5px 9px;text-align:left;vertical-align:top}
.about-md th{background:rgba(127,127,127,.10)}
.about-md blockquote{margin:8px 0;padding:2px 12px;border-left:3px solid rgba(var(--vg-a-rgb),.45);opacity:.85}
.about-md a{color:var(--vg-a-ink)}
.about-md hr{border:none;border-top:1px solid rgba(127,127,127,.25);margin:18px 0}
`;

export function mdToHtml(md: string, kan?: Buffer): string {
  const esc = (x: string) => String(x).replace(/[&<>"]/g, (ch) => (ch === "&" ? "&amp;" : ch === "<" ? "&lt;" : ch === ">" ? "&gt;" : "&quot;"));
  const inline = (x: string) =>
    esc(x)
      .replace(/!\[([^\]]*)\]\([^)]*\)/g, "$1")
      .replace(/\[([^\]]+)\]\(([^)]+)\)/g, (whole: string, label: string, href: string) =>
        /^(https?:\/\/|#|\/|\.{1,2}\/)/i.test(href) ? '<a href="' + href + '" target="_blank" rel="noreferrer">' + label + "</a>" : label)
      .replace(/\*\*([^*]+)\*\*/g, "<b>$1</b>")
      .replace(/`([^`]+)`/g, "<code>$1</code>");
  const lines = String(md ?? "").replace(/\r\n/g, "\n").split("\n");
  const out: string[] = [];
  let i = 0;
  while (i < lines.length) {
    const line = lines[i];
    const fence = /^```(\w*)\s*$/.exec(line);
    if (fence) {
      const buf: string[] = [];
      i++;
      while (i < lines.length && !/^```\s*$/.test(lines[i])) { buf.push(lines[i]); i++; }
      i++;
      out.push("<pre><code>" + esc(buf.join("\n")) + "</code></pre>");
      continue;
    }
    const hm = /^(#{1,4})\s+(.*)$/.exec(line);
    if (hm) {
      const n = hm[1].length;
      // 仅识别仓库标题的本地头像，其他 Markdown 仍按原规则转义。
      const marker = '<img src="./kan.png" width="64" height="64" align="middle" alt="勘"> ';
      const withKan = n === 1 && hm[2].startsWith(marker);
      const avatar = withKan && kan?.length
        ? '<img src="data:image/png;base64,' + kan.toString("base64") + '" width="48" height="48" style="vertical-align:middle" alt="勘"> '
        : "";
      const title = withKan ? hm[2].slice(marker.length) : hm[2];
      out.push("<h" + n + ">" + avatar + inline(title) + "</h" + n + ">");
      i++;
      continue;
    }
    if (/^\|/.test(line) && /^\|[\s:|-]+\|?\s*$/.test(lines[i + 1] ?? "")) {
      const cells = (row: string) => row.replace(/^\|/, "").replace(/\|$/, "").split("|").map((x) => x.trim());
      const head = cells(line);
      i += 2;
      const rows: string[] = [];
      while (i < lines.length && /^\|/.test(lines[i])) {
        rows.push("<tr>" + cells(lines[i]).map((x) => "<td>" + inline(x) + "</td>").join("") + "</tr>");
        i++;
      }
      out.push("<table><thead><tr>" + head.map((x) => "<th>" + inline(x) + "</th>").join("") + "</tr></thead><tbody>" + rows.join("") + "</tbody></table>");
      continue;
    }
    if (/^\s*([-*]|\d+\.)\s+/.test(line)) {
      const ordered = /^\s*\d+\.\s+/.test(line);
      const items: string[] = [];
      while (i < lines.length && /^\s*([-*]|\d+\.)\s+/.test(lines[i])) {
        items.push("<li>" + inline(lines[i].replace(/^\s*([-*]|\d+\.)\s+/, "")) + "</li>");
        i++;
      }
      out.push((ordered ? "<ol>" : "<ul>") + items.join("") + (ordered ? "</ol>" : "</ul>"));
      continue;
    }
    if (/^>\s?/.test(line)) {
      const buf: string[] = [];
      while (i < lines.length && /^>\s?/.test(lines[i])) { buf.push(lines[i].replace(/^>\s?/, "")); i++; }
      out.push("<blockquote>" + inline(buf.join(" ")) + "</blockquote>");
      continue;
    }
    if (/^\s*$/.test(line)) { i++; continue; }
    if (/^---+$/.test(line.trim())) { out.push("<hr>"); i++; continue; }
    const buf: string[] = [];
    while (i < lines.length && !/^\s*$/.test(lines[i]) && !/^(#{1,4}\s|```|>\s?|\|)/.test(lines[i]) && !/^\s*([-*]|\d+\.)\s+/.test(lines[i])) { buf.push(lines[i]); i++; }
    out.push("<p>" + inline(buf.join(" ")) + "</p>");
  }
  return out.join("\n");
}

export function renderPage(cfg: any, status: any = {}, ttsList: any[] = [], aboutHtml: string = "", chatList: any[] = []): string {
  const c = cfg ?? {};
  const g = c.gsv ?? {};
  const esc = (value: any) =>
    String(value ?? "").replace(/[&<>"]/g, (ch) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[ch] as string);
  const open = status?.open === true;
  const pids = Array.isArray(status?.pids) ? status.pids.join(", ") : "";
  const stateText = open
    ? `在运行（${esc(g.host)}:${esc(g.port)}）${pids ? "，PID：" + esc(pids) : ""}`
    : `没在运行（${esc(g.host)}:${esc(g.port)} 连不上）`;
  const argsText = Array.isArray(g.args) ? g.args.join("\n") : String(g.args ?? "").trim().split(/\s+/).join("\n");
  const engineNow = String(c.engine ?? "local");
  const cloud = engineNow !== "local" && engineNow !== "tts:" + SELF_TTS_ID;
  const fromModel = engineNow.startsWith("tts:");
  const scopeNow = c.auto_scope === "all" || c.auto_scope === "lead" ? c.auto_scope : "f9";
  const autoOn = c.auto_read === true;
  const vp: any = (c.voice_policy && typeof c.voice_policy === "object") ? c.voice_policy : {};
  const vpOn = vp.enabled === true;
  const vpLen = vp.length_guard !== false;
  const vpMax = Number.isFinite(Number(vp.max_chars)) ? Number(vp.max_chars) : 80;
  const vpEvery = Number.isFinite(Number(vp.every_n)) ? Number(vp.every_n) : 1;
  const vpProbOn = vp.prob_enabled === true;
  const vpProb = Number.isFinite(Number(vp.prob_percent)) ? Number(vp.prob_percent) : 50;
  const vpNoEng = vp.no_english === true;
  const earOn = status?.earInstalled === true;
  const dis = cloud ? "" : " disabled";
  const voiceList: any[] = Array.isArray((c as any).voices) ? ((c as any).voices as any[]) : [];
  const voiceNow = String((c as any).voice_name || "");
  const vKeyOf = (one: any) => {
    const n = String(one?.name ?? "");
    const t = String(one?.tone ?? "").trim();
    return t ? `${n}@${t}` : n;
  };
  const vLabelOf = (one: any) => {
    const n = String(one?.name ?? "");
    const t = String(one?.tone ?? "").trim();
    return t ? `${n} · ${t}` : n;
  };
  const vBases: string[] = [];
  const vTones: Record<string, string[]> = {};
  for (const one of voiceList) {
    const b = String(one?.name ?? "");
    if (!b) continue;
    if (!vTones[b]) { vTones[b] = []; vBases.push(b); }
    const t = String(one?.tone ?? "").trim();
    if (t && vTones[b].indexOf(t) < 0) vTones[b].push(t);
  }
  const vParams: Record<string, string> = {};
  for (const one of voiceList) {
    const p: any = (one as any)?.params;
    if (!p || typeof p !== "object") continue;
    const kv = Object.keys(p).map((k) => k + " " + p[k]).join(" · ");
    if (kv) vParams[String(one?.name ?? "") + "@" + String(one?.tone ?? "").trim()] = kv;
  }
  const voiceAt = voiceNow.indexOf("@");
  const voiceBaseNow = voiceAt > 0 ? voiceNow.slice(0, voiceAt) : voiceNow;
  const voiceToneNow = voiceAt > 0 ? voiceNow.slice(voiceAt + 1) : "";
  const voiceBaseOpts = ['<option value="">（不用库，用下面手填的）</option>']
    .concat(vBases.map((b) => `<option value="${esc(b)}"${b === voiceBaseNow ? " selected" : ""}>${esc(b)}</option>`))
    .join("");
  const voiceToneOpts = ['<option value="">（本色，不带情绪）</option>', `<option value="auto"${voiceToneNow === "auto" ? " selected" : ""}>auto（模型挑，挑不出就本色）</option>`, `<option value="semi"${voiceToneNow === "semi" ? " selected" : ""}>semi（认情绪词，不调模型；挑不出就本色）</option>`, `<option value="semi_auto"${voiceToneNow === "semi_auto" ? " selected" : ""}>semi+auto（先认情绪词，没命中再让模型挑）</option>`, `<option value="random"${voiceToneNow === "random" ? " selected" : ""}>random（随机抽一条）</option>`]
    .concat((vTones[voiceBaseNow] || []).map((t) => `<option value="${esc(t)}"${t === voiceToneNow ? " selected" : ""}>${esc(t)}</option>`))
    .join("");
  const tuneBaseOpts = ['<option value="">（当前配置的音色）</option>']
    .concat(vBases.map((b) => `<option value="${esc(b)}">${esc(b)}</option>`))
    .join("");
  const tuneToneOpts = '<option value="">（本色，不带情绪）</option><option value="auto">auto（模型挑，挑不出就本色）</option><option value="semi">semi（认情绪词，不调模型；挑不出就本色）</option><option value="semi_auto">semi+auto（先认情绪词，没命中再让模型挑）</option><option value="random">random（随机抽一条）</option>';
  const tuneLangNow = String(c.text_lang || "auto");
  const tuneLangOpts = ["auto", "zh", "en", "ja", "ko", "yue"]
    .map((v) => `<option value="${v}"${v === tuneLangNow ? " selected" : ""}>${v}</option>`)
    .join("");
  const toneModelNow = String((c as any).tone_model || "").trim();
  const toneTimeoutNow = (() => { const n = Number((c as any).tone_timeout_ms); return Number.isFinite(n) && n > 0 ? Math.round(n) : 8000; })();
  const shortRetryNow = (() => { const n = Number((c as any).short_retry); return Number.isFinite(n) && n >= 0 ? Math.min(4, Math.round(n)) : 0; })();
  const tailSilenceNow = (() => { const n = Number((c as any).tail_silence_ms); return Number.isFinite(n) && n >= 0 ? Math.min(2000, Math.round(n)) : 300; })();
  const speakPartNow = (() => { const n = Number((c as any).speak_part_chars); return Number.isFinite(n) && n >= 1 ? Math.min(600, Math.max(50, Math.round(n))) : 180; })();
  const fragNow = (() => { const v = (c as any).fragment_interval; if (v === null || v === undefined || v === "") return ""; const n = Number(v); return Number.isFinite(n) && n >= 0 ? String(Math.min(3, n)) : ""; })();
  const toneSourceNow = String((c as any).tone_source_dir || "K:\\GPT-SoVITS\\genshin");
  const tonePromptNow = String((c as any).tone_prompt || TONE_PROMPT_DEFAULT);
  const tonePromptSegNow = String((c as any).tone_prompt_segments || TONE_PROMPT_SEGMENTS_DEFAULT);
  const tonePromptSrcNow = String((c as any).tone_prompt_source || TONE_PROMPT_SOURCE_DEFAULT);
  const semiWordsNow = String((c as any).semi_words || SEMI_WORDS_DEFAULT);
  const chatChoices: any[] = Array.isArray(chatList) ? chatList.filter((one: any) => one && one.callable !== false) : [];
  const toneModelOpts = ['<option value="">（用宿主第一个可用的对话模型）</option>']
    .concat(chatChoices.map((one: any) => {
      const id = String(one?.id ?? "");
      const name = String(one?.name ?? one?.model ?? id);
      return `<option value="${esc(id)}"${id === toneModelNow ? " selected" : ""}>${esc(name)}（${esc(id)}）</option>`;
    }))
    .concat(toneModelNow && !chatChoices.some((one: any) => String(one?.id ?? "") === toneModelNow)
      ? [`<option value="${esc(toneModelNow)}" selected>${esc(toneModelNow)}（当前不在列表里）</option>`]
      : [])
    .join("");
  const toneSummary = vBases.length
    ? vBases.map((b) => {
        const ts = vTones[b] || [];
        return `<b>${esc(b)}</b>：${ts.length ? ts.map((t) => esc(t) + (vParams[b + "@" + t] ? `（${esc(vParams[b + "@" + t])}）` : "")).join("、") : "（只有本色，没存过情绪）"}`;
      }).join("<br>")
    : "（音色库还是空的）";
  return `<!doctype html>
<html lang="zh-CN" data-theme="soft"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>嗓子 · 配置</title>
<link rel="stylesheet" href="/ui/styles.css">
<script>(function(){try{var t=localStorage.getItem("voicehub.theme");if(t!=="fresh"&&t!=="soft")t="soft";document.documentElement.setAttribute("data-theme",t);}catch(e){}})();</script>
<style>${STYLE}${ABOUT_STYLE}</style></head><body>
<main class="page">
<section class="panel">
<div class="panel-header">
  <div class="pg-tabs">
    <button class="pg-tab on" type="button" data-pg="pg-say">念出来</button>
    <button class="pg-tab" type="button" data-pg="pg-voice">音色</button>
    <button class="pg-tab" type="button" data-pg="pg-tone">情绪</button>
    <button class="pg-tab" type="button" data-pg="pg-tune">调音台</button>
    <button class="pg-tab" type="button" data-pg="pg-train">训练</button>
    <button class="pg-tab" type="button" data-pg="pg-engine">引擎</button>
<button class="pg-tab" type="button" data-pg="pg-deploy">部署</button>
    <button class="pg-tab" type="button" data-pg="pg-cloud">云端</button>
    <button class="pg-tab" type="button" data-pg="pg-policy">语音规则</button>
    <button class="pg-tab" type="button" data-pg="pg-about">关于</button>
  </div>
  <div class="pg-actions"><div class="vg-theme" role="group" aria-label="配色风格"><button type="button" class="vg-theme-btn" data-theme="soft" title="嗓子同款紫调，柔和一点">柔和</button><button type="button" class="vg-theme-btn" data-theme="fresh" title="薄荷青，清新一点">清新</button></div><button class="btn primary" type="button" id="save">保存</button></div>
</div>
<div class="panel-body">

<div class="pg-state ${open ? "on" : "off"}" id="state">${stateText}</div>

<div class="pg-btns">
  <button class="btn primary" type="button" id="start">启动服务</button>
  <button class="btn" type="button" id="stop">停止服务</button>
  <button class="btn" type="button" id="refresh">刷新状态</button>
  <button class="btn" type="button" id="try">念一句试试</button>
</div>

<section class="pg-pg" id="pg-say">
<p class="pg-tip">念之前会自动去掉：代码块、表格、链接、Windows 路径（换成「（略）」）、图片标记。<br>长回复按句切成多段，一段念完再念下一段。</p>

<div class="pg-card">
<h3 class="pg-card-h">开关 <small>允许念出来 · 自动念</small></h3>
<div class="pg-item"><div class="pg-row"><div class="pg-check"><input type="checkbox" id="enabled"${c.enabled ? " checked" : ""}><label class="pg-label" for="enabled">允许念出来（总开关）</label></div><p class="pg-hint">关掉就完全不出声，聊天页的「念」按钮也不响。</p></div></div>

<div class="pg-pair">
  <div class="pg-item"><div class="pg-row"><div class="pg-check"><input type="checkbox" id="auto_read"${autoOn ? " checked" : ""}><label class="pg-label" for="auto_read">自动念</label></div><p class="pg-hint">勾上才自动出声，默认不勾。关着的时候网页回复不念，聊天页那颗「念」按钮照旧能点。</p></div></div>
  <div class="pg-item"><div class="pg-row"><label class="pg-label" for="auto_scope">什么时候出声</label><select id="auto_scope"${autoOn ? "" : " disabled"}><option value="f9"${scopeNow === "f9" ? " selected" : ""}${earOn ? "" : " disabled"}>只有按 F9 说话才念${earOn ? "" : "（「耳朵」没启用，选不了）"}</option><option value="all"${scopeNow === "all" ? " selected" : ""}>每一句回复都念（网页打字也念）</option><option value="lead"${scopeNow === "lead" ? " selected" : ""}>只念回复的开头第一段</option></select><p class="pg-hint">${earOn ? "同一个回复只念一次：按 F9 说的由「耳朵」交过来念，网页里打的由这里自己念。" : "「耳朵」插件现在没启用，所以「每一句回复都念」和「只念开头第一段」这两档可用。"}</p></div></div>
</div>
</div>

<div class="pg-card">
<h3 class="pg-card-h">声音 <small>引擎 · 语速 · 音色 · 步数</small></h3>
<div class="pg-pair">
  <div class="pg-item"><div class="pg-row"><label class="pg-label" for="engine">合成引擎</label><select id="engine">${engineOptions(c.engine, ttsList, esc)}</select><p class="pg-hint">本地用你给的参考音色，不用等网络；云端字段在「云端」那页。</p></div></div>
  <div class="pg-item"><div class="pg-row"><label class="pg-label" for="speed">语速</label><input type="number" id="speed" step="0.1" min="0.5" max="2" value="${esc(c.speed)}"><p class="pg-hint">0.5 到 2.0，默认 1.1。云端不支持调语速。</p></div></div>
</div>

<div class="pg-pair">
  <div class="pg-item"><div class="pg-row"><label class="pg-label" for="voice">模型（音色名）</label><input type="text" id="voice" value="${esc(c.voice)}" placeholder="留空 = 引擎当前的"><p class="pg-hint">点「检测引擎里有哪些」会问一次引擎。留空就用引擎自己加载的那个，换引擎重启后可能悄悄变。</p><div class="pg-btns" style="margin:8px 0 0"><button class="btn" type="button" id="probe_model">检测引擎里有哪些</button></div><div class="pg-hint" id="model_out" style="margin:6px 0 0"></div></div></div>
  <div class="pg-item"><div class="pg-row"><label class="pg-label" for="sample_steps">采样步数</label><input type="number" id="sample_steps" step="1" min="0" max="32" value="${esc(c.sample_steps)}"><p class="pg-hint">实测 4 步和 8 步听不出差别，16 步底噪反而更高。填 0 = 不传，用引擎默认。</p></div></div>
</div>

<div class="pg-pair">
  <div class="pg-item"><div class="pg-row"><label class="pg-label" for="url">合成地址</label><input type="text" id="url" value="${esc(c.url)}"><p class="pg-hint">默认 http://127.0.0.1:9880，端口要和「引擎」那页的「端口」一致。</p></div></div>
  <div class="pg-item"><div class="pg-row"><label class="pg-label" for="max_chars">每段最多几个字</label><input type="number" id="max_chars" step="10" min="40" max="200" value="${esc(c.max_chars)}"><p class="pg-hint">太长容易读出怪音，一般 110 就够。</p></div></div>
</div>
<div class="pg-item"><div class="pg-row"><label class="pg-label" for="speak_part_chars">speak 长文每段字数</label><input type="number" id="speak_part_chars" step="10" min="50" max="600" value="${speakPartNow}"><p class="pg-hint">工具 speak 念长文时按句分段，每段最多这么多字（50–600，默认 180），每段返回一行 [[voice:...]]。和上面「每段最多几个字」（自动念/长文播放用，默认 110）是两回事。</p></div></div>
</div>

<div class="pg-card">
<h3 class="pg-card-h">念法 <small>中英混排怎么念</small></h3>
<div class="pg-pair">
  <div class="pg-item"><div class="pg-row"><label class="pg-label" for="pronounce_keep">这些词原样念，不改中文</label><input type="text" id="pronounce_keep" value="${esc((Array.isArray(c.pronounce_keep) ? c.pronounce_keep : []).join(", "))}" placeholder="GB, MB, KB"><p class="pg-hint">中英混排时数字和字母会被读成中文（4.3 GB → 四点三吉字节）。列在这里的词原样交给引擎按英文念，逗号分隔；清空就全用中文读法。</p></div></div>
  <div class="pg-item"><div class="pg-row"><label class="pg-label" for="pronounce_cn">这些词强制按中文念</label><input type="text" id="pronounce_cn" value="${esc((Array.isArray(c.pronounce_cn) ? c.pronounce_cn : []).join(", "))}" placeholder="ms, K, v5turbo=维五turbo"><p class="pg-hint">列在这里的词不管前后有没有汉字都按中文念，逗号分隔。只写词就查内置读法（ms → 毫秒）；想指定读法写「词=读法」。同一个词两边都写时，以这一栏为准。最多 40 个。</p></div></div>
</div>
</div>

<div class="pg-card">
<h3 class="pg-card-h">播放 <small>流水 · 抢占 · 默认参考音</small></h3>
<div class="pg-item"><div class="pg-row"><div class="pg-check"><input type="checkbox" id="pipe_sentences"${c.pipe_sentences !== false ? " checked" : ""}><label class="pg-label" for="pipe_sentences">句子级流水（长文先出声）</label></div><p class="pg-hint">勾上后：第一句合成完就开始播，播的时候下一句已经在合成——等待从「每句都等」变成「只等第一句」。每句仍是完整的 wav 顺序播放，不做波形拼接。关掉就退回「合成一句、播一句」的串行。</p></div></div>
<div class="pg-item"><div class="pg-row"><div class="pg-check"><input type="checkbox" id="interrupt_reading"${c.interrupt_reading === true ? " checked" : ""}><label class="pg-label" for="interrupt_reading">新的顶掉旧的</label></div><p class="pg-hint">勾上后：新的一段念话进来，正在念的那句当场掐掉，排队的也一起清，只念新的这一段。不勾就排队——正在念的照样念完，队列满了（两条）才丢最老的那条。</p></div></div>
<div class="pg-item"><div class="pg-row"><div class="pg-check"><input type="checkbox" id="sync_default_refer"${c.sync_default_refer !== false ? " checked" : ""}><label class="pg-label" for="sync_default_refer">自动把当前音色设成引擎默认</label></div><p class="pg-hint">勾上后：启动服务或第一次念话时，先让引擎记住这套参考音，之后念话不再传音频路径和对应文本（少两个逐字要对上的字段）。引擎重启会丢，插件会重设一次；关掉它就每轮都带着传。</p></div></div>
</div>

<div class="pg-card">
<h3 class="pg-card-h">静音 <small>末尾和段间各补多少</small></h3>
<div class="pg-pair">
  <div class="pg-item"><div class="pg-row">
    <label class="pg-label" for="tail_silence_ms">末尾补静音（毫秒）</label>
    <input type="number" id="tail_silence_ms" min="0" max="2000" step="50" value="${tailSilenceNow}">
    <p class="pg-hint">默认 300。合成完在末尾补一段静到零的空白，收尾听上去是说完，不是被切断。填 0 不补。</p>
  </div></div>
  <div class="pg-item"><div class="pg-row">
    <label class="pg-label" for="fragment_interval">分段之间补静音（秒，留空=引擎默认）</label>
    <input type="number" id="fragment_interval" min="0" max="3" step="0.1" value="${fragNow}">
    <p class="pg-hint">留空就不传给引擎，用它自己的默认（实测 0.3 秒，只算按标点切开的段与段之间）；填 0~3 就原样当 fragment_interval 发过去。句子里逗号的停顿是模型自己念的，不归这个管；末尾那段见上面的「末尾补静音」。</p>
  </div></div>
</div>
</div>
</section>


<section class="pg-pg" id="pg-voice" hidden>
<p class="pg-tip">一只嗓子 = 一段参考音频 + 它在说什么。引擎对着这两样学声音，所以那行文本要跟音频逐字对应，写错声音会飘。</p>

<div class="pg-card">
<h3 class="pg-card-h">念话时用哪套</h3>
<div class="pg-pair">
  <div class="pg-item"><div class="pg-row"><label class="pg-label" for="voice_base">用哪只嗓子</label><select id="voice_base">${voiceBaseOpts}</select><select id="voice_tone">${voiceToneOpts}</select><input type="hidden" id="voice_name" value="${esc(voiceNow)}"><p class="pg-hint">先选音色，再选情绪：同一个声音可以挂多种情绪，每种情绪各配一段带那种口气的参考音。情绪那栏里没有想要的，说明还没给这个音色存过。选「不用库」就用本页最底下折起来的「手填」。改动要保存。</p><div class="pg-btns" style="margin:8px 0 0"><button class="btn" type="button" id="check_ref">检查这套参考音</button></div><div class="pg-result" id="ref_report" hidden></div></div></div>
</div>

<div class="pg-item"><div class="pg-row"><div class="pg-check"><input type="checkbox" id="auto_ensure_tone"${c.auto_ensure_tone !== false ? " checked" : ""}><label class="pg-label" for="auto_ensure_tone">自动合成新情绪</label></div><p class="pg-hint">默认勾选，改动会自动保存。点名库里没有的情绪（比如 furina@慵懒）时，插件会从素材库挑参考音，试合成成功后再入库。等到 1.5 秒还没完成，这句先按本色念。关闭后仍可使用已有情绪，新情绪要手动添加。</p></div></div>

<div class="pg-item"><div class="pg-row">
  <p class="pg-sub">情绪怎么选（规则）</p>
  <p class="pg-hint"><b>手动永远优先</b>：写 <code>furina@撒娇</code> 就直接用撒娇。<br>上面选的档位决定不写具体情绪时怎么办：<br>· <b>本色</b>（不带 @）：不指定 = 本色，不调模型、不随机<br>· <b>auto</b>：不指定 = 只让下面的对话模型按要念的文字挑；挑不出 / 答「无」/ 失败 = 本色<br>· <b>semi</b>：不指定 = 只按「情绪」页的「semi 情绪识别词」快筛，句子里命中哪个词就用哪个情绪；没命中 = 本色（不调模型、不随机）<br>· <b>semi+auto</b>：先按识别词快筛，命中哪个词就用哪个情绪；没命中再让对话模型挑；挑不出 = 本色<br>· <b>random</b>：不指定 = 从该音色已有情绪里随机抽一条（避开上一次用过的）<br>调用方也可以明确写 <code>furina@auto</code> / <code>furina@semi</code> / <code>furina@semi_auto</code> / <code>furina@random</code>，含义同上。</p>
</div></div>

</div>
<div class="pg-card">
<h3 class="pg-card-h">音色库 <span id="voice_count"></span></h3>
<div class="pg-pair">
  <div class="pg-item"><div class="pg-row"><label class="pg-label">库里的嗓子</label><div id="voice_list"></div><div class="pg-hint" id="voice_detail" style="margin-top:6px"></div><div class="pg-btns" style="margin:10px 0 0"><button class="btn" type="button" id="del_voice">删掉选中的</button><button class="btn" type="button" id="try_voice">试听参考音</button><button class="btn" type="button" id="rename_voice">改名 / 改情绪</button></div><audio id="voice_audio" controls style="width:100%;margin-top:8px" preload="none"></audio></div></div>
</div>

</div>
<div class="pg-card">
<h3 class="pg-card-h">加一条新音色</h3>
<div class="pg-pair">
  <div class="pg-item"><div class="pg-row"><label class="pg-label" for="refs" id="refs_label">参考音目录里的文件</label><select id="refs"><option value="">（点「读目录」）</option></select><div class="pg-btns" style="margin:8px 0 0"><button class="btn" type="button" id="reload_refs">读目录</button></div><p class="pg-hint">从启动参数 --allow-path 的目录里读。挑一个会填进下面的表单。</p></div></div>
  <div class="pg-item"><div class="pg-row"><label class="pg-label" for="ref_file">或者上传一个 wav</label><input type="file" id="ref_file" accept=".wav,audio/wav"><p class="pg-hint">上传到参考音目录（启动参数 --allow-path 的第一个目录），只收 wav、上限 20 MB；同名不覆盖，自动加后缀。传完自动填进下面「参考音频」。</p></div></div>
  <div class="pg-item"><div class="pg-row"><label class="pg-label" for="new_ref">参考音频</label><input type="text" id="new_ref" placeholder="填那段 wav 的完整路径"></div></div>
</div>

<div class="pg-pair">
  <div class="pg-item"><div class="pg-row"><label class="pg-label" for="new_voice">音色名</label><input type="text" id="new_voice" placeholder="比如 小满"></div></div>
  <div class="pg-item"><div class="pg-row"><label class="pg-label" for="new_tone">情绪（可选）</label><input type="text" id="new_tone" placeholder="比如 温柔 / 慵懒 / 清冷" maxlength="16"><p class="pg-hint">同一个声音可以有多种情绪：每种情绪配自己那段带那种口气的参考音，名字和情绪一起构成一个音色条目。留空就是没有情绪的底色。念的时候 voice 写「名字@情绪」来挑，比如 小满@温柔。</p></div></div>
</div>

<div class="pg-pair">
  <div class="pg-item"><div class="pg-row"><label class="pg-label" for="new_text">这段音频说的是什么</label><input type="text" id="new_text"><p class="pg-hint">要跟音频逐字对应，写错音色会飘。</p></div></div>
  <div class="pg-item"><div class="pg-row"><label class="pg-label">&nbsp;</label><div class="pg-btns" style="margin:0"><button class="btn primary" type="button" id="save_voice">存成音色</button></div></div></div>
</div>

<div class="pg-item"><div class="pg-row"><label class="pg-label" for="new_params">情绪参数预设（可选）</label><input type="text" id="new_params" placeholder="speed=0.95, top_k=8"><p class="pg-hint">给这条情绪挂一组采样参数，念它时自动带上（调用方显式传的语速仍优先）。写法 <code>speed=0.95, top_k=8</code>；可用键：speed 0.5–2 · sample_steps 0–32 · temperature 0–2 · top_p 0–1 · top_k 0–200 · cfg_rate 0–3 · repetition_penalty 0–5。留空 = 不带参数，只靠参考音。</p></div></div>

<details id="hand_fill" class="pg-item">
<summary class="pg-sub" style="cursor:pointer">手填 · 不用音色库时用这对</summary>
<div class="pg-pair" style="margin-top:14px">
  <div class="pg-item"><div class="pg-row"><label class="pg-label" for="ref_audio">参考音频</label><input type="text" id="ref_audio" value="${esc(c.ref_audio)}"><p class="pg-hint">念的时候照着这个音色。留空则不念。目录要在启动参数 --allow-path 里。</p></div></div>
  <div class="pg-item"><div class="pg-row"><label class="pg-label" for="prompt_text">参考音频对应文本</label><input type="text" id="prompt_text" value="${esc(c.prompt_text)}"><p class="pg-hint">要跟上面的音频逐字对应，写错了音色会飘。</p></div></div>
</div>
</details>
</div>
</section>

<section class="pg-pg" id="pg-tone" hidden>
<p class="pg-tip">嗓子引擎没有情绪参数，情绪全靠参考音带：库里每个「音色@情绪」条目各配一段带那种口气的参考音（在「音色」页存）。念的时候用哪一种，由「音色」页选的档位（本色 / auto / random / 具体情绪）决定。</p>

<div class="pg-card">
<h3 class="pg-card-h">挑情绪的模型 <small>auto 档用</small></h3>
<div class="pg-item"><div class="pg-row">
  <label class="pg-label" for="tone_model">挑情绪的对话模型</label>
  <select id="tone_model">${toneModelOpts}</select>
  <p class="pg-hint">只在档位是 auto 时用到。默认用宿主第一个可用的对话模型。改动要保存。</p>
</div></div>

<div class="pg-item"><div class="pg-row">
  <label class="pg-label" for="tone_timeout_ms">挑情绪最多等多久（毫秒）</label>
  <input type="number" id="tone_timeout_ms" min="200" max="30000" step="100" value="${toneTimeoutNow}">
  <p class="pg-hint">默认 8000（8 秒）。模型在这段时间里没给答复，就当它没给出决定（按本色念）。带明显情绪词的句子（哈哈 / 气死 / 呜呜…）不走模型，直接挑对应情绪，不占这段时间。</p>
</div></div>

<div class="pg-item"><div class="pg-row">
  <label class="pg-label" for="short_retry">短句多抽几遍（取最长的那份）</label>
  <input type="number" id="short_retry" min="0" max="4" step="1" value="${shortRetryNow}">
  <p class="pg-hint">默认 0（只合一遍）。短句（≤24 字）引擎每次给的时长会差近一倍，短的那版听着像尾字被吞；尾部加静音已经兜住截断，不必再抽。想更保险就调成 1~2。</p>
</div></div>
</div>

<div class="pg-card">
<h3 class="pg-card-h">素材库与识别词</h3>
<div class="pg-item"><div class="pg-row">
  <label class="pg-label" for="tone_source_dir">情绪素材库根目录</label>
  <input type="text" id="tone_source_dir" value="${esc(toneSourceNow)}">
  <p class="pg-hint">「现造情绪」去这里找参考音：&lt;这个目录&gt;/&lt;音色&gt;/list.txt（每行 wav路径|角色|语言|文本）。默认 K:\GPT-SoVITS\genshin。改成别的目录前先确认里面有 list.txt。</p>
</div></div>

<div class="pg-item"><div class="pg-row">
  <label class="pg-label" for="semi_words">semi 情绪识别词</label>
  <textarea id="semi_words" rows="10" spellcheck="false">${esc(semiWordsNow)}</textarea>
  <p class="pg-hint">只在档位选 semi 或 semi+auto 时用：一行一条「情绪: 词, 词」，情绪名要是该音色已存的情绪。句子里命中哪个词就用哪个情绪（按行顺序，先命中先算）；都没命中就按本色念。不调模型、不随机。留空或原样保存 = 用内置那份。</p>
</div></div>
</div>

<div class="pg-card">
<h3 class="pg-card-h">提示词 <small>可改，留空 = 内置</small></h3>
<div class="pg-item"><div class="pg-row">
  <fieldset class="pg-fieldset">
    <legend>提示词（可改；留空或原样保存 = 用内置那份）</legend>
    <p class="pg-hint"><code>{{tones}}</code> 换成该音色已存的情绪清单（模板里不写它，会在末尾自动补一份清单）；<code>{{tone}}</code> 是情绪名，<code>{{hint}}</code> 是那句描述（没有时为空）。改坏了也不影响手动写 <code>名字@情绪</code> 那条路。</p>
    <label class="pg-label" for="tone_prompt">① 挑情绪（一句给一个）</label>
    <textarea id="tone_prompt" rows="3" spellcheck="false">${esc(tonePromptNow)}</textarea>
    <label class="pg-label" for="tone_prompt_segments">② 分段挑情绪（一句里分几段，各给一个，回 JSON 数组）</label>
    <textarea id="tone_prompt_segments" rows="3" spellcheck="false">${esc(tonePromptSegNow)}</textarea>
    <label class="pg-label" for="tone_prompt_source">③ 现造情绪时从素材库里挑参考音（回编号）</label>
    <textarea id="tone_prompt_source" rows="3" spellcheck="false">${esc(tonePromptSrcNow)}</textarea>
  </fieldset>
</div></div>
</div>

<div class="pg-card">
<h3 class="pg-card-h">各音色已存的情绪</h3>
<div class="pg-item"><div class="pg-row">
  <div class="pg-hint">${toneSummary}</div>
  <p class="pg-hint">要加新情绪：到「音色」页填「音色名 + 情绪 + 参考音频」存成音色。念的时候也可以手动指定：<code>小满@撒娇</code>。</p>
</div></div>
</div>

<div class="pg-card">
<h3 class="pg-card-h">新造情绪记录 <span id="tone_log_count"></span></h3>
<div class="pg-item"><div class="pg-row">
  <p class="pg-hint">账本保留最近 200 条记录，这里按时间倒序显示最近 80 条。成功的可以试听或撤掉，撤掉时会一并清理未被其他音色使用的自动参考音和试音样本。失败的会显示原因和剩余冷却时间。</p>
  <div id="tone_log" class="pg-tone-log"><div class="pg-hint">点「刷新」看。</div></div>
  <div class="pg-btns" style="margin:8px 0 0"><button class="btn" type="button" id="tone_log_refresh">刷新</button></div>
</div></div>
</div>

<div class="pg-card">
<h3 class="pg-card-h">情绪 → 采样参数预设</h3>
<div class="pg-item"><div class="pg-row">
  <p class="pg-hint">一行一条「情绪: 参数」，例如 <code>撒娇: speed=0.95, top_k=8</code>。冒号后面留空 = 清掉这条的参数；没列出来的情绪原样不动。情绪要属于「音色」页选中的那个音色（左边那栏）。</p>
  <textarea id="tone_params_text" rows="6" spellcheck="false" placeholder="撒娇: speed=0.95, top_k=8"></textarea>
  <div class="pg-btns" style="margin:8px 0 0"><button class="btn" type="button" id="save_tone_params">写入情绪参数</button></div>
</div></div>
</div>

</section>

<section class="pg-pg" id="pg-tune" hidden>
<p class="pg-tip">调音台：手动合成一句，用来比音色、试参数——和引擎原版那个 GUI 是同一件事，搬到网页上。<br>选参考音、填文字、调步数 / 种子 / 温度，合成完直接在这儿听。<b>留空的参数交给引擎用它自己的默认值</b>；合成的 wav 跟念话一样落在输出目录，按保留天数清理。</p>

<div class="pg-card">
<h3 class="pg-card-h">合成一句</h3>
<div class="pg-item"><div class="pg-row"><label class="pg-label" for="tune_text">要合成的文字</label><textarea id="tune_text" rows="3" maxlength="300" placeholder="填一句想听的话，最多 300 字">嗓子调音台，现在开始试音。</textarea></div></div>

<div class="pg-pair">
  <div class="pg-item"><div class="pg-row"><label class="pg-label" for="tune_voice_base">音色（参考音）</label><select id="tune_voice_base">${tuneBaseOpts}</select><select id="tune_voice_tone">${tuneToneOpts}</select><input type="hidden" id="tune_voice" value=""><p class="pg-hint">先选音色、再选情绪。「当前配置的音色」= 「音色」那页选中的那套。</p></div></div>
  <div class="pg-item"><div class="pg-row"><label class="pg-label" for="tune_text_lang">这段文字的语种</label><select id="tune_text_lang">${tuneLangOpts}</select><p class="pg-hint">auto 让引擎自己判（中英混排用它）；固定 zh 时英文按中文音素念。</p></div></div>
</div>

<div class="pg-pair">
  <div class="pg-item"><div class="pg-row"><label class="pg-label" for="tune_speed">语速</label><input type="number" id="tune_speed" step="0.05" min="0.5" max="2" value="${esc(c.speed ?? 1.1)}"></div></div>
  <div class="pg-item"><div class="pg-row"><label class="pg-label" for="tune_steps">采样步数</label><input type="number" id="tune_steps" step="1" min="0" max="32" value="${esc(c.sample_steps ?? 4)}"><p class="pg-hint">实测 4 步和 8 步听不出差别，16 步底噪反而更高。</p></div></div>
</div>

<div class="pg-pair">
  <div class="pg-item"><div class="pg-row"><label class="pg-label" for="tune_seed">种子</label><input type="number" id="tune_seed" step="1" value="-1"><p class="pg-hint">-1 = 每次随机；填同一个数就复现同一条音频。</p></div></div>
  <div class="pg-item"><div class="pg-row"><label class="pg-label" for="tune_temp">Temperature</label><input type="number" id="tune_temp" step="0.05" min="0" max="2" placeholder="留空 = 引擎默认"></div></div>
</div>

<div class="pg-pair">
  <div class="pg-item"><div class="pg-row"><label class="pg-label" for="tune_topp">Top P</label><input type="number" id="tune_topp" step="0.05" min="0" max="1" placeholder="留空 = 引擎默认"></div></div>
  <div class="pg-item"><div class="pg-row"><label class="pg-label" for="tune_topk">Top K</label><input type="number" id="tune_topk" step="1" min="0" max="200" placeholder="留空 = 引擎默认"></div></div>
</div>

<div class="pg-pair">
  <div class="pg-item"><div class="pg-row"><label class="pg-label" for="tune_cfg">cfg_rate</label><input type="number" id="tune_cfg" step="0.05" min="0" max="3" placeholder="留空 = 引擎默认"></div></div>
  <div class="pg-item"><div class="pg-row"><label class="pg-label" for="tune_rep">重复惩罚</label><input type="number" id="tune_rep" step="0.05" min="0" max="5" placeholder="留空 = 引擎默认"></div></div>
</div>

<div class="pg-pair">
  <div class="pg-item"><div class="pg-row"><label class="pg-label" for="tune_split">文本分割方式</label><select id="tune_split"><option value="cut5" selected>cut5（按标点，默认）</option><option value="cut0">cut0（不分）</option><option value="cut1">cut1</option><option value="cut2">cut2</option><option value="cut3">cut3</option><option value="cut4">cut4</option></select></div></div>
  <div class="pg-item"><div class="pg-row"><label class="pg-label" for="tune_cache">cache-dit</label><select id="tune_cache"><option value="">（引擎默认）</option><option value="off">off</option><option value="auto">auto</option><option value="f4">f4</option><option value="f8">f8</option><option value="f16">f16</option></select></div></div>
</div>

<div class="pg-btns" style="margin-top:6px">
  <button class="btn primary" type="button" id="tune_run">合成这一句</button>
  <button class="btn" type="button" id="tune_play">重放上一次</button>
</div>
<div class="pg-result" id="tune_out" hidden></div>
<audio id="tune_audio" controls style="width:100%;margin-top:12px" preload="none"></audio>
</div>

<div class="pg-card">
<h3 class="pg-card-h">参数预设</h3>
<div class="pg-item" style="margin-top:12px"><div class="pg-row"><select id="tune_preset"><option value="">（选一个预设）</option></select>
  <div class="pg-btns" style="margin:6px 0 0">
    <button class="btn" type="button" id="tune_preset_load">载入这个预设</button>
    <button class="btn" type="button" id="tune_preset_save">把上面这组存成预设</button>
    <button class="btn" type="button" id="tune_preset_del">删掉选中的预设</button>
  </div>
  <p class="pg-hint">把上面调好的参数（语速、步数、温度、top_p、top_k、cfg_rate、重复惩罚、种子、语种、分割、cache-dit）起个名字存起来，下次一键载入。随「保存」写进嗓子配置。</p></div></div>
</div>

<div class="pg-card">
<h3 class="pg-card-h">最近合成的</h3>
<div class="pg-item" style="margin-top:12px"><div class="pg-row"><div id="tune_hist"></div></div></div>
</div>

</section>

<section class="pg-pg" id="pg-train" hidden>
<p class="pg-tip">用自己的数据训一个新音色。预处理（切分、转写、特征）不在这里做——先在 GPT-SoVITS 的 WebUI 里跑完，产物落在 <code>logs/&lt;数据集名&gt;</code>，这里接着训。<br>一条龙：<b>训练 LoRA → 合并 → 导出 GGUF → 注册音色</b>；跑完重启引擎（或让它重读模型）后，<code>/models</code> 里能看到新音色。训练很吃内存，16 GB 机器跑之前先停掉引擎和别的吃内存的程序。</p>

<div class="pg-card">
<h3 class="pg-card-h">第 0 步 · 数据预处理（原版 WebUI）</h3>
<div class="pg-item"><div class="pg-row">
  <p class="pg-hint">切分、转写、特征都在这步做，插件不重写这层。原版页面 <code>http://127.0.0.1:9874</code>（<code>K:\\GPT-SoVITS\\repo\\webui.py</code>）；没起时在 repo 目录跑 <code>venv\\Scripts\\python.exe webui.py</code>。产物落在 <code>GPT_SoVITS\\logs\\&lt;数据集名&gt;</code>，回来在下面「数据集」里选它。</p>
  <div class="pg-btns" style="margin:6px 0 0">
    <a class="btn primary" id="tr_webui_open" href="http://127.0.0.1:9874" target="_blank" rel="noopener">打开原版 WebUI</a>
    <button class="btn" type="button" id="tr_webui_start">启动 WebUI</button>
    <button class="btn" type="button" id="tr_webui_stop">停止 WebUI</button>
    <button class="btn" type="button" id="tr_webui_check">刷新 WebUI 状态</button>
  </div>
  <div class="pg-hint" id="tr_webui_state" style="margin:6px 0 0"></div>
  <div class="pg-item" style="margin-top:8px"><div class="pg-row"><div class="pg-check"><input type="checkbox" id="webui_stop_on_exit"${c.webui_stop_on_exit !== false ? " checked" : ""}><label class="pg-label" for="webui_stop_on_exit">关闭 WhaleLife 时一并关掉原版 WebUI</label></div><p class="pg-hint">默认勾选。WebUI 是单独拉起来的（127.0.0.1:9874），宿主退出时把它也收掉，免得留在后台占内存。</p></div></div>
</div></div>

<div class="pg-pair">
  <div class="pg-item"><div class="pg-row"><label class="pg-label" for="tr_dataset">数据集</label><select id="tr_dataset"><option value="">（点「刷新」读取）</option></select><p class="pg-hint">GPT-SoVITS 的 logs 目录下的子目录名（已有预处理产物的那个）。</p></div></div>
  <div class="pg-item"><div class="pg-row"><label class="pg-label" for="tr_voice">新音色名</label><input type="text" id="tr_voice" placeholder="字母数字下划线短横，例如 kan5e3" maxlength="24"><p class="pg-hint">文件、manifest 用它命名；和引擎里已有的音色重名会被拒绝。</p></div></div>
</div>

<div class="pg-pair">
  <div class="pg-item"><div class="pg-row"><label class="pg-label" for="tr_epochs">训练轮数 epochs</label><input type="number" id="tr_epochs" step="1" min="1" max="100" value="4"><p class="pg-hint">一般 4 轮够用。越大越慢，也更容易过拟合。</p></div></div>
  <div class="pg-item"><div class="pg-row"><label class="pg-label" for="tr_rank">LoRA 秩 lora_rank</label><input type="number" id="tr_rank" step="1" min="4" max="128" value="32"><p class="pg-hint">之前用过 32 和 64。</p></div></div>
</div>

<div class="pg-pair">
  <div class="pg-item"><div class="pg-row"><label class="pg-label" for="tr_batch">batch size</label><input type="number" id="tr_batch" step="1" min="1" max="8" value="2"><p class="pg-hint">16 GB 内存别调大，2 就行。</p></div></div>
  <div class="pg-item"><div class="pg-row"><label class="pg-label" for="tr_lr">学习率</label><input type="text" id="tr_lr" value="0.0001"><p class="pg-hint">默认 0.0001（1e-4）。</p></div></div>
</div>

<div class="pg-btns">
  <button class="btn" type="button" id="tr_refresh">刷新</button>
  <button class="btn" type="button" id="tr_check">检查数据集</button>
  <button class="btn primary" type="button" id="tr_start">开始训练</button>
  <button class="btn" type="button" id="tr_stop">停止</button>
</div>
<div class="pg-result" id="tr_out" hidden></div>
<div class="pg-hint" id="tr_checks" style="margin:8px 0 0"></div>
</div>

<div class="pg-card">
<h3 class="pg-card-h">训练参数</h3>

</div>

<div class="pg-card">
<h3 class="pg-card-h">训练任务与日志</h3>
<div class="pg-item" style="margin-top:12px"><div class="pg-row"><div id="tr_jobs"></div></div></div>
<div class="pg-item"><div class="pg-row"><p class="pg-sub">日志（最近 24 行）</p><pre id="tr_log" style="white-space:pre-wrap;word-break:break-all;max-height:300px;overflow:auto;font-size:12px;margin:0;padding:8px;border-radius:8px;background:rgba(127,127,127,.10)"></pre></div></div>
</div>

</section>

<section class="pg-pg" id="pg-engine" hidden>
<p class="pg-hint" style="margin:0 0 26px">启动是异步的：命令发出去就返回，模型加载还要几十秒（gsv.cpp 约 25 秒），用「刷新状态」看端口通没通。停止是按端口 ${esc(g.port)} 找进程，连子进程一起结束。</p>

<div class="pg-card">
<h3 class="pg-card-h">伴随行为</h3>
<div class="pg-pair">
  <div class="pg-item"><div class="pg-row"><div class="pg-check"><input type="checkbox" id="auto_start"${g.auto_start ? " checked" : ""}><label class="pg-label" for="auto_start">跟随宿主启动（宿主起来时自动拉起语音服务）</label></div><p class="pg-hint">默认关着，手动点「启动服务」。勾上后宿主起来会检查端口，已经在跑就不重复拉起。</p></div></div>
  <div class="pg-item"><div class="pg-row"><div class="pg-check"><input type="checkbox" id="stop_on_exit"${g.stop_on_exit ? " checked" : ""}><label class="pg-label" for="stop_on_exit">关闭 WhaleLife 时一并关掉语音服务</label></div><p class="pg-hint">不勾的话，主程序退了服务还留着，下次起来直接复用。</p></div></div>
</div>

</div>
<div class="pg-card">
<h3 class="pg-card-h">引擎程序（gsv_server.exe）</h3>
<div class="pg-item"><div class="pg-row"><label class="pg-label">音色与模型文件夹</label><div class="pg-btns" style="margin:0"><button class="btn" type="button" id="open_voices">打开音色文件夹</button><button class="btn" type="button" id="open_models">打开模型根目录</button></div><p class="pg-hint">路径按启动参数里的 <code>--models</code> 推，推不出来就看下面那行工作目录。<br>一套音色 = <code>voices\&lt;名字&gt;\manifest.json</code> 加对应的 cond/dit 两个 gguf。<b>加</b>：新建文件夹、放这三样，重启引擎后「检测引擎里有哪些」才列得出来。<b>删</b>：整个文件夹挪走就行，不用改配置（配置里点名的音色被删了会静默换嗓子，记得一起改）。<br>这两个按钮只在本机弹出资源管理器，不读、不改、不删任何文件。引擎跑着的时候别动它正在用的那套，改完要重启才认。</p></div></div>
<div class="pg-pair">
  <div class="pg-item"><div class="pg-row"><label class="pg-label" for="exe">引擎程序</label><input type="text" id="exe" value="${esc(g.exe)}" placeholder="...\\gsv\\gsv_server.exe"><p class="pg-hint">gsv.cpp 的 gsv_server.exe。路径写错启动会静默失败，看下面的日志。</p></div></div>
  <div class="pg-item"><div class="pg-row"><label class="pg-label" for="cwd">工作目录</label><input type="text" id="cwd" value="${esc(g.cwd)}" placeholder="...\\GSV\\runtime\\gsv"><p class="pg-hint">参数里的相对路径按这里算，留空就用程序所在目录。</p></div></div>
</div>

<div class="pg-pair">
  <div class="pg-item"><div class="pg-row"><label class="pg-label" for="args">启动参数</label><textarea id="args" rows="6" placeholder="--models&#10;C:\\My GSV\\runtime\\models">${esc(argsText)}</textarea><p class="pg-hint">一行一个参数，选项和值各占一行。带空格的路径直接填，无需引号。--allow-path 的值填参考音所在目录。</p></div></div>
  <div class="pg-item"><div class="pg-row"><label class="pg-label" for="log">日志文件</label><input type="text" id="log" value="${esc(g.log)}" placeholder="...\\logs\\gsv_9880.log"><p class="pg-hint">启动失败先看这里，输出是追加的。</p></div></div>
</div>

<div class="pg-pair">
  <div class="pg-item"><div class="pg-row"><label class="pg-label" for="host">监听地址</label><input type="text" id="host" value="${esc(g.host)}"><p class="pg-hint">一般 127.0.0.1，只给本机用。</p></div></div>
  <div class="pg-item"><div class="pg-row"><label class="pg-label" for="port">端口</label><input type="number" id="port" step="1" min="1" max="65535" value="${esc(g.port)}"><p class="pg-hint">默认 9880，要和「念出来」那页的合成地址一致。</p></div></div>
</div>

<div class="pg-pair">
  <div class="pg-item"><div class="pg-row"><label class="pg-label" for="start_wait_ms">等待就绪上限（毫秒）</label><input type="number" id="start_wait_ms" step="1000" min="10000" max="600000" value="${esc(g.start_wait_ms)}"><p class="pg-hint">只在需要「等它真起来」时用，默认 180 秒。</p></div></div>
<div class="pg-pair">
  <div class="pg-item"><div class="pg-row"><label class="pg-label" for="idle_stop_minutes">闲置多少分钟后自动停引擎</label><input type="number" id="idle_stop_minutes" step="1" min="0" max="1440" value="${esc(g.idle_stop_minutes ?? 15)}"><p class="pg-hint">默认 15，0 = 不停。引擎常驻占 3 GB 内存，闲久了自动关；下次要合成时自动再拉起来（要等模型加载）。</p></div></div>
  <div class="pg-item"><div class="pg-row"><div class="pg-check"><input type="checkbox" id="synth_cache"${c.synth_cache !== false ? " checked" : ""}><label class="pg-label" for="synth_cache">同一句话复用上次合成的音频</label></div><p class="pg-hint">文本、音色、参数都一样就复用已有的 wav，不重调引擎。默认开；关掉则每次都重新合成。</p></div></div>
</div>
</div>



</div>
<div class="pg-card">
<h3 class="pg-card-h">输出文件清理</h3>
<p class="pg-hint" style="margin:0 0 16px">每次念话存下的 wav 都在 data 的 out 目录里。启动 60 秒后清一次，之后每 6 小时一次：先删超过保留天数的，剩下的还多于上限就从最旧的开始删。被删掉的那几条在聊天记录里点不开——只留你设的量。</p>
<div class="pg-pair">
  <div class="pg-item"><div class="pg-row"><label class="pg-label" for="out_keep_days">保留几天</label><input type="number" id="out_keep_days" step="1" min="1" max="365" value="${esc(c.out_keep_days ?? 7)}"><p class="pg-hint">默认 7 天。比这个旧的 wav 会被清掉。至少要 1。</p></div></div>
  <div class="pg-item"><div class="pg-row"><label class="pg-label" for="out_max_files">最多留几个</label><input type="number" id="out_max_files" step="1" min="1" max="200000" value="${esc(c.out_max_files ?? 300)}"><p class="pg-hint">默认 300 个。天数清完还超这个数，就从最旧的往下删，直到剩这么多。</p></div></div>
</div>

</div>
</section>

<section class="pg-pg" id="pg-deploy" hidden>
<p class="pg-tip">这一页只在「换台机器、或者给别人装」时用。<b>本机已经能念话的话，这一页可以整页不管</b>——十七项全绿就是好的，一个字都不用填。</p>

<div class="pg-card">
<h3 class="pg-card-h">先看自己属于哪种</h3>
<div class="pg-item">
<p class="pg-hint"><b>· 本机已有引擎（现在这种）</b>：点下面「② 解包根目录」里的「检查缺什么」，十七项全绿就完事，不用装、不用改配置。<br>
<b>· 换台机器 / 自己重装</b>：手上有那个 3.16 GB 的完整包，走下面「③ 本地包安装」填路径 →「看一下这个包」→「从本地包安装」。<br>
<b>· 手上什么都没有</b>：首次部署要先准备完整包。约 15 MB 的独立引擎包只有 gsv_server.exe 和四个 ggml DLL，不够用。</p>
</div>

</div>
<div class="pg-card">
<h3 class="pg-card-h">① 拿到包</h3>
<div class="pg-item">
<p class="pg-hint"><a id="dep_dl_engine" href="${ENGINE_ASSET.url}" target="_blank" rel="noreferrer">引擎包（约 15 MB）</a> · <a id="dep_dl_page" href="${ENGINE_RELEASES}" target="_blank" rel="noreferrer">发布页</a> —— 解到 &lt;根目录&gt;\\runtime\\gsv 那一层。包里只有 exe 和四个 ggml DLL。</p>
<p class="pg-hint">完整包 3.16 GB（exe + sidecar + 内嵌 python + 七件模型，解开正好是 runtime\\ 这一层）不在 GitHub，插件下不了——自己去整合包或网盘拿，路径填在 ③。</p>
<p class="pg-hint">两个链接都只在新标签页打开，插件不替你下、不替你存。</p>
</div>

</div>
<div class="pg-card">
<h3 class="pg-card-h">② 解包根目录（先检查，缺什么补什么）</h3>
<div class="pg-item">
  <div class="pg-row"><label class="pg-label" for="dep_root">根目录</label><input type="text" id="dep_root" placeholder="...\\GSV（它下面应该是 runtime\\gsv\\gsv_server.exe）"><p class="pg-hint">请填无引号的绝对路径。留空时，从已保存的「引擎程序」路径往上推三级；若检查显示全缺，先核对报告里的根目录。检查只读取文件信息。</p></div>
  <p class="pg-hint">检查看这十七项：<code>gsv_server.exe</code>、<code>ggml-vulkan.dll</code>、<code>ggml.dll</code>、<code>ggml-base.dll</code>、<code>ggml-cpu.dll</code>、<code>text_sidecar.py</code>、<code>python.exe</code>、七件 gguf（ar / bert / hubert / cond / dit / refcode / vocoder）、<code>g2pW.onnx</code>（中文多音字）、<code>vocab.txt</code>、<code>lid.176.bin</code>（只有 en / auto 才用到）。缺哪件报哪件，带大小，最后单列几套音色。</p>
  <div class="pg-btns" style="margin:8px 0 0"><button class="btn" type="button" id="dep_check">检查缺什么</button><button class="btn" type="button" id="dep_engine">直接下载引擎包（约 15 MB）</button></div>
  <p class="pg-hint">「直接下载引擎包」和「从本地包安装」都会写盘。下载中断后，服务器支持 Range 时会尝试从 .part 续传。SHA-256 不符时会删除分片。</p>
</div>

</div>
<div class="pg-card">
<h3 class="pg-card-h">③ 本地包安装（完整包 3.16 GB 走这条）</h3>
<div class="pg-item">
  <div class="pg-row"><label class="pg-label" for="dep_zip">完整包路径</label><input type="text" id="dep_zip" placeholder="...\\GSV.CPP-win64-0.1.0.zip"><p class="pg-hint">zip 的完整路径。<b>先点「看一下这个包」</b>，它会报大小和 sha256，包打不开也当场说；连大小都读不出来就别急着装。</p></div>
  <div class="pg-btns" style="margin:8px 0 0"><button class="btn" type="button" id="dep_hash">看一下这个包</button><button class="btn" type="button" id="dep_local">从本地包安装</button></div>
  <p class="pg-hint">请使用含 runtime\\gsv\\gsv_server.exe 的完整 ZIP，可套一层外目录。插件先解到临时目录，确认引擎文件后再合并。合并会覆盖同名文件，失败时可能留下部分更改。安装前请确认目标路径并备份。</p>
  <p class="pg-hint">断点续传只对「直接下载引擎包」有效：本地包这条路是一次解压，中途断了就是重来。</p>
</div>

<div class="pg-result wait" id="dep_out" hidden></div>

</div>
<div class="pg-card">
<h3 class="pg-card-h">装完还有三步</h3>
<div class="pg-item">
<p class="pg-hint">一、回「引擎」页把<b>引擎程序</b>指到新的 <code>gsv_server.exe</code>，更新<b>启动参数</b>里的 <code>--models</code> 和 <code>--allow-path</code>，然后保存。<br>
二、点「启动服务」，等二十几秒，回这一页再点一次「检查缺什么」，不对就去「引擎」页看日志文件。<br>
三、回「音色」页点「检测引擎里有哪些」，确认原来那几套音色还在；不在就说明 <code>voices\\</code> 没跟过来，得手工拷回来。</p>
</div>
</div>
</section>

<section class="pg-pg" id="pg-cloud" hidden>
<p class="pg-tip">选「本地 gsv.cpp（自己的音色）」时，这一页是灰的、填了也不生效。选「DeepSeek 云端」或某个「文字转语音」模型时才用得上。</p>

<div class="pg-card">
<h3 class="pg-card-h">云端接口</h3>
<div class="pg-pair" id="cloudrow">
  <div class="pg-item"><div class="pg-row"><label class="pg-label" for="cloud_key">云端 API Key</label><input type="password" id="cloud_key" value="${esc(c.cloud_key)}" placeholder="用自定义地址时必填专用 Key"${dis || (fromModel ? " disabled" : "")}><p class="pg-hint">自定义地址：必须在这里填专用 Key，留空会直接报错。要复用宿主里的凭据：在「引擎」页选一个已配置的云端「文字转语音」模型，这一格不生效。</p></div></div>
  <div class="pg-item"><div class="pg-row"><label class="pg-label" for="cloud_voice">云端音色</label><select id="cloud_voice"${dis}>${voiceOptions(c.cloud_voice)}</select><p class="pg-hint">云端没有音色列表接口，点「检测」让它自己报一遍；本地引擎在跑时也能点，只作备份用<button class="btn" type="button" id="loadvoices">检测云端音色</button></p></div></div>
</div>
</div>
</section>

<section class="pg-pg" id="pg-policy" hidden>
<p class="pg-tip">这一页只管「一条回复要不要发语音」的<b>判断</b>，不拦发送：模型不来问就不会生效。语音规则<b>默认关着</b>——想说就说，每条照常发语音。</p>

<div class="pg-card">
<h3 class="pg-card-h">语音规则 <small>判断一条回复要不要发语音</small></h3>
<div class="pg-item"><div class="pg-row"><div class="pg-check"><input type="checkbox" id="vp_enabled"${vpOn ? " checked" : ""}><label class="pg-label" for="vp_enabled">启用语音规则</label></div><p class="pg-hint">不勾 = 每条回复照常发语音，下面几个条件都不看；勾上才按「长度上限 / 每 N 条发 1 条 / 概率开关」出结论。「中文翻唱正占用嗓子」那条不管开关，撞上就只发文字。</p></div></div>
<div class="pg-item"><div class="pg-row"><div class="pg-check"><input type="checkbox" id="vp_no_english"${vpNoEng ? " checked" : ""}><label class="pg-label" for="vp_no_english">回复禁止掺英文 <em>默认关</em></label></div><p class="pg-hint">开了以后，「清洗并判断」和 voice_clean 工具会把正文里夹的英文单词删掉、整句英文整句删掉（删光时补一句中文兜底）；用户这轮明确要英文时保留。只影响清洗，不拦发送。</p></div></div>

<div class="pg-pair">
  <div class="pg-item"><div class="pg-row"><div class="pg-check"><input type="checkbox" id="vp_length_guard"${vpLen ? " checked" : ""}><label class="pg-label" for="vp_length_guard">长度上限</label></div><p class="pg-hint">清洗后的正文超过多少字就只发文字。</p></div></div>
  <div class="pg-item"><div class="pg-row"><label class="pg-label" for="vp_max_chars">超过多少字不发语音</label><input type="number" id="vp_max_chars" min="10" max="2000" step="10" value="${esc(vpMax)}"><p class="pg-hint">和「念出来」页的「每段最多几个字」（110，长文分段用）不是一回事。</p></div></div>
</div>

<div class="pg-pair">
  <div class="pg-item"><div class="pg-row"><label class="pg-label" for="vp_every_n">每 N 条发 1 条</label><input type="number" id="vp_every_n" min="1" max="50" step="1" value="${esc(vpEvery)}"><p class="pg-hint">1 = 每一条都发；填 3 = 第 3、6、9 条才发。</p></div></div>
  <div class="pg-item"><div class="pg-row"><div class="pg-check"><input type="checkbox" id="vp_prob_enabled"${vpProbOn ? " checked" : ""}><label class="pg-label" for="vp_prob_enabled">概率开关</label></div><input type="number" id="vp_prob_percent" min="0" max="100" step="5" value="${esc(vpProb)}"><p class="pg-hint">勾上后按这个概率掷点，没中只发文字。</p></div></div>
</div>

</div>
<div class="pg-card">
<h3 class="pg-card-h">语音标记清洗 <small>去假标记 · 括号描写 · 结尾钩子</small></h3>
<div class="pg-item">
  <div class="pg-row"><label class="pg-label" for="clean_text">要清洗的回复文本</label><textarea id="clean_text" rows="4" placeholder="把准备发出去的回复贴进来：去掉 [[voice:...]] 假标记、括号里的动作描写、结尾引导接话的反问钩子，再去比一下语音规则"></textarea></div>
  <div class="pg-btns" style="margin:10px 0 0"><button class="btn" type="button" id="btn_clean">清洗并判断</button><button class="btn" type="button" id="btn_clean_sample">载入示例</button></div>
  <div class="pg-result" id="clean_out" hidden style="white-space:pre-wrap"></div>
</div>
</div>
</section>

<section class="pg-pg" id="pg-about" hidden>
<p class="pg-tip">这一页是随插件发布的使用教程（README 原文），跟着版本走。装、配、调、排错都在下面。</p>
<div class="about-md">${aboutHtml || "<p>（没读到 README.md，插件目录下应该有这一份。）</p>"}</div>
</section>


<div class="pg-result" id="out" hidden></div>
</div>
</section>
</main>
<script>
const $ = (id) => document.getElementById(id);
const NAMES = { stella: "stella　海星，女声", tide: "tide　暗潮，男声" };
let VOICES = ${JSON.stringify(voiceList).replace(/</g, "\\u003c")};
function vKey(v) { const t = String(v && v.tone || "").trim(); return String(v && v.name || "") + (t ? "@" + t : ""); }
function vLabel(v) { const t = String(v && v.tone || "").trim(); return String(v && v.name || "") + (t ? " · " + t : ""); }
function pText(p) { return Object.keys(p || {}).map(function (k) { return k + " " + p[k]; }).join(" · "); }
function esc(one) {
  return String(one == null ? "" : one).replace(/[&<>"]/g, function (ch) {
    return ch === "&" ? "&amp;" : ch === "<" ? "&lt;" : ch === ">" ? "&gt;" : "&quot;";
  });
}
function sizeText(n) {
  if (!n && n !== 0) return "?";
  if (n < 1024) return n + " 字节";
  if (n < 1048576) return (n / 1024).toFixed(1) + " KB";
  return (n / 1048576).toFixed(1) + " MB";
}
const VOICE_FIELDS = [
  { base: "voice_base", tone: "voice_tone", hidden: "voice_name", empty: "（不用库，用下面手填的）", sync: true },
  { base: "tune_voice_base", tone: "tune_voice_tone", hidden: "tune_voice", empty: "（当前配置的音色）", sync: false },
];
function voiceBases() {
  const seen = {}, out = [];
  VOICES.forEach(function (v) { const n = String(v && v.name || ""); if (n && !seen[n]) { seen[n] = 1; out.push(n); } });
  return out;
}
function voiceTones(base) {
  const out = [];
  VOICES.forEach(function (v) {
    if (String(v && v.name || "") !== base) return;
    const t = String(v && v.tone || "").trim();
    if (t && !/^(auto|random|semi|semi[+_-]?auto)$/i.test(t) && out.indexOf(t) < 0) out.push(t);
  });
  return out;
}
function voiceSplit(key) {
  const k = String(key || ""); const i = k.indexOf("@");
  return i > 0 ? { base: k.slice(0, i), tone: k.slice(i + 1) } : { base: k, tone: "" };
}
function voiceFillTone(f, want) {
  const base = $(f.base).value;
  const tones = voiceTones(base);
  const sel = $(f.tone);
  sel.innerHTML = '<option value="">（本色，不带情绪）</option><option value="auto">auto（模型挑，挑不出就本色）</option><option value="semi">semi（认情绪词，不调模型；挑不出就本色）</option><option value="semi_auto">semi+auto（先认情绪词，没命中再让模型挑）</option><option value="random">random（随机抽一条）</option>' + tones.map(function (t) {
    return '<option value="' + esc(t) + '">' + esc(t) + "</option>";
  }).join("");
  sel.disabled = !base;
  const w = String(want || "");
  const wn = w.toLowerCase().replace(/[\s+_-]/g, "") === "semiauto" ? "semi_auto" : w;
  sel.value = wn === "auto" || wn === "random" || wn === "semi" || wn === "semi_auto" || tones.indexOf(wn) >= 0 ? wn : "";
  $(f.hidden).value = base ? base + (sel.value ? "@" + sel.value : "") : "";
}
function voiceFill(f, key) {
  const parts = voiceSplit(key);
  const bases = voiceBases();
  const sel = $(f.base);
  sel.innerHTML = '<option value="">' + esc(f.empty) + "</option>" + bases.map(function (b) {
    return '<option value="' + esc(b) + '">' + esc(b) + "</option>";
  }).join("");
  sel.value = bases.indexOf(parts.base) >= 0 ? parts.base : "";
  voiceFillTone(f, parts.tone);
}
function voicePick(f, isBase) {
  voiceFillTone(f, isBase ? "" : $(f.tone).value);
  if (f.sync) {
    voiceSync();
    const hf = $("hand_fill");
    if (hf && isBase) hf.open = !$(f.base).value;
  }
}
let voiceSel = "";
function voiceSelHit() {
  return VOICES.filter(function (v) { return vKey(v) === voiceSel; })[0] || null;
}
function voicePaint() {
  VOICE_FIELDS.forEach(function (f) { voiceFill(f, $(f.hidden).value); });
  const list = $("voice_list");
  const cnt = $("voice_count");
  if (cnt) cnt.textContent = VOICES.length ? "（" + VOICES.length + " 条）" : "（空）";
  if (list) {
    list.innerHTML = "";
    if (!VOICES.length) {
      list.className = "pg-hint";
      list.textContent = "库里还没有音色。到下面「加一条新音色」存一条。";
    } else {
      list.className = "pg-voice-list";
      VOICES.forEach(function (v) {
        const key = vKey(v);
        const btn = document.createElement("button");
        btn.type = "button";
        btn.className = "pg-voice-row" + (key === voiceSel ? " on" : "");
        const file = String(v.ref_audio || "").split(/[\\/]/).pop() || "（没填音频）";
        btn.textContent = (vLabel(v) || "（无名）") + " · " + file;
        btn.onclick = function () { voiceSel = key; voicePaint(); };
        list.appendChild(btn);
      });
    }
  }
  const box = $("voice_detail");
  if (box) {
    const hit = voiceSelHit();
    if (!VOICES.length) box.textContent = "库里还没有音色。";
    else if (!hit) box.textContent = "点上面一条看详情；要删，先点选它再点「删掉选中的」。";
    else box.textContent = "「" + (vLabel(hit) || "（无名）") + "」 — " + (hit.ref_audio || "（没填音频）") + " — " + (hit.prompt_text ? "「" + hit.prompt_text + "」" : "文本空着，声音会飘") + (hit.params && Object.keys(hit.params).length ? " — 参数预设 " + pText(hit.params) : "");
  }
  const del = $("del_voice");
  if (del) del.disabled = !voiceSelHit();
}
function voiceSync() {
  const raw = $("voice_name").value;
  const name = /@(semi[+_-]?auto|auto|random|semi)$/i.test(raw) ? raw.replace(/@(semi[+_-]?auto|auto|random|semi)$/i, "") : raw;
  const hit = VOICES.filter(function (v) { return vKey(v) === name; })[0];
  if (!hit) return;
  $("ref_audio").value = hit.ref_audio || "";
  $("prompt_text").value = hit.prompt_text || "";
}
async function loadRefs() {
  show("wait", "正在读参考音目录…");
  try {
    const r = await post("/plugins/voice-gsv/refs", {});
    const items = Array.isArray(r.items) ? r.items : [];
    const sel = $("refs");
    $("refs_label").textContent = "参考音目录里的文件（" + items.length + " 个）";
    sel.innerHTML = '<option value="" disabled selected>（选一个）</option>' + items.map(function (it) {
      const base = String(it.name || "").replace(/[.]wav$/i, "");
      return '<option value="' + esc(it.path) + '" data-base="' + esc(base) + '" data-voice="' + esc(it.voice || "") + '" data-hint="' + esc(it.hint || "") + '" data-hintnote="' + esc(it.hint_note || "") + '">' + esc(it.name) + (it.registered ? "（已入库）" : "") + "</option>";
    }).join("");
    const dirs = Array.isArray(r.dirs) ? r.dirs : [];
    show("ok", "读到 " + items.length + " 个参考音。目录：" + (dirs.join("；") || "（没有 --allow-path）"));
  } catch (error) {
    show("err", "读目录失败：" + (error && error.message ? error.message : error));
  }
}
function show(kind, text) {
  const box = $("out");
  box.hidden = false;
  box.className = "pg-result " + kind;
  box.textContent = text;
}
async function post(path, body) {
  const response = await fetch(path, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body || {}) });
  const value = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(value.error || value.reason || ("HTTP " + response.status));
  return value;
}
function paint(state) {
  const box = $("state");
  const open = state && state.open === true;
  box.className = "pg-state " + (open ? "on" : "off");
  box.textContent = open
    ? "在运行（" + state.host + ":" + state.port + "）" + (state.pids && state.pids.length ? "，PID：" + state.pids.join(", ") : "")
    : "没在运行（" + state.host + ":" + state.port + " 连不上）";
}
function cloudSync() {
  const value = $("engine").value;
  const isCloud = value !== "local" && value !== "tts:${SELF_TTS_ID}";
  const fromModel = value.indexOf("tts:") === 0;
  $("cloud_key").disabled = !isCloud || fromModel;
  $("cloud_voice").disabled = !isCloud;
  $("loadvoices").disabled = false;
  $("cloudrow").style.opacity = isCloud && !fromModel ? "1" : "0.45";
}
$("engine").onchange = cloudSync;
cloudSync();
async function refresh() {
  try {
    const r = await post("/plugins/voice-gsv/status", {});
    paint(r.status || r);
    const at = new Date().toLocaleTimeString("zh-CN", { hour12: false });
    const live = r && r.status && r.status.open === true;
    const who = r && r.status && Array.isArray(r.status.pids) && r.status.pids.length ? "，PID：" + r.status.pids.join(", ") : "";
    const warn = r && r.voiceWarning;
    if (warn) show("err", "⚠ " + warn);
    else show("ok", "已刷新 · " + at + " · " + (live ? "在运行" + who : "没在运行"));
  } catch (error) {
    show("err", "查状态失败：" + (error && error.message ? error.message : error));
  }
}
$("refresh").onclick = () => { refresh(); };
$("start").onclick = async () => {
  show("wait", "正在拉起…");
  try {
    const r = await post("/plugins/voice-gsv/start", {});
    show("ok", r.message || "已发出启动命令。");
    setTimeout(refresh, 1500);
  } catch (error) {
    show("err", "没起成：" + (error && error.message ? error.message : error));
  }
};
$("stop").onclick = async () => {
  show("wait", "正在停…");
  try {
    const r = await post("/plugins/voice-gsv/stop", {});
    show("ok", r.message || "已停。");
    setTimeout(refresh, 1200);
  } catch (error) {
    show("err", "没停成：" + (error && error.message ? error.message : error));
  }
};
$("try").onclick = async () => {
  show("wait", "正在合成…第一次可能要等几秒");
  try {
    const r = await post("/plugins/voice-gsv/test", {});
    if (r.ok === false) throw new Error(r.error || "试音失败");
    show("ok", r.text || (r.queued ? "已排队，上一段收尾后接着念。" : "念完了。"));
  } catch (error) {
    show("err", "没念成：" + (error && error.message ? error.message : error));
  }
};
$("probe_model").onclick = async () => {
  const out = $("model_out");
  out.textContent = "正在问引擎…";
  try {
    const r = await post("/plugins/voice-gsv/engine-models", {});
    if (!r.ok) { out.textContent = "没问到：" + (r.error || "未知原因"); return; }
    const names = (r.names || []).map(function (one) { return one.name; }).filter(Boolean);
    out.textContent = "";
    const head = document.createElement("span");
    head.textContent = "引擎当前：" + (r.current || "（空）") + "（" + r.elapsedMs + " ms） · 可选：";
    out.appendChild(head);
    if (!names.length) {
      out.appendChild(document.createTextNode("一个都没有"));
      return;
    }
    names.forEach(function (name, at) {
      if (at) out.appendChild(document.createTextNode(" "));
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = "btn";
      btn.textContent = name;
      btn.title = name === r.current ? "引擎现在加载的就是它" : "点一下填进上面的框";
      if (name === r.current) btn.style.borderColor = "var(--vg-accent)";
      btn.onclick = function () {
        $("voice").value = name;
        head.textContent = "已填进上面的框： " + name + "（点「保存」才生效） · ";
      };
      out.appendChild(btn);
    });
  } catch (error) {
    out.textContent = "没问到：" + (error && error.message ? error.message : error);
  }
};
VOICE_FIELDS.forEach(function (f) {
  $(f.base).onchange = function () { voicePick(f, true); };
  $(f.tone).onchange = function () { voicePick(f, false); };
});
async function checkRef() {
  const box = $("ref_report");
  const name = $("voice_name").value.trim();
  box.hidden = false;
  box.className = "pg-result";
  box.textContent = "正在检查…";
  try {
    const r = await post("/plugins/voice-gsv/check-ref", { voice: name });
    if (r.ok === false) throw new Error(r.error || "检查没通过");
    const rows = [];
    rows.push(["音色", r.name ? r.name : "（不用库，用下面手填的那对）"]);
    rows.push(["参考音频", r.refAudio || "（空）"]);
    if (r.exists && r.wav) {
      rows.push(["音频", r.bytes ? (r.bytes / 1024).toFixed(0) + " KB · " + r.wav.seconds + " 秒 · " + r.wav.rate + " Hz · " + r.wav.channels + " 声道 · " + r.wav.bits + " bit" : "读不出头"]);
      if (r.wav.silence != null) rows.push(["静音占比", (r.wav.silence * 100).toFixed(1) + "%"]);
    } else if (r.exists) {
      rows.push(["音频", (r.bytes / 1024).toFixed(0) + " KB（读不出 wav 头）"]);
    }
    rows.push(["对应文本", r.promptText ? r.promptChars + " 字" : "（空）"]);
    rows.push(["--allow-path", (r.allowDirs || []).join("；") || "（没配）"]);
    const issues = Array.isArray(r.issues) ? r.issues : [];
    const fails = issues.filter(function (one) { return one.level === "fail"; });
    box.className = "pg-result " + (fails.length ? "err" : issues.length ? "wait" : "ok");
    box.innerHTML = "";
    rows.forEach(function (pair) {
      const line = document.createElement("div");
      line.textContent = pair[0] + "：" + pair[1];
      box.appendChild(line);
    });
    if (!issues.length) {
      const tail = document.createElement("div");
      tail.textContent = "✅ 没发现问题，这套参考音可以直接用。";
      box.appendChild(tail);
      return;
    }
    issues.forEach(function (one) {
      const line = document.createElement("div");
      line.textContent = (one.level === "fail" ? "✕ " : "! ") + one.text;
      box.appendChild(line);
    });
    const tail = document.createElement("div");
    tail.textContent = fails.length ? "有 " + fails.length + " 条会让它念不出来，先改这些。" : "能念，只是有几处会让音色偏。";
    box.appendChild(tail);
  } catch (error) {
    box.className = "pg-result err";
    box.textContent = "检查失败：" + (error && error.message ? error.message : error);
  }
}
async function runClean() {
  const box = $("clean_out");
  const raw = $("clean_text").value;
  if (!raw.trim()) { box.hidden = false; box.className = "pg-result err"; box.textContent = "先贴一段文本进来。"; return; }
  box.hidden = false; box.className = "pg-result wait"; box.textContent = "清洗中…";
  try {
    const r = await post("/plugins/voice-gsv/api/clean", { text: raw });
    const d = (r && r.data) || {};
    const rm = d.removed || {};
    const v = d.verdict || {};
    box.className = "pg-result ok";
    box.textContent = [
      "清洗后的正文：",
      d.text || "（空）",
      "",
      "去掉：假工具调用 " + (rm.calls || 0) + " 处 · 语音标记 " + (rm.markers || 0) + " 处 · 括号描写 " + (rm.stage || 0) + " 处 · 结尾钩子 " + (rm.hooks || 0) + " 句"
        + (d.english && d.english.enabled ? (" · 英文 " + (d.english.allowed ? "保留（用户要英文）" : "删掉 " + (d.english.removed || 0) + " 处")) : ""),
      "语音规则（" + (d.policy_text || "") + "）：" + (v.send_voice ? "这次可以发语音" : "这次只发文字") + " —— " + (v.reason || ""),
    ].join("\\n");
  } catch (error) {
    box.className = "pg-result err";
    box.textContent = "清洗失败：" + (error && error.message ? error.message : error);
  }
}
$("btn_clean").onclick = () => { runClean(); };
const CLEAN_SAMPLES = [
  "（轻轻笑了笑）[[voice:这里是个假标记]] 好啦好啦，知道啦。要不要再听一段？",
  "今天的风有点大，我把窗户关了一半，桌上那杯茶已经凉了，你回来的时候记得热一下再喝，别又直接灌下去。顺便说一下，明天早上要早起，别熬太晚。还有，昨天放在门口的那个包裹我没拆，你要是有空就帮我看看里面是什么。",
  "嗯，我知道了，等会儿就去处理。"
];
let cleanSampleIdx = -1;
$("btn_clean_sample").onclick = () => { cleanSampleIdx = (cleanSampleIdx + 1) % CLEAN_SAMPLES.length; $("clean_text").value = CLEAN_SAMPLES[cleanSampleIdx]; $("clean_out").hidden = true; };
$("check_ref").onclick = () => { checkRef(); };
$("reload_refs").onclick = () => { loadRefs(); };
$("refs").onchange = () => {
  const opt = $("refs").selectedOptions[0];
  if (!opt || !opt.value) return;
  $("new_ref").value = opt.value;
  $("new_voice").value = opt.dataset.base || "";
  const libName = opt.dataset.voice || "";
  const lib = VOICES.filter(function (v) { return vKey(v) === libName; })[0];
  if (lib) {
    $("new_text").value = lib.prompt_text || "";
    show("ok", "这个文件已经在库里（音色「" + vLabel(lib) + "」），对应文本已回填" + (lib.prompt_text ? "" : "——但库里那条也是空的，得补上"));
  } else {
    var hint = opt.dataset.hint || "";
    var hintNote = opt.dataset.hintnote || "";
    $("new_text").value = hint;
    if (hint) {
      show("ok", "这个文件还没入库。下面的文本是从音频识别出来的" + (hintNote ? "（" + hintNote + "）" : "") + "，核对一遍再点「存成音色」。");
    } else {
      show("wait", "这个文件还没入库。在下面填上「它说的是什么」，再点「存成音色」。");
    }
  }
};
$("save_voice").onclick = async () => {
  const name = $("new_voice").value.trim();
  const ref = $("new_ref").value.trim();
  if (!name || !ref) return show("err", "音色名和参考音频都得填。");
  const tone = ($("new_tone").value || "").trim();
  if (tone && !validToneInput(tone)) return show("err", "情绪名不能是档位名、超过 16 字或含不支持的字符。");
  var pm = {};
  String(($("new_params") && $("new_params").value) || "").split(/[,，;；\\s]+/).forEach(function (kv) {
    var m = /^([a-z_]+)=(-?[0-9.]+)$/.exec(String(kv).trim().toLowerCase());
    if (m && isFinite(Number(m[2]))) pm[m[1]] = Number(m[2]);
  });
  const one = { name: name, tone: tone, ref_audio: ref, prompt_text: $("new_text").value, prompt_lang: "zh" };
  if (Object.keys(pm).length) one.params = pm;
  const at = VOICES.map(function (v) { return vKey(v); }).indexOf(vKey(one));
  if (at >= 0) VOICES[at] = one; else VOICES.push(one);
  $("voice_name").value = vKey(one);
  voiceSel = vKey(one);
  voicePaint();
  voiceSync();
  show("wait", "正在保存音色…");
  await saveAll();
};
async function openFolder(which) {
  try {
    const r = await post("/plugins/voice-gsv/open-folder", { which: which });
    show("ok", "已打开：" + r.dir);
  } catch (error) {
    show("err", "打不开：" + (error && error.message ? error.message : error));
  }
}
$("open_voices").onclick = () => { openFolder("voices"); };
$("open_models").onclick = () => { openFolder("root"); };

// 部署检查：缺哪件说哪件。只读，不下载。
function depOut(kind, lines) {
  var box = $("dep_out");
  box.hidden = false;
  box.className = "pg-result " + kind;
  box.textContent = "";
  (lines || []).forEach(function (one) {
    var line = document.createElement("div");
    line.textContent = one;
    box.appendChild(line);
  });
}
async function depCheck(cleanupWarning) {
  depOut("wait", ["正在查…"]);
  try {
    var r = await post("/plugins/voice-gsv/deploy/check", { root: $("dep_root").value.trim() });
    if (!r.root) return depOut("err", [r.reason || "推不出解包根目录，把上面的路径填上。", cleanupWarning].filter(Boolean));
    var lines = [(r.ok ? "齐了。" : "缺 " + r.missing + " 项。") + "根目录：" + r.root];
    (r.items || []).forEach(function (it) {
      var bad = it.bytes === null || it.bytes < it.need;
      lines.push((bad ? "✗ " : "✓ ") + it.key + (it.bytes === null ? " 不在" : " " + sizeText(it.bytes)) + (it.note ? "（" + it.note + "）" : ""));
    });
    if (r.patches && r.patches.length) lines.push("引擎侧补丁（重装 gsv.cpp 会丢，检查会告诉你还在不在这）：");
    (r.patches || []).forEach(function (p) { lines.push((p.ok ? "✓ " : "✗ ") + p.key + " —— " + p.note); });
    lines.push(r.voices && r.voices.length ? "音色：" + r.voices.join("、") : "音色：一套都没有（voices\<名字>\manifest.json）");
    if (cleanupWarning) lines.push(cleanupWarning);
    depOut(r.ok ? "ok" : "err", lines);
  } catch (error) {
    depOut("err", ["检查失败：" + (error && error.message ? error.message : error), cleanupWarning].filter(Boolean));
  }
}
var depTimer = null;
function depStop() {
  if (depTimer) { clearTimeout(depTimer); depTimer = null; }
}
function depWatch() {
  depStop();
  depTimer = setTimeout(async function () {
    try {
      var r = await post("/plugins/voice-gsv/deploy/status", {});
      var j = r.job;
      if (!j) return depOut("wait", ["还没起过部署任务。"]);
      var pct = j.total ? Math.floor((j.bytes / j.total) * 100) : null;
      var phase = { download: "下载中", verify: "校验中", extract: "解压中", done: "完成", failed: "失败" }[j.phase] || j.phase;
      var lines = [phase + (pct === null ? "" : " " + pct + "%") + " · " + Math.round(j.bytes / 1048576) + (j.total ? " / " + Math.round(j.total / 1048576) : "") + " MB"];
      lines.push("文件：" + j.dest);
      lines.push("解到：" + j.into + (j.shape ? "（" + (j.shape === "packaged" ? "完整包，按原结构" : "独立引擎包") + "）" : ""));
      if (j.error) lines.push("原因：" + j.error);
      if (j.cleanupWarning) lines.push(j.cleanupWarning);
      depOut(j.phase === "failed" ? "err" : j.phase === "done" ? "ok" : "wait", lines);
      if (j.phase === "done" || j.phase === "failed") { depStop(); if (j.phase === "done") depCheck(j.cleanupWarning); return; }
      depWatch();
    } catch (error) {
      depOut("err", ["查进度失败：" + (error && error.message ? error.message : error)]);
      depWatch();
    }
  }, 1500);
}
$("dep_check").onclick = function () { depCheck(); };
$("dep_engine").onclick = async function () {
  if (!confirm("下载 gsv.cpp 引擎（约 15 MB，含 exe 和四个 ggml DLL）并解压？同名文件会被覆盖。")) return;
  try {
    var r = await post("/plugins/voice-gsv/deploy/start", { root: $("dep_root").value.trim(), mode: "engine" });
    depOut("wait", ["已开始：" + r.id, "解到：" + r.into]);
    depWatch();
  } catch (error) {
    depOut("err", ["起不来：" + (error && error.message ? error.message : error)]);
  }
};
$("dep_hash").onclick = async function () {
  var zip = $("dep_zip").value.trim();
  if (!zip) return depOut("err", ["先填本地包路径。"]);
  depOut("wait", ["正在算，大包要一会儿…"]);
  try {
    var r = await post("/plugins/voice-gsv/deploy/hash", { zip: zip });
    depOut("ok", [r.path, sizeText(r.bytes), "sha256 " + r.sha256]);
  } catch (error) {
    depOut("err", ["算不出来：" + (error && error.message ? error.message : error)]);
  }
};
$("dep_local").onclick = async function () {
  var zip = $("dep_zip").value.trim();
  if (!zip) return depOut("err", ["先填本地包路径。"]);
  depOut("wait", ["正在看这个包…"]);
  var info = null;
  try {
    info = await post("/plugins/voice-gsv/deploy/hash", { zip: zip });
  } catch (error) {
    return depOut("err", ["这个包打不开：" + (error && error.message ? error.message : error)]);
  }
  var size = sizeText(info.bytes);
  var rootShow = $("dep_root").value.trim() || "（按上面的引擎程序往上推）";
  if (!confirm("包 " + info.path + "，" + size + "，sha256 " + info.sha256 + "。解压到 " + rootShow + "？同名文件会被覆盖。")) return;
  try {
    var r = await post("/plugins/voice-gsv/deploy/start", { root: $("dep_root").value.trim(), mode: "local", zip: zip });
    depOut("wait", ["已开始：" + r.id, "解到：" + r.root]);
    depWatch();
  } catch (error) {
    depOut("err", ["起不来：" + (error && error.message ? error.message : error)]);
  }
};


$("del_voice").onclick = async () => {
  const name = voiceSel;
  if (!name) return show("err", "先在「音色库」里点选一条。");
  if (!confirm("从库里删掉「" + name + "」？（不动那个 wav 文件）")) return;
  VOICES = VOICES.filter(function (v) { return vKey(v) !== name; });
  voiceSel = "";
  voicePaint();
  show("wait", "正在保存…");
  await saveAll();
};
$("try_voice").onclick = function () {
  var hit = voiceSelHit();
  if (!hit) return show("err", "先在音色库里点选一条。");
  var src = String(hit.ref_audio || "").trim();
  if (!src) return show("err", "这条音色没有参考音路径。");
  var a = $("voice_audio");
  a.src = "/plugins/voice-gsv/ref-audio?path=" + encodeURIComponent(src);
  a.play().catch(function () {});
  show("ok", "试听参考音：" + src);
};
$("rename_voice").onclick = async function () {
  var hit = voiceSelHit();
  if (!hit) return show("err", "先在音色库里点选一条。");
  var n = prompt("新的音色名（最多 40 字，不能带 @）", hit.name || "");
  if (n === null) return;
  n = String(n).trim().replace(/@/g, "");
  if (!n) return show("err", "名字不能空。");
  var t = prompt("情绪（留空 = 本色）", hit.tone || "");
  if (t === null) return;
  t = String(t).trim();
  if (t && !validToneInput(t)) return show("err", "情绪名不能是档位名、超过 16 字或含不支持的字符。");
  hit.name = n;
  hit.tone = t;
  voiceSel = vKey(hit);
  voicePaint();
  show("wait", "正在保存…");
  await saveAll();
};
$("ref_file").onchange = function () {
  var f = this.files && this.files[0];
  if (!f) return;
  if (!/\.wav$/i.test(f.name)) { show("err", "只收 .wav 文件。"); this.value = ""; return; }
  if (f.size > 20 * 1024 * 1024) { show("err", "文件太大（上限 20 MB）。"); this.value = ""; return; }
  show("wait", "正在上传 " + f.name + "…");
  var fr = new FileReader();
  fr.onload = async function () {
    try {
      var r = await post("/plugins/voice-gsv/upload-ref", { name: f.name, data: String(fr.result || "") });
      $("new_ref").value = r.path || "";
      show("ok", "已上传到参考音目录：" + (r.name || f.name) + "（" + Math.round((r.bytes || 0) / 1024) + " KB）。填好音色名和对应文本，再点「存成音色」。");
      loadRefs();
    } catch (e) {
      show("err", "上传失败：" + (e && e.message ? e.message : e));
    }
  };
  fr.readAsDataURL(f);
};
voicePaint();
{ const hf = $("hand_fill"); if (hf) hf.open = !$("voice_base").value; }
loadRefs();
$("loadvoices").onclick = async () => {
  const select = $("cloud_voice");
  const keep = select.value;
  show("wait", "正在问云端…");
  try {
    const r = await post("/plugins/voice-gsv/voices", {});
    const list = Array.isArray(r.voices) ? r.voices : [];
    if (!list.length) throw new Error("云端没给出音色");
    select.innerHTML = list.map((v) => '<option value="' + v + '">' + (NAMES[v] || v) + "</option>").join("");
    const keepOk = list.indexOf(keep) >= 0;
    select.value = keepOk ? keep : list[0];
    const cloudNow = $("engine").value !== "local" && $("engine").value !== "tts:${SELF_TTS_ID}";
    show(
      "ok",
      "云端报了 " + list.length + " 个音色：" + list.join("、") +
        (r.source === "cloud" ? "（从云端问出来的）" : "（没问到，用默认两个）") +
        (keepOk ? "；当前选的 " + keep + " 在列表里" : "；当前选的「" + keep + "」不在列表里，已换成 " + select.value) +
        (cloudNow ? "。记得点保存。" : "。当前引擎是本地，这只是备份，不用保存。"),
    );
  } catch (error) {
    show("err", "没读到：" + (error && error.message ? error.message : error));
  }
};
function validToneInput(t) {
  return /^[A-Za-z0-9\\u4e00-\\u9fff_-]{1,16}$/.test(t) && !/^(auto|random|semi|semiauto)$/i.test(t.replace(/[_-]/g, ""));
}
let savedVoices = JSON.stringify(VOICES);
let savedWords = $("semi_words").value;
let saveSeq = 0;
async function saveAll() {
  const seq = ++saveSeq;
  const typedDays = $("out_keep_days").value;
  const typedMax = $("out_max_files").value;
  show("wait", "保存中…");
  const body = {
    top: {
      enabled: $("enabled").checked,
      vp_enabled: $("vp_enabled").checked,
      vp_length_guard: $("vp_length_guard").checked,
      vp_max_chars: $("vp_max_chars").value,
      vp_every_n: $("vp_every_n").value,
      vp_prob_enabled: $("vp_prob_enabled").checked,
      vp_prob_percent: $("vp_prob_percent").value,
      vp_no_english: $("vp_no_english").checked,
      sync_default_refer: $("sync_default_refer").checked,
      pipe_sentences: $("pipe_sentences").checked,
      interrupt_reading: $("interrupt_reading").checked,
      synth_cache: $("synth_cache").checked,
      auto_read: $("auto_read").checked,
      auto_scope: $("auto_scope").value,
      engine: $("engine").value,
      url: $("url").value,
      ref_audio: $("ref_audio").value,
      prompt_text: $("prompt_text").value,
      speed: $("speed").value,
      voice_name: $("voice_name").value,
        tone_model: $("tone_model").value,
      tone_timeout_ms: $("tone_timeout_ms").value,
      short_retry: $("short_retry").value,
      speak_part_chars: $("speak_part_chars").value,
      tail_silence_ms: $("tail_silence_ms").value,
      fragment_interval: $("fragment_interval").value,
      tone_source_dir: $("tone_source_dir").value,
      semi_words: $("semi_words").value,
      tone_prompt: $("tone_prompt").value,
      tone_prompt_segments: $("tone_prompt_segments").value,
      tone_prompt_source: $("tone_prompt_source").value,
      voices: VOICES,
      tune_presets: TUNE_PRESETS,
      webui_stop_on_exit: $("webui_stop_on_exit").checked,
    voice: $("voice").value,
    sample_steps: $("sample_steps").value,
      max_chars: $("max_chars").value,
      out_keep_days: $("out_keep_days").value,
      out_max_files: $("out_max_files").value,
      pronounce_keep: $("pronounce_keep").value,
      pronounce_cn: $("pronounce_cn").value,
      cloud_key: $("cloud_key").value,
      cloud_voice: $("cloud_voice").value,
    },
    gsv: {
      auto_start: $("auto_start").checked,
      stop_on_exit: $("stop_on_exit").checked,
      exe: $("exe").value,
      cwd: $("cwd").value,
      args: $("args").value.split(String.fromCharCode(10)),
      log: $("log").value,
      host: $("host").value,
      port: $("port").value,
      start_wait_ms: $("start_wait_ms").value,
      idle_stop_minutes: $("idle_stop_minutes").value,
    },
  };
  // 只提交改过的库和词表，避免用旧页面覆盖后台入库或记录板刚追加的词。
  const submittedVoices = JSON.stringify(VOICES);
  body.previous = {};
  if (submittedVoices === savedVoices) delete body.top.voices;
  else body.previous.voices = JSON.parse(savedVoices);
  if (body.top.semi_words === savedWords) delete body.top.semi_words;
  else body.previous.semi_words = savedWords;
  try {
    const r = await post("/plugins/voice-gsv/save", body);
    if (seq !== saveSeq) return;
    const saved = Array.isArray(r && r.saved) ? r.saved : [];
    if (saved.includes("voices")) savedVoices = submittedVoices;
    if (saved.includes("semi_words")) savedWords = body.top.semi_words;
    const eff = (r && r.effective) || {};
    const missed = [];
    if (saved.indexOf("out_keep_days") < 0) missed.push("保留几天");
    if (saved.indexOf("out_max_files") < 0) missed.push("最多留几个");
    const b = body;
    const otherMissed = [];
    [["port", "端口"], ["host", "主机"], ["engine", "合成引擎"], ["auto_scope", "自动念的范围"], ["tone_prompt", "① 挑情绪提示词"], ["tone_prompt_segments", "② 分段挑情绪提示词"], ["tone_prompt_source", "③ 现造情绪挑参考音提示词"], ["semi_words", "semi 情绪识别词"]].forEach(function (pair) {
      const key = pair[0], label = pair[1];
      const gsvHas = key in (b.gsv || {}), topHas = key in (b.top || {});
      if (!gsvHas && !topHas) return;
      const sent = gsvHas ? b.gsv[key] : b.top[key];
      if (String(sent).trim() === "") return;
      if (saved.indexOf((gsvHas ? "gsv." : "") + key) < 0) otherMissed.push(label);
    });
    let filled = false;
    if (typeof eff.out_keep_days === "number" && $("out_keep_days").value === typedDays) { $("out_keep_days").value = String(eff.out_keep_days); filled = true; }
    if (typeof eff.out_max_files === "number" && $("out_max_files").value === typedMax) { $("out_max_files").value = String(eff.out_max_files); filled = true; }
    const parts = [];
    if (missed.length) parts.push("这几个数不合法，没存（要 1 起的整数）：" + missed.join("、"));
    if (otherMissed.length) parts.push("这几项没存：" + otherMissed.join("、"));
    if (parts.length) show("err", parts.join("；") + "。" + (filled ? "已把实际保存的数填回框里。" : "") + "其余字段已保存。");
    else show("ok", "已保存。语音参数下一次念就生效；引擎参数（程序、参数、端口）下一次启动服务才用新的。");
  } catch (error) {
    if (seq !== saveSeq) return;
    show("err", "保存失败：" + (error && error.message ? error.message : error));
  }
}
var TUNE_HIST = [];
function tuneShow(kind, text) {
  var box = $("tune_out");
  box.hidden = false;
  box.className = "pg-result " + kind;
  box.textContent = text;
}
function tuneDraw() {
  var box = $("tune_hist");
  box.innerHTML = "";
  TUNE_HIST.forEach(function (one, i) {
    var btn = document.createElement("button");
    btn.type = "button";
    btn.className = "btn";
    btn.style.margin = "0 8px 8px 0";
    btn.textContent = (i + 1) + ". " + one.text.slice(0, 14) + (one.text.length > 14 ? "…" : "") + " · " + (one.ms / 1000).toFixed(2) + "s";
    btn.onclick = function () { $("tune_audio").src = one.url; $("tune_audio").play().catch(function () {}); };
    box.appendChild(btn);
  });
}
async function tuneRun() {
  var body = {
    text: $("tune_text").value.trim(),
    voice: $("tune_voice").value,
    text_lang: $("tune_text_lang").value,
    speed: $("tune_speed").value,
    sample_steps: $("tune_steps").value,
    seed: $("tune_seed").value,
    temperature: $("tune_temp").value,
    top_p: $("tune_topp").value,
    top_k: $("tune_topk").value,
    cfg_rate: $("tune_cfg").value,
    repetition_penalty: $("tune_rep").value,
    text_split_method: $("tune_split").value,
    dbcache: $("tune_cache").value,
  };
  if (!body.text) { tuneShow("err", "先填要合成的文字。"); return; }
  tuneShow("wait", "合成中…（要几秒：引擎在跑，停过的话还得先拉起）");
  try {
    var r = await post("/plugins/voice-gsv/tune", body);
    $("tune_audio").src = r.url;
    $("tune_audio").play().catch(function () {});
    TUNE_HIST.unshift({ url: r.url, text: body.text, ms: r.ms, bytes: r.bytes });
    if (TUNE_HIST.length > 8) TUNE_HIST.length = 8;
    tuneDraw();
    tuneShow("ok", "合成好了：用时 " + (r.ms / 1000).toFixed(2) + " 秒 · " + Math.round(r.bytes / 1024) + " KB" + (r.seconds ? " · " + r.seconds + " 秒音频" : "") + (r.voice ? " · 音色 " + r.voice : "") + "\\n" + r.file);
  } catch (error) {
    tuneShow("err", "合成失败：" + (error && error.message ? error.message : error));
  }
}
$("tune_run").onclick = function () { tuneRun(); };
$("tune_play").onclick = function () { if ($("tune_audio").src) $("tune_audio").play().catch(function () {}); };
var TUNE_PRESETS = ${JSON.stringify(Array.isArray((c as any).tune_presets) ? (c as any).tune_presets : []).replace(/</g, "\\u003c")};
function tunePresetDraw() {
  var sel = $("tune_preset");
  if (!sel) return;
  var keep = sel.value;
  sel.innerHTML = '<option value="">（选一个预设）</option>' + TUNE_PRESETS.map(function (p, i) {
    return '<option value="' + i + '">' + esc(p.name) + '</option>';
  }).join("");
  if (keep !== "" && TUNE_PRESETS[Number(keep)]) sel.value = keep;
}
function tunePresetLoad() {
  var p = TUNE_PRESETS[Number($("tune_preset").value)];
  if (!p) return tuneShow("err", "先选一个预设。");
  var v = p.params || {};
  var ids = { speed: "tune_speed", sample_steps: "tune_steps", temperature: "tune_temp", top_p: "tune_topp", top_k: "tune_topk", cfg_rate: "tune_cfg", repetition_penalty: "tune_rep", seed: "tune_seed" };
  Object.keys(ids).forEach(function (k) {
    if (v[k] !== undefined && v[k] !== null) $(ids[k]).value = v[k];
    else if (k !== "seed") $(ids[k]).value = "";
  });
  if (v.text_lang) $("tune_text_lang").value = v.text_lang;
  if (v.text_split_method) $("tune_split").value = v.text_split_method;
  if (v.dbcache !== undefined) $("tune_cache").value = v.dbcache;
  tuneShow("ok", "已载入预设「" + p.name + "」。");
}
$("tune_preset_load").onclick = tunePresetLoad;
$("tune_preset_save").onclick = async function () {
  var name = prompt("给这组参数起个名字（最多 24 字）", "");
  if (name === null) return;
  name = String(name).trim().replace(/[\s@]/g, "").slice(0, 24);
  if (!name) return tuneShow("err", "名字不能空。");
  var ids = { speed: "tune_speed", sample_steps: "tune_steps", temperature: "tune_temp", top_p: "tune_topp", top_k: "tune_topk", cfg_rate: "tune_cfg", repetition_penalty: "tune_rep", seed: "tune_seed" };
  var v = {};
  Object.keys(ids).forEach(function (k) {
    var raw = String($(ids[k]).value || "").trim();
    if (raw !== "" && isFinite(Number(raw))) v[k] = Number(raw);
  });
  if ($("tune_text_lang").value) v.text_lang = $("tune_text_lang").value;
  if ($("tune_split").value) v.text_split_method = $("tune_split").value;
  if ($("tune_cache").value) v.dbcache = $("tune_cache").value;
  var at = -1;
  TUNE_PRESETS.forEach(function (p, i) { if (p.name === name) at = i; });
  var one = { name: name, params: v };
  if (at >= 0) TUNE_PRESETS[at] = one; else TUNE_PRESETS.push(one);
  tunePresetDraw();
  show("wait", "正在保存预设…");
  await saveAll();
  tuneShow("ok", "预设「" + name + "」已保存。");
};
$("tune_preset_del").onclick = async function () {
  var i = Number($("tune_preset").value);
  if (!TUNE_PRESETS[i]) return tuneShow("err", "先选一个预设。");
  var nm = TUNE_PRESETS[i].name;
  if (!confirm("删掉预设「" + nm + "」？")) return;
  TUNE_PRESETS.splice(i, 1);
  tunePresetDraw();
  show("wait", "正在保存预设…");
  await saveAll();
  tuneShow("ok", "已删掉预设「" + nm + "」。");
};
tunePresetDraw();
$("auto_read").onchange = function () { $("auto_scope").disabled = !this.checked; };
$("save").onclick = () => { saveAll(); };
function toneParamsText(base) {
  return VOICES.filter(function (v) { return String(v.name) === base && String(v.tone || "").trim(); }).map(function (v) {
    var p = v.params || {};
    var kv = Object.keys(p).map(function (k) { return k + "=" + p[k]; }).join(", ");
    return v.tone + (kv ? ": " + kv : ":");
  }).join(String.fromCharCode(10));
}
function refreshToneParamsText() {
  var box = $("tone_params_text");
  if (!box) return;
  var base = ($("voice_base") && $("voice_base").value) || voiceSplit(String(($("voice_name") && $("voice_name").value) || "")).base;
  box.dataset.base = base || "";
  box.value = base ? toneParamsText(base) : "";
  box.placeholder = base ? "撒娇: speed=0.95, top_k=8" : "先到「音色」页选一个音色";
}
$("auto_ensure_tone").onchange = async function () {
  const checked = this.checked;
  this.disabled = true;
  try {
    await post("/plugins/voice-gsv/save", { top: { auto_ensure_tone: checked } });
    show("ok", checked ? "已开启自动合成新情绪。" : "已关闭自动合成新情绪。");
  } catch (err) {
    this.checked = !checked;
    show("err", "开关没保存成功：" + (err && err.message ? err.message : err));
  } finally { this.disabled = false; }
};
function tlTime(at) {
  if (!at) return "";
  var d = new Date(at);
  function p(n) { return (n < 10 ? "0" : "") + n; }
  return (d.getMonth() + 1) + "-" + p(d.getDate()) + " " + p(d.getHours()) + ":" + p(d.getMinutes());
}
function tlRow(e, pending) {
  var row = document.createElement("div");
  row.className = "pg-tone-log-row" + (e.ok ? "" : " bad");
  var head = document.createElement("div");
  head.className = "pg-tone-log-head";
  var name = document.createElement("b");
  name.textContent = e.base + "@" + e.tone;
  head.appendChild(name);
  var tag = document.createElement("span");
  tag.className = "pg-hint";
  tag.textContent = e.ok
    ? ("成功 · " + (e.how || "") + (e.seconds ? " · 素材 " + e.seconds + " 秒" : "") + " · 用时 " + (e.ms / 1000).toFixed(1) + " 秒" + (e.exists ? "" : " · 已撤掉"))
    : ("失败 · " + (e.reason || "") + (e.cooling ? " · 冷却还剩 " + Math.ceil(e.coolLeftMs / 60000) + " 分钟" : ""));
  head.appendChild(tag);
  var when = document.createElement("span");
  when.className = "pg-hint";
  when.textContent = tlTime(e.at);
  head.appendChild(when);
  row.appendChild(head);
  if (e.text) {
    var src = document.createElement("div");
    src.className = "pg-hint";
    src.textContent = "素材台词：" + e.text;
    row.appendChild(src);
  }
  if (e.ok && e.kw && e.kw.length) {
    var kws = document.createElement("div");
    kws.className = "pg-hint";
    kws.textContent = "识别词候选：" + e.kw.join("、") + (e.kwFilter === "skipped" ? "（只有一个候选，不用筛）" : (e.kwFiltered === true ? "（模型筛过）" : "（模型没滤成，手工删几个）"));
    row.appendChild(kws);
  }
  if (e.ok && e.hasSample) {
    var ap = document.createElement("div");
    ap.className = "pg-hint";
    ap.textContent = e.applied ? ("试听（实际念的" + (e.appliedText ? "：" + e.appliedText : "") + "）") : "试听（试音句，还没实际念过）";
    row.appendChild(ap);
    var audio = document.createElement("audio");
    audio.controls = true; audio.preload = "none";
    audio.src = "/plugins/voice-gsv/tone-sample?name=" + encodeURIComponent(e.sample);
    row.appendChild(audio);
  }
  if (pending) {
    var bar = document.createElement("div");
    bar.style.marginTop = "6px"; bar.style.display = "flex"; bar.style.gap = "8px";
    var ok = document.createElement("button");
    ok.type = "button"; ok.className = "btn";
    ok.textContent = "已阅";
    ok.title = "看过了，收进下面的历史；情绪留着照用";
    ok.onclick = function () { toneLogReview(e); };
    bar.appendChild(ok);
    if (e.ok && e.exists) {
      var kwBtn = document.createElement("button");
      kwBtn.type = "button"; kwBtn.className = "btn";
      kwBtn.textContent = "写入识别词";
      kwBtn.title = "挑几个词加进「semi 情绪识别词」，说话里出现这些词就认成这个情绪";
      kwBtn.onclick = function () { toneLogWriteKw(e); };
      bar.appendChild(kwBtn);
    }
    if (e.ok && e.exists) {
      var btn = document.createElement("button");
      btn.type = "button"; btn.className = "btn";
      btn.textContent = "撤掉";
      btn.onclick = function () { toneLogRemove(e.base, e.tone); };
      bar.appendChild(btn);
    }
    row.appendChild(bar);
  }
  return row;
}
async function loadToneLog() {
  var box = $("tone_log");
  if (!box) return;
  try {
    var r = await post("/plugins/voice-gsv/tone/log", {});
    var list = Array.isArray(r.entries) ? r.entries : [];
    var todo = list.filter(function (e) { return e.reviewed !== true; });
    var hist = list.filter(function (e) { return e.reviewed === true; });
    var cnt = $("tone_log_count");
    if (cnt) cnt.textContent = list.length ? "（待看 " + todo.length + " 条 · 历史 " + hist.length + " 条）" : "（空）";
    box.innerHTML = "";
    if (!list.length) { box.innerHTML = '<div class="pg-hint">还没有新造过情绪。</div>'; return; }
    if (!todo.length) {
      var none = document.createElement("div");
      none.className = "pg-hint";
      none.textContent = "都看过了，点到下面的历史里翻。";
      box.appendChild(none);
    }
    todo.forEach(function (e) { box.appendChild(tlRow(e, true)); });
    if (hist.length) {
      var det = document.createElement("details");
      det.className = "pg-tone-hist";
      var sum = document.createElement("summary");
      sum.textContent = "历史记录（已阅 " + hist.length + " 条）";
      det.appendChild(sum);
      hist.forEach(function (e) { det.appendChild(tlRow(e, false)); });
      box.appendChild(det);
    }
  } catch (err) {
    box.innerHTML = "";
    var bad = document.createElement("div");
    bad.className = "pg-result err";
    bad.textContent = "读记录失败：" + (err && err.message ? err.message : err);
    box.appendChild(bad);
  }
}
async function toneLogReview(e) {
  try {
    var r = await post("/plugins/voice-gsv/tone/review", { at: e.at, base: e.base, tone: e.tone });
    if (!r.ok) show("err", "没标成：" + (r.error || ""));
  } catch (err) { show("err", "标不了：" + (err && err.message ? err.message : err)); }
  loadToneLog();
}
async function toneLogWriteKw(e) {
  var kw = (e.kw && e.kw.length ? e.kw : [e.tone]).join(", ");
  var line = prompt("把这些词写进「semi 情绪识别词」（出现这些词就认成这个情绪）。可以改，或取消：", e.tone + ": " + kw);
  if (line === null) return;
  var i = line.indexOf(":"); if (i < 0) i = line.indexOf("：");
  var words = (i >= 0 ? line.slice(i + 1) : line).split(/[,，、;；\\s]+/).map(function (w) { return w.trim(); }).filter(Boolean);
  if (!words.length) { show("err", "没写词。"); return; }
  if ($("semi_words").value !== savedWords) return show("err", "请先保存词表里的修改，再写入识别词。");
  try {
    var r = await post("/plugins/voice-gsv/tone/kw", { tone: e.tone, words: words });
    if (r.ok) {
      if (r.added && r.added.length && $("semi_words").value === savedWords) {
        var lines = (savedWords.trim() || ${JSON.stringify(SEMI_WORDS_DEFAULT)}).split(/\\r?\\n/).map(function (s) { return s.trim(); }).filter(Boolean);
        var idx = lines.findIndex(function (s) { return /[:：]/.test(s) && s.split(/[:：]/)[0].trim().toLowerCase() === e.tone.toLowerCase(); });
        if (idx < 0) lines.push(e.tone + ": " + r.added.join(", "));
        else lines[idx] += (/[:：]$/.test(lines[idx]) ? " " : ", ") + r.added.join(", ");
        savedWords = $("semi_words").value = lines.join("\\n");
      }
      show("ok", (r.added && r.added.length) ? ("已写入 " + e.tone + "：" + r.added.join("、")) : "这些词已经在表里了。");
    }
    else show("err", "没写成：" + (r.error || ""));
  } catch (err) { show("err", "写不进去：" + (err && err.message ? err.message : err)); }
}
async function toneLogRemove(base, tone) {
  if (!confirm("从音色库里撤掉「" + base + "@" + tone + "」？会删掉这条条目、自动造时拷进去的参考音和试音样本。")) return;
  try {
    var r = await post("/plugins/voice-gsv/tone/remove", { base: base, tone: tone });
    if (r.ok) {
      const keep = function (v) { return !(String(v.name) === base && String(v.tone || "").trim() === tone); };
      VOICES = VOICES.filter(keep);
      savedVoices = JSON.stringify(JSON.parse(savedVoices).filter(keep));
      voicePaint();
      show("ok", r.removed ? ("已撤掉「" + base + "@" + tone + "」" + (r.wavDeleted ? "（参考音也删了）" : "") + "。") : "这条情绪已经不在库里了。");
    } else show("err", "没撤成：" + (r.error || ""));
  } catch (err) { show("err", "撤不掉：" + (err && err.message ? err.message : err)); }
  loadToneLog();
}
$("tone_log_refresh").onclick = function () { loadToneLog(); };
$("save_tone_params").onclick = async function () {
  var box = $("tone_params_text");
  var base = box.dataset.base || "";
  if (!base) return show("err", "先在「音色」页选一个音色，再来填它每个情绪的参数。");
  var map = {};
  String(box.value || "").split(/\\r?\\n/).forEach(function (ln) {
    var s = ln.trim(); if (!s) return;
    var i = s.indexOf(":"); if (i < 0) i = s.indexOf("：");
    if (i <= 0) return;
    var t = s.slice(0, i).trim().replace(/[@\\s]/g, "");
    if (!t) return;
    var pp = {};
    s.slice(i + 1).split(/[,，;；\\s]+/).forEach(function (kv) {
      var m = /^([a-z_]+)=(-?[0-9.]+)$/.exec(String(kv).trim().toLowerCase());
      if (m && isFinite(Number(m[2]))) pp[m[1]] = Number(m[2]);
    });
    map[t] = pp;
  });
  var hit = 0;
  VOICES.forEach(function (v) {
    if (String(v.name) !== base) return;
    var t = String(v.tone || "").trim();
    if (!t || !Object.prototype.hasOwnProperty.call(map, t)) return;
    if (Object.keys(map[t]).length) v.params = map[t]; else delete v.params;
    hit += 1;
  });
  if (!hit) return show("err", "没对上这个音色的任何情绪——写法是「情绪: speed=0.95, top_k=8」，情绪名要跟左边列的一样。");
  show("wait", "正在保存这 " + hit + " 条情绪的参数…");
  await saveAll();
};
refreshToneParamsText();
const PGTABS = Array.prototype.slice.call(document.querySelectorAll(".pg-tab"));
function pageShow(id) {
  PGTABS.forEach(function (btn) { btn.classList.toggle("on", btn.dataset.pg === id); });
  Array.prototype.forEach.call(document.querySelectorAll(".pg-pg"), function (sec) { sec.hidden = sec.id !== id; });
  try { localStorage.setItem("vg-last-pg", id); } catch (e) {}
}
PGTABS.forEach(function (btn) { btn.onclick = function () { pageShow(btn.dataset.pg); if (btn.dataset.pg === "pg-tone") { refreshToneParamsText(); loadToneLog(); } }; });
try { var _lastPg = localStorage.getItem("vg-last-pg"); if (_lastPg && document.getElementById(_lastPg)) pageShow(_lastPg); } catch (e) {}
var VG_THEME_BTNS = Array.prototype.slice.call(document.querySelectorAll(".vg-theme-btn"));
function vgApplyTheme(t) { var theme = t === "fresh" ? "fresh" : "soft"; document.documentElement.setAttribute("data-theme", theme); try { localStorage.setItem("voicehub.theme", theme); } catch (e) {} VG_THEME_BTNS.forEach(function (b) { b.classList.toggle("on", b.getAttribute("data-theme") === theme); }); }
VG_THEME_BTNS.forEach(function (b) { b.onclick = function () { vgApplyTheme(b.getAttribute("data-theme")); }; });
vgApplyTheme(document.documentElement.getAttribute("data-theme") || "soft");
var TR_TIMER = null;
var TR_JOBS = [];
function trShow(kind, text) {
  var box = $("tr_out");
  box.hidden = false;
  box.className = "pg-result " + kind;
  box.textContent = text;
}
function trWebui(w) {
  var el = $("tr_webui_state");
  if (!el) return;
  if (w && w.open) {
    el.innerHTML = "WebUI 在跑：<code>" + esc(w.url || "http://127.0.0.1:9874") + "</code>，点上面那个按钮直接打开。";
  } else {
    var err = (w && w.lastError) ? '<div class="pg-result err" style="margin-top:6px">' + esc(String(w.lastError)).replace(/\\n/g, "<br>") + '</div>' : "";
    el.innerHTML = "WebUI 没起。点「启动 WebUI」让插件在后台拉起它（首次要几十秒，起来后它会自己开一个浏览器页）；也可以在 <code>" + esc((w && w.cwd) || "K:\\GPT-SoVITS\\repo") + "</code> 里手动跑 <code>venv\\Scripts\\python.exe webui.py</code>。" + err;
  }
}
var TR_WEBUI_TIMER = null;
var TR_WEBUI_TICKS = 0;
async function trWebuiStart() {
  trShow("wait", "正在启动原版 WebUI（首次加载要 30–60 秒）…");
  try {
    var r = await post("/plugins/voice-gsv/train/webui/start", {});
    if (!r.ok) { trShow("err", "启动失败：" + (r.error || "未知原因")); return; }
    var note = (r.patchNote && r.patchNote !== "补丁在") ? "（gradio 补丁：" + r.patchNote + "）" : "";
    trShow("wait", (r.already ? "WebUI 已经在跑了。" : ("WebUI 正在启动（pid " + (r.pid == null ? "?" : r.pid) + "）…好了会自动显示。")) + note);
    TR_WEBUI_TICKS = 0;
    if (!TR_WEBUI_TIMER) TR_WEBUI_TIMER = setInterval(function () {
      TR_WEBUI_TICKS++;
      if (TR_WEBUI_TICKS > 80) { clearInterval(TR_WEBUI_TIMER); TR_WEBUI_TIMER = null; trShow("err", "WebUI 迟迟没起来，看 data/train/logs/webui.log 里的报错。"); return; }
      trRefresh(true);
    }, 3000);
    trRefresh(true);
  } catch (e) {
    trShow("err", "启动失败：" + (e && e.message ? e.message : e));
  }
}
async function trWebuiStop() {
  try {
    var r = await post("/plugins/voice-gsv/train/webui/stop", {});
    if (TR_WEBUI_TIMER) { clearInterval(TR_WEBUI_TIMER); TR_WEBUI_TIMER = null; }
    trShow(r.ok ? "ok" : "err", r.ok ? ("WebUI 已停（收了 " + r.stopped + " 个进程）") : ("停不下：" + (r.error || "")));
    trRefresh(true);
  } catch (e) {
    trShow("err", "停止失败：" + (e && e.message ? e.message : e));
  }
}
async function trRefresh(silent) {
  try {
    var r = await post("/plugins/voice-gsv/train/overview", {});
    var sel = $("tr_dataset");
    var cur = sel.value;
    var list = Array.isArray(r.datasets) ? r.datasets : [];
    sel.innerHTML = list.length ? list.map(function (n) { return '<option value="' + esc(n) + '">' + esc(n) + "</option>"; }).join("") : '<option value="">（logs 目录下没有数据集）</option>';
    if (cur && list.indexOf(cur) >= 0) sel.value = cur;
    TR_JOBS = Array.isArray(r.jobs) ? r.jobs : [];
    if (r.webui) trWebui(r.webui);
    if (r.webui && r.webui.open && TR_WEBUI_TIMER) { clearInterval(TR_WEBUI_TIMER); TR_WEBUI_TIMER = null; }
    var box = $("tr_jobs");
    box.innerHTML = TR_JOBS.length ? TR_JOBS.map(function (j) {
      var when = new Date(j.startedAt).toLocaleString("zh-CN", { hour12: false });
      return '<div class="pg-hint" style="margin:2px 0">' + esc(j.id) + " · " + esc(j.voice) + " · " + esc(j.state) + (j.phase ? " · " + esc(j.phase) : "") + " · " + when + (j.error ? " · " + esc(j.error) : "") + "</div>";
    }).join("") : '<div class="pg-hint">还没有训练记录。</div>';
    var latest = TR_JOBS[0];
    $("tr_log").textContent = latest && latest.logTail ? latest.logTail : "（没有日志）";
    if (!silent) {
      var need = (r.memory && r.memory.needMb) || 10240; trShow(r.memory && r.memory.freeMb < need ? "wait" : "ok", "可用内存 " + r.memory.freeMb + " MB / " + r.memory.totalMb + " MB" + (r.memory.freeMb < need ? "（不够 " + need + " MB，开训练前先关 Marvis 和引擎）" : "（够开训练）") + "；在线任务 " + TR_JOBS.filter(function (j) { return j.state === "running"; }).length + " 条。");
    }
    var running = TR_JOBS.some(function (j) { return j.state === "running"; });
    if (running && !TR_TIMER) TR_TIMER = setInterval(function () { trRefresh(true); }, 3000);
    if (!running && TR_TIMER) { clearInterval(TR_TIMER); TR_TIMER = null; }
  } catch (e) {
    trShow("err", "读训练状态失败：" + (e && e.message ? e.message : e));
  }
}
async function trCheck() {
  var ds = $("tr_dataset").value;
  if (!ds) { trShow("err", "先选数据集。"); return; }
  trShow("wait", "检查中…");
  try {
    var r = await post("/plugins/voice-gsv/train/precheck", { dataset: ds });
    var lines = (r.checks || []).map(function (c) { return (c.ok ? "✔ " : "✘ ") + c.label + " — " + c.detail; });
    $("tr_checks").innerHTML = lines.map(esc).join("<br>");
    trShow(r.ok ? "ok" : "err", r.ok ? ("检查通过：" + r.clips + " 条样本。") : ("检查没过：" + (r.error || "见下面清单")));
  } catch (e) {
    trShow("err", "检查失败：" + (e && e.message ? e.message : e));
  }
}
async function trStartRun() {
  var body = { dataset: $("tr_dataset").value, voice: $("tr_voice").value.trim(), epochs: $("tr_epochs").value, lora_rank: $("tr_rank").value, batch_size: $("tr_batch").value, learning_rate: $("tr_lr").value };
  if (!body.voice) { trShow("err", "填个新音色名。"); return; }
  trShow("wait", "在起训练…");
  try {
    var r = await post("/plugins/voice-gsv/train/start", body);
    trShow("ok", "开始了：" + r.job.id + "。训练完自己合并、导出、注册（可能几十分钟）。");
    trRefresh(true);
  } catch (e) {
    trShow("err", "起不来：" + (e && e.message ? e.message : e));
  }
}
async function trStopRun() {
  var running = TR_JOBS.filter(function (j) { return j.state === "running"; })[0];
  if (!running) { trShow("err", "没有在跑的。"); return; }
  try {
    await post("/plugins/voice-gsv/train/stop", { id: running.id });
    trShow("ok", "已发停止：" + running.id);
    trRefresh(true);
  } catch (e) {
    trShow("err", "停不下来：" + (e && e.message ? e.message : e));
  }
}
$("tr_refresh").onclick = function () { trRefresh(false); };
$("tr_webui_check").onclick = function () { trRefresh(true); };
$("tr_webui_start").onclick = function () { trWebuiStart(); };
$("tr_webui_stop").onclick = function () { trWebuiStop(); };
$("tr_check").onclick = trCheck;
$("tr_start").onclick = trStartRun;
$("tr_stop").onclick = trStopRun;
trRefresh(true);
refresh();
</script>
</body></html>`;
}
