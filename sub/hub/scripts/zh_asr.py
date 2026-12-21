# -*- coding: utf-8 -*-
"""中文翻唱用：Whisper 识别原唱人声轨，输出带时间戳的歌词片段 JSON。

用法：
    python zh_asr.py <vocals.wav> <out.json> [--lang auto|ja|zh|en|...] [--model-dir ...]

需要 AstrBot 的 python（faster-whisper 装在 C:\\Users\\2\\.astrbot\\data\\site-packages）。
"""
import argparse
import glob
import json
import os
import subprocess
import sys
import time

try:
    sys.stdout.reconfigure(encoding="utf-8", errors="replace")
    sys.stderr.reconfigure(encoding="utf-8", errors="replace")
except Exception:
    pass

SITE = os.environ.get("WHALELIFE_ASR_SITE") or r"C:\Users\2\.astrbot\data\site-packages"
WHISPER_ROOT = os.environ.get("WHALELIFE_WHISPER_ROOT") or r"D:\AI\whisper-models"
MODEL_GLOB = os.path.join(WHISPER_ROOT, "models--mobiuslabsgmbh--faster-whisper-large-v3-turbo", "snapshots", "*")


def log(stage, msg):
    print("[%s] %s" % (stage, msg), flush=True)


def find_ffmpeg():
    cands = [os.environ.get("WHALELIFE_FFMPEG"), "ffmpeg",
             r"C:\Users\2\AppData\Local\Programs\Python\Python314\Scripts\ffmpeg.exe"]
    for c in cands:
        if not c:
            continue
        if os.path.isfile(c) or c == "ffmpeg":
            return c
    return "ffmpeg"


def find_model_dir():
    cands = sorted(glob.glob(os.path.join(MODEL_GLOB, "model.bin")))
    if not cands:
        raise RuntimeError("找不到本地 Whisper 模型：%s" % MODEL_GLOB)
    return os.path.dirname(cands[0])


def decode_audio(path, ffmpeg):
    p = subprocess.run([ffmpeg, "-v", "error", "-i", path, "-ac", "1", "-ar", "16000", "-f", "f32le", "-"],
                       capture_output=True)
    if p.returncode != 0 and not p.stdout:
        raise RuntimeError("ffmpeg 解码失败：" + p.stderr.decode("utf-8", "replace")[-300:])
    import numpy as np
    return np.frombuffer(p.stdout, dtype=np.float32)


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("wav")
    ap.add_argument("out")
    ap.add_argument("--lang", default="auto")
    ap.add_argument("--model-dir", default=None)
    args = ap.parse_args()

    if SITE not in sys.path:
        sys.path.insert(0, SITE)
    os.environ.setdefault("HF_HUB_OFFLINE", "1")
    from faster_whisper import WhisperModel

    t0 = time.time()
    audio = decode_audio(args.wav, find_ffmpeg())
    dur = len(audio) / 16000.0
    log("asr", "人声轨 %.1f 秒，加载 Whisper…" % dur)

    model_dir = args.model_dir or find_model_dir()
    model = WhisperModel(model_dir, device="cpu", compute_type="int8", local_files_only=True)
    lang = None if str(args.lang or "auto").lower() in ("", "auto", "none") else args.lang
    segs_iter, info = model.transcribe(
        audio, language=lang, beam_size=5, vad_filter=True, condition_on_previous_text=False,
        word_timestamps=True,
    )

    def _collect(iterator):
        rows = []
        for s in iterator:
            text = str(s.text or "").strip()
            if not text:
                continue
            words = []
            for w in (getattr(s, "words", None) or []):
                wt = str(getattr(w, "word", "") or "").strip()
                if not wt:
                    continue
                words.append({"w": wt, "s": round(float(w.start), 2), "e": round(float(w.end), 2)})
            rows.append({"s": round(float(s.start), 2), "e": round(float(s.end), 2), "t": text, "words": words})
        return rows

    rows = _collect(segs_iter)
    if not rows:
        # VAD 可能把整首当静音/杂音，退回不过滤
        segs_iter, info = model.transcribe(audio, language=lang, beam_size=5, vad_filter=False,
                                           condition_on_previous_text=False, word_timestamps=True)
        rows = _collect(segs_iter)

    rows.sort(key=lambda r: r["s"])
    detected = getattr(info, "language", None) or lang or "auto"
    prob = getattr(info, "language_probability", None)
    payload = {"lang": detected, "lang_prob": round(float(prob), 3) if prob is not None else None,
               "duration": round(dur, 2), "segments": rows}
    with open(args.out, "w", encoding="utf-8") as f:
        json.dump(payload, f, ensure_ascii=False, indent=1)
    nwords = sum(len(r.get("words") or []) for r in rows)
    log("asr", "识别完成：语言 %s，%d 段，词级时间戳 %d 个，用时 %.1f 秒" % (detected, len(rows), nwords, time.time() - t0))


if __name__ == "__main__":
    try:
        main()
    except Exception as e:
        log("asr", "失败：%s: %s" % (type(e).__name__, e))
        sys.exit(1)
