// ============================================================================
// ForecastLogicNode.js - Precipitation-probability thresholds from the same
// forecast services the 5-Day Forecast panel uses.
// Daily data: socket 'forecast-update' (request-forecast).
// Hourly data: socket 'hourly-rain-update' (request-hourly-rain).
// ============================================================================

(function() {
    if (!window.Rete || !window.React || !window.RefComponent || !window.sockets || !window.socket) {
        console.error("[ForecastLogicNode] Missing dependencies");
        return;
    }

    const { ClassicPreset } = window.Rete;
    const React = window.React;
    const { useState, useEffect, useRef } = React;
    const RefComponent = window.RefComponent;
    const sockets = window.sockets;
    const socket = window.socket;

    const T2Controls = window.T2Controls || {};
    const THEME = T2Controls.THEME || {
        primary: '#5fb3b3',
        primaryRgba: (a) => `rgba(95, 179, 179, ${a})`,
        border: 'rgba(95, 179, 179, 0.25)',
        success: '#5faa7d',
        warning: '#d4a054',
        error: '#c75f5f',
        background: '#1e2428',
        surface: '#2a3238',
        text: '#c5cdd3',
        textMuted: '#8a959e'
    };

    const CATEGORY = THEME.getCategory ? THEME.getCategory('Weather') : {
        accent: '#64b5f6',
        accentRgba: (a) => `rgba(100, 181, 246, ${a})`,
        headerBg: 'rgba(100, 181, 246, 0.15)',
        border: 'rgba(100, 181, 246, 0.4)'
    };

    const NodeHeader = T2Controls.NodeHeader;
    const HelpIcon = T2Controls.HelpIcon;
    const stopPropagation = (e) => e.stopPropagation();

    const tooltips = {
        node: "Forecast Logic: Precipitation probability from the 5-Day Forecast panel data. Daily output is the max probability over the next N days; hourly output is the max over the next N hours. Outputs turn TRUE when probability meets or exceeds the threshold.",
        dailyEnabled: "Enable the daily (5-day panel) probability check.",
        forecastDays: "How many days ahead to look (max probability in window).",
        precipThreshold: "Probability % at or above which the daily output is TRUE.",
        precipInvert: "Invert the daily output.",
        hourlyEnabled: "Enable the hourly rain probability check.",
        hourlyWindowHours: "How many hours ahead to look (max probability in window).",
        hourlyThreshold: "Probability % at or above which the hourly output is TRUE.",
        hourlyInvert: "Invert the hourly output.",
        hourlyDayOffset: "0 = today (rolling 24h), 1 = tomorrow, 2 = day after.",
        logicType: "Combine enabled checks: AND requires all, OR requires any."
    };

    const isFractionScale = (daily) => {
        if (!Array.isArray(daily) || daily.length === 0) return false;
        if (daily.some(d => d && (d.precipUnit === 'fraction' || (d.precip === undefined && typeof d.pop === 'number')))) {
            return true;
        }
        const nums = daily.map(d => d?.precip).filter(v => typeof v === 'number' && !Number.isNaN(v));
        return nums.length > 0 && nums.every(v => v >= 0 && v <= 1) && nums.some(v => v > 0 && v < 1);
    };

    const asPercent = (value, isFraction = false) => {
        if (typeof value !== 'number' || Number.isNaN(value)) return null;
        if (isFraction || (value > 0 && value < 1)) return Math.round(value * 100);
        return Math.round(value);
    };

    // Pure evaluation shared in spirit with the backend engine node.
    const evaluateDaily = (daily, props) => {
        if (!Array.isArray(daily) || daily.length === 0) return { value: null, condition: false };
        const days = Math.max(1, Math.min(5, props.forecastDays || 1));
        const fractionScale = isFractionScale(daily);
        const values = daily.slice(0, days)
            .map(d => asPercent(d?.precip !== undefined ? d.precip : d?.pop, fractionScale))
            .filter(v => v !== null);
        if (values.length === 0) return { value: null, condition: false };
        const value = Math.max(...values);
        let condition = value >= props.precipThreshold;
        if (props.precipInvert) condition = !condition;
        return { value, condition };
    };

    const evaluateHourly = (hourly, props) => {
        if (!hourly || !Array.isArray(hourly.hours) || hourly.hours.length === 0) {
            return { value: null, condition: false };
        }
        const nowMs = Date.now();
        const dayOffset = Math.max(0, Number(props.hourlyDayOffset ?? hourly.dayOffset) || 0);
        let windowStartMs = nowMs;
        if (dayOffset > 0) {
            const startDate = new Date(nowMs);
            startDate.setHours(0, 0, 0, 0);
            startDate.setDate(startDate.getDate() + dayOffset);
            windowStartMs = startDate.getTime();
        }
        const cutoff = windowStartMs + Math.max(1, Math.min(48, props.hourlyWindowHours || 24)) * 3600 * 1000;
        const values = hourly.hours
            .filter(h => {
                const t = Date.parse(h.time);
                return !Number.isNaN(t) && t >= windowStartMs && t < cutoff;
            })
            .map(h => (typeof h.probability === 'number' ? h.probability : null))
            .filter(v => v !== null);
        if (values.length === 0) return { value: null, condition: false };
        const value = Math.max(...values);
        let condition = value >= props.hourlyThreshold;
        if (props.hourlyInvert) condition = !condition;
        return { value, condition };
    };

    // -------------------------------------------------------------------------
    // NODE CLASS
    // -------------------------------------------------------------------------
    class ForecastLogicNode extends ClassicPreset.Node {
        constructor(changeCallback) {
            super("Forecast Logic");
            this.width = 340;
            this.changeCallback = changeCallback;

            this.properties = {
                dailyEnabled: true,
                forecastDays: 1,
                precipThreshold: 70,
                precipInvert: false,
                hourlyEnabled: true,
                hourlyWindowHours: 24,
                hourlyThreshold: 70,
                hourlyInvert: false,
                hourlyDayOffset: 0,
                logicType: 'OR',
                _lastEval: {},
                _lastDailyPrecip: null,
                _lastHourlyPrecip: null,
                debug: false
            };

            this.addOutput("all", new ClassicPreset.Output(sockets.boolean || new ClassicPreset.Socket('boolean'), "All"));
            this.addOutput("daily_rain", new ClassicPreset.Output(sockets.boolean || new ClassicPreset.Socket('boolean'), "Daily Rain"));
            this.addOutput("hourly_rain", new ClassicPreset.Output(sockets.boolean || new ClassicPreset.Socket('boolean'), "Hourly Rain"));
            this.addOutput("daily_precip", new ClassicPreset.Output(sockets.number || new ClassicPreset.Socket('number'), "Daily Precip %"));
            this.addOutput("hourly_precip", new ClassicPreset.Output(sockets.number || new ClassicPreset.Socket('number'), "Hourly Precip %"));
        }

        data() {
            const p = this.properties;
            const last = p._lastEval || {};
            const daily = !!last.daily;
            const hourly = !!last.hourly;
            const enabled = [];
            if (p.dailyEnabled) enabled.push(daily);
            if (p.hourlyEnabled) enabled.push(hourly);
            const all = p.logicType === 'AND'
                ? (enabled.length > 0 && enabled.every(r => r))
                : enabled.some(r => r);
            return {
                all,
                daily_rain: daily,
                hourly_rain: hourly,
                daily_precip: p._lastDailyPrecip ?? null,
                hourly_precip: p._lastHourlyPrecip ?? null
            };
        }

        restore(state) {
            if (state.properties) {
                Object.assign(this.properties, state.properties);
            }
        }

        serialize() {
            const p = this.properties;
            return {
                dailyEnabled: p.dailyEnabled,
                forecastDays: p.forecastDays,
                precipThreshold: p.precipThreshold,
                precipInvert: p.precipInvert,
                hourlyEnabled: p.hourlyEnabled,
                hourlyWindowHours: p.hourlyWindowHours,
                hourlyThreshold: p.hourlyThreshold,
                hourlyInvert: p.hourlyInvert,
                hourlyDayOffset: p.hourlyDayOffset,
                logicType: p.logicType,
                debug: p.debug
            };
        }

        toJSON() {
            return { id: this.id, label: this.label, properties: this.serialize() };
        }
    }

    // -------------------------------------------------------------------------
    // REACT COMPONENT
    // -------------------------------------------------------------------------
    function ForecastLogicNodeComponent({ data, emit }) {
        const [state, setState] = useState({ ...data.properties });
        const [evalResults, setEvalResults] = useState({});
        const dailyRef = useRef(null);
        const hourlyRef = useRef(null);

        const evaluate = (props, dailyData, hourlyData) => {
            const results = { daily: false, hourly: false };
            if (props.dailyEnabled) {
                const r = evaluateDaily(dailyData, props);
                results.daily = r.condition;
                data.properties._lastDailyPrecip = r.value;
            } else {
                data.properties._lastDailyPrecip = null;
            }
            if (props.hourlyEnabled) {
                const r = evaluateHourly(hourlyData, props);
                results.hourly = r.condition;
                data.properties._lastHourlyPrecip = r.value;
            } else {
                data.properties._lastHourlyPrecip = null;
            }
            const enabled = [];
            if (props.dailyEnabled) enabled.push(!!results.daily);
            if (props.hourlyEnabled) enabled.push(!!results.hourly);
            results.all = props.logicType === 'AND'
                ? (enabled.length > 0 && enabled.every(r => r))
                : enabled.some(r => r);
            setEvalResults(results);
            setState({ ...data.properties });
            data.properties._lastEval = results;
            if (data.changeCallback) data.changeCallback();
        };

        useEffect(() => {
            const onForecast = (forecastData) => {
                if (!Array.isArray(forecastData)) return;
                dailyRef.current = forecastData;
                evaluate(data.properties, dailyRef.current, hourlyRef.current);
            };
            const onHourlyRain = (hourlyData) => {
                if (!hourlyData || hourlyData.error || !Array.isArray(hourlyData.hours)) return;
                // Ignore hourly payloads requested for a different day (e.g. from the 5-Day Forecast panel).
                const expectedOffset = Number(data.properties.hourlyDayOffset) || 0;
                if (hourlyData.dayOffset !== undefined && Number(hourlyData.dayOffset) !== expectedOffset) {
                    return;
                }
                hourlyRef.current = hourlyData;
                evaluate(data.properties, dailyRef.current, hourlyRef.current);
            };
            socket.on('forecast-update', onForecast);
            socket.on('hourly-rain-update', onHourlyRain);
            socket.emit('request-forecast');
            socket.emit('request-hourly-rain', { dayOffset: Number(data.properties.hourlyDayOffset) || 0 });
            return () => {
                socket.off('forecast-update', onForecast);
                socket.off('hourly-rain-update', onHourlyRain);
            };
            // eslint-disable-next-line react-hooks/exhaustive-deps
        }, [data]);

        const updateProperty = (key, value) => {
            data.properties[key] = value;
            setState({ ...data.properties });
            if (key === 'hourlyDayOffset') {
                hourlyRef.current = null;
                socket.emit('request-hourly-rain', { dayOffset: Number(value) || 0 });
            }
            evaluate(data.properties, dailyRef.current, hourlyRef.current);
        };

        const rowStyle = { display: 'flex', alignItems: 'center', gap: '6px', marginBottom: '6px' };
        const labelStyle = { width: '110px', fontSize: '11px', color: THEME.textMuted };
        const inputStyle = {
            flex: 1, background: THEME.background, color: THEME.text,
            border: `1px solid ${THEME.border}`, borderRadius: '4px',
            padding: '4px 6px', fontSize: '11px'
        };
        const checkStyle = { display: 'flex', alignItems: 'center', gap: '6px', fontSize: '11px', color: THEME.textMuted, cursor: 'pointer' };

        const statusColor = evalResults.all ? THEME.warning : THEME.success;

        const numberRow = (key, label, min, max, tooltip) => React.createElement('div', { key, style: rowStyle }, [
            React.createElement('span', { key: 'l', style: labelStyle }, label),
            React.createElement('input', {
                key: 'i', type: 'number', min, max, value: state[key],
                onChange: (e) => updateProperty(key, parseInt(e.target.value, 10) || 0),
                onPointerDown: stopPropagation, style: inputStyle
            }),
            HelpIcon && React.createElement(HelpIcon, { key: 'h', text: tooltip, size: 10 })
        ]);

        const checkRow = (key, label, tooltip) => React.createElement('div', { key, style: rowStyle }, [
            React.createElement('label', { key: 'l', style: checkStyle }, [
                React.createElement('input', {
                    key: 'i', type: 'checkbox', checked: !!state[key],
                    onChange: (e) => updateProperty(key, e.target.checked),
                    onPointerDown: stopPropagation
                }),
                label
            ]),
            HelpIcon && React.createElement(HelpIcon, { key: 'h', text: tooltip, size: 10 })
        ]);

        return React.createElement('div', { className: 'logic-node forecast-logic-node', style: { padding: '0', minWidth: '300px' } }, [
            NodeHeader && React.createElement(NodeHeader, {
                key: 'header', icon: '🌦️', title: 'Forecast Logic',
                tooltip: tooltips.node, statusDot: true, statusColor
            }),
            React.createElement('div', { key: 'body', style: { padding: '10px 12px' } }, [
                checkRow('dailyEnabled', 'Daily (5-day)', tooltips.dailyEnabled),
                numberRow('forecastDays', 'Days ahead', 1, 5, tooltips.forecastDays),
                numberRow('precipThreshold', 'Daily % ≥', 0, 100, tooltips.precipThreshold),
                checkRow('precipInvert', 'Invert daily', tooltips.precipInvert),
                checkRow('hourlyEnabled', 'Hourly rain', tooltips.hourlyEnabled),
                numberRow('hourlyWindowHours', 'Hours ahead', 1, 48, tooltips.hourlyWindowHours),
                numberRow('hourlyThreshold', 'Hourly % ≥', 0, 100, tooltips.hourlyThreshold),
                checkRow('hourlyInvert', 'Invert hourly', tooltips.hourlyInvert),
                numberRow('hourlyDayOffset', 'Day offset', 0, 2, tooltips.hourlyDayOffset),
                React.createElement('div', { key: 'logic', style: rowStyle }, [
                    React.createElement('span', { key: 'l', style: labelStyle }, 'Combine'),
                    React.createElement('select', {
                        key: 's', value: state.logicType, style: inputStyle,
                        onChange: (e) => updateProperty('logicType', e.target.value),
                        onPointerDown: stopPropagation
                    }, [
                        React.createElement('option', { key: 'or', value: 'OR' }, 'OR'),
                        React.createElement('option', { key: 'and', value: 'AND' }, 'AND')
                    ]),
                    HelpIcon && React.createElement(HelpIcon, { key: 'h', text: tooltips.logicType, size: 10 })
                ]),
                React.createElement('div', {
                    key: 'stats',
                    style: { marginTop: '8px', padding: '6px 8px', background: THEME.background, borderRadius: '4px', fontSize: '11px', color: THEME.textMuted }
                }, `Daily: ${state._lastDailyPrecip ?? '—'}% ${evalResults.daily ? '⚠️' : ''} · Hourly: ${state._lastHourlyPrecip ?? '—'}% ${evalResults.hourly ? '⚠️' : ''}`)
            ]),
            React.createElement('div', { key: 'outputs', className: 'io-container', style: { padding: '8px 10px' } },
                Object.entries(data.outputs).map(([key, output]) =>
                    React.createElement('div', {
                        key, className: 'socket-row',
                        style: { display: 'flex', alignItems: 'center', justifyContent: 'flex-end', marginBottom: '4px' }
                    }, [
                        React.createElement('span', { key: 'label', className: 'socket-label' }, output.label || key),
                        React.createElement(RefComponent, {
                            key: 'socket',
                            init: (ref) => emit({ type: 'render', data: { type: 'socket', side: 'output', key, nodeId: data.id, element: ref, payload: output.socket } }),
                            unmount: (ref) => emit({ type: 'unmount', data: { element: ref } })
                        })
                    ])
                )
            )
        ]);
    }

    window.nodeRegistry.register('ForecastLogicNode', {
        label: "Forecast Logic",
        category: "Weather",
        nodeClass: ForecastLogicNode,
        factory: (cb) => new ForecastLogicNode(cb),
        component: ForecastLogicNodeComponent
    });
})();
