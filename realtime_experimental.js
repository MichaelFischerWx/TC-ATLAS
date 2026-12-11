/* realtime_experimental.js — RT Monitor "Experimental" tabs.
 *
 * ONE module, THREE model profiles — same panels, same JSON contract,
 * different producer:
 *
 *   #experimental       GHOST as the paper describes it (listed tab since
 *                       2026-08-18): Pmin = equal mean of the FPM and tree
 *                       members, Vmax = the tree's direct head. TC-SWARM
 *                       realtime/blend_rt_all -> ghostb-rt/. #experimental_v2
 *                       is an alias (the hash it was unlisted under).
 *   #experimental_tree  the GHOST tree member alone: Stage-0/1 boosted-tree
 *                       stack (recon-independent Vmax/Pmin/RMW from
 *                       geostationary IR + SHIPS environment), TC-SWARM
 *                       realtime/ghost_rt -> ghost-rt/. Was the listed tab
 *                       until 2026-08-18; unlisted now — no tab button.
 *   #experimental_fpm   the FPM v1.0 member alone: the first-principles
 *                       Pmin model (ridge on physical predictors under a
 *                       memory kernel). TC-SWARM realtime/fpm_rt -> fpm-rt/.
 *                       Unlisted.
 *
 * All publish to gs://tc-atlas-ir-cache/ and mirror to Cloudflare R2; read
 * here from https://cdn.tcatlas.org/ (free egress, edge-cached) with GCS as
 * the fallback. Research guidance, NOT an official forecast or analysis.
 *
 * Panels are driven by the active profile (see PROFILES below) rather than
 * forked into a second file, so panel work keeps reaching both pages. Where a
 * profile lacks a quantity (FPM has no RMW — that is GHOST Stage-1, a
 * different model), the panel is gated off rather than rendered empty.
 *
 * Lazy-loaded on first tab activation (see _lazyViewMods in
 * realtime_ir.html). Public API: window.activateExperimentalView(profileKey).
 */
(function () {
    'use strict';

    /* Read route (2026-08-03). These objects used to be pulled straight off
       storage.googleapis.com, which made every viewer a paid GCS egress event
       ($0.12/GB) -- the last public data path on the site that never got the
       R2/Cloudflare treatment. The publisher (TC-SWARM ghost_rt_all.upload)
       now mirrors every object to R2, so reads come off cdn.tcatlas.org where
       egress is free and the edge caches them. GCS_BASE is retained purely as
       a fallback: if a mirror write ever fails, the object is still on GCS and
       the tab keeps working (at the old cost) instead of breaking. */
    var CDN_BASE = 'https://cdn.tcatlas.org/';
    var GCS_BASE = 'https://storage.googleapis.com/tc-atlas-ir-cache/';

    /* ---------------- model profiles ----------------
       Everything that differs between the GHOST page and the FPM page lives
       here. `arch` is season-scoped on purpose — bump it for a new season
       once that season's first archived storm exists. `file` is the per-storm
       object stem: <prefix>/<file><ATCF>.json.

       `panels.rmw` gates the size panel/tile/trace: GHOST predicts RMW in
       Stage-1, FPM does not model size at all, and an empty third panel would
       read as a broken feed rather than an absent quantity.

       `windIsDerived` marks a profile whose Vmax is not a wind model but a
       pressure-wind relationship applied to the model's own Pmin. That has to
       be visible in the UI — a WPR wind inherits the pressure error and adds
       its own, and reading it as a peer of GHOST's Vmax would overstate it. */
    var PROFILES = {
        /* #experimental_v2 (2026-08-18): the paper/product model — GHOST as the
           EQUAL MEAN of two members: FPM (first-principles ridge) and the GHOST
           tree stack for Pmin, with the tree's direct head + v2.4 corrections
           for Vmax. Real-time APPROXIMATION: the FPM member is the frozen v1.0
           RT chain (v2.1 not yet frozen for RT); the tree member is GHOST-RT.
           Producer: TC-SWARM realtime/blend_rt_all.py -> ghostb-rt/. */
        blend: {
            key: 'blend',
            prefix: 'ghostb-rt',
            arch: 'ghostb-rt/archive2026',
            file: 'blend_',
            name: 'GHOST',
            color: '#10b981',
            title: 'GHOST \u2014 Real-Time Intensity Estimates',
            headline: 'pmin_hpa',
            windIsDerived: false,
            saturates: true,
            /* Fallback only: the producer stamps a per-storm `caveat` (for IO it
               names the storm's own imager -- Meteosat-9 since 2026-10-27 --
               and its viewing angle), which wins. */
            provisional: {
                WP: 'West Pacific estimates are <strong>provisional</strong>: ' +
                    'both members run as out-of-basin transfer there and the ' +
                    'labels are JTWC Dvorak, not aircraft.',
                IO: 'North Indian Ocean estimates are <strong>provisional</strong>: ' +
                    'no storm from this basin is in the model’s training or ' +
                    'verification record. Imagery: Meteosat-9 over 45.5°E ' +
                    '(contains EUMETSAT data).',
                SH: 'Southern Hemisphere estimates are <strong>provisional</strong>: ' +
                    'the models were trained only on Northern Hemisphere storms, ' +
                    'so each image of a Southern storm is flipped north to south ' +
                    'before they read it, and no storm from this hemisphere is in ' +
                    'the training or verification record.'
            },
            /* No SHAP: the ridge\u2019s coefficients are FPM\u2019s drivers, the
               tree\u2019s SHAP is GHOST\u2019s; neither describes the mean.
               rmw is ON again (2026-08-20): the blend publisher now joins
               the tree\u2019s Stage-1 size channel per frame \u2014 it had been
               silently dropped when the blend became the listed tab. */
            /* Test overlays (dashed, off by default, see OVERLAYS):
               vit    = GHOST v6 with the ViT image member (2026-10-20);
               cnn    = GHOST + CNN shadow (2026-10-18), off since the ViT
                        replaced the CNN as the v6 image member; its code is
                        kept and `cnn: true` brings the button back;
               rmwcnn = the hybrid CNN RMW on the size panel. */
            panels: { rmw: true, shap: false, dist: true, track: true,
                      comp: true, why: true,
                      vit: true, cnn: false, rmwcnn: true }
        },
        ghost: {
            key: 'ghost',
            prefix: 'ghost-rt',
            arch: 'ghost-rt/archive2026',
            file: 'ghost_',
            name: 'GHOST tree member',
            color: '#f43f5e',
            title: 'GHOST tree member — ML Structure Diagnostics',
            headline: 'vmax_kt',
            windIsDerived: false,
            /* Vmax saturates near 150-160 kt (isotonic cap + Cat-5 handoff ramp).
               A pressure model has no such ceiling. */
            saturates: true,
            panels: { rmw: true, shap: true, dist: true, track: true,
                      comp: true }
        },
        fpm: {
            key: 'fpm',
            prefix: 'fpm-rt',
            arch: 'fpm-rt/archive2026',
            file: 'fpm_',
            name: 'FPM',
            /* Indigo against GHOST's rose: the two pages are meant to be
               opened side by side, so the traces must not read as the same
               model at a glance. */
            color: '#6366f1',
            title: 'FPM — First-Principles Pressure Model',
            headline: 'pmin_hpa',
            windIsDerived: true,
            saturates: false,
            /* Basins where the model runs but was NOT part of the frozen
               v1.0 validation. Shown with estimates, carrying a standing
               disclaimer on every storm — the alternative (hiding them) makes
               the storm list silently disagree with the rest of the site.
               Keyed by ATCF basin prefix; the producer may override per storm
               with a `caveat` string in the payload. */
            provisional: {
                WP: 'West Pacific estimates are <strong>provisional</strong>. ' +
                    'FPM was frozen on Atlantic and East/Central Pacific ' +
                    'boards only — this basin has no held-out board, no ' +
                    'aircraft-anchored verification of any kind, and its ' +
                    'training frames are mid-rebuild following an imagery ' +
                    'quality-control change. Read these as experimental ' +
                    'within an already-experimental product.'
            },
            /* Same panel set as GHOST except `rmw`, and that one is a real
               absence rather than a producer gap: FPM models pressure and
               nothing else, so there is no size estimate to draw. The
               drivers panel IS on — a ridge's contributions are exact
               coefficients, which is a better explanation than the boosted
               stack's approximated one, not a lesser substitute. */
            panels: { rmw: false, shap: true, dist: true, track: true,
                      comp: true }
        },
        /* #experimental_tilt (2026-08-20): TILT-RF — vortex tilt (2->6 km
           center displacement) from geostationary IR with a random forest,
           trained against airborne Doppler radar centers. A STRUCTURE model,
           not an intensity model: the payload carries tilt vectors, the
           shear-relative direction, and an RI-guidance stratification —
           no Vmax/Pmin/RMW — so it takes its own tile/chart/panel path
           (panels.tilt) rather than empty intensity panels.
           Producer: TC-SWARM realtime/tiltrf_rt_all.py -> tiltrf-rt/. */
        tilt: {
            key: 'tilt',
            prefix: 'tiltrf-rt',
            arch: 'tiltrf-rt/archive2026',   // none published yet; optional
            file: 'tiltrf_',
            name: 'TILT-RF',
            /* Amber against GHOST teal / tree rose / FPM indigo. */
            color: '#d97706',
            title: 'TILT-RF — Real-Time Vortex Tilt',
            headline: 'tilt_mag_km',
            windIsDerived: false,
            saturates: false,
            planTitle: 'IR + tilt vector — latest analyses',
            /* Every basin outside the North Atlantic is an untested
               transfer: the training radar sample (airborne Doppler) is
               Atlantic-only, and no other basin has radar ground truth to
               verify a tilt against. Estimates are shown with this standing
               disclaimer rather than hidden. */
            provisional: (function () {
                var s = 'Estimates outside the North Atlantic are an ' +
                    '<strong>untested transfer</strong>: the model was ' +
                    'trained and verified against airborne Doppler radar ' +
                    'centers, which exist only for Atlantic storms, so ' +
                    'nothing here has been checked against a measured tilt ' +
                    'in this basin.';
                return { EP: s, CP: s, WP: s, IO: s, SH: s };
            })(),
            panels: { rmw: false, shap: false, dist: false, track: false,
                      comp: false, tilt: true }
        }
    };
    /* The two LISTED profiles reachable from the Experimental tab's
       in-section model switcher; the rest stay hash-only (unlisted). */
    var LISTED_PROFILES = [
        { key: 'blend', view: 'experimental',      label: 'Intensity — GHOST' },
        { key: 'tilt',  view: 'experimental_tilt', label: 'Vortex tilt — TILT-RF' }
    ];
    var M = PROFILES.blend;      // active profile; set by activate()
    var MODEL_COL = M.color;
    var PREFIX = M.prefix;
    var ARCH_PREFIX = M.arch;

    var _root = null;          // #exp-main
    var _index = null;         // manifest {generated, storms:[{atcf,name}]}
    var _archOpen = null;      // archive collapsed state (null = auto)
    var _archIndex = null;     // season-archive manifest (or null)
    var _archSet = {};         // atcf -> true for archived storms
    var _storm = null;         // selected ATCF id
    var _series = {};          // atcf -> frames json
    var _plotlyReq = null;
    var _showComp = true;    // ON by default: a lone GHOST curve invites
                             // over-reading; peers give honest context
    var _showShap = false;   // model-driver (SHAP) panel
    /* 'Why this number' layer breakdown (2026-10-04): ON by default, sits under
       the main chart; a reader's hide/show choice is remembered per browser
       (guarded: private mode / blocked storage just falls back to the default). */
    function _pref(k, dflt) { try { var v = localStorage.getItem(k); return v == null ? dflt : v === 'on'; } catch (e) { return dflt; } }
    function _setPref(k, on) { try { localStorage.setItem(k, on ? 'on' : 'off'); } catch (e) { /* storage unavailable */ } }
    var _showWhy = _pref('tcatlas.exp.why', true);
    var _whyLife = _pref('tcatlas.exp.whyLife', false);   // storm-life chart expanded?
    var _whyT = null;        // times of frames carrying the breakdown (chart-click mapping)
    var _whyIdx = null;      // selected frame index in that panel (null = latest)
    var _showVerif = false;  // manuscript verification statistics
    /* GHOST + CNN test overlay (2026-10-18). A version of GHOST whose tree
       member also reads the IR image with a CNN runs in shadow beside the
       live chain (TC-SWARM realtime/cnnghost/shadow_blend.py: live FPM member
       + CNN tree, blended by the live code) and publishes to its own prefix.
       OFF by default and remembered per browser; it only ever adds a dashed
       trace — tiles, headline numbers and every other panel stay the
       published GHOST. */
    var CNN_COL = '#0ea5e9';
    var _showCnn = _pref('tcatlas.exp.cnn', false);
    /* GHOST v6.1 overlay (2026-10-22; was the v6 ViT overlay of 2026-10-20).
       GHOST v6.1 run in real time beside the live chain: the model behind
       the GHOST Reanalysis v6.1, with the same composition code (TC-SWARM
       realtime/v61/v61_core.py, bit-exact against the reanalysis) and the
       potential intensity computed from GFS. Wind = a gated mix of the tree
       model and the ViT image model (+ the pressure-derived wind at >= 130
       kt); pressure = 1/2 FPM + 1/4 tree + 1/4 ViT with a wind-pressure
       guard. Live storms come from the half-hourly shadow, finished 2026
       storms from the season replay (realtime/v61/shadow_v61.py,
       replay_v61_2026.py -> publish_v61_rt.py -> ghostb-v61-rt/). Same
       contract as before: off by default, remembered per browser (same
       key), one dashed trace on Vmax and Pmin. */
    var VIT_COL = '#3b82f6';
    var VIT_LABEL = 'GHOST v6.1 (experimental)';
    /* GHOST v6.1 cutover (2026-10-23; TC-SWARM docs/GHOST_PARSIMONY_CNN_AUG_2026-10-18.md section 82). The producer stamps
       compose: "v61" on every v6.1 blend payload and index (blend_rt_all.py with GHOST_V61=1), so the page takes its version
       from the data: this script can ship before the producer flips, and a producer rollback reverts the page with it. */
    function isV61(j) { return !!(j && j.compose === 'v61'); }
    function v61Page() { return M.key === 'blend' && (isV61(_index) || isV61(_archIndex)); }
    /* One color per member model wherever it appears (scorecard bars, chart lines, legend); checked with the dataviz
       palette validator (CVD separation and contrast pass in light and dark). */
    var MEMBER = {
        phys: { name: 'physics model', col: '#6366f1',
                desc: 'A compact regression for the central pressure (FPM): it predicts the pressure drop from the ' +
                      'environment to the center in the square-root form that gradient-wind balance gives, from a few ' +
                      'infrared and environmental predictors. \u201cPhysics\u201d refers to that form \u2014 it is ' +
                      'fitted to data, not a weather simulation.' },
        tree: { name: 'tree model', col: '#f43f5e',
                desc: 'Gradient-boosted decision trees that read the storm\u2019s infrared structure (cloud-top ' +
                      'temperatures, the eye, symmetry), its recent history and its environment (sea-surface ' +
                      'temperature, potential intensity).' },
        img: { name: 'image model', col: '#0ea5e9',
               desc: 'A vision transformer \u2014 a neural network that reads the infrared image itself and ' +
                     'estimates wind and pressure directly.' }
    };
    var _hmT = null;       // the scorecard's "how this number is made" frame; null = the latest
    var _envShear = null;  // latest deep-layer shear, from TILT-RF's payload (fetched by the frame viewer)
    var V61_NEWS_KEY = 'ghost_v61_news_dismissed';
    /* The GHOST page's eyewall radius (2026-10-23): the hybrid Stage-1 RMW -- the image CNN where GHOST is at least 64 kt,
       the Stage-1 model below -- published every live pass to ghost-rmwcnn-rt/ (cnnghost/rmw_hybrid_publish.py). Used for
       the frame-viewer / Summary-card ring, the scorecard row and the chart's RMW line; the tree's own Stage-1 RMW stays
       on the chart as a legend-only reference. atcf -> payload, or null where the producer has none. */
    var _rmwH = {};
    function loadRmwHybrid(atcf) {
        if (atcf in _rmwH) return Promise.resolve(_rmwH[atcf]);
        return fetchJson(OVERLAYS.rmw.prefix + '/' + OVERLAYS.rmw.file + atcf + '.json', true)
            .then(function (p) { _rmwH[atcf] = (p && p.frames && p.frames.length) ? p : null; return _rmwH[atcf]; })
            .catch(function () { _rmwH[atcf] = null; return null; });
    }
    /* the hybrid frame at or before t (within 3 h), or null */
    function rmwHybridAt(atcf, t) {
        var p = _rmwH[atcf], best = null;
        if (!p) return null;
        for (var i = 0; i < p.frames.length; i++) {
            if (p.frames[i].t > t) break;
            if (p.frames[i].rmw_km != null) best = p.frames[i];
        }
        return (best && (new Date(t) - new Date(best.t)) <= 3 * 3.6e6) ? best : null;
    }
    function rmwHybridTxt(h) {
        return Math.round(h.rmw_km) + ' km' + (h.routed === 'cnn'
            ? ' · image CNN' + (h.cnn_p10_km != null && h.cnn_p90_km != null
                ? ' (' + Math.round(h.cnn_p10_km) + '–' + Math.round(h.cnn_p90_km) + ')' : '')
            : ' · Stage-1 model');
    }
    var _showVit = _pref('tcatlas.exp.vit', false);
    /* Hybrid RMW test (2026-10-18): the Stage-1 image CNN where GHOST's wind
       is >= 64 kt, the published size model below (TC-SWARM
       realtime/cnnghost/rmw_hybrid_publish.py). Same contract: off by
       default, one dashed trace on the RMW panel only. */
    var RMWCNN_COL = '#f97316';
    var _showRmwCnn = _pref('tcatlas.exp.rmwcnn', false);
    /* Test overlays' payloads, per source: idx = promise of {atcf: true}
       for the storms the test has run on; s = atcf -> payload, or null. */
    var OVERLAYS = {
        vit: { prefix: 'ghostb-v61-rt', file: 'blend_', idx: null, s: {},
               on: function () { return _showVit; } },
        cnn: { prefix: 'ghostb-cnn-rt', file: 'blend_', idx: null, s: {},
               on: function () { return _showCnn; } },
        rmw: { prefix: 'ghost-rmwcnn-rt', file: 'rmw_', idx: null, s: {},
               on: function () { return _showRmwCnn; } }
    };
    var COMP_STYLE = {
        'D-PRINT':       '#a855f7',
        /* ADT comes from the CIMSS feed (~30 min) and carries MSLP, so it
           overlays the pressure panel too; Dvorak/SATCON remain f-deck-only
           and are wind-only + intermittent. */
        'SATCON':        '#ec4899',
        'ADT':           '#f59e0b',
        'Dvorak (DVTS)': '#14b8a6'
    };
    var _rangeH = 48;          // visible window, hours; 0 = full lifetime
                               // (must match a RANGES entry so a button reads active)
    var RANGES = [{ h: 24, label: '24 h' }, { h: 48, label: '48 h' },
                  { h: 0,  label: 'Full lifetime' }];
    var _showTrack = false;  // center-track mini-map panel
    var _showPlan = _pref('tcatlas.exp.plan', false);  // dashboard: the multi-panel IR plan-view evolution under the chart
    var _showDist = false;   // conditional-distribution panel

    /* Saffir-Simpson palette + classifier — same values as realtime_ir.js /
       global_archive.js so category colors read identically site-wide. */
    var SS_COLORS = { TD: '#60a5fa', TS: '#34d399', C1: '#fbbf24',
                      C2: '#fb923c', C3: '#f87171', C4: '#ef4444',
                      C5: '#dc2626' };
    var SS_BANDS = [
        { k: 'TS', lo: 34,  hi: 64 },  { k: 'C1', lo: 64,  hi: 83 },
        { k: 'C2', lo: 83,  hi: 96 },  { k: 'C3', lo: 96,  hi: 113 },
        { k: 'C4', lo: 113, hi: 137 }, { k: 'C5', lo: 137, hi: 250 }
    ];
    function windToCategory(v) {
        if (v == null || !isFinite(v)) return 'TD';
        if (v < 34) return 'TD';
        if (v < 64) return 'TS';
        if (v < 83) return 'C1';
        if (v < 96) return 'C2';
        if (v < 113) return 'C3';
        if (v < 137) return 'C4';
        return 'C5';
    }
    function categoryShort(cat) {
        return (cat === 'TD' || cat === 'TS') ? cat : 'Cat ' + cat.slice(1);
    }
    /* Badge text color: the light SS hues carry dark ink, the deep reds white. */
    function catInk(cat) {
        return (cat === 'C3' || cat === 'C4' || cat === 'C5')
            ? '#ffffff' : '#0f172a';
    }
    function hexToRgba(hex, a) {
        var n = parseInt(hex.slice(1), 16);
        return 'rgba(' + (n >> 16 & 255) + ',' + (n >> 8 & 255) + ',' +
               (n & 255) + ',' + a + ')';
    }

    /* Standing disclaimer for a storm the active model runs but was not
       validated on. Payload wins over the profile default, so the producer
       can narrow or sharpen the wording per storm without a frontend change;
       an explicit `caveat: ""` suppresses it. */
    function provisionalNote(atcf, j) {
        if (j && typeof j.caveat === 'string') return j.caveat || null;
        var basin = (atcf || '').slice(0, 2).toUpperCase();
        return (M.provisional && M.provisional[basin]) || null;
    }

    /* Plain producer text placed in markup (an attribute or an element):
       escape the characters that would break it. */
    function escAttr(s) {
        return String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;')
            .replace(/>/g, '&gt;').replace(/"/g, '&quot;');
    }

    /* Last frame with a finite value for `key` (frames hold nulls where a
       quantity is missing, e.g. NHC columns past the last analysis). */
    function lastFiniteFrame(fr, key) {
        for (var i = fr.length - 1; i >= 0; i--) {
            var v = fr[i][key];
            if (v !== null && v !== undefined && isFinite(v))
                return { v: v, t: fr[i].t, f: fr[i] };
        }
        return null;
    }
    /* Frames whose center is over land (2026-10-23): v6.1 scores them, and the wind there decays from the last over-water
       estimate, faster the more of the storm's core is over land. lastWaterWind finds that anchor for the explanations. */
    function lastWaterWind(fr, t) {
        for (var i = fr.length - 1; i >= 0; i--) {
            if (fr[i].t >= t || fr[i].inland) continue;
            if (fr[i].vmax_kt != null && isFinite(fr[i].vmax_kt)) return { v: fr[i].vmax_kt, t: fr[i].t };
        }
        return null;
    }
    /* A tile's time label: the clock time, with the date when the value is not from the newest frame's day (an archived
       storm's last wind can be days older than its final analysis), and "over land" on an inland frame. */
    function tileAt(c, fr) {
        var newest = fr.length ? fr[fr.length - 1].t : c.t;
        var old = (new Date(newest) - new Date(c.t)) / 3.6e6 > STALE_H || newest.slice(0, 10) !== c.t.slice(0, 10);
        return 'at ' + (old ? c.t.slice(5, 10).replace('-', '/') + ' ' : '') + c.t.slice(11, 16) + 'Z' +
            (c.f && c.f.inland ? ' \u00b7 center over land' : '');
    }

    /* lastFiniteFrame, judged against the NEWEST published frame. A model
       that stops estimating a quantity (the wind model over land, every
       quantity once the system is no longer a tropical cyclone) leaves its
       last value behind; shown as "latest" it read as current — Isaias
       2026-10-11 showed "101 kt · Cat 3" from 25 h earlier beside an NHC
       analysis of 20 kt. Flags the value stale when it trails the newest
       frame by more than STALE_H, with the reason when the payload says
       one. Archived storms keep their final values (no staleness). */
    var STALE_H = 1.5;
    var NON_TC_NAMES = { EX: 'extratropical', LO: 'a low', DB: 'a disturbance',
                         WV: 'a tropical wave', PT: 'post-tropical' };
    function currentValue(fr, key, atcf) {
        var last = lastFiniteFrame(fr, key);
        var newest = fr.length ? fr[fr.length - 1] : null;
        if (!last || !newest || _archSet[atcf]) return last;
        last.stale = (new Date(newest.t) - new Date(last.t)) / 3.6e6 > STALE_H;
        if (last.stale) {
            last.notTc = !!newest.not_tc;
            last.reason = newest.not_tc
                ? 'not a tropical cyclone' + (NON_TC_NAMES[newest.btk_status]
                    ? ' (' + NON_TC_NAMES[newest.btk_status] + ')' : '')
                : (key === 'pmin_hpa' ? 'no usable IR frame'
                    : (key === 'vmax_kt' ? 'wind' : 'size') + ' model has no ' +
                      'current estimate (it abstains over land and on ' +
                      'unusable IR frames)');
        }
        return last;
    }
    function fmtTime(t) {
        return window.TCTime ? TCTime.utc(t) : t.slice(11, 16) + 'Z';
    }

    /* The storm's peak: the highest wind among frames where it was a tropical cyclone over water with an estimate of
       its own (filled or carried values, inland frames and non-tropical best-track statuses don't count); the earliest
       frame on a tie. */
    function peakFrame(fr) {
        var best = null;
        fr.forEach(function (f) {
            var w = f.vmax_kt;
            if (w === null || w === undefined || !isFinite(w) || f.inland || f.vmax_filled || f.vmax_carried ||
                f.not_tc || NON_TC_NAMES[f.btk_status]) return;
            if (!best || w > best.vmax_kt) best = f;
        });
        return best;
    }

    /* Change over ~24 h: latest finite value minus the finite value nearest
       (now − 24 h). Needs ≥18 h of history so a young storm shows "—" rather
       than a misleading short-baseline delta; returns the true baseline hours
       so the label can stay honest when it isn't exactly 24. */
    function trend24(fr, key) {
        var last = lastFiniteFrame(fr, key);
        if (!last) return null;
        var target = new Date(last.t).getTime() - 24 * 3600e3;
        var best = null, bestD = Infinity;
        for (var i = 0; i < fr.length; i++) {
            var v = fr[i][key];
            if (v === null || v === undefined || !isFinite(v)) continue;
            var d = Math.abs(new Date(fr[i].t).getTime() - target);
            if (d < bestD) { bestD = d; best = fr[i]; }
        }
        if (!best) return null;
        var hrs = (new Date(last.t) - new Date(best.t)) / 3.6e6;
        if (hrs < 18) return null;
        return { d: last.v - best[key], h: hrs };
    }
    function fmtSigned(x, dp) {
        return (x >= 0 ? '+' : '−') + Math.abs(x).toFixed(dp);
    }

    /* ---- conditional predictive distribution (vmax_dist lookup) ----
       Producer ships error percentiles of the storm-held-out OOF chain,
       binned by prediction level. Adding them to the live estimate gives
       calibrated bounds: the IQR band on the chart, the full curve in the
       Distribution panel. */
    function distBin(j, v, key) {
        var d = j[key || 'vmax_dist'];
        if (!d || !d.bin_edges || !d.err_q) return -1;
        for (var i = 0; i < d.bin_edges.length - 1; i++) {
            var hi = (d.bin_edges[i + 1] === null)
                ? Infinity : d.bin_edges[i + 1];
            if (v >= d.bin_edges[i] && v < hi) return i;
        }
        return -1;
    }
    function distErrAt(j, v, pct, key) {
        var i = distBin(j, v, key);
        if (i < 0) return null;
        var q = j[key || 'vmax_dist'].err_q['p' + (pct < 10 ? '0' + pct : pct)];
        return (q && q[i] !== null && q[i] !== undefined) ? q[i] : null;
    }
    /* Physical pressure bound (TC-SWARM doc §58, 2026-10-20): a storm's
       central pressure must sit below its environment, so the producer
       publishes every pressure at or below the frame's Penv - 1 hPa (1015
       where Penv is missing). Pressure bands drawn here stop at the same
       bound. */
    function pBound(f) {
        var pe = f && f.penv_hpa;
        return (pe != null && isFinite(pe)) ? pe - 1 : 1015;
    }

    function distBounds(j, plo, phi, key, field) {
        var fr = j.frames || [];
        key = key || 'vmax_dist'; field = field || 'vmax_kt';
        if (!j[key] || !j[key].err_q) return null;
        var pres = key === 'pmin_dist';
        var lo = [], hi = [], any = false;
        fr.forEach(function (f) {
            var v = f[field];
            var a = (v == null) ? null : distErrAt(j, v, plo, key);
            var b = (v == null) ? null : distErrAt(j, v, phi, key);
            if (a === null || b === null) { lo.push(null); hi.push(null); return; }
            var cap = pres ? pBound(f) : Infinity;
            lo.push(Math.min(v + a, cap)); hi.push(Math.min(v + b, cap)); any = true;
        });
        return any ? { lo: lo, hi: hi } : null;
    }

    /* GA4 is already configured on the page (G-EFM8GFFKLK); mirror the
       guarded helper used by realtime_seasonal.js so a blocked/absent gtag
       can never throw into the render path. */
    function track(name, params) {
        try {
            if (typeof gtag === 'function') gtag('event', name, params || {});
        } catch (e) {}
    }

    function ensurePlotly() {
        if (typeof Plotly !== 'undefined') return Promise.resolve(true);
        if (_plotlyReq) return _plotlyReq;
        _plotlyReq = new Promise(function (resolve) {
            var s = document.createElement('script');
            s.src = 'https://cdn.plot.ly/plotly-2.27.0.min.js';
            s.onload = function () { resolve(true); };
            s.onerror = function () { _plotlyReq = null; resolve(false); };
            document.head.appendChild(s);
        });
        return _plotlyReq;
    }

    /* Fetch a published GHOST object by bucket-relative path (e.g.
       'ghost-rt/index.json'), preferring the CDN and falling back to GCS if
       the mirror is missing or the edge errors.

       Caching: the per-storm series payloads are 200-290 KB EACH and the tab
       fetches one for every live storm on open, so they are left on normal
       browser caching and the origin's max-age=300 does its job -- a 5-minute
       window against a 30-minute publish cadence. Only the tiny index.json
       (102 B) is fetched no-store, so the storm list and the `generated`
       stamp (which cache-busts the plan PNGs) are always current. */
    /* CDN first, GCS as the mirror. The .json objects are cf DYNAMIC (every read goes to R2), and R2 reads can stall
       2-15 s or 500 after ~25 s (10-23: a storm's dashboard sat on the plan-view fallback for that long). So GCS is not
       only the after-failure fallback: if the CDN has not answered in FETCH_HEDGE_MS the same file is asked of GCS and
       whichever lands first wins. Both copies are written by the same upload with the same max-age=300. Concurrent
       asks for one path share a request (the chip pass and the open storm both want its series at load). */
    var FETCH_HEDGE_MS = 4000;
    var _inflight = {};
    function fetchJson(path, noStore) {
        var key = (noStore ? 'ns:' : '') + path;
        if (_inflight[key]) return _inflight[key];
        var opts = noStore ? { cache: 'no-store' } : undefined;
        function get(base) {
            return fetch(base + path, opts).then(function (r) {
                if (!r.ok) throw new Error('HTTP ' + r.status);
                return r.json();
            });
        }
        var p = new Promise(function (resolve, reject) {
            var left = 2, gcs = false;
            function fail(e) { if (--left === 0) reject(e); }
            function viaGcs() {
                if (gcs) return;
                gcs = true;
                get(GCS_BASE).then(resolve, fail);
            }
            var timer = setTimeout(viaGcs, FETCH_HEDGE_MS);
            get(CDN_BASE).then(function (j) { clearTimeout(timer); resolve(j); },
                               function (e) { clearTimeout(timer); fail(e); viaGcs(); });
        });
        function done() { delete _inflight[key]; }
        p.then(done, done);
        return (_inflight[key] = p);
    }

    /* Verification numbers are quoted from the manuscript (Fischer, in preparation).
       Held-out means the season's storms were withheld from training in every
       basin. Do NOT edit these by hand without checking the source.
       EXCEPTION: the "error by storm strength" table is NOT from the paper —
       it is computed with the manuscript's evaluation code on the same
       held-out 2025 frames (TC-SWARM realtime/rmse_by_intensity_2025.py,
       run 2026-07-26) and is labeled as such in the UI. */
    var GHOST_VERIF_HTML =
        '<div class="exp-verif-h">Preliminary verification' +
        '<span class="exp-verif-src">from the manuscript in preparation. ' +
        '&ldquo;Held out&rdquo; = the season\'s storms were withheld from ' +
        'training. Per-storm-mean unless noted.</span></div>' +

        '<div class="exp-verif-t"><table><caption>Intensity &mdash; 2025 ' +
        'Atlantic held out (13 storms, 1425 hourly frames)</caption><thead>' +
        '<tr><th>Method</th><th>Vmax RMSE</th><th>Bias</th></tr></thead><tbody>' +
        '<tr class="me"><td>GHOST</td><td>6.8 kt</td><td>+1.4 kt</td></tr>' +
        '<tr><td>D-PRINT (deep learning)</td><td>7.1 kt</td><td>&minus;3.1 kt</td></tr>' +
        '<tr><td>AiDT</td><td>7.9 kt</td><td>&minus;1.7 kt</td></tr>' +
        '<tr><td>Dvorak (DVTS)</td><td>8.4 kt</td><td>&minus;4.5 kt</td></tr>' +
        '<tr><td>ADT</td><td>9.8 kt</td><td>&minus;3.2 kt</td></tr>' +
        '</tbody></table></div>' +

        '<p class="exp-verif-note">GHOST\'s 6.8 kt carries a 95% confidence ' +
        'interval of [5.8, 8.0] kt, which contains D-PRINT\'s 7.1 kt &mdash; ' +
        'the two are <strong>statistically on par</strong>, not separated by a ' +
        'single season. GHOST\'s bias interval [&minus;0.5, +3.3] kt includes ' +
        'zero. The high-bias sits in the weak regime (about +9 kt at tropical ' +
        'depression intensity) and vanishes at major-hurricane intensity ' +
        '(&minus;0.3 kt for Vmax &ge; 96 kt), where the comparators run ' +
        'systematically low.</p>' +

        '<div class="exp-verif-t"><table><caption>Error by storm strength ' +
        '&mdash; same held-out 2025 frames, computed with the ' +
        'manuscript\'s evaluation code (supplementary; not a table from ' +
        'the paper)</caption><thead>' +
        '<tr><th>NHC best-track intensity</th><th>Frames</th><th>Bias</th>' +
        '<th>RMSE</th><th>RMSE vs typical wind</th></tr></thead><tbody>' +
        '<tr><td>Depression (&lt;34 kt)</td><td>56</td><td>+5.5 kt</td>' +
        '<td>6.0 kt</td><td>~22%</td></tr>' +
        '<tr><td>Tropical storm (34&ndash;63 kt)</td><td>825</td>' +
        '<td>+1.2 kt</td><td>6.2 kt</td><td>~13%</td></tr>' +
        '<tr><td>Category 1</td><td>171</td><td>&minus;3.5 kt</td>' +
        '<td>8.8 kt</td><td>~12%</td></tr>' +
        '<tr><td>Category 2</td><td>112</td><td>&minus;2.3 kt</td>' +
        '<td>8.5 kt</td><td>~10%</td></tr>' +
        '<tr><td>Category 3</td><td>73</td><td>+2.2 kt</td>' +
        '<td>11.4 kt</td><td>~11%</td></tr>' +
        '<tr><td>Category 4&ndash;5 (&ge;113 kt)</td><td>188</td>' +
        '<td>+2.7 kt</td><td>10.2 kt</td><td>~8%</td></tr>' +
        '</tbody></table></div>' +

        '<p class="exp-verif-note">How to read this: the <em>absolute</em> ' +
        'error grows with intensity, but the <em>relative</em> error ' +
        'shrinks &mdash; roughly 13% of the wind at tropical-storm strength ' +
        'versus 8&ndash;9% at Category 4&ndash;5. Two caveats: at major ' +
        'intensity the NHC best track itself carries roughly 10 kt of ' +
        'uncertainty, so part of the high-end &ldquo;error&rdquo; is ' +
        'disagreement with an uncertain reference rather than model error; ' +
        'and these rows pool all 1425 frames, which weights long-lived ' +
        'storms more than the headline 6.8 kt per-storm mean does (the ' +
        'same frames pooled give 7.7 kt overall &mdash; both are correct, ' +
        'they aggregate differently).</p>' +

        '<div class="exp-verif-t"><table><caption>Size (radius of maximum wind) ' +
        '&mdash; mean absolute error vs airborne radar, on the cases where every ' +
        'method is defined. GHOST column = the deployed model configuration (the ' +
        'one running on this page).</caption><thead>' +
        '<tr><th>Method</th><th>2024 held out<br>(n=146)</th>' +
        '<th>2025 held out<br>(n=76)</th></tr></thead><tbody>' +
        '<tr class="me"><td>GHOST <em>(no outer-wind input)</em></td>' +
        '<td>18.6 km</td><td>18.7 km</td></tr>' +
        '<tr><td>CK22 <em>(needs observed R34)</em></td><td>19.7 km</td><td>17.9 km</td></tr>' +
        '<tr><td>WB06 <em>(Vmax + latitude formula)</em></td><td>30.3 km</td><td>20.4 km</td></tr>' +
        '<tr><td>KZ07 <em>(Vmax + latitude formula)</em></td><td>33.2 km</td><td>34.2 km</td></tr>' +
        '</tbody></table></div>' +

        '<p class="exp-verif-note">GHOST and CK22 are <strong>statistically ' +
        'tied</strong> in both years: only 5&ndash;7 storms carry each ' +
        'season\'s comparison, and storm-clustered confidence intervals on ' +
        'the difference include zero both times &mdash; the year-to-year flip ' +
        'is sampling, not skill. The distinction is the inputs: CK22 must be ' +
        'handed the storm\'s observed outer wind radius (R34, itself a ' +
        'recon/scatterometer product); GHOST infers core size from the cloud ' +
        'field alone. On major hurricanes &mdash; where core size is best ' +
        'defined and matters most &mdash; GHOST\'s size error falls to ' +
        'about <strong>6 km</strong>. A radius error costs less than it ' +
        'appears: over matched radar cases the resulting tangential-wind ' +
        'error has a median of 2.3 kt, roughly 9% of the peak wind.</p>' +

        '<div class="exp-verif-t"><table><caption>Independent cross-check &mdash; ' +
        'correlation with tail Doppler radar wind (83 coincident frames)</caption>' +
        '<thead><tr><th>Method</th><th>r vs radar</th></tr></thead><tbody>' +
        '<tr class="me"><td>GHOST</td><td>0.92</td></tr>' +
        '<tr><td>D-PRINT</td><td>0.92</td></tr>' +
        '<tr><td>AiDT</td><td>0.89</td></tr>' +
        '<tr><td>ADT</td><td>0.85</td></tr>' +
        '<tr><td><em>Best track (upper bound)</em></td><td><em>0.97</em></td></tr>' +
        '</tbody></table></div>' +

        '<p class="exp-verif-note">Radar is independent of both the satellite ' +
        'imagery and the best-track process, so this addresses the concern that ' +
        'a technique trained against the best track might only be echoing the ' +
        'satellite estimates that shaped its labels. Other results: minimum ' +
        'pressure 6.4 hPa RMSE vs 8.1 for D-PRINT (2025); East Pacific 8.3 vs ' +
        '8.5 kt pooled over three held-out seasons (49 storms); pooled ' +
        'storm-grouped cross-validation over all development seasons gives ' +
        '10.1 kt and 8.2 hPa.</p>';

    /* FPM v1.0 verification. Quoted verbatim from the frozen boards
       (TC-SWARM experiments/stage0_intensity/docs_FPM_V1_0_MANIFEST.md and
       docs_FPM_V1_0_EP_MANIFEST.md, cut 2026-08-15). Do NOT edit by hand —
       regenerate from fpm_v1_freeze.py / fpm_v1_ep_extend.py.

       Two things are stated here that it would be easy to quietly omit, and
       both are load-bearing:
       (1) the page runs the FROZEN fit while the headline number is the
           leave-one-year-out one — the honest held-out figure is the LOYO
           column, and the gap between them is the in-sample optimism;
       (2) EP has no LOYO equivalent at all, so its numbers inherit a weaker
           protocol. Presenting the two basins as if they were scored the
           same way would be the single most misleading thing this table
           could do. */
    var FPM_VERIF_HTML =
        '<div class="exp-verif-h">FPM verification' +
        '<span class="exp-verif-src">from the frozen real-time boards ' +
        '(cut 2026-08-15). Pooled over frames, not per-storm means &mdash; ' +
        'these are not comparable to the GHOST page&rsquo;s per-storm ' +
        'numbers.</span></div>' +

        '<div class="exp-verif-t"><table><caption>Minimum pressure &mdash; ' +
        'Atlantic, 1998&ndash;2025 (27,215 frames / 451 storms)</caption>' +
        '<thead><tr><th>Channel</th><th>Protocol</th><th>RMSE</th>' +
        '<th>Bias</th></tr></thead><tbody>' +
        '<tr class="me"><td>FPM <em>(running on this page)</em></td>' +
        '<td>frozen fit</td><td>7.16 hPa</td><td>&minus;1.34 hPa</td></tr>' +
        '<tr><td>FPM</td><td>leave-one-year-out</td><td>7.32 hPa</td>' +
        '<td>&minus;1.40 hPa</td></tr>' +
        '<tr><td>FPM without the weak-end gate</td><td>frozen fit</td>' +
        '<td>16.92 hPa</td><td>&minus;11.89 hPa</td></tr>' +
        '</tbody></table></div>' +

        '<p class="exp-verif-note">The middle row is the honest one. This ' +
        'page necessarily runs the <em>frozen</em> fit &mdash; a ' +
        'leave-one-year-out model is a scoring protocol, not something that ' +
        'can be run forward on a storm happening now &mdash; so read 7.32 ' +
        'hPa as the expected out-of-sample error and the 0.16 hPa gap as ' +
        'the in-sample optimism. The third row shows how much of the ' +
        'skill is the weak-end gate: without it the model runs nearly 12 ' +
        'hPa too deep on average, because the pressure-deficit formulation ' +
        'it is built on has little to say about a system that barely has a ' +
        'vortex.</p>' +

        '<div class="exp-verif-t"><table><caption>Error by best-track ' +
        'pressure &mdash; Atlantic, held-out (leave-one-year-out) channel. ' +
        '&ldquo;Aircraft-anchored&rdquo; = within &plusmn;3 h of a ' +
        'reconnaissance fix carrying a <em>measured</em> ' +
        'pressure</caption><thead>' +
        '<tr><th>Best-track pressure</th><th>Frames</th><th>RMSE</th>' +
        '<th>Bias</th><th>Anchored<br>frames</th><th>Anchored<br>RMSE</th>' +
        '</tr></thead><tbody>' +
        '<tr><td>&gt;1005 hPa</td><td>7,937</td><td>5.26</td>' +
        '<td>&minus;3.48</td><td>710</td><td>4.07</td></tr>' +
        '<tr><td>990&ndash;1005</td><td>10,552</td><td>6.73</td>' +
        '<td>&minus;1.60</td><td>2,358</td><td>4.69</td></tr>' +
        '<tr><td>970&ndash;990</td><td>5,053</td><td>8.86</td>' +
        '<td>&minus;0.16</td><td>1,297</td><td>7.43</td></tr>' +
        '<tr><td>950&ndash;970</td><td>2,360</td><td>9.94</td>' +
        '<td>+1.87</td><td>955</td><td>10.32</td></tr>' +
        '<tr><td>940&ndash;950</td><td>663</td><td>9.94</td>' +
        '<td>+1.92</td><td>420</td><td>10.32</td></tr>' +
        '<tr><td>920&ndash;940</td><td>512</td><td>9.36</td>' +
        '<td>+1.27</td><td>377</td><td>8.85</td></tr>' +
        '<tr><td>&le;920</td><td>138</td><td>11.63</td><td>+6.84</td>' +
        '<td>118</td><td>11.70</td></tr>' +
        '</tbody></table></div>' +

        '<p class="exp-verif-note">The deep tail is where this model is ' +
        'both most interesting and least certain. Below 920 hPa it reads ' +
        'about 7 hPa too shallow &mdash; on 138 frames from a handful of ' +
        'storms, so treat the number as an indication rather than a rate. ' +
        'Note that the anchored column does not improve there: at extreme ' +
        'intensity the disagreement is with an actual barometer, not with ' +
        'best-track convention.</p>' +

        '<div class="exp-verif-t"><table><caption>East / Central Pacific ' +
        '&mdash; 2000&ndash;2025 (6,840 frames / 82 storms)</caption>' +
        '<thead><tr><th>Channel</th><th>Protocol</th><th>RMSE</th>' +
        '<th>Bias</th></tr></thead><tbody>' +
        '<tr class="me"><td>FPM <em>(running on this page)</em></td>' +
        '<td>frozen fit</td><td>10.93 hPa</td><td>&minus;2.59 hPa</td></tr>' +
        '<tr><td><em>&mdash; aircraft-anchored frames only (n=335)</em></td>' +
        '<td><em>frozen fit</em></td><td><em>7.50 hPa</em></td>' +
        '<td><em>&minus;1.53 hPa</em></td></tr>' +
        '<tr><td>Ridge, ungated</td><td>leave-one-storm-out</td>' +
        '<td>14.58 hPa</td><td>&minus;8.88 hPa</td></tr>' +
        '</tbody></table></div>' +

        '<p class="exp-verif-note">The East Pacific is weaker evidence than ' +
        'the Atlantic and should be read that way. There is no ' +
        'leave-one-year-out board for this basin &mdash; the only held-out ' +
        'channel is an <em>ungated</em> leave-one-storm-out ridge, which is ' +
        'not the model this page runs, so the two rows above are not a ' +
        'like-for-like pair. Aircraft verification is also genuinely ' +
        'sparse: 4.9% of East Pacific frames are anchored to a measured ' +
        'pressure versus 22.9% in the Atlantic, and below 920 hPa the ' +
        'entire basin record holds <strong>eight</strong> barometer-anchored ' +
        'frames. Nothing about the East Pacific deep end can be established ' +
        'from this sample, and nothing here claims it.</p>' +

        '<p class="exp-verif-note"><strong>Why there is no wind here.</strong> ' +
        'FPM models pressure only. A wind trace can be derived from it ' +
        'through a fitted pressure&ndash;wind relationship, and that is ' +
        'what the Global Archive&rsquo;s reanalysis publishes &mdash; but ' +
        'the real-time form of it over-reads weak storms outside the ' +
        'Atlantic badly enough to be misleading. On the 2026 East ' +
        'Pacific season it peaked 20&ndash;29 kt above best track on ' +
        'every storm, because the weak-end blend closes at a much lower ' +
        'wind in that basin and hands the storm to a reader fitted on ' +
        'Category 4&ndash;5 hurricanes. The Atlantic wind was fine. ' +
        'Rather than publish a quantity that is right in one basin and ' +
        'wrong in another, it is withheld until the blend is repaired. ' +
        'None of this affects the pressure numbers above.</p>';

    /* Per-profile page copy. Kept beside the verification blocks rather than
       inline in renderShell so the two models' claims sit next to each other
       and stay easy to audit against their manifests. */
    var GHOST_LEDE =
        '<div class="exp-lede">The <strong>GHOST tree member</strong> on its ' +
        'own: the boosted-tree stack that provides <strong>independent, ' +
        'real-time estimates of tropical cyclone intensity (maximum ' +
        'sustained wind and minimum central pressure) and radius of ' +
        'maximum wind</strong> — derived from geostationary infrared ' +
        'imagery and the large-scale environment alone, with no aircraft ' +
        'reconnaissance required. Its wind is GHOST&rsquo;s wind; its ' +
        'pressure is one of the two members averaged on the ' +
        '<a href="#experimental">Experimental tab</a>.</div>';
    var DATA_CREDIT =
        ' <span class="exp-data-credit">Trained on NASA GES DISC MergIR ' +
        '(<a href="https://doi.org/10.5067/P4HZB9N27EKU" target="_blank" rel="noopener">doi:10.5067/P4HZB9N27EKU</a>) ' +
        'and NOAA NCEI GridSat-B1 (<a href="https://doi.org/10.7289/V59P2ZKR" target="_blank" rel="noopener">doi:10.7289/V59P2ZKR</a>) ' +
        'infrared imagery with IBTrACS best tracks; runs on live GOES and Himawari imagery, and on Meteosat-9 imagery ' +
        'for the North Indian Ocean (&copy; <a href="https://www.eumetsat.int/" target="_blank" rel="noopener">EUMETSAT</a>, ' +
        'via the <a href="https://data.eumetsat.int/" target="_blank" rel="noopener">EUMETSAT Data Store</a>). ' +
        '<a href="about.html#data-credits">Data credits</a>.</span>';
    var GHOST_CITE =
        '<div class="exp-cite"><strong>Unlisted member page &mdash; ' +
        'manuscript in preparation.</strong> ' +
        'GHOST (Geostationary-based Hurricane Objective Strength ' +
        'Technique) is a research method described in a manuscript ' +
        'in preparation; this page is ' +
        'provided for scientific transparency and is <strong>not an ' +
        'official forecast or analysis</strong>. Please contact the ' +
        'author — Dr. Michael Fischer ' +
        '(<a href="mailto:mike.fischer@miami.edu">mike.fischer@miami.edu' +
        '</a>) — before citing or redistributing these estimates.' + DATA_CREDIT + '</div>';

    var FPM_LEDE =
        '<div class="exp-lede">FPM estimates <strong>minimum central ' +
        'pressure in real time from geostationary infrared imagery ' +
        'alone</strong>, with no aircraft reconnaissance required. It is a ' +
        '<strong>different architecture</strong> from GHOST, not a retune ' +
        'of it: where GHOST is a boosted-tree stack over a large learned ' +
        'feature set, FPM is a small ridge regression on physically chosen ' +
        'predictors &mdash; eye warmth and size, eyewall structure, the ' +
        'radial shape of the core, and how far the cold canopy extends ' +
        '&mdash; fitted against the environmental pressure deficit rather ' +
        'than against pressure directly, because the deficit is what the ' +
        'vortex actually sets.</div>';
    var FPM_CITE =
        '<div class="exp-cite"><strong>Unlisted research page.</strong> ' +
        'FPM is a research method under active development (the ' +
        'manuscript in preparation describes a later refinement of it), ' +
        'shown here on its own for comparison. It is ' +
        '<strong>not an official forecast or analysis</strong>; on the ' +
        '<a href="#experimental">Experimental tab</a> its pressure is one ' +
        'of the two members GHOST averages. Please contact the author ' +
        '— Dr. Michael Fischer ' +
        '(<a href="mailto:mike.fischer@miami.edu">mike.fischer@miami.edu' +
        '</a>) — before citing or redistributing these estimates.' + DATA_CREDIT + '</div>';

    /* Shared tail for both profiles: how the best-track reference behaves and
       why plan-view centers can lag. True of the frames themselves, which
       both producers share. */
    var TRACK_CAVEAT =
        'The best-track reference (NHC, or JTWC for West Pacific / Indian ' +
        'Ocean storms) is linearly interpolated between 6-hourly analyses ' +
        '(dots mark the real ones) and STOPS at the latest analysis &mdash; ' +
        'the model continues past it, so the most recent stretch has no ' +
        'reference to compare against yet. Until an eye is trackable the ' +
        'storm center comes from that interpolated track, and past the latest ' +
        'analysis from CIMSS\u2019s forecast interpolation or ARCHER fixes (or, ' +
        'failing those, the storm\u2019s motion), so centers can lag a reforming ' +
        'or fast-moving storm — the infrared viewer\u2019s time label names each ' +
        'frame\u2019s center source.';

    var GHOST_NOTE =
        '<div class="exp-note">Guidance, not official analysis. ' +
        'Weak systems (TD / weak TS) have a known high-bias. Near ' +
        'Category-5 strength the estimates saturate (ceiling ' +
        '&asymp;150&ndash;160 kt): a flat, maxed-out trace means ' +
        '&ldquo;at or above the ceiling&rdquo;, and the strongest ' +
        'storms are typically under-read. The operational model ' +
        '(updated 2026-07-28) trains on 2000&ndash;2025 and ' +
        'adds ocean predictors &mdash; sea-surface temperature, ocean ' +
        'heat content and their recent changes, from operational SHIPS ' +
        'for NHC basins and a satellite ocean-heat-content analysis for ' +
        'JTWC basins &mdash; plus an intensity-trend state; this ' +
        'reduced, but did not eliminate, the tendency to read high ' +
        'while storms weaken over open water. Since 2026-08-05 a ' +
        'composition layer refines the high end: ' +
        'once a trackable eye persists and the storm reads &ge;90 kt, ' +
        'specialist estimators tuned on major hurricanes take over ' +
        'Vmax/Pmin, with per-frame quality control that masks ' +
        'land-contaminated or corrupt scenes before smoothing. The ' +
        'Verification tables describe the manuscript&rsquo;s held-out ' +
        'configuration. ' + TRACK_CAVEAT + '</div>';

    var FPM_NOTE =
        '<div class="exp-note">Guidance, not official analysis. ' +
        '<strong>This page shows pressure only.</strong> FPM models '  +
        'minimum central pressure; it does not model wind or size. A '  +
        'maximum-wind trace derived from the pressure was withheld in '  +
        'August 2026 because it over-reads weak storms outside the '  +
        'Atlantic &mdash; the weak-end blend hands those storms to a '  +
        'reader fitted on major hurricanes, which read a 40-kt tropical '  +
        'storm near 70 kt. The pressure channel is unaffected by that '  +
        'and is the product here. There is likewise no size (RMW) '  +
        'panel: GHOST&rsquo;s RMW comes from a separate stage that is '  +
        'not part of this model. ' +
        '<strong>Basins:</strong> FPM&rsquo;s frozen boards cover the ' +
        'Atlantic and East / Central Pacific. West Pacific storms are shown ' +
        'as well, but they are <strong>provisional</strong>: no held-out ' +
        'board exists for that basin, there is no aircraft-anchored ' +
        'verification in it at all, and its training frames are mid-rebuild ' +
        'after an imagery quality-control change. Every West Pacific storm ' +
        'carries that disclaimer on its own page. ' +
        '<strong>Known behavior:</strong> below about 920 hPa the model ' +
        'reads roughly 7 hPa too shallow, and a weak-end gate carries much ' +
        'of the skill below tropical-storm strength &mdash; see ' +
        'Verification. ' +
        '<strong>Not fully independent of GHOST at the weak end:</strong> ' +
        'that gate is keyed on GHOST&rsquo;s wind estimate, blending the ' +
        'weak-end reader in below roughly 90 kt and switching it off above. ' +
        'The pressure model itself is entirely separate, but the published ' +
        'value for a weak system is a blend whose weight GHOST sets, so the ' +
        'two pages are not independent estimates there. Where GHOST has no ' +
        'wind for a frame the gate falls back to keying on FPM&rsquo;s own ' +
        'pressure. ' +
        /* The Global Archive's reanalysis tab publishes its own
           "GHOST-FPM Vmax" from the same pressure model but the full offline
           wind recipe. The two disagree at the top, and a reader comparing
           the same storm across the two pages has to be told why. Decision
           recorded in TC-SWARM realtime/FPM_WIND_CONSISTENCY.md. */
        '<strong>Against the archived reanalysis:</strong> the Global ' +
        'Archive&rsquo;s GHOST Reanalysis tab shows a &ldquo;GHOST-FPM ' +
        'V<sub>max</sub>&rdquo; for past storms. It comes from the same ' +
        'pressure model but a fuller wind recipe &mdash; one that uses ' +
        'best-track wind radii for size and a leave-one-storm-out correction ' +
        'at the strongest end. Neither can be computed while a storm is ' +
        'happening, so the wind on this page reads a few knots lower above ' +
        'about 110 kt. The pressure is the same model on both. ' +
        TRACK_CAVEAT + '</div>';

    PROFILES.ghost.verif = GHOST_VERIF_HTML;
    PROFILES.ghost.lede = GHOST_LEDE;
    PROFILES.ghost.cite = GHOST_CITE;
    PROFILES.ghost.note = GHOST_NOTE;
    var BLEND_LEDE =
        '<div class="exp-lede"><strong>GHOST</strong>, as described in the ' +
        'manuscript in preparation: minimum central pressure is the <strong>equal mean of two ' +
        'independent estimators</strong> read from the same geostationary ' +
        'infrared frames &mdash; a small first-principles ridge on the ' +
        'environmental pressure deficit (FPM) and the boosted-tree stack with ' +
        'its inner-core tier (the GHOST tree member) &mdash; and maximum wind is ' +
        'the tree&rsquo;s direct wind head with its high-end corrections. ' +
        'Held out by season over the Atlantic and East / Central Pacific ' +
        'archive, the mean is better than either member on aircraft-verified ' +
        'frames (7.0 vs 7.4 / 8.0 hPa RMSE) and over all frames (7.1 vs 7.8 / ' +
        '8.5); where the tree abstains its last value is carried for six ' +
        'hours and the frame is flagged.</div>';
    var BLEND_CITE =
        '<div class="exp-cite"><strong>Provisional real-time approximation ' +
        'of a method whose manuscript is in preparation.</strong> The FPM member running here ' +
        'is the frozen real-time version of that model; the manuscript&rsquo;s ' +
        'latest refinements to it (an East/Central Pacific specialist and a ' +
        'land-decay floor) are not yet in the real-time chain. ' +
        'The physics-based member can be viewed on its own (' +
        '<a href="#experimental_fpm">#experimental_fpm</a>). GHOST ' +
        '(Geostationary-based Hurricane Objective Strength Technique) is ' +
        'described in a manuscript in preparation; this page is provided for ' +
        'scientific transparency and is <strong>not an official forecast or ' +
        'analysis</strong>. Please contact the author &mdash; Dr. Michael ' +
        'Fischer (<a href="mailto:mike.fischer@miami.edu">mike.fischer@miami.edu' +
        '</a>) &mdash; before citing or redistributing these estimates.' + DATA_CREDIT + '</div>';
    var BLEND_NOTE =
        '<div class="exp-note">Guidance, not official analysis. Pressure = ' +
        'mean of the two members (both shown in the tooltip); wind = the ' +
        'tree member only. Frames with <code>members = 1</code> carry the ' +
        'tree&rsquo;s last accepted value across a QC abstention. Known ' +
        'limits carried from the paper: compact late-season storms and freshly ' +
        'formed eyes are over-read by both members; rapid weakening under a ' +
        'persistent cold canopy is seen late.</div>';
    /* The pre-v6.1 Verification panel: shown only when the data lack compose "v61" (a rollback to v5.1).
       The v6.1 panel is V61_TEXT.verif, which carries V61_VERIF_HTML (verif_site_table_v3.py) below. */
    /* GENERATED by TC-SWARM realtime/verif_site_table_v2.py (2026-10-04) -- the deployed
       system replayed held-out (leave-one-year-out Stage-0 folds) on the AL/EP/CP board,
       comparators matched to the same frames, paired storm-clustered bootstrap. Regenerate
       from the script; do not hand-edit numbers here. */
    var BLEND_VERIF_HTML =
        '<div class="exp-verif-h">GHOST verification' +
        '<span class="exp-verif-src">the system as it runs now, held out by season (each year scored by a model ' +
        'trained without it) over the Atlantic and East / Central Pacific archive, 2000&ndash;2025: 28,988 frames / 506 storms. ' +
        '&ldquo;Aircraft-verified&rdquo; = an aircraft fix within 3 hours anchors the best track ' +
        '(5,740 frames / 306 storms; 24% of Atlantic frames, 5% of East / Central Pacific frames). ' +
        'Pooled over frames; RMSE / bias (estimate minus best track).</span></div>' +
        '<div class="exp-verif-t"><table><caption>Minimum pressure &mdash; RMSE / bias (hPa)</caption>' +
        '<tr><th>cut</th><th>frames / storms</th><th>GHOST</th><th>physics-based member</th><th>tree member</th></tr>' +
        '<tr class="me"><td>aircraft-verified, all basins</td><td>5,740 / 306</td><td><strong>7.0 / +0.2</strong></td><td>7.3 / +0.8</td><td>8.4 / −0.6</td></tr>' +
        '<tr><td>&nbsp;&nbsp;&mdash; Atlantic</td><td>5,431 / 272</td><td><strong>7.0 / +0.4</strong></td><td>7.2 / +0.9</td><td>8.3 / −0.3</td></tr>' +
        '<tr><td>&nbsp;&nbsp;&mdash; East / Central Pacific</td><td>309 / 34</td><td><strong>7.4 / −2.3</strong></td><td>8.0 / −1.0</td><td>9.7 / −3.7</td></tr>' +
        '<tr><td>aircraft-verified, &le;940 hPa</td><td>465 / 48</td><td><strong>9.7 / +1.1</strong></td><td>10.5 / +2.3</td><td>11.5 / −0.1</td></tr>' +
        '<tr><td>aircraft-verified, &le;920 hPa</td><td>118 / 15</td><td><strong>11.5 / +7.2</strong></td><td>13.1 / +8.3</td><td>12.0 / +6.4</td></tr>' +
        '<tr><td>all frames</td><td>28,900 / 506</td><td><strong>6.8 / −1.2</strong></td><td>7.6 / −1.0</td><td>8.1 / −1.5</td></tr>' +
        '</table></div>' +
        '<div class="exp-verif-t"><table><caption>Maximum wind &mdash; RMSE / bias (kt)</caption>' +
        '<tr><th>cut</th><th>frames / storms</th><th>GHOST</th></tr>' +
        '<tr class="me"><td>aircraft-verified, all basins</td><td>4,472 / 298</td><td><strong>9.8 / +0.8</strong></td></tr>' +
        '<tr><td>&nbsp;&nbsp;&mdash; Atlantic</td><td>4,165 / 264</td><td><strong>9.8 / +0.7</strong></td></tr>' +
        '<tr><td>&nbsp;&nbsp;&mdash; East / Central Pacific</td><td>307 / 34</td><td><strong>10.5 / +2.8</strong></td></tr>' +
        '<tr><td>aircraft-verified, major hurricanes (&ge;96 kt)</td><td>1,083 / 95</td><td><strong>11.2 / +1.5</strong></td></tr>' +
        '<tr><td>aircraft-verified, Category 5 (&ge;137 kt)</td><td>145 / 21</td><td><strong>9.1 / −2.7</strong></td></tr>' +
        '<tr><td>aircraft-verified, intensifying (&ge;10 kt in 12 h)</td><td>1,457 / 216</td><td><strong>10.7 / −1.9</strong></td></tr>' +
        '<tr><td>all frames</td><td>24,134 / 502</td><td><strong>9.8 / +3.5</strong></td></tr>' +
        '</table></div>' +
        '<div class="exp-verif-t"><table><caption>Head-to-head on the same frames &mdash; RMSE / bias; ' +
        'difference = GHOST minus the other method, 95% interval</caption>' +
        '<tr><th>cut</th><th>frames / storms</th><th>GHOST</th><th>other</th><th>difference</th></tr>' +
        '<tr><td colspan="5" style="text-align:left;padding-top:10px;"><strong>vs D-PRINT</strong> &middot; 2023&ndash;2025</td></tr>' +
        '<tr><td>&nbsp;&nbsp;wind, aircraft-verified</td><td>593 / 36</td><td><strong>9.5 / +0.2</strong></td><td>10.3 / −5.6</td><td>−0.8 [−2.3, +0.9] &middot; statistical tie</td></tr>' +
        '<tr><td>&nbsp;&nbsp;wind, aircraft-verified majors (&ge;96 kt)</td><td>161 / 17</td><td><strong>12.8 / +2.3</strong></td><td>13.0 / −6.5</td><td>−0.2 [−3.1, +3.7] &middot; statistical tie</td></tr>' +
        '<tr><td>&nbsp;&nbsp;wind, all frames</td><td>2,299 / 62</td><td><strong>8.6 / +1.7</strong></td><td>8.7 / −4.0</td><td>−0.2 [−1.1, +0.7] &middot; statistical tie</td></tr>' +
        '<tr><td>&nbsp;&nbsp;pressure, aircraft-verified</td><td>659 / 34</td><td><strong>8.0 / +0.8</strong></td><td>10.1 / +6.1</td><td>−2.1 [−4.4, +0.4] &middot; statistical tie</td></tr>' +
        '<tr><td>&nbsp;&nbsp;pressure, all frames</td><td>2,341 / 57</td><td><strong>6.3 / −0.2</strong></td><td>7.4 / +3.8</td><td>−1.1 [−2.2, +0.1] &middot; statistical tie</td></tr>' +
        '<tr><td colspan="5" style="text-align:left;padding-top:10px;"><strong>vs ADT</strong> &middot; 2002&ndash;2025</td></tr>' +
        '<tr><td>&nbsp;&nbsp;wind, aircraft-verified</td><td>1,856 / 161</td><td><strong>10.1 / +0.4</strong></td><td>14.1 / −4.5</td><td>−4.0 [−5.1, −2.9] &middot; GHOST better</td></tr>' +
        '<tr><td>&nbsp;&nbsp;wind, aircraft-verified majors (&ge;96 kt)</td><td>482 / 66</td><td><strong>12.0 / +1.2</strong></td><td>15.2 / −1.7</td><td>−3.2 [−4.7, −1.7] &middot; GHOST better</td></tr>' +
        '<tr><td>&nbsp;&nbsp;wind, all frames</td><td>7,577 / 312</td><td><strong>9.5 / +2.6</strong></td><td>12.2 / −3.0</td><td>−2.7 [−3.4, −2.0] &middot; GHOST better</td></tr>' +
        '<tr><td>&nbsp;&nbsp;pressure, aircraft-verified</td><td>1,810 / 101</td><td><strong>7.0 / +0.5</strong></td><td>9.9 / −0.8</td><td>−2.9 [−3.7, −2.0] &middot; GHOST better</td></tr>' +
        '<tr><td>&nbsp;&nbsp;pressure, all frames</td><td>6,354 / 172</td><td><strong>6.2 / −0.5</strong></td><td>8.6 / −1.0</td><td>−2.5 [−3.1, −1.9] &middot; GHOST better</td></tr>' +
        '<tr><td colspan="5" style="text-align:left;padding-top:10px;"><strong>vs SATCON</strong> &middot; 2006&ndash;2025</td></tr>' +
        '<tr><td>&nbsp;&nbsp;wind, aircraft-verified</td><td>2,092 / 132</td><td><strong>10.2 / +0.3</strong></td><td>9.2 / −2.2</td><td>+1.0 [+0.1, +1.8] &middot; SATCON better</td></tr>' +
        '<tr><td>&nbsp;&nbsp;wind, aircraft-verified majors (&ge;96 kt)</td><td>570 / 53</td><td><strong>11.7 / +0.5</strong></td><td>10.7 / −3.0</td><td>+1.0 [−0.4, +2.5] &middot; statistical tie</td></tr>' +
        '<tr><td>&nbsp;&nbsp;wind, all frames</td><td>8,066 / 226</td><td><strong>9.4 / +2.4</strong></td><td>8.4 / −0.4</td><td>+1.0 [+0.5, +1.5] &middot; SATCON better</td></tr>' +
        '<tr><td>&nbsp;&nbsp;pressure, aircraft-verified</td><td>2,630 / 136</td><td><strong>7.6 / +0.5</strong></td><td>6.6 / 0.0</td><td>+1.0 [+0.3, +1.7] &middot; SATCON better</td></tr>' +
        '<tr><td>&nbsp;&nbsp;pressure, all frames</td><td>9,577 / 229</td><td><strong>6.6 / −0.8</strong></td><td>5.9 / −0.7</td><td>+0.7 [+0.3, +1.1] &middot; SATCON better</td></tr>' +
        '</table></div>' +
        '<div class="exp-verif-n">Wind labels inferred from aircraft carry roughly &plusmn;10 kt of error, ' +
        'so no satellite method gets far below ~10 kt on aircraft-verified frames. Each head-to-head row ' +
        'uses only the frames where both methods report, so rows differ in sample. SATCON blends ' +
        'microwave sounders with infrared, so it is a ceiling for an infrared-only method rather than a ' +
        'peer. All-frame rows include times whose best track is itself satellite-based; the ' +
        'aircraft-verified rows are the decisive ones. ' +
        'Scored over water only, and away from the dateline (within 6&deg; the archive imagery used to be ' +
        'stitched incorrectly); 2,703 over-land and 217 ' +
        'near-dateline frames are excluded for every method alike. ' +
        '</div>';
    PROFILES.blend.verif = BLEND_VERIF_HTML;
    PROFILES.blend.lede = BLEND_LEDE;
    PROFILES.blend.cite = BLEND_CITE;
    PROFILES.blend.note = BLEND_NOTE;
    /* GENERATED by TC-SWARM realtime/verif_site_table_v3.py (2026-10-25) -- GHOST v6.1 (the GHOST-RA v6.1
       chain, 26 leave-one-year-out folds; its three members from verif_site_members_v61.parquet, gated
       bit-exact against it) on the AL/EP/CP board, comparators matched to the same frames, paired
       storm-clustered bootstrap. Shown in the v6.1 Verification panel (V61_TEXT.verif). Regenerate
       from the script; do not hand-edit numbers here. */
    var V61_VERIF_HTML =
        '<div class="exp-verif-h" style="margin-top:18px;">GHOST v6.1 against the best track, and against other satellite methods' +
        '<span class="exp-verif-src">GHOST v6.1 as it runs now (its physics, tree and image models), held out by season ' +
        '(each year scored by models trained without it) over the Atlantic and East / Central Pacific archive, ' +
        '2000&ndash;2025: 29,016 frames / 506 storms. &ldquo;Aircraft-verified&rdquo; = an aircraft fix within 3 hours ' +
        'anchors the best track (5,740 frames / 306 storms; 24% of Atlantic frames, 5% of East / ' +
        'Central Pacific frames). Pooled over frames; RMSE (bias, estimate minus best track).</span></div>' +
        '<div class="exp-verif-t"><table><caption>Minimum pressure &mdash; RMSE (bias), hPa; GHOST = &frac12; physics ' +
        '+ &frac14; tree + &frac14; image</caption>' +
        '<tr><th>cut</th><th>frames / storms</th><th>GHOST</th><th>physics model</th><th>tree model</th>' +
        '<th>image model</th></tr>' +
        '<tr class="me"><td>aircraft-verified, all basins</td><td>5,740 / 306</td><td><strong>6.0 (+0.5)</strong></td><td>6.9 (+0.8)</td><td>7.1 (+0.2)</td><td>7.4 (+0.2)</td></tr>' +
        '<tr><td>&nbsp;&nbsp;&mdash; Atlantic</td><td>5,431 / 272</td><td><strong>6.0 (+0.7)</strong></td><td>6.8 (+0.9)</td><td>7.1 (+0.4)</td><td>7.3 (+0.4)</td></tr>' +
        '<tr><td>&nbsp;&nbsp;&mdash; East / Central Pacific</td><td>309 / 34</td><td><strong>6.3 (−2.2)</strong></td><td>8.0 (−1.0)</td><td>8.1 (−3.2)</td><td>8.7 (−3.7)</td></tr>' +
        '<tr><td>aircraft-verified, &le;940 hPa</td><td>465 / 48</td><td><strong>9.1 (+1.5)</strong></td><td>10.4 (+2.5)</td><td>11.0 (+0.5)</td><td>10.9 (+0.6)</td></tr>' +
        '<tr><td>aircraft-verified, &le;920 hPa</td><td>118 / 15</td><td><strong>10.9 (+6.9)</strong></td><td>13.0 (+8.3)</td><td>11.3 (+5.8)</td><td>11.0 (+5.5)</td></tr>' +
        '<tr><td>all frames</td><td>28,928 / 506</td><td><strong>6.4 (−1.1)</strong></td><td>7.5 (−1.1)</td><td>7.3 (−0.9)</td><td>7.8 (−1.3)</td></tr>' +
        '</table></div>' +
        '<div class="exp-verif-t"><table><caption>Maximum wind &mdash; RMSE (bias), kt</caption>' +
        '<tr><th>cut</th><th>frames / storms</th><th>GHOST</th></tr>' +
        '<tr class="me"><td>aircraft-verified, all basins</td><td>5,743 / 306</td><td><strong>8.0 (−0.7)</strong></td></tr>' +
        '<tr><td>&nbsp;&nbsp;&mdash; Atlantic</td><td>5,434 / 272</td><td><strong>8.0 (−0.9)</strong></td></tr>' +
        '<tr><td>&nbsp;&nbsp;&mdash; East / Central Pacific</td><td>309 / 34</td><td><strong>7.7 (+1.9)</strong></td></tr>' +
        '<tr><td>aircraft-verified, major hurricanes (&ge;96 kt)</td><td>1,182 / 95</td><td><strong>9.9 (−3.5)</strong></td></tr>' +
        '<tr><td>aircraft-verified, Category 5 (&ge;137 kt)</td><td>152 / 21</td><td><strong>10.8 (−6.6)</strong></td></tr>' +
        '<tr><td>aircraft-verified, intensifying (&ge;10 kt in 12 h)</td><td>1,760 / 234</td><td><strong>8.6 (−2.4)</strong></td></tr>' +
        '<tr><td>all frames</td><td>28,938 / 506</td><td><strong>8.5 (+2.6)</strong></td></tr>' +
        '</table></div>' +
        '<div class="exp-verif-t"><table><caption>Head-to-head on the same frames &mdash; RMSE (bias); ' +
        'difference = GHOST minus the other method, 95% interval</caption>' +
        '<tr><th>cut</th><th>frames / storms</th><th>GHOST</th><th>other</th><th>difference</th></tr>' +
        '<tr><td colspan="5" style="text-align:left;padding-top:10px;"><strong>vs D-PRINT</strong> &middot; 2023&ndash;2025</td></tr>' +
        '<tr><td>&nbsp;&nbsp;wind, aircraft-verified</td><td>711 / 37</td><td><strong>7.2 (−1.4)</strong></td><td>10.4 (−5.6)</td><td>−3.2 [−4.2, −2.3] &middot; GHOST better</td></tr>' +
        '<tr><td>&nbsp;&nbsp;wind, aircraft-verified majors (&ge;96 kt)</td><td>170 / 17</td><td><strong>9.8 (−2.8)</strong></td><td>13.7 (−6.4)</td><td>−3.9 [−5.9, −2.1] &middot; GHOST better</td></tr>' +
        '<tr><td>&nbsp;&nbsp;wind, all frames</td><td>2,754 / 62</td><td><strong>7.6 (+1.7)</strong></td><td>8.7 (−3.9)</td><td>−1.0 [−1.9, −0.2] &middot; GHOST better</td></tr>' +
        '<tr><td>&nbsp;&nbsp;pressure, aircraft-verified</td><td>659 / 34</td><td><strong>6.8 (+1.0)</strong></td><td>10.1 (+6.1)</td><td>−3.3 [−5.6, −1.2] &middot; GHOST better</td></tr>' +
        '<tr><td>&nbsp;&nbsp;pressure, all frames</td><td>2,342 / 57</td><td><strong>5.7 (−0.4)</strong></td><td>7.4 (+3.8)</td><td>−1.6 [−2.8, −0.4] &middot; GHOST better</td></tr>' +
        '<tr><td colspan="5" style="text-align:left;padding-top:10px;"><strong>vs ADT</strong> &middot; 2002&ndash;2025</td></tr>' +
        '<tr><td>&nbsp;&nbsp;wind, aircraft-verified</td><td>2,363 / 168</td><td><strong>7.8 (−1.3)</strong></td><td>14.0 (−4.9)</td><td>−6.2 [−7.2, −5.2] &middot; GHOST better</td></tr>' +
        '<tr><td>&nbsp;&nbsp;wind, aircraft-verified majors (&ge;96 kt)</td><td>522 / 66</td><td><strong>10.0 (−4.2)</strong></td><td>15.3 (−1.1)</td><td>−5.3 [−7.5, −2.9] &middot; GHOST better</td></tr>' +
        '<tr><td>&nbsp;&nbsp;wind, all frames</td><td>8,980 / 317</td><td><strong>8.2 (+2.0)</strong></td><td>12.2 (−3.2)</td><td>−3.9 [−4.6, −3.2] &middot; GHOST better</td></tr>' +
        '<tr><td>&nbsp;&nbsp;pressure, aircraft-verified</td><td>1,810 / 101</td><td><strong>5.7 (+0.6)</strong></td><td>9.9 (−0.8)</td><td>−4.2 [−5.1, −3.2] &middot; GHOST better</td></tr>' +
        '<tr><td>&nbsp;&nbsp;pressure, all frames</td><td>6,354 / 172</td><td><strong>5.6 (−0.8)</strong></td><td>8.6 (−1.0)</td><td>−3.0 [−3.7, −2.4] &middot; GHOST better</td></tr>' +
        '<tr><td colspan="5" style="text-align:left;padding-top:10px;"><strong>vs SATCON</strong> &middot; 2009&ndash;2025</td></tr>' +
        '<tr><td>&nbsp;&nbsp;wind, aircraft-verified</td><td>2,627 / 135</td><td><strong>7.8 (−1.2)</strong></td><td>9.3 (−2.1)</td><td>−1.4 [−2.1, −0.7] &middot; GHOST better</td></tr>' +
        '<tr><td>&nbsp;&nbsp;wind, aircraft-verified majors (&ge;96 kt)</td><td>622 / 53</td><td><strong>10.2 (−4.6)</strong></td><td>11.0 (−2.6)</td><td>−0.7 [−2.2, +0.5] &middot; statistical tie</td></tr>' +
        '<tr><td>&nbsp;&nbsp;wind, all frames</td><td>9,573 / 228</td><td><strong>8.2 (+2.1)</strong></td><td>8.3 (−0.2)</td><td>−0.1 [−0.6, +0.3] &middot; statistical tie</td></tr>' +
        '<tr><td>&nbsp;&nbsp;pressure, aircraft-verified</td><td>2,630 / 136</td><td><strong>6.3 (+0.7)</strong></td><td>6.6 (0.0)</td><td>−0.2 [−0.9, +0.5] &middot; statistical tie</td></tr>' +
        '<tr><td>&nbsp;&nbsp;pressure, all frames</td><td>9,578 / 229</td><td><strong>6.1 (−1.0)</strong></td><td>5.9 (−0.7)</td><td>+0.2 [−0.2, +0.6] &middot; statistical tie</td></tr>' +
        '</table></div>' +
        '<div class="exp-verif-n">Best-track winds near aircraft fixes are themselves inferred from aircraft ' +
        'data and carry roughly &plusmn;10 kt of error, so part of every method&rsquo;s wind error is label noise. ' +
        'Each head-to-head row ' +
        'uses only the frames where both methods report, so rows differ in sample. SATCON blends ' +
        'microwave sounders with infrared, so it draws on information an infrared-only method does not have. ' +
        'All-frame rows include times whose best track is itself satellite-based; the ' +
        'aircraft-verified rows are the decisive ones. ' +
        'Scored over water only, and away from the dateline (within 6&deg; the archive imagery used to be ' +
        'stitched incorrectly); 2,703 over-land and 217 ' +
        'near-dateline frames are excluded for every method alike. ' +
        '</div>';
    /* GHOST v6.1 text, used when the data say v6.1 (v61Page). Numbers: TC-SWARM doc sections 80.1 and 80.3, from the boards
       of rtpi/loyo_live_v61.py and rtpi/score2026_live_v61.py (held out by season; 2026 never trained on). The
       Verification panel appends V61_VERIF_HTML, defined just above (best track, the three models, other satellite methods). */
    var V61_TEXT = {
        title: 'GHOST v6.1 — Real-Time Intensity Estimates',
        lede: '<div class="exp-lede"><strong>GHOST v6.1</strong> estimates a tropical cyclone’s maximum wind and ' +
            'minimum central pressure from geostationary infrared imagery alone, every 30 minutes. Three models read ' +
            'each image: a <strong>tree model</strong> (boosted trees on the storm’s infrared structure, recent ' +
            'history and environment), an <strong>image model</strong> (a vision transformer that reads the infrared ' +
            'picture directly) and, for pressure, a <strong>physics model</strong> (a first-principles regression on the ' +
            'environmental pressure deficit). The same model produces the GHOST Reanalysis v6.1. Held out by season, its ' +
            'error against aircraft-measured winds is 8.8 kt, against 11.8 kt for the previous real-time GHOST.</div>',
        note: '<div class="exp-note">Guidance, not an official analysis. <em>How this number is made</em> shows each ' +
            'model’s estimate and weight at the selected time: the wind mixes the tree and image models (the image ' +
            'model’s share grows from ½ below 50 kt to ¾ above 80 kt, and above about 130 kt the wind is ' +
            'also drawn toward the wind implied by the estimated pressure); the pressure is ½ physics + ¼ tree + ' +
            '¼ image, kept at least 1 hPa below the environmental pressure. Times with no readable infrared frame ' +
            'have no estimate. Known limits: compact late-season storms and freshly formed eyes can be over-read, and ' +
            'rapid weakening under a persistent cold canopy is seen late. West Pacific estimates are not verified ' +
            'against aircraft.</div>',
        cite: '<div class="exp-cite"><strong>Provisional real-time version of a method whose manuscript is in ' +
            'preparation.</strong> GHOST v6.1 runs here with the same composition code as the GHOST Reanalysis v6.1, on ' +
            'real-time inputs: GOES and Himawari imagery (Meteosat-9 for the North Indian Ocean; contains EUMETSAT ' +
            'data), the GFS potential intensity and NOAA OISST sea-surface ' +
            'temperature. The physics model can be viewed on its own (<a href="#experimental_fpm">#experimental_fpm</a>). ' +
            'GHOST (Geostationary-based Hurricane Objective Strength Technique) is described in a manuscript in ' +
            'preparation; this page is provided for scientific transparency and is <strong>not an official forecast or ' +
            'analysis</strong>. Please contact the author &mdash; Dr. Michael Fischer ' +
            '(<a href="mailto:mike.fischer@miami.edu">mike.fischer@miami.edu</a>) &mdash; before citing or ' +
            'redistributing these estimates.' + DATA_CREDIT + '</div>',
        verif: '<div class="exp-verif-h">GHOST v6.1 verification' +
            '<span class="exp-verif-src">held out by season (each year scored by a model trained without it) over the ' +
            'Atlantic and East / Central Pacific archive, 2000&ndash;2025, and the 2026 season so far (never trained on). ' +
            '&ldquo;Aircraft wind&rdquo; = the reconnaissance surface-wind peak of each mission (flight-level winds ' +
            'reduced to 10 m, adjusted for how much of the eyewall one pass samples); &ldquo;aircraft pressure&rdquo; = the ' +
            'central pressure at each aircraft fix. RMSE (bias, estimate minus truth); the previous real-time GHOST is the ' +
            'system v6.1 replaced, scored on the same frames.</span></div>' +
            '<div class="exp-verif-t"><table><caption>Held out, 2000&ndash;2025 &mdash; RMSE (bias)</caption>' +
            '<tr><th>truth</th><th>frames / storms</th><th>GHOST v6.1</th><th>previous real-time GHOST</th></tr>' +
            '<tr class="me"><td>aircraft wind (kt)</td><td>1,290 / 236</td><td><strong>8.8 (&minus;0.5)</strong></td><td>11.8 (+1.6)</td></tr>' +
            '<tr><td>&nbsp;&nbsp;&mdash; majors (&ge;96 kt)</td><td>351 / 76</td><td><strong>10.7 (&minus;2.5)</strong></td><td>13.2 (+2.2)</td></tr>' +
            '<tr class="me"><td>aircraft pressure (hPa)</td><td>2,284 / 306</td><td><strong>6.6 (+0.6)</strong></td><td>7.5 (+0.2)</td></tr>' +
            '<tr><td>&nbsp;&nbsp;&mdash; &le;945 hPa</td><td>281 / 61</td><td><strong>10.7 (+2.7)</strong></td><td>11.0 (+2.2)</td></tr>' +
            '<tr><td>best-track wind near aircraft fixes (kt)</td><td>4,475 / 298</td><td><strong>8.0 (&minus;0.9)</strong></td><td>9.8 (+0.8)</td></tr>' +
            '<tr><td>best-track pressure near aircraft fixes (hPa)</td><td>5,928 / 306</td><td><strong>6.1 (+0.6)</strong></td><td>7.1 (+0.3)</td></tr>' +
            '<tr><td>best-track wind, every frame (kt)</td><td>24,460 / 502</td><td><strong>8.6 (+2.6)</strong></td><td>10.2 (+3.3)</td></tr>' +
            '<tr><td>best-track pressure, every frame (hPa)</td><td>31,802 / 506</td><td><strong>6.5 (&minus;1.1)</strong></td><td>7.0 (&minus;1.1)</td></tr>' +
            '</table></div>' +
            '<div class="exp-verif-t"><table><caption>2026 so far, 12 Atlantic and East / Central Pacific storms &mdash; ' +
            'RMSE (bias)</caption>' +
            '<tr><th>truth</th><th>frames / storms</th><th>GHOST v6.1</th><th>previous real-time GHOST</th></tr>' +
            '<tr class="me"><td>aircraft wind (kt)</td><td>45 / 7</td><td><strong>12.0 (+1.5)</strong></td><td>14.4 (+4.0)</td></tr>' +
            '<tr class="me"><td>aircraft pressure (hPa)</td><td>71 / 12</td><td><strong>5.8 (&minus;0.1)</strong></td><td>6.2 (&minus;0.6)</td></tr>' +
            '<tr><td>best-track wind, every frame (kt)</td><td>5,228 / 12</td><td><strong>8.1 (+3.0)</strong></td><td>8.5 (+2.6)</td></tr>' +
            '<tr><td>best-track pressure, every frame (hPa)</td><td>5,228 / 12</td><td><strong>5.9 (&minus;1.3)</strong></td><td>6.1 (&minus;1.6)</td></tr>' +
            '</table></div>' +
            '<div class="exp-verif-n">The aircraft rows are the decisive ones: wind inferred from aircraft carries roughly ' +
            '&plusmn;10 kt of error, and best-track values away from aircraft are themselves satellite-based. The ' +
            'aircraft-wind improvements are statistically resolved (95% intervals from storm-clustered resampling: ' +
            '&minus;3.0 [&minus;3.5, &minus;2.4] kt held out, &minus;2.3 [&minus;4.0, &minus;0.5] kt in 2026). West Pacific ' +
            'estimates have no aircraft truth and are not scored here.</div>' +
            V61_VERIF_HTML
    };
    function prof(k) { return (v61Page() && V61_TEXT[k]) || M[k]; }
    PROFILES.fpm.verif = FPM_VERIF_HTML;
    PROFILES.fpm.lede = FPM_LEDE;
    PROFILES.fpm.cite = FPM_CITE;
    PROFILES.fpm.note = FPM_NOTE;

    var TILT_LEDE =
        '<div class="exp-lede"><strong>TILT-RF</strong> estimates ' +
        '<strong>vortex tilt</strong> — the horizontal displacement between ' +
        'a storm&rsquo;s low-level (2 km) and mid-level (6 km) circulation ' +
        'centers — <strong>in real time from geostationary infrared ' +
        'imagery alone</strong>, with no aircraft or ground radar required. ' +
        'It is a random forest trained against tilt measured by airborne ' +
        'Doppler radar. Tilt is a leading structural signal: storms that ' +
        'are aligned (small tilt) in a favorable environment intensify far ' +
        'more often than tilted ones, and realignment often precedes rapid ' +
        'intensification.</div>';
    var TILT_CITE =
        '<div class="exp-cite"><strong>Manuscript in preparation.</strong> ' +
        'TILT-RF is a research method; this page is provided for ' +
        'scientific transparency and is <strong>not an official forecast ' +
        'or analysis</strong>. Please contact the author &mdash; Dr. ' +
        'Michael Fischer ' +
        '(<a href="mailto:mike.fischer@miami.edu">mike.fischer@miami.edu' +
        '</a>) &mdash; before citing or redistributing these estimates.' + DATA_CREDIT + '</div>';

    var TILT_NOTE =
        '<div class="exp-note">Guidance, not official analysis. ' +
        '<strong>Validity range:</strong> estimates are emitted only while ' +
        'the working best-track wind is 30&ndash;82 kt. Above that the ' +
        'model does not fail loudly &mdash; it goes uninformative (strong ' +
        'storms are almost always nearly aligned, so the estimate adds ' +
        'nothing beyond what the intensity already implies) &mdash; and ' +
        'publishing a number there would invite reading skill into it, so ' +
        'none is shown. ' +
        '<strong>Direction convention:</strong> the arrow points from the ' +
        'low-level center toward the displaced mid-level center; the ' +
        'shear-relative panel is degrees counterclockwise from downshear ' +
        '(sheared storms typically tilt downshear-left in the Northern ' +
        'Hemisphere and downshear-right, the mirror image, in the Southern). ' +
        '<strong>RI guidance</strong> (Atlantic only) stratifies observed ' +
        'rapid-intensification frequency by tilt and ventilation. Read it ' +
        'as relative ordering &mdash; which regime a storm is in &mdash; ' +
        'not as a forecast probability. In the East Pacific the ' +
        'relationship did not survive out-of-sample testing and no table ' +
        'is shown there. Environment (shear, humidity, potential ' +
        'intensity) comes from GFS analyses, the same source the guidance ' +
        'table was built with. ' + TRACK_CAVEAT + '</div>';

    /* Manuscript numbers + the out-of-training verification (TC-SWARM
       companion analysis, ~/github/TILT-RF/large_sample_ri/REPORT.md).
       Regenerate from the source; do not hand-edit numbers here. */
    var TILT_VERIF_HTML =
        '<div class="exp-verif-h">TILT-RF verification' +
        '<span class="exp-verif-src">held out by season blocks over 605 ' +
        'aircraft-radar-measured cases / 70 Atlantic storms, 2005&ndash;2025 ' +
        '(a case is only ever scored by a model that never saw its season).' +
        '</span></div>' +
        '<div class="exp-verif-t"><table>' +
        '<caption>Tilt estimate &mdash; held-out error, deployed model</caption>' +
        '<tr><th>statistic</th><th>value</th></tr>' +
        '<tr class="me"><td>vector RMSE</td><td><strong>28.8 km</strong></td></tr>' +
        '<tr><td>median vector error</td><td>13.4 km</td></tr>' +
        '<tr><td>75% of cases within</td><td>24 km</td></tr>' +
        '<tr><td>90% of cases within</td><td>39 km</td></tr>' +
        '</table></div>' +
        '<div class="exp-verif-n">The typical (median) error sits well ' +
        'below the RMSE, which a right-skewed tail inflates. Both ' +
        'real-time input substitutions are verified against the training ' +
        'sources: shear from the operationally available diagnostic ' +
        '(&minus;0.1 km [&minus;0.3, +0.1]) and mid-level shear from GFS ' +
        'analyses (+0.1 km [&minus;1.0, +1.3] over the 297 held-out cases ' +
        'from 2021&ndash;2025 where both could be computed). The tilt ' +
        'estimate has only been verified against radar in the ' +
        'Atlantic.</div>';
    PROFILES.tilt.verif = TILT_VERIF_HTML;
    PROFILES.tilt.lede = TILT_LEDE;
    PROFILES.tilt.cite = TILT_CITE;
    PROFILES.tilt.note = TILT_NOTE;

    /* ---------------- main UI ---------------- */

    // Producer heartbeat: index.json is rewritten by every run (even when all
    // storms are cadence-skipped), so its age is a dead-man's switch for the
    // whole pipeline. Hourly cron + 30-min slack + 5-min GCS edge cache means
    // anything past ~2.5 h is a real outage, not jitter.
    var STALE_H = 2.5;

    function renderShell() {
        /* GHOST page = the v6.1 dashboard (2026-10-23): one infrared image (the frame viewer, moved up from under the
           chart) beside a scorecard; the 4-panel plan view stays as the fallback image and a download. */
        var DASH = (M.key === 'blend');
        if (DASH) {
            /* After the cutover the main line IS v6.1, so the dashed toggle shows the previous real-time GHOST (v5.1, a
               reverse shadow) for comparison; before it, the toggle stays the v6.1 preview. */
            var ovp = v61Page() ? 'ghostb-v51-rt' : 'ghostb-v61-rt';
            if (OVERLAYS.vit.prefix !== ovp) { OVERLAYS.vit.prefix = ovp; OVERLAYS.vit.idx = null; OVERLAYS.vit.s = {}; }
            VIT_LABEL = v61Page() ? 'GHOST v5.1 (previous)' : 'GHOST v6.1 (experimental)';
        }
        /* box = the dashboard's "Plan-view evolution" panel under the chart (its own ids, shown by the toggle); otherwise
           the plan view that leads the page, or the dashboard's fallback image. */
        function planHtml(box) {
            var id = box ? 'exp-planbox' : 'exp-plan';
            return (
            /* Plan view leads: the latest imagery is the page's face, and the
               toggled panels (verification especially) must never push it
               out of view — they open BELOW the chart, verification last. */
            '<div class="exp-plan-wrap' + (box ? ' exp-planbox' : '') + '" id="' + id + '-wrap"' +
            (box ? ' style="display:' + (_showPlan ? 'block' : 'none') + ';"' : '') + '>' +
            '<div class="exp-plan-head">' +
            '<span class="exp-plan-title">' +
            (M.planTitle || 'IR plan-view evolution') + '</span>' +
            '<button class="exp-range exp-dl exp-plan-dl" id="' + id + '-dl" ' +
            'title="Download plan view as PNG" ' +
            'aria-label="Download plan view as PNG">&#x2913; Download</button>' +
            '</div>' +
            /* crossorigin="anonymous" is LOAD-BEARING for the Download
               button, not decoration. Without it the browser fetches this
               image in no-CORS mode and stores a cache entry that CORS-mode
               requests may not reuse -- so the download handler's fetch() of
               the SAME url fails with an opaque "TypeError: Failed to fetch"
               and the save never even reaches TCExport. Must be set before
               src is assigned (it is: src is set later in selectStorm).
               Both cdn.tcatlas.org and the GCS fallback send
               access-control-allow-origin: *, so the image still loads. */
            '<img id="' + (box ? 'exp-planbox-img' : 'exp-plan') + '" class="exp-plan" crossorigin="anonymous" ' +
            'alt="' + M.name + ' plan view">' +
            '</div>');
        }
        function framesHtml(dash) {
            return (
            '<div id="exp-frames" class="exp-frames" style="display:none;">' +
            /* The dashboard's caption sits in its own grid row (dashHtml), so the scorecard lines up with the image */
            (dash
                ? ''
                : '<div class="exp-shap-head">Frame viewer' +
                  '<span class="exp-verif-src"> every infrared frame — ' +
                  'drag to scrub, or click a time on the chart above</span></div>') +
            '<div class="exp-frv-wrap">' +
            '<canvas id="exp-frv" width="480" height="480"></canvas>' +
            '<div class="exp-frv-bar">' +
            '<span class="exp-frv-step">' +
            '<button id="exp-frv-prev" class="exp-range" title="Previous frame" ' +
            'aria-label="Previous frame">‹</button>' +
            '<button id="exp-frv-play" class="exp-range" ' +
            'aria-label="Play frames">▶\uFE0E</button>' +
            '<button id="exp-frv-next" class="exp-range" title="Next frame" ' +
            'aria-label="Next frame">›</button>' +
            '</span>' +
            '<input type="range" id="exp-frv-slider" min="0" max="0" ' +
            'value="0" step="1">' +
            '<span id="exp-frv-time" class="exp-frv-time"></span>' +
            '<button id="exp-frv-gif" class="exp-range exp-dl" ' +
            'title="Download the loop as an animated GIF (current layers ' +
            'baked in)" aria-label="Download animated GIF">&#x2913; GIF' +
            '</button>' +
            (dash
                ? '<button id="exp-frv-sum" class="exp-range exp-dl" title="Download the 4-panel ' +
                  'summary image (PNG)" aria-label="Download the summary image">&#x2913; Summary</button>'
                : '') +
            '</div>' +
            '<div class="exp-frv-opts" id="exp-frv-opts">' +
            [['coast', 'coastlines'], ['rings', 'range rings'],
             ['tilt', 'L/M tilt'], ['rmw', 'RMW'],
             ['shear', 'shear']].map(function (o) {
                return '<label><input type="checkbox" data-opt="' + o[0] +
                    '"' + (_frvOpt[o[0]] ? ' checked' : '') + '> ' +
                    o[1] + '</label>';
            }).join('') +
            '</div></div></div>');
        }
        function dashHtml() {
            return '<div class="exp-dash">' +
                '<div class="exp-shap-head exp-dash-head" id="exp-frames-head" style="display:none;">Infrared image' +
                '<span class="exp-verif-src"> every frame — drag to scrub, press play, ' +
                'or click a time on the chart below</span></div>' +
                '<div class="exp-dash-img">' + framesHtml(true) + planHtml() + '</div>' +
                '<div class="exp-tiles exp-score" id="exp-tiles"></div></div>';
        }
        var storms = (_index && _index.storms) || [];
        var gen = _index && _index.generated
            ? new Date(_index.generated) : null;
        var genStr = gen
            ? gen.toISOString().slice(0, 16).replace('T', ' ') + ' UTC' : '—';
        var ageH = gen ? (Date.now() - gen.getTime()) / 36e5 : null;
        var staleHtml = '';
        if (_index && (ageH === null || ageH > STALE_H)) {
            staleHtml =
                '<div class="exp-stale"><svg class="icon-inline" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m21.73 18-8-14a2 2 0 0 0-3.48 0l-8 14A2 2 0 0 0 4 21h16a2 2 0 0 0 1.73-3"/><path d="M12 9v4"/><path d="M12 17h.01"/></svg> ' + M.name +
                ' updates are paused — the last successful run was ' +
                (ageH === null ? 'an unknown time' :
                 ageH > 48 ? Math.round(ageH / 24) + ' days' :
                 ageH.toFixed(1) + ' hours') +
                ' ago. Estimates and imagery below are from that run and do ' +
                'not reflect current storm status.</div>';
        }
        /* Model switcher between the LISTED profiles (GHOST intensity /
           TILT-RF tilt). Only shown when the active profile is itself
           listed — on the unlisted member pages (#experimental_tree/_fpm) a
           two-way toggle with neither side active would misread. */
        var switcher = '';
        if (LISTED_PROFILES.some(function (p) { return p.key === M.key; })) {
            switcher = '<div class="sub-view-toggle exp-model-toggle" ' +
                'role="tablist" aria-label="Model">';
            LISTED_PROFILES.forEach(function (p) {
                switcher += '<button class="sub-view-btn' +
                    (p.key === M.key ? ' active' : '') +
                    '" role="tab" aria-selected="' + (p.key === M.key) +
                    '" data-profile="' + p.key + '" data-view="' + p.view +
                    '">' + p.label + '</button>';
            });
            switcher += '</div>';
        }
        var html =
            '<div class="exp-inner">' +
            '<div class="exp-head">' +
            '  <div>' +
            '    <span class="exp-badge">EXPERIMENTAL</span>' +
            '    <span class="exp-title">' + prof('title') + '</span>' +
            '  </div>' +
            '  <div class="exp-meta">Updated ' + genStr +
            '    · refreshes every 30 minutes · ' +
            '<a href="#" id="exp-refresh">reload</a></div>' +
            '</div>' +
            /* Only the one-paragraph lede stays up top (author's call,
               2026-08-21): the citation and usage-notes boxes were burying
               the analyses below the fold — they now close the page. */
            switcher + staleHtml + newsHtml() + prof('lede');
        var arch = (_archIndex && _archIndex.storms) || [];
        if (!storms.length && !arch.length) {
            html += '<div class="exp-empty">No active storms right now — ' +
                'the pipeline publishes automatically when a storm forms.</div></div>';
            _root.innerHTML = html;
            bindRefresh();
            return;
        }
        if (storms.length) {
            html += '<div class="exp-chips" id="exp-chips">';
            storms.forEach(function (s) {
                /* A storm the producer could not run at all is listed but not
                   selectable, with the reason on the chip. Dropping it
                   instead would make the storm list silently disagree with
                   the Map tab, which reads as a broken feed rather than a
                   stated limit. Note this is NOT how out-of-validation
                   basins are handled — those render normally and carry a
                   disclaimer (see provisionalNote). */
                if (s.excluded) {
                    /* excluded_label: the producer's short chip text when the
                       storm is only too new (e.g. "first estimate 02:30Z") */
                    html += '<button class="exp-chip exp-chip-off" disabled ' +
                        'title="' + escAttr(s.excluded) + '">' +
                        (s.name || s.atcf) + ' <span>' + s.atcf + '</span>' +
                        '<em class="exp-chip-int">' +
                        escAttr(s.excluded_label || 'not available') + '</em>' +
                        '</button>';
                    return;
                }
                html += '<button class="exp-chip' +
                    (provisionalNote(s.atcf) ? ' exp-chip-prov' : '') +
                    '" data-atcf="' + s.atcf + '">' +
                    (s.name || s.atcf) + ' <span>' + s.atcf + '</span>' +
                    '<em class="exp-chip-int" id="exp-int-' + s.atcf + '"></em>' +
                    '</button>';
            });
            html += '</div>';
            /* The reason as text under the chips: a disabled button's title
               never shows on a phone and not reliably on desktop, so a chip
               saying only "not available" read as a broken feed (IO022026,
               2026-10-26: a storm two hours old). */
            var why = storms.filter(function (s) { return s.excluded; })
                .map(function (s) {
                    return '<div>' + escAttr((s.name || s.atcf) + ' (' + s.atcf +
                        '): ' + s.excluded) + '</div>';
                }).join('');
            if (why) html += '<div class="exp-meta" style="margin:-4px 0 12px;">' +
                why + '</div>';
        } else {
            html += '<div class="exp-empty exp-empty-sm">No active ' +
                'storms right now — browse the season archive below.</div>';
        }
        if (arch.length) {
            /* One dropdown, grouped by basin, instead of a wall of chips —
               a season of 25+ storms drowned the live row. Excluded storms
               stay LISTED as disabled options carrying their reason:
               silently missing reads as a broken producer. */
            var BASIN_NAMES = { AL: 'Atlantic', EP: 'East Pacific',
                                CP: 'Central Pacific', WP: 'West Pacific',
                                IO: 'North Indian',
                                SH: 'Southern Hemisphere' };
            var groups = {}, basinOrder = [];
            arch.forEach(function (s) {
                var b = (s.atcf || '').slice(0, 2);
                if (!groups[b]) { groups[b] = []; basinOrder.push(b); }
                groups[b].push(s);
            });
            /* Custom dropdown (a native <select> can't carry the category
               swatches or right-aligned stats): a trigger button and a
               popover of storm rows grouped by basin, closed by outside
               click / Esc / selection. */
            html += '<div class="exp-arch-h">' +
                '<div class="exp-archdd" id="exp-archdd">' +
                '<button class="exp-archdd-btn" id="exp-archdd-btn" ' +
                'aria-haspopup="listbox" aria-expanded="false">' +
                '<span id="exp-archdd-lbl">' +
                ((_archIndex && _archIndex.year) || '') + ' season archive · ' +
                arch.length + ' storms</span> <b>&#9662;</b></button>' +
                '<div class="exp-archdd-menu" id="exp-archdd-menu" hidden ' +
                'role="listbox">';
            /* Row text is the encoding (author's call — the swatch-and-
               button rows read as chrome): the storm NAME is shaded by the
               active model's own metric. Intensity pages shade by
               Saffir-Simpson peak; the tilt page shades by median tilt
               class, aligned (teal) through strongly tilted (red). */
            function tiltShade(km) {
                if (km == null) return null;
                if (km < 12) return '#0d9488';
                if (km < 20) return '#ca8a04';
                if (km < 32) return '#ea580c';
                return '#dc2626';
            }
            basinOrder.forEach(function (b) {
                html += '<div class="exp-archdd-basin">' +
                    (BASIN_NAMES[b] || b) + '</div>';
                groups[b].forEach(function (s) {
                    var pk = (s.peak_kt != null) ? s.peak_kt
                        : s.ghost_peak_kt;
                    if (s.excluded) {
                        html += '<div class="exp-archdd-item off" title="' +
                            s.excluded + '"><span class="exp-archdd-nm">' +
                            (s.name || s.atcf) + '</span>' +
                            '<span class="exp-archdd-id">' + s.atcf +
                            '</span><em>not scoreable</em></div>';
                        return;
                    }
                    var stat = '', shade = null;
                    if (M.panels.tilt && s.median_tilt_km != null) {
                        stat = Math.round(s.median_tilt_km) + ' km tilt';
                        shade = tiltShade(s.median_tilt_km);
                    } else if (M.headline === 'pmin_hpa' &&
                               s.peak_hpa != null) {
                        stat = 'min ' + Math.round(s.peak_hpa) + ' hPa';
                        shade = pk != null ? SS_COLORS[windToCategory(pk)]
                                           : null;
                    } else if (pk != null) {
                        stat = 'peak ' + Math.round(pk) + ' kt';
                        shade = SS_COLORS[windToCategory(pk)];
                    }
                    html += '<div class="exp-archdd-item" data-atcf="' +
                        s.atcf + '" role="option" tabindex="0">' +
                        '<span class="exp-archdd-nm"' +
                        (shade ? ' style="color:' + shade + '"' : '') + '>' +
                        (s.name || s.atcf) + '</span>' +
                        '<span class="exp-archdd-id">' + s.atcf + '</span>' +
                        '<em>' + stat + '</em></div>';
                });
            });
            html += '</div></div>' +
                '<span class="exp-arch-note-inline">retrospective ' +
                M.name + ' runs of completed storms</span></div>';
        }
        html +=
            (DASH ? dashHtml() : '<div class="exp-tiles" id="exp-tiles"></div>' + planHtml()) +
            '<div class="exp-ranges" id="exp-ranges">' +
            '<span class="exp-ranges-label">Show</span>';
        RANGES.forEach(function (r) {
            html += '<button class="exp-range' +
                (r.h === _rangeH ? ' active' : '') + '" data-h="' + r.h + '">' +
                r.label + '</button>';
        });
        html += '<span class="exp-ranges-sep"></span>' +
            /* Panel toggles are profile-gated: a structure model has no
               operational intensity comparators, no predictive-distribution
               lookup and no per-frame driver payload, and rendering their
               buttons against a payload that can't feed them would read as
               a broken feed. `comp`/`dist`/`track` default ON for the
               intensity profiles, whose panel sets predate the gates. */
            (M.panels.comp !== false
                ? '<button class="exp-range exp-comp' +
                  (_showComp ? ' active' : '') +
                  '" id="exp-comp">Operational comparators</button>'
                : '') +
            (M.panels.track !== false
                ? '<button class="exp-range exp-trackbtn' +
                  (_showTrack ? ' active' : '') +
                  '" id="exp-track-btn">Track map</button>'
                : '') +
            (DASH
                ? '<button class="exp-range exp-planbtn' + (_showPlan ? ' active' : '') + '" id="exp-plan-btn" ' +
                  'aria-pressed="' + _showPlan + '" title="Four infrared snapshots 3 hours apart, each labeled with ' +
                  'its GHOST estimate (the page\'s former main view)">Plan-view evolution</button>'
                : '') +
            (M.panels.dist !== false
                ? '<button class="exp-range exp-distbtn' +
                  (_showDist ? ' active' : '') +
                  '" id="exp-dist-btn">Distribution</button>'
                : '') +
            /* Both producers publish driver attribution now; the panel is
               payload-shaped (see drawShap), so what differs between them is
               the units and the method, not the chart. */
            (M.panels.shap
                ? '<button class="exp-range exp-shapbtn' +
                  (_showShap ? ' active' : '') +
                  '" id="exp-shap-btn">Model drivers</button>'
                : '') +
            (M.panels.vit
                ? '<button class="exp-range exp-vitbtn' +
                  (_showVit ? ' active' : '') + '" id="exp-vit-btn" ' +
                  'aria-pressed="' + _showVit + '" title="' + (v61Page()
                      ? 'Overlay the previous real-time GHOST (v5.1), which GHOST v6.1 replaced. It runs ' +
                        'alongside for comparison and is not the published estimate.'
                      : 'Overlay GHOST v6.1, the model behind the GHOST ' +
                        'Reanalysis v6.1, run in real time. It combines the GHOST ' +
                        'tree model and a vision transformer (ViT), a neural network ' +
                        'that reads the infrared image. It runs alongside GHOST for ' +
                        'evaluation and is not the published estimate.') + '">' + VIT_LABEL +
                  '</button>'
                : '') +
            (M.panels.cnn
                ? '<button class="exp-range exp-cnnbtn' +
                  (_showCnn ? ' active' : '') + '" id="exp-cnn-btn" title="' +
                  'Overlay a test version of GHOST that also reads the ' +
                  'infrared image with a convolutional neural network (CNN). ' +
                  'It runs alongside GHOST for evaluation and is not the ' +
                  'published estimate.">GHOST + CNN (test)</button>'
                : '') +
            (M.panels.rmwcnn && M.panels.rmw && M.key !== 'blend'
                ? '<button class="exp-range exp-rmwcnnbtn' +
                  (_showRmwCnn ? ' active' : '') + '" id="exp-rmwcnn-btn" title="' +
                  'Overlay a test size estimate on the RMW panel: a convolutional ' +
                  'neural network (CNN) that reads the infrared image is used ' +
                  'for hurricanes, and the published size model below 64 kt. ' +
                  'Not the published estimate.">CNN RMW (test)</button>'
                : '') +
            (M.panels.why && !v61Page()
                ? '<button class="exp-range exp-whybtn' +
                  (_showWhy ? ' active' : '') +
                  '" id="exp-why-btn">Why this number</button>'
                : '') +
            /* Tilt page: the Verification disclosure lives at the BOTTOM of
               the page instead of the control bar (author's call) — the
               model summary is the page itself; the numbers are opt-in. */
            (M.panels.tilt
                ? ''
                : '<button class="exp-range exp-verifbtn' +
                  (_showVerif ? ' active' : '') +
                  '" id="exp-verif-btn">Verification</button>') +
            '<button class="exp-range exp-dl" id="exp-dl" ' +
            'title="Download chart as PNG" aria-label="Download chart as PNG">' +
            '&#x2913; Download</button>' +
            '</div>' +
            '<div id="exp-plot" class="exp-plot"></div>' +
            (DASH ? planHtml(true) : '') +
            (M.panels.why && !v61Page()
                ? '<div id="exp-why" class="exp-shap" style="display:' +
                  (_showWhy ? 'block' : 'none') + ';"></div>'
                : '') +
            '<div id="exp-skill" class="exp-verif" style="display:none;"></div>' +
            /* Frame viewer (archived and live storms): shown by
               setupFrameViewer() only when packed frames exist. Sits directly
               under the chart because clicking the chart is what seeks it. */
            (DASH ? '' : framesHtml(false)) +
            /* RI-guidance card (TILT-RF only): NOT behind a toggle — the
               stratification is the model's operational point, so it sits
               directly under the chart. */
            (M.panels.tilt
                ? '<div id="exp-tdr-note" class="exp-tdr-note" ' +
                  'style="display:none;"></div>' +
                  '<div id="exp-tilt-ri" class="exp-tilt-ri"></div>'
                : '') +
            '<div id="exp-track" class="exp-track" style="display:none;"></div>' +
            '<div id="exp-dist" class="exp-shap" style="display:none;"></div>' +
            '<div id="exp-shap" class="exp-shap" style="display:none;"></div>' +
            /* Page foot: the citation and usage-notes boxes (moved down from
               the header so the analyses lead), then the Verification
               disclosure. */
            '<div class="exp-foot">' + (prof('cite') || '') + (prof('note') || '') +
            '</div>' +
            (M.panels.tilt
                ? '<div class="exp-verif-foot">' +
                  '<button class="exp-range exp-verifbtn' +
                  (_showVerif ? ' active' : '') +
                  '" id="exp-verif-btn">Verification</button></div>'
                : '') +
            '<div id="exp-verif" class="exp-verif" style="display:none;"></div>' +
            '</div>';
        _root.innerHTML = html;
        bindRefresh();
        var newsX = document.getElementById('exp-news-x');
        if (newsX) newsX.addEventListener('click', function () {
            try { localStorage.setItem(V61_NEWS_KEY, '1'); } catch (e) { /* storage unavailable: hidden for this view */ }
            var n = document.getElementById('exp-news');
            if (n) n.parentNode.removeChild(n);
            track('ghost_v61_news_dismiss', {});
        });
        var sumBtn = document.getElementById('exp-frv-sum');
        if (sumBtn) sumBtn.addEventListener('click', function () { saveDashPng(sumBtn); });
        /* Model switcher: go through switchIRView when the tab controller
           is present so the hash, the data-view attribute and the header
           highlight all follow (deep links keep working); fall back to a
           bare profile swap if this module is ever hosted elsewhere. */
        _root.querySelectorAll('.exp-model-toggle .sub-view-btn')
            .forEach(function (b) {
                b.addEventListener('click', function () {
                    var prof = b.getAttribute('data-profile');
                    if (prof === M.key) return;
                    track('exp_model_switch', { to: prof });
                    if (typeof window.switchIRView === 'function') {
                        window.switchIRView(b.getAttribute('data-view'));
                    } else {
                        window.activateExperimentalView(prof);
                    }
                });
            });
        var chips = _root.querySelectorAll('.exp-chip');
        chips.forEach(function (c) {
            c.addEventListener('click', function () {
                selectStorm(c.getAttribute('data-atcf'));
            });
        });
        var ddBtn = document.getElementById('exp-archdd-btn');
        var ddMenu = document.getElementById('exp-archdd-menu');
        if (ddBtn && ddMenu) {
            function closeDD() {
                ddMenu.hidden = true;
                ddBtn.setAttribute('aria-expanded', 'false');
                document.removeEventListener('click', onDoc, true);
                document.removeEventListener('keydown', onKey);
            }
            function onDoc(e) {
                if (!ddMenu.contains(e.target) && e.target !== ddBtn &&
                    !ddBtn.contains(e.target)) closeDD();
            }
            function onKey(e) { if (e.key === 'Escape') closeDD(); }
            ddBtn.addEventListener('click', function () {
                if (ddMenu.hidden) {
                    ddMenu.hidden = false;
                    ddBtn.setAttribute('aria-expanded', 'true');
                    document.addEventListener('click', onDoc, true);
                    document.addEventListener('keydown', onKey);
                } else closeDD();
            });
            ddMenu.querySelectorAll('.exp-archdd-item[data-atcf]')
                .forEach(function (it) {
                    it.addEventListener('click', function () {
                        closeDD();
                        track(M.key + '_archive_select',
                              { storm: it.getAttribute('data-atcf') });
                        selectStorm(it.getAttribute('data-atcf'));
                    });
                });
        }
        bindFrameViewer();
        var vBtn = document.getElementById('exp-verif-btn');
        if (vBtn) vBtn.addEventListener('click', function () {
            _showVerif = !_showVerif;
            track(M.key + '_verification', { on: _showVerif });
            vBtn.classList.toggle('active', _showVerif);
            var box = document.getElementById('exp-verif');
            if (!box) return;
            box.style.display = _showVerif ? 'block' : 'none';
            if (_showVerif) box.innerHTML = prof('verif');
        });
        var trackBtn = document.getElementById('exp-track-btn');
        if (trackBtn) trackBtn.addEventListener('click', function () {
            _showTrack = !_showTrack;
            track(M.key + '_track_map', { on: _showTrack });
            trackBtn.classList.toggle('active', _showTrack);
            var box = document.getElementById('exp-track');
            if (box) box.style.display = _showTrack ? 'block' : 'none';
            if (_showTrack && _storm && _series[_storm]) drawTrack(_series[_storm]);
        });
        var distBtn = document.getElementById('exp-dist-btn');
        if (distBtn) distBtn.addEventListener('click', function () {
            _showDist = !_showDist;
            track(M.key + '_distribution', { on: _showDist });
            distBtn.classList.toggle('active', _showDist);
            var box = document.getElementById('exp-dist');
            if (box) box.style.display = _showDist ? 'block' : 'none';
            if (_showDist && _storm && _series[_storm]) drawDist(_series[_storm]);
        });
        var shapBtn = document.getElementById('exp-shap-btn');
        if (shapBtn) shapBtn.addEventListener('click', function () {
            _showShap = !_showShap;
            track(M.key + '_model_drivers', { on: _showShap });
            shapBtn.classList.toggle('active', _showShap);
            var box = document.getElementById('exp-shap');
            if (box) box.style.display = _showShap ? 'block' : 'none';
            if (_showShap && _storm && _series[_storm]) drawShap(_series[_storm]);
        });
        var whyBtn = document.getElementById('exp-why-btn');
        if (whyBtn) whyBtn.addEventListener('click', function () {
            _showWhy = !_showWhy;
            _setPref('tcatlas.exp.why', _showWhy);
            track(M.key + '_why_this_number', { on: _showWhy });
            whyBtn.classList.toggle('active', _showWhy);
            var box = document.getElementById('exp-why');
            if (box) box.style.display = _showWhy ? 'block' : 'none';
            if (_showWhy && _storm && _series[_storm]) drawWhy(_series[_storm]);
        });
        var vitBtn = document.getElementById('exp-vit-btn');
        if (vitBtn) vitBtn.addEventListener('click', function () {
            _showVit = !_showVit;
            _setPref('tcatlas.exp.vit', _showVit);
            track(M.key + '_vit_v61', { on: _showVit });
            vitBtn.classList.toggle('active', _showVit);
            vitBtn.setAttribute('aria-pressed', String(_showVit));
            if (_storm && _series[_storm]) drawSeries(_series[_storm]);
        });
        var cnnBtn = document.getElementById('exp-cnn-btn');
        if (cnnBtn) cnnBtn.addEventListener('click', function () {
            _showCnn = !_showCnn;
            _setPref('tcatlas.exp.cnn', _showCnn);
            track(M.key + '_cnn_test', { on: _showCnn });
            cnnBtn.classList.toggle('active', _showCnn);
            if (_storm && _series[_storm]) drawSeries(_series[_storm]);
        });
        var rmwCnnBtn = document.getElementById('exp-rmwcnn-btn');
        if (rmwCnnBtn) rmwCnnBtn.addEventListener('click', function () {
            _showRmwCnn = !_showRmwCnn;
            _setPref('tcatlas.exp.rmwcnn', _showRmwCnn);
            track(M.key + '_rmw_cnn_test', { on: _showRmwCnn });
            rmwCnnBtn.classList.toggle('active', _showRmwCnn);
            if (_storm && _series[_storm]) drawSeries(_series[_storm]);
        });
        var compBtn = document.getElementById('exp-comp');
        if (compBtn) compBtn.addEventListener('click', function () {
            _showComp = !_showComp;
            track(M.key + '_comparators', { on: _showComp });
            compBtn.classList.toggle('active', _showComp);
            if (_storm && _series[_storm]) drawSeries(_series[_storm]);
        });
        var dlBtn = document.getElementById('exp-dl');
        if (dlBtn) dlBtn.addEventListener('click', function () {
            saveChartPng(dlBtn);
        });
        /* Plan view is a producer-rendered PNG on GCS (CORS origin:*), so
           download = fetch the blob and hand it to TCExport (the ONE save
           path — iOS-safe, share-sheet aware). */
        _root.querySelectorAll('.exp-plan-dl').forEach(function (pDl) { pDl.addEventListener('click', function () {
            var img = pDl.closest('.exp-plan-wrap').querySelector('img.exp-plan');
            if (!img || !img.src || !window.TCExport || !_storm) return;
            track(M.key + '_plan_download', { storm: _storm });
            pDl.disabled = true;
            var stamp = (_index && _index.generated || '').slice(0, 10);
            /* Normal caching: img.src is already displayed and its URL is
               stamped with the publish time, so the browser copy is exactly
               the bytes the user is looking at. no-store here re-downloaded
               the full ~0.9 MB PNG on every save.
               The retry is the safety net for a cache entry stored in
               no-CORS mode BEFORE the img gained crossorigin="anonymous"
               (every phone that loaded this page earlier has one). A plain
               fetch can be refused against such an entry; cache:'reload'
               forces a fresh CORS-mode request that cannot reuse it. */
            fetch(img.src)
                .catch(function () { return fetch(img.src, { cache: 'reload' }); })
                .then(function (r) {
                    if (!r.ok) throw new Error('HTTP ' + r.status);
                    return r.blob();
                })
                .then(function (b) {
                    /* TCExport.save(), NOT saveBlob(). saveBlob is the
                       low-level delivery step and returns FALSE when the
                       share sheet could not run -- on iOS the ~0.9 MB fetch
                       above routinely outlives the tap's transient user
                       activation, so share rejects with NotAllowedError.
                       This call site discarded that false and never showed
                       the fresh-tap overlay, so the button did nothing at all
                       on iPhone. save() owns the whole contract: desktop
                       anchor, touch share sheet, and the overlay fallback
                       whose Save button carries a brand-new activation.
                       Same silent-failure class as commit aa6f708c. */
                    return TCExport.save(b, 'TC-ATLAS_' + M.name + '_' + _storm +
                        '_planview' + (stamp ? '_' + stamp : '') + '.png');
                })
                .catch(function (e) {
                    /* Never swallow silently -- a dead save button with no
                       trace is what made this bug survive two audits. */
                    if (window.console) console.warn(M.name + ' plan save failed', e);
                })
                .then(function () { pDl.disabled = false; });
        }); });
        var planBtn = document.getElementById('exp-plan-btn');
        if (planBtn) planBtn.addEventListener('click', function () {
            _showPlan = !_showPlan;
            _setPref('tcatlas.exp.plan', _showPlan);
            track(M.key + '_plan_view', { on: _showPlan });
            planBtn.classList.toggle('active', _showPlan);
            planBtn.setAttribute('aria-pressed', _showPlan);
            var box = document.getElementById('exp-planbox-wrap');
            if (box) box.style.display = _showPlan ? 'block' : 'none';
        });
        _root.querySelectorAll('.exp-range[data-h]').forEach(function (b) {
            b.addEventListener('click', function () {
                _rangeH = parseInt(b.getAttribute('data-h'), 10);
                track(M.key + '_range', { hours: _rangeH || 'lifetime' });
                _root.querySelectorAll('.exp-range[data-h]').forEach(
                    function (o) { o.classList.toggle('active', o === b); });
                /* Data already spans the full lifetime — a range change is a
                   pure client-side x-axis relayout, no refetch. */
                if (_storm && _series[_storm]) applyRange(_series[_storm]);
            });
        });
        var sel = storms.filter(function (s) { return !s.excluded; });
        var known = sel.concat(arch.filter(function (s) {
            return !s.excluded; }));
        /* Every listed storm can be excluded — e.g. only West Pacific
           systems are active and this model isn't validated there. Nothing
           is selectable then, and known[0] would throw. */
        if (known.length) {
            var want = _storm &&
                known.some(function (s) { return s.atcf === _storm; })
                ? _storm : known[0].atcf;
            selectStorm(want);
        }
        stampChipIntensities(sel);
    }

    /* Archived storms live under the season prefix; live ones under the
       real-time prefix. Everything downstream is prefix-agnostic.
       Returns a bucket-relative path -- fetchJson() picks CDN vs GCS. */
    function seriesPath(atcf) {
        return (_archSet[atcf] ? ARCH_PREFIX : PREFIX) +
            '/' + M.file + atcf + '.json' + runTag(!!_archSet[atcf]);
    }

    /* The run a storm's files belong to, as a query tag: the chain uploads every per-storm file BEFORE the index that
       names the run, so index.generated keys one immutable set. A new run = a new URL, so neither the browser nor the
       Cloudflare edge (which caches only tagged ghostb-rt / irstrips .json) can hand out the previous run's numbers. */
    function runTag(arch) {
        var gen = arch ? (_archIndex && _archIndex.generated) : (_index && _index.generated);
        return gen ? '?t=' + encodeURIComponent(gen) : '';
    }

    /* Fill each storm chip with its latest GHOST intensity + category. Also
       warms the _series cache, so switching storms is instant afterwards. */
    function stampChipIntensities(storms) {
        storms.forEach(function (s) {
            var p = _series[s.atcf]
                ? Promise.resolve(_series[s.atcf])
                : fetchJson(PREFIX + '/' + M.file + s.atcf + '.json' + runTag(false))
                    .then(function (j) { _series[s.atcf] = j; return j; });
            p.then(function (j) {
                var em = document.getElementById('exp-int-' + s.atcf);
                if (!em) return;
                if (M.panels.tilt) {
                    /* Structure chip: latest tilt, or the scope reason. */
                    var tfr = j.frames || [];
                    var lt = lastFiniteFrame(tfr, 'tilt_mag_km');
                    var lastF = tfr[tfr.length - 1];
                    em.innerHTML = lt && lastF && lastF.in_scope
                        ? Math.round(lt.v) + ' km tilt'
                        : (lt ? Math.round(lt.v) + ' km (gated now)'
                              : 'outside validity');
                    return;
                }
                var lf = currentValue(j.frames || [], 'vmax_kt', s.atcf);
                if (!lf) return;
                var lp = M.headline === 'pmin_hpa'
                    ? currentValue(j.frames || [], 'pmin_hpa', s.atcf) : null;
                /* No current estimate: say so rather than stamping the last
                   one (and its category) on the chip as if it were live. */
                if (lf.stale) {
                    em.innerHTML = lf.notTc ? 'not a tropical cyclone'
                        : (lp && !lp.stale
                            ? Math.round(lp.v) + ' hPa · wind abstains'
                            : 'no current estimate');
                    return;
                }
                if (lp && lp.stale) lp = null;
                var cat = windToCategory(lf.v);
                /* Pressure-first models lead with pressure; the wind is
                   still shown (it carries the category) but second. */
                em.innerHTML = '<i style="background:' + SS_COLORS[cat] +
                    '"></i>' + (lp
                        ? Math.round(lp.v) + ' hPa · ' + Math.round(lf.v) + ' kt'
                        : Math.round(lf.v) + ' kt · ' + categoryShort(cat));
            }).catch(function () {});
        });
    }

    function bindRefresh() {
        var a = document.getElementById('exp-refresh');
        if (a) a.addEventListener('click', function (e) {
            e.preventDefault();
            _series = {};
            loadIndex();
        });
    }

    function selectStorm(atcf) {
        _hmT = null; _envShear = null;
        if (_storm && _storm !== atcf) track(M.key + '_storm_select', { storm: atcf });
        _storm = atcf;
        _root.querySelectorAll('.exp-chip').forEach(function (c) {
            c.classList.toggle('active', c.getAttribute('data-atcf') === atcf);
        });
        /* Keep the archive dropdown in sync: the trigger names the archived
           storm being viewed, or reverts to the browse label for a live
           one; the menu marks the active row. */
        var ddLbl = document.getElementById('exp-archdd-lbl');
        if (ddLbl) {
            if (_archSet[atcf]) {
                var row = ((_archIndex && _archIndex.storms) || [])
                    .filter(function (s) { return s.atcf === atcf; })[0];
                ddLbl.textContent = 'Archive: ' +
                    ((row && row.name) || atcf) + ' (' + atcf + ')';
            } else {
                ddLbl.textContent =
                    ((_archIndex && _archIndex.year) || '') +
                    ' season archive · ' +
                    (((_archIndex && _archIndex.storms) || []).length) +
                    ' storms';
            }
            _root.querySelectorAll('.exp-archdd-item').forEach(function (it) {
                it.classList.toggle('active',
                    it.getAttribute('data-atcf') === atcf);
            });
        }
        ['exp-plan', 'exp-planbox-img'].forEach(function (imgId) {   // the fallback image and the toggled panel
            var img = document.getElementById(imgId);
            if (!img) return;
            var gen = _archSet[atcf]
                ? (_archIndex && _archIndex.generated)
                : (_index && _index.generated);
            var planPath = (_archSet[atcf] ? ARCH_PREFIX : PREFIX) +
                '/' + M.file + atcf + '_plan.png?t=' +
                encodeURIComponent(gen || Date.now());
            /* Same CDN-first/GCS-fallback contract as fetchJson, but an <img>
               can only express it through onerror. Guarded so a failing GCS
               copy can't loop: the handler clears itself before retrying. */
            img.onerror = function () {
                img.onerror = null;
                img.src = GCS_BASE + planPath;
            };
            img.src = CDN_BASE + planPath;
        });
        var p = _series[atcf]
            ? Promise.resolve(_series[atcf])
            : fetchJson(seriesPath(atcf))
                .then(function (j) { _series[atcf] = j; return j; });
        if (M.key === 'blend') {
            loadRmwHybrid(atcf).then(function (h) {
                if (!h || _storm !== atcf || !_series[atcf]) return;
                renderTiles(_series[atcf]);
                if (_strip && _strip.atcf === atcf && seedRmwHybrid(_strip)) drawStripFrame(_strip.idx);
                if (typeof Plotly !== 'undefined') drawSeries(_series[atcf]);
            });
        }
        Promise.all([p, ensurePlotly()]).then(function (res) {
            if (_storm !== atcf) return;
            renderTiles(res[0]);
            drawSeries(res[0]);
            setupFrameViewer(res[0]);
            if (_showTrack) drawTrack(res[0]);
            if (_showDist) drawDist(res[0]);
            if (_showShap) drawShap(res[0]);
            _whyIdx = null;
            if (_showWhy) drawWhy(res[0]);
        }).catch(function () {
            var el = document.getElementById('exp-plot');
            if (el) el.innerHTML =
                '<div class="exp-empty">Failed to load ' + atcf + ' data.</div>';
        });
    }

    /* Chart → PNG through TCExport (the ONE save path — iOS-safe, share-
       sheet aware). Same recipe as the Seasonal panels: force an opaque
       background matching the current viewing theme (else the transparent
       paper exports as a see-through PNG), snapshot, then redraw to restore
       the live transparent styling. */
    function saveChartPng(btn) {
        track(M.key + '_download_png', { storm: _storm || 'none' });
        var el = document.getElementById('exp-plot');
        if (!el || typeof Plotly === 'undefined' || !window.TCExport) return;
        if (!_storm || !_series[_storm]) return;
        var j = _series[_storm];
        var fr = j.frames || [];
        var stamp = fr.length
            ? fr[fr.length - 1].t.slice(0, 16).replace(/[:T-]/g, '')
            : new Date().toISOString().slice(0, 16).replace(/[:T-]/g, '');
        var dark = document.documentElement.getAttribute('data-theme') === 'dark';
        var bg = dark ? '#0d1117' : '#ffffff';
        if (btn) btn.disabled = true;
        var fg = dark ? '#94a3b8' : '#475569';
        var m = JSON.parse(JSON.stringify(el.layout.margin || {}));
        m.b = (m.b || 40) + 58;          // room for the footer band
        Plotly.relayout(el, {
            paper_bgcolor: bg, plot_bgcolor: bg, margin: m,
            images: [{
                source: 'tc-atlas-favicon-96.png',   // same-origin: no canvas taint
                xref: 'paper', yref: 'paper', x: 0, y: -0.085,
                sizex: 0.055, sizey: 0.055,
                xanchor: 'left', yanchor: 'top', layer: 'above'
            }],
            /* Concat, don't replace: the live layout carries the category
               labels from labelBands() and they should survive into the PNG. */
            annotations: (el.layout.annotations || []).concat([{
                xref: 'paper', yref: 'paper', x: 0.065, y: -0.085,
                xanchor: 'left', yanchor: 'top', showarrow: false,
                align: 'left',
                text: '<b>TC-ATLAS</b> &#183; tcatlas.org',
                font: { size: 12, color: fg }
            }, {
                xref: 'paper', yref: 'paper', x: 0.065, y: -0.135,
                xanchor: 'left', yanchor: 'top', showarrow: false,
                align: 'left',
                text: '<b style="color:#F47321">EXPERIMENTAL</b> &#183; ' + M.name + ' is ' +
                      'a research method (manuscript in preparation) ' +
                      '&#8212; <b>not an official forecast or ' +
                      'analysis</b>.<br>Recon-independent estimates from ' +
                      'infrared imagery + reanalysis environment. Contact the ' +
                      'author before citing or redistributing.',
                font: { size: 10, color: fg }
            }])
        })
            .then(function () {
                return TCExport.savePlotly(el,
                    'TC-ATLAS_' + M.name + '_' + _storm + '_' + stamp + '.png', {
                        format: 'png',
                        width: Math.max(el.clientWidth, 1400),
                        height: Math.max(el.clientHeight, 800),
                        scale: 2
                    });
            })
            .catch(function () {})
            .then(function () {
                if (btn) btn.disabled = false;
                // Restore the live (transparent) theme layout.
                if (_storm && _series[_storm]) drawSeries(_series[_storm]);
            });
    }

    /* Visible x-window for the current range button. Autorange y so a zoomed
       view isn't squashed by the full-lifetime extremes. */
    function applyRange(j) {
        var el = document.getElementById('exp-plot');
        var fr = (j && j.frames) || [];
        if (!el || !fr.length || typeof Plotly === 'undefined') return;
        var last = new Date(fr[fr.length - 1].t);
        var first = new Date(fr[0].t);
        var lo = _rangeH ? new Date(last.getTime() - _rangeH * 3600e3) : first;
        if (lo < first) lo = first;
        var rng = [lo.toISOString(), last.toISOString()];
        /* Strip any previously-painted bands BEFORE autoranging — shapes in
           data coords are included in Plotly's autorange, so stale bands
           would stretch the Vmax axis. paintBands() re-adds them clipped to
           the realised range once it is known. */
        /* The size panel is absent on pressure-only models, so read the
           realised layout rather than assuming three rows — relayouting a
           yaxis3 that doesn't exist would quietly conjure one. */
        var up = { shapes: [], annotations: [] };
        ['', '2', '3'].forEach(function (n) {
            if (!el.layout || !el.layout['yaxis' + n]) return;
            up['xaxis' + n + '.range'] = rng;
            up['yaxis' + n + '.autorange'] = true;
        });
        Plotly.relayout(el, up).then(function () {
            /* Range changes rebuild shapes from scratch (they were just
               cleared above): category bands on the intensity charts,
               validity shading on the tilt chart. */
            if (M.panels.tilt) paintScopeBands(el, j);
            else paintBands(el);
        });
    }

    /* Saffir-Simpson category bands + "TS / Cat 1 / …" labels on the Vmax
       panel. Must run AFTER autorange settles: the realised y-range is read
       back, frozen, and the bands are clipped to it so they can never expand
       the axis (a full-height C5 band would otherwise autorange Vmax to
       250 kt for every storm). Rebuilt on every range change. */
    function paintBands(el) {
        var fl = el._fullLayout;
        if (!fl || !fl.yaxis || !fl.yaxis.range) return;
        /* The bands are Saffir-Simpson WIND categories drawn on 'y'. When a
           pressure-only payload drops the wind panel, 'y' becomes the
           pressure axis and these would be nonsense (a 64-kt "Cat 1" band
           across 990 hPa). Only paint when the first panel really is wind. */
        if (!el._expFirstIsWind) return;
        var yr = fl.yaxis.range.slice();
        var y0 = yr[0], y1 = yr[1];
        var dark = document.documentElement.getAttribute('data-theme') === 'dark';
        var fg = dark ? '#94a3b8' : '#64748b';
        var shapes = [], ann = [];
        SS_BANDS.forEach(function (b) {
            if (b.hi <= y0 || b.lo >= y1) return;
            shapes.push({
                type: 'rect', xref: 'x domain', yref: 'y', x0: 0, x1: 1,
                y0: Math.max(b.lo, y0), y1: Math.min(b.hi, y1),
                fillcolor: hexToRgba(SS_COLORS[b.k], dark ? 0.10 : 0.08),
                line: { width: 0 }, layer: 'below'
            });
            if (b.lo < y1 - (y1 - y0) * 0.05) ann.push({
                xref: 'x domain', yref: 'y', x: 0.994,
                y: Math.max(b.lo, y0), xanchor: 'right', yanchor: 'bottom',
                showarrow: false, text: categoryShort(b.k),
                font: { size: 9, color: fg }, opacity: 0.9
            });
        });
        Plotly.relayout(el, {
            'yaxis.range': yr, 'yaxis.autorange': false,
            shapes: shapes, annotations: ann
        });
    }

    /* ---------------- latest-estimate stat tiles ---------------- */

    function renderTiles(j) {
        if (M.panels.tilt) return renderTiltTiles(j);
        var box = document.getElementById('exp-tiles');
        if (!box) return;
        var fr = j.frames || [];
        var v = currentValue(fr, 'vmax_kt', j.storm);
        var p = currentValue(fr, 'pmin_hpa', j.storm);
        var r = currentValue(fr, 'rmw_km', j.storm);
        /* A quantity the model has stopped estimating: no number, category,
           trend or interval — the reason and the dated last estimate. */
        function staleTile(label, c, unit, extra) {
            return '<div class="exp-tile exp-tile-stale">' +
                '<div class="exp-tile-k">' + label + '</div>' +
                '<div class="exp-tile-v">—</div>' +
                '<div class="exp-tile-d">' + c.reason + '</div>' +
                '<div class="exp-tile-sub">last estimate ' + Math.round(c.v) +
                ' ' + unit + ' at ' + fmtTime(c.t) + '</div>' + (extra || '') + '</div>';
        }
        /* A pressure-only payload is legitimate, not a failed run: FPM's
           derived wind is withheld in basins where the weak gate hands the
           storm to a major-hurricane arm. Bail only if the profile's OWN
           headline quantity is missing. */
        if (!(M.headline === 'pmin_hpa' ? p : v)) { box.innerHTML = ''; return; }

        /* Trend line: arrow + delta, tinted by strengthening vs weakening
           (falling pressure and contracting RMW both read as strengthening).
           Deltas inside the noise deadband stay neutral so a −1 hPa wiggle
           doesn't wear a bold trend color. */
        var DEADBAND = { kt: 5, hPa: 3, km: 5 };
        function deltaLine(tr, unit, dp, strongerWhenUp) {
            if (!tr) return '<div class="exp-tile-d">— <span class="exp-tile-sub">' +
                '(needs 24 h of history)</span></div>';
            var up = tr.d >= 0;
            var stronger = strongerWhenUp ? up : !up;
            var cls = Math.abs(tr.d) < (DEADBAND[unit] || 0)
                ? '' : (stronger ? 'exp-up' : 'exp-down');
            var arrow = up ? '▲' : '▼';
            var hLbl = Math.abs(tr.h - 24) < 1.5 ? '24 h' : Math.round(tr.h) + ' h';
            return '<div class="exp-tile-d"><span class="' + cls + '">' + arrow +
                ' ' + fmtSigned(tr.d, dp) + ' ' + unit + '</span> over ' + hLbl +
                '</div>';
        }

        /* Tile uncertainty = "typical error ±X": half the interquartile
           range of held-out (best track − model) errors at this estimate.
           Spread only, centered on the model output — the old "IQR lo–hi"
           added the errors' offset too, so at the extremes it sat entirely
           beside the estimate (Champi 893 hPa, IQR 896–908), and the model
           output is what the tile publishes (author, 2026-10-20). */
        var tv = trend24(fr, 'vmax_kt');
        var tp = trend24(fr, 'pmin_hpa');
        var trm = trend24(fr, 'rmw_km');
        var cat = windToCategory(v && v.v);
        var asOf = v
            ? '<div class="exp-tile-sub">' + tileAt(v, fr) + '</div>' : '';
        /* Archived storms open on their last frame, usually the decay: a link to the peak ("so far" while live). Not
           shown when the latest estimate IS the peak. */
        var pk = peakFrame(fr);
        var peakLine = (pk && v && pk.t !== v.t)
            ? '<div class="exp-tile-sub"><a href="#" id="exp-peak" title="Show the image and the numbers at the peak">' +
              (_archSet[j.storm] ? 'Peak ' : 'Peak so far ') + Math.round(pk.vmax_kt) + ' kt \u00b7 ' +
              pk.t.slice(5, 16).replace('T', ' ') + 'Z</a></div>'
            : '';
        box.onclick = function (e) {
            if (!e.target.closest || !e.target.closest('#exp-peak')) return;
            e.preventDefault();
            seekToPeak(j, pk);
        };

        /* No wind in the payload -> no wind tile. See the headline guard
           above: this is a withheld quantity, not a broken feed. */
        var windTile = !v ? '' : v.stale ? staleTile(M.name + ' max wind', v, 'kt', peakLine) :
            '<div class="exp-tile">' +
            '<div class="exp-tile-k">' + M.name + ' max wind' +
            (M.windIsDerived
                ? ' <span class="exp-tile-sub" title="Not a wind model — ' +
                  'this is the modeled pressure passed through a fitted ' +
                  'pressure–wind relationship">(derived)</span>'
                : '') + '</div>' +
            '<div class="exp-tile-v">' + Math.round(v.v) +
            ' <span class="exp-tile-u">kt</span>' +
            '<span class="exp-cat" style="background:' + SS_COLORS[cat] +
            ';color:' + catInk(cat) + '">' + categoryShort(cat) + '</span></div>' +
            deltaLine(tv, 'kt', 0, true) +
            (function () {
                var a = distErrAt(j, v.v, 25), b = distErrAt(j, v.v, 75);
                return (a !== null && b !== null)
                    ? '<div class="exp-tile-sub">typical error \u00b1' +
                      Math.round((b - a) / 2) + ' kt' +
                      ' <span title="Half the spread of the middle 50% of held-out errors ' +
                      'when the model gave a similar estimate (half the ' +
                      'interquartile range). A size of error, not a ' +
                      'correction: the number above is the model output.">\u24d8</span></div>'
                    : '';
            })() +
            /* NHC RI definition: ≥30 kt in 24 h (scaled to the true baseline). */
            (tv && tv.d * 24 / tv.h >= 30
                ? '<div class="exp-flag">Rapid intensification</div>'
                : (tv && tv.d * 24 / tv.h <= -30
                    ? '<div class="exp-flag down">Rapid weakening</div>' : '')) +
            /* Cat-5 saturation: the calibration chain tops out near
               150–155 kt (isotonic cap + handoff ramp; empirical max ever
               emitted 155.1 kt on held-out 2025). A flat, maxed-out value
               means "at or above the ceiling", not a measurement — and
               decays from saturation are invisible at first. */
            (M.saturates && v.v >= 145 && !isV61(j)
                ? '<div class="exp-tile-sub exp-ceil">near the model’s ' +
                  'saturation ceiling (~150–160 kt) — read as ' +
                  '“at least”, not a precise value</div>'
                : '') +
            asOf + peakLine + '</div>';

        var presTile = !p ? '' : p.stale ? staleTile(M.name + ' min pressure', p, 'hPa') :
            '<div class="exp-tile">' +
            '<div class="exp-tile-k">' + M.name + ' min pressure</div>' +
            '<div class="exp-tile-v">' + Math.round(p.v) +
            ' <span class="exp-tile-u">hPa</span></div>' +
            deltaLine(tp, 'hPa', 0, false) +
            (function () {
                var a = distErrAt(j, p.v, 25, 'pmin_dist'),
                    b = distErrAt(j, p.v, 75, 'pmin_dist');
                return (a !== null && b !== null)
                    ? '<div class="exp-tile-sub">typical error \u00b1' +
                      Math.round((b - a) / 2) + ' hPa' +
                      ' <span title="Half the spread of the middle 50% of held-out errors ' +
                      'when the model gave a similar estimate (half the ' +
                      'interquartile range). A size of error, not a ' +
                      'correction: the number above is the model output.">\u24d8</span></div>'
                    : '';
            })() +
            '<div class="exp-tile-sub">' + tileAt(p, fr) + '</div></div>';

        if (M.key === 'blend') {
            box.innerHTML = scorecardHtml(j, fr, v, p, r, trm, windTile, presTile);
            bindHowMade(j);
            return;
        }
        /* Lead with what the model actually predicts. */
        var html = (M.headline === 'pmin_hpa')
            ? presTile + windTile
            : windTile + presTile;

        if (r && r.stale && M.panels.rmw) {
            html += staleTile(M.name + ' eyewall radius (RMW)', r, 'km');
        } else if (r && M.panels.rmw) {
            var ph = lastFiniteFrame(fr, 'pinhole_prob');
            html +=
                '<div class="exp-tile">' +
                '<div class="exp-tile-k">' + M.name + ' eyewall radius (RMW)</div>' +
                '<div class="exp-tile-v">' + Math.round(r.v) +
                ' <span class="exp-tile-u">km</span></div>' +
                deltaLine(trm, 'km', 0, false) +
                ((ph && ph.v >= 0.10)
                    ? '<div class="exp-tile-sub">pinhole-eye probability ' +
                      Math.round(ph.v * 100) + '%</div>'
                    : '<div class="exp-tile-sub">at ' + r.t.slice(11, 16) +
                      'Z</div>') +
                '</div>';
        }

        /* Latest true best-track analysis + what GHOST said at that same
           time, so the "GHOST continues past the reference" caveat has a
           number. */
        var agT = j.agency || 'NHC';
        var fix = null;
        for (var i = fr.length - 1; i >= 0; i--) {
            if (fr[i].btk_is_fix && fr[i].btk_vmax_kt !== null &&
                fr[i].btk_vmax_kt !== undefined && isFinite(fr[i].btk_vmax_kt)) {
                fix = fr[i]; break;
            }
        }
        if (fix) {
            /* Age is measured against the newest frame the model published,
               whichever quantity that is — `v` is null on a pressure-only
               payload and dereferencing it here threw, which selectStorm's
               catch swallowed silently and took the whole chart with it. */
            var latest = fr[fr.length - 1];
            var ageH = latest
                ? (new Date(latest.t) - new Date(fix.t)) / 3.6e6 : 0;
            var gAt = (fix.vmax_kt !== null && isFinite(fix.vmax_kt))
                ? fix.vmax_kt : null;
            html +=
                '<div class="exp-tile">' +
                '<div class="exp-tile-k">Last ' + agT + ' analysis</div>' +
                '<div class="exp-tile-v">' + Math.round(fix.btk_vmax_kt) +
                ' <span class="exp-tile-u">kt</span></div>' +
                '<div class="exp-tile-d">at ' + fix.t.slice(11, 16) + 'Z · ' +
                (ageH >= 1 ? Math.round(ageH) + ' h ago' : 'current') + '</div>' +
                (gAt !== null
                    ? '<div class="exp-tile-sub">' + M.name + ' at that time: ' +
                      Math.round(gAt) + ' kt (' +
                      fmtSigned(gAt - fix.btk_vmax_kt, 0) + ')</div>' : '') +
                '</div>';
        }
        if (_archSet[j.storm]) {
            html = '<div class="exp-arch-note">Archived storm — ' +
                'retrospective ' + M.name + ' run over the completed lifetime; ' +
                '“latest” values are the storm’s final analysis.</div>' + html;
        }
        /* Out-of-validation basin: estimates ARE shown, but the disclaimer
           goes above the numbers, not in a footnote under them. */
        var prov = provisionalNote(j.storm, j);
        if (prov) {
            html = '<div class="exp-prov-note"><svg class="icon-inline" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m21.73 18-8-14a2 2 0 0 0-3.48 0l-8 14A2 2 0 0 0 4 21h16a2 2 0 0 0 1.73-3"/><path d="M12 9v4"/><path d="M12 17h.01"/></svg> ' + prov + '</div>' + html;
        }
        /* The producers stamp `model_version` / `model_version_note` into
           every payload (internal version strings: layer versions, member
           versions, cap rules). They used to be printed here verbatim;
           removed 2026-08-18 (author's call: version bookkeeping confuses
           readers). The stamps stay in the JSON for provenance -- read them
           there, not here. */
        box.innerHTML = html;
    }

    /* ---------------- GHOST v6.1 dashboard: scorecard + "how this number is made" ---------------- */

    function newsHtml() {
        if (!v61Page()) return '';
        try { if (localStorage.getItem(V61_NEWS_KEY) === '1') return ''; } catch (e) { /* storage unavailable: show it */ }
        return '<div class="exp-news" id="exp-news"><span class="exp-news-k">New</span><span><strong>GHOST v6.1</strong> ' +
            'is now the published GHOST. Three models read each infrared image — a tree model, an image model and, for ' +
            'pressure, a physics model — with observed sea-surface temperature and the GFS potential intensity. On ' +
            'aircraft-verified cases its wind error fell from 11.8 to 8.8 kt.</span>' +
            '<button class="exp-news-x" id="exp-news-x" aria-label="Dismiss">✕</button></div>';
    }

    /* The plan-view PNG is the dashboard's fallback image: shown only when a storm has no packed frames. */
    function showPlanFallback(on) {
        var w = document.getElementById('exp-plan-wrap');
        if (w && M.key === 'blend') w.style.display = on ? '' : 'none';
    }

    function shearText() {
        return _envShear ? ' · shear ' + Math.round(_envShear.kt) + ' kt' : '';
    }
    function noteShear(frames) {
        _envShear = null;
        for (var i = (frames || []).length - 1; i >= 0; i--) {
            var f = frames[i];
            if (f.shdc_kt != null && isFinite(f.shdc_kt)) { _envShear = { kt: f.shdc_kt, t: f.t }; break; }
        }
        var el = document.getElementById('exp-env-shear');
        if (el) el.textContent = shearText();
    }

    function srow(k, v, title) {
        return '<div class="exp-srow"' + (title ? ' title="' + title + '"' : '') + '><span class="exp-srow-k">' + k +
            '</span><span class="exp-srow-v">' + v + '</span></div>';
    }

    function scorecardHtml(j, fr, v, p, r, trm, windTile, presTile) {
        var html = '';
        if (_archSet[j.storm]) {
            html += '<div class="exp-arch-note">Archived storm — retrospective ' + M.name + ' run over the ' +
                'completed lifetime; “latest” values are the storm’s final analysis.</div>';
        }
        var prov = provisionalNote(j.storm, j);
        if (prov) html += '<div class="exp-prov-note"><svg class="icon-inline" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m21.73 18-8-14a2 2 0 0 0-3.48 0l-8 14A2 2 0 0 0 4 21h16a2 2 0 0 0 1.73-3"/><path d="M12 9v4"/><path d="M12 17h.01"/></svg> ' + prov + '</div>';
        html += '<div class="exp-score-top">' + windTile + presTile + '</div>';
        if (isV61(j)) html += '<div class="exp-hm" id="exp-howmade">' + howMadeHtml(j) + '</div>';
        var rows = [];
        var agT = j.agency || 'NHC', fix = null;
        for (var i = fr.length - 1; i >= 0; i--) {
            if (fr[i].btk_is_fix && fr[i].btk_vmax_kt != null && isFinite(fr[i].btk_vmax_kt)) { fix = fr[i]; break; }
        }
        if (fix) {
            rows.push(srow('Last ' + agT + ' analysis', Math.round(fix.btk_vmax_kt) + ' kt · ' +
                fix.t.slice(11, 16) + 'Z' + (fix.vmax_kt != null && isFinite(fix.vmax_kt)
                    ? ' · ' + M.name + ' then ' + Math.round(fix.vmax_kt) + ' (' +
                      fmtSigned(fix.vmax_kt - fix.btk_vmax_kt, 0) + ')' : '')));
        }
        var comp = j.comparators || {}, cs = [], ct = [];
        Object.keys(comp).forEach(function (name) {
            var rr = (comp[name] || []).filter(function (x) { return x.vmax_kt != null; });
            if (!rr.length) return;
            var last = rr[rr.length - 1];
            cs.push(name.replace(' (DVTS)', '') + ' ' + Math.round(last.vmax_kt));
            ct.push(name + ' ' + Math.round(last.vmax_kt) + ' kt at ' + last.t.slice(5, 16).replace('T', ' ') + 'Z');
        });
        if (cs.length) rows.push(srow('Other satellite methods', cs.join(' · ') + ' kt', ct.join('; ')));
        var sar = (j.sar || []).filter(function (x) { return x.sfc_kt != null; });
        if (sar.length) {
            var sl = sar[sar.length - 1];
            rows.push(srow('SAR surface wind', Math.round(sl.sfc_kt) + ' kt · ' + sl.t.slice(5, 16).replace('T', ' ') +
                'Z', sl.mission || ''));
        }
        var rec = (j.recon || []).filter(function (x) { return x.vmax_sfc_kt != null; });
        if (rec.length) {
            var rl = rec[rec.length - 1];
            rows.push(srow('Aircraft', Math.round(rl.vmax_sfc_kt) + ' kt' + (rl.pmin_hpa != null
                ? ' / ' + Math.round(rl.pmin_hpa) + ' hPa' : '') + ' · ' + rl.t.slice(5, 16).replace('T', ' ') + 'Z'));
        }
        var hNow = rmwHybridAt(j.storm, (fr.length ? fr[fr.length - 1].t : ''));
        if (hNow && M.panels.rmw) {
            rows.push(srow('Eyewall radius', rmwHybridTxt(hNow), 'GHOST\u2019s radius of maximum wind at ' +
                hNow.t.slice(11, 16) + 'Z: the image CNN where GHOST is at least 64 kt (10th\u201390th percentile in ' +
                'brackets), the Stage-1 model below'));
        } else if (r && M.panels.rmw) {
            if (r.stale) {
                rows.push(srow('Eyewall radius', '— (last ' + Math.round(r.v) + ' km at ' + fmtTime(r.t) + ')'));
            } else {
                var ph = lastFiniteFrame(fr, 'pinhole_prob');
                rows.push(srow('Eyewall radius', Math.round(r.v) + ' km' +
                    (trm ? ' · ' + fmtSigned(trm.d, 0) + ' km / ' + Math.round(trm.h) + ' h' : '') +
                    (ph && ph.v >= 0.10 ? ' · pinhole eye ' + Math.round(ph.v * 100) + '%' : '')));
            }
        }
        if (isV61(j)) {
            var lv = null;
            for (var k = fr.length - 1; k >= 0; k--) { if (fr[k].pi_kt != null || fr[k].sst_c != null) { lv = fr[k]; break; } }
            if (lv) {
                rows.push(srow('Environment', (lv.pi_kt != null ? 'potential intensity ' + Math.round(lv.pi_kt) + ' kt' : '') +
                    (lv.pi_kt != null && lv.sst_c != null ? ' · ' : '') +
                    (lv.sst_c != null ? 'SST ' + lv.sst_c.toFixed(1) + ' °C' : '') +
                    '<span id="exp-env-shear">' + shearText() + '</span>',
                    'The inputs GHOST v6.1 used at ' + lv.t.slice(11, 16) + 'Z: potential intensity from the GFS ' +
                    '(thermodynamic, Bister–Emanuel), sea-surface temperature from NOAA OISST; shear from TILT-RF’s ' +
                    'deep-layer analysis'));
            }
        }
        if (rows.length) html += '<div class="exp-score-list">' + rows.join('') + '</div>';
        return html;
    }

    function pctTxt(w) { return Math.round(w * 100) + '%'; }
    function hmRow(lbl, res, segs, eq, adj) {
        var bar = segs ? '<div class="exp-hm-bar" aria-hidden="true">' + segs.map(function (s) {
            return '<span style="width:' + (s[1] * 100).toFixed(1) + '%;background:' + MEMBER[s[0]].col + '" title="' +
                MEMBER[s[0]].name + ' ' + pctTxt(s[1]) + '"></span>';
        }).join('') + '</div>' : '';
        return '<div class="exp-hm-row"><div class="exp-hm-lbl">' + lbl + ' <b>' + res + '</b></div>' + bar +
            (eq ? '<div class="exp-hm-eq">' + eq + '</div>' : '') + (adj || '') + '</div>';
    }
    function mtxt(k, x, w) {
        return '<span class="exp-hm-m" style="--mc:' + MEMBER[k].col + '" title="' + MEMBER[k].desc + '">' +
            MEMBER[k].name + ' ' + Math.round(x) +
            (w != null ? ' × ' + w + '%' : '') + '</span>';
    }
    /* The arithmetic is exact: the payload carries the members, the tree's wind weight (w_tree), the mixes before the
       pressure-wind step (vmax_mix_kt) and before the guard / bound (pmin_blend_hpa), all from the same v61_core call
       that produced the published value. */
    function howMadeHtml(j) {
        var fr = j.frames || [], f = null, i;
        if (_hmT) { for (i = 0; i < fr.length; i++) if (fr[i].t === _hmT) { f = fr[i]; break; } }
        if (!f) { for (i = fr.length - 1; i >= 0; i--) if (fr[i].vmax_kt != null || fr[i].pmin_hpa != null) { f = fr[i]; break; } }
        if (!f) return '';
        var html = '<div class="exp-hm-h"><span>How this number is made</span><span class="exp-hm-t">at ' +
            f.t.slice(5, 16).replace('T', ' ') + 'Z' + (_hmT ? ' · <a href="#" id="exp-hm-latest">back to latest</a>' : '') +
            '</span></div>';
        if (f.vmax_kt != null) {
            var tv = f.ghost_vmax_kt, iv = f.vit_vmax_kt, wt = f.w_tree, segs = null, eq = '';
            if (f.inland) {
                var w0 = lastWaterWind(fr, f.t);
                eq = 'center over land: the wind decays from the last over-water estimate' +
                    (w0 ? ' (' + Math.round(w0.v) + ' kt at ' + w0.t.slice(11, 16) + 'Z)' : '') +
                    ', faster the more of the storm\u2019s core is over land';
            } else if (tv != null && iv != null && wt != null) {
                segs = [['tree', wt], ['img', 1 - wt]];
                var pT = Math.round(wt * 100);              // shares shown as whole percent that sum to 100
                eq = mtxt('tree', tv, pT) + ' + ' + mtxt('img', iv, 100 - pT);
            } else if (tv != null) {
                segs = [['tree', 1]]; eq = mtxt('tree', tv, null) + ' (no image-model read at this time)';
            } else if (f.vmax_filled) {
                eq = 'no usable tree-model read at this time: estimated from the pressure';
            }
            var mix = f.vmax_mix_kt, adj = '';
            if (!f.inland && mix != null && Math.abs(f.vmax_kt - mix) >= 0.5) {
                adj = '<div class="exp-hm-adj">then drawn toward the wind implied by the pressure: ' +
                    fmtSigned(f.vmax_kt - mix, 0) + ' kt</div>';
            }
            html += hmRow('Wind', Math.round(f.vmax_kt) + ' kt', segs, eq, adj);
        }
        if (f.pmin_hpa != null) {
            var fp = f.fpm_pmin_hpa, tp = f.tree_pmin_hpa, vp = f.vit_pmin_hpa, gp = f.pmin_image_hpa, sp = null, eqp = '';
            if (fp != null && gp != null && tp != null && vp != null) {
                sp = [['phys', 0.5], ['tree', 0.25], ['img', 0.25]];
                eqp = mtxt('phys', fp, 50) + ' + ' + mtxt('tree', tp, 25) + ' + ' + mtxt('img', vp, 25);
            } else if (fp != null && gp != null) {
                var k2 = (tp != null) ? 'tree' : 'img', x2 = (tp != null) ? tp : vp;
                sp = [['phys', 0.5], [k2, 0.5]];
                eqp = mtxt('phys', fp, 50) + ' + ' + mtxt(k2, x2, 50);
            } else if (fp != null) {
                eqp = mtxt('phys', fp, null) + ', with the image models’ last estimate carried (fading over 6 h)';
            } else if (gp != null) {
                eqp = 'image models only: ' + (tp != null ? mtxt('tree', tp, null) : '') +
                    (tp != null && vp != null ? ' and ' : '') + (vp != null ? mtxt('img', vp, null) : '');
            }
            var bl = f.pmin_blend_hpa, adjp = '';
            if (bl != null && Math.abs(f.pmin_hpa - bl) >= 0.5) {
                adjp = '<div class="exp-hm-adj">then ' + (f.dp1 ? 'deepened to match the wind (wind–pressure check)'
                    : f.pmin_bounded ? 'kept 1 hPa below the environmental pressure' : 'adjusted by the consistency checks') +
                    ': ' + fmtSigned(f.pmin_hpa - bl, 0) + ' hPa</div>';
            }
            html += hmRow('Pressure', Math.round(f.pmin_hpa) + ' hPa', sp, eqp, adjp);
        }
        return html + '<div class="exp-hm-key">' + ['phys', 'tree', 'img'].map(function (k) {
            return '<span title="' + MEMBER[k].desc + '"><i style="background:' + MEMBER[k].col + '"></i>' +
                MEMBER[k].name + '</span>';
        }).join('') + '</div>' +
            /* hover does not exist on phones: the same three sentences behind a tap */
            '<details class="exp-hm-what"><summary>What are these models?</summary><ul>' +
            ['phys', 'tree', 'img'].map(function (k) {
                return '<li><b style="color:' + MEMBER[k].col + '">' + MEMBER[k].name + '</b> \u2014 ' + MEMBER[k].desc +
                    '</li>';
            }).join('') + '</ul></details>';
    }
    function renderHowMade(j) {
        var el = document.getElementById('exp-howmade');
        if (!el) return;
        el.innerHTML = howMadeHtml(j);
        bindHowMade(j);
    }
    function bindHowMade(j) {
        var a = document.getElementById('exp-hm-latest');
        if (a) a.addEventListener('click', function (e) {
            e.preventDefault();
            _hmT = null;
            if (_strip && _strip.atcf === j.storm) seekStrip(_strip.i1);
            renderHowMade(j);
        });
    }
    /* Jump to the peak: seek the image to the first infrared frame at or after it, and onFrameChange then puts the
       scorecard on the peak frame itself. With no image there (no strips, or none within 45 min) the scorecard alone
       moves. */
    function seekToPeak(j, pk) {
        if (!pk) return;
        track(M.key + '_peak_seek', { storm: j.storm });
        var tms = new Date(pk.t).getTime();
        if (_strip && _strip.atcf === j.storm) {
            for (var i = _strip.i0; i <= _strip.i1; i++) {
                var d = new Date(_strip.meta.times[i]).getTime() - tms;
                if (d < 0) continue;
                if (d <= 45 * 60e3) {
                    stopStripPlay();
                    seekStrip(i);
                    var box = document.getElementById('exp-frames');
                    if (box) box.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
                    return;
                }
                break;
            }
        }
        if (M.key === 'blend' && isV61(j)) { _hmT = pk.t; renderHowMade(j); }
    }

    /* The scorecard follows the image: scrubbing the frame viewer (or clicking the chart, which seeks it) selects the
       latest published frame at or before that image. */
    function onFrameChange(t, atLatest) {
        if (M.key !== 'blend' || !_storm) return;
        var j = _series[_storm];
        if (!isV61(j)) return;
        var fr = j.frames || [], best = null;
        for (var i = 0; i < fr.length; i++) {
            if (fr[i].t > t) break;
            if (fr[i].vmax_kt != null || fr[i].pmin_hpa != null) best = fr[i];
        }
        var nt = (atLatest || !best) ? null : best.t;
        if (nt === _hmT) return;
        _hmT = nt;
        renderHowMade(j);
    }

    /* GHOST v6.1's three member models on the chart: hidden until asked for (click the legend), one legend entry per
       model toggling its wind and pressure lines together. */
    function membersV61(fr, t, col, traces) {
        [{ f: 'fpm_pmin_hpa', k: 'phys', ax: 'y2', u: ' hPa' },
         { f: 'tree_pmin_hpa', k: 'tree', ax: 'y2', u: ' hPa' },
         { f: 'vit_pmin_hpa', k: 'img', ax: 'y2', u: ' hPa' },
         { f: 'ghost_vmax_kt', k: 'tree', ax: 'y', u: ' kt' },
         { f: 'vit_vmax_kt', k: 'img', ax: 'y', u: ' kt' }
        ].forEach(function (s) {
            if (!fr.some(function (r) { return r[s.f] != null; })) return;
            var first = !traces.some(function (tr) { return tr && tr.legendgroup === 'm-' + s.k; });
            traces.push({
                x: t, y: col(s.f), name: MEMBER[s.k].name, yaxis: s.ax, xaxis: s.ax === 'y' ? 'x' : 'x2',
                mode: 'lines', legendgroup: 'm-' + s.k, showlegend: first, visible: 'legendonly',
                line: { width: 1.3, color: MEMBER[s.k].col, dash: 'dot' }, connectgaps: false,
                hovertemplate: '%{y:.0f}' + s.u + ' — ' + MEMBER[s.k].name + '<extra></extra>'
            });
        });
    }

    /* ---------------- Summary card: the dashboard as one PNG ---------------- */
    /* The Summary button exports what the dashboard shows (PI 10-22): the infrared frame on screen with its overlays, beside
       the scorecard for that time -- wind and pressure, how the number is made (v6.1), comparisons and environment -- with
       the site's branding and disclaimer, through TCExport (the one save path). Without packed frames the button is not
       shown; the plan-view fallback keeps its own Download. */
    var CARD_FONT = '-apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, Helvetica, Arial, sans-serif';
    function cardText(ctx, s, x, y, size, color, weight, align) {
        ctx.font = (weight || 400) + ' ' + size + 'px ' + CARD_FONT;
        ctx.fillStyle = color;
        ctx.textAlign = align || 'left';
        ctx.textBaseline = 'alphabetic';
        ctx.fillText(s, x, y);
        return ctx.measureText(s).width;
    }
    function cardWrap(ctx, s, x, y, maxW, size, color, weight, lh) {
        ctx.font = (weight || 400) + ' ' + size + 'px ' + CARD_FONT;
        var words = String(s).split(' '), line = '', yy = y;
        for (var i = 0; i < words.length; i++) {
            var test = line ? line + ' ' + words[i] : words[i];
            if (ctx.measureText(test).width > maxW && line) {
                cardText(ctx, line, x, yy, size, color, weight); line = words[i]; yy += lh;
            } else line = test;
        }
        if (line) cardText(ctx, line, x, yy, size, color, weight);
        return yy + lh;
    }
    function cardRound(ctx, x, y, w, h, r, fill, stroke) {
        ctx.beginPath();
        ctx.moveTo(x + r, y); ctx.arcTo(x + w, y, x + w, y + h, r); ctx.arcTo(x + w, y + h, x, y + h, r);
        ctx.arcTo(x, y + h, x, y, r); ctx.arcTo(x, y, x + w, y, r); ctx.closePath();
        if (fill) { ctx.fillStyle = fill; ctx.fill(); }
        if (stroke) { ctx.strokeStyle = stroke; ctx.lineWidth = 1; ctx.stroke(); }
    }
    /* word-wrap where the first line is narrower than the rest (the footer's text runs on after "EXPERIMENTAL") */
    function cardFootLines(ctx, s, w1, w2, size, weight) {
        ctx.font = (weight || 400) + ' ' + size + 'px ' + CARD_FONT;
        var words = String(s).split(' '), out = [], ln = '';
        for (var i = 0; i < words.length; i++) {
            var test = ln ? ln + ' ' + words[i] : words[i];
            if (ctx.measureText(test).width > (out.length ? w2 : w1) && ln) { out.push(ln); ln = words[i]; } else ln = test;
        }
        if (ln) out.push(ln);
        return out;
    }
    /* The Summary card's recent evolution (PI 10-23: "a trace of the recent intensity evolution"). It shows the
       published wind and pressure over the 48 h up to the image, with the agency's analyses as dots joined by a dashed
       line. Two panels share one time axis, never a dual axis. The styling follows the page's chart: the model's
       color, the agency in dashed gray, pressure upright, and filled winds dashed. Returns false when fewer than
       two frames exist. */
    function cardTrend(ctx, x, y, w, h, j, tImg, c) {
        var tE = Date.parse(tImg), all = j.frames || [], fr = [], i;
        for (i = 0; i < all.length; i++) {
            var ms = Date.parse(all[i].t);
            if (ms <= tE && ms >= tE - 48 * 3.6e6) fr.push({ ms: ms, f: all[i] });
        }
        if (fr.filter(function (r) { return r.f.vmax_kt != null; }).length < 2) return false;
        var t0 = fr[0].ms, span = Math.max(tE - t0, 3.6e6), hrs = Math.round(span / 3.6e6);
        var fx = fr.filter(function (r) { return r.f.btk_is_fix && (r.f.btk_vmax_kt != null || r.f.btk_mslp_hpa != null); });
        var anyFill = fr.some(function (r) { return r.f.vmax_filled && r.f.vmax_kt != null; });
        cardRound(ctx, x, y, w, h, 10, c.card, c.line);
        cardText(ctx, hrs >= 47 ? 'Last 48 hours' : 'Last ' + hrs + ' hours', x + 14, y + 24, 14, c.fg, 700);
        var keys = [['line', c.model, c.mName]];
        if (fx.length) keys.push(['dot', c.bt, c.agency + ' analysis']);
        if (anyFill) keys.push(['dash', c.model, 'filled']);
        ctx.font = '400 12px ' + CARD_FONT;
        var kw = 0;
        keys.forEach(function (k) { kw += 24 + ctx.measureText(k[2]).width + 12; });
        var kx = x + w - 14 - kw + 12, ky = y + 20;
        keys.forEach(function (k) {
            ctx.save(); ctx.strokeStyle = k[1]; ctx.fillStyle = k[1]; ctx.lineWidth = 2.2;
            if (k[0] === 'dot') {
                ctx.setLineDash([3, 3]); ctx.lineWidth = 1.2;
                ctx.beginPath(); ctx.moveTo(kx, ky); ctx.lineTo(kx + 18, ky); ctx.stroke();
                ctx.beginPath(); ctx.arc(kx + 9, ky, 3, 0, 2 * Math.PI); ctx.fill();
            } else {
                if (k[0] === 'dash') ctx.setLineDash([4, 3]);
                ctx.beginPath(); ctx.moveTo(kx, ky); ctx.lineTo(kx + 18, ky); ctx.stroke();
            }
            ctx.restore();
            kx += 24 + cardText(ctx, k[2], kx + 24, ky + 4, 12, c.fg2, 400) + 12;
        });
        var PL = x + 60, PR = x + w - 32, top = y + 38, bot = y + h - 24, gap = 16;
        var hv = Math.round((bot - top - gap) * 0.55), hp = bot - top - gap - hv, p0 = top + hv + gap;
        var X = function (ms) { return PL + (ms - t0) / span * (PR - PL); };
        function rng(vals, minSpan) {
            vals = vals.filter(function (v) { return v != null && isFinite(v); });
            if (!vals.length) return null;
            var lo = Math.min.apply(null, vals), hi = Math.max.apply(null, vals);
            if (hi - lo < minSpan) { var m = (hi + lo) / 2; lo = m - minSpan / 2; hi = m + minSpan / 2; }
            var pd = (hi - lo) * 0.12;
            return { lo: lo - pd, hi: hi + pd };
        }
        var rv = rng(fr.map(function (r) { return r.f.vmax_kt; }).concat(fx.map(function (r) { return r.f.btk_vmax_kt; })), 10);
        var rp = rng(fr.map(function (r) { return r.f.pmin_hpa; }).concat(fx.map(function (r) { return r.f.btk_mslp_hpa; })), 6);
        var Yv = function (v) { return top + (rv.hi - v) / (rv.hi - rv.lo) * hv; };
        var Yp = rp ? function (p) { return p0 + (rp.hi - p) / (rp.hi - rp.lo) * hp; } : null;   // upright, as on the page
        ctx.fillStyle = c.dark ? 'rgba(148,163,184,.06)' : 'rgba(15,23,42,.035)';
        ctx.fillRect(PL, top, PR - PL, hv);
        if (Yp) ctx.fillRect(PL, p0, PR - PL, hp);
        function ticks(r, Y, unit) {
            var st = [2, 5, 10, 20, 25, 50, 100], s = st[st.length - 1];
            for (var k = 0; k < st.length; k++) if ((r.hi - r.lo) / st[k] <= 3) { s = st[k]; break; }
            for (var v = Math.ceil(r.lo / s) * s; v <= r.hi; v += s) {
                ctx.save(); ctx.strokeStyle = c.grid; ctx.lineWidth = 1;
                ctx.beginPath(); ctx.moveTo(PL, Y(v)); ctx.lineTo(PR, Y(v)); ctx.stroke(); ctx.restore();
                cardText(ctx, v + ' ' + unit, PL - 6, Y(v) + 4, 11, c.fg2, 400, 'right');
            }
        }
        ticks(rv, Yv, 'kt');
        if (Yp) ticks(rp, Yp, 'hPa');
        [[64, 'C1'], [96, 'C3'], [137, 'C5']].forEach(function (q) {
            if (q[0] <= rv.lo || q[0] >= rv.hi) return;
            ctx.save(); ctx.setLineDash([3, 4]); ctx.strokeStyle = c.grid2; ctx.lineWidth = 1;
            ctx.beginPath(); ctx.moveTo(PL, Yv(q[0])); ctx.lineTo(PR, Yv(q[0])); ctx.stroke(); ctx.restore();
            cardText(ctx, q[1], PR + 5, Yv(q[0]) + 4, 10.5, c.fg2, 600);
        });
        function path(pts, Y, color, wd, dash) {
            ctx.save(); ctx.strokeStyle = color; ctx.lineWidth = wd; ctx.lineJoin = 'round';
            if (dash) ctx.setLineDash(dash);
            ctx.beginPath();
            var pen = false;
            pts.forEach(function (p) {
                if (p[1] == null) { pen = false; return; }
                if (pen) ctx.lineTo(X(p[0]), Y(p[1])); else ctx.moveTo(X(p[0]), Y(p[1]));
                pen = true;
            });
            ctx.stroke(); ctx.restore();
        }
        function dots(pts, Y, color, r) {
            pts.forEach(function (p) {
                if (p[1] == null) return;
                ctx.beginPath(); ctx.arc(X(p[0]), Y(p[1]), r, 0, 2 * Math.PI);
                ctx.fillStyle = color; ctx.fill(); ctx.lineWidth = 1.2; ctx.strokeStyle = c.card; ctx.stroke();
            });
        }
        // agency analyses: dashed gray through the fixes, dots on them
        var fv = fx.map(function (r) { return [r.ms, r.f.btk_vmax_kt]; });
        var fp = fx.map(function (r) { return [r.ms, r.f.btk_mslp_hpa]; });
        path(fv, Yv, c.bt, 1.3, [4, 3]);
        if (Yp) path(fp, Yp, c.bt, 1.3, [4, 3]);
        // the model: filled winds dashed, with the neighbouring points so the dashes meet the solid line
        var V = fr.map(function (r, k) {
            var fl = !!r.f.vmax_filled;
            return { ms: r.ms, v: r.f.vmax_kt, fl: fl };
        });
        path(V.map(function (q) { return [q.ms, q.fl ? null : q.v]; }), Yv, c.model, 2.2);
        if (anyFill) path(V.map(function (q, k) {
            var near = q.fl || (V[k - 1] && V[k - 1].fl) || (V[k + 1] && V[k + 1].fl);
            return [q.ms, near ? q.v : null];
        }), Yv, c.model, 1.6, [5, 4]);
        if (Yp) path(fr.map(function (r) { return [r.ms, r.f.pmin_hpa]; }), Yp, c.model, 2.2);
        dots(fv, Yv, c.bt, 2.8);
        if (Yp) dots(fp, Yp, c.bt, 2.8);
        // where it stands at the image time
        for (i = fr.length - 1; i >= 0; i--) if (fr[i].f.vmax_kt != null) { dots([[fr[i].ms, fr[i].f.vmax_kt]], Yv, c.model, 3.6); break; }
        if (Yp) for (i = fr.length - 1; i >= 0; i--) if (fr[i].f.pmin_hpa != null) { dots([[fr[i].ms, fr[i].f.pmin_hpa]], Yp, c.model, 3.6); break; }
        var fmt = function (ms) { return window.TCTime ? TCTime.cycle(ms) : new Date(ms).toISOString().slice(5, 13) + 'Z'; };
        // time ticks on synoptic hours (12-hourly over a long window, 6-hourly over a short one)
        var stp = (span > 30 * 3.6e6 ? 12 : 6) * 3.6e6;
        for (var tk = Math.ceil(t0 / stp) * stp; tk <= tE; tk += stp) {
            var tx = X(tk), al = tx - PL < 34 ? 'left' : PR - tx < 34 ? 'right' : 'center';
            ctx.save(); ctx.strokeStyle = c.grid; ctx.lineWidth = 1;
            ctx.beginPath(); ctx.moveTo(tx, bot); ctx.lineTo(tx, bot + 4); ctx.stroke(); ctx.restore();
            cardText(ctx, fmt(tk), tx, bot + 16, 11, c.fg2, 400, al);
        }
        return true;
    }
    /* The Summary card's image at the export's full resolution (PI 10-23: "Does the summary photo use a high-resolution
       IR image?"). The strip frames are the native ~2-km band-13 grid (201 px over +/-200 km); the viewer colors that grid
       and lets the browser stretch the COLORS, which smears the color bands. Here the brightness temperatures are
       interpolated to the output size first and colored after (as high-resolution tiles render); gaps (missing) fall back
       to the nearest pixel. Overlays are drawn afterwards as vectors at the card's scale. */
    function stripTbGrid(idx, img) {
        var s = _strip, m = s.meta, k = Math.floor(idx / m.per_sheet), j = idx - k * m.per_sheet;
        var col = j % m.nx, row = Math.floor(j / m.nx);
        var off = document.createElement('canvas');
        off.width = m.w; off.height = m.h;
        var octx = off.getContext('2d', { willReadFrequently: true });
        octx.drawImage(img, col * m.w, (m.ny - 1 - row) * m.h, m.w, m.h, 0, 0, m.w, m.h);
        var d = octx.getImageData(0, 0, m.w, m.h).data, g = new Uint8Array(m.w * m.h);
        for (var i = 0; i < g.length; i++) g[i] = d[i * 4];
        return g;
    }
    function renderStripTbHiRes(ctx, N, idx, img) {
        var s = _strip, m = s.meta, W = m.w, H = m.h, lut = s.lut;
        var g = stripTbGrid(idx, img);
        var out = ctx.createImageData(N, N), o = out.data;
        /* Nearest cell, like the viewer: crisp 2-km blocks rather than interpolated Tb. */
        for (var y = 0; y < N; y++) {
            var yr = Math.min(H - 1, Math.floor(y * H / N)) * W;
            for (var x = 0; x < N; x++) {
                var u = g[yr + Math.min(W - 1, Math.floor(x * W / N))];
                var q = u * 4, pz = (y * N + x) * 4;
                o[pz] = lut[q]; o[pz + 1] = lut[q + 1]; o[pz + 2] = lut[q + 2]; o[pz + 3] = lut[q + 3];
            }
        }
        var tmp = document.createElement('canvas');
        tmp.width = N; tmp.height = N;
        tmp.getContext('2d').putImageData(out, 0, 0);
        ctx.fillStyle = '#0b1220'; ctx.fillRect(0, 0, N, N);
        ctx.drawImage(tmp, 0, 0);
    }
    function saveDashPng(btn) {
        var j = _storm && _series[_storm];
        var S = _strip;
        if (!j || !S || S.atcf !== _storm || !window.TCExport) return;
        track(M.key + '_summary_download', { storm: _storm });
        if (btn) btn.disabled = true;
        var dark = document.documentElement.getAttribute('data-theme') === 'dark';
        var bg = dark ? '#0d1117' : '#ffffff', fg = dark ? '#e2e8f0' : '#0f172a', fg2 = dark ? '#94a3b8' : '#475569';
        var line = dark ? '#1e293b' : '#e2e8f0', card = dark ? '#111827' : '#f8fafc';
        var idx = S.idx, tImg = S.meta.times[idx], atLatest = (idx === S.i1);
        var fr = j.frames || [], f = null, i;
        for (i = 0; i < fr.length; i++) {
            if (fr[i].t > tImg) break;
            if (fr[i].vmax_kt != null || fr[i].pmin_hpa != null) f = fr[i];
        }
        if (!f) { for (i = fr.length - 1; i >= 0; i--) if (fr[i].vmax_kt != null || fr[i].pmin_hpa != null) { f = fr[i]; break; } }
        var v61 = isV61(j), mName = v61 ? 'GHOST v6.1' : M.name;
        var name = (j.name ? j.name + ' (' + j.storm + ')' : j.storm);
        var CW = 1200, CH = 960, sc = 2, IS = 600, X0 = 24, Y0 = 92, RX = X0 + IS + 28, RW = CW - RX - 24;
        var footLines = null, footEW = 0, cardBottom = 0;      // the export is cropped to cardBottom
        var c = document.createElement('canvas');
        c.width = CW * sc; c.height = CH * sc;
        var ctx = c.getContext('2d');
        ctx.scale(sc, sc);
        ctx.fillStyle = bg; ctx.fillRect(0, 0, CW, CH);
        cardText(ctx, name + ' — ' + mName, X0, 40, 24, fg, 700);
        var imF = S.frameByTime[tImg] || f, im = frameImager(imF, j);
        cardText(ctx, 'Real-time intensity estimate from ' + (im ? im.sat : 'geostationary') + ' infrared imagery' +
            (im && im.vza != null ? ' (viewed ' + Math.round(im.vza) + '\u00b0 from vertical)' : '') + ' · image ' +
            tImg.slice(0, 16).replace('T', ' ') + ' UTC' + (atLatest ? ' (latest)' : ''), X0, 66, 14, fg2, 400);
        var stamp = tImg.slice(0, 16).replace(/[:T-]/g, '');
        var fname = 'TC-ATLAS_' + mName.replace(/\s+/g, '-') + '_summary_' + _storm + '_' + stamp + '.png';
        Promise.all([stripSheet(Math.floor(idx / S.meta.per_sheet)), logoDataUrl()]).then(function (res) {
            var hi = document.createElement('canvas');
            hi.width = IS * sc; hi.height = IS * sc;
            renderStripTbHiRes(hi.getContext('2d'), IS * sc, idx, res[0]);
            cardRound(ctx, X0 - 1, Y0 - 1, IS + 2, IS + 2, 10, null, line);
            ctx.save(); cardRound(ctx, X0, Y0, IS, IS, 10); ctx.clip();
            ctx.drawImage(hi, X0, Y0, IS, IS);                       // 1:1 with the device pixels of the 2x export
            ctx.translate(X0, Y0); drawStripOverlay(ctx, IS, S.meta.times[idx]);
            ctx.restore();
            var y = Y0;
            /* wind and pressure, side by side */
            var half = (RW - 12) / 2;
            [['MAX WIND', 'vmax_kt', 'kt', 'vmax_dist', true], ['MIN PRESSURE', 'pmin_hpa', 'hPa', 'pmin_dist', false]]
                .forEach(function (q, k) {
                    var x = RX + k * (half + 12), val = f && f[q[1]];
                    cardRound(ctx, x, y, half, 132, 10, card, line);
                    cardText(ctx, q[0], x + 14, y + 26, 12, fg2, 700);
                    if (val == null) { cardText(ctx, '—', x + 14, y + 72, 36, fg2, 700); return; }
                    var w = cardText(ctx, String(Math.round(val)), x + 14, y + 74, 40, fg, 700);
                    cardText(ctx, q[2], x + 20 + w, y + 74, 16, fg2, 600);
                    if (q[4]) {
                        var cat = windToCategory(val), lbl = categoryShort(cat);
                        ctx.font = '700 13px ' + CARD_FONT;
                        var pw = ctx.measureText(lbl).width + 16, px = x + 20 + w + ctx.measureText(q[2]).width + 18;
                        ctx.font = '600 16px ' + CARD_FONT;
                        px = x + 20 + w + ctx.measureText(q[2]).width + 10;
                        cardRound(ctx, px, y + 56, pw, 22, 11, SS_COLORS[cat], null);
                        cardText(ctx, lbl, px + pw / 2, y + 72, 13, catInk(cat), 700, 'center');
                    }
                    var yy = y + 100;
                    if (atLatest) {
                        var tr = trend24(fr, q[1]);
                        if (tr) {
                            cardText(ctx, (tr.d >= 0 ? '▲ ' : '▼ ') + fmtSigned(tr.d, 0) + ' ' + q[2] + ' over ' +
                                (Math.abs(tr.h - 24) < 1.5 ? '24 h' : Math.round(tr.h) + ' h'), x + 14, yy, 13, fg2, 400);
                            yy += 20;
                        }
                    }
                    var a = distErrAt(j, val, 25, q[3]), b = distErrAt(j, val, 75, q[3]);
                    if (a !== null && b !== null) {
                        cardText(ctx, 'typical error ±' + Math.round((b - a) / 2) + ' ' + q[2], x + 14, yy, 13, fg2, 400);
                    }
                });
            y += 132 + 14;
            /* how this number is made (v6.1) */
            if (v61 && f) {
                var top = y;
                cardRound(ctx, RX, y, RW, 196, 10, card, line);
                cardText(ctx, 'How this number is made', RX + 14, y + 26, 15, fg, 700);
                var rowY = y + 44;
                function bar(segs, by) {
                    var bx = RX + 14, bw = RW - 28, gap = 2, used = 0;
                    segs.forEach(function (s, n) {
                        var sw = (n === segs.length - 1) ? (bw - used) : Math.round(bw * s[1]) - gap;
                        cardRound(ctx, bx + used, by, Math.max(2, sw), 12, 4, MEMBER[s[0]].col, null);
                        used += sw + gap;
                    });
                }
                if (f.vmax_kt != null && f.inland) {
                    var w0c = lastWaterWind(fr, f.t);
                    cardText(ctx, 'Wind ' + Math.round(f.vmax_kt) + ' kt', RX + 14, rowY + 6, 13, fg, 700);
                    cardWrap(ctx, 'Center over land: the wind decays from the last over-water estimate' +
                        (w0c ? ' (' + Math.round(w0c.v) + ' kt at ' + w0c.t.slice(11, 16) + 'Z)' : '') +
                        ', faster the more of the storm\u2019s core is over land.', RX + 14, rowY + 26, RW - 28, 12.5, fg2, 400, 17);
                    rowY += 64;
                } else if (f.vmax_kt != null && f.ghost_vmax_kt != null) {
                    var wt = f.w_tree, pT = (wt != null && f.vit_vmax_kt != null) ? Math.round(wt * 100) : 100;
                    cardText(ctx, 'Wind ' + Math.round(f.vmax_kt) + ' kt', RX + 14, rowY + 6, 13, fg, 700);
                    bar(pT < 100 ? [['tree', pT / 100], ['img', 1 - pT / 100]] : [['tree', 1]], rowY + 14);
                    cardText(ctx, 'tree model ' + Math.round(f.ghost_vmax_kt) + ' × ' + pT + '%' +
                        (pT < 100 ? ' + image model ' + Math.round(f.vit_vmax_kt) + ' × ' + (100 - pT) + '%' : ''),
                        RX + 14, rowY + 46, 12.5, fg2, 400);
                    rowY += 64;
                }
                if (f.pmin_hpa != null && f.fpm_pmin_hpa != null && f.tree_pmin_hpa != null && f.vit_pmin_hpa != null &&
                    f.pmin_image_hpa != null) {
                    cardText(ctx, 'Pressure ' + Math.round(f.pmin_hpa) + ' hPa', RX + 14, rowY + 6, 13, fg, 700);
                    bar([['phys', 0.5], ['tree', 0.25], ['img', 0.25]], rowY + 14);
                    cardText(ctx, 'physics model ' + Math.round(f.fpm_pmin_hpa) + ' × 50% + tree ' +
                        Math.round(f.tree_pmin_hpa) + ' × 25% + image ' + Math.round(f.vit_pmin_hpa) + ' × 25%',
                        RX + 14, rowY + 46, 12.5, fg2, 400);
                    rowY += 64;
                }
                var kx = RX + 14;
                ['phys', 'tree', 'img'].forEach(function (k) {
                    cardRound(ctx, kx, top + 178, 10, 10, 3, MEMBER[k].col, null);
                    kx += 16 + cardText(ctx, MEMBER[k].name, kx + 16, top + 188, 12, fg2, 400) + 18;
                });
                y = top + 196 + 14;
            }
            /* comparisons and environment */
            var rows = [], agT = j.agency || 'NHC', fix = null;
            for (i = fr.length - 1; i >= 0; i--) {
                if (fr[i].t <= tImg && fr[i].btk_is_fix && fr[i].btk_vmax_kt != null && isFinite(fr[i].btk_vmax_kt)) {
                    fix = fr[i]; break;
                }
            }
            if (fix) rows.push(['Last ' + agT + ' analysis', Math.round(fix.btk_vmax_kt) + ' kt · ' + fix.t.slice(11, 16) +
                'Z' + (fix.vmax_kt != null ? ' · ' + mName + ' then ' + Math.round(fix.vmax_kt) : '')]);
            var cs = [];
            Object.keys(j.comparators || {}).forEach(function (nm) {
                var rr = (j.comparators[nm] || []).filter(function (x) { return x.vmax_kt != null && x.t <= tImg; });
                if (rr.length) cs.push(nm.replace(' (DVTS)', '') + ' ' + Math.round(rr[rr.length - 1].vmax_kt));
            });
            if (cs.length) rows.push(['Other satellite methods', cs.join(' · ') + ' kt']);
            if (f && (f.pi_kt != null || f.sst_c != null)) {
                rows.push(['Environment', (f.pi_kt != null ? 'potential intensity ' + Math.round(f.pi_kt) + ' kt' : '') +
                    (f.pi_kt != null && f.sst_c != null ? ' · ' : '') + (f.sst_c != null ? 'SST ' + f.sst_c.toFixed(1) +
                    ' °C' : '') + (_envShear && atLatest ? ' · shear ' + Math.round(_envShear.kt) + ' kt' : '')]);
            }
            var hC = rmwHybridAt(j.storm, tImg);
            if (hC) rows.push(['Eyewall radius', rmwHybridTxt(hC)]);
            else if (f && f.rmw_km != null) rows.push(['Eyewall radius', Math.round(f.rmw_km) + ' km']);
            if (rows.length) {
                var rh = 30, boxH = rows.length * rh + 12;
                cardRound(ctx, RX, y, RW, boxH, 10, card, line);
                rows.forEach(function (r, n) {
                    var ry = y + 26 + n * rh;
                    cardText(ctx, r[0], RX + 14, ry, 13, fg2, 400);
                    cardText(ctx, r[1], RX + RW - 14, ry, 13, fg, 600, 'right');
                });
                y += boxH + 14;
            }
            /* same caution as the page: no aircraft truth outside the NHC basins */
            if (/^(WP|IO|SH)/.test(j.storm)) {
                y = cardWrap(ctx, 'Provisional: this basin has no aircraft reconnaissance, so these estimates are not ' +
                    'verified against aircraft.', RX, y + 8, RW, 12.5, dark ? '#fbbf24' : '#b45309', 600, 17) - 3;
            }
            /* footer under the image (brand + disclaimer); the recent trace fills the right column down to it */
            var fy = Y0 + IS + 30;
            ctx.font = '700 12px ' + CARD_FONT;
            footEW = ctx.measureText('EXPERIMENTAL').width;
            footLines = cardFootLines(ctx, '· ' + mName + ' is a research method (manuscript in preparation) — not an ' +
                'official forecast or analysis. Contact the author before citing or redistributing.', IS - footEW - 6, IS, 12, 400);
            var footEnd = fy + 26 + (footLines.length - 1) * 16 + 8;
            var trBottom = Math.max(footEnd, y + 204);
            var drew = cardTrend(ctx, RX, y, RW, trBottom - y, j, tImg, {
                dark: dark, fg: fg, fg2: fg2, card: card, line: line, model: MODEL_COL, mName: mName,
                bt: dark ? '#94a3b8' : '#64748b', agency: j.agency || 'NHC',
                grid: dark ? 'rgba(148,163,184,.14)' : 'rgba(15,23,42,.08)',
                grid2: dark ? 'rgba(148,163,184,.35)' : 'rgba(15,23,42,.25)'
            });
            cardBottom = Math.max(footEnd, drew ? trBottom : y);
            fy = Math.max(fy, cardBottom - 8 - (footLines.length - 1) * 16 - 26);
            if (res[1]) {
                var lg = new Image();
                return new Promise(function (ok) {
                    lg.onload = function () { ctx.drawImage(lg, X0, fy - 18, 24, 24); ok(fy); };
                    lg.onerror = function () { ok(fy); };
                    lg.src = res[1];
                });
            }
            return fy;
        }).then(function (fy) {
            var tx = X0 + 32;
            var w = cardText(ctx, 'TC-ATLAS', tx, fy, 14, fg, 700);
            cardText(ctx, ' · tcatlas.org', tx + w, fy, 14, fg2, 400);
            cardText(ctx, 'EXPERIMENTAL', X0, fy + 26, 12, '#F47321', 700);
            footLines.forEach(function (ln, n) {
                cardText(ctx, ln, n ? X0 : X0 + footEW + 6, fy + 26 + n * 16, 12, fg2, 400);
            });
            var out = document.createElement('canvas');
            out.width = CW * sc; out.height = Math.ceil(cardBottom + 18) * sc;
            out.getContext('2d').drawImage(c, 0, 0);
            return new Promise(function (ok, bad) {
                out.toBlob(function (blob) { blob ? ok(blob) : bad(new Error('toBlob')); }, 'image/png');
            });
        }).then(function (blob) {
            return TCExport.save(blob, fname);
        }).catch(function (e) {
            if (window.console) console.warn('summary card save failed', e);
        }).then(function () { if (btn) btn.disabled = false; });
    }

    /* ---------------- TILT-RF panels ---------------- */

    /* Shear-relative quadrant name. Positive = counterclockwise (left of
       shear); the physically expected residence quadrant for a sheared TC
       is downshear-left in the NH and downshear-right in the SH (the
       producer reports geographic angles, so the labels hold in both). */
    function shearQuadrant(d) {
        if (d == null || !isFinite(d)) return null;
        if (d >= -45 && d < 45) return 'downshear';
        if (d >= 45 && d < 135) return 'downshear-left';
        if (d >= -135 && d < -45) return 'downshear-right';
        return 'upshear';
    }

    function renderTiltTiles(j) {
        var box = document.getElementById('exp-tiles');
        if (!box) return;
        var fr = j.frames || [];
        if (!fr.length) { box.innerHTML = ''; return; }
        var lastF = fr[fr.length - 1];
        var lt = lastFiniteFrame(fr, 'tilt_mag_km');
        var scope = (j.scope_kt && j.scope_kt.length === 2)
            ? j.scope_kt : [30, 82];

        var html = '';
        if (lastF.in_scope && lastF.tilt_mag_km != null) {
            var quad = shearQuadrant(lastF.shear_rel_deg);
            var tr = trend24(fr, 'tilt_mag_km');
            /* Falling tilt = aligning = the favorable direction; a 5-km
               deadband keeps frame-to-frame wiggle neutral. */
            var dLine;
            if (!tr) {
                dLine = '<div class="exp-tile-d">— <span class="exp-tile-sub">' +
                    '(needs 24 h of history)</span></div>';
            } else {
                var cls = Math.abs(tr.d) < 5 ? '' : (tr.d < 0 ? 'exp-up' : 'exp-down');
                var hLbl = Math.abs(tr.h - 24) < 1.5 ? '24 h'
                    : Math.round(tr.h) + ' h';
                dLine = '<div class="exp-tile-d"><span class="' + cls + '">' +
                    (tr.d >= 0 ? '▲' : '▼') + ' ' + fmtSigned(tr.d, 0) +
                    ' km</span> over ' + hLbl +
                    (Math.abs(tr.d) >= 5
                        ? ' <span class="exp-tile-sub">(' +
                          (tr.d < 0 ? 'aligning' : 'tilting over') + ')</span>'
                        : '') + '</div>';
            }
            html +=
                '<div class="exp-tile">' +
                '<div class="exp-tile-k">' + M.name + ' vortex tilt</div>' +
                '<div class="exp-tile-v">' + Math.round(lastF.tilt_mag_km) +
                ' <span class="exp-tile-u">km</span></div>' +
                dLine +
                (lastF.tilt_dir_deg != null
                    ? '<div class="exp-tile-sub">mid-level center displaced ' +
                      'toward ' + Math.round(lastF.tilt_dir_deg) + '&deg;' +
                      (quad ? ' &middot; ' + quad : '') + '</div>'
                    : '') +
                '<div class="exp-tile-sub">at ' + lastF.t.slice(11, 16) +
                'Z</div></div>';
        } else {
            /* Out of scope is the product working as designed; the tile
               says why, and keeps the last valid estimate in view. */
            var v = lastF.vmax_used_kt;
            var why = (v == null || !isFinite(v))
                ? 'no working best-track wind to gate on'
                : (v < scope[0]
                    ? Math.round(v) + ' kt is below the ' + scope[0] +
                      '&ndash;' + scope[1] + ' kt validity range'
                    : Math.round(v) + ' kt is above the ' + scope[0] +
                      '&ndash;' + scope[1] + ' kt validity range &mdash; ' +
                      'storms this strong are almost always nearly aligned, ' +
                      'and the estimate would add nothing the intensity ' +
                      'doesn&rsquo;t already imply');
            html +=
                '<div class="exp-tile">' +
                '<div class="exp-tile-k">' + M.name + ' vortex tilt</div>' +
                '<div class="exp-tile-v">no estimate</div>' +
                '<div class="exp-tile-sub">' + why + '</div>' +
                (lt ? '<div class="exp-tile-sub">last estimate ' +
                      Math.round(lt.v) + ' km at ' +
                      lt.t.slice(5, 16).replace('T', ' ') + 'Z</div>' : '') +
                '</div>';
        }

        /* Environment tile: the two axes of the RI-guidance table. */
        var sh = lastFiniteFrame(fr, 'shdc_kt');
        var vpF = lastFiniteFrame(fr, 'vp');
        if (sh || vpF) {
            var vpLbl = '';
            if (vpF) {
                var vv = vpF.v;
                vpLbl = vv < 2.5 ? 'low' : (vv < 5 ? 'moderate' : 'high');
            }
            html +=
                '<div class="exp-tile">' +
                '<div class="exp-tile-k">Environment (GFS)</div>' +
                (sh ? '<div class="exp-tile-v">' + Math.round(sh.v) +
                      ' <span class="exp-tile-u">kt shear</span></div>' +
                      (sh.f.sddc_deg != null
                          ? '<div class="exp-tile-d">toward ' +
                            Math.round(sh.f.sddc_deg) + '&deg;</div>' : '')
                    : '<div class="exp-tile-v">—</div>') +
                (vpF ? '<div class="exp-tile-sub">ventilation ' +
                       vpF.v.toFixed(1) + ' (' + vpLbl + ')' +
                       (vpF.f.env_held ? ' &middot; held from the last ' +
                        'GFS cycle' : '') + '</div>' : '') +
                '</div>';
        }

        /* Latest agency analysis — same convention as the intensity tiles. */
        var agT = j.agency || 'NHC';
        var fix = null;
        for (var i = fr.length - 1; i >= 0; i--) {
            if (fr[i].btk_is_fix && fr[i].btk_vmax_kt != null &&
                isFinite(fr[i].btk_vmax_kt)) { fix = fr[i]; break; }
        }
        if (fix) {
            var ageH = (new Date(lastF.t) - new Date(fix.t)) / 3.6e6;
            var cat = windToCategory(fix.btk_vmax_kt);
            html +=
                '<div class="exp-tile">' +
                '<div class="exp-tile-k">Last ' + agT + ' analysis</div>' +
                '<div class="exp-tile-v">' + Math.round(fix.btk_vmax_kt) +
                ' <span class="exp-tile-u">kt</span>' +
                '<span class="exp-cat" style="background:' + SS_COLORS[cat] +
                ';color:' + catInk(cat) + '">' + categoryShort(cat) +
                '</span></div>' +
                '<div class="exp-tile-d">at ' + fix.t.slice(11, 16) + 'Z · ' +
                (ageH >= 1 ? Math.round(ageH) + ' h ago' : 'current') +
                '</div></div>';
        }

        if (_archSet[j.storm]) {
            html = '<div class="exp-arch-note">Archived storm — ' +
                'retrospective ' + M.name + ' run over the completed ' +
                'lifetime.</div>' + html;
        }
        var prov = provisionalNote(j.storm, j);
        if (prov) {
            html = '<div class="exp-prov-note"><svg class="icon-inline" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m21.73 18-8-14a2 2 0 0 0-3.48 0l-8 14A2 2 0 0 0 4 21h16a2 2 0 0 0 1.73-3"/><path d="M12 9v4"/><path d="M12 17h.01"/></svg> ' + prov + '</div>' + html;
        }
        box.innerHTML = html;
        drawRiGuidance(j);
    }

    /* Two-panel tilt chart: magnitude, then shear-relative direction. The
       direction axis is labeled with quadrant names instead of guide-line
       shapes so applyRange's shape reset can't strip them. */
    function drawTiltSeries(j) {
        var el = document.getElementById('exp-plot');
        if (!el || typeof Plotly === 'undefined') return;
        var fr = j.frames || [];
        var t = fr.map(function (f) { return f.t; });
        function col(k) { return fr.map(function (f) {
            return (f[k] === null || f[k] === undefined) ? null : f[k];
        }); }
        var dark = document.documentElement.getAttribute('data-theme') === 'dark';
        var font = { family: '-apple-system, BlinkMacSystemFont, "Segoe UI", ' +
                             'Roboto, Helvetica, Arial, sans-serif',
                     color: dark ? '#cbd5e1' : '#334155' };
        var grid = dark ? '#1e293b' : '#e2e8f0';
        var traces = [
            { x: t, y: col('tilt_mag_km'), name: M.name + ' tilt',
              yaxis: 'y', mode: 'lines', connectgaps: false,
              line: { color: MODEL_COL, width: 2.4 },
              hovertemplate: '%{y:.0f} km' },
            { x: t, y: col('shear_rel_deg'), name: 'direction (shear-relative)',
              yaxis: 'y2', mode: 'markers',
              marker: { color: MODEL_COL, size: 4, opacity: 0.85 },
              hovertemplate: '%{y:.0f}° from downshear' }
        ];
        /* Aircraft-observed tilt (the site's TDR Center Track WCM fixes) —
           independent verification overlaid where missions flew. Observed
           shear-relative direction rotates the observed heading by the
           nearest frame's shear heading: CCW-from-downshear = sddc − dir. */
        if (j.tdr_tilt && j.tdr_tilt.length) {
            var obsMark = { symbol: 'diamond', size: 8,
                            color: dark ? '#f8fafc' : '#0f172a',
                            line: { width: 1.2,
                                    color: dark ? '#0f172a' : '#ffffff' } };
            var tms = fr.map(function (f) {
                return new Date(f.t).getTime(); });
            function nearestFrame(ot) {
                var bt = new Date(ot).getTime();
                var bi = 0, bd = Infinity;
                for (var q = 0; q < tms.length; q++) {
                    var d = Math.abs(tms[q] - bt);
                    if (d < bd) { bd = d; bi = q; }
                }
                return bd <= 45 * 60e3 ? fr[bi] : null;
            }
            var srel = j.tdr_tilt.map(function (o) {
                var f = nearestFrame(o.t);
                if (!f || f.sddc_deg == null || o.dir_deg == null)
                    return null;
                var d = (f.sddc_deg - o.dir_deg + 540) % 360 - 180;
                return d;
            });
            traces.push(
                { x: j.tdr_tilt.map(function (o) { return o.t; }),
                  y: j.tdr_tilt.map(function (o) { return o.mag_km; }),
                  name: 'aircraft-observed (TDR)', yaxis: 'y',
                  mode: 'markers', marker: obsMark,
                  hovertemplate: '%{y:.0f} km observed' },
                { x: j.tdr_tilt.map(function (o) { return o.t; }),
                  y: srel, name: 'observed direction', yaxis: 'y2',
                  mode: 'markers', marker: obsMark, showlegend: false,
                  hovertemplate: '%{y:.0f}° observed' });
        }
        var narrow = window.innerWidth < 640;
        el._expFirstIsWind = false;
        var layout = {
            font: font,
            paper_bgcolor: 'rgba(0,0,0,0)',
            plot_bgcolor: 'rgba(0,0,0,0)',
            margin: { l: narrow ? 66 : 76, r: 12,
                      t: narrow ? 64 : 48, b: 40 },
            showlegend: true,
            legend: { orientation: 'h', x: 0, xanchor: 'left',
                      y: 1.0, yanchor: 'bottom',
                      font: narrow ? { size: 10 } : undefined },
            hovermode: 'x unified',
            xaxis: { gridcolor: grid, domain: [0, 1], anchor: 'y2' },
            yaxis: { title: { text: 'Tilt (km)' }, gridcolor: grid,
                     rangemode: 'tozero', domain: [0.56, 1] },
            yaxis2: { gridcolor: grid, domain: [0, 0.44],
                      range: [-185, 185],
                      tickvals: [-180, -90, 0, 90, 180],
                      ticktext: ['upshear', 'right of<br>shear', 'downshear',
                                 'left of<br>shear', 'upshear'],
                      tickfont: { size: 10 } }
        };
        Plotly.react(el, traces, layout, {
            responsive: true,
            displaylogo: false,
            modeBarButtonsToRemove: ['toImage', 'lasso2d', 'select2d']
        }).then(function () { applyRange(j); bindChartSeek(el); });
        /* Aircraft-verification line under the chart, only where a storm
           actually has paired radar fixes. */
        var tn = document.getElementById('exp-tdr-note');
        if (tn) {
            var st = j.tdr_stats;
            if (st && st.n_paired) {
                tn.innerHTML = '<strong>Aircraft verification, this storm:'
                    + '</strong> ' + st.n_obs + ' radar center fixes (Center '
                    + 'Track WCM), ' + st.n_paired + ' paired with in-scope '
                    + 'estimates — magnitude MAE ' + st.mag_mae_km
                    + ' km (bias ' + (st.mag_bias_km >= 0 ? '+' : '−')
                    + Math.abs(st.mag_bias_km) + '), vector RMSE '
                    + st.vector_rmse_km + ' km'
                    + (st.dir_mae_deg != null
                        ? ', direction MAE ' + st.dir_mae_deg + '°' : '')
                    + '. Diamonds on the chart are the observed fixes — '
                    + 'single-sweep real-time analyses, so small samples. '
                    + 'The model is known to under-read the largest tilts '
                    + 'of broad, weakly organized vortices (its magnitude '
                    + 'scale is compressed toward the mean).';
                tn.style.display = 'block';
            } else {
                tn.style.display = 'none';
            }
        }
    }

    /* Gray validity shading over out-of-scope stretches, both panels.
       Rebuilt by applyRange on every range change (which clears shapes). */
    function paintScopeBands(el, j) {
        var fr = (j && j.frames) || [];
        if (!fr.length) return;
        var dark = document.documentElement.getAttribute('data-theme') === 'dark';
        var shapes = [], ann = [];
        var runStart = null;
        var fl = el._fullLayout;
        var xr = fl && fl.xaxis && fl.xaxis.range;
        var xSpan = xr ? (new Date(xr[1]) - new Date(xr[0])) : null;
        function closeRun(endT) {
            if (runStart === null) return;
            shapes.push({
                type: 'rect', xref: 'x', yref: 'paper',
                x0: runStart, x1: endT, y0: 0, y1: 1,
                fillcolor: dark ? 'rgba(148,163,184,0.10)'
                                : 'rgba(100,116,139,0.09)',
                line: { width: 0 }, layer: 'below'
            });
            if (xSpan && (new Date(endT) - new Date(runStart)) > 0.18 * xSpan) {
                ann.push({
                    xref: 'x', yref: 'paper',
                    x: new Date((new Date(runStart).getTime() +
                                 new Date(endT).getTime()) / 2).toISOString(),
                    y: 0.985, yanchor: 'top', showarrow: false,
                    text: 'outside 30–82 kt validity',
                    font: { size: 9.5,
                            color: dark ? '#94a3b8' : '#64748b' }
                });
            }
            runStart = null;
        }
        fr.forEach(function (f) {
            if (!f.in_scope) {
                if (runStart === null) runStart = f.t;
            } else closeRun(f.t);
        });
        closeRun(fr[fr.length - 1].t);
        Plotly.relayout(el, { shapes: shapes, annotations: ann });
    }

    /* RI-guidance card: observed RI frequency vs climatology, stratified by
       tilt x ventilation, with the storm's current cell highlighted.
       Payload-driven — the producer only ships the table where it survived
       out-of-training verification (Atlantic), and ships a `ri_guidance_note`
       explaining the absence elsewhere. */
    function drawRiGuidance(j) {
        var box = document.getElementById('exp-tilt-ri');
        if (!box) return;
        if (!j.ri_guidance) {
            box.innerHTML = j.ri_guidance_note
                ? '<div class="exp-note exp-tilt-ri-note">' +
                  j.ri_guidance_note + '</div>'
                : '';
            return;
        }
        var g = j.ri_guidance;
        var TILT_BINS = ['0-15', '15-30', '>30'];
        var TILT_LBL = { '0-15': 'aligned (&lt;15 km)',
                         '15-30': 'moderate (15–30 km)',
                         '>30': 'large (&gt;30 km)' };
        var VENT_BINS = ['0-2.5', '2.5-5', '>5'];
        var VENT_LBL = { '0-2.5': 'low', '2.5-5': 'moderate', '>5': 'high' };
        var cells = {};
        (g.cells || []).forEach(function (c) {
            cells[c.tilt_bin + '|' + c.vent_bin] = c;
        });
        /* The storm's current cell: newest in-scope frame carrying both
           coordinates. */
        var cur = null, curF = null;
        var fr = j.frames || [];
        for (var i = fr.length - 1; i >= 0; i--) {
            var f = fr[i];
            if (f.in_scope && f.tilt_mag_km != null && f.vp != null) {
                var te = g.tilt_edges_km || [15, 30];
                var ve = g.vent_edges || [2.5, 5];
                cur = TILT_BINS[f.tilt_mag_km < te[0] ? 0
                        : (f.tilt_mag_km < te[1] ? 1 : 2)] + '|' +
                      VENT_BINS[f.vp < ve[0] ? 0 : (f.vp < ve[1] ? 1 : 2)];
                curF = f;
                break;
            }
        }
        var html = '<div class="exp-shap-head">Rapid-intensification ' +
            'guidance — tilt × ventilation' +
            '<span class="exp-verif-src"> each cell: how often storms in ' +
            'that regime went on to RI (≥30 kt in the next 24 h), from ' +
            (g.n ? g.n.toLocaleString() : '') + ' hourly Atlantic cases' +
            (g.storms ? ' across ' + g.storms + ' storms' : '') +
            ' the model never trained on</span></div>' +
            '<div class="exp-verif-t exp-tilt-ri-t"><table>' +
            '<tr><th>tilt \\ ventilation</th>';
        VENT_BINS.forEach(function (v) {
            html += '<th>' + VENT_LBL[v] + '<br><span class="exp-tile-sub">' +
                v + '</span></th>';
        });
        html += '</tr>';
        TILT_BINS.forEach(function (tb) {
            html += '<tr><td>' + TILT_LBL[tb] + '</td>';
            VENT_BINS.forEach(function (vb) {
                var c = cells[tb + '|' + vb];
                var here = cur === tb + '|' + vb;
                if (!c) { html += '<td>—</td>'; return; }
                /* Lead with the RI rate (the number a reader can use
                   directly); the climatology multiple is the comparison.
                   Tint by that multiple so the favorable corner reads at a
                   glance: red = RI more likely than climatology, blue =
                   less. Alpha is log-scaled and capped so a 7× cell does
                   not blow out the text in either theme. */
                var lift = c.lift, tint = '';
                if (lift != null && isFinite(lift) && lift > 0) {
                    var a = Math.min(0.28, Math.abs(Math.log(lift)) * 0.13);
                    if (a > 0.02)
                        tint = 'background:rgba(' +
                            (lift > 1 ? '220,38,38' : '46,125,255') + ',' +
                            a.toFixed(2) + ');';
                }
                var liftTxt = lift >= 10 ? Math.round(lift)
                    : lift.toFixed(lift < 0.1 ? 2 : 1);
                html += '<td class="' + (here ? 'exp-ri-here' : '') +
                    '" style="' + tint + '" title="' + c.n +
                    ' hourly cases in this cell">' +
                    '<strong>RI ' +
                    (c.ri_fraction * 100).toFixed(c.ri_fraction < 0.01 ? 1 : 0) +
                    '%</strong>' +
                    '<span class="exp-tile-sub">' + liftTxt +
                    '× climatology</span>' +
                    (here ? '<em class="exp-ri-tag">this storm</em>' : '') +
                    '</td>';
            });
            html += '</tr>';
        });
        html += '</table></div>' +
            '<div class="exp-verif-n">' +
            (curF !== null
                ? '<strong>This storm now:</strong> tilt ' +
                  curF.tilt_mag_km.toFixed(0) + ' km · ventilation ' +
                  curF.vp.toFixed(1) + ' (at ' +
                  (curF.t || '').slice(11, 16) + 'Z) — the outlined cell. '
                : 'No current cell is highlighted — the storm is ' +
                  'outside the validity range or missing an environment ' +
                  'value. ') +
            (g.base_rate != null
                ? 'RI followed ' + (g.base_rate * 100).toFixed(1) +
                  '% of all hourly cases in this sample; a cell\u2019s ' +
                  '\u201c\u00d7 climatology\u201d is its rate relative ' +
                  'to that. '
                : '') +
            (g.caveat || '') + '</div>';
        box.innerHTML = html;
    }

    /* ---------------- IR frame viewer (archived storms) ----------------
       Every settled 201x201 recentered frame of an archived storm is packed
       into 8x8 spritesheets of display-ready palette indices (TC-SWARM
       realtime/build_ir_strips.py -> irstrips/<year>/), ~15 KB/frame, one
       copy shared by every profile. The viewer renders them on a canvas
       with the payload's own per-frame annotations, so alignment attempts
       can be scrubbed frame by frame; clicking the time-series chart seeks
       the viewer to that time. */
    var _strip = null;       // {atcf, meta, lut, sheets:{}, ready:{}, bad:{},
                             //  i0, i1, idx, frameByTime, tiltBy, rmwBy}
    var _stripTimer = null;
    /* Overlay layers, all on by default; unavailable ones (no companion
       payload for this storm) get their checkbox disabled instead of
       silently drawing nothing. Session-sticky across storms. */
    var _frvOpt = { coast: true, rings: true, tilt: true, rmw: true,
                    shear: true };
    var FRV_TICK_MS = 140;   // ~7 frames/s
    var FRV_LAST_HOLD = 6;   // extra ticks on the newest frame before the loop restarts
    var FRV_AHEAD = 32;      // frames of look-ahead for fetching the next sheet

    function stripPath(atcf, name) {
        return 'irstrips/' + atcf.slice(4) + '/' + atcf + '_' + name;
    }

    function stopStripPlay() {
        if (_stripTimer) { clearInterval(_stripTimer); _stripTimer = null; }
        var b = document.getElementById('exp-frv-play');
        if (b) b.textContent = '▶\uFE0E';
    }

    /* Fetch + wire the viewer for the selected storm; hides itself when no
       strips exist (pre-strip archives, a live storm before its first
       strip publish). Live storms' strips are rebuilt every pass
       (build_ir_strips.py --live). */
    function setupFrameViewer(j) {
        var box = document.getElementById('exp-frames');
        if (!box) return;
        var head = document.getElementById('exp-frames-head');
        stopStripPlay();
        _strip = null;
        box.style.display = 'none';
        if (head) head.style.display = 'none';
        showPlanFallback(true);
        var atcf = j.storm;
        var arch = !!_archSet[atcf];
        /* Same cache-bust contract as the plan PNG: the manifest changes
           when the storm is re-archived (archive) or every pass (live), and
           that index's `generated` stamp changes with it — without this, a
           browser-cached manifest from before a rebuild can miss the
           payload window entirely. */
        fetchJson(stripPath(atcf, 'meta.json') + runTag(arch)).then(function (meta) {
            if (_storm !== atcf || !meta || !meta.times || !meta.times.length)
                return;
            var fbt = {}, ctrBy = {}, imgBy = {};
            (j.frames || []).forEach(function (f) {
                fbt[f.t] = f;
                var how = centerHow(f, j);
                if (how) ctrBy[f.t] = centerLabel(how, j);
                var im = imagerLabel(frameImager(f, j));
                if (im) imgBy[f.t] = im;
            });
            var t0 = (j.frames || []).length ? j.frames[0].t : meta.times[0];
            var t1 = (j.frames || []).length
                ? j.frames[j.frames.length - 1].t
                : meta.times[meta.times.length - 1];
            var i0 = meta.times.length, i1 = -1;
            meta.times.forEach(function (t, i) {
                if (t >= t0 && i < i0) i0 = i;
                if (t <= t1) i1 = i;
            });
            if (i1 < i0) return;      // no overlap with the payload window
            var lut = new Uint8Array(1024);        // RGBA per index
            for (var i = 0; i < 256; i++) {
                lut[4 * i] = meta.lut[3 * i];
                lut[4 * i + 1] = meta.lut[3 * i + 1];
                lut[4 * i + 2] = meta.lut[3 * i + 2];
                lut[4 * i + 3] = (i === meta.missing) ? 0 : 255;
            }
            _strip = { atcf: atcf, meta: meta, lut: lut, sheets: {},
                       ready: {}, bad: {},
                       i0: i0, i1: i1, idx: i1, frameByTime: fbt, ctrBy: ctrBy, imgBy: imgBy,
                       tiltBy: {}, rmwBy: {},
                       tdrObs: (j.tdr_tilt || []).map(function (o) {
                           return { ms: new Date(o.t).getTime(),
                                    x: o.x_km, y: o.y_km };
                       }) };
            /* Annotation layers come from BOTH products' payloads: the
               tilt vector and shear from TILT-RF's, the size estimate from
               GHOST's. Seed from the payload in hand, then fetch the
               companion; the storm may be excluded there (404) — the
               layer's toggle just goes dark. */
            function seedTilt(frames) {
                (frames || []).forEach(function (f) {
                    _strip.tiltBy[f.t] = { x: f.tilt_x_km, y: f.tilt_y_km,
                                           ok: !!f.in_scope,
                                           shdc: f.shdc_kt,
                                           sddc: f.sddc_deg };
                });
            }
            function seedRmw(frames) {
                (frames || []).forEach(function (f) {
                    if (f.rmw_km != null && isFinite(f.rmw_km))
                        _strip.rmwBy[f.t] = f.rmw_km;
                });
                _strip.rmwT = null;
                seedRmwHybrid(_strip);
            }
            var comp = M.panels.tilt ? PROFILES.blend : PROFILES.tilt;
            if (M.panels.tilt) seedTilt(j.frames);
            else seedRmw(j.frames);
            fetchJson((arch ? comp.arch : comp.prefix) + '/' + comp.file +
                      atcf + '.json')
                .then(function (cj) {
                    if (_strip !== null && _strip.atcf === atcf) {
                        if (M.panels.tilt) seedRmw(cj.frames);
                        else seedTilt(cj.frames);
                        if (!M.panels.tilt) noteShear(cj.frames);
                        frvToggleState();
                        drawStripFrame(_strip.idx);
                    }
                }).catch(function () { frvToggleState(); });
            var sl = document.getElementById('exp-frv-slider');
            sl.min = i0; sl.max = i1; sl.value = i1;
            box.style.display = 'block';
            if (head) head.style.display = '';
            showPlanFallback(false);
            frvToggleState();
            drawStripFrame(i1);
        }).catch(function () { /* no strips for this storm — stay hidden */ });
    }

    /* Enable/disable each layer's checkbox by whether ANY frame carries its
       data, with the reason in the tooltip. */
    function frvToggleState() {
        var s = _strip;
        if (!s) return;
        var hasTilt = Object.keys(s.tiltBy).length > 0;
        var hasRmw = Object.keys(s.rmwBy).length > 0;
        var spec = {
            rings: [true, ''],
            tilt: [hasTilt, 'no tilt estimate for this storm'],
            shear: [hasTilt, 'no shear diagnostics for this storm'],
            rmw: [hasRmw, 'no size (RMW) estimate for this storm']
        };
        _root.querySelectorAll('.exp-frv-opts input').forEach(function (cb) {
            var k = cb.getAttribute('data-opt');
            if (!spec[k]) return;
            cb.disabled = !spec[k][0];
            cb.parentElement.title = spec[k][0] ? '' : spec[k][1];
            cb.parentElement.classList.toggle('off', !spec[k][0]);
        });
    }

    function stripSheet(k) {
        var s = _strip;
        if (s.sheets[k]) return s.sheets[k];
        s.sheets[k] = new Promise(function (resolve, reject) {
            function tryBase(base, next) {
                var im = new Image();
                im.crossOrigin = 'anonymous';
                im.onload = function () { s.ready[k] = true; resolve(im); };
                im.onerror = next ? function () { tryBase(next, null); }
                                  : function (e) { s.bad[k] = true; reject(e); };
                /* Per-sheet key when the manifest has one (live storms
                   re-encode only their newest sheets each pass, so the
                   rest stay browser-cached); else the build stamp. */
                im.src = base + stripPath(s.atcf, k + '.png') + '?t=' +
                    encodeURIComponent((s.meta.sheet_keys &&
                                        s.meta.sheet_keys[k]) ||
                                       s.meta.generated || '');
            }
            tryBase(CDN_BASE, GCS_BASE);
        });
        return s.sheets[k];
    }

    function seekStrip(idx) {
        if (!_strip) return;
        idx = Math.max(_strip.i0, Math.min(_strip.i1, Math.round(idx)));
        var sl = document.getElementById('exp-frv-slider');
        if (sl && +sl.value !== idx) sl.value = idx;
        drawStripFrame(idx);
    }

    /* Where a frame's storm center came from (PI 2026-10-26: "when we are using center lock vs. forecast
       interpolation"). The producer's center_how names it; older payloads carry only center_src (lock / cnn /
       guess), where a guess is the agency track up to its latest analysis and an unnamed estimate after it. */
    var CTR_LABEL = {
        lock: 'eye lock',
        cnn: 'image center (CNN)',
        forecast: 'forecast interpolation (CIMSS)',
        archer: 'ARCHER fix (CIMSS)',
        chain: 'last eye lock, moved with the storm',
        extrap: 'extrapolated from the motion',
        past: 'estimated past the last analysis'
    };
    function centerHow(f, j) {
        if (!f) return null;
        if (f.center_how) return f.center_how;
        if (f.center_src === 'lock' || f.center_src === 'cnn') return f.center_src;
        if (f.center_src == null) return f.eye_recentered == null ? null : (f.eye_recentered ? 'lock' : 'track');
        var last = j && j.last_nhc_analysis;
        return (!last || f.t <= last) ? 'track' : 'past';
    }
    /* Which satellite imaged a frame, and how steeply (PI 2026-12-11: say on the site what satellite the estimate comes
       from). The producer's route: a payload ir_satellite of Meteosat-9 covers the whole record (North Indian Ocean and
       listed Southern storms, ghost_rt.met9_route); otherwise each frame goes by its longitude, as
       satellite_ir.select_goes_sat routes it -- GOES-East from 105W to 10E (GOES-16 before 2025-04-04 15Z, GOES-19
       after), GOES-18 from 175W to 105W, Himawari-9 elsewhere. A per-frame f.ir_satellite, if a producer ever stamps
       one, wins. Angle = satellite zenith angle at the frame center (spherical Earth, enough for a label). */
    var IMAGER_SUBLON = {'GOES-16': -75.2, 'GOES-19': -75.2, 'GOES-18': -137.2, 'Himawari-9': 140.7, 'Meteosat-9': 45.5};
    function frameImager(f, j) {
        if (!f || f.center_lat == null || f.center_lon == null) return null;
        if (j && j.ir_source && j.ir_source !== 'goes') return null;     // MergIR payloads: a merged product, no one imager
        var lon = ((f.center_lon + 180) % 360 + 360) % 360 - 180;
        var sat = f.ir_satellite || (j && j.ir_satellite === 'Meteosat-9' ? 'Meteosat-9' : null);
        if (!sat) {
            sat = (lon >= -105 && lon <= 10) ? ((f.t || '') < '2025-04-04T15:00' ? 'GOES-16' : 'GOES-19')
                : (lon >= -175 && lon < -105) ? 'GOES-18' : 'Himawari-9';
        }
        var s0 = IMAGER_SUBLON[sat];
        if (s0 == null) return { sat: sat, vza: null };
        var R = 6378.137, H = 35786 + R, rad = Math.PI / 180;
        var cb = Math.cos(f.center_lat * rad) * Math.cos((lon - s0) * rad);
        var d = Math.sqrt(R * R + H * H - 2 * R * H * cb);
        return { sat: sat, vza: Math.asin(H * Math.sqrt(Math.max(0, 1 - cb * cb)) / d) / rad };
    }
    function imagerLabel(im) {
        if (!im) return null;
        return im.sat + (im.vza != null ? ', viewed ' + Math.round(im.vza) + '\u00b0 from vertical' : '');
    }
    function centerLabel(how, j) {
        if (!how) return null;
        return how === 'track' ? ((j && j.agency) || 'NHC') + ' track' : (CTR_LABEL[how] || how);
    }
    /* filled = found in the image, open circle = the agency track, open diamond = past its latest analysis */
    function centerSymbol(how) {
        return (how === 'lock' || how === 'cnn') ? 'circle'
            : (how === 'track' || !how) ? 'circle-open' : 'diamond-open';
    }

    /* One-line status suffix for a frame: the active model's estimate, and with
       withCenter the frame's center source (the viewer's time label only; the GIF
       footer line has no room for it). */
    function stripInfo(t, withCenter) {
        var f = _strip && _strip.frameByTime[t];
        if (!f) return '';
        var c = withCenter && _strip.ctrBy && _strip.ctrBy[t] ? ' · center: ' + _strip.ctrBy[t] : '';
        if (withCenter && _strip.imgBy && _strip.imgBy[t]) c += ' · ' + _strip.imgBy[t];
        if (M.panels.tilt) {
            return ((f.in_scope && f.tilt_mag_km != null)
                ? ' · tilt ' + Math.round(f.tilt_mag_km) + ' km'
                : ' · no estimate (outside validity)') + c;
        }
        if (f.vmax_kt != null) {
            return ' · ' + Math.round(f.vmax_kt) + ' kt' +
                (f.pmin_hpa != null
                    ? ' / ' + Math.round(f.pmin_hpa) + ' hPa' : '') + c;
        }
        return (f.pmin_hpa != null
            ? ' · ' + Math.round(f.pmin_hpa) + ' hPa' : '') + c;
    }

    /* Pure renderer: composite frame idx (sheet image already loaded) plus
       the toggled overlays into any square context. Shared by the live
       canvas and the GIF exporter so the export IS what the user sees. */
    function renderStripInto(ctx, S, idx, img) {
        var s = _strip;
        var m = s.meta;
        var k = Math.floor(idx / m.per_sheet);
        var j = idx - k * m.per_sheet;
        var col = j % m.nx;
        /* Sheets are stored north-up (rows flipped at build time), so
           row r of the GRID sits at (ny-1-r) from the image top. */
        var row = Math.floor(j / m.nx);
        var off = document.createElement('canvas');
        off.width = m.w; off.height = m.h;
        var octx = off.getContext('2d', { willReadFrequently: true });
        octx.drawImage(img, col * m.w, (m.ny - 1 - row) * m.h,
                       m.w, m.h, 0, 0, m.w, m.h);
        var id = octx.getImageData(0, 0, m.w, m.h);
        var px = id.data;
        for (var i = 0; i < px.length; i += 4) {
            var u = px[i] * 4;                     // grayscale: R = index
            px[i] = s.lut[u]; px[i + 1] = s.lut[u + 1];
            px[i + 2] = s.lut[u + 2]; px[i + 3] = s.lut[u + 3];
        }
        octx.putImageData(id, 0, 0);
        ctx.clearRect(0, 0, S, S);
        ctx.fillStyle = '#0b1220';
        ctx.fillRect(0, 0, S, S);
        /* Crisp, not smoothed: each 2-km grid cell shows as its own block, so the image reads at the resolution the
           data has (author, 2026-10-25). The viewer canvas is sized to device pixels (drawStripFrame), so the blocks
           land on whole device pixels instead of being re-blurred by the browser's CSS scaling. */
        ctx.imageSmoothingEnabled = false;
        ctx.drawImage(off, 0, 0, S, S);
        ctx.imageSmoothingEnabled = true;
        drawStripOverlay(ctx, S, m.times[idx]);
    }

    /* The viewer draws in FRV_S (480) logical units -- the overlay's fonts and line widths are tuned to that -- on a
       backing store of the canvas's on-screen size in device pixels, so the crisp IR blocks are not resampled again by
       the browser. Returns the logical-to-device scale. */
    var FRV_S = 480;
    function frvDeviceScale(cv) {
        var css = cv.clientWidth;
        var dev = css ? Math.round(css * (window.devicePixelRatio || 1)) : FRV_S;
        if (cv.width !== dev) { cv.width = dev; cv.height = dev; }
        return dev / FRV_S;
    }
    var _frvResizeT = null;
    window.addEventListener('resize', function () {
        clearTimeout(_frvResizeT);
        _frvResizeT = setTimeout(function () { if (_strip) drawStripFrame(_strip.idx); }, 120);
    });

    function drawStripFrame(idx) {
        var s = _strip;
        if (!s) return;
        s.idx = idx;
        var m = s.meta;
        stripSheet(Math.floor(idx / m.per_sheet)).then(function (img) {
            if (_strip !== s || s.idx !== idx) return;
            var cv = document.getElementById('exp-frv');
            if (!cv) return;
            var ctx = cv.getContext('2d');
            ctx.setTransform(1, 0, 0, 1, 0, 0);
            var k = frvDeviceScale(cv);
            ctx.setTransform(k, 0, 0, k, 0, 0);
            renderStripInto(ctx, FRV_S, idx, img);
            var lbl = document.getElementById('exp-frv-time');
            if (lbl) {
                lbl.textContent = m.times[idx].slice(5, 16)
                    .replace('T', ' ') + 'Z' + stripInfo(m.times[idx], true);
            }
            onFrameChange(m.times[idx], idx === s.i1);
        }).catch(function () {});
    }

    /* Coastlines: full-resolution Natural Earth 10 m lines (at a ±200 km
       window the map's simplified copy is visibly chunky), pre-split into
       10°×10° static tiles (assets/coastlines/tiles10/, the set TC-RADAR's
       focus view uses, bin/build_coastline_tiles.py). A frame touches 1-4
       tiles, so a storm costs tens of KB instead of the 3 MB whole-world
       file, which on a phone competed with the frame sheets for bandwidth.
       Tiles stay cached for the session; a tile or index that fails to load
       counts as empty rather than being retried on every redraw. */
    var COAST_TILES = 'assets/coastlines/tiles10/';
    var _coastIndex = null;      // Set of existing tile names; false if unavailable
    var _coastIndexReq = null;
    var _coastTile = {};         // name -> [{c: [[lon,lat]...], bb}] or in-flight Promise

    function coastIndex() {
        if (!_coastIndexReq) {
            _coastIndexReq = fetch(COAST_TILES + 'index.json')
                .then(function (r) {
                    if (!r.ok) throw new Error('HTTP ' + r.status);
                    return r.json();
                })
                .then(function (j) { _coastIndex = new Set((j && j.tiles) || []); })
                .catch(function () { _coastIndex = false; });
        }
        return _coastIndexReq;
    }

    function coastTile(name) {
        var have = _coastTile[name];
        if (Array.isArray(have)) return Promise.resolve(have);
        if (have) return have;
        _coastTile[name] = fetch(COAST_TILES + name)
            .then(function (r) {
                if (!r.ok) throw new Error('HTTP ' + r.status);
                return r.json();
            })
            .then(function (g) {
                return ((g.geometry || {}).coordinates || []).map(function (c) {
                    var w = 999, s_ = 999, e = -999, n = -999;
                    c.forEach(function (p) {
                        if (p[0] < w) w = p[0];
                        if (p[0] > e) e = p[0];
                        if (p[1] < s_) s_ = p[1];
                        if (p[1] > n) n = p[1];
                    });
                    return { c: c, bb: [w, s_, e, n] };
                });
            })
            .catch(function () { return []; })
            .then(function (lines) { _coastTile[name] = lines; return lines; });
        return _coastTile[name];
    }

    function coastMargin(ext) { return ext / 111.32 + 2.5; }   // deg box around a center

    /* Existing tiles within `margin` degrees of a center (named by their
       south-west corner, longitude wrapped to [-180, 180)). */
    function coastTileNames(clat, clon, margin) {
        var out = [];
        var s0 = Math.floor((clat - margin) / 10) * 10;
        var n0 = Math.floor((clat + margin) / 10) * 10;
        var w0 = Math.floor((clon - margin) / 10) * 10;
        var e0 = Math.floor((clon + margin) / 10) * 10;
        for (var la = Math.max(-90, s0); la <= Math.min(80, n0); la += 10) {
            for (var lo = w0; lo <= e0; lo += 10) {
                var nm = la + '_' + ((((lo + 180) % 360) + 360) % 360 - 180) + '.json';
                if (_coastIndex.has(nm)) out.push(nm);
            }
        }
        return out;
    }

    /* Lines around one frame center: the loaded tiles' lines now, plus a
       Promise for any still in flight (null when complete). */
    function coastAround(clat, clon, ext) {
        if (_coastIndex === false) return { lines: [], pending: null };
        if (!_coastIndex) return { lines: [], pending: coastIndex() };
        var lines = [], wait = [];
        coastTileNames(clat, clon, coastMargin(ext)).forEach(function (nm) {
            var t = _coastTile[nm];
            if (Array.isArray(t)) Array.prototype.push.apply(lines, t);
            else wait.push(coastTile(nm));
        });
        return { lines: lines, pending: wait.length ? Promise.all(wait) : null };
    }

    /* The GIF draws every frame synchronously: load all the tiles under any
       of its frames first. */
    function ensureCoastFor(idxs) {
        var s = _strip;
        return coastIndex().then(function () {
            if (!_coastIndex || !s) return null;
            var ext = s.meta.extent_km || 200, want = {};
            idxs.forEach(function (ix) {
                var f = s.frameByTime[s.meta.times[ix]];
                if (f && f.center_lat != null) {
                    coastTileNames(f.center_lat, f.center_lon, coastMargin(ext))
                        .forEach(function (nm) { want[nm] = true; });
                }
            });
            return Promise.all(Object.keys(want).map(coastTile));
        });
    }

    function drawCoast(ctx, lines, ext, clat, clon, X, Y) {
        var margin = coastMargin(ext);
        var coslat = Math.cos(clat * Math.PI / 180);
        ctx.save();
        ctx.strokeStyle = 'rgba(250,240,160,0.85)';
        ctx.lineWidth = 1.2;
        lines.forEach(function (L) {
            /* Cheap bbox reject in lon/lat space, dateline-normalized. */
            var dW = ((L.bb[0] - clon + 540) % 360) - 180;
            var dE = ((L.bb[2] - clon + 540) % 360) - 180;
            if ((dW > margin && dE > margin) ||
                (dW < -margin && dE < -margin) ||
                L.bb[3] < clat - margin || L.bb[1] > clat + margin) return;
            ctx.beginPath();
            var pen = false;
            L.c.forEach(function (p) {
                var dx = (((p[0] - clon + 540) % 360) - 180) *
                    111.32 * coslat;
                var dy = (p[1] - clat) * 111.32;
                if (Math.abs(dx) > ext * 1.25 || Math.abs(dy) > ext * 1.25) {
                    pen = false;
                    return;
                }
                if (pen) ctx.lineTo(X(dx), Y(dy));
                else ctx.moveTo(X(dx), Y(dy));
                pen = true;
            });
            ctx.stroke();
        });
        ctx.restore();
    }

    /* km -> canvas px for the ±extent domain, north up. Layer stack, all
       user-toggleable: coastlines, range rings, RMW ring (GHOST size),
       L/M centers + tilt vector (TILT-RF), shear vector inset. */
    /* radius for an image time: exact frame, else the latest at or before it within 3 h (images run every 10 min,
       published frames every 30, so an exact-time lookup left most images -- the newest included -- without a ring) */
    function rmwAt(s, t) {
        if (s.rmwBy[t] != null) return s.rmwBy[t];
        if (!s.rmwT) s.rmwT = Object.keys(s.rmwBy).sort();
        var best = null;
        for (var i = s.rmwT.length - 1; i >= 0; i--) { if (s.rmwT[i] <= t) { best = s.rmwT[i]; break; } }
        return (best && (new Date(t) - new Date(best)) <= 3 * 3.6e6) ? s.rmwBy[best] : null;
    }
    /* the GHOST page's ring follows the hybrid RMW once it has loaded */
    function seedRmwHybrid(s) {
        var p = s && _rmwH[s.atcf];
        if (!p || M.key !== 'blend') return false;
        s.rmwBy = {};
        p.frames.forEach(function (f) {
            if (f.rmw_km != null && isFinite(f.rmw_km)) s.rmwBy[f.t] = f.rmw_km;
        });
        s.rmwT = null;
        return true;
    }
    function drawStripOverlay(ctx, S, t) {
        var s = _strip;
        var ext = s.meta.extent_km || 200;
        function X(km) { return (km + ext) / (2 * ext) * S; }
        function Y(km) { return (ext - km) / (2 * ext) * S; }
        var f = s.frameByTime[t];
        var tf = s.tiltBy[t];
        var rw = rmwAt(s, t);
        ctx.lineJoin = 'round'; ctx.miterLimit = 2;
        if (_frvOpt.coast && f && f.center_lat != null) {
            var co = coastAround(f.center_lat, f.center_lon, ext);
            if (co.lines.length) {
                drawCoast(ctx, co.lines, ext, f.center_lat, f.center_lon, X, Y);
            }
            if (co.pending) {
                var want = s.idx;
                co.pending.then(function () {
                    if (_strip === s && s.idx === want) drawStripFrame(want);
                });
            }
        }
        ctx.save();
        if (_frvOpt.rings) {
            ctx.strokeStyle = 'rgba(255,255,255,0.45)';
            ctx.setLineDash([4, 4]);
            ctx.lineWidth = 1;
            [50, 100, 150].forEach(function (r) {
                ctx.beginPath();
                ctx.arc(X(0), Y(0), r / (2 * ext) * S, 0, 2 * Math.PI);
                ctx.stroke();
            });
            ctx.setLineDash([]);
            /* Each ring labeled where it crosses the lower-right diagonal -- clear of the RMW label (top of its ring),
               the shear badge (top-right corner) and the center glyphs -- on a small dark pill so the dashes don't
               run through the text. */
            ctx.font = '600 9.5px -apple-system, sans-serif';
            ctx.textAlign = 'center';
            ctx.textBaseline = 'middle';
            [50, 100, 150].forEach(function (r) {
                var lx = X(r * Math.SQRT1_2), ly = Y(-r * Math.SQRT1_2), txt = r + ' km';
                var w = ctx.measureText(txt).width + 8;
                ctx.fillStyle = 'rgba(11,18,32,0.62)';
                ctx.beginPath();
                if (ctx.roundRect) ctx.roundRect(lx - w / 2, ly - 7, w, 14, 7); else ctx.rect(lx - w / 2, ly - 7, w, 14);
                ctx.fill();
                ctx.fillStyle = 'rgba(255,255,255,0.9)';
                ctx.fillText(txt, lx, ly + 0.5);
            });
        }
        function glyph(txt, xkm, ykm, color, size) {
            ctx.font = 'bold ' + (size || 15) +
                'px -apple-system, sans-serif';
            ctx.textAlign = 'center';
            ctx.textBaseline = 'middle';
            ctx.lineWidth = 3;
            ctx.strokeStyle = color === '#ffffff' ? '#000000' : '#ffffff';
            ctx.strokeText(txt, X(xkm), Y(ykm));
            ctx.fillStyle = color;
            ctx.fillText(txt, X(xkm), Y(ykm));
        }
        if (_frvOpt.rmw && rw != null) {
            ctx.strokeStyle = 'rgba(103,232,249,0.95)';   // cyan: size ring
            ctx.lineWidth = 1.6;
            ctx.beginPath();
            ctx.arc(X(0), Y(0), rw / (2 * ext) * S, 0, 2 * Math.PI);
            ctx.stroke();
            ctx.font = '10px -apple-system, sans-serif';
            ctx.textAlign = 'center';
            ctx.textBaseline = 'bottom';
            ctx.lineWidth = 2.5;
            ctx.strokeStyle = '#000000';
            ctx.strokeText('RMW ' + Math.round(rw) + ' km', X(0), Y(rw) - 3);
            ctx.fillStyle = 'rgba(103,232,249,0.95)';
            ctx.fillText('RMW ' + Math.round(rw) + ' km', X(0), Y(rw) - 3);
        }
        if (_frvOpt.tilt) {
            /* Aircraft-observed mid-level center when a TDR fix sits within
               30 min of this frame (matching the verification pairing
               window). Drawn FIRST so the model glyphs stay legible when
               estimate and observation coincide — which is the good case —
               and the offset label flips to whichever side M isn't on. */
            var tms = new Date(t).getTime();
            (s.tdrObs || []).forEach(function (ob) {
                var off = ob.ms - tms;
                if (Math.abs(off) > 30 * 60e3) return;
                var mins = Math.round(Math.abs(off) / 60e3);
                ctx.save();
                ctx.translate(X(ob.x), Y(ob.y));
                ctx.rotate(Math.PI / 4);
                ctx.lineWidth = 2;
                ctx.strokeStyle = '#000000';
                ctx.strokeRect(-5, -5, 10, 10);
                ctx.fillStyle = '#ffffff';
                ctx.fillRect(-5, -5, 10, 10);
                ctx.restore();
                var lbl = mins <= 10 ? 'obs'
                    : 'obs ' + (off > 0 ? '+' : '−') + mins + 'm';
                var mNear = tf && tf.ok && tf.x != null &&
                    Math.hypot(X(tf.x) - X(ob.x), Y(tf.y) - Y(ob.y)) < 26;
                var below = !(mNear && Y(tf.y) >= Y(ob.y));
                ctx.font = '9px -apple-system, sans-serif';
                ctx.textAlign = 'center';
                ctx.textBaseline = below ? 'top' : 'bottom';
                ctx.lineWidth = 2.5;
                ctx.strokeStyle = '#000000';
                ctx.strokeText(lbl, X(ob.x), Y(ob.y) + (below ? 8 : -8));
                ctx.fillStyle = '#ffffff';
                ctx.fillText(lbl, X(ob.x), Y(ob.y) + (below ? 8 : -8));
            });
            if (tf && tf.ok && tf.x != null) {
                ctx.strokeStyle = '#d97706';
                ctx.lineWidth = 2;
                ctx.beginPath();
                ctx.moveTo(X(0), Y(0));
                ctx.lineTo(X(tf.x), Y(tf.y));
                ctx.stroke();
                glyph('M', tf.x, tf.y, '#d97706');
            }
            /* 'L' when a low/mid pair is meaningful (tilt data exists or
               this IS the tilt page); a plain center cross otherwise. */
            glyph((M.panels.tilt || tf) ? 'L' : '+', 0, 0, '#ffffff');
        }
        if (_frvOpt.shear && tf && tf.sddc != null && isFinite(tf.sddc)) {
            /* Shear badge, top-right: a dark rounded card so the arrow reads over cold white tops as well as warm
               clear air; a filled, outlined arrowhead; the shaft's length grows with the magnitude (0 -> 30+ kt), so a
               glance separates weak from strong shear before the number is read. Points along sddc (the heading of
               the 200-850 hPa shear vector, i.e. downshear). */
            var mag = (tf.shdc != null && isFinite(tf.shdc)) ? tf.shdc : null;
            var th = tf.sddc * Math.PI / 180;
            var ux = Math.sin(th), uy = -Math.cos(th);          // canvas y points down
            var bw = 62, bh = 78, bx = S - bw - 8, by = 8;
            var acx = bx + bw / 2, acy = by + 41;
            var half = mag === null ? 13 : 6 + 12 * Math.min(mag, 30) / 30;
            var hl = 8, hw = 5.5;                                // arrowhead length / half-width
            var tx = acx - ux * half, ty = acy - uy * half;     // tail
            var px = acx + ux * half, py = acy + uy * half;     // tip
            var bxs = px - ux * hl, bys = py - uy * hl;         // arrowhead base
            ctx.fillStyle = 'rgba(11,18,32,0.62)';
            ctx.strokeStyle = 'rgba(255,255,255,0.22)';
            ctx.lineWidth = 1;
            ctx.beginPath();
            if (ctx.roundRect) ctx.roundRect(bx, by, bw, bh, 8); else ctx.rect(bx, by, bw, bh);
            ctx.fill(); ctx.stroke();
            ctx.textAlign = 'center';
            ctx.textBaseline = 'middle';
            ctx.fillStyle = 'rgba(255,255,255,0.72)';
            ctx.font = '600 8.5px -apple-system, sans-serif';
            ctx.fillText('SHEAR', acx, by + 11);
            function head() {
                ctx.beginPath();
                ctx.moveTo(px, py);
                ctx.lineTo(bxs - uy * hw, bys + ux * hw);
                ctx.lineTo(bxs + uy * hw, bys - ux * hw);
                ctx.closePath();
            }
            ctx.lineCap = 'round';
            ctx.strokeStyle = 'rgba(0,0,0,0.85)';               // halo
            ctx.lineWidth = 5.5;
            ctx.beginPath(); ctx.moveTo(tx, ty); ctx.lineTo(bxs, bys); ctx.stroke();
            ctx.lineWidth = 3; head(); ctx.stroke();
            ctx.strokeStyle = '#ffffff';
            ctx.lineWidth = 2.5;
            ctx.beginPath(); ctx.moveTo(tx, ty); ctx.lineTo(bxs + ux, bys + uy); ctx.stroke();
            ctx.fillStyle = '#ffffff';
            head(); ctx.fill();
            ctx.lineCap = 'butt';
            ctx.fillStyle = '#ffffff';
            ctx.font = '700 12px -apple-system, sans-serif';
            ctx.fillText(mag === null ? '—' : Math.round(mag) + ' kt', acx, by + bh - 11);
        }
        ctx.restore();
    }

    function bindFrameViewer() {
        var sl = document.getElementById('exp-frv-slider');
        if (sl) sl.addEventListener('input', function () {
            stopStripPlay();
            seekStrip(+sl.value);
        });
        _root.querySelectorAll('.exp-frv-opts input').forEach(function (cb) {
            /* The checked ATTRIBUTE is not enough: browser form restoration
               re-applies remembered checkbox states by position across
               reloads, which kept switching the first layer off. Assert the
               property from module state after every render. */
            cb.checked = !!_frvOpt[cb.getAttribute('data-opt')];
            cb.setAttribute('autocomplete', 'off');
            cb.addEventListener('change', function () {
                _frvOpt[cb.getAttribute('data-opt')] = cb.checked;
                track(M.key + '_frame_layer',
                      { layer: cb.getAttribute('data-opt'), on: cb.checked });
                if (_strip) drawStripFrame(_strip.idx);
            });
        });
        /* Step one frame: pauses the loop; stops at the first and last frames rather than wrapping. */
        [['exp-frv-prev', -1], ['exp-frv-next', 1]].forEach(function (b) {
            var btn = document.getElementById(b[0]);
            if (btn) btn.addEventListener('click', function () {
                if (!_strip) return;
                stopStripPlay();
                track(M.key + '_frame_step', { storm: _storm });
                seekStrip(_strip.idx + b[1]);
            });
        });
        var gifBtn = document.getElementById('exp-frv-gif');
        if (gifBtn) gifBtn.addEventListener('click', function () {
            exportStripGif(gifBtn);
        });
        var pl = document.getElementById('exp-frv-play');
        if (pl) pl.addEventListener('click', function () {
            if (_stripTimer) {
                stopStripPlay();
                // Redraw so a "Loading frames…" label gives way to the frame's time.
                if (_strip) drawStripFrame(_strip.idx);
                return;
            }
            if (!_strip) return;
            track(M.key + '_frame_play', { storm: _storm });
            pl.textContent = '❚❚';
            /* The viewer opens on the newest frame; Play there starts the
               loop from the first frame instead of stopping at once. */
            if (_strip.idx >= _strip.i1) seekStrip(_strip.i0);
            var hold = 0;
            _stripTimer = setInterval(function () {
                var s = _strip;
                if (!s) { stopStripPlay(); return; }
                if (hold > 0) { hold--; return; }
                var per = s.meta.per_sheet;
                var nxt = s.idx >= s.i1 ? s.i0 : s.idx + 1;
                var k = Math.floor(nxt / per);
                /* Each sheet is ~1 MB: wait for it rather than stepping
                   through frames that can't be drawn yet (the canvas would
                   freeze, then jump), and fetch the next one ahead — the
                   first sheet again near the end, for the restart. A sheet
                   that failed to load is stepped over. */
                if (!s.ready[k] && !s.bad[k]) {
                    var lbl = document.getElementById('exp-frv-time');
                    if (lbl) lbl.textContent = 'Loading frames…';
                    stripSheet(k).catch(function () {});
                    return;
                }
                var ahead = nxt + FRV_AHEAD;
                stripSheet(Math.floor((ahead > s.i1 ? s.i0 : ahead) / per))
                    .catch(function () {});
                seekStrip(nxt);
                // Hold the newest frame before looping, as the monitor's loops do.
                if (nxt === s.i1) hold = FRV_LAST_HOLD;
            }, FRV_TICK_MS);
        });
    }

    /* ---- GIF export of the archived frame loop ----
       Encoded client-side with the vendored gifenc (~8 kB), one GLOBAL
       palette sampled across the loop (per-frame quantization makes smooth
       IR ramps flicker — the GC-ATLAS exporter learned this the hard way),
       frames rendered through the SAME path as the on-screen viewer so the
       current layer toggles are baked in. Saved via TCExport, the one save
       path. Memory stays flat: each frame is palettized and written to the
       encoder immediately, never held as RGBA. */
    var GIF_MAX_FRAMES = 150;
    var GIF_SIZE = 480;
    var GIF_DELAY_MS = 100;

    function drawGifCaption(ctx, S, t) {
        var j = _series[_storm] || {};
        var name = (j.name ? j.name + ' ' : '') + (_storm || '');
        ctx.save();
        ctx.fillStyle = 'rgba(11,18,32,0.82)';
        ctx.fillRect(0, S - 22, S, 22);
        ctx.font = '11px -apple-system, sans-serif';
        ctx.textBaseline = 'middle';
        ctx.fillStyle = '#e2e8f0';
        ctx.textAlign = 'left';
        ctx.fillText(name + ' · ' + t.slice(5, 16).replace('T', ' ') + 'Z' +
                     stripInfo(t), 8, S - 11);
        ctx.textAlign = 'right';
        ctx.fillStyle = '#94a3b8';
        ctx.fillText('tcatlas.org · EXPERIMENTAL', S - 8, S - 11);
        ctx.restore();
    }

    function exportStripGif(btn) {
        if (!_strip || !window.TCExport || btn.disabled) return;
        var s = _strip, m = s.meta;
        track(M.key + '_frame_gif', { storm: _storm });
        var count = s.i1 - s.i0 + 1;
        var stride = Math.ceil(count / GIF_MAX_FRAMES);
        var idxs = [];
        for (var i = s.i0; i <= s.i1; i += stride) idxs.push(i);
        btn.disabled = true;
        var label0 = btn.textContent;
        btn.textContent = 'GIF …';
        var off = document.createElement('canvas');
        off.width = GIF_SIZE; off.height = GIF_SIZE;
        var ctx = off.getContext('2d', { willReadFrequently: true });
        var sheets = {};
        var need = {};
        idxs.forEach(function (ix) {
            need[Math.floor(ix / m.per_sheet)] = true;
        });
        Promise.all([
            _frvOpt.coast ? ensureCoastFor(idxs) : Promise.resolve(null),
            /* './' is load-bearing: import() rejects bare specifiers (they
               read as module names), unlike fetch(). Resolves against the
               document (site root), same as every other asset path here. */
            import('./assets/vendor/gifenc/gifenc.esm.js'),
            Promise.all(Object.keys(need).map(function (k) {
                return stripSheet(+k).then(function (im) { sheets[k] = im; });
            }))
        ]).then(function (res) {
            var enc = res[1];
            if (_strip !== s) throw new Error('storm changed');
            function draw(ix) {
                renderStripInto(ctx, GIF_SIZE, ix, sheets[
                    Math.floor(ix / m.per_sheet)]);
                drawGifCaption(ctx, GIF_SIZE, m.times[ix]);
                return ctx.getImageData(0, 0, GIF_SIZE, GIF_SIZE);
            }
            /* Pass 1: global palette from every ~8th frame, spatially
               subsampled 4x — plenty for a 256-color ramp. */
            var samp = [];
            for (var a = 0; a < idxs.length; a += 8) {
                var d = draw(idxs[a]).data;
                for (var p = 0; p < d.length; p += 16) {
                    samp.push(d[p], d[p + 1], d[p + 2], 255);
                }
            }
            var palette = enc.quantize(new Uint8ClampedArray(samp), 256);
            /* Pass 2: palettize + write each frame immediately, chunked so
               the button's progress counter actually paints. */
            var gif = enc.GIFEncoder();
            var kdone = 0;
            function chunk(resolve, reject) {
                try {
                    var until = Math.min(kdone + 10, idxs.length);
                    for (; kdone < until; kdone++) {
                        var id = draw(idxs[kdone]);
                        var indexed = enc.applyPalette(id.data, palette);
                        gif.writeFrame(indexed, GIF_SIZE, GIF_SIZE, {
                            palette: palette,
                            delay: kdone === idxs.length - 1
                                ? 600 : GIF_DELAY_MS
                        });
                    }
                    btn.textContent = 'GIF ' + kdone + '/' + idxs.length;
                    if (kdone < idxs.length) {
                        setTimeout(function () { chunk(resolve, reject); }, 0);
                    } else {
                        gif.finish();
                        resolve(new Blob([gif.bytes()],
                                         { type: 'image/gif' }));
                    }
                } catch (e) { reject(e); }
            }
            return new Promise(chunk);
        }).then(function (blob) {
            return TCExport.save(blob, 'TC-ATLAS_' + M.name + '_' + _storm +
                                 '_frames.gif');
        }).catch(function (e) {
            /* Never swallow silently — the dead-save-button lesson. */
            if (window.console) console.warn('frame GIF export failed', e);
        }).then(function () {
            btn.disabled = false;
            btn.textContent = label0;
        });
    }

    /* Plotly hands date-axis click values back as 'YYYY-MM-DD HH:MM[:SS]'
       with NO timezone; new Date() reads that as the viewer's LOCAL time, which
       put chart-click seeks hours off outside UTC. Every chart here is in UTC. */
    function plotlyUtcMs(x) {
        if (x instanceof Date) return x.getTime();
        var s = String(x);
        if (/^\d{4}-\d{2}-\d{2}[ T]\d{2}:\d{2}/.test(s) && !/(Z|[+-]\d{2}:?\d{2})$/.test(s))
            s = s.replace(' ', 'T') + 'Z';
        return new Date(s).getTime();
    }

    /* Chart click -> seek the viewer to the nearest frame. Bound after
       every Plotly.react; removeAllListeners keeps it single. */
    function bindChartSeek(el) {
        if (!el || typeof el.on !== 'function') return;
        if (el.removeAllListeners) el.removeAllListeners('plotly_click');
        el.on('plotly_click', function (ev) {
            var whyOn = _showWhy && _whyT && _whyT.length && ev.points && ev.points.length &&
                _storm && _series[_storm] && document.getElementById('exp-why');
            if (whyOn) {
                /* unified hover: points[0] can be any trace (a comparator fix at its
                   own time) -- take GHOST's own point, which sits at the cursor's frame */
                var pg = ev.points.filter(function (p) {
                    return p.data && p.data.name === M.name; })[0] || ev.points[0];
                var xw = plotlyUtcMs(pg.x), bw = Infinity, kw = 0;
                _whyT.forEach(function (t, q) {
                    var d = Math.abs(new Date(t).getTime() - xw); if (d < bw) { bw = d; kw = q; } });
                _whyIdx = kw;
                track(M.key + '_why_chart_seek', { storm: _storm });
                drawWhy(_series[_storm]);
            }
            if (!_strip || !ev.points || !ev.points.length) return;
            var tms = plotlyUtcMs(ev.points[0].x);
            var best = _strip.i0, bd = Infinity;
            for (var i = _strip.i0; i <= _strip.i1; i++) {
                var d = Math.abs(new Date(_strip.meta.times[i]).getTime() - tms);
                if (d < bd) { bd = d; best = i; }
            }
            stopStripPlay();
            track(M.key + '_chart_seek', { storm: _storm });
            seekStrip(best);
            var box = document.getElementById('exp-frames');
            if (box && !whyOn) box.scrollIntoView({ behavior: 'smooth',
                                                    block: 'nearest' });
        });
    }

    /* ---------------- conditional-distribution panel ---------------- */

    /* Full predictive distribution for the LATEST frame, as a CDF: for each
       stored percentile, x = estimate + conditional OOF error quantile,
       y = cumulative probability. The long right tail at high intensities is
       real information — storms whose frames carried similar predictions
       have verified far above them (that's where the monsters live). */
    function drawDist(j) {
        var box = document.getElementById('exp-dist');
        if (!box || typeof Plotly === 'undefined') return;
        var v = lastFiniteFrame(j.frames || [], 'vmax_kt');
        if (!v || !j.vmax_dist || !j.vmax_dist.err_q) {
            /* dist_note: the producer's reason when a basin has no held-out
               errors at all (North Indian Ocean), which republishing won't fix */
            box.innerHTML = '<div class="exp-empty">' + (j.dist_note ||
                'No distribution lookup in this storm\u2019s file yet ' +
                '(republish to populate).') + '</div>';
            return;
        }
        box.innerHTML =
            '<div class="exp-shap-head">Predictive distributions \u2014 ' +
            v.t.slice(5, 16).replace('T', ' ') + 'Z' +
            '<span class="exp-shap-sub">calibrated from storm-held-out CV ' +
            'frames with similar predicted values (bin sample size on each ' +
            'panel). The right tail of the wind panel is real information: ' +
            'it reflects storms that verified far above similar predictions ' +
            '\u2014 near the Cat-5 ceiling the point estimate is ' +
            'analog-limited and the tail carries the monster risk. RMW band ' +
            'pending its own CV artifact.</span></div>' +
            '<div class="exp-shap-grid">' +
            '<div id="exp-dist-v"></div><div id="exp-dist-p"></div></div>';
        cdfFig('exp-dist-v', j, 'vmax_dist', 'vmax_kt', 'Vmax (kt)', 'btk_vmax_kt');
        cdfFig('exp-dist-p', j, 'pmin_dist', 'pmin_hpa', 'Pmin (hPa)', 'btk_mslp_hpa');
    }

    function cdfFig(elId, j, key, field, label, refField) {
        var d = j[key];
        var v = lastFiniteFrame(j.frames || [], field);
        var el = document.getElementById(elId);
        if (!el) return;
        if (!d || !d.err_q || !d.pcts || !v) { el.innerHTML = ''; return; }
        var cap = key === 'pmin_dist' ? pBound(v.f) : Infinity;   // §58 bound
        var xs = [], ys = [];
        d.pcts.forEach(function (pc) {
            var e = distErrAt(j, v.v, pc, key);
            if (e !== null) { xs.push(Math.min(v.v + e, cap)); ys.push(pc); }
        });
        if (xs.length < 4) { el.innerHTML = ''; return; }
        var bi = distBin(j, v.v, key);
        var n = (d.n && bi >= 0) ? d.n[bi] : null;
        var q25 = Math.min(v.v + (distErrAt(j, v.v, 25, key) || 0), cap);
        var q75 = Math.min(v.v + (distErrAt(j, v.v, 75, key) || 0), cap);
        var dark = document.documentElement.getAttribute('data-theme') === 'dark';
        var grid = dark ? '#1e293b' : '#e2e8f0';
        var fc = dark ? '#cbd5e1' : '#334155';
        var ref = refField ? lastFiniteFrame(j.frames || [], refField) : null;
        var shapes = [
            { type: 'rect', xref: 'x', yref: 'paper', x0: q25, x1: q75,
              y0: 0, y1: 1, fillcolor: 'rgba(244,63,94,0.10)',
              line: { width: 0 }, layer: 'below' },
            { type: 'line', xref: 'x', yref: 'paper', x0: v.v, x1: v.v,
              y0: 0, y1: 1, line: { color: MODEL_COL, width: 2 } }
        ];
        var ann = [{
            x: v.v, y: 0.97, xref: 'x', yref: 'paper', showarrow: false,
            text: M.name + ' ' + Math.round(v.v),
            font: { size: 10, color: MODEL_COL }, xanchor: 'left'
        }];
        if (ref) {
            shapes.push({ type: 'line', xref: 'x', yref: 'paper',
                x0: ref.v, x1: ref.v, y0: 0, y1: 1,
                line: { color: fc, width: 1.4, dash: 'dash' } });
            ann.push({ x: ref.v, y: 0.06, xref: 'x', yref: 'paper',
                showarrow: false, text: (j.agency || 'NHC') + ' ' +
                Math.round(ref.v), font: { size: 10, color: fc },
                xanchor: 'right' });
        }
        Plotly.react(elId, [{
            x: xs, y: ys, mode: 'lines+markers',
            line: { color: MODEL_COL, width: 2, shape: 'spline' },
            marker: { size: 5, color: MODEL_COL },
            hovertemplate: '%{y}% of similar CV frames verified \u2264 ' +
                '%{x:.0f}<extra></extra>'
        }], {
            height: 290, margin: { l: 48, r: 14, t: 22, b: 42 },
            title: { text: label + (n ? ' \u2014 n=' + n : ''),
                     font: { size: 11 } },
            paper_bgcolor: 'rgba(0,0,0,0)',
            plot_bgcolor: dark ? 'rgba(15,23,42,0.55)' : 'rgba(248,250,252,0.7)',
            font: { color: fc, size: 10 },
            shapes: shapes, annotations: ann,
            xaxis: { title: { text: label, font: { size: 10 } },
                     gridcolor: grid },
            yaxis: { title: { text: 'cumulative %', font: { size: 10 } },
                     gridcolor: grid, range: [0, 100] }
        }, { displayModeBar: false, responsive: true })
          .then(function () { Plotly.Plots.resize(elId); });
    }

    /* ---------------- center-track mini-map ---------------- */

    /* The producer publishes the IR-recentered center for every frame
       (center_lat/lon, and since 2026-10-26 center_how). Full-lifetime
       track colored by model intensity; the symbol says where each center
       came from (centerSymbol): found in the image, the agency track
       between its analyses, or an estimate past the latest analysis. */
    function drawTrack(j) {
        var box = document.getElementById('exp-track');
        if (!box || typeof Plotly === 'undefined') return;
        var fr = (j.frames || []).filter(function (f) {
            return f.center_lat !== null && f.center_lat !== undefined &&
                   f.center_lon !== null && f.center_lon !== undefined;
        });
        if (fr.length < 2) {
            box.innerHTML = '<div class="exp-empty">No center-fix positions ' +
                'published for this storm yet.</div>';
            return;
        }
        var lats = fr.map(function (f) { return f.center_lat; });
        var lons = fr.map(function (f) { return f.center_lon; });
        /* Dateline-crossing track (CP basin): unwrap so the range is contiguous. */
        if (Math.max.apply(null, lons) - Math.min.apply(null, lons) > 180) {
            lons = lons.map(function (l) { return l < 0 ? l + 360 : l; });
        }
        var cols = fr.map(function (f) {
            return SS_COLORS[windToCategory(f.vmax_kt)]; });
        var hows = fr.map(function (f) { return centerHow(f, j); });
        var syms = hows.map(centerSymbol);
        var hover = fr.map(function (f, k) {
            var cat = windToCategory(f.vmax_kt);
            return f.t.slice(5, 16).replace('T', ' ') + 'Z — ' +
                (f.vmax_kt != null ? Math.round(f.vmax_kt) + ' kt (' +
                    categoryShort(cat) + ')' : '—') +
                (f.rmw_km != null ? ' · RMW ' + Math.round(f.rmw_km) + ' km' : '') +
                (centerLabel(hows[k], j) ? ' · center: ' + centerLabel(hows[k], j) : '');
        });
        var dark = document.documentElement.getAttribute('data-theme') === 'dark';
        var grid = dark ? '#1e293b' : '#e2e8f0';
        var latPad = 2, lonPad = 2.5;
        var lo = Math.min.apply(null, lons), hi = Math.max.apply(null, lons);
        var la = Math.min.apply(null, lats), lb = Math.max.apply(null, lats);

        box.innerHTML =
            '<div class="exp-plan-head">' +
            '<span class="exp-shap-head" style="margin:0">' + M.name + ' center track</span>' +
            '<button class="exp-range exp-dl" id="exp-track-dl" ' +
            'title="Download track map as PNG" ' +
            'aria-label="Download track map as PNG">&#x2913; Download</button>' +
            '</div>' +
            '<div class="exp-shap-head" style="font-weight:400">' +
            '<span class="exp-shap-sub" style="margin-top:0">full lifetime, colored by ' + M.name + ' ' +
            'intensity. Filled circles = center found in the infrared image (eye lock); open circles = the ' +
            'interpolated ' + (j.agency || 'NHC') + ' track between its analyses; open diamonds = past the ' +
            'latest analysis (CIMSS forecast interpolation, an ARCHER fix, the last eye lock moved with the storm, ' +
            'or extrapolation). Hover a point for its source.</span></div>' +
            '<div id="exp-track-map"></div>' +
            '<div class="exp-track-leg" id="exp-track-leg"></div>';
        var tDl = document.getElementById('exp-track-dl');
        if (tDl) tDl.addEventListener('click', function () { saveTrackPng(tDl, j); });
        var leg = document.getElementById('exp-track-leg');
        if (leg) {
            var legHtml = '';
            ['TD', 'TS', 'C1', 'C2', 'C3', 'C4', 'C5'].forEach(function (k) {
                legHtml += '<span><i style="background:' + SS_COLORS[k] +
                    '"></i>' + categoryShort(k) + '</span>';
            });
            legHtml += '<span><i class="open"></i>' + (j.agency || 'NHC') + ' track</span>' +
                '<span>&#9671; past the latest analysis</span>';
            leg.innerHTML = legHtml;
        }

        var traces = [
            { type: 'scattergeo', mode: 'lines', lat: lats, lon: lons,
              line: { color: dark ? '#475569' : '#94a3b8', width: 1 },
              hoverinfo: 'skip', showlegend: false },
            { type: 'scattergeo', mode: 'markers', lat: lats, lon: lons,
              marker: { size: 6, color: cols, symbol: syms,
                        line: { width: 0.5,
                                color: dark ? '#0f172a' : '#ffffff' } },
              text: hover, hoverinfo: 'text', showlegend: false },
            /* current position, emphasised */
            { type: 'scattergeo', mode: 'markers', lat: [lats[lats.length - 1]],
              lon: [lons[lons.length - 1]],
              marker: { size: 12, color: cols[cols.length - 1],
                        symbol: syms[syms.length - 1],
                        line: { width: 2,
                                color: dark ? '#e2e8f0' : '#0f172a' } },
              text: [hover[hover.length - 1]], hoverinfo: 'text',
              showlegend: false }
        ];
        /* Geo plots letterbox inside a fixed height (the projection keeps its
           own aspect), so derive the height from the track's lat/lon extent
           and the container width instead of hardcoding it — otherwise a
           long low-latitude track swims in vertical whitespace on phones. */
        var mapEl = document.getElementById('exp-track-map');
        var mapW = (mapEl && mapEl.clientWidth) || 800;
        var aspect = (lb - la + 2 * latPad) / Math.max(1, hi - lo + 2 * lonPad);
        var mapH = Math.max(240, Math.min(520, Math.round(mapW * aspect * 1.15)));
        Plotly.react('exp-track-map', traces, {
            height: mapH, margin: { l: 0, r: 0, t: 4, b: 0 },
            paper_bgcolor: 'rgba(0,0,0,0)',
            geo: {
                projection: { type: 'mercator' },
                lonaxis: { range: [lo - lonPad, hi + lonPad],
                           showgrid: true, gridcolor: grid, dtick: 5 },
                lataxis: { range: [la - latPad, lb + latPad],
                           showgrid: true, gridcolor: grid, dtick: 5 },
                resolution: 50,
                showland: true,
                landcolor: dark ? '#1e293b' : '#e2e8f0',
                showocean: true,
                oceancolor: dark ? 'rgba(15,23,42,0.55)' : 'rgba(248,250,252,0.7)',
                showcoastlines: true,
                coastlinecolor: dark ? '#475569' : '#94a3b8',
                showcountries: true,
                countrycolor: dark ? '#334155' : '#cbd5e1',
                bgcolor: 'rgba(0,0,0,0)'
            }
        }, { displayModeBar: false, responsive: true })
          .then(function () { Plotly.Plots.resize('exp-track-map'); });
    }

    /* Track map -> PNG with the site footer (logo + URL + disclaimer).
       Geo figures cannot go through Plotly's PNG rasterizer on Safari (the
       complex basemap SVG comes back BLANK -- see the genesis composite in
       realtime_ir.js, _panelExportURL), so this exports SVG, base64-encodes
       it and draws it onto a canvas at 2x, then hands the blob to TCExport
       (the ONE save path). The logo is embedded as a data URI: an <image>
       with a relative href inside an SVG-as-image does not resolve. */
    var _logoDataUrl = null;
    function logoDataUrl() {
        if (_logoDataUrl) return Promise.resolve(_logoDataUrl);
        return fetch('tc-atlas-favicon-96.png').then(function (r) { return r.blob(); })
            .then(function (b) {
                return new Promise(function (res, rej) {
                    var fr = new FileReader();
                    fr.onload = function () { _logoDataUrl = fr.result; res(_logoDataUrl); };
                    fr.onerror = rej;
                    fr.readAsDataURL(b);
                });
            })
            .catch(function () { return null; });
    }
    function saveTrackPng(btn, j) {
        var gd = document.getElementById('exp-track-map');
        if (!gd || !gd.data || typeof Plotly === 'undefined' || !window.TCExport || !_storm) return;
        track(M.key + '_track_download', { storm: _storm });
        if (btn) btn.disabled = true;
        var dark = document.documentElement.getAttribute('data-theme') === 'dark';
        var bg = dark ? '#0d1117' : '#ffffff';
        var fg = dark ? '#e2e8f0' : '#0f172a';
        var fg2 = dark ? '#94a3b8' : '#475569';
        var fr = j.frames || [];
        var last = fr.length ? fr[fr.length - 1] : null;
        var stamp = last ? last.t.slice(0, 16).replace(/[:T-]/g, '') : '';
        var name = (j.name ? j.name + ' (' + j.storm + ')' : j.storm);
        var W = 1200, TOP = 78, BOT = 118;
        var mapH = Math.round(W * (gd.clientHeight || 400) / Math.max(1, gd.clientWidth || 800));
        mapH = Math.max(320, Math.min(720, mapH));
        var H = TOP + mapH + BOT;
        var lay = JSON.parse(JSON.stringify(gd.layout || {}));
        lay.width = W; lay.height = H;
        lay.margin = { l: 8, r: 8, t: TOP, b: BOT };
        lay.paper_bgcolor = bg;
        if (lay.geo) lay.geo.bgcolor = bg;
        var catLeg = ['TD', 'TS', 'C1', 'C2', 'C3', 'C4', 'C5'].map(function (k) {
            return '<span style="color:' + SS_COLORS[k] + '">&#9679;</span> ' + categoryShort(k);
        }).join('&nbsp;&nbsp;') + '&nbsp;&nbsp;&#9675; ' + (j.agency || 'NHC') + ' track' +
            '&nbsp;&nbsp;&#9671; past the latest analysis';
        var lastTxt = last && last.vmax_kt != null
            ? ' &#183; latest ' + last.t.slice(0, 16).replace('T', ' ') + 'Z: ' +
              Math.round(last.vmax_kt) + ' kt' +
              (last.pmin_hpa != null ? ' / ' + Math.round(last.pmin_hpa) + ' hPa' : '')
            : '';
        lay.annotations = [
            { xref: 'paper', yref: 'paper', x: 0, y: 1, xanchor: 'left', yanchor: 'bottom',
              yshift: 40, showarrow: false, align: 'left',
              text: '<b>' + M.name + ' center track &#8212; ' + name + '</b>',
              font: { size: 18, color: fg } },
            { xref: 'paper', yref: 'paper', x: 0, y: 1, xanchor: 'left', yanchor: 'bottom',
              yshift: 18, showarrow: false, align: 'left',
              text: 'full lifetime, colored by ' + M.name + ' intensity; filled = eye lock, open circle = ' +
                    (j.agency || 'NHC') + ' track, open diamond = past the latest analysis' + lastTxt,
              font: { size: 12, color: fg2 } },
            { xref: 'paper', yref: 'paper', x: 0, y: 0, xanchor: 'left', yanchor: 'top',
              yshift: -14, showarrow: false, align: 'left',
              text: catLeg, font: { size: 12, color: fg2 } },
            { xref: 'paper', yref: 'paper', x: 0.055, y: 0, xanchor: 'left', yanchor: 'top',
              yshift: -44, showarrow: false, align: 'left',
              text: '<b>TC-ATLAS</b> &#183; tcatlas.org', font: { size: 13, color: fg2 } },
            { xref: 'paper', yref: 'paper', x: 0.055, y: 0, xanchor: 'left', yanchor: 'top',
              yshift: -66, showarrow: false, align: 'left',
              text: '<b style="color:#F47321">EXPERIMENTAL</b> &#183; ' + M.name + ' is a ' +
                    'research method (manuscript in preparation) &#8212; <b>not an official ' +
                    'forecast or analysis</b>. Contact the author before citing or redistributing.',
              font: { size: 10.5, color: fg2 } }
        ];
        var fname = 'TC-ATLAS_' + M.name.replace(/\s+/g, '-') + '_track_' + _storm + '_' + stamp + '.png';
        logoDataUrl().then(function (logo) {
            if (logo) {
                /* Layout images take no pixel shift: paper units, where one
                   unit is the plot area (W wide, mapH tall). 26-px logo whose
                   top sits 40 px below the plot area, level with the URL. */
                var px = 26;
                lay.images = [{ source: logo, xref: 'paper', yref: 'paper',
                                x: 0.008, y: -40 / mapH, sizex: px / W, sizey: px / mapH,
                                sizing: 'contain', xanchor: 'left', yanchor: 'top',
                                layer: 'above' }];
            }
            return Plotly.toImage({ data: gd.data, layout: lay }, { format: 'svg', width: W, height: H });
        }).then(function (url) {
            var svg = url.indexOf(';base64,') !== -1
                ? atob(url.slice(url.indexOf(',') + 1))
                : decodeURIComponent(url.slice(url.indexOf(',') + 1));
            var b64 = 'data:image/svg+xml;base64,' + btoa(unescape(encodeURIComponent(svg)));
            return new Promise(function (res, rej) {
                var im = new Image();
                im.onload = function () {
                    var sc = 2, c = document.createElement('canvas');
                    c.width = W * sc; c.height = H * sc;
                    var ctx = c.getContext('2d');
                    ctx.fillStyle = bg; ctx.fillRect(0, 0, c.width, c.height);
                    ctx.drawImage(im, 0, 0, c.width, c.height);
                    c.toBlob(function (blob) { blob ? res(blob) : rej(new Error('toBlob')); }, 'image/png');
                };
                im.onerror = function () { rej(new Error('svg decode')); };
                im.src = b64;
            });
        }).then(function (blob) {
            return TCExport.save(blob, fname);
        }).catch(function (e) {
            if (window.console) console.warn('track map save failed', e);
        }).then(function () { if (btn) btn.disabled = false; });
    }

    /* Plain-language glosses for the SHAP feature names. CONCEPTUAL ONLY —
       each says WHAT a feature measures, never HOW it is computed (no
       formulas, thresholds, kernels or window details); that stays with the
       manuscript. Grounded in the producer's own docstrings
       (build_symmetry_cdo.py, dvorak_feats.py, build_train_table.py,
       build_multiframe_feats.py) — do NOT guess new entries, a wrong gloss
       is worse than none. Suffixes: _km = kernel-smoothed over recent
       frames (NOT kilometers), _tr = its recent trend. */
    var FEATURE_GLOSS = {
        tc_lat: 'Storm latitude',
        age_h: 'Time since the system became a tropical cyclone',
        vmax_init: 'Intensity input to the size model (GHOST’s own estimate)',
        pres_init: 'Central-pressure input to the size model (GHOST’s own estimate)',
        mpi_init: 'Maximum potential intensity of the current ocean–atmosphere environment',
        shdc_init: 'Deep-layer vertical wind shear over the storm',
        sddc_init: 'Heading of the deep-layer shear vector (the downshear direction)',
        rhlo_init: 'Lower-troposphere relative humidity near the storm',
        rhmd_init: 'Mid-troposphere relative humidity near the storm',
        rhhi_init: 'Upper-troposphere relative humidity near the storm',
        pw2m_init: 'Column moisture (precipitable water) near the core',
        pw5m_init: 'Column moisture over the broader storm environment',
        dist2land: 'Distance to the nearest land',
        mot_speed: 'Forward (translation) speed of the storm',
        s0_eye_tb: 'Mean cloud-top warmth inside the eye region',
        s0_eye_tb_max: 'Warmest single eye pixel — subsidence warming, a classic intense-storm signal',
        s0_eye_maxcontrast: 'Warmest eye pixel vs the coldest eyewall ring (warm-eye-over-cold-eyewall contrast)',
        s0_eye_cdo_contrast: 'Mean eye warmth vs the coldest ring of the central overcast',
        s0_cdo_min_tb: 'Coldest ring-averaged cloud-top temperature (canopy coldness)',
        s0_cdo_min_rad: 'Radius of the coldest cloud-top ring (roughly the eyewall radius)',
        s0_cdo_mean_tb: 'Overall coldness of the central dense overcast',
        s0_ewall_wn1: 'One-sided (wavenumber-1) asymmetry of the eyewall cloud',
        s0_ewall_wn2: 'Elliptical (wavenumber-2) asymmetry of the eyewall cloud',
        s0_ewall_azistd: 'Unevenness of the eyewall cloud tops around the ring',
        s0_ewall_wn1frac: 'Share of eyewall asymmetry carried by its one-sided component',
        eye_tb_center: 'Cloud-top temperature right at the storm center',
        irb_rimn: 'Mean cloud-top temperature in the inner core',
        irb_rmmn: 'Mean cloud-top temperature in the middle core',
        irb_romn: 'Mean cloud-top temperature in the outer core',
        irb_risd: 'Ring-wise unevenness of inner-core cloud tops (low = symmetric)',
        irb_rmsd: 'Ring-wise unevenness of middle-core cloud tops (low = symmetric)',
        irb_rosd: 'Ring-wise unevenness of outer-core cloud tops (low = symmetric)',
        irb_min_tb: 'Coldest ring-averaged cloud-top temperature',
        irb_min_rad: 'Radius of the coldest cloud-top ring',
        irb_rad_dif: 'Warmth at the center vs the coldest ring around it',
        irb_grad_rad: 'Sharpest center-outward change in cloud-top temperature',
        irb_wn0_kur: 'Peakedness of the cloud-top temperature distribution',
        dv_banding_wrap: 'How completely cold banding wraps around the storm center',
        dv_conv_disp: 'Offset of the cold-convection mass from the storm center',
        dv_cdo_edge_sharp: 'Sharpness of the central overcast’s outer edge',
        dv_cold_frac_inner: 'Fraction of very cold cloud tops in the inner core',
        spiral: 'How coherently the cloud field organizes into a log-spiral banding pattern',
        spiral_disp: 'Offset between the best-fit spiral pattern and the storm center',
        spiral_norm: 'Spiral organization relative to the overall sharpness of the imagery',
        ltr12_eye: '12-hour warming/cooling trend of the eye region',
        ltr12_cdo: '12-hour warming/cooling trend of the cloud canopy',
        ltr6_cdo: '6-hour warming/cooling trend of the cloud canopy',
        'vigor_r050-r075': 'Convective vigor (coldness vs the storm’s recent minimum) in the 50–75 km ring',
        'vigor_r075-r100': 'Convective vigor (coldness vs the storm’s recent minimum) in the 75–100 km ring',
        'vigor_r100-r125': 'Convective vigor (coldness vs the storm’s recent minimum) in the 100–125 km ring',
        ir_vigor_eye_max: 'Peak convective vigor in the eye region',
        ir_vigor_rad: 'Radius of peak convective vigor',
        irb_vigor_azi_rad: 'Radius of the strongest ring-averaged convective vigor',
        irb_vigor_zero_rad: 'Radius where convective vigor fades to zero',
        irb_vigor_grad_rad: 'How sharply convective vigor changes with radius',
        irb_vigor_grad2_rad: 'Curvature of the convective-vigor profile with radius',
        irb_rad_grad2_val: 'Curvature of the cloud-top temperature profile near its steepest edge',
        cold_frac65_outer_mean: 'Fraction of cold cloud in the outer (100–200 km) band',
        r_eye: 'Apparent eye radius from the infrared imagery',
        r_cold: 'Radius of the surrounding cold-top ring',

        /* ---- FPM predictors ----
           A different model with a different feature set, so the hover text
           has to cover it too — otherwise every bar on the FPM drivers panel
           reads "Model input feature", which is worse than no panel. Names
           are the ridge's own design columns (fpm_v1_core.design_names /
           weak_names); `^2` and `log_` are stripped by featGloss below. */
        grad_in: 'How sharply cloud tops cool outward through the inner core',
        rad_rng_30: 'Warmest-to-coldest spread of cloud tops inside 30 km',
        mo_r200: 'Mean cloud-top temperature on the 200 km ring',
        m_r50: 'Mean cloud-top temperature on the 50 km ring',
        m_r100: 'Mean cloud-top temperature on the 100 km ring',
        m_r150: 'Mean cloud-top temperature on the 150 km ring',
        m_r200: 'Mean cloud-top temperature on the 200 km ring',
        m_r300: 'Mean cloud-top temperature on the 300 km ring',
        sd_r50: 'Unevenness of cloud tops around the 50 km ring',
        sd_r100: 'Unevenness of cloud tops around the 100 km ring',
        sd_r150: 'Unevenness of cloud tops around the 150 km ring',
        sd_r300: 'Unevenness of cloud tops around the 300 km ring',
        r_eyewall: 'Radius of the coldest cloud-top ring — the eyewall’s infrared scale, and the inner limit of the pressure integral',
        tb_ring: 'Cloud-top temperature of the eyewall ring — how deep eyewall convection is reaching',
        ring_azstd: 'Unevenness of cloud tops around the eyewall ring',
        ring_wn1: 'One-sided (wavenumber-1) asymmetry of the eyewall ring',
        ring_wn2: 'Elliptical (wavenumber-2) asymmetry of the eyewall ring',
        ring_closed_215: 'How completely the −58 °C (215 K) ring closes around the center',
        ring_range: 'Warmest-to-coldest spread around the eyewall ring',
        rad_sd_30: 'Radial structure of the core inside 30 km',
        rad_sd_50: 'Radial structure of the core inside 50 km',
        band_w: 'Thickness of the central dense overcast',
        band_lo: 'Inner edge of the central dense overcast',
        band_azsd_out: 'Unevenness of the outer banding around the storm',
        cdo_depth: 'Coldness of the central dense overcast — how deep its convection is',
        cdo_ext: 'How far the cold shield extends beyond the eyewall',
        cold_int300: 'Total cold-cloud coverage out to 300 km — the outer scale of the pressure integral',
        slope_out2: 'How quickly cloud tops warm outward beyond the canopy',
        asym_in: 'Departure of the inner core from axisymmetry',
        edge_ragged: 'Raggedness of the cloud canopy’s outer edge',
        dyn_rad: 'Radius at which the cloud-top profile changes character',
        dep_r100: 'How much colder the 100 km ring is than the surrounding airmass',
        dep_eye: 'How much warmer the eye is than the surrounding airmass',
        eye_wc: 'Warm-core prominence — the warmest eye pixels against the eye’s own mean',
        eye_tb: 'Cloud-top temperature in the eye',
        eye_defined: 'Whether a warm eye is resolvable at all in this frame',
        eye_contrast_deblurred: 'Eye-to-eyewall warmth contrast, corrected for the imagery blurring a small eye',
        cf220_200: 'Fraction of cloud colder than −53 °C within 200 km',
        cfrel65_200: 'Fraction within 200 km colder than the local airmass by 65 K — a threshold that means the same thing in any environment',
        cfrel45_200: 'Fraction within 200 km colder than the local airmass by 45 K',
        cfrel65_100: 'Fraction within 100 km colder than the local airmass by 65 K',
        rrel55: 'Area-equivalent radius of cloud 55 K colder than the local airmass',
        rrel75: 'Area-equivalent radius of cloud 75 K colder than the local airmass',
        r_cold220: 'Radius of the −53 °C (220 K) cold shield',
        r_cold235: 'Radius of the −38 °C (235 K) cold shield',
        absLat: 'Storm latitude',
        doy_sin: 'Time of year (seasonal phase)',
        translation_speed_24h: 'Forward speed of the storm, averaged over the last day',
        slow_mover_flag: 'Whether the storm has been moving slowly enough to churn its own ocean',
        land_fraction: 'Share of the surrounding area that is land',
        land_fraction_x_deficit: 'Land interaction, scaled by how deep the storm already is',
        mpi: 'Maximum potential intensity of the current ocean–atmosphere environment',
        mpi_x_deficit: 'Environmental potential, scaled by how deep the storm already is',
        disp: 'Offset between the best-fit spiral pattern and the storm center',
        norm: 'Spiral organization relative to the overall sharpness of the imagery',
        offcen_gain: 'How much better the spiral pattern fits off-center than at the center',
        min_sharp: 'How sharply the spiral fit degrades away from its best center — a well-defined center scores high',
        coh_inner: 'How well the inner cloud field aligns with a spiral',
        coh_outer: 'How well the outer cloud field aligns with a spiral',
        coh_io: 'Inner-minus-outer spiral coherence — whether organization is concentrated in the core',
        grad_conc: 'Share of the image’s structure concentrated in the inner core',
        hours_since_genesis: 'How long the system has existed',
        hours_since_own_peak: 'How long since the model’s own deepest reading',
        decline_from_own_peak: 'How far the model has backed off its own peak — a decay clock'
    };
    function featGloss(f) {
        if (FEATURE_GLOSS[f]) return FEATURE_GLOSS[f];
        var base = f.replace(/_(km|tr)$/, '');
        var sfx = /_km$/.test(f)
            ? ' — smoothed over the last few hours'
            : (/_tr$/.test(f) ? ' — its recent trend' : '');
        /* FPM decorates its design columns: `^2` is the squared (curvature)
           copy of a core term, `log_` a log-compressed size term, `d3_` a
           3-hour change. Strip and annotate rather than losing the gloss. */
        if (/\^2$/.test(base)) {
            base = base.replace(/\^2$/, '');
            sfx = ' — its squared term, letting the fit curve rather than ' +
                  'run straight' + sfx;
        }
        if (/^log_/.test(base)) {
            base = base.replace(/^log_/, '');
            sfx = ' — on a log scale' + sfx;
        }
        if (/^d3_/.test(base)) {
            base = base.replace(/^d3_/, '');
            sfx = ' — its change over the last 3 hours' + sfx;
        }
        if (FEATURE_GLOSS[base]) return FEATURE_GLOSS[base] + sfx;
        if (/^m_r\d+$/.test(base))
            return 'Mean cloud-top temperature on the ' +
                   base.slice(3) + ' km ring' + sfx;
        if (/^sd_r\d+$/.test(base))
            return 'Unevenness of cloud tops around the ' +
                   base.slice(4) + ' km ring' + sfx;
        if (/^(s0_|irb_|eye_|ir_)/.test(base))
            return 'Infrared cloud-top structure metric' + sfx;
        if (/^(dv_|spiral)/.test(base))
            return 'Cloud organization / banding metric' + sfx;
        if (/_init$/.test(base)) return 'Large-scale environment input';
        return 'Model input feature' + sfx;
    }
    /* Plotly hover labels don't wrap — break long glosses ourselves. */
    function wrapGloss(s) {
        var words = s.split(' '), lines = [], cur = '';
        words.forEach(function (w) {
            if ((cur + ' ' + w).length > 44) { lines.push(cur); cur = w; }
            else cur = cur ? cur + ' ' + w : w;
        });
        if (cur) lines.push(cur);
        return lines.join('<br>');
    }

    /* Exact TreeSHAP from the producer. Explains the RAW Stage-A booster and
       the base-18 RMW model -- deliberately NOT the published values, which
       add calibration, Stage-B inertia, a causal kernel and the pinhole
       blend. The panel says so, so nobody reads it as a decomposition of the
       number on the chart above. */
    /* ---------------- 'Why this number' (2026-10-04) ----------------
       Layer-by-layer breakdown of the PUBLISHED estimate for one frame. The
       producer (TC-SWARM v51_layer / ghost_rt / blend_rt_all) exports each
       stage of the composition as lay_* fields; consecutive differences are
       exact and telescope to the published value (verified on the producer
       side: 0 failures on Nolo / Choi-Wan). Frames the tree abstained on
       (QC fill, carried wind) have no breakdown and are skipped. */
    /* [short label, hover title, hover explanation] per step, in pipeline order. */
    var WHY_V = [
        ['Storm history', 'Storm history (age, recent peak)', 'second pass of the intensity model: storm age, recent peak and decay state (includes the high-end ramp)'],
        ['Smoothing', 'Time smoothing (4 h)', 'causal 4-hour smoothing of the estimate'],
        ['Inner-core specialist', 'Inner-core specialist', 'once an eye has persisted 6+ h with winds 96+ kt, a regression on the eyewall and cold canopy (coldness, size, symmetry and how long the eye has lasted) takes over'],
        ['Corridor specialist', 'Intensity-corridor specialist', 'raises the estimate when a specialist trained on aircraft-observed majors reads higher'],
        ['Wind floor', 'Major-hurricane wind floor', 'upward-only floor from a specialist trained on 120+ kt aircraft cases (not used in the West Pacific)'],
        ['Pressure → wind', 'Pressure-to-wind adjustment', 'above about 130 kt, blends toward the wind implied by the estimated pressure (not used in the West Pacific)'],
        ['Cap', 'Consistency cap', 'caps the wind if it runs far above both the first-pass estimate and the wind implied by the pressure']
    ];
    var WHY_P = [
        ['Smoothing', 'Time smoothing (4 h)', 'causal 4-hour smoothing'],
        ['Inner-core specialist', 'Inner-core specialist', 'the same eyewall and cold-canopy regression, pressure side'],
        ['Corridor specialist', 'Intensity-corridor specialist', 'deepen-only specialist trained on aircraft-observed majors'],
        ['Physics-based member', 'Averaging with the physics-based member', 'the published pressure is the mean of this model and a separate physics-based pressure model']
    ];
    /* Shown only on frames where the producer's §58 bound moved the published
       pressure (it keeps the pre-bound value in s58_raw.pmin_hpa), so the rows
       still add up exactly to the published value. */
    var WHY_PB = ['Physical bound', 'Physical pressure bound', 'a storm’s central pressure must sit below its environment, so the published value is capped 1 hPa below the environmental pressure'];
    function whySteps(f) {
        var pre = (f.vmax_tree_raw_kt != null) ? f.vmax_tree_raw_kt : f.vmax_kt;
        var v = [f.vmax_inst_kt, f.lay_v_raw, f.lay_v_sm, f.lay_v_tier, f.lay_v_cor,
                 f.lay_v_floor, pre, f.vmax_kt];
        var pPub = (f.pmin_hpa != null ? f.pmin_hpa : f.lay_p_cor);
        var pPre = (f.s58_raw && f.s58_raw.pmin_hpa != null) ? f.s58_raw.pmin_hpa : pPub;
        var p = [f.lay_p_raw, f.lay_p_sm, f.lay_p_tier, f.lay_p_cor, pPre];
        var dv = [], dp = [];
        for (var i = 1; i < v.length; i++) dv.push(Math.round((v[i] - v[i - 1]) * 10) / 10);
        for (var k = 1; k < p.length; k++) dp.push(Math.round((p[k] - p[k - 1]) * 10) / 10);
        return { v: v, p: p, dv: dv, dp: dp, pPub: pPub,
                 dBound: Math.round((pPub - pPre) * 10) / 10 };
    }
    function whySgn(d, dp) {
        var r = d.toFixed(dp == null ? 1 : dp);
        return (d > 0 ? '+' : d < 0 ? '−' : '') + r.replace('-', '');
    }
    function drawWhy(j) {
        var box = document.getElementById('exp-why');
        if (!box || typeof Plotly === 'undefined') return;
        var fr = j.frames || [];
        var idx = [];
        fr.forEach(function (f, i) {
            if (f.lay_v_raw != null && f.lay_v_floor != null && f.vmax_kt != null &&
                f.vmax_inst_kt != null && !f.vmax_filled && !f.vmax_carried) idx.push(i);
        });
        if (!idx.length) {
            box.innerHTML = '<div class="exp-shap-head">Why this number</div>' +
                '<div class="exp-empty">This storm’s file doesn’t carry the step ' +
                'breakdown yet; it appears after the next update.</div>';
            return;
        }
        if (_whyIdx == null || _whyIdx < 0 || _whyIdx >= idx.length) _whyIdx = idx.length - 1;
        _whyT = idx.map(function (i) { return fr[i].t; });
        var f = fr[idx[_whyIdx]];
        var S = whySteps(f);
        var dark = document.documentElement.getAttribute('data-theme') === 'dark';
        var grid = dark ? 'rgba(255,255,255,0.07)' : '#eef2f6';
        var fc = dark ? '#cbd5e1' : '#334155';
        var muted = dark ? '#8a93a3' : '#64748b';
        var ink = dark ? '#e6e8eb' : '#0f172a';
        /* Site palette (realtime_ir_styles.css --lp-* tokens): green = toward a
           stronger storm, orange = toward a weaker one, on BOTH charts; start /
           published in neutral slate. Both axes run "stronger to the right". */
        var up = dark ? '#6db993' : '#4a9b6e', dn = '#F47321';
        var tot = dark ? '#94a3b8' : '#64748b';
        var hov = { bgcolor: dark ? '#161b24' : '#ffffff',
                    bordercolor: dark ? 'rgba(255,255,255,0.12)' : '#e2e8f0',
                    font: { color: ink, size: 11 }, align: 'left' };
        function wrap(s, n) {
            var out = [], line = '';
            String(s).split(' ').forEach(function (w) {
                if ((line + ' ' + w).trim().length > n) { out.push(line.trim()); line = w; }
                else line += ' ' + w;
            });
            if (line.trim()) out.push(line.trim());
            return out.join('<br>');
        }
        var wp = (j.storm || '').slice(0, 2) === 'WP';
        var tLab = (f.t || '').slice(5, 16).replace('-', '/').replace('T', ' ') + 'Z';
        var narrow = window.innerWidth < 720;

        /* Narrative: the biggest movers, in words, above the charts. */
        var movers = WHY_V.map(function (w, k) { return { n: w[0], d: S.dv[k] }; })
            .filter(function (m) { return Math.abs(m.d) >= 1; })
            .sort(function (a, b) { return Math.abs(b.d) - Math.abs(a.d); }).slice(0, 3);
        var upM = movers.filter(function (m) { return m.d > 0; }),
            dnM = movers.filter(function (m) { return m.d < 0; });
        /* The corridor specialist REPLACES a gated frame's value with its own read,
           then the 4-h smoothing dilutes that into the published step: show the
           read itself next to the step (producer fields corr_v_kt / corr_p_hpa,
           2026-10-16; absent in older files, in which case nothing is added). */
        var corrV = (f.corr_v_kt != null && Math.abs(S.dv[3]) >= 0.05) ? f.corr_v_kt : null;
        var corrP = (f.corr_p_hpa != null && Math.abs(S.dp[2]) >= 0.05) ? f.corr_p_hpa : null;
        /* corr_*_on: true = the read replaced THIS frame; false = the step is carried by
           the smoothing from earlier replaced frames (find the latest one within 8 h);
           undefined = a file from before the flag existed (neutral wording). */
        function corrSrc(kRead, kOn) {
            if (f[kOn] !== false) return null;
            var t0 = new Date(f.t);
            for (var q = idx[_whyIdx] - 1; q >= 0; q--) {
                var g = fr[q];
                if (t0 - new Date(g.t) > 8 * 3.6e6) break;
                if (g[kOn] === true && g[kRead] != null) return g;
            }
            return null;
        }
        var srcV = corrV != null ? corrSrc('corr_v_kt', 'corr_v_on') : null;
        var srcP = corrP != null ? corrSrc('corr_p_hpa', 'corr_p_on') : null;
        function hhmm(t) { return (t || '').slice(11, 16) + 'Z'; }
        function lst(a) { return a.map(function (m) {
            var n = m.n.toLowerCase();
            var art = /specialist|floor|cap|member/.test(n) ? 'the ' : '';
            var rd = '';
            if (m.n === 'Corridor specialist' && corrV != null)
                rd = f.corr_v_on === false
                    ? (srcV ? ', carried from ' + hhmm(srcV.t) + ' where it read ' +
                              Math.round(srcV.corr_v_kt) + ' kt' : ', carried from earlier frames')
                    : '; it reads ' + Math.round(corrV) + ' kt on this frame';
            return art + '<b>' + n + '</b> (' + whySgn(m.d, 0) + rd + ')'; }).join(' and '); }
        var story = 'The image alone reads <b>' + Math.round(S.v[0]) + ' kt</b>';
        if (upM.length) story += '; ' + lst(upM) + (upM.length > 1 ? ' raise' : ' raises') + ' it';
        var net = f.vmax_kt - S.v[0];
        if (dnM.length) story += (upM.length ? ', and ' : '; ') + lst(dnM) +
            (dnM.length > 1 ? ' bring' : ' brings') + ' it ' + (upM.length && net >= 0 ? 'back' : 'down');
        if (!movers.length) story += '; no later step moves it by more than 1 kt';
        story += '.';

        var other = [];
        if (f.tier_on && f.dv5_kt != null)
            other.push('Inner-core specialist’s own wind: ' + Math.round(f.dv5_kt) + ' kt');
        if (corrV != null || corrP != null)
            other.push('Corridor specialist’s own read of this frame: ' +
                [corrV != null ? Math.round(corrV) + ' kt' : null,
                 corrP != null ? Math.round(corrP) + ' hPa' : null].filter(Boolean).join(' / ') +
                ((f.corr_v_on === false || f.corr_p_on === false) ? ' (not applied on this frame)' : ''));
        if (f.fpm_pmin_hpa != null)
            other.push('physics-based member: ' + f.fpm_pmin_hpa.toFixed(1) + ' hPa');
        if (wp) other.push('West Pacific: wind floor and pressure → wind are off');

        var card = 'box-sizing:border-box;width:100%;border:1px solid ' +
            (dark ? 'rgba(255,255,255,0.08)' : '#e2e8f0') +
            ';border-radius:10px;padding:10px 12px 4px;min-width:0;';
        box.innerHTML =
            '<div class="exp-shap-head">Why this number' +
            '<span class="exp-shap-sub">how each step of ' + M.name + ' moved the estimate — ' +
            'the rows add up exactly to the published value. These are the model’s internal ' +
            'steps, not physical causes; a single wind estimate carries roughly ±10 kt of ' +
            'uncertainty, so read small steps loosely.</span></div>' +
            '<div style="display:flex;align-items:baseline;gap:14px;flex-wrap:wrap;margin:6px 0 2px;">' +
            '<div style="font-size:30px;font-weight:600;color:' + ink + ';letter-spacing:-0.5px;line-height:1;">' +
            Math.round(f.vmax_kt) + '<span style="font-size:14px;font-weight:600;color:' + muted + '"> kt</span>' +
            '<span style="font-size:18px;font-weight:600;color:' + muted + ';margin-left:10px;">' +
            Math.round(S.pPub) + ' hPa</span></div>' +
            '<div style="flex:1;min-width:240px;font-size:13px;color:' + fc + ';line-height:1.45;">' + story + '</div></div>' +
            '<div style="display:flex;gap:10px;align-items:center;margin:8px 0 10px;">' +
            '<input type="range" id="exp-why-slider" min="0" max="' + (idx.length - 1) +
            '" value="' + _whyIdx + '" step="1" style="flex:1;min-width:120px;accent-color:' + up + ';">' +
            '<span style="font-size:12px;font-variant-numeric:tabular-nums;color:' + fc + ';min-width:84px;">' + tLab + '</span>' +
            '<button class="exp-range" id="exp-why-latest">Latest</button></div>' +
            '<div class="exp-shap-grid">' +
            '<div style="' + card + '"><div id="exp-why-v"></div><div id="exp-why-v-off"></div></div>' +
            '<div style="' + card + '"><div id="exp-why-p"></div><div id="exp-why-p-off"></div></div></div>' +
            (other.length ? '<div style="font-size:11.5px;color:' + muted + ';margin:8px 2px 0;">' +
                other.join(' · ') + '</div>' : '') +
            '<button class="exp-range" id="exp-why-life" style="margin-top:12px;">' +
            (_whyLife ? 'Hide' : 'Show') + ' each step through the storm\u2019s life ' +
            (_whyLife ? '\u25b4' : '\u25be') + '</button>' +
            '<div id="exp-why-t" style="margin-top:10px;"></div>';

        /* Horizontal waterfall: label rows on the left, only the steps that moved
           the value; the rest collapse into one muted "not active" line. */
        function wf(el, title, unit, startLab, startHov, steps, deltas, start, total, pressure, ann) {
            /* Bridge chart: start and published are markers sitting ON their
               value; each active step is a floating bar from the running total;
               dotted connectors carry the running total between rows. Inactive
               steps collapse into one muted line under the card. */
            var labs = [startLab], base = [], dx = [], txt = [], hv = [], col = [], off = [];
            var cum = start, path = [start], steps_y = [], conn = [];
            steps.forEach(function (st, k) {
                var d = deltas[k];
                if (Math.abs(d) < 0.05) { off.push(st[0]); return; }
                var stronger = pressure ? d < 0 : d > 0;
                labs.push(st[0]); steps_y.push(st[0]);
                var an = ann && ann[st[0]];
                base.push(cum); dx.push(d); txt.push(whySgn(d) + (an ? an.txt : ''));
                col.push(stronger ? up : dn);
                hv.push('<b>' + st[1] + '</b><br>' + wrap(st[2], 44) + '<br>' + whySgn(d) + unit +
                        (an ? '<br>' + wrap(an.hov, 44) : ''));
                cum += d; path.push(cum);
            });
            labs.push('Published');
            for (var i = 0; i < path.length; i++) conn.push({ v: path[i], r0: i, r1: i + 1 });
            var lo = Math.min.apply(null, path.concat([total])), hi = Math.max.apply(null, path.concat([total]));
            var pad = Math.max(2.5, (hi - lo) * 0.3);
            /* stronger to the right: wind ascending, pressure descending */
            var rng = pressure ? [hi + pad, lo - pad * 1.25] : [lo - pad, hi + pad * 1.25];
            var traces = [{
                type: 'bar', orientation: 'h', y: steps_y, x: dx, base: base,
                marker: { color: col, line: { width: 0 } }, width: 0.58,
                text: txt, textposition: 'auto', insidetextanchor: 'middle', cliponaxis: false,
                insidetextfont: { color: '#ffffff', size: 11 }, outsidetextfont: { color: ink, size: 11 },
                hovertext: hv, hovertemplate: '%{hovertext}<extra></extra>'
            }, {
                type: 'scatter', mode: 'markers+text', y: [startLab, 'Published'], x: [start, total],
                marker: { symbol: 'diamond', size: 13, color: tot, line: { width: 2, color: dark ? '#0d1117' : '#ffffff' } },
                text: ['<b>' + start.toFixed(1) + '</b>', '<b>' + total.toFixed(1) + '</b>'],
                textposition: pressure ? ['middle right', 'middle left'] : ['middle right', 'middle right'],
                textfont: { color: ink, size: 12 }, cliponaxis: false,
                hovertext: [startHov + '<br>' + start.toFixed(1) + unit, '<b>Published</b><br>' + total.toFixed(1) + unit],
                hovertemplate: '%{hovertext}<extra></extra>'
            }];
            var shapes = conn.map(function (c) {
                return { type: 'line', xref: 'x', yref: 'y', x0: c.v, x1: c.v,
                         y0: c.r0 + 0.32, y1: c.r1 - 0.32,
                         line: { color: dark ? 'rgba(255,255,255,0.22)' : '#cbd5e1', width: 1, dash: 'dot' } };
            });
            var H = 40 + labs.length * (narrow ? 32 : 34) + 30;
            Plotly.react(el, traces, {
                title: { text: title, x: 0, xanchor: 'left', font: { size: 13, color: ink } },
                height: H, margin: { l: 8, r: 18, t: 34, b: 28 },
                paper_bgcolor: 'rgba(0,0,0,0)', plot_bgcolor: 'rgba(0,0,0,0)',
                font: { color: fc, size: 11 }, showlegend: false, hoverlabel: hov,
                barmode: 'overlay', shapes: shapes,
                yaxis: { type: 'category', categoryorder: 'array', categoryarray: labs,
                         range: [labs.length - 0.5, -0.5], automargin: true, ticksuffix: '  ',
                         showgrid: false, tickfont: { size: narrow ? 11 : 12, color: fc } },
                xaxis: { range: rng, autorange: false, gridcolor: grid, zeroline: false,
                         tickfont: { size: 10, color: muted }, nticks: 6 }
            }, { displayModeBar: false, responsive: true })
              .then(function () { Plotly.Plots.resize(el); });
            var offEl = document.getElementById(el + '-off');
            if (offEl) offEl.innerHTML = off.length
                ? '<div style="font-size:11px;color:' + muted + ';padding:0 2px 6px;">Not active now: ' +
                  off.join(' · ') + '</div>' : '';
        }
        /* Corridor row annotation: the specialist's own read, and whether it replaced
           this frame or the step is carried by the smoothing from an earlier frame. */
        function corrAnn(read, on, src, kRead, u) {
            if (read == null) return null;
            var r = Math.round(read) + u, txt, hov;
            var how = 'Where an eye is present and the frame’s estimate is high enough, it ' +
                'replaces the frame’s value whenever it reads stronger; the 4-hour smoothing ' +
                'then spreads that over the recent frames, so the published value moves by less.';
            if (on === false) {
                txt = ' · carried';
                hov = 'its own read of this frame is ' + r + ', but it did not replace this ' +
                    'frame; the step is carried by the smoothing from ' +
                    (src ? hhmm(src.t) + ', where it read ' + Math.round(src[kRead]) + u :
                           'earlier frames where it did') + '. ' + how;
            } else {
                txt = ' · read ' + Math.round(read);
                hov = (on === true ? 'its own read of this frame (' + r + ') replaced the frame’s ' +
                    'estimate. ' : 'its own read of this frame is ' + r + '. ') + how;
            }
            return { 'Corridor specialist': { txt: txt, hov: hov } };
        }
        wf('exp-why-v', 'Maximum wind (kt)', ' kt', 'Image estimate',
           '<b>Single-image estimate</b><br>' + wrap('the intensity model applied to this image and its recent infrared history', 44),
           WHY_V, S.dv, S.v[0], f.vmax_kt, false,
           corrAnn(corrV, f.corr_v_on, srcV, 'corr_v_kt', ' kt'));
        var bnd = Math.abs(S.dBound) >= 0.05;
        wf('exp-why-p', 'Minimum pressure (hPa)', ' hPa', 'Pressure head',
           '<b>Pressure head</b><br>' + wrap('the pressure model applied to this image, storm history and environmental pressure', 44),
           bnd ? WHY_P.concat([WHY_PB]) : WHY_P, bnd ? S.dp.concat([S.dBound]) : S.dp,
           S.p[0], S.pPub, true,
           corrAnn(corrP, f.corr_p_on, srcP, 'corr_p_hpa', ' hPa'));

        /* Through the storm's life: wind steps stacked relative to the
           single-image estimate; the line is their sum (published minus
           single-image). Only steps that ever moved the value get a series. */
        var T = _whyT;
        var lifeBtn = document.getElementById('exp-why-life');
        if (lifeBtn) lifeBtn.addEventListener('click', function () {
            _whyLife = !_whyLife; _setPref('tcatlas.exp.whyLife', _whyLife);
            track(M.key + '_why_life', { on: _whyLife });
            drawWhy(j);
        });
        var sl0 = document.getElementById('exp-why-slider');
        if (sl0) sl0.addEventListener('change', function () { _whyIdx = +sl0.value; drawWhy(j); });
        var lt0 = document.getElementById('exp-why-latest');
        if (lt0) lt0.addEventListener('click', function () { _whyIdx = idx.length - 1; drawWhy(j); });
        if (!_whyLife) return;
        var cols = ['#F47321', '#94a3b8', '#2e7dff', '#4a9b6e', '#6db993', '#f9a66c', '#64748b'];
        var allS = idx.map(function (i) { return whySteps(fr[i]); });
        /* Plotly 2.27 ignores a hover format with the "+" flag and prints the raw float, so the signed text is built here */
        function sgn1(v) {
            if (v === null || v === undefined || !isFinite(v)) return '';
            var s = Math.abs(v).toFixed(1);
            return (s === '0.0' ? '' : v > 0 ? '+' : '\u2212') + s;
        }
        var tr = WHY_V.map(function (w, k) {
            var ys = allS.map(function (q) { return q.dv[k]; });
            return { type: 'bar', x: T, y: ys, customdata: ys.map(sgn1),
                     name: w[0], marker: { color: cols[k], line: { width: 0 } }, opacity: 0.9,
                     hovertemplate: w[0] + ': %{customdata} kt<extra></extra>' };
        }).filter(function (t) { return t.y.some(function (y) { return Math.abs(y) > 0.05; }); });
        /* break the net line across gaps (> 3 h, e.g. a remnant-low spell) */
        var netX = [], netY = [];
        allS.forEach(function (q, k) {
            if (k && new Date(T[k]) - new Date(T[k - 1]) > 3 * 3.6e6) { netX.push(null); netY.push(null); }
            netX.push(T[k]); netY.push(Math.round((q.v[7] - q.v[0]) * 10) / 10);
        });
        tr.push({ type: 'scatter', mode: 'lines', x: netX, connectgaps: false,
                  y: netY, customdata: netY.map(sgn1),
                  name: 'Net change', line: { color: ink, width: 1.8 },
                  hovertemplate: 'net %{customdata} kt<extra></extra>' });
        Plotly.react('exp-why-t', tr, {
            title: { text: narrow ? 'Each step through the storm’s life'
                                  : 'How each step moved the wind through the storm’s life',
                     x: 0, xanchor: 'left', font: { size: 13, color: ink } },
            barmode: 'relative', bargap: 0.05, height: narrow ? 300 : 280,
            margin: { l: 44, r: 10, t: 34, b: 36 },
            paper_bgcolor: 'rgba(0,0,0,0)', plot_bgcolor: 'rgba(0,0,0,0)',
            hoverlabel: hov,
            font: { color: fc, size: 11 }, hovermode: 'x unified',
            legend: { orientation: 'h', y: narrow ? -0.32 : -0.22, font: { size: 11 } },
            xaxis: { gridcolor: grid, tickfont: { color: muted } },
            yaxis: { title: { text: 'kt vs image estimate', font: { size: 10, color: muted } },
                     gridcolor: grid, zeroline: true, zerolinecolor: dark ? 'rgba(255,255,255,0.25)' : '#94a3b8',
                     tickfont: { color: muted } },
            shapes: [{ type: 'line', xref: 'x', yref: 'paper', x0: f.t, x1: f.t, y0: 0, y1: 1,
                       line: { color: up, width: 1.5, dash: 'dot' } }]
        }, { displayModeBar: false, responsive: true })
          .then(function () { Plotly.Plots.resize('exp-why-t'); });
        var tEl = document.getElementById('exp-why-t');
        if (tEl && tEl.on) {
            if (tEl.removeAllListeners) tEl.removeAllListeners('plotly_click');
            tEl.on('plotly_click', function (ev) {
                if (!ev.points || !ev.points.length) return;
                var k = T.indexOf(ev.points[0].x);
                if (k < 0) {
                    var x = plotlyUtcMs(ev.points[0].x), bd = Infinity;
                    T.forEach(function (t, q) { var d = Math.abs(new Date(t).getTime() - x); if (d < bd) { bd = d; k = q; } });
                }
                _whyIdx = k; drawWhy(j);
            });
        }
    }

    function drawShap(j) {
        var box = document.getElementById('exp-shap');
        if (!box || typeof Plotly === 'undefined') return;
        var sh = j.shap;
        /* Two payload shapes, both supported on purpose. GHOST publishes
           `vmax_latest` / `rmw_latest` / `vmax_base` (TreeSHAP over a boosted
           stack); FPM publishes a generic `panels` array with its own units
           and titles, because a ridge's drivers are exact coefficients in
           hectopascals rather than approximated contributions in knots. New
           producers should use `panels` \u2014 the old keys are read so the
           GHOST objects already on the CDN keep rendering. */
        var panels = (sh && sh.panels) ? sh.panels : null;
        if (!panels && sh && sh.vmax_latest) {
            panels = [{ key: 'v', unit: ' kt', title: 'Intensity drivers (kt)',
                        bars: sh.vmax_latest }];
            if (sh.rmw_latest) {
                panels.push({ key: 'r', unit: ' %',
                              title: 'Size (RMW) drivers (% effect)',
                              bars: sh.rmw_latest });
            }
        }
        if (!panels || !panels.length) {
            box.innerHTML = '<div class="exp-empty">No driver attribution in ' +
                'this storm\'s file yet (republish to populate).</div>';
            return;
        }
        var dark = document.documentElement.getAttribute('data-theme') === 'dark';
        var grid = dark ? '#1e293b' : '#e2e8f0';
        var fc = dark ? '#cbd5e1' : '#334155';
        var last = (j.frames || []).slice(-1)[0];
        var gUnit = sh.groups_unit || 'kt';
        var blurb = sh.note ||
            ('exact TreeSHAP. Explains the intensity model\u2019s first-pass ' +
             'estimate (base ' + (sh.vmax_base || 0).toFixed(1) + ' kt) and ' +
             'the size model \u2014 not the calibrated, time-smoothed values ' +
             'plotted above.');
        box.innerHTML =
            '<div class="exp-shap-head">Model drivers &mdash; ' +
            (last ? last.t.slice(0, 16).replace('T', ' ') + 'Z' : '') +
            '<span class="exp-shap-sub">' + blurb +
            ' Hover a bar for what that feature measures.</span></div>' +
            '<div class="exp-shap-grid">' +
            panels.map(function (p, i) {
                return '<div id="exp-shap-p' + i + '"></div>';
            }).join('') + '</div>' +
            '<div id="exp-shap-t"></div>';

        function barFig(el, rows, unit, title) {
            if (!rows || !rows.length) return;
            var r = rows.slice().reverse();
            Plotly.react(el, [{
                type: 'bar', orientation: 'h',
                x: r.map(function (d) { return d.v; }),
                y: r.map(function (d) { return d.f; }),
                // [gloss, signed value]: Plotly 2.27 ignores a hover format with the "+" flag and prints the raw float, so the signed text is built here.
                customdata: r.map(function (d) {
                    var a = Math.abs(d.v).toFixed(2);
                    return [wrapGloss(featGloss(d.f)),
                            (a === '0.00' ? '' : d.v > 0 ? '+' : '\u2212') + a]; }),
                marker: { color: r.map(function (d) {
                    return d.v >= 0 ? '#f43f5e' : '#2e7dff'; }) },
                hovertemplate: '%{y}: %{customdata[1]}' + unit +
                    '<br><i>%{customdata[0]}</i><extra></extra>'
            }], {
                title: { text: title, font: { size: 12 } },
                height: 300, margin: { l: 150, r: 12, t: 30, b: 34 },
                paper_bgcolor: 'rgba(0,0,0,0)', plot_bgcolor: 'rgba(0,0,0,0)',
                font: { color: fc, size: 10 },
                xaxis: { zeroline: true, zerolinecolor: fc, gridcolor: grid,
                         title: { text: unit, font: { size: 10 } } },
                yaxis: { automargin: true }
            }, { displayModeBar: false, responsive: true })
              .then(function () { Plotly.Plots.resize(el); });
        }
        panels.forEach(function (p, i) {
            barFig('exp-shap-p' + i, p.bars, p.unit || ' kt', p.title || '');
        });

        if (sh.groups && j.frames) {
            var t = j.frames.map(function (f) { return f.t; });
            var col = { 'IR structure': '#f43f5e',
                        'Organization / banding': '#a855f7',
                        'Environment': '#2e7dff',
                        'Temporal (multi-frame)': '#14b8a6',
                        'Storm age': '#f59e0b' };
            var tr = Object.keys(sh.groups).map(function (g) {
                return { x: t, y: sh.groups[g], name: g, mode: 'lines',
                         line: { color: col[g] || '#94a3b8', width: 1.8 } };
            });
            Plotly.react('exp-shap-t', tr, {
                title: { text: 'Grouped contribution through the storm\'s life',
                         font: { size: 12 } },
                height: 260, margin: { l: 54, r: 12, t: 30, b: 40 },
                paper_bgcolor: 'rgba(0,0,0,0)',
                plot_bgcolor: dark ? 'rgba(15,23,42,0.55)' : 'rgba(248,250,252,0.7)',
                font: { color: fc, size: 10 }, hovermode: 'x unified',
                legend: { orientation: 'h', y: -0.22, font: { size: 10 } },
                xaxis: { gridcolor: grid },
                yaxis: { title: { text: gUnit, font: { size: 10 } },
                         gridcolor: grid, zeroline: true, zerolinecolor: fc }
            }, { displayModeBar: false, responsive: true })
              .then(function () { Plotly.Plots.resize('exp-shap-t'); });
        }
    }

    /* This storm's scorecard (2026-09-27, Michael): RMSE / bias of every
       intensity method on the chart against the agency best track as
       interpolated to the GHOST frames (btk_vmax_kt / btk_mslp_hpa). Those
       frame values are already linear in time between analyses and stop at
       the last one, so a comparator is scored by interpolating between the
       two bracketing frames (<= 3 h apart) and never past the last analysis.
       Each row keeps its own sample (n), because f-deck products report a
       few times a day while GHOST and ADT report every half hour. */
    function btkAt(fr, key) {
        var ts = [], vs = [];
        fr.forEach(function (f) {
            if (f[key] == null) return;
            var ms = Date.parse(f.t);
            if (!isNaN(ms)) { ts.push(ms); vs.push(f[key]); }
        });
        return function (iso) {
            var x = Date.parse(iso);
            if (isNaN(x) || !ts.length || x < ts[0] || x > ts[ts.length - 1]) return null;
            var lo = 0, hi = ts.length - 1;
            while (hi - lo > 1) { var m = (lo + hi) >> 1; if (ts[m] <= x) lo = m; else hi = m; }
            if (ts[lo] === x) return vs[lo];
            if (ts[hi] === x) return vs[hi];
            if (ts[hi] - ts[lo] > 3 * 3.6e6) return null;
            return vs[lo] + (vs[hi] - vs[lo]) * (x - ts[lo]) / (ts[hi] - ts[lo]);
        };
    }
    /* Tropical-cyclone times only (2026-09-27): the frames carry the b-deck
       status step-held from the last analysis (btk_status), and a comparator
       time takes the status of the frame at or before it. LO / DB / EX / WV
       stretches -- Nolo spent a week as a remnant low at 25 kt -- are not
       what any of these methods is built to estimate. Returns null when the
       payload predates btk_status, so the caller can say it is unfiltered. */
    var TC_STATUS = { TD: 1, TS: 1, HU: 1, TY: 1, ST: 1, TC: 1, SD: 1, SS: 1 };
    function tcAt(fr) {
        var ts = [], ok = [];
        fr.forEach(function (f) {
            if (f.btk_status === undefined) return;
            var ms = Date.parse(f.t);
            if (!isNaN(ms)) { ts.push(ms); ok.push(!!TC_STATUS[f.btk_status]); }
        });
        if (!ts.length) return null;
        return function (iso) {
            var x = Date.parse(iso);
            if (isNaN(x) || x < ts[0]) return false;
            var lo = 0, hi = ts.length - 1;
            while (lo < hi) { var m = (lo + hi + 1) >> 1; if (ts[m] <= x) lo = m; else hi = m - 1; }
            return ok[lo];
        };
    }
    /* Over-water times only (PI 2026-10-23): frames whose center is over land carry the inland wind decay and the physics
       model's land pressure, and no error statistic is computed on them, for GHOST or for the methods it is compared with.
       A comparator time takes the flag of the frame at or before it. Null when the payload predates the flag. */
    function waterAt(fr) {
        var ts = [], ok = [];
        fr.forEach(function (f) {
            if (f.inland === undefined) return;
            var ms = Date.parse(f.t);
            if (!isNaN(ms)) { ts.push(ms); ok.push(!f.inland); }
        });
        if (!ts.length) return null;
        return function (iso) {
            var x = Date.parse(iso);
            if (isNaN(x) || x < ts[0]) return true;
            var lo = 0, hi = ts.length - 1;
            while (lo < hi) { var m = (lo + hi + 1) >> 1; if (ts[m] <= x) lo = m; else hi = m - 1; }
            return ok[lo];
        };
    }
    function errStats(rows, key, ref, keep) {
        var n = 0, se = 0, sb = 0;
        rows.forEach(function (r) {
            if (keep && !keep(r)) return;
            var v = r[key];
            if (v == null || !isFinite(v)) return;
            var b = ref(r.t);
            if (b == null) return;
            n++; se += (v - b) * (v - b); sb += v - b;
        });
        return n ? { n: n, rmse: Math.sqrt(se / n), bias: sb / n } : null;
    }
    function drawStormSkill(j) {
        var box = document.getElementById('exp-skill');
        if (!box) return;
        var fr = j.frames || [];
        var vRef = btkAt(fr, 'btk_vmax_kt'), pRef = btkAt(fr, 'btk_mslp_hpa');
        var isTc = tcAt(fr);
        var isWater = waterAt(fr);
        var keep = (isTc || isWater)
            ? function (r) { return (!isTc || isTc(r.t)) && (!isWater || isWater(r.t)); } : null;
        /* The producer says filled winds must never be scored, and a carried
           wind is the previous frame's value, not an estimate of this one. */
        var keepV = function (r) {
            return !r.vmax_filled && !r.vmax_carried && (!keep || keep(r));
        };
        var rows = [{ name: M.name, me: true,
                      v: errStats(fr, 'vmax_kt', vRef, keepV),
                      p: errStats(fr, 'pmin_hpa', pRef, keep) }];
        Object.keys(j.comparators || {}).forEach(function (name) {
            var cr = j.comparators[name] || [];
            var r = { name: name, v: errStats(cr, 'vmax_kt', vRef, keep),
                      p: errStats(cr, 'pmin_hpa', pRef, keep) };
            if (r.v || r.p) rows.push(r);
        });
        if (!rows.some(function (r) { return r.v || r.p; })) {
            box.style.display = 'none'; box.innerHTML = ''; return;
        }
        var hasP = rows.some(function (r) { return r.p; });
        var head = rows.shift();
        rows.sort(function (a, b) {
            return (a.v ? a.v.rmse : 1e9) - (b.v ? b.v.rmse : 1e9);
        });
        rows.unshift(head);
        function sgn(x) { var r = Math.round(x * 10) / 10; return (r > 0 ? '+' : r < 0 ? '\u2212' : '') + Math.abs(r).toFixed(1); }
        function cells(st) {
            if (!st) return '<td>\u2014</td><td>\u2014</td><td>\u2014</td>';
            return '<td>' + st.rmse.toFixed(1) + '</td><td>' + sgn(st.bias) +
                   '</td><td>' + st.n + '</td>';
        }
        var ag = j.agency || 'NHC';
        var span = fr.length ? fr[0].t.slice(5, 10).replace('-', '/') + ' \u2013 ' +
            (j.last_nhc_analysis || fr[fr.length - 1].t).slice(5, 16).replace('-', '/').replace('T', ' ') + 'Z' : '';
        box.innerHTML =
            '<div class="exp-verif-h">How each method has done on ' + (j.name || 'this storm') +
            '<span class="exp-verif-src">error against the ' + ag + ' best track ' +
            'interpolated to each estimate\u2019s time, over the storm\u2019s life so far (' +
            span + '), ' + (isTc ? 'counting only times ' + ag + ' classified it as a ' +
            'tropical or subtropical cyclone' : 'all times (storm type not yet in this ' +
            'storm\u2019s data, so remnant-low or disturbance stretches are included)') +
            (isWater ? ', with the center over water' : '') +
            ' \u00b7 bias = method minus best track</span></div>' +
            '<div class="exp-verif-t"><table><thead><tr><th>Method</th>' +
            '<th>Vmax RMSE (kt)</th><th>Bias</th><th>n</th>' +
            (hasP ? '<th>Pmin RMSE (hPa)</th><th>Bias</th><th>n</th>' : '') +
            '</tr></thead><tbody>' +
            rows.map(function (r) {
                return '<tr' + (r.me ? ' class="me"' : '') + '><td>' + r.name + '</td>' +
                    cells(r.v) + (hasP ? cells(r.p) : '') + '</tr>';
            }).join('') +
            '</tbody></table></div>' +
            '<p class="exp-verif-note">Each row is scored at its own times (n), ' +
            'so a product that reports a few times a day is judged on fewer, ' +
            'different moments than one that reports every half hour. The real-time ' +
            'best track is ' + ag + '\u2019s working analysis, not the final ' +
            'post-season record, and it is partly built from aircraft data and ' +
            'from some of these same satellite estimates, so treat it as a ' +
            'reference rather than independent truth.</p>';
        box.style.display = '';
    }

    /* A test overlay's payload for one storm: undefined = not fetched yet
       (fetch, then redraw if the same storm is still showing and the overlay
       is still on), null = the test has not run on it. The index is checked
       first so storms it never ran on cost no 404 round trips. */
    function overlayFor(key, atcf) {
        var o = OVERLAYS[key];
        if (atcf in o.s) return o.s[atcf];
        o.s[atcf] = undefined;
        if (!o.idx) {
            o.idx = fetchJson(o.prefix + '/index.json', true)
                .then(function (ix) {
                    var h = {};
                    ((ix && ix.storms) || []).forEach(function (s) { h[s.atcf] = true; });
                    return h;
                }).catch(function () { return {}; });
        }
        o.idx.then(function (have) {
            return have[atcf]
                ? fetchJson(o.prefix + '/' + o.file + atcf + '.json')
                    .catch(function () { return null; })
                : null;
        }).then(function (pj) {
            o.s[atcf] = (pj && pj.frames && pj.frames.length) ? pj : null;
            if (o.on() && _storm === atcf && _series[atcf]) drawSeries(_series[atcf]);
        });
        return undefined;
    }

    function drawSeries(j) {
        if (M.panels.tilt) {
            var sk = document.getElementById('exp-skill');
            if (sk) { sk.style.display = 'none'; sk.innerHTML = ''; }
            return drawTiltSeries(j);
        }
        drawStormSkill(j);
        var el = document.getElementById('exp-plot');
        if (!el || typeof Plotly === 'undefined') return;
        var fr = j.frames || [];
        var t = fr.map(function (f) { return f.t; });
        function col(k) { return fr.map(function (f) {
            return (f[k] === null || f[k] === undefined) ? null : f[k];
        }); }
        /* Two gates, both required: the profile has to claim a size product
           AND the payload has to actually carry one. Either alone would
           render an empty third panel — indistinguishable from a broken
           feed — on a run where the size stage failed. */
        var rmwH = (M.key === 'blend') ? _rmwH[j.storm] : null;
        var hasRmw = M.panels.rmw &&
            (fr.some(function (f) { return f.rmw_km != null; }) || !!rmwH);
        /* Same contract for the wind: a pressure-only payload is a
           deliberate product decision (the derived wind is withheld where
           the weak gate hands a storm to the major-hurricane arm), not a
           failed stage. */
        var hasWind = fr.some(function (f) { return f.vmax_kt != null; });
        var dark = document.documentElement.getAttribute('data-theme') === 'dark';
        var font = { family: '-apple-system, BlinkMacSystemFont, "Segoe UI", ' +
                             'Roboto, Helvetica, Arial, sans-serif',
                     color: dark ? '#cbd5e1' : '#334155' };
        var grid = dark ? '#1e293b' : '#e2e8f0';
        var nhc = { color: dark ? '#94a3b8' : '#64748b', width: 1.4,
                    dash: 'dash' };
        var ag = j.agency || 'NHC';
        var traces = [];
        /* Conditional IQR band: per-frame 25th/75th-percentile bounds from
           the storm-held-out OOF error distribution, conditioned on the
           prediction level (lookup shipped in the JSON). Drawn under the
           GHOST line; the full distribution lives in the Distribution
           panel. */
        var iqr = distBounds(j, 25, 75);
        if (iqr) {
            traces.push(
                { x: t, y: iqr.lo, yaxis: 'y', xaxis: 'x', mode: 'lines',
                  line: { width: 0 }, hoverinfo: 'skip', showlegend: false },
                { x: t, y: iqr.hi, yaxis: 'y', xaxis: 'x', mode: 'lines',
                  line: { width: 0 }, fill: 'tonexty',
                  fillcolor: 'rgba(244,63,94,0.13)',
                  name: 'IQR (conditional)',
                  hovertemplate: '%{y:.0f} kt (p75)' });
        }
        var inl = fr.map(function (f) { return !!f.inland; });
        var anyInl = inl.some(Boolean);
        var vSolid = anyInl ? fr.map(function (f, k) { return inl[k] ? null : f.vmax_kt; }) : col('vmax_kt');
        var vLand = anyInl ? fr.map(function (f, k) { return (inl[k] || inl[k - 1] || inl[k + 1]) ? f.vmax_kt : null; }) : null;
        traces.push(
            /* One GHOST color across all three panels so the single legend
               entry means the same thing everywhere (the y-axis titles already
               say which quantity each panel shows). */
            { x: t, y: vSolid, name: M.name, yaxis: 'y',
              line: { color: MODEL_COL, width: 2.4 }, connectgaps: false,
              hovertemplate: '%{y:.1f} kt' });
        /* frames whose center is over land: the wind decays from the last over-water estimate (dashed) */
        if (vLand) traces.push(
            { x: t, y: vLand, name: 'over land (decaying)', yaxis: 'y', connectgaps: false,
              line: { color: MODEL_COL, width: 2, dash: 'dash' }, hovertemplate: '%{y:.1f} kt (over land)' });
        /* The displayed wind is smoothed over the preceding hours, so it
           trails a fast ramp; the per-frame value is what the current
           image alone says. Shown as a thin trace so the two can be read
           together. */
        if (fr.some(function (f) { return f.vmax_inst_kt != null; })) {
            traces.push(
                { x: t, y: col('vmax_inst_kt'), name: M.name + ' (this frame)',
                  yaxis: 'y', line: { color: MODEL_COL, width: 1, dash: 'dot' },
                  opacity: 0.75, hovertemplate: '%{y:.1f} kt (this frame)' });
        }
        traces = traces.concat([
            { x: t, y: col('btk_vmax_kt'), name: ag + ' best track (interp)',
              yaxis: 'y', line: nhc, connectgaps: false,
              hovertemplate: '%{y:.0f} kt' },
            { x: fr.filter(function (d) { return d.btk_is_fix; })
                   .map(function (d) { return d.t; }),
              y: fr.filter(function (d) { return d.btk_is_fix; })
                   .map(function (d) { return d.btk_vmax_kt; }),
              name: ag + ' analysis', yaxis: 'y', mode: 'markers',
              marker: { size: 5, color: nhc.color } },
            (function () {
                var b = distBounds(j, 25, 75, 'pmin_dist', 'pmin_hpa');
                return b ? { x: t, y: b.lo, yaxis: 'y2', mode: 'lines',
                    line: { width: 0 }, hoverinfo: 'skip',
                    showlegend: false } : null;
            })(),
            (function () {
                var b = distBounds(j, 25, 75, 'pmin_dist', 'pmin_hpa');
                return b ? { x: t, y: b.hi, yaxis: 'y2', mode: 'lines',
                    line: { width: 0 }, fill: 'tonexty',
                    fillcolor: 'rgba(244,63,94,0.13)', showlegend: false,
                    hovertemplate: '%{y:.0f} hPa (p75)',
                    name: 'IQR' } : null;
            })(),
            { x: t, y: col('pmin_hpa'), name: M.name, yaxis: 'y2',
              line: { color: MODEL_COL, width: 2.4 }, showlegend: false,
              hovertemplate: '%{y:.0f} hPa' },
            { x: t, y: col('btk_mslp_hpa'), name: ag + ' best track (interp)',
              yaxis: 'y2', line: nhc, showlegend: false, connectgaps: false,
              hovertemplate: '%{y:.0f} hPa' },
            /* Size panel only where the model actually predicts size. Nulls
               are dropped by the filter below, the same way the conditional
               IQR bands are. */
            (hasRmw && rmwH) ? { x: rmwH.frames.map(function (f) { return f.t; }),
              y: rmwH.frames.map(function (f) { return f.routed === 'cnn' ? f.cnn_p10_km : null; }),
              yaxis: 'y3', mode: 'lines', line: { width: 0 }, hoverinfo: 'skip', showlegend: false,
              connectgaps: false } : null,
            (hasRmw && rmwH) ? { x: rmwH.frames.map(function (f) { return f.t; }),
              y: rmwH.frames.map(function (f) { return f.routed === 'cnn' ? f.cnn_p90_km : null; }),
              yaxis: 'y3', mode: 'lines', line: { width: 0 }, fill: 'tonexty', fillcolor: hexToRgba(MODEL_COL, 0.14),
              hoverinfo: 'skip', showlegend: false, connectgaps: false } : null,
            (hasRmw && rmwH) ? { x: rmwH.frames.map(function (f) { return f.t; }),
              y: rmwH.frames.map(function (f) { return f.rmw_km; }),
              text: rmwH.frames.map(function (f) { return f.routed === 'cnn' ? 'image CNN' : 'Stage-1 model'; }),
              name: M.name, yaxis: 'y3', line: { color: MODEL_COL, width: 2.4 }, showlegend: false,
              connectgaps: false, hovertemplate: '%{y:.0f} km \u2014 %{text}<extra>' + M.name + ' RMW</extra>' } : null,
            (hasRmw && rmwH && fr.some(function (f) { return f.rmw_km != null; }))
                ? { x: t, y: col('rmw_km'), name: 'Stage-1 RMW (tree)', yaxis: 'y3', visible: 'legendonly',
                    line: { color: MEMBER.tree.col, width: 1.3, dash: 'dot' }, connectgaps: false,
                    hovertemplate: '%{y:.0f} km \u2014 Stage-1 (tree)<extra></extra>' } : null,
            (hasRmw && !rmwH) ? { x: t, y: col('rmw_km'), name: M.name, yaxis: 'y3',
              line: { color: MODEL_COL, width: 2.4 }, showlegend: false,
              hovertemplate: '%{y:.0f} km' } : null,
            hasRmw ? { x: t, y: col('btk_rmw_km'), name: ag + ' RMW', yaxis: 'y3',
              line: nhc, showlegend: false, connectgaps: false,
              hovertemplate: '%{y:.0f} km' } : null
        ]);
        /* Mobile: 7 legend entries (now carrying update times) wrap to three
           rows and used to sit ON TOP of the Vmax panel, and the fixed 58 px
           left margin clipped "RMW (km)" to "1W (km)". Give the legend real
           room above the plot, shrink its font, and let the y-axes claim the
           margin they need. */
        var narrow = window.innerWidth < 640;
        /* Legend always sits ABOVE the plot area (yanchor bottom at y=1.0)
           so its rows grow upward into the top margin, never down onto the
           Vmax panel. The margin must therefore budget for the wrapped rows:
           comparators add up to 4 extra entries (with update-time stamps)
           which wrap to 2-3 rows at desktop widths too, not just on phones. */
        var topM = narrow ? (_showComp ? 116 : 64)
                          : (_showComp ? 88 : 48);
        /* Panels are built from what the payload actually carries, top to
           bottom, and the traces are REMAPPED onto the rendered axis ids.
           Traces are authored against fixed ids (y=wind, y2=pressure,
           y3=size); if wind is absent, pressure has to become the FIRST
           axis or Plotly renders an empty box where the wind panel was. */
        var PANELS = [];
        if (hasWind) PANELS.push({ src: 'y', title: M.windIsDerived
                                     ? 'Vmax (kt, derived)' : 'Vmax (kt)' });
        PANELS.push({ src: 'y2', title: 'Pmin (hPa)' });
        if (hasRmw) PANELS.push({ src: 'y3', title: 'RMW (km)',
                                  rangemode: 'tozero' });
        var nP = PANELS.length;
        var axOf = {};
        PANELS.forEach(function (pn, i) {
            axOf[pn.src] = (i === 0) ? 'y' : 'y' + (i + 1);
        });

        /* DROP traces whose panel does not exist, do not default them onto
           'y'. A withheld wind still leaves its best-track markers in the
           trace list, and defaulting them would plot 35 kt on a 1000 hPa
           axis -- off-scale, and it drags the pressure autorange with it. */
        traces = traces.filter(function (tr) {
            return tr && axOf[tr.yaxis || 'y'];
        });
        traces.forEach(function (tr) {
            tr.yaxis = axOf[tr.yaxis || 'y'];
            tr.xaxis = 'x' + (tr.yaxis === 'y' ? '' : tr.yaxis.slice(1));
        });

        var PH = { 1: narrow ? 300 : 260, 2: narrow ? 470 : 415,
                   3: narrow ? 640 : 560 };
        var layout = {
            grid: { rows: nP, columns: 1, pattern: 'independent',
                    roworder: 'top to bottom' },
            height: PH[nP] + (topM - (narrow ? 104 : 26)),
            margin: narrow ? { l: 8, r: 8, t: topM, b: 44 }
                           : { l: 58, r: 16, t: topM, b: 40 },
            paper_bgcolor: 'rgba(0,0,0,0)',
            plot_bgcolor: dark ? 'rgba(15,23,42,0.55)' : 'rgba(248,250,252,0.7)',
            font: font,
            hovermode: 'x unified',
            legend: narrow
                ? { orientation: 'h', y: 1.0, yanchor: 'bottom', x: 0,
                    xanchor: 'left', font: { size: 9 },
                    itemwidth: 30, tracegroupgap: 2 }
                : { orientation: 'h', y: 1.0, yanchor: 'bottom', x: 0,
                    xanchor: 'left', font: { size: 11 } }
            /* Saffir-Simpson bands are painted AFTER autorange settles (see
               paintBands) - shapes in data coords participate in Plotly's
               y-autorange, so declaring the 250-kt C5 band here would blow
               the Vmax axis out to 250 regardless of the storm. */
        };
        el._expFirstIsWind = (PANELS[0].src === 'y');
        var GAP = 0.06;
        var PHGT = (1 - GAP * (nP - 1)) / nP;
        var bottomX = 'x' + (nP === 1 ? '' : nP);
        PANELS.forEach(function (pn, i) {
            var n = (i === 0) ? '' : String(i + 1);
            var top = 1 - i * (PHGT + GAP);
            var last = (i === nP - 1);
            layout['yaxis' + n] = {
                title: { text: pn.title, standoff: 4 }, automargin: true,
                gridcolor: grid,
                domain: [Math.max(0, top - PHGT), top]
            };
            if (pn.rangemode) layout['yaxis' + n].rangemode = pn.rangemode;
            /* Only the bottom panel shows dates; the rest match it so the
               three panels pan and zoom together. */
            layout['xaxis' + n] = {
                anchor: 'y' + n, gridcolor: grid,
                showticklabels: last, automargin: last
            };
            if (!last) layout['xaxis' + n].matches = bottomX;
        });

        /* Operational satellite estimators, scored against the same target.
           Sparse + irregular (f-deck fixes are a few per day), so markers
           with connecting lines rather than a continuous curve. */
        if (_showComp && j.comparators) {
            Object.keys(j.comparators).forEach(function (name) {
                var rows = j.comparators[name] || [];
                if (!rows.length) return;
                var col = COMP_STYLE[name] || '#94a3b8';
                var many = rows.length > 60;
                /* f-deck comparators (ADT / Dvorak / SATCON) are appended on
                   the advisory cycle and can be many hours old, so a series
                   that merely ENDS early looks like a live disagreement.
                   Stamp the last update into the legend, and flag it when the
                   series is well behind the newest GHOST frame. */
                var lastT = rows[rows.length - 1].t;
                var ageH = (new Date(t[t.length - 1]) - new Date(lastT)) / 3.6e6;
                var short = window.innerWidth < 640;
                var lbl = short
                    ? name.replace(' (DVTS)', '') + ' ' + lastT.slice(11, 16) +
                      (ageH >= 2 ? '\u00b7' + ageH.toFixed(0) + 'h' : '')
                    : name + ' \u00b7 ' + lastT.slice(11, 16) + 'Z' +
                      (ageH >= 2 ? ' (' + ageH.toFixed(0) + ' h old)' : '');
                traces.push({
                    x: rows.map(function (r) { return r.t; }),
                    y: rows.map(function (r) { return r.vmax_kt; }),
                    name: lbl, yaxis: 'y', xaxis: 'x',
                    mode: many ? 'lines' : 'lines+markers',
                    /* lighter on the GHOST page: context, not the headline */
                    line: { color: col, width: (M.key === 'blend') ? 1.1 : 1.4 },
                    marker: { size: (M.key === 'blend') ? 4 : 5, color: col },
                    opacity: (M.key === 'blend') ? 0.6 : 0.9,
                    hovertemplate: '%{y:.0f} kt'
                });
                var hasP = rows.some(function (r) {
                    return r.pmin_hpa !== undefined && r.pmin_hpa !== null; });
                if (hasP) traces.push({
                    x: rows.map(function (r) { return r.t; }),
                    y: rows.map(function (r) {
                        return (r.pmin_hpa === undefined) ? null : r.pmin_hpa; }),
                    name: lbl + ' Pmin', yaxis: 'y2', xaxis: 'x2',
                    mode: 'lines', line: { color: col, width: (M.key === 'blend') ? 1.1 : 1.4 },
                    opacity: (M.key === 'blend') ? 0.6 : 0.9, showlegend: false,
                    hovertemplate: '%{y:.0f} hPa'
                });
            });
        }
        /* Aircraft verification fixes: one diamond per recon center pass.
           The Vmax marker is the producer's surface wind for the pass: the
           SEAR 10-m pass peak (flight-level -> 10-m model, the same estimate
           the Recon tab's Live Flight chart shows) where a SEAR pass was
           published for the fix, else the flight-level wind x0.90 at 700 mb
           / x0.80 at 850 mb (Franklin et al. 2003). Hover keeps the raw
           flight-level, the ratio value and SFMR. RMW passes through
           unadjusted — GHOST predicts the 2-km RMW, so the FL wind-max
           radius is the natural comparison. */
        if (j.recon && j.recon.length) {
            var ink = dark ? '#f1f5f9' : '#0f172a';
            var ring = dark ? '#0f172a' : '#ffffff';
            var rec = j.recon;
            var nSear = rec.filter(function (r) {
                return r.sfc_src === 'sear'; }).length;
            var mk = { symbol: 'diamond', size: 9, color: ink,
                       line: { width: 1.5, color: ring } };
            traces.push({
                x: rec.map(function (r) { return r.t; }),
                y: rec.map(function (r) { return r.vmax_sfc_kt; }),
                name: nSear === rec.length ? 'Recon (SEAR 10-m)'
                    : nSear ? 'Recon (SEAR 10-m / sfc-adjusted)'
                    : 'Recon (sfc-adjusted)',
                yaxis: 'y', xaxis: 'x',
                mode: 'markers', marker: mk,
                text: rec.map(function (r) {
                    var fl = r.fl_wind_kt == null ? '' :
                        'FL ' + r.fl_wind_kt + ' kt' +
                        (r.fl_wind_t
                            ? ' (' + r.fl_wind_t.slice(11, 16) + 'Z)' : '') +
                        (r.fl_level_mb != null
                            ? ' @ ' + r.fl_level_mb + ' mb'
                            : r.sear_height_km != null
                                ? ' @ ' + r.sear_height_km.toFixed(1) + ' km'
                                : '');
                    var head, sfc;
                    if (r.sfc_src === 'sear') {
                        head = r.vmax_sfc_kt + ' kt SEAR 10-m peak' +
                            (r.sear_t ? ' (' + r.sear_t.slice(11, 16) + 'Z' +
                                (r.sear_tail ? ', ' + r.sear_tail : '') + ')'
                                : '') +
                            (r.sear_corr_kt != null &&
                             Math.round(r.sear_corr_kt) !== r.vmax_sfc_kt
                                ? ' · RMW-corr ' + Math.round(r.sear_corr_kt)
                                : '') +
                            (r.sear_quad
                                ? ' · ' + r.sear_quad +
                                  (r.sear_r_km != null
                                      ? ' ' + Math.round(r.sear_r_km) + ' km' : '') +
                                  ' of center'
                                : '') +
                            (r.sear_fix_source === 'hdob' ? ' · prelim fix' : '');
                        sfc = fl + (r.fl_ratio_sfc_kt != null
                            ? ' · ×' + r.sfc_factor + ' = ' +
                              r.fl_ratio_sfc_kt + ' kt' : '');
                    } else {
                        head = r.vmax_sfc_kt + ' kt sfc';
                        sfc = fl + ' ×' + r.sfc_factor;
                    }
                    return head + '<br>' + sfc +
                        (r.sfmr_kt != null ? ' · SFMR ' + r.sfmr_kt + ' kt' : '') +
                        (r.eye ? '<br>eye: ' + r.eye : '') +
                        '<br>' + (r.src === 'sear'
                            ? 'SEAR pass' + (r.sear_fix_source === 'vdm'
                                ? ' on a Vortex Data Message fix'
                                : ' on a preliminary HDOB-derived fix') +
                              ' (no matching VDM here yet)'
                            : r.src === 'hdob'
                            ? 'derived from HDOBs (VDM not posted yet)'
                            : 'official Vortex Data Message fix') +
                        (r.sfc_src === 'sear'
                            ? '<br>SEAR: experimental flight-level → 10-m ' +
                              'estimate, not an official product'
                            : '');
                }),
                hovertemplate: '%{text}<extra>Recon</extra>'
            });
            var rp = rec.filter(function (r) { return r.pmin_hpa != null; });
            if (rp.length) traces.push({
                x: rp.map(function (r) { return r.t; }),
                y: rp.map(function (r) { return r.pmin_hpa; }),
                name: 'Recon', yaxis: 'y2', xaxis: 'x2', mode: 'markers',
                marker: mk, showlegend: false,
                hovertemplate: '%{y:.0f} hPa (extrapolated)<extra>Recon</extra>'
            });
            /* hasRmw, not just "the fix carries an RMW": on a profile with
               no size panel there is no y3/x3 for this to land on, and
               Plotly would CREATE one with a default full-height domain —
               drawing a phantom kilometer axis and a second x-axis straight
               across both real panels. */
            var rr = hasRmw
                ? rec.filter(function (r) { return r.rmw_km != null; }) : [];
            if (rr.length) traces.push({
                x: rr.map(function (r) { return r.t; }),
                y: rr.map(function (r) { return r.rmw_km; }),
                name: 'Recon', yaxis: 'y3', xaxis: 'x3', mode: 'markers',
                marker: mk, showlegend: false,
                hovertemplate: '%{y:.0f} km — range of the max ' +
                    'flight-level wind<extra>Recon</extra>'
            });
        }
        /* Instantaneous read: the per-frame estimate BEFORE the causal
           kernel (and, for GHOST, before Stage-B inertia) — it leads the
           published value during rapid change and is noisier in steady
           state. Off by default; click the legend entry to show. Drawn in
           the model's own color, dotted and translucent, because it is the
           SAME model without its memory — not a comparator product.

           Both panels, where the payload has both: on a pressure-first
           profile the wind panel is derived, so the pressure trace is the
           one that shows what the kernel is actually doing. */
        /* The OTHER model, where the producer ships it. On the FPM page this
           is GHOST, drawn in GHOST's own rose so the two pages' colors keep
           meaning the same thing when opened side by side.

           The hover carries the coupling rather than leaving it to the page
           note: below ~90 kt GHOST's wind sets the blend weight of FPM's
           weak-end reader, so at the weak end these are NOT two independent
           estimates, and a chart that puts them side by side is exactly
           where someone would otherwise assume they are. */
        /* On the BLEND page the two MEMBERS are drawn as thin traces under the
           mean: FPM in indigo, the tree member in rose (each page's own color),
           so a reader can see how far apart they were on every frame and which
           one the mean is leaning on. `ghost_vmax_kt` is the wind itself there
           (the blend's Vmax IS the tree's), so it is not repeated. */
        if (M.key === 'blend' && isV61(j)) {
            membersV61(fr, t, col, traces);
        } else if (M.key === 'blend') {
            [{ f: 'fpm_pmin_hpa', nm: 'FPM member', c: PROFILES.fpm.color },
             { f: 'tree_pmin_hpa', nm: 'tree member', c: PROFILES.ghost.color }
            ].forEach(function (s) {
                if (!fr.some(function (r) { return r[s.f] != null; })) return;
                traces.push({
                    x: t, y: col(s.f), name: s.nm, yaxis: 'y2', xaxis: 'x2',
                    mode: 'lines', legendgroup: s.f, showlegend: true,
                    line: { width: 1.3, color: s.c, dash: 'dot' },
                    connectgaps: false,
                    hovertemplate: '%{y:.1f} hPa — ' + s.nm + '<extra></extra>'
                });
            });
        }
        var otherCol = (M.key === 'fpm' ? PROFILES.ghost.color : MODEL_COL);
        [{ f: 'ghost_vmax_kt', ax: 'y', xax: 'x', u: ' kt', dp: 0 },
         { f: 'ghost_pmin_hpa', ax: 'y2', xax: 'x2', u: ' hPa', dp: 1 }
        ].filter(function (s) {
            /* a v6.1 FPM payload's ghost_* fields are the v6.1 TREE's own numbers, not the published GHOST */
            return M.key !== 'blend' && !(M.key === 'fpm' && j.v61);
        }).forEach(function (s) {
            if (!fr.some(function (r) { return r[s.f] != null; })) return;
            traces.push({
                x: t, y: col(s.f), name: 'GHOST', yaxis: s.ax, xaxis: s.xax,
                mode: 'lines', legendgroup: 'ghost',
                showlegend: s.f === (M.headline === 'pmin_hpa'
                    ? 'ghost_pmin_hpa' : 'ghost_vmax_kt'),
                line: { width: 1.6, color: otherCol },
                connectgaps: false,
                hovertemplate: '%{y:.' + s.dp + 'f}' + s.u +
                    ' — GHOST<extra></extra>'
            });
        });

        var instCol = hexToRgba(MODEL_COL, 0.75);
        [{ f: 'vmax_inst_kt', ax: 'y', xax: 'x', u: ' kt', dp: 0 },
         { f: 'pmin_inst_hpa', ax: 'y2', xax: 'x2', u: ' hPa', dp: 1 }
        ].forEach(function (s) {
            if (!fr.some(function (r) { return r[s.f] != null; })) return;
            traces.push({
                x: t, y: col(s.f),
                name: M.name + ' instantaneous', yaxis: s.ax, xaxis: s.xax,
                mode: 'lines', legendgroup: 'inst',
                showlegend: s.f === (M.headline === 'pmin_hpa'
                    ? 'pmin_inst_hpa' : 'vmax_inst_kt'),
                line: { width: 1.2, dash: 'dot', color: instCol },
                visible: 'legendonly',
                hovertemplate: '%{y:.' + s.dp + 'f}' + s.u + ' — single-frame '
                    + 'read, no smoothing<extra>' + M.name + ' inst</extra>'
            });
        });
        /* SAR surface-wind analyses (Ifremer CyclObs: RCM / Sentinel-1 /
           RADARSAT-2). Star per pass on the Vmax + RMW panels — the only
           direct surface-wind truth available in JTWC basins. CyclObs
           processing lags an acquisition by hours, so passes appear on
           later runs. */
        if (j.sar && j.sar.length) {
            var inkS = dark ? '#fbbf24' : '#b45309';
            var ringS = dark ? '#0f172a' : '#ffffff';
            var mkS = { symbol: 'star', size: 11, color: inkS,
                        line: { width: 1.2, color: ringS } };
            traces.push({
                x: j.sar.map(function (r) { return r.t; }),
                y: j.sar.map(function (r) { return r.sfc_kt; }),
                name: 'SAR surface wind', yaxis: 'y', xaxis: 'x',
                mode: 'markers', marker: mkS,
                text: j.sar.map(function (r) {
                    var q = r.quads_kt;
                    return r.sfc_kt + ' kt surface — ' + (r.mission || 'SAR') +
                        (r.src === 'star' ? ' (NOAA/STAR)' : ' (CyclObs)') +
                        (r.eye_in_acq ? ' · eye in swath' : '') +
                        (q ? '<br>quadrants: ' + ['NE', 'SE', 'SW', 'NW']
                            .filter(function (k) { return q[k] != null; })
                            .map(function (k) { return k + ' ' + q[k]; })
                            .join(' · ') + ' kt' : '') +
                        (r.rmw_km != null ? '<br>SAR RMW ' + r.rmw_km + ' km'
                                          : '') +
                        (r.sfc_kt >= 100 || r.rmw_km != null && r.rmw_km < 20
                            ? '<br><i>SAR can saturate below the true max ' +
                              'in extreme / small cores</i>' : '');
                }),
                hovertemplate: '%{text}<extra>SAR</extra>'
            });
            var sr = hasRmw
                ? j.sar.filter(function (r) { return r.rmw_km != null; }) : [];
            if (sr.length) traces.push({
                x: sr.map(function (r) { return r.t; }),
                y: sr.map(function (r) { return r.rmw_km; }),
                name: 'SAR', yaxis: 'y3', xaxis: 'x3', mode: 'markers',
                marker: mkS, showlegend: false,
                hovertemplate: '%{y:.0f} km — SAR-analyzed RMW' +
                    '<extra>SAR</extra>'
            });
        }
        /* Upcoming SAR acquisition (STAR schedule) — small note on the Vmax
           panel so users know when the next surface-wind truth arrives. */
        if (j.sar_next) {
            layout.annotations = (layout.annotations || []).concat([{
                xref: 'x domain', yref: 'y domain', x: 0.01, y: 0.02,
                xanchor: 'left', yanchor: 'bottom', showarrow: false,
                font: { size: 10, color: dark ? '#94a3b8' : '#64748b' },
                text: '☆ next SAR pass ' +
                    j.sar_next.replace('T', ' ').slice(5, 16) + 'Z' +
                    (j.sar_next.indexOf('(') > 0
                        ? ' ' + j.sar_next.slice(j.sar_next.indexOf('(')) : '')
            }]);
        }
        /* GHOST v6 ViT overlay: dashed, one legend entry for both panels
           (the CNN overlay's contract). No size channel: the ViT member
           changes the intensity estimate only. */
        if (M.panels.vit && _showVit && _storm) {
            var vj = overlayFor('vit', _storm);
            if (vj) {
                var vf = vj.frames;
                var vt = vf.map(function (f) { return f.t; });
                [{ f: 'vmax_kt', src: 'y', u: ' kt' },
                 { f: 'pmin_hpa', src: 'y2', u: ' hPa' }
                ].forEach(function (s, i) {
                    var ax = axOf[s.src];
                    if (!ax) return;
                    traces.push({
                        x: vt, y: vf.map(function (f) { return f[s.f] == null ? null : f[s.f]; }),
                        name: VIT_LABEL, yaxis: ax,
                        xaxis: 'x' + (ax === 'y' ? '' : ax.slice(1)),
                        mode: 'lines', legendgroup: 'vit', showlegend: i === 0 || !axOf.y,
                        line: { color: VIT_COL, width: 2, dash: 'dash' },
                        connectgaps: false,
                        hovertemplate: '%{y:.0f}' + s.u + ' — ' + VIT_LABEL +
                            '<extra></extra>'
                    });
                });
            } else if (vj === null) {
                /* A legend entry, not an annotation: paintBands() replaces
                   the layout's annotations once the axes settle. */
                traces.push({
                    x: [null], y: [null], yaxis: axOf.y ? 'y' : axOf.y2,
                    xaxis: 'x', mode: 'lines', hoverinfo: 'skip',
                    name: VIT_LABEL + ': not run on this storm',
                    line: { color: VIT_COL, width: 2, dash: 'dash' }
                });
            }
        }
        /* GHOST + CNN test overlay: dashed, one legend entry for both panels.
           Its size channel is not drawn — the test changes the intensity
           model only, and the size model is the published one. */
        if (M.panels.cnn && _showCnn && _storm) {
            var cj = overlayFor('cnn', _storm);
            if (cj) {
                var cf = cj.frames;
                var ct = cf.map(function (f) { return f.t; });
                [{ f: 'vmax_kt', src: 'y', u: ' kt', dp: 0 },
                 { f: 'pmin_hpa', src: 'y2', u: ' hPa', dp: 0 }
                ].forEach(function (s, i) {
                    var ax = axOf[s.src];
                    if (!ax) return;
                    traces.push({
                        x: ct, y: cf.map(function (f) { return f[s.f] == null ? null : f[s.f]; }),
                        name: 'GHOST + CNN (test)', yaxis: ax,
                        xaxis: 'x' + (ax === 'y' ? '' : ax.slice(1)),
                        mode: 'lines', legendgroup: 'cnn', showlegend: i === 0 || !axOf.y,
                        line: { color: CNN_COL, width: 2, dash: 'dash' },
                        connectgaps: false,
                        hovertemplate: '%{y:.' + s.dp + 'f}' + s.u +
                            ' — GHOST + CNN (test)<extra></extra>'
                    });
                });
            } else if (cj === null) {
                /* A legend entry, not an annotation: paintBands() replaces
                   the layout's annotations once the axes settle. */
                traces.push({
                    x: [null], y: [null], yaxis: axOf.y ? 'y' : axOf.y2,
                    xaxis: 'x', mode: 'lines', hoverinfo: 'skip',
                    name: 'GHOST + CNN (test): not run on this storm',
                    line: { color: CNN_COL, width: 2, dash: 'dash' }
                });
            }
        }
        /* Hybrid RMW test overlay: RMW panel only (absent panel = nothing). */
        if (M.panels.rmwcnn && M.key !== 'blend' && _showRmwCnn && _storm && axOf.y3) {
            var rj = overlayFor('rmw', _storm);
            var ax3 = axOf.y3, xx3 = 'x' + (ax3 === 'y' ? '' : ax3.slice(1));
            if (rj) {
                traces.push({
                    x: rj.frames.map(function (f) { return f.t; }),
                    y: rj.frames.map(function (f) { return f.rmw_km; }),
                    text: rj.frames.map(function (f) {
                        return f.routed === 'cnn' ? 'image CNN' : 'published model (below 64 kt)';
                    }),
                    name: 'CNN RMW (test)', yaxis: ax3, xaxis: xx3,
                    mode: 'lines', connectgaps: false,
                    line: { color: RMWCNN_COL, width: 2, dash: 'dash' },
                    hovertemplate: '%{y:.0f} km — CNN RMW (test): %{text}<extra></extra>'
                });
            } else if (rj === null) {
                traces.push({
                    x: [null], y: [null], yaxis: ax3, xaxis: xx3, mode: 'lines',
                    hoverinfo: 'skip', name: 'CNN RMW (test): not run on this storm',
                    line: { color: RMWCNN_COL, width: 2, dash: 'dash' }
                });
            }
        }
        /* Backstop for the whole class of bug fixed above: a trace pointing
           at an axis this layout never declared makes Plotly invent it with
           a default full-figure domain, which silently draws a phantom axis
           across the real panels. Cheaper to drop the trace than to ship a
           chart nobody can read — and it is logged, so the cause is
           findable rather than merely invisible. */
        var axOK = function (a, pre) {
            return !a || a === pre || layout[pre + 'axis' + a.slice(1)] !== undefined;
        };
        var dropped = traces.filter(function (tr) {
            return !(axOK(tr.yaxis, 'y') && axOK(tr.xaxis, 'x'));
        });
        if (dropped.length) {
            traces = traces.filter(function (tr) {
                return dropped.indexOf(tr) < 0;
            });
            console.warn('[experimental] dropped ' + dropped.length +
                ' trace(s) bound to an axis this layout does not define: ' +
                dropped.map(function (d) {
                    return d.name + '@' + (d.yaxis || 'y');
                }).join(', '));
        }
        Plotly.react(el, traces, layout, {
            responsive: true,
            displaylogo: false,
            modeBarButtonsToRemove: ['toImage', 'lasso2d', 'select2d']
        }).then(function () { applyRange(j); bindChartSeek(el); });
    }

    /* ---------------- entry ---------------- */

    function loadIndex() {
        _lastLoad = Date.now();
        Promise.all([
            fetchJson(PREFIX + '/index.json', true),
            /* archive is optional: absent until the first season storm
               completes, and its loss must never take the live page down */
            fetchJson(ARCH_PREFIX + '/index.json', true)
                .catch(function () { return null; })
        ]).then(function (res) {
            _index = res[0];
            _archIndex = res[1];
            /* A LIVE storm must never be served out of the season archive.
               The archive pass can misfile an active storm as completed (a
               quiet JTWC b-deck reads as dissipation) and its manifest entry
               is never pruned afterwards, so WP132026 sat in both indexes:
               live as Peilou through 08-10, archived as a 3-day-stale run
               under the name the b-deck carried that day ("Kujira"). Every
               downstream path keys off _archSet, so the live chip silently
               loaded the archived JSON + plan PNG under the old name.
               Drop the archive copy on any ATCF collision — live always
               wins, and the chips, the count and seriesPath() all follow. */
            var live = {};
            ((_index && _index.storms) || []).forEach(function (s) {
                live[s.atcf] = true;
            });
            if (_archIndex && _archIndex.storms) {
                _archIndex.storms = _archIndex.storms.filter(function (s) {
                    return !live[s.atcf];
                });
            }
            _archSet = {};
            ((_archIndex && _archIndex.storms) || []).forEach(function (s) {
                _archSet[s.atcf] = true;
            });
            renderShell();
        }).catch(function () {
            _root.innerHTML = '<div class="exp-inner"><div class="exp-empty">' +
                'Could not load ' + M.name + ' output right now — the publisher may be ' +
                'mid-publish. Try again shortly.</div></div>';
        });
    }

    /* Redraw the chart when the site theme toggles (data-theme attribute). */
    new MutationObserver(function () {
        if (_storm && _series[_storm] &&
            document.getElementById('exp-plot')) {
            drawSeries(_series[_storm]);
            if (_showTrack) drawTrack(_series[_storm]);
            if (_showDist) drawDist(_series[_storm]);
            if (_showShap) drawShap(_series[_storm]);
            if (_showWhy) drawWhy(_series[_storm]);
        }
    }).observe(document.documentElement,
               { attributes: true, attributeFilter: ['data-theme'] });

    /* The producer republishes hourly, but a tab left open would keep showing
       whatever it fetched on first activation (series are memoized in
       _series). Re-pull while the tab is actually being looked at, and again
       whenever it regains visibility after going stale. */
    var REFRESH_MS = 10 * 60 * 1000;
    var _lastLoad = 0;

    function refreshIfStale(force) {
        if (!_root || !PREFIX) return;
        if (document.hidden) return;
        if (!/^experimental/.test(
                document.documentElement.getAttribute('data-view') || ''))
            return;
        if (!force && Date.now() - _lastLoad < REFRESH_MS) return;
        _series = {};
        Object.keys(OVERLAYS).forEach(function (k) {
            OVERLAYS[k].s = {}; OVERLAYS[k].idx = null;
        });
        loadIndex();
    }
    setInterval(function () { refreshIfStale(false); }, 60 * 1000);
    document.addEventListener('visibilitychange', function () {
        refreshIfStale(false);
    });

    /* Switch the active model profile. Every piece of fetched state is keyed
       to the producer, so a switch must drop ALL of it — leaving _series or
       _archSet behind would paint one model's storms with the other's numbers
       (they share ATCF ids, so nothing would visibly fail). */
    function setProfile(key) {
        var p = PROFILES[key] || PROFILES.blend;
        if (p === M) return false;
        M = p;
        MODEL_COL = M.color;
        PREFIX = M.prefix;
        ARCH_PREFIX = M.arch;
        _index = null; _archIndex = null; _archSet = {};
        _storm = null; _series = {}; _archOpen = null;
        _lastLoad = 0;
        return true;
    }

    window.activateExperimentalView = function (profileKey) {
        _root = document.getElementById('exp-main');
        if (!_root) return;
        /* The tree member page is retired with the GHOST v6.1 cutover (2026-10-23): v6.1's tree is one of three members
           with no published product of its own, so old #experimental_tree links land on the GHOST page. */
        if (profileKey === 'ghost') {
            profileKey = 'blend';
            try { history.replaceState(null, '', '#experimental'); } catch (e) { /* keep the old hash */ }
        }
        var switched = setProfile(profileKey || 'blend');
        track(M.key + '_view_open', { narrow: window.innerWidth < 640 });
        /* A profile switch reuses the same #exp-main node, so the previous
           model's DOM is still mounted — blank it before the fetch or the old
           storm chips stay clickable against the new prefix. */
        if (switched) _root.innerHTML = '';
        loadIndex();
    };
})();
