/*! 语音标记清洗与语音规则：从 AstrBot 的 voice_clean 插件移植（规则原样保留）。
 *
 * AstrBot 是在发送前钩子里直接改回复文本；WhaleLife 插件接口没有发送前改写回复的钩子，
 * 所以这里把规则做成可调用的函数：面板「语音清洗测试」、HTTP 接口 /api/clean、
 * 以及给模型用的工具 voice_clean_text 都走同一套规则。
 */
import { readFileSync } from "node:fs";
import { BUSY_FILE } from "./config.ts";
import type { VoicePolicy } from "./config.ts";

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

/** 嗓子被中文翻唱等其他任务占着时返回原因（读 cover_zh.py 写的 gsv_busy.json）。 */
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
  const owner = info?.owner === "song_cover" ? "中文翻唱" : String(info?.owner || "其他任务");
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
  if (!policy.enabled) return "语音规则：关（每条回复都发语音）";
  return `语音规则：超 ${policy.max_chars} 字不发语音`
    + (policy.length_guard ? "" : "（长度开关关）")
    + ` · 每 ${policy.every_n} 条发 1 条`
    + (policy.prob_enabled ? ` · 概率开关 ${policy.prob_percent}%` : " · 概率开关关");
}
