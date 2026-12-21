# -*- coding: utf-8 -*-
"""中文翻唱流水线：原曲 → 分离人声/伴奏 → 识别原歌词 → 大模型译成可唱的中文词（可润色）
→ 用嗓子（GSV）音色按原曲旋律/节奏唱中文 → 混回伴奏。

用法：
    python cover_zh.py --input 歌曲音频 --out 成品.wav [--voice futiya|anke]
                       [--pitch 0] [--steps 8] [--vocal-offset-db -3]
                       [--lang auto] [--title "歌名 歌手"] [--llm-model ...]
                       [--work-dir ...] [--keep-work] [--no-free] [--no-llm] [--no-polish]
                       [--lyrics-json 已有歌词.json] [--text "逐句中文歌词|用|竖线分隔"]

每一步都会往 stdout 打一行 [stage] 进度；最后输出 OUTPUT: <成品路径>。
"""
import argparse
import atexit
import hashlib
import io
import json
import os
import re
import shutil
import socket
import subprocess
import sys
import threading
import time
import urllib.parse
import urllib.request

def _setup_tmpdir():
    """把临时目录固定到工作区里的可写目录：Windows 的 %TEMP% 偶尔建不了文件，scipy 导入时会炸（tempfile.mkstemp 失败）。"""
    import tempfile
    base = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
    cands = []
    v = os.environ.get("WHALELIFE_TMP")
    if v:
        cands.append(v)
    cands.append(os.path.join(base, "tmp", "pytemp"))
    for d in cands:
        try:
            os.makedirs(d, exist_ok=True)
            probe = os.path.join(d, ".wtest_%d" % os.getpid())
            with open(probe, "wb") as f:
                f.write(b"ok")
            os.remove(probe)
        except Exception:
            continue
        os.environ["WHALELIFE_TMP"] = d
        os.environ["TMPDIR"] = d
        os.environ["TEMP"] = d
        os.environ["TMP"] = d
        tempfile.tempdir = d
        return d
    return None


_setup_tmpdir()

import numpy as np
import soundfile as sf
import pyworld as pw
from scipy.signal import resample_poly

try:
    sys.stdout.reconfigure(encoding="utf-8", errors="replace")
    sys.stderr.reconfigure(encoding="utf-8", errors="replace")
except Exception:
    pass

HERE = os.path.dirname(os.path.abspath(__file__))
SEEDVC_ROOT = os.environ.get("WHALELIFE_SING_ROOT") or (os.path.join(os.path.expanduser("~"), "seed-vc") if os.path.isdir(os.path.join(os.path.expanduser("~"), "seed-vc")) else "")
SEEDVC_PY = os.environ.get("WHALELIFE_SING_PYTHON") or os.path.join(SEEDVC_ROOT, ".venv", "Scripts", "python.exe")
FFMPEG = os.environ.get("WHALELIFE_FFMPEG") or "ffmpeg"
OLLAMA = (os.environ.get("WHALELIFE_SING_OLLAMA") or "http://127.0.0.1:11434").rstrip("/")
GSV_URL = (os.environ.get("WHALELIFE_GSV_URL") or "http://127.0.0.1:9880").rstrip("/")
ASTRBOT_PY = os.environ.get("WHALELIFE_ASTRBOT_PY") or "python"
ASR_SCRIPT = os.path.join(HERE, "zh_asr.py")
CACHE_ROOT = os.environ.get("WHALELIFE_ZH_CACHE") or os.path.join(HERE, "zh_cache")

COVER_CACHE = os.environ.get("WHALELIFE_COVER_CACHE") or os.path.join(os.path.dirname(HERE), "data", "cover", "cache")


def file_sig(path):
    try:
        st = os.stat(path)
        return [os.path.normcase(os.path.abspath(path)), st.st_size, int(st.st_mtime)]
    except OSError:
        return [os.path.normcase(os.path.abspath(path)), 0, 0]


def zh_cache_key(inp, voice_id, pitch, steps, sing_mode, start, duration, units_zh):
    payload = json.dumps({"kind": "zh_cover", "inp": file_sig(inp), "voice": voice_id, "pitch": pitch,
                          "steps": steps, "mode": sing_mode, "start": round(float(start), 3),
                          "dur": round(float(duration), 3),
                          "lyrics": hashlib.sha1(json.dumps(units_zh, ensure_ascii=False).encode("utf-8")).hexdigest()[:16]},
                         ensure_ascii=False, sort_keys=True)
    return hashlib.sha1(payload.encode("utf-8")).hexdigest()[:16]
TTS_CACHE = os.path.join(CACHE_ROOT, "tts")
SYLL_CACHE = os.path.join(CACHE_ROOT, "syllables")
PINYIN_MAP_PATH = os.environ.get("WHALELIFE_PINYIN_MAP") or os.path.join(HERE, "..", "assets", "pinyin_map.json")
SYLL_BOUND_CACHE = os.path.join(CACHE_ROOT, "syll_bounds")
ZH_ALIGN_SCRIPT = os.path.join(HERE, "zh_align.py")
ZH_ALIGN_TIMEOUT = 1200.0
AUDIO_EXTS = {".mp3", ".wav", ".flac", ".m4a", ".ogg", ".aac", ".wma", ".opus", ".ape"}
ACC_KEYS = ("伴奏", "instrumental", "off vocal", "offvocal", "off-vocal", "karaoke")
SR = 24000
FP = 5.0  # WORLD frame period (ms) for synthesized singing
HOP_S = FP / 1000.0
SYLL_MIN_DUR = 0.10   # 单字音节 TTS 的合理时长范围（秒）：太短是没出声，太长是串出了参考文本
SYLL_MAX_DUR = 1.25
# 与 AstrBot 的 voice_clean 插件约定：此文件存在且未过期时，机器人不主动发语音，把嗓子让给翻唱
GSV_BUSY_FILE = os.environ.get("WHALELIFE_GSV_BUSY_FILE") or ""
GSV_BUSY_TTL = 180.0
GSV_TTS_TIMEOUT = 150.0

# 嗓子音色：参考音路径必须用正斜杠（GSV 引擎解析反斜杠路径会失败并串出参考文本）
VOICES = {
    "futiya": {
        "name": "芙提雅",
        "ref": "",
        "prompt": "分析员，你在盯着哪里看呢？让我猜猜，一定是被芙提雅老师的身材迷住了吧？",
    },
    "anke": {
        "name": "安可",
        "ref": "",
        "prompt": "每次来奥丁，巴格斯先生都会为我准备可可牛奶。总感觉他还把我当成几年前那个坐在吧椅上腿都够不着地的小毛头。",
    },
}
VOICE_ALIASES = {
    "futiya_22s": "futiya", "futiya": "futiya", "futiya8": "futiya", "futiya_8s": "futiya",
    "芙提雅": "futiya", "芙提娅": "futiya", "弗提亚": "futiya",
    "anke": "anke", "安可": "anke",
    "yinse": "futiya", "yinse_15s": "futiya", "音色": "futiya",
}
# WhaleLife 子插件通过环境变量传入当前嗓子的参考音与参考文本（换音色后不用改脚本）
_env_voices = os.environ.get("WHALELIFE_VOICE_REFS_JSON")
if _env_voices:
    try:
        for _vk, _vv in json.loads(_env_voices).items():
            if not isinstance(_vv, dict) or not _vv.get("ref"):
                continue
            _k = str(_vk).strip().lower()
            if _k not in VOICES:
                VOICES[_k] = {"name": str(_vv.get("name") or _k), "ref": "", "prompt": ""}
            VOICES[_k]["ref"] = str(_vv["ref"]).replace("\\", "/")
            if _vv.get("prompt"):
                VOICES[_k]["prompt"] = str(_vv["prompt"])
            if _vv.get("name"):
                VOICES[_k]["name"] = str(_vv["name"])
            VOICE_ALIASES[_k] = _k
            if _vv.get("name"):
                VOICE_ALIASES[str(_vv["name"]).lower()] = _k
    except Exception:
        pass
LANG_NAMES = {"ja": "日语", "zh": "中文", "en": "英语", "ko": "韩语", "yue": "粤语", "ru": "俄语", "fr": "法语", "de": "德语"}


def log(stage, msg):
    print("[%s] %s" % (stage, msg), flush=True)


def run(cmd, cwd=None, timeout=None, env=None):
    p = subprocess.Popen(cmd, cwd=cwd, env=env, stdout=subprocess.PIPE, stderr=subprocess.PIPE)
    try:
        out, err = p.communicate(timeout=timeout)
    except subprocess.TimeoutExpired:
        p.kill()
        raise RuntimeError("命令超时：%s" % (" ".join(map(str, cmd[:3]))))
    return p.returncode, out.decode("utf-8", "replace"), err.decode("utf-8", "replace")


# ---------------------------------------------------------------- 基础音频工具
def to_wav(src, dst, channels=2, start=0.0, duration=0.0):
    cmd = [FFMPEG, "-y", "-hide_banner", "-loglevel", "error"]
    if start and start > 0:
        cmd += ["-ss", "%.3f" % start]
    cmd += ["-i", src, "-vn"]
    if duration and duration > 0:
        cmd += ["-t", "%.3f" % duration]
    cmd += ["-ac", str(channels), "-ar", "44100", "-c:a", "pcm_s16le", dst]
    code, out, err = run(cmd, timeout=900)
    if code != 0:
        raise RuntimeError("ffmpeg 转码失败：" + (err or out)[-300:])


def duration_of(path):
    code, out, err = run([FFMPEG, "-hide_banner", "-i", path], timeout=60)
    m = re.search(r"Duration:\s*(\d+):(\d+):(\d+(?:\.\d+)?)", err or out)
    if not m:
        return 0.0
    return int(m.group(1)) * 3600 + int(m.group(2)) * 60 + float(m.group(3))


def mean_volume_db(path):
    code, out, err = run([FFMPEG, "-hide_banner", "-loglevel", "info", "-i", path,
                          "-af", "volumedetect", "-f", "null", "-"], timeout=120)
    m = re.search(r"mean_volume:\s*(-?\d+(?:\.\d+)?)\s*dB", (err or "") + (out or ""))
    return float(m.group(1)) if m else None


def loudness_lufs(path):
    """EBU R128 积分响度（带门限，跳过静音段）。"""
    code, out, err = run([FFMPEG, "-hide_banner", "-nostats", "-i", path,
                          "-af", "ebur128", "-f", "null", "-"], timeout=300)
    vals = re.findall(r"^\s*I:\s*(-?\d+(?:\.\d+)?)\s*LUFS", err or "", re.M)
    if not vals:
        return None
    v = float(vals[-1])
    return v if v > -60.0 else None


def normname(x):
    return re.sub(r"[\s\-_（）()\[\]【】·.．《》〈〉]", "", str(x)).lower()


def find_accompaniment(src_path):
    """同目录里找同名伴奏（如 大鱼伴奏.mp3 / 大鱼 (伴奏).mp3）。"""
    folder = os.path.dirname(os.path.abspath(src_path))
    base = normname(os.path.splitext(os.path.basename(src_path))[0])
    try:
        names = os.listdir(folder)
    except OSError:
        return None
    for name in names:
        ext = os.path.splitext(name)[1].lower()
        if ext not in AUDIO_EXTS:
            continue
        p = os.path.join(folder, name)
        if os.path.normcase(os.path.abspath(p)) == os.path.normcase(os.path.abspath(src_path)):
            continue
        n = normname(os.path.splitext(name)[0])
        if not any(k in n for k in ACC_KEYS):
            continue
        if base and base in n:
            return p
    return None


def free_ollama():
    """让 Ollama 把聊天/填词模型请出显存和内存，给嗓子引擎腾地方。"""
    try:
        with urllib.request.urlopen(OLLAMA + "/api/ps", timeout=5) as r:
            data = json.loads(r.read().decode("utf-8"))
        names = sorted({m.get("model") or m.get("name") for m in data.get("models", [])
                        if m.get("model") or m.get("name")})
        for n in names:
            req = urllib.request.Request(
                OLLAMA + "/api/generate",
                data=json.dumps({"model": n, "prompt": "", "keep_alive": 0}).encode("utf-8"),
                headers={"Content-Type": "application/json"},
            )
            try:
                urllib.request.urlopen(req, timeout=30).read()
            except Exception:
                pass
        if names:
            time.sleep(2.0)
        return names
    except Exception:
        return []


# ---------------------------------------------------------------- 原歌词参考（网易云）
UA = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36"


def _http_get(url, timeout=10.0):
    req = urllib.request.Request(url, headers={"User-Agent": UA, "Referer": "https://music.163.com/"})
    with urllib.request.urlopen(req, timeout=timeout) as r:
        return r.read()


def _script_stats(text):
    t = str(text or "")
    return (
        len(re.findall(r"[\u3040-\u30ff]", t)),
        len(re.findall(r"[\uac00-\ud7af]", t)),
        len(re.findall(r"[\u4e00-\u9fff]", t)),
        len(re.findall(r"[A-Za-z]", t)),
    )


def _lang_matches_lyrics(text, lang_code):
    """参考歌词的书写系统必须和识别出的原歌词语言一致，避免把同名中文歌的歌词当成日文歌的参考。"""
    lc = str(lang_code or "").lower()
    kana, hangul, cjk, latin = _script_stats(text)
    if lc.startswith("ja"):
        return kana >= 3 and (kana + cjk) > latin
    if lc.startswith("ko"):
        return hangul >= 3
    if lc.startswith("zh"):
        return cjk >= 5 and kana < max(3, cjk * 0.05)
    if lc.startswith("en"):
        return latin >= 20 and latin > cjk * 2
    return True


def _lyric_bigrams(text):
    t = re.sub(r"[^\u3040-\u30ff\u4e00-\u9fffA-Za-z\uac00-\ud7af]", "", str(text or ""))
    return {t[i:i + 2] for i in range(len(t) - 1)} if len(t) > 1 else set()


def _ref_similarity(ref_text, asr_text):
    """参考歌词相对 ASR 听写文本的二元组召回 / 精确率。真原词 recall 通常 ≥0.3，不同歌接近 0。"""
    a = _lyric_bigrams(asr_text)
    b = _lyric_bigrams(ref_text)
    if not a or not b:
        return 0.0, 0.0
    inter = len(a & b)
    return inter / len(a), inter / len(b)


def fetch_reference_lyrics(query, lang_code="", asr_text=""):
    """搜网易云取整首原歌词纯文本，给大模型当参考纠正听写错误；失败返回 None。

    会检查书写体系是否和原歌词语言一致、以及和 ASR 文本的相似度；
    多个候选里挑最像的一首，没有通过的候选就返回 None（宁可不给参考，也不给错词）。
    """
    q = str(query or "").strip()
    if not q:
        return None
    try:
        u = ("https://music.163.com/api/search/get/web?csrf_token=&s=%s&type=1&offset=0&total=true&limit=6"
             % urllib.parse.quote(q))
        d = json.loads(_http_get(u))
        songs = ((d.get("result") or {}).get("songs")) or []
        best = None
        for s in songs[:6]:
            sid = s.get("id")
            if not sid:
                continue
            name = str(s.get("name") or q)
            artist = " / ".join(str(a.get("name") or "") for a in (s.get("artists") or []))
            l = json.loads(_http_get("https://music.163.com/api/song/lyric?id=%s&lv=1&kv=1&tv=-1" % sid))
            raw = ((l.get("lrc") or {}).get("lyric")) or ""
            lines = []
            for line in raw.splitlines():
                line = re.sub(r"^\[[^\]]*\]\s*", "", line).strip()
                if not line:
                    continue
                if re.match(r"^(作词|作曲|编曲|词|曲|编曲|制作人|混音|母带|监制|出品|发行|OP|SP|Produced|Written|Composed|Arranged)\b", line):
                    continue
                lines.append(line)
            if not lines:
                continue
            ref_text = "\n".join(lines[:80])
            if lang_code and not _lang_matches_lyrics(ref_text, lang_code):
                log("adapt", "参考歌词跳过《%s》（%s）书写体系与识别语言 %s 不符" % (name, artist or "未知歌手", lang_code))
                continue
            rec, prec = _ref_similarity(ref_text, asr_text)
            # 片段试听时 ASR 只有一句两句，整首原词的 precision 天然很低（recall 仍高），
            # 所以短文本（二元组 < 30 个）只看召回，长文本仍要求 precision 兜底。
            _asr_bg = len(_lyric_bigrams(asr_text))
            if asr_text and (_asr_bg < 30 and rec < 0.4 or _asr_bg >= 30 and (rec < 0.15 or prec < 0.08)):
                log("adapt", "参考歌词跳过《%s》（%s）与识别文本相似度太低 recall=%.2f precision=%.2f" % (name, artist or "未知歌手", rec, prec))
                continue
            score = rec + prec
            if best is None or score > best[0]:
                best = (score, {"title": name, "artist": artist, "text": ref_text})
        return best[1] if best else None
    except Exception:
        return None


def align_ref_lines_to_units(units, ref_text):
    """把联网找到的原歌词对齐到各单元：整行 + 行内按空格切出的短句都当候选，
    每个单元挑二元组最像的一句（rec 优先、precision 兜底）；被别句用过的候选扣一点分，
    副歌重复句仍能复用。相似度不够的单元不返回，沿用 ASR 识别文本。返回 {unit_i: ref_line}。"""
    lines = [ln.strip() for ln in str(ref_text or "").splitlines() if ln.strip()]
    cands = []
    seen = set()
    for ln in lines:
        for x in [ln] + [q.strip() for q in re.split(r"\s+", ln) if q.strip()]:
            k = _lyric_bigrams(x)
            if len(k) < 2 or x in seen:
                continue
            seen.add(x)
            cands.append((x, k))
    out = {}
    if not cands:
        return out
    used = {}
    for it in units:
        a = _lyric_bigrams(it.get("orig", ""))
        if not a:
            continue
        best = None
        for x, b in cands:
            inter = len(a & b)
            rec = inter / len(a)
            prec = inter / len(b)
            if rec < 0.25 or prec < 0.15:
                continue
            score = rec * 0.7 + prec * 0.3 - (0.05 * used.get(x, 0))
            if best is None or score > best[0]:
                best = (score, x)
        if best:
            used[best[1]] = used.get(best[1], 0) + 1
            out[int(it["i"])] = best[1]
    return out
    for it in units:
        a = _lyric_bigrams(it.get("orig", ""))
        if not a:
            continue
        best = None
        for ln in lines:
            b = _lyric_bigrams(ln)
            if not b:
                continue
            inter = len(a & b)
            rec = inter / len(a)
            prec = inter / len(b)
            if rec < 0.25 or prec < 0.15:
                continue
            score = rec * 0.7 + prec * 0.3
            if best is None or score > best[0]:
                best = (score, ln)
        if best:
            out[int(it["i"])] = best[1]
    return out


# ---------------------------------------------------------------- GSV 逐句 TTS（带缓存与防串词校验）
def _load_mono_24k_from_bytes(raw, resample=True):
    x, sr = sf.read(io.BytesIO(raw), dtype="float64", always_2d=False)
    if x.ndim > 1:
        x = x.mean(axis=1)
    if resample and sr != SR:
        from math import gcd
        g = gcd(int(sr), SR)
        x = resample_poly(x, SR // g, int(sr) // g)
    return np.asarray(x, dtype=np.float64)


# ---------------------------------------------------------------- 嗓子独占标记 & 健康检查
_gsv_busy_stop = threading.Event()
_gsv_busy_since = 0.0


def _write_gsv_busy():
    try:
        d = os.path.dirname(GSV_BUSY_FILE)
        if d:
            os.makedirs(d, exist_ok=True)
        tmp = GSV_BUSY_FILE + ".tmp"
        with open(tmp, "w", encoding="utf-8") as f:
            json.dump({"owner": "song_cover", "pid": os.getpid(),
                       "since": _gsv_busy_since, "until": time.time() + GSV_BUSY_TTL}, f)
        os.replace(tmp, GSV_BUSY_FILE)
    except Exception:
        pass


def _clear_gsv_busy():
    try:
        with open(GSV_BUSY_FILE, encoding="utf-8") as f:
            info = json.load(f)
        if int(info.get("pid") or 0) == os.getpid():
            os.remove(GSV_BUSY_FILE)
    except Exception:
        pass


def acquire_gsv_busy():
    """翻唱开始：写独占标记并起心跳线程；进程退出时自动清除。"""
    global _gsv_busy_since
    _gsv_busy_since = time.time()
    _write_gsv_busy()
    atexit.register(_clear_gsv_busy)

    def _beat():
        while not _gsv_busy_stop.wait(30.0):
            _write_gsv_busy()

    threading.Thread(target=_beat, daemon=True).start()


def release_gsv_busy():
    _gsv_busy_stop.set()
    _clear_gsv_busy()


def _gsv_ready(timeout=3.0):
    try:
        with urllib.request.urlopen(GSV_URL + "/health", timeout=timeout) as r:
            body = r.read().decode("utf-8", "replace")
        try:
            data = json.loads(body)
            return bool(data.get("ready") is True or data.get("engine") == "ready")
        except Exception:
            return "ready" in body
    except Exception:
        return False


def restart_gsv_engine(reason="请求超时"):
    """嗓子引擎卡死：结束进程，由 AstrBot 的嗓子看门狗重新拉起，并等它就绪。"""
    log("tts", "嗓子引擎无响应（%s），结束进程交给看门狗重启…" % reason)
    try:
        subprocess.run(["taskkill", "/F", "/IM", "gsv_server.exe"], capture_output=True, timeout=30)
    except Exception as exc:
        log("tts", "结束嗓子进程失败：%s" % exc)
    t0 = time.time()
    while time.time() - t0 < 240:
        time.sleep(2.0)
        if _gsv_ready():
            time.sleep(1.0)
            log("tts", "嗓子引擎已恢复（%.0f 秒）" % (time.time() - t0))
            return True
    log("tts", "嗓子引擎 240 秒内没恢复")
    return False


def gsv_tts(text, voice_id, steps=8, cache_dir=TTS_CACHE, min_dur=None, max_dur=None, validator=None, attempts=4):
    """一整句中文 TTS（或单个音节）。校验时长，防止 GSV 偶发把参考音文本一起念出来（时长暴涨）。

    validator(x) 可选：额外内容校验（逐字演唱用来拒绝"有声音但全是气声/噪音、没有浊音"的坏结果）。
    翻唱时机器人语音已被独占标记挡住；若嗓子仍被 Ollama 抢资源/卡死：
    先卸下 Ollama 模型重试，请求超时则结束进程让看门狗重启引擎后继续。
    """
    os.makedirs(cache_dir, exist_ok=True)
    v = VOICES[voice_id]
    key = hashlib.sha1(("v2|%s|%s|%d" % (text, voice_id, steps)).encode("utf-8")).hexdigest()[:20]
    path = os.path.join(cache_dir, key + ".wav")
    n = max(1, len(re.findall(r"[\u4e00-\u9fff]", text)))
    lo = 0.08 * n if min_dur is None else float(min_dur)
    hi = 0.62 * n + 1.1 if max_dur is None else float(max_dur)

    def _check(x, d):
        if not (lo <= d <= hi):
            return "时长 %.2f 秒异常" % d
        if validator is not None and not validator(x):
            return "结果没有有效浊音"
        return ""

    if os.path.exists(path):
        raw = open(path, "rb").read()
        x = _load_mono_24k_from_bytes(raw)
        d = len(x) / float(SR)
        if not _check(x, d):
            return x
    base_seed = int(hashlib.sha1((text + voice_id).encode("utf-8")).hexdigest()[:6], 16)
    raw = None
    last_d = 0.0
    attempt = 0
    net_fail = 0
    restarted = 0
    attempts = max(1, int(attempts))
    while attempt < attempts:
        body = {
            "text": text, "text_lang": "zh", "text_split_method": "cut0", "media_type": "wav",
            "speed_factor": 1.0, "sample_steps": steps, "ref_audio_path": v["ref"],
            "prompt_lang": "zh", "prompt_text": v["prompt"],
            "temperature": 0.5 if attempt < 2 else 0.3, "top_k": 15, "top_p": 0.8,
            "repetition_penalty": 1.15, "seed": base_seed + attempt * 97,
        }
        req = urllib.request.Request(GSV_URL + "/tts", data=json.dumps(body, ensure_ascii=False).encode("utf-8"),
                                     headers={"content-type": "application/json"})
        try:
            with urllib.request.urlopen(req, timeout=GSV_TTS_TIMEOUT) as r:
                cand = r.read()
        except Exception as exc:
            msg = str(exc)
            is_timeout = isinstance(exc, (TimeoutError, socket.timeout)) or "timed out" in msg.lower()
            log("tts", "请求嗓子失败（%s）：%s" % (msg[:120], text))
            if is_timeout and restarted < 2:
                restarted += 1
                free_ollama()
                if restart_gsv_engine("请求超时"):
                    net_fail = 0
                    continue
            net_fail += 1
            if net_fail == 1:
                un = free_ollama()
                if un:
                    log("tts", "先让 Ollama 卸下模型：" + ", ".join(un))
            if net_fail >= 4:
                raise RuntimeError("嗓子引擎连续 %d 次请求失败（%s）：%s" % (net_fail, msg[:120], text))
            time.sleep(min(15.0, 3.0 * net_fail))
            continue
        net_fail = 0
        x0, sr0 = sf.read(io.BytesIO(cand), dtype="float64", always_2d=False)
        if x0.ndim > 1:
            x0 = x0.mean(axis=1)
        d0 = len(x0) / float(sr0)
        last_d = d0
        why = _check(x0, d0)
        if not why:
            raw = cand
            break
        log("tts", "第 %d 次%s，重试：%s" % (attempt + 1, why, text))
        attempt += 1
    if raw is None:
        raise RuntimeError("嗓子引擎连续 %d 次结果不合格（最后 %.2f 秒），无法合成：%s" % (attempts, last_d, text))
    tmp = path + ".part"
    with open(tmp, "wb") as f:
        f.write(raw)
    os.replace(tmp, path)
    return _load_mono_24k_from_bytes(raw)


# ---------------------------------------------------------------- 逐字演唱：拼音/同音字、音节 TTS、对齐、WORLD 换音高
_PINYIN_MAP = None
_HOMO_CACHE = {}


def _pinyin_map():
    global _PINYIN_MAP
    if _PINYIN_MAP is None:
        try:
            with open(PINYIN_MAP_PATH, "r", encoding="utf-8") as f:
                _PINYIN_MAP = json.load(f)
        except Exception as exc:
            log("syll", "读不到拼音映射表（%s），逐字演唱将退回整句方案" % str(exc)[:80])
            _PINYIN_MAP = {}
    return _PINYIN_MAP


def _norm_py(p):
    return str(p or "").strip().lower().replace("\u00fc", "v").replace("u:", "v")


def zh_syllables(text):
    """只取中文歌词里的汉字作为音节（标点/空格不要）。"""
    return [c for c in str(text or "") if "\u4e00" <= c <= "\u9fff"]


def _homophone_candidates(py, orig_ch=None):
    """给一个不带调拼音挑发音替身：优先单音字（避开多音字读错），后面带备选。

    嗓子对个别字（如「臣」「虚」）会只出气声不出浊音，主选失败时按备选顺次再试，
    最后退回原字。返回顺序即重试顺序，最多 5 个。
    """
    py = _norm_py(py)
    if not py:
        return [orig_ch] if orig_ch else []
    base = _HOMO_CACHE.get(py)
    if base is None:
        cands = _pinyin_map().get(py) or []
        mono = []
        try:
            from pypinyin import pinyin as _py_pinyin, Style
            for c in cands:
                rs = set(_norm_py(x) for x in (_py_pinyin(c, style=Style.NORMAL, heteronym=True)[0] or []))
                if rs == {py}:
                    mono.append(c)
        except Exception:
            mono = list(cands)
        base = mono or list(cands)
        _HOMO_CACHE[py] = base
    out = []
    for c in base[:4]:
        if c not in out:
            out.append(c)
    if orig_ch and orig_ch not in out:
        out.append(orig_ch)
    return out[:5]


def line_syllable_texts(zh):
    """把一句中文歌词拆成 [(原字, [同音字候选...])]：候选文本送给嗓子 TTS 逐字发音（按歌词上下文取拼音）。"""
    sylls = zh_syllables(zh)
    if not sylls:
        return []
    try:
        from pypinyin import lazy_pinyin
        pys = lazy_pinyin("".join(sylls))
    except Exception:
        pys = []
    if len(pys) != len(sylls):
        pys = [""] * len(sylls)
    return [(ch, _homophone_candidates(py, ch)) for ch, py in zip(sylls, pys)]


def merge_tiny_notes(notes, min_dur=0.14, max_gap=0.07):
    """把过短（< min_dur）的碎音符并进相邻音符：中文音节压到 0.08 秒会变成听不清的爆音，
    合并后时长给足，音高取较长的一段。返回新列表，不改原对象。"""
    if not notes:
        return []
    out = [dict(notes[0])]
    for n in notes[1:]:
        m = out[-1]
        gap = float(n["start"]) - float(m["end"])
        md = float(m.get("dur", float(m["end"]) - float(m["start"])))
        nd = float(n.get("dur", float(n["end"]) - float(n["start"])))
        if gap <= max_gap and (md < min_dur or nd < min_dur):
            if nd > md:
                m["midi"] = int(n["midi"])
            m["end"] = max(float(m["end"]), float(n["end"]))
            m["dur"] = round(float(m["end"]) - float(m["start"]), 3)
        else:
            out.append(dict(n))
    if len(out) > 1:
        a, b = out[-2], out[-1]
        bd = float(b.get("dur", float(b["end"]) - float(b["start"])))
        if bd < min_dur and float(b["start"]) - float(a["end"]) <= max_gap:
            a["end"] = max(float(a["end"]), float(b["end"]))
            a["dur"] = round(float(a["end"]) - float(a["start"]), 3)
            out.pop()
    return out


def align_syllables_to_notes(sylls, notes, max_mult=3, weights=None):
    """DTW 把 n 个音节对齐到 m 个音符（允许 1 字跨多音符的拖腔、多字挤 1 个音符），按实际演唱时间分配。

    weights 可选：每个音节在整句 TTS 里的自然时长（来自逐字对齐/Whisper），
    让对齐尽量均匀拉伸（每个字拉伸倍数接近），不再只按"第几个字"平均分。
    返回每个音节的唱法：[{"i": 音节序号, "segs": [{"midi","start","end"}, ...]}]（按时间顺序）。
    对不齐（字数远多于音符数等）返回空列表，由调用方退回整句方案。
    """
    n, m = len(sylls), len(notes)
    if n == 0 or m == 0:
        return []
    if not weights or len(weights) != n:
        weights = [1.0] * n
    tot_w = float(sum(max(1e-4, float(w)) for w in weights)) or 1.0
    wpref = [0.0]
    for w in weights:
        wpref.append(wpref[-1] + max(1e-4, float(w)) / tot_w)
    t0 = float(notes[0]["start"])
    t1 = float(notes[-1]["end"])
    span = max(1e-3, t1 - t0)
    bt = [t0] + [float(x["end"]) for x in notes]
    nfrac = [(bt[j] - t0) / span for j in range(m + 1)]
    INF = 1e18
    dp = [[INF] * (m + 1) for _ in range(n + 1)]
    par = [[None] * (m + 1) for _ in range(n + 1)]
    dp[0][0] = 0.0
    steps = [(1, 1)] + [(1, k) for k in range(2, max_mult + 1)] + [(k, 1) for k in range(2, max_mult + 1)]
    for i in range(n + 1):
        for j in range(m + 1):
            cur = dp[i][j]
            if cur >= INF:
                continue
            for di, dj in steps:
                ni, nj = i + di, j + dj
                if ni > n or nj > m:
                    continue
                cost = cur + ((wpref[ni] - nfrac[nj]) ** 2 + 0.004 * (di + dj - 2))
                if cost < dp[ni][nj]:
                    dp[ni][nj] = cost
                    par[ni][nj] = (i, j, di, dj)
    if dp[n][m] >= INF:
        return []
    path = []
    i, j = n, m
    while (i, j) != (0, 0):
        pi, pj, di, dj = par[i][j]
        path.append((pi, pj, di, dj))
        i, j = pi, pj
    path.reverse()
    out = []
    for (i0, j0, di, dj) in path:
        if di == 1:
            segs = [{"midi": int(x["midi"]), "start": float(x["start"]), "end": float(x["end"])}
                    for x in notes[j0:j0 + dj]]
            out.append({"i": i0, "segs": segs})
        else:  # dj == 1：几个字挤一个音符，按各自自然时长（首字略长）平分
            nt = notes[j0]
            a, b = float(nt["start"]), float(nt["end"])
            ws = [max(1e-3, float(weights[i0 + k])) for k in range(di)]
            ws[0] *= 1.12
            tot = sum(ws) or 1.0
            ws = [x / tot for x in ws]
            t = a
            for k in range(di):
                e = b if k == di - 1 else t + (b - a) * ws[k]
                out.append({"i": i0 + k, "segs": [{"midi": int(nt["midi"]), "start": t, "end": e}]})
                t = e
    out.sort(key=lambda x: x["i"])
    return out


def _http_json_call(url, payload=None, timeout=30.0):
    data = json.dumps(payload, ensure_ascii=False).encode("utf-8") if payload is not None else None
    req = urllib.request.Request(url, data=data, headers={"content-type": "application/json"} if data is not None else {})
    with urllib.request.urlopen(req, timeout=timeout) as r:
        return json.loads(r.read().decode("utf-8"))


def _syll_cache_path(text, voice_id, steps, cache_dir=SYLL_CACHE):
    key = hashlib.sha1(("v2|%s|%s|%d" % (text, voice_id, steps)).encode("utf-8")).hexdigest()[:20]
    return os.path.join(cache_dir, key + ".wav")


def _syllable_valid(x):
    """逐字演唱的音节校验：时长在合理范围，且至少有 8 帧浊音（TTS 偶尔只出气声/噪声，念不出来）。"""
    d = len(x) / float(SR)
    if not (SYLL_MIN_DUR <= d <= SYLL_MAX_DUR):
        return False
    xx = trim_sil(np.asarray(x, dtype=np.float64))
    if len(xx) < int(0.05 * SR):
        return False
    f0h, _ = pw.harvest(xx, SR, f0_floor=80.0, f0_ceil=1000.0, frame_period=FP)
    return int((f0h > 0).sum()) >= 8


def syllable_tts_batch(texts, voice_id, steps=8, cache_dir=SYLL_CACHE):
    """逐字合成单字音节音频：缓存 + 时长校验（0.10~1.25 秒）+ 失败重试/引擎重启。

    不用嗓子的 /batch：实测 119 个的批量任务第一项就卡死、十几分钟不出结果；
    逐个 /tts 稳定（每个约 7 秒），来自不同歌的同音节还能直接命中缓存。
    """
    uniq = []
    seen = set()
    for t in texts:
        if t and t not in seen:
            seen.add(t)
            uniq.append(t)
    os.makedirs(cache_dir, exist_ok=True)
    got = {}
    pending = []
    for t in uniq:
        path = _syll_cache_path(t, voice_id, steps, cache_dir)
        if os.path.exists(path):
            try:
                x = _load_mono_24k_from_bytes(open(path, "rb").read())
                if _syllable_valid(x):
                    got[t] = x
                    continue
            except Exception:
                pass
        pending.append(t)
    if not pending:
        return got
    log("syll", "需要新合成 %d 个音节（缓存命中 %d），逐个合成约每字 7 秒…" % (len(pending), len(got)))
    t_all = time.time()
    fails = []
    for k, t in enumerate(pending):
        try:
            got[t] = gsv_tts(t, voice_id, steps, cache_dir=cache_dir,
                             min_dur=SYLL_MIN_DUR, max_dur=SYLL_MAX_DUR, validator=_syllable_valid,
                             attempts=2)
        except Exception as exc:
            fails.append(t)
            log("syll", "单字合成失败（%s）：%s" % (str(exc)[:80], t))
        if (k + 1) % 10 == 0 or k + 1 == len(pending):
            log("syll", "音节进度 %d/%d，已用 %.0f 秒" % (k + 1, len(pending), time.time() - t_all))
    if fails:
        log("syll", "有 %d 个音节合成失败：%s" % (len(fails), "、".join(fails[:20])))
    return got


def _midi_to_hz(m):
    return 440.0 * (2.0 ** ((float(m) - 69.0) / 12.0))


def sing_syllable(x, segs, pitch=0, sr=SR):
    """把一个音节的 TTS 语音唱出来：辅音保持原速，元音拉长并锁定到音符音高。

    和"整句 TTS + 轻微变速 + 跟原唱平滑趋势移调"的区别：
      - 每个字的音高是稳定的音符平台（30ms 滑音衔接），长音加颤音，时值按原曲音符给足；
      - 辅音不被拉长，元音（WORLD 频谱包络保持音色）铺满音符时值。
    这样听起来是唱出来的，而不是跟着旋律念出来的。
    """
    x = trim_sil(np.asarray(x, dtype=np.float64))
    if len(x) < int(0.05 * sr):
        return None
    f0, t = pw.harvest(x, sr, f0_floor=80.0, f0_ceil=1000.0, frame_period=FP)
    T = len(f0)
    if T < 4:
        return None
    sp = pw.cheaptrick(x, f0, t, sr)
    ap = pw.d4c(x, f0, t, sr)
    v_idx = np.where(f0 > 0)[0]
    if len(v_idx) == 0:
        return None
    v0 = int(v_idx[0])          # 起始清辅音帧数
    if v0 > 0.45 * T:
        v0 = 0
    total = sum(max(0.02, float(s["end"]) - float(s["start"])) for s in segs)
    N = max(3, int(round(total / HOP_S)))
    # 输出帧 ← 源帧映射：辅音段 1:1（最多占 1/3），元音段线性拉伸填满剩余帧
    c_out = min(v0, int(N * 0.34))
    idx = np.empty(N, dtype=np.float64)
    if c_out > 0:
        idx[:c_out] = np.linspace(0.0, max(0.0, v0 - 1.0), c_out)
    if T - v0 <= 0:
        idx[c_out:] = T - 1
    else:
        idx[c_out:] = np.linspace(float(v0), float(T - 1), max(1, N - c_out))
    idx = np.clip(idx, 0.0, T - 1.0)
    ia = np.floor(idx).astype(int)
    ib = np.minimum(ia + 1, T - 1)
    fr = (idx - ia)
    sp_n = sp[ia] * (1 - fr)[:, None] + sp[ib] * fr[:, None]
    ap_n = ap[ia] * (1 - fr)[:, None] + ap[ib] * fr[:, None]
    f0_src = f0[ia] * (1 - fr) + f0[ib] * fr
    voiced_n = f0_src > 0
    # 音符音高平台（换音时 30ms 滑音）
    contour = np.zeros(N, dtype=np.float64)
    pos = 0
    prev_f = None
    for si, s in enumerate(segs):
        d = max(0.02, float(s["end"]) - float(s["start"]))
        k = (N - pos) if si == len(segs) - 1 else max(1, int(round(d / HOP_S)))
        k = max(1, min(k, N - pos))
        tgt = _midi_to_hz(int(s["midi"]) + int(pitch))
        seg_f = np.full(k, tgt, dtype=np.float64)
        if prev_f is not None and abs(tgt - prev_f) > 1e-3:
            g = min(k, max(1, int(round(0.03 / HOP_S))))
            if g > 1:
                frac = np.arange(g, dtype=np.float64) / float(g - 1)
                seg_f[:g] = prev_f * (tgt / prev_f) ** frac
        contour[pos:pos + k] = seg_f
        pos += k
        prev_f = tgt
    if pos < N:
        contour[pos:] = contour[pos - 1] if pos > 0 else 220.0
    # 长音颤音：0.28 秒后渐入，±22 音分，5.4Hz（短音节不受影响）
    tt = np.arange(N, dtype=np.float64) * HOP_S
    ramp = np.clip((tt - 0.28) / 0.35, 0.0, 1.0)
    contour = contour * (1.0 + 0.013 * ramp * np.sin(2.0 * np.pi * 5.4 * tt))
    f0_new = np.where(voiced_n, contour, 0.0)
    y = pw.synthesize(np.ascontiguousarray(f0_new), np.ascontiguousarray(sp_n), np.ascontiguousarray(ap_n), sr, FP)
    y = np.asarray(y, dtype=np.float64)
    want = int(round(total * sr))
    if len(y) < want:
        y = np.concatenate([y, np.zeros(want - len(y))])
    else:
        y = y[:want]
    rms = np.sqrt(np.mean(y ** 2)) + 1e-9
    y *= 0.10 / rms
    pk = float(np.max(np.abs(y)) + 1e-9)
    if pk > 0.95:
        y *= 0.95 / pk
    if len(y) > 4:
        y *= np.linspace(1.0, 0.9, len(y))   # 长音尾部略收，避免电子感
    f = int(round(0.004 * sr))
    if f > 1:
        y[:f] *= np.linspace(0, 1, f)
        y[-f:] *= np.linspace(1, 0, f)
    return y


# ---------------------------------------------------------------- 原唱 F0 轮廓 & 伴唱旋律
def load_vocals_for_analysis(voc_path):
    x, sr = sf.read(voc_path, dtype="float64", always_2d=False)
    if x.ndim > 1:
        x = x.mean(axis=1)
    if sr != SR:
        from math import gcd
        g = gcd(int(sr), SR)
        x = resample_poly(x, SR // g, int(sr) // g)
    return np.asarray(x, dtype=np.float64)


def orig_f0_contour(voc_path):
    """整条原唱人声的 F0（转 midi，10ms 一帧，去 vibrato 抖动），用于给中文词套旋律。"""
    x = load_vocals_for_analysis(voc_path)
    f0, t = pw.harvest(x, SR, f0_floor=80.0, f0_ceil=1000.0, frame_period=10.0)
    hop = int(SR * 0.01)
    rms = np.array([np.sqrt(np.mean(x[i * hop:(i + 1) * hop] ** 2)) if (i + 1) * hop <= len(x) else 0.0
                    for i in range(len(f0))])
    db = 20 * np.log10(rms + 1e-9)
    voiced = (f0 > 0) & (db > np.percentile(db, 99) - 35.0)
    midi = np.where(f0 > 0, 69 + 12 * np.log2(np.maximum(f0, 1e-6) / 440.0), np.nan)
    sm = np.full(len(f0), np.nan)
    for i in range(len(f0)):
        if voiced[i]:
            a, b = max(0, i - 2), min(len(f0), i + 3)
            seg = midi[a:b][voiced[a:b]]
            seg = seg[~np.isnan(seg)]
            if len(seg) >= 2:
                sm[i] = float(np.median(seg))
    return sm, t, voiced


def contour_at(sm, t_src, voiced_src, times):
    idx = np.where(voiced_src & ~np.isnan(sm))[0]
    if len(idx) == 0:
        return np.full(len(times), 62.0)
    return np.interp(times, t_src[idx], sm[idx])


def trim_sil(x, thr_ratio=0.03, pad=0.02):
    hop = int(0.01 * SR)
    n = len(x) // hop
    if n < 3:
        return x
    rms = np.sqrt(np.mean(x[:n * hop].reshape(n, hop) ** 2, axis=1))
    thr = max(rms.max() * thr_ratio, 1e-4)
    idx = np.where(rms > thr)[0]
    if len(idx) == 0:
        return x
    s = max(0, idx[0] * hop - int(pad * SR))
    e = min(len(x), (idx[-1] + 1) * hop + int(pad * SR))
    return x[s:e]


def _smooth_log_f0(f0, win=51):
    """对数域平滑 F0（保留 voiced 段，非 voiced 线性桥接），用于提取旋律趋势。"""
    f0 = np.asarray(f0, dtype=np.float64)
    v = f0 > 0
    if not v.any():
        return np.ones_like(f0)
    lf = np.log(np.maximum(f0, 1e-6))
    idx = np.where(v)[0]
    filled = np.interp(np.arange(len(f0)), idx, lf[idx])
    k = np.ones(int(win), dtype=np.float64) / float(win)
    pad = int(win) // 2
    sm = np.convolve(np.pad(filled, (pad, pad), mode="edge"), k, mode="valid")[:len(f0)]
    return np.exp(sm)


def render_sung_line(tts_x, span_s, span_e, sm, t_src, voiced_src, pitch=0, max_dur=None):
    """把一句自然的 TTS 语音放进原唱该句的时间窗，并让音高随原曲旋律起伏。

    清晰度优先的两条原则（对照实测：强制换原唱 F0 最糊，保留声调最好）：
      1. 不再把语音拉长成原唱那么慢：只在 [MIN_STRETCH, MAX_STRETCH] 内微调，宁可在句内留一点
         余白，也不把字拖糊；若放不下下一句前，可用 max_dur 进一步压缩。
      2. 不把 F0 整段替换成原唱旋律，而是保留 TTS 自身的声调轮廓，只按原曲旋律的平滑趋势
         做比例移调（f0 * ratio），这样旋律感和咬字兼得。
    """
    D = max(0.25, float(span_e) - float(span_s))
    x = trim_sil(np.asarray(tts_x, dtype=np.float64))
    if len(x) < int(0.06 * SR):
        return None
    f0, t = pw.harvest(x, SR, f0_floor=80.0, f0_ceil=1000.0, frame_period=FP)
    sp = pw.cheaptrick(x, f0, t, SR)
    ap = pw.d4c(x, f0, t, SR)
    Ns = len(f0)
    raw_dur = Ns * FP / 1000.0
    MIN_STRETCH, MAX_STRETCH = 0.90, 1.35
    st = max(MIN_STRETCH, min(MAX_STRETCH, D / max(raw_dur, 1e-3)))
    Nt = max(3, int(round(Ns * st)))
    if max_dur is not None and max_dur > 0.3:
        limit = int(round(float(max_dur) * 1000.0 / FP))
        if Nt > limit:
            Nt = max(3, limit)
            st = Nt / float(Ns)
    if Nt == Ns:
        sp_n, ap_n, f0_tts = sp, ap, f0
    else:
        src_idx = np.linspace(0, Ns - 1, Nt)
        ia = np.floor(src_idx).astype(int)
        ib = np.minimum(ia + 1, Ns - 1)
        frac = (src_idx - ia)[:, None]
        sp_n = sp[ia] * (1 - frac) + sp[ib] * frac
        ap_n = ap[ia] * (1 - frac) + ap[ib] * frac
        f0_tts = f0[ia] * (1 - frac[:, 0]) + f0[ib] * frac[:, 0]
    voiced_tts = f0_tts > 0
    tgt_times = span_s + np.arange(Nt) * (FP / 1000.0)
    midi_orig = contour_at(sm, t_src, voiced_src, tgt_times) + float(pitch)
    orig_f0 = 440.0 * (2.0 ** ((midi_orig - 69) / 12.0))
    orig_trend = _smooth_log_f0(orig_f0, 51)
    tts_trend = _smooth_log_f0(f0_tts, 51)
    ratio = np.clip(orig_trend / np.maximum(tts_trend, 1e-3), 0.65, 1.60)
    f0_new = np.where(voiced_tts, f0_tts * ratio, 0.0)
    y = pw.synthesize(np.ascontiguousarray(f0_new), np.ascontiguousarray(sp_n), np.ascontiguousarray(ap_n), SR, FP)
    y = np.asarray(y, dtype=np.float64)
    want = Nt * int(round(FP * SR / 1000.0))
    want = min(want, int(round(D * SR)))
    if len(y) < want:
        y = np.concatenate([y, np.zeros(want - len(y))])
    else:
        y = y[:want]
    rms = np.sqrt(np.mean(y ** 2)) + 1e-9
    y *= 0.10 / rms
    pk = float(np.max(np.abs(y)) + 1e-9)
    if pk > 0.95:
        y *= 0.95 / pk
    f = int(round(0.005 * SR))
    if f > 1:
        y[:f] *= np.linspace(0, 1, f)
        y[-f:] *= np.linspace(1, 0, f)
    return y


def _plan_contour(times, plan, pitch=0, glide_s=0.03, vib_after=0.28, vib_depth=0.013, vib_rate=5.4):
    """按逐字对齐结果（音符时间+MIDI）生成整句目标基频曲线（Hz）。

    每个字的音符是稳定平台；换音处 glide_s 内对数频率滑过去；音符内的长音渐入颤音。
    未被任何音符覆盖的帧沿用前一个音（开头则用后一个），保证整句都唱在调上。
    """
    segs = []
    for item in plan:
        for s in item["segs"]:
            segs.append((float(s["start"]), float(s["end"]), int(s["midi"]) + int(pitch)))
    if not segs:
        return None
    segs.sort(key=lambda z: z[0])
    n = len(times)
    tgt = np.full(n, np.nan)
    for k in range(n):
        tk = times[k]
        for a, b, m in segs:
            if a <= tk < b:
                tgt[k] = m
                break
    if np.isnan(tgt).all():
        return None
    last = None
    for k in range(n):
        if np.isnan(tgt[k]):
            if last is not None:
                tgt[k] = last
        else:
            last = tgt[k]
    first = next(float(tgt[k]) for k in range(n) if not np.isnan(tgt[k]))
    for k in range(n):
        if not np.isnan(tgt[k]):
            break
        tgt[k] = first
    f = 440.0 * (2.0 ** ((tgt - 69.0) / 12.0))
    # 换音滑音：边界后 glide_s 内从上一个音滑到新音
    out = f.copy()
    g = max(1, int(round(glide_s / max(HOP_S, 1e-3))))
    for k in range(1, n):
        if tgt[k] != tgt[k - 1]:
            prev_f = float(f[k - 1])
            cur_f = float(f[k])
            m = min(g, n - k)
            frac = (np.arange(m, dtype=np.float64) + 1.0) / float(g)
            out[k:k + m] = prev_f * (cur_f / prev_f) ** frac
    # 颤音：只加在音符覆盖的帧上，按音符内经过的时间渐入
    for a, b, m in segs:
        i0 = int(np.searchsorted(times, a, side="left"))
        i1 = int(np.searchsorted(times, b, side="left"))
        if i1 <= i0:
            continue
        local = times[i0:i1] - a
        gain = np.clip((local - vib_after) / 0.35, 0.0, 1.0)
        out[i0:i1] *= 1.0 + vib_depth * gain * np.sin(2.0 * np.pi * vib_rate * local)
    return out


def render_hybrid_line(tts_x, span_s, span_e, plan, pitch=0, max_dur=None, sr=SR):
    """混合唱法：保留整句 TTS 的自然咬字（辅音/元音衔接、共振峰原样），
    只把气嗓音的基频换成逐字对齐后的音符平台（滑音 + 长音颤音）。

    对比：
      - render_sung_line：音高只跟原曲平滑趋势做比例移调 → 吐字最清，但听着像跟着旋律念；
      - sing_syllable：单字合成再拼接 → 音高最准，但字与字断开、咬字变糊；
      - 本函数：一句 TTS 的频谱包络原封不动，帧级替换 F0 → 唱感与清晰度兼得。
    """
    D = max(0.25, float(span_e) - float(span_s))
    x = trim_sil(np.asarray(tts_x, dtype=np.float64))
    if len(x) < int(0.06 * sr):
        return None
    f0, t = pw.harvest(x, sr, f0_floor=80.0, f0_ceil=1000.0, frame_period=FP)
    if not (f0 > 0).any():
        return None
    sp = pw.cheaptrick(x, f0, t, sr)
    ap = pw.d4c(x, f0, t, sr)
    Ns = len(f0)
    raw_dur = Ns * FP / 1000.0
    MIN_STRETCH, MAX_STRETCH = 0.88, 1.35
    st = max(MIN_STRETCH, min(MAX_STRETCH, D / max(raw_dur, 1e-3)))
    Nt = max(3, int(round(Ns * st)))
    if max_dur is not None and max_dur > 0.3:
        limit = max(3, int(round(float(max_dur) * 1000.0 / FP)))
        if Nt > limit:
            Nt = limit
    if Nt == Ns:
        sp_n, ap_n, f0_tts = sp, ap, f0
    else:
        src_idx = np.linspace(0, Ns - 1, Nt)
        ia = np.floor(src_idx).astype(int)
        ib = np.minimum(ia + 1, Ns - 1)
        frac = (src_idx - ia)[:, None]
        sp_n = sp[ia] * (1 - frac) + sp[ib] * frac
        ap_n = ap[ia] * (1 - frac) + ap[ib] * frac
        f0_tts = f0[ia] * (1 - frac[:, 0]) + f0[ib] * frac[:, 0]
    voiced = f0_tts > 0
    times = span_s + np.arange(Nt) * HOP_S
    contour = _plan_contour(times, plan, pitch=pitch)
    if contour is None:
        return None
    f0_new = np.where(voiced, contour, 0.0)
    y = pw.synthesize(np.ascontiguousarray(f0_new), np.ascontiguousarray(sp_n), np.ascontiguousarray(ap_n), sr, FP)
    y = np.asarray(y, dtype=np.float64)
    want = min(Nt * int(round(FP * sr / 1000.0)), int(round(D * sr)))
    if len(y) < want:
        y = np.concatenate([y, np.zeros(want - len(y))])
    else:
        y = y[:want]
    rms = np.sqrt(np.mean(y ** 2)) + 1e-9
    y *= 0.10 / rms
    pk = float(np.max(np.abs(y)) + 1e-9)
    if pk > 0.95:
        y *= 0.95 / pk
    f = int(round(0.005 * sr))
    if f > 1:
        y[:f] *= np.linspace(0, 1, f)
        y[-f:] *= np.linspace(1, 0, f)
    return y


# ---------------------------------------------------------------- 逐字对齐拉伸唱法（warp）
def _tts_cache_key(text, voice_id, steps=8):
    key = hashlib.sha1(("v2|%s|%s|%d" % (text, voice_id, steps)).encode("utf-8")).hexdigest()[:20]
    return key, os.path.join(TTS_CACHE, key + ".wav")


def _fallback_bounds(wav_path, n):
    """Whisper 不可用时的退路：按整句 TTS 的语音区间均分给 n 个字。"""
    try:
        x = _load_mono_24k_from_bytes(open(wav_path, "rb").read())
        hop = int(0.01 * SR)
        m = len(x) // hop
        if m >= 2:
            env = np.sqrt(np.mean(x[:m * hop].reshape(m, hop) ** 2, axis=1))
            thr = max(float(env.max()) * 0.06, 1e-5)
            idx = np.where(env > thr)[0]
            a = idx[0] * 0.01 if len(idx) else 0.0
            b = (idx[-1] + 1) * 0.01 if len(idx) else len(x) / float(SR)
        else:
            a, b = 0.0, len(x) / float(SR)
    except Exception:
        a, b = 0.0, 3.0
    b = max(b, a + 0.2)
    return [[a + (b - a) * i / n, a + (b - a) * (i + 1) / n] for i in range(n)]


def ensure_syll_bounds(jobs, ok_map, voice_id, steps, work):
    """取每句每个字的 TTS 自然起止时间：缓存命中直接用，否则调 zh_align.py 批量 Whisper 对齐。"""
    os.makedirs(SYLL_BOUND_CACHE, exist_ok=True)
    out = {}
    missing = []
    for k, j in enumerate(jobs):
        if not ok_map.get(k):
            continue
        chars = zh_syllables(j["zh"])
        if not chars:
            continue
        txt = "".join(chars)
        key, wav = _tts_cache_key(j["zh"], voice_id, steps)
        cp = os.path.join(SYLL_BOUND_CACHE, key + ".json")
        b = None
        if os.path.exists(cp):
            try:
                d = json.load(open(cp, encoding="utf-8"))
                bs = d.get("bounds") or []
                if d.get("text") == txt and len(bs) == len(chars):
                    b = [[float(x[0]), float(x[1])] for x in bs]
            except Exception:
                b = None
        if b is not None:
            out[k] = b
        else:
            missing.append((k, key, wav, txt))
    if missing:
        items_path = os.path.join(work, "align_items.json")
        # 同歌词的行共用同一个 TTS 缓存 key：只对齐一次
        uniq = {}
        for k, key, wav, txt in missing:
            uniq.setdefault(key, {"k": k, "key": key, "wav": wav, "text": txt})
        log("sing", "Whisper 逐字时间对齐 %d 句（TTS 语音）…" % len(uniq))
        t0 = time.time()
        ok = False
        try:
            with open(items_path, "w", encoding="utf-8") as f:
                json.dump(list(uniq.values()), f, ensure_ascii=False)
            env = dict(os.environ)
            env.update({"PYTHONIOENCODING": "utf-8", "PYTHONUTF8": "1"})
            r = subprocess.run([ASTRBOT_PY, "-u", ZH_ALIGN_SCRIPT, "--items", items_path,
                                "--cache-dir", SYLL_BOUND_CACHE],
                               capture_output=True, text=True, encoding="utf-8", errors="replace",
                               timeout=ZH_ALIGN_TIMEOUT, env=env)
            if r.returncode == 0:
                ok = True
            else:
                log("sing", "逐字对齐脚本失败(rc=%d)：%s" % (r.returncode, (r.stderr or r.stdout or "")[-300:]))
        except Exception as exc:
            log("sing", "逐字对齐脚本异常：%s" % str(exc)[:140])
        log("sing", "Whisper 逐字对齐%s，用时 %.1f 秒" % ("完成" if ok else "失败，改用均匀切分", time.time() - t0))
        for k, key, wav, txt in missing:
            cp = os.path.join(SYLL_BOUND_CACHE, key + ".json")
            b = None
            if os.path.exists(cp):
                try:
                    d = json.load(open(cp, encoding="utf-8"))
                    bs = d.get("bounds") or []
                    if d.get("text") == txt and len(bs) == len(txt):
                        b = [[float(x[0]), float(x[1])] for x in bs]
                except Exception:
                    b = None
            if b is None:
                b = _fallback_bounds(wav, len(txt))
            out[k] = b
    return out


def _refine_syll_bounds(tts_x, bounds):
    """把字与字的分界吸附到 TTS 能量谷（辅音起音前最静处），修正 Whisper 边界 ±30ms 的偏差。

    只有谷值明显低于邻域（< 中位数 80%）才吸附，连续元音没谷就保留原边界，且不侵入两侧音节。
    """
    x = np.asarray(tts_x, dtype=np.float64)
    hop = int(0.005 * SR)
    m = len(x) // hop
    n = len(bounds)
    if m < 10 or n < 2:
        return bounds
    env = np.sqrt(np.mean(x[:m * hop].reshape(m, hop) ** 2, axis=1))
    ker = np.ones(3) / 3.0
    sm = np.convolve(env, ker, mode="same")
    out = [list(b) for b in bounds]
    for i in range(1, n):
        t = 0.5 * (out[i - 1][1] + out[i][0])
        lo_t = out[i - 1][0] + 0.035
        hi_t = out[i][1] - 0.035
        if lo_t >= hi_t:
            continue
        k = int(round(t / 0.005))
        w = int(round(0.032 / 0.005))
        lo = max(1, k - w)
        hi = min(m - 1, k + w + 1)
        if hi <= lo:
            continue
        seg = sm[lo:hi]
        j = int(np.argmin(seg))
        if seg[j] > 0.80 * float(np.median(seg)):
            continue                       # 没有明显能量谷，保留 Whisper 原边界
        t2 = (lo + j) * 0.005
        t2 = min(max(t2, lo_t), hi_t)
        out[i - 1][1] = t2
        out[i][0] = t2
    return out


def render_warped_line(tts_x, bounds, plan, pitch=0, sr=SR,
                       vib_depth=0.008, vib_after=0.32, glide_s=0.040, keep_nat=0.35, keep_clip=50.0,
                       keep_source_f0=False):
    """逐字对齐拉伸唱法：保留整句 TTS 的咬字/频谱包络，把每个字的时间拉伸到它对应的音符区间，
    帧级基频换成音符平台（换音滑音 + 长音颤音 + 保留少量 TTS 自然音高起伏），休止处留白。

    和旧 hybrid 的区别：旧版整句最多拉 1.35 倍、音高按原曲时间硬切，字和音符错位严重；
    这里每个字真正唱在它自己的音符上、长音够长、休止不硬唱。
    返回合成好的单声道波形（绝对时间对齐由调用方放到 line 起点），失败返回 None。
    """
    x = np.asarray(tts_x, dtype=np.float64)
    if len(x) < int(0.06 * sr):
        return None
    items = sorted(plan, key=lambda z: int(z.get("i", 0)))
    if not items or len(bounds) != len(items):
        return None
    f0, t = pw.harvest(x, sr, f0_floor=80.0, f0_ceil=1000.0, frame_period=FP)
    T = len(f0)
    if T < 4:
        return None
    sp = pw.cheaptrick(x, f0, t, sr)
    ap = pw.d4c(x, f0, t, sr)
    segs = []
    for it in items:
        for sg in it["segs"]:
            segs.append((float(sg["start"]), float(sg["end"]), int(sg["midi"]) + int(pitch)))
    segs.sort(key=lambda z: z[0])
    if not segs:
        return None
    t_first = segs[0][0]
    t_last = max(z[1] for z in segs)
    N = max(2, int(round((t_last - t_first) / HOP_S)) + 1)
    dim = sp.shape[1]
    sp_o = np.zeros((N, dim), dtype=np.float64)
    ap_o = np.ones((N, dim), dtype=np.float64)
    vo_o = np.zeros(N, dtype=bool)
    dev_o = np.zeros(N, dtype=np.float64)
    fs_o = np.zeros(N, dtype=np.float64)
    mid_t = np.full(N, np.nan)

    # 音符 → 输出帧（目标音高）
    seg_frames = []
    for (a, b, m) in segs:
        i0 = max(0, min(N, int(np.ceil((a - t_first) / HOP_S - 1e-6))))
        i1 = max(i0 + 1, min(N, int(np.ceil((b - t_first) / HOP_S - 1e-6))))
        mid_t[i0:i1] = m
        seg_frames.append((a, b, m, i0, i1))

    # 源字时间 → 源帧
    bnds = []
    for (s0, s1) in bounds:
        a = int(round(float(s0) / HOP_S))
        b = int(round(float(s1) / HOP_S))
        a = max(0, min(T - 1, a))
        b = max(a + 1, min(T, b))
        bnds.append((a, b))

    # 每个字：源帧 → 输出帧；辅音保持原速（最多占 38%），元音拉伸铺满
    spans = []
    for idx, it in enumerate(items):
        sy0, sy1 = bnds[idx]
        tgt_a = float(it["segs"][0]["start"])
        tgt_b = float(it["segs"][-1]["end"])
        O0 = max(0, min(N - 1, int(round((tgt_a - t_first) / HOP_S))))
        O1 = max(O0 + 1, min(N, int(round((tgt_b - t_first) / HOP_S))))
        L = O1 - O0
        spans.append((O0, O1))
        segf0 = f0[sy0:sy1]
        vidx = np.where(segf0 > 0)[0]
        if len(vidx) == 0:
            src = np.linspace(sy0, sy1 - 1, L)
        else:
            v0_abs = sy0 + int(vidx[0])
            v_end = sy0 + int(vidx[-1]) + 1          # 元音止于最后一个浊音帧，尾部的气声/清擦音不拉长
            # 字前可能带回声/呼吸底噪（有的 TTS 开头带 1 秒底噪）：辅音前导最多取元音前 80ms
            lead_max = int(round(0.08 / HOP_S))
            s0_eff = sy0 if (v0_abs - sy0) <= lead_max else max(sy0, v0_abs - lead_max)
            u_eff = v0_abs - s0_eff
            c_out = min(u_eff, max(1, int(round(0.45 * L)))) if u_eff > 0 else 0
            src = np.empty(L, dtype=np.float64)
            if c_out > 0:
                src[:c_out] = np.linspace(s0_eff, v0_abs - 1, c_out)
            rem = L - c_out
            Nv = max(1, v_end - v0_abs)
            if rem > 0:
                if Nv <= 1:
                    src[c_out:] = float(v0_abs)
                else:
                    S = rem / float(Nv)
                    if S <= 1.15:
                        src[c_out:] = np.linspace(v0_abs, v_end - 1, rem)
                    else:
                        # 元音保持法：辅音-元音过渡和复韵尾保持接近原速（避免整字被拉糊成电音），
                        # 多出来的时长集中放到元音稳定段拖长（像真人唱长音）
                        q = np.linspace(0.0, 1.0, Nv)
                        bell = np.exp(-0.5 * ((q - 0.50) / 0.24) ** 2)
                        rate = 1.0 + (S - 1.0) * bell / max(1e-9, float(np.mean(bell)))
                        gp = np.concatenate([[0.0], np.cumsum(0.5 * (rate[1:] + rate[:-1]))])
                        gp /= gp[-1]
                        src[c_out:] = v0_abs + np.interp(np.linspace(0.0, 1.0, rem), gp,
                                                         np.arange(Nv, dtype=np.float64))
        src = np.clip(src, 0.0, T - 1.0)
        ia = np.floor(src).astype(int)
        ib = np.minimum(ia + 1, T - 1)
        fr = src - ia
        sp_o[O0:O1] = sp[ia] * (1.0 - fr)[:, None] + sp[ib] * fr[:, None]
        ap_o[O0:O1] = ap[ia] * (1.0 - fr)[:, None] + ap[ib] * fr[:, None]
        fs = f0[ia] * (1.0 - fr) + f0[ib] * fr
        fs = np.where((f0[ia] > 0) & (f0[ib] == 0), f0[ia], fs)
        voiced = f0[ia] > 0                        # 不再要求相邻两帧都浊音（单帧掉 0 会开出静音洞）
        vo_o[O0:O1] = voiced
        fs_o[O0:O1] = fs
        medv = float(np.median(segf0[vidx])) if len(vidx) else 0.0
        if medv > 0:
            dv = 1200.0 * np.log2(np.maximum(fs, 1e-3) / medv)
            dev_o[O0:O1] = np.clip(dv, -keep_clip, keep_clip)
    # 字内取整造成的小缝（<=2 帧）前后值补上；字内有休止（>2 帧的 NaN 段）保持留白，不硬拖前音
    gap_frames = []
    for (O0, O1) in spans:
        seg = mid_t[O0:O1]
        if np.isnan(seg).any():
            k = 0
            L = len(seg)
            long_runs = []
            while k < L:
                if np.isnan(seg[k]):
                    j = k
                    while j < L and np.isnan(seg[j]):
                        j += 1
                    if j - k > 2:
                        long_runs.append((k, j))
                    k = j
                else:
                    k += 1
            last = None
            for k in range(L):
                if np.isnan(seg[k]):
                    if last is not None:
                        seg[k] = last
                else:
                    last = seg[k]
            first = next((v for v in seg if not np.isnan(v)), None)
            if first is not None:
                k = 0
                while k < L and np.isnan(seg[k]):
                    seg[k] = first
                    k += 1
            for (a, b) in long_runs:
                seg[a:b] = np.nan
                gap_frames.append((O0 + a, O0 + b))
            mid_t[O0:O1] = seg
    for (a, b) in gap_frames:
        sp_o[a:b] = 0.0
        ap_o[a:b] = 1.0
        vo_o[a:b] = False
        fs_o[a:b] = 0.0

    freq = np.full(N, np.nan)
    has = ~np.isnan(mid_t)
    freq[has] = 440.0 * (2.0 ** ((mid_t[has] - 69.0) / 12.0))

    # 换音滑音（只在同一字内/连续的相邻音符间；休止后重新起音不滑）
    g = max(1, int(round(glide_s / HOP_S)))
    k = 1
    while k < N:
        if has[k] and has[k - 1] and mid_t[k] != mid_t[k - 1]:
            # 找到这个新音符持续的帧数
            j = k
            while j < N and has[j] and mid_t[j] == mid_t[k]:
                j += 1
            mm = min(g, j - k)
            fp = 440.0 * (2.0 ** ((mid_t[k - 1] - 69.0) / 12.0))
            fc = 440.0 * (2.0 ** ((mid_t[k] - 69.0) / 12.0))
            fr_ = (np.arange(mm, dtype=np.float64) + 1.0) / float(g)
            freq[k:k + mm] = fp * (fc / fp) ** fr_
            k = j
        else:
            k += 1

    # 长音颤音：音符里 0.30s 后渐入，±17 音分，5.2~5.7Hz 每音符略有不同；音符尾 80ms 淡出
    for si, (a, b, m, i0, i1) in enumerate(seg_frames):
        if b - a < 0.20 or i1 <= i0:
            continue
        t_abs = t_first + np.arange(i0, i1, dtype=np.float64) * HOP_S
        local = t_abs - a
        gain = np.clip((local - vib_after) / 0.30, 0.0, 1.0)
        gain *= np.clip((b - t_abs) / 0.08, 0.0, 1.0)
        rate = 5.35 + 0.35 * (((si * 0.6180339) % 1.0) - 0.5)
        freq[i0:i1] = freq[i0:i1] * (1.0 + vib_depth * gain * np.sin(2.0 * np.pi * rate * local))

    # 保留 14% 的 TTS 自然音高起伏（避免逐帧死平板的电音感）
    with np.errstate(invalid="ignore"):
        freq = freq * (2.0 ** (keep_nat * dev_o / 1200.0))
    f0_o = np.where(vo_o & has & ~np.isnan(freq), freq, 0.0)
    if keep_source_f0:
        f0_o = np.where(vo_o & (fs_o > 0), fs_o, 0.0)
    f0_o = np.asarray(f0_o, dtype=np.float64)

    y = pw.synthesize(np.ascontiguousarray(f0_o), np.ascontiguousarray(sp_o), np.ascontiguousarray(ap_o), sr, FP)
    y = np.asarray(y, dtype=np.float64)
    want = int(round((t_last - t_first) * sr))
    if len(y) < want:
        y = np.concatenate([y, np.zeros(want - len(y))])
    else:
        y = y[:want]
    y = np.nan_to_num(y, nan=0.0, posinf=0.0, neginf=0.0)
    pk0 = float(np.max(np.abs(y)))
    if pk0 > 1e-9:
        act = np.abs(y) > 0.04 * pk0
        if int(act.sum()) > 10:
            rms = np.sqrt(np.mean(y[act] ** 2)) + 1e-9
            y *= 0.10 / rms
    pk = float(np.max(np.abs(y)) + 1e-9)
    if pk > 0.95:
        y *= 0.95 / pk
    f = int(round(0.005 * sr))
    if f > 1 and len(y) > 2 * f:
        y[:f] *= np.linspace(0, 1, f)
        y[-f:] *= np.linspace(1, 0, f)
    return y


# ---------------------------------------------------------------- 原唱断句 & 大模型填词
def extract_notes(voc_path, frame_ms=10.0):
    """从原唱人声轨里提取旋律音符/音节（音高平台 + 能量门限 + 平滑）。"""
    x = load_vocals_for_analysis(voc_path)
    f0, t = pw.harvest(x, SR, f0_floor=80.0, f0_ceil=1000.0, frame_period=frame_ms)
    T = len(f0)
    hop = int(SR * frame_ms / 1000.0)
    rms = np.zeros(T)
    for i in range(T):
        s = max(0, i * hop - hop // 2)
        e = min(len(x), s + hop * 2)
        if e > s:
            rms[i] = np.sqrt(np.mean(x[s:e] ** 2))
    db = 20 * np.log10(rms + 1e-9)
    gmax = float(np.percentile(db, 99))
    voiced = (f0 > 0) & (db > gmax - 35.0)
    midi = np.where(f0 > 0, 69 + 12 * np.log2(np.maximum(f0, 1e-6) / 440.0), np.nan)
    v = voiced.copy()
    i = 0
    while i < T:
        if not v[i]:
            j = i
            while j < T and not v[j]:
                j += 1
            if i > 0 and j < T and (j - i) <= 3:
                v[i:j] = True
            i = j
        else:
            i += 1
    mm = np.full(T, np.nan)
    for i in range(T):
        if v[i] and not np.isnan(midi[i]):
            a, b = max(0, i - 5), min(T, i + 6)
            seg = midi[a:b][v[a:b]]
            seg = seg[~np.isnan(seg)]
            if len(seg) >= 3:
                mm[i] = float(np.median(seg))
    segs = []
    i = 0
    while i < T:
        if np.isnan(mm[i]):
            i += 1
            continue
        pitches = [mm[i]]
        j = i + 1
        cur = float(np.median(pitches))
        while j < T and not np.isnan(mm[j]):
            if abs(mm[j] - cur) > 0.75:
                k = j
                cnt = 0
                while k < T and k < j + 8 and not np.isnan(mm[k]) and abs(mm[k] - cur) > 0.6:
                    cnt += 1
                    k += 1
                if cnt >= 6:
                    break
            pitches.append(mm[j])
            cur = float(np.median(pitches[-min(len(pitches), 10):]))
            j += 1
        segs.append([i, j, float(np.median(pitches))])
        i = j
    notes = []
    for (a, b, p) in segs:
        st = a * frame_ms / 1000.0
        en = b * frame_ms / 1000.0
        if en - st < 0.07:
            continue
        notes.append({"start": st, "end": en, "dur": en - st, "midi_raw": p})
    for k in range(1, len(notes) - 1):
        a, b, n = notes[k - 1], notes[k + 1], notes[k]
        if n["dur"] < 0.22 and n["midi_raw"] - a["midi_raw"] >= 5 and n["midi_raw"] - b["midi_raw"] >= 5:
            n["midi_raw"] = 0.5 * (a["midi_raw"] + b["midi_raw"])
        if n["midi_raw"] - a["midi_raw"] <= -5 and n["midi_raw"] - b["midi_raw"] <= -5:
            n["midi_raw"] = 0.5 * (a["midi_raw"] + b["midi_raw"])
    merged = []
    for n in notes:
        if merged:
            m = merged[-1]
            if n["start"] - m["end"] <= 0.08 and abs(n["midi_raw"] - m["midi_raw"]) <= 1.0 and (n["end"] - m["start"]) <= 2.2:
                w1 = m["end"] - m["start"]
                w2 = n["end"] - n["start"]
                m["midi_raw"] = (m["midi_raw"] * w1 + n["midi_raw"] * w2) / (w1 + w2)
                m["end"] = n["end"]
                m["dur"] = m["end"] - m["start"]
                continue
        merged.append(dict(n))
    out = []
    for n in merged:
        out.append({"start": round(n["start"], 3), "end": round(n["end"], 3), "dur": round(n["end"] - n["start"], 3),
                    "midi": int(round(n["midi_raw"]))})
    return out


def has_lyric_chars(text):
    return bool(re.search(r"[\u3040-\u30ff\u4e00-\u9fffA-Za-z\uac00-\ud7af]", str(text or "")))


def split_chunks(text):
    parts = re.split(r"[\s，,。.、;；!！?？/／|｜~～\-—…]+", str(text or "").strip())
    return [p for p in parts if p and has_lyric_chars(p)]


def split_subphrases(notes, gap=0.65):
    if not notes:
        return []
    subs = [[notes[0]]]
    for n in notes[1:]:
        if n["start"] - subs[-1][-1]["end"] > gap:
            subs.append([n])
        else:
            subs[-1].append(n)
    return subs


def split_subs_by_chunks(subs, chunks):
    """一个 ASR 段包含多个小句（空格或标点隔开）但演唱中间没停顿：按各小句字数比例把音符时间切给各小句。"""
    if len(subs) != 1 or len(chunks) < 2:
        return subs
    notes = list(subs[0])
    if not notes:
        return subs
    t0, t1 = notes[0]["start"], notes[-1]["end"]
    total = float(sum(len(c) for c in chunks)) or 1.0
    bounds = []
    acc = 0.0
    for c in chunks:
        acc += len(c)
        bounds.append(t0 + (t1 - t0) * acc / total)
    groups = []
    for n in notes:
        mid = 0.5 * (n["start"] + n["end"])
        k = 0
        while k < len(chunks) - 1 and mid >= bounds[k]:
            k += 1
        while len(groups) <= k:
            groups.append([])
        groups[k].append(n)
    if any(not g for g in groups):
        return subs
    return groups


_CREDIT_PATTERNS = [
    r"^ご視聴(いただき|頂き)?ありがとうござい(ました|ます)[。！!．.\s]*$",
    r"^(チャンネル登録|高評価|グッドボタン|コメント|概要欄).*$",
    r"^(谢谢|感谢|多谢|谢谢您|感谢您)(大家|你们|各位|你|您)?(的)?(观看|收看|收听|支持|关注)[。！!~～\s]*$",
    r"^(记得)?(点赞|订阅|关注|转发|收藏|评论|一键三连).*$",
    r"^(thanks?|thank you) for watching.*$",
    r"^(please )?(subscribe|like and subscribe|don'?t forget to subscribe).*$",
    r"^(see you|bye)[^a-z]*$",
]


def is_credit_line(text):
    """B 站下载的视频常带片尾口播/字幕（如「ご視聴ありがとうございました」「感谢观看」），不能当歌词唱。"""
    t = str(text or "").strip()
    if not t or len(t) > 30:
        return False
    for pat in _CREDIT_PATTERNS:
        if re.match(pat, t, re.I):
            return True
    return False


def merge_subs_to_chunks(subs, chunks):
    """ASR 一段里有多个小句、旋律小段数却对不上时，按小句字数比例把相邻小段合并成 len(chunks) 组。

    例：22 秒的段识别成「離れゆく 忘れかけた 遠い日のあの傷跡」3 小句，旋律却切出 5 小段，
    直接按 5 段分字会把中文切成「就 / 这样渐渐远 / 离快要遗 / 忘 / …」这种碎句；合并成 3 组后
    每小句一句中文、时间窗对齐得多。
    """
    if not subs or len(chunks) < 2 or len(subs) < len(chunks):
        return None
    total = float(sum(len(c) for c in chunks)) or 1.0
    t0 = subs[0][0]["start"]
    t1 = subs[-1][-1]["end"]
    bounds = []
    acc = 0.0
    for c in chunks[:-1]:
        acc += len(c)
        bounds.append(t0 + (t1 - t0) * acc / total)
    groups = [[] for _ in chunks]
    for sub in subs:
        mid = 0.5 * (sub[0]["start"] + sub[-1]["end"])
        k = 0
        while k < len(bounds) and mid >= bounds[k]:
            k += 1
        groups[k].extend(sub)
    if any(not g for g in groups):
        return None
    return groups


def _norm_lyric(text):
    return "".join(re.findall(r"[\u3040-\u30ff\u4e00-\u9fffA-Za-z\uac00-\ud7af]", str(text or "")))


def _word_char_times(seg):
    """把词级时间戳摊平成逐字时间轴，供小句与音符对齐。返回 (norm_text, [(s,e), ...]) 或 None。"""
    chars = []
    times = []
    for w in (seg.get("words") or []):
        wc = _norm_lyric(w.get("w"))
        if not wc:
            continue
        try:
            ws, we = float(w.get("s")), float(w.get("e"))
        except (TypeError, ValueError, KeyError):
            continue
        for ch in wc:
            chars.append(ch)
            times.append((ws, we))
    if not chars:
        return None
    return "".join(chars), times


def _chunk_spans_from_words(seg, chunks):
    """每个小句在原唱里的实际起止时间（来自词级时间戳）；对不上文本时返回 None。"""
    if len(chunks) < 2:
        return None
    parsed = _word_char_times(seg)
    if not parsed:
        return None
    full, times = parsed
    spans = []
    cursor = 0
    for c in chunks:
        nc = _norm_lyric(c)
        if not nc:
            return None
        pos = full.find(nc, cursor)
        if pos < 0:
            return None
        spans.append((times[pos][0], times[pos + len(nc) - 1][1]))
        cursor = pos + len(nc)
    return spans


def _split_chunk_by_subs(seg, subs, min_span=2.2):
    """单个长小句被旋律分成多段时，按词级时间戳把原句切成对应段数的短句（给大模型逐段译）。

    返回 [(文本, 音符子段), ...]；只有 1~2 个字且跨度很短的碎小段（常见于 Whisper 把某个词
    时间戳提前、落到上一句尾音上，如「儚」单独占 1.3 秒）把文本并到下一段，不单独成句。
    词级时间戳缺失或文本分不到词时返回 None。
    """
    words = seg.get("words") or []
    if len(subs) < 2 or not words:
        return None
    groups = [[] for _ in subs]
    for w in words:
        wt = str(w.get("w") or "")
        if not _norm_lyric(wt):
            continue
        try:
            ws, we = float(w.get("s")), float(w.get("e"))
        except (TypeError, ValueError, KeyError):
            return None
        mid = 0.5 * (ws + we)
        k = 0
        while k < len(subs) - 1 and mid >= 0.5 * (subs[k][-1]["end"] + subs[k + 1][0]["start"]):
            k += 1
        groups[k].append(wt)
    if any(not any(_norm_lyric(x) for x in g) for g in groups):
        return None
    res = []
    carry = ""
    for sub, grp in zip(subs, groups):
        txt = "".join(grp).strip()
        if carry:
            txt = (carry + txt).strip()
            carry = ""
        span = sub[-1]["end"] - sub[0]["start"]
        if len(_norm_lyric(txt)) <= 2 and span < min_span:
            carry = txt
            continue
        if not has_lyric_chars(txt):
            return None
        res.append((txt, sub))
    if carry:
        if not res:
            return None
        txt, sub = res[-1]
        res[-1] = ((txt + carry).strip(), sub)
    return res or None


def build_units(asr, notes):
    """把 ASR 段 + 音符整理成「译文单元」：每个单元一句中文、对应一个连续演唱时间窗。"""
    segs = []
    for s in asr.get("segments", []):
        if not has_lyric_chars(s.get("t")):
            continue
        if is_credit_line(s.get("t")):
            log("notes", "忽略疑似片尾/口播片段：[%.1f-%.1f] %s" % (s.get("s", 0), s.get("e", 0), s.get("t")))
            continue
        segs.append(s)
    groups = [[] for _ in segs]
    for n in notes:
        mid = 0.5 * (n["start"] + n["end"])
        for i, s in enumerate(segs):
            if s["s"] - 0.15 <= mid < s["e"] + 0.15:
                groups[i].append(n)
                break
    items = []  # 给大模型的列表
    plans = []  # 每项：{"kind":"unit","sub":[...]} 或 {"kind":"split","subs":[[...],[...]]}
    for seg, g in zip(segs, groups):
        if not g:
            continue
        subs = split_subphrases(g)
        chunks = split_chunks(seg["t"])
        # 优先用词级时间戳：每个小句实际唱在哪一段，音符就分给哪一段，不再按字数硬切
        word_spans = _chunk_spans_from_words(seg, chunks)
        if word_spans:
            bounds = [0.5 * (word_spans[i][1] + word_spans[i + 1][0]) for i in range(len(word_spans) - 1)]
            buckets = [[] for _ in chunks]
            for n in g:
                mid = 0.5 * (n["start"] + n["end"])
                k = 0
                while k < len(bounds) and mid >= bounds[k]:
                    k += 1
                buckets[k].append(n)
            if all(buckets):
                for c, sub in zip(chunks, buckets):
                    D = max(0.3, sub[-1]["end"] - sub[0]["start"])
                    items.append({"i": len(items), "orig": c, "n": max(3, min(26, int(round(3.7 * D))))})
                    plans.append({"kind": "unit", "sub": sub})
                continue
        # 一个小句被旋律拆成多段：用词级时间戳把原句切成多句，避免把中文按字数切碎
        if len(chunks) == 1 and len(subs) > 1:
            pairs = _split_chunk_by_subs(seg, subs)
            if pairs:
                for c, sub in pairs:
                    D = max(0.3, sub[-1]["end"] - sub[0]["start"])
                    items.append({"i": len(items), "orig": c, "n": max(3, min(26, int(round(3.7 * D))))})
                    plans.append({"kind": "unit", "sub": sub})
                continue
        if len(chunks) > 1 and len(subs) == 1 and len(chunks) <= 6:
            subs = split_subs_by_chunks(subs, chunks)
        elif len(chunks) > 1 and 1 < len(subs) != len(chunks) and len(chunks) <= 6:
            merged = merge_subs_to_chunks(subs, chunks)
            if merged:
                subs = merged
        if len(chunks) == len(subs) and len(subs) > 1:
            for c, sub in zip(chunks, subs):
                D = max(0.3, sub[-1]["end"] - sub[0]["start"])
                items.append({"i": len(items), "orig": c, "n": max(3, min(26, int(round(3.7 * D))))})
                plans.append({"kind": "unit", "sub": sub})
        else:
            orig = " ".join(chunks) if len(chunks) > 1 else str(seg["t"]).strip()
            D = max(0.3, g[-1]["end"] - g[0]["start"])
            items.append({"i": len(items), "orig": orig, "n": max(3, min(26, int(round(3.7 * D))))})
            plans.append({"kind": "split", "subs": subs})
    return items, plans


def _chat_model_names():
    """Ollama 里能对话的模型（capabilities 含 chat 或没标 capabilities 的）。embedding 模型不能拿来改词。"""
    try:
        with urllib.request.urlopen(OLLAMA + "/api/tags", timeout=5) as r:
            tags = json.loads(r.read().decode("utf-8"))
    except Exception:
        return []
    out = []
    for m in tags.get("models", []):
        name = m.get("name") or ""
        if not name:
            continue
        caps = m.get("capabilities")
        if caps is None or "chat" in caps:
            out.append(name)
    return out


def pick_llm_model(preferred=None):
    if preferred:
        return preferred
    env = os.environ.get("WHALELIFE_SING_LLM")
    if env:
        return env
    names = _chat_model_names()
    if not names:
        return ""
    try:
        with urllib.request.urlopen(OLLAMA + "/api/ps", timeout=5) as r:
            ps = json.loads(r.read().decode("utf-8"))
        ms = [m.get("name") for m in ps.get("models", []) if m.get("name") in names]
        if ms:
            return ms[0]
    except Exception:
        pass
    for cand in ("qwen4-swift:latest", "huihui_ai/Qwen4-abliterated:latest", "qwen3:8b", "qwen2.5:7b"):
        if cand in names:
            return cand
    return names[0]


def call_ollama(model, messages, timeout=900, num_predict=6000):
    body = {"model": model, "messages": messages, "stream": False, "think": False, "format": "json",
            "options": {"temperature": 0.5, "top_p": 0.9, "num_predict": num_predict}}
    req = urllib.request.Request(OLLAMA + "/api/chat", data=json.dumps(body).encode("utf-8"),
                                 headers={"content-type": "application/json"})
    with urllib.request.urlopen(req, timeout=timeout) as r:
        resp = json.loads(r.read().decode("utf-8"))
    return str((resp.get("message") or {}).get("content") or "")


def _clean_zh(s):
    return re.sub(r"[^\u4e00-\u9fff]", "", str(s or ""))


def _parse_lines_json(txt):
    txt = str(txt or "").strip()
    txt = re.sub(r"^```[a-zA-Z]*\s*|\s*```$", "", txt)
    try:
        j = json.loads(txt)
    except Exception:
        m = re.search(r"\{.*\}", txt, re.S)
        if not m:
            return {}
        try:
            j = json.loads(m.group(0))
        except Exception:
            return {}
    lines = j.get("lines") if isinstance(j, dict) else j
    out = {}
    if isinstance(lines, list):
        for k, it in enumerate(lines):
            if isinstance(it, dict):
                try:
                    idx = int(it.get("i", k))
                except Exception:
                    idx = k
                out[idx] = str(it.get("zh") or it.get("text") or "")
            elif isinstance(it, str):
                out[k] = it
    return out


def adapt_lyrics(items, meta, model, lang_code="ja", polish=True):
    """让本地大模型把每段原句译成可唱、口齿清晰的中文（或对中文原词做润色）。

    口齿清晰优先：n 是按该句演唱时长估算的目标字数（每秒约 3.7 字），要求用常用字、
    口语化、避免绕口；太短或太长的句子再做一轮扩写/精简（不改变大意）。
    """
    lang_name = LANG_NAMES.get(str(lang_code).lower(), str(lang_code or "外语"))
    title = meta.get("title") or "（未知）"
    artist = meta.get("artist") or ""
    ref = meta.get("ref_text") or ""
    is_zh = str(lang_code).lower().startswith("zh")
    clarity = (
        "口齿清晰要求（很重要）：\n"
        "- 用常用字和口语化表达，读起来顺口；避免生僻字、文言腔、四字成语堆叠。\n"
        "- 避免连续的同音字、相近声母/韵母连读（如“十指”“四十四”“实质”）和绕口词，必要时换个说法。\n"
        "- 句子以开口音、常见字结尾更清楚；不要为了凑字数堆同义词。\n"
    )
    count_rule = (
        "每行写 n 个汉字左右（n 是按该句演唱时长算出的目标字数，控制在 n-2 到 n+2 之间）。\n"
        "- 原句很短、n 较大时，可以在不改变原意的前提下把画面/情绪展开写清楚，把句子写满；"
        "但不得改变原意，不得加入原文没有的意象或新事件。\n"
        "- 原句很长、n 较小时，精简修饰、保留核心意思。\n"
    )
    if is_zh:
        sysmsg = (
            "你是专业填词人。下面是一首歌的中文歌词片段，请在不改变原意的前提下润色，让每一句更顺口、更好唱、更清晰。\n"
            "规则：\n"
            "1. 保留原句的主要意思和意象，不要大幅改写，不要凭空添加内容。\n"
            "2. 每行只保留汉字，不要标点、空格、字母、数字。\n"
            "3. " + count_rule + clarity +
            "只输出 JSON：{\"lines\":[{\"i\":0,\"zh\":\"...\"}]}，i 与输入一一对应，不要任何解释。\n"
        )
    elif polish:
        sysmsg = (
            "你是专业歌词译者，擅长把%s歌改写成自然、好唱、口齿清晰的中文歌词。\n"
            "规则：\n"
            "1. 准确理解原句意思（歌词常有省略、倒装和诗意表达，不要按字面硬译，也不要误读）。\n"
            "2. 译成自然、有歌词感的中文，保留原意和情绪；可以为了顺口、清晰和美感做润色。\n"
            "3. 每个片段输出一行中文：只保留汉字，不要标点、空格、字母、数字。\n"
            "4. " + count_rule +
            "5. " + clarity +
            "6. 如果提供了「原歌词参考」，它是准确的原文，可用来纠正片段里的听写错误。\n"
            "只输出 JSON：{\"lines\":[{\"i\":0,\"zh\":\"...\"}]}，i 与输入一一对应，不要任何解释。\n"
        ) % lang_name
    else:
        sysmsg = (
            "你是专业歌词译者，请把%s歌忠实地译成中文歌词，不要额外润色、不要添加原文没有的意象。\n"
            "规则：\n"
            "1. 忠实准确地传达原句意思，不要按字面硬译，也不要误读。\n"
            "2. 译成通顺的中文，只做为了让句子通顺所必需的调整，不追求辞藻。\n"
            "3. 每个片段输出一行中文：只保留汉字，不要标点、空格、字母、数字。\n"
            "4. 每行汉字数参考给定的 n（目标字数）：控制在 n-2 到 n+2 之间；可以用同义展开或精简来贴近 n，但不改变原意。\n"
            "5. " + clarity +
            "6. 如果提供了「原歌词参考」，它是准确的原文，可用来纠正片段里的听写错误。\n"
            "只输出 JSON：{\"lines\":[{\"i\":0,\"zh\":\"...\"}]}，i 与输入一一对应，不要任何解释。\n"
        ) % lang_name
    head = "歌曲：《%s》" % title + ("，演唱/作者：%s" % artist if artist else "") + "，原歌词语言：%s。\n" % lang_name
    if ref and not is_zh:
        head += "原歌词参考（整首，供核对）：\n" + ref[:2500] + "\n"
    user = head + "以下是需要处理的歌词片段（i=序号，orig=原句，n=目标汉字数）：\n" + "\n".join(
        json.dumps(it, ensure_ascii=False) for it in items)

    result = {}
    pending = list(items)
    last_err = ""
    for attempt in range(4):
        if not pending:
            break
        msgs = [{"role": "system", "content": sysmsg}, {"role": "user", "content": user}]
        if attempt > 0:
            msgs.append({"role": "assistant", "content": last_err["raw"] if isinstance(last_err, dict) else str(last_err)})
            msgs.append({"role": "user", "content": "上一次输出有问题：%s。请重新输出完整的 JSON（包含所有 i），只输出 JSON。" % (
                last_err.get("why") if isinstance(last_err, dict) else "格式或内容缺失")})
        try:
            raw = call_ollama(model, msgs)
        except Exception as exc:
            log("adapt", "大模型调用失败：%s" % exc)
            raise RuntimeError("大模型调用失败：%s" % exc)
        parsed = _parse_lines_json(raw)
        why = []
        for it in pending:
            if it["i"] not in parsed or not _clean_zh(parsed.get(it["i"])):
                why.append(it["i"])
        for k, v in parsed.items():
            z = _clean_zh(v)
            if z and k not in result:
                result[k] = z
        pending = [it for it in pending if it["i"] not in result]
        if not pending:
            break
        last_err = {"raw": raw[:6000], "why": "缺少或为空的序号：%s" % why}
        log("adapt", "大模型输出缺行 %s，重试（第 %d 轮）" % (why, attempt + 1))
    result = {it["i"]: result.get(it["i"], "") for it in items}
    if polish:
        result = _fit_lyrics_length(result, items, model, is_zh)
    return result


def _fit_lyrics_length(result, items, model, is_zh=True, tol=4):
    """把明显过短/过长的歌词向目标字数靠拢（扩写/精简，保持大意），只改一次。"""
    todo = []
    for it in items:
        zh = result.get(it["i"], "")
        n = int(it.get("n") or 0)
        if not zh or n <= 0:
            continue
        L = len(zh)
        if L < n - tol:
            todo.append({"i": it["i"], "zh": zh, "n": n, "act": "扩写"})
        elif L > n + tol + 2:
            todo.append({"i": it["i"], "zh": zh, "n": n, "act": "精简"})
    if not todo:
        return result
    sysmsg = (
        "你是专业歌词编辑。下面每句给出当前中文歌词、目标字数 n 和动作（扩写/精简）。\n"
        "规则：\n"
        "1. 动作“扩写”：在不改变原意的前提下，把当前句展开到约 n 个汉字（n-2 到 n+2）；"
        "可以补充修饰、细节和语气，但不得改变原意、不得添加无关的新意象或新事件。\n"
        "2. 动作“精简”：在不改变原意的前提下，把当前句压缩到约 n 个汉字（n-2 到 n+2），去掉重复修饰，保留核心。\n"
        "3. 用词口语化、读音清楚：常用字为主，避免生僻字、连续同音字和绕口词。\n"
        "4. 每行只保留汉字，不要标点、空格、字母、数字。\n"
        "只输出 JSON：{\"lines\":[{\"i\":0,\"zh\":\"...\"}]}，i 与输入一一对应，不要任何解释。\n"
    )
    user = "需要调整的句子：\n" + "\n".join(json.dumps(t, ensure_ascii=False) for t in todo)
    try:
        raw = call_ollama(model, [{"role": "system", "content": sysmsg}, {"role": "user", "content": user}])
        parsed = _parse_lines_json(raw)
    except Exception as exc:
        log("adapt", "长度调整调用失败（保留原句）：%s" % exc)
        return result
    by_i = {it["i"]: it for it in items}
    changed = 0
    for t in todo:
        z = _clean_zh(parsed.get(t["i"], ""))
        if not z:
            continue
        n = t["n"]
        old = t["zh"]
        if abs(len(z) - n) <= abs(len(old) - n) + 1:
            result[t["i"]] = z
            changed += 1
            log("adapt", "字数调整 %s：「%s」→「%s」（%d→%d 字，目标 %d）" % (
                t["act"], old, z, len(old), len(z), n))
    log("adapt", "字数调整完成：%d/%d 句" % (changed, len(todo)))
    return result


def allocate_chars(text, weights):
    """把一行中文按权重切成若干段（用于一个 ASR 段里有多句、但原文没分开译的情况）。"""
    M = len(text)
    if not weights:
        return []
    if len(weights) == 1:
        return [text]
    W = float(sum(weights)) or 1.0
    alloc = []
    acc = 0.0
    prev = 0
    for k, w in enumerate(weights):
        acc += w
        cut = M if k == len(weights) - 1 else int(round(M * acc / W))
        cut = max(prev, min(M, cut))
        alloc.append(cut - prev)
        prev = cut
    # 保证每段至少 1 个字
    i = 0
    while i < len(alloc):
        if alloc[i] == 0:
            j = max(range(len(alloc)), key=lambda q: alloc[q])
            if alloc[j] > 1:
                alloc[j] -= 1
                alloc[i] += 1
        i += 1
    parts = []
    pos = 0
    for a in alloc:
        parts.append(text[pos:pos + a])
        pos += a
    return parts


# ---------------------------------------------------------------- 主流程
def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--input", required=True)
    ap.add_argument("--out", required=True)
    ap.add_argument("--voice", default="futiya")
    ap.add_argument("--pitch", type=int, default=0)
    ap.add_argument("--steps", type=int, default=8)
    # 中文翻唱默认人声比伴奏低 3 LU：伴奏略高于人声，同时保住歌词可懂度
    # （实测伴奏密的歌 -6 dB 会把人声埋掉，回读召回 0.10；-3 dB 约 0.30，可再按口味在 -2~-6 调）
    ap.add_argument("--vocal-offset-db", type=float, default=-2.0)
    ap.add_argument("--sing-mode", default="hybrid", choices=["warp", "hybrid", "syllable", "line"],
                    help="唱法：warp=整句咬字+逐字对齐音符逐字拉伸（默认）；hybrid=整句咬字+按原曲时间硬换音高；"
                         "syllable=单字拼接逐字唱；line=整句只跟旋律趋势移调")
    ap.add_argument("--lang", default="auto")
    ap.add_argument("--title", default="")
    ap.add_argument("--llm-model", default="")
    ap.add_argument("--work-dir", default=None)
    ap.add_argument("--keep-work", action="store_true")
    ap.add_argument("--no-free", action="store_true")
    ap.add_argument("--no-llm", action="store_true")
    ap.add_argument("--no-polish", action="store_true", help="不润色：中文原词照用、外语歌只做忠实直译")
    ap.add_argument("--lyrics-json", default="", help="跳过识别/填词，直接用之前存好的 units 文件（调试用）")
    ap.add_argument("--lyrics-draft", default="", help="歌词草稿 JSON 路径：先出词停在这儿给人看/改，下次带同一路径再合成")
    ap.add_argument("--draft-only", action="store_true", help="只做到歌词草稿就停（写出 --lyrics-draft 后退出）")
    ap.add_argument("--remix-only", action="store_true", help="只重混音：跳过转码、分离、识别和合成，用上次合成好的中文干声和伴奏重新混（只改混音参数时用）")
    ap.add_argument("--text", default="", help="直接指定每句中文歌词，用 | 分隔（调试用）")
    ap.add_argument("--start", type=float, default=0.0, help="片段起点（秒），0 = 从头")
    ap.add_argument("--duration", type=float, default=0.0, help="只取这么多秒（秒），0 = 整首")
    ap.add_argument("--sep-model", default="htdemucs")
    ap.add_argument("--accompaniment", default="")
    args = ap.parse_args()

    acquire_gsv_busy()  # 翻唱期间挡住机器人语音，把嗓子留出来
    t_all = time.time()
    inp = os.path.abspath(args.input)
    out = os.path.abspath(args.out)
    if not os.path.isfile(inp):
        raise SystemExit("找不到输入音频：" + inp)
    os.makedirs(os.path.dirname(out), exist_ok=True)
    work = os.path.abspath(args.work_dir) if args.work_dir else os.path.splitext(out)[0] + "_work"
    os.makedirs(work, exist_ok=True)
    _want = str(args.voice).strip().lower()
    voice_id = VOICE_ALIASES.get(_want, _want if _want in VOICES else ("futiya" if "futiya" in VOICES else next(iter(VOICES), "")))
    vinfo = VOICES[voice_id]
    if not vinfo.get("ref") or not os.path.isfile(vinfo["ref"]):
        raise SystemExit("找不到音色「%s」的参考音：%s（在嗓子配置里加这条音色，或在「翻唱」设置里配置 refs_dir）" % (voice_id, vinfo.get("ref") or "（空）"))
    pitch = max(-12, min(12, int(args.pitch)))
    offset_db = max(-12.0, min(0.0, float(args.vocal_offset_db)))
    steps = max(4, min(32, int(args.steps)))

    sing_mode = getattr(args, "sing_mode", "hybrid")
    reused_sing = False
    zh_voc_44 = ""
    jobs = []
    no_acc = False
    acc = ""
    dur = 0.0
    if not args.text and args.lyrics_draft and os.path.isfile(args.lyrics_draft):
        # 歌词草稿在（上次出过词/唱过）：先按草稿查中文干声缓存，命中就只重混音（跳过转码、分离、识别、合成）
        try:
            _dj0 = json.load(open(args.lyrics_draft, encoding="utf-8"))
            _us = _dj0.get("units") or []
            _uz = [[int(u.get("i", k)), _clean_zh(u.get("zh", ""))] for k, u in enumerate(_us)]
        except Exception:
            _us, _uz = [], []
        if _uz:
            _ck0 = zh_cache_key(inp, voice_id, pitch, steps, sing_mode, args.start, args.duration, _uz)
            _cd0 = os.path.join(COVER_CACHE, "zh", _ck0)
            _cv0 = os.path.join(_cd0, "zh_voc_44.wav")
            _ca0 = os.path.join(_cd0, "acc.wav")
            if os.path.isfile(_cv0) and os.path.isfile(_ca0):
                reused_sing = True
                zh_voc_44 = _cv0
                acc = _ca0
                dur = duration_of(_ca0)
                try:
                    no_acc = bool(json.load(open(os.path.join(_cd0, "meta.json"), encoding="utf-8")).get("no_acc"))
                except Exception:
                    no_acc = False
                jobs = [{"zh": _clean_zh(u.get("zh", "")), "orig": str(u.get("orig") or ""), "s": 0.0, "e": 0.0} for u in _us]
                log("cache", "命中中文干声缓存（同歌词/音色/移调/步数/片段）：跳过转码、分离、识别和合成，只重混音")
    if args.remix_only and not reused_sing:
        raise SystemExit("没有可复用的中文干声缓存（同歌词、音色、移调、步数、片段要先完整唱过一次）；先去掉 remix_only 跑一次")

    if not reused_sing:
        # 1) 转码
        src_wav = os.path.join(work, "source.wav")
        if args.start > 0 or args.duration > 0:
            log("prep", "转码并截取片段：从 %.1f 秒起，取 %.1f 秒" % (args.start, args.duration))
            to_wav(inp, src_wav, 2, args.start, args.duration)
        elif os.path.normcase(os.path.abspath(inp)) != os.path.normcase(os.path.abspath(src_wav)):
            log("prep", "转码为 44.1kHz 立体声 WAV…")
            to_wav(inp, src_wav, 2)
        else:
            log("prep", "输入就是工作目录里的 source.wav，跳过转码")
        dur = duration_of(src_wav)
        log("prep", "音频时长 %.1f 秒" % dur)

        # 2) demucs 分离（中文翻唱需要伴奏轨和原唱人声轨）
        sep_dir = os.path.join(work, "sep")
        voc = os.path.join(sep_dir, args.sep_model, "source", "vocals.wav")
        acc = os.path.join(sep_dir, args.sep_model, "source", "no_vocals.wav")
        need_sep = not (os.path.isfile(voc) and os.path.isfile(acc))
        if need_sep:
            log("separate", "demucs 分离人声与伴奏（模型 %s）…" % args.sep_model)
            t1 = time.time()
            sep_env = dict(os.environ)
            sep_env.update({"HF_HUB_OFFLINE": "1", "TRANSFORMERS_OFFLINE": "1", "PYTHONIOENCODING": "utf-8"})
            code, so, se = run([SEEDVC_PY, "-m", "demucs", "-n", args.sep_model, "--two-stems", "vocals",
                                "-o", sep_dir, src_wav], cwd=SEEDVC_ROOT, timeout=3600, env=sep_env)
            if code != 0:
                raise RuntimeError("demucs 分离失败：" + (se or so)[-500:])
            log("separate", "分离完成，用时 %.1f 秒" % (time.time() - t1))
        else:
            log("separate", "复用已有分离结果")

        no_acc = False
        acc_db_mean = mean_volume_db(acc)
        if args.accompaniment and os.path.isfile(args.accompaniment):
            to_wav(args.accompaniment, acc, 2)
            log("separate", "使用指定伴奏：%s" % os.path.basename(args.accompaniment))
        elif acc_db_mean is None or acc_db_mean < -50.0:
            alt = find_accompaniment(inp)
            if alt:
                to_wav(alt, acc, 2, args.start, args.duration)
                log("separate", "原曲里没检出伴奏，改用同目录伴奏文件：%s" % os.path.basename(alt))
            else:
                no_acc = True
                log("separate", "注意：这首歌是清唱素材，没有伴奏，成品只有中文人声。")

        jobs = []  # {"zh","orig","s","e"}
        lang_code = "ja"
        if args.lyrics_json:
            # 调试/重跑：直接复用之前存好的逐句任务（work/zh_jobs.json），跳过 ASR、断句和填词
            lj = json.load(open(args.lyrics_json, encoding="utf-8"))
            for j in lj if isinstance(lj, list) else []:
                zh = _clean_zh(j.get("zh", ""))
                if zh:
                    jobs.append({"zh": zh, "orig": str(j.get("orig") or ""), "s": float(j["s"]), "e": float(j["e"])})
            log("lyrics", "复用已有逐句歌词：%s（%d 句）" % (args.lyrics_json, len(jobs)))
        elif args.lyrics_draft and os.path.isfile(args.lyrics_draft) and not args.draft_only:
            # 用上一轮存下的歌词草稿（zh 可能被人改过），跳过 ASR/断句/填词
            dj = json.load(open(args.lyrics_draft, encoding="utf-8"))
            units_per_item = dj.get("units") or []
            plans = dj.get("plans") or []
            lang_code = str(dj.get("lang") or "ja")
            if not units_per_item or len(units_per_item) != len(plans):
                raise RuntimeError("歌词草稿内容不对：" + args.lyrics_draft)
            zh_by_item = {int(u["i"]): _clean_zh(u.get("zh", "")) for u in units_per_item}
            log("lyrics", "使用歌词草稿：%s（%d 句）" % (args.lyrics_draft, len(units_per_item)))
            if args.text:
                parts = [p for p in re.split(r"[|｜\n]+", args.text) if _clean_zh(p)]
                for k, it in enumerate(units_per_item):
                    zh_by_item[it["i"]] = _clean_zh(parts[k]) if k < len(parts) else ""
                log("lyrics", "按传入的中文歌词覆盖 %d 句" % len(parts))
            try:
                for u in dj.get("units") or []:
                    u["zh"] = zh_by_item.get(int(u.get("i", -1)), u.get("zh", ""))
                json.dump(dj, open(args.lyrics_draft, "w", encoding="utf-8"), ensure_ascii=False)
            except Exception:
                pass
        else:
            # 3) 识别原歌词（带时间戳）
            asr_json = os.path.join(work, "asr.json")
            asr = None
            if os.path.isfile(asr_json):
                try:
                    asr = json.load(open(asr_json, encoding="utf-8"))
                except Exception:
                    asr = None
            if asr is None:
                log("asr", "识别原唱人声里的歌词…")
                t1 = time.time()
                env = dict(os.environ)
                env.update({"PYTHONIOENCODING": "utf-8", "PYTHONUTF8": "1", "HF_HUB_OFFLINE": "1"})
                code, so, se = run([ASTRBOT_PY, ASR_SCRIPT, voc, asr_json, "--lang", str(args.lang or "auto")], timeout=1800, env=env)
                if code != 0 or not os.path.isfile(asr_json):
                    raise RuntimeError("歌词识别失败：" + (se or so)[-400:])
                asr = json.load(open(asr_json, encoding="utf-8"))
            lang_code = str(asr.get("lang") or "ja").lower()
            log("asr", "原歌词语言：%s，%d 个片段" % (lang_code, len(asr.get("segments") or [])))
            for s in asr.get("segments") or []:
                log("asr", "  [%5.1f-%5.1f] %s" % (s["s"], s["e"], s["t"]))

            # 4) 断句 + 原唱旋律
            notes = None
            notes_json = os.path.join(work, "notes.json")
            if os.path.isfile(notes_json):
                try:
                    notes = json.load(open(notes_json, encoding="utf-8"))
                except Exception:
                    notes = None
            if notes is None:
                log("notes", "分析原唱旋律与断句…")
                t1 = time.time()
                notes = extract_notes(voc)
                json.dump(notes, open(notes_json, "w", encoding="utf-8"), ensure_ascii=False)
                log("notes", "检出 %d 个旋律音节，用时 %.1f 秒" % (len(notes), time.time() - t1))
            units_per_item, plans = build_units(asr, notes)
            log("notes", "整理出 %d 个译文单元 / %d 个原唱句" % (len(units_per_item), len(plans)))

            # 4.5) 联网核对原歌词（中文歌也找）：拿原词纠正识别听写，找不到退回 ASR
            title_query = args.title or os.path.splitext(os.path.basename(inp))[0]
            asr_text = " ".join(it["orig"] for it in units_per_item)
            ref = None
            if not args.text and asr_text.strip():
                log("adapt", "联网核对原歌词（网易云）…")
                ref = fetch_reference_lyrics(title_query, lang_code, asr_text)
                if ref:
                    log("adapt", "找到参考歌词：《%s》 %s（%d 行）" % (ref["title"], ref["artist"], len(ref["text"].splitlines())))
                    mapped = align_ref_lines_to_units(units_per_item, ref["text"])
                    n_changed = 0
                    for it in units_per_item:
                        r = mapped.get(int(it["i"]))
                        if r and r != it["orig"]:
                            it.setdefault("asr", it["orig"])
                            it["orig"] = r
                            n_changed += 1
                    log("adapt", "参考歌词对齐到 %d/%d 句（改动 %d 句）" % (len(mapped), len(units_per_item), n_changed))
                else:
                    log("adapt", "没找到可信的参考歌词，沿用识别结果")

            # 5) 填词（大模型）：翻译成可唱中文 / 中文原词润色
            zh_by_item = {}
            if args.text:
                parts = [p for p in re.split(r"[|｜\n]+", args.text) if _clean_zh(p)]
                for k, it in enumerate(units_per_item):
                    zh_by_item[it["i"]] = _clean_zh(parts[k]) if k < len(parts) else ""
            elif args.no_llm:
                for it in units_per_item:
                    zh_by_item[it["i"]] = _clean_zh(it["orig"]) if lang_code.startswith("zh") else ""
            elif args.no_polish and lang_code.startswith("zh"):
                # 不润色且原词就是中文：直接用识别到的原词
                for it in units_per_item:
                    zh_by_item[it["i"]] = _clean_zh(it["orig"])
                log("adapt", "不润色：直接使用原中文歌词（%d 句）" % len(zh_by_item))
            else:
                if not args.no_free:
                    un = free_ollama()
                    log("vram", "先让 Ollama 卸下模型：" + (", ".join(un) if un else "（无模型常驻）"))
                meta = {"title": (ref or {}).get("title") or title_query, "artist": (ref or {}).get("artist") or "",
                        "ref_text": (ref or {}).get("text") or ""}
                model = pick_llm_model(args.llm_model or None)
                if not model:
                    raise RuntimeError("本机 Ollama 里没有能对话的模型（只有 embedding 模型或一个都没有），中文翻唱改词用不了；先 ollama pull qwen2.5:7b 之类，或直接传 lyrics / 不润色")
                log("adapt", "用本地大模型 %s 改写中文歌词（%s%s）…" % (
                    model, "润色原词" if lang_code.startswith("zh") else "翻译",
                    "" if not args.no_polish else "，不润色"))
                t1 = time.time()
                zh_by_item = adapt_lyrics(units_per_item, meta, model, lang_code, polish=not args.no_polish)
                log("adapt", "填词完成，用时 %.1f 秒" % (time.time() - t1))
                if not args.no_free:
                    free_ollama()
                    time.sleep(1.5)

            if args.lyrics_draft:
                # 写出歌词草稿（含旋律备注 notes 的计划），供人过目/修改后再合成
                _draft = {"version": 1, "lang": lang_code, "units": [
                    {"i": it["i"], "orig": it["orig"], "zh": zh_by_item.get(it["i"], ""), "n": it.get("n", 0)}
                    for it in units_per_item], "plans": plans}
                os.makedirs(os.path.dirname(os.path.abspath(args.lyrics_draft)), exist_ok=True)
                json.dump(_draft, open(args.lyrics_draft, "w", encoding="utf-8"), ensure_ascii=False)
                for it in units_per_item:
                    log("draft", "  [%2d] %s  ←  %s" % (it["i"] + 1, zh_by_item.get(it["i"], ""), it["orig"]))
                print("DRAFT: " + os.path.abspath(args.lyrics_draft), flush=True)
                log("draft", "歌词草稿已写出（%d 句）" % len(units_per_item))
                if args.draft_only:
                    log("draft", "只出词不合成：改好歌词后带同一个 --lyrics-draft 再跑一次（可用 --text 覆盖）")
                    return

        # 6) 组装渲染任务：每项 → 若干 (中文句子, 时间窗, 该句的音符)
        for it, plan in zip(units_per_item, plans):
            zh = zh_by_item.get(it["i"], "")
            if plan["kind"] == "unit":
                sub = merge_tiny_notes(plan["sub"])
                if zh and sub:
                    jobs.append({"zh": zh, "orig": it["orig"], "s": sub[0]["start"], "e": sub[-1]["end"],
                                 "notes": sub})
            else:
                subs = plan["subs"]
                if not zh:
                    continue
                if len(subs) == 1:
                    sub0 = merge_tiny_notes(subs[0])
                    if sub0:
                        jobs.append({"zh": zh, "orig": it["orig"], "s": sub0[0]["start"], "e": sub0[-1]["end"],
                                     "notes": sub0})
                else:
                    weights = [sum(x["dur"] for x in sub) for sub in subs]
                    parts = allocate_chars(zh, weights)
                    for part, sub in zip(parts, subs):
                        sub = merge_tiny_notes(sub)
                        if part and sub:
                            jobs.append({"zh": part, "orig": it["orig"], "s": sub[0]["start"], "e": sub[-1]["end"],
                                         "notes": sub})
        jobs.sort(key=lambda j: j["s"])
        for j in jobs:
            log("adapt", "  [%5.1f-%5.1f] %s  ←  %s" % (j["s"], j["e"], j["zh"], j["orig"]))
        if not jobs:
            raise RuntimeError("这首歌没识别到人声歌词（疑似纯音乐/伴奏/无人声，唱不了），没有可演唱的中文歌词")

        # 7) 用嗓子音色按原旋律唱中文
        sing_mode = getattr(args, "sing_mode", "hybrid")
        log("sing", "整理逐字演唱任务（拼音 → 同音字 → 对齐音符），唱法=%s…" % sing_mode)
        t1 = time.time()
        n_plan = 0
        need_sylls = []
        for j in jobs:
            ns = j.get("notes") or []
            j["sylls"] = line_syllable_texts(j["zh"]) if ns else []
            j["plan"] = align_syllables_to_notes([s[0] for s in j["sylls"]], ns) if (j["sylls"] and ns) else []
            if j["plan"]:
                n_plan += 1
                need_sylls.extend(cands[0] for _, cands in j["sylls"] if cands)
        log("sing", "%d/%d 句能逐字对上音符，不重复音节 %d 个，整理用时 %.1f 秒" % (
            n_plan, len(jobs), len(set(need_sylls)), time.time() - t1))
        syll_audio = (syllable_tts_batch(need_sylls, voice_id, steps)
                      if (sing_mode == "syllable" and need_sylls) else {})
        warp_tts, warp_bounds = {}, {}
        if sing_mode == "warp":
            log("sing", "逐句取整句 TTS（带缓存）…")
            t1 = time.time()
            ok_map = {}
            for k, j in enumerate(jobs):
                try:
                    warp_tts[k] = gsv_tts(j["zh"], voice_id, steps)
                    ok_map[k] = True
                except Exception as exc:  # noqa: BLE001
                    log("sing", "  (%d/%d) TTS 失败：%s ← %s" % (k + 1, len(jobs), str(exc)[:90], j["zh"]))
                    warp_tts[k] = None
                    ok_map[k] = False
            log("sing", "整句 TTS 就绪 %d/%d，用时 %.1f 秒" % (sum(ok_map.values()), len(jobs), time.time() - t1))
            warp_bounds = ensure_syll_bounds(jobs, ok_map, voice_id, steps, work)
            # 用 TTS 每字自然时长作为权重重新对齐音符，避免有的字被拉 5 倍有的被压 0.3 倍
            n_w = 0
            for k, j in enumerate(jobs):
                ns = j.get("notes") or []
                b = warp_bounds.get(k)
                w = None
                if b and len(b) == len(j["sylls"]):
                    ds = [max(0.02, float(e) - float(s)) for s, e in b]
                    md = float(np.median(ds))
                    w = [min(max(d, 0.55 * md), 1.75 * md) for d in ds]
                plan = align_syllables_to_notes([s[0] for s in j["sylls"]], ns, weights=w) if (j["sylls"] and ns) else []
                j["plan"] = plan
                if plan:
                    n_w += 1
            log("sing", "按 TTS 音节时长重新对齐音符：%d/%d 句可逐字唱，用时 %.1f 秒" % (n_w, len(jobs), time.time() - t1))
        sm, t_src, voiced_src = None, None, None
        track = np.zeros(int(round((dur + 0.5) * SR)), dtype=np.float64)
        t_sing = time.time()
        ok_jobs = 0
        miss_sylls = 0
        for k, j in enumerate(jobs):
            span_s = max(0.0, min(dur - 0.1, j["s"]))
            span_e = min(dur + 0.4, max(span_s + 0.3, j["e"]))
            next_s = jobs[k + 1]["s"] if k + 1 < len(jobs) else dur + 0.4
            max_dur = max(0.45, min(span_e, next_s - 0.05) - span_s)
            ts = time.time()
            plan = j.get("plan") or []
            done = 0
            if plan and sing_mode == "warp":
                y = None
                b = warp_bounds.get(k)
                tx = warp_tts.get(k)
                if tx is not None and b:
                    try:
                        y = render_warped_line(tx, _refine_syll_bounds(tx, b), plan, pitch=pitch)
                    except Exception as exc:  # noqa: BLE001
                        log("sing", "  (%d/%d) 逐字对齐唱法异常：%s" % (k + 1, len(jobs), str(exc)[:100]))
                        y = None
                if y is not None:
                    first = min(float(sg["start"]) for it in plan for sg in it["segs"])
                    o = int(round(first * SR))
                    n = min(len(y), len(track) - o)
                    if n > 0 and o >= 0:
                        track[o:o + n] += y[:n]
                        done = len(plan)
            if plan and done == 0 and sing_mode == "hybrid":
                # 混合唱法：一句 TTS 的咬字原样保留，帧级把基频换成逐字音符平台
                try:
                    tts_x = gsv_tts(j["zh"], voice_id, steps)
                    y = render_hybrid_line(tts_x, span_s, span_e, plan, pitch=pitch, max_dur=max_dur)
                except Exception as exc:
                    log("sing", "  (%d/%d) 混合唱法异常：%s" % (k + 1, len(jobs), str(exc)[:80]))
                    y = None
                if y is not None:
                    o = int(round(span_s * SR))
                    n = min(len(y), len(track) - o)
                    if n > 0:
                        track[o:o + n] += y[:n]
                        done = len(plan)
            if plan and done == 0 and sing_mode == "syllable":
                for item in plan:
                    segs = item["segs"]
                    cands = j["sylls"][item["i"]][1]
                    y = None
                    hz = cands[0] if cands else ""
                    for cnd in cands:
                        x = syll_audio.get(cnd)
                        if x is None:
                            # 主选同音字合成失败/无效（嗓子只出气声）：按备选顺次试，成功就缓存复用
                            try:
                                x = gsv_tts(cnd, voice_id, steps, cache_dir=SYLL_CACHE,
                                            min_dur=SYLL_MIN_DUR, max_dur=SYLL_MAX_DUR, validator=_syllable_valid,
                                            attempts=2)
                                syll_audio[cnd] = x
                            except Exception:
                                x = None
                        if x is None:
                            continue
                        try:
                            y = sing_syllable(x, segs, pitch=pitch)
                        except Exception as exc:
                            log("sing", "  (%d/%d) 音节 %s 合成异常：%s" % (k + 1, len(jobs), cnd, str(exc)[:80]))
                            y = None
                        if y is not None:
                            hz = cnd
                            break
                    if y is None:
                        miss_sylls += 1
                        continue
                    o = int(round(float(segs[0]["start"]) * SR))
                    n = min(len(y), len(track) - o)
                    if n > 0 and o >= 0:
                        track[o:o + n] += y[:n]
                        done += 1
            if done == 0:
                # 兜底（调试用的 --lyrics-json、对不齐等）：退回整句 TTS 微调旧方案
                if sm is None:
                    log("sing", "分析原唱旋律轮廓…")
                    sm, t_src, voiced_src = orig_f0_contour(voc)
                try:
                    tts_x = gsv_tts(j["zh"], voice_id, steps)
                    y = render_sung_line(tts_x, span_s, span_e, sm, t_src, voiced_src, pitch=pitch, max_dur=max_dur)
                except Exception as exc:
                    log("sing", "  (%d/%d) 整句兜底失败：%s ← %s" % (k + 1, len(jobs), str(exc)[:100], j["zh"]))
                    y = None
                if y is not None:
                    o = int(round(span_s * SR))
                    n = min(len(y), len(track) - o)
                    if n > 0:
                        track[o:o + n] += y[:n]
                        done = 1
            if done:
                ok_jobs += 1
            log("sing", "  (%d/%d) %s  %s  %d/%d 字  用时 %.1f 秒" % (
                k + 1, len(jobs), j["zh"], "%.1f-%.1f 秒" % (span_s, span_e), done,
                len(plan) if plan else 1, time.time() - ts))
        if missed := miss_sylls:
            log("sing", "注意：有 %d 个音节没唱出来（TTS 失败或无浊音）" % missed)
        log("sing", "中文人声合成完成：%d/%d 句，用时 %.1f 秒" % (ok_jobs, len(jobs), time.time() - t_sing))
        if ok_jobs == 0:
            raise RuntimeError("所有句子都合成失败")
        track = track[:int(round(dur * SR))]
        pk = float(np.max(np.abs(track)) + 1e-9)
        if pk > 0.97:
            track *= 0.97 / pk
        zh_voc = os.path.join(work, "zh_voc.wav")
        sf.write(zh_voc, track.astype(np.float32), SR)
        zh_voc_44 = os.path.join(work, "zh_voc_44.wav")
        code, so, se = run([FFMPEG, "-y", "-hide_banner", "-loglevel", "error", "-i", zh_voc,
                            "-af", "aresample=44100,apad", "-ac", "2", "-t", "%.3f" % dur, zh_voc_44], timeout=600)
        if code != 0:
            raise RuntimeError("中文人声转码失败：" + (se or so)[-300:])


        # 写中文干声缓存（唱好的干声 + 伴奏），同歌词/音色/移调/步数/片段下次可直接重混
        try:
            _uz2 = [[int(it["i"]), zh_by_item.get(it["i"], "")] for it in units_per_item]
            _ck2 = zh_cache_key(inp, voice_id, pitch, steps, sing_mode, args.start, args.duration, _uz2)
            _cd2 = os.path.join(COVER_CACHE, "zh", _ck2)
            os.makedirs(_cd2, exist_ok=True)
            shutil.copyfile(zh_voc_44, os.path.join(_cd2, "zh_voc_44.wav.tmp"))
            os.replace(os.path.join(_cd2, "zh_voc_44.wav.tmp"), os.path.join(_cd2, "zh_voc_44.wav"))
            if not no_acc and os.path.isfile(acc):
                shutil.copyfile(acc, os.path.join(_cd2, "acc.wav.tmp"))
                os.replace(os.path.join(_cd2, "acc.wav.tmp"), os.path.join(_cd2, "acc.wav"))
            json.dump({"no_acc": bool(no_acc), "dur": dur, "lyrics": [j["zh"] for j in jobs]},
                      open(os.path.join(_cd2, "meta.json"), "w", encoding="utf-8"), ensure_ascii=False)
            log("cache", "中文干声已缓存（改混音参数可直接重混）：%s" % _ck2)
        except Exception as exc:
            log("cache", "中文干声缓存写失败（不影响成品）：%s" % exc)

    # 8) 混音：伴奏为准，中文人声比伴奏低 offset_db（默认低 3 LU，伴奏略高于人声又不埋歌词）
    log("mix", "把中文人声混回伴奏…")
    t1 = time.time()
    voc_l = loudness_lufs(zh_voc_44)
    acc_l = loudness_lufs(acc) if not no_acc else None
    if not no_acc and acc_l is not None and voc_l is not None:
        target = acc_l + offset_db
        gain = max(-24.0, min(18.0, target - voc_l))
    elif no_acc and voc_l is not None:
        target = -15.0
        gain = max(-24.0, min(18.0, target - voc_l))
    else:
        target = None
        gain = 0.0
    log("mix", "响度(LUFS)：人声 %s，伴奏 %s → 人声目标 %s（相对伴奏 %+.1f dB）→ 补偿 %+.1f dB" % (
        ("%.1f" % voc_l) if voc_l is not None else "未知",
        ("%.1f" % acc_l) if acc_l is not None else ("无伴奏" if no_acc else "未知"),
        ("%.1f" % target) if target is not None else "未知", offset_db, gain))
    if no_acc:
        fc = ("[0:a]aresample=44100,aformat=sample_fmts=fltp:channel_layouts=stereo,highpass=f=55,"
              "equalizer=f=3200:t=q:w=1.0:g=1.0,volume=%.2fdB[v];"
              "[v]alimiter=limit=0.95:level=0:latency=1[out]" % gain)
        cmd = [FFMPEG, "-y", "-hide_banner", "-loglevel", "error", "-i", zh_voc_44,
               "-filter_complex", fc, "-map", "[out]", "-ar", "44100", "-ac", "2", "-c:a", "pcm_s16le", out]
    else:
        fc = ("[0:a]aresample=44100,aformat=sample_fmts=fltp:channel_layouts=stereo,highpass=f=55,"
              "equalizer=f=3200:t=q:w=1.0:g=1.0,volume=%.2fdB[v];"
              "[1:a]aresample=44100,aformat=sample_fmts=fltp:channel_layouts=stereo[a];"
              "[v][a]amix=inputs=2:duration=longest:normalize=0[mix];"
              "[mix]alimiter=limit=0.95:level=0:latency=1[out]" % gain)
        cmd = [FFMPEG, "-y", "-hide_banner", "-loglevel", "error", "-i", zh_voc_44, "-i", acc,
               "-filter_complex", fc, "-map", "[out]", "-ar", "44100", "-ac", "2", "-c:a", "pcm_s16le", out]
    code, mo, me = run(cmd, timeout=1800)
    if code != 0:
        raise RuntimeError("ffmpeg 混音失败：" + (me or mo)[-400:])
    log("mix", "混音完成，用时 %.1f 秒" % (time.time() - t1))

    # 9) 歌词文件
    lyrics_path = os.path.splitext(out)[0] + ".lyrics.txt"
    try:
        with open(lyrics_path, "w", encoding="utf-8") as f:
            f.write("《%s》中文翻唱版歌词\n" % (args.title or os.path.splitext(os.path.basename(inp))[0]))
            for j in jobs:
                f.write("%s\n" % j["zh"])
    except Exception:
        lyrics_path = ""
    with open(os.path.join(work, "zh_jobs.json"), "w", encoding="utf-8") as f:
        json.dump(jobs, f, ensure_ascii=False, indent=1)

    if not args.keep_work:
        shutil.rmtree(work, ignore_errors=True)

    size = os.path.getsize(out)
    log("done", "中文翻唱成品：%s（%.1f MB，总用时 %.1f 秒）" % (out, size / 1048576.0, time.time() - t_all))
    if no_acc:
        print("NO_ACCOMPANIMENT", flush=True)
    if lyrics_path:
        print("LYRICS_FILE: " + lyrics_path, flush=True)
    print("OUTPUT: " + out, flush=True)


if __name__ == "__main__":
    try:
        main()
    except SystemExit:
        raise
    except Exception as e:
        log("error", "%s: %s" % (type(e).__name__, e))
        sys.exit(1)
