#!/usr/bin/env python3
"""Rolling PARDIG rain totals (build_pardig_rain.py): window edges, missing
frames, no-data cells and the publish threshold. No network.
    python3 tests/test_pardig_totals.py
"""
import os
import sys
import tempfile
from datetime import timedelta

import numpy as np

sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
import build_pardig_rain as b

END = "202612021630"


def names(n, drop=()):
    t = b.ts_to_dt(END)
    return [(t - timedelta(minutes=15 * k)).strftime("%Y%m%dT%H%M%S") for k in range(n) if k not in drop]


def const(v, bad_cell_before=None):
    def read(s):
        a = np.full((b.NY, b.NX), v, np.float32)
        if bad_cell_before and b.ts_to_dt(b.src_to_ts(s)) < bad_cell_before:
            a[900, 10] = -1.0
        return a
    return read


def test_window_edges():
    w = b.window_frames(names(200), END, 24)
    assert len(w) == 96
    assert w[-1] == "20261202T163000" and w[0] == "20261201T164500"
    assert len(b.window_frames(names(200), END, 12)) == 48


def test_sums():
    out = b.sum_windows(names(200), END, (12, 24), read=const(2.0))
    assert out[12][1] == 48 and np.allclose(out[12][0], 24.0)
    assert out[24][1] == 96 and np.allclose(out[24][0], 48.0)


def test_gap_and_unreadable_frame_lower_the_count():
    miss = {names(1)[0]}
    base = const(2.0)

    def read(s):
        if s in miss:
            raise OSError("boom")
        return base(s)
    out = b.sum_windows(names(96, drop=(50, 51)), END, (12, 24), read=read)
    assert out[12][1] == 47 and np.allclose(out[12][0], 23.5)
    assert out[24][1] == 93 and np.allclose(out[24][0], 46.5)


def test_nodata_cell():
    out = b.sum_windows(names(96), END, (12, 24), read=const(2.0, b.ts_to_dt(END) - timedelta(hours=12)))
    assert np.isclose(out[12][0][900, 10], 24.0)       # only bad before the 12 h window
    assert out[24][0][900, 10] == -1.0                 # missing half of the 24 h: no data, not dry


def test_publish_rules(monkey_frames=60):
    calls = []
    real_sum, real_tiles = b.sum_windows, b.frame_tiles
    b.sum_windows = lambda src, e, hs: calls.append(list(hs)) or {
        h: (None, len(b.window_frames(src, e, h))) for h in hs}
    b.frame_tiles = lambda *a, **k: [(0, 0, 0, b"x")]
    try:
        with tempfile.TemporaryDirectory() as d:
            full = b.build_totals(names(200), END, None, d)
            assert sorted(full["windows"]) == ["12", "24"]
            b.build_totals(names(200), END, full, d)
            assert calls == [[12, 24]]                 # unchanged window: not rebuilt
            part = b.build_totals(names(monkey_frames), END, None, d)
            assert list(part["windows"]) == ["12"]     # 60 of 96 frames: 24 h held back
            gap = b.build_totals(names(200, drop=(60,)), END, None, d)
            assert gap["windows"]["24"]["frames"] == 95
            calls.clear()
            b.build_totals(names(200), END, gap, d)
            assert calls == [[24]]                     # a late frame rebuilds that window only
    finally:
        b.sum_windows, b.frame_tiles = real_sum, real_tiles


def test_encode_total():
    i = b.encode_total(np.array([-1, 0, 0.99, 1, 999, 1000, 5000], np.float32))
    assert list(i) == [0, 1, 1, 2, 254, 255, 255]


if __name__ == "__main__":
    for k, f in list(globals().items()):
        if k.startswith("test_"):
            f()
            print("ok", k)
