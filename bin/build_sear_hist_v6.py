"""Publish MLBT's SEAR record v6 (2026-12-09, MLBT Ruling 59): the v4/v5 record re-scored after SEAR moved to NHC's
operational WL150 (Stage 1 v6.1 / Stage 2 v13, trained through 2025, with the 10-m factor refit on the new WL150),
plus the separate 'likely strongest wind' refit on the new record. Same schemas as v5 (the v4 record plus likely keys),
with its own detail twin for Storm Detail.

  ~/Data/sear_hist_v6_base    the v4-style build (bin/build_sear_hist_v4.py with the v6 settings below); not uploaded
  ~/Data/sear_hist_v6         -> sear-hist/v6/          index.json, <ATCF>.json (+ likely, lk), <ATCF>/<flight>.json
  ~/Data/sear_hist_v6_detail  -> sear-hist/v6/detail/   index.json, <ATCF>.json (gzip)

Inputs: MLBT phase1/out/sear_v61_era5{,_ep,_wp} re-run on the new chain (~/Data/MLBT/wl150_op/golive_record.sh), and
~/Data/MLBT/sear_full/likely_v6/{likely_windows,likely_storms}.parquet (the likely scripts on that record).

Usage: python3 bin/build_sear_hist_v6.py --base-only     # the base build (then the likely_v6 scripts)
       python3 bin/build_sear_hist_v6.py --likely-only   # v6 = base + likely keys
       python3 bin/build_sear_hist_v6.py                 # both, no network
       python3 bin/build_sear_hist_v6.py --upload-only   # upload v6 and v6/detail to R2 (each index last)
"""
import argparse
import gzip
import importlib.util
import json
import shutil
import subprocess
import sys
from pathlib import Path

import pandas as pd

HERE = Path(__file__).resolve().parent
H = Path.home()
BASE, V6, V6D = H / "Data" / "sear_hist_v6_base", H / "Data" / "sear_hist_v6", H / "Data" / "sear_hist_v6_detail"
LK = H / "Data" / "MLBT" / "sear_full" / "likely_v6"
PREFIX, PREFIX_D = "sear-hist/v6", "sear-hist/v6/detail"
CHAIN_LABEL = "v6.1/v13"
MODEL = ("SEAR historical record v6: every flight 1976-2025 and every vortex message 1989-2025 scored with the real-time "
         "chain, Stage 1 v6.1 / Stage 2 v13 (Stage 2 trained through 2025 on NHC's operational WL150), with the training's "
         "ERA5 environment -- MLBT historical record")
CHAIN = {"all": {"stage1": "v6.1", "stage2": "v13"}, "record": "v6",
         "environment": "ERA5: TC-PRIMED diagnostics 1998-2025, computed from ERA5 the same way 1976-1997",
         "wl150": "operational: depth-weighted mean wind over the lowest available 150 m (as in the TEMP DROP message)",
         "note": "the real-time chain for every era; each pass names its feed, centre and environment"}
LABEL = ("Likely strongest wind (trial): SEAR's strongest wind in a 6-hour period plus what the planes probably missed, from the number of passes and where they were relative to storm motion and wind shear. "
         "It is what about four more passes would likely show, not the storm's true peak. It says whether the planes probably missed a stronger pass, not whether SEAR reads low along the track. The 90% range starts at the strongest wind SEAR already saw and includes intensity change in the 6 hours and SEAR's own scatter. "
         "Built from SEAR alone (storm motion from best-track positions; never best-track winds). Blank below hurricane strength, for vortex-message and 1-minute maxima, and where motion or shear is missing.")


def load(name):
    spec = importlib.util.spec_from_file_location(name, HERE / f"{name}.py")
    m = importlib.util.module_from_spec(spec); spec.loader.exec_module(m)
    return m


def build_base(atcf):
    B4 = load("build_sear_hist_v4")
    B4.OUT, B4.OUT_D, B4.PREFIX, B4.PREFIX_D = BASE, V6D, PREFIX, PREFIX_D
    B4.CHAIN_LABEL, B4.MODEL, B4.CHAIN = CHAIN_LABEL, MODEL, CHAIN
    for d in (BASE, V6D):
        if d.exists() and not atcf:
            shutil.rmtree(d)
    B4.build(argparse.Namespace(atcf=atcf, upload_only=False))


def add_likely():
    """v5's step on the v6 record: copy the base build and add the likely keys; nothing else changes."""
    if V6.exists():
        shutil.rmtree(V6)
    subprocess.run(["cp", "-c", "-R", str(BASE), str(V6)], check=True)
    W = pd.read_parquet(LK / "likely_windows.parquet"); W["t0"] = pd.to_datetime(W.t0, utc=True); W["t1"] = pd.to_datetime(W.t1, utc=True)
    O = pd.read_parquet(LK / "likely_storms.parquet").set_index("atcf")
    ep = lambda t: int(t.timestamp()); r1 = lambda v: round(float(v), 1)
    def win(x): return {"t0": ep(x.t0), "t1": ep(x.t1), "planes": x.planes, "n": int(x.passes), "seen": r1(x.seen), "kt": r1(x.likely),
                        "lo": r1(max(x.lo, x.seen)), "hi": r1(x.hi)}
    idx = json.loads((V6 / "index.json").read_text()); cnt = dict(lk=0, why=0, win=0)
    for a, s in idx["storms"].items():
        w = W[(W.A == a) & W.ok].sort_values("t0"); o = O.loc[a] if a in O.index else None
        p = V6 / f"{a}.json"; j = json.loads(p.read_text())
        j["likely"] = [win(x) for x in w.itertuples()]; cnt["win"] += len(w)
        if o is not None and pd.notna(o.get("likely")):
            lk = {"kt": r1(o.likely), "lo": r1(max(o.lo, o.max_kt)), "hi": r1(o.hi), "n": int(o.passes), "planes": o.planes,
                  "t0": ep(pd.Timestamp(o.t0))}; cnt["lk"] += 1
        else:
            lk = {"why": (o.why if o is not None else "") or "not available"}; cnt["why"] += 1
        j["lk"] = lk; s["lk"] = lk; p.write_text(json.dumps(j, separators=(",", ":")))
    idx["likely"] = LABEL; idx["likely_generated"] = "2026-12-09"
    (V6 / "index.json").write_text(json.dumps(idx, separators=(",", ":"))); print("v6 likely keys:", cnt)
    # proof: without the likely keys, v6 equals the base build value by value
    def strip(x):
        if isinstance(x, dict): return {k: strip(v) for k, v in x.items() if k not in ("lk", "likely", "likely_generated")}
        return [strip(v) for v in x] if isinstance(x, list) else x
    bad = [f.name for f in sorted(BASE.glob("*.json")) if strip(json.loads((V6 / f.name).read_text())) != strip(json.loads(f.read_text()))]
    bad += [str(f.relative_to(BASE)) for f in BASE.rglob("*.json") if f.parent != BASE and f.read_bytes() != (V6 / f.relative_to(BASE)).read_bytes()]
    print("different from the base build after removing the likely keys:", len(bad), bad[:5])


def upload():
    from concurrent.futures import ThreadPoolExecutor
    cli = load("build_sear_hist_v2").r2_client()
    def put(key, body, cc, pregz):
        cli.put_object(Bucket="tc-atlas-rt", Key=key, Body=body if pregz else gzip.compress(body, 9), ContentType="application/json",
                       ContentEncoding="gzip", CacheControl=cc)
    for out, prefix, pregz in ((V6, PREFIX, False), (V6D, PREFIX_D, True)):
        files = sorted(f for f in out.rglob("*.json") if f.name != "index.json")
        with ThreadPoolExecutor(16) as ex:
            for n, _ in enumerate(ex.map(lambda f: put(f"{prefix}/{f.relative_to(out).as_posix()}", f.read_bytes(), "public, max-age=86400", pregz), files), 1):
                if n % 500 == 0: print(f"  {n}", flush=True)
        put(f"{prefix}/index.json", (out / "index.json").read_bytes(), "public, max-age=3600", False)   # the index goes last
        print(f"uploaded {len(files) + 1} objects to {prefix}/", flush=True)


def main() -> int:
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--upload-only", action="store_true")
    ap.add_argument("--atcf", nargs="*")
    ap.add_argument("--base-only", action="store_true", help="the v4-style build only (storm_level.py reads its index)")
    ap.add_argument("--likely-only", action="store_true", help="copy the base build and add the likely keys")
    a = ap.parse_args()
    if a.upload_only:
        upload(); return 0
    if not a.likely_only:
        build_base(a.atcf)
    if not a.base_only:
        add_likely()
    return 0


if __name__ == "__main__":
    sys.exit(main())
