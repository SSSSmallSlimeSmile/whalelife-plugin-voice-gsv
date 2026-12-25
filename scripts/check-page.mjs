/*
 * 设置页自检（不联网、不起宿主）：
 *   1) renderPage 产出的 <script> 块能通过语法检查（防止又把 TS 写法漏进浏览器 JS）
 *   2) saveAll 里读取的每个控件 id，页面 HTML 里都真的存在
 *   3) 拿页面默认值拼一份提交载荷，sanitize() 得全部收下（否则“保存成功但不生效”）
 *
 * 用法：node scripts/check-page.mjs
 */
import { sanitize, renderPage } from "../ui.ts";

const html = renderPage(
  { gsv: { args: [], host: "127.0.0.1", port: 9880 }, url: "http://127.0.0.1:9880", text_lang: "auto", prompt_lang: "zh", speed: 1.1, voices: [] },
  {},
  [],
);
const fail = [];

const scripts = [...html.matchAll(/<script[^>]*>([\s\S]*?)<\/script>/g)].map((m) => m[1]);
if (!scripts.length) fail.push("页面里没找到 <script> 块");
scripts.forEach((code, i) => {
  try {
    new Function(code);
  } catch (error) {
    fail.push(`第 ${i + 1} 个 <script> 语法错误：${error.message}`);
  }
});

const page = scripts.join("\n");
const saveAll = (page.match(/async function saveAll\(\)[\s\S]*?\n\}/) || [""])[0];
if (!saveAll) fail.push("页面里没找到 saveAll 函数");

// saveAll 正文里提交的控件（`字段: $("id").value` / `.checked`）
const sent = [...saveAll.matchAll(/([A-Za-z0-9_]+)\s*:\s*\$\("([A-Za-z0-9_]+)"\)\.(?:value|checked)/g)];
const ids = [...new Set(sent.map((m) => m[2]))];
const missing = ids.filter((id) => !new RegExp(`id="${id}"`).test(html));
if (missing.length) fail.push("saveAll 用到的控件在页面里不存在：" + missing.join("、"));

// 取页面默认值做样例，按控件类型给（checkbox → true / select → 选中项 / input → value）
function sampleFor(id) {
  if (new RegExp(`<input[^>]*id="${id}"[^>]*type="checkbox"[^>]*checked`).test(html)) return true;
  const sel = html.match(new RegExp(`<select[^>]*id="${id}"[\\s\\S]*?</select>`));
  if (sel) {
    const o = sel[0].match(/<option[^>]*value="([^"]*)"[^>]*selected/) || sel[0].match(/<option[^>]*value="([^"]*)"/);
    return o ? o[1] : "";
  }
  const v = html.match(new RegExp(`id="${id}"[^>]*value="([^"]*)"`));
  return v ? v[1] : "";
}
const row = Object.fromEntries(ids.map((id) => [id, sampleFor(id)]));
const { top, gsv } = sanitize(row);
const known = new Set([...Object.keys(top), ...Object.keys(gsv)]);
// vp_* 六个控件收进 top.voice_policy（嵌套一组），单独算认了。
const isVp = (k) => k.startsWith("vp_") && top.voice_policy && typeof top.voice_policy === "object";
const unrecognized = [...new Set(sent.map((m) => m[1]))].filter((k) => !known.has(k) && !isVp(k));
const vpIds = [...new Set(Object.keys(row).filter((id) => id.startsWith("vp_")))];
const vpGot = top.voice_policy && typeof top.voice_policy === "object" ? Object.keys(top.voice_policy).length : 0;
if (vpIds.length && vpGot < vpIds.length) {
  fail.push(`vp_* 控件没被 sanitize 收进 voice_policy（页面 ${vpIds.length} 个，sanitize 只收下 ${vpGot} 个）`);
}
if (unrecognized.length) fail.push("提交了但 sanitize 不认的字段：" + unrecognized.join("、"));
// 关键几项必须真带上（有值就算收下）
for (const key of ["speed", "max_chars", "out_keep_days", "out_max_files"]) {
  if (key in row && !(key in top)) fail.push(`字段 ${key} 的默认值没被 sanitize 收下：${JSON.stringify(row[key])}`);
}

if (fail.length) {
  console.error("设置页自检没通过：");
  for (const one of fail) console.error("  - " + one);
  process.exit(1);
}
console.log(
  `设置页自检通过：script ${scripts.length} 块语法 OK，saveAll 控件 ${ids.length} 个都在页面上，提交字段 ${sent.length} 个 sanitize 全认（speed=${top.speed} max_chars=${top.max_chars} 保留天数=${top.out_keep_days} 上限=${top.out_max_files}）`,
);
