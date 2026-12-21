# -*- coding: utf-8 -*-
"""把嗓子整句 TTS 的每个汉字对齐出起止时间（给 cover_zh.py 逐字拉伸/锁音高用）。

用 faster-whisper(large-v3-turbo) 的 word_timestamps：
  1) 所有句子拼成一条（0.45s 静音间隔）批量转写；
  2) 期望汉字与识别汉字做编辑距离对齐，缺失字按邻居插值；
  3) 匹配不全/时长异常的句子再用 initial_prompt=原句 单独重识别一次取更好的。
结果写进 --cache-dir/<key>.json：{"text":..., "bounds":[[s,e],...], "match":..., "src":...}

用法（AstrBot 自带 python，带 faster_whisper + site-packages）：
  python zh_align.py --items items.json --cache-dir <dir> [--out out.json]
items.json: [{"k": 0, "key": "tts cache key", "wav": "path", "text": "汉字串"}, ...]
"""
import argparse
import glob
import json
import os
import re
import sys
import time

sys.stdout.reconfigure(encoding="utf-8", errors="replace")
_asr_site = os.environ.get("WHALELIFE_ASR_SITE") or r"C:\Users\2\.astrbot\data\site-packages"
if os.path.isdir(_asr_site) and _asr_site not in sys.path:
    sys.path.insert(0, _asr_site)
import numpy as np
from scipy.signal import resample_poly

CJK = re.compile(r"[^\u4e00-\u9fff]")
GAP_S = 0.45
_WHISPER_ROOT = os.environ.get("WHALELIFE_WHISPER_ROOT") or r"D:\AI\whisper-models"
WHISPER_PATTERNS = [
    os.path.join(_WHISPER_ROOT, "models--mobiuslabsgmbh--faster-whisper-large-v3-turbo", "snapshots", "*", "model.bin"),
    r"D:/AI/whisper-models/models--mobiuslabsgmbh--faster-whisper-large-v3-turbo/snapshots/*/model.bin",
    os.path.expanduser("~/.cache/huggingface/hub/models--mobiuslabsgmbh--faster-whisper-large-v3-turbo/snapshots/*/model.bin"),
]


def log(msg):
    sys.stderr.write("[zh_align] %s\n" % msg)
    sys.stderr.flush()


def find_model():
    for pat in WHISPER_PATTERNS:
        g = sorted(glob.glob(pat))
        if g:
            return os.path.dirname(g[0])
    raise RuntimeError("找不到 faster-whisper large-v3-turbo 模型")


def load_16k(path):
    import soundfile as sf
    from math import gcd
    x, sr = sf.read(path, dtype="float64")
    if x.ndim > 1:
        x = x.mean(axis=1)
    sr = int(sr)
    if sr != 16000:
        g = gcd(sr, 16000)
        x = resample_poly(x, 16000 // g, sr // g)
    return np.asarray(x, dtype=np.float32), len(x) / 16000.0


def trim_lead(x, sr=16000):
    """裁掉整句 TTS 开头偶发的长呼吸/底噪（有的句子会带 0.8~1.1 秒安静噪声才开口）。

    从连续 3 帧 RMS 都超过峰值 20% 的位置往前留 50ms；返回 (裁剪后音频, 裁剪起点秒)。
    """
    hop = int(0.01 * sr)
    m = len(x) // hop
    if m < 6:
        return x, 0.0
    e = np.sqrt(np.mean(x[:m * hop].reshape(m, hop) ** 2, axis=1))
    mx = float(e.max())
    if mx <= 1e-5:
        return x, 0.0
    thr = max(0.20 * mx, 1e-4)
    on = 0
    hit = False
    for i in range(0, m - 2):
        if e[i] > thr and e[i + 1] > thr and e[i + 2] > thr:
            on = i
            hit = True
            break
    if not hit:
        return x, 0.0
    toff = max(0.0, on * 0.01 - 0.05)
    k0 = int(round(toff * sr))
    if len(x) - k0 < int(0.15 * sr):
        return x, 0.0
    return x[k0:], toff


def map_chars(exp, hyp):
    """编辑距离对齐：返回每个 exp 下标对应的 hyp 下标（或 None）。"""
    n, m = len(exp), len(hyp)
    INF = 10 ** 9
    dp = [[INF] * (m + 1) for _ in range(n + 1)]
    bp = [[None] * (m + 1) for _ in range(n + 1)]
    dp[0][0] = 0
    for i in range(n + 1):
        for j in range(m + 1):
            c = dp[i][j]
            if c >= INF:
                continue
            if i < n and j < m:
                nc = c + (0 if exp[i] == hyp[j] else 1)
                if nc < dp[i + 1][j + 1]:
                    dp[i + 1][j + 1] = nc
                    bp[i + 1][j + 1] = (i, j, 1 if exp[i] == hyp[j] else 2)
            if i < n and c + 1 < dp[i + 1][j]:
                dp[i + 1][j] = c + 1
                bp[i + 1][j] = (i, j, 3)
            if j < m and c + 1 < dp[i][j + 1]:
                dp[i][j + 1] = c + 1
                bp[i][j + 1] = (i, j, 4)
    i, j = n, m
    mp = [None] * n
    while (i, j) != (0, 0):
        rec = bp[i][j]
        if rec is None:
            break
        pi, pj, op = rec
        if op == 1:
            mp[pi] = pj
        i, j = pi, pj
    return mp


def words_to_chars(words, off=0.0):
    """words: [(text, start, end)] 绝对时间 → 单字 (ch, start, end)（相对减去 off）。"""
    hyp, cs, ce = [], [], []
    for txt, a, b in words:
        n = len(txt)
        if n == 0:
            continue
        a -= off
        b -= off
        if b <= a:
            b = a + 0.08 * n
        for q, ch in enumerate(txt):
            hyp.append(ch)
            cs.append(a + (b - a) * q / n)
            ce.append(a + (b - a) * (q + 1) / n)
    return hyp, cs, ce


def bounds_from(exp, hyp, cs, ce, dur):
    n = len(exp)
    if not hyp or not exp:
        return [[dur * i / max(1, n), dur * (i + 1) / max(1, n)] for i in range(n)], 0
    mp = map_chars(exp, hyp)
    got = [mp[i] is not None for i in range(n)]
    match = sum(1 for i in range(n) if mp[i] is not None and hyp[mp[i]] == exp[i])
    bounds = [None] * n
    for i in range(n):
        if mp[i] is not None:
            a, b = cs[mp[i]], ce[mp[i]]
            if b - a < 0.02:
                b = a + 0.02
            bounds[i] = [a, b]
    # 缺失字：在前后已匹配字之间均分
    i = 0
    while i < n:
        if bounds[i] is not None:
            i += 1
            continue
        j = i
        while j < n and bounds[j] is None:
            j += 1
        a = bounds[i - 1][1] if i > 0 else 0.0
        b = bounds[j][0] if j < n else dur
        if b <= a:
            b = a + 0.06 * (j - i)
        for q in range(j - i):
            bounds[i + q] = [a + (b - a) * q / (j - i), a + (b - a) * (q + 1) / (j - i)]
        i = j
    # 规范化：单调、相邻接缝取中点、限制幅度
    for k in range(n):
        a, b = bounds[k]
        a = max(0.0, min(float(dur), float(a)))
        b = max(a + 0.03, min(float(dur), float(b)))
        bounds[k] = [a, b]
    for k in range(n - 1):
        a, b = bounds[k]
        c, d = bounds[k + 1]
        if c < b:
            # 重叠：取重叠部分中点
            mid = max(a + 0.02, min(d - 0.02, 0.5 * (b + c)))
            if not (a < mid < d):
                mid = 0.5 * (max(a, c) + min(b, d))
                if not (a < mid < d):
                    mid = min(max(mid, a + 0.01), d - 0.01)
            bounds[k][1] = mid
            bounds[k + 1][0] = mid
    # 若仍不单调，强制切开
    for k in range(1, n):
        prev = bounds[k - 1][1]
        if bounds[k][0] < prev + 0.01:
            bounds[k][0] = prev + 0.01
        if bounds[k][1] <= bounds[k][0] + 0.01:
            bounds[k][1] = bounds[k][0] + 0.03
    # 尾部不超出 dur
    over = bounds[-1][1] - dur
    if over > 0:
        for k in range(n):
            bounds[k][0] = max(0.0, bounds[k][0] - 0)
    for k in range(n):
        bounds[k][0] = max(0.0, min(bounds[k][0], dur - 0.02))
        bounds[k][1] = max(bounds[k][0] + 0.02, min(bounds[k][1], dur))
    return bounds, match


def quality(bounds, match, n):
    ok = match / max(1, n)
    durs = [b[1] - b[0] for b in bounds]
    med = float(np.median(durs)) if durs else 0.0
    bad = sum(1 for d in durs if d > 0.55 or d < 0.045)
    # 相邻时长突变太多也扣分
    return ok, bad, med


def collect_words(segs):
    out = []
    for s in segs:
        for w in (s.words or []):
            txt = CJK.sub("", w.word or "")
            if txt:
                out.append((txt, float(w.start), float(w.end)))
    return out


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--items", required=True)
    ap.add_argument("--cache-dir", required=True)
    ap.add_argument("--out", default="")
    ap.add_argument("--device", default="cpu")
    a = ap.parse_args()
    items = json.load(open(a.items, encoding="utf-8"))
    if not items:
        print("no items")
        return
    from faster_whisper import WhisperModel
    t0 = time.time()
    model = WhisperModel(find_model(), device=a.device, compute_type="int8" if a.device == "cpu" else "float16",
                         local_files_only=True, cpu_threads=8)
    log("模型就绪 %.1fs，对齐 %d 句" % (time.time() - t0, len(items)))

    audios, durs, durs_raw, offs, toffs = [], [], [], [], []
    pos = 0.0
    gap = np.zeros(int(round(GAP_S * 16000)), dtype=np.float32)
    for it in items:
        x, d0 = load_16k(it["wav"])
        xt, toff = trim_lead(x)
        offs.append(pos)
        toffs.append(toff)
        durs.append(len(xt) / 16000.0)      # 裁剪后时长（用于 bounds 计算）
        durs_raw.append(d0)
        audios.append(xt)
        pos += len(xt) / 16000.0 + GAP_S
    big = np.concatenate([np.concatenate([x, gap]) for x in audios])
    log("裁掉开头底噪: %d/%d 句，平均 %.2fs" % (
        sum(1 for t in toffs if t > 0.03), len(toffs), float(np.mean(toffs))))

    t0 = time.time()
    try:
        segs, _ = model.transcribe(big, language="zh", beam_size=1, word_timestamps=True, vad_filter=False,
                                   condition_on_previous_text=False,
                                   initial_prompt="以下是普通话歌词朗读，请逐字按原文转写。")
        all_words = collect_words(segs)
    except Exception as exc:  # noqa: BLE001
        log("批量转写失败：%s" % exc)
        all_words = []
    log("批量转写 %.1fs，识别 %d 字" % (time.time() - t0, sum(len(w[0]) for w in all_words)))

    results = {}
    bad_items = []
    for idx, it in enumerate(items):
        exp = it["text"]
        dur = durs[idx]
        off = offs[idx]
        ws = [(t, s, e) for (t, s, e) in all_words if s >= off - 0.25 and s < off + dur - 0.03]
        hyp, cs, ce = words_to_chars(ws, off=off)
        bounds, match = bounds_from(exp, hyp, cs, ce, dur)
        toff = toffs[idx]
        if toff > 0:
            bounds = [[x0 + toff, x1 + toff] for x0, x1 in bounds]
        ok, bad, med = quality(bounds, match, len(exp))
        good = (match >= len(exp) - max(0, int(0.08 * len(exp)))) and bad == 0
        results[idx] = {"key": it["key"], "text": exp, "dur": durs_raw[idx], "bounds": bounds,
                        "match": match, "src": "batch"}
        if not good:
            bad_items.append(idx)

    # 对匹配不全/时长异常的句子单独重跑（带原句 prompt）
    fixed = 0
    for idx in bad_items:
        it = items[idx]
        exp = it["text"]
        try:
            segs, _ = model.transcribe(audios[idx], language="zh", beam_size=1, word_timestamps=True,
                                       vad_filter=False, condition_on_previous_text=False, initial_prompt=exp)
            ws = collect_words(segs)
            hyp, cs, ce = words_to_chars(ws, off=0.0)
            b2, m2 = bounds_from(exp, hyp, cs, ce, durs[idx])
            if toffs[idx] > 0:
                b2 = [[x0 + toffs[idx], x1 + toffs[idx]] for x0, x1 in b2]
            ok2, bad2, _ = quality(b2, m2, len(exp))
            m1 = results[idx]["match"]
            ok1, bad1, _ = quality(results[idx]["bounds"], m1, len(exp))
            if (m2 > m1) or (m2 == m1 and bad2 < bad1):
                results[idx]["bounds"] = b2
                results[idx]["match"] = m2
                results[idx]["src"] = "prompt"
            if m2 == len(exp) and bad2 == 0:
                fixed += 1
        except Exception as exc:  # noqa: BLE001
            log("单词重识别失败 %s: %s" % (it["key"], exc))
    log("单句重跑 %d 句，修好 %d 句" % (len(bad_items), fixed))

    os.makedirs(a.cache_dir, exist_ok=True)
    out = {}
    for idx, r in results.items():
        p = os.path.join(a.cache_dir, r["key"] + ".json")
        tmp = p + ".part"
        with open(tmp, "w", encoding="utf-8") as f:
            json.dump(r, f, ensure_ascii=False, indent=1)
        os.replace(tmp, p)
        out[r["key"]] = r["bounds"]
        log("%s match %d/%d src=%s(%s)" % (
            items[idx].get("k", idx), r["match"], len(r["text"]), r["src"],
            " ".join("%.2f-%.2f" % (b[0], b[1]) for b in r["bounds"][:5])))
    if a.out:
        with open(a.out, "w", encoding="utf-8") as f:
            json.dump({"bounds": out}, f, ensure_ascii=False)
    log("完成，总用时 %.1fs" % (time.time() - t0))


if __name__ == "__main__":
    main()
