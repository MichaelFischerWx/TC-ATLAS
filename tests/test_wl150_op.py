"""recon_api._wl150_op is the operational WL150 (TEMP DROP "WL150" group) and must match
SEAR's single definition in MLBT external/SEAR/Scripts/wl150.py.

Run: python3 tests/test_wl150_op.py   (MLBT checkout from $MLBT_DIR, default ~/github/MLBT;
the cross-check is skipped with a note when it is not there)."""
import os
import random
import sys

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, os.path.dirname(HERE))
from recon_api import _hires_derived, _wl150_op  # noqa: E402


def _fixed():
    zz = [8.0 + 6 * k for k in range(66)]
    r = _wl150_op([50.0] * len(zz), [90.0] * len(zz), zz)
    assert abs(r[0] - 50) < 1e-9 and abs(r[1] - 90) < 1e-9 and r[2] == 8
    r = _wl150_op([40 + 0.1 * z for z in zz], [200.0] * len(zz), zz)
    assert abs(r[0] - (40 + 0.1 * (8 + 75))) < 1e-6 and abs(r[1] - 200) < 1e-6
    assert _wl150_op([10, 11], [0, 0], [10, 20]) is None                        # fewer than 3 winds
    assert _wl150_op([9.0] * 5, [0.0] * 5, [5, 20, 40, 60, 80]) is None           # spans < 112.5 m
    tt = [0.5 * k + (60 if k >= 5 else 0) for k in range(len(zz))]
    assert _wl150_op([50.0] * len(zz), [90.0] * len(zz), zz, tt) is None          # 60-s gap after 5 winds
    assert _wl150_op([None, 50, 50, 50, 50], [0, 0, None, 0, 0], [0, 10, 60, 120, 140])[3] == 3
    assert _wl150_op([99, 50, 50, 50, 50], [0] * 5, [0, 10, 60, 120, 140])[2] == 10        # z = 0 surface record skipped
    lv = {"p_hpa": [1000 - k for k in range(len(zz))], "z_m": [int(z) for z in zz], "wspd_kt": [60.0] * len(zz),
          "wdir": [45] * len(zz), "dt_s": [200 - k for k in range(len(zz))]}
    d = _hires_derived(lv)
    assert d["wl150_kt"] == 60.0 and d["wl150_dir"] == 45 and d["wl150_z0_m"] == 8 and d["wl150_mean_kt"] == 60.0


def _cross():
    mlbt = os.environ.get("MLBT_DIR", os.path.expanduser("~/github/MLBT"))
    p = os.path.join(mlbt, "external", "SEAR", "Scripts")
    if not os.path.exists(os.path.join(p, "wl150.py")):
        print("  MLBT wl150.py not found; cross-check skipped")
        return
    sys.path.insert(0, p)
    import wl150 as M
    rng = random.Random(7)
    for _ in range(3000):
        n = rng.randint(3, 60)
        z = sorted(rng.uniform(0, 400) for _ in range(n))
        ws = [rng.uniform(0, 160) for _ in range(n)]
        wd = [rng.uniform(0, 360) for _ in range(n)]
        t = [-h / 12 + (rng.gauss(0, 30) if rng.random() < 0.1 else 0) for h in z] if rng.random() < 0.5 else None
        mz = rng.choice([0.0, 5.0])
        a = _wl150_op(ws, wd, z, t, min_z_m=mz)
        b = M.wl150(ws, wd, z, t, min_z_m=mz)
        assert (a is None) == (b is None), (a, b)
        if a is not None:
            assert abs(a[0] - b["wl"]) < 1e-9 and abs(a[2] - b["z0"]) < 1e-9 and a[3] == b["n"]
            assert min(abs(a[1] - b["dir"]), 360 - abs(a[1] - b["dir"])) < 1e-6 or a[0] < 1e-9
    print("  agrees with MLBT wl150.py on 3000 random profiles")


if __name__ == "__main__":
    _fixed()
    _cross()
    print("test_wl150_op: ok")
