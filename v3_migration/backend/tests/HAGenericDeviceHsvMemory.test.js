/**
 * Regression tests for HAGenericDeviceNode HSV delivery (frontend plugin layer).
 *
 * Bug: when the light was ALREADY ON, a color arriving with a trigger could be
 * silently dropped - no turn-on command carried it, and the node's "already
 * sent" memory (lastHsvInfo) could make the next remote color compare equal
 * and never reach the light. The fix applies the bundled color explicitly
 * when no on/off command was issued, and records it either way.
 */

const fs = require('fs');
const path = require('path');
const deviceLogic = require('../../shared/logic');

function createPluginHarness() {
    const pluginPath = path.join(__dirname, '..', 'plugins', 'HAGenericDeviceNode.js');
    let source = fs.readFileSync(pluginPath, 'utf8');

    // Capture the registered plugin entry (label/category/nodeClass/component)
    let registration = null;

    const store = {};
    const storageStub = {
        getItem: (k) => (k in store ? store[k] : null),
        setItem: (k, v) => { store[k] = String(v); },
        removeItem: (k) => { delete store[k]; }
    };

    const sandbox = {
        window: {
            nodeRegistry: {
                register: (_key, entry) => { registration = entry; }
            },
            sessionStorage: storageStub
        },
        sessionStorage: storageStub,
        console,
        setTimeout,
        clearTimeout,
        setInterval,
        clearInterval
    };

    // Provide just enough of the Rete/React/RefComponent environment for the
    // plugin IIFE to reach registration.
    sandbox.window.Rete = {
        ClassicPreset: {
            Node: class Node {
                constructor(type) {
                    this.type = type;
                    this.controls = {};
                    this.inputs = {};
                    this.outputs = {};
                }
                addInput(key, input) { this.inputs[key] = input; }
                addOutput(key, output) { this.outputs[key] = output; }
                addControl(key, control) { this.controls[key] = control; }
                removeControl(key) { delete this.controls[key]; }
            },
            Input: class Input {
                constructor(socket, label) { this.socket = socket; this.label = label; }
            },
            Output: class Output {
                constructor(socket, label) { this.socket = socket; this.label = label; }
            },
            Socket: class Socket { constructor(name) { this.name = name; } }
        }
    };
    sandbox.window.React = { createElement: () => null };
    sandbox.window.RefComponent = () => null;
    sandbox.window.sockets = {
        boolean: new sandbox.window.Rete.ClassicPreset.Socket('boolean'),
        object: new sandbox.window.Rete.ClassicPreset.Socket('object'),
        any: new sandbox.window.Rete.ClassicPreset.Socket('any')
    };
    sandbox.window.T2Controls = {
        ButtonControl: class {},
        DropdownControl: class {},
        SwitchControl: class {},
        NumberControl: class {},
        StatusIndicatorControl: class {},
        ColorBarControl: class {},
        PowerStatsControl: class {},
        DeviceStateControl: class {},
        HelpIcon: () => null,
        THEME: {},
        stopPropagation: (e) => e.stopPropagation()
    };
    sandbox.window.T2HAUtils = {
        getDeviceApiInfo: () => null,
        compareNames: (a, b) => String(a).localeCompare(String(b)),
        isAuxiliaryEntity: () => false,
        filterDevices: (d) => d,
        normalizeDeviceId: (id) => id,
        stripDevicePrefix: (id) => id,
        isSameDevice: (a, b) => a === b
    };
    sandbox.window.T2SharedLogic = deviceLogic;
    sandbox.window._t2Editor = null;
    sandbox.window.graphLoading = false;

    // eslint-disable-next-line no-new-func
    const fn = new Function('window', 'sessionStorage', 'localStorage', 'console', 'setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', source);
    fn(sandbox.window, sandbox.sessionStorage, storageStub, sandbox.console, sandbox.setTimeout, sandbox.clearTimeout, sandbox.setInterval, sandbox.clearInterval);

    return { sandbox, registration };
}

function createNode(registry, sandbox, overrides = {}) {
    const node = new registry.nodeClass(() => {});
    node.id = 'node_test';
    node.label = 'Test Device';
    node.devices = [{ id: 'ha_light.lamp', type: 'light' }];
    node.perDeviceState = {};
    node.deviceCommandStates = {};
    node.controls = {};
    node._lifecycleTimers = new Set();
    node.properties = Object.assign({
        selectedDeviceIds: ['ha_light.lamp'],
        selectedDeviceNames: ['Lamp'],
        triggerMode: 'Follow',
        haToken: 'token'
    }, overrides.properties || {});

    // Stub heavy/side-effecting methods so data() can run in isolation.
    node.ensureDeviceCommandContract = jest.fn(async () => deviceLogic);
    node.processDueCommands = jest.fn(async () => {});
    node.buildOutputs = jest.fn(() => ({}));
    node.clearFollowIntent = jest.fn(async () => {});
    node._checkHasTriggerWire = jest.fn(() => true);
    node.getDeviceApiInfo = jest.fn(() => ({ endpoint: 'http://ha.local:8123/api/states/light', cleanId: 'lamp' }));
    node.triggerUpdate = jest.fn();
    node.getEffectiveTriggerSource = jest.fn(() => 'Test Device');
    // Real applyHSVInput / setDevicesState run; stub their I/O so commands are
    // observable without hitting the network.
    node.isDeviceActuallyOn = jest.fn(async () => true);
    node.updateStatus = jest.fn();
    node.updateDeviceControls = jest.fn();
    node.getTransitionMs = jest.fn(() => undefined);
    node.buildCommandSource = jest.fn(() => null);
    node.updateCommandStatus = jest.fn();
    // Keep the shared logic complete (mirrors window.T2SharedLogic in the browser).
    node.clearCommandWake = jest.fn();
    node.scheduleCommandWake = jest.fn();
    node.recordDeviceObservedState = function (id, observed) {
        const logic = window.T2SharedLogic || {};
        const current = this.getDeviceCommandState(id, logic);
        const respectsManualOverride =
            (this.properties.triggerMode || 'Follow') === 'Follow' &&
            !this.properties.enforceState &&
            logic.isExternalDeviceOverride(current, observed);
        this.deviceCommandStates[id] = respectsManualOverride
            ? logic.adoptObservedDeviceState(current, observed)
            : logic.recordObservedDeviceState(current, observed);
    };

    // queuedFetch (closure-scoped) ultimately calls window.apiFetch - record there.
    const fetches = [];
    sandbox.window.apiFetch = jest.fn(async (url, options) => {
        fetches.push({ url, options });
        return { ok: true, json: async () => ({ success: true, state: { on: true, state: 'on' } }) };
    });
    node.__fetches = fetches;

    // syncFollowState delegates to the real implementation so the command
    // contract behaves exactly like production.
    node.syncFollowState = jest.fn(async function (turnOn, hsvInfo = null) {
        const desiredState = !!turnOn;
        if (this._desiredFollowState !== desiredState) {
            this.clearCommandWake();
            this._desiredFollowState = desiredState;
        }
        return this.setDevicesState(desiredState, desiredState ? hsvInfo : null);
    });
    // Default: pretend the command contract suppressed the command (light
    // already ON). Tests that need a real turn-on override via `overrides`.
    node.setDevicesState = jest.fn(async () => ({ success: true, attempted: 0 }));

    Object.assign(node, overrides);
    node.id = 'node_test';
    return node;
}

function commandStateFor(desired, observed) {
    let state = deviceLogic.createDeviceCommandState();
    state = deviceLogic.setDesiredDeviceState(state, desired);
    state = deviceLogic.recordObservedDeviceState(state, observed);
    return state;
}

describe('HAGenericDeviceNode HSV delivery', () => {
    let registry, sandbox;

    beforeEach(() => {
        const harness = createPluginHarness();
        registry = harness.registration;
        sandbox = harness.sandbox;
        global.window = sandbox.window;
        sandbox.window.graphLoading = false;
    });

    afterEach(() => {
        delete global.window;
        jest.clearAllTimers();
    });

    test('turn-on while already ON delivers the bundled color (no dropped command)', async () => {
        const node = createNode(registry, sandbox);

        // Light is already ON and in sync (observed === desired), so the command
        // contract issues no on/off command this tick.
        node.deviceCommandStates['ha_light.lamp'] = commandStateFor(true, true);

        node.skipInitialTrigger = false;
        node.lastTriggerValue = false; // timer just fired: rising edge
        node.hadConnection = true;
        node.lastHsvInfo = JSON.stringify({ hue: 0.1, saturation: 0.1, brightness: 10 });

        const color = { hue: 0.7, saturation: 0.9, brightness: 220 };
        await node.data({ trigger: [true], hsv_info: [color] });

        // No turn-on command carried the color (light was already on), so
        // processHSVInput must send the color exactly once.
        const colorPuts = node.__fetches.filter(c => c.options?.body?.includes('hs_color'));
        expect(colorPuts).toHaveLength(1);
        expect(JSON.parse(colorPuts[0].options.body).hs_color)
            .toEqual(deviceLogic.normalizeHSVInput(color).hs_color);
        expect(JSON.parse(node.lastHsvInfo)).toEqual(color);

        // Repeated identical-color ticks must NEVER re-send, even >1s later.
        node.__fetches.length = 0;
        const realNow = Date.now;
        Date.now = () => realNow() + 5000;
        try {
            await node.data({ trigger: [true], hsv_info: [color] });
            await node.data({ trigger: [true], hsv_info: [color] });
        } finally {
            Date.now = realNow;
        }
        expect(node.__fetches.filter(c => c.options?.body?.includes('hs_color'))).toHaveLength(0);
    });

    test('turn-on from OFF delivers the bundled color once (no duplicate apply)', async () => {
        const node = createNode(registry, sandbox, {
            // The command contract issues the real turn-on command here.
            setDevicesState: jest.fn(async () => ({ success: true, attempted: 1, succeeded: 1, failed: 0 }))
        });

        // Light starts OFF and in sync (observed=false, desired=null) so the
        // rising edge issues a real turn-on command.
        node.deviceCommandStates['ha_light.lamp'] = commandStateFor(false, false);
        node.deviceCommandStates['ha_light.lamp'].desiredState = null;

        node.skipInitialTrigger = false;
        node.lastTriggerValue = false; // rising edge, light was OFF
        node.hadConnection = true;
        node.lastHsvInfo = null;

        // Rising edge turns the light on; the color rides with the turn-on command
        // and is remembered in lastHsvInfo (no separate applyHSVInput call).
        const color = { hue: 0.5, saturation: 0.8, brightness: 200 };
        await node.data({ trigger: [true], hsv_info: [color] });
        expect(node.setDevicesState).toHaveBeenCalledWith(true, color);
        expect(node.__fetches.filter(c => c.options?.body?.includes('hs_color'))).toHaveLength(0);
        expect(JSON.parse(node.lastHsvInfo)).toEqual(color);

        // Repeated identical-color ticks send ZERO commands, even >1s later.
        node.__fetches.length = 0;
        const realNow = Date.now;
        Date.now = () => realNow() + 5000;
        try {
            await node.data({ trigger: [true], hsv_info: [color] });
            await node.data({ trigger: [true], hsv_info: [color] });
            await node.data({ trigger: [true], hsv_info: [color] });
        } finally {
            Date.now = realNow;
        }
        expect(node.__fetches.filter(c => c.options?.body?.includes('hs_color'))).toHaveLength(0);
    });

    test('new color with no trigger change is applied exactly once, not double-sent', async () => {
        const node = createNode(registry, sandbox);

        // Light is already ON and in sync - no on/off command will be issued.
        node.deviceCommandStates['ha_light.lamp'] = commandStateFor(true, true);

        node.skipInitialTrigger = false;
        node.lastTriggerValue = true; // already on, no trigger change
        node.hadConnection = true;
        node.lastHsvInfo = JSON.stringify({ hue: 0.1, saturation: 0.1, brightness: 10 });

        // A new color arrives from the remote while the light stays on.
        const newHsv = { hue: 0.7, saturation: 0.9, brightness: 220 };
        await node.data({ trigger: [true], hsv_info: [newHsv] });

        const colorPuts = node.__fetches.filter(c => c.options?.body?.includes('hs_color'));
        expect(colorPuts).toHaveLength(1);
        expect(JSON.parse(colorPuts[0].options.body).hs_color)
            .toEqual(deviceLogic.normalizeHSVInput(newHsv).hs_color);
        expect(JSON.parse(node.lastHsvInfo)).toEqual(newHsv);

        // The SAME color again must be suppressed (zero commands even >1s later).
        node.__fetches.length = 0;
        const realNow = Date.now;
        Date.now = () => realNow() + 5000;
        try {
            await node.data({ trigger: [true], hsv_info: [newHsv] });
        } finally {
            Date.now = realNow;
        }
        expect(node.__fetches.filter(c => c.options?.body?.includes('hs_color'))).toHaveLength(0);
    });

    test('Turn On mode while already ON delivers bundled color once', async () => {
        const node = createNode(registry, sandbox, {
            properties: {
                selectedDeviceIds: ['ha_light.lamp'],
                selectedDeviceNames: ['Lamp'],
                triggerMode: 'Turn On',
                haToken: 'token'
            }
        });

        node.deviceCommandStates['ha_light.lamp'] = commandStateFor(true, true);
        node.skipInitialTrigger = false;
        node.lastTriggerValue = false;
        node.hadConnection = true;
        node.lastHsvInfo = JSON.stringify({ hue: 0.1, saturation: 0.1, brightness: 10 });

        const color = { hue: 0.8, saturation: 0.7, brightness: 180 };
        await node.data({ trigger: [true], hsv_info: [color] });

        const colorPuts = node.__fetches.filter(c => c.options?.body?.includes('hs_color'));
        expect(colorPuts).toHaveLength(1);
        expect(JSON.parse(node.lastHsvInfo)).toEqual(color);
    });
});