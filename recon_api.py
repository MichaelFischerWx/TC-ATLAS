"""Real-time aircraft reconnaissance API.

Serves a single per-storm JSON blob for the RT-monitor recon overlay: the
cumulative Air Force / NOAA flight-level track (HDOB, 30-s obs), dropsonde
fixes, and VDM center fixes, all keyed to an active storm's ATCF id.

Data sources (all plain HTTPS, no auth):
  HDOB (flight-level)  nhc.noaa.gov/archive/recon/{YYYY}/AHONT1|AHOPN1/   fixed-width
  VDM (center fixes)   nhc.noaa.gov/archive/recon/{YYYY}/REPNT2|REPPN2/   coded text
  Dropsonde fixes      ftp.nhc.noaa.gov/atcf/fix/f<bb><cy>{YYYY}.dat      ATCF f-deck

Design notes:
  * The HDOB line parser here is dedicated (NOT global_archive_api's MINOB
    parser) because that one drops the SFMR surface-wind column, which is a
    headline recon variable. The VDM parser IS reused by import.
  * Per-bulletin decode results are memoized by URL (bulletins are immutable
    once posted), so re-polls only fetch newly-posted files. The directory
    listing itself is cached upstream by _hrd_parse_directory (~5 min).
  * Replay: pass ?replay=YYYYMMDDHHMM&speed=N to drive the same fetch/decode
    path off a past mission on an accelerated clock — see _replay_now().
"""

import json
import logging
import math
import os
import re
import threading
import time
from datetime import datetime, timedelta, timezone

from fastapi import APIRouter, Query
from fastapi.responses import JSONResponse

logger = logging.getLogger("recon")

# Replay (?replay=) is a DEV/TEST affordance — replaying a past mission as if it
# were live. It is OFF unless RECON_ALLOW_REPLAY=1, so production never serves a
# past storm (e.g. Milton) and only ever shows the genuinely-live recon. Set the
# flag on a local/dev API to test against the real archive.
_ALLOW_REPLAY = os.environ.get("RECON_ALLOW_REPLAY", "0") == "1"

router = APIRouter(tags=["recon"])

NHC_RECON_BASE = "https://www.nhc.noaa.gov/archive/recon"

# Low-latency "newest bulletin" feeds. The archive directory above lags the live
# data by ~1-2 bulletin cycles (~20 min) during an active flight; these tgftp
# collectives hold the single most-recent HDOB per WMO header and close that gap.
# URNT15 = Atlantic HDOB, URPN15 = E-Pacific HDOB (KNHC issues recon). We try
# both issuing centers and keep whatever parses.
_LATEST_HDOB_FEEDS = {
    "AL": ["https://tgftp.nws.noaa.gov/data/raw/ur/urnt15.knhc..txt",
           "https://tgftp.nws.noaa.gov/data/raw/ur/urnt15.kwbc..txt"],
    "EP": ["https://tgftp.nws.noaa.gov/data/raw/ur/urpn15.knhc..txt",
           "https://tgftp.nws.noaa.gov/data/raw/ur/urpn15.kwbc..txt"],
}
# Same idea for VDMs (URNT12 / URPN12). The REPNT2 archive directory can trail
# the issued VDM by well over 20 min (Isaias 2026-10-07: the 14:04Z AF304 OB 09
# VDM was still missing from the archive at 14:33Z), so the center fix that
# SEAR and the Live Flight tab wait on arrived a cycle late.
_LATEST_VDM_FEEDS = {
    "AL": ["https://tgftp.nws.noaa.gov/data/raw/ur/urnt12.knhc..txt",
           "https://tgftp.nws.noaa.gov/data/raw/ur/urnt12.kwbc..txt"],
    "EP": ["https://tgftp.nws.noaa.gov/data/raw/ur/urpn12.knhc..txt",
           "https://tgftp.nws.noaa.gov/data/raw/ur/urpn12.kwbc..txt"],
}

# Per-bulletin decoded cache (filename URL -> decoded payload). Bulletins never
# change once posted, so this is unbounded-safe within a season but we cap it.
_bulletin_cache: dict = {}
_BULLETIN_CACHE_MAX = 4000

# Assembled-blob cache (cache_key -> (blob, ts)). TTL sits just OVER the 60 s
# client poll: at 50 s every poll missed and paid a full 4-8 s CPU rebuild
# (measured 2026-09-30, one storm rebuilt every ~20 s across 3 pollers), which
# starved the TDR endpoints sharing the 1-vCPU instance. Blobs are now at most
# ~70 s old — HDOBs post every 30 s, so one poll in two shows the prior blob.
_blob_cache: dict = {}
_BLOB_TTL = 70
# Single-flight per cache key: a live build takes ~5-16 s, and without this
# every request for the same storm that lands mid-build starts its own. While
# one request rebuilds, the others get the previous blob if it is younger than
# _BLOB_STALE_MAX (Cloudflare already serves up to ~105 s old via s-maxage+SWR).
_BLOB_STALE_MAX = 180
_blob_locks: dict = {}
_blob_locks_guard = threading.Lock()


def _blob_lock(key: str) -> threading.Lock:
    with _blob_locks_guard:
        lk = _blob_locks.get(key)
        if lk is None:
            if len(_blob_locks) > 400:
                _blob_locks.clear()   # held locks stay referenced by their holders
            lk = _blob_locks[key] = threading.Lock()
        return lk

# Directory-listing freshness for the recon endpoint. The shared archive default
# is 1 h (immutable data). We don't need to re-list NHC's big bulletin directories
# (1600+ files) every poll: the low-latency live feed (_fetch_latest_hdob, pulled
# on EVERY build) already keeps the HDOB track tip fresh, so the directory listing
# only supplies the cumulative history + VDM/dropsonde discovery and can lag a few
# minutes. Re-listing every poll was the dominant rebuild cost (~6-8 s); 4 min
# keeps it cheap while HDOB stays current. (Was 45 s — shorter than _BLOB_TTL,
# so every rebuild paid the re-list.)
_RECON_DIR_TTL = 240

# Replay wall-clock anchors: (atcf_id, replay_anchor, speed) -> wall_start_epoch.
_replay_anchors: dict = {}
_REPLAY_MAX_ADVANCE_S = 24 * 3600  # sim-seconds; replay freezes on full track after this
# Generic, NON-discriminating system labels USAF/NOAA put in the HDOB header when
# no NHC name applies. None of these identify a specific system, so a flight
# carrying one attaches by CORE PROXIMITY, not by label — and must never count as
# a "conflicting" (different-named-system) sortie. "INVEST" was the original case;
# "CYCLONE" is the placeholder USAF filed on AL02/AF301 (2026-07-19), which the
# INVEST-only gate misread as a conflicting name and dropped a live flight.
_GENERIC_LABELS = frozenset({"", "INVEST", "CYCLONE", "SUSPECT", "DISTURBANCE", "GENESIS"})

_STORM_GATE_DEG = 8.0   # (legacy) generous proximity window
_STORM_CORE_DEG = 5.0   # true-distance proximity for a non-conflicting flight (bare
                        # "INVEST"/unlabeled) to attach to this storm. Generous so an
                        # inbound ferry leg counts; a research flight is excluded by its
                        # CONFLICTING label regardless of distance, so this can be wide.

# HDOB mission-ID field — the token right after the aircraft tail in the header
# ("NOAA2 0201C PTC01-C  HDOB 10 20260812"). It packs mission number, CYCLONE
# NUMBER and BASIN LETTER as MMSSB, so "0201C" = mission 02, cyclone 01, Central
# Pacific = CP012026. This is the one AUTHORITATIVE storm identifier an HDOB
# carries: it holds on a ferry leg still 8° from the center, and it survives a
# header label the NHC name doesn't match (USAF filed "PTC01-C" for a storm NHC
# lists as "One-C"). USAF files a non-storm form ("WXWXA") on unnumbered
# missions, which resolves to None and leaves label/proximity attribution.
# Atlantic missions file the basin letter as "A", NOT ATCF's "L" ("2709A IAN"):
# every archive season 2018-2026 uses A, including the current one, so "L"
# here is defensive only. E/C are stable across eras. _MISSION_BASIN_LTR must
# stay AL->"L" — it feeds the ATCF short-form label match ("90L"/"01L") in
# _label_matches_storm, where the convention really is L.
_MISSION_BASIN = {"A": "AL", "L": "AL", "E": "EP", "C": "CP"}
_MISSION_BASIN_LTR = {"AL": "L", "EP": "E", "CP": "C"}   # ATCF short-form letters


def _mission_atcf(token: str, year: int):
    """'0201C' + 2026 -> 'CP012026'; '2709A' + 2022 -> 'AL092022'.
    None for a non-storm mission id ('WXWXA', '07WSA') or serial."""
    m = re.fullmatch(r"\d{2}(\d{2})([ALEC])", (token or "").upper().strip())
    if not m or m.group(1) == "00":
        return None
    return "%s%s%04d" % (_MISSION_BASIN[m.group(2)], m.group(1), year)


def _label_matches_storm(lbl: str, atcf_id: str, name: str = "") -> bool:
    """True only when an HDOB/TEMP-DROP system label SPECIFICALLY identifies this
    storm. Matching is name-INVARIANT (basin+cyclone AL01, short form 01L, and
    the bare cyclone number for a PTC/TD placeholder like PTC01-C) so it survives
    a TD→TS rename and a header label NHC's own name doesn't match — the storm's
    ATCF identity never changes. A bare generic 'INVEST' (no number) is
    deliberately NOT a match: it can't distinguish two simultaneous invests, so
    those rely on position instead.

    Module-level so the ✈ RECON badge (ir_monitor_api._has_active_recon) and the
    recon blob's own attribution apply ONE rule. They used to disagree — the
    badge compared the header label to the display name verbatim, so a NOAA2
    sortie filed as "PTC01-C" never flagged the storm NHC calls "One-C"."""
    n = re.sub(r"[^A-Z0-9]", "", (lbl or "").upper())
    if n in _GENERIC_LABELS:
        return False
    atcf_id = (atcf_id or "").upper()
    bcy = atcf_id[:4]                  # e.g. AL01 / AL90
    cy = atcf_id[2:4]                  # 01 / 90
    # Only NHC's own basins have a recon short form. Elsewhere (WP/IO/SH) there is
    # no basin letter, and matching on the bare cyclone number would fire on any
    # label that merely CONTAINS those two digits — WP01 on a "PTC01-C" bulletin.
    basin_ltr = _MISSION_BASIN_LTR.get(atcf_id[:2], "")
    # The query "name" is the storm display name ("One", "Milton", "Invest 90L").
    # For invests the meaningful identifier is the number/suffix ("90L"), so strip
    # the generic "INVEST" prefix to get the discriminating token.
    norm_q = re.sub(r"[^A-Z0-9]", "", (name or "").upper())
    qword = norm_q[6:] if norm_q.startswith("INVEST") else norm_q   # INVEST90L -> 90L
    if bcy and bcy in n:                       # AL01 / AL90 (basin+cyclone #)
        return True
    if basin_ltr and (cy + basin_ltr) in n:    # 01L / 90L / 01C — ATCF short form
        return True
    # PTC/TD placeholders carry the cyclone number with the basin letter split off
    # by a hyphen ("PTC01-C" -> PTC01C, which the short form above catches) or
    # dropped entirely ("PTC01", "TD01"). Anchor on the leading placeholder word so
    # a name that merely contains the digits can't collide.
    if basin_ltr and re.fullmatch(
            r"(?:PTC|TD|TS|STS|HU|PC)0*" + cy + "[" + basin_ltr + "]?", n):
        return True
    if qword and len(qword) >= 2 and (qword == n or qword in n or n in qword):
        return True                            # MILTON, ONE, 90L, INVEST90L
    return False


# ── basin → archive directory mapping ────────────────────────────────────────

def _basin_dirs(atcf_id: str) -> dict:
    """Map an ATCF id to its NHC recon directory + f-deck filename prefixes."""
    b = (atcf_id or "").upper()[:2]
    if b in ("EP", "CP"):
        return {"hdob": "AHOPN1", "vdm": "REPPN2", "drop": "REPPN3", "fdeck_basin": b.lower()}
    # Atlantic (and a sane default for anything else NHC archives this way)
    return {"hdob": "AHONT1", "vdm": "REPNT2", "drop": "REPNT3", "fdeck_basin": "al"}


# ── coordinate + field helpers ───────────────────────────────────────────────

def _parse_latlon_token(tok: str):
    """'3009N' -> 30.15 ; '08921W' -> -89.35 ; returns None on missing/junk."""
    tok = (tok or "").rstrip(";")
    if not tok or tok.startswith("/"):
        return None
    hem = tok[-1].upper()
    num = tok[:-1]
    if hem not in ("N", "S", "E", "W") or len(num) < 4 or not num.isdigit():
        return None
    deg = int(num[:-2]) + int(num[-2:]) / 60.0
    if hem in ("S", "W"):
        deg = -deg
    return round(deg, 3)


def _safe_div10(tok, signed=False):
    """Decode a tenths-coded field ('+027' -> 2.7, '5990' -> 599.0). None on '/'."""
    tok = (tok or "").rstrip(";")
    if not tok or "/" in tok:
        return None
    try:
        return round(int(tok) / 10.0, 1)
    except ValueError:
        return None


def _decode_fl_pres(tok):
    """Decode the HDOB static-pressure field (field 3). It's pressure×10 with the
    leading thousands digit dropped, so a near-surface reading ≥1000 mb (e.g.
    1002.3 mb → '0023') decodes naively to 2.3 — add the 1000 back. Recon never
    flies above ~150 mb, so any sub-100 mb decode means the leading 1 was dropped.
    Without this, low-level legs inject 2-12 mb values that wreck the chart's
    pressure axis."""
    p = _safe_div10(tok)
    if p is None:
        return None
    return round(p + 1000.0, 1) if p < 100 else p


def _deg_dist(lat1, lon1, lat2, lon2) -> float:
    """Approx great-circle separation in degrees (cos-lat scaled longitude)."""
    dlat = lat1 - lat2
    dlon = (lon1 - lon2) * math.cos(math.radians((lat1 + lat2) / 2.0))
    return math.sqrt(dlat * dlat + dlon * dlon)


def _safe_int(tok):
    tok = (tok or "").rstrip(";")
    if not tok or "/" in tok:
        return None
    try:
        return int(tok)
    except ValueError:
        return None


# ── HDOB (flight-level) ──────────────────────────────────────────────────────

def _parse_hdob_line(fields: list, base_date: datetime):
    """Decode one 30-s HDOB observation line into a dict (or None).

    Field layout (NHC abouthdobs_2007):
      0 HHMMSS  1 lat  2 lon  3 staticP(x10)  4 geoAlt(m)  5 extrapSfcP/Dval
      6 Tair(x10)  7 Tdew(x10)  8 dir+spd(dddsss)  9 peakFLwind(kt)
      10 SFMRsfcWind(kt)  11 SFMRrain(mm/hr)  12 QCflags
    """
    if len(fields) < 10:
        return None
    t = fields[0].rstrip(";")
    if not t.isdigit() or len(t) < 6:
        return None
    hh, mm, ss = int(t[:2]), int(t[2:4]), int(t[4:6])
    if hh > 47 or mm > 59 or ss > 59:
        return None

    lat = _parse_latlon_token(fields[1])
    lon = _parse_latlon_token(fields[2])
    if lat is None or lon is None:
        return None
    # Reject missing-position placeholders (0000N/00000W → exactly 0°): HDOB
    # never legitimately reports 0° lat/lon, and these draw stray barbs at the
    # equator/prime meridian and blow up any track-bounds fit.
    if abs(lat) < 0.05 or abs(lon) < 0.05:
        return None

    # Wind dir/speed combined as dddsss
    wdir = wspd = None
    wc = fields[8].rstrip(";") if len(fields) > 8 else ""
    if len(wc) >= 6 and wc.isdigit():
        wdir, wspd = int(wc[:3]), int(wc[3:])

    # obs hour may roll past 24 to flag the next UTC day
    day_off, hh_wrap = divmod(hh, 24)
    obs_dt = base_date.replace(hour=hh_wrap, minute=mm, second=ss) + timedelta(days=day_off)

    # Field 5 is the extrapolated SURFACE pressure OR the geopotential D-value,
    # and WHICH one is decided by the flight level, not by the value (NHC HDOB
    # spec): static pressure >= 550.0 mb (at/below the 550-mb level) -> surface
    # pressure in tenths with the leading 1 dropped ("9462" = 946.2, "0089" =
    # 1008.9); above 550 mb -> D-value in meters, negative values +5000. Deciding
    # by value range (the old rule) read every eyewall SLP below 1000 mb — the
    # headline number of a penetration — as a -4xxx m D-value (Lowell, 2026-09-04:
    # 931 mb in the eye came through as None), and a +277 m D-value at 547 mb as
    # a 1027.7-mb surface pressure. Global-archive parser uses the same rule.
    _xxxx = _safe_int(fields[5])
    _flp = _decode_fl_pres(fields[3])
    extrap_sfc_p_mb = dval_m = None
    if _xxxx is not None:
        if _flp is not None and _flp >= 550.0:
            extrap_sfc_p_mb = round(1000 + _xxxx / 10.0, 1) if _xxxx < 1000 else round(_xxxx / 10.0, 1)
        elif _flp is not None:
            dval_m = -(_xxxx - 5000) if _xxxx >= 5000 else _xxxx
        else:   # no usable flight level: fall back to the value-range heuristic
            if _xxxx >= 5000:
                dval_m = -(_xxxx - 5000)
            elif _xxxx < 1000:
                extrap_sfc_p_mb = round(1000 + _xxxx / 10.0, 1)
            else:
                extrap_sfc_p_mb = round(_xxxx / 10.0, 1)

    return {
        "t": obs_dt.strftime("%Y-%m-%dT%H:%M:%SZ"),
        "lat": lat, "lon": lon,
        "fl_pres_mb": _flp,
        "geo_alt_m": _safe_int(fields[4]),
        "sfc_p_or_dval": _safe_int(fields[5]),
        "extrap_sfc_p_mb": extrap_sfc_p_mb,
        "dval_m": dval_m,
        "temp_c": _safe_div10(fields[6]),
        "dewpt_c": _safe_div10(fields[7]),
        "wdir": wdir,
        "wspd_kt": wspd,
        "peak_fl_kt": _safe_int(fields[9]) if len(fields) > 9 else None,
        "sfmr_kt": _safe_int(fields[10]) if len(fields) > 10 else None,
        "sfmr_rain": _safe_int(fields[11]) if len(fields) > 11 else None,
        "qc": fields[12].rstrip(";") if len(fields) > 12 else None,
    }


# ── HDOB QC: radar-altimeter excursions ─────────────────────────────────────
#
# The extrapolated surface pressure is hydrostatic from the geopotential (radar)
# altitude at flight level. When the radar altimeter drops out — heavy rain,
# sea spray, a steep bank — the reported altitude can fall hundreds of metres
# in one 30-s ob while the static pressure does not move, and the extrapolated
# SLP plunges with it (Lowell 2026-09-06, AF309 08:25-08:29Z: altitude 3084 ->
# 2323 m at a constant 697 mb, "SLP" 1000 -> 916 mb, 100+ km from the eye, wind
# 50 kt, message QC flags 00). The bulletin does not flag it, so we do: an
# altitude change of more than ALT_EXC_DZ_M between consecutive obs with the
# static pressure changing less than ALT_EXC_DP_MB opens an excursion; it stays
# open until the altitude is back within ALT_EXC_RECOVER_M of the last good
# value, or the pressure moves more than ALT_EXC_LEVEL_DP_MB (a real level
# change). Real descents/climbs (dz/dp ~ 10-15 m/mb) never trip the entry test.
# Masked obs keep their winds/SFMR; only the pressure-derived fields are nulled
# and the ob is tagged qc_alt_excursion so the chart/tiles skip it.
#
# 2026-09-22 (Polo, NOAA3 18:11-18:15Z): a REAL eye trips the residual test.
# The plane held 694 mb while the geometric height of that surface fell
# 2680 -> 2220 m over ~90 s into an 889-mb pinhole eye -- hydrostatically the
# same signature as an altimeter dropout, and the site blanked the record
# pressure while the 1-s stream (unmasked) had it. The discriminator is the
# RATE: a dropout is a step of hundreds of metres in one ob (Lowell: 761 m in
# 30 s = 25 m/s) while the 700-mb surface into a Cat-5 eye descends at ~5-8
# m/s at P-3 ground speed. An excursion now opens only when the residual also
# GREW faster than ALT_EXC_RATE_MS; a gradual real descent never trips it.
ALT_EXC_DZ_M, ALT_EXC_RECOVER_M = 60.0, 50.0   # residual vs the hydrostatic expectation (m)
ALT_EXC_RATE_MS = 12.0                           # residual growth rate that marks a dropout (m/s)
ALT_EXC_GAP_S = 600.0                            # data gap that resets the test (s)


def _ob_gap_s(a, b) -> float:
    try:
        ta = datetime.fromisoformat(str(a["t"]).replace("Z", "").split(".")[0])
        tb = datetime.fromisoformat(str(b["t"]).replace("Z", "").split(".")[0])
        return (tb - ta).total_seconds()
    except Exception:
        return 0.0


def _mask_altitude_excursions(track: list) -> list:
    """Null extrap_sfc_p_mb / dval_m through radar-altimeter excursions (see above).
    `track` must be one aircraft's obs in time order. Returns the same list.

    Hydrostatic form: the altitude a real level change should produce is
    dz_exp = -(R*T/(g*p))*dp (~11 m/mb at 700 mb, ~40 m/mb at 150 mb, T from
    the ob or a standard lapse); the residual alt - ref, where ref follows
    the altitude outside excursions and advances by dz_exp inside them, is
    what must stay small. This holds at every flight level -- the earlier
    fixed-threshold form flagged the G-IV's 60-m climb steps at 150 mb."""
    in_exc, ref, prev = False, None, None
    for ob in track:
        alt, sp = ob.get("geo_alt_m"), ob.get("fl_pres_mb")
        if prev is not None and _ob_gap_s(prev, ob) > ALT_EXC_GAP_S:
            in_exc, ref, prev = False, alt, ob       # a data gap: start over from here
            continue
        if prev is not None and alt is not None and sp is not None \
                and prev.get("geo_alt_m") is not None and prev.get("fl_pres_mb") is not None and sp > 0:
            dp = sp - prev["fl_pres_mb"]
            tc = ob.get("temp_c") if ob.get("temp_c") is not None else prev.get("temp_c")
            T = (tc + 273.15) if tc is not None else (288.15 - 0.0065 * alt)
            dz_exp = -(287.05 * T / (9.80665 * (0.5 * (sp + prev["fl_pres_mb"])))) * dp
            if ref is None:
                ref = prev["geo_alt_m"]
            ref = ref + dz_exp                       # where the altitude should be now
            resid = alt - ref
            if not in_exc:
                gap = max(_ob_gap_s(prev, ob), 1.0)
                if abs(resid) > ALT_EXC_DZ_M and abs(resid) / gap > ALT_EXC_RATE_MS:
                    in_exc = True                    # ref stays hydrostatic from the last good alt
                else:
                    ref = alt                        # follow the altitude outside excursions (incl. a real eye)
            elif abs(resid) <= ALT_EXC_RECOVER_M:
                in_exc, ref = False, alt
        else:
            ref = alt if alt is not None else ref
        if in_exc:
            ob["qc_alt_excursion"] = True
            ob["extrap_sfc_p_mb"] = None
            ob["dval_m"] = None
        prev = ob
    return track


def _parse_hdob_bulletin(text: str, fname_dt: datetime):
    """Parse one URNT15/AHONT1 bulletin -> {tail, storm, atcf, obs:[...]} (or None).

    `storm` is the system label the aircraft is flying (the token before HDOB,
    e.g. ONE / AL01 / INVEST / a research-campaign name like TEXAQS11) — used to
    keep a non-TC research flight out of an actual storm's track.
    `atcf` is the storm this mission was FILED for, decoded from the mission-ID
    field (see _mission_atcf) — authoritative when present, None otherwise."""
    lines = text.strip().splitlines()
    tail = None
    storm = None
    mission = None
    base_date = fname_dt
    obs = []
    in_data = False
    for ln in lines:
        s = ln.strip()
        if not s:
            continue
        up = s.upper()
        if up.startswith(("URNT15", "AHONT1", "AHOPN1")) and " " in s:
            in_data = False
            continue
        # Info line carries the aircraft tail, the system label, + an 8-digit date
        if (not in_data) and ("HDOB" in up):
            parts = up.split()
            for p in parts:
                if re.fullmatch(r"(AF|NOAA)\d+", p):
                    tail = p
                if len(p) == 8 and p.isdigit():
                    try:
                        base_date = datetime(int(p[:4]), int(p[4:6]), int(p[6:8]),
                                             tzinfo=timezone.utc)
                    except ValueError:
                        pass
            # storm label = token immediately before HDOB. A valid label always
            # contains a letter (ONE / INVEST / SURVEY / AL01 / 90L); reject a
            # pure-digit token (a mission/serial number that occasionally lands
            # in that slot) so it can't masquerade as the system name.
            if "HDOB" in parts:
                hi = parts.index("HDOB")
                if hi >= 1:
                    cand = parts[hi - 1]
                    if re.search(r"[A-Z]", cand):
                        storm = cand
                # Mission id: the field after the tail. Scan the header tokens
                # rather than fixing an index — the label slot is sometimes
                # empty, which shifts everything left.
                for p in parts[1:hi]:
                    if _mission_atcf(p, base_date.year):
                        mission = p
                        break
            in_data = True
            continue
        if in_data:
            if up in ("NNNN", "$$") or up.startswith("REMARKS"):
                in_data = False
                continue
            row = _parse_hdob_line(s.split(), base_date)
            if row:
                obs.append(row)
    if not obs:
        return None
    return {"tail": tail or "UNKN", "storm": storm, "mission": mission,
            "atcf": _mission_atcf(mission, base_date.year), "obs": obs}


# ── dropsondes (REPNT3 TEMP DROP) ────────────────────────────────────────────
#
# f-deck DRPS fixes carry no position for many storms (they're intensity-only),
# so dropsonde *locations* come from the TEMP DROP bulletins. We don't decode the
# full thermodynamic profile — just the release/splash position + time and the
# boundary-layer / surface (WL150) winds, which is the clickable-marker payload.

def _relspg_to_deg(d: str, ndeg: int):
    """REL/SPG coordinate -> decimal degrees magnitude.

    The ASPEN/AOC-appended REL (release) and SPG (splash) coords in a TEMP DROP
    are DEGREES + HUNDREDTHS packed without the point: 'DDdd' lat / 'DDDdd' lon
    (e.g. 2889N = 28.89°, 09342W = 93.42°). This is NOT degrees-minutes — the
    trailing pair routinely exceeds 59 (2889, 2599, 2861), which decimal-minutes
    can't represent. Decoding it as DDMM put sondes ~0.4-0.6° off (the bug TT's
    plot exposed). HDOB lat/lon, by contrast, ARE DDMM — see _parse_latlon_token."""
    return int(d[:ndeg]) + int(d[ndeg:]) / 100.0


# Mandatory-level pressure indicators (FM-37 TEMP) → mb.
_TEMP_MAND_P = {"00": 1000, "92": 925, "85": 850, "70": 700, "50": 500,
                "40": 400, "30": 300, "25": 250, "20": 200, "15": 150, "10": 100}
# Climatological thousands base for the coded geopotential height at each level
# (the coded 3 digits carry only the lower part). 1000 mb is handled separately
# (it can be slightly negative). e.g. 850 mb "473" → 1473 m.
_TEMP_MAND_HGT_BASE = {925: 0, 850: 1000, 700: 3000, 500: 5000, 400: 7000,
                       300: 9000, 250: 10000, 200: 11000, 150: 13000, 100: 16000}


def _td_temp(grp: str):
    """TTTaDD group → (temp_C, dewpoint_C). Temp is tenths with the last digit's
    PARITY giving the sign (even +, odd −); DD is dewpoint depression (00-50 ⇒
    ×0.1 °C, 56-99 ⇒ whole °C minus 50). Returns (None, None) on a missing group."""
    if not grp or "/" in grp or len(grp) < 3 or not grp[:3].isdigit():
        return None, None
    ttt = int(grp[:3])
    temp = ttt / 10.0
    if ttt % 2 == 1:           # odd units digit → negative
        temp = -temp
    td = None
    if len(grp) >= 5 and grp[3:5].isdigit():
        dd = int(grp[3:5])
        depr = dd / 10.0 if dd <= 50 else float(dd - 50)
        td = round(temp - depr, 1)
    return round(temp, 1), td


# Physical ceiling for any sonde wind we will publish (kt). The strongest
# dropsonde wind on record is ~215 kt; anything above this is a decode
# artefact (a section marker read as ddff, a garbled BUFR level), never data.
_SONDE_MAX_KT = 250.0


def _td_wind(grp: str):
    """ddff group → (dir_deg, speed_kt). Direction is to the nearest 5°; a units
    digit of 1-4 means that many hundreds of knots are folded out of the speed
    (FM-37 high-wind convention). Returns (None, None) on a missing group."""
    if not grp or "/" in grp or len(grp) < 5 or not grp.isdigit():
        return None, None
    d3, ff = int(grp[:3]), int(grp[3:5])
    extra = d3 % 5
    if extra:                  # speed ≥ 100 kt: hundreds encoded into direction
        ff += extra * 100
        d3 -= extra
    if ff > _SONDE_MAX_KT:     # no dropsonde has ever measured this; a marker/garbled group
        return None, None
    return d3 % 360, ff


def _td_pres(ppp: str, prev=None):
    """3-digit pressure → mb. Values < 100 carry an implied leading 1 (e.g. 006 ⇒
    1006 near the surface). `prev` keeps the sequence monotonic-decreasing as a
    tie-break for the rare ambiguous case."""
    if not ppp.isdigit():
        return None
    p = int(ppp)
    if p < 100:
        p += 1000
    return p


def _decode_tempdrop_profile(text: str) -> dict:
    """Decode the FM-37 TEMP DROP coded profile → {mandatory, sig_temp, sig_wind}.

    Each list element is {p, t, td, wdir, wspd, hgt} (subset per section). This is
    the same data Tropical Tidbits plots; verified field-for-field against a known
    sonde. Best-effort — a malformed section is skipped, never raised."""
    mand, sig_t, sig_w = [], [], []

    def _section(tag, end_tags):
        m = re.search(r"\b" + tag + r"\b(.*?)(?:" + "|".join(end_tags) + r"|$)",
                      text, re.DOTALL)
        return m.group(1).split() if m else []

    # ── XXAA mandatory levels (skip XXAA, YYGGId, 3 location groups) ──
    try:
        g = _section("XXAA", ["XXBB", "XXCC", "31313", "51515", "61616"])
        i = 4                       # past YYGGId(0) + lat(1)/lon(2)/marsden(3)
        while i + 2 < len(g):
            grp = g[i]
            ind = grp[:2]
            if ind in ("88", "77", "66") or grp.startswith(("31313", "51515", "21212")):
                break               # tropopause / max-wind / section change
            if grp[:2] == "99":     # surface: 99 + sfc pressure
                p = _td_pres(grp[2:5]); hgt = 0
            elif ind in _TEMP_MAND_P:
                p = _TEMP_MAND_P[ind]
                if grp[2:5].isdigit():
                    raw = int(grp[2:5])
                    if p == 1000:                 # 1000 mb height can be slightly negative
                        hgt = -(raw - 500) if raw >= 500 else raw
                    else:
                        hgt = raw + _TEMP_MAND_HGT_BASE.get(p, 0)
                else:
                    hgt = None
            else:
                break
            t, td = _td_temp(g[i + 1])
            wgrp = g[i + 2]
            # The wind group may be ABSENT on the last level (Polo 2026-09-22 OB 06:
            # "70388 16200 88999" -- the 700-mb wind is simply not there and the
            # tropopause marker follows). Decoding "88999" as ddff gave 165 deg /
            # 499 kt. A terminator in the wind slot means missing wind, end of section.
            if wgrp[:2] in ("88", "77", "66") or wgrp.startswith(("31313", "51515", "21212")):
                if p is not None:
                    mand.append({"p": p, "hgt": hgt, "t": t, "td": td, "wdir": None, "wspd": None})
                break
            wd, ws = _td_wind(wgrp)
            if p is not None:
                mand.append({"p": p, "hgt": hgt, "t": t, "td": td,
                             "wdir": wd, "wspd": ws})
            i += 3
    except Exception as e:
        logger.debug("tempdrop XXAA decode: %s", e)

    # ── XXBB significant temperature levels (pairs nnPPP / TTTaDD) ──
    try:
        g = _section("XXBB", ["21212", "31313", "51515", "61616"])
        i = 4
        while i + 1 < len(g):
            ga = g[i]
            if not ga[:5].isdigit():
                break
            p = _td_pres(ga[2:5])
            t, td = _td_temp(g[i + 1])
            if p is not None and t is not None:
                sig_t.append({"p": p, "t": t, "td": td})
            i += 2
    except Exception as e:
        logger.debug("tempdrop XXBB decode: %s", e)

    # ── 21212 significant wind levels (pairs nnPPP / ddff) ──
    try:
        m = re.search(r"\b21212\b(.*?)(?:31313|51515|61616|$)", text, re.DOTALL)
        g = m.group(1).split() if m else []
        i = 0
        while i + 1 < len(g):
            ga = g[i]
            if not ga[:5].isdigit():
                break
            p = _td_pres(ga[2:5])
            wd, ws = _td_wind(g[i + 1])
            if p is not None and ws is not None:
                sig_w.append({"p": p, "wdir": wd, "wspd": ws})
            i += 2
    except Exception as e:
        logger.debug("tempdrop sigwind decode: %s", e)

    return {"mandatory": mand, "sig_temp": sig_t, "sig_wind": sig_w}


def _join_62626(text: str) -> str:
    """The 62626 remark line is wrapped at a fixed width, often INSIDE a token:
    'WL\\n150 10100 078', 'WL150 2\\n5517' (Isaias 2026-10-09 AF301 OB 05-07). Read
    raw, such a message had no WL150 or MBL (16% of 2026 sonde messages) and, when
    the break fell in REL/SPG, no position, so the sonde was dropped. Delete the line
    breaks inside each 62626 ... '=' block (spaces kept). The coded sections wrap
    between groups and are decoded from the raw text, never from this."""
    return re.sub(r"62626[^=]*", lambda m: re.sub(r"\r?\n", "", m.group(0)), text)


def _parse_tempdrop_bulletin(text: str, fname_dt: datetime) -> list:
    """Parse a REPNT3/REPPN3 TEMP DROP bulletin -> list of dropsonde dicts."""
    out = []
    tail = storm = ob = None
    m = re.search(r"61616\s+(\w+)\s+\w+\s+([A-Z][A-Z0-9\-]+)\s+OB\s+(\d+)", text)
    if m:
        tail, storm, ob = m.group(1).upper(), m.group(2).upper(), m.group(3)
    # Remarks come from the rejoined 62626 block; \s* (not \s+) between tokens,
    # because where the wrap fell on a space the archive drops it and tokens touch.
    rmk = _join_62626(text)
    # dddff with the FM-37 high-wind fold (28660 = 285° / 160 kt) — read literally
    # these lost the hundreds digit on every eyewall drop ≥ 100 kt.
    mbl = re.search(r"MBL\s*WND\s*(\d{5})", rmk)
    wl = re.search(r"WL150\s*(\d{5})", rmk)
    mbl_dir, mbl_kt = _td_wind(mbl.group(1)) if mbl else (None, None)
    sfc_dir, sfc_kt = _td_wind(wl.group(1)) if wl else (None, None)
    profile = _decode_tempdrop_profile(text)   # FM-37 mandatory + sig levels (skew-T)

    seen = set()
    for mm in re.finditer(
        r"REL\s*(\d{4})([NS])(\d{5})([EW])\s*(\d{6})"
        r"(?:\s*SPG?\s*(\d{4})([NS])(\d{5})([EW])\s*(\d{6}))?", rmk):
        rlat = _relspg_to_deg(mm.group(1), 2) * (1 if mm.group(2) == "N" else -1)
        rlon = _relspg_to_deg(mm.group(3), 3) * (1 if mm.group(4) == "E" else -1)
        if abs(rlat) < 0.05 or abs(rlon) < 0.05:
            continue  # missing-position placeholder
        rt = mm.group(5)
        hh, mn, ss = int(rt[:2]) % 24, int(rt[2:4]), int(rt[4:6])
        dt = fname_dt.replace(hour=hh, minute=mn, second=ss)
        if dt > fname_dt + timedelta(hours=2):  # drop precedes transmission
            dt -= timedelta(days=1)
        key = (rt, round(rlat, 2), round(rlon, 2))  # REL/SPG repeats per XXAA/XXBB
        if key in seen:
            continue
        seen.add(key)
        splat = splon = None
        if mm.group(6):
            splat = round(_relspg_to_deg(mm.group(6), 2) * (1 if mm.group(7) == "N" else -1), 3)
            splon = round(_relspg_to_deg(mm.group(8), 3) * (1 if mm.group(9) == "E" else -1), 3)
        out.append({
            "t": dt.strftime("%Y-%m-%dT%H:%M:%SZ"),
            "lat": round(rlat, 3), "lon": round(rlon, 3),
            "splash_lat": splat, "splash_lon": splon,
            "sfc_dir": sfc_dir, "sfc_wind_kt": sfc_kt,
            "mbl_dir": mbl_dir, "mbl_wind_kt": mbl_kt,
            "tail": tail, "storm": storm, "ob": ob,
            "profile": profile,
        })
    return out


# ── high-resolution dropsondes (NWS tgftp BUFR, WMO template 309053) ─────────
#
# TEMP DROP carries only mandatory + significant levels (~15-25 per sonde). The
# NWS "high-resolution" dropwinsonde feed carries the full ASPEN-processed
# profile (~250 levels: 1-s pressure, height, T, Td, wind, and the sonde's
# lat/lon drift), one BUFR message per file in a ~300-slot RING BUFFER that is
# overwritten as new sondes post — so every message we see is archived to GCS
# (recon/sondes-hires/v1/<day>/<id>.json) by content, and the archive is read
# back for the look-back window, which also makes the set identical across
# API instances. Michael asked for this 2026-09-22 (Polo: BUFR sondes were on
# the feed while the REPPN3 attribution returned none).
#
# A message is matched to its TEMP DROP twin by (tail, OB number), else by
# time + position; unmatched ones are listed as dropsondes in their own right
# (src "bufr"), so a sonde appears as soon as EITHER feed has it.

_HIRES_BASE = "https://tgftp.nws.noaa.gov/SL.us008001/DF.bf/DC.vsndn/DS.dropw/RE.high/"
_HIRES_LIST_TTL = 60          # ls-lt is tiny; a new sonde shows within a minute
_HIRES_GCS_PREFIX = "recon/sondes-hires/v1"
_HIRES_GCS_LIST_TTL = 300
_HIRES_MAX_AGE_H = 72         # ignore ring-buffer slots older than this
_hires_list_cache = {"ts": 0.0, "rows": []}
_hires_slot_seen: dict = {}   # (name, size, mtime_iso) -> [ids] | None (None = undecodable)
_hires_by_id: dict = {}       # id -> full sonde dict (levels included); insertion-ordered
_HIRES_BY_ID_MAX = 1500       # cap (oldest-inserted dropped); a build window needs a few hundred
_hires_gcs_days: dict = {}    # day 'YYYY-MM-DD' -> ts of last archive listing
_hires_lock = threading.Lock()   # eccodes is not thread-safe; decode serially


def _hires_remember(sid: str, s: dict) -> None:
    """Store a decoded sonde under ``sid`` (no-op if present), keeping
    _hires_by_id at most _HIRES_BY_ID_MAX entries."""
    if sid in _hires_by_id:
        return
    _hires_by_id[sid] = s
    while len(_hires_by_id) > _HIRES_BY_ID_MAX:
        try:
            _hires_by_id.pop(next(iter(_hires_by_id)), None)
        except (StopIteration, RuntimeError):
            break


_MONTHS = {m: i for i, m in enumerate(
    ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"], 1)}


def _hires_fetch_bytes(url: str, timeout: int = 20):
    import urllib.request
    try:
        req = urllib.request.Request(url, headers={"User-Agent": "TC-ATLAS recon/1.0"})
        with urllib.request.urlopen(req, timeout=timeout) as r:
            return r.read()
    except Exception as e:
        logger.debug("hires fetch failed %s: %s", url, e)
        return None


def _hires_list(now: datetime) -> list:
    """[(name, size, mtime_dt)] from the directory's `ls-lt` (newest first).
    The listing has no year: assume the current one, roll back at New Year."""
    if (time.time() - _hires_list_cache["ts"]) < _HIRES_LIST_TTL:
        return _hires_list_cache["rows"]
    raw = _hires_fetch_bytes(_HIRES_BASE + "ls-lt", timeout=15)
    if raw is None:
        return _hires_list_cache["rows"]
    rows = []
    for line in raw.decode("ascii", "replace").splitlines():
        m = re.match(r"^\S+\s+\d+\s+\S+\s+\S+\s+(\d+)\s+([A-Z][a-z]{2})\s+(\d{1,2})\s+(\d{2}):(\d{2})\s+(sn\.\d+\.bin)$", line.strip())
        if not m:
            continue
        size, mon, day, hh, mn, name = int(m.group(1)), _MONTHS.get(m.group(2)), int(m.group(3)), int(m.group(4)), int(m.group(5)), m.group(6)
        if not mon:
            continue
        try:
            mt = datetime(now.year, mon, day, hh, mn, tzinfo=timezone.utc)
        except ValueError:
            continue
        if mt > now + timedelta(days=2):        # December listing read in January
            mt = mt.replace(year=now.year - 1)
        rows.append((name, size, mt))
    _hires_list_cache.update(ts=time.time(), rows=rows)
    return rows


def _hires_decode(raw: bytes):
    """One BUFR dropsonde message -> sonde dict (levels surface-first), or None.
    Missing values arrive as -1e100 / 2147483647 and become None."""
    try:
        import eccodes as ec
    except Exception as e:  # pragma: no cover
        logger.warning("eccodes unavailable, hires sondes off: %s", e)
        return None
    i = raw.find(b"BUFR")
    if i < 0:
        return None
    h = None
    try:
        with _hires_lock:
            h = ec.codes_new_from_message(raw[i:])
            ec.codes_set(h, "unpack", 1)

            def one(key, default=None):
                try:
                    v = ec.codes_get(h, key)
                except Exception:
                    return default
                if isinstance(v, str):
                    return v.strip() or default
                return v

            def arr(key):
                try:
                    return list(ec.codes_get_array(h, key))
                except Exception:
                    return []

            yr, mo, dy, hh, mn, ss = (one(k, 0) for k in ("year", "month", "day", "hour", "minute", "second"))
            lat, lon = one("latitude"), one("longitude")
            tail = str(one("aircraftFlightNumber", "") or "").upper()
            ob = one("observationSequenceNumber")
            P = arr("pressure"); Z = arr("nonCoordinateGeopotentialHeight")
            T = arr("airTemperature"); TD = arr("dewpointTemperature")
            WD = arr("windDirection"); WS = arr("windSpeed"); DT = arr("timePeriod")
            DLAT = arr("latitudeDisplacement"); DLON = arr("longitudeDisplacement")
    except Exception as e:
        logger.warning("hires BUFR decode failed: %s", e)
        return None
    finally:
        if h is not None:
            try:
                ec.codes_release(h)
            except Exception:
                pass
    if not P or lat is None or lon is None or abs(lat) > 1e50 or not yr:
        return None

    def ok(v):
        return v is not None and -1e50 < v < 1e9

    def num(v, nd=1):
        return round(float(v), nd) if ok(v) else None

    n = len(P)
    lv = {"p_hpa": [], "z_m": [], "t_c": [], "td_c": [], "wdir": [], "wspd_kt": [], "dt_s": [], "lat": [], "lon": []}
    for k in range(n):
        if not ok(P[k]):
            continue
        lv["p_hpa"].append(round(P[k] / 100.0, 1))
        lv["z_m"].append(int(Z[k]) if k < len(Z) and ok(Z[k]) else None)
        lv["t_c"].append(num(T[k] - 273.15) if k < len(T) and ok(T[k]) else None)
        lv["td_c"].append(num(TD[k] - 273.15) if k < len(TD) and ok(TD[k]) else None)
        lv["wdir"].append(int(round(WD[k])) if k < len(WD) and ok(WD[k]) else None)
        lv["wspd_kt"].append(num(WS[k] * 1.943844) if k < len(WS) and ok(WS[k]) and WS[k] * 1.943844 <= _SONDE_MAX_KT else None)
        lv["dt_s"].append(int(DT[k]) if k < len(DT) and ok(DT[k]) else None)
        lv["lat"].append(round(lat + DLAT[k], 4) if k < len(DLAT) and ok(DLAT[k]) else None)
        lv["lon"].append(round(lon + DLON[k], 4) if k < len(DLON) and ok(DLON[k]) else None)
    if len(lv["p_hpa"]) < 5:
        return None
    # surface-first ordering (ASPEN writes splash → launch; make it explicit)
    order = sorted(range(len(lv["p_hpa"])), key=lambda k: -lv["p_hpa"][k])
    for key in lv:
        lv[key] = [lv[key][k] for k in order]
    t0 = datetime(int(yr), int(mo), int(dy), int(hh), int(mn), int(ss or 0), tzinfo=timezone.utc)
    tiso = t0.strftime("%Y-%m-%dT%H:%M:%SZ")
    obn = int(ob) if ok(ob) else None
    sid = f"{tiso[:10]}/{tail or 'UNK'}_{tiso[11:13]}{tiso[14:16]}{tiso[17:19]}_{obn if obn is not None else 0:02d}"
    # splash point = the last level with a valid drifted position
    splat = splon = None
    for k in range(len(lv["lat"])):
        if lv["lat"][k] is not None and lv["lon"][k] is not None:
            splat, splon = lv["lat"][k], lv["lon"][k]
            break
    return {"id": sid, "t": tiso, "lat": round(float(lat), 4), "lon": round(float(lon), 4),
            "splash_lat": splat, "splash_lon": splon, "tail": tail, "ob": obn,
            "n_levels": len(lv["p_hpa"]), "levels": lv, **_hires_derived(lv)}


_WL150_LAYER_M, _WL150_MIN_N, _WL150_MIN_SPAN_M, _WL150_GAP_S = 150.0, 3, 112.5, 40.0
_WL150_MIN_Z_M = 5.0   # winds below 5 m are ignored: the 1-s BUFR profile ends in a surface record at z = 0 that
                       # repeats the wind and pressure above it. Skipping it matches the transmitted WL150 more often
                       # (2026, 220 drops: 82% equal after rounding vs 79%; 98 profiles with the record: 77% vs 70%)


def _wl150_op(ws, wd, z, t=None, min_z_m: float = _WL150_MIN_Z_M):
    """The operational WL150 (Franklin, Black and Valde 2003; NCAR Aspen; the TEMP DROP
    "WL150 dddff zzz" group): u and v averaged separately, depth-weighted (trapezoids),
    from the lowest good wind z0 up to z0 + 150 m; at least 3 winds spanning 112.5 m;
    the layer stops at a gap of more than 40 s and ends at its last reading.
    Same rules as MLBT external/SEAR/Scripts/wl150.py (tests/test_wl150_op.py checks
    the two agree). Returns (speed, direction from, z0, n) or None."""
    pts = []
    for k in range(len(z)):
        w, d, h = ws[k], wd[k], z[k]
        if w is None or d is None or h is None or w < 0 or h < min_z_m:
            continue
        pts.append((float(h), float(w), float(d), None if t is None or t[k] is None else float(t[k])))
    pts.sort(key=lambda p: p[0])
    uniq = []
    for p in pts:
        if not uniq or p[0] > uniq[-1][0]:
            uniq.append(p)
    if len(uniq) < _WL150_MIN_N:
        return None
    if all(p[3] is not None for p in uniq):
        for k in range(1, len(uniq)):
            if abs(uniq[k][3] - uniq[k - 1][3]) > _WL150_GAP_S:
                uniq = uniq[:k]
                break
    z0 = uniq[0][0]
    lay = [p for p in uniq if p[0] <= z0 + _WL150_LAYER_M]
    if len(lay) < _WL150_MIN_N or lay[-1][0] - z0 < _WL150_MIN_SPAN_M:
        return None
    su = sv = sd = 0.0
    for a, b in zip(lay[:-1], lay[1:]):
        dz = b[0] - a[0]
        ua, va = -a[1] * math.sin(math.radians(a[2])), -a[1] * math.cos(math.radians(a[2]))
        ub, vb = -b[1] * math.sin(math.radians(b[2])), -b[1] * math.cos(math.radians(b[2]))
        su += dz * (ua + ub) / 2
        sv += dz * (va + vb) / 2
        sd += dz
    U, V = su / sd, sv / sd
    return math.hypot(U, V), math.degrees(math.atan2(-U, -V)) % 360, z0, len(lay)


def _hires_derived(lv: dict) -> dict:
    """Layer winds from the full profile: lowest valid wind, WL150 (the operational
    definition, _wl150_op), MBL (mean of the lowest 500 m), sounding maximum. Heights
    are geopotential above the splash point; a level without height is skipped.
    wl150_mean_kt is the plain mean of every wind from 0 to 150 m that wl150_kt held
    before 2026-12; kept for comparison."""
    out = {"sfc_wind_kt": None, "sfc_dir": None, "sfc_z_m": None, "wl150_kt": None, "wl150_dir": None,
           "wl150_z0_m": None, "wl150_n": None, "wl150_mean_kt": None, "mbl_kt": None,
           "max_wind_kt": None, "max_wind_p_hpa": None, "max_wind_z_m": None}
    wl, mbl = [], []
    for k in range(len(lv["p_hpa"])):
        w, z = lv["wspd_kt"][k], lv["z_m"][k]
        if w is None:
            continue
        if out["sfc_wind_kt"] is None and (z is None or z <= 30):
            out.update(sfc_wind_kt=w, sfc_dir=lv["wdir"][k], sfc_z_m=z)
        if z is not None:
            if z <= 150:
                wl.append(w)
            if z <= 500:
                mbl.append(w)
        if out["max_wind_kt"] is None or w > out["max_wind_kt"]:
            out.update(max_wind_kt=w, max_wind_p_hpa=lv["p_hpa"][k], max_wind_z_m=z)
    op = _wl150_op(lv["wspd_kt"], lv["wdir"], lv["z_m"], lv.get("dt_s"))
    if op is not None:
        out.update(wl150_kt=round(op[0], 1), wl150_dir=int(round(op[1])) % 360, wl150_z0_m=round(op[2]), wl150_n=op[3])
    if len(wl) >= 3:
        out["wl150_mean_kt"] = round(sum(wl) / len(wl), 1)
    if len(mbl) >= 5:
        out["mbl_kt"] = round(sum(mbl) / len(mbl), 1)
    return out


def _hires_summary(s: dict) -> dict:
    """The small per-sonde record that rides in the recon blob (no levels)."""
    keys = ("id", "t", "lat", "lon", "splash_lat", "splash_lon", "tail", "ob", "n_levels",
            "sfc_wind_kt", "sfc_dir", "sfc_z_m", "wl150_kt", "wl150_dir", "wl150_z0_m", "wl150_n", "wl150_mean_kt",
            "mbl_kt", "max_wind_kt", "max_wind_p_hpa", "max_wind_z_m")
    return {k: s.get(k) for k in keys}


def _hires_archive_put(s: dict):
    _live_gcs_put_async(f"{_HIRES_GCS_PREFIX}/{s['id']}.json",
                        json.dumps(s, separators=(",", ":"), allow_nan=False))


def _hires_archive_sync(since: datetime, until: datetime):
    """Load archived sondes for the window's UTC days (listing cached
    _HIRES_GCS_LIST_TTL s per day; only unseen ids are downloaded)."""
    b = _get_recon_gcs_bucket()
    if b is None:
        return
    day = since.replace(hour=0, minute=0, second=0, microsecond=0)
    todo = []
    while day <= until:
        dkey = day.strftime("%Y-%m-%d")
        if (time.time() - _hires_gcs_days.get(dkey, 0)) >= _HIRES_GCS_LIST_TTL:
            try:
                for bl in b.list_blobs(prefix=f"{_HIRES_GCS_PREFIX}/{dkey}/"):
                    sid = bl.name[len(_HIRES_GCS_PREFIX) + 1:-5]
                    if sid not in _hires_by_id:
                        todo.append(bl)
                _hires_gcs_days[dkey] = time.time()
            except Exception as e:
                logger.warning("hires archive list %s failed: %s", dkey, e)
        day += timedelta(days=1)
    if not todo:
        return

    def _get(bl):
        try:
            return json.loads(bl.download_as_bytes())
        except Exception as e:
            logger.debug("hires archive get %s failed: %s", bl.name, e)
            return None
    try:
        from concurrent.futures import ThreadPoolExecutor
        with ThreadPoolExecutor(max_workers=8) as ex:
            for s in ex.map(_get, todo):
                if s and s.get("id"):
                    _hires_remember(s["id"], s)
    except Exception as e:
        logger.warning("hires archive sync failed: %s", e)


def _hires_decode_all(raw: bytes) -> list:
    """EVERY BUFR message in one ring-buffer slot -> [sonde dict]. A slot file
    bundles 1-6 soundings (2026-09-30: 84 messages in 40 files); decoding only
    the first, as _hires_decode alone does, dropped over half of each flight's
    1-s profiles (Rachel 09-30: 9 of ~34 drops). Messages are walked by the
    3-byte total length in BUFR section 0, checked against the '7777' end marker."""
    out, i, n = [], 0, len(raw)
    while True:
        j = raw.find(b"BUFR", i)
        if j < 0 or j + 8 > n:
            break
        ln = int.from_bytes(raw[j + 4:j + 7], "big")
        whole = 8 < ln <= n - j and raw[j + ln - 4:j + ln] == b"7777"
        s = _hires_decode(raw[j:j + ln] if whole else raw[j:])
        if s:
            out.append(s)
        i = j + ln if whole else j + 4      # unreadable length: rescan past this marker
    return out


def _hires_sondes(since: datetime, until: datetime) -> list:
    """All high-resolution sondes launched in [since, until]: ring buffer first
    (new slots decoded + archived), then the archive for anything the buffer
    has already overwritten. Sorted by time."""
    try:
        rows = _hires_list(until)
        cutoff = until - timedelta(hours=_HIRES_MAX_AGE_H)
        fresh = [(nm, sz, mt) for nm, sz, mt in rows if mt >= cutoff and mt >= since - timedelta(hours=1)]
        new = [(nm, sz, mt) for nm, sz, mt in fresh if (nm, sz, mt.isoformat()) not in _hires_slot_seen]
        if new:
            from concurrent.futures import ThreadPoolExecutor
            with ThreadPoolExecutor(max_workers=8) as ex:
                blobs = list(ex.map(lambda r: _hires_fetch_bytes(_HIRES_BASE + r[0]), new))
            for (nm, sz, mt), raw in zip(new, blobs):
                if raw is None:
                    continue                      # retry next build
                ss = _hires_decode_all(raw)
                _hires_slot_seen[(nm, sz, mt.isoformat())] = [s["id"] for s in ss] or None
                for s in ss:
                    if s["id"] not in _hires_by_id:
                        _hires_remember(s["id"], s)
                        _hires_archive_put(s)
            if len(_hires_slot_seen) > 4000:
                for k in list(_hires_slot_seen)[:1000]:
                    _hires_slot_seen.pop(k, None)
    except Exception as e:
        logger.warning("hires ring-buffer pass failed: %s", e)
    try:
        _hires_archive_sync(since, until)
    except Exception as e:
        logger.warning("hires archive pass failed: %s", e)
    lo, hi = since.strftime("%Y-%m-%dT%H:%M:%SZ"), until.strftime("%Y-%m-%dT%H:%M:%SZ")
    out = [s for s in list(_hires_by_id.values()) if lo <= s["t"] <= hi]
    out.sort(key=lambda s: s["t"])
    return out


def _hires_attach(drops: list, since: datetime, until: datetime, track_pts, storm_lat, storm_lon,
                  mission_tail: str = "") -> list:
    """Join high-res sondes onto the TEMP DROP list (by tail+OB, else time+place);
    the rest that pass the same storm gate are appended as src 'bufr'."""
    try:
        hs = _hires_sondes(since, until)
    except Exception as e:
        logger.warning("hires sondes unavailable: %s", e)
        return drops
    if not hs:
        return drops
    # The TEMP DROP dicts are MEMOIZED across builds (_bulletin_cache). Joining onto
    # them in place left last build's d["hires"] set while this build's `used` set
    # started empty, so every joined twin was ALSO re-appended as a src "bufr" row
    # -- each sonde drawn twice (Rachel 2026-09-30: 44 duplicates). Join on shallow
    # copies with the twin cleared, so each build starts clean.
    drops = [{k: v for k, v in d.items() if k != "hires"} for d in drops]

    def _tail_key(t):
        return re.sub(r"[^A-Z0-9]", "", str(t or "").upper())

    used = set()

    def _obn(v):
        try:
            return int(v)
        except (TypeError, ValueError):
            return None

    # Pass 1: (tail, OB number) -- the sonde's own per-flight sequence, present in both
    # feeds. Pass 2: time + position for sondes with no numbered twin. Two passes so a
    # sonde whose BUFR is missing cannot steal a neighbour's (Polo 2026-09-22: OB 06's
    # BUFR never came, and a one-pass greedy match handed it OB 08's 18:14:59 profile --
    # the tab then plotted a different sonde than the one in the popup).
    # OB numbers restart every flight, so a (tail, OB) twin must also be released within 5 min of the
    # TEMP DROP (Rachel 2026-09-29 16:32Z OB 05 got 04:21Z's OB 05; 04:16Z OB 06 got Polo 09-28's OB 06).
    def _dt_s(d, s):
        try:
            return abs((datetime.fromisoformat(str(d["t"]).replace("Z", "+00:00")) -
                        datetime.fromisoformat(str(s["t"]).replace("Z", "+00:00"))).total_seconds())
        except (KeyError, TypeError, ValueError):
            return float("inf")

    for d in drops:
        dob = _obn(d.get("ob"))
        if dob is None:
            continue
        for s in hs:
            # 60 s, not 5 min: true twins are ~10 s apart, and with the feeds numbered
            # differently a same-number sonde 4-5 min away is the NEXT drop (Rachel
            # 2026-09-30: TEMP DROP OB 02 03:09:28 took BUFR ob 2 03:14:12, the twin of
            # OB 03). Anything looser is left to pass 2's global nearest-in-time match.
            if (s["id"] not in used and s.get("ob") == dob and _tail_key(s["tail"]) == _tail_key(d.get("tail"))
                    and _dt_s(d, s) <= 60):
                used.add(s["id"]); d["hires"] = _hires_summary(s); break
    # Pass 2 is a GLOBAL nearest-in-time assignment over all (drop, sonde) pairs,
    # not a per-drop greedy pick: eyewall drops go out ~1-2 min apart (Polo
    # 2026-09-22: OB 05 at 18:11:54, OB 07 at 18:13:32), so a per-drop scan let
    # an unnumbered CENTER profile (22 kt) land on the EYEWALL drop released
    # 98 s earlier while the real owner, further down the list, got nothing --
    # the modal then plotted a 22-kt sounding above a 129-179 kt table.
    # A twin must also agree with the TEMP DROP's own MBL wind (62626 line):
    # the two feeds describe the same instrument, so a factor-of-two
    # disagreement means a wrong twin, never a real difference.
    def _consistent(d, s):
        a, b = d.get("mbl_wind_kt"), s.get("mbl_kt")
        if a is None or b is None:
            a, b = d.get("sfc_wind_kt"), s.get("sfc_wind_kt")
        if a is None or b is None:
            return True                               # nothing to check against
        a, b = float(a), float(b)
        if max(a, b) < 25:
            return True                               # calm: absolute noise dominates
        return abs(a - b) <= max(15.0, 0.4 * max(a, b))

    pairs = []
    for di, d in enumerate(drops):
        if d.get("hires"):
            continue
        dob = _obn(d.get("ob"))
        for s in hs:
            if s["id"] in used:
                continue
            renumbered = dob is not None and s.get("ob") is not None and s["ob"] != dob
            if _tail_key(s["tail"]) != _tail_key(d.get("tail")):
                continue
            try:
                dt = abs((datetime.strptime(s["t"], "%Y-%m-%dT%H:%M:%SZ") -
                          datetime.strptime(d["t"], "%Y-%m-%dT%H:%M:%SZ")).total_seconds())
            except Exception:
                continue
            # Both numbered and different is USUALLY another sonde -- but the two feeds
            # can number a flight differently (Rachel 2026-09-30 NOAA2: BUFR ran 3 ahead,
            # TEMP DROP OB 22 06:08:38 = BUFR OB 25 06:08:28), so a renumbered pair still
            # joins when released within 90 s (drops go out >= ~1-2 min apart).
            if renumbered and dt > 90:
                continue
            if dt <= 300 and _deg_dist(s["lat"], s["lon"], d["lat"], d["lon"]) <= 0.35 \
                    and _consistent(d, s):
                pairs.append((dt, di, s["id"], s))
    pairs.sort(key=lambda x: (x[0], x[1]))
    taken_drop = set()
    for dt, di, sid, s in pairs:
        if sid in used or di in taken_drop:
            continue
        used.add(sid); taken_drop.add(di)
        drops[di]["hires"] = _hires_summary(s)
    for s in hs:
        if s["id"] in used:
            continue
        near = bool(track_pts) and _near_track(s["lat"], s["lon"], track_pts)
        if not near and storm_lat is not None and storm_lon is not None:
            near = _deg_dist(s["lat"], s["lon"], storm_lat, storm_lon) <= _STORM_CORE_DEG
        if mission_tail:
            if not (near or _tail_key(s["tail"]) == _tail_key(mission_tail)):
                continue
        elif not near:
            continue
        drops.append({
            "t": s["t"], "lat": s["lat"], "lon": s["lon"],
            "splash_lat": s.get("splash_lat"), "splash_lon": s.get("splash_lon"),
            # the WL150 group a TEMP DROP message would carry (dddff): its direction and speed
            "sfc_dir": (s.get("wl150_dir") if s.get("wl150_kt") is not None else s.get("sfc_dir")),
            "sfc_wind_kt": (round(s["wl150_kt"]) if s.get("wl150_kt") is not None else None),
            "mbl_dir": None, "mbl_wind_kt": (round(s["mbl_kt"]) if s.get("mbl_kt") is not None else None),
            "tail": s["tail"], "storm": None, "ob": (f"{s['ob']:02d}" if s.get("ob") is not None else None),
            "profile": None, "src": "bufr", "hires": _hires_summary(s),
        })
    drops.sort(key=lambda x: x.get("t") or "")
    return drops


# ── replay clock ─────────────────────────────────────────────────────────────

def _replay_now(atcf_id: str, replay: str, speed: float):
    """Simulated 'current' UTC time for a replayed mission.

    On first call for a (storm, anchor, speed) we pin the wall start; each later
    poll advances simulated time by elapsed_wall * speed. Returns a datetime.
    """
    try:
        anchor = datetime.strptime(replay, "%Y%m%d%H%M").replace(tzinfo=timezone.utc)
    except ValueError:
        return None
    key = (atcf_id, replay, speed)
    wall_start = _replay_anchors.setdefault(key, time.time())
    elapsed = (time.time() - wall_start) * max(1.0, speed)
    # Cap the advance so a fast replay PLAYS the mission once then FREEZES on the
    # full cumulative track, instead of sliding the look-back window off the end
    # of the data into emptiness. 24 h of sim-time covers a full sortie set.
    elapsed = min(elapsed, _REPLAY_MAX_ADVANCE_S)
    return anchor + timedelta(seconds=elapsed)


# ── blob assembly ────────────────────────────────────────────────────────────

def _list_recent_files(dir_url: str, since: datetime, until: datetime) -> list:
    """Return absolute URLs for *.txt bulletins whose filename timestamp is in
    [since, until]. Filenames: <PREFIX>-<SRC>.YYYYMMDDHHMM.txt.

    Uses a SHORT directory-listing cache (`_RECON_DIR_TTL`) so newly-posted
    bulletins during a live flight become visible within ~a minute — the shared
    archive default is 1 h, which would freeze the listing and make the display
    fall behind the aircraft."""
    from tc_radar_api import _hrd_parse_directory
    try:
        names = _hrd_parse_directory(dir_url if dir_url.endswith("/") else dir_url + "/",
                                     max_age=_RECON_DIR_TTL)
    except Exception as e:
        logger.warning("recon dir list failed %s: %s", dir_url, e)
        return []
    picked = []
    for nm in names:
        if not nm.lower().endswith(".txt"):
            continue
        m = re.search(r"\.(\d{12})\.txt$", nm)
        if not m:
            continue
        try:
            ts = datetime.strptime(m.group(1), "%Y%m%d%H%M").replace(tzinfo=timezone.utc)
        except ValueError:
            continue
        if since <= ts <= until:
            base = dir_url if dir_url.endswith("/") else dir_url + "/"
            picked.append((ts, base + nm.lstrip("/")))
    picked.sort()
    return [u for _, u in picked]


def _fetch_text(url: str):
    from tc_radar_api import _hrd_fetch_text
    try:
        return _hrd_fetch_text(url, timeout=20)
    except Exception as e:
        logger.debug("recon fetch failed %s: %s", url, e)
        return None


def _fetch_texts(urls: list) -> dict:
    """Fetch many bulletin URLs CONCURRENTLY -> {url: text|None}. The cold-build
    bottleneck was fetching ~50+ files from NHC sequentially (~10-15 s); in
    parallel it's a couple seconds. Per-bulletin cache means warm builds only
    fetch the 1-2 newly-posted files."""
    if not urls:
        return {}
    out = {}
    try:
        from concurrent.futures import ThreadPoolExecutor
        with ThreadPoolExecutor(max_workers=12) as ex:
            for u, txt in zip(urls, ex.map(_fetch_text, urls)):
                out[u] = txt
    except Exception:
        for u in urls:           # fallback: sequential
            out[u] = _fetch_text(u)
    return out


# ── Live-bulletin retention ───────────────────────────────────────────────
# The tgftp "newest bulletin" feed is a single slot per basin: it holds ONLY the
# bulletin posted last. With two aircraft up (Lowell, 2026-09-04: AF309 + NOAA9)
# each new posting evicts the other plane's — and its own previous — 10-min
# block, while the NHC archive directory trails by 1-2 bulletins. Any block that
# was seen only in the live slot therefore VANISHED from the track when
# superseded and REAPPEARED once the archive caught up ("data randomly dropping
# out and coming back"). Every live bulletin we see is now kept for
# _LIVE_KEEP_H in-process, and mirrored to GCS so the other Cloud Run instances
# (and a restarted one) serve the same track. Obs dedup by ISO time in
# _build_blob makes the archive copy and the retained copy harmless together.
_LIVE_KEEP_H = 24
_LIVE_KEEP: dict = {}            # (basin, tail, last_ob_t) -> {"parsed", "text", "seen"}
_LIVE_KEEP_LOCK = threading.Lock()
_LIVE_GCS_PREFIX = "recon-live"
_LIVE_GCS_LIST_TTL = 60
_live_gcs_list_cache: dict = {}  # basin -> (ts, set(blob names))
_gcs_recon_bucket = None
_GCS_RECON_BUCKET_NAME = os.environ.get("GCS_IR_CACHE_BUCKET", "")


def _get_recon_gcs_bucket():
    global _gcs_recon_bucket
    if not _GCS_RECON_BUCKET_NAME:
        return None
    if _gcs_recon_bucket is not None:
        return _gcs_recon_bucket
    try:
        from google.cloud import storage
        _gcs_recon_bucket = storage.Client().bucket(_GCS_RECON_BUCKET_NAME)
    except Exception as e:
        logger.warning("recon-live GCS unavailable: %s", e)
        _gcs_recon_bucket = None
    return _gcs_recon_bucket


def _live_blob_name(basin: str, tail: str, last_t: str) -> str:
    return f"{_LIVE_GCS_PREFIX}/{basin}/{last_t[:10]}/{tail}_{last_t.replace('-', '').replace(':', '')}.txt"


def _live_gcs_put_async(name: str, text: str, metadata: dict | None = None):
    def _put():
        try:
            b = _get_recon_gcs_bucket()
            if b is not None:
                blob = b.blob(name)
                if metadata:
                    blob.metadata = metadata
                blob.upload_from_string(text, content_type="text/plain")
        except Exception as e:
            logger.warning("recon-live put %s failed: %s", name, e)
    threading.Thread(target=_put, daemon=True).start()


def _live_gcs_sync(basin: str, now: datetime):
    """Pull live bulletins other instances retained (listing cached
    _LIVE_GCS_LIST_TTL s; only unseen objects are downloaded)."""
    b = _get_recon_gcs_bucket()
    if b is None:
        return
    c = _live_gcs_list_cache.get(basin)
    if c and (time.time() - c[0]) < _LIVE_GCS_LIST_TTL:
        names = c[1]
    else:
        names = set()
        try:
            for d in (now, now - timedelta(days=1)):
                pfx = f"{_LIVE_GCS_PREFIX}/{basin}/{d.strftime('%Y-%m-%d')}/"
                for bl in b.list_blobs(prefix=pfx):
                    names.add(bl.name)
        except Exception as e:
            logger.warning("recon-live list failed: %s", e)
            return
        _live_gcs_list_cache[basin] = (time.time(), names)
    with _LIVE_KEEP_LOCK:
        known = {_live_blob_name(k[0], k[1], k[2]) for k in _LIVE_KEEP}
    # Objects whose last ob is already past the retention window would just be
    # pruned again by _live_retain, so don't re-download them every build. The
    # name ends in the last-ob stamp written by _live_blob_name (YYYYMMDDTHHMMSSZ).
    cutoff_stamp = (now - timedelta(hours=_LIVE_KEEP_H)).strftime("%Y%m%dT%H%M%S")
    for name in sorted(names - known):
        stamp = name.rsplit("_", 1)[-1][:-len(".txt")].rstrip("Z")
        if len(stamp) == 15 and stamp[8:9] == "T" and stamp < cutoff_stamp:
            continue
        try:
            txt = b.blob(name).download_as_text()
            parsed = _parse_hdob_bulletin(txt, now)
        except Exception as e:
            logger.warning("recon-live get %s failed: %s", name, e)
            continue
        if not parsed or not parsed.get("obs"):
            continue
        key = (basin, parsed.get("tail"), parsed["obs"][-1].get("t"))
        with _LIVE_KEEP_LOCK:
            _LIVE_KEEP.setdefault(key, {"parsed": parsed, "text": txt, "seen": time.time()})


def _live_retain(basin: str, fresh: list, now: datetime, since_iso: str = None) -> list:
    """Record freshly fetched live bulletins, sync the shared store, prune, and
    return every retained bulletin for the basin (newest slot included) whose
    last ob falls inside the window."""
    with _LIVE_KEEP_LOCK:
        for p in fresh:
            key = (basin, p.get("tail"), p["obs"][-1].get("t"))
            if key not in _LIVE_KEEP:
                _LIVE_KEEP[key] = {"parsed": p, "text": p.get("_text", ""), "seen": time.time()}
                if p.get("_text"):
                    _live_gcs_put_async(_live_blob_name(*key), p["_text"])
    try:
        _live_gcs_sync(basin, now)
    except Exception as e:
        logger.warning("recon-live sync failed: %s", e)
    cutoff = (now - timedelta(hours=_LIVE_KEEP_H)).strftime("%Y-%m-%dT%H:%M:%SZ")
    lo = since_iso or cutoff
    out = []
    with _LIVE_KEEP_LOCK:
        for key in list(_LIVE_KEEP):
            if key[2] < cutoff:
                del _LIVE_KEEP[key]
            elif key[0] == basin and key[2] >= lo:
                out.append(_LIVE_KEEP[key]["parsed"])
    out.sort(key=lambda p: p["obs"][-1].get("t") or "")
    return out


def _fetch_latest_hdob(atcf_id: str, now: datetime, since_iso: str = None) -> list:
    """Fetch the low-latency 'newest HDOB' feed(s) for this storm's basin and
    return parsed bulletins (list, possibly empty) — the ones in the slot NOW
    plus every earlier live bulletin retained for the basin (see
    _live_retain). Closes the ~20-min archive lag with the freshest leg. NOT
    cached on URL (the file's *contents* change in place each issuance, unlike
    the timestamped archive files)."""
    basin = "EP" if atcf_id[:2].upper() in ("EP", "CP") else "AL"
    urls = _LATEST_HDOB_FEEDS.get(basin, [])
    out = []
    seen = set()
    for url, txt in _fetch_texts(urls).items():
        if not txt:
            continue
        try:
            parsed = _parse_hdob_bulletin(txt, now)
        except Exception:
            parsed = None
        if not parsed or not parsed.get("obs"):
            continue
        # Two issuing centers can mirror the same bulletin — dedup by (tail, last ob time).
        key = (parsed.get("tail"), parsed["obs"][-1].get("t"))
        if key in seen:
            continue
        seen.add(key)
        parsed["_text"] = txt
        out.append(parsed)
    try:
        return _live_retain(basin, out, now, since_iso)
    except Exception as e:
        logger.warning("recon-live retention failed, serving the live slot only: %s", e)
        return out


_LIVE_VDM_KEEP: dict = {}        # GCS-style name -> {"text", "lm" (slot Last-Modified epoch)}
_VDM_KEY_ATCF = re.compile(r"VORTEX DATA MESSAGE\s+([A-Z]{2}\d{6})", re.I)
_VDM_KEY_FIX = re.compile(r"^\s*A\.\s*(\d{1,2})/(\d{2}):?(\d{2}):?(\d{2})?", re.M)
_VDM_KEY_U = re.compile(r"^\s*U\.\s*(\S+).*?\bOB\s*(\d+)", re.M | re.I)


def _live_vdm_name(basin: str, text: str, now: datetime):
    """Stable retention key for a live VDM: one per (storm, fix time, aircraft,
    OB). None for a placeholder/unparseable slot (KWBC's AL99 00:00:00Z stub)."""
    a, f, u = _VDM_KEY_ATCF.search(text), _VDM_KEY_FIX.search(text), _VDM_KEY_U.search(text)
    if not (a and f and u) or a.group(1).upper()[2:4] == "99":
        return None
    fix = f"{int(f.group(1)):02d}{f.group(2)}{f.group(3)}{f.group(4) or '00'}"
    return (f"{_LIVE_GCS_PREFIX}/vdm/{basin}/{now.strftime('%Y-%m-%d')}/"
            f"{a.group(1).upper()}_{fix}_{u.group(1).upper()}_OB{int(u.group(2)):02d}.txt")


def _fetch_slot(url: str):
    """(text, Last-Modified epoch or None) of a tgftp newest-bulletin slot."""
    try:
        import requests as _req
        from email.utils import parsedate_to_datetime
        r = _req.get(url, timeout=20)
        r.raise_for_status()
        lm = r.headers.get("Last-Modified")
        return r.text, (parsedate_to_datetime(lm).timestamp() if lm else None)
    except Exception as e:
        logger.debug("recon slot fetch failed %s: %s", url, e)
        return None, None


def _fetch_latest_vdms(atcf_id: str, now: datetime) -> list:
    """Raw texts of every live VDM retained for this storm's basin: the ones in
    the tgftp slot NOW plus earlier ones (in-process + mirrored to GCS so all
    instances agree — the slot holds only the last VDM issued, so a second
    aircraft's fix evicts the first long before the archive posts it).

    Freshness is the slot file's Last-Modified, never the VDM's own "A." line:
    the slot keeps the LAST VDM issued for weeks after the storm is gone, and a
    VDM carries only day-of-month. Keying retention on today's date re-minted
    Isaias's Oct 9 fixes (958 / 972 mb) as new live VDMs every day, with no
    resolvable time, and mission mode pinned them to a Keesler training flight
    (2026-11-19); Trudy's "A. 18/18:47Z" (Oct 18) also read as Nov 18."""
    basin = "EP" if atcf_id[:2].upper() in ("EP", "CP") else "AL"
    keep_s = _LIVE_KEEP_H * 3600
    urls = _LATEST_VDM_FEEDS.get(basin, [])
    try:
        from concurrent.futures import ThreadPoolExecutor
        with ThreadPoolExecutor(max_workers=max(1, len(urls))) as ex:
            slots = list(ex.map(_fetch_slot, urls))
    except Exception:
        slots = [_fetch_slot(u) for u in urls]
    for txt, lm in slots:
        if not txt or lm is None or time.time() - lm > keep_s:
            continue   # empty, undated, or a VDM from a storm long gone
        name = _live_vdm_name(basin, txt, datetime.fromtimestamp(lm, timezone.utc))
        if not name:
            continue
        with _LIVE_KEEP_LOCK:
            prev = _LIVE_VDM_KEEP.get(name)
            # Same fix re-issued as a correction (CCA): keep the newest text.
            if prev is None or prev["text"] != txt:
                _LIVE_VDM_KEEP[name] = {"text": txt, "lm": lm}
                _live_gcs_put_async(name, txt, {"slot_lm": f"{lm:.0f}"})
    try:
        b = _get_recon_gcs_bucket()
        if b is not None:
            c = _live_gcs_list_cache.get("vdm:" + basin)
            if c and (time.time() - c[0]) < _LIVE_GCS_LIST_TTL:
                names = c[1]
            else:
                names = {}
                for d in (now, now - timedelta(days=1)):
                    for bl in b.list_blobs(prefix=f"{_LIVE_GCS_PREFIX}/vdm/{basin}/{d.strftime('%Y-%m-%d')}/"):
                        try:
                            names[bl.name] = float((bl.metadata or {}).get("slot_lm"))
                        except (TypeError, ValueError):
                            names[bl.name] = None   # pre-fix object: its slot age is unknown
                _live_gcs_list_cache["vdm:" + basin] = (time.time(), names)
            with _LIVE_KEEP_LOCK:
                missing = [n for n, lm in names.items()
                           if n not in _LIVE_VDM_KEEP and lm is not None and time.time() - lm <= keep_s]
            for n in missing:
                txt = b.blob(n).download_as_text()
                with _LIVE_KEEP_LOCK:
                    _LIVE_VDM_KEEP.setdefault(n, {"text": txt, "lm": names[n]})
    except Exception as e:
        logger.warning("recon-live VDM sync failed: %s", e)
    # Every basin VDM: the caller attributes by ATCF id (or, in mission mode,
    # by proximity to the aircraft track) exactly as it does archive VDMs.
    cutoff = time.time() - keep_s
    out = []
    with _LIVE_KEEP_LOCK:
        for n in list(_LIVE_VDM_KEEP):
            if _LIVE_VDM_KEEP[n]["lm"] < cutoff:
                del _LIVE_VDM_KEEP[n]
            elif f"/vdm/{basin}/" in n:
                out.append(_LIVE_VDM_KEEP[n]["text"])
    return out


def _near_track(lat, lon, track_pts, tol_deg=4.0) -> bool:
    """True if (lat,lon) is within tol_deg of any aircraft track point — used to
    attribute a season-wide TEMP DROP bulletin to this storm when it carries no
    ATCF id and the storm name didn't match."""
    if lat is None or lon is None:
        return False
    if not track_pts:
        return True  # no track to gate against yet → don't drop it
    for (plat, plon) in track_pts:
        if abs(plat - lat) <= tol_deg and abs(plon - lon) <= tol_deg:
            return True
    return False


# ── NOAA 1-Hz flight-level (AOC "AAMPS" IWG1) ────────────────────────────────
#
# NOAA's WP-3D / G-IV aircraft broadcast a 1-second IWG1 packet that AOC mirrors
# as a growing per-flight text file. It is far richer + higher-res than the 30-s
# HDOB the same aircraft also file (per-second winds/thermo, continuous SFMR
# surface wind + rain, SST). For NOAA tails we source the track from IWG1 and
# fall back to HDOB only if IWG1 is unavailable; USAF aircraft (AFxxx) have no
# IWG1 feed and always use HDOB. We pull it server-side (cached, incremental
# Range fetch) so the public hits our API, never NOAA AOC directly.
IWG1_BASE = "https://seb.omao.noaa.gov/pub/flight/aamps_ingest/iwg1"

# AOC flight-id aircraft letter -> the HDOB tail string we key tracks by, so an
# IWG1 track REPLACES the same aircraft's HDOB track rather than double-counting.
# (Empirically, cross-checked vs the HDOB feed: I=N43RF=NOAA3, N=N49RF=NOAA9,
# H=N42RF=NOAA2.)
_IWG1_AIRCRAFT = {"H": "NOAA2", "I": "NOAA3", "N": "NOAA9"}

_IWG1_DECIMATE_S = 10     # default bin (s): 10-s vector-mean FL wind, matching ops
_IWG1_FINE_S = 1          # "1-s" toggle resolution (full-rate, on demand)
_IWG1_MEAN_WIN_S = 10     # averaging window for the 10-s mean wind (sustained + peak basis)
_IWG1_PEAK_WIN_S = 30     # window over which "peak FL wind" = max of the 10-s mean wind
_IWG1_MIN_FETCH_S = 50    # min seconds between upstream NOAA-AOC polls per flight (< the 60-s client poll, so every poll sees new 1-s data)
# Cache the NOAA flight-FOLDER discovery listing. Folders only appear at takeoff
# / vanish after landing, so re-listing the AAMPS iwg1 index on every ~60-s blob
# rebuild is wasted upstream load + handler time with zero freshness benefit (the
# actual track still comes from the incremental, Range-fetched _iwg1_fetch_text).
# Shared globally across storms/viewers. Last-good is served on a fetch error.
_IWG1_DIR_TTL = 180
_iwg1_flights_cache = {"flights": [], "ts": 0.0}
_MS2KT = 1.943844         # IWG1 wind speed is m/s (confirmed vs P-3 cruise TAS)

# 0-indexed column positions in the comma-split IWG1 data line (per the
# IWG1_NAMES trailer; verified against live airborne obs).
_IWG1_C = {
    "time": 1, "lat": 2, "lon": 3, "alt": 4, "ta": 20, "td": 21, "ps": 23,
    "ws": 26, "wd": 27, "storm": 35, "psurf": 106, "sst": 116,
    "sfmr_ws": 135, "sfmr_ws_alt": 115, "sfmr_rain": 136, "sfmr_rain_alt": 112,
}

# Per-flight raw-text cache: flid -> {"text": str, "len": int (bytes)}.
_iwg1_cache: dict = {}


def _iwg1_num(parts: list, idx: int):
    """Float at column idx, or None when missing/blank."""
    if idx >= len(parts):
        return None
    v = parts[idx].strip()
    if not v:
        return None
    try:
        return float(v)
    except ValueError:
        return None


def _iwg1_active_flights(now: datetime) -> list:
    """Discover recent NOAA flight folders (YYYYMMDD{H|I|N}{n}) from the AAMPS
    iwg1 directory. Returns [{flid, tail, url}] for flights dated within ~36 h
    (today/yesterday UTC), newest first. Result cached _IWG1_DIR_TTL s (folders
    change only at takeoff/landing); last-good served on a fetch error."""
    c = _iwg1_flights_cache
    if (time.time() - c["ts"]) < _IWG1_DIR_TTL:
        return list(c["flights"])
    try:
        from tc_radar_api import _hrd_fetch_text
        html = _hrd_fetch_text(IWG1_BASE + "/", timeout=15)
    except Exception as e:
        logger.warning("iwg1 dir list failed: %s", e)
        return list(c["flights"])   # serve last-good rather than dropping a flight
    if not html:
        return list(c["flights"])
    recent = {(now - timedelta(days=d)).strftime("%Y%m%d") for d in (0, 1)}
    out = {}
    for m in re.finditer(r'(\d{8})([HIN])(\d)/', html):
        ymd, letter, n = m.group(1), m.group(2), m.group(3)
        if ymd not in recent:
            continue
        tail = _IWG1_AIRCRAFT.get(letter)
        if not tail:
            continue
        flid = f"{ymd}{letter}{n}"
        out[flid] = {"flid": flid, "tail": tail,
                     "url": f"{IWG1_BASE}/{flid}/{flid}_iwg1.txt"}
    flights = sorted(out.values(), key=lambda f: f["flid"], reverse=True)
    c["flights"] = flights
    c["ts"] = time.time()
    return list(flights)


def _iwg1_fetch_text(flight: dict) -> str:
    """Fetch the flight's IWG1 file, INCREMENTALLY when possible. The file is
    append-only and grows to MBs over a sortie; an HTTP Range request pulls only
    the bytes added since the last poll. Falls back to a full GET if Range is
    unsupported.

    Throttled to `_IWG1_MIN_FETCH_S` (50 s): just under the 60-s client poll so
    each poll carries the newest minute of 1-s data, while bursts of concurrent
    blob rebuilds (several storms / the fl1s variant) still collapse onto ONE
    upstream Range request per flight per ~minute. Each request pulls only the
    ~60 lines appended since the last one, so the load on NOAA AOC is trivial.
    Between fetches we serve the cached text."""
    flid = flight["flid"]
    cache = _iwg1_cache.setdefault(flid, {"text": "", "len": 0, "ts": 0.0})
    if cache["text"] and (time.time() - cache.get("ts", 0.0)) < _IWG1_MIN_FETCH_S:
        return cache["text"]            # within the upstream-poll window — reuse
    cache["ts"] = time.time()
    try:
        import requests
    except Exception:
        from tc_radar_api import _hrd_fetch_text
        txt = _hrd_fetch_text(flight["url"], timeout=25)
        if txt:
            cache["text"], cache["len"] = txt, len(txt.encode("utf-8", "replace"))
        return cache["text"]
    headers = {}
    if cache["len"]:
        headers["Range"] = f"bytes={cache['len']}-"
    try:
        r = requests.get(flight["url"], headers=headers, timeout=25)
    except Exception as e:
        logger.debug("iwg1 fetch %s: %s", flid, e)
        return cache["text"]
    if r.status_code == 206:            # partial — append the new tail bytes
        cache["text"] += r.content.decode("utf-8", "replace")
        cache["len"] += len(r.content)
    elif r.status_code == 200:          # full body (first fetch or Range ignored)
        cache["text"] = r.content.decode("utf-8", "replace")
        cache["len"] = len(r.content)
    elif r.status_code == 416:          # range past EOF — nothing new since last poll
        pass
    else:
        logger.debug("iwg1 fetch %s HTTP %s", flid, r.status_code)
    return cache["text"]


def _parse_iwg1_text(text: str, sim_now: datetime, res: int = _IWG1_DECIMATE_S) -> tuple:
    """Parse an IWG1 file body into (obs, label).

    obs are normalized to the HDOB ob schema (so the whole frontend renders them
    unchanged). The 1-s stream is binned into `res`-second windows; within each
    bin the flight-level wind (`wspd_kt`/`wdir`) is the VECTOR MEAN of the 1-s
    winds — so the default res=10 gives the operational 10-s mean wind rather than
    raw 1-s noise (res=1 = full 1-s, the "1-s" toggle). `peak_fl_kt` stays a
    rolling _IWG1_PEAK_WIN_S peak over the full 1-s stream (HDOB-style peak wind).
    label is the IWG1 STORMID (an ATCF id like 'AL012026' once the aircraft is
    on-station), used for storm attribution exactly like an HDOB system label."""
    raw = []
    label = ""
    C = _IWG1_C
    for ln in text.splitlines():
        # Data records start with the literal "IWG1," ; skip the interleaved
        # "IWG1_NAMES," schema lines and any partial trailing line.
        if not ln.startswith("IWG1,"):
            continue
        parts = ln.split(",")
        if parts[0] != "IWG1" or len(parts) <= C["wd"]:
            continue
        try:
            dt = datetime.strptime(parts[C["time"]].strip(),
                                   "%Y%m%dT%H%M%S").replace(tzinfo=timezone.utc)
        except (ValueError, IndexError):
            continue
        if dt > sim_now:        # never reveal obs past the (replay) clock
            continue
        lat = _iwg1_num(parts, C["lat"])
        lon = _iwg1_num(parts, C["lon"])
        if lat is None or lon is None or abs(lat) < 0.05 or abs(lon) < 0.05:
            continue            # pre-takeoff / missing-position rows
        st = parts[C["storm"]].strip() if C["storm"] < len(parts) else ""
        if st and st.upper() not in ("NONE", "NONE NONE"):
            label = st
        ws = _iwg1_num(parts, C["ws"])
        wd = _iwg1_num(parts, C["wd"])
        sfmr = _iwg1_num(parts, C["sfmr_ws"])
        if sfmr is None:
            sfmr = _iwg1_num(parts, C["sfmr_ws_alt"])
        rain = _iwg1_num(parts, C["sfmr_rain"])
        if rain is None:
            rain = _iwg1_num(parts, C["sfmr_rain_alt"])
        ps = _iwg1_num(parts, C["ps"])
        psurf = _iwg1_num(parts, C["psurf"])
        sst = _iwg1_num(parts, C["sst"])
        ta = _iwg1_num(parts, C["ta"])
        td = _iwg1_num(parts, C["td"])
        alt = _iwg1_num(parts, C["alt"])
        raw.append({
            "_dt": dt,
            "t": dt.strftime("%Y-%m-%dT%H:%M:%SZ"),
            "lat": round(lat, 4), "lon": round(lon, 4),
            "fl_pres_mb": round(ps, 1) if ps is not None else None,
            "geo_alt_m": int(alt) if alt is not None else None,
            "sfc_p_or_dval": None, "dval_m": None,
            "extrap_sfc_p_mb": round(psurf, 1) if psurf is not None else None,
            "temp_c": round(ta, 1) if ta is not None else None,
            "dewpt_c": round(td, 1) if td is not None else None,
            "wdir": int(round(wd)) % 360 if wd is not None else None,
            "wspd_kt": round(ws * _MS2KT) if ws is not None else None,
            "sfmr_kt": round(sfmr * _MS2KT) if sfmr is not None else None,
            "sfmr_rain": round(rain) if rain is not None else None,
            "sst_c": round(sst, 1) if sst is not None else None,
            "qc": None, "src": "iwg1",
            "_ws_kt": ws * _MS2KT if ws is not None else None,
            # wind components (m/s, meteorological "from") for vector averaging
            "_u": (-ws * math.sin(math.radians(wd))) if (ws is not None and wd is not None) else None,
            "_v": (-ws * math.cos(math.radians(wd))) if (ws is not None and wd is not None) else None,
        })
    if not raw:
        return [], label
    raw.sort(key=lambda r: r["_dt"])

    # "Peak FL wind" must be the highest 10-SECOND-MEAN wind — NOT a raw 1-s gust
    # (peaking on 1-s data gave a misleadingly high value, e.g. 74 kt). So:
    #   (1) sliding _IWG1_MEAN_WIN_S (10-s) VECTOR-mean wind at each 1-s sample, then
    #   (2) the rolling MAX of that 10-s mean over a trailing _IWG1_PEAK_WIN_S (30-s)
    #       window — mirroring HDOB's "peak 10-s wind within the 30-s ob".
    mwin = timedelta(seconds=_IWG1_MEAN_WIN_S)
    lo, su, sv, nc = 0, 0.0, 0.0, 0
    for i in range(len(raw)):
        if raw[i]["_u"] is not None:
            su += raw[i]["_u"]; sv += raw[i]["_v"]; nc += 1
        while raw[lo]["_dt"] < raw[i]["_dt"] - mwin:
            if raw[lo]["_u"] is not None:
                su -= raw[lo]["_u"]; sv -= raw[lo]["_v"]; nc -= 1
            lo += 1
        raw[i]["_m10"] = (math.hypot(su / nc, sv / nc) * _MS2KT) if nc > 0 else None
    pwin = timedelta(seconds=_IWG1_PEAK_WIN_S)
    lo = 0
    for i in range(len(raw)):
        while raw[lo]["_dt"] < raw[i]["_dt"] - pwin:
            lo += 1
        peak = None
        for k in range(lo, i + 1):
            w = raw[k]["_m10"]
            if w is not None and (peak is None or w > peak):
                peak = w
        raw[i]["peak_fl_kt"] = round(peak) if peak is not None else None

    # Bin into `res`-second windows. The representative row (the freshest in the
    # bin) carries position/thermo/peak; its sustained wind is the VECTOR MEAN of
    # the bin's 1-s winds (res=1 ⇒ one row/bin ⇒ instantaneous 1-s wind).
    res = max(1, int(res or _IWG1_DECIMATE_S))
    obs = []
    t0 = raw[0]["_dt"]

    def _flush(rows):
        if not rows:
            return
        rep = rows[-1]
        us = [x["_u"] for x in rows if x["_u"] is not None]
        vs = [x["_v"] for x in rows if x["_v"] is not None]
        if us:
            mu, mv = sum(us) / len(us), sum(vs) / len(vs)
            sp = math.hypot(mu, mv)
            rep["wspd_kt"] = round(sp * _MS2KT)
            if sp > 0.1:
                rep["wdir"] = int(round((math.degrees(math.atan2(-mu, -mv)) + 360) % 360))
        obs.append(rep)

    cur_bin, bin_rows = None, []
    for r in raw:
        b = int((r["_dt"] - t0).total_seconds() // res)
        if cur_bin is None:
            cur_bin = b
        if b != cur_bin:
            _flush(bin_rows)
            bin_rows = []
            cur_bin = b
        bin_rows.append(r)
    _flush(bin_rows)
    for r in obs:                      # strip internal scratch fields
        for k in ("_dt", "_ws_kt", "_u", "_v", "_m10"):
            r.pop(k, None)
    return obs, label


def _merge_iwg1(aircraft: dict, aircraft_names: dict, aircraft_src: dict,
                sim_now: datetime, res: int = _IWG1_DECIMATE_S, aircraft_tags: dict = None) -> None:
    """Source NOAA aircraft tracks from the 1-s IWG1 feed (overriding their 30-s
    HDOB track), binned to `res`-second mean winds. USAF aircraft are untouched.
    Best-effort: any flight that fails to fetch/parse leaves its HDOB track."""
    flights = _iwg1_active_flights(sim_now)
    # Drop cached raw text for flights no longer recent (each can be tens of MB).
    live_flids = {f["flid"] for f in flights}
    for stale in [k for k in _iwg1_cache if k not in live_flids]:
        _iwg1_cache.pop(stale, None)
    # Accumulate every active IWG1 sortie PER TAIL first. _iwg1_active_flights
    # returns each tail's recent flights (a just-launched sortie AND the prior
    # one it flew the same day), newest-first — so a plain `aircraft[tail] = …`
    # per flight lets whichever is processed LAST win, i.e. the OLDEST, silently
    # dropping the fresh sortie. Merge the sorties into one obs map instead;
    # _split_sorties later separates them back into selectable flights.
    iwg1_by_tail: dict = {}     # tail -> {ob_t: ob} across all its active sorties
    for fl in flights:
        try:
            obs, label = _parse_iwg1_text(_iwg1_fetch_text(fl), sim_now, res)
        except Exception as e:
            logger.warning("iwg1 parse %s: %s", fl.get("flid"), e)
            continue
        if not obs:
            continue
        tail = fl["tail"]
        acc = iwg1_by_tail.setdefault(tail, {})
        for ob in obs:
            acc[ob["t"]] = ob
        aircraft_src[tail] = "iwg1"
        if label:
            aircraft_names.setdefault(tail, set()).add(label)
            if aircraft_tags is not None:
                aircraft_tags.setdefault(tail, []).append((obs[0]["t"], obs[-1]["t"], label, None))
    # IWG1 overrides the 30-s HDOB track, but only across the time spans it
    # actually covers: a NOAA sortie older than the IWG1 directory window
    # (HDOB-only) still survives, while an IWG1-covered sortie isn't polluted by
    # mixing 30-s HDOB obs into the 1-s feed.
    for tail, acc in iwg1_by_tail.items():
        iwg1_track = [acc[k] for k in sorted(acc)]
        spans = []
        for st in _split_sorties(iwg1_track):
            t0 = _parse_ob_iso(st[0].get("t"))
            t1 = _parse_ob_iso(st[-1].get("t"))
            if t0 and t1:
                spans.append((t0, t1))
        merged = {}
        for t, ob in aircraft.get(tail, {}).items():   # keep HDOB outside IWG1 spans
            ot = _parse_ob_iso(t)
            if ot is None or not any(s0 <= ot <= s1 for s0, s1 in spans):
                merged[t] = ob
        merged.update(acc)
        aircraft[tail] = merged


# A tail's obs come every ~30 s while it is airborne, so a multi-hour break in
# its track unambiguously means the plane landed and later flew a fresh sortie.
# 3 h is comfortably longer than any in-flight transmission gap yet shorter than
# a realistic turnaround, so it cleanly separates back-to-back missions by the
# same aircraft (which HDOB keys by tail, merging them into one long track).
_SORTIE_GAP_S = 3 * 3600
# ...or a shorter break with the aircraft ON THE GROUND at either end: a quick
# turnaround (NOAA 42, 2026-09-28: landed McAllen 20:44Z after Polo, next ob
# 23:30Z parked, then Rachel) is under 3 h but is unambiguously two sorties.
_SORTIE_GROUND_GAP_S = 30 * 60
_GROUND_ALT_M = 150.0


def _on_ground(ob) -> bool:
    a = ob.get("geo_alt_m") if ob else None
    try:
        return a is not None and float(a) < _GROUND_ALT_M
    except (TypeError, ValueError):
        return False


def _parse_ob_iso(t: str):
    """Parse an ob's ISO 't' (…T%H:%M:%SZ, or IWG1's fractional variant) → aware
    datetime, or None if unparseable."""
    if not t:
        return None
    try:
        return datetime.strptime(t, "%Y-%m-%dT%H:%M:%SZ").replace(tzinfo=timezone.utc)
    except ValueError:
        try:
            return datetime.fromisoformat(t.replace("Z", "+00:00"))
        except ValueError:
            return None


def _split_sorties(track: list, gap_s: int = _SORTIE_GAP_S) -> list:
    """Split one tail's time-ordered track into separate sorties wherever there is
    a >gap_s idle break. Returns a list of contiguous sub-tracks, oldest first
    (a single-flight track returns [track])."""
    if not track:
        return []
    sorties, cur = [], [track[0]]
    prev, prev_ob = _parse_ob_iso(track[0].get("t")), track[0]
    for o in track[1:]:
        cur_t = _parse_ob_iso(o.get("t"))
        if prev is not None and cur_t is not None:
            gap = (cur_t - prev).total_seconds()
            if gap > gap_s or (gap > _SORTIE_GROUND_GAP_S and (_on_ground(prev_ob) or _on_ground(o))):
                sorties.append(cur)
                cur = []
        cur.append(o)
        if cur_t is not None:
            prev, prev_ob = cur_t, o
    if cur:
        sorties.append(cur)
    return sorties


def _build_blob(atcf_id: str, hours: int, sim_now: datetime, name: str = "",
                storm_lat: float = None, storm_lon: float = None,
                mission_tail: str = "", live_feed: bool = True,
                fl_res: int = _IWG1_DECIMATE_S) -> dict:
    """Assemble the cumulative recon blob for one storm as of sim_now. When
    mission_tail is set, run in MISSION mode: return only that aircraft's full
    track (+ sondes/VDM near it), bypassing storm attribution — this is how an
    airborne flight is shown even when its system isn't a tracked storm."""
    dirs = _basin_dirs(atcf_id)
    year = sim_now.year
    since = sim_now - timedelta(hours=hours)

    # ── HDOB → per-aircraft tracks ──
    aircraft: dict = {}
    aircraft_names: dict = {}   # tail -> {system labels from the bulletins}
    aircraft_atcf: dict = {}    # tail -> {ATCF ids decoded from the mission-ID field}
    aircraft_src: dict = {}     # tail -> data source ("iwg1" for NOAA 1-s)
    # tail -> [(first_ob_t, last_ob_t, label, atcf)] per bulletin / IWG1 flight,
    # so a tail that flew two storms in the window is attributed PER SORTIE
    # (pooled per tail, yesterday's Polo mission ID claimed tonight's Rachel
    # flight for Polo and vetoed it for Rachel -- NOAA 42, 2026-09-29).
    aircraft_tags: dict = {}

    def _tag(parsed):
        ts = [o["t"] for o in parsed.get("obs") or [] if o.get("t")]
        if ts and (parsed.get("storm") or parsed.get("atcf")):
            aircraft_tags.setdefault(parsed["tail"], []).append(
                (min(ts), max(ts), parsed.get("storm"), parsed.get("atcf")))
    hdob_dir = f"{NHC_RECON_BASE}/{year}/{dirs['hdob']}/"
    hdob_urls = _list_recent_files(hdob_dir, since, sim_now)
    _hdob_fetched = _fetch_texts([u for u in hdob_urls if u not in _bulletin_cache])
    for url in hdob_urls:
        if url in _bulletin_cache:
            parsed = _bulletin_cache[url]
        else:
            txt = _hdob_fetched.get(url)
            m = re.search(r"\.(\d{12})\.txt$", url)
            fdt = datetime.strptime(m.group(1), "%Y%m%d%H%M").replace(tzinfo=timezone.utc)
            parsed = _parse_hdob_bulletin(txt, fdt) if txt else None
            # Cache only when the fetch returned text. Bulletins are immutable;
            # fetch FAILURES aren't — memoizing one as "empty bulletin" silently
            # drops that 10-min block of obs (often the max-wind leg) until the
            # instance restarts. Left uncached, the next rebuild retries it.
            if txt is not None and len(_bulletin_cache) < _BULLETIN_CACHE_MAX:
                _bulletin_cache[url] = parsed
        if not parsed:
            continue
        tk = aircraft.setdefault(parsed["tail"], {})
        if parsed.get("storm"):
            aircraft_names.setdefault(parsed["tail"], set()).add(parsed["storm"])
        if parsed.get("atcf"):
            aircraft_atcf.setdefault(parsed["tail"], set()).add(parsed["atcf"])
        _tag(parsed)
        for ob in parsed["obs"]:
            tk[ob["t"]] = ob  # dedup by ISO time within a tail

    # Merge the low-latency "newest bulletin" feed so the track reaches the
    # aircraft's latest leg instead of trailing the slower archive directory by
    # ~20 min. Same accumulation path (dedup by ISO time). Skipped in replay,
    # where the live feed would inject obs from after the simulated clock.
    if live_feed:
        for parsed in _fetch_latest_hdob(atcf_id, sim_now, since.strftime("%Y-%m-%dT%H:%M:%SZ")):
            tk = aircraft.setdefault(parsed["tail"], {})
            if parsed.get("storm"):
                aircraft_names.setdefault(parsed["tail"], set()).add(parsed["storm"])
            if parsed.get("atcf"):
                aircraft_atcf.setdefault(parsed["tail"], set()).add(parsed["atcf"])
            _tag(parsed)
            for ob in parsed["obs"]:
                tk[ob["t"]] = ob

    # NOAA aircraft: replace the 30-s HDOB track with the 1-s IWG1 feed (richer +
    # far higher-res). USAF aircraft have no IWG1 feed and keep HDOB. Live only —
    # the IWG1 file is the current sortie, so in replay it would inject obs past
    # the simulated clock.
    if live_feed:
        _merge_iwg1(aircraft, aircraft_names, aircraft_src, sim_now, fl_res, aircraft_tags)

    # In replay, hide obs the simulated clock hasn't "reached" yet.
    sim_iso = sim_now.strftime("%Y-%m-%dT%H:%M:%SZ")
    # The directory returns EVERY flight in the window — including non-TC research
    # sorties (e.g. TEXAQS) that share the AHONT1 feed. Attribute an aircraft to
    # this storm by its MISSION ID (authoritative when the crew filed a numbered
    # mission), else by its bulletin LABEL (ONE / AL01 / INVEST / cyclone number),
    # else by being demonstrably at the storm core; this keeps the real sortie
    # (even its ferry leg) while dropping a research flight that merely passes
    # within a few degrees.
    norm_q = re.sub(r"[^A-Z0-9]", "", (name or "").upper())

    def _label_matches(lbl: str) -> bool:
        return _label_matches_storm(lbl, atcf_id, name)

    aircraft_out = []

    def _emit_sorties(tail, track, src, only=None):
        """Append one aircraft entry per sortie (a plane that flew twice in the
        window becomes two selectable flights instead of one long merged track).
        `only`: indices of the sorties to emit (per-sortie attribution)."""
        sorties = _split_sorties(track)
        n = len(sorties)
        for si, st in enumerate(sorties):
            if only is not None and si not in only:
                continue
            # QC runs per sortie on COPIES: the merged tail track carries a
            # landing-to-takeoff jump between sorties that a hydrostatic test
            # reads as a permanent excursion (2026-09-06: every ob of a G-IV
            # sortie masked), and the obs are shared cached dicts that must
            # not be mutated across requests.
            st = _mask_altitude_excursions([dict(o) for o in st])
            aircraft_out.append({
                "tail": tail, "track": st, "src": src,
                "sortie": st[0]["t"],        # stable per-tail id (start time)
                "sortie_start": st[0]["t"],
                "sortie_end": st[-1]["t"],
                "sortie_index": si,          # 0 = oldest of this tail's sorties
                "n_sorties": n,
            })

    for tail, obmap in aircraft.items():
        track = [obmap[k] for k in sorted(obmap) if k <= sim_iso]
        if not track:
            continue
        # Mission mode: keep only the requested aircraft, whole track, no
        # storm attribution (the user explicitly selected this flight).
        if mission_tail:
            if tail.upper() == mission_tail:
                _emit_sorties(tail, track, aircraft_src.get(tail, "hdob"))
            continue
        # Attribute EACH SORTIE by the labels / mission IDs sent during it
        # (+/- 15 min); a tail with no timed tags falls back to its pooled sets.
        tags = aircraft_tags.get(tail) or []
        keep_idx = []
        for si, st in enumerate(_split_sorties(track)):
            if tags:
                t0 = _parse_ob_iso(st[0].get("t")); t1 = _parse_ob_iso(st[-1].get("t"))
                labels, mids = set(), set()
                for a0, a1, lbl, mid in tags:
                    b0 = _parse_ob_iso(a0); b1 = _parse_ob_iso(a1)
                    if None in (t0, t1, b0, b1):
                        continue
                    if b1 >= t0 - timedelta(minutes=15) and b0 <= t1 + timedelta(minutes=15):
                        if lbl: labels.add(lbl)
                        if mid: mids.add(mid)
            else:
                labels = aircraft_names.get(tail, set())
                mids = aircraft_atcf.get(tail, set())
            name_ok = any(_label_matches(l) for l in labels)
            # The mission ID names the storm the sortie was FILED for, so it settles
            # attribution outright -- both ways. A mission filed for a different storm
            # is that storm's, however close it flies to this one.
            atcf_ok = atcf_id.upper() in mids
            atcf_conflict = bool(mids) and not atcf_ok
            # A sortie that explicitly labels itself a DIFFERENT specific system
            # (not this storm, not a bare "INVEST") is that system's -- never
            # attribute it here, even if it passes within the core (keeps a non-TC
            # research flight, e.g. TEXAQS over inland Texas, out of a nearby storm).
            conflicting = any(
                re.sub(r"[^A-Z0-9]", "", (l or "").upper()) not in _GENERIC_LABELS
                and not _label_matches(l)
                for l in labels
            )
            at_core = (storm_lat is not None and storm_lon is not None and
                       any(_deg_dist(o["lat"], o["lon"], storm_lat, storm_lon) <= _STORM_CORE_DEG
                           for o in st))
            keep = atcf_ok or (not atcf_conflict and (name_ok or (at_core and not conflicting)))
            # Only filter when we have something to match against (a name and/or a
            # position). With neither (shouldn't happen via the UI) keep, as before.
            if keep or not (norm_q or storm_lat is not None):
                keep_idx.append(si)
        if keep_idx:
            _emit_sorties(tail, track, aircraft_src.get(tail, "hdob"), only=set(keep_idx))
    # Freshest sortie first, so the frontend's default (aircraft[0]) is the
    # current flight and older sorties fall below it in the flight selector.
    aircraft_out.sort(key=lambda a: a["track"][-1]["t"], reverse=True)

    # Points of the kept aircraft track(s) — used to attribute sondes/VDMs by
    # proximity (and the sole gate in mission mode).
    track_pts = [(o["lat"], o["lon"]) for a in aircraft_out for o in a["track"]]

    # ── VDM center fixes (reuse global_archive parser) ──
    vdms = []
    try:
        from global_archive_api import _parse_vdm_text, _resolve_vdm_time
        vdm_dir = f"{NHC_RECON_BASE}/{year}/{dirs['vdm']}/"
        sd = since.strftime("%Y-%m-%d")
        ed = sim_now.strftime("%Y-%m-%d")
        _vdm_urls = _list_recent_files(vdm_dir, since, sim_now)
        _vdm_fetched = _fetch_texts([u for u in _vdm_urls if ("vdm::" + u) not in _bulletin_cache])
        _vdm_parsed = []
        for url in _vdm_urls:
            txt = _bulletin_cache.get("vdm::" + url)
            if txt is None:
                raw = _vdm_fetched.get(url)
                parsed = _parse_vdm_text(raw, year) if raw else None
                if parsed is not None:
                    parsed["time"] = _resolve_vdm_time(parsed, year, sd, ed)
                # Only memoize a real fetch; a failed one must retry next build.
                if raw is not None and len(_bulletin_cache) < _BULLETIN_CACHE_MAX:
                    _bulletin_cache["vdm::" + url] = parsed if parsed else False
                txt = parsed if parsed else False
            if txt:
                _vdm_parsed.append(("archive", txt))
        # Live-slot VDMs the archive hasn't posted yet (see _LATEST_VDM_FEEDS).
        if live_feed:
            _arch_keys = {(v.get("time"), (v.get("aircraft") or "").upper()) for _, v in _vdm_parsed}
            for raw in _fetch_latest_vdms(atcf_id, sim_now):
                v = _parse_vdm_text(raw.replace("\r", ""), year)
                if not v:
                    continue
                v["time"] = _resolve_vdm_time(v, year, sd, ed)
                # A live fix must date inside this request's window; an unresolved
                # day-of-month means it is not from these days at all.
                if not v["time"] or v["time"] < since.strftime("%Y-%m-%dT%H:%M:%S"):
                    continue
                if (v.get("time"), (v.get("aircraft") or "").upper()) in _arch_keys:
                    continue   # archive copy already posted — it wins
                _vdm_parsed.append(("live", v))
        for vsrc, v in _vdm_parsed:
            if v.get("lat") is None or v.get("lon") is None:
                continue
            if abs(v["lat"]) < 0.05 or abs(v["lon"]) < 0.05:
                continue
            if mission_tail:
                # Mission mode: keep VDMs near the selected aircraft's track.
                if not (track_pts and _near_track(v["lat"], v["lon"], track_pts)):
                    continue
            elif v.get("atcf_id") and v["atcf_id"].upper() != atcf_id.upper():
                continue
            tiso = v.get("time")
            if tiso and tiso > sim_iso:
                continue  # replay gate
            vdms.append({
                "t": tiso, "lat": v.get("lat"), "lon": v.get("lon"),
                "min_slp_hpa": v.get("min_slp_hpa"),
                "flight_level_mb": v.get("flight_level_mb"),
                "fix_height_m": v.get("fix_height_m"),
                "max_fl_wind_kt": v.get("max_fl_wind_kt"),
                "max_fl_wind_bearing": v.get("max_fl_wind_bearing"),
                "max_fl_wind_range_nm": v.get("max_fl_wind_range_nm"),
                "max_sfmr_kt": v.get("max_sfmr_kt"),
                "eye_temp_c": v.get("eye_temp_c"),
                "eyewall_temp_c": v.get("eyewall_temp_c"),
                "eye_diam_nm": v.get("eye_diameter_nm"),
                "eye_shape": v.get("eye_shape"),
                "aircraft": v.get("aircraft"),
                "ob_number": v.get("ob_number"),
                "raw_text": v.get("raw_text"),
                "src": vsrc,
            })
        vdms.sort(key=lambda x: x.get("t") or "")
    except Exception as e:
        logger.warning("recon VDM assembly failed for %s: %s", atcf_id, e)

    # ── Dropsondes (REPNT3 TEMP DROP) ──
    # Attribute exactly like HDOB: keep a sonde if its TEMP DROP label identifies
    # THIS storm, or it is near the storm AND not explicitly labelled for a
    # different system. This keeps a research flight's sondes (e.g. TEXAQS) out
    # even after its HDOB has been filtered (so the aircraft track is empty) —
    # the old "near the track" gate became a no-op with no track and let them in.
    drops = []
    since_iso = since.strftime("%Y-%m-%dT%H:%M:%SZ")
    try:
        drop_dir = f"{NHC_RECON_BASE}/{year}/{dirs['drop']}/"
        _drop_urls = _list_recent_files(drop_dir, since, sim_now)
        _drop_fetched = _fetch_texts([u for u in _drop_urls if ("drop::" + u) not in _bulletin_cache])
        for url in _drop_urls:
            cached = _bulletin_cache.get("drop::" + url)
            if cached is None:
                txt = _drop_fetched.get(url)
                m = re.search(r"\.(\d{12})\.txt$", url)
                fdt = datetime.strptime(m.group(1), "%Y%m%d%H%M").replace(tzinfo=timezone.utc)
                cached = _parse_tempdrop_bulletin(txt, fdt) if txt else []
                # Only memoize a real fetch; a failed one must retry next build.
                if txt is not None and len(_bulletin_cache) < _BULLETIN_CACHE_MAX:
                    _bulletin_cache["drop::" + url] = cached
            for d in cached:
                if not (since_iso <= (d["t"] or "") <= sim_iso):
                    continue
                if mission_tail:
                    # Mission mode: keep sondes near the selected aircraft's track.
                    if not (track_pts and _near_track(d["lat"], d["lon"], track_pts)):
                        continue
                    drops.append(d)
                    continue
                lbl = d.get("storm")
                name_ok_d = _label_matches(lbl) if lbl else False
                conflicting_d = (re.sub(r"[^A-Z0-9]", "", (lbl or "").upper()) not in _GENERIC_LABELS
                                 and not name_ok_d)
                near_d = bool(track_pts) and _near_track(d["lat"], d["lon"], track_pts)
                if not near_d and storm_lat is not None and storm_lon is not None:
                    near_d = _deg_dist(d["lat"], d["lon"], storm_lat, storm_lon) <= _STORM_CORE_DEG
                if not (name_ok_d or (near_d and not conflicting_d)):
                    continue
                drops.append(d)
        drops.sort(key=lambda x: x.get("t") or "")
    except Exception as e:
        logger.warning("recon dropsonde assembly failed for %s: %s", atcf_id, e)
    # Full-resolution BUFR twins (+ sondes only that feed has yet)
    try:
        drops = _hires_attach(drops, since, sim_now, track_pts, storm_lat, storm_lon, mission_tail)
    except Exception as e:
        logger.warning("recon hires sonde join failed for %s: %s", atcf_id, e)

    n_obs = sum(len(a["track"]) for a in aircraft_out)
    return {
        "atcf_id": atcf_id.upper(),
        "updated_utc": sim_iso,
        "has_recon": bool(aircraft_out or vdms or drops),
        "aircraft": aircraft_out,
        "dropsondes": drops,
        "vdms": vdms,
        "counts": {"obs": n_obs, "aircraft": len(aircraft_out),
                   "dropsondes": len(drops), "vdms": len(vdms)},
    }


# ── route ────────────────────────────────────────────────────────────────────

@router.get("/realtime")
def recon_realtime(
    atcf_id: str = Query(..., description="ATCF id, e.g. AL052026"),
    hours: int = Query(24, ge=1, le=72, description="Look-back window (hours)"),
    name: str = Query("", description="Storm name, for dropsonde attribution"),
    lat: float = Query(None, description="Storm lat — gates HDOB to nearby aircraft"),
    lon: float = Query(None, description="Storm lon — gates HDOB to nearby aircraft"),
    tail: str = Query("", description="Mission mode: return ONLY this aircraft's track "
                                      "(+ nearby sondes/VDM), bypassing storm attribution"),
    replay: str = Query("", description="Replay anchor YYYYMMDDHHMM (dev/testing)"),
    speed: float = Query(60.0, ge=1.0, le=600.0, description="Replay speed multiplier"),
    fl1s: int = Query(0, description="1 = NOAA flight-level wind at full 1-s res "
                                     "(default 0 = operational 10-s mean wind)"),
):
    """Cumulative real-time recon for a storm (or a single mission via tail=)."""
    atcf_id = atcf_id.upper().strip()
    tail = (tail or "").upper().strip()
    if len(atcf_id) < 8:
        return JSONResponse({"error": "bad atcf_id"}, status_code=400)

    fl_res = _IWG1_FINE_S if fl1s else _IWG1_DECIMATE_S
    # lat/lon only feed the 5° _STORM_CORE_DEG proximity gate, so snap them to
    # 0.5°: the storm's drifting best-track position (14.7/-101.6 → 14.6/-101.5 …)
    # otherwise splits one storm's blob across several cache keys, each a ~5 s build.
    if lat is not None:
        lat = round(lat * 2) / 2
    if lon is not None:
        lon = round(lon * 2) / 2

    if replay and not _ALLOW_REPLAY:
        replay = ""  # ignore replay in production → live data only

    if replay:
        sim_now = _replay_now(atcf_id, replay, speed)
        if sim_now is None:
            return JSONResponse({"error": "bad replay anchor"}, status_code=400)
        cache_key = f"{atcf_id}:{hours}:{name}:{lat}:{lon}:{tail}:{fl_res}:replay:{replay}:{speed}:{int(time.time() // 5)}"
        cc = "no-store"
    else:
        sim_now = datetime.now(timezone.utc)
        cache_key = f"{atcf_id}:{hours}:{name}:{lat}:{lon}:{tail}:{fl_res}:live"
        cc = "public, max-age=45, s-maxage=45, stale-while-revalidate=60"

    now = time.time()
    hit = _blob_cache.get(cache_key)
    if hit and (now - hit[1]) < _BLOB_TTL:
        return JSONResponse(hit[0], headers={"Cache-Control": cc})

    lock = _blob_lock(cache_key)
    have_stale = hit is not None and (now - hit[1]) < _BLOB_STALE_MAX
    if not lock.acquire(blocking=not have_stale):
        return JSONResponse(hit[0], headers={"Cache-Control": cc})   # build in flight
    try:
        hit = _blob_cache.get(cache_key)
        if hit and (time.time() - hit[1]) < _BLOB_TTL:
            return JSONResponse(hit[0], headers={"Cache-Control": cc})   # built while we waited
        blob = _build_blob(atcf_id, hours, sim_now, name=name, storm_lat=lat, storm_lon=lon,
                           mission_tail=tail, live_feed=not replay, fl_res=fl_res)
        _blob_cache[cache_key] = (blob, now)
        if len(_blob_cache) > 200:
            _blob_cache.pop(next(iter(_blob_cache)))
    finally:
        lock.release()
    return JSONResponse(blob, headers={"Cache-Control": cc})


@router.get("/sonde-hires")
def recon_sonde_hires(id: str = Query(..., description="hires sonde id from the recon blob (dropsondes[].hires.id)")):
    """Full high-resolution dropsonde profile (all levels) for one sonde."""
    sid = id.strip()
    if not re.match(r"^\d{4}-\d{2}-\d{2}/[A-Z0-9]+_\d{6}_\d{2}$", sid):
        return JSONResponse({"error": "bad id"}, status_code=400)
    s = _hires_by_id.get(sid)
    if s is None:
        b = _get_recon_gcs_bucket()
        if b is not None:
            try:
                bl = b.blob(f"{_HIRES_GCS_PREFIX}/{sid}.json")
                if bl.exists():
                    s = json.loads(bl.download_as_bytes())
                    _hires_remember(sid, s)
            except Exception as e:
                logger.warning("hires get %s failed: %s", sid, e)
    if s is None:
        return JSONResponse({"error": "not found"}, status_code=404, headers={"Cache-Control": "public, max-age=60"})
    return JSONResponse(s, headers={"Cache-Control": "public, max-age=86400, s-maxage=86400"})


@router.get("/active-missions")
def recon_active_missions(hours: int = Query(6, ge=1, le=24)):
    """Mission-centric discovery: every aircraft currently posting HDOB, grouped
    by tail — independent of whether its system is a tracked storm. Lets the UI
    surface a flight (e.g. into an undesignated disturbance) that storm-keyed
    attribution would miss. Cheap: reuses the per-bulletin cache."""
    now = datetime.now(timezone.utc)
    since = now - timedelta(hours=hours)
    since_iso = since.strftime("%Y-%m-%dT%H:%M:%SZ")
    missions: dict = {}

    def _merge_mission(parsed, basin):
        if not parsed or not parsed.get("obs"):
            return
        last = parsed["obs"][-1]
        # The tgftp "newest bulletin" feeds hold whatever was posted LAST, which
        # during a quiet spell is days old and from another basin — NOAA2's
        # yesterday-ferry bulletin sat in the Atlantic feed and stamped its
        # in-progress Pacific mission "AL". Bound them by the same window the
        # archive listing is bounded by.
        if last["t"] < since_iso:
            return
        tail = parsed["tail"]
        mm = missions.setdefault(tail, {
            "tail": tail, "labels": set(), "n_obs": 0, "basin": basin,
            "atcf": None, "last_t": "", "lat": None, "lon": None})
        if parsed.get("storm"):
            mm["labels"].add(parsed["storm"])
        if parsed.get("atcf"):
            # Mission ID beats the directory the bulletin was found in: AHOPN1
            # carries both EP and CP missions.
            mm["atcf"] = parsed["atcf"]
            mm["basin"] = parsed["atcf"][:2]
        mm["n_obs"] += len(parsed["obs"])
        if last["t"] > mm["last_t"]:
            mm["last_t"], mm["lat"], mm["lon"] = last["t"], last["lat"], last["lon"]

    for basin, hdob in (("AL", "AHONT1"), ("EP", "AHOPN1")):
        dir_url = f"{NHC_RECON_BASE}/{now.year}/{hdob}/"
        _mis_urls = _list_recent_files(dir_url, since, now)
        _mis_fetched = _fetch_texts([u for u in _mis_urls if u not in _bulletin_cache])
        for url in _mis_urls:
            parsed = _bulletin_cache.get(url)
            if parsed is None:
                txt = _mis_fetched.get(url)
                m = re.search(r"\.(\d{12})\.txt$", url)
                fdt = datetime.strptime(m.group(1), "%Y%m%d%H%M").replace(tzinfo=timezone.utc)
                parsed = _parse_hdob_bulletin(txt, fdt) if txt else None
                # Only memoize a real fetch; a failed one must retry next build.
                if txt is not None and len(_bulletin_cache) < _BULLETIN_CACHE_MAX:
                    _bulletin_cache[url] = parsed
            _merge_mission(parsed, basin)
        # Pull the low-latency newest bulletin so a just-launched flight (or the
        # freshest leg) shows up well before the archive directory catches up.
        for parsed in _fetch_latest_hdob("AL01" if basin == "AL" else "EP01", now):
            _merge_mission(parsed, basin)
    out = [{
        "tail": m["tail"],
        "label": (sorted(m["labels"])[0] if m["labels"] else ""),
        "labels": sorted(m["labels"]),
        "n_obs": m["n_obs"], "basin": m["basin"], "atcf": m["atcf"],
        "last_t": m["last_t"], "lat": m["lat"], "lon": m["lon"],
    } for m in missions.values()]
    out.sort(key=lambda x: x["last_t"], reverse=True)
    return JSONResponse(
        {"missions": out, "updated_utc": now.strftime("%Y-%m-%dT%H:%M:%SZ")},
        headers={"Cache-Control": "public, max-age=45, s-maxage=45"})
