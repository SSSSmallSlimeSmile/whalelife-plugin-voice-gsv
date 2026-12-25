/*! 语音标记清洗与语音规则：从 AstrBot 的 voice_clean 插件移植（规则原样保留）。
 *
 * 2026-12-22 从子插件 sub/hub 迁进嗓子本体：嗓子是「想说就说」的引擎，清洗嗓子自己的
 * [[voice:...]] 标记、判断这条要不要发语音，都该跟着嗓子走。
 * 跟 AstrBot 一样，它只是可调用的函数（面板 + HTTP /api/clean + 工具 voice_clean），
 * 不是发送前的闸门：WhaleLife 没有发送前改写回复的钩子，没人调它就不拦。
 */
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));
/** 翻唱等其他任务占用嗓子的标记文件（gsv_busy.json）。 */
export const BUSY_FILE = join(HERE, "sub", "hub", "data", "gsv_busy.json");

export type VoicePolicy = {
  enabled: boolean;
  length_guard: boolean;
  max_chars: number;
  every_n: number;
  prob_enabled: boolean;
  prob_percent: number;
  no_english: boolean;          // 回复禁止掺英文（默认关）
};

/** 默认关：不拦，每条回复照常发语音。想用再在「语音规则」页勾上。 */
export const POLICY_DEFAULTS: VoicePolicy = {
  enabled: false,
  length_guard: true,
  max_chars: 80,
  every_n: 1,
  prob_enabled: false,
  prob_percent: 50,
  no_english: false,
};

function pnum(value: any, lo: number, hi: number, fallback: number, integer = false): number {
  const n = typeof value === "number" ? value : typeof value === "string" && value.trim() !== "" ? Number(value) : NaN;
  if (!Number.isFinite(n)) return fallback;
  const clamped = Math.max(lo, Math.min(hi, n));
  return integer ? Math.round(clamped) : clamped;
}

function pbool(value: any, fallback: boolean): boolean {
  if (typeof value === "boolean") return value;
  if (typeof value === "string") return ["1", "true", "yes", "on", "是"].includes(value.trim().toLowerCase());
  if (typeof value === "number") return value !== 0;
  return fallback;
}

/** 配置里存坏了也兜回默认，不让规则模块停摆。 */
export function normalizeVoicePolicy(raw: any, base: VoicePolicy = POLICY_DEFAULTS): VoicePolicy {
  const r = raw && typeof raw === "object" ? raw : {};
  return {
    enabled: pbool(r.enabled, base.enabled),
    length_guard: pbool(r.length_guard, base.length_guard),
    max_chars: pnum(r.max_chars, 10, 2000, base.max_chars, true),
    every_n: pnum(r.every_n, 1, 50, base.every_n, true),
    prob_enabled: pbool(r.prob_enabled, base.prob_enabled),
    prob_percent: pnum(r.prob_percent, 0, 100, base.prob_percent, true),
    no_english: pbool(r.no_english, base.no_english),
  };
}

export type CleanResult = {
  text: string;
  removed: { markers: number; stage: number; hooks: number };
};

const VOICE_MARKER_RE = /\[\[\s*voice\s*[:：][^\]\n]*\]?\]?/gi;
const VOICE_MARKER_RE2 = /[\[【]\s*voice\s*[:：][^\]】\n]*[\]】]?/gi;
const ANGLE_VOICE_RE = /[*_~`]*[<＜]\s*voice\b[^>＞\n]*[>＞][*_~`]*/gi;
const CJK_RE = /[\u4e00-\u9fff]/;
const STAGE_RE = /[（(]([^（）()\n]{1,80})[）)]/g;

/** 去掉 [[voice:...]] / [voice:...] / 【voice:...】 / <voice:...> 这类标记。 */
export function cleanText(text: string): { text: string; removed: number } {
  if (!text) return { text, removed: 0 };
  let removed = 0;
  const sub = (re: RegExp, src: string) => src.replace(re, () => {
    removed += 1;
    return "";
  });
  let cleaned = sub(VOICE_MARKER_RE, text);
  cleaned = sub(VOICE_MARKER_RE2, cleaned);
  cleaned = sub(ANGLE_VOICE_RE, cleaned);
  if (removed) {
    cleaned = cleaned.replace(/[ \t]+\n/g, "\n");
    cleaned = cleaned
      .split("\n")
      .filter((ln) => !["**", "*", "***"].includes(ln.trim()))
      .join("\n");
    cleaned = cleaned.replace(/\n{3,}/g, "\n\n").trim();
  }
  return { text: cleaned, removed };
}

/** 去掉括号里的动作、神态、心理描写；整行只有描写时整行删掉（纯数字/英文的括号保留）。 */
export function stripStageDirections(text: string): { text: string; removed: number } {
  if (!text) return { text, removed: 0 };
  let removed = 0;
  const out: string[] = [];
  for (const ln of text.split("\n")) {
    const replaced = ln.replace(STAGE_RE, (whole, inner: string) => {
      if (CJK_RE.test(inner)) {
        removed += 1;
        return "";
      }
      return whole;
    });
    if (replaced.trim() === "" && ln.trim() !== "") continue;
    out.push(replaced !== ln ? replaced.trimEnd() : ln);
  }
  const cleaned = out.join("\n").replace(/\n{3,}/g, "\n\n").trim();
  return { text: cleaned, removed };
}

const HOOK_WORDS = [
  "还是", "要不要", "想不想", "是不是", "是不是想", "要不", "不如", "该不会", "难道",
  "行不行", "好不好", "该不该", "怎么，", "怎么,", "怎么样", "够不够", "有没有",
];
const HOOK_OPENERS = [
  "怎么样，", "怎么样,", "怎么，", "怎么,", "怎样，", "怎样,",
  "如何，", "如何,", "是不是，", "是不是,",
];
const HOOK_EDGE_ANY = " \t\n\r。！？!?，,、…~～*_-—";
const HOOK_EDGE_START = "*…~～ ";

function stripChars(s: string, chars: string): string {
  let a = 0;
  let b = s.length;
  while (a < b && chars.includes(s[a])) a += 1;
  while (b > a && chars.includes(s[b - 1])) b -= 1;
  return s.slice(a, b);
}

/** 最后一句在 s 里的 [start, end) 区间（含句末标点）。 */
function lastSentenceSpan(s: string): [number, number] | null {
  const end = s.trimEnd().length;
  if (end <= 0) return null;
  const head = s.slice(0, end);
  const m = /([。！？!?]+)\s*$/.exec(head);
  if (m) {
    const bodyEnd = m.index;
    let prev = 0;
    const re = /[。！？!?\n]/g;
    const seg = s.slice(0, bodyEnd);
    let pm: RegExpExecArray | null;
    while ((pm = re.exec(seg))) prev = pm.index + pm[0].length;
    return [prev, m.index + m[0].length];
  }
  const nl = s.lastIndexOf("\n", end - 1);
  return [nl < 0 ? 0 : nl + 1, end];
}

function isHookSentence(sent: string): boolean {
  const t = stripChars(sent.trim(), HOOK_EDGE_START);
  if (!t) return false;
  for (const op of HOOK_OPENERS) if (t.startsWith(op)) return true;
  if (/[？?]/.test(t) && HOOK_WORDS.some((w) => t.includes(w))) return true;
  const core = stripChars(t.trimEnd(), "。！？!?…").trim();
  return /(呀|呢|吗|啊)$/.test(core)
    && ["有没有", "是不是", "够不够", "还是", "要不要", "想不想"].some((w) => core.includes(w))
    && ["你", "您", "大家", "咱"].some((p) => core.includes(p));
}

/** 去掉结尾引导对方接话的反问 / 二选一钩子（最多 maxRemove 句；整条只剩钩子时保留原文）。 */
export function stripTrailingHook(text: string, maxRemove = 3): { text: string; removed: number } {
  if (!text) return { text, removed: 0 };
  let s = text.trimEnd();
  let removed = 0;
  for (let i = 0; i < maxRemove; i += 1) {
    const span = lastSentenceSpan(s);
    if (!span) break;
    const [start, end] = span;
    if (!isHookSentence(s.slice(start, end))) break;
    const body = s.slice(0, start).trimEnd();
    if (!stripChars(body, HOOK_EDGE_ANY)) break;
    s = body;
    removed += 1;
  }
  if (!removed) return { text, removed: 0 };
  s = s.replace(/\n{3,}/g, "\n\n").trim();
  return { text: s, removed };
}

/** 三步全做：去语音标记 → 去括号描写 → 去结尾钩子。 */
export function cleanReply(text: string): CleanResult {
  const raw = String(text ?? "");
  const a = cleanText(raw);
  const b = stripStageDirections(a.text);
  const c = stripTrailingHook(b.text);
  return {
    text: c.text,
    removed: { markers: a.removed, stage: b.removed, hooks: c.removed },
  };
}

/** 嗓子被翻唱等其他任务占着时返回原因（读 gsv_busy.json）。 */
export function busyByOther(nowMs = Date.now()): string {
  let info: any;
  try {
    info = JSON.parse(readFileSync(BUSY_FILE, "utf8"));
  } catch {
    return "";
  }
  const until = Number(info?.until || 0);
  const left = until - nowMs / 1000;
  if (!(left > 0)) return "";
  const owner = info?.owner === "song_cover" ? "翻唱" : String(info?.owner || "其他任务");
  return `${owner}正在占用嗓子（剩约 ${Math.trunc(left)} 秒）`;
}

export type PolicyVerdict = { sendVoice: boolean; reason: string };

/** 按语音规则判断这一条回复要不要发语音（与 AstrBot 钩子的逻辑一致）。 */
export function evaluatePolicy(
  policy: VoicePolicy,
  text: string,
  count: number,
  opts: { busy?: string; roll?: number } = {},
): PolicyVerdict {
  if (!policy.enabled) return { sendVoice: true, reason: "语音规则关着：每条回复照常发语音" };
  const busy = opts.busy ?? busyByOther();
  if (busy) return { sendVoice: false, reason: `${busy}，这次只发文字` };
  if (policy.length_guard) {
    const limit = Math.trunc(Number(policy.max_chars) || 0);
    if (limit > 0 && text.length > limit) {
      return { sendVoice: false, reason: `文字 ${text.length} 字超过上限 ${limit} 字` };
    }
  }
  const everyN = Math.max(1, Math.trunc(Number(policy.every_n) || 1));
  if (everyN > 1 && count % everyN !== 0) {
    return { sendVoice: false, reason: `第 ${count} 条，未到每 ${everyN} 条发 1 条` };
  }
  if (policy.prob_enabled) {
    const pct = Math.max(0, Math.min(100, Number(policy.prob_percent) || 0));
    const roll = opts.roll ?? Math.random() * 100;
    if (roll >= pct) {
      return { sendVoice: false, reason: `概率开关 ${pct}%，这次没抽中（掷出 ${roll.toFixed(1)}）` };
    }
  }
  return { sendVoice: true, reason: "语音规则都通过：这条可以发语音" };
}

/** 面板与工具共用的一句话说明。 */
export function describePolicy(policy: VoicePolicy): string {
  if (!policy.enabled) return "语音规则：关（每条回复都发语音）" + (policy.no_english ? " · 禁掺英文" : "");
  return `语音规则：超 ${policy.max_chars} 字不发语音`
    + (policy.length_guard ? "" : "（长度开关关）")
    + ` · 每 ${policy.every_n} 条发 1 条`
    + (policy.prob_enabled ? ` · 概率开关 ${policy.prob_percent}%` : " · 概率开关关")
    + (policy.no_english ? " · 禁掺英文" : "");
}

// ── 回复禁止掺英文（no_english，默认关） ────────────────────────────────

/** 追加到系统提示词里的硬性要求（WhaleLife 宿主暂无请求改写钩子，供外部提示词/工具复用）。 */
export const NO_ENGLISH_PROMPT = (
  "【回复语言要求（禁止英文）】不管用户用什么语言说话，回复都只能用简体中文："
  + "正文、括号里的神态动作、拟声词、自言自语全部用中文，不许出现任何英文单词、"
  + "英文缩写或英文句子，也不要把英文单词夹在中文句子里。"
  + "歌名、人名、产品名等专有名词一律用中文译名或汉字音译；想不到中文说法就换个中文说法。"
  + "这条要求优先于人设和上下文里的英文示例。"
);

/** 全是英文回复被清空后的兜底文案（避免整条消息变成空消息发不出去）。 */
export const ENGLISH_EMPTY_FALLBACK = "刚才那句没组织好，你再说一遍吧。";

const EN_REFUSE_RE = /(?:不要|别|禁止|不许|不准|不能|不用|无需|避免|杜绝|勿|不得|严禁)\s*(?:再|在回复里|在回复中|回复里|回复中|中|里)?\s*(?:夹|掺(?:着|杂)?|带着|带|用|说|发)?\s*(?:英文|英语|english)|(?:英文|英语|english)\s*(?:不要|别|禁止|不行|不可以|免了)|\b(?:no|not|don't|do not|never|without|stop|ban)\b[^,.!?\n]{0,24}\benglish\b/gi;
const EN_POLITE_RE = /能不能|可不可以|要不要|好不好|行不行|是否可以|能否|方不方便|可以不可以/g;
const EN_REQUEST_RE = /(?:翻译|翻成|译成|译为|转成|改成|换成|改用|用|说|讲|写|来|发|打)\s*(?:成|为|一下)?\s*(?:英文|英语|english)|(?:英文|英语)\s*(?:版|翻译|怎么说|怎么写|怎么念|怎么读|回答|回复|说话|聊天)|\b(?:in|into|to|speak|write|reply|answer)\s+(?:in\s+)?english\b/i;

/** 用户这条消息是不是明确要求用英文 / 把内容翻译成英文。 */
export function wantsEnglish(text: string): boolean {
  const s = String(text ?? "").trim();
  if (!s) return false;
  const s2 = s.replace(EN_POLITE_RE, "").replace(EN_REFUSE_RE, "");
  return EN_REQUEST_RE.test(s2);
}

const LATIN_CHAR_RE = /[A-Za-z]/g;
const CJK_CHAR_RE = /[\u4e00-\u9fff]/g;
const SENTENCE_SPLIT_RE = /(?<=[。！？!?…])|(?<=[.!?])(?=\s|$)/;
const URL_RE = /(?:https?|ftp):\/\/[^\s，。！？；、）)】》"']+/g;
const WIN_PATH_RE = /[A-Za-z]:[\\/][^\s，。！？；、）)】》"']*/g;
const FILE_TOKEN_RE = /[A-Za-z0-9_\-[\]]+(?:\.[A-Za-z0-9_\-[\]]+)+/g;
const EN_WORD_RE = /[A-Za-z]+(?:['’\-][A-Za-z]+)*/g;

function countMatches(re: RegExp, s: string): number {
  const r = new RegExp(re.source, re.flags.includes("g") ? re.flags : re.flags + "g");
  return (s.match(r) ?? []).length;
}

/** 整段删掉 URL、Windows 路径、带英文扩展名的文件名（只含数字的 3.5 这类保留）。 */
function dropLinks(s: string): { text: string; removed: number } {
  let removed = 0;
  let out = s.replace(URL_RE, () => { removed += 1; return ""; });
  out = out.replace(WIN_PATH_RE, () => { removed += 1; return ""; });
  let kept = "";
  let last = 0;
  const re = new RegExp(FILE_TOKEN_RE.source, "g");
  let m: RegExpExecArray | null;
  while ((m = re.exec(out))) {
    const token = m[0];
    if (!/[A-Za-z]/.test(token)) continue;
    kept += out.slice(last, m.index);
    last = m.index + token.length;
    removed += 1;
  }
  if (last) kept += out.slice(last);
  if (last) out = kept;
  return { text: out, removed };
}

/** 删完英文后收拾多出来的空格、空括号、悬空标点。 */
function tidyRemoved(s: string): string {
  let out = s;
  out = out.replace(/(?<!\d)\.(?!\d)/g, "");
  out = out.replace(/["']/g, "");
  out = out.replace(/[\[\](){}<>/\\|_=+^`@#$%&*]/g, "");
  out = out.replace(/[,;:!?]/g, "");
  out = out.replace(/[ \t]{2,}/g, " ");
  out = out.replace(/[ \t]+(?=[，。！？；：、）)】》」』~～])/g, "");
  out = out.replace(/(?<=[（(【《「『，。！？；：、])[ \t]+/g, "");
  out = out.replace(/(?<=[\u4e00-\u9fff])[ \t]+(?=[\u4e00-\u9fff])/g, "");
  out = out.replace(/([，、；：])\s*(?=[，。！？；：、])/g, "");
  out = out.replace(/([，、；：]){2,}/g, "$1");
  for (let i = 0; i < 2; i += 1) out = out.replace(/([「『《【（])\s*([」』》】）])/g, "");
  out = out.replace(/[ \t]{2,}/g, " ").trim();
  return out;
}

/**
 * 去掉回复里的英文：整句英文（含英文独白）整句删掉，中文句子夹的英文单词删掉。
 * 返回 (清理后的文本, 删掉的英文片段数)；没有英文时原样返回、计数 0。
 */
export function stripEnglish(text: string): { text: string; removed: number } {
  const raw = String(text ?? "");
  if (!raw || !/[A-Za-z]/.test(raw)) return { text: raw, removed: 0 };
  const outLines: string[] = [];
  let removed = 0;
  for (const line of raw.split("\n")) {
    if (!/[A-Za-z]/.test(line)) {
      outLines.push(line);
      continue;
    }
    const pieces = line.split(SENTENCE_SPLIT_RE);
    const kept: string[] = [];
    for (const piece of pieces) {
      if (!piece) continue;
      const linked = dropLinks(piece);
      let p = linked.text;
      removed += linked.removed;
      const latin = countMatches(LATIN_CHAR_RE, p);
      if (latin === 0) {
        if (linked.removed) {
          p = tidyRemoved(p);
          if (p) kept.push(p);
        } else {
          kept.push(piece);
        }
        continue;
      }
      const cjk = countMatches(CJK_CHAR_RE, p);
      const enWords = countMatches(EN_WORD_RE, p);
      if (cjk === 0 || (latin >= 2 * cjk && (enWords >= 4 || latin >= 24))) {
        removed += 1;
        continue;
      }
      const before = p;
      p = p.replace(EN_WORD_RE, () => { removed += 1; return ""; });
      if (p !== before) p = tidyRemoved(p);
      if (p && (/[\u4e00-\u9fff]/.test(p) || /\d/.test(p))) kept.push(p);
    }
    const newLine = kept.join("").trim();
    if (newLine) outLines.push(newLine);
  }
  if (!removed) return { text: raw, removed: 0 };
  const cleaned = outLines.join("\n").replace(/\n{3,}/g, "\n\n").trim();
  return { text: cleaned, removed };
}

export type EnglishGuard = { enabled: boolean; allowed: boolean; removed: number; text: string };

/** no_english 的落地：开了且用户这轮没明确要英文，就把回复里的英文删掉（删光给兜底句）。 */
export function applyNoEnglish(policy: VoicePolicy, text: string, userText = ""): EnglishGuard {
  if (!policy.no_english) return { enabled: false, allowed: true, removed: 0, text };
  if (wantsEnglish(userText)) return { enabled: true, allowed: true, removed: 0, text };
  const en = stripEnglish(text);
  let out = en.text;
  if (!out.trim()) out = ENGLISH_EMPTY_FALLBACK;
  return { enabled: true, allowed: false, removed: en.removed, text: out };
}
