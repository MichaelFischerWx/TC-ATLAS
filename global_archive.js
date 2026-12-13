/* ══════════════════════════════════════════════════════════════
   Global TC Archive — Frontend Logic
   TC-RADAR · Dr. Michael Fischer · University of Miami / NOAA HRD
   ══════════════════════════════════════════════════════════════ */

(function () {
'use strict';

// ── Inline-SVG icon helper (Lucide-style). Returns SVG string for
// use in innerHTML; each icon inherits the button's accent color
// via stroke:currentColor. ───────────────────────────────────
var _ICON_PATHS = {
    mountain:  '<path d="m8 3 4 8 5-5 5 15H2L8 3z"/>',
    sliders:   '<path d="M20 7h-9"/><path d="M14 17H5"/><circle cx="17" cy="17" r="3"/><circle cx="7" cy="7" r="3"/>',
    alert:     '<path d="m21.73 18-8-14a2 2 0 0 0-3.48 0l-8 14A2 2 0 0 0 4 21h16a2 2 0 0 0 1.73-3"/><path d="M12 9v4"/><path d="M12 17h.01"/>',
    plane:     '<path d="M17.8 19.2 16 11l3.5-3.5C21 6 21.5 4 21 3c-1-.5-3 0-4.5 1.5L13 8 4.8 6.2c-.5-.1-.9.1-1.1.5l-.3.5c-.2.5-.1 1 .3 1.3L9 12l-2 3H4l-1 1 3 2 2 3 1-1v-3l3-2 3.5 5.3c.3.4.8.5 1.3.3l.5-.2c.4-.3.6-.7.5-1.2Z"/>',
    dish:      '<path d="M4 10a7.31 7.31 0 0 0 10 10Z"/><path d="m9 15 3-3"/><path d="M17 13a6 6 0 0 0-6-6"/><path d="M21 13A10 10 0 0 0 11 3"/>',
    chartBar:  '<line x1="12" y1="20" x2="12" y2="10"/><line x1="18" y1="20" x2="18" y2="4"/><line x1="6" y1="20" x2="6" y2="16"/>',
    radio:     '<path d="M4.9 19.1C1 15.2 1 8.8 4.9 4.9"/><path d="M7.8 16.2c-2.3-2.3-2.3-6.1 0-8.5"/><circle cx="12" cy="12" r="2"/><path d="M16.2 7.8c2.3 2.3 2.3 6.1 0 8.5"/><path d="M19.1 4.9C23 8.8 23 15.1 19.1 19"/>',
    tornado:   '<path d="M21 4H3"/><path d="M18 8H6"/><path d="M19 12H9"/><path d="M16 16h-6"/><path d="M13 20h-3"/>',
    network:   '<circle cx="12" cy="12" r="10"/><line x1="2" y1="12" x2="22" y2="12"/><path d="M12 2a15.3 15.3 0 0 1 4 10 15.3 15.3 0 0 1-4 10 15.3 15.3 0 0 1-4-10 15.3 15.3 0 0 1 4-10z"/>'
};
function _icon(name) {
    return '<svg class="icon-inline" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">' + (_ICON_PATHS[name] || '') + '</svg>';
}

// ── GA4 analytics helper ─────────────────────────────────────
function _ga(action, params) {
    if (typeof gtag === 'function') {
        try { gtag('event', action, params || {}); } catch (e) { /* silent */ }
    }
}

// ── Configuration ────────────────────────────────────────────
var API_BASE = 'https://api.tcatlas.org';
var DATA_VER = 'v20261101i1';  // Cache-busting version for static JSON files
var STORMS_JSON = 'ibtracs_storms.json?' + DATA_VER;
var TRACKS_MANIFEST = 'ibtracs_tracks_manifest.json?' + DATA_VER;
var TRACKS_JSON_FALLBACK = 'ibtracs_tracks.json?' + DATA_VER;  // Fallback for single-file mode
var TC_RADAR_LOOKUP_JSON = 'tc_radar_lookup.json?' + DATA_VER;

// ── State ────────────────────────────────────────────────────
var tcRadarLookup = null;    // storm_name_year → {case, n} (loaded async)
var allStorms = [];          // Full storm metadata array
var allTracks = {};          // SID → track points dict
// A storm-detail deep link can restore before the track chunks land (it only
// waits for the storm list); the detail view then waits here instead of
// rendering "Track data not available" with no map.
var _tracksAllLoaded = false, _detailAwaitingTrack = null;
function _tracksLoadedFinal() {
    _tracksAllLoaded = true;
    var s = _detailAwaitingTrack; _detailAwaitingTrack = null;
    if (s && selectedStorm === s) renderStormDetail(s);
}
var filteredStorms = [];     // Currently filtered subset
var selectedStorm = null;    // Currently selected storm object
var stormMap = null;         // Leaflet map (browser tab)
var detailMap = null;        // Leaflet map (detail tab)
var markerCluster = null;    // MarkerClusterGroup
var allMarkerMap = {};       // SID → L.marker (for lookup)
var trackLayer = null;       // L.layerGroup for browser track
var detailTrackLayer = null; // L.layerGroup for detail track
var activeBasins = ['ALL'];  // Active basin filter
var activeMonths = ['ALL'];  // Active month filter (1-12 numbers, or ['ALL'])
var filterDebounce = null;   // Debounce timer
var mapViewMode = 'tracks'; // 'cluster' or 'tracks'
var trackViewLayer = null;   // L.layerGroup for track-view polylines
var trackCanvasRenderer = null; // L.canvas renderer (created after map init)

// F-Deck state
var fdeckVisible = false;       // Whether f-deck traces are currently shown
var fdeckData = null;           // Cached parsed f-deck data for current storm
var fdeckLoaded = false;        // Whether f-deck data has been fetched for current storm
var fdeckTraceCount = 0;        // Number of f-deck traces currently on the chart

// IR animation state
var irPlaying = false;
var irFrameIdx = 0;
var irFrames = [];           // Cached frame data
var irMeta = null;           // HURSAT metadata
var irTimer = null;          // rAF handle for IR playback
var irLastTick = 0;          // timestamp of last frame advance (rAF)
var irSpeed = 750;           // ms per frame

// Cached DOM refs for IR animation hot path (populated lazily)
var _irElDatetime = null;
var _irElFrameInfo = null;
var _irElSlider = null;
var _irElSourceBadge = null;
var _irElPlayBtn = null;
function _cacheIREls() {
    if (!_irElDatetime) _irElDatetime = document.getElementById('ir-datetime');
    if (!_irElFrameInfo) _irElFrameInfo = document.getElementById('ir-frame-info');
    if (!_irElSlider) _irElSlider = document.getElementById('ir-slider');
    if (!_irElSourceBadge) _irElSourceBadge = document.getElementById('ir-source-badge');
    if (!_irElPlayBtn) _irElPlayBtn = document.getElementById('ir-play-btn');
}
var irOverlayLayer = null;   // L.imageOverlay on detail map
var irPositionMarker = null; // L.circleMarker showing current storm center
var hovCenterMarker = null;  // L.marker showing Hovmöller center (IR fix or best-track)
var hovRejectMarker = null;  // L.marker showing rejected IR fix candidate (orange)
var trackAnnotationMarkers = []; // Genesis, LMI, dissipation markers (hidden during IR)
var irOverlayVisible = false;
var irTrackVisible = true;       // Track + position marker visible on detail map
var detailTrackElements = [];    // All track polylines/markers added to detail map
var irOpacity = 1.0;                          // default FULL — crisp IR, no basemap wash
var irOpacityLevels = [1.0, 0.8, 0.6, 0.4];   // cycle down for geographic reference
var irOpacityIdx = 0;
var irFailedFrames = {};     // Track frames that permanently failed
var irMetaPrefetchCache = {};  // Pre-fetched IR metadata keyed by SID
var irFirstFrameCache = {};    // Pre-fetched first frame keyed by SID
var irFollowStorm = true;    // Lock map view to follow storm center
var irFollowZoomSet = false; // True after first fitBounds sets the zoom level
var irCurrentTbData = null;  // Uint8Array of raw Tb for current frame (for hover + render)
var irCurrentTbRows = 0;
var irCurrentTbCols = 0;
var irCurrentTbVmin = 170.0;
var irCurrentTbVmax = 310.0;
var irCurrentBounds = null;  // L.latLngBounds for current IR overlay
var irTbTooltip = null;      // L.popup for Tb hover display
var irSelectedColormap = 'claude-ir';  // Current colormap name

// ── Coastline overlay cache (two-tier) ─────────────────────────────────
// _coastlineGeoJSON always holds the BEST tier fetched so far: the vendored
// simplified file (~170 KB gz) first for fast paint, upgraded in place to the
// full Natural Earth 10m file (~2.9 MB gz) once a visible map zooms past
// _COAST_HI_ZOOM. Canvas consumers (GIF export) read this var directly and
// automatically pick up the upgrade.
var _coastlineGeoJSON = null;
var _coastlineTier = null;    // 'lo' | 'hi'
var _coastlineLoading = false;
var _coastlineQueue = []; // maps waiting for coastline data
var _coastlineHiLoading = false;
var _coastlineHiQueue = []; // callbacks waiting for the 10m tier
var _COAST_HI_ZOOM = 5;

// Fetch the full 10m tier (once) and promote _coastlineGeoJSON to it.
// 10m gives ~100 m positional accuracy — small enough that the overlay
// stays visually flush with the Carto basemap at z6-z9 zoom levels (the
// range where coastline mis-registration was previously visible).
function _loadCoastlineHi(cb) {
    if (_coastlineTier === 'hi') { if (cb) cb(_coastlineGeoJSON); return; }
    if (cb) _coastlineHiQueue.push(cb);
    if (_coastlineHiLoading) return;
    _coastlineHiLoading = true;
    fetch('assets/coastlines/ne_10m_coastline.geojson')
        .then(function (r) { return r.json(); })
        .then(function (g) {
            _coastlineGeoJSON = g;
            _coastlineTier = 'hi';
            _coastlineHiQueue.forEach(function (f) { f(g); });
            _coastlineHiQueue = [];
        })
        .catch(function (e) { console.warn('Coastline 10m load failed:', e); _coastlineHiQueue = []; })
        .finally(function () { _coastlineHiLoading = false; });
}

/**
 * Load coastlines and add as thin dark outlines to a map.
 * Uses the 'coastlines' pane (z=450) so lines render above IR but below markers.
 * Starts from the simplified tier; upgrades this map's layer (and the shared
 * cache) to 10m once the map is visibly zoomed past _COAST_HI_ZOOM.
 */
function _loadCoastlineOverlay(map) {
    function _addToMap(geojson, m) {
        if (m._gaCoastLayer) { try { m.removeLayer(m._gaCoastLayer); } catch (e) {} }
        m._gaCoastLayer = L.geoJSON(geojson, {
            pane: 'coastlines',
            style: {
                color: '#000000',
                weight: 1.2,
                opacity: 0.7,
                fillColor: 'transparent',
                fillOpacity: 0,
                interactive: false
            }
        }).addTo(m);
    }

    function _maybeUpgrade(m) {
        if (m._gaCoastTier === 'hi') return;
        var z; try { z = m.getZoom(); } catch (e) { return; }
        if (z == null || z < _COAST_HI_ZOOM) return;
        // Only for maps the user can actually see — hidden maps must not
        // pull the 9 MB tier during page load.
        try {
            var c = m.getContainer();
            if (!c || c.offsetParent === null) return;
        } catch (e) { return; }
        _loadCoastlineHi(function (g) {
            if (m._gaCoastTier === 'hi') return;
            m._gaCoastTier = 'hi';
            _addToMap(g, m);
        });
    }

    if (!map._gaCoastZoomHook) {
        map._gaCoastZoomHook = true;
        map.on('zoomend', function () { _maybeUpgrade(map); });
        map.on('moveend', function () { _maybeUpgrade(map); });
    }

    if (_coastlineGeoJSON) {
        _addToMap(_coastlineGeoJSON, map);
        if (_coastlineTier === 'hi') map._gaCoastTier = 'hi';
        else _maybeUpgrade(map);
        return;
    }

    _coastlineQueue.push(map);
    if (_coastlineLoading) return;
    _coastlineLoading = true;

    fetch('assets/coastlines/ne_10m_coastline_simplified.geojson')
        .then(function (r) { return r.json(); })
        .then(function (geojson) {
            if (_coastlineTier !== 'hi') { _coastlineGeoJSON = geojson; _coastlineTier = 'lo'; }
            _coastlineQueue.forEach(function (m) { _addToMap(_coastlineGeoJSON, m); _maybeUpgrade(m); });
            _coastlineQueue = [];
        })
        .catch(function (e) {
            console.warn('Coastline load failed:', e);
            _coastlineQueue = [];
        })
        .finally(function () { _coastlineLoading = false; });
}

// ── Colormap LUTs (256 entries: index 0 = transparent, 1-255 = Tb) ────
// Each LUT is a Uint8Array of length 256*4 (RGBA).
// Index 0 → [0,0,0,0] (transparent for invalid pixels)
// Indices 1-255 map linearly to Tb from TB_VMIN (170K) to TB_VMAX (310K)
var IR_COLORMAPS = {};

(function buildColormaps() {
    // Build a 256×4 RGBA LUT from fractional color stops.
    // Stops: [{f, r, g, b}] where f is 0.0 (warm/310K) to 1.0 (cold/170K).
    // This matches the server's original: frac = 1.0 - (Tb - vmin)/(vmax - vmin)
    // uint8 index 1 = 170K (cold, frac=1.0), index 255 = 310K (warm, frac=0.0)
    function buildLUT(stops) {
        var lut = new Uint8Array(256 * 4);
        // Index 0 = transparent (invalid pixel)
        lut[0] = 0; lut[1] = 0; lut[2] = 0; lut[3] = 0;
        for (var i = 1; i <= 255; i++) {
            var frac = 1.0 - (i - 1) / 254.0;  // i=1→frac=1.0 (cold), i=255→frac=0.0 (warm)
            var lo = stops[0], hi = stops[stops.length - 1];
            for (var s = 0; s < stops.length - 1; s++) {
                if (frac >= stops[s].f && frac <= stops[s + 1].f) {
                    lo = stops[s]; hi = stops[s + 1];
                    break;
                }
            }
            var t = (hi.f === lo.f) ? 0 : (frac - lo.f) / (hi.f - lo.f);
            t = Math.max(0, Math.min(1, t));
            var idx = i * 4;
            lut[idx]     = Math.round(lo.r + t * (hi.r - lo.r));
            lut[idx + 1] = Math.round(lo.g + t * (hi.g - lo.g));
            lut[idx + 2] = Math.round(lo.b + t * (hi.b - lo.b));
            lut[idx + 3] = 255;
        }
        return lut;
    }

    // Helper: convert Tb-based stops to frac-based stops
    function buildLUTfromTb(tbStops) {
        var vmin = 170.0, vmax = 310.0;
        var fracStops = tbStops.map(function(s) {
            return {f: 1.0 - (s.tb - vmin) / (vmax - vmin), r: s.r, g: s.g, b: s.b};
        });
        fracStops.sort(function(a, b) { return a.f - b.f; });
        return buildLUT(fracStops);
    }

    // Enhanced IR — exact match of server-side IR_COLORMAP_STOPS (NOAA-style)
    // Frac 0.00 (warm surface=black) → grays → colors → 1.00 (cold tops=white)
    IR_COLORMAPS['enhanced'] = buildLUT([
        {f: 0.00, r:   8, g:   8, b:   8},  // Warm surface → near-black
        {f: 0.15, r:  40, g:  40, b:  40},
        {f: 0.30, r:  90, g:  90, b:  90},
        {f: 0.40, r: 140, g: 140, b: 140},
        {f: 0.50, r: 200, g: 200, b: 200},  // Mid-level → light gray
        {f: 0.55, r:   0, g: 180, b: 255},  // Convective → cyan
        {f: 0.60, r:   0, g: 100, b: 255},  // → blue
        {f: 0.65, r:   0, g: 255, b:   0},  // → green
        {f: 0.70, r: 255, g: 255, b:   0},  // → yellow
        {f: 0.75, r: 255, g: 180, b:   0},  // → orange
        {f: 0.80, r: 255, g:  80, b:   0},  // → dark orange
        {f: 0.85, r: 255, g:   0, b:   0},  // → red
        {f: 0.90, r: 180, g:   0, b: 180},  // → magenta
        {f: 0.95, r: 255, g: 180, b: 255},  // → pink
        {f: 1.00, r: 255, g: 255, b: 255}   // Very cold tops → white
    ]);

    // Dvorak Enhanced (BD curve-inspired color scheme)
    IR_COLORMAPS['dvorak'] = buildLUTfromTb([
        {tb: 170, r: 255, g: 255, b: 255},  // < -100°C → white (overshooting)
        {tb: 183, r: 255, g:   0, b: 255},  // -90°C → magenta
        {tb: 193, r: 255, g:   0, b:   0},  // -80°C → red
        {tb: 203, r: 255, g: 128, b:   0},  // -70°C → orange
        {tb: 213, r: 255, g: 255, b:   0},  // -60°C → yellow
        {tb: 223, r:   0, g: 255, b:   0},  // -50°C → green
        {tb: 233, r:   0, g: 128, b: 255},  // -40°C → light blue
        {tb: 243, r:   0, g:   0, b: 255},  // -30°C → blue
        {tb: 253, r: 128, g: 128, b: 128},  // -20°C → gray
        {tb: 273, r: 180, g: 180, b: 180},  //   0°C → light gray
        {tb: 293, r:  60, g:  60, b:  60},  //  20°C → dark gray
        {tb: 310, r:  10, g:  10, b:  10}   //  37°C → near black
    ]);

    // Dvorak BD-curve grayscale (BW) — from satcmaps.bd05()
    // Operational BD enhancement with stepped cold bands, ONE deliberate
    // deviation: bd05 ramps the warm side +30..+9°C to full white (255),
    // which renders a warm EYE (~+5..+15°C) the same white as the -69/-75°C
    // W band — on Sam 2021 the eye visually merged with the eyewall ring and
    // the black-band cloud beside it read as a displaced "eye".  The warm
    // ramp therefore tops out at light gray 210: pure white is unique to
    // the W band, and a warm eye reads as a bright-gray disc inside it.
    //   +30 to +9°C  (303–282K): black(0) → light gray(210) ramp  [bd05: 255]
    //   +9  to -30°C (282–243K): gray 109 → 202 ramp
    //   -30 to -41°C (243–232K): flat gray 60
    //   -41 to -53°C (232–220K): flat gray 110
    //   -53 to -63°C (220–210K): flat gray 160
    //   -63 to -69°C (210–204K): flat BLACK (0)
    //   -69 to -75°C (204–198K): flat WHITE (255)
    //   -75 to -80°C (198–193K): flat gray 135
    //   below -80°C  (< 193K):   flat gray 85
    // Plain linear grayscale (warm dark -> cold white): the backdrop under the
    // storm-total rain colors. Not on the colormap bar; the Dvorak BW ramp's
    // black/white steps at the coldest tops read as features through the rain.
    IR_COLORMAPS['graylinear'] = buildLUT([{ f: 0, r: 18, g: 18, b: 18 }, { f: 1, r: 245, g: 245, b: 245 }]);

    IR_COLORMAPS['grayscale'] = (function () {
        var vmin = 170.0, vmax = 310.0;
        var lut = new Uint8Array(256 * 4);
        lut[0] = 0; lut[1] = 0; lut[2] = 0; lut[3] = 0;  // index 0 = transparent

        for (var i = 1; i <= 255; i++) {
            var tb = vmin + (i - 1) * (vmax - vmin) / 254.0;
            var gray;

            if (tb < 193) {
                gray = 85;       // below -80°C
            } else if (tb < 198) {
                gray = 135;      // -80 to -75°C
            } else if (tb < 204) {
                gray = 255;      // -75 to -69°C (WHITE)
            } else if (tb < 210) {
                gray = 0;        // -69 to -63°C (BLACK)
            } else if (tb < 220) {
                gray = 160;      // -63 to -53°C
            } else if (tb < 232) {
                gray = 110;      // -53 to -41°C
            } else if (tb < 243) {
                gray = 60;       // -41 to -30°C
            } else if (tb < 282) {
                // -30 to +9°C: gray ramp 202 → 109
                gray = Math.round(202 + (tb - 243) * (109 - 202) / (282 - 243));
            } else if (tb <= 303) {
                // +9 to +30°C: light gray(210) → black(0); capped below the
                // W band's 255 so a warm eye can never impersonate it
                gray = Math.round(210 + (tb - 282) * (0 - 210) / (303 - 282));
            } else {
                gray = 0;        // above +30°C (black)
            }
            gray = Math.max(0, Math.min(255, gray));

            var idx = i * 4;
            lut[idx] = gray; lut[idx + 1] = gray; lut[idx + 2] = gray; lut[idx + 3] = 255;
        }
        return lut;
    })();

    // NOAA Funktop enhancement — stepped color bands (vmax=36°C, vmin=-92°C)
    IR_COLORMAPS['funktop'] = buildLUTfromTb([
        {tb: 309, r:   0, g:   0, b:   0},  // +36°C black
        {tb: 308, r:  20, g:  20, b:  20},  // +35°C
        {tb: 255, r: 216, g: 216, b: 216},  // -18°C light gray
        {tb: 254.9, r: 100, g: 100, b:   0},  // → olive
        {tb: 235, r: 248, g: 248, b:   0},  // -38°C yellow
        {tb: 234.9, r:   0, g:   0, b: 120},  // → navy
        {tb: 215, r:   0, g: 252, b: 252},  // -58°C cyan
        {tb: 214.9, r:  84, g:   0, b:   0},  // → dark red
        {tb: 203, r: 252, g:   0, b:   0},  // -70°C red
        {tb: 202.9, r: 252, g:  80, b:  80},  // → salmon
        {tb: 195, r: 252, g: 140, b: 140},  // -78°C pink
        {tb: 194.9, r:   0, g: 252, b:   0},  // → green
        {tb: 182, r: 252, g: 252, b: 252},  // -91°C white
        {tb: 181, r: 252, g: 252, b: 252}   // -92°C white
    ]);

    // AVN enhancement — aviation weather style (vmax=50°C, vmin=-81°C)
    IR_COLORMAPS['avn'] = buildLUTfromTb([
        {tb: 310, r:   0, g:   0, b:   0},  // warm edge black
        {tb: 243, r: 255, g: 255, b: 255},  // -30°C white
        {tb: 242.9, r:   0, g: 150, b: 255},  // → blue
        {tb: 223, r:   0, g: 110, b: 150},  // -50°C teal
        {tb: 222.9, r: 160, g: 160, b:   0},  // → olive-yellow
        {tb: 213, r: 250, g: 250, b:   0},  // -60°C yellow
        {tb: 212.9, r: 250, g: 250, b:   0},
        {tb: 203, r: 200, g: 120, b:   0},  // -70°C orange
        {tb: 202.9, r: 250, g:   0, b:   0},  // → red
        {tb: 193, r: 200, g:   0, b:   0},  // -80°C dark red
        {tb: 192, r:  88, g:  88, b:  88}   // -81°C gray
    ]);

    // NHC enhancement — blue/green/red (vmax=25°C, vmin=-110°C)
    IR_COLORMAPS['nhc'] = buildLUTfromTb([
        {tb: 298, r:   0, g:   0, b:   0},  // +25°C black
        {tb: 297, r:   0, g:   0, b:  24},  // +24°C
        {tb: 282, r:   0, g:   0, b: 252},  // +9°C blue
        {tb: 262, r:   0, g: 252, b:   0},  // -11°C green
        {tb: 242, r: 252, g:   0, b:   0},  // -31°C red
        {tb: 203, r: 252, g: 248, b: 248},  // -70°C near-white
        {tb: 202.9, r: 216, g: 216, b: 216},  // → light gray
        {tb: 170, r: 252, g: 252, b: 252}   // cold edge white
    ]);

    // RAMMB enhancement — multi-band (vmax=50°C, vmin=-100°C)
    IR_COLORMAPS['rammb'] = buildLUTfromTb([
        {tb: 310, r: 181, g:  85, b:  85},  // warm edge
        {tb: 298, r:   0, g:   0, b:   0},  // +25°C black
        {tb: 243, r: 254, g: 254, b: 254},  // -30°C white
        {tb: 242.9, r: 168, g: 253, b: 253},  // → cyan
        {tb: 223, r:  84, g:  84, b:  84},  // -50°C dark gray
        {tb: 222.9, r:   0, g:   0, b: 103},  // → dark blue
        {tb: 213, r:   0, g:   0, b: 254},  // -60°C blue
        {tb: 212.9, r:   0, g:  96, b:  13},  // → dark green
        {tb: 203, r:   0, g: 252, b:   0},  // -70°C green
        {tb: 202.9, r:  77, g:  13, b:   0},  // → dark red
        {tb: 193, r: 251, g:   0, b:   0},  // -80°C red
        {tb: 192.9, r: 252, g: 252, b:   0},  // → yellow
        {tb: 183, r:   0, g:   0, b:   0},  // -90°C black
        {tb: 182.9, r: 255, g: 255, b: 255},  // → white
        {tb: 173, r:   4, g:   4, b:   4}   // -100°C near-black
    ]);

    // IRB enhancement — vibrant multi-color (vmax=30°C, vmin=-100°C)
    IR_COLORMAPS['irb'] = buildLUTfromTb([
        {tb: 303, r:  18, g:  18, b:  18},  // +30°C dark gray
        {tb: 283, r: 120, g: 120, b: 120},  // +10°C gray
        {tb: 278, r: 215, g: 217, b: 219},  //  +5°C silver
        {tb: 273, r: 252, g: 252, b: 252},  //   0°C white
        {tb: 263, r:  43, g:  57, b: 161},  // -10°C blue
        {tb: 253, r:  61, g: 173, b: 143},  // -20°C teal
        {tb: 238, r: 255, g: 249, b:  87},  // -35°C yellow
        {tb: 233, r: 227, g: 192, b:  36},  // -40°C gold
        {tb: 218, r: 166, g:  35, b:  63},  // -55°C crimson
        {tb: 213, r:  77, g:  13, b:   7},  // -60°C dark red
        {tb: 203, r: 150, g:  73, b: 201},  // -70°C purple
        {tb: 193, r: 224, g: 224, b: 255},  // -80°C lavender
        {tb: 173, r:   0, g:   0, b:   0}   // -100°C black
    ]);

    // Claude IR — custom enhancement optimized for TC analysis
    // Design: cool-toned grayscale warm side preserves cloud texture;
    // color begins at convective onset (-20°C); teal→green→amber→terracotta
    // progression maps perceptually to intensifying convection; violet → an
    // indigo ring at -83°C, then an ice-blue tail that turns LIGHTER for the
    // coldest tops (2026-09-30; was darkening to near-black, which flattened
    // -85 to -95°C CDOs into one indigo). Same stops as satellite_ir._IR_TB_STOPS.
    IR_COLORMAPS['claude-ir'] = buildLUTfromTb([
        {tb: 310, r:  12, g:  12, b:  22},  // +37°C near-black (cool undertone)
        {tb: 293, r:  70, g:  70, b:  82},  // +20°C dark cool gray
        {tb: 283, r: 120, g: 120, b: 132},  // +10°C medium cool gray
        {tb: 273, r: 180, g: 180, b: 192},  //   0°C light cool gray
        {tb: 263, r: 216, g: 218, b: 228},  // -10°C pale silver-blue
        {tb: 253, r: 140, g: 210, b: 220},  // -20°C light teal (convective onset)
        {tb: 248, r:  68, g: 180, b: 196},  // -25°C medium teal
        {tb: 243, r:  32, g: 148, b: 166},  // -30°C deep teal
        {tb: 238, r:  40, g: 178, b: 116},  // -35°C emerald
        {tb: 233, r:  96, g: 208, b:  68},  // -40°C bright green
        {tb: 228, r: 192, g: 220, b:  40},  // -45°C chartreuse
        {tb: 223, r: 238, g: 196, b:  48},  // -50°C golden amber
        {tb: 218, r: 228, g: 132, b:  48},  // -55°C deep amber
        {tb: 213, r: 214, g:  78, b:  56},  // -60°C terracotta
        {tb: 208, r: 180, g:  36, b:  68},  // -65°C crimson
        {tb: 203, r: 196, g:  48, b: 156},  // -70°C magenta
        {tb: 198, r: 168, g:  64, b: 200},  // -75°C purple
        {tb: 193, r: 120, g:  48, b: 180},  // -80°C deep violet
        {tb: 190, r:  64, g:  24, b: 140},  // -83°C indigo (dark ring)
        {tb: 187, r:  40, g:  60, b: 196},  // -86°C royal blue
        {tb: 184, r:  76, g: 116, b: 236},  // -89°C cornflower
        {tb: 181, r: 136, g: 164, b: 250},  // -92°C light periwinkle
        {tb: 176, r: 152, g: 168, b: 248},  // -97°C periwinkle
        {tb: 170, r: 255, g: 255, b: 255}   // -103°C white (extreme overshooting tops)
    ]);
})();

// Render Tb uint8 data to a data URI PNG using canvas + selected colormap
var _irRenderCanvas = null;
// Memo of the last rendered URI per decoded Tb array (WeakMap: entries die
// with the frame). Scrubbing back and forth re-showed the same frame with the
// same colormap and re-ran the Mercator warp + PNG encode every time.
var _irTbUriMemo = (typeof WeakMap !== 'undefined') ? new WeakMap() : null;

function renderTbToDataURI(tbData, rows, cols, colormap, southLat, northLat, feather) {
    feather = feather || 0;
    var memoKey = colormap + '|' + rows + 'x' + cols + '|' + southLat + '|' + northLat + '|' + feather;
    if (_irTbUriMemo && tbData && typeof tbData === 'object') {
        var hit = _irTbUriMemo.get(tbData);
        if (hit && hit.key === memoKey) return hit.uri;
    }
    var uri = _renderTbToDataURIImpl(tbData, rows, cols, colormap, southLat, northLat, feather);
    if (_irTbUriMemo && tbData && typeof tbData === 'object') {
        try { _irTbUriMemo.set(tbData, { key: memoKey, uri: uri }); } catch (e) {}
    }
    return uri;
}

// ── Near-global IR context layer ──────────────────────────────────────
// One 8 km image per 3-hourly synoptic time (MergIR 2000+, GridSat-B1
// 1980-1999), built by bin/build_ir_context.py and served from R2 at
// cdn.tcatlas.org/ir-context/v1/{YYYY}/{YYYYMMDDHH}.webp. Lossy (q90) and
// VISUAL ONLY: it is drawn under the exact 4 km storm frame and is never
// read for values (Tb hover, profiles and exports all use the storm frame).
// The WebP carries the 8-bit Tb index in RGB (same 0/1..255 convention as
// the storm frames) and the validity mask in alpha, so it feeds the same
// colormap + Mercator warp as the storm frame.
var _CTX_BASE = 'https://cdn.tcatlas.org/ir-context/v1';
// Rendered PNG blob URLs kept (~6 MB each) and decoded frames the worker keeps
// (~8 MB each); phones keep half as many.
var _CTX_LRU_MAX = _gaIsTouch() ? 3 : 6;
// On by default, phones included: a phone fetches ~1.1 MB per 3-h step, only
// for the steps it shows (no prefetch, and none mid-playback). Off when the
// browser asks to save data. The Globe button (loop settings) toggles it and
// the choice persists; ?ctx=1 forces it on.
var _ctxFlag = /[?&]ctx=1\b/.test(location.search);
var _ctxEnabled = (function () {
    try {
        var v = localStorage.getItem('ga-ir-context');
        if (v === '1') return true;
        if (v === '0') return false;
    } catch (e) {}
    var conn = navigator.connection;
    return _ctxFlag || !(conn && conn.saveData);
})();
// Decode, colorize and PNG-encode run in a Web Worker (OffscreenCanvas); on the
// main thread they cost ~250 ms per 3-h step and stuttered playback. Browsers
// without OffscreenCanvas (Safari < 16.4) simply don't get the layer.
var _ctxSupported = typeof Worker !== 'undefined' && typeof OffscreenCanvas !== 'undefined' &&
    typeof createImageBitmap === 'function' && !!OffscreenCanvas.prototype.convertToBlob;
if (!_ctxSupported) _ctxEnabled = false;
// Fraction of the storm frame's edge faded out while the context layer sits
// under it, so the 20° box blends into the (up to 2.5 h older) context image.
var _CTX_FEATHER = 0.08;
var _ctxIndex = {};            // year -> {ts:{}, bounds} | false | Promise
var _ctxUrls = [];             // LRU of {key: 'ts|colormap', url, bounds}
var _ctxPending = {};          // key -> Promise (render in flight)
var _ctxOverlay = null, _ctxOverlayMap = null, _ctxShownKey = null, _ctxShownUrl = null, _ctxReq = 0;
var _ctxMaxTex = 0;
var _ctxWorker = null, _ctxWorkerSeq = 0, _ctxWorkerCbs = {};

function _ctxMaxTexSize() {
    if (_ctxMaxTex) return _ctxMaxTex;
    try {
        var c = document.createElement('canvas');
        var g = c.getContext('webgl') || c.getContext('experimental-webgl');
        _ctxMaxTex = g ? g.getParameter(g.MAX_TEXTURE_SIZE) : 4096;
    } catch (e) { _ctxMaxTex = 4096; }
    return _ctxMaxTex;
}

/** Frame metadata datetime ('YYYY-MM-DDTHH:MM:00') → {ts:'YYYYMMDDHH', year} at the 3-h synoptic floor. */
function _ctxTsFromFrame(frameMeta) {
    if (!frameMeta || !frameMeta.datetime) return null;
    var d = new Date(frameMeta.datetime.replace(' UTC', '').replace(' ', 'T') + (/[Zz]$/.test(frameMeta.datetime) ? '' : 'Z'));
    if (isNaN(d.getTime())) return null;
    var h = Math.floor(d.getUTCHours() / 3) * 3;
    var p2 = function (n) { return (n < 10 ? '0' : '') + n; };
    return { year: d.getUTCFullYear(),
             ts: d.getUTCFullYear() + p2(d.getUTCMonth() + 1) + p2(d.getUTCDate()) + p2(h) };
}

function _ctxGetIndex(year) {
    var cur = _ctxIndex[year];
    if (cur !== undefined && !(cur && typeof cur.then === 'function')) return Promise.resolve(cur);
    if (cur) return cur;
    var pr = fetch(_CTX_BASE + '/' + year + '/index.json')
        .then(function (r) { if (!r.ok) throw new Error(r.status); return r.json(); })
        .then(function (doc) {
            var set = {};
            (doc.ts || []).forEach(function (t) { set[t] = 1; });
            var idx = { ts: set, bounds: doc.bounds || (year < 2000 ? { south: -70.035, north: 69.965, west: -180.035, east: 179.975 } : { south: -60, north: 60, west: -180, east: 180 }), src: doc.src };
            _ctxIndex[year] = idx; return idx;
        })
        .catch(function () { _ctxIndex[year] = false; return false; });
    _ctxIndex[year] = pr;
    return pr;
}

/** RGBA context pixels → 8-bit Tb index (0 = missing). The WebP encoder
 *  zeroes RGB under transparent pixels, so a masked pixel carries no value
 *  (reading it as-is gave index 1 = 170 K, painting the polar wedges outside
 *  geostationary view solid "coldest"). Short runs (scan-line dropouts) take
 *  the nearest valid neighbour; larger voids stay transparent. Pure — runs in
 *  the worker. */
function _ctxIndexFromRGBA(px, rows, cols) {
    var n = rows * cols, idx = new Uint8Array(n), MAXGAP = 3;
    for (var k = 0; k < n; k++) idx[k] = px[k * 4 + 3] < 128 ? 0 : (px[k * 4] || 1);
    // pass 0: down each column (horizontal scan lines); pass 1: along each row
    for (var pass = 0; pass < 2; pass++) {
        var lines = pass ? rows : cols, len = pass ? cols : rows;
        var step = pass ? 1 : cols, lineStep = pass ? cols : 1;
        for (var ln = 0; ln < lines; ln++) {
            var base = ln * lineStep, i = 0;
            while (i < len) {
                if (idx[base + i * step]) { i++; continue; }
                var s0 = i;
                while (i < len && !idx[base + i * step]) i++;
                if (i - s0 <= MAXGAP && s0 > 0 && i < len) {
                    var lo = idx[base + (s0 - 1) * step], hi = idx[base + i * step];
                    for (var q = s0; q < i; q++) idx[base + q * step] = (q - s0 < i - q) ? lo : hi;
                }
            }
        }
    }
    return idx;
}

/** Grid bounds from the frame's aspect ratio (GridSat-B1 ±70° vs MergIR ±60°;
 *  GridSat fallback frames can sit inside a MergIR year). Pure. */
function _ctxGridBounds(rows, cols) {
    return (rows / cols > 0.36)
        ? { south: -70.035, north: 69.965, west: -180.035, east: 179.975 }
        : { south: -60, north: 60, west: -180, east: 180 };
}

/** Worker body (stringified; sees only the pure helpers above). Fetches and
 *  decodes a context WebP, keeps the last few decoded frames so a colormap
 *  change re-renders without refetching, and replies with a PNG blob. */
function _ctxWorkerMain() {
    var store = [];
    // One decode and one output canvas, reused: a fresh pair per step was two
    // ~33 MB full-frame buffers left for GC each time, which mobile Safari counts
    // against its canvas-memory cap. Each use is a synchronous block (draw + read,
    // or put + convertToBlob, which snapshots), so overlapping renders can't mix.
    var cvs = {};
    function canvas(role, w, h, opts) {
        var c = cvs[role];
        if (!c) { c = cvs[role] = { oc: new OffscreenCanvas(w, h) }; c.g = c.oc.getContext('2d', opts); }
        else if (c.oc.width !== w || c.oc.height !== h) { c.oc.width = w; c.oc.height = h; c.im = null; }
        return c;
    }
    function decoded(m) {
        for (var i = 0; i < store.length; i++) {
            if (store[i].ts === m.ts) { var hit = store.splice(i, 1)[0]; store.push(hit); return Promise.resolve(hit); }
        }
        return fetch(m.src)
            .then(function (r) { if (!r.ok) throw new Error('HTTP ' + r.status); return r.blob(); })
            .then(function (blob) { return createImageBitmap(blob); })
            .then(function (bmp) {
                // scale only if the GPU cannot take the frame as one texture
                var f = bmp.width > m.maxTex ? bmp.width / m.maxTex : 1;
                var cols = Math.floor(bmp.width / f), rows = Math.floor(bmp.height / f);
                var c = canvas('dec', cols, rows, { willReadFrequently: true });
                c.g.clearRect(0, 0, cols, rows);      // transparent (masked) pixels must not keep the last frame
                c.g.drawImage(bmp, 0, 0, cols, rows);
                if (bmp.close) bmp.close();
                var rec = { ts: m.ts, idx: _ctxIndexFromRGBA(c.g.getImageData(0, 0, cols, rows).data, rows, cols),
                            rows: rows, cols: cols };
                store.push(rec);
                while (store.length > (m.keep || 6)) store.shift();
                return rec;
            });
    }
    self.onmessage = function (e) {
        var m = e.data;
        decoded(m).then(function (rec) {
            var b = _ctxGridBounds(rec.rows, rec.cols);
            var c = canvas('out', rec.cols, rec.rows);
            var im = c.im || (c.im = c.g.createImageData(rec.cols, rec.rows));   // every pixel is rewritten
            _tbColorizePixels(rec.idx, rec.rows, rec.cols, m.lut, b.south, b.north, 0, im.data);
            c.g.putImageData(im, 0, 0);
            return c.oc.convertToBlob({ type: 'image/png' }).then(function (blob) {
                self.postMessage({ id: m.id, blob: blob, bounds: b });
            });
        }).catch(function (err) { self.postMessage({ id: m.id, error: String((err && err.message) || err) }); });
    };
}

function _ctxGetWorker() {
    if (_ctxWorker) return _ctxWorker;
    var src = [_tbFeatherRamp, _tbColorizePixels, _ctxIndexFromRGBA, _ctxGridBounds].map(String).join('\n') +
        '\n(' + _ctxWorkerMain + ')();';
    _ctxWorker = new Worker(URL.createObjectURL(new Blob([src], { type: 'text/javascript' })));
    _ctxWorker.onmessage = function (e) {
        var cb = _ctxWorkerCbs[e.data.id];
        delete _ctxWorkerCbs[e.data.id];
        if (cb) cb(e.data);
    };
    _ctxWorker.onerror = function (e) {
        // The worker itself failed to start/run: fail every pending render.
        var cbs = _ctxWorkerCbs; _ctxWorkerCbs = {};
        Object.keys(cbs).forEach(function (id) { cbs[id]({ error: 'context worker: ' + (e.message || 'error') }); });
    };
    return _ctxWorker;
}

/** Render context time `t` in the current colormap → Promise<{url, bounds}>. */
function _ctxRender(t) {
    var key = t.ts + '|' + irSelectedColormap;
    for (var i = 0; i < _ctxUrls.length; i++) {
        if (_ctxUrls[i].key === key) { var hit = _ctxUrls.splice(i, 1)[0]; _ctxUrls.push(hit); return Promise.resolve(hit); }
    }
    if (_ctxPending[key]) return _ctxPending[key];
    var lut = IR_COLORMAPS[irSelectedColormap] || IR_COLORMAPS['enhanced'];
    var pr = new Promise(function (resolve, reject) {
        var id = ++_ctxWorkerSeq;
        _ctxWorkerCbs[id] = function (d) {
            if (d.error) { reject(new Error(d.error)); return; }
            var rec = { key: key, url: URL.createObjectURL(d.blob), bounds: d.bounds };
            _ctxUrls.push(rec);
            while (_ctxUrls.length > _CTX_LRU_MAX) {
                // keep the shown URL alive: a style reload re-reads the source URL
                var old = _ctxUrls.shift();
                if (old.url !== _ctxShownUrl) { try { URL.revokeObjectURL(old.url); } catch (e) {} }
            }
            resolve(rec);
        };
        _ctxGetWorker().postMessage({ id: id, ts: t.ts, src: _CTX_BASE + '/' + t.year + '/' + t.ts + '.webp',
                                      maxTex: _ctxMaxTexSize(), lut: lut, keep: _CTX_LRU_MAX });
    });
    _ctxPending[key] = pr;
    var done = function () { delete _ctxPending[key]; };
    pr.then(done, done);
    return pr;
}

/** Track the URL on screen; revoke the previous one once nothing caches it. */
function _ctxSetShownUrl(url) {
    var prev = _ctxShownUrl;
    _ctxShownUrl = url;
    if (!prev || prev === url) return;
    for (var i = 0; i < _ctxUrls.length; i++) if (_ctxUrls[i].url === prev) return;
    try { URL.revokeObjectURL(prev); } catch (e) {}
}

/** Warm the next 2 distinct context times after frame `fromIdx`, one at a
 *  time, so stepping/playback across a 3-h boundary swaps the background
 *  without a stall. Desktop only. */
var _ctxAheadGen = 0;
function _ctxPrefetchAhead(fromIdx, curTs) {
    if (_gaIsTouch() || !irMeta || !irMeta.frames) return;
    var want = [], seen = {}, n = irMeta.frames.length;
    seen[curTs] = 1;
    for (var k = 1; k < n && want.length < 2; k++) {
        var t = _ctxTsFromFrame(irMeta.frames[(fromIdx + k) % n]);
        if (!t || t.year < 1980 || seen[t.ts]) continue;
        seen[t.ts] = 1; want.push(t);
    }
    var gen = ++_ctxAheadGen;
    (function next(i) {
        if (i >= want.length || gen !== _ctxAheadGen || !_ctxEnabled) return;
        var t = want[i];
        _ctxGetIndex(t.year).then(function (index) {
            if (!index || !index.ts[t.ts] || gen !== _ctxAheadGen) return null;
            return _ctxRender(t);
        }).catch(function () {}).then(function () { next(i + 1); });
    })(0);
}

function _ctxRemove() {
    if (_ctxOverlay && _ctxOverlayMap) { try { _ctxOverlayMap.removeLayer(_ctxOverlay); } catch (e) {} }
    _ctxOverlay = null; _ctxOverlayMap = null; _ctxShownKey = null;
    _ctxSetShownUrl(null);
}

/** Show the context image matching a storm frame (called from displayIROnMap). */
function _ctxUpdate(frameMeta) {
    if (!_ctxEnabled || !detailMap || !irOverlayVisible) { _ctxRemove(); return; }
    var t = _ctxTsFromFrame(frameMeta);
    if (!t || t.year < 1980) { _ctxRemove(); return; }
    var key = t.ts + '|' + irSelectedColormap;
    if (key === _ctxShownKey && _ctxOverlay && _ctxOverlayMap === detailMap) {
        _ctxOverlay.setOpacity(irOpacity); return;
    }
    var req = ++_ctxReq;
    _ctxGetIndex(t.year).then(function (index) {
        if (req !== _ctxReq) return;
        if (!index || !index.ts[t.ts]) { _ctxRemove(); return; }
        return _ctxRender(t).then(function (rec) {
            if (req !== _ctxReq || !detailMap || !irOverlayVisible) return;
            var uri = rec.url, b = rec.bounds;
            var bounds = L.latLngBounds([b.south, Math.max(-180, b.west)], [b.north, Math.min(180, b.east)]);
            if (_ctxOverlay && _ctxOverlayMap === detailMap && detailMap.hasLayer(_ctxOverlay)) {
                _ctxOverlay.setBounds(bounds); _ctxOverlay.setUrl(uri);
            } else {
                _ctxRemove();
                // tilePane: above the basemap, below the storm frame (350) and vectors.
                _ctxOverlay = L.imageOverlay(uri, bounds, { opacity: irOpacity, interactive: false,
                    pane: 'tilePane', className: 'ir-context-image' }).addTo(detailMap);
                _ctxOverlayMap = detailMap;
            }
            _ctxOverlay.setOpacity(irOpacity);
            _ctxShownKey = key;
            _ctxSetShownUrl(uri);
            _ctxPrefetchAhead(irFrameIdx, t.ts);
        });
    }).catch(function (e) { console.warn('[ir-context]', e); });
}

/** Edge feather for the storm frame: only while the context layer can sit under it. */
function _irFrameFeather(frameMeta) {
    if (!_ctxEnabled) return 0;
    var t = _ctxTsFromFrame(frameMeta);
    return (t && t.year >= 1980) ? _CTX_FEATHER : 0;
}

function _ctxSyncButton() {
    var b = document.getElementById('ir-ctx-btn');
    if (!b) return;
    b.style.display = _ctxSupported ? '' : 'none';
    b.classList.toggle('active', !!_ctxEnabled);
}

window.toggleIRContext = function () {
    if (!_ctxSupported) return;
    _ctxEnabled = !_ctxEnabled;
    try { localStorage.setItem('ga-ir-context', _ctxEnabled ? '1' : '0'); } catch (e) {}
    _ctxSyncButton();
    // Re-render the storm frame so its edge feather follows the layer
    // (switchColormap also refreshes/clears the context overlay).
    if (irCurrentTbData && irCurrentBounds && detailMap) { switchColormap(irSelectedColormap); return; }
    if (!_ctxEnabled) { _ctxRemove(); return; }
    _ctxUpdate(irMeta && irMeta.frames ? irMeta.frames[irFrameIdx] : null);
};
document.addEventListener('DOMContentLoaded', _ctxSyncButton);

/** Alpha scale (0-255) for an edge feather: linear ramp over the outer
 *  `feather` fraction of each side; 255 everywhere when feather is 0. */
function _tbFeatherRamp(n, feather) {
    var ramp = new Uint8Array(n);
    var w = feather > 0 ? Math.max(1, n * feather) : 0;
    for (var i = 0; i < n; i++) {
        ramp[i] = w ? Math.round(255 * Math.min(1, Math.min(i, n - 1 - i) / w)) : 255;
    }
    return ramp;
}

function _renderTbToDataURIImpl(tbData, rows, cols, colormap, southLat, northLat, feather) {
    if (!_irRenderCanvas) {
        _irRenderCanvas = document.createElement('canvas');
    }
    var lut = IR_COLORMAPS[colormap] || IR_COLORMAPS['enhanced'];
    _irRenderCanvas.width = cols;
    _irRenderCanvas.height = rows;
    var ctx = _irRenderCanvas.getContext('2d');
    var imgData = ctx.createImageData(cols, rows);
    _tbColorizePixels(tbData, rows, cols, lut, southLat, northLat, feather, imgData.data);
    ctx.putImageData(imgData, 0, 0);
    return _irRenderCanvas.toDataURL('image/png');
}

/** Colorize (+ Mercator-warp when lat bounds are given) Tb indices into an
 *  RGBA `pixels` array of rows×cols. Pure (no DOM or outer state besides
 *  _tbFeatherRamp) — the IR-context worker runs its source verbatim. */
function _tbColorizePixels(tbData, rows, cols, lut, southLat, northLat, feather, pixels) {
    // If lat bounds provided, apply Mercator warping so the image aligns
    // correctly when Leaflet stretches it in Web Mercator screen space.
    // Without this, equirectangular data appears shifted (eye north of track).
    var warp = (southLat != null && northLat != null);
    var outRows = rows;
    var outCols = cols;
    var rampX = feather ? _tbFeatherRamp(outCols, feather) : null;
    var rampY = feather ? _tbFeatherRamp(outRows, feather) : null;

    if (warp) {
        // Mercator projection: y = ln(tan(π/4 + lat/2))
        function _latToMercY(d) {
            var r = d * Math.PI / 180;
            return Math.log(Math.tan(Math.PI / 4 + r / 2));
        }
        var mercNorth = _latToMercY(northLat);
        var mercSouth = _latToMercY(southLat);
        var mercRange = mercNorth - mercSouth;

        for (var outRow = 0; outRow < outRows; outRow++) {
            // Output row maps to uniform Mercator Y spacing (row 0 = north)
            var mercY = mercNorth - (outRow / (outRows - 1)) * mercRange;
            // Convert Mercator Y back to geographic latitude
            var lat = (2 * Math.atan(Math.exp(mercY)) - Math.PI / 2) * 180 / Math.PI;
            // Map lat to source row in equirectangular grid (row 0 = north)
            var srcRowF = (northLat - lat) / (northLat - southLat) * (rows - 1);
            var srcRow = Math.round(srcRowF);
            if (srcRow < 0) srcRow = 0;
            if (srcRow >= rows) srcRow = rows - 1;

            var ry = rampY ? rampY[outRow] : 255;
            for (var c = 0; c < outCols; c++) {
                var srcIdx = srcRow * cols + c;
                var val = tbData[srcIdx];
                var pi = (outRow * outCols + c) * 4;
                if (val === 0) {
                    pixels[pi] = 0; pixels[pi+1] = 0; pixels[pi+2] = 0; pixels[pi+3] = 0;
                } else {
                    var li = val * 4;
                    pixels[pi]     = lut[li];
                    pixels[pi + 1] = lut[li + 1];
                    pixels[pi + 2] = lut[li + 2];
                    var a = lut[li + 3];
                    if (rampX) { var rf = rampX[c] < ry ? rampX[c] : ry; if (rf < 255) a = (a * rf / 255) | 0; }
                    pixels[pi + 3] = a;
                }
            }
        }
    } else {
        // No warping — direct pixel mapping (original behavior)
        for (var i = 0; i < tbData.length; i++) {
            var val = tbData[i];
            var pi = i * 4;
            if (val === 0) {
                pixels[pi] = 0; pixels[pi+1] = 0; pixels[pi+2] = 0; pixels[pi+3] = 0;
            } else {
                var li = val * 4;
                pixels[pi]     = lut[li];
                pixels[pi + 1] = lut[li + 1];
                pixels[pi + 2] = lut[li + 2];
                pixels[pi + 3] = lut[li + 3];
            }
        }
    }
}

// ═══════════════════════════════════════════════════════════════════════
//  3D IR (terrain) on the archive detail map
//  Ports the RT-monitor 3D idea, but archive IR is a SINGLE Tb frame (not
//  tiles). We build a Mercator-warped terrain-RGB DEM canvas straight from the
//  raw Tb (irCurrentTbData — no colormap inversion needed) and serve it as
//  raster-dem tiles via an 'archterrain://' protocol that drawImage-crops the
//  DEM per tile (the warped canvas is linear in normalized Web Mercator, so the
//  crop is exact). $0, frontend-only. setTerrain then drapes the IR over it.
// ═══════════════════════════════════════════════════════════════════════
var _arch3DOn = false, _arch3DExag = 3.0, _arch3DPitch = 62;
var _archDemCanvas = null, _archDemBounds = null, _archDemVer = 0;
var _archTerrainProtoReady = false, _arch3DTiltEl = null, _archHrow = null;
var _archOrbitRAF = null, _archDetailBasemap = null;
var _archOrbitGifRunning = false, _archOrbitGifCancel = false;
var _archLogoImg = null;   // cached TC-ATLAS logo for GIF branding

// Load (once) the TC-ATLAS logo for stamping onto exported frames. Same-origin
// PNG, so it won't taint the export canvas. cb runs with the <img> or null.
function _archEnsureLogo(cb) {
    if (_archLogoImg && _archLogoImg.complete && _archLogoImg.naturalWidth) { cb(_archLogoImg); return; }
    var img = new Image();
    img.onload = function () { _archLogoImg = img; cb(img); };
    img.onerror = function () { cb(null); };
    img.src = 'tc-atlas-favicon-192.png';
}
// IR texture tiles for 3D: MapLibre does NOT drape `image` sources (the
// L.imageOverlay) onto terrain — they render flat at sea level and raised
// cloud-top relief occludes them, which is the diagonal "cutout". So while 3D
// is on we drape the IR as a raster TILE source instead (which terrain does
// drape), built from the same warped frame as the DEM so the two stay in
// register, and hide the flat imageOverlay.
var _archIrCanvas = null, _archIrVer = 0, _archIrProtoReady = false;

function _arch_xnorm(lon) { return (lon + 180) / 360; }
function _arch_ynorm(lat) { var r = lat * Math.PI / 180; return (1 - Math.log(Math.tan(Math.PI / 4 + r / 2)) / Math.PI) / 2; }
function _archHeightV(tb) {            // colder cloud top → taller; mapbox terrain-RGB value
    var h = Math.max(0, (273 - tb)) * 200;
    return Math.round((h + 10000) * 10);
}

// Build a Mercator-warped terrain-RGB DEM canvas from the current Tb frame,
// mirroring renderTbToDataURI's warp so it drapes in register with the IR.
function _archBuildDem() {
    if (!irCurrentTbData || !irCurrentBounds || !irCurrentTbRows || !irCurrentTbCols) {
        _archDemCanvas = null; return false;
    }
    var rows = irCurrentTbRows, cols = irCurrentTbCols;
    var south = irCurrentBounds.getSouth(), north = irCurrentBounds.getNorth();
    var west = irCurrentBounds.getWest(), east = irCurrentBounds.getEast();
    var vmin = irCurrentTbVmin, vmax = irCurrentTbVmax;
    var cv = document.createElement('canvas'); cv.width = cols; cv.height = rows;
    var ctx = cv.getContext('2d');
    var im = ctx.createImageData(cols, rows), px = im.data;
    function _latToMercY(d) { var r = d * Math.PI / 180; return Math.log(Math.tan(Math.PI / 4 + r / 2)); }
    var mN = _latToMercY(north), mS = _latToMercY(south), mR = mN - mS;
    var FLAT = _archHeightV(330);     // warm/no-data → ~0 m baseline
    for (var outRow = 0; outRow < rows; outRow++) {
        var mercY = mN - (outRow / (rows - 1)) * mR;
        var lat = (2 * Math.atan(Math.exp(mercY)) - Math.PI / 2) * 180 / Math.PI;
        var srcRow = Math.round((north - lat) / (north - south) * (rows - 1));
        if (srcRow < 0) srcRow = 0; if (srcRow >= rows) srcRow = rows - 1;
        // Row heights with NaN for no-data, then forward + backward fill so
        // scattered missing pixels inherit a neighbor's height (no 0 m pits that
        // spike the terrain) and data edges extend instead of cliffing to flat.
        var hrow = _archHrow && _archHrow.length === cols ? _archHrow : (_archHrow = new Float64Array(cols));
        for (var c = 0; c < cols; c++) {
            var val = irCurrentTbData[srcRow * cols + c];
            hrow[c] = (val === 0) ? NaN : _archHeightV(vmin + (val - 1) * (vmax - vmin) / 254.0);
        }
        // Fill only SHORT interior gaps (scattered sensor dropouts → no 0 m
        // pits) by interpolating across them. LARGE no-data runs (e.g. a
        // server-padded edge where the satellite product has no coverage) and
        // edge-touching runs are left flat — extending them would raise dark
        // bumps under the transparent IR, which read as the "cutoff" cliff.
        var MAXGAP = Math.max(4, Math.round(cols * 0.03));
        var gi = 0;
        while (gi < cols) {
            if (hrow[gi] === hrow[gi]) { gi++; continue; }
            var gs = gi;
            while (gi < cols && hrow[gi] !== hrow[gi]) gi++;
            var gap = gi - gs;
            if (gap <= MAXGAP && gs > 0 && gi < cols) {
                var lo = hrow[gs - 1], hi = hrow[gi];
                for (var gk = gs; gk < gi; gk++) hrow[gk] = Math.round(lo + (hi - lo) * (gk - gs + 1) / (gap + 1));
            }
        }
        // Edge feather (Y component for this row): ramp toward flat over the
        // outer ~9% so the box boundary tapers smoothly instead of a vertical
        // cliff in the 3D view. The storm core is tiny vs the ±10° box, so the
        // outer ring never touches it.
        var fy = Math.min(outRow, rows - 1 - outRow) / (rows * 0.09);
        for (var c4 = 0; c4 < cols; c4++) {
            var v = (hrow[c4] === hrow[c4]) ? hrow[c4] : FLAT;   // NaN-safe (whole row empty → FLAT)
            var fx = Math.min(c4, cols - 1 - c4) / (cols * 0.09);
            var fall = Math.max(0, Math.min(1, Math.min(fx, fy)));
            v = FLAT + Math.round((v - FLAT) * fall);            // taper height → flat at edges
            var pi = (outRow * cols + c4) * 4;
            px[pi] = (v >> 16) & 255; px[pi + 1] = (v >> 8) & 255; px[pi + 2] = v & 255; px[pi + 3] = 255;
        }
    }
    ctx.putImageData(im, 0, 0);
    _archDemCanvas = cv;
    _archDemBounds = { west: west, east: east, north: north, south: south };
    _archDemVer++;
    return true;
}

function _archEnsureProtocol() {
    if (_archTerrainProtoReady || !window.maplibregl || !maplibregl.addProtocol) return;
    _archTerrainProtoReady = true;
    var FV = _archHeightV(330), FLAT = [(FV >> 16) & 255, (FV >> 8) & 255, FV & 255];
    maplibregl.addProtocol('archterrain', function (params) {
        var m = /archterrain:\/\/[^/]*\/(\d+)\/(\d+)\/(\d+)/.exec(params.url);
        var TS = 256;
        var cv = document.createElement('canvas'); cv.width = TS; cv.height = TS;
        var ctx = cv.getContext('2d');
        ctx.fillStyle = 'rgb(' + FLAT[0] + ',' + FLAT[1] + ',' + FLAT[2] + ')';
        ctx.fillRect(0, 0, TS, TS);
        if (m && _archDemCanvas && _archDemBounds) {
            var z = +m[1], x = +m[2], y = +m[3], n = Math.pow(2, z);
            var tWx = x / n, tEx = (x + 1) / n, tNy = y / n, tSy = (y + 1) / n;
            var iWx = _arch_xnorm(_archDemBounds.west), iEx = _arch_xnorm(_archDemBounds.east);
            var iNy = _arch_ynorm(_archDemBounds.north), iSy = _arch_ynorm(_archDemBounds.south);
            var oWx = Math.max(tWx, iWx), oEx = Math.min(tEx, iEx);
            var oNy = Math.max(tNy, iNy), oSy = Math.min(tSy, iSy);
            if (oEx > oWx && oSy > oNy) {
                var W = _archDemCanvas.width, H = _archDemCanvas.height;
                var sx = (oWx - iWx) / (iEx - iWx) * W, sw = (oEx - oWx) / (iEx - iWx) * W;
                var sy = (oNy - iNy) / (iSy - iNy) * H, sh = (oSy - oNy) / (iSy - iNy) * H;
                var dx = (oWx - tWx) / (tEx - tWx) * TS, dw = (oEx - oWx) / (tEx - tWx) * TS;
                var dy = (oNy - tNy) / (tSy - tNy) * TS, dh = (oSy - oNy) / (tSy - tNy) * TS;
                try { ctx.imageSmoothingEnabled = false; ctx.drawImage(_archDemCanvas, sx, sy, sw, sh, dx, dy, dw, dh); } catch (e) {}
            }
        }
        return new Promise(function (resolve) {
            cv.toBlob(function (b) { b.arrayBuffer().then(function (ab) { resolve({ data: ab }); }); }, 'image/png');
        });
    });
}

// Crop the current IR color canvas to a single {z}/{x}/{y} tile (transparent
// outside the data box). Same normalized-mercator math as the DEM protocol; the
// IR canvas shares _archDemBounds + warp so the crop registers with the terrain.
function _archEnsureIrProtocol() {
    if (_archIrProtoReady || !window.maplibregl || !maplibregl.addProtocol) return;
    _archIrProtoReady = true;
    maplibregl.addProtocol('archir', function (params) {
        var m = /archir:\/\/[^/]*\/(\d+)\/(\d+)\/(\d+)/.exec(params.url);
        var TS = 256;
        var cv = document.createElement('canvas'); cv.width = TS; cv.height = TS;
        var ctx = cv.getContext('2d');   // transparent by default
        if (m && _archIrCanvas && _archDemBounds) {
            var z = +m[1], x = +m[2], y = +m[3], n = Math.pow(2, z);
            var tWx = x / n, tEx = (x + 1) / n, tNy = y / n, tSy = (y + 1) / n;
            var iWx = _arch_xnorm(_archDemBounds.west), iEx = _arch_xnorm(_archDemBounds.east);
            var iNy = _arch_ynorm(_archDemBounds.north), iSy = _arch_ynorm(_archDemBounds.south);
            var oWx = Math.max(tWx, iWx), oEx = Math.min(tEx, iEx);
            var oNy = Math.max(tNy, iNy), oSy = Math.min(tSy, iSy);
            if (oEx > oWx && oSy > oNy) {
                var W = _archIrCanvas.width, H = _archIrCanvas.height;
                var sx = (oWx - iWx) / (iEx - iWx) * W, sw = (oEx - oWx) / (iEx - iWx) * W;
                var sy = (oNy - iNy) / (iSy - iNy) * H, sh = (oSy - oNy) / (iSy - iNy) * H;
                var dx = (oWx - tWx) / (tEx - tWx) * TS, dw = (oEx - oWx) / (tEx - tWx) * TS;
                var dy = (oNy - tNy) / (tSy - tNy) * TS, dh = (oSy - oNy) / (tSy - tNy) * TS;
                try { ctx.drawImage(_archIrCanvas, sx, sy, sw, sh, dx, dy, dw, dh); } catch (e) {}
            }
        }
        return new Promise(function (resolve) {
            cv.toBlob(function (b) { b.arrayBuffer().then(function (ab) { resolve({ data: ab }); }); }, 'image/png');
        });
    });
}

// Rasterize the current frame's colorized + Mercator-warped IR into a canvas the
// archir:// protocol can crop. Async (image decode); calls cb when ready.
function _archBuildIrCanvas(cb) {
    if (!irCurrentTbData || !irCurrentBounds) { if (cb) cb(); return; }
    var sLat = irCurrentBounds.getSouth(), nLat = irCurrentBounds.getNorth();
    var dataURI = renderTbToDataURI(irCurrentTbData, irCurrentTbRows, irCurrentTbCols, irSelectedColormap, sLat, nLat);
    var img = new Image();
    img.onload = function () {
        var cv = document.createElement('canvas');
        cv.width = img.naturalWidth || irCurrentTbCols;
        cv.height = img.naturalHeight || irCurrentTbRows;
        cv.getContext('2d').drawImage(img, 0, 0);
        _archIrCanvas = cv; _archIrVer++;
        if (cb) cb();
    };
    img.onerror = function () { if (cb) cb(); };
    img.src = dataURI;
}

// Drape the IR as terrain-following tiles and hide the flat imageOverlay.
function _archApplyIrDrape(gl) {
    if (!gl) return;
    _archBuildIrCanvas(function () {
        if (!_arch3DOn || !gl || !gl.getSource) return;
        try {
            var src = gl.getSource('arch-ir-tex');
            if (src) {
                src.setTiles(['archir://v' + _archIrVer + '/{z}/{x}/{y}']);
            } else {
                gl.addSource('arch-ir-tex', {
                    type: 'raster', tiles: ['archir://v' + _archIrVer + '/{z}/{x}/{y}'],
                    tileSize: 256, maxzoom: 8
                });
                gl.addLayer({ id: 'arch-ir-tex', type: 'raster', source: 'arch-ir-tex',
                    paint: { 'raster-opacity': irOpacity, 'raster-fade-duration': 0 } });
            }
            if (irOverlayLayer) try { irOverlayLayer.setOpacity(0); } catch (e) {}
        } catch (e) { console.warn('[arch 3D] IR drape failed', e); }
    });
}

function _arch3DApply() {
    if (!_arch3DOn) return;
    var gl = detailMap && detailMap._gl;
    if (!gl) return;
    if (!gl.isStyleLoaded()) { gl.once('idle', _arch3DApply); return; }
    if (!_archBuildDem()) return;
    try {
        if (gl.getTerrain && gl.getTerrain()) gl.setTerrain(null);
        if (gl.getSource('arch-ir-dem')) gl.removeSource('arch-ir-dem');
        gl.addSource('arch-ir-dem', {
            type: 'raster-dem', tiles: ['archterrain://v' + _archDemVer + '/{z}/{x}/{y}'],
            tileSize: 256, maxzoom: 8, encoding: 'mapbox'
        });
        gl.setTerrain({ source: 'arch-ir-dem', exaggeration: _arch3DExag });
        if (gl.setMaxPitch) gl.setMaxPitch(80);
        if (gl.dragRotate) gl.dragRotate.enable();
        if (gl.touchZoomRotate) gl.touchZoomRotate.enableRotation();
        // Shift+drag = tilt shortcut; disable boxZoom (its Shift+drag default) so
        // they don't collide (and so it doesn't fall through to text selection).
        _archSetupPitchDrag(gl);
        if (gl.boxZoom) gl.boxZoom.disable();
        gl.easeTo({ pitch: _arch3DPitch, duration: 700 });
    } catch (e) { console.warn('[arch 3D] enable failed', e); _arch3DOn = false; return; }
    // Drape the IR as tiles (image sources aren't draped on terrain) + hide flat overlay.
    _archApplyIrDrape(gl);
}

// Rebuild the DEM for the current frame; call on frame change while 3D is on.
function _arch3DRefresh() {
    var gl = detailMap && detailMap._gl;
    if (!_arch3DOn || !gl || !gl.getSource) return;
    if (!_archBuildDem()) return;
    try {
        var src = gl.getSource('arch-ir-dem');
        if (src) src.setTiles(['archterrain://v' + _archDemVer + '/{z}/{x}/{y}']);
        else { _arch3DApply(); return; }
    } catch (e) {}
    // Rebuild the IR texture tiles for the new frame.
    _archApplyIrDrape(gl);
}

window.toggleArch3D = function () {
    var gl = detailMap && detailMap._gl;
    var btn = document.getElementById('ir-3d-btn');
    if (!gl || !window.maplibregl || !gl.setTerrain) return;
    if (!_arch3DOn) {
        if (!irCurrentTbData) return;   // need an IR frame loaded first
        _archEnsureProtocol();
        _archEnsureIrProtocol();
        _arch3DOn = true;
        _arch3DApply();
        _arch3DShowTilt(true);
        // Mute the light basemap so beyond the IR box (and any data gap) reads
        // as dark relief instead of a flat gray "cutoff" slab.
        if (_archDetailBasemap) try { _archDetailBasemap.setOpacity(0); } catch (e) {}
        if (btn) btn.classList.add('active');
    } else {
        _arch3DOn = false;
        try {
            gl.setTerrain(null);
            if (gl.getLayer('arch-ir-tex')) gl.removeLayer('arch-ir-tex');
            if (gl.getSource('arch-ir-tex')) gl.removeSource('arch-ir-tex');
            if (gl.getSource('arch-ir-dem')) gl.removeSource('arch-ir-dem');
            gl.easeTo({ pitch: 0, bearing: 0, duration: 700 });
            if (gl.dragRotate) gl.dragRotate.disable();
            if (gl.touchZoomRotate) gl.touchZoomRotate.disableRotation();
            if (gl.boxZoom) gl.boxZoom.enable();   // restore default Shift+drag box-zoom
        } catch (e) {}
        // Restore the flat IR imageOverlay for the 2D view.
        if (irOverlayLayer) try { irOverlayLayer.setOpacity(irOpacity); } catch (e) {}
        if (_archDetailBasemap) try { _archDetailBasemap.setOpacity(1); } catch (e) {}
        _arch3DShowTilt(false);
        if (btn) btn.classList.remove('active');
    }
};

// Floating Tilt / Height control (green/orange, mirrors the RT monitor).
function _arch3DEnsureTilt() {
    if (_arch3DTiltEl) return _arch3DTiltEl;
    var box = document.createElement('div');
    box.id = 'arch-3d-tilt-ctl';
    box.style.cssText = 'position:absolute;right:14px;bottom:60px;z-index:650;display:none;' +
        'background:rgba(15,23,42,0.92);backdrop-filter:blur(8px);border:1px solid rgba(244,115,33,0.30);' +
        'border-radius:10px;padding:8px 11px;box-shadow:0 4px 18px rgba(0,0,0,0.45);' +
        'font:600 11px/1.2 "DM Sans",system-ui,sans-serif;color:#cbd5e1;';
    box.innerHTML = '<div style="display:grid;grid-template-columns:auto 120px 36px;align-items:center;gap:6px 8px;">' +
        '<span title="Camera tilt — 0° top-down, 80° near-horizon. Shortcut: hold Shift and drag the map up/down. Or right-/ctrl-drag to orbit.">' + _icon('mountain') + ' Tilt</span>' +
        '<input id="arch-3d-tilt" type="range" min="0" max="80" step="1" style="accent-color:#4a9b6e;cursor:pointer;">' +
        '<span id="arch-3d-tilt-val" style="text-align:right;color:#F47321;font-weight:600;font-variant-numeric:tabular-nums;"></span>' +
        '<span title="Vertical amplification of the IR cloud-top relief (GPU only).">↕\uFE0E Height</span>' +
        '<input id="arch-3d-exag" type="range" min="1" max="8" step="0.5" style="accent-color:#4a9b6e;cursor:pointer;">' +
        '<span id="arch-3d-exag-val" style="text-align:right;color:#F47321;font-weight:600;font-variant-numeric:tabular-nums;"></span></div>' +
        '<div style="display:grid;grid-template-columns:1fr 1fr;gap:6px;margin-top:8px;">' +
        '<button id="arch-3d-orbit" title="Auto-orbit: one slow 360° revolution with a tilt sweep — click again to stop" ' +
        'style="background:rgba(244,115,33,0.14);border:1px solid rgba(244,115,33,0.40);' +
        'color:#fdba74;border-radius:7px;padding:5px 0;font:600 11px/1 \'DM Sans\',system-ui,sans-serif;cursor:pointer;">↻ Orbit</button>' +
        '<button id="arch-3d-orbitgif" title="Record one full 360° orbit as an animated GIF to share" ' +
        'style="background:rgba(74,155,110,0.16);border:1px solid rgba(74,155,110,0.45);' +
        'color:#86efac;border-radius:7px;padding:5px 0;font:600 11px/1 \'DM Sans\',system-ui,sans-serif;cursor:pointer;">◉ Orbit GIF</button>' +
        '</div>';
    var host = document.querySelector('.detail-map-wrap') || document.getElementById('detail-map').parentNode;
    host.style.position = host.style.position || 'relative';
    host.appendChild(box);
    var tilt = box.querySelector('#arch-3d-tilt'); tilt.value = _arch3DPitch;
    box.querySelector('#arch-3d-tilt-val').textContent = _arch3DPitch + '°';
    tilt.addEventListener('input', function () {
        var gl = detailMap && detailMap._gl;
        if (gl && gl.setPitch) { try { gl.setPitch(+tilt.value); } catch (e) {} }
        box.querySelector('#arch-3d-tilt-val').textContent = tilt.value + '°';
    });
    var exag = box.querySelector('#arch-3d-exag'); exag.value = _arch3DExag;
    box.querySelector('#arch-3d-exag-val').textContent = _arch3DExag + '×';
    exag.addEventListener('input', function () {
        _arch3DExag = +exag.value;
        box.querySelector('#arch-3d-exag-val').textContent = _arch3DExag + '×';
        var gl = detailMap && detailMap._gl;
        if (gl && gl.setTerrain && _arch3DOn && gl.getSource('arch-ir-dem')) {
            try { gl.setTerrain({ source: 'arch-ir-dem', exaggeration: _arch3DExag }); } catch (e) {}
        }
    });
    var orbitBtn = box.querySelector('#arch-3d-orbit');
    if (orbitBtn) orbitBtn.addEventListener('click', function () { window._arch3DOrbit(); });
    var orbitGifBtn = box.querySelector('#arch-3d-orbitgif');
    if (orbitGifBtn) orbitGifBtn.addEventListener('click', function () { window._arch3DOrbitGif(); });
    _arch3DTiltEl = box;
    return box;
}
function _arch3DShowTilt(show) {
    _arch3DEnsureTilt().style.display = show ? 'block' : 'none';
    if (!show && _archOrbitRAF) { cancelAnimationFrame(_archOrbitRAF); _archOrbitRAF = null; }
}

// Shortcut: hold Shift + left-drag the map up/down to change the camera tilt
// (pitch only, no bearing change). Active only while 3D is on; bound once.
// boxZoom (Shift+drag's default) is disabled in 3D so it doesn't fight this.
function _archSetupPitchDrag(gl) {
    if (gl.__arch3DPitchDrag) return;
    gl.__arch3DPitchDrag = true;
    var cont = gl.getCanvasContainer ? gl.getCanvasContainer() : gl.getContainer();
    var dragging = false, lastY = 0;
    cont.addEventListener('mousedown', function (e) {
        if (!_arch3DOn || !e.shiftKey || e.button !== 0) return;
        dragging = true; lastY = e.clientY;
        try { gl.dragPan.disable(); } catch (er) {}
        e.preventDefault(); e.stopPropagation();
    });
    window.addEventListener('mousemove', function (e) {
        if (!dragging) return;
        var dy = e.clientY - lastY; lastY = e.clientY;
        var np = Math.max(0, Math.min(80, gl.getPitch() - dy * 0.4));  // drag up → more tilt
        try { gl.setPitch(np); } catch (er) {}
        var t = document.getElementById('arch-3d-tilt');
        if (t) { var pv = Math.round(np); t.value = pv; var v = document.getElementById('arch-3d-tilt-val'); if (v) v.textContent = pv + '°'; }
    });
    window.addEventListener('mouseup', function () {
        if (!dragging) return;
        dragging = false;
        try { gl.dragPan.enable(); } catch (er) {}
    });
}

// Auto-orbit "macro": a tilt-reveal of the eye's depth (camera tilts up from
// near-overhead to a grazing angle) followed by one slow 360° revolution, so the
// user gets the full 3D view hands-free. Returns to the starting tilt/bearing
// when done. Click again (or toggle 3D off) to stop.
window._arch3DOrbit = function () {
    var gl = detailMap && detailMap._gl;
    var btn = document.getElementById('arch-3d-orbit');
    if (!gl || !_arch3DOn) return;
    if (_archOrbitRAF) {
        cancelAnimationFrame(_archOrbitRAF); _archOrbitRAF = null;
        if (btn) btn.classList.remove('active');
        return;
    }
    if (btn) btn.classList.add('active');
    var startBearing = gl.getBearing(), startPitch = gl.getPitch(), DUR = 20000, t0 = null;
    var tiltEl = document.getElementById('arch-3d-tilt'), tiltVal = document.getElementById('arch-3d-tilt-val');
    var INTRO = 0.20, P_LO = 24, P_HI = 68, TAIL = 0.20;   // tilt-reveal then orbit
    function _ease(t) { return t * t * (3 - 2 * t); }       // smoothstep
    function _syncTilt(pitch) {
        if (!tiltEl) return; var pv = Math.round(pitch); tiltEl.value = pv;
        if (tiltVal) tiltVal.textContent = pv + '°';
    }
    function step(ts) {
        if (!_arch3DOn) { _archOrbitRAF = null; if (btn) btn.classList.remove('active'); return; }
        if (t0 === null) t0 = ts;
        var p = (ts - t0) / DUR;
        if (p >= 1) {
            gl.setBearing(startBearing); gl.setPitch(startPitch); _syncTilt(startPitch);
            _archOrbitRAF = null; if (btn) btn.classList.remove('active'); return;
        }
        var bearing, pitch;
        if (p < INTRO) {
            // Tilt reveal: hold bearing, sweep pitch up to show the eye's depth.
            bearing = startBearing;
            pitch = P_LO + (P_HI - P_LO) * _ease(p / INTRO);
        } else {
            // Orbit 360°, easing pitch back down over the final stretch.
            var u = (p - INTRO) / (1 - INTRO);
            bearing = startBearing + u * 360;
            pitch = (u > 1 - TAIL) ? P_HI + (P_LO - P_HI) * _ease((u - (1 - TAIL)) / TAIL) : P_HI;
        }
        gl.setBearing(bearing); gl.setPitch(pitch); _syncTilt(pitch);
        _archOrbitRAF = requestAnimationFrame(step);
    }
    _archOrbitRAF = requestAnimationFrame(step);
};

// Record one full 360° orbit of the 3D view to an animated GIF for sharing.
// Deterministic frame-by-frame capture (not the live rAF orbit): set bearing,
// let the GL frame settle, grab the WebGL canvas (preserveDrawingBuffer is on),
// composite a label + Tb colorbar + watermark, hand it to gif.js. The loop is
// seam-free because frame N lands back on the start bearing.
window._arch3DOrbitGif = function () {
    var gl = detailMap && detailMap._gl;
    if (!gl || !_arch3DOn) { showToast('Turn on 3D first, then try Orbit GIF'); return; }
    if (_archOrbitGifRunning) return;
    var glCanvas = gl.getCanvas && gl.getCanvas();
    if (!glCanvas) { showToast('3D canvas not ready'); return; }

    // Stop the live auto-orbit so it doesn't fight the capture sweep.
    if (_archOrbitRAF) {
        cancelAnimationFrame(_archOrbitRAF); _archOrbitRAF = null;
        var liveBtn = document.getElementById('arch-3d-orbit');
        if (liveBtn) liveBtn.classList.remove('active');
    }

    // Cinematic sequence: a tilt-reveal (shows the eye's depth) then a full
    // 360° orbit. INTRO frames hold bearing and sweep pitch from near-overhead
    // up to a dramatic grazing angle; the rest orbit, easing pitch back down at
    // the very end so the GIF loops seamlessly back to the intro's first frame.
    var N = 72;            // total frames
    var INTRO = 16;        // tilt-reveal frames (bearing held)
    var delay = 70;        // ms per frame → ~5 s loop
    var PITCH_LOW = 24;    // near-overhead: eye reads as a dimple
    var PITCH_HIGH = 68;   // grazing angle: full cloud-top / eye-wall relief
    var startBearing = gl.getBearing();
    var startPitch = gl.getPitch();
    function _ease(t) { return t * t * (3 - 2 * t); }   // smoothstep

    // Output dims: scale the GL backing store (DPR-sized) down to a sane width.
    var srcW = glCanvas.width, srcH = glCanvas.height;
    var TARGET_W = 640;
    var scale = Math.min(1, TARGET_W / srcW);
    var outW = Math.round(srcW * scale) & ~1;   // even dims for gif.js
    var outH = Math.round(srcH * scale) & ~1;

    var comp = document.createElement('canvas');
    comp.width = outW; comp.height = outH;
    var cctx = comp.getContext('2d');

    // Pre-render the Tb colorbar strip (same LUT/orientation as the 2D GIF).
    var lut = IR_COLORMAPS[irSelectedColormap] || IR_COLORMAPS['enhanced'];
    var cbar = document.createElement('canvas'); cbar.width = 255; cbar.height = 1;
    var cbctx = cbar.getContext('2d');
    var cbImg = cbctx.createImageData(255, 1);
    for (var cx = 0; cx < 255; cx++) {
        var cval = 255 - cx, cli = cval * 4, cpi = cx * 4;
        cbImg.data[cpi] = lut[cli]; cbImg.data[cpi + 1] = lut[cli + 1];
        cbImg.data[cpi + 2] = lut[cli + 2]; cbImg.data[cpi + 3] = 255;
    }
    cbctx.putImageData(cbImg, 0, 0);

    var S = outW / 640;   // scale label sizing to the output width
    var nameLabel = (selectedStorm.name || 'UNNAMED');
    var catLabel = getIntensityCategory(selectedStorm.peak_wind_kt);
    var catColor = getIntensityColor(selectedStorm.peak_wind_kt);
    var subtitle = seasonLabel(selectedStorm) + ' · ' + (BASIN_NAMES[selectedStorm.basin] || selectedStorm.basin) +
        ' · Peak ' + (selectedStorm.peak_wind_kt || '?') + ' kt · ' +
        (selectedStorm.min_pres_hpa || '?') + ' hPa · ACE ' + (selectedStorm.ace || 0).toFixed(1);
    var frameMeta = irMeta && irMeta.frames ? irMeta.frames[irFrameIdx] : null;
    var dtLabel = frameMeta && frameMeta.datetime ? _gaTime(frameMeta.datetime) : '';

    function _roundRect(ctx, x, y, w, h, r) {
        ctx.beginPath();
        ctx.moveTo(x + r, y); ctx.arcTo(x + w, y, x + w, y + h, r);
        ctx.arcTo(x + w, y + h, x, y + h, r); ctx.arcTo(x, y + h, x, y, r);
        ctx.arcTo(x, y, x + w, y, r); ctx.closePath();
    }

    function drawOverlay() {
        var pad = Math.round(13 * S);
        // ── Top info card: logo + storm name + category badge + stats + datetime ──
        var topH = Math.round(outH * 0.17);
        var g = cctx.createLinearGradient(0, 0, 0, topH);
        g.addColorStop(0, 'rgba(8,18,34,0.82)'); g.addColorStop(1, 'rgba(8,18,34,0)');
        cctx.fillStyle = g; cctx.fillRect(0, 0, outW, topH);
        cctx.textBaseline = 'alphabetic';

        var logoSz = Math.round(34 * S);
        var cx0 = pad, cy0 = Math.round(11 * S);
        var textX = cx0;
        if (_archLogoImg) {
            cctx.save();
            cctx.beginPath();
            cctx.arc(cx0 + logoSz / 2, cy0 + logoSz / 2, logoSz / 2, 0, Math.PI * 2);
            cctx.closePath(); cctx.clip();
            cctx.imageSmoothingEnabled = true;
            try { cctx.drawImage(_archLogoImg, cx0, cy0, logoSz, logoSz); } catch (e) {}
            cctx.restore();
            textX = cx0 + logoSz + Math.round(10 * S);
        }

        // Brand wordmark (small, above the storm name).
        cctx.font = '600 ' + Math.round(10 * S) + 'px "DM Sans",system-ui,sans-serif';
        cctx.fillStyle = 'rgba(148,197,255,0.95)';
        cctx.fillText('TC-ATLAS', textX, cy0 + Math.round(11 * S));

        // Storm name + category badge.
        var nameY = cy0 + Math.round(29 * S);
        cctx.font = '600 ' + Math.round(21 * S) + 'px "DM Sans",system-ui,sans-serif';
        cctx.fillStyle = '#f8fafc';
        cctx.fillText(nameLabel, textX, nameY);
        var nameW = cctx.measureText(nameLabel).width;
        if (catLabel && catLabel !== 'Unknown') {
            cctx.font = '600 ' + Math.round(11 * S) + 'px "DM Sans",system-ui,sans-serif';
            var bw = cctx.measureText(catLabel).width + Math.round(14 * S);
            var bh = Math.round(17 * S);
            var bx = textX + nameW + Math.round(9 * S);
            var by = nameY - Math.round(13 * S);
            cctx.fillStyle = catColor || '#ef4444';
            _roundRect(cctx, bx, by, bw, bh, Math.round(5 * S)); cctx.fill();
            cctx.fillStyle = '#ffffff';
            cctx.fillText(catLabel, bx + Math.round(7 * S), by + bh - Math.round(5 * S));
        }

        // Stats line.
        cctx.font = '600 ' + Math.round(12 * S) + 'px "DM Sans",system-ui,sans-serif';
        cctx.fillStyle = 'rgba(203,213,225,0.95)';
        cctx.fillText(subtitle, textX, nameY + Math.round(17 * S));

        // Frame datetime (top-right).
        if (dtLabel) {
            cctx.font = '600 ' + Math.round(13 * S) + 'px "DM Sans",system-ui,sans-serif';
            cctx.textAlign = 'right'; cctx.fillStyle = '#e2e8f0';
            cctx.fillText(dtLabel, outW - pad, cy0 + Math.round(15 * S));
            cctx.textAlign = 'left';
        }

        // ── Bottom: Tb colorbar (left) + branded watermark (right) ──
        var botH = Math.round(outH * 0.12);
        var g2 = cctx.createLinearGradient(0, outH - botH, 0, outH);
        g2.addColorStop(0, 'rgba(8,18,34,0)'); g2.addColorStop(1, 'rgba(8,18,34,0.82)');
        cctx.fillStyle = g2; cctx.fillRect(0, outH - botH, outW, botH);

        var barW = Math.min(Math.round(200 * S), Math.round(outW * 0.34)), barH = Math.round(7 * S);
        var barX = pad, barY = outH - Math.round(17 * S);
        cctx.imageSmoothingEnabled = true;
        cctx.drawImage(cbar, barX, barY, barW, barH);
        cctx.strokeStyle = 'rgba(255,255,255,0.45)'; cctx.lineWidth = 1;
        cctx.strokeRect(barX + 0.5, barY + 0.5, barW, barH);
        cctx.font = '600 ' + Math.round(9 * S) + 'px "DM Sans",system-ui,sans-serif';
        cctx.fillStyle = '#cbd5e1'; cctx.textBaseline = 'bottom';
        cctx.textAlign = 'left'; cctx.fillText('310', barX, barY - Math.round(2 * S));
        cctx.textAlign = 'center'; cctx.fillText('Brightness temp (K)', barX + barW / 2, barY - Math.round(2 * S));
        cctx.textAlign = 'right'; cctx.fillText('170', barX + barW, barY - Math.round(2 * S));
        cctx.textAlign = 'left'; cctx.textBaseline = 'alphabetic';

        // Watermark: mini logo + wordmark, bottom-right.
        var wmText = 'TC-ATLAS · tcatlas.org';
        cctx.font = '600 ' + Math.round(12 * S) + 'px "DM Sans",system-ui,sans-serif';
        var wmW = cctx.measureText(wmText).width;
        var wmY = outH - Math.round(7 * S);
        var wmLogo = Math.round(16 * S);
        var wmX = outW - pad - wmW;
        if (_archLogoImg) {
            var wlx = wmX - wmLogo - Math.round(6 * S);
            cctx.save();
            cctx.beginPath();
            cctx.arc(wlx + wmLogo / 2, wmY - wmLogo / 2 + Math.round(1 * S), wmLogo / 2, 0, Math.PI * 2);
            cctx.closePath(); cctx.clip();
            try { cctx.drawImage(_archLogoImg, wlx, wmY - wmLogo + Math.round(1 * S), wmLogo, wmLogo); } catch (e) {}
            cctx.restore();
        }
        cctx.fillStyle = 'rgba(232,240,248,0.92)';
        cctx.fillText(wmText, wmX, wmY);
    }

    // Progress UI (reuse the existing GIF export overlay if present).
    var overlay = document.getElementById('gif-export-overlay');
    var progressText = document.getElementById('gif-progress-text');
    var progressBar = document.getElementById('gif-progress-bar');
    if (overlay) overlay.style.display = 'flex';
    if (progressText) progressText.textContent = 'Recording orbit…';
    if (progressBar) progressBar.style.width = '0%';

    var gifBtn = document.getElementById('arch-3d-orbitgif');
    if (gifBtn) gifBtn.classList.add('active');
    _archOrbitGifRunning = true;
    _archOrbitGifCancel = false;

    function finish() {
        _archOrbitGifRunning = false;
        _gifExporter = null;
        try { gl.setBearing(startBearing); gl.setPitch(startPitch); } catch (e) {}
        if (gifBtn) gifBtn.classList.remove('active');
        if (overlay) overlay.style.display = 'none';
    }

    _archEnsureLogo(function () {     // preload branding, then build the encoder
    _createGifEncoder(function (workerUrl) {
        var gif = new GIF({
            workers: 2, quality: 8, width: outW, height: outH,
            workerScript: workerUrl, transparent: null, background: '#0a1628'
        });
        _gifExporter = gif;

        var i = 0;
        function captureOne() {
            if (_archOrbitGifCancel || !_arch3DOn) { try { gif.abort(); } catch (e) {} finish(); return; }
            if (i >= N) { encode(); return; }
            var bearing, pitch;
            if (i < INTRO) {
                // Tilt reveal: hold bearing, sweep pitch low → high.
                bearing = startBearing;
                pitch = PITCH_LOW + (PITCH_HIGH - PITCH_LOW) * _ease(i / INTRO);
            } else {
                // Orbit: full 360°; over the final stretch ease pitch back down
                // to PITCH_LOW so the last frame ≈ the first (seamless loop).
                var u = (i - INTRO) / (N - INTRO);   // 0..1 across the revolution
                bearing = startBearing + u * 360;
                var TAIL = 0.20;
                pitch = (u > 1 - TAIL)
                    ? PITCH_HIGH + (PITCH_LOW - PITCH_HIGH) * _ease((u - (1 - TAIL)) / TAIL)
                    : PITCH_HIGH;
            }
            try { gl.setBearing(bearing); gl.setPitch(pitch); } catch (e) {}
            var grabbed = false;
            function grab() {
                if (grabbed) return; grabbed = true;
                try {
                    cctx.clearRect(0, 0, outW, outH);
                    cctx.drawImage(glCanvas, 0, 0, srcW, srcH, 0, 0, outW, outH);
                    drawOverlay();
                    gif.addFrame(cctx, { copy: true, delay: delay });
                } catch (e) { console.warn('[orbit gif] frame failed', e); }
                i++;
                if (progressText) progressText.textContent = 'Recording orbit (' + i + '/' + N + ')…';
                if (progressBar) progressBar.style.width = Math.round(i / N * 60) + '%';
                requestAnimationFrame(captureOne);
            }
            gl.once('idle', grab);
            if (gl.triggerRepaint) gl.triggerRepaint();
            setTimeout(grab, 400);   // fallback so a missed 'idle' never stalls us
        }

        function encode() {
            if (progressText) progressText.textContent = 'Encoding GIF…';
            gif.on('progress', function (pp) {
                if (progressBar) progressBar.style.width = (60 + Math.round(pp * 40)) + '%';
            });
            gif.on('finished', function (blob) {
                if (!_archOrbitGifCancel) {
                    var name = (selectedStorm.name || 'UNNAMED').replace(/\s+/g, '_');
                    var filename = 'TC-ATLAS_' + name + '_' + selectedStorm.year + '_orbit3D.gif';
                    TCExport.save(blob, filename);
                    showToast('Orbit GIF exported! (' + N + ' frames, ' + (blob.size / 1024 / 1024).toFixed(1) + ' MB)');
                    if (typeof _ga === 'function') _ga('ga_export_orbit_gif', {
                        sid: selectedStorm.sid, storm_name: selectedStorm.name,
                        frames: N, cmap: irSelectedColormap, size_bytes: blob.size
                    });
                }
                finish();
            });
            try { gif.render(); } catch (e) { console.warn('[orbit gif] render failed', e); finish(); }
        }

        requestAnimationFrame(captureOne);
    });
    });   // end _archEnsureLogo
};

// Allow the shared GIF cancel button to stop an in-flight orbit recording too.
window._cancelOrbitGif = function () {
    _archOrbitGifCancel = true;
    if (_gifExporter) { try { _gifExporter.abort(); } catch (e) {} }
};

// Decode base64 tb_data from server into Uint8Array
function decodeTbData(base64str) {
    var binary = atob(base64str);
    var arr = new Uint8Array(binary.length);
    for (var i = 0; i < binary.length; i++) {
        arr[i] = binary.charCodeAt(i);
    }
    return arr;
}

// Render the colorbar canvas from the active colormap LUT
// This guarantees the colorbar exactly matches the map rendering.
// Warm (310K) on left → cold (170K) on right.
function renderColorbarCanvas(colormapName) {
    var canvas = document.getElementById('ir-colorbar-canvas');
    if (!canvas) return;
    var lut = IR_COLORMAPS[colormapName] || IR_COLORMAPS['enhanced'];
    // Detect vertical sidebar mode vs horizontal
    var isVertical = canvas.closest('.ir-cbar-strip') !== null;
    if (isVertical) {
        // Vertical: warm (310K) at top → cold (170K) at bottom
        canvas.width = 1;
        canvas.height = 255;
        var ctx = canvas.getContext('2d');
        var imgData = ctx.createImageData(1, 255);
        var px = imgData.data;
        for (var y = 0; y < 255; y++) {
            // y=0 → warmest (uint8=255=310K), y=254 → coldest (uint8=1=170K)
            var val = 255 - y;
            var li = val * 4;
            var pi = y * 4;
            px[pi]     = lut[li];
            px[pi + 1] = lut[li + 1];
            px[pi + 2] = lut[li + 2];
            px[pi + 3] = 255;
        }
        ctx.putImageData(imgData, 0, 0);
    } else {
        // Horizontal: warm (310K) on left → cold (170K) on right
        canvas.width = 255;
        canvas.height = 1;
        var ctx = canvas.getContext('2d');
        var imgData = ctx.createImageData(255, 1);
        var px = imgData.data;
        for (var x = 0; x < 255; x++) {
            var val = 255 - x;
            var li = val * 4;
            var pi = x * 4;
            px[pi]     = lut[li];
            px[pi + 1] = lut[li + 1];
            px[pi + 2] = lut[li + 2];
            px[pi + 3] = 255;
        }
        ctx.putImageData(imgData, 0, 0);
    }
}

// Switch colormap and re-render current frame (no server round-trip)
function switchColormap(name) {
    if (!IR_COLORMAPS[name]) return;
    irSelectedColormap = name;
    // Update colorbar to match
    renderColorbarCanvas(name);
    _ctxShownKey = null;
    _ctxUpdate(irMeta && irMeta.frames ? irMeta.frames[irFrameIdx] : null);
    // Re-render current frame if we have data
    if (irCurrentTbData && irCurrentBounds && detailMap) {
        var sLat = irCurrentBounds ? irCurrentBounds.getSouth() : null;
        var nLat = irCurrentBounds ? irCurrentBounds.getNorth() : null;
        var dataURI = renderTbToDataURI(irCurrentTbData, irCurrentTbRows, irCurrentTbCols, name, sLat, nLat,
            _irFrameFeather(irMeta && irMeta.frames ? irMeta.frames[irFrameIdx] : null));
        if (irOverlayLayer) {
            try { detailMap.removeLayer(irOverlayLayer); } catch (e) {}
        }
        irOverlayLayer = L.imageOverlay(dataURI, irCurrentBounds, {
            opacity: irOpacity,
            interactive: false,
            className: 'ir-overlay-image'
        }).addTo(detailMap);
        // In 3D the draped tiles carry the IR — rebuild them in the new colormap
        // and re-hide the freshly-added flat overlay.
        if (_arch3DOn && detailMap._gl) _archApplyIrDrape(detailMap._gl);
    }
    // Update button states
    var btns = document.querySelectorAll('.ir-cmap-btn');
    for (var i = 0; i < btns.length; i++) {
        btns[i].classList.toggle('active', btns[i].getAttribute('data-cmap') === name);
    }
    // Re-render Hovmöller with new colorscale if visible
    if (hovmollerVisible && hovmollerData) {
        renderHovmoller(hovmollerData);
    }
}
window.switchColormap = switchColormap;

// ── Basin metadata ───────────────────────────────────────────
var BASIN_NAMES = {
    NA: 'North Atlantic',
    EP: 'East Pacific',
    WP: 'West Pacific',
    NI: 'North Indian',
    SI: 'South Indian',
    SP: 'South Pacific',
    SA: 'South Atlantic'
};

var BASIN_COLORS = {
    NA: '#2e7dff',
    EP: '#00d4ff',
    WP: '#f87171',
    NI: '#fbbf24',
    SI: '#34d399',
    SP: '#a78bfa',
    SA: '#fb923c'
};

// ── Saffir-Simpson helpers ───────────────────────────────────
// A storm's season as a reader expects to see it. IBTrACS numbers a
// Southern Hemisphere season by the year it ends in (July 2026 - June 2027
// is "2027"), so a cyclone from October 2026 was listed under 2027, a year
// that had not started. South Indian and South Pacific storms read
// "2026–27"; everything else keeps its calendar year. Filters and
// sorting still use the IBTrACS season number.
function seasonLabel(s) {
    var y = s && s.year;
    if (!y) return '';
    if (s.basin === 'SI' || s.basin === 'SP') return (y - 1) + '\u2013' + ('0' + (y % 100)).slice(-2);
    return String(y);
}

// The site's Saffir-Simpson colours, the same on every page (and the scale
// the Monitor's forecast tracks already used): red, magenta and violet for
// Cat 3, 4 and 5, which three near-identical reds could not tell apart.
var SS_COLORS = {
    TD: '#60a5fa', TS: '#34d399', C1: '#fbbf24',
    C2: '#fb923c', C3: '#ef4444', C4: '#c430a0', C5: '#8b5cf6',
    UN: '#6b7280'
};

function getIntensityColor(vmax) {
    if (!vmax) return '#6b7280';
    if (vmax < 34) return '#60a5fa';
    if (vmax < 64) return '#34d399';
    if (vmax < 83) return '#fbbf24';
    if (vmax < 96) return '#fb923c';
    if (vmax < 113) return '#ef4444';
    if (vmax < 137) return '#c430a0';
    return '#8b5cf6';
}

// Saffir-Simpson scale description reused for category-badge tooltips.
var SAFFIR_SIMPSON_TIP = 'Peak Saffir-Simpson category (1-min sustained wind, kt): ' +
    'TD <34 · TS 34-63 · Cat 1 64-82 · Cat 2 83-95 · Cat 3 96-112 · Cat 4 113-136 · Cat 5 137+';

function getIntensityCategory(vmax) {
    if (!vmax) return 'Unknown';
    if (vmax < 34) return 'TD';
    if (vmax < 64) return 'TS';
    if (vmax < 83) return 'Cat 1';
    if (vmax < 96) return 'Cat 2';
    if (vmax < 113) return 'Cat 3';
    if (vmax < 137) return 'Cat 4';
    return 'Cat 5';
}

function getCatKey(vmax) {
    if (!vmax) return 'UN';
    if (vmax < 34) return 'TD';
    if (vmax < 64) return 'TS';
    if (vmax < 83) return 'C1';
    if (vmax < 96) return 'C2';
    if (vmax < 113) return 'C3';
    if (vmax < 137) return 'C4';
    return 'C5';
}

// ── Plotly defaults — theme-aware ────────────────────────────
// Pulls paper/plot/font/grid colors from CSS vars via TCATheme.plotly()
// so charts repaint correctly when the user toggles light↔dark in the
// topbar. Defined as a getter so every Plotly.newPlot() call reads
// fresh values from the current theme.
function _tcaPlotlyBase() {
    var t = (window.TCATheme && typeof window.TCATheme.plotly === 'function')
        ? window.TCATheme.plotly()
        : { paper_bgcolor: '#ffffff', plot_bgcolor: '#ffffff',
            font: { family: 'DM Sans, sans-serif', color: '#0f1623' },
            hoverlabel: { bgcolor: '#ffffff', bordercolor: 'rgba(15,22,35,0.15)',
                          font: { color: '#0f1623', size: 12, family: 'DM Sans' } } };
    t.margin = { l: 50, r: 20, t: 10, b: 40 };
    return t;
}
Object.defineProperty(window, 'PLOTLY_LAYOUT_BASE', {
    get: _tcaPlotlyBase, configurable: true
});
// NOTE: do NOT add `var PLOTLY_LAYOUT_BASE = window.PLOTLY_LAYOUT_BASE;` here.
// Top-level var declarations are hoisted in GlobalDeclarationInstantiation,
// which creates a non-configurable data property on window BEFORE this
// script body runs — making the Object.defineProperty above throw
// "Cannot redefine property: PLOTLY_LAYOUT_BASE" and aborting the rest of
// the file. Bare `PLOTLY_LAYOUT_BASE` references below resolve to
// window.PLOTLY_LAYOUT_BASE via the global scope chain — same behavior.

var PLOTLY_CONFIG = {
    responsive: true,
    displayModeBar: true,
    displaylogo: false,
    modeBarButtonsToRemove: ['lasso2d', 'select2d', 'toggleSpikelines'],
    toImageButtonOptions: {
        format: 'png',
        filename: 'tc-radar-chart',
        height: 900,
        width: 1600,
        scale: 2
    }
};

// ── Touch-safe Plotly wrapper ────────────────────────────────
// On a phone/tablet a single-finger drag that starts on a Plotly chart
// triggers the chart's drag action (zoom-box / pan) and swallows the
// page-scroll gesture — the user gets stuck on the chart and can't scroll
// past it. We detect a coarse, hover-less pointer and (a) disable the
// chart drag interaction via `dragmode:false` — this releases the scroll
// gesture while KEEPING tap/hover tooltips — and (b) hide the modebar,
// whose buttons are sub-tap-target and useless without hover. Desktop is
// untouched. Route every newPlot through here so the guard is uniform.
function _gaIsTouch() {
    return typeof window.matchMedia === 'function'
        && window.matchMedia('(pointer: coarse)').matches
        && window.matchMedia('(hover: none)').matches;
}
// The single creation choke point for this page — every chart routes through
// here, so gating Plotly's arrival here covers all of them. Plotly is now
// lazy-loaded (see the ensurePlotly() loader in global_archive.html), so this
// returns a promise that resolves once the library is present AND the plot is
// drawn. Every existing caller is fire-and-forget, so the added await is
// invisible to them; anything that needs to touch Plotly.* on this element
// must chain off the returned promise rather than assume the plot exists.
function gaNewPlot(el, traces, layout, config) {
    if (_gaIsTouch()) {
        layout = Object.assign({}, layout, { dragmode: false });
        config = Object.assign({}, config, {
            displayModeBar: false, scrollZoom: false
        });
    }
    return window.ensurePlotly().then(function () {
        return Plotly.newPlot(el, traces, layout, config);
    });
}

// Bind a Plotly event AFTER the plot exists.
//
// Plotly attaches .on() to the DOM node as part of newPlot, and gaNewPlot is
// async now that Plotly is lazy-loaded — so binding on the line after it
// throws "….on is not a function". That exception propagated out of
// renderIntensityTimeline through renderStormDetail, so the storm-detail
// build aborted partway: no overlay toggles, no detail map, an empty overlays
// panel and a source badge stuck on its hardcoded HURSAT-B1 default. It looked
// exactly like a data or map failure and was neither.
function gaOnPlot(plotPromise, el, evt, fn) {
    Promise.resolve(plotPromise).then(function () {
        var node = (typeof el === 'string') ? document.getElementById(el) : el;
        if (node && typeof node.on === 'function') node.on(evt, fn);
    }).catch(function (e) {
        console.warn('gaOnPlot: could not bind ' + evt, e);
    });
}

// ══════════════════════════════════════════════════════════════
//  TAB SWITCHING
// ══════════════════════════════════════════════════════════════

// ── Storm Detail HUD: keep the map visible ─────────────────────────────
// Reflows the existing detail controls at startup (moves nodes, never
// recreates them, so every id/handler the feature code relies on is kept):
//   • header → one-line pill; the five actions fold into a "⋯" menu
//   • overlay toggles → a vertical icon rail on the left
//   • IR bar → play/step + a timeline STRIP (intensity curve drawn under the
//     scrubber) + time; everything else behind one settings popover
//   • drawer starts closed; a tool that shows a control panel opens it
function _gaHudInit() {
    var main = document.querySelector('#tab-detail .detail-main');
    if (!main || main._hud) return;
    main._hud = true;

    // (a) actions menu
    var row = main.querySelector('.detail-header-row');
    var actions = main.querySelector('.detail-header-actions');
    if (row && actions) {
        var trig = document.createElement('button');
        trig.type = 'button'; trig.className = 'ga-btn ga-btn-sm ga-btn-ghost detail-actions-trigger';
        trig.title = 'Storm actions'; trig.setAttribute('aria-haspopup', 'true'); trig.innerHTML = '&#8943;';
        var pop = document.createElement('div'); pop.className = 'detail-actions-pop'; pop.hidden = true;
        pop.appendChild(actions);
        trig.onclick = function (e) { e.stopPropagation(); pop.hidden = !pop.hidden; trig.classList.toggle('active', !pop.hidden); };
        pop.addEventListener('click', function () { pop.hidden = true; trig.classList.remove('active'); });
        document.addEventListener('click', function (e) { if (!pop.hidden && !pop.contains(e.target) && e.target !== trig) { pop.hidden = true; trig.classList.remove('active'); } });
        row.appendChild(trig); row.appendChild(pop);
    }

    // (b) layers rail
    var bar = main.querySelector('.ga-layerbar');
    var card = main.querySelector('.detail-float-tl');
    if (bar && card) {
        var rail = document.createElement('div'); rail.className = 'detail-rail';
        rail.appendChild(bar);
        // a "Panel" item opens the drawer (timeline chart + tool panels)
        var pi = document.createElement('div'); pi.className = 'ga-layer-item detail-rail-panel';
        pi.innerHTML = '<button type="button" class="ga-btn ga-btn-sm ir-toggle-btn" onclick="toggleDetailSidebar()" title="Intensity timeline: best-track wind &amp; pressure, F-deck fixes, Hovm\u00f6ller, Scorecard, Environment (tool panels open here too)">' + _icon('chartBar') + '<span class="rail-lbl">Timeline</span></button>';
        bar.appendChild(pi);
        card.parentNode.insertBefore(rail, card.nextSibling);
    }

    // (c) IR bar: strip + settings popover
    var irbar = document.getElementById('ir-map-controls');
    var row1 = irbar && irbar.querySelector('.ir-bar-row1');
    var slider = document.getElementById('ir-slider');
    if (row1 && slider) {
        var strip = document.createElement('div'); strip.className = 'ir-strip';
        var cv = document.createElement('canvas'); cv.id = 'ir-strip-canvas'; cv.className = 'ir-strip-canvas';
        slider.parentNode.insertBefore(strip, slider); strip.appendChild(cv); strip.appendChild(slider);
        var more = document.createElement('div'); more.className = 'ir-bar-more'; more.id = 'ir-bar-more'; more.hidden = true;
        var moreRow = document.createElement('div'); moreRow.className = 'ir-bar-more-row'; more.appendChild(moreRow);
        ['ir-frame-info', 'ir-source-badge', 'ir-speed', 'ir-ctx-btn', 'ir-3d-btn', 'ir-follow-btn', 'ir-track-toggle-btn', 'ir-gif-btn', 'ir-png-btn'].forEach(function (id) {
            var el = document.getElementById(id); if (el) moreRow.appendChild(el);
        });
        var opBtn = row1.querySelector('.ir-opacity-btn'); if (opBtn) moreRow.insertBefore(opBtn, moreRow.children[3] || null);
        var row2 = irbar.querySelector('.ir-bar-row2'); if (row2) more.appendChild(row2);
        var gear = document.createElement('button'); gear.type = 'button'; gear.className = 'ga-btn ga-btn-sm ir-bar-gear'; gear.title = 'Loop settings: speed, opacity, colormap, context, 3D, export'; gear.innerHTML = _icon('sliders'); gear.setAttribute('aria-label', 'Loop settings');
        gear.onclick = function (e) { e.stopPropagation(); more.hidden = !more.hidden; gear.classList.toggle('active', !more.hidden); };
        document.addEventListener('click', function (e) { if (!more.hidden && !more.contains(e.target) && e.target !== gear) { more.hidden = true; gear.classList.remove('active'); } });
        row1.appendChild(gear); irbar.appendChild(more);
    }

    // (d) a tool that reveals its control panel opens the drawer to it (desktop)
    var side = document.getElementById('detail-side');
    if (side && window.MutationObserver) {
        var watched = [].slice.call(side.querySelectorAll('.detail-side-stack > div, #scorecard-panel, #environment-panel'));
        var mo = new MutationObserver(function (muts) {
            muts.forEach(function (m) {
                var el = m.target;
                if (el.style.display === 'none' || el._wasShown) { if (el.style.display === 'none') el._wasShown = false; return; }
                el._wasShown = true;
                var lay = document.getElementById('detail-layout');
                if (lay && lay.classList.contains('side-collapsed')) toggleDetailSidebar();
                el._hudRevealed = (el._hudRevealed || 0) + 1;
                setTimeout(function () { try { el.scrollIntoView({ block: 'nearest', behavior: 'smooth' }); } catch (e) {} }, 80);
            });
        });
        watched.forEach(function (el) { mo.observe(el, { attributes: true, attributeFilter: ['style'] }); });
    }
}

/** Intensity curve under the IR scrubber: one bar per frame, category-colored. */
function _gaStripDraw() {
    var cv = document.getElementById('ir-strip-canvas');
    if (!cv || !irMeta || !irMeta.frames || !selectedStorm) return;
    var track = allTracks[selectedStorm.sid];
    var W = cv.parentNode.clientWidth, H = cv.parentNode.clientHeight;
    if (!W || !H) return;
    var dpr = window.devicePixelRatio || 1;
    cv.width = Math.round(W * dpr); cv.height = Math.round(H * dpr);
    var g = cv.getContext('2d'); g.setTransform(dpr, 0, 0, dpr, 0, 0); g.clearRect(0, 0, W, H);
    var n = irMeta.frames.length; if (!n) return;
    var winds = new Array(n), vmax = 40;
    for (var i = 0; i < n; i++) {
        var f = irMeta.frames[i], pt = (f && f.datetime && track) ? findTrackPointAtTime(track, f.datetime) : null;
        winds[i] = pt && pt.w != null ? pt.w : null; if (winds[i] > vmax) vmax = winds[i];
    }
    var pad = 7, bw = (W - 2 * pad) / n;   // pad ≈ slider thumb radius so bars align with the thumb travel
    for (var k = 0; k < n; k++) {
        if (winds[k] == null) continue;
        var h = Math.max(2, (winds[k] / vmax) * (H - 4));
        g.fillStyle = getIntensityColor(winds[k]); g.globalAlpha = 0.85;
        g.fillRect(pad + k * bw, H - 2 - h, Math.max(1, bw - 0.5), h);
    }
    g.globalAlpha = 1;
}
document.addEventListener('DOMContentLoaded', _gaHudInit);
window.addEventListener('resize', function () { setTimeout(_gaStripDraw, 150); });


// ── Page chrome height ────────────────────────────────────────────────
// Everything above <main> (topbar + tab sub-bar), measured into --ga-main-top
// so the map-filling tabs size to the viewport exactly instead of trusting a
// hard-coded sum that goes stale whenever the header changes. Re-measured on
// resize and once web fonts settle (a late font swap can move the bar).
function _gaMeasureChrome() {
    var m = document.getElementById('global-main');
    if (!m) return;
    var top = Math.round(m.getBoundingClientRect().top + window.scrollY);
    if (top > 0 && top < 400) document.documentElement.style.setProperty('--ga-main-top', top + 'px');
}
document.addEventListener('DOMContentLoaded', _gaMeasureChrome);
var _gaChromeTimer = null;
window.addEventListener('resize', function () {
    clearTimeout(_gaChromeTimer);
    _gaChromeTimer = setTimeout(_gaMeasureChrome, 100);
});
if (document.fonts && document.fonts.ready) document.fonts.ready.then(_gaMeasureChrome);

// ── Storm Detail map-dominant layout helpers ──────────────────────────
// The detail layout is sized to the viewport below the tab bar
// (height: calc(100vh - --ga-detail-top)); the offset is measured, not
// hardcoded, so topbar/stats/tab heights can change freely.
function _gaDetailFit() {
    var lay = document.getElementById('detail-layout');
    if (!lay) return;
    var tab = document.getElementById('tab-detail');
    if (!tab || !tab.classList.contains('active')) return;
    var top = Math.round(lay.getBoundingClientRect().top + window.scrollY);
    if (top > 0 && top < 400) document.documentElement.style.setProperty('--ga-detail-top', top + 'px');
}
var _gaDetailFitTimer = null;
window.addEventListener('resize', function () {
    if (_gaDetailFitTimer) clearTimeout(_gaDetailFitTimer);
    _gaDetailFitTimer = setTimeout(_gaDetailFit, 120);
});
function _gaDetailSideSync() {
    var lay = document.getElementById('detail-layout'), btn = document.getElementById('detail-side-toggle');
    if (!lay || !btn) return;
    var collapsed = lay.classList.contains('side-collapsed');
    var sheet = window.matchMedia && window.matchMedia('(max-width: 768px)').matches;
    btn.innerHTML = sheet ? (collapsed ? '&#9650;' : '&#9660;') : (collapsed ? '&#10094;' : '&#10095;');
    btn.title = collapsed ? 'Show the timeline & control panel' : 'Hide the panel (map only)';
}
window.toggleDetailSidebar = function () {
    var lay = document.getElementById('detail-layout');
    if (!lay) return;
    lay.classList.toggle('side-collapsed');
    try { localStorage.setItem('ga-detail-side', lay.classList.contains('side-collapsed') ? 'collapsed' : 'open'); } catch (e) {}
    _gaDetailSideSync();
    setTimeout(function () {
        if (detailMap) { try { detailMap.invalidateSize(); } catch (e) {} }
        window.dispatchEvent(new Event('resize'));   // Plotly responsive charts re-fit the side panel
        _gaStripDraw();
        _gaRecenter();   // keep the storm out from under the panel that just opened
    }, 60);
};
document.addEventListener('DOMContentLoaded', function () {
    var lay = document.getElementById('detail-layout');
    var pref = null;
    try { pref = localStorage.getItem('ga-detail-side'); } catch (e) {}
    // Phones start map-only (the drawer is a bottom sheet there); desktop starts open.
    if (lay && pref !== 'open') lay.classList.add('side-collapsed');   // map first: the drawer opens when a tool needs it
    _gaDetailSideSync();
    window.addEventListener('resize', _gaDetailSideSync);
});

window.switchTab = function (tabName) {
    _ga('ga_switch_tab', { tab_name: tabName });
    // If switching to detail without a selected storm, redirect through viewStormDetail
    if (tabName === 'detail' && !selectedStorm) {
        showToast('Select a storm first, then click "View Detail"');
        return;
    }

    // Update buttons
    document.querySelectorAll('.ga-tab').forEach(function (btn) {
        var isTarget = btn.getAttribute('data-tab') === tabName;
        btn.classList.toggle('active', isTarget);
        btn.setAttribute('aria-selected', isTarget ? 'true' : 'false');
    });
    // Phones: the tab strip scrolls sideways and GHOST Reanalysis starts
    // off-screen, so bring the active tab into view (horizontally only: the
    // page itself never moves). Instant, after this task's layout changes;
    // setTimeout rather than requestAnimationFrame / smooth scrolling, which
    // never run in a background tab.
    setTimeout(function () {
        var onTab = document.querySelector('.ga-tab.active');
        var strip = onTab && onTab.parentElement;
        if (!strip || strip.scrollWidth <= strip.clientWidth) return;
        var l = onTab.getBoundingClientRect().left - strip.getBoundingClientRect().left + strip.scrollLeft;
        if (l < strip.scrollLeft || l + onTab.offsetWidth > strip.scrollLeft + strip.clientWidth) {
            strip.scrollLeft = Math.max(0, l - 12);
        }
    }, 0);
    // Update panels
    document.querySelectorAll('.ga-tab-content').forEach(function (panel) {
        panel.classList.toggle('active', panel.id === 'tab-' + tabName);
    });
    if (tabName === 'detail') _gaDetailFit();
    // Lazy-init
    if (tabName === 'browser' && stormMap) {
        setTimeout(function () { stormMap.invalidateSize(); }, 100);
    }
    if (tabName === 'detail') {
        // If we already have a storm loaded but just switched tabs, re-render
        if (detailMap) {
            setTimeout(function () { detailMap.invalidateSize(); }, 100);
        } else if (selectedStorm) {
            renderStormDetail(selectedStorm);
        }
    }
    if (tabName === 'compare') {
        renderCompareView();
        if (compareMap) {
            setTimeout(function () { compareMap.invalidateSize(); }, 100);
        }
    }
    // GHOST Reanalysis lives in global_archive_ghostra.js and boots on first
    // activation. It reads allTracks/allStorms from this file, so it must not
    // run before the storm database has loaded — hence activation-time, not
    // load-time, init.
    if (tabName === 'reanalysis' && typeof activateGhostRAView === 'function') {
        activateGhostRAView();
    }
    // SEAR (global_archive_sear.js) boots the same way, on first activation.
    if (tabName === 'sear' && typeof activateSearView === 'function') {
        activateSearView();
    }
    // Environment tab is a launch card to climatology_globe.html — no
    // dynamic boot needed (the engine lives on its own page so the
    // vendored GC-ATLAS engine can run un-scoped).
    updateHashSilently();
};

// ══════════════════════════════════════════════════════════════
//  DATA LOADING
// ══════════════════════════════════════════════════════════════

function loadData() {
    var loadingEl = document.getElementById('map-loading');

    // Show loading indicator on map
    var mapEl = document.getElementById('browser-map');
    if (mapEl) {
        var loader = document.createElement('div');
        loader.id = 'ga-map-loader';
        loader.style.cssText = 'position:absolute;top:50%;left:50%;transform:translate(-50%,-50%);z-index:1000;text-align:center;color:#8b9ec2;font-size:14px;font-family:DM Sans,sans-serif;';
        loader.innerHTML = '<div class="tc-spinner tc-spinner--lg tc-spinner--block"></div>Loading storm database\u2026';
        mapEl.style.position = 'relative';
        mapEl.appendChild(loader);
    }

    // Load storms metadata
    fetch(STORMS_JSON)
        .then(function (r) { return r.json(); })
        .then(function (data) {
            allStorms = data.storms || [];
            filteredStorms = allStorms.slice();
            // the list opens in its default order (Sort: Newest)
            filteredStorms.sort(function (a, b) { return (b.year || 0) - (a.year || 0) || _sbDateCmp(b, a); });

            // Update header stats
            var meta = data.metadata || {};
            document.getElementById('stat-storms').textContent = (meta.total_storms || allStorms.length).toLocaleString();
            // The newest season can be next year's (a Southern Hemisphere season is
            // numbered by the year it ends in); the range stops at the current year.
            document.getElementById('stat-years').textContent = meta.year_range
                ? meta.year_range[0] + '–' + Math.min(meta.year_range[1], new Date().getUTCFullYear()) : '';
            document.getElementById('stat-basins').textContent = Object.keys(meta.basin_counts || BASIN_NAMES).length;
            document.getElementById('total-count').textContent = allStorms.length.toLocaleString();
            document.getElementById('filtered-count').textContent = allStorms.length.toLocaleString();

            initBrowserMap();
            if (mapViewMode === 'tracks') {
                renderTracks(filteredStorms);
            } else {
                renderMarkers(filteredStorms);
            }
            if (loadingEl) loadingEl.style.display = 'none';
            _sbAfterFilter('');

            var _loader = document.getElementById('ga-map-loader');
            if (_loader) _loader.remove();

            showToast('Loaded ' + allStorms.length.toLocaleString() + ' storms');
        })
        .catch(function (err) {
            console.error('Failed to load storms:', err);
            if (loadingEl) loadingEl.innerHTML = '<span style="color:#f87171;">Failed to load storm data. Check console.</span>';
            var _loader = document.getElementById('ga-map-loader');
            if (_loader) _loader.innerHTML = '<div style="color:#ef4444;font-size:14px;">' + _icon('alert') + ' Could not load storm data. Try refreshing.</div>';
        });

    // Load track data — try chunked manifest first, fall back to single file.
    // Each chunk is rendered incrementally as it arrives so the user sees
    // partial tracks instead of waiting for both chunks.
    showToast('Loading track data...');
    fetch(TRACKS_MANIFEST)
        .then(function (r) {
            if (!r.ok) throw new Error('No manifest');
            return r.json();
        })
        .then(function (manifest) {
            var chunks = manifest.chunks || [];
            console.log('Loading ' + chunks.length + ' track chunks...');

            var loaded = 0;
            var _renderTimer = null;
            // Coalesce re-renders: if both chunks land within ~150 ms,
            // we only paint once.
            function _scheduleRender() {
                if (_renderTimer) return;
                _renderTimer = setTimeout(function () {
                    _renderTimer = null;
                    if (mapViewMode === 'tracks' && filteredStorms.length) {
                        renderTracks(filteredStorms);
                    }
                    _sbRenderList(false);   // rows gain their intensity sparklines
                }, 150);
            }

            return Promise.all(chunks.map(function (chunkFile) {
                // Packed copy of the chunk (a quarter of the bytes), rebuilt
                // into the same per-fix objects by tc_tracks.js.
                return (window.TCTracks
                        ? TCTracks.fetchChunk(chunkFile, DATA_VER)
                        : fetch(chunkFile + '?' + DATA_VER).then(function (r) { return r.json(); }))
                    .then(function (chunk) {
                        Object.keys(chunk).forEach(function (sid) {
                            allTracks[sid] = chunk[sid];
                        });
                        loaded += 1;
                        _scheduleRender();
                        if (loaded === chunks.length) {
                            var n = Object.keys(allTracks).length;
                            _cmpTracksArrived();
                            _tracksLoadedFinal();
                            console.log('Loaded tracks for ' + n + ' storms from chunks');
                            showToast('Track data ready — ' + n.toLocaleString() + ' storm tracks');
                        }
                    });
            }));
        })
        .catch(function (manifestErr) {
            // Fallback: try loading single combined file
            console.log('Manifest not found, trying single file...');
            fetch(TRACKS_JSON_FALLBACK)
                .then(function (r) { return r.json(); })
                .then(function (data) {
                    allTracks = data;
                    _cmpTracksArrived();
                    _tracksLoadedFinal();
                    var n = Object.keys(data).length;
                    console.log('Loaded tracks for ' + n + ' storms (single file)');
                    showToast('Track data ready — ' + n.toLocaleString() + ' storm tracks');
                    if (mapViewMode === 'tracks' && filteredStorms.length) {
                        renderTracks(filteredStorms);
                    }
                    _sbRenderList(false);
                })
                .catch(function (err) {
                    console.warn('Track data not loaded:', err);
                    showToast('Track data failed to load — storm details unavailable');
                });
        });

    // intensity_changes.json + per-basin climatology charts moved to
    // tc_climatology.html (lazy-fetched there on first modal open).
}

// ══════════════════════════════════════════════════════════════
//  STORM BROWSER TAB
// ══════════════════════════════════════════════════════════════

function initBrowserMap() {
    if (stormMap) return;

    stormMap = L.map('storm-map', {
        center: [20, -20],
        zoom: 2,
        zoomControl: true,
        worldCopyJump: true,
        // Continuous fractional zoom (no integer-level tiering), native wheel
        zoomSnap: 0,
        zoomDelta: 0.5
    });

    L.tileLayer('https://{s}.basemaps.cartocdn.com/light_all/{z}/{x}/{y}{r}.png', {
        attribution: '&copy; <a href="https://carto.com/">CARTO</a>',
        subdomains: 'abcd',
        maxZoom: 12
    }).addTo(stormMap);

    markerCluster = L.markerClusterGroup({
        maxClusterRadius: 40,
        spiderfyOnMaxZoom: true,
        showCoverageOnHover: false,
        zoomToBoundsOnClick: true,
        disableClusteringAtZoom: 8
    });
    trackLayer = L.layerGroup().addTo(stormMap);

    // Canvas renderer + layer for track view
    trackCanvasRenderer = L.canvas({ padding: 0.5 });
    trackViewLayer = L.layerGroup();

    // Default view: tracks (clusters ready but not added to map)
    if (mapViewMode === 'tracks') {
        stormMap.addLayer(trackViewLayer);
    } else {
        stormMap.addLayer(markerCluster);
    }

    // The Saffir-Simpson key is static HTML (#sb-legend, bottom-left of the
    // map wrap) rather than a map control: a 7-row control in the bottom-right
    // corner sat on top of the basemap attribution.

    // Hover highlight for the results list (_sbHoverTrack): a casing line and
    // one colored line, drawn when a row is hovered and cleared on leave.
    _sbHoverLayer = L.layerGroup().addTo(stormMap);

    // Open on every basin at once instead of a fixed Atlantic/Africa view.
    _fitStormsOnMap(allStorms, { animate: false });

    // Cursor lat/lon readout (bottom-left) — a coordinate reference for
    // reading genesis or LMI positions off the map. Stays hidden until
    // the first mousemove, so touch devices simply never show it.
    // Bound to the container's DOM events, NOT the map's mousemove/mouseout:
    // with the 13k-track canvas pane sitting over the GL canvas, the map
    // fires a mouseout on every internal layer crossing, which re-hid the
    // readout on the same pointer move that showed it. The container's
    // mouseleave only fires when the cursor truly exits the map.
    var llReadout = document.createElement('div');
    llReadout.className = 'ga-latlon-readout';
    llReadout.style.display = 'none';
    var llMapEl = stormMap.getContainer();
    llMapEl.appendChild(llReadout);
    llMapEl.addEventListener('mousemove', function (ev) {
        var rect = llMapEl.getBoundingClientRect();
        var ll = stormMap.containerPointToLatLng(
            [ev.clientX - rect.left, ev.clientY - rect.top]);
        if (!ll) return;
        llReadout.textContent = _fmtLL(ll.lat, ll.lng);
        llReadout.style.display = '';
    });
    llMapEl.addEventListener('mouseleave', function () {
        llReadout.style.display = 'none';
    });

    // (Microwave passes overlay deliberately NOT mounted on Global Archive
    // — that layer is a real-time feature with a rolling 48-hour window,
    // not relevant to a historical archive of TCs going back to 1842.
    // The MW control still lives on the Real-Time Monitor page.)
}

// "23.1°N 75.1°W" — normalizes longitudes wrapped past the antimeridian.
function _fmtLL(lat, lon) {
    while (lon > 180) lon -= 360;
    while (lon < -180) lon += 360;
    return Math.abs(lat).toFixed(1) + '°' + (lat < 0 ? 'S' : 'N') + ' '
        + Math.abs(lon).toFixed(1) + '°' + (lon < 0 ? 'W' : 'E');
}

function renderMarkers(storms) {
    if (!markerCluster) return;
    markerCluster.clearLayers();
    allMarkerMap = {};
    trackLayer.clearLayers();

    storms.forEach(function (s) {
        if (!s.genesis_lat || !s.genesis_lon) return;

        var color = getIntensityColor(s.peak_wind_kt);
        var icon = L.divIcon({
            className: 'custom-div-icon',
            html: '<div class="custom-marker" style="background-color:' + color + ';width:14px;height:14px;box-shadow:0 0 6px ' + color + '40;"></div>',
            iconSize: [14, 14],
            iconAnchor: [7, 7]
        });

        var marker = L.marker([s.genesis_lat, s.genesis_lon], { icon: icon });
        marker.stormData = s;

        var cat = getIntensityCategory(s.peak_wind_kt);
        var popupHtml =
            '<div style="min-width:180px;">' +
            '<div style="font-weight:600;font-size:14px;margin-bottom:4px;">' + (s.name || 'UNNAMED') +
            ' <span class="intensity-badge" style="background:' + color + ';font-size:10px;padding:1px 6px;">' + cat + '</span></div>' +
            '<div style="font-size:12px;color:var(--slate);margin-bottom:6px;">' + seasonLabel(s) + ' &middot; ' + (BASIN_NAMES[s.basin] || s.basin) + '</div>' +
            '<div style="font-size:12px;"><b>Peak:</b> ' + (s.peak_wind_kt || '?') + ' kt &middot; ' + (s.min_pres_hpa || '?') + ' hPa</div>' +
            '<div style="font-size:12px;"><b>ACE:</b> ' + (s.ace || 0).toFixed(1) + '</div>' +
            '<div style="margin-top:8px;text-align:center;">' +
            '<button onclick="selectStormFromPopup(\'' + s.sid + '\')" style="background:linear-gradient(135deg,#2e7dff,#00d4ff);color:#fff;border:none;border-radius:4px;padding:4px 14px;font-size:12px;font-weight:600;cursor:pointer;font-family:DM Sans,sans-serif;">View Detail</button>' +
            '</div></div>';

        marker.bindPopup(popupHtml, {
            maxWidth: 280,
            minWidth: 200,
            autoPan: true,
            closeButton: true
        });

        marker.on('click', function () {
            selectStorm(s);
        });

        allMarkerMap[s.sid] = marker;
        markerCluster.addLayer(marker);
    });

    document.getElementById('filtered-count').textContent = storms.length.toLocaleString();
}

// ── Track view rendering ─────────────────────────────────────

function renderTracks(storms) {
    if (!trackViewLayer) return;
    trackViewLayer.clearLayers();

    // Genesis/LMI dot toggles: either, both, or neither. The ≤3000-storm
    // cap keeps the canvas responsive with the full 13k-storm archive.
    var genChk = document.getElementById('toggle-genesis-dots');
    var lmiChk = document.getElementById('toggle-lmi-dots');
    var wantGenesis = !genChk || genChk.checked;
    var wantLmi = !lmiChk || lmiChk.checked;
    var showMarkers = storms.length <= 3000 && (wantGenesis || wantLmi);

    storms.forEach(function (s) {
        var track = allTracks[s.sid];
        if (!track || track.length < 2) return;

        // Collect valid points
        var pts = [];
        for (var i = 0; i < track.length; i++) {
            var p = track[i];
            if (p.la != null && p.lo != null) pts.push(p);
        }
        if (pts.length < 2) return;

        // Walk points and batch consecutive same-color segments into polylines
        // Each segment is colored by the LOCAL intensity at that point
        var segColor = _isTCNature(pts[0].n) ? getIntensityColor(pts[0].w) : '#6b7280';
        var segIsTC = _isTCNature(pts[0].n);
        var runCoords = [[pts[0].la, pts[0].lo]];

        for (var j = 1; j < pts.length; j++) {
            var p = pts[j];
            var isTC = _isTCNature(p.n);
            var ptColor = isTC ? getIntensityColor(p.w) : '#6b7280';

            if (ptColor !== segColor || isTC !== segIsTC) {
                // Color or phase changed — flush current run
                if (runCoords.length >= 2) {
                    _addTrackPolyline(runCoords, segIsTC, segColor, s);
                }
                // Start new run (include overlap point for continuity)
                runCoords = [[pts[j - 1].la, pts[j - 1].lo]];
                segColor = ptColor;
                segIsTC = isTC;
            }
            runCoords.push([p.la, p.lo]);
        }
        // Flush final run
        if (runCoords.length >= 2) {
            _addTrackPolyline(runCoords, segIsTC, segColor, s);
        }

        // Genesis marker
        if (showMarkers && wantGenesis) {
            var gen = _trackGenesisPoint(track);
            if (gen) {
                L.circleMarker([gen.la, gen.lo], {
                    renderer: trackCanvasRenderer,
                    radius: 3, color: '#fff', weight: 1,
                    fillColor: '#60a5fa', fillOpacity: 0.9, opacity: 0.8
                }).bindTooltip((s.name || 'UNNAMED') + ' ' + seasonLabel(s) + ' genesis · '
                        + _fmtLL(gen.la, gen.lo), { className: 'ga-tooltip' })
                 .on('click', function () { selectStorm(s); })
                 .addTo(trackViewLayer);
            }
        }

        // LMI marker
        if (showMarkers && wantLmi) {
            var lmiPt = null, lmiW = -1;
            for (var k = 0; k < pts.length; k++) {
                if (pts[k].w != null && pts[k].w > lmiW) { lmiW = pts[k].w; lmiPt = pts[k]; }
            }
            if (lmiPt && lmiW > 0) {
                L.circleMarker([lmiPt.la, lmiPt.lo], {
                    renderer: trackCanvasRenderer,
                    radius: 4, color: '#fff', weight: 1.5,
                    fillColor: getIntensityColor(lmiW), fillOpacity: 0.9, opacity: 0.9
                }).bindTooltip((s.name || 'UNNAMED') + ' ' + seasonLabel(s) + ' LMI: ' + lmiW + ' kt · '
                        + _fmtLL(lmiPt.la, lmiPt.lo), { className: 'ga-tooltip' })
                 .on('click', function () { selectStorm(s); })
                 .addTo(trackViewLayer);
            }
        }
    });

    document.getElementById('filtered-count').textContent = storms.length.toLocaleString();
}

function _addTrackPolyline(coords, isTC, segColor, storm) {
    var opts = {
        renderer: trackCanvasRenderer,
        interactive: true
    };
    if (isTC) {
        opts.color = segColor;
        opts.weight = 1.8;
        opts.opacity = 0.6;
    } else {
        opts.color = '#6b7280';
        opts.weight = 0.8;
        opts.opacity = 0.25;
        opts.dashArray = '4,3';
    }
    var line = L.polyline(coords, opts);
    var cat = getIntensityCategory(storm.peak_wind_kt);
    line.bindTooltip(
        (storm.name || 'UNNAMED') + ' (' + seasonLabel(storm) + ') ' + cat + ' · ' +
        (storm.peak_wind_kt || '?') + ' kt · ACE ' + (storm.ace || 0).toFixed(1),
        { sticky: true, className: 'ga-tooltip' }
    );
    line.on('click', function () { selectStorm(storm); });
    line.on('mouseover', function () {
        if (isTC) this.setStyle({ weight: 3.5, opacity: 1 });
    });
    line.on('mouseout', function () {
        if (isTC) this.setStyle({ weight: 1.8, opacity: 0.6 });
    });
    line.addTo(trackViewLayer);
}

window.onDotToggleChange = function () {
    _ga('ga_dot_toggle', {});
    if (mapViewMode === 'tracks') renderTracks(filteredStorms);
};

window.setMapView = function (mode) {
    if (mapViewMode !== mode) _ga('ga_map_view_change', { mode: mode });
    mapViewMode = mode;
    // Update toggle buttons
    document.querySelectorAll('.view-toggle-btn').forEach(function (btn) {
        btn.classList.toggle('active', btn.getAttribute('data-view') === mode);
    });
    if (mode === 'cluster') {
        if (trackViewLayer) stormMap.removeLayer(trackViewLayer);
        stormMap.addLayer(markerCluster);
        renderMarkers(filteredStorms);
    } else {
        stormMap.removeLayer(markerCluster);
        stormMap.addLayer(trackViewLayer);
        renderTracks(filteredStorms);
    }
};

// ── Storm selection ──────────────────────────────────────────

function selectStorm(storm) {
    _ga('ga_select_storm', { sid: storm.sid, storm_name: storm.name, year: storm.year, basin: storm.basin, peak_wind_kt: storm.peak_wind_kt });
    selectedStorm = storm;

    var color = getIntensityColor(storm.peak_wind_kt);
    var cat = getIntensityCategory(storm.peak_wind_kt);

    // The one selected-storm card (floating on the map)
    _showMapStormCard(storm, color, cat);

    // Mark (and reveal) the storm's row in the results list
    _sbSetSelected(storm.sid, true);
    _sbHoverTrack(null);

    // Show track on map if available
    showTrackOnBrowserMap(storm.sid);

    // Early IR metadata prefetch — kick off the metadata request now
    // so it's already cached when the user opens the detail panel.
    // IMPORTANT: For MergIR/GridSat-eligible storms (year >= 2000), we MUST
    // have track data to send with the request.  Without it, the server falls
    // back to HURSAT and caches that result, poisoning all subsequent requests
    // for this SID (including frame requests).  Skip prefetch if tracks aren't
    // loaded yet — the detail view will fetch properly when opened.
    var hasIR = stormHasIR(storm);
    // GridSat starts in 1980 and, like MergIR, needs track positions to build
    // the frame list.  Prefetching without a track makes the server return an
    // uncached HURSAT fallback that we would then pin in irMetaPrefetchCache.
    var needsTrack = storm.year >= 1980;
    var track = allTracks[storm.sid] || [];
    if (hasIR && !irMetaPrefetchCache[storm.sid] && (!needsTrack || track.length > 0)) {
        var trackP = track.length > 0 ? '&track=' + encodeURIComponent(JSON.stringify(track)) : '';
        var lonP = storm.lmi_lon != null ? '&storm_lon=' + storm.lmi_lon : '';
        var prefetchUrl = API_BASE + '/global/ir/meta?sid=' + encodeURIComponent(storm.sid) + trackP + lonP;
        fetch(prefetchUrl)
            .then(function (r) { return r.ok ? r.json() : null; })
            .then(function (meta) {
                if (meta && meta.available && meta.n_frames > 0) {
                    irMetaPrefetchCache[storm.sid] = meta;
                    // Also prefetch the first frame so display is near-instant
                    var source = meta.source || 'hursat';
                    var frameUrl;
                    var irCacheVer = 'v5';  // bumped: raw Tb uint8 for client-side colormap rendering
                    if ((source === 'mergir' || source === 'gridsat') && meta.frames && meta.frames[0]) {
                        var fi = meta.frames[0];
                        frameUrl = API_BASE + '/global/ir/frame?sid=' + encodeURIComponent(storm.sid) +
                            '&frame_idx=0&lat=' + fi.lat + '&lon=' + fi.lon + '&_v=' + irCacheVer;
                    } else {
                        frameUrl = API_BASE + '/global/hursat/frame?sid=' + encodeURIComponent(storm.sid) + '&frame_idx=0&_v=' + irCacheVer;
                    }
                    fetch(frameUrl)
                        .then(function (r) { return r.ok ? r.json() : null; })
                        .then(function (data) {
                            if (data) irFirstFrameCache[storm.sid] = data;
                        })
                        .catch(function () {});
                }
            })
            .catch(function () {});
    }
}

function _showMapStormCard(storm, color, cat) {
    var mc = document.getElementById('map-storm-card');
    if (!mc) return;
    document.getElementById('map-card-name').textContent = _titleName(storm.name);
    var badge = document.getElementById('map-card-badge');
    badge.textContent = cat === 'Unknown' ? '—' : cat;
    badge.style.background = color;
    badge.title = SAFFIR_SIMPSON_TIP;
    var span = storm.start_date ? TCTime.span(storm.start_date, storm.end_date, { year: true }) : String(storm.year);
    document.getElementById('map-card-sub').textContent =
        (BASIN_NAMES[storm.basin] || storm.basin) + ' · ' + span;
    document.getElementById('map-card-wind').textContent = storm.peak_wind_kt ? storm.peak_wind_kt + ' kt' : '—';
    document.getElementById('map-card-pres').textContent = storm.min_pres_hpa ? storm.min_pres_hpa + ' hPa' : '—';
    document.getElementById('map-card-ace').textContent = (storm.ace || 0).toFixed(1);
    document.getElementById('map-card-dur').textContent = _tcDuration(allTracks[storm.sid] || []) || '—';

    // What else exists for this storm, as small tags under the numbers
    var tags = [];
    tags.push(stormHasIR(storm)
        ? '<span class="sb-tag sb-tag-ok" title="Animated IR imagery in Storm Detail: MergIR (1998+), GridSat-B1 (1980+) or HURSAT-B1 (1978–2015)">IR imagery</span>'
        : '<span class="sb-tag sb-tag-off" title="No archived IR imagery before 1978">No IR imagery</span>');
    var rk = (storm.name || '').toUpperCase() + '_' + storm.year;
    var re = tcRadarLookup && tcRadarLookup[rk];
    if (re) {
        tags.push('<span class="sb-tag sb-tag-radar" title="Airborne Doppler radar analyses in TC-RADAR">' + _icon('radio') +
            re.n + ' TC-RADAR ' + (re.n === 1 ? 'analysis' : 'analyses') + '</span>');
    }
    if (storm.ri_24h != null && storm.ri_24h >= 30) {
        tags.push('<span class="sb-tag sb-tag-ri" title="Largest 24-h increase in best-track wind (rapid intensification is ≥30 kt in 24 h)">RI +' +
            Math.round(storm.ri_24h) + ' kt/24 h</span>');
    }
    document.getElementById('map-card-tags').innerHTML = tags.join('');
    mc.style.display = '';
}

// IBTrACS names are upper case ("KATRINA"); the list and card read better in
// title case, with each part of a hyphenated or multi-word name capitalized
// ("IN-FA" → "In-Fa"). The placeholder names all read "Unnamed".
function _titleName(n) {
    if (!n || n === 'UNNAMED' || n === 'NOT_NAMED' || n === 'NOT NAMED') return 'Unnamed';
    return n.toLowerCase().replace(/(^|[\s\-'(])([a-z])/g, function (m, a, b) { return a + b.toUpperCase(); });
}

// Full deselect: clear the highlighted track, hide the storm card, and fly
// back to the view the user was browsing before selecting.
window.dismissMapStormCard = function () {
    var mc = document.getElementById('map-storm-card');
    if (mc) mc.style.display = 'none';
    if (trackLayer) trackLayer.clearLayers();
    selectedStorm = null;
    _sbSetSelected(null);
    if (_preSelectView && stormMap) {
        stormMap.flyTo(_preSelectView.center, _preSelectView.zoom);
    }
    _preSelectView = null;
};

window.addSelectedToCompare = function () {
    if (selectedStorm) addToCompare(selectedStorm);
};

window.selectStormFromPopup = function (sid) {
    var storm = allStorms.find(function (s) { return s.sid === sid; });
    if (storm) {
        selectStorm(storm);
        viewStormDetail();
    }
};

// Map view (center/zoom) captured when a storm gets selected, so
// deselecting can return to where the user was browsing. Captured only
// once per selection session — hopping storm-to-storm keeps the ORIGINAL
// browse view as the restore target.
var _preSelectView = null;

function showTrackOnBrowserMap(sid) {
    if (!trackLayer) return;
    trackLayer.clearLayers();

    var track = allTracks[sid];
    if (!track || track.length < 2) return;

    if (!_preSelectView && stormMap) {
        _preSelectView = { center: stormMap.getCenter(), zoom: stormMap.getZoom() };
    }

    var pts = track.filter(function (p) { return p.la != null && p.lo != null; });
    if (pts.length < 2) return;

    // A casing under the whole track so the selected storm stands out from
    // the 13k-track background, then one line per run of same-color points
    // (it used to be one GL layer per 6-hourly segment, ~100 per storm).
    var all = pts.map(function (p) { return [p.la, p.lo]; });
    trackLayer.addLayer(L.polyline(all, { color: _sbCasingColor(), weight: 7, opacity: 0.9 }));
    var runColor = getIntensityColor(pts[1].w), run = [all[0]];
    for (var i = 1; i < pts.length; i++) {
        var c = getIntensityColor(pts[i].w);
        if (c !== runColor && run.length >= 2) {
            trackLayer.addLayer(L.polyline(run, { color: runColor, weight: 3.5, opacity: 1 }));
            run = [all[i - 1]];
        }
        runColor = c;
        run.push(all[i]);
    }
    if (run.length >= 2) trackLayer.addLayer(L.polyline(run, { color: runColor, weight: 3.5, opacity: 1 }));
    // genesis and lifetime-max points
    var lmi = null;
    pts.forEach(function (p) { if (p.w != null && (!lmi || p.w > lmi.w)) lmi = p; });
    trackLayer.addLayer(L.circleMarker([pts[0].la, pts[0].lo], {
        radius: 4.5, color: '#fff', weight: 1.5, fillColor: '#60a5fa', fillOpacity: 1 }));
    if (lmi) trackLayer.addLayer(L.circleMarker([lmi.la, lmi.lo], {
        radius: 6, color: '#fff', weight: 2, fillColor: getIntensityColor(lmi.w), fillOpacity: 1 }));

    // Fit the track into the part of the map the storm card does not cover
    var lats = pts.map(function (p) { return p.la; });
    var lons = pts.map(function (p) { return p.lo; });
    stormMap.fitBounds([
        [Math.min.apply(null, lats) - 1, Math.min.apply(null, lons) - 1],
        [Math.max.apply(null, lats) + 1, Math.max.apply(null, lons) + 1]
    ], { padding: _sbMapPadding(), maxZoom: 7 });
}

// Padding for fitBounds on the browser map: clear of the floating storm card
// (top-left on desktop, bottom on phones) and the map controls.
function _sbMapPadding() {
    var phone = window.matchMedia && window.matchMedia('(max-width: 768px)').matches;
    var mc = document.getElementById('map-storm-card');
    var cardW = (mc && mc.offsetWidth) || 300, cardH = (mc && mc.offsetHeight) || 230;
    return phone ? { top: 56, bottom: Math.min(cardH + 24, 260), left: 24, right: 24 }
                 : { top: 60, bottom: 50, left: cardW + 40, right: 40 };
}

// The casing/halo under highlighted tracks follows the basemap: white on the
// light CARTO tiles, near-black on the dark ones.
function _sbCasingColor() {
    return document.documentElement.getAttribute('data-theme') === 'dark' ? '#05080d' : '#ffffff';
}

// ── Filtering ────────────────────────────────────────────────

// The chip queries are scoped to the Storm Browser's own groups. They used
// to run over every .basin-chip on the page, so after the GHOST Reanalysis
// tab had drawn its AL/CP/EP/WP chips (also .basin-chip, also data-basin), a
// click here swept their "active" state into activeBasins — EP and WP got
// filtered in without being picked — and "All" cleared those other tabs'
// chips (and the Compare search's) as a side effect.
function _browserChips(groupId, cls) {
    var g = document.getElementById(groupId);
    return g ? Array.prototype.slice.call(g.querySelectorAll('.' + cls)) : [];
}

window.toggleBasin = function (btn) {
    var basin = btn.getAttribute('data-basin');
    var chips = _browserChips('basin-chips', 'basin-chip');
    var allChip = chips.filter(function (c) { return c.getAttribute('data-basin') === 'ALL'; })[0];

    if (basin === 'ALL') {
        // Reset all to inactive, set ALL to active
        chips.forEach(function (c) { c.classList.remove('active'); });
        btn.classList.add('active');
        activeBasins = ['ALL'];
    } else {
        // Deactivate ALL, toggle this basin
        if (allChip) allChip.classList.remove('active');
        btn.classList.toggle('active');

        activeBasins = [];
        chips.forEach(function (c) {
            var b = c.getAttribute('data-basin');
            if (b !== 'ALL' && c.classList.contains('active')) activeBasins.push(b);
        });

        // If none selected, revert to ALL
        if (activeBasins.length === 0) {
            if (allChip) allChip.classList.add('active');
            activeBasins = ['ALL'];
        }
    }
    onFilterChange();
    updateHashSilently();
};

window.toggleMonth = function (btn) {
    var month = btn.getAttribute('data-month');
    var chips = _browserChips('month-chips', 'month-chip');
    var allChip = chips.filter(function (c) { return c.getAttribute('data-month') === 'ALL'; })[0];

    if (month === 'ALL') {
        chips.forEach(function (c) { c.classList.remove('active'); });
        btn.classList.add('active');
        activeMonths = ['ALL'];
    } else {
        if (allChip) allChip.classList.remove('active');
        btn.classList.toggle('active');

        activeMonths = [];
        chips.forEach(function (c) {
            var m = c.getAttribute('data-month');
            if (m !== 'ALL' && c.classList.contains('active')) activeMonths.push(parseInt(m, 10));
        });

        if (activeMonths.length === 0) {
            if (allChip) allChip.classList.add('active');
            activeMonths = ['ALL'];
        }
    }
    onFilterChange();
};

// Set of calendar months (1-12) the storm was active in, walked from
// start_date to end_date so multi-month storms match every month they
// touched. Dates are 'YYYY-MM-DD' strings — slice the month out rather
// than Date-parse to avoid timezone off-by-one at month boundaries.
// Cached per storm: applyFilters runs on every filter keystroke.
function _stormActiveMonths(s) {
    if (s._months) return s._months;
    var months = {};
    var sd = s.start_date, ed = s.end_date || s.start_date;
    if (sd && sd.length >= 7) {
        var y0 = parseInt(sd.slice(0, 4), 10), m0 = parseInt(sd.slice(5, 7), 10);
        var y1 = y0, m1 = m0;
        if (ed && ed.length >= 7) {
            y1 = parseInt(ed.slice(0, 4), 10);
            m1 = parseInt(ed.slice(5, 7), 10);
        }
        var span = (y1 - y0) * 12 + (m1 - m0);
        // Clamp: a bad end_date shouldn't flag all 12 months
        if (span < 0) span = 0;
        if (span > 11) span = 11;
        for (var i = 0; i <= span; i++) {
            months[((m0 - 1 + i) % 12) + 1] = true;
        }
    }
    s._months = months;
    return months;
}

window.onFilterChange = function () {
    clearTimeout(filterDebounce);
    filterDebounce = setTimeout(applyFilters, 150);
};

window.onWindFilterChange = function () {
    var val = parseInt(document.getElementById('filter-wind-min').value) || 0;
    var label = document.getElementById('wind-min-label');
    label.textContent = val === 0 ? 'Any' : '\u2265 ' + val + ' kt (' + getIntensityCategory(val) + '+)';
    onFilterChange();
};

window.onAceFilterChange = function () {
    var val = parseFloat(document.getElementById('filter-ace-min').value) || 0;
    document.getElementById('ace-min-label').textContent = val === 0 ? 'Any' : '\u2265 ' + val.toFixed(0);
    onFilterChange();
};

window.onRIFilterChange = function () {
    var val = parseInt(document.getElementById('filter-ri-min').value) || 0;
    document.getElementById('ri-min-label').textContent = val === 0 ? 'Any' : '\u2265 ' + val + ' kt / 24 h';
    onFilterChange();
};

window.onRWFilterChange = function () {
    var val = parseInt(document.getElementById('filter-rw-max').value) || 0;
    document.getElementById('rw-max-label').textContent = val === 0 ? 'Any' : '\u2264 ' + val + ' kt / 24 h';
    onFilterChange();
};

function applyFilters() {
    _ga('ga_apply_filters', {});
    var nameQuery = (document.getElementById('filter-name').value || '').trim().toUpperCase();
    var yearMin = parseInt(document.getElementById('filter-year-min').value) || 0;
    var yearMax = parseInt(document.getElementById('filter-year-max').value) || 9999;
    var windMin = parseInt(document.getElementById('filter-wind-min').value) || 0;
    var aceMin = parseFloat(document.getElementById('filter-ace-min').value) || 0;
    var riMin = parseInt(document.getElementById('filter-ri-min').value) || 0;
    var rwMax = parseInt(document.getElementById('filter-rw-max').value) || 0;

    filteredStorms = allStorms.filter(function (s) {
        // Name filter
        if (nameQuery && (!s.name || s.name.toUpperCase().indexOf(nameQuery) === -1)) return false;
        // Basin filter
        if (activeBasins[0] !== 'ALL' && activeBasins.indexOf(s.basin) === -1) return false;
        // Year filter
        if (s.year < yearMin || s.year > yearMax) return false;
        // Month filter — match if the storm was active during ANY selected month
        if (activeMonths[0] !== 'ALL') {
            var mset = _stormActiveMonths(s);
            var mHit = false;
            for (var mi = 0; mi < activeMonths.length; mi++) {
                if (mset[activeMonths[mi]]) { mHit = true; break; }
            }
            if (!mHit) return false;
        }
        // Intensity filter
        if ((s.peak_wind_kt || 0) < windMin) return false;
        // ACE filter
        if (aceMin > 0 && (s.ace || 0) < aceMin) return false;
        // RI filter (only when threshold > 0)
        if (riMin > 0 && (s.ri_24h == null || s.ri_24h < riMin)) return false;
        // RW filter (only when threshold < 0)
        if (rwMax < 0 && (s.rw_24h == null || s.rw_24h > rwMax)) return false;
        return true;
    });

    // Sort
    var sortBy = document.getElementById('sort-by').value;
    var comparators = {
        // Newest/Oldest order by when the storm formed, not just its season
        // year, so the list reads chronologically within a year as well.
        'year-desc': function (a, b) { return (b.year || 0) - (a.year || 0) || _sbDateCmp(b, a); },
        'year-asc':  function (a, b) { return (a.year || 0) - (b.year || 0) || _sbDateCmp(a, b); },
        'wind-desc': function (a, b) { return (b.peak_wind_kt || 0) - (a.peak_wind_kt || 0); },
        'ri-desc':   function (a, b) { return (b.ri_24h || 0) - (a.ri_24h || 0); },
        'rw-desc':   function (a, b) { return (a.rw_24h || 0) - (b.rw_24h || 0); },
        'ace-desc':  function (a, b) { return (b.ace || 0) - (a.ace || 0); }
    };
    var cmp = comparators[sortBy];
    if (nameQuery) {
        // A name search ranks how well the name matches before the chosen
        // order: "Ian" lists the IANs first, then names that start with it
        // (Iana), then names that merely contain it (Vaianu, Dianne).
        var q = nameQuery;
        var qual = function (s) {
            var n = (s.name || '').toUpperCase();
            return n === q ? 0 : (n.indexOf(q) === 0 ? 1 : 2);
        };
        filteredStorms.sort(function (a, b) { return qual(a) - qual(b) || (cmp ? cmp(a, b) : 0); });
    } else if (cmp) {
        filteredStorms.sort(cmp);
    }

    // A selected storm that still matches stays selected (re-sorting the
    // list, or narrowing around it, should not drop it). One the new filters
    // exclude is cleared, track and card with it. The saved pre-selection view
    // is dropped WITHOUT restoring — the user changed filters, so wherever
    // they are now is the new context.
    _preSelectView = null;
    if (selectedStorm && filteredStorms.indexOf(selectedStorm) < 0) {
        selectedStorm = null;
        if (trackLayer) trackLayer.clearLayers();
        var mc = document.getElementById('map-storm-card');
        if (mc) mc.style.display = 'none';
    }

    if (mapViewMode === 'tracks') {
        renderTracks(filteredStorms);
    } else {
        renderMarkers(filteredStorms);
    }
    _sbAfterFilter(nameQuery);
}

window.resetFilters = function () {
    document.getElementById('filter-name').value = '';
    document.getElementById('filter-year-min').value = '';
    document.getElementById('filter-year-max').value = '';
    document.getElementById('filter-wind-min').value = 0;
    document.getElementById('wind-min-label').textContent = 'Any';
    document.getElementById('filter-ace-min').value = 0;
    document.getElementById('ace-min-label').textContent = 'Any';
    document.getElementById('filter-ri-min').value = 0;
    document.getElementById('ri-min-label').textContent = 'Any';
    document.getElementById('filter-rw-max').value = 0;
    document.getElementById('rw-max-label').textContent = 'Any';
    document.getElementById('sort-by').value = 'year-desc';
    _sbSyncYearSlider();

    _browserChips('basin-chips', 'basin-chip').forEach(function (c) {
        c.classList.toggle('active', c.getAttribute('data-basin') === 'ALL');
    });
    activeBasins = ['ALL'];

    _browserChips('month-chips', 'month-chip').forEach(function (c) {
        c.classList.toggle('active', c.getAttribute('data-month') === 'ALL');
    });
    activeMonths = ['ALL'];

    filteredStorms = allStorms.slice();
    filteredStorms.sort(function (a, b) { return (b.year || 0) - (a.year || 0) || _sbDateCmp(b, a); });
    if (mapViewMode === 'tracks') {
        renderTracks(filteredStorms);
    } else {
        renderMarkers(filteredStorms);
    }

    // Clear the selection
    var mc = document.getElementById('map-storm-card');
    if (mc) mc.style.display = 'none';
    selectedStorm = null;
    _preSelectView = null;
    if (trackLayer) trackLayer.clearLayers();
    _sbAfterFilter('');
    updateHashSilently();
};

// ══════════════════════════════════════════════════════════════
//  STORM BROWSER — results list, filter panel, map fitting
//  The list is the browser's index: every storm the filters keep, in the
//  chosen order. Before it existed the "Sort by" menu reordered nothing
//  visible and the only way to pick a storm was to find its track on the map.
// ══════════════════════════════════════════════════════════════

var SB_ROW_H = 60;            // px per list row (fixed: the list is virtualized)
var _sbSelSid = null;         // sid of the selected row
var _sbHoverSid = null;       // sid whose track is highlighted from the list
var _sbHoverLayer = null;     // L.layerGroup for that highlight
var _sbHoverTimer = null;
var _sbCursor = -1;           // keyboard cursor (index into filteredStorms)
var _sbLastFitQuery = null;   // name query the map was last auto-fitted to
var _sbWired = false;

function _sbEl() { return document.getElementById('sb-results'); }

// ISO 'YYYY-MM-DD' start dates compare as strings
function _sbDateCmp(a, b) {
    var x = a.start_date || '', y = b.start_date || '';
    return x < y ? -1 : (x > y ? 1 : 0);
}

// Short category key + color for a row's badge.
function _sbCat(s) {
    var k = getCatKey(s.peak_wind_kt);
    return { k: k === 'UN' ? '?' : k, c: SS_COLORS[k] || SS_COLORS.UN };
}

// Tiny wind-vs-time trace from the track (once the track chunks are in).
function _sbSpark(sid) {
    var t = allTracks && allTracks[sid];
    if (!t || t.length < 3) return '';
    var w = [], i, mx = 0;
    for (i = 0; i < t.length; i++) { var v = t[i].w; w.push(v == null ? null : v); if (v > mx) mx = v; }
    if (!mx) return '';
    var W = 46, H = 18, n = w.length, top = Math.max(mx, 64), d = '', pen = false;
    for (i = 0; i < n; i++) {
        if (w[i] == null) { pen = false; continue; }
        var x = (i / (n - 1)) * W, y = H - 1 - (w[i] / top) * (H - 2);
        d += (pen ? 'L' : 'M') + x.toFixed(1) + ' ' + y.toFixed(1);
        pen = true;
    }
    // the 64-kt (hurricane) line, so a glance tells which crossed it
    var y64 = (H - 1 - (64 / top) * (H - 2)).toFixed(1);
    return '<svg class="sb-spark" viewBox="0 0 ' + W + ' ' + H + '" aria-hidden="true">' +
        '<line x1="0" x2="' + W + '" y1="' + y64 + '" y2="' + y64 + '" class="sb-spark-64"/>' +
        '<path d="' + d + '" stroke="' + getIntensityColor(mx) + '"/></svg>';
}

// Right-hand number of a row follows the sort, so the column you ordered by
// is the one you read.
function _sbMetric(s, sortBy) {
    var kt = s.peak_wind_kt ? Math.round(s.peak_wind_kt) + ' kt' : '—';
    var hpa = s.min_pres_hpa ? Math.round(s.min_pres_hpa) + ' hPa' : '';
    if (sortBy === 'ace-desc') return ['ACE ' + (s.ace || 0).toFixed(1), kt];
    if (sortBy === 'ri-desc') return [s.ri_24h != null ? '+' + Math.round(s.ri_24h) + ' kt' : '—', 'in 24 h'];
    if (sortBy === 'rw-desc') return [s.rw_24h != null ? '−' + Math.abs(Math.round(s.rw_24h)) + ' kt' : '—', 'in 24 h'];
    return [kt, hpa];
}

function _sbRowHTML(s, i, sortBy) {
    var c = _sbCat(s), m = _sbMetric(s, sortBy);
    var dates = s.start_date ? TCTime.span(s.start_date, s.end_date) : '';
    return '<div class="sb-row' + (s.sid === _sbSelSid ? ' is-sel' : '') + (i === _sbCursor ? ' is-cur' : '') +
        '" role="option" aria-selected="' + (s.sid === _sbSelSid) + '" data-i="' + i + '" style="top:' + (i * SB_ROW_H) + 'px">' +
        '<span class="sb-cat" style="--c:' + c.c + '" title="Peak: ' + getIntensityCategory(s.peak_wind_kt) + '">' + c.k + '</span>' +
        '<span class="sb-row-main"><span class="sb-row-name">' + _escXml(_titleName(s.name)) + '</span>' +
        '<span class="sb-row-meta">' + seasonLabel(s) + ' · ' + s.basin + (dates ? ' · ' + dates : '') + '</span></span>' +
        _sbSpark(s.sid) +
        '<span class="sb-row-val"><b>' + m[0] + '</b><span>' + m[1] + '</span></span>' +
        '</div>';
}

// Virtualized render: only the rows in (and just around) the viewport exist.
var _sbRange = [-1, -1];
function _sbRenderList(resetScroll) {
    var el = _sbEl();
    if (!el) return;
    _sbWire();
    var n = filteredStorms.length;
    if (resetScroll) { el.scrollTop = 0; _sbCursor = -1; }
    if (!n) {
        el.innerHTML = '<div class="sb-empty">' + (allStorms.length
            ? 'No storms match these filters.<br><button type="button" class="sb-reset" onclick="resetFilters()">Reset all filters</button>'
            : 'Loading storms&hellip;') + '</div>';
        _sbRange = [-1, -1];
        return;
    }
    var vh = el.clientHeight || 600, top = el.scrollTop;
    var i0 = Math.max(0, Math.floor(top / SB_ROW_H) - 6);
    var i1 = Math.min(n, Math.ceil((top + vh) / SB_ROW_H) + 6);
    var sortBy = (document.getElementById('sort-by') || {}).value;
    var h = '<div class="sb-spacer" style="height:' + (n * SB_ROW_H) + 'px">';
    for (var i = i0; i < i1; i++) h += _sbRowHTML(filteredStorms[i], i, sortBy);
    el.innerHTML = h + '</div>';
    _sbRange = [i0, i1];
}

function _sbOnScroll() {
    var el = _sbEl();
    if (!el || !filteredStorms.length) return;
    var vh = el.clientHeight || 600, top = el.scrollTop;
    var need0 = Math.max(0, Math.floor(top / SB_ROW_H) - 2);
    var need1 = Math.min(filteredStorms.length, Math.ceil((top + vh) / SB_ROW_H) + 2);
    if (need0 < _sbRange[0] || need1 > _sbRange[1]) _sbRenderList(false);
}

function _sbWire() {
    if (_sbWired) return;
    var el = _sbEl();
    if (!el) return;
    _sbWired = true;
    el.addEventListener('scroll', _sbOnScroll, { passive: true });
    window.addEventListener('resize', function () { _sbRenderList(false); });
    function rowOf(e) {
        var r = e.target.closest ? e.target.closest('.sb-row') : null;
        return r ? filteredStorms[+r.getAttribute('data-i')] : null;
    }
    el.addEventListener('click', function (e) {
        var s = rowOf(e);
        if (!s) return;
        _sbCursor = filteredStorms.indexOf(s);
        selectStorm(s);
    });
    el.addEventListener('dblclick', function (e) {
        var s = rowOf(e);
        if (!s) return;
        if (selectedStorm !== s) selectStorm(s);
        viewStormDetail();
    });
    // Hover a row → its track lights up on the map (after a beat, so
    // sweeping the pointer down the list doesn't strobe the map).
    el.addEventListener('mouseover', function (e) {
        var s = rowOf(e);
        clearTimeout(_sbHoverTimer);
        if (!s || s.sid === _sbHoverSid) return;
        _sbHoverTimer = setTimeout(function () { _sbHoverTrack(s.sid); }, 90);
    });
    el.addEventListener('mouseleave', function () {
        clearTimeout(_sbHoverTimer);
        _sbHoverTrack(null);
    });
    // Arrow keys move through the list, Enter opens the storm
    el.addEventListener('keydown', function (e) {
        var n = filteredStorms.length;
        if (!n) return;
        if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
            e.preventDefault();
            var cur = _sbCursor >= 0 ? _sbCursor : (selectedStorm ? filteredStorms.indexOf(selectedStorm) : -1);
            cur = Math.max(0, Math.min(n - 1, cur + (e.key === 'ArrowDown' ? 1 : -1)));
            _sbCursor = cur;
            selectStorm(filteredStorms[cur]);
        } else if (e.key === 'Enter' && selectedStorm) {
            e.preventDefault();
            viewStormDetail();
        }
    });
}

// Mark the selected row and (optionally) scroll it into view.
function _sbSetSelected(sid, reveal) {
    _sbSelSid = sid;
    var el = _sbEl();
    if (!el) return;
    var idx = -1;
    if (sid) {
        for (var i = 0; i < filteredStorms.length; i++) {
            if (filteredStorms[i].sid === sid) { idx = i; break; }
        }
    }
    if (reveal && idx >= 0) {
        var top = idx * SB_ROW_H, vh = el.clientHeight;
        if (top < el.scrollTop || top + SB_ROW_H > el.scrollTop + vh) {
            el.scrollTop = Math.max(0, top - vh / 2 + SB_ROW_H / 2);
        }
    }
    _sbRenderList(false);
}

// Highlight one storm's track from the list (null clears it).
function _sbHoverTrack(sid) {
    _sbHoverSid = sid;
    if (!_sbHoverLayer) return;
    _sbHoverLayer.clearLayers();
    if (!sid || (selectedStorm && selectedStorm.sid === sid)) return;
    var t = allTracks && allTracks[sid];
    if (!t) return;
    var ll = [];
    for (var i = 0; i < t.length; i++) if (t[i].la != null && t[i].lo != null) ll.push([t[i].la, t[i].lo]);
    if (ll.length < 2) return;
    var s = null;
    for (var j = 0; j < filteredStorms.length; j++) if (filteredStorms[j].sid === sid) { s = filteredStorms[j]; break; }
    _sbHoverLayer.addLayer(L.polyline(ll, { color: _sbCasingColor(), weight: 7, opacity: 0.85 }));
    _sbHoverLayer.addLayer(L.polyline(ll, { color: getIntensityColor(s ? s.peak_wind_kt : 0), weight: 3.5, opacity: 1 }));
}

// After every filter pass: list, counts, the Filters badge, and — when a
// name search has narrowed things to a handful — the map follows the matches.
function _sbAfterFilter(nameQuery) {
    _sbRenderList(true);
    _sbUpdateFilterBadge();
    var hint = document.getElementById('sb-hint');
    if (hint) hint.style.display = filteredStorms.length ? '' : 'none';
    if (nameQuery && nameQuery !== _sbLastFitQuery && filteredStorms.length) {
        // fit to the best matches: exact names, else names starting with the query
        var nm = function (s) { return (s.name || '').toUpperCase(); };
        var set = filteredStorms.filter(function (s) { return nm(s) === nameQuery; });
        if (!set.length) set = filteredStorms.filter(function (s) { return nm(s).indexOf(nameQuery) === 0; });
        if (!set.length) set = filteredStorms;
        if (set.length <= 60) {
            _sbLastFitQuery = nameQuery;
            _fitStormsOnMap(set);
        }
    }
    if (!nameQuery) _sbLastFitQuery = null;
}

// Count of active filters beyond name + basin (those two are always on
// screen), shown on the Filters button, plus a one-line summary.
function _sbUpdateFilterBadge() {
    var n = 0, sum = [];
    var y0 = document.getElementById('filter-year-min').value, y1 = document.getElementById('filter-year-max').value;
    if (y0 || y1) { n++; sum.push((y0 || '1842') + '–' + (y1 || 'now')); }
    if (activeMonths[0] !== 'ALL') {
        n++;
        var MN = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
        sum.push(activeMonths.length <= 2 ? activeMonths.map(function (m) { return MN[m - 1]; }).join('/') : activeMonths.length + ' months');
    }
    var w = +document.getElementById('filter-wind-min').value;
    if (w > 0) { n++; sum.push(getIntensityCategory(w) + '+'); }
    if (+document.getElementById('filter-ace-min').value > 0) { n++; sum.push('ACE'); }
    if (+document.getElementById('filter-ri-min').value > 0) { n++; sum.push('RI'); }
    if (+document.getElementById('filter-rw-max').value < 0) { n++; sum.push('RW'); }
    var b = document.getElementById('sb-filter-count'), sm = document.getElementById('sb-filter-sum');
    if (b) { b.hidden = !n; b.textContent = n; }
    if (sm) sm.textContent = sum.join(' · ');
}

window.toggleBrowserFilters = function (force) {
    var p = document.getElementById('sb-filters'), btn = document.getElementById('sb-filters-toggle');
    if (!p || !btn) return;
    var open = typeof force === 'boolean' ? force : p.hidden;
    p.hidden = !open;
    btn.setAttribute('aria-expanded', open ? 'true' : 'false');
    btn.classList.toggle('is-open', open);
    if (open) _sbSyncYearSlider();
    setTimeout(function () { _sbRenderList(false); }, 0);   // list height changed
};

// ── Year range: dual slider ↔ the two number boxes ──
var SB_Y0 = 1842, SB_Y1 = 2026;
function _sbYearBounds() {
    var lo = document.getElementById('sb-year-lo');
    if (lo) { SB_Y0 = +lo.min; SB_Y1 = +lo.max; }
}
function _sbSyncYearSlider() {
    _sbYearBounds();
    var lo = document.getElementById('sb-year-lo'), hi = document.getElementById('sb-year-hi');
    if (!lo || !hi) return;
    var a = parseInt(document.getElementById('filter-year-min').value, 10);
    var b = parseInt(document.getElementById('filter-year-max').value, 10);
    lo.value = isNaN(a) ? SB_Y0 : Math.max(SB_Y0, Math.min(SB_Y1, a));
    hi.value = isNaN(b) ? SB_Y1 : Math.max(SB_Y0, Math.min(SB_Y1, b));
    _sbYearFill();
}
function _sbYearFill() {
    var lo = document.getElementById('sb-year-lo'), hi = document.getElementById('sb-year-hi');
    var f = document.getElementById('sb-year-fill');
    if (!lo || !hi || !f) return;
    var span = (SB_Y1 - SB_Y0) || 1;
    f.style.left = ((+lo.value - SB_Y0) / span * 100) + '%';
    f.style.right = ((SB_Y1 - +hi.value) / span * 100) + '%';
}
function _sbWireYearSlider() {
    var lo = document.getElementById('sb-year-lo'), hi = document.getElementById('sb-year-hi');
    if (!lo || !hi || lo._wired) return;
    lo._wired = true;
    _sbYearBounds();
    function onSlide(which) {
        if (+lo.value > +hi.value) { if (which === 'lo') hi.value = lo.value; else lo.value = hi.value; }
        // an end at its limit means "no bound" — leave the box empty
        document.getElementById('filter-year-min').value = +lo.value > SB_Y0 ? lo.value : '';
        document.getElementById('filter-year-max').value = +hi.value < SB_Y1 ? hi.value : '';
        _sbYearFill();
        onFilterChange();
    }
    lo.addEventListener('input', function () { onSlide('lo'); });
    hi.addEventListener('input', function () { onSlide('hi'); });
    _sbYearFill();
}
window.onYearInput = function () {
    _sbSyncYearSlider();
    onFilterChange();
};
window.setBrowserYears = function (a, b) {
    document.getElementById('filter-year-min').value = a == null ? '' : a;
    document.getElementById('filter-year-max').value = b == null ? '' : b;
    _sbSyncYearSlider();
    onFilterChange();
};

// ── Map fitting ──
// Bounds of a set of storms that respect the date line: the longitudes are
// laid around the globe and the view is cut at the widest empty gap, so a
// Pacific set is not stretched across the Atlantic. With every storm that
// gap is Africa, giving a Pacific-centred view of all seven basins.
function _fitStormsOnMap(storms, opts) {
    if (!stormMap || !storms || !storms.length) return;
    var lats = [], lons = [];
    var useTracks = storms.length <= 60 && allTracks;
    storms.forEach(function (s) {
        var t = useTracks && allTracks[s.sid];
        if (t && t.length) {
            for (var i = 0; i < t.length; i += 2) {
                if (t[i].la != null && t[i].lo != null) { lats.push(t[i].la); lons.push(t[i].lo); }
            }
        } else {
            if (s.genesis_lat != null && s.genesis_lon != null) { lats.push(s.genesis_lat); lons.push(s.genesis_lon); }
            if (s.lmi_lat != null && s.lmi_lon != null) { lats.push(s.lmi_lat); lons.push(s.lmi_lon); }
        }
    });
    if (!lats.length) return;
    var norm = lons.map(function (x) { return ((x + 180) % 360 + 360) % 360 - 180; }).sort(function (a, b) { return a - b; });
    var gap = -1, gi = 0;
    for (var k = 0; k < norm.length; k++) {
        var a = norm[k], b = k === norm.length - 1 ? norm[0] + 360 : norm[k + 1];
        if (b - a > gap) { gap = b - a; gi = k; }
    }
    var w = norm[(gi + 1) % norm.length];
    var e = norm[gi];
    if (e < w) e += 360;
    var s0 = Math.min.apply(null, lats), n0 = Math.max.apply(null, lats);
    var padLon = Math.max(2, (e - w) * 0.04), padLat = Math.max(2, (n0 - s0) * 0.08);
    var pad = (opts && opts.animate === false) ? { top: 50, bottom: 40, left: 20, right: 20 } : _sbMapPadding();
    if (!selectedStorm) { pad.left = Math.min(pad.left, 60); }
    stormMap.fitBounds([[Math.max(-80, s0 - padLat), w - padLon], [Math.min(84, n0 + padLat), e + padLon]],
        { padding: pad, maxZoom: 6, animate: !(opts && opts.animate === false) });
}

window.fitMapToResults = function () {
    _fitStormsOnMap(filteredStorms.length ? filteredStorms : allStorms);
};

// ══════════════════════════════════════════════════════════════
//  STORM DETAIL TAB
// ══════════════════════════════════════════════════════════════

window.viewStormDetail = function () {
    if (!selectedStorm) {
        showToast('Select a storm first');
        return;
    }

    // Check if tracks are loaded
    if (!allTracks || Object.keys(allTracks).length === 0) {
        showToast('Track data still loading, please wait...');
        // Retry after a short delay
        setTimeout(function () {
            if (selectedStorm) viewStormDetail();
        }, 1500);
        return;
    }

    // Force the tab switch (bypass the guard since we have a storm)
    document.querySelectorAll('.ga-tab').forEach(function (btn) {
        var isTarget = btn.getAttribute('data-tab') === 'detail';
        btn.classList.toggle('active', isTarget);
        btn.setAttribute('aria-selected', isTarget ? 'true' : 'false');
    });
    document.querySelectorAll('.ga-tab-content').forEach(function (panel) {
        panel.classList.toggle('active', panel.id === 'tab-detail');
    });
    _gaDetailFit();

    // Put the storm in the URL so a hard refresh comes back to it. This
    // bypasses switchTab (see above), which is the only other thing that
    // writes the hash — so without this, opening a storm left the URL on
    // whatever it was and reloading dumped you back in the browser list.
    // Richer state (frame, colormap, zoom) is layered on later by
    // seekIRFrame et al. as the user interacts.
    updateHashSilently();

    // Small delay to let the DOM settle before rendering charts/maps
    setTimeout(function () {
        renderStormDetail(selectedStorm);
    }, 50);
};

function renderStormDetail(storm) {
    var _radarKey = (storm.name || '').toUpperCase() + '_' + storm.year;
    _ga('ga_view_storm_detail', {
        sid: storm.sid, storm_name: storm.name, year: storm.year, basin: storm.basin,
        peak_wind_kt: storm.peak_wind_kt, has_tc_radar: !!(tcRadarLookup && tcRadarLookup[_radarKey])
    });
    // Header
    var color = getIntensityColor(storm.peak_wind_kt);
    var cat = getIntensityCategory(storm.peak_wind_kt);
    document.getElementById('detail-title').innerHTML =
        (storm.name || 'UNNAMED') +
        ' <span class="intensity-badge" style="background:' + color + '">' + cat + '</span>';
    document.getElementById('detail-subtitle').textContent =
        seasonLabel(storm) + ' · ' + (BASIN_NAMES[storm.basin] || storm.basin) +
        ' · Peak ' + (storm.peak_wind_kt || '?') + ' kt · ' + (storm.min_pres_hpa || '?') + ' hPa' +
        ' · ACE ' + (storm.ace || 0).toFixed(1);

    // TC-RADAR cross-link — show button if this storm has airborne radar analyses
    var radarLink = document.getElementById('tc-radar-link');
    var radarKey = (storm.name || '').toUpperCase() + '_' + storm.year;
    var radarEntry = tcRadarLookup && tcRadarLookup[radarKey];
    if (radarEntry) {
        radarLink.href = 'explorer.html#case=' + radarEntry.case + '&ds=4';   // TC-RADAR v4.0 case numbers
        radarLink.title = radarEntry.n + ' airborne radar ' + (radarEntry.n === 1 ? 'analysis' : 'analyses') + ' available';
        radarLink.style.display = '';
    } else {
        radarLink.style.display = 'none';
    }

    // Get track data
    var track = allTracks[storm.sid];
    if ((!track || track.length === 0) && !_tracksAllLoaded) {
        _detailAwaitingTrack = storm;   // _tracksLoadedFinal() renders it
        document.getElementById('timeline-chart').innerHTML = '<div style="padding:40px;text-align:center;color:#8b9ec2;">Loading track…</div>';
        return;
    }
    if (!track || track.length === 0) {
        document.getElementById('timeline-chart').innerHTML = '<div style="padding:40px;text-align:center;color:#8b9ec2;">Track data not available for this storm.</div>';
        return;
    }

    renderIntensityTimeline(track, storm);
    renderDetailMap(track, storm);

    // F-Deck toggle — show for storms with an ATCF ID (NHC-monitored)
    var fdeckToggleWrap = document.getElementById('fdeck-toggle-wrap');
    fdeckVisible = false;
    fdeckData = null;
    fdeckLoaded = false;
    fdeckTraceCount = 0;
    var hasNHCFDeck = storm.atcf_id && (storm.basin === 'NA' || storm.basin === 'EP');
    if (hasNHCFDeck) {
        fdeckToggleWrap.style.display = '';
        document.getElementById('fdeck-toggle-btn').textContent = 'F-Deck';
        document.getElementById('fdeck-toggle-btn').classList.remove('active');
        document.getElementById('fdeck-status').textContent = '';
    } else {
        fdeckToggleWrap.style.display = 'none';
    }

    // Reset VDM state on storm change
    vdmData = null;
    vdmLoaded = false;
    vdmMapLayers = [];

    // Wind-field (wind radii) overlay — toggle shown only for storms with
    // IBTrACS quadrant radii (storm.radii flag, ~2001+ US-agency storms)
    _wfReset(storm);
    // Storm-total rain (DeepMind PARDIG) — toggle shown for storms with a total (2016 on)
    _raReset(storm);

    // IR overlay — show toggle for storms with IR data (HURSAT 1978-2015, MergIR 1998+)
    var irToggleWrap = document.getElementById('ir-toggle-wrap');
    var hasIR = stormHasIR(storm);
    if (hasIR) {
        irToggleWrap.style.display = '';
        document.getElementById('ir-status').textContent = 'Loading...';
        loadHURSAT(storm);
    } else {
        irToggleWrap.style.display = 'none';
        setIRControlsVisible(false);
        var irCbar4 = document.getElementById('ir-colorbar-strip');
        if (irCbar4) irCbar4.style.display = 'none';
        stopIRPlayback();
        removeIROverlay();
    }

    // Hovmöller toggle — show when IR data is available
    var hovToggleWrap = document.getElementById('hovmoller-toggle-wrap');
    if (hovToggleWrap) {
        hovToggleWrap.style.display = hasIR ? '' : 'none';
    }
    // Reset Hovmöller state for new storm
    hovmollerVisible = false;
    hovmollerData = null;
    hovmollerSid = null;
    var hovScrollWrap = document.getElementById('hovmoller-scroll-wrap');
    if (hovScrollWrap) hovScrollWrap.style.display = 'none';
    var hovBtn = document.getElementById('hovmoller-toggle-btn');
    if (hovBtn) { hovBtn.textContent = 'Hovmöller'; hovBtn.classList.remove('active'); }
    var titleEl2 = document.getElementById('timeline-panel-title');
    if (titleEl2) titleEl2.textContent = 'Intensity Timeline';

    // MW satellite overlay — show toggle if storm has an ATCF ID (TC-PRIMED coverage)
    var mwToggleWrap = document.getElementById('ga-mw-toggle-wrap');
    if (mwToggleWrap) {
        if (storm.atcf_id && storm.year >= 1987) {
            mwToggleWrap.style.display = '';
            document.getElementById('ga-mw-status').textContent = '';
            // Overpass list is fetched lazily when the MW toggle is pressed
            // (toggleGlobalMWOverlay) — not on every storm click.
            removeGlobalMWOverlay();
        } else {
            mwToggleWrap.style.display = 'none';
            removeGlobalMWOverlay();
        }
    }

    // NEXRAD 88D ground radar — show toggle and search for nearby sites
    var nexradToggleWrap = document.getElementById('ga-nexrad-toggle-wrap');
    if (nexradToggleWrap) {
        // Show toggle for storms with known positions from 1991+ (NEXRAD era)
        var hasPos = (storm.lmi_lat || storm.genesis_lat) && (storm.lmi_lon || storm.genesis_lon);
        if (hasPos && storm.year >= 1991) {
            nexradToggleWrap.style.display = '';
            document.getElementById('ga-nexrad-status').textContent = '';
            // Don't search sites yet — wait until user clicks 88D toggle,
            // which re-searches using the current IR frame position
        } else {
            nexradToggleWrap.style.display = 'none';
            removeGlobalNexradOverlay();
        }
    }

    // Flight-level reconnaissance — show toggle for all storms (HRD archive goes back to 1960)
    var flToggleWrap = document.getElementById('ga-fl-toggle-wrap');
    if (flToggleWrap) {
        var hasPos = (storm.lmi_lat || storm.genesis_lat) && (storm.lmi_lon || storm.genesis_lon);
        if (hasPos) {
            flToggleWrap.style.display = '';
            document.getElementById('ga-fl-status').textContent = '';
            if (typeof _gaFLReset === 'function') _gaFLReset();
        } else {
            flToggleWrap.style.display = 'none';
        }
    }

    // Model forecast overlay — the a-deck (0.2–5 MB) is fetched lazily when
    // the Models or Scorecard toggle is pressed, not on every storm click.
    if (typeof removeModelOverlay === 'function') removeModelOverlay();
    var _modelsWrap = document.getElementById('ga-models-toggle-wrap');
    if (_modelsWrap) _modelsWrap.style.display = storm.atcf_id ? '' : 'none';
    var _modelsStatus = document.getElementById('ga-models-status');
    if (_modelsStatus) _modelsStatus.textContent = '';

    // Scorecard — reset and show toggle if storm has ATCF ID
    if (typeof removeScorecard === 'function') removeScorecard();
    var scorecardWrap = document.getElementById('scorecard-toggle-wrap');
    if (scorecardWrap) {
        scorecardWrap.style.display = storm.atcf_id ? '' : 'none';
    }

    // SHIPS + TC-PRIMED env data load lazily from toggleEnvironment /
    // toggleScorecard — no background prefetch per storm click.
}

function renderIntensityTimeline(track, storm) {
    var times = [];
    var winds = [];
    var pres = [];
    var colors = [];

    track.forEach(function (pt) {
        if (!pt.t) return;
        times.push(pt.t);
        winds.push(pt.w);
        pres.push(pt.p);
        colors.push(getIntensityColor(pt.w));
    });

    // Saffir-Simpson category shading bands
    var shapes = [
        { type: 'rect', xref: 'paper', yref: 'y', x0: 0, x1: 1, y0: 0,   y1: 34,  fillcolor: 'rgba(96,165,250,0.06)', line: { width: 0 } },
        { type: 'rect', xref: 'paper', yref: 'y', x0: 0, x1: 1, y0: 34,  y1: 64,  fillcolor: 'rgba(52,211,153,0.06)', line: { width: 0 } },
        { type: 'rect', xref: 'paper', yref: 'y', x0: 0, x1: 1, y0: 64,  y1: 83,  fillcolor: 'rgba(251,191,36,0.06)', line: { width: 0 } },
        { type: 'rect', xref: 'paper', yref: 'y', x0: 0, x1: 1, y0: 83,  y1: 96,  fillcolor: 'rgba(251,146,60,0.06)', line: { width: 0 } },
        { type: 'rect', xref: 'paper', yref: 'y', x0: 0, x1: 1, y0: 96,  y1: 113, fillcolor: 'rgba(248,113,113,0.06)', line: { width: 0 } },
        { type: 'rect', xref: 'paper', yref: 'y', x0: 0, x1: 1, y0: 113, y1: 137, fillcolor: 'rgba(239,68,68,0.06)', line: { width: 0 } },
        { type: 'rect', xref: 'paper', yref: 'y', x0: 0, x1: 1, y0: 137, y1: 200, fillcolor: 'rgba(220,38,38,0.06)', line: { width: 0 } }
    ];

    var windTrace = {
        x: times,
        y: winds,
        type: 'scatter',
        mode: 'lines+markers',
        name: 'Wind (kt)',
        line: { color: '#00d4ff', width: 2.5 },
        marker: { color: colors, size: 6, line: { color: 'rgba(15, 22, 35,0.3)', width: 1 } },
        hovertemplate: '<b>%{x|' + TCTime.plotly.utcYear + '}</b><br>Wind: %{y} kt<extra></extra>',
        yaxis: 'y'
    };

    var presTrace = {
        x: times,
        y: pres,
        type: 'scatter',
        mode: 'lines',
        name: 'Pressure (hPa)',
        line: { color: '#a78bfa', width: 1.5, dash: 'dot' },
        hovertemplate: '<b>%{x|' + TCTime.plotly.utcYear + '}</b><br>Pressure: %{y} hPa<extra></extra>',
        yaxis: 'y2'
    };

    var maxWind = Math.max.apply(null, winds.filter(function (w) { return w != null; })) || 100;

    // Always read theme-aware base fresh — local capture would freeze
    // the value at script-load and miss user theme toggles.
    var _base = (typeof _tcaPlotlyBase === 'function') ? _tcaPlotlyBase() : window.PLOTLY_LAYOUT_BASE;
    var _readVar = (window.TCATheme && window.TCATheme.readVar) ? window.TCATheme.readVar : function () { return ''; };
    var _axisColor = _readVar('--plot-axis') || '#5b6573';
    var _gridColor = _readVar('--plot-grid') || 'rgba(15,22,35,0.22)';
    var _surfaceRaised = _readVar('--surface-raised') || '#ffffff';
    var _legendBorder = _readVar('--border') || 'rgba(15,22,35,0.12)';
    var _legendText = _readVar('--text') || '#0f1623';

    // Render the intensity timeline as a slightly-raised "card" rather
    // than the flat page bg — gives the chart visual identity in both
    // themes (white card on light gray; near-charcoal on near-black).
    var layout = Object.assign({}, _base, {
        paper_bgcolor: _surfaceRaised,
        plot_bgcolor: _surfaceRaised,
        xaxis: {
            title: { text: 'Date/Time', font: { size: 11, color: _axisColor } },
            tickfont: { size: 10, color: _axisColor },
            gridcolor: _gridColor,
            linecolor: _gridColor
        },
        yaxis: {
            title: { text: 'Max Wind (kt)', font: { size: 11, color: '#00d4ff' } },
            tickfont: { size: 10, color: _axisColor, family: 'DM Sans, sans-serif' },
            gridcolor: _gridColor,
            range: [0, Math.max(maxWind + 20, 180)],
            side: 'left'
        },
        yaxis2: {
            title: { text: 'Pressure (hPa)', font: { size: 11, color: '#a78bfa' } },
            tickfont: { size: 10, color: _axisColor, family: 'DM Sans, sans-serif' },
            overlaying: 'y',
            side: 'right',
            autorange: 'reversed',
            gridcolor: 'transparent'
        },
        shapes: shapes,
        showlegend: true,
        legend: {
            x: 0.01, y: 0.99,
            bgcolor: _surfaceRaised,
            bordercolor: _legendBorder,
            borderwidth: 1,
            font: { size: 11, color: _legendText }
        },
        margin: { l: 55, r: 55, t: 10, b: 45 }
    });

    // Store base shapes for later (IR time marker is appended dynamically)
    window._timelineBaseShapes = shapes.slice();

    var _tlPlot = gaNewPlot('timeline-chart', [windTrace, presTrace], layout, PLOTLY_CONFIG);

    // Click handler to sync IR + Recon
    gaOnPlot(_tlPlot, 'timeline-chart', 'plotly_click', function (data) {
        if (data.points && data.points.length > 0) {
            var clickedTime = data.points[0].x;
            syncIRToTime(clickedTime);

            // If an aircraft fix is clicked (FL_WIND, SFMR, DROPSONDE, AIRC_OTHER),
            // auto-activate Recon overlay and select the matching mission
            var pt = data.points[0];
            var traceName = pt.data && pt.data.name ? pt.data.name : '';
            var isReconFix = ['Flight-Level', 'SFMR', 'Dropsonde', 'Aircraft (Other)'].indexOf(traceName) >= 0;
            var isVDMFix = traceName.indexOf('VDM') >= 0;
            if ((isReconFix || isVDMFix) && clickedTime) {
                _gaFLSyncFromFDeckClick(clickedTime);
            }
        }
    });
}

/**
 * Update the vertical time marker on the intensity chart to match the
 * current IR frame time. Only visible when IR overlay is active.
 * Throttled to avoid expensive Plotly.relayout calls during fast animation.
 */
var _intensityMarkerTimer = null;
var _lastMarkerDt = null;

function updateIntensityMarker(dtStr) {
    // Skip if nothing changed
    if (dtStr === _lastMarkerDt) return;
    _lastMarkerDt = dtStr;

    // Throttle: during animation, delay updates slightly so we don't call
    // Plotly.relayout on every single frame tick (expensive)
    if (_intensityMarkerTimer) clearTimeout(_intensityMarkerTimer);
    _intensityMarkerTimer = setTimeout(function () {
        _applyIntensityMarker(dtStr);
    }, irPlaying ? 200 : 0);  // immediate when paused, 200ms throttle when playing
}

function _applyIntensityMarker(dtStr) {
    var chartEl = document.getElementById('timeline-chart');
    if (!chartEl || !chartEl.layout) return;

    var baseShapes = window._timelineBaseShapes || [];
    var extraShapes = [];

    // IR vertical line (yellow/gold) — IR overlay only
    if (dtStr && irOverlayVisible) {
        extraShapes.push({
            type: 'line',
            xref: 'x',
            yref: 'paper',
            x0: dtStr,
            x1: dtStr,
            y0: 0,
            y1: 1,
            line: { color: 'rgba(255,200,50,0.7)', width: 2, dash: 'solid' }
        });
    }

    // NEXRAD vertical line (light green dashed) — tracks ground-radar
    // scan time independently so it shows even when IR is hidden.
    if (_gaNexradMarkerDt && _gaNexradVisible) {
        extraShapes.push({
            type: 'line',
            xref: 'x',
            yref: 'paper',
            x0: _gaNexradMarkerDt,
            x1: _gaNexradMarkerDt,
            y0: 0,
            y1: 1,
            line: { color: 'rgba(120,230,140,0.85)', width: 2, dash: 'dash' }
        });
    }

    // MW vertical line (cyan)
    if (_gaMwMarkerDt && _gaMwVisible) {
        extraShapes.push({
            type: 'line',
            xref: 'x',
            yref: 'paper',
            x0: _gaMwMarkerDt,
            x1: _gaMwMarkerDt,
            y0: 0,
            y1: 1,
            line: { color: 'rgba(0,220,255,0.7)', width: 2, dash: 'dot' }
        });
    }

    Plotly.relayout(chartEl, { shapes: baseShapes.concat(extraShapes) });
    _envSetCursor(dtStr && irOverlayVisible ? dtStr : null);
}


// ── Storm-Duration IR Hovmöller ─────────────────────────────

var hovmollerData = null;       // cached Hovmöller response
var hovmollerSid = null;        // SID for which data was fetched
var hovmollerVisible = false;   // toggle state

window.toggleHovmoller = function () {
    if (!selectedStorm) return;
    _ga('ga_toggle_hovmoller', { sid: selectedStorm.sid, will_show: !hovmollerVisible });
    var scrollWrap = document.getElementById('hovmoller-scroll-wrap');
    var timelineEl = document.getElementById('timeline-chart');
    var modelCtrl = document.getElementById('model-chart-controls');
    var titleEl = document.getElementById('timeline-panel-title');
    var btn = document.getElementById('hovmoller-toggle-btn');

    // Parent panel needs overflow:visible when Hovmöller is tall
    var panel = scrollWrap ? scrollWrap.closest('.detail-panel') : null;

    if (hovmollerVisible) {
        // Hide Hovmöller, show intensity timeline
        hovmollerVisible = false;
        if (scrollWrap) scrollWrap.style.display = 'none';
        if (panel) panel.style.overflow = '';
        if (timelineEl) timelineEl.style.display = '';
        if (modelCtrl && window._modelControlsWasVisible) modelCtrl.style.display = '';
        if (titleEl) titleEl.textContent = 'Intensity Timeline';
        if (btn) btn.classList.remove('active');
        return;
    }

    // Show Hovmöller, hide intensity timeline
    hovmollerVisible = true;
    if (timelineEl) timelineEl.style.display = 'none';
    window._modelControlsWasVisible = modelCtrl && modelCtrl.style.display !== 'none';
    if (modelCtrl) modelCtrl.style.display = 'none';
    if (scrollWrap) scrollWrap.style.display = '';
    if (panel) panel.style.overflow = 'visible';
    if (titleEl) titleEl.textContent = 'IR Hovmöller';
    if (btn) btn.classList.add('active');

    // Fetch if not cached for this storm
    if (hovmollerSid !== selectedStorm.sid || !hovmollerData) {
        fetchHovmoller();
    } else {
        renderHovmoller(hovmollerData);
    }
};

function fetchHovmoller() {
    if (!selectedStorm) return;
    var sid = selectedStorm.sid;
    var track = allTracks[sid] || [];
    if (track.length < 2) {
        var statusEl = document.getElementById('hovmoller-status');
        if (statusEl) statusEl.textContent = 'No track data';
        return;
    }

    var btn = document.getElementById('hovmoller-toggle-btn');
    var statusEl = document.getElementById('hovmoller-status');
    if (statusEl) statusEl.textContent = 'Loading…';

    var trackData = track.map(function (pt) {
        return { t: pt.t, la: pt.la, lo: pt.lo, w: pt.w, p: pt.p };
    });

    var url = API_BASE + '/global/ir/hovmoller?sid=' + encodeURIComponent(sid) +
        '&storm_lon=' + (selectedStorm.lmi_lon || selectedStorm.genesis_lon || 0);

    // Estimate frame count for display
    var nFrames = Math.ceil(track.length / 2) || '?';
    if (statusEl) statusEl.textContent = '~' + nFrames + ' frames';

    fetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(trackData)
    })
        .then(function (r) {
            if (!r.ok) throw new Error('HTTP ' + r.status);
            return r.json();
        })
        .then(function (data) {
            if (!data || !data.profiles) throw new Error('No result');
            hovmollerData = data;
            hovmollerSid = sid;
            if (btn) btn.textContent = 'Timeline';
            if (statusEl) statusEl.textContent = '';
            if (hovmollerVisible && selectedStorm && selectedStorm.sid === sid) {
                renderHovmoller(data);
            }
        })
        .catch(function (err) {
            console.warn('[GA] Hovmöller fetch failed:', err.message || err);
            if (btn) btn.classList.remove('active');
            if (statusEl) statusEl.textContent = 'Error';
        });
}

/** Build a Plotly colorscale from the active IR_COLORMAPS LUT.
 *  Samples the 256-entry RGBA LUT at ~20 evenly spaced points and
 *  maps them to the Celsius range used for the Hovmöller. */
function _buildHovColorscale(cmapName) {
    var TB_VMIN = 170.0, TB_VMAX = 310.0;
    var cMin = -100, cMax = 40, cSpan = cMax - cMin;
    var lut = IR_COLORMAPS[cmapName] || IR_COLORMAPS['claude-ir'];
    var nStops = 20;
    var scale = [];
    for (var i = 0; i < nStops; i++) {
        // Sample LUT evenly from index 255 (warm=310K) down to index 1 (cold=170K)
        var lutIdx = Math.round(255 - i * 254 / (nStops - 1));
        if (lutIdx < 1) lutIdx = 1;
        var li = lutIdx * 4;
        var r = lut[li], g = lut[li + 1], b = lut[li + 2];
        // Map this LUT index to Tb then to Celsius fraction
        var tbK = TB_VMIN + (lutIdx - 1) * (TB_VMAX - TB_VMIN) / 254.0;
        var frac = Math.max(0, Math.min(1, ((tbK - 273.15) - cMin) / cSpan));
        scale.push([frac, 'rgb(' + r + ',' + g + ',' + b + ')']);
    }
    // Sort by fraction and ensure endpoints
    scale.sort(function (a, b) { return a[0] - b[0]; });
    if (scale[0][0] > 0) scale.unshift([0, scale[0][1]]);
    if (scale[scale.length - 1][0] < 1) scale.push([1, scale[scale.length - 1][1]]);
    return scale;
}

function renderHovmoller(data) {
    var div = document.getElementById('hovmoller-chart');
    var scrollWrap = document.getElementById('hovmoller-scroll-wrap');
    if (!div || !data || !data.times || data.times.length < 2) return;

    // Fixed pixels-per-hour so structural features are comparable across storms
    var PX_PER_HOUR = 4;
    var MIN_HEIGHT = 280;
    var t0 = new Date(data.times[0]).getTime();
    var t1 = new Date(data.times[data.times.length - 1]).getTime();
    var durationHours = Math.max(24, (t1 - t0) / 3600000);
    var chartHeight = Math.max(MIN_HEIGHT, Math.round(durationHours * PX_PER_HOUR));
    div.style.height = chartHeight + 'px';
    if (scrollWrap) scrollWrap.style.display = '';

    var cMin = -100, cMax = 40;
    var colorscale = _buildHovColorscale(irSelectedColormap);

    // z orientation: x=radius, y=time → z[time][radius] (API already returns this)
    var nTimes = data.times.length;
    var nRadii = data.radii.length;

    var heatmapTrace = {
        x: data.radii,
        y: data.times,
        z: data.profiles,
        type: 'heatmap',
        colorscale: colorscale,
        zmin: cMin,
        zmax: cMax,
        connectgaps: false,
        hovertemplate: '%{y|' + TCTime.plotly.utcYear + '}<br>r = %{x} km<br>Tb = %{z:.1f} °C<extra></extra>',
        colorbar: {
            title: { text: '°C', font: { size: 9, color: '#5b6573' } },
            len: 0.7,
            thickness: 8,
            tickfont: { size: 8, color: '#64748b' },
            y: 0.5,
            yanchor: 'middle'
        }
    };

    var traces = [heatmapTrace];

    // Overlay wind speed trace if available (on secondary x-axis, along time)
    if (data.winds && data.winds.length === nTimes) {
        var windTrace = {
            x: data.winds,
            y: data.times,
            type: 'scatter',
            mode: 'lines',
            line: { color: 'rgba(15, 22, 35,0.7)', width: 1.5, dash: 'dot' },
            xaxis: 'x2',
            hovertemplate: '%{y|' + TCTime.plotly.utcYear + '}<br>Vmax = %{x} kt<extra></extra>',
            showlegend: false
        };
        traces.push(windTrace);
    }

    // Current IR frame marker (horizontal line since time is on Y)
    var shapes = [];
    if (_lastMarkerDt) {
        shapes.push({
            type: 'line', yref: 'y', xref: 'paper',
            y0: _lastMarkerDt, y1: _lastMarkerDt, x0: 0, x1: 1,
            line: { color: 'rgba(255,200,50,0.8)', width: 2 }
        });
    }

    var stormName = selectedStorm ? (selectedStorm.name || 'UNNAMED') : '';
    var stormYear = selectedStorm ? (selectedStorm.year || '') : '';
    var titleText = stormName + ' ' + stormYear + ' — IR Hovmöller';

    var layout = {
        paper_bgcolor: 'rgba(0,0,0,0)',
        plot_bgcolor: 'rgba(0,0,0,0)',
        font: { family: 'DM Sans, sans-serif', color: '#5b6573', size: 10 },
        margin: { t: 36, r: 50, b: 36, l: 100 },
        title: { text: titleText, font: { size: 11, color: '#5b6573' }, x: 0.5, y: 0.995 },
        xaxis: {
            title: { text: 'Radius (km)', font: { size: 9 } },
            tickfont: { size: 8 },
            gridcolor: 'rgba(15, 22, 35,0.05)',
            range: [0, 200]
        },
        yaxis: {
            title: { text: 'Time (UTC)', font: { size: 9 } },
            tickfont: { size: 8 },
            gridcolor: 'rgba(15, 22, 35,0.05)',
            autorange: 'reversed'
        },
        shapes: shapes
    };

    // Secondary x-axis for wind overlay (top)
    if (data.winds && data.winds.length === nTimes) {
        layout.xaxis2 = {
            title: { text: 'Vmax (kt)', font: { size: 9, color: 'rgba(15, 22, 35,0.5)' } },
            tickfont: { size: 8, color: 'rgba(15, 22, 35,0.4)' },
            overlaying: 'x',
            side: 'top',
            showgrid: false,
            range: [0, Math.max.apply(null, data.winds.filter(function (w) { return w != null; })) * 1.2]
        };
    }

    var hovConfig = Object.assign({}, PLOTLY_CONFIG, {
        toImageButtonOptions: {
            format: 'png',
            filename: 'TC-ATLAS_' + stormName.replace(/\s+/g, '_') + '_' + stormYear + '_IR_Hovmoller',
            width: 1200,
            height: chartHeight + 80,
            scale: 2
        }
    });
    var _hovPlot = gaNewPlot(div, traces, layout, hovConfig);

    // Click handler: sync IR to clicked time
    gaOnPlot(_hovPlot, div, 'plotly_click', function (evtData) {
        if (evtData.points && evtData.points.length > 0) {
            var clickedTime = evtData.points[0].y;
            syncIRToTime(clickedTime);
        }
    });
}

/** Update the Hovmöller horizontal marker when IR frame changes */
function updateHovmollerMarker(dtStr) {
    if (!hovmollerVisible) return;
    var chartEl = document.getElementById('hovmoller-chart');
    if (!chartEl || !chartEl.layout) return;

    var shapes = [];
    if (dtStr) {
        shapes.push({
            type: 'line', yref: 'y', xref: 'paper',
            y0: dtStr, y1: dtStr, x0: 0, x1: 1,
            line: { color: 'rgba(255,200,50,0.8)', width: 2 }
        });
    }
    Plotly.relayout(chartEl, { shapes: shapes });
}


// ── NHC F-Deck Intensity Fixes ──────────────────────────────

// F-Deck fix type visual config — each category gets a distinct marker
var FDECK_STYLES = {
    DVTS:       { name: 'Subjective Dvorak', color: '#ff9f43', symbol: 'diamond',      size: 8 },
    DVTO:       { name: 'Objective Dvorak',  color: '#feca57', symbol: 'circle',        size: 7 },
    SFMR:       { name: 'SFMR',             color: '#ff6b6b', symbol: 'triangle-up',   size: 8 },
    FL_WIND:    { name: 'Flight-Level',      color: '#ee5a24', symbol: 'triangle-down', size: 8 },
    DROPSONDE:  { name: 'Dropsonde',         color: '#f8b739', symbol: 'square',        size: 7 },
    AIRC_OTHER: { name: 'Aircraft (Other)',  color: '#e17055', symbol: 'cross',         size: 7 }
};

window.toggleFDeck = function () {
    if (!selectedStorm || !selectedStorm.atcf_id) return;

    if (!fdeckLoaded) {
        // First time — fetch data
        var btn = document.getElementById('fdeck-toggle-btn');
        var status = document.getElementById('fdeck-status');
        btn.disabled = true;
        status.textContent = 'Loading…';

        var url = API_BASE + '/global/fdeck?atcf_id=' + encodeURIComponent(selectedStorm.atcf_id);
        fetch(url)
            .then(function (resp) {
                if (!resp.ok) throw new Error('F-deck not available (' + resp.status + ')');
                return resp.json();
            })
            .then(function (data) {
                fdeckData = data.fixes;
                fdeckLoaded = true;
                fdeckVisible = true;
                btn.classList.add('active');
                btn.disabled = false;

                // Show counts
                var total = 0;
                Object.keys(data.counts).forEach(function (k) { total += data.counts[k] || 0; });
                status.textContent = total + ' fixes';

                addFDeckTraces();
            })
            .catch(function (err) {
                btn.disabled = false;
                status.textContent = 'Not available';
                status.style.color = '#f87171';
                console.warn('F-deck fetch failed:', err);
            });
        return;
    }

    // Toggle visibility of existing traces
    fdeckVisible = !fdeckVisible;
    var btn = document.getElementById('fdeck-toggle-btn');

    if (fdeckVisible) {
        btn.classList.add('active');
        addFDeckTraces();
    } else {
        btn.classList.remove('active');
        removeFDeckTraces();
    }
};

function addFDeckTraces() {
    var chartEl = document.getElementById('timeline-chart');
    if (!chartEl || !chartEl.data || !fdeckData) return;

    // Remove any existing f-deck traces first
    removeFDeckTraces();

    var newTraces = [];
    var fixTypes = ['DVTS', 'DVTO', 'SFMR', 'FL_WIND', 'DROPSONDE', 'AIRC_OTHER'];

    fixTypes.forEach(function (ft) {
        var fixes = fdeckData[ft];
        if (!fixes || fixes.length === 0) return;

        var style = FDECK_STYLES[ft];
        var times = [];
        var winds = [];
        var hovers = [];

        fixes.forEach(function (f) {
            times.push(f.time);
            winds.push(f.wind_kt);
            var hoverText = '<b>' + style.name + '</b><br>' +
                _gaTime(f.time) + '<br>' +
                'Wind: ' + f.wind_kt + ' kt';
            if (f.ci !== undefined) {
                hoverText += '<br>CI#: ' + f.ci.toFixed(1);
            }
            if (f.agency) {
                hoverText += '<br>Agency: ' + f.agency;
            }
            if (f.level) {
                hoverText += '<br>Level: ' + f.level;
            }
            hoverText += '<br>(' + f.lat.toFixed(1) + '°, ' + f.lon.toFixed(1) + '°)';
            hovers.push(hoverText);
        });

        newTraces.push({
            x: times,
            y: winds,
            type: 'scatter',
            mode: 'markers',
            name: style.name,
            marker: {
                color: style.color,
                symbol: style.symbol,
                size: style.size,
                line: { color: 'rgba(15, 22, 35,0.5)', width: 1 }
            },
            hovertemplate: '%{text}<extra></extra>',
            text: hovers,
            yaxis: 'y'
        });
    });

    if (newTraces.length > 0) {
        Plotly.addTraces(chartEl, newTraces);
        fdeckTraceCount = newTraces.length;
    }
}

function removeFDeckTraces() {
    var chartEl = document.getElementById('timeline-chart');
    if (!chartEl || !chartEl.data || fdeckTraceCount === 0) return;

    // F-deck traces are always the last N traces added
    var totalTraces = chartEl.data.length;
    var indices = [];
    for (var i = totalTraces - fdeckTraceCount; i < totalTraces; i++) {
        indices.push(i);
    }
    Plotly.deleteTraces(chartEl, indices);
    fdeckTraceCount = 0;
}


// ── Vortex Data Messages (VDM) — auto-loaded with recon ────────

var vdmData = null;
var vdmLoaded = false;
var vdmMapLayers = [];

function _vdmFetch() {
    if (!selectedStorm || vdmLoaded) return;

    var track = allTracks[selectedStorm.sid] || [];
    var startDate = '', endDate = '';
    if (track.length > 0) {
        startDate = track[0].t.substring(0, 10);
        endDate = track[track.length - 1].t.substring(0, 10);
    }

    var url = API_BASE + '/global/vdm?storm_name=' + encodeURIComponent(selectedStorm.name) +
        '&year=' + selectedStorm.year;
    if (selectedStorm.atcf_id) url += '&atcf_id=' + encodeURIComponent(selectedStorm.atcf_id);
    if (startDate) url += '&start_date=' + startDate + '&end_date=' + endDate;

    fetch(url)
        .then(function (r) { return r.json(); })
        .then(function (json) {
            if (!json.success || !json.vdms || json.vdms.length === 0) return;
            vdmData = json.vdms;
            vdmLoaded = true;
            _vdmRenderOnMap();
            // Re-render time series to include VDM markers
            _gaFLScheduleTS();
        })
        .catch(function () {});
}

function _vdmReset() {
    _vdmRemoveFromMap();
    _vdmCloseTextOverlay();
    vdmData = null;
    vdmLoaded = false;
}

// ── Minute Observations (MINOB / HDOB) ─────────────────────────

var minobData = null;
var minobLoaded = false;
var minobDone = false;      // fetch settled (data, empty, or error)

function _minobFetch() {
    if (!selectedStorm || minobLoaded) return;
    // Only fetch for years with recon data (1989+)
    if (selectedStorm.year < 1989) return;

    var track = allTracks[selectedStorm.sid] || [];
    var startDate = '', endDate = '';
    if (track.length > 0) {
        startDate = track[0].t.substring(0, 10);
        endDate = track[track.length - 1].t.substring(0, 10);
    }

    var url = API_BASE + '/global/minobs?storm_name=' + encodeURIComponent(selectedStorm.name) +
        '&year=' + selectedStorm.year;
    if (selectedStorm.atcf_id) url += '&atcf_id=' + encodeURIComponent(selectedStorm.atcf_id);
    if (startDate) url += '&start_date=' + startDate + '&end_date=' + endDate;

    fetch(url)
        .then(function (r) { return r.json(); })
        .then(function (json) {
            // Settled either way — the HDOB fallback waits on this rather than
            // polling out its 20 s ceiling when a storm genuinely has no recon.
            minobDone = true;
            if (!json.success || !json.observations || json.observations.length === 0) return;
            minobData = json.observations;
            minobLoaded = true;
            // Show MINOB/HDOB button now that data is available
            var mbtn = document.getElementById('ga-fl-minob-btn');
            if (mbtn) {
                mbtn.style.display = '';
                mbtn.textContent = selectedStorm.year >= 1997 ? 'HDOB' : 'MINOB';
                mbtn.title = (selectedStorm.year >= 1997
                    ? 'HDOB high-density observations (peak 10-sec wind)'
                    : 'MINOB minute observations (peak 10-sec wind)');
            }
            // Re-render FL time series if open to add MINOB overlay
            _gaFLScheduleTS();
            // Re-render map to add gap-fill if HRD data is truncated
            if (_gaFLData10s && detailMap) _gaFLRenderMinobGapFill();
        })
        .catch(function () { minobDone = true; });
}

function _minobReset() {
    minobData = null;
    minobLoaded = false;
    minobDone = false;
    var mbtn = document.getElementById('ga-fl-minob-btn');
    if (mbtn) mbtn.style.display = 'none';
}

function _vdmShowTextOverlay(rawText) {
    _vdmCloseTextOverlay();
    var mapEl = document.getElementById('detail-map');
    if (!mapEl) return;
    var container = mapEl.parentNode;

    var overlay = document.createElement('div');
    overlay.id = 'ga-vdm-text-overlay';
    overlay.style.cssText = 'position:absolute;top:10px;right:10px;z-index:1000;' +
        'background:rgba(15,23,42,0.95);border:1px solid rgba(239,68,68,0.4);' +
        'border-radius:8px;padding:10px 12px;max-width:440px;max-height:360px;overflow-y:auto;';

    var closeBtn = '<div style="display:flex;justify-content:flex-end;margin-bottom:4px;">' +
        '<button onclick="_vdmCloseTextOverlay()" style="background:none;border:none;color:#f87171;' +
        'cursor:pointer;font-size:14px;padding:0 4px;">&#10005;</button></div>';

    var content = '<div style="font-family:\'JetBrains Mono\',monospace;font-size:10px;' +
        'white-space:pre-wrap;color:#e2e8f0;line-height:1.4;">' +
        rawText.replace(/</g, '&lt;').replace(/>/g, '&gt;') + '</div>';

    overlay.innerHTML = closeBtn + content;
    container.style.position = 'relative';
    container.appendChild(overlay);
}

window._vdmCloseTextOverlay = function () {
    var el = document.getElementById('ga-vdm-text-overlay');
    if (el) el.remove();
};

function _vdmRemoveFromMap() {
    for (var i = 0; i < vdmMapLayers.length; i++) {
        if (detailMap) detailMap.removeLayer(vdmMapLayers[i]);
    }
    vdmMapLayers = [];
}

function _vdmRenderOnMap() {
    _vdmRemoveFromMap();
    if (!detailMap || !vdmData || vdmData.length === 0) return;

    vdmData.forEach(function (v) {
        if (v.lat == null || v.lon == null) return;

        // Map aircraft code to readable name
        var acCode = (v.aircraft || '').toUpperCase();
        var acName = acCode;
        if (acCode.startsWith('AF')) acName = 'USAF ' + acCode;
        else if (acCode.startsWith('NOAA')) acName = 'NOAA ' + acCode.replace('NOAA', 'P-3 N');

        // Flight date from mission_id (e.g., "1111A" → mission 11 of storm 11 in year)
        var flightDate = v.time ? TCTime.utc(v.time, { time: false, year: true }) : '';

        var tip = '<b>VDM — ' + (v.storm_name || '') + ' OB ' + (v.ob_number || '?') + '</b><br>' +
            '<span style="color:var(--slate);">' + acName + ' · ' + flightDate + '</span><br>' +
            (v.time ? v.time.substring(11, 19) + ' UTC<br>' : '') +
            (v.max_fl_wind_kt != null ? 'Max FL: ' + v.max_fl_wind_kt + ' kt<br>' : '') +
            (v.min_slp_hpa != null ? 'Min SLP: ' + v.min_slp_hpa + ' hPa<br>' : '') +
            (v.eye_diameter_nm != null ? 'Eye: ' + v.eye_diameter_nm + ' nm ' + (v.eye_shape || '') + '<br>' : '') +
            (v.max_sfmr_kt != null ? 'SFMR Sfc: ' + v.max_sfmr_kt + ' kt<br>' : '') +
            (v.cntr_sonde_wind_kt != null ? 'Cntr Sonde: ' + v.cntr_sonde_wind_kt + ' kt' : '');

        // Distinctive crosshair marker for VDM center fixes
        var icon = L.divIcon({
            className: '',
            iconSize: [18, 18],
            iconAnchor: [9, 9],
            html: '<svg width="18" height="18" viewBox="0 0 18 18">' +
                '<circle cx="9" cy="9" r="6" fill="none" stroke="#ef4444" stroke-width="2" opacity="0.9"/>' +
                '<line x1="9" y1="1" x2="9" y2="5" stroke="#ef4444" stroke-width="1.5" opacity="0.8"/>' +
                '<line x1="9" y1="13" x2="9" y2="17" stroke="#ef4444" stroke-width="1.5" opacity="0.8"/>' +
                '<line x1="1" y1="9" x2="5" y2="9" stroke="#ef4444" stroke-width="1.5" opacity="0.8"/>' +
                '<line x1="13" y1="9" x2="17" y2="9" stroke="#ef4444" stroke-width="1.5" opacity="0.8"/>' +
                '<circle cx="9" cy="9" r="2" fill="#ef4444" opacity="0.9"/>' +
                '</svg>'
        });

        var marker = L.marker([v.lat, v.lon], { icon: icon, pane: 'markerPane' })
            .bindTooltip(tip, { sticky: true, className: 'ga-fl-tooltip' });
        marker.on('click', function () {
            if (typeof syncIRToTime === 'function') syncIRToTime(v.time);
            // Show decoded VDM text in a fixed overlay (not a Leaflet popup, which
            // would be closed by the IR hover handler's popup interactions)
            if (v.raw_text) {
                _vdmShowTextOverlay(v.raw_text);
            }
        });
        marker.on('tooltipopen', function () { _gaFLTooltipOpen = true; });
        marker.on('tooltipclose', function () { _gaFLTooltipOpen = false; });
        detailMap.addLayer(marker);
        vdmMapLayers.push(marker);

        // Eye diameter circle
        if (v.eye_diameter_nm != null && v.eye_diameter_nm > 0) {
            var radiusKm = v.eye_diameter_nm * 1.852 / 2;
            var eyeCircle = L.circle([v.lat, v.lon], {
                radius: radiusKm * 1000,
                color: '#ef4444', weight: 1.5, opacity: 0.4,
                fillColor: '#ef4444', fillOpacity: 0.06,
                interactive: false, pane: 'overlayPane'
            });
            detailMap.addLayer(eyeCircle);
            vdmMapLayers.push(eyeCircle);
        }
    });
}


// ── Storm Comparison Mode ───────────────────────────────────

var compareStorms = [];
var compareMap = null;
var compareAlign = 'genesis';
var COMPARE_COLORS = [
    '#00d4ff', '#ff6b6b', '#34d399', '#fbbf24',
    '#a78bfa', '#fb923c', '#f472b6', '#38bdf8'
];
var COMPARE_MAX = 8;
var compareSearchBasins = ['ALL'];
var compareSearchVisible = false;
var _compareSearchTimer = null;

// ── Compare Search / Filter ────────────────────────────────

window.toggleCompareBasin = function (btn) {
    var basin = btn.getAttribute('data-basin');
    var parent = btn.parentElement;
    if (basin === 'ALL') {
        compareSearchBasins = ['ALL'];
        parent.querySelectorAll('.basin-chip').forEach(function (b) {
            b.classList.toggle('active', b.getAttribute('data-basin') === 'ALL');
        });
    } else {
        // Remove ALL
        compareSearchBasins = compareSearchBasins.filter(function (b) { return b !== 'ALL'; });
        var idx = compareSearchBasins.indexOf(basin);
        if (idx >= 0) {
            compareSearchBasins.splice(idx, 1);
        } else {
            compareSearchBasins.push(basin);
        }
        if (compareSearchBasins.length === 0) compareSearchBasins = ['ALL'];
        parent.querySelectorAll('.basin-chip').forEach(function (b) {
            var d = b.getAttribute('data-basin');
            b.classList.toggle('active', compareSearchBasins.indexOf(d) >= 0);
        });
    }
    updateCompareSearch();
};

window.toggleCompareSearch = function () {
    compareSearchVisible = !compareSearchVisible;
    var inlinePanel = document.getElementById('compare-search-inline');
    var btn = document.getElementById('compare-add-btn');
    if (compareSearchVisible) {
        // Build inline search panel (mirrors the empty-state panel)
        inlinePanel.innerHTML = _buildCompareSearchHTML('inline');
        inlinePanel.style.display = '';
        if (btn) { btn.textContent = 'Hide Search'; btn.classList.add('active'); }
        // Sync basin chips in inline panel
        _syncCompareBasinChips(inlinePanel);
        _doCompareSearch('inline');
    } else {
        inlinePanel.style.display = 'none';
        inlinePanel.innerHTML = '';
        if (btn) { btn.textContent = '+ Add Storm'; btn.classList.remove('active'); }
    }
};

function _buildCompareSearchHTML(ctx) {
    var sfx = ctx === 'inline' ? '-i' : '';
    return '<h3 class="compare-search-title">Add Storms</h3>' +
        '<div class="compare-search-row">' +
            '<input type="text" id="compare-search-name' + sfx + '" class="ga-input" placeholder="Search by name (e.g. Katrina)" oninput="updateCompareSearch()">' +
        '</div>' +
        '<div class="compare-filter-row">' +
            '<span class="compare-filter-label">Basin:</span>' +
            '<div class="compare-basin-chips">' +
                '<button class="basin-chip active" data-basin="ALL" onclick="toggleCompareBasin(this)">All</button>' +
                '<button class="basin-chip" data-basin="AL" onclick="toggleCompareBasin(this)">AL</button>' +
                '<button class="basin-chip" data-basin="EP" onclick="toggleCompareBasin(this)">EP</button>' +
                '<button class="basin-chip" data-basin="WP" onclick="toggleCompareBasin(this)">WP</button>' +
                '<button class="basin-chip" data-basin="IO" onclick="toggleCompareBasin(this)">IO</button>' +
                '<button class="basin-chip" data-basin="SH" onclick="toggleCompareBasin(this)">SH</button>' +
            '</div>' +
        '</div>' +
        '<div class="compare-filter-row compare-filter-grid">' +
            '<div class="compare-filter-cell"><label>Year</label><div class="compare-range-inputs">' +
                '<input type="number" id="compare-year-min' + sfx + '" class="ga-input ga-input-sm" placeholder="1997" oninput="updateCompareSearch()">' +
                '<span>&ndash;</span>' +
                '<input type="number" id="compare-year-max' + sfx + '" class="ga-input ga-input-sm" placeholder="2026" oninput="updateCompareSearch()">' +
            '</div></div>' +
            '<div class="compare-filter-cell"><label>Min Wind (kt)</label>' +
                '<input type="number" id="compare-wind-min' + sfx + '" class="ga-input ga-input-sm" placeholder="0" oninput="updateCompareSearch()">' +
            '</div>' +
            '<div class="compare-filter-cell"><label>Min RI (kt/24h)</label>' +
                '<input type="number" id="compare-ri-min' + sfx + '" class="ga-input ga-input-sm" placeholder="0" oninput="updateCompareSearch()">' +
            '</div>' +
        '</div>' +
        '<div class="compare-filter-row">' +
            '<span class="compare-filter-label">Sort:</span>' +
            '<select id="compare-sort' + sfx + '" class="ga-select ga-select-sm" onchange="updateCompareSearch()">' +
                '<option value="year-desc">Year (newest)</option>' +
                '<option value="year-asc">Year (oldest)</option>' +
                '<option value="wind-desc">Peak Wind</option>' +
                '<option value="ri-desc">RI Rate</option>' +
                '<option value="ace-desc">ACE</option>' +
            '</select>' +
            '<span class="compare-result-count" id="compare-result-count' + sfx + '"></span>' +
        '</div>' +
        '<div id="compare-search-results' + sfx + '" class="compare-search-results"></div>';
}

function _syncCompareBasinChips(container) {
    container.querySelectorAll('.compare-basin-chips .basin-chip').forEach(function (b) {
        var d = b.getAttribute('data-basin');
        b.classList.toggle('active', compareSearchBasins.indexOf(d) >= 0);
    });
}

window.updateCompareSearch = function () {
    clearTimeout(_compareSearchTimer);
    _compareSearchTimer = setTimeout(function () {
        // Update both panels (empty-state and inline)
        _doCompareSearch('');
        _doCompareSearch('inline');
    }, 150);
};

function _doCompareSearch(ctx) {
    var sfx = ctx === 'inline' ? '-i' : '';
    var resultsEl = document.getElementById('compare-search-results' + sfx);
    if (!resultsEl) return;

    var nameInput = document.getElementById('compare-search-name' + sfx);
    var nameQuery = nameInput ? nameInput.value.trim().toUpperCase() : '';
    var yearMin = parseInt((document.getElementById('compare-year-min' + sfx) || {}).value) || 0;
    var yearMax = parseInt((document.getElementById('compare-year-max' + sfx) || {}).value) || 9999;
    var windMin = parseInt((document.getElementById('compare-wind-min' + sfx) || {}).value) || 0;
    var riMin = parseInt((document.getElementById('compare-ri-min' + sfx) || {}).value) || 0;
    var sortBy = (document.getElementById('compare-sort' + sfx) || {}).value || 'year-desc';

    var filtered = allStorms.filter(function (s) {
        if (nameQuery && (!s.name || s.name.toUpperCase().indexOf(nameQuery) === -1)) return false;
        if (compareSearchBasins[0] !== 'ALL' && compareSearchBasins.indexOf(s.basin) === -1) return false;
        if (s.year < yearMin || s.year > yearMax) return false;
        if ((s.peak_wind_kt || 0) < windMin) return false;
        if (riMin > 0 && (s.ri_24h == null || s.ri_24h < riMin)) return false;
        return true;
    });

    var comparators = {
        'year-desc': function (a, b) { return (b.year || 0) - (a.year || 0); },
        'year-asc':  function (a, b) { return (a.year || 0) - (b.year || 0); },
        'wind-desc': function (a, b) { return (b.peak_wind_kt || 0) - (a.peak_wind_kt || 0); },
        'ri-desc':   function (a, b) { return (b.ri_24h || 0) - (a.ri_24h || 0); },
        'ace-desc':  function (a, b) { return (b.ace || 0) - (a.ace || 0); }
    };
    if (comparators[sortBy]) filtered.sort(comparators[sortBy]);

    var total = filtered.length;
    filtered = filtered.slice(0, 50);

    // Update count
    var countEl = document.getElementById('compare-result-count' + sfx);
    if (countEl) countEl.textContent = total + ' storms' + (total > 50 ? ' (showing 50)' : '');

    // Render results
    _renderCompareSearchResults(resultsEl, filtered);
}

function _renderCompareSearchResults(container, storms) {
    if (!storms || storms.length === 0) {
        container.innerHTML = '<div class="compare-result-empty">No storms match your filters.</div>';
        return;
    }

    var alreadySids = {};
    compareStorms.forEach(function (s) { alreadySids[s.sid] = true; });
    var atMax = compareStorms.length >= COMPARE_MAX;

    var html = '';
    storms.forEach(function (s, i) {
        var isAdded = alreadySids[s.sid];
        var rowClass = 'compare-result-row' + (isAdded ? ' added' : '');
        var cat = _windCategory(s.peak_wind_kt);

        html += '<div class="' + rowClass + '" data-sid="' + s.sid + '" ' +
            (isAdded || atMax ? '' : 'onclick="addCompareFromSearch(\'' + s.sid + '\')"') + '>' +
            '<span class="compare-result-name">' + (s.name || 'UNNAMED') + '</span>' +
            '<span class="compare-result-meta">' + seasonLabel(s) + '</span>' +
            '<span class="compare-result-meta basin-badge-sm">' + (s.basin || '?') + '</span>' +
            '<span class="compare-result-meta">' + (s.peak_wind_kt || '-') + ' kt' +
                (cat ? ' <span class="cat-label-sm">' + cat + '</span>' : '') + '</span>' +
            '<span class="compare-result-meta">' + (s.ri_24h != null ? 'RI +' + s.ri_24h : '') + '</span>' +
            (isAdded
                ? '<span class="compare-result-add added">Added</span>'
                : atMax
                    ? '<span class="compare-result-add added">Full</span>'
                    : '<button class="compare-result-add" onclick="event.stopPropagation();addCompareFromSearch(\'' + s.sid + '\')">+ Add</button>'
            ) +
            '</div>';
    });
    container.innerHTML = html;
}

function _windCategory(kt) {
    if (!kt || kt < 34) return '';
    if (kt < 64) return 'TS';
    if (kt < 83) return 'Cat1';
    if (kt < 96) return 'Cat2';
    if (kt < 113) return 'Cat3';
    if (kt < 137) return 'Cat4';
    return 'Cat5';
}

window.addCompareFromSearch = function (sid) {
    var storm = allStorms.find(function (s) { return s.sid === sid; });
    if (storm) addToCompare(storm);
};

window.addCurrentToCompare = function () {
    if (!selectedStorm) return;
    addToCompare(selectedStorm);
};

function addToCompare(storm) {
    _ga('ga_add_to_compare', { storm_name: storm.name, year: storm.year, basin: storm.basin });
    if (compareStorms.length >= COMPARE_MAX) {
        showToast('Maximum ' + COMPARE_MAX + ' storms for comparison');
        return;
    }
    if (compareStorms.some(function (s) { return s.sid === storm.sid; })) {
        showToast(storm.name + ' already in comparison');
        return;
    }
    compareStorms.push(storm);
    showToast(storm.name + ' (' + seasonLabel(storm) + ') added to comparison');
    renderCompareView();
    updateHashSilently();
    // Refresh search results to update "Added" badges
    _doCompareSearch('');
    _doCompareSearch('inline');
}

window.removeFromCompare = function (sid) {
    compareStorms = compareStorms.filter(function (s) { return s.sid !== sid; });
    renderCompareView();
    updateHashSilently();
    _doCompareSearch('');
    _doCompareSearch('inline');
};

window.clearCompare = function () {
    compareStorms = [];
    compareSearchVisible = false;
    renderCompareView();
    updateHashSilently();
};

window.setCompareAlign = function (mode) {
    compareAlign = mode;
    document.querySelectorAll('.compare-align').forEach(function (b) {
        b.classList.toggle('active', b.getAttribute('data-align') === mode);
    });
    if (compareStorms.length > 0) renderCompareTimeline();
};

var _cmpNeedsTracks = false;
function _cmpTracksArrived() {
    var tab = document.getElementById('tab-compare');
    if (_cmpNeedsTracks && compareStorms.length && tab && tab.classList.contains('active') &&
            compareStorms.every(function (s) { return !!allTracks[s.sid]; })) {
        renderCompareView();
    }
}

function renderCompareView() {
    var chips = document.getElementById('compare-chips');
    var empty = document.getElementById('compare-empty');
    var content = document.getElementById('compare-content');
    var tableWrap = document.getElementById('compare-table-wrap');
    var addBtn = document.getElementById('compare-add-btn');
    var inlinePanel = document.getElementById('compare-search-inline');

    // Render chips
    chips.innerHTML = compareStorms.map(function (s, i) {
        var c = COMPARE_COLORS[i % COMPARE_COLORS.length];
        return '<span class="compare-chip">' +
            '<span class="compare-chip-dot" style="background:' + c + '"></span>' +
            s.name + ' ' + seasonLabel(s) +
            '<span class="compare-chip-remove" onclick="removeFromCompare(\'' + s.sid + '\')">&times;</span>' +
            '</span>';
    }).join('');

    if (compareStorms.length === 0) {
        empty.style.display = '';
        content.style.display = 'none';
        tableWrap.style.display = 'none';
        if (addBtn) addBtn.style.display = 'none';
        if (inlinePanel) { inlinePanel.style.display = 'none'; inlinePanel.innerHTML = ''; }
        compareSearchVisible = false;
        // Hide IR comparison
        var irWrap = document.getElementById('compare-ir-wrap');
        if (irWrap) irWrap.style.display = 'none';
        // Stop any playing IR timers
        ['left','right'].forEach(function (side) {
            if (_cmpIR && _cmpIR[side] && _cmpIR[side].timer) {
                cancelAnimationFrame(_cmpIR[side].timer);
                _cmpIR[side].timer = null;
                _cmpIR[side].playing = false;
            }
        });
        // Cleanup MW comparison
        if (typeof _cleanupCompareMW === 'function') _cleanupCompareMW();
        // Auto-populate search results in empty state
        setTimeout(function () { _doCompareSearch(''); }, 50);
        return;
    }

    empty.style.display = 'none';
    content.style.display = '';
    tableWrap.style.display = '';
    if (addBtn) addBtn.style.display = '';

    // A shared Compare link restores as soon as the storm list is in, which is
    // before the ~40 MB of tracks: the charts drew empty and nothing redrew
    // them. Remember that, and loadData() renders again when the tracks land.
    _cmpNeedsTracks = compareStorms.some(function (s) { return !allTracks[s.sid]; });

    renderCompareTimeline();
    renderCompareMap();
    renderCompareTable();

    // Initialize side-by-side IR comparison if 2+ storms
    if (compareStorms.length >= 2 && typeof initCompareIR === 'function') {
        setTimeout(initCompareIR, 300);
    }
    // If MW mode is active, also init MW comparison
    if (compareStorms.length >= 2 && _compareMode === 'mw' && typeof initCompareMW === 'function') {
        setTimeout(initCompareMW, 400);
    }
}

function renderCompareTimeline() {
    var traces = [];
    var maxWind = 0;

    compareStorms.forEach(function (storm, idx) {
        var track = allTracks[storm.sid];
        if (!track || track.length === 0) return;

        var color = COMPARE_COLORS[idx % COMPARE_COLORS.length];
        var times = [];
        var winds = [];
        var pres = [];

        // Find reference point for alignment
        var refTime = null;
        if (compareAlign === 'genesis') {
            // Use genesis definition: first tropical/subtropical point w/ TD+ wind
            var genPt = _trackGenesisPoint(track);
            if (genPt && genPt.t) refTime = new Date(genPt.t).getTime();
        } else if (compareAlign === 'lmi') {
            var maxW = -1;
            for (var i = 0; i < track.length; i++) {
                if (track[i].w && track[i].w > maxW) {
                    maxW = track[i].w;
                    refTime = _parseUtcMs(track[i].t);
                }
            }
        }

        track.forEach(function (pt) {
            if (!pt.t) return;
            if (compareAlign === 'absolute') {
                times.push(pt.t);
            } else {
                // Hours relative to reference point
                var h = (new Date(pt.t).getTime() - refTime) / 3600000;
                times.push(Math.round(h * 10) / 10);
            }
            winds.push(pt.w);
            pres.push(pt.p);
            if (pt.w && pt.w > maxWind) maxWind = pt.w;
        });

        traces.push({
            x: times, y: winds,
            type: 'scatter', mode: 'lines+markers',
            name: storm.name + ' ' + seasonLabel(storm) + ' (wind)',
            line: { color: color, width: 2.5 },
            marker: { color: color, size: 5 },
            hovertemplate: '<b>' + storm.name + ' ' + seasonLabel(storm) + '</b><br>' +
                (compareAlign === 'absolute' ? '%{x|' + TCTime.plotly.utcYear + '}' : '%{x}') + '<br>Wind: %{y} kt<extra></extra>',
            yaxis: 'y'
        });

        // Pressure trace (thinner, dashed)
        if (compareStorms.length <= 3) {
            traces.push({
                x: times, y: pres,
                type: 'scatter', mode: 'lines',
                name: storm.name + ' ' + seasonLabel(storm) + ' (pres)',
                line: { color: color, width: 1, dash: 'dot' },
                hovertemplate: '<b>' + storm.name + ' ' + seasonLabel(storm) + '</b><br>Pressure: %{y} hPa<extra></extra>',
                yaxis: 'y2',
                showlegend: false
            });
        }
    });

    var xTitle = compareAlign === 'absolute' ? 'Date/Time' :
                 compareAlign === 'genesis' ? 'Hours from Genesis' : 'Hours from LMI';

    var shapes = [
        { type: 'rect', xref: 'paper', yref: 'y', x0: 0, x1: 1, y0: 0,   y1: 34,  fillcolor: 'rgba(96,165,250,0.06)', line: { width: 0 } },
        { type: 'rect', xref: 'paper', yref: 'y', x0: 0, x1: 1, y0: 34,  y1: 64,  fillcolor: 'rgba(52,211,153,0.06)', line: { width: 0 } },
        { type: 'rect', xref: 'paper', yref: 'y', x0: 0, x1: 1, y0: 64,  y1: 83,  fillcolor: 'rgba(251,191,36,0.06)', line: { width: 0 } },
        { type: 'rect', xref: 'paper', yref: 'y', x0: 0, x1: 1, y0: 83,  y1: 96,  fillcolor: 'rgba(251,146,60,0.06)', line: { width: 0 } },
        { type: 'rect', xref: 'paper', yref: 'y', x0: 0, x1: 1, y0: 96,  y1: 113, fillcolor: 'rgba(248,113,113,0.06)', line: { width: 0 } },
        { type: 'rect', xref: 'paper', yref: 'y', x0: 0, x1: 1, y0: 113, y1: 137, fillcolor: 'rgba(239,68,68,0.06)', line: { width: 0 } },
        { type: 'rect', xref: 'paper', yref: 'y', x0: 0, x1: 1, y0: 137, y1: 200, fillcolor: 'rgba(220,38,38,0.06)', line: { width: 0 } }
    ];

    var layout = Object.assign({}, PLOTLY_LAYOUT_BASE, {
        xaxis: {
            title: { text: xTitle, font: { size: 11, color: '#5b6573' } },
            tickfont: { size: 10, color: '#5b6573' },
            gridcolor: 'rgba(15, 22, 35,0.22)'
        },
        yaxis: {
            title: { text: 'Max Wind (kt)', font: { size: 11, color: '#00d4ff' } },
            tickfont: { size: 10, color: '#5b6573', family: 'JetBrains Mono' },
            gridcolor: 'rgba(15, 22, 35,0.22)',
            range: [0, Math.min(maxWind + 20, 200)]
        },
        yaxis2: {
            title: { text: 'Pressure (hPa)', font: { size: 11, color: '#a78bfa' } },
            tickfont: { size: 10, color: '#5b6573', family: 'JetBrains Mono' },
            overlaying: 'y', side: 'right',
            autorange: 'reversed', gridcolor: 'transparent'
        },
        shapes: shapes,
        showlegend: true,
        legend: {
            x: 0.01, y: 0.99,
            bgcolor: 'rgba(255,255,255,0.85)',
            bordercolor: 'rgba(15, 22, 35,0.08)',
            borderwidth: 1,
            font: { size: 10, color: '#0f1623' }
        },
        margin: { l: 55, r: 55, t: 10, b: 45 }
    });

    gaNewPlot('compare-timeline', traces, layout, PLOTLY_CONFIG);
}

function renderCompareMap() {
    if (compareMap) {
        compareMap.remove();
        compareMap = null;
    }

    compareMap = L.map('compare-map', {
        center: [20, -60], zoom: 3,
        zoomControl: true, worldCopyJump: true
    });
    L.tileLayer('https://{s}.basemaps.cartocdn.com/light_all/{z}/{x}/{y}{r}.png', {
        attribution: '&copy; CARTO', subdomains: 'abcd', maxZoom: 12
    }).addTo(compareMap);

    var allLats = [], allLons = [];

    compareStorms.forEach(function (storm, idx) {
        var track = allTracks[storm.sid];
        if (!track || track.length < 2) return;

        var color = COMPARE_COLORS[idx % COMPARE_COLORS.length];

        // Draw track segments — non-TC phases (disturbance, ET) shown thinner/dashed
        for (var i = 1; i < track.length; i++) {
            var p0 = track[i - 1], p1 = track[i];
            if (!p0.la || !p0.lo || !p1.la || !p1.lo) continue;
            var isTCPhase = _isTCNature(p1.n);
            L.polyline([[p0.la, p0.lo], [p1.la, p1.lo]], {
                color: color,
                weight: isTCPhase ? 3 : 1.5,
                opacity: isTCPhase ? 0.85 : 0.35,
                dashArray: isTCPhase ? null : '6,4'
            }).addTo(compareMap);
            allLats.push(p0.la, p1.la);
            allLons.push(p0.lo, p1.lo);
        }

        // Genesis marker (TD+ genesis, not first disturbance fix)
        var genCoords = _trackGenesis(track);
        var first = genCoords ? { la: genCoords[0], lo: genCoords[1] } : null;
        if (first) {
            L.circleMarker([first.la, first.lo], {
                radius: 5, color: color, fillColor: color,
                fillOpacity: 0.8, weight: 2
            }).bindTooltip(storm.name + ' ' + seasonLabel(storm) + ' (genesis)', {
                className: 'track-tooltip'
            }).addTo(compareMap);
        }

        // LMI marker
        var lmiPt = track.reduce(function (best, pt) {
            return (pt.w && (!best || pt.w > best.w)) ? pt : best;
        }, null);
        if (lmiPt && lmiPt.la && lmiPt.lo) {
            L.circleMarker([lmiPt.la, lmiPt.lo], {
                radius: 7, color: '#fff', fillColor: color,
                fillOpacity: 1, weight: 2
            }).bindTooltip(storm.name + ' ' + seasonLabel(storm) + ' LMI: ' + (lmiPt.w || '?') + ' kt', {
                className: 'track-tooltip'
            }).addTo(compareMap);
        }
    });

    // Fit bounds
    if (allLats.length > 0) {
        compareMap.fitBounds([
            [Math.min.apply(null, allLats) - 3, Math.min.apply(null, allLons) - 5],
            [Math.max.apply(null, allLats) + 3, Math.max.apply(null, allLons) + 5]
        ]);
    }
}

function renderCompareTable() {
    var html = '<table><thead><tr>' +
        '<th></th><th>Name</th><th>Year</th><th>Basin</th>' +
        '<th>Peak Wind</th><th>Min Pres</th><th>ACE</th><th>RI 24h</th><th>Duration</th>' +
        '</tr></thead><tbody>';

    compareStorms.forEach(function (s, idx) {
        var c = COMPARE_COLORS[idx % COMPARE_COLORS.length];
        var track = allTracks[s.sid] || [];
        var duration = _tcDuration(track);
        if (!duration && s.start_date && s.end_date) {
            // Fallback if no nature data: use total track span
            var days = Math.round((new Date(s.end_date) - new Date(s.start_date)) / 86400000);
            duration = days + 'd';
        }
        html += '<tr>' +
            '<td><span class="compare-chip-dot" style="background:' + c + '"></span></td>' +
            '<td style="font-family:DM Sans;font-weight:600;color:' + c + '">' + s.name + '</td>' +
            '<td>' + seasonLabel(s) + '</td>' +
            '<td>' + (s.basin || '-') + '</td>' +
            '<td>' + (s.peak_wind_kt || '-') + ' kt</td>' +
            '<td>' + (s.min_pres_hpa || '-') + '</td>' +
            '<td>' + (s.ace || 0).toFixed(1) + '</td>' +
            '<td>' + (s.ri_24h != null ? '+' + s.ri_24h + ' kt' : '-') + '</td>' +
            '<td>' + duration + '</td>' +
            '</tr>';
    });

    html += '</tbody></table>';
    document.getElementById('compare-table').innerHTML = html;
}


// ── Analog Storm Finder ─────────────────────────────────────

var analogReference = null;      // The storm being matched against
var analogResults = [];          // Computed results (top 20)
var analogChecked = {};          // SID → boolean for checkboxes
var analogBasinMode = 'same';    // 'same' or 'ALL'

window.openAnalogFinder = function () {
    if (!selectedStorm) {
        showToast('Select a storm first');
        return;
    }
    analogReference = selectedStorm;
    analogChecked = {};
    document.getElementById('analog-modal-title').textContent =
        'Analogs for ' + selectedStorm.name + ' (' + selectedStorm.year + ')';
    document.getElementById('analog-modal').style.display = 'flex';
    document.body.classList.add('modal-open');
    _hideBackgroundElements();
    updateAnalogResults();
};

window.closeAnalogFinder = function () {
    document.getElementById('analog-modal').style.display = 'none';
    document.body.classList.remove('modal-open');
    _showBackgroundElements();
};

// Hide EVERYTHING behind modals — the only truly bulletproof fix for
// elements bleeding through fixed-position overlays.
function _hideBackgroundElements() {
    var main = document.getElementById('global-main');
    if (main) main.style.display = 'none';
    var tabs = document.querySelector('.ga-tabs');
    if (tabs) tabs.style.display = 'none';
}
function _showBackgroundElements() {
    var main = document.getElementById('global-main');
    if (main) main.style.display = '';
    var tabs = document.querySelector('.ga-tabs');
    if (tabs) tabs.style.display = '';
    // Leaflet maps need a size refresh after being re-shown
    setTimeout(function () {
        if (stormMap) stormMap.invalidateSize();
        if (detailMap) detailMap.invalidateSize();
        if (compareMap) compareMap.invalidateSize();
    }, 50);
}

window.toggleAnalogBasin = function (btn) {
    var mode = btn.getAttribute('data-basin');
    analogBasinMode = mode;
    document.querySelectorAll('.analog-basin-filter .basin-chip').forEach(function (b) {
        b.classList.toggle('active', b.getAttribute('data-basin') === mode);
    });
    updateAnalogResults();
};

window.toggleAnalogCheck = function (sid) {
    analogChecked[sid] = !analogChecked[sid];
    var count = Object.keys(analogChecked).filter(function (k) { return analogChecked[k]; }).length;
    document.getElementById('analog-selected-count').textContent = count + ' selected';
};

window.compareSelectedAnalogs = function () {
    // Add reference storm + checked analogs to comparison
    compareStorms = [];
    addToCompare(analogReference);
    analogResults.forEach(function (r) {
        if (analogChecked[r.storm.sid]) {
            addToCompare(r.storm);
        }
    });
    closeAnalogFinder();
    switchTab('compare');
};

window.updateAnalogResults = function () {
    if (!analogReference) return;

    // Read weights from sliders
    var weights = {
        peak:    parseInt(document.getElementById('aw-peak').value),
        ri:      parseInt(document.getElementById('aw-ri').value),
        genesis: parseInt(document.getElementById('aw-genesis').value),
        track:   parseInt(document.getElementById('aw-track').value),
        season:  parseInt(document.getElementById('aw-season').value),
        ace:     parseInt(document.getElementById('aw-ace').value)
    };

    // Update displayed values
    document.getElementById('aw-peak-val').textContent = weights.peak;
    document.getElementById('aw-ri-val').textContent = weights.ri;
    document.getElementById('aw-genesis-val').textContent = weights.genesis;
    document.getElementById('aw-track-val').textContent = weights.track;
    document.getElementById('aw-season-val').textContent = weights.season;
    document.getElementById('aw-ace-val').textContent = weights.ace;

    var totalWeight = weights.peak + weights.ri + weights.genesis + weights.track + weights.season + weights.ace;
    if (totalWeight === 0) totalWeight = 1;

    var ref = analogReference;
    var refTrack = allTracks[ref.sid] || [];
    var refGenesis = _trackGenesis(refTrack);
    var refLMI = _trackLMI(refTrack);
    var refDOY = _stormDOY(ref);

    // Score all storms
    var scored = [];
    for (var i = 0; i < allStorms.length; i++) {
        var s = allStorms[i];
        if (s.sid === ref.sid) continue;
        if (analogBasinMode === 'same' && s.basin !== ref.basin) continue;

        var score = 0;

        // Peak intensity (0-1)
        if (weights.peak > 0 && ref.peak_wind_kt != null && s.peak_wind_kt != null) {
            score += weights.peak * (1 - Math.min(Math.abs(ref.peak_wind_kt - s.peak_wind_kt) / 100, 1));
        }

        // RI rate
        if (weights.ri > 0 && ref.ri_24h != null && s.ri_24h != null) {
            score += weights.ri * (1 - Math.min(Math.abs(ref.ri_24h - s.ri_24h) / 60, 1));
        }

        // Genesis location (haversine)
        if (weights.genesis > 0 && refGenesis) {
            var sGenesis = _trackGenesis(allTracks[s.sid] || []);
            if (sGenesis) {
                var dist = _haversineKm(refGenesis[0], refGenesis[1], sGenesis[0], sGenesis[1]);
                score += weights.genesis * (1 - Math.min(dist / 3000, 1));
            }
        }

        // Track shape (genesis→LMI bearing + distance)
        if (weights.track > 0 && refGenesis && refLMI) {
            var sTrack = allTracks[s.sid] || [];
            var sGenesis = _trackGenesis(sTrack);
            var sLMI = _trackLMI(sTrack);
            if (sGenesis && sLMI) {
                var refBearing = _bearing(refGenesis[0], refGenesis[1], refLMI[0], refLMI[1]);
                var sBearing = _bearing(sGenesis[0], sGenesis[1], sLMI[0], sLMI[1]);
                var bearingDiff = Math.abs(refBearing - sBearing);
                if (bearingDiff > 180) bearingDiff = 360 - bearingDiff;
                var refDist = _haversineKm(refGenesis[0], refGenesis[1], refLMI[0], refLMI[1]);
                var sDist = _haversineKm(sGenesis[0], sGenesis[1], sLMI[0], sLMI[1]);
                var distScore = 1 - Math.min(Math.abs(refDist - sDist) / 2000, 1);
                var bearingScore = 1 - bearingDiff / 180;
                score += weights.track * (bearingScore * 0.5 + distScore * 0.5);
            }
        }

        // Time of year (circular DOY)
        if (weights.season > 0 && refDOY != null) {
            var sDOY = _stormDOY(s);
            if (sDOY != null) {
                var doyDiff = Math.abs(refDOY - sDOY);
                if (doyDiff > 182) doyDiff = 365 - doyDiff;
                score += weights.season * (1 - doyDiff / 182);
            }
        }

        // ACE
        if (weights.ace > 0 && ref.ace != null && s.ace != null) {
            score += weights.ace * (1 - Math.min(Math.abs(ref.ace - s.ace) / 50, 1));
        }

        scored.push({ storm: s, score: score / totalWeight });
    }

    // Sort and take top 20
    scored.sort(function (a, b) { return b.score - a.score; });
    analogResults = scored.slice(0, 20);

    // Render results table
    _renderAnalogTable();
};

function _renderAnalogTable() {
    var container = document.getElementById('analog-results');
    if (analogResults.length === 0) {
        container.innerHTML = '<p style="color:#8b9ec2;text-align:center;padding:20px;">No matching storms found.</p>';
        return;
    }

    // Reference storm row
    var ref = analogReference;
    var html = '<table><thead><tr>' +
        '<th></th><th>#</th><th>Name</th><th>Year</th><th>Basin</th>' +
        '<th>Peak</th><th>RI 24h</th><th>ACE</th><th>Score</th>' +
        '</tr></thead><tbody>' +
        '<tr style="background:rgba(46,125,255,0.1);border-bottom:2px solid var(--blue);">' +
        '<td style="text-align:center;font-size:0.7rem;color:#00d4ff;">REF</td>' +
        '<td></td>' +
        '<td style="color:' + getIntensityColor(ref.peak_wind_kt) + ';font-family:DM Sans;font-weight:600">' + (ref.name || 'UNNAMED') + '</td>' +
        '<td>' + ref.year + '</td>' +
        '<td>' + (ref.basin || '-') + '</td>' +
        '<td style="font-weight:600">' + (ref.peak_wind_kt || '-') + '</td>' +
        '<td style="font-weight:600">' + (ref.ri_24h != null ? '+' + ref.ri_24h : '-') + '</td>' +
        '<td style="font-weight:600">' + (ref.ace || 0).toFixed(1) + '</td>' +
        '<td style="color:#00d4ff;">—</td>' +
        '</tr>';

    analogResults.forEach(function (r, i) {
        var s = r.storm;
        var checked = analogChecked[s.sid] ? ' checked' : '';
        var pct = Math.round(r.score * 100);
        var barW = Math.max(pct * 0.8, 2);
        html += '<tr>' +
            '<td><input type="checkbox" onchange="toggleAnalogCheck(\'' + s.sid + '\')"' + checked + '></td>' +
            '<td>' + (i + 1) + '</td>' +
            '<td style="color:' + getIntensityColor(s.peak_wind_kt) + ';font-family:DM Sans;font-weight:600">' + (s.name || 'UNNAMED') + '</td>' +
            '<td>' + seasonLabel(s) + '</td>' +
            '<td>' + (s.basin || '-') + '</td>' +
            '<td>' + (s.peak_wind_kt || '-') + '</td>' +
            '<td>' + (s.ri_24h != null ? '+' + s.ri_24h : '-') + '</td>' +
            '<td>' + (s.ace || 0).toFixed(1) + '</td>' +
            '<td>' + pct + '%<span class="analog-score-bar" style="width:' + barW + 'px"></span></td>' +
            '</tr>';
    });

    html += '</tbody></table>';
    container.innerHTML = html;
}

// ── Analog helper functions ─────────────────────────────────

/**
 * Genesis = first track point classified as a tropical or subtropical cyclone
 * with a closed circulation, per standard TC community genesis definitions.
 *
 * Priority:
 * 1. First point with NATURE = TS/SS (tropical/subtropical) AND wind >= 25 kt
 * 2. First point with NATURE = TS/SS (if wind data missing but nature exists)
 * 3. First point with wind >= 25 kt (if nature field not yet in track data)
 * 4. First valid coordinate (ultimate fallback for sparse records)
 */
function _trackGenesis(track) {
    if (!track) return null;
    var hasNature = track.some(function (p) { return p.n; });
    if (hasNature) {
        // Best: nature is tropical/subtropical AND has TD+ wind
        for (var i = 0; i < track.length; i++) {
            var p = track[i];
            if (p.la != null && p.lo != null && (p.n === 'TS' || p.n === 'SS') && p.w != null && p.w >= 25) {
                return [p.la, p.lo];
            }
        }
        // Nature-only fallback (no wind data at genesis point)
        for (var i = 0; i < track.length; i++) {
            var p = track[i];
            if (p.la != null && p.lo != null && (p.n === 'TS' || p.n === 'SS')) {
                return [p.la, p.lo];
            }
        }
    }
    // Wind-only fallback (nature field not yet in track data)
    for (var i = 0; i < track.length; i++) {
        if (track[i].la != null && track[i].lo != null && track[i].w != null && track[i].w >= 25) {
            return [track[i].la, track[i].lo];
        }
    }
    // Ultimate fallback: first valid coordinate
    for (var i = 0; i < track.length; i++) {
        if (track[i].la != null && track[i].lo != null) return [track[i].la, track[i].lo];
    }
    return null;
}

/**
 * Same logic as _trackGenesis but returns the full track point object
 * (with t, la, lo, w, p, n fields) instead of just [lat, lon].
 */
function _trackGenesisPoint(track) {
    if (!track) return null;
    var hasNature = track.some(function (p) { return p.n; });
    if (hasNature) {
        for (var i = 0; i < track.length; i++) {
            var p = track[i];
            if (p.la != null && p.lo != null && (p.n === 'TS' || p.n === 'SS') && p.w != null && p.w >= 25) return p;
        }
        for (var i = 0; i < track.length; i++) {
            var p = track[i];
            if (p.la != null && p.lo != null && (p.n === 'TS' || p.n === 'SS')) return p;
        }
    }
    for (var i = 0; i < track.length; i++) {
        if (track[i].la != null && track[i].lo != null && track[i].w != null && track[i].w >= 25) return track[i];
    }
    for (var i = 0; i < track.length; i++) {
        if (track[i].la != null && track[i].lo != null) return track[i];
    }
    return null;
}

function _trackLMI(track) {
    if (!track) return null;
    var best = null;
    for (var i = 0; i < track.length; i++) {
        if (track[i].w && (!best || track[i].w > best.w)) best = track[i];
    }
    return best && best.la != null ? [best.la, best.lo] : null;
}

/**
 * Compute TC-only duration: time span where NATURE is TS or SS.
 * Returns string like "5d" or "3.5d", or '' if no nature data.
 */
function _tcDuration(track) {
    if (!track || !track.some(function (p) { return p.n; })) return '';
    var tcPoints = track.filter(function (p) {
        return p.t && (p.n === 'TS' || p.n === 'SS');
    });
    if (tcPoints.length < 2) return tcPoints.length === 1 ? '<1d' : '';
    var first = new Date(tcPoints[0].t).getTime();
    var last = new Date(tcPoints[tcPoints.length - 1].t).getTime();
    var days = (last - first) / 86400000;
    return days < 1 ? '<1d' : (days % 1 > 0.2 ? days.toFixed(1) + 'd' : Math.round(days) + 'd');
}

/** Returns true if nature code indicates a TC phase (tropical or subtropical). */
function _isTCNature(n) {
    // If no nature data, assume TC (backward compat with pre-nature track data)
    if (!n) return true;
    return n === 'TS' || n === 'SS';
}

function _stormDOY(storm) {
    if (!storm.start_date) return null;
    var d = new Date(storm.start_date);
    var start = new Date(d.getFullYear(), 0, 0);
    return Math.floor((d - start) / 86400000);
}

function _haversineKm(lat1, lon1, lat2, lon2) {
    var R = 6371;
    var dLat = (lat2 - lat1) * Math.PI / 180;
    var dLon = (lon2 - lon1) * Math.PI / 180;
    var a = Math.sin(dLat / 2) * Math.sin(dLat / 2) +
            Math.cos(lat1 * Math.PI / 180) * Math.cos(lat2 * Math.PI / 180) *
            Math.sin(dLon / 2) * Math.sin(dLon / 2);
    return R * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
}

function _bearing(lat1, lon1, lat2, lon2) {
    var dLon = (lon2 - lon1) * Math.PI / 180;
    var y = Math.sin(dLon) * Math.cos(lat2 * Math.PI / 180);
    var x = Math.cos(lat1 * Math.PI / 180) * Math.sin(lat2 * Math.PI / 180) -
            Math.sin(lat1 * Math.PI / 180) * Math.cos(lat2 * Math.PI / 180) * Math.cos(dLon);
    return (Math.atan2(y, x) * 180 / Math.PI + 360) % 360;
}

function renderDetailMap(track, storm) {
    // Destroy existing map and IR overlay references
    irOverlayLayer = null;
    _ctxOverlay = null; _ctxOverlayMap = null; _ctxShownKey = null;
    irPositionMarker = null;
    hovCenterMarker = null;
    hovRejectMarker = null;
    irTrackVisible = true;
    detailTrackElements = [];
    var trackBtn = document.getElementById('ir-track-toggle-btn');
    if (trackBtn) trackBtn.classList.add('active');
    if (detailMap) {
        detailMap.remove();
        detailMap = null;
    }

    // Create map centered on storm
    var centerLat = storm.lmi_lat || storm.genesis_lat || 20;
    var centerLon = storm.lmi_lon || storm.genesis_lon || -60;

    detailMap = L.map('detail-map', {
        center: [centerLat, centerLon],
        zoom: 4,
        zoomControl: true,
        worldCopyJump: true,
        // Continuous fractional zoom (no integer-level tiering), native wheel
        zoomSnap: 0,
        zoomDelta: 0.5
    });

    _archDetailBasemap = L.tileLayer('https://{s}.basemaps.cartocdn.com/light_all/{z}/{x}/{y}{r}.png', {
        attribution: '&copy; CARTO',
        subdomains: 'abcd',
        maxZoom: 12
    }).addTo(detailMap);

    // Create a pane for coastline outlines that renders ABOVE IR imagery
    // Leaflet default pane z-index: tile=200, overlay=400, shadow=500, marker=600
    // We put coastlines at z=450 — above IR overlays (400) but below markers (600)
    detailMap.createPane('coastlines');
    detailMap.getPane('coastlines').style.zIndex = 450;
    detailMap.getPane('coastlines').style.pointerEvents = 'none';

    // Dropsonde pane sits above the IR/MW/radar imageOverlays (which set
    // zIndex=640-650 on their IMG elements). markerPane (z=600) was being
    // visually occluded by the IR overlay even though it's a higher pane —
    // the imageOverlay's per-element zIndex wins inside the overlayPane
    // stacking context. A dedicated pane at z=660 puts sonde polylines +
    // markers reliably on top.
    detailMap.createPane('sondes');
    detailMap.getPane('sondes').style.zIndex = 660;

    // Wind-field wedges/swath must also beat the IR imageOverlay (z 640-650)
    // but stay under sonde markers (660).
    detailMap.createPane('windfield');
    detailMap.getPane('windfield').style.zIndex = 655;

    // Load Natural Earth 110m coastlines as thin dark outlines above IR
    // Source: Natural Earth via GitHub (simplified 110m resolution, ~30KB)
    _loadCoastlineOverlay(detailMap);

    // Draw track — TC phases (TS/SS) get thick solid lines,
    // non-TC phases (DS=disturbance, ET=extratropical) get thin dashed lines
    detailTrackElements = [];
    for (var i = 1; i < track.length; i++) {
        var p0 = track[i - 1];
        var p1 = track[i];
        if (!p0.la || !p0.lo || !p1.la || !p1.lo) continue;

        var isTCPhase = _isTCNature(p1.n);
        var color = isTCPhase ? getIntensityColor(p1.w) : '#6b7280';
        var weight = isTCPhase ? 3.5 : 1.5;
        var opacity = isTCPhase ? 0.9 : 0.5;
        var dashArray = isTCPhase ? null : '6,4';
        var seg = L.polyline(
            [[p0.la, p0.lo], [p1.la, p1.lo]],
            { color: color, weight: weight, opacity: opacity, dashArray: dashArray }
        ).addTo(detailMap);
        detailTrackElements.push(seg);
    }

    // Add markers at key points
    var validPts = track.filter(function (p) { return p.la && p.lo; });
    if (validPts.length > 0) {
        // Genesis marker (first tropical/subtropical point w/ TD+ intensity)
        trackAnnotationMarkers = [];
        var genPt = _trackGenesisPoint(track);
        var gen = genPt || validPts[0]; // fallback to first point if no genesis found
        var genM = L.circleMarker([gen.la, gen.lo], {
            radius: 6, color: '#fff', fillColor: '#60a5fa', fillOpacity: 1, weight: 2
        }).bindTooltip('Genesis: ' + TCTime.utc(gen.t, { time: false, year: true }), { className: 'track-tooltip' }).addTo(detailMap);
        trackAnnotationMarkers.push(genM);
        detailTrackElements.push(genM);

        // LMI marker
        var lmiPt = validPts.reduce(function (max, p) { return (p.w || 0) > (max.w || 0) ? p : max; }, validPts[0]);
        if (lmiPt) {
            var lmiM = L.circleMarker([lmiPt.la, lmiPt.lo], {
                radius: 8, color: '#fff', fillColor: getIntensityColor(lmiPt.w), fillOpacity: 1, weight: 2
            }).bindTooltip('Peak: ' + (lmiPt.w || '?') + ' kt @ ' + TCTime.utc(lmiPt.t, { time: false, year: true }), { className: 'track-tooltip' }).addTo(detailMap);
            trackAnnotationMarkers.push(lmiM);
            detailTrackElements.push(lmiM);
        }

        // End marker
        var end = validPts[validPts.length - 1];
        var endM = L.circleMarker([end.la, end.lo], {
            radius: 5, color: '#fff', fillColor: '#6b7280', fillOpacity: 1, weight: 2
        }).bindTooltip('Dissipation: ' + TCTime.utc(end.t, { time: false, year: true }), { className: 'track-tooltip' }).addTo(detailMap);
        trackAnnotationMarkers.push(endM);
        detailTrackElements.push(endM);

        // Center on peak-intensity point at a fixed zoom so the storm
        // always fills the map panel. fitBounds on a full lifecycle track
        // (e.g. Dorian, Sandy) zooms out to hemispheric scale, leaving
        // the storm itself as a dot; IR frame-fit will re-center on the
        // current frame once IR loads.
        var peakIdx = 0, peakVm = -1;
        for (var pi = 0; pi < validPts.length; pi++) {
            if ((validPts[pi].vm || 0) > peakVm) { peakVm = validPts[pi].vm || 0; peakIdx = pi; }
        }
        var peakPt = validPts[peakIdx];
        detailMap.setView([peakPt.la, peakPt.lo], 5, { animate: false });
    }
}

// ══════════════════════════════════════════════════════════════
//  HURSAT IR ANIMATION
// ══════════════════════════════════════════════════════════════

// Backend IR coverage floors (see global_archive_api.py): HURSAT-B1 1978-2015,
// GridSat-B1 1980-2024, MergIR 1998-present.  The `hursat` flag in
// ibtracs_storms.json was never populated (it is false for every storm), so the
// year floor is what actually decides whether satellite imagery exists.  This
// gate used to read `storm.year >= 1998` (the MergIR floor), which silently hid
// IR for every pre-1998 storm even though the API serves GridSat/HURSAT frames.
var IR_MIN_YEAR = 1978;
function stormHasIR(storm) {
    return !!(storm && (storm.hursat || storm.year >= IR_MIN_YEAR));
}

// `.ir-bar` and `.ir-map-controls` both carry `display: block !important`, which
// outranks an inline `display:none` — hiding the playback bar has to go through
// a class.  Without this a storm with no IR still shows a dead Play/slider bar.
function setIRControlsVisible(show) {
    var el = document.getElementById('ir-map-controls');
    if (!el) return;
    el.classList.toggle('ir-hidden', !show);
    el.style.display = show ? '' : 'none';
}

function loadHURSAT(storm) {
    _ga('ga_load_ir_imagery', { sid: storm.sid, storm_name: storm.name, year: storm.year });
    irFrames = [];
    irMeta = null;
    irFrameIdx = 0;
    irPrefetchActive = 0;
    irFailedFrames = {};
    irInFlight = {};
    irFrameAttempts = {};
    irFrameRetryAt = {};
    if (_irRetryTimer) { clearTimeout(_irRetryTimer); _irRetryTimer = null; }
    irFollowZoomSet = false;
    stopIRPlayback();
    removeIROverlay();

    // Build track data for MergIR (needed for storm-centered subsetting)
    var track = allTracks[storm.sid] || [];
    var trackParam = track.length > 0 ? '&track=' + encodeURIComponent(JSON.stringify(track)) : '';

    // Pass storm longitude for satellite viewing angle selection (HURSAT dedup)
    var lonParam = storm.lmi_lon != null ? '&storm_lon=' + storm.lmi_lon : '';

    // Use unified IR endpoint (auto-selects HURSAT vs MergIR)
    var metaUrl = API_BASE + '/global/ir/meta?sid=' + encodeURIComponent(storm.sid) + trackParam + lonParam;

    // Fall back to HURSAT-only endpoint if unified fails
    var fallbackUrl = API_BASE + '/global/hursat/meta?sid=' + encodeURIComponent(storm.sid) + lonParam;

    document.getElementById('ir-status').textContent = 'Checking satellite data...';

    // Use prefetched metadata if available (from selectStorm early prefetch)
    var metaPromise;
    if (irMetaPrefetchCache[storm.sid]) {
        metaPromise = Promise.resolve(irMetaPrefetchCache[storm.sid]);
    } else {
        metaPromise = fetch(metaUrl)
            .then(function (r) {
                if (!r.ok) throw new Error('IR metadata not available');
                return r.json();
            })
            .catch(function () {
                return fetch(fallbackUrl).then(function (r) {
                    if (!r.ok) throw new Error('HURSAT metadata not available');
                    return r.json();
                });
            });
    }

    metaPromise.then(function (meta) {
            // A faster click on another storm superseded this load.
            if (!selectedStorm || selectedStorm.sid !== storm.sid) return;
            if (!meta.available || meta.n_frames === 0) {
                var reason = meta.reason || 'No satellite frames found';
                document.getElementById('ir-status').textContent = reason;
                document.getElementById('ir-toggle-wrap').style.display = 'none';
                return;
            }
            irMeta = meta;
            setTimeout(_gaStripDraw, 0);
            // CDN hit/miss tallies gate the direct-fetch probe, and coverage is
            // per storm — carrying them across storms would let one uncached
            // storm disable the fast path for every storm opened after it.
            _irCdnHits = 0;
            _irCdnMisses = 0;
            document.getElementById('ir-slider').max = meta.n_frames - 1;
            document.getElementById('ir-slider').value = 0;

            var sourceLabel = meta.source === 'mergir' ? 'MergIR 4km' : (meta.source === 'gridsat' ? 'GridSat-B1' : 'HURSAT-B1');
            document.getElementById('ir-status').textContent =
                meta.n_frames + ' frames (' + sourceLabel + ')';
            var badge = document.getElementById('ir-source-badge');
            badge.textContent = sourceLabel;
            badge.title = (meta.source === 'mergir' ? 'NASA GES DISC MergIR (doi:10.5067/P4HZB9N27EKU)' : meta.source === 'gridsat' ? 'NOAA NCEI GridSat-B1 CDR (doi:10.7289/V59P2ZKR)' : 'NOAA NCEI HURSAT-B1') + ' — click for data credits and citations';

            // Auto-show IR overlay
            irOverlayVisible = true;
            // Hide genesis/LMI/dissipation markers so they don't obscure IR
            trackAnnotationMarkers.forEach(function (m) { if (detailMap) detailMap.removeLayer(m); });
            var toggleBtn = document.getElementById('ir-toggle-btn');
            toggleBtn.classList.add('active');
            setIRControlsVisible(true);
            var irCbar = document.getElementById('ir-colorbar-strip');
            if (irCbar) irCbar.style.display = 'flex';
            if (detailMap) setTimeout(function () { detailMap.invalidateSize(); }, 50);

            // Show loading state for first frame
            var loadingEl = document.getElementById('ir-frame-loading');
            if (loadingEl) loadingEl.style.display = 'flex';
            if (meta.source === 'hursat') {
                setIRLoadingText('Downloading satellite archive...\nThis may take up to 60 seconds');
            } else {
                setIRLoadingText('Loading satellite imagery...');
            }

            // Determine starting frame: sync to FL mission if already loaded, else frame 0
            var startIdx = 0;
            if (_gaFLAutoSync && _gaFLData && _gaFLData.summary) {
                // FL data loaded before IR — sync to mission midpoint
                var smry = _gaFLData.summary;
                if (smry.start_time && smry.end_time && _gaFLMissions) {
                    var sel = document.getElementById('ga-fl-mission-select');
                    var mis = sel ? _gaFLMissions[sel.selectedIndex] : null;
                    if (mis && mis.datetime) {
                        var st2 = smry.start_time.split(':'), et2 = smry.end_time.split(':');
                        var ss2 = parseInt(st2[0]) * 3600 + parseInt(st2[1]) * 60;
                        var es2 = parseInt(et2[0]) * 3600 + parseInt(et2[1]) * 60;
                        if (es2 < ss2) es2 += 86400;
                        var midMs = new Date(mis.datetime + 'T00:00:00Z').getTime() + ((ss2 + es2) / 2) * 1000;
                        var bestD = Infinity;
                        for (var fi = 0; fi < meta.frames.length; fi++) {
                            if (!meta.frames[fi] || !meta.frames[fi].datetime) continue;
                            var fd = new Date(meta.frames[fi].datetime.replace(' UTC', 'Z').replace(' ', 'T'));
                            var dd = Math.abs(fd.getTime() - midMs);
                            if (dd < bestD) { bestD = dd; startIdx = fi; }
                        }
                    }
                }
            }
            irFrameIdx = startIdx;
            if (irFirstFrameCache[storm.sid] && startIdx === 0) {
                // First frame was already prefetched — display instantly
                irFrames[0] = irFirstFrameCache[storm.sid];
                delete irFirstFrameCache[storm.sid]; // Free memory
                displayIROnMap(irFrames[0]);
                updateIRMeta(0);
                var loadingEl2 = document.getElementById('ir-frame-loading');
                if (loadingEl2) loadingEl2.style.display = 'none';
                prefetchIRFrames(0);
            } else {
                if (irFirstFrameCache[storm.sid]) delete irFirstFrameCache[storm.sid];
                loadIRFrame(startIdx);
            }

            // Prefetching is triggered by loadIRFrame's callback (or above)
        })
        .catch(function (err) {
            TCErrors.show(document.getElementById('ir-status'), err, 'satellite imagery for this storm',
                function () { loadHURSAT(storm); });
            document.getElementById('ir-toggle-wrap').style.display = 'none';
        });
}

function removeIROverlay() {
    if (irOverlayLayer && detailMap) {
        try { detailMap.removeLayer(irOverlayLayer); } catch (e) {}
    }
    irOverlayLayer = null;
    _ctxRemove();
    if (irPositionMarker && detailMap) {
        try { detailMap.removeLayer(irPositionMarker); } catch (e) {}
    }
    if (hovCenterMarker && detailMap) {
        try { detailMap.removeLayer(hovCenterMarker); } catch (e) {}
    }
    if (hovRejectMarker && detailMap) {
        try { detailMap.removeLayer(hovRejectMarker); } catch (e) {}
    }
    // Clear intensity chart marker
    _lastMarkerDt = null;
    if (typeof updateIntensityMarker === 'function') {
        updateIntensityMarker(null);
    }
    irPositionMarker = null;
    hovCenterMarker = null;
    irOverlayVisible = false;
    // Clear Tb hover state
    irCurrentTbData = null;
    irCurrentTbRows = 0;
    irCurrentTbCols = 0;
    irCurrentBounds = null;
    if (irTbTooltip && detailMap) {
        try { detailMap.closePopup(irTbTooltip); } catch (e) {}
    }
    // IR clock stopped — hand the wind-field overlay its manual slider back
    if (_wfVisible) _wfSyncSliderVisibility();
}

window.toggleIROverlay = function () {
    if (!irMeta) return;
    irOverlayVisible = !irOverlayVisible;

    var toggleBtn = document.getElementById('ir-toggle-btn');

    if (irOverlayVisible) {
        toggleBtn.classList.add('active');
        setIRControlsVisible(true);
        var irCbar2 = document.getElementById('ir-colorbar-strip');
        if (irCbar2) irCbar2.style.display = 'flex';
        if (detailMap) setTimeout(function () { detailMap.invalidateSize(); }, 50);
        // Reposition MW controls
        setTimeout(_repositionMWControls, 50);
        // Hide track annotation markers so they don't obscure IR
        trackAnnotationMarkers.forEach(function (m) { if (detailMap) detailMap.removeLayer(m); });
        if (irOverlayLayer && detailMap) {
            irOverlayLayer.addTo(detailMap);
            irOverlayLayer.setOpacity(irOpacity);
        }
        if (irPositionMarker && detailMap) {
            irPositionMarker.addTo(detailMap);
        }
        if (irFrames[irFrameIdx]) {
            displayIROnMap(irFrames[irFrameIdx]);
        } else {
            loadIRFrame(irFrameIdx);
        }
    } else {
        toggleBtn.classList.remove('active');
        setIRControlsVisible(false);
        var irCbar3 = document.getElementById('ir-colorbar-strip');
        if (irCbar3) irCbar3.style.display = 'none';
        if (detailMap) setTimeout(function () { detailMap.invalidateSize(); }, 50);
        _repositionMWControls();
        stopIRPlayback();
        if (irOverlayLayer && detailMap) {
            detailMap.removeLayer(irOverlayLayer);
        }
        _ctxRemove();
        if (irPositionMarker && detailMap) {
            detailMap.removeLayer(irPositionMarker);
        }
        // Restore track annotation markers
        trackAnnotationMarkers.forEach(function (m) { if (detailMap) m.addTo(detailMap); });
        // Close Tb hover tooltip
        if (irTbTooltip && detailMap) {
            try { detailMap.closePopup(irTbTooltip); } catch (e) {}
        }
        // Remove intensity chart time marker
        updateIntensityMarker(null);
        // IR clock stopped — hand the wind-field overlay its manual slider back
        if (_wfVisible) _wfSyncSliderVisibility();
    }
};

window.cycleIROpacity = function () {
    irOpacityIdx = (irOpacityIdx + 1) % irOpacityLevels.length;
    irOpacity = irOpacityLevels[irOpacityIdx];
    if (_ctxOverlay) { try { _ctxOverlay.setOpacity(irOpacity); } catch (e) {} }
    document.getElementById('ir-opacity-label').textContent = Math.round(irOpacity * 100) + '%';
    if (irOverlayLayer) {
        irOverlayLayer.setOpacity(irOpacity);
    }
};

/** Pixels of the detail map hidden under the chrome that floats over it:
 *  the title card (with the phone layer strip), the desktop rail, the IR
 *  loop bar and the side panel (a right-hand column on desktop, a bottom
 *  sheet over the lower 58% on phones). Each side starts at `base`. */
function _gaMapInsets(base) {
    var el = document.getElementById('detail-map');
    if (!el) return null;
    var mr = el.getBoundingClientRect();
    if (!mr.width || !mr.height) return null;
    function shown(sel) {
        var e = document.querySelector(sel);
        if (!e || e.offsetParent === null) return null;
        var r = e.getBoundingClientRect();
        return (r.width && r.height) ? r : null;
    }
    base = base || 0;
    var pad = { top: base, bottom: base, left: base, right: base };
    var tl = shown('.detail-float-tl'); if (tl) pad.top = Math.max(pad.top, tl.bottom - mr.top + 16);
    var bar = shown('.ir-bar'); if (bar) pad.bottom = Math.max(pad.bottom, mr.bottom - bar.top + 16);
    var side = shown('#detail-side');
    if (side && side.top < mr.bottom - 40) {
        if (side.width > mr.width * 0.6) pad.bottom = Math.max(pad.bottom, mr.bottom - side.top + 12);   // phone sheet
        else if (side.left > mr.left + mr.width * 0.4) pad.right = Math.max(pad.right, mr.right - side.left + 20);
    }
    var rail = shown('.ga-layerbar');
    if (rail) {
        if (rail.width < mr.width * 0.3) pad.left = Math.max(pad.left, rail.right - mr.left + 16);   // desktop rail
        else pad.top = Math.max(pad.top, rail.bottom - mr.top + 12);                                 // phone strip
    }
    // Never squeeze the view into a sliver: fall back toward the whole map.
    if (mr.height - pad.top - pad.bottom < 100) { pad.top = 10; pad.bottom = Math.max(10, Math.min(pad.bottom, mr.height - 120)); }
    if (mr.width - pad.left - pad.right < 120) { pad.left = 10; pad.right = Math.max(10, Math.min(pad.right, mr.width - 130)); }
    return pad;
}

/** Center the detail map on `ll` within the part of the map the chrome
 *  leaves visible, so the storm sits above the phone sheet rather than
 *  under it. zoom == null keeps the current zoom. */
function _gaCenterOn(ll, zoom, animate, duration) {
    if (!detailMap || !ll) return;
    var gl = detailMap.getGL && detailMap.getGL();
    var pad = gl && _gaMapInsets(0);
    if (!pad) {
        if (zoom != null) detailMap.setView(ll, zoom, { animate: false });
        else detailMap.panTo(ll, { animate: !!animate, duration: duration || 0.3 });
        return;
    }
    gl.easeTo({
        center: [ll.lng, ll.lat],
        zoom: zoom != null ? zoom : gl.getZoom(),
        offset: [Math.round((pad.left - pad.right) / 2), Math.round((pad.top - pad.bottom) / 2)],
        duration: animate ? (duration || 0.3) * 1000 : 0,
        essential: true
    });
}

/** The panel opened or closed: bring the storm (or the storm-total swath
 *  overview) back into the part of the map that is still visible. */
function _gaRecenter() {
    if (!detailMap) return;
    if (_raVisible && _raMode === 'total' && !irPlaying) { _raFit(); return; }
    if (!irFollowStorm || !irFollowZoomSet || !irCurrentBounds) return;
    _gaCenterOn(irCurrentBounds.getCenter(), null, true, 0.3);
}

window.toggleIRFollow = function () {
    irFollowStorm = !irFollowStorm;
    irFollowZoomSet = false; // Reset so next frame establishes zoom
    var btn = document.getElementById('ir-follow-btn');
    if (btn) {
        btn.classList.toggle('active', irFollowStorm);
        btn.title = irFollowStorm ? 'View locked to storm center (click to unlock)' : 'Free pan mode (click to lock on storm)';
    }
    // If just enabled, snap to the current frame at the follow zoom. (The
    // facade's image overlay has no getBounds(); the old call threw here and
    // the next frame did the snap instead.)
    if (irFollowStorm && irCurrentBounds && detailMap) {
        _gaCenterOn(irCurrentBounds.getCenter(), 6, true, 0.3);
        irFollowZoomSet = true;
    }
};

window.toggleTrackOverlay = function () {
    irTrackVisible = !irTrackVisible;
    var btn = document.getElementById('ir-track-toggle-btn');
    if (btn) {
        btn.classList.toggle('active', irTrackVisible);
        btn.title = irTrackVisible ? 'Hide track and position marker' : 'Show track and position marker';
    }
    // Toggle all track polylines and annotation markers
    detailTrackElements.forEach(function (el) {
        if (irTrackVisible) {
            if (detailMap && !detailMap.hasLayer(el)) el.addTo(detailMap);
        } else {
            if (detailMap && detailMap.hasLayer(el)) detailMap.removeLayer(el);
        }
    });
    // Toggle the position marker too
    if (irPositionMarker) {
        if (irTrackVisible) {
            if (detailMap && !detailMap.hasLayer(irPositionMarker)) irPositionMarker.addTo(detailMap);
        } else {
            if (detailMap && detailMap.hasLayer(irPositionMarker)) detailMap.removeLayer(irPositionMarker);
        }
    }
};

function displayIROnMap(data) {
    if (!detailMap || !irOverlayVisible) {
        console.log('displayIROnMap: skipped (map=' + !!detailMap + ', visible=' + irOverlayVisible + ')');
        return;
    }
    // Support both new tb_data format and legacy PNG format
    var hasTbData = data && data.tb_data;
    var hasFrame = data && data.frame;
    if (!hasTbData && !hasFrame) {
        console.warn('displayIROnMap: no frame data', data);
        return;
    }

    // Always compute bounds from frame metadata lat/lon for animation consistency.
    // API may return actual_bounds that vary slightly frame-to-frame; using the
    // requested domain (center ± 10°) ensures smooth, jitter-free animation.
    var frameMeta = irMeta && irMeta.frames ? irMeta.frames[irFrameIdx] : null;
    var centerLat, centerLon;
    if (frameMeta && frameMeta.lat != null) {
        centerLat = frameMeta.lat;
        centerLon = frameMeta.lon;
    } else if (data.bounds) {
        // Derive center from API bounds as fallback
        centerLat = (data.bounds.south + data.bounds.north) / 2;
        centerLon = (data.bounds.west + data.bounds.east) / 2;
    } else {
        var track = allTracks[selectedStorm.sid] || [];
        if (frameMeta && frameMeta.datetime) {
            var pt = findTrackPointAtTime(track, frameMeta.datetime);
            centerLat = pt ? pt.la : (selectedStorm.lmi_lat || 20);
            centerLon = pt ? pt.lo : (selectedStorm.lmi_lon || -60);
        } else {
            centerLat = selectedStorm.lmi_lat || 20;
            centerLon = selectedStorm.lmi_lon || -60;
        }
    }
    var halfDeg = 10.0;  // Consistent domain size across all sources (20°×20°)
    var bounds = {
        south: centerLat - halfDeg,
        north: centerLat + halfDeg,
        west: centerLon - halfDeg,
        east: centerLon + halfDeg
    };

    var imageBounds = L.latLngBounds(
        [bounds.south, bounds.west],
        [bounds.north, bounds.east]
    );

    // Build the image data URI — either from raw Tb or legacy PNG
    var imageURI;
    if (hasTbData) {
        var tbArr = decodeTbData(data.tb_data);
        irCurrentTbData = tbArr;
        irCurrentTbRows = data.tb_rows;
        irCurrentTbCols = data.tb_cols;
        irCurrentTbVmin = data.tb_vmin || 170.0;
        irCurrentTbVmax = data.tb_vmax || 310.0;
        imageURI = renderTbToDataURI(tbArr, data.tb_rows, data.tb_cols, irSelectedColormap, bounds.south, bounds.north,
            _irFrameFeather(frameMeta));
    } else {
        // Legacy PNG format (from old cache entries)
        irCurrentTbData = null;
        irCurrentTbRows = 0;
        irCurrentTbCols = 0;
        imageURI = data.frame;
    }

    // Update the existing overlay in place (MapLibre updateImage +
    // setCoordinates) instead of removing/re-adding a source+layer per frame.
    if (irOverlayLayer && irOverlayLayer._map === detailMap && detailMap.hasLayer(irOverlayLayer) &&
            typeof irOverlayLayer.setUrl === 'function' && typeof irOverlayLayer.setBounds === 'function') {
        irOverlayLayer.setBounds(imageBounds);
        irOverlayLayer.setUrl(imageURI);
        if (typeof irOverlayLayer.setOpacity === 'function') irOverlayLayer.setOpacity(irOpacity);
    } else {
        if (irOverlayLayer) {
            try { detailMap.removeLayer(irOverlayLayer); } catch (e) {}
        }
        irOverlayLayer = L.imageOverlay(imageURI, imageBounds, {
            opacity: irOpacity,
            interactive: false,
            className: 'ir-overlay-image'
        }).addTo(detailMap);
    }
    // Near-global context under the storm frame (async; no-op when disabled).
    // Skipped mid-playback on phones so the loop keeps its frame rate.
    if (!(irPlaying && _gaIsTouch())) _ctxUpdate(frameMeta);

    // Store bounds for hover display
    irCurrentBounds = imageBounds;

    // Rebuild the 3D terrain DEM for this frame if 3D is engaged.
    _arch3DRefresh();

    // Set up mousemove handler (once) for Tb hover
    if (!detailMap._irHoverAttached) {
        irTbTooltip = L.popup({
            closeButton: false, autoPan: false, autoClose: false,
            className: 'ir-tb-tooltip', offset: [12, -12]
        });
        detailMap.on('mousemove', _handleIRMouseMove);
        detailMap.on('mouseout', function () {
            if (irTbTooltip && detailMap.hasLayer(irTbTooltip)) {
                detailMap.closePopup(irTbTooltip);
            }
        });
        detailMap._irHoverAttached = true;
    }

    // Pan/zoom map based on follow mode. With the storm-total rain on, hold
    // the swath view until the loop plays (a late first frame zoomed the
    // map back onto the storm the moment the overview was set).
    if (_raVisible && _raMode === 'total' && !irPlaying) {
        // keep the camera
    } else if (irFollowStorm) {
        if (!irFollowZoomSet) {
            // First frame: center on storm at a fixed zoom so the storm
            // fills most of the map panel (fitBounds on a 20° IR frame
            // naturally picks zoom 4, leaving ~60% of the panel empty).
            // Zoom 6 shows the storm core + eyewall at a good scale.
            // Centered in the visible part of the map (above the phone sheet,
            // left of the desktop panel).
            _gaCenterOn(imageBounds.getCenter(), 6, false);
            irFollowZoomSet = true;
        } else {
            // Subsequent frames: pan at the existing zoom (no zoom jitter)
            _gaCenterOn(imageBounds.getCenter(), null, irPlaying, 0.3);
        }
    } else if (!detailMap.getBounds().contains(imageBounds)) {
        // Free-pan mode: only refit when IR drifts off-screen
        var padded = imageBounds.pad(0.3);
        detailMap.fitBounds(padded, { animate: true, duration: 0.4, maxZoom: 7 });
    }

    // Update storm position marker
    updateIRPositionMarker(data);

    // Sync NEXRAD with new IR frame: refresh sites (position-throttled) and
    // scans (frame-time-throttled) independently.
    if (_gaNexradVisible && selectedStorm) {
        _syncNexradWithIRFrame();
    }
    // NOTE: do NOT motion-shift the MW overlay against the IR-frame time.
    // The MW image represents what the satellite actually saw at its
    // scan-time geographic location; shifting it to align with a
    // different-time IR frame would place it at a fake position. The
    // visible offset between MW (scan time) and IR (frame time) is
    // real physics — the storm moved between the two timestamps. We do
    // surface that gap as "Δt = ±N min vs IR" in the MW status line so
    // the user can interpret any spatial offset accordingly.
    if (_gaMwVisible) _updateMwStatusDt();
}

var _irHoverThrottled = false;
function _handleIRMouseMove(e) {
    if (_irHoverThrottled) return;
    _irHoverThrottled = true;
    setTimeout(function () { _irHoverThrottled = false; }, 50); // ~20 Hz

    // Suppress IR hover when a FL/sonde tooltip is open (recon takes precedence)
    if (_gaFLVisible && _gaFLTooltipOpen) {
        if (irTbTooltip && detailMap.hasLayer(irTbTooltip)) detailMap.closePopup(irTbTooltip);
        return;
    }

    var hasIR = irOverlayVisible && irCurrentTbData && irCurrentBounds;
    var hasNexrad = _gaNexradVisible && _gaNexradData && _gaNexradBounds;
    var raTxt = _raValueAt(e.latlng.lat, e.latlng.lng);   // storm-total rain, when on
    var raLine = raTxt ? '<br><span class="ir-tb-val">' + raTxt + '</span>' : '';
    if (!hasIR && !hasNexrad) {
        if (raTxt) { _raTipOnly(e, raTxt); return; }
        if (irTbTooltip && detailMap && detailMap.hasLayer(irTbTooltip)) {
            detailMap.closePopup(irTbTooltip);
        }
        return;
    }
    if (!detailMap) return;

    // NEXRAD-only hover (no IR visible)
    if (!hasIR && hasNexrad) {
        var nxOnly = _handleNexradMouseMove(e);
        if (nxOnly && irTbTooltip) {
            var latStr2 = Math.abs(e.latlng.lat).toFixed(2) + (e.latlng.lat >= 0 ? '°N' : '°S');
            var lngW2 = ((e.latlng.lng + 180) % 360 + 360) % 360 - 180;   // map runs past ±180
            var lngStr2 = Math.abs(lngW2).toFixed(2) + (lngW2 >= 0 ? '°E' : '°W');
            var beamStr2 = (nxOnly.beamKm != null)
                ? '<span class="ir-tb-nexrad-sep"> @ ' + nxOnly.beamKm.toFixed(1) + ' km ARL</span>'
                : '';
            var gateStr2 = (nxOnly.gateCount != null)
                ? '<span class="ir-tb-nexrad-sep"> · n=' + nxOnly.gateCount + '</span>'
                : '';
            var nxHtml = '<span class="ir-tb-nexrad">' +
                         nxOnly.value + ' ' + nxOnly.units + '</span>' +
                         '<span class="ir-tb-nexrad-sep"> (88D)</span>' +
                         beamStr2 +
                         gateStr2 +
                         '<span class="ir-tb-sep"> &nbsp; </span>' +
                         '<span class="ir-tb-coord">' + latStr2 + ', ' + lngStr2 + '</span>' + raLine;
            irTbTooltip.setLatLng(e.latlng).setContent(nxHtml);
            if (!detailMap.hasLayer(irTbTooltip)) irTbTooltip.openOn(detailMap);
        } else if (raTxt) {
            _raTipOnly(e, raTxt);
        } else if (irTbTooltip && detailMap.hasLayer(irTbTooltip)) {
            detailMap.closePopup(irTbTooltip);
        }
        return;
    }

    var lat = e.latlng.lat;
    var lng = e.latlng.lng;
    var b = irCurrentBounds;

    // Check if cursor is within IR image bounds
    if (lat < b.getSouth() || lat > b.getNorth() ||
        lng < b.getWest() || lng > b.getEast()) {
        if (raTxt) { _raTipOnly(e, raTxt); return; }
        if (irTbTooltip && detailMap.hasLayer(irTbTooltip)) {
            detailMap.closePopup(irTbTooltip);
        }
        return;
    }

    // Map lat/lon to grid indices in the equirectangular Tb data (row 0 = north).
    // The Tb data grid has uniform latitude spacing (equirectangular), so we use
    // geographic lat directly — NOT Mercator Y. The rendered *image* is warped to
    // Mercator for display, but the hover reads from the original data grid.
    var nRows = irCurrentTbRows;
    var nCols = irCurrentTbCols;
    if (nRows === 0 || nCols === 0) return;

    var fracY = (b.getNorth() - lat) / (b.getNorth() - b.getSouth());
    var fracX = (lng - b.getWest()) / (b.getEast() - b.getWest());
    var row = Math.min(Math.floor(fracY * nRows), nRows - 1);
    var col = Math.min(Math.floor(fracX * nCols), nCols - 1);

    var rawVal = irCurrentTbData[row * nCols + col];
    if (rawVal === 0) {
        // Invalid pixel
        if (raTxt) { _raTipOnly(e, raTxt); return; }
        if (irTbTooltip && detailMap.hasLayer(irTbTooltip)) {
            detailMap.closePopup(irTbTooltip);
        }
        return;
    }

    // Decode uint8 back to Tb in Kelvin: val 1-255 → TB_VMIN to TB_VMAX
    var tbK = irCurrentTbVmin + (rawVal - 1) * (irCurrentTbVmax - irCurrentTbVmin) / 254.0;
    var tbKStr = tbK.toFixed(1);
    var tbC = (tbK - 273.15).toFixed(1);
    var latStr = Math.abs(lat).toFixed(2) + (lat >= 0 ? '°N' : '°S');
    var lngW = ((lng + 180) % 360 + 360) % 360 - 180;   // map runs past ±180
    var lngStr = Math.abs(lngW).toFixed(2) + (lngW >= 0 ? '°E' : '°W');
    var html = '<span class="ir-tb-val">' + tbC + ' °C</span>' +
               '<span class="ir-tb-sep"> / </span>' +
               '<span class="ir-tb-val">' + tbKStr + ' K</span>' +
               '<span class="ir-tb-sep"> &nbsp; </span>' +
               '<span class="ir-tb-coord">' + latStr + ', ' + lngStr + '</span>';

    // Append NEXRAD readout if available
    var nxHover = _handleNexradMouseMove(e);
    if (nxHover) {
        html += '<br><span class="ir-tb-nexrad">' +
                nxHover.value + ' ' + nxHover.units + '</span>' +
                '<span class="ir-tb-nexrad-sep"> (88D)</span>';
        if (nxHover.beamKm != null) {
            html += '<span class="ir-tb-nexrad-sep"> @ ' +
                    nxHover.beamKm.toFixed(1) + ' km ARL</span>';
        }
        if (nxHover.gateCount != null) {
            html += '<span class="ir-tb-nexrad-sep"> · n=' + nxHover.gateCount + '</span>';
        }
    }
    html += raLine;

    irTbTooltip.setLatLng(e.latlng).setContent(html);
    if (!detailMap.hasLayer(irTbTooltip)) {
        irTbTooltip.openOn(detailMap);
    }
}

function updateIRPositionMarker(data) {
    if (!detailMap) return;

    var frameMeta = irMeta && irMeta.frames ? irMeta.frames[irFrameIdx] : null;
    var lat, lon;

    if (frameMeta && frameMeta.lat != null) {
        lat = frameMeta.lat;
        lon = frameMeta.lon;
    } else if (frameMeta && frameMeta.datetime) {
        var track = allTracks[selectedStorm.sid] || [];
        var pt = findTrackPointAtTime(track, frameMeta.datetime);
        if (pt) { lat = pt.la; lon = pt.lo; }
    }

    if (lat != null && lon != null) {
        if (irPositionMarker) {
            irPositionMarker.setLatLng([lat, lon]);
        } else {
            irPositionMarker = L.circleMarker([lat, lon], {
                radius: 4,
                color: 'rgba(15, 22, 35,0.85)',
                fillColor: 'transparent',
                fillOpacity: 0,
                weight: 1.5,
                pane: 'markerPane'
            });
            if (irTrackVisible) irPositionMarker.addTo(detailMap);
            irPositionMarker.bindTooltip('', { className: 'track-tooltip', permanent: false });
        }
        var tipText = _gaTime(frameMeta.datetime);
        if (data && data.satellite) tipText += ' [' + data.satellite + ']';
        irPositionMarker.setTooltipContent(tipText);
    }
}

/** Update the Hovmöller center crosshair on the map for the current IR frame time */
function updateHovCenterMarker(frameDtStr) {
    // Remove old markers
    if (hovCenterMarker && detailMap) {
        try { detailMap.removeLayer(hovCenterMarker); } catch (e) {}
        hovCenterMarker = null;
    }
    if (hovRejectMarker && detailMap) {
        try { detailMap.removeLayer(hovRejectMarker); } catch (e) {}
        hovRejectMarker = null;
    }
    if (!hovmollerData || !hovmollerData.centers || !frameDtStr || !detailMap) return;

    // Find the Hovmöller frame closest to this IR frame time
    var targetMs = new Date(frameDtStr).getTime();
    var bestIdx = -1, bestDist = Infinity;
    for (var i = 0; i < hovmollerData.times.length; i++) {
        var d = Math.abs(new Date(hovmollerData.times[i]).getTime() - targetMs);
        if (d < bestDist) { bestDist = d; bestIdx = i; }
    }
    // Only show if within 3 hours of a Hovmöller frame
    if (bestIdx < 0 || bestDist > 3 * 3600000) return;

    var c = hovmollerData.centers[bestIdx];
    if (!c || c.lat == null) return;

    var isIRFix = (c.method === 'ir_fix');
    var color = isIRFix ? '#00e5ff' : 'rgba(15, 22, 35,0.5)';
    var icon = L.divIcon({
        className: '',
        html: '<div style="' +
            'width:18px;height:18px;position:relative;' +
            '">' +
            '<div style="position:absolute;top:50%;left:0;right:0;height:1.5px;background:' + color + ';transform:translateY(-50%);"></div>' +
            '<div style="position:absolute;left:50%;top:0;bottom:0;width:1.5px;background:' + color + ';transform:translateX(-50%);"></div>' +
            (isIRFix ? '<div style="position:absolute;top:50%;left:50%;width:10px;height:10px;border:1.5px solid ' + color + ';border-radius:50%;transform:translate(-50%,-50%);"></div>' : '') +
            '</div>',
        iconSize: [18, 18],
        iconAnchor: [9, 9]
    });

    hovCenterMarker = L.marker([c.lat, c.lon], {
        icon: icon,
        interactive: true,
        pane: 'markerPane'
    });
    // Build gate diagnostics string (shared between main and reject tooltips)
    var g = c.gates;
    var gateHtml = '';
    if (g && (g.g1_rad_dif != null || g.g2_std_ratio != null)) {
        var g1Pass = g.g1_rad_dif >= 15;
        var g2Pass = g.g2_std_ratio < 0.7;
        var g3Pass = g.g3_diff != null && g.g3_diff <= 7;
        gateHtml = '<br><span style="font-size:10px;color:var(--slate);">' +
            (g1Pass ? '✓' : '✗') + ' ΔT=' + g.g1_rad_dif + 'K (≥15)' +
            '<br>' + (g2Pass ? '✓' : '✗') + ' σ ratio=' + g.g2_std_ratio + ' (<0.7)' +
            '<br>' + (g3Pass ? '✓' : '✗') + ' Ring=' + g.g3_ring_C + '°C, P1=' + (g.g3_p1_C != null ? g.g3_p1_C : '?') + '°C (Δ' + (g.g3_diff != null ? g.g3_diff : '?') + '≤7)' +
            '</span>';
    }

    var tip = (isIRFix ? '<b style="color:#00e5ff;">IR fix</b>' : '<b>Best-track</b>') +
        '&nbsp; ' + c.lat.toFixed(2) + '°, ' + c.lon.toFixed(2) + '°' + gateHtml;
    hovCenterMarker.bindTooltip(tip, { className: 'track-tooltip' });
    hovCenterMarker.addTo(detailMap);

    // Show rejected IR candidate as orange crosshair
    if (!isIRFix && g && g.cand_lat != null && g.cand_lon != null) {
        var rejColor = '#f97316';
        var rejIcon = L.divIcon({
            className: '',
            html: '<div style="width:14px;height:14px;position:relative;opacity:0.7;">' +
                '<div style="position:absolute;top:50%;left:0;right:0;height:1px;background:' + rejColor + ';transform:translateY(-50%);"></div>' +
                '<div style="position:absolute;left:50%;top:0;bottom:0;width:1px;background:' + rejColor + ';transform:translateX(-50%);"></div>' +
                '</div>',
            iconSize: [14, 14],
            iconAnchor: [7, 7]
        });
        hovRejectMarker = L.marker([g.cand_lat, g.cand_lon], {
            icon: rejIcon, interactive: true, pane: 'markerPane'
        });
        var rejTip = '<b style="color:#f97316;">Rejected IR candidate</b><br>' +
            g.cand_lat.toFixed(2) + '°, ' + g.cand_lon.toFixed(2) + '°' + gateHtml;
        hovRejectMarker.bindTooltip(rejTip, { className: 'track-tooltip' });
        hovRejectMarker.addTo(detailMap);
    }
}

// Robust UTC parser. Two ambiguous formats reach this codebase:
//   IR frame datetimes from the API:  "2024-10-08 21:00 UTC"
//   IBTrACS track timestamps:         "2024-10-08T21:00"
// `new Date()` of either is browser-dependent (some treat the no-tz
// ISO form as local time, others as UTC; Safari < 17 famously
// disagreed with Chrome). Force UTC for both by normalizing first.
/** a-deck init "YYYYMMDDHH" → epoch ms, always UTC (never host-local). */
function _adeckInitMs(s) {
    return Date.UTC(+s.substring(0, 4), +s.substring(4, 6) - 1,
                    +s.substring(6, 8), +s.substring(8, 10));
}
/** Intensity-only aids (SHIP/SHFR/...) carry 0,0 positions — never map them. */
function _adeckHasPos(pt) { return !(pt.lat === 0 && pt.lon === 0); }

function _parseUtcMs(s) {
    if (!s) return NaN;
    if (typeof s !== 'string') s = String(s);
    var iso = s.replace(' UTC', '').replace(' ', 'T');
    // If no offset is present, append 'Z' so the spec-compliant parser
    // resolves the timestamp as UTC regardless of host locale.
    if (!/[Zz]|[+-]\d\d:?\d\d$/.test(iso)) iso += 'Z';
    return Date.parse(iso);
}

function findTrackPointAtTime(track, dtStr) {
    if (!track || !track.length || !dtStr) return null;
    var targetMs = _parseUtcMs(dtStr);
    if (isNaN(targetMs)) return null;

    // Find the two flanking track points for interpolation
    var before = null, after = null;
    var beforeMs = -Infinity, afterMs = Infinity;

    for (var i = 0; i < track.length; i++) {
        if (!track[i].t || !track[i].la) continue;
        var ptMs = _parseUtcMs(track[i].t);
        if (isNaN(ptMs)) continue;

        if (ptMs <= targetMs && ptMs > beforeMs) {
            before = track[i];
            beforeMs = ptMs;
        }
        if (ptMs >= targetMs && ptMs < afterMs) {
            after = track[i];
            afterMs = ptMs;
        }
    }

    // Exact match or only one side available
    if (!before && !after) return null;
    if (!before) return after;
    if (!after) return before;
    if (beforeMs === afterMs) return before;

    // Linear interpolation between flanking points
    var frac = (targetMs - beforeMs) / (afterMs - beforeMs);
    return {
        t: dtStr,
        la: before.la + frac * (after.la - before.la),
        lo: before.lo + frac * (after.lo - before.lo),
        w: before.w != null && after.w != null
            ? Math.round(before.w + frac * (after.w - before.w))
            : (before.w || after.w),
        p: before.p != null && after.p != null
            ? Math.round(before.p + frac * (after.p - before.p))
            : (before.p || after.p)
    };
}

function updateIRCacheStatus() {
    if (!irMeta) return;
    var cached = irFrames.filter(function (f) { return f; }).length;
    var total = irMeta.n_frames;
    var sourceLabels = {
        'mergir': 'MergIR 4km',
        'gridsat': 'GridSat 8km',
        'hursat': 'HURSAT-B1'
    };
    var plannedLabel = sourceLabels[irMeta.source] || irMeta.source;
    var statusEl = document.getElementById('ir-status');

    // Count how many cached frames came from a fallback source
    var fallbackCount = 0;
    if (irMeta.source) {
        irFrames.forEach(function (f) {
            if (f && f.source && f.source !== irMeta.source) fallbackCount++;
        });
    }

    // Frames we have permanently given up on, after IR_FRAME_MAX_ATTEMPTS.
    // Without this the counter just stops climbing and a finished-but-
    // incomplete load is indistinguishable from one still in progress —
    // which is what made a dead loader read as "stuck" for weeks.
    var gaveUp = 0;
    for (var k in irFailedFrames) { if (irFailedFrames[k]) gaveUp++; }

    var text;
    if (cached < total) {
        text = cached + ' / ' + total + ' frames loaded (' + plannedLabel + ')';
    } else {
        text = total + ' frames (' + plannedLabel + ')';
    }
    if (gaveUp > 0) {
        text += ' · ' + gaveUp + ' unavailable';
    }
    if (fallbackCount > 0) {
        text += ' · ' + fallbackCount + ' fallback';
    }
    statusEl.textContent = text;
}

var irPrefetchQueue = [];    // Frames queued for prefetch
var irPrefetchActive = 0;    // Number of active prefetch requests
var irInFlight = {};         // idx -> [callbacks] for an in-flight fetch (request coalescing)
var IR_PREFETCH_BATCH = 8;          // Concurrent prefetch requests (HURSAT)
var IR_PREFETCH_BATCH_GRIDSAT = 14; // Higher concurrency for GridSat (small subsets, no auth)
var IR_PREFETCH_BATCH_MERGIR = 6;   // MergIR: server-side rate limiter handles pacing
                                    // limiting (server also paces with 0.5s min interval)
var IR_PREFETCH_AHEAD = 20;  // How many frames ahead to prefetch

// ── Bounded frame retry ──────────────────────────────────────────────────
// A single miss used to blacklist a frame for the rest of the session:
// irFailedFrames[idx] was set on the first failure and fetchIRFrameSingle
// short-circuits on it forever. Any transient 502 — a backend semaphore
// timeout under 6-wide prefetch, a cold instance, a blip — therefore became
// a permanently missing frame, and once every remaining frame was blacklisted
// the self-replenishing prefetch chain had nothing left to pick and died
// silently, freezing the counter mid-load. Give each frame a few attempts
// with backoff, and only then give up for good.
var irFrameAttempts = {};        // idx -> count of failed attempts
var irFrameRetryAt = {};         // idx -> earliest epoch ms to try again
var IR_FRAME_MAX_ATTEMPTS = 3;   // after this many, blacklist permanently
var _irRetryTimer = null;

function _irNoteFrameFailure(idx) {
    var n = (irFrameAttempts[idx] || 0) + 1;
    irFrameAttempts[idx] = n;
    if (n >= IR_FRAME_MAX_ATTEMPTS) {
        irFailedFrames[idx] = true;
    } else {
        // Back off so a saturated backend isn't hammered by the retry itself.
        irFrameRetryAt[idx] = Date.now() + 2000 * Math.pow(3, n - 1);
    }
}

// When every outstanding frame is in backoff, toFetch comes back empty and
// the chain would end there. Re-arm it for when the soonest cooldown lapses.
function _irScheduleRetryKick() {
    if (_irRetryTimer || !irMeta) return;
    var now = Date.now(), soonest = Infinity;
    for (var i = 0; i < irMeta.n_frames; i++) {
        if (irFrames[i] || irFailedFrames[i]) continue;
        var t = irFrameRetryAt[i] || 0;
        if (t > now && t < soonest) soonest = t;
    }
    if (soonest === Infinity) return;
    _irRetryTimer = setTimeout(function () {
        _irRetryTimer = null;
        prefetchIRFrames(irFrameIdx);
    }, Math.max(250, soonest - now));
}

// ── Direct-CDN frame fetching ────────────────────────────────────────────
// Rendered frames are mirrored to R2 under an immutable key, whose prefix
// /global/ir/meta hands us as `frame_cdn_base` (never hardcode it — a
// server-side version bump would silently strand us on a dead prefix).
// Fetching those straight from the CDN keeps cache hits off Cloud Run
// entirely: the API only ever 302'd us there anyway, but the redirect still
// burned a request slot, so a saturated API (429) could blank out a storm
// whose imagery we already hold. Going direct makes cached storms immune.
var _irCdnHits = 0;              // frames served straight from the CDN
var _irCdnMisses = 0;            // CDN 404s — frame not rendered yet
var IR_CDN_TIMEOUT = 8000;       // a slow CDN probe should yield to the API
var IR_CDN_GIVEUP_MISSES = 3;    // stop probing a storm that has yielded nothing

function _irCdnFrameUrl(idx) {
    if (!irMeta || !irMeta.frame_cdn_base || !selectedStorm) return null;
    // A never-viewed storm has nothing on the CDN at all — after a few straight
    // misses, stop paying an extra round-trip on every one of its frames.
    // Probes already in flight when the threshold trips still land, so the real
    // ceiling is this plus the prefetch width (~9 observed at 6-wide MergIR).
    // Bounded and cheap either way: a miss is an edge 404, zero Cloud Run cost.
    if (_irCdnHits === 0 && _irCdnMisses >= IR_CDN_GIVEUP_MISSES) return null;
    return irMeta.frame_cdn_base + '/' +
        encodeURIComponent(selectedStorm.sid) + '/' + idx + '.json';
}

function setIRLoadingText(msg) {
    var el = document.getElementById('ir-loading-text');
    if (el) el.textContent = msg;
}

function loadIRFrame(idx) {
    if (!irMeta || !selectedStorm) return;

    var loadingEl = document.getElementById('ir-frame-loading');

    // Check cache
    if (irFrames[idx]) {
        displayIROnMap(irFrames[idx]);
        updateIRMeta(idx);
        if (loadingEl) loadingEl.style.display = 'none';
        prefetchIRFrames(idx);
        return;
    }

    if (loadingEl) loadingEl.style.display = 'flex';

    // Show context-specific loading message
    var cached = Object.keys(irFrames).length;
    var source = irMeta.source || 'hursat';
    if (cached === 0 && source === 'hursat') {
        setIRLoadingText('Downloading satellite archive...\nThis may take up to 60 seconds');
    } else if (cached === 0) {
        setIRLoadingText('Loading satellite imagery...');
    } else {
        setIRLoadingText('Loading frame ' + (idx + 1) + '...');
    }

    fetchIRFrameSingle(idx, function (data) {
        if (data && irFrameIdx === idx) {
            displayIROnMap(data);
        }
        if (!data && irFrameIdx === idx) {
            _irNoteFrameFailure(idx);
            // During playback, auto-skip to next frame
            if (irPlaying && irMeta) {
                var nextIdx = (idx + 1) % irMeta.n_frames;
                // Prevent infinite loop if all frames failed
                var attempts = 0;
                while (irFailedFrames[nextIdx] && attempts < irMeta.n_frames) {
                    nextIdx = (nextIdx + 1) % irMeta.n_frames;
                    attempts++;
                }
                if (attempts < irMeta.n_frames) {
                    irFrameIdx = nextIdx;
                    if (loadingEl) loadingEl.style.display = 'none';
                    loadIRFrame(nextIdx);
                    return;
                }
            }
            setIRLoadingText('Frame ' + (idx + 1) + ' unavailable');
            setTimeout(function () {
                if (loadingEl) loadingEl.style.display = 'none';
            }, 1500);
            return;
        }
        updateIRMeta(idx);
        if (loadingEl) loadingEl.style.display = 'none';
        prefetchIRFrames(idx);
    });
}

function fetchIRFrameSingle(idx, callback) {
    // Must still settle the callback: prefetchIRFrames has already taken a
    // slot with irPrefetchActive++, and returning silently here leaks it.
    // Enough leaked slots and irPrefetchActive pins at maxConcurrent, after
    // which prefetchIRFrames returns immediately every time and the loop is
    // wedged for good.
    if (!irMeta || !selectedStorm) { if (callback) callback(null); return; }
    if (irFrames[idx]) { callback(irFrames[idx]); return; }
    if (irFailedFrames[idx]) { if (callback) callback(null); return; }

    // In-flight request coalescing: if this frame is already being fetched,
    // attach to the existing request instead of firing a duplicate. Without
    // this, multiple prefetch chains and the direct loadIRFrame path all
    // re-pick the same uncached frame before it returns, stampeding the
    // backend with dozens of identical requests and saturating the API pool.
    if (irInFlight[idx]) {
        if (callback) irInFlight[idx].push(callback);
        return;
    }
    irInFlight[idx] = callback ? [callback] : [];
    function _settleFrame(data) {
        var cbs = irInFlight[idx] || [];
        delete irInFlight[idx];
        for (var k = 0; k < cbs.length; k++) {
            try { cbs[k](data); } catch (e) { /* one callback must not block others */ }
        }
    }

    // Build URL based on source (MergIR needs lat/lon, use unified endpoint)
    var frameUrl;
    var source = irMeta.source || 'hursat';

    // Cache version — bump when rendering changes (domain size, colormap, etc.)
    // to force browsers to discard stale cached frames.
    var irCacheVer = 'v5';  // bumped: raw Tb uint8 for client-side colormap rendering

    if ((source === 'mergir' || source === 'gridsat') && irMeta.frames && irMeta.frames[idx]) {
        var fi = irMeta.frames[idx];
        // Send the frame timestamp too. The server's meta cache is per-instance,
        // so a prefetch that lands on a container which didn't serve /ir/meta
        // otherwise has no way to date the frame and 502s ("no frame datetime").
        var dtP = fi.datetime ? '&dt=' + encodeURIComponent(fi.datetime) : '';
        frameUrl = API_BASE + '/global/ir/frame?sid=' + encodeURIComponent(selectedStorm.sid) +
            '&frame_idx=' + idx +
            '&lat=' + fi.lat + '&lon=' + fi.lon + dtP +
            '&_v=' + irCacheVer;
    } else {
        // HURSAT: use legacy endpoint directly (most reliable)
        frameUrl = API_BASE + '/global/hursat/frame?sid=' + encodeURIComponent(selectedStorm.sid) +
            '&frame_idx=' + idx +
            '&_v=' + irCacheVer;
    }

    // Timeout must be long enough for the full server-side cascade:
    // MergIR attempt (~30-90s) → GridSat attempt (~10-30s) → HURSAT (~5-60s)
    // First frame needs extra time for HURSAT tarball download.
    var cached = Object.keys(irFrames).length;
    var timeoutMs = cached === 0 ? 180000 : 120000;  // 3 min first, 2 min after
    var controller = new AbortController();
    var timer = setTimeout(function () { controller.abort(); }, timeoutMs);

    function _fetchViaApi() {
        return fetch(frameUrl, { signal: controller.signal })
            .then(function (r) {
                clearTimeout(timer);
                if (!r.ok) throw new Error('Frame not available (HTTP ' + r.status + ')');
                return r.json();
            });
    }

    // Try the CDN first when the frame is already rendered. A miss is a plain
    // CORS-enabled 404, so it rejects cleanly and we fall through to the API,
    // which renders the frame and mirrors it for next time. Same bytes either
    // way — this is the exact object the API's 302 points at.
    var cdnUrl = _irCdnFrameUrl(idx);
    var chain;
    if (cdnUrl) {
        var cdnCtl = new AbortController();
        var cdnTimer = setTimeout(function () { cdnCtl.abort(); }, IR_CDN_TIMEOUT);
        chain = fetch(cdnUrl, { signal: cdnCtl.signal })
            .then(function (r) {
                clearTimeout(cdnTimer);
                if (!r.ok) throw new Error('cdn miss');
                return r.json();
            })
            // Two-arg then: the reject handler sees CDN failures only, so an
            // error thrown downstream can never re-trigger the API fetch.
            .then(function (data) {
                _irCdnHits++;
                clearTimeout(timer);
                return data;
            }, function () {
                clearTimeout(cdnTimer);
                _irCdnMisses++;
                return _fetchViaApi();
            });
    } else {
        chain = _fetchViaApi();
    }

    chain
        .then(function (data) {
            irFrames[idx] = data;
            updateIRCacheStatus();
            _settleFrame(data);
        })
        .catch(function (err) {
            clearTimeout(timer);
            console.warn('Frame ' + idx + ' load failed from ' + source + ':', err);
            // Fallback: try the other endpoint
            var fallbackUrl;
            if (source === 'hursat') {
                // HURSAT failed — try the unified /ir/frame with lat/lon so the
                // server can attempt MergIR → GridSat cascade.
                var fiFallback = (irMeta && irMeta.frames) ? irMeta.frames[idx] : null;
                var latParam = fiFallback ? ('&lat=' + fiFallback.lat + '&lon=' + fiFallback.lon) : '';
                fallbackUrl = API_BASE + '/global/ir/frame?sid=' + encodeURIComponent(selectedStorm.sid) + '&frame_idx=' + idx + latParam + '&_v=' + irCacheVer;
            } else {
                // For mergir/gridsat, fall back to HURSAT legacy endpoint
                fallbackUrl = API_BASE + '/global/hursat/frame?sid=' + encodeURIComponent(selectedStorm.sid) + '&frame_idx=' + idx + '&_v=' + irCacheVer;
            }
            fetch(fallbackUrl)
                .then(function (r) { return r.ok ? r.json() : null; })
                .then(function (data) {
                    if (data) {
                        irFrames[idx] = data;
                        updateIRCacheStatus();
                    }
                    _settleFrame(data);
                })
                .catch(function () { _settleFrame(null); });
        });
}

function prefetchIRFrames(currentIdx) {
    if (!irMeta) return;
    var total = irMeta.n_frames;
    var source = irMeta.source || 'hursat';

    // All sources use parallel individual fetches with self-replenishing chains.
    // Each completed fetch triggers another prefetchIRFrames() call, keeping
    // all slots filled until every frame is cached.
    var maxConcurrent;
    if (source === 'gridsat') maxConcurrent = IR_PREFETCH_BATCH_GRIDSAT;
    else if (source === 'mergir') maxConcurrent = IR_PREFETCH_BATCH_MERGIR;
    else maxConcurrent = IR_PREFETCH_BATCH;

    if (irPrefetchActive >= maxConcurrent) return;

    // Scan forward from current display position, wrapping around the full
    // loop, to find uncached frames. Always prioritizes frames the user
    // is about to see. No frontier needed — the scan itself skips cached frames.
    var toFetch = [];
    var slots = maxConcurrent - irPrefetchActive;
    var _now = Date.now();
    function _ready(i) {
        return !irFrames[i] && !irFailedFrames[i] && !irInFlight[i] &&
               !(irFrameRetryAt[i] > _now);
    }
    for (var i = 0; i < total && toFetch.length < slots; i++) {
        var idx = (currentIdx + 1 + i) % total;
        if (_ready(idx)) toFetch.push(idx);
    }

    // Also prefetch a few behind current display (for rewinding)
    for (var j = 1; j <= 3; j++) {
        var prevIdx = (currentIdx - j + total) % total;
        if (_ready(prevIdx) && toFetch.indexOf(prevIdx) === -1 &&
            toFetch.length < slots + 3) {
            toFetch.push(prevIdx);
        }
    }

    if (toFetch.length === 0) { _irScheduleRetryKick(); return; }

    // Fire individual fetches in parallel — self-replenishing chain
    toFetch.forEach(function (idx) {
        irPrefetchActive++;
        fetchIRFrameSingle(idx, function (data) {
            irPrefetchActive--;
            if (!data) _irNoteFrameFailure(idx);
            updateIRCacheStatus();
            // Chain: each completion immediately fills the empty slot
            prefetchIRFrames(irFrameIdx);
        });
    });
}

/* fetchIRBatch removed — all sources now use individual parallel fetches via prefetchIRFrames */

// "2025-10-21T06:00:00" → "21 Oct 2025 06:00 UTC": the site-wide time
// format (tc_time.js) with the year, because this is the archive. sec adds
// the seconds (sondes, scans).
function _gaTime(t, sec) {
    return t ? TCTime.utc(t, { year: true, sec: !!sec }) : '';
}

function updateIRMeta(idx) {
    _cacheIREls();

    var dtText = '';
    var rawDt = '';
    if (irMeta && irMeta.frames && irMeta.frames[idx]) {
        rawDt = irMeta.frames[idx].datetime || '';
        var sat = irMeta.frames[idx].satellite || '';
        dtText = _gaTime(rawDt);
        // A MergIR hour whose image failed the API's scene check (stripes or
        // missing data) is served as the nearest clean scan, or flagged.
        var _qf = irFrames[idx];
        var qcNote = (_qf && _qf.qc_substituted && _qf.actual_datetime)
            ? '  · scan ' + _gaTime(_qf.actual_datetime) + ' (corrupt image at this hour)'
            : (_qf && _qf.qc_degraded ? '  · degraded scan' : '');
        if (_irElDatetime) _irElDatetime.textContent = dtText + (sat ? '  [' + sat + ']' : '') + qcNote;
        // Log NC file for HURSAT debugging
        var frameData = irFrames[idx];
        if (frameData && frameData.nc_file) {
            console.log('Frame ' + idx + ': ' + rawDt + ' → ' + frameData.nc_file);
        }
    }
    if (_irElFrameInfo) {
        _irElFrameInfo.textContent = 'Frame ' + (idx + 1) + ' / ' + (irMeta ? irMeta.n_frames : '?');
    }
    if (_irElSlider) _irElSlider.value = idx;

    // Update per-frame source badge (shows actual source, not planned source)
    var frameData = irFrames[idx];
    var badgeEl = _irElSourceBadge;
    if (badgeEl && frameData && frameData.source) {
        var actualSource = frameData.source;
        var plannedSource = irMeta ? irMeta.source : '';
        var sourceLabels = {
            'mergir': 'MergIR 4km',
            'gridsat': 'GridSat 8km',
            'hursat': 'HURSAT-B1'
        };
        var label = sourceLabels[actualSource] || actualSource;
        // If this frame fell back to a different source, indicate it
        var isFallback = plannedSource && actualSource !== plannedSource;
        badgeEl.textContent = label;
        badgeEl.className = 'panel-badge ir-source-' + actualSource +
            (isFallback ? ' ir-source-fallback' : '');
    }

    // Sync intensity chart marker to current IR time (use raw ISO datetime for Plotly)
    updateIntensityMarker(rawDt);
    updateHovmollerMarker(rawDt);
    updateHovCenterMarker(rawDt);
    updateWindFieldForTime(rawDt);
    _raSyncToTime(rawDt);

    // Sync model forecast overlay to current IR frame time
    if (_modelVisible && _modelAutoSync && _modelData) {
        _syncModelCycleToIR();
    }

    // Update cache status
    updateIRCacheStatus();
}

window.toggleIRPlay = function () {
    if (irPlaying) {
        stopIRPlayback();
    } else {
        startIRPlayback();
    }
};

/** rAF tick for IR playback */
function _irPlaybackTick(ts) {
    if (!irPlaying) return;
    if (ts - irLastTick >= irSpeed) {
        irLastTick = ts;

        var nextIdx = (irFrameIdx + 1) % irMeta.n_frames;

        // If next frame isn't cached and isn't a known failure, skip forward
        // to the nearest cached frame so playback never stalls on a spinner.
        if (!irFrames[nextIdx] && !irFailedFrames[nextIdx]) {
            var skipIdx = -1;
            for (var i = 1; i < irMeta.n_frames; i++) {
                var candidate = (nextIdx + i) % irMeta.n_frames;
                if (irFrames[candidate]) { skipIdx = candidate; break; }
            }
            if (skipIdx >= 0 && skipIdx !== irFrameIdx) {
                irFrameIdx = skipIdx;
                displayIROnMap(irFrames[skipIdx]);
                updateIRMeta(skipIdx);
                prefetchIRFrames(nextIdx);
                irTimer = requestAnimationFrame(_irPlaybackTick);
                return;
            }
        }

        irFrameIdx = nextIdx;
        loadIRFrame(irFrameIdx);
    }
    irTimer = requestAnimationFrame(_irPlaybackTick);
}

function startIRPlayback() {
    if (!irMeta || irMeta.n_frames === 0) return;
    _ga('ga_ir_playback', { storm: selectedStorm ? selectedStorm.name : '', n_frames: irMeta.n_frames });
    irPlaying = true;
    _cacheIREls();
    if (_irElPlayBtn) _irElPlayBtn.innerHTML = '&#9646;&#9646;<span class="ir-btn-lbl"> Pause</span>';

    // Kick a prefetch burst when playback starts so the buffer fills faster
    prefetchIRFrames(irFrameIdx);

    irLastTick = 0;
    irTimer = requestAnimationFrame(_irPlaybackTick);
}

function stopIRPlayback() {
    irPlaying = false;
    if (irTimer) cancelAnimationFrame(irTimer);
    irTimer = null;
    _cacheIREls();
    if (_irElPlayBtn) _irElPlayBtn.innerHTML = '&#9654;&#xFE0E;<span class="ir-btn-lbl"> Play</span>';
    // Phones skip the context layer mid-playback; bring it up to the frame the loop stopped on.
    if (_gaIsTouch() && irMeta && irMeta.frames) _ctxUpdate(irMeta.frames[irFrameIdx]);
}

window.seekIRFrame = function (val) {
    irFrameIdx = parseInt(val);
    loadIRFrame(irFrameIdx);
};

window.stepIRFrame = function (delta) {
    if (!irMeta || !irMeta.frames) return;
    var maxIdx = irMeta.frames.length - 1;
    var newIdx = irFrameIdx + delta;
    if (newIdx < 0) newIdx = 0;
    if (newIdx > maxIdx) newIdx = maxIdx;
    if (newIdx !== irFrameIdx) {
        irFrameIdx = newIdx;
        _cacheIREls();
        if (_irElSlider) _irElSlider.value = newIdx;
        loadIRFrame(newIdx);
    }
};

window.setIRSpeed = function (val) {
    irSpeed = parseInt(val);
    if (irPlaying) {
        stopIRPlayback();
        startIRPlayback();
    }
};

function syncIRToTime(clickedTime) {
    if (!irMeta || !irMeta.frames) return;

    // Find nearest frame to clicked time
    var targetMs = _parseUtcMs(clickedTime);
    var bestIdx = 0;
    var bestDiff = Infinity;

    irMeta.frames.forEach(function (f, idx) {
        var diff = Math.abs(_parseUtcMs(f.datetime) - targetMs);
        if (diff < bestDiff) {
            bestDiff = diff;
            bestIdx = idx;
        }
    });

    irFrameIdx = bestIdx;
    loadIRFrame(bestIdx);
}

/**
 * Jump the IR playback to the frame closest to the storm's lifetime
 * maximum intensity (LMI). Uses the existing track-at-time lookup
 * that the Compare Storms "peak" button uses, so Storm Detail and
 * Compare stay consistent.
 */
window.jumpIRToPeak = function () {
    if (!selectedStorm || !irMeta || !irMeta.frames || !irMeta.frames.length) {
        if (typeof showToast === 'function') showToast('IR frames not loaded yet');
        return;
    }
    var track = allTracks[selectedStorm.sid] || [];
    if (!track.length) {
        if (typeof showToast === 'function') showToast('No track data for peak lookup');
        return;
    }
    var bestIdx = 0;
    var bestWind = -1;
    for (var i = 0; i < irMeta.frames.length; i++) {
        var f = irMeta.frames[i];
        if (!f || !f.datetime) continue;
        var pt = findTrackPointAtTime(track, f.datetime);
        if (pt && pt.w != null && pt.w > bestWind) {
            bestWind = pt.w;
            bestIdx = i;
        }
    }
    _ga('ga_jump_ir_peak', { sid: selectedStorm.sid, peak_wind_kt: bestWind, frame: bestIdx });
    irFrameIdx = bestIdx;
    _cacheIREls();
    if (_irElSlider) _irElSlider.value = bestIdx;
    loadIRFrame(bestIdx);
    if (typeof showToast === 'function') {
        showToast('Jumped to peak intensity · ' + bestWind + ' kt');
    }
};


// ══════════════════════════════════════════════════════════════
//  UTILITIES
// ══════════════════════════════════════════════════════════════

// The shared TCToast (theme.js).
function showToast(message) {
    TCToast.show(message);
}

// ══════════════════════════════════════════════════════════════
//  INIT
// ══════════════════════════════════════════════════════════════

document.addEventListener('DOMContentLoaded', function () {
    loadData();
    _sbWireYearSlider();

    // Render colorbar canvas from default colormap
    renderColorbarCanvas(irSelectedColormap);

    // Load TC-RADAR lookup (tiny file, ~3KB) for cross-linking
    fetch(TC_RADAR_LOOKUP_JSON).then(function (r) { return r.json(); })
        .then(function (data) { tcRadarLookup = data; })
        .catch(function () { tcRadarLookup = {}; });

    // Warm up the API server on page load — a lightweight health check wakes
    // the Render instance so it's ready when the user selects a storm.
    fetch(API_BASE + '/health', { method: 'GET' }).catch(function () {});

    // Keyboard shortcuts
    document.addEventListener('keydown', function (e) {
        // Escape: close any open modal
        if (e.key === 'Escape') {
            var modals = [
                { id: 'analog-modal', close: closeAnalogFinder }
                // ACE / intensity / RI / seasonal / LMI modals moved to
                // tc_climatology.html. Their Esc handler lives on that page.
            ];
            for (var i = 0; i < modals.length; i++) {
                var el = document.getElementById(modals[i].id);
                if (el && el.style.display !== 'none') {
                    modals[i].close();
                    return;
                }
            }
            // No modal open — Esc deselects the storm on the browser map
            // (same as the floating card's × button).
            var tb = document.getElementById('tab-browser');
            if (selectedStorm && tb && tb.offsetParent !== null) {
                dismissMapStormCard();
            }
            return;
        }

        // Don't capture arrow/space when typing in inputs
        var tag = (document.activeElement || {}).tagName || '';
        if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return;
        if (document.activeElement && document.activeElement.isContentEditable) return;

        var activeTabEl = document.querySelector('.ga-tab.active');
        var tab = activeTabEl ? activeTabEl.getAttribute('data-tab') : 'browser';

        if (tab === 'detail') {
            if (irOverlayVisible && irMeta && irMeta.n_frames) {
                // IR active — arrows step frames, space toggles play
                if (e.key === 'ArrowLeft')  { e.preventDefault(); stepIRFrame(-1); }
                if (e.key === 'ArrowRight') { e.preventDefault(); stepIRFrame(1); }
                if (e.key === ' ')          { e.preventDefault(); toggleIRPlay(); }
            } else if (selectedStorm && filteredStorms.length > 0) {
                // No IR — arrows navigate to prev/next storm in filtered list
                if (e.key === 'ArrowLeft' || e.key === 'ArrowRight') {
                    e.preventDefault();
                    var idx = -1;
                    for (var si = 0; si < filteredStorms.length; si++) {
                        if (filteredStorms[si].sid === selectedStorm.sid) { idx = si; break; }
                    }
                    if (idx === -1) return;
                    var newIdx = e.key === 'ArrowLeft' ? idx - 1 : idx + 1;
                    if (newIdx >= 0 && newIdx < filteredStorms.length) {
                        selectStorm(filteredStorms[newIdx]);
                        viewStormDetail();
                    }
                }
            }
        } else if (tab === 'compare') {
            if (_cmpIR && (_cmpIR.left.meta || _cmpIR.right.meta)) {
                // Compare IR loaded — arrows step frames (sync handles both sides)
                if (e.key === 'ArrowLeft')  { e.preventDefault(); stepCompareIR('left', -1); }
                if (e.key === 'ArrowRight') { e.preventDefault(); stepCompareIR('left', 1); }
                if (e.key === ' ')          { e.preventDefault(); toggleCompareIRPlay('left'); }
            }
        }
    });
});

// ═══════════════════════════════════════════════════════════════
// ── MICROWAVE SATELLITE OVERLAY (TC-PRIMED) — GLOBAL ARCHIVE ──
// ═══════════════════════════════════════════════════════════════

var _gaMwOverpassData = [];      // all overpasses for current storm
var _gaMwVisible = false;        // MW overlay is shown on the detail map
var _gaMwMapOverlay = null;      // L.imageOverlay for the current MW frame
var _gaMwMarkers = null;         // L.layerGroup of overpass time-markers on track
var _gaMwLastAtcf = null;        // last ATCF ID we fetched for
var _gaMwMarkerDt = null;        // current MW overpass datetime for intensity line
var _gaNexradMarkerDt = null;    // current NEXRAD scan datetime for intensity line
// Retained MW response for motion-corrected bounds. The MW image is georeferenced
// to the storm center at scan time, but the recon flight track + IR frame on the
// map are at the currently-displayed frame time — often 30–60 min different.
// We re-shift the overlay's bounds on every IR-frame change so the MW image
// stays anchored to the storm even as the user scrubs forward/backward.
// MW scan time (ms since epoch). Set when an overpass is loaded so the
// frame-status line can show "Δt = ±N min" against whatever IR frame
// the user is scrubbing. The visible time gap is the explanation for
// any spatial offset between the MW image and the IR clouds.
var _gaMwScanMs = null;

/** Update #ga-mw-frame-status to reflect the time gap between MW scan
 *  and currently-displayed IR frame. Reads the IR frame's datetime
 *  from irMeta and computes Δt in minutes. */
function _updateMwStatusDt() {
    var status = document.getElementById('ga-mw-frame-status');
    if (!status || !status.dataset.base || _gaMwScanMs == null) return;
    var irMs = NaN;
    if (irMeta && irMeta.frames && irMeta.frames[irFrameIdx]) {
        irMs = _parseUtcMs(irMeta.frames[irFrameIdx].datetime);
    }
    var base = status.dataset.base;
    if (!Number.isFinite(irMs)) {
        status.textContent = base;
        return;
    }
    var dtMin = Math.round((irMs - _gaMwScanMs) / 60000);
    var sign = dtMin >= 0 ? '+' : '−';
    status.textContent = base + '  ·  Δt = ' + sign + Math.abs(dtMin) + ' min vs IR';
}

/**
 * Resample an equirectangular PNG (uniform-lat rows) so the rows are
 * uniformly spaced in Web Mercator y. Returns a Promise resolving to a
 * new data URI. Matches the warp baked into renderTbToDataURI for IR
 * overlays — without it, Leaflet's flat corner-to-corner draw stretches
 * the image latitudinally and the storm centre drifts away from the
 * map's true centre coordinate (~0.5% at 16°N, growing to ~30% at 40°N).
 *
 * Single-row nearest-neighbour resample to keep this cheap; the input
 * MW image is typically 200×200 px so the math runs in <10 ms.
 */
function mercatorWarpDataURI(srcDataURI, southLat, northLat) {
    return new Promise(function (resolve, reject) {
        var img = new Image();
        img.onload = function () {
            var cols = img.naturalWidth;
            var rows = img.naturalHeight;
            var srcCanvas = document.createElement('canvas');
            srcCanvas.width = cols;
            srcCanvas.height = rows;
            var srcCtx = srcCanvas.getContext('2d');
            srcCtx.drawImage(img, 0, 0);
            var srcData = srcCtx.getImageData(0, 0, cols, rows).data;

            var dstCanvas = document.createElement('canvas');
            dstCanvas.width = cols;
            dstCanvas.height = rows;
            var dstCtx = dstCanvas.getContext('2d');
            var dstImage = dstCtx.createImageData(cols, rows);
            var dstData = dstImage.data;

            var mercNorth = Math.log(Math.tan(Math.PI / 4 + northLat * Math.PI / 360));
            var mercSouth = Math.log(Math.tan(Math.PI / 4 + southLat * Math.PI / 360));
            var mercRange = mercNorth - mercSouth;
            var latRange = northLat - southLat;

            for (var outRow = 0; outRow < rows; outRow++) {
                var mercY = mercNorth - (outRow / (rows - 1)) * mercRange;
                var lat = (2 * Math.atan(Math.exp(mercY)) - Math.PI / 2) * 180 / Math.PI;
                var srcRow = Math.round((northLat - lat) / latRange * (rows - 1));
                if (srcRow < 0) srcRow = 0;
                if (srcRow >= rows) srcRow = rows - 1;
                var srcOff = srcRow * cols * 4;
                var dstOff = outRow * cols * 4;
                for (var c = 0, n = cols * 4; c < n; c++) {
                    dstData[dstOff + c] = srcData[srcOff + c];
                }
            }
            dstCtx.putImageData(dstImage, 0, 0);
            resolve(dstCanvas.toDataURL('image/png'));
        };
        img.onerror = function () { reject(new Error('mercatorWarpDataURI: image load failed')); };
        img.src = srcDataURI;
    });
}

/**
 * Fetch all microwave overpasses for the selected storm's lifecycle.
 * Called from renderStormDetail() when a storm with an ATCF ID is viewed.
 */
function loadGlobalMWOverpasses(storm) {
    var status = document.getElementById('ga-mw-status');
    var sel = document.getElementById('ga-mw-overpass-select');
    if (!sel) return;

    var atcfId = storm.atcf_id;
    if (!atcfId) return;

    // Skip if already loaded for this storm
    if (atcfId === _gaMwLastAtcf && _gaMwOverpassData.length > 0) return;
    _gaMwLastAtcf = atcfId;

    sel.innerHTML = '<option value="">Loading...</option>';
    if (status) status.textContent = 'Searching TC-PRIMED...';

    fetch(API_BASE + '/microwave/storm_overpasses?atcf_id=' + encodeURIComponent(atcfId))
        .then(function (r) { if (!r.ok) throw new Error(r.status); return r.json(); })
        .then(function (json) {
            if (_gaMwLastAtcf !== atcfId) return;   // storm changed while in flight
            _gaMwOverpassData = json.overpasses || [];
            sel.innerHTML = '';

            if (_gaMwOverpassData.length === 0) {
                sel.innerHTML = '<option value="">No overpasses found</option>';
                if (status) status.textContent = 'No TC-PRIMED data';
                return;
            }

            for (var i = 0; i < _gaMwOverpassData.length; i++) {
                var op = _gaMwOverpassData[i];
                var label = op.sensor + ' / ' + op.platform + ' — ' + _gaTime(op.datetime);
                var opt = document.createElement('option');
                opt.value = i;
                opt.textContent = label;
                sel.appendChild(opt);
            }

            // Default-select the overpass closest in time to the currently-
            // displayed IR frame. The MW image and IR clouds will never line
            // up perfectly (storms move between scans), but starting from the
            // closest-in-time overpass minimises the visible Δt and makes the
            // initial view useful without the user having to hunt for a
            // matching pass. Falls through to the first option if IR isn't
            // loaded yet (rare — MW typically arrives after IR).
            var defaultIdx = 0;
            var irMs = NaN;
            if (irMeta && irMeta.frames && irMeta.frames[irFrameIdx]) {
                irMs = _parseUtcMs(irMeta.frames[irFrameIdx].datetime);
            }
            if (Number.isFinite(irMs)) {
                var bestDiff = Infinity;
                for (var j = 0; j < _gaMwOverpassData.length; j++) {
                    var dt = _gaMwOverpassData[j].datetime;
                    if (!dt) continue;
                    var opMs = _parseUtcMs(
                        dt.replace(' UTC', '').replace(' ', 'T') + ':00');
                    if (!Number.isFinite(opMs)) continue;
                    var d = Math.abs(opMs - irMs);
                    if (d < bestDiff) { bestDiff = d; defaultIdx = j; }
                }
            }
            sel.value = String(defaultIdx);

            if (status) status.textContent = _gaMwOverpassData.length + ' overpass(es)';
            // Lazy path: the toggle was pressed before the list existed.
            if (_gaMwVisible) {
                addMWTrackMarkers();
                loadGlobalMWOverpass();
            }
        })
        .catch(function (e) {
            sel.innerHTML = '<option value="">Overpasses unavailable</option>';
            TCErrors.show(status, e, 'the microwave overpasses', function () { loadGlobalMWOverpasses(storm); });
        });
}

/**
 * Toggle the MW overlay layer on the global archive detail map.
 */
window.toggleGlobalMWOverlay = function () {
    var btn = document.getElementById('ga-mw-toggle-btn');
    var controls = document.getElementById('ga-mw-controls');

    if (_gaMwVisible) {
        // Hide
        _gaMwVisible = false;
        if (btn) btn.classList.remove('active');
        if (controls) controls.style.display = 'none';
        if (_gaMwMapOverlay && detailMap) { detailMap.removeLayer(_gaMwMapOverlay); }
        if (_gaMwMarkers && detailMap) { detailMap.removeLayer(_gaMwMarkers); }
        // Remove MW line from intensity chart
        _applyIntensityMarker(_lastMarkerDt);
        return;
    }

    // Show
    _gaMwVisible = true;
    if (btn) btn.classList.add('active');
    if (controls) controls.style.display = '';
    _repositionMWControls();

    // If overpasses loaded, show markers on track and auto-load first;
    // otherwise fetch the list now (its completion handler shows them).
    if (_gaMwOverpassData.length > 0) {
        addMWTrackMarkers();
        loadGlobalMWOverpass();
    } else if (selectedStorm && selectedStorm.atcf_id) {
        loadGlobalMWOverpasses(selectedStorm);
    }
};

/**
 * Reposition the MW controls panel (no-op: controls now in normal flow below map).
 */
function _repositionMWControls() {}

/**
 * Add small markers along the storm track showing overpass times.
 */
function addMWTrackMarkers() {
    if (_gaMwMarkers && detailMap) detailMap.removeLayer(_gaMwMarkers);
    _gaMwMarkers = L.layerGroup();

    // Sensor colour map
    var colors = {
        'GMI': '#00bcd4', 'SSMIS': '#ff7043', 'AMSR2': '#66bb6a',
        'SSMI': '#ab47bc', 'TMI': '#ffa726', 'ATMS': '#42a5f5', 'MHS': '#78909c'
    };

    // We don't have lat/lon for each overpass from the API directly,
    // but we can still render them as a visual indicator if the storm track
    // is available. For now, just skip track markers — the dropdown is the
    // primary navigation interface.
    // Future enhancement: interpolate overpass time to track lat/lon.

    if (detailMap) _gaMwMarkers.addTo(detailMap);
}

/**
 * Load the selected MW overpass image onto the detail map.
 */
// Microwave image requests: a sequence number so only the LATEST pick may
// draw (picking pass A then pass B used to let A's slower reply land last and
// replace B on the map), and a small cache so revisiting a pass, or flipping
// 89 GHz ↔ 37 GHz and back, is instant instead of another 1-5 s render.
var _gaMwReqSeq = 0;
var _gaMwRespCache = {}, _gaMwRespOrder = [];
function _gaMwCachePut(url, json) {
    if (!_gaMwRespCache[url]) _gaMwRespOrder.push(url);
    _gaMwRespCache[url] = json;
    while (_gaMwRespOrder.length > 12) delete _gaMwRespCache[_gaMwRespOrder.shift()];
}

window.loadGlobalMWOverpass = function () {
    var sel = document.getElementById('ga-mw-overpass-select');
    var prodSel = document.getElementById('ga-mw-product-select');
    var status = document.getElementById('ga-mw-frame-status');
    if (!sel || sel.value === '') return;

    var idx = parseInt(sel.value, 10);
    var op = _gaMwOverpassData[idx];
    if (!op) return;

    var product = (prodSel && prodSel.value) || '89pct';

    var is37 = (product === '37h' || product === '37v' || product === '37color');
    var is89 = (product === '89pct' || product === '89v' || product === '89h');
    if (is37 && !op.has_37) {
        if (status) status.textContent = op.sensor + ' has no 37 GHz';
        return;
    }
    if (is89 && !op.has_89) {
        if (status) status.textContent = op.sensor + ' has no 89 GHz';
        return;
    }

    if (status) status.textContent = 'Loading ' + product + '...';

    var url = API_BASE + '/microwave/data?s3_key=' + encodeURIComponent(op.s3_key) +
        '&product=' + product + '&mwv=3';

    // Pass storm center if available from the selected storm
    if (selectedStorm) {
        var lat = selectedStorm.lmi_lat || selectedStorm.genesis_lat || 0;
        var lon = selectedStorm.lmi_lon || selectedStorm.genesis_lon || 0;
        url += '&center_lat=' + lat + '&center_lon=' + lon;
    }

    var reqId = ++_gaMwReqSeq;
    var cached = _gaMwRespCache[url];
    (cached ? Promise.resolve(cached)
            : fetch(url)
                .then(function (r) { if (!r.ok) throw new Error(r.status); return r.json(); })
                .then(function (json) { if (json && json.image_b64) _gaMwCachePut(url, json); return json; }))
        .then(function (json) {
            if (reqId !== _gaMwReqSeq) return;   // superseded by a newer pick
            if (!json.image_b64 || !json.bounds) {
                if (status) status.textContent = 'No data returned';
                return;
            }

            var imgUrl = 'data:image/png;base64,' + json.image_b64;
            var bounds = L.latLngBounds(
                L.latLng(json.bounds[0][0], json.bounds[0][1]),
                L.latLng(json.bounds[1][0], json.bounds[1][1])
            );
            // Server renders the MW swath equirectangularly (uniform-lat
            // rows), but Leaflet draws it flat between corners in Web
            // Mercator screen space → image stretches latitudinally. IR
            // overlays solve this client-side in renderTbToDataURI; mirror
            // that here. Warp is async (canvas needs Image.onload) so the
            // overlay creation moves inside the .then().
            mercatorWarpDataURI(imgUrl, json.bounds[0][0], json.bounds[1][0])
                .catch(function (err) {
                    console.warn('[MW] Mercator warp failed, falling back to raw image:', err);
                    return imgUrl;
                })
                .then(function (warpedUrl) {
                    if (reqId !== _gaMwReqSeq) return;
                    if (_gaMwMapOverlay && detailMap) {
                        detailMap.removeLayer(_gaMwMapOverlay);
                    }
                    _gaMwMapOverlay = L.imageOverlay(warpedUrl, bounds, {
                        opacity: 0.8, interactive: false, zIndex: 650
                    });
                    if (_gaMwVisible && detailMap) _gaMwMapOverlay.addTo(detailMap);
                    // The MW image sits at its true geographic location
                    // (where the satellite footprint was at scan time).
                    // It does NOT follow the displayed IR frame — different
                    // layers can have different timestamps and still be
                    // correctly co-located in geographic space.
                });

            // Bring the overpass into view only when it is entirely off-screen.
            // Flying to the swath's CENTER on every load pulled the map off the
            // storm (the middle of a swath can sit hundreds of km away), and
            // with it the recon track, sondes and radar the user was reading.
            if (detailMap && bounds.isValid()) {
                var vb = detailMap.getBounds();
                var overlaps = vb && !(bounds.getEast() < vb.getWest() || bounds.getWest() > vb.getEast() ||
                                       bounds.getNorth() < vb.getSouth() || bounds.getSouth() > vb.getNorth());
                if (!overlaps) {
                    detailMap.flyTo(bounds.getCenter(), detailMap.getZoom(), {
                        animate: true, duration: 0.5
                    });
                }
            }

            if (status) {
                // Store the base label in dataset.base; _updateMwStatusDt
                // appends Δt against the current IR frame each time it
                // runs (initial load + every displayIROnMap call).
                status.dataset.base = json.sensor + ' ' + _gaTime(json.datetime);
                status.textContent = status.dataset.base;
            }
            // Parse MW scan time once so Δt is cheap to recompute later.
            _gaMwScanMs = json.datetime ? _parseUtcMs(
                json.datetime.replace(' UTC', '').replace(' ', 'T') + ':00') : null;
            _updateMwStatusDt();

            // Update MW marker on intensity chart
            // MW datetime is "YYYY-MM-DD HH:MM UTC" → convert to ISO for Plotly
            if (json.datetime) {
                var mwDt = json.datetime.replace(' UTC', '').replace(' ', 'T') + ':00';
                _gaMwMarkerDt = mwDt;
            }
            _applyIntensityMarker(_lastMarkerDt);
        })
        .catch(function (e) {
            if (reqId !== _gaMwReqSeq) return;
            TCErrors.show(status, e, 'this microwave image', window.loadGlobalMWOverpass);
        });
};

/**
 * Remove the MW overlay and reset state (called when switching storms).
 */
function removeGlobalMWOverlay() {
    if (_gaMwMapOverlay && detailMap) { detailMap.removeLayer(_gaMwMapOverlay); _gaMwMapOverlay = null; }
    if (_gaMwMarkers && detailMap) { detailMap.removeLayer(_gaMwMarkers); _gaMwMarkers = null; }
    _gaMwOverpassData = [];
    _gaMwVisible = false;
    _gaMwLastAtcf = null;
    _gaMwMarkerDt = null;
    var btn = document.getElementById('ga-mw-toggle-btn');
    if (btn) btn.classList.remove('active');
    var controls = document.getElementById('ga-mw-controls');
    if (controls) controls.style.display = 'none';
}


// ═══════════════════════════════════════════════════════════════
// ── NEXRAD WSR-88D GROUND RADAR OVERLAY ───────────────────────
// ═══════════════════════════════════════════════════════════════

var _gaNexradVisible = false;
var _gaNexradMapOverlay = null;
var _gaNexradData = null;       // raw uint8 hover data
var _gaNexradRows = 0;
var _gaNexradCols = 0;
var _gaNexradCount = null;      // per-pixel super-res gate count (uint8; 255 = gap-filled)
var _gaNexradCountRows = 0;
var _gaNexradCountCols = 0;
var _gaNexradVmin = -32;
var _gaNexradVmax = 95;
var _gaNexradBounds = null;     // L.latLngBounds
var _gaNexradUnits = 'dBZ';
var _gaNexradLastStormId = null;
var _gaNexradTooltip = null;
var _gaNexradUpdateTimer = null;
var _gaNexradLastFrameLat = null;
var _gaNexradLastFrameLon = null;
var _gaNexradLastFrameTime = null;
var _gaNexradScanTimer = null;
var _gaNexradSiteLat = null;     // radar antenna lat (for beam-height calc)
var _gaNexradSiteLon = null;     // radar antenna lon
var _gaNexradTilt = null;        // sweep elevation angle (deg)
var _gaNexradProduct = null;     // 'velocity' or 'reflectivity'
var _gaNexradExtremaMarkers = []; // L.markers for min/max value labels
var _gaNexradExtremaVisible = true; // toggled by the "Extrema" checkbox in NEXRAD controls
var _gaNexradPrefetched = Object.create(null); // key: site|s3_key|product → 1
var _gaNexradPrefetchInflight = 0;

/**
 * Sync NEXRAD dropdowns with the current IR frame.
 *  - Sites are refreshed only when position moves >0.5° (slow with TC motion).
 *  - Scans are refreshed whenever the IR frame time changes.
 * Both paths preserve any in-flight selection so the user's choices stick.
 */
function _syncNexradWithIRFrame() {
    var fm = irMeta && irMeta.frames ? irMeta.frames[irFrameIdx] : null;
    if (!fm) return;

    if (fm.lat != null && fm.lon != null) {
        _updateNexradForFrame(fm.lat, fm.lon);
    }

    if (fm.datetime && fm.datetime !== _gaNexradLastFrameTime) {
        _gaNexradLastFrameTime = fm.datetime;
        var siteSelect = document.getElementById('ga-nexrad-site-select');
        if (siteSelect && siteSelect.value) {
            if (_gaNexradScanTimer) clearTimeout(_gaNexradScanTimer);
            _gaNexradScanTimer = setTimeout(function () {
                loadNexradScans();
            }, 250);
        }
    }
}

/**
 * Refresh the NEXRAD site list when storm position changes meaningfully.
 * Throttled by >0.5° displacement to avoid hammering the API during animation.
 */
function _updateNexradForFrame(lat, lon) {
    if (_gaNexradLastFrameLat != null &&
        Math.abs(lat - _gaNexradLastFrameLat) < 0.5 &&
        Math.abs(lon - _gaNexradLastFrameLon) < 0.5) {
        return;
    }
    _gaNexradLastFrameLat = lat;
    _gaNexradLastFrameLon = lon;

    if (_gaNexradUpdateTimer) clearTimeout(_gaNexradUpdateTimer);
    _gaNexradUpdateTimer = setTimeout(function () {
        if (selectedStorm) {
            loadNexradSites(selectedStorm, lat, lon);
        }
    }, 500);
}

/**
 * Check for nearby NEXRAD sites when a storm is selected.
 * Uses the storm's current track position and time.
 */
function loadNexradSites(storm, frameLat, frameLon) {
    var siteSelect = document.getElementById('ga-nexrad-site-select');
    var status = document.getElementById('ga-nexrad-status');
    if (!siteSelect) return;

    // Prefer current IR frame position, fall back to LMI, then genesis
    var lat = frameLat || storm.lmi_lat || storm.genesis_lat;
    var lon = frameLon || storm.lmi_lon || storm.genesis_lon;
    if (!lat || !lon) {
        if (status) status.textContent = 'No position';
        return;
    }

    _gaNexradLastStormId = storm.sid;
    var prevSelected = siteSelect.value;
    var hadOptions = siteSelect.options.length > 0 &&
                     !!siteSelect.options[0].value;
    if (!hadOptions) {
        siteSelect.innerHTML = '<option value="">Searching...</option>';
    }
    if (status) status.textContent = hadOptions ? 'Refreshing…' : '';

    fetch(API_BASE + '/nexrad/sites?lat=' + lat + '&lon=' + lon + '&max_range_km=500')
        .then(function (r) { if (!r.ok) throw new Error(r.status); return r.json(); })
        .then(function (json) {
            siteSelect.innerHTML = '';
            if (!json.sites || json.sites.length === 0) {
                siteSelect.innerHTML = '<option value="">No nearby radars</option>';
                if (status) status.textContent = 'No 88D coverage';
                return;
            }

            for (var i = 0; i < json.sites.length; i++) {
                var s = json.sites[i];
                var opt = document.createElement('option');
                opt.value = s.site;
                opt.textContent = s.site + ' — ' + s.name + ' (' + s.distance_km + ' km)';
                siteSelect.appendChild(opt);
            }

            // Preserve the user's previous site selection if still in range
            var keptSelection = false;
            if (prevSelected) {
                for (var j = 0; j < siteSelect.options.length; j++) {
                    if (siteSelect.options[j].value === prevSelected) {
                        siteSelect.selectedIndex = j;
                        keptSelection = true;
                        break;
                    }
                }
            }

            if (status) status.textContent = json.sites.length + ' site(s)';

            // Auto-trigger scan search if 88D is visible. If we kept the
            // user's site, _syncNexradWithIRFrame will already handle scans
            // on each frame change, so only fire here when the site changed.
            if (_gaNexradVisible && !keptSelection) loadNexradScans();
        })
        .catch(function (e) {
            // Keep prior options visible on transient errors so the user can retry
            if (!hadOptions) {
                siteSelect.innerHTML = '<option value="">Retry on next frame</option>';
            }
            TCErrors.show(status, e, 'the NEXRAD sites', function () { loadNexradSites(storm, frameLat, frameLon); });
        });
}

/**
 * Load available scans for the selected site near the current IR frame time.
 */
window.loadNexradScans = function () {
    var siteSelect = document.getElementById('ga-nexrad-site-select');
    var scanSelect = document.getElementById('ga-nexrad-scan-select');
    var status = document.getElementById('ga-nexrad-frame-status');
    if (!siteSelect || !scanSelect || !siteSelect.value) return;

    var site = siteSelect.value;

    // Get the current IR frame time as reference
    var refTime = null;
    // 1. Try IR frame metadata datetime
    var fm = irMeta && irMeta.frames ? irMeta.frames[irFrameIdx] : null;
    if (fm && fm.datetime) {
        // datetime format: "YYYY-MM-DD HH:MM UTC" → convert to ISO
        refTime = fm.datetime.replace(' UTC', '').replace(' ', 'T') + ':00';
    }
    // 2. Fall back to intensity marker datetime
    if (!refTime && typeof _lastMarkerDt !== 'undefined' && _lastMarkerDt) {
        refTime = _lastMarkerDt;
    }
    // 3. Fall back to storm genesis
    if (!refTime && selectedStorm) {
        var y = selectedStorm.year || 2020;
        var m = selectedStorm.month || 1;
        var d = selectedStorm.day || 1;
        refTime = y + '-' + String(m).padStart(2, '0') + '-' + String(d).padStart(2, '0') + 'T12:00:00';
    }
    if (!refTime) {
        if (status) status.textContent = 'No reference time';
        return;
    }

    var hadScanOptions = scanSelect.options.length > 0 &&
                         !!scanSelect.options[0].value;
    if (!hadScanOptions) {
        scanSelect.innerHTML = '<option value="">Loading...</option>';
    }
    if (status) status.textContent = hadScanOptions ? 'Refreshing\u2026' : 'Searching...';

    fetch(API_BASE + '/nexrad/scans?site=' + site + '&datetime=' + encodeURIComponent(refTime) + '&window_min=90')
        .then(function (r) { if (!r.ok) throw new Error(r.status); return r.json(); })
        .then(function (json) {
            scanSelect.innerHTML = '';
            if (!json.scans || json.scans.length === 0) {
                scanSelect.innerHTML = '<option value="">No scans found</option>';
                if (status) status.textContent = 'No scans';
                return;
            }

            for (var i = 0; i < json.scans.length; i++) {
                var sc = json.scans[i];
                var opt = document.createElement('option');
                opt.value = sc.s3_key;
                opt.textContent = _gaTime(sc.scan_time, true) + ' (\u0394' + Math.round(sc.delta_sec) + ' s)';
                scanSelect.appendChild(opt);
            }

            if (status) status.textContent = json.scans.length + ' scan(s)';

            // Pre-select the closest scan to the requested time
            var ci = json.closest_index || 0;
            if (ci < scanSelect.options.length) scanSelect.selectedIndex = ci;

            // Auto-load closest scan
            loadNexradFrame();
        })
        .catch(function (e) {
            // Keep prior options visible on transient errors
            if (!hadScanOptions) {
                scanSelect.innerHTML = '<option value="">Retry on next frame</option>';
            }
            TCErrors.show(status, e, 'the NEXRAD scans', window.loadNexradScans);
        });
};

/**
 * Load and display a NEXRAD radar frame on the detail map.
 */
// Only the latest scan pick may draw: a cold scan renders in 10-15 s, and
// without this a slow reply for an earlier pick could replace the scan the
// user had since moved to.
var _gaNexradReqSeq = 0;

window.loadNexradFrame = function () {
    var scanSelect = document.getElementById('ga-nexrad-scan-select');
    var siteSelect = document.getElementById('ga-nexrad-site-select');
    var prodSelect = document.getElementById('ga-nexrad-product-select');
    var status = document.getElementById('ga-nexrad-frame-status');
    if (!scanSelect || !scanSelect.value || !siteSelect || !siteSelect.value) return;

    var s3Key = scanSelect.value;
    var site = siteSelect.value;
    var product = (prodSelect && prodSelect.value) || 'reflectivity';

    if (status) status.textContent = 'Loading ' + product + '...';

    var url = API_BASE + '/nexrad/frame?site=' + encodeURIComponent(site) +
        '&s3_key=' + encodeURIComponent(s3Key) +
        '&product=' + product;
    var reqId = ++_gaNexradReqSeq;

    fetch(url)
        .then(function (r) { if (!r.ok) throw new Error(r.status); return r.json(); })
        .then(function (json) {
            if (reqId !== _gaNexradReqSeq) return;   // superseded by a newer pick
            if (!json.image || !json.bounds) {
                if (status) status.textContent = 'No data returned';
                return;
            }

            var bounds = L.latLngBounds(
                L.latLng(json.bounds[0][0], json.bounds[0][1]),
                L.latLng(json.bounds[1][0], json.bounds[1][1])
            );

            // Store hover data
            if (json.data) {
                var raw = atob(json.data);
                _gaNexradData = new Uint8Array(raw.length);
                for (var i = 0; i < raw.length; i++) _gaNexradData[i] = raw.charCodeAt(i);
                _gaNexradRows = json.data_rows;
                _gaNexradCols = json.data_cols;
                _gaNexradVmin = json.data_vmin;
                _gaNexradVmax = json.data_vmax;
            }
            // Store per-pixel super-res gate count (matches data grid shape).
            // 0 = no data, 255 = gap-filled from 3×3 neighbors, 1-254 = actual count.
            if (json.count_data) {
                var rawC = atob(json.count_data);
                _gaNexradCount = new Uint8Array(rawC.length);
                for (var j = 0; j < rawC.length; j++) _gaNexradCount[j] = rawC.charCodeAt(j);
                _gaNexradCountRows = json.count_rows;
                _gaNexradCountCols = json.count_cols;
            } else {
                _gaNexradCount = null;
                _gaNexradCountRows = 0;
                _gaNexradCountCols = 0;
            }
            _gaNexradBounds = bounds;
            _gaNexradUnits = json.units || 'dBZ';
            _gaNexradSiteLat = (typeof json.site_lat === 'number') ? json.site_lat : null;
            _gaNexradSiteLon = (typeof json.site_lon === 'number') ? json.site_lon : null;
            _gaNexradTilt = (typeof json.tilt === 'number') ? json.tilt : null;
            _gaNexradProduct = product;

            // Update overlay
            if (_gaNexradMapOverlay && detailMap) {
                detailMap.removeLayer(_gaNexradMapOverlay);
            }
            _gaNexradMapOverlay = L.imageOverlay(json.image, bounds, {
                opacity: 0.75, interactive: false, zIndex: 640
            });
            if (_gaNexradVisible && detailMap) _gaNexradMapOverlay.addTo(detailMap);

            if (status) status.textContent = json.site + ' ' + _gaTime(json.scan_time) + ' — ' + json.label + ' (tilt ' + json.tilt + '\u00B0)';

            // Update NEXRAD vertical line on the intensity chart.
            // Backend scan_time is "YYYY-MM-DD HH:MM:SS UTC" — coerce to
            // an ISO string Plotly's date axis can parse directly.
            if (json.scan_time) {
                _gaNexradMarkerDt = json.scan_time
                    .replace(' UTC', 'Z')
                    .replace(' ', 'T');
                _applyIntensityMarker(_lastMarkerDt);
            }

            // Update colorbar
            _updateGaNexradColorbar(product);

            // Drop labeled markers at min/max value locations (velocity →
            // both, reflectivity → max only). Single-pixel spikes are
            // filtered by requiring valid 3x3 neighbors.
            _updateGaNexradExtremaMarkers();

            // Prefetch ±2 adjacent scans so the next user step is a warm
            // GCS hit instead of a 10-15s cold render.
            _prefetchAdjacentNexradScans(s3Key, site, product, 2);

            // Also prefetch the sibling product at the SAME scan so toggling
            // velocity ↔ reflectivity is instant.
            var siblingProduct = (product === 'velocity') ? 'reflectivity' : 'velocity';
            _prefetchNexradSibling(s3Key, site, siblingProduct);
        })
        .catch(function (e) {
            if (reqId !== _gaNexradReqSeq) return;
            TCErrors.show(status, e, 'this NEXRAD scan', window.loadNexradFrame);
        });
};

/**
 * Fire-and-forget /nexrad/frame request for the OTHER product (velocity if
 * we just loaded reflectivity, and vice versa) at the same scan timestamp.
 * Goal: when the user toggles the product select, the response is a warm
 * GCS cache hit instead of a 10-15s cold render. Response is discarded.
 */
function _prefetchNexradSibling(s3Key, site, siblingProduct) {
    if (!s3Key || !site || !siblingProduct) return;
    var cacheKey = site + '|' + s3Key + '|' + siblingProduct;
    if (_gaNexradPrefetched[cacheKey]) return;
    _gaNexradPrefetched[cacheKey] = 1;
    var url = API_BASE + '/nexrad/frame?site=' + encodeURIComponent(site) +
        '&s3_key=' + encodeURIComponent(s3Key) +
        '&product=' + siblingProduct;
    fetch(url).then(function (r) { return r.ok ? r.text() : null; }).catch(function () {});
}

/**
 * Fire silent /nexrad/frame requests for scans on either side of the current
 * one so the backend writes them to GCS. By the time the user steps to an
 * adjacent frame the response is a warm cache hit. We discard the response —
 * the goal is just to populate cache.
 *
 * Throttled to one in-flight prefetch at a time so we don't stampede Cloud Run.
 */
function _prefetchAdjacentNexradScans(currentS3Key, site, product, count) {
    var scanSelect = document.getElementById('ga-nexrad-scan-select');
    if (!scanSelect || !scanSelect.options.length) return;

    var idx = -1;
    for (var i = 0; i < scanSelect.options.length; i++) {
        if (scanSelect.options[i].value === currentS3Key) { idx = i; break; }
    }
    if (idx < 0) return;

    // Build interleaved [+1, -1, +2, -2, ...] order so the most likely
    // next click is warmed first.
    var targets = [];
    for (var d = 1; d <= count; d++) {
        if (idx + d < scanSelect.options.length) targets.push(scanSelect.options[idx + d].value);
        if (idx - d >= 0) targets.push(scanSelect.options[idx - d].value);
    }

    var MAX_INFLIGHT = 2;
    targets.forEach(function (s3Key) {
        if (!s3Key) return;
        var cacheKey = site + '|' + s3Key + '|' + product;
        if (_gaNexradPrefetched[cacheKey]) return;
        _gaNexradPrefetched[cacheKey] = 1;

        var fire = function () {
            _gaNexradPrefetchInflight++;
            var url = API_BASE + '/nexrad/frame?site=' + encodeURIComponent(site) +
                '&s3_key=' + encodeURIComponent(s3Key) +
                '&product=' + product;
            fetch(url)
                .then(function (r) { return r.ok ? r.text() : null; })
                .catch(function () {})
                .then(function () { _gaNexradPrefetchInflight--; });
        };

        if (_gaNexradPrefetchInflight < MAX_INFLIGHT) {
            fire();
        } else {
            // Defer — re-check shortly. Keeps queueing simple without a
            // formal worker pool.
            (function poll() {
                if (_gaNexradPrefetchInflight < MAX_INFLIGHT) fire();
                else setTimeout(poll, 400);
            })();
        }
    });
}

/**
 * Toggle the NEXRAD overlay on/off.
 */
window.toggleGlobalNexradOverlay = function () {
    var btn = document.getElementById('ga-nexrad-toggle-btn');
    var controls = document.getElementById('ga-nexrad-controls');

    if (_gaNexradVisible) {
        _ga('ga_nexrad_toggle', { visible: false, sid: selectedStorm ? selectedStorm.sid : null });
        _gaNexradVisible = false;
        if (btn) btn.classList.remove('active');
        if (controls) controls.style.display = 'none';
        if (_gaNexradMapOverlay && detailMap) detailMap.removeLayer(_gaNexradMapOverlay);
        if (_gaNexradExtremaMarkers && _gaNexradExtremaMarkers.length && detailMap) {
            for (var ei = 0; ei < _gaNexradExtremaMarkers.length; ei++) {
                try { detailMap.removeLayer(_gaNexradExtremaMarkers[ei]); } catch (err) {}
            }
            _gaNexradExtremaMarkers = [];
        }
        // Drop the NEXRAD time line from the intensity chart.
        _gaNexradMarkerDt = null;
        _applyIntensityMarker(_lastMarkerDt);
        return;
    }

    _ga('ga_nexrad_toggle', { visible: true, sid: selectedStorm ? selectedStorm.sid : null });
    _gaNexradVisible = true;
    if (btn) btn.classList.add('active');
    if (controls) controls.style.display = '';

    // If overlay already loaded, just show it
    if (_gaNexradMapOverlay && detailMap) _gaNexradMapOverlay.addTo(detailMap);

    // Recompute extrema markers from cached grid (cheap; avoids stale state)
    _updateGaNexradExtremaMarkers();

    // Search sites using current IR frame position, with LMI/genesis fallback
    if (selectedStorm) {
        var fm = irMeta && irMeta.frames ? irMeta.frames[irFrameIdx] : null;
        if (fm && fm.lat != null) {
            loadNexradSites(selectedStorm, fm.lat, fm.lon);
        } else {
            loadNexradSites(selectedStorm);
        }
    }

    // Load scans for currently selected site
    var siteSelect = document.getElementById('ga-nexrad-site-select');
    if (siteSelect && siteSelect.value) {
        loadNexradScans();
    }
};

/**
 * Toggle the "max inbound / max outbound" extrema markers on the radar
 * overlay. Wired to the `Extrema` checkbox in the NEXRAD controls strip.
 * Hides existing markers immediately; re-creates them on the next
 * frame/site/scan/product change via _updateGaNexradExtremaMarkers().
 */
window.toggleGaNexradExtrema = function () {
    var cb = document.getElementById('ga-nexrad-extrema-toggle');
    _gaNexradExtremaVisible = !!(cb && cb.checked);
    _updateGaNexradExtremaMarkers();
};

/**
 * Handle hover readout for NEXRAD data.
 * Called from the shared mousemove handler on detailMap.
 */
function _handleNexradMouseMove(e) {
    if (!_gaNexradVisible || !_gaNexradData || !_gaNexradBounds || !detailMap) return null;

    var lat = e.latlng.lat;
    var lng = e.latlng.lng;
    var b = _gaNexradBounds;

    if (lat < b.getSouth() || lat > b.getNorth() ||
        lng < b.getWest() || lng > b.getEast()) {
        return null;
    }

    // Mercator-corrected interpolation (same as IR hover)
    function _latToMercY(d) {
        var r = d * Math.PI / 180;
        return Math.log(Math.tan(Math.PI / 4 + r / 2));
    }
    var mercNorth = _latToMercY(b.getNorth());
    var mercSouth = _latToMercY(b.getSouth());
    var mercLat   = _latToMercY(lat);
    var fracY = (mercNorth - mercLat) / (mercNorth - mercSouth);
    var fracX = (lng - b.getWest()) / (b.getEast() - b.getWest());
    var row = Math.min(Math.floor(fracY * _gaNexradRows), _gaNexradRows - 1);
    var col = Math.min(Math.floor(fracX * _gaNexradCols), _gaNexradCols - 1);

    var rawVal = _gaNexradData[row * _gaNexradCols + col];
    if (rawVal === 0) return null;

    // Decode uint8 → physical value
    var val = _gaNexradVmin + (rawVal - 1) * (_gaNexradVmax - _gaNexradVmin) / 254.0;
    var out = { value: val.toFixed(1), units: _gaNexradUnits };

    // Per-pixel super-res gate count (server-side bin-averaging).
    // 255 is a sentinel for pixels back-filled from 3×3 neighbors.
    if (_gaNexradCount && _gaNexradCountRows === _gaNexradRows && _gaNexradCountCols === _gaNexradCols) {
        var nRaw = _gaNexradCount[row * _gaNexradCountCols + col];
        if (nRaw === 255) {
            out.gateCount = 'interp';
        } else if (nRaw > 0) {
            out.gateCount = nRaw;
        }
    }

    // Beam height ARL using 4/3-earth-radius approximation. Only valid
    // when we know the antenna location and sweep elevation angle.
    if (_gaNexradSiteLat != null && _gaNexradSiteLon != null && _gaNexradTilt != null) {
        var rangeKm = _haversineKm(_gaNexradSiteLat, _gaNexradSiteLon, lat, lng);
        out.beamKm = _beamHeightKm(rangeKm, _gaNexradTilt);
    }
    return out;
}

// 4/3-earth radar beam height (km ARL). r_km = slant range, tiltDeg = elev angle.
function _beamHeightKm(rKm, tiltDeg) {
    var ka = (4.0/3.0) * 6371.0; // effective earth radius for refraction
    var th = tiltDeg * Math.PI / 180;
    return Math.sqrt(rKm*rKm + ka*ka + 2*rKm*ka*Math.sin(th)) - ka;
}

// Compute global min/max of the loaded NEXRAD grid (skipping single-pixel
// spikes by requiring valid neighbors) and place labeled markers on the map.
// Velocity → min (max inbound) + max (max outbound). Reflectivity → max only.
function _updateGaNexradExtremaMarkers() {
    // Clear any existing markers first
    if (_gaNexradExtremaMarkers && _gaNexradExtremaMarkers.length) {
        for (var i = 0; i < _gaNexradExtremaMarkers.length; i++) {
            try { detailMap.removeLayer(_gaNexradExtremaMarkers[i]); } catch (err) {}
        }
        _gaNexradExtremaMarkers = [];
    }
    if (!_gaNexradVisible || !_gaNexradData || !_gaNexradBounds || !detailMap) return;
    if (!_gaNexradRows || !_gaNexradCols) return;
    // User-controlled "Extrema" toggle — when off, we've already cleared
    // any existing markers above and we bail before placing new ones.
    if (!_gaNexradExtremaVisible) return;

    var rows = _gaNexradRows, cols = _gaNexradCols, data = _gaNexradData;
    var minRaw = 256, minRow = -1, minCol = -1;
    var maxRaw = 0,   maxRow = -1, maxCol = -1;
    var doMin = (_gaNexradProduct === 'velocity');

    // Filter parameters tuned to reject far-range dealiasing-error clusters
    // and gap-filled noise (e.g., Harvey 2017 KCRP where the raw extrema
    // landed on coherent-but-mis-folded outbound patches ~150 km from the
    // actual eyewall).
    //
    //   GATE_COUNT_MIN — candidate must have ≥ this many real super-res
    //                    gates contributing to the bin average. Excludes
    //                    the gap-fill sentinel (255) and 1-2 gate bins.
    //   COHERENCE_MIN  — out of 8 surrounding neighbours, this many must
    //                    have a value within COHERENCE_TOL m/s of the
    //                    candidate. Isolates real clusters from speckle.
    //   COHERENCE_TOL  — ±m/s window for neighbour coherence check.
    //   STORM_MAX_KM   — candidate must be within this distance of the
    //                    best-track storm centre. Rejects large coherent
    //                    mis-folded patches in the outer rainbands which
    //                    pass the other two filters.
    var GATE_COUNT_MIN = 4;
    var COHERENCE_MIN  = 5;
    var COHERENCE_TOL_MS = 10.0;
    var STORM_MAX_KM   = 100.0;
    var tolRaw = COHERENCE_TOL_MS / ((_gaNexradVmax - _gaNexradVmin) / 254.0);
    var haveCount = !!(_gaNexradCount &&
                       _gaNexradCountRows === rows &&
                       _gaNexradCountCols === cols);

    // Storm centre at this frame, used to localise the extrema search to
    // the inner core. Falls back to the radar antenna position if the IR
    // frame doesn't carry a best-track lat/lon (rare); fall back to no
    // distance filter if even that is missing.
    var stormLat = null, stormLon = null;
    var frMeta = (irMeta && irMeta.frames) ? irMeta.frames[irFrameIdx] : null;
    if (frMeta && typeof frMeta.lat === 'number' && typeof frMeta.lon === 'number') {
        stormLat = frMeta.lat; stormLon = frMeta.lon;
    } else if (_gaNexradSiteLat != null && _gaNexradSiteLon != null) {
        stormLat = _gaNexradSiteLat; stormLon = _gaNexradSiteLon;
    }

    var b = _gaNexradBounds;
    var mercNFilt = Math.log(Math.tan(Math.PI/4 + b.getNorth() * Math.PI/180 / 2));
    var mercSFilt = Math.log(Math.tan(Math.PI/4 + b.getSouth() * Math.PI/180 / 2));
    function _cellLatLngFilt(rr, cc) {
        var fY = (rr + 0.5) / rows;
        var fX = (cc + 0.5) / cols;
        var mLat = mercNFilt - fY * (mercNFilt - mercSFilt);
        var lat = (2 * Math.atan(Math.exp(mLat)) - Math.PI/2) * 180 / Math.PI;
        var lng = b.getWest() + fX * (b.getEast() - b.getWest());
        return [lat, lng];
    }

    for (var r = 1; r < rows - 1; r++) {
        for (var c = 1; c < cols - 1; c++) {
            var v = data[r * cols + c];
            if (v === 0) continue;

            if (haveCount) {
                var nRaw = _gaNexradCount[r * cols + c];
                // Skip gap-filled sentinel (255) and sparse-bin candidates.
                if (nRaw === 255 || nRaw < GATE_COUNT_MIN) continue;
            }

            // Coherence: count neighbours within ±tol of the candidate.
            var nCoh = 0;
            for (var dr = -1; dr <= 1; dr++) {
                for (var dc = -1; dc <= 1; dc++) {
                    if (dr === 0 && dc === 0) continue;
                    var nv = data[(r+dr) * cols + (c+dc)];
                    if (nv !== 0 && Math.abs(nv - v) <= tolRaw) nCoh++;
                }
            }
            if (nCoh < COHERENCE_MIN) continue;

            // Distance from storm centre — bounds the search to the core.
            if (stormLat != null) {
                var ll = _cellLatLngFilt(r, c);
                if (_haversineKm(stormLat, stormLon, ll[0], ll[1]) > STORM_MAX_KM) continue;
            }

            if (v > maxRaw) { maxRaw = v; maxRow = r; maxCol = c; }
            if (doMin && v < minRaw) { minRaw = v; minRow = r; minCol = c; }
        }
    }

    var b = _gaNexradBounds;
    var mercN = Math.log(Math.tan(Math.PI/4 + b.getNorth() * Math.PI/180 / 2));
    var mercS = Math.log(Math.tan(Math.PI/4 + b.getSouth() * Math.PI/180 / 2));
    function _cellLatLng(rr, cc) {
        var fY = (rr + 0.5) / rows;
        var fX = (cc + 0.5) / cols;
        var mLat = mercN - fY * (mercN - mercS);
        var lat = (2 * Math.atan(Math.exp(mLat)) - Math.PI/2) * 180 / Math.PI;
        var lng = b.getWest() + fX * (b.getEast() - b.getWest());
        return [lat, lng];
    }
    function _decode(raw) {
        return _gaNexradVmin + (raw - 1) * (_gaNexradVmax - _gaNexradVmin) / 254.0;
    }
    function _addMarker(rr, cc, raw, color, prefix) {
        var ll = _cellLatLng(rr, cc);
        var val = _decode(raw);
        var label = prefix + val.toFixed(1) + ' ' + _gaNexradUnits;
        var dot = L.circleMarker(ll, {
            radius: 5,
            color: '#0f1623',
            weight: 1.5,
            fillColor: color,
            fillOpacity: 1,
            pane: 'markerPane'
        });
        dot.bindTooltip(label, {
            permanent: true,
            direction: 'top',
            offset: [0, -6],
            className: 'nexrad-extrema-label'
        });
        dot.addTo(detailMap);
        _gaNexradExtremaMarkers.push(dot);
    }

    if (maxRow >= 0) {
        // Max outbound (velocity) is positive away-from-radar; for reflectivity it's the heaviest echo
        var maxColor = doMin ? '#ff3b3b' : '#ff00ff';
        var maxPrefix = doMin ? 'Max outbound: ' : 'Max: ';
        _addMarker(maxRow, maxCol, maxRaw, maxColor, maxPrefix);
    }
    if (doMin && minRow >= 0) {
        _addMarker(minRow, minCol, minRaw, '#3b82ff', 'Max inbound: ');
    }
}

/**
 * Update the NEXRAD colorbar in the global archive controls.
 */
function _updateGaNexradColorbar(product) {
    var el = document.getElementById('ga-nexrad-colorbar');
    if (!el) return;

    if (product === 'velocity') {
        // Discrete 10 m/s bands — must match nexrad_api.py:_build_velocity_lut.
        // 20 flex divs, each a band midpoint colour, in order from -100 → +100.
        var velBands = [
            'rgb(18,86,92)',    /* -95 */
            'rgb(19,113,92)',   /* -85 */
            'rgb(20,140,92)',   /* -75 */
            'rgb(32,164,91)',   /* -65 */
            'rgb(44,188,90)',   /* -55 */
            'rgb(70,207,96)',   /* -45 */
            'rgb(110,221,108)', /* -35 */
            'rgb(150,235,120)', /* -25 */
            'rgb(190,238,173)', /* -15 */
            'rgb(219,235,205)', /* -5  pale green-cream */
            'rgb(236,225,215)', /* +5  pale pink-cream  */
            'rgb(247,205,205)', /* +15 */
            'rgb(250,175,175)', /* +25 */
            'rgb(244,139,147)', /* +35 */
            'rgb(238,103,119)', /* +45 */
            'rgb(226,76,105)',  /* +55 */
            'rgb(208,58,105)',  /* +65 */
            'rgb(190,40,105)',  /* +75 */
            'rgb(172,38,131)',  /* +85 */
            'rgb(154,36,157)'   /* +95 */
        ];
        var velSwatchHtml = velBands.map(function (c) {
            return '<div style="flex:1;background:' + c + ';"></div>';
        }).join('');
        el.innerHTML =
            '<div style="display:flex;height:8px;border-radius:3px;border:1px solid rgba(15, 22, 35,0.15);overflow:hidden;">' +
                velSwatchHtml +
            '</div>' +
            '<div style="display:flex;justify-content:space-between;font-size:10px;color:var(--slate);margin-top:2px;">' +
                '<span>-100 m/s</span><span>-50</span><span>0</span><span>+50</span><span>+100 m/s</span>' +
            '</div>';
    } else {
        el.innerHTML =
            '<div style="display:flex;height:8px;border-radius:3px;border:1px solid rgba(15, 22, 35,0.15);overflow:hidden;">' +
                '<div style="flex:1;background:#04E9E7;"></div>' +
                '<div style="flex:1;background:#019FF4;"></div>' +
                '<div style="flex:1;background:#0300F4;"></div>' +
                '<div style="flex:1;background:#02FD02;"></div>' +
                '<div style="flex:1;background:#01C501;"></div>' +
                '<div style="flex:1;background:#008E00;"></div>' +
                '<div style="flex:1;background:#FDF802;"></div>' +
                '<div style="flex:1;background:#E5BC00;"></div>' +
                '<div style="flex:1;background:#FD9500;"></div>' +
                '<div style="flex:1;background:#FD0000;"></div>' +
                '<div style="flex:1;background:#D40000;"></div>' +
                '<div style="flex:1;background:#BC0000;"></div>' +
                '<div style="flex:1;background:#F800FD;"></div>' +
                '<div style="flex:1;background:#9854C6;"></div>' +
            '</div>' +
            '<div style="display:flex;justify-content:space-between;font-size:10px;color:var(--slate);margin-top:2px;">' +
                '<span>5 dBZ</span><span>20</span><span>35</span><span>50</span><span>65</span>' +
            '</div>';
    }
}

/**
 * Remove the NEXRAD overlay and reset state.
 */
function removeGlobalNexradOverlay() {
    if (_gaNexradMapOverlay && detailMap) { detailMap.removeLayer(_gaNexradMapOverlay); _gaNexradMapOverlay = null; }
    if (_gaNexradExtremaMarkers && _gaNexradExtremaMarkers.length && detailMap) {
        for (var ei = 0; ei < _gaNexradExtremaMarkers.length; ei++) {
            try { detailMap.removeLayer(_gaNexradExtremaMarkers[ei]); } catch (err) {}
        }
        _gaNexradExtremaMarkers = [];
    }
    _gaNexradData = null;
    _gaNexradBounds = null;
    _gaNexradVisible = false;
    _gaNexradSiteLat = null;
    _gaNexradSiteLon = null;
    _gaNexradTilt = null;
    _gaNexradProduct = null;
    _gaNexradLastStormId = null;
    _gaNexradLastFrameLat = null;
    _gaNexradLastFrameLon = null;
    _gaNexradLastFrameTime = null;
    _gaNexradPrefetched = Object.create(null);
    if (_gaNexradScanTimer) { clearTimeout(_gaNexradScanTimer); _gaNexradScanTimer = null; }
    if (_gaNexradUpdateTimer) { clearTimeout(_gaNexradUpdateTimer); _gaNexradUpdateTimer = null; }
    var btn = document.getElementById('ga-nexrad-toggle-btn');
    if (btn) btn.classList.remove('active');
    var controls = document.getElementById('ga-nexrad-controls');
    if (controls) controls.style.display = 'none';
    var siteSelect = document.getElementById('ga-nexrad-site-select');
    if (siteSelect) siteSelect.innerHTML = '';
    var scanSelect = document.getElementById('ga-nexrad-scan-select');
    if (scanSelect) scanSelect.innerHTML = '';
}


// ═══════════════════════════════════════════════════════════════
// ── WIND FIELD OVERLAY (IBTrACS wind radii) ───────────────────
//    Best-track quadrant R34/R50/R64 wedges + RMW ring drawn on
//    the detail map, synced to the IR animation clock, plus a
//    precomputed lifetime swath union. Data: ibtracs_radii/
//    sidecar built by pipeline/refresh_ibtracs.py. Collaboration
//    with Dan Chavas (Purdue) — display & climatology follow his
//    extremewx IBTrACS viewer.
// ═══════════════════════════════════════════════════════════════

var _wfVisible = false;
var _wfLoaded = false;        // fetch settled (ok or failed) for current storm
var _wfStorm = null;          // {rows, s34, s64} for current storm
var _wfTimesMs = [];          // parsed row times (ms), parallel to rows
var _wfManifest = null;       // climo manifest (fetched once per session)
var _wfSeasonCache = {};      // year → season file JSON
var _wfLayer = null;          // L.geoJSON: wedges + RMW at current time
var _wfSwathLayer = null;     // L.geoJSON: lifetime swath
var _wfSwathOn = false;
var _wfRmwOn = true;
var _wfLastKey = '';          // last rendered time key (skip redundant setData)
var _wfSliderIdx = 0;         // manual slider position (no-IR mode)

var _WF_STYLES = {
    r34:   { color: '#38bdf8', weight: 2.6, opacity: 0.95, fillColor: '#38bdf8', fillOpacity: 0.10 },
    r50:   { color: '#fbbf24', weight: 2.4, opacity: 0.95, fillColor: '#fbbf24', fillOpacity: 0.10 },
    r64:   { color: '#f87171', weight: 2.6, opacity: 0.95, fillColor: '#f87171', fillOpacity: 0.14 },
    rmw:   { color: '#ffffff', weight: 1.8, opacity: 0.95, fillColor: '#ffffff', fillOpacity: 0 },
    s34:   { color: '#38bdf8', weight: 2.2, opacity: 0.75, fillColor: '#38bdf8', fillOpacity: 0.06 },
    s64:   { color: '#f87171', weight: 2.2, opacity: 0.75, fillColor: '#f87171', fillOpacity: 0.08 }
};

function _wfStyleFn(f) {
    return _WF_STYLES[f.properties && f.properties.kind] || {};
}

// Console debug handle (harmless in production; used by dev tooling)
window._wfDebug = function () {
    return { visible: _wfVisible, loaded: _wfLoaded, rows: _wfStorm && _wfStorm.rows.length,
             layer: _wfLayer, map: detailMap, lastKey: _wfLastKey };
};

/** Reset wind-field state on storm change. Called from renderStormDetail. */
function _wfReset(storm) {
    _wfVisible = false;
    _wfLoaded = false;
    _wfStorm = null;
    _wfTimesMs = [];
    _wfLastKey = '';
    _wfSwathOn = false;
    _wfRmwOn = true;
    _wfSliderIdx = 0;
    if (_wfLayer && detailMap) { try { detailMap.removeLayer(_wfLayer); } catch (e) {} }
    if (_wfSwathLayer && detailMap) { try { detailMap.removeLayer(_wfSwathLayer); } catch (e) {} }
    _wfLayer = null;
    _wfSwathLayer = null;
    var wrap = document.getElementById('ga-wf-toggle-wrap');
    if (wrap) wrap.style.display = storm && storm.radii ? '' : 'none';
    var btn = document.getElementById('ga-wf-toggle-btn');
    if (btn) btn.classList.remove('active');
    var controls = document.getElementById('ga-wf-controls');
    if (controls) controls.style.display = 'none';
    var status = document.getElementById('ga-wf-status');
    if (status) status.textContent = '';
    var swBtn = document.getElementById('ga-wf-swath-btn');
    if (swBtn) swBtn.classList.remove('active');
    var rmwBtn = document.getElementById('ga-wf-rmw-btn');
    if (rmwBtn) rmwBtn.classList.add('active');
    _wfSyncLegend();
}

/** Show the on-map legend only while the overlay is on; per-row
    visibility follows the RMW / Swath sub-toggles. */
function _wfSyncLegend() {
    var lg = document.getElementById('ga-wf-legend');
    if (!lg) return;
    lg.style.display = _wfVisible ? '' : 'none';
    var rowRmw = document.getElementById('ga-wf-legend-rmw');
    if (rowRmw) rowRmw.style.display = _wfRmwOn ? '' : 'none';
    var rowSw = document.getElementById('ga-wf-legend-swath');
    if (rowSw) rowSw.style.display = _wfSwathOn ? '' : 'none';
}

window.toggleWindField = function () {
    var btn = document.getElementById('ga-wf-toggle-btn');
    var controls = document.getElementById('ga-wf-controls');
    if (_wfVisible) {
        _wfVisible = false;
        if (btn) btn.classList.remove('active');
        if (controls) controls.style.display = 'none';
        if (_wfLayer && detailMap) { try { detailMap.removeLayer(_wfLayer); } catch (e) {} _wfLayer = null; }
        if (_wfSwathLayer && detailMap) { try { detailMap.removeLayer(_wfSwathLayer); } catch (e) {} _wfSwathLayer = null; }
        _wfLastKey = '';
        _wfSyncLegend();
        return;
    }
    _wfVisible = true;
    _ga('ga_toggle_wind_field', { sid: selectedStorm && selectedStorm.sid, storm_name: selectedStorm && selectedStorm.name });
    if (btn) btn.classList.add('active');
    if (controls) controls.style.display = '';
    _wfSyncLegend();
    if (_wfLoaded) { _wfShowInitial(); } else { _wfLoad(selectedStorm); }
};

window.toggleWindFieldSwath = function () {
    _wfSwathOn = !_wfSwathOn;
    var b = document.getElementById('ga-wf-swath-btn');
    if (b) b.classList.toggle('active', _wfSwathOn);
    _wfSyncLegend();
    _wfRenderSwath();
};

window.toggleWindFieldRmw = function () {
    _wfRmwOn = !_wfRmwOn;
    var b = document.getElementById('ga-wf-rmw-btn');
    if (b) b.classList.toggle('active', _wfRmwOn);
    _wfSyncLegend();
    _wfLastKey = '';
    _wfRerender();
};

window.seekWindField = function (val) {
    _wfSliderIdx = parseInt(val, 10) || 0;
    if (_wfStorm && _wfStorm.rows[_wfSliderIdx]) {
        _wfRender(_wfStorm.rows[_wfSliderIdx][0]);
    }
};

function _wfLoad(storm) {
    var status = document.getElementById('ga-wf-status');
    if (status) status.textContent = 'Loading...';
    var year = storm.year;
    var seasonReq = _wfSeasonCache[year]
        ? Promise.resolve(_wfSeasonCache[year])
        : fetch('ibtracs_radii/radii_' + year + '.json?' + DATA_VER)
            .then(function (r) { if (!r.ok) throw new Error('HTTP ' + r.status); return r.json(); })
            .then(function (j) { _wfSeasonCache[year] = j; return j; });
    var manReq = _wfManifest
        ? Promise.resolve(_wfManifest)
        : fetch('ibtracs_radii/manifest.json?' + DATA_VER)
            .then(function (r) { return r.ok ? r.json() : null; })
            .then(function (j) { _wfManifest = j; return j; })
            .catch(function () { return null; });  // climo is optional
    Promise.all([seasonReq, manReq]).then(function (res) {
        _wfLoaded = true;
        var season = res[0] || {};
        var entry = season[storm.sid];
        if (!entry || !entry.rows || !entry.rows.length) {
            if (status) status.textContent = 'No radii data';
            return;
        }
        _wfStorm = entry;
        _wfTimesMs = entry.rows.map(function (row) { return _parseUtcMs(row[0]); });
        if (status) status.textContent = '';
        var slider = document.getElementById('ga-wf-slider');
        if (slider) { slider.max = entry.rows.length - 1; slider.value = 0; }
        if (_wfVisible) _wfShowInitial();
    }).catch(function (err) {
        _wfLoaded = true;
        if (status) status.textContent = 'Unavailable';
        console.warn('wind-field load failed', err);
    });
}

/** First render after toggle-on: follow the IR clock if it's running,
    else jump to the peak-intensity fix and expose the manual slider. */
function _wfShowInitial() {
    if (!_wfStorm) return;
    _wfSyncSliderVisibility();
    // Restore the swath if its sub-toggle was left on across an off/on cycle
    if (_wfSwathOn && !_wfSwathLayer) _wfRenderSwath();
    var t = _wfCurrentIRTime();
    if (t) { _wfRender(t); return; }
    // Peak fix: row nearest the storm's max wind time
    var track = allTracks[selectedStorm.sid] || [];
    var peak = null;
    for (var i = 0; i < track.length; i++) {
        if (track[i].w != null && (!peak || track[i].w > peak.w)) peak = track[i];
    }
    var idx = 0;
    if (peak) {
        var pm = _parseUtcMs(peak.t), best = Infinity;
        for (var j = 0; j < _wfTimesMs.length; j++) {
            var d = Math.abs(_wfTimesMs[j] - pm);
            if (d < best) { best = d; idx = j; }
        }
    }
    _wfSliderIdx = idx;
    var slider = document.getElementById('ga-wf-slider');
    if (slider) slider.value = idx;
    _wfRender(_wfStorm.rows[idx][0]);
}

function _wfCurrentIRTime() {
    if (irOverlayVisible && irMeta && irMeta.frames && irMeta.frames[irFrameIdx]) {
        return irMeta.frames[irFrameIdx].datetime || null;
    }
    return null;
}

/** Show the manual slider only when the IR animation isn't driving the clock. */
function _wfSyncSliderVisibility() {
    var slider = document.getElementById('ga-wf-slider');
    if (slider) slider.style.display = _wfCurrentIRTime() ? 'none' : '';
}

/** Per-frame hook from updateIRMeta. */
function updateWindFieldForTime(dtStr) {
    if (!_wfVisible || !_wfStorm) return;
    _wfSyncSliderVisibility();
    if (dtStr) _wfRender(dtStr);
}

function _wfRerender() {
    if (!_wfVisible || !_wfStorm) return;
    var t = _wfCurrentIRTime();
    if (!t && _wfStorm.rows[_wfSliderIdx]) t = _wfStorm.rows[_wfSliderIdx][0];
    if (t) _wfRender(t);
}

/** Interpolate quadrant radii + scalars at an arbitrary time.
    Returns {r34, r50, r64, rmw, poci, roci, exact} or null when the
    time falls outside the radii record (±3 h grace). */
function _wfValuesAt(ms) {
    var n = _wfTimesMs.length;
    if (!n) return null;
    var GRACE = 3 * 3600000;
    if (ms < _wfTimesMs[0] - GRACE || ms > _wfTimesMs[n - 1] + GRACE) return null;
    var lo = -1, hi = -1;
    for (var i = 0; i < n; i++) {
        if (_wfTimesMs[i] <= ms) lo = i;
        if (_wfTimesMs[i] >= ms) { hi = i; break; }
    }
    if (lo < 0) lo = hi;
    if (hi < 0) hi = lo;
    var ra = _wfStorm.rows[lo], rb = _wfStorm.rows[hi];
    var ta = _wfTimesMs[lo], tb = _wfTimesMs[hi];
    // Radii gaps (e.g. post-landfall) shouldn't be bridged by interpolation
    if (tb - ta > 6.5 * 3600000) {
        var nearer = (ms - ta) < (tb - ms) ? lo : hi;
        if (Math.abs(_wfTimesMs[nearer] - ms) > GRACE) return null;
        ra = rb = _wfStorm.rows[nearer]; ta = tb = _wfTimesMs[nearer];
    }
    var f = (tb > ta) ? (ms - ta) / (tb - ta) : 0;
    function lerp(a, b) {
        if (a == null && b == null) return null;
        if (a == null) return b;
        if (b == null) return a;
        return a + f * (b - a);
    }
    function lerpQuad(qa, qb) {
        if (!qa && !qb) return null;
        var out = [], any = false;
        for (var k = 0; k < 4; k++) {
            var v = lerp(qa ? qa[k] : null, qb ? qb[k] : null);
            out.push(v);
            if (v != null && v > 0) any = true;
        }
        return any || out.some(function (v) { return v != null; }) ? out : null;
    }
    return {
        r34: lerpQuad(ra[1], rb[1]),
        r50: lerpQuad(ra[2], rb[2]),
        r64: lerpQuad(ra[3], rb[3]),
        rmw: lerp(ra[4], rb[4]),
        poci: lerp(ra[5], rb[5]),
        roci: lerp(ra[6], rb[6]),
        exact: f === 0 || f === 1
    };
}

/** Smoothly interpolated radius at a compass bearing — mirrors radiusAt()
    in Dan Chavas' extremewx viewer (and _radius_at in refresh_ibtracs.py):
    quadrant values are the radius at the quadrant CENTERS (NE=45°,
    SE=135°, SW=225°, NW=315°), blended linearly between adjacent centers.
    A 0/missing quadrant pulls the curve smoothly toward the center. */
function _wfRadiusAt(bearing, v) {
    var x = ((bearing - 45) % 360 + 360) % 360;
    var seg = Math.floor(x / 90), t = (x - seg * 90) / 90;
    var a = v[seg] || 0, b = v[(seg + 1) % 4] || 0;
    return a * (1 - t) + b * t;
}

/** Quadrant wind-radii footprint as a smooth closed ring (3° sampling).
    Returns [[lng,lat],...] or null when all quads are 0/missing. */
function _wfWedgeRing(lat, lon, quads) {
    if (!quads) return null;
    var v = [], any = false;
    for (var q = 0; q < 4; q++) {
        var r = (quads[q] != null && quads[q] > 0) ? quads[q] : 0;
        v.push(r);
        if (r > 0) any = true;
    }
    if (!any) return null;
    var coslat = Math.max(0.05, Math.cos(lat * Math.PI / 180));
    var ring = [];
    for (var b = 0; b < 360; b += 3) {
        var rDeg = _wfRadiusAt(b, v) / 60;
        var th = b * Math.PI / 180;
        ring.push([lon + rDeg * Math.sin(th) / coslat, lat + rDeg * Math.cos(th)]);
    }
    ring.push(ring[0]);
    return ring;
}

function _wfCircleRing(lat, lon, rNm) {
    var coslat = Math.max(0.05, Math.cos(lat * Math.PI / 180));
    var rDeg = rNm / 60, ring = [];
    for (var i = 0; i <= 48; i++) {
        var th = i / 48 * 2 * Math.PI;
        ring.push([lon + rDeg * Math.sin(th) / coslat, lat + rDeg * Math.cos(th)]);
    }
    return ring;
}

function _wfRender(dtStr) {
    if (!detailMap || !_wfStorm) return;
    var key = dtStr + '|' + (_wfRmwOn ? 1 : 0);
    if (key === _wfLastKey) return;
    _wfLastKey = key;

    var ms = _parseUtcMs(dtStr);
    var vals = isNaN(ms) ? null : _wfValuesAt(ms);
    var track = allTracks[selectedStorm.sid] || [];
    var pos = findTrackPointAtTime(track, dtStr);

    var features = [];
    if (vals && pos) {
        // Largest first so smaller thresholds stay hoverable/visible on top
        [['r34', vals.r34], ['r50', vals.r50], ['r64', vals.r64]].forEach(function (kv) {
            var ring = _wfWedgeRing(pos.la, pos.lo, kv[1]);
            if (ring) features.push({ type: 'Feature', properties: { kind: kv[0] },
                geometry: { type: 'Polygon', coordinates: [ring] } });
        });
        if (_wfRmwOn && vals.rmw) {
            features.push({ type: 'Feature', properties: { kind: 'rmw' },
                geometry: { type: 'Polygon', coordinates: [_wfCircleRing(pos.la, pos.lo, vals.rmw)] } });
        }
    }
    var fc = { type: 'FeatureCollection', features: features };
    if (!_wfLayer) {
        _wfLayer = L.geoJSON(fc, { style: _wfStyleFn, pane: 'windfield' }).addTo(detailMap);
    } else {
        _wfLayer.setData(fc);
    }
    _wfUpdateReadout(dtStr, vals);
}

function _wfRenderSwath() {
    if (!detailMap || !_wfStorm) return;
    if (!_wfSwathOn) {
        if (_wfSwathLayer) { try { detailMap.removeLayer(_wfSwathLayer); } catch (e) {} _wfSwathLayer = null; }
        return;
    }
    var features = [];
    [['s34', _wfStorm.s34], ['s64', _wfStorm.s64]].forEach(function (kv) {
        if (kv[1]) features.push({ type: 'Feature', properties: { kind: kv[0] },
            geometry: { type: 'MultiPolygon', coordinates: kv[1] } });
    });
    var fc = { type: 'FeatureCollection', features: features };
    if (!_wfSwathLayer) {
        _wfSwathLayer = L.geoJSON(fc, { style: _wfStyleFn, pane: 'windfield' }).addTo(detailMap);
    } else {
        _wfSwathLayer.setData(fc);
    }
}

/** Percentile of `val` within the manifest's per-basin histogram. */
function _wfPctile(basin, key, val) {
    if (!_wfManifest || !_wfManifest.climo) return null;
    var b = _wfManifest.climo[basin];
    var h = b && b[key];
    if (!h || !h.n) return null;
    var below = 0;
    for (var i = 0; i < h.counts.length; i++) {
        var upper = h.lo + (i + 1) * h.step;
        if (upper <= val) { below += h.counts[i]; }
        else {
            var lower = h.lo + i * h.step;
            var frac = Math.max(0, Math.min(1, (val - lower) / h.step));
            below += h.counts[i] * frac;
            break;
        }
    }
    return Math.round(100 * below / h.n);
}

function _wfOrdinal(p) {
    var s = ['th', 'st', 'nd', 'rd'], v = p % 100;
    return p + (s[(v - 20) % 10] || s[v] || s[0]);
}

function _wfQuadStr(q) {
    if (!q) return '–';
    return q.map(function (v) { return v == null ? '–' : Math.round(v); }).join('/');
}

function _wfNzMean(q) {
    if (!q) return null;
    var vals = q.filter(function (v) { return v != null && v > 0; });
    if (!vals.length) return null;
    return vals.reduce(function (a, b) { return a + b; }, 0) / vals.length;
}

function _wfUpdateReadout(dtStr, vals) {
    var el = document.getElementById('ga-wf-readout');
    var timeEl = document.getElementById('ga-wf-time');
    if (timeEl) timeEl.textContent = _gaTime(dtStr);
    if (!el) return;
    if (!vals) {
        el.innerHTML = '<span style="color:var(--slate);">No wind-radii analysis at this time' +
            (_wfCurrentIRTime() ? ' — radii are 6-hourly and end at landfall/dissipation' : '') + '.</span>';
        return;
    }
    var basin = selectedStorm ? selectedStorm.basin : null;
    var parts = [];
    function add(label, color, quads) {
        if (!quads) return;
        var mean = _wfNzMean(quads);
        var pct = (mean != null && basin) ? _wfPctile(basin, label === 'R34' ? 'r34' : (label === 'R64' ? 'r64' : null), mean) : null;
        parts.push('<span style="color:' + color + ';font-weight:600;">' + label + '</span> ' +
            _wfQuadStr(quads) + ' nm' +
            (mean != null ? ' <span style="color:var(--slate);">(mean ' + Math.round(mean) +
                (pct != null ? ' &middot; ' + _wfOrdinal(pct) + ' pctile' : '') + ')</span>' : ''));
    }
    add('R34', '#0284c7', vals.r34);
    if (vals.r50) parts.push('<span style="color:#b45309;font-weight:600;">R50</span> ' + _wfQuadStr(vals.r50) + ' nm');
    add('R64', '#dc2626', vals.r64);
    if (vals.rmw != null) {
        var rmwPct = basin ? _wfPctile(basin, 'rmw', vals.rmw) : null;
        parts.push('<span style="font-weight:600;">RMW</span> ' + Math.round(vals.rmw) + ' nm' +
            (rmwPct != null ? ' <span style="color:var(--slate);">(' + _wfOrdinal(rmwPct) + ')</span>' : ''));
    }
    if (vals.poci != null) parts.push('<span style="font-weight:600;">POCI</span> ' + Math.round(vals.poci) + ' mb');
    if (vals.roci != null) parts.push('<span style="font-weight:600;">ROCI</span> ' + Math.round(vals.roci) + ' nm');
    el.innerHTML = parts.join(' &nbsp;&middot;&nbsp; ') +
        (vals.exact ? '' : ' <span style="color:var(--slate);font-size:9px;">(interpolated)</span>');
    if (basin && _wfManifest && _wfManifest.climo && _wfManifest.climo[basin]) {
        el.innerHTML += ' <span style="color:var(--slate);font-size:9px;">&middot; pctile vs ' + basin + ' climo 2004+</span>';
    }
}

// ═══════════════════════════════════════════════════════════════
// ── MODEL FORECAST OVERLAY (ATCF A-DECK) ──────────────────────
// ═══════════════════════════════════════════════════════════════

var _modelData = null;           // Full a-deck response from API
var _modelVisible = false;       // Overlay is active
var _modelAutoSync = true;       // Auto-switch cycle based on IR frame time
var _modelShowIntensity = true;   // Show intensity forecasts on chart (on by default)
var _modelActiveCycle = null;    // Currently displayed init time (YYYYMMDDHH)
var _modelTrackLayers = [];      // Leaflet polylines on map
var _modelMarkerLayers = [];     // Leaflet circle markers for forecast points
var _modelLegendModels = [];     // Models visible in current cycle
var _modelLastAtcf = null;       // Last ATCF ID loaded
var _modelTypeFilters = { official: true, dynamical: true, ai: true, consensus: true, statistical: false };
var _modelShowInterp = false;    // false = show all models (default), true = interpolated/late-cycle only
var _modelIntensityTraces = [];  // Plotly trace indices for intensity chart

// Color map for models (sent from API, but also define fallbacks)
var MODEL_COLORS = {
    'OFCL': '#ff4757', 'JTWC': '#ffa502',
    'AVNO': '#ff6b6b', 'AVNI': '#ff6b6b', 'GFSO': '#ff6b6b',
    'EMX':  '#4ecdc4', 'EMXI': '#4ecdc4', 'EEMN': '#45b7aa',
    'CMC':  '#ffe66d', 'CMCI': '#ffe66d',
    'UKM':  '#a29bfe', 'UKMI': '#a29bfe',
    'NVGM': '#6c5ce7', 'NGMI': '#6c5ce7',
    'HWRF': '#00b894', 'HWFI': '#00b894',
    'HMON': '#e17055', 'HMNI': '#e17055',
    'HAFS': '#00cec9', 'HAFA': '#00cec9', 'HAFB': '#81ecec',
    'HFSA': '#00cec9', 'HFAI': '#00cec9', 'HFSB': '#81ecec', 'HFBI': '#81ecec',
    'CTCX': '#fab1a0', 'COTC': '#fab1a0', 'COTI': '#fab1a0',
    'GFDN': '#e17055', 'GFNI': '#e17055',
    'AVNX': '#ff6b6b', 'NGX': '#6c5ce7',
    'AEMN': '#ff8a80', 'NEMN': '#b388ff', 'CEMN': '#fff176',
    'CHIP': '#ce93d8',
    'GENI': '#00ff87', 'GEN2': '#00ff87',
    'GRPH': '#00e676', 'GRPI': '#00e676', 'GRP2': '#00e676',
    'APTS': '#76ff03', 'PTSI': '#76ff03',
    'AIFS': '#69f0ae', 'AIFI': '#69f0ae',
    'SHIP': '#ffeaa7', 'DSHP': '#fdcb6e', 'LGEM': '#e2b04a',
    'TVCN': '#ffffff', 'TVCA': '#ffffff', 'TVCE': '#f0f0f0', 'TVCX': '#e0e0e0',
    'IVCN': '#dfe6e9', 'ICON': '#c8d6e5', 'FSSE': '#74b9ff',
    'GUNA': '#b2bec3', 'CGUN': '#636e72'
};

/**
 * Load model forecast data when a storm is selected.
 * Called from renderStormDetail() alongside loadGlobalMWOverpasses().
 */
function loadModelForecasts(storm) {
    var toggleWrap = document.getElementById('ga-models-toggle-wrap');
    var statusEl = document.getElementById('ga-models-status');

    var atcfId = storm.atcf_id;
    if (!atcfId) {
        if (toggleWrap) toggleWrap.style.display = 'none';
        return;
    }
    if (toggleWrap) toggleWrap.style.display = '';

    // Skip if already loaded for this storm
    if (atcfId === _modelLastAtcf && _modelData) return;
    _modelLastAtcf = atcfId;
    _modelData = null;

    if (statusEl) statusEl.textContent = 'Loading...';

    fetch(API_BASE + '/global/adeck?atcf_id=' + encodeURIComponent(atcfId))
        .then(function (r) { if (!r.ok) throw new Error(r.status); return r.json(); })
        .then(function (json) {
            if (_modelLastAtcf !== atcfId) return;   // storm changed while in flight
            _modelData = json;

            // Populate cycle dropdown
            var sel = document.getElementById('model-cycle-select');
            if (sel) {
                sel.innerHTML = '';
                var inits = json.init_times || [];
                for (var i = 0; i < inits.length; i++) {
                    var dt = inits[i];
                    var opt = document.createElement('option');
                    opt.value = dt;
                    // YYYYMMDDHH → "5 Sep 2017 12Z"
                    opt.textContent = TCTime.cycle(dt, { year: true });
                    sel.appendChild(opt);
                }
            }

            if (statusEl) statusEl.textContent = json.n_cycles + ' cycles, ' + json.models.length + ' models';

            // Check if this storm has any interpolated models.
            // Pre-~2000 storms only have non-interpolated tech IDs (AVNO, EMX, etc.)
            // so the "Late Cycle" filter would hide everything. Auto-detect and adjust.
            var hasInterp = false;
            var cycles = json.cycles || {};
            var cKeys = Object.keys(cycles);
            for (var ci = 0; ci < cKeys.length && !hasInterp; ci++) {
                var cyc = cycles[cKeys[ci]];
                var tKeys = Object.keys(cyc);
                for (var tj = 0; tj < tKeys.length; tj++) {
                    if (cyc[tKeys[tj]].interp === true) { hasInterp = true; break; }
                }
            }

            var interpBtn = document.getElementById('model-interp-btn');
            // Default: show all models. Button lets user filter to late-cycle only.
            _modelShowInterp = false;
            if (!hasInterp) {
                // No interpolated models (legacy storm) — disable the button
                if (interpBtn) {
                    interpBtn.textContent = 'Late Cycle';
                    interpBtn.title = 'No interpolated models available for this storm era.';
                    interpBtn.style.color = '';
                    interpBtn.style.borderColor = '';
                    interpBtn.style.background = '';
                    interpBtn.disabled = true;
                    interpBtn.style.opacity = '0.4';
                }
            } else {
                // Has interpolated models — enable the late-cycle filter button
                if (interpBtn) {
                    interpBtn.textContent = 'Late Cycle';
                    interpBtn.title = 'Click to show only interpolated (late cycle) models — NHC verification standard.';
                    interpBtn.style.color = '';
                    interpBtn.style.borderColor = '';
                    interpBtn.style.background = '';
                    interpBtn.disabled = false;
                    interpBtn.style.opacity = '';
                }
            }

            // If overlay is active, render current cycle
            if (_modelVisible) {
                _syncModelCycleToIR();
            }
            // Scorecard opened before the a-deck arrived (lazy path)
            if (_scorecardVisible && !_scorecardData && selectedStorm) {
                _scorecardData = computeScorecard(_modelData, allTracks[selectedStorm.sid], selectedStorm);
                renderScorecardTable();
            }
        })
        .catch(function (e) {
            if (statusEl) statusEl.textContent = 'Unavailable';
            console.warn('A-deck load failed', e);
        });
}

/**
 * Toggle the model forecast overlay on/off.
 */
window.toggleModelOverlay = function () {
    var btn = document.getElementById('ga-models-toggle-btn');
    var controls = document.getElementById('ga-model-controls');
    var chartControls = document.getElementById('model-chart-controls');

    if (_modelVisible) {
        _modelVisible = false;
        if (btn) btn.classList.remove('active');
        if (controls) controls.style.display = 'none';
        if (chartControls) chartControls.style.display = 'none';
        _clearModelLayers();
        _clearModelIntensityTraces();
        return;
    }

    _modelVisible = true;
    if (btn) btn.classList.add('active');
    if (controls) controls.style.display = '';
    if (chartControls) chartControls.style.display = '';

    // Update intensity buttons to reflect current state
    var intBtnStyle = _modelShowIntensity ? 'rgba(116,185,255,0.2)' : '';
    var intBtn = document.getElementById('model-intensity-btn');
    var intBtn2 = document.getElementById('model-intensity-btn2');
    if (intBtn) intBtn.style.background = intBtnStyle;
    if (intBtn2) intBtn2.style.background = intBtnStyle;

    if (_modelData) {
        _syncModelCycleToIR();
    } else if (selectedStorm && selectedStorm.atcf_id) {
        loadModelForecasts(selectedStorm);   // lazy a-deck load
    }
};

/**
 * Toggle auto-sync of model cycle to IR frame time.
 */
window.toggleModelAutoSync = function () {
    _modelAutoSync = document.getElementById('model-auto-sync').checked;
    if (_modelAutoSync && _modelVisible) {
        _syncModelCycleToIR();
    }
};

/**
 * Immediately sync the model forecast cycle to the current IR frame time.
 * Also enables auto-sync and, if IR isn't active yet, turns it on.
 */
window.syncModelsToIRNow = function () {
    // If IR overlay isn't active but data is loaded, activate it first
    if (irMeta && !irOverlayVisible) {
        if (typeof toggleIROverlay === 'function') toggleIROverlay();
    }

    // Enable auto-sync
    _modelAutoSync = true;
    var syncCheck = document.getElementById('model-auto-sync');
    if (syncCheck) syncCheck.checked = true;

    // Force immediate sync
    if (_modelVisible && _modelData) {
        _modelActiveCycle = null; // Reset so it forces a re-render
        _syncModelCycleToIR();
    }

    // Flash the button to give visual feedback
    var btn = document.getElementById('model-sync-ir-btn');
    if (btn) {
        btn.style.background = 'rgba(251,191,36,0.3)';
        setTimeout(function () { btn.style.background = ''; }, 400);
    }
};

/**
 * Toggle a model type filter (official, dynamical, ai, consensus, statistical).
 */
window.toggleModelTypeFilter = function (mtype) {
    _modelTypeFilters[mtype] = !_modelTypeFilters[mtype];

    // Inline style definitions for specially-colored filter buttons
    var _filterBtnStyles = {
        official: { color: '#ff4757', border: 'rgba(255,71,87,0.4)', bg: 'rgba(255,71,87,0.15)' },
        ai:       { color: '#00ff87', border: 'rgba(0,255,135,0.4)', bg: 'rgba(0,255,135,0.15)' }
    };

    // Update button active state — handle inline-styled buttons properly
    document.querySelectorAll('.model-filter-btn').forEach(function (btn) {
        var t = btn.getAttribute('data-mtype');
        var isActive = _modelTypeFilters[t];
        btn.classList.toggle('active', isActive);

        // For buttons with custom color styling, toggle inline styles on/off
        var styles = _filterBtnStyles[t];
        if (styles) {
            if (isActive) {
                btn.style.color = styles.color;
                btn.style.borderColor = styles.border;
                btn.style.background = styles.bg;
            } else {
                btn.style.color = '';
                btn.style.borderColor = '';
                btn.style.background = '';
            }
        }
    });

    // Re-render map tracks AND intensity traces
    if (_modelVisible && _modelActiveCycle) {
        _renderModelCycle(_modelActiveCycle);
        if (_modelShowIntensity) {
            _renderModelIntensityTraces(_modelActiveCycle);
        }
    }
};

/**
 * Toggle interpolated-only vs all models.
 * When "Late Cycle" (interpolated) is active, only models corrected to the
 * observed storm position are shown — matching NHC's verification standard.
 * When toggled off, all models including raw/early-cycle output are shown.
 */
window.toggleModelInterp = function () {
    _modelShowInterp = !_modelShowInterp;

    // Update button visual state
    var btn = document.getElementById('model-interp-btn');
    if (btn) {
        if (_modelShowInterp) {
            // Filter is ON — only late-cycle/interpolated models shown
            btn.textContent = 'Late Cycle';
            btn.title = 'Filtering to late-cycle (interpolated) models only. Click to show all.';
            btn.style.color = '#fbbf24';
            btn.style.borderColor = 'rgba(251,191,36,0.4)';
            btn.style.background = 'rgba(251,191,36,0.15)';
        } else {
            // Filter is OFF — all models shown (default)
            btn.textContent = 'Late Cycle';
            btn.title = 'Click to show only late-cycle (interpolated) models — NHC verification standard.';
            btn.style.color = '';
            btn.style.borderColor = '';
            btn.style.background = '';
        }
    }

    // Re-render
    if (_modelVisible && _modelActiveCycle) {
        _renderModelCycle(_modelActiveCycle);
        if (_modelShowIntensity) {
            _renderModelIntensityTraces(_modelActiveCycle);
        }
    }
};

/**
 * Toggle intensity forecast traces on the intensity chart.
 */
window.toggleModelIntensity = function () {
    _modelShowIntensity = !_modelShowIntensity;
    var style = _modelShowIntensity ? 'rgba(116,185,255,0.2)' : '';
    var btn = document.getElementById('model-intensity-btn');
    var btn2 = document.getElementById('model-intensity-btn2');
    if (btn) btn.style.background = style;
    if (btn2) btn2.style.background = style;

    if (_modelShowIntensity && _modelActiveCycle) {
        _renderModelIntensityTraces(_modelActiveCycle);
    } else {
        _clearModelIntensityTraces();
    }
};

/**
 * Manually select a forecast cycle from the dropdown.
 */
window.selectModelCycle = function (initTime) {
    _modelAutoSync = false;
    document.getElementById('model-auto-sync').checked = false;
    _renderModelCycle(initTime);
    if (_modelShowIntensity) {
        _renderModelIntensityTraces(initTime);
    }
};

/**
 * Find the most recent init cycle at or before the current IR frame time.
 */
function _syncModelCycleToIR() {
    if (!_modelData || !_modelData.init_times || !_modelData.init_times.length) return;

    // Get current IR datetime
    var irDtStr = null;
    if (irMeta && irMeta.frames && irMeta.frames[irFrameIdx]) {
        irDtStr = irMeta.frames[irFrameIdx].datetime;
    }

    var inits = _modelData.init_times;
    var bestInit = inits[0]; // default to first

    if (irDtStr) {
        // Convert IR datetime to YYYYMMDDHH format for comparison
        // IR datetimes are like "2017-09-05T12:00:00" or "12 UTC 5 Sep 2017"
        var irDate = new Date(_parseUtcMs(irDtStr));
        if (!isNaN(irDate.getTime())) {
            var irYMDH = irDate.getUTCFullYear().toString() +
                ('0' + (irDate.getUTCMonth() + 1)).slice(-2) +
                ('0' + irDate.getUTCDate()).slice(-2) +
                ('0' + irDate.getUTCHours()).slice(-2);

            // Find most recent init time <= current IR time
            for (var i = inits.length - 1; i >= 0; i--) {
                if (inits[i] <= irYMDH) {
                    bestInit = inits[i];
                    break;
                }
            }
        }
    }

    // Skip re-render if cycle hasn't changed
    if (bestInit === _modelActiveCycle) return;

    // Update dropdown
    var sel = document.getElementById('model-cycle-select');
    if (sel) sel.value = bestInit;

    _renderModelCycle(bestInit);
    if (_modelShowIntensity) {
        _renderModelIntensityTraces(bestInit);
    }
}

/**
 * Render forecast tracks for a given init cycle on the detail map.
 */
function _renderModelCycle(initTime) {
    _modelActiveCycle = initTime;
    _clearModelLayers();

    if (!_modelData || !_modelData.cycles || !_modelData.cycles[initTime]) return;
    if (!detailMap) return;

    var cycle = _modelData.cycles[initTime];
    var legendHtml = '';
    var _legendSeen = {};
    _modelLegendModels = [];

    // Convert initTime to Date for forecast hour → datetime conversion
    var initDate = new Date(_adeckInitMs(initTime));

    var techKeys = Object.keys(cycle).sort();

    for (var ti = 0; ti < techKeys.length; ti++) {
        var tech = techKeys[ti];
        var forecast = cycle[tech];

        // Apply type filters
        if (!_modelTypeFilters[forecast.type]) continue;
        // Apply interpolation filter (skip non-interpolated when _modelShowInterp is true)
        if (_modelShowInterp && forecast.interp === false) continue;

        var points = forecast.points;
        if (!points || points.length < 2) continue;

        var color = forecast.color || MODEL_COLORS[tech] || '#888';
        var isOfficial = forecast.type === 'official';
        var isConsensus = forecast.type === 'consensus';
        var weight = isOfficial ? 3.5 : (isConsensus ? 2.5 : 1.5);
        var opacity = isOfficial ? 1.0 : (isConsensus ? 0.9 : 0.6);
        var dashArray = (isOfficial || isConsensus) ? null : '4,3';

        // Build polyline from forecast points
        var latlngs = [];
        for (var pi = 0; pi < points.length; pi++) {
            if (_adeckHasPos(points[pi])) latlngs.push([points[pi].lat, points[pi].lon]);
        }
        if (latlngs.length < 2) continue;

        var line = L.polyline(latlngs, {
            color: color,
            weight: weight,
            opacity: opacity,
            dashArray: dashArray,
            interactive: false,
            className: 'model-forecast-track'
        }).addTo(detailMap);
        _modelTrackLayers.push(line);

        // Add markers at tau-0 (init) and every 24h
        for (var mi = 0; mi < points.length; mi++) {
            var pt = points[mi];
            if (!_adeckHasPos(pt)) continue;
            // A synthetic origin (legacy a-deck, CARQ analysis prepended by
            // the API) anchors the line only — the model had no tau-0 point.
            var isTau0 = (pt.tau === 0 && !pt.synthetic);
            var is24h = (pt.tau > 0 && pt.tau % 24 === 0);

            if (isTau0 || is24h) {
                var mRadius = isOfficial ? (isTau0 ? 5 : 4) : (isTau0 ? 3.5 : 2.5);
                var mWeight = isOfficial ? 2 : (isTau0 ? 1.5 : 1);
                var marker = L.circleMarker([pt.lat, pt.lon], {
                    radius: mRadius,
                    color: isTau0 ? '#fff' : color,
                    fillColor: color,
                    fillOpacity: isTau0 ? 1.0 : 0.7,
                    weight: mWeight,
                    opacity: 0.8,
                    interactive: true
                }).addTo(detailMap);

                // Tooltip with tau info
                var tauLabel = isTau0 ? forecast.name + ' init' : forecast.name + ' +' + pt.tau + 'h';
                if (pt.wind) tauLabel += ' · ' + pt.wind + ' kt';
                marker.bindTooltip(tauLabel, { direction: 'top', offset: [0, -6] });

                _modelMarkerLayers.push(marker);
            }
        }

        // Build legend entry — deduplicate by display name + color
        var legendKey = forecast.name + '|' + color;
        _modelLegendModels.push(tech);
        if (!_legendSeen[legendKey]) {
            _legendSeen[legendKey] = true;
            legendHtml += '<span class="model-legend-item" style="color:' + color + ';">' +
                '<span class="model-legend-swatch" style="background:' + color + ';"></span>' +
                forecast.name + '</span>';
        }
    }

    // Update legend
    var legendEl = document.getElementById('model-legend');
    if (legendEl) legendEl.innerHTML = legendHtml;
}

/**
 * Render model intensity forecast traces on the Plotly intensity chart.
 */
function _renderModelIntensityTraces(initTime) {
    _clearModelIntensityTraces();

    if (!_modelData || !_modelData.cycles || !_modelData.cycles[initTime]) return;

    var chartEl = document.getElementById('timeline-chart');
    if (!chartEl || !chartEl.data) return;

    var cycle = _modelData.cycles[initTime];
    var initDate = new Date(_adeckInitMs(initTime));

    var newTraces = [];
    var techKeys = Object.keys(cycle).sort();

    for (var ti = 0; ti < techKeys.length; ti++) {
        var tech = techKeys[ti];
        var forecast = cycle[tech];
        if (!_modelTypeFilters[forecast.type]) continue;
        if (_modelShowInterp && forecast.interp === false) continue;

        var points = forecast.points;
        if (!points || points.length < 2) continue;

        // Only add intensity traces for models that have wind data
        var times = [];
        var winds = [];
        var hasWind = false;
        for (var pi = 0; pi < points.length; pi++) {
            if (points[pi].wind != null) {
                var fDate = new Date(initDate.getTime() + points[pi].tau * 3600000);
                times.push(fDate.toISOString());
                winds.push(points[pi].wind);
                hasWind = true;
            }
        }

        if (!hasWind || winds.length < 2) continue;

        var color = forecast.color || MODEL_COLORS[tech] || '#888';
        var isOfficial = forecast.type === 'official';
        var isConsensus = forecast.type === 'consensus';
        newTraces.push({
            x: times,
            y: winds,
            type: 'scatter',
            mode: isOfficial ? 'lines+markers' : 'lines',
            name: forecast.name,
            line: {
                color: color,
                width: isOfficial ? 3 : (isConsensus ? 2.5 : 1.5),
                dash: 'solid'
            },
            marker: isOfficial ? { size: 5, symbol: 'diamond', color: color } : undefined,
            opacity: isOfficial ? 1.0 : (isConsensus ? 0.85 : 0.65),
            showlegend: false,
            hovertemplate: forecast.name + ': %{y} kt<extra></extra>'
        });
    }

    if (newTraces.length > 0 && typeof Plotly !== 'undefined') {
        Plotly.addTraces(chartEl, newTraces);
        _modelIntensityTraces = [];
        var baseCount = chartEl.data.length - newTraces.length;
        for (var i = 0; i < newTraces.length; i++) {
            _modelIntensityTraces.push(baseCount + i);
        }
    }
}

/**
 * Remove all model forecast layers from the map.
 */
function _clearModelLayers() {
    for (var i = 0; i < _modelTrackLayers.length; i++) {
        if (detailMap) try { detailMap.removeLayer(_modelTrackLayers[i]); } catch (e) {}
    }
    _modelTrackLayers = [];
    for (var j = 0; j < _modelMarkerLayers.length; j++) {
        if (detailMap) try { detailMap.removeLayer(_modelMarkerLayers[j]); } catch (e) {}
    }
    _modelMarkerLayers = [];
}

/**
 * Remove model intensity traces from the Plotly chart.
 */
function _clearModelIntensityTraces() {
    if (_modelIntensityTraces.length === 0) return;
    var chartEl = document.getElementById('timeline-chart');
    if (!chartEl || typeof Plotly === 'undefined') return;

    try {
        // Delete traces in reverse order to preserve indices
        var sorted = _modelIntensityTraces.slice().sort(function (a, b) { return b - a; });
        Plotly.deleteTraces(chartEl, sorted);
    } catch (e) {
        console.warn('Failed to remove model intensity traces', e);
    }
    _modelIntensityTraces = [];
}

/**
 * Remove all model overlay state (called when switching storms).
 */
function removeModelOverlay() {
    _clearModelLayers();
    _clearModelIntensityTraces();
    _modelData = null;
    _modelActiveCycle = null;
    _modelLastAtcf = null;
    _modelVisible = false;
    var btn = document.getElementById('ga-models-toggle-btn');
    if (btn) btn.classList.remove('active');
    var controls = document.getElementById('ga-model-controls');
    if (controls) controls.style.display = 'none';
    var chartControls = document.getElementById('model-chart-controls');
    if (chartControls) chartControls.style.display = 'none';
    var toggleWrap = document.getElementById('ga-models-toggle-wrap');
    if (toggleWrap) toggleWrap.style.display = 'none';
}


// ═══════════════════════════════════════════════════════════════
// ── ANIMATED GIF EXPORT (with settings panel) ─────────────────
// ═══════════════════════════════════════════════════════════════

var _gifExporter = null;
var _gifCancelled = false;

/**
 * Open the GIF settings panel (called by the GIF button).
 */
window.openGifSettings = function () {
    if (!irMeta || !selectedStorm) {
        showToast('Load IR imagery first');
        return;
    }

    var totalFrames = irMeta.n_frames;
    var cachedCount = 0;
    for (var i = 0; i < totalFrames; i++) {
        if (irFrames[i]) cachedCount++;
    }
    if (cachedCount < 3) {
        showToast('Play the IR loop first to cache frames (' + cachedCount + '/' + totalFrames + ' loaded)');
        return;
    }

    // Set up range sliders
    var startSlider = document.getElementById('gif-range-start');
    var endSlider = document.getElementById('gif-range-end');
    if (startSlider) { startSlider.max = totalFrames - 1; startSlider.value = 0; }
    if (endSlider) { endSlider.max = totalFrames - 1; endSlider.value = totalFrames - 1; }

    updateGifRangeUI();
    _updateGifEstimate();

    // Pre-load the full 10m coastline tier for export quality (the shared
    // cache may only hold the simplified tier at this point).
    _loadCoastlineHi(null);

    // Enable/disable model checkbox based on whether model data is loaded
    var modelCb = document.getElementById('gif-show-models');
    if (modelCb) {
        if (_modelData && _modelData.cycles) {
            modelCb.disabled = false;
            modelCb.parentElement.style.opacity = '';
        } else {
            modelCb.disabled = true;
            modelCb.checked = false;
            modelCb.parentElement.style.opacity = '0.4';
        }
    }

    var overlay = document.getElementById('gif-settings-overlay');
    if (overlay) overlay.style.display = 'flex';
};

window.closeGifSettings = function () {
    var overlay = document.getElementById('gif-settings-overlay');
    if (overlay) overlay.style.display = 'none';
};

/**
 * Show/hide the custom range sliders based on mode selection.
 */
window.updateGifRangeUI = function () {
    var mode = document.getElementById('gif-range-mode').value;
    var customRow = document.getElementById('gif-custom-range');
    if (customRow) customRow.style.display = (mode === 'custom') ? 'flex' : 'none';
    updateGifRangeLabels();
    _updateGifEstimate();
};

window.updateGifRangeLabels = function () {
    var startSlider = document.getElementById('gif-range-start');
    var endSlider = document.getElementById('gif-range-end');
    var startLbl = document.getElementById('gif-range-start-lbl');
    var endLbl = document.getElementById('gif-range-end-lbl');
    if (startSlider && endSlider) {
        // Ensure start <= end
        if (parseInt(startSlider.value) > parseInt(endSlider.value)) {
            startSlider.value = endSlider.value;
        }
    }
    if (startLbl && startSlider) startLbl.textContent = parseInt(startSlider.value) + 1;
    if (endLbl && endSlider) endLbl.textContent = parseInt(endSlider.value) + 1;
    _updateGifEstimate();
};

/**
 * Compute the frame range based on current settings.
 * Returns { startIdx, endIdx } (inclusive).
 */
function _getGifFrameRange() {
    var mode = document.getElementById('gif-range-mode').value;
    var totalFrames = irMeta ? irMeta.n_frames : 0;

    if (mode === 'custom') {
        var s = parseInt(document.getElementById('gif-range-start').value) || 0;
        var e = parseInt(document.getElementById('gif-range-end').value) || (totalFrames - 1);
        return { startIdx: Math.max(0, s), endIdx: Math.min(totalFrames - 1, e) };
    }

    if (mode === 'full') {
        return { startIdx: 0, endIdx: totalFrames - 1 };
    }

    // Peak ± Nh modes
    var hours = 24;
    if (mode === 'peak12') hours = 12;
    else if (mode === 'peak24') hours = 24;
    else if (mode === 'peak48') hours = 48;

    // Find peak frame
    var track = selectedStorm ? (allTracks[selectedStorm.sid] || []) : [];
    var peakTime = null;
    var peakWind = -1;
    for (var t = 0; t < track.length; t++) {
        if (track[t].w != null && track[t].w > peakWind) {
            peakWind = track[t].w;
            peakTime = track[t].t;
        }
    }

    if (!peakTime || !irMeta.frames) {
        return { startIdx: 0, endIdx: totalFrames - 1 };
    }

    var peakMs = _parseUtcMs(peakTime);
    var windowMs = hours * 3600000;
    var startIdx = 0, endIdx = totalFrames - 1;

    for (var i = 0; i < totalFrames; i++) {
        if (!irMeta.frames[i] || !irMeta.frames[i].datetime) continue;
        var fMs = _parseUtcMs(irMeta.frames[i].datetime);
        if (fMs >= peakMs - windowMs) { startIdx = i; break; }
    }
    for (var j = totalFrames - 1; j >= 0; j--) {
        if (!irMeta.frames[j] || !irMeta.frames[j].datetime) continue;
        var fMs2 = _parseUtcMs(irMeta.frames[j].datetime);
        if (fMs2 <= peakMs + windowMs) { endIdx = j; break; }
    }

    return { startIdx: startIdx, endIdx: endIdx };
}

function _updateGifEstimate() {
    var el = document.getElementById('gif-frame-estimate');
    if (!el || !irMeta) return;

    var range = _getGifFrameRange();
    var skip = parseInt(document.getElementById('gif-frame-skip').value) || 1;

    // Count cached frames in range after skipping
    var count = 0;
    for (var i = range.startIdx; i <= range.endIdx; i += skip) {
        if (irFrames[i]) count++;
    }

    var speed = parseInt(document.getElementById('gif-speed-setting').value) || 200;
    var duration = (count * speed / 1000).toFixed(1);

    el.textContent = count + ' frames · ~' + duration + 's duration';
}

// Wire up estimate updates on skip/speed change
document.addEventListener('change', function (e) {
    if (e.target.id === 'gif-frame-skip' || e.target.id === 'gif-speed-setting' ||
        e.target.id === 'gif-show-intensity' || e.target.id === 'gif-range-mode') {
        _updateGifEstimate();
    }
});

/**
 * Fetch gif.js worker as a blob URL to avoid CORS issues.
 */
function _createGifEncoder(cb) {
    if (window._gifWorkerBlobUrl) { cb(window._gifWorkerBlobUrl); return; }
    fetch('https://cdnjs.cloudflare.com/ajax/libs/gif.js/0.2.0/gif.worker.js')
        .then(function (r) { return r.text(); })
        .then(function (src) {
            var blob = new Blob([src], { type: 'application/javascript' });
            window._gifWorkerBlobUrl = URL.createObjectURL(blob);
            cb(window._gifWorkerBlobUrl);
        })
        .catch(function (e) {
            console.warn('Failed to fetch gif worker, using CDN fallback', e);
            cb('https://cdnjs.cloudflare.com/ajax/libs/gif.js/0.2.0/gif.worker.js');
        });
}

/**
 * Start the actual GIF export using the current settings.
 */
window.startGifExport = function () {
    if (!irMeta || !selectedStorm || typeof GIF === 'undefined') return;

    // Read settings
    var range = _getGifFrameRange();
    var skip = parseInt(document.getElementById('gif-frame-skip').value) || 1;
    var delay = parseInt(document.getElementById('gif-speed-setting').value) || 200;
    var showIntensity = document.getElementById('gif-show-intensity').checked;
    var showCoastlines = document.getElementById('gif-show-coastlines').checked;
    var showModels = document.getElementById('gif-show-models').checked;

    // Close settings, show progress
    closeGifSettings();
    _gifCancelled = false;

    var overlay = document.getElementById('gif-export-overlay');
    var progressText = document.getElementById('gif-progress-text');
    var progressBar = document.getElementById('gif-progress-bar');
    if (overlay) overlay.style.display = 'flex';
    if (progressText) progressText.textContent = 'Preparing...';
    if (progressBar) progressBar.style.width = '0%';

    var gifBtn = document.getElementById('ir-gif-btn');
    if (gifBtn) { gifBtn.disabled = true; gifBtn.style.opacity = '0.4'; }

    // Build list of frame indices to export
    var frameIndices = [];
    for (var i = range.startIdx; i <= range.endIdx; i += skip) {
        if (irFrames[i]) frameIndices.push(i);
    }
    if (frameIndices.length === 0) { _gifCleanup(); showToast('No cached frames in range'); return; }

    // Determine output dimensions
    var sampleFrame = irFrames[frameIndices[0]];
    var irCols = sampleFrame.tb_cols || 200;
    var irRows = sampleFrame.tb_rows || 200;
    var scale = Math.max(1, Math.floor(480 / Math.max(irCols, irRows)));
    var irImageH = irRows * scale;
    var outW = irCols * scale;

    // Layout: 24px header + IR image + optional intensity chart (60px) + 24px footer
    var intensityH = showIntensity ? 60 : 0;
    var outH = 24 + irImageH + intensityH + 24;

    // Pre-build intensity data for chart if needed
    var track = (selectedStorm ? (allTracks[selectedStorm.sid] || []) : []);
    var intensityPts = []; // { frac: 0-1 position in our frame list, w: wind, p: pressure }
    if (showIntensity && track.length > 0) {
        // Get time range for normalization
        var firstDt = irMeta.frames[frameIndices[0]] ? irMeta.frames[frameIndices[0]].datetime : null;
        var lastDt = irMeta.frames[frameIndices[frameIndices.length - 1]] ? irMeta.frames[frameIndices[frameIndices.length - 1]].datetime : null;
        var firstMs = firstDt ? new Date(firstDt).getTime() : 0;
        var lastMs = lastDt ? new Date(lastDt).getTime() : 1;
        var spanMs = Math.max(1, lastMs - firstMs);

        // Sample track points that fall within our window
        for (var ti = 0; ti < track.length; ti++) {
            var tp = track[ti];
            if (!tp.t) continue;
            var tMs = new Date(tp.t).getTime();
            if (tMs < firstMs || tMs > lastMs) continue;
            var frac = (tMs - firstMs) / spanMs;
            intensityPts.push({ frac: frac, w: tp.w, p: tp.p });
        }
    }

    // Find max wind for scaling the chart
    var maxWind = 0;
    for (var k = 0; k < intensityPts.length; k++) {
        if (intensityPts[k].w != null && intensityPts[k].w > maxWind) maxWind = intensityPts[k].w;
    }
    if (maxWind < 40) maxWind = 80;

    _createGifEncoder(function (workerUrl) {
        var gif = new GIF({
            workers: 2, quality: 8, width: outW, height: outH,
            workerScript: workerUrl, transparent: null, background: '#0a1628'
        });
        _gifExporter = gif;

        var compCanvas = document.createElement('canvas');
        compCanvas.width = outW; compCanvas.height = outH;
        var compCtx = compCanvas.getContext('2d');
        var irCanvas = document.createElement('canvas');

        // Pre-render colorbar
        var lut = IR_COLORMAPS[irSelectedColormap] || IR_COLORMAPS['enhanced'];
        var cbarCanvas = document.createElement('canvas');
        cbarCanvas.width = 255; cbarCanvas.height = 1;
        var cbarCtx = cbarCanvas.getContext('2d');
        var cbarImg = cbarCtx.createImageData(255, 1);
        for (var cx = 0; cx < 255; cx++) {
            var cval = 255 - cx; var cli = cval * 4; var cpi = cx * 4;
            cbarImg.data[cpi] = lut[cli]; cbarImg.data[cpi+1] = lut[cli+1];
            cbarImg.data[cpi+2] = lut[cli+2]; cbarImg.data[cpi+3] = 255;
        }
        cbarCtx.putImageData(cbarImg, 0, 0);

        var stormLabel = (selectedStorm.name || 'UNNAMED') + ' ' + selectedStorm.year;
        var cat = getIntensityCategory(selectedStorm.peak_wind_kt);

        // Saffir-Simpson category thresholds for intensity chart background bands
        var catThresholds = [34, 64, 83, 96, 113, 137]; // TD, TS, Cat1-5
        var catColors = [
            'rgba(0,160,255,0.12)',   // TD
            'rgba(0,200,100,0.12)',   // TS
            'rgba(255,255,0,0.10)',   // Cat1
            'rgba(255,180,0,0.10)',   // Cat2
            'rgba(255,100,0,0.10)',   // Cat3
            'rgba(255,40,40,0.10)',   // Cat4
            'rgba(255,0,80,0.12)'     // Cat5
        ];

        /**
         * Draw the intensity trace chart at position (chartX, chartY) with size (chartW, chartH).
         * currentFrac = 0..1 position of the current frame in the time series.
         */
        function _drawIntensityChart(ctx, chartX, chartY, chartW, chartH, currentFrac) {
            // Background
            ctx.fillStyle = 'rgba(10,22,40,0.9)';
            ctx.fillRect(chartX, chartY, chartW, chartH);
            ctx.strokeStyle = 'rgba(15, 22, 35,0.08)';
            ctx.lineWidth = 0.5;
            ctx.strokeRect(chartX, chartY, chartW, chartH);

            // Category background bands
            for (var b = 0; b < catThresholds.length; b++) {
                var yBot = chartY + chartH - (catThresholds[b] / maxWind) * (chartH - 4);
                var yTop = (b + 1 < catThresholds.length)
                    ? chartY + chartH - (catThresholds[b + 1] / maxWind) * (chartH - 4)
                    : chartY;
                yBot = Math.max(chartY, Math.min(chartY + chartH, yBot));
                yTop = Math.max(chartY, Math.min(chartY + chartH, yTop));
                if (yTop < yBot) {
                    ctx.fillStyle = catColors[b + 1] || catColors[catColors.length - 1];
                    ctx.fillRect(chartX, yTop, chartW, yBot - yTop);
                }
            }

            // Wind trace line
            if (intensityPts.length > 1) {
                ctx.beginPath();
                ctx.strokeStyle = '#ff6b6b';
                ctx.lineWidth = 1.5;
                var first = true;
                for (var ip = 0; ip < intensityPts.length; ip++) {
                    var pt = intensityPts[ip];
                    if (pt.w == null) continue;
                    var px = chartX + pt.frac * chartW;
                    var py = chartY + chartH - 2 - (pt.w / maxWind) * (chartH - 4);
                    py = Math.max(chartY + 1, Math.min(chartY + chartH - 1, py));
                    if (first) { ctx.moveTo(px, py); first = false; }
                    else ctx.lineTo(px, py);
                }
                ctx.stroke();
            }

            // Current position marker (vertical line + dot)
            var markerX = chartX + currentFrac * chartW;
            ctx.strokeStyle = 'rgba(0,180,255,0.7)';
            ctx.lineWidth = 1;
            ctx.setLineDash([2, 2]);
            ctx.beginPath();
            ctx.moveTo(markerX, chartY);
            ctx.lineTo(markerX, chartY + chartH);
            ctx.stroke();
            ctx.setLineDash([]);

            // Find wind at this position for the dot
            var closestW = null;
            var closestDist = Infinity;
            for (var cp = 0; cp < intensityPts.length; cp++) {
                var d = Math.abs(intensityPts[cp].frac - currentFrac);
                if (d < closestDist && intensityPts[cp].w != null) {
                    closestDist = d;
                    closestW = intensityPts[cp].w;
                }
            }
            if (closestW != null) {
                var dotY = chartY + chartH - 2 - (closestW / maxWind) * (chartH - 4);
                dotY = Math.max(chartY + 2, Math.min(chartY + chartH - 2, dotY));
                ctx.beginPath();
                ctx.arc(markerX, dotY, 3, 0, Math.PI * 2);
                ctx.fillStyle = '#00d4ff';
                ctx.fill();

                // Label: wind value
                ctx.font = '9px monospace';
                ctx.fillStyle = '#c8d6e5';
                ctx.textBaseline = 'bottom';
                var wLabel = closestW + ' kt';
                var wLabelX = markerX + 5;
                if (wLabelX + 30 > chartX + chartW) wLabelX = markerX - 35;
                ctx.fillText(wLabel, wLabelX, dotY - 2);
            }

            // Y-axis label
            ctx.font = '7px sans-serif';
            ctx.fillStyle = 'rgba(150,170,190,0.5)';
            ctx.textBaseline = 'top';
            ctx.fillText('Wind (kt)', chartX + 2, chartY + 1);
        }

        // Time positions for each frame (for intensity chart marker)
        var firstDtMs = 0, spanMs2 = 1;
        if (irMeta.frames && irMeta.frames[frameIndices[0]] && irMeta.frames[frameIndices[frameIndices.length - 1]]) {
            firstDtMs = _parseUtcMs(irMeta.frames[frameIndices[0]].datetime);
            var lastDtMs2 = _parseUtcMs(irMeta.frames[frameIndices[frameIndices.length - 1]].datetime);
            spanMs2 = Math.max(1, lastDtMs2 - firstDtMs);
        }

        /**
         * Project lat/lon to pixel position on the IR image area of the composite canvas.
         * bounds = { south, north, west, east } in degrees.
         * Returns { x, y } in composite canvas coords (offset by irY = 24px header).
         */
        function _geoToPixel(lat, lon, bounds) {
            var xFrac = (lon - bounds.west) / (bounds.east - bounds.west);
            var yFrac = (bounds.north - lat) / (bounds.north - bounds.south);
            return { x: xFrac * outW, y: 24 + yFrac * irImageH };
        }

        /**
         * Draw coastline outlines from cached GeoJSON onto the composite canvas.
         */
        function _drawCoastlines(ctx, bounds) {
            if (!_coastlineGeoJSON || !_coastlineGeoJSON.features) return;
            ctx.strokeStyle = 'rgba(200,200,200,0.55)';
            ctx.lineWidth = 0.8;
            var bW = bounds.east - bounds.west;
            var bS = bounds.south, bN = bounds.north, bWest = bounds.west, bEast = bounds.east;

            for (var fi = 0; fi < _coastlineGeoJSON.features.length; fi++) {
                var geom = _coastlineGeoJSON.features[fi].geometry;
                if (!geom) continue;
                var coordSets = geom.type === 'MultiLineString' ? geom.coordinates : [geom.coordinates];
                for (var si = 0; si < coordSets.length; si++) {
                    var coords = coordSets[si];
                    if (!coords || coords.length < 2) continue;
                    // Quick bbox check — skip segments entirely outside our bounds
                    var anyIn = false;
                    for (var ci = 0; ci < coords.length; ci++) {
                        var clon = coords[ci][0], clat = coords[ci][1];
                        if (clat >= bS - 2 && clat <= bN + 2 && clon >= bWest - 2 && clon <= bEast + 2) {
                            anyIn = true; break;
                        }
                    }
                    if (!anyIn) continue;
                    ctx.beginPath();
                    var started = false;
                    for (var ci = 0; ci < coords.length; ci++) {
                        var p = _geoToPixel(coords[ci][1], coords[ci][0], bounds);
                        // Clip to canvas area (with some margin for line continuity)
                        if (p.x < -20 || p.x > outW + 20 || p.y < 4 || p.y > 24 + irImageH + 20) {
                            started = false; continue;
                        }
                        if (!started) { ctx.moveTo(p.x, p.y); started = true; }
                        else ctx.lineTo(p.x, p.y);
                    }
                    ctx.stroke();
                }
            }
        }

        /**
         * Draw model forecast tracks for the cycle closest to a given frame datetime.
         */
        function _drawModelTracks(ctx, bounds, frameDatetime) {
            if (!_modelData || !_modelData.cycles) return;
            // Find the best init cycle for this frame time
            var frameMs = frameDatetime ? _parseUtcMs(frameDatetime) : 0;
            if (!frameMs) return;

            var inits = _modelData.init_times || [];
            var bestInit = null, bestDiff = Infinity;
            for (var ii = 0; ii < inits.length; ii++) {
                var iStr = inits[ii];
                var iDate = new Date(_adeckInitMs(iStr));
                var diff = frameMs - iDate.getTime();
                // Use most recent init that is before or at this frame time
                if (diff >= 0 && diff < bestDiff) {
                    bestDiff = diff; bestInit = iStr;
                }
            }
            if (!bestInit) {
                // If no init before this frame, use the earliest available
                if (inits.length > 0) bestInit = inits[0];
                else return;
            }

            var cycle = _modelData.cycles[bestInit];
            if (!cycle) return;

            var techKeys = Object.keys(cycle).sort();
            var legendItems = [];

            for (var ti = 0; ti < techKeys.length; ti++) {
                var tech = techKeys[ti];
                var forecast = cycle[tech];
                // Apply same type filters as the live map
                if (!_modelTypeFilters[forecast.type]) continue;
                if (_modelShowInterp && forecast.interp === false) continue;

                var points = forecast.points;
                if (!points || points.length < 2) continue;

                var color = forecast.color || MODEL_COLORS[tech] || '#888';
                var isOfficial = forecast.type === 'official';
                var isConsensus = forecast.type === 'consensus';
                var weight = isOfficial ? 2.5 : (isConsensus ? 2 : 1.2);
                var opacity = isOfficial ? 0.9 : (isConsensus ? 0.8 : 0.5);

                // Draw polyline
                ctx.beginPath();
                ctx.strokeStyle = color;
                ctx.lineWidth = weight;
                ctx.globalAlpha = opacity;
                if (!isOfficial && !isConsensus) ctx.setLineDash([3, 2]);
                else ctx.setLineDash([]);

                var started = false;
                for (var pi = 0; pi < points.length; pi++) {
                    if (!_adeckHasPos(points[pi])) continue;
                    var p = _geoToPixel(points[pi].lat, points[pi].lon, bounds);
                    if (!started) { ctx.moveTo(p.x, p.y); started = true; }
                    else ctx.lineTo(p.x, p.y);
                }
                ctx.stroke();
                ctx.setLineDash([]);

                // Draw tau markers (every 24h)
                for (var mi = 0; mi < points.length; mi++) {
                    var pt = points[mi];
                    if (pt.tau > 0 && pt.tau % 24 === 0 && _adeckHasPos(pt)) {
                        var mp = _geoToPixel(pt.lat, pt.lon, bounds);
                        ctx.beginPath();
                        ctx.arc(mp.x, mp.y, isOfficial ? 3 : 2, 0, Math.PI * 2);
                        ctx.fillStyle = color;
                        ctx.fill();
                    }
                }

                ctx.globalAlpha = 1.0;

                // Collect legend items (deduplicate by name)
                var lname = forecast.name || tech;
                var alreadyInLegend = false;
                for (var li = 0; li < legendItems.length; li++) {
                    if (legendItems[li].name === lname) { alreadyInLegend = true; break; }
                }
                if (!alreadyInLegend && (isOfficial || isConsensus || legendItems.length < 8)) {
                    legendItems.push({ name: lname, color: color, official: isOfficial });
                }
            }

            // Draw compact legend in bottom-right of IR area
            if (legendItems.length > 0) {
                // Sort: official first, then alphabetical
                legendItems.sort(function (a, b) {
                    if (a.official && !b.official) return -1;
                    if (!a.official && b.official) return 1;
                    return a.name < b.name ? -1 : 1;
                });
                var legendH = legendItems.length * 11 + 6;
                var legendW = 70;
                var legendX = outW - legendW - 4;
                var legendY = 24 + irImageH - legendH - 4;
                ctx.fillStyle = 'rgba(10,22,40,0.75)';
                ctx.fillRect(legendX, legendY, legendW, legendH);
                ctx.font = '8px sans-serif';
                ctx.textBaseline = 'middle';
                for (var li = 0; li < legendItems.length; li++) {
                    var ly = legendY + 6 + li * 11;
                    ctx.fillStyle = legendItems[li].color;
                    ctx.fillRect(legendX + 3, ly - 1.5, 10, 3);
                    ctx.fillStyle = '#c8d6e5';
                    ctx.fillText(legendItems[li].name, legendX + 16, ly);
                }
            }
        }

        var framesDone = 0;
        var batchSize = 4;

        function processBatch(startIdx) {
            if (_gifCancelled) { _gifCleanup(); return; }

            var endIdx = Math.min(startIdx + batchSize, frameIndices.length);
            for (var bi = startIdx; bi < endIdx; bi++) {
                var fIdx = frameIndices[bi];
                var frameData = irFrames[fIdx];
                if (!frameData || !frameData.tb_data) continue;

                var tbArr = decodeTbData(frameData.tb_data);
                var rows = frameData.tb_rows, cols = frameData.tb_cols;
                irCanvas.width = cols; irCanvas.height = rows;
                var irCtx = irCanvas.getContext('2d');
                var imgData = irCtx.createImageData(cols, rows);
                var px = imgData.data;
                for (var pi = 0; pi < tbArr.length; pi++) {
                    var v = tbArr[pi]; var li2 = v * 4; var pp = pi * 4;
                    px[pp] = lut[li2]; px[pp+1] = lut[li2+1]; px[pp+2] = lut[li2+2]; px[pp+3] = lut[li2+3];
                }
                irCtx.putImageData(imgData, 0, 0);

                // --- Composite ---
                compCtx.fillStyle = '#0a1628';
                compCtx.fillRect(0, 0, outW, outH);

                // Header (24px)
                compCtx.fillStyle = '#c8d6e5';
                compCtx.font = 'bold 13px sans-serif';
                compCtx.textBaseline = 'middle';
                compCtx.fillText(stormLabel + ' \u00B7 ' + cat, 8, 12);

                var dtStr = '';
                if (irMeta.frames && irMeta.frames[fIdx]) dtStr = irMeta.frames[fIdx].datetime || '';
                compCtx.font = '11px monospace';
                compCtx.fillStyle = '#8899aa';
                var dtLbl = _gaTime(dtStr);
                var dtW = compCtx.measureText(dtLbl).width;
                compCtx.fillText(dtLbl, outW - dtW - 8, 12);

                // IR image
                compCtx.imageSmoothingEnabled = false;
                compCtx.drawImage(irCanvas, 0, 24, outW, irImageH);

                // Compute geographic bounds for this frame (center ± 10°)
                var frameMeta = irMeta.frames ? irMeta.frames[fIdx] : null;
                var fCenterLat, fCenterLon;
                if (frameMeta && frameMeta.lat != null) {
                    fCenterLat = frameMeta.lat;
                    fCenterLon = frameMeta.lon;
                } else if (frameData.bounds) {
                    fCenterLat = (frameData.bounds.south + frameData.bounds.north) / 2;
                    fCenterLon = (frameData.bounds.west + frameData.bounds.east) / 2;
                } else {
                    fCenterLat = selectedStorm.lmi_lat || 20;
                    fCenterLon = selectedStorm.lmi_lon || -60;
                }
                var frameBounds = {
                    south: fCenterLat - 10, north: fCenterLat + 10,
                    west: fCenterLon - 10, east: fCenterLon + 10
                };

                // Coastline overlay
                if (showCoastlines) {
                    compCtx.save();
                    compCtx.beginPath();
                    compCtx.rect(0, 24, outW, irImageH);
                    compCtx.clip();
                    _drawCoastlines(compCtx, frameBounds);
                    compCtx.restore();
                }

                // Model forecast overlay
                if (showModels) {
                    compCtx.save();
                    compCtx.beginPath();
                    compCtx.rect(0, 24, outW, irImageH);
                    compCtx.clip();
                    _drawModelTracks(compCtx, frameBounds, dtStr);
                    compCtx.restore();
                }

                // Best track position marker (white dot at storm center)
                if (frameMeta && frameMeta.lat != null) {
                    var stormPx = _geoToPixel(frameMeta.lat, frameMeta.lon, frameBounds);
                    if (stormPx.y >= 24 && stormPx.y <= 24 + irImageH) {
                        compCtx.beginPath();
                        compCtx.arc(stormPx.x, stormPx.y, 3, 0, Math.PI * 2);
                        compCtx.strokeStyle = '#ffffff';
                        compCtx.lineWidth = 1.5;
                        compCtx.stroke();
                    }
                }

                // Intensity chart (if enabled)
                if (showIntensity && intensityPts.length > 1) {
                    var chartY = 24 + irImageH;
                    var chartX = 4;
                    var chartW = outW - 8;
                    var fMs = irMeta.frames[fIdx] ? _parseUtcMs(irMeta.frames[fIdx].datetime) : 0;
                    var currentFrac = (fMs - firstDtMs) / spanMs2;
                    currentFrac = Math.max(0, Math.min(1, currentFrac));
                    _drawIntensityChart(compCtx, chartX, chartY, chartW, intensityH, currentFrac);
                }

                // Footer: colorbar
                var footerY = 24 + irImageH + intensityH;
                var cbarY = footerY + 2;
                var cbarX = 30;
                var cbarW = outW - 60;
                compCtx.drawImage(cbarCanvas, cbarX, cbarY, cbarW, 8);

                compCtx.font = '9px sans-serif';
                compCtx.fillStyle = '#6b7d8e';
                compCtx.textBaseline = 'top';
                compCtx.fillText('310 K', cbarX, cbarY + 10);
                var midW = compCtx.measureText('240').width;
                compCtx.fillText('240', cbarX + cbarW / 2 - midW / 2, cbarY + 10);
                compCtx.fillText('170 K', cbarX + cbarW - compCtx.measureText('170 K').width, cbarY + 10);

                // Watermark
                compCtx.font = '9px sans-serif';
                compCtx.fillStyle = 'rgba(100,120,140,0.4)';
                compCtx.fillText('TC-ATLAS', outW - 52, outH - 4);

                gif.addFrame(compCtx, { copy: true, delay: delay });
                framesDone++;
            }

            var pct = Math.round(framesDone / frameIndices.length * 60);
            if (progressText) progressText.textContent = 'Rendering (' + framesDone + '/' + frameIndices.length + ')...';
            if (progressBar) progressBar.style.width = pct + '%';

            if (endIdx < frameIndices.length) {
                requestAnimationFrame(function () { processBatch(endIdx); });
            } else {
                if (progressText) progressText.textContent = 'Encoding GIF...';

                gif.on('progress', function (p) {
                    if (progressBar) progressBar.style.width = (60 + Math.round(p * 40)) + '%';
                });

                gif.on('finished', function (blob) {
                    if (_gifCancelled) { _gifCleanup(); return; }

                    var name = (selectedStorm.name || 'UNNAMED').replace(/\s+/g, '_');
                    var filename = 'TC-ATLAS_' + name + '_' + selectedStorm.year + '_' + irSelectedColormap + '.gif';
                    TCExport.save(blob, filename);

                    var sizeMB = (blob.size / 1024 / 1024).toFixed(1);
                    showToast('GIF exported! (' + framesDone + ' frames, ' + sizeMB + ' MB)');
                    _ga('ga_export_gif', {
                        sid: selectedStorm.sid, storm_name: selectedStorm.name,
                        frames: framesDone, cmap: irSelectedColormap, size_bytes: blob.size
                    });
                    _gifCleanup();
                });

                gif.render();
            }
        }

        requestAnimationFrame(function () { processBatch(0); });
    }); // end _createGifEncoder callback
};

window.cancelGifExport = function () {
    if (_archOrbitGifRunning) { window._cancelOrbitGif(); showToast('Orbit GIF cancelled'); return; }
    _gifCancelled = true;
    if (_gifExporter) { try { _gifExporter.abort(); } catch (e) {} }
    _gifCleanup();
    showToast('GIF export cancelled');
};

function _gifCleanup() {
    _gifExporter = null;
    var overlay = document.getElementById('gif-export-overlay');
    if (overlay) overlay.style.display = 'none';
    var gifBtn = document.getElementById('ir-gif-btn');
    if (gifBtn) { gifBtn.disabled = false; gifBtn.style.opacity = ''; }
}


// ── LIVE-MAP OVERLAY REPLAY (for the static PNG) ───────────────────
//
// The detail map is MapLibre behind the lflet_gl facade. What the user sees
// is the GL layers (vectors and image overlays) in MapLibre's draw order,
// then the DOM panes (custom canvas layers such as the recon barbs) and the
// DOM markers (circle markers, divIcons) above them. _pngLiveOverlays
// replays all of that into the PNG's lat/lon frame, so whatever overlay is
// switched on (model forecasts, recon, sondes, VDM fixes, wind radii,
// microwave, radar, rain, the IR context) is saved without the export
// knowing about each one. Paint (colour, width, opacity, dashes), draw order
// and visibility are read back from MapLibre itself, so the PNG follows
// filter toggles and restyles with no extra wiring.

var _PNG_MERC_LAT = 85.05112878;
function _pngMercY(lat) {
    var r = Math.max(-_PNG_MERC_LAT, Math.min(_PNG_MERC_LAT, lat)) * Math.PI / 180;
    return Math.log(Math.tan(Math.PI / 4 + r / 2));
}

/** Evaluate the slice of MapLibre's expression language the facade writes
 *  (get / has / coalesce / == / != / ! / all / any / literal) against a
 *  feature's properties. Plain values (numbers, colours, a numeric dash
 *  array) pass through; an expression we don't model gives undefined, so
 *  the caller falls back to MapLibre's default. */
function _pngExpr(v, props) {
    if (!Array.isArray(v) || typeof v[0] !== 'string') return v;
    var arg = function (k) { return typeof k === 'string' ? (props ? props[k] : undefined) : _pngExpr(k, props); };
    var i;
    switch (v[0]) {
        case 'get': return props ? props[v[1]] : undefined;
        case 'has': return !!props && props[v[1]] !== undefined;
        case 'literal': return v[1];
        case 'coalesce':
            for (i = 1; i < v.length; i++) { var r = _pngExpr(v[i], props); if (r != null) return r; }
            return null;
        case '==': return arg(v[1]) === _pngExpr(v[2], props);
        case '!=': return arg(v[1]) !== _pngExpr(v[2], props);
        case '!': return !_pngExpr(v[1], props);
        case 'all': for (i = 1; i < v.length; i++) { if (!_pngExpr(v[i], props)) return false; } return true;
        case 'any': for (i = 1; i < v.length; i++) { if (_pngExpr(v[i], props)) return true; } return false;
    }
    return undefined;
}

/** GeoJSON geometry → coordinate runs a line layer strokes (polygon rings included). */
function _pngLines(g) {
    if (!g) return [];
    switch (g.type) {
        case 'LineString': return [g.coordinates];
        case 'MultiLineString': case 'Polygon': return g.coordinates;
        case 'MultiPolygon': return [].concat.apply([], g.coordinates);
        case 'GeometryCollection': return [].concat.apply([], g.geometries.map(_pngLines));
    }
    return [];
}
/** GeoJSON geometry → polygons (each a list of rings) a fill layer paints. */
function _pngPolys(g) {
    if (!g) return [];
    if (g.type === 'Polygon') return [g.coordinates];
    if (g.type === 'MultiPolygon') return g.coordinates;
    if (g.type === 'GeometryCollection') return [].concat.apply([], g.geometries.map(_pngPolys));
    return [];
}
/** GeoJSON geometry → positions a circle layer draws. */
function _pngPoints(g) {
    if (!g) return [];
    if (g.type === 'Point') return [g.coordinates];
    if (g.type === 'MultiPoint') return g.coordinates;
    return [];
}

/** Alpha of a computed CSS colour (0 for 'transparent'). */
function _pngAlpha(c) {
    if (!c || c === 'transparent') return 0;
    var m = /rgba?\(([^)]*)\)/.exec(c);
    if (!m) return 1;
    var p = m[1].split(/[\s,/]+/).filter(Boolean);
    return p.length > 3 ? parseFloat(p[3]) : 1;
}

/** First outset box-shadow with no offset or blur and a positive spread,
 *  i.e. the solid outline ring markers use ("0 0 0 1.5px #111827"). */
function _pngSpreadShadow(v) {
    if (!v || v === 'none') return null;
    var parts = v.split(/,(?![^(]*\))/);
    for (var i = 0; i < parts.length; i++) {
        var p = parts[i].trim();
        if (/\binset\b/.test(p)) continue;
        var n = (p.match(/-?[\d.]+px/g) || []).map(parseFloat);
        var col = (/rgba?\([^)]*\)|#[0-9a-f]{3,8}\b/i.exec(p) || [])[0];
        if (col && n.length >= 4 && !n[0] && !n[1] && !n[2] && n[3] > 0) return { c: col, s: n[3] };
    }
    return null;
}

function _pngRoundRect(ctx, x, y, w, h, r) {
    r = Math.max(0, Math.min(r, w / 2, h / 2));
    ctx.beginPath();
    ctx.moveTo(x + r, y);
    ctx.arcTo(x + w, y, x + w, y + h, r);
    ctx.arcTo(x + w, y + h, x, y + h, r);
    ctx.arcTo(x, y + h, x, y, r);
    ctx.arcTo(x, y, x + w, y, r);
    ctx.closePath();
}

/** True if drawing `src` would taint a canvas (cross-origin, no CORS). One
 *  tainted draw makes the whole PNG unsaveable, so such a layer is left out. */
function _pngTaints(src) {
    try {
        var c = document.createElement('canvas');
        c.width = c.height = 1;
        var x = c.getContext('2d');
        x.drawImage(src, 0, 0, 1, 1);
        x.getImageData(0, 0, 1, 1);
        return false;
    } catch (e) { return true; }
}
function _pngLoadImage(url) {
    return new Promise(function (resolve, reject) {
        var img = new Image();
        if (!/^(data|blob):/i.test(url)) img.crossOrigin = 'anonymous';
        img.onload = function () {
            if (_pngTaints(img)) reject(new Error('cross-origin image')); else resolve(img);
        };
        img.onerror = function () { reject(new Error('image failed to load')); };
        img.src = url;
    });
}

/** Draw an image whose rows are linear in Web Mercator y between n and s
 *  (every image overlay on the GL map is shown that way) into the PNG's
 *  linear-latitude frame, one output row at a time. */
function _pngMercRaster(ctx, src, sw, sh, n, s, w, e, alpha, crisp, o) {
    var x0 = o.geoToPx(n, w).x, x1 = o.geoToPx(n, e).x;
    var dx0 = Math.max(o.rect.x, x0), dx1 = Math.min(o.rect.x + o.rect.w, x1);
    if (!(dx1 > dx0) || !sw || !sh) return;
    var sx0 = (dx0 - x0) / (x1 - x0) * sw, sxw = (dx1 - dx0) / (x1 - x0) * sw;
    var yTop = Math.max(o.rect.y, Math.floor(o.geoToPx(n, w).y));
    var yBot = Math.min(o.rect.y + o.rect.h, Math.ceil(o.geoToPx(s, w).y));
    var mN = _pngMercY(n), mS = _pngMercY(s);
    ctx.globalAlpha = alpha;
    ctx.imageSmoothingEnabled = !crisp;
    for (var y = yTop; y < yBot; y++) {
        var f = (mN - _pngMercY(o.latAt(y + 0.5))) / (mN - mS);
        if (!(f >= 0 && f < 1)) continue;
        ctx.drawImage(src, sx0, Math.floor(f * sh), sxw, 1, dx0, y, dx1 - dx0, 1);
    }
}

/** Snapshot a DOM marker's visible boxes, text and images (client coords),
 *  enough to redraw circle markers, divIcon pills, diamonds and inline-SVG
 *  crosshairs without a general HTML renderer. */
function _pngDomItems(root) {
    var items = [];
    (function walk(el, alpha, rot, scl) {
        var cs = getComputedStyle(el);
        if (cs.display === 'none' || cs.visibility === 'hidden') return;
        alpha *= parseFloat(cs.opacity);
        if (!(alpha > 0.02)) return;
        // The root's transform is MapLibre's positioning translate; below it,
        // pick up rotation/scale (the sonde diamond is a rotated square).
        if (el !== root && cs.transform && cs.transform !== 'none') {
            var m = /matrix\(([^)]+)\)/.exec(cs.transform);
            if (m) {
                var v = m[1].split(',').map(parseFloat);
                rot += Math.atan2(v[1], v[0]);
                scl *= Math.sqrt(v[0] * v[0] + v[1] * v[1]);
            }
        }
        var r = el.getBoundingClientRect();
        var cx = r.left + r.width / 2, cy = r.top + r.height / 2;
        var tag = el.tagName.toLowerCase();
        if (tag === 'svg' || tag === 'img') {
            if (r.width && r.height) items.push({ kind: tag, el: el, cx: cx, cy: cy, w: r.width, h: r.height, a: alpha });
            return;
        }
        // offsetWidth/Height is the untransformed box (a rotated box's
        // bounding rect is larger than the box itself).
        var w = el.offsetWidth * scl, h = el.offsetHeight * scl;
        var bw = parseFloat(cs.borderTopWidth) || 0;
        var bg = _pngAlpha(cs.backgroundColor) > 0 ? cs.backgroundColor : null;
        if (!(bw > 0 && cs.borderTopStyle !== 'none' && _pngAlpha(cs.borderTopColor) > 0)) bw = 0;
        var sh = _pngSpreadShadow(cs.boxShadow);
        if (w > 0 && h > 0 && (bg || bw || sh)) {
            var rad = cs.borderTopLeftRadius || '0';
            var rv = parseFloat(rad) || 0;
            rv = /%/.test(rad.split(' ')[0]) ? rv / 100 * Math.min(w, h) : rv * scl;
            items.push({ kind: 'box', cx: cx, cy: cy, w: w, h: h, rot: rot, a: alpha,
                         bg: bg, bw: bw * scl, bc: cs.borderTopColor, rad: rv, sh: sh });
        }
        for (var c = el.firstChild; c; c = c.nextSibling) {
            if (c.nodeType === 1) { walk(c, alpha, rot, scl); continue; }
            if (c.nodeType !== 3) continue;
            var txt = c.nodeValue.replace(/\s+/g, ' ').trim();
            if (!txt) continue;
            var rg = document.createRange();
            rg.selectNodeContents(c);
            var tr = rg.getBoundingClientRect();
            if (!tr.width) continue;
            items.push({ kind: 'text', txt: txt, cx: tr.left, cy: tr.top + tr.height / 2, a: alpha,
                         color: cs.color, size: parseFloat(cs.fontSize) * scl,
                         font: [cs.fontStyle, cs.fontWeight].join(' '), family: cs.fontFamily });
        }
    })(root, 1, 0, 1);
    return items;
}

var _pngSnapCss = false;
/** While reading markers, freeze CSS animations and transitions so a
 *  pulsing ring is captured at rest rather than mid-fade. */
function _pngFreezeMarkers(cont, on) {
    if (!_pngSnapCss) {
        _pngSnapCss = true;
        var st = document.createElement('style');
        st.textContent = '.ga-png-snap .maplibregl-marker, .ga-png-snap .maplibregl-marker * '
                       + '{ animation: none !important; transition: none !important; }';
        document.head.appendChild(st);
    }
    cont.classList.toggle('ga-png-snap', on);
    if (on) void cont.offsetWidth;   // apply before reading computed styles
}

/**
 * Collect what `map` is drawing as PNG draw ops, back to front.
 *   o.geoToPx(lat, lon) → {x, y}     PNG pixel of a position
 *   o.latAt(y)                        latitude of PNG row y
 *   o.rect {x, y, w, h}               the map area of the PNG
 *   o.bounds {south, north, west, east} its geographic extent
 *   o.scale                           PNG px per screen px
 *   o.skip                            facade layers not to replay
 *   o.builtins [{ id, z, draw(ctx) }] the caller's own renderings, slotted
 *       where GL layer `id` sits, or where a layer of pane-z `z` would
 * Returns { ops: [{ key, draw }], ready: Promise }. Everything that reads
 * the live map runs now, so a frame advancing while images decode can't
 * skew the result; `ready` resolves once image overlays have loaded.
 */
function _pngLiveOverlays(map, o) {
    var ops = [], loads = [];
    var S = o.scale, skip = o.skip || [], px = o.geoToPx;
    var gl = (map && typeof map.getGL === 'function') ? map.getGL() : null;
    function result() {
        ops.sort(function (a, b) { return a.key - b.key; });
        return { ops: ops, ready: Promise.all(loads) };
    }
    if (!gl || !gl.getStyle || !gl.getStyle()) {
        (o.builtins || []).forEach(function (b) { ops.push({ key: b.z, draw: b.draw }); });
        return result();
    }

    var order = (typeof gl.getLayersOrder === 'function') ? gl.getLayersOrder()
              : gl.getStyle().layers.map(function (l) { return l.id; });
    var pos = {}, glz = map._glz || {}, nGL = order.length;
    order.forEach(function (id, i) { pos[id] = i; });
    var viewLon = (o.bounds.west + o.bounds.east) / 2;
    /** Whole-turn shift that brings lng onto the world copy in view. */
    function shift(lng) { return Math.round((viewLon - lng) / 360) * 360; }
    function zSlot(z) {
        for (var i = 0; i < nGL; i++) {
            var lz = glz[order[i]];
            if (lz != null && lz > z) return i - 0.5;
        }
        return nGL - 0.5;
    }
    function shown(id) {
        if (pos[id] == null) return false;
        try { return gl.getLayoutProperty(id, 'visibility') !== 'none'; } catch (e) { return false; }
    }
    function paint(id, name) { try { return gl.getPaintProperty(id, name); } catch (e) { return undefined; } }
    function layout(id, name) { try { return gl.getLayoutProperty(id, name); } catch (e) { return undefined; } }
    function filterOf(id) { try { return gl.getFilter(id); } catch (e) { return null; } }
    function num(v, d) { return (typeof v === 'number' && isFinite(v)) ? v : d; }
    function keep(flt, pr) { return !flt || !!_pngExpr(flt, pr); }
    function trace(ctx, run, close) {
        if (!run || !run.length) return;
        var k = shift(run[0][0]);
        for (var i = 0; i < run.length; i++) {
            var p = px(run[i][1], run[i][0] + k);
            if (i) ctx.lineTo(p.x, p.y); else ctx.moveTo(p.x, p.y);
        }
        if (close) ctx.closePath();
    }

    function addLines(id, feats) {
        if (!shown(id)) return;
        var pc = paint(id, 'line-color'), pw = paint(id, 'line-width'),
            po = paint(id, 'line-opacity'), pd = paint(id, 'line-dasharray'), flt = filterOf(id);
        var runs = [];
        feats.forEach(function (f) {
            var pr = (f && f.properties) || {};
            if (!f || !keep(flt, pr)) return;
            var w = num(_pngExpr(pw, pr), 1), a = num(_pngExpr(po, pr), 1), d = _pngExpr(pd, pr);
            if (!(w > 0 && a > 0)) return;
            runs.push({ lines: _pngLines(f.geometry), w: w, a: a, c: _pngExpr(pc, pr) || '#000000',
                        d: (Array.isArray(d) && d.length) ? d : null });
        });
        if (!runs.length) return;
        var cap = layout(id, 'line-cap') || 'butt', join = layout(id, 'line-join') || 'miter';
        ops.push({ key: pos[id], draw: function (ctx) {
            ctx.lineCap = cap; ctx.lineJoin = join;
            runs.forEach(function (r) {
                ctx.globalAlpha = r.a;
                ctx.strokeStyle = r.c;
                ctx.lineWidth = r.w * S;
                // MapLibre dash lengths are in line widths
                ctx.setLineDash(r.d ? r.d.map(function (v) { return v * r.w * S; }) : []);
                ctx.beginPath();
                r.lines.forEach(function (run) { trace(ctx, run, false); });
                ctx.stroke();
            });
            ctx.setLineDash([]);
        }});
    }

    function addFills(id, feats) {
        if (!shown(id)) return;
        var pc = paint(id, 'fill-color'), po = paint(id, 'fill-opacity'), flt = filterOf(id);
        var fills = [];
        feats.forEach(function (f) {
            var pr = (f && f.properties) || {};
            if (!f || !keep(flt, pr)) return;
            var a = num(_pngExpr(po, pr), 1), polys = _pngPolys(f.geometry);
            if (!(a > 0) || !polys.length) return;
            fills.push({ polys: polys, a: a, c: _pngExpr(pc, pr) || '#000000' });
        });
        if (!fills.length) return;
        ops.push({ key: pos[id], draw: function (ctx) {
            fills.forEach(function (f) {
                ctx.globalAlpha = f.a;
                ctx.fillStyle = f.c;
                ctx.beginPath();
                f.polys.forEach(function (rings) { rings.forEach(function (ring) { trace(ctx, ring, true); }); });
                ctx.fill('evenodd');
            });
        }});
    }

    function addCircles(id, feats) {
        if (!shown(id)) return;
        var pc = paint(id, 'circle-color'), pr0 = paint(id, 'circle-radius'), po = paint(id, 'circle-opacity'),
            psw = paint(id, 'circle-stroke-width'), psc = paint(id, 'circle-stroke-color'),
            pso = paint(id, 'circle-stroke-opacity'), flt = filterOf(id);
        var dots = [];
        feats.forEach(function (f) {
            var pr = (f && f.properties) || {};
            if (!f || !keep(flt, pr)) return;
            var d = { r: num(_pngExpr(pr0, pr), 5), c: _pngExpr(pc, pr) || '#000000', a: num(_pngExpr(po, pr), 1),
                      sw: num(_pngExpr(psw, pr), 0), sc: _pngExpr(psc, pr) || '#000000', sa: num(_pngExpr(pso, pr), 1) };
            _pngPoints(f.geometry).forEach(function (c) {
                var p = px(c[1], c[0] + shift(c[0]));
                dots.push({ x: p.x, y: p.y, d: d });
            });
        });
        if (!dots.length) return;
        ops.push({ key: pos[id], draw: function (ctx) {
            dots.forEach(function (t) {
                var d = t.d;
                if (d.a > 0) {
                    ctx.globalAlpha = d.a; ctx.fillStyle = d.c;
                    ctx.beginPath(); ctx.arc(t.x, t.y, d.r * S, 0, Math.PI * 2); ctx.fill();
                }
                if (d.sw > 0 && d.sa > 0) {   // MapLibre strokes outside the radius
                    ctx.globalAlpha = d.sa; ctx.strokeStyle = d.sc; ctx.lineWidth = d.sw * S;
                    ctx.beginPath(); ctx.arc(t.x, t.y, (d.r + d.sw / 2) * S, 0, Math.PI * 2); ctx.stroke();
                }
            });
        }});
    }

    function addRaster(id, lyr) {
        if (!shown(id) || !lyr._url || typeof lyr._coords !== 'function') return;
        var a = num(paint(id, 'raster-opacity'), 1);
        if (!(a > 0)) return;
        var c = lyr._coords();   // [[w,n],[e,n],[e,s],[w,s]], exactly as MapLibre has it
        var w = c[0][0], n = c[0][1], e = c[1][0], s = c[2][1];
        if (!(n > s && e > w)) return;
        var k = shift((w + e) / 2), crisp = paint(id, 'raster-resampling') === 'nearest';
        var op = { key: pos[id], draw: null };
        ops.push(op);
        loads.push(_pngLoadImage(lyr._url).then(function (img) {
            op.draw = function (ctx) {
                _pngMercRaster(ctx, img, img.naturalWidth, img.naturalHeight, n, s, w + k, e + k, a, crisp, o);
            };
        }, function (err) { console.warn('PNG export: left out an image overlay (' + err.message + ')'); }));
    }

    // GL-backed facade layers, plus the batch renderers some of them route to.
    var batches = [];
    map.eachLayer(function (l) {
        if (!l || skip.indexOf(l) >= 0) return;
        try {
            if (l._batch) { if (batches.indexOf(l._batch) < 0) batches.push(l._batch); return; }
            if (l instanceof L.TileLayer) return;   // basemap: the PNG keeps its dark ground
            if (l instanceof L.ImageOverlay) { addRaster(l._id, l); return; }
            if (l instanceof L.GeoJSON) {
                var fs = (l._data && l._data.features) || [];
                addFills(l._id + '-f', fs); addLines(l._id + '-l', fs);
                return;
            }
            if (l instanceof L.Circle || l instanceof L.Rectangle) {
                var g = [l._geo()];
                addFills(l._id + '-f', g); addLines(l._id, g);
                return;
            }
            if (l instanceof L.Polyline) { addLines(l._id, [l._geo()]); return; }
            // DOM markers and custom canvas layers are read off the DOM below.
        } catch (e) { console.warn('PNG export: left out a map layer', e); }
    });
    batches.forEach(function (b) {
        try {
            var lf = b._lineFC().features;
            addLines(b._id + '-ls', lf);
            addLines(b._id + '-ld', lf);
            addCircles(b._id + '-cm', b._circFC().features);
        } catch (e) { console.warn('PNG export: left out a batched layer', e); }
    });
    (o.builtins || []).forEach(function (b) {
        ops.push({ key: (b.id && pos[b.id] != null) ? pos[b.id] : zSlot(b.z), draw: b.draw });
    });

    // DOM panes and markers sit above every GL layer, ordered by their z.
    var cont = map.getContainer(), cr = cont.getBoundingClientRect();
    function toPng(clientX, clientY) {
        var ll = map.containerPointToLatLng([clientX - cr.left, clientY - cr.top]);
        return px(ll.lat, ll.lng + shift(ll.lng));
    }

    // Custom canvas layers (recon barbs, ...) draw in screen space; remap
    // their rows through latitude. Skipped on a tilted/rotated (3D) view.
    var flat = !(gl.getPitch && gl.getPitch()) && !(gl.getBearing && gl.getBearing());
    var panes = map._panes || {};
    if (flat) Object.keys(panes).forEach(function (name) {
        var pane = panes[name];
        if (!pane || getComputedStyle(pane).display === 'none') return;
        var z = parseInt(pane.style.zIndex, 10) || 0;
        var cvs = pane.querySelectorAll('canvas');
        for (var i = 0; i < cvs.length; i++) {
            var cv = cvs[i], r = cv.getBoundingClientRect(), cs = getComputedStyle(cv);
            if (!cv.width || !cv.height || !r.width || !r.height) continue;
            if (cs.display === 'none' || cs.visibility === 'hidden' || !(parseFloat(cs.opacity) > 0)) continue;
            var snap = document.createElement('canvas');
            snap.width = cv.width; snap.height = cv.height;
            try { snap.getContext('2d').drawImage(cv, 0, 0); } catch (e) { continue; }
            if (_pngTaints(snap)) continue;
            var top = r.top - cr.top, rows = [];
            for (var y = o.rect.y; y < o.rect.y + o.rect.h; y++) {
                var sy = map.latLngToContainerPoint([o.latAt(y + 0.5), viewLon]).y;
                var sr = Math.floor((sy - top) / r.height * cv.height);
                rows.push(sr >= 0 && sr < cv.height ? sr : -1);
            }
            var xW = map.latLngToContainerPoint([0, o.bounds.west]).x;
            var xE = map.latLngToContainerPoint([0, o.bounds.east]).x;
            if (!(xE > xW)) continue;
            var dx = o.rect.x + (r.left - cr.left - xW) / (xE - xW) * o.rect.w;
            var dw = r.width / (xE - xW) * o.rect.w;
            ops.push({ key: nGL + z + i * 1e-3, draw: (function (snap, rows, dx, dw, a) {
                return function (ctx) {
                    ctx.globalAlpha = a;
                    for (var j = 0; j < rows.length; j++) {
                        if (rows[j] >= 0) ctx.drawImage(snap, 0, rows[j], snap.width, 1, dx, o.rect.y + j, dw, 1);
                    }
                };
            })(snap, rows, dx, dw, parseFloat(cs.opacity)) });
        }
    });

    // DOM markers: circle markers, divIcons, inline-SVG fixes.
    var skipEls = skip.map(function (l) { return l && l._m && l._m.getElement && l._m.getElement(); });
    var els = cont.querySelectorAll('.maplibregl-marker');
    _pngFreezeMarkers(cont, true);
    try {
        for (var mi = 0; mi < els.length; mi++) {
            var el = els[mi];
            if (skipEls.indexOf(el) >= 0) continue;
            var br = el.getBoundingClientRect();
            if (br.right < cr.left || br.left > cr.right || br.bottom < cr.top || br.top > cr.bottom) continue;
            var items = _pngDomItems(el);
            if (!items.length) continue;
            items.forEach(function (it) {
                it.p = toPng(it.cx, it.cy);
                if (it.kind !== 'svg' && it.kind !== 'img') return;
                var url;
                if (it.kind === 'img') url = it.el.currentSrc || it.el.src;
                else {
                    var svg = it.el.cloneNode(true);
                    svg.setAttribute('xmlns', 'http://www.w3.org/2000/svg');
                    if (!svg.getAttribute('width')) svg.setAttribute('width', it.w);
                    if (!svg.getAttribute('height')) svg.setAttribute('height', it.h);
                    url = 'data:image/svg+xml;charset=utf-8,' + encodeURIComponent(new XMLSerializer().serializeToString(svg));
                }
                it.el = null;
                if (url) loads.push(_pngLoadImage(url).then(function (img) { it.img = img; }, function () {}));
            });
            var z = parseInt(getComputedStyle(el).zIndex, 10);
            ops.push({ key: nGL + (isFinite(z) ? z : 600) + mi * 1e-6, draw: (function (items) {
                return function (ctx) { _pngDrawDomItems(ctx, items, S); };
            })(items) });
        }
    } finally {
        _pngFreezeMarkers(cont, false);
    }
    return result();
}

function _pngDrawDomItems(ctx, items, S) {
    items.forEach(function (it) {
        ctx.save();
        ctx.globalAlpha = it.a;
        if (it.kind === 'box') {
            var w = it.w * S, h = it.h * S, r = it.rad * S, bw = it.bw * S;
            ctx.translate(it.p.x, it.p.y);
            ctx.rotate(it.rot);
            if (it.sh) {   // solid outline ring just outside the border box
                var s = it.sh.s * S;
                ctx.strokeStyle = it.sh.c; ctx.lineWidth = s;
                _pngRoundRect(ctx, -w / 2 - s / 2, -h / 2 - s / 2, w + s, h + s, r + s / 2);
                ctx.stroke();
            }
            if (it.bg) { ctx.fillStyle = it.bg; _pngRoundRect(ctx, -w / 2, -h / 2, w, h, r); ctx.fill(); }
            if (bw > 0) {
                ctx.strokeStyle = it.bc; ctx.lineWidth = bw;
                _pngRoundRect(ctx, -w / 2 + bw / 2, -h / 2 + bw / 2, w - bw, h - bw, Math.max(0, r - bw / 2));
                ctx.stroke();
            }
        } else if (it.kind === 'text') {
            ctx.fillStyle = it.color;
            ctx.font = it.font + ' ' + (it.size * S) + 'px ' + it.family;
            ctx.textBaseline = 'middle';
            ctx.fillText(it.txt, it.p.x, it.p.y);
        } else if (it.img) {
            ctx.drawImage(it.img, it.p.x - it.w * S / 2, it.p.y - it.h * S / 2, it.w * S, it.h * S);
        }
        ctx.restore();
    });
}

/** Legend for the model forecast overlay (the cycle on the map, with the
 *  live map's type and late-cycle filters), top-left of the map area.
 *  Returns true if one was drawn. */
function _pngModelLegend(ctx, rect, S) {
    if (!_modelVisible || !_modelData || !_modelData.cycles || !_modelActiveCycle) return false;
    var cycle = _modelData.cycles[_modelActiveCycle];
    if (!cycle) return false;
    var seen = {}, items = [];
    Object.keys(cycle).sort().forEach(function (tech) {
        var f = cycle[tech];
        if (!_modelTypeFilters[f.type]) return;
        if (_modelShowInterp && f.interp === false) return;
        if ((f.points || []).filter(_adeckHasPos).length < 2) return;
        var color = f.color || MODEL_COLORS[tech] || '#888', name = f.name || tech;
        if (seen[name + '|' + color]) return;
        seen[name + '|' + color] = true;
        var rank = f.type === 'official' ? 0 : (f.type === 'consensus' ? 1 : 2);
        items.push({ name: name, color: color, rank: rank });
    });
    if (!items.length) return false;
    items.sort(function (a, b) { return a.rank - b.rank || (a.name < b.name ? -1 : (a.name > b.name ? 1 : 0)); });

    var title = 'Forecasts';
    try { title += ' · ' + TCTime.cycle(_modelActiveCycle, { year: true }); }
    catch (e) { title += ' · ' + _modelActiveCycle; }
    var fs = 9 * S, rowH = 12 * S, pad = 5 * S, sw = 12 * S, gap = 4 * S, colGap = 10 * S;
    var maxRows = Math.max(3, Math.floor((rect.h * 0.55 - 2 * pad - rowH) / rowH));
    var ncol = Math.ceil(items.length / maxRows), nrow = Math.ceil(items.length / ncol);
    ctx.font = fs + 'px sans-serif';
    var nameW = 0;
    items.forEach(function (it) { nameW = Math.max(nameW, ctx.measureText(it.name).width); });
    var colW = sw + gap + nameW;
    ctx.font = 'bold ' + fs + 'px sans-serif';
    var boxW = Math.max(ctx.measureText(title).width, ncol * colW + (ncol - 1) * colGap) + 2 * pad;
    var boxH = 2 * pad + rowH * (nrow + 1);
    var x0 = rect.x + 6 * S, y0 = rect.y + 6 * S;

    ctx.save();
    ctx.fillStyle = 'rgba(10,22,40,0.78)';
    ctx.fillRect(x0, y0, boxW, boxH);
    ctx.textBaseline = 'middle';
    ctx.fillStyle = '#c8d6e5';
    ctx.fillText(title, x0 + pad, y0 + pad + rowH / 2);
    ctx.font = fs + 'px sans-serif';
    items.forEach(function (it, i) {
        var col = Math.floor(i / nrow), row = i % nrow;
        var ix = x0 + pad + col * (colW + colGap), iy = y0 + pad + rowH * (row + 1.5);
        ctx.strokeStyle = it.color;
        ctx.lineWidth = (it.rank === 0 ? 3 : 2) * S;
        ctx.setLineDash(it.rank === 2 ? [3 * S, 2 * S] : []);
        ctx.beginPath(); ctx.moveTo(ix, iy); ctx.lineTo(ix + sw, iy); ctx.stroke();
        ctx.fillStyle = '#c8d6e5';
        ctx.fillText(it.name, ix + sw + gap, iy);
    });
    ctx.restore();
    return true;
}


// ── STATIC PNG EXPORT (current frame, IR + live overlays + watermark) ──
//
// Mirrors the GIF composer's per-frame layout for a single frame, with the
// map area replayed from the live detail map (see _pngLiveOverlays above):
// every overlay that is switched on (model forecasts, radar, microwave,
// recon, sondes, wind radii, rain, ...) lands in the PNG in the same order
// as on screen, with the IR frame drawn from its raw Tb at export scale and
// a prominent TC-ATLAS watermark. The intensity-chart and coastline toggles
// come from the GIF settings panel so the PNG matches animated export.
window.saveCurrentFramePng = function () {
    if (!irMeta || !selectedStorm) { showToast('No storm loaded'); return; }
    var fIdx = irFrameIdx;
    var frameData = irFrames[fIdx];
    // Only require frameData.tb_data when the IR layer is actually
    // visible — a radar-only export shouldn't wait on the IR fetch.
    // (irOverlayVisible defined further down before use; check it
    // inline here.)
    var _irOn = (typeof irOverlayVisible !== 'undefined') && irOverlayVisible;
    if (_irOn && (!frameData || !frameData.tb_data)) {
        showToast('Current frame not loaded yet — wait for the IR overlay');
        return;
    }
    if (!frameData) {
        // Frame metadata still missing — even radar-only needs the
        // frame index to know what time / bounds to draw.
        showToast('No frame data available yet');
        return;
    }

    var btn = document.getElementById('ir-png-btn');
    if (btn) { btn.disabled = true; btn.style.opacity = '0.4'; }
    function release() { if (btn) { btn.disabled = false; btn.style.opacity = ''; } }

    function isCk(id, def) {
        var e = document.getElementById(id);
        return e ? e.checked : def;
    }
    var showIntensity   = isCk('gif-show-intensity', true);
    var showCoastlines  = isCk('gif-show-coastlines', true);
    // Per-layer visibility — the PNG must reflect what's ACTUALLY on
    // the map, not just "everything that exists." Previously the IR
    // layer was drawn unconditionally even when the user had toggled
    // "Hide IR", so a ground-radar-only view exported a bizarre PNG
    // that still showed IR underneath the radar. Every other overlay
    // is replayed from the live map, so it is in the PNG exactly when
    // it is on screen.
    var includeIR       = !!(irOverlayVisible && frameData && frameData.tb_data);
    var includeTrack    = (typeof irTrackVisible === 'undefined') ? true : !!irTrackVisible;

    var irCols = frameData.tb_cols || 200;
    var irRows = frameData.tb_rows || 200;

    // Output sizing: prefer the live map viewport at 2× upscale (WYSIWYG
    // + crisp for sharing). Fall back to full-storm GIF-style sizing if the
    // map isn't available for some reason.
    var EXPORT_SCALE = 2;
    var mapSize = (detailMap && detailMap.getSize) ? detailMap.getSize() : null;
    var viewBounds = (detailMap && detailMap.getBounds) ? detailMap.getBounds() : null;

    var outW, irImageH;
    if (mapSize && mapSize.x > 0 && mapSize.y > 0 && viewBounds) {
        outW     = Math.round(mapSize.x * EXPORT_SCALE);
        irImageH = Math.round(mapSize.y * EXPORT_SCALE);
    } else {
        var s = Math.max(1, Math.floor(480 / Math.max(irCols, irRows)));
        outW     = irCols * s;
        irImageH = irRows * s;
    }
    // Scale header / chrome heights with EXPORT_SCALE for visual balance.
    // H_FOOTER holds the IR colorbar; H_ATTRIB is its own band below so
    // the bottom-left URL attribution doesn't run on top of the "310 K"
    // label and the cold-end of the colorbar gradient.
    var H_HEADER = 24 * EXPORT_SCALE;
    var H_FOOTER = 24 * EXPORT_SCALE;
    var H_ATTRIB = 14 * EXPORT_SCALE;
    var intensityH = showIntensity ? 60 * EXPORT_SCALE : 0;
    var outH = H_HEADER + irImageH + intensityH + H_FOOTER + H_ATTRIB;

    var lut = IR_COLORMAPS[irSelectedColormap] || IR_COLORMAPS['enhanced'];

    var frameMeta = irMeta.frames ? irMeta.frames[fIdx] : null;
    // Frame bounds drive the geo→pixel projection. With a live viewport
    // available, use exactly what's on-screen (WYSIWYG). Otherwise default
    // to the IR data's native bounds for the full-storm fallback.
    var frameBounds;
    if (viewBounds) {
        frameBounds = {
            south: viewBounds.getSouth(),
            north: viewBounds.getNorth(),
            west:  viewBounds.getWest(),
            east:  viewBounds.getEast()
        };
    } else if (irCurrentBounds) {
        frameBounds = {
            south: irCurrentBounds.getSouth(),
            north: irCurrentBounds.getNorth(),
            west:  irCurrentBounds.getWest(),
            east:  irCurrentBounds.getEast()
        };
    } else {
        var fCenterLat = (frameMeta && frameMeta.lat != null) ? frameMeta.lat : (selectedStorm.lmi_lat || 20);
        var fCenterLon = (frameMeta && frameMeta.lon != null) ? frameMeta.lon : (selectedStorm.lmi_lon || -60);
        frameBounds = {
            south: fCenterLat - 10, north: fCenterLat + 10,
            west:  fCenterLon - 10, east:  fCenterLon + 10
        };
    }

    var compCanvas = document.createElement('canvas');
    compCanvas.width = outW; compCanvas.height = outH;
    var compCtx = compCanvas.getContext('2d');
    compCtx.fillStyle = '#0a1628';
    compCtx.fillRect(0, 0, outW, outH);

    var stormLabel = (selectedStorm.name || 'UNNAMED') + ' ' + selectedStorm.year;
    var cat = getIntensityCategory(selectedStorm.peak_wind_kt);
    compCtx.fillStyle = '#c8d6e5';
    compCtx.font = 'bold ' + Math.round(13 * EXPORT_SCALE) + 'px sans-serif';
    compCtx.textBaseline = 'middle';
    compCtx.fillText(stormLabel + ' · ' + cat, 8 * EXPORT_SCALE, H_HEADER / 2);
    var dtStr = frameMeta ? (frameMeta.datetime || '') : '';
    compCtx.font = Math.round(11 * EXPORT_SCALE) + 'px monospace';
    compCtx.fillStyle = '#8899aa';
    var dtLbl = _gaTime(dtStr);
    var dtW = compCtx.measureText(dtLbl).width;
    compCtx.fillText(dtLbl, outW - dtW - 8 * EXPORT_SCALE, H_HEADER / 2);

    // geoToPx is shared by IR, coastlines, every replayed overlay and the
    // storm marker — all draw into the rectangle [0, H_HEADER, outW,
    // irImageH] using the same lat/lon → pixel projection so they stay
    // co-registered. latAt is its inverse in y.
    function geoToPx(lat, lon) {
        var xF = (lon - frameBounds.west) / (frameBounds.east - frameBounds.west);
        var yF = (frameBounds.north - lat) / (frameBounds.north - frameBounds.south);
        return { x: xF * outW, y: H_HEADER + yF * irImageH };
    }
    function latAt(y) {
        return frameBounds.north - (y - H_HEADER) / irImageH * (frameBounds.north - frameBounds.south);
    }

    var MAP_BOTTOM = H_HEADER + irImageH;
    var mapRect = { x: 0, y: H_HEADER, w: outW, h: irImageH };

    // IR base — render LUT'd Tb to its own canvas at native resolution,
    // then draw it onto the composite with geo-aligned destination rect
    // (driven by frameBounds), so zoom-in users get the right sub-region.
    // Gated on includeIR so the user's "Hide IR" toggle is honored —
    // otherwise we'd export a phantom IR layer underneath their
    // radar-only or microwave-only view. Drawn at the IR overlay's slot
    // in the live map's layer order (above the IR context, under vectors).
    var irCanvas = null, irNW = null, irSE = null;
    if (includeIR) {
        var tbArr = decodeTbData(frameData.tb_data);
        irCanvas = document.createElement('canvas');
        irCanvas.width = irCols; irCanvas.height = irRows;
        var irCtx = irCanvas.getContext('2d');
        var imgData = irCtx.createImageData(irCols, irRows);
        var dpx = imgData.data;
        for (var pi = 0; pi < tbArr.length; pi++) {
            var v = tbArr[pi]; var li2 = v * 4; var pp = pi * 4;
            dpx[pp] = lut[li2]; dpx[pp+1] = lut[li2+1]; dpx[pp+2] = lut[li2+2]; dpx[pp+3] = lut[li2+3];
        }
        // Apply the live IR opacity slider so a 40% IR over a 100%
        // radar reads the same in the PNG as on the screen.
        if (typeof irOpacity === 'number' && irOpacity < 1.0) {
            for (var pia = 3; pia < dpx.length; pia += 4) {
                dpx[pia] = Math.round(dpx[pia] * irOpacity);
            }
        }
        irCtx.putImageData(imgData, 0, 0);

        var irBoundsForDraw = irCurrentBounds || L.latLngBounds(
            L.latLng(frameBounds.south, frameBounds.west),
            L.latLng(frameBounds.north, frameBounds.east)
        );
        irNW = geoToPx(irBoundsForDraw.getNorth(), irBoundsForDraw.getWest());
        irSE = geoToPx(irBoundsForDraw.getSouth(), irBoundsForDraw.getEast());
    }
    function drawIR(ctx) {
        ctx.imageSmoothingEnabled = false;
        ctx.drawImage(irCanvas, irNW.x, irNW.y, irSE.x - irNW.x, irSE.y - irNW.y);
    }

    // Coastlines — two-pass halo stroke so the line reads on both dark
    // open-ocean Tb (warm gray/black in the enhanced colormap) AND on
    // light cold-cloud regions (white/pink in the same colormap). A
    // single light-only stroke disappears against white cloud tops; a
    // dark halo + light core stays visible everywhere.
    var _cstPaths = [];
    if (showCoastlines && _coastlineGeoJSON && _coastlineGeoJSON.features) {
        var bS = frameBounds.south, bN = frameBounds.north;
        var bWest = frameBounds.west, bEast = frameBounds.east;
        // Pre-build the visible coastline paths once so we can stroke
        // them twice (halo + core) without re-traversing the GeoJSON.
        for (var fii = 0; fii < _coastlineGeoJSON.features.length; fii++) {
            var geom = _coastlineGeoJSON.features[fii].geometry;
            if (!geom) continue;
            var coordSets = geom.type === 'MultiLineString' ? geom.coordinates : [geom.coordinates];
            for (var si = 0; si < coordSets.length; si++) {
                var coords = coordSets[si];
                if (!coords || coords.length < 2) continue;
                var anyIn = false;
                for (var cci = 0; cci < coords.length; cci++) {
                    var clon = coords[cci][0], clat = coords[cci][1];
                    if (clat >= bS - 2 && clat <= bN + 2 && clon >= bWest - 2 && clon <= bEast + 2) {
                        anyIn = true; break;
                    }
                }
                if (!anyIn) continue;
                _cstPaths.push(coords);
            }
        }
    }
    function drawCoastlines(ctx) {
        function strokePaths() {
            for (var pi3 = 0; pi3 < _cstPaths.length; pi3++) {
                var pCoords = _cstPaths[pi3];
                ctx.beginPath();
                var started = false;
                for (var ci2 = 0; ci2 < pCoords.length; ci2++) {
                    var pp2 = geoToPx(pCoords[ci2][1], pCoords[ci2][0]);
                    if (pp2.x < -20 || pp2.x > outW + 20 || pp2.y < H_HEADER - 20 || pp2.y > MAP_BOTTOM + 20) {
                        started = false; continue;
                    }
                    if (!started) { ctx.moveTo(pp2.x, pp2.y); started = true; }
                    else ctx.lineTo(pp2.x, pp2.y);
                }
                ctx.stroke();
            }
        }
        // Halo (dark, slightly thicker) → core (light, thinner). Round
        // line-join so the halo doesn't create sharp corners at vertex
        // angles in jagged coastlines.
        ctx.lineJoin = 'round';
        ctx.lineCap = 'round';
        ctx.strokeStyle = 'rgba(0,0,0,0.7)';
        ctx.lineWidth = 2.2 * EXPORT_SCALE;
        strokePaths();
        ctx.strokeStyle = 'rgba(255,255,255,0.9)';
        ctx.lineWidth = 1.0 * EXPORT_SCALE;
        strokePaths();
    }

    // Everything on the live map, back to front, with the IR frame and the
    // coastlines (drawn here, at export resolution) slotted where their
    // live layers sit. The position marker is left out: the PNG draws its
    // own high-contrast ring for the current fix below.
    var coastLayer = detailMap ? detailMap._gaCoastLayer : null;
    var builtins = [];
    if (includeIR) builtins.push({ id: irOverlayLayer && irOverlayLayer._id, z: 350, draw: drawIR });
    if (_cstPaths.length) builtins.push({ id: coastLayer && coastLayer._id + '-l', z: 450, draw: drawCoastlines });
    var live;
    try {
        live = _pngLiveOverlays(detailMap, {
            geoToPx: geoToPx, latAt: latAt, rect: mapRect, bounds: frameBounds, scale: EXPORT_SCALE,
            skip: [irOverlayLayer, coastLayer, irPositionMarker], builtins: builtins
        });
    } catch (e) {
        // A replay failure must not cost the user the export: fall back to
        // IR + coastlines, as before overlays were replayed.
        console.warn('PNG export: live overlay replay failed', e);
        live = { ops: builtins.map(function (b) { return { key: b.z, draw: b.draw }; }), ready: Promise.resolve() };
    }

    // Intensity chart
    if (showIntensity) {
        var track = allTracks[selectedStorm.sid] || [];
        var firstMs = (irMeta.frames && irMeta.frames[0]) ? _parseUtcMs(irMeta.frames[0].datetime) : 0;
        var lastMs  = (irMeta.frames && irMeta.frames[irMeta.frames.length - 1]) ? _parseUtcMs(irMeta.frames[irMeta.frames.length - 1].datetime) : 1;
        var spanMs = Math.max(1, lastMs - firstMs);
        var intensityPts = [];
        var maxW = 0;
        for (var ti = 0; ti < track.length; ti++) {
            var tp = track[ti];
            if (!tp.t) continue;
            var tMs = _parseUtcMs(tp.t);
            if (tMs < firstMs || tMs > lastMs) continue;
            intensityPts.push({ frac: (tMs - firstMs) / spanMs, w: tp.w });
            if (tp.w != null && tp.w > maxW) maxW = tp.w;
        }
        if (maxW < 40) maxW = 80;
        var chartY = MAP_BOTTOM, chartX = 4 * EXPORT_SCALE, chartW = outW - 8 * EXPORT_SCALE;
        compCtx.fillStyle = 'rgba(10,22,40,0.9)';
        compCtx.fillRect(chartX, chartY, chartW, intensityH);
        compCtx.strokeStyle = 'rgba(15, 22, 35, 0.08)';
        compCtx.lineWidth = 0.5 * EXPORT_SCALE;
        compCtx.strokeRect(chartX, chartY, chartW, intensityH);
        if (intensityPts.length > 1) {
            compCtx.beginPath();
            compCtx.strokeStyle = '#ff6b6b';
            compCtx.lineWidth = 1.5 * EXPORT_SCALE;
            var first = true;
            for (var ip = 0; ip < intensityPts.length; ip++) {
                var ipt = intensityPts[ip];
                if (ipt.w == null) continue;
                var pxC = chartX + ipt.frac * chartW;
                var pyC = chartY + intensityH - 2 * EXPORT_SCALE - (ipt.w / maxW) * (intensityH - 4 * EXPORT_SCALE);
                if (first) { compCtx.moveTo(pxC, pyC); first = false; }
                else compCtx.lineTo(pxC, pyC);
            }
            compCtx.stroke();
        }
        var fMs = frameMeta ? _parseUtcMs(frameMeta.datetime) : 0;
        var currentFrac = Math.max(0, Math.min(1, (fMs - firstMs) / spanMs));
        var markerX = chartX + currentFrac * chartW;
        compCtx.strokeStyle = 'rgba(0,180,255,0.7)';
        compCtx.lineWidth = 1 * EXPORT_SCALE;
        compCtx.setLineDash([2 * EXPORT_SCALE, 2 * EXPORT_SCALE]);
        compCtx.beginPath(); compCtx.moveTo(markerX, chartY); compCtx.lineTo(markerX, chartY + intensityH); compCtx.stroke();
        compCtx.setLineDash([]);
        compCtx.font = Math.round(7 * EXPORT_SCALE) + 'px sans-serif';
        compCtx.fillStyle = 'rgba(150,170,190,0.5)';
        compCtx.textBaseline = 'top';
        compCtx.fillText('Wind (kt)', chartX + 2 * EXPORT_SCALE, chartY + 1 * EXPORT_SCALE);
    }

    // IR colorbar in footer — only show when the IR layer is actually
    // visible. Without this, a radar-only export would still carry the
    // IR colorbar at the bottom, confusing the viewer about what
    // they're looking at.
    if (includeIR) {
        var cbarLut = lut;
        var cbarCanvas = document.createElement('canvas');
        cbarCanvas.width = 255; cbarCanvas.height = 1;
        var cbarCtx = cbarCanvas.getContext('2d');
        var cbarImg = cbarCtx.createImageData(255, 1);
        for (var cx = 0; cx < 255; cx++) {
            var cval = 255 - cx; var cli = cval * 4; var cpi = cx * 4;
            cbarImg.data[cpi] = cbarLut[cli]; cbarImg.data[cpi+1] = cbarLut[cli+1];
            cbarImg.data[cpi+2] = cbarLut[cli+2]; cbarImg.data[cpi+3] = 255;
        }
        cbarCtx.putImageData(cbarImg, 0, 0);
        var footerY = MAP_BOTTOM + intensityH;
        var cbarY = footerY + 2 * EXPORT_SCALE;
        var cbarX2 = 30 * EXPORT_SCALE;
        var cbarW = outW - 60 * EXPORT_SCALE;
        compCtx.drawImage(cbarCanvas, cbarX2, cbarY, cbarW, 8 * EXPORT_SCALE);
        compCtx.font = Math.round(9 * EXPORT_SCALE) + 'px sans-serif';
        compCtx.fillStyle = '#6b7d8e';
        compCtx.textBaseline = 'top';
        compCtx.fillText('310 K', cbarX2, cbarY + 10 * EXPORT_SCALE);
        var midW2 = compCtx.measureText('240').width;
        compCtx.fillText('240', cbarX2 + cbarW / 2 - midW2 / 2, cbarY + 10 * EXPORT_SCALE);
        compCtx.fillText('170 K', cbarX2 + cbarW - compCtx.measureText('170 K').width, cbarY + 10 * EXPORT_SCALE);
    }

    function _drawMapArea() {
        compCtx.save();
        compCtx.beginPath();
        compCtx.rect(mapRect.x, mapRect.y, mapRect.w, mapRect.h);
        compCtx.clip();
        live.ops.forEach(function (op) {
            if (!op.draw) return;   // an image overlay that didn't load
            compCtx.save();
            try { op.draw(compCtx); } catch (e) { console.warn('PNG export: a layer failed to draw', e); }
            compCtx.restore();
        });

        // Best-track marker — gated on irTrackVisible so the "Hide track"
        // toggle is honored.
        if (includeTrack && frameMeta && frameMeta.lat != null) {
            var sp = geoToPx(frameMeta.lat, frameMeta.lon);
            if (sp.y >= H_HEADER && sp.y <= MAP_BOTTOM && sp.x >= 0 && sp.x <= outW) {
                compCtx.beginPath();
                compCtx.arc(sp.x, sp.y, 3 * EXPORT_SCALE, 0, Math.PI * 2);
                compCtx.strokeStyle = '#ffffff';
                compCtx.lineWidth = 1.5 * EXPORT_SCALE;
                compCtx.stroke();
            }
        }
        compCtx.restore();
        return _pngModelLegend(compCtx, mapRect, EXPORT_SCALE);
    }

    function _finishAndDownload(withModels) {
        // Prominent watermark pill bottom-right of IR area
        var fontPx = Math.round(11 * EXPORT_SCALE);
        compCtx.font = 'bold ' + fontPx + 'px sans-serif';
        compCtx.textBaseline = 'bottom';
        var wm = 'TC-ATLAS';
        var wmW = compCtx.measureText(wm).width;
        var wmPad = 6 * EXPORT_SCALE;
        var wmX = outW - wmW - wmPad - 4 * EXPORT_SCALE;
        var wmY = MAP_BOTTOM - 4 * EXPORT_SCALE;
        compCtx.fillStyle = 'rgba(10,22,40,0.55)';
        compCtx.fillRect(wmX - wmPad, wmY - (fontPx + 2), wmW + 2 * wmPad, fontPx + 5);
        compCtx.fillStyle = 'rgba(255,255,255,0.92)';
        compCtx.fillText(wm, wmX, wmY);

        // Small bottom-left attribution
        compCtx.font = Math.round(9 * EXPORT_SCALE) + 'px sans-serif';
        compCtx.fillStyle = 'rgba(100,120,140,0.6)';
        compCtx.textBaseline = 'bottom';
        compCtx.fillText('tcatlas.org', 4 * EXPORT_SCALE, outH - 4 * EXPORT_SCALE);

        compCanvas.toBlob(function (blob) {
            if (!blob) {
                showToast('PNG export failed');
                release();
                return;
            }
            var name = (selectedStorm.name || 'UNNAMED').replace(/\s+/g, '_');
            var safeDt = (dtStr || 'frame').replace(/[^0-9A-Za-z_-]/g, '');
            var filename = 'TC-ATLAS_' + name + '_' + selectedStorm.year + '_' + safeDt + '.png';
            TCExport.save(blob, filename);
            showToast('PNG saved: ' + filename);
            _ga('ga_export_png', {
                sid: selectedStorm.sid, storm_name: selectedStorm.name,
                cmap: irSelectedColormap,
                with_radar: !!(_gaNexradVisible && _gaNexradMapOverlay),
                with_mw: !!(typeof _gaMwVisible !== 'undefined' && _gaMwVisible),
                with_models: !!withModels,
                size_bytes: blob.size
            });
            release();
        }, 'image/png');
    }

    // Image overlays decode asynchronously; don't let one slow or stuck
    // image hold the export hostage (it is simply left out).
    var timeout = new Promise(function (resolve) { setTimeout(resolve, 8000); });
    Promise.race([live.ready, timeout]).then(function () {
        _finishAndDownload(_drawMapArea());
    }).catch(function (e) {
        console.error('PNG export failed', e);
        showToast('PNG export failed');
        release();
    });
};


// ═══════════════════════════════════════════════════════════════
// ── SIDE-BY-SIDE IR COMPARISON ────────────────────────────────
// ═══════════════════════════════════════════════════════════════

var _cmpIR = {
    left:  { map: null, storm: null, meta: null, frames: [], idx: 0, overlay: null, playing: false, timer: null, lastTick: 0 },
    right: { map: null, storm: null, meta: null, frames: [], idx: 0, overlay: null, playing: false, timer: null, lastTick: 0 },
    sync: false,
    cmap: 'claude-ir',
    speed: 750
};

/**
 * Initialize the compare IR section whenever storms are added to compare.
 * Auto-assigns the first two compare storms to left and right viewers.
 */
function initCompareIR() {
    var wrap = document.getElementById('compare-ir-wrap');
    if (!wrap) return;
    if (compareStorms.length < 2) {
        wrap.style.display = 'none';
        return;
    }
    wrap.style.display = '';

    // Init maps if needed
    if (!_cmpIR.left.map) {
        _cmpIR.left.map = L.map('compare-ir-map-left', {
            zoomControl: true,
            attributionControl: false,
            minZoom: 2, maxZoom: 10,
            scrollWheelZoom: true
        }).setView([20, -60], 4);
        L.tileLayer('https://{s}.basemaps.cartocdn.com/light_nolabels/{z}/{x}/{y}{r}.png', {
            maxZoom: 18
        }).addTo(_cmpIR.left.map);
        _cmpIR.left.map.createPane('coastlines');
        _cmpIR.left.map.getPane('coastlines').style.zIndex = 450;
        _cmpIR.left.map.getPane('coastlines').style.pointerEvents = 'none';
        _loadCoastlineOverlay(_cmpIR.left.map);
        _attachCompareIRHover('left');
    }
    if (!_cmpIR.right.map) {
        _cmpIR.right.map = L.map('compare-ir-map-right', {
            zoomControl: true,
            attributionControl: false,
            minZoom: 2, maxZoom: 10,
            scrollWheelZoom: true
        }).setView([20, -60], 4);
        L.tileLayer('https://{s}.basemaps.cartocdn.com/light_nolabels/{z}/{x}/{y}{r}.png', {
            maxZoom: 18
        }).addTo(_cmpIR.right.map);
        _cmpIR.right.map.createPane('coastlines');
        _cmpIR.right.map.getPane('coastlines').style.zIndex = 450;
        _cmpIR.right.map.getPane('coastlines').style.pointerEvents = 'none';
        _loadCoastlineOverlay(_cmpIR.right.map);
        _attachCompareIRHover('right');
    }

    // Invalidate map sizes after display
    setTimeout(function () {
        _cmpIR.left.map.invalidateSize();
        _cmpIR.right.map.invalidateSize();
    }, 150);

    // Assign storms
    var s1 = compareStorms[0];
    var s2 = compareStorms[1];

    if (!_cmpIR.left.storm || _cmpIR.left.storm.sid !== s1.sid) {
        _loadCompareIRStorm('left', s1);
    }
    if (!_cmpIR.right.storm || _cmpIR.right.storm.sid !== s2.sid) {
        _loadCompareIRStorm('right', s2);
    }

    // Render colorbar
    _renderCompareColorbar();
}

function _renderCompareColorbar() {
    var canvas = document.getElementById('compare-ir-colorbar');
    if (!canvas) return;
    var lut = IR_COLORMAPS[_cmpIR.cmap] || IR_COLORMAPS['enhanced'];
    canvas.width = 255;
    canvas.height = 1;
    var ctx = canvas.getContext('2d');
    var imgData = ctx.createImageData(255, 1);
    var px = imgData.data;
    for (var x = 0; x < 255; x++) {
        var val = 255 - x;
        var li = val * 4;
        var pi = x * 4;
        px[pi] = lut[li]; px[pi+1] = lut[li+1]; px[pi+2] = lut[li+2]; px[pi+3] = 255;
    }
    ctx.putImageData(imgData, 0, 0);
}

/**
 * Load IR metadata + first frame for one side of the comparison.
 */
function _loadCompareIRStorm(side, storm) {
    var s = _cmpIR[side];
    s.storm = storm;
    s.meta = null;
    s.frames = [];
    s.idx = 0;
    if (s.timer) { cancelAnimationFrame(s.timer); s.timer = null; s.playing = false; }
    if (s.overlay && s.map) { s.map.removeLayer(s.overlay); s.overlay = null; }

    var label = document.getElementById('compare-ir-' + side + '-label');
    if (label) {
        var cat = getIntensityCategory(storm.peak_wind_kt);
        var color = getIntensityColor(storm.peak_wind_kt);
        label.innerHTML = '<span style="color:' + color + ';font-weight:600;">' +
            (storm.name || 'UNNAMED') + '</span> ' + seasonLabel(storm) + ' <span style="font-size:0.7rem;color:' + color + ';">' + cat + '</span>';
    }

    // Build metadata URL
    var track = allTracks[storm.sid] || [];
    var trackParam = track.length > 0 ? '&track=' + encodeURIComponent(JSON.stringify(track)) : '';
    var lonParam = storm.lmi_lon != null ? '&storm_lon=' + storm.lmi_lon : '';
    var metaUrl = API_BASE + '/global/ir/meta?sid=' + encodeURIComponent(storm.sid) + trackParam + lonParam;

    var dtEl = document.getElementById('compare-ir-dt-' + side);
    if (dtEl) dtEl.textContent = 'Loading...';

    fetch(metaUrl)
        .then(function (r) { if (!r.ok) throw new Error('No IR data'); return r.json(); })
        .then(function (meta) {
            if (!meta.available || meta.n_frames === 0) {
                if (dtEl) dtEl.textContent = 'No IR data available';
                return;
            }
            s.meta = meta;
            var slider = document.getElementById('compare-ir-slider-' + side);
            if (slider) { slider.max = meta.n_frames - 1; slider.value = 0; }

            // Center map on storm LMI position
            var lat = storm.lmi_lat || 20;
            var lon = storm.lmi_lon || -60;
            s.map.setView([lat, lon], 5);

            // Load first frame
            _loadCompareIRFrame(side, 0);
        })
        .catch(function (e) {
            if (dtEl) dtEl.textContent = 'IR unavailable';
            console.warn('Compare IR load failed for ' + storm.sid, e);
        });
}

function _loadCompareIRFrame(side, idx) {
    var s = _cmpIR[side];
    if (!s.meta || !s.storm) return;

    // Check cache
    if (s.frames[idx]) {
        _displayCompareIR(side, s.frames[idx]);
        _updateCompareIRMeta(side, idx);
        return;
    }

    var source = s.meta.source || 'hursat';
    var irCacheVer = 'v5';
    var frameUrl;

    if ((source === 'mergir' || source === 'gridsat') && s.meta.frames && s.meta.frames[idx]) {
        var fi = s.meta.frames[idx];
        frameUrl = API_BASE + '/global/ir/frame?sid=' + encodeURIComponent(s.storm.sid) +
            '&frame_idx=' + idx + '&lat=' + fi.lat + '&lon=' + fi.lon + '&_v=' + irCacheVer;
    } else {
        frameUrl = API_BASE + '/global/hursat/frame?sid=' + encodeURIComponent(s.storm.sid) +
            '&frame_idx=' + idx + '&_v=' + irCacheVer;
    }

    fetch(frameUrl)
        .then(function (r) { if (!r.ok) throw new Error('Frame unavailable'); return r.json(); })
        .then(function (data) {
            s.frames[idx] = data;
            if (s.idx === idx) {
                _displayCompareIR(side, data);
            }
            _updateCompareIRMeta(side, idx);
        })
        .catch(function () {
            var dtEl = document.getElementById('compare-ir-dt-' + side);
            if (dtEl) dtEl.textContent = 'Frame ' + (idx + 1) + ' unavailable';
        });
}

function _displayCompareIR(side, data) {
    var s = _cmpIR[side];
    if (!s.map || !data) return;

    var bounds = data.bounds;
    if (!bounds) {
        var lat = s.storm.lmi_lat || 20;
        var lon = s.storm.lmi_lon || -60;
        bounds = { south: lat - 10, north: lat + 10, west: lon - 10, east: lon + 10 };
    }
    var imageBounds = L.latLngBounds([bounds.south, bounds.west], [bounds.north, bounds.east]);

    var imageURI;
    if (data.tb_data) {
        var tbArr = decodeTbData(data.tb_data);
        imageURI = renderTbToDataURI(tbArr, data.tb_rows, data.tb_cols, _cmpIR.cmap, bounds.south, bounds.north);
        // Store Tb data for hover display + radial profiles
        s.tbData = tbArr;
        s.tbRows = data.tb_rows;
        s.tbCols = data.tb_cols;
        s.tbBounds = imageBounds;
        s.tbVmin = data.tb_vmin || 170;
        s.tbVmax = data.tb_vmax || 310;
    } else if (data.frame) {
        imageURI = data.frame;
        s.tbData = null;
    } else {
        return;
    }

    if (s.overlay) { try { s.map.removeLayer(s.overlay); } catch (e) {} }
    s.overlay = L.imageOverlay(imageURI, imageBounds, {
        opacity: 0.8,
        interactive: false,
        className: 'ir-overlay-image'
    }).addTo(s.map);

    // Pan map to follow storm center
    s.map.panTo(imageBounds.getCenter(), { animate: false });
}

/**
 * Attach Tb hover display to a compare IR map.
 */
function _attachCompareIRHover(side) {
    var s = _cmpIR[side];
    if (!s.map) return;

    s.tooltip = L.popup({
        closeButton: false, autoPan: false, autoClose: false,
        className: 'ir-tb-tooltip', offset: [12, -12]
    });

    var throttled = false;
    s.map.on('mousemove', function (e) {
        if (throttled) return;
        throttled = true;
        setTimeout(function () { throttled = false; }, 50);

        if (!s.tbData || !s.tbBounds) {
            if (s.tooltip && s.map.hasLayer(s.tooltip)) s.map.closePopup(s.tooltip);
            return;
        }

        var lat = e.latlng.lat;
        var lng = e.latlng.lng;
        var b = s.tbBounds;

        if (lat < b.getSouth() || lat > b.getNorth() ||
            lng < b.getWest() || lng > b.getEast()) {
            if (s.tooltip && s.map.hasLayer(s.tooltip)) s.map.closePopup(s.tooltip);
            return;
        }

        // Equirectangular grid lookup — Tb data has uniform lat spacing,
        // NOT Mercator. Use geographic lat directly (same as main viewer).
        var nRows = s.tbRows, nCols = s.tbCols;
        if (!nRows || !nCols) return;

        var fracY = (b.getNorth() - lat) / (b.getNorth() - b.getSouth());
        var fracX = (lng - b.getWest()) / (b.getEast() - b.getWest());
        var row = Math.min(Math.floor(fracY * nRows), nRows - 1);
        var col = Math.min(Math.floor(fracX * nCols), nCols - 1);

        var rawVal = s.tbData[row * nCols + col];
        if (rawVal === 0) {
            if (s.tooltip && s.map.hasLayer(s.tooltip)) s.map.closePopup(s.tooltip);
            return;
        }

        var tbK = 170.0 + (rawVal - 1) * (310.0 - 170.0) / 254.0;
        var tbC = (tbK - 273.15).toFixed(1);
        var html = '<span class="ir-tb-val">' + tbC + ' °C</span>' +
                   '<span class="ir-tb-sep"> / </span>' +
                   '<span class="ir-tb-val">' + tbK.toFixed(1) + ' K</span>';

        s.tooltip.setLatLng(e.latlng).setContent(html);
        if (!s.map.hasLayer(s.tooltip)) s.tooltip.openOn(s.map);
    });

    s.map.on('mouseout', function () {
        if (s.tooltip && s.map.hasLayer(s.tooltip)) s.map.closePopup(s.tooltip);
    });
}

function _updateCompareIRMeta(side, idx) {
    var s = _cmpIR[side];
    var dtEl = document.getElementById('compare-ir-dt-' + side);
    var slider = document.getElementById('compare-ir-slider-' + side);
    var intensityEl = document.getElementById('compare-ir-intensity-' + side);
    if (slider) slider.value = idx;

    var dtStr = '';
    if (s.meta && s.meta.frames && s.meta.frames[idx]) {
        dtStr = s.meta.frames[idx].datetime || '';
    }
    if (dtEl) dtEl.textContent = dtStr ? _gaTime(dtStr) : ('Frame ' + (idx + 1) + ' / ' + (s.meta ? s.meta.n_frames : '?'));

    // Look up intensity at this frame time from track data
    if (intensityEl && s.storm && dtStr) {
        var track = allTracks[s.storm.sid] || [];
        var pt = findTrackPointAtTime(track, dtStr);
        if (pt && (pt.w != null || pt.p != null)) {
            var windStr = pt.w != null ? '<span class="cmp-wind">' + pt.w + ' kt</span>' : '';
            var presStr = pt.p != null ? '<span class="cmp-pres">' + pt.p + ' hPa</span>' : '';
            var cat = pt.w != null ? getIntensityCategory(pt.w) : '';
            var color = pt.w != null ? getIntensityColor(pt.w) : '#8899aa';
            var catStr = cat ? '<span class="cmp-cat" style="color:' + color + ';border:1px solid ' + color + ';">' + cat + '</span>' : '';
            intensityEl.innerHTML = windStr + presStr + catStr;
        } else {
            intensityEl.innerHTML = '';
        }
    } else if (intensityEl) {
        intensityEl.innerHTML = '';
    }

    // Sync Hovmöller marker and radial profile
    _updateCompareHovMarker(side, dtStr);
    _updateCompareRadialProfile();
}

/**
 * Find the frame index closest to peak intensity for a compare-IR side.
 */
function _findPeakFrameIdx(side) {
    var s = _cmpIR[side];
    if (!s.meta || !s.meta.frames || !s.storm) return 0;
    var track = allTracks[s.storm.sid] || [];
    if (!track.length) return 0;

    var bestIdx = 0;
    var bestWind = -1;
    for (var i = 0; i < s.meta.n_frames; i++) {
        var frameDt = s.meta.frames[i] ? s.meta.frames[i].datetime : null;
        if (!frameDt) continue;
        var pt = findTrackPointAtTime(track, frameDt);
        if (pt && pt.w != null && pt.w > bestWind) {
            bestWind = pt.w;
            bestIdx = i;
        }
    }
    return bestIdx;
}

/**
 * Jump one side to its peak intensity frame.
 */
window.jumpCompareIRToPeak = function (side) {
    var peakIdx = _findPeakFrameIdx(side);
    var s = _cmpIR[side];
    s.idx = peakIdx;
    _loadCompareIRFrame(side, peakIdx);
};

/**
 * Jump both sides to their respective peak intensity frames.
 */
window.jumpBothToPeak = function () {
    jumpCompareIRToPeak('left');
    jumpCompareIRToPeak('right');
    showToast('Jumped both storms to peak intensity');
};

window.seekCompareIR = function (side, val) {
    var s = _cmpIR[side];
    s.idx = parseInt(val);
    _loadCompareIRFrame(side, s.idx);

    // Sync: seek other side to same relative position
    if (_cmpIR.sync) {
        var other = side === 'left' ? 'right' : 'left';
        var os = _cmpIR[other];
        if (os.meta && os.meta.n_frames) {
            var ratio = s.idx / Math.max(1, (s.meta.n_frames - 1));
            os.idx = Math.round(ratio * (os.meta.n_frames - 1));
            _loadCompareIRFrame(other, os.idx);
        }
    }
};

window.stepCompareIR = function (side, delta) {
    var s = _cmpIR[side];
    if (!s.meta) return;
    var newIdx = s.idx + delta;
    if (newIdx < 0) newIdx = s.meta.n_frames - 1;
    if (newIdx >= s.meta.n_frames) newIdx = 0;
    s.idx = newIdx;
    _loadCompareIRFrame(side, s.idx);

    if (_cmpIR.sync) {
        var other = side === 'left' ? 'right' : 'left';
        stepCompareIR(other, delta);
    }
};

/** rAF tick for compare IR playback on a given side */
function _cmpIRTick(side) {
    return function tick(ts) {
        var s = _cmpIR[side];
        if (!s.playing) return;
        if (ts - s.lastTick >= _cmpIR.speed) {
            s.lastTick = ts;
            stepCompareIR(side, 1);
        }
        s.timer = requestAnimationFrame(tick);
    };
}

window.toggleCompareIRPlay = function (side) {
    var s = _cmpIR[side];
    if (s.playing) {
        cancelAnimationFrame(s.timer); s.timer = null; s.playing = false;
        var btn = document.getElementById('compare-ir-play-' + side);
        if (btn) btn.innerHTML = '&#9654;&#xFE0E; Play';
        if (_cmpIR.sync) {
            var other = side === 'left' ? 'right' : 'left';
            var os = _cmpIR[other];
            if (os.playing) { cancelAnimationFrame(os.timer); os.timer = null; os.playing = false; }
            var obtn = document.getElementById('compare-ir-play-' + other);
            if (obtn) obtn.innerHTML = '&#9654;&#xFE0E; Play';
        }
    } else {
        s.playing = true;
        s.lastTick = 0;
        var btn2 = document.getElementById('compare-ir-play-' + side);
        if (btn2) btn2.innerHTML = '&#9632; Stop';
        s.timer = requestAnimationFrame(_cmpIRTick(side));

        if (_cmpIR.sync) {
            var other2 = side === 'left' ? 'right' : 'left';
            var os2 = _cmpIR[other2];
            os2.playing = true;
            os2.lastTick = 0;
            var obtn2 = document.getElementById('compare-ir-play-' + other2);
            if (obtn2) obtn2.innerHTML = '&#9632; Stop';
            os2.timer = requestAnimationFrame(_cmpIRTick(other2));
        }
    }
};

window.toggleCompareIRSync = function () {
    _cmpIR.sync = !_cmpIR.sync;
    var btn = document.getElementById('compare-ir-sync-btn');
    if (btn) {
        btn.classList.toggle('active', _cmpIR.sync);
        btn.style.background = _cmpIR.sync ? 'rgba(0, 180, 255, 0.25)' : '';
    }
    if (_cmpIR.sync) showToast('IR playback synced');
};

window.setCompareIRColormap = function (name) {
    if (!IR_COLORMAPS[name]) return;
    _cmpIR.cmap = name;
    _renderCompareColorbar();
    // Update button active states
    document.querySelectorAll('.compare-ir-cmap-btn').forEach(function (btn) {
        btn.classList.toggle('active', btn.getAttribute('data-cmap') === name);
    });
    // Re-render both sides with new colormap
    ['left', 'right'].forEach(function (side) {
        var s = _cmpIR[side];
        if (s.frames[s.idx]) {
            _displayCompareIR(side, s.frames[s.idx]);
        }
        // Re-render Hovmöller with new colorscale
        if (_cmpHovVisible && s.storm && _cmpHovCache[s.storm.sid]) {
            _renderCompareHov(side, _cmpHovCache[s.storm.sid]);
        }
    });
};

// ── Compare Hovmöller Diagrams ──────────────────────────────

var _cmpHovCache = {};       // SID → hovmoller response
var _cmpHovVisible = false;
var _cmpRadialVisible = false;

window.toggleCompareHovmoller = function () {
    var grid = document.getElementById('compare-hov-grid');
    var btn = document.getElementById('compare-hov-btn');
    if (!grid) return;

    _cmpHovVisible = !_cmpHovVisible;
    grid.style.display = _cmpHovVisible ? '' : 'none';
    if (btn) btn.style.background = _cmpHovVisible ? 'rgba(0,229,255,0.2)' : '';

    if (_cmpHovVisible) {
        ['left', 'right'].forEach(function (side) {
            var s = _cmpIR[side];
            if (s.storm) _fetchCompareHov(side, s.storm);
        });
    }
};

window.toggleCompareRadial = function () {
    var wrap = document.getElementById('compare-radial-wrap');
    var btn = document.getElementById('compare-radial-btn');
    if (!wrap) return;

    _cmpRadialVisible = !_cmpRadialVisible;
    wrap.style.display = _cmpRadialVisible ? '' : 'none';
    if (btn) btn.style.background = _cmpRadialVisible ? 'rgba(167,139,250,0.2)' : '';

    if (_cmpRadialVisible) {
        _updateCompareRadialProfile();
    }
};

function _fetchCompareHov(side, storm) {
    var sid = storm.sid;
    // Use cache if available
    if (_cmpHovCache[sid]) {
        _renderCompareHov(side, _cmpHovCache[sid]);
        return;
    }

    var track = allTracks[sid] || [];
    if (track.length < 2) return;

    var div = document.getElementById('compare-hov-' + side);
    var nFrames = Math.ceil(track.length / 2) || '?';
    if (div) div.innerHTML = '<div style="color:#64748b;font-size:11px;padding:20px;text-align:center;">Loading Hovmöller (~' + nFrames + ' frames)…</div>';

    var trackData = track.map(function (pt) {
        return { t: pt.t, la: pt.la, lo: pt.lo, w: pt.w, p: pt.p };
    });

    var url = API_BASE + '/global/ir/hovmoller?sid=' + encodeURIComponent(sid) +
        '&storm_lon=' + (storm.lmi_lon || storm.genesis_lon || 0);

    fetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(trackData)
    })
        .then(function (r) {
            if (!r.ok) throw new Error('HTTP ' + r.status);
            return r.json();
        })
        .then(function (data) {
            if (!data || !data.profiles) throw new Error('No result');
            _cmpHovCache[sid] = data;
            if (_cmpHovVisible && _cmpIR[side].storm && _cmpIR[side].storm.sid === sid) {
                _renderCompareHov(side, data);
            }
        })
        .catch(function (err) {
            console.warn('[Compare] Hovmöller fetch failed for ' + sid + ':', err.message);
            if (div) div.innerHTML = '<div style="color:#f87171;font-size:11px;padding:20px;text-align:center;">Hovmöller unavailable</div>';
        });
}

function _renderCompareHov(side, data) {
    var div = document.getElementById('compare-hov-' + side);
    if (!div || !data || !data.times || data.times.length < 2) return;

    // Dynamic height (same px-per-hour as storm detail)
    var PX_PER_HOUR = 4;
    var MIN_HEIGHT = 200;
    var t0 = new Date(data.times[0]).getTime();
    var t1 = new Date(data.times[data.times.length - 1]).getTime();
    var durationHours = Math.max(24, (t1 - t0) / 3600000);
    var chartHeight = Math.max(MIN_HEIGHT, Math.round(durationHours * PX_PER_HOUR));
    div.style.height = chartHeight + 'px';

    var cMin = -100, cMax = 40;
    var colorscale = _buildHovColorscale(_cmpIR.cmap || irSelectedColormap);

    var heatmapTrace = {
        x: data.radii,
        y: data.times,
        z: data.profiles,
        type: 'heatmap',
        colorscale: colorscale,
        zmin: cMin, zmax: cMax,
        connectgaps: false,
        hovertemplate: '%{y|' + TCTime.plotly.utcYear + '}<br>r = %{x} km<br>Tb = %{z:.1f} °C<extra></extra>',
        showscale: false
    };

    var traces = [heatmapTrace];

    // Wind overlay
    if (data.winds && data.winds.length === data.times.length) {
        traces.push({
            x: data.winds,
            y: data.times,
            type: 'scatter', mode: 'lines',
            line: { color: 'rgba(15, 22, 35,0.6)', width: 1.2, dash: 'dot' },
            xaxis: 'x2',
            hovertemplate: '%{y|' + TCTime.plotly.utcYear + '}<br>Vmax = %{x} kt<extra></extra>',
            showlegend: false
        });
    }

    // Frame marker
    var shapes = [];
    var s = _cmpIR[side];
    if (s.meta && s.meta.frames && s.meta.frames[s.idx]) {
        var dt = s.meta.frames[s.idx].datetime;
        if (dt) {
            shapes.push({
                type: 'line', yref: 'y', xref: 'paper',
                y0: dt, y1: dt, x0: 0, x1: 1,
                line: { color: 'rgba(255,200,50,0.8)', width: 1.5 }
            });
        }
    }

    var stormName = s.storm ? (s.storm.name || 'Storm') : side;

    var layout = {
        paper_bgcolor: 'rgba(0,0,0,0)',
        plot_bgcolor: 'rgba(0,0,0,0)',
        font: { family: 'DM Sans, sans-serif', color: '#5b6573', size: 9 },
        margin: { t: 22, r: 8, b: 30, l: 80 },
        title: { text: stormName, font: { size: 10, color: '#5b6573' }, x: 0.5, y: 0.99 },
        xaxis: {
            title: { text: 'Radius (km)', font: { size: 8 } },
            tickfont: { size: 7 },
            gridcolor: 'rgba(15, 22, 35,0.05)',
            range: [0, 200]
        },
        yaxis: {
            tickfont: { size: 7 },
            gridcolor: 'rgba(15, 22, 35,0.05)',
            autorange: 'reversed'
        },
        shapes: shapes
    };

    if (data.winds && data.winds.length === data.times.length) {
        layout.xaxis2 = {
            tickfont: { size: 7, color: 'rgba(15, 22, 35,0.3)' },
            overlaying: 'x', side: 'top', showgrid: false,
            range: [0, Math.max.apply(null, data.winds.filter(function (w) { return w != null; })) * 1.2]
        };
    }

    gaNewPlot(div, traces, layout, PLOTLY_CONFIG);
}

function _updateCompareHovMarker(side, dtStr) {
    if (!_cmpHovVisible) return;
    var div = document.getElementById('compare-hov-' + side);
    if (!div || !div.layout) return;
    var shapes = [];
    if (dtStr) {
        shapes.push({
            type: 'line', yref: 'y', xref: 'paper',
            y0: dtStr, y1: dtStr, x0: 0, x1: 1,
            line: { color: 'rgba(255,200,50,0.8)', width: 1.5 }
        });
    }
    Plotly.relayout(div, { shapes: shapes });
}

// ── Compare Radial IR Profiles (overlaid) ───────────────────

function _computeCompareRadial(side) {
    var s = _cmpIR[side];
    if (!s.tbData || !s.tbRows || !s.tbCols || !s.tbBounds) return null;

    // Determine center: try hovmoller centers, else track interpolation
    var cLat = null, cLon = null;
    var dtStr = (s.meta && s.meta.frames && s.meta.frames[s.idx])
        ? s.meta.frames[s.idx].datetime : null;

    // Try Hovmöller centers
    var hovData = s.storm ? _cmpHovCache[s.storm.sid] : null;
    if (hovData && hovData.centers && dtStr) {
        var targetMs = new Date(dtStr).getTime();
        var bestIdx = -1, bestDist = Infinity;
        for (var i = 0; i < hovData.times.length; i++) {
            var d = Math.abs(new Date(hovData.times[i]).getTime() - targetMs);
            if (d < bestDist) { bestDist = d; bestIdx = i; }
        }
        if (bestIdx >= 0 && bestDist < 3 * 3600000 && hovData.centers[bestIdx]) {
            cLat = hovData.centers[bestIdx].lat;
            cLon = hovData.centers[bestIdx].lon;
        }
    }

    // Fallback: track interpolation
    if (cLat == null && s.storm && dtStr) {
        var track = allTracks[s.storm.sid] || [];
        var pt = findTrackPointAtTime(track, dtStr);
        if (pt) { cLat = pt.la; cLon = pt.lo; }
    }

    if (cLat == null || cLon == null) return null;

    var rows = s.tbRows, cols = s.tbCols;
    var b = s.tbBounds;
    var south = b.getSouth(), north = b.getNorth();
    var west = b.getWest(), east = b.getEast();
    var latSpan = north - south, lonSpan = east - west;
    if (latSpan <= 0 || lonSpan <= 0) return null;

    var cy = (north - cLat) / latSpan * (rows - 1);
    var cx = (cLon - west) / lonSpan * (cols - 1);
    var cosLat = Math.cos(cLat * Math.PI / 180);
    var dyKm = latSpan / (rows - 1) * 111.0;
    var dxKm = lonSpan / (cols - 1) * 111.0 * cosLat;

    var maxRadKm = 200, dr = 2;
    var nBins = Math.ceil(maxRadKm / dr);
    var sums = new Float64Array(nBins);
    var sumsSq = new Float64Array(nBins);
    var counts = new Uint32Array(nBins);

    var tbData = s.tbData;
    var vmin = s.tbVmin || 170, vmax = s.tbVmax || 310;

    for (var r = 0; r < rows; r++) {
        var dY = (r - cy) * dyKm;
        for (var c = 0; c < cols; c++) {
            var val = tbData[r * cols + c];
            if (val === 0) continue;
            var dX = (c - cx) * dxKm;
            var dist = Math.sqrt(dY * dY + dX * dX);
            var bin = Math.floor(dist / dr);
            if (bin >= nBins) continue;
            var tbK = vmin + (val - 1) * (vmax - vmin) / 254.0;
            var tbC = tbK - 273.15;
            sums[bin] += tbC;
            sumsSq[bin] += tbC * tbC;
            counts[bin]++;
        }
    }

    var radii = [], meanC = [], stdC = [];
    for (var i = 0; i < nBins; i++) {
        if (counts[i] < 3) continue;
        var mean = sums[i] / counts[i];
        var variance = sumsSq[i] / counts[i] - mean * mean;
        radii.push(i * dr + dr / 2);
        meanC.push(mean);
        stdC.push(Math.sqrt(Math.max(0, variance)));
    }
    return { radii: radii, meanC: meanC, stdC: stdC };
}

var _cmpRadialThrottle = false;

function _updateCompareRadialProfile() {
    if (!_cmpRadialVisible) return;
    if (_cmpRadialThrottle) return;
    _cmpRadialThrottle = true;
    setTimeout(function () { _cmpRadialThrottle = false; }, 100);

    var div = document.getElementById('compare-radial-chart');
    if (!div) return;

    var traces = [];
    var sides = ['left', 'right'];
    var colors = [COMPARE_COLORS[0] || '#60a5fa', COMPARE_COLORS[1] || '#f472b6'];

    for (var si = 0; si < sides.length; si++) {
        var side = sides[si];
        var s = _cmpIR[side];
        if (!s.storm) continue;
        var profile = _computeCompareRadial(side);
        if (!profile || profile.radii.length < 3) continue;

        var name = (s.storm.name || 'Storm') + ' ' + (s.storm.year || '');
        var color = colors[si];

        // Std band (filled area)
        var upperY = [], lowerY = [];
        for (var i = 0; i < profile.radii.length; i++) {
            upperY.push(profile.meanC[i] + profile.stdC[i]);
            lowerY.push(profile.meanC[i] - profile.stdC[i]);
        }
        traces.push({
            x: profile.radii.concat(profile.radii.slice().reverse()),
            y: upperY.concat(lowerY.reverse()),
            fill: 'toself',
            fillcolor: color.replace(')', ',0.15)').replace('rgb(', 'rgba('),
            line: { color: 'transparent' },
            showlegend: false,
            hoverinfo: 'skip',
            type: 'scatter'
        });

        // Mean line
        traces.push({
            x: profile.radii,
            y: profile.meanC,
            type: 'scatter', mode: 'lines',
            line: { color: color, width: 2 },
            name: name,
            hovertemplate: 'r = %{x} km<br>Tb = %{y:.1f} °C<extra>' + name + '</extra>'
        });
    }

    if (traces.length === 0) {
        if (div.data) Plotly.purge(div);
        return;
    }

    var layout = {
        paper_bgcolor: 'rgba(0,0,0,0)',
        plot_bgcolor: 'rgba(0,0,0,0)',
        font: { family: 'DM Sans, sans-serif', color: '#5b6573', size: 10 },
        margin: { t: 8, r: 12, b: 36, l: 48 },
        xaxis: {
            title: { text: 'Radius (km)', font: { size: 9 } },
            tickfont: { size: 8 },
            gridcolor: 'rgba(15, 22, 35,0.05)',
            range: [0, 200]
        },
        yaxis: {
            title: { text: 'Tb (°C)', font: { size: 9 } },
            tickfont: { size: 8 },
            gridcolor: 'rgba(15, 22, 35,0.05)',
            range: [-90, 30]
        },
        legend: { x: 1, y: 1, xanchor: 'right', font: { size: 9 }, bgcolor: 'rgba(0,0,0,0.3)' },
        showlegend: true
    };

    gaNewPlot(div, traces, layout, PLOTLY_CONFIG);
}


// Hook into compare rendering to auto-init IR comparison
var _origRenderCompareTimeline = typeof renderCompareTimeline === 'function' ? renderCompareTimeline : null;


// ═══════════════════════════════════════════════════════════════
// ── SIDE-BY-SIDE MICROWAVE COMPARISON ─────────────────────────
// ═══════════════════════════════════════════════════════════════

var _compareMode = 'ir'; // 'ir' or 'mw'

var _cmpMW = {
    left:  { map: null, storm: null, overpasses: [], idx: 0, overlay: null, loading: false },
    right: { map: null, storm: null, overpasses: [], idx: 0, overlay: null, loading: false },
    product: '89pct'
};

/**
 * Switch between IR and MW compare modes.
 */
window.switchCompareMode = function (mode) {
    _compareMode = mode;
    var irGrid = document.getElementById('compare-ir-grid-ir');
    var irCmapRow = document.querySelector('#compare-ir-wrap .ir-cmap-row');
    var irColorbarRow = document.querySelector('#compare-ir-colorbar').parentElement;
    var mwPanel = document.getElementById('compare-mw-panel');
    var title = document.getElementById('compare-sat-title');
    var peakBtn = document.getElementById('compare-ir-peak-btn');
    var syncBtn = document.getElementById('compare-ir-sync-btn');

    // Update mode button active states
    document.getElementById('compare-mode-ir').classList.toggle('active', mode === 'ir');
    document.getElementById('compare-mode-mw').classList.toggle('active', mode === 'mw');

    if (mode === 'ir') {
        if (irGrid) irGrid.style.display = '';
        if (irCmapRow) irCmapRow.style.display = '';
        if (irColorbarRow) irColorbarRow.style.display = '';
        if (mwPanel) mwPanel.style.display = 'none';
        if (title) title.textContent = 'IR Satellite Comparison';
        if (peakBtn) peakBtn.style.display = '';
        if (syncBtn) syncBtn.style.display = '';
    } else {
        if (irGrid) irGrid.style.display = 'none';
        if (irCmapRow) irCmapRow.style.display = 'none';
        if (irColorbarRow) irColorbarRow.style.display = 'none';
        if (mwPanel) mwPanel.style.display = '';
        if (title) title.textContent = 'Microwave Satellite Comparison';
        if (peakBtn) peakBtn.style.display = 'none';
        if (syncBtn) syncBtn.style.display = 'none';
        initCompareMW();
    }
};

/**
 * Initialize MW comparison: set up maps and load overpass lists.
 */
function initCompareMW() {
    if (compareStorms.length < 2) return;

    // Init maps if needed
    if (!_cmpMW.left.map) {
        _cmpMW.left.map = L.map('compare-mw-map-left', {
            zoomControl: true,
            attributionControl: false,
            minZoom: 2, maxZoom: 10,
            scrollWheelZoom: true
        }).setView([20, -60], 4);
        L.tileLayer('https://{s}.basemaps.cartocdn.com/light_nolabels/{z}/{x}/{y}{r}.png', {
            maxZoom: 18
        }).addTo(_cmpMW.left.map);
    }
    if (!_cmpMW.right.map) {
        _cmpMW.right.map = L.map('compare-mw-map-right', {
            zoomControl: true,
            attributionControl: false,
            minZoom: 2, maxZoom: 10,
            scrollWheelZoom: true
        }).setView([20, -60], 4);
        L.tileLayer('https://{s}.basemaps.cartocdn.com/light_nolabels/{z}/{x}/{y}{r}.png', {
            maxZoom: 18
        }).addTo(_cmpMW.right.map);
    }

    setTimeout(function () {
        _cmpMW.left.map.invalidateSize();
        _cmpMW.right.map.invalidateSize();
    }, 150);

    // Assign storms
    var s1 = compareStorms[0];
    var s2 = compareStorms[1];
    if (!_cmpMW.left.storm || _cmpMW.left.storm.sid !== s1.sid) {
        _loadCompareMWStorm('left', s1);
    }
    if (!_cmpMW.right.storm || _cmpMW.right.storm.sid !== s2.sid) {
        _loadCompareMWStorm('right', s2);
    }

    // Render MW colorbar for current product
    _renderCompareMWColorbar();
}

/**
 * Load MW overpass list for one side.
 */
function _loadCompareMWStorm(side, storm) {
    var s = _cmpMW[side];
    s.storm = storm;
    s.overpasses = [];
    s.idx = 0;
    if (s.overlay && s.map) { s.map.removeLayer(s.overlay); s.overlay = null; }

    var label = document.getElementById('compare-mw-' + side + '-label');
    if (label) {
        var cat = getIntensityCategory(storm.peak_wind_kt);
        var color = getIntensityColor(storm.peak_wind_kt);
        label.innerHTML = '<span style="color:' + color + ';font-weight:600;">' +
            (storm.name || 'UNNAMED') + '</span> ' + seasonLabel(storm) +
            ' <span style="font-size:0.7rem;color:' + color + ';">' + cat + '</span>';
    }

    var sel = document.getElementById('compare-mw-sel-' + side);
    var statusEl = document.getElementById('compare-mw-status-' + side);
    var dtEl = document.getElementById('compare-mw-dt-' + side);
    if (sel) sel.innerHTML = '<option value="">Loading...</option>';
    if (statusEl) statusEl.textContent = 'Searching...';
    if (dtEl) dtEl.textContent = '';

    var atcfId = storm.atcf_id;
    if (!atcfId) {
        if (sel) sel.innerHTML = '<option value="">No ATCF ID</option>';
        if (statusEl) statusEl.textContent = 'No ATCF ID';
        return;
    }

    // Center map on storm
    var lat = storm.lmi_lat || 20;
    var lon = storm.lmi_lon || -60;
    s.map.setView([lat, lon], 5);

    fetch(API_BASE + '/microwave/storm_overpasses?atcf_id=' + encodeURIComponent(atcfId))
        .then(function (r) { if (!r.ok) throw new Error(r.status); return r.json(); })
        .then(function (json) {
            s.overpasses = json.overpasses || [];
            sel.innerHTML = '';

            if (s.overpasses.length === 0) {
                sel.innerHTML = '<option value="">No overpasses</option>';
                if (statusEl) statusEl.textContent = 'No data';
                return;
            }

            // Filter by current product capability
            var filtered = _filterMWOverpasses(s.overpasses, _cmpMW.product);

            if (filtered.length === 0) {
                sel.innerHTML = '<option value="">No ' + _cmpMW.product + ' data</option>';
                if (statusEl) statusEl.textContent = '0 passes';
                return;
            }

            for (var i = 0; i < filtered.length; i++) {
                var op = filtered[i];
                var opt = document.createElement('option');
                opt.value = op._origIdx;
                opt.textContent = op.sensor + ' / ' + op.platform + ' — ' + _gaTime(op.datetime);
                sel.appendChild(opt);
            }

            if (statusEl) statusEl.textContent = filtered.length + ' pass(es)';

            // Auto-load first overpass
            s.idx = 0;
            loadCompareMWOverpass(side);
        })
        .catch(function (e) {
            if (sel) sel.innerHTML = '<option value="">Error</option>';
            if (statusEl) statusEl.textContent = 'Error';
            console.warn('Compare MW load failed', e);
        });
}

/**
 * Filter overpasses by product capability (89 vs 37 GHz).
 */
function _filterMWOverpasses(overpasses, product) {
    var is37 = (product === '37h' || product === '37v' || product === '37color');
    var is89 = (product === '89pct' || product === '89v' || product === '89h');
    var result = [];
    for (var i = 0; i < overpasses.length; i++) {
        var op = overpasses[i];
        if (is37 && !op.has_37) continue;
        if (is89 && !op.has_89) continue;
        op._origIdx = i;
        result.push(op);
    }
    return result;
}

/**
 * Load the selected MW overpass image for one side.
 */
window.loadCompareMWOverpass = function (side) {
    var s = _cmpMW[side];
    var sel = document.getElementById('compare-mw-sel-' + side);
    var dtEl = document.getElementById('compare-mw-dt-' + side);
    var intensityEl = document.getElementById('compare-mw-intensity-' + side);
    if (!sel || sel.value === '') return;

    var origIdx = parseInt(sel.value, 10);
    var op = s.overpasses[origIdx];
    if (!op) return;

    s.loading = true;
    if (dtEl) dtEl.textContent = 'Loading...';

    var product = _cmpMW.product;
    var url = API_BASE + '/microwave/data?s3_key=' + encodeURIComponent(op.s3_key) +
        '&product=' + product + '&mwv=3';

    // Pass storm center for cropping
    if (s.storm) {
        var lat = s.storm.lmi_lat || s.storm.genesis_lat || 0;
        var lon = s.storm.lmi_lon || s.storm.genesis_lon || 0;
        url += '&center_lat=' + lat + '&center_lon=' + lon;
    }

    fetch(url)
        .then(function (r) { if (!r.ok) throw new Error(r.status); return r.json(); })
        .then(function (json) {
            s.loading = false;
            if (!json.image_b64 || !json.bounds) {
                if (dtEl) dtEl.textContent = 'No data returned';
                return;
            }

            var imgUrl = 'data:image/png;base64,' + json.image_b64;
            var bounds = L.latLngBounds(
                L.latLng(json.bounds[0][0], json.bounds[0][1]),
                L.latLng(json.bounds[1][0], json.bounds[1][1])
            );

            if (s.overlay && s.map) { s.map.removeLayer(s.overlay); }
            s.overlay = L.imageOverlay(imgUrl, bounds, {
                opacity: 0.85, interactive: false, zIndex: 650
            });
            s.overlay.addTo(s.map);

            // Pan to MW image center
            if (bounds.isValid()) {
                s.map.panTo(bounds.getCenter(), { animate: false });
            }

            // Update datetime display
            if (dtEl) dtEl.textContent = json.sensor + ' — ' + _gaTime(json.datetime);

            // Update intensity from track data
            if (intensityEl && s.storm && json.datetime) {
                var track = allTracks[s.storm.sid] || [];
                // Parse MW datetime "YYYY-MM-DD HH:MM UTC"
                var isoStr = json.datetime.replace(' UTC', '').replace(' ', 'T') + ':00';
                var pt = findTrackPointAtTime(track, isoStr);
                if (pt && (pt.w != null || pt.p != null)) {
                    var windStr = pt.w != null ? '<span class="cmp-wind">' + pt.w + ' kt</span>' : '';
                    var presStr = pt.p != null ? '<span class="cmp-pres">' + pt.p + ' hPa</span>' : '';
                    var cat = pt.w != null ? getIntensityCategory(pt.w) : '';
                    var clr = pt.w != null ? getIntensityColor(pt.w) : '#8899aa';
                    var catStr = cat ? '<span class="cmp-cat" style="color:' + clr + ';border:1px solid ' + clr + ';">' + cat + '</span>' : '';
                    intensityEl.innerHTML = windStr + presStr + catStr;
                } else {
                    intensityEl.innerHTML = '';
                }
            }

            // GA4 event
            if (typeof _ga === 'function') _ga('ga_compare_mw', { product: product, sensor: json.sensor });
        })
        .catch(function (e) {
            s.loading = false;
            TCErrors.log(e, 'the comparison microwave image');
            if (dtEl) dtEl.textContent = TCErrors.message(e, 'this microwave image');
        });
};

/**
 * Step forward/backward through MW overpasses for one side.
 */
window.stepCompareMW = function (side, delta) {
    var sel = document.getElementById('compare-mw-sel-' + side);
    if (!sel || sel.options.length === 0) return;

    var curIdx = sel.selectedIndex;
    var newIdx = curIdx + delta;
    if (newIdx < 0) newIdx = sel.options.length - 1;
    if (newIdx >= sel.options.length) newIdx = 0;
    sel.selectedIndex = newIdx;
    loadCompareMWOverpass(side);
};

/**
 * Jump to the overpass closest to peak intensity for one side.
 */
window.jumpCompareMWToPeak = function (side) {
    var s = _cmpMW[side];
    if (!s.storm || !s.overpasses.length) return;

    var track = allTracks[s.storm.sid] || [];
    if (!track.length) return;

    // Find peak wind time from track
    var peakWind = -1;
    var peakTime = null;
    for (var t = 0; t < track.length; t++) {
        if (track[t].w != null && track[t].w > peakWind) {
            peakWind = track[t].w;
            peakTime = track[t].t;
        }
    }
    if (!peakTime) return;

    // Find the overpass with datetime closest to peak
    var peakMs = new Date(peakTime).getTime();
    var filtered = _filterMWOverpasses(s.overpasses, _cmpMW.product);
    if (!filtered.length) return;

    var bestDist = Infinity;
    var bestFilteredIdx = 0;
    for (var i = 0; i < filtered.length; i++) {
        var opDt = filtered[i].datetime.replace(' UTC', '').replace(' ', 'T') + ':00';
        var dist = Math.abs(new Date(opDt).getTime() - peakMs);
        if (dist < bestDist) {
            bestDist = dist;
            bestFilteredIdx = i;
        }
    }

    // Set dropdown selection
    var sel = document.getElementById('compare-mw-sel-' + side);
    if (sel && sel.options[bestFilteredIdx]) {
        sel.selectedIndex = bestFilteredIdx;
        loadCompareMWOverpass(side);
        showToast('Jumped to overpass nearest peak');
    }
};

/**
 * Change MW product and reload both sides.
 */
window.setCompareMWProduct = function (product) {
    _cmpMW.product = product;

    // Re-populate dropdown lists (filtering by capability)
    ['left', 'right'].forEach(function (side) {
        var s = _cmpMW[side];
        if (!s.storm || !s.overpasses.length) return;

        var sel = document.getElementById('compare-mw-sel-' + side);
        var statusEl = document.getElementById('compare-mw-status-' + side);
        if (!sel) return;

        sel.innerHTML = '';
        var filtered = _filterMWOverpasses(s.overpasses, product);

        if (filtered.length === 0) {
            sel.innerHTML = '<option value="">No ' + product + ' data</option>';
            if (statusEl) statusEl.textContent = '0 passes';
            return;
        }

        for (var i = 0; i < filtered.length; i++) {
            var op = filtered[i];
            var opt = document.createElement('option');
            opt.value = op._origIdx;
            opt.textContent = op.sensor + ' / ' + op.platform + ' — ' + _gaTime(op.datetime);
            sel.appendChild(opt);
        }

        if (statusEl) statusEl.textContent = filtered.length + ' pass(es)';

        // Reload current overpass with new product
        loadCompareMWOverpass(side);
    });

    _renderCompareMWColorbar();
};

/**
 * Render the MW colorbar for the current product.
 */
function _renderCompareMWColorbar() {
    var canvas = document.getElementById('compare-mw-colorbar');
    var labelsEl = document.getElementById('compare-mw-colorbar-labels');
    if (!canvas) return;

    var product = _cmpMW.product;

    // Fetch colorbar from API
    fetch(API_BASE + '/microwave/colorbar?product=' + product)
        .then(function (r) { if (!r.ok) throw new Error(r.status); return r.json(); })
        .then(function (json) {
            if (json.image_b64) {
                var img = new Image();
                img.onload = function () {
                    canvas.width = img.width;
                    canvas.height = 1;
                    var ctx = canvas.getContext('2d');
                    ctx.drawImage(img, 0, 0, img.width, 1);
                };
                img.src = 'data:image/png;base64,' + json.image_b64;
            }

            // Update labels based on product
            if (labelsEl) {
                if (product === '89pct') {
                    labelsEl.innerHTML = '<span>285 K</span><span>200</span><span>100 K</span>';
                } else if (product === '37color') {
                    labelsEl.innerHTML = '<span>Color Composite</span>';
                } else if (product.indexOf('37') === 0) {
                    labelsEl.innerHTML = '<span>290 K</span><span>240</span><span>150 K</span>';
                } else {
                    labelsEl.innerHTML = '<span>285 K</span><span>200</span><span>100 K</span>';
                }
            }
        })
        .catch(function () {
            // Fallback: just leave canvas blank
        });
}

/**
 * Cleanup MW compare state when storms are cleared.
 */
function _cleanupCompareMW() {
    ['left', 'right'].forEach(function (side) {
        var s = _cmpMW[side];
        if (s.overlay && s.map) { s.map.removeLayer(s.overlay); s.overlay = null; }
        s.storm = null;
        s.overpasses = [];
        s.idx = 0;
    });
}


// ═══════════════════════════════════════════════════════════════
// ── SHAREABLE DEEP LINKS ──────────────────────────────────────
// ═══════════════════════════════════════════════════════════════

/**
 * Build a shareable URL that encodes the current view state.
 * Format: #storm=SID&frame=N&cmap=NAME&opacity=N&zoom=N&lat=N&lng=N&tab=NAME
 */
function buildShareHash() {
    var params = [];

    // Current tab
    var activeTab = document.querySelector('.ga-tab.active');
    var tab = activeTab ? activeTab.getAttribute('data-tab') : 'browser';
    params.push('tab=' + tab);

    // Storm (for detail)
    if (selectedStorm && tab === 'detail') {
        params.push('storm=' + encodeURIComponent(selectedStorm.sid));

        // IR state (only if IR overlay is visible)
        if (irOverlayVisible) {
            params.push('frame=' + irFrameIdx);
            params.push('cmap=' + irSelectedColormap);
            params.push('opacity=' + Math.round(irOpacity * 100));
        }

        // Map zoom/center
        if (detailMap) {
            var c = detailMap.getCenter();
            var z = detailMap.getZoom();
            params.push('zoom=' + z);
            params.push('lat=' + c.lat.toFixed(3));
            params.push('lng=' + c.lng.toFixed(3));
        }
    }

    // SEAR tab: the open storm and flight (global_archive_sear.js)
    if (tab === 'sear' && typeof window.searShareParams === 'function') {
        params = params.concat(window.searShareParams());
    }

    // Compare tab: encode storm SIDs and alignment
    if (tab === 'compare' && compareStorms.length > 0) {
        params.push('storms=' + compareStorms.map(function (s) { return s.sid; }).join(','));
        params.push('align=' + (compareAlign || 'genesis'));
    }

    // Basin filter for browser/detail tabs
    if ((tab === 'browser' || tab === 'detail') && activeBasins[0] !== 'ALL') {
        params.push('basin=' + activeBasins.join(','));
    }

    // Climatology tab: encode basin filter if set
    if (tab === 'climatology') {
        var climBasinSel = document.getElementById('clim-basin-select');
        if (climBasinSel && climBasinSel.value) {
            params.push('basin=' + climBasinSel.value);
        }
    }

    return '#' + params.join('&');
}

/**
 * Copy a shareable link to the clipboard and show feedback.
 */
window.copyShareLink = function () {
    var hash = buildShareHash();
    var url = window.location.origin + window.location.pathname + hash;

    // Update the URL bar silently
    history.replaceState(null, '', hash);

    // Copy to clipboard
    if (navigator.clipboard && navigator.clipboard.writeText) {
        navigator.clipboard.writeText(url).then(function () {
            showToast('Link copied to clipboard!');
            _ga('ga_share_link', { url: url });
        }).catch(function () {
            _fallbackCopy(url);
        });
    } else {
        _fallbackCopy(url);
    }
};

function _fallbackCopy(text) {
    var ta = document.createElement('textarea');
    ta.value = text;
    ta.style.cssText = 'position:fixed;left:-9999px;';
    document.body.appendChild(ta);
    ta.select();
    try {
        document.execCommand('copy');
        showToast('Link copied to clipboard!');
    } catch (e) {
        showToast('Could not copy — check browser permissions');
    }
    document.body.removeChild(ta);
}

/**
 * Update hash in URL bar silently when user changes state.
 */
var _hashUpdateTimer = null;
// True while restoreFromHash is still applying a link's state. viewStormDetail
// writes the hash now, and restore calls viewStormDetail — so without this the
// debounced write (500ms) lands before restore applies frame/cmap/zoom (800ms)
// and rewrites the URL as bare #tab=detail&storm=SID, quietly stripping those
// params off a shared link. Checked inside the timer, not at schedule time.
var _hashRestoreActive = false;
function updateHashSilently() {
    // Debounce to avoid hammering history API during animation playback
    clearTimeout(_hashUpdateTimer);
    _hashUpdateTimer = setTimeout(function () {
        if (_hashRestoreActive) return;
        history.replaceState(null, '', buildShareHash());
    }, 500);
}

/**
 * Parse hash params on page load and restore state.
 */
var _hashRestored = false;
function restoreFromHash() {
    var hash = window.location.hash;
    if (!hash || hash.length < 2) return;
    if (_hashRestored) return;  // Only restore once on initial load

    var parts = hash.substring(1).split('&');
    var params = {};
    parts.forEach(function (p) {
        var kv = p.split('=');
        if (kv.length === 2) params[kv[0]] = decodeURIComponent(kv[1]);
    });

    if (!params.tab) return;

    // Wait for storm data to be loaded before restoring
    var _attempts = 0;
    var _restoreInterval = setInterval(function () {
        _attempts++;
        if (!allStorms || allStorms.length === 0) {
            if (_attempts > 100) clearInterval(_restoreInterval); // 20s timeout
            return;
        }
        clearInterval(_restoreInterval);
        _hashRestored = true;

        // ── Restore basin filter for browser/detail tabs ──
        if (params.basin && (params.tab === 'browser' || params.tab === 'detail')) {
            activeBasins = params.basin.split(',');
            _browserChips('basin-chips', 'basin-chip').forEach(function (c) {
                var b = c.getAttribute('data-basin');
                if (b === 'ALL') {
                    c.classList.remove('active');
                } else {
                    c.classList.toggle('active', activeBasins.indexOf(b) !== -1);
                }
            });
            applyFilters();
        }

        // ── Restore storm detail view ──
        if (params.tab === 'detail' && params.storm) {
            var storm = allStorms.find(function (s) { return s.sid === params.storm; });
            if (!storm) {
                showToast('Storm not found: ' + params.storm);
                return;
            }
            selectedStorm = storm;
            _hashRestoreActive = true;   // hold the URL until state is applied
            viewStormDetail();

            // Wait for detail to render, then apply IR state
            setTimeout(function () {
                // Apply colormap first (before IR loads)
                if (params.cmap && IR_COLORMAPS[params.cmap]) {
                    _origSwitchColormap(params.cmap);
                }
                if (params.opacity) {
                    var opVal = parseInt(params.opacity) / 100;
                    if (opVal > 0 && opVal <= 1) {
                        irOpacity = opVal;
                        for (var oi = 0; oi < irOpacityLevels.length; oi++) {
                            if (Math.abs(irOpacityLevels[oi] - opVal) < 0.05) {
                                irOpacityIdx = oi;
                                break;
                            }
                        }
                        var opLabel = document.getElementById('ir-opacity-label');
                        if (opLabel) opLabel.textContent = Math.round(irOpacity * 100) + '%';
                    }
                }

                // Apply map position
                if (params.zoom && params.lat && params.lng && detailMap) {
                    detailMap.setView(
                        [parseFloat(params.lat), parseFloat(params.lng)],
                        parseInt(params.zoom)
                    );
                    irFollowStorm = false;
                    var followBtn = document.getElementById('ir-follow-btn');
                    if (followBtn) followBtn.classList.remove('active');
                }

                // Seek to specific frame (wait for IR metadata to load)
                if (params.frame !== undefined) {
                    var _fAttempts = 0;
                    var _frameInterval = setInterval(function () {
                        _fAttempts++;
                        if (!irMeta || !irMeta.n_frames) {
                            if (_fAttempts > 50) clearInterval(_frameInterval);
                            return;
                        }
                        clearInterval(_frameInterval);
                        var f = parseInt(params.frame);
                        if (f >= 0 && f < irMeta.n_frames) {
                            _origSeekIRFrame(f);
                        }
                    }, 300);
                }
                // State applied — the URL may track the user again. The frame
                // seek above uses _origSeekIRFrame, which does not write the
                // hash, so there is nothing left to race.
                _hashRestoreActive = false;
            }, 800);
        }

        // ── Restore compare view ──
        if (params.tab === 'compare' && params.storms) {
            var sids = params.storms.split(',');
            sids.forEach(function (sid) {
                var s = allStorms.find(function (st) { return st.sid === sid; });
                if (s && !compareStorms.some(function (c) { return c.sid === sid; })) {
                    compareStorms.push(s);
                }
            });
            if (params.align) compareAlign = params.align;
            switchTab('compare');
        }

        // GHOST Reanalysis: switchTab writes #tab=reanalysis into the URL, so a
        // shared or reloaded link must land on that tab, not the Storm Browser.
        if (params.tab === 'reanalysis') switchTab('reanalysis');
        // SEAR: the tab reads its own storm / flight (sear=, flight=) from the hash at load.
        if (params.tab === 'sear') switchTab('sear');

        // tab=climatology and tab=environment are handled by an inline
        // <head> redirect to tc_climatology.html, so we never reach this
        // path for those values. Left intentionally absent.

    }, 200);
}

// ═══════════════════════════════════════════════════════════════
// FORECAST SCORECARD & SHIPS ENVIRONMENTAL DATA
// Computes model verification (track/intensity errors from a-deck vs best track)
// and overlays SHIPS environmental diagnostics on the timeline.
// ═══════════════════════════════════════════════════════════════

var _scorecardVisible = false;
var _scorecardData = null;     // Computed scorecard { models: {...}, taus: [...] }
var _shipsData = null;         // SHIPS LSDIAG environmental data from API
var _shipsVisible = false;     // SHIPS traces on timeline
var _shipsTraceIndices = [];   // Plotly trace indices for SHIPS variables
var _scorecardLastAtcf = null;
var _tcprimedEnvData = null;   // TC-PRIMED ERA5-based environmental data

// SHIPS variable display config (matches backend SHIPS_VARIABLES)
var SHIPS_VAR_META = {
    SHDC: { name: 'Deep Shear (ctr)',  unit: 'kt',      color: '#ff6b6b', group: 'shear' },
    SHGC: { name: 'Gen. Shear',        unit: 'kt',      color: '#e17055', group: 'shear' },
    SHRD: { name: 'Deep Shear (avg)',   unit: 'kt',      color: '#fab1a0', group: 'shear' },
    RSST: { name: 'SST',               unit: '°C',       color: '#00d4ff', group: 'ocean' },
    COHC: { name: 'Ocean Heat Content', unit: 'kJ/cm²',  color: '#4ecdc4', group: 'ocean' },
    VMPI: { name: 'Max Pot. Intensity', unit: 'kt',      color: '#a78bfa', group: 'ocean' },
    RHMD: { name: 'Mid-level RH',      unit: '%',        color: '#34d399', group: 'moisture' },
    RHLO: { name: 'Low-level RH',      unit: '%',        color: '#6ee7b7', group: 'moisture' },
    MTPW: { name: 'Total Precip Water', unit: 'mm',      color: '#60a5fa', group: 'moisture' },
    D200: { name: '200 hPa Divergence', unit: '×10⁻⁷/s', color: '#fbbf24', group: 'dynamics' },
    T200: { name: '200 hPa Temp',       unit: '°C',       color: '#f472b6', group: 'dynamics' }
};

// Default variables to show
var SHIPS_DEFAULT_SHOW = ['SHDC', 'SHGC', 'RSST', 'COHC', 'MTPW'];

// TC-PRIMED ERA5 environmental variable display config
// For multi-dimensional variables, we pick representative slices:
//   shear_magnitude / shear_direction: [time, layer, region]; the file attributes give
//     layer = "850_to_500_hPa 850_to_200_hPa" (shallow idx 0, deep idx 1) and
//     regions = "0_to_300_km 0_to_500_km 0_to_800_km 200_to_800_km" → 0-500 km (idx 1), the SHDC analogue
//   relative_humidity: [time, level, region] → pick specific levels, 0-300 km (idx 0)
//   precipitable_water: [time, bins] → 0-200km bin (idx 0)
//   divergence/vorticity: [time, level, region] → 200 hPa for divergence, 850 for vorticity
//   temperature_anomaly: [time, level, region] → max across levels (warm core)
var TCPRIMED_VAR_META = {
    sst:                              { name: 'SST',               unit: 'K',    color: '#00d4ff', group: 'ocean',    extract: function(d) { return _tcpExtract1D(d, 0); } },
    potential_intensity_theoretical:  { name: 'MPI (theoretical)', unit: 'kt',   color: '#a78bfa', group: 'ocean',    extract: function(d) { return _tcpExtract1D(d, 0); } },
    potential_intensity_empirical:    { name: 'MPI (empirical)',   unit: 'kt',   color: '#818cf8', group: 'ocean',    extract: function(d) { return _tcpExtract1D(d, 0); } },
    shear_magnitude_deep:            { name: 'Deep Shear (850–200 hPa)',    unit: 'm/s',  color: '#ff6b6b', group: 'shear',    srcVar: 'shear_magnitude', extract: function(d) { return _tcpExtract3D(d, 1, 1); } },
    shear_magnitude_shallow:         { name: 'Shallow Shear (850–500 hPa)', unit: 'm/s',  color: '#fab1a0', group: 'shear',    srcVar: 'shear_magnitude', extract: function(d) { return _tcpExtract3D(d, 0, 1); } },
    shear_generalized_inner:         { name: 'Gen. Shear (inner)',unit: 'm/s',  color: '#e17055', group: 'shear',    srcVar: 'shear_generalized', extract: function(d) { return _tcpExtract2D(d, 0); } },
    shear_direction_deep:            { name: 'Shear Dir (850–200 hPa)',     unit: '°',    color: '#ff9f43', group: 'shear',    srcVar: 'shear_direction', extract: function(d) { return _tcpExtract3D(d, 1, 1); } },
    rh_mid:                          { name: 'Mid-level RH',     unit: '%',    color: '#34d399', group: 'moisture',  srcVar: 'relative_humidity', extract: function(d, meta) { return _tcpExtractLevel(d, meta, 700, 0); } },
    rh_low:                          { name: 'Low-level RH',     unit: '%',    color: '#6ee7b7', group: 'moisture',  srcVar: 'relative_humidity', extract: function(d, meta) { return _tcpExtractLevel(d, meta, 850, 0); } },
    precipitable_water_inner:        { name: 'Precip. Water (inner)', unit: 'kg/m²', color: '#60a5fa', group: 'moisture', srcVar: 'precipitable_water', extract: function(d) { return _tcpExtract2D(d, 0); } },
    divergence_200:                  { name: '200 hPa Divergence',unit: '×10⁻⁶/s', color: '#fbbf24', group: 'dynamics', srcVar: 'divergence', extract: function(d, meta) { return _tcpExtractLevel(d, meta, 200, 0, 1e6); } },
    vorticity_850:                   { name: '850 hPa Vorticity', unit: '×10⁻⁵/s', color: '#f472b6', group: 'dynamics', srcVar: 'vorticity', extract: function(d, meta) { return _tcpExtractLevel(d, meta, 850, 0, 1e5); } },
    warm_core_max:                   { name: 'Warm-Core Anomaly', unit: 'K',    color: '#fb923c', group: 'dynamics',  srcVar: 'temperature_anomaly', extract: function(d) { return _tcpExtractMaxLevel(d); } },
    cyclone_phase_space_b_parameter: { name: 'CPS B Parameter',   unit: 'm',    color: '#c084fc', group: 'phase',    extract: function(d) { return _tcpExtract1D(d, 0); } }
};

var TCPRIMED_DEFAULT_SHOW = ['potential_intensity_theoretical', 'shear_magnitude_deep', 'shear_magnitude_shallow'];

// ── TC-PRIMED extraction helpers ──
// Extract 1D: data is [time] or [time, 1] → return array of values
function _tcpExtract1D(data, colIdx) {
    if (!data || !Array.isArray(data)) return [];
    return data.map(function(v) {
        if (Array.isArray(v)) return v[colIdx != null ? colIdx : 0];
        return v;
    });
}

// Extract 2D: data is [time, dim1] → return array picking dim1[idx]
function _tcpExtract2D(data, idx) {
    if (!data || !Array.isArray(data)) return [];
    return data.map(function(row) {
        if (Array.isArray(row)) return row[idx] != null ? row[idx] : null;
        return row;
    });
}

// Extract 3D: data is [time, dim1, dim2] → return array picking dim1[i1][i2]
function _tcpExtract3D(data, i1, i2) {
    if (!data || !Array.isArray(data)) return [];
    return data.map(function(row) {
        if (Array.isArray(row) && Array.isArray(row[i1])) return row[i1][i2];
        if (Array.isArray(row)) return row[i1];
        return row;
    });
}

// Extract at a specific pressure level: data is [time, level, region]
function _tcpExtractLevel(data, meta, targetLevel, regionIdx, scaleFactor) {
    if (!data || !Array.isArray(data)) return [];
    var levels = _tcprimedEnvData ? _tcprimedEnvData.pressure_levels : [];
    var levelIdx = 0;
    for (var i = 0; i < levels.length; i++) {
        if (Math.abs(levels[i] - targetLevel) < Math.abs(levels[levelIdx] - targetLevel)) {
            levelIdx = i;
        }
    }
    var sf = scaleFactor || 1;
    return data.map(function(row) {
        if (!Array.isArray(row)) return row;
        var levelData = row[levelIdx];
        if (Array.isArray(levelData)) {
            var v = levelData[regionIdx != null ? regionIdx : 0];
            return v != null ? v * sf : null;
        }
        return levelData != null ? levelData * sf : null;
    });
}

// Extract max across levels: data is [time, level, region] → max per time step
function _tcpExtractMaxLevel(data) {
    if (!data || !Array.isArray(data)) return [];
    return data.map(function(row) {
        if (!Array.isArray(row)) return row;
        var maxVal = null;
        for (var i = 0; i < row.length; i++) {
            var v = Array.isArray(row[i]) ? row[i][0] : row[i];
            if (v != null && (maxVal == null || v > maxVal)) maxVal = v;
        }
        return maxVal;
    });
}

/**
 * Great-circle distance in nautical miles between two lat/lon points.
 */
function _gcDistNm(lat1, lon1, lat2, lon2) {
    var toRad = Math.PI / 180;
    var dLat = (lat2 - lat1) * toRad;
    var dLon = (lon2 - lon1) * toRad;
    var a = Math.sin(dLat / 2) * Math.sin(dLat / 2) +
            Math.cos(lat1 * toRad) * Math.cos(lat2 * toRad) *
            Math.sin(dLon / 2) * Math.sin(dLon / 2);
    var c = 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
    return c * 3440.065; // Earth radius in nm
}

/**
 * Interpolate best track position at a given datetime.
 * Returns { lat, lon, wind } or null if outside track range.
 */
function _interpBestTrack(track, targetTime) {
    if (!track || track.length === 0) return null;

    var tgt = _parseUtcMs(targetTime);
    if (isNaN(tgt)) return null;

    // Find bounding track points
    for (var i = 0; i < track.length - 1; i++) {
        var t0 = _parseUtcMs(track[i].t);
        var t1 = _parseUtcMs(track[i + 1].t);
        if (isNaN(t0) || isNaN(t1)) continue;

        if (tgt >= t0 && tgt <= t1) {
            var frac = (t1 === t0) ? 0 : (tgt - t0) / (t1 - t0);
            return {
                lat: track[i].la + frac * (track[i + 1].la - track[i].la),
                lon: track[i].lo + frac * (track[i + 1].lo - track[i].lo),
                wind: track[i].w != null && track[i + 1].w != null ?
                      Math.round(track[i].w + frac * (track[i + 1].w - track[i].w)) : null
            };
        }
    }

    // Exact match on first or last point
    var first = _parseUtcMs(track[0].t);
    var last = _parseUtcMs(track[track.length - 1].t);
    if (Math.abs(tgt - first) < 3600000) return { lat: track[0].la, lon: track[0].lo, wind: track[0].w };
    if (Math.abs(tgt - last) < 3600000) return { lat: track[track.length - 1].la, lon: track[track.length - 1].lo, wind: track[track.length - 1].w };

    return null;
}

/**
 * Compute forecast verification scorecard from a-deck data and best track.
 * Returns: {
 *   models: { 'AVNO': { name, color, type, errors: { 24: { trackErr: [...], intErr: [...], mean/n }, ... } }, ... },
 *   taus: [0, 12, 24, 36, 48, 72, 96, 120],
 *   summary: { ... }
 * }
 */
function computeScorecard(modelData, track, storm) {
    if (!modelData || !modelData.cycles || !track || track.length < 2) return null;

    var standardTaus = [0, 12, 24, 36, 48, 72, 96, 120];
    var result = { models: {}, taus: standardTaus, summary: {} };

    // Iterate all cycles and models
    var cycles = modelData.cycles;
    Object.keys(cycles).forEach(function (initTime) {
        var cycle = cycles[initTime];
        Object.keys(cycle).forEach(function (tech) {
            var forecast = cycle[tech];
            if (!forecast.points || forecast.points.length === 0) return;
            // Apply interpolation filter to scorecard too
            if (_modelShowInterp && forecast.interp === false) return;

            if (!result.models[tech]) {
                result.models[tech] = {
                    name: forecast.name,
                    color: forecast.color || MODEL_COLORS[tech] || '#888',
                    type: forecast.type,
                    errors: {}
                };
                standardTaus.forEach(function (tau) {
                    result.models[tech].errors[tau] = { trackErr: [], intErr: [], biasErr: [] };
                });
            }

            // Parse init time → Date
            var yr = parseInt(initTime.substring(0, 4));
            var mo = parseInt(initTime.substring(4, 6)) - 1;
            var dy = parseInt(initTime.substring(6, 8));
            var hr = parseInt(initTime.substring(8, 10));
            var initDate = new Date(Date.UTC(yr, mo, dy, hr));

            forecast.points.forEach(function (pt) {
                var tau = pt.tau;
                if (standardTaus.indexOf(tau) === -1) return;

                var validTime = new Date(initDate.getTime() + tau * 3600000);
                var bt = _interpBestTrack(track, validTime.toISOString());
                if (!bt) return;

                // Track error (nm)
                var trkErr = _gcDistNm(pt.lat, pt.lon, bt.lat, bt.lon);

                // Intensity error (kt) — signed (forecast - observed)
                var intErr = null;
                var biasErr = null;
                if (pt.wind != null && bt.wind != null) {
                    intErr = Math.abs(pt.wind - bt.wind);
                    biasErr = pt.wind - bt.wind;
                }

                result.models[tech].errors[tau].trackErr.push(trkErr);
                if (intErr !== null) {
                    result.models[tech].errors[tau].intErr.push(intErr);
                    result.models[tech].errors[tau].biasErr.push(biasErr);
                }
            });
        });
    });

    // Compute means and sample sizes
    Object.keys(result.models).forEach(function (tech) {
        var m = result.models[tech];
        var totalTrackSamples = 0;
        standardTaus.forEach(function (tau) {
            var e = m.errors[tau];
            e.n_track = e.trackErr.length;
            e.n_int = e.intErr.length;
            e.meanTrack = e.trackErr.length > 0 ?
                Math.round(e.trackErr.reduce(function (a, b) { return a + b; }, 0) / e.trackErr.length) : null;
            e.meanInt = e.intErr.length > 0 ?
                Math.round(e.intErr.reduce(function (a, b) { return a + b; }, 0) / e.intErr.length) : null;
            e.meanBias = e.biasErr.length > 0 ?
                Math.round(e.biasErr.reduce(function (a, b) { return a + b; }, 0) / e.biasErr.length) : null;
            totalTrackSamples += e.n_track;
        });
        m.totalSamples = totalTrackSamples;
    });

    return result;
}

/**
 * Toggle scorecard panel visibility. Computes scorecard on first open.
 */
window.toggleScorecard = function () {
    var panel = document.getElementById('scorecard-panel');
    var btn = document.getElementById('scorecard-toggle-btn');
    if (!panel || !btn) return;

    _scorecardVisible = !_scorecardVisible;

    if (_scorecardVisible) {
        panel.style.display = '';
        btn.classList.add('active');
        btn.innerHTML = _icon('chartBar') + 'Scorecard';

        // Compute scorecard if not already done (a-deck is lazy: fetch it
        // now if missing; the load handler renders the table on arrival)
        if (!_scorecardData && _modelData && selectedStorm) {
            var track = allTracks[selectedStorm.sid];
            _scorecardData = computeScorecard(_modelData, track, selectedStorm);
        } else if (!_modelData && selectedStorm && selectedStorm.atcf_id) {
            loadModelForecasts(selectedStorm);
        }

        renderScorecardTable();

        // Load SHIPS data if we have an ATCF ID in AL/EP/CP
        if (!_shipsData && selectedStorm && selectedStorm.atcf_id) {
            loadSHIPSData(selectedStorm);
        }

        // Scroll the scorecard panel into view
        setTimeout(function () {
            panel.scrollIntoView({ behavior: 'smooth', block: 'start' });
        }, 100);
    } else {
        panel.style.display = 'none';
        btn.classList.remove('active');
        btn.innerHTML = _icon('chartBar') + 'Scorecard';
        removeSHIPSTraces();
    }
};

/**
 * Render the scorecard error table.
 */
function renderScorecardTable() {
    var container = document.getElementById('scorecard-content');
    if (!container) return;

    if (!_scorecardData || Object.keys(_scorecardData.models).length === 0) {
        container.innerHTML = '<div style="padding:30px;text-align:center;color:#8b9ec2;">No model forecast data available for scorecard computation. Enable the Models overlay first.</div>';
        return;
    }

    var sc = _scorecardData;
    var taus = sc.taus;

    // Build model list: official forecasts pinned to top, then sorted by 48h track error
    var modelList = Object.keys(sc.models).filter(function (tech) {
        return sc.models[tech].totalSamples > 0;
    }).sort(function (a, b) {
        // Official always first
        var aOff = sc.models[a].type === 'official' ? 0 : 1;
        var bOff = sc.models[b].type === 'official' ? 0 : 1;
        if (aOff !== bOff) return aOff - bOff;
        var ea = sc.models[a].errors[48] ? sc.models[a].errors[48].meanTrack : 9999;
        var eb = sc.models[b].errors[48] ? sc.models[b].errors[48].meanTrack : 9999;
        return (ea || 9999) - (eb || 9999);
    });

    if (modelList.length === 0) {
        container.innerHTML = '<div style="padding:30px;text-align:center;color:#8b9ec2;">No verification data available (model forecasts may not overlap with best track period).</div>';
        return;
    }

    // --- Tab buttons for Track / Intensity / Bias ---
    var html = '<div class="scorecard-tabs">';
    html += '<button class="scorecard-tab active" onclick="switchScorecardTab(\'track\')">Track Error (nm)</button>';
    html += '<button class="scorecard-tab" onclick="switchScorecardTab(\'intensity\')">Intensity MAE (kt)</button>';
    html += '<button class="scorecard-tab" onclick="switchScorecardTab(\'bias\')">Intensity Bias (kt)</button>';
    html += '</div>';

    // --- Track Error Table ---
    html += '<div id="scorecard-table-track" class="scorecard-table-wrap">';
    html += _buildScorecardTable(sc, modelList, taus, 'track');
    html += '</div>';

    // --- Intensity Error Table ---
    html += '<div id="scorecard-table-intensity" class="scorecard-table-wrap" style="display:none">';
    html += _buildScorecardTable(sc, modelList, taus, 'intensity');
    html += '</div>';

    // --- Bias Table ---
    html += '<div id="scorecard-table-bias" class="scorecard-table-wrap" style="display:none">';
    html += _buildScorecardTable(sc, modelList, taus, 'bias');
    html += '</div>';

    container.innerHTML = html;

    // Render SHIPS if we have data (still in scorecard for legacy compat)
    // Main env display is now in the separate Environment panel
}

function _buildScorecardTable(sc, modelList, taus, metric) {
    var html = '<table class="scorecard-table"><thead><tr>';
    html += '<th class="scorecard-model-col">Model</th>';
    html += '<th class="scorecard-n-col">N</th>';
    taus.forEach(function (tau) {
        html += '<th>' + tau + 'h</th>';
    });
    html += '</tr></thead><tbody>';

    // Find min value per tau for highlighting
    var mins = {};
    taus.forEach(function (tau) {
        var best = Infinity;
        modelList.forEach(function (tech) {
            var val = _getScorecardVal(sc.models[tech], tau, metric);
            if (val !== null && Math.abs(val) < best) best = Math.abs(val);
        });
        mins[tau] = best;
    });

    var _prevType = '';
    modelList.forEach(function (tech) {
        var m = sc.models[tech];
        // Insert separator after official rows
        if (_prevType === 'official' && m.type !== 'official') {
            html += '<tr class="scorecard-separator"><td colspan="' + (taus.length + 2) + '"></td></tr>';
        }
        _prevType = m.type;
        var rowCls = m.type === 'official' ? ' class="scorecard-official-row"' : '';
        html += '<tr' + rowCls + '>';
        html += '<td class="scorecard-model-col"><span class="scorecard-swatch" style="background:' + m.color + '"></span>' + m.name + ' <span class="scorecard-tech">(' + tech + ')</span></td>';

        // Sample count at tau=48 (representative)
        var n = m.errors[48] ? (metric === 'track' ? m.errors[48].n_track : m.errors[48].n_int) : 0;
        html += '<td class="scorecard-n-col">' + n + '</td>';

        taus.forEach(function (tau) {
            var val = _getScorecardVal(m, tau, metric);
            var cls = '';
            if (val !== null && mins[tau] !== Infinity && Math.abs(val) === mins[tau]) {
                cls = ' scorecard-best';
            }
            if (metric === 'bias' && val !== null) {
                cls += val > 0 ? ' scorecard-pos-bias' : (val < 0 ? ' scorecard-neg-bias' : '');
            }
            html += '<td class="scorecard-val' + cls + '">' + (val !== null ? val : '—') + '</td>';
        });
        html += '</tr>';
    });

    html += '</tbody></table>';
    return html;
}

function _getScorecardVal(model, tau, metric) {
    var e = model.errors[tau];
    if (!e) return null;
    if (metric === 'track') return e.meanTrack;
    if (metric === 'intensity') return e.meanInt;
    if (metric === 'bias') return e.meanBias;
    return null;
}

window.switchScorecardTab = function (tab) {
    ['track', 'intensity', 'bias'].forEach(function (t) {
        var el = document.getElementById('scorecard-table-' + t);
        if (el) el.style.display = (t === tab) ? '' : 'none';
    });
    // Update tab button active state
    document.querySelectorAll('.scorecard-tab').forEach(function (btn) {
        btn.classList.toggle('active', btn.textContent.toLowerCase().indexOf(tab) !== -1 ||
            (tab === 'track' && btn.textContent.indexOf('Track') !== -1) ||
            (tab === 'intensity' && btn.textContent.indexOf('MAE') !== -1) ||
            (tab === 'bias' && btn.textContent.indexOf('Bias') !== -1));
    });
};

/**
 * Load SHIPS LSDIAG environmental data.
 */
function loadSHIPSData(storm) {
    if (!storm.atcf_id || _shipsData) return;

    var basin = storm.atcf_id.substring(0, 2).toUpperCase();
    if (basin !== 'AL' && basin !== 'EP' && basin !== 'CP') {
        _envSetSrc('ships', 'none', 'SHIPS covers the Atlantic and East/Central Pacific only.');
        return;
    }

    _envSetSrc('ships', 'loading');

    var url = API_BASE + '/global/ships?atcf_id=' + encodeURIComponent(storm.atcf_id);
    fetch(url).then(function (r) { return r.json(); }).then(function (data) {
        _shipsData = data;
        if (data.available && data.cases && data.cases.length > 0) {
            _envSetSrc('ships', 'ready', data.n_cases + ' six-hourly cases');
        } else {
            data.available = false;
            _envSetSrc('ships', 'none', (data.reason || 'No SHIPS data for this storm') + '.');
        }
    }).catch(function (err) {
        _envSetSrc('ships', 'error', 'SHIPS could not be loaded.');
        console.warn('SHIPS load error:', err);
    });
}

// ═══════════════════════════════════════════════════════════════
// TC-PRIMED ERA5 ENVIRONMENTAL DIAGNOSTICS
// ═══════════════════════════════════════════════════════════════

var _envPanelVisible = false;

/**
 * Toggle the Environment panel (separate from Scorecard).
 */
window.toggleEnvironment = function () {
    _envPanelVisible = !_envPanelVisible;
    var panel = document.getElementById('environment-panel');
    var btn = document.getElementById('env-toggle-btn');
    if (!panel) return;

    if (_envPanelVisible) {
        panel.style.display = '';
        if (btn) btn.classList.add('active');

        // Build the environment panel content
        renderEnvironmentPanel();
        if (selectedStorm && !selectedStorm.atcf_id) {
            // Both sources are keyed by ATCF ID, which IBTrACS lacks for
            // most storms outside the NHC/JTWC era
            _envSetSrc('tcprimed', 'none', 'Not available: this storm has no ATCF ID.');
            _envSetSrc('ships', 'none', 'Not available: this storm has no ATCF ID.');
        }

        // Load data if needed
        if (!_tcprimedEnvData && selectedStorm && selectedStorm.atcf_id) {
            loadTCPrimedEnvData(selectedStorm);
        }
        if (!_shipsData && selectedStorm && selectedStorm.atcf_id) {
            loadSHIPSData(selectedStorm);
        }

        // Scroll into view
        setTimeout(function () {
            panel.scrollIntoView({ behavior: 'smooth', block: 'start' });
        }, 100);
    } else {
        panel.style.display = 'none';
        if (btn) btn.classList.remove('active');
    }
};

/**
 * Environment panel: the storm's environment along its track as STACKED
 * panels on one shared time axis — one quantity and one unit per panel —
 * from one source at a time: ERA5 via TC-PRIMED (global, 1998+) or SHIPS
 * (Atlantic, East/Central Pacific). It replaced a single chart that stacked
 * up to four y-axes and needed fifteen variable toggles to stay legible.
 * The current IR frame time is a cursor across every panel, and the
 * storm's peak is marked, so the environment reads against the imagery.
 */
var _envSrc = null;                                    // 'tcprimed' | 'ships'
var _envSrcInfo = { tcprimed: { state: 'idle', note: '' }, ships: { state: 'idle', note: '' } };
var _envCursorDt = null;
var _envPanelsOn = null;                               // { src: { panelId: bool } }
var _envWired = false;

// The panels each source offers. `on` = shown by default; the rest are one
// tick away in the Panels list. Series colors are mid-tone so they hold on
// both themes; dash patterns separate lines within a panel without color.
var _ENV_PANELS = {
    tcprimed: [
        { id: 'pi', title: 'Potential intensity', unit: 'kt', on: true, intensity: true, series: [
            { v: 'potential_intensity_theoretical', label: 'Theoretical MPI', color: '#8b5cf6' },
            { v: 'potential_intensity_empirical', label: 'Empirical MPI', color: '#c084fc', dash: 'dash' } ] },
        { id: 'shear', title: 'Vertical wind shear', unit: 'm/s', on: true, series: [
            { v: 'shear_magnitude_deep', label: '850–200 hPa', color: '#ef4444' },
            { v: 'shear_magnitude_shallow', label: '850–500 hPa', color: '#f97316', dash: 'dash' },
            { v: 'shear_generalized_inner', label: 'Generalized', color: '#ca8a04', dash: 'dot' } ] },
        { id: 'rh', title: 'Relative humidity', unit: '%', on: true, series: [
            { v: 'rh_mid', label: '700 hPa', color: '#10b981' },
            { v: 'rh_low', label: '850 hPa', color: '#0d9488', dash: 'dash' } ] },
        { id: 'sst', title: 'Sea-surface temperature', unit: '°C', on: true, series: [
            { v: 'sst', label: 'SST', color: '#0ea5e9', k2c: true } ] },
        { id: 'pw', title: 'Precipitable water', unit: 'kg/m²', series: [
            { v: 'precipitable_water_inner', label: 'Near the center', color: '#3b82f6' } ] },
        { id: 'sdir', title: 'Shear heading', unit: '°', series: [
            { v: 'shear_direction_deep', label: '850–200 hPa', color: '#ea580c', markers: true } ] },
        { id: 'div', title: '200-hPa divergence', unit: '10⁻⁶ s⁻¹', series: [
            { v: 'divergence_200', label: '200 hPa', color: '#d97706' } ] },
        { id: 'vort', title: '850-hPa vorticity', unit: '10⁻⁵ s⁻¹', series: [
            { v: 'vorticity_850', label: '850 hPa', color: '#db2777' } ] },
        { id: 'wc', title: 'Warm-core anomaly', unit: 'K', series: [
            { v: 'warm_core_max', label: 'Largest over levels', color: '#e11d48' } ] },
        { id: 'cps', title: 'Phase-space B', unit: 'm', series: [
            { v: 'cyclone_phase_space_b_parameter', label: 'Thermal asymmetry', color: '#9333ea' } ] }
    ],
    ships: [
        { id: 'pi', title: 'Potential intensity', unit: 'kt', on: true, intensity: true, series: [
            { v: 'VMPI', label: 'VMPI', color: '#8b5cf6' } ] },
        { id: 'shear', title: 'Vertical wind shear', unit: 'kt', on: true, series: [
            { v: 'SHDC', label: 'SHDC (0–500 km, vortex removed)', color: '#ef4444' },
            { v: 'SHRD', label: 'SHRD (200–800 km)', color: '#f97316', dash: 'dash' },
            { v: 'SHGC', label: 'SHGC (generalized)', color: '#ca8a04', dash: 'dot' } ] },
        { id: 'rh', title: 'Relative humidity', unit: '%', on: true, series: [
            { v: 'RHMD', label: 'RHMD (700–500 hPa)', color: '#10b981' },
            { v: 'RHLO', label: 'RHLO (850–700 hPa)', color: '#0d9488', dash: 'dash' } ] },
        { id: 'sst', title: 'Sea-surface temperature', unit: '°C', on: true, series: [
            { v: 'RSST', label: 'RSST', color: '#0ea5e9' } ] },
        { id: 'ohc', title: 'Ocean heat content', unit: 'kJ/cm²', series: [
            { v: 'COHC', label: 'COHC', color: '#0891b2' } ] },
        { id: 'pw', title: 'Precipitable water', unit: 'mm', series: [
            { v: 'MTPW', label: 'MTPW', color: '#3b82f6' } ] },
        { id: 'div', title: '200-hPa divergence', unit: '10⁻⁷ s⁻¹', series: [
            { v: 'D200', label: 'D200', color: '#d97706' } ] },
        { id: 't200', title: '200-hPa temperature', unit: '°C', series: [
            { v: 'T200', label: 'T200', color: '#db2777' } ] }
    ]
};
var _ENV_SRC_NAME = { tcprimed: 'ERA5 · TC-PRIMED', ships: 'SHIPS' };
var _ENV_FOOT = {
    tcprimed: 'ERA5 reanalysis via NOAA TC-PRIMED, every 6 h. Shear is averaged 0–500 km from the center; relative humidity 0–300 km.',
    ships: 'SHIPS developmental data (LSDIAG): each 6-hourly case at its analysis time (τ = 0).'
};

function _envPrefs() {
    if (_envPanelsOn) return _envPanelsOn;
    _envPanelsOn = { tcprimed: {}, ships: {} };
    try {
        var j = JSON.parse(localStorage.getItem('ga-env-panels') || 'null');
        if (j && typeof j === 'object') { _envPanelsOn.tcprimed = j.tcprimed || {}; _envPanelsOn.ships = j.ships || {}; }
    } catch (e) {}
    return _envPanelsOn;
}
function _envPanelOn(src, p) {
    var m = _envPrefs()[src];
    return (m && m[p.id] != null) ? !!m[p.id] : !!p.on;
}

// One series of one source as {x, y}, or null when the source lacks it.
function _envSeries(src, s) {
    var x = [], y = [];
    if (src === 'tcprimed') {
        var D = _tcprimedEnvData, meta = TCPRIMED_VAR_META[s.v];
        if (!D || !D.available || !meta || !D.diagnostics) return null;
        var sv = meta.srcVar || s.v, raw = D.diagnostics[sv];
        if (!raw) return null;
        var vals = meta.extract(raw, D.variable_meta ? D.variable_meta[sv] : null) || [];
        for (var i = 0; i < Math.min(D.times.length, vals.length); i++) {
            var v = vals[i];
            if (v == null || D.times[i] == null || !isFinite(v)) continue;
            x.push(D.times[i]); y.push(s.k2c ? v - 273.15 : v);
        }
    } else {
        var S = _shipsData;
        if (!S || !S.available || !S.cases) return null;
        S.cases.forEach(function (c) {
            var ser = c.predictors && c.predictors[s.v], it = c.init_time;
            if (!ser || !it || it.length < 10) return;
            for (var j = 0; j < ser.length; j++) {
                if (ser[j].tau !== 0) continue;
                if (ser[j].val != null && isFinite(ser[j].val)) {
                    x.push(it.substring(0, 4) + '-' + it.substring(4, 6) + '-' + it.substring(6, 8) + 'T' + it.substring(8, 10) + ':00');
                    y.push(ser[j].val);
                }
                break;
            }
        });
    }
    return x.length ? { x: x, y: y } : null;
}

// Best-track intensity (the same 6-hourly track the timeline draws)
function _envIntensity() {
    var t = selectedStorm && allTracks[selectedStorm.sid], x = [], y = [];
    if (t) t.forEach(function (p) { if (p.t && p.w != null) { x.push(p.t); y.push(p.w); } });
    if (!x.length && _tcprimedEnvData && _tcprimedEnvData.storm_metadata) {
        var I = _tcprimedEnvData.storm_metadata.intensity || [], T = _tcprimedEnvData.times || [];
        for (var i = 0; i < Math.min(I.length, T.length); i++) if (I[i] != null) { x.push(T[i]); y.push(I[i]); }
    }
    return x.length ? { x: x, y: y } : null;
}

// Loader → panel: a source's state is idle | loading | ready | none | error.
function _envSetSrc(src, state, note) {
    _envSrcInfo[src] = { state: state, note: note || '' };
    if (!_envPanelVisible) return;
    _envPickSource();
    _envRender();
}

// Keep the reader's last choice when it has data; otherwise ERA5, else SHIPS.
function _envPickSource() {
    var pref = null;
    try { pref = localStorage.getItem('ga-env-src'); } catch (e) {}
    var ready = function (k) { return _envSrcInfo[k] && _envSrcInfo[k].state === 'ready'; };
    if (_envSrc && ready(_envSrc)) return;
    if (pref && ready(pref)) { _envSrc = pref; return; }
    if (ready('tcprimed')) { _envSrc = 'tcprimed'; return; }
    if (ready('ships')) { _envSrc = 'ships'; return; }
    if (!_envSrc) _envSrc = (pref === 'ships') ? 'ships' : 'tcprimed';
}

function renderEnvironmentPanel() {
    var container = document.getElementById('environment-content');
    if (!container) return;
    container.innerHTML =
        '<div class="env-top">' +
            '<div class="env-src" role="group" aria-label="Data source">' +
                '<button type="button" data-src="tcprimed" title="ERA5 reanalysis via NOAA TC-PRIMED: every basin, 1998 onward">ERA5 <span>TC-PRIMED</span></button>' +
                '<button type="button" data-src="ships" title="SHIPS developmental data (LSDIAG): Atlantic and East/Central Pacific">SHIPS</button>' +
            '</div>' +
            '<div class="env-pick">' +
                '<button type="button" class="env-pick-btn" aria-expanded="false" title="Choose which panels to show">' +
                    '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" aria-hidden="true"><rect x="3" y="4" width="18" height="4" rx="1"/><rect x="3" y="10" width="18" height="4" rx="1"/><rect x="3" y="16" width="18" height="4" rx="1"/></svg>' +
                    'Panels <b id="env-pick-n"></b></button>' +
                '<div class="env-pick-pop" id="env-pick-pop" hidden></div>' +
            '</div>' +
        '</div>' +
        '<div id="env-status" class="env-status"></div>' +
        '<div id="env-figure" class="env-figure js-theme-ignore"></div>' +
        '<div id="env-foot" class="env-foot"></div>';
    if (!_envWired) {
        _envWired = true;
        container.addEventListener('click', function (e) {
            var b = e.target.closest ? e.target.closest('button') : null;
            if (!b || !container.contains(b)) return;
            if (b.dataset.src) {
                if (b.disabled || b.dataset.src === _envSrc) return;
                _envSrc = b.dataset.src;
                try { localStorage.setItem('ga-env-src', _envSrc); } catch (er) {}
                _envRender();
            } else if (b.classList.contains('env-pick-btn')) {
                var pop = document.getElementById('env-pick-pop');
                pop.hidden = !pop.hidden;
                b.setAttribute('aria-expanded', pop.hidden ? 'false' : 'true');
            } else if (b.classList.contains('env-pick-reset')) {
                _envPrefs()[_envSrc] = {};
                _envSavePrefs(); _envRender();
            }
        });
        container.addEventListener('change', function (e) {
            var cb = e.target;
            if (!cb || cb.type !== 'checkbox' || !cb.dataset.pid) return;
            _envPrefs()[_envSrc][cb.dataset.pid] = cb.checked;
            _envSavePrefs(); _envRender(true);
        });
        document.addEventListener('mousedown', function (e) {
            var pop = document.getElementById('env-pick-pop');
            if (!pop || pop.hidden) return;
            var wrap = pop.parentNode;
            if (wrap && !wrap.contains(e.target)) {
                pop.hidden = true;
                var b2 = wrap.querySelector('.env-pick-btn'); if (b2) b2.setAttribute('aria-expanded', 'false');
            }
        });
        // the figure's annotation colors and key wrapping are set at render:
        // redraw on a theme flip or a resize
        document.documentElement.addEventListener('theme:change', function () {
            if (_envPanelVisible) setTimeout(function () { _envRender(true); }, 0);
        });
        var _envRsz = null;
        window.addEventListener('resize', function () {
            clearTimeout(_envRsz);
            _envRsz = setTimeout(function () { if (_envPanelVisible) _envRender(true); }, 250);
        });
    }
    _envPickSource();
    _envRender();
}
function _envSavePrefs() {
    try { localStorage.setItem('ga-env-panels', JSON.stringify(_envPrefs())); } catch (e) {}
}

// Source switch, status line, Panels list and footnote for the current source.
function _envRenderChrome() {
    var info = _envSrcInfo[_envSrc] || {};
    document.querySelectorAll('#environment-content .env-src button').forEach(function (b) {
        var k = b.dataset.src, st = (_envSrcInfo[k] || {}).state;
        b.classList.toggle('active', k === _envSrc);
        b.setAttribute('aria-pressed', k === _envSrc ? 'true' : 'false');
        b.disabled = (st === 'none' || st === 'error') && k !== _envSrc;
        b.classList.toggle('is-na', st === 'none' || st === 'error');
        if (st === 'none' || st === 'error') b.title = _ENV_SRC_NAME[k] + ': ' + (_envSrcInfo[k].note || 'not available');
    });
    var stEl = document.getElementById('env-status');
    if (stEl) {
        stEl.textContent = info.state === 'loading' ? 'Loading ' + _ENV_SRC_NAME[_envSrc] + '…'
            : (info.note || '');
        stEl.classList.toggle('is-warn', info.state === 'none' || info.state === 'error');
    }
    var foot = document.getElementById('env-foot');
    if (foot) foot.textContent = info.state === 'ready' ? (_ENV_FOOT[_envSrc] || '') : '';
    var list = document.getElementById('env-pick-pop'), nEl = document.getElementById('env-pick-n');
    var pickBtn = document.querySelector('#environment-content .env-pick-btn');
    if (pickBtn) pickBtn.disabled = info.state !== 'ready';
    if (!list || info.state !== 'ready') { if (nEl) nEl.textContent = ''; return; }
    var on = 0, avail = 0, rows = _ENV_PANELS[_envSrc].map(function (p) {
        var has = p.series.some(function (s) { return !!_envSeries(_envSrc, s); });
        var chk = has && _envPanelOn(_envSrc, p);
        if (has) avail++;
        if (chk) on++;
        return '<label class="env-pick-row' + (has ? '' : ' is-na') + '"' + (has ? '' : ' title="No data for this storm"') + '>' +
            '<input type="checkbox" data-pid="' + p.id + '"' + (chk ? ' checked' : '') + (has ? '' : ' disabled') + '>' +
            '<span class="env-pick-name">' + p.title + '</span><span class="env-pick-unit">' + p.unit + '</span></label>';
    }).join('');
    list.innerHTML = '<div class="env-pick-head">Panels<button type="button" class="env-pick-reset">Reset</button></div>' + rows;
    if (nEl) nEl.textContent = on + '/' + avail;
}

function _envDashGlyph(d) { return d === 'dash' ? '╍╍' : (d === 'dot' ? '┅┅' : '━━'); }

// The stacked figure: one Plotly plot, one shared date axis, a y-domain per
// panel, titles and line keys as annotations in the gap above each panel.
function _envRender() {
    var fig = document.getElementById('env-figure');
    if (!fig) return;
    _envRenderChrome();
    var info = _envSrcInfo[_envSrc] || {};
    var purge = function () { if (window.Plotly && fig._fullLayout) { try { Plotly.purge(fig); } catch (e) {} } };
    if (info.state !== 'ready') {
        purge();
        fig.style.height = '';
        fig.innerHTML = info.state === 'loading' || info.state === 'idle'
            ? '<div class="env-empty"><div class="tc-spinner"></div></div>' : '';
        return;
    }
    var panels = [];
    _ENV_PANELS[_envSrc].forEach(function (p) {
        if (!_envPanelOn(_envSrc, p)) return;
        var data = p.series.map(function (s) { return { s: s, d: _envSeries(_envSrc, s) }; }).filter(function (o) { return o.d; });
        if (data.length) panels.push({ p: p, data: data });
    });
    if (!panels.length) {
        purge(); fig.style.height = '';
        fig.innerHTML = '<div class="env-empty">No panels selected. Pick some under <b>Panels</b>.</div>';
        return;
    }
    if (!fig._fullLayout) fig.innerHTML = '';

    var T = _tcaPlotlyBase(), ink = T.font.color;
    var axisC = (T.xaxis && T.xaxis.tickfont && T.xaxis.tickfont.color) || '#5b6573';
    var grid = (T.xaxis && T.xaxis.gridcolor) || 'rgba(15,22,35,0.08)';
    var n = panels.length, PH = 88, GAP = 46, A = n * (PH + GAP), MB = 24;
    var plotW = Math.max(200, (fig.clientWidth || 340) - 44);
    var inten = _envIntensity();
    var traces = [], ann = [], xmin = null, xmax = null;
    var span = function (xs) { xs.forEach(function (x) { if (xmin === null || x < xmin) xmin = x; if (xmax === null || x > xmax) xmax = x; }); };
    var layout = {
        paper_bgcolor: 'rgba(0,0,0,0)', plot_bgcolor: 'rgba(0,0,0,0)',
        font: { family: T.font.family, color: ink, size: 10 },
        hoverlabel: T.hoverlabel, hovermode: 'x unified', showlegend: false,
        margin: { l: 36, r: 8, t: 0, b: MB }, height: A + MB, dragmode: false
    };
    panels.forEach(function (P, i) {
        var yk = i === 0 ? 'y' : 'y' + (i + 1), yl = i === 0 ? 'yaxis' : 'yaxis' + (i + 1);
        var topPx = i * (PH + GAP) + GAP, botPx = topPx + PH;
        layout[yl] = {
            domain: [1 - botPx / A, 1 - topPx / A], anchor: 'x',
            gridcolor: grid, zeroline: false, showline: false, fixedrange: true,
            tickfont: { size: 9.5, color: axisC }, nticks: 4, ticks: ''
        };
        if (P.p.unit === '°' ) { layout[yl].range = [0, 360]; layout[yl].tickvals = [0, 90, 180, 270, 360]; }
        if (P.p.intensity && inten) {
            traces.push({ x: inten.x, y: inten.y, xaxis: 'x', yaxis: yk, type: 'scatter', mode: 'lines',
                name: 'Best-track intensity', line: { color: ink, width: 1.4 }, opacity: 0.45,
                hovertemplate: '%{y:.0f} kt<extra>Best track</extra>' });
            span(inten.x);
        }
        P.data.forEach(function (o) {
            var s = o.s;
            traces.push({ x: o.d.x, y: o.d.y, xaxis: 'x', yaxis: yk, type: 'scatter',
                mode: s.markers ? 'markers' : 'lines', name: s.label,
                line: { color: s.color, width: 1.9, dash: s.dash || 'solid' },
                marker: { size: 4.5, color: s.color },
                hovertemplate: '%{y:.' + (Math.abs(o.d.y[0]) >= 100 ? 0 : 1) + 'f} ' + P.p.unit + '<extra>' + s.label + '</extra>' });
            span(o.d.x);
        });
        var keys = P.data.map(function (o) {
            return { t: o.s.label, h: '<span style="color:' + o.s.color + '">' + _envDashGlyph(o.s.dash) + '</span> ' + o.s.label };
        });
        if (P.p.intensity && inten) keys.push({ t: 'Best-track intensity', h: '<span style="color:' + axisC + '">━━</span> Best-track intensity' });
        // Pack the line keys into at most two lines that fit the plot width
        // (a one-line key ran off the right edge of a 340-px drawer).
        var lines = [[]], used = 0;
        keys.forEach(function (k) {
            var w = 22 + k.t.length * 5.4;
            if (used && used + w > plotW && lines.length < 2) { lines.push([]); used = 0; }
            lines[lines.length - 1].push(k.h); used += w + 14;
        });
        ann.push({ xref: 'paper', yref: 'paper', x: 0, xanchor: 'left', y: 1 - (i * (PH + GAP) + 2) / A, yanchor: 'top',
            showarrow: false, align: 'left',
            text: '<b>' + P.p.title + '</b>  <span style="color:' + axisC + '">' + P.p.unit + '</span><br>' +
                  lines.map(function (ln) { return '<span style="font-size:9.5px">' + ln.join('    ') + '</span>'; }).join('<br>'),
            font: { size: 11, color: ink } });
    });
    // the storm's life as the shared x range (data can stop before or after it)
    var track = selectedStorm && allTracks[selectedStorm.sid];
    if (track && track.length) { span([track[0].t, track[track.length - 1].t]); }
    layout.xaxis = {
        type: 'date', anchor: n === 1 ? 'y' : 'y' + n, domain: [0, 1],
        range: [xmin, xmax], tickformat: TCTime.plotly.day, nticks: 6,
        tickfont: { size: 10, color: axisC }, gridcolor: grid, linecolor: grid, fixedrange: true,
        showspikes: true, spikemode: 'across', spikesnap: 'cursor', spikethickness: 1, spikedash: 'solid', spikecolor: axisC
    };
    // shapes[0] = IR-time cursor (moved by _envSetCursor), shapes[1] = peak
    var shapes = [{ type: 'line', xref: 'x', yref: 'paper', x0: _envCursorDt || xmin, x1: _envCursorDt || xmin, y0: 0, y1: 1,
                    line: { color: 'rgba(245,158,11,0.9)', width: 1.5 }, visible: !!_envCursorDt }];
    if (track) {
        var pk = null;
        track.forEach(function (p) { if (p.w != null && (!pk || p.w > pk.w)) pk = p; });
        if (pk) shapes.push({ type: 'line', xref: 'x', yref: 'paper', x0: pk.t, x1: pk.t, y0: 0, y1: 1,
                              line: { color: 'rgba(220,38,38,0.55)', width: 1, dash: 'dash' } });
    }
    layout.shapes = shapes;
    layout.annotations = ann;
    fig.style.height = (A + MB) + 'px';
    gaNewPlot(fig, traces, layout, { responsive: true, displayModeBar: false });
}

// IR clock → Environment cursor (called with the timeline's own marker)
function _envSetCursor(dt) {
    _envCursorDt = dt || null;
    var fig = document.getElementById('env-figure');
    if (!_envPanelVisible || !fig || !fig._fullLayout || !window.Plotly) return;
    try { Plotly.relayout(fig, { 'shapes[0].x0': dt, 'shapes[0].x1': dt, 'shapes[0].visible': !!dt }); } catch (e) {}
}

/**
 * Load TC-PRIMED ERA5-based environmental data.
 */
function loadTCPrimedEnvData(storm) {
    if (!storm.atcf_id || _tcprimedEnvData) return;

    _envSetSrc('tcprimed', 'loading');

    var url = API_BASE + '/global/tcprimed-env?atcf_id=' + encodeURIComponent(storm.atcf_id);
    fetch(url).then(function(r) { return r.json(); }).then(function(data) {
        _tcprimedEnvData = data;
        // Update UI if the environment panel is currently visible
        if (data.available && data.times && data.times.length > 0) {
            _envSetSrc('tcprimed', 'ready', data.times.length + ' analysis times · ' + (data.source || 'TC-PRIMED'));
        } else {
            data.available = false;
            _envSetSrc('tcprimed', 'none', (data.reason || 'No TC-PRIMED data for this storm') + '.');
        }
    }).catch(function(err) {
        _envSetSrc('tcprimed', 'error', 'The ERA5 diagnostics could not be loaded.');
        console.warn('TC-PRIMED env load error:', err);
    });
}

/**
 * Remove SHIPS overlay traces from the main timeline chart.
 */
function removeSHIPSTraces() {
    _shipsTraceIndices = [];
}

/**
 * Clean up scorecard state when switching storms.
 */
function removeScorecard() {
    _scorecardVisible = false;
    _scorecardData = null;
    _shipsData = null;
    _shipsVisible = false;
    _scorecardLastAtcf = null;
    _tcprimedEnvData = null;
    _envPanelVisible = false;
    _envSrc = null;
    _envSrcInfo = { tcprimed: { state: 'idle', note: '' }, ships: { state: 'idle', note: '' } };
    removeSHIPSTraces();
    var panel = document.getElementById('scorecard-panel');
    if (panel) panel.style.display = 'none';
    var envPanel = document.getElementById('environment-panel');
    if (envPanel) envPanel.style.display = 'none';
    var btn = document.getElementById('scorecard-toggle-btn');
    if (btn) {
        btn.classList.remove('active');
        btn.innerHTML = _icon('chartBar') + 'Scorecard';
    }
    var envBtn = document.getElementById('env-toggle-btn');
    if (envBtn) envBtn.classList.remove('active');
}

// ═══════════════════════════════════════════════════════════════
// END FORECAST SCORECARD
// ═══════════════════════════════════════════════════════════════

// ── Hook into state changes for silent URL updates ──
var _origSeekIRFrame = window.seekIRFrame;
window.seekIRFrame = function (val) {
    _origSeekIRFrame(val);
    updateHashSilently();
    // Model sync now handled centrally in updateIRMeta()
};

var _origSwitchColormap = switchColormap;
switchColormap = function (name) {
    _origSwitchColormap(name);
    updateHashSilently();
};
window.switchColormap = switchColormap;

// Restore state from hash on load
document.addEventListener('DOMContentLoaded', function () {
    restoreFromHash();
});

// ── KML Export ─────────────────────────────────────────────────
// Saffir-Simpson color mapping (KML uses aabbggrr format)
var KML_COLORS = {
    'TD':   'ffff8800',   // blue
    'TS':   'ff00cc00',   // green
    'Cat1': 'ff00aaff',   // orange
    'Cat2': 'ff0066ff',   // dark orange
    'Cat3': 'ff0000ff',   // red
    'Cat4': 'ff0000cc',   // dark red
    'Cat5': 'ff0000aa',   // deeper red
};

function _ssCatFromWind(w) {
    if (w == null) return 'TD';
    if (w < 34) return 'TD';
    if (w < 64) return 'TS';
    if (w < 83) return 'Cat1';
    if (w < 96) return 'Cat2';
    if (w < 113) return 'Cat3';
    if (w < 137) return 'Cat4';
    return 'Cat5';
}

function _escXml(s) {
    return String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

function buildStormKML(stormName, stormYear, stormId, trackPoints) {
    var placemarks = '';

    // Track line
    var coords = [];
    for (var i = 0; i < trackPoints.length; i++) {
        var pt = trackPoints[i];
        coords.push(pt.lo + ',' + pt.la + ',0');
    }
    placemarks += '<Placemark>\n' +
        '  <name>' + _escXml(stormName) + ' Track</name>\n' +
        '  <Style><LineStyle><color>ffffffff</color><width>2</width></LineStyle></Style>\n' +
        '  <LineString><coordinates>' + coords.join(' ') + '</coordinates></LineString>\n' +
        '</Placemark>\n';

    // Individual fix placemarks with intensity coloring
    for (var j = 0; j < trackPoints.length; j++) {
        var p = trackPoints[j];
        var cat = _ssCatFromWind(p.w);
        var color = KML_COLORS[cat] || 'ffffffff';
        var desc = '';
        if (p.w != null) desc += 'Wind: ' + p.w + ' kt\\n';
        if (p.p != null) desc += 'Pressure: ' + p.p + ' hPa\\n';
        desc += 'Category: ' + cat;

        placemarks += '<Placemark>\n' +
            '  <name>' + _escXml(p.t || '') + '</name>\n' +
            '  <description>' + _escXml(desc) + '</description>\n' +
            '  <Style><IconStyle><color>' + color + '</color><scale>0.5</scale>' +
            '<Icon><href>http://maps.google.com/mapfiles/kml/shapes/shaded_dot.png</href></Icon>' +
            '</IconStyle></Style>\n' +
            '  <Point><coordinates>' + p.lo + ',' + p.la + ',0</coordinates></Point>\n' +
            '</Placemark>\n';
    }

    return '<?xml version="1.0" encoding="UTF-8"?>\n' +
        '<kml xmlns="http://www.opengis.net/kml/2.2">\n' +
        '<Document>\n' +
        '  <name>' + _escXml(stormName + ' ' + stormYear) + '</name>\n' +
        '  <description>Track exported from TC-ATLAS (https://tcatlas.org/)</description>\n' +
        placemarks +
        '</Document>\n' +
        '</kml>';
}

function _downloadFile(filename, content, mimeType) {
    TCExport.saveText(content, filename, mimeType);
}

window.downloadStormKML = function () {
    if (!selectedStorm) {
        showToast('No storm selected');
        return;
    }
    var sid = selectedStorm.sid;
    var track = allTracks[sid];
    if (!track || track.length === 0) {
        showToast('No track data available');
        return;
    }
    var name = selectedStorm.name || 'UNNAMED';
    var year = selectedStorm.year || '';
    var kml = buildStormKML(name, year, sid, track);
    var filename = name.replace(/\s+/g, '_') + '_' + year + '.kml';
    _downloadFile(filename, kml, 'application/vnd.google-earth.kml+xml');
    showToast('KML downloaded: ' + filename);
};

// ══════════════════════════════════════════════════════════════════════
// ── FLIGHT-LEVEL RECONNAISSANCE OVERLAY (AOML HRD, 1960–present) ──
// ══════════════════════════════════════════════════════════════════════

var _gaFLVisible = false;
var _gaFLData = null;       // Current mission API response
var _gaFLData1s = null;
var _gaFLData10s = null;
var _gaFLData30s = null;
var _gaFLMissions = null;   // Mission discovery results
var _gaFLMapLayers = [];    // Leaflet layers for cleanup
var _gaFLColorVar = 'fl_wspd_ms';
var _gaFLAutoSync = true;
var _gaFLTooltipOpen = false;
var _gaFLMainAbort = null;  // AbortController for the in-flight mission load
var _gaFLTSHighlight = null;
var _gaFLResVisible = { '1s': false, '10s': true, '30s': false };
var _gaFLMinobVisible = true;
var _gaFLXAxisMode = 'time';
var _gaFLTSOpen = false;


// ── SEAR 10-m estimates (experimental) from MLBT's historical record ─────────
// bin/build_sear_hist_v4.py publishes one file per storm at
// cdn.tcatlas.org/sear-hist/v6/detail/<ATCF>.json: per-ob arrays t (epoch s), lat,
// lon, y (10-m kt, 10-s-peak scale, RMW-corrected), r, az. v4 (2026-12-02) = the
// SEAR tab's record: every flight and vortex message on the real-time chain (Stage 1
// v6.1 / Stage 2 v11) with the ERA5 environment; values from 1-minute data are
// calibrated (cal "1-min", an asterisk), and a vortex-message pass that does not
// count carries nc (sear-hist/v1/ keeps the all-v4/v8 record). Obs are joined by time (+-20 s)
// and aircraft position (<= 8 km), so the same code serves 30-s HDOB missions
// and NOAA's 1-s/10-s HRD files (no tail there).
var _gaSear = null, _gaSearAtcf = null, _gaSearIndex = null, _gaSearIndexReq = null;
var _GA_SEAR_CDN = 'https://cdn.tcatlas.org/sear-hist/v6/detail/';   // v6 (2026-12-09): operational WL150, Stage 2 v13
function _gaSearFetch() {
    var atcf = selectedStorm && selectedStorm.atcf_id ? String(selectedStorm.atcf_id).toUpperCase() : null;
    _gaSear = null; _gaSearAtcf = atcf;
    if (!atcf) return;
    if (!_gaSearIndexReq) {
        _gaSearIndexReq = fetch(_GA_SEAR_CDN + 'index.json', { cache: 'no-cache' }).then(function (r) { return r.ok ? r.json() : null; })
            .then(function (j) { _gaSearIndex = (j && j.storms) || {}; return _gaSearIndex; })
            .catch(function () { _gaSearIndex = {}; return _gaSearIndex; });
    }
    _gaSearIndexReq.then(function (ix) {
        if (!ix[atcf] || _gaSearAtcf !== atcf) return null;   // no CDN probe for storms without a record
        // no-cache = revalidate (304 when unchanged): the files carry a one-day max-age and get republished
        return fetch(_GA_SEAR_CDN + atcf + '.json', { cache: 'no-cache' }).then(function (r) { return r.ok ? r.json() : null; });
    }).then(function (j) {
        if (!j || _gaSearAtcf !== atcf) return;
        _gaSear = j;
        if (_gaFLData) {                                     // mission already on screen: join + redraw
            [_gaFLData1s, _gaFLData10s, _gaFLData30s].forEach(_gaSearAttach);
            _gaFLRenderOnMap();
            _gaFLPopulateVarToggles();
            _gaFLUpdateStatus();
            if (_gaFLTSOpen) _gaFLRenderTimeSeries();
        }
    }).catch(function () {});
}
/** Mission summary line under the mission picker: obs, max FL wind, min P, and
 *  — while the SEAR pill is on and the mission has matches — the max SEAR 10-m. */
function _gaFLUpdateStatus() {
    var status = document.getElementById('ga-fl-frame-status'), json = _gaFLData;
    if (!status || !json) return;
    var summ = json.summary || {};
    var parts = [json.n_obs_raw + ' obs'];
    if (summ.max_fl_wspd_ms != null && summ.max_fl_wspd_ms <= 120) parts.push('Max: ' + Math.round(summ.max_fl_wspd_ms * 1.944) + ' kt');
    var minP = summ.min_sfcpr_hpa != null ? summ.min_sfcpr_hpa : summ.min_static_pres_hpa;
    if (minP != null && minP >= 850) parts.push('Min P: ' + minP + ' hPa');
    var max1s = summ.max_fl_wspd_ms_1s;
    var maxKt10 = summ.max_fl_wspd_ms != null ? Math.round(summ.max_fl_wspd_ms * 1.944) : null;
    var maxKt1s = max1s != null && max1s <= 120 ? Math.round(max1s * 1.944) : null;
    if (maxKt1s != null && maxKt10 != null && maxKt1s > maxKt10) {
        parts.push('(1s: ' + maxKt1s + ' kt)');
    }
    status.textContent = parts.join(' \u00b7 ');
    if (_gaFLVarsVisible.sear_kt) {
        var best = null;
        [_gaFLData10s, _gaFLData30s, _gaFLData1s].forEach(function (ds) {
            if (!ds) return;
            for (var i = 0; i < ds.length; i++) if (ds[i].sear_kt != null && (!best || ds[i].sear_kt > best.sear_kt)) best = ds[i];
        });
        // Pass maxima in this mission's time window: leg maxima and the fix operator's VDM-based
        // passes (the eyewall passes older 1-s / 30-s legs miss; MLBT ruling 45).
        var bestPass = null, base = _gaSearMissionBaseMs(), ds0 = _gaFLData10s || _gaFLData30s || _gaFLData1s;
        if (_gaSear && _gaSear.passes && base != null && ds0 && ds0.length) {
            var w0 = base + (ds0[0].time_sec - 900) * 1000, w1 = base + (ds0[ds0.length - 1].time_sec + 900) * 1000;   // the file's own span +-15 min
            _gaSear.passes.forEach(function (p) {
                var tp = Date.parse(p.t), v = p.y_corr_kt != null ? p.y_corr_kt : p.y_kt;
                // a pass above its crossing's flight-level maximum (the real-time gate), or a vortex-message pass that
                // does not count (v4 nc), never sets the maximum
                if (v != null && !p.gate && !p.nc && tp >= w0 && tp <= w1 && (!bestPass || v > bestPass.v)) bestPass = { v: v, p: p };
            });
        }
        var useObs = best && (!bestPass || best.sear_kt >= Math.round(bestPass.v));
        if (best || bestPass) {
            var sp = document.createElement('span');
            sp.style.color = '#be185d';
            if (useObs) {
                sp.title = 'Experimental SEAR 10-m wind estimate (MLBT record), maximum over this mission' +
                    (best.sear_r_km != null ? ' \u2014 ' + best.time + ' UTC, ' + _gaSearWhere(best.sear_az, best.sear_r_km) : '');
                sp.textContent = ' \u00b7 SEAR max: ' + best.sear_kt + ' kt';
            } else {
                var fix = String(bestPass.p.src || '').indexOf('fix') === 0;
                sp.title = 'Experimental SEAR 10-m wind estimate (MLBT record) for the strongest ' +
                    (fix ? 'center-fix pass (from the VDM\u2019s max 10-s flight-level wind, ' + (bestPass.p.fl_peak_kt || '?') + ' kt)' : 'eyewall pass') +
                    ' at ' + _gaTime(bestPass.p.t) + (fix ? ' \u2014 a pass these flight-level files do not sample' : '');
                var cal1 = bestPass.p.cal === '1-min';
                if (cal1) sp.title += ' \u2014 * calibrated from 1-minute data, which read a few percent low uncorrected';
                sp.textContent = ' \u00b7 SEAR max: ' + Math.round(bestPass.v) + (cal1 ? '*' : '') + ' kt' + (fix ? ' (VDM fix)' : '');
            }
            if (_gaSear.era === 'extrapolated') {   // SEAR is trained on 1997+ data (MLBT ruling 54)
                sp.textContent += ' (pre-1997, extrapolated)';
                sp.title += ' \u2014 this storm predates SEAR\u2019s 1997+ training data (older aircraft navigation and an ERA5 or SHIPS environment); treat as an extrapolation.';
            }
            status.appendChild(sp);
        }
    }
}
function _gaSearHasData() {
    var ds = _gaFLData10s || _gaFLData30s || _gaFLData1s;
    if (!_gaSear || !ds) return false;
    for (var i = 0; i < ds.length; i++) if (ds[i].sear_kt != null) return true;
    return false;
}
function _gaSearMissionBaseMs() {
    var sel = document.getElementById('ga-fl-mission-select');
    var m = (_gaFLMissions && sel) ? _gaFLMissions[sel.selectedIndex] : null;
    if (!m || !m.datetime) return null;
    var t = Date.parse(String(m.datetime).slice(0, 10) + 'T00:00:00Z');
    return isNaN(t) ? null : t;
}
function _gaSearAttach(obs) {
    if (!obs || !obs.length) return;
    var S = _gaSear && _gaSear.obs, base = _gaSearMissionBaseMs();
    if (!S || base == null) { for (var z = 0; z < obs.length; z++) obs[z].sear_kt = null; return; }
    var T = S.t, n = T.length;
    for (var i = 0; i < obs.length; i++) {
        var o = obs[i]; o.sear_kt = null; o.sear_r_km = null; o.sear_az = null;
        if (o.time_sec == null || o.lat == null || o.lon == null) continue;
        var ts = base / 1000 + o.time_sec;
        var lo = 0, hi = n;                                   // first record at >= ts - 20 s
        while (lo < hi) { var mid = (lo + hi) >> 1; if (T[mid] < ts - 20) lo = mid + 1; else hi = mid; }
        var best = -1, bd = 8.0, cl = Math.cos(o.lat * Math.PI / 180);
        for (var k = lo; k < n && T[k] <= ts + 20; k++) {
            var dy = (S.lat[k] - o.lat) * 111.32, dx = (S.lon[k] - o.lon) * 111.32 * cl;
            var d = Math.sqrt(dx * dx + dy * dy);
            if (d <= bd) { bd = d; best = k; }
        }
        if (best >= 0) { o.sear_kt = S.y[best]; o.sear_r_km = S.r[best]; o.sear_az = S.az[best]; }
    }
}
function _gaSearWhere(az, rKm) {
    if (az == null || rKm == null) return '';
    var c = ['N', 'NE', 'E', 'SE', 'S', 'SW', 'W', 'NW'][Math.round(((az % 360) + 360) % 360 / 45) % 8];
    return c + ' ' + Math.round(rKm) + ' km (' + Math.round(rKm * 0.5399568) + ' n mi) of center';
}

function _gaFLReset() {
    _gaFLVisible = false;
    _gaFLData = null;
    _gaFLData1s = null;
    _gaFLData10s = null;
    _gaFLData30s = null;
    _gaFLMissions = null;
    if (_gaFLMainAbort) { _gaFLMainAbort.abort(); _gaFLMainAbort = null; }
    if (_gaFL1sTimer) { clearTimeout(_gaFL1sTimer); _gaFL1sTimer = null; }
    _gaFL1sFireNow = null;
    if (_gaFL1sAbort) { _gaFL1sAbort.abort(); _gaFL1sAbort = null; }
    _gaFLTSOpen = false;
    _gaFLClientCache = {};
    _gaSear = null; _gaSearAtcf = null;
    // Must clear with the storm — otherwise the next storm, which may well have
    // HRD flight-level data, keeps routing mission loads through the HDOB path.
    _gaHdobMode = false;
    _gaHdobMissions = [];
    _gaFLRemoveFromMap();
    var btn = document.getElementById('ga-fl-toggle-btn');
    if (btn) btn.classList.remove('active');
    var controls = document.getElementById('ga-fl-controls');
    if (controls) controls.style.display = 'none';
    var ts = document.getElementById('ga-fl-ts-panel');
    if (ts) ts.style.display = 'none';
}
window._gaFLReset = _gaFLReset;

function _gaFLWindColor(wspd) {
    // m/s in; recon kt scale (shared with the RT monitor) out.
    return wspd == null ? '#9ca3af' : _gaReconWindColorKt(wspd * 1.944);
}

function _gaFLTempColor(t) {
    // Blue (cold) → cyan → green → yellow → red (warm)
    if (t == null) return '#475569';
    if (t < -20) return '#3b82f6';
    if (t < -10) return '#06b6d4';
    if (t < 0)   return '#22d3ee';
    if (t < 10)  return '#34d399';
    if (t < 20)  return '#fbbf24';
    if (t < 25)  return '#fb923c';
    if (t < 30)  return '#f87171';
    return '#dc2626';
}

function _gaFLThetaEColor(te) {
    // Cool → warm scale for equivalent potential temperature (K)
    if (te == null) return '#475569';
    if (te < 330) return '#3b82f6';
    if (te < 340) return '#06b6d4';
    if (te < 345) return '#34d399';
    if (te < 350) return '#a3e635';
    if (te < 355) return '#fbbf24';
    if (te < 360) return '#fb923c';
    if (te < 365) return '#f87171';
    return '#dc2626';
}

function _gaFLColorByVar(val) {
    if (_gaFLColorVar === 'fl_wspd_ms') return _gaFLWindColor(val);
    if (_gaFLColorVar === 'temp_c' || _gaFLColorVar === 'dewpoint_c') return _gaFLTempColor(val);
    if (_gaFLColorVar === 'theta_e') return _gaFLThetaEColor(val);
    return val != null ? '#60a5fa' : '#475569';
}

window.gaFLSetColorVar = function (varName) {
    _gaFLColorVar = varName;
    // Update button active states
    var btns = document.querySelectorAll('.ga-fl-color-btn');
    btns.forEach(function (b) {
        if (b.getAttribute('data-var') === varName) {
            b.classList.add('active');
        } else {
            b.classList.remove('active');
        }
    });
    // Update legend and re-render map with new coloring
    _gaFLInjectLegend();
    if (_gaFLData) _gaFLRenderOnMap();
};

window.toggleGlobalFLOverlay = function () {
    var btn = document.getElementById('ga-fl-toggle-btn');
    var controls = document.getElementById('ga-fl-controls');

    if (_gaFLVisible) {
        _ga('ga_fl_toggle', { visible: false, sid: selectedStorm ? selectedStorm.sid : null });
        _gaFLVisible = false;
        if (btn) btn.classList.remove('active');
        if (controls) controls.style.display = 'none';
        _gaFLRemoveFromMap();
        return;
    }

    _ga('ga_fl_toggle', { visible: true, sid: selectedStorm ? selectedStorm.sid : null });
    _gaFLVisible = true;
    if (btn) btn.classList.add('active');
    if (controls) controls.style.display = '';

    if (_gaFLData && detailMap) {
        _gaFLRenderOnMap();
        return;
    }

    if (selectedStorm) {
        _gaFLDiscoverMissions(selectedStorm);
    }
};

function _gaFLDiscoverMissions(storm) {
    var status = document.getElementById('ga-fl-frame-status');
    if (status) status.textContent = 'Searching\u2026';

    // Start VDM + MINOB fetch in parallel — only needs storm info, not mission
    _vdmFetch();
    _minobFetch();
    _gaSearFetch();

    var url = API_BASE + '/global/flightlevel/missions?storm_name=' +
        encodeURIComponent(storm.name) + '&year=' + storm.year;

    fetch(url)
        .then(function (r) { if (!r.ok) throw new Error(r.status); return r.json(); })
        .then(function (json) {
            if (!json.success || !json.missions || json.missions.length === 0) {
                // HRD publishes 1-Hz flight-level files only for the research
                // sorties it chose to archive — nothing at all for whole basins
                // and seasons (Kenna 2002 has none, though NHC holds two USAF
                // HDOB missions for it). Fall back to the HDOBs, which cover
                // every storm recon flew, before declaring no data.
                _gaHdobFallback(status);
                return;
            }
            _gaFLMissions = json.missions;
            _gaFLPopulateMissionDropdown();
            if (status) status.textContent = json.missions.length + ' mission(s)';
            _gaFLSyncToIRFrame();
            // Fetch max wind stats for all missions (populates dropdown labels)
            _gaFLFetchMissionStats(storm);
        })
        .catch(function (e) {
            TCErrors.show(status, e, 'the recon missions', function () { _gaFLDiscoverMissions(storm); });
        });
}

// ── HDOB fallback for storms HRD never archived ──────────────────────────
//
// The HDOB obs are already fetched by _minobFetch() for the gap-fill overlay;
// this promotes them to the mission picker's primary source when HRD has
// nothing, converting each ob into the flight-level schema so every existing
// renderer (map barbs, time series, cross-section) works untouched.

var _gaHdobMode = false;      // dropdown is serving HDOB missions, not HRD
var _gaHdobMissions = [];

/** Wait for the in-flight MINOB/HDOB fetch, then populate from it. */
function _gaHdobFallback(status, _tries) {
    _tries = _tries || 0;
    var flStatus = document.getElementById('ga-fl-status');
    // ~90 s ceiling: the first open of a long storm has the server walking
    // >1000 archive files (parallel now, but still tens of seconds); later
    // opens hit the GCS/edge cache in well under a second.
    if (!minobDone && _tries < 180) {
        if (status) status.textContent = _tries < 30 ? 'Searching HDOBs…'
            : 'Searching HDOBs… (first load of a long storm can take a minute)';
        setTimeout(function () { _gaHdobFallback(status, _tries + 1); }, 500);
        return;
    }
    var missions = (minobData && minobData.length) ? _gaHdobMissionList() : [];
    if (!missions.length) {
        if (status) status.textContent = 'No FL or HDOB data';
        if (flStatus) flStatus.textContent = 'No data';
        return;
    }
    _gaHdobMode = true;
    _gaHdobMissions = missions;
    _gaFLMissions = missions;
    _gaFLPopulateMissionDropdown();
    if (status) {
        status.textContent = missions.length + ' HDOB mission(s) · no HRD FL';
        status.title = 'AOML/HRD archives no flight-level file for this storm; '
            + 'these are NHC recon-archive HDOBs.';
    }
    _gaFLSyncToIRFrame();
}

/** Group the loaded HDOB obs into mission entries shaped like HRD's. */
function _gaHdobMissionList() {
    var byKey = {};
    for (var i = 0; i < minobData.length; i++) {
        var o = minobData[i];
        if (!o.time || o.lat == null || o.lon == null) continue;
        var day = o.time.substring(0, 10);
        var key = (o.mission_id || '') + '|' + (o.aircraft || '') + '|' + day;
        var m = byKey[key];
        if (!m) {
            m = byKey[key] = {
                mission_id: o.mission_id || 'HDOB',
                aircraft_code: o.aircraft || '',
                aircraft: o.aircraft || '',
                datetime: day, sortie: '', n_obs: 0,
                start_time: o.time, end_time: o.time,
                source: 'hdob', file_url: 'hdob:' + key
            };
        }
        m.n_obs++;
        if (o.time < m.start_time) m.start_time = o.time;
        if (o.time > m.end_time) m.end_time = o.time;
        var w = o.peak_10s_wspd_kt;
        if (w != null && (m.max_wind == null || w > m.max_wind)) m.max_wind = w;
    }
    var out = Object.keys(byKey).map(function (k) { return byKey[k]; });
    out.sort(function (a, b) { return a.start_time < b.start_time ? -1 : 1; });
    return out;
}

/** HDOB ob → the flight-level observation schema the renderers consume. */
function _gaHdobToFLObs(o, baseDay) {
    var hh = parseInt(o.time.substring(11, 13), 10);
    var mm = parseInt(o.time.substring(14, 16), 10);
    var ss = parseInt(o.time.substring(17, 19), 10) || 0;
    var sec = hh * 3600 + mm * 60 + ss;
    // A sortie that crosses 00Z keeps counting up, matching how the HRD path
    // treats a mission's seconds-from-midnight axis.
    if (baseDay && o.time.substring(0, 10) > baseDay) sec += 86400;
    var kt = o.wspd_30s_kt;
    var pres = o.fl_pres_mb != null ? o.fl_pres_mb : null;
    var thetaE = null;
    if (o.temp_c != null && o.dewpt_c != null && pres) {
        // RH from T and Td (Bolton), then the shared θe helper — the legacy
        // HDOB reports a dewpoint, not an RH.
        var es = 6.112 * Math.exp(17.67 * o.temp_c / (o.temp_c + 243.5));
        var e = 6.112 * Math.exp(17.67 * o.dewpt_c / (o.dewpt_c + 243.5));
        var rh = Math.max(1, Math.min(100, 100 * e / es));
        thetaE = _computeThetaE(o.temp_c, rh, pres);
    }
    return {
        time: o.time.substring(11, 19),
        time_sec: sec,
        lat: o.lat, lon: o.lon,
        fl_wspd_ms: kt != null ? +(kt / 1.94384).toFixed(2) : null,
        fl_wdir_deg: o.wdir_deg != null ? o.wdir_deg : null,
        peak_10s_wspd_kt: o.peak_10s_wspd_kt,
        gps_alt_m: o.geo_alt_m != null ? o.geo_alt_m : o.press_alt_m,
        static_pres_hpa: pres,
        temp_c: o.temp_c,
        dewpoint_c: o.dewpt_c,
        sfcpr_hpa: o.sfc_pres_hpa,
        theta_e: thetaE != null ? +thetaE.toFixed(1) : null,
        sfmr_wspd_ms: o.sfmr_wspd_kt != null ? +(o.sfmr_wspd_kt / 1.94384).toFixed(2) : null,
        qc_flagged: !!o.qc_flagged,
        ground_spd_ms: null, true_airspd_ms: null, heading: null,
        track: null, vert_vel_ms: null, slp_hpa: null,
        extrapolated_sfc_wspd_ms: null
    };
}

/** Build an HRD-shaped payload for one HDOB mission and hand it to the
 *  existing render path. HDOBs are 30-s (or 1-min) obs, so every resolution
 *  tier points at the same series — there's no 1 Hz to thin. */
function _gaHdobBuildMissionData(mission) {
    var obs = [];
    for (var i = 0; i < minobData.length; i++) {
        var o = minobData[i];
        if ((o.mission_id || '') !== mission.mission_id) continue;
        if ((o.aircraft || '') !== mission.aircraft_code) continue;
        if (o.time.substring(0, 10) !== mission.datetime) continue;
        obs.push(_gaHdobToFLObs(o, mission.datetime));
    }
    obs.sort(function (a, b) { return a.time_sec - b.time_sec; });
    var wspds = obs.map(function (o) { return o.fl_wspd_ms; })
                   .filter(function (v) { return v != null; });
    var alts = obs.map(function (o) { return o.gps_alt_m; })
                  .filter(function (v) { return v != null; });
    var sfcprs = obs.map(function (o) { return o.sfcpr_hpa; })
                    .filter(function (v) { return v != null && v >= 850 && v <= 1100; });
    return {
        success: true,
        observations: obs, obs_1s: null, obs_10s: obs, obs_30s: obs,
        mission_id: mission.mission_id,
        source_file: mission.mission_id + ' (' + mission.aircraft_code + ')',
        source_url: 'https://www.nhc.noaa.gov/archive/recon/',
        n_obs: obs.length, n_obs_raw: obs.length,
        has_1s: false, has_storm_relative: false,
        center_lat: null, center_lon: null,
        source: 'hdob',
        summary: {
            max_fl_wspd_ms: wspds.length ? +Math.max.apply(null, wspds).toFixed(1) : null,
            min_sfcpr_hpa: sfcprs.length ? +Math.min.apply(null, sfcprs).toFixed(1) : null,
            max_fl_wspd_ms_1s: null, min_sfcpr_hpa_1s: null,
            total_obs_1hz: obs.length,
            mean_alt_m: alts.length
                ? Math.round(alts.reduce(function (a, b) { return a + b; }, 0) / alts.length)
                : null,
            start_time: obs.length ? obs[0].time : null,
            end_time: obs.length ? obs[obs.length - 1].time : null
        }
    };
}

var _gaFLMissionStats = {};  // file_url → { maxWind, minP }

function _gaFLFetchMissionStats(storm) {
    var url = API_BASE + '/global/flightlevel/missions/stats?storm_name=' +
        encodeURIComponent(storm.name) + '&year=' + storm.year;
    fetch(url)
        .then(function (r) { return r.json(); })
        .then(function (json) {
            if (!json.success || !json.stats) return;
            var stats = json.stats;
            var updated = false;
            for (var fileUrl in stats) {
                if (!_gaFLMissionStats[fileUrl]) {
                    _gaFLMissionStats[fileUrl] = { maxWind: stats[fileUrl].max_wind_kt };
                    updated = true;
                }
            }
            if (updated) _gaFLPopulateMissionDropdown();
            // If there are pending (uncached) missions, re-poll once after 15s
            if (json.pending && json.pending.length > 0) {
                setTimeout(function () {
                    fetch(url)
                        .then(function (r2) { return r2.json(); })
                        .then(function (json2) {
                            if (!json2.success || !json2.stats) return;
                            var u2 = false;
                            for (var fu in json2.stats) {
                                if (!_gaFLMissionStats[fu]) {
                                    _gaFLMissionStats[fu] = { maxWind: json2.stats[fu].max_wind_kt };
                                    u2 = true;
                                }
                            }
                            if (u2) _gaFLPopulateMissionDropdown();
                        })
                        .catch(function () {});
                }, 15000);
            }
        })
        .catch(function () {});
}

function _gaFLPopulateMissionDropdown() {
    var select = document.getElementById('ga-fl-mission-select');
    if (!select || !_gaFLMissions) return;
    // Preserve current selection across rebuild (stats update wipes innerHTML)
    var prevUrl = select.value;
    select.innerHTML = '';
    var restoreIdx = 0;
    for (var i = 0; i < _gaFLMissions.length; i++) {
        var m = _gaFLMissions[i];
        var opt = document.createElement('option');
        opt.value = m.file_url;
        var label;
        if (m.source === 'hdob') {
            // HDOB missions have no sortie letter and carry their own peak wind,
            // so label them by mission number + tail and mark the source.
            label = TCTime.utc(m.datetime, { time: false, year: true }) + ' \u00b7 ' + m.mission_id + ' (' + m.aircraft + ')'
                + (m.max_wind != null ? ' \u2014 ' + m.max_wind + ' kt' : '')
                + ' \u00b7 HDOB';
        } else {
            label = TCTime.utc(m.datetime, { time: false, year: true }) + ' ' + m.aircraft_code + m.sortie +
                ' (' + m.aircraft + ')';
            var stats = _gaFLMissionStats[m.file_url];
            if (stats) {
                label += ' \u2014 ' + stats.maxWind + ' kt';
            }
        }
        opt.textContent = label;
        select.appendChild(opt);
        if (m.file_url === prevUrl) restoreIdx = i;
    }
    select.selectedIndex = restoreIdx;
}

function _gaFLUpdateMissionStats(json) {
    // Stash summary stats for the current mission and update dropdown label
    if (!json || !json.source_url || !json.summary) return;
    var summ = json.summary;
    var maxW = summ.max_fl_wspd_ms != null ? Math.round(summ.max_fl_wspd_ms * 1.944) : null;
    if (maxW != null) {
        _gaFLMissionStats[json.source_url] = { maxWind: maxW };
        // Update the dropdown option text
        var select = document.getElementById('ga-fl-mission-select');
        if (select) {
            for (var i = 0; i < select.options.length; i++) {
                if (select.options[i].value === json.source_url) {
                    var m = _gaFLMissions[i];
                    select.options[i].textContent = TCTime.utc(m.datetime, { time: false, year: true }) + ' ' + m.aircraft_code + m.sortie +
                        ' (' + m.aircraft + ') \u2014 ' + maxW + ' kt';
                    break;
                }
            }
        }
    }
}

window.gaFLSelectMission = function () {
    var select = document.getElementById('ga-fl-mission-select');
    if (!select || !select.value) return;
    _gaFLLoadMissionData(select.value);

    // Jump IR to the mission date when user manually selects a mission
    if (_gaFLAutoSync && _gaFLMissions && irMeta && irMeta.frames && irMeta.frames.length > 0) {
        var mission = _gaFLMissions[select.selectedIndex];
        if (mission && mission.datetime) {
            var mDate = new Date(mission.datetime + 'T12:00:00Z');  // noon guess; refined by _gaFLSyncIRToMissionMidpoint after data loads
            var bestIdx = 0, bestDelta = Infinity;
            for (var i = 0; i < irMeta.frames.length; i++) {
                if (!irMeta.frames[i] || !irMeta.frames[i].datetime) continue;
                // Handle "YYYY-MM-DD HH:MM UTC" format
                var dtStr = irMeta.frames[i].datetime.replace(' UTC', 'Z').replace(' ', 'T');
                var fDate = new Date(dtStr);
                if (isNaN(fDate.getTime())) continue;
                var delta = Math.abs(fDate - mDate);
                if (delta < bestDelta) { bestDelta = delta; bestIdx = i; }
            }
            if (bestIdx !== irFrameIdx) {
                irFrameIdx = bestIdx;
                loadIRFrame(bestIdx);
            }
        }
    }
};

var _gaFLClientCache = {};  // fileUrl → parsed JSON (browser-side cache)
var _gaFL1sAbort = null;    // AbortController for pending 1s background fetch
var _gaFL1sTimer = null;    // deferred-start timer for the 1s prefetch
var _gaFL1sFireNow = null;  // fires the pending prefetch immediately (1s button)

// Background prefetch of the 1-second data so it's ready when the user wants
// it. Deferred so the main payload, IR frames, and dropsondes win the
// bandwidth race, and fetches only the obs_1s array (only_1s=true) instead of
// re-downloading the 10s/30s data already in hand.
function _gaFLPrefetch1s(fileUrl, baseUrl, json) {
    if (!json || !json.has_1s || (json.obs_1s && json.obs_1s.length > 0)) return;
    var btn1s = document.getElementById('ga-fl-res-1s');
    if (btn1s) { btn1s.style.display = ''; btn1s.style.opacity = '0.5'; btn1s.textContent = '1s …'; }
    if (_gaFL1sTimer) { clearTimeout(_gaFL1sTimer); _gaFL1sTimer = null; }
    if (_gaFL1sAbort) _gaFL1sAbort.abort();
    var ctrl = new AbortController();
    _gaFL1sAbort = ctrl;
    var fire = function () {
        _gaFL1sTimer = null;
        _gaFL1sFireNow = null;
        fetch(baseUrl + '&only_1s=true', { signal: ctrl.signal })
            .then(function (r) { return r.json(); })
            .then(function (j) {
                if (j.success && j.obs_1s && j.obs_1s.length > 0) {
                    json.obs_1s = j.obs_1s;
                    _gaFLClientCache[fileUrl] = json;
                    if (_gaFLData === json) { _gaFLData1s = j.obs_1s; _gaSearAttach(_gaFLData1s); }
                    if (btn1s) { btn1s.style.opacity = '1'; btn1s.textContent = '1s'; }
                    if (_gaFLResVisible['1s'] && _gaFLTSOpen) _gaFLRenderTimeSeries();
                } else {
                    // Server confirms this mission has no 1s data
                    json.has_1s = false;
                    if (btn1s) btn1s.style.display = 'none';
                }
            })
            .catch(function (err) {
                if (err && err.name === 'AbortError') return;
                if (btn1s) { btn1s.style.opacity = '1'; btn1s.textContent = '1s ✕'; }
            });
    };
    _gaFL1sFireNow = fire;
    _gaFL1sTimer = setTimeout(fire, 2000);
}

function _gaFLApplyData(json) {
    _vdmCloseTextOverlay();  // close VDM text on mission change
    var status = document.getElementById('ga-fl-frame-status');
    _gaFLData = json;

    // Start dropsonde fetch in parallel with map rendering (not after)
    if (json && selectedStorm) {
        var missionId = json.mission_id || '';
        var centerLat = selectedStorm.lmi_lat || selectedStorm.genesis_lat || 0;
        var centerLon = selectedStorm.lmi_lon || selectedStorm.genesis_lon || 0;
        _gaSondeFetch(selectedStorm.name, selectedStorm.year, missionId, centerLat, centerLon);
    }
    _gaFLData1s = json.obs_1s;
    _gaFLData10s = json.obs_10s || json.observations;
    _gaFLData30s = json.obs_30s;
    [_gaFLData1s, _gaFLData10s, _gaFLData30s].forEach(_gaSearAttach);

    // QC: if >10% of W values exceed ±30 m/s, the column is unreliable — null it out
    var datasets = [_gaFLData1s, _gaFLData10s, _gaFLData30s];
    var wTotal = 0, wBad = 0;
    if (_gaFLData10s) {
        for (var qi = 0; qi < _gaFLData10s.length; qi++) {
            var wv = _gaFLData10s[qi].vert_vel_ms;
            if (wv != null) { wTotal++; if (Math.abs(wv) > 30) wBad++; }
        }
    }
    if (wTotal > 0 && wBad / wTotal > 0.1) {
        datasets.forEach(function (ds) {
            if (!ds) return;
            for (var qi = 0; qi < ds.length; qi++) ds[qi].vert_vel_ms = null;
        });
    }

    // Build FL-derived center fixes from pressure minima (for radial/xsec views)
    _buildFLCenterFixes();

    var res1sBtn = document.getElementById('ga-fl-res-1s');
    // Show 1s button if has_1s flag is true OR if 1s summary stats exist
    var show1s = json.has_1s || (json.summary && json.summary.max_fl_wspd_ms_1s != null);
    if (res1sBtn) {
        res1sBtn.style.display = show1s ? '' : 'none';
        if (!show1s) _gaFLResVisible['1s'] = false;
    }

    _gaFLUpdateStatus();

    _gaFLRenderOnMap();
    _gaFLScheduleTS();
    // Re-render structure views if open
    if (_gaSondeViewMode === 'xsec') _renderCrossSection('ga-sonde-skewt');
    else if (_gaSondeViewMode === 'radial') _renderRadialProfile('ga-sonde-skewt');
    _gaFLHighlightOnTimeline(json);
    _gaFLUpdateMissionStats(json);

    // Sync IR to mission midpoint — unless user clicked a specific f-deck fix time
    if (_gaFLSyncFromFDeck) {
        _gaFLSyncFromFDeck = false;  // consume the flag; IR already at user's chosen fix time
    } else {
        _gaFLSyncIRToMissionMidpoint(json);
    }
}

function _gaFLLoadMissionData(fileUrl) {
    // A new selection supersedes any in-flight load — abort it (and any
    // pending 1s prefetch) rather than silently ignoring the click.
    if (_gaFLMainAbort) { _gaFLMainAbort.abort(); _gaFLMainAbort = null; }
    if (_gaFL1sTimer) { clearTimeout(_gaFL1sTimer); _gaFL1sTimer = null; _gaFL1sFireNow = null; }
    if (_gaFL1sAbort) { _gaFL1sAbort.abort(); _gaFL1sAbort = null; }

    // HDOB fallback missions carry an "hdob:" pseudo-URL and are already in
    // memory — assemble and apply them here so every caller (mission picker,
    // IR-frame sync, f-deck cross-link) takes the same path with no fetch.
    if (_gaHdobMode && typeof fileUrl === 'string' && fileUrl.indexOf('hdob:') === 0) {
        for (var hi = 0; hi < _gaFLMissions.length; hi++) {
            if (_gaFLMissions[hi].file_url === fileUrl) {
                _gaFLApplyData(_gaHdobBuildMissionData(_gaFLMissions[hi]));
                return;
            }
        }
        return;
    }

    var centerLat = 0, centerLon = 0;
    if (selectedStorm) {
        centerLat = selectedStorm.lmi_lat || selectedStorm.genesis_lat || 0;
        centerLon = selectedStorm.lmi_lon || selectedStorm.genesis_lon || 0;
    }
    // Fire the dropsonde fetch now, in parallel with the flight-level load.
    // Its only input is the mission id, which the missions list already
    // carries; waiting for /flightlevel/data put a full round trip (and the
    // backend's tarball pull) on the critical path for nothing.
    if (selectedStorm) {
        for (var _mi = 0; _mi < _gaFLMissions.length; _mi++) {
            var _me = _gaFLMissions[_mi];
            if (_me.file_url === fileUrl) {
                if (_me.mission_id) _gaSondeFetch(selectedStorm.name, selectedStorm.year, _me.mission_id, centerLat, centerLon);
                break;
            }
        }
    }
    var baseUrl = API_BASE + '/global/flightlevel/data?file_url=' +
        encodeURIComponent(fileUrl);
    if (centerLat) baseUrl += '&center_lat=' + centerLat + '&center_lon=' + centerLon;
    /* Parser version (ignored by the API): historical responses are cached
       "immutable" for a year by browsers and Cloudflare, so a parser fix only
       reaches viewers under a new URL. pv=2 (2026-10-20): USAF ten-second
       files carry static pressure / altitude, .10.txt files parse, ADS
       exports take static pressure from PA, not the altimeter setting.
       pv=3 (2026-10-20): HRD 1-s files that write both an hour past 24 and a
       day flag no longer put the rest of the flight a day late. */
    baseUrl += '&pv=3';

    // Check browser-side cache first — instant load for previously viewed missions
    if (_gaFLClientCache[fileUrl]) {
        var cached = _gaFLClientCache[fileUrl];
        _gaFLApplyData(cached);
        _gaFLPrefetch1s(fileUrl, baseUrl, cached);
        return;
    }

    var status = document.getElementById('ga-fl-frame-status');
    if (status) status.textContent = 'Loading\u2026';

    // Fast load: fetch the light 10s/30s payload first, then 1s in background
    var mainCtrl = new AbortController();
    _gaFLMainAbort = mainCtrl;
    fetch(baseUrl, { signal: mainCtrl.signal })
        .then(function (r) { return r.json(); })
        .then(function (json) {
            if (_gaFLMainAbort === mainCtrl) _gaFLMainAbort = null;
            if (!json.success) {
                if (status) status.textContent = json.detail || 'Parse failed';
                return;
            }
            _gaFLClientCache[fileUrl] = json;
            _gaFLApplyData(json);
            _gaFLPrefetch1s(fileUrl, baseUrl, json);
        })
        .catch(function (e) {
            // Aborted fetches are expected when switching missions
            if (e && e.name === 'AbortError') return;
            if (_gaFLMainAbort === mainCtrl) _gaFLMainAbort = null;
            TCErrors.show(status, e, 'this mission’s flight-level data', function () { _gaFLLoadMissionData(fileUrl); });
        });
}


function _gaFLSyncIRToMissionMidpoint(json) {
    if (!_gaFLAutoSync || !irMeta || !irMeta.frames || irMeta.frames.length === 0) return;
    var summ = json.summary;
    if (!summ || !summ.start_time || !summ.end_time) return;

    // Build a datetime from the mission date + midpoint time
    var select = document.getElementById('ga-fl-mission-select');
    if (!select || !_gaFLMissions) return;
    var mission = _gaFLMissions[select.selectedIndex];
    if (!mission || !mission.datetime) return;

    // Calculate midpoint time, handling midnight crossings
    var st = summ.start_time.split(':');
    var et = summ.end_time.split(':');
    var startSec = parseInt(st[0]) * 3600 + parseInt(st[1]) * 60 + (parseInt(st[2]) || 0);
    var endSec = parseInt(et[0]) * 3600 + parseInt(et[1]) * 60 + (parseInt(et[2]) || 0);
    if (endSec < startSec) endSec += 86400; // crossed midnight
    var midSec = (startSec + endSec) / 2;

    // Build midpoint datetime: start from mission date, add midSec as milliseconds
    // This correctly handles midnight crossings (midSec > 86400 → next day)
    var baseDate = new Date(mission.datetime + 'T00:00:00Z');
    var midDate = new Date(baseDate.getTime() + midSec * 1000);
    if (isNaN(midDate.getTime())) return;

    // Find nearest IR frame
    var bestIdx = irFrameIdx, bestDelta = Infinity;
    for (var i = 0; i < irMeta.frames.length; i++) {
        if (!irMeta.frames[i] || !irMeta.frames[i].datetime) continue;
        var dtStr = irMeta.frames[i].datetime.replace(' UTC', 'Z').replace(' ', 'T');
        var fDate = new Date(dtStr);
        if (isNaN(fDate.getTime())) continue;
        var delta = Math.abs(fDate - midDate);
        if (delta < bestDelta) { bestDelta = delta; bestIdx = i; }
    }
    if (bestIdx !== irFrameIdx) {
        irFrameIdx = bestIdx;
        loadIRFrame(bestIdx);
    }
}

var _gaFLMinobMapLayers = [];

function _gaFLRemoveFromMap() {
    for (var i = 0; i < _gaFLMapLayers.length; i++) {
        if (detailMap) detailMap.removeLayer(_gaFLMapLayers[i]);
    }
    _gaFLMapLayers = [];
    for (var i = 0; i < _gaFLMinobMapLayers.length; i++) {
        if (detailMap) detailMap.removeLayer(_gaFLMinobMapLayers[i]);
    }
    _gaFLMinobMapLayers = [];
    _gaFLCanvas = null;
    if (_gaFLTSHighlight && detailMap) {
        detailMap.removeLayer(_gaFLTSHighlight);
        _gaFLTSHighlight = null;
    }
}

function _gaFLRenderOnMap() {
    _gaFLRemoveFromMap();
    if (!detailMap || !_gaFLData10s || _gaFLData10s.length < 2) return;

    // One canvas layer draws the whole mission — cased track coloured by the
    // selected variable + WMO barbs thinned by SCREEN spacing, so density reads
    // the same at every zoom (the RT recon overlay's look). Replaced ~3000
    // polylines + ~1000 hover circles + DOM barb icons (2026-10-19).
    var layer = new _GaFLCanvasLayer();
    layer.addTrack({ obs: _gaFLData10s, kind: 'hrd' });
    layer.addTo(detailMap);
    _gaFLCanvas = layer;
    _gaFLMapLayers.push(layer);

    _gaFLInjectLegend();

    // Gap-fill: MINOB/HDOB track outside the HRD file (dashed, same layer)
    _gaFLRenderMinobGapFill();
}

var _gaFLCanvas = null;       // the mission's _GaFLCanvasLayer (null when hidden)

// Recon wind scale (kt) — same bins/colours as the RT monitor's recon overlay
// (realtime_ir.js _RECON_WIND_STOPS) so a 140-kt ob reads the same everywhere.
var _GA_RECON_WIND_STOPS = [
    [34, '#60a5fa'], [50, '#22c55e'], [64, '#eab308'], [83, '#f97316'],
    [96, '#ef4444'], [113, '#9d174d'], [137, '#c026d3'], [9999, '#7c3aed']
];
function _gaReconWindColorKt(kt) {
    if (kt == null || isNaN(kt)) return '#9ca3af';
    for (var i = 0; i < _GA_RECON_WIND_STOPS.length; i++) {
        if (kt < _GA_RECON_WIND_STOPS[i][0]) return _GA_RECON_WIND_STOPS[i][1];
    }
    return _GA_RECON_WIND_STOPS[_GA_RECON_WIND_STOPS.length - 1][1];
}

/** Per-kind accessors so HRD 10-s obs and MINOB/HDOB gap obs share one renderer. */
function _gaFLObKt(o, kind) {
    if (kind === 'gap') return o.wspd_30s_kt != null ? o.wspd_30s_kt : (o.wspd_ms != null ? o.wspd_ms * 1.944 : null);
    return o.fl_wspd_ms != null ? o.fl_wspd_ms * 1.944 : null;
}
function _gaFLObDir(o, kind) { return kind === 'gap' ? o.wdir : o.fl_wdir_deg; }
/** θe (K) for an HRD ob: the file's own value, else Bolton (1980) from T, Td and
 *  static pressure (some USAF files carry T/Td but no θe column). Cached. */
function _gaFLObThetaE(o) {
    if (o.theta_e != null) return o.theta_e;
    if (o._te === undefined) {
        var tc = o.temp_c, td = o.dewpoint_c, p = o.static_pres_hpa, th = null;
        if (tc != null && td != null && p != null && p > 100) {
            var e = 6.112 * Math.exp(17.67 * td / (td + 243.5)), T = tc + 273.15, Td = td + 273.15, q = 0.622 * e / (p - e);
            var Tl = 1 / (1 / (Td - 56) + Math.log(T / Td) / 800) + 56;
            th = T * Math.pow(1000 / p, 0.2854 * (1 - 0.28 * q)) * Math.exp((3.376 / Tl - 0.00254) * q * 1000 * (1 + 0.81 * q));
        }
        o._te = th;
    }
    return o._te;
}
function _gaFLObColor(o, kind) {
    if (_gaFLColorVar === 'fl_wspd_ms') return _gaReconWindColorKt(_gaFLObKt(o, kind));
    if (kind === 'gap') {
        var v = _gaFLColorVar === 'temp_c' ? o.temp_c : _gaFLColorVar === 'dewpoint_c' ? o.dewpt_c : null;
        return v == null ? '#9ca3af' : _gaFLTempColor(v);
    }
    var val = _gaFLColorVar === 'theta_e' ? _gaFLObThetaE(o) : o[_gaFLColorVar];
    return val == null ? '#9ca3af' : _gaFLColorByVar(val);
}
function _gaFLObTip(o, kind) {
    if (kind === 'gap') {
        var prodLabel = (selectedStorm && selectedStorm.year >= 1997) ? 'HDOB' : 'MINOB';
        return '<b>' + prodLabel + ' ' + String(o.time || '').substring(11, 16) + ' UTC</b><br>' +
            '30s avg: ' + (o.wspd_30s_kt != null ? o.wspd_30s_kt + ' kt' : '—') + '<br>' +
            'Pk 10s: ' + (o.peak_10s_kt != null ? o.peak_10s_kt + ' kt' : '—') + '<br>' +
            'Dir: ' + o.wdir + '°' +
            (o.geo_alt_m != null ? '<br>Alt: ' + o.geo_alt_m + ' m' : '') +
            (o.sfc_pres_hpa != null ? '<br>Sfc P: ' + o.sfc_pres_hpa + ' hPa' : '') +
            (o.temp_c != null ? '<br>T: ' + o.temp_c + ' °C' : '') +
            (o.dewpt_c != null ? '<br>Td: ' + o.dewpt_c + ' °C' : '') +
            '<br>' + (o.aircraft || '') + ' ' + (o.mission_id || '');
    }
    var kt = _gaFLObKt(o, kind);
    return '<b>' + o.time + ' UTC</b><br>' +
        'Wind: ' + (o.fl_wdir_deg != null ? Math.round(o.fl_wdir_deg) + '° / ' : '') +
            (kt != null ? '<b>' + Math.round(kt) + ' kt</b>' : '—') + '<br>' +
        'Alt: ' + (o.gps_alt_m != null ? Math.round(o.gps_alt_m) + ' m' : '—') +
        ' · Pres: ' + (o.static_pres_hpa != null ? o.static_pres_hpa + ' hPa' : '—') + '<br>' +
        'Temp: ' + (o.temp_c != null ? o.temp_c + ' °C' : '—') +
        (o.dewpoint_c != null ? ' · Td: ' + o.dewpoint_c + ' °C' : '') +
        (_gaFLObThetaE(o) != null ? ' · θe: ' + Math.round(_gaFLObThetaE(o)) + ' K' : '') + '<br>' +
        Math.abs(o.lat).toFixed(3) + '°' + (o.lat >= 0 ? 'N' : 'S') + ', ' +
        Math.abs(o.lon).toFixed(3) + '°' + (o.lon >= 0 ? 'E' : 'W') +
        (o.sear_kt != null ? '<br><span style="color:#be185d;">SEAR 10-m est (exp): <b>' + o.sear_kt + ' kt</b>' +
            (o.sear_r_km != null ? ' · ' + _gaSearWhere(o.sear_az, o.sear_r_km) : '') + '</span>' : '');
}

/**
 * One WMO barb on a canvas — port of realtime_ir.js _rtDrawReconBarb so the
 * archive matches the RT recon overlay: staff points upwind, feathers on the
 * left in the NH (right in the SH), glyph + base dot in the variable's colour
 * over a dark halo so it reads on any IR colour.
 */
function _gaFLDrawBarb(ctx, x, y, dirDeg, spdKt, isSH, color, alpha) {
    ctx.save();
    ctx.globalAlpha = 0.95 * alpha;
    ctx.beginPath();
    ctx.arc(x, y, 3.8, 0, 2 * Math.PI);
    ctx.fillStyle = color; ctx.fill();
    ctx.lineWidth = 1.1; ctx.strokeStyle = 'rgba(0,0,0,0.65)'; ctx.stroke();
    ctx.restore();
    if (spdKt == null || spdKt < 2 || dirDeg == null || !isFinite(dirDeg)) return;
    var toRad = (dirDeg + 180) * Math.PI / 180;
    var fromRot = Math.atan2(Math.sin(toRad), Math.cos(toRad));
    ctx.save();
    ctx.translate(x, y);
    ctx.rotate(fromRot);
    var STAFF = 18, FEATHER = 8, FEATHER_H = 4, SPACING = 2.4, PEN_BASE = 3.5;
    var side = isSH ? +1 : -1;
    var lines = new Path2D();
    lines.moveTo(0, 0); lines.lineTo(0, STAFF);
    var kt = Math.round(spdKt / 5) * 5;
    var nPen = Math.floor(kt / 50); kt -= nPen * 50;
    var nFull = Math.floor(kt / 10); kt -= nFull * 10;
    var nHalf = (kt >= 4.5) ? 1 : 0;
    var pos = STAFF;
    var pennants = new Path2D();
    for (var i = 0; i < nPen; i++) {
        pennants.moveTo(0, pos); pennants.lineTo(0, pos - PEN_BASE);
        pennants.lineTo(side * FEATHER, pos); pennants.closePath();
        pos -= PEN_BASE + SPACING * 0.5;
    }
    for (var f = 0; f < nFull; f++) { lines.moveTo(0, pos); lines.lineTo(side * FEATHER, pos); pos -= SPACING; }
    if (nHalf) {
        if (nPen === 0 && nFull === 0) pos -= SPACING;
        lines.moveTo(0, pos); lines.lineTo(side * FEATHER_H, pos);
    }
    ctx.globalAlpha = 0.75 * alpha;
    ctx.lineWidth = 4.0;
    ctx.strokeStyle = 'rgba(0,0,0,0.6)'; ctx.fillStyle = 'rgba(0,0,0,0.6)';
    ctx.stroke(lines);
    if (nPen) { ctx.fill(pennants); ctx.stroke(pennants); }
    ctx.globalAlpha = alpha;
    ctx.lineWidth = 2.0;
    ctx.strokeStyle = color; ctx.fillStyle = color;
    ctx.stroke(lines);
    if (nPen) { ctx.fill(pennants); ctx.stroke(pennants); }
    ctx.restore();
}

/**
 * Canvas layer for a recon mission (HRD 10-s track + MINOB/HDOB gap tracks).
 * Hover/click hit-test the FULL-resolution track (not just drawn barbs) and
 * show one readout, so every 10-s ob stays inspectable without a marker each.
 */
var _GA_FL_BARB_SPACING_PX = 42;
var _GaFLCanvasLayer = L.Layer.extend({
    initialize: function () { this._tracks = []; this._canvas = null; this._tip = null; this._hot = null; },
    addTrack: function (t) { this._tracks.push(t); if (this._map) this._redraw(); return this; },
    dropTracks: function (kind) {
        this._tracks = this._tracks.filter(function (t) { return t.kind !== kind; });
        if (this._hot && this._hot.track.kind === kind) this._hideTip();
        if (this._map) this._redraw();
        return this;
    },
    redraw: function () { if (this._map) this._redraw(); return this; },
    onAdd: function (map) {
        this._map = map;
        var pane = map.getPane('gaReconPane') || map.createPane('gaReconPane');
        // A DOM pane sits above every GL layer (IR/MW/radar) whatever its z, so
        // keep it under the facade's markers (600: sonde diamonds, VDM fixes)
        // and the floating sidebar / header chrome (602-620).
        pane.style.zIndex = 590; pane.style.pointerEvents = 'none';
        var c = L.DomUtil.create('canvas', 'ga-fl-canvas');
        c.style.position = 'absolute'; c.style.pointerEvents = 'none';
        pane.appendChild(c);
        this._canvas = c;
        map.on('moveend zoomend resize', this._redraw, this);
        map.on('mousemove', this._onMove, this);
        map.on('mouseout', this._hideTip, this);
        map.on('click', this._onClick, this);
        this._redraw();
        return this;
    },
    onRemove: function (map) {
        map.off('moveend zoomend resize', this._redraw, this);
        map.off('mousemove', this._onMove, this);
        map.off('mouseout', this._hideTip, this);
        map.off('click', this._onClick, this);
        this._hideTip();
        if (this._canvas && this._canvas.parentNode) this._canvas.parentNode.removeChild(this._canvas);
        this._canvas = null;
    },
    _redraw: function () {
        var map = this._map;
        if (!map || !this._canvas) return;
        var size = map.getSize(), dpr = window.devicePixelRatio || 1;
        var c = this._canvas;
        c.width = Math.round(size.x * dpr); c.height = Math.round(size.y * dpr);
        c.style.width = size.x + 'px'; c.style.height = size.y + 'px';
        L.DomUtil.setPosition(c, map.containerPointToLayerPoint([0, 0]));
        var ctx = c.getContext('2d');
        ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
        ctx.clearRect(0, 0, size.x, size.y);
        ctx.lineCap = 'round'; ctx.lineJoin = 'round';
        var pad = 40;
        for (var ti = 0; ti < this._tracks.length; ti++) {
            var t = this._tracks[ti], obs = t.obs, kind = t.kind, gap = kind === 'gap';
            var pts = new Array(obs.length);
            for (var i = 0; i < obs.length; i++) {
                var o = obs[i];
                pts[i] = (o.lat == null || o.lon == null) ? null : map.latLngToContainerPoint([o.lat, o.lon]);
            }
            t._pts = pts;
            // Track: dark casing, then runs of one colour (batched strokes).
            ctx.save();
            if (gap) ctx.setLineDash([6, 4]);
            ctx.beginPath();
            var started = false;
            for (var j = 0; j < pts.length; j++) {
                if (!pts[j]) { started = false; continue; }
                if (!started) { ctx.moveTo(pts[j].x, pts[j].y); started = true; } else ctx.lineTo(pts[j].x, pts[j].y);
            }
            ctx.lineWidth = 4.5; ctx.strokeStyle = 'rgba(15,23,42,0.55)'; ctx.stroke();
            var runColor = null;
            ctx.lineWidth = 2.2; ctx.globalAlpha = gap ? 0.8 : 0.95;
            for (var k = 1; k < pts.length; k++) {
                if (!pts[k] || !pts[k - 1]) continue;
                var col = _gaFLObColor(obs[k], kind);
                if (col !== runColor) {
                    if (runColor) ctx.stroke();
                    runColor = col; ctx.strokeStyle = col; ctx.beginPath(); ctx.moveTo(pts[k - 1].x, pts[k - 1].y);
                }
                ctx.lineTo(pts[k].x, pts[k].y);
            }
            if (runColor) ctx.stroke();
            ctx.restore();
            // Barbs: one every ~30 px of screen track, culled to the viewport.
            var last = null, sp2 = _GA_FL_BARB_SPACING_PX * _GA_FL_BARB_SPACING_PX;
            for (var b = 0; b < pts.length; b++) {
                var p = pts[b];
                if (!p) continue;
                if (last) { var dx = p.x - last.x, dy = p.y - last.y; if (dx * dx + dy * dy < sp2) continue; }
                last = p;
                if (p.x < -pad || p.y < -pad || p.x > size.x + pad || p.y > size.y + pad) continue;
                var ob = obs[b];
                _gaFLDrawBarb(ctx, p.x, p.y, _gaFLObDir(ob, kind), _gaFLObKt(ob, kind), ob.lat < 0,
                    _gaFLObColor(ob, kind), gap ? 0.8 : 1);
            }
        }
        if (this._hot) this._drawHot(ctx);
    },
    _drawHot: function (ctx) {
        var h = this._hot, p = h.track._pts && h.track._pts[h.idx];
        if (!p) return;
        ctx.save();
        ctx.beginPath(); ctx.arc(p.x, p.y, 7, 0, 2 * Math.PI);
        ctx.lineWidth = 4; ctx.strokeStyle = 'rgba(15,23,42,0.7)'; ctx.stroke();
        ctx.lineWidth = 2; ctx.strokeStyle = '#fff'; ctx.stroke();
        ctx.restore();
    },
    /** Nearest full-resolution ob within `tol` px of a container point. */
    _pick: function (cp, tol) {
        var best = null, bd = tol * tol;
        for (var ti = 0; ti < this._tracks.length; ti++) {
            var t = this._tracks[ti], pts = t._pts || [];
            for (var i = 0; i < pts.length; i++) {
                var p = pts[i];
                if (!p) continue;
                var dx = p.x - cp.x, dy = p.y - cp.y, d = dx * dx + dy * dy;
                if (d < bd) { bd = d; best = { track: t, idx: i }; }
            }
        }
        return best;
    },
    _onMove: function (e) {
        if (!e || !e.containerPoint) return;
        var hit = this._pick(e.containerPoint, 9);
        if (!hit) { this._hideTip(); return; }
        this._showTip(hit, e.originalEvent);
    },
    _onClick: function (e) {
        // Touch has no hover: a tap shows the same readout.
        if (!e || !e.containerPoint) return;
        var hit = this._pick(e.containerPoint, _gaIsTouch() ? 18 : 9);
        if (hit) this._showTip(hit, e.originalEvent);
    },
    _showTip: function (hit, ev) {
        var changed = !this._hot || this._hot.track !== hit.track || this._hot.idx !== hit.idx;
        this._hot = hit;
        if (!this._tip) { this._tip = document.createElement('div'); this._tip.className = 'ga-flc-tip'; }
        if (changed) this._tip.innerHTML = _gaFLObTip(hit.track.obs[hit.idx], hit.track.kind);
        if (!this._tip.parentNode) document.body.appendChild(this._tip);
        if (ev && ev.clientX != null) {
            var x = ev.clientX + 14, y = ev.clientY - 10, w = this._tip.offsetWidth, hgt = this._tip.offsetHeight;
            if (x + w > window.innerWidth - 8) x = ev.clientX - w - 14;
            if (y + hgt > window.innerHeight - 8) y = window.innerHeight - hgt - 8;
            this._tip.style.left = x + 'px'; this._tip.style.top = Math.max(8, y) + 'px';
        }
        _gaFLTooltipOpen = true;
        // Recon readout wins over the IR Tb hover (same rule as the old tooltips).
        if (irTbTooltip && this._map.hasLayer(irTbTooltip)) this._map.closePopup(irTbTooltip);
        if (changed) this._redraw();
    },
    _hideTip: function () {
        if (this._tip && this._tip.parentNode) this._tip.parentNode.removeChild(this._tip);
        if (this._hot) { this._hot = null; _gaFLTooltipOpen = false; this._redraw(); }
    }
});
var _gaFLTSTimer = null;

/** Coalesce time-series redraws: /data, /vdm and /minobs can all land within
 *  the same few ms and each used to trigger a full Plotly.newPlot. */
function _gaFLScheduleTS() {
    if (_gaFLTSTimer) return;
    _gaFLTSTimer = setTimeout(function () {
        _gaFLTSTimer = null;
        if (_gaFLTSOpen && _gaFLData) _gaFLRenderTimeSeries();
    }, 60);
}

var _gaFLBatch = null;        // shared L.canvas batch renderer (one GL source per geometry type)

/**
 * Batch renderer for the recon track/circles. On the MapLibre facade a plain
 * L.polyline becomes its own GeoJSON source + layer; a mission is ~3000
 * 10-s segments, i.e. ~3000 style mutations per render (and per zoomend).
 * L.canvas() collapses all of them into two sources. Re-created when the
 * detail map is rebuilt for a new storm (the renderer is bound to one map).
 */
function _gaFLBatchRenderer() {
    if (!_gaFLBatch || (_gaFLBatch._map && _gaFLBatch._map !== detailMap)) {
        _gaFLBatch = L.canvas({ padding: 0.5 });
    }
    return _gaFLBatch;
}


// Find the HDOB mission_id whose time range best overlaps the HRD data
function _gaFLMatchMinobMission(data, hrdStartSec, hrdEndSec, mDate, mDateNext, mDatePrev) {
    if (!data || data.length === 0) return null;
    // Group obs by mission_id and compute each mission's time range
    var missions = {};
    data.forEach(function (ob) {
        if (!ob.time || !ob.mission_id) return;
        var oDate = ob.time.substring(0, 10);
        var oHH = parseInt(ob.time.substring(11, 13));
        var oMM = parseInt(ob.time.substring(14, 16));
        var oSec = oHH * 3600 + oMM * 60;
        if (oDate === mDateNext) oSec += 86400;
        else if (oDate === mDatePrev) oSec -= 86400;
        else if (oDate !== mDate) return;
        if (!missions[ob.mission_id]) missions[ob.mission_id] = { min: oSec, max: oSec, n: 0 };
        var m = missions[ob.mission_id];
        if (oSec < m.min) m.min = oSec;
        if (oSec > m.max) m.max = oSec;
        m.n++;
    });
    // Score each mission: overlap seconds with HRD range (higher = better match)
    var best = null, bestScore = -Infinity;
    Object.keys(missions).forEach(function (mid) {
        var m = missions[mid];
        var overlapStart = Math.max(m.min, hrdStartSec);
        var overlapEnd = Math.min(m.max, hrdEndSec);
        var overlap = Math.max(0, overlapEnd - overlapStart);
        // Also consider proximity: mission whose range is closest to HRD range
        var proximity = -Math.min(Math.abs(m.min - hrdStartSec), Math.abs(m.max - hrdEndSec));
        var score = overlap * 1000 + proximity + m.n;
        if (score > bestScore) { bestScore = score; best = mid; }
    });
    return best;
}

function _gaFLRenderMinobGapFill() {
    // Remove previous MINOB map layers
    for (var i = 0; i < _gaFLMinobMapLayers.length; i++) {
        if (detailMap) detailMap.removeLayer(_gaFLMinobMapLayers[i]);
    }
    _gaFLMinobMapLayers = [];
    if (_gaFLCanvas) _gaFLCanvas.dropTracks('gap');

    if (!detailMap || !minobData || !_gaFLMinobVisible || !_gaFLData10s || _gaFLData10s.length < 2) return;

    // Determine HRD time range
    var firstHRD = _gaFLData10s[0];
    var lastHRD = _gaFLData10s[_gaFLData10s.length - 1];
    var hrdStartSec = firstHRD.time_sec;
    var hrdEndSec = lastHRD.time_sec;

    // Get mission date for filtering
    var missionDate = '';
    if (_gaFLMissions) {
        var sel = document.getElementById('ga-fl-mission-select');
        if (sel && _gaFLMissions[sel.selectedIndex]) {
            missionDate = _gaFLMissions[sel.selectedIndex].datetime;
        }
    }
    if (!missionDate) return;

    var missionDateNext = '';
    var md = new Date(missionDate + 'T00:00:00Z');
    md.setUTCDate(md.getUTCDate() + 1);
    missionDateNext = md.toISOString().substring(0, 10);

    // Also check the day before mission date (HDOB may start previous day)
    var missionDatePrev = '';
    var mdp = new Date(missionDate + 'T00:00:00Z');
    mdp.setUTCDate(mdp.getUTCDate() - 1);
    missionDatePrev = mdp.toISOString().substring(0, 10);

    // Use a wide window: from 12h before HRD start to 12h after HRD end
    // This captures HDOB data that extends well beyond the truncated HRD coverage
    var gapWindowStart = hrdStartSec - 43200;  // 12 hours before HRD
    var gapWindowEnd = hrdEndSec + 43200;       // 12 hours after HRD

    // Find the HDOB mission_id that overlaps with the HRD time range
    var bestMissionId = _gaFLMatchMinobMission(minobData, hrdStartSec, hrdEndSec,
        missionDate, missionDateNext, missionDatePrev);
    // HDOB-era storms always carry a mission_id per ob (1997+). MINOB-era
    // (pre-1997) data may lack mission_id entirely — in that case we
    // can't filter, so we show everything (no alternative). For HDOB
    // era we strictly require ob.mission_id === bestMissionId so a
    // failed match shows NO bleed from other flights instead of all of
    // them, which was the source of the "different flights" confusion.
    var hasMissionIds = minobData.some(function (ob) { return !!ob.mission_id; });

    // Collect MINOB obs from the matched mission within the wide window
    var allMissionObs = [];
    var use10sPeak = _gaFLResVisible['1s'] || _gaFLResVisible['10s'];
    minobData.forEach(function (ob) {
        if (!ob.time || ob.lat == null || ob.lon == null) return;
        if (hasMissionIds && (!bestMissionId || ob.mission_id !== bestMissionId)) return;
        var oDate = ob.time.substring(0, 10);
        var oHH = parseInt(ob.time.substring(11, 13));
        var oMM = parseInt(ob.time.substring(14, 16));
        var oSec = oHH * 3600 + oMM * 60;

        if (oDate === missionDateNext) {
            oSec += 86400;
        } else if (oDate === missionDatePrev) {
            oSec -= 86400;
        } else if (oDate !== missionDate) {
            return;
        }
        if (oSec < gapWindowStart || oSec > gapWindowEnd) return;

        var wspd_kt = use10sPeak ? ob.peak_10s_wspd_kt : ob.wspd_30s_kt;
        if (wspd_kt == null || ob.wdir_deg == null) return;

        allMissionObs.push({
            lat: ob.lat, lon: ob.lon,
            wspd_kt: wspd_kt, wspd_30s_kt: ob.wspd_30s_kt,
            peak_10s_kt: ob.peak_10s_wspd_kt,
            wdir: ob.wdir_deg, time: ob.time,
            wspd_ms: wspd_kt / 1.944,
            geo_alt_m: ob.geo_alt_m, sfc_pres_hpa: ob.sfc_pres_hpa,
            temp_c: ob.temp_c, dewpt_c: ob.dewpt_c,
            aircraft: ob.aircraft || '', mission_id: ob.mission_id || '',
            time_sec: oSec
        });
    });

    // Split into pre-HRD gap and post-HRD gap
    var preGapAll = allMissionObs.filter(function (o) { return o.time_sec < hrdStartSec; });
    var postGapAll = allMissionObs.filter(function (o) { return o.time_sec > hrdEndSec; });

    // Trim gap segments to spatially continuous track (truncate at jumps > 50km)
    // This prevents adjacent missions' HDOB data from bleeding into the gap
    function trimToContiguous(obs, fromEnd) {
        if (obs.length < 2) return obs;
        obs.sort(function (a, b) { return a.time_sec - b.time_sec; });
        var maxGapDeg = 0.5; // ~50km at tropical latitudes
        if (fromEnd) {
            // For pre-gap: start from last ob (nearest to HRD) and walk backward
            var start = obs.length - 1;
            for (var j = obs.length - 2; j >= 0; j--) {
                var dlat = obs[j + 1].lat - obs[j].lat;
                var dlon = obs[j + 1].lon - obs[j].lon;
                if (Math.sqrt(dlat * dlat + dlon * dlon) > maxGapDeg) { start = j + 1; break; }
            }
            return obs.slice(start);
        } else {
            // For post-gap: start from first ob (nearest to HRD) and walk forward
            var end = 0;
            for (var j = 1; j < obs.length; j++) {
                var dlat = obs[j].lat - obs[j - 1].lat;
                var dlon = obs[j].lon - obs[j - 1].lon;
                if (Math.sqrt(dlat * dlat + dlon * dlon) > maxGapDeg) break;
                end = j;
            }
            return obs.slice(0, end + 1);
        }
    }
    var preGap = trimToContiguous(preGapAll, true);
    var postGap = trimToContiguous(postGapAll, false);

    if (preGap.length === 0 && postGap.length === 0) return;

    var prodLabel = (selectedStorm && selectedStorm.year >= 1997) ? 'HDOB' : 'MINOB';

    // Helper: render a gap segment (array of obs + HRD anchor point + whether pre or post)
    function renderGapSegment(gapObs, hrdAnchor, isPre) {
        if (gapObs.length === 0) return;

        // Transition marker
        var transOb = isPre ? gapObs[gapObs.length - 1] : gapObs[0];
        var transLabel = isPre
            ? '\u25c2 ' + prodLabel  // ◂ HDOB (arrow pointing left = pre-gap ends here)
            : prodLabel + ' \u25b8'; // HDOB ▸ (arrow pointing right = post-gap starts)
        var transTooltip = isPre
            ? prodLabel + ' minute observations before HRD flight-level data begins.'
            : 'HRD flight-level data ends here.<br>Remaining track from ' + prodLabel + ' minute observations.';
        var transIcon = L.divIcon({
            className: 'ga-fl-minob-trans',
            html: '<div style="background:#f97316;color:#fff;font-size:9px;font-weight:600;' +
                  'padding:1px 4px;border-radius:3px;white-space:nowrap;border:1px solid #fff;">' +
                  transLabel + '</div>',
            iconSize: [60, 16], iconAnchor: isPre ? [60, 8] : [0, 8]
        });
        var transMarker = L.marker([transOb.lat, transOb.lon], { icon: transIcon, interactive: true })
            .bindTooltip(transTooltip, { sticky: true, className: 'ga-fl-tooltip' });
        transMarker.addTo(detailMap);
        _gaFLMinobMapLayers.push(transMarker);

        // Dashed connecting line between HRD anchor and nearest gap ob
        var connectOb = isPre ? gapObs[gapObs.length - 1] : gapObs[0];
        var batch = _gaFLBatchRenderer();
        var dashSeg = L.polyline(
            [[hrdAnchor.lat, hrdAnchor.lon], [connectOb.lat, connectOb.lon]],
            { color: '#f97316', weight: 2.5, opacity: 0.7, dashArray: '6,4', interactive: false, renderer: batch }
        );
        dashSeg.addTo(detailMap);
        _gaFLMinobMapLayers.push(dashSeg);

        // Track + barbs + hover readout: drawn by the mission canvas layer
        // (dashed, slightly faded so the HRD/HDOB hand-off stays visible).
        if (_gaFLCanvas) _gaFLCanvas.addTrack({ obs: gapObs, kind: 'gap' });
    }

    // Render pre-HRD gap (obs before HRD starts)
    renderGapSegment(preGap, firstHRD, true);

    // Render post-HRD gap (obs after HRD ends)
    renderGapSegment(postGap, lastHRD, false);
}


var _GA_FL_COLORBARS = {
    'fl_wspd_ms': {
        label: 'Flight-level wind (kt)',
        stops: [
            { val: '<34',  color: '#60a5fa' },
            { val: '34',   color: '#22c55e' },
            { val: '50',   color: '#eab308' },
            { val: '64',   color: '#f97316' },
            { val: '83',   color: '#ef4444' },
            { val: '96',   color: '#9d174d' },
            { val: '113',  color: '#c026d3' },
            { val: '137+', color: '#7c3aed' },
        ],
        discrete: true
    },
    'temp_c': {
        label: 'Temperature (\u00b0C)',
        stops: [
            { val: '<-20', color: '#3b82f6' }, { val: '-10', color: '#06b6d4' },
            { val: '0', color: '#22d3ee' }, { val: '10', color: '#34d399' },
            { val: '20', color: '#fbbf24' }, { val: '25', color: '#fb923c' },
            { val: '30+', color: '#f87171' },
        ]
    },
    'dewpoint_c': {
        label: 'Dewpoint (\u00b0C)',
        stops: [
            { val: '<-20', color: '#3b82f6' }, { val: '-10', color: '#06b6d4' },
            { val: '0', color: '#22d3ee' }, { val: '10', color: '#34d399' },
            { val: '20', color: '#fbbf24' }, { val: '25', color: '#fb923c' },
            { val: '30+', color: '#f87171' },
        ]
    },
    'theta_e': {
        label: '\u03b8e (K)',
        stops: [
            { val: '<330', color: '#3b82f6' }, { val: '340', color: '#06b6d4' },
            { val: '345', color: '#34d399' }, { val: '350', color: '#a3e635' },
            { val: '355', color: '#fbbf24' }, { val: '360', color: '#fb923c' },
            { val: '365+', color: '#f87171' },
        ]
    },
};

function _gaFLInjectLegend() {
    var el = document.getElementById('ga-fl-legend');
    if (!el) return;
    var cb = _GA_FL_COLORBARS[_gaFLColorVar];
    if (!cb) return;

    // Binned scales (recon wind) read as labeled chips, like the RT monitor's
    // barb legend; continuous ones keep the gradient bar.
    if (cb.discrete) {
        var chips = cb.stops.map(function (st) {
            var ink = /^#(60a5fa|22c55e|eab308|f97316)$/i.test(st.color) ? '#0b1220' : '#fff';
            return '<span style="flex:1;text-align:center;font-size:10.5px;font-weight:600;padding:2px 0;background:' +
                st.color + ';color:' + ink + ';">' + st.val + '</span>';
        }).join('');
        el.innerHTML = '<div style="margin-top:2px;"><div style="display:flex;border-radius:3px;overflow:hidden;border:1px solid var(--border-light);">' +
            chips + '</div><div style="font-size:10.5px;font-weight:500;color:var(--text);text-align:center;margin-top:1px;">' + cb.label + '</div></div>';
        return;
    }

    // Build a horizontal gradient colorbar with tick labels
    var stops = cb.stops;
    var gradStops = stops.map(function (s, i) {
        return s.color + ' ' + Math.round(i / (stops.length - 1) * 100) + '%';
    }).join(', ');

    // Theme-aware label colors. var(--text) is too dark in dark mode (or
    // too light in light mode); var(--slate) → #5b6573 in light is a
    // medium gray that washes out on white. Use --text-muted-strong
    // equivalents: darker in light, lighter in dark.
    var labelCol = 'var(--text)';
    var captionCol = 'var(--text)';
    var borderCol = 'var(--border-light)';
    var html = '<div style="margin-top:2px;">' +
        '<div style="height:12px;border-radius:3px;background:linear-gradient(to right,' + gradStops + ');border:1px solid ' + borderCol + ';"></div>' +
        '<div style="display:flex;justify-content:space-between;font-size:10.5px;font-weight:500;color:' + labelCol + ';margin-top:2px;">';
    stops.forEach(function (s) {
        html += '<span>' + (s.lbl || s.val) + '</span>';
    });
    html += '</div>' +
        '<div style="font-size:10.5px;font-weight:500;color:' + captionCol + ';text-align:center;margin-top:1px;">' + cb.label + '</div></div>';
    el.innerHTML = html;
}

window.gaFLToggleAutoSync = function () {
    var cb = document.getElementById('ga-fl-auto-sync');
    _gaFLAutoSync = cb ? cb.checked : false;
};

function _gaFLSyncToIRFrame() {
    // Skip if a f-deck click is pending — _tryMatch will handle mission selection
    if (_gaFLSyncFromFDeck) return;

    if (!_gaFLAutoSync || !_gaFLVisible || !_gaFLMissions || !_gaFLMissions.length) {
        if (_gaFLMissions && _gaFLMissions.length > 0 && !_gaFLData) {
            _gaFLLoadMissionData(_gaFLMissions[0].file_url);
        }
        return;
    }

    var irTime = null;
    if (typeof irMeta !== 'undefined' && irMeta && irMeta.frames && typeof irFrameIdx !== 'undefined') {
        var frame = irMeta.frames[irFrameIdx];
        if (frame && frame.datetime) {
            irTime = new Date(frame.datetime.replace(' UTC', 'Z').replace(' ', 'T'));
        }
    }

    if (!irTime) {
        if (!_gaFLData) _gaFLLoadMissionData(_gaFLMissions[0].file_url);
        return;
    }

    // Mission selection heuristic. Mission `.datetime` from the API is
    // a date-only string ("YYYY-MM-DD") — we don't know exactly when
    // the flight actually flew. Naive `noon UTC` matching can be off
    // by 24h when the user clicked an evening peak (e.g. Milton peak
    // at Oct 7 ~22Z would naively pick Oct 7 12Z over Oct 8 12Z, OR
    // pick Oct 8 if the Oct 7 mission is missing — appearing as a
    // 24h jump). Prefer an exact UTC-date match when one exists; fall
    // back to nearest-by-noon only when no mission exists for that day.
    var irDateStr = irTime.toISOString().slice(0, 10);  // "2024-10-08"
    var exactIdx = -1;
    for (var i = 0; i < _gaFLMissions.length; i++) {
        if (_gaFLMissions[i].datetime === irDateStr) { exactIdx = i; break; }
    }
    var bestIdx;
    if (exactIdx >= 0) {
        bestIdx = exactIdx;
    } else {
        var bestDelta = Infinity;
        bestIdx = 0;
        for (var j = 0; j < _gaFLMissions.length; j++) {
            var mTime = new Date(_gaFLMissions[j].datetime + 'T12:00:00Z');
            var delta = Math.abs(irTime - mTime);
            if (delta < bestDelta) { bestDelta = delta; bestIdx = j; }
        }
    }

    var select = document.getElementById('ga-fl-mission-select');
    if (select) {
        select.selectedIndex = bestIdx;
        _gaFLLoadMissionData(_gaFLMissions[bestIdx].file_url);
    }
}
window._gaFLSyncToIRFrame = _gaFLSyncToIRFrame;

// ── F-Deck ↔ Recon cross-linking ────────────────────────────────

var _gaFLSyncFromFDeck = false;  // when true, skip IR midpoint override (user clicked a specific fix time)

function _gaFLSyncFromFDeckClick(clickedTime) {
    // clickedTime is ISO like "2024-08-28T12:00"
    var fixDate = clickedTime.substring(0, 10); // "YYYY-MM-DD"
    _gaFLSyncFromFDeck = true;  // IR already synced to fix time by syncIRToTime; don't override

    // Auto-activate Recon if not already visible
    if (!_gaFLVisible) {
        toggleGlobalFLOverlay();
    }

    // Wait for missions to be discovered, then select matching mission
    function _tryMatch() {
        if (!_gaFLMissions || _gaFLMissions.length === 0) {
            // Still loading — retry in 500ms (up to 10s)
            if (!_tryMatch._retries) _tryMatch._retries = 0;
            _tryMatch._retries++;
            if (_tryMatch._retries < 20) setTimeout(_tryMatch, 500);
            return;
        }

        // Find the mission closest to the fix datetime.
        // Mission metadata only has a date (YYYY-MM-DD), not flight times.
        // Use the fix's own hour to bias toward missions on the same date:
        // compare fix time to mission_date + fix_hour (not hardcoded noon),
        // so an 00Z fix prefers a same-day mission over a previous-day one.
        var fixMs = new Date(clickedTime + ':00Z').getTime();
        var fixHour = new Date(fixMs).getUTCHours();
        var fixTimeStr = 'T' + String(fixHour).padStart(2, '0') + ':00:00Z';
        var bestIdx = 0, bestDelta = Infinity;
        for (var i = 0; i < _gaFLMissions.length; i++) {
            var mMs = new Date(_gaFLMissions[i].datetime + fixTimeStr).getTime();
            var delta = Math.abs(fixMs - mMs);
            if (delta < bestDelta) { bestDelta = delta; bestIdx = i; }
        }

        // Only auto-select if closest mission is within 24 hours of the fix
        var MAX_SYNC_DELTA_MS = 24 * 3600 * 1000;
        if (bestDelta > MAX_SYNC_DELTA_MS) {
            if (typeof showToast === 'function') {
                showToast('No recon mission within 24h of ' + TCTime.utc(fixDate, { time: false, year: true }));
            }
            return;
        }

        var select = document.getElementById('ga-fl-mission-select');
        if (select && select.selectedIndex !== bestIdx) {
            select.selectedIndex = bestIdx;
            _gaFLLoadMissionData(_gaFLMissions[bestIdx].file_url);
        }

        // Show a brief toast
        if (typeof showToast === 'function') {
            showToast('Recon synced to ' + TCTime.utc(fixDate, { time: false, year: true }) + ' ' +
                (_gaFLMissions[bestIdx] ? _gaFLMissions[bestIdx].aircraft_code + _gaFLMissions[bestIdx].sortie : ''));
        }
    }
    _tryMatch();
}
window._gaFLSyncFromFDeckClick = _gaFLSyncFromFDeckClick;

function _gaFLHighlightOnTimeline(json) {
    var chartEl = document.getElementById('timeline-chart');
    if (!chartEl || !chartEl.layout) return;

    var summ = json.summary;
    if (!summ || !summ.start_time || !summ.end_time) return;

    // Get mission date from dropdown
    var select = document.getElementById('ga-fl-mission-select');
    if (!select || !_gaFLMissions) return;
    var mission = _gaFLMissions[select.selectedIndex];
    if (!mission || !mission.datetime) return;

    var startISO = mission.datetime + 'T' + summ.start_time;
    var endISO = mission.datetime + 'T' + summ.end_time;

    // Remove any existing FL highlight shape, keep other shapes
    var existingShapes = (chartEl.layout.shapes || []).filter(function (s) {
        return !s._flHighlight;
    });

    // Add a subtle vertical band for the mission time window
    existingShapes.push({
        type: 'rect',
        xref: 'x', yref: 'paper',
        x0: startISO, x1: endISO,
        y0: 0, y1: 1,
        fillcolor: 'rgba(96,165,250,0.08)',
        line: { color: 'rgba(96,165,250,0.3)', width: 1, dash: 'dot' },
        layer: 'below',
        _flHighlight: true,
    });

    Plotly.relayout(chartEl, { shapes: existingShapes });
}

// ── Dropsondes (within Recon) ────────────────────────────────────

var _gaSondeData = null;
var _gaSondeMapLayers = [];
var _gaSondeClientCache = {};  // "stormName_year_missionId" → dropsonde array

var _gaSondeInflight = {};   // cacheKey → true while a request is out

var _gaSondeWantKey = null;  // the mission the UI currently wants (late replies for others are dropped)

function _gaSondeFetch(stormName, year, missionId, centerLat, centerLon) {
    var cacheKey = stormName + '_' + year + '_' + (missionId || '');
    _gaSondeWantKey = cacheKey;
    if (_gaSondeInflight[cacheKey]) return;   // already fetching this mission

    // Check client-side cache first
    if (_gaSondeClientCache[cacheKey] !== undefined) {
        var cached = _gaSondeClientCache[cacheKey];
        if (cached === null) {
            // Cached empty result
            _gaSondeData = null;
            _gaSondeRemoveFromMap();
            var el = document.getElementById('ga-sonde-info');
            if (el) {
                el.style.display = '';
                var cnt = document.getElementById('ga-sonde-count');
                if (cnt) cnt.textContent = 'No sondes for this mission';
                var wrap = document.getElementById('ga-sonde-table-wrap');
                if (wrap) wrap.innerHTML = '';
            }
            return;
        }
        _gaSondeData = cached;
        _gaSondeSelIdx = null;
        _gaSondeShowUI();
        _gaSondeRenderOnMap();
        _gaSondeRenderTable();
        return;
    }

    var url = API_BASE + '/global/dropsondes/data?storm_name=' +
        encodeURIComponent(stormName) + '&year=' + year;
    if (missionId) url += '&mission_id=' + encodeURIComponent(missionId);
    if (centerLat) url += '&center_lat=' + centerLat + '&center_lon=' + centerLon;

    // Show a loading indicator immediately so the user knows sondes
    // are being fetched (the request can take 1–3s on cold cache).
    var _sondeInfoEl = document.getElementById('ga-sonde-info');
    var _sondeCntEl = document.getElementById('ga-sonde-count');
    var _sondeWrapEl = document.getElementById('ga-sonde-table-wrap');
    if (_sondeInfoEl) _sondeInfoEl.style.display = '';
    if (_sondeCntEl) _sondeCntEl.innerHTML =
        '<span style="display:inline-flex;align-items:center;gap:5px;color:var(--slate);">' +
        '<span class="tc-spinner tc-spinner--sm"></span>' +
        'Loading dropsondes…</span>';
    if (_sondeWrapEl) _sondeWrapEl.innerHTML = '';
    _gaSondeData = null;            // the previous mission's diamonds go with it
    _gaSondeRemoveFromMap();

    _gaSondeInflight[cacheKey] = true;
    fetch(url)
        .then(function (r) { return r.json(); })
        .then(function (json) {
            delete _gaSondeInflight[cacheKey];
            var empty = !json.success || !json.dropsondes || json.dropsondes.length === 0;
            _gaSondeClientCache[cacheKey] = empty ? null : _gaSondeDedupe(json.dropsondes);
            // A slower reply for a mission the user has since left (auto-sync
            // or a quick re-pick) must not overwrite the current mission's sondes.
            if (cacheKey !== _gaSondeWantKey) return;
            if (empty) {
                _gaSondeData = null;
                _gaSondeRemoveFromMap();
                var el = document.getElementById('ga-sonde-info');
                if (el) {
                    el.style.display = '';
                    var cnt = document.getElementById('ga-sonde-count');
                    if (cnt) cnt.textContent = 'No sondes for this mission';
                    var wrap = document.getElementById('ga-sonde-table-wrap');
                    if (wrap) wrap.innerHTML = '';
                }
                return;
            }
            _gaSondeData = _gaSondeClientCache[cacheKey];
            _gaSondeSelIdx = null;
            _gaSondeShowUI();
            _gaSondeRenderOnMap();
            _gaSondeRenderTable();
        })
        .catch(function () { delete _gaSondeInflight[cacheKey]; if (cacheKey === _gaSondeWantKey) _gaSondeHideUI(); });
}

function _gaSondeShowUI() {
    var el = document.getElementById('ga-sonde-info');
    if (el) el.style.display = '';
    var cnt = document.getElementById('ga-sonde-count');
    if (cnt && _gaSondeData) {
        var nSfc = _gaSondeData.filter(function (s) { return s.hit_surface; }).length;
        cnt.textContent = _gaSondeData.length + ' sonde(s)' + (nSfc ? ', ' + nSfc + ' sfc' : '');
    }
}

function _gaSondeHideUI() {
    _gaSondeData = null;
    var el = document.getElementById('ga-sonde-info');
    if (el) el.style.display = 'none';
    var skewt = document.getElementById('ga-sonde-skewt-panel');
    if (skewt) skewt.style.display = 'none';
    _gaSondeRemoveFromMap();
    _gaSondePlanViewRemove();
}

function _gaSondeRemoveFromMap() {
    for (var i = 0; i < _gaSondeMapLayers.length; i++) {
        if (detailMap) detailMap.removeLayer(_gaSondeMapLayers[i]);
    }
    _gaSondeMapLayers = [];
    _gaSondeMarkers = [];
    _gaSondeClearSelection();
}

/** The same FRD file can sit in more than one HRD tarball (HURR + AFRES, or a
 *  reprocessed copy), so the API can return each sonde twice — Irma 2017-09-07
 *  came back as 67 rows for 33 drops. Keep one per (sonde id, launch time),
 *  preferring the copy with more levels. */
function _gaSondeDedupe(list) {
    var byKey = {}, out = [];
    (list || []).forEach(function (s) {
        var k = (s.sonde_id || '') + '|' + (s.launch_time || '');
        var n = (s.profile && s.profile.pres) ? s.profile.pres.length : 0;
        if (byKey[k] == null) { byKey[k] = out.length; out.push(s); return; }
        var prev = out[byKey[k]], pn = (prev.profile && prev.profile.pres) ? prev.profile.pres.length : 0;
        if (n > pn) out[byKey[k]] = s;
    });
    return out;
}

/** Drift trajectory with bogus GPS samples dropped. Real dropsonde drift is at
 *  most ~50 km even from G-IV altitude — anything more than ~1° from launch is
 *  corrupt .frd data (Erika 2015, Sandy 2012 have stray Pacific coordinates). */
function _gaSondeTrajectory(sonde) {
    var prof = sonde.profile || {};
    if (!prof.lat || !prof.lon) return [];
    var refLat = (sonde.launch && sonde.launch.lat != null) ? sonde.launch.lat : null;
    var refLon = (sonde.launch && sonde.launch.lon != null) ? sonde.launch.lon : null;
    if (refLat == null || refLon == null) {
        for (var rp = 0; rp < prof.lat.length; rp++) {
            if (prof.lat[rp] != null && prof.lon[rp] != null && isFinite(prof.lat[rp]) && isFinite(prof.lon[rp])) {
                refLat = prof.lat[rp]; refLon = prof.lon[rp]; break;
            }
        }
    }
    var coords = [];
    for (var pi = 0; pi < prof.lat.length; pi++) {
        var pLat = prof.lat[pi], pLon = prof.lon[pi];
        if (pLat == null || pLon == null || !isFinite(pLat) || !isFinite(pLon)) continue;
        if (pLat < -90 || pLat > 90 || pLon < -180 || pLon > 180) continue;
        if (refLat != null && (Math.abs(pLat - refLat) > 1.0 || Math.abs(pLon - refLon) > 1.0)) continue;
        coords.push([pLat, pLon]);
    }
    return coords;
}

/** Map anchor for a sonde's diamond: the release point (as on the RT map),
 *  else the first valid trajectory point. */
function _gaSondeAnchor(sonde) {
    var L0 = sonde.launch;
    if (L0 && L0.lat != null && L0.lon != null && isFinite(L0.lat) && isFinite(L0.lon) &&
            Math.abs(L0.lat) <= 90 && Math.abs(L0.lon) <= 180) return [L0.lat, L0.lon];
    var tr = _gaSondeTrajectory(sonde);
    return tr.length ? tr[0] : null;
}

var _gaSondeMarkers = [];     // index-aligned with _gaSondeData (null when unplaced)

function _gaSondeRenderOnMap() {
    _gaSondeRemoveFromMap();
    if (!detailMap || !_gaSondeData) return;

    // Amber diamonds at the release point — the RT recon overlay's sonde
    // symbol. Drift trails are drawn only for the selected sonde (the old
    // per-sonde rainbow trails + launch/splash circles buried the flight track).
    for (var si = 0; si < _gaSondeData.length; si++) {
        var sonde = _gaSondeData[si];
        var at = _gaSondeAnchor(sonde);
        _gaSondeMarkers.push(null);
        if (!at) continue;
        var st = _gaSondeStats(sonde);
        var tip = '<b>Sonde ' + (si + 1) + '</b> · ' + _gaTime(sonde.launch_time, true) + '<br>' +
            (st.wl150 != null ? 'WL150: <b>' + Math.round(st.wl150) + ' kt</b> · ' : '') +
            (st.vmax != null ? 'Max: ' + Math.round(st.vmax) + ' kt' + (st.vmaxP != null ? ' @ ' + Math.round(st.vmaxP) + ' hPa' : '') : '') +
            (st.psfc != null ? '<br>Sfc P: ' + st.psfc.toFixed(0) + ' hPa' : '') +
            (sonde.hit_surface ? '' : '<br><i>Did not reach the surface</i>') +
            '<br><span style="color:var(--slate);">Click for the profile</span>';
        var icon = L.divIcon({
            className: 'ga-sonde-dia' + (sonde.hit_surface ? '' : ' is-nosfc'),
            html: '<div data-si="' + si + '"></div>',
            iconSize: [14, 14], iconAnchor: [7, 7]
        });
        var m = L.marker(at, { icon: icon, interactive: true, pane: 'sondes', zIndexOffset: 601 })
            .bindTooltip(tip, { sticky: true, className: 'ga-fl-tooltip' });
        (function (idx) {
            m.on('click', function () { gaSondeShowSkewT(idx); });
        })(si);
        m.on('tooltipopen', function () { _gaFLTooltipOpen = true; });
        m.on('tooltipclose', function () { _gaFLTooltipOpen = false; });
        m.addTo(detailMap);
        _gaSondeMapLayers.push(m);
        _gaSondeMarkers[si] = m;
    }
    if (_gaSondeSelIdx != null) _gaSondeSelect(_gaSondeSelIdx, false);
}

// ── Selected-sonde highlight: pulsing ring + label at release, the drift
//    trail to the splash point, other diamonds dimmed, table row marked. ──
var _gaSondeSelIdx = null;
var _gaSondeSelLayers = [];

function _gaSondeClearSelection() {
    for (var i = 0; i < _gaSondeSelLayers.length; i++) {
        if (detailMap) { try { detailMap.removeLayer(_gaSondeSelLayers[i]); } catch (e) {} }
    }
    _gaSondeSelLayers = [];
    document.querySelectorAll('.ga-sonde-dia.is-dim').forEach(function (el) { el.classList.remove('is-dim'); });
}

function _gaSondeSelect(idx, pan) {
    _gaSondeClearSelection();
    _gaSondeSelIdx = idx;
    document.querySelectorAll('.ga-sonde-row').forEach(function (r) {
        var on = +r.getAttribute('data-si') === idx;
        r.classList.toggle('sel', on);
        if (on && pan) { try { r.scrollIntoView({ block: 'nearest' }); } catch (e) {} }
    });
    if (!detailMap || !_gaSondeData || !_gaSondeData[idx]) return;
    var sonde = _gaSondeData[idx], at = _gaSondeAnchor(sonde);
    if (!at) return;
    document.querySelectorAll('.ga-sonde-dia > div[data-si]').forEach(function (d) {
        d.parentNode.classList.toggle('is-dim', +d.getAttribute('data-si') !== idx);
    });
    var tr = _gaSondeTrajectory(sonde);
    if (tr.length > 1) {
        [L.polyline(tr, { color: '#111827', weight: 6, opacity: 0.6, interactive: false, pane: 'sondes' }),
         L.polyline(tr, { color: '#fbbf24', weight: 3, opacity: 1, interactive: false, pane: 'sondes' })]
            .forEach(function (ln) { ln.addTo(detailMap); _gaSondeSelLayers.push(ln); });
        var end = tr[tr.length - 1];
        var splash = L.circleMarker(end, { radius: 4.5, color: '#111827', weight: 1.5, fillColor: '#fbbf24',
            fillOpacity: 1, interactive: false, pane: 'sondes' });
        splash.addTo(detailMap); _gaSondeSelLayers.push(splash);
    }
    var st = _gaSondeStats(sonde);
    var lab = (idx + 1) + ' · ' + (sonde.launch_time ? TCTime.utc(sonde.launch_time, { date: false, zone: false }) + 'Z' : '') +
        (st.wl150 != null ? ' · ' + Math.round(st.wl150) + ' kt' : '');
    var ring = L.marker(at, {
        icon: L.divIcon({ className: 'ga-sonde-sel', iconSize: [0, 0], iconAnchor: [0, 0],
            html: '<span class="ring"></span><span class="core"></span><span class="lab">' + lab + '</span>' }),
        interactive: false, pane: 'sondes', zIndexOffset: 604   // under the sidebar (606)
    });
    ring.addTo(detailMap); _gaSondeSelLayers.push(ring);
    if (pan) _gaSondePanIntoView(at);
}

/** Pan (never zoom) so `at` sits inside the part of the map the floating
 *  sidebar and the header/timeline chrome don't cover. */
function _gaSondePanIntoView(at) {
    var size = detailMap.getSize(), cont = detailMap.getContainer();
    var left = 100, right = size.x - 40, top = 70, bottom = size.y - 70;
    var side = document.querySelector('.detail-layout:not(.side-collapsed) .detail-side');
    if (side && cont && side.offsetParent) {
        var sr = side.getBoundingClientRect(), cr = cont.getBoundingClientRect();
        if (sr.width > 0 && sr.left > cr.left) right = Math.min(right, sr.left - cr.left - 40);
    }
    if (right - left < 120) { left = 40; right = size.x - 40; }
    var pt = detailMap.latLngToContainerPoint(at);
    if (pt.x >= left && pt.x <= right && pt.y >= top && pt.y <= bottom) return;
    var cx = (left + right) / 2, cy = (top + bottom) / 2;
    var c = detailMap.latLngToContainerPoint(detailMap.getCenter());
    detailMap.panTo(detailMap.containerPointToLatLng([c.x + (pt.x - cx), c.y + (pt.y - cy)]));
}

/** Per-sonde summary numbers (kt / hPa) shared by the table, tooltips, the
 *  map label and the profile panel. Cached on the sonde. */
function _gaSondeStats(s) {
    if (s._gaStats) return s._gaStats;
    var prof = s.profile || {};
    var vmax = null, vmaxP = null;
    if (prof.wspd) {
        for (var wi = 0; wi < prof.wspd.length; wi++) {
            var w = prof.wspd[wi];
            if (w != null && w < 130 && (vmax == null || w > vmax)) { vmax = w; vmaxP = prof.pres ? prof.pres[wi] : null; }
        }
    }
    // WL150: vector-mean wind in the lowest 150 m (Franklin et al. 2003) —
    // sonde within 500 m of the surface, >= 3 winds spanning >= 75 % (112.5 m).
    var wl150 = null;
    if (prof.alt_km && s.hit_surface && prof.uwnd && prof.vwnd) {
        var minAlt = null;
        for (var ai = 0; ai < prof.alt_km.length; ai++) {
            if (prof.alt_km[ai] != null && (minAlt == null || prof.alt_km[ai] < minAlt)) minAlt = prof.alt_km[ai];
        }
        if (minAlt != null && minAlt <= 0.5) {
            var uSum = 0, vSum = 0, wCnt = 0, layerTop = minAlt + 0.15, altMin = Infinity, altMax = -Infinity;
            for (var hi = 0; hi < prof.alt_km.length; hi++) {
                if (prof.alt_km[hi] != null && prof.uwnd[hi] != null && prof.vwnd[hi] != null && prof.alt_km[hi] <= layerTop) {
                    uSum += prof.uwnd[hi]; vSum += prof.vwnd[hi]; wCnt++;
                    if (prof.alt_km[hi] < altMin) altMin = prof.alt_km[hi];
                    if (prof.alt_km[hi] > altMax) altMax = prof.alt_km[hi];
                }
            }
            if (wCnt >= 3 && (altMax - altMin) * 1000 >= 112.5) {
                wl150 = Math.sqrt(Math.pow(uSum / wCnt, 2) + Math.pow(vSum / wCnt, 2));
            }
        }
    }
    // Surface pressure: splash, then hydrostatic, then the deepest profile level.
    var psfc = s.splash_pr || s.hyd_sfcp || null;
    if (psfc == null && prof.pres) {
        for (var pi = prof.pres.length - 1; pi >= 0; pi--) {
            if (prof.pres[pi] != null && prof.pres[pi] > 850) { psfc = prof.pres[pi]; break; }
        }
    }
    s._gaStats = {
        vmax: vmax != null ? vmax * 1.944 : null, vmaxP: vmaxP,
        wl150: wl150 != null ? wl150 * 1.944 : null, psfc: psfc
    };
    return s._gaStats;
}

function _gaSondeRenderTable() {
    var wrap = document.getElementById('ga-sonde-table-wrap');
    if (!wrap || !_gaSondeData) return;

    var html = '<table style="width:100%;border-collapse:collapse;font-size:11.5px;font-variant-numeric:tabular-nums;color:var(--text);">' +
        '<tr style="color:var(--slate);border-bottom:1px solid var(--border);">' +
        '<th style="padding:5px 6px;text-align:left;">#</th>' +
        '<th style="padding:5px 6px;text-align:left;">Time (UTC)</th>' +
        '<th style="padding:5px 6px;text-align:right;" title="Mean wind in lowest 150 m (Franklin et al. 2003)">WL150</th>' +
        '<th style="padding:5px 6px;text-align:right;" title="Maximum wind speed in profile">Max</th>' +
        '<th style="padding:5px 6px;text-align:right;" title="Surface pressure (splash or hydrostatic)">Psfc</th>' +
        '<th style="padding:5px 6px;text-align:center;" title="Reached the surface?">Sfc</th></tr>';

    for (var i = 0; i < _gaSondeData.length; i++) {
        var s = _gaSondeData[i], st = _gaSondeStats(s);
        var timeShort = s.launch_time ? TCTime.utc(s.launch_time, { date: false, sec: true, zone: false }) : '';
        var wlCell = st.wl150 != null
            ? '<span style="display:inline-block;min-width:34px;padding:0 3px;border-radius:3px;text-align:right;font-weight:600;color:#fff;background:' +
              _gaReconWindColorKt(st.wl150) + ';">' + Math.round(st.wl150) + '</span>'
            : '—';
        html += '<tr class="ga-sonde-row' + (i === _gaSondeSelIdx ? ' sel' : '') + '" data-si="' + i + '" onclick="gaSondeShowSkewT(' + i + ')">' +
            '<td style="padding:4px 6px;white-space:nowrap;"><span class="ga-sd-i"></span>' + (i + 1) + '</td>' +
            '<td style="padding:4px 6px;">' + timeShort + '</td>' +
            '<td style="padding:4px 6px;text-align:right;">' + wlCell + '</td>' +
            '<td style="padding:4px 6px;text-align:right;">' + (st.vmax != null ? Math.round(st.vmax) + ' kt' : '—') + '</td>' +
            '<td style="padding:4px 6px;text-align:right;">' + (st.psfc != null ? st.psfc.toFixed(0) : '—') + '</td>' +
            '<td style="padding:4px 6px;text-align:center;color:' + (s.hit_surface ? '#16a34a' : 'var(--slate)') + ';">' +
                (s.hit_surface ? '✓' : '–') + '</td></tr>';
    }
    html += '</table>';
    wrap.innerHTML = html;
}

// ── Sonde plan-view (colored markers at a specific pressure level) ──

var _gaSondePlanVar = null;
var _gaSondePlanLevel = 850;
var _gaSondePlanLayers = [];

function _gaFLRHColor(rh) {
    if (rh == null) return '#475569';
    if (rh < 30) return '#f87171';
    if (rh < 50) return '#fb923c';
    if (rh < 60) return '#fbbf24';
    if (rh < 70) return '#a3e635';
    if (rh < 80) return '#34d399';
    if (rh < 90) return '#06b6d4';
    return '#3b82f6';
}

function _sondePlanViewColor(varName, val) {
    if (varName === 'wspd') return _gaFLWindColor(val);
    if (varName === 'temp') return _gaFLTempColor(val);
    if (varName === 'theta_e') return _gaFLThetaEColor(val);
    if (varName === 'rh') return _gaFLRHColor(val);
    return '#60a5fa';
}

function _sondePlanViewUnits(varName) {
    if (varName === 'wspd') return 'kt';
    if (varName === 'temp') return '\u00b0C';
    if (varName === 'theta_e') return 'K';
    if (varName === 'rh') return '%';
    return '';
}

function _sondePlanViewFormat(varName, val) {
    if (val == null) return '\u2014';
    if (varName === 'wspd') return Math.round(val * 1.944) + ' kt';
    if (varName === 'temp') return val.toFixed(1) + ' \u00b0C';
    if (varName === 'theta_e') return val.toFixed(1) + ' K';
    if (varName === 'rh') return val.toFixed(0) + '%';
    return val.toFixed(1);
}

window.gaSondePlanView = function (varName) {
    _gaSondePlanVar = varName;
    var levelSel = document.getElementById('ga-sonde-pv-level');
    if (levelSel) _gaSondePlanLevel = parseInt(levelSel.value);
    // Update button active states
    var btns = document.querySelectorAll('.ga-sonde-pv-btn');
    btns.forEach(function (b) {
        var bvar = b.getAttribute('data-var');
        if ((!varName && bvar === '') || bvar === varName) {
            b.classList.add('active');
        } else {
            b.classList.remove('active');
        }
    });
    _gaSondePlanViewRender();
};

window.gaSondePlanViewRefresh = function () {
    var levelSel = document.getElementById('ga-sonde-pv-level');
    if (levelSel) _gaSondePlanLevel = parseInt(levelSel.value);
    _gaSondePlanViewRender();
};

function _gaSondePlanViewRemove() {
    for (var i = 0; i < _gaSondePlanLayers.length; i++) {
        if (detailMap) detailMap.removeLayer(_gaSondePlanLayers[i]);
    }
    _gaSondePlanLayers = [];
}

function _gaSondePlanViewRender() {
    _gaSondePlanViewRemove();

    // Hide FL track when plan view is active, show when off
    _gaFLMapLayers.forEach(function (layer) {
        if (detailMap) {
            if (_gaSondePlanVar) detailMap.removeLayer(layer);
            else detailMap.addLayer(layer);
        }
    });

    if (!_gaSondePlanVar || !_gaSondeData || !detailMap) return;

    var targetP = _gaSondePlanLevel;
    var varName = _gaSondePlanVar;
    var tolerance = 25; // hPa

    _gaSondeData.forEach(function (s, si) {
        var prof = s.profile;
        if (!prof || !prof.pres || prof.pres.length === 0) return;

        var bestIdx = -1, bestDist = Infinity;
        for (var i = 0; i < prof.pres.length; i++) {
            if (prof.pres[i] == null) continue;
            var dist = Math.abs(prof.pres[i] - targetP);
            if (dist < bestDist) { bestDist = dist; bestIdx = i; }
        }
        if (bestIdx < 0 || bestDist > tolerance) return;

        var val = _getSondeVal(prof, varName, bestIdx);
        if (val == null) return;

        var lat = prof.lat[bestIdx];
        var lon = prof.lon[bestIdx];
        if (lat == null || lon == null) return;

        var color = _sondePlanViewColor(varName, val);
        var actualP = prof.pres[bestIdx];

        var tip = '<b>Sonde #' + (si + 1) + '</b><br>' +
            _sondePlanViewFormat(varName, val) + '<br>' +
            'at ' + Math.round(actualP) + ' hPa<br>' +
            _gaTime(s.launch_time, true);

        var marker = L.circleMarker([lat, lon], {
            radius: 8, fillColor: color, fillOpacity: 0.95,
            color: '#fff', weight: 2, opacity: 1,
            pane: 'markerPane'
        }).bindTooltip(tip, { sticky: true, className: 'ga-fl-tooltip' });

        marker.addTo(detailMap);
        _gaSondePlanLayers.push(marker);
    });
}

// Public helper used by the sonde-table action buttons. Lets a row's
// "Wind" button jump straight to the wind-profile view without first
// landing on Skew-T and then asking the user to switch tabs (the source
// of long-running confusion about where the wind plot lives).
window.gaSondeShowView = function (idx, mode) {
    var m = (mode === 'wind' || mode === 'xsec' || mode === 'radial') ? mode : 'skewt';
    _gaSondeViewMode = m;
    _gaSondeCurrentIdx = idx;
    // Reflect button state on the panel header pills so it's clear
    // which view is active when the panel opens.
    var panel = document.getElementById('ga-sonde-skewt-panel');
    if (panel) panel.style.display = '';
    gaSondeSetView(m);   // syncs the pills / stepper / tiles, then renders _gaSondeCurrentIdx
};

window.gaSondeShowSkewT = function (idx) {
    if (!_gaSondeData || idx >= _gaSondeData.length) return;
    var sonde = _gaSondeData[idx];
    var prof = sonde.profile;
    if (!prof) return;

    var panel = document.getElementById('ga-sonde-skewt-panel');
    if (panel) panel.style.display = '';

    // Build profiles object for renderSkewT
    var plev = prof.pres || [];
    var tK = (prof.temp || []).map(function (t) { return t != null ? t + 273.15 : null; });

    // Compute specific humidity from RH if dewpoint not available
    var qArr = [];
    if (prof.dewpoint && prof.dewpoint.some(function (d) { return d != null; })) {
        // Use dewpoint directly → convert to q
        for (var i = 0; i < plev.length; i++) {
            if (prof.dewpoint[i] != null && plev[i] != null) {
                var es = 6.112 * Math.exp(17.67 * prof.dewpoint[i] / (prof.dewpoint[i] + 243.5));
                qArr.push(0.622 * es / (plev[i] - es));
            } else { qArr.push(null); }
        }
    } else if (prof.rh) {
        // Compute from RH + temperature
        for (var i = 0; i < plev.length; i++) {
            if (prof.rh[i] != null && prof.temp[i] != null && plev[i] != null) {
                var esat = 6.112 * Math.exp(17.67 * prof.temp[i] / (prof.temp[i] + 243.5));
                var e = (prof.rh[i] / 100.0) * esat;
                qArr.push(0.622 * e / (plev[i] - e));
            } else { qArr.push(null); }
        }
    }

    var profiles = {
        plev: plev,
        t: tK,
        q: qArr.length > 0 ? qArr : null,
        u: prof.uwnd || null,
        v: prof.vwnd || null,
        showParcel: _gaSondeParcelEnabled,
    };
    // Fit the pressure axis to this drop (splash -> just above release), as the
    // RT sonde card does: a 700-mb drop otherwise fills only the bottom third
    // of a fixed 1050-500 hPa frame.
    var _ps = plev.filter(function (p) { return p != null && isFinite(p) && p > 50; });
    if (_ps.length > 1) {
        var _pLo = Math.min.apply(null, _ps), _pHi = Math.max.apply(null, _ps);
        profiles.pBottom = Math.min(1060, Math.ceil((_pHi + 15) / 10) * 10);
        profiles.pTop = Math.max(100, Math.floor((_pLo - 25) / 50) * 50);
    }
    // ...and the temperature axis: span the skewed T/Td of this drop (+ room
    // for the barb column) instead of the fixed -40..80 frame.
    var _sx = [];
    for (var _i = 0; _i < plev.length; _i++) {
        var _p = plev[_i];
        if (_p == null || !(_p > 50)) continue;
        var _sk = 70 * Math.log10(1000 / _p);
        if (prof.temp && prof.temp[_i] != null) _sx.push(prof.temp[_i] + _sk);
        if (prof.dewpoint && prof.dewpoint[_i] != null) _sx.push(prof.dewpoint[_i] + _sk);
    }
    if (_sx.length > 1) {
        var _x0 = Math.min.apply(null, _sx), _x1 = Math.max.apply(null, _sx);
        var _lo = Math.floor((_x0 - 12) / 5) * 5, _hi = Math.ceil((_x1 + 8) / 5) * 5;
        if (_hi - _lo < 45) { var _mid = (_lo + _hi) / 2; _lo = Math.floor((_mid - 22.5) / 5) * 5; _hi = _lo + 45; }
        profiles.xRange = [_lo, _hi + 0.16 * (_hi - _lo)];   // right strip = barbs
    }
    var _cs = getComputedStyle(document.documentElement);
    profiles.style = {
        noTitle: true,
        tdHalo: true,
        axisColor: (_cs.getPropertyValue('--slate') || '').trim() || undefined,
        textColor: (_cs.getPropertyValue('--text') || '').trim() || undefined,
        plotBg: 'rgba(0,0,0,0)',
        margin: { l: 40, r: 6, t: 6, b: 32 },
        pTicks: [1000, 950, 900, 850, 800, 750, 700, 650, 600, 500, 400, 300, 200]
            .filter(function (v) { return !profiles.pBottom || v <= profiles.pBottom - 12; })
    };

    _gaSondeCurrentIdx = idx;
    _gaSondeSelect(idx, true);
    _gaSondeRenderStats(sonde);

    // Render based on selected view mode
    if (_gaSondeViewMode === 'xsec') {
        _renderCrossSection('ga-sonde-skewt');
        return;  // cross-section doesn't depend on selected sonde
    } else if (_gaSondeViewMode === 'radial') {
        _renderRadialProfile('ga-sonde-skewt');
        return;
    } else if (_gaSondeViewMode === 'wind') {
        _renderSondeWindProfile(sonde, 'ga-sonde-skewt');
    } else if (typeof renderSkewT === 'function') {
        renderSkewT(profiles, 'ga-sonde-skewt');
    }

    // Title
    var title = document.getElementById('ga-sonde-skewt-title');
    if (title && _gaSondeViewMode === 'xsec') {
        title.textContent = 'Radius\u2013Height Cross-Section';
    } else if (title) {
        var _lp = sonde.launch && sonde.launch.alt_m != null ? Math.round(sonde.launch.alt_m) + ' m release' : '';
        var _ll = sonde.launch && sonde.launch.lat != null
            ? Math.abs(sonde.launch.lat).toFixed(2) + '\u00b0' + (sonde.launch.lat >= 0 ? 'N' : 'S') + ' ' +
              Math.abs(sonde.launch.lon).toFixed(2) + '\u00b0' + (sonde.launch.lon >= 0 ? 'E' : 'W') : '';
        title.innerHTML = 'Sonde ' + (idx + 1) + ' of ' + _gaSondeData.length + ' \u00b7 ' + _gaTime(sonde.launch_time, true) +
            '<span class="ga-sp-sub">' + [sonde.sonde_id ? 'ID ' + sonde.sonde_id : '', _ll, _lp]
                .filter(Boolean).join(' \u00b7 ') + '</span>';
    }

    // Populate sonde selector dropdown
    var sel = document.getElementById('ga-sonde-skewt-select');
    if (sel && sel.options.length !== _gaSondeData.length) {
        sel.innerHTML = '';
        for (var j = 0; j < _gaSondeData.length; j++) {
            var opt = document.createElement('option');
            opt.value = j;
            var t = _gaSondeData[j].launch_time;
            var _w = _gaSondeStats(_gaSondeData[j]).wl150;
            opt.textContent = (j + 1) + ' \u00b7 ' + (t ? TCTime.utc(t, { date: false, zone: false }) + 'Z' : '') +
                (_w != null ? ' \u00b7 ' + Math.round(_w) + ' kt' : '');
            sel.appendChild(opt);
        }
    }
    if (sel) sel.value = idx;

    // Derived column diagnostics come out of the skew-T pass (renderSkewT
    // fills profiles._derived), so they only show with that view.
    var _info = document.getElementById('ga-sonde-skewt-info');
    if (_info) _info.style.display = _gaSondeViewMode === 'skewt' ? '' : 'none';
    if (_gaSondeViewMode === 'skewt') _gaSondeRenderSkewTInfo(profiles, sonde, idx);
};

window.gaSondeCloseSkewT = function () {
    var panel = document.getElementById('ga-sonde-skewt-panel');
    if (panel) panel.style.display = 'none';
    _gaSondeSelIdx = null;
    _gaSondeClearSelection();
    document.querySelectorAll('.ga-sonde-row.sel').forEach(function (r) { r.classList.remove('sel'); });
};

window.gaSondeStep = function (d) {
    if (!_gaSondeData || !_gaSondeData.length) return;
    var n = _gaSondeData.length;
    gaSondeShowSkewT(((_gaSondeCurrentIdx || 0) + d + n) % n);
};

/** Three headline tiles over the plot: WL150, profile max, surface pressure. */
function _gaSondeRenderStats(sonde) {
    var el = document.getElementById('ga-sonde-skewt-stats');
    if (!el) return;
    var st = _gaSondeStats(sonde);
    function tile(v, lab, col) {
        return '<div class="ga-sp-stat"' + (col ? ' style="box-shadow:inset 3px 0 0 ' + col + ';"' : '') + '><b>' + v + '</b><span>' + lab + '</span></div>';
    }
    el.innerHTML =
        tile(st.wl150 != null ? Math.round(st.wl150) + ' kt' : '\u2014', 'WL150 (lowest 150 m)', st.wl150 != null ? _gaReconWindColorKt(st.wl150) : null) +
        tile(st.vmax != null ? Math.round(st.vmax) + ' kt' : '\u2014', 'Max' + (st.vmaxP != null ? ' @ ' + Math.round(st.vmaxP) + ' hPa' : ''), st.vmax != null ? _gaReconWindColorKt(st.vmax) : null) +
        tile(st.psfc != null ? st.psfc.toFixed(0) + ' hPa' : '\u2014', sonde.hit_surface ? (sonde.splash_pr ? 'Splash pressure' : 'Surface pressure') : 'Did not reach sfc', null);
}

var _gaSondeViewMode = 'skewt';
var _gaSondeCurrentIdx = 0;
// Parcel-theory display is OFF by default. Parcel theory (CAPE/CIN/LCL/LFC/EL)
// has limited utility for TC sondes: eyewall ascent is slantwise, the column
// is near-saturated, and surface-based parcel theory implies a local-buoyancy
// framework that doesn't apply. Users can opt in via the Parcel toggle.
var _gaSondeParcelEnabled = false;

window.gaSondeToggleParcel = function () {
    _gaSondeParcelEnabled = !_gaSondeParcelEnabled;
    var btn = document.getElementById('ga-sonde-toggle-parcel');
    if (btn) btn.classList.toggle('active', _gaSondeParcelEnabled);
    if (_gaSondeViewMode === 'skewt') gaSondeShowSkewT(_gaSondeCurrentIdx);
};

// Open cross-section or radial directly from the FL controls (no sonde selection needed)
// Move the panel above the sonde info so it's immediately visible
function _moveProfilePanelAboveSondes() {
    var panel = document.getElementById('ga-sonde-skewt-panel');
    var sondeInfo = document.getElementById('ga-sonde-info');
    if (panel && sondeInfo && panel.parentNode === sondeInfo.parentNode) {
        // Insert the profile panel before the sonde info
        sondeInfo.parentNode.insertBefore(panel, sondeInfo);
    }
}

window.gaFLOpenXSec = function () {
    _moveProfilePanelAboveSondes();
    var panel = document.getElementById('ga-sonde-skewt-panel');
    if (panel) panel.style.display = '';
    _gaFLUpdatePanelButtons('ga-fl-btn-xsec');
    gaSondeSetView('xsec');
};
window.gaFLOpenRadial = function () {
    _moveProfilePanelAboveSondes();
    var panel = document.getElementById('ga-sonde-skewt-panel');
    if (panel) panel.style.display = '';
    _gaFLUpdatePanelButtons('ga-fl-btn-radial');
    gaSondeSetView('radial');
};

window.gaSondeSetView = function (mode) {
    _gaSondeViewMode = mode;
    document.getElementById('ga-sonde-view-skewt').classList.toggle('active', mode === 'skewt');
    document.getElementById('ga-sonde-view-wind').classList.toggle('active', mode === 'wind');
    document.getElementById('ga-sonde-view-xsec').classList.toggle('active', mode === 'xsec');
    document.getElementById('ga-sonde-view-radial').classList.toggle('active', mode === 'radial');
    var isStructure = (mode === 'xsec' || mode === 'radial');
    // Show/hide sonde selector (not relevant for cross-section/radial) and variable row
    var stepper = document.getElementById('ga-sonde-stepper');
    if (stepper) stepper.style.display = isStructure ? 'none' : '';
    var stats = document.getElementById('ga-sonde-skewt-stats');
    if (stats) stats.style.display = isStructure ? 'none' : '';
    var parcelBtn = document.getElementById('ga-sonde-toggle-parcel');
    if (parcelBtn) parcelBtn.style.display = mode === 'skewt' ? '' : 'none';
    var varRow = document.getElementById('ga-xsec-var-row');
    if (varRow) varRow.style.display = isStructure ? '' : 'none';
    // Hide the derived params panel for structure views
    var info = document.getElementById('ga-sonde-skewt-info');
    if (info) info.style.display = isStructure ? 'none' : '';

    if (isStructure) {
        var panel = document.getElementById('ga-sonde-skewt-panel');
        if (panel) panel.style.display = '';
        var title = document.getElementById('ga-sonde-skewt-title');
        if (title) title.textContent = mode === 'xsec' ? 'Radius\u2013Height Cross-Section' : 'Radial Profile';
        if (mode === 'xsec') _renderCrossSection('ga-sonde-skewt');
        else _renderRadialProfile('ga-sonde-skewt');
    } else {
        gaSondeShowSkewT(_gaSondeCurrentIdx);
    }
};

function _renderSondeWindProfile(sonde, divId) {
    var prof = sonde.profile;
    if (!prof || !prof.wspd || !prof.alt_km) return;

    var altVals = [], wspdVals = [], wdirVals = [];
    for (var i = 0; i < prof.alt_km.length; i++) {
        if (prof.alt_km[i] == null || prof.wspd[i] == null) continue;
        altVals.push(prof.alt_km[i] * 1000); // convert to meters
        wspdVals.push(prof.wspd[i] * 1.944); // convert to kt
        wdirVals.push(prof.wdir ? prof.wdir[i] : null);
    }
    if (altVals.length < 3) return;

    var traces = [{
        x: wspdVals, y: altVals,
        type: 'scatter', mode: 'lines',
        name: 'Wind Speed',
        line: { color: '#60a5fa', width: 2 },
        hovertemplate: '%{x:.0f} kt at %{y:.0f} m<extra></extra>',
    }];

    // Add wind direction as a secondary trace if available
    var dirAlts = [], dirVals = [];
    for (var i = 0; i < altVals.length; i++) {
        if (wdirVals[i] != null) {
            dirAlts.push(altVals[i]);
            dirVals.push(wdirVals[i]);
        }
    }
    if (dirVals.length > 3) {
        traces.push({
            x: dirVals, y: dirAlts,
            type: 'scatter', mode: 'lines',
            name: 'Wind Dir',
            line: { color: '#fbbf24', width: 1.5, dash: 'dot' },
            xaxis: 'x2',
            hovertemplate: '%{x:.0f}\u00b0 at %{y:.0f} m<extra></extra>',
        });
    }

    var maxAlt = Math.min(Math.max.apply(null, altVals) * 1.05, 16000);

    // Theme-aware: the original off-white plot_bgcolor washed out badly
    // against the dark sonde panel surface \u2014 the recurring "wind plot is
    // hard to see in dark mode" complaint. Pull colors from the same
    // tokens skewt.js uses so both views match each other and the page.
    var _isDark = document.documentElement.getAttribute('data-theme') === 'dark';
    var _spdColor = _isDark ? '#60a5fa' : '#1d4ed8';     // blue, themed
    var _dirColor = _isDark ? '#fbbf24' : '#b45309';     // amber/orange
    var _axisCol  = _isDark ? '#8b9ec2' : '#374151';     // axis labels
    var _gridCol  = _isDark ? 'rgba(255,255,255,0.06)' : 'rgba(15,22,35,0.08)';
    var _legendBg = _isDark ? 'rgba(0,0,0,0.4)' : 'rgba(255,255,255,0.85)';
    var _legendTxt = _isDark ? '#ccc' : '#0f1623';

    // Recolor the trace marker/line so they pick up the themed shades.
    traces[0].line.color = _spdColor;
    if (traces[1]) traces[1].line.color = _dirColor;

    var layout = {
        paper_bgcolor: 'rgba(0,0,0,0)',
        // Transparent canvas \u2014 lets the panel's own surface-raised
        // background show through in both themes.
        plot_bgcolor: 'rgba(0,0,0,0)',
        margin: { l: 50, r: 50, t: 35, b: 40 },
        xaxis: {
            title: { text: 'Wind Speed (kt)', font: { size: 9, color: _spdColor } },
            color: _spdColor, tickfont: { size: 8 },
            gridcolor: _gridCol, zeroline: false,
            range: [0, Math.max.apply(null, wspdVals) * 1.1],
        },
        xaxis2: {
            title: { text: 'Direction (\u00b0)', font: { size: 9, color: _dirColor } },
            color: _dirColor, tickfont: { size: 8 },
            overlaying: 'x', side: 'top',
            range: [0, 360], dtick: 90,
            showgrid: false,
        },
        yaxis: {
            title: { text: 'Altitude (m)', font: { size: 9, color: _axisCol } },
            color: _axisCol, tickfont: { size: 8 },
            gridcolor: _gridCol, zeroline: false,
            range: [0, maxAlt],
        },
        legend: {
            font: { color: _legendTxt, size: 9 },
            x: 0.02, y: 0.98,
            bgcolor: _legendBg,
            bordercolor: _gridCol, borderwidth: 1,
        },
        showlegend: true,
    };

    gaNewPlot(divId, traces, layout, { responsive: true, displayModeBar: false });
}

// ── Radius-Height Cross-Section ─────────────────────────────────

var _xsecVar = 'wspd';

// Compute θe from T(°C), RH(%), P(hPa) using Bolton (1980) formula
function _computeThetaE(tc, rh, p) {
    if (tc == null || rh == null || p == null || p <= 0) return null;
    var tk = tc + 273.15;
    // Saturation vapor pressure (Bolton 1980)
    var es = 6.112 * Math.exp(17.67 * tc / (tc + 243.5));
    var e = (rh / 100.0) * es;
    if (e <= 0) return null;
    // Mixing ratio
    var r = 0.622 * e / (p - e);
    // LCL temperature (Bolton 1980)
    var tlcl = 1.0 / (1.0 / (tk - 55) - Math.log(rh / 100.0) / 2840.0) + 55;
    // θe (Bolton 1980, eq. 43)
    var theta_e = tk * Math.pow(1000.0 / p, 0.2854 * (1 - 0.28 * r)) *
        Math.exp((3.376 / tlcl - 0.00254) * r * 1000 * (1 + 0.81 * r));
    return isFinite(theta_e) ? theta_e : null;
}

// Get sonde profile value at a given index, computing θe if needed
function _getSondeVal(prof, varName, idx) {
    if (varName === 'wspd' && prof.wspd && prof.wspd[idx] != null) return prof.wspd[idx] * 1.944;
    if (varName === 'temp' && prof.temp && prof.temp[idx] != null) return prof.temp[idx];
    if (varName === 'rh' && prof.rh && prof.rh[idx] != null) return prof.rh[idx];
    if (varName === 'theta_e') {
        // Use stored θe if available, otherwise compute from T/RH/P
        if (prof.theta_e && prof.theta_e[idx] != null) return prof.theta_e[idx];
        if (prof.temp && prof.rh && prof.pres) {
            return _computeThetaE(prof.temp[idx], prof.rh[idx], prof.pres[idx]);
        }
    }
    return null;
}

window.gaXSecSetVar = function (v) {
    _xsecVar = v;
    document.querySelectorAll('.ga-xsec-var-btn').forEach(function (b) {
        b.classList.toggle('active', b.getAttribute('data-var') === v);
    });
    // Re-render the current view (not always cross-section)
    if (_gaSondeViewMode === 'radial') _renderRadialProfile('ga-sonde-skewt');
    else _renderCrossSection('ga-sonde-skewt');
};

function _renderCrossSection(divId) {
    var el = document.getElementById(divId);
    if (!el) return;
    _centerSourceCounts = { vdm: 0, fl_pmin: 0, ibtracs: 0 };

    var track = selectedStorm ? allTracks[selectedStorm.sid] : null;
    if (!track || track.length < 2) return;

    // Get mission date for constructing ISO timestamps
    var missionDate = '';
    if (_gaFLMissions) {
        var sel = document.getElementById('ga-fl-mission-select');
        if (sel && _gaFLMissions[sel.selectedIndex]) {
            missionDate = _gaFLMissions[sel.selectedIndex].datetime;
        }
    }
    if (!missionDate) return;
    var baseDateMs = new Date(missionDate + 'T00:00:00Z').getTime();

    var rVals = [], altVals = [], colorVals = [], hoverTexts = [];
    var varLabels = { wspd: 'Wind (kt)', temp: 'Temp (°C)', theta_e: 'θe (K)', rh: 'RH (%)' };
    var varLabel = varLabels[_xsecVar] || _xsecVar;

    // ── Flight-level data ──
    var flObs = _gaFLData10s || [];
    for (var i = 0; i < flObs.length; i++) {
        var o = flObs[i];
        if (o.lat == null || o.lon == null || o.time_sec == null) continue;

        // Interpolate storm center at this observation's time
        var obsMs = baseDateMs + o.time_sec * 1000;
        var obsISO = new Date(obsMs).toISOString().substring(0, 16);
        var ctr = _findCenterAtTime(track, obsISO);
        if (!ctr) continue;

        var dx = (o.lon - ctr.lo) * 111 * Math.cos(ctr.la * Math.PI / 180);
        var dy = (o.lat - ctr.la) * 111;
        var r = Math.sqrt(dx * dx + dy * dy);
        var alt = (o.gps_alt_m != null ? o.gps_alt_m : 3000) / 1000;

        var val = null;
        if (_xsecVar === 'wspd' && o.fl_wspd_ms != null) val = o.fl_wspd_ms * 1.944;
        else if (_xsecVar === 'temp' && o.temp_c != null) val = o.temp_c;
        else if (_xsecVar === 'theta_e') val = _gaFLObThetaE(o);
        else if (_xsecVar === 'rh') continue;  // FL data doesn't have RH
        if (val == null) continue;

        rVals.push(r);
        altVals.push(alt);
        colorVals.push(val);
        hoverTexts.push(o.time + ' UTC · r=' + r.toFixed(0) + ' km · ' + val.toFixed(1) + ' ' +
            (_xsecVar === 'wspd' ? 'kt' : _xsecVar === 'temp' ? '°C' : 'K'));
    }

    // ── Dropsonde data (filtered to current mission) ──
    var sondeRVals = [], sondeAltVals = [], sondeColorVals = [], sondeHovers = [];
    if (_gaSondeData) {
        for (var si = 0; si < _gaSondeData.length; si++) {
            var s = _gaSondeData[si];
            if (!_isSondeInMission(s, missionDate)) continue;
            var prof = s.profile;
            if (!prof || !prof.lat || !prof.alt_km) continue;

            // Interpolate center at sonde launch time
            var launchISO = (s.launch_time || '').replace('Z', '').substring(0, 16);
            var sCtr = _findCenterAtTime(track, launchISO);
            if (!sCtr) continue;

            for (var pi = 0; pi < prof.lat.length; pi++) {
                if (prof.lat[pi] == null || prof.lon[pi] == null || prof.alt_km[pi] == null) continue;

                var sdx = (prof.lon[pi] - sCtr.lo) * 111 * Math.cos(sCtr.la * Math.PI / 180);
                var sdy = (prof.lat[pi] - sCtr.la) * 111;
                var sr = Math.sqrt(sdx * sdx + sdy * sdy);
                var salt = prof.alt_km[pi];

                var sval = _getSondeVal(prof, _xsecVar, pi);
                if (sval == null) continue;

                sondeRVals.push(sr);
                sondeAltVals.push(salt);
                sondeColorVals.push(sval);
                sondeHovers.push('Sonde ' + (si + 1) + ' · r=' + sr.toFixed(0) + ' km · ' +
                    salt.toFixed(1) + ' km · ' + sval.toFixed(1));
            }
        }
    }

    // ── Color scale ──
    var colorscale, cmin, cmax;
    if (_xsecVar === 'wspd') {
        colorscale = [[0, '#3b82f6'], [0.2, '#34d399'], [0.4, '#fbbf24'],
                       [0.6, '#fb923c'], [0.8, '#f87171'], [1, '#7f1d1d']];
        cmin = 0; cmax = 180;
    } else if (_xsecVar === 'temp') {
        colorscale = [[0, '#3b82f6'], [0.3, '#22d3ee'], [0.5, '#34d399'],
                       [0.7, '#fbbf24'], [1, '#f87171']];
        cmin = -20; cmax = 30;
    } else if (_xsecVar === 'rh') {
        colorscale = [[0, '#f87171'], [0.3, '#fb923c'], [0.5, '#fbbf24'],
                       [0.7, '#34d399'], [0.85, '#06b6d4'], [1, '#3b82f6']];
        cmin = 0; cmax = 100;
    } else {
        colorscale = [[0, '#3b82f6'], [0.25, '#06b6d4'], [0.4, '#34d399'],
                       [0.6, '#fbbf24'], [0.8, '#fb923c'], [1, '#f87171']];
        cmin = 330; cmax = 370;
    }

    var traces = [];

    // Flight-level scatter
    if (rVals.length > 0) {
        traces.push({
            x: rVals, y: altVals,
            mode: 'markers', type: 'scatter',
            name: 'Flight Level',
            marker: { color: colorVals, colorscale: colorscale, cmin: cmin, cmax: cmax,
                      size: 3, opacity: 0.7,
                      colorbar: { title: varLabel, titleside: 'right', thickness: 12,
                                  len: 0.8, tickfont: { size: 8 } } },
            text: hoverTexts,
            hovertemplate: '%{text}<extra></extra>',
        });
    }

    // Sonde scatter
    if (sondeRVals.length > 0) {
        traces.push({
            x: sondeRVals, y: sondeAltVals,
            mode: 'markers', type: 'scatter',
            name: 'Dropsondes',
            marker: { color: sondeColorVals, colorscale: colorscale, cmin: cmin, cmax: cmax,
                      size: 4, opacity: 0.8, symbol: 'circle',
                      showscale: rVals.length === 0 },
            text: sondeHovers,
            hovertemplate: '%{text}<extra></extra>',
        });
    }

    if (traces.length === 0) return;

    var maxR = 300;
    var maxAlt = 16;

    var layout = {
        paper_bgcolor: 'rgba(0,0,0,0)',
        plot_bgcolor: 'rgba(247,248,250,0.85)',
        margin: { l: 50, r: 80, t: 10, b: 40 },
        xaxis: {
            title: { text: 'Radius from center (km)', font: { size: 9, color: '#5b6573' } },
            color: '#5b6573', tickfont: { size: 8 },
            gridcolor: 'rgba(15, 22, 35,0.06)', zeroline: true,
            zerolinecolor: 'rgba(15, 22, 35,0.15)',
            range: [0, maxR],
        },
        yaxis: {
            title: { text: 'Altitude (km)', font: { size: 9, color: '#5b6573' } },
            color: '#5b6573', tickfont: { size: 8 },
            gridcolor: 'rgba(15, 22, 35,0.06)', zeroline: false,
            range: [0, maxAlt],
        },
        legend: { font: { color: '#5b6573', size: 9 }, x: 0.02, y: 0.98, bgcolor: 'rgba(0,0,0,0.4)' },
        showlegend: true,
    };

    gaNewPlot(divId, traces, layout, { responsive: true, displayModeBar: true, displaylogo: false });

    var title = document.getElementById('ga-sonde-skewt-title');
    if (title) title.innerHTML = 'Radius\u2013Height Cross-Section<br><span style="font-size:9px;color:#64748b;font-weight:400;">Center: ' + _centerSourceSummary() + '</span>';
}

function _getActiveMissionDate() {
    if (!_gaFLMissions) return '';
    var sel = document.getElementById('ga-fl-mission-select');
    return (sel && _gaFLMissions[sel.selectedIndex]) ? _gaFLMissions[sel.selectedIndex].datetime : '';
}

// Cache of FL-derived center fixes (pressure minima from eye passages)
var _flCenterFixes = null;

function _buildFLCenterFixes() {
    // Find eye passages by detecting local minima in static pressure.
    // Each minimum gives a center fix (lat, lon, time_sec).
    _flCenterFixes = [];
    var obs = _gaFLData10s;
    if (!obs || obs.length < 50) return;

    // Smooth pressure to avoid noise-triggered minima (simple 30-point running mean)
    var pSmooth = [];
    var halfWin = 15;
    for (var i = 0; i < obs.length; i++) {
        var sum = 0, cnt = 0;
        for (var j = Math.max(0, i - halfWin); j <= Math.min(obs.length - 1, i + halfWin); j++) {
            if (obs[j].static_pres_hpa != null) { sum += obs[j].static_pres_hpa; cnt++; }
        }
        pSmooth.push(cnt > 0 ? sum / cnt : null);
    }

    // Find local minima: pressure lower than surrounding ±100 points by at least 3 hPa
    var searchRadius = 100;
    for (var i = searchRadius; i < obs.length - searchRadius; i++) {
        if (pSmooth[i] == null || obs[i].lat == null) continue;
        var isMin = true;
        for (var j = i - searchRadius; j <= i + searchRadius; j++) {
            if (j === i || pSmooth[j] == null) continue;
            if (pSmooth[j] < pSmooth[i] - 0.5) { isMin = false; break; }
        }
        if (!isMin) continue;
        // Verify it's a significant minimum (at least 3 hPa below edges)
        var edgeP = Math.max(pSmooth[i - searchRadius] || 0, pSmooth[i + searchRadius] || 0);
        if (edgeP - pSmooth[i] < 3) continue;

        _flCenterFixes.push({
            la: obs[i].lat, lo: obs[i].lon,
            time_sec: obs[i].time_sec,
            pres: pSmooth[i],
        });
        // Skip ahead to avoid detecting the same eye passage multiple times
        i += searchRadius;
    }
}

var _centerSourceCounts = { vdm: 0, fl_pmin: 0, ibtracs: 0 };

function _centerSourceSummary() {
    var parts = [];
    if (_centerSourceCounts.vdm > 0) parts.push('VDM: ' + _centerSourceCounts.vdm);
    if (_centerSourceCounts.fl_pmin > 0) parts.push('FL Pmin: ' + _centerSourceCounts.fl_pmin);
    if (_centerSourceCounts.ibtracs > 0) parts.push('IBTrACS: ' + _centerSourceCounts.ibtracs);
    return parts.join(' · ') || 'IBTrACS';
}

function _findCenterAtTime(track, timeISO) {
    // Find storm center at a given time.
    // Priority: 1) VDM center fix (within 3h)
    //           2) FL pressure minimum (within 2h)
    //           3) IBTrACS interpolation
    var targetMs = new Date(timeISO).getTime();
    if (isNaN(targetMs)) return findTrackPointAtTime(track, timeISO);

    // 1) Interpolate between VDM center fixes (accounts for storm translation)
    if (vdmData && vdmData.length > 0) {
        var vdmBefore = null, vdmAfter = null;
        var vdmBeforeMs = -Infinity, vdmAfterMs = Infinity;
        for (var vi = 0; vi < vdmData.length; vi++) {
            var v = vdmData[vi];
            if (v.lat == null || v.lon == null || !v.time) continue;
            var vMs = new Date(v.time).getTime();
            if (isNaN(vMs)) continue;
            if (vMs <= targetMs && vMs > vdmBeforeMs) { vdmBefore = v; vdmBeforeMs = vMs; }
            if (vMs >= targetMs && vMs < vdmAfterMs) { vdmAfter = v; vdmAfterMs = vMs; }
        }
        // Interpolate between flanking VDMs
        if (vdmBefore && vdmAfter && vdmBefore !== vdmAfter) {
            var span = vdmAfterMs - vdmBeforeMs;
            if (span > 0 && span < 21600000) { // both within 6 hours of each other
                var frac = (targetMs - vdmBeforeMs) / span;
                _centerSourceCounts.vdm++;
                return {
                    la: vdmBefore.lat + frac * (vdmAfter.lat - vdmBefore.lat),
                    lo: vdmBefore.lon + frac * (vdmAfter.lon - vdmBefore.lon),
                };
            }
        }
        // Single flanking VDM within 3 hours
        if (vdmBefore && (targetMs - vdmBeforeMs) < 10800000) {
            _centerSourceCounts.vdm++;
            return { la: vdmBefore.lat, lo: vdmBefore.lon };
        }
        if (vdmAfter && (vdmAfterMs - targetMs) < 10800000) {
            _centerSourceCounts.vdm++;
            return { la: vdmAfter.lat, lo: vdmAfter.lon };
        }
    }

    // 2) Interpolate between FL pressure minimum center fixes
    // This accounts for storm motion between eye passages.
    if (_flCenterFixes && _flCenterFixes.length > 0) {
        var missionDate = _getActiveMissionDate();
        if (missionDate) {
            var baseDateMs = new Date(missionDate + 'T00:00:00Z').getTime();
            var targetSec = (targetMs - baseDateMs) / 1000;
            var fixes = _flCenterFixes;

            if (fixes.length === 1) {
                if (Math.abs(fixes[0].time_sec - targetSec) < 7200) {
                    _centerSourceCounts.fl_pmin++;
                    return { la: fixes[0].la, lo: fixes[0].lo };
                }
            } else {
                var before = null, after = null;
                for (var fi = 0; fi < fixes.length; fi++) {
                    if (fixes[fi].time_sec <= targetSec) before = fixes[fi];
                    if (fixes[fi].time_sec >= targetSec && !after) after = fixes[fi];
                }
                if (before && after && before !== after) {
                    var frac = (targetSec - before.time_sec) / (after.time_sec - before.time_sec);
                    _centerSourceCounts.fl_pmin++;
                    return {
                        la: before.la + frac * (after.la - before.la),
                        lo: before.lo + frac * (after.lo - before.lo),
                    };
                } else if (before && Math.abs(before.time_sec - targetSec) < 7200) {
                    _centerSourceCounts.fl_pmin++;
                    return { la: before.la, lo: before.lo };
                } else if (after && Math.abs(after.time_sec - targetSec) < 7200) {
                    _centerSourceCounts.fl_pmin++;
                    return { la: after.la, lo: after.lo };
                }
            }
        }
    }

    // 3) Fall back to IBTrACS interpolation
    _centerSourceCounts.ibtracs++;
    return findTrackPointAtTime(track, timeISO);
}

function _isSondeInMission(sonde, missionDate) {
    // Check if a sonde's launch time falls on the mission date (±1 day for midnight crossings)
    if (!sonde.launch_time || !missionDate) return true; // if unknown, include it
    var sondeDate = sonde.launch_time.substring(0, 10);
    if (sondeDate === missionDate) return true;
    // Check next day for midnight-crossing missions
    var md = new Date(missionDate + 'T00:00:00Z');
    md.setUTCDate(md.getUTCDate() + 1);
    return sondeDate === md.toISOString().substring(0, 10);
}

function _renderRadialProfile(divId) {
    var el = document.getElementById(divId);
    if (!el) return;
    _centerSourceCounts = { vdm: 0, fl_pmin: 0, ibtracs: 0 };

    var track = selectedStorm ? allTracks[selectedStorm.sid] : null;
    if (!track || track.length < 2) return;

    var missionDate = _getActiveMissionDate();
    if (!missionDate) return;
    var baseDateMs = new Date(missionDate + 'T00:00:00Z').getTime();

    var varLabels2 = { wspd: 'Wind Speed (kt)', temp: 'Temperature (°C)', theta_e: 'θe (K)', rh: 'RH (%)' };
    var varColors2 = { wspd: '#60a5fa', temp: '#f87171', theta_e: '#e879f9', rh: '#06b6d4' };
    var varLabel = varLabels2[_xsecVar] || _xsecVar;
    var varColor = varColors2[_xsecVar] || '#60a5fa';

    // ── Flight-level radial profile ──
    var flR = [], flVals = [], flPres = [];
    var flObs = _gaFLData10s || [];
    for (var i = 0; i < flObs.length; i++) {
        var o = flObs[i];
        if (o.lat == null || o.lon == null || o.time_sec == null) continue;
        var obsMs = baseDateMs + o.time_sec * 1000;
        var obsISO = new Date(obsMs).toISOString().substring(0, 16);
        var ctr = _findCenterAtTime(track, obsISO);
        if (!ctr) continue;
        var dx = (o.lon - ctr.lo) * 111 * Math.cos(ctr.la * Math.PI / 180);
        var dy = (o.lat - ctr.la) * 111;
        var r = Math.sqrt(dx * dx + dy * dy);
        var val = null;
        if (_xsecVar === 'wspd' && o.fl_wspd_ms != null) val = o.fl_wspd_ms * 1.944;
        else if (_xsecVar === 'temp' && o.temp_c != null) val = o.temp_c;
        else if (_xsecVar === 'theta_e') val = _gaFLObThetaE(o);
        else if (_xsecVar === 'rh') continue;
        if (val == null) continue;
        flR.push(r);
        flVals.push(val);
        flPres.push(o.static_pres_hpa != null ? Math.round(o.static_pres_hpa) : null);
    }

    var traces = [];
    if (flR.length > 0) {
        // Individual observations colored by flight-level pressure
        traces.push({
            x: flR, y: flVals,
            type: 'scatter', mode: 'markers',
            name: 'Flight Level',
            marker: {
                color: flPres, colorscale: [[0, '#22d3ee'], [0.5, '#60a5fa'], [1, '#a78bfa']],
                cmin: 500, cmax: 900, size: 3, opacity: 0.5,
                colorbar: { title: 'hPa', titleside: 'right', thickness: 10, len: 0.5,
                             x: 1.02, tickfont: { size: 8 } },
            },
            hovertemplate: 'r=%{x:.0f} km · %{y:.1f} · %{marker.color} hPa<extra></extra>',
        });

        // Mean radial profile (5 km bins)
        var binSize = 5; // km
        var maxBin = 300;
        var binSums = {}, binCounts = {};
        for (var bi = 0; bi < flR.length; bi++) {
            var bin = Math.round(flR[bi] / binSize) * binSize;
            if (bin > maxBin) continue;
            if (!binCounts[bin]) { binSums[bin] = 0; binCounts[bin] = 0; }
            binSums[bin] += flVals[bi];
            binCounts[bin]++;
        }
        var meanR = [], meanVals = [];
        for (var b = 0; b <= maxBin; b += binSize) {
            if (binCounts[b] && binCounts[b] >= 3) { // require ≥3 obs per bin
                meanR.push(b);
                meanVals.push(binSums[b] / binCounts[b]);
            }
        }
        if (meanR.length > 3) {
            traces.push({
                x: meanR, y: meanVals,
                type: 'scatter', mode: 'lines',
                name: 'Mean Profile',
                line: { color: '#fff', width: 2.5 },
                hovertemplate: 'r=%{x:.0f} km · %{y:.1f}<extra>Mean</extra>',
            });
        }
    }

    if (traces.length === 0) return;

    var layout = {
        paper_bgcolor: 'rgba(0,0,0,0)',
        plot_bgcolor: 'rgba(247,248,250,0.85)',
        margin: { l: 55, r: 15, t: 10, b: 40 },
        xaxis: {
            title: { text: 'Radius from center (km)', font: { size: 9, color: '#5b6573' } },
            color: '#5b6573', tickfont: { size: 8 },
            gridcolor: 'rgba(15, 22, 35,0.06)', zeroline: true,
            zerolinecolor: 'rgba(15, 22, 35,0.15)', range: [0, 300],
        },
        yaxis: {
            title: { text: varLabel, font: { size: 9, color: varColor } },
            color: varColor, tickfont: { size: 8 },
            gridcolor: 'rgba(15, 22, 35,0.06)', zeroline: false,
        },
        legend: { font: { color: '#5b6573', size: 9 }, x: 0.7, y: 0.98, bgcolor: 'rgba(0,0,0,0.4)' },
        showlegend: true,
    };

    gaNewPlot(divId, traces, layout, { responsive: true, displayModeBar: true, displaylogo: false });

    var title = document.getElementById('ga-sonde-skewt-title');
    if (title) title.innerHTML = 'Radial Profile<br><span style="font-size:9px;color:#64748b;font-weight:400;">Center: ' + _centerSourceSummary() + '</span>';
}

function _gaSondeRenderSkewTInfo(profiles, sonde, idx) {
    var el = document.getElementById('ga-sonde-skewt-info');
    if (!el) return;
    var d = profiles._derived || {};
    function row(label, val, tip) {
        return '<span' + (tip ? ' title="' + tip + '"' : '') + '>' + label + '</span><span>' + val + '</span>';
    }
    var dash = '—';
    // Always-on TC-relevant column diagnostics (WL150 / max / surface P are
    // the tiles above the plot).
    var html = '<h4>Column diagnostics</h4><div class="ga-sp-grid">' +
        row('PWAT', d.pwat != null ? d.pwat.toFixed(1) + ' mm' : dash) +
        row('0°C', d.freezing_p != null ? d.freezing_p.toFixed(0) + ' hPa' : dash) +
        row('Sfc θe', d.thetaE_sfc != null ? d.thetaE_sfc.toFixed(1) + ' K' : dash,
            'Mean equivalent potential temperature in the lowest 50 hPa (boundary-layer entropy)') +
        row('Mid θe min', d.thetaE_min != null ? d.thetaE_min.toFixed(1) + ' K @ ' + d.thetaE_min_p.toFixed(0) : dash,
            'Mid-level (850-400 hPa) theta-e minimum: low values signal dry-air entrainment / downdraft potential') +
        row('Δθe', (d.thetaE_sfc != null && d.thetaE_min != null) ? (d.thetaE_sfc - d.thetaE_min).toFixed(1) + ' K' : dash,
            'Boundary-layer theta-e minus the mid-level minimum') +
        row('Sat depth', d.sat_depth_p != null ? d.sat_depth_p.toFixed(0) + ' hPa' : dash,
            'Lowest pressure where RH first drops below 90% (depth of the moist column)') +
        '</div>';
    if (profiles.showParcel === true) {
        html += '<h4>Parcel (surface-based)</h4><div class="ga-sp-grid">' +
            row('CAPE', d.cape != null ? d.cape + ' J/kg' : dash) +
            row('CIN', d.cin != null ? d.cin + ' J/kg' : dash) +
            row('LCL', d.lcl_p != null ? d.lcl_p.toFixed(0) + ' hPa' : dash) +
            row('LFC', d.lfc_p != null ? d.lfc_p.toFixed(0) + ' hPa' : dash) +
            row('EL', d.el_p != null ? d.el_p.toFixed(0) + ' hPa' : dash) +
            '</div><div class="ga-sp-note">Parcel theory has limited utility in TC eyewall / inner-core sondes (slantwise ascent, near-saturated column).</div>';
    }
    if (sonde.hyd_sfcp && sonde.splash_pr) {
        html += '<div class="ga-sp-note" style="font-style:normal;">Splash ' + sonde.splash_pr.toFixed(1) + ' hPa · hydrostatic ' + sonde.hyd_sfcp.toFixed(1) + ' hPa</div>';
    }
    el.innerHTML = html;
}

// Hook: auto-fetch sondes when a FL mission loads
var _origGaFLLoadMissionData = _gaFLLoadMissionData;
// We can't directly wrap _gaFLLoadMissionData since it's a local function.
// Instead, hook into the success callback by watching _gaFLData changes.
// Simpler approach: add a call in the existing success path.
// (This is done via the _gaFLRenderOnMap call — we piggyback on it)

var _origGaFLRenderOnMap = _gaFLRenderOnMap;
_gaFLRenderOnMap = function () {
    _origGaFLRenderOnMap();
    // Render VDMs on map if already loaded (fetch started at storm selection)
    if (_gaFLData && selectedStorm) {
        if (vdmLoaded && vdmData) {
            _vdmRenderOnMap();
        }
        // Sonde fetch is triggered from _gaFLApplyData (parallel with render)
    }
};

// Clean up sondes and VDMs on FL reset
var _origGaFLReset = _gaFLReset;
_gaFLReset = function () {
    _gaSondeHideUI();
    _gaSondeRemoveFromMap();
    _gaSondeClientCache = {};
    _vdmReset();
    _minobReset();
    _origGaFLReset();
};
window._gaFLReset = _gaFLReset;

// ── Time Series ─────────────────────────────────────────────────

// Per-variable colors. Each variable carries a {light, dark} pair so the
// time-series traces, legend toggle pills, and Plotly y-axis labels all
// use a darker shade in light mode (which made the original Tailwind-400
// colors wash out on white) and the brighter shade in dark mode.
var _GA_FL_TS_CONFIG = {
    'fl_wspd_ms':      { label: 'FL Wind Speed',   btn: 'Wind', units: 'kt', color: { light: '#1d4ed8', dark: '#60a5fa' }, yaxis: 'y',  scale: 1.944 },
    'static_pres_hpa': { label: 'Static Pressure', btn: 'Pres', units: 'hPa', color: { light: '#b45309', dark: '#fbbf24' }, yaxis: 'y2' },
    'sfcpr_hpa':       { label: 'Sfc Pressure',    btn: 'SfcP', units: 'hPa', color: { light: '#c2410c', dark: '#fb923c' }, yaxis: 'y5' },
    'temp_c':          { label: 'Temperature',     btn: 'T',    units: '\u00b0C', color: { light: '#b91c1c', dark: '#f87171' }, yaxis: 'y3' },
    'dewpoint_c':      { label: 'Dewpoint',        btn: 'Td',   units: '\u00b0C', color: { light: '#6d28d9', dark: '#a78bfa' }, yaxis: 'y3' },
    'theta_e':         { label: 'Theta-E',         btn: '\u03b8e', units: 'K', color: { light: '#a21caf', dark: '#e879f9' }, yaxis: 'y3' },
    'gps_alt_m':       { label: 'GPS Altitude',    btn: 'Alt',  units: 'm',   color: { light: '#374151', dark: '#9ca3af' }, yaxis: 'y4' },
    'vert_vel_ms':     { label: 'Vertical Velocity', btn: 'W',  units: 'm/s', color: { light: '#4d7c0f', dark: '#a3e635' }, yaxis: 'y6' },
    // Experimental SEAR 10-m estimate joined from MLBT's historical record (_gaSearAttach);
    // scored only near the storm, so gaps stay gaps.
    'sear_kt':         { label: 'SEAR 10-m est (exp)', btn: 'SEAR', units: 'kt', color: { light: '#be185d', dark: '#f472b6' }, yaxis: 'y', noConnect: true },
};

// Helper: resolve per-variable color for the active theme.
function _gaFLColor(cfg) {
    var c = cfg && cfg.color;
    if (!c) return '#5b6573';
    if (typeof c === 'string') return c;  // legacy fallback
    var dark = document.documentElement.getAttribute('data-theme') === 'dark';
    return dark ? c.dark : c.light;
}

// Resolution-specific opacity/width. The previous version forced 1-second
// data to '#0891b2' (teal) regardless of variable, which made vertical-
// velocity (and any other) 1s traces show as teal \u2014 inconsistent with
// the variable's own color used for 10s/30s. Now we differentiate
// resolutions by opacity + width only and let each variable keep its
// configured color across all three resolutions.
var _GA_FL_RES_STYLE = {
    '1s':  { opacity: 0.45, width: 1.0 },
    '10s': { opacity: 0.85, width: 1.5 },
    '30s': { opacity: 1.0,  width: 2.5 },
};

var _gaFLVarsVisible = { 'sear_kt': true, 'fl_wspd_ms': true, 'static_pres_hpa': false, 'temp_c': false, 'dewpoint_c': false, 'theta_e': false, 'gps_alt_m': false, 'sfcpr_hpa': true, 'vert_vel_ms': false };

function _gaFLUpdatePanelButtons(activeId) {
    ['ga-fl-btn-ts', 'ga-fl-btn-xsec', 'ga-fl-btn-radial'].forEach(function (id) {
        var b = document.getElementById(id);
        if (b) b.classList.toggle('active', id === activeId);
    });
}

window.gaFLOpenTimeSeries = function () {
    var panel = document.getElementById('ga-fl-ts-panel');
    if (!panel) return;
    _gaFLTSOpen = true;
    _gaFLUpdatePanelButtons('ga-fl-btn-ts');
    panel.style.display = '';
    // Move panel to the top of the left panel (above intensity timeline)
    var anchor = document.getElementById('ga-fl-ts-top-anchor');
    if (anchor && panel.parentNode !== anchor.parentNode) {
        anchor.parentNode.insertBefore(panel, anchor);
    }
    _gaFLPopulateVarToggles();
    if (_gaFLData) _gaFLRenderTimeSeries();
};

window.gaFLCloseTimeSeries = function () {
    var panel = document.getElementById('ga-fl-ts-panel');
    if (!panel) return;
    panel.style.display = 'none';
    _gaFLTSOpen = false;
    _gaFLUpdatePanelButtons(null);
    // Move panel back to right panel (after fl-controls)
    var flControls = document.getElementById('ga-fl-controls');
    if (flControls && panel.parentNode !== flControls.parentNode) {
        // Insert after the skew-T panel (or after fl-controls if skew-T absent)
        var skewtPanel = document.getElementById('ga-sonde-skewt-panel');
        var ref = skewtPanel || flControls;
        ref.parentNode.insertBefore(panel, ref.nextSibling);
    }
};

window.gaFLToggleRes = function (res) {
    _gaFLResVisible[res] = !_gaFLResVisible[res];
    var btns = document.querySelectorAll('.ga-fl-res-btn');
    btns.forEach(function (b) {
        var r = b.getAttribute('data-res');
        if (r === res) b.classList.toggle('active', _gaFLResVisible[res]);
    });
    // User wants 1s now — skip the deferred prefetch delay if it hasn't fired
    if (res === '1s' && _gaFLResVisible['1s'] && !_gaFLData1s && _gaFL1sFireNow) {
        if (_gaFL1sTimer) { clearTimeout(_gaFL1sTimer); _gaFL1sTimer = null; }
        _gaFL1sFireNow();
    }
    if (_gaFLData) _gaFLRenderTimeSeries();
};

window.gaFLToggleMinob = function () {
    _gaFLMinobVisible = !_gaFLMinobVisible;
    var btn = document.getElementById('ga-fl-minob-btn');
    if (btn) btn.classList.toggle('active', _gaFLMinobVisible);
    if (_gaFLData) _gaFLRenderTimeSeries();
    if (_gaFLData10s && detailMap) _gaFLRenderMinobGapFill();
};

window.gaFLToggleXAxis = function () {
    _gaFLXAxisMode = _gaFLXAxisMode === 'time' ? 'radius' : 'time';
    var btn = document.getElementById('ga-fl-xaxis-btn');
    if (btn) btn.textContent = _gaFLXAxisMode === 'time' ? 'Time' : 'Radius';
    if (_gaFLData) _gaFLRenderTimeSeries();
};

function _gaFLPopulateVarToggles() {
    var container = document.getElementById('ga-fl-var-toggles');
    if (!container) return;
    container.innerHTML = '';
    Object.keys(_GA_FL_TS_CONFIG).forEach(function (key) {
        var cfg = _GA_FL_TS_CONFIG[key];
        if (key === 'sear_kt' && !_gaSearHasData()) return;   // no SEAR record for this storm/mission
        var active = _gaFLVarsVisible[key];
        var col = _gaFLColor(cfg);
        var btn = document.createElement('button');
        btn.className = 'ga-btn ga-btn-xs' + (active ? ' active' : '');
        btn.style.cssText = 'font-size:9px;border-color:' + col + ';color:' + col + ';' +
            (active ? 'background:' + col + '22;' : '');
        btn.textContent = cfg.btn;
        btn.title = cfg.label + ' (' + cfg.units + ')';
        btn.onclick = function () {
            _gaFLVarsVisible[key] = !_gaFLVarsVisible[key];
            btn.classList.toggle('active', _gaFLVarsVisible[key]);
            if (key === 'sear_kt') _gaFLUpdateStatus();
            btn.style.background = _gaFLVarsVisible[key] ? _gaFLColor(cfg) + '22' : '';
            if (_gaFLData) _gaFLRenderTimeSeries();
        };
        container.appendChild(btn);
    });
}

function _gaFLRenderTimeSeries() {
    var chartDiv = document.getElementById('ga-fl-ts-chart');
    if (!chartDiv) return;

    var traces = [];
    var datasets = {};
    if (_gaFLResVisible['1s'] && _gaFLData1s) datasets['1s'] = _gaFLData1s;
    if (_gaFLResVisible['10s'] && _gaFLData10s) datasets['10s'] = _gaFLData10s;
    if (_gaFLResVisible['30s'] && _gaFLData30s) datasets['30s'] = _gaFLData30s;

    Object.keys(_GA_FL_TS_CONFIG).forEach(function (varKey) {
        if (!_gaFLVarsVisible[varKey]) return;
        var cfg = _GA_FL_TS_CONFIG[varKey];

        Object.keys(datasets).forEach(function (resKey) {
            var obs = datasets[resKey];
            var style = _GA_FL_RES_STYLE[resKey];
            var scaleFactor = cfg.scale || 1;
            var xVals = [], yVals = [];
            var hasAny = false;
            for (var i = 0; i < obs.length; i++) {
                var o = obs[i];
                // Always include the x position so all variables share the
                // same category axis — push null y for missing/out-of-range data
                var xVal;
                if (_gaFLXAxisMode === 'radius' && o.r_km != null) {
                    xVal = o.r_km;
                } else {
                    // Trim seconds; keep hours ≥24 for midnight-crossing flights
                    var t = o.time || '';
                    xVal = t.length > 5 ? t.substring(0, 5) : t;
                }
                var val = o[varKey];
                var valid = val != null && isFinite(val);
                // Filter unrealistic values
                if (valid && varKey === 'static_pres_hpa' && (val < 100 || val > 1100)) valid = false;
                if (valid && varKey === 'sfcpr_hpa' && (val < 850 || val > 1100)) valid = false;
                if (valid && varKey === 'fl_wspd_ms' && (val < 0 || val > 150)) valid = false;
                if (valid && varKey === 'temp_c' && (val < -90 || val > 60)) valid = false;
                if (valid && varKey === 'gps_alt_m' && (val < -100 || val > 25000)) valid = false;
                if (valid && varKey === 'vert_vel_ms' && (val < -30 || val > 30)) valid = false;
                xVals.push(xVal);
                if (valid) {
                    yVals.push(val * scaleFactor);
                    hasAny = true;
                } else {
                    yVals.push(null);
                }
            }
            if (!hasAny) return;

            traces.push({
                x: xVals, y: yVals,
                mode: 'lines',
                connectgaps: !cfg.noConnect,
                name: cfg.btn + ' (' + resKey + ')',
                line: { color: _gaFLColor(cfg), width: style.width, shape: 'linear' },
                opacity: style.opacity,
                yaxis: cfg.yaxis,
                hovertemplate: '%{y:.1f} ' + cfg.units + '<extra>' + cfg.label + ' (' + resKey + ')</extra>',
                showlegend: resKey === '10s',
            });
        });
    });

    // Theme-aware base colors for axis labels + the per-variable color
    // each y-axis is anchored to. Pulling the var color from cfg keeps
    // the chart axis labels in sync with the trace colors automatically
    // when the theme toggles.
    var _isDark = document.documentElement.getAttribute('data-theme') === 'dark';
    var _axisCol = _isDark ? '#8b9ec2' : '#374151';
    var _gridCol = _isDark ? 'rgba(255,255,255,0.06)' : 'rgba(15, 22, 35, 0.08)';
    var _wColor = _gaFLColor(_GA_FL_TS_CONFIG['fl_wspd_ms']);
    var _pColor = _gaFLColor(_GA_FL_TS_CONFIG['static_pres_hpa']);
    var _spColor = _gaFLColor(_GA_FL_TS_CONFIG['sfcpr_hpa']);
    var _tColor = _gaFLColor(_GA_FL_TS_CONFIG['temp_c']);
    var _aColor = _gaFLColor(_GA_FL_TS_CONFIG['gps_alt_m']);
    var _vColor = _gaFLColor(_GA_FL_TS_CONFIG['vert_vel_ms']);
    var _vZeroAlpha = _isDark ? 0.2 : 0.35;
    function _hexToRgba(hex, a) {
        var h = hex.replace('#', '');
        if (h.length === 3) h = h.split('').map(function (c) { return c + c; }).join('');
        var r = parseInt(h.slice(0, 2), 16);
        var g = parseInt(h.slice(2, 4), 16);
        var b = parseInt(h.slice(4, 6), 16);
        return 'rgba(' + r + ',' + g + ',' + b + ',' + a + ')';
    }

    var layout = {
        paper_bgcolor: 'rgba(0,0,0,0)',
        plot_bgcolor: 'rgba(0,0,0,0)',
        margin: { t: 10, r: 60, b: 40, l: 55 },
        font: { family: 'DM Sans, sans-serif', color: _axisCol, size: 10 },
        legend: { orientation: 'h', y: 1.12, font: { size: 9, color: _axisCol } },
        xaxis: {
            title: _gaFLXAxisMode === 'time' ? 'Time (UTC)' : 'Radius from center (km)',
            color: _axisCol,
            gridcolor: _gridCol,
            zeroline: false,
            // about one label per 70 px: 8 fixed ticks ran together in the
            // ~330-px drawer ("07:5408:5509:56…")
            nticks: Math.max(3, Math.min(8, Math.floor(((document.getElementById('ga-fl-ts-chart') || {}).clientWidth || 560) / 70))),
            tickangle: 0,
        },
        yaxis: {
            title: 'Wind (kt)', titlefont: { color: _wColor },
            tickfont: { color: _wColor }, gridcolor: _gridCol,
            zeroline: false, side: 'left',
        },
        yaxis2: {
            title: 'Static P (hPa)', titlefont: { color: _pColor },
            tickfont: { color: _pColor }, overlaying: 'y', side: 'right',
            autorange: 'reversed', showgrid: false,
            visible: _gaFLVarsVisible['static_pres_hpa'],
        },
        yaxis3: {
            title: 'Temp (\u00b0C)', titlefont: { color: _tColor },
            tickfont: { color: _tColor }, overlaying: 'y', side: 'left',
            position: 0, showgrid: false, visible: false, anchor: 'free',
        },
        yaxis4: {
            title: 'Alt (m)', titlefont: { color: _aColor },
            tickfont: { color: _aColor }, overlaying: 'y', side: 'right',
            showgrid: false, visible: false, anchor: 'free', position: 1,
        },
        yaxis5: {
            title: 'Sfc P (hPa)', titlefont: { color: _spColor },
            tickfont: { color: _spColor }, overlaying: 'y', side: 'right',
            autorange: 'reversed', showgrid: false, visible: false,
            anchor: 'free', position: 0.95,
        },
        yaxis6: {
            title: 'W (m/s)', titlefont: { color: _vColor },
            tickfont: { color: _vColor, size: 8 }, overlaying: 'y', side: 'right',
            showgrid: false, visible: false, anchor: 'free', position: 0.92,
            zeroline: true, zerolinecolor: _hexToRgba(_vColor, _vZeroAlpha),
        },
    };

    if (_gaFLVarsVisible['temp_c'] || _gaFLVarsVisible['dewpoint_c'] || _gaFLVarsVisible['theta_e']) {
        layout.yaxis3.visible = true;
    }
    if (_gaFLVarsVisible['gps_alt_m']) {
        layout.yaxis4.visible = true;
    }
    if (_gaFLVarsVisible['sfcpr_hpa']) {
        layout.yaxis5.visible = true;
    }
    if (_gaFLVarsVisible['vert_vel_ms']) {
        layout.yaxis6.visible = true;
    }

    // Add VDM min SLP markers on pressure axis (filtered to mission time window)
    if (vdmData && vdmData.length > 0 && _gaFLData && _gaFLData.summary) {
        var summ = _gaFLData.summary;
        var missionDate = '';
        if (_gaFLMissions) {
            var sel = document.getElementById('ga-fl-mission-select');
            if (sel && _gaFLMissions[sel.selectedIndex]) {
                missionDate = _gaFLMissions[sel.selectedIndex].datetime;
            }
        }
        // Mission time window in seconds (with ±30 min buffer)
        var mStartSec = 0, mEndSec = 86400;
        if (summ.start_time) {
            var sp = summ.start_time.split(':');
            mStartSec = parseInt(sp[0]) * 3600 + parseInt(sp[1]) * 60 - 1800;
        }
        if (summ.end_time) {
            var ep = summ.end_time.split(':');
            mEndSec = parseInt(ep[0]) * 3600 + parseInt(ep[1]) * 60 + 1800;
            if (mEndSec < mStartSec) mEndSec += 86400; // crossed midnight
        }

        // For midnight-crossing missions, also accept VDMs from the next calendar day
        var missionDateNext = '';
        if (missionDate) {
            var md = new Date(missionDate + 'T00:00:00Z');
            md.setUTCDate(md.getUTCDate() + 1);
            missionDateNext = md.toISOString().substring(0, 10);
        }

        var vdmPTimes = [], vdmPVals = [], vdmPHovers = [];
        vdmData.forEach(function (v) {
            if (!v.time) return;
            // Must have at least SLP or wind to display
            if (v.min_slp_hpa == null && v.max_fl_wind_kt == null) return;
            var vDate = v.time.substring(0, 10);
            var vHH = parseInt(v.time.substring(11, 13));
            var vMM = parseInt(v.time.substring(14, 16));
            var vSec = vHH * 3600 + vMM * 60;

            // For VDMs on the next calendar day (midnight crossing), add 24h to vSec
            if (missionDate && vDate === missionDateNext) {
                vSec += 86400;
            } else if (missionDate && vDate !== missionDate) {
                return;  // wrong day entirely
            }

            if (vSec < mStartSec || vSec > mEndSec) return;

            // Keep hours ≥24 for midnight-crossing flights (consistent with HRD labels)
            var displayHH = vHH;
            if (vDate === missionDateNext) displayHH = vHH + 24;
            var tHHMM = String(displayHH).padStart(2, '0') + ':' + String(vMM).padStart(2, '0');
            var hover = '<b>VDM OB ' + (v.ob_number || '?') + '</b><br>' +
                (v.aircraft || '') + ' ' + (v.mission_id || '') + '<br>' +
                'Min SLP: ' + v.min_slp_hpa + ' hPa';
            if (v.max_fl_wind_kt != null) hover += '<br>Max FL: ' + v.max_fl_wind_kt + ' kt';
            if (v.eye_diameter_nm != null) hover += '<br>Eye: ' + v.eye_diameter_nm + ' nm ' + (v.eye_shape || '');
            if (v.max_sfmr_kt != null) hover += '<br>SFMR: ' + v.max_sfmr_kt + ' kt';

            if (v.min_slp_hpa != null && v.min_slp_hpa >= 850) {
                vdmPTimes.push(tHHMM);
                vdmPVals.push(v.min_slp_hpa);
                vdmPHovers.push(hover);
            }
        });

        if (vdmPTimes.length > 0) {
            traces.push({
                x: vdmPTimes, y: vdmPVals,
                type: 'scatter', mode: 'markers',
                name: 'VDM SLP',
                marker: { color: '#ef4444', symbol: 'star-diamond', size: 12,
                          line: { color: '#fff', width: 1.5 } },
                hovertemplate: '%{text}<extra></extra>',
                text: vdmPHovers,
                yaxis: 'y5', showlegend: true,
            });
            // Ensure y5 axis is visible for VDM SLP even if sfcpr toggle is off
            layout.yaxis5.visible = true;
        }
    }

    // ── MINOB / HDOB overlay: peak 10-sec and 30-sec avg wind ──
    if (minobData && minobData.length > 0 && _gaFLData && _gaFLData.summary) {
        var summ2 = _gaFLData.summary;
        var mDate2 = '';
        if (_gaFLMissions) {
            var sel2 = document.getElementById('ga-fl-mission-select');
            if (sel2 && _gaFLMissions[sel2.selectedIndex]) {
                mDate2 = _gaFLMissions[sel2.selectedIndex].datetime;
            }
        }
        // Window: ±6h around HRD range — covers truncated missions while
        // mission_id matching (_gaFLMatchMinobMission) ensures same-flight data
        var hrdStart2 = 0, hrdEnd2 = 86400;
        if (summ2.start_time) {
            var sp2 = summ2.start_time.split(':');
            hrdStart2 = parseInt(sp2[0]) * 3600 + parseInt(sp2[1]) * 60;
        }
        if (summ2.end_time) {
            var ep2 = summ2.end_time.split(':');
            hrdEnd2 = parseInt(ep2[0]) * 3600 + parseInt(ep2[1]) * 60;
            if (hrdEnd2 < hrdStart2) hrdEnd2 += 86400;
        }
        var ms2 = hrdStart2 - 21600;  // 6h before HRD
        var me2 = hrdEnd2 + 21600;    // 6h after HRD
        var mDateNext2 = '';
        var mDatePrev2 = '';
        if (mDate2) {
            var md2 = new Date(mDate2 + 'T00:00:00Z');
            md2.setUTCDate(md2.getUTCDate() + 1);
            mDateNext2 = md2.toISOString().substring(0, 10);
            var mdp2 = new Date(mDate2 + 'T00:00:00Z');
            mdp2.setUTCDate(mdp2.getUTCDate() - 1);
            mDatePrev2 = mdp2.toISOString().substring(0, 10);
        }

        var chartProdLabel = (selectedStorm && selectedStorm.year >= 1997) ? 'HDOB' : 'MINOB';
        // Match the HDOB mission that corresponds to this HRD flight.
        // For HDOB era (mission_ids present) a failed match yields no
        // overlay rather than a bleed of every flight's HDOBs — see
        // matching call in _gaFLRenderMinobGapFill for the same logic.
        var chartBestMission = _gaFLMatchMinobMission(minobData, hrdStart2, hrdEnd2,
            mDate2, mDateNext2, mDatePrev2);
        var chartHasMissionIds = minobData.some(function (ob) { return !!ob.mission_id; });
        var moTimes = [], moPeak = [], mo30s = [], moSfcP = [], moTemp = [], moDewpt = [],
            moAlt = [], moStaticP = [], moHovers = [];
        minobData.forEach(function (ob) {
            if (!ob.time) return;
            if (chartHasMissionIds && (!chartBestMission || ob.mission_id !== chartBestMission)) return;
            var oDate = ob.time.substring(0, 10);
            var oHH = parseInt(ob.time.substring(11, 13));
            var oMM = parseInt(ob.time.substring(14, 16));
            var oSec = oHH * 3600 + oMM * 60;

            if (mDate2 && oDate === mDateNext2) {
                oSec += 86400;
            } else if (mDate2 && oDate === mDatePrev2) {
                oSec -= 86400;
            } else if (mDate2 && oDate !== mDate2) {
                return;
            }
            if (oSec < ms2 || oSec > me2) return;

            var displayHH2 = oHH;
            if (oDate === mDateNext2) displayHH2 = oHH + 24;
            // Keep hours ≥24 for midnight-crossing flights (consistent with HRD labels)
            var tLabel = String(displayHH2).padStart(2, '0') + ':' + String(oMM).padStart(2, '0');

            var p10 = ob.peak_10s_wspd_kt;
            var w30 = ob.wspd_30s_kt;
            if (p10 == null && w30 == null && ob.sfc_pres_hpa == null &&
                ob.temp_c == null && ob.geo_alt_m == null) return;

            // Estimate static pressure from geopotential height using hypsometric approx
            var staticP = null;
            if (ob.geo_alt_m != null && ob.geo_alt_m > 0) {
                staticP = Math.round(1013.25 * Math.pow(1 - ob.geo_alt_m / 44330, 5.255) * 10) / 10;
            }

            var hov = '<b>' + chartProdLabel + ' ' + tLabel + ' UTC</b>';
            if (p10 != null) hov += '<br>Peak 10s: ' + p10 + ' kt';
            if (w30 != null) hov += '<br>30s avg: ' + w30 + ' kt';
            if (ob.geo_alt_m != null) hov += '<br>Alt: ' + ob.geo_alt_m + ' m';
            if (staticP != null) hov += '<br>Static P: ' + staticP + ' hPa';
            if (ob.sfc_pres_hpa != null) hov += '<br>Sfc P: ' + ob.sfc_pres_hpa + ' hPa';
            if (ob.temp_c != null) hov += '<br>T: ' + ob.temp_c + ' \u00b0C';
            if (ob.dewpt_c != null) hov += '<br>Td: ' + ob.dewpt_c + ' \u00b0C';
            if (ob.aircraft) hov += '<br>' + ob.aircraft + ' ' + (ob.mission_id || '');

            moTimes.push(tLabel);
            moPeak.push(p10);
            mo30s.push(w30);
            moSfcP.push(ob.sfc_pres_hpa);
            moTemp.push(ob.temp_c);
            moDewpt.push(ob.dewpt_c);
            moAlt.push(ob.geo_alt_m);
            moStaticP.push(staticP);
            moHovers.push(hov);
        });

        if (moTimes.length > 0) {
            // Show MINOB traces that match the active FL resolution:
            //   1s or 10s FL visible → show peak 10-sec MINOB
            //   30s FL visible → show 30-sec avg MINOB
            var show10s = _gaFLResVisible['1s'] || _gaFLResVisible['10s'];
            var show30s = _gaFLResVisible['30s'];
            // If no FL resolution is active, default to peak 10s
            if (!show10s && !show30s) show10s = true;

            if (show10s) {
                traces.push({
                    x: moTimes, y: moPeak,
                    type: 'scatter', mode: 'lines',
                    name: chartProdLabel + ' Pk 10s',
                    line: { color: '#f97316', width: 1.5 },
                    marker: { color: '#f97316', symbol: 'triangle-up', size: 5,
                              line: { color: '#fff', width: 0.5 } },
                    connectgaps: false,
                    hovertemplate: '%{text}<extra></extra>',
                    text: moHovers,
                    yaxis: 'y', showlegend: true,
                    visible: _gaFLMinobVisible ? true : 'legendonly',
                });
            }
            if (show30s) {
                traces.push({
                    x: moTimes, y: mo30s,
                    type: 'scatter', mode: 'lines',
                    name: chartProdLabel + ' 30s',
                    line: { color: '#5b6573', width: 1 },
                    marker: { color: '#5b6573', symbol: 'circle', size: 3 },
                    connectgaps: false,
                    hovertemplate: '%{text}<extra></extra>',
                    text: moHovers,
                    yaxis: 'y', showlegend: true,
                    visible: _gaFLMinobVisible ? true : 'legendonly',
                });
            }

            // HDOB surface pressure on pressure axis
            if (moSfcP.some(function (v) { return v != null; }) && _gaFLVarsVisible['sfcpr_hpa']) {
                traces.push({
                    x: moTimes, y: moSfcP,
                    type: 'scatter', mode: 'lines',
                    name: chartProdLabel + ' Sfc P',
                    line: { color: '#fb923c', width: 1.5 },
                    marker: { color: '#fb923c', symbol: 'diamond', size: 4,
                              line: { color: '#fff', width: 0.5 } },
                    connectgaps: false,
                    hovertemplate: '%{text}<extra></extra>',
                    text: moHovers,
                    yaxis: 'y5', showlegend: true,
                    visible: _gaFLMinobVisible ? true : 'legendonly',
                });
            }

            // HDOB temperature on temp axis
            if (moTemp.some(function (v) { return v != null; }) && _gaFLVarsVisible['temp_c']) {
                traces.push({
                    x: moTimes, y: moTemp,
                    type: 'scatter', mode: 'lines',
                    name: chartProdLabel + ' Temp',
                    line: { color: '#f87171', width: 1 },
                    marker: { color: '#f87171', symbol: 'circle', size: 3,
                              line: { color: '#fff', width: 0.5 } },
                    connectgaps: false,
                    hovertemplate: '%{text}<extra></extra>',
                    text: moHovers,
                    yaxis: 'y3', showlegend: true,
                    visible: _gaFLMinobVisible ? true : 'legendonly',
                });
            }

            // HDOB dewpoint on temp axis
            if (moDewpt.some(function (v) { return v != null; }) && _gaFLVarsVisible['dewpoint_c']) {
                traces.push({
                    x: moTimes, y: moDewpt,
                    type: 'scatter', mode: 'lines',
                    name: chartProdLabel + ' Dewpt',
                    line: { color: '#38bdf8', width: 1 },
                    marker: { color: '#38bdf8', symbol: 'circle', size: 3,
                              line: { color: '#fff', width: 0.5 } },
                    connectgaps: false,
                    hovertemplate: '%{text}<extra></extra>',
                    text: moHovers,
                    yaxis: 'y3', showlegend: true,
                    visible: _gaFLMinobVisible ? true : 'legendonly',
                });
            }

            // HDOB geopotential altitude on alt axis
            if (moAlt.some(function (v) { return v != null; }) && _gaFLVarsVisible['gps_alt_m']) {
                traces.push({
                    x: moTimes, y: moAlt,
                    type: 'scatter', mode: 'lines',
                    name: chartProdLabel + ' Alt',
                    line: { color: '#6b7280', width: 1 },
                    marker: { color: '#6b7280', symbol: 'diamond', size: 3,
                              line: { color: '#fff', width: 0.5 } },
                    connectgaps: false,
                    hovertemplate: '%{text}<extra></extra>',
                    text: moHovers,
                    yaxis: 'y4', showlegend: true,
                    visible: _gaFLMinobVisible ? true : 'legendonly',
                });
            }

            // HDOB flight-level static pressure (estimated from geo alt) on pressure axis
            if (moStaticP.some(function (v) { return v != null; }) && _gaFLVarsVisible['static_pres_hpa']) {
                traces.push({
                    x: moTimes, y: moStaticP,
                    type: 'scatter', mode: 'lines',
                    name: chartProdLabel + ' Static P',
                    line: { color: '#fbbf24', width: 1 },
                    marker: { color: '#fbbf24', symbol: 'diamond', size: 3,
                              line: { color: '#fff', width: 0.5 } },
                    connectgaps: false,
                    hovertemplate: '%{text}<extra></extra>',
                    text: moHovers,
                    yaxis: 'y2', showlegend: true,
                    visible: _gaFLMinobVisible ? true : 'legendonly',
                });
            }

            // Update dropdown max wind if HDOB peak exceeds HRD max
            if (moPeak.length > 0) {
                var hdobMax = 0;
                for (var hi = 0; hi < moPeak.length; hi++) {
                    if (moPeak[hi] != null && moPeak[hi] > hdobMax) hdobMax = moPeak[hi];
                }
                if (hdobMax > 0 && _gaFLData.source_url) {
                    var curStats = _gaFLMissionStats[_gaFLData.source_url];
                    if (!curStats || hdobMax > curStats.maxWind) {
                        _gaFLMissionStats[_gaFLData.source_url] = { maxWind: hdobMax };
                        _gaFLPopulateMissionDropdown();
                    }
                }
            }
        }
    }

    // Build sorted category array so MINOB/VDM times interleave correctly with HRD
    if (_gaFLXAxisMode === 'time') {
        var allX = {};
        for (var ti = 0; ti < traces.length; ti++) {
            var tx = traces[ti].x;
            if (tx) for (var xi = 0; xi < tx.length; xi++) allX[tx[xi]] = 1;
        }
        var keys = Object.keys(allX);
        // Detect midnight crossing: any HRD time < mission start suggests wrap
        var crossesMidnight = false;
        if (_gaFLData && _gaFLData.summary && _gaFLData.summary.start_time) {
            var stH = parseInt(_gaFLData.summary.start_time.split(':')[0]);
            if (stH >= 18) crossesMidnight = true;  // evening start = likely midnight cross
        }
        keys.sort(function (a, b) {
            var aH = parseInt(a.split(':')[0]), aM = parseInt(a.split(':')[1]);
            var bH = parseInt(b.split(':')[0]), bM = parseInt(b.split(':')[1]);
            var aS = aH * 60 + aM, bS = bH * 60 + bM;
            if (crossesMidnight) {
                if (aH < 12) aS += 1440;
                if (bH < 12) bS += 1440;
            }
            return aS - bS;
        });
        layout.xaxis.categoryorder = 'array';
        layout.xaxis.categoryarray = keys;
    }

    var _flPlot = gaNewPlot('ga-fl-ts-chart', traces, layout, { responsive: true, displayModeBar: true, displaylogo: false });

    // Click-to-highlight on map
    gaOnPlot(_flPlot, chartDiv, 'plotly_click', function (data) {
        if (!data.points || !data.points[0]) return;
        var pt = data.points[0];
        var obs10 = _gaFLData10s;
        if (!obs10) return;
        var xVal = pt.x;
        var bestObs = null, bestDist = Infinity;
        for (var i = 0; i < obs10.length; i++) {
            var cmp = _gaFLXAxisMode === 'radius' ? obs10[i].r_km : obs10[i].time;
            if (cmp == null) continue;
            var dist = typeof cmp === 'number' ? Math.abs(cmp - (typeof xVal === 'number' ? xVal : 0)) : (cmp === xVal ? 0 : 1);
            if (dist < bestDist) { bestDist = dist; bestObs = obs10[i]; }
        }
        if (bestObs && bestObs.lat != null && detailMap) {
            if (_gaFLTSHighlight) detailMap.removeLayer(_gaFLTSHighlight);
            _gaFLTSHighlight = L.circleMarker([bestObs.lat, bestObs.lon], {
                radius: 8, fillColor: '#fff', fillOpacity: 0.9,
                color: '#60a5fa', weight: 3
            }).addTo(detailMap);
            detailMap.panTo([bestObs.lat, bestObs.lon]);
        }
    });
}

/* ══════════════════════════════════════════════════════════════
   Bridge for global_archive_ghostra.js (the GHOST Reanalysis tab).
   That tab lives in its own file — this page's logic is one IIFE, so
   allTracks / allStorms / syncIRToTime / showToast are module-private and
   invisible to it. Rather than move a 600-line tab in here or leak the
   module's state wholesale, expose the narrow surface it actually needs.

   getTrack() reads allTracks through the closure on every call on purpose:
   the single-file fallback in loadTracks() REASSIGNS allTracks, so a cached
   reference would silently go stale.
   ══════════════════════════════════════════════════════════════ */
window.GAArchive = {
    getTrack: function (sid) { return (allTracks && allTracks[sid]) || null; },
    tracksReady: function () { return !!allTracks && Object.keys(allTracks).length > 0; },
    getStorm: function (sid) {
        for (var i = 0; i < allStorms.length; i++) {
            if (allStorms[i].sid === sid) return allStorms[i];
        }
        return null;
    },
    syncIRToTime: function (dt) { return syncIRToTime(dt); },
    toast: function (msg) { return showToast(msg); },
    // NB: only selectStormFromPopup(sid) is on window — selectStorm(storm) is
    // module-private, so it has to come through here.
    selectStorm: function (storm) { return selectStorm(storm); },
    // The IR colormaps are 256x4 Uint8Array LUTs indexed by the raw uint8 Tb
    // byte — handing them out keeps the reanalysis tab's IR chip pixel-identical
    // to Storm Detail instead of re-deriving an approximation of the ramp.
    irColormaps: function () { return IR_COLORMAPS; },
    irColormapName: function () { return irSelectedColormap; }
};


// ═══════════════════════════════════════════════════════════════
// ── STORM-TOTAL RAIN (Google DeepMind PARDIG, CC BY 4.0) ──────
//    Rain within 500 km of the center, summed over every 15-min PARDIG
//    frame along the IBTrACS track (build_pardig_archive.py ->
//    cdn.tcatlas.org/pardig-v1/archive/<SID>/), storms from 2016 on.
//    The Rain rail button draws the total (PardigTotal, shared with the
//    RT monitor storm card) and opens a card charting rain near the
//    center through the storm's life.
// ═══════════════════════════════════════════════════════════════
var _RA_ROOT = 'https://cdn.tcatlas.org/pardig-v1/archive/';
var _raManifestReq = null;   // Promise<manifest|null>, once per session
var _raVisible = false;
var _raSid = null;
var _raData = null;          // {meta, idx} for _raSid
var _raOverlay = null;
var _raReq = 0;
var _raFitted = false;       // fit to the swath once per storm
var _raPrevCmap = null;      // IR colormap to restore when Rain goes off
var _raMode = 'total';       // 'total' | 'rate' (hourly snapshot nearest the IR frame)
var _raAtlas = null;         // decoded rate atlas for _raSid
var _raAtlasReq = null;
var _raRateK = -1;           // snapshot on the map
var _raRateFrame = null;     // {meta, idx} of that snapshot
var _raIrMs = null;          // latest IR frame time (epoch ms)
var _raChartShapes = null;   // chart's base shapes (stage shading)
var _raMarkTimer = null;

function _raManifest() {
    if (!_raManifestReq) {
        _raManifestReq = fetch(_RA_ROOT + 'manifest.json', { cache: 'no-store' })
            .then(function (r) { return r.ok ? r.json() : null; })
            .catch(function () { return null; });
    }
    return _raManifestReq;
}

/** Reset on storm change (renderStormDetail). The Rain button shows only
 *  for storms the manifest lists. */
function _raReset(storm) {
    _raVisible = false;
    _raHide();
    _raData = null;
    _raReq++;
    _raFitted = false;
    _raMode = 'total'; _raAtlas = null; _raAtlasReq = null; _raRateK = -1; _raRateFrame = null; _raIrMs = null;
    _raSid = storm ? storm.sid : null;
    var wrap = document.getElementById('ga-rain-toggle-wrap');
    if (wrap) wrap.style.display = 'none';
    var st = document.getElementById('ga-rain-status');
    if (st) st.textContent = '';
    if (!storm || !window.PardigTotal || (storm.year && storm.year < 2016)) return;
    var sid = storm.sid;
    _raManifest().then(function (m) {
        if (_raSid !== sid || !m || !m.storms || !m.storms[sid]) return;
        if (wrap) wrap.style.display = '';
    });
}

function _raHide() {
    if (_raOverlay && detailMap) { try { detailMap.removeLayer(_raOverlay); } catch (e) {} }
    _raOverlay = null;
    if (detailMap && window.PardigTotal) window.PardigTotal.attribution(detailMap, false);
    var lg = document.getElementById('ga-rain-legend');
    if (lg) lg.style.display = 'none';
    var card = document.getElementById('ga-rain-controls');
    if (card) card.style.display = 'none';
    var btn = document.getElementById('ga-rain-toggle-btn');
    if (btn) btn.classList.remove('active');
    // Put the IR colormap back unless it was changed while Rain was on.
    if (_raPrevCmap && irSelectedColormap === 'graylinear') switchColormap(_raPrevCmap);
    _raPrevCmap = null;
}

window.toggleArchiveRain = function () {
    var PT = window.PardigTotal, storm = selectedStorm;
    if (_raVisible) { _raVisible = false; _raHide(); return; }
    if (!storm || !PT) return;
    _raVisible = true;
    var btn = document.getElementById('ga-rain-toggle-btn');
    if (btn) btn.classList.add('active');
    _ga('ga_toggle_rain', { sid: storm.sid, storm_name: storm.name });
    if (_raData && _raSid === storm.sid) { _raShow(); return; }
    var st = document.getElementById('ga-rain-status');
    if (st) st.textContent = 'Loading...';
    var req = ++_raReq, sid = storm.sid;
    // Version the index URL by the manifest's build time: the CDN caches
    // */index.json for a day, and a rebuild (monthly, or new fields) must
    // not wait that out. The PNGs are content-named, so they stay cached.
    _raManifest().then(function (m) {
        var q = (m && m.updated) ? '?u=' + encodeURIComponent(m.updated) : '';
        return PT.load(_RA_ROOT + encodeURIComponent(sid) + '/', null, q);
    }).then(function (res) {
        if (req !== _raReq || !_raVisible) return;
        if (st) st.textContent = res ? '' : 'No rain total';
        if (!res) { _raVisible = false; _raHide(); return; }
        _raData = res;
        _raShow();
    }).catch(function (e) {
        if (req !== _raReq) return;
        console.warn('[GA] rain total', e);
        if (st) st.textContent = 'Unavailable';
        _raVisible = false;
        _raHide();
    });
};

function _raShow() {
    var PT = window.PardigTotal;
    if (!detailMap || !_raData || !PT) return;
    if (_raOverlay) { try { detailMap.removeLayer(_raOverlay); } catch (e) {} }
    // Own pane: above the IR / microwave / radar images (z 350, re-added as
    // the loop plays) and under the track (overlayPane 400) and coastlines.
    if (!detailMap.getPane('rainTotal')) {
        detailMap.createPane('rainTotal');
        detailMap.getPane('rainTotal').style.zIndex = 380;
        detailMap.getPane('rainTotal').style.pointerEvents = 'none';
    }
    _raOverlay = null;
    _raRateK = -1;
    if (_raMode === 'rate' && _raAtlas) _raShowRate();
    else _raOverlay = PT.addTo(detailMap, _raData.meta, _raData.idx, 0.85, 'rainTotal');
    PT.attribution(detailMap, true);
    // Grayscale IR under the rain colors (the color IR ramps share their
    // hues), as the RT monitor's Rain mode does.
    if (irSelectedColormap !== 'graylinear') { _raPrevCmap = irSelectedColormap; switchColormap('graylinear'); }
    _raEnsureHover();
    _raRenderLegend();
    _raRenderCard();
    // After the side panel opens for the card (its MutationObserver runs
    // after this task, the map resizes 60 ms later), so the fit sees it.
    if (!_raFitted && _raMode === 'total') { _raFitted = true; setTimeout(_raFit, 160); }
    _raSyncModeButtons();
}

/** Storm total <-> hourly rain rate. The rate atlas loads on first use. */
window.setArchiveRainMode = function (mode) {
    var PT = window.PardigTotal;
    if (!_raData || !PT || mode === _raMode) return;
    if (mode === 'rate') {
        var rate = _raData.meta.rate;
        if (!rate) return;
        if (!_raAtlas) {
            var st = document.getElementById('ga-rain-rate-time');
            if (st) st.textContent = 'Loading...';
            var sid = _raSid;
            _raAtlasReq = _raAtlasReq || PT.loadAtlas(_RA_ROOT + encodeURIComponent(sid) + '/', rate);
            _raAtlasReq.then(function (a) {
                if (_raSid !== sid) return;
                _raAtlas = a;
                _raMode = 'rate';
                if (_raVisible) {
                    _raShow();
                    setTimeout(function () { if (_raRateFrame) _raFit(_raRateFrame.meta.grid); }, 60);
                }
            }).catch(function (e) {
                console.warn('[GA] rain rate atlas', e);
                _raAtlasReq = null;
                if (st) st.textContent = 'Unavailable';
            });
            return;
        }
    }
    _raMode = mode;
    _ga('ga_rain_mode', { mode: mode, sid: _raSid });
    if (_raVisible) {
        _raShow();
        // Rate: zoom to the storm-centered window (the IR follow takes it
        // from there); total: back to the whole swath.
        setTimeout(function () {
            if (_raMode === 'rate') { if (_raRateFrame) _raFit(_raRateFrame.meta.grid); }
            else _raFit();
        }, 60);
    }
};

function _raSyncModeButtons() {
    var t = document.getElementById('ga-rain-mode-total'), r = document.getElementById('ga-rain-mode-rate');
    var hasRate = !!(_raData && _raData.meta.rate && _raData.meta.rate.t && _raData.meta.rate.t.length);
    var row = document.getElementById('ga-rain-mode-row');
    if (row) row.style.display = hasRate ? '' : 'none';
    if (t) t.classList.toggle('active', _raMode === 'total');
    if (r) r.classList.toggle('active', _raMode === 'rate');
    var st = document.getElementById('ga-rain-rate-time');
    if (st && _raMode === 'total') st.textContent = '';
}

/** Draw (or move to) the snapshot nearest the IR frame - or, before any IR
 *  frame has shown, the hour of heaviest rain near the center. */
function _raShowRate() {
    var PT = window.PardigTotal, rate = _raData && _raData.meta.rate;
    if (!PT || !rate || !_raAtlas || !detailMap) return;
    var k;
    if (_raIrMs != null) {
        k = PT.nearestFrame(rate, _raIrMs, 45);
    } else {
        var s = _raData.meta.series || {}, best = -1, bi = 0;
        (s.r100 || []).forEach(function (v, i) { if (v > best) { best = v; bi = i; } });
        var ts = s.t && s.t[bi];
        k = ts ? PT.nearestFrame(rate, Date.UTC(+ts.slice(0, 4), +ts.slice(4, 6) - 1, +ts.slice(6, 8),
                                                 +ts.slice(8, 10), +ts.slice(10, 12)), 60) : 0;
    }
    var st = document.getElementById('ga-rain-rate-time');
    if (k < 0) {
        if (_raOverlay) { try { detailMap.removeLayer(_raOverlay); } catch (e) {} _raOverlay = null; }
        _raRateK = -1; _raRateFrame = null;
        if (st) st.textContent = 'no PARDIG hour near this IR frame';
        _raRenderLegend();
        return;
    }
    if (k === _raRateK && _raOverlay) return;
    var f = PT.rateFrame(rate, _raAtlas, k);
    if (_raOverlay && _raRateK >= 0) PT.update(_raOverlay, f.meta, f.idx, 'rate');
    else {
        if (_raOverlay) { try { detailMap.removeLayer(_raOverlay); } catch (e) {} }
        _raOverlay = PT.addTo(detailMap, f.meta, f.idx, 0.85, 'rainTotal', 'rate');
    }
    _raRateK = k; _raRateFrame = f;
    if (st) st.textContent = 'PARDIG ' + TCTime.utc(rate.t[k], { date: true });
    _raRenderLegend();
}

/** IR frame changed (rawDt = frame datetime): move the rate snapshot and the
 *  chart's time marker. */
function _raSyncToTime(rawDt) {
    if (!rawDt) return;
    var d = new Date(String(rawDt).replace(' UTC', '').replace(' ', 'T') + (/[Zz]$/.test(rawDt) ? '' : 'Z'));
    if (isNaN(d.getTime())) return;
    _raIrMs = d.getTime();
    if (!_raVisible || !_raData) return;
    if (_raMode === 'rate') _raShowRate();
    if (_raMarkTimer) clearTimeout(_raMarkTimer);
    _raMarkTimer = setTimeout(_raMarkChart, irPlaying ? 250 : 0);
}

function _raMarkChart() {
    var el = document.getElementById('ga-rain-chart');
    if (!el || !el.layout || !window.Plotly || _raIrMs == null) return;
    var x = new Date(_raIrMs).toISOString().slice(0, 16);
    var line = { type: 'line', xref: 'x', yref: 'paper', x0: x, x1: x, y0: 0, y1: 1,
                 line: { color: '#f59e0b', width: 1.4 } };
    try { Plotly.relayout(el, { shapes: (_raChartShapes || []).concat([line]) }); } catch (e) {}
}

/** Fit the map to the swath, clear of the title bar + rail, the IR loop
 *  bar and the side panel (all float over the full-bleed map). */
function _raFit(g) {
    g = g || (_raData && _raData.meta.grid);
    var pad = _gaMapInsets(30);
    if (!g || !pad || !detailMap) return;
    try { detailMap.fitBounds([[g.lat_s, g.lon_w], [g.lat_n, g.lon_e]], { padding: pad, maxZoom: 7 }); } catch (e) {}
}

/** "16 Aug 18Z – 2 Sep 12Z 2017" for the frames summed. */
function _raPeriod(m) {
    var y = m.last_frame ? m.last_frame.slice(0, 4) : '';
    return TCTime.cycle(m.first_frame) + ' – ' + TCTime.cycle(m.last_frame) + (y ? ' ' + y : '');
}

function _raRenderLegend() {
    var lg = document.getElementById('ga-rain-legend'), PT = window.PardigTotal;
    if (!lg || !_raData || !PT) return;
    var m = _raData.meta;
    if (_raMode === 'rate') {
        var rt = m.rate, k = _raRateK;
        lg.innerHTML = '<div class="ga-rain-legend-title"><span>Rain rate</span></div>'     // units on the bar's two rows
            + PT.barHtml('ga-rain-bar', 'ga-rain-ticks', 'rate')
            + '<div class="ga-rain-legend-meta">' + (k >= 0 ? 'PARDIG ' + TCTime.utc(rt.t[k], { date: true }) + ' · hourly, nearest the IR frame'
                                                              : 'No PARDIG hour within 45 min of this IR frame') + '</div>'
            + '<div class="ga-rain-legend-src">' + PT.RATE_CREDIT_HTML + '</div>';
        lg.style.display = '';
        _raPlaceLegend();
        return;
    }
    lg.innerHTML = '<div class="ga-rain-legend-title"><span>Storm-total rain</span></div>'
        + PT.barHtml('ga-rain-bar', 'ga-rain-ticks')
        + '<div class="ga-rain-legend-meta">Within ' + Math.round(m.radius_km || 500) + ' km of the center · '
        + '<span style="white-space:nowrap">' + TCTime.span(m.first_frame, m.last_frame, { year: true }) + '</span></div>'
        + '<div class="ga-rain-legend-src">' + PT.CREDIT_HTML + '</div>';
    lg.title = 'PARDIG caps rain rate at ' + (m.rate_cap_mm_h || 75)
        + ' mm/h, so totals under the most intense eyewall rain run low.';
    lg.style.display = '';
    _raPlaceLegend();
    setTimeout(_raPlaceLegend, 400);     // after MapLibre re-renders the attribution line
}

/** Legend slot: bottom-left of the full-bleed map, right of the zoom
 *  buttons, above the IR loop bar and the wind-field legend (the side
 *  panel covers the right edge, the attribution under it). */
var _raLegendObs = null;
function _raPlaceLegend() {
    var lg = document.getElementById('ga-rain-legend'), el = document.getElementById('detail-map');
    if (!lg || !el || lg.style.display === 'none') return;
    var p = lg.offsetParent;
    if (!p) return;
    var pr = p.getBoundingClientRect(), mr = el.getBoundingClientRect();
    function shown(e) {
        if (!e || e.offsetParent === null || e.style.display === 'none') return null;
        var r = e.getBoundingClientRect();
        return (r.width && r.height) ? r : null;
    }
    var floor = mr.bottom - 10, left = mr.left + 10;
    var bar = shown(document.querySelector('.ir-bar')); if (bar && bar.top < floor) floor = bar.top - 8;
    var wf = shown(document.getElementById('ga-wf-legend')); if (wf && wf.top < floor) floor = wf.top - 8;
    // Phone: the side panel is a full-width bottom sheet over the map.
    var side = shown(document.getElementById('detail-side'));
    if (side && side.width > mr.width * 0.6 && side.top < floor && side.top > mr.top + 60) floor = side.top - 8;
    var zm = document.querySelector('#detail-map .maplibregl-ctrl-zoom-in');
    var zg = shown(zm && zm.parentNode);
    if (zg && zg.bottom > floor - lg.offsetHeight) left = Math.max(left, zg.right + 10);
    lg.style.left = Math.round(left - pr.left) + 'px';
    lg.style.right = 'auto';
    lg.style.bottom = Math.round(pr.bottom - floor) + 'px';
    if (!_raLegendObs && typeof ResizeObserver !== 'undefined') {
        _raLegendObs = new ResizeObserver(function () { if (_raVisible) setTimeout(_raPlaceLegend, 30); });
        [document.querySelector('.ir-bar'), document.getElementById('ga-wf-legend')].forEach(function (e) {
            if (e) _raLegendObs.observe(e);
        });
    }
}
window.addEventListener('resize', function () { if (_raVisible) _raPlaceLegend(); });

function _raRenderCard() {
    var card = document.getElementById('ga-rain-controls');
    if (!card || !_raData) return;
    var m = _raData.meta, s = m.series || {};
    card.style.display = '';
    var sum = document.getElementById('ga-rain-summary');
    var PTi = window.PardigTotal.inText;
    if (sum) sum.textContent = 'peak total ' + Math.round(m.max_mm).toLocaleString() + ' mm (' + PTi(m.max_mm) + ' in)';
    var lat = m.max_at && m.max_at[0], lon = m.max_at && m.max_at[1];
    var where = (lat != null)
        ? ' at ' + Math.abs(lat).toFixed(1) + '°' + (lat >= 0 ? 'N' : 'S') + ' '
          + Math.abs(lon).toFixed(1) + '°' + (lon >= 0 ? 'E' : 'W') : '';
    var cover = '';
    if (m.expected_frames && m.n_frames < m.expected_frames) {
        cover = ' PARDIG starts ' + TCTime.utc(m.record_start, { year: true, time: false })
            + ', so this covers ' + m.n_frames.toLocaleString() + ' of the track’s '
            + m.expected_frames.toLocaleString() + ' 15-min steps.';
    }
    var rd = document.getElementById('ga-rain-readout');
    if (rd) rd.innerHTML = 'Mean rain rate within ' + Math.round(m.inner_km || 100) + ' and '
        + Math.round(m.radius_km || 500) + ' km of the IBTrACS center, every 15 min, '
        + _raPeriod(m) + '. Storm total peaks at ' + Math.round(m.max_mm).toLocaleString() + ' mm (' + PTi(m.max_mm)
        + ' in)' + where + '.' + cover;
    var note = document.getElementById('ga-rain-note');
    if (note) note.innerHTML = 'Rain: ' + window.PardigTotal.CREDIT_HTML + '. '
        + '<span class="ga-obs-dim">Satellite-based AI estimate on a 0.1° grid; PARDIG caps rain rate at '
        + (m.rate_cap_mm_h || 75) + ' mm/h, so the heaviest eyewall rain and totals under it run low. '
        + 'Shaded: extratropical or disturbance stages.</span>';
    _raRenderChart(m, s);
}

function _raRenderChart(m, s) {
    var el = document.getElementById('ga-rain-chart');
    if (!el || !s.t || !s.t.length) return;
    var iso = s.t.map(function (t) {
        return t.slice(0, 4) + '-' + t.slice(4, 6) + '-' + t.slice(6, 8) + 'T' + t.slice(8, 10) + ':' + t.slice(10, 12);
    });
    var cap = (s.cap100 || []).map(function (c) { return Math.round(c * 100); });
    var nat = s.nature || [];
    var shapes = [], i0 = null;
    for (var i = 0; i <= iso.length; i++) {
        var non = i < iso.length && (nat[i] === 'ET' || nat[i] === 'DS');
        if (non && i0 === null) i0 = i;
        if (!non && i0 !== null) {
            shapes.push({ type: 'rect', xref: 'x', yref: 'paper', x0: iso[i0], x1: iso[i - 1], y0: 0, y1: 1,
                          fillcolor: 'rgba(148,163,184,0.16)', line: { width: 0 }, layer: 'below' });
            i0 = null;
        }
    }
    var base = (typeof _tcaPlotlyBase === 'function') ? _tcaPlotlyBase() : {};
    var rd = (window.TCATheme && window.TCATheme.readVar) ? window.TCATheme.readVar : function () { return ''; };
    var axis = rd('--plot-axis') || '#5b6573', grid = rd('--plot-grid') || 'rgba(15,22,35,0.22)';
    var bg = rd('--surface-raised') || '#ffffff';
    var inner = Math.round(m.inner_km || 100), outer = Math.round(m.radius_km || 500);
    // in/h beside mm/h: hover carries both, and a right axis in in/h shares the left axis' range exactly (an
    // explicit range on both, from the data max; Plotly draws an axis only for a trace on it, hence the empty one).
    var MMI = window.PardigTotal.MM_PER_IN;
    var r100 = s.r100 || [], r500 = s.r500 || [];
    var ymax = 1;
    r100.concat(r500).forEach(function (v) { if (v != null && isFinite(v) && v > ymax) ymax = v; });
    ymax *= 1.08;
    var traces = [{
        x: iso, y: r100, type: 'scatter', mode: 'lines', name: 'Within ' + inner + ' km',
        line: { color: '#0891b2', width: 1.6 }, fill: 'tozeroy', fillcolor: 'rgba(6,182,212,0.22)',
        customdata: cap.map(function (c, k) { return [c, nat[k] || '', (r100[k] || 0) / MMI]; }),
        hovertemplate: '<b>%{x|' + TCTime.plotly.utc + '}</b><br>Within ' + inner + ' km: %{y:.1f} mm/h'
            + ' (%{customdata[2]:.2f} in/h)'
            + '<br>At the 75 mm/h cap: %{customdata[0]}%<extra>%{customdata[1]}</extra>'
    }, {
        x: iso, y: r500, type: 'scatter', mode: 'lines', name: 'Within ' + outer + ' km',
        line: { color: '#64748b', width: 1.4, dash: 'dot' },
        customdata: r500.map(function (v) { return (v || 0) / MMI; }),
        hovertemplate: 'Within ' + outer + ' km: %{y:.1f} mm/h (%{customdata:.2f} in/h)<extra></extra>'
    }, {
        x: [iso[0]], y: [null], yaxis: 'y2', type: 'scatter', mode: 'lines', showlegend: false, hoverinfo: 'skip'
    }];
    var layout = Object.assign({}, base, {
        paper_bgcolor: bg, plot_bgcolor: bg, height: 170,
        margin: { l: 40, r: 40, t: 22, b: 26 },
        xaxis: { type: 'date', tickformat: TCTime.plotly.day, tickfont: { size: 10, color: axis },
                 gridcolor: grid, linecolor: grid },
        yaxis: { title: { text: 'mm/h', font: { size: 10, color: axis } }, tickfont: { size: 10, color: axis },
                 gridcolor: grid, range: [0, ymax], fixedrange: true },
        yaxis2: { title: { text: 'in/h', font: { size: 10, color: axis } }, tickfont: { size: 10, color: axis },
                  overlaying: 'y', side: 'right', range: [0, ymax / MMI], showgrid: false, zeroline: false,
                  fixedrange: true },
        shapes: shapes, showlegend: true,
        // Above the plot, transparent: clear of the data and of theme swaps.
        legend: { orientation: 'h', x: 1, xanchor: 'right', y: 1.02, yanchor: 'bottom', bgcolor: 'rgba(0,0,0,0)',
                  font: { size: 10, color: axis } },
        hovermode: 'x unified'
    });
    // No modebar: on a 170-px card it sat on top of the legend.
    _raChartShapes = shapes.slice();
    gaNewPlot(el, traces, layout, Object.assign({}, PLOTLY_CONFIG, { displayModeBar: false })).then(function () {
        if (_raIrMs != null) _raMarkChart();
    });
}

/** Hover text for the total under the cursor, or null. */
function _raValueAt(lat, lng) {
    if (!_raVisible || !_raData || !window.PardigTotal) return null;
    if (_raMode === 'rate') {
        var v = _raRateFrame ? window.PardigTotal.valueText(_raRateFrame.meta, _raRateFrame.idx, lat, lng, 'rate') : null;
        return v ? 'Rain rate ' + v : null;
    }
    var t = window.PardigTotal.valueText(_raData.meta, _raData.idx, lat, lng);
    return t ? 'Rain total ' + t : null;
}

/** The detail map's hover tooltip is wired when IR first draws; the rain
 *  total needs it even with IR off. */
function _raEnsureHover() {
    if (!detailMap || detailMap._irHoverAttached) return;
    irTbTooltip = L.popup({
        closeButton: false, autoPan: false, autoClose: false,
        className: 'ir-tb-tooltip', offset: [12, -12]
    });
    detailMap.on('mousemove', _handleIRMouseMove);
    detailMap.on('mouseout', function () {
        if (irTbTooltip && detailMap.hasLayer(irTbTooltip)) detailMap.closePopup(irTbTooltip);
    });
    detailMap._irHoverAttached = true;
}

/** Rain-only tooltip (no IR / radar value under the cursor). */
function _raTipOnly(e, raTxt) {
    if (!irTbTooltip || !detailMap) return;
    var lat = e.latlng.lat, lng = ((e.latlng.lng + 180) % 360 + 360) % 360 - 180;
    irTbTooltip.setLatLng(e.latlng).setContent(
        '<span class="ir-tb-val">' + raTxt + '</span>'
        + '<span class="ir-tb-sep"> &nbsp; </span>'
        + '<span class="ir-tb-coord">' + Math.abs(lat).toFixed(2) + (lat >= 0 ? '°N' : '°S') + ', '
        + Math.abs(lng).toFixed(2) + (lng >= 0 ? '°E' : '°W') + '</span>');
    if (!detailMap.hasLayer(irTbTooltip)) irTbTooltip.openOn(detailMap);
}

})();
