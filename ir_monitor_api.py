"""
ir_monitor_api.py — Real-Time IR Monitor API Endpoints
========================================================
Provides endpoints for the Real-Time IR Monitor page:
  - GET /active-storms     — List all active TCs worldwide
  - GET /storm/{id}/ir     — Fetch IR animation frames for a storm
  - GET /storm/{id}/metadata — Storm metadata + intensity history

How to integrate (in tc_radar_api.py):
    from ir_monitor_api import router as ir_monitor_router
    app.include_router(ir_monitor_router, prefix="/ir-monitor")

Covers Atlantic + East Pacific (NHC ATCF), Western Pacific,
Indian Ocean, and Southern Hemisphere (JTWC B-deck).
"""

import base64
import gc
import gzip
import hashlib
import io
import json
import logging
import math
import os
import re
import threading

# Module-level logger so the various .warning() / .debug() calls in the
# shear endpoints (added during the env-profile + Helmholtz work) don't
# blow up with NameError when their except branches fire. Routes Python's
# logging through Cloud Run's default stderr capture.
logger = logging.getLogger("ir_monitor_api")
import time
import traceback
from collections import OrderedDict
from datetime import datetime as _dt, timedelta, timezone
from pathlib import Path
from typing import Optional

import numpy as np
from fastapi import APIRouter, Header, HTTPException, Query, Request
from fastapi.responses import JSONResponse, RedirectResponse, Response

# Shared satellite IR module
from satellite_ir import (
    select_goes_sat,
    satellite_name_from_bucket,
    find_goes_file,
    open_goes_subset,
    render_ir_png,
    build_frame_times,
    fetch_ir_frame,
    fetch_ir_tb_raw,
    fetch_band_raw,
    BAND_RANGES,
    VIS_BAND,
    WV_BAND,
    SWIR_BAND,
)

from tc_center_fix import find_ir_center, apply_center_gates
import favorability   # shared ventilation-index physics (also used by the climo builder)

try:
    import requests as _requests
except ImportError:
    _requests = None

# ---------------------------------------------------------------------------
# Router
# ---------------------------------------------------------------------------
router = APIRouter(tags=["IR Monitor"])

# ---------------------------------------------------------------------------
# Configuration
# ---------------------------------------------------------------------------

# NHC ATCF A-deck sources
NHC_ATCF_BASE = "https://ftp.nhc.noaa.gov/atcf/aid_public"
NHC_BDECK_BASE = "https://ftp.nhc.noaa.gov/atcf/btk"
# NHC's authoritative real-time storm list. Carries the OFFICIAL name as soon as
# a system is named — ahead of the B-deck/TCVITALS name field, which can lag a
# full advisory cycle (e.g. AL01 read "ARTHUR" here while the B-deck still said
# "ONE"). Used to resolve live names; B-deck remains the fallback.
NHC_CURRENT_STORMS_URL = "https://www.nhc.noaa.gov/CurrentStorms.json"

# JTWC B-deck sources (order of preference)
# Reference: tropycal's realtime.py __read_btk_jtwc()
JTWC_SOURCES = [
    ("ssd",  "https://www.ssd.noaa.gov/PS/TROP/DATA/ATCF/JTWC"),
    ("ucar", "https://hurricanes.ral.ucar.edu/repository/data/bdecks_open"),
]

# Concurrency for the per-storm B-deck prefetch in _poll_active_storms.
# The poll fetches one B-deck per storm for EVERY storm in the season's
# listing (78 in 2026), and it used to do so strictly sequentially at
# ~0.3-0.5s each — ~41s per poll, charged to whichever unlucky request
# found the cache expired (measured 2026-07-31: 110 of 120 slow
# active-storms requests were on WARM instances, avg 41.0s). The fetches
# are independent, pure-read and I/O-bound, so a small pool collapses the
# wall-clock to roughly the slowest single fetch. Kept modest to stay
# polite to the UCAR/NOAA hosts — this is someone else's free service.
_JTWC_BDECK_WORKERS = int(os.environ.get("JTWC_BDECK_WORKERS", "8"))

# JTWC CARQ a-deck (operational analyzed fixes — updates faster than b-deck)
JTWC_CARQ_BASE = "https://hurricanes.ral.ucar.edu/repository/data/carq"

# JTWC TCW (Tropical Cyclone Warning) — most real-time source for JTWC storms
JTWC_TCW_BASE = "https://www.metoc.navy.mil/jtwc/products"

# Basins already covered by NHC (skip in JTWC scan)
_NHC_BASINS = {"EP", "CP", "AL"}

# Cache settings
_STORM_CACHE_TTL = 300          # 5 minutes (matches Cloud Scheduler ping interval)
# Backstop: how long a storm's last-known-good entry is carried forward while
# its deck (or its source's whole listing) fails to fetch, counted from the
# last successful read of that storm (a storm read fine and aged out/delisted
# drops immediately — see _carry_forward_failed_storms). Real dissipation ages
# out per-storm over 24-48 h, so a few hours of riding out an outage is safe;
# past this we give up rather than serve indefinitely-frozen data.
_EMPTY_POLL_RETAIN_HOURS = 6.0
_IR_FRAME_CACHE_MAX = 100       # max cached IR frames (~10 MB, covers ~7 storms)
_IR_FRAME_CACHE_TTL = 300       # 5 minutes per frame
# Minimum spacing between expensive background prefetch cycles. The storm
# list polls every _STORM_CACHE_TTL, but the satellites only scan every
# 10 min (Himawari + GOES Full Disk on 0/10/20/.../50), so re-rendering
# all bands more often than that is pure waste. Routine cycles are gated
# to this interval; storm-movement cycles bypass it (see _poll_active_storms).
_PREFETCH_MIN_INTERVAL_SEC = 540   # ~9 min — one poll short of 10 min

# When False (IR_INLINE_PREWARM=0) the in-process prewarm daemon and the
# on-demand prefetch thread-spawn are both disabled, so the API can run
# cpu-throttled (min=1) without burning always-allocated CPU. The prewarm
# render pipeline then runs in a separate Cloud Run Job (prewarm_job.py)
# on a Cloud Scheduler cadence. Default True keeps legacy inline behavior.
_INLINE_PREWARM = os.environ.get("IR_INLINE_PREWARM", "1") != "0"

# Render-once prewarm. When True (default) each immutable satellite scan-time
# is rendered ONCE — at the interpolated storm position it first resolved —
# and that position is recorded in a per-storm GCS manifest. Subsequent
# cycles read each frame back at its RECORDED position (stable across
# cycles) so the existing GCS cache short-circuit actually HITS, instead of
# re-interpolating a position that drifts past the 0.1° cache key and forces
# the whole 6h window to re-render every cycle. Steady state then renders
# only the ~1-2 genuinely-new leading-edge frames per storm (plus the forced
# self-heal window), cutting a ~290s/storm cycle to a few seconds and letting
# 4 storms finish well inside the 900s job timeout. Set IR_RENDER_ONCE=0 to
# restore the legacy re-interpolate-and-re-render-everything behavior.
_RENDER_ONCE = os.environ.get("IR_RENDER_ONCE", "1") != "0"

# How many active storms to render concurrently per prewarm cycle. Cloud Run
# Jobs bill allocated-CPU × wall-clock, and the per-storm pipeline is mostly
# I/O-bound (S3 fetch + bz2 decompress), so rendering storms back-to-back left
# both vCPUs idle during network waits — wall-clock (and thus cost) grew
# ~linearly with the number of active systems. Overlapping storms reclaims
# that idle time. Peak memory stays bounded by the global _raw_fetch_semaphore
# (which caps concurrent heavy float32 cutouts regardless of storm count); the
# only added memory is per-storm bundle assembly, so the default is a
# conservative 2. Raise via IR_PREWARM_STORM_CONCURRENCY if the job memory is
# bumped. 1 restores fully-serial behavior.
_PREWARM_STORM_CONCURRENCY = max(
    1, int(os.environ.get("IR_PREWARM_STORM_CONCURRENCY", "2"))
)

# Visible (Band 2) prewarm cadence, in minutes. Vis L1b is ~16× the data
# volume of IR/WV/SWIR and its bundle is the heaviest to (re)assemble, yet it
# evolves slowly — refreshing it every 10-min cycle is overkill. We prewarm
# Vis only on cycles landing in the first scan-slot of each interval (i.e.
# ~every 30 min during daylight). IR/WV/SWIR stay every cycle, so the IR loop
# and the sunrise SWIR fallback are never stale. Set =10 (the scan-grid
# cadence) via IR_VIS_PREWARM_INTERVAL_MIN to restore every-cycle Vis.
_VIS_PREWARM_INTERVAL_MIN = max(
    10, int(os.environ.get("IR_VIS_PREWARM_INTERVAL_MIN", "30"))
)

# Tb encoding constants (shared by /ir-raw endpoint and GCS prefetch)
_TB_VMIN = 160.0
_TB_VMAX = 330.0
_TB_SCALE = 254.0 / (_TB_VMAX - _TB_VMIN)

# ── GCS Raw Tb Frame Cache ──────────────────────────────────
# Reuses the same bucket as global archive (GCS_IR_CACHE_BUCKET env var).
# Stores raw Tb uint8 frames so subsequent colormap requests skip S3 fetches.
_GCS_IR_CACHE_BUCKET = os.environ.get("GCS_IR_CACHE_BUCKET", "")
_gcs_rt_client = None
_gcs_rt_bucket = None
# rt-v10: cache keys now use the storm's INTERPOLATED track position at
# each frame's time (not the static advisory position), plus radius_deg.
# Together these fix two pre-existing cache misses:
#   - storm motion ≥ 0.5° causes round(lat/lon) to flip → all frames miss
#   - different radius_deg requests collided on the same key → wrong cutout
_GCS_RT_VERSION = "rt-v12"  # v12: GOES geos→latlon reprojection (E+W); raw/webp/bundle caches held fixed-grid GOES frames misregistered up to hundreds of km off-nadir
# Rendered Claude-IR WebP frames carry the COLOURMAP version in their prefix, so a
# colormap change re-renders them from the (unchanged, still-warm) raw-Tb cache
# instead of bumping _GCS_RT_VERSION (which also drops every raw cache and is
# pinned in the frontend). c2 = ice-blue cold tail, 2026-09-30.
_IR_WEBP_PREFIX = "ir-webp-merc-c2"
_IR_WEBP_PREFIX_OLD = ("ir-webp-merc",)   # still swept by the cache cleanup until it ages out
                            # (perimeter-sampled geos window + true geos_extent;
                            # evicts pre-fix frames with rotated black corners)

# Stable, VERSION-INDEPENDENT public key for the dynamic social OG card
# (og:image / twitter:image). Deliberately NOT under _GCS_RT_VERSION so the
# meta tags in the HTML never need to change when the cache version bumps.
# Regenerated every prewarm cycle by _build_and_upload_og_card; public URL is
# https://storage.googleapis.com/<GCS_IR_CACHE_BUCKET>/og/realtime_ir.png
_OG_CARD_KEY = "og/realtime_ir.png"

# _cleanup_old_gcs_frames is gated to run at most once per hour rather than
# every ~10-min prewarm cycle (it issues ~6 Class-A list_blobs ops/run, the
# priciest GCS operation). The standalone prewarm runs as a Cloud Run JOB —
# a FRESH PROCESS each cycle — so an in-memory timestamp would reset every
# cycle and never gate. We persist the last-run time as a tiny GCS marker
# object (mirrors the rt-version.json write pattern) so the gate survives
# process restarts. 3600s window means frames age out up to ~1h later than
# the 24h cutoff would otherwise allow — acceptable.
_CLEANUP_INTERVAL_SEC = 3600
_CLEANUP_MARKER_KEY = f"{_GCS_RT_VERSION}/cleanup-last-run.txt"

def _get_rt_gcs_bucket():
    global _gcs_rt_client, _gcs_rt_bucket
    if not _GCS_IR_CACHE_BUCKET:
        return None
    if _gcs_rt_bucket is not None:
        return _gcs_rt_bucket
    try:
        from google.cloud import storage
        _gcs_rt_client = storage.Client()
        _gcs_rt_bucket = _gcs_rt_client.bucket(_GCS_IR_CACHE_BUCKET)
        return _gcs_rt_bucket
    except Exception:
        return None

# ── Cloudflare R2 public mirror (zero-egress CDN via cdn.tcatlas.org) ──
# Public bundles are DUAL-WRITTEN to GCS (unchanged) and R2 (below). Which
# host the frontend + 302-redirects actually hand out is controlled by
# PUBLIC_BUNDLE_BASE:
#   - empty → keep serving from GCS (storage.googleapis.com)  [dual-write phase]
#   - set   → serve from R2's custom domain (https://cdn.tcatlas.org)
# Cutover AND rollback = flipping PUBLIC_BUNDLE_BASE (which also flips the
# "base" field written into rt-version.json that the frontend reads). No code
# change, no frontend redeploy. R2 object keys are byte-identical to GCS keys.
_R2_ENDPOINT_URL = os.environ.get("R2_ENDPOINT_URL", "").rstrip("/")
_R2_BUCKET = os.environ.get("R2_BUCKET", "")
_PUBLIC_BUNDLE_BASE = os.environ.get("PUBLIC_BUNDLE_BASE", "").rstrip("/")

# RAW_PERFRAME: when set, the prewarm raw-Tb path uploads per-frame IMMUTABLE
# objects to R2 + a thin manifest.json instead of re-pushing the whole ~43 MB
# monolithic raw bundle every cycle. The rolling 6 h window re-presents ~34
# unchanged frames each cycle; content-addressed keys + an existence check mean
# only the ~1-2 NEW frames are actually uploaded → ~94% less raw egress (raw is
# ~78% of all Cloud Run→R2 egress). Default off; flip on once the frontend's
# manifest-first path is live (it falls back to the bundle, so order is safe).
# Only meaningful when PUBLIC_BUNDLE_BASE is set (R2 is the serving origin).
# See project_cost_status_2026_06 / project_r2_migration.
_RAW_PERFRAME = os.environ.get("RAW_PERFRAME", "0") == "1"

_r2_client = None
_r2_client_init = False

def _get_r2_client():
    """Lazy S3-compatible client for Cloudflare R2. Returns None (callers
    then no-op) when R2 is unconfigured or boto3/creds are missing — the GCS
    write always still happens, so an absent R2 client never breaks serving."""
    global _r2_client, _r2_client_init
    if _r2_client_init:
        return _r2_client
    _r2_client_init = True
    ak = os.environ.get("R2_ACCESS_KEY_ID", "")
    sk = os.environ.get("R2_SECRET_ACCESS_KEY", "")
    if not (_R2_ENDPOINT_URL and _R2_BUCKET and ak and sk):
        return None
    try:
        import boto3
        from botocore.config import Config as _BotoConfig
        _r2_client = boto3.client(
            "s3",
            endpoint_url=_R2_ENDPOINT_URL,
            aws_access_key_id=ak,
            aws_secret_access_key=sk,
            region_name="auto",
            config=_BotoConfig(
                signature_version="s3v4",
                connect_timeout=3, read_timeout=5,
                retries={"max_attempts": 2, "mode": "standard"},
            ),
        )
    except Exception as ex:
        print(f"[R2] client init failed: {ex}")
        _r2_client = None
    return _r2_client


def _r2_put_public(key: str, body: bytes, content_type: str,
                   cache_control: str, content_encoding: str | None = None):
    """Best-effort mirror of one public object to R2. Synchronous with bounded
    timeouts: synchronous so the prewarm Job actually populates R2 before the
    process exits (a daemon-thread fire-and-forget would race the exit); the
    short connect/read timeouts cap worst-case added latency on the on-demand
    request path. Never raises — GCS is the source of truth during dual-write,
    and the 302 still targets GCS until PUBLIC_BUNDLE_BASE is set."""
    client = _get_r2_client()
    if client is None:
        return
    try:
        kwargs = {
            "Bucket": _R2_BUCKET, "Key": key, "Body": body,
            "ContentType": content_type, "CacheControl": cache_control,
        }
        if content_encoding:
            kwargs["ContentEncoding"] = content_encoding
        client.put_object(**kwargs)
    except Exception as ex:
        print(f"[R2] put {key} failed: {ex}")

def _pos_key(lat: float, lon: float, radius_deg: float = 10.0) -> str:
    """Cache-key fragment encoding (lat, lon, radius) for raw Tb frames.

    Callers MUST pass the storm's INTERPOLATED track position at the
    frame's time (not the current advisory position). Doing so keeps
    historical frames stable across cache reads — a frame from 6h ago
    is keyed by where the storm was 6h ago, so subsequent lookups
    re-interpolate to the same position and hit. The prior advisory-
    based scheme thrashed for any storm moving > 0.5° between cache
    write and read (which is most recurving Atlantic systems).

    Lat/lon rounded to 0.1° so very small numerical jitter in
    interpolation doesn't fragment cache entries. 0.1° ≈ 11 km is much
    smaller than any meaningful track adjustment, so distinct cached
    positions reflect real motion.

    Radius is included so requests with different cutout sizes (e.g.
    ±4° storm-relative vs ±10° wide-view) don't collide on the same key.
    """
    lat_r = round(lat * 10) / 10
    lon_r = round(lon * 10) / 10
    rad_r = round(radius_deg, 1)
    return f"{lat_r}_{lon_r}_r{rad_r}"


def _ir_raw_key(atcf_id: str, dt_str: str, lat: float, lon: float,
                radius_deg: float = 10.0) -> str:
    """Single source of truth for the GCS object name of a cached raw Tb
    frame. Used by BOTH the writer (_gcs_rt_put) and the prewarm LIST
    membership test so the two can never drift — a mismatch would silently
    re-render every frame. Callers pass atcf_id already .upper()'d.
    """
    pk = _pos_key(lat, lon, radius_deg)
    return f"{_GCS_RT_VERSION}/ir-raw/{atcf_id}/{pk}/{dt_str}.json"


def _band_raw_key(band: int, atcf_id: str, dt_str: str, lat: float,
                  lon: float) -> str:
    """Single source of truth for the GCS object name of a cached band
    frame (see _ir_raw_key). Used by BOTH the writer (_gcs_band_put) and
    the prewarm LIST membership test. Callers pass atcf_id already .upper()'d.
    """
    pk = _pos_key(lat, lon)
    return f"{_GCS_RT_VERSION}/band-raw/{band}/{atcf_id}/{pk}/{dt_str}.json"


def _interp_pos_at(atcf_id: str, target_dt, fallback_lat: float,
                   fallback_lon: float) -> tuple[float, float]:
    """Return (lat, lon) for the storm at target_dt, interpolated from
    b-deck records when available. Falls back to (fallback_lat,
    fallback_lon) — typically the current advisory position — when no
    track data exists yet (newly-formed storms).

    Used to derive cache keys + cutout centers so historical frames
    persist under the storm's true historical position rather than
    its current position. _get_track_for_interp is 10-min TTL cached,
    so per-frame calls are cheap.
    """
    records = _get_track_for_interp(atcf_id)
    if records:
        pos = _interpolate_track_position(records, target_dt)
        if pos:
            return pos[0], pos[1]
    return fallback_lat, fallback_lon


def _sat_select_lon(atcf_id: str, fallback_lon: float) -> float:
    """Longitude used for SATELLITE SELECTION (not cutout centering).

    Returns the storm's CURRENT advisory longitude so every frame of one
    animation loop picks the same satellite. Per-frame selection from the
    (moving) interpolated center flips satellites mid-loop the moment a
    storm crosses the -105° GOES-E/W boundary — a visible parallax seam
    (Genevieve EP072026, 2026-07-25). Cutouts still center on the
    per-frame interpolated position; only the E/W choice is pinned.
    Falls back to fallback_lon (typically the frame's interp lon) when
    the storm isn't in the active cache (shouldn't happen in practice).
    """
    try:
        with _active_storms_lock:
            for s in _active_storms_cache["storms"]:
                if s["atcf_id"].upper() == atcf_id.upper():
                    return s["lon"]
    except Exception:
        pass
    return fallback_lon


def _gcs_rt_get(atcf_id: str, dt_str: str, lat: float = 0, lon: float = 0,
                radius_deg: float = 10.0) -> dict | None:
    """Try to read a cached raw Tb frame from GCS.

    lat/lon should be the INTERPOLATED storm position at the frame's
    time (see _pos_key)."""
    bucket = _get_rt_gcs_bucket()
    if bucket is None:
        return None
    key = _ir_raw_key(atcf_id, dt_str, lat, lon, radius_deg)
    try:
        blob = bucket.blob(key)
        data = blob.download_as_bytes(timeout=5)
        return json.loads(data)
    except Exception:
        return None

def _gcs_rt_put(atcf_id: str, dt_str: str, frame: dict, lat: float = 0,
                lon: float = 0, radius_deg: float = 10.0):
    """Write a raw Tb frame to GCS (fire-and-forget background thread).

    lat/lon should be the INTERPOLATED storm position at the frame's
    time (see _pos_key)."""
    bucket = _get_rt_gcs_bucket()
    if bucket is None:
        return
    key = _ir_raw_key(atcf_id, dt_str, lat, lon, radius_deg)
    def _upload():
        try:
            blob = bucket.blob(key)
            blob.upload_from_string(
                json.dumps(frame, separators=(",", ":")),
                content_type="application/json",
                timeout=15,
            )
        except Exception:
            pass
    threading.Thread(target=_upload, daemon=True).start()


# ── IR Center Fix Log (GCS persistent archive) ────────────────
_CENTER_FIX_LOG_KEY = "ir-center-fix-log.txt"
_center_fix_log_buf = []
_center_fix_log_lock = threading.Lock()
_CENTER_FIX_FLUSH_SIZE = 5  # flush to GCS every N entries


def _log_center_fix(atcf_id, storm_name, frame_dt, satellite, cfix):
    """Buffer a center-fix log entry and flush to GCS when buffer is full."""
    now = _dt.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")
    if cfix and cfix.get("success"):
        line = (
            f"{now}\t{atcf_id}\t{storm_name}\t{frame_dt}\t{satellite}"
            f"\t{cfix['lat']}\t{cfix['lon']}"
            f"\t{cfix['eye_score']}\t{cfix['ir_rad_dif']}\t{cfix['mean_std']}"
        )
    else:
        # Include failure diagnostics if available
        reason = cfix.get("reason", "unknown") if cfix else "null"
        best_s = cfix.get("best_score", "nan") if cfix else "nan"
        best_d = cfix.get("best_ir_rad_dif", "nan") if cfix else "nan"
        vfrac = cfix.get("valid_frac", "nan") if cfix else "nan"
        ncand = cfix.get("n_candidates", "nan") if cfix else "nan"
        line = (
            f"{now}\t{atcf_id}\t{storm_name}\t{frame_dt}\t{satellite}"
            f"\tnan\tnan\t{best_s}\t{best_d}\tnan"
            f"\t{reason}\t{vfrac}\t{ncand}"
        )
    with _center_fix_log_lock:
        _center_fix_log_buf.append(line)
        if len(_center_fix_log_buf) >= _CENTER_FIX_FLUSH_SIZE:
            _flush_center_fix_log()


def _flush_center_fix_log():
    """Append buffered log lines to GCS. Called with lock held."""
    global _center_fix_log_buf
    if not _center_fix_log_buf:
        return
    lines = _center_fix_log_buf
    _center_fix_log_buf = []

    def _upload():
        bucket = _get_rt_gcs_bucket()
        if bucket is None:
            return
        try:
            blob = bucket.blob(_CENTER_FIX_LOG_KEY)
            # Download existing log, append new lines
            try:
                existing = blob.download_as_text(timeout=10)
            except Exception:
                existing = (
                    "timestamp\tatcf_id\tstorm_name\tframe_dt\tsatellite"
                    "\tfix_lat\tfix_lon\teye_score\tir_rad_dif\tmean_std\n"
                )
            existing += "\n".join(lines) + "\n"
            blob.upload_from_string(existing, content_type="text/plain", timeout=15)
        except Exception:
            pass

    threading.Thread(target=_upload, daemon=True).start()


def _gcs_band_get(band: int, atcf_id: str, dt_str: str, lat: float = 0, lon: float = 0) -> dict | None:
    """Try to read a cached band frame from GCS."""
    bucket = _get_rt_gcs_bucket()
    if bucket is None:
        return None
    key = _band_raw_key(band, atcf_id, dt_str, lat, lon)
    try:
        blob = bucket.blob(key)
        data = blob.download_as_bytes(timeout=5)
        return json.loads(data)
    except Exception:
        return None


def _gcs_band_put(band: int, atcf_id: str, dt_str: str, frame: dict, lat: float = 0, lon: float = 0):
    """Write a band frame to GCS (fire-and-forget background thread)."""
    bucket = _get_rt_gcs_bucket()
    if bucket is None:
        return
    key = _band_raw_key(band, atcf_id, dt_str, lat, lon)
    def _upload():
        try:
            blob = bucket.blob(key)
            blob.upload_from_string(
                json.dumps(frame, separators=(",", ":")),
                content_type="application/json",
                timeout=15,
            )
        except Exception:
            pass
    threading.Thread(target=_upload, daemon=True).start()


# ── Per-storm frame manifest (render-once) ─────────────────────────
# Maps each rendered scan-time slot ("YYYYMMDDHHMM") → the interpolated
# storm position it was rendered at: {"lat", "lon", "radius_deg"}. A past
# 10-min satellite scan is immutable, so once rendered we keep using the
# SAME cutout center forever; this lets both the prewarm short-circuit and
# the bundle builder read each frame at the exact key it was written —
# instead of re-interpolating a position that drifts past the 0.1° cache
# key between cycles and silently re-renders the whole window. See
# _RENDER_ONCE.
_MANIFEST_PREFIX = f"{_GCS_RT_VERSION}/frame-manifest"


def _gcs_rt_exists(atcf_id: str, dt_str: str, lat: float = 0, lon: float = 0,
                   radius_deg: float = 10.0) -> bool:
    """Cheap existence check (HEAD-equivalent, no data transfer) for a cached
    raw Tb frame. Used by the prewarm skip path so render-once doesn't
    download the full ~2 MB frame just to learn it's already there."""
    bucket = _get_rt_gcs_bucket()
    if bucket is None:
        return False
    key = _ir_raw_key(atcf_id, dt_str, lat, lon, radius_deg)
    try:
        return bucket.blob(key).exists()
    except Exception:
        return False


def _gcs_band_exists(band: int, atcf_id: str, dt_str: str,
                     lat: float = 0, lon: float = 0) -> bool:
    """Cheap existence check for a cached band frame (see _gcs_rt_exists)."""
    bucket = _get_rt_gcs_bucket()
    if bucket is None:
        return False
    key = _band_raw_key(band, atcf_id, dt_str, lat, lon)
    try:
        return bucket.blob(key).exists()
    except Exception:
        return False


def _gcs_rt_list_keys(prefix: str) -> set | None:
    """List the full object names present under `prefix` on the realtime
    GCS bucket, in ONE auto-paginated LIST call (no max_results cap).

    Replaces N per-frame Class-B existence GETs in the prewarm path with a
    single Class-A LIST per prefix per cycle. Returns the set of object
    names (e.g. "rt-v12/ir-raw/AL072024/.../202409151200.json") so callers
    do an exact-string membership test against the key the writer wrote.

    Returns None — NOT an empty set — on any LIST error or when the bucket
    is unavailable, so callers can fall back to the per-object .exists()
    path. (An empty set means "prefix is genuinely empty"; None means "we
    don't know", which must never be allowed to drop a frame.)
    """
    bucket = _get_rt_gcs_bucket()
    if bucket is None:
        return None
    try:
        present = set()
        for blob in bucket.list_blobs(prefix=prefix, timeout=10):
            present.add(blob.name)
        return present
    except Exception:
        return None


def _gcs_manifest_get(atcf_id: str) -> dict:
    """Load the per-storm render-once frame manifest from GCS. Returns {}
    on miss or any error (treated as 'nothing rendered yet')."""
    bucket = _get_rt_gcs_bucket()
    if bucket is None:
        return {}
    key = f"{_MANIFEST_PREFIX}/{atcf_id.upper()}.json"
    try:
        blob = bucket.blob(key)
        data = blob.download_as_bytes(timeout=5)
        m = json.loads(data)
        return m if isinstance(m, dict) else {}
    except Exception:
        return {}


def _gcs_manifest_put(atcf_id: str, manifest: dict):
    """Write the per-storm frame manifest to GCS. SYNCHRONOUS (not fire-and-
    forget): the Cloud Run Job process exits as soon as the prewarm cycle
    returns, so a background upload thread could be killed before it flushes.
    A lost manifest just means the next cycle re-renders the window once."""
    bucket = _get_rt_gcs_bucket()
    if bucket is None:
        return
    key = f"{_MANIFEST_PREFIX}/{atcf_id.upper()}.json"
    try:
        blob = bucket.blob(key)
        blob.upload_from_string(
            json.dumps(manifest, separators=(",", ":")),
            content_type="application/json",
            timeout=15,
        )
    except Exception as ex:
        print(f"[Prewarm Manifest] {atcf_id}: write failed: {ex}")


# ── Pre-built bundle artifacts (Item 6) ────────────────────────────
# Same wire format as the API bundle endpoints. Written by the prewarm
# loop to a public-read GCS path so the frontend can fetch directly
# from storage.googleapis.com — Cloud Run never sees the request on a
# cache hit, saving the TLS+routing round-trip (~200-400 ms).

def _pack_bundle(header: dict, payloads: list) -> bytes:
    """[uint32 LE header_length][header JSON][concat payloads]."""
    import struct
    header_json = json.dumps(header, separators=(",", ":")).encode("utf-8")
    return struct.pack("<I", len(header_json)) + header_json + b"".join(payloads)


def _upload_public_bundle(key: str, body: bytes, content_type: str = "application/octet-stream",
                          gzip_content: bool = False):
    """Upload bundle bytes to GCS with publicRead ACL + 5-min max-age.

    If `gzip_content=True`, the body is gzipped before upload and the
    GCS blob is tagged with Content-Encoding: gzip. Modern browsers
    transparently decompress, so the frontend's r.arrayBuffer() yields
    the decompressed bytes — no client-side decode needed.

    Only worth setting for high-entropy payloads (raw Tb uint8 arrays):
    WebP/JPEG/PNG are already entropy-coded and gzipping them wastes
    CPU for ~2-5% gain.
    """
    # Gzip ONCE up front so the GCS and R2 copies are byte-identical (lets us
    # byte-compare the two during the dual-write validation window).
    if gzip_content:
        import gzip as _gz
        body = _gz.compress(body, compresslevel=6)
    content_encoding = "gzip" if gzip_content else None
    cache_control = "public, max-age=300"

    # GCS bundle write is only needed when GCS is the serving origin. Once
    # PUBLIC_BUNDLE_BASE is set, BOTH the browser direct-read AND the 302
    # (_public_bundle_url) target R2/cdn.tcatlas.org, so the GCS bundle copy
    # is never read — writing it just burns Class-A ops + storage (~$0.26/day).
    # We skip it in that case. This stays consistent with the documented
    # rollback model (flip PUBLIC_BUNDLE_BASE empty → GCS writes resume AND
    # serving reverts to GCS); within one prewarm cycle (~15 min) every bundle
    # is rewritten, so a rollback self-heals quickly. The R2 mirror below is
    # now the sole authoritative public copy.
    if not _PUBLIC_BUNDLE_BASE:
        bucket = _get_rt_gcs_bucket()
        if bucket is not None:
            try:
                blob = bucket.blob(key)
                blob.cache_control = cache_control
                if content_encoding:
                    blob.content_encoding = content_encoding
                blob.upload_from_string(
                    body, content_type=content_type,
                    predefined_acl="publicRead", timeout=30,
                )
            except Exception as ex:
                print(f"[Bundle Pre-build] GCS upload {key} failed: {ex}")

    # Dual-write the SAME bytes to R2 (zero-egress public mirror). No-op until
    # R2 is configured; never blocks correctness (GCS stays source of truth and
    # the 302 targets GCS until PUBLIC_BUNDLE_BASE is set).
    _r2_put_public(key, body, content_type, cache_control, content_encoding)


# ── Per-frame raw-Tb objects (RAW_PERFRAME path) ──────────────────────
# Instead of one monolithic {atcf}.bin re-uploaded whole each cycle, store each
# raw-Tb frame as its own gzipped, content-addressed, IMMUTABLE R2 object plus a
# small manifest. The key embeds the frame's interpolated position (_pos_key, 0.1°
# rounded) exactly like the GCS cache key (_ir_raw_key), so a given (storm, time,
# position) maps to a stable object — a best-track position revision yields a NEW
# key (the old one is orphaned and lifecycle-expired), so objects never mutate.

def _raw_frame_r2_key(atcf_upper: str, dt_str: str, lat: float, lon: float,
                      radius_deg: float) -> str:
    """R2 key for one immutable per-frame raw-Tb object (gzipped uint8 Tb).

    Extension is `.bin` (NOT a custom one) on purpose: cdn.tcatlas.org is an R2
    custom domain NOT covered by the api.tcatlas.org cache ruleset, so it falls
    back to Cloudflare's DEFAULT extension-based caching. `.bin` is in CF's
    default cacheable set (verified: bundles/*.bin go MISS→HIT here) while an
    exotic extension comes back cf-cache-status: DYNAMIC — i.e. never edge-cached,
    making every per-frame fetch a slow R2 origin pull. Since these objects are
    immutable (content-addressed key + Cache-Control: immutable), edge caching is
    exactly right: each frame is fetched from origin at most once per colo."""
    pk = _pos_key(lat, lon, radius_deg)
    return f"{_GCS_RT_VERSION}/raw-frames/{atcf_upper}/{pk}/{dt_str}.bin"


def _raw_manifest_r2_key(atcf_upper: str) -> str:
    """R2 key for a storm's raw-Tb frame manifest (small JSON, rewritten/cycle)."""
    return f"{_GCS_RT_VERSION}/raw-frames/{atcf_upper}/manifest.json"


def _r2_frame_exists(key: str) -> bool:
    """HEAD an R2 object (cheap Class-B op). True → already uploaded, skip the
    PUT. False on any error → upload. Never raises."""
    client = _get_r2_client()
    if client is None:
        return False
    try:
        client.head_object(Bucket=_R2_BUCKET, Key=key)
        return True
    except Exception:
        return False


def _read_prev_raw_manifest_keys(atcf_upper: str) -> set:
    """Keys already listed in the storm's current R2 manifest. Lets us skip the
    per-frame HEAD for the ~34 unchanged frames (one small GET vs 36 HEADs).
    Empty set on any miss/error → falls back to per-frame existence checks."""
    client = _get_r2_client()
    if client is None:
        return set()
    try:
        obj = client.get_object(Bucket=_R2_BUCKET, Key=_raw_manifest_r2_key(atcf_upper))
        data = json.loads(obj["Body"].read())
        return {f["key"] for f in data.get("frames", []) if f.get("key")}
    except Exception:
        return set()


def _upload_raw_frame_r2(key: str, tb_bytes: bytes) -> bool:
    """Gzip + PUT one immutable raw-Tb frame to R2. Returns True on success."""
    client = _get_r2_client()
    if client is None:
        return False
    try:
        import gzip as _gz
        body = _gz.compress(tb_bytes, compresslevel=6)
        client.put_object(
            Bucket=_R2_BUCKET, Key=key, Body=body,
            ContentType="application/octet-stream",
            ContentEncoding="gzip",
            CacheControl="public, max-age=86400, immutable",
        )
        return True
    except Exception as ex:
        print(f"[R2] raw-frame put {key} failed: {ex}")
        return False


def _upload_raw_manifest_r2(atcf_upper: str, manifest: dict):
    """PUT the storm's raw-Tb manifest (short max-age so new frames appear; the
    per-frame objects it points at stay immutable)."""
    client = _get_r2_client()
    if client is None:
        return
    try:
        client.put_object(
            Bucket=_R2_BUCKET, Key=_raw_manifest_r2_key(atcf_upper),
            Body=json.dumps(manifest, separators=(",", ":")).encode("utf-8"),
            ContentType="application/json",
            CacheControl="public, max-age=60",
        )
    except Exception as ex:
        print(f"[R2] raw manifest put {atcf_upper} failed: {ex}")


def _upload_raw_frames_perframe(atcf_upper: str, frame_meta: list,
                                radius_deg: float, lookback_hours: float,
                                interval_min: int):
    """RAW_PERFRAME upload: per-frame immutable R2 objects + a thin manifest.
    Uploads ONLY frames whose content-addressed key isn't already on R2."""
    prev_keys = _read_prev_raw_manifest_keys(atcf_upper)
    manifest_frames = []
    uploaded = 0
    for m in frame_meta:
        if m.get("error") or not m.get("tb_bytes"):
            manifest_frames.append({
                "index": m["index"], "datetime_utc": m["datetime_utc"],
                "error": m.get("error", "no_cached_tb"),
            })
            continue
        key = _raw_frame_r2_key(atcf_upper, m["dt_str"], m["lat"], m["lon"], radius_deg)
        if key not in prev_keys and not _r2_frame_exists(key):
            if _upload_raw_frame_r2(key, m["tb_bytes"]):
                uploaded += 1
        manifest_frames.append({
            "index": m["index"], "datetime_utc": m["datetime_utc"],
            "key": key, "tb_rows": m["rows"], "tb_cols": m["cols"],
            "bounds": m["bounds"], "center_fix": m["center_fix"],
            "satellite": m["satellite"],
        })
    manifest = {
        "total_frames": len(frame_meta),
        "tb_vmin": _TB_VMIN, "tb_vmax": _TB_VMAX,
        "lookback_hours": lookback_hours, "interval_min": interval_min,
        "radius_deg": radius_deg,
        # Build stamp so the frontend can tell a STALE manifest from a fresh
        # one. Since the prewarm job retired (2026-06-29) nothing rewrites
        # manifests on a schedule — /ir-raw-bundle refreshes them on demand —
        # so without this a frozen manifest would render a frozen loop forever.
        # Deliberately NOT "age of newest frame": satellite latency makes the
        # newest frame routinely 10-20 min old even in a just-built manifest,
        # which would false-trigger a rebuild on nearly every load.
        "built_at": _dt.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ"),
        "frames": manifest_frames,
    }
    _upload_raw_manifest_r2(atcf_upper, manifest)
    print(f"[Bundle Pre-build] {atcf_upper}: raw-perframe {uploaded} new / "
          f"{len(manifest_frames)} frames + manifest")


def _raw_params_are_canonical(lookback_hours: float, radius_deg: float,
                              interval_min: int) -> bool:
    """True when a raw-Tb request uses the geometry the shared manifest is
    defined in terms of.

    `_raw_manifest_r2_key` is a FIXED path per storm — it is deliberately NOT
    params-keyed the way `_ondemand_bundle_key` is. So only a canonical-params
    request may (re)write it: a caller asking for, say, `interval_min=30` (this
    endpoint's Query DEFAULT) or `radius_deg=5` would otherwise overwrite the
    one shared manifest with a coarser/smaller window for every other viewer,
    and the frontend would render it without noticing. The frontend's raw-Tb
    path sends exactly these values (DEFAULT_LOOKBACK_HOURS / DEFAULT_RADIUS_DEG
    / RAW_TB_INTERVAL_MIN in realtime_ir.js), so the common path qualifies.
    """
    return (
        abs(float(lookback_hours) - _PREFETCH_LOOKBACK_HOURS) < 1e-6
        and abs(float(radius_deg) - _PREFETCH_RADIUS_DEG) < 1e-6
        and int(interval_min) == int(_PREFETCH_INTERVAL_MIN)
    )


def _ondemand_bundle_key(product: str, atcf_upper: str,
                         lookback_hours: float, radius_deg: float,
                         interval_min: int, band: int | None = None) -> str:
    """Params-keyed GCS path for an on-demand (cache-miss fallback) bundle.

    Distinct from the prewarm's default-param keys (bundles/{frames,raw,band}/…)
    so a non-default lookback/radius/interval request can't overwrite — or be
    served by — the prewarmed default-param object. Params are folded into the
    object name; `lb`/`r`/`i` are rounded to a stable string so 6.0 == 6 keys
    collapse.

    NOTE: these on-demand objects accumulate (one per distinct param combo per
    storm) and are never explicitly deleted. Configure a GCS lifecycle TTL
    (e.g. delete after 1-2 days) on the `{_GCS_RT_VERSION}/bundles/ondemand/`
    prefix so they don't accrue cost. Rebuild + re-upload is skipped when the
    key was uploaded < _ONDEMAND_302_TTL ago (see the freshness/single-flight
    machinery below) — otherwise every browser call re-fetched N frames and
    re-uploaded a multi-MB object.
    """
    lb = f"{lookback_hours:g}"
    r = f"{radius_deg:g}"
    iv = f"{interval_min:d}"
    prod = product if band is None else f"{product}/{band}"
    return (f"{_GCS_RT_VERSION}/bundles/ondemand/{prod}/"
            f"{atcf_upper}_lb{lb}_r{r}_i{iv}.bin")


def _public_bundle_url(key: str) -> str:
    """Public URL for a publicRead bundle object. Honors PUBLIC_BUNDLE_BASE
    (R2 custom domain, e.g. https://cdn.tcatlas.org) once cutover is flipped;
    otherwise the GCS storage.googleapis.com URL. R2 keys == GCS keys, so only
    the host root changes. Mirrors the frontend's _RT_BUNDLE_ROOT logic."""
    if _PUBLIC_BUNDLE_BASE:
        return f"{_PUBLIC_BUNDLE_BASE}/{key}"
    return f"https://storage.googleapis.com/{_GCS_IR_CACHE_BUCKET}/{key}"


# -- On-demand bundle 302: freshness memo + single-flight locks --------------
# The four on-demand bundle endpoints (/ir-raw-bundle, /band-raw-bundle,
# /band-frames-bundle, /ir-frames-bundle) share a "build -> upload -> 302"
# pattern. Bundles are built from 10-min-cadence satellite frames, so
# re-serving a bundle uploaded less than ~4 minutes ago is safe -- the
# underlying imagery cannot have advanced by a frame yet. The memo below lets
# those endpoints 302 straight to the existing R2/GCS object instead of
# rebuilding + re-uploading a multi-MB body on every browser call (measured:
# 298 calls/12 h on /ir-raw-bundle alone, each a full N-frame fetch plus a
# ~5-20 MB upload).
_ONDEMAND_302_TTL = float(os.environ.get("ONDEMAND_BUNDLE_TTL_SEC", "240"))

# key -> time.monotonic() of the last SUCCESSFUL upload for that key.
# Unbounded but tiny: one entry per (storm, product, param-combo).
_ondemand_302_stamps: dict = {}
_ondemand_302_stamps_lock = threading.Lock()

# LRU-bounded per-key build locks (single-flight). Concurrent requests for
# the same bundle key serialize on one lock so only the first rebuilds; the
# rest re-check freshness inside and 302 immediately. Bounded so dead
# storm/param combos don't leak lock objects (mirrors realtime_tdr_api.py's
# _rt_flight_lock registry, kept self-contained here).
_ONDEMAND_302_LOCKS_MAX = 64
_ondemand_302_locks: "OrderedDict[str, threading.Lock]" = OrderedDict()
_ondemand_302_locks_guard = threading.Lock()


def _ondemand_302_lock(key: str) -> threading.Lock:
    """Per-bundle-key build lock from the LRU-bounded registry."""
    with _ondemand_302_locks_guard:
        lk = _ondemand_302_locks.get(key)
        if lk is None:
            lk = threading.Lock()
            _ondemand_302_locks[key] = lk
        else:
            _ondemand_302_locks.move_to_end(key)
        while len(_ondemand_302_locks) > _ONDEMAND_302_LOCKS_MAX:
            _ondemand_302_locks.popitem(last=False)
        return lk


def _ondemand_302_fresh(key: str) -> bool:
    """True if `key` was successfully uploaded < _ONDEMAND_302_TTL ago."""
    with _ondemand_302_stamps_lock:
        ts = _ondemand_302_stamps.get(key)
    return ts is not None and (time.monotonic() - ts) < _ONDEMAND_302_TTL


def _ondemand_302_stamp(key: str) -> None:
    """Record a successful upload for `key`. Call ONLY after
    _upload_public_bundle returns -- a failed build/upload must not stamp."""
    with _ondemand_302_stamps_lock:
        _ondemand_302_stamps[key] = time.monotonic()


def _gcs_rt_version_put():
    """Publish the current RT cache version to rt-version.json at the bucket
    root so the frontend can discover it at runtime and avoid serving a frozen
    old-version bundle after a server-side version bump (the frontend fetches
    bundles directly from GCS, so it can't see _GCS_RT_VERSION otherwise).

    Delegates to og_refresh so the standalone ogcard_job (which must NOT import
    this heavy module) shares one implementation. The authoritative writer is
    now deploy.sh / the hourly ogcard job; this call remains for the prewarm
    cycle while prewarm still runs."""
    import og_refresh
    og_refresh.put_rt_version(
        _get_rt_gcs_bucket(), _GCS_RT_VERSION,
        _PUBLIC_BUNDLE_BASE or None)


def _cleanup_due() -> bool:
    """Return True if the GCS-frame cleanup is due to run this cycle.

    The standalone prewarm runs as a Cloud Run Job (fresh process each
    cycle), so we persist the last-run timestamp in a tiny GCS marker
    object rather than module-level state. Returns True when at least
    _CLEANUP_INTERVAL_SEC has elapsed since the stored timestamp.

    Fail-OPEN: if the marker is missing, empty, garbled, or unparseable
    we return True (run the cleanup) — better to occasionally over-run a
    cheap-ish maintenance op than to silently never clean up. The only
    case that returns False is the bucket being unavailable, in which
    case the cleanup itself can't run anyway, so we skip without crashing.
    """
    bucket = _get_rt_gcs_bucket()
    if bucket is None:
        return False
    try:
        blob = bucket.blob(_CLEANUP_MARKER_KEY)
        raw = blob.download_as_text(timeout=15)
    except Exception:
        # Missing marker (NotFound) or transient read error → fail-open.
        return True
    try:
        stored_ts = float(raw.strip())
    except (ValueError, TypeError):
        # Garbled / non-float contents → fail-open and let the caller
        # rewrite a clean marker via _cleanup_mark_done().
        return True
    return (time.time() - stored_ts) >= _CLEANUP_INTERVAL_SEC


def _cleanup_mark_done():
    """Stamp the cleanup marker with the current time. Best-effort; any
    failure is swallowed so a marker-write hiccup never breaks the
    prewarm cycle (worst case the cleanup simply runs again next cycle)."""
    bucket = _get_rt_gcs_bucket()
    if bucket is None:
        return
    try:
        blob = bucket.blob(_CLEANUP_MARKER_KEY)
        blob.upload_from_string(
            str(time.time()), content_type="text/plain", timeout=15,
        )
    except Exception as ex:
        print(f"[Prewarm] cleanup marker write failed: {ex}")


# Anomalous-scan screen. Frames are uniform size/bounds, but a bad scan
# substitution can slip an offset/wrong image into one slot — it looks
# distorted in the loop even though geometry is fine. We catch it by
# comparing each frame's imagery to its two temporal neighbors: a frame is
# anomalous if it differs from BOTH neighbors far more than they differ
# from each other (the "pops out and comes back" signature). Genuine rapid
# evolution is monotonic (neighbors progressively differ) and is NOT
# flagged. Tuned from observed data: normal 10-min mean-abs-diff ~7 on a
# 0–255 grayscale; a bad substitution measured ~46 vs neighbors that
# agreed at ~13.
_ANOM_RATIO = 2.5       # flag if both neighbor diffs exceed RATIO × the neighbor-pair diff
_ANOM_ABS_FLOOR = 20.0  # …and exceed this absolute MAD (avoids flagging quiet periods)

# Low-contrast reflectance override (Visible / SWIR). The IR-tuned floor above
# (20 on a 0–255 scale) is BLIND to a stale-scan substitution in the Visible
# channel near sunrise/sunset: the scene then occupies only ~10–45 counts, so a
# genuine "pops out and comes back" outlier measures MAD ~13–16 vs neighbors
# (normal evolution ~2.7) yet sits UNDER the 20 floor and ships. Observed live on
# Jangmi (WP062026) 22:20 UTC: an older/smoother substituted scan with
# d_prev/d_next = 13.4/15.8 (neighbors agreed at 5.4) passed the IR floor.
# These lower the floor and ratio for the reflectance-like products so the screen
# catches that regime; the ratio term still scales with the prev↔next span, so
# fast-but-monotonic illumination changes are not flagged.
_ANOM_RATIO_VIS = 2.0
_ANOM_ABS_FLOOR_VIS = 8.0

# Reflectance-band (Visible) dim-out screen. The MAD screen above is blind to
# a bad/low-gain Visible scan near sunrise/sunset: twilight frames are all
# near-black, so even a real dropout sits under _ANOM_ABS_FLOOR (tuned for
# high-contrast IR). But the sun only ramps illumination one way through a
# pass, so a daytime reflectance frame should never be DARKER than both its
# temporal neighbors. We flag a clear brightness local-minimum instead.
_VIS_DROPOUT_FRAC = 0.80      # flag if frame mean < FRAC × the dimmer neighbor's mean
_VIS_DROPOUT_MIN_BRIGHT = 12.0  # …and both neighbors are this bright (i.e. it's daylight,
                                # not the near-black twilight floor where the ratio is noise)

# Registration (phase-correlation) screen. The MAD screen above compares whole-
# frame brightness and is structurally BLIND to a pure spatial translation: a
# frame rendered from a wrong/displaced scan (a brief wrong-satellite or wrong-
# sector substitution) carries the CORRECT imagery shifted ~0.3–0.5° N/S, so its
# MAD vs neighbors is only modestly above normal cloud evolution and slips under
# the ratio gate. We add a sub-pixel phase-correlation test on the SAME 64×64
# thumbs the MAD screen already decoded: a displaced outlier shows a large shift
# TO it from the prior frame and an equal-and-OPPOSITE shift FROM it to the next
# ("pops out and comes back"), while its two neighbors agree (small direct
# shift). Thresholds are in 64px-thumb pixels (≈0.31°/px on the default 20° box,
# scaling with the cutout size — a fixed fraction-of-frame displacement, the
# right invariant). Observed on EP012026 Visible 23:10 UTC (2026-06-03): one
# frame displaced ~0.5° N that the MAD screen missed and that self-healed on
# refetch. Conservative on purpose — the neighbor-agreement gate means fast-but-
# smoothly-moving storms are never flagged (no false-positive gaps in the loop).
_REG_SHIFT_FLAG_PX = 1.3       # per-axis |shift| (px) required on BOTH sides
_REG_NEIGHBOR_AGREE_PX = 0.9   # …and the direct prev↔next shift must stay below this
_REG_MIN_QUALITY = 0.45        # …and all three NCC peaks must be at least this
                               # (a coherent scene exists; real 10-min frames
                               # correlate ≫ this — gates out decorrelated churn)

# Endpoint (one-sided) screen. ALL three screens above triangulate against a
# PRESENT neighbor on BOTH sides, so the loop's two endpoints — and in practice
# the NEWEST frame — are structurally never evaluated. That is the worst blind
# spot: the freshest scan is the one most likely to be a partial/off-sector/
# wrong-satellite substitution (it arrives on S3 in pieces, or the nearest
# available scan is pulled from a different sub-satellite geometry), and it's
# the frame the user stares at. Observed live on Bavi (WP092026) Visible
# 00:30 UTC (2026-07-08): the newest frame rendered a scene hundreds of km off
# the storm while 17/18 was perfectly centered. We screen an endpoint against
# its single present neighbor `p` and p's own next-inward neighbor `pp`, which
# anchors trust: we only judge the endpoint when the interior pair (pp↔p) is
# strongly coherent AND smooth, i.e. the loop really is well-behaved there, so a
# change at the endpoint is the endpoint's fault — not normal fast motion. Two
# failure regimes are covered: a moderately displaced but still-overlapping
# scene (coherent, high-Q, large shift) and a wholly unrelated scene (Q
# collapses vs the coherent interior). Gated to the reflectance products
# (Visible + GeoColor daytime) where this is observed and the other screens are
# already known-blind; IR/WV keep two-sided-only to protect the newest IR frame
# users watch. A false positive costs one dropped newest frame + a refetch, and
# a storm cannot translate a whole cutout-width in 10 min, so the shift branch
# can only trip on a wrong cutout, never real motion.
_REG_ENDPOINT_SHIFT_PX = 1.6   # one-sided |shift| to flag a coherent-but-displaced endpoint
_REG_ENDPOINT_REF_Q = 0.60     # interior pair (pp↔p) must be at least this coherent to trust it
_REG_ENDPOINT_LOWQ = 0.30      # …then flag if the endpoint↔p correlation collapses below this

# Per-storm set of frame slot keys ("YYYYMMDDHHMM") flagged anomalous in the
# last bundle build. The prewarm pops this at the start of each cycle and
# FORCE-refetches those frames (bypassing the cache short-circuit) so a
# poisoned frame anywhere in the window — not just the newest few — gets a
# fresh scan and self-heals. Bundle builds re-populate it for the next
# cycle; a frame that re-fetches clean drops out, one that's still bad keeps
# retrying until its real scan lands or it ages out of the window.
_anomalous_heal_times: dict = {}
_anomalous_heal_lock = threading.Lock()


# Bound concurrent heavy raw-frame fetches per instance to prevent OOM.
# fetch_ir_tb_raw / fetch_band_raw each pull a large satellite cutout into
# memory; with containerConcurrency=7 on a 4 GB instance, several running at
# once blow past the memory limit and the instance is OOM-killed — which
# 502s EVERY in-flight request on it, including the lightweight active-storms
# poll, surfacing to users as "unable to reach server". This mirrors
# global_archive_api._data_load_semaphore (OOM protection for MergIR/GridSat).
# Excess requests wait briefly, then return a clean 503 instead of crashing
# the instance for everyone.
_RAW_FETCH_MAX_CONCURRENT = 3
_raw_fetch_semaphore = threading.Semaphore(_RAW_FETCH_MAX_CONCURRENT)

# Per-IP rate limit on the legacy /band-raw-frame endpoint. The modern frontend
# fetches /band-raw-bundle (one request per band → all frames), so a *real* user
# on current JS generates ~0 per-frame hits. The only callers left are stale-
# cached browsers and scrapers that pull frames in a loop — each response is a
# ~1.3 MB base64 payload, so a single sustained client racks up GBs/day of Cloud
# Run egress (observed: one IP = 4.6 GB / 6.5k reqs in a day, ~150-260
# band-raw-frame/hour SUSTAINED — low-and-slow, not bursty). We use a rolling
# *hourly* cap: a legit stale-JS client loads a whole loop (~7 frames × a few
# bands) in a burst and is nowhere near 200/hr, but a continuous scraper blows
# past it. NOTE: this is a coarse per-instance backstop (approximate across
# maxScale) — the durable fix for low-and-slow scrapers is edge-caching these
# max-age=300 responses at Cloudflare (see the API-fronting work), which makes
# the repeated pulls free regardless of rate. Tunable via env.
_BAND_FRAME_RATE_MAX = int(os.environ.get("BAND_FRAME_RATE_MAX", "200"))
_BAND_FRAME_RATE_WINDOW_SEC = float(os.environ.get("BAND_FRAME_RATE_WINDOW_SEC", "3600"))
_band_frame_rate_lock = threading.Lock()
_band_frame_rate_hits: "OrderedDict[str, list]" = OrderedDict()


def _client_ip(request: Optional[Request]) -> str:
    """Best-effort caller IP. Cloud Run terminates TLS and sets
    X-Forwarded-For = "<client>, <proxy>, ..."; the first hop is the real
    client. Falls back to the socket peer."""
    if request is None:
        return "?"
    xff = request.headers.get("x-forwarded-for", "")
    if xff:
        return xff.split(",")[0].strip()
    return request.client.host if request.client else "?"


def _band_frame_rate_ok(ip: str) -> bool:
    """Rolling-window per-IP limiter for /band-raw-frame. Returns False when
    `ip` has exceeded _BAND_FRAME_RATE_MAX hits in the last window."""
    if _BAND_FRAME_RATE_MAX <= 0:
        return True  # disabled
    now = time.time()
    cutoff = now - _BAND_FRAME_RATE_WINDOW_SEC
    with _band_frame_rate_lock:
        hits = _band_frame_rate_hits.get(ip)
        if hits is None:
            hits = []
            _band_frame_rate_hits[ip] = hits
        # prune expired timestamps for this IP
        i = 0
        for i in range(len(hits)):
            if hits[i] >= cutoff:
                break
        else:
            i = len(hits)
        del hits[:i]
        if len(hits) >= _BAND_FRAME_RATE_MAX:
            _band_frame_rate_hits.move_to_end(ip)
            return False
        hits.append(now)
        _band_frame_rate_hits.move_to_end(ip)
        # bound the table: drop the least-recently-seen IPs
        while len(_band_frame_rate_hits) > 4096:
            _band_frame_rate_hits.popitem(last=False)
        return True


def _estimate_shift(a, b):
    """Estimate the (dy, dx, quality) translation that best aligns `b` onto `a`,
    via FFT normalized cross-correlation + parabolic sub-pixel interpolation.
    Both inputs are equal-shape float32 thumbs.

    `quality` is the peak correlation coefficient in [-1, 1]: a coherent whole-
    field translation (a displaced scan over a frame-to-frame-correlated scene)
    gives a strong sharp peak, while decorrelated texture or convective churn
    gives a weak diffuse one. Callers MUST gate on `quality` so a noisy scene is
    never trusted to yield a shift. Unlike phase correlation, NCC is NOT
    magnitude-whitened, so the dominant cloud feature drives the peak instead of
    high-frequency noise. Returns (0.0, 0.0, 0.0) on any error so a detection
    hiccup never blocks bundling."""
    try:
        import numpy as np
        ny, nx = a.shape
        a0 = a - float(a.mean())
        b0 = b - float(b.mean())
        denom = float(np.sqrt(float((a0 * a0).sum()) * float((b0 * b0).sum())))
        if denom == 0.0:
            return 0.0, 0.0, 0.0
        corr = np.fft.irfft2(
            np.fft.rfft2(a0) * np.conj(np.fft.rfft2(b0)), s=(ny, nx)) / denom
        py, px = np.unravel_index(int(np.argmax(corr)), corr.shape)
        peak = float(corr[py, px])

        def _parab(axis, p):
            n = corr.shape[axis]
            lo, hi = (p - 1) % n, (p + 1) % n
            if axis == 0:
                c0, c1, c2 = corr[lo, px], corr[py, px], corr[hi, px]
            else:
                c0, c1, c2 = corr[py, lo], corr[py, px], corr[py, hi]
            d = c0 - 2.0 * c1 + c2
            return 0.0 if d == 0 else 0.5 * (c0 - c2) / d

        dy = py + _parab(0, py)
        dx = px + _parab(1, px)
        # Unwrap the circular FFT shift into a signed offset about zero.
        if dy > ny / 2:
            dy -= ny
        if dx > nx / 2:
            dx -= nx
        return float(dy), float(dx), peak
    except Exception:
        return 0.0, 0.0, 0.0


def _flag_anomalous_frames(jpgs: list, band: int | None = None,
                           is_day: list | None = None) -> set:
    """Return the set of frame indices whose imagery is a strong outlier vs
    BOTH immediate temporal neighbors (likely a bad scan substitution).
    `jpgs` is a list of encoded image bytes or None (missing frame).

    A second, brightness-based test also flags daytime reflectance dim-out
    scans the MAD screen misses near the day/night terminator (see
    _VIS_DROPOUT_FRAC). It runs when `band == VIS_BAND` (the Visible product,
    where every present frame is daytime reflectance), OR when `is_day` is
    supplied (the GeoColor composite, a day-Band-2/night-Band-13 mix): there
    only daytime-interior frames are screened and only daytime frames serve as
    neighbors, since a night IR neighbor's brightness is unrelated to
    illumination. Emissive bands (WV/SWIR) and IR pass `band=None`/`is_day=None`
    and get the MAD screen only.

    Fail-open: returns an empty set on any decode/dependency error so a
    detection hiccup never blocks bundling."""
    try:
        import numpy as np
        from PIL import Image
        import io as _io
    except Exception:
        return set()

    n = len(jpgs)
    thumbs = [None] * n
    for i, b in enumerate(jpgs):
        if not b:
            continue
        try:
            im = Image.open(_io.BytesIO(b)).convert("L").resize((64, 64))
            thumbs[i] = np.asarray(im, dtype=np.float32)
        except Exception:
            thumbs[i] = None

    def _mad(a, b):
        return float(np.abs(a - b).mean())

    # Visible/SWIR are low-contrast reflectance-like products: use a floor/ratio
    # scaled to their narrow working range so sunrise/sunset substitutions aren't
    # masked by the IR-tuned floor. Emissive IR/WV keep the high-contrast tuning.
    low_contrast = band is not None and band in (VIS_BAND, SWIR_BAND)
    anom_ratio = _ANOM_RATIO_VIS if low_contrast else _ANOM_RATIO
    anom_floor = _ANOM_ABS_FLOOR_VIS if low_contrast else _ANOM_ABS_FLOOR

    flagged = set()
    for i in range(n):
        ti = thumbs[i]
        if ti is None:
            continue
        # Nearest PRESENT neighbor on each side — skip over missing slots so a
        # degraded frame sitting next to a data gap is still triangulated.
        # (The original immediate-neighbor form silently skipped exactly this
        # case: a bad scan whose adjacent slot is itself missing — the real
        # WV failure mode where the prior scan didn't disseminate.) The d_skip
        # term still scales the threshold to the prev↔next span, so genuine
        # evolution across the gap isn't mistaken for an anomaly.
        tp = next((thumbs[j] for j in range(i - 1, -1, -1) if thumbs[j] is not None), None)
        tq = next((thumbs[j] for j in range(i + 1, n) if thumbs[j] is not None), None)
        if tp is None or tq is None:
            continue
        d_prev = _mad(ti, tp)
        d_next = _mad(ti, tq)
        d_skip = _mad(tp, tq)
        thr = max(anom_floor, anom_ratio * d_skip)
        if d_prev > thr and d_next > thr:
            flagged.add(i)

    # Reflectance dim-out screen: a daytime reflectance frame should never be
    # a brightness local-minimum (the sun ramps illumination monotonically
    # through a pass). Catches low-gain/partial Vis scans near sunrise/sunset
    # whose near-black MADs fall under _ANOM_ABS_FLOOR. Runs for the Visible
    # product (band == VIS_BAND) and, gated by `is_day`, for the GeoColor
    # composite's daytime Band-2 frames. For GeoColor we screen only daytime
    # frames and only treat daytime frames as neighbors, since a night Band-13
    # neighbor's brightness ≠ illumination. Skipped entirely for emissive
    # bands (WV/SWIR) and IR.
    run_dimout = (band is not None and band == VIS_BAND) or (is_day is not None)
    if run_dimout:
        means = [float(t.mean()) if t is not None else None for t in thumbs]

        def _usable(j):
            # A neighbor is usable if it has imagery and — for GeoColor — is a
            # daytime frame (so we never compare against inverted night IR).
            return means[j] is not None and (is_day is None or is_day[j])

        for i in range(n):
            mi = means[i]
            if mi is None or i in flagged:
                continue
            # GeoColor: only screen daytime-interior frames.
            if is_day is not None and not is_day[i]:
                continue
            mp = next((means[j] for j in range(i - 1, -1, -1) if _usable(j)), None)
            mq = next((means[j] for j in range(i + 1, n) if _usable(j)), None)
            if mp is None or mq is None:
                continue
            dimmer = min(mp, mq)
            # Only meaningful once both neighbors are daylight-bright — below
            # that floor the ratio is just twilight noise.
            if dimmer >= _VIS_DROPOUT_MIN_BRIGHT and mi < dimmer * _VIS_DROPOUT_FRAC:
                flagged.add(i)

    # Registration screen: catch a frame whose CORRECT imagery is spatially
    # DISPLACED vs both neighbors — a wrong/displaced scan the brightness-based
    # MAD test is blind to (see _REG_SHIFT_FLAG_PX). Band-agnostic; reuses the
    # thumbs decoded above, so the only added cost is a few 64×64 FFTs/frame.
    T, A, Q = _REG_SHIFT_FLAG_PX, _REG_NEIGHBOR_AGREE_PX, _REG_MIN_QUALITY
    for i in range(n):
        if i in flagged:
            continue
        ti = thumbs[i]
        if ti is None:
            continue
        tp = next((thumbs[j] for j in range(i - 1, -1, -1) if thumbs[j] is not None), None)
        tq = next((thumbs[j] for j in range(i + 1, n) if thumbs[j] is not None), None)
        if tp is None or tq is None:
            continue
        dy_pi, dx_pi, q_pi = _estimate_shift(tp, ti)   # i onto prev
        dy_iq, dx_iq, q_iq = _estimate_shift(ti, tq)   # next onto i
        dy_pq, dx_pq, q_pq = _estimate_shift(tp, tq)   # direct prev↔next baseline
        # Only trust the geometry when all three alignments are coherent;
        # decorrelated texture yields a weak peak and an untrustworthy shift.
        if min(q_pi, q_iq, q_pq) < Q:
            continue
        # A displaced outlier shows a large excursion to it and an equal-and-
        # opposite one away from it (product < 0), while the neighbors agree
        # (small direct shift) — distinguishes it from smooth fast motion, where
        # both excursions point the same way and the direct shift is large.
        vert = (abs(dy_pi) >= T and abs(dy_iq) >= T and
                dy_pi * dy_iq < 0 and abs(dy_pq) <= A)
        horiz = (abs(dx_pi) >= T and abs(dx_iq) >= T and
                 dx_pi * dx_iq < 0 and abs(dx_pq) <= A)
        if vert or horiz:
            flagged.add(i)
            axis = "NS" if vert else "EW"
            amp = (max(abs(dy_pi), abs(dy_iq)) if vert
                   else max(abs(dx_pi), abs(dx_iq)))
            base = abs(dy_pq) if vert else abs(dx_pq)
            print(f"[Anom reg] frame {i}: {axis} displacement ~{amp:.1f}px "
                  f"(neighbors agree {base:.1f}px) band={band}")

    # Endpoint (one-sided) screen — see _REG_ENDPOINT_* above. Reflectance
    # products only (Visible product via `band`, GeoColor daytime via `is_day`).
    if run_dimout:
        def _endpoint_daytime(j):
            # For GeoColor, a frame only participates if it is daytime (its
            # brightness/registration is meaningless against inverted night IR).
            return is_day is None or is_day[j]

        for e, step in ((n - 1, -1), (0, +1)):   # newest first, then oldest
            if e in flagged or thumbs[e] is None or not _endpoint_daytime(e):
                continue
            # p = nearest present (daytime, for GeoColor) neighbor inward;
            # pp = the next present neighbor beyond p in the same direction.
            js = range(e + step, n if step > 0 else -1, step)
            present = [j for j in js if thumbs[j] is not None and _endpoint_daytime(j)]
            if len(present) < 2:
                continue
            p, pp = present[0], present[1]
            te, tp, tpp = thumbs[e], thumbs[p], thumbs[pp]
            # Trust anchor: the interior pair must be coherent AND smooth, so we
            # KNOW the loop is well-behaved next to this endpoint.
            dy_r, dx_r, q_ref = _estimate_shift(tpp, tp)
            if q_ref < _REG_ENDPOINT_REF_Q or max(abs(dy_r), abs(dx_r)) > _REG_NEIGHBOR_AGREE_PX:
                continue
            dy_e, dx_e, q_e = _estimate_shift(tp, te)      # endpoint onto its neighbor
            reason = None
            if q_e >= _REG_MIN_QUALITY and max(abs(dy_e), abs(dx_e)) >= _REG_ENDPOINT_SHIFT_PX:
                reason = f"displaced ~{max(abs(dy_e), abs(dx_e)):.1f}px"
            elif q_e < _REG_ENDPOINT_LOWQ:
                # Unrelated scene. Guard against a legit twilight dim-out (the
                # dim-out screen owns that): only trip when the endpoint is still
                # bright relative to its neighbor, i.e. "bright but wrong place".
                me, mp = float(te.mean()), float(tp.mean())
                if me >= _VIS_DROPOUT_MIN_BRIGHT and me >= mp * _VIS_DROPOUT_FRAC:
                    reason = f"decorrelated q={q_e:.2f} (interior q={q_ref:.2f})"
            if reason:
                flagged.add(e)
                print(f"[Anom endpoint] frame {e}: {reason} band={band}")

    return flagged


def _screen_and_queue_anomalies(atcf_upper: str, times_oldest_first: list,
                                jpgs: list, label: str = "",
                                band: int | None = None,
                                is_day: list | None = None) -> set:
    """Flag anomalous frames in `jpgs` (encoded image bytes or None,
    oldest-first, aligned with `times_oldest_first`), queue their slot keys
    for force-refetch on the next prewarm cycle (self-heal), and return the
    flagged index set.

    Shared by the IR bundle, the prebuilt WV bundle, and the on-demand band
    bundle so every product we ship (IR/WV/SWIR/Vis) gets the same "pops out
    and comes back" screen. The prewarm pops `_anomalous_heal_times` and
    force-refetches ALL bands for each queued slot, so a frame flagged on any
    one product heals across products. `label` tags the log line. `band` and
    `is_day` are forwarded to enable the reflectance dim-out screen (Visible
    via `band`, GeoColor's daytime frames via `is_day`)."""
    anomalous_idx = _flag_anomalous_frames(jpgs, band=band, is_day=is_day)
    if anomalous_idx:
        bad_keys = {times_oldest_first[i].strftime("%Y%m%d%H%M")
                    for i in anomalous_idx}
        with _anomalous_heal_lock:
            _anomalous_heal_times.setdefault(atcf_upper, set()).update(bad_keys)
        _bad = [times_oldest_first[i].strftime("%H%M") for i in sorted(anomalous_idx)]
        tag = f" {label}" if label else ""
        print(f"[Bundle Pre-build] {atcf_upper}:{tag} dropping "
              f"{len(anomalous_idx)} anomalous scan frame(s) {_bad} "
              f"(queued for self-heal)")
    return anomalous_idx


def _bundle_pos_for(atcf_id, ft, fallback_lat, fallback_lon, manifest):
    """Position for a frame during bundle assembly: prefer the
    manifest-recorded render position (so the GCS read key matches what the
    prewarm wrote and the cache short-circuit hits), else fall back to a
    fresh interpolation. Falling back is also exactly the legacy behavior
    when _RENDER_ONCE is off or the slot isn't in the manifest yet."""
    if _RENDER_ONCE and manifest:
        ent = manifest.get(ft.strftime("%Y%m%d%H%M"))
        if ent:
            return ent["lat"], ent["lon"]
    return _interp_pos_at(atcf_id, ft, fallback_lat, fallback_lon)


def _build_and_upload_bundles(
    atcf_id: str, fallback_lat: float, fallback_lon: float,
    frame_times, radius_deg: float, lookback_hours: float, interval_min: int,
    band: int | None = None, manifest: dict | None = None,
):
    """Assemble the display-WebP + raw-Tb bundles for one storm and
    write them to public-read GCS paths. Mirrors the wire format
    produced by /ir-frames-bundle and /ir-raw-bundle so the frontend
    can consume either source interchangeably.

    Reads exclusively from already-warmed GCS caches (no S3 fetches
    here) — the per-frame loop that just ran took care of that. If a
    frame is missing from cache for any reason it's marked as
    byte_length=0 with an error field; the frontend skips it.

    If `band` is given, that band's display bundle is also built (via
    `_build_band_bundle`). The IR display/raw bundles are identical
    regardless of which band we're warming, so a cycle that warms several
    bands (WV + SWIR + Vis) builds the IR bundle ONCE here and calls
    `_build_band_bundle` directly for the rest — avoiding re-reading and
    re-uploading the ~80 MB raw-Tb bundle two extra times per cycle.
    """
    atcf_upper = atcf_id.upper()
    # frame_times comes in newest-first; bundles use oldest-first
    times_oldest_first = list(reversed(list(frame_times)))
    half = radius_deg

    def _pos_for(ft):
        return _bundle_pos_for(atcf_id, ft, fallback_lat, fallback_lon, manifest)

    # Pre-pass: interpolated positions + display WebPs for every frame, so
    # we can screen for anomalous scans (a bad substitution that slipped in
    # upstream) BEFORE shipping the bundle. Flagged frames are dropped to
    # no-data stubs so the loop cleanly skips them instead of showing a
    # visibly distorted frame. Reuses these values in the main loop below
    # (no extra GCS reads or position interpolations).
    interp_pos = [_pos_for(ft) for ft in times_oldest_first]
    # Smooth, single-vintage recenter target per frame, decoupled from the
    # (possibly stale) manifest cutout center in interp_pos — see the
    # matching note in _build_band_bundle and project_vis_loop_bounce memory.
    ir_recenter = [
        _interp_pos_at(atcf_id, ft, fallback_lat, fallback_lon)
        for ft in times_oldest_first
    ]
    jpgs_pre = [
        _gcs_jpg_get(atcf_upper, ft.strftime("%Y%m%d%H%M"),
                     lat=interp_pos[i][0], lon=interp_pos[i][1])
        for i, ft in enumerate(times_oldest_first)
    ]
    anomalous_idx = _screen_and_queue_anomalies(
        atcf_upper, times_oldest_first, jpgs_pre, label="IR")

    # Single pass: read both jpg + raw caches per frame. The raw cache
    # carries center_fix (IR-derived eye position), which we now ALSO
    # embed in the display bundle header so the satellite viewer's
    # follow-storm toggle can recenter accurately from the moment the
    # display bundle lands — without waiting for the raw Tb bundle.
    frame_hdrs = []
    raw_hdrs = []
    payloads_jpg = []
    payloads_raw = []
    raw_frame_meta = []  # per-frame data for the RAW_PERFRAME upload path
    jpg_offset = 0
    raw_offset = 0
    summary_sat = ""
    for i, ft in enumerate(times_oldest_first):
        dt_str = ft.strftime("%Y%m%d%H%M")
        iso_dt = ft.strftime("%Y-%m-%dT%H:%M:%SZ")
        ilat, ilon = interp_pos[i]
        fb = [[ilat - half, ilon - half], [ilat + half, ilon + half]]
        rc = [round(ir_recenter[i][0], 4), round(ir_recenter[i][1], 4)]

        # Raw cache read first (carries center_fix we want for display too)
        cached = _gcs_rt_get(atcf_upper, dt_str,
                            lat=ilat, lon=ilon, radius_deg=radius_deg)
        center_fix = cached.get("center_fix") if cached else None

        # ── Display bundle entry ────────────────────────
        # Pre-fetched above. Drop frames flagged as anomalous scans so the
        # loop skips them rather than shipping a distorted frame.
        jpg = jpgs_pre[i]
        if not jpg or i in anomalous_idx:
            frame_hdrs.append({
                "index": i, "datetime_utc": iso_dt, "satellite": "",
                "bounds": fb, "recenter": rc, "byte_offset": jpg_offset, "byte_length": 0,
                "center_fix": center_fix,
                "error": "anomalous_scan" if (jpg and i in anomalous_idx) else "no_cached_jpg",
            })
        else:
            bucket_name, _ = select_goes_sat(ilon, ft)
            sat_name = satellite_name_from_bucket(bucket_name)
            frame_hdrs.append({
                "index": i, "datetime_utc": iso_dt, "satellite": sat_name,
                "bounds": fb, "recenter": rc, "byte_offset": jpg_offset, "byte_length": len(jpg),
                "center_fix": center_fix,
            })
            payloads_jpg.append(jpg)
            jpg_offset += len(jpg)
            summary_sat = sat_name or summary_sat

        # ── Raw Tb bundle entry ────────────────────────
        if not cached or not cached.get("tb_data"):
            raw_hdrs.append({
                "index": i, "datetime_utc": iso_dt,
                "tb_rows": 0, "tb_cols": 0,
                "byte_offset": raw_offset, "byte_length": 0,
                "error": "no_cached_tb",
            })
            raw_frame_meta.append({"index": i, "datetime_utc": iso_dt,
                                   "error": "no_cached_tb"})
            continue
        try:
            tb_bytes = base64.b64decode(cached["tb_data"])
        except Exception as ex:
            raw_hdrs.append({
                "index": i, "datetime_utc": iso_dt,
                "tb_rows": 0, "tb_cols": 0,
                "byte_offset": raw_offset, "byte_length": 0,
                "error": f"decode: {ex}",
            })
            raw_frame_meta.append({"index": i, "datetime_utc": iso_dt,
                                   "error": f"decode: {ex}"})
            continue
        rows = int(cached["tb_rows"])
        cols = int(cached["tb_cols"])
        raw_dt_utc = cached.get("datetime_utc", iso_dt)
        raw_sat = cached.get("satellite", "")
        raw_bounds = cached.get("bounds")
        raw_hdrs.append({
            "index": i,
            "datetime_utc": raw_dt_utc,
            "satellite": raw_sat,
            "tb_rows": rows, "tb_cols": cols,
            "byte_offset": raw_offset, "byte_length": rows * cols,
            "bounds": raw_bounds,
            "center_fix": center_fix,
        })
        payloads_raw.append(tb_bytes)
        raw_offset += rows * cols
        # Per-frame meta: position-addressed key matches the GCS cache key
        # (_ir_raw_key uses _pos_key(ilat, ilon, radius_deg) too) so the R2
        # object is content-addressed and effectively immutable.
        raw_frame_meta.append({
            "index": i, "dt_str": dt_str, "datetime_utc": raw_dt_utc,
            "lat": ilat, "lon": ilon, "tb_bytes": tb_bytes,
            "rows": rows, "cols": cols, "bounds": raw_bounds,
            "center_fix": center_fix, "satellite": raw_sat,
        })

    # Summary bounds: latest frame's interpolated position
    latest_ft = times_oldest_first[-1] if times_oldest_first else _dt.now(timezone.utc)
    s_ilat, s_ilon = _pos_for(latest_ft)
    frames_header = {
        "total_frames": len(times_oldest_first),
        "bounds": [[s_ilat - half, s_ilon - half], [s_ilat + half, s_ilon + half]],
        "satellite": summary_sat,
        "lookback_hours": lookback_hours,
        "interval_min": interval_min,
        "radius_deg": radius_deg,
        "media_type": "image/webp",
        "frames": frame_hdrs,
    }
    frames_body = _pack_bundle(frames_header, payloads_jpg)

    # Upload IR display bundle. Pathing matches the frontend's
    # _gcsFramesBundleUrl / _gcsRawBundleUrl helpers in realtime_ir.js.
    # Display WebPs are already codec-compressed (gzip would gain ~2%
    # for 5-50ms of CPU — not worth it).
    frames_key = f"{_GCS_RT_VERSION}/bundles/frames/{atcf_upper}.bin"
    _upload_public_bundle(frames_key, frames_body)

    # Raw Tb: per-frame immutable objects (RAW_PERFRAME) OR the legacy monolithic
    # bundle. Per-frame uploads only the ~1-2 NEW frames each cycle instead of
    # re-pushing all ~36 (~94% less raw egress). Raw Tb uint8 arrays have strong
    # spatial correlation → gzip shrinks them ~30-50% with imperceptible browser
    # decode cost (applied per-frame or to the whole bundle respectively).
    raw_key = f"{_GCS_RT_VERSION}/bundles/raw/{atcf_upper}.bin"
    if _RAW_PERFRAME:
        _upload_raw_frames_perframe(
            atcf_upper, raw_frame_meta, radius_deg, lookback_hours, interval_min)
    else:
        raw_header = {
            "total_frames": len(times_oldest_first),
            "tb_vmin": _TB_VMIN,
            "tb_vmax": _TB_VMAX,
            "lookback_hours": lookback_hours,
            "interval_min": interval_min,
            "radius_deg": radius_deg,
            "frames": raw_hdrs,
        }
        raw_body = _pack_bundle(raw_header, payloads_raw)
        _upload_public_bundle(raw_key, raw_body, gzip_content=True)

    # (Removed: separate animated-WebP build. The frames bundle above
    # IS the animation source — sat_quick.js animates by swapping <img>
    # src across the 25 blob URLs sliced from `frames_body`. No need to
    # encode a second artifact at ~the same size for marginal savings.)

    print(f"[Bundle Pre-build] {atcf_upper}: frames={len(payloads_jpg)} "
          f"({len(frames_body)//1024} KB), raw={len(payloads_raw)} frames"
          f"{'' if _RAW_PERFRAME else f' ({len(raw_body)//1024} KB bundle)'}")

    # ── Band bundle (WV / SWIR / Vis) ───────────────────────────
    # Built separately so extra bands in the same cycle don't rebuild the
    # IR display/raw bundles above. s_ilat/s_ilon (latest-frame position)
    # feed the band header's summary bounds.
    if band is not None:
        _build_band_bundle(
            atcf_id, fallback_lat, fallback_lon, times_oldest_first,
            half, s_ilat, s_ilon, band, manifest,
            lookback_hours, interval_min, radius_deg)


def _build_band_bundle(
    atcf_id: str, fallback_lat: float, fallback_lon: float,
    times_oldest_first, half: float, s_ilat: float, s_ilon: float,
    band: int, manifest: dict | None,
    lookback_hours: float, interval_min: int, radius_deg: float,
):
    """Assemble + upload ONE band's display-WebP bundle (WV / SWIR / Vis).

    Split out of `_build_and_upload_bundles` so a cycle warming several
    bands builds the shared IR display + raw-Tb bundles only ONCE, then
    calls this per band — avoiding re-reading/re-uploading the ~80 MB
    raw-Tb bundle two extra times per cycle. Reads exclusively from the
    already-warmed `band{N}-webp` GCS caches (no S3 fetches here)."""
    atcf_upper = atcf_id.upper()

    def _pos_for(ft):
        return _bundle_pos_for(atcf_id, ft, fallback_lat, fallback_lon, manifest)

    # Pre-pass: positions + cached band JPGs for every frame, so we can
    # screen for anomalous scans (same "pops out and comes back" check
    # the IR bundle uses) BEFORE shipping. Nighttime Vis frames stay None
    # — expected-missing, never triangulated.
    band_pos = [_pos_for(ft) for ft in times_oldest_first]
    # Smooth, single-vintage recenter target per frame, decoupled from the
    # (possibly stale) manifest cutout center in band_pos. The render-once
    # manifest freezes each slot's cutout center immutably, so a bundle
    # stitched across best-track revisions carries mixed-vintage centers;
    # recentering the detail map to those frozen centers made the loop
    # "bounce" ~0.3° frame-to-frame even though each image is correctly
    # georeferenced to its own bounds. We keep bounds = the real cutout
    # center (preserves georeferencing + best-track-dot alignment) and emit
    # a fresh, consistent interpolation for the camera to follow instead.
    # See project_vis_loop_bounce memory.
    band_recenter = [
        _interp_pos_at(atcf_id, ft, fallback_lat, fallback_lon)
        for ft in times_oldest_first
    ]
    band_night = [
        band == VIS_BAND and _solar_elevation(band_pos[i][0], band_pos[i][1], ft) < -6
        for i, ft in enumerate(times_oldest_first)
    ]
    bjpgs_pre = [
        None if band_night[i]
        else _gcs_jpg_get(atcf_upper, ft.strftime("%Y%m%d%H%M"),
                          band=band, lat=band_pos[i][0], lon=band_pos[i][1])
        for i, ft in enumerate(times_oldest_first)
    ]
    band_anom_idx = _screen_and_queue_anomalies(
        atcf_upper, times_oldest_first, bjpgs_pre, label=f"band{band}",
        band=band)

    band_hdrs = []
    payloads_band: list[bytes] = []
    boffset = 0
    b_summary_sat = ""
    for i, ft in enumerate(times_oldest_first):
        iso_dt = ft.strftime("%Y-%m-%dT%H:%M:%SZ")
        ilat, ilon = band_pos[i]
        fb = [[ilat - half, ilon - half], [ilat + half, ilon + half]]
        rc = [round(band_recenter[i][0], 4), round(band_recenter[i][1], 4)]

        # Vis is daytime-only — mark night frames as expected-missing
        if band_night[i]:
            band_hdrs.append({
                "index": i, "datetime_utc": iso_dt, "satellite": "",
                "bounds": fb, "recenter": rc, "byte_offset": boffset, "byte_length": 0,
                "error": "nighttime",
            })
            continue

        bjpg = bjpgs_pre[i]
        if not bjpg or i in band_anom_idx:
            band_hdrs.append({
                "index": i, "datetime_utc": iso_dt, "satellite": "",
                "bounds": fb, "recenter": rc, "byte_offset": boffset, "byte_length": 0,
                "error": "anomalous_scan" if (bjpg and i in band_anom_idx) else "no_cached_jpg",
            })
            continue
        bucket_name, _ = select_goes_sat(ilon, ft)
        sat_name = satellite_name_from_bucket(bucket_name)
        band_hdrs.append({
            "index": i, "datetime_utc": iso_dt, "satellite": sat_name,
            "bounds": fb, "recenter": rc, "byte_offset": boffset, "byte_length": len(bjpg),
        })
        payloads_band.append(bjpg)
        boffset += len(bjpg)
        b_summary_sat = sat_name or b_summary_sat

    binfo = BAND_RANGES.get(band, BAND_RANGES[13])
    band_header = {
        "total_frames": len(times_oldest_first),
        "bounds": [[s_ilat - half, s_ilon - half],
                   [s_ilat + half, s_ilon + half]],
        "satellite": b_summary_sat,
        "band": band,
        "data_type": binfo["data_type"],
        "vmin": binfo["vmin"],
        "vmax": binfo["vmax"],
        "lookback_hours": lookback_hours,
        "interval_min": interval_min,
        "radius_deg": radius_deg,
        "media_type": "image/webp",
        "frames": band_hdrs,
    }
    band_body = _pack_bundle(band_header, payloads_band)
    band_key = f"{_GCS_RT_VERSION}/bundles/band/{band}/{atcf_upper}.bin"
    _upload_public_bundle(band_key, band_body)
    print(f"[Bundle Pre-build] {atcf_upper}: band{band}={len(payloads_band)} "
          f"({len(band_body)//1024} KB)")


def _solar_elevation(lat: float, lon: float, dt: _dt) -> float:
    """Approximate solar elevation angle in degrees at (lat, lon, dt)."""
    utc = dt.replace(tzinfo=timezone.utc) if dt.tzinfo is None else dt
    day_of_year = utc.timetuple().tm_yday
    # Solar declination (approximate)
    decl = -23.44 * math.cos(math.radians(360 / 365 * (day_of_year + 10)))
    # Hour angle
    utc_hours = utc.hour + utc.minute / 60.0 + utc.second / 3600.0
    ha = (utc_hours - 12.0) * 15.0 + lon
    # Solar elevation
    lat_r = math.radians(lat)
    decl_r = math.radians(decl)
    ha_r = math.radians(ha)
    sin_elev = (math.sin(lat_r) * math.sin(decl_r) +
                math.cos(lat_r) * math.cos(decl_r) * math.cos(ha_r))
    return math.degrees(math.asin(max(-1, min(1, sin_elev))))


# Saffir-Simpson thresholds
_SS_THRESHOLDS = [
    (137, "C5"), (113, "C4"), (96, "C3"), (83, "C2"),
    (64, "C1"), (34, "TS"), (0, "TD"),
]

# ---------------------------------------------------------------------------
# State
# ---------------------------------------------------------------------------

_active_storms_cache: dict = {"storms": [], "updated_utc": None, "count_by_basin": {}}
_active_storms_lock = threading.Lock()
_last_poll_time: float = 0.0
_last_prefetch_time: float = 0.0

_ir_frame_cache: OrderedDict = OrderedDict()
_ir_frame_cache_lock = threading.Lock()

# Best-track interpolation cache for center-fix initial guess
# Stores (datetime, lat, lon) tuples per storm for time-aware position estimates
_track_interp_cache: dict = {}   # {ATCF_ID: {"records": [(dt, lat, lon), ...], "ts": float}}
_TRACK_INTERP_TTL = 600          # 10 min — B-deck updates are at most 6-hourly

# ---------------------------------------------------------------------------
# Season Summary — IBTrACS-based climatology + current season stats
# ---------------------------------------------------------------------------
_CLIMO_YEARS = (1991, 2020)  # 30-year climatological baseline
_IBTRACS_BASINS = ["NA", "EP", "WP", "NI", "SI", "SP"]

# Basin name mapping from ATCF active-storm codes to IBTrACS codes
_ACTIVE_TO_IBTRACS_BASIN = {
    "ATL": "NA", "EPAC": "EP", "WPAC": "WP",
    "IO": "NI", "SHEM_SI": "SI", "SHEM_SP": "SP", "SHEM": "SI",
}

_ibtracs_storms: list = []         # raw storms from ibtracs_storms.json
_climo_cache: dict = {}            # basin → {named, hurricanes, major, ace} averages
_season_summary_cache: dict = {}   # last computed summary
_season_summary_ts: float = 0.0    # timestamp of last computation


def _load_ibtracs_for_climo():
    """Load ibtracs_storms.json once on startup for climatology."""
    global _ibtracs_storms, _climo_cache
    json_path = Path(__file__).parent / "ibtracs_storms.json"
    if not json_path.exists():
        print("[Season Summary] ibtracs_storms.json not found — season summary disabled")
        return
    try:
        data = json.loads(json_path.read_text())
        _ibtracs_storms = data.get("storms", [])
        print(f"[Season Summary] Loaded {len(_ibtracs_storms)} storms from IBTrACS")
    except Exception as exc:
        print(f"[Season Summary] Failed to load IBTrACS: {exc}")
        return

    # Pre-compute 30-year climatological averages per basin
    for basin in _IBTRACS_BASINS:
        yearly = {}  # year → {named, hurricanes, major, ace}
        for yr in range(_CLIMO_YEARS[0], _CLIMO_YEARS[1] + 1):
            yearly[yr] = {"named": 0, "hurricanes": 0, "major": 0, "ace": 0.0}
        for s in _ibtracs_storms:
            if s.get("basin") != basin:
                continue
            yr = s.get("year")
            if yr is None or yr < _CLIMO_YEARS[0] or yr > _CLIMO_YEARS[1]:
                continue
            pk = s.get("peak_wind_kt") or 0
            ace = s.get("ace") or 0.0
            if pk >= 34:
                yearly[yr]["named"] += 1
            if pk >= 64:
                yearly[yr]["hurricanes"] += 1
            if pk >= 96:
                yearly[yr]["major"] += 1
            yearly[yr]["ace"] += ace
        n_years = _CLIMO_YEARS[1] - _CLIMO_YEARS[0] + 1
        _climo_cache[basin] = {
            "named": round(sum(y["named"] for y in yearly.values()) / n_years, 1),
            "hurricanes": round(sum(y["hurricanes"] for y in yearly.values()) / n_years, 1),
            "major": round(sum(y["major"] for y in yearly.values()) / n_years, 1),
            "ace": round(sum(y["ace"] for y in yearly.values()) / n_years, 1),
        }
    print(f"[Season Summary] Climatology computed for {list(_climo_cache.keys())}")


def _compute_season_summary() -> dict:
    """Compute current-year season stats per basin."""
    global _season_summary_cache, _season_summary_ts

    now = _dt.now(timezone.utc)
    current_year = now.year

    # Check cache (10-minute TTL)
    if _season_summary_cache and (time.time() - _season_summary_ts) < 600:
        # Just update active_now counts from live data
        with _active_storms_lock:
            active_by_basin = dict(_active_storms_cache.get("count_by_basin", {}))
        for basin_code, bdata in _season_summary_cache.get("basins", {}).items():
            active = 0
            for atcf_code, ibt_code in _ACTIVE_TO_IBTRACS_BASIN.items():
                if ibt_code == basin_code:
                    active += active_by_basin.get(atcf_code, 0)
            bdata["active_now"] = active
        _season_summary_cache["updated_utc"] = now.strftime("%Y-%m-%dT%H:%M:%SZ")
        return _season_summary_cache

    basins = {}
    for basin in _IBTRACS_BASINS:
        named = 0
        hurricanes = 0
        major = 0
        ace = 0.0
        for s in _ibtracs_storms:
            if s.get("basin") != basin or s.get("year") != current_year:
                continue
            pk = s.get("peak_wind_kt") or 0
            if pk >= 34:
                named += 1
            if pk >= 64:
                hurricanes += 1
            if pk >= 96:
                major += 1
            ace += s.get("ace") or 0.0

        climo = _climo_cache.get(basin, {})

        # Get active-now count from live cache
        active = 0
        with _active_storms_lock:
            active_by_basin = dict(_active_storms_cache.get("count_by_basin", {}))
        for atcf_code, ibt_code in _ACTIVE_TO_IBTRACS_BASIN.items():
            if ibt_code == basin:
                active += active_by_basin.get(atcf_code, 0)

        basins[basin] = {
            "named_storms": named,
            "hurricanes": hurricanes,
            "major_hurricanes": major,
            "ace": round(ace, 1),
            "climo_named": climo.get("named", 0),
            "climo_hurricanes": climo.get("hurricanes", 0),
            "climo_major": climo.get("major", 0),
            "climo_ace": climo.get("ace", 0),
            "active_now": active,
        }

    _season_summary_cache = {
        "year": current_year,
        "basins": basins,
        "climo_period": f"{_CLIMO_YEARS[0]}-{_CLIMO_YEARS[1]}",
        "updated_utc": now.strftime("%Y-%m-%dT%H:%M:%SZ"),
    }
    _season_summary_ts = time.time()
    return _season_summary_cache


# Load IBTrACS on module import
_load_ibtracs_for_climo()

# Basin mapping from ATCF 2-letter code
_BASIN_MAP = {
    "AL": "ATL",
    "EP": "EPAC",
    "CP": "CPAC",
    "WP": "WPAC",
    "IO": "IO",
    "SH": "SHEM",
}

# JTWC-owned basins — used to know when to fetch the wp/io/sh web.txt
# advisory for the official "MOVEMENT PAST SIX HOURS" line.
_JTWC_BASINS = {"WP", "IO", "SH"}


# Motion cache: per-storm advisory-text-derived (dir, speed). Keyed by
# uppercase ATCF id. TTL matches the 6-hourly JTWC advisory cycle —
# refreshing more often than that hits the Navy server pointlessly.
_motion_cache: dict[str, dict] = {}
_motion_cache_lock = threading.Lock()
_MOTION_CACHE_TTL_S = 6 * 60 * 60


def _fetch_jtwc_motion(atcf_id: str) -> tuple[float | None, float | None]:
    """Fetch the latest JTWC web.txt advisory and parse the
    MOVEMENT PAST SIX HOURS line to recover (motion_deg, motion_kt).
    Returns (None, None) if the advisory is unreachable or the line
    isn't present. Cached for 6 h to be respectful to the Navy server."""
    aid = atcf_id.upper()
    with _motion_cache_lock:
        hit = _motion_cache.get(aid)
        if hit and (time.time() - hit["t"]) < _MOTION_CACHE_TTL_S:
            return hit["deg"], hit["kt"]

    # JTWC URL: wp0626 → wp{NN}{YY}web.txt where NN=storm number, YY=2-digit year
    # ATCF id is like "WP062026" → wp0626web.txt
    basin = aid[:2].lower()
    if basin not in {"wp", "io", "sh"}:
        return None, None
    # Year on the wire is 2-digit. ATCF id has 4-digit year at the end.
    storm_num = aid[2:4]  # 06
    year_2 = aid[-2:]     # 26
    url = (
        f"https://www.metoc.navy.mil/jtwc/products/"
        f"{basin}{storm_num}{year_2}web.txt"
    )
    try:
        import urllib.request
        req = urllib.request.Request(url, headers={"User-Agent": "tc-atlas/1.0"})
        with urllib.request.urlopen(req, timeout=8) as resp:
            text = resp.read().decode("utf-8", errors="ignore")
    except Exception:
        with _motion_cache_lock:
            _motion_cache[aid] = {"t": time.time(), "deg": None, "kt": None, "cls": None}
        return None, None

    cls = _jtwc_heading_class(text)
    # Format: "MOVEMENT PAST SIX HOURS - 335 DEGREES AT 07 KTS"
    m = re.search(
        r"MOVEMENT\s+PAST\s+SIX\s+HOURS\s*-\s*(\d{1,3})\s*DEGREES?\s+AT\s+(\d{1,3})\s*KTS?",
        text, re.IGNORECASE,
    )
    if not m:
        with _motion_cache_lock:
            _motion_cache[aid] = {"t": time.time(), "deg": None, "kt": None, "cls": cls}
        return None, None
    try:
        deg = float(m.group(1))
        kt = float(m.group(2))
    except ValueError:
        return None, None
    with _motion_cache_lock:
        _motion_cache[aid] = {"t": time.time(), "deg": deg, "kt": kt, "cls": cls}
    return deg, kt


# JTWC warning headings ("1. TYPHOON 27W (KOGUMA) WARNING NR 025") mapped onto
# NHC's CurrentStorms.json codes, plus STY and TC, which NHC has no code for
# (JTWC heads North Indian / Southern Hemisphere warnings "TROPICAL CYCLONE").
_JTWC_HEADING_CLASSES = {
    "SUPER TYPHOON": "STY", "TYPHOON": "TY", "HURRICANE": "HU",
    "TROPICAL STORM": "TS", "TROPICAL DEPRESSION": "TD",
    "TROPICAL CYCLONE": "TC",
    "SUBTROPICAL STORM": "STS", "SUBTROPICAL DEPRESSION": "STD",
}
_JTWC_HEADING_RE = re.compile(
    r"(?:SUBJ/|^\s*1\.\s+)(" + "|".join(sorted(_JTWC_HEADING_CLASSES, key=len, reverse=True))
    + r")\s+\d{2}[A-Z]\b", re.MULTILINE)


def _jtwc_heading_class(text: str) -> Optional[str]:
    """The classification code in a JTWC warning's heading, or None."""
    m = _JTWC_HEADING_RE.search((text or "").upper())
    return _JTWC_HEADING_CLASSES[m.group(1)] if m else None


def _fetch_jtwc_warning_class(atcf_id: str) -> Optional[str]:
    """JTWC's classification of a WP/IO/SH storm, read from the same warning
    text _fetch_jtwc_motion fetches and caches (so it costs no extra request).
    None for invests (no warning) or when the warning is unreachable."""
    _fetch_jtwc_motion(atcf_id)
    with _motion_cache_lock:
        hit = _motion_cache.get((atcf_id or "").upper())
    return hit.get("cls") if hit else None


def _compute_motion_from_records(records: list) -> tuple[float | None, float | None]:
    """Records-based fallback for storms without a JTWC web.txt advisory
    (Atlantic, EPac, CPac NHC storms). Use the most recent two tau=0
    fixes ≥ 3 h apart and compute great-circle bearing + speed in kt.
    Returns (None, None) if there aren't enough fixes."""
    t0 = [r for r in records if r.get("tau") == 0]
    if len(t0) < 2:
        return None, None
    # Prefer fixes from the BEST/JTWC/CARQ track only (skip forecasts).
    track = [r for r in t0 if r.get("tech") in ("BEST", "JTWC", "CARQ", "OFCL")]
    if len(track) < 2:
        track = t0
    track = sorted(track, key=lambda r: r["datetime"])
    latest = track[-1]
    # Walk backwards looking for the most recent fix at least 3 h earlier.
    prior = None
    for r in reversed(track[:-1]):
        dt_h = (latest["datetime"] - r["datetime"]).total_seconds() / 3600.0
        if dt_h >= 3.0:
            prior = r
            break
    if not prior:
        return None, None

    # Haversine bearing + distance.
    lat1 = math.radians(prior["lat"])
    lat2 = math.radians(latest["lat"])
    dlon = math.radians(latest["lon"] - prior["lon"])
    # Bearing from prior → latest (compass heading, 0=N, 90=E).
    y = math.sin(dlon) * math.cos(lat2)
    x = (math.cos(lat1) * math.sin(lat2) -
         math.sin(lat1) * math.cos(lat2) * math.cos(dlon))
    bearing_rad = math.atan2(y, x)
    bearing_deg = (math.degrees(bearing_rad) + 360.0) % 360.0
    # Great-circle distance (nm).
    a = (math.sin((lat2 - lat1) / 2) ** 2 +
         math.cos(lat1) * math.cos(lat2) * math.sin(dlon / 2) ** 2)
    dist_nm = 2 * 3440.065 * math.asin(min(1.0, math.sqrt(a)))
    dt_h = (latest["datetime"] - prior["datetime"]).total_seconds() / 3600.0
    if dt_h <= 0:
        return None, None
    speed_kt = dist_nm / dt_h
    return round(bearing_deg), round(speed_kt)


# ---------------------------------------------------------------------------
# Helpers
# ---------------------------------------------------------------------------

def _classify_wind(vmax_kt: Optional[float]) -> str:
    """Classify wind speed to Saffir-Simpson category."""
    if vmax_kt is None:
        return "TD"
    for threshold, cat in _SS_THRESHOLDS:
        if vmax_kt >= threshold:
            return cat
    return "TD"


def _maybe_gunzip(raw: bytes) -> bytes:
    """Decompress `raw` if it is a gzip payload (magic bytes 1f 8b).

    NHC serves some ATCF decks as `.dat.gz` files — a gzip *payload*, not a
    transfer-encoding — so requests/urllib don't auto-decompress them. Detect
    by magic bytes rather than URL suffix so it works regardless of caller.
    """
    if raw[:2] == b"\x1f\x8b":
        import gzip as _gz
        try:
            return _gz.decompress(raw)
        except Exception:
            return raw
    return raw


def _http_get(url: str, timeout: int = 15) -> Optional[str]:
    """Fetch a URL and return text content, or None on failure.

    Transparently gunzips gzip-payload responses (e.g. NHC `*.dat.gz` decks).
    """
    try:
        if _requests:
            r = _requests.get(url, timeout=timeout)
            r.raise_for_status()
            return _maybe_gunzip(r.content).decode("utf-8", errors="replace")
        else:
            import urllib.request
            req = urllib.request.Request(url)
            with urllib.request.urlopen(req, timeout=timeout) as resp:
                return _maybe_gunzip(resp.read()).decode("utf-8", errors="replace")
    except Exception:
        return None


def _http_head(url: str, timeout: int = 5) -> bool:
    """Check if a URL exists (HTTP 200) via HEAD request."""
    try:
        if _requests:
            r = _requests.head(url, timeout=timeout, allow_redirects=True)
            return r.status_code == 200
        else:
            import urllib.request
            req = urllib.request.Request(url, method="HEAD")
            with urllib.request.urlopen(req, timeout=timeout) as resp:
                return resp.status == 200
    except Exception:
        return False


# ---------------------------------------------------------------------------
# ATCF A-deck / B-deck Parsing
# ---------------------------------------------------------------------------

def _list_nhc_active_storms() -> Optional[list]:
    """
    List currently active storms from NHC's ATCF B-deck directory.
    Returns list of ATCF IDs like ['al142024', 'ep102024'].

    Returns None (NOT []) when the directory listing fetch itself fails, so
    the caller can tell "NHC enumeration is down" (an upstream hiccup) apart
    from "NHC genuinely has no active storms" ([]). The poll uses this to
    decide whether an empty result should retain the last-known-good cache.
    """
    # The NHC btk directory has files like bal142024.dat for all active storms
    # Also check the aid_public directory index
    text = _http_get(NHC_ATCF_BASE + "/", timeout=10)
    if not text:
        return None   # listing fetch failed — signal upstream degradation

    # Parse filenames from directory listing
    # Format: a{basin}{number}{year}.dat  e.g., aal142024.dat
    pattern = re.compile(r'a([a-z]{2}\d{2}\d{4})\.dat', re.IGNORECASE)
    storm_ids = set()
    for m in pattern.finditer(text):
        storm_ids.add(m.group(1).lower())

    return sorted(storm_ids)


def _list_jtwc_active_storms() -> Optional[list]:
    """
    Discover active storms from JTWC B-deck directory listings.
    Returns list of tuples: (atcf_id, bdeck_url).

    Uses NOAA SSD (flat directory) as primary, UCAR as fallback.
    Skips EP/CP/AL storms (already covered by NHC).

    Returns None (NOT []) when NO source listing could be read at all (every
    directory fetch failed and the TCW fallback probe also found nothing), so
    the caller can distinguish "JTWC enumeration is down" from "JTWC genuinely
    has no active storms" ([]). A listing that reads fine but reports zero
    storms returns [].
    """
    year = _dt.now(timezone.utc).year
    listing_read_ok = False   # True once any source directory is fetched OK

    for source_name, base_url in JTWC_SOURCES:
        if source_name == "ucar":
            listing_url = f"{base_url}/{year}/"
        else:
            listing_url = f"{base_url}/"

        text = _http_get(listing_url, timeout=15)
        if not text:
            print(f"[IR Monitor] JTWC {source_name} listing failed, trying next source")
            continue
        listing_read_ok = True

        # Match B-deck files: b{basin}{number}{year}.dat
        # Basin codes: io, sh, wp, ep, cp (from tropycal pattern)
        pattern = re.compile(
            rf'b((?:io|sh|wp|ep|cp)\d{{2}}{year})\.dat',
            re.IGNORECASE,
        )

        storms = []
        seen = set()
        for m in pattern.finditer(text):
            storm_id = m.group(1).upper()
            basin_code = storm_id[:2]

            # Skip NHC basins
            if basin_code in _NHC_BASINS:
                continue

            if storm_id in seen:
                continue
            seen.add(storm_id)

            # UCAR organises files by year subdirectory; SSD is flat
            if source_name == "ucar":
                bdeck_url = f"{base_url}/{year}/b{storm_id.lower()}.dat"
            else:
                bdeck_url = f"{base_url}/b{storm_id.lower()}.dat"
            storms.append((storm_id, bdeck_url))

        # Southern Hemisphere ids carry the year their season ENDS (a season runs
        # July-June): from July on, the running SH season's storms are NEXT year's
        # numbers (Xavier, November 2026 = SH042027). Jan-Jun storms carry the
        # current year and are matched above. (2026-11-16: this block used to look
        # at the PREVIOUS year in Jan-Mar, which never holds a live storm, so every
        # Jul-Dec Southern storm was missing from the monitor.)
        if _dt.now(timezone.utc).month >= 7:
            next_year = year + 1
            if source_name == "ucar":
                next_text = _http_get(f"{base_url}/{next_year}/", timeout=10)
            else:
                next_text = text  # SSD flat listing already has all years

            if next_text:
                next_pattern = re.compile(
                    rf'b(sh\d{{2}}{next_year})\.dat',
                    re.IGNORECASE,
                )
                for m in next_pattern.finditer(next_text):
                    storm_id = m.group(1).upper()
                    if storm_id not in seen:
                        seen.add(storm_id)
                        if source_name == "ucar":
                            bdeck_url = f"{base_url}/{next_year}/b{storm_id.lower()}.dat"
                        else:
                            bdeck_url = f"{base_url}/b{storm_id.lower()}.dat"
                        storms.append((storm_id, bdeck_url))

        if storms:
            print(f"[IR Monitor] JTWC {source_name}: found {len(storms)} storms: "
                  f"{[s[0] for s in storms]}")
            return storms

        print(f"[IR Monitor] JTWC {source_name}: no active storms found")

    # ── Fallback: probe JTWC TCW files directly ──────────────────
    # When both b-deck directory listings are down, probe known TCW
    # URL patterns to discover active storms.  Parallelized to keep
    # total probe time under ~5 seconds.
    from concurrent.futures import ThreadPoolExecutor, as_completed

    print("[IR Monitor] JTWC b-deck sources unavailable, probing TCW files...")
    _now = _dt.now(timezone.utc)
    tcw_storms = []

    def _probe_tcw(basin, num):
        # SH ids carry the season's END year: next year's from July on
        yr = _now.year + (1 if basin == "sh" and _now.month >= 7 else 0)
        storm_id_lower = f"{basin}{num:02d}{str(yr)[-2:]}"
        tcw_url = f"{JTWC_TCW_BASE}/{storm_id_lower}.tcw"
        if _http_head(tcw_url, timeout=3):
            atcf_id = f"{basin.upper()}{num:02d}{yr}"
            return (atcf_id, None)
        return None

    with ThreadPoolExecutor(max_workers=15) as pool:
        futures = []
        for basin in ["wp", "io", "sh"]:
            for num in range(1, 31):
                futures.append(pool.submit(_probe_tcw, basin, num))
        for fut in as_completed(futures):
            result = fut.result()
            if result:
                tcw_storms.append(result)
                print(f"[IR Monitor] TCW probe: {result[0]} ACTIVE")

    if tcw_storms:
        print(f"[IR Monitor] TCW probe found {len(tcw_storms)} active storms: "
              f"{[s[0] for s in tcw_storms]}")
        return tcw_storms

    print("[IR Monitor] TCW probe: no active storms found")
    # Distinguish a genuine empty (some listing was read OK, just no storms)
    # from total enumeration failure (every directory fetch failed) so the
    # poll only retains the cache in the latter case.
    return [] if listing_read_ok else None


def _fetch_jtwc_bdeck(atcf_id: str, bdeck_url: Optional[str] = None) -> list:
    """
    Fetch and parse a JTWC B-deck file.
    If bdeck_url is provided, use it directly. Otherwise try each JTWC source.
    Returns list of parsed records sorted by datetime.
    """
    urls_to_try = []
    if bdeck_url:
        urls_to_try.append(bdeck_url)
    else:
        # Extract year from ATCF ID (last 4 chars)
        year_str = atcf_id[-4:]
        for source_name, base_url in JTWC_SOURCES:
            if source_name == "ucar":
                urls_to_try.append(f"{base_url}/{year_str}/b{atcf_id.lower()}.dat")
            else:
                urls_to_try.append(f"{base_url}/b{atcf_id.lower()}.dat")

    for url in urls_to_try:
        text = _http_get(url, timeout=15)
        if not text:
            continue

        records = []
        for line in text.strip().split("\n"):
            rec = _parse_adeck_line(line)  # same CSV format as A-deck
            if rec:
                records.append(rec)

        if records:
            records.sort(key=lambda r: r["datetime"])
            return records

    return []


def _fetch_jtwc_carq(atcf_id: str) -> list:
    """
    Fetch JTWC CARQ a-deck (operationally-analyzed fixes) from UCAR.
    These update faster than b-decks and provide fresher position/intensity.
    Returns list of parsed records sorted by datetime, or empty list.
    """
    year_str = atcf_id[-4:]
    url = f"{JTWC_CARQ_BASE}/{year_str}/a{atcf_id.lower()}.dat"
    text = _http_get(url, timeout=10)
    if not text:
        return []

    records = []
    for line in text.strip().split("\n"):
        rec = _parse_adeck_line(line)
        if rec:
            records.append(rec)

    if records:
        records.sort(key=lambda r: r["datetime"])
    return records


def _fetch_jtwc_tcw(atcf_id: str) -> tuple:
    """
    Fetch JTWC Tropical Cyclone Warning (TCW) and parse the T000 line.
    TCW is the most real-time JTWC source — updates within minutes of
    advisory issuance, while b-deck/CARQ can lag hours.

    URL pattern: {JTWC_TCW_BASE}/{basin}{num}{2-digit-year}.tcw
    Header line 3: YYYYMMDDHH {num}{basin} {name} {warn_num} ...
    T000 line:     T000 {lat3}{N/S} {lon4}{E/W} {vmax} [wind radii...]

    Returns (records, name) where records is a list with a single parsed
    record (ATCF-compatible dict) and name is the storm name, or ([], None).
    """
    # Map ATCF basin prefix to TCW filename prefix
    basin_prefix = atcf_id[:2].upper()  # e.g., "WP", "SH", "IO"
    storm_num = atcf_id[2:4]            # e.g., "04"
    year_4 = atcf_id[-4:]               # e.g., "2026"
    year_2 = year_4[-2:]                # e.g., "26"

    url = f"{JTWC_TCW_BASE}/{basin_prefix.lower()}{storm_num}{year_2}.tcw"
    text = _http_get(url, timeout=8)
    if not text:
        return [], None

    lines = text.strip().split("\n")
    if len(lines) < 4:
        return [], None

    try:
        # Line 3 (0-indexed line 2): "YYYYMMDDHH {storm_id} {name} ..."
        header = lines[2].split()
        if len(header) < 3:
            return [], None
        dt_str = header[0]  # e.g., "2026041018"
        dt = _dt.strptime(dt_str, "%Y%m%d%H").replace(tzinfo=timezone.utc)
        tcw_name = header[2].strip().title() if len(header) > 2 else None
        if tcw_name and tcw_name.upper() in ("", "UNNAMED", "NONAME"):
            tcw_name = None

        # The same warning's T012…T120 lines are JTWC's official forecast
        # (its a-deck isn't public). Cache them for /storm/{id}/metadata so
        # the poll's TCW read serves it without another fetch.
        _official_forecast_store(atcf_id, _parse_tcw_forecast(lines, dt))

        # Find T000 line (tau=0 current position)
        t000_line = None
        for line in lines:
            stripped = line.strip()
            if stripped.startswith("T000 "):
                t000_line = stripped
                break

        if not t000_line:
            return [], tcw_name

        parts = t000_line.split()
        # T000 {lat}{N/S} {lon}{E/W} {vmax} ...
        if len(parts) < 4:
            return [], tcw_name

        lat_str = parts[1]   # e.g., "080N" or "084S"
        lon_str = parts[2]   # e.g., "1510E" or "1543E"
        vmax = int(parts[3])

        # Parse lat: "080N" → 8.0, "084S" → -8.4
        lat_val = int(lat_str[:-1]) / 10.0
        if lat_str[-1] == "S":
            lat_val = -lat_val

        # Parse lon: "1510E" → 151.0, "0691E" → 69.1
        lon_val = int(lon_str[:-1]) / 10.0
        if lon_str[-1] == "W":
            lon_val = -lon_val

        # Build ATCF-compatible record dict
        # MSLP not in TCW T000 line — will be filled from b-deck/CARQ
        record = {
            "basin": basin_prefix,
            "storm_num": int(storm_num),
            "datetime": dt,
            "tech": "JTWC",
            "tau": 0,
            "lat": lat_val,
            "lon": lon_val,
            "vmax_kt": vmax,
            "mslp_hpa": None,
        }

        return [record], tcw_name

    except (ValueError, IndexError) as e:
        print(f"[IR Monitor] TCW parse error for {atcf_id}: {e}")
        return [], None


def _extract_storm_name(text: str) -> Optional[str]:
    """
    Try to extract the storm name from a B-deck file.
    ATCF B-deck extended format has the name in column 27 (0-indexed).
    Iterates in reverse to get the most recent (and usually proper) name.
    """
    lines = text.strip().split("\n")
    for line in reversed(lines):
        parts = [p.strip() for p in line.split(",")]
        if len(parts) > 27 and parts[27].strip():
            name = parts[27].strip().upper()
            if name and name not in ("", "UNNAMED", "NONAME"):
                return name.title()
    return None


# ATCF basin code → single-letter suffix used in NHC/JTWC nomenclature
# (e.g. EP → "E", so invest 90 in EPAC is "90E"). Mirrors the frontend
# _ATCF_BASIN_LETTER map in realtime_ir.js.
_ATCF_BASIN_LETTER = {
    "AL": "L", "EP": "E", "CP": "C",
    "WP": "W", "SH": "S",
}

# North Indian Ocean (IO) has two letters, set by where the system formed:
# "A" Arabian Sea, "B" Bay of Bengal (JTWC 91B, 02B, ...). A storm keeps its
# letter if it later crosses India, so it comes from the GENESIS longitude,
# split at India's southern tip. IO used to map to "A" for every storm, which
# labelled Bay of Bengal invests "91A" (2026-10-31).
_IO_AB_SPLIT_LON = 77.5


def _atcf_basin_letter(atcf_id: str, genesis_lon: Optional[float] = None) -> str:
    """Single-letter ATCF suffix; for IO from the genesis longitude ("" when
    unknown -- no letter rather than a wrong one)."""
    basin_code = (atcf_id or "").upper()[:2]
    if basin_code == "IO":
        if genesis_lon is None:
            return ""
        return "A" if (float(genesis_lon) % 360.0) < _IO_AB_SPLIT_LON else "B"
    return _ATCF_BASIN_LETTER.get(basin_code, "")


def _genesis_lon(records: list) -> Optional[float]:
    """Longitude of the first tau=0 fix of the storm's latest continuous
    segment (same >72 h / >8 deg reused-invest guard as get_storm_metadata),
    so a recycled invest number doesn't inherit an older system's sea."""
    pts = sorted(((r["datetime"], r["lat"], r["lon"]) for r in records
                  if r.get("tau") == 0 and r.get("lat") is not None
                  and r.get("lon") is not None), key=lambda x: x[0])
    if not pts:
        return None
    start = 0
    for i in range(1, len(pts)):
        if (pts[i][0] - pts[i - 1][0]) > timedelta(hours=72) or \
                _haversine_deg(pts[i - 1][1], pts[i - 1][2], pts[i][1], pts[i][2]) > 8.0:
            start = i
    return float(pts[start][2])


def _friendly_storm_name(atcf_id: str, raw_name: Optional[str] = None,
                         genesis_lon: Optional[float] = None) -> str:
    """Human-facing storm name following NHC/JTWC nomenclature.

    Mirrors the frontend `_genesisFormatStormLabel` so the global map and the
    satellite detail header read consistently:
      - invest (number 90-99) → "Invest 90E"
      - named system          → title-cased name ("Jangmi")
      - otherwise (no usable name) → the ATCF id, unchanged from prior behavior

    Scoped deliberately: only invests get a synthesized label. Non-invests with
    no name keep the ATCF id rather than being forced to "TD 0NE", so a named
    storm whose name hasn't propagated yet is never mislabeled as a depression.
    """
    aid = (atcf_id or "").upper()
    basin_code = aid[:2]
    num = aid[2:4]
    letter = _atcf_basin_letter(aid, genesis_lon)
    try:
        n = int(num)
    except ValueError:
        return (raw_name or "").strip() or aid
    if 90 <= n <= 99:
        return f"Invest {num}{letter}"
    name = (raw_name or "").strip()
    # Ignore a name that's just the ATCF id echoed back (no real name yet).
    if name and not re.fullmatch(r"[A-Z]{2}\d{2}\d{4}", name.upper()):
        return name.title()
    return aid


def _parse_adeck_line(line: str) -> Optional[dict]:
    """
    Parse a single A-deck CSV line.
    Returns dict with fields or None if unparseable.

    A-deck format (comma-separated):
    basin, cy, YYYYMMDDHH, technum, tech, tau, lat, lon, vmax, mslp, ty, ...
    (ty = ATCF development level: TD, TS, HU, SD, SS, EX, LO, DB, ...)
    """
    parts = [p.strip() for p in line.split(",")]
    if len(parts) < 12:
        return None

    try:
        basin = parts[0].strip()
        storm_num = parts[1].strip()
        dt_str = parts[2].strip()
        tech = parts[4].strip()
        tau = int(parts[5].strip()) if parts[5].strip() else 0

        # Parse lat: e.g., "221N" → 22.1
        lat_str = parts[6].strip()
        lat_val = float(lat_str[:-1]) / 10.0
        if lat_str.endswith("S"):
            lat_val = -lat_val

        # Parse lon: e.g., "864W" → -86.4
        lon_str = parts[7].strip()
        lon_val = float(lon_str[:-1]) / 10.0
        if lon_str.endswith("W"):
            lon_val = -lon_val

        vmax = int(parts[8].strip()) if parts[8].strip() else None
        mslp = int(parts[9].strip()) if parts[9].strip() else None

        # Parse datetime
        dt = _dt.strptime(dt_str, "%Y%m%d%H").replace(tzinfo=timezone.utc)

        return {
            "basin": basin,
            "storm_num": storm_num,
            "datetime": dt,
            "tech": tech,
            "tau": tau,
            "lat": lat_val,
            "lon": lon_val,
            "vmax_kt": vmax,
            "mslp_hpa": mslp,
            "ty": parts[10].strip().upper(),
        }
    except (ValueError, IndexError):
        return None


def _fetch_adeck(atcf_id: str, techs: Optional[tuple] = None) -> list:
    """
    Fetch and parse the A-deck file for a given ATCF ID.
    Returns list of parsed records sorted by datetime.

    `techs` (e.g. ("OFCL",)) keeps only those techniques, skipping the
    parse of every other line — an NHC a-deck is ~2-3 MB of model aids.
    """
    # Try aid_public first (operational forecasts). NHC serves some decks
    # gzip-compressed (e.g. invests like aep90….dat.gz), so fall back to the
    # .gz name on miss — _http_get transparently decompresses gzip payloads.
    text = _http_get(f"{NHC_ATCF_BASE}/a{atcf_id}.dat")
    if not text:
        text = _http_get(f"{NHC_ATCF_BASE}/a{atcf_id}.dat.gz")
    if not text:
        return []

    records = []
    for line in text.strip().split("\n"):
        if techs:
            cols = line.split(",", 5)
            if len(cols) < 6 or cols[4].strip() not in techs:
                continue
        rec = _parse_adeck_line(line)
        if rec:
            records.append(rec)

    records.sort(key=lambda r: r["datetime"])
    return records


_CURRENT_STORMS_CACHE: dict = {"t": 0.0, "names": {}, "classes": {}, "ids": set()}
_CURRENT_STORMS_TTL = 300   # 5 min — matches the active-storms poll cadence


def _refresh_nhc_current_storms() -> dict:
    """NHC's CurrentStorms.json, parsed into the shared cache dict:
    "names" {ATCF_ID_UPPER: official_name} and "classes" {ATCF_ID_UPPER: code}.

    This is the real-time, authoritative naming source: a system shows its
    official name here the moment NHC names it, whereas the B-deck/TCVITALS
    name field can lag a full advisory cycle. The classification code is NHC's
    own (NHC_Tropical_Cyclone_Status_JSON_File_Reference.pdf): TD, STD, TS, STS,
    HU, PTC (post-tropical cyclone / remnants), PC (potential tropical
    cyclone) and TY (unused). Cached for `_CURRENT_STORMS_TTL` so we hit the
    endpoint at most once per poll cycle. Best-effort: any failure leaves the
    last-known maps in place and callers fall back (B-deck name, no class).
    """
    now = time.time()
    if now - _CURRENT_STORMS_CACHE["t"] < _CURRENT_STORMS_TTL:
        return _CURRENT_STORMS_CACHE
    text = _http_get(NHC_CURRENT_STORMS_URL, timeout=10)
    if not text:
        return _CURRENT_STORMS_CACHE   # keep stale-but-good on a miss
    try:
        data = json.loads(text)
        names, classes, ids = {}, {}, set()
        for s in data.get("activeStorms", []):
            sid = str(s.get("id", "")).upper()
            if not sid:
                continue
            ids.add(sid)
            nm = (s.get("name") or "").strip()
            # Ignore the pre-name placeholder ("One"/an ATCF echo); only adopt a
            # real proper name so a depression isn't pinned to its number here.
            if nm and not re.fullmatch(r"[A-Z]{2}\d{2}\d{4}", nm.upper()):
                names[sid] = nm
            cls = str(s.get("classification") or "").strip().upper()
            if cls:
                classes[sid] = cls
        _CURRENT_STORMS_CACHE["t"] = now
        _CURRENT_STORMS_CACHE["names"] = names
        _CURRENT_STORMS_CACHE["classes"] = classes
        _CURRENT_STORMS_CACHE["ids"] = ids
    except (ValueError, TypeError, AttributeError):
        pass
    return _CURRENT_STORMS_CACHE


def _fetch_nhc_current_storm_names() -> dict:
    """{ATCF_ID_UPPER: official_name} from NHC's CurrentStorms.json."""
    return _refresh_nhc_current_storms()["names"]


# ATCF development levels (the deck "ty" column). NHC drops a storm from
# CurrentStorms.json with its last advisory, but it stays in this feed until its
# last fix is 24 h old; its deck then marks it EX/LO/DB/... after earlier
# tropical fixes, i.e. the post-tropical cyclone or remnants NHC last advised on.
_DECK_TC_LEVELS = frozenset({"TD", "TS", "HU", "TY", "ST", "TC", "SD", "SS"})
_DECK_POST_TC_LEVELS = frozenset({"EX", "PT", "LO", "DB", "WV"})


# A numbered NHC system can reach the A-deck an hour or two before its first
# advisory puts it in CurrentStorms.json, so an unlisted storm is only dropped
# once its deck says post-tropical/remnant or its last fix is this old.
_NHC_DELISTED_GRACE = timedelta(hours=6)


def _nhc_delisted(atcf_id: str, latest: dict, age: timedelta) -> bool:
    """True when NHC has stopped advising on this storm: a fresh read of
    CurrentStorms.json no longer lists it (final advisory issued) and it isn't
    a pre-advisory newcomer. Invests are never listed there, so they're exempt;
    if the JSON can't be read we fall back to the 24 h last-fix rule."""
    aid = (atcf_id or "").upper()
    if _is_invest(aid):
        return False
    cur = _refresh_nhc_current_storms()
    if time.time() - cur["t"] > 2 * _CURRENT_STORMS_TTL or aid in cur["ids"]:
        return False
    return ((latest.get("ty") or "") in _DECK_POST_TC_LEVELS
            or age > _NHC_DELISTED_GRACE)


def _nhc_classification(atcf_id: str, records: list, latest: dict) -> Optional[str]:
    """NHC's classification for an AL/EP/CP storm: the CurrentStorms.json code
    while NHC advises on it; afterwards "PTC" if its deck shows it went
    post-tropical (so it doesn't revert to a wind-based "TD"); else None. A
    numbered system that was never tropical (a potential TC that didn't
    develop) is not inferred post-tropical."""
    aid = (atcf_id or "").upper()
    cls = _refresh_nhc_current_storms()["classes"].get(aid)
    if cls:
        return cls
    if _is_invest(aid) or (latest.get("ty") or "") not in _DECK_POST_TC_LEVELS:
        return None
    if any(r.get("tau") == 0 and r.get("ty") in _DECK_TC_LEVELS for r in records):
        return "PTC"
    return None


def _fetch_nhc_storm_name(atcf_id: str) -> Optional[str]:
    """
    Resolve the human-facing storm name for an NHC (AL/EP/CP) storm.

    Prefer NHC's real-time CurrentStorms.json (carries the official name as soon
    as the system is named); fall back to the btk B-deck name field. The
    aid_public A-deck the NHC branch polls leaves the name field (col 27) blank,
    and the B-deck name can lag a cycle behind the public naming, so a freshly
    named storm (e.g. AL01 "Arthur") would otherwise read as "One" or its ATCF
    id everywhere downstream — including recon attribution, which then drops a
    correctly-named aircraft as a "different system." Returns None only when
    BOTH sources are unusable (caller then keeps prior ATCF-id behavior).
    """
    live = _fetch_nhc_current_storm_names().get((atcf_id or "").upper())
    if live:
        return live
    text = _http_get(f"{NHC_BDECK_BASE}/b{atcf_id}.dat", timeout=10)
    if not text:
        text = _http_get(f"{NHC_BDECK_BASE}/b{atcf_id}.dat.gz", timeout=10)
    if not text:
        return None
    return _extract_storm_name(text)


def _fetch_bdeck(atcf_id: str) -> list:
    """
    Fetch and parse the B-deck (best track) file.
    Tries NHC first, then JTWC sources.
    For JTWC storms, also merges CARQ a-deck records for fresher fixes.
    Returns list of parsed records sorted by datetime.
    """
    # Try NHC B-deck (.dat, falling back to gzip-compressed .dat.gz)
    text = _http_get(f"{NHC_BDECK_BASE}/b{atcf_id}.dat")
    if not text:
        text = _http_get(f"{NHC_BDECK_BASE}/b{atcf_id}.dat.gz")
    if text:
        records = []
        for line in text.strip().split("\n"):
            rec = _parse_adeck_line(line)
            if rec:
                records.append(rec)
        if records:
            records.sort(key=lambda r: r["datetime"])
            return records

    # Fall back to JTWC B-deck + CARQ supplement
    bdeck_records = _fetch_jtwc_bdeck(atcf_id)
    carq_records = _fetch_jtwc_carq(atcf_id)
    if not carq_records:
        return bdeck_records

    # Merge and deduplicate
    seen_keys = set()
    merged = []
    for rec in bdeck_records + carq_records:
        key = (rec["datetime"], rec["tau"], rec["tech"])
        if key not in seen_keys:
            seen_keys.add(key)
            merged.append(rec)
    merged.sort(key=lambda r: r["datetime"])
    return merged


def _get_latest_position(records: list) -> Optional[dict]:
    """
    From A-deck/B-deck/TCW records, get the most recent tau=0 fix.
    Among records at the same datetime, prefer CARQ > JTWC > OFCL > BEST.
    If multiple datetimes exist, always pick the most recent one regardless
    of technique (e.g., JTWC at 18Z beats CARQ at 12Z).
    """
    # Filter to tau=0 (current position, not forecasts)
    t0_records = [r for r in records if r["tau"] == 0]
    if not t0_records:
        return None

    # Find the most recent datetime across all techniques
    latest_dt = max(r["datetime"] for r in t0_records)

    # Among records at the latest datetime, prefer by technique priority
    latest_records = [r for r in t0_records if r["datetime"] == latest_dt]
    for preferred_tech in ["CARQ", "JTWC", "OFCL", "BEST"]:
        for r in latest_records:
            if r["tech"] == preferred_tech:
                return r

    # Fallback: any record at the latest datetime
    return latest_records[-1]


# ---------------------------------------------------------------------------
# Official forecast track (NHC OFCL / JTWC) for /storm/{id}/metadata
# ---------------------------------------------------------------------------
# OFCL forecasts live only in the a-deck and JTWC's only in its warning (TCW),
# so a metadata request answered from the b-deck has none of its own. The
# active-storm poll already reads both every cycle and stores the latest
# forecast here; a metadata request on an instance that didn't poll (it
# adopted the shared GCS result) does one cached, single-flight fetch per
# storm per TTL. Entries: ATCF_ID_UPPER -> {"t", "init", "track"}.
_OFFICIAL_FCST_CACHE: dict = {}
_OFFICIAL_FCST_TTL = _STORM_CACHE_TTL     # the poll refreshes it this often
_OFFICIAL_FCST_MISS_TTL = 120             # failed / no-forecast lookups
_official_fcst_lock = threading.Lock()
_official_fcst_key_locks: dict = {}


def _official_forecast_tech(atcf_id: str) -> str:
    """'OFCL' for NHC/CPHC basins (AL/EP/CP), else 'JTWC'."""
    return "OFCL" if (atcf_id or "")[:2].upper() in _NHC_BASINS else "JTWC"


def _official_forecast_from_records(records: list, tech: str) -> dict:
    """Latest-cycle `tech` forecast as {"init": datetime|None, "track": [
    {tau_h, lat, lon, vmax_kt}, ...]} sorted by tau. One point per tau (the
    deck repeats each tau once per 34/50/64-kt radii row)."""
    fc = [r for r in (records or [])
          if r.get("tech") == tech and (r.get("tau") or 0) > 0]
    if not fc:
        return {"init": None, "track": []}
    init = max(r["datetime"] for r in fc)
    by_tau: dict = {}
    for r in fc:
        if r["datetime"] == init:
            by_tau.setdefault(r["tau"], r)
    return {"init": init, "track": [
        {"tau_h": tau, "lat": r["lat"], "lon": r["lon"],
         "vmax_kt": r["vmax_kt"]}
        for tau, r in sorted(by_tau.items())]}


_TCW_FCST_RE = re.compile(
    r"^T(\d{3})\s+(\d{2,3})([NS])\s+(\d{3,4})([EW])\s+(\d{1,3})\b")


def _parse_tcw_forecast(lines: list, init_dt) -> dict:
    """JTWC warning (TCW) T012…T120 lines → the same shape as
    `_official_forecast_from_records`. Never raises."""
    track = []
    try:
        for line in lines:
            m = _TCW_FCST_RE.match(line.strip())
            if not m or int(m.group(1)) == 0:
                continue
            lat = int(m.group(2)) / 10.0 * (-1 if m.group(3) == "S" else 1)
            lon = int(m.group(4)) / 10.0 * (-1 if m.group(5) == "W" else 1)
            track.append({"tau_h": int(m.group(1)), "lat": lat, "lon": lon,
                          "vmax_kt": int(m.group(6))})
    except (ValueError, TypeError, AttributeError):
        track = []
    track.sort(key=lambda p: p["tau_h"])
    return {"init": init_dt if track else None, "track": track}


def _official_forecast_store(atcf_id: str, fc: dict) -> None:
    with _official_fcst_lock:
        _OFFICIAL_FCST_CACHE[(atcf_id or "").upper()] = {
            "t": time.time(), "init": fc.get("init"),
            "track": fc.get("track") or []}


def _official_forecast_cached(aid: str) -> Optional[dict]:
    with _official_fcst_lock:
        ent = _OFFICIAL_FCST_CACHE.get(aid)
    if ent is None:
        return None
    ttl = _OFFICIAL_FCST_TTL if ent["track"] else _OFFICIAL_FCST_MISS_TTL
    return ent if time.time() - ent["t"] < ttl else None


def _get_official_forecast(atcf_id: str, records: Optional[list] = None) -> dict:
    """Latest official forecast for a storm: from `records` when they carry
    it (an a-deck), else the poll-fed cache, else one fetch through the
    existing helpers (a-deck OFCL-only parse, or the JTWC TCW). Any failure
    degrades to an empty track."""
    aid = (atcf_id or "").upper()
    tech = _official_forecast_tech(aid)
    fc = _official_forecast_from_records(records, tech)
    if fc["track"]:
        return fc
    ent = _official_forecast_cached(aid)
    if ent is not None:
        return ent
    with _official_fcst_lock:
        key_lock = _official_fcst_key_locks.setdefault(aid, threading.Lock())
    with key_lock:
        ent = _official_forecast_cached(aid)   # filled while we waited?
        if ent is not None:
            return ent
        started = time.time()
        try:
            if tech == "OFCL":
                _official_forecast_store(aid, _official_forecast_from_records(
                    _fetch_adeck(aid.lower(), techs=("OFCL",)), "OFCL"))
            else:
                _fetch_jtwc_tcw(aid.lower())   # stores on a successful read
        except Exception as e:
            print(f"[IR Monitor] official forecast fetch failed for {aid}: {e}")
        with _official_fcst_lock:
            ent = _OFFICIAL_FCST_CACHE.get(aid)
            if ent is None or ent["t"] < started:
                ent = {"t": time.time(), "init": None, "track": []}
                _OFFICIAL_FCST_CACHE[aid] = ent   # negative-cache the miss
        return ent


# ---------------------------------------------------------------------------
# Active-recon detection
# ---------------------------------------------------------------------------
# A storm "has recon" if a Vortex Data Message was issued for it recently.
# We list the NHC recon archive's REPNT2 (Atlantic) + REPPN2 (E/C Pacific)
# directories for the current year, parse the handful of files from the last
# few hours, and collect their ATCF IDs. The result is cached so the
# active-storms poll (and per-storm metadata) only pays the network cost once
# per refresh window.
_recent_recon_atcf: set = set()
_recent_recon_ts: float = 0.0
_recon_lock = threading.Lock()
_RECON_CACHE_TTL = 900       # refresh the recon set at most every 15 min
_RECON_LOOKBACK_HOURS = 18   # a storm with a VDM this recent is "in recon"

# HDOB-based detection: a storm is "in recon" the moment flight-level obs (HDOB)
# appear for it — not only after the first VDM fix. We scan the HDOB collective
# dirs for recent bulletins and record their storm NAMES + a few ob POSITIONS; a
# storm matches by name or spatial proximity. This is what lets a user start
# tracking a flight as soon as HDOBs post, before any fix is issued.
_recent_hdob_labels: set = set()  # system labels from the bulletin headers
_recent_hdob_atcf: set = set()    # ATCF ids decoded from the HDOB mission-ID field
_recent_hdob_points: list = []    # [(lat, lon), ...] sampled from recent bulletins
_RECON_HDOB_LOOKBACK_HOURS = 4   # an HDOB this recent ⇒ a plane is up now
_RECON_HDOB_MAXFILES = 14        # cap fetches per basin per refresh (cost guard)
_HDOB_MATCH_DEG = 1.5            # storm within this (true distance) of a recent HDOB ob
                                # ⇒ in recon. Tight: only a near-center penetration flags
                                # the badge by position; the name match handles the rest,
                                # so a research flight passing ~2° away won't trip it.


def _refresh_recent_recon() -> set:
    """Return the set of ATCF IDs (upper-case) with a VDM in the last
    _RECON_LOOKBACK_HOURS. Cached; falls back to the stale set on error."""
    global _recent_recon_atcf, _recent_recon_ts
    now = time.time()
    with _recon_lock:
        if _recent_recon_atcf and (now - _recent_recon_ts) < _RECON_CACHE_TTL:
            return set(_recent_recon_atcf)
        # Avoid a thundering herd: bump the timestamp before doing I/O so
        # concurrent callers within the window reuse the (stale) set.
        stale = set(_recent_recon_atcf)
        if (now - _recent_recon_ts) < _RECON_CACHE_TTL:
            return stale

    found: set = set()
    try:
        from global_archive_api import NHC_RECON_BASE, _parse_vdm_text
        from tc_radar_api import _hrd_fetch_text, _hrd_parse_directory

        year = _dt.now(timezone.utc).year
        cutoff = _dt.now(timezone.utc) - timedelta(hours=_RECON_LOOKBACK_HOURS)
        for prefix in ("REPNT2", "REPPN2"):
            url = f"{NHC_RECON_BASE}/{year}/{prefix}/"
            try:
                entries = _hrd_parse_directory(url)
            except Exception:
                continue
            recent = []
            for entry in entries:
                if not entry.lower().endswith(".txt"):
                    continue
                dm = re.search(r"(\d{12})\.txt$", entry)
                if not dm:
                    continue
                try:
                    fdt = _dt.strptime(dm.group(1), "%Y%m%d%H%M").replace(
                        tzinfo=timezone.utc)
                except ValueError:
                    continue
                if fdt >= cutoff:
                    recent.append(entry)
            for fname in recent:
                try:
                    text = _hrd_fetch_text(url + fname, timeout=10)
                    vdm = _parse_vdm_text(text, year)
                    if vdm and vdm.get("atcf_id"):
                        found.add(vdm["atcf_id"].upper())
                except Exception:
                    continue
    except Exception as e:
        logger.warning(f"recent-recon refresh failed: {e}")
        with _recon_lock:
            return set(_recent_recon_atcf)

    # Refresh the HDOB signals on the same cadence (only does I/O when planes
    # are up — an empty lookback window means zero fetches).
    _scan_recent_hdob()

    with _recon_lock:
        _recent_recon_atcf = found
        _recent_recon_ts = time.time()
        return set(found)


def _scan_recent_hdob() -> None:
    """Populate _recent_hdob_labels / _recent_hdob_atcf / _recent_hdob_points from
    the most recent HDOB bulletins in the lookback window. Cheap: capped file
    count, and zero fetches when no flight is airborne. Keeps prior state on
    error."""
    labels: set = set()
    atcfs: set = set()
    points: list = []
    try:
        from global_archive_api import NHC_RECON_BASE
        from tc_radar_api import _hrd_fetch_text, _hrd_parse_directory
        from recon_api import _parse_hdob_bulletin

        year = _dt.now(timezone.utc).year
        cutoff = _dt.now(timezone.utc) - timedelta(hours=_RECON_HDOB_LOOKBACK_HOURS)
        for prefix in ("AHONT1", "AHOPN1"):
            url = f"{NHC_RECON_BASE}/{year}/{prefix}/"
            try:
                entries = _hrd_parse_directory(url)
            except Exception:
                continue
            recent = []
            for entry in entries:
                if not entry.lower().endswith(".txt"):
                    continue
                dm = re.search(r"(\d{12})\.txt$", entry)
                if not dm:
                    continue
                try:
                    fdt = _dt.strptime(dm.group(1), "%Y%m%d%H%M").replace(tzinfo=timezone.utc)
                except ValueError:
                    continue
                if fdt >= cutoff:
                    recent.append((fdt, entry))
            recent.sort(reverse=True)  # newest first
            for fdt, fname in recent[:_RECON_HDOB_MAXFILES]:
                try:
                    text = _hrd_fetch_text(url + fname, timeout=10)
                    if not text:
                        continue
                    parsed = _parse_hdob_bulletin(text, fdt)
                    if not parsed:
                        continue
                    if parsed.get("storm"):
                        labels.add(parsed["storm"])
                    if parsed.get("atcf"):
                        atcfs.add(parsed["atcf"].upper())
                    if parsed.get("obs"):
                        o = parsed["obs"][-1]  # one sample position per bulletin
                        points.append((o["lat"], o["lon"]))
                except Exception:
                    continue
    except Exception as e:
        logger.warning(f"recent-HDOB scan failed: {e}")
        return  # keep prior state

    global _recent_hdob_labels, _recent_hdob_atcf, _recent_hdob_points
    _recent_hdob_labels = labels
    _recent_hdob_atcf = atcfs
    _recent_hdob_points = points


def _has_active_recon(atcf_id: str, name: str = None,
                      lat: float = None, lon: float = None) -> bool:
    """True if this storm is in active recon — either a recent VDM fix, OR
    recent HDOB flight-level obs matched by mission id, label or position. The
    HDOB path lets tracking start as soon as obs appear, before the first fix."""
    if not atcf_id:
        return False
    try:
        vdm_set = _refresh_recent_recon()  # also refreshes the HDOB signals
    except Exception:
        return False
    if atcf_id.upper() in vdm_set:
        return True
    # The mission-ID field names the storm the sortie was filed for — it flags a
    # ferry leg still hours from the center, which neither the label nor the
    # position gate below can do.
    if atcf_id.upper() in _recent_hdob_atcf:
        return True
    # Label match uses recon_api's ATCF-invariant rule, the SAME one the recon
    # blob attributes tracks with. A verbatim name comparison lived here instead
    # and silently disagreed: USAF files "PTC01-C" for the storm NHC lists as
    # "One-C", so an airborne mission never lit the badge.
    if _recent_hdob_labels:
        try:
            from recon_api import _label_matches_storm
            for lbl in _recent_hdob_labels:
                if _label_matches_storm(lbl, atcf_id, name or ""):
                    return True
        except Exception:
            pass
    if lat is not None and lon is not None:
        import math
        for (plat, plon) in _recent_hdob_points:
            dlat = plat - lat
            dlon = (plon - lon) * math.cos(math.radians((plat + lat) / 2.0))
            if math.sqrt(dlat * dlat + dlon * dlon) <= _HDOB_MATCH_DEG:
                return True
    return False


def _build_storm_entry(atcf_id: str, records: list,
                       name: Optional[str] = None,
                       source: str = "NHC") -> Optional[dict]:
    """
    Build a storm entry dict from A-deck or B-deck records.
    Returns None if no valid position found.
    """
    latest = _get_latest_position(records)
    if not latest:
        return None

    basin_code = latest["basin"]
    basin = _BASIN_MAP.get(basin_code, basin_code)

    vmax = latest["vmax_kt"]
    cat = _classify_wind(vmax)
    # The agency's own classification, which wind alone can't give (a
    # post-tropical 25-kt storm is not a TD). `category` stays wind-based.
    id_basin = atcf_id.upper()[:2]
    if id_basin in _NHC_BASINS:
        classification = _nhc_classification(atcf_id, records, latest)
    elif id_basin in _JTWC_BASINS:
        classification = _fetch_jtwc_warning_class(atcf_id)
    else:
        classification = None

    # Friendly nomenclature: invests → "Invest 90E", named → title-cased,
    # else the ATCF ID. Mirrors the frontend label logic.
    genesis_lon = _genesis_lon(records)
    display_name = _friendly_storm_name(atcf_id, name, genesis_lon)

    # Motion: prefer the JTWC advisory's official "MOVEMENT PAST SIX
    # HOURS" line for WP/IO/SH storms (it's what shows on the warning
    # graphic). Fall back to a haversine bearing+speed computed from
    # the two most recent tau=0 fixes for NHC storms (AL/EP/CP) and
    # for any case where the JTWC web.txt is unreachable.
    motion_deg: Optional[float] = None
    motion_kt: Optional[float] = None
    if basin_code in _JTWC_BASINS:
        motion_deg, motion_kt = _fetch_jtwc_motion(atcf_id)
    if motion_deg is None or motion_kt is None:
        rd, rk = _compute_motion_from_records(records)
        if motion_deg is None:
            motion_deg = rd
        if motion_kt is None:
            motion_kt = rk

    entry = {
        "atcf_id": atcf_id.upper(),
        "name": display_name,
        "atcf_letter": _atcf_basin_letter(atcf_id, genesis_lon),   # IO: A/B by genesis sea
        "basin": basin,
        "lat": latest["lat"],
        "lon": latest["lon"],
        "vmax_kt": vmax,
        "mslp_hpa": latest["mslp_hpa"],
        "category": cat,
        "classification": classification,
        "motion_deg": motion_deg,
        "motion_kt": motion_kt,
        "last_fix_utc": latest["datetime"].strftime("%Y-%m-%dT%H:%M:%SZ"),
        "satellite": satellite_name_from_bucket(
            select_goes_sat(latest["lon"], latest["datetime"])[0]
        ),
        "source": source,
        "has_recon": _has_active_recon(atcf_id, name=display_name,
                                       lat=latest["lat"], lon=latest["lon"]),
    }

    # NHC invests (AL/EP/CP, number 90-99) carry a Tropical Weather Outlook
    # formation chance — attach the nearest GTWO area's 2-/7-day odds.
    if basin_code in _NHC_BASINS and _is_invest(atcf_id):
        formation = _formation_for_invest(latest["lat"], latest["lon"])
        if formation:
            entry["formation"] = formation

    return entry


def _is_invest(atcf_id: str) -> bool:
    """True if the ATCF ID is an invest (storm number 90-99)."""
    try:
        num = int(atcf_id[2:4])
        return 90 <= num <= 99
    except (IndexError, ValueError):
        return False


def _haversine_deg(lat1: float, lon1: float, lat2: float, lon2: float) -> float:
    """Approximate great-circle distance in degrees (good enough for filtering)."""
    dlat = lat2 - lat1
    dlon = lon2 - lon1
    # Simple Euclidean in lat/lon space with cos(lat) correction
    cos_lat = math.cos(math.radians((lat1 + lat2) / 2.0))
    return math.sqrt(dlat * dlat + (dlon * cos_lat) ** 2)


# NHC Graphical Tropical Weather Outlook — "current location" points, each a
# disturbance area's centroid carrying 2-day / 7-day formation odds. Served as
# GeoJSON from the NHC ArcGIS service.
_GTWO_URL = (
    "https://mapservices.weather.noaa.gov/tropical/rest/services/tropical/"
    "NHC_tropical_weather_summary/MapServer/2/query"
    "?where=1%3D1&outFields=*&f=geojson"
)
_GTWO_TTL = 1800  # 30 min — the TWO refreshes a few times a day
_gtwo_cache: dict = {"t": 0.0, "points": []}
_gtwo_lock = threading.Lock()


def _get_gtwo_points() -> list:
    """Fetch (cached) the GTWO disturbance-area points with formation odds.
    Returns [{lat, lon, prob2day, prob7day, risk2day, risk7day}, ...]."""
    now = time.time()
    with _gtwo_lock:
        if _gtwo_cache["points"] and (now - _gtwo_cache["t"]) < _GTWO_TTL:
            return _gtwo_cache["points"]

    text = _http_get(_GTWO_URL, timeout=12)
    pts = []
    if text:
        try:
            data = json.loads(text)
            for feat in data.get("features", []):
                geom = feat.get("geometry") or {}
                coords = geom.get("coordinates") or []
                props = feat.get("properties") or {}
                if len(coords) >= 2:
                    pts.append({
                        "lat": coords[1],
                        "lon": coords[0],
                        "prob2day": props.get("prob2day"),
                        "prob7day": props.get("prob7day"),
                        "risk2day": props.get("risk2day"),
                        "risk7day": props.get("risk7day"),
                    })
        except Exception:
            pass

    with _gtwo_lock:
        if pts:
            _gtwo_cache["points"] = pts
            _gtwo_cache["t"] = now
        elif _gtwo_cache["points"]:
            # Keep last good points through a transient fetch failure.
            pts = _gtwo_cache["points"]
    return pts


def _formation_for_invest(lat: float, lon: float, max_deg: float = 5.0):
    """Formation odds of the GTWO area nearest (lat, lon) within max_deg."""
    best = None
    best_d = max_deg
    for p in _get_gtwo_points():
        try:
            d = _haversine_deg(lat, lon, p["lat"], p["lon"])
        except (TypeError, ValueError):
            continue
        if d <= best_d:
            best_d = d
            best = p
    if not best:
        return None
    return {
        "prob2day": best.get("prob2day"),
        "prob7day": best.get("prob7day"),
        "risk2day": best.get("risk2day"),
        "risk7day": best.get("risk7day"),
    }


def _get_track_for_interp(atcf_id: str) -> list:
    """
    Return best-track positions as [(datetime, lat, lon), ...] sorted
    chronologically.  Cached for _TRACK_INTERP_TTL seconds.
    """
    key = atcf_id.upper()
    cached = _track_interp_cache.get(key)
    if cached and (time.time() - cached["ts"]) < _TRACK_INTERP_TTL:
        return cached["records"]

    records = _fetch_bdeck(atcf_id.lower())
    if not records:
        records = _fetch_adeck(atcf_id.lower())
    if not records:
        return []

    # Filter tau=0 (best-track analysis), deduplicate by hour
    t0 = [r for r in records if r["tau"] == 0]
    if not t0:
        t0 = [r for r in records if r["tech"] == "CARQ"]
    seen: dict = {}
    for r in t0:
        seen[r["datetime"].strftime("%Y%m%d%H")] = r

    pts = []
    for k in sorted(seen.keys()):
        r = seen[k]
        pts.append((r["datetime"], r["lat"], r["lon"]))

    # Segment-detection guard (reused invest numbers) — same as get_storm_metadata
    if len(pts) >= 2:
        _GAP_H, _MAX_JUMP = 72, 8.0
        last_seg = 0
        for i in range(1, len(pts)):
            gap = (pts[i][0] - pts[i - 1][0]) > timedelta(hours=_GAP_H)
            jump = _haversine_deg(pts[i - 1][1], pts[i - 1][2],
                                  pts[i][1], pts[i][2]) > _MAX_JUMP
            if gap or jump:
                last_seg = i
        if last_seg > 0:
            pts = pts[last_seg:]

    _track_interp_cache[key] = {"records": pts, "ts": time.time()}
    return pts


def _interpolate_track_position(records: list, target_dt) -> tuple | None:
    """
    Linearly interpolate (or extrapolate) best-track (lat, lon) at *target_dt*.
    Returns (lat, lon) or None if records is empty.
    Uses linear extrapolation from the last two points for times beyond
    the track range (handles B-deck lag where the latest fix may be
    6-12 hours behind real-time).
    """
    if not records:
        return None
    if len(records) == 1:
        return (records[0][1], records[0][2])

    t_arr = np.array([r[0].timestamp() for r in records])
    lat_arr = np.array([r[1] for r in records])
    # Dateline-safe (2026-10-05, EP152026 Nolo): unwrap so a track crossing
    # 180 interpolates/extrapolates the short way; re-wrapped on return.
    lon_arr = np.degrees(np.unwrap(np.radians(np.array([r[2] for r in records], dtype=float))))

    t_q = target_dt.timestamp()

    if t_q <= t_arr[-1] and t_q >= t_arr[0]:
        # Within range — standard interpolation
        lat_q = float(np.interp(t_q, t_arr, lat_arr))
        lon_q = float(np.interp(t_q, t_arr, lon_arr))
    elif t_q > t_arr[-1] and len(t_arr) >= 2:
        # Beyond latest fix — extrapolate from last two points
        dt = t_arr[-1] - t_arr[-2]
        if dt > 0:
            frac = (t_q - t_arr[-2]) / dt
            lat_q = float(lat_arr[-2] + frac * (lat_arr[-1] - lat_arr[-2]))
            lon_q = float(lon_arr[-2] + frac * (lon_arr[-1] - lon_arr[-2]))
        else:
            lat_q, lon_q = float(lat_arr[-1]), float(lon_arr[-1])
    elif t_q < t_arr[0] and len(t_arr) >= 2:
        # Before earliest fix — extrapolate from first two points
        dt = t_arr[1] - t_arr[0]
        if dt > 0:
            frac = (t_q - t_arr[0]) / dt
            lat_q = float(lat_arr[0] + frac * (lat_arr[1] - lat_arr[0]))
            lon_q = float(lon_arr[0] + frac * (lon_arr[1] - lon_arr[0]))
        else:
            lat_q, lon_q = float(lat_arr[0]), float(lon_arr[0])
    else:
        # Fallback (single-point edge case handled above)
        lat_q = float(np.interp(t_q, t_arr, lat_arr))
        lon_q = float(np.interp(t_q, t_arr, lon_arr))

    return (lat_q, float((lon_q + 180.0) % 360.0 - 180.0))


def _invest_coexists(inv_records: list, genesis: dict, radius_deg: float) -> bool:
    """True if the invest has a fix at the SAME time as the named storm, after
    the named storm's first fix, and the two are more than `radius_deg` apart.
    A pre-genesis invest stops being fixed once its system is renumbered, so
    simultaneous, well-separated fixes mean two distinct systems."""
    track = genesis.get("track") or {}
    common = [r for r in inv_records
              if r.get("tau", 0) == 0 and r["datetime"] in track
              and r["datetime"] > genesis["datetime"]]
    if not common:
        return False
    last = max(common, key=lambda r: r["datetime"])
    nlat, nlon = track[last["datetime"]]
    return _haversine_deg(last["lat"], last["lon"], nlat, nlon) > radius_deg


def _filter_genesis_invests(storms: list, radius_deg: float = 5.0,
                            genesis_radius_deg: float = 12.0) -> list:
    """
    Remove invests (90-99) that have likely undergone genesis into a named
    storm (01-89) in the same basin.

    Two checks are applied:
    1. Current-position proximity: invest is within `radius_deg` of a named
       storm's current position (catches storms that haven't moved far).
    2. Genesis-track proximity: invest has a B-deck fix near the named
       storm's FIRST fix (genesis position) within ±72 h.  This catches
       cases like JTWC where the invest B-deck persists after genesis and
       the named storm has moved far from the invest's last position.
    """
    # Separate named storms from invests
    named = [s for s in storms if not _is_invest(s["atcf_id"])]
    invests = [s for s in storms if _is_invest(s["atcf_id"])]

    if not invests or not named:
        return storms  # nothing to filter

    # For genesis-track check, we need the named storms' first fixes
    # (genesis positions).  Fetch B-deck tracks for named storms.
    named_genesis = {}  # atcf_id → {lat, lon, datetime}
    for ns in named:
        try:
            records = _fetch_bdeck(ns["atcf_id"].lower())
            if not records:
                records = _fetch_jtwc_bdeck(ns["atcf_id"].lower())
            if records:
                t0_records = [r for r in records if r.get("tau", 0) == 0]
                if t0_records:
                    first = t0_records[0]
                    named_genesis[ns["atcf_id"]] = {
                        "lat": first["lat"], "lon": first["lon"],
                        "datetime": first["datetime"],
                        "track": {r["datetime"]: (r["lat"], r["lon"])
                                  for r in t0_records},
                    }
        except Exception:
            pass

    keep = []
    for inv in invests:
        inv_basin = inv["basin"]
        is_duplicate = False

        for ns in named:
            if ns["basin"] != inv_basin:
                continue

            # Check 1: current-position proximity
            dist = _haversine_deg(inv["lat"], inv["lon"], ns["lat"], ns["lon"])
            if dist < radius_deg:
                print(f"[IR Monitor] Filtering invest {inv['atcf_id']} — "
                      f"within {dist:.1f}° of named storm {ns['atcf_id']} ({ns['name']})")
                is_duplicate = True
                break

            # Check 2: genesis-track proximity
            genesis = named_genesis.get(ns["atcf_id"])
            if genesis:
                # Fetch invest's B-deck to check if any fix was near genesis
                try:
                    inv_records = _fetch_jtwc_bdeck(inv["atcf_id"].lower())
                    if not inv_records:
                        inv_records = _fetch_bdeck(inv["atcf_id"].lower())
                    if inv_records and _invest_coexists(
                            inv_records, genesis, radius_deg):
                        # Tracked at the same synoptic times as the named
                        # storm, well apart from it — a separate disturbance
                        # that merely formed near the same spot (99E vs
                        # Odalys, 2026-09), not its pre-genesis invest.
                        pass
                    elif inv_records:
                        gen_dt = genesis["datetime"]
                        for r in inv_records:
                            if r.get("tau", 0) != 0:
                                continue
                            # Check temporal proximity (within 72h of genesis)
                            dt_diff = abs((r["datetime"] - gen_dt).total_seconds())
                            if dt_diff > 72 * 3600:
                                continue
                            # Check spatial proximity to genesis position
                            d = _haversine_deg(r["lat"], r["lon"],
                                               genesis["lat"], genesis["lon"])
                            if d < genesis_radius_deg:
                                print(f"[IR Monitor] Filtering invest {inv['atcf_id']} — "
                                      f"track fix within {d:.1f}° of "
                                      f"{ns['atcf_id']} ({ns['name']}) genesis "
                                      f"position at {gen_dt:%Y-%m-%d}")
                                is_duplicate = True
                                break
                except Exception as e:
                    print(f"[IR Monitor] Error checking invest {inv['atcf_id']} "
                          f"genesis proximity: {e}")

            if is_duplicate:
                break

        if not is_duplicate:
            keep.append(inv)

    return named + keep


# ---------------------------------------------------------------------------
# Polling Logic
# ---------------------------------------------------------------------------

def _merge_jtwc_crossover(sid: str, records: list, now) -> list:
    """Dateline crossover (2026-10-05, EP152026 Nolo). When an East/Central
    Pacific storm crosses 180, CPHC's decks stop at the handoff (its A-deck may
    even vanish) and JTWC continues the storm under the SAME designator
    (bep152026.dat). The JTWC branch of _poll_active_storms skips ids already
    seen in the NHC branch, so without this the card froze on CPHC's last
    position (or was retained stale from cache once the A-deck went away).
      - NHC records present, last fix at/near 180 and > 3 h old: append JTWC
        records newer than it (NHC wins on overlap).
      - NHC records gone: adopt JTWC's track, but ONLY if its latest fix is fresh
        (< 24 h) and at/near 180, so a dissipated EP storm is never revived.
    Best-effort: any failure returns the NHC records unchanged."""
    try:
        def _near(lon):
            return lon is not None and (float(lon) <= -170.0 or float(lon) >= 0.0)
        latest = _get_latest_position(records) if records else None
        if latest is not None and (not _near(latest.get("lon"))
                                   or (now - latest["datetime"]) <= timedelta(hours=3)):
            return records
        jt = _fetch_jtwc_bdeck(sid)
        jl = _get_latest_position(jt) if jt else None
        if not jl or (now - jl["datetime"]) > timedelta(hours=24) or not _near(jl.get("lon")):
            return records
        if latest is None:
            print(f"[IR Monitor] {sid}: NHC decks gone -- dateline crossover, using JTWC's track "
                  f"({jl['datetime']:%m-%d %H}Z {jl.get('lat')}, {jl.get('lon')})")
            return jt
        newer = [r for r in jt if r["datetime"] > latest["datetime"]]
        if newer:
            print(f"[IR Monitor] {sid}: dateline crossover -- merged {len(newer)} JTWC record(s) "
                  f"after CPHC's last fix ({latest['datetime']:%m-%d %H}Z)")
            return sorted(records + newer, key=lambda r: r["datetime"])
        return records
    except Exception as ex:                                      # noqa: BLE001
        print(f"[IR Monitor] {sid}: JTWC crossover merge skipped ({ex})")
        return records


# Epoch of the last successful read of each storm (atcf_id upper -> time),
# from a local poll or an adopted shared copy. Bounds the carry-forward.
_storm_last_ok: dict = {}
# True while the in-memory list came from a degraded poll (storms carried
# forward or a whole listing down); /active-storms then serves no-store.
_storm_poll_degraded = False


def _carry_forward_failed_storms(storms: list, failed_ids: set,
                                 failed_sources: set):
    """Append previous entries for storms whose fetch failed this poll.

    A previous storm is carried only if its own deck failed (failed_ids) or
    its source's whole listing failed (failed_sources: "NHC"/"JTWC"), and it
    was last read successfully less than _EMPTY_POLL_RETAIN_HOURS ago.
    A cold instance (nothing in memory) seeds the previous list from the
    shared GCS copy when that copy is within the same window.
    Returns (storms, carried_ids)."""
    with _active_storms_lock:
        prev = list(_active_storms_cache.get("storms", []))
    now_ts = time.time()
    window = _EMPTY_POLL_RETAIN_HOURS * 3600
    if not prev:
        try:
            shared = _gcs_storm_cache_get()
            pa = shared.get("polled_at")
            if (isinstance(pa, (int, float)) and 0 <= now_ts - pa < window
                    and isinstance(shared.get("storms"), list)):
                prev = shared["storms"]
                for p in prev:
                    sid = str(p.get("atcf_id", "")).upper()
                    if sid:
                        _storm_last_ok[sid] = max(_storm_last_ok.get(sid, 0), pa)
        except Exception as ex:                                  # noqa: BLE001
            print(f"[IR Monitor] carry-forward: shared seed skipped ({ex})")
    have = {str(x.get("atcf_id", "")).upper() for x in storms}
    out = list(storms)
    carried = []
    for p in prev:
        sid = str(p.get("atcf_id", "")).upper()
        if not sid or sid in have:
            continue
        if sid not in failed_ids and p.get("source") not in failed_sources:
            continue
        ok_at = _storm_last_ok.get(sid)
        if ok_at is None or now_ts - ok_at >= window:
            print(f"[IR Monitor] {sid}: fetch failed and last good read is older "
                  f"than {_EMPTY_POLL_RETAIN_HOURS} h — dropping")
            continue
        out.append(p)
        carried.append(sid)
        have.add(sid)
    if carried:
        print(f"[IR Monitor] Upstream fetch failed for {carried} — carrying "
              f"forward last-known-good entries")
    # Keep the bookkeeping bounded.
    for sid in [k for k, v in _storm_last_ok.items() if now_ts - v > 2 * window]:
        _storm_last_ok.pop(sid, None)
    return out, carried


def _poll_active_storms(spawn_prefetch: bool = True):
    """
    Poll NHC + JTWC for all active storms worldwide and update the cache.
    This runs in the request thread (with TTL gating) or a background thread.

    spawn_prefetch=False suppresses the in-process prefetch thread-spawn so the
    caller (e.g. the prewarm Cloud Run Job) can drive the render pipeline
    synchronously instead.
    """
    global _last_poll_time, _last_prefetch_time, _storm_poll_degraded
    now = _dt.now(timezone.utc)
    storms = []
    seen_ids = set()
    # Set whenever an upstream fetch this cycle FAILED (listing unreadable, or a
    # listed storm's deck couldn't be retrieved) — as opposed to reading fine
    # and finding nothing. Drives the empty-poll retain decision below: we only
    # keep the last-known-good cache when the empty result is explained by a
    # failure, never on a clean "all sources read OK, no storms" poll.
    degraded = False
    # Which storms/sources failed this cycle, so the previous entries for
    # exactly those can be carried forward (see _carry_forward_failed_storms).
    failed_ids = set()
    failed_sources = set()

    # ── NHC storms (ATL + EPAC) ──
    nhc_ids = _list_nhc_active_storms()
    if nhc_ids is None:
        degraded = True          # NHC directory listing fetch failed
        failed_sources.add("NHC")
        nhc_ids = []
    for sid in nhc_ids:
        records = _fetch_adeck(sid)
        if sid.upper()[:2] in ("EP", "CP"):
            records = _merge_jtwc_crossover(sid.upper(), records, now)
        if not records:
            degraded = True      # listed, but its A-deck couldn't be fetched
            failed_ids.add(sid.upper())
            continue
        # The a-deck is already parsed: keep its OFCL forecast for
        # /storm/{id}/metadata (which otherwise answers from the b-deck).
        _official_forecast_store(
            sid, _official_forecast_from_records(records, "OFCL"))
        latest = _get_latest_position(records)
        if not latest:
            degraded = True      # records present but no current fix — transient
            failed_ids.add(sid.upper())
            continue
        age = now - latest["datetime"]
        if age > timedelta(hours=24):
            continue             # genuinely aged out — NOT a fetch failure
        if _nhc_delisted(sid, latest, age):
            print(f"[IR Monitor] NHC {sid.upper()}: final advisory issued — dropped")
            continue
        # A-decks leave the name blank; pull it from the btk B-deck so named
        # NHC storms read as "Amanda" rather than "EP012026" (the JTWC branch
        # already does the equivalent via TCW/B-deck text).
        name = _fetch_nhc_storm_name(sid)
        entry = _build_storm_entry(sid, records, name=name, source="NHC")
        if entry:
            storms.append(entry)
            seen_ids.add(sid.upper())
            _storm_last_ok[sid.upper()] = time.time()

    print(f"[IR Monitor] NHC: {len(nhc_ids)} A-deck files → {len(storms)} active storms")

    # ── JTWC storms (WPAC, IO, SHEM) ──
    jtwc_storms = _list_jtwc_active_storms()
    if jtwc_storms is None:
        degraded = True          # all JTWC enumeration sources failed
        failed_sources.add("JTWC")
        jtwc_storms = []
    jtwc_count = 0

    # ── Prefetch every B-deck concurrently ───────────────────────
    # This loop's dominant cost is one HTTP GET per storm across the WHOLE
    # season's listing (most of which died weeks ago — the staleness gate
    # below only spares them the CARQ/TCW calls, not the B-deck fetch).
    # Done sequentially that was ~41s per poll. Only the network reads are
    # parallelized; everything below stays sequential and untouched, so
    # ordering, logging, `degraded` semantics and `storms` order are all
    # exactly as before. _fetch_jtwc_bdeck is pure (locals only) and
    # _http_get builds a fresh request per call, so this is thread-safe.
    _bdeck_pre: dict = {}
    _to_fetch = [(sid, url) for sid, url in jtwc_storms if sid not in seen_ids]
    if _to_fetch:
        from concurrent.futures import ThreadPoolExecutor as _TPE

        def _prefetch_bdeck(item):
            sid, url = item
            try:
                return sid, _fetch_jtwc_bdeck(sid, url)
            except Exception as ex:
                # Never let one bad storm sink the batch — fall through to
                # the inline fetch below, which retries and logs as before.
                print(f"[IR Monitor] JTWC {sid}: B-deck prefetch failed: {ex}")
                return sid, None

        _t0 = time.time()
        with _TPE(max_workers=_JTWC_BDECK_WORKERS) as _pool:
            for sid, recs in _pool.map(_prefetch_bdeck, _to_fetch):
                if recs is not None:
                    _bdeck_pre[sid] = recs
        print(f"[IR Monitor] JTWC B-deck prefetch: {len(_bdeck_pre)}/{len(_to_fetch)} "
              f"in {time.time() - _t0:.1f}s ({_JTWC_BDECK_WORKERS} workers)")

    for storm_id, bdeck_url in jtwc_storms:
        if storm_id in seen_ids:
            continue

        # Fetch B-deck first and check staleness before expensive CARQ/TCW lookups.
        # Served from the concurrent prefetch above; the inline call remains the
        # fallback for anything the prefetch missed or errored on.
        bdeck_records = _bdeck_pre.get(storm_id)
        if bdeck_records is None:
            bdeck_records = _fetch_jtwc_bdeck(storm_id, bdeck_url)

        # Quick staleness check on B-deck alone — skip CARQ/TCW for old storms
        if bdeck_records:
            bdeck_latest_dt = max(r["datetime"] for r in bdeck_records)
            bdeck_age = now - bdeck_latest_dt
            if bdeck_age > timedelta(hours=48):
                print(f"[IR Monitor] JTWC {storm_id}: stale — last fix {bdeck_latest_dt} ({bdeck_age} ago)")
                continue

        # Only fetch CARQ/TCW for potentially active storms
        carq_records = _fetch_jtwc_carq(storm_id)
        tcw_records, tcw_name = _fetch_jtwc_tcw(storm_id)

        # Merge all sources, deduplicate by (datetime, tau, tech)
        seen_keys = set()
        records = []
        for rec in bdeck_records + carq_records + tcw_records:
            key = (rec["datetime"], rec["tau"], rec["tech"])
            if key not in seen_keys:
                seen_keys.add(key)
                records.append(rec)
        records.sort(key=lambda r: r["datetime"])

        if not records:
            degraded = True   # listed, but no B-deck/CARQ/TCW could be fetched
            failed_ids.add(storm_id.upper())
            print(f"[IR Monitor] JTWC {storm_id}: no B-deck/CARQ/TCW records")
            continue

        latest = _get_latest_position(records)
        if not latest:
            degraded = True   # records present but no current fix — transient
            failed_ids.add(storm_id.upper())
            print(f"[IR Monitor] JTWC {storm_id}: no tau=0 position in {len(records)} records")
            continue
        age = now - latest["datetime"]
        if age > timedelta(hours=48):  # JTWC B-decks update less frequently
            # Genuinely aged out — NOT a fetch failure; let it drop normally.
            print(f"[IR Monitor] JTWC {storm_id}: stale — last fix {latest['datetime']} ({age} ago)")
            continue

        # Storm name: prefer TCW (most current), fall back to b-deck text
        name = tcw_name
        if not name:
            raw_text = _http_get(bdeck_url, timeout=10)
            name = _extract_storm_name(raw_text) if raw_text else None

        bdeck_latest = bdeck_records[-1]["datetime"].strftime("%H%MZ") if bdeck_records else "none"
        carq_latest = carq_records[-1]["datetime"].strftime("%H%MZ") if carq_records else "none"
        tcw_latest = tcw_records[-1]["datetime"].strftime("%H%MZ") if tcw_records else "none"
        print(f"[IR Monitor] JTWC {storm_id}: B-deck={bdeck_latest}, CARQ={carq_latest}, TCW={tcw_latest}, using={latest['datetime'].strftime('%Y-%m-%d %H:%MZ')} ({latest['tech']})")

        entry = _build_storm_entry(storm_id, records, name=name, source="JTWC")
        if entry:
            storms.append(entry)
            seen_ids.add(storm_id)
            jtwc_count += 1
            _storm_last_ok[storm_id.upper()] = time.time()

    print(f"[IR Monitor] JTWC: {len(jtwc_storms)} B-deck files → {jtwc_count} active storms")

    # ── Resilience: a FAILED fetch must not drop a storm ──
    # A storm whose deck (or whose whole source listing) failed this cycle
    # keeps its previous entry, bounded per storm by _EMPTY_POLL_RETAIN_HOURS
    # since it was last read successfully. Storms that were read fine and aged
    # out, were delisted, or simply stopped being listed are NOT carried — a
    # dissipating storm still drops on the first clean read.
    carried = []
    if degraded:
        storms, carried = _carry_forward_failed_storms(
            storms, failed_ids, failed_sources)
    # A degraded result (storms carried forward, or a whole listing down so
    # the list may be incomplete) stays local: it is not published to the
    # shared GCS copy and /active-storms serves it no-store.
    degraded_result = bool(carried) or bool(failed_sources)

    # ── Filter out invests that have undergone genesis ──
    # When a JTWC invest (number 90-99) develops into a named storm
    # (number 01-89), both entries may appear in the active list.
    # Remove invests that are within 5° of a named storm in the same basin,
    # since they almost certainly represent the same system post-genesis.
    storms = _filter_genesis_invests(storms)

    # ── Detect position changes ──
    moved_storms = set()
    with _active_storms_lock:
        old_by_id = {s["atcf_id"]: s for s in _active_storms_cache.get("storms", [])}
        for s in storms:
            old = old_by_id.get(s["atcf_id"])
            if old:
                dlat = abs(s.get("lat", 0) - old.get("lat", 0))
                dlon = abs(s.get("lon", 0) - old.get("lon", 0))
                if dlat > 0.3 or dlon > 0.3:
                    moved_storms.add(s["atcf_id"])
                    print(f"[IR Monitor] {s['atcf_id']} position shifted: "
                          f"{old.get('lat',0):.1f},{old.get('lon',0):.1f} → "
                          f"{s.get('lat',0):.1f},{s.get('lon',0):.1f} "
                          f"(Δ{dlat:.1f}°lat, Δ{dlon:.1f}°lon) — will refetch frames")

    if not storms and not degraded_result:
        print("[IR Monitor] Clean empty poll (all sources read OK) — "
              "accepting 0 active storms (genuine dissipation/off-season).")

    # ── Update cache ──
    count_by_basin: dict = {}
    for s in storms:
        b = s["basin"]
        count_by_basin[b] = count_by_basin.get(b, 0) + 1

    with _active_storms_lock:
        _active_storms_cache["storms"] = storms
        _active_storms_cache["updated_utc"] = now.strftime("%Y-%m-%dT%H:%M:%SZ")
        _active_storms_cache["count_by_basin"] = count_by_basin
        _storm_poll_degraded = degraded_result

    _last_poll_time = time.time()

    # Publish for the other instances — clean results only. A degraded result
    # must NOT republish: carried-forward storms would get a fresh shared
    # timestamp (and adopters a fresh retain clock), so stale data could coast
    # indefinitely; and an incomplete list would replace every instance's view.
    if degraded_result:
        print(f"[IR Monitor] Degraded poll (carried forward {carried or 'none'}; "
              f"failed listings {sorted(failed_sources) or 'none'}) — "
              f"not publishing to the shared storm cache.")
    else:
        _gcs_storm_cache_put(
            storms, now.strftime("%Y-%m-%dT%H:%M:%SZ"), count_by_basin)

    total = len(storms)
    if moved_storms:
        print(f"[IR Monitor] Total: {total} active — {count_by_basin} "
              f"({len(moved_storms)} storm(s) moved, refetching frames)")
    else:
        print(f"[IR Monitor] Total: {total} active storms worldwide — {count_by_basin}")

    # Kick off background IR pre-fetch for all active storms
    # Storms that moved get priority (listed first)
    # Guard: don't spawn a new thread if prefetch is already running.
    # Throttle: routine cycles run at most every _PREFETCH_MIN_INTERVAL_SEC
    # (satellites only scan every 10 min, so more often is wasted render +
    # GCS work). A storm that moved bypasses the throttle — its cutout center
    # changed, so its frames must be re-fetched immediately.
    if spawn_prefetch and _INLINE_PREWARM and storms and not _prefetch_lock.locked():
        due = (time.time() - _last_prefetch_time) >= _PREFETCH_MIN_INTERVAL_SEC
        if due or moved_storms:
            ordered = sorted(storms, key=lambda s: s["atcf_id"] not in moved_storms)
            _last_prefetch_time = time.time()
            t = threading.Thread(target=_prefetch_ir_frames, args=(list(ordered),), daemon=True)
            t.start()

    return storms


# ---------------------------------------------------------------------------
# Background IR Pre-Fetch
# ---------------------------------------------------------------------------

# Default pre-fetch settings (match the endpoint defaults)
_PREFETCH_LOOKBACK_HOURS = 6.0
# 10-min prewarm cadence — aligns with the underlying satellite scan
# grid (Himawari + GOES Full Disk both scan every 10 min on
# 0/10/20/30/40/50). Previously at 15-min, half the requested frames
# mis-aligned with scans by 5 min, causing storm position alternation
# in the rendered cutouts (the "NW-SE bouncing" the user observed).
# 30-min consumers still hit because 30-min boundaries are a strict
# subset of 10-min boundaries.
_PREFETCH_INTERVAL_MIN = 10
_PREFETCH_RADIUS_DEG = 10.0
# Animation frames sit on exact 10-min scan slots, so a scan that the
# finder substitutes from a neighbouring slot (±10/±20 min) is always
# wrong — it gets reprojected at this frame's motion-advanced center and
# the storm appears to jump. Reject anything further than this from the
# slot; a not-yet-available leading-edge frame is left absent (frontend
# skips it) and refilled next cycle once its real scan lands on S3.
_ANIM_MAX_SUBSTITUTION_MIN = 7.0
# Re-fetch the newest N frames every cycle instead of trusting the cache.
# These sit at the data-arrival edge: when first cached their real scan
# may not have disseminated yet (so they were skipped), and they're the
# only frames that could still carry pre-fix poison from before this
# guard existed. Forcing a re-fetch heals them as soon as S3 has the scan.
_SELF_HEAL_FRAMES = 4
_prefetch_lock = threading.Lock()
# Cap on how many MW-pass-matched IR frames to pre-save per storm per cycle
# (bounds extra render work; real pass counts are well under this).
_MW_COMPARE_PRESAVE_MAX = 16


def _mw_compare_ir_slots(center_lat: float, center_lon: float, frame_times) -> list:
    """10-min IR slots (datetimes) matched to each NRT MW pass in the last
    24h that are NOT already covered by the prewarm `frame_times` window.
    Pre-rendering these makes the IR↔MW compare a cache hit instead of a
    slow on-demand render. Rounding to the nearest 10-min slot matches
    build_frame_times' grid and the compare's closest-frame selection.
    Returns [] (no-op) if the MW manifest is unavailable."""
    try:
        from microwave_api import nrt_passes_for_storm  # lazy: avoid import cycle
        passes = nrt_passes_for_storm(center_lat, center_lon, 24.0)
    except Exception:
        return []
    if not passes:
        return []
    have = {ft.strftime("%Y%m%d%H%M") for ft in frame_times}
    slots = {}
    for p in passes:
        ts = p.get("scan_start")
        if not ts:
            continue
        try:
            pdt = _dt.fromisoformat(ts.replace("Z", "+00:00"))
        except Exception:
            continue
        # Nearest 10-min slot, ties → earlier slot, matching the compare's
        # closest-frame pick (its meta is oldest-first with a strict-< test,
        # so an exactly-between pass keeps the earlier frame). round-half-
        # down via ceil(x-0.5) rather than banker's round() for determinism.
        slot_epoch = math.ceil(pdt.timestamp() / 600.0 - 0.5) * 600
        slot = _dt.fromtimestamp(slot_epoch, tz=timezone.utc)
        key = slot.strftime("%Y%m%d%H%M")
        if key in have:
            continue  # already prewarmed within the 6h window
        slots[key] = slot
    return sorted(slots.values(), reverse=True)[:_MW_COMPARE_PRESAVE_MAX]


def _prefetch_ir_frames(storms: list):
    """
    Pre-fetch IR imagery for all active storms in the background.
    Runs after each poll cycle so frames are ready when users click a storm.
    Only fetches frames not already in cache.
    """
    if not _prefetch_lock.acquire(blocking=False):
        print("[IR Pre-fetch] Already running, skipping")
        return
    try:
        # Whether THIS cycle should (re)prewarm the heavy Vis band — true only
        # on cycles landing in the first scan-slot of each
        # _VIS_PREWARM_INTERVAL_MIN window (~every 30 min by default). Computed
        # once per cycle so all storms agree; combined with each storm's own
        # daylight check below. 10 = the prewarm scan-grid cadence.
        _vis_cycle = (_dt.now(timezone.utc).minute % _VIS_PREWARM_INTERVAL_MIN) < 10
        def _prewarm_one_storm(storm):
            """Render + cache + bundle ONE storm; return a counts dict.

            All state (frame_times, manifest, existence sets, counters,
            the nested worker closures) is storm-local, so storms can run
            concurrently — see the dispatch block after this definition.
            Counts are returned (not accumulated into outer scope) so the
            aggregation is thread-safe."""
            mem_fetched = 0   # Phase-1 in-process cache (inline API only)
            mem_cached = 0
            gcs_fetched = 0
            atcf_id = storm["atcf_id"]
            center_lat = storm["lat"]
            center_lon = storm["lon"]
            box_deg = _PREFETCH_RADIUS_DEG * 2

            # Always use current UTC so prefetch covers the latest imagery
            center_dt = _dt.now(timezone.utc)

            frame_times = build_frame_times(
                center_dt, _PREFETCH_LOOKBACK_HOURS, _PREFETCH_INTERVAL_MIN
            )

            # ── Phase 1: in-process IR frame cache ───────────────────
            # This only helps when prewarm runs INSIDE the API process
            # (_INLINE_PREWARM=1): the live loop endpoint reads frames
            # back from this in-memory OrderedDict. In the standalone
            # Cloud Run Job (_INLINE_PREWARM=0) the process exits at the
            # end of the cycle and NOTHING ever reads _ir_frame_cache, so
            # this whole fetch + reproject + render + per-frame gc pass
            # would be computed and immediately discarded. Skip it there;
            # the GCS multi-band prefetch below is what actually persists
            # and serves users in the Job.
            if _INLINE_PREWARM:
                storm_fetched = 0
                for target_dt in reversed(frame_times):
                    cache_key = (atcf_id.upper(), target_dt.strftime("%Y%m%d%H%M"))
                    with _ir_frame_cache_lock:
                        if cache_key in _ir_frame_cache:
                            mem_cached += 1
                            continue

                    try:
                        frame = fetch_ir_frame(
                            center_lat, center_lon, target_dt, box_deg
                        )
                    except Exception:
                        continue

                    if frame:
                        with _ir_frame_cache_lock:
                            _ir_frame_cache[cache_key] = frame
                            while len(_ir_frame_cache) > _IR_FRAME_CACHE_MAX:
                                _ir_frame_cache.popitem(last=False)
                        storm_fetched += 1
                        mem_fetched += 1

                    gc.collect()

                if storm_fetched:
                    print(f"[IR Pre-fetch] {atcf_id}: fetched {storm_fetched} new frames")

            # ── GCS multi-band prefetch (IR + WV/Vis) ────────────────
            # Uses a thread pool to fetch multiple frames in parallel.
            # Each worker fetches one (band, timestamp) pair from S3,
            # encodes to uint8, and caches to GCS.
            if _get_rt_gcs_bucket() is not None:
                from concurrent.futures import ThreadPoolExecutor, as_completed

                # Render-once manifest: scan-time slot → the position that
                # slot was rendered at. Loaded once per cycle; workers read
                # it (stable past positions → cache hits → skip render) and
                # record any newly-rendered slot under a lock; saved back at
                # the end of the cycle. Empty dict when _RENDER_ONCE is off,
                # which makes the helpers below fall through to the legacy
                # re-interpolate-every-frame path.
                manifest = _gcs_manifest_get(atcf_id) if _RENDER_ONCE else {}
                _manifest_lock = threading.Lock()

                def _manifest_pos(tdt, dstr, force):
                    """Cutout center for this slot. Non-force frames already
                    in the manifest reuse their recorded (immutable) center
                    so the cache short-circuit hits. Force frames (leading
                    edge / self-heal) always re-interpolate so the newest
                    estimate wins, and overwrite the manifest entry."""
                    if _RENDER_ONCE and not force:
                        with _manifest_lock:
                            ent = manifest.get(dstr)
                        if ent:
                            return ent["lat"], ent["lon"]
                    return _interp_pos_at(atcf_id, tdt, center_lat, center_lon)

                def _manifest_record(dstr, ilat, ilon):
                    if not _RENDER_ONCE:
                        return
                    with _manifest_lock:
                        manifest[dstr] = {
                            "lat": round(ilat, 4), "lon": round(ilon, 4),
                            "radius_deg": _PREFETCH_RADIUS_DEG,
                        }

                half = box_deg / 2.0
                sun_el_now = _solar_elevation(
                    center_lat, center_lon, _dt.now(timezone.utc)
                )
                # WV (Band 8) is useful 24/7 and small (same volume as IR
                # — 16× smaller than Vis L1b), so we prewarm it every
                # cycle.
                #
                # Visible-like extras:
                #   - SWIR (Band 7) every cycle (small, same vol as IR).
                #     This covers the SUNRISE transition: when the loop
                #     window still straddles dark + light, Vis Band 2
                #     returns mostly nighttime stubs, the frontend auto-
                #     falls-back to SWIR, and we want that SWIR bundle
                #     to be fresh — not whatever last night's cycle left.
                #   - Vis (Band 2) only during daylight at the storm
                #     (Vis L1b is big; skipping it at night saves the
                #     bulk of the S3 + memory cost since Vis returns no
                #     usable data when the sun is down anyway).
                #
                # Previously the prewarm chose *one* band — Vis OR WV —
                # which left the WV bundle stale for ~12 h whenever a
                # storm sat in daylight, AND left SWIR stale all day so
                # the sunrise auto-fallback returned hours-old frames.
                primary_band = WV_BAND
                extra_bands: list[int] = [SWIR_BAND]
                # Vis only in daylight AND only on a Vis-cadence cycle (its
                # bundle is the heaviest and it changes slowly — see
                # _VIS_PREWARM_INTERVAL_MIN). SWIR stays every cycle so the
                # sunrise auto-fallback is always fresh.
                if sun_el_now > -6 and _vis_cycle:
                    extra_bands.append(VIS_BAND)
                _prefetch_counts = {"ir": 0, "band": 0, "jpg": 0}

                # ── LIST-once existence sets (Item 6) ────────────────
                # Replace the per-frame Class-B existence GET that each
                # worker used to do (~99-132 GETs/storm/cycle on full
                # cache hits) with ONE Class-A LIST per prefix per cycle.
                # Workers close over these sets (same pattern as the
                # `manifest` local) and do an exact-string membership test
                # against the key the writer wrote. A None set (LIST error)
                # makes the worker fall back to the legacy .exists() path so
                # a LIST failure can never drop a frame.
                _atcf_upper = atcf_id.upper()
                _ir_existing_keys = _gcs_rt_list_keys(
                    f"{_GCS_RT_VERSION}/ir-raw/{_atcf_upper}/"
                )
                _band_existing_keys = {
                    b: _gcs_rt_list_keys(
                        f"{_GCS_RT_VERSION}/band-raw/{b}/{_atcf_upper}/"
                    )
                    for b in ([primary_band] + extra_bands)
                }

                def _fetch_and_cache_ir(tdt, dstr, force=False):
                    """Worker: fetch IR frame and cache to GCS.

                    Per-frame cutout is centered on the storm's
                    INTERPOLATED position at tdt (not the current
                    advisory) so historical frames stay aligned with
                    storm motion and cache keys remain stable across
                    later lookups.

                    force=True (newest few frames) bypasses the cache
                    short-circuit so a leading-edge frame that was skipped
                    or stale-cached on an earlier cycle is re-fetched and
                    overwritten once its real scan reaches S3."""
                    ilat, ilon = _manifest_pos(tdt, dstr, force)
                    if not force:
                        if _ir_existing_keys is not None:
                            # LIST-once membership: exact-string match
                            # against the key the writer would write.
                            if _ir_raw_key(_atcf_upper, dstr, ilat, ilon,
                                           _PREFETCH_RADIUS_DEG) in _ir_existing_keys:
                                return
                        elif _gcs_rt_exists(_atcf_upper, dstr,
                                            lat=ilat, lon=ilon,
                                            radius_deg=_PREFETCH_RADIUS_DEG):
                            # LIST failed → fall back to per-object exists.
                            return
                    try:
                        raw = fetch_ir_tb_raw(ilat, ilon, tdt, box_deg,
                                              max_substitution_min=_ANIM_MAX_SUBSTITUTION_MIN,
                                              select_lon=center_lon)
                    except Exception:
                        return
                    if not raw or raw.get("tb") is None:
                        return
                    # Mercator-warp so the cached WebP is correct when
                    # displayed as L.imageOverlay on the Mercator detail map.
                    jpg_bytes = _render_ir_jpg(
                        raw["tb"],
                        lat_bounds=(ilat - half, ilat + half),
                    )
                    if jpg_bytes:
                        _gcs_jpg_put(atcf_id.upper(), dstr, jpg_bytes,
                                     lat=ilat, lon=ilon)
                        _prefetch_counts["jpg"] += 1
                    tb = raw["tb"]
                    arr = np.asarray(tb, dtype=np.float32)
                    mask = ~np.isfinite(arr) | (arr <= 0)
                    scaled = np.clip((arr - _TB_VMIN) * _TB_SCALE + 1, 1, 255)
                    scaled[mask] = 0
                    encoded = scaled.astype(np.uint8)
                    _gcs_rt_put(atcf_id.upper(), dstr, {
                        "tb_data": base64.b64encode(encoded.tobytes()).decode("ascii"),
                        "tb_rows": encoded.shape[0], "tb_cols": encoded.shape[1],
                        "tb_vmin": _TB_VMIN, "tb_vmax": _TB_VMAX,
                        "datetime_utc": raw["datetime_utc"],
                        "scan_dt": raw.get("scan_dt"),
                        "satellite": raw.get("satellite", ""),
                        "bounds": raw.get("bounds", [
                            [ilat - half, ilon - half],
                            [ilat + half, ilon + half],
                        ]),
                    }, lat=ilat, lon=ilon, radius_deg=_PREFETCH_RADIUS_DEG)
                    _prefetch_counts["ir"] += 1
                    # Freeze this slot's center so future cycles reuse it
                    # (the bundle builder reads each frame back here).
                    _manifest_record(dstr, ilat, ilon)
                    del tb, arr, mask, scaled, encoded

                def _fetch_and_cache_band(tdt, dstr, band, force=False):
                    """Worker: fetch WV/Vis frame and cache to GCS.

                    Cache keys use the storm's INTERPOLATED position at
                    `tdt` (like _fetch_and_cache_ir), NOT the current
                    advisory position. _build_and_upload_bundles reads
                    each frame back at its interpolated position, so
                    keying the cache at the current position made every
                    frame except the most-recent ~few miss (the storm
                    moves > the 0.1° key precision within ~30 min), which
                    left the Vis/WV/SWIR loops stuck at only a handful of
                    frames for any moving storm.

                    force=True re-fetches the newest few frames each cycle
                    (see _fetch_and_cache_ir) to heal leading-edge frames."""
                    ilat, ilon = _manifest_pos(tdt, dstr, force)
                    if not force:
                        _bset = _band_existing_keys.get(band)
                        if _bset is not None:
                            if _band_raw_key(band, _atcf_upper, dstr,
                                             ilat, ilon) in _bset:
                                return
                        elif _gcs_band_exists(band, _atcf_upper, dstr,
                                              lat=ilat, lon=ilon):
                            return
                    if band == VIS_BAND:
                        se = _solar_elevation(ilat, ilon, tdt)
                        if se < -6:
                            return
                    binfo = BAND_RANGES.get(band, BAND_RANGES[13])
                    bvmin, bvmax = binfo["vmin"], binfo["vmax"]
                    bscale = 254.0 / (bvmax - bvmin)
                    try:
                        raw = fetch_band_raw(ilat, ilon, tdt, box_deg, band=band,
                                             max_substitution_min=_ANIM_MAX_SUBSTITUTION_MIN,
                                             select_lon=center_lon)
                    except Exception:
                        return
                    if not raw or raw.get("data") is None:
                        return
                    data = raw["data"]
                    arr = np.asarray(data, dtype=np.float32)
                    mask = ~np.isfinite(arr)
                    scaled = np.clip((arr - bvmin) * bscale + 1, 1, 255)
                    scaled[mask] = 0
                    encoded = scaled.astype(np.uint8)
                    _gcs_band_put(band, atcf_id.upper(), dstr, {
                        "tb_data": base64.b64encode(encoded.tobytes()).decode("ascii"),
                        "tb_rows": encoded.shape[0], "tb_cols": encoded.shape[1],
                        "tb_vmin": bvmin, "tb_vmax": bvmax,
                        "band": band, "data_type": binfo["data_type"],
                        "datetime_utc": raw["datetime_utc"],
                        "scan_dt": raw.get("scan_dt"),
                        "satellite": raw.get("satellite", ""),
                        "bounds": raw.get("bounds", [
                            [ilat - half, ilon - half],
                            [ilat + half, ilon + half],
                        ]),
                    }, lat=ilat, lon=ilon)
                    _prefetch_counts["band"] += 1
                    _manifest_record(dstr, ilat, ilon)
                    # Also render and cache band JPG for fast preview
                    try:
                        jpg_bytes = _render_band_jpg(
                            np.asarray(data, dtype=np.float32), band, bvmin, bvmax
                        )
                        if jpg_bytes:
                            _gcs_jpg_put(atcf_id.upper(), dstr, jpg_bytes,
                                         band=band, lat=ilat, lon=ilon)
                    except Exception:
                        pass
                    del data, arr, mask, scaled, encoded

                # Vis L1b segments are 16× the IR data per frame, but the
                # _fetch_and_cache_band worker already skips frames whose
                # solar elevation is < -6° (no usable imagery at night).
                # That filter cuts the effective Vis frame count in half
                # for most storm latitudes, so prewarming all frames is
                # affordable.
                max_band_frames = len(frame_times)
                # Worker count tuned for Cloud Run's 2 vCPU + 4 Gi memory.
                # Frame work is mostly I/O-bound (S3 fetch + bz2
                # decompress), so we can run well above core count.
                # Vis L1b is much larger per segment so we cap lower to
                # bound peak memory; IR/WV/SWIR are 16× smaller.
                has_vis_extra = VIS_BAND in extra_bands
                max_workers = 3 if has_vis_extra else 8

                # Iterate newest → oldest so the most-recent frames land
                # in the per-frame cache first. The bundle rebuild only
                # happens after the full cycle finishes, but if the
                # cycle is interrupted (instance recycle, crash mid-
                # cycle), the cached frames closest to "now" are
                # already on disk and ready for the next bundle.
                # frame_times is in newest→oldest order from
                # build_frame_times — no reverse needed.
                # Slots flagged anomalous by the previous cycle's bundle
                # screen — force-refetch them (anywhere in the window) so a
                # poisoned frame heals, not just the newest few. Pop so it's
                # re-derived fresh from this cycle's screen.
                with _anomalous_heal_lock:
                    heal_times = _anomalous_heal_times.pop(atcf_id.upper(), set())
                if heal_times:
                    print(f"[IR Pre-fetch] {atcf_id}: self-healing {len(heal_times)} "
                          f"flagged frame(s): {sorted(heal_times)}")

                # IR frames matched to each NRT MW pass in the last 24h that
                # fall OUTSIDE the 6h prewarm window. Pre-rendering them makes
                # the IR↔MW compare a cache hit (instant) instead of a slow
                # on-demand render — and re-rendering each cycle keeps them
                # aligned through best-track updates (which re-key historical
                # frames). Cheap: only the older passes, ~handful per storm.
                compare_slots = _mw_compare_ir_slots(center_lat, center_lon, frame_times)
                if compare_slots:
                    print(f"[IR Pre-fetch] {atcf_id}: pre-saving {len(compare_slots)} "
                          f"IR frame(s) at MW pass times for the compare modal")

                with ThreadPoolExecutor(max_workers=max_workers) as pool:
                    futures = []
                    for i, target_dt in enumerate(frame_times):
                        dt_str = target_dt.strftime("%Y%m%d%H%M")
                        # Force-refetch the leading edge (their real scan may
                        # not have disseminated when first cached) AND any
                        # slot flagged anomalous last cycle (self-heal).
                        force = (i < _SELF_HEAL_FRAMES) or (dt_str in heal_times)
                        futures.append(pool.submit(_fetch_and_cache_ir, target_dt, dt_str, force))
                        if i < max_band_frames:
                            futures.append(pool.submit(_fetch_and_cache_band, target_dt, dt_str, primary_band, force))
                            for eb in extra_bands:
                                futures.append(pool.submit(_fetch_and_cache_band, target_dt, dt_str, eb, force))
                    # IR-only pre-save for the MW compare (no band/raw needed —
                    # the compare panel uses /ir-frame.jpg).
                    for slot in compare_slots:
                        futures.append(pool.submit(
                            _fetch_and_cache_ir, slot, slot.strftime("%Y%m%d%H%M"), False))

                    # Wait for all to complete
                    for fut in as_completed(futures):
                        try:
                            fut.result()
                        except Exception:
                            pass

                gc.collect()
                c = _prefetch_counts
                if c["ir"] or c["band"] or c["jpg"]:
                    extra_summary = (
                        f" + Band {extra_bands[0]}" if extra_bands else ""
                    )
                    print(f"[IR Pre-fetch] {atcf_id}: GCS cached {c['ir']} IR + "
                          f"{c['band']} Band {primary_band}{extra_summary} + "
                          f"{c['jpg']} JPG frames (parallel)")
                gcs_fetched = c["ir"] + c["band"]

                # ── Pre-build bundle artifacts ─────────────────────
                # Assemble both the display-WebP and raw-Tb bundles
                # for this storm and write them to a public-read GCS
                # path. The frontend's _fetchRawTbBundle and
                # _initDetailMapJPG try these direct-GCS URLs FIRST,
                # bypassing Cloud Run entirely on the read path. Net
                # win: ~400-700 ms → ~150-300 ms warm-bundle load.
                #
                # Brief wait so the fire-and-forget _gcs_rt_put /
                # _gcs_jpg_put threads spawned by the per-frame workers
                # have time to flush their uploads before we read them
                # back. ~3s is empirically enough for a 25-frame batch;
                # any straggler just shows up as a missing frame in
                # this cycle's bundle and is captured on the next.
                time.sleep(3)
                try:
                    _build_and_upload_bundles(
                        atcf_id, center_lat, center_lon, frame_times,
                        radius_deg=_PREFETCH_RADIUS_DEG,
                        lookback_hours=_PREFETCH_LOOKBACK_HOURS,
                        interval_min=_PREFETCH_INTERVAL_MIN,
                        band=primary_band,   # always WV — 24/7 utility
                        manifest=manifest,
                    )
                except Exception as ex:
                    # Bundle build is best-effort — per-frame cache still
                    # populated above, so the API endpoints can assemble
                    # on demand. Just log and move on.
                    print(f"[IR Pre-fetch] {atcf_id}: bundle build failed: {ex}")

                # Daylight cycle adds Vis; nighttime adds SWIR. Both are
                # the "visible-like" pair so the Visible button is always
                # ready (true Vis when sunlit, SWIR when dark) without
                # waiting on cold S3. Call _build_band_bundle DIRECTLY (not
                # the full _build_and_upload_bundles) so the ~80 MB IR
                # display+raw bundles aren't re-assembled for each band.
                if extra_bands:
                    _b_times_oldest = list(reversed(list(frame_times)))
                    _b_latest = (_b_times_oldest[-1] if _b_times_oldest
                                 else _dt.now(timezone.utc))
                    _b_silat, _b_silon = _bundle_pos_for(
                        atcf_id, _b_latest, center_lat, center_lon, manifest)
                    for eb in extra_bands:
                        try:
                            _build_band_bundle(
                                atcf_id, center_lat, center_lon, _b_times_oldest,
                                _PREFETCH_RADIUS_DEG, _b_silat, _b_silon, eb,
                                manifest, _PREFETCH_LOOKBACK_HOURS,
                                _PREFETCH_INTERVAL_MIN, _PREFETCH_RADIUS_DEG)
                        except Exception as ex:
                            print(f"[IR Pre-fetch] {atcf_id}: band {eb} bundle build failed: {ex}")

                # ── Persist the render-once manifest ───────────────
                # Prune to a 30h horizon (covers the 6h loop window + the
                # 24h MW-compare lookback so persistent compare slots aren't
                # re-rendered each cycle) so the manifest stays bounded, then
                # write it back. Lexicographic compare on "YYYYMMDDHHMM" is
                # chronological. SYNCHRONOUS so the Job flushes before exit.
                if _RENDER_ONCE:
                    try:
                        cutoff = (_dt.now(timezone.utc) - timedelta(hours=30)).strftime("%Y%m%d%H%M")
                        manifest = {k: v for k, v in manifest.items() if k >= cutoff}
                        _gcs_manifest_put(atcf_id, manifest)
                    except Exception as ex:
                        print(f"[IR Pre-fetch] {atcf_id}: manifest save failed: {ex}")

            return {"mem_fetched": mem_fetched, "mem_cached": mem_cached,
                    "gcs_fetched": gcs_fetched}

        # ── Dispatch: render active storms concurrently ─────────────
        # Storms are independent (storm-local state + thread-safe count
        # returns), so overlap them to reclaim the vCPU idle time that
        # serial back-to-back rendering wasted during S3/network waits.
        # Wall-clock — and thus Cloud Run Job cost — then scales sub-
        # linearly with active-storm count instead of linearly. Peak
        # memory stays bounded by the global _raw_fetch_semaphore. A storm
        # that raises is logged and skipped so it can't sink the batch.
        from concurrent.futures import ThreadPoolExecutor, as_completed

        total_fetched = total_cached = total_gcs_fetched = 0
        results = []
        concurrency = max(1, min(_PREWARM_STORM_CONCURRENCY, len(storms)))
        if concurrency == 1:
            for s in storms:
                try:
                    results.append(_prewarm_one_storm(s))
                except Exception:
                    print(f"[IR Pre-fetch] {s.get('atcf_id', '?')}: storm prewarm failed")
                    traceback.print_exc()
        else:
            print(f"[IR Pre-fetch] Rendering {len(storms)} storm(s) "
                  f"{concurrency}-at-a-time")
            with ThreadPoolExecutor(max_workers=concurrency) as storm_pool:
                fut_to_storm = {storm_pool.submit(_prewarm_one_storm, s): s
                                for s in storms}
                for fut in as_completed(fut_to_storm):
                    try:
                        results.append(fut.result())
                    except Exception:
                        sid = fut_to_storm[fut].get("atcf_id", "?")
                        print(f"[IR Pre-fetch] {sid}: storm prewarm failed")
                        traceback.print_exc()
        for r in results:
            if not r:
                continue
            total_fetched += r["mem_fetched"]
            total_cached += r["mem_cached"]
            total_gcs_fetched += r["gcs_fetched"]

        # NEXRAD radar pre-fetch retired (2026-06-29): the storm-page radar
        # overlay now pulls the IEM national N0Q reflectivity composite as
        # client-side GL tiles (no server render). _prefetch_nexrad_for_storms
        # is kept below only for the legacy /nexrad endpoints, which the
        # frontend no longer calls. See project_nexrad_gl memory.

        print(f"[IR Pre-fetch] Done — {total_fetched} new PNG frames, "
              f"{total_cached} already cached, "
              f"{total_gcs_fetched} raw Tb frames cached to GCS")

        # Clean up old cached frames from GCS — gated to at most once per
        # hour (via a GCS-persisted marker) to avoid the ~6 Class-A
        # list_blobs ops on every ~10-min prewarm cycle.
        if _cleanup_due():
            _cleanup_old_gcs_frames(storms)
            _cleanup_mark_done()

    except Exception:
        traceback.print_exc()
    finally:
        _prefetch_lock.release()


def _prefetch_nexrad_for_storms(storms: list, frame_times_map: dict):
    """
    Pre-fetch NEXRAD radar frames for active storms near 88D sites.
    Runs after the IR/band pre-fetch. For each storm within 500 km of a
    NEXRAD site, renders ~8 key reflectivity frames spanning the 6h window
    and caches them to GCS.
    """
    try:
        from nexrad_api import (
            NEXRAD_SITES, _haversine_km, _list_scans_s3,
            _read_nexrad_level2, _grid_radar, _render_radar_image,
            _encode_data_uint8, _encode_count_uint8, PRODUCTS,
            _gcs_get_frame, _gcs_put_frame, _cache_put,
        )
    except ImportError:
        return  # nexrad_api not available

    from concurrent.futures import ThreadPoolExecutor, as_completed

    MAX_RANGE_KM = 300
    MAX_KEY_FRAMES = 8
    SEARCH_WINDOW_MIN = 360  # 6 hours
    CONCURRENCY = 2

    total_rendered = 0

    for storm in storms:
        atcf_id = storm["atcf_id"]
        slat = storm["lat"]
        slon = storm["lon"]

        # Find nearby sites (within 500 km)
        nearby = []
        for site_id, (rlat, rlon, name) in NEXRAD_SITES.items():
            dist = _haversine_km(slat, slon, rlat, rlon)
            if dist <= 500:
                nearby.append((site_id, dist))
        if not nearby:
            continue

        nearby.sort(key=lambda x: x[1])
        # Only pre-fetch for the closest site
        site_id = nearby[0][0]
        site_dist = nearby[0][1]

        # Get frame times for this storm
        frame_times = frame_times_map.get(atcf_id, [])
        if not frame_times:
            continue

        # Use the middle frame time as reference for scan search
        mid_dt = frame_times[len(frame_times) // 2]

        # Search for available scans across the full 6h window
        try:
            scans = _list_scans_s3(site_id, mid_dt, window_min=SEARCH_WINDOW_MIN)
        except Exception as e:
            print(f"[Radar Pre-fetch] {atcf_id}/{site_id}: scan search failed: {e}")
            continue

        if not scans:
            continue

        # Sort by time ascending
        scans.sort(key=lambda s: s["scan_time"])

        # Pick ~MAX_KEY_FRAMES evenly spaced scans
        step = max(1, len(scans) // MAX_KEY_FRAMES)
        key_scans = [scans[i] for i in range(0, len(scans), step)]
        if key_scans[-1] != scans[-1]:
            key_scans.append(scans[-1])

        # Filter out scans already in GCS cache
        uncached = []
        for sc in key_scans:
            cached = _gcs_get_frame(site_id, sc["s3_key"], "reflectivity", 0, MAX_RANGE_KM)
            if cached is None:
                uncached.append(sc)

        if not uncached:
            continue

        print(f"[Radar Pre-fetch] {atcf_id}/{site_id} ({site_dist:.0f}km): "
              f"rendering {len(uncached)} uncached of {len(key_scans)} key frames")

        prod_cfg = PRODUCTS["reflectivity"]
        storm_rendered = 0

        def _render_one(scan):
            nonlocal storm_rendered
            s3_key = scan["s3_key"]
            cache_key = f"{site_id}:{s3_key}:reflectivity:0:{MAX_RANGE_KM}:1000"
            try:
                radar = _read_nexrad_level2(s3_key, field=prod_cfg["field"])
                data_2d, count_2d, metadata = _grid_radar(
                    radar, product="reflectivity", sweep=0,
                    grid_spacing_m=1000, max_range_m=MAX_RANGE_KM * 1000,
                )
                radar = None

                image = _render_radar_image(
                    np.flipud(data_2d), prod_cfg["lut"],
                    prod_cfg["vmin"], prod_cfg["vmax"], scale=1
                )
                hover_data = _encode_data_uint8(
                    np.flipud(data_2d), prod_cfg["vmin"], prod_cfg["vmax"]
                )
                hover_count = _encode_count_uint8(np.flipud(count_2d))

                result = {
                    "image": image,
                    **hover_data,
                    **hover_count,
                    "bounds": metadata["bounds"],
                    "site": site_id,
                    "scan_time": metadata["scan_time"],
                    "product": "reflectivity",
                    "tilt": metadata["tilt"],
                    "units": prod_cfg["units"],
                    "label": prod_cfg["label"],
                }

                _cache_put(cache_key, result)
                _gcs_put_frame(site_id, s3_key, "reflectivity", 0, result, MAX_RANGE_KM)
                storm_rendered += 1

                del data_2d, count_2d, image, hover_data, hover_count, result
                gc.collect()
            except Exception as e:
                print(f"[Radar Pre-fetch] {site_id} frame failed: {e}")

        with ThreadPoolExecutor(max_workers=CONCURRENCY) as pool:
            futures = [pool.submit(_render_one, sc) for sc in uncached]
            for fut in as_completed(futures):
                try:
                    fut.result()
                except Exception:
                    pass

        if storm_rendered:
            print(f"[Radar Pre-fetch] {atcf_id}/{site_id}: cached {storm_rendered} radar frames")
        total_rendered += storm_rendered

    if total_rendered:
        print(f"[Radar Pre-fetch] Total: {total_rendered} radar frames cached to GCS")


# Max age for cached frames (hours).  Anything older gets deleted.
_GCS_CACHE_MAX_AGE_HOURS = 24


def _cleanup_old_gcs_frames(active_storms: list):
    """
    Delete rt-v{N} real-time-monitor cached frames older than
    _GCS_CACHE_MAX_AGE_HOURS, plus ALL cached frames for storms no longer
    active. Scoped STRICTLY to the rt-v{N} real-time per-frame prefixes —
    it NEVER touches the global-archive / TC-RADAR IR caches (different
    prefixes), the bundles, the manifest, or any other bucket data.

    Per-prefix path layouts differ in WHERE the ATCF id sits, so each
    target carries the 0-based index of its atcf_id path segment:
      {V}/ir-raw/{atcf}/{pk}/{dt}.json           → idx 2
      {V}/band-raw/{band}/{atcf}/{pk}/{dt}.json   → idx 3
      {V}/ir-webp-merc/{atcf}/{dt}{pos}.webp      → idx 2
      {V}/band{N}-webp/{atcf}/{dt}{pos}.webp      → idx 2

    NOTE: the previous version parsed parts[-2] as the atcf_id, but the
    pk segment sits there now — so it deleted EVERY active-storm frame
    every cycle, forcing a full re-render next cycle (a hidden cost
    driver and the reason render-once frames couldn't persist). It also
    cleaned a stale `ir-jpg/` prefix that no longer exists (the WebP
    frames under ir-webp-merc/band{N}-webp leaked forever). Both fixed.
    """
    bucket = _get_rt_gcs_bucket()
    if bucket is None:
        return

    cutoff = _dt.now(timezone.utc) - timedelta(hours=_GCS_CACHE_MAX_AGE_HOURS)
    cutoff_str = cutoff.strftime("%Y%m%d%H%M")
    active_ids = {s["atcf_id"].upper() for s in active_storms}
    deleted = 0

    targets = [
        (f"{_GCS_RT_VERSION}/ir-raw/", 2),
        (f"{_GCS_RT_VERSION}/band-raw/", 3),
        (f"{_GCS_RT_VERSION}/{_IR_WEBP_PREFIX}/", 2),
    ] + [(f"{_GCS_RT_VERSION}/{_p}/", 2) for _p in _IR_WEBP_PREFIX_OLD]
    for _b in (WV_BAND, SWIR_BAND, VIS_BAND):
        targets.append((f"{_GCS_RT_VERSION}/band{_b}-webp/", 2))

    for prefix, atcf_idx in targets:
        try:
            blobs = list(bucket.list_blobs(prefix=prefix, max_results=10000))
        except Exception:
            continue

        for blob in blobs:
            try:
                parts = blob.name.split("/")
                if len(parts) <= atcf_idx:
                    continue
                filename = parts[-1]
                # Leading 12 digits of the filename are the scan time
                # ("YYYYMMDDHHMM"); a trailing position suffix (.json /
                # {pos}.webp) follows. Bail on any unexpected name.
                dt_part = filename[:12]
                if not (len(dt_part) == 12 and dt_part.isdigit()):
                    continue
                atcf_id = parts[atcf_idx].upper()
                # Safety net: a real ATCF id is alphanumeric (e.g.
                # WP062026). A misparse landing on a pk ("20.3_128.4_r10.0")
                # contains '.'/'_' — never delete based on that, so a path-
                # shape change can't silently nuke the cache again.
                if not atcf_id.isalnum():
                    continue
                if dt_part < cutoff_str or atcf_id not in active_ids:
                    blob.delete()
                    deleted += 1
            except Exception:
                continue

    if deleted:
        print(f"[GCS Cleanup] Deleted {deleted} old cached frames "
              f"(cutoff: {cutoff_str}, active storms: {len(active_ids)})")


# ── Cross-instance shared storm cache ────────────────────────────────────
# _poll_active_storms is EXPENSIVE and, worse, expensive per INSTANCE: each
# Cloud Run instance holds its own in-memory _active_storms_cache and
# _last_poll_time, so every instance independently re-runs the whole poll
# every _STORM_CACHE_TTL. The dominant cost is not network — it is parsing
# ~59 MB of decompressed NHC A-deck text (23 files) line by line, which is
# CPU-bound and so does not parallelize usefully under the GIL.
#
# This shares the RESULT (a few KB of JSON) through GCS: whichever instance
# polls first publishes it, and every other instance adopts it with a single
# small read instead of repeating the parse. Freshness is UNCHANGED — the
# adopted result carries the original poll's timestamp, so it expires on
# exactly the same schedule the local cache would have.
#
# Deliberately lock-free: no lease, no compare-and-swap. If two instances
# find it stale at the same moment they both poll, which is exactly what
# happens today — never worse. Every path is best-effort; any GCS error
# falls through to a normal local poll.
_STORM_CACHE_GCS_KEY = f"{_GCS_RT_VERSION}/storm-cache/active-storms.json"


def _gcs_storm_cache_get() -> dict:
    """Read the shared poll result. {} on miss/any error.

    Failures are LOGGED, not swallowed: a silent {} here is indistinguishable
    from "nothing published yet", and that ambiguity made a live adoption
    failure impossible to diagnose from the outside.
    """
    bucket = _get_rt_gcs_bucket()
    if bucket is None:
        print("[IR Monitor] shared storm-cache get: no GCS bucket "
              f"(GCS_IR_CACHE_BUCKET={_GCS_IR_CACHE_BUCKET!r})")
        return {}
    try:
        # Generous timeout on purpose. On a COLD instance this is the first
        # GCS call in the process, so it also pays storage.Client() setup and
        # a metadata-server auth-token fetch — which can blow a short timeout,
        # silently fail, and drop us into a full poll precisely on a new
        # instance, i.e. the case adoption exists to help. Waiting a few
        # seconds for a 688-byte object always beats a 20-40s poll.
        data = bucket.blob(_STORM_CACHE_GCS_KEY).download_as_bytes(timeout=20)
        d = json.loads(data)
        if not isinstance(d, dict):
            print(f"[IR Monitor] shared storm-cache get: not a dict ({type(d).__name__})")
            return {}
        return d
    except Exception as ex:
        print(f"[IR Monitor] shared storm-cache get failed "
              f"({type(ex).__name__}: {ex}) key={_STORM_CACHE_GCS_KEY}")
        return {}


def _gcs_storm_cache_put(storms: list, updated_utc: str, count_by_basin: dict):
    """Publish this instance's poll result for the others to adopt."""
    bucket = _get_rt_gcs_bucket()
    if bucket is None:
        return
    try:
        body = json.dumps({
            "polled_at": time.time(),
            "storms": storms,
            "updated_utc": updated_utc,
            "count_by_basin": count_by_basin,
        }, default=str).encode("utf-8")
        blob = bucket.blob(_STORM_CACHE_GCS_KEY)
        # MUST override the cache header. This bucket is publicly readable, and
        # GCS applies a DEFAULT `Cache-Control: public, max-age=3600` to public
        # objects that don't set one. Readers then get copies up to an HOUR old
        # — observed live at 531s and 2078s — which always exceeds
        # _STORM_CACHE_TTL, so every adopt was rejected and every instance
        # polled anyway. That silently made this whole cache a no-op.
        blob.cache_control = "no-store"
        blob.upload_from_string(
            body, content_type="application/json", timeout=10)
    except Exception as ex:
        print(f"[IR Monitor] shared storm-cache put failed: {ex}")


def _adopt_shared_storm_cache(max_age: float = _STORM_CACHE_TTL) -> bool:
    """Adopt a shared poll result no older than max_age into this instance's memory.

    True  → adopted; caller must NOT poll.
    False → nothing usable; caller polls as before.
    """
    global _last_poll_time, _storm_poll_degraded
    shared = _gcs_storm_cache_get()
    if not shared:
        return False           # already logged by the getter
    polled_at = shared.get("polled_at")
    if not isinstance(polled_at, (int, float)):
        print(f"[IR Monitor] shared storm-cache: bad polled_at ({polled_at!r}) — polling")
        return False
    age = time.time() - polled_at
    # Reject the future (clock skew) and anything already expired.
    if age < 0 or age > max_age:
        print(f"[IR Monitor] shared storm-cache: age {age:.0f}s outside "
              f"(0, {max_age:.0f}] — polling")
        return False
    storms = shared.get("storms")
    if not isinstance(storms, list):
        print(f"[IR Monitor] shared storm-cache: storms not a list "
              f"({type(storms).__name__}) — polling")
        return False
    with _active_storms_lock:
        _active_storms_cache["storms"] = storms
        _active_storms_cache["updated_utc"] = shared.get("updated_utc") or ""
        _active_storms_cache["count_by_basin"] = shared.get("count_by_basin") or {}
        # Shared copies are only ever published from clean polls.
        _storm_poll_degraded = False
    for st in storms:
        sid = str(st.get("atcf_id", "")).upper() if isinstance(st, dict) else ""
        if sid:
            _storm_last_ok[sid] = max(_storm_last_ok.get(sid, 0), polled_at)
    # Inherit the ORIGINAL poll time, not now — otherwise adopting would
    # silently extend freshness past the TTL and the data could coast.
    _last_poll_time = polled_at
    print(f"[IR Monitor] Adopted shared storm cache: {len(storms)} storm(s), "
          f"{age:.0f}s old (skipped local poll)")
    return True


# Single-flight guard for the storm re-poll. A full poll takes 60-70 s, and
# _ensure_fresh_cache() runs at the top of ~15 endpoints — without this, every
# request that lands while a poll is in flight sees the old _last_poll_time and
# starts ANOTHER poll (logs 2026-09-22: 4 concurrent polls within 0.5 s, and 5
# back-to-back across 70 s), and each of those requests waits the full minute.
_poll_flight_lock = threading.Lock()
# While a refresh is in flight, other requests serve the cached list rather
# than queueing behind it — as long as it is younger than this. Past it (or on
# a cold instance with no list at all) they wait for the one poll instead.
_STORM_STALE_SERVE_MAX = 1800


def _refresh_storm_cache(max_age: float, wait: bool) -> None:
    """Adopt another instance's result or re-poll, if the cache is older than
    max_age — at most one refresh per instance at a time. wait=False returns
    immediately when another refresh already holds the lock."""
    if not _poll_flight_lock.acquire(blocking=wait):
        return
    try:
        if time.time() - _last_poll_time <= max_age:
            return   # a refresh finished while we waited for the lock
        # Another instance may have already done this work — adopting its
        # result costs one small GCS read instead of a full re-poll. A cold
        # instance (nothing in memory) takes it even if stale, up to
        # _STORM_STALE_SERVE_MAX: its waiting callers get an answer now, and the
        # next request does the single-flight refresh while serving that copy.
        cold = _last_poll_time == 0.0
        try:
            if _adopt_shared_storm_cache(
                    _STORM_STALE_SERVE_MAX if cold else _STORM_CACHE_TTL):
                return
        except Exception:
            traceback.print_exc()   # never let the shared path block a poll
        try:
            _poll_active_storms()
        except Exception:
            traceback.print_exc()
    finally:
        _poll_flight_lock.release()


def _ensure_fresh_cache():
    """If the cache is stale (older than TTL), re-poll — single-flight, with
    the other callers served the stale list while it runs."""
    age = time.time() - _last_poll_time
    if age <= _STORM_CACHE_TTL:
        return
    _refresh_storm_cache(_STORM_CACHE_TTL, wait=age > _STORM_STALE_SERVE_MAX)


# ---------------------------------------------------------------------------
# Background Storm Refresh Thread
# ---------------------------------------------------------------------------
# Proactively refreshes the active storms cache on a fixed interval so that
# no user request ever has to wait for NHC/JTWC polling.  The /warmup
# endpoint in tc_radar_api.py also calls refresh_active_storms_cache()
# as a belt-and-suspenders approach (Cloud Scheduler every 5 min).

_bg_refresh_stop = threading.Event()


def _background_storm_refresh():
    """Daemon thread: refresh active storms cache every _STORM_CACHE_TTL seconds."""
    # Small initial delay to let the app finish startup before first poll
    _bg_refresh_stop.wait(10)
    while not _bg_refresh_stop.is_set():
        try:
            _poll_active_storms()
            print("[IR Monitor] Background refresh completed")
        except Exception:
            traceback.print_exc()
        _bg_refresh_stop.wait(_STORM_CACHE_TTL)


def start_background_refresh():
    """Start the background storm refresh thread.  Called once at app startup.

    No-op when _INLINE_PREWARM is False: the API then runs cpu-throttled, where
    daemon threads get no CPU between requests anyway. Storm-cache refresh is
    driven by the /warmup Cloud Scheduler ping (refresh_active_storms_cache),
    and the render pipeline runs in the standalone prewarm Cloud Run Job.
    """
    if not _INLINE_PREWARM:
        print("[IR Monitor] Inline prewarm disabled (IR_INLINE_PREWARM=0) — "
              "background refresh thread NOT started; warmup cron + prewarm job drive refresh")
        return
    t = threading.Thread(target=_background_storm_refresh, daemon=True,
                         name="storm-refresh")
    t.start()
    print("[IR Monitor] Background storm refresh thread started "
          f"(interval={_STORM_CACHE_TTL}s)")


def refresh_active_storms_cache():
    """
    Exported helper for the /warmup endpoint.
    Forces an immediate cache refresh if the cache is older than 60 seconds
    (avoids double-polling when the background thread just ran).
    Returns summary dict for the warmup response.
    """
    # Prefer another instance's recent result over repeating the work (handled
    # in _refresh_storm_cache). If a request-driven refresh is already running
    # on this instance, don't start a second one — report the current cache.
    _refresh_storm_cache(60, wait=False)

    with _active_storms_lock:
        return {
            "storm_count": len(_active_storms_cache["storms"]),
            "updated_utc": _active_storms_cache["updated_utc"],
            "count_by_basin": dict(_active_storms_cache["count_by_basin"]),
        }


def _latest_ir_webp(atcf_id: str):
    """Return (webp_bytes, dt_str) for the newest cached Mercator IR WebP frame
    of `atcf_id`, or (None, None). This REUSES the frame _prefetch_ir_frames
    already rendered + uploaded this cycle (ir-webp-merc/...) so the OG card
    needs no extra S3 fetch or reprojection — just one Class-A LIST + one GET.

    Frame keys are '{ver}/ir-webp-merc/{ATCF}/{dt_str}{pos}.webp' with a
    fixed-width dt_str ('YYYYMMDDHHMM') leading the basename, so the
    lexicographic max over the key set is the chronologically newest frame."""
    bucket = _get_rt_gcs_bucket()
    if bucket is None:
        return None, None
    keys = _gcs_rt_list_keys(f"{_GCS_RT_VERSION}/{_IR_WEBP_PREFIX}/{atcf_id.upper()}/")
    if not keys:
        return None, None
    latest = max(keys)
    try:
        data = bucket.blob(latest).download_as_bytes(timeout=15)
    except Exception as ex:
        print(f"[Prewarm] OG card frame fetch failed ({latest}): {ex}")
        return None, None
    base = latest.rsplit("/", 1)[-1]
    dstr = base[:12] if len(base) >= 12 and base[:12].isdigit() else None
    return data, dstr


def _build_and_upload_og_card(storms):
    """Render the dynamic social OG card and upload it to the stable public
    key (_OG_CARD_KEY). Count-adaptive: with exactly one active storm the card
    features its live IR image plus vitals; with two or more it shows a roster
    of every active system over the strongest storm's IR backdrop; with none it
    falls back to a branded card. Best-effort — any failure is logged and
    swallowed so it never breaks the prewarm cycle.

    COST: effectively free. The card REUSES the Mercator IR WebP that
    _prefetch_ir_frames already rendered + uploaded for the most-intense storm
    this cycle (_latest_ir_webp → one LIST + one ~60 KB GET), so there is NO
    extra S3 fetch or reprojection in the normal path — only a brand-new storm
    with no cached frame yet triggers a one-off direct fetch. Regeneration is
    still throttled to ~every OG_CARD_INTERVAL_MIN (default 30) min — the same
    scan-grid wall-clock idiom _prefetch_ir_frames uses for the Vis band — to
    keep Class-A LIST + render/upload churn down. The card is (re)generated
    immediately when the GCS object is missing (first run / recovery), so the
    throttle never leaves the og:image URL dangling.

    The render logic lives in og_refresh so the standalone hourly ogcard_job
    (which must NOT import this heavy module) shares it. This call passes the
    _latest_ir_webp fast-path locator so the prewarm cycle still reuses its
    freshly-rendered frame; the standalone job omits it and fetches directly."""
    import og_refresh
    interval = int(os.environ.get("OG_CARD_INTERVAL_MIN", "30"))
    og_refresh.build_and_upload_og_card(
        storms, bucket=_get_rt_gcs_bucket(), og_key=_OG_CARD_KEY,
        ir_webp_locator=_latest_ir_webp, interval_min=interval, force=False)


def run_prewarm_cycle():
    """
    Run one full prewarm cycle SYNCHRONOUSLY (poll storms, then render + upload
    all IR/WV/SWIR/Vis frames, build bundles, prefetch NEXRAD, clean old GCS
    frames). This is the entry point for the standalone prewarm Cloud Run Job
    (prewarm_job.py), which replaces the in-process prewarm daemon so the API
    can run cpu-throttled. Returns a summary dict.
    """
    global _last_prefetch_time
    t0 = time.time()
    # Publish the live cache version so the frontend tracks server-side
    # bumps instead of freezing on a stale old-version bundle. Done every
    # cycle (even with no storms) so the discovery file always exists.
    _gcs_rt_version_put()
    storms = _poll_active_storms(spawn_prefetch=False)
    if not storms:
        print("[Prewarm Job] No active storms — nothing to render")
        _build_and_upload_og_card([])  # branded off-season fallback card
        return {"storm_count": 0, "elapsed_sec": round(time.time() - t0, 1)}

    print(f"[Prewarm Job] Rendering frames for {len(storms)} active storm(s)…")
    _last_prefetch_time = time.time()
    _prefetch_ir_frames(list(storms))
    _build_and_upload_og_card(list(storms))  # live social OG card (most-intense)
    elapsed = round(time.time() - t0, 1)
    print(f"[Prewarm Job] Cycle complete in {elapsed}s for {len(storms)} storm(s)")
    return {
        "storm_count": len(storms),
        "elapsed_sec": elapsed,
        "atcf_ids": [s["atcf_id"] for s in storms],
    }


# ---------------------------------------------------------------------------
# Endpoints
# ---------------------------------------------------------------------------

@router.get("/active-storms")
def get_active_storms(if_none_match: Optional[str] = Header(default=None)):
    """
    Return all currently active tropical cyclones worldwide.
    Data sourced from NHC ATCF A-deck (ATL + EPAC) and JTWC B-deck (WPAC, IO, SHEM).
    Results are cached for 10 minutes; ETag/304 short-circuits unchanged polls.

    Each storm's `category` is wind-based (TD/TS/C1-C5). `classification` is
    the agency's own class when known, else null: NHC's CurrentStorms.json
    code (TD, STD, TS, STS, HU, PTC = post-tropical, PC = potential TC), or the
    JTWC warning heading mapped to the same codes (plus TY, STY, TC).
    """
    _ensure_fresh_cache()

    with _active_storms_lock:
        data = {
            "storms": list(_active_storms_cache["storms"]),
            "updated_utc": _active_storms_cache["updated_utc"],
            "count_by_basin": dict(_active_storms_cache["count_by_basin"]),
        }
        degraded = _storm_poll_degraded

    # ETag derived from updated_utc + storm count (cache rebuild → new ETag).
    # Cheap to compute and stable so long as the cache hasn't changed.
    etag_seed = f"{data['updated_utc']}|{len(data['storms'])}"
    etag = '"' + hashlib.sha1(etag_seed.encode("utf-8")).hexdigest()[:16] + '"'

    # stale-while-revalidate lets the Cloudflare edge serve the last-good copy
    # INSTANTLY while it refreshes in the background, so a visitor never waits on
    # a cold Cloud Run origin (min=0) doing a synchronous NHC/JTWC poll. max-age
    # matches the internal poll TTL (_STORM_CACHE_TTL=300); stale-if-error keeps
    # the pill populated even if the origin is mid-cold-start or briefly down.
    _ACTIVE_STORMS_CC = (
        "public, max-age=300, stale-while-revalidate=600, stale-if-error=86400")
    if degraded:
        # Partial upstream failure this poll (storms carried forward or a
        # listing down): don't let the edge pin this copy for 5+ minutes.
        _ACTIVE_STORMS_CC = "no-store"

    if if_none_match and if_none_match.strip() == etag:
        return Response(
            status_code=304,
            headers={"ETag": etag, "Cache-Control": _ACTIVE_STORMS_CC},
        )

    return JSONResponse(
        content=data,
        headers={
            "Cache-Control": _ACTIVE_STORMS_CC,
            "ETag": etag,
        },
    )


@router.get("/season-summary")
def get_season_summary():
    """
    Return current-year season statistics per basin with climatological comparison.
    Uses IBTrACS archive for historical counts/ACE and 30-year (1991-2020) averages.
    Active-now counts are merged from the live active-storms cache.
    """
    if not _ibtracs_storms:
        raise HTTPException(status_code=503, detail="IBTrACS data not loaded")

    summary = _compute_season_summary()
    return JSONResponse(
        content=summary,
        headers={"Cache-Control": "public, max-age=300"},
    )


# ---------------------------------------------------------------------------
# Recent storms (active + recently-dissipated) — drives the RT Monitor's
# Subseasonal-tab Hovmöller TC overlay so users see storms like Sinlaku
# that just dissipated, not only those currently active.
# ---------------------------------------------------------------------------

# Cache the result to avoid re-scanning ATCF dirs on every page load.
# 15 min is sensible since deck files refresh every 6 h.
_recent_storms_cache: dict = {"days": None, "data": None, "ts": 0.0}
_recent_storms_lock = threading.Lock()
_RECENT_STORMS_TTL = 15 * 60


def _list_recent_atcf_ids(days_back: int) -> list:
    """Discover ATCF IDs for recently active or dissipated storms.
    Pulls from NHC btk (best-track) + JTWC b-deck directory listings.
    Returns sorted unique list of lowercase ATCF IDs."""
    now = _dt.now(timezone.utc)
    cutoff = now - timedelta(days=days_back)
    ids = set()

    # NHC btk dir keeps b-deck files for current-year ATL/EP/CP storms.
    text = _http_get(NHC_BDECK_BASE + "/", timeout=10) or ""
    for m in re.finditer(r'b((?:al|ep|cp)\d{2}\d{4})\.dat', text, re.IGNORECASE):
        ids.add(m.group(1).lower())

    # Also scrape NHC aid_public (a-deck) in case btk hasn't caught up
    # yet for a storm that just transitioned from invest to named.
    text = _http_get(NHC_ATCF_BASE + "/", timeout=10) or ""
    for m in re.finditer(r'a((?:al|ep|cp)\d{2}\d{4})\.dat', text, re.IGNORECASE):
        ids.add(m.group(1).lower())

    # JTWC b-deck listings (current + prior year if straddling Jan-Mar).
    for source_name, base_url in JTWC_SOURCES:
        listing = (f"{base_url}/{now.year}/" if source_name == "ucar"
                   else f"{base_url}/")
        text = _http_get(listing, timeout=10) or ""
        if not text:
            continue
        for yr in (now.year, now.year - 1 if now.month <= 3 else None):
            if yr is None:
                continue
            pattern = rf'b((?:io|sh|wp|ep|cp)\d{{2}}{yr})\.dat'
            for m in re.finditer(pattern, text, re.IGNORECASE):
                sid = m.group(1).lower()
                if sid[:2].upper() not in _NHC_BASINS:
                    ids.add(sid)
        # SH ids carry the season's END year: from July on the running season's
        # storms are next year's numbers (UCAR keeps them in the next year's folder)
        if now.month >= 7:
            nxt = now.year + 1
            ntext = (_http_get(f"{base_url}/{nxt}/", timeout=10) or ""
                     if source_name == "ucar" else text)
            for m in re.finditer(rf'b(sh\d{{2}}{nxt})\.dat', ntext, re.IGNORECASE):
                ids.add(m.group(1).lower())
        if ids:
            break  # one JTWC source succeeded; no need to try fallback

    # Drop obviously-stale older-year IDs unless cutoff includes them.
    cutoff_year = cutoff.year
    return sorted(
        s for s in ids
        if int(s[-4:]) >= cutoff_year
    )


def _fetch_deck_text(atcf_id: str) -> Optional[str]:
    """Fetch raw b-deck (or a-deck fallback) text for an ATCF ID.
    Used by /recent-storms for name extraction — _extract_storm_name
    needs the raw CSV rather than the parsed-record list."""
    sid = atcf_id.lower()
    # NHC btk path
    text = _http_get(f"{NHC_BDECK_BASE}/b{sid}.dat")
    if text:
        return text
    # JTWC b-deck — try both source URLs
    for source_name, base_url in JTWC_SOURCES:
        yr = int(sid[-4:])
        url = (f"{base_url}/{yr}/b{sid}.dat" if source_name == "ucar"
               else f"{base_url}/b{sid}.dat")
        text = _http_get(url)
        if text:
            return text
    # Last resort: aid_public a-deck
    text = _http_get(f"{NHC_ATCF_BASE}/a{sid}.dat")
    return text


def _build_recent_storm_track(atcf_id: str, days_back: int) -> Optional[dict]:
    """Fetch + filter a storm's full track to the last N days.
    Returns None if no fixes in the lookback window."""
    text = _fetch_deck_text(atcf_id)
    if not text:
        return None
    records = []
    for line in text.strip().split("\n"):
        rec = _parse_adeck_line(line)
        if rec:
            records.append(rec)
    if not records:
        records = _fetch_adeck(atcf_id)  # JTWC carq fallback if btk gave 0 valid lines
    if not records:
        return None
    name = _extract_storm_name(text)
    cutoff = _dt.now(timezone.utc) - timedelta(days=days_back)
    # tau=0 = analyzed/best-track position (not a forecast). Prefer
    # BEST > CARQ > JTWC > OFCL when multiple techniques report the
    # same datetime (best-track is post-storm, generally cleanest).
    priority = {"BEST": 3, "CARQ": 2, "JTWC": 1, "OFCL": 0}
    by_dt = {}
    for r in records:
        if r["tau"] != 0 or r["datetime"] < cutoff:
            continue
        key = r["datetime"]
        existing = by_dt.get(key)
        if not existing or priority.get(r["tech"], -1) > priority.get(existing["tech"], -1):
            by_dt[key] = r
    if not by_dt:
        return None
    track = sorted(by_dt.values(), key=lambda r: r["datetime"])
    latest = track[-1]
    now = _dt.now(timezone.utc)
    # Fallback only — _build_recent_storms overrides `active` from the live
    # active-storms list when one is available. Fixes are 6-hourly but the
    # deck files post them 3-6+ h after synoptic time (JTWC can lag more), so
    # the old 6-h cutoff flagged live storms "dissipated" for part of every
    # cycle (In-Fa at 115 kt, 2026-10-31).
    dissipated = (now - latest["datetime"]).total_seconds() > 12 * 3600
    return {
        "atcf_id": atcf_id.upper(),
        "name": name,                    # may be None for early/unnamed systems
        "basin": latest["basin"],
        "lat": latest["lat"],
        "lon": latest["lon"],
        "vmax_kt": latest.get("vmax_kt"),
        "active": not dissipated,
        "last_fix_utc": latest["datetime"].strftime("%Y-%m-%dT%H:%M:%SZ"),
        "track": [
            {
                "time": r["datetime"].strftime("%Y-%m-%dT%H:%M:%SZ"),
                "lat": r["lat"], "lon": r["lon"],
                "vmax_kt": r.get("vmax_kt"),
            } for r in track
        ],
    }


def _attach_storm_names(entries: list) -> None:
    """Fill in any missing names from the active-storms cache. Each
    entry already tries to extract its own name from the deck file
    (column 27); this is just a fallback for storms whose deck file
    has UNNAMED in that field but who are known via the live cache."""
    with _active_storms_lock:
        by_id = {s["atcf_id"].upper(): s.get("name")
                 for s in _active_storms_cache.get("storms", [])}
    for e in entries:
        if not e.get("name") and e["atcf_id"] in by_id:
            e["name"] = by_id[e["atcf_id"]]


# Stale-while-revalidate for /recent-storms. A miss used to rebuild the
# whole list INSIDE the request: ~60 storms' NHC/JTWC deck files, measured
# 7.7 s live (2026-10-31), so whoever opened the Subseasonal tab after the
# 15-min TTL lapsed waited that long for the Hovmöller's TC tracks — and so
# did the first visitor on every new instance. Now the last result is served
# at once (memory, else the shared GCS copy) and one background thread per
# instance rebuilds it; a request builds synchronously only when no copy
# exists anywhere. Same rebuild work and cadence as before, off the request.
_RECENT_STORMS_STALE_MAX = 24 * 3600      # never serve a copy older than this
_recent_storms_refreshing = False


def _recent_storms_gcs_key(days: int) -> str:
    return f"{_GCS_RT_VERSION}/storm-cache/recent-storms-{days}d.json"


def _recent_storms_gcs_get(days: int):
    """Shared copy from GCS as (payload, built_at) or (None, 0). Best effort."""
    bucket = _get_rt_gcs_bucket()
    if bucket is None:
        return None, 0.0
    try:
        d = json.loads(bucket.blob(_recent_storms_gcs_key(days)).download_as_bytes(timeout=10))
        if isinstance(d, dict) and isinstance(d.get("payload"), dict):
            return d["payload"], float(d.get("built_at") or 0)
    except Exception as ex:
        print(f"[recent-storms] shared copy get failed ({type(ex).__name__}: {ex})")
    return None, 0.0


def _recent_storms_gcs_put(days: int, payload: dict, built_at: float):
    bucket = _get_rt_gcs_bucket()
    if bucket is None:
        return
    try:
        blob = bucket.blob(_recent_storms_gcs_key(days))
        # no-store: GCS otherwise applies a default public max-age=3600 to
        # this public bucket and readers get hour-old copies (see
        # _gcs_storm_cache_put).
        blob.cache_control = "no-store"
        blob.upload_from_string(json.dumps({"built_at": built_at, "payload": payload}, default=str),
                                content_type="application/json", timeout=10)
    except Exception as ex:
        print(f"[recent-storms] shared copy put failed ({type(ex).__name__}: {ex})")


def _live_active_ids():
    """ATCF ids on the live active-storms list — the one the RT header counts —
    from this instance's poll or the shared copy, or None when neither is under
    an hour old. Keeps "active" on the Hovmöller in step with the header."""
    with _active_storms_lock:
        if _active_storms_cache.get("updated_utc") and time.time() - _last_poll_time < 3600:
            return {str(s.get("atcf_id", "")).upper() for s in _active_storms_cache["storms"]}
    shared = _gcs_storm_cache_get()
    polled_at = shared.get("polled_at") if shared else None
    if (isinstance(polled_at, (int, float)) and 0 <= time.time() - polled_at < 3600
            and isinstance(shared.get("storms"), list)):
        return {str(s.get("atcf_id", "")).upper() for s in shared["storms"] if isinstance(s, dict)}
    return None


def _build_recent_storms(days: int) -> dict:
    ids = _list_recent_atcf_ids(days)
    # Each storm's track is built from up to ~4 sequential HTTP fetches to
    # NHC/JTWC deck files. Done serially over N storms that stacks into 10+ s
    # and the TC overlay shows up late on the Subseasonal tab. The fetches are
    # independent and I/O-bound, so fan them out — same total work (identical
    # requests + parsing), just concurrent, so no extra compute cost.
    entries = []
    if ids:
        from concurrent.futures import ThreadPoolExecutor, as_completed

        def _build_safe(atcf_id):
            try:
                return _build_recent_storm_track(atcf_id, days)
            except Exception as e:
                print(f"[recent-storms] {atcf_id} failed: {e}")
                return None

        with ThreadPoolExecutor(max_workers=min(10, len(ids))) as pool:
            futures = [pool.submit(_build_safe, sid) for sid in ids]
            for fut in as_completed(futures):
                entry = fut.result()
                if entry:
                    entries.append(entry)
    _attach_storm_names(entries)
    live = _live_active_ids()
    if live is not None:
        for e in entries:
            e["active"] = e["atcf_id"] in live
    entries.sort(key=lambda s: s["last_fix_utc"], reverse=True)
    return {
        "storms": entries,
        "lookback_days": days,
        "updated_utc": _dt.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ"),
        "count": len(entries),
    }


def _rebuild_recent_storms(days: int):
    """Build, then publish to this instance's memory and the shared copy."""
    built_at = time.time()
    payload = _build_recent_storms(days)
    with _recent_storms_lock:
        _recent_storms_cache.update({"days": days, "data": payload, "ts": built_at})
    _recent_storms_gcs_put(days, payload, built_at)
    return payload


def _refresh_recent_storms_bg(days: int):
    """Single-flight background rebuild (one per instance at a time)."""
    global _recent_storms_refreshing
    with _recent_storms_lock:
        if _recent_storms_refreshing:
            return
        _recent_storms_refreshing = True

    def _run():
        global _recent_storms_refreshing
        try:
            _rebuild_recent_storms(days)
        except Exception as ex:
            print(f"[recent-storms] background rebuild failed: {ex}")
        finally:
            with _recent_storms_lock:
                _recent_storms_refreshing = False

    threading.Thread(target=_run, name="recent-storms-refresh", daemon=True).start()


@router.get("/recent-storms")
def get_recent_storms(days: int = Query(60, ge=1, le=120,
                                         description="Lookback window in days")):
    """All storms with at least one fix in the last N days (active +
    recently-dissipated). Includes the full track in the window so the
    RT Monitor's Subseasonal tab can plot (time, lon) trajectories on
    the Hovmöllers — i.e. show whether each storm rode a Kelvin or MJO
    envelope through its lifetime."""
    hdrs = {"Cache-Control": "public, max-age=600"}
    now = time.time()
    with _recent_storms_lock:
        cached = _recent_storms_cache
        have = cached["days"] == days and cached["data"] is not None
        data, ts = (cached["data"], cached["ts"]) if have else (None, 0.0)
    if data is not None and now - ts < _RECENT_STORMS_STALE_MAX:
        if now - ts >= _RECENT_STORMS_TTL:
            _refresh_recent_storms_bg(days)        # serve stale, rebuild behind
        return JSONResponse(content=data, headers=hdrs)

    # Nothing usable in this instance (cold start): adopt the shared copy.
    shared, built_at = _recent_storms_gcs_get(days)
    if shared is not None and now - built_at < _RECENT_STORMS_STALE_MAX:
        with _recent_storms_lock:
            _recent_storms_cache.update({"days": days, "data": shared, "ts": built_at})
        if now - built_at >= _RECENT_STORMS_TTL:
            _refresh_recent_storms_bg(days)
        return JSONResponse(content=shared, headers=hdrs)

    # No copy anywhere: build in the request (first ever / after a version bump).
    return JSONResponse(content=_rebuild_recent_storms(days), headers=hdrs)


@router.get("/storm/{atcf_id}/ir")
def get_storm_ir(
    atcf_id: str,
    product: str = Query("enhanced_ir", description="IR product type"),
    lookback_hours: float = Query(6.0, ge=1, le=24, description="Hours of lookback"),
    radius_deg: float = Query(10.0, ge=1.0, le=12.0, description="Cutout radius in degrees"),
    interval_min: int = Query(30, ge=10, le=60, description="Minutes between frames"),
):
    """
    Fetch storm-centered IR animation frames from geostationary satellite.
    Returns array of base64-encoded PNG frames with timestamps.
    Automatically selects GOES-East/West or Himawari based on storm longitude.
    """
    # Find the storm in the active list
    _ensure_fresh_cache()
    storm = None
    with _active_storms_lock:
        for s in _active_storms_cache["storms"]:
            if s["atcf_id"].upper() == atcf_id.upper():
                storm = dict(s)
                break

    if not storm:
        raise HTTPException(status_code=404, detail=f"Storm {atcf_id} not found in active list")

    center_lat = storm["lat"]
    center_lon = storm["lon"]
    box_deg = radius_deg * 2

    # Use current UTC as the end time so imagery is always fresh.
    # The last_fix_utc from JTWC/NHC can be hours old between advisories.
    center_dt = _dt.now(timezone.utc)

    frame_times = build_frame_times(center_dt, lookback_hours, interval_min)

    # Fetch frames (oldest first for animation order)
    frames = []
    for target_dt in reversed(frame_times):
        # Check cache
        cache_key = (atcf_id.upper(), target_dt.strftime("%Y%m%d%H%M"))
        with _ir_frame_cache_lock:
            if cache_key in _ir_frame_cache:
                _ir_frame_cache.move_to_end(cache_key)
                frames.append(_ir_frame_cache[cache_key])
                continue

        frame = fetch_ir_frame(center_lat, center_lon, target_dt, box_deg)
        if frame:
            frames.append(frame)
            # Cache the frame
            with _ir_frame_cache_lock:
                _ir_frame_cache[cache_key] = frame
                while len(_ir_frame_cache) > _IR_FRAME_CACHE_MAX:
                    _ir_frame_cache.popitem(last=False)

    if not frames:
        raise HTTPException(
            status_code=502,
            detail="Could not retrieve any IR frames (satellite data may be temporarily unavailable)",
        )

    return JSONResponse(
        content={"frames": frames, "storm": storm},
        headers={"Cache-Control": "public, max-age=180, s-maxage=600, stale-while-revalidate=120"},
    )


@router.get("/storm/{atcf_id}/ir-raw")
def get_storm_ir_raw(
    atcf_id: str,
    lookback_hours: float = Query(6.0, ge=1, le=24, description="Hours of lookback"),
    radius_deg: float = Query(10.0, ge=1.0, le=12.0, description="Cutout radius in degrees"),
    interval_min: int = Query(30, ge=10, le=60, description="Minutes between frames"),
):
    """
    Fetch storm-centered IR frames as raw Tb uint8 data for client-side colormap rendering.
    Returns base64-encoded uint8 arrays instead of pre-rendered PNGs.
    """
    _ensure_fresh_cache()
    storm = None
    with _active_storms_lock:
        for s in _active_storms_cache["storms"]:
            if s["atcf_id"].upper() == atcf_id.upper():
                storm = dict(s)
                break

    if not storm:
        raise HTTPException(status_code=404, detail=f"Storm {atcf_id} not found in active list")

    center_lat = storm["lat"]
    center_lon = storm["lon"]
    box_deg = radius_deg * 2

    # Use current UTC so imagery is always fresh (not anchored to stale advisory time)
    center_dt = _dt.now(timezone.utc)

    frame_times = build_frame_times(center_dt, lookback_hours, interval_min)

    frames = []
    half = box_deg / 2.0
    for target_dt in reversed(frame_times):
        dt_str = target_dt.strftime("%Y%m%d%H%M")
        ilat, ilon = _interp_pos_at(atcf_id, target_dt, center_lat, center_lon)

        # Check GCS cache first (interpolated-position key — see _pos_key docs)
        cached = _gcs_rt_get(atcf_id.upper(), dt_str,
                            lat=ilat, lon=ilon, radius_deg=radius_deg)
        if cached is not None:
            frames.append(cached)
            continue

        raw = fetch_ir_tb_raw(ilat, ilon, target_dt, box_deg,
                              max_substitution_min=_ANIM_MAX_SUBSTITUTION_MIN,
                              select_lon=center_lon)
        if raw and raw.get("tb") is not None:
            tb = raw["tb"]
            # Encode as uint8: 0 = invalid, 1-255 = Tb range
            arr = np.asarray(tb, dtype=np.float32)
            mask = ~np.isfinite(arr) | (arr <= 0)
            scaled = np.clip((arr - _TB_VMIN) * _TB_SCALE + 1, 1, 255)
            scaled[mask] = 0
            encoded = scaled.astype(np.uint8)

            frame_result = {
                "tb_data": base64.b64encode(encoded.tobytes()).decode("ascii"),
                "tb_rows": encoded.shape[0],
                "tb_cols": encoded.shape[1],
                "tb_vmin": _TB_VMIN,
                "tb_vmax": _TB_VMAX,
                "datetime_utc": raw["datetime_utc"],
                "satellite": raw.get("satellite", ""),
                "bounds": raw.get("bounds", [
                    [ilat - half, ilon - half],
                    [ilat + half, ilon + half],
                ]),
            }
            frames.append(frame_result)

            # Cache to GCS (fire-and-forget)
            _gcs_rt_put(atcf_id.upper(), dt_str, frame_result,
                        lat=ilat, lon=ilon, radius_deg=radius_deg)

            del tb, arr, mask, scaled, encoded

    if not frames:
        raise HTTPException(
            status_code=502,
            detail="Could not retrieve any raw IR frames",
        )

    return JSONResponse(
        content={"frames": frames, "storm": storm},
        headers={"Cache-Control": "public, max-age=180, s-maxage=600, stale-while-revalidate=120"},
    )


@router.get("/storm/{atcf_id}/ir-raw-frame")
def get_storm_ir_raw_frame(
    atcf_id: str,
    frame_index: int = Query(0, ge=0, description="Frame index (0 = most recent)"),
    lookback_hours: float = Query(6.0, ge=1, le=24),
    radius_deg: float = Query(10.0, ge=1.0, le=12.0),
    interval_min: int = Query(30, ge=10, le=60),
):
    """
    Fetch a SINGLE raw Tb frame by index. Designed for incremental loading
    so the frontend can display frames as they arrive instead of waiting
    for all 13 at once.
    """
    _ensure_fresh_cache()
    storm = None
    with _active_storms_lock:
        for s in _active_storms_cache["storms"]:
            if s["atcf_id"].upper() == atcf_id.upper():
                storm = dict(s)
                break

    if not storm:
        raise HTTPException(status_code=404, detail=f"Storm {atcf_id} not found")

    center_lat = storm["lat"]
    center_lon = storm["lon"]
    box_deg = radius_deg * 2
    center_dt = _dt.now(timezone.utc)

    frame_times = build_frame_times(center_dt, lookback_hours, interval_min)
    frame_times = list(reversed(frame_times))  # oldest first (index 0 = oldest, index N-1 = most recent)

    if frame_index >= len(frame_times):
        raise HTTPException(status_code=400, detail=f"frame_index {frame_index} out of range")

    target_dt = frame_times[frame_index]
    dt_str = target_dt.strftime("%Y%m%d%H%M")
    half = box_deg / 2.0

    # Interpolate best-track position at frame time for center-finding.
    # This tracks storm motion and is much better than the static advisory
    # for older frames in the 6h lookback window.
    track_records = _get_track_for_interp(atcf_id)
    interp_lat, interp_lon = center_lat, center_lon  # fallback to advisory
    if track_records:
        _ipos = _interpolate_track_position(track_records, target_dt)
        if _ipos:
            interp_lat, interp_lon = _ipos

    # Check GCS cache first (keyed by INTERPOLATED position at this frame's
    # time so historical frames remain stable across recurring lookups —
    # see _pos_key docstring for why advisory-position keying thrashed).
    cached = _gcs_rt_get(atcf_id.upper(), dt_str,
                        lat=interp_lat, lon=interp_lon,
                        radius_deg=radius_deg)
    if cached is not None:
        cached["frame_index"] = frame_index
        cached["total_frames"] = len(frame_times)

        # Re-attempt center_fix for cached frames that are missing it or failed
        vmax_kt = storm.get("vmax_kt")
        _cfix = cached.get("center_fix")
        # Trigger retry when:
        #   - never computed, OR
        #   - last attempt explicitly failed (success=False), OR
        #   - cached fix was written by pre-gates code (no `gates` key) —
        #     those bypassed g1/g2/g3 and may be spatially wrong.
        _cfix_missing_gates = (
            isinstance(_cfix, dict)
            and _cfix.get("success") is not False
            and "gates" not in _cfix
        )
        _needs_retry = (
            _cfix is None
            or (isinstance(_cfix, dict) and _cfix.get("success") is False)
            or _cfix_missing_gates
        )
        if _needs_retry and vmax_kt is not None and vmax_kt >= 65:
            try:
                raw_u8 = np.frombuffer(
                    base64.b64decode(cached["tb_data"]),
                    dtype=np.uint8,
                ).reshape(cached["tb_rows"], cached["tb_cols"])
                tb_float = np.where(
                    raw_u8 > 0,
                    _TB_VMIN + (raw_u8.astype(np.float32) - 1) * (_TB_VMAX - _TB_VMIN) / 254.0,
                    np.nan,
                )
                frame_bounds = cached.get("bounds", [
                    [center_lat - half, center_lon - half],
                    [center_lat + half, center_lon + half],
                ])
                # Use adjacent frame's center_fix as initial guess if available,
                # falling back to interpolated best-track position at frame time
                bf_guess_lat, bf_guess_lon = interp_lat, interp_lon
                for bf_off in [1, -1]:
                    bf_adj = frame_index + bf_off
                    if bf_adj < 0 or bf_adj >= len(frame_times):
                        continue
                    bf_dt = frame_times[bf_adj].strftime("%Y%m%d%H%M")
                    bf_ilat, bf_ilon = _interp_pos_at(
                        atcf_id, frame_times[bf_adj], center_lat, center_lon)
                    bf_cached = _gcs_rt_get(atcf_id.upper(), bf_dt,
                                           lat=bf_ilat, lon=bf_ilon,
                                           radius_deg=radius_deg)
                    bf_fix = bf_cached.get("center_fix") if bf_cached else None
                    if isinstance(bf_fix, dict) and bf_fix.get("lat") is not None:
                        bf_guess_lat = bf_fix["lat"]
                        bf_guess_lon = bf_fix["lon"]
                        break
                gated = apply_center_gates(
                    tb_float, frame_bounds, bf_guess_lat, bf_guess_lon,
                    ref_lat=interp_lat, ref_lon=interp_lon,
                )
                cfix = gated["cfix_raw"]
                if gated["passed"]:
                    cached["center_fix"] = gated["center_fix"]
                else:
                    # find_ir_center's success return uses `eye_score` /
                    # `ir_rad_dif`; its no-candidate return uses `best_*`.
                    # Prefer the success keys when gates rejected a found
                    # candidate so the diagnostic chart shows real values.
                    cached["center_fix"] = {
                        "success": False,
                        "reason": gated["gate_info"].get("reason", "unknown"),
                        "gates": gated["gate_info"],
                        "best_score": cfix.get("eye_score", cfix.get("best_score", 0)),
                        "best_ir_rad_dif": cfix.get("ir_rad_dif", cfix.get("best_ir_rad_dif", 0)),
                        "n_candidates": cfix.get("n_candidates", 0),
                    }
                    if cfix.get("found_lat") is not None:
                        cached["center_fix"]["found_lat"] = cfix["found_lat"]
                        cached["center_fix"]["found_lon"] = cfix["found_lon"]
                        cached["center_fix"]["guess_lat"] = cfix["guess_lat"]
                        cached["center_fix"]["guess_lon"] = cfix["guess_lon"]
                        cached["center_fix"]["dist_deg"] = cfix.get("dist_deg", 0)
                # Re-cache with center_fix included
                _gcs_rt_put(atcf_id.upper(), dt_str, cached,
                            lat=interp_lat, lon=interp_lon,
                            radius_deg=radius_deg)
                # Log the result
                _log_center_fix(
                    atcf_id.upper(), storm.get("name", ""),
                    cached.get("datetime_utc", dt_str),
                    cached.get("satellite", ""), cfix,
                )
            except Exception:
                cached["center_fix"] = None

        return JSONResponse(
            content=cached,
            headers={"Cache-Control": "public, max-age=300"},
        )

    # Cutout centered on the storm's INTERPOLATED position at this
    # frame's time (not the static advisory) — keeps historical frames
    # framed correctly when the storm has moved.
    # Bounded to prevent OOM under concurrent load (see _raw_fetch_semaphore).
    if not _raw_fetch_semaphore.acquire(timeout=60):
        logger.warning("ir-raw-frame: semaphore timeout — too many concurrent loads")
        raise HTTPException(status_code=503, detail="Server busy — please retry shortly")
    try:
        raw = fetch_ir_tb_raw(interp_lat, interp_lon, target_dt, box_deg,
                              max_substitution_min=_ANIM_MAX_SUBSTITUTION_MIN,
                              select_lon=storm["lon"])
    finally:
        _raw_fetch_semaphore.release()
    if not raw or raw.get("tb") is None:
        raise HTTPException(status_code=502, detail=f"No IR data for frame {frame_index}")

    tb = raw["tb"]
    arr = np.asarray(tb, dtype=np.float32)
    mask = ~np.isfinite(arr) | (arr <= 0)
    scaled = np.clip((arr - _TB_VMIN) * _TB_SCALE + 1, 1, 255)
    scaled[mask] = 0
    encoded = scaled.astype(np.uint8)

    # IR-based center fix for hurricanes (>= 65 kt)
    center_fix = None
    cfix_raw = None
    vmax_kt = storm.get("vmax_kt")
    if vmax_kt is not None and vmax_kt >= 65:
        frame_bounds = raw.get("bounds", [
            [interp_lat - half, interp_lon - half],
            [interp_lat + half, interp_lon + half],
        ])

        # Use the nearest successful center_fix from an adjacent frame as
        # the initial guess, falling back to the interpolated best-track
        # position at this frame's time (tracks storm motion over 6h window).
        guess_lat, guess_lon = interp_lat, interp_lon
        for offset in [1, -1]:
            adj_idx = frame_index + offset
            if adj_idx < 0 or adj_idx >= len(frame_times):
                continue
            adj_dt = frame_times[adj_idx].strftime("%Y%m%d%H%M")
            adj_ilat, adj_ilon = _interp_pos_at(
                atcf_id, frame_times[adj_idx], center_lat, center_lon)
            adj_cached = _gcs_rt_get(atcf_id.upper(), adj_dt,
                                    lat=adj_ilat, lon=adj_ilon,
                                    radius_deg=radius_deg)
            adj_fix = adj_cached.get("center_fix") if adj_cached else None
            if isinstance(adj_fix, dict) and adj_fix.get("lat") is not None:
                guess_lat = adj_fix["lat"]
                guess_lon = adj_fix["lon"]
                break

        try:
            gated = apply_center_gates(
                arr, frame_bounds, guess_lat, guess_lon,
                ref_lat=interp_lat, ref_lon=interp_lon,
            )
            cfix_raw = gated["cfix_raw"]
            if gated["passed"]:
                center_fix = gated["center_fix"]
            else:
                # Store a failure record so the diagnostic chart and tooltip
                # can show WHY gates rejected the candidate (otherwise the
                # frontend has nothing to display for rejected frames).
                center_fix = {
                    "success": False,
                    "reason": gated["gate_info"].get("reason", "unknown"),
                    "gates": gated["gate_info"],
                    "best_score": cfix_raw.get("eye_score", cfix_raw.get("best_score", 0)),
                    "best_ir_rad_dif": cfix_raw.get("ir_rad_dif", cfix_raw.get("best_ir_rad_dif", 0)),
                    "n_candidates": cfix_raw.get("n_candidates", 0),
                }
        except Exception:
            pass  # center fix is best-effort; never block frame delivery

        # Log every center-fix attempt (success or NaN) to GCS archive
        try:
            _log_center_fix(
                atcf_id.upper(),
                storm.get("name", ""),
                raw.get("datetime_utc", dt_str),
                raw.get("satellite", ""),
                cfix_raw,
            )
        except Exception:
            pass

    frame_result = {
        "tb_data": base64.b64encode(encoded.tobytes()).decode("ascii"),
        "tb_rows": encoded.shape[0],
        "tb_cols": encoded.shape[1],
        "tb_vmin": _TB_VMIN,
        "tb_vmax": _TB_VMAX,
        "datetime_utc": raw["datetime_utc"],
        "satellite": raw.get("satellite", ""),
        "bounds": raw.get("bounds", [
            [interp_lat - half, interp_lon - half],
            [interp_lat + half, interp_lon + half],
        ]),
        "frame_index": frame_index,
        "total_frames": len(frame_times),
        "center_fix": center_fix,
    }

    # Cache to GCS (keyed by interpolated position — see _pos_key docs)
    _gcs_rt_put(atcf_id.upper(), dt_str, frame_result,
                lat=interp_lat, lon=interp_lon, radius_deg=radius_deg)

    del tb, arr, mask, scaled, encoded
    gc.collect()

    return JSONResponse(
        content=frame_result,
        headers={"Cache-Control": "public, max-age=300"},
    )


# ---------------------------------------------------------------------------
# Raw Tb Bundle Endpoint — all frames in one packed binary response
# ---------------------------------------------------------------------------

def _fetch_one_raw_tb_for_bundle(
    atcf_upper: str, storm: dict, target_dt: _dt,
    radius_deg: float, interp_lat: float, interp_lon: float,
) -> dict | None:
    """Bundle-endpoint worker: faithful clone of /ir-raw-frame's GCS-then-S3
    fetch path, minus the adjacent-frame center_fix chaining.

    Why no chaining: the bundle runs all frames in parallel from a clean
    cache-state read, so cross-frame center_fix lookups would either race
    (workers' frames not yet written) or do redundant GCS reads. Instead
    the initial guess is the interpolated best-track position at this
    frame's time, which is what the per-frame endpoint falls back to when
    no adjacent fix exists anyway. The (typically minor) loss in initial-
    guess quality is acceptable for first-load speed; users can still
    refetch a single frame via /ir-raw-frame to pick up the chained guess.
    """
    box_deg = radius_deg * 2.0
    half = radius_deg
    dt_str = target_dt.strftime("%Y%m%d%H%M")
    vmax_kt = storm.get("vmax_kt")

    # GCS cache first — keyed by INTERPOLATED position at this frame's time
    # so historical frames stay stable across recurring lookups.
    cached = _gcs_rt_get(atcf_upper, dt_str,
                        lat=interp_lat, lon=interp_lon,
                        radius_deg=radius_deg)
    if cached is not None:
        return cached

    # Cache miss: render under the global raw-fetch semaphore so a burst of
    # concurrent bundle requests can't pile up unbounded float32 cutouts and
    # OOM-kill the instance (root cause of the May 2026 OOM/504 spikes). The
    # cache-hit path above stays unthrottled — only the heavy S3+render path
    # is bounded, matching the per-frame /ir-raw-frame endpoint.
    if not _raw_fetch_semaphore.acquire(timeout=60):
        return None  # overloaded — skip frame; client can refetch /ir-raw-frame
    try:
        return _render_one_raw_tb_for_bundle(
            atcf_upper, target_dt, radius_deg, interp_lat, interp_lon,
            box_deg, half, dt_str, vmax_kt,
        )
    finally:
        _raw_fetch_semaphore.release()


def _render_one_raw_tb_for_bundle(
    atcf_upper: str, target_dt: _dt, radius_deg: float,
    interp_lat: float, interp_lon: float,
    box_deg: float, half: float, dt_str: str, vmax_kt,
) -> dict | None:
    """S3-fetch + render the heavy (cache-miss) half of the bundle worker.

    Split out of _fetch_one_raw_tb_for_bundle so the caller can run it under
    _raw_fetch_semaphore — that globally bounds concurrent float32 cutouts
    across all in-flight bundle requests and prevents the OOM-kill / 502
    cascade documented at the semaphore definition.
    """
    # Cache miss: pull from S3 + render. Cutout centered on the
    # interpolated position so the cached frame's bounds match the key.
    raw = fetch_ir_tb_raw(interp_lat, interp_lon, target_dt, box_deg,
                          max_substitution_min=_ANIM_MAX_SUBSTITUTION_MIN,
                          select_lon=_sat_select_lon(atcf_upper, interp_lon))
    if not raw or raw.get("tb") is None:
        return None

    tb = raw["tb"]
    arr = np.asarray(tb, dtype=np.float32)
    mask = ~np.isfinite(arr) | (arr <= 0)
    scaled = np.clip((arr - _TB_VMIN) * _TB_SCALE + 1, 1, 255)
    scaled[mask] = 0
    encoded = scaled.astype(np.uint8)

    # Center fix for hurricanes (≥65 kt), seeded by interpolated track pos
    center_fix = None
    if vmax_kt is not None and vmax_kt >= 65:
        frame_bounds = raw.get("bounds", [
            [interp_lat - half, interp_lon - half],
            [interp_lat + half, interp_lon + half],
        ])
        try:
            gated = apply_center_gates(
                arr, frame_bounds, interp_lat, interp_lon,
                ref_lat=interp_lat, ref_lon=interp_lon,
            )
            if gated["passed"]:
                center_fix = gated["center_fix"]
            else:
                cfix = gated["cfix_raw"]
                center_fix = {
                    "success": False,
                    "reason": gated["gate_info"].get("reason", "unknown"),
                    "gates": gated["gate_info"],
                    "best_score": cfix.get("eye_score", cfix.get("best_score", 0)),
                    "best_ir_rad_dif": cfix.get("ir_rad_dif", cfix.get("best_ir_rad_dif", 0)),
                    "n_candidates": cfix.get("n_candidates", 0),
                }
                if cfix.get("found_lat") is not None:
                    center_fix["found_lat"] = cfix["found_lat"]
                    center_fix["found_lon"] = cfix["found_lon"]
                    center_fix["guess_lat"] = cfix["guess_lat"]
                    center_fix["guess_lon"] = cfix["guess_lon"]
                    center_fix["dist_deg"] = cfix.get("dist_deg", 0)
        except Exception:
            pass

    frame_result = {
        "tb_data": base64.b64encode(encoded.tobytes()).decode("ascii"),
        "tb_rows": encoded.shape[0],
        "tb_cols": encoded.shape[1],
        "tb_vmin": _TB_VMIN,
        "tb_vmax": _TB_VMAX,
        "datetime_utc": raw["datetime_utc"],
        "satellite": raw.get("satellite", ""),
        "bounds": raw.get("bounds", [
            [interp_lat - half, interp_lon - half],
            [interp_lat + half, interp_lon + half],
        ]),
        "center_fix": center_fix,
    }
    # Cache fire-and-forget so subsequent per-frame requests benefit
    _gcs_rt_put(atcf_upper, dt_str, frame_result,
                lat=interp_lat, lon=interp_lon, radius_deg=radius_deg)

    del tb, arr, mask, scaled, encoded
    return frame_result


@router.get("/storm/{atcf_id}/ir-raw-bundle")
def get_storm_ir_raw_bundle(
    request: Request,
    atcf_id: str,
    lookback_hours: float = Query(6.0, ge=1, le=24),
    radius_deg: float = Query(10.0, ge=1.0, le=12.0),
    interval_min: int = Query(30, ge=10, le=60),
):
    """Return all raw Tb frames for a storm in one packed binary response.

    Wire format:
        bytes [0..4):            uint32 little-endian: header JSON length L
        bytes [4..4+L):           UTF-8 JSON header (per-frame metadata)
        bytes [4+L..end):         concatenated uint8 Tb arrays, frame order

    JSON header shape:
        {
          "total_frames": N,
          "tb_vmin": 160.0, "tb_vmax": 330.0,
          "lookback_hours": 6.0, "interval_min": 30, "radius_deg": 10.0,
          "frames": [
            {"index": i, "datetime_utc": "...", "satellite": "...",
             "tb_rows": R, "tb_cols": C,
             "byte_offset": O, "byte_length": R*C,
             "bounds": [[s,w],[n,e]], "center_fix": {...} | null},
            ...
          ]
        }

    Frames that fail to fetch keep their index entry with byte_length=0
    and an "error" field — clients can show partial UI and optionally
    refetch the missing frame via /ir-raw-frame.

    Replaces the 13× /ir-raw-frame waterfall used by _fetchRawTbIncremental
    in realtime_ir.js. Server fans out across frames with a small thread
    pool so wall time ≈ max-frame fetch, and the wire payload drops from
    ~9 MB of base64 JSON to ~2.5 MB of binary in a single TLS round-trip.
    """
    import struct
    from concurrent.futures import ThreadPoolExecutor

    _ensure_fresh_cache()
    storm = None
    with _active_storms_lock:
        for s in _active_storms_cache["storms"]:
            if s["atcf_id"].upper() == atcf_id.upper():
                storm = dict(s)
                break

    if not storm:
        raise HTTPException(status_code=404, detail=f"Storm {atcf_id} not found")

    atcf_upper = atcf_id.upper()
    # -- Freshness + single-flight guard ------------------------------------
    # Bundles are built from 10-min-cadence satellite frames, so a bundle
    # uploaded < _ONDEMAND_302_TTL (~4 min) ago is still current: 302
    # straight to the existing object instead of re-running the full
    # N-frame fetch + multi-MB re-upload on every browser call.
    key = _ondemand_bundle_key("raw", atcf_upper, lookback_hours,
                               radius_deg, interval_min)
    if _ondemand_302_fresh(key):
        return RedirectResponse(
            _public_bundle_url(key),
            status_code=302,
            headers={"Cache-Control": "no-store"},
        )
    # Single-flight: concurrent requests for the same key serialize here;
    # losers re-check freshness inside and 302 without rebuilding.
    with _ondemand_302_lock(key):
        if _ondemand_302_fresh(key):
            return RedirectResponse(
                _public_bundle_url(key),
                status_code=302,
                headers={"Cache-Control": "no-store"},
            )
        center_lat = storm["lat"]
        center_lon = storm["lon"]

        center_dt = _dt.now(timezone.utc)
        frame_times = build_frame_times(center_dt, lookback_hours, interval_min)
        # Match /ir-raw-frame ordering: index 0 = oldest, index N-1 = most recent
        frame_times = list(reversed(frame_times))

        track_records = _get_track_for_interp(atcf_id)

        def _worker(item):
            i, target_dt = item
            interp_lat, interp_lon = center_lat, center_lon
            if track_records:
                ipos = _interpolate_track_position(track_records, target_dt)
                if ipos:
                    interp_lat, interp_lon = ipos
            # Positions come back out with the frame: _upload_raw_frames_perframe
            # content-addresses each R2 object by _pos_key(lat, lon, radius_deg),
            # so the interpolated position used for the fetch MUST be the one
            # recorded in the manifest or the key won't match the object.
            try:
                return (i, _fetch_one_raw_tb_for_bundle(
                    atcf_upper, storm, target_dt, radius_deg, interp_lat, interp_lon,
                ), interp_lat, interp_lon)
            except Exception as ex:
                return (i, {"_error": str(ex)}, interp_lat, interp_lon)

        # Cap workers at 4 — beyond that S3 throughput plateaus and the
        # NOAA-Open-Data anonymous endpoint starts returning sporadic 429s.
        # (The global _raw_fetch_semaphore is the real OOM guard; this just
        # avoids spawning threads that would only block on it.)
        indexed = list(enumerate(frame_times))
        with ThreadPoolExecutor(max_workers=4) as pool:
            results = list(pool.map(_worker, indexed))
        results.sort(key=lambda r: r[0])

        frame_headers = []
        payloads: list[bytes] = []
        # Per-frame meta for the RAW_PERFRAME R2 upload, in the exact shape
        # _upload_raw_frames_perframe expects (same shape the prewarm path
        # builds at _build_and_upload_bundles). Populated in lockstep with
        # frame_headers so error frames stay index-aligned in both.
        raw_frame_meta = []
        offset = 0

        for i, frame, interp_lat, interp_lon in results:
            target_dt = frame_times[i]
            iso_dt = target_dt.strftime("%Y-%m-%dT%H:%M:%SZ")
            # Matches _fetch_one_raw_tb_for_bundle's dt_str, which keys the GCS
            # raw cache — so the R2 per-frame key lines up with the cached frame.
            dt_str = target_dt.strftime("%Y%m%d%H%M")
            if frame is None or (isinstance(frame, dict) and "_error" in frame):
                err = (frame or {}).get("_error", "no_data") if frame else "no_data"
                frame_headers.append({
                    "index": i,
                    "datetime_utc": iso_dt,
                    "tb_rows": 0,
                    "tb_cols": 0,
                    "byte_offset": offset,
                    "byte_length": 0,
                    "error": err,
                })
                raw_frame_meta.append({"index": i, "datetime_utc": iso_dt,
                                       "error": err})
                continue
            try:
                tb_bytes = base64.b64decode(frame["tb_data"])
            except Exception as ex:
                frame_headers.append({
                    "index": i, "datetime_utc": iso_dt,
                    "tb_rows": 0, "tb_cols": 0,
                    "byte_offset": offset, "byte_length": 0,
                    "error": f"decode: {ex}",
                })
                raw_frame_meta.append({"index": i, "datetime_utc": iso_dt,
                                       "error": f"decode: {ex}"})
                continue
            rows = int(frame["tb_rows"])
            cols = int(frame["tb_cols"])
            if len(tb_bytes) != rows * cols:
                frame_headers.append({
                    "index": i, "datetime_utc": iso_dt,
                    "tb_rows": 0, "tb_cols": 0,
                    "byte_offset": offset, "byte_length": 0,
                    "error": "size_mismatch",
                })
                raw_frame_meta.append({"index": i, "datetime_utc": iso_dt,
                                       "error": "size_mismatch"})
                continue
            raw_dt_utc = frame.get("datetime_utc", iso_dt)
            raw_sat = frame.get("satellite", "")
            raw_bounds = frame.get("bounds")
            raw_center_fix = frame.get("center_fix")
            frame_headers.append({
                "index": i,
                "datetime_utc": raw_dt_utc,
                "satellite": raw_sat,
                "tb_rows": rows,
                "tb_cols": cols,
                "byte_offset": offset,
                "byte_length": rows * cols,
                "bounds": raw_bounds,
                "center_fix": raw_center_fix,
            })
            raw_frame_meta.append({
                "index": i, "dt_str": dt_str, "datetime_utc": raw_dt_utc,
                "lat": interp_lat, "lon": interp_lon, "tb_bytes": tb_bytes,
                "rows": rows, "cols": cols, "bounds": raw_bounds,
                "center_fix": raw_center_fix, "satellite": raw_sat,
            })
            payloads.append(tb_bytes)
            offset += rows * cols

        header = {
            "total_frames": len(frame_times),
            "tb_vmin": _TB_VMIN,
            "tb_vmax": _TB_VMAX,
            "lookback_hours": lookback_hours,
            "interval_min": interval_min,
            "radius_deg": radius_deg,
            "frames": frame_headers,
        }
        header_json = json.dumps(header, separators=(",", ":")).encode("utf-8")
        body = struct.pack("<I", len(header_json)) + header_json + b"".join(payloads)

        # Write to public GCS + 302-redirect rather than returning the bytes
        # through Cloud Run. Cloud Run buffers responses and caps them at ~32 MiB
        # → an empty 500 ("Response size was too large") for large raw-Tb bundles
        # (and for non-gzip clients). GCS has no such cap and serves gzip natively.
        # raw-Tb uint8 arrays have strong spatial correlation → gzip shrinks them
        # 30-50%; store gzipped (gzip_content=True) so the browser decompresses
        # transparently before r.arrayBuffer() resolves (matches the prewarm raw
        # bundle). The object lives under a params-keyed on-demand path so a
        # non-default lookback/radius/interval can't collide with the prewarmed
        # default-param bundle.
        _upload_public_bundle(key, body, gzip_content=True)
        _ondemand_302_stamp(key)  # success only -- an upload exception skips the stamp

        # Refresh the per-frame R2 objects + manifest so the NEXT viewer skips
        # this endpoint entirely via the manifest-first path in realtime_ir.js.
        # Since the prewarm job retired (2026-06-29) this is the ONLY writer of
        # them, which is why it runs INLINE rather than in a background thread:
        # the service runs --cpu-throttling, so a thread spawned after the
        # response may never be scheduled. Cost is bounded — the freshness/
        # single-flight guard above means this rebuild happens at most once per
        # _ONDEMAND_302_TTL per storm, and _upload_raw_frames_perframe only PUTs
        # frames whose content-addressed key isn't already on R2 (~1-2/cycle
        # steady-state). Best-effort: the 302 is the user-visible result and
        # must not fail because R2 did.
        if _RAW_PERFRAME and _raw_params_are_canonical(
                lookback_hours, radius_deg, interval_min):
            try:
                _upload_raw_frames_perframe(
                    atcf_upper, raw_frame_meta, radius_deg,
                    lookback_hours, interval_min)
            except Exception as ex:
                print(f"[R2] on-demand raw-perframe refresh failed for "
                      f"{atcf_upper}: {ex}")

        # no-store on the 302 itself so clients don't pin a stale redirect; the
        # GCS object carries its own max-age.
        return RedirectResponse(
            _public_bundle_url(key),
            status_code=302,
            headers={"Cache-Control": "no-store"},
        )


# ---------------------------------------------------------------------------
# Hovmoller Batch Endpoint — server-side radial profile computation
# ---------------------------------------------------------------------------

@router.get("/storm/{atcf_id}/hovmoller")
def get_storm_hovmoller(
    atcf_id: str,
    lookback_hours: float = Query(6.0, ge=1, le=24),
    radius_deg: float = Query(10.0, ge=1.0, le=12.0),
    interval_min: int = Query(30, ge=10, le=60),
):
    """
    Return pre-computed azimuthal-mean Tb radial profiles for all frames
    in the lookback window.  Single request replaces 25-49 individual
    ir-raw-frame fetches — response is ~15 KB vs ~9 MB of raw Tb data.
    """
    _ensure_fresh_cache()
    storm = None
    with _active_storms_lock:
        for s in _active_storms_cache["storms"]:
            if s["atcf_id"].upper() == atcf_id.upper():
                storm = dict(s)
                break
    if not storm:
        raise HTTPException(status_code=404, detail=f"Storm {atcf_id} not found")

    center_lat = storm["lat"]
    center_lon = storm["lon"]
    half = radius_deg

    frame_times = build_frame_times(_dt.now(timezone.utc), lookback_hours, interval_min)
    frame_times = list(reversed(frame_times))  # oldest first

    # Load frames — try GCS cache first, fetch from satellite if missing
    half = radius_deg
    box_deg = radius_deg * 2
    frames = []  # list of (target_dt, cached_dict_or_None)
    for ft in frame_times:
        dt_str = ft.strftime("%Y%m%d%H%M")
        ilat, ilon = _interp_pos_at(atcf_id, ft, center_lat, center_lon)
        cached = _gcs_rt_get(atcf_id.upper(), dt_str,
                            lat=ilat, lon=ilon, radius_deg=radius_deg)
        if cached is None:
            # Not in cache — fetch raw Tb from satellite and cache it
            try:
                raw = fetch_ir_tb_raw(ilat, ilon, ft, box_deg,
                                      max_substitution_min=_ANIM_MAX_SUBSTITUTION_MIN,
                                      select_lon=center_lon)
                if raw and raw.get("tb") is not None:
                    arr = np.asarray(raw["tb"], dtype=np.float32)
                    mask = ~np.isfinite(arr) | (arr <= 0)
                    scaled = np.clip((arr - _TB_VMIN) * _TB_SCALE + 1, 1, 255)
                    scaled[mask] = 0
                    encoded = scaled.astype(np.uint8)
                    cached = {
                        "tb_data": base64.b64encode(encoded.tobytes()).decode("ascii"),
                        "tb_rows": encoded.shape[0], "tb_cols": encoded.shape[1],
                        "tb_vmin": _TB_VMIN, "tb_vmax": _TB_VMAX,
                        "datetime_utc": raw.get("datetime_utc", ft.strftime("%Y-%m-%dT%H:%M:%SZ")),
                        "satellite": raw.get("satellite", ""),
                        "bounds": raw.get("bounds", [
                            [ilat - half, ilon - half],
                            [ilat + half, ilon + half],
                        ]),
                        "center_fix": None,
                    }
                    _gcs_rt_put(atcf_id.upper(), dt_str, cached,
                                lat=ilat, lon=ilon, radius_deg=radius_deg)
            except Exception:
                cached = None
        frames.append((ft, cached))

    # Collect center positions — interpolate for missing fixes
    track_records = _get_track_for_interp(atcf_id)
    fix_lat = [None] * len(frames)
    fix_lon = [None] * len(frames)
    known_indices = []

    for i, (ft, cached) in enumerate(frames):
        if cached and isinstance(cached.get("center_fix"), dict) and cached["center_fix"].get("lat"):
            fix_lat[i] = cached["center_fix"]["lat"]
            fix_lon[i] = cached["center_fix"]["lon"]
            known_indices.append(i)

    # Interpolate/extrapolate between known fixes (same algorithm as frontend)
    if len(known_indices) >= 2:
        for i in range(len(frames)):
            if fix_lat[i] is not None:
                continue
            lo, hi = -1, -1
            for ki_idx, ki in enumerate(known_indices):
                if ki <= i:
                    lo = ki_idx
                if ki >= i and hi < 0:
                    hi = ki_idx
            if lo >= 0 and hi >= 0 and lo != hi:
                lo_i, hi_i = known_indices[lo], known_indices[hi]
                frac = (i - lo_i) / (hi_i - lo_i)
                fix_lat[i] = fix_lat[lo_i] + frac * (fix_lat[hi_i] - fix_lat[lo_i])
                fix_lon[i] = fix_lon[lo_i] + frac * (fix_lon[hi_i] - fix_lon[lo_i])
            elif len(known_indices) >= 2:
                if lo < 0:
                    a, b = known_indices[0], known_indices[1]
                else:
                    a, b = known_indices[-2], known_indices[-1]
                span = b - a
                if span > 0:
                    ext = (i - a) / span
                    fix_lat[i] = fix_lat[a] + ext * (fix_lat[b] - fix_lat[a])
                    fix_lon[i] = fix_lon[a] + ext * (fix_lon[b] - fix_lon[a])
    elif len(known_indices) == 1:
        only = known_indices[0]
        for i in range(len(frames)):
            if fix_lat[i] is None:
                fix_lat[i] = fix_lat[only]
                fix_lon[i] = fix_lon[only]
    else:
        # No IR fixes — try interpolated track positions
        for i, (ft, _) in enumerate(frames):
            ipos = _interpolate_track_position(track_records, ft)
            if ipos:
                fix_lat[i], fix_lon[i] = ipos
            else:
                fix_lat[i], fix_lon[i] = center_lat, center_lon

    # Compute radial profiles
    max_rad_km = 200.0
    dr = 4.0
    n_rad_bins = int(max_rad_km / dr)

    out_times = []
    out_profiles = []
    out_extrapolated = []

    for i in range(len(frames) - 1, -1, -1):  # oldest → newest (reverse index order)
        ft, cached = frames[i]
        if not cached or "tb_data" not in cached:
            continue

        c_lat, c_lon = fix_lat[i], fix_lon[i]
        if c_lat is None:
            continue

        try:
            raw_u8 = np.frombuffer(
                base64.b64decode(cached["tb_data"]), dtype=np.uint8
            ).reshape(cached["tb_rows"], cached["tb_cols"])
        except Exception:
            continue

        rows, cols = raw_u8.shape
        bounds = cached.get("bounds", [
            [center_lat - half, center_lon - half],
            [center_lat + half, center_lon + half],
        ])
        south, west = bounds[0]
        north, east = bounds[1]
        lat_span = north - south
        lon_span = east - west
        if lat_span <= 0 or lon_span <= 0:
            continue

        vmin = cached.get("tb_vmin", _TB_VMIN)
        vmax = cached.get("tb_vmax", _TB_VMAX)

        # Center pixel
        cy = (north - c_lat) / lat_span * (rows - 1)
        cx = (c_lon - west) / lon_span * (cols - 1)
        cos_lat = np.cos(np.radians(c_lat))
        dy_km = lat_span / (rows - 1) * 111.0
        dx_km = lon_span / (cols - 1) * 111.0 * cos_lat

        # Vectorized radial binning
        row_idx = np.arange(rows)
        col_idx = np.arange(cols)
        dY = (row_idx - cy) * dy_km
        dX = (col_idx - cx) * dx_km
        DY, DX = np.meshgrid(dY, dX, indexing='ij')
        dist = np.sqrt(DY * DY + DX * DX)
        bins = np.floor(dist / dr).astype(np.int32)

        # Decode Tb
        valid = raw_u8 > 0
        tb_k = np.where(valid, vmin + (raw_u8.astype(np.float32) - 1) * (vmax - vmin) / 254.0, np.nan)

        profile = [None] * n_rad_bins
        for b in range(n_rad_bins):
            mask = valid & (bins == b)
            count = np.count_nonzero(mask)
            if count >= 3:
                profile[b] = round(float(np.mean(tb_k[mask])) - 273.15, 2)

        out_times.append(cached.get("datetime_utc", ft.strftime("%Y-%m-%dT%H:%M:%SZ")))
        out_profiles.append(profile)
        has_fix = cached.get("center_fix") and isinstance(cached["center_fix"], dict) and cached["center_fix"].get("lat")
        out_extrapolated.append(not bool(has_fix))

    if len(out_times) < 2:
        return JSONResponse(content={"times": [], "radii": [], "profiles": [], "extrapolated": [], "n_frames": 0})

    radii = [round(b * dr + dr / 2, 1) for b in range(n_rad_bins)]

    return JSONResponse(
        content={
            "times": out_times,
            "radii": radii,
            "profiles": out_profiles,
            "extrapolated": out_extrapolated,
            "n_frames": len(out_times),
        },
        headers={"Cache-Control": "public, max-age=120"},
    )


# ---------------------------------------------------------------------------
# Multi-Band Raw Frame Endpoint (Visible, WV, IR)
# ---------------------------------------------------------------------------

def _require_cached_radius(radius_deg: float) -> None:
    """400 unless radius_deg is the one cutout the shared caches hold.

    The WebP keys (_gcs_jpg_put) and band raw keys (_band_raw_key) encode
    storm + time + position but NOT radius, and every frontend caller sends
    radius_deg=10. Any other radius would miss the cache (a full render) and
    then write its cutout under the radius-10 key, so later viewers would get
    a mis-sized image. Same guard as /ir-frame.jpg."""
    if abs(float(radius_deg) - _PREFETCH_RADIUS_DEG) > 1e-6:
        raise HTTPException(
            status_code=400,
            detail=f"radius_deg must be {_PREFETCH_RADIUS_DEG:g} (the only cutout this endpoint serves)")


@router.get("/storm/{atcf_id}/band-raw-frame")
def get_storm_band_raw_frame(
    request: Request,
    atcf_id: str,
    band: int = Query(8, ge=1, le=16, description="ABI band number (2=Vis, 8=WV, 13=IR)"),
    frame_index: int = Query(0, ge=0, description="Frame index (0 = most recent)"),
    lookback_hours: float = Query(3.0, ge=1, le=12),
    radius_deg: float = Query(10.0, ge=1.0, le=12.0),
    interval_min: int = Query(30, ge=10, le=60),
):
    """
    Fetch a single raw data frame for any satellite band.
    Band 2/3 = Visible (reflectance 0-1), Band 8 = Water Vapor (Tb K),
    Band 13 = Clean IR (Tb K).

    Legacy path — modern clients use /band-raw-bundle. Per-IP rate limited to
    cap scraper/stale-client egress (see _band_frame_rate_ok).
    """
    ip = _client_ip(request)
    if not _band_frame_rate_ok(ip):
        logger.warning("band-raw-frame: rate limit hit for %s", ip)
        raise HTTPException(
            status_code=429,
            detail="Too many per-frame requests — use /band-raw-bundle",
            headers={"Retry-After": str(int(_BAND_FRAME_RATE_WINDOW_SEC))},
        )
    _require_cached_radius(radius_deg)
    _ensure_fresh_cache()
    storm = None
    with _active_storms_lock:
        for s in _active_storms_cache["storms"]:
            if s["atcf_id"].upper() == atcf_id.upper():
                storm = dict(s)
                break

    if not storm:
        raise HTTPException(status_code=404, detail=f"Storm {atcf_id} not found")

    center_lat = storm["lat"]
    center_lon = storm["lon"]
    box_deg = radius_deg * 2
    center_dt = _dt.now(timezone.utc)

    frame_times = build_frame_times(center_dt, lookback_hours, interval_min)
    frame_times = list(reversed(frame_times))

    if frame_index >= len(frame_times):
        raise HTTPException(status_code=400, detail=f"frame_index {frame_index} out of range")

    target_dt = frame_times[frame_index]
    dt_str = target_dt.strftime("%Y%m%d%H%M")
    half = box_deg / 2.0

    # Check GCS cache
    cached = _gcs_band_get(band, atcf_id.upper(), dt_str, lat=center_lat, lon=center_lon)
    if cached is not None:
        cached["frame_index"] = frame_index
        cached["total_frames"] = len(frame_times)
        return JSONResponse(
            content=cached,
            headers={"Cache-Control": "public, max-age=300"},
        )

    # Fetch from satellite (bounded to prevent OOM under concurrent load —
    # see _raw_fetch_semaphore). Hold across the array processing too, since
    # the float32 cutout + intermediates are the memory peak; release once the
    # data is reduced to the small uint8 payload.
    if not _raw_fetch_semaphore.acquire(timeout=60):
        logger.warning("band-raw-frame: semaphore timeout — too many concurrent loads")
        raise HTTPException(status_code=503, detail="Server busy — please retry shortly")
    try:
        raw = fetch_band_raw(center_lat, center_lon, target_dt, box_deg, band=band,
                             max_substitution_min=_ANIM_MAX_SUBSTITUTION_MIN)
        if not raw or raw.get("data") is None:
            raise HTTPException(status_code=502, detail=f"No Band {band} data for frame {frame_index}")

        data = raw["data"]
        data_type = raw["data_type"]
        band_info = BAND_RANGES.get(band, BAND_RANGES[13])
        vmin, vmax = band_info["vmin"], band_info["vmax"]

        arr = np.asarray(data, dtype=np.float32)
        mask = ~np.isfinite(arr) | (arr < vmin * 0.5 if data_type == "tb" else arr < -0.01)
        scale = 254.0 / (vmax - vmin)
        scaled = np.clip((arr - vmin) * scale + 1, 1, 255)
        scaled[mask] = 0
        encoded = scaled.astype(np.uint8)
        del data, arr, mask, scaled
        gc.collect()
    finally:
        _raw_fetch_semaphore.release()

    frame_result = {
        "tb_data": base64.b64encode(encoded.tobytes()).decode("ascii"),
        "tb_rows": encoded.shape[0],
        "tb_cols": encoded.shape[1],
        "tb_vmin": vmin,
        "tb_vmax": vmax,
        "band": band,
        "data_type": data_type,
        "datetime_utc": raw["datetime_utc"],
        "satellite": raw.get("satellite", ""),
        "bounds": raw.get("bounds", [
            [center_lat - half, center_lon - half],
            [center_lat + half, center_lon + half],
        ]),
        "frame_index": frame_index,
        "total_frames": len(frame_times),
    }

    # Cache to GCS
    _gcs_band_put(band, atcf_id.upper(), dt_str, frame_result, lat=center_lat, lon=center_lon)

    del encoded

    return JSONResponse(
        content=frame_result,
        headers={"Cache-Control": "public, max-age=300"},
    )


def _fetch_one_band_raw_for_bundle(band: int, atcf_id: str, storm: dict,
                                   target_dt, radius_deg: float) -> dict:
    """Fetch ONE band's raw uint8 frame for the band-raw bundle. Cache-first
    (_gcs_band_get), else satellite fetch + encode + cache — the exact logic
    of get_storm_band_raw_frame, factored out so the bundle packs from the
    same GCS cache (matching cache keys → warm hits). Uses the storm's current
    center for every frame (NOT per-frame interpolation), matching the per-
    frame endpoint so both stores stay in sync. Returns the frame dict
    (tb_data base64, tb_rows/cols, tb_vmin/vmax, data_type, datetime_utc,
    satellite, bounds) or raises."""
    center_lat = storm["lat"]
    center_lon = storm["lon"]
    box_deg = radius_deg * 2
    dt_str = target_dt.strftime("%Y%m%d%H%M")
    half = box_deg / 2.0

    cached = _gcs_band_get(band, atcf_id.upper(), dt_str, lat=center_lat, lon=center_lon)
    if cached is not None:
        return cached

    if not _raw_fetch_semaphore.acquire(timeout=60):
        raise HTTPException(status_code=503, detail="Server busy — please retry shortly")
    try:
        raw = fetch_band_raw(center_lat, center_lon, target_dt, box_deg, band=band,
                             max_substitution_min=_ANIM_MAX_SUBSTITUTION_MIN)
        if not raw or raw.get("data") is None:
            raise HTTPException(status_code=502, detail=f"No Band {band} data")
        data = raw["data"]
        data_type = raw["data_type"]
        band_info = BAND_RANGES.get(band, BAND_RANGES[13])
        vmin, vmax = band_info["vmin"], band_info["vmax"]
        arr = np.asarray(data, dtype=np.float32)
        mask = ~np.isfinite(arr) | (arr < vmin * 0.5 if data_type == "tb" else arr < -0.01)
        scale = 254.0 / (vmax - vmin)
        scaled = np.clip((arr - vmin) * scale + 1, 1, 255)
        scaled[mask] = 0
        encoded = scaled.astype(np.uint8)
        del data, arr, mask, scaled
        gc.collect()
    finally:
        _raw_fetch_semaphore.release()

    frame_result = {
        "tb_data": base64.b64encode(encoded.tobytes()).decode("ascii"),
        "tb_rows": encoded.shape[0],
        "tb_cols": encoded.shape[1],
        "tb_vmin": vmin,
        "tb_vmax": vmax,
        "band": band,
        "data_type": data_type,
        "datetime_utc": raw["datetime_utc"],
        "satellite": raw.get("satellite", ""),
        "bounds": raw.get("bounds", [
            [center_lat - half, center_lon - half],
            [center_lat + half, center_lon + half],
        ]),
    }
    _gcs_band_put(band, atcf_id.upper(), dt_str, frame_result, lat=center_lat, lon=center_lon)
    del encoded
    return frame_result


@router.get("/storm/{atcf_id}/band-raw-bundle")
def get_storm_band_raw_bundle(
    request: Request,
    atcf_id: str,
    band: int = Query(8, ge=1, le=16, description="ABI band number (2=Vis, 8=WV, 13=IR)"),
    lookback_hours: float = Query(6.0, ge=1, le=24),
    radius_deg: float = Query(10.0, ge=1.0, le=12.0),
    interval_min: int = Query(30, ge=10, le=60),
):
    """All raw frames for ONE band, packed binary, dual-written GCS+R2, 302.

    Replaces the per-band band-raw-frame waterfall in realtime_ir.js — the #1
    Cloud Run egress driver (~67% of heavy egress: the Visible panel fetches
    Band 2 + Band 7 raw arrays, ~37 frames each, through Cloud Run). Same wire
    format and write-through-+-302 pattern as /ir-raw-bundle (see that endpoint
    for the format spec). One bundle per band; header carries the band's
    vmin/vmax/data_type since those vary by band."""
    import struct
    from concurrent.futures import ThreadPoolExecutor

    _require_cached_radius(radius_deg)
    _ensure_fresh_cache()
    storm = None
    with _active_storms_lock:
        for s in _active_storms_cache["storms"]:
            if s["atcf_id"].upper() == atcf_id.upper():
                storm = dict(s)
                break
    if not storm:
        raise HTTPException(status_code=404, detail=f"Storm {atcf_id} not found")

    atcf_upper = atcf_id.upper()
    # Freshness + single-flight guard -- see /ir-raw-bundle for rationale.
    key = _ondemand_bundle_key("raw-band", atcf_upper, lookback_hours,
                               radius_deg, interval_min, band=band)
    if _ondemand_302_fresh(key):
        return RedirectResponse(
            _public_bundle_url(key),
            status_code=302,
            headers={"Cache-Control": "no-store"},
        )
    # Single-flight: concurrent requests for the same key serialize here;
    # losers re-check freshness inside and 302 without rebuilding.
    with _ondemand_302_lock(key):
        if _ondemand_302_fresh(key):
            return RedirectResponse(
                _public_bundle_url(key),
                status_code=302,
                headers={"Cache-Control": "no-store"},
            )
        center_dt = _dt.now(timezone.utc)
        frame_times = build_frame_times(center_dt, lookback_hours, interval_min)
        frame_times = list(reversed(frame_times))  # index 0 = oldest, matches band-raw-frame

        def _worker(item):
            i, target_dt = item
            try:
                return (i, _fetch_one_band_raw_for_bundle(band, atcf_id, storm, target_dt, radius_deg))
            except Exception as ex:
                return (i, {"_error": str(ex)})

        indexed = list(enumerate(frame_times))
        with ThreadPoolExecutor(max_workers=4) as pool:
            results = list(pool.map(_worker, indexed))
        results.sort(key=lambda r: r[0])

        frame_headers = []
        payloads: list[bytes] = []
        offset = 0
        band_vmin = band_vmax = band_dtype = None

        for i, frame in results:
            target_dt = frame_times[i]
            iso_dt = target_dt.strftime("%Y-%m-%dT%H:%M:%SZ")
            if frame is None or (isinstance(frame, dict) and "_error" in frame):
                frame_headers.append({
                    "index": i, "datetime_utc": iso_dt,
                    "tb_rows": 0, "tb_cols": 0,
                    "byte_offset": offset, "byte_length": 0,
                    "error": (frame or {}).get("_error", "no_data") if frame else "no_data",
                })
                continue
            try:
                tb_bytes = base64.b64decode(frame["tb_data"])
            except Exception as ex:
                frame_headers.append({
                    "index": i, "datetime_utc": iso_dt,
                    "tb_rows": 0, "tb_cols": 0,
                    "byte_offset": offset, "byte_length": 0,
                    "error": f"decode: {ex}",
                })
                continue
            rows = int(frame["tb_rows"])
            cols = int(frame["tb_cols"])
            if len(tb_bytes) != rows * cols:
                frame_headers.append({
                    "index": i, "datetime_utc": iso_dt,
                    "tb_rows": 0, "tb_cols": 0,
                    "byte_offset": offset, "byte_length": 0,
                    "error": "size_mismatch",
                })
                continue
            if band_vmin is None:
                band_vmin = frame.get("tb_vmin")
                band_vmax = frame.get("tb_vmax")
                band_dtype = frame.get("data_type")
            frame_headers.append({
                "index": i,
                "datetime_utc": frame.get("datetime_utc", iso_dt),
                "satellite": frame.get("satellite", ""),
                "tb_rows": rows,
                "tb_cols": cols,
                "byte_offset": offset,
                "byte_length": rows * cols,
                "bounds": frame.get("bounds"),
            })
            payloads.append(tb_bytes)
            offset += rows * cols

        band_info = BAND_RANGES.get(band, BAND_RANGES[13])
        header = {
            "total_frames": len(frame_times),
            "band": band,
            "tb_vmin": band_vmin if band_vmin is not None else band_info["vmin"],
            "tb_vmax": band_vmax if band_vmax is not None else band_info["vmax"],
            "data_type": band_dtype or "tb",
            "lookback_hours": lookback_hours,
            "interval_min": interval_min,
            "radius_deg": radius_deg,
            "frames": frame_headers,
        }
        header_json = json.dumps(header, separators=(",", ":")).encode("utf-8")
        body = struct.pack("<I", len(header_json)) + header_json + b"".join(payloads)

        # Same rationale as /ir-raw-bundle: write to public GCS + R2 and 302 rather
        # than streaming the multi-MB body through Cloud Run (which caps responses
        # ~32 MiB and bills egress). raw uint8 arrays gzip 30-50% (gzip_content=True).
        # Band-keyed on-demand path so distinct bands/params never collide.
        _upload_public_bundle(key, body, gzip_content=True)
        _ondemand_302_stamp(key)  # success only -- an upload exception skips the stamp
        return RedirectResponse(
            _public_bundle_url(key),
            status_code=302,
            headers={"Cache-Control": "no-store"},
        )


# ---------------------------------------------------------------------------
# Pre-Rendered IR Frame JPG Endpoint (fast image-overlay animation)
# ---------------------------------------------------------------------------

def _jpg_pos_key(lat: float | None, lon: float | None) -> str:
    """Position fragment for WebP cache keys. Rounded to 0.1° (~11 km)
    so the cache invalidates when the best-track interpolation shifts
    by more than ~one pixel at the storm-card zoom, but doesn't
    thrash on tiny sub-pixel re-interpolations. Returns empty string
    when position is None — caller falls back to the legacy unkeyed
    file path. Tied to the same precision the raw-Tb cache uses via
    `_pos_key` so the two stores stay in sync."""
    if lat is None or lon is None:
        return ""
    return f"_p{int(round(lat * 10))}_{int(round(lon * 10))}"


def _gcs_jpg_get(atcf_id: str, dt_str: str, band: int = 0,
                 lat: float | None = None,
                 lon: float | None = None) -> bytes | None:
    """Try to read a cached pre-rendered frame from GCS. Despite the
    legacy `_jpg_` name, frames are now WebP-encoded (smaller files at
    same perceptual quality — about 25-30% reduction on typical
    storm-cropped frames).

    Cache key prefix is `ir-webp-merc` (Mercator-warped) for the main IR
    band — needed because the frontend now uses these directly as
    L.imageOverlay on a Mercator basemap. Prior `ir-webp` entries are
    equirectangular and would land geographically displaced when stretched
    by Leaflet; they age out through the bucket lifecycle. Band frames
    (WV/Vis) still use the old `band{N}-webp` prefix because they're
    drawn to a flat <canvas> in the microwave-compare modal where no
    map projection applies.

    When `lat` / `lon` are supplied, the storm's interpolated position
    is baked into the cache key so a best-track update — which shifts
    the interpolation for historical frames — invalidates the stale
    WebPs (which were cropped at the OLD interpolation). Without that,
    older frames in the animation jump relative to newer ones until the
    bucket lifecycle ages them out. Callers that don't have a position
    (back-compat path) fall through to the unkeyed name."""
    bucket = _get_rt_gcs_bucket()
    if bucket is None:
        return None
    prefix = _IR_WEBP_PREFIX if band == 0 else f"band{band}-webp"
    pos = _jpg_pos_key(lat, lon)
    key = f"{_GCS_RT_VERSION}/{prefix}/{atcf_id}/{dt_str}{pos}.webp"
    try:
        blob = bucket.blob(key)
        return blob.download_as_bytes(timeout=5)
    except Exception:
        # Position-keyed miss: fall back to the legacy unkeyed name so
        # the rollout doesn't blow away the warm cache instantaneously.
        # Old entries gradually age out via bucket lifecycle as new
        # position-keyed ones replace them on next prewarm.
        if pos:
            try:
                legacy = f"{_GCS_RT_VERSION}/{prefix}/{atcf_id}/{dt_str}.webp"
                return bucket.blob(legacy).download_as_bytes(timeout=5)
            except Exception:
                return None
        return None


def _gcs_jpg_put(atcf_id: str, dt_str: str, jpg_bytes: bytes, band: int = 0,
                 lat: float | None = None,
                 lon: float | None = None):
    """Write a pre-rendered WebP frame to GCS (fire-and-forget). Name
    kept for back-compat with existing call sites — the bytes are now
    WebP (encoded that way by _render_ir_jpg / _render_band_jpg).
    See _gcs_jpg_get for the `ir-webp-merc` prefix rationale and the
    position-keyed name for best-track invalidation."""
    bucket = _get_rt_gcs_bucket()
    if bucket is None:
        return
    def _upload():
        prefix = _IR_WEBP_PREFIX if band == 0 else f"band{band}-webp"
        pos = _jpg_pos_key(lat, lon)
        key = f"{_GCS_RT_VERSION}/{prefix}/{atcf_id}/{dt_str}{pos}.webp"
        try:
            blob = bucket.blob(key)
            blob.upload_from_string(jpg_bytes, content_type="image/webp", timeout=15)
        except Exception:
            pass
    threading.Thread(target=_upload, daemon=True).start()


# ── Claude IR LUT for JPG rendering (matches client-side 'claude-ir') ──
# Built from Tb stops mapped to fractions over the 160–330K uint8 encoding range.
# This matches the client buildLUTfromTb() exactly.
_CLAUDE_IR_TB_STOPS = [
    (310, 12,12,22), (293, 70,70,82), (283, 120,120,132),
    (273, 180,180,192), (263, 216,218,228), (253, 140,210,220),
    (248, 68,180,196), (243, 32,148,166), (238, 40,178,116),
    (233, 96,208,68), (228, 192,220,40), (223, 238,196,48),
    (218, 228,132,48), (213, 214,78,56), (208, 180,36,68),
    (203, 196,48,156), (198, 168,64,200), (193, 120,48,180),
    # ice-blue cold tail (2026-09-30) — same stops as satellite_ir._IR_TB_STOPS
    (190, 64,24,140), (187, 40,60,196), (184, 76,116,236),
    (181, 136,164,250), (176, 152,168,248), (170, 255,255,255),
]

def _build_claude_ir_jpg_lut() -> np.ndarray:
    """Build 256-entry RGBA LUT matching the client claude-ir colormap."""
    vmin, vmax = 160.0, 330.0
    # Convert Tb stops to fraction stops (frac = 1 - (tb-vmin)/(vmax-vmin))
    frac_stops = []
    for tb, r, g, b in _CLAUDE_IR_TB_STOPS:
        f = 1.0 - (tb - vmin) / (vmax - vmin)
        frac_stops.append((f, r, g, b))
    frac_stops.sort(key=lambda s: s[0])

    lut = np.zeros((256, 4), dtype=np.uint8)
    for i in range(256):
        frac = i / 255.0
        # Find enclosing stops
        lo, hi = frac_stops[0], frac_stops[-1]
        for s in range(len(frac_stops) - 1):
            if frac_stops[s][0] <= frac <= frac_stops[s + 1][0]:
                lo, hi = frac_stops[s], frac_stops[s + 1]
                break
        t = 0.0 if hi[0] == lo[0] else (frac - lo[0]) / (hi[0] - lo[0])
        t = max(0.0, min(1.0, t))
        lut[i, 0] = int(lo[1] + t * (hi[1] - lo[1]) + 0.5)
        lut[i, 1] = int(lo[2] + t * (hi[2] - lo[2]) + 0.5)
        lut[i, 2] = int(lo[3] + t * (hi[3] - lo[3]) + 0.5)
        lut[i, 3] = 255
    return lut

_CLAUDE_IR_JPG_LUT = _build_claude_ir_jpg_lut()


def _warp_eq_to_mercator_local(field: np.ndarray, lat_min: float,
                               lat_max: float) -> np.ndarray:
    """Re-sample a small equirectangular cutout (rows uniform in latitude,
    top row = lat_max, bottom row = lat_min) onto a Mercator-y pixel grid
    spanning the SAME geographic lat range.

    Why: Leaflet's L.imageOverlay places an image between two corner
    lat/lons by linearly CSS-stretching it in *projected* (Web Mercator)
    screen space. An equirectangular source pixel labeled "lat L" therefore
    lands at the screen y-position that Mercator assigns to a different,
    higher latitude. For a ±10° storm cutout at 14°N the displacement is
    ~0.5-0.8° (≈80 km) — perceptible at eye scale. Pre-warping the source
    so rows are uniform in Mercator y makes the linear CSS-stretch produce
    a geographically correct image at the original lat bounds.

    This is the localized analogue of build_env_overlays._warp_eq_to_mercator;
    it operates on a small lat window rather than the global [+90, -90] range.

    Cap at ±WEB_MERC_LAT_MAX (85.05°) for numerical safety even though
    storm cutouts never approach the pole.
    """
    WEB_MERC_LAT_MAX = 85.05112877980659
    ny_in, nx_in = field.shape
    lat_max_c = max(min(lat_max,  WEB_MERC_LAT_MAX), -WEB_MERC_LAT_MAX)
    lat_min_c = max(min(lat_min,  WEB_MERC_LAT_MAX), -WEB_MERC_LAT_MAX)
    if lat_max_c <= lat_min_c:
        return field  # degenerate; skip warp
    # Mercator y at top/bottom of the cutout
    my_top = math.log(math.tan(math.pi / 4 + math.radians(lat_max_c) / 2))
    my_bot = math.log(math.tan(math.pi / 4 + math.radians(lat_min_c) / 2))
    # For each output row, find the lat whose Mercator-y matches that
    # row's linear-screen position between (my_top, my_bot).
    rows_out = np.arange(ny_in, dtype=np.float64)
    merc_y = my_top - (rows_out + 0.5) / ny_in * (my_top - my_bot)
    lats_out = np.degrees(np.arctan(np.sinh(merc_y)))
    # Equirectangular source row for each target lat. Nearest neighbor so
    # masked/NaN pixels don't blur across cloud edges. Rows are grid points
    # (satellite_ir builds them with linspace(lat_max, lat_min, ny)), so the
    # span is ny_in − 1 rows, not ny_in.
    src_rows = np.clip(
        np.round((lat_max - lats_out) / (lat_max - lat_min) * (ny_in - 1)).astype(int),
        0, ny_in - 1,
    )
    return field[src_rows, :].copy()


def _render_ir_jpg(tb_array: np.ndarray, quality: int = 75,
                   lat_bounds: tuple[float, float] | None = None) -> bytes | None:
    """Render a raw Tb array to WebP bytes using the Claude IR colormap.

    If `lat_bounds=(lat_min, lat_max)` is supplied, the array is Mercator-warped
    before colormap LUT lookup so the resulting image displays correctly when
    placed on a Web Mercator basemap via L.imageOverlay (linear CSS-stretch
    between projected corner positions). See _warp_eq_to_mercator_local."""
    from PIL import Image

    arr = np.asarray(tb_array, dtype=np.float32)
    if not np.any(np.isfinite(arr)):
        return None

    if lat_bounds is not None:
        arr = _warp_eq_to_mercator_local(arr, lat_bounds[0], lat_bounds[1])

    frac = 1.0 - (arr - _TB_VMIN) / (_TB_VMAX - _TB_VMIN)
    frac = np.clip(frac, 0.0, 1.0)
    indices = (frac * 255).astype(np.uint8)

    rgba = _CLAUDE_IR_JPG_LUT[indices]  # (H, W, 4)

    # NaN/invalid → black (JPG has no alpha)
    mask = ~np.isfinite(arr) | (arr <= 0)
    rgba[mask] = [0, 0, 0, 255]

    img = Image.fromarray(rgba, "RGBA").convert("RGB")
    buf = io.BytesIO()
    # WebP instead of JPEG: ~25-30% smaller at equivalent visual
    # quality on storm-cropped frames. Method 4 balances encode
    # speed vs compression ratio (range 0=fast, 6=slowest/smallest).
    img.save(buf, format="WEBP", quality=quality, method=4)
    return buf.getvalue()


# ── Claude WV colormap LUT ─────────────────────────────────────
# Designed to highlight dry-air signatures (CIMSS/CIRA convention):
#   warm Tb → terra-cotta/orange: dry intrusions, lower-trop holes
#   mid Tb  → cream / ivory:       transition (mid-trop moisture)
#   cool Tb → cyan/cobalt blues:   moist mid-trop
#   cold Tb → vivid greens:        deep convection / overshooting tops
#
# Mapping `frac = 1 - (Tb - vmin) / (vmax - vmin)`, so frac=0 at the
# warmest end of the WV band's encoding range (~260 K for 6.2 µm) and
# frac=1 at the coldest (~170 K). The warm end uses saturated burnt
# colors so a dry slot reads instantly; the cold end peaks in green
# to call out convective bursts. Built once at import time as a 256-row
# uint8 LUT — same fast lookup pattern as _CLAUDE_IR_JPG_LUT.
# SHARED diverging WV design — identical to build_ir_mosaic.py and
# satellite.js IR_COLORMAPS['wv'] so the global-map WV mosaic and the storm-card
# WV (this server-rendered WebP + the client LUT) match. Dry warm tail →
# dark→tan brown; light cream neutral ~232 K; moist → pale-blue→blue→teal→
# green→mint. frac = 1 - (Tb-170)/90 over BAND_RANGES[8] (170-260 K).
_CLAUDE_WV_FRAC_STOPS = [
    # frac   R    G    B       Tb
    (0.000,  45,  28,  12),   # 260 K  darkest brown (very dry)
    (0.056,  60,  38,  18),   # 255 K  dark espresso
    (0.122, 105,  68,  34),   # 249 K  brown
    (0.178, 158, 110,  60),   # 244 K  tan-brown
    (0.233, 205, 162, 105),   # 239 K  sand
    (0.278, 238, 212, 170),   # 235 K  pale sand
    (0.311, 250, 244, 230),   # 232 K  cream (neutral, lightest)
    (0.356, 212, 234, 246),   # 228 K  pale blue — moisture onset
    (0.411, 158, 206, 238),   # 223 K  light blue
    (0.467,  96, 170, 222),   # 218 K  blue
    (0.511,  48, 124, 200),   # 214 K  medium blue
    (0.567,  26,  88, 175),   # 209 K  deep blue
    (0.611,  26, 118, 156),   # 205 K  blue-teal
    (0.656,  34, 158, 128),   # 201 K  teal-green
    (0.711,  78, 198,  98),   # 196 K  green
    (0.800, 140, 225, 130),   # 188 K  light green
    (0.889, 200, 245, 195),   # 180 K  pale green
    (1.000, 240, 252, 228),   # 170 K  mint — deep convection / overshoot
]

def _build_claude_wv_lut() -> np.ndarray:
    """Build a 256-row RGBA uint8 LUT from the fraction stops."""
    stops = sorted(_CLAUDE_WV_FRAC_STOPS, key=lambda s: s[0])
    lut = np.zeros((256, 4), dtype=np.uint8)
    for i in range(256):
        f = i / 255.0
        lo, hi = stops[0], stops[-1]
        for s in range(len(stops) - 1):
            if stops[s][0] <= f <= stops[s + 1][0]:
                lo, hi = stops[s], stops[s + 1]
                break
        t = 0.0 if hi[0] == lo[0] else (f - lo[0]) / (hi[0] - lo[0])
        t = max(0.0, min(1.0, t))
        lut[i, 0] = int(lo[1] + t * (hi[1] - lo[1]) + 0.5)
        lut[i, 1] = int(lo[2] + t * (hi[2] - lo[2]) + 0.5)
        lut[i, 2] = int(lo[3] + t * (hi[3] - lo[3]) + 0.5)
        lut[i, 3] = 255
    return lut

_CLAUDE_WV_JPG_LUT = _build_claude_wv_lut()


def _render_band_jpg(data_array: np.ndarray, band: int,
                     vmin: float, vmax: float, quality: int = 75,
                     lat_bounds: tuple[float, float] | None = None) -> bytes | None:
    """Render a WV or Vis band array to WebP bytes.

    WV: Claude-inspired CIMSS-style palette via LUT lookup — dry air
        in terra-cotta/orange, mid moisture in cream→cyan, deep
        convection in vivid green.
    Vis: grayscale (dark=low reflectance, white=clouds).

    If `lat_bounds=(lat_min, lat_max)` is supplied, the array is
    Mercator-warped before colormap lookup so the WebP displays
    correctly when placed on a Web Mercator basemap via L.imageOverlay.
    Today the band path renders into a flat <canvas> (microwave-compare
    modal) so the warp is opt-in; pass None to skip it."""
    from PIL import Image

    arr = np.asarray(data_array, dtype=np.float32)
    if not np.any(np.isfinite(arr)):
        return None

    if lat_bounds is not None:
        arr = _warp_eq_to_mercator_local(arr, lat_bounds[0], lat_bounds[1])

    mask = ~np.isfinite(arr)

    if band == WV_BAND:
        # Invert so warm Tb (dry) → frac 0, cold Tb (convection) → frac 1.
        # The LUT then maps frac to the Claude WV palette in one shot.
        frac = np.clip(1.0 - (arr - vmin) / (vmax - vmin), 0.0, 1.0)
        indices = (frac * 255).astype(np.uint8)
        rgba = _CLAUDE_WV_JPG_LUT[indices]
        rgb = rgba[..., :3]
    elif band == 7:
        # SWIR (Band 7, 3.9 µm) — nighttime fallback for Visible.
        # Invert so cold Tb (clouds) → bright, warm Tb (surface) → dark.
        # Visually mimics nighttime visible imagery (cf. Tropical Tidbits
        # "vis_swir"). Slight gamma stretch to brighten mid-tones.
        frac = np.clip(1.0 - (arr - vmin) / (vmax - vmin), 0.0, 1.0)
        gray = (np.power(frac, 0.7) * 245 + 10).astype(np.uint8)
        rgb = np.stack([gray, gray, gray], axis=-1)
    else:
        # Vis: no inversion — high reflectance = bright (white clouds)
        frac = np.clip((arr - vmin) / (vmax - vmin), 0.0, 1.0)
        gray = (frac * 245 + 10).astype(np.uint8)
        rgb = np.stack([gray, gray, gray], axis=-1)

    rgb = rgb.copy()  # writable for the mask blackout below
    rgb[mask] = [0, 0, 0]

    img = Image.fromarray(rgb, "RGB")
    buf = io.BytesIO()
    # WebP — same encoding as the IR path (smaller than JPEG at equal quality)
    img.save(buf, format="WEBP", quality=quality, method=4)
    return buf.getvalue()


def _resolve_frame_at(at: str, frame_times: list, interval_min: int):
    """Resolve a time-keyed frame request (`at=YYYYMMDDHHMM`, dashes/colons/
    T/Z tolerated) to the nearest index in oldest-first `frame_times`.

    Returns the index, or raises: 400 for an unparsable value, 404 when the
    requested time falls outside the lookback window (more than one slot from
    every frame) — so callers (the MW-compare fallback) get a definitive miss
    instead of a silently wrong nearest frame.
    """
    s = (at or "").strip()
    for ch in "-:TZtz ":
        s = s.replace(ch, "")
    s = s[:12]
    if len(s) != 12 or not s.isdigit():
        raise HTTPException(status_code=400, detail=f"unparsable at= time {at!r}")
    try:
        t = _dt(int(s[:4]), int(s[4:6]), int(s[6:8]),
                int(s[8:10]), int(s[10:12]), tzinfo=timezone.utc)
    except ValueError:
        raise HTTPException(status_code=400, detail=f"invalid at= time {at!r}")
    if not frame_times:
        raise HTTPException(status_code=404, detail="no frames in window")
    idx = min(range(len(frame_times)),
              key=lambda i: abs((frame_times[i] - t).total_seconds()))
    if abs((frame_times[idx] - t).total_seconds()) > interval_min * 60:
        raise HTTPException(
            status_code=404,
            detail=f"at= time {at} outside the lookback window")
    return idx


def _at_cache_control(target_dt) -> str:
    """Cache-Control for time-keyed (`at=`) frame URLs. Unlike frame_index
    URLs — whose meaning slides every 10 minutes, forcing short TTLs — a
    time-keyed frame is stable once the best-track interpolation around it
    has settled (~12 h; before that a new fix can shift the crop center), so
    old frames get a week at the edge and each render is served from
    Cloudflare thereafter."""
    age_h = (_dt.now(timezone.utc) - target_dt).total_seconds() / 3600.0
    if age_h >= 12:
        return "public, max-age=604800"
    return "public, max-age=300, stale-while-revalidate=3600"


@router.get("/storm/{atcf_id}/band-frame.jpg")
def get_band_frame_jpg(
    atcf_id: str,
    band: int = Query(8, description="Band number: 8=WV, 2=Vis"),
    frame_index: int = Query(0, ge=0),
    lookback_hours: float = Query(6.0, ge=1, le=24),
    radius_deg: float = Query(10.0, ge=1.0, le=12.0),
    interval_min: int = Query(30, ge=10, le=60),
    at: str = Query(None, description="Time-keyed frame lookup (YYYYMMDDHHMM); overrides frame_index"),
):
    """Return a pre-rendered WV/Vis band frame as a JPEG image."""
    _require_cached_radius(radius_deg)
    _ensure_fresh_cache()
    storm = None
    with _active_storms_lock:
        for s in _active_storms_cache["storms"]:
            if s["atcf_id"].upper() == atcf_id.upper():
                storm = dict(s)
                break

    if not storm:
        raise HTTPException(status_code=404, detail=f"Storm {atcf_id} not found")

    center_lat = storm["lat"]
    center_lon = storm["lon"]
    half = radius_deg
    box_deg = radius_deg * 2

    frame_times = build_frame_times(
        _dt.now(timezone.utc), lookback_hours, interval_min
    )
    frame_times = list(reversed(frame_times))

    if at:
        frame_index = _resolve_frame_at(at, frame_times, interval_min)
    if frame_index >= len(frame_times):
        raise HTTPException(status_code=400, detail=f"frame_index {frame_index} out of range")

    target_dt = frame_times[frame_index]
    dt_str = target_dt.strftime("%Y%m%d%H%M")

    # Interpolated storm position at this frame's time — used for the
    # cutout center AND cache keys so the band frame co-registers with the
    # IR frame (which centers on the same interp position) and the MW
    # compare panel. Mirrors get_ir_frame_jpg. Falls back to the advisory
    # fix for newly-formed storms with no track yet.
    center_lat, center_lon = _interp_pos_at(atcf_id, target_dt, center_lat, center_lon)

    bounds = [
        [center_lat - half, center_lon - half],
        [center_lat + half, center_lon + half],
    ]
    # Label from the storm's ADVISORY lon (same lon the fetch below selects
    # with) so the X-Satellite header matches the imagery — the interp
    # center_lon can sit on the other side of the -105° E/W boundary.
    bucket, _ = select_goes_sat(storm["lon"], target_dt)
    sat_name = satellite_name_from_bucket(bucket)

    meta_headers = {
        "Cache-Control": (_at_cache_control(target_dt) if at
                          else "public, max-age=300"),
        "X-Frame-Index": str(frame_index),
        "X-Total-Frames": str(len(frame_times)),
        "X-Datetime": target_dt.strftime("%Y-%m-%dT%H:%M:%SZ"),
        "X-Satellite": sat_name,
        "X-Bounds": json.dumps(bounds),
        "X-Band": str(band),
        "Access-Control-Expose-Headers": "X-Frame-Index, X-Total-Frames, X-Datetime, X-Satellite, X-Bounds, X-Band",
    }

    # Check GCS JPG cache
    cached_jpg = _gcs_jpg_get(atcf_id.upper(), dt_str, band=band,
                              lat=center_lat, lon=center_lon)
    if cached_jpg:
        return Response(content=cached_jpg, media_type="image/webp", headers=meta_headers)

    # Fallback: check if raw Tb is cached and render JPG from it
    cached_raw = _gcs_band_get(band, atcf_id.upper(), dt_str, lat=center_lat, lon=center_lon)
    if cached_raw is not None and cached_raw.get("tb_data"):
        try:
            binfo = BAND_RANGES.get(band, BAND_RANGES[13])
            encoded = np.frombuffer(
                base64.b64decode(cached_raw["tb_data"]), dtype=np.uint8
            ).reshape((cached_raw["tb_rows"], cached_raw["tb_cols"]))
            bvmin, bvmax = binfo["vmin"], binfo["vmax"]
            decoded = ((encoded.astype(np.float32) - 1) / (254.0 / (bvmax - bvmin))) + bvmin
            decoded[encoded == 0] = np.nan
            jpg_bytes = _render_band_jpg(decoded, band, bvmin, bvmax)
            if jpg_bytes:
                _gcs_jpg_put(atcf_id.upper(), dt_str, jpg_bytes, band=band,
                             lat=center_lat, lon=center_lon)
                return Response(content=jpg_bytes, media_type="image/webp", headers=meta_headers)
        except Exception:
            pass

    # Render fresh from S3
    try:
        raw = fetch_band_raw(center_lat, center_lon, target_dt, box_deg, band=band,
                         max_substitution_min=_ANIM_MAX_SUBSTITUTION_MIN,
                         select_lon=storm["lon"])
    except Exception:
        raise HTTPException(status_code=502, detail=f"No band {band} data")

    if not raw or raw.get("data") is None:
        raise HTTPException(status_code=502, detail=f"No band {band} data for frame {frame_index}")

    binfo = BAND_RANGES.get(band, BAND_RANGES[13])
    jpg_bytes = _render_band_jpg(raw["data"], band, binfo["vmin"], binfo["vmax"])
    if not jpg_bytes:
        raise HTTPException(status_code=502, detail="Band rendering failed")

    _gcs_jpg_put(atcf_id.upper(), dt_str, jpg_bytes, band=band,
                 lat=center_lat, lon=center_lon)
    del raw
    return Response(content=jpg_bytes, media_type="image/webp", headers=meta_headers)


# ---------------------------------------------------------------------------
# Band Frames Bundle — WV/Vis WebPs in one binary response
# ---------------------------------------------------------------------------

def _get_or_render_band_jpg(
    atcf_upper: str, interp_lat: float, interp_lon: float,
    target_dt: _dt, radius_deg: float, band: int,
) -> tuple[bytes | None, str]:
    """Bundle helper for WV/Vis bands — mirrors _get_or_render_ir_jpg.

    GCS-JPG → cached-raw → fresh-S3 fallback chain. For Vis (band 2)
    the chain may legitimately return (None, sat_name) at night when
    solar elevation drops too low for usable imagery — caller marks the
    frame as missing in the bundle header and the client skips it.
    """
    box_deg = radius_deg * 2.0
    dt_str = target_dt.strftime("%Y%m%d%H%M")
    # Selection + label pinned to the storm's advisory lon so all frames
    # of one bundle use (and report) the same satellite — see _sat_select_lon.
    sel_lon = _sat_select_lon(atcf_upper, interp_lon)
    bucket, _ = select_goes_sat(sel_lon, target_dt)
    sat_name = satellite_name_from_bucket(bucket)

    # Vis is daytime-only — skip cleanly when sun is too low
    if band == VIS_BAND:
        se = _solar_elevation(interp_lat, interp_lon, target_dt)
        if se < -6:
            return None, sat_name

    # Warmest: pre-rendered WebP in GCS (band-specific cache prefix)
    cached_jpg = _gcs_jpg_get(atcf_upper, dt_str, band=band,
                              lat=interp_lat, lon=interp_lon)
    if cached_jpg:
        return cached_jpg, sat_name

    # Next: render from cached raw uint8 (skips S3)
    cached_raw = _gcs_band_get(band, atcf_upper, dt_str,
                              lat=interp_lat, lon=interp_lon)
    if cached_raw is not None and cached_raw.get("tb_data"):
        try:
            binfo = BAND_RANGES.get(band, BAND_RANGES[13])
            encoded = np.frombuffer(
                base64.b64decode(cached_raw["tb_data"]), dtype=np.uint8
            ).reshape((cached_raw["tb_rows"], cached_raw["tb_cols"]))
            bvmin, bvmax = binfo["vmin"], binfo["vmax"]
            decoded = ((encoded.astype(np.float32) - 1) / (254.0 / (bvmax - bvmin))) + bvmin
            decoded[encoded == 0] = np.nan
            jpg_bytes = _render_band_jpg(decoded, band, bvmin, bvmax)
            if jpg_bytes:
                _gcs_jpg_put(atcf_upper, dt_str, jpg_bytes, band=band,
                             lat=interp_lat, lon=interp_lon)
                return jpg_bytes, sat_name
        except Exception:
            pass

    # Coldest: fetch from S3 + render. Vis L1b segments are 16× the IR
    # data per frame, so cold loads here are noticeably slower than IR
    # cold loads. The bundle's parallel fan-out still completes in
    # max-frame-time wall clock instead of N × per-frame-time.
    try:
        raw = fetch_band_raw(interp_lat, interp_lon, target_dt, box_deg, band=band,
                             max_substitution_min=_ANIM_MAX_SUBSTITUTION_MIN,
                             select_lon=sel_lon)
    except Exception:
        return None, sat_name
    if not raw or raw.get("data") is None:
        return None, sat_name
    binfo = BAND_RANGES.get(band, BAND_RANGES[13])
    jpg_bytes = _render_band_jpg(raw["data"], band, binfo["vmin"], binfo["vmax"])
    if jpg_bytes:
        _gcs_jpg_put(atcf_upper, dt_str, jpg_bytes, band=band,
                     lat=interp_lat, lon=interp_lon)
        return jpg_bytes, raw.get("satellite", sat_name)
    return None, sat_name


@router.get("/storm/{atcf_id}/band-frames-bundle")
def get_storm_band_frames_bundle(
    atcf_id: str,
    band: int = Query(8, description="Band: 8=WV (6.2 µm), 2=Vis (0.64 µm), 7=SWIR (3.9 µm, night fallback for Vis)"),
    lookback_hours: float = Query(6.0, ge=1, le=24),
    radius_deg: float = Query(10.0, ge=1.0, le=12.0),
    interval_min: int = Query(15, ge=10, le=60),
):
    """Return all WV or Vis band frames for a storm in one packed binary
    response. Same wire format as /ir-frames-bundle:
        [uint32 LE header_length][JSON header][concat WebP bytes]

    Why this matters for the Storm Satellite WV/Vis compare view:
    previously each band frame was fetched via /band-frame.jpg in a
    per-frame waterfall. With Vis prewarm capped at the 4 most-recent
    frames (Vis L1b is 16× the IR data per segment), most older frames
    were cold-cache → 25 × ~5-10 s of serialized S3 work. The bundle
    fans out across frames with ThreadPoolExecutor(max_workers=4) so
    total wall time ≈ slowest-frame fetch.

    Vis frames that fall outside daylight (solar elevation < -6°) are
    marked byte_length=0 with an "error":"nighttime" entry so the
    client can skip them without showing black overlays.
    """
    import struct
    from concurrent.futures import ThreadPoolExecutor

    _require_cached_radius(radius_deg)
    _ensure_fresh_cache()
    storm = None
    with _active_storms_lock:
        for s in _active_storms_cache["storms"]:
            if s["atcf_id"].upper() == atcf_id.upper():
                storm = dict(s)
                break

    if not storm:
        raise HTTPException(status_code=404, detail=f"Storm {atcf_id} not found")

    atcf_upper = atcf_id.upper()
    # Freshness + single-flight guard -- see /ir-raw-bundle for rationale.
    key = _ondemand_bundle_key("band", atcf_upper, lookback_hours,
                               radius_deg, interval_min, band=band)
    if _ondemand_302_fresh(key):
        return RedirectResponse(
            _public_bundle_url(key),
            status_code=302,
            headers={"Cache-Control": "no-store"},
        )
    # Single-flight: concurrent requests for the same key serialize here;
    # losers re-check freshness inside and 302 without rebuilding.
    with _ondemand_302_lock(key):
        if _ondemand_302_fresh(key):
            return RedirectResponse(
                _public_bundle_url(key),
                status_code=302,
                headers={"Cache-Control": "no-store"},
            )
        center_lat = storm["lat"]
        center_lon = storm["lon"]
        half = radius_deg

        center_dt = _dt.now(timezone.utc)
        frame_times = build_frame_times(center_dt, lookback_hours, interval_min)
        frame_times = list(reversed(frame_times))

        latest_dt = frame_times[-1] if frame_times else center_dt
        s_ilat, s_ilon = _interp_pos_at(atcf_id, latest_dt, center_lat, center_lon)
        bounds = [
            [s_ilat - half, s_ilon - half],
            [s_ilat + half, s_ilon + half],
        ]

        def _worker(item):
            i, target_dt = item
            try:
                ilat, ilon = _interp_pos_at(
                    atcf_id, target_dt, center_lat, center_lon)
                # Bound the heavy GCS-miss render under the global raw-fetch
                # semaphore so a burst of concurrent band bundles can't pile up
                # unbounded float32 cutouts and OOM-kill the 4 GiB instance (same
                # failure mode #41 fixed for ir-raw-bundle). _get_or_render_band_jpg
                # is a bundle-only helper (not shared with the semaphore-holding
                # single-frame endpoints), so acquiring here cannot double-acquire.
                # Cache hits inside the helper return fast and release the permit
                # almost immediately. On overload, return the frame as a graceful
                # per-frame error so the bundle still completes (byte_length=0).
                if not _raw_fetch_semaphore.acquire(timeout=60):
                    return (i, None, "", None, False, "overloaded")
                try:
                    jpg, sat = _get_or_render_band_jpg(
                        atcf_upper, ilat, ilon, target_dt, radius_deg, band,
                    )
                finally:
                    _raw_fetch_semaphore.release()
                frame_bounds = [
                    [ilat - half, ilon - half],
                    [ilat + half, ilon + half],
                ]
                # Real solar gate for the Vis "nighttime" label: a missing Vis
                # frame is only genuinely "nighttime" when the sun is actually
                # down. A daytime gap (upstream Band-2 latency/scan miss) must NOT
                # be labelled night — that mislabels the SWIR fallback as a night
                # frame on the client.
                is_night = (band == VIS_BAND and
                            _solar_elevation(ilat, ilon, target_dt) < -6)
                return (i, jpg, sat, frame_bounds, is_night, None)
            except Exception as ex:
                return (i, None, "", None, False, str(ex))

        indexed = list(enumerate(frame_times))
        # 4 workers: the global _raw_fetch_semaphore (cap 3) is the real OOM cap,
        # so spawning more threads than that just blocks on the permit. Matches
        # ir-raw-bundle's pool size (#41).
        with ThreadPoolExecutor(max_workers=4) as pool:
            results = list(pool.map(_worker, indexed))
        results.sort(key=lambda r: r[0])

        # Screen for anomalous scans (same "pops out and comes back" check the
        # IR/prebuilt-WV bundles use) and queue any flagged slot for self-heal on
        # the next prewarm cycle. frame_times is oldest-first, index-aligned.
        jpgs_by_idx = [None] * len(frame_times)
        for i, jpg, sat, fbounds, is_night, err in results:
            if jpg and err is None:
                jpgs_by_idx[i] = jpg
        band_anom_idx = _screen_and_queue_anomalies(
            atcf_upper, frame_times, jpgs_by_idx, label=f"band{band} (on-demand)",
            band=band)

        frame_headers = []
        payloads: list[bytes] = []
        offset = 0
        summary_sat = ""

        for i, jpg, sat, fbounds, is_night, err in results:
            target_dt = frame_times[i]
            iso_dt = target_dt.strftime("%Y-%m-%dT%H:%M:%SZ")
            # On-demand bounds are already a fresh, consistent interpolation
            # (no render-once manifest here), so the recenter target is just the
            # bounds center — emitted so the frontend always finds a `recenter`
            # field regardless of which build path served the bundle.
            rc = ([round((fbounds[0][0] + fbounds[1][0]) / 2, 4),
                   round((fbounds[0][1] + fbounds[1][1]) / 2, 4)]
                  if fbounds else None)
            is_anom = i in band_anom_idx
            if not jpg or err is not None or is_anom:
                # Distinguish anomalous scan, nighttime (expected for Vis), errors
                if is_anom:
                    err_msg = "anomalous_scan"
                elif err:
                    err_msg = err
                elif band == VIS_BAND:
                    # Only call it night when the sun is actually down; a daytime
                    # Band-2 gap is "no_data" so the client labels the SWIR
                    # fallback "(SWIR)" not "(SWIR night)".
                    err_msg = "nighttime" if is_night else "no_data"
                else:
                    err_msg = "no_data"
                frame_headers.append({
                    "index": i,
                    "datetime_utc": iso_dt,
                    "satellite": sat or "",
                    "bounds": fbounds,
                    "recenter": rc,
                    "byte_offset": offset,
                    "byte_length": 0,
                    "error": err_msg,
                })
                continue
            frame_headers.append({
                "index": i,
                "datetime_utc": iso_dt,
                "satellite": sat or "",
                "bounds": fbounds,
                "recenter": rc,
                "byte_offset": offset,
                "byte_length": len(jpg),
            })
            payloads.append(jpg)
            offset += len(jpg)
            summary_sat = sat or summary_sat

        binfo = BAND_RANGES.get(band, BAND_RANGES[13])
        header = {
            "total_frames": len(frame_times),
            "bounds": bounds,
            "satellite": summary_sat,
            "band": band,
            "data_type": binfo["data_type"],
            "vmin": binfo["vmin"],
            "vmax": binfo["vmax"],
            "lookback_hours": lookback_hours,
            "interval_min": interval_min,
            "radius_deg": radius_deg,
            "media_type": "image/webp",
            "frames": frame_headers,
        }
        header_json = json.dumps(header, separators=(",", ":")).encode("utf-8")
        body = struct.pack("<I", len(header_json)) + header_json + b"".join(payloads)

        # Write to public GCS + 302-redirect rather than returning the bytes
        # through Cloud Run (which buffers + caps responses at ~32 MiB → empty 500
        # for large bundles). WebP payloads are already codec-compressed, so do
        # NOT gzip (gzip_content=False) — matches the prewarm band bundle.
        _upload_public_bundle(key, body, gzip_content=False)
        _ondemand_302_stamp(key)  # success only -- an upload exception skips the stamp
        return RedirectResponse(
            _public_bundle_url(key),
            status_code=302,
            headers={"Cache-Control": "no-store"},
        )


@router.get("/storm/{atcf_id}/ir-frames-meta")
def get_ir_frames_meta(
    atcf_id: str,
    lookback_hours: float = Query(6.0, ge=1, le=24),
    radius_deg: float = Query(10.0, ge=1.0, le=12.0),
    interval_min: int = Query(30, ge=10, le=60),
):
    """Return frame metadata (times, bounds) without image data.

    Lets the frontend know how many frames exist and construct JPG URLs
    before fetching any images.
    """
    _ensure_fresh_cache()
    storm = None
    with _active_storms_lock:
        for s in _active_storms_cache["storms"]:
            if s["atcf_id"].upper() == atcf_id.upper():
                storm = dict(s)
                break

    if not storm:
        raise HTTPException(status_code=404, detail=f"Storm {atcf_id} not found")

    center_lat = storm["lat"]
    center_lon = storm["lon"]
    half = radius_deg

    frame_times = build_frame_times(
        _dt.now(timezone.utc), lookback_hours, interval_min
    )
    frame_times = list(reversed(frame_times))  # oldest first (idx 0 = oldest)

    # Determine satellite
    bucket, sat_key = select_goes_sat(center_lon, _dt.now(timezone.utc))

    frames = []
    for i, ft in enumerate(frame_times):
        # Per-frame center = the storm's INTERPOLATED position at this
        # frame's time — exactly what /ir-frame.jpg crops the cutout on
        # (so the cutout's true center, not the current advisory fix
        # which can be hours stale when JTWC skips a cycle). Consumers
        # like the IR↔MW compare modal co-register both panels on this,
        # not on storm["lat"]/["lon"], so the graticules line up.
        ilat, ilon = _interp_pos_at(atcf_id, ft, center_lat, center_lon)
        frames.append({
            "index": i,
            "datetime_utc": ft.strftime("%Y-%m-%dT%H:%M:%SZ"),
            "center": [ilat, ilon],
            "bounds": [
                [ilat - half, ilon - half],
                [ilat + half, ilon + half],
            ],
        })

    return JSONResponse(
        content={
            "frames": frames,
            "bounds": [
                [center_lat - half, center_lon - half],
                [center_lat + half, center_lon + half],
            ],
            "total_frames": len(frame_times),
            "satellite": satellite_name_from_bucket(bucket),
        },
        headers={"Cache-Control": "public, max-age=120"},
    )


@router.get("/storm/{atcf_id}/ir-frame.jpg")
def get_ir_frame_jpg(
    atcf_id: str,
    frame_index: int = Query(0, ge=-1),
    lookback_hours: float = Query(6.0, ge=1, le=24),
    radius_deg: float = Query(10.0, ge=1.0, le=12.0),
    interval_min: int = Query(30, ge=10, le=60),
    warp: str = Query("mercator", pattern="^(mercator|none)$"),
    at: str = Query(None, description="Time-keyed frame lookup (YYYYMMDDHHMM); overrides frame_index"),
):
    """Return a pre-rendered IR frame as a JPEG image.

    Much faster than GIBS tile layers: single ~60KB image vs ~16 tiles.
    Metadata (bounds, time, satellite) is in response headers to avoid
    needing a separate metadata call.

    warp="mercator" (default) pre-warps the cutout to Web Mercator so it
    overlays correctly on the Leaflet detail map (L.imageOverlay linear
    CSS-stretch). warp="none" returns the native equirectangular render —
    used by the IR↔MW compare modal, whose canvas crop + lat/lon grid are
    linear in latitude, so a Mercator image there mismatches the (also
    equirectangular) microwave panel. The equirectangular variant is
    rendered on the fly and NOT written to the shared jpg cache, which
    holds only Mercator frames for the map.
    """
    # The shared WebP cache (_gcs_jpg_get/_put) is keyed on storm + time +
    # position, NOT radius, and every frontend caller sends radius_deg=10. Any
    # other radius both missed the cache (a 30-85 s full-disk render each — a
    # referer-less scraper sending radius_deg=6 ran ~47 min of renders in 72 min
    # on 2026-09-30) and then wrote its smaller cutout under the radius-10 key,
    # so later viewers got a 12° image stretched over 20° bounds. Refuse it
    # before doing any work.
    if abs(float(radius_deg) - _PREFETCH_RADIUS_DEG) > 1e-6:
        raise HTTPException(
            status_code=400,
            detail=f"radius_deg must be {_PREFETCH_RADIUS_DEG:g} (the only cutout this endpoint serves)")

    _ensure_fresh_cache()
    storm = None
    with _active_storms_lock:
        for s in _active_storms_cache["storms"]:
            if s["atcf_id"].upper() == atcf_id.upper():
                storm = dict(s)
                break

    if not storm:
        raise HTTPException(status_code=404, detail=f"Storm {atcf_id} not found")

    center_lat = storm["lat"]
    center_lon = storm["lon"]
    box_deg = radius_deg * 2
    half = radius_deg

    frame_times = build_frame_times(
        _dt.now(timezone.utc), lookback_hours, interval_min
    )
    frame_times = list(reversed(frame_times))  # oldest first (idx 0 = oldest)

    if at:
        frame_index = _resolve_frame_at(at, frame_times, interval_min)

    # frame_index=-1 → "latest AVAILABLE frame" (single-call thumbnail with no
    # prior frames-meta lookup). The absolute newest slot is often too recent
    # to have published satellite imagery, so a cold render of it 502s. To stay
    # fast and reliable we (1) prefer the most recent frame already in the jpg
    # cache, then (2) fall back to the newest frame old enough to have imagery
    # (~40 min covers GOES/Himawari publish latency), and only (3) the newest
    # slot as a last resort.
    if frame_index < 0 and frame_times:
        now_utc = _dt.now(timezone.utc)
        picked = None
        if warp.lower() != "none":
            # Fast path: the per-storm manifest records every prewarmed frame's
            # dt in ONE object. Pick the newest dt that lands on our frame grid
            # — a single GCS read instead of up to ~13 sequential jpg downloads
            # (the old scan fetched each frame in full just to test existence,
            # then the code below re-fetched the winner: a double download on
            # every warm hit). The prewarm renders on a 10-min grid, so the
            # thumbnail's 30-min slots are always a subset of its keys.
            manifest = _gcs_manifest_get(atcf_id.upper())
            if manifest:
                grid = {}
                for _idx, _ft in enumerate(frame_times):
                    grid[_ft.strftime("%Y%m%d%H%M")] = _idx
                for _dstr in sorted(manifest.keys(), reverse=True):
                    if _dstr in grid:
                        picked = grid[_dstr]
                        break
        if picked is None:
            # Fallback (manifest miss / equirectangular variant): newest frame
            # old enough to have published imagery (~40 min publish latency).
            for _idx in range(len(frame_times) - 1, -1, -1):
                if (now_utc - frame_times[_idx]).total_seconds() >= 40 * 60:
                    picked = _idx
                    break
        frame_index = picked if picked is not None else (len(frame_times) - 1)

    if frame_index < 0 or frame_index >= len(frame_times):
        raise HTTPException(status_code=400, detail=f"frame_index {frame_index} out of range")

    target_dt = frame_times[frame_index]
    dt_str = target_dt.strftime("%Y%m%d%H%M")

    # Bounds for Leaflet overlay
    bounds = [
        [center_lat - half, center_lon - half],
        [center_lat + half, center_lon + half],
    ]
    bucket, _ = select_goes_sat(center_lon, target_dt)
    sat_name = satellite_name_from_bucket(bucket)

    # Common response headers with metadata
    meta_headers = {
        # max-age=300 keeps a fresh-enough latest frame; stale-while-revalidate
        # lets the browser repaint the gallery instantly from cache on revisit /
        # tab-switch while it refreshes in the background — no extra server work.
        # Time-keyed (at=) requests for settled frames instead get a week.
        "Cache-Control": (_at_cache_control(target_dt) if at
                          else "public, max-age=300, stale-while-revalidate=86400"),
        "X-Frame-Index": str(frame_index),
        "X-Total-Frames": str(len(frame_times)),
        "X-Datetime": target_dt.strftime("%Y-%m-%dT%H:%M:%SZ"),
        "X-Satellite": sat_name,
        "X-Bounds": json.dumps(bounds),
        "Access-Control-Expose-Headers": "X-Frame-Index, X-Total-Frames, X-Datetime, X-Satellite, X-Bounds",
    }

    # Interpolated storm position at this frame's time — used for the
    # Tb cache key, the cutout center, AND the WebP cache key so the
    # cached frame's bounds line up with its key. Computed FIRST so
    # the JPG-cache lookup below sees the interp position.
    ilat, ilon = _interp_pos_at(atcf_id, target_dt, center_lat, center_lon)

    # Mercator (default) vs native equirectangular (compare modal). The
    # shared jpg cache holds only Mercator frames, so the equirectangular
    # variant skips the cache entirely (read + write).
    mercator = warp.lower() != "none"
    lat_bounds = (ilat - half, ilat + half) if mercator else None

    # Check GCS JPG cache (position-keyed) — Mercator frames only.
    if mercator:
        cached_jpg = _gcs_jpg_get(atcf_id.upper(), dt_str, lat=ilat, lon=ilon)
        if cached_jpg:
            return Response(content=cached_jpg, media_type="image/webp", headers=meta_headers)

    # Fallback: check if raw Tb uint8 is cached in GCS (populated by pre-fetch)
    # and render JPG from it — avoids the S3 round-trip entirely.
    cached_raw = _gcs_rt_get(atcf_id.upper(), dt_str,
                            lat=ilat, lon=ilon, radius_deg=radius_deg)
    if cached_raw is not None and cached_raw.get("tb_data"):
        try:
            encoded = np.frombuffer(
                base64.b64decode(cached_raw["tb_data"]), dtype=np.uint8
            ).reshape((cached_raw["tb_rows"], cached_raw["tb_cols"]))
            decoded_tb = ((encoded.astype(np.float32) - 1) / _TB_SCALE) + _TB_VMIN
            decoded_tb[encoded == 0] = np.nan
            jpg_bytes = _render_ir_jpg(decoded_tb, lat_bounds=lat_bounds)
            if jpg_bytes:
                if mercator:
                    _gcs_jpg_put(atcf_id.upper(), dt_str, jpg_bytes,
                                 lat=ilat, lon=ilon)
                return Response(content=jpg_bytes, media_type="image/webp", headers=meta_headers)
        except Exception:
            pass  # Fall through to S3 fetch

    # Render fresh from S3 satellite data (cutout centered on interpolated pos;
    # satellite selection pinned to the advisory lon, matching X-Satellite above)
    raw = fetch_ir_tb_raw(ilat, ilon, target_dt, box_deg,
                          max_substitution_min=_ANIM_MAX_SUBSTITUTION_MIN,
                          select_lon=center_lon)
    if not raw or raw.get("tb") is None:
        raise HTTPException(status_code=502, detail=f"No IR data for frame {frame_index}")

    jpg_bytes = _render_ir_jpg(raw["tb"], lat_bounds=lat_bounds)
    if not jpg_bytes:
        raise HTTPException(status_code=502, detail="IR rendering failed")

    # Cache to GCS (Mercator frames only — the equirectangular compare
    # variant is one-off and must not overwrite the map's cache entry).
    if mercator:
        _gcs_jpg_put(atcf_id.upper(), dt_str, jpg_bytes, lat=ilat, lon=ilon)

    del raw

    return Response(content=jpg_bytes, media_type="image/webp", headers=meta_headers)


# ---------------------------------------------------------------------------
# Display Frames Bundle — all WebPs in one binary response
# ---------------------------------------------------------------------------

def _get_or_render_ir_jpg(
    atcf_upper: str, interp_lat: float, interp_lon: float,
    target_dt: _dt, radius_deg: float,
) -> tuple[bytes | None, str]:
    """Bundle-endpoint helper: return one frame's WebP bytes + satellite name.

    interp_lat/lon should be the storm's INTERPOLATED track position at
    target_dt (the bundle endpoint computes this before fan-out). It's
    used for both the Tb-cache key and the cutout center so the cached
    frame's bounds line up with its key.

    Mirrors the GCS-JPG → cached-raw-Tb → S3-fresh fallback chain in
    get_ir_frame_jpg. Returns (None, sat_name) when no data is available.
    """
    box_deg = radius_deg * 2.0
    half = radius_deg
    dt_str = target_dt.strftime("%Y%m%d%H%M")
    # Selection + label pinned to the storm's advisory lon — see _sat_select_lon.
    sel_lon = _sat_select_lon(atcf_upper, interp_lon)
    bucket, _ = select_goes_sat(sel_lon, target_dt)
    sat_name = satellite_name_from_bucket(bucket)

    # Warmest path: pre-rendered Mercator-warped WebP in GCS (position-
    # keyed so a best-track update invalidates the stale entry).
    cached_jpg = _gcs_jpg_get(atcf_upper, dt_str,
                              lat=interp_lat, lon=interp_lon)
    if cached_jpg:
        return cached_jpg, sat_name

    # Next: render from cached raw Tb (skips S3 round-trip)
    cached_raw = _gcs_rt_get(atcf_upper, dt_str,
                            lat=interp_lat, lon=interp_lon,
                            radius_deg=radius_deg)
    if cached_raw is not None and cached_raw.get("tb_data"):
        try:
            encoded = np.frombuffer(
                base64.b64decode(cached_raw["tb_data"]), dtype=np.uint8
            ).reshape((cached_raw["tb_rows"], cached_raw["tb_cols"]))
            decoded_tb = ((encoded.astype(np.float32) - 1) / _TB_SCALE) + _TB_VMIN
            decoded_tb[encoded == 0] = np.nan
            jpg_bytes = _render_ir_jpg(
                decoded_tb,
                lat_bounds=(interp_lat - half, interp_lat + half),
            )
            if jpg_bytes:
                _gcs_jpg_put(atcf_upper, dt_str, jpg_bytes,
                             lat=interp_lat, lon=interp_lon)
                return jpg_bytes, sat_name
        except Exception:
            pass

    # Coldest: fetch Tb from S3 + render
    try:
        raw = fetch_ir_tb_raw(interp_lat, interp_lon, target_dt, box_deg,
                          max_substitution_min=_ANIM_MAX_SUBSTITUTION_MIN,
                          select_lon=sel_lon)
    except Exception:
        return None, sat_name
    if not raw or raw.get("tb") is None:
        return None, sat_name
    jpg_bytes = _render_ir_jpg(
        raw["tb"],
        lat_bounds=(interp_lat - half, interp_lat + half),
    )
    if jpg_bytes:
        _gcs_jpg_put(atcf_upper, dt_str, jpg_bytes,
                     lat=interp_lat, lon=interp_lon)
        return jpg_bytes, raw.get("satellite", sat_name)
    return None, sat_name


@router.get("/storm/{atcf_id}/ir-frames-bundle")
def get_storm_ir_frames_bundle(
    atcf_id: str,
    lookback_hours: float = Query(6.0, ge=1, le=24),
    radius_deg: float = Query(10.0, ge=1.0, le=12.0),
    interval_min: int = Query(30, ge=10, le=60),
):
    """Return all display WebP frames for a storm in one packed binary response.

    Wire format (same convention as /ir-raw-bundle):
        bytes [0..4):           uint32 little-endian: header JSON length L
        bytes [4..4+L):           UTF-8 JSON header
        bytes [4+L..end):         concatenated WebP frame bytes, frame order

    JSON header shape:
        {
          "total_frames": N,
          "bounds": [[s,w],[n,e]],
          "satellite": "GOES-16",
          "lookback_hours": 6.0, "interval_min": 30, "radius_deg": 10.0,
          "frames": [
            {"index": i, "datetime_utc": "...", "satellite": "...",
             "byte_offset": O, "byte_length": L},
            ...
          ]
        }

    Failed frames keep their index entry with byte_length=0 and an "error"
    field, so the client can show partial UI.

    Replaces the per-frame /ir-frame.jpg waterfall used by _initDetailMapJPG
    in realtime_ir.js. Server fans out to GCS (or S3 on cold cache) with a
    small thread pool so wall time ≈ slowest-frame fetch, and all 13 frames
    arrive together — the animation goes from "frames pop in randomly" to
    "appears fully populated, plays smoothly."
    """
    import struct
    from concurrent.futures import ThreadPoolExecutor

    _require_cached_radius(radius_deg)
    _ensure_fresh_cache()
    storm = None
    with _active_storms_lock:
        for s in _active_storms_cache["storms"]:
            if s["atcf_id"].upper() == atcf_id.upper():
                storm = dict(s)
                break

    if not storm:
        raise HTTPException(status_code=404, detail=f"Storm {atcf_id} not found")

    atcf_upper = atcf_id.upper()
    # Freshness + single-flight guard -- see /ir-raw-bundle for rationale.
    key = _ondemand_bundle_key("frames", atcf_upper, lookback_hours,
                               radius_deg, interval_min)
    if _ondemand_302_fresh(key):
        return RedirectResponse(
            _public_bundle_url(key),
            status_code=302,
            headers={"Cache-Control": "no-store"},
        )
    # Single-flight: concurrent requests for the same key serialize here;
    # losers re-check freshness inside and 302 without rebuilding.
    with _ondemand_302_lock(key):
        if _ondemand_302_fresh(key):
            return RedirectResponse(
                _public_bundle_url(key),
                status_code=302,
                headers={"Cache-Control": "no-store"},
            )
        center_lat = storm["lat"]
        center_lon = storm["lon"]
        half = radius_deg

        center_dt = _dt.now(timezone.utc)
        frame_times = build_frame_times(center_dt, lookback_hours, interval_min)
        # Match /ir-frame.jpg ordering: index 0 = oldest, index N-1 = most recent
        frame_times = list(reversed(frame_times))

        # Bundle-level "bounds" reflects the *latest* frame's interpolated
        # position. Each frame in the JSON header also carries its own bounds
        # (computed per-frame inside the worker) so storms that move through
        # the lookback window are placed correctly per-frame on the map.
        latest_dt = frame_times[-1] if frame_times else center_dt
        summary_ilat, summary_ilon = _interp_pos_at(
            atcf_id, latest_dt, center_lat, center_lon)
        bounds = [
            [summary_ilat - half, summary_ilon - half],
            [summary_ilat + half, summary_ilon + half],
        ]

        def _worker(item):
            i, target_dt = item
            try:
                ilat, ilon = _interp_pos_at(
                    atcf_id, target_dt, center_lat, center_lon)
                # Bound the heavy GCS-miss render under the global raw-fetch
                # semaphore (same OOM guard as #41). _get_or_render_ir_jpg is a
                # bundle-only helper (single-frame ir endpoints use their own
                # paths), so acquiring here cannot double-acquire the semaphore.
                # Cache hits release fast. On overload, surface the frame as a
                # graceful per-frame error (byte_length=0).
                if not _raw_fetch_semaphore.acquire(timeout=60):
                    return (i, None, "", None, None, "overloaded")
                try:
                    jpg, sat = _get_or_render_ir_jpg(
                        atcf_upper, ilat, ilon, target_dt, radius_deg,
                    )
                finally:
                    _raw_fetch_semaphore.release()
                # Also pull center_fix from the raw Tb cache so the bundle
                # header carries it — lets the satellite viewer's follow-storm
                # toggle recenter accurately from the moment the display bundle
                # lands, without waiting for the separate raw Tb bundle.
                dt_str = target_dt.strftime("%Y%m%d%H%M")
                cached_raw = _gcs_rt_get(atcf_upper, dt_str,
                                        lat=ilat, lon=ilon, radius_deg=radius_deg)
                cfix = cached_raw.get("center_fix") if cached_raw else None
                # Carry per-frame bounds so the JSON header can describe
                # exactly where this frame's cutout lives.
                frame_bounds = [
                    [ilat - half, ilon - half],
                    [ilat + half, ilon + half],
                ]
                return (i, jpg, sat, frame_bounds, cfix, None)
            except Exception as ex:
                return (i, None, "", None, None, str(ex))

        indexed = list(enumerate(frame_times))
        # 4 workers to match ir-raw-bundle (#41); the global _raw_fetch_semaphore
        # (cap 3) is the real OOM cap, so extra threads would only block on it.
        with ThreadPoolExecutor(max_workers=4) as pool:
            results = list(pool.map(_worker, indexed))
        results.sort(key=lambda r: r[0])

        frame_headers = []
        payloads: list[bytes] = []
        offset = 0
        # Most-recent frame's satellite goes in the top-level summary;
        # per-frame satellite stays available for storms crossing
        # GOES-East / GOES-West / Himawari boundaries within the window.
        summary_sat = ""

        for i, jpg, sat, fbounds, cfix, err in results:
            target_dt = frame_times[i]
            iso_dt = target_dt.strftime("%Y-%m-%dT%H:%M:%SZ")
            if not jpg or err is not None:
                frame_headers.append({
                    "index": i,
                    "datetime_utc": iso_dt,
                    "satellite": sat or "",
                    "bounds": fbounds,
                    "center_fix": cfix,
                    "byte_offset": offset,
                    "byte_length": 0,
                    "error": err or "no_data",
                })
                continue
            frame_headers.append({
                "index": i,
                "datetime_utc": iso_dt,
                "satellite": sat or "",
                "bounds": fbounds,
                "center_fix": cfix,
                "byte_offset": offset,
                "byte_length": len(jpg),
            })
            payloads.append(jpg)
            offset += len(jpg)
            summary_sat = sat or summary_sat

        header = {
            "total_frames": len(frame_times),
            "bounds": bounds,
            "satellite": summary_sat,
            "lookback_hours": lookback_hours,
            "interval_min": interval_min,
            "radius_deg": radius_deg,
            "media_type": "image/webp",
            "frames": frame_headers,
        }
        header_json = json.dumps(header, separators=(",", ":")).encode("utf-8")
        body = struct.pack("<I", len(header_json)) + header_json + b"".join(payloads)

        # Write to public GCS + 302-redirect rather than returning the bytes
        # through Cloud Run (which buffers + caps responses at ~32 MiB → empty 500
        # for large bundles). WebP frames are already codec-compressed → no gzip
        # (gzip_content=False), matching the prewarm frames bundle.
        _upload_public_bundle(key, body, gzip_content=False)
        _ondemand_302_stamp(key)  # success only -- an upload exception skips the stamp
        return RedirectResponse(
            _public_bundle_url(key),
            status_code=302,
            headers={"Cache-Control": "no-store"},
        )


def _write_geotiff_bytes(tb_array: np.ndarray, bounds: list) -> bytes:
    """
    Write a float32 brightness temperature array as a minimal GeoTIFF (WGS84).
    Uses Pillow for TIFF structure + manual GeoTIFF tags. No GDAL/rasterio needed.

    bounds: [[south, west], [north, east]]
    Returns raw bytes of the .tif file.
    """
    import struct
    from PIL import Image

    rows, cols = tb_array.shape
    south, west = bounds[0]
    north, east = bounds[1]

    # Pixel scale: degrees per pixel
    scale_x = (east - west) / cols
    scale_y = (north - south) / rows

    # Convert to Pillow image (mode 'F' = float32)
    img = Image.fromarray(tb_array.astype(np.float32), mode='F')

    # GeoTIFF tags
    # 33550: ModelPixelScaleTag — (scaleX, scaleY, 0.0) as doubles
    model_pixel_scale = struct.pack('<3d', scale_x, scale_y, 0.0)

    # 33922: ModelTiepointTag — (col, row, 0, lon, lat, 0) as doubles
    # Ties pixel (0,0) to the upper-left corner (north-west)
    model_tiepoint = struct.pack('<6d', 0.0, 0.0, 0.0, west, north, 0.0)

    # 34735: GeoKeyDirectoryTag — array of unsigned shorts
    # Header: KeyDirectoryVersion=1, KeyRevision=1, MinorRevision=0, NumberOfKeys=3
    # Key 1024: GTModelTypeGeoKey = 2 (Geographic)
    # Key 1025: GTRasterTypeGeoKey = 1 (PixelIsArea)
    # Key 2048: GeographicTypeGeoKey = 4326 (WGS84)
    geo_keys = struct.pack('<16H',
        1, 1, 0, 3,         # header
        1024, 0, 1, 2,      # GTModelTypeGeoKey = Geographic
        1025, 0, 1, 1,      # GTRasterTypeGeoKey = PixelIsArea
        2048, 0, 1, 4326,   # GeographicTypeGeoKey = WGS84 / EPSG:4326
    )

    # Save with custom TIFF tags
    buf = io.BytesIO()
    tiffinfo = {
        33550: model_pixel_scale,
        33922: model_tiepoint,
        34735: geo_keys,
    }

    # Pillow TiffImagePlugin tag types: 7 = UNDEFINED (raw bytes)
    from PIL.TiffImagePlugin import ImageFileDirectory_v2
    ifd = ImageFileDirectory_v2()
    ifd.tagtype[33550] = 12   # DOUBLE
    ifd.tagtype[33922] = 12   # DOUBLE
    ifd.tagtype[34735] = 3    # SHORT

    # For DOUBLE tags, Pillow expects tuples of floats
    ifd[33550] = (scale_x, scale_y, 0.0)
    ifd[33922] = (0.0, 0.0, 0.0, west, north, 0.0)
    # For SHORT array, Pillow expects tuple of ints
    ifd[34735] = (1, 1, 0, 3, 1024, 0, 1, 2, 1025, 0, 1, 1, 2048, 0, 1, 4326)

    img.save(buf, format='TIFF', tiffinfo=ifd)
    return buf.getvalue()


@router.get("/storm/{atcf_id}/geotiff")
def get_storm_geotiff(
    atcf_id: str,
    frame_index: int = Query(0, ge=0, description="Which frame to export (0 = most recent)"),
    radius_deg: float = Query(10.0, ge=1.0, le=12.0, description="Cutout radius in degrees"),
):
    """
    Export a single IR frame as a GeoTIFF file with brightness temperature (K).
    The file is georeferenced to WGS84 (EPSG:4326) and can be opened in
    QGIS, ArcGIS, Google Earth Pro, or any GIS software.
    """
    _ensure_fresh_cache()
    storm = None
    with _active_storms_lock:
        for s in _active_storms_cache["storms"]:
            if s["atcf_id"].upper() == atcf_id.upper():
                storm = dict(s)
                break

    if not storm:
        raise HTTPException(status_code=404, detail=f"Storm {atcf_id} not found")

    center_lat = storm["lat"]
    center_lon = storm["lon"]
    box_deg = radius_deg * 2

    try:
        center_dt = _dt.fromisoformat(storm["last_fix_utc"].replace("Z", "+00:00"))
    except Exception:
        center_dt = _dt.now(timezone.utc)

    # Build frame times (30 min interval, 6h lookback)
    frame_times = build_frame_times(center_dt, 6.0, 30)
    frame_times = list(reversed(frame_times))  # oldest first (idx 0 = oldest)

    if frame_index >= len(frame_times):
        raise HTTPException(status_code=400, detail=f"frame_index {frame_index} out of range (max {len(frame_times)-1})")

    target_dt = frame_times[frame_index]

    raw = fetch_ir_tb_raw(center_lat, center_lon, target_dt, box_deg,
                          max_substitution_min=_ANIM_MAX_SUBSTITUTION_MIN)
    if not raw or raw.get("tb") is None:
        raise HTTPException(status_code=502, detail="Could not fetch IR data for this frame")

    tb = np.asarray(raw["tb"], dtype=np.float32)
    # Replace invalid values with NaN
    tb[~np.isfinite(tb) | (tb <= 0)] = np.nan

    bounds = raw.get("bounds", [
        [center_lat - radius_deg, center_lon - radius_deg],
        [center_lat + radius_deg, center_lon + radius_deg],
    ])

    tiff_bytes = _write_geotiff_bytes(tb, bounds)

    name = storm.get("name", "UNNAMED").replace(" ", "_")
    dt_str = target_dt.strftime("%Y%m%d_%H%MZ")
    filename = f"{name}_{atcf_id.upper()}_{dt_str}_Tb.tif"

    return Response(
        content=tiff_bytes,
        media_type="image/tiff",
        headers={
            "Content-Disposition": f'attachment; filename="{filename}"',
            "Cache-Control": "public, max-age=3600",
        },
    )


@router.get("/storm/{atcf_id}/metadata")
def get_storm_metadata(atcf_id: str):
    """
    Return storm metadata including intensity history from A-deck/B-deck.
    """
    # Try B-deck first (more authoritative), fall back to A-deck
    records = _fetch_bdeck(atcf_id.lower())
    if not records:
        records = _fetch_adeck(atcf_id.lower())

    if not records:
        raise HTTPException(status_code=404, detail=f"No data found for {atcf_id}")

    # Build intensity history from tau=0 records
    t0_records = [r for r in records if r["tau"] == 0]
    if not t0_records:
        # Fall back to CARQ records
        t0_records = [r for r in records if r["tech"] == "CARQ"]

    # Deduplicate by datetime (keep last occurrence)
    seen_times: dict = {}
    for r in t0_records:
        key = r["datetime"].strftime("%Y%m%d%H")
        seen_times[key] = r

    intensity_history = []
    for key in sorted(seen_times.keys()):
        r = seen_times[key]
        intensity_history.append({
            "time": r["datetime"].strftime("%Y-%m-%dT%H:%M:%SZ"),
            "vmax_kt": r["vmax_kt"],
            "mslp_hpa": r["mslp_hpa"],
            "lat": r["lat"],
            "lon": r["lon"],
        })

    # ── Guard against reused invest numbers (e.g. SH98) ──
    # JTWC B-decks can contain multiple disturbances under the same
    # invest designator across a season.  Detect large temporal gaps
    # (>72 h) OR large spatial jumps (>8° great-circle) and keep only
    # the most recent continuous segment.
    if len(intensity_history) >= 2:
        _GAP_HOURS = 72
        _MAX_JUMP_DEG = 8.0  # ~900 km — far exceeds any 6-hourly TC motion
        last_seg_start = 0
        for i in range(1, len(intensity_history)):
            t_prev = _dt.fromisoformat(intensity_history[i - 1]["time"].replace("Z", "+00:00"))
            t_curr = _dt.fromisoformat(intensity_history[i]["time"].replace("Z", "+00:00"))
            time_gap = (t_curr - t_prev) > timedelta(hours=_GAP_HOURS)

            # Spatial jump check
            prev_pt = intensity_history[i - 1]
            curr_pt = intensity_history[i]
            spatial_jump = _haversine_deg(
                prev_pt["lat"], prev_pt["lon"],
                curr_pt["lat"], curr_pt["lon"]
            ) > _MAX_JUMP_DEG

            if time_gap or spatial_jump:
                last_seg_start = i
        if last_seg_start > 0:
            intensity_history = intensity_history[last_seg_start:]

    # Get current storm info from active cache
    current = None
    with _active_storms_lock:
        for s in _active_storms_cache["storms"]:
            if s["atcf_id"].upper() == atcf_id.upper():
                current = dict(s)
                break

    # Official forecast (NHC OFCL / JTWC), latest cycle. Not in the b-deck,
    # so it comes from the a-deck / TCW via a poll-fed cache; [] on failure.
    forecast_track = []
    try:
        fc = _get_official_forecast(atcf_id, records)
        init = fc.get("init")
        last_fix = intensity_history[-1]["time"] if intensity_history else None
        # A final advisory's forecast outliving the storm isn't "current".
        if fc.get("track") and not (
                init is not None and last_fix is not None
                and init < _dt.fromisoformat(last_fix.replace("Z", "+00:00"))
                - timedelta(hours=24)):
            # Keep longitudes continuous with the last fix across 180°.
            ref = intensity_history[-1]["lon"] if intensity_history else None
            for p in fc["track"]:
                lon = p["lon"]
                if ref is not None:
                    lon += 360.0 * round((ref - lon) / 360.0)
                forecast_track.append(dict(p, lon=lon))
                ref = lon
    except Exception as e:
        print(f"[IR Monitor] forecast_track for {atcf_id} failed: {e}")
        forecast_track = []

    # Friendly display name — derive from the active-cache entry when present
    # (already normalized), otherwise synthesize from the ATCF id so the detail
    # header reads correctly even for storms not in the active list.
    display_name = _friendly_storm_name(
        atcf_id, current.get("name") if current else None,
        intensity_history[0]["lon"] if intensity_history else None,
    )
    if current is not None:
        current["name"] = display_name

    result = {
        "atcf_id": atcf_id.upper(),
        "name": display_name,
        "current": current,
        "intensity_history": intensity_history,
        "forecast_track": forecast_track,
        "has_recon": _has_active_recon(
            atcf_id, name=display_name,
            lat=(current or {}).get("lat"), lon=(current or {}).get("lon")),
    }

    return JSONResponse(
        content=result,
        headers={"Cache-Control": "public, max-age=300"},
    )


# ---------------------------------------------------------------------------
# DeepMind WeatherLab Ensemble Forecasts
# ---------------------------------------------------------------------------
# Fetches tropical cyclone ensemble forecasts from Google DeepMind's
# WeatherLab (FNV3 model). Public CSV endpoint, no authentication required.
# Data includes 50 ensemble members + ensemble mean with 6-hourly positions,
# MSLP, Vmax, RMW, and wind radii out to ~13 days.

_WEATHERLAB_BASE = (
    "https://deepmind.google.com/science/weatherlab/download/cyclones/FNV3"
)
# WeatherNext 3 cyclones (WeatherLab "WN3 r0", experimental, 2026-09):
# byte-identical CSV schema to FNV3, 64 members instead of 50. Published
# on the same 6-hourly download cadence (00/06/12/18Z) with the same
# ~3-5 h lag, so every FNV3 cycle-walking helper applies unchanged.
_WEATHERLAB_WNV3_BASE = (
    "https://deepmind.google.com/science/weatherlab/download/cyclones/WNV3"
)
_WL_MODELS = {
    "fnv3": {"base": _WEATHERLAB_BASE, "prefix": "FNV3",
             "label": "DeepMind FNV3", "nominal": 50},
    "wnv3": {"base": _WEATHERLAB_WNV3_BASE, "prefix": "WNV3",
             "label": "DeepMind WeatherNext 3 (experimental)", "nominal": 64},
}
_WL_MODEL_DEFAULT = "fnv3"


def _wl_model_norm(model) -> str:
    """Normalize a `model` query param to a _WL_MODELS key (default FNV3).
    Forgiving on aliases so 'wn3' / 'weathernext3' / 'WNV3' all resolve."""
    m = (model or "").strip().lower().replace("-", "").replace("_", "")
    if m in ("wnv3", "wn3", "weathernext3", "wn3r0", "wnv3r0"):
        return "wnv3"
    return _WL_MODEL_DEFAULT
_weatherlab_cache: dict = {}   # (date_str, hour_str) -> {"data": {...}, "ts": float}
_WEATHERLAB_CACHE_TTL = 7200   # 2 hours (CSV only changes every 6h)
_WEATHERLAB_CACHE_MAX = 8   # 4 cycles x 2 models
# Same publish-lag profile as the LARGE_ENSEMBLE CSV — paired ensemble
# lands ~3–5 h after init. Mirror the negative cache so probes for an
# unpublished cycle don't cost 30 s each on every request.
_WEATHERLAB_MISS_TTL = 600
_WEATHERLAB_MISS = "__MISSING__"

# Short negative-cache TTL for TRANSIENT fetch errors (timeout, dropped TLS
# handshake, connection reset) — as opposed to a definitive 404 for a
# not-yet-published cycle. DeepMind's CDN intermittently drops the TLS
# connection for Cloud Run's datacenter egress (SSL UNEXPECTED_EOF). A
# transient failure must NOT be cached for the full 10-min MISS window, or
# one flaky handshake silently demotes users to an older cycle until it
# expires. 45 s only throttles a hammer-loop while re-probing promptly.
_WEATHERLAB_TRANSIENT_MISS_TTL = 45

# Sentinel meaning "cache absent or expired — go fetch" (distinct from a
# live negative-cache hit, which returns None = "known-missing, don't
# re-fetch yet").
_WL_CACHE_MISS = object()

_WEATHERLAB_HTTP_SESSION = None


def _weatherlab_http():
    """Shared requests.Session with connection-level retry + backoff.

    The CSV files are reachable in ~1 s; the failures we see in production
    are transient TLS EOFs on Cloud Run egress to deepmind.google.com,
    which a couple of automatic retries absorb almost entirely. Falls back
    to a bare session (no auto-retry) if urllib3's Retry isn't importable.
    """
    global _WEATHERLAB_HTTP_SESSION
    if _WEATHERLAB_HTTP_SESSION is not None:
        return _WEATHERLAB_HTTP_SESSION
    import requests as req
    s = req.Session()
    try:
        from requests.adapters import HTTPAdapter
        from urllib3.util.retry import Retry
        retry = Retry(
            total=3, connect=3, read=3,
            backoff_factor=0.6,            # ~0, 0.6, 1.2, 2.4 s between tries
            status_forcelist=(429, 500, 502, 503, 504),
            # HEAD is used for the cheap cyclogenesis availability probe
            # (cycle picker); both verbs are idempotent and safe to retry.
            allowed_methods=frozenset(["GET", "HEAD"]),
            raise_on_status=False,
        )
        adapter = HTTPAdapter(max_retries=retry)
        s.mount("https://", adapter)
        s.mount("http://", adapter)
    except Exception:
        pass  # bare session still works, just without auto-retry
    _WEATHERLAB_HTTP_SESSION = s
    return s


def _weatherlab_cache_lookup(cache, key, good_ttl, miss_ttl):
    """Shared read-side cache check honouring a per-entry "ttl" override
    (used to give TRANSIENT negative entries a much shorter life than
    definitive 404 misses). Positive data is always a dict; negative
    entries are the "__MISSING__" string sentinel. Returns:
      - the cached data dict on a fresh positive hit,
      - None on a fresh negative hit (known-missing — caller returns None),
      - _WL_CACHE_MISS when absent/expired (caller should fetch).
    """
    c = cache.get(key)
    if not c:
        return _WL_CACHE_MISS
    age = time.time() - c["ts"]
    if isinstance(c["data"], dict):
        # A positive entry may carry a shorter "ttl" (e.g. a parse whose
        # ensemble-mean fetch failed), so it is re-fetched sooner.
        return c["data"] if age < c.get("ttl", good_ttl) else _WL_CACHE_MISS
    eff = c.get("ttl", miss_ttl)            # transient misses carry a short ttl
    return None if age < eff else _WL_CACHE_MISS


def _weatherlab_cache_transient(cache, key):
    """Record a SHORT-lived negative entry for a transient fetch error, so
    a dropped TLS handshake doesn't poison the cache for the full MISS TTL.
    """
    cache[key] = {"data": "__MISSING__", "ts": time.time(),
                  "ttl": _WEATHERLAB_TRANSIENT_MISS_TTL}


def _weatherlab_cache_status_miss(cache, key, status_code):
    """Negative-cache a non-200 response. Only a 404 means "cycle not
    published" (full MISS TTL); anything else (an exhausted 429/5xx comes
    back as a response because the session uses raise_on_status=False) is
    treated as transient so it is re-probed within seconds."""
    if status_code == 404:
        cache[key] = {"data": "__MISSING__", "ts": time.time()}
    else:
        print(f"[WeatherLab] HTTP {status_code} for {key} — short negative cache")
        _weatherlab_cache_transient(cache, key)


def _weatherlab_cache_cap(cache, cap):
    """Evict the oldest PARSED entry once more than `cap` are held. Keys
    are (date_str, hour_str, *group); the newest cycle of each group (a
    variant / model / target) is never the victim, so a probe that walks
    older cycles can't push the warm latest parse out of the cache.
    Miss sentinels are excluded from the cap (they are tiny)."""
    parsed = [k for k, v in cache.items() if isinstance(v.get("data"), dict)]
    if len(parsed) <= cap:
        return
    newest: dict = {}
    for k in parsed:
        g = k[2:]
        if g not in newest or k[:2] > newest[g][:2]:
            newest[g] = k
    protected = set(newest.values())
    victims = [k for k in parsed if k not in protected] or parsed
    oldest = min(victims, key=lambda k: cache[k]["ts"])
    del cache[oldest]


# Negative cache for ID lookups that walk every candidate cycle and find
# nothing: (kind, id, variant/model, newest candidate cycle) -> ts. Without
# it each probe for an absent ID re-downloads every candidate CSV. The newest
# candidate in the key means a new cycle entering the window re-probes.
_WL_ID_ABSENT: dict = {}
_WL_ID_ABSENT_TTL = 600
_WL_ID_ABSENT_MAX = 2000


def _wl_id_absent_key(kind: str, ident: str, variant: str, candidates) -> tuple:
    return (kind, ident, variant, candidates[0] if candidates else None)


def _wl_id_absent_hit(key: tuple) -> bool:
    ts = _WL_ID_ABSENT.get(key)
    return ts is not None and time.time() - ts < _WL_ID_ABSENT_TTL


def _wl_id_absent_mark(key: tuple) -> None:
    now_ts = time.time()
    if len(_WL_ID_ABSENT) >= _WL_ID_ABSENT_MAX:
        for k in [k for k, t in _WL_ID_ABSENT.items()
                  if now_ts - t >= _WL_ID_ABSENT_TTL]:
            _WL_ID_ABSENT.pop(k, None)
        if len(_WL_ID_ABSENT) >= _WL_ID_ABSENT_MAX:
            _WL_ID_ABSENT.clear()
    _WL_ID_ABSENT[key] = now_ts


def _parse_lead_time(lead_str: str) -> float:
    """Parse WeatherLab lead_time like '2 days 06:00:00' -> tau hours."""
    lead_str = lead_str.strip()
    days = 0
    time_part = lead_str
    if "days" in lead_str or "day" in lead_str:
        parts = lead_str.split(" ", 2)
        days = int(parts[0])
        time_part = parts[2] if len(parts) > 2 else "00:00:00"
    elif lead_str.startswith("0 "):
        time_part = lead_str.split(" ", 2)[-1]

    hms = time_part.split(":")
    hours = int(hms[0]) if hms else 0
    return days * 24.0 + hours


def _wl_float(s: str):
    """Parse a WeatherLab numeric column. Empty / NaN-ish → None."""
    s = s.strip()
    if not s:
        return None
    try:
        v = float(s)
    except (ValueError, TypeError):
        return None
    if v != v:  # NaN
        return None
    return v


def _wl_colmap(header: list) -> dict:
    """Map WeatherLab CSV columns by HEADER NAME rather than fixed index.

    DeepMind added a `lead_time_hours` column, which shifted every field by
    one and silently mismapped lat/lon/MSLP/wind/radii under the old
    fixed-index parser (lat←lead_hours, lon←lat, pres←lon, wind←MSLP). Mapping
    by name is robust against future column additions.
    """
    idx = {h.strip().lower(): i for i, h in enumerate(header)}

    def first(*names):
        for n in names:
            if n in idx:
                return idx[n]
        return None

    m = {
        "lat": first("lat", "latitude"),
        "lon": first("lon", "longitude"),
        "mslp": first("minimum_sea_level_pressure_hpa", "mslp",
                      "min_sea_level_pressure_hpa"),
        "wind": first("maximum_sustained_wind_speed_knots", "max_wind_kt",
                      "maximum_sustained_wind_kt"),
        "lead_h": first("lead_time_hours"),
        "lead_str": first("lead_time"),
        "rmw": first("radius_of_maximum_winds_km", "rmw_km"),
    }
    for thr in (34, 50, 64):
        for q in ("ne", "se", "sw", "nw"):
            m[f"r{thr}_{q}"] = first(f"radius_{thr}_knot_winds_{q}_km")
    return m


def _wl_cell(cols: list, i, ndigits: int = None):
    """Value at column index `i` (from a colmap), or None if absent/blank."""
    if i is None or i >= len(cols):
        return None
    s = cols[i].strip()
    if not s:
        return None
    v = _wl_float(s)
    if v is None:
        return None
    return round(v, ndigits) if ndigits is not None else v


def _parse_weatherlab_size(cols: list, cmap: dict) -> dict:
    """Extract RMW + R34/R50/R64 quadrant radii (km) from a WeatherLab CSV row,
    mapping columns by header name (see _wl_colmap). Missing columns skipped.
    Includes a mean radius per threshold (`r34_mean_km`, etc.), None if all
    four quadrants missing.
    """
    out: dict = {}
    rmw = _wl_cell(cols, cmap.get("rmw"), 1)
    if rmw is not None:
        out["rmw_km"] = rmw
    for thresh in (34, 50, 64):
        vals = []
        for q in ("ne", "se", "sw", "nw"):
            v = _wl_cell(cols, cmap.get(f"r{thresh}_{q}"), 1)
            if v is not None:
                out[f"r{thresh}_{q}_km"] = v
                vals.append(v)
        if vals:
            out[f"r{thresh}_mean_km"] = round(sum(vals) / len(vals), 1)
    return out


def _fetch_weatherlab_csv(date_str: str, hour_str: str,
                          model: str = _WL_MODEL_DEFAULT) -> dict | None:
    """Fetch and parse WeatherLab ensemble CSV for a given init time.

    `model` selects the WeatherLab cyclone model ('fnv3' default, or
    'wnv3' = WeatherNext 3 experimental); the parse is identical.

    Returns dict keyed by track_id (ATCF ID), each containing:
      { "members": { "0": {"points": [...]}, ... }, "ensemble_mean": {...} }
    """
    model_n = _wl_model_norm(model)
    spec = _WL_MODELS[model_n]
    cache_key = (date_str, hour_str, model_n)
    hit = _weatherlab_cache_lookup(
        _weatherlab_cache, cache_key,
        _WEATHERLAB_CACHE_TTL, _WEATHERLAB_MISS_TTL)
    if hit is not _WL_CACHE_MISS:
        return hit   # fresh positive dict, or None for a known-missing cycle

    # Fetch ensemble members
    date_fmt = date_str.replace("-", "_")
    ens_url = (
        f"{spec['base']}/ensemble/paired/csv/"
        f"{spec['prefix']}_{date_fmt}T{hour_str}_00_paired.csv"
    )
    mean_url = (
        f"{spec['base']}/ensemble_mean/paired/csv/"
        f"{spec['prefix']}_{date_fmt}T{hour_str}_00_paired.csv"
    )

    try:
        ens_resp = _weatherlab_http().get(ens_url, timeout=30)
    except Exception as e:
        # Transient — short negative cache only (see genesis fetcher).
        print(f"[WeatherLab] Ensemble transient fetch error "
              f"{date_str} {hour_str}z: {e}")
        _weatherlab_cache_transient(_weatherlab_cache, cache_key)
        return None
    if ens_resp.status_code != 200:
        # 404 = cycle not published (full MISS TTL); other statuses short.
        _weatherlab_cache_status_miss(_weatherlab_cache, cache_key,
                                      ens_resp.status_code)
        return None
    ens_text = ens_resp.text

    # Parse ensemble CSV
    result: dict = {}
    header = None
    cmap: dict = {}
    for line in ens_text.splitlines():
        if line.startswith("#") or not line.strip():
            continue
        if header is None:
            header = [h.strip() for h in line.split(",")]
            cmap = _wl_colmap(header)
            continue

        cols = line.split(",")
        if len(cols) < 9:
            continue

        track_id = cols[1].strip()
        sample = cols[2].strip()
        try:
            sample_int = int(float(sample))
        except (ValueError, TypeError):
            continue

        # tau: prefer the numeric lead_time_hours column; else parse the
        # "N days HH:MM:SS" lead_time string.
        if cmap.get("lead_h") is not None:
            tau = _wl_cell(cols, cmap["lead_h"])
        else:
            tau = _parse_lead_time(cols[cmap.get("lead_str", 4)])
        if tau is None:
            continue
        lat = _wl_cell(cols, cmap.get("lat"), 2)
        lon = _wl_cell(cols, cmap.get("lon"), 2)
        pres = _wl_cell(cols, cmap.get("mslp"), 1)
        wind = _wl_cell(cols, cmap.get("wind"), 1)
        if lat is None or lon is None:
            continue

        point = {"tau": tau, "lat": lat, "lon": lon, "wind": wind, "pres": pres}
        # RMW + R34/R50/R64 per quadrant, mapped by header name.
        _size = _parse_weatherlab_size(cols, cmap)
        if _size:
            point.update(_size)

        if track_id not in result:
            result[track_id] = {"members": {}, "ensemble_mean": None}

        member_key = str(sample_int)
        storm = result[track_id]
        if member_key not in storm["members"]:
            storm["members"][member_key] = {"points": []}
        storm["members"][member_key]["points"].append(point)

    # Fetch ensemble mean
    mean_ok = False
    try:
        mean_resp = _weatherlab_http().get(mean_url, timeout=20)
        if mean_resp.status_code != 200:
            print(f"[WeatherLab] ensemble-mean HTTP {mean_resp.status_code} "
                  f"{date_str} {hour_str}z [{model_n}]")
        if mean_resp.status_code == 200:
            mean_ok = True
            mean_cmap: dict = {}
            mean_header = None
            for line in mean_resp.text.splitlines():
                if line.startswith("#") or not line.strip():
                    continue
                if mean_header is None:
                    mean_header = [h.strip() for h in line.split(",")]
                    mean_cmap = _wl_colmap(mean_header)
                    continue

                cols = line.split(",")
                if len(cols) < 9:
                    continue

                track_id = cols[1].strip()
                if mean_cmap.get("lead_h") is not None:
                    tau = _wl_cell(cols, mean_cmap["lead_h"])
                else:
                    tau = _parse_lead_time(cols[mean_cmap.get("lead_str", 4)])
                if tau is None:
                    continue
                lat = _wl_cell(cols, mean_cmap.get("lat"), 2)
                lon = _wl_cell(cols, mean_cmap.get("lon"), 2)
                pres = _wl_cell(cols, mean_cmap.get("mslp"), 1)
                wind = _wl_cell(cols, mean_cmap.get("wind"), 1)
                if lat is None or lon is None:
                    continue

                if track_id in result:
                    if result[track_id]["ensemble_mean"] is None:
                        result[track_id]["ensemble_mean"] = {"points": []}
                    pt = {"tau": tau, "lat": lat, "lon": lon,
                          "wind": wind, "pres": pres}
                    _size = _parse_weatherlab_size(cols, mean_cmap)
                    if _size:
                        pt.update(_size)
                    result[track_id]["ensemble_mean"]["points"].append(pt)
    except Exception as e:
        mean_ok = False
        print(f"[WeatherLab] ensemble-mean fetch failed "
              f"{date_str} {hour_str}z [{model_n}]: {e}")

    # Cache. Exclude miss-sentinel entries from the eviction cap so a
    # flurry of 404s on not-yet-published cycles can't push a real
    # parsed cycle out of the cache. A parse without its ensemble mean is
    # kept only for the MISS TTL so the mean is retried soon.
    entry = {"data": result, "ts": time.time()}
    if not mean_ok:
        entry["ttl"] = _WEATHERLAB_MISS_TTL
    _weatherlab_cache[cache_key] = entry
    _weatherlab_cache_cap(_weatherlab_cache, _WEATHERLAB_CACHE_MAX)

    print(f"[WeatherLab] Parsed {len(result)} storms from {date_str} "
          f"{hour_str}z [{model_n}]")
    return result


def _wl_track_t0(track: dict) -> Optional[tuple]:
    """(lat, lon) of a WeatherLab track's analysis point. Prefers the
    ensemble mean; falls back to member 0."""
    for src in (track.get("ensemble_mean"),
                (track.get("members") or {}).get("0")):
        pts = (src or {}).get("points") or []
        if pts:
            p = min(pts, key=lambda q: q.get("tau", 0) or 0)
            if p.get("lat") is not None and p.get("lon") is not None:
                return (float(p["lat"]), float(p["lon"]))
    return None


def _weatherlab_match_id(data: dict, atcf_id: str,
                         max_deg: float = 3.5) -> Optional[str]:
    """Resolve a storm to its WeatherLab track ID, exact match first.

    DeepMind's ATCF pairing lags the operational centers: on 2026-08-12 the
    FNV3 06Z cycle still carried CP012026 under its invest number CP932026
    (t=0 15.0N/140.4W, 29 kt vs NHC's 15.0N/141.4W, 30 kt). Without a
    fallback the storm page 404s and shows no DeepMind tracks at all.

    The fallback ONLY considers invest-numbered tracks (90-99) — a named
    track that isn't our ID is a genuinely different storm — and takes the
    nearest one to the storm's current position within `max_deg`, preferring
    the same basin. Cross-basin is allowed (a system renumbered EP→CP keeps
    DeepMind's original invest ID) but only wins if no same-basin invest
    matches.
    """
    if not data:
        return None
    if atcf_id in data:
        return atcf_id
    if _is_invest(atcf_id):
        return None                      # we ARE the invest; nothing to remap
    pos = _resolve_storm_position(atcf_id)
    if pos is None:
        return None
    slat, slon, _ = pos
    basin = atcf_id[:2].upper()

    best = None                          # (same_basin_rank, dist_deg, track_id)
    for tid, track in data.items():
        if not _is_invest(tid):
            continue
        t0 = _wl_track_t0(track)
        if t0 is None:
            continue
        d = _haversine_deg(slat, slon, t0[0], t0[1])
        if d > max_deg:
            continue
        rank = 0 if tid[:2].upper() == basin else 1
        if best is None or (rank, d) < (best[0], best[1]):
            best = (rank, d, tid)

    if best is None:
        return None
    print(f"[WeatherLab] {atcf_id} not in cycle — matched invest track "
          f"{best[2]} at {best[1]:.2f}° (same_basin={best[0] == 0})")
    return best[2]


@router.get("/storm/{atcf_id}/weatherlab")
def get_storm_weatherlab(atcf_id: str, model: str = _WL_MODEL_DEFAULT):
    """Fetch DeepMind WeatherLab ensemble forecasts for a storm.

    Returns the ensemble member tracks (50 for FNV3, 64 for WNV3) + the
    ensemble mean with position, intensity, and pressure at 6-hourly
    intervals out to ~13 days. `model=wnv3` selects the experimental
    WeatherNext 3 cyclone model.
    """
    atcf_id = atcf_id.upper().strip()
    model_n = _wl_model_norm(model)

    # Walk maturity-gated candidates newest-first. Cycles too young to
    # plausibly be on the CDN are skipped, and 404s are cached short-TTL,
    # so each frontend request is at worst one network probe.
    now = _dt.now(timezone.utc)

    data = None
    used_date = None
    used_hour = None
    track_id = None
    candidates = _genesis_candidates(now=now)
    absent_key = _wl_id_absent_key("paired", atcf_id, model_n, candidates)
    any_data = False
    for date_str, hour_str in ([] if _wl_id_absent_hit(absent_key)
                               else candidates):
        data = _fetch_weatherlab_csv(date_str, hour_str, model_n)
        # Only a newest-cycle read can prove absence: if it failed
        # transiently, an older cycle lacking the ID proves nothing.
        any_data = any_data or (bool(data) and (date_str, hour_str) == candidates[0])
        # Exact ID first; fall back to the nearest invest track, which is how
        # a freshly-upgraded storm appears while DeepMind's pairing catches up.
        track_id = _weatherlab_match_id(data, atcf_id) if data else None
        if track_id:
            used_date = date_str
            used_hour = hour_str
            break

    if not track_id:
        if any_data:
            _wl_id_absent_mark(absent_key)
        raise HTTPException(
            status_code=404,
            detail=f"WeatherLab data not found for {atcf_id}",
        )

    storm = data[track_id]
    init_time = used_date.replace("-", "") + used_hour
    cycle_dt = _genesis_cycle_dt(used_date, used_hour)
    cycle_age_h = (now - cycle_dt).total_seconds() / 3600.0
    next_eta_h = _genesis_next_cycle_eta_h(now=now, init_time=init_time)

    # Build lead_times list from member 0
    lead_times = []
    m0 = storm["members"].get("0")
    if m0:
        lead_times = sorted(set(p["tau"] for p in m0["points"]))

    return JSONResponse(
        content={
            "model": _WL_MODELS[model_n]["label"],
            "model_key": model_n,
            "init_time": init_time,
            # track_id differs from atcf_id when DeepMind is still carrying
            # the system under its invest number (see _weatherlab_match_id).
            "track_id": track_id,
            "matched_by": "exact" if track_id == atcf_id else "invest_proximity",
            "members": storm["members"],
            "ensemble_mean": storm["ensemble_mean"],
            "n_members": len(storm["members"]),
            "lead_times_h": lead_times,
            "cycle_age_hours": round(cycle_age_h, 2),
            "next_cycle_eta_hours": round(next_eta_h, 2)
                                    if next_eta_h is not None else None,
            "fetched_at": now.isoformat(),
        },
        headers={"Cache-Control": "public, max-age=900"},
    )


# --------------------------------------------------------------------------
# Seasonal tab: daily indices slice (Panel B Daily view)
# --------------------------------------------------------------------------
#
# Reads gs://{GCS_IR_CACHE_BUCKET}/seasonal/indices_daily_full.parquet once
# (~2 MB, ~16 k rows × 43 cols), keeps it in-process for 24 h, and serves
# region-by-year slices as JSON to the RT Monitor Seasonal tab.
# (threading + io are imported at the top of the module.)

_SEASONAL_DAILY_LOCK = threading.Lock()
_SEASONAL_DAILY_CACHE: dict = {
    "df": None,
    "loaded_at": 0.0,
    "concat_year": None,   # which year of indices_daily_current_year was merged
}
_SEASONAL_DAILY_TTL_S = 24 * 3600


def _load_seasonal_daily_df():
    """Load (or return cached) DataFrame of daily indices. Concatenates
    the in-progress current-year rows so requests for `year=<this_year>`
    return live data without waiting on the next backfill rebuild."""
    import time as _time
    import pandas as pd

    now = _time.time()
    with _SEASONAL_DAILY_LOCK:
        df = _SEASONAL_DAILY_CACHE.get("df")
        loaded_at = _SEASONAL_DAILY_CACHE.get("loaded_at", 0.0)
        if df is not None and (now - loaded_at) < _SEASONAL_DAILY_TTL_S:
            return df

        bucket = _get_rt_gcs_bucket()
        if bucket is None:
            return None
        try:
            blob = bucket.blob("seasonal/indices_daily_full.parquet")
            if not blob.exists():
                logger.warning("seasonal/indices_daily_full.parquet not found")
                return None
            data = blob.download_as_bytes(timeout=30)
            df_full = pd.read_parquet(io.BytesIO(data))
        except Exception as e:
            logger.warning(f"failed to load indices_daily_full.parquet: {e}")
            return None

        # Optionally splice the current-year live rows in. Lets the API
        # serve `year=<this_year>` accurately between full-history rebuilds.
        try:
            cy_blob = bucket.blob("seasonal/indices_daily_current_year.parquet")
            if cy_blob.exists():
                cy_data = cy_blob.download_as_bytes(timeout=30)
                df_cy = pd.read_parquet(io.BytesIO(cy_data))
                # Keep only columns the full table has, drop the rest.
                keep_cols = [c for c in df_cy.columns if c in df_full.columns]
                df_cy = df_cy[keep_cols]
                # Replace any full-history rows for the current year with
                # the live ones.
                if len(df_cy):
                    live_year = df_cy["date"].iloc[0][:4]
                    df_full = df_full[
                        ~df_full["date"].str.startswith(live_year + "-")
                    ]
                    df_full = pd.concat([df_full, df_cy], ignore_index=True)
                    df_full = (df_full
                               .drop_duplicates(subset=["date"], keep="last")
                               .sort_values("date")
                               .reset_index(drop=True))
        except Exception as e:
            logger.warning(f"current-year splice skipped: {e}")

        _SEASONAL_DAILY_CACHE["df"] = df_full
        _SEASONAL_DAILY_CACHE["loaded_at"] = now
        logger.info(
            f"loaded indices_daily_full.parquet: {len(df_full)} rows, "
            f"{len(df_full.columns)} cols"
        )
        return df_full


# Region names accepted by /seasonal/daily. Mirrors REGIONS in
# build_oisst_history.py — kept here as a frozen set so we don't import
# the full backfill module into the API container.
_SEASONAL_DAILY_REGIONS = frozenset({
    "atl_basin", "atl_mdr", "atl_mdr_east", "atl_amo",
    "caribbean", "gulf", "nta", "tsa",
    "epac_mdr", "wpac_mdr",
    "nino12", "nino3", "nino34", "nino4",
})


@router.get("/seasonal/daily")
def get_seasonal_daily(
    region: str = Query(..., description="Region key, e.g. atl_mdr"),
    year: str = Query("all", description="4-digit year, or 'all' for full history"),
):
    """Slice of `indices_daily_full.parquet` for one region.

    Returns daily-resolution arrays of SST, anomaly, and Vecchi-Soden
    relative anomaly for the requested region (and year). Used by the
    RT Monitor Seasonal tab Panel B "Daily" view to fill the gray
    historical-year spaghetti and any selected highlight year.

    The current calendar year always reflects the latest live OISST
    values via splice with `indices_daily_current_year.parquet`.
    """
    if region not in _SEASONAL_DAILY_REGIONS:
        return JSONResponse(
            content={"error": f"unknown region '{region}'"},
            status_code=400,
        )
    df = _load_seasonal_daily_df()
    if df is None:
        return JSONResponse(
            content={"error": "daily indices unavailable"},
            status_code=503,
        )

    cols = ["date", f"{region}_sst", f"{region}_anom", f"{region}_anom_rel"]
    missing = [c for c in cols if c not in df.columns]
    if missing:
        return JSONResponse(
            content={"error": f"columns not in parquet: {missing}"},
            status_code=500,
        )
    sub = df[cols]
    if year != "all":
        if not (year.isdigit() and len(year) == 4):
            return JSONResponse(
                content={"error": f"bad year '{year}'"},
                status_code=400,
            )
        sub = sub[sub["date"].str.startswith(year + "-")]
    sub = sub.reset_index(drop=True)

    # NaN → null in JSON. pandas will already serialize NaN as null when
    # values are tolist()'d through a generic encoder, but we round-trip
    # via numpy explicitly so the JSON is small and stable.
    def _col(name):
        import numpy as _np
        arr = sub[name].to_numpy()
        out = [None if (isinstance(v, float) and _np.isnan(v)) else
               (float(v) if isinstance(v, (int, float)) else v)
               for v in arr]
        return out

    payload = {
        "region": region,
        "year": year,
        "n_rows": len(sub),
        "dates":     sub["date"].tolist(),
        "sst":       _col(f"{region}_sst"),
        "anom":      _col(f"{region}_anom"),
        "anom_rel":  _col(f"{region}_anom_rel"),
    }
    return JSONResponse(
        content=payload,
        # Historical years are immutable; current year refreshes daily.
        # 1 h public cache hits the sweet spot for both.
        headers={"Cache-Control": "public, max-age=3600"},
    )


# ------------------------------------------------------------------
# /seasonal/daily/shear — daily region-mean shear time series.
# Built by build_era5_daily_shear_indices.py and uploaded to
# gs://${GCS_IR_CACHE_BUCKET}/seasonal/indices_daily_shear.parquet.
# Schema: date + {region}_shear column per region in _SEASONAL_DAILY_REGIONS.
# ------------------------------------------------------------------
_SEASONAL_DAILY_SHEAR_LOCK = threading.Lock()
_SEASONAL_DAILY_SHEAR_CACHE: dict = {
    "df": None,
    "loaded_at": 0.0,
}
_SEASONAL_DAILY_SHEAR_TTL_S = 24 * 3600


def _load_seasonal_daily_shear_df():
    """Load (or return cached) daily-shear DataFrame. Mirrors the SST
    daily loader (_load_seasonal_daily_df) but reads the separate
    indices_daily_shear.parquet — keeping it out of the SST table lets
    the two pipelines update independently.
    """
    import time as _time
    import pandas as pd

    now = _time.time()
    with _SEASONAL_DAILY_SHEAR_LOCK:
        df = _SEASONAL_DAILY_SHEAR_CACHE.get("df")
        loaded_at = _SEASONAL_DAILY_SHEAR_CACHE.get("loaded_at", 0.0)
        if df is not None and (now - loaded_at) < _SEASONAL_DAILY_SHEAR_TTL_S:
            return df

        bucket = _get_rt_gcs_bucket()
        if bucket is None:
            return None
        try:
            blob = bucket.blob("seasonal/indices_daily_shear.parquet")
            if not blob.exists():
                logger.warning("seasonal/indices_daily_shear.parquet not found")
                return None
            data = blob.download_as_bytes(timeout=30)
            df = pd.read_parquet(io.BytesIO(data))
        except Exception as e:
            logger.warning(f"failed to load indices_daily_shear.parquet: {e}")
            return None

        _SEASONAL_DAILY_SHEAR_CACHE["df"] = df
        _SEASONAL_DAILY_SHEAR_CACHE["loaded_at"] = now
        logger.info(
            f"loaded indices_daily_shear.parquet: {len(df)} rows, "
            f"{len(df.columns)} cols"
        )
        return df


@router.get("/seasonal/daily/shear")
def get_seasonal_daily_shear(
    region: str = Query(..., description="Region key, e.g. atl_mdr"),
    year: str = Query("all", description="4-digit year, or 'all' for full history"),
):
    """Slice of `indices_daily_shear.parquet` for one region.

    Returns daily-resolution ⟨|V₂₀₀ − V₈₅₀|⟩ (m/s) cos(lat)-weighted
    over the requested region. Sibling of /seasonal/daily but for the
    atmospheric (shear) panel — Panel B Daily-mode rendering reuses
    the same spaghetti / climatology / highlight-year framework as the
    SST view.

    Source: ERA5 daily archive (era5_daily_1deg/, 00Z snapshot, 1° from
    0.25° native), aggregated nightly by build_era5_daily_shear_indices.
    """
    if region not in _SEASONAL_DAILY_REGIONS:
        return JSONResponse(
            content={"error": f"unknown region '{region}'"},
            status_code=400,
        )
    df = _load_seasonal_daily_shear_df()
    if df is None:
        return JSONResponse(
            content={"error": "daily shear indices unavailable"},
            status_code=503,
        )

    col = f"{region}_shear"
    if col not in df.columns:
        return JSONResponse(
            content={"error": f"column not in parquet: {col}"},
            status_code=500,
        )
    sub = df[["date", col]]
    if year != "all":
        if not (year.isdigit() and len(year) == 4):
            return JSONResponse(
                content={"error": f"bad year '{year}'"},
                status_code=400,
            )
        sub = sub[sub["date"].str.startswith(year + "-")]
    sub = sub.reset_index(drop=True)

    def _col(name):
        import numpy as _np
        arr = sub[name].to_numpy()
        return [None if (isinstance(v, float) and _np.isnan(v)) else
                (float(v) if isinstance(v, (int, float)) else v)
                for v in arr]

    payload = {
        "region": region,
        "year": year,
        "variable": "shear",
        "units": "m s-1",
        "n_rows": len(sub),
        "dates": sub["date"].tolist(),
        "shear": _col(col),
    }
    return JSONResponse(
        content=payload,
        headers={"Cache-Control": "public, max-age=3600"},
    )


# ------------------------------------------------------------------
# /seasonal/daily/winds — daily region-mean zonal winds (u200, u850).
# Built by build_era5_daily_winds_indices.py from the same era5_daily_1deg
# archive that powers shear. One parquet with all (region × wind-field)
# columns so a single endpoint serves both u200 and u850.
# ------------------------------------------------------------------
_SEASONAL_DAILY_WINDS_LOCK = threading.Lock()
_SEASONAL_DAILY_WINDS_CACHE: dict = {
    "df": None,
    "loaded_at": 0.0,
}
_SEASONAL_DAILY_WINDS_TTL_S = 24 * 3600
_SEASONAL_DAILY_WINDS_VARS = frozenset({"u200", "u850"})


def _load_seasonal_daily_winds_df():
    import time as _time
    import pandas as pd
    now = _time.time()
    with _SEASONAL_DAILY_WINDS_LOCK:
        df = _SEASONAL_DAILY_WINDS_CACHE.get("df")
        loaded_at = _SEASONAL_DAILY_WINDS_CACHE.get("loaded_at", 0.0)
        if df is not None and (now - loaded_at) < _SEASONAL_DAILY_WINDS_TTL_S:
            return df
        bucket = _get_rt_gcs_bucket()
        if bucket is None:
            return None
        try:
            blob = bucket.blob("seasonal/indices_daily_winds.parquet")
            if not blob.exists():
                logger.warning("seasonal/indices_daily_winds.parquet not found")
                return None
            data = blob.download_as_bytes(timeout=30)
            df = pd.read_parquet(io.BytesIO(data))
        except Exception as e:
            logger.warning(f"failed to load indices_daily_winds.parquet: {e}")
            return None
        _SEASONAL_DAILY_WINDS_CACHE["df"] = df
        _SEASONAL_DAILY_WINDS_CACHE["loaded_at"] = now
        logger.info(
            f"loaded indices_daily_winds.parquet: {len(df)} rows, "
            f"{len(df.columns)} cols"
        )
        return df


@router.get("/seasonal/daily/winds")
def get_seasonal_daily_winds(
    region: str = Query(..., description="Region key, e.g. atl_mdr"),
    variable: str = Query("u850", description="Wind variable: u200 or u850"),
    year: str = Query("all", description="4-digit year, or 'all'"),
):
    """Slice of `indices_daily_winds.parquet` for one (region, variable).

    Returns daily-resolution cos(lat)-weighted region-mean zonal wind
    (m/s) at the requested pressure level. Powers the Panel B Daily-mode
    view for u200 and u850 — reuses the same spaghetti / climatology /
    highlight-year framework as the SST and shear daily panels.

    Source: ERA5 daily archive (era5_daily_1deg/, 00Z snapshot, 1° from
    0.25° native), aggregated by build_era5_daily_winds_indices.
    """
    if region not in _SEASONAL_DAILY_REGIONS:
        return JSONResponse(
            content={"error": f"unknown region '{region}'"},
            status_code=400,
        )
    if variable not in _SEASONAL_DAILY_WINDS_VARS:
        return JSONResponse(
            content={"error": f"unknown variable '{variable}'"},
            status_code=400,
        )
    df = _load_seasonal_daily_winds_df()
    if df is None:
        return JSONResponse(
            content={"error": "daily winds indices unavailable"},
            status_code=503,
        )
    col = f"{region}_{variable}"
    if col not in df.columns:
        return JSONResponse(
            content={"error": f"column not in parquet: {col}"},
            status_code=500,
        )
    sub = df[["date", col]]
    if year != "all":
        if not (year.isdigit() and len(year) == 4):
            return JSONResponse(
                content={"error": f"bad year '{year}'"},
                status_code=400,
            )
        sub = sub[sub["date"].str.startswith(year + "-")]
    sub = sub.reset_index(drop=True)

    def _col(name):
        import numpy as _np
        arr = sub[name].to_numpy()
        return [None if (isinstance(v, float) and _np.isnan(v)) else
                (float(v) if isinstance(v, (int, float)) else v)
                for v in arr]

    payload = {
        "region": region,
        "variable": variable,
        "year": year,
        "units": "m s-1",
        "n_rows": len(sub),
        "dates": sub["date"].tolist(),
        "values": _col(col),
    }
    return JSONResponse(
        content=payload,
        headers={"Cache-Control": "public, max-age=3600"},
    )


# ---------------------------------------------------------------------------
# Live season-to-date ACE (Seasonal tab, Panel A "Season ACE pace")
# ---------------------------------------------------------------------------
# The climatological pace curves ship as a static JSON built from IBTrACS
# (build_ace_pace_climo.py). IBTrACS lags the JTWC basins by a year or more,
# so the CURRENT season has to come from operational ATCF b-decks instead.
# This endpoint walks the season's b-decks and accumulates ACE onto the same
# 366-day season-day axis the climatology uses.

# Season-day axis, shared with build_ace_pace_climo.py: day 1..366 in a
# leap-year frame. NH basins start at Jan 1; SH basins (SI/SP) start at Jul 1
# and the season is named for the year it ENDS — the IBTrACS convention, and
# also how ATCF numbers its `sh##YYYY` storms.
_ACE_LEAP_CUM = [0, 31, 60, 91, 121, 152, 182, 213, 244, 274, 305, 335]
_ACE_SH_BASINS = {"SI", "SP"}
# ACE counts synoptic 6-hourly points at >= 34 kt while tropical/subtropical.
_ACE_MIN_KT = 34.0
# ATCF storm-type codes that count: tropical depression/storm/hurricane/
# typhoon/super-typhoon/cyclone and subtropical depression/storm. Anything
# else — DB (disturbance), LO (low), WV (tropical wave), EX (extratropical),
# PT (post-tropical) — is explicitly NOT a TC and contributes no ACE.
_ACE_TROPICAL_TYPES = {"TD", "TS", "HU", "TY", "ST", "TC", "SD", "SS"}
# The phase field is only trustworthy from NHC. Every line in the JTWC
# b-decks on the UCAR mirror reads "XX" (measured 2026-08-03: 299 of 299 WP
# points, 523 of 523 SH), so requiring an explicit code there would zero out
# those basins. For JTWC we fall back to what their best-track practice
# guarantees — warnings run over the tropical/subtropical life cycle and
# stop at extratropical transition — plus a latitude backstop for the rare
# post-ET tail. Measured leakage under this rule for the 2026 season to
# date: 0.8 of 170.9 WP ACE poleward of 35°, nothing at all beyond 40°.
_ACE_UNTYPED = {"XX", ""}
_ACE_JTWC_BASINS = {"WP", "IO", "SH"}
_ACE_UNTYPED_MAX_LAT = 45.0
# Storm numbers >= 50 are invests (90-99) and internal/test slots — never ACE.
_ACE_MAX_CY = 49

_ACE_LIVE_LOCK = threading.Lock()
_ACE_LIVE_CACHE: dict = {"payload": None, "ts": 0.0}
_ACE_LIVE_TTL = float(os.environ.get("ACE_LIVE_TTL_S", "1800"))   # 30 min


def _ace_season_day(basin: str, year: int, month: int, day: int,
                    season: int) -> Optional[int]:
    """Season-day index 1..366, mirroring build_ace_pace_climo._season_day.

    A storm still running when the season's calendar window closes (an
    Atlantic storm crossing into January, an SH storm into July) keeps its
    season and is pinned to the last day of the axis rather than dropped.
    """
    d = _ACE_LEAP_CUM[month - 1] + day
    if basin not in _ACE_SH_BASINS:
        if year == season:
            return d
        return 366 if (year == season + 1 and month == 1) else None
    if month >= 7:
        if year == season - 1:
            return d - 182
        return 366 if (year == season and month == 7) else None
    return d + 184 if year == season else None


def _ace_basin_for(atcf_basin: str, lon: float) -> Optional[str]:
    """Map an ATCF basin code (+ longitude for SH) to an IBTrACS basin."""
    if atcf_basin == "AL":
        return "NA"
    if atcf_basin in ("EP", "CP"):
        # A storm that crosses the dateline westward (EP152026 Nolo, 2026-10)
        # earns West Pacific ACE for its fixes west of 180, matching IBTrACS's
        # per-point basin that the pace climatology is built from.
        return "WP" if lon > 0.0 else "EP"
    if atcf_basin == "WP":
        return "WP"
    if atcf_basin == "IO":
        return "NI"
    if atcf_basin == "SH":
        # IBTrACS splits the Southern Hemisphere at 135°E: South Indian to
        # the west, South Pacific to the east.
        lon360 = lon % 360.0
        return "SI" if 20.0 <= lon360 < 135.0 else "SP"
    return None


def _parse_bdeck_ace_points(text: str, atcf_basin: str = "", allow_untyped: bool = False) -> list:
    """Extract (datetime_str, lat, lon, vmax_kt, name) for the ACE-eligible
    synoptic BEST entries of one b-deck, deduped by time.

    ACE-eligible means all four of:
      * a synoptic hour (00/06/12/18Z) — b-decks also carry off-hour
        landfall and special entries, which would over-count;
      * tropical or subtropical phase (see the type policy above);
      * at least 34 kt;
      * a parseable position.

    A b-deck carries one line per wind-radii threshold (34/50/64 kt), so the
    same synoptic time appears up to three times with the same vmax — count
    it once or the storm contributes triple ACE.
    """
    is_jtwc = atcf_basin.upper() in _ACE_JTWC_BASINS or allow_untyped
    seen: dict = {}
    for line in text.splitlines():
        parts = [p.strip() for p in line.split(",")]
        if len(parts) < 11:
            continue
        if parts[4].upper() != "BEST":
            continue
        stamp = parts[2]
        if len(stamp) != 10 or not stamp.isdigit():
            continue
        if stamp[8:10] not in ("00", "06", "12", "18"):
            continue
        if stamp in seen:
            continue
        stype = parts[10].upper()
        untyped = stype in _ACE_UNTYPED
        if untyped and not is_jtwc:
            # NHC always fills this in, so a blank here means the line is
            # something other than a best-track TC fix.
            continue
        if not untyped and stype not in _ACE_TROPICAL_TYPES:
            continue
        try:
            vmax = float(parts[8])
        except ValueError:
            continue
        if vmax < _ACE_MIN_KT:
            continue
        lat_s, lon_s = parts[6], parts[7]
        try:
            lat = float(lat_s[:-1]) / 10.0 * (-1 if lat_s[-1].upper() == "S" else 1)
            lon = float(lon_s[:-1]) / 10.0 * (-1 if lon_s[-1].upper() == "W" else 1)
        except (ValueError, IndexError):
            continue
        if untyped and abs(lat) > _ACE_UNTYPED_MAX_LAT:
            # No phase flag to trust this far poleward — treat it as the
            # extratropical tail of the track and stop counting.
            continue
        # Storm name lives in ATCF field 28. Blank/INVEST/"ONE" style
        # placeholders are left to the caller to prettify.
        name = parts[27].strip().upper() if len(parts) > 27 else ""
        seen[stamp] = (stamp, lat, lon, vmax, name)
    return list(seen.values())


def _ace_season_bdeck_urls(nh_season: int, sh_season: int) -> list:
    """(atcf_basin, url) for every non-invest b-deck of the current seasons.

    From July on, the SH season that ENDED in June (named `nh_season`) is
    listed too: the calendar-year Global total needs its January-June ACE.
    Those decks feed only the Global curve (see _compute_live_ace).

    UCAR's `bdecks_open/{year}/` mirror is the only listing that carries the
    WHOLE season across all basins (NHC's btk directory only holds storms
    that are currently active). NHC's own copies are layered on top below
    for the Atlantic/East Pacific, where they are the authoritative and
    freshest source.
    """
    out = []
    seen = set()
    ucar = dict(JTWC_SOURCES).get("ucar",
                                  "https://hurricanes.ral.ucar.edu/repository/data/bdecks_open")
    nh_codes = ("al", "ep", "cp", "wp", "io")
    if sh_season != nh_season:
        # Same UCAR directory: the finished SH season is named nh_season.
        nh_codes = nh_codes + ("sh",)
    for season, basins in ((nh_season, nh_codes),
                           (sh_season, ("sh",))):
        text = _http_get(f"{ucar}/{season}/", timeout=15)
        if not text:
            logger.warning(f"ace-live: UCAR listing failed for {season}")
            continue
        codes = "|".join(basins)
        for m in re.finditer(rf'b({codes})(\d{{2}}){season}\.dat',
                             text, re.IGNORECASE):
            code, cy = m.group(1).lower(), int(m.group(2))
            if cy > _ACE_MAX_CY:
                continue
            sid = f"b{code}{cy:02d}{season}"
            if sid in seen:
                continue
            seen.add(sid)
            out.append((code.upper(), f"{ucar}/{season}/{sid}.dat"))

    # NHC btk: currently-active AL/EP/CP storms, fresher than the mirror.
    text = _http_get(NHC_BDECK_BASE + "/", timeout=10)
    if text:
        _nhc_seen = set()   # the listing names each file twice (href + text)
        for m in re.finditer(rf'b(al|ep|cp)(\d{{2}}){nh_season}\.dat',
                             text, re.IGNORECASE):
            code, cy = m.group(1).lower(), int(m.group(2))
            if cy > _ACE_MAX_CY:
                continue
            sid = f"b{code}{cy:02d}{nh_season}"
            if sid in _nhc_seen:
                continue
            _nhc_seen.add(sid)
            url = f"{NHC_BDECK_BASE}/{sid}.dat"
            # NHC's copy is authoritative; the UCAR mirror entry for the same
            # storm is kept as a "+J" continuation (JTWC's rewrite) so a storm
            # that crosses the dateline keeps the fixes JTWC adds after CPHC's
            # last one. _compute_live_ace uses only its stamps past NHC's last.
            _mirror = lambda u: u.startswith(ucar) and u.endswith(f"/{sid}.dat")   # noqa: E731
            out = [((b + "+J") if _mirror(u) and code in ("ep", "cp") else b, u)
                   for (b, u) in out if not (_mirror(u) and code == "al")]
            out.append((code.upper(), url))
    return out


def _compute_live_ace() -> dict:
    """Season-to-date cumulative ACE per basin from operational b-decks."""
    from concurrent.futures import ThreadPoolExecutor

    now = _dt.now(timezone.utc)
    nh_season = now.year
    sh_season = now.year + 1 if now.month >= 7 else now.year

    urls = _ace_season_bdeck_urls(nh_season, sh_season)
    logger.info(f"ace-live: fetching {len(urls)} b-decks "
                f"(NH {nh_season}, SH {sh_season})")

    def _fetch(item):
        atcf_basin, url = item
        return atcf_basin, _http_get(url, timeout=15)

    results = []
    if urls:
        with ThreadPoolExecutor(max_workers=_JTWC_BDECK_WORKERS) as ex:
            results = list(ex.map(_fetch, urls))

    # Cutoffs for the "how fast is this basin moving right now" figures.
    # A storm whose last best-track entry is within one synoptic cycle plus
    # slack is still running; b-decks are typically posted within a couple
    # of hours of the synoptic hour, and JTWC can lag further.
    cut_24h = (now - timedelta(hours=24)).strftime("%Y%m%d%H")
    cut_7d = (now - timedelta(days=7)).strftime("%Y%m%d%H")
    cut_active = (now - timedelta(hours=18)).strftime("%Y%m%d%H")

    daily: dict = {}       # key -> {season_day: ace increment}
    latest: dict = {}      # key -> newest synoptic stamp used
    per_storm: dict = {}   # key -> [storm record, ...]
    # Keys are the six basins plus the hemispheric / global totals, with the
    # conventions of build_ace_pace_climo.AGGREGATES: NH = NA+EP+WP+NI and SH =
    # SI+SP on their seasons' axes; GL = the calendar year (NH points by NH
    # season-day, SH points by their own date).
    # Gather points per storm first: NHC decks are authoritative; a "+J" entry
    # (JTWC's copy of an EP/CP storm) contributes only fixes AFTER NHC's last,
    # i.e. what JTWC adds once the storm crosses the dateline (Nolo 2026).
    _entries = []
    for (atcf_basin, text), (_b, url) in zip(results, urls):
        if not text:
            continue
        cont = atcf_basin.endswith("+J")
        base_b = atcf_basin[:-2] if cont else atcf_basin
        sid = url.rsplit("/", 1)[-1].replace(".dat", "").lstrip("b").upper()
        pts = _parse_bdeck_ace_points(text, base_b, allow_untyped=cont)
        if not cont and not pts and base_b in ("EP", "CP"):
            # NHC has dropped the storm and only JTWC's rewrite (no phase
            # codes) remains on the mirror -- read it the JTWC way, or the
            # storm's whole season would silently vanish.
            pts = _parse_bdeck_ace_points(text, base_b, allow_untyped=True)
        _entries.append((base_b, sid, cont, pts))
    _nhc_last = {sid: max(p[0] for p in pts) for b, sid, cont, pts in _entries if not cont and pts}
    _merged: dict = {}
    for b, sid, cont, pts in _entries:
        if cont:
            last = _nhc_last.get(sid)
            if last is None:
                continue
            pts = [p for p in pts if p[0] > last]
        if pts:
            _merged.setdefault((b, sid), {}).update({p[0]: p for p in pts})
    for (atcf_basin, sid), _pmap in _merged.items():
        pts = [_pmap[k] for k in sorted(_pmap)]
        # The deck's season is in its id (SH052027 -> 2027). An SH deck from
        # the season that already ended feeds only the calendar-year Global.
        try:
            deck_season = int(sid[-4:])
        except ValueError:
            deck_season = None
        # One storm can straddle the SI/SP boundary (or the dateline), so
        # its ACE is tallied per basin exactly the way the curve is, and
        # once — naming every basin it crossed — per aggregate.
        rec_by_key: dict = {}

        def _tally(key, day, stamp, vmax, name, basin, contrib):
            daily.setdefault(key, {})
            daily[key][day] = daily[key].get(day, 0.0) + contrib
            if stamp > latest.get(key, ""):
                latest[key] = stamp
            rec = rec_by_key.get(key)
            if rec is None:
                rec = rec_by_key[key] = {
                    "id": sid, "name": "", "ace": 0.0, "ace_24h": 0.0,
                    "ace_7d": 0.0, "peak_kt": 0.0, "points": 0,
                    "first": stamp, "last": stamp, "basins": [],
                }
            rec["ace"] += contrib
            if stamp >= cut_24h:
                rec["ace_24h"] += contrib
            if stamp >= cut_7d:
                rec["ace_7d"] += contrib
            rec["peak_kt"] = max(rec["peak_kt"], vmax)
            rec["points"] += 1
            if stamp < rec["first"]:
                rec["first"] = stamp
            if stamp > rec["last"]:
                rec["last"] = stamp
            if basin not in rec["basins"]:
                rec["basins"].append(basin)
            # Later entries carry the assigned name; earlier ones may still
            # read INVEST or a number, so keep the last non-placeholder.
            if name and name not in ("INVEST", "UNNAMED", "NONAME"):
                rec["name"] = name

        for stamp, lat, lon, vmax, name in pts:
            basin = _ace_basin_for(atcf_basin, lon)
            if basin is None:
                continue
            y, m, d = int(stamp[:4]), int(stamp[4:6]), int(stamp[6:8])
            contrib = vmax * vmax * 1e-4
            is_sh = basin in _ACE_SH_BASINS
            season = sh_season if is_sh else nh_season
            sd = None
            if not is_sh or deck_season == sh_season:
                sd = _ace_season_day(basin, y, m, d, season)
                if sd is not None and not (1 <= sd <= 366):
                    sd = None
            if sd is not None:
                _tally(basin, sd, stamp, vmax, name, basin, contrib)
                _tally("SH" if is_sh else "NH", sd, stamp, vmax, name,
                       basin, contrib)
            # Global = calendar year nh_season.
            if is_sh:
                g_day = (_ACE_LEAP_CUM[m - 1] + d) if y == nh_season else None
            else:
                g_day = sd
            if g_day is not None:
                _tally("GL", g_day, stamp, vmax, name, basin, contrib)

        for key, rec in rec_by_key.items():
            rec["ace"] = round(rec["ace"], 2)
            rec["ace_24h"] = round(rec["ace_24h"], 2)
            rec["ace_7d"] = round(rec["ace_7d"], 2)
            rec["peak_kt"] = int(rec["peak_kt"])
            rec["active"] = rec["last"] >= cut_active
            rec["basin"] = ">".join(rec.pop("basins"))
            per_storm.setdefault(key, []).append(rec)

    basins = {}
    for basin in ("NA", "EP", "WP", "NI", "SI", "SP", "NH", "SH", "GL"):
        season = sh_season if basin in ("SI", "SP", "SH") else nh_season
        per_day = daily.get(basin, {})
        curve = []
        total = 0.0
        for sd in sorted(per_day):
            total += per_day[sd]
            curve.append([sd, round(total, 2)])
        stamp = latest.get(basin)
        recs = sorted(per_storm.get(basin, []),
                      key=lambda r: r["ace"], reverse=True)
        basins[basin] = {
            "season": season,
            "ace": round(total, 2),
            "storms": len(recs),
            "curve": curve,
            "through": (f"{stamp[:4]}-{stamp[4:6]}-{stamp[6:8]}T{stamp[8:10]}Z"
                        if stamp else None),
            "ace_24h": round(sum(r["ace_24h"] for r in recs), 2),
            "ace_7d": round(sum(r["ace_7d"] for r in recs), 2),
            "active_storms": sum(1 for r in recs if r["active"]),
            "storm_detail": recs,
        }

    return {
        "generated_utc": now.isoformat(),
        "nh_season": nh_season,
        "sh_season": sh_season,
        "vmax_threshold_kt": _ACE_MIN_KT,
        "wind_source": "ATCF b-deck (NHC/JTWC 1-min sustained)",
        "update_cadence": "6-hourly synoptic best-track entries; "
                          "server cache 30 min",
        "cache_ttl_s": int(_ACE_LIVE_TTL),
        "n_decks": len(urls),
        "basins": basins,
    }


# Panel A on the Seasonal tab waits on this endpoint, and a fresh compute
# walks ~40-80 b-deck downloads (measured 5.3 s). So nobody should ever pay
# for one: the endpoint is stale-while-revalidate (an expired copy is served
# at once while ONE background thread recomputes), the last good payload is
# shared through GCS so a brand-new instance answers from it instead of
# recomputing, and /warmup refreshes it on the scheduler's dime.
_ACE_LIVE_GCS_KEY = f"{_GCS_RT_VERSION}/seasonal/ace-live.json"
_ACE_LIVE_REFRESH_LOCK = threading.Lock()   # single-flight recompute


def _ace_live_gcs_get() -> tuple:
    """(payload, computed_at) from the shared GCS copy, or (None, 0.0)."""
    bucket = _get_rt_gcs_bucket()
    if bucket is None:
        return None, 0.0
    try:
        d = json.loads(bucket.blob(_ACE_LIVE_GCS_KEY)
                       .download_as_bytes(timeout=10))
        if isinstance(d, dict) and isinstance(d.get("payload"), dict):
            return d["payload"], float(d.get("computed_at") or 0.0)
    except Exception as ex:
        logger.info(f"ace-live: GCS copy unavailable ({type(ex).__name__})")
    return None, 0.0


def _ace_live_gcs_put(payload: dict, computed_at: float) -> None:
    bucket = _get_rt_gcs_bucket()
    if bucket is None:
        return
    try:
        blob = bucket.blob(_ACE_LIVE_GCS_KEY)
        # Public bucket: without this GCS stamps max-age=3600 and readers
        # would adopt copies far older than computed_at says.
        blob.cache_control = "no-store"
        blob.upload_from_string(
            json.dumps({"computed_at": computed_at, "payload": payload},
                       default=str).encode("utf-8"),
            content_type="application/json", timeout=10)
    except Exception as ex:
        logger.warning(f"ace-live: GCS put failed: {ex}")


def _ace_live_cached() -> tuple:
    """(payload, computed_at) from memory, adopting the GCS copy when this
    instance has none yet."""
    with _ACE_LIVE_LOCK:
        payload = _ACE_LIVE_CACHE.get("payload")
        ts = _ACE_LIVE_CACHE.get("ts", 0.0)
    if payload is not None:
        return payload, ts
    payload, ts = _ace_live_gcs_get()
    if payload is not None:
        with _ACE_LIVE_LOCK:
            if _ACE_LIVE_CACHE.get("payload") is None:
                _ACE_LIVE_CACHE["payload"] = payload
                _ACE_LIVE_CACHE["ts"] = ts
    return payload, ts


def refresh_ace_live_cache(max_age_s: Optional[float] = None,
                           wait: bool = True) -> dict:
    """Recompute the live ACE payload if it is older than `max_age_s`
    (default: the TTL). Single-flight: if another thread is already
    recomputing, returns without waiting for it unless `wait`. Used by
    the endpoint (in a background thread) and by /warmup."""
    max_age = _ACE_LIVE_TTL if max_age_s is None else max_age_s
    _, ts = _ace_live_cached()
    if ts and time.time() - ts < max_age:
        return {"refreshed": False, "age_s": int(time.time() - ts)}
    if not _ACE_LIVE_REFRESH_LOCK.acquire(blocking=wait):
        return {"refreshed": False, "reason": "already-running"}
    try:
        # Another thread may have finished while we waited for the lock.
        _, ts = _ace_live_cached()
        if ts and time.time() - ts < max_age:
            return {"refreshed": False, "age_s": int(time.time() - ts)}
        t0 = time.time()
        payload = _compute_live_ace()
        now_t = time.time()
        with _ACE_LIVE_LOCK:
            _ACE_LIVE_CACHE["payload"] = payload
            _ACE_LIVE_CACHE["ts"] = now_t
        _ace_live_gcs_put(payload, now_t)
        return {"refreshed": True, "elapsed_s": round(now_t - t0, 1)}
    finally:
        _ACE_LIVE_REFRESH_LOCK.release()


def _ace_live_refresh_bg() -> None:
    def _run():
        try:
            refresh_ace_live_cache(wait=False)
        except Exception as e:
            logger.warning(f"ace-live background refresh failed: {e}")
    threading.Thread(target=_run, daemon=True,
                     name="ace-live-refresh").start()


@router.get("/seasonal/ace-live")
def get_seasonal_ace_live():
    """Season-to-date cumulative ACE per basin, from operational b-decks.

    Shares the 366-day season-day axis with `seasonal/ace_pace_climo.json`
    so the live curve drops straight onto the climatological percentile
    bands in Panel A. b-decks only move on the 6-hourly synoptic cycle, so
    a copy up to a TTL (30 min) old is served as current; an older one is
    still served immediately while a background thread recomputes it.
    Only the very first request with no copy anywhere computes inline.
    """
    cached, ts = _ace_live_cached()
    if cached is not None:
        age = time.time() - ts
        if age >= _ACE_LIVE_TTL:
            _ace_live_refresh_bg()
            return JSONResponse(
                content=cached,
                headers={"Cache-Control": "public, max-age=60"},
            )
        return JSONResponse(
            content=cached,
            headers={"Cache-Control": "public, max-age=900"},
        )
    try:
        refresh_ace_live_cache()
    except Exception as e:
        logger.warning(f"ace-live failed: {e}")
        raise HTTPException(status_code=502,
                            detail="live ACE unavailable") from e
    cached, _ = _ace_live_cached()
    if cached is None:
        raise HTTPException(status_code=502, detail="live ACE unavailable")
    return JSONResponse(
        content=cached,
        headers={"Cache-Control": "public, max-age=900"},
    )


# Server-side cache for the env-layers list. The metadata only changes when
# the build job runs (every 6 h), but assembling the list is ~25 GCS reads, so
# without this every request paid that round-trip cost. 300 s TTL keeps it well
# inside the build cadence.
_env_layers_cache: list = []
_env_layers_ts: float = 0.0
_ENV_LAYERS_TTL = 300.0


@router.get("/env/layers")
def get_env_layers():
    """List available global environmental overlays.

    Reads `metadata.json` for each layer from the GCS env/ prefix.
    Frontend uses this to learn the PNG URL + colorbar info for each
    available field, then drops it on the global map as L.imageOverlay.

    The layers are produced by the `build_env_overlays.py` Cloud Run
    Job (scheduled every 6 h). The assembled list is cached in-process for
    _ENV_LAYERS_TTL seconds so repeat requests skip the ~25 GCS reads.
    """
    global _env_layers_cache, _env_layers_ts
    if _env_layers_cache and (time.time() - _env_layers_ts) < _ENV_LAYERS_TTL:
        return JSONResponse(
            content={"layers": _env_layers_cache, "count": len(_env_layers_cache)},
            headers={"Cache-Control": "public, max-age=120"},
        )

    bucket = _get_rt_gcs_bucket()
    if bucket is None:
        return JSONResponse(
            content={"layers": [], "error": "GCS not configured"},
            status_code=503,
        )

    # Known layer names — kept in code (not auto-discovered) so the
    # endpoint stays fast and we don't enumerate the whole bucket.
    # Each entry is (gcs_prefix, layer_name). The metadata.json carries
    # the `category` field which the frontend uses for menu grouping.
    known = (
        ("env", "mslp"),
        ("env", "shear_200_850"), ("env", "shear_anom_200_850"),
        ("env", "shear_500_850"),
        ("env", "vort_850"), ("env", "vort_700"), ("env", "vort_500"),
        ("env", "div_850"), ("env", "div_200"),
        ("env", "z500_heights"),
        ("env", "winds_10m"), ("env", "winds_850"),
        ("env", "winds_700"), ("env", "winds_500"), ("env", "winds_200"),
        ("env", "pwat"), ("env", "rh_700_400"), ("env", "sst_oisst"),
        ("env", "sst_anom"), ("env", "sst_rel"),
        # Potential-intensity family — f000 only (PI varies slowly), so
        # these carry a single-hour index.json.
        ("env", "mpi"), ("env", "ventilation_index"), ("env", "vpi"),
        ("env", "genesis_prob_2d"), ("env", "genesis_prob_7d"), ("env", "genesis_prob_14d"),
        # Subseasonal forcing overlays — Wheeler-Kiladis-filtered OLR
        # (build_subseasonal_overlays.py Cloud Run Job).
        ("subseasonal", "anomaly"),
        ("subseasonal", "mjo"),
        ("subseasonal", "kelvin"),
        ("subseasonal", "er"),
        ("subseasonal", "mrg"),
    )
    layers = []
    for prefix, name in known:
        try:
            blob = bucket.blob(f"{prefix}/{name}/metadata.json")
            # Skip the blob.exists() HEAD precheck — just download and treat a
            # 404 as "not built yet". Halves the GCS round-trips per layer.
            meta = json.loads(blob.download_as_text(timeout=10))
            layers.append(meta)
        except Exception as e:
            # A not-yet-built layer is expected (NotFound); only warn on
            # genuinely unexpected read errors.
            if type(e).__name__ != "NotFound":
                logger.warning(f"{prefix}/{name}/metadata.json read failed: {e}")

    _env_layers_cache = layers
    _env_layers_ts = time.time()

    return JSONResponse(
        content={"layers": layers, "count": len(layers)},
        headers={"Cache-Control": "public, max-age=120"},
    )


@router.get("/weatherlab-global")
def get_weatherlab_global(model: str = _WL_MODEL_DEFAULT):
    """Latest WeatherLab ensemble forecasts for every track in the paired CSV.

    Returns one entry per track (active storm or invest in ATCF) with the
    50-member ensemble + ensemble mean. Used by the RT Monitor global map
    to overlay 10-day forecast spaghetti across all tracked systems —
    helpful for situational awareness in busy basins.

    Note: WeatherLab's paired CSV is ATCF-paired only, so this does NOT
    surface disturbances that haven't yet received an invest number.
    """
    now = _dt.now(timezone.utc)
    model_n = _wl_model_norm(model)
    model_label = _WL_MODELS[model_n]["label"]
    data = None
    used_date = None
    used_hour = None
    for date_str, hour_str in _genesis_candidates(now=now):
        d = _fetch_weatherlab_csv(date_str, hour_str, model_n)
        if d:
            data = d
            used_date = date_str
            used_hour = hour_str
            break

    if not data:
        return JSONResponse(
            content={
                "model": model_label,
                "model_key": model_n,
                "init_time": None,
                "tracks": [],
                "n_tracks": 0,
            },
            headers={"Cache-Control": "public, max-age=120"},
        )

    init_time = used_date.replace("-", "") + used_hour
    cycle_dt = _genesis_cycle_dt(used_date, used_hour)
    cycle_age_h = (now - cycle_dt).total_seconds() / 3600.0
    next_eta_h = _genesis_next_cycle_eta_h(now=now, init_time=init_time)
    tracks = []
    for track_id, storm in data.items():
        tracks.append({
            "track_id": track_id,
            "members": storm["members"],
            "ensemble_mean": storm["ensemble_mean"],
            "n_members": len(storm["members"]),
        })

    return JSONResponse(
        content={
            "model": model_label,
            "model_key": model_n,
            "init_time": init_time,
            "tracks": tracks,
            "n_tracks": len(tracks),
            "cycle_age_hours": round(cycle_age_h, 2),
            "next_cycle_eta_hours": round(next_eta_h, 2)
                                    if next_eta_h is not None else None,
            "fetched_at": now.isoformat(),
        },
        headers={"Cache-Control": "public, max-age=900"},
    )


# ---------------------------------------------------------------------------
# DeepMind FNV3 LARGE_ENSEMBLE Cyclogenesis (1000-member pre-genesis tracks)
# ---------------------------------------------------------------------------
# Unlike the paired CSV (ATCF-storms only), the cyclogenesis CSV contains
# every TC-like feature FNV3's 1000-member ensemble detects in its
# forecast fields — including pre-genesis disturbances NHC/JTWC haven't
# numbered yet. Each row carries (track_id, sample, lat/lon, MSLP, wind,
# RMW, R34/R50/R64 quadrants) at 6h cadence out to 15 days.

_weatherlab_genesis_cache: dict = {}  # (date, hour) -> {"data": ..., "ts": float}
_WEATHERLAB_GENESIS_CACHE_TTL = 7200  # 2 hours (CSV only changes every 6h)
# Shorter TTL for cached MISSES — DeepMind publishes ~3–5 h after the
# cycle init time, so a cycle that 404'd 5 min ago might land soon. 10 min
# is a good balance between avoiding hammer-loops and picking up fresh
# cycles promptly. The sentinel below is stored as the "data" payload so
# we don't have to add a separate dict.
_WEATHERLAB_GENESIS_MISS_TTL = 600     # 10 min for negative cache
_WEATHERLAB_GENESIS_MISS = "__MISSING__"

# The /weatherlab-genesis-cycles list summarizes per-variant availability +
# track counts for the most recent cycles across BOTH variants. The naive
# implementation fully downloaded+parsed up to 8 multi-MB CSVs (4 cycles ×
# 2 variants) on every request — ~6 s measured — and the parsed-dict cache
# only holds 4 entries, so it thrashed and never warmed. That latency gated
# how quickly the frontend learned the freshest cycle (and whether to switch
# variants), so the latest run took several seconds to appear.
#
# Instead we probe availability with cheap HTTP HEADs (sub-second, no body)
# and only borrow a real track count from a parsed CSV that's ALREADY cached
# — so the whole scan is ~1 s cold and instant warm, with no multi-MB
# downloads. The tiny result is cached for the TTL below (aligned with the
# endpoint's HTTP max-age) and populated lazily on demand: zero speculative
# background work, so an idle site spends no CPU keeping it warm. A fresh
# cycle (or delayed variant) shows up within one TTL of publishing.
_GENESIS_CYCLES_MAX = 8
_GENESIS_CYCLES_SUMMARY_TTL = 300      # 5 min — lazy, matches HTTP max-age
_genesis_cycles_summary_cache: dict = {"cycles": None, "ts": 0.0}

# DeepMind typically publishes a cycle ~3–5 hours after its init time
# (FNV3 inference + post-processing). Probing cycles younger than this
# almost always 404s, wasting a 60-s timeout on every backend request
# during the publish-lag window. The candidate enumerator skips any
# cycle whose age is below this threshold.
_WEATHERLAB_GENESIS_MIN_MATURITY_H = 3.0
# Cadence between DeepMind cycles (00, 06, 12, 18 UTC).
_WEATHERLAB_GENESIS_CADENCE_H = 6.0
# Expected publish lag used for the user-visible "next cycle in Xh" chip.
# Separate from MIN_MATURITY_H, which is the EARLIEST plausible publish
# (used to gate backend probing). The typical lag we observe in
# production is the upper end of the 3-5 h range, so anchoring the ETA
# on the floor (3 h) systematically reads as "data should be here by
# now" before it actually drops. Used only as a fallback when we don't
# have a first-seen timestamp for the previous cycle yet.
_WEATHERLAB_GENESIS_TYPICAL_PUBLISH_LAG_H = 5.0

# Wall-clock time (unix seconds) at which each (date_str, hour_str)
# cycle was FIRST observed successfully on DeepMind. Populated by
# _fetch_weatherlab_genesis_csv on its first successful parse for a
# given cycle and never cleared (a few hundred bytes per cycle even
# across a long-running process). Used by _genesis_next_cycle_eta_h
# to anchor the "next cycle in Xh" chip on the actual previous publish
# — "next publish ≈ first_seen + 6 h" — instead of an assumed-lag
# model that consistently runs ~2 h optimistic in practice.
#
# Only an OBSERVED publication counts: DeepMind sends no Last-Modified, so
# the anchor is set only when this process saw the file 404 and then 200
# within _GENESIS_FIRST_SEEN_MAX_GAP_S (publish instant ≈ midpoint). The
# first fetch after a restart is NOT a publish time (it was hours late,
# pushed the ETA out by as much, and got frozen into the R2 mirror).
_genesis_cycle_first_seen: dict = {}
# (date_str, hour_str, variant) -> unix time of the latest 404 this process
# got for that cycle file (GET or HEAD).
_genesis_cycle_last_404: dict = {}
_GENESIS_FIRST_SEEN_MAX_GAP_S = 3600


def _genesis_note_unpublished(date_str: str, hour_str: str, variant: str):
    """Record an observed 404 for a cycle file (see _genesis_cycle_first_seen)."""
    now = time.time()
    _genesis_cycle_last_404[(date_str, hour_str, variant)] = now
    if len(_genesis_cycle_last_404) > 64:
        for k, t in list(_genesis_cycle_last_404.items()):
            if now - t > 2 * 86400:
                _genesis_cycle_last_404.pop(k, None)


def _genesis_note_published(date_str: str, hour_str: str, variant: str):
    """Anchor the cycle's publish time on an observed 404 → 200 transition;
    without one (e.g. first fetch after a restart) record nothing, so the
    ETA uses the process-independent assumed-lag model."""
    t404 = _genesis_cycle_last_404.pop((date_str, hour_str, variant), None)
    now = time.time()
    if t404 is not None and 0 <= now - t404 <= _GENESIS_FIRST_SEEN_MAX_GAP_S:
        _genesis_cycle_first_seen.setdefault((date_str, hour_str),
                                             (t404 + now) / 2.0)


# Cyclogenesis ensemble variants.
#   "large" = 1000-member FNV3_LARGE_ENSEMBLE — richer stats, but publishes
#             ~3-5 h after init and a cycle is occasionally delayed/skipped.
#   "small" = 50-member FNV3 — BYTE-IDENTICAL CSV schema, ~24x smaller, and
#             publishes notably earlier. A fresher-but-coarser backup.
# Member counts differ, so all member-count-dependent math (formation
# probability, clustering gates) must scale off the OBSERVED sample count,
# never a hard-coded 1000.
_GENESIS_VARIANT_DEFAULT = "large"
# Cyclogenesis ensemble variants. A variant = (WeatherLab model, ensemble
# product); every genesis cache/GCS/R2 key is namespaced by the variant id,
# so adding one here is all the backend needs. `base` names the module
# constant holding the download root (resolved at call time because the
# LARGE base is defined further down the module).
#   large — FNV3 1000-member LARGE_ENSEMBLE (richest stats, publishes last)
#   small — FNV3 50-member (publishes first; a preliminary look)
#   wnv3  — WeatherNext 3, 64 members (experimental, 2026-09; same CSV
#           schema and 6-hourly cadence as FNV3)
_GENESIS_VARIANTS = {
    "large": {"base": "_WEATHERLAB_LARGE_BASE", "prefix": "FNV3_LARGE_ENSEMBLE",
              "nominal": 1000, "label": "DeepMind FNV3 LARGE_ENSEMBLE",
              "model": "fnv3"},
    "small": {"base": "_WEATHERLAB_BASE", "prefix": "FNV3",
              "nominal": 50, "label": "DeepMind FNV3 (50-member)",
              "model": "fnv3"},
    "wnv3":  {"base": "_WEATHERLAB_WNV3_BASE", "prefix": "WNV3",
              "nominal": 64, "label": "DeepMind WeatherNext 3 (experimental)",
              "model": "wnv3"},
}
_GENESIS_VARIANT_ORDER = tuple(_GENESIS_VARIANTS)   # preference order
_GENESIS_VARIANT_NOMINAL_SIZE = {k: v["nominal"] for k, v in _GENESIS_VARIANTS.items()}


def _genesis_variant_norm(variant) -> str:
    """Normalize an incoming variant string to a _GENESIS_VARIANTS key."""
    v = (variant or "").strip().lower().replace("-", "_")
    # Accept a few friendly aliases so the query param is forgiving.
    if v in ("small", "50", "fnv3", "fnv3_ensemble"):
        return "small"
    if v in ("large", "1000", "fnv3_large_ensemble", "large_ensemble"):
        return "large"
    if v in ("wnv3", "wn3", "weathernext3", "weathernext_3", "64"):
        return "wnv3"
    return _GENESIS_VARIANT_DEFAULT


def _genesis_variant_source(variant) -> tuple:
    """Return (base_url, file_prefix) for the cyclogenesis CSV of this
    variant. Resolved at call time so it can reference _WEATHERLAB_LARGE_BASE,
    which is defined later in the module."""
    spec = _GENESIS_VARIANTS[_genesis_variant_norm(variant)]
    return globals()[spec["base"]], spec["prefix"]


def _genesis_variant_label(variant) -> str:
    """Human-readable model string for response payloads."""
    return _GENESIS_VARIANTS[_genesis_variant_norm(variant)]["label"]


def _genesis_variant_nominal(variant) -> int:
    """Nominal ensemble size — the divisor fallback when the observed
    member count for a cycle isn't available."""
    return _GENESIS_VARIANTS[_genesis_variant_norm(variant)]["nominal"]


def _genesis_data_ensemble_size(data: dict) -> int:
    """Observed ensemble size = count of distinct member sample keys across
    all tracks in a parsed cyclogenesis dict. Robust to the variant's
    nominal size and to partial publishes."""
    seen = set()
    for storm in (data or {}).values():
        seen.update((storm.get("members") or {}).keys())
    return len(seen)


def _genesis_variant_clusters_size(variant, date_str, hour_str):
    """Observed ensemble size for a (variant, cycle). Prefers the size
    side-cache (seeded by the cluster GCS wrapper or a prior CSV parse)
    so the cluster-detail endpoint never forces a CSV download just for
    the probability divisor; falls back to the cached CSV path."""
    variant_n = _genesis_variant_norm(variant)
    init_time = date_str.replace("-", "") + hour_str
    hit = _TCA_ENS_SIZE_CACHE.get((variant_n, init_time))
    if hit:
        return hit
    d = _fetch_weatherlab_genesis_csv(date_str, hour_str, variant)
    n = _genesis_data_ensemble_size(d) if d else None
    if n:
        _TCA_ENS_SIZE_CACHE[(variant_n, init_time)] = n
    return n


def _genesis_cycle_dt(date_str: str, hour_str: str):
    """Parse a `(date_str, hour_str)` candidate into a UTC datetime."""
    return _dt(
        int(date_str[:4]), int(date_str[5:7]), int(date_str[8:10]),
        int(hour_str), tzinfo=timezone.utc,
    )


# Oldest pinned init_time accepted. The cycle picker offers ~2 days of runs;
# the wider window leaves room for long-open tabs without letting arbitrary
# dates each trigger an outbound fetch, a storage lookup and a cache entry.
_GENESIS_INIT_MAX_AGE_DAYS = 30


def _genesis_init_to_cycle(init_time: str):
    """Parse a `YYYYMMDDHH` init string into `(date_str, hour_str)`.
    Returns `(None, None)` if malformed, if HH is not a DeepMind cycle hour
    (00/06/12/18), or if the cycle is in the future or older than
    _GENESIS_INIT_MAX_AGE_DAYS. Used by the cycle-trend toggle so the
    global endpoint can serve a specific past DeepMind cycle."""
    s = (init_time or "").strip()
    if len(s) != 10 or not s.isdigit() or s[8:10] not in ("00", "06", "12", "18"):
        return None, None
    try:
        cyc = _dt(int(s[:4]), int(s[4:6]), int(s[6:8]), int(s[8:10]),
                  tzinfo=timezone.utc)
    except ValueError:
        return None, None
    now = _dt.now(timezone.utc)
    if cyc > now or now - cyc > timedelta(days=_GENESIS_INIT_MAX_AGE_DAYS):
        return None, None
    return f"{s[:4]}-{s[4:6]}-{s[6:8]}", s[8:10]


def _genesis_candidates(now=None, days_back: int = 2, min_maturity_h: float = None) -> list:
    """Ordered list of `(date_str, hour_str)` cycles to probe, freshest
    first. Skips cycles too young to plausibly be published (saves a 60-s
    timeout per request during the publish-lag window). Default look-back
    is 2 days × 4 cycles = 8 candidates, more than enough to find data
    even after a multi-cycle outage.
    """
    if now is None:
        now = _dt.now(timezone.utc)
    if min_maturity_h is None:
        min_maturity_h = _WEATHERLAB_GENESIS_MIN_MATURITY_H
    candidates = []
    for day_offset in range(days_back):
        dt = now - timedelta(days=day_offset)
        date_str = dt.strftime("%Y-%m-%d")
        for hour in ("18", "12", "06", "00"):
            cyc_dt = _genesis_cycle_dt(date_str, hour)
            age_h = (now - cyc_dt).total_seconds() / 3600.0
            if age_h < min_maturity_h:
                continue   # not yet published, skip
            candidates.append((date_str, hour))
    return candidates


def _genesis_next_cycle_eta_h(now=None, init_time: str = None) -> float | None:
    """Hours until the NEXT cycle past `init_time` is expected to land on
    DeepMind. Used both for the user-visible "next cycle in Xh" chip and
    for setting a tight HTTP Cache-Control near a publish boundary.

    Prefers an OBSERVED anchor: if this process saw the current cycle
    go 404 → 200 (see `_genesis_cycle_first_seen`), the next publish is
    estimated as `first_seen + 6 h`. This tracks reality much better
    than the older assumed-lag model, which was anchored on the floor
    of the 3-5 h observed range and consistently ran ~2 h optimistic.

    Falls back to `next_init + typical_lag` (5 h) when no anchor is
    available — e.g. after a restart, when the cycle was already up at
    the first fetch. That fallback depends only on `init_time`, so it is
    safe to freeze into the R2 mirror.
    """
    if now is None:
        now = _dt.now(timezone.utc)
    if not init_time or len(init_time) < 10:
        return None
    try:
        cur_cyc = _dt(
            int(init_time[:4]), int(init_time[4:6]), int(init_time[6:8]),
            int(init_time[8:10]), tzinfo=timezone.utc,
        )
    except (ValueError, TypeError):
        return None

    # Observed anchor: look up first-seen for the current cycle. The
    # init_time string here is the compact YYYYMMDDHH form; the
    # first-seen map is keyed by (YYYY-MM-DD, HH), so reformat.
    cache_key = (
        f"{init_time[:4]}-{init_time[4:6]}-{init_time[6:8]}",
        init_time[8:10],
    )
    first_seen_ts = _genesis_cycle_first_seen.get(cache_key)
    if first_seen_ts is not None:
        first_seen_dt = _dt.fromtimestamp(first_seen_ts, tz=timezone.utc)
        # Sanity check: first_seen must come AFTER the cycle's init
        # time. If it doesn't (clock skew, corrupted timestamp, or the
        # cycle was somehow recorded before it could physically exist),
        # fall through to the assumed-lag estimate.
        if first_seen_dt >= cur_cyc:
            next_published = first_seen_dt + timedelta(
                hours=_WEATHERLAB_GENESIS_CADENCE_H)
            return max(0.0, (next_published - now).total_seconds() / 3600.0)

    # Fallback: assumed-lag model, but anchored on the TYPICAL (not
    # minimum) publish lag so the user-visible ETA doesn't expire while
    # the data is still being staged.
    next_cyc = cur_cyc + timedelta(hours=_WEATHERLAB_GENESIS_CADENCE_H)
    next_published = next_cyc + timedelta(
        hours=_WEATHERLAB_GENESIS_TYPICAL_PUBLISH_LAG_H)
    return max(0.0, (next_published - now).total_seconds() / 3600.0)


def _resolve_latest_genesis_cycle(require_data: bool = True,
                                  variant: str = _GENESIS_VARIANT_DEFAULT
                                  ) -> tuple[str | None, str | None, dict | None]:
    """Walk the candidate list newest-first and return the first cycle
    of the given ensemble `variant` that fetches successfully. Centralizes
    the loop that the global endpoint, the per-track endpoint, and the
    warmer all need so the "what's the latest?" logic lives in one place.

    `require_data`: if True (default), keep walking past cycles that
    fetch successfully but contain zero tracks. Set False to accept the
    first non-None result (useful when probing whether the cycle exists
    at all, regardless of whether any genesis is forecast).
    """
    candidates = _genesis_candidates()
    fallback = None
    for date_str, hour_str in candidates:
        d = _fetch_weatherlab_genesis_csv(date_str, hour_str, variant)
        if d is None:
            continue
        if not require_data or len(d) > 0:
            return date_str, hour_str, d
        # Stash the first empty-but-published cycle as a fallback —
        # better to return "0 tracks" from a real cycle than nothing.
        if fallback is None:
            fallback = (date_str, hour_str, d)
    if fallback is not None:
        return fallback
    return None, None, None


def _fetch_weatherlab_genesis_csv(date_str: str, hour_str: str,
                                  variant: str = _GENESIS_VARIANT_DEFAULT
                                  ) -> dict | None:
    """Fetch and parse the FNV3 cyclogenesis CSV for the given init time and
    ensemble `variant` ('large' = 1000-member, 'small' = 50-member). Returns
    dict keyed by track_id:
        { "members": {"<sample>": {"points": [...]}, ...},
          "ensemble_mean": {"points": [...]} }
    with the same per-point shape as `_fetch_weatherlab_csv` so the
    frontend can reuse its rendering logic.

    Cyclogenesis CSV column layout as of late May 2026 (DeepMind
    dropped the `lead_time_hours` column some time after our original
    integration, shifting everything 1 index left):
      0: init_time         1: track_id       2: sample
      3: valid_time        4: lead_time      5: lat
      6: lon               7: MSLP (hPa)     8: max_wind (kt)
      9: RMW (km)         10-13: R34 NE/SE/SW/NW
     14-17: R50 NE/SE/SW/NW    18-21: R64 NE/SE/SW/NW

    (When lead_time_hours reappears we detect it and fall back to the
    legacy layout.)
    """
    variant_n = _genesis_variant_norm(variant)
    # Cache key carries the variant so the 1000- and 50-member CSVs for the
    # same init time don't collide.
    cache_key = (date_str, hour_str, variant_n)
    hit = _weatherlab_cache_lookup(
        _weatherlab_genesis_cache, cache_key,
        _WEATHERLAB_GENESIS_CACHE_TTL, _WEATHERLAB_GENESIS_MISS_TTL)
    if hit is not _WL_CACHE_MISS:
        return hit   # fresh positive dict, or None for a known-missing cycle

    base_url, file_prefix = _genesis_variant_source(variant_n)
    date_fmt = date_str.replace("-", "_")
    url = (f"{base_url}/ensemble/cyclogenesis/csv/"
           f"{file_prefix}_{date_fmt}T{hour_str}_00_cyclogenesis.csv")
    try:
        # 30 s read is enough for the multi-MB CSV on a warm CDN edge; the
        # shared session adds a few automatic retries to absorb DeepMind's
        # intermittent TLS EOFs on Cloud Run egress.
        r = _weatherlab_http().get(url, timeout=30)
    except Exception as e:
        # Transient (timeout / dropped TLS / reset) AFTER auto-retries.
        # Short negative cache only — a flaky handshake must NOT poison the
        # full MISS window and demote users to an older cycle for 10 min.
        print(f"[WeatherLab Genesis] transient fetch error "
              f"{date_str} {hour_str}z [{variant_n}]: {e}")
        _weatherlab_cache_transient(_weatherlab_genesis_cache, cache_key)
        return None
    if r.status_code != 200:
        # 404 = cycle not published yet: full MISS TTL so the next request
        # doesn't pay another fetch for it. Other statuses: short.
        _weatherlab_cache_status_miss(_weatherlab_genesis_cache, cache_key,
                                      r.status_code)
        if r.status_code == 404:
            _genesis_note_unpublished(date_str, hour_str, variant_n)
        return None
    text = r.text

    result: dict = {}
    header_seen = False
    for line in text.splitlines():
        if line.startswith("#") or not line.strip():
            continue
        if not header_seen:
            header_seen = True
            continue

        cols = line.split(",")
        if len(cols) < 10:
            continue

        track_id = cols[1].strip()
        sample = cols[2].strip()
        try:
            sample_int = int(float(sample))
        except (ValueError, TypeError):
            continue

        # Detect whether the CSV includes the legacy `lead_time_hours`
        # column at index 5. We can tell from the value's magnitude: a
        # lead-time-hours value is an integer (or near-integer) ≥ 0 with
        # NO geographic constraint, but a LATITUDE value is in [-90, +90]
        # AND is almost always a float-with-decimal. The cleanest signal
        # is the value at index 6: if it parses to something in lat-range
        # AND col-5 doesn't, we're on the legacy layout. If col-7 looks
        # like MSLP (~1000), we're on the new layout. Default to new
        # layout (current as of May 2026) and probe for legacy on each
        # row so we transition cleanly if DeepMind re-adds the column.
        legacy_layout = False
        try:
            v6 = float(cols[6])
            v7 = float(cols[7])
            # New layout: cols[5]=lat ∈ [-90,90], cols[7]=mslp ~ [800,1100]
            # Legacy:     cols[5]=lead_h, cols[6]=lat, cols[8]=mslp
            if -90 <= float(cols[5]) <= 90 and 800 <= v7 <= 1100:
                legacy_layout = False   # new layout matches
            elif -90 <= v6 <= 90:
                legacy_layout = True    # legacy layout matches
        except (ValueError, IndexError):
            pass

        if legacy_layout:
            lat_idx, lon_idx, mslp_idx, wind_idx, rmw_idx = 6, 7, 8, 9, 10
            r34_base, r50_base, r64_base = 11, 15, 19
            try:
                tau = float(cols[5])
            except (ValueError, IndexError):
                tau = _parse_lead_time(cols[4])
        else:
            lat_idx, lon_idx, mslp_idx, wind_idx, rmw_idx = 5, 6, 7, 8, 9
            r34_base, r50_base, r64_base = 10, 14, 18
            # No lead_time_hours — derive tau from the "N days HH:MM:SS"
            # field in col 4.
            tau = _parse_lead_time(cols[4])

        try:
            lat = round(float(cols[lat_idx]), 2)
            lon = round(float(cols[lon_idx]), 2)
            pres = (round(float(cols[mslp_idx]), 1)
                    if cols[mslp_idx].strip() else None)
            wind = (round(float(cols[wind_idx]), 1)
                    if cols[wind_idx].strip() else None)
        except (ValueError, IndexError):
            continue

        point = {"tau": tau, "lat": lat, "lon": lon,
                 "wind": wind, "pres": pres}
        size = {}
        if len(cols) > rmw_idx:
            try:
                rmw = (float(cols[rmw_idx])
                       if cols[rmw_idx].strip() else None)
                if rmw is not None and rmw == rmw:  # not NaN
                    size["rmw_km"] = round(rmw, 1)
            except (ValueError, TypeError):
                pass
        for thresh, base in [(34, r34_base), (50, r50_base), (64, r64_base)]:
            quads = ["ne", "se", "sw", "nw"]
            vals = []
            for i, q in enumerate(quads):
                idx = base + i
                if idx >= len(cols):
                    continue
                try:
                    v = float(cols[idx])
                    if v == v:  # not NaN
                        size[f"r{thresh}_{q}_km"] = round(v, 1)
                        vals.append(v)
                except (ValueError, TypeError):
                    continue
            if vals:
                size[f"r{thresh}_mean_km"] = round(sum(vals) / len(vals), 1)
        if size:
            point.update(size)

        if track_id not in result:
            result[track_id] = {"members": {}, "ensemble_mean": None}
        member_key = str(sample_int)
        if member_key not in result[track_id]["members"]:
            result[track_id]["members"][member_key] = {"points": []}
        result[track_id]["members"][member_key]["points"].append(point)

    # Compute the ensemble mean per track: average lat/lon/wind/pres at
    # each tau across all samples we have. DeepMind doesn't publish an
    # ensemble_mean for the cyclogenesis CSV, so we derive it here.
    #
    # Two robustness fixes mirror _tca_mean_track (so the mean trace is
    # smooth rather than a non-physical sawtooth): a circular mean for
    # longitude (antimeridian-safe) and a per-tau member-count gate that
    # drops thin late-tau buckets where a 1-2 member "mean" can leap
    # thousands of km. Unlike the cluster path, per-track membership can
    # be genuinely small, so the floor is 1 (never wipes a small track);
    # the 10%-of-peak rule still trims lone outlier taus on big tracks.
    for track_id, storm in result.items():
        by_tau: dict = {}  # tau -> {lat, lon_sin, lon_cos, wind, pres, n}
        for mkey, mem in storm["members"].items():
            for p in mem["points"]:
                if p.get("lat") is None or p.get("lon") is None:
                    continue
                t = p["tau"]
                bucket = by_tau.setdefault(t, {
                    "lat_sum": 0.0, "lon_sin": 0.0, "lon_cos": 0.0,
                    "n": 0, "wind": [], "pres": []})
                bucket["lat_sum"] += p["lat"]
                lon_rad = p["lon"] * math.pi / 180.0
                bucket["lon_sin"] += math.sin(lon_rad)
                bucket["lon_cos"] += math.cos(lon_rad)
                bucket["n"] += 1
                if p.get("wind") is not None:
                    bucket["wind"].append(p["wind"])
                if p.get("pres") is not None:
                    bucket["pres"].append(p["pres"])
        mean_pts = []
        if by_tau:
            peak_n = max(b["n"] for b in by_tau.values())
            min_n = max(1, int(round(peak_n * 0.10)))
            for t in sorted(by_tau):
                b = by_tau[t]
                if b["n"] < min_n:
                    continue
                lon_mean = math.atan2(b["lon_sin"] / b["n"],
                                      b["lon_cos"] / b["n"]) * 180.0 / math.pi
                mean_pts.append({
                    "tau": t,
                    "lat": round(b["lat_sum"] / b["n"], 2),
                    "lon": round(lon_mean, 2),
                    "wind": round(sum(b["wind"]) / len(b["wind"]), 1)
                            if b["wind"] else None,
                    "pres": round(sum(b["pres"]) / len(b["pres"]), 1)
                            if b["pres"] else None,
                })
        storm["ensemble_mean"] = {"points": mean_pts}

    _weatherlab_genesis_cache[cache_key] = {"data": result, "ts": time.time()}
    # Anchor the next-cycle ETA on the observed publish ("publish + 6 h") —
    # but only when this process saw the 404 → 200 transition (see
    # _genesis_cycle_first_seen); a re-fetch after eviction or a restart
    # records nothing. Keyed by (date, hour) only — variant-agnostic, so
    # whichever variant is first OBSERVED landing anchors the cycle's
    # publish clock (the ETA is a soft display).
    _genesis_note_published(date_str, hour_str, variant_n)
    # Cap the cache at 4 PARSED cycles. Miss-sentinel entries are tiny
    # strings, so we exclude them from the cap — otherwise a flurry of
    # not-yet-published probes could evict a fresh ~10 MB parse and
    # force a re-fetch on the next request. Each variant's newest cycle
    # is protected from eviction.
    _weatherlab_cache_cap(_weatherlab_genesis_cache, 4)
    print(f"[WeatherLab Genesis] Parsed {len(result)} tracks from "
          f"{date_str} {hour_str}z [{variant_n}]")
    return result


# ---------------------------------------------------------------------------
# Background warm-up for the WeatherLab genesis cache
#
# Without this, /weatherlab-genesis pays a cold synchronous cost on the first
# request after a new Cloud Run instance spins up: resolve the latest cycle,
# download a multi-MB CSV (up to 30 s), then parse ~10 MB. On an incognito tab
# (no localStorage / browser HTTP cache to fall back on) the global genesis
# layer can appear to never load while that runs — and can exceed the request
# timeout entirely. Mirror the active-storms pattern: a daemon thread keeps
# `_weatherlab_genesis_cache` warm so the endpoint always serves from memory,
# and /warmup primes a freshly-spun instance.
# ---------------------------------------------------------------------------

_GENESIS_WARM_INTERVAL = 900  # 15 min — catches a new 6-hourly cycle promptly
_genesis_warm_stop = threading.Event()


def refresh_genesis_cache() -> dict:
    """Resolve + parse the latest genesis cycle into the in-memory cache,
    and pre-compute the default-param TC-ATLAS cluster index.

    Cheap when both are already cached (dict lookups); only pays the CSV
    download+parse when a newer cycle has published, and the clustering
    only when that fresh cycle hasn't been clustered yet. Used by the
    background warmer and /warmup.

    Warming the clusters matters because /weatherlab-genesis-clusters is
    what produces the *exact* uncapped formation probabilities. With it
    warm, the frontend's parallel cluster fetch is an instant ~50 KB hit
    and the real probabilities paint without waiting on server compute.
    The params here mirror the endpoint defaults (and the frontend reset
    values) so the steady-state request is the same cache key.
    """
    out = {}
    for variant in _GENESIS_VARIANT_ORDER:
        used_date, used_hour, data = _resolve_latest_genesis_cycle(
            require_data=True, variant=variant)
        init_time = (used_date.replace("-", "") + used_hour) if used_date else None
        n_clusters = None
        if data:
            try:
                c_init, c_params, clusters, c_dh = _tca_get_or_compute_clusters(
                    3.0, 8, 1000.0, 60.0, 25, 500.0, variant=variant)
                n_clusters = len(clusters) if clusters else 0
                # Warm the wave-family memo too — the family pass runs at
                # serve time, so without this the first index request of a
                # fresh cycle pays the pairwise affinity/R computation.
                if clusters and c_dh:
                    ens = (_genesis_variant_clusters_size(
                               variant, c_dh[0], c_dh[1])
                           or _genesis_variant_nominal(variant))
                    _tca_get_families(c_init, c_params, clusters, ens,
                                      variant=variant)
            except Exception:
                traceback.print_exc()
        out[variant] = {
            "init_time": init_time,
            "n_tracks": len(data) if data else 0,
            "n_clusters": n_clusters,
        }
    # Back-compat top-level fields mirror the 'large' (default) variant.
    out.update(out["large"])
    return out


def _background_genesis_warm():
    """Daemon thread: keep the genesis cache warm so /weatherlab-genesis never
    pays the cold CSV fetch on the request path."""
    # Let startup settle (active-storms uses a 10 s delay; stagger after it).
    _genesis_warm_stop.wait(12)
    while not _genesis_warm_stop.is_set():
        try:
            info = refresh_genesis_cache()
            print(f"[IR Monitor] Genesis warm refresh: {info}")
        except Exception:
            traceback.print_exc()
        _genesis_warm_stop.wait(_GENESIS_WARM_INTERVAL)


def start_genesis_warmup():
    """Start the background genesis warm thread. Called once at app startup."""
    t = threading.Thread(target=_background_genesis_warm, daemon=True,
                         name="genesis-warm")
    t.start()
    print("[IR Monitor] Background genesis warm thread started "
          f"(interval={_GENESIS_WARM_INTERVAL}s)")


def _genesis_r2_key(date_str: str, hour_str: str, variant_n: str, cap: int) -> str:
    """Content-addressed R2 key for a genesis payload. The (cycle, variant,
    member-cap) triple is immutable once published, so the mirrored JSON can be
    302'd to cdn.tcatlas.org (off Cloud Run egress). `cap=0` ⇒ uncapped."""
    it = date_str.replace("-", "") + hour_str
    return f"genesis/{variant_n}/{it}_m{int(cap)}.json"


# Allowed per-track thinning levels for /weatherlab-genesis. Each distinct
# value is its own R2 object and full render, so arbitrary values snap here.
_GENESIS_MAX_MEMBERS_STEPS = (25, 50, 100, 250, 500, 1000)


@router.get("/weatherlab-genesis")
def get_weatherlab_genesis(max_members: int = Query(100, ge=1, le=1000),
                           init_time: str = None,
                           variant: str = _GENESIS_VARIANT_DEFAULT):
    """FNV3 cyclogenesis: all TC predictions (including pre-genesis
    disturbances) for the latest available init.

    `max_members` (default 100) thins the per-track ensemble before
    return — full payload is ~10 MB for ~30 tracks × 1000 samples and
    rendering 30k polylines tanks Leaflet performance. The ensemble
    mean is always returned in full.

    `init_time` (YYYYMMDDHH) pins the response to a specific past cycle
    so the frontend can step through recent runs (run-to-run trend). When
    omitted, the latest published cycle is resolved as before.

    `variant`: 'large' (1000-member FNV3_LARGE_ENSEMBLE, default) or
    'small' (50-member FNV3 — publishes earlier, useful when the large
    cycle is delayed). `ensemble_size` in the response is the OBSERVED
    member count so the frontend scales formation probability correctly.
    """
    now = _dt.now(timezone.utc)
    variant_n = _genesis_variant_norm(variant)
    cap = min(_GENESIS_MAX_MEMBERS_STEPS,
              key=lambda v: abs(v - int(max_members)))

    # R2 fast path. A published (cycle, variant, cap) payload is immutable in
    # its tracks; the only wall-clock fields are `cycle_age_hours` (the frontend
    # recomputes this live from the immutable `init_time`) and the
    # `fetched_at` + `next_cycle_eta_hours` pair (their SUM is an absolute
    # publish instant, so freezing both keeps the next-cycle countdown correct;
    # the ETA is either an observed 404 → 200 anchor or the init_time-only
    # model, never a first-fetch-after-restart guess — see
    # _genesis_cycle_first_seen). So the whole JSON can be mirrored to R2 + 302'd off Cloud Run egress
    # (~16% of it). The no-store 302 + content-addressed key means a NEW cycle
    # (new init_time → new key/URL) is always picked up despite the object's
    # immutable Cache-Control. Reuses global_archive_api's R2 helpers (lazy
    # import — already loaded by request time).
    from global_archive_api import (
        _r2_frame_exists, _r2_mirror_frame_async, _public_frame_url,
    )

    def _genesis_302(date_str, hour_str):
        key = _genesis_r2_key(date_str, hour_str, variant_n, cap)
        try:
            if _r2_frame_exists(key):
                return RedirectResponse(
                    _public_frame_url(key), status_code=302,
                    headers={"Cache-Control": "no-store"})
        except Exception:
            pass
        return None

    if init_time:
        req_date, req_hour = _genesis_init_to_cycle(init_time)
        if req_date is None:
            raise HTTPException(
                status_code=400,
                detail="init_time must be a recent YYYYMMDDHH cycle "
                       "(HH = 00/06/12/18)")
        # Pinned past cycle: 302 before touching the multi-MB CSV at all.
        hit = _genesis_302(req_date, req_hour)
        if hit is not None:
            return hit
        data = _fetch_weatherlab_genesis_csv(req_date, req_hour, variant_n)
        used_date, used_hour = req_date, req_hour
    else:
        used_date, used_hour, data = _resolve_latest_genesis_cycle(
            require_data=True, variant=variant_n)
        # Latest: the resolve already fetched the CSV, so 302 here only skips
        # the thinning loop + serialize + egress when the mirror exists.
        if data is not None:
            hit = _genesis_302(used_date, used_hour)
            if hit is not None:
                return hit

    if data is None:
        return JSONResponse(
            content={
                "model": _genesis_variant_label(variant_n),
                "variant": variant_n,
                "ensemble_size": None,
                "init_time": init_time if init_time else None,
                "tracks": [],
                "n_tracks": 0,
                "cycle_age_hours": None,
                "next_cycle_eta_hours": None,
            },
            # Short cache when we have nothing — the next cycle might be
            # 5 min away from publication.
            headers={"Cache-Control": "public, max-age=120"},
        )

    ensemble_size = _genesis_data_ensemble_size(data)
    init_time = used_date.replace("-", "") + used_hour
    cycle_dt = _genesis_cycle_dt(used_date, used_hour)
    cycle_age_h = (now - cycle_dt).total_seconds() / 3600.0
    next_eta_h = _genesis_next_cycle_eta_h(now=now, init_time=init_time)
    tracks = []
    for track_id, storm in data.items():
        members = storm["members"]
        total = len(members)
        if cap and total > cap:
            keys = sorted(members.keys(), key=lambda k: int(k))
            stride = max(1, total // cap)
            kept_keys = keys[::stride][:cap]
            members = {k: members[k] for k in kept_keys}
        tracks.append({
            "track_id": track_id,
            "members": members,
            "ensemble_mean": storm["ensemble_mean"],
            "n_members": len(members),
            "n_members_total": total,
        })

    # Adaptive HTTP cache: if the next cycle is expected within ~30 min,
    # shrink max-age so the frontend doesn't sit on the previous cycle
    # past its useful life. Otherwise the default 15 min is plenty.
    if next_eta_h is not None and next_eta_h < 0.5:
        cache_max_age = 60        # next cycle imminent — re-check often
    elif next_eta_h is not None and next_eta_h < 1.5:
        cache_max_age = 300       # within an hour-ish
    else:
        cache_max_age = 900       # comfortable lull mid-cycle

    content = {
        "model": _genesis_variant_label(variant_n),
        "variant": variant_n,
        "ensemble_size": ensemble_size,
        "init_time": init_time,
        "tracks": tracks,
        "n_tracks": len(tracks),
        "thinned_to": cap if cap else None,
        "cycle_age_hours": round(cycle_age_h, 2),
        "next_cycle_eta_hours": round(next_eta_h, 2) if next_eta_h is not None else None,
        "fetched_at": now.isoformat(),
    }
    # Write-through: mirror this immutable (cycle, variant, cap) payload to R2 so
    # the next request 302s to cdn.tcatlas.org instead of streaming through
    # Cloud Run. Fire-and-forget; never blocks this first (cache-miss) response.
    try:
        _r2_mirror_frame_async(
            _genesis_r2_key(used_date, used_hour, variant_n, cap), content)
    except Exception:
        pass
    return JSONResponse(
        content=content,
        headers={"Cache-Control": f"public, max-age={cache_max_age}"},
    )


def _genesis_cycle_brief(date_str: str, hour_str: str, variant: str) -> tuple:
    """Cheap availability + best-effort track-count probe for one
    (cycle, variant), for the cycle picker — WITHOUT downloading the
    multi-MB CSV. Returns (available: bool, n_tracks: int | None):

      - If the parsed CSV is already cached (e.g. the latest cycle the
        main endpoint just served), derive both for free.
      - A fresh known-missing cache entry → (False, None).
      - Otherwise issue an HTTP HEAD: the server returns 200 for a
        published file and 404 before publication — a sub-second probe
        vs a multi-MB GET+parse. n_tracks is None (no body fetched); the
        frontend renders the cycle without a count, which it handles.
      - On an ambiguous HEAD (non-200/404, or a transient error surviving
        the session's retries) fall back to the authoritative GET+parse so
        a flaky probe never drops a real cycle from the picker.
    """
    variant_n = _genesis_variant_norm(variant)
    cache_key = (date_str, hour_str, variant_n)
    hit = _weatherlab_cache_lookup(
        _weatherlab_genesis_cache, cache_key,
        _WEATHERLAB_GENESIS_CACHE_TTL, _WEATHERLAB_GENESIS_MISS_TTL)
    if isinstance(hit, dict):
        return True, len(hit)
    if hit is None:
        return False, None     # fresh known-missing — no probe needed

    base_url, file_prefix = _genesis_variant_source(variant_n)
    date_fmt = date_str.replace("-", "_")
    url = (f"{base_url}/ensemble/cyclogenesis/csv/"
           f"{file_prefix}_{date_fmt}T{hour_str}_00_cyclogenesis.csv")
    try:
        r = _weatherlab_http().head(url, timeout=10, allow_redirects=True)
    except Exception:
        d = _fetch_weatherlab_genesis_csv(date_str, hour_str, variant_n)
        return (d is not None), (len(d) if d is not None else None)
    if r.status_code == 200:
        _genesis_note_published(date_str, hour_str, variant_n)
        return True, None
    if r.status_code == 404:
        _genesis_note_unpublished(date_str, hour_str, variant_n)
        return False, None
    # Unexpected status — be authoritative rather than guess.
    d = _fetch_weatherlab_genesis_csv(date_str, hour_str, variant_n)
    return (d is not None), (len(d) if d is not None else None)


def _compute_genesis_cycles(now=None, limit: int = _GENESIS_CYCLES_MAX) -> list:
    """Build the freshest-first list of published cycles with per-variant
    availability + best-effort track counts, using concurrent HEAD probes
    (see `_genesis_cycle_brief`) rather than full CSV downloads. Cheap
    enough (~1 s cold, no multi-MB I/O) to run lazily on the request path;
    callers should still go through `_get_genesis_cycles_cached` so bursts
    and multiple clients share one scan.

    Stored entries omit `age_hours` because the summary is cached: age is a
    function of wall-clock and is recomputed fresh at serve time.
    """
    if now is None:
        now = _dt.now(timezone.utc)
    candidates = _genesis_candidates(now=now)
    tasks = [(d, h, v) for (d, h) in candidates for v in _GENESIS_VARIANT_ORDER]
    briefs = {}
    if tasks:
        from concurrent.futures import ThreadPoolExecutor
        with ThreadPoolExecutor(max_workers=min(16, len(tasks))) as pool:
            futs = {pool.submit(_genesis_cycle_brief, d, h, v): (d, h, v)
                    for (d, h, v) in tasks}
            for f, key in futs.items():
                try:
                    briefs[key] = f.result()
                except Exception:
                    # A probe that blew past its fallback shouldn't list the
                    # cycle as available on a guess — treat as missing.
                    briefs[key] = (False, None)
    cycles = []
    for date_str, hour_str in candidates:
        per_variant = {}
        for variant in _GENESIS_VARIANT_ORDER:
            avail, n = briefs.get((date_str, hour_str, variant), (False, None))
            per_variant[variant] = {"available": bool(avail), "n_tracks": n}
        avail_order = [v for v in _GENESIS_VARIANT_ORDER
                       if per_variant[v]["available"]]
        if not avail_order:
            continue   # no variant published for this cycle yet
        cycles.append({
            "init_time": date_str.replace("-", "") + hour_str,
            # Back-compat scalar = the first available variant's count in
            # preference order (large, then small, then wnv3).
            "n_tracks": per_variant[avail_order[0]]["n_tracks"],
            "variants": per_variant,
        })
        if len(cycles) >= limit:
            break
    return cycles


def _get_genesis_cycles_cached(now=None, force: bool = False) -> list:
    """Cached accessor for the cycle summary. Returns the warm list when it's
    younger than the TTL; otherwise recomputes once and caches it. `force`
    (used by the warmer) always recomputes and refreshes the cache."""
    nowt = time.time()
    cache = _genesis_cycles_summary_cache
    if (not force and cache["cycles"] is not None
            and (nowt - cache["ts"]) < _GENESIS_CYCLES_SUMMARY_TTL):
        return cache["cycles"]
    cycles = _compute_genesis_cycles(now=now)
    cache["cycles"] = cycles
    cache["ts"] = nowt
    return cycles


@router.get("/weatherlab-genesis-cycles")
def get_weatherlab_genesis_cycles(count: int = 5):
    """List the most recent published genesis cycles (freshest first) so
    the frontend can offer a cycle picker AND default to the freshest
    cycle/variant available.

    Each entry reports per-variant availability:
        { init_time (YYYYMMDDHH), age_hours,
          n_tracks,                       # back-compat: the 'large' count
          variants: { large: {available, n_tracks},
                      small: {available, n_tracks} } }
    A cycle is listed if EITHER variant is published. The small (50-member)
    variant typically lands earlier, so the freshest listed cycle may only
    have `small` available — that's exactly the gap this feature fills.

    Served from the warm summary cache (the background warmer keeps it
    fresh), so steady state is an instant dict read rather than 8 CSV
    parses. `age_hours` is recomputed live so a cached list never reports
    a stale age.

    Hyphenated path (not `/weatherlab-genesis/cycles`) so it doesn't get
    swallowed by the `/weatherlab-genesis/{track_id}` route.
    """
    now = _dt.now(timezone.utc)
    count = max(1, min(int(count or 5), _GENESIS_CYCLES_MAX))
    base = _get_genesis_cycles_cached(now=now)
    cycles = []
    for c in base[:count]:
        d_str, h_str = _genesis_init_to_cycle(c["init_time"])
        cycle_dt = _genesis_cycle_dt(d_str, h_str)
        cycles.append({
            "init_time": c["init_time"],
            "age_hours": round((now - cycle_dt).total_seconds() / 3600.0, 2),
            "n_tracks": c["n_tracks"],
            "variants": c["variants"],
        })
    return JSONResponse(
        content={"cycles": cycles, "n": len(cycles)},
        headers={"Cache-Control": "public, max-age=300"},
    )


def _genesis_cluster_intensity_change(cluster):
    """ΔV (12h & 24h) intensity-change distribution across a genesis cluster's
    member tracks, in the same shape the storm-card RI histogram consumes from
    the 1K ensemble (`intensity_change_{12,24}h = {tau_str: {"dv": [...]}}`).

    Lets the RT-monitor genesis popup show a rapid-intensification histogram for
    a disturbance that has no ATCF id (so no `/weatherlab-ensemble`), reusing the
    cluster members already loaded for the run-to-run trend. Returns None when
    the cluster carries too few wind points to form a distribution.
    """
    members = (cluster or {}).get("members") or {}
    if not members:
        return None
    # Per-member {tau: wind} map + the union of taus across members.
    per_member = {}
    all_taus = set()
    for mkey, mem in members.items():
        wmap = {}
        for p in (mem.get("points") or []):
            tau = p.get("tau")
            if tau is None:
                continue
            wmap[tau] = p.get("wind")
            all_taus.add(tau)
        if wmap:
            per_member[mkey] = wmap
    if not per_member or not all_taus:
        return None
    sorted_taus = sorted(all_taus)
    mkeys = sorted(per_member.keys())

    def _changes(window_h):
        out = {}
        for tau in sorted_taus:
            prev = tau - window_h
            if prev not in all_taus:
                continue
            dv = []
            for mk in mkeys:
                wm = per_member[mk]
                curr_w = wm.get(tau)
                prev_w = wm.get(prev)
                if curr_w is not None and prev_w is not None:
                    dv.append(round(curr_w - prev_w, 1))
                else:
                    dv.append(None)
            out[str(int(tau))] = {"dv": dv}
        return out

    return {
        "lead_times_h": sorted_taus,
        "n_members": len(per_member),
        "intensity_change_12h": _changes(12),
        "intensity_change_24h": _changes(24),
    }


def _genesis_cluster_peak_structure(cluster):
    """Median storm-structure metrics at peak intensity across a cluster's
    members. For each member that reaches TC strength (>=34 kt), take the
    structure at its lifetime-max-wind point; return the cross-member median
    of RMW + mean R34/R50/R64 (km, frontend converts to nm). Powers the
    run-to-run structure trend. Returns None if too few members qualify."""
    members = (cluster or {}).get("members") or {}
    if not members:
        return None
    cols = {"rmw_km": [], "r34_mean_km": [], "r50_mean_km": [], "r64_mean_km": []}
    n = 0
    for _mkey, mem in members.items():
        pts = mem.get("points") or []
        best_pt = None
        for p in pts:
            w = p.get("wind")
            if w is None or w < 34:
                continue
            if best_pt is None or w > best_pt.get("wind", -1):
                best_pt = p
        if best_pt is None:
            continue
        got = False
        for k in cols:
            v = best_pt.get(k)
            if v is not None:
                cols[k].append(v)
                got = True
        if got:
            n += 1
    if n < 3:
        return None

    def _median(vals):
        if not vals:
            return None
        s = sorted(vals)
        m = len(s)
        return s[m // 2] if m % 2 else round((s[m // 2 - 1] + s[m // 2]) / 2.0, 1)

    return {
        "n": n,
        "peak_rmw_km": _median(cols["rmw_km"]),
        "peak_r34_km": _median(cols["r34_mean_km"]),
        "peak_r50_km": _median(cols["r50_mean_km"]),
        "peak_r64_km": _median(cols["r64_mean_km"]),
    }


def _genesis_cluster_spread(cluster, ensemble_size=None):
    """Per-cycle ensemble-spread bundle for the run-to-run Trends panels:
      - median_lmi: median of members' lifetime-max Vmax (kt) — a more
        representative "how strong" than the mean-track peak.
      - wind_pcts: per-tau p25/p50/p75 of member Vmax (intensity IQR band).
      - ellipses: on a 12-hourly tau grid, the member-position mean + covariance
        (lon/lat degrees: sxx/syy/sxy) so the frontend can draw a spread
        ellipse. (The full view uses 120/240; the 0–120 h view uses 72/120.)
      - win120: 0–120 h-window metrics for the short-term Trends view —
        {formation_prob, median_lmi} computed over tau ≤ 120 h.
    Returns None if too few members.
    """
    members = (cluster or {}).get("members") or {}
    if not members:
        return None
    lmis = []
    lmis_120 = []              # per-member max wind within 0–120 h (if forms by 120)
    n_form_120 = 0            # members reaching ≥34 kt by 120 h
    by_tau_wind = {}            # tau -> [wind]
    # 12-hourly tau grid (was just 72/120/240) so the frontend can pick the
    # ellipse whose VALID TIME matches the current run's +72/+120/+240 h when
    # overlaying prior cycles — a 24 h-older run's comparable ellipse is its
    # +144 h, not its +120 h. ~90 B/ellipse, so the denser grid is ~2 KB/cycle.
    pos_at = {t: [] for t in range(12, 253, 12)}  # tau -> [(lat, lon)]
    for mem in members.values():
        peak = None
        peak_120 = None
        for p in (mem.get("points") or []):
            w = p.get("wind")
            t = p.get("tau")
            if w is not None:
                peak = w if peak is None else max(peak, w)
                if t is not None:
                    by_tau_wind.setdefault(t, []).append(w)
                    if t <= 120:
                        peak_120 = w if peak_120 is None else max(peak_120, w)
            la, lo = p.get("lat"), p.get("lon")
            if t in pos_at and la is not None and lo is not None:
                pos_at[t].append((la, lo))
        if peak is not None:
            lmis.append(peak)
        if peak_120 is not None and peak_120 >= 34:
            n_form_120 += 1
            lmis_120.append(peak_120)
    if len(lmis) < 3:
        return None

    def _pct(arr, q):
        s = sorted(arr)
        return round(s[min(len(s) - 1, max(0, int(q * (len(s) - 1))))], 1)

    def _median(arr):
        s = sorted(arr)
        m = len(s)
        return round(s[m // 2] if m % 2 else (s[m // 2 - 1] + s[m // 2]) / 2.0, 1)

    wind_pcts = []
    for t in sorted(by_tau_wind.keys()):
        ws = by_tau_wind[t]
        if len(ws) >= 3:
            wind_pcts.append({"tau": t, "p25": _pct(ws, 0.25),
                              "p50": _pct(ws, 0.50), "p75": _pct(ws, 0.75)})

    ellipses = []
    for t in sorted(pos_at):
        pos = pos_at.get(t) or []
        n = len(pos)
        if n < 5:
            continue
        # Antimeridian-safe moments (same idea as _tca_mean_track): take a
        # circular mean of the member longitudes, then unwrap each member to
        # within ±180° of it before computing the covariance. Raw-degree
        # moments put a cluster straddling ±180° at ~0°E with a lon variance
        # of O(180²), which the frontend draws as a globe-spanning ring.
        _lref = math.degrees(math.atan2(
            sum(math.sin(math.radians(p[1])) for p in pos) / n,
            sum(math.cos(math.radians(p[1])) for p in pos) / n))
        lons_u = [_lref + (((p[1] - _lref) + 180.0) % 360.0) - 180.0 for p in pos]
        mlat = sum(p[0] for p in pos) / n
        mlon = sum(lons_u) / n
        sxx = sum((lo - mlon) ** 2 for lo in lons_u) / n   # lon variance (deg²)
        syy = sum((p[0] - mlat) ** 2 for p in pos) / n     # lat variance (deg²)
        sxy = sum((lo - mlon) * (p[0] - mlat)
                  for lo, p in zip(lons_u, pos)) / n
        mlon = ((mlon + 180.0) % 360.0) - 180.0            # back to [-180, 180)
        ellipses.append({"tau": t, "lat": round(mlat, 2), "lon": round(mlon, 2),
                         "sxx": round(sxx, 4), "syy": round(syy, 4),
                         "sxy": round(sxy, 4), "n": n})

    win120 = None
    if ensemble_size and ensemble_size > 0:
        win120 = {
            "formation_prob": round(n_form_120 / ensemble_size, 4),
            "median_lmi": _median(lmis_120) if len(lmis_120) >= 3 else None,
            "n_form": n_form_120,
        }

    return {"median_lmi": _median(lmis), "wind_pcts": wind_pcts,
            "ellipses": ellipses, "win120": win120}


@router.get("/weatherlab-genesis-trend")
def get_weatherlab_genesis_trend(
    lat: float,
    lon: float,
    count: int = 5,
    match_radius_km: float = Query(800.0, ge=50.0, le=3000.0),
    grid_deg: float = Query(3.0, ge=1.0, le=6.0),
    peak_min_members: int = Query(8, ge=2, le=100),
    assign_radius_km: float = Query(1000.0, ge=100.0, le=1500.0),
    time_window_h: float = Query(60.0, ge=6.0, le=168.0),
    cluster_min_members: int = Query(25, ge=10, le=200),
    same_system_km: float = Query(500.0, ge=0.0, le=1500.0),
    variant: str = _GENESIS_VARIANT_DEFAULT,
    anchor_init: str = None,
    anchor_tau: float = None,
):
    """Run-to-run trend for ONE disturbance: for each of the last `count`
    published cycles, find the TC-ATLAS cluster whose density-peak genesis
    location is nearest the anchor (lat, lon) within `match_radius_km`, and
    return its formation probability + predicted peak Vmax. Lets the detail
    modal draw a sparkline of how the forecast for this system has trended.

    The anchor is the clicked disturbance's `peak_lat`/`peak_lon` (the
    genesis-density cell), which is the most run-to-run-stable handle on a
    physical system — D-numbers are re-ranked every cycle, so they can't be
    used to follow a disturbance across runs.

    Each entry (freshest first):
      `{init_time, age_hours, matched, dist_km, formation_prob, peak_wind,
        peak_tau, display_short, mean_track}`. `mean_track` is the matched
    cluster's slim mean polyline ([{tau,lat,lon,wind}]) for the Trends-tab
    track + intensity overlays. Unmatched cycles still appear with null
    metrics so a gap reads as 'this run didn't forecast this system'.

    `anchor_init` (YYYYMMDDHH of the run the user clicked in) + `anchor_tau`
    (the cluster's peak_mean_tau) pin the anchor in TIME as well as space.
    Distance alone mis-pairs systems: a +270 h NW-Caribbean cluster in one
    run was "matched" to a +50 h Gulf invest (92L) 670 km away in the next
    run that had no long-range Caribbean cluster at all (2026-10-06 report).
    With the anchor time known, a candidate must also
      - have its genesis VALID time (cycle init + peak_mean_tau) within
        max(72 h, 0.5 × anchor_tau) of the anchor's, and
      - not be a better match for a DIFFERENT cluster in the anchor's own
        run (mutual-best: the next run's 92L belongs to the clicked run's
        92L cluster, not to a long-range neighbour).
    Without them (older frontend) the match falls back to distance only.

    Hyphenated path so it isn't swallowed by `/weatherlab-genesis/{track_id}`.
    """
    now = _dt.now(timezone.utc)
    variant_n = _genesis_variant_norm(variant)
    count = max(1, min(int(count or 5), 8))

    # Anchor genesis valid time + timing tolerance (None → distance-only).
    a_date, a_hour = _genesis_init_to_cycle(anchor_init) if anchor_init else (None, None)
    anchor_valid = None
    if a_date is not None and anchor_tau is not None:
        try:
            anchor_valid = (_genesis_cycle_dt(a_date, a_hour)
                            + timedelta(hours=float(anchor_tau)))
        except Exception:
            anchor_valid = None

    def _tol_h(tau):
        # Long-range genesis timing drifts more run to run than short-range.
        return max(72.0, 0.5 * max(0.0, float(tau or 0.0)))

    def _valid_dt(cycle_dt, c):
        t = c.get("peak_mean_tau")
        if t is None:
            t = c.get("peak_tau")
        return None if t is None else cycle_dt + timedelta(hours=float(t))

    def _match_cost(alat, alon, avalid, atol, cycle_dt, c):
        """Normalised (distance, timing) cost of pairing an anchor with
        cluster `c`, or None if it fails either gate."""
        if c.get("peak_lat") is None or c.get("peak_lon") is None:
            return None, None, None
        d = _tca_haversine_km(alat, alon, c["peak_lat"], c["peak_lon"])
        if d > match_radius_km:
            return None, d, None
        if avalid is None:
            return d / match_radius_km, d, None
        cv = _valid_dt(cycle_dt, c)
        if cv is None:
            return None, d, None
        dt_h = abs((cv - avalid).total_seconds()) / 3600.0
        if dt_h > atol:
            return None, d, dt_h
        return d / match_radius_km + dt_h / atol, d, dt_h

    # The anchor run's own clusters, for the mutual-best check. Each gets its
    # own valid time + tolerance so a candidate is scored against every
    # system the user could have clicked in that run.
    anchor_peers = None
    if anchor_valid is not None:
        try:
            ac = _tca_clusters_for_cycle(
                a_date, a_hour, grid_deg, peak_min_members,
                assign_radius_km, time_window_h, cluster_min_members,
                same_system_km, variant=variant_n)
        except Exception:
            ac = None
        if ac:
            a_cdt = _genesis_cycle_dt(a_date, a_hour)
            anchor_peers = []
            for c in ac:
                if c.get("peak_lat") is None or c.get("peak_lon") is None:
                    continue
                cv = _valid_dt(a_cdt, c)
                if cv is None:
                    continue
                tau_c = c.get("peak_mean_tau")
                if tau_c is None:
                    tau_c = c.get("peak_tau")
                anchor_peers.append((c, c["peak_lat"], c["peak_lon"],
                                     cv, _tol_h(tau_c)))
    a_tol = _tol_h(anchor_tau)
    # The clicked cluster itself = the anchor run's best match for the anchor
    # (robust to the frontend's fallback anchor, which isn't a peak cell).
    anchor_self = None
    if anchor_peers:
        a_cdt = _genesis_cycle_dt(a_date, a_hour)
        _best = None
        for peer in anchor_peers:
            pcost, _, _ = _match_cost(lat, lon, anchor_valid, a_tol, a_cdt, peer[0])
            if pcost is not None and (_best is None or pcost < _best):
                _best = pcost
                anchor_self = peer[0]
        if anchor_self is None:
            anchor_peers = None   # can't tell which peer is "us" → skip mutual check

    trend = []
    n_with_data = 0
    ic_cluster = None      # freshest matched cluster — source for the RI histogram
    ic_init = None
    for date_str, hour_str in _genesis_candidates(now=now):
        clusters = _tca_clusters_for_cycle(
            date_str, hour_str, grid_deg, peak_min_members,
            assign_radius_km, time_window_h, cluster_min_members,
            same_system_km, variant=variant_n)
        if clusters is None:
            continue   # cycle not published — skip, keep looking
        n_with_data += 1
        cycle_dt = _genesis_cycle_dt(date_str, hour_str)
        best = None
        best_d = float("inf")
        best_cost = float("inf")
        best_dt = None
        nearest_d = None
        for c in clusters:
            cost, d, dt_h = _match_cost(lat, lon, anchor_valid, a_tol,
                                        cycle_dt, c)
            if d is not None and (nearest_d is None or d < nearest_d):
                nearest_d = d
            if cost is None:
                continue
            if anchor_peers:
                # Mutual-best: reject `c` if some OTHER cluster of the
                # anchor run claims it more cheaply — it is that system's
                # continuation, not this one's.
                stolen = False
                for (pc, plat, plon, pvalid, ptol) in anchor_peers:
                    if pc is anchor_self:
                        continue
                    pcost, _, _ = _match_cost(plat, plon, pvalid, ptol,
                                              cycle_dt, c)
                    if pcost is not None and pcost < cost:
                        stolen = True
                        break
                if stolen:
                    continue
            if cost < best_cost:
                best_cost = cost
                best_d = d
                best_dt = dt_h
                best = c
        matched = best is not None
        if best is None:
            best_d = nearest_d if nearest_d is not None else float("inf")
        if matched and ic_cluster is None:
            # Freshest cycle that resolves this system → source the RI
            # intensity-change distribution from its full member set.
            ic_cluster = best
            ic_init = date_str.replace("-", "") + hour_str
        # For matched cycles, attach the cluster's mean polyline so the
        # Trends tab can overlay run-to-run track + intensity. ensemble_mean
        # already carries {tau, lat, lon, wind} per point — slim to those
        # four fields so 4-8 cycles stay a small payload.
        mean_track = None
        if matched:
            pts = ((best.get("ensemble_mean") or {}).get("points")) or []
            mean_track = [
                {"tau": p.get("tau"), "lat": p.get("lat"),
                 "lon": p.get("lon"), "wind": p.get("wind")}
                for p in pts
            ]
        peak_structure = _genesis_cluster_peak_structure(best) if matched else None
        # Recover the cycle's ensemble size from fraction = n_members/size, so
        # the 0–120 h formation % shares the same denominator as formation_prob.
        _es = None
        if matched and best.get("fraction"):
            try:
                _es = round(best.get("n_members", 0) / best["fraction"])
            except Exception:
                _es = None
        spread = _genesis_cluster_spread(best, _es) if matched else None
        trend.append({
            "init_time": date_str.replace("-", "") + hour_str,
            "age_hours": round((now - cycle_dt).total_seconds() / 3600.0, 2),
            "matched": matched,
            "dist_km": round(best_d, 1) if best_d != float("inf") else None,
            "dt_hours": round(best_dt, 1) if best_dt is not None else None,
            "formation_prob": best["fraction"] if matched else None,
            "peak_wind": best["peak_wind"] if matched else None,
            "peak_tau": best["peak_tau"] if matched else None,
            "display_short": best["display_short"] if matched else None,
            "mean_track": mean_track,
            "peak_structure": peak_structure,
            "spread": spread,
        })
        if n_with_data >= count:
            break
    intensity_change = None
    if ic_cluster is not None:
        ic = _genesis_cluster_intensity_change(ic_cluster)
        if ic is not None:
            ic["init_time"] = ic_init
            intensity_change = ic
    return JSONResponse(
        content={
            "model": _genesis_variant_label(variant_n),
            "variant": variant_n,
            "anchor": {"lat": lat, "lon": lon},
            "match_radius_km": match_radius_km,
            "anchor_init": anchor_init if anchor_valid is not None else None,
            "anchor_tau": anchor_tau if anchor_valid is not None else None,
            "trend": trend,
            "n": len(trend),
            "intensity_change": intensity_change,
        },
        headers={"Cache-Control": "public, max-age=300"},
    )


@router.get("/weatherlab-genesis-near")
def get_weatherlab_genesis_near(lat: float, lon: float,
                                radius_km: float = 500.0,
                                variant: str = _GENESIS_VARIANT_DEFAULT,
                                init_time: str = None):
    """Secondary point-search of the FNV3 cyclogenesis ensemble.

    Scans EVERY ensemble member's predicted track and keeps those that pass
    within `radius_km` of (lat, lon). This surfaces a DeepMind view for an
    invest / disturbance that does NOT sit under a recognized density-peak
    cluster (the named `/weatherlab-genesis` tracks) — e.g. a weak invest
    that only a handful of members develop.

    Each member key is the ensemble-realization (sample) index, shared
    across tracks, so the count of UNIQUE matching members ÷ ensemble size
    is a real LOCALIZED formation/passage probability — not double-counted.

    Returns a payload shaped like `/weatherlab-genesis/{track_id}` (members
    keyed `<track>:<member>` + a derived ensemble_mean) so the existing
    1000-member detail modal can render it directly. Reuses the per-init
    genesis cache, so it's one in-memory scan over already-parsed data.

    Hyphenated path so it isn't swallowed by `/weatherlab-genesis/{track_id}`.
    """
    now = _dt.now(timezone.utc)
    variant_n = _genesis_variant_norm(variant)
    radius_km = max(50.0, min(2000.0, float(radius_km)))

    if init_time:
        req_date, req_hour = _genesis_init_to_cycle(init_time)
        if req_date is None:
            raise HTTPException(
                status_code=400,
                detail="init_time must be a recent YYYYMMDDHH cycle "
                       "(HH = 00/06/12/18)")
        data = _fetch_weatherlab_genesis_csv(req_date, req_hour, variant_n)
        used_date, used_hour = req_date, req_hour
    else:
        used_date, used_hour, data = _resolve_latest_genesis_cycle(
            require_data=True, variant=variant_n)

    if not data:
        return JSONResponse(
            content={
                "model": _genesis_variant_label(variant_n),
                "variant": variant_n,
                "ensemble_size": None,
                "init_time": init_time if init_time else None,
                "query": {"lat": lat, "lon": lon, "radius_km": radius_km},
                "members": {}, "ensemble_mean": {"points": []},
                "n_members": 0, "n_members_near": 0, "local_prob": None,
                "contrib_track_ids": [],
            },
            headers={"Cache-Control": "public, max-age=120"},
        )

    # Cheap bounding-box prefilter (degrees) so we only run the haversine on
    # points plausibly inside the radius. cos(lat) guards the lon span; the
    # +1° pad keeps the box safely larger than the great-circle circle.
    dlat_max = radius_km / 111.0 + 1.0
    coslat = max(0.15, math.cos(math.radians(lat)))
    dlon_max = radius_km / (111.0 * coslat) + 1.0

    def _hav_km(la2, lo2):
        R = 6371.0
        p = math.pi / 180.0
        dlat = (la2 - lat) * p
        dlon = (lo2 - lon) * p
        if dlon > math.pi:
            dlon -= 2 * math.pi
        elif dlon < -math.pi:
            dlon += 2 * math.pi
        a = (math.sin(dlat / 2) ** 2
             + math.cos(lat * p) * math.cos(la2 * p) * math.sin(dlon / 2) ** 2)
        return 2 * R * math.asin(min(1.0, math.sqrt(a)))

    near_members = {}        # "<track>:<member>" -> {"points": [...]}
    unique_members = set()   # distinct ensemble-realization (sample) indices
    contrib = set()
    for track_id, storm in data.items():
        for mkey, mem in storm["members"].items():
            mind = None
            for pt in mem["points"]:
                plat, plon = pt["lat"], pt["lon"]
                if abs(plat - lat) > dlat_max:
                    continue
                dlon = abs(plon - lon)
                if dlon > 180.0:
                    dlon = 360.0 - dlon
                if dlon > dlon_max:
                    continue
                d = _hav_km(plat, plon)
                if mind is None or d < mind:
                    mind = d
            if mind is not None and mind <= radius_km:
                near_members["%s:%s" % (track_id, mkey)] = {"points": mem["points"]}
                unique_members.add(mkey)
                contrib.add(track_id)

    # Derive an ensemble mean over the matched members (avg lat/lon/wind/pres
    # per tau), mirroring _fetch_weatherlab_genesis_csv so the modal's mean
    # trace + intensity figures render identically to a real disturbance.
    by_tau: dict = {}
    for m in near_members.values():
        for pt in m["points"]:
            t = pt["tau"]
            b = by_tau.setdefault(t, {"lat": [], "lon": [], "wind": [], "pres": []})
            b["lat"].append(pt["lat"])
            b["lon"].append(pt["lon"])
            if pt.get("wind") is not None:
                b["wind"].append(pt["wind"])
            if pt.get("pres") is not None:
                b["pres"].append(pt["pres"])
    mean_pts = []
    for t in sorted(by_tau):
        b = by_tau[t]
        mean_pts.append({
            "tau": t,
            "lat": round(sum(b["lat"]) / len(b["lat"]), 2),
            "lon": round(sum(b["lon"]) / len(b["lon"]), 2),
            "wind": round(sum(b["wind"]) / len(b["wind"]), 1) if b["wind"] else None,
            "pres": round(sum(b["pres"]) / len(b["pres"]), 1) if b["pres"] else None,
        })

    ensemble_size = _genesis_data_ensemble_size(data)
    init_time_s = used_date.replace("-", "") + used_hour
    cycle_dt = _genesis_cycle_dt(used_date, used_hour)
    cycle_age_h = (now - cycle_dt).total_seconds() / 3600.0
    next_eta_h = _genesis_next_cycle_eta_h(now=now, init_time=init_time_s)
    n_unique = len(unique_members)
    local_prob = (n_unique / ensemble_size) if ensemble_size else None
    return JSONResponse(
        content={
            "model": _genesis_variant_label(variant_n),
            "variant": variant_n,
            "ensemble_size": ensemble_size,
            "init_time": init_time_s,
            "track_id": None,
            "query": {"lat": lat, "lon": lon, "radius_km": radius_km},
            "members": near_members,
            "ensemble_mean": {"points": mean_pts},
            "n_members": len(near_members),
            "n_members_near": n_unique,
            "local_prob": round(local_prob, 4) if local_prob is not None else None,
            "contrib_track_ids": sorted(contrib, key=lambda x: (len(str(x)), str(x))),
            "cycle_age_hours": round(cycle_age_h, 2),
            "next_cycle_eta_hours": round(next_eta_h, 2) if next_eta_h is not None else None,
        },
        headers={"Cache-Control": "public, max-age=600"},
    )


@router.get("/weatherlab-genesis/{track_id}")
def get_weatherlab_genesis_track(track_id: str, init_time: str = None,
                                 variant: str = _GENESIS_VARIANT_DEFAULT):
    """Per-track detail for a single FNV3 cyclogenesis feature. Returns ALL
    ensemble members for the track (vs the global
    endpoint which thins to 100 to keep the spaghetti layer from
    tanking Leaflet). Drives the click-through detail modal that
    renders the colleague's point-cloud + intensity-spread figures
    for pre-genesis disturbances.

    `init_time` (YYYYMMDDHH) pins the lookup to a specific past cycle so
    the detail modal matches the run the user has stepped back to on the
    global map. DM numeric track_ids get reused across cycles, so without
    this we'd silently return the *latest* cycle's track of the same id
    (clicking yesterday's D7 would open today's D7 in a different basin).
    When omitted, the freshest cycle containing the id is resolved.

    Reuses _fetch_weatherlab_genesis_csv's per-init cache so even a
    cold per-track lookup is one filter on the already-parsed dict.
    """
    track_id = track_id.strip()
    if not track_id:
        raise HTTPException(status_code=400, detail="track_id is required")

    now = _dt.now(timezone.utc)
    variant_n = _genesis_variant_norm(variant)
    data = None
    used_date = None
    used_hour = None
    if init_time:
        # Pinned to a specific cycle — look only there.
        req_date, req_hour = _genesis_init_to_cycle(init_time)
        if req_date is None:
            raise HTTPException(
                status_code=400,
                detail="init_time must be a recent YYYYMMDDHH cycle "
                       "(HH = 00/06/12/18)")
        d = _fetch_weatherlab_genesis_csv(req_date, req_hour, variant_n)
        if d and track_id in d:
            data = d
            used_date = req_date
            used_hour = req_hour
    else:
        # Walk the maturity-gated candidate list and stop at the first cycle
        # that contains the requested track_id. Cycles too young to be
        # published are skipped automatically.
        candidates = _genesis_candidates(now=now)
        absent_key = _wl_id_absent_key("genesis", track_id, variant_n,
                                       candidates)
        any_data = False
        for date_str, hour_str in ([] if _wl_id_absent_hit(absent_key)
                                   else candidates):
            d = _fetch_weatherlab_genesis_csv(date_str, hour_str, variant_n)
            any_data = any_data or (d is not None
                                    and (date_str, hour_str) == candidates[0])
            if d and track_id in d:
                data = d
                used_date = date_str
                used_hour = hour_str
                break
        if data is None and any_data:
            _wl_id_absent_mark(absent_key)

    if data is None or track_id not in data:
        raise HTTPException(
            status_code=404,
            detail=f"Genesis track {track_id} not found in any recent init",
        )

    storm = data[track_id]
    init_time = used_date.replace("-", "") + used_hour
    cycle_dt = _genesis_cycle_dt(used_date, used_hour)
    cycle_age_h = (now - cycle_dt).total_seconds() / 3600.0
    next_eta_h = _genesis_next_cycle_eta_h(now=now, init_time=init_time)
    members = storm["members"]
    return JSONResponse(
        content={
            "model": _genesis_variant_label(variant_n),
            "variant": variant_n,
            "ensemble_size": _genesis_data_ensemble_size(data),
            "init_time": init_time,
            "track_id": track_id,
            "n_members": len(members),
            "members": members,
            "ensemble_mean": storm["ensemble_mean"],
            "cycle_age_hours": round(cycle_age_h, 2),
            "next_cycle_eta_hours": round(next_eta_h, 2) if next_eta_h is not None else None,
        },
        headers={"Cache-Control": "public, max-age=900"},
    )


# ---------------------------------------------------------------------------
# TC-ATLAS Density-Peak Clustering (server-side, full uncapped data)
# ---------------------------------------------------------------------------
#
# Re-clusters the LARGE_ENSEMBLE cyclogenesis CSV using TC-ATLAS's density-
# peak algorithm — same logic as realtime_ir.js's _genesisTCAtlasDisturbances,
# but running on the ALREADY-CACHED full uncapped parse rather than forcing
# every client to download 8+ MB of per-track endpoints and recompute. One
# CPU pass per cycle benefits every user that lands on the page after.
#
# Cache strategy: keep ≤_TCA_CLUSTER_CACHE_MAX results, keyed by
# (init_time, tuner_params). The default-param result is what 99% of users
# hit, so a single entry per init_time covers steady state. The tuner
# sliders push other param combos through the same path with on-demand
# compute (small extra CPU per slider drag, no extra memory per user).

_TCA_CLUSTER_CACHE: dict = {}        # (init_time, params_tuple) -> (result, ts)
_TCA_CLUSTER_CACHE_MAX = 6           # cap memory ~ 6 cycles × ~6 MB = ~36 MB
_TCA_CLUSTER_TTL = 7200              # same TTL as the underlying CSV

# GCS tier between the in-memory cache and a recompute. Clustering a
# 1K-member cycle costs 6-20 s of CPU, but the result is deterministic
# for a given (cycle, variant, params) — so once ANY instance has
# computed it, every other instance (min=0 cold starts) and every
# post-TTL refresh loads the gzipped JSON from GCS in well under a
# second instead of recomputing. The object name is STABLE per
# (cycle, variant, params) so a pinned lookup can be served from GCS
# WITHOUT first downloading the DeepMind CSV (which is what made the
# detail modal take 30+ s on a cold instance). Self-heal for a CSV
# fetched mid-publication moved into the wrapper: n_tracks is stored
# in the blob, and any caller that DOES hold the parsed CSV (the index
# endpoint and the background warmer) recomputes + overwrites when the
# parse has grown.
_TCA_CLUSTER_GCS_PREFIX = "genesis-clusters/v2"

# Observed ensemble size per (variant, init_time), seeded by whichever
# path (CSV parse or GCS wrapper) learns it first, so the detail
# endpoint's probability divisor doesn't force a CSV fetch.
_TCA_ENS_SIZE_CACHE: dict = {}


def _tca_cluster_gcs_key(init_time, variant_n, params) -> str:
    p = "_".join(str(x) for x in params)
    return (f"{_TCA_CLUSTER_GCS_PREFIX}/{variant_n}/{init_time}/"
            f"{p}.json.gz")


def _tca_cluster_gcs_get(key: str):
    bucket = _get_rt_gcs_bucket()
    if bucket is None:
        return None
    try:
        raw = bucket.blob(key).download_as_bytes(timeout=10)
        return json.loads(gzip.decompress(raw))
    except Exception:
        return None


def _tca_cluster_gcs_put(key: str, wrapper: dict):
    bucket = _get_rt_gcs_bucket()
    if bucket is None:
        return

    def _upload():
        try:
            body = gzip.compress(
                json.dumps(wrapper, separators=(",", ":")).encode("utf-8"), 6)
            bucket.blob(key).upload_from_string(
                body, content_type="application/json", timeout=30)
        except Exception:
            pass

    threading.Thread(target=_upload, daemon=True).start()


def _tca_clusters_cached(init_time, variant_n, params, data=None,
                         lazy_fetch=None) -> list:
    """Memory → GCS → compute lookup for one cluster set.

    Shared by `_tca_get_or_compute_clusters` (latest cycle) and
    `_tca_clusters_for_cycle` (pinned cycle) so both populate the same
    two cache tiers. `params` is the rounded tuple that also forms the
    cache key, in `_tca_compute_clusters` argument order.

    `data` (the parsed CSV) may be None when the caller has a pinned
    init_time: the GCS tier is keyed without it, so a cold instance can
    answer a detail-modal click from one small GCS read instead of a
    multi-second DeepMind CSV download. `lazy_fetch` is only invoked on
    a full miss (no memory, no GCS)."""
    cache_key = (init_time, variant_n, params)
    cached = _TCA_CLUSTER_CACHE.get(cache_key)
    if cached and (time.time() - cached["ts"]) < _TCA_CLUSTER_TTL:
        return cached["clusters"]
    gcs_key = _tca_cluster_gcs_key(init_time, variant_n, params)
    wrapper = _tca_cluster_gcs_get(gcs_key)
    clusters = None
    if isinstance(wrapper, dict) and "clusters" in wrapper:
        # Trust the blob unless we hold a parse that has since grown
        # (mid-publication self-heal — only callers with the CSV in
        # hand can detect that).
        if data is None or wrapper.get("n_tracks") == len(data):
            clusters = wrapper["clusters"]
            ens = wrapper.get("ensemble_size")
            if ens:
                _TCA_ENS_SIZE_CACHE[(variant_n, init_time)] = ens
    if clusters is None:
        if data is None and lazy_fetch is not None:
            data = lazy_fetch()
        if data is None:
            return None
        # 6-tuple = classic params; merge-on appends (merge_km,
        # merge_overlap_h, algo_version) — only present when the merge
        # pass is on, so merge-off cache/GCS keys are unchanged. Only
        # [6]/[7] are read back; [8] is a cache-key discriminator.
        (grid_deg, peak_min_members, assign_radius_km,
         time_window_h, cluster_min_members, same_system_km) = params[:6]
        merge_km = params[6] if len(params) > 6 else 0.0
        merge_overlap_h = params[7] if len(params) > 7 else 48.0
        clusters = _tca_compute_clusters(
            data,
            grid_deg=grid_deg,
            peak_min_members=peak_min_members,
            assign_radius_km=assign_radius_km,
            time_window_h=time_window_h,
            cluster_min_members=cluster_min_members,
            same_system_km=same_system_km,
            merge_km=merge_km,
            merge_overlap_h=merge_overlap_h,
        )
        ens = _genesis_data_ensemble_size(data)
        if ens:
            _TCA_ENS_SIZE_CACHE[(variant_n, init_time)] = ens
        _tca_cluster_gcs_put(gcs_key, {
            "n_tracks": len(data),
            "ensemble_size": ens or None,
            "clusters": clusters,
        })
    _TCA_CLUSTER_CACHE[cache_key] = {"clusters": clusters, "ts": time.time()}
    if len(_TCA_CLUSTER_CACHE) > _TCA_CLUSTER_CACHE_MAX:
        oldest = sorted(_TCA_CLUSTER_CACHE.items(),
                        key=lambda kv: kv[1]["ts"])[0][0]
        _TCA_CLUSTER_CACHE.pop(oldest, None)
    return clusters


def _tca_haversine_km(la1, lo1, la2, lo2):
    R = 6371.0
    rad = math.pi / 180.0
    dl = (la2 - la1) * rad
    do = (lo2 - lo1) * rad
    a = (math.sin(dl / 2) ** 2
         + math.cos(la1 * rad) * math.cos(la2 * rad) * math.sin(do / 2) ** 2)
    return 2 * R * math.asin(math.sqrt(a))


def _tca_mean_track(member_point_arrays):
    """Pool member trajectories and compute the ensemble-mean lat/lon/
    wind/pres per tau bucket. Uses circular mean for longitude (so a
    cluster straddling the antimeridian doesn't average to the wrong
    side of the globe) and drops tau buckets supported by too few
    members — otherwise a 1-member mean at +312 h can jump thousands
    of km and create great-circle arcs across the map. Mirrors
    _genesisMeanTrack in the JS, with these two improvements."""
    by_tau: dict = {}
    for pts in member_point_arrays:
        if not pts:
            continue
        for p in pts:
            if p.get("lat") is None or p.get("lon") is None:
                continue
            t = p.get("tau")
            if t is None:
                continue
            bucket = by_tau.setdefault(t, {
                "lat_sum": 0.0,
                "lon_sin_sum": 0.0, "lon_cos_sum": 0.0,
                "n": 0,
                "wind_sum": 0.0, "wind_n": 0,
                "pres_sum": 0.0, "pres_n": 0,
            })
            bucket["lat_sum"] += p["lat"]
            # Circular mean accumulator for longitude — sin/cos of the
            # angle, averaged, then atan2 back to a degree. Robust to
            # the antimeridian (members at +179° and -179° average to
            # 180° instead of the wrong-side 0°).
            lon_rad = p["lon"] * math.pi / 180.0
            bucket["lon_sin_sum"] += math.sin(lon_rad)
            bucket["lon_cos_sum"] += math.cos(lon_rad)
            bucket["n"] += 1
            w = p.get("wind")
            if w is not None:
                bucket["wind_sum"] += w
                bucket["wind_n"] += 1
            pr = p.get("pres")
            if pr is not None:
                bucket["pres_sum"] += pr
                bucket["pres_n"] += 1
    if not by_tau:
        return []
    # Member-count gate: at very late taus only a handful of members
    # are still being tracked, and the resulting "mean" position can
    # leap thousands of km between consecutive taus. Threshold = 10%
    # of the peak member count (so a 996-member cluster requires
    # ~100 members per tau), with a floor of 5 for small clusters.
    peak_n = max(b["n"] for b in by_tau.values())
    min_n = max(5, int(round(peak_n * 0.10)))
    out = []
    for t in sorted(by_tau.keys()):
        b = by_tau[t]
        if b["n"] < min_n:
            continue
        lon_mean_rad = math.atan2(b["lon_sin_sum"] / b["n"],
                                   b["lon_cos_sum"] / b["n"])
        lon_mean = lon_mean_rad * 180.0 / math.pi
        out.append({
            "tau": t,
            "lat": round(b["lat_sum"] / b["n"], 2),
            "lon": round(lon_mean, 2),
            "wind": round(b["wind_sum"] / b["wind_n"], 1)
                    if b["wind_n"] else None,
            "pres": round(b["pres_sum"] / b["pres_n"], 1)
                    if b["pres_n"] else None,
            "n_members": b["n"],
        })
    return out


# ── Valid-time track-affinity merge pass ──────────────────────────
# The density-peak stage clusters members by their FIRST ≥34-kt point.
# For a moving pre-genesis disturbance, genesis longitude and genesis
# tau are strongly correlated (late developers form farther downstream),
# so one physical system with timing uncertainty shows up as an
# elongated ridge of genesis points that the 2D histogram carves into
# several adjacent "disturbances" with staggered mean taus. The merge
# pass detects fragments by the one signal genesis-space can't fake:
# at any shared tau (== valid time, since all members share one init),
# fragments of the same system sit in the same place — including the
# pre-genesis track segment — while genuinely distinct sequential
# systems are separated by their wave spacing (1500+ km) at EVERY
# shared tau.
_TCA_MERGE_CLOSE_FACTOR = 1.5   # "close at this tau" = within factor*merge_km
_TCA_MERGE_MIN_F = 0.7          # required weighted fraction of close taus
# Member-level confirmation gate: ratio of (cross-cluster member-pair
# separation) to (within-cluster member-pair separation) at shared valid
# times. Fragments of ONE system are different realizations of the same
# vortex, so cross ~ within (R ~ 1); two systems traveling in tandem are
# offset, shifting cross upward. Validated on 2026-06 cycles: same-system
# pairs measure R = 0.94-1.24, known-distinct controls R = 8-31, and the
# 50-member variant produced a D/F false positive (D=449 km, F=1.00) that
# only this gate catches (R = 1.75). Especially load-bearing for the
# 50-member ensemble, where 5-15-member clusters make mean-track D/F noisy.
_TCA_MERGE_MAX_R = 1.30
_TCA_MERGE_R_TAUS = 8           # valid times sampled across shared window
_TCA_MERGE_R_SAMPLES = 300      # member-pair distance samples per tau
# Default merge distance (km), ON by default since 2026-06-12. Calibrated
# on 6 days of cycles (both variants): every member-level-confirmed
# fragment pair measured D_bar <= 449 km, and the D/F+R triple gate showed
# zero false merges. 0 disables the pass (pre-merge behavior). Endpoint
# query params, the prewarm path, and the run-to-run trend endpoint all
# share this default so the steady-state request is one cache key; the
# frontend's reset value mirrors it (_GENESIS_MERGE_KM in realtime_ir.js).
_TCA_MERGE_DEFAULT_KM = 450.0
# Bump when the merge ALGORITHM changes (not its tuner params) so cached
# merge-on cluster sets recompute instead of serving a stale shape. The
# size-aware gates run INSIDE _tca_compute_clusters, after the param-based
# cache key is formed, so without this token a deploy would keep serving
# pre-change clusters under the unchanged merge_km=450 key. v2 = size-aware
# geometric gates for thin ensembles.
# Step-5a temporal-coherence trim (see _tca_compute_clusters): a
# genesis-tau hole of at least _TCA_TAIL_GAP_H isolating a minority tail
# of at most _TCA_TAIL_MAX_FRAC of the cluster drops the tail. Calibrated
# 2026-08-30 over five cycles: legitimate clusters' largest internal gaps
# were all <= 24 h; the contaminated 97L cluster's was 54 h with a 7%
# tail.
_TCA_TAIL_GAP_H = 36.0
_TCA_TAIL_MAX_FRAC = 0.25

# v3: step-5a temporal-coherence trim added (the 2026-08-30 97L
# stray-member fix). The bump invalidates stale merge-on caches;
# merge-off requests (tuner slider at 0) keep unversioned 6-tuple keys
# and serve stale clusters until natural expiry.
_TCA_MERGE_ALGO_VERSION = 3


def _tca_size_aware_merge_gates(obs_size, merge_km, merge_overlap_h):
    """Loosen the GEOMETRIC merge gates (D̄ distance, F close-fraction, shared-
    window overlap) for thin ensembles. The 50-member variant samples each
    physical system with only 5-17 members, so its cluster mean tracks are
    noisy: the SAME disturbance reads as wider mean-track separation (larger
    D̄), fewer in-band taus (smaller F), and a shorter shared window than the
    1000-member variant resolves for the identical system. Validated on the
    2026-06-13 12Z cycle, where the 1000-member ensemble put WPac genesis in
    ONE 82%-cluster but the 50-member shattered it into four (the true-fragment
    pairs sat at D̄=600-663 km / F=0.55, beyond the 450/0.70 default).

    Geometry is loosened smoothly from no change at N>=400 to full effect at
    N<=60; the member-level R gate (_TCA_MERGE_MAX_R) is NOT touched — it stays
    the same-system backstop (true fragments R=1.14-1.22, distinct systems
    R=1.68-2.56 on that cycle), so loosening the noisy geometry can't admit a
    cross-system merge. Returns (merge_km, merge_overlap_h, min_f).
    """
    if not merge_km or merge_km <= 0:
        return merge_km, merge_overlap_h, _TCA_MERGE_MIN_F
    t = max(0.0, min(1.0, (400.0 - (obs_size or 0)) / 340.0))
    eff_km = merge_km * (1.0 + 0.55 * t)            # 450 -> ~700 at N~=50
    eff_overlap = merge_overlap_h * (1.0 - 0.375 * t)  # 48 -> ~30 at N~=50
    eff_min_f = _TCA_MERGE_MIN_F - 0.15 * t          # 0.70 -> ~0.55 at N~=50
    return eff_km, eff_overlap, eff_min_f


def _tca_member_ratio(ci, cj):
    """Cross/within member-separation ratio for two clusters (see
    _TCA_MERGE_MAX_R). Deterministic (fixed-seed sampling) so cached
    cluster sets are reproducible across processes. Returns None when
    either cluster lacks enough concurrent members to estimate spread —
    callers should then fall back to the D/F verdict alone."""
    import random as _random
    rng = _random.Random(42)

    def _by_tau(c):
        out = {}
        for mem in (c.get("members") or {}).values():
            for p in mem.get("points") or []:
                if p.get("lat") is None or p.get("lon") is None:
                    continue
                out.setdefault(p.get("tau"), []).append((p["lat"], p["lon"]))
        return {t: v for t, v in out.items() if t is not None and len(v) >= 3}

    pa, pb = _by_tau(ci), _by_tau(cj)
    shared = sorted(set(pa) & set(pb))
    if len(shared) < 3:
        return None

    def _dists(xs, ys, k, same):
        d = []
        for _ in range(k):
            a = rng.choice(xs)
            b = rng.choice(ys)
            if same and a is b:
                continue
            d.append(_tca_haversine_km(a[0], a[1], b[0], b[1]))
        return d

    step = max(1, len(shared) // _TCA_MERGE_R_TAUS)
    within, cross = [], []
    for t in shared[::step]:
        within += _dists(pa[t], pa[t], _TCA_MERGE_R_SAMPLES // 2, True)
        within += _dists(pb[t], pb[t], _TCA_MERGE_R_SAMPLES // 2, True)
        cross += _dists(pa[t], pb[t], _TCA_MERGE_R_SAMPLES, False)
    if not within or not cross:
        return None
    within.sort()
    cross.sort()
    mw = within[len(within) // 2]
    mc = cross[len(cross) // 2]
    return (mc / mw) if mw > 0 else None


def _tca_cluster_affinity(ci, cj, merge_km, merge_overlap_h):
    """Affinity between two clusters' mean polylines at shared taus.
    Returns (D_bar_km, F_close) — membership-weighted mean separation
    and weighted fraction of shared taus closer than
    _TCA_MERGE_CLOSE_FACTOR*merge_km — or None when the shared window
    is shorter than merge_overlap_h (too little common history to
    judge). The F gate rejects the one geometric false positive of a
    mean-distance test: tracks that briefly CROSS are close at a few
    taus only; fragments travel together at essentially all of them."""
    pi = {p["tau"]: p for p in (ci.get("ensemble_mean") or {}).get("points") or []}
    pj = {p["tau"]: p for p in (cj.get("ensemble_mean") or {}).get("points") or []}
    shared = sorted(set(pi) & set(pj))
    if len(shared) < 2 or (shared[-1] - shared[0]) < merge_overlap_h:
        return None
    wsum = dsum = close_w = 0.0
    for t in shared:
        a, b = pi[t], pj[t]
        w = min(a.get("n_members") or 1, b.get("n_members") or 1)
        d = _tca_haversine_km(a["lat"], a["lon"], b["lat"], b["lon"])
        wsum += w
        dsum += d * w
        if d < _TCA_MERGE_CLOSE_FACTOR * merge_km:
            close_w += w
    if wsum <= 0:
        return None
    return dsum / wsum, close_w / wsum


def _tca_merge_pass(clusters, merge_km, merge_overlap_h, ensemble_size,
                    min_f=_TCA_MERGE_MIN_F):
    """Union-find merge of same-system fragments (see block comment
    above). Transitive merging is intentional: a timing ridge carved
    into three segments should chain back into one system even when
    the two end segments' direct affinity is weakest. The merged
    cluster inherits identity fields (track_id, peak_*) from its
    LARGEST constituent so detail-endpoint lookups and the Trends-tab
    peak anchor stay stable, and records `merged_from` so the UI can
    surface the genesis-timing modes the constituents represented."""
    n = len(clusters)
    parent = list(range(n))

    def _find(x):
        while parent[x] != x:
            parent[x] = parent[parent[x]]
            x = parent[x]
        return x

    for i in range(n):
        for j in range(i + 1, n):
            aff = _tca_cluster_affinity(clusters[i], clusters[j],
                                        merge_km, merge_overlap_h)
            if aff is None:
                continue
            dbar, f_close = aff
            if dbar >= merge_km or f_close < min_f:
                continue
            # D/F passed — confirm at member level. R is computed only
            # for D/F-passing pairs (a handful per cycle), so the extra
            # cost is microseconds; None (too few members) falls back to
            # the D/F verdict, which the validation showed is reliable
            # when membership is too thin for a spread estimate.
            r = _tca_member_ratio(clusters[i], clusters[j])
            if r is not None and r > _TCA_MERGE_MAX_R:
                continue
            parent[_find(i)] = _find(j)

    groups: dict = {}
    for i in range(n):
        groups.setdefault(_find(i), []).append(i)
    if all(len(g) == 1 for g in groups.values()):
        return clusters

    out = []
    for idxs in groups.values():
        if len(idxs) == 1:
            out.append(clusters[idxs[0]])
            continue
        group = [clusters[i] for i in idxs]
        dom = max(group, key=lambda c: c["n_members_total"])
        # Pool constituents' members; dedupe per sample by distance of
        # the member's first-genesis point to the dominant peak (same
        # rule as Step 6's within-cluster dedupe).
        best_per_sample: dict = {}
        contrib_track_ids: dict = {}
        capped_total = 0
        for c in group:
            capped_total += c.get("capped_total", 0)
            for tid, cnt in (c.get("contrib_track_ids") or {}).items():
                contrib_track_ids[tid] = contrib_track_ids.get(tid, 0) + cnt
            for sk, mem in (c.get("members") or {}).items():
                pts = mem.get("points") or []
                first = next(
                    (p for p in pts
                     if (p.get("wind") or 0) >= 34
                     and p.get("lat") is not None and p.get("lon") is not None),
                    None)
                d = (_tca_haversine_km(first["lat"], first["lon"],
                                       dom["peak_lat"], dom["peak_lon"])
                     if first else float("inf"))
                cur = best_per_sample.get(sk)
                if cur is None or d < cur[0]:
                    best_per_sample[sk] = (d, pts)
        members = {sk: {"points": pts}
                   for sk, (_d, pts) in best_per_sample.items()}
        mean_pts = _tca_mean_track([pts for _d, pts in best_per_sample.values()])
        peak_wind, peak_tau = 0.0, None
        for mp in mean_pts:
            if mp.get("wind") is not None and mp["wind"] > peak_wind:
                peak_wind = mp["wind"]
                peak_tau = mp["tau"]
        merged = dict(dom)   # inherit peak_lat/lon/mean_tau, gates, track_id
        merged.update({
            "members": members,
            "ensemble_mean": {"points": mean_pts},
            "n_members": len(members),
            "n_members_total": len(members),
            "fraction": round(len(members) / max(1, ensemble_size), 4),
            "peak_wind": round(peak_wind, 1),
            "peak_tau": peak_tau,
            "contrib_track_ids": contrib_track_ids,
            "capped_total": capped_total,
            "merged_from": [{
                "n_members": c["n_members_total"],
                "peak_lat": c["peak_lat"],
                "peak_lon": c["peak_lon"],
                "peak_mean_tau": c["peak_mean_tau"],
            } for c in sorted(group,
                              key=lambda c: c["peak_mean_tau"] or 0)],
        })
        out.append(merged)
    return out


# ---------------------------------------------------------------------------
# Wave-family linking — non-destructive sibling grouping of genesis clusters
# ---------------------------------------------------------------------------
# One physical wave whose members disagree about WHERE genesis first occurs
# is carved into several clusters along the corridor (the merge pass only
# reconnects near-adjacent timing fragments). A "family" groups those
# sibling clusters WITHOUT merging them, so the UI can show a deduplicated
# union probability ("this wave develops somewhere: 43%") next to the
# per-cluster scenario percentages, which are NOT additive. Linking changes
# no cluster numbers — a wrong link is cosmetic, not a wrong probability —
# so its gates are deliberately looser than the merge pass's.
#
# Two signals per cluster pair (calibrated 2026-08-24 on the 08-24 06Z and
# 08-23 18Z cycles via genesis_family_harness.py):
#   corridor — the merge pass's D̄/F mean-track affinity at SHARED valid
#     times (a trailing wave 2000 km behind on the same track never
#     matches: positions are compared at the same instant), thresholds
#     loosened to 800 km / 0.55, backstopped by the member-spread ratio R
#     (true same-wave pairs measured R 1.08-1.38; tandem-but-distinct
#     systems in the same corridor R 2.23-5.44).
#   exclusivity — sibling clusters COMPETE for members (a member that
#     first develops at A cannot also first develop at B), so their
#     sample-key overlap collapses far below the independence rate
#     |A|·|B|/N (same-wave D12/D14 measured obs/exp 0.03), while
#     independent systems sit at ~1.0 (every realization forecasts the
#     whole globe, so cross-basin overlap ≈ chance). Guarded by a loose
#     distance sanity check so a statistical fluke can't link basins.
_TCA_FAM_KM = 800.0
_TCA_FAM_MIN_F = 0.55
_TCA_FAM_OVERLAP_H = 24.0
_TCA_FAM_MAX_R = 1.6
_TCA_FAM_EXCL_RATIO = 0.35
_TCA_FAM_EXCL_MIN_EXP = 4.0
_TCA_FAM_EXCL_KM = 1500.0
# Thin-variant rescue: at N=50 a 5-10-member cohort's mean track is
# truncated by thin-tau gating, so two cohorts of ONE wave can share no
# mean-track window at all (corridor test returns None) even though
# their MEMBERS demonstrably comingle at shared valid times. When that
# member-level ratio is strongly same-population, link — guarded by two
# physical requirements that killed both false-positive classes found
# in calibration (2026-08-24 00Z/06Z small): genesis times must differ
# by >= 48 h (simultaneous genesis 1000+ km apart = two systems, e.g.
# D5/D18 R=1.14 diluted by the big cluster's spread), and the later
# genesis must lie DOWNSTREAM along the earlier cohort's own motion
# (a later genesis upstream = the next wave in the train, e.g. D13/D22
# R=1.49 six degrees east and five days later).
_TCA_FAM_RESCUE_MAX_R = 1.5
_TCA_FAM_RESCUE_MIN_DTAU = 48.0
_TCA_FAM_RESCUE_MIN_COS = 0.25   # later genesis within ~75° of motion
# Concordance override: R fluctuates cycle to cycle (the same Atlantic
# wave measured 1.08 at 12Z and 1.66 at 18Z on 2026-08-24), so a hard
# R cliff makes a family flap between cycles. When the OTHER two
# independent signals agree emphatically — corridor geometry passes AND
# membership is strongly anti-correlated — a hair-over R must not veto
# alone. Anti-correlation is the discriminator R noise cannot fake:
# genuinely distinct tandem systems overlap at the chance rate
# (ratio ≈ 1.0; every measured false pair sat at 0.79-1.06), while
# sibling scenarios compete for members (0.03-0.55). R stays a sanity
# ceiling below the measured distinct-pair band (1.68+). Full ensembles
# only — the thin variant keeps its stricter R-confirm rule.
_TCA_FAM_CONCORD_MAX_R = 1.75
_TCA_FAM_CONCORD_RATIO = 0.6
# Kinematic (phase-line) test — the third linking signal, for the cohort
# structure the other two cannot see: members of ONE wave that stay weak
# and develop far downstream have tracks that never co-travel with the
# early developers (corridor blind) and may miss the exclusivity gate.
# But their genesis events must sit on the SAME phase line: anchored on
# an invest's position at cycle init (DeepMind's ATCF-keyed stub tracks
# carry exactly that, cycle-intrinsically — archivable), each cluster's
# implied propagation speed anchor→genesis is computable. 2026-08-25 00Z:
# the Bahamas and Gulf cohorts imply 6.1 and 6.2 deg/day from Invest 96L
# (one wave, developing 65 h apart along one phase line) while the
# trailing mid-Atlantic pair implies 3.2-3.7 deg/day (kinematically a
# different, slower system). Guards: anti-correlated membership
# (ratio <= 0.6 — genuinely distinct systems sit at the ~1.0 chance
# rate), speeds inside the physical wave band and agreeing within 25%,
# the later cohort monotonically farther down the same bearing from the
# anchor. Speed agreement makes a long time-separation gate unnecessary
# (two simultaneous distinct systems can never agree on speed from one
# anchor), so only a token ordering minimum is kept.
_TCA_FAM_KIN_MIN_DTAU = 24.0
_TCA_FAM_KIN_MAX_RATIO = 0.6
_TCA_FAM_KIN_SPEED_TOL = 0.25      # relative agreement of implied speeds
_TCA_FAM_KIN_SPEED_MIN = 250.0     # km/day — physical easterly-wave band
_TCA_FAM_KIN_SPEED_MAX = 1000.0
_TCA_FAM_KIN_MIN_TAU = 24.0        # anchor->genesis lever arm required
_TCA_FAM_KIN_MIN_BCOS = 0.5        # both cohorts down the same bearing


def _tca_kinematic_anchors(raw_data):
    """Invest positions at cycle init, from the CSV's ATCF-keyed stub
    tracks (every member carries the invest's tau-0 fix). Returns
    {atcf_id: (lat, lon)} — cycle-intrinsic, so archived cycles anchor
    on where the invest WAS, not where it is now."""
    import re as _re
    anchors = {}
    for tid, storm in (raw_data or {}).items():
        if not _re.match(r"^[A-Z]{2}\d{6}$", str(tid)):
            continue
        for mem in (storm.get("members") or {}).values():
            pts = mem.get("points") or []
            if pts and pts[0].get("lat") is not None:
                anchors[str(tid)] = (pts[0]["lat"], pts[0]["lon"])
                break
    return anchors


def _tca_kinematic_link_ok(ca, cb, anchors):
    """Phase-line consistency for one cluster pair against any anchor
    (see the _TCA_FAM_KIN_* constants). Membership anti-correlation is
    gated by the caller."""
    ta = ca.get("peak_mean_tau") or 0
    tb = cb.get("peak_mean_tau") or 0
    if abs(ta - tb) < _TCA_FAM_KIN_MIN_DTAU:
        return False
    early, late = (ca, cb) if ta <= tb else (cb, ca)
    te = early.get("peak_mean_tau") or 0
    tl = late.get("peak_mean_tau") or 0
    if te < _TCA_FAM_KIN_MIN_TAU:
        return False

    def _dlon(a, b):
        d = a - b
        if d > 180: d -= 360
        elif d < -180: d += 360
        return d

    for alat, alon in (anchors or {}).values():
        de = _tca_haversine_km(alat, alon, early["peak_lat"], early["peak_lon"])
        dl = _tca_haversine_km(alat, alon, late["peak_lat"], late["peak_lon"])
        if dl <= de:
            continue                      # later cohort must be farther along
        se = de / (te / 24.0)
        sl = dl / (tl / 24.0)
        if not (_TCA_FAM_KIN_SPEED_MIN <= se <= _TCA_FAM_KIN_SPEED_MAX
                and _TCA_FAM_KIN_SPEED_MIN <= sl <= _TCA_FAM_KIN_SPEED_MAX):
            continue
        if abs(se - sl) / max(se, sl) > _TCA_FAM_KIN_SPEED_TOL:
            continue
        cosl = max(0.2, math.cos(math.radians(alat)))
        ex = _dlon(early["peak_lon"], alon) * cosl
        ey = early["peak_lat"] - alat
        lx = _dlon(late["peak_lon"], alon) * cosl
        ly = late["peak_lat"] - alat
        den = math.hypot(ex, ey) * math.hypot(lx, ly)
        if den <= 0 or (ex * lx + ey * ly) / den < _TCA_FAM_KIN_MIN_BCOS:
            continue
        return True
    return False


def _tca_family_rescue_ok(ca, cb):
    """Physical-plausibility guards for the thin-variant R-only rescue
    link (see the constants above)."""
    ta = ca.get("peak_mean_tau") or 0
    tb = cb.get("peak_mean_tau") or 0
    if abs(ta - tb) < _TCA_FAM_RESCUE_MIN_DTAU:
        return False
    early, late = (ca, cb) if ta <= tb else (cb, ca)
    pts = [p for p in ((early.get("ensemble_mean") or {}).get("points") or [])
           if p.get("lat") is not None and p.get("lon") is not None]
    if len(pts) < 2:
        return False
    def _dlon(a, b):
        d = a - b
        if d > 180: d -= 360
        elif d < -180: d += 360
        return d
    cosl = max(0.2, math.cos(math.radians(pts[0]["lat"])))
    mvx = _dlon(pts[-1]["lon"], pts[0]["lon"]) * cosl
    mvy = pts[-1]["lat"] - pts[0]["lat"]
    dx = _dlon(late["peak_lon"], early["peak_lon"]) * cosl
    dy = late["peak_lat"] - early["peak_lat"]
    den = math.hypot(mvx, mvy) * math.hypot(dx, dy)
    if den <= 0:
        return False
    return (mvx * dx + mvy * dy) / den >= _TCA_FAM_RESCUE_MIN_COS


def _tca_family_members(fam_clusters):
    """Deduplicated union member set across a family's clusters — the
    merge pass's per-sample rule (keep the entry whose first-genesis
    sits closest to the largest cluster's peak). Returns
    {sample_key: {"points": [...]}} — the wave train's full membership,
    each realization counted once. Shared by the net-mean computation
    and the whole-family detail endpoint so they can never disagree."""
    dom = max(fam_clusters, key=lambda c: c["n_members_total"])
    best_per_sample: dict = {}
    for c in fam_clusters:
        for sk, mem in (c.get("members") or {}).items():
            pts = mem.get("points") or []
            first = next(
                (p for p in pts
                 if (p.get("wind") or 0) >= 34
                 and p.get("lat") is not None and p.get("lon") is not None),
                None)
            d = (_tca_haversine_km(first["lat"], first["lon"],
                                   dom["peak_lat"], dom["peak_lon"])
                 if first else float("inf"))
            cur = best_per_sample.get(sk)
            if cur is None or d < cur[0]:
                best_per_sample[sk] = (d, pts)
    return {sk: {"points": pts} for sk, (_d, pts) in best_per_sample.items()}


def _tca_family_mean(fam_clusters):
    """Deduplicated NET mean track across a family's clusters — the
    'what does the wave as a whole do' track a per-cluster mean cannot
    show in a start/stop/re-develop scenario. Positions only by
    design: a per-tau family mean mixes lifecycle stages (early
    developers dissipating while late ones spin up), so the wind values
    that ride along must not be presented as an intensity forecast."""
    members = _tca_family_members(fam_clusters)
    mean_pts = _tca_mean_track([m["points"] for m in members.values()])
    return {"points": mean_pts}


def _tca_family_pass(clusters, ensemble_size, anchors=None):
    """Union-find over family-linked cluster pairs. Returns a list of
    family dicts (only groups of >= 2 clusters), largest union first:
      { family_id, cluster_ids, cluster_shorts, n_union, union_fraction,
        sum_fraction, n_multi }
    where n_multi = members counted in 2+ clusters of the family (the
    re-genesis double-counts the union removes). Runs at SERVE time on
    the cached cluster set, so it works for archived cycles without a
    cluster-cache version bump."""
    n = len(clusters)
    if n < 2 or not ensemble_size:
        return []
    sets = [set((c.get("members") or {}).keys()) for c in clusters]
    # Thin ensembles (50-member variant) have noisy mean-track geometry;
    # require the R backstop to CONFIRM (not just fail to veto) there.
    thin = ensemble_size < 400
    # Mirror the merge pass's size-aware loosening: thin clusters (5-17
    # members) read as wider D̄ / lower F / shorter shared windows for the
    # SAME wave, so fixed 1000-member gates under-link the small variant
    # (2026-08-24 18Z: the D11/D14 intermediate cohort sat at D̄=846,
    # above the flat 800). Safe under the mandatory thin-R confirm —
    # validated on the same cycle: loosened geometry admitted two
    # tandem-distinct candidates (WPac, EPac) and R vetoed both at 23-25.
    _t = max(0.0, min(1.0, (400.0 - ensemble_size) / 340.0))
    eff_km = _TCA_FAM_KM * (1.0 + 0.55 * _t)
    eff_min_f = _TCA_FAM_MIN_F - 0.15 * _t
    eff_overlap = _TCA_FAM_OVERLAP_H * (1.0 - 0.375 * _t)
    parent = list(range(n))

    def _find(x):
        while parent[x] != x:
            parent[x] = parent[parent[x]]
            x = parent[x]
        return x

    for i in range(n):
        for j in range(i + 1, n):
            aff = _tca_cluster_affinity(clusters[i], clusters[j],
                                        eff_km, eff_overlap)
            dbar, f_close = aff if aff else (None, None)
            linked = False
            if (dbar is not None and dbar < eff_km
                    and f_close >= eff_min_f):
                r = _tca_member_ratio(clusters[i], clusters[j])
                linked = ((r is not None and r <= _TCA_FAM_MAX_R) if thin
                          else (r is None or r <= _TCA_FAM_MAX_R))
                if (not linked and not thin and r is not None
                        and r <= _TCA_FAM_CONCORD_MAX_R):
                    exp = len(sets[i]) * len(sets[j]) / ensemble_size
                    if (exp >= _TCA_FAM_EXCL_MIN_EXP
                            and len(sets[i] & sets[j]) / exp
                                <= _TCA_FAM_CONCORD_RATIO):
                        linked = True
            elif thin and aff is None:
                # Thin-variant rescue (see _TCA_FAM_RESCUE_* above): the
                # corridor test had no mean-track window to judge, but the
                # members themselves comingle at shared valid times.
                r = _tca_member_ratio(clusters[i], clusters[j])
                if (r is not None and r <= _TCA_FAM_RESCUE_MAX_R
                        and _tca_family_rescue_ok(clusters[i], clusters[j])):
                    linked = True
            if (not linked and dbar is not None and dbar < _TCA_FAM_EXCL_KM):
                exp = len(sets[i]) * len(sets[j]) / ensemble_size
                if (exp >= _TCA_FAM_EXCL_MIN_EXP
                        and len(sets[i] & sets[j]) / exp
                            <= _TCA_FAM_EXCL_RATIO):
                    linked = True
            if not linked and anchors:
                # Kinematic phase-line test (see _TCA_FAM_KIN_*): the
                # stay-weak-and-develop-downstream cohort structure the
                # corridor test is blind to. Membership must be
                # anti-correlated — distinct systems sit at chance rate.
                exp = len(sets[i]) * len(sets[j]) / ensemble_size
                if (exp >= _TCA_FAM_EXCL_MIN_EXP
                        and len(sets[i] & sets[j]) / exp
                            <= _TCA_FAM_KIN_MAX_RATIO
                        and _tca_kinematic_link_ok(clusters[i], clusters[j],
                                                   anchors)):
                    linked = True
            if linked:
                parent[_find(i)] = _find(j)

    groups: dict = {}
    for i in range(n):
        groups.setdefault(_find(i), []).append(i)
    fams = []
    for idxs in groups.values():
        if len(idxs) < 2:
            continue
        union = set()
        total = 0
        for i in idxs:
            union |= sets[i]
            total += len(sets[i])
        ordered = sorted(idxs,
                         key=lambda i: clusters[i].get("peak_mean_tau") or 0)
        fams.append({
            "cluster_ids": [clusters[i]["track_id"] for i in ordered],
            "cluster_shorts": [clusters[i]["display_short"] for i in ordered],
            "n_union": len(union),
            "union_fraction": round(len(union) / ensemble_size, 4),
            "sum_fraction": round(total / ensemble_size, 4),
            "n_multi": total - len(union),
            # Full deduplicated net mean track (see _tca_family_mean).
            # Served unclipped; the map ribbon clips it to the corridor
            # client-side so future views can use the whole track.
            "family_mean": _tca_family_mean([clusters[i] for i in idxs]),
        })
    fams.sort(key=lambda f: -f["n_union"])
    for k, f in enumerate(fams):
        f["family_id"] = f"fam-{k + 1}"
    return fams


# Serve-time memo — families are cheap (affinity on mean polylines for all
# pairs; R only for corridor candidates) but not free, and every index /
# detail request for a cycle wants the same answer.
_TCA_FAMILY_MEMO: dict = {}


def _tca_get_families(init_time, params, clusters, ensemble_size,
                      variant=None):
    key = (init_time, params, ensemble_size, variant)
    hit = _TCA_FAMILY_MEMO.get(key)
    if hit is not None:
        return hit
    # Kinematic anchors come from the same cycle's CSV (in-process cache
    # hit in the steady state — the prewarm keeps both variants warm).
    anchors = {}
    if init_time and variant and len(str(init_time)) == 10:
        it = str(init_time)
        try:
            raw = _fetch_weatherlab_genesis_csv(
                f"{it[:4]}-{it[4:6]}-{it[6:8]}", it[8:10], variant)
            anchors = _tca_kinematic_anchors(raw)
        except Exception:
            anchors = {}
    fams = _tca_family_pass(clusters, ensemble_size, anchors=anchors)
    if len(_TCA_FAMILY_MEMO) > 24:
        _TCA_FAMILY_MEMO.clear()
    _TCA_FAMILY_MEMO[key] = fams
    return fams


def _tca_compute_clusters(raw_data: dict,
                          grid_deg: float = 3.0,
                          peak_min_members: int = 8,
                          assign_radius_km: float = 1000.0,
                          time_window_h: float = 60.0,
                          cluster_min_members: int = 25,
                          same_system_km: float = 500.0,
                          ensemble_size: int = None,
                          merge_km: float = 0.0,
                          merge_overlap_h: float = 48.0) -> list:
    """Run the TC-ATLAS density-peak algorithm on the full uncapped
    CSV parse (dict keyed by DM track_id). Returns a list of cluster
    dicts ranked by size (largest first → 'Disturbance 1').

    `peak_min_members` / `cluster_min_members` are PER-1000 reference
    counts: they are scaled internally by (observed ensemble size / 1000)
    so the same tuner values behave sensibly for the 50-member variant
    (e.g. cluster_min 25 → ≥3 of 50). The fraction divisor is the OBSERVED
    ensemble size, never a hard-coded 1000."""
    if not raw_data:
        return []

    # Observed ensemble size = distinct sample keys across all tracks.
    # Drives both the formation-probability divisor below and the
    # threshold scaling so 50-member data isn't gated out by 1000-tuned
    # counts. The explicit `ensemble_size` arg is only a fallback.
    obs_size = _genesis_data_ensemble_size(raw_data) or (ensemble_size or 0)
    obs_size = max(1, obs_size)
    ensemble_size = obs_size
    _scale = obs_size / 1000.0
    peak_min_members = max(2, int(round(peak_min_members * _scale)))
    cluster_min_members = max(3, int(round(cluster_min_members * _scale)))

    # Step 1: pool (track_id, sample) entries with first-genesis points.
    entries = []
    track_ids = list(raw_data.keys())
    for tid in track_ids:
        members = raw_data[tid].get("members", {})
        for sample_key, mem in members.items():
            pts = mem.get("points", [])
            if not pts or len(pts) < 2:
                continue
            first = None
            for p in pts:
                if (p.get("wind") is not None and p["wind"] >= 34
                        and p.get("lat") is not None and p.get("lon") is not None):
                    first = p
                    break
            if not first:
                continue
            entries.append({
                "from_track_id": tid,
                "sample_key": sample_key,
                "points": pts,
                "first_lat": first["lat"],
                "first_lon": first["lon"],
                "first_tau": first.get("tau"),
            })
    if not entries:
        return []

    # Step 2: bin first-genesis points into a 2D density grid.
    density: dict = {}
    for e in entries:
        ix = int(math.floor((e["first_lon"] + 180) / grid_deg))
        iy = int(math.floor((e["first_lat"] + 90) / grid_deg))
        density[(ix, iy)] = density.get((ix, iy), 0) + 1

    # Step 3: find density peaks (cells dominating their 3x3 nbrhd,
    # plateau ties broken by lexical-first key).
    peaks = []
    for key, count in density.items():
        if count < peak_min_members:
            continue
        ix, iy = key
        is_peak = True
        for dx in (-1, 0, 1):
            for dy in (-1, 0, 1):
                if dx == 0 and dy == 0:
                    continue
                nk = (ix + dx, iy + dy)
                nc = density.get(nk, 0)
                if nc > count:
                    is_peak = False
                    break
                if nc == count and nk < key:
                    is_peak = False
                    break
            if not is_peak:
                break
        if is_peak:
            peaks.append({
                "ix": ix, "iy": iy,
                "lat": (iy + 0.5) * grid_deg - 90,
                "lon": (ix + 0.5) * grid_deg - 180,
                "count": count,
                "mean_tau": None,
            })

    if not peaks:
        return []

    # Step 4: per-peak mean genesis tau from members whose first-genesis
    # falls IN the peak cell.
    for pk in peaks:
        tsum, tn = 0.0, 0
        for e in entries:
            eix = int(math.floor((e["first_lon"] + 180) / grid_deg))
            eiy = int(math.floor((e["first_lat"] + 90) / grid_deg))
            if eix == pk["ix"] and eiy == pk["iy"] and e["first_tau"] is not None:
                tsum += e["first_tau"]
                tn += 1
        pk["mean_tau"] = (tsum / tn) if tn else None

    # Step 5: assign each entry to nearest peak passing both gates.
    cluster_entries = [[] for _ in peaks]
    for e in entries:
        best_i, best_d = -1, float("inf")
        for i, pk in enumerate(peaks):
            d = _tca_haversine_km(e["first_lat"], e["first_lon"],
                                  pk["lat"], pk["lon"])
            if d > assign_radius_km:
                continue
            if pk["mean_tau"] is not None and e["first_tau"] is not None:
                if abs(e["first_tau"] - pk["mean_tau"]) > time_window_h:
                    continue
            if d < best_d:
                best_d = d
                best_i = i
        if best_i >= 0:
            cluster_entries[best_i].append(e)

    # Step 5a: temporal-coherence trim. One disturbance's genesis timing
    # is quasi-continuous across the ensemble; a multi-day HOLE in a
    # cluster's genesis-tau distribution followed by a small minority
    # tail means a DIFFERENT system reaching the same neighborhood on a
    # later passage — the box gates above can't see it, because each
    # tail member is individually inside both axis limits. 2026-08-30
    # 06Z: Invest 97L's Gulf cluster (82 members, genesis days 1-2) had
    # a completely empty day 3, then 6 members entering through the
    # Florida Straits with genesis at tau 114-138 whose late LMIs
    # (48-104 kt at 168-216 h) were the ONLY members alive past 168 h —
    # painting a phantom week-2 re-intensification onto the invest's
    # intensity summary. Measured across five cycles, every legitimate
    # cluster's largest internal gap was <= 24 h (the diffuse week-2
    # clusters included), so a >= 36 h gap isolating a <= 25% tail fires
    # only on genuine bimodality; a global distance-time tightening was
    # tried first and cut 3-9% of ALL assignments. Runs BEFORE the
    # merge pass, whose reconnected fragments are multimodal by design.
    # Trimmed entries become unassigned — an under-sampled second mode
    # re-enters when it is big enough to form its own density peak.
    for ci in range(len(cluster_entries)):
        ents = cluster_entries[ci]
        while len(ents) >= peak_min_members:
            seq = [e for e in ents if e["first_tau"] is not None]
            if len(seq) < len(ents) or len(seq) < 2:
                break
            seq.sort(key=lambda e: e["first_tau"])
            gap_h, gap_i = 0.0, -1
            for k in range(len(seq) - 1):
                g = seq[k + 1]["first_tau"] - seq[k]["first_tau"]
                if g > gap_h:
                    gap_h, gap_i = g, k
            n_lo, n_hi = gap_i + 1, len(seq) - gap_i - 1
            if gap_h < _TCA_TAIL_GAP_H \
                    or min(n_lo, n_hi) > _TCA_TAIL_MAX_FRAC * len(seq):
                break
            drop = set(id(e) for e in
                       (seq[:gap_i + 1] if n_lo <= n_hi
                        else seq[gap_i + 1:]))
            ents = [e for e in ents if id(e) not in drop]
        cluster_entries[ci] = ents

    # Step 5b: distance-gated cross-cluster member dedup. A member (sample)
    # can land in more than one cluster only via separate DeepMind tracks.
    # When the clusters it touches sit within `same_system_km` of each other
    # they're almost certainly ONE physical system fragmented across adjacent
    # density peaks, so the member is double-counted — keep it only in the
    # cluster it's closest to. Members spanning well-separated clusters keep
    # every membership (one realization genuinely forecasting two distinct
    # systems). Greedy nearest-first non-max suppression, per member.
    if same_system_km and same_system_km > 0 and len(peaks) > 1:
        # sample_key -> { cluster_index: closest distance from this member's
        # first-genesis to that cluster's peak }
        sample_cluster_dist: dict = {}
        for ci, cluster in enumerate(cluster_entries):
            pk = peaks[ci]
            for e in cluster:
                d = _tca_haversine_km(e["first_lat"], e["first_lon"],
                                      pk["lat"], pk["lon"])
                cd = sample_cluster_dist.setdefault(e["sample_key"], {})
                if ci not in cd or d < cd[ci]:
                    cd[ci] = d
        # Per member, decide which clusters survive (nearest peak first;
        # reject any whose peak is within same_system_km of a kept one).
        keep: dict = {}   # sample_key -> set(cluster indices)
        for sk, cd in sample_cluster_dist.items():
            if len(cd) <= 1:
                keep[sk] = set(cd.keys())
                continue
            kept: list = []
            for ci, _d in sorted(cd.items(), key=lambda kv: kv[1]):
                if all(_tca_haversine_km(
                            peaks[ci]["lat"], peaks[ci]["lon"],
                            peaks[cj]["lat"], peaks[cj]["lon"]) > same_system_km
                       for cj in kept):
                    kept.append(ci)
            keep[sk] = set(kept)
        # Rebuild membership, dropping suppressed (member, cluster) pairs.
        cluster_entries = [
            [e for e in cluster if ci in keep.get(e["sample_key"], {ci})]
            for ci, cluster in enumerate(cluster_entries)
        ]

    # Step 6: build cluster bundles. Dedupe by sample within a cluster
    # (keep the closest-to-peak entry per sample), filter by min size.
    out = []
    for ci, cluster in enumerate(cluster_entries):
        if len(cluster) < cluster_min_members:
            continue
        pk = peaks[ci]
        # Per-sample best entry.
        best_per_sample: dict = {}
        contrib_track_ids: dict = {}
        for e in cluster:
            d = _tca_haversine_km(e["first_lat"], e["first_lon"],
                                  pk["lat"], pk["lon"])
            sk = e["sample_key"]
            if sk not in best_per_sample or d < best_per_sample[sk][0]:
                best_per_sample[sk] = (d, e)
            contrib_track_ids[e["from_track_id"]] = (
                contrib_track_ids.get(e["from_track_id"], 0) + 1)
        members = {}
        member_arrays = []
        for sk, (_d, e) in best_per_sample.items():
            members[sk] = {"points": e["points"]}
            member_arrays.append(e["points"])
        unique_total = len(best_per_sample)
        mean_pts = _tca_mean_track(member_arrays)
        peak_wind, peak_tau = 0.0, None
        for mp in mean_pts:
            if mp.get("wind") is not None and mp["wind"] > peak_wind:
                peak_wind = mp["wind"]
                peak_tau = mp["tau"]
        out.append({
            "track_id": f"tca-{ci}",
            "members": members,
            "ensemble_mean": {"points": mean_pts},
            "n_members": unique_total,
            "n_members_total": unique_total,
            "fraction": round(unique_total / max(1, ensemble_size), 4),
            "peak_wind": round(peak_wind, 1),
            "peak_tau": peak_tau,
            "peak_lat": pk["lat"],
            "peak_lon": pk["lon"],
            "peak_mean_tau": pk["mean_tau"],
            "gate_radius_km": assign_radius_km,
            "gate_time_h": time_window_h,
            "contrib_track_ids": contrib_track_ids,
            "capped_total": len(cluster),
        })
    # Optional Step 7: merge same-system fragments split along the
    # genesis-timing axis (opt-in via merge_km > 0; see merge-pass docs).
    # Thin ensembles get size-aware geometric gates (D̄/F/overlap) so the
    # 50-member variant reconstructs the systems the 1000-member resolves;
    # the R backstop is unchanged (see _tca_size_aware_merge_gates).
    if merge_km and merge_km > 0 and len(out) > 1:
        eff_km, eff_overlap, eff_min_f = _tca_size_aware_merge_gates(
            obs_size, merge_km, merge_overlap_h)
        out = _tca_merge_pass(out, eff_km, eff_overlap, ensemble_size,
                              min_f=eff_min_f)

    # Sort by formation prob desc → D1 is largest. Re-label after sort.
    out.sort(key=lambda c: -c["n_members_total"])
    for idx, c in enumerate(out):
        c["display_label"] = f"Genesis cluster D{idx + 1}"
        c["display_short"] = f"D{idx + 1}"
    return out


def _tca_params_tuple(grid_deg, peak_min_members, assign_radius_km,
                      time_window_h, cluster_min_members, same_system_km,
                      merge_km=_TCA_MERGE_DEFAULT_KM, merge_overlap_h=48.0):
    """Rounded cache-key tuple. The merge params are appended ONLY when
    the merge pass is enabled (merge_km > 0): merge-off requests keep the
    classic 6-tuple keys (memory + GCS), and merge-on requests get their
    own 9-tuple keys (merge_km, merge_overlap_h, algo_version) — the two
    never collide, and an algo bump invalidates stale merge-on caches."""
    params = (round(grid_deg, 3), int(peak_min_members),
              round(assign_radius_km, 2), round(time_window_h, 2),
              int(cluster_min_members), round(same_system_km, 2))
    if merge_km and merge_km > 0:
        params = params + (round(merge_km, 1), round(merge_overlap_h, 1),
                           _TCA_MERGE_ALGO_VERSION)
    return params


def _tca_get_or_compute_clusters(grid_deg, peak_min_members,
                                  assign_radius_km, time_window_h,
                                  cluster_min_members, same_system_km=500.0,
                                  variant=_GENESIS_VARIANT_DEFAULT,
                                  init_time=None,
                                  merge_km=_TCA_MERGE_DEFAULT_KM,
                                  merge_overlap_h=48.0):
    """Return cached (full, with members) clusters for a cycle + params +
    ensemble variant, computing on miss. Used by both the index endpoint
    (which strips members for the response) and the per-cluster detail
    endpoint (which serves them in full).

    `init_time` (YYYYMMDDHH) pins to a specific cycle so the user can step
    through past runs with the TC-ATLAS clustering method; when omitted the
    latest published cycle of the variant is resolved."""
    now = _dt.now(timezone.utc)
    variant_n = _genesis_variant_norm(variant)
    params = _tca_params_tuple(grid_deg, peak_min_members, assign_radius_km,
                               time_window_h, cluster_min_members,
                               same_system_km, merge_km, merge_overlap_h)
    if init_time:
        # Pinned cycle — do NOT fetch the DeepMind CSV up front. The
        # cluster set for a (cycle, variant, params) is cached in memory
        # and GCS under a CSV-free key, so the common case (detail-modal
        # click after the index endpoint or the warmer populated the
        # cache) is a dict lookup or one small GCS read even on a cold
        # instance. The CSV is only downloaded on a genuine full miss.
        req_date, req_hour = _genesis_init_to_cycle(init_time)
        if req_date is None:
            return None, None, None, None
        used_date, used_hour = req_date, req_hour
        init_time = used_date.replace("-", "") + used_hour
        clusters = _tca_clusters_cached(
            init_time, variant_n, params, data=None,
            lazy_fetch=lambda: _fetch_weatherlab_genesis_csv(
                req_date, req_hour, variant_n))
        if clusters is None:
            return None, None, None, None
        return init_time, params, clusters, (used_date, used_hour)
    used_date, used_hour, data = _resolve_latest_genesis_cycle(
        require_data=True, variant=variant_n)
    if data is None:
        return None, None, None, None
    init_time = used_date.replace("-", "") + used_hour
    clusters = _tca_clusters_cached(init_time, variant_n, params, data)
    return init_time, params, clusters, (used_date, used_hour)


def _tca_clusters_for_cycle(date_str, hour_str, grid_deg, peak_min_members,
                            assign_radius_km, time_window_h,
                            cluster_min_members, same_system_km=500.0,
                            variant=_GENESIS_VARIANT_DEFAULT,
                            merge_km=_TCA_MERGE_DEFAULT_KM,
                            merge_overlap_h=48.0):
    """Like `_tca_get_or_compute_clusters` but for a SPECIFIC (already-
    resolved) cycle rather than 'the latest'. Shares the same
    `_TCA_CLUSTER_CACHE` so the run-to-run trend endpoint reuses the
    cluster set the global index already computed for the current cycle,
    and only pays compute on the older cycles. Returns the cluster list
    (with members) or None if the cycle has no data."""
    variant_n = _genesis_variant_norm(variant)
    init_time = date_str.replace("-", "") + hour_str
    params = _tca_params_tuple(grid_deg, peak_min_members, assign_radius_km,
                               time_window_h, cluster_min_members,
                               same_system_km, merge_km, merge_overlap_h)
    # Cycle is pinned — same lazy CSV pattern as the pinned branch of
    # `_tca_get_or_compute_clusters`: memory/GCS first, CSV only on miss.
    return _tca_clusters_cached(
        init_time, variant_n, params, data=None,
        lazy_fetch=lambda: _fetch_weatherlab_genesis_csv(
            date_str, hour_str, variant_n))


def _tca_cluster_index_view(c):
    """Strip the heavy per-member trajectories from a cluster for the
    index response. Keeps sample-key list so the frontend has unique-
    member counts, ensemble_mean (small), and all cluster metadata."""
    return {
        "track_id": c["track_id"],
        "display_label": c["display_label"],
        "display_short": c["display_short"],
        "n_members": c["n_members"],
        "n_members_total": c["n_members_total"],
        "fraction": c["fraction"],
        "peak_wind": c["peak_wind"],
        "peak_tau": c["peak_tau"],
        "peak_lat": c["peak_lat"],
        "peak_lon": c["peak_lon"],
        "peak_mean_tau": c["peak_mean_tau"],
        "gate_radius_km": c["gate_radius_km"],
        "gate_time_h": c["gate_time_h"],
        "contrib_track_ids": c["contrib_track_ids"],
        "capped_total": c["capped_total"],
        "ensemble_mean": c["ensemble_mean"],
        # Present only on clusters produced by the merge pass: the
        # constituent fragments' peak/timing info (genesis-timing modes).
        "merged_from": c.get("merged_from"),
        # Sample keys only — lets the frontend show unique counts and
        # display "X members" without the multi-MB trajectory blob.
        "sample_keys": list((c.get("members") or {}).keys()),
    }


@router.get("/weatherlab-genesis-clusters")
def get_weatherlab_genesis_clusters(
    grid_deg: float = Query(3.0, ge=1.0, le=6.0),
    peak_min_members: int = Query(8, ge=2, le=100),
    assign_radius_km: float = Query(1000.0, ge=100.0, le=1500.0),
    time_window_h: float = Query(60.0, ge=6.0, le=168.0),
    cluster_min_members: int = Query(25, ge=10, le=200),
    same_system_km: float = Query(500.0, ge=0.0, le=1500.0),
    variant: str = _GENESIS_VARIANT_DEFAULT,
    init_time: str = None,
    merge_km: float = Query(_TCA_MERGE_DEFAULT_KM, ge=0.0, le=800.0),
    merge_overlap_h: float = Query(48.0, ge=0.0, le=168.0),
):
    """Precomputed TC-ATLAS density-peak cluster INDEX — lightweight
    cluster metadata + ensemble_mean polylines, no per-member trajectories.
    Per-member data is served by /weatherlab-genesis-cluster/{tca_id}
    when the user clicks a disturbance.

    Query params mirror the on-page Advanced clustering controls so the
    sliders still drive recomputation server-side. `variant` selects the
    1000- ('large') or 50-member ('small') ensemble; `init_time` pins a
    past cycle for run-to-run stepping."""
    now = _dt.now(timezone.utc)
    variant_n = _genesis_variant_norm(variant)
    init_time, params, clusters, dh = _tca_get_or_compute_clusters(
        grid_deg, peak_min_members, assign_radius_km,
        time_window_h, cluster_min_members, same_system_km,
        variant=variant_n, init_time=init_time,
        merge_km=merge_km, merge_overlap_h=merge_overlap_h)
    if clusters is None:
        next_eta_h = _genesis_next_cycle_eta_h(now=now, init_time=None)
        return JSONResponse(
            content={
                "model": _genesis_variant_label(variant_n),
                "variant": variant_n,
                "ensemble_size": None,
                "method": "tcatlas",
                "init_time": None,
                "clusters": [],
                "n_clusters": 0,
                "next_cycle_eta_hours": round(next_eta_h, 2)
                                        if next_eta_h is not None else None,
            },
            headers={"Cache-Control": "public, max-age=120"},
        )

    used_date, used_hour = dh
    cycle_dt = _genesis_cycle_dt(used_date, used_hour)
    cycle_age_h = (now - cycle_dt).total_seconds() / 3600.0
    next_eta_h = _genesis_next_cycle_eta_h(now=now, init_time=init_time)
    ens_size = (_genesis_variant_clusters_size(variant_n, used_date, used_hour)
                or _genesis_variant_nominal(variant_n))
    families = _tca_get_families(init_time, params, clusters, ens_size,
                                 variant=variant_n)
    fam_by_tid = {tid: f["family_id"]
                  for f in families for tid in f["cluster_ids"]}
    return JSONResponse(
        content={
            "model": _genesis_variant_label(variant_n),
            "variant": variant_n,
            "ensemble_size": _genesis_variant_clusters_size(
                variant_n, used_date, used_hour),
            "method": "tcatlas",
            "init_time": init_time,
            "params": {
                "grid_deg": params[0],
                "peak_min_members": params[1],
                "assign_radius_km": params[2],
                "time_window_h": params[3],
                "cluster_min_members": params[4],
                "same_system_km": params[5],
                "merge_km": params[6] if len(params) > 6 else 0,
                "merge_overlap_h": params[7] if len(params) > 7 else 48,
            },
            "clusters": [dict(_tca_cluster_index_view(c),
                              family_id=fam_by_tid.get(c["track_id"]))
                         for c in clusters],
            "families": families,
            "n_clusters": len(clusters),
            "cycle_age_hours": round(cycle_age_h, 2),
            "next_cycle_eta_hours": round(next_eta_h, 2)
                                    if next_eta_h is not None else None,
            "fetched_at": now.isoformat(),
        },
        headers={"Cache-Control": "public, max-age=900"},
    )


@router.get("/weatherlab-genesis-cluster/{tca_id}")
def get_weatherlab_genesis_cluster(
    tca_id: str,
    grid_deg: float = Query(3.0, ge=1.0, le=6.0),
    peak_min_members: int = Query(8, ge=2, le=100),
    assign_radius_km: float = Query(1000.0, ge=100.0, le=1500.0),
    time_window_h: float = Query(60.0, ge=6.0, le=168.0),
    cluster_min_members: int = Query(25, ge=10, le=200),
    same_system_km: float = Query(500.0, ge=0.0, le=1500.0),
    variant: str = _GENESIS_VARIANT_DEFAULT,
    init_time: str = None,
    merge_km: float = Query(_TCA_MERGE_DEFAULT_KM, ge=0.0, le=800.0),
    merge_overlap_h: float = Query(48.0, ge=0.0, le=168.0),
):
    """Full per-member trajectories for one TC-ATLAS cluster (tca-N).
    Lazy-loaded by the detail modal when the user clicks a disturbance.
    Reuses the cached cluster computation — server work is one dict
    lookup if the index endpoint has already been hit this cycle.
    `variant`/`init_time` mirror the index endpoint."""
    variant_n = _genesis_variant_norm(variant)
    init_time, params, clusters, dh = _tca_get_or_compute_clusters(
        grid_deg, peak_min_members, assign_radius_km,
        time_window_h, cluster_min_members, same_system_km,
        variant=variant_n, init_time=init_time,
        merge_km=merge_km, merge_overlap_h=merge_overlap_h)
    if clusters is None:
        raise HTTPException(status_code=404, detail="No cycle data available")
    match = next((c for c in clusters if c["track_id"] == tca_id), None)
    if match is None:
        raise HTTPException(
            status_code=404,
            detail=f"Cluster {tca_id} not found in current cycle ({init_time})")
    now = _dt.now(timezone.utc)
    next_eta_h = _genesis_next_cycle_eta_h(now=now, init_time=init_time)
    cycle_age_h = None
    used_date = used_hour = None
    if dh is not None:
        used_date, used_hour = dh
        cycle_age_h = (now - _genesis_cycle_dt(used_date, used_hour)).total_seconds() / 3600.0
    ens_size = ((_genesis_variant_clusters_size(variant_n, used_date, used_hour)
                 if used_date else None)
                or _genesis_variant_nominal(variant_n))
    families = _tca_get_families(init_time, params, clusters, ens_size,
                                 variant=variant_n)
    family = next((f for f in families if tca_id in f["cluster_ids"]), None)
    return JSONResponse(
        content={
            "model": _genesis_variant_label(variant_n),
            "variant": variant_n,
            "ensemble_size": (_genesis_variant_clusters_size(
                variant_n, used_date, used_hour)
                if used_date else None),
            "method": "tcatlas",
            "init_time": init_time,
            "track_id": tca_id,
            "display_label": match["display_label"],
            "display_short": match["display_short"],
            "n_members": match["n_members"],
            "n_members_total": match["n_members_total"],
            "fraction": match["fraction"],
            "peak_wind": match["peak_wind"],
            "peak_tau": match["peak_tau"],
            "peak_lat": match["peak_lat"],
            "peak_lon": match["peak_lon"],
            "peak_mean_tau": match["peak_mean_tau"],
            "contrib_track_ids": match["contrib_track_ids"],
            # Wave family this cluster belongs to (None when standalone):
            # sibling genesis scenarios of the same physical wave, with the
            # deduplicated union probability. See _tca_family_pass.
            "family": family,
            "members": match["members"],
            "ensemble_mean": match["ensemble_mean"],
            "cycle_age_hours": round(cycle_age_h, 2)
                                if cycle_age_h is not None else None,
            "next_cycle_eta_hours": round(next_eta_h, 2)
                                    if next_eta_h is not None else None,
            "fetched_at": now.isoformat(),
        },
        headers={"Cache-Control": "public, max-age=900"},
    )


@router.get("/weatherlab-genesis-family/{family_id}")
def get_weatherlab_genesis_family(
    family_id: str,
    grid_deg: float = Query(3.0, ge=1.0, le=6.0),
    peak_min_members: int = Query(8, ge=2, le=100),
    assign_radius_km: float = Query(1000.0, ge=100.0, le=1500.0),
    time_window_h: float = Query(60.0, ge=6.0, le=168.0),
    cluster_min_members: int = Query(25, ge=10, le=200),
    same_system_km: float = Query(500.0, ge=0.0, le=1500.0),
    variant: str = _GENESIS_VARIANT_DEFAULT,
    init_time: str = None,
    merge_km: float = Query(_TCA_MERGE_DEFAULT_KM, ge=0.0, le=800.0),
    merge_overlap_h: float = Query(48.0, ge=0.0, le=168.0),
):
    """Whole-wave-train detail: the deduplicated union member set of one
    wave family (fam-N), shaped like /weatherlab-genesis-cluster/{id} so
    the frontend's existing detail modal renders it unchanged — density
    plumes, member spaghetti, and the genesis-time histogram across the
    ENTIRE family rather than one contributing genesis cluster. The
    ensemble_mean is the family net mean (positions meaningful; do not
    present its winds as an intensity forecast)."""
    variant_n = _genesis_variant_norm(variant)
    init_time, params, clusters, dh = _tca_get_or_compute_clusters(
        grid_deg, peak_min_members, assign_radius_km,
        time_window_h, cluster_min_members, same_system_km,
        variant=variant_n, init_time=init_time,
        merge_km=merge_km, merge_overlap_h=merge_overlap_h)
    if clusters is None:
        raise HTTPException(status_code=404, detail="No cycle data available")
    now = _dt.now(timezone.utc)
    used_date = used_hour = None
    cycle_age_h = None
    if dh is not None:
        used_date, used_hour = dh
        cycle_age_h = (now - _genesis_cycle_dt(used_date, used_hour)).total_seconds() / 3600.0
    ens_size = ((_genesis_variant_clusters_size(variant_n, used_date, used_hour)
                 if used_date else None)
                or _genesis_variant_nominal(variant_n))
    families = _tca_get_families(init_time, params, clusters, ens_size,
                                 variant=variant_n)
    fam = next((f for f in families if f["family_id"] == family_id), None)
    if fam is None:
        raise HTTPException(
            status_code=404,
            detail=f"Family {family_id} not found in cycle {init_time}")
    fam_clusters = [c for c in clusters
                    if c["track_id"] in fam["cluster_ids"]]
    members = _tca_family_members(fam_clusters)
    dom = max(fam_clusters, key=lambda c: c["n_members_total"])
    contrib: dict = {}
    for c in fam_clusters:
        for tid, cnt in (c.get("contrib_track_ids") or {}).items():
            contrib[tid] = contrib.get(tid, 0) + cnt
    label = "Wave family: " + " + ".join(fam["cluster_shorts"])
    next_eta_h = _genesis_next_cycle_eta_h(now=now, init_time=init_time)
    return JSONResponse(
        content={
            "model": _genesis_variant_label(variant_n),
            "variant": variant_n,
            "ensemble_size": ens_size,
            "method": "tcatlas",
            "init_time": init_time,
            "track_id": family_id,
            "display_label": label,
            "display_short": family_id,
            "n_members": len(members),
            "n_members_total": len(members),
            "fraction": fam["union_fraction"],
            # Anchor fields from the dominant constituent so trend/anchor
            # consumers behave like a big cluster.
            "peak_wind": dom["peak_wind"],
            "peak_tau": dom["peak_tau"],
            "peak_lat": dom["peak_lat"],
            "peak_lon": dom["peak_lon"],
            "peak_mean_tau": dom["peak_mean_tau"],
            "contrib_track_ids": contrib,
            "family": fam,
            "members": members,
            "ensemble_mean": fam.get("family_mean") or {"points": []},
            "cycle_age_hours": round(cycle_age_h, 2)
                                if cycle_age_h is not None else None,
            "next_cycle_eta_hours": round(next_eta_h, 2)
                                    if next_eta_h is not None else None,
            "fetched_at": now.isoformat(),
        },
        headers={"Cache-Control": "public, max-age=900"},
    )


# ---------------------------------------------------------------------------
# DeepMind 1000-Member Large Ensemble (Intensity Distributions)
# ---------------------------------------------------------------------------

_WEATHERLAB_LARGE_BASE = (
    "https://deepmind.google.com/science/weatherlab/download/cyclones/"
    "FNV3_LARGE_ENSEMBLE"
)
_weatherlab_large_cache: dict = {}  # (date, hour) -> {"data": ..., "ts": float}
_WEATHERLAB_LARGE_CACHE_TTL = 7200  # 2 hours (CSV only changes every 6h)
_WEATHERLAB_LARGE_MISS_TTL = 600
_WEATHERLAB_LARGE_MISS = "__MISSING__"


def _fetch_weatherlab_large_csv(date_str: str, hour_str: str,
                                target_track: str | None = None) -> dict | None:
    """Fetch and parse the 1000-member ensemble CSV.

    To save memory, only parses rows matching target_track if provided.
    Returns dict keyed by track_id with per-member wind/pres arrays per tau.
    """
    cache_key = (date_str, hour_str, target_track or "ALL")
    hit = _weatherlab_cache_lookup(
        _weatherlab_large_cache, cache_key,
        _WEATHERLAB_LARGE_CACHE_TTL, _WEATHERLAB_LARGE_MISS_TTL)
    if hit is not _WL_CACHE_MISS:
        return hit   # fresh positive dict, or None for a known-missing cycle

    date_fmt = date_str.replace("-", "_")
    url = (
        f"{_WEATHERLAB_LARGE_BASE}/ensemble/paired/csv/"
        f"FNV3_LARGE_ENSEMBLE_{date_fmt}T{hour_str}_00_paired.csv"
    )

    try:
        print(f"[WeatherLab 1K] Fetching {date_str} {hour_str}z ...")
        resp = _weatherlab_http().get(url, timeout=60, stream=True)
    except Exception as e:
        # Transient — short negative cache only (see genesis fetcher).
        print(f"[WeatherLab 1K] transient fetch error "
              f"{date_str} {hour_str}z: {e}")
        _weatherlab_cache_transient(_weatherlab_large_cache, cache_key)
        return None
    if resp.status_code != 200:
        # 404 = cycle not published (full MISS TTL); other statuses short.
        _weatherlab_cache_status_miss(_weatherlab_large_cache, cache_key,
                                      resp.status_code)
        return None

    # Parse: collect per-(track, member) → list of {tau, wind, pres}
    # Then reorganise into per-track, per-tau → arrays of winds
    track_target_upper = target_track.upper() if target_track else None

    # Per-member time series: {track_id: {member_int: {tau: {wind, pres}}}}
    member_series: dict = {}
    header_seen = False
    lcmap: dict = {}

    for line in resp.iter_lines(decode_unicode=True):
        if not line or line.startswith("#"):
            continue
        if not header_seen:
            header_seen = True
            lcmap = _wl_colmap([h.strip() for h in line.split(",")])
            continue

        cols = line.split(",")
        if len(cols) < 9:
            continue

        track_id = cols[1].strip()
        if track_target_upper and track_id != track_target_upper:
            continue

        try:
            member = int(float(cols[2].strip()))
        except (ValueError, IndexError):
            continue
        # Header-name mapping (same off-by-one fix as _fetch_weatherlab_csv).
        if lcmap.get("lead_h") is not None:
            tau = _wl_cell(cols, lcmap["lead_h"])
        else:
            tau = _parse_lead_time(cols[lcmap.get("lead_str", 4)])
        if tau is None:
            continue
        wind = _wl_cell(cols, lcmap.get("wind"), 1)
        pres = _wl_cell(cols, lcmap.get("mslp"), 1)

        if track_id not in member_series:
            member_series[track_id] = {}
        if member not in member_series[track_id]:
            member_series[track_id][member] = {}
        member_series[track_id][member][tau] = {"wind": wind, "pres": pres}

    result = _wl_member_series_to_dist(member_series)

    # Cache. Exclude miss-sentinel entries from the cap so 404 probes
    # can't evict a freshly-parsed multi-MB cycle.
    _weatherlab_large_cache[cache_key] = {"data": result, "ts": time.time()}
    _weatherlab_cache_cap(_weatherlab_large_cache, 4)

    print(f"[WeatherLab 1K] Parsed {len(result)} storms, "
          f"{sum(r['n_members'] for r in result.values())} total members")
    return result


def _wl_paired_to_dist(data: dict) -> dict:
    """Build the /weatherlab-ensemble distribution payload from a parsed
    PAIRED ensemble dict (the `_fetch_weatherlab_csv` shape). Used for
    models that have no separate large-ensemble product (WNV3: 64
    members) so the storm-card histogram panels work unchanged."""
    member_series: dict = {}
    for track_id, storm in (data or {}).items():
        ms = {}
        for mkey, mval in (storm.get("members") or {}).items():
            try:
                m_int = int(mkey)
            except (TypeError, ValueError):
                continue
            ms[m_int] = {p["tau"]: {"wind": p.get("wind"), "pres": p.get("pres")}
                         for p in (mval.get("points") or [])
                         if p.get("tau") is not None}
        if ms:
            member_series[track_id] = ms
    return _wl_member_series_to_dist(member_series)


def _wl_member_series_to_dist(member_series: dict) -> dict:
    """{track: {member_int: {tau: {wind, pres}}}} -> per-track per-tau
    arrays (intensity + 12/24 h intensity change) for the histogram
    panels. Shared by the FNV3 1000-member parser and the paired-CSV
    path (WNV3)."""
    result = {}
    for track_id, members in member_series.items():
        all_taus = set()
        for m_data in members.values():
            all_taus.update(m_data.keys())
        sorted_taus = sorted(all_taus)

        # Intensity at each tau: arrays of 1000 values
        intensity = {}
        for tau in sorted_taus:
            winds = []
            pressures = []
            for m in sorted(members.keys()):
                pt = members[m].get(tau)
                if pt:
                    winds.append(pt["wind"])
                    pressures.append(pt["pres"])
                else:
                    winds.append(None)
                    pressures.append(None)
            intensity[str(int(tau))] = {"winds": winds, "pres": pressures}

        # Intensity change: dV over 12h and 24h
        change_12h = {}
        change_24h = {}
        for tau in sorted_taus:
            tau_str = str(int(tau))
            # 12h change
            prev_12 = tau - 12
            if prev_12 in all_taus:
                dv = []
                for m in sorted(members.keys()):
                    curr = members[m].get(tau)
                    prev = members[m].get(prev_12)
                    if curr and prev and curr["wind"] is not None and prev["wind"] is not None:
                        dv.append(round(curr["wind"] - prev["wind"], 1))
                    else:
                        dv.append(None)
                change_12h[tau_str] = {"dv": dv}
            # 24h change
            prev_24 = tau - 24
            if prev_24 in all_taus:
                dv = []
                for m in sorted(members.keys()):
                    curr = members[m].get(tau)
                    prev = members[m].get(prev_24)
                    if curr and prev and curr["wind"] is not None and prev["wind"] is not None:
                        dv.append(round(curr["wind"] - prev["wind"], 1))
                    else:
                        dv.append(None)
                change_24h[tau_str] = {"dv": dv}

        result[track_id] = {
            "lead_times_h": sorted_taus,
            "n_members": len(members),
            "intensity": intensity,
            "intensity_change_12h": change_12h,
            "intensity_change_24h": change_24h,
        }
    return result


@router.get("/storm/{atcf_id}/weatherlab-ensemble")
def get_storm_weatherlab_ensemble(atcf_id: str,
                                  model: str = _WL_MODEL_DEFAULT):
    """Fetch ensemble intensity distributions from WeatherLab.

    FNV3 (default): the 1000-member LARGE_ENSEMBLE. WNV3 (`model=wnv3`):
    WeatherNext 3 has no large-ensemble product, so the distributions come
    from its 64-member paired ensemble instead.

    Returns per-lead-time arrays of wind speeds and intensity changes
    for histogram rendering. Data is cached server-side so users never
    download the full 20MB CSV.
    """
    atcf_id = atcf_id.upper().strip()
    model_n = _wl_model_norm(model)

    now = _dt.now(timezone.utc)
    data = None
    used_date = None
    used_hour = None
    track_id = None
    candidates = _genesis_candidates(now=now)
    absent_key = _wl_id_absent_key("ensemble", atcf_id, model_n, candidates)
    any_data = False
    for date_str, hour_str in ([] if _wl_id_absent_hit(absent_key)
                               else candidates):
        if model_n == "wnv3":
            paired = _fetch_weatherlab_csv(date_str, hour_str, model_n)
            data = _wl_paired_to_dist(paired) if paired else None
        else:
            # Fetch ALL storms (no filter) so the full CSV is cached for all
            # subsequent per-storm requests within the TTL window.
            paired = None
            data = _fetch_weatherlab_large_csv(date_str, hour_str,
                                               target_track=None)
        if not data:
            continue
        any_data = any_data or (date_str, hour_str) == candidates[0]
        if atcf_id in data:
            track_id = atcf_id
        else:
            # The 1000-member CSV carries no positions, so resolve the
            # invest→named remap off the paired cycle (same track IDs)
            # and reuse the answer here. See _weatherlab_match_id.
            if paired is None:
                paired = _fetch_weatherlab_csv(date_str, hour_str, model_n)
            alias = _weatherlab_match_id(paired, atcf_id) if paired else None
            if alias and alias in data:
                track_id = alias
        if track_id:
            used_date = date_str
            used_hour = hour_str
            break

    if not track_id:
        if any_data:
            _wl_id_absent_mark(absent_key)
        raise HTTPException(
            status_code=404,
            detail=f"WeatherLab 1000-member data not found for {atcf_id}",
        )

    storm = data[track_id]
    init_time = used_date.replace("-", "") + used_hour

    model_label = ("DeepMind FNV3 (1000 members)" if model_n == "fnv3"
                   else _WL_MODELS[model_n]["label"]
                   + f" ({storm['n_members']} members)")
    return JSONResponse(
        content={
            "model": model_label,
            "model_key": model_n,
            "init_time": init_time,
            "track_id": track_id,
            "matched_by": "exact" if track_id == atcf_id else "invest_proximity",
            "n_members": storm["n_members"],
            "lead_times_h": storm["lead_times_h"],
            "intensity": storm["intensity"],
            "intensity_change_12h": storm["intensity_change_12h"],
            "intensity_change_24h": storm["intensity_change_24h"],
        },
        headers={"Cache-Control": "public, max-age=1800"},
    )


# ---------------------------------------------------------------------------
# GFS Analysis Shear (200–850 hPa, 200–800 km annulus, vortex-removed)
# ---------------------------------------------------------------------------
# Pulls u/v at 200 and 850 hPa from the latest available GFS 0.25° analysis
# via the NOAA NOMADS cgi-bin filter (which serves a subsetted GRIB2 byte
# stream — typically 30–50 KB for our small box × 2 vars × 2 levels), masks
# to the SHIPS-canonical 200–800 km annulus around the storm's current
# best-track position, and returns the deep-layer shear vector. Cached per
# (atcf_id, gfs_cycle) so we do at most one fetch per storm per GFS cycle.
#
# NOMADS OPeNDAP was retired in SCN25-81; the cgi-bin filter is the
# recommended replacement and remains available.

_GFS_FILTER_URL = "https://nomads.ncep.noaa.gov/cgi-bin/filter_gfs_0p25.pl"
_GFS_LATENCY_HOURS = 4.0       # NOMADS typically posts ~3.5h after cycle time
_SHEAR_INNER_KM = 200.0        # SHIPS annulus inner radius
_SHEAR_OUTER_KM = 800.0        # SHIPS annulus outer radius
# χ_m (600 hPa mid-trop entropy deficit) per Tang & Emanuel (2012)
# "Calculation from Gridded Data": the SATURATION entropy s*_m is averaged
# over an inner 0–100 km disc, while the ENVIRONMENTAL entropy s_m is
# averaged over a 100–300 km annulus. Two distinct regions, NOT the
# 200–800 km shear ring (which samples a much drier outer air mass).
_CHI_DISC_KM = 100.0           # 0–100 km disc (s*_m saturation)
_CHI_INNER_KM = 100.0          # 100–300 km annulus (environmental s_m + boundary s_b)
_CHI_OUTER_KM = 300.0
_SHEAR_BOX_DEG = 9.0           # subset half-width in degrees (lat ~1000 km buffer)
_SHEAR_CACHE_TTL = 6 * 3600    # 6 hours; one GFS cycle
# Bumped to env-v3 after the env-profile + Helmholtz merge: payload
# combines the SHIPS deep-layer summary, the full vertical profile
# (u, v, T, RH, q at every level for Skew-T + shear-vs-pressure),
# and supports the Davis-Ahijevych Helmholtz method as an opt-in.
# Cache key includes method + params so SHIPS, env-profile, and
# Helmholtz-tuned variants don't cross-pollinate.
_SHEAR_CACHE_VER = "env-v7"   # v7: χ_m denominator s_b now from the ENVIRONMENTAL
                              #     annulus (T&E 2012 eq.2 air-sea disequilibrium ~ PI),
                              #     not the near-saturated inner disc that inflated χ_m
                              #     for intense TCs (Cat-5 1.49). Invalidates v6.
                              # v6: REVERT v5 — χ_m s*_m is the inner-0-100km-disc
                              #     saturation entropy (T&E 2012 supp gridded calc).
                              # v4: payload carries chi_inputs + ventilation (VI)
_shear_mem_cache: dict = {}    # (atcf_id, cycle_iso, params_key) → {data, ts}
_shear_mem_lock = threading.Lock()
_SHEAR_MEM_MAX = 200

# Davis & Ahijevych (2008) Helmholtz-decomposition defaults. The paper used
# 900-200 hPa shear over a 5400 km domain with the disturbance mask at
# r ≤ 900 km. We default the mask radius to 500 km (a more "storm-felt"
# scale) but keep the layer + evaluation at storm-center per the paper.
_DA_LAYER_LOWER_HPA = 900
_DA_LAYER_UPPER_HPA = 200
_DA_DEFAULT_MASK_KM = 500.0    # disturbance mask: zero div/vort outside this
_DA_DEFAULT_EVAL_KM = 500.0    # evaluation radius: 0–eval_km area-mean of env shear

# Standard pressure levels we pull for the env profile + Skew-T.
# Includes 900 (Davis-Ahijevych) and 850 (SHIPS) so a single GRIB
# fetch services every supported method. ~400 KB GRIB2 for a 9° box.
_GFS_PROFILE_LEVELS = [1000, 925, 900, 850, 700, 600, 500, 400, 300, 250, 200, 150, 100]


def _latest_available_gfs_cycle() -> tuple[str, str]:
    """Return the latest GFS analysis cycle that should be available on NOMADS.

    GFS cycles at 00/06/12/18 UTC; allow ~4h for NOMADS to publish. Returns
    (YYYYMMDD, HH) strings.
    """
    now = _dt.now(timezone.utc) - timedelta(hours=_GFS_LATENCY_HOURS)
    cyc_hour = (now.hour // 6) * 6
    cyc_dt = now.replace(hour=cyc_hour, minute=0, second=0, microsecond=0)
    return cyc_dt.strftime("%Y%m%d"), f"{cyc_hour:02d}"


def _haversine_km(lat1: float, lon1: float, lat2: float, lon2: float) -> float:
    """Great-circle distance in kilometers (vectorizable when given numpy arrays)."""
    import numpy as np
    R = 6371.0
    lat1r = np.radians(lat1); lat2r = np.radians(lat2)
    dlat = np.radians(lat2 - lat1)
    dlon = np.radians(lon2 - lon1)
    # Wrap longitude difference to ±π for dateline safety
    dlon = np.where(dlon > np.pi, dlon - 2 * np.pi, dlon)
    dlon = np.where(dlon < -np.pi, dlon + 2 * np.pi, dlon)
    a = np.sin(dlat / 2) ** 2 + np.cos(lat1r) * np.cos(lat2r) * np.sin(dlon / 2) ** 2
    return 2 * R * np.arcsin(np.minimum(np.sqrt(a), 1.0))


def _gcs_get_shear(atcf_id: str, cycle_iso: str,
                   params_key: str = "ships") -> Optional[dict]:
    """Read a cached shear result from GCS, if present and fresh.

    params_key encodes method + tunables so different invocations don't
    cross-pollinate (e.g. helmholtz with mask_km=500 vs mask_km=900).
    """
    bucket = _get_rt_gcs_bucket()
    if bucket is None:
        return None
    blob_name = (
        f"shear/{_SHEAR_CACHE_VER}/{atcf_id.upper()}/"
        f"{cycle_iso}_{params_key}.json"
    )
    try:
        blob = bucket.blob(blob_name)
        if not blob.exists():
            return None
        return json.loads(blob.download_as_text(timeout=15))
    except Exception as e:
        logger.debug(f"GCS shear get failed for {atcf_id} {cycle_iso} {params_key}: {e}")
        return None


def _gcs_put_shear(atcf_id: str, cycle_iso: str, payload: dict,
                   params_key: str = "ships") -> None:
    """Write shear result to GCS (fire-and-forget)."""
    bucket = _get_rt_gcs_bucket()
    if bucket is None:
        return
    blob_name = (
        f"shear/{_SHEAR_CACHE_VER}/{atcf_id.upper()}/"
        f"{cycle_iso}_{params_key}.json"
    )
    try:
        blob = bucket.blob(blob_name)
        blob.upload_from_string(
            json.dumps(payload), content_type="application/json"
        )
    except Exception as e:
        logger.debug(f"GCS shear put failed for {atcf_id} {cycle_iso} {params_key}: {e}")


def _gcs_get_ocean(atcf_id: str, day_iso: str) -> Optional[dict]:
    """Read a cached ocean (SST/OHC) result from GCS, if present."""
    bucket = _get_rt_gcs_bucket()
    if bucket is None:
        return None
    blob_name = f"ocean/{_OCEAN_CACHE_VER}/{atcf_id.upper()}/{day_iso}.json"
    try:
        blob = bucket.blob(blob_name)
        if not blob.exists():
            return None
        return json.loads(blob.download_as_text(timeout=15))
    except Exception as e:
        logger.debug(f"GCS ocean get failed for {atcf_id} {day_iso}: {e}")
        return None


def _gcs_put_ocean(atcf_id: str, day_iso: str, payload: dict) -> None:
    """Write an ocean (SST/OHC) result to GCS (fire-and-forget)."""
    bucket = _get_rt_gcs_bucket()
    if bucket is None:
        return
    blob_name = f"ocean/{_OCEAN_CACHE_VER}/{atcf_id.upper()}/{day_iso}.json"
    try:
        bucket.blob(blob_name).upload_from_string(
            json.dumps(payload), content_type="application/json"
        )
    except Exception as e:
        logger.debug(f"GCS ocean put failed for {atcf_id} {day_iso}: {e}")


def _fetch_gfs_grib2(slat: float, slon360: float, date_str: str, hour_str: str,
                     levels: Optional[list] = None,
                     vars_: Optional[list] = None) -> Optional[bytes]:
    """Pull a GRIB2 slice from the NOMADS cgi-bin filter covering pressure-
    level u/v/T/RH (defaults) over a ~9° box around the storm.

    Defaults serve every supported shear method out of one fetch:
      * SHIPS deep-layer (200 ↔ 850)
      * Davis-Ahijevych Helmholtz (200 ↔ 900)
      * Full env-profile + Skew-T (all 12 levels)
    so we never round-trip GFS twice for the same storm/cycle.

    `levels` and `vars_` overrides are available for callers that want
    a smaller/cheaper subset. Returns raw GRIB2 bytes or None on failure.
    The cgi-bin filter may return an HTML error page instead of GRIB2 if
    the cycle isn't yet published; we detect that by checking the magic
    bytes.
    """
    import requests as _req

    if not levels:
        levels = list(_GFS_PROFILE_LEVELS)
    if not vars_:
        vars_ = ["UGRD", "VGRD", "TMP", "RH"]

    box = _SHEAR_BOX_DEG
    top = min(89.0, slat + box)
    bot = max(-89.0, slat - box)
    # cgi-bin uses 0–360 lon convention. Split-fetch over the dateline if
    # needed and concat the bytes (the GRIB format is a sequence of
    # self-contained messages, so concatenation is valid).
    lon_lo = slon360 - box
    lon_hi = slon360 + box

    def _one_fetch(left: float, right: float) -> Optional[bytes]:
        # Build (varname, level) cross-product as repeated query params.
        # cgi-bin filter accepts each var_X=on and lev_X_mb=on as on/off
        # toggles; the filter then emits all (var × level) pairs that
        # exist in the source GRIB2. Use a list-of-tuples (not dict) so
        # multiple lev_X_mb=on params survive urlencoding.
        params = [
            ("dir", f"/gfs.{date_str}/{hour_str}/atmos"),
            ("file", f"gfs.t{hour_str}z.pgrb2.0p25.f000"),
        ]
        for v in vars_:
            params.append((f"var_{v}", "on"))
        for L in levels:
            params.append((f"lev_{int(L)}_mb", "on"))
        params += [
            ("subregion", ""),
            ("toplat",    f"{top:.2f}"),
            ("leftlon",   f"{left:.2f}"),
            ("rightlon",  f"{right:.2f}"),
            ("bottomlat", f"{bot:.2f}"),
        ]
        try:
            r = _req.get(_GFS_FILTER_URL, params=params, timeout=45,
                         headers={"User-Agent": "TC-ATLAS/1.0"})
            if r.status_code != 200:
                logger.warning(f"[env] cgi-bin HTTP {r.status_code}")
                return None
            data = r.content
            if not data.startswith(b"GRIB"):
                # cgi-bin sometimes returns an HTML 200 with an error
                # message body when the file isn't yet on disk.
                logger.warning(
                    f"[env] non-GRIB response for {date_str} {hour_str}z "
                    f"({len(data)} bytes); first 80: {data[:80]!r}"
                )
                return None
            return data
        except Exception as e:
            logger.warning(f"[env] cgi-bin fetch failed: {e}")
            return None

    if lon_lo < 0 or lon_hi > 360:
        a = _one_fetch(lon_lo % 360.0, 359.75)
        b = _one_fetch(0.0, lon_hi % 360.0)
        if a is None or b is None:
            return None
        return a + b
    return _one_fetch(lon_lo, lon_hi)


def _compute_gfs_shear(lat: float, lon: float, date_str: str, hour_str: str) -> Optional[dict]:
    """Pull GFS GRIB2, vortex-mask, return shear dict. None on any failure."""
    import os as _os
    import tempfile
    import numpy as np
    import xarray as xr

    slon360 = lon % 360.0
    slat = lat

    grib_bytes = _fetch_gfs_grib2(slat, slon360, date_str, hour_str)
    if grib_bytes is None:
        return None

    # cfgrib reads from a real file on disk; use a temp file (small, ~50KB).
    tmp_dir = tempfile.mkdtemp(prefix="tcatlas_shear_")
    grib_path = _os.path.join(tmp_dir, "gfs_uv.grib2")
    try:
        with open(grib_path, "wb") as f:
            f.write(grib_bytes)
        try:
            ds = xr.open_dataset(grib_path, engine="cfgrib",
                                 backend_kwargs={"indexpath": ""})
        except Exception as e:
            logger.warning(f"[shear] cfgrib open failed: {e}")
            return None

        try:
            # cfgrib names: u, v, t (Kelvin), r (RH %) all on isobaricInhPa.
            # NB: `ds.get('u') or ds.get('U')` looks idiomatic but is wrong:
            # `or` evaluates the first operand's truthiness, and an
            # xarray.DataArray with >1 element raises
            # `ValueError: The truth value of an array with more than one
            # element is ambiguous` instead of returning the array.
            # Use explicit membership checks.
            u_var = ds["u"] if "u" in ds else (ds["U"] if "U" in ds else None)
            v_var = ds["v"] if "v" in ds else (ds["V"] if "V" in ds else None)
            t_var = ds["t"] if "t" in ds else (ds["T"] if "T" in ds else None)
            r_var = ds["r"] if "r" in ds else (ds["R"] if "R" in ds else None)  # RH %
            if u_var is None or v_var is None:
                logger.warning(f"[env] u/v missing; vars: {list(ds.data_vars)}")
                return None

            lev_name = "isobaricInhPa" if "isobaricInhPa" in u_var.dims else "level"
            lat_name = "latitude" if "latitude" in u_var.dims else "lat"
            lon_name = "longitude" if "longitude" in u_var.dims else "lon"

            lat_vals = u_var[lat_name].values
            lon_vals = u_var[lon_name].values
            lon_vals_360 = np.where(lon_vals < 0, lon_vals + 360.0, lon_vals)
            lats_g, lons_g = np.meshgrid(lat_vals, lon_vals_360, indexing="ij")
            dist_km = _haversine_km(slat, slon360, lats_g, lons_g)
            mask = (dist_km >= _SHEAR_INNER_KM) & (dist_km <= _SHEAR_OUTER_KM)
            n_pts = int(mask.sum())
            if n_pts < 8:
                logger.warning(f"[env] mask too sparse: {n_pts} pts for {slat},{slon360}")
                return None

            def _avg2d(da):
                arr = np.asarray(da.values)
                while arr.ndim > 2:
                    arr = arr[0]
                vals = arr[mask]
                vals = vals[np.isfinite(vals)]
                return float(vals.mean()) if vals.size else float("nan")

            # Build the per-level annular profile. cfgrib presents the levels
            # in source order (which the GFS GRIB happens to emit top-down,
            # i.e. 100 → 1000); we sort descending pressure for a tidy profile.
            levs_grib = list(u_var[lev_name].values)
            order = sorted(range(len(levs_grib)), key=lambda i: -levs_grib[i])
            plev_sorted = [int(levs_grib[i]) for i in order]
            u_prof = []; v_prof = []; t_prof = []; rh_prof = []
            for i in order:
                u_prof.append(round(_avg2d(u_var.isel({lev_name: i})), 2))
                v_prof.append(round(_avg2d(v_var.isel({lev_name: i})), 2))
                t_prof.append(round(_avg2d(t_var.isel({lev_name: i})), 2)
                              if t_var is not None else None)
                rh_prof.append(round(_avg2d(r_var.isel({lev_name: i})), 1)
                               if r_var is not None else None)

            # Pull deep-layer summary from the same profile so 850→200 hPa
            # always agrees with the levels we display in the Skew-T.
            def _at(level):
                if level not in plev_sorted:
                    return None, None
                k = plev_sorted.index(level)
                return u_prof[k], v_prof[k]
            u850a, v850a = _at(850)
            u200a, v200a = _at(200)
            if any(x is None or not np.isfinite(x)
                   for x in (u200a, v200a, u850a, v850a)):
                logger.warning("[env] missing 200/850 hPa in profile")
                return None

            du_ms = u200a - u850a
            dv_ms = v200a - v850a
            mag_ms = float(np.sqrt(du_ms ** 2 + dv_ms ** 2))
            hdg = float((np.degrees(np.arctan2(du_ms, dv_ms)) + 360.0) % 360.0)

            # Convert RH → specific humidity (q, kg/kg) for skewt.js so we
            # don't have to teach it RH semantics. Bolton/Tetens for es;
            # q = ε e / (p - 0.378 e). ε = Rd/Rv = 0.622.
            q_prof = []
            for k, pHpa in enumerate(plev_sorted):
                if t_prof[k] is None or rh_prof[k] is None:
                    q_prof.append(None); continue
                tC = t_prof[k] - 273.15
                es = 6.112 * np.exp(17.67 * tC / (tC + 243.5))
                e = max(0.0, (rh_prof[k] / 100.0) * es)
                q = 0.622 * e / max(pHpa - 0.378 * e, 1e-3)
                q_prof.append(round(float(q), 6))

            # ── χ_m inner-annulus (100–300 km) T/q for the ventilation
            #    index. Averaged over a DIFFERENT (near-core, moister) ring
            #    than the 200–800 km shear annulus above. T/q at 1000 hPa
            #    (boundary) and 700 hPa (mid-trop), the two levels the
            #    Bryan-entropy χ_m uses.
            disc_mask = dist_km <= _CHI_DISC_KM
            annulus_mask = (dist_km >= _CHI_INNER_KM) & (dist_km <= _CHI_OUTER_KM)

            def _tq_masked(pHpa, m):
                if (pHpa not in plev_sorted) or t_var is None or r_var is None:
                    return None, None
                gi = order[plev_sorted.index(pHpa)]   # original grib level index

                def _avg(da):
                    arr = np.asarray(da.values)
                    while arr.ndim > 2:
                        arr = arr[0]
                    vals = arr[m]
                    vals = vals[np.isfinite(vals)]
                    return float(vals.mean()) if vals.size else float("nan")

                tK = _avg(t_var.isel({lev_name: gi}))
                rh = _avg(r_var.isel({lev_name: gi}))
                if not (np.isfinite(tK) and np.isfinite(rh)):
                    return None, None
                tC = tK - 273.15
                es = 6.112 * np.exp(17.67 * tC / (tC + 243.5))
                e = max(0.0, (rh / 100.0) * es)
                q = 0.622 * e / max(pHpa - 0.378 * e, 1e-3)
                return round(float(tK), 2), round(float(q), 6)

            # s*_m (mid-trop saturation) from the inner 0-100 km disc (the
            # saturated warm core); s_m (environmental mid-trop) from the 100-300
            # km annulus. s_b (boundary layer) for the DENOMINATOR's air-sea
            # disequilibrium comes from the ENVIRONMENTAL annulus, NOT the disc:
            # Tang & Emanuel (2012) eq. 2 evaluates the denominator as the air-sea
            # disequilibrium (~ PI) — an ambient quantity. The storm's own inner-
            # core boundary layer is near-saturated (warm, ~96% RH), which
            # collapses the disequilibrium and inflates χ_m for intense TCs (Cat-5
            # Bavi read 1.49). Annular s_b restores it (~0.4-0.5). See the VI memo.
            t_b_k, q_b = _tq_masked(1000, annulus_mask)
            t_m_sat_k, _ = _tq_masked(600, disc_mask)
            t_m_env_k, q_m_env = _tq_masked(600, annulus_mask)

            return {
                # Existing summary fields (unchanged contract).
                "magnitude_ms": round(mag_ms, 2),
                "magnitude_kt": round(mag_ms * 1.94384, 1),
                "heading_deg": round(hdg, 1),
                "du_ms": round(du_ms, 2),
                "dv_ms": round(dv_ms, 2),
                "u200_ms": round(u200a, 2),
                "v200_ms": round(v200a, 2),
                "u850_ms": round(u850a, 2),
                "v850_ms": round(v850a, 2),
                "annulus_km": [_SHEAR_INNER_KM, _SHEAR_OUTER_KM],
                "layer_hpa": [850, 200],
                "n_grid_points": n_pts,
                # New profile fields — annular-mean vertical structure
                # for shear-vs-pressure plots and an environmental Skew-T.
                "profile": {
                    "plev_hpa": plev_sorted,
                    "u_ms":     u_prof,
                    "v_ms":     v_prof,
                    "t_k":      t_prof,
                    "rh_pct":   rh_prof,
                    "q_kgkg":   q_prof,
                },
                # χ_m inner-annulus (100–300 km) inputs for the ventilation
                # index — consumed by favorability.compute_vi at the endpoint.
                "chi_inputs": {
                    "disc_km": _CHI_DISC_KM,
                    "annulus_km": [_CHI_INNER_KM, _CHI_OUTER_KM],
                    "mid_hpa": 600,
                    "t_b_k": t_b_k, "q_b": q_b,             # 1000 hPa boundary (annulus/env)
                    "t_m_sat_k": t_m_sat_k,                 # 600 hPa saturation (disc)
                    "t_m_env_k": t_m_env_k, "q_m_env": q_m_env,  # 600 hPa env (annulus)
                    "n_disc_points": int(disc_mask.sum()),
                    "n_annulus_points": int(annulus_mask.sum()),
                },
            }
        finally:
            try:
                ds.close()
            except Exception:
                pass
    except Exception as e:
        logger.warning(f"[shear] computation failed: {e}")
        return None
    finally:
        try:
            import shutil
            shutil.rmtree(tmp_dir, ignore_errors=True)
        except Exception:
            pass


def _compute_gfs_helmholtz_shear(
    lat: float,
    lon: float,
    date_str: str,
    hour_str: str,
    mask_km: float = _DA_DEFAULT_MASK_KM,
    eval_km: float = _DA_DEFAULT_EVAL_KM,
    lower_hpa: int = _DA_LAYER_LOWER_HPA,
    upper_hpa: int = _DA_LAYER_UPPER_HPA,
) -> Optional[dict]:
    """Davis & Ahijevych (2008) environmental shear via Helmholtz decomposition.

    Procedure (paper's eqs. 1–4):
      1. Compute total deep-layer shear field Δv = v(200) − v(900) on the
         GFS grid surrounding the storm.
      2. Compute differential divergence δ = ∂Δu/∂x + ∂Δv/∂y and
         differential vorticity ζ = ∂Δv/∂x − ∂Δu/∂y via central differences.
      3. Mask both to zero outside `mask_km` from the storm center —
         keeps only the disturbance contribution (paper used 900 km).
      4. Solve ∇²ψ = ζ_masked and ∇²χ = δ_masked with homogeneous
         Dirichlet BCs (ψ = χ = 0 on box edges) via DST-I — exact O(N² log N)
         solver for the discrete Laplacian on a uniform grid.
      5. Reconstruct disturbance shear:
            Δv_ψ = (-∂ψ/∂y, +∂ψ/∂x)   (rotational, vortex)
            Δv_χ = (+∂χ/∂x, +∂χ/∂y)   (irrotational, outflow/inflow)
      6. Environmental shear = total − Δv_ψ − Δv_χ.
      7. Report the env shear at the storm-center grid cell AND
         area-averaged over 0–`eval_km` (paper-equivalent "storm-felt" mean).

    Returns None on any failure (fetch, GRIB parse, sparse mask).
    """
    import os as _os
    import tempfile
    import numpy as np
    import xarray as xr
    try:
        from scipy.fft import dstn, idstn
    except Exception as e:
        logger.warning(f"[helmholtz] scipy.fft.dstn unavailable: {e}")
        return None

    slon360 = lon % 360.0
    slat = lat
    grib_bytes = _fetch_gfs_grib2(
        slat, slon360, date_str, hour_str,
        levels=[lower_hpa, upper_hpa],
    )
    if grib_bytes is None:
        return None

    tmp_dir = tempfile.mkdtemp(prefix="tcatlas_helm_")
    grib_path = _os.path.join(tmp_dir, "gfs_uv.grib2")
    try:
        with open(grib_path, "wb") as f:
            f.write(grib_bytes)
        try:
            ds = xr.open_dataset(grib_path, engine="cfgrib",
                                 backend_kwargs={"indexpath": ""})
        except Exception as e:
            logger.warning(f"[helmholtz] cfgrib open failed: {e}")
            return None

        try:
            # NB: `ds.get('u') or ds.get('U')` looks idiomatic but is wrong:
            # `or` evaluates the first operand's truthiness, and an
            # xarray.DataArray with >1 element raises
            # `ValueError: The truth value of an array with more than one
            # element is ambiguous` instead of returning the array.
            # Use explicit membership checks.
            u_var = ds["u"] if "u" in ds else (ds["U"] if "U" in ds else None)
            v_var = ds["v"] if "v" in ds else (ds["V"] if "V" in ds else None)
            if u_var is None or v_var is None:
                logger.warning(f"[helmholtz] u/v missing; vars: {list(ds.data_vars)}")
                return None

            lev_name = "isobaricInhPa" if "isobaricInhPa" in u_var.dims else "level"
            lat_name = "latitude" if "latitude" in u_var.dims else "lat"
            lon_name = "longitude" if "longitude" in u_var.dims else "lon"

            u_lo = u_var.sel({lev_name: lower_hpa}, method="nearest").values
            v_lo = v_var.sel({lev_name: lower_hpa}, method="nearest").values
            u_up = u_var.sel({lev_name: upper_hpa}, method="nearest").values
            v_up = v_var.sel({lev_name: upper_hpa}, method="nearest").values
            lat_v = np.asarray(u_var[lat_name].values)
            lon_v = np.asarray(u_var[lon_name].values)
            lon_v360 = np.where(lon_v < 0, lon_v + 360.0, lon_v)

            # Squeeze any extra leading dims (some cfgrib variants keep
            # singleton time/step axes after .sel).
            for arr in (u_lo, v_lo, u_up, v_up):
                pass  # arrays are already 2D after .sel().values
            while u_lo.ndim > 2: u_lo = u_lo[0]
            while v_lo.ndim > 2: v_lo = v_lo[0]
            while u_up.ndim > 2: u_up = u_up[0]
            while v_up.ndim > 2: v_up = v_up[0]

            # Ensure rows are sorted by ASCENDING latitude so that ∂/∂y is
            # northward-positive. cfgrib often returns lat descending.
            if len(lat_v) >= 2 and lat_v[1] < lat_v[0]:
                lat_v = lat_v[::-1]
                u_lo = u_lo[::-1, :]; v_lo = v_lo[::-1, :]
                u_up = u_up[::-1, :]; v_up = v_up[::-1, :]

            # Local Cartesian projection. cos(slat) for the lon-stride; valid
            # for our small box even at moderate lats. R in METERS so dx/dy
            # come out in meters (∇² will be in 1/m²).
            R_m = 6371.0e3
            cos_lat0 = float(np.cos(np.radians(slat)))
            dy = R_m * np.radians(abs(lat_v[1] - lat_v[0]))
            dx = R_m * cos_lat0 * np.radians(abs(lon_v360[1] - lon_v360[0]))
            Ny, Nx = u_lo.shape
            box_km = max(Nx * dx, Ny * dy) / 1000.0

            # Total deep-layer shear field (Δu, Δv = upper − lower).
            du = u_up - u_lo
            dv = v_up - v_lo

            # Differential divergence + vorticity (central differences,
            # zero at edges since we use [1:-1] slicing).
            div = np.zeros_like(du)
            vort = np.zeros_like(du)
            div[:, 1:-1] = (du[:, 2:] - du[:, :-2]) / (2 * dx)
            div[1:-1, :] += (dv[2:, :] - dv[:-2, :]) / (2 * dy)
            vort[:, 1:-1] = (dv[:, 2:] - dv[:, :-2]) / (2 * dx)
            vort[1:-1, :] -= (du[2:, :] - du[:-2, :]) / (2 * dy)

            # Disturbance mask: zero δ, ζ outside mask_km from storm.
            lats_g, lons_g = np.meshgrid(lat_v, lon_v360, indexing="ij")
            dist = _haversine_km(slat, slon360, lats_g, lons_g)
            mask_in = dist <= mask_km
            n_in = int(mask_in.sum())
            if n_in < 8:
                logger.warning(f"[helmholtz] mask too sparse: {n_in} pts")
                return None
            div_m = np.where(mask_in, div, 0.0)
            vort_m = np.where(mask_in, vort, 0.0)

            # Solve Poisson via DST-I. Eigenvalues of the discrete Laplacian
            # on Nx×Ny INTERIOR points with homogeneous Dirichlet BCs:
            #   λ_pq = -[2(1-cos(πp/(Nx+1)))/dx² + 2(1-cos(πq/(Ny+1)))/dy²]
            # so ψ_t = vort_t / λ → ψ = idstn(ψ_t).
            def _poisson(rhs, dx_, dy_):
                ny, nx = rhs.shape
                ip = np.arange(1, ny + 1)
                jp = np.arange(1, nx + 1)
                ly = 2 * (1 - np.cos(np.pi * ip / (ny + 1))) / (dy_ ** 2)
                lx = 2 * (1 - np.cos(np.pi * jp / (nx + 1))) / (dx_ ** 2)
                Lx, Ly = np.meshgrid(lx, ly)
                eig = -(Lx + Ly)
                rhs_t = dstn(rhs, type=1, norm="ortho")
                phi_t = rhs_t / eig
                return idstn(phi_t, type=1, norm="ortho")

            psi = _poisson(vort_m, dx, dy)
            chi = _poisson(div_m, dx, dy)

            # Disturbance components from gradients.
            u_psi = np.zeros_like(psi); v_psi = np.zeros_like(psi)
            u_chi = np.zeros_like(chi); v_chi = np.zeros_like(chi)
            u_psi[1:-1, :] = -(psi[2:, :] - psi[:-2, :]) / (2 * dy)
            v_psi[:, 1:-1] =  (psi[:, 2:] - psi[:, :-2]) / (2 * dx)
            u_chi[:, 1:-1] =  (chi[:, 2:] - chi[:, :-2]) / (2 * dx)
            v_chi[1:-1, :] =  (chi[2:, :] - chi[:-2, :]) / (2 * dy)
            u_dist = u_psi + u_chi
            v_dist = v_psi + v_chi

            # Environmental shear field.
            u_env = du - u_dist
            v_env = dv - v_dist

            # Storm-center grid-cell value (paper convention).
            ic = int(np.argmin(np.abs(lat_v - slat)))
            jc = int(np.argmin(np.abs(lon_v360 - slon360)))
            u_env_ctr = float(u_env[ic, jc])
            v_env_ctr = float(v_env[ic, jc])

            # 0–eval_km area-mean (a useful "storm-felt" scalar summary).
            eval_mask = dist <= eval_km
            n_eval = int(eval_mask.sum())
            u_env_avg = float(np.nanmean(u_env[eval_mask])) if n_eval else float("nan")
            v_env_avg = float(np.nanmean(v_env[eval_mask])) if n_eval else float("nan")

            mag_ms = float(np.sqrt(u_env_avg ** 2 + v_env_avg ** 2))
            hdg = float((np.degrees(np.arctan2(u_env_avg, v_env_avg)) + 360.0) % 360.0)

            # Diagnostic: compare against the storm-disturbance magnitude
            # (how much the Helmholtz subtraction "took out").
            u_dist_avg = float(np.nanmean(u_dist[eval_mask]))
            v_dist_avg = float(np.nanmean(v_dist[eval_mask]))
            mag_dist = float(np.sqrt(u_dist_avg ** 2 + v_dist_avg ** 2))

            return {
                "magnitude_ms": round(mag_ms, 2),
                "magnitude_kt": round(mag_ms * 1.94384, 1),
                "heading_deg": round(hdg, 1),
                "du_ms": round(u_env_avg, 2),
                "dv_ms": round(v_env_avg, 2),
                # Center-cell value (paper's reporting convention).
                "u_env_center_ms": round(u_env_ctr, 2),
                "v_env_center_ms": round(v_env_ctr, 2),
                "magnitude_center_ms": round(float(np.sqrt(u_env_ctr**2 + v_env_ctr**2)), 2),
                "magnitude_center_kt": round(float(np.sqrt(u_env_ctr**2 + v_env_ctr**2)) * 1.94384, 1),
                # How much of the original shear was attributed to the storm.
                "disturbance_magnitude_ms": round(mag_dist, 2),
                "disturbance_magnitude_kt": round(mag_dist * 1.94384, 1),
                # Method parameters (echoed for audit).
                "method": "helmholtz",
                "layer_hpa": [lower_hpa, upper_hpa],
                "mask_km": mask_km,
                "eval_km": eval_km,
                "domain_km": round(box_km, 0),
                "n_grid_points_mask": n_in,
                "n_grid_points_eval": n_eval,
            }
        finally:
            try:
                ds.close()
            except Exception:
                pass
    except Exception as e:
        logger.warning(f"[helmholtz] computation failed: {e}")
        return None
    finally:
        try:
            import shutil
            shutil.rmtree(tmp_dir, ignore_errors=True)
        except Exception:
            pass


# Shear-profile axes: layer BOTTOM (x) and TOP (y) candidate pressures.
# A cell (bottom, top) is the Helmholtz env shear for that layer; only
# valid where top < bottom (top is the lower-pressure / higher-altitude
# end). Drawn as a 2D heatmap on the storm page.
_SHEAR_PROFILE_BOTTOMS = [900, 850, 700, 500, 400, 300]
_SHEAR_PROFILE_TOPS    = [850, 700, 500, 400, 300, 250, 200, 150]


def _load_gfs_uv_levels(slat: float, slon360: float, date_str: str,
                        hour_str: str, levels: list):
    """Fetch GFS u/v at the given pressure levels around the storm in ONE
    GRIB request and return oriented (ascending-lat) 2D fields plus grid
    metadata shared across layer pairs. Returns (fields, meta) where
    fields = {level_hpa: (u2d, v2d)} and meta carries the haversine
    distance grid (km), grid spacing dx/dy (m), storm-center indices
    ic/jc, and box_km. None on failure.
    """
    import os as _os
    import tempfile
    import numpy as np
    import xarray as xr

    grib_bytes = _fetch_gfs_grib2(
        slat, slon360, date_str, hour_str,
        levels=list(levels), vars_=["UGRD", "VGRD"],
    )
    if grib_bytes is None:
        return None

    tmp_dir = tempfile.mkdtemp(prefix="tcatlas_helmprof_")
    grib_path = _os.path.join(tmp_dir, "gfs_uv.grib2")
    try:
        with open(grib_path, "wb") as f:
            f.write(grib_bytes)
        try:
            ds = xr.open_dataset(grib_path, engine="cfgrib",
                                 backend_kwargs={"indexpath": ""})
        except Exception as e:
            logger.warning(f"[helmprof] cfgrib open failed: {e}")
            return None
        try:
            u_var = ds["u"] if "u" in ds else (ds["U"] if "U" in ds else None)
            v_var = ds["v"] if "v" in ds else (ds["V"] if "V" in ds else None)
            if u_var is None or v_var is None:
                logger.warning(f"[helmprof] u/v missing; vars: {list(ds.data_vars)}")
                return None
            lev_name = "isobaricInhPa" if "isobaricInhPa" in u_var.dims else "level"
            lat_name = "latitude" if "latitude" in u_var.dims else "lat"
            lon_name = "longitude" if "longitude" in u_var.dims else "lon"
            lat_v = np.asarray(u_var[lat_name].values)
            lon_v = np.asarray(u_var[lon_name].values)
            lon_v360 = np.where(lon_v < 0, lon_v + 360.0, lon_v)
            flip = len(lat_v) >= 2 and lat_v[1] < lat_v[0]
            if flip:
                lat_v = lat_v[::-1]

            fields = {}
            for L in levels:
                try:
                    u2 = u_var.sel({lev_name: L}, method="nearest").values
                    v2 = v_var.sel({lev_name: L}, method="nearest").values
                except Exception:
                    continue
                while u2.ndim > 2:
                    u2 = u2[0]
                while v2.ndim > 2:
                    v2 = v2[0]
                if flip:
                    u2 = u2[::-1, :]
                    v2 = v2[::-1, :]
                fields[int(L)] = (np.asarray(u2, dtype=float),
                                  np.asarray(v2, dtype=float))
            if not fields:
                return None

            R_m = 6371.0e3
            cos_lat0 = float(np.cos(np.radians(slat)))
            dy = R_m * np.radians(abs(lat_v[1] - lat_v[0]))
            dx = R_m * cos_lat0 * np.radians(abs(lon_v360[1] - lon_v360[0]))
            Ny, Nx = next(iter(fields.values()))[0].shape
            box_km = max(Nx * dx, Ny * dy) / 1000.0
            lats_g, lons_g = np.meshgrid(lat_v, lon_v360, indexing="ij")
            dist = _haversine_km(slat, slon360, lats_g, lons_g)
            ic = int(np.argmin(np.abs(lat_v - slat)))
            jc = int(np.argmin(np.abs(lon_v360 - slon360)))
            return fields, {
                "dx": dx, "dy": dy, "dist": dist,
                "ic": ic, "jc": jc, "box_km": box_km,
            }
        finally:
            try:
                ds.close()
            except Exception:
                pass
    except Exception as e:
        logger.warning(f"[helmprof] load failed: {e}")
        return None
    finally:
        try:
            import shutil
            shutil.rmtree(tmp_dir, ignore_errors=True)
        except Exception:
            pass


def _helmholtz_env_shear_pair(u_lo, v_lo, u_up, v_up, dist, dx, dy,
                              ic, jc, mask_km, eval_km):
    """Davis & Ahijevych (2008) environmental shear for ONE layer pair from
    already-loaded, ascending-lat 2D u/v fields (lower + upper level). This
    is the same decomposition as _compute_gfs_helmholtz_shear's inner math,
    factored out so the shear-profile endpoint can reuse a single GRIB fetch
    across ~33 layer pairs. Returns {magnitude_kt, heading_deg, ...} or None.
    """
    import numpy as np
    try:
        from scipy.fft import dstn, idstn
    except Exception:
        return None

    du = u_up - u_lo
    dv = v_up - v_lo
    div = np.zeros_like(du)
    vort = np.zeros_like(du)
    div[:, 1:-1] = (du[:, 2:] - du[:, :-2]) / (2 * dx)
    div[1:-1, :] += (dv[2:, :] - dv[:-2, :]) / (2 * dy)
    vort[:, 1:-1] = (dv[:, 2:] - dv[:, :-2]) / (2 * dx)
    vort[1:-1, :] -= (du[2:, :] - du[:-2, :]) / (2 * dy)

    mask_in = dist <= mask_km
    n_in = int(mask_in.sum())
    if n_in < 8:
        return None
    div_m = np.where(mask_in, div, 0.0)
    vort_m = np.where(mask_in, vort, 0.0)

    def _poisson(rhs, dx_, dy_):
        ny, nx = rhs.shape
        ip = np.arange(1, ny + 1)
        jp = np.arange(1, nx + 1)
        ly = 2 * (1 - np.cos(np.pi * ip / (ny + 1))) / (dy_ ** 2)
        lx = 2 * (1 - np.cos(np.pi * jp / (nx + 1))) / (dx_ ** 2)
        Lx, Ly = np.meshgrid(lx, ly)
        eig = -(Lx + Ly)
        rhs_t = dstn(rhs, type=1, norm="ortho")
        phi_t = rhs_t / eig
        return idstn(phi_t, type=1, norm="ortho")

    psi = _poisson(vort_m, dx, dy)
    chi = _poisson(div_m, dx, dy)

    u_psi = np.zeros_like(psi); v_psi = np.zeros_like(psi)
    u_chi = np.zeros_like(chi); v_chi = np.zeros_like(chi)
    u_psi[1:-1, :] = -(psi[2:, :] - psi[:-2, :]) / (2 * dy)
    v_psi[:, 1:-1] =  (psi[:, 2:] - psi[:, :-2]) / (2 * dx)
    u_chi[:, 1:-1] =  (chi[:, 2:] - chi[:, :-2]) / (2 * dx)
    v_chi[1:-1, :] =  (chi[2:, :] - chi[:-2, :]) / (2 * dy)
    u_env = du - (u_psi + u_chi)
    v_env = dv - (v_psi + v_chi)

    eval_mask = dist <= eval_km
    n_eval = int(eval_mask.sum())
    if not n_eval:
        return None
    u_env_avg = float(np.nanmean(u_env[eval_mask]))
    v_env_avg = float(np.nanmean(v_env[eval_mask]))
    mag_ms = float(np.sqrt(u_env_avg ** 2 + v_env_avg ** 2))
    hdg = float((np.degrees(np.arctan2(u_env_avg, v_env_avg)) + 360.0) % 360.0)
    u_env_ctr = float(u_env[ic, jc])
    v_env_ctr = float(v_env[ic, jc])
    return {
        "magnitude_ms": round(mag_ms, 2),
        "magnitude_kt": round(mag_ms * 1.94384, 1),
        "heading_deg": round(hdg, 1),
        "magnitude_center_kt": round(
            float(np.sqrt(u_env_ctr ** 2 + v_env_ctr ** 2)) * 1.94384, 1),
        "n_grid_points_mask": n_in,
        "n_grid_points_eval": n_eval,
    }


def _compute_gfs_shear_profile_helmholtz(lat: float, lon: float, date_str: str,
                                         hour_str: str,
                                         mask_km: float = _DA_DEFAULT_MASK_KM,
                                         eval_km: float = _DA_DEFAULT_EVAL_KM
                                         ) -> Optional[dict]:
    """Helmholtz env-shear magnitude for a grid of (bottom, top) layer pairs.

    One GFS fetch covers every needed level; the Helmholtz decomposition is
    run per pair (top < bottom) and reduced to the 0–eval_km env-shear
    magnitude. Returns axes + a 2D matrix (rows=tops, cols=bottoms) of kt,
    with None in cells where the layer is invalid or the solve failed.
    """
    import numpy as np
    slon360 = lon % 360.0
    slat = lat
    levels = sorted(set(_SHEAR_PROFILE_BOTTOMS) | set(_SHEAR_PROFILE_TOPS),
                    reverse=True)
    loaded = _load_gfs_uv_levels(slat, slon360, date_str, hour_str, levels)
    if loaded is None:
        return None
    fields, meta = loaded
    bottoms = [b for b in _SHEAR_PROFILE_BOTTOMS if b in fields]
    tops = [t for t in _SHEAR_PROFILE_TOPS if t in fields]
    if not bottoms or not tops:
        return None

    mag = [[None] * len(bottoms) for _ in tops]
    hdg = [[None] * len(bottoms) for _ in tops]
    for ti, t in enumerate(tops):
        u_up, v_up = fields[t]
        for bi, b in enumerate(bottoms):
            if t >= b:        # top must be lower pressure than bottom
                continue
            u_lo, v_lo = fields[b]
            res = _helmholtz_env_shear_pair(
                u_lo, v_lo, u_up, v_up, meta["dist"], meta["dx"], meta["dy"],
                meta["ic"], meta["jc"], mask_km, eval_km)
            if res is not None:
                mag[ti][bi] = res["magnitude_kt"]
                hdg[ti][bi] = res["heading_deg"]
    return {
        "method": "helmholtz",
        "bottoms_hpa": bottoms,
        "tops_hpa": tops,
        "magnitude_kt": mag,
        "heading_deg": hdg,
        "mask_km": mask_km,
        "eval_km": eval_km,
        "domain_km": round(meta["box_km"], 0),
    }


def _resolve_storm_position(atcf_id: str) -> Optional[tuple[float, float, str]]:
    """Return (lat, lon, last_fix_iso) for an active storm or None."""
    aid_up = atcf_id.upper()
    with _active_storms_lock:
        for s in _active_storms_cache.get("storms", []):
            if s.get("atcf_id", "").upper() == aid_up:
                return s["lat"], s["lon"], s.get("last_fix_utc")
    # Fall back to A/B-deck if not in active cache (storm just became inactive)
    records = _fetch_bdeck(atcf_id.lower()) or _fetch_adeck(atcf_id.lower())
    if not records:
        return None
    latest = _get_latest_position(records)
    if not latest:
        return None
    return (
        float(latest["lat"]),
        float(latest["lon"]),
        latest["datetime"].strftime("%Y-%m-%dT%H:%M:%SZ"),
    )


def _attach_ventilation(payload: dict, sst_c: Optional[float]) -> bool:
    """Compute the Tang & Emanuel ventilation index into payload["ventilation"].

    VI = V_shear · χ_m / PI, with χ_m from the 100–300 km inner-annulus T/q
    (`chi_inputs`, built in _compute_gfs_shear) and empirical DeMaria–Kaplan
    PI from OISST SST. Same favorability.compute_vi() the ΔV climatology
    builder uses, so the live value and the climo distribution share one
    scale. Returns True if a block was added.

    Split out of the endpoint body so a payload served from cache WITHOUT a
    ventilation block (SST was slow when it was computed) can be backfilled
    later instead of staying "n/a" for the whole GFS cycle.
    """
    if not payload or payload.get("ventilation"):
        return False
    if payload.get("method", "ships") != "ships":
        return False
    if sst_c is None:
        return False
    ci = payload.get("chi_inputs") or {}
    if not ci:
        return False
    try:
        # Shear = SHIPS 850–200 hPa env magnitude (magnitude_kt), matching
        # Tang & Emanuel's 850–200 deep-layer shear layer.
        vi = favorability.compute_vi(
            shear_kt=payload.get("magnitude_kt"),
            t_b_k=ci.get("t_b_k"), q_b=ci.get("q_b"),
            t_m_env_k=ci.get("t_m_env_k"), q_m_env=ci.get("q_m_env"),
            t_m_sat_k=ci.get("t_m_sat_k"),
            sst_c=sst_c,
        )
    except Exception as e:
        logger.debug(f"[vi] ventilation index failed for "
                     f"{payload.get('atcf_id')}: {e}")
        return False
    if not vi:
        return False
    vi["sst_c"] = round(sst_c, 2)
    vi["chi_annulus_km"] = ci.get("annulus_km")
    vi["shear_layer_hpa"] = [850, 200]
    vi["chi_mid_hpa"] = ci.get("mid_hpa")
    payload["ventilation"] = vi
    return True


def _backfill_ventilation(payload: dict, atcf_id: str, cycle_iso: str,
                          params_key: str) -> dict:
    """Lazily add the ventilation block to a CACHED shear payload using the
    memoized OISST point (never a blocking fetch). Re-persists to GCS on
    success so sibling Cloud Run instances get the filled payload too."""
    if not payload or payload.get("ventilation"):
        return payload
    if payload.get("method", "ships") != "ships" or not payload.get("chi_inputs"):
        return payload
    lat, lon = payload.get("lat"), payload.get("lon")
    if lat is None or lon is None:
        return payload
    sst_c = _peek_oisst_point(lat, lon).get("sst_c")
    if sst_c is None:
        # Nothing memoized yet — arm the (non-blocking) fetch so the next
        # request can fill it in.
        threading.Thread(
            target=_fetch_oisst_point, args=(lat, lon),
            kwargs={"timeout": _SST_SLOW_TIMEOUT}, daemon=True).start()
        return payload
    if _attach_ventilation(payload, sst_c):
        threading.Thread(
            target=_gcs_put_shear,
            args=(atcf_id, cycle_iso, payload, params_key),
            daemon=True,
        ).start()
    return payload


@router.get("/storm/{atcf_id}/shear")
def get_storm_shear(
    atcf_id: str,
    method: str = "ships",
    mask_km: Optional[float] = None,
    eval_km: Optional[float] = None,
    lower_hpa: Optional[int] = None,
    upper_hpa: Optional[int] = None,
):
    """Return vortex-removed deep-layer shear at the storm's current
    best-track position from the latest GFS 0.25° analysis.

    Methods (?method=...):
      * `ships` (default) — 200–800 km annular average of u/v at 850 +
        200 hPa, vector difference. Matches SHIPS SHRD/SHTD.
      * `helmholtz` — Davis & Ahijevych (2008): solve a Poisson problem
        for the streamfunction ψ and velocity potential χ of the
        differential vorticity / divergence field, mask the disturbance
        within `mask_km` (default 500 km), reconstruct the rotational
        + irrotational disturbance shear, subtract from the total. Layer
        is 900 → 200 hPa per the paper. Result is reported as the
        environmental shear area-averaged within `eval_km` (default
        500 km) plus the storm-center grid-cell value.

    Heading is "toward" (westerly shear → 90°). Cached per
    (atcf_id, cycle, method, params); GFS refreshes every 6 hours.
    """
    method = (method or "ships").lower()
    if method not in ("ships", "helmholtz"):
        raise HTTPException(
            status_code=400,
            detail=f"Unknown method '{method}'. Valid: ships, helmholtz.",
        )
    if method == "helmholtz":
        m_km = float(mask_km) if mask_km is not None else _DA_DEFAULT_MASK_KM
        e_km = float(eval_km) if eval_km is not None else _DA_DEFAULT_EVAL_KM
        lo_hpa = int(lower_hpa) if lower_hpa is not None else _DA_LAYER_LOWER_HPA
        up_hpa = int(upper_hpa) if upper_hpa is not None else _DA_LAYER_UPPER_HPA
        if not (50.0 <= m_km <= 2000.0):
            raise HTTPException(status_code=400, detail="mask_km must be in [50, 2000].")
        if not (50.0 <= e_km <= 1500.0):
            raise HTTPException(status_code=400, detail="eval_km must be in [50, 1500].")
        if lo_hpa not in _GFS_PROFILE_LEVELS or up_hpa not in _GFS_PROFILE_LEVELS:
            raise HTTPException(
                status_code=400,
                detail=f"lower_hpa/upper_hpa must be in {sorted(_GFS_PROFILE_LEVELS)}.")
        if up_hpa >= lo_hpa:
            raise HTTPException(
                status_code=400,
                detail="upper_hpa must be a lower pressure (higher level) than lower_hpa.")
    else:
        m_km = e_km = None  # not used for ships
        lo_hpa = up_hpa = None

    pos = _resolve_storm_position(atcf_id)
    if pos is None:
        raise HTTPException(status_code=404, detail=f"No position found for {atcf_id}")
    slat, slon, last_fix = pos

    date_str, hour_str = _latest_available_gfs_cycle()
    cycle_iso = f"{date_str}T{hour_str}"
    # Cache key includes method + params so different invocations don't
    # cross-pollinate (different mask radii produce genuinely different
    # results — caching them under one key would silently serve the wrong
    # answer to the second caller).
    if method == "helmholtz":
        params_key = f"helmholtz:L{lo_hpa}-{up_hpa}:m{int(m_km)}:e{int(e_km)}"
    else:
        params_key = "ships"
    cache_key = (atcf_id.upper(), cycle_iso, params_key)

    with _shear_mem_lock:
        hit = _shear_mem_cache.get(cache_key)
        if hit and time.time() - hit["ts"] < _SHEAR_CACHE_TTL:
            cached = hit["data"]
        else:
            cached = None
    if cached is not None:
        return JSONResponse(
            content=_backfill_ventilation(cached, atcf_id, cycle_iso, params_key),
            headers={"Cache-Control": "public, max-age=1800"},
        )

    # GCS warm cache. The helper bakes method+params into the blob name
    # so old SHIPS-only entries (shear-v1) don't collide with the new
    # schema (shear-v2 with method/params split).
    gcs_hit = _gcs_get_shear(atcf_id, cycle_iso, params_key)
    if gcs_hit is not None:
        with _shear_mem_lock:
            _shear_mem_cache[cache_key] = {"data": gcs_hit, "ts": time.time()}
            while len(_shear_mem_cache) > _SHEAR_MEM_MAX:
                _shear_mem_cache.pop(next(iter(_shear_mem_cache)))
        return JSONResponse(
            content=_backfill_ventilation(gcs_hit, atcf_id, cycle_iso, params_key),
            headers={"Cache-Control": "public, max-age=1800"},
        )

    # Compute fresh.
    if method == "helmholtz":
        shear = _compute_gfs_helmholtz_shear(slat, slon, date_str, hour_str,
                                             mask_km=m_km, eval_km=e_km,
                                             lower_hpa=lo_hpa, upper_hpa=up_hpa)
    else:
        shear = _compute_gfs_shear(slat, slon, date_str, hour_str)

    # Fall back one cycle if NOMADS hasn't published yet
    if shear is None:
        try:
            cyc_dt = _dt.strptime(date_str + hour_str, "%Y%m%d%H").replace(tzinfo=timezone.utc)
            cyc_dt -= timedelta(hours=6)
            date_str = cyc_dt.strftime("%Y%m%d")
            hour_str = cyc_dt.strftime("%H")
            cycle_iso = f"{date_str}T{hour_str}"
            cache_key = (atcf_id.upper(), cycle_iso, params_key)
            if method == "helmholtz":
                shear = _compute_gfs_helmholtz_shear(slat, slon, date_str, hour_str,
                                                     mask_km=m_km, eval_km=e_km,
                                                     lower_hpa=lo_hpa, upper_hpa=up_hpa)
            else:
                shear = _compute_gfs_shear(slat, slon, date_str, hour_str)
        except Exception:
            shear = None

    if shear is None:
        raise HTTPException(
            status_code=503,
            detail="GFS analysis unavailable; try again shortly.",
        )

    payload = {
        "atcf_id": atcf_id.upper(),
        "lat": slat,
        "lon": slon,
        "last_fix_utc": last_fix,
        "gfs_cycle_utc": f"{date_str[:4]}-{date_str[4:6]}-{date_str[6:8]}T{hour_str}:00:00Z",
        "source": "GFS 0.25° analysis (NOMADS cgi-bin filter)",
        **shear,
    }
    # SHIPS path doesn't echo `method` in its result dict; tag it for
    # symmetry so frontends can dispatch on the field reliably.
    payload.setdefault("method", "ships")

    # Ventilation index (Tang & Emanuel 2012) — SHIPS deep-layer shear only.
    # A missed SST here is NOT fatal: the payload caches without a
    # `ventilation` block and _backfill_ventilation fills it on a later
    # request once the memoized OISST point lands.
    if method == "ships":
        _attach_ventilation(payload, _fetch_oisst_point(slat, slon).get("sst_c"))

    with _shear_mem_lock:
        _shear_mem_cache[cache_key] = {"data": payload, "ts": time.time()}
        while len(_shear_mem_cache) > _SHEAR_MEM_MAX:
            _shear_mem_cache.pop(next(iter(_shear_mem_cache)))
    threading.Thread(
        target=_gcs_put_shear,
        args=(atcf_id, cycle_iso, payload, params_key),
        daemon=True,
    ).start()

    return JSONResponse(
        content=payload,
        headers={"Cache-Control": "public, max-age=1800"},
    )


# ── Ocean environment (SST + ocean heat content) ─────────────────────
# SST + anomaly from NOAA OISST v2.1 (CoastWatch ERDDAP) and ocean heat
# content (Tropical Cyclone Heat Potential) from NOAA/AOML (their ERDDAP).
# Both are 0.25° global and read as a single nearest-grid-point via ERDDAP
# griddap .json — an HTTP GET + tiny JSON parse, so the API image only needs
# `requests` (no OPeNDAP / NetCDF stack). Powers the Storm Info favorability
# meters. Cached per (storm, UTC day); refreshes daily.
# Near-real-time (preliminary) OISST first: the "final" aggregation lags by
# two weeks or more (it was stuck at 2026-08-19 on 2026-09-03), which put a
# 15-day-old SST on every storm card. NRT is current to ~1 day; the final
# dataset is only the fallback when NRT has no row for the point.
_OISST_ERDDAP = ("https://coastwatch.pfeg.noaa.gov/erddap/griddap/"
                 "ncdcOisst21NrtAgg_LonPM180.json")
_OISST_ERDDAP_FINAL = ("https://coastwatch.pfeg.noaa.gov/erddap/griddap/"
                       "ncdcOisst21Agg_LonPM180.json")
_TCHP_ERDDAP = "https://erddap.aoml.noaa.gov/hdb/erddap/griddap/TCHP.json"
# The AOML TCHP feed stops updating for months at a time (last grid
# 2026-01-26 as of 2026-09-03). Older than this and the number is not the
# storm's ocean heat content — report it as missing but keep the date so the
# card can say why.
_TCHP_MAX_AGE_DAYS = 10
_OCEAN_CACHE_TTL = 6 * 3600       # 6h; OISST/TCHP update ~daily
_OCEAN_CACHE_VER = "ocean-v2"     # v2: NRT OISST + TCHP staleness gate
_ocean_mem_cache: dict = {}
_ocean_mem_lock = threading.Lock()
_OCEAN_MEM_MAX = 200


def _erddap_point_json(url: str, timeout: float = 15.0) -> Optional[dict]:
    """GET an ERDDAP griddap .json point query; return {column: value} for
    the single returned row, or None on any failure / empty result."""
    try:
        r = _requests.get(url, timeout=timeout)
        if r.status_code != 200:
            return None
        tbl = (r.json() or {}).get("table", {})
        cols = tbl.get("columnNames", [])
        rows = tbl.get("rows", [])
        if not cols or not rows:
            return None
        return dict(zip(cols, rows[0]))
    except Exception as e:
        logger.debug(f"ERDDAP point query failed ({url[:64]}…): {e}")
        return None


def _norm_lon180(lon: float) -> float:
    """Normalize longitude to [-180, 180) — both ERDDAP grids are PM180."""
    return ((float(lon) + 180.0) % 360.0) - 180.0


def _erddap_num(v, ndigits: int = 2, nonneg: bool = False):
    """Parse an ERDDAP cell to a rounded float; None for null / NaN / fill."""
    try:
        f = float(v)
    except (TypeError, ValueError):
        return None
    if f != f:                     # NaN (masked land / no data)
        return None
    if nonneg and f < 0:
        return None
    return round(f, ndigits)


# ── OISST point memo ─────────────────────────────────────────────────
# CoastWatch's OISST aggregation answers a single-point griddap query in
# anywhere from ~2 s to ~45 s (measured 2026-08-12: identical query returned
# in 1.9 s and 43 s minutes apart). A 15 s request-path timeout therefore
# misses often, and every miss costs BOTH the /ocean SST meter AND the
# ventilation index (no SST → no empirical PI → compute_vi is skipped, so
# the storm page shows "n/a" with the shear/χ_m inputs sitting right there).
# So: memoize the point per (0.25° cell, UTC day) — /ocean and /shear share
# one fetch — and when the fast attempt times out, re-query on a background
# thread with a long timeout so the NEXT caller is served from memory
# instead of waiting on ERDDAP again.
_SST_POINT_TTL = 6 * 3600          # matches _OCEAN_CACHE_TTL
_SST_SLOW_TIMEOUT = 60.0           # background retry — off the request path
_SST_POINT_MAX = 400
_SST_MISS = {"sst_c": None, "sst_anom_c": None, "sst_date": None}
_sst_point_cache: dict = {}        # (lat_q, lon_q, day) -> {"data": …, "ts": float}
_sst_point_lock = threading.Lock()
_sst_point_inflight: set = set()


def _oisst_point_url(lat: float, lon: float, final: bool = False) -> str:
    lon180 = _norm_lon180(lon)
    sel = f"%5B(last)%5D%5B(0.0)%5D%5B({lat:.4f})%5D%5B({lon180:.4f})%5D"
    base = _OISST_ERDDAP_FINAL if final else _OISST_ERDDAP
    return f"{base}?sst{sel},anom{sel}"


# NOAA PSL OPeNDAP mirror of OISST v2.1 (daily mean + anomaly, includes the
# preliminary last ~2 days). Answers a point query in ~0.5 s from Cloud Run,
# where the CoastWatch ERDDAP takes ~15 s per query (it was silently timing
# out and leaving the storm card with no SST). Same host the seasonal job
# already reads, so reachability from GCP is proven.
_OISST_PSL = "https://psl.noaa.gov/thredds/dodsC/Datasets/noaa.oisst.v2.highres"
_OISST_PSL_EPOCH = _dt(1800, 1, 1, tzinfo=timezone.utc)
_OISST_COASTWATCH_TIMEOUT = 8.0   # bounded fallback; PSL is the primary path
_psl_len_cache: dict = {}         # year -> (n_time, ts)


def _psl_dap_value(url: str, var: str, timeout: float) -> Optional[tuple]:
    """Fetch a 1x1x1 OPeNDAP .ascii grid response; return (value, time_days)
    or None. Land/fill values come back as None for the value."""
    try:
        r = _requests.get(url, timeout=timeout)
        if r.status_code != 200:
            return None
        val = None
        tday = None
        lines = r.text.splitlines()
        for i, ln in enumerate(lines):
            if ln.startswith(f"{var}.{var}[") and i + 1 < len(lines):
                try:
                    val = float(lines[i + 1].split(",")[-1].strip())
                except ValueError:
                    val = None
            elif ln.startswith(f"{var}.time[") and i + 1 < len(lines):
                try:
                    tday = float(lines[i + 1].strip())
                except ValueError:
                    tday = None
        if val is None or val != val or abs(val) > 1e30 or val < -5 or val > 60:
            val = None
        return (val, tday)
    except Exception as e:
        logger.debug(f"[oisst-psl] {var} query failed: {e}")
        return None


def _psl_time_len(year: int, timeout: float) -> int:
    hit = _psl_len_cache.get(year)
    if hit and time.time() - hit[1] < 3600:
        return hit[0]
    try:
        r = _requests.get(f"{_OISST_PSL}/sst.day.mean.{year}.nc.dds", timeout=timeout)
        m = re.search(r"time = (\d+)", r.text) if r.status_code == 200 else None
        n = int(m.group(1)) if m else 0
    except Exception:
        n = 0
    _psl_len_cache[year] = (n, time.time())
    return n


def _fetch_oisst_psl_row(lat: float, lon: float, timeout: float) -> Optional[dict]:
    """Latest OISST SST + anomaly at the nearest 0.25° cell from PSL, shaped
    like the ERDDAP row ({sst, anom, time}) so the callers don't care."""
    year = _dt.now(timezone.utc).year
    n = _psl_time_len(year, timeout)
    if n <= 0:
        year -= 1
        n = _psl_time_len(year, timeout)
        if n <= 0:
            return None
    it = n - 1
    ilat = min(719, max(0, int(round((float(lat) + 89.875) / 0.25))))
    lon360 = float(lon) % 360.0
    ilon = int(round((lon360 - 0.125) / 0.25)) % 1440
    sel = f"%5B{it}%5D%5B{ilat}%5D%5B{ilon}%5D"
    sst = _psl_dap_value(f"{_OISST_PSL}/sst.day.mean.{year}.nc.ascii?sst{sel}", "sst", timeout)
    if sst is None or sst[1] is None:
        return None
    anom = _psl_dap_value(f"{_OISST_PSL}/sst.day.anom.{year}.nc.ascii?anom{sel}", "anom", timeout)
    date = (_OISST_PSL_EPOCH + timedelta(days=sst[1])).strftime("%Y-%m-%dT00:00:00Z")
    return {"sst": sst[0], "anom": anom[0] if anom else None, "time": date, "via": "psl"}


def _oisst_point_row(lat: float, lon: float, timeout: float) -> Optional[dict]:
    """OISST row for the point: PSL OPeNDAP first, then CoastWatch NRT, then
    the CoastWatch final aggregation (each only when the previous returned
    nothing). CoastWatch calls are capped at _OISST_COASTWATCH_TIMEOUT."""
    row = _fetch_oisst_psl_row(lat, lon, timeout=min(timeout, 10.0))
    if row:
        return row
    cw = min(timeout, _OISST_COASTWATCH_TIMEOUT)
    row = _erddap_point_json(_oisst_point_url(lat, lon), timeout=cw)
    if row:
        row["via"] = "coastwatch-nrt"
        return row
    row = _erddap_point_json(_oisst_point_url(lat, lon, final=True), timeout=cw)
    if row:
        row["via"] = "coastwatch-final"
    return row


def _sst_point_key(lat: float, lon: float) -> tuple:
    """Quantize to the OISST 0.25° grid so nearby callers (storm center vs
    the same storm an hour later) share one cache entry."""
    return (round(float(lat) * 4) / 4,
            round(_norm_lon180(lon) * 4) / 4,
            _dt.now(timezone.utc).strftime("%Y%m%d"))


def _sst_point_store(key: tuple, data: dict) -> None:
    with _sst_point_lock:
        _sst_point_cache[key] = {"data": data, "ts": time.time()}
        while len(_sst_point_cache) > _SST_POINT_MAX:
            _sst_point_cache.pop(next(iter(_sst_point_cache)))


def _oisst_row_to_dict(row: Optional[dict]) -> Optional[dict]:
    if not row:
        return None
    t = row.get("time") or ""
    return {
        "sst_c": _erddap_num(row.get("sst")),
        "sst_anom_c": _erddap_num(row.get("anom")),
        "sst_date": t[:10] if t else None,
        "sst_via": row.get("via"),
    }


def _sst_point_bg_refresh(lat: float, lon: float, key: tuple) -> None:
    """Long-timeout OISST retry on a daemon thread. Only ever populates the
    memo — nobody is waiting on it."""
    try:
        got = _oisst_row_to_dict(
            _oisst_point_row(lat, lon, timeout=_SST_SLOW_TIMEOUT))
        if got:
            _sst_point_store(key, got)
            logger.info(f"[oisst] slow-path refresh ok for {key}: "
                        f"sst={got.get('sst_c')}")
    except Exception as e:
        logger.debug(f"[oisst] slow-path refresh failed for {key}: {e}")
    finally:
        with _sst_point_lock:
            _sst_point_inflight.discard(key)


def _fetch_oisst_point(lat: float, lon: float, timeout: float = 15.0) -> dict:
    """Latest OISST SST + anomaly at the nearest 0.25° grid point, memoized
    per (0.25° cell, UTC day). A land/masked point returns real nulls and is
    cached as such; only a network failure/timeout arms the slow retry."""
    key = _sst_point_key(lat, lon)
    with _sst_point_lock:
        hit = _sst_point_cache.get(key)
        if hit and time.time() - hit["ts"] < _SST_POINT_TTL:
            return dict(hit["data"])

    row = _oisst_point_row(lat, lon, timeout=timeout)
    got = _oisst_row_to_dict(row)
    if got is not None:            # ERDDAP answered (even NaN over land)
        _sst_point_store(key, got)
        return dict(got)

    # Timed out or empty result — retry off the request path so the memo is
    # warm for the next call (and for the lazy VI backfill on /shear).
    with _sst_point_lock:
        already = key in _sst_point_inflight
        if not already:
            _sst_point_inflight.add(key)
    if not already:
        threading.Thread(target=_sst_point_bg_refresh,
                         args=(lat, lon, key), daemon=True).start()
    return dict(_SST_MISS)


def _peek_oisst_point(lat: float, lon: float) -> dict:
    """Memo-only SST lookup — never touches the network. Used by the lazy
    ventilation backfill on cached /shear payloads."""
    key = _sst_point_key(lat, lon)
    with _sst_point_lock:
        hit = _sst_point_cache.get(key)
        if hit and time.time() - hit["ts"] < _SST_POINT_TTL:
            return dict(hit["data"])
    return dict(_SST_MISS)


def _fetch_tchp_point(lat: float, lon: float) -> dict:
    """Latest AOML Tropical Cyclone Heat Potential (ocean heat content,
    kJ/cm²) at the nearest 0.25° grid point."""
    lon180 = _norm_lon180(lon)
    q = (f"{_TCHP_ERDDAP}?Tropical_Cyclone_Heat_Potential"
         f"%5B(last)%5D%5B({lat:.4f})%5D%5B({lon180:.4f})%5D")
    row = _erddap_point_json(q)
    if not row:
        return {"ohc_kj_cm2": None, "ohc_date": None}
    t = row.get("time") or ""
    ohc_date = t[:10] if t else None
    val = _erddap_num(
        row.get("Tropical_Cyclone_Heat_Potential"), ndigits=1, nonneg=True)
    stale = False
    if ohc_date:
        try:
            age = (_dt.now(timezone.utc)
                   - _dt.strptime(ohc_date, "%Y-%m-%d").replace(tzinfo=timezone.utc))
            stale = age.days > _TCHP_MAX_AGE_DAYS
        except ValueError:
            stale = False
    if stale:
        # A months-old grid is not this storm's OHC. Null the value, keep
        # the date, and flag it so the card can explain the gap.
        return {"ohc_kj_cm2": None, "ohc_date": ohc_date, "ohc_stale": True}
    return {"ohc_kj_cm2": val, "ohc_date": ohc_date}


@router.get("/storm/{atcf_id}/ocean")
def get_storm_ocean(atcf_id: str):
    """SST (+ anomaly) and ocean heat content (TCHP) at the storm's current
    best-track position — the ocean side of the intensification budget for
    the Storm Info favorability meters.

    SST + anomaly: NOAA OISST v2.1 (CoastWatch ERDDAP, 0.25°).
    Ocean heat content: NOAA/AOML Tropical Cyclone Heat Potential (0.25°),
    the integrated heat above the 26 °C isotherm. Each source is queried
    independently, so one being down still returns the other (missing fields
    come back null). Cached per (storm, UTC day); refreshes daily.
    """
    pos = _resolve_storm_position(atcf_id)
    if pos is None:
        raise HTTPException(status_code=404, detail=f"No position found for {atcf_id}")
    slat, slon, last_fix = pos

    day_iso = _dt.now(timezone.utc).strftime("%Y%m%d")
    cache_key = (atcf_id.upper(), day_iso)

    with _ocean_mem_lock:
        hit = _ocean_mem_cache.get(cache_key)
        if hit and time.time() - hit["ts"] < _OCEAN_CACHE_TTL:
            return JSONResponse(
                content=hit["data"],
                headers={"Cache-Control": "public, max-age=3600"},
            )

    gcs_hit = _gcs_get_ocean(atcf_id, day_iso)
    if gcs_hit is not None:
        with _ocean_mem_lock:
            _ocean_mem_cache[cache_key] = {"data": gcs_hit, "ts": time.time()}
            while len(_ocean_mem_cache) > _OCEAN_MEM_MAX:
                _ocean_mem_cache.pop(next(iter(_ocean_mem_cache)))
        return JSONResponse(
            content=gcs_hit,
            headers={"Cache-Control": "public, max-age=3600"},
        )

    sst = _fetch_oisst_point(slat, slon)
    ohc = _fetch_tchp_point(slat, slon)
    payload = {
        "atcf_id": atcf_id.upper(),
        "lat": slat,
        "lon": slon,
        "last_fix_utc": last_fix,
        "sst_source": "NOAA OISST v2.1 (PSL / CoastWatch)",
        "ohc_source": "NOAA/AOML Tropical Cyclone Heat Potential",
        **sst,
        **ohc,
    }

    # Only persist when at least one source resolved — don't lock in a
    # double-miss (transient ERDDAP outage) for the whole day.
    if payload.get("sst_c") is not None or payload.get("ohc_kj_cm2") is not None:
        with _ocean_mem_lock:
            _ocean_mem_cache[cache_key] = {"data": payload, "ts": time.time()}
            while len(_ocean_mem_cache) > _OCEAN_MEM_MAX:
                _ocean_mem_cache.pop(next(iter(_ocean_mem_cache)))
        threading.Thread(
            target=_gcs_put_ocean,
            args=(atcf_id, day_iso, payload),
            daemon=True,
        ).start()

    return JSONResponse(
        content=payload,
        headers={"Cache-Control": "public, max-age=3600"},
    )


@router.get("/storm/{atcf_id}/shear-profile")
def get_storm_shear_profile(
    atcf_id: str,
    mask_km: Optional[float] = None,
    eval_km: Optional[float] = None,
):
    """Helmholtz environmental-shear magnitude across a grid of layer
    choices: x = layer bottom (900–300 hPa), y = layer top (850–150 hPa),
    z = 0–`eval_km` env-shear magnitude (kt) with the vortex removed inside
    `mask_km`. Lets a forecaster see which deep-layer slab the shear is
    concentrated in. Same GFS analysis + caching as /shear; one fetch
    services all ~33 layer pairs.
    """
    m_km = float(mask_km) if mask_km is not None else _DA_DEFAULT_MASK_KM
    e_km = float(eval_km) if eval_km is not None else _DA_DEFAULT_EVAL_KM
    if not (50.0 <= m_km <= 2000.0):
        raise HTTPException(status_code=400, detail="mask_km must be in [50, 2000].")
    if not (50.0 <= e_km <= 1500.0):
        raise HTTPException(status_code=400, detail="eval_km must be in [50, 1500].")

    pos = _resolve_storm_position(atcf_id)
    if pos is None:
        raise HTTPException(status_code=404, detail=f"No position found for {atcf_id}")
    slat, slon, last_fix = pos

    date_str, hour_str = _latest_available_gfs_cycle()
    cycle_iso = f"{date_str}T{hour_str}"
    params_key = f"profile:m{int(m_km)}:e{int(e_km)}"
    cache_key = (atcf_id.upper(), cycle_iso, params_key)

    with _shear_mem_lock:
        hit = _shear_mem_cache.get(cache_key)
        if hit and time.time() - hit["ts"] < _SHEAR_CACHE_TTL:
            return JSONResponse(content=hit["data"],
                                headers={"Cache-Control": "public, max-age=1800"})

    gcs_hit = _gcs_get_shear(atcf_id, cycle_iso, params_key)
    if gcs_hit is not None:
        with _shear_mem_lock:
            _shear_mem_cache[cache_key] = {"data": gcs_hit, "ts": time.time()}
            while len(_shear_mem_cache) > _SHEAR_MEM_MAX:
                _shear_mem_cache.pop(next(iter(_shear_mem_cache)))
        return JSONResponse(content=gcs_hit,
                            headers={"Cache-Control": "public, max-age=1800"})

    prof = _compute_gfs_shear_profile_helmholtz(slat, slon, date_str, hour_str,
                                                mask_km=m_km, eval_km=e_km)
    if prof is None:
        # Fall back one GFS cycle if NOMADS hasn't published yet.
        try:
            cyc_dt = _dt.strptime(date_str + hour_str, "%Y%m%d%H").replace(tzinfo=timezone.utc)
            cyc_dt -= timedelta(hours=6)
            date_str = cyc_dt.strftime("%Y%m%d")
            hour_str = cyc_dt.strftime("%H")
            cycle_iso = f"{date_str}T{hour_str}"
            cache_key = (atcf_id.upper(), cycle_iso, params_key)
            prof = _compute_gfs_shear_profile_helmholtz(slat, slon, date_str, hour_str,
                                                        mask_km=m_km, eval_km=e_km)
        except Exception:
            prof = None

    if prof is None:
        raise HTTPException(status_code=503,
                            detail="GFS analysis unavailable; try again shortly.")

    payload = {
        "atcf_id": atcf_id.upper(),
        "lat": slat,
        "lon": slon,
        "last_fix_utc": last_fix,
        "gfs_cycle_utc": f"{date_str[:4]}-{date_str[4:6]}-{date_str[6:8]}T{hour_str}:00:00Z",
        "source": "GFS 0.25° analysis (NOMADS cgi-bin filter)",
        **prof,
    }
    with _shear_mem_lock:
        _shear_mem_cache[cache_key] = {"data": payload, "ts": time.time()}
        while len(_shear_mem_cache) > _SHEAR_MEM_MAX:
            _shear_mem_cache.pop(next(iter(_shear_mem_cache)))
    threading.Thread(target=_gcs_put_shear,
                     args=(atcf_id, cycle_iso, payload, params_key),
                     daemon=True).start()

    return JSONResponse(content=payload,
                        headers={"Cache-Control": "public, max-age=1800"})


# ─────────────────────────────────────────────────────────────────
# Surface observations overlay (NDBC buoys for now; Synoptic Data
# land obs is a planned follow-up once a free-tier token is wired).
# Pulls the one-shot latest_obs.txt from NDBC (no auth, ~1 hr old)
# and filters by a bbox around the storm's current position.
# ─────────────────────────────────────────────────────────────────

_NDBC_LATEST_URL = "https://www.ndbc.noaa.gov/data/latest_obs/latest_obs.txt"
_NDBC_STATIONS_URL = "https://www.ndbc.noaa.gov/activestations.xml"
_NDBC_CACHE: dict = {"text": None, "stations": None, "fetched_at": 0.0}
_NDBC_CACHE_LOCK = threading.Lock()
_NDBC_CACHE_TTL_S = 5 * 60    # 5 min — NDBC regenerates latest_obs.txt every ~5-10 min
# NDBC text feeds report wind in m/s; the station plot + barbs use knots
# (METAR is already knots), so buoy winds must be converted.
_MS_TO_KT = 1.9438445


def _fetch_ndbc_latest_text() -> tuple[str | None, bool]:
    """Cached one-shot pull of NDBC's latest_obs.txt. ~110 KB. Refreshes
    every 5 min — NDBC regenerates the file every ~5-10 min, and most
    buoys report hourly at ~:50 with the file catching up over the next
    10-20 min, so 5 min tracks the feed; faster just re-downloads the same
    file. Ingress is free, so this cadence is cost-neutral.

    Returns (text, fresh): on upstream failure the last cached copy is
    served even past its TTL (a 20-minute-old buoy feed beats buoys
    silently vanishing) with fresh=False so callers can mark the response
    degraded and keep it out of long-lived CDN caches."""
    with _NDBC_CACHE_LOCK:
        if (_NDBC_CACHE["text"] is not None and
                (time.time() - _NDBC_CACHE["fetched_at"]) < _NDBC_CACHE_TTL_S):
            return _NDBC_CACHE["text"], True
    try:
        import urllib.request
        req = urllib.request.Request(
            _NDBC_LATEST_URL, headers={"User-Agent": "tc-atlas/1.0"})
        with urllib.request.urlopen(req, timeout=10) as resp:
            text = resp.read().decode("utf-8", errors="ignore")
    except Exception as ex:
        print(f"[Surface Obs] NDBC fetch failed: {ex}")
        with _NDBC_CACHE_LOCK:
            return _NDBC_CACHE["text"], False
    with _NDBC_CACHE_LOCK:
        _NDBC_CACHE["text"] = text
        _NDBC_CACHE["fetched_at"] = time.time()
    return text, True


def _parse_ndbc_latest(text: str) -> list[dict]:
    """Parse the latest_obs.txt fixed-width feed. Columns are documented
    in NDBC's data file header (commented out with #) and have stayed
    stable for years. Returns a list of dicts with normalized SI units."""
    # Both header rows (column names and units) start with '#', e.g.
    #   #STN LAT LON YYYY MM DD hh mm WDIR WSPD GST WVHT DPD APD MWD PRES PTDY ATMP WTMP DEWP VIS TIDE
    #   #text deg deg yr mo day hr mn degT m/s ...
    # so every remaining line is a station row. Missing values are "MM";
    # numeric values (e.g. 999 hPa, 99 degT) are real readings.
    lines = [ln for ln in text.splitlines() if ln and not ln.startswith("#")]
    if not lines:
        return []
    rows = []

    def _f(v: str) -> float | None:
        try:
            return float(v)
        except (ValueError, TypeError):
            return None   # "MM" (missing) or malformed

    for line in lines:  # a non-'#' header row, if any, fails the float parse below
        parts = line.split()
        if len(parts) < 7:
            continue
        try:
            stn = parts[0]
            lat = float(parts[1])
            lon = float(parts[2])
        except (ValueError, IndexError):
            continue
        # NDBC pad with "MM" for missing values; pad to 21 fields.
        while len(parts) < 21:
            parts.append("MM")
        _ws = _f(parts[9])
        _gst = _f(parts[10])
        rows.append({
            "id": stn,
            "lat": lat,
            "lon": lon,
            "time_utc": (f"{parts[3]}-{parts[4]}-{parts[5]}T"
                         f"{parts[6]}:{parts[7]}:00Z"),
            "wind_dir_deg": _f(parts[8]),
            # latest_obs.txt WSPD/GST are m/s → convert to knots.
            "wind_speed_kt": _ws * _MS_TO_KT if _ws is not None else None,
            "wind_gust_kt": _gst * _MS_TO_KT if _gst is not None else None,
            "wave_height_m": _f(parts[11]),
            "wave_period_s": _f(parts[12]),
            "pressure_hpa": _f(parts[15]),
            "pressure_tend_hpa": _f(parts[16]),
            "air_temp_c": _f(parts[17]),
            "sst_c": _f(parts[18]),
            "dewpoint_c": _f(parts[19]),
            "source": "NDBC",
        })
    return rows


@router.get("/storm/{atcf_id}/surface-obs")
def get_storm_surface_obs(
    atcf_id: str,
    radius_deg: float = Query(10.0, ge=1.0, le=20.0,
                              description="Half-width of the bbox around the storm center"),
    max_stations: int = Query(500, ge=50, le=1500),
):
    """Return surface observations within the storm's bbox — METAR
    airports/land (aviationweather.gov) merged with NDBC marine buoys,
    the same blend the global viewport overlay serves. Frontend renders
    these in conventional station-plot format (wind barbs, T/Td, MSLP).

    Bbox is ±radius_deg around the storm's current advisory position.
    NDBC buoy coverage is U.S.-centric (Atlantic / GoM / E-Pac / Hawaii),
    so a Western Pacific TC sees essentially no buoys — the METAR merge is
    what lights up land/island stations (Japan, Philippines, Taiwan, …)
    around those storms. Results are grid-thinned to <= max_stations.

    Future source to layer in: Synoptic Data API (needs a free-tier
    token) for additional land + marine mesonet coverage.
    """
    _ensure_fresh_cache()
    storm = None
    with _active_storms_lock:
        for s in _active_storms_cache["storms"]:
            if s["atcf_id"].upper() == atcf_id.upper():
                storm = dict(s)
                break
    if not storm:
        # no-store: Cloudflare's default negative caching holds a 404 for
        # minutes per colo, so a transient miss (cold instance whose NHC
        # poll failed) kept serving "not found" to everyone — including the
        # user's manual retries — long after the instance recovered.
        raise HTTPException(status_code=404,
                            detail=f"Storm {atcf_id} not found",
                            headers={"Cache-Control": "no-store"})

    center_lat = storm["lat"]
    center_lon = storm["lon"]
    half = radius_deg

    def _wrap(x: float) -> float:
        return ((x + 180.0) % 360.0) - 180.0

    n = min(center_lat + half, 90.0)
    s_ = max(center_lat - half, -90.0)
    w = _wrap(center_lon - half)
    e = _wrap(center_lon + half)
    # Antimeridian-crossing bbox (common for W-Pac / dateline storms):
    # split into two lon spans so both the METAR pull and NDBC filter
    # walk the same continuous axis as the viewport endpoint.
    lon_boxes = [(w, e)] if w <= e else [(w, 180.0), (-180.0, e)]

    metars: list[dict] = []
    metar_ok = True
    for (lw, le_) in lon_boxes:
        tile_obs, tile_ok = _fetch_metars_bbox(s_, lw, n, le_)
        metars.extend(tile_obs)
        metar_ok = metar_ok and tile_ok

    ndbc: list[dict] = []
    text, ndbc_ok = _fetch_ndbc_latest_text()
    if text:
        for ob in _parse_ndbc_latest(text):
            if not (s_ <= ob["lat"] <= n):
                continue
            olon = _wrap(ob["lon"])
            if any(lw <= olon <= le_ for (lw, le_) in lon_boxes):
                ndbc.append(ob)

    combined = metars + ndbc
    total_before = len(combined)
    thinned = _grid_thin_obs(combined, s_, n, lon_boxes, max_stations)

    # A degraded blend (either upstream failed) must NOT be CDN-cached for
    # 10 minutes: one bad moment on one instance was being served to every
    # user at that colo as "no obs" until the edge cache expired.
    degraded = not (metar_ok and ndbc_ok)
    return JSONResponse(
        content={
            "atcf_id": atcf_id.upper(),
            "storm_center": {"lat": center_lat, "lon": center_lon},
            "bbox": {
                "north": center_lat + half, "south": center_lat - half,
                "east": center_lon + half,  "west": center_lon - half,
            },
            "fetched_at": _dt.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ"),
            "n_obs": len(thinned),
            "n_before_thinning": total_before,
            "sources": ["METAR", "NDBC"],
            "sources_ok": {"METAR": metar_ok, "NDBC": ndbc_ok},
            "observations": thinned,
        },
        headers={"Cache-Control": "no-store" if degraded
                 else "public, max-age=300, stale-while-revalidate=600"},
    )


# ─────────────────────────────────────────────────────────────────
# Global viewport surface-obs overlay (Global Archive map). Merges
# NDBC buoys (cached global feed) with aviationweather.gov METARs
# fetched by bbox. METAR results are cached per integer-degree bbox so
# slight pans / repeated viewports reuse the same upstream pull, which
# keeps us well under any rate limit and costs ~nothing.
# ─────────────────────────────────────────────────────────────────

_METAR_BBOX_URL = "https://aviationweather.gov/api/data/metar"
_METAR_CACHE: "OrderedDict[tuple, dict]" = OrderedDict()
_METAR_CACHE_LOCK = threading.Lock()
_METAR_CACHE_TTL_S = 5 * 60       # METARs ~hourly at :53 + specials; 5 min tracks them
_METAR_CACHE_MAX = 64             # cap distinct bbox tiles held in memory


def _metar_num(v):
    """aviationweather encodes missing/variable winds as null, '', or
    strings like 'VRB'. Coerce to float or None."""
    if v is None:
        return None
    try:
        return float(v)
    except (ValueError, TypeError):
        return None


def _fetch_metars_bbox(south: float, west: float,
                       north: float, east: float) -> tuple[list[dict], bool]:
    """Cached METAR pull for an integer-degree bbox tile. Snaps the
    requested bbox out to whole degrees so adjacent viewports share a
    cache entry. Returns (obs, fresh) normalized to the same schema as
    NDBC — on upstream failure the expired cached tile (if any) is served
    with fresh=False so a fetched-empty tile and a failed fetch stop
    looking identical to callers (and to the CDN cache downstream)."""
    key = (int(math.floor(south)), int(math.floor(west)),
           int(math.ceil(north)), int(math.ceil(east)))
    now = time.time()
    with _METAR_CACHE_LOCK:
        hit = _METAR_CACHE.get(key)
        if hit and (now - hit["fetched_at"]) < _METAR_CACHE_TTL_S:
            _METAR_CACHE.move_to_end(key)
            return hit["obs"], True

    s, w, n, e = key
    url = f"{_METAR_BBOX_URL}?format=json&bbox={s},{w},{n},{e}"
    try:
        import urllib.request
        req = urllib.request.Request(url, headers={"User-Agent": "tc-atlas/1.0"})
        with urllib.request.urlopen(req, timeout=12) as resp:
            body = resp.read().decode("utf-8", errors="ignore").strip()
        # Open-ocean bboxes with no airports come back as an empty body
        # (not "[]"), which is a normal no-data case, not an error.
        raw = json.loads(body) if body else []
    except Exception as ex:
        print(f"[Surface Obs] METAR fetch failed for {key}: {ex}")
        with _METAR_CACHE_LOCK:
            stale = _METAR_CACHE.get(key)
            return (stale["obs"] if stale else []), False

    obs: list[dict] = []
    for m in (raw or []):
        lat = _metar_num(m.get("lat"))
        lon = _metar_num(m.get("lon"))
        if lat is None or lon is None:
            continue
        # Prefer reduced sea-level pressure; fall back to altimeter setting
        # (close enough for the station-plot's last-3-digits convention).
        mslp = _metar_num(m.get("slp"))
        if mslp is None:
            mslp = _metar_num(m.get("altim"))
        time_utc = (m.get("reportTime") or "").replace(" ", "T")
        if time_utc and not time_utc.endswith("Z"):
            time_utc += "Z"
        obs.append({
            "id": m.get("icaoId") or m.get("name") or "METAR",
            "name": m.get("name"),
            "lat": lat,
            "lon": lon,
            "time_utc": time_utc,
            "wind_dir_deg": _metar_num(m.get("wdir")),
            "wind_speed_kt": _metar_num(m.get("wspd")),
            "wind_gust_kt": _metar_num(m.get("wgst")),
            "air_temp_c": _metar_num(m.get("temp")),
            "dewpoint_c": _metar_num(m.get("dewp")),
            "pressure_hpa": mslp,
            "source": "METAR",
        })

    with _METAR_CACHE_LOCK:
        _METAR_CACHE[key] = {"obs": obs, "fetched_at": now}
        _METAR_CACHE.move_to_end(key)
        while len(_METAR_CACHE) > _METAR_CACHE_MAX:
            _METAR_CACHE.popitem(last=False)
    return obs, True


def _ob_richness(ob: dict) -> int:
    """Rank an ob for grid-thinning: the most complete ob wins its cell."""
    score = 0
    if ob.get("pressure_hpa") is not None:
        score += 4
    if ob.get("wind_speed_kt") is not None:
        score += 2
    if ob.get("air_temp_c") is not None:
        score += 1
    # Slight tiebreak toward buoys — offshore they're the only ob around,
    # while METARs are abundant on land anyway.
    if ob.get("source") == "NDBC":
        score += 1
    return score


def _grid_thin_obs(obs: list[dict], south: float, north: float,
                   lon_boxes: list[tuple], max_stations: int) -> list[dict]:
    """Bin obs into a lat/lon grid (~max_stations cells over the viewport)
    and keep the richest ob per cell. Keeps dense regions legible and the
    payload bounded. `lon_boxes` is the (possibly antimeridian-split) set
    of [west,east] spans, walked left-to-right as one continuous axis."""
    if len(obs) <= max_stations:
        return obs
    lat_span = max(north - south, 1e-6)
    lon_span = sum((le_ - lw) for (lw, le_) in lon_boxes) or 1e-6
    aspect = max(lon_span / lat_span, 1e-6)
    n_lat = max(1, int(round(math.sqrt(max_stations / aspect))))
    n_lon = max(1, int(round(max_stations / n_lat)))
    dlat = lat_span / n_lat
    dlon = lon_span / n_lon
    best: dict = {}
    for ob in obs:
        ilat = int((ob["lat"] - south) / dlat)
        olon = ((ob["lon"] + 180.0) % 360.0) - 180.0
        off = 0.0
        placed = 0.0
        for (lw, le_) in lon_boxes:
            if lw <= olon <= le_:
                placed = off + (olon - lw)
                break
            off += (le_ - lw)
        ilon = int(placed / dlon)
        key = (ilat, ilon)
        cur = best.get(key)
        if cur is None or _ob_richness(ob) > _ob_richness(cur):
            best[key] = ob
    return list(best.values())


@router.get("/surface-obs/viewport")
def get_surface_obs_viewport(
    north: float = Query(..., ge=-90, le=90),
    south: float = Query(..., ge=-90, le=90),
    east: float = Query(...),
    west: float = Query(...),
    max_stations: int = Query(500, ge=50, le=1500),
):
    """Surface observations inside a map viewport — METAR airports/land
    (aviationweather.gov) merged with NDBC marine buoys. Backs the Global
    Archive 'Surface Obs' overlay. Results are grid-thinned to
    <= max_stations so dense regions stay readable and payloads small.

    The frontend gates fetching by zoom; we also clamp the latitude span
    here so a hand-crafted request can't trigger a whole-globe pull.
    """
    if north <= south:
        raise HTTPException(status_code=400, detail="north must exceed south")
    if (north - south) > 60:
        raise HTTPException(status_code=400,
                            detail="latitude span too large; zoom in")

    def _wrap(x: float) -> float:
        return ((x + 180.0) % 360.0) - 180.0

    w = _wrap(west)
    e = _wrap(east)
    # Antimeridian-crossing viewport: split into two lon spans.
    lon_boxes = [(w, e)] if w <= e else [(w, 180.0), (-180.0, e)]

    metars: list[dict] = []
    metar_ok = True
    for (lw, le_) in lon_boxes:
        tile_obs, tile_ok = _fetch_metars_bbox(south, lw, north, le_)
        metars.extend(tile_obs)
        metar_ok = metar_ok and tile_ok

    ndbc: list[dict] = []
    text, ndbc_ok = _fetch_ndbc_latest_text()
    if text:
        for ob in _parse_ndbc_latest(text):
            if not (south <= ob["lat"] <= north):
                continue
            olon = _wrap(ob["lon"])
            if any(lw <= olon <= le_ for (lw, le_) in lon_boxes):
                ndbc.append(ob)

    combined = metars + ndbc
    total_before = len(combined)
    thinned = _grid_thin_obs(combined, south, north, lon_boxes, max_stations)

    # Degraded blend → keep it out of the CDN cache (see storm endpoint).
    degraded = not (metar_ok and ndbc_ok)
    return JSONResponse(
        content={
            "bbox": {"north": north, "south": south,
                     "east": east, "west": west},
            "fetched_at": _dt.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ"),
            "n_obs": len(thinned),
            "n_before_thinning": total_before,
            "sources": ["METAR", "NDBC"],
            "sources_ok": {"METAR": metar_ok, "NDBC": ndbc_ok},
            "observations": thinned,
        },
        headers={"Cache-Control": "no-store" if degraded
                 else "public, max-age=300, stale-while-revalidate=600"},
    )


# ─────────────────────────────────────────────────────────────────
# Per-station 24h time series (click an ob → history modal).
# NDBC: the realtime2/{id}.txt file carries ~45 days of obs (newest
# first). NOTE: realtime2 reports wind in m/s (unlike latest_obs.txt,
# which is already knots), so we convert. METAR: the same
# aviationweather endpoint returns a multi-hour history when given
# ids=&hours=N instead of a bbox.
# ─────────────────────────────────────────────────────────────────

_NDBC_REALTIME2_URL = "https://www.ndbc.noaa.gov/data/realtime2/{id}.txt"
_OBS_HISTORY_CACHE: "OrderedDict[tuple, dict]" = OrderedDict()
_OBS_HISTORY_LOCK = threading.Lock()
_OBS_HISTORY_TTL_S = 10 * 60
_OBS_HISTORY_MAX = 128


def _ndbc_f(v: str) -> float | None:
    """Coerce an NDBC realtime2 token to float. The realtime2 feed marks
    missing values as 'MM'; numeric values such as 999 hPa or 99 degT are
    real readings."""
    if v == "MM":
        return None
    try:
        return float(v)
    except (ValueError, TypeError):
        return None


def _parse_ndbc_realtime2(text: str, since_ts: float) -> list[dict]:
    """Parse a realtime2/{station}.txt standard-met file into ascending
    time-ordered rows since ``since_ts`` (unix seconds). Column layout
    (0-based): 0-4 YY MM DD hh mm, 5 WDIR, 6 WSPD(m/s), 7 GST(m/s),
    8 WVHT(m), 9 DPD, 10 APD, 11 MWD, 12 PRES(hPa), 13 ATMP, 14 WTMP,
    15 DEWP."""
    rows: list[dict] = []
    for line in text.splitlines():
        if not line or line.startswith("#"):
            continue
        parts = line.split()
        if len(parts) < 13:
            continue
        try:
            t = _dt(int(parts[0]), int(parts[1]), int(parts[2]),
                    int(parts[3]), int(parts[4]), tzinfo=timezone.utc)
        except (ValueError, IndexError):
            continue
        if t.timestamp() < since_ts:
            continue
        ws = _ndbc_f(parts[6])
        gst = _ndbc_f(parts[7])
        rows.append({
            "time_utc": t.strftime("%Y-%m-%dT%H:%M:%SZ"),
            "wind_dir_deg": _ndbc_f(parts[5]),
            "wind_speed_kt": ws * _MS_TO_KT if ws is not None else None,
            "wind_gust_kt": gst * _MS_TO_KT if gst is not None else None,
            "wave_height_m": _ndbc_f(parts[8]),
            "wave_period_s": _ndbc_f(parts[9]),
            "pressure_hpa": _ndbc_f(parts[12]),
            "air_temp_c": _ndbc_f(parts[13]),
            "sst_c": _ndbc_f(parts[14]),
            "dewpoint_c": _ndbc_f(parts[15]) if len(parts) > 15 else None,
        })
    rows.sort(key=lambda r: r["time_utc"])
    return rows


def _fetch_ndbc_history(station: str, since_ts: float) -> list[dict] | None:
    """None on upstream failure (distinct from a station with no recent obs)."""
    try:
        import urllib.request
        req = urllib.request.Request(
            _NDBC_REALTIME2_URL.format(id=station.upper()),
            headers={"User-Agent": "tc-atlas/1.0"})
        with urllib.request.urlopen(req, timeout=12) as resp:
            text = resp.read().decode("utf-8", errors="ignore")
    except Exception as ex:
        print(f"[Obs History] NDBC {station} fetch failed: {ex}")
        return None
    return _parse_ndbc_realtime2(text, since_ts)


def _fetch_metar_history(icao: str, hours: int,
                         since_ts: float) -> list[dict] | None:
    """None on upstream failure (distinct from a station with no recent obs)."""
    url = (f"{_METAR_BBOX_URL}?ids={icao.upper()}"
           f"&format=json&hours={hours}")
    try:
        import urllib.request
        req = urllib.request.Request(url, headers={"User-Agent": "tc-atlas/1.0"})
        with urllib.request.urlopen(req, timeout=12) as resp:
            body = resp.read().decode("utf-8", errors="ignore").strip()
        raw = json.loads(body) if body else []
    except Exception as ex:
        print(f"[Obs History] METAR {icao} fetch failed: {ex}")
        return None
    rows: list[dict] = []
    for m in (raw or []):
        time_utc = (m.get("reportTime") or "").replace(" ", "T")
        if time_utc and not time_utc.endswith("Z"):
            time_utc += "Z"
        mslp = _metar_num(m.get("slp"))
        if mslp is None:
            mslp = _metar_num(m.get("altim"))
        rows.append({
            "time_utc": time_utc,
            "wind_dir_deg": _metar_num(m.get("wdir")),
            "wind_speed_kt": _metar_num(m.get("wspd")),
            "wind_gust_kt": _metar_num(m.get("wgst")),
            "air_temp_c": _metar_num(m.get("temp")),
            "dewpoint_c": _metar_num(m.get("dewp")),
            "pressure_hpa": mslp,
        })
    rows = [r for r in rows if r["time_utc"]]
    rows.sort(key=lambda r: r["time_utc"])
    return rows


@router.get("/surface-obs/history")
def get_surface_obs_history(
    id: str = Query(..., min_length=1, max_length=12),
    source: str = Query(..., description="NDBC or METAR"),
    hours: int = Query(24, ge=1, le=48),
):
    """Recent time series for a single surface station, for the
    click-an-ob history modal. Returns ascending time-ordered rows in
    the same normalized schema the overlay uses (SI + knots)."""
    src = source.strip().upper()
    if src not in ("NDBC", "METAR"):
        raise HTTPException(status_code=400,
                            detail="source must be NDBC or METAR")
    station = id.strip()
    since_ts = time.time() - hours * 3600
    key = (src, station.upper(), hours)
    now = time.time()
    with _OBS_HISTORY_LOCK:
        hit = _OBS_HISTORY_CACHE.get(key)
        if hit and (now - hit["fetched_at"]) < _OBS_HISTORY_TTL_S:
            _OBS_HISTORY_CACHE.move_to_end(key)
            return JSONResponse(content=hit["payload"],
                                headers={"Cache-Control": "public, max-age=300"})

    if src == "NDBC":
        series = _fetch_ndbc_history(station, since_ts)
    else:
        series = _fetch_metar_history(station, hours, since_ts)

    if series is None:
        # Upstream failure: answer empty but don't memoize it or let the
        # edge cache it, so the next click retries.
        return JSONResponse(
            content={"id": station, "source": src, "hours": hours,
                     "n": 0, "series": [], "degraded": True},
            headers={"Cache-Control": "no-store"})

    payload = {
        "id": station,
        "source": src,
        "hours": hours,
        "n": len(series),
        "series": series,
    }
    with _OBS_HISTORY_LOCK:
        _OBS_HISTORY_CACHE[key] = {"payload": payload, "fetched_at": now}
        _OBS_HISTORY_CACHE.move_to_end(key)
        while len(_OBS_HISTORY_CACHE) > _OBS_HISTORY_MAX:
            _OBS_HISTORY_CACHE.popitem(last=False)
    return JSONResponse(content=payload,
                        headers={"Cache-Control": "public, max-age=300"})
