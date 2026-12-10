#!/usr/bin/env python3
"""Publish MLBT's SEAR record v4 (2026-12-02): every era on the real-time chain, each value saying what it rests on.

Source (read only): MLBT phase1/out/sear_v61_era5/ (Atlantic), sear_v61_era5_ep/ (East / Central Pacific),
sear_v61_era5_wp/ (Megi 2010), written by ~/Data/MLBT/sear_full/scripts/collect_era5.py:
  - every flight 1976-2025 and every vortex-message / F-deck fix 1989-2025 scored with Stage 1 v6.1 / Stage 2 v11
    through realtime/sear_rt.py, with the training's environment (ERA5: TC-PRIMED's diagnostics 1998-2025, the same
    computed from ERA5 1976-1997);
  - each sample and pass labelled: feed (1-s / HDOB / 10-s->HDOB / 1-s->HDOB / 1-min / 1-min (filled) / 1-min HDOB /
    VDM / F-deck fix), centre (VDM / F-deck / aircraft-only), environment (ERA5 (TC-PRIMED) / ERA5), era;
  - passes from 1-min data divided by the measured 1-min / full-rate ratio (cal "1-min", shown with an asterisk), and
    vortex-message passes calibrated against full passes (cal "message"); both carry their 10-90% range;
  - a vortex-message pass counts toward a storm's maximum unless its own aircraft's pass is in the record or a flight
    within +-3 h measured at least its maximum flight-level wind ("nc" with the reason otherwise).

Two outputs, the same schemas the site reads (bin/build_sear_hist_v2.py for the SEAR tab, bin/build_sear_hist.py for
Storm Detail), plus the labels:
  ~/Data/sear_hist_v4         -> sear-hist/v4/          index.json, <ATCF>.json, <ATCF>/<flight>.json
  ~/Data/sear_hist_v4_detail  -> sear-hist/v4/detail/   index.json, <ATCF>.json (gzip)
1-s flights are shown at 10 s (the strongest estimate per 10 s, else the strongest flight-level wind); pass maxima are
computed from every row before the thinning. A storm's maximum is the highest counting pass.

Usage: python3 bin/build_sear_hist_v4.py [--atcf AL132025 ...]     # build both, no network
       python3 bin/build_sear_hist_v4.py --upload-only              # upload both builds to R2 (index last)
"""
from __future__ import annotations

import argparse
import gzip
import importlib.util
import json
import sys
from collections import Counter
from datetime import datetime, timezone
from pathlib import Path

import numpy as np
import pandas as pd

HERE = Path(__file__).resolve().parent
_spec = importlib.util.spec_from_file_location("bsh2", HERE / "build_sear_hist_v2.py")
V2 = importlib.util.module_from_spec(_spec); _spec.loader.exec_module(V2)   # helpers only: arr, fnum, iso, split_flights, ...

MLBT = V2.MLBT
P1 = MLBT / "phase1" / "out"
SRC = [("al", P1 / "sear_v61_era5"), ("ep", P1 / "sear_v61_era5_ep"), ("wp", P1 / "sear_v61_era5_wp")]
CAL = Path.home() / "Data" / "MLBT" / "sear_full" / "coarse_calibration_era5.csv"
OUT, OUT_D = Path.home() / "Data" / "sear_hist_v4", Path.home() / "Data" / "sear_hist_v4_detail"
PREFIX, PREFIX_D = "sear-hist/v4", "sear-hist/v4/detail"
KT = V2.KT
CHAIN_LABEL = "v6.1/v11"   # every pass's chain label; bin/build_sear_hist_v6.py sets "v6.1/v13" (operational WL150, 2026-12)
THIN_S = 10
MODEL = ("SEAR historical record v4: every flight 1976-2025 and every vortex message 1989-2025 scored with the real-time "
         "chain, Stage 1 v6.1 / Stage 2 v11 (trained through 2024), with the training's ERA5 environment -- MLBT historical record")
CHAIN = {"all": {"stage1": "v6.1", "stage2": "v11"}, "record": "v4",
         "environment": "ERA5: TC-PRIMED diagnostics 1998-2025, computed from ERA5 the same way 1976-1997",
         "note": "the real-time chain for every era; each pass names its feed, centre and environment"}
FEED_KIND = {
    "1-s": "1-s flight-level data, replayed as the real-time 1-s feed (shown at 10 s)",
    "HDOB": "HDOB 30-s messages (the reported peak 10-s wind)",
    "10-s->HDOB": "Air Force 10-s file, rebuilt as 30-s HDOB messages (the live Air Force feed)",
    "1-s->HDOB": "Air Force 1-s file, rebuilt as 30-s HDOB messages (the live Air Force feed)",
    "1-min": "1-minute values; calibrated against full-rate data (they read a few percent low uncorrected)",
    "1-min (filled)": "about 1-minute values filled in to 1 s; calibrated against full-rate data",
    "1-min HDOB": "Air Force 1-minute HDOB messages; calibrated against 30-s HDOB",
}
FEED_SHORT = {"1-s": "1-s", "HDOB": "HDOB 30-s", "10-s->HDOB": "10-s → HDOB", "1-s->HDOB": "1-s → HDOB",
              "1-min": "1-min*", "1-min (filled)": "1-min*", "1-min HDOB": "1-min HDOB*"}
CAL_FEEDS = {"1-min": ("min30", "1s"), "1-min (filled)": ("min30", "hdob"), "1-min HDOB": ("hdob60", "hdob")}
BANDS, BL = [0, 64, 96, 113, 137, 400], ["<64", "64-95", "96-112", "113-136", ">=137"]
COLS = ["atcf", "mission_id", "tail", "observation_time_utc", "aircraft_latitude", "aircraft_longitude", "aircraft_height_km",
        "fl_pres_mb", "radius_km", "azimuth_deg", "r_over_rmw", "wind_30s_ms", "flight_level_peak_kt", "sfmr_kt",
        "stage1_peak_500m_ms", "pred_10m_peak_rmwcorr_ms", "pred_10m_peak_ms", "exceeds_fl_cross", "feed",
        "center_label", "env_label"]


def pretty_tail(t) -> str:
    """Aircraft whose files carry no tail number (MLBT labels them AC-<letter><n>-<mmdd>): 'USAF', 'Aircraft F' (HRD's
    1976-1980 'F' files), 'Aircraft A' (Donna 1960)."""
    t = str(t)
    if t.startswith("AC-U") or t.startswith("AC-u"):
        return "USAF"
    if t.startswith("AC-F"):
        return "Aircraft F"
    if t.startswith("AC-A"):
        return "Aircraft A"
    return t


def calib_table():
    C = pd.read_csv(CAL)
    return {(r.variant, r.ref, r.band): (float(r.q50), int(r.n)) for r in C.itertuples()}


def row_q50(feed: pd.Series, fl: pd.Series, cal: dict) -> np.ndarray:
    """q50 of the 1-min calibration for each row (by band of the row's own flight-level wind), 1 elsewhere."""
    q = np.ones(len(feed))
    for f, (v, ref) in CAL_FEEDS.items():
        m = (feed == f).to_numpy()
        if not m.any():
            continue
        band = pd.cut(fl[m], BANDS, right=False, labels=BL).astype(str).to_numpy()
        q[m] = [cal[(v, ref, b)][0] if (v, ref, b) in cal and cal[(v, ref, b)][1] >= 20 else cal[(v, ref, "all")][0] for b in band]
    return q


def load(atcfs):
    cal = calib_table()
    S, L, meta = [], [], {}
    for name, d in SRC:
        p = d / "sear_samples.parquet"
        if not p.exists():
            continue
        meta[name] = {"path": str(d.relative_to(MLBT)), "mtime": datetime.fromtimestamp(p.stat().st_mtime, timezone.utc).strftime("%Y-%m-%dT%H:%MZ")}
        import pyarrow.parquet as pq
        flt = [("atcf", "in", list(atcfs))] if atcfs else None
        s = pq.read_table(p, columns=COLS, filters=flt).to_pandas(strings_to_categorical=True)   # ~25 M rows: codes, not strings
        s["tail"] = s["tail"].astype(object).map(pretty_tail).astype("category")
        s["gate"] = s.pop("exceeds_fl_cross").fillna(False).astype(bool)
        s["y"] = s.pred_10m_peak_rmwcorr_ms.fillna(s.pred_10m_peak_ms) * KT
        s["fl"] = pd.to_numeric(s.flight_level_peak_kt, errors="coerce").fillna(s.wind_30s_ms * KT)
        q = row_q50(s.feed, s.fl, cal)
        s["y"] = s.y / q                                  # 1-min rows: the calibrated estimate (the passes are too)
        s["cal"] = np.where(q != 1.0, "1-min", None)
        s = s[np.isfinite(s.aircraft_latitude) & np.isfinite(s.aircraft_longitude) & (np.isfinite(s.fl) | np.isfinite(s.y))]
        # 1-s rows: the strongest estimate per aircraft per THIN_S s (else the strongest wind); other feeds as they are
        one = s.feed.eq("1-s").to_numpy()
        if one.any():
            a1 = s[one].copy()
            a1["_bin"] = a1.observation_time_utc.astype("int64") // (THIN_S * 10**9)
            a1["_score"] = np.where(np.isfinite(a1.y) & ~a1.gate, 1e4 + a1.y, a1.fl.fillna(-1.0))
            a1 = a1.loc[a1.groupby(["atcf", "mission_id", "tail", "_bin"], observed=True)._score.idxmax()].drop(columns=["_bin", "_score"])
            s = pd.concat([s[~one], a1], ignore_index=True)
        s["src"] = "flight"
        S.append(s.drop(columns=["pred_10m_peak_rmwcorr_ms", "pred_10m_peak_ms", "flight_level_peak_kt", "wind_30s_ms"]))
        lm = pd.read_parquet(d / "sear_legmax.parquet")
        if atcfs:
            lm = lm[lm.atcf.isin(atcfs)]
        lm["tail"] = lm["tail"].map(lambda t: pretty_tail(t) if t is not None and str(t) not in ("AF", "NOAA") else t)
        L.append(lm)
        print(f"{name}: {len(S[-1]):,} rows shown, {S[-1].atcf.nunique()} storms, {len(lm):,} passes", flush=True)
    S = pd.concat(S, ignore_index=True)
    for c in ("atcf", "mission_id", "tail", "feed", "center_label", "env_label", "cal", "src"):
        if c in S:
            S[c] = S[c].astype("category")
    S = S.sort_values(["atcf", "observation_time_utc"], kind="stable")
    L = pd.concat(L, ignore_index=True)
    L["t"] = pd.to_datetime(L.time, utc=True)
    return S, L, meta


def mode(x):
    x = [v for v in x if v is not None and not (isinstance(v, float) and not np.isfinite(v))]
    return Counter(x).most_common(1)[0][0] if x else None


def labels(p) -> dict:
    out = {}
    for k, c in (("feed", "feed"), ("center", "center_label"), ("env", "env_label")):
        v = getattr(p, c, None)
        if v is not None and not (isinstance(v, float) and not np.isfinite(v)):
            out[k] = str(v)
    return out


def build(a):
    S, Lall, meta = load(a.atcf)
    fnum, iso, arr = V2.fnum, V2.iso, V2.arr
    names = V2.ibtracs_by_atcf()
    tracks = V2.ibtracs_tracks()
    for d in (OUT, OUT_D):
        d.mkdir(parents=True, exist_ok=True)
    index = {"storms": {}}
    index_d = {"storms": {}}
    cats = [c for c in S.columns if isinstance(S[c].dtype, pd.CategoricalDtype)]
    SG = {a: g.astype({c: object for c in cats}) for a, g in S.groupby("atcf", sort=False, observed=True)}
    LG = dict(list(Lall.groupby("atcf")))
    total = 0
    for atcf in sorted(set(SG) | set(LG)):
        g = SG.get(atcf, S.iloc[0:0]).reset_index(drop=True)
        L = LG.get(atcf, Lall.iloc[0:0]).sort_values("t")
        # a vortex message carries its mission's maximum wind into later messages (Andrew 1992: 170 kt at 15:27, 16:48 and
        # 17:53 UTC): keep the first of each run of the same value, as the published record does (build_sear_hist_v2)
        fxr = L[L.src == "fix"]
        if len(fxr):
            keep = V2.drop_repeats(fxr.assign(v_peak_kt=fxr.fl_peak_kt, src=fxr.fix_source.astype(str))).index
            L = L[(L.src != "fix") | L.index.isin(keep)]
        T = (g.observation_time_utc.astype("int64").to_numpy() // 10**9) if len(g) else np.array([], dtype=np.int64)
        year = int(atcf[4:8])
        era = "extrapolated" if year < 1997 else "trained"
        # ── flights ──
        flights, fl_files = [], []
        for mis, tail, src, ix, t0, t1 in (V2.split_flights(g) if len(g) else []):
            h = g.loc[ix]
            yy = h.y.to_numpy(float); ff = h.fl.to_numpy(float); gg = h.gate.to_numpy(bool)
            yok = np.where(gg, np.nan, yy)
            ffs = ff[V2.core_mask(h)]
            feed = mode(h.feed.tolist()) or "HDOB"
            key = V2.safe_key(pd.Timestamp(t0, unit="s").strftime("%Y%m%dT%H%M"), tail, mis)
            z = h.aircraft_height_km.to_numpy(float) * 1000
            cal = "1-min" if feed in CAL_FEEDS else None
            fd = {"key": key, "mission": mis, "tail": tail, "src": "flight", "feed": feed, "kind": FEED_KIND.get(feed, feed),
                  "kshort": FEED_SHORT.get(feed, feed), "chain": CHAIN_LABEL, **({"cal": cal} if cal else {}),
                  "env": mode(h.env_label.tolist()), "t0": t0, "t1": t1, "n": int(len(h)), "n_scored": int(np.isfinite(yok).sum()),
                  "fl_max_kt": int(round(ffs.max())) if len(ffs) else None,
                  "y_max_kt": int(round(np.nanmax(yok))) if np.isfinite(yok).any() else None,
                  **({"n_gate": int(gg.sum())} if gg.any() else {}), "pass_max_kt": None, "n_passes": 0,
                  "z_med_m": int(round(np.nanmedian(z))) if np.isfinite(z).any() else None}
            flights.append(fd)
            fl_files.append((key, {"atcf": atcf, "key": key, "mission": mis, "tail": tail, "src": "flight", "feed": feed,
                                   "kind": fd["kind"], "chain": CHAIN_LABEL, **({"cal": cal} if cal else {}),
                                   "obs": {"t": (h.observation_time_utc.astype("int64") // 10**9).tolist(),
                                           "lat": arr(h.aircraft_latitude, 3), "lon": arr(h.aircraft_longitude, 3),
                                           "fl": arr(ff, 0), "z": arr(z, 0), "p": arr(h.fl_pres_mb, 1),
                                           "y5": arr(h.stage1_peak_500m_ms.to_numpy(float) * KT, 0),
                                           "y": arr(yok, 0), "y30": [None] * len(h),
                                           "r": arr(h.radius_km, 1), "az": arr(h.azimuth_deg, 0),
                                           "rr": arr(h.r_over_rmw, 2), "sf": arr(h.sfmr_kt, 0)}}))

        def flight_of(tp, mission=None, tail=None):
            best, bd = None, None
            for i, f in enumerate(flights):
                if mission is not None and f["mission"] != mission:
                    continue
                if tail is not None and f["tail"] != tail:
                    continue
                if f["t0"] - 900 <= tp <= f["t1"] + 900:
                    dd = 0 if f["t0"] <= tp <= f["t1"] else min(abs(tp - f["t0"]), abs(tp - f["t1"]))
                    if bd is None or dd < bd:
                        best, bd = i, dd
            return best

        # ── passes ──
        passes = []
        mids = g.mission_id.astype(str).to_numpy() if len(g) else np.array([], dtype=object)
        for p in L.itertuples():
            tp = int(p.t.timestamp())
            rng = [fnum(getattr(p, "y_range_lo_kt", None)), fnum(getattr(p, "y_range_hi_kt", None))]
            rng = rng if all(v is not None for v in rng) else None
            if p.src == "flight":
                m = (mids == str(p.mission)) & (g["tail"].astype(str).to_numpy() == str(p.tail)) if len(g) else np.array([], dtype=bool)
                k = None
                if m.any():
                    cand = np.flatnonzero(m); k = cand[int(np.argmin(np.abs(T[cand] - tp)))]
                row = g.iloc[k] if k is not None else None
                cal = getattr(p, "cal", None) if isinstance(getattr(p, "cal", None), str) else None
                passes.append({"t": iso(p.time), "src": "flight", "mission": str(p.mission), "tail": str(p.tail), "chain": CHAIN_LABEL,
                               "f": flight_of(tp, str(p.mission), str(p.tail)), **labels(p),
                               **({"era": "extrapolated"} if era == "extrapolated" else {}),
                               "lat": fnum(p.lat, 3) if getattr(p, "lat", None) is not None else (None if row is None else fnum(row.aircraft_latitude, 3)),
                               "lon": fnum(p.lon, 3) if getattr(p, "lon", None) is not None else (None if row is None else fnum(row.aircraft_longitude, 3)),
                               "r": fnum(getattr(p, "r_km", None), 1), "az": fnum(getattr(p, "az_deg", None), 0),
                               "y_kt": fnum(p.y_kt), "y_corr_kt": fnum(p.y_corr_kt), "y_30s_kt": None,
                               "fl_peak_kt": fnum(V2.pass_peak(p), 0), "fl_at_kt": fnum(getattr(p, "fl_kt", None), 0),
                               "rmw_km": fnum(p.rmw_km), "r_over_rmw": fnum(p.r_over_rmw, 2), "height_km": fnum(getattr(p, "height_km", None), 2),
                               **({"cal": cal, "y_raw_kt": fnum(getattr(p, "y_raw_kt", None)), "y_range": rng} if cal else {}),
                               **({"gate": True} if str(p.exceeds_fl_max) == "True" else {})})
            else:
                why = getattr(p, "count_why", None)
                passes.append({"t": iso(p.time), "src": "fix-" + str(p.fix_source).lower(), "mission": None, "tail": None, "chain": CHAIN_LABEL,
                               "f": flight_of(tp), **labels(p), **({"era": "extrapolated"} if era == "extrapolated" else {}),
                               "variant": getattr(p, "variant", None), "radius_src": getattr(p, "radius_source", None),
                               "lat": fnum(p.lat, 3), "lon": None, "r": None, "az": None,
                               "y_kt": fnum(p.y_kt), "y_corr_kt": fnum(p.y_corr_kt), "y_30s_kt": None,
                               "fl_peak_kt": fnum(p.fl_peak_kt, 0), "rmw_km": fnum(p.rmw_km), "r_over_rmw": 1.0,
                               "cal": "message", "y_synth_kt": fnum(getattr(p, "y_synth_kt", None)), "y_range": rng,
                               **({"nc": True, "nc_why": why} if str(p.counts) != "True" else {})})
        passes.sort(key=lambda q: q["t"])
        counts = lambda q: q["y_corr_kt"] is not None and not q.get("gate") and not q.get("nc")   # noqa: E731
        for q in passes:
            if q["f"] is None or q["y_corr_kt"] is None:
                continue
            fr = flights[q["f"]]; fr["n_passes"] += 1
            if counts(q):
                fr["pass_max_kt"] = max(fr["pass_max_kt"] or 0, q["y_corr_kt"])
        cnt = [q for q in passes if counts(q)]
        if not cnt:
            continue
        qm = max(cnt, key=lambda q: q["y_corr_kt"])
        mx = int(round(qm["y_corr_kt"]))
        at = {"t": int(pd.Timestamp(qm["t"]).timestamp()), "lat": fnum(qm["lat"], 2), "lon": fnum(qm["lon"], 2)}
        if at["lon"] is None:
            bp = V2.bt_pos(tracks, names.get(atcf, {}).get("sid"), at["t"])
            if bp:
                at.update({"lat": at["lat"] if at["lat"] is not None else fnum(bp[0], 2), "lon": fnum(bp[1], 2), "pos": "bt"})
        maxlab = {"max_feed": qm.get("feed"), "max_center": qm.get("center"), "max_env": qm.get("env"),
                  **({"max_cal": qm["cal"], "max_range": qm.get("y_range")} if qm.get("cal") else {})}
        core = g.fl.to_numpy(float)[V2.core_mask(g)] if len(g) else np.array([])
        flmax, fl_src = (int(round(core.max())), "flight") if len(core) else (None, None)
        for q in passes:
            v = q["fl_peak_kt"]
            if q["src"].startswith("fix") and v is not None and (flmax is None or v > flmax):
                flmax, fl_src = int(round(v)), "vdm"
        nm = names.get(atcf, {})
        feeds = sorted({f["feed"] for f in flights})
        out = {"atcf": atcf, "name": nm.get("name"), "year": nm.get("year") or year, "sid": nm.get("sid"), "basin": nm.get("basin"),
               "schema": 2, "model": MODEL, "chain": CHAIN, "era": era, "chains": [CHAIN_LABEL], "max_chain": CHAIN_LABEL,
               "max_kt": mx, "max_src": qm["src"], **maxlab, "max_at": at, "obs_max_kt": None, "pass_max_kt": qm["y_corr_kt"],
               "fl_max_kt": flmax, "fl_max_src": fl_src, "feeds": feeds, "flights": flights, "passes": passes,
               "generated": datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")}
        sd = OUT / atcf
        sd.mkdir(exist_ok=True)
        for old in sd.glob("*.json"):
            old.unlink()
        nb = 0
        for key, body in fl_files:
            raw = json.dumps(body, separators=(",", ":"), allow_nan=False)
            (sd / f"{key}.json").write_text(raw); nb += len(raw)
        raw = json.dumps(out, separators=(",", ":"), allow_nan=False)
        (OUT / f"{atcf}.json").write_text(raw); nb += len(raw)
        total += nb
        index["storms"][atcf] = {"name": nm.get("name"), "year": out["year"], "sid": nm.get("sid"), "basin": nm.get("basin"), "era": era,
                                 "max_kt": mx, "max_src": qm["src"], **maxlab, "max_at": at, "max_chain": CHAIN_LABEL, "chains": [CHAIN_LABEL],
                                 "fl_max_kt": flmax, "fl_max_src": fl_src, "n_flights": len(flights), "n_passes": len(passes),
                                 "feeds": feeds,
                                 "t0": flights[0]["t0"] if flights else int(pd.Timestamp(passes[0]["t"]).timestamp())}
        # ── Storm Detail twin (bin/build_sear_hist.py schema) ──
        tails = sorted(g["tail"].astype(str).unique()) if len(g) else []
        ti = {t: i for i, t in enumerate(tails)}
        gs = g[np.isfinite(g.y) & ~g.gate] if len(g) else g
        det = {"atcf": atcf, "model": MODEL, "era": era, "n": int(len(gs)), "max_kt": mx, "max_src": qm["src"], **maxlab,
               "obs_max_kt": None, "pass_max_kt": qm["y_corr_kt"], "max_chain": CHAIN_LABEL, "aircraft": tails,
               "obs": {"t": (gs.observation_time_utc.astype("int64") // 10**9).tolist() if len(gs) else [],
                       "lat": gs.aircraft_latitude.astype(float).round(3).tolist() if len(gs) else [],
                       "lon": gs.aircraft_longitude.astype(float).round(3).tolist() if len(gs) else [],
                       "y": gs.y.round().astype(int).tolist() if len(gs) else [], "y30": [-1] * len(gs),
                       "r": gs.radius_km.round(1).where(np.isfinite(gs.radius_km), None).tolist() if len(gs) else [],
                       "az": gs.azimuth_deg.round().where(np.isfinite(gs.azimuth_deg), None).tolist() if len(gs) else [],
                       "ac": [ti[str(t)] for t in gs["tail"]] if len(gs) else []},
               "passes": [{k: q.get(k) for k in ("t", "src", "mission", "tail", "chain", "lat", "lon", "y_kt", "y_corr_kt", "y_30s_kt",
                                                  "fl_peak_kt", "rmw_km", "r_over_rmw", "gate", "nc", "nc_why", "feed", "center", "env",
                                                  "cal", "y_range") if q.get(k) is not None} for q in passes],
               "generated": out["generated"]}
        (OUT_D / f"{atcf}.json").write_bytes(gzip.compress(json.dumps(det, separators=(",", ":"), allow_nan=False).encode(), 9))
        index_d["storms"][atcf] = {"max_kt": mx, "max_src": qm["src"], **maxlab, "era": era, "n": int(len(gs)), "n_passes": len(passes),
                                   "max_chain": CHAIN_LABEL}
        print(f"{atcf} {nm.get('name') or '':<10} {len(flights):3d} flights {len(g):7,d} obs {len(passes):4d} passes max {mx} kt "
              f"({qm['src']}, {qm.get('feed')}) {nb / 1024:7.0f} KB", flush=True)
    gen = datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")
    index.update({"schema": 2, "model": MODEL, "chain": CHAIN, "sources": meta, "generated": gen})
    (OUT / "index.json").write_text(json.dumps(index, separators=(",", ":"), allow_nan=False))
    index_d.update({"model": MODEL, "chain": CHAIN, "generated": gen})
    (OUT_D / "index.json").write_text(json.dumps(index_d, separators=(",", ":")))
    print(f"index: {len(index['storms'])} storms, {total / 1e6:.1f} MB raw -> {OUT}; detail -> {OUT_D}")


def upload():
    cli = V2.r2_client()
    from concurrent.futures import ThreadPoolExecutor

    def put(key, body, cc, gz):
        cli.put_object(Bucket="tc-atlas-rt", Key=key, Body=body if gz else gzip.compress(body, 9), ContentType="application/json",
                       ContentEncoding="gzip", CacheControl=cc)

    n = 0
    for out, prefix, pregz in ((OUT, PREFIX, False), (OUT_D, PREFIX_D, True)):
        files = sorted(f for f in out.rglob("*.json") if f.name != "index.json")
        with ThreadPoolExecutor(max_workers=16) as ex:
            for _ in ex.map(lambda f: put(f"{prefix}/{f.relative_to(out).as_posix()}", f.read_bytes(), "public, max-age=86400", pregz), files):
                n += 1
                if n % 500 == 0:
                    print(f"  {n}", flush=True)
        put(f"{prefix}/index.json", (out / "index.json").read_bytes(), "public, max-age=3600", False)   # the index goes last
        n += 1
        print(f"uploaded {len(files) + 1} objects to {prefix}/", flush=True)


def main() -> int:
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--atcf", nargs="*")
    ap.add_argument("--upload-only", action="store_true", help="upload both builds as they are (index last)")
    a = ap.parse_args()
    if a.upload_only:
        upload(); return 0
    build(a)
    return 0


if __name__ == "__main__":
    sys.exit(main())
