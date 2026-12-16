/**
 * 音色训练：数据集检查 → LoRA 训练 → 合并 → 导出 GGUF → 注册音色。
 *
 * 不重写预处理：直接用 GPT-SoVITS 已经准备好的 logs/<数据集>
 * （2-name2text.txt / 3-bert / 4-cnhubert / 6-name2semantic.tsv 齐了才算）。
 * 插件只借它的训练脚本和 gsv.cpp 的导出器，一条龙跑到底；
 * 每一步的原始输出都落到 data/train/logs/<id>.log，页面读尾部显示。
 */
import { spawn, execFile } from "node:child_process";
import { existsSync, readFileSync, openSync, closeSync } from "node:fs";
import { mkdir, readdir, readFile, writeFile, rename, stat, appendFile, open, unlink } from "node:fs/promises";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { freemem, totalmem } from "node:os";
import net from "node:net";

const HERE = dirname(fileURLToPath(import.meta.url));
const DATA = join(HERE, "data", "train");
const JOBS_FILE = join(DATA, "jobs.json");
const LOG_DIR = join(DATA, "logs");
const CONFIG_DIR = join(DATA, "configs");
const MERGE_PY = join(DATA, "merge_lora.py");

/** GPT-SoVITS 原版 WebUI（repo/config.py: webui_port_main = 9874） */
export const WEBUI_PORT = 9874;
export const WEBUI_URL = "http://127.0.0.1:" + WEBUI_PORT;

function tcpOpen(port: number, host = "127.0.0.1", timeoutMs = 800): Promise<boolean> {
  return new Promise((resolve) => {
    const sock = net.connect({ host, port });
    let done = false;
    const finish = (v: boolean) => { if (done) return; done = true; sock.destroy(); resolve(v); };
    sock.setTimeout(timeoutMs, () => finish(false));
    sock.once("connect", () => finish(true));
    sock.once("error", () => finish(false));
  });
}

export const TRAIN_PATHS = {
  python: "K:\\GPT-SoVITS\\venv\\Scripts\\python.exe",
  trainScript: "K:\\GPT-SoVITS\\repo\\GPT_SoVITS\\s2_train_v3_lora.py",
  repoGsv: "K:\\GPT-SoVITS\\repo\\GPT_SoVITS",
  repoRoot: "K:\\GPT-SoVITS\\repo",
  logsDir: "K:\\GPT-SoVITS\\repo\\GPT_SoVITS\\logs",
  weightsRoot: "K:\\GPT-SoVITS\\repo\\GPT_SoVITS",
  mergedDir: "K:\\GPT-SoVITS\\merged_trained",
  exportPy: "K:\\gsv.cpp\\tools\\export_gguf\\export.py",
  modelsDir: "K:\\gsv.cpp\\GSV\\runtime\\models",
  voicesDir: "K:\\gsv.cpp\\GSV\\runtime\\models\\voices",
  pretrained: "K:\\GPT-SoVITS\\repo\\GPT_SoVITS\\pretrained_models\\gsv-v5-pretrained\\s2Gv5turbo.pth",
};

const DATASET_NAME = /^[A-Za-z0-9_\-\u4e00-\u9fa5]{1,32}$/;
const VOICE_NAME = /^[A-Za-z0-9_-]{1,24}$/;

export interface TrainJob {
  id: string;
  voice: string;
  dataset: string;
  state: "running" | "done" | "failed" | "stopped" | "orphan";
  phase: string;
  pid: number | null;
  owner: number;
  startedAt: number;
  endedAt: number | null;
  epochs: number;
  loraRank: number;
  batchSize: number;
  logFile: string;
  weightsDir: string;
  configFile: string;
  trainedPth: string;
  mergedPth: string;
  condGguf: string;
  ditGguf: string;
  manifestFile: string;
  error: string;
  stopped?: boolean;
}

let jobs: TrainJob[] | null = null;
let saving: Promise<unknown> = Promise.resolve();
const active = new Map<string, ReturnType<typeof spawn>>();
/** 这个进程里 pipeline 还在跑的任务 id（只在内存，不落盘）。宿主 reload 后这份集合会空。 */
const runningHere = new Set<string>();

function pidAlive(pid: number | null | undefined): boolean {
  if (!pid || !Number.isFinite(pid)) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

async function writeJson(path: string, value: any) {
  await mkdir(dirname(path), { recursive: true });
  const tmp = `${path}.tmp-${process.pid}-${Date.now()}`;
  await writeFile(tmp, JSON.stringify(value, null, 2), "utf8");
  await rename(tmp, path);
}

async function loadJobs(): Promise<TrainJob[]> {
  if (jobs) return jobs;
  try {
    const raw = await readFile(JOBS_FILE, "utf8");
    const list = JSON.parse(raw);
    jobs = Array.isArray(list) ? (list as TrainJob[]) : [];
  } catch {
    jobs = [];
  }
  return jobs!;
}

function saveJobs(): Promise<unknown> {
  const snapshot = async () => writeJson(JOBS_FILE, jobs ?? []).catch(() => undefined);
  saving = saving.then(snapshot, snapshot);
  return saving;
}

async function tailLog(file: string, lines = 24): Promise<string> {
  try {
    const info = await stat(file);
    const start = Math.max(0, info.size - 24576);
    const fh = await open(file, "r");
    try {
      const buf = Buffer.alloc(Math.min(24576, info.size - start));
      await fh.read(buf, 0, buf.length, start);
      const arr = buf.toString("utf8").split(/\r?\n/).filter((one) => one.length > 0);
      return arr.slice(-lines).join("\n");
    } finally {
      await fh.close();
    }
  } catch {
    return "";
  }
}

export async function listDatasets(): Promise<string[]> {
  try {
    const entries = await readdir(TRAIN_PATHS.logsDir, { withFileTypes: true });
    return entries
      .filter((one) => one.isDirectory())
      .map((one) => one.name)
      .sort();
  } catch {
    return [];
  }
}

async function countLines(file: string): Promise<number> {
  try {
    const raw = await readFile(file, "utf8");
    return raw.split(/\r?\n/).filter((one) => one.trim().length > 0).length;
  } catch {
    return 0;
  }
}

async function countEntries(dir: string): Promise<number> {
  try {
    return (await readdir(dir)).length;
  } catch {
    return 0;
  }
}

export async function trainPrecheck(dataset: string) {
  const name = String(dataset ?? "").trim();
  const checks: { key: string; label: string; ok: boolean; detail: string }[] = [];
  const add = (key: string, label: string, ok: boolean, detail: string) => checks.push({ key, label, ok, detail });
  if (!DATASET_NAME.test(name)) {
    return { ok: false, error: "数据集名字不合法（字母、数字、下划线、短横、中文，1–32 位）。", checks, clips: 0 };
  }
  const dir = join(TRAIN_PATHS.logsDir, name);
  add("dir", "数据集目录", existsSync(dir), dir);
  const textFile = existsSync(join(dir, "2-name2text.txt"))
    ? join(dir, "2-name2text.txt")
    : existsSync(join(dir, "2-name2text-0.txt"))
      ? join(dir, "2-name2text-0.txt")
      : "";
  const clips = textFile ? await countLines(textFile) : 0;
  add("text", "标注文件 2-name2text.txt", Boolean(textFile) && clips > 0, textFile ? `${clips} 条` : "缺");
  const bert = await countEntries(join(dir, "3-bert"));
  add("bert", "特征 3-bert", bert > 0, `${bert} 个文件`);
  const cn = await countEntries(join(dir, "4-cnhubert"));
  add("cnhubert", "特征 4-cnhubert", cn > 0, `${cn} 个文件`);
  const sem = existsSync(join(dir, "6-name2semantic.tsv"))
    ? join(dir, "6-name2semantic.tsv")
    : existsSync(join(dir, "6-name2semantic-0.tsv"))
      ? join(dir, "6-name2semantic-0.tsv")
      : "";
  add("semantic", "语义 6-name2semantic.tsv", Boolean(sem), sem ? `存在` : "缺");
  add("config", "数据集 config.json", existsSync(join(dir, "config.json")), join(dir, "config.json"));
  add("python", "python 解释器", existsSync(TRAIN_PATHS.python), TRAIN_PATHS.python);
  add("script", "训练脚本 s2_train_v3_lora.py", existsSync(TRAIN_PATHS.trainScript), TRAIN_PATHS.trainScript);
  add("pretrained", "底模 s2Gv5turbo.pth", existsSync(TRAIN_PATHS.pretrained), TRAIN_PATHS.pretrained);
  add("export", "GGUF 导出器 export.py", existsSync(TRAIN_PATHS.exportPy), TRAIN_PATHS.exportPy);
  add("models", "引擎模型目录", existsSync(TRAIN_PATHS.modelsDir), TRAIN_PATHS.modelsDir);
  const freeMb = Math.round(freemem() / 1048576);
  const totalMb = Math.round(totalmem() / 1048576);
  add("memory", "空闲内存", freeMb >= 1500, `${freeMb} MB 空闲 / ${totalMb} MB（训练至少留 1.5 GB 以上，建议 3 GB）`);
  return { ok: checks.every((one) => one.ok), dataset: name, dir, checks, clips, freeMb, totalMb, error: "" };
}

const MERGE_SOURCE = `import sys, io, os, argparse
import torch

# 训练产出的 v5turbo 权重带 2 字节版本头（b"08"）不是标准 zip，直接 torch.load 读不了。
# 另外 pickle 里有 utils 模块的类，GPT_SoVITS 目录要在 sys.path 里。
for _p in ("K:/GPT-SoVITS/repo/GPT_SoVITS",):
    if os.path.isdir(_p) and _p not in sys.path:
        sys.path.insert(0, _p)

VERSION_HEADS = {b"00", b"01", b"02", b"03", b"04", b"05", b"06", b"07", b"08"}


def _load(path):
    # torch.load 只认文件开头 4 字节 PK\x03\x04；带版本头的文件把前两字节换回 PK 再读。
    with open(path, "rb") as f:
        data = f.read()
    if data[:2] in VERSION_HEADS:
        data = b"PK" + data[2:]
    return torch.load(io.BytesIO(data), map_location="cpu", weights_only=False)


def merge(base_path, ckpt_path, out_path):
    base = _load(base_path)
    base = base.get("weight", base) if isinstance(base, dict) else base
    ck = _load(ckpt_path)
    w = ck.get("weight", ck) if isinstance(ck, dict) else ck
    r = int((ck.get("lora_rank") if isinstance(ck, dict) else 0) or 32)
    out = {k: v.clone() for k, v in base.items()}
    direct = [k for k in w if "lora" not in k.lower()]
    for k in direct:
        if k in out:
            out[k] = w[k].float()
    pairs = {}
    for k, v in w.items():
        if ".lora_A.default.weight" in k:
            pairs.setdefault(k.split(".lora_A.default.weight")[0], {})["A"] = v
        elif ".lora_B.default.weight" in k:
            pairs.setdefault(k.split(".lora_B.default.weight")[0], {})["B"] = v
    applied = 0
    missing = []
    for stem, ab in pairs.items():
        if "A" not in ab or "B" not in ab:
            missing.append(stem + " (incomplete)")
            continue
        target = stem.replace("base_model.model.", "") + ".weight"
        if target not in out:
            missing.append(target)
            continue
        A = ab["A"].float()
        B = ab["B"].float()
        out[target] = (out[target].float() + (B @ A) * (1.0 / r)).half()
        applied += 1
    torch.save({"weight": out}, out_path)
    print("merged r=", r, "direct=", len(direct), "applied=", applied, "missing=", len(missing), "keys=", len(out), flush=True)
    if missing:
        print("missing sample:", missing[:5], flush=True)


if __name__ == "__main__":
    ap = argparse.ArgumentParser()
    ap.add_argument("--base", required=True)
    ap.add_argument("--ckpt", required=True)
    ap.add_argument("--out", required=True)
    a = ap.parse_args()
    merge(a.base, a.ckpt, a.out)
`;

async function ensureMergeScript() {
  await mkdir(DATA, { recursive: true });
  if (!existsSync(MERGE_PY)) await writeFile(MERGE_PY, MERGE_SOURCE, "utf8");
}

function intIn(value: any, lo: number, hi: number, fallback: number): number {
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  const i = Math.trunc(n);
  return Math.min(hi, Math.max(lo, i));
}

function slash(p: string): string {
  return p.replace(/\\/g, "/");
}

/** 可用「提交内存」（物理 + 页面文件）。训练上一次吃到 8.3 GB 就被 Windows 连宿主一起掐了，所以要按这个判。 */
export async function commitMemory(): Promise<{ freeMb: number; totalMb: number; source: string }> {
  const out = await new Promise<string>((resolve) => {
    execFile(
      "powershell.exe",
      ["-NoProfile", "-NonInteractive", "-Command", "$o=Get-CimInstance Win32_OperatingSystem; '{0} {1}' -f [int]($o.FreeVirtualMemory/1024), [int]($o.TotalVirtualMemorySize/1024)"],
      { windowsHide: true, timeout: 8000 },
      (error, stdout) => resolve(error ? "" : String(stdout || "")),
    );
  });
  const m = /(\d+)\s+(\d+)/.exec(out.trim());
  if (m) {
    const freeMb = Number(m[1]);
    const totalMb = Number(m[2]);
    if (freeMb > 0 && totalMb >= freeMb) return { freeMb, totalMb, source: "commit" };
  }
  const free = Math.round(freemem() / 1048576);
  const total = Math.round(totalmem() / 1048576);
  return { freeMb: free, totalMb: total, source: "physical" };
}

/** 训练前至少要空出这么多提交内存（MB）。 */
export const TRAIN_MIN_FREE_MB = 10240;

export async function trainStart(options: any) {
  const dataset = String(options?.dataset ?? "").trim();
  const voice = String(options?.voice ?? "").trim();
  if (!DATASET_NAME.test(dataset)) return { ok: false, error: "数据集名字不合法。" };
  if (!VOICE_NAME.test(voice)) return { ok: false, error: "新音色名只能是 1–24 位字母、数字、下划线或短横。" };
  await loadJobs();
  if (jobs!.some((one) => one.state === "running" || one.state === "orphan"))
    return { ok: false, error: "已经有一条训练在跑，等它结束或先停掉。" };
  if (existsSync(join(TRAIN_PATHS.voicesDir, voice, "manifest.json")))
    return { ok: false, error: `引擎里已经有音色「${voice}」了，换个名字。` };
  const pre = await trainPrecheck(dataset);
  if (!pre.ok) {
    const bad = pre.checks.filter((one) => !one.ok).map((one) => one.label).join("、");
    return { ok: false, error: "数据集检查没过：" + (bad || "未知") };
  }
  const mem = await commitMemory();
  if (mem.freeMb < TRAIN_MIN_FREE_MB) {
    return {
      ok: false,
      memory: mem,
      error:
        `内存不够，先别开训练。现在可用内存只有 ${mem.freeMb} MB（共 ${mem.totalMb} MB），训练一次就要吃 8 GB 以上，上次跑到一半被 Windows 连宿主一起掐了。` +
        "先关掉 Marvis（约 5–6 GB）、到「引擎」页停掉嗓子引擎（约 2 GB）和别的吃内存的程序，再回来开。",
    };
  }
  const epochs = intIn(options?.epochs, 1, 100, 4);
  const loraRank = intIn(options?.lora_rank, 4, 128, 32);
  const batchSize = intIn(options?.batch_size, 1, 8, 2);
  const saveEvery = intIn(options?.save_every_epoch, 1, 10, 1);
  let learningRate = Number(options?.learning_rate);
  if (!Number.isFinite(learningRate) || learningRate <= 0 || learningRate > 0.01) learningRate = 0.0001;

  const datasetDir = join(TRAIN_PATHS.logsDir, dataset);
  let tpl: any;
  try {
    tpl = JSON.parse(readFileSync(join(datasetDir, "config.json"), "utf8"));
  } catch (error: any) {
    return { ok: false, error: "读数据集 config.json 失败：" + String(error?.message ?? error) };
  }
  if (!tpl || typeof tpl !== "object") return { ok: false, error: "数据集 config.json 不是对象。" };
  const id = "tr_" + Date.now().toString(36) + "_" + Math.floor(Math.random() * 900 + 100).toString(36);
  const logFile = join(LOG_DIR, id + ".log");
  const weightsDir = join(TRAIN_PATHS.weightsRoot, "SoVITS_weights_train_" + voice);
  const configFile = join(CONFIG_DIR, id + ".json");

  tpl.train = tpl.train ?? {};
  tpl.data = tpl.data ?? {};
  tpl.train.epochs = epochs;
  tpl.train.lora_rank = loraRank;
  tpl.train.batch_size = batchSize;
  tpl.train.learning_rate = learningRate;
  tpl.train.save_every_epoch = saveEvery;
  tpl.train.pretrained_s2G = slash(TRAIN_PATHS.pretrained);
  tpl.train.if_save_every_weights = true;
  tpl.train.if_save_latest = 1;
  tpl.train.grad_ckpt = true;
  tpl.train.fp16_run = true;
  tpl.data.exp_dir = slash(datasetDir);
  tpl.s2_ckpt_dir = slash(datasetDir);
  tpl.save_weight_dir = slash(weightsDir);
  tpl.name = voice + "_v5";
  tpl.model = tpl.model ?? {};
  tpl.model.version = tpl.model.version || "v5turbo";
  tpl.version = tpl.version || "v5turbo";

  await writeJson(configFile, tpl);
  await mkdir(weightsDir, { recursive: true });
  await mkdir(LOG_DIR, { recursive: true });
  await appendFile(
    logFile,
    `[${new Date().toLocaleString("zh-CN", { hour12: false })}] 开始：数据集 ${dataset} → 音色 ${voice} · epochs ${epochs} · lora_rank ${loraRank} · batch ${batchSize}\n`,
    "utf8",
  );

  const job: TrainJob = {
    id,
    voice,
    dataset,
    state: "running",
    phase: "准备",
    pid: null,
    owner: process.pid,
    startedAt: Date.now(),
    endedAt: null,
    epochs,
    loraRank,
    batchSize,
    logFile,
    weightsDir,
    configFile,
    trainedPth: "",
    mergedPth: "",
    condGguf: "",
    ditGguf: "",
    manifestFile: "",
    error: "",
  };
  // 上面一串 await 之间可能又进来一条 trainStart：这里同步再判一次，再 unshift。
  if (jobs!.some((one) => one.state === "running" || one.state === "orphan"))
    return { ok: false, error: "已经有一条训练在跑，等它结束或先停掉。" };
  runningHere.add(id);
  jobs!.unshift(job);
  await saveJobs();
  void pipeline(job);
  return { ok: true, job };
}

async function appendLog(file: string, text: string) {
  try {
    await appendFile(file, text, "utf8");
  } catch {
    /* 日志写不进去不影响主流程 */
  }
}

function runStep(job: TrainJob, phase: string, args: string[], cwd: string): Promise<number> {
  return new Promise((resolveStep) => {
    // 已经按了停（或已经被停掉）就别再开下一个子进程。
    if (job.stopped || job.state !== "running") { resolveStep(-1); return; }
    job.phase = phase;
    void saveJobs();
    const child = spawn(TRAIN_PATHS.python, args, {
      cwd,
      windowsHide: true,
      env: {
        ...process.env,
        PYTHONUTF8: "1",
        PYTHONIOENCODING: "utf-8",
        PYTHONPATH: TRAIN_PATHS.repoRoot + (process.env.PYTHONPATH ? ";" + process.env.PYTHONPATH : ""),
      },
    });
    job.pid = child.pid ?? null;
    if (child.pid) active.set(job.id, child);
    void saveJobs();
    void appendLog(job.logFile, `\n[${new Date().toLocaleString("zh-CN", { hour12: false })}] ▶ ${phase}\n`);
    child.stdout?.on("data", (chunk: any) => void appendLog(job.logFile, String(chunk)));
    child.stderr?.on("data", (chunk: any) => void appendLog(job.logFile, String(chunk)));
    child.on("error", (error: any) => void appendLog(job.logFile, "[spawn error] " + String(error?.message ?? error) + "\n"));
    child.on("close", (code: number | null) => {
      active.delete(job.id);
      job.pid = null;
      void appendLog(job.logFile, `[退出] ${phase} 退出码 ${code}\n`);
      resolveStep(typeof code === "number" ? code : -1);
    });
  });
}

async function latestTrained(weightsDir: string, since = 0): Promise<string> {
  try {
    const names = (await readdir(weightsDir)).filter((one) => one.toLowerCase().endsWith(".pth"));
    if (!names.length) return "";
    const withTime = await Promise.all(
      names.map(async (one) => {
        try {
          return { name: one, mtime: (await stat(join(weightsDir, one))).mtimeMs };
        } catch {
          return { name: one, mtime: 0 };
        }
      }),
    );
    // 只要这次训练开始之后写出来的权重：目录里上次半途失败留下的旧 pth 不能算。
    const fresh = withTime.filter((one) => one.mtime >= since);
    if (!fresh.length) return "";
    fresh.sort((a, b) => b.mtime - a.mtime);
    return join(weightsDir, fresh[0].name);
  } catch {
    return "";
  }
}

function finish(job: TrainJob, state: TrainJob["state"], error: string) {
  job.state = state;
  job.error = error;
  job.endedAt = Date.now();
  job.pid = null;
  runningHere.delete(job.id);
  void saveJobs();
}

async function pipeline(job: TrainJob) {
  try {
    // 1. 训练
    let code = await runStep(job, "训练（LoRA）", [TRAIN_PATHS.trainScript, "-c", job.configFile], TRAIN_PATHS.repoRoot);
    if (job.stopped) return finish(job, "stopped", "已手动停止");
    if (code !== 0) throw new Error(`训练脚本退出码 ${code}，看日志最后几行`);

    const pth = await latestTrained(job.weightsDir, job.startedAt);
    if (!pth) throw new Error("训练结束但没找到这次写出的权重文件：" + job.weightsDir);
    job.trainedPth = pth;
    await saveJobs();

    // 2. 合并 LoRA 到基模
    await ensureMergeScript();
    await mkdir(TRAIN_PATHS.mergedDir, { recursive: true });
    const merged = join(TRAIN_PATHS.mergedDir, `merged_${job.voice}.pth`);
    code = await runStep(job, "合并 LoRA", [MERGE_PY, "--base", TRAIN_PATHS.pretrained, "--ckpt", pth, "--out", merged], DATA);
    if (job.stopped) return finish(job, "stopped", "已手动停止");
    if (code !== 0) throw new Error(`合并脚本退出码 ${code}`);
    job.mergedPth = merged;
    await saveJobs();

    // 3. 导出 cond / dit 两个 GGUF
    const condOut = join(TRAIN_PATHS.modelsDir, `gsv-${job.voice}-cond-f32.gguf`);
    const ditOut = join(TRAIN_PATHS.modelsDir, `gsv-${job.voice}-dit-f16.gguf`);
    code = await runStep(job, "导出 cond GGUF", [TRAIN_PATHS.exportPy, "--kind", "cond", "--ckpt", merged, "--out", condOut, "--self-test"], DATA);
    if (job.stopped) return finish(job, "stopped", "已手动停止");
    if (code !== 0) throw new Error(`导出 cond 失败（退出码 ${code}）`);
    job.condGguf = condOut;
    await saveJobs();

    code = await runStep(job, "导出 dit GGUF", [TRAIN_PATHS.exportPy, "--kind", "dit", "--ckpt", merged, "--out", ditOut, "--self-test"], DATA);
    if (job.stopped) return finish(job, "stopped", "已手动停止");
    if (code !== 0) throw new Error(`导出 dit 失败（退出码 ${code}）`);
    job.ditGguf = ditOut;
    await saveJobs();

    // 4. 注册音色：写 voices/<名字>/manifest.json（引用和 kanturbo 同一套共享 GGUF）
    const voiceDir = join(TRAIN_PATHS.voicesDir, job.voice);
    await mkdir(voiceDir, { recursive: true });
    const manifest = {
      name: job.voice,
      version: "v5turbo",
      ar: "../../gsv-ar-q8.gguf",
      cond: `../../gsv-${job.voice}-cond-f32.gguf`,
      dit: `../../gsv-${job.voice}-dit-f16.gguf`,
      refcode: "../../gsv-refcode.gguf",
      bert: "../../gsv-bert-f16.gguf",
      hubert: "../../gsv-hubert-f16.gguf",
      vocoder: "../../gsv-vocoder-f32.gguf",
    };
    const manifestFile = join(voiceDir, "manifest.json");
    await writeJson(manifestFile, manifest);
    job.manifestFile = manifestFile;

    await appendLog(job.logFile, `\n[${new Date().toLocaleString("zh-CN", { hour12: false })}] ✔ 音色 ${job.voice} 注册好了（重启引擎或重新加载模型后 /models 能看到）\n`);
    finish(job, "done", "");
  } catch (error: any) {
    finish(job, "failed", String(error?.message ?? error));
  }
}

export async function trainStop(jobId: string) {
  await loadJobs();
  const job = jobs!.find((one) => one.id === jobId);
  if (!job) return { ok: false, error: "找不到这条任务。" };
  if (job.state !== "running") return { ok: false, error: "这条不在跑。" };
  job.stopped = true;
  const pid = job.pid;
  if (pid) {
    await new Promise<void>((resolveKill) => {
      execFile("taskkill", ["/PID", String(pid), "/T", "/F"], { windowsHide: true }, () => resolveKill());
    });
  }
  if (job.state === "running") finish(job, "stopped", "已手动停止（可能刚好停在两步之间）");
  return { ok: true };
}

export async function trainOverview() {
  await loadJobs();
  let dirty = false;
  for (const job of jobs!) {
    if (job.state !== "running") continue;
    if (runningHere.has(job.id)) continue; // 本进程正在跑，没断
    const alive = pidAlive(job.pid);
    if (job.owner !== process.pid) {
      job.state = alive ? "orphan" : "failed";
      job.error = alive ? "插件重载过：训练进程还在跑，但这边接不上后续步骤了。" : "插件重载过，这条训练断了。";
    } else {
      // owner 是自己却不在这份内存集合里：要么模块 reload 后重新读了盘，要么进程被外部掐了。
      // 以前这里不判，同进程 reload 后 job 会永远停在 running。
      job.state = alive ? "orphan" : "failed";
      job.error = alive ? "插件重载过：训练进程还在跑，但这边接不上后续步骤了。" : "训练进程已经不在了（被系统掐掉或插件重载），这条训练断了。";
    }
    dirty = true;
  }
  if (dirty) await saveJobs();
  const view: any[] = [];
  for (const job of jobs!.slice(0, 6)) {
    view.push({ ...job, logTail: await tailLog(job.logFile, 24) });
  }
  const mem = await commitMemory();
  return {
    ok: true,
    jobs: view,
    datasets: await listDatasets(),
    memory: { freeMb: mem.freeMb, totalMb: mem.totalMb, source: mem.source, needMb: TRAIN_MIN_FREE_MB },
    webui: {
      port: WEBUI_PORT,
      url: WEBUI_URL,
      open: await tcpOpen(WEBUI_PORT),
      cwd: TRAIN_PATHS.repoRoot,
      python: TRAIN_PATHS.python,
      lastError: lastWebuiError,
    },
    paths: {
      python: existsSync(TRAIN_PATHS.python),
      trainScript: existsSync(TRAIN_PATHS.trainScript),
      pretrained: existsSync(TRAIN_PATHS.pretrained),
      exportPy: existsSync(TRAIN_PATHS.exportPy),
      modelsDir: existsSync(TRAIN_PATHS.modelsDir),
    },
  };
}


// ── Gradio 补丁兜底 ──────────────────────────────────────────────────
// 这台机的 gradio 4.44.1 与 starlette 1.x 不兼容：routes.py 里的
// templates.TemplateResponse(...) 还是旧签名（模板名排第一），渲染会 500，
// WebUI 起不来。补丁打在 venv 的 site-packages 里，gradio 一重装就丢。
// 所以每次起 WebUI 之前查一次：旧签名就自动补上，原件先备份。
const GRADIO_ROUTES_FILE = join(dirname(dirname(TRAIN_PATHS.python)), "Lib", "site-packages", "gradio", "routes.py");
const GRADIO_TPL_OLD = "templates.TemplateResponse(\n                    template,\n";
const GRADIO_TPL_NEW = "templates.TemplateResponse(\n                    request,\n                    template,\n";

export async function ensureGradioPatch(): Promise<{ ok: boolean; patched: boolean; path: string; note: string }> {
  try {
    if (!existsSync(GRADIO_ROUTES_FILE))
      return { ok: false, patched: false, path: GRADIO_ROUTES_FILE, note: "找不到 gradio/routes.py" };
    const text = await readFile(GRADIO_ROUTES_FILE, "utf8");
    if (text.includes(GRADIO_TPL_NEW)) return { ok: true, patched: false, path: GRADIO_ROUTES_FILE, note: "补丁在" };
    if (!text.includes(GRADIO_TPL_OLD))
      return { ok: true, patched: false, path: GRADIO_ROUTES_FILE, note: "TemplateResponse 的样子认不出来（gradio 换了版本？），没动" };
    const backup = GRADIO_ROUTES_FILE + ".bak-starlette";
    if (!existsSync(backup)) await writeFile(backup, text, "utf8");
    await writeFile(GRADIO_ROUTES_FILE, text.replace(GRADIO_TPL_OLD, GRADIO_TPL_NEW), "utf8");
    return { ok: true, patched: true, path: GRADIO_ROUTES_FILE, note: "自动补上了（原件备份在 " + backup + "）" };
  } catch (error: any) {
    return { ok: false, patched: false, path: GRADIO_ROUTES_FILE, note: "补丁没打成：" + String(error?.message ?? error) };
  }
}

// ── 原版 WebUI（GPT-SoVITS / Gradio 9874）──────────────────────────────
let webuiChild: ReturnType<typeof spawn> | null = null;
/** 上次起 WebUI 失败的原因（进程一起来就退等）。overview 带给页面显示。 */
let lastWebuiError = "";
/** 本实例起的那个 WebUI 的归属记录 { pid, at }：reload 后内存里的 child 没了，靠它对上「是不是我起的」。 */
const WEBUI_OWNER_FILE = join(DATA, "webui.owner.json");
function readWebuiOwner(): { pid: number; at: number } | null {
  try {
    const j = JSON.parse(readFileSync(WEBUI_OWNER_FILE, "utf8"));
    const pid = Number(j?.pid) || 0;
    return pid > 0 ? { pid, at: Number(j?.at) || 0 } : null;
  } catch {
    return null;
  }
}
async function writeWebuiOwner(pid: number, at: number) {
  try { await mkdir(DATA, { recursive: true }); await writeFile(WEBUI_OWNER_FILE, JSON.stringify({ pid, at }), "utf8"); } catch { /* 记不下就认不稳，不影响起 */ }
}
async function clearWebuiOwner() {
  try { await unlink(WEBUI_OWNER_FILE); } catch { /* 已经没有 */ }
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function pidOnPort(port: number): Promise<number[]> {
  return new Promise((resolve) => {
    execFile("netstat", ["-ano", "-p", "TCP"], { windowsHide: true, maxBuffer: 8 * 1024 * 1024 }, (err, stdout) => {
      if (err || !stdout) return resolve([]);
      const pids: number[] = [];
      for (const line of String(stdout).split(/\r?\n/)) {
        const m = line.trim().match(/^TCP\s+\S+:(\d+)\s+\S+\s+LISTENING\s+(\d+)$/i);
        if (!m || Number(m[1]) !== port) continue;
        const pid = Number(m[2]);
        if (pid > 0 && pids.indexOf(pid) < 0) pids.push(pid);
      }
      resolve(pids);
    });
  });
}

/** 进程名 + 命令行，只给 webuiStop 核对身份用。读不到返回 null。 */
export function processInfo(pid: number): Promise<{ name: string; commandLine: string; created: number } | null> {
  return new Promise((resolve) => {
    const cmd = `[Console]::OutputEncoding=[Text.Encoding]::UTF8; $e=[datetime]::new(1970,1,1,0,0,0,[System.DateTimeKind]::Utc); $p = Get-CimInstance Win32_Process -Filter "ProcessId=${pid}"; if ($p) { $c = [int64](($p.CreationDate.ToUniversalTime() - $e).TotalMilliseconds); Write-Output ($p.Name + [char]9 + $p.CommandLine + [char]9 + $c) }`;
    execFile("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", cmd], { windowsHide: true, timeout: 10_000 }, (err, stdout) => {
      if (err || !stdout) return resolve(null);
      const line = String(stdout).replace(/\r?\n$/, "");
      const cut = line.indexOf("\t");
      if (cut < 0) return resolve(null);
      const rest = line.slice(cut + 1);
      const cut2 = rest.lastIndexOf("\t");
      const commandLine = cut2 >= 0 ? rest.slice(0, cut2) : rest;
      const created = cut2 >= 0 ? Number(rest.slice(cut2 + 1)) || 0 : 0;
      resolve({ name: line.slice(0, cut).trim(), commandLine: commandLine.trim(), created });
    });
  });
}

function webuiEnv(): Record<string, string> {
  const e: Record<string, string | undefined> = { ...process.env, GRADIO_ANALYTICS_ENABLED: "False", PYTHONIOENCODING: "utf-8" };
  for (const k of ["HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY", "http_proxy", "https_proxy", "all_proxy"]) delete e[k];
  e.NO_PROXY = "localhost,127.0.0.1,::1";
  e.no_proxy = e.NO_PROXY;
  return e as Record<string, string>;
}

/** pid → 父 pid 全表，用来确认「端口上的监听者是不是这次启动的进程或它的子进程」。 */
function processParents(): Promise<Map<number, number>> {
  return new Promise((resolve) => {
    const cmd = '[Console]::OutputEncoding=[Text.Encoding]::UTF8; Get-CimInstance Win32_Process | ForEach-Object { "$($_.ProcessId) $($_.ParentProcessId)" }';
    execFile("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", cmd], { windowsHide: true, timeout: 10_000, maxBuffer: 4 * 1024 * 1024 }, (err, stdout) => {
      const map = new Map<number, number>();
      if (!err && stdout) {
        for (const line of String(stdout).split(/\r?\n/)) {
          const m = line.trim().match(/^(\d+)\s+(\d+)$/);
          if (m) map.set(Number(m[1]), Number(m[2]));
        }
      }
      resolve(map);
    });
  });
}

/** candidate 是不是 ancestor 的子孙（沿父 pid 往上追）。 */
function isDescendant(map: Map<number, number>, candidate: number, ancestor: number): boolean {
  let cur = candidate;
  for (let i = 0; i < 16 && cur > 0; i++) {
    if (cur === ancestor) return true;
    const p = map.get(cur) ?? 0;
    if (!p || p === cur) return false;
    cur = p;
  }
  return false;
}

/** 起成功后记下「本实例起的那个监听进程」的 pid 和创建时间。
 *  venv 的 python 会再拉一个子进程，端口上的不是 child.pid —— 所以先确认端口上的 pid
 *  是 child 自己或它的子进程；不是（别的实例抢先绑了端口）就不记，留给 webuiStop 拒。 */
async function rememberWebuiOwner(childPid?: number): Promise<{ ok: boolean; kind: "ok" | "noport" | "notmine" | "error"; pid?: number; why?: string }> {
  try {
    const onPort = (await pidOnPort(WEBUI_PORT))[0] ?? 0;
    if (!onPort) return { ok: false, kind: "noport", why: "端口上没找到监听进程" };
    let mine = false;
    if (childPid && onPort === childPid) mine = true;
    else if (childPid) mine = isDescendant(await processParents(), onPort, childPid);
    if (!mine) {
      return { ok: false, kind: "notmine", why: "端口 " + WEBUI_PORT + " 上的监听进程 PID " + onPort + " 不是这次启动的进程（PID " + (childPid || "?") + "）或它的子进程——可能是另一个实例起的" };
    }
    const info = await processInfo(onPort);
    if (!info?.created) return { ok: false, kind: "error", why: "查不到监听进程 PID " + onPort + " 的创建时间" };
    await writeWebuiOwner(onPort, info.created);
    return { ok: true, kind: "ok", pid: onPort };
  } catch (error: any) {
    return { ok: false, kind: "error", why: String(error?.message ?? error) };
  }
}

/** 6 秒里没通就返回了：后台再等最多两分钟，端口一起来就确认监听者是不是这次起的（是就记 owner）。 */
function watchWebuiOwnerAfterStart(child: any) {
  const childPid = Number(child?.pid) || 0;
  const started = Date.now();
  const tick = async () => {
    if (Date.now() - started > 120_000) return;
    if (child?.exitCode !== null && child?.exitCode !== undefined) return;
    if (await tcpOpen(WEBUI_PORT, "127.0.0.1", 300)) {
      const own = await rememberWebuiOwner(childPid);
      if (!own.ok && own.kind === "notmine") await notMineWebui(child, own.why ?? "");
      return;
    }
    setTimeout(() => { void tick(); }, 3000);
  };
  setTimeout(() => { void tick(); }, 3000);
}

/** 端口通了但不是本实例起的 WebUI：把自己起的那个进程收掉，如实说没生效。 */
async function notMineWebui(child: any, why: string) {
  const cpid = Number(child?.pid) || 0;
  if (cpid > 0 && child?.exitCode === null) {
    await new Promise<void>((resolve) => {
      execFile("taskkill", ["/PID", String(cpid), "/T", "/F"], { windowsHide: true }, () => resolve());
    });
  }
  if (webuiChild === child) webuiChild = null;
  lastWebuiError = "端口 " + WEBUI_PORT + " 上已经是另一个实例的 WebUI：" + why;
  return { ok: false, error: lastWebuiError, why };
}

/** 起原版 WebUI（detached：宿主重启/重载后它还在）。已起或正在起就如实说。 */
export async function webuiStart() {
  if (await tcpOpen(WEBUI_PORT)) {
    lastWebuiError = "";
    return { ok: true, already: true };
  }
  if (webuiChild && (webuiChild as any).exitCode === null && pidAlive((webuiChild as any).pid)) {
    return { ok: true, starting: true, pid: (webuiChild as any).pid };
  }
  const script = join(TRAIN_PATHS.repoRoot, "webui.py");
  if (!existsSync(TRAIN_PATHS.python)) return { ok: false, error: "找不到 python：" + TRAIN_PATHS.python };
  if (!existsSync(script)) return { ok: false, error: "找不到 webui.py：" + script };
  const gradioPatch = await ensureGradioPatch();
  const patchNote = gradioPatch?.note ?? "";
  // 补丁没打成（找不到 routes.py / 写不进去）：别接着起，直接如实报。
  if (gradioPatch && gradioPatch.ok === false) {
    lastWebuiError = "gradio 补丁没打成：" + patchNote;
    return { ok: false, error: lastWebuiError, path: gradioPatch.path, gradioPatch, patchNote };
  }
  await mkdir(LOG_DIR, { recursive: true });
  const logFile = join(LOG_DIR, "webui.log");
  try { await appendFile(logFile, "\n=== " + new Date().toLocaleString("zh-CN", { hour12: false }) + " 启动原版 WebUI ===\n", "utf8"); } catch {}
  let fd: number | null = null;
  try { fd = openSync(logFile, "a"); } catch {}
  // python.exe 是控制台程序：从宿主（带 console 的父进程）spawn 时，Windows 会给它新建一个
  // 控制台窗口——Windows Terminal 会接管成新标签页，盖子就露出来了。pythonw.exe 是 GUI 子系统，
  // 不会开控制台；stdout/stderr 已经重定向到日志文件，不影响输出。找不到 pythonw 再退回 python.exe。
  const pyw = TRAIN_PATHS.python.replace(/python\.exe$/i, "pythonw.exe");
  const webuiExe = existsSync(pyw) ? pyw : TRAIN_PATHS.python;
  const child = spawn(webuiExe, ["webui.py"], {
    cwd: TRAIN_PATHS.repoRoot,
    env: webuiEnv(),
    detached: true,
    windowsHide: true,
    stdio: ["ignore", fd === null ? "ignore" : fd, fd === null ? "ignore" : fd],
  });
  if (fd !== null) { try { closeSync(fd); } catch {} }
  webuiChild = child;
  // 起不来（缺依赖、端口冲突、OOM）时 python 通常一两秒就退了：听到 exit/error 就判失败，不再只说「已启动」。
  const exitState: { value: { code: number | null; error?: string } | null } = { value: null };
  child.on("error", (error: any) => {
    exitState.value = exitState.value ?? { code: null, error: String(error?.message ?? error) };
    if (webuiChild === child) webuiChild = null;
  });
  child.on("exit", (code: number | null) => {
    exitState.value = exitState.value ?? { code };
    if (webuiChild === child) webuiChild = null;
  });
  child.unref();
  const deadline = Date.now() + 6000;
  while (Date.now() < deadline) {
    if (await tcpOpen(WEBUI_PORT, "127.0.0.1", 400)) {
      const own = await rememberWebuiOwner(child.pid ?? undefined);
      if (!own.ok && own.kind === "notmine") return notMineWebui(child, own.why ?? "");
      lastWebuiError = "";
      return { ok: true, started: true, ready: true, pid: child.pid ?? null, logFile, gradioPatch, patchNote, ownerNote: own.ok ? undefined : own.why };
    }
    if (exitState.value) break;
    await sleep(500);
  }
  if (exitState.value) {
    const tail = await tailLog(logFile, 8);
    const why = exitState.value.error ? `（${exitState.value.error}）` : `（退出码 ${exitState.value.code ?? "?"}）`;
    lastWebuiError = `WebUI 进程起来就退了${why}。日志：${logFile}${tail ? "\n" + tail : ""}`;
    return { ok: false, error: lastWebuiError, logFile, gradioPatch, patchNote };
  }
  // 6 秒没通只是「还没起来」，不算别人的 —— 只有真的确认端口上是别人起的才拒。
  const own2 = await rememberWebuiOwner(child.pid ?? undefined);
  if (!own2.ok && own2.kind === "notmine") return notMineWebui(child, own2.why ?? "");
  if (!own2.ok) watchWebuiOwnerAfterStart(child);
  return { ok: true, started: true, pid: child.pid ?? null, logFile, gradioPatch, patchNote, ownerNote: own2.ok ? undefined : own2.why };
}

/** 停原版 WebUI：只停本实例起的那个 —— 内存里的 child，或 owner 记录里的 pid 且创建时间对得上。
 *  端口上要是别的实例起的 WebUI：不碰，只提示。 */
export async function webuiStop(port: number = WEBUI_PORT) {
  const owner = readWebuiOwner();
  // owner 记的是端口上的监听进程（venv 的 python 会再拉一个子进程，端口上的不是 child.pid）。
  const ownPid = owner?.pid || 0;
  let pids = await pidOnPort(port);
  if (!pids.length && ownPid && pidAlive(ownPid)) pids = [ownPid];
  if (!pids.length) { webuiChild = null; await clearWebuiOwner(); return { ok: true, stopped: 0, pids: [] as number[] }; }
  const kill: number[] = [];
  const refused: { pid: number; name: string }[] = [];
  for (const pid of pids) {
    if (!ownPid || pid !== ownPid) {
      const info = await processInfo(pid);
      refused.push({ pid, name: info ? `${info.name} ${info.commandLine}`.trim().slice(0, 160) : "查不到进程信息" });
      continue;
    }
    // pid 和 owner 对上了，还要核一次「进程名 + 创建时间」防 PID 被复用。
    const info = await processInfo(pid);
    if (!info) { refused.push({ pid, name: "查不到进程信息" }); continue; }
    if (!/^python/i.test(info.name) || !/webui\.py/i.test(info.commandLine)) {
      refused.push({ pid, name: `${info.name} ${info.commandLine}`.trim().slice(0, 160) });
      continue;
    }
    if (!owner?.at || !info.created || info.created !== owner.at) {
      refused.push({ pid, name: "创建时间和记录对不上（PID 可能已被复用）" });
      continue;
    }
    kill.push(pid);
  }
  for (const pid of kill) {
    await new Promise<void>((resolveKill) => {
      execFile("taskkill", ["/PID", String(pid), "/T", "/F"], { windowsHide: true }, () => resolveKill());
    });
  }
  webuiChild = null;
  if (kill.length) { lastWebuiError = ""; await clearWebuiOwner(); }
  if (refused.length) {
    return {
      ok: false,
      stopped: kill.length,
      pids: kill,
      refused,
      error: `端口 ${port} 上的进程不是这个实例起的原版 WebUI，没动：` + refused.map((one) => `PID ${one.pid}（${one.name}）`).join("、"),
    };
  }
  return { ok: true, stopped: kill.length, pids: kill };
}
