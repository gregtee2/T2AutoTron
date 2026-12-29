// ============================================================================
// RainSuspendNode.js - Suspend a schedule for N days after rain is detected.
// Latches on the rising edge of the rain/hold input and releases when
// suspendUntil passes or the clear input fires. suspendUntil is kept in
// properties so it survives graph save/restore; the backend engine node
// additionally persists it to disk for headless operation.
// ============================================================================

(function() {
    if (!window.Rete || !window.React || !window.RefComponent || !window.sockets) {
        console.error("[RainSuspendNode] Missing core dependencies");
        return;
    }

    const { ClassicPreset } = window.Rete;
    const React = window.React;
    const { useState, useEffect } = React;
    const RefComponent = window.RefComponent;
    const sockets = window.sockets;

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

    const DAY_MS = 24 * 60 * 60 * 1000;

    const tooltips = {
        node: "Rain Suspend: When rain (or a forecast hold) is detected, suspends the schedule for N days. Latches on the rising edge only, so a held-true input does not keep extending the suspension. Outputs 'suspended' while active and 'allow' when it is safe to run.",
        rain: "True when rain is detected (e.g. Weather Logic hourly_rain). Rising edge starts the suspension.",
        hold: "True when a forecast hold is active (e.g. Forecast Logic all). Rising edge starts the suspension when trigger mode allows.",
        clear: "True forces the suspension to release immediately.",
        suspendDays: "How many days to suspend after rain. Ignored when suspendHours is set.",
        suspendHours: "Hours to suspend instead of days. Set to 0 to use suspendDays.",
        triggerMode: "'either' latches on rain or hold, 'rain' only on rain, 'hold' only on forecast hold."
    };

    // Pure evaluation — mirrors the backend engine node.
    const evaluateSuspension = (state, input, props) => {
        const nowMs = input.nowMs;
        let suspendUntil = state.suspendUntil ?? null;
        if (input.clear) suspendUntil = null;
        const rainRising = !!input.rain && !state.lastRain;
        const holdRising = !!input.hold && !state.lastHold;
        const triggerRising = props.triggerMode === 'hold' ? holdRising
            : props.triggerMode === 'rain' ? rainRising
            : (rainRising || holdRising);
        if (triggerRising && !input.clear) {
            const durationMs = props.suspendHours
                ? props.suspendHours * 60 * 60 * 1000
                : Math.max(1, props.suspendDays || 1) * DAY_MS;
            suspendUntil = nowMs + durationMs;
        }
        if (suspendUntil !== null && nowMs >= suspendUntil) suspendUntil = null;
        return { suspended: suspendUntil !== null, suspendUntil };
    };

    // -------------------------------------------------------------------------
    // NODE CLASS
    // -------------------------------------------------------------------------
    class RainSuspendNode extends ClassicPreset.Node {
        constructor(changeCallback) {
            super("Rain Suspend");
            this.width = 300;
            this.changeCallback = changeCallback;

            this.properties = {
                suspendDays: 3,
                suspendHours: 0,
                triggerMode: 'either',
                suspendUntil: null,
                debug: false
            };
            this._lastRain = false;
            this._lastHold = false;

            this.addInput("rain", new ClassicPreset.Input(sockets.boolean || new ClassicPreset.Socket('boolean'), "Rain"));
            this.addInput("hold", new ClassicPreset.Input(sockets.boolean || new ClassicPreset.Socket('boolean'), "Hold"));
            this.addInput("clear", new ClassicPreset.Input(sockets.boolean || new ClassicPreset.Socket('boolean'), "Clear"));
            this.addOutput("suspended", new ClassicPreset.Output(sockets.boolean || new ClassicPreset.Socket('boolean'), "Suspended"));
            this.addOutput("allow", new ClassicPreset.Output(sockets.boolean || new ClassicPreset.Socket('boolean'), "Allow"));
            this.addOutput("suspend_until", new ClassicPreset.Output(sockets.number || new ClassicPreset.Socket('number'), "Suspend Until (ms)"));
        }

        data(inputs) {
            const rain = !!inputs.rain?.[0];
            const hold = !!inputs.hold?.[0];
            const clear = !!inputs.clear?.[0];
            const prevSuspendUntil = this.properties.suspendUntil;
            const result = evaluateSuspension(
                { suspendUntil: prevSuspendUntil, lastRain: this._lastRain, lastHold: this._lastHold },
                { rain, hold, clear, nowMs: Date.now() },
                this.properties
            );
            this.properties.suspendUntil = result.suspendUntil;
            this._lastRain = rain;
            this._lastHold = hold;
            // Notify the React component to redraw when suspension state changes
            // without calling changeCallback() inside data() (which resets the engine).
            if (prevSuspendUntil !== result.suspendUntil && typeof this._onStatusChange === 'function') {
                this._onStatusChange();
            }
            if (this.properties.debug) {
                console.log(`[RainSuspend] suspended=${result.suspended} until=${result.suspendUntil}`);
            }
            return {
                suspended: result.suspended,
                allow: !result.suspended,
                suspend_until: result.suspendUntil
            };
        }

        restore(state) {
            if (state.properties) {
                Object.assign(this.properties, state.properties);
                this._lastRain = false;
                this._lastHold = false;
            }
        }

        serialize() {
            return {
                suspendDays: this.properties.suspendDays,
                suspendHours: this.properties.suspendHours,
                triggerMode: this.properties.triggerMode,
                suspendUntil: this.properties.suspendUntil,
                debug: this.properties.debug
            };
        }

        toJSON() {
            return { id: this.id, label: this.label, properties: this.serialize() };
        }
    }

    // -------------------------------------------------------------------------
    // REACT COMPONENT
    // -------------------------------------------------------------------------
    function RainSuspendNodeComponent({ data, emit }) {
        const [state, setState] = useState({ ...data.properties });
        const [suspended, setSuspended] = useState(!!data.properties.suspendUntil && data.properties.suspendUntil > Date.now());

        useEffect(() => {
            const syncFromNode = () => {
                setState({ ...data.properties });
                setSuspended(!!data.properties.suspendUntil && data.properties.suspendUntil > Date.now());
            };
            const originalCallback = data.changeCallback;
            data.changeCallback = () => {
                syncFromNode();
                if (originalCallback) originalCallback();
            };
            data._onStatusChange = syncFromNode;
            return () => {
                data.changeCallback = originalCallback;
                if (data._onStatusChange === syncFromNode) data._onStatusChange = null;
            };
        }, [data]);

        const updateProperty = (key, value) => {
            data.properties[key] = value;
            setState(prev => ({ ...prev, [key]: value }));
            if (data.changeCallback) data.changeCallback();
        };

        const rowStyle = { display: 'flex', alignItems: 'center', gap: '6px', marginBottom: '6px' };
        const labelStyle = { width: '110px', fontSize: '11px', color: THEME.textMuted };
        const inputStyle = {
            flex: 1, background: THEME.background, color: THEME.text,
            border: `1px solid ${THEME.border}`, borderRadius: '4px',
            padding: '4px 6px', fontSize: '11px'
        };

        const numberRow = (key, label, min, tooltip) => React.createElement('div', { key, style: rowStyle }, [
            React.createElement('span', { key: 'l', style: labelStyle }, label),
            React.createElement('input', {
                key: 'i', type: 'number', min, value: state[key],
                onChange: (e) => updateProperty(key, parseInt(e.target.value, 10) || 0),
                onPointerDown: stopPropagation, style: inputStyle
            }),
            HelpIcon && React.createElement(HelpIcon, { key: 'h', text: tooltip, size: 10 })
        ]);

        const untilText = state.suspendUntil
            ? `Until ${new Date(state.suspendUntil).toLocaleString()}`
            : 'Not suspended';

        // Inputs render socket-first on the left; outputs render label-first
        // with justifyContent flex-end so the socket sits on the right.
        const renderSockets = (entries, side) => React.createElement('div', { key: side, className: 'io-container', style: { padding: '8px 10px' } },
            Object.entries(entries).map(([key, socketObj]) => {
                const socketEl = React.createElement(RefComponent, {
                    key: 'socket',
                    init: (ref) => emit({ type: 'render', data: { type: 'socket', side, key, nodeId: data.id, element: ref, payload: socketObj.socket } }),
                    unmount: (ref) => emit({ type: 'unmount', data: { element: ref } })
                });
                const labelEl = React.createElement('span', { key: 'label', className: 'socket-label' }, socketObj.label || key);
                return React.createElement('div', {
                    key, className: 'socket-row',
                    style: { display: 'flex', alignItems: 'center', justifyContent: side === 'output' ? 'flex-end' : 'flex-start', marginBottom: '4px' }
                }, side === 'output' ? [labelEl, socketEl] : [socketEl, labelEl]);
            })
        );

        return React.createElement('div', { className: 'logic-node rain-suspend-node', style: { padding: '0', minWidth: '280px' } }, [
            NodeHeader && React.createElement(NodeHeader, {
                key: 'header', icon: '🌧️', title: 'Rain Suspend',
                tooltip: tooltips.node, statusDot: true,
                statusColor: suspended ? THEME.warning : THEME.success
            }),
            React.createElement('div', { key: 'body', style: { padding: '10px 12px' } }, [
                numberRow('suspendDays', 'Suspend days', 1, tooltips.suspendDays),
                numberRow('suspendHours', 'Suspend hours', 0, tooltips.suspendHours),
                React.createElement('div', { key: 'mode', style: rowStyle }, [
                    React.createElement('span', { key: 'l', style: labelStyle }, 'Trigger'),
                    React.createElement('select', {
                        key: 's', value: state.triggerMode, style: inputStyle,
                        onChange: (e) => updateProperty('triggerMode', e.target.value),
                        onPointerDown: stopPropagation
                    }, [
                        React.createElement('option', { key: 'either', value: 'either' }, 'Rain or Hold'),
                        React.createElement('option', { key: 'rain', value: 'rain' }, 'Rain only'),
                        React.createElement('option', { key: 'hold', value: 'hold' }, 'Hold only')
                    ]),
                    HelpIcon && React.createElement(HelpIcon, { key: 'h', text: tooltips.triggerMode, size: 10 })
                ]),
                React.createElement('div', {
                    key: 'status',
                    style: { marginTop: '8px', padding: '6px 8px', background: THEME.background, borderRadius: '4px', fontSize: '11px', color: THEME.textMuted }
                }, suspended ? `⏸ ${untilText}` : `✅ ${untilText}`)
            ]),
            renderSockets(data.inputs, 'input'),
            renderSockets(data.outputs, 'output')
        ]);
    }

    window.nodeRegistry.register('RainSuspendNode', {
        label: "Rain Suspend",
        category: "Weather",
        nodeClass: RainSuspendNode,
        factory: (cb) => new RainSuspendNode(cb),
        component: RainSuspendNodeComponent
    });
})();
