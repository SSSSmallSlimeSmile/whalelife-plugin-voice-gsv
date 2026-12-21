/*! WhaleLife 子插件「翻唱」（id: voice-gsv/hub，装在 plugins/voice-gsv/sub/hub/）。
 *
 * 把 AstrBot 的三合一插件 astrbot_plugin_voice_hub（v0.3.0）搬到 WhaleLife，作为「嗓子 · GSV」的子插件：
 *   1. 嗓子设置面板：参考音/参考文本/语种/语速/采样步数 + 合成参数 + 试听 + 参考音试听；
 *      写回嗓子（父插件）的 data/config.json（写前备份）并同步引擎默认参考音 /change_refer。
 *   2. 运行设备切换：CPU / GPU（Vulkan）→ 改写嗓子配置里 gsv.args 的 --device / --threads → 停旧引擎 →
 *      叫父插件拉起新引擎 → 等 /health ready → /change_refer。
 *   3. 翻唱（cover.ts）：cover_list_songs / cover_voices / cover_song / cover_song_chinese / song_download。
 *      曲库没有这首歌（或只有纯音乐/伴奏）时：先搜哔哩哔哩（yt-dlp 提取音频）→ 再搜 GD 音乐台下载，
 *      统一存到下载目录、过滤纯音乐/伴奏/无人声（标题关键词 + Whisper 歌词检测），确认有人声后直接翻唱。
 *   4. 语音标记清洗（clean.ts）：去 [[voice:...]]/<voice:...> 假标记、括号动作描写、结尾引导接话的反问钩子，
 *      并按语音规则（长度上限 / 每 N 条 / 概率 / 中文翻唱占用嗓子）判断这一条要不要发语音。
 *      宿主没有发送前改写回复的钩子，所以这里提供函数 + API（/api/clean）+ 工具（voice_clean）。
 *
 * 路由统一挂在 /plugins/voice-gsv/hub/ 下（子插件路由前缀必须带完整 ID）。
 */
import type { Context } from "../../../../core/context.ts";
import { existsSync, readdirSync, realpathSync, statSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { join, resolve, sep } from "node:path";
import {
  COVER_DEFAULTS, HERE, OWN_DATA, PANEL_DEFAULTS, PARENT_CONFIG_FILE, POLICY_DEFAULTS,
  allowDirs, ensureOwnData, gsvEndpoint, normalizeDeviceValue, normalizePanelParams,
  normalizePolicy, readOwn, readParentConfig, saveParentConfig, writeOwn,
} from "./config.ts";
import type { OwnConfig } from "./config.ts";
import { busyByOther, cleanReply, describePolicy, evaluatePolicy } from "./clean.ts";
import { CoverService, resolveCover } from "./cover.ts";
import { deviceInfo, engineSnapshot, getLastSwitch, isReady, spawnEngineDirect, switchDevice } from "./device.ts";
import { renderSettingsHtml } from "./ui.ts";

const BASE = "/plugins/voice-gsv/hub";
const VERSION = "0.3.0";
const LANGS = new Set(["auto", "zh", "en", "ja", "ko", "yue"]);

type Job = {
  id: string;
  mode: "cover" | "zh";
  song: string;
  startedAt: number;
  finishedAt: number;
  status: "running" | "done" | "error";
  ok: boolean;
  message: string;
  voicePath: string;
  log: string[];
};

function msgOf(error: any): string {
  return String(error?.message ?? error);
}

/** 带 HTTP 状态码的业务错误。 */
function bad(message: string, status = 400): Error {
  const error: any = new Error(message);
  error.status = status;
  return error;
}

function replyJson(res: any, code: number, body: any): void {
  if (res.writableEnded) return;
  res.writeHead(code, { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" });
  res.end(JSON.stringify(body));
}

/** 读 JSON 请求体（上限 2 MB，超了直接拒绝）。 */
function readJsonBody(req: any): Promise<any> {
  return new Promise((done) => {
    const declared = Number(req?.headers?.["content-length"] ?? 0);
    if (declared > 2 * 1024 * 1024) {
      done({});
      return;
    }
    let raw = "";
    let size = 0;
    let finished = false;
    const finish = (value: any) => {
      if (finished) return;
      finished = true;
      done(value);
    };
    req.on("data", (chunk: any) => {
      size += chunk?.length ?? 0;
      if (size > 2 * 1024 * 1024) {
        finish({});
        return;
      }
      raw += chunk;
    });
    req.on("end", () => {
      try {
        const value = raw ? JSON.parse(raw) : {};
        finish(value && typeof value === "object" ? value : {});
      } catch {
        finish({});
      }
    });
    req.on("error", () => finish({}));
  });
}

function clampNum(value: any, lo: number, hi: number, name: string): number {
  const n = Number(value);
  if (!Number.isFinite(n)) throw bad(`${name} 不是有效数字：${value}`);
  if (n < lo || n > hi) throw bad(`${name} 超出范围 ${lo}–${hi}：${n}`);
  return Math.round(n * 1000) / 1000;
}

function clampInt(value: any, lo: number, hi: number, name: string): number {
  const n = Number(value);
  if (!Number.isFinite(n)) throw bad(`${name} 不是有效数字：${value}`);
  if (Math.abs(n - Math.round(n)) > 1e-6) throw bad(`${name} 需要是整数：${value}`);
  const i = Math.round(n);
  if (i < lo || i > hi) throw bad(`${name} 超出范围 ${lo}–${hi}：${i}`);
  return i;
}

function pickLang(value: any, fallback: string): string {
  const v = String(value ?? "").trim();
  return LANGS.has(v) ? v : fallback;
}

export function apply(ctx: Context): void {
  try {
    ensureOwnData();
  } catch {
    /* 数据目录建不了时后面各自会报错 */
  }

  // ── 翻唱服务 + 嗓子引擎钩子 ──────────────────────────────
  const toneService = (): any => {
    try {
      return (ctx as any).get?.("voice.tone", false) || null;
    } catch {
      return null;
    }
  };

  const engineHealthy = async (): Promise<boolean> => {
    try {
      const snap = await engineSnapshot(readParentConfig());
      return Boolean(snap.online);
    } catch {
      return false;
    }
  };

  /** 确保嗓子引擎在跑：先让父插件按需拉起；父插件没拉（例如闲置停用关了）就直接按配置 spawn。 */
  const ensureEngine = async (): Promise<{ ok: boolean; reason?: string }> => {
    const tone = toneService();
    if (tone && typeof tone.ensureEngine === "function") {
      try {
        const r = await tone.ensureEngine();
        if (r && r.ok) return { ok: true };
        const parent = readParentConfig();
        const snap = await engineSnapshot(parent);
        if (snap.online) return { ok: true };
        const sp = spawnEngineDirect(parent);
        return sp.ok ? { ok: true } : { ok: false, reason: sp.reason || r?.reason || "嗓子引擎没拉起来" };
      } catch (error: any) {
        // 父插件入口抛错时也走兜底
        try {
          const parent = readParentConfig();
          const snap = await engineSnapshot(parent);
          if (snap.online) return { ok: true };
          const sp = spawnEngineDirect(parent);
          return sp.ok ? { ok: true } : { ok: false, reason: sp.reason || msgOf(error) };
        } catch (error2: any) {
          return { ok: false, reason: msgOf(error2) };
        }
      }
    }
    try {
      const parent = readParentConfig();
      const snap = await engineSnapshot(parent);
      if (snap.online) return { ok: true };
      const sp = spawnEngineDirect(parent);
      return sp.ok ? { ok: true } : { ok: false, reason: sp.reason || "嗓子引擎没拉起来" };
    } catch (error: any) {
      return { ok: false, reason: msgOf(error) };
    }
  };

  let job: Job | null = null;
  let switching = false;

  const pushJobLog = (line: string) => {
    if (!job || job.status !== "running") return;
    job.log.push(String(line).slice(0, 300));
    if (job.log.length > 60) job.log.splice(0, job.log.length - 60);
  };

  const cover = new CoverService(ctx as any, {
    ensureEngine,
    engineHealthy,
    log: (message: string) => {
      ctx.logger?.info?.(message);
      pushJobLog(message);
    },
  });

  const publicJob = () => {
    if (!job) return null;
    return { ...job, log: job.log.slice(-10) };
  };

  // ── 状态汇总 ──────────────────────────────────────────────
  type RefRow = { path: string; name: string; size: number; mtime: number };

  const scanRefs = (roots: string[], max = 300): RefRow[] => {
    const out: RefRow[] = [];
    const seen = new Set<string>();
    const walk = (dir: string, depth: number) => {
      if (depth > 3 || out.length >= max * 3) return;
      let ents: any[] = [];
      try {
        ents = readdirSync(dir, { withFileTypes: true });
      } catch {
        return;
      }
      for (const ent of ents) {
        const p = join(dir, String(ent.name));
        if (ent.isDirectory()) {
          walk(p, depth + 1);
        } else if (/\.wav$/i.test(String(ent.name))) {
          const key = p.toLowerCase();
          if (seen.has(key)) continue;
          seen.add(key);
          try {
            const st = statSync(p);
            out.push({ path: p, name: String(ent.name), size: st.size, mtime: Math.floor(st.mtimeMs / 1000) });
          } catch {
            /* 读不到就跳过 */
          }
        }
      }
    };
    for (const root of roots) if (root) walk(root, 0);
    out.sort((a, b) => b.mtime - a.mtime);
    return out.slice(0, max);
  };

  const pushRefer = async (base: string, parent: any): Promise<{ ok: boolean; message: string }> => {
    const ref = String(parent?.ref_audio || "").trim();
    const prompt = String(parent?.prompt_text || "");
    if (!ref || !prompt.trim()) return { ok: false, message: "配置里没有参考音或参考文本" };
    try {
      const r = await fetch(`${base}/change_refer`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          refer_wav_path: ref,
          prompt_text: prompt,
          prompt_lang: String(parent?.prompt_lang || "zh") || "zh",
        }),
        signal: AbortSignal.timeout(15_000),
      });
      if (!r.ok) {
        const detail = (await r.text().catch(() => "")).slice(0, 160);
        return { ok: false, message: `引擎返回 ${r.status}${detail ? "：" + detail : ""}` };
      }
      return { ok: true, message: "引擎默认参考音已同步" };
    } catch (error: any) {
      return { ok: false, message: `连不上引擎：${msgOf(error)}` };
    }
  };

  const buildState = async (): Promise<any> => {
    const own = await readOwn(ctx);
    let parent: any = null;
    let parentError = "";
    try {
      parent = readParentConfig();
    } catch (error: any) {
      parent = null;
      parentError = msgOf(error);
    }
    const pc = parent || {};
    const snap = parent
      ? await engineSnapshot(pc)
      : { url: "", host: "", port: 0, online: false, health: null, sidecarPort: 0, sidecarOnline: false };
    const dev = deviceInfo(own, pc, Boolean(snap.online));
    let refsDir = "";
    try {
      refsDir = resolveCover(own, pc).refsDir;
    } catch {
      refsDir = "";
    }
    const refs = scanRefs([...allowDirs(pc), refsDir]);
    const voices = (Array.isArray(pc.voices) ? pc.voices : [])
      .filter((v: any) => v && typeof v === "object")
      .map((v: any) => ({
        name: String(v.name || ""),
        tone: String(v.tone || ""),
        ref_audio: String(v.ref_audio || ""),
        prompt_text: String(v.prompt_text || ""),
        prompt_lang: String(v.prompt_lang || "zh"),
      }));
    const panel = {
      ref_audio: String(pc.ref_audio || ""),
      prompt_text: String(pc.prompt_text || ""),
      prompt_lang: String(pc.prompt_lang || "zh"),
      text_lang: String(pc.text_lang || "zh"),
      speed: Number.isFinite(Number(pc.speed)) && Number(pc.speed) > 0 ? Number(pc.speed) : 1.1,
      sample_steps: Number.isFinite(Number(pc.sample_steps)) && Number(pc.sample_steps) > 0 ? Math.round(Number(pc.sample_steps)) : 16,
      voice_name: String(pc.voice_name || ""),
    };
    const marked = voices.map((v: any) => ({
      ...v,
      active: v.name === panel.voice_name || (!!panel.ref_audio && v.ref_audio === panel.ref_audio && v.prompt_text === panel.prompt_text),
    }));
    let coverInfo: any = null;
    let coverError = "";
    try {
      coverInfo = await cover.panelInfo();
    } catch (error: any) {
      coverError = msgOf(error);
    }
    return {
      version: VERSION,
      api: BASE,
      engine: {
        url: snap.url,
        host: snap.host,
        port: snap.port,
        online: Boolean(snap.online),
        ready: isReady(snap.health),
        health: snap.health,
        sidecar_online: Boolean(snap.sidecarOnline) || (snap.health as any)?.sidecar === true,
        sidecar_port: snap.sidecarPort,
        tone_service: Boolean(toneService()),
      },
      device: { ...dev, last_switch: getLastSwitch() },
      panel,
      params: own.panel_params,
      voices: marked,
      refs,
      refs_dir: refsDir,
      policy: own.voice_policy,
      policy_text: describePolicy(own.voice_policy),
      busy_other: busyByOther(),
      cover: { ...(coverInfo || {}), error: coverError || (coverInfo ? "" : "翻唱状态不可用") },
      job: publicJob(),
      switching,
      parent_config: { exists: Boolean(parent), path: PARENT_CONFIG_FILE, error: parentError },
      paths: { own_data: OWN_DATA, parent_config: PARENT_CONFIG_FILE, scripts: join(HERE, "scripts"), views: join(HERE, "views") },
      defaults: { policy: POLICY_DEFAULTS, panel: PANEL_DEFAULTS, cover: COVER_DEFAULTS },
    };
  };

  // ── 页面 ──────────────────────────────────────────────────
  const pageHandler = async (_req: any, res: any) => {
    let state: any = null;
    let error = "";
    try {
      state = await buildState();
    } catch (e: any) {
      error = `状态读取失败：${msgOf(e)}`;
    }
    res.writeHead(200, { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" });
    res.end(renderSettingsHtml(state || { version: VERSION, api: BASE }, error));
  };
  ctx.web.page(`${BASE}/settings`, pageHandler, { title: "翻唱", navigation: true });
  ctx.web.page(`${BASE}/`, pageHandler);

  // ── API ──────────────────────────────────────────────────
  ctx.web.api(`${BASE}/api/state`, async (_req: any, res: any) => {
    try {
      return replyJson(res, 200, { ok: true, data: await buildState() });
    } catch (error: any) {
      return replyJson(res, 500, { ok: false, error: `读取状态失败：${msgOf(error)}` });
    }
  });

  // 保存嗓子面板设置：参考音/参考文本/语种/语速/采样步数 → 父插件配置（写前备份）+ /change_refer；合成参数 → 本子插件。
  ctx.web.api(`${BASE}/api/save`, async (req: any, res: any) => {
    try {
      const body = await readJsonBody(req);
      const own: OwnConfig = await readOwn(ctx);
      const paramsIn = body?.params && typeof body.params === "object" ? body.params : {};
      if (body?.params && typeof body.params !== "object") throw bad("params 格式不对");
      own.panel_params = normalizePanelParams({ ...own.panel_params, ...paramsIn }, own.panel_params);
      await writeOwn(ctx, own);

      const pin = body?.panel && typeof body.panel === "object" ? body.panel : {};
      const keys = ["ref_audio", "prompt_text", "prompt_lang", "text_lang", "speed", "sample_steps"];
      const hasPanel = keys.some((k) => pin[k] !== undefined);
      let parentSaved: { backup: string; file: string } | null = null;
      let refer: { ok: boolean; message: string } | null = null;
      if (hasPanel) {
        const parent = readParentConfig();
        const refAudio = pin.ref_audio !== undefined ? String(pin.ref_audio ?? "").trim() : String(parent.ref_audio || "").trim();
        if (!refAudio) throw bad("参考音频不能为空");
        if (!existsSync(refAudio)) throw bad(`参考音频不存在：${refAudio}`);
        const promptText = pin.prompt_text !== undefined ? String(pin.prompt_text ?? "") : String(parent.prompt_text || "");
        if (!promptText.trim()) throw bad("参考文本不能为空");
        const promptLang = pin.prompt_lang !== undefined ? pickLang(pin.prompt_lang, "zh") : String(parent.prompt_lang || "zh");
        const textLang = pin.text_lang !== undefined ? pickLang(pin.text_lang, "zh") : String(parent.text_lang || "zh");
        const speed = pin.speed !== undefined ? clampNum(pin.speed, 0.25, 4, "语速") : (Number(parent.speed) || 1.1);
        const steps = pin.sample_steps !== undefined ? clampInt(pin.sample_steps, 1, 64, "采样步数") : (Math.round(Number(parent.sample_steps)) || 16);
        parent.ref_audio = refAudio;
        parent.prompt_text = promptText;
        parent.prompt_lang = promptLang;
        parent.text_lang = textLang;
        parent.speed = speed;
        parent.sample_steps = steps;
        const voiceName = String(parent.voice_name || "");
        if (Array.isArray(parent.voices)) {
          for (const v of parent.voices) {
            if (v && typeof v === "object" && v.name === voiceName) {
              v.ref_audio = refAudio;
              v.prompt_text = promptText;
              v.prompt_lang = promptLang;
            }
          }
        }
        parentSaved = saveParentConfig(parent);
        refer = await pushRefer(gsvEndpoint(parent).base, parent);
      }
      ctx.logger?.info?.(`[voice-hub] 面板保存：params=${Object.keys(paramsIn).join(",") || "-"} panel=${hasPanel ? keys.filter((k) => pin[k] !== undefined).join(",") : "-"}${parentSaved?.backup ? ` 备份=${parentSaved.backup}` : ""}`);
      return replyJson(res, 200, {
        ok: true,
        data: { parent: parentSaved, refer, state: await buildState() },
      });
    } catch (error: any) {
      return replyJson(res, Number(error?.status) || 400, { ok: false, error: msgOf(error) });
    }
  });

  // 合成试听：直接打本地引擎 /tts（参考音/语种/语速/步数取嗓子配置，其余合成参数取本子插件）。
  ctx.web.api(`${BASE}/api/test`, async (req: any, res: any) => {
    try {
      const body = await readJsonBody(req);
      const text = String(body?.text ?? "").trim().slice(0, 300);
      if (!text) throw bad("试听文本不能为空");
      if (cover.busy) throw bad("翻唱正在占用嗓子，等它结束再试听", 409);
      const own = await readOwn(ctx);
      const parent = readParentConfig();
      const refAudio = String(parent.ref_audio || "").trim();
      if (!refAudio) throw bad("嗓子配置里没填参考音频");
      if (!String(parent.prompt_text || "").trim()) throw bad("嗓子配置里没填参考文本");
      const ep = gsvEndpoint(parent);
      const ensured = await ensureEngine();
      if (!ensured.ok) throw bad(`嗓子引擎起不来：${ensured.reason || "未知原因"}`, 503);
      const p = own.panel_params;
      const payload: Record<string, unknown> = {
        text,
        text_lang: pickLang(parent.text_lang, "zh"),
        text_split_method: p.text_split_method,
        media_type: "wav",
        stream: false,
        speed_factor: Number(parent.speed) || 1.1,
        sample_steps: Math.round(Number(parent.sample_steps)) || 16,
        seed: p.seed,
        ref_audio_path: refAudio,
        prompt_text: String(parent.prompt_text || ""),
        prompt_lang: pickLang(parent.prompt_lang, "zh"),
        temperature: p.temperature,
        top_k: p.top_k,
        top_p: p.top_p,
        cfg_rate: p.cfg_rate,
        repetition_penalty: p.repetition_penalty,
        fragment_interval: p.fragment_interval,
      };
      const started = Date.now();
      let r: Response;
      try {
        r = await fetch(`${ep.base}/tts`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(payload),
          signal: AbortSignal.timeout(180_000),
        });
      } catch (error: any) {
        throw bad(`连不上嗓子引擎（${ep.base}）：${msgOf(error)}`, 502);
      }
      const buf = Buffer.from(await r.arrayBuffer());
      if (!r.ok) {
        return replyJson(res, 502, { ok: false, error: `引擎返回 HTTP ${r.status}：${buf.toString("utf8").slice(0, 300)}` });
      }
      if (buf.length < 500) {
        return replyJson(res, 502, { ok: false, error: `引擎返回的音频太小（${buf.length} 字节），可能没合成出来` });
      }
      return replyJson(res, 200, {
        ok: true,
        data: { audio: "data:audio/wav;base64," + buf.toString("base64"), bytes: buf.length, ms: Date.now() - started },
      });
    } catch (error: any) {
      return replyJson(res, Number(error?.status) || 500, { ok: false, error: `试听失败：${msgOf(error)}` });
    }
  });

  // 试听参考音：<audio src> 走 GET，单独挂 page（不传 entry 就不进导航）。只允许 refs 目录内的 wav。
  ctx.web.page(`${BASE}/api/ref-audio`, async (req: any, res: any) => {
    try {
      const url = new URL(req.url || "/", "http://local");
      const raw = String(url.searchParams.get("path") || "").trim();
      if (!raw) return replyJson(res, 400, { ok: false, error: "缺少参考音频路径" });
      const own = await readOwn(ctx);
      let parent: any = {};
      try {
        parent = readParentConfig();
      } catch {
        parent = {};
      }
      const roots: string[] = [];
      for (const d of [...allowDirs(parent), resolveCover(own, parent).refsDir]) {
        if (!d) continue;
        try {
          roots.push(realpathSync(d).toLowerCase());
        } catch {
          roots.push(resolve(d).toLowerCase());
        }
      }
      let target: string;
      try {
        target = realpathSync(raw);
      } catch {
        return replyJson(res, 404, { ok: false, error: `文件不存在：${raw}` });
      }
      const low = target.toLowerCase();
      const inside = roots.some((root) => {
        const pre = root.endsWith(sep) ? root : root + sep;
        return low === root || low.startsWith(pre);
      });
      if (!inside || !/\.wav$/i.test(target)) {
        return replyJson(res, 403, { ok: false, error: "只能试听 refs 目录（--allow-path）里的 WAV 参考音" });
      }
      const st = statSync(target);
      if (st.size > 25 * 1024 * 1024) return replyJson(res, 413, { ok: false, error: "参考音太大（超过 25 MB），不在页面里试听" });
      const data = await readFile(target);
      res.writeHead(200, {
        "Content-Type": "audio/wav",
        "Content-Length": String(data.length),
        "Cache-Control": "no-store",
        "Accept-Ranges": "none",
      });
      res.end(data);
    } catch (error: any) {
      return replyJson(res, 500, { ok: false, error: `参考音试听失败：${msgOf(error)}` });
    }
  });

  // 切换运行设备（CPU / GPU）：写配置 → 停旧引擎 → 拉起新引擎 → 等 ready → /change_refer。
  ctx.web.api(`${BASE}/api/device`, async (req: any, res: any) => {
    try {
      const body = await readJsonBody(req);
      const target = normalizeDeviceValue(body?.device);
      if (!target) throw bad("device 只能是 cpu 或 gpu（或 gpu:0 这样指定 Vulkan 设备号）");
      if (switching) throw bad("正在切换设备，请稍候", 409);
      if (cover.busy) throw bad("翻唱正在占用嗓子，等它结束再切换设备", 409);
      switching = true;
      try {
        const r: any = await switchDevice(target, ctx, {
          ensureEngine,
          log: (message: string) => ctx.logger?.info?.(message),
        });
        // 不把父配置（可能含云 key）透给前端
        const { state: _drop, ...rest } = r;
        const state = await buildState();
        if (r.ok) return replyJson(res, 200, { ok: true, ...rest, data: state });
        return replyJson(res, 502, { ok: false, error: r.error || "切换设备失败", message: r.message || r.error || "切换设备失败", data: state });
      } finally {
        switching = false;
      }
    } catch (error: any) {
      return replyJson(res, Number(error?.status) || 500, { ok: false, error: msgOf(error) });
    }
  });

  // 保存语音规则。
  ctx.web.api(`${BASE}/api/policy`, async (req: any, res: any) => {
    try {
      const body = await readJsonBody(req);
      const inc = body?.policy && typeof body.policy === "object" ? body.policy : body || {};
      const own = await readOwn(ctx);
      own.voice_policy = normalizePolicy({ ...own.voice_policy, ...inc }, own.voice_policy);
      await writeOwn(ctx, own);
      return replyJson(res, 200, {
        ok: true,
        data: { policy: own.voice_policy, policy_text: describePolicy(own.voice_policy), busy_other: busyByOther() },
      });
    } catch (error: any) {
      return replyJson(res, Number(error?.status) || 500, { ok: false, error: `保存语音规则失败：${msgOf(error)}` });
    }
  });

  // 清洗回复文本 + 判断这次发不发语音。
  ctx.web.api(`${BASE}/api/clean`, async (req: any, res: any) => {
    try {
      const body = await readJsonBody(req);
      const raw = String(body?.text ?? "");
      const cleaned = cleanReply(raw);
      const own = await readOwn(ctx);
      const countIn = Math.trunc(Number(body?.count ?? 1));
      const count = Number.isFinite(countIn) && countIn >= 1 ? countIn : 1;
      const rollIn = Number(body?.roll);
      const roll = body?.roll !== undefined && body?.roll !== null && body?.roll !== "" && Number.isFinite(rollIn)
        ? Math.max(0, Math.min(99.999, rollIn))
        : Math.random() * 100;
      const verdict = evaluatePolicy(own.voice_policy, cleaned.text, count, { roll });
      return replyJson(res, 200, {
        ok: true,
        data: {
          raw,
          text: cleaned.text,
          removed: cleaned.removed,
          verdict: { send_voice: verdict.sendVoice, reason: verdict.reason },
          roll,
          count,
          policy_text: describePolicy(own.voice_policy),
          busy_other: busyByOther(),
        },
      });
    } catch (error: any) {
      return replyJson(res, 500, { ok: false, error: `清洗失败：${msgOf(error)}` });
    }
  });

  // ── 翻唱面板 API ──────────────────────────────────────────
  ctx.web.api(`${BASE}/api/cover/list`, async (req: any, res: any) => {
    try {
      const body = await readJsonBody(req);
      const text = await cover.listSongs(body);
      return replyJson(res, 200, { ok: true, text });
    } catch (error: any) {
      return replyJson(res, 500, { ok: false, error: msgOf(error) });
    }
  });

  ctx.web.api(`${BASE}/api/cover/voices`, async (_req: any, res: any) => {
    try {
      const text = await cover.voicesText();
      return replyJson(res, 200, { ok: true, text });
    } catch (error: any) {
      return replyJson(res, 500, { ok: false, error: msgOf(error) });
    }
  });

  ctx.web.api(`${BASE}/api/cover/download`, async (req: any, res: any) => {
    try {
      const body = await readJsonBody(req);
      if (!String(body?.song ?? "").trim()) throw bad("要下载哪首歌？请填歌名");
      if (cover.busy) throw bad("有翻唱/下载任务正在进行，等它结束再来", 409);
      const text = await cover.download(body);
      return replyJson(res, 200, { ok: true, text });
    } catch (error: any) {
      return replyJson(res, Number(error?.status) || 500, { ok: false, error: msgOf(error) });
    }
  });

  // 开始翻唱：后台跑（不跟随 HTTP 请求的生命周期），前端轮询 /api/cover/job。
  ctx.web.api(`${BASE}/api/cover/sing`, async (req: any, res: any) => {
    try {
      const body = await readJsonBody(req);
      const song = String(body?.song ?? "").trim();
      if (!song) throw bad("要唱哪首歌？请填歌名");
      if (job && job.status === "running") throw bad("上一首还在翻唱，等它结束再来", 409);
      if (switching) throw bad("正在切换设备，稍后再翻唱", 409);
      const mode: "cover" | "zh" = String(body?.mode || "cover") === "zh" ? "zh" : "cover";
      const args: any = { song, voice: body?.voice, pitch: body?.pitch };
      if (mode === "zh") {
        args.polish = body?.polish;
        args.lyrics = body?.lyrics;
      } else {
        args.steps = body?.steps;
      }
      const current: Job = {
        id: Date.now().toString(36),
        mode,
        song,
        startedAt: Date.now(),
        finishedAt: 0,
        status: "running",
        ok: false,
        message: "",
        voicePath: "",
        log: [],
      };
      job = current;
      void (async () => {
        try {
          const out = mode === "zh" ? await cover.coverChinese(args) : await cover.coverSong(args);
          current.message = out;
          const m = /\[\[voice:([^\]\r\n]+)\]\]/.exec(out);
          current.ok = Boolean(m);
          current.status = m ? "done" : "error";
          if (m) current.voicePath = m[1].trim();
        } catch (error: any) {
          current.ok = false;
          current.status = "error";
          current.message = `错误：${msgOf(error)}`;
        } finally {
          current.finishedAt = Date.now();
        }
      })();
      return replyJson(res, 200, { ok: true, data: { job: publicJob() } });
    } catch (error: any) {
      return replyJson(res, Number(error?.status) || 500, { ok: false, error: msgOf(error) });
    }
  });

  ctx.web.api(`${BASE}/api/cover/job`, async (_req: any, res: any) => {
    try {
      let info: any = null;
      try {
        info = await cover.panelInfo();
      } catch {
        info = null;
      }
      return replyJson(res, 200, { ok: true, data: { job: publicJob(), cover: info } });
    } catch (error: any) {
      return replyJson(res, 500, { ok: false, error: msgOf(error) });
    }
  });

  ctx.web.api(`${BASE}/api/cover/cancel`, async (_req: any, res: any) => {
    try {
      let note = "当前没有在跑的翻唱任务";
      if (cover.busy) {
        if (job && job.status === "running") job.log.push("收到取消请求，正在中止子进程…");
        cover.killCurrent();
        note = "已请求中止当前翻唱/下载的子进程，稍等状态更新";
      }
      return replyJson(res, 200, { ok: true, data: { job: publicJob(), note } });
    } catch (error: any) {
      return replyJson(res, 500, { ok: false, error: msgOf(error) });
    }
  });

  // ── 工具 ──────────────────────────────────────────────────
  const safe = <A, S>(fn: (args: A, session: S) => Promise<unknown> | unknown) =>
    async (args: A, session: S) => {
      try {
        return await fn(args, session);
      } catch (error: any) {
        return `错误：${msgOf(error)}`;
      }
    };

  ctx.tools.register({
    name: "cover_list_songs",
    description: "列出「翻唱」曲库里能唱的歌曲（递归扫描 song_dirs 里的音频文件）。用户说想翻唱某首歌但不知道叫什么时先调这个；曲库里没有时也可以用 song_download 上网找。",
    schema: {
      type: "object",
      properties: {
        keyword: { type: "string", description: "可选关键词，按歌名过滤" },
        limit: { type: "integer", description: "最多返回多少条，默认 60" },
      },
    },
    danger: "safe",
    run: safe(async (args: any) => cover.listSongs(args)),
  });

  ctx.tools.register({
    name: "cover_voices",
    description: "列出「翻唱」可用的音色（默认 futiya_22s＝芙提雅；另有 anke=安可、futiya=芙提雅8秒版、yinse_15s=音色）。",
    schema: { type: "object", properties: {} },
    danger: "safe",
    run: safe(async () => cover.voicesText()),
  });

  ctx.tools.register({
    name: "cover_song",
    description:
      "翻唱一首歌：用 demucs 分离人声与伴奏，Seed-VC 把嗓音换成指定音色，再混回伴奏，返回成品的 [[voice:路径]] 标记；把那一行标记原样写进回复，页面上就会出现播放器。"
      + "耗时较长（30 秒片段约 40 秒，整首歌 3~5 分钟），一次只能唱一首，调用后耐心等结果、不要重复调用。"
      + "曲库里没有这首歌、或只有纯音乐/伴奏/没人声歌词的版本时，会自动先去哔哩哔哩搜索下载、再去 GD 音乐台搜索下载带人声歌词的版本（存到下载目录）然后直接翻唱；"
      + "若结果说没有可唱的版本，就告诉用户这首歌只找到纯音乐/伴奏、唱不了，请用户换一首有歌词的歌。",
    schema: {
      type: "object",
      properties: {
        song: { type: "string", description: "歌名或文件名（可以只写一部分，比如「牵丝戏」「宙船」）" },
        voice: { type: "string", description: "音色名，默认 futiya_22s（芙提雅）；可选 anke（安可）、futiya（芙提雅8秒版）、yinse_15s" },
        pitch: { type: "integer", description: "变调半音数，默认 0；男歌女唱可以试 +3~+5，女歌男唱 -3~-5" },
        steps: { type: "integer", description: "扩散步数，默认 30；越大越细但越慢（10~60）" },
      },
      required: ["song"],
    },
    danger: "ask",
    run: safe(async (args: any, session: any) => cover.coverSong(args, session?.signal)),
  });

  ctx.tools.register({
    name: "cover_song_chinese",
    description:
      "中文翻唱一首歌：识别原唱歌词后改用中文来唱——外语/日语/英语歌会按原意译成好唱的中文歌词（可轻度润色），中文歌可对原词做轻度润色；"
      + "保留原曲伴奏和旋律，用嗓子音色唱中文，返回成品的 [[voice:路径]] 标记和中文歌词；把标记原样写进回复，页面上就会出现播放器。"
      + "用户说「中文翻唱」「用中文唱」「翻成中文版」「中文版」时用这个工具（普通换音色翻唱用 cover_song）。"
      + "整首歌较慢（约 4~10 分钟），一次只能唱一首，调用后耐心等结果、不要重复调用。"
      + "曲库里没有这首歌、或只有纯音乐/伴奏/没人声歌词的版本时，会自动先去哔哩哔哩搜索下载、再去 GD 音乐台搜索下载带人声歌词的版本（存到下载目录）然后直接翻唱；"
      + "若结果说没有可唱的版本，就告诉用户只找到纯音乐/伴奏、唱不了，请用户换一首有歌词的歌。",
    schema: {
      type: "object",
      properties: {
        song: { type: "string", description: "歌名或文件名（可以只写一部分，比如「牵丝戏」「地上之星」）" },
        voice: { type: "string", description: "音色名，默认 futiya（芙提雅）；可选 anke（安可）" },
        pitch: { type: "integer", description: "整体升降调半音数，默认 0" },
        polish: { type: "boolean", description: "是否允许稍微润色中文歌词，默认 true；用户说「不要改词/忠实原意」时传 false" },
        lyrics: { type: "string", description: "可选：用户自己指定的中文歌词，每句用 | 或换行分隔，按顺序对应原曲各句" },
      },
      required: ["song"],
    },
    danger: "ask",
    run: safe(async (args: any, session: any) => cover.coverChinese(args, session?.signal)),
  });

  ctx.tools.register({
    name: "song_download",
    description:
      "用户点的歌不在本地曲库里时调用：上网搜索并把歌曲下载到下载目录（默认 D:\\mp3\\新增）。"
      + "优先搜哔哩哔哩（B 站视频，用 yt-dlp 提取音频），找不到再去 GD 音乐台（网易云/QQ/酷我/酷狗/咪咕，320k mp3），统一存成 mp3。"
      + "下载成功后返回保存路径；之后可用返回的歌名调 cover_song / cover_song_chinese 翻唱。"
      + "会过滤纯音乐、伴奏、无人声的版本（先看标题，再检测是否真有人声歌词），只下带歌词的版本；耗时 10~90 秒，一次下载一首，调用后等结果不要重复调。",
    schema: {
      type: "object",
      properties: {
        song: { type: "string", description: "歌名，可以带歌手，比如「牵丝戏 银临」「地上之星」" },
        source: { type: "string", description: "可选：auto（默认，B 站优先再 GD 音乐台）、gd、bili" },
      },
      required: ["song"],
    },
    danger: "ask",
    run: safe(async (args: any) => cover.download(args)),
  });

  ctx.tools.register({
    name: "voice_clean",
    description:
      "整理准备发出去的回复文本，并按嗓子的语音规则判断这一条该不该发语音："
      + "去掉 [[voice:...]]/<voice:...> 这类会被当成假标记的写法、去掉括号里的动作/神态描写、去掉结尾引导对方接话的反问钩子，再按语音规则（总开关 / 长度上限 / 每 N 条发 1 条 / 概率开关 / 中文翻唱是否占用嗓子）说明这次发不发语音。"
      + "返回里的「清洗后的正文」就是要发给用户看的文字。",
    schema: {
      type: "object",
      properties: {
        text: { type: "string", description: "要清洗的回复全文" },
        count: { type: "integer", description: "可选：这是本次会话的第几条回复，默认 1" },
        roll: { type: "number", description: "可选：概率掷点 0–100，不填则随机" },
      },
      required: ["text"],
    },
    danger: "safe",
    run: safe(async (args: any) => {
      const cleaned = cleanReply(String(args?.text ?? ""));
      const own = await readOwn(ctx);
      const countIn = Math.trunc(Number(args?.count ?? 1));
      const count = Number.isFinite(countIn) && countIn >= 1 ? countIn : 1;
      const rollIn = Number(args?.roll);
      const roll = Number.isFinite(rollIn) ? Math.max(0, Math.min(99.999, rollIn)) : Math.random() * 100;
      const verdict = evaluatePolicy(own.voice_policy, cleaned.text, count, { roll });
      const lines = [
        "清洗后的正文：",
        cleaned.text || "（空）",
        "",
        `去掉：语音标记 ${cleaned.removed.markers} 处 · 括号描写 ${cleaned.removed.stage} 处 · 结尾钩子 ${cleaned.removed.hooks} 句`,
        `语音规则（${describePolicy(own.voice_policy)}）：${verdict.sendVoice ? "这次可以发语音" : "这次只发文字"} —— ${verdict.reason}（第 ${count} 条，掷点 ${roll.toFixed(1)}）`,
      ];
      return lines.join("\n");
    }),
  });

  // ── 生命周期 ──────────────────────────────────────────────
  ctx.on("whalelife/shutdown", () => {
    try {
      cover.killCurrent();
    } catch {
      /* ignore */
    }
  });
  try {
    ctx.signal?.addEventListener("abort", () => {
      try {
        cover.killCurrent();
      } catch {
        /* ignore */
      }
    }, { once: true });
  } catch {
    /* ignore */
  }

  ctx.logger?.info?.(`[voice-hub] 翻唱已就绪（v${VERSION}）：页面 ${BASE}/settings`);
}
