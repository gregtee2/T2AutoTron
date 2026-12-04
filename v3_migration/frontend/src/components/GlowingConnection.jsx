import React, { useEffect, useState } from "react";
import { Presets } from "rete-react-plugin";

// Lightweight pub/sub store for live wire signal visuals keyed by `${nodeId}:${outputKey}`
const wireSignals = new Map();
const wireListeners = new Map();

function kelvinToHex(kelvin) {
    const k = Math.max(1800, Math.min(9000, Number(kelvin) || 4000));
    const t = (k - 1800) / (9000 - 1800);
    // Smooth warm amber -> neutral warm white -> cool sky blue
    if (t < 0.45) {
        const p = t / 0.45;
        const r = 255;
        const g = Math.round(145 + p * 95);
        const b = Math.round(65 + p * 145);
        return `rgb(${r}, ${g}, ${b})`;
    }
    const p = (t - 0.45) / 0.55;
    const r = Math.round(255 - p * 65);
    const g = Math.round(240 - p * 10);
    const b = Math.round(210 + p * 45);
    return `rgb(${r}, ${g}, ${b})`;
}

function defaultColorForKey(outputKey = "") {
    const k = String(outputKey).toLowerCase();
    if (k.includes("hsv") || k.includes("color")) return "#a855f7";
    if (k.includes("trigger") || k.includes("enable") || k.includes("active") || k.includes("is_on")) return "#2c5b63";
    if (k.includes("light") || k.includes("device")) return "#f59e0b";
    return "#38bdf8";
}

function computeWireVisual(outputKey, value) {
    if (value === undefined || value === null) {
        return { color: defaultColorForKey(outputKey), active: false, signature: "null" };
    }

    if (typeof value === "boolean") {
        return value
            ? { color: "#00ff88", active: true, signature: "bool:1" }
            : { color: "#2b525a", active: false, signature: "bool:0" };
    }

    if (typeof value === "number") {
        const active = Number.isFinite(value) && value !== 0;
        const bucket = Number.isFinite(value) ? Math.round(value * 10) : "nan";
        return {
            color: active ? "#00d4ff" : "#2c5666",
            active,
            signature: `num:${bucket}`
        };
    }

    if (typeof value === "object") {
        // Color-temp mode
        if (value.mode === "temp" && value.colorTemp) {
            const k = Math.round(Number(value.colorTemp) / 50) * 50;
            return {
                color: kelvinToHex(k),
                active: true,
                signature: `temp:${k}`
            };
        }

        // HSV / HS color object
        let hueDeg = null;
        let satPct = null;
        if (Array.isArray(value.hs_color) && value.hs_color.length >= 2) {
            hueDeg = Number(value.hs_color[0]);
            satPct = Number(value.hs_color[1]);
        } else if (value.hue !== undefined && value.saturation !== undefined) {
            const h = Number(value.hue);
            const s = Number(value.saturation);
            hueDeg = h <= 1 ? h * 360 : h;
            satPct = s <= 1 ? s * 100 : s;
        } else if (value.h !== undefined && value.s !== undefined) {
            const h = Number(value.h);
            const s = Number(value.s);
            hueDeg = h <= 1 && h > 0 ? h * 360 : h;
            satPct = s <= 1 ? s * 100 : s;
        }

        // Device state object with on/state
        if (typeof value.on === "boolean" || typeof value.state === "string") {
            const isOn = value.on === true || String(value.state).toLowerCase() === "on";
            if (!isOn) {
                return { color: "#4b4536", active: false, signature: "dev:off" };
            }
            if (hueDeg !== null && satPct !== null && Number.isFinite(hueDeg) && Number.isFinite(satPct) && satPct > 5) {
                const h = Math.round(((hueDeg % 360) + 360) % 360);
                const s = Math.max(40, Math.min(100, Math.round(satPct)));
                return {
                    color: `hsl(${h}, ${s}%, 58%)`,
                    active: true,
                    signature: `dev:${Math.round(h / 4)}:${Math.round(s / 10)}`
                };
            }
            return { color: "#ffd166", active: true, signature: "dev:on" };
        }

        if (hueDeg !== null && satPct !== null && Number.isFinite(hueDeg) && Number.isFinite(satPct)) {
            const h = Math.round(((hueDeg % 360) + 360) % 360);
            const s = Math.max(0, Math.min(100, Math.round(satPct)));
            // Keep lightness vivid even for low-saturation whites
            const l = s < 15 ? 82 : 58;
            return {
                color: `hsl(${h}, ${s}%, ${l}%)`,
                active: true,
                signature: `hsv:${Math.round(h / 3)}:${Math.round(s / 5)}`
            };
        }

        // Generic non-empty object / array
        return {
            color: defaultColorForKey(outputKey),
            active: true,
            signature: "obj:1"
        };
    }

    if (typeof value === "string") {
        const trimmed = value.trim();
        return {
            color: trimmed ? "#38bdf8" : "#2c5666",
            active: trimmed.length > 0,
            signature: `str:${trimmed.slice(0, 24)}`
        };
    }

    return { color: defaultColorForKey(outputKey), active: false, signature: "other" };
}

export function publishNodeOutputs(nodeId, outputs) {
    if (!nodeId || !outputs || typeof outputs !== "object") return;
    for (const [outputKey, value] of Object.entries(outputs)) {
        const key = `${nodeId}:${outputKey}`;
        const next = computeWireVisual(outputKey, value);
        const prev = wireSignals.get(key);
        if (prev && prev.signature === next.signature && prev.color === next.color && prev.active === next.active) {
            continue;
        }
        wireSignals.set(key, next);
        const listeners = wireListeners.get(key);
        if (listeners) {
            listeners.forEach(fn => fn(next));
        }
    }
}

export function clearWireSignals() {
    wireSignals.clear();
    wireListeners.forEach(listeners => {
        listeners.forEach(fn => fn(null));
    });
}

function subscribeWireSignal(key, callback) {
    if (!key) return () => {};
    let set = wireListeners.get(key);
    if (!set) {
        set = new Set();
        wireListeners.set(key, set);
    }
    set.add(callback);
    return () => {
        set.delete(callback);
        if (set.size === 0) wireListeners.delete(key);
    };
}

export const GlowingConnection = React.memo(function GlowingConnection({ data }) {
    const { path } = Presets.classic.useConnection();
    const isPseudo = !data || !data.source || !data.sourceOutput;
    const signalKey = isPseudo ? null : `${data.source}:${data.sourceOutput}`;

    const [signal, setSignal] = useState(() => (signalKey ? wireSignals.get(signalKey) || null : null));

    useEffect(() => {
        if (!signalKey) {
            setSignal(null);
            return undefined;
        }
        setSignal(wireSignals.get(signalKey) || null);
        return subscribeWireSignal(signalKey, (next) => setSignal(next));
    }, [signalKey]);

    if (!path) return null;

    const strokeColor = isPseudo
        ? "#00f3ff"
        : (signal?.color || defaultColorForKey(data.sourceOutput));
    const isActive = isPseudo || Boolean(signal?.active);

    return (
        <svg
            className={`t2-wire-svg${isActive ? " t2-wire-active" : ""}${isPseudo ? " t2-wire-dragging" : ""}`}
            data-testid="connection"
            style={{ color: strokeColor }}
        >
            {/* Layered translucent strokes = neon glow with zero expensive CSS blur/drop-shadow rasterization */}
            {isActive && (
                <>
                    <path
                        className="t2-wire-halo"
                        d={path}
                        stroke={strokeColor}
                    />
                    <path
                        className="t2-wire-glow"
                        d={path}
                        stroke={strokeColor}
                    />
                </>
            )}
            {/* Main crisp wire */}
            <path
                className="t2-wire-main"
                d={path}
                stroke={strokeColor}
            />
            {/* Animated energy pulse flowing source -> target when active */}
            {isActive && !isPseudo && (
                <path
                    className="t2-wire-flow"
                    d={path}
                    stroke="#ffffff"
                />
            )}
        </svg>
    );
});
