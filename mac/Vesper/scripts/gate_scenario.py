"""Builds the two recordings for the muted room-noise test (scripts/gate-test.sh).

Usage: python3 gate_scenario.py <dir>   (the dir holds the 16 kHz mono WAVs made by `say`)
Plain Python, no packages: the system python3 runs it.

conversation.wav, with Vesper waiting for an answer at 0 s and 20 s (--expect 0,20):
   1 s  at the Mac, no name   "कैलकुलेटर खोलो"     -> REQUEST (just woken)
  12 s  TV across the room    a long sentence       -> ignored (too quiet)
  21 s  TV across the room    the same sentence     -> ignored (too quiet), though Vesper is waiting
  33 s  at the Mac, no name   "वॉल्यूम कम करो"        -> REQUEST (the user's own voice, conversation open)
  40 s  at the Mac, named     "Vesper, notes kholo" -> REQUEST (named)
wake.wav (--wake): 6 s of room first and 15 s after, because the on-device recognizer warms up
slowly and can run 5-8 s behind on a busy Mac; a shorter clip ends before its results arrive.
   7 s  TV across the room    "...whisper..."       -> ignored (too quiet)
  13 s  at the Mac            "Vesper"              -> SUMMON
"""
import array, math, pathlib, random, sys, wave

RATE = 16_000
NEAR, FAR, ROOM = -24.0, -46.0, -52.0  # dBFS: a voice at the Mac, a TV or person across the room, a fan


def load(path):
    with wave.open(str(path)) as w:
        assert w.getframerate() == RATE and w.getnchannels() == 1 and w.getsampwidth() == 2, path
        samples = array.array("h", w.readframes(w.getnframes()))
    if sys.byteorder == "big":
        samples.byteswap()
    return [s / 32768 for s in samples]


def at(x, dbfs):
    voiced = [s for s in x if abs(s) > 0.01]
    rms = math.sqrt(sum(s * s for s in voiced) / len(voiced)) if voiced else 1.0
    gain = 10 ** (dbfs / 20) / rms
    return [s * gain for s in x]


def scene(seconds, parts):
    rng = random.Random(7)
    hiss = 10 ** (ROOM / 20) * math.sqrt(3)  # uniform noise at ROOM dBFS
    out = [rng.uniform(-1, 1) * hiss for _ in range(int(seconds * RATE))]
    for start, clip in parts:
        i = int(start * RATE)
        for j, s in enumerate(clip[: len(out) - i]):
            out[i + j] += s
    return out


def save(path, x):
    samples = array.array("h", (int(max(-1.0, min(1.0, s)) * 32767) for s in x))
    if sys.byteorder == "big":
        samples.byteswap()
    with wave.open(str(path), "wb") as w:
        w.setnchannels(1); w.setsampwidth(2); w.setframerate(RATE)
        w.writeframes(samples.tobytes())


if __name__ == "__main__":
    d = pathlib.Path(sys.argv[1])
    near1, tv, near2, named = (load(d / f"{n}.wav") for n in ("near1", "tv", "near2", "named"))
    save(d / "conversation.wav", scene(46, [(1, at(near1, NEAR)), (12, at(tv, FAR)), (21, at(tv, FAR)),
                                           (33, at(near2, NEAR)), (40, at(named, NEAR))]))
    save(d / "wake.wav", scene(30, [(7, at(load(d / "whisper.wav"), FAR)), (13, at(load(d / "name.wav"), NEAR))]))
    print("scenarios written to", d)
