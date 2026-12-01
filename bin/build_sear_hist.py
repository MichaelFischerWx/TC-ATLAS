#!/usr/bin/env python3
"""Publish MLBT's historical SEAR record (experimental 10-m wind from flight-level recon) for the
Global Archive recon section.

Source: MLBT phase1/out/sear/ (Atlantic HDOB 2008-2025), phase1/out/sear_ep/ (E/C Pacific 2008-2024),
phase1/out/sear_hrd_9807/ (every AOML HRD flight-level file 1998-2007, re-scored 2026-11-11) and
phase1/out/sear_hrd_pre_v2/ (HRD files before 1998 and the western Pacific, re-scored 2026-11-11),
written by phase1/sear_operator.py with the same Stage 1 v4 / Stage 2 v8 chain as the live product
(re-scoring AL142024 on 2026-09-26 reproduced the record exactly).

Output on R2 (cdn.tcatlas.org), one gzip JSON per storm + an index:
  sear-hist/v1/<ATCF>.json   {atcf, model, n, max_kt,
                              obs: {t:[epoch s], lat:[..], lon:[..], y:[kt], y30:[kt], r:[km], az:[deg], ac:[i]},
                              aircraft: [tail...],            # ac indexes this list
                              passes: [{t, mission, tail, lat, lon, y_kt, y_corr_kt, y_30s_kt, fl_peak_kt, rmw_km, r_over_rmw}]}
  sear-hist/v1/index.json    {storms: {ATCF: {max_kt, n, n_passes}}, model, generated}
y = pred_10m_peak_rmwcorr (10-s-peak scale, RMW-corrected; the live product's headline column),
y30 = pred_10m_rmwcorr (30-s scale). The page joins obs by time (+-20 s) and aircraft position (<= 8 km),
so it works for both the 30-s HDOB missions and NOAA's 1-s/10-s HRD flight-level files.

--record v3 (2026-12-01): the same schema from the HDOB record RE-SCORED with the real-time chain, Stage 1 v6.1 / Stage 2
v11 (MLBT phase1/out/sear_v61/, sear_v61_ep/), into ~/Data/sear_hist_v3_detail for sear-hist/v3/detail/ (the Storm
Detail twin of the SEAR tab's sear-hist/v3/). HRD files and vortex-message passes stay Stage 1 v4 / Stage 2 v8; each
pass carries its "chain"; a storm with v6.1 flights takes its maximum from them and from older-chain passes with no
v6.1 pass within 6 h ("nc" marks the others), never from a row or pass above its crossing's flight-level maximum ("gate"). v6 scores one pass at the
10-s scale, so y30 is -1 (missing) for its obs. A v3 build NEVER uploads (as if --no-upload): check it, then
--record v3 --upload-only.

Usage: python3 bin/build_sear_hist.py [--atcf AL142024 ...] [--no-upload]
       python3 bin/build_sear_hist.py --upload-only      # after a --no-upload build has been checked
       python3 bin/build_sear_hist.py --record v3 [--atcf ...]          # build the v6.1 / v11 record, no upload
       python3 bin/build_sear_hist.py --record v3 --upload-only         # then upload it to sear-hist/v3/detail/
"""
from __future__ import annotations

import argparse
import gzip
import json
import subprocess
import sys
from datetime import datetime, timezone
from pathlib import Path

import numpy as np
import pandas as pd

MLBT = Path.home() / "github" / "MLBT"
# (dir, recompute_10m, thin_s, hrd_legs). The HRD era (2026-11-11): phase1/sear_hrd_operator.py over EVERY AOML
# flight-level file (USAF 10-s exports and NOAA files, read through TC-ATLAS; the old sear_hrd_all, from a
# scratch script now lost, held 41 storms from mostly NOAA 1-s files), on 10-s means under ruling 53 (no
# recompute, no thinning), with the HRD driver's local eye test and one center per eye visit. pre-1997 =
# outside SEAR's training era (ruling 54).
SRC = [(MLBT / "phase1" / "out" / "sear", False, 0, False), (MLBT / "phase1" / "out" / "sear_ep", False, 0, False),
       (MLBT / "phase1" / "out" / "sear_hrd_9807", False, 0, True),
       (MLBT / "phase1" / "out" / "sear_hrd_pre_v2", False, 0, True)]
OUT = Path.home() / "Data" / "sear_hist"
PREFIX = "sear-hist/v1"
KT = 1.943844
MODEL = "SEAR Stage 1 v4 (local RMW, w_rel) / Stage 2 v8, trained through 2024 -- MLBT historical record"
COLS = ["atcf", "mission_id", "tail", "observation_time_utc", "aircraft_latitude", "aircraft_longitude",
        "pred_10m_peak_rmwcorr_ms", "pred_10m_peak_ms", "pred_10m_rmwcorr_ms", "pred_10m_ms", "radius_km", "azimuth_deg",
        "stage2_pred_wl150_ms", "wl150_peak_ms", "tdr_resolution_factor"]
NEW_CHAIN = None     # v3: "v6.1/v11" -- the chain whose flights alone set a storm's maximum when the storm has any
RECORD_V3 = {
    "SRC": [(MLBT / "phase1" / "out" / "sear_v61", False, 0, False), (MLBT / "phase1" / "out" / "sear_v61_ep", False, 0, False),
            (MLBT / "phase1" / "out" / "sear_hrd_9807", False, 0, True),
            (MLBT / "phase1" / "out" / "sear_hrd_pre_v2", False, 0, True)],
    "OUT": Path.home() / "Data" / "sear_hist_v3_detail",
    "PREFIX": "sear-hist/v3/detail",
    "MODEL": ("SEAR historical record v3: HDOB flights 2007-2025 scored with the real-time chain, Stage 1 v6.1 / Stage 2 v11 "
              "(trained through 2024); HRD flight-level files and vortex-message passes on Stage 1 v4 / Stage 2 v8 -- MLBT historical record"),
}


def src_chain(src: Path) -> str:
    """The chain a record directory was scored with: the v3 HDOB re-score (sear_v61*) or the record's v4 / v8."""
    return "v6.1/v11" if src.name.startswith("sear_v61") else "v4/v8"


def pass_peak(p):
    """MLBT's flight-level peak of the pass (fl_peak_pass_kt); its fl_peak_kt is the wind at SEAR's maximum."""
    v = getattr(p, "fl_peak_pass_kt", None)
    return v if v is not None and np.isfinite(v) else p.fl_peak_kt


def drop_repeats(f):
    """A vortex message carries its mission's maximum flight-level wind into later messages (Andrew 1992: 170 kt
    at 15:27, 16:48 and 17:53 UTC on 23 Aug), so a repeat is not a new measurement. Keep the first of each run:
    same source, same value, each message < 6 h after the previous one. Twin of build_sear_hist_v2.drop_repeats."""
    f = f.sort_values("t")
    keep, last = [], {}
    for p in f.itertuples():
        prev = last.get(p.src)
        keep.append(not (prev is not None and prev[1] == p.v_peak_kt and p.t - prev[0] <= pd.Timedelta("6h")))
        last[p.src] = (p.t, p.v_peak_kt)
    return f[np.array(keep, dtype=bool)]


def r2_client():
    def secret(n):
        return subprocess.run(["/opt/homebrew/bin/gcloud", "secrets", "versions", "access", "latest", f"--secret={n}",
                               "--project=tc-atlas-web"], capture_output=True, text=True, check=True).stdout.strip()
    import boto3
    return boto3.client("s3", endpoint_url="https://4f3e5ab095ae4962e91af5b33c6deb54.r2.cloudflarestorage.com",
                        aws_access_key_id=secret("r2-access-key-id"), aws_secret_access_key=secret("r2-secret-access-key"),
                        region_name="auto")


def upload_only(atcfs) -> int:
    from concurrent.futures import ThreadPoolExecutor
    cli = r2_client()
    body = sorted(f for f in OUT.glob("*.json") if f.name != "index.json" and (not atcfs or f.stem in atcfs))

    def put(f):   # storm files are written gzipped; same headers as the inline upload in main()
        cli.put_object(Bucket="tc-atlas-rt", Key=f"{PREFIX}/{f.name}", Body=f.read_bytes(), ContentType="application/json",
                       ContentEncoding="gzip", CacheControl="public, max-age=86400")

    with ThreadPoolExecutor(max_workers=16) as ex:
        list(ex.map(put, body))
    cli.put_object(Bucket="tc-atlas-rt", Key=f"{PREFIX}/index.json", Body=(OUT / "index.json").read_bytes(),
                   ContentType="application/json", CacheControl="public, max-age=3600")
    print(f"uploaded {len(body)} storm files + index to {PREFIX}/")
    return 0


def main() -> int:
    global SRC, OUT, PREFIX, MODEL, NEW_CHAIN
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--atcf", nargs="*")
    ap.add_argument("--no-upload", action="store_true")
    ap.add_argument("--upload-only", action="store_true",
                    help="upload what OUT already holds (16 at a time, index last), no rebuild -- build with --no-upload first")
    ap.add_argument("--record", choices=["v1", "v3"], default="v1",
                    help="v1: the Stage 1 v4 / Stage 2 v8 record (sear-hist/v1); v3: HDOB re-scored with v6.1 / v11 (sear-hist/v3/detail)")
    a = ap.parse_args()
    if a.record == "v3":
        SRC, OUT, PREFIX, MODEL = RECORD_V3["SRC"], RECORD_V3["OUT"], RECORD_V3["PREFIX"], RECORD_V3["MODEL"]
        NEW_CHAIN = "v6.1/v11"
        a.no_upload = True          # a v3 build never uploads; --record v3 --upload-only after it has been checked
    if a.upload_only:
        return upload_only(a.atcf)
    OUT.mkdir(parents=True, exist_ok=True)
    cli = None if a.no_upload else r2_client()
    idx_p = OUT / "index.json"
    index = json.load(open(idx_p)) if idx_p.exists() else {"storms": {}}
    sys.path.insert(0, str(MLBT / "external" / "SEAR" / "Scripts"))
    from reduction import wl150_to_10m_factor
    frames, legs, hdob_atcf = {}, {}, set()
    for src, recompute, thin_s, hrd in SRC:
        if not (src / "sear_samples.parquet").exists():
            continue
        v61 = src_chain(src) == "v6.1/v11"
        s = pd.read_parquet(src / "sear_samples.parquet", columns=COLS + (["exceeds_fl_cross"] if v61 else []))
        # v3: the live job's flight-level gate per row (MLBT sear_rescore_v61.add_fl_gate); such a row never sets a maximum
        s["gate"] = s.pop("exceeds_fl_cross").fillna(False).astype(bool) if "exceeds_fl_cross" in s else False
        lm = pd.read_parquet(src / "sear_legmax.parquet")
        if a.atcf:
            s = s[s.atcf.isin(a.atcf)]; lm = lm[lm.atcf.isin(a.atcf)]
        s["y"] = s.pred_10m_peak_rmwcorr_ms.fillna(s.pred_10m_peak_ms) * KT
        s["y30"] = s.pred_10m_rmwcorr_ms.fillna(s.pred_10m_ms) * KT
        s["y_old"] = s.y
        if recompute:   # ruling 53 on a pre-ruling record: same WL150, current WL150->10 m factor
            corr = s.tdr_resolution_factor.fillna(1.0)
            wp = s.wl150_peak_ms.to_numpy(float); w = s.stage2_pred_wl150_ms.to_numpy(float)
            s["y"] = np.where(np.isfinite(wp), wl150_to_10m_factor(wp) * wp * corr * KT, s.y)
            s["y30"] = np.where(np.isfinite(w), wl150_to_10m_factor(w) * w * corr * KT, s.y30)
        s["chain"] = src_chain(src)
        if src_chain(src) == "v6.1/v11":    # v6: one pass at the 10-s scale; its 30-s column repeats it
            s["y30"] = np.nan
        # v3: a row above its crossing's flight-level maximum (the live gate) is not shown; its pass stays listed, flagged
        s = s[np.isfinite(s.y) & np.isfinite(s.aircraft_latitude) & ~s["gate"].astype(bool)].sort_values("observation_time_utc")
        if thin_s:      # strongest estimate per aircraft per thin_s seconds
            s["_bin"] = s.observation_time_utc.astype("int64") // (thin_s * 10**9)
            s = s.loc[s.groupby(["atcf", "tail", "_bin"]).y.idxmax()].sort_values("observation_time_utc")
        for atcf, g in s.groupby("atcf"):   # a storm can be in several sources (HDOB + HRD legs): merge obs
            frames.setdefault(atcf, []).append(g.drop(columns=["_bin"], errors="ignore"))
        for atcf, l in lm.groupby("atcf"):
            l = l.copy(); l["extra"] = bool(hrd); l["chain"] = src_chain(src)
            l["gate"] = l.exceeds_fl_max.fillna(False).astype(bool) if "exceeds_fl_max" in l else False
            if src_chain(src) == "v6.1/v11":
                l["y_30s_kt"] = np.nan
            legs.setdefault(atcf, []).append(l)
            if not hrd:
                hdob_atcf.add(atcf)
    # Fix operator (VDM max 10-s FL wind / F-deck; phase1/sear_fix_operator.py): the passes the 1-s / 30-s legs
    # miss. Combined exactly like phase1/fuse_wind.py (ruling 45 + addendum): HDOB legs win; HRD legs only for
    # storms without HDOB; a fix is dropped when a leg flight covers it (+-2 h), except that an HRD leg replaces
    # a fix only if the leg's FL peak is within 10% of the fix's (Georges 1998 147-kt pass kept).
    fx = pd.read_parquet(MLBT / "phase1" / "out" / "sear" / "sear_fix.parquet")
    if a.atcf:
        fx = fx[fx.atcf.isin(a.atcf)]
    fx["t"] = pd.to_datetime(fx.time, utc=True)
    wref = fx.wl150_atpeak_ms.where(np.isfinite(fx.wl150_atpeak_ms), fx.stage2_pred_wl150_ms).to_numpy(float)
    f_old = np.array([0.925, 0.898, 0.875, 0.853, 0.875])[np.clip(np.searchsorted([0, 20, 30, 40, 50], wref, side="right") - 1, 0, 4)]
    fx["sc53"] = 1.0   # sear_fix re-run under ruling 53 (2026-09-26); was wl150_to_10m_factor(wref) / f_old
    FX = dict(list(fx.groupby("atcf")))
    iso = lambda t: pd.Timestamp(t).strftime("%Y-%m-%dT%H:%M:%SZ")
    fnum = lambda v, nd=1: None if v is None or not np.isfinite(v) else round(float(v), nd)
    for atcf in sorted(set(frames) | set(legs) | set(FX)):
        g = pd.concat(frames[atcf], ignore_index=True).sort_values("observation_time_utc") if atcf in frames else pd.DataFrame(columns=COLS + ["y", "y30", "y_old"])
        L = pd.concat(legs.get(atcf, [pd.DataFrame()]), ignore_index=True)
        if len(L):
            L = L[~L.extra] if atcf in hdob_atcf else L        # HRD legs only where HDOB has no legs
            L["t"] = pd.to_datetime(L.time, utc=True)
        tails = sorted(g["tail"].astype(str).unique()) if len(g) else []
        ti = {t: i for i, t in enumerate(tails)}
        obs = {"t": (g.observation_time_utc.astype("int64") // 10**9).tolist() if len(g) else [],
               "lat": g.aircraft_latitude.astype(float).round(3).tolist() if len(g) else [],
               "lon": g.aircraft_longitude.astype(float).round(3).tolist() if len(g) else [],
               "y": g.y.round().astype(int).tolist() if len(g) else [], "y30": g.y30.round().fillna(-1).astype(int).tolist() if len(g) else [],
               "r": g.radius_km.round(1).where(np.isfinite(g.radius_km), None).tolist() if len(g) else [],
               "az": g.azimuth_deg.round().where(np.isfinite(g.azimuth_deg), None).tolist() if len(g) else [],
               "ac": [ti[str(t)] for t in g["tail"]] if len(g) else []}
        passes = []
        for p in (L.sort_values("time").itertuples() if len(L) else []):
            tp = int(pd.Timestamp(p.time).timestamp())
            near = g[g.mission_id == p.mission] if len(g) else g
            k = int(np.argmin(np.abs((near.observation_time_utc.astype("int64") // 10**9).to_numpy() - tp))) if len(near) else None
            row = near.iloc[k] if k is not None else None
            sc = float(row.y / row.y_old) if row is not None and row.y_old and np.isfinite(row.y_old) else 1.0
            passes.append({"t": iso(p.time), "src": "hrd" if p.extra else "hdob", "mission": p.mission, **({"chain": p.chain} if NEW_CHAIN else {}),
                           "tail": None if row is None else str(row["tail"]),
                           "lat": None if row is None else fnum(row.aircraft_latitude, 3), "lon": None if row is None else fnum(row.aircraft_longitude, 3),
                           "y_kt": fnum(p.y_kt * sc), "y_corr_kt": fnum(p.y_corr_kt * sc), "y_30s_kt": fnum(p.y_30s_kt * sc),
                           "fl_peak_kt": fnum(pass_peak(p), 0), "rmw_km": fnum(p.rmw_km), "r_over_rmw": fnum(p.r_over_rmw, 2),
                           **({"gate": True} if bool(getattr(p, "gate", False)) else {})})
        if atcf in FX:
            f = drop_repeats(FX[atcf])
            if len(L):
                keep = np.ones(len(f), dtype=bool)
                for mis, lg in L.groupby("mission"):
                    # fp: the flight-level wind where SEAR peaks (MLBT fl_kt), as this rule has always read it
                    t0, t1, fp, ex = lg.t.min(), lg.t.max(), lg.fl_kt.max(), bool(lg.extra.any())
                    cov = ((f.t >= t0 - pd.Timedelta("2h")) & (f.t <= t1 + pd.Timedelta("2h"))).to_numpy()
                    if ex:
                        cov &= (f.v_peak_kt.to_numpy() <= 1.1 * fp)
                    keep &= ~cov
                f = f[keep]
            for p in f.sort_values("t").itertuples():
                passes.append({"t": iso(p.t), "src": "fix-" + str(p.src).lower(), "mission": None, "tail": None, **({"chain": "v4/v8"} if NEW_CHAIN else {}),
                               "lat": fnum(p.lat, 3), "lon": None,
                               "y_kt": fnum(p.y_kt * p.sc53), "y_corr_kt": fnum(p.y_corr_kt * p.sc53), "y_30s_kt": None,
                               "fl_peak_kt": fnum(p.v_peak_kt, 0), "rmw_km": fnum(p.rmw_km), "r_over_rmw": fnum(p.r_over_rmw, 2)})
        passes.sort(key=lambda q: q["t"])
        # v3: a storm with v6.1 flights takes its maximum from them, plus older-chain passes where no v6.1 pass is within 6 h
        gch = g["chain"].astype(str).to_numpy() if (len(g) and "chain" in g) else np.array([], dtype=object)
        has_new = NEW_CHAIN is not None and (bool((gch == NEW_CHAIN).any()) or any(q.get("chain") == NEW_CHAIN for q in passes))
        # an older-chain (vortex-message) pass counts only with no new-chain pass within 6 h (as build_sear_hist_v2 --record v3)
        if has_new:
            tn = np.array([pd.Timestamp(q["t"]).timestamp() for q in passes if q.get("chain") == NEW_CHAIN and not q.get("gate")])
            for q in passes:
                if q.get("chain") != NEW_CHAIN and tn.size and np.min(np.abs(tn - pd.Timestamp(q["t"]).timestamp())) <= 6 * 3600:
                    q["nc"] = True
        counts = lambda q: not q.get("gate") and not q.get("nc")   # noqa: E731
        gok = ~g["gate"].astype(bool).to_numpy() if (len(g) and "gate" in g) else np.ones(len(g), dtype=bool)
        gy = g.y[(gch == NEW_CHAIN) & gok] if has_new else g.y[gok]
        pmax = max((q["y_corr_kt"] for q in passes if q["y_corr_kt"] is not None and counts(q)), default=None)
        omax = int(round(gy.max())) if len(gy) else None
        cand = [v for v in (pmax, omax) if v is not None]
        if not cand:
            continue
        mx = int(round(max(cand)))
        src_mx = "obs" if (omax is not None and omax >= (pmax or -1)) else next(q["src"] for q in passes if q["y_corr_kt"] == pmax and counts(q))
        if src_mx == "obs":                    # the chain of whatever sets the maximum
            max_chain = NEW_CHAIN if has_new else (str(g.chain.iloc[int(np.argmax(g.y.to_numpy()))]) if "chain" in g else None)
        else:
            max_chain = next((q.get("chain") for q in passes if q["y_corr_kt"] == pmax and counts(q)), None)
        era = "extrapolated" if int(atcf[-4:]) < 1997 else "trained"   # SEAR training data start 1997 (ruling 54)
        out = {"atcf": atcf, "model": MODEL, "era": era, "n": len(g), "max_kt": mx, "max_src": src_mx, "obs_max_kt": omax, "pass_max_kt": pmax,
               **({"max_chain": max_chain} if NEW_CHAIN else {}),
               "aircraft": tails, "obs": obs, "passes": passes, "generated": datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")}
        raw = gzip.compress(json.dumps(out, separators=(",", ":"), allow_nan=False).encode(), 9)
        (OUT / f"{atcf}.json").write_bytes(raw)
        index["storms"][atcf] = {"max_kt": mx, "max_src": src_mx, "era": era, "n": len(g), "n_passes": len(passes), **({"max_chain": max_chain} if NEW_CHAIN else {})}
        if cli is not None:
            cli.put_object(Bucket="tc-atlas-rt", Key=f"{PREFIX}/{atcf}.json", Body=raw, ContentType="application/json",
                           ContentEncoding="gzip", CacheControl="public, max-age=86400")
        print(f"{atcf}: {len(g):,} obs, {len(passes)} passes, max {mx} kt ({src_mx}), {len(raw)/1024:.0f} KB", flush=True)
    index.update({"model": MODEL, "generated": datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")})
    idx_p.write_text(json.dumps(index, separators=(",", ":")))
    if cli is not None:
        cli.put_object(Bucket="tc-atlas-rt", Key=f"{PREFIX}/index.json", Body=idx_p.read_bytes(), ContentType="application/json",
                       CacheControl="public, max-age=3600")
    print(f"index: {len(index['storms'])} storms")
    return 0


if __name__ == "__main__":
    sys.exit(main())
