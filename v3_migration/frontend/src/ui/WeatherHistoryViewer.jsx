import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import uPlot from 'uplot';
import 'uplot/dist/uPlot.min.css';
import { socket } from '../socket';
import { apiUrl } from '../utils/apiBase';
import { authFetch } from '../auth/authClient';
import './WeatherHistoryViewer.css';

const RANGES = [
    { id: 'live', label: 'Live', ms: 60 * 60 * 1000 },
    { id: '1h', label: '1h', ms: 60 * 60 * 1000 },
    { id: '6h', label: '6h', ms: 6 * 60 * 60 * 1000 },
    { id: '24h', label: '24h', ms: 24 * 60 * 60 * 1000 },
    { id: '7d', label: '7d', ms: 7 * 24 * 60 * 60 * 1000 },
    { id: '30d', label: '30d', ms: 30 * 24 * 60 * 60 * 1000 },
    { id: '1y', label: '1y', ms: 365 * 24 * 60 * 60 * 1000 },
    { id: 'all', label: 'All', ms: null }
];

const ALL_FIELDS = [
    'hourlyrainin', 'eventrainin', 'dailyrainin', 'rainin', 'rainratein',
    'baromrelin', 'baromabsin',
    'windspeedmph', 'windgustmph', 'winddir',
    'tempf', 'humidity', 'dewptf', 'feelslike',
    'solarradiation', 'uv'
];

const CHART_DEFS = [
    {
        id: 'rain', title: 'Rain', unit: 'in',
        series: [
            { field: 'hourlyrainin', label: 'Rain rate', color: '#4facfe', kind: 'bars' },
            { field: 'eventrainin', label: 'Storm total', color: '#ffd166', kind: 'line' }
        ]
    },
    {
        id: 'pressure', title: 'Air pressure', unit: 'inHg',
        series: [{ field: 'baromrelin', label: 'Relative pressure', color: '#b388ff', kind: 'line' }]
    },
    {
        id: 'wind', title: 'Wind', unit: 'mph',
        series: [
            { field: 'windspeedmph', label: 'Speed', color: '#2ee6a8', kind: 'line' },
            { field: 'windgustmph', label: 'Gust', color: '#ff9f43', kind: 'line' }
        ],
        directionField: 'winddir'
    },
    {
        id: 'temp', title: 'Temperature & humidity', unit: '',
        series: [
            { field: 'tempf', label: 'Temp °F', color: '#ff6b6b', kind: 'line' },
            { field: 'humidity', label: 'Humidity %', color: '#4facfe', kind: 'line', axis: 1 }
        ]
    },
    {
        id: 'solar', title: 'Solar & UV', unit: '',
        series: [
            { field: 'solarradiation', label: 'Solar W/m²', color: '#ffd166', kind: 'line' },
            { field: 'uv', label: 'UV index', color: '#ff9ff3', kind: 'line', axis: 1 }
        ]
    }
];

function valueAt(point, field) {
    if (!point || point[field] === undefined || point[field] === null) return null;
    const v = point[field];
    if (typeof v === 'number') return Number.isFinite(v) ? v : null;
    if (typeof v === 'object') {
        if (typeof v.avg === 'number') return v.avg;
        if (typeof v.total === 'number') return v.total;
        if (typeof v.last === 'number') return v.last;
    }
    return null;
}

function formatValue(v, decimals = 2) {
    if (v === null || v === undefined || !Number.isFinite(v)) return '—';
    return Number(v).toFixed(decimals);
}

function formatTime(ms) {
    const d = new Date(ms);
    return d.toLocaleString([], { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' });
}

function arrowFor(degrees) {
    if (!Number.isFinite(degrees)) return '';
    const dirs = ['↑', '↗', '→', '↘', '↓', '↙', '←', '↖'];
    return dirs[Math.round(((degrees % 360) + 360) % 360 / 45) % 8];
}

function pressureDropIn3h(points) {
    if (!points || points.length < 2) return null;
    const last = points[points.length - 1];
    const lastP = valueAt(last, 'baromrelin');
    if (lastP === null) return null;
    const target = last.dateutc - 3 * 60 * 60 * 1000;
    let ref = null;
    for (const p of points) {
        if (p.dateutc <= target) ref = p;
        else break;
    }
    if (!ref) return null;
    const refP = valueAt(ref, 'baromrelin');
    if (refP === null) return null;
    return refP - lastP;
}

export function WeatherHistoryViewer({ onClose }) {
    const [rangeId, setRangeId] = useState('24h');
    const [points, setPoints] = useState([]);
    const [availableFields, setAvailableFields] = useState(null);
    const [loading, setLoading] = useState(false);
    const [error, setError] = useState(null);
    const [enabled, setEnabled] = useState(() => Object.fromEntries(CHART_DEFS.map((c) => [c.id, true])));
    const [showForecast, setShowForecast] = useState(false);
    const [forecastHours, setForecastHours] = useState([]);
    const [hover, setHover] = useState(null); // { timeMs, values: {field: value} }
    const [zoom, setZoom] = useState(null); // { start, end } in ms, null = full range
    const [live, setLive] = useState(false);
    const [fallingFast, setFallingFast] = useState(false);

    const chartRefs = useRef({});
    const plotsRef = useRef({});
    const containerRefs = useRef({});
    const pointsRef = useRef([]);
    const zoomRef = useRef(null);
    const liveRef = useRef(false);
    const rangeRef = useRef('24h');
    const enabledRef = useRef(enabled);
    const showForecastRef = useRef(false);
    const forecastRef = useRef([]);
    const syncingRef = useRef(false);

    pointsRef.current = points;
    zoomRef.current = zoom;
    liveRef.current = live;
    rangeRef.current = rangeId;
    enabledRef.current = enabled;
    showForecastRef.current = showForecast;
    forecastRef.current = forecastHours;

    const visibleCharts = useMemo(
        () => CHART_DEFS.filter((c) => enabled[c.id]),
        [enabled]
    );

    const fetchHistory = useCallback(async (range, endMs = Date.now()) => {
        const def = RANGES.find((r) => r.id === range) || RANGES[3];
        let startMs;
        if (def.ms === null) {
            try {
                const res = await authFetch(apiUrl('/api/weather-history/range'));
                if (res.ok) {
                    const data = await res.json();
                    startMs = data.first || endMs - 30 * 24 * 60 * 60 * 1000;
                } else {
                    startMs = endMs - 30 * 24 * 60 * 60 * 1000;
                }
            } catch {
                startMs = endMs - 30 * 24 * 60 * 60 * 1000;
            }
        } else {
            startMs = endMs - def.ms;
        }
        setLoading(true);
        setError(null);
        try {
            const params = new URLSearchParams({
                start: String(startMs),
                end: String(endMs),
                fields: ALL_FIELDS.join(','),
                maxPoints: '1000'
            });
            const res = await authFetch(apiUrl(`/api/weather-history?${params}`));
            if (!res.ok) throw new Error(`History request failed (${res.status})`);
            const data = await res.json();
            setPoints(Array.isArray(data.points) ? data.points : []);
            if (!liveRef.current) setZoom(null);
        } catch (err) {
            setError(err.message || 'Failed to load history');
            setPoints([]);
        } finally {
            setLoading(false);
        }
    }, []);

    useEffect(() => {
        fetchHistory(rangeId);
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [rangeId]);

    useEffect(() => {
        const onKeyDown = (e) => {
            if (e.key === 'Escape') onClose();
        };
        window.addEventListener('keydown', onKeyDown);
        return () => window.removeEventListener('keydown', onKeyDown);
    }, [onClose]);

    useEffect(() => {
        authFetch(apiUrl('/api/weather-history/fields'))
            .then((res) => (res.ok ? res.json() : null))
            .then((data) => {
                if (Array.isArray(data?.fields)) {
                    setAvailableFields(data.fields);
                    if (data.fields.length > 0) {
                        setEnabled((prev) => {
                            const next = { ...prev };
                            for (const def of CHART_DEFS) {
                                const hasAny = def.series.some((s) => data.fields.includes(s.field));
                                if (!hasAny) next[def.id] = false;
                            }
                            return next;
                        });
                    }
                }
            })
            .catch(() => {});
    }, []);

    // Live mode: keep the right edge at "now" and refetch as new readings arrive.
    useEffect(() => {
        if (!live) return;
        const timer = setInterval(() => fetchHistory(rangeRef.current), 60 * 1000);
        return () => clearInterval(timer);
    }, [live, fetchHistory]);

    useEffect(() => {
        if (!socket) return;
        const onPoint = (reading) => {
            if (!reading || !Number.isFinite(reading.dateutc)) return;
            if (!liveRef.current && zoomRef.current) return;
            setPoints((prev) => {
                if (prev.some((p) => p.dateutc === reading.dateutc)) return prev;
                let next = [...prev, reading].sort((a, b) => a.dateutc - b.dateutc);
                if (liveRef.current) {
                    const def = RANGES.find((r) => r.id === rangeRef.current) || RANGES[0];
                    if (def.ms) {
                        const cutoff = Date.now() - def.ms;
                        next = next.filter((p) => p.dateutc >= cutoff);
                    }
                }
                return next.slice(-2000);
            });
        };
        socket.on('weather-history-point', onPoint);
        return () => socket.off('weather-history-point', onPoint);
    }, []);

    useEffect(() => {
        setFallingFast((pressureDropIn3h(points) || 0) > 0.06);
    }, [points]);

    // Forecast overlay: hourly rain chance for the next 24h.
    useEffect(() => {
        if (!showForecast || !socket) return;
        const onUpdate = (data) => {
            if (data?.hours) setForecastHours(data.hours);
        };
        socket.on('hourly-rain-update', onUpdate);
        socket.emit('request-hourly-rain', { dayOffset: 0 });
        return () => socket.off('hourly-rain-update', onUpdate);
    }, [showForecast]);

    const buildData = useCallback((def) => {
        const pts = pointsRef.current;
        if (def.id === 'rain' && showForecastRef.current) {
            const forecast = forecastRef.current
                .map((h) => {
                    const t = Date.parse(h.time);
                    return Number.isFinite(t) ? { t: t / 1000, prob: h.probability ?? null } : null;
                })
                .filter(Boolean);

            const byTs = new Map();
            for (const p of pts) {
                const ts = p.dateutc / 1000;
                byTs.set(ts, { point: p, prob: null });
            }
            for (const f of forecast) {
                let matched = false;
                for (const [ts, entry] of byTs) {
                    if (Math.abs(ts - f.t) < 1800) {
                        entry.prob = f.prob;
                        matched = true;
                    }
                }
                if (!matched) {
                    byTs.set(f.t, { point: null, prob: f.prob });
                }
            }
            const xs = [...byTs.keys()].sort((a, b) => a - b);
            const series = def.series.map((s) => xs.map((x) => valueAt(byTs.get(x).point, s.field)));
            const overlay = xs.map((x) => byTs.get(x).prob);
            return [xs, ...series, overlay];
        }
        const xs = pts.map((p) => p.dateutc / 1000);
        const series = def.series.map((s) => pts.map((p) => valueAt(p, s.field)));
        return [xs, ...series];
    }, []);

    const syncZoom = useCallback((sourceId, start, end) => {
        if (syncingRef.current) return;
        syncingRef.current = true;
        try {
            for (const [id, plot] of Object.entries(plotsRef.current)) {
                if (id !== sourceId && plot) plot.setScale('x', { min: start, max: end });
            }
        } finally {
            syncingRef.current = false;
        }
    }, []);

    const createPlot = useCallback((def) => {
        const el = containerRefs.current[def.id];
        if (!el) return;
        const existing = plotsRef.current[def.id];
        if (existing) {
            if (existing._whWheelHandler) {
                el.removeEventListener('wheel', existing._whWheelHandler);
            }
            existing.destroy();
            delete plotsRef.current[def.id];
        }
        const seriesDefs = def.series.map((s) => ({
            label: s.label,
            stroke: s.color,
            width: 1.5,
            scale: s.axis === 1 ? 'y1' : 'y',
            spanGaps: true,
            ...(s.kind === 'bars' ? { paths: uPlot.paths.bars({ size: [0.7, 60] }) } : {})
        }));
        if (def.id === 'rain' && showForecastRef.current) {
            seriesDefs.push({ label: 'Forecast rain chance %', stroke: '#ff9ff3', width: 1, dash: [4, 3], scale: 'y1', spanGaps: true });
        }
        const hasSecondaryAxis = def.series.some((s) => s.axis === 1) || (def.id === 'rain' && showForecastRef.current);
        const axes = [
            { stroke: '#8fa3bf', grid: { stroke: 'rgba(143,163,191,0.15)' }, ticks: { stroke: 'rgba(143,163,191,0.3)' } },
            { stroke: '#8fa3bf', grid: { stroke: 'rgba(143,163,191,0.15)' }, ticks: { stroke: 'rgba(143,163,191,0.3)' }, size: 54 }
        ];
        if (hasSecondaryAxis) {
            axes.push({
                scale: 'y1',
                side: 1,
                stroke: '#8fa3bf',
                grid: { show: false },
                ticks: { stroke: 'rgba(143,163,191,0.3)' },
                size: 46
            });
        }
        const scales = {
            x: { time: true },
            y: {}
        };
        if (hasSecondaryAxis) {
            scales.y1 = def.id === 'rain' && showForecastRef.current ? { range: [0, 100] } : {};
        }

        const drawHooks = [];
        if (def.directionField) {
            drawHooks.push((u) => {
                const pts = pointsRef.current;
                if (!pts.length) return;
                const { left, top, width, height } = u.bbox;
                const minX = u.scales.x.min;
                const maxX = u.scales.x.max;
                if (!Number.isFinite(minX) || !Number.isFinite(maxX)) return;
                const visible = pts.filter((p) => {
                    const t = p.dateutc / 1000;
                    return t >= minX && t <= maxX && valueAt(p, def.directionField) !== null;
                });
                if (!visible.length) return;
                const step = Math.max(1, Math.ceil(visible.length / 28));
                const yPos = top + Math.min(18, Math.max(12, height * 0.16));
                const ctx = u.ctx;
                ctx.save();
                ctx.strokeStyle = 'rgba(143, 163, 191, 0.9)';
                ctx.lineWidth = 1.4;
                for (let i = 0; i < visible.length; i += step) {
                    const p = visible[i];
                    const deg = valueAt(p, def.directionField);
                    const xPos = u.valToPos(p.dateutc / 1000, 'x', true);
                    if (xPos < left + 8 || xPos > left + width - 8) continue;
                    // Meteorological wind direction: degrees is where wind blows FROM; arrow points where wind blows TO
                    const rad = ((deg + 180) * Math.PI) / 180;
                    ctx.save();
                    ctx.translate(xPos, yPos);
                    ctx.rotate(rad);
                    ctx.beginPath();
                    ctx.moveTo(0, -6);
                    ctx.lineTo(0, 6);
                    ctx.moveTo(-3.5, 1.5);
                    ctx.lineTo(0, 6);
                    ctx.lineTo(3.5, 1.5);
                    ctx.stroke();
                    ctx.restore();
                }
                ctx.restore();
            });
        }

        const opts = {
            width: Math.max(200, el.clientWidth || 600),
            height: 140,
            cursor: { sync: { key: 'weather-history' }, drag: { x: true, y: false } },
            legend: { show: false },
            scales,
            axes,
            series: [{}, ...seriesDefs],
            hooks: {
                ...(drawHooks.length ? { draw: drawHooks } : {}),
                setScale: [
                    (u, key) => {
                        if (key !== 'x' || syncingRef.current) return;
                        const { min, max } = u.scales.x;
                        if (!Number.isFinite(min) || !Number.isFinite(max) || max <= min) return;
                        const next = { start: min * 1000, end: max * 1000 };
                        const prev = zoomRef.current;
                        if (!prev || Math.abs(prev.start - next.start) > 1 || Math.abs(prev.end - next.end) > 1) {
                            setZoom(next);
                        }
                        syncZoom(def.id, min, max);
                    }
                ],
                setCursor: [
                    (u) => {
                        const idx = u.cursor.idx;
                        if (idx === null || idx === undefined || idx < 0) {
                            setHover(null);
                            return;
                        }
                        const tsSec = u.data?.[0]?.[idx];
                        if (!Number.isFinite(tsSec)) return;
                        const timeMs = Math.round(tsSec * 1000);
                        // Find matching station reading by timestamp (handles merged forecast timeline too)
                        const pts = pointsRef.current;
                        let point = pts[idx];
                        if (!point || Math.abs(point.dateutc - timeMs) > 1000) {
                            point = pts.find((p) => Math.abs(p.dateutc - timeMs) <= 1000) || null;
                        }
                        const values = {};
                        if (point) {
                            for (const chartDef of CHART_DEFS) {
                                for (const s of chartDef.series) values[s.field] = valueAt(point, s.field);
                                if (chartDef.directionField) values[chartDef.directionField] = valueAt(point, chartDef.directionField);
                            }
                        }
                        if (showForecastRef.current && forecastRef.current.length) {
                            const hit = forecastRef.current.find((h) => {
                                const t = Date.parse(h.time);
                                return Number.isFinite(t) && Math.abs(t - timeMs) < 1800 * 1000;
                            });
                            if (hit && Number.isFinite(hit.probability)) values._forecastProb = hit.probability;
                        }
                        setHover({ timeMs, values });
                    }
                ]
            }
        };
        const plot = new uPlot(opts, buildData(def), el);
        plotsRef.current[def.id] = plot;
        chartRefs.current[def.id] = plot;
        if (zoomRef.current) {
            plot.setScale('x', { min: zoomRef.current.start / 1000, max: zoomRef.current.end / 1000 });
        }
        const onWheel = (ev) => {
            ev.preventDefault();
            const { min, max } = plot.scales.x;
            if (!Number.isFinite(min) || !Number.isFinite(max) || max <= min) return;
            const rect = el.getBoundingClientRect();
            const frac = Math.min(1, Math.max(0, (ev.clientX - rect.left) / Math.max(1, rect.width)));
            const center = min + (max - min) * frac;
            const factor = ev.deltaY > 0 ? 1.2 : 1 / 1.2;
            const span = (max - min) * factor;
            const newMin = center - span * frac;
            setZoom({ start: newMin * 1000, end: (newMin + span) * 1000 });
        };
        el.addEventListener('wheel', onWheel, { passive: false });
        plot._whWheelHandler = onWheel;
    }, [buildData, syncZoom]);

    useEffect(() => {
        for (const def of visibleCharts) createPlot(def);
        const resizePlots = () => {
            for (const def of visibleCharts) {
                const el = containerRefs.current[def.id];
                const plot = plotsRef.current[def.id];
                if (el && plot && el.clientWidth > 0) {
                    plot.setSize({ width: Math.max(200, el.clientWidth), height: 140 });
                }
            }
        };
        let observer = null;
        if (typeof ResizeObserver !== 'undefined') {
            observer = new ResizeObserver(resizePlots);
            for (const def of visibleCharts) {
                const el = containerRefs.current[def.id];
                if (el) observer.observe(el);
            }
        }
        window.addEventListener('resize', resizePlots);
        return () => {
            window.removeEventListener('resize', resizePlots);
            if (observer) observer.disconnect();
            for (const def of visibleCharts) {
                const plot = plotsRef.current[def.id];
                if (plot) {
                    const el = containerRefs.current[def.id];
                    if (el && plot._whWheelHandler) el.removeEventListener('wheel', plot._whWheelHandler);
                    plot.destroy();
                    delete plotsRef.current[def.id];
                }
            }
        };
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [visibleCharts.map((c) => c.id).join(','), showForecast]);

    useEffect(() => {
        for (const def of visibleCharts) {
            const plot = plotsRef.current[def.id];
            if (plot) plot.setData(buildData(def));
        }
    }, [points, forecastHours, visibleCharts, buildData]);

    useEffect(() => {
        if (!zoom) return;
        syncingRef.current = true;
        try {
            for (const plot of Object.values(plotsRef.current)) {
                plot.setScale('x', { min: zoom.start / 1000, max: zoom.end / 1000 });
            }
        } finally {
            syncingRef.current = false;
        }
    }, [zoom]);

    const resetZoom = () => {
        setZoom(null);
        setLive(false);
        fetchHistory(rangeRef.current);
    };

    const toggleLive = () => {
        const next = !live;
        setLive(next);
        if (next) {
            setRangeId('live');
            fetchHistory('live');
        }
    };

    const toggleChart = (id) => {
        setEnabled((prev) => ({ ...prev, [id]: !prev[id] }));
    };

    const fieldAvailable = (field) => !availableFields || availableFields.includes(field);

    const hoverRows = useMemo(() => {
        if (!hover) return [];
        const rows = [];
        for (const def of CHART_DEFS) {
            if (!enabled[def.id]) continue;
            for (const s of def.series) {
                if (hover.values[s.field] !== undefined && hover.values[s.field] !== null) {
                    rows.push({ label: `${def.title} · ${s.label}`, value: hover.values[s.field], color: s.color });
                }
            }
            if (def.directionField && Number.isFinite(hover.values[def.directionField])) {
                rows.push({
                    label: `${def.title} · Direction`,
                    value: `${Math.round(hover.values[def.directionField])}° ${arrowFor(hover.values[def.directionField])}`,
                    color: '#8fa3bf'
                });
            }
        }
        if (showForecast && Number.isFinite(hover.values._forecastProb)) {
            rows.push({
                label: 'Forecast · Rain chance',
                value: `${Math.round(hover.values._forecastProb)}%`,
                color: '#ff9ff3'
            });
        }
        return rows;
    }, [hover, enabled, showForecast]);

    return createPortal(
        <div
            className="wh-overlay"
            role="dialog"
            aria-modal="true"
            aria-label="Station history"
            onClick={(e) => { if (e.target === e.currentTarget) onClose(); }}
        >
            <div className="wh-window">
                <div className="wh-header">
                    <span className="wh-title">Station history</span>
                    {fallingFast && <span className="wh-badge">⚠ Pressure falling fast</span>}
                    <span className="wh-spacer" />
                    <label className="wh-toggle">
                        <input type="checkbox" checked={live} onChange={toggleLive} /> Live
                    </label>
                    <label className="wh-toggle">
                        <input type="checkbox" checked={showForecast} onChange={(e) => setShowForecast(e.target.checked)} /> Forecast rain chance
                    </label>
                    <button className="wh-btn" onClick={resetZoom}>Reset zoom</button>
                    <button className="wh-btn" onClick={onClose}>✕ Close</button>
                </div>

                <div className="wh-ranges">
                    {RANGES.map((r) => (
                        <button
                            key={r.id}
                            className={`wh-range-btn ${rangeId === r.id ? 'active' : ''}`}
                            onClick={() => { setRangeId(r.id); setLive(r.id === 'live'); }}
                        >
                            {r.label}
                        </button>
                    ))}
                    <span className="wh-spacer" />
                    {CHART_DEFS.map((c) => (
                        <label key={c.id} className="wh-toggle">
                            <input type="checkbox" checked={!!enabled[c.id]} onChange={() => toggleChart(c.id)} /> {c.title}
                        </label>
                    ))}
                </div>

                {loading && <div className="wh-status">Loading history…</div>}
                {error && <div className="wh-status wh-error">{error}</div>}
                {!loading && !error && points.length === 0 && (
                    <div className="wh-status">No history stored yet. Readings are saved every 5 minutes once the station is configured.</div>
                )}

                <div className="wh-charts">
                    {visibleCharts.map((def) => (
                        <section key={def.id} className="wh-chart-block">
                            <div className="wh-chart-title">
                                <span>{def.title}</span>
                                <span className="wh-chart-legend">
                                    {def.series.map((s) => (
                                        <span key={s.field} className={fieldAvailable(s.field) ? '' : 'missing'}>
                                            <span className="wh-dot" style={{ background: s.color }} /> {s.label}
                                        </span>
                                    ))}
                                    {def.directionField && (
                                        <span className={fieldAvailable(def.directionField) ? '' : 'missing'}>
                                            <span className="wh-dot" style={{ background: '#8fa3bf' }} /> Direction
                                        </span>
                                    )}
                                </span>
                            </div>
                            <div
                                className="wh-chart"
                                ref={(el) => { containerRefs.current[def.id] = el; }}
                            />
                        </section>
                    ))}
                </div>

                <div className="wh-crosshair">
                    {hover ? (
                        <>
                            <strong>{formatTime(hover.timeMs)}</strong>
                            {hoverRows.map((row) => (
                                <span key={row.label} className="wh-crosshair-row">
                                    <span className="wh-dot" style={{ background: row.color }} />
                                    {row.label}: <strong>{typeof row.value === 'number' ? formatValue(row.value) : row.value}</strong>
                                </span>
                            ))}
                        </>
                    ) : (
                        <span>Hover a chart to see exact values. Drag across a chart to zoom; scroll to zoom in/out. Press Esc or click outside to close.</span>
                    )}
                </div>
            </div>
        </div>,
        document.body
    );
}
