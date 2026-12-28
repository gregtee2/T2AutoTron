(function() {
    if (!window.Rete || !window.React || !window.RefComponent || !window.sockets) {
        console.error("[HAGenericDeviceNode] Missing dependencies");
        return;
    }

    // Check for shared controls and HA utilities
    if (!window.T2Controls) {
        console.error("[HAGenericDeviceNode] Missing T2Controls - ensure 00_SharedControlsPlugin.js loads first");
        return;
    }
    if (!window.T2HAUtils) {
        console.error("[HAGenericDeviceNode] Missing T2HAUtils - ensure 00_HABasePlugin.js loads first");
        return;
    }

    const { ClassicPreset } = window.Rete;
    const React = window.React;
    const { useState, useEffect, useRef } = React;
    const RefComponent = window.RefComponent;
    const sockets = window.sockets;
    const socket = window.socket;

    // Import shared controls from T2Controls (DRY)
    const {
        ButtonControl,
        DropdownControl,
        SwitchControl,
        NumberControl,
        StatusIndicatorControl,
        ColorBarControl,
        PowerStatsControl,
        DeviceStateControl,
        HelpIcon,
        THEME,
        stopPropagation
    } = window.T2Controls;

    // Import shared HA utilities from T2HAUtils (DRY)
    const {
        getDeviceApiInfo,
        compareNames,
        isAuxiliaryEntity,
        filterDevices,
        normalizeDeviceId,
        stripDevicePrefix,
        isSameDevice
    } = window.T2HAUtils;

    // -------------------------------------------------------------------------
    // TOOLTIPS
    // -------------------------------------------------------------------------
    const tooltips = {
        node: "Control Home Assistant devices.\n\nConnect trigger to turn devices on/off.\nConnect HSV Info to control light color.\n\nModes:\n• Follow: Output matches trigger state\n• Toggle: Each trigger toggles state\n• On/Off/Pulse: Fixed actions",
        inputs: {
            trigger: "Boolean signal to control devices.\n\nBehavior depends on Trigger Mode:\n• Follow: TRUE = on, FALSE = off\n• Toggle: Any TRUE toggles state\n• On/Off: Trigger activates action",
            hsv_info: "HSV color object from color nodes.\n\nFormat: { hue: 0-1, saturation: 0-1, brightness: 0-254 }\n\nApplies color to all selected lights."
        },
        outputs: {
            all_devices: "Array of all selected device states.\n\nUseful for chaining to other nodes."
        },
        controls: {
            filterType: "Filter device list by type:\n• All: Show everything\n• Lights: light.* entities\n• Switches: switch.* entities\n• Fans, Covers, etc.",
            triggerMode: "How trigger input controls devices:\n• Follow: Match trigger (on/off)\n• Toggle: Each trigger flips state\n• Turn On: Only turn on\n• Turn Off: Only turn off\n• Pulse: Brief on, then off",
            transitionTime: "Fade time for lights in milliseconds.\n1000ms = 1 second smooth transition.",
            enforceState: "Enable to periodically re-sync device state.\n\nEvery 60 seconds, checks if device matches trigger.\nIf device was changed externally (e.g., Hue app),\nit will be corrected to match what T2 expects.\n\nUse for 'always on' lights that shouldn't be\nturned off by other apps or schedules."
        }
    };

    // =========================================================================
    // GLOBAL API REQUEST QUEUE - Prevents ERR_INSUFFICIENT_RESOURCES
    // All API calls from all HAGenericDeviceNode instances go through this queue
    // =========================================================================
    const API_QUEUE = {
        queue: [],
        processing: false,
        activeRequests: 0,
        MAX_CONCURRENT: 2,  // Max simultaneous API requests (browser safe limit)
        DELAY_BETWEEN: 100, // ms between requests
        MAX_QUEUE_SIZE: 500,
        
        // Add a request to the queue and process
        async enqueue(requestFn, priority = 0, key = null) {
            return new Promise((resolve, reject) => {
                if (key) {
                    const existing = this.queue.find(item => item.key === key);
                    if (existing) {
                        existing.resolve({ ok: false, t2CommandSkipped: true, reason: 'coalesced' });
                        Object.assign(existing, { requestFn, resolve, reject, priority });
                        this.queue.sort((a, b) => b.priority - a.priority);
                        return;
                    }
                }
                if (this.queue.length >= this.MAX_QUEUE_SIZE) {
                    reject(new Error('HA request queue is full'));
                    return;
                }
                this.queue.push({ requestFn, resolve, reject, priority, key });
                // Sort by priority (higher first)
                this.queue.sort((a, b) => b.priority - a.priority);
                // Start processing (don't await - let it run in background)
                this._startProcessing();
            });
        },
        
        // Start processing if not already running
        _startProcessing() {
            if (this.processing) return;
            this.processing = true;
            this._processNext();
        },
        
        // Process next item in queue
        async _processNext() {
            while (this.queue.length > 0) {
                // Wait if too many active requests
                while (this.activeRequests >= this.MAX_CONCURRENT) {
                    await new Promise(r => setTimeout(r, 50));
                }
                
                const item = this.queue.shift();
                if (!item) break;
                
                this.activeRequests++;
                
                // Execute the request
                try {
                    const result = await item.requestFn();
                    item.resolve(result);
                } catch (e) {
                    item.reject(e);
                }
                
                this.activeRequests--;
                
                // Small delay between requests
                if (this.queue.length > 0) {
                    await new Promise(r => setTimeout(r, this.DELAY_BETWEEN));
                }
            }
            
            this.processing = false;
        }
    };
    
    // Expose globally for debugging
    window.T2_API_QUEUE = API_QUEUE;
    
    // Queued fetch wrapper - all HA API calls should use this
    async function queuedFetch(url, options = {}, shouldExecute = null, queueOptions = {}) {
        return API_QUEUE.enqueue(async () => {
            if (shouldExecute && !shouldExecute()) {
                return { ok: false, t2CommandSkipped: true };
            }
            const fetchFn = window.apiFetch || fetch;
            let requestOptions = options;
            let fallbackTimer = null;
            if (!options.signal) {
                if (typeof AbortSignal !== 'undefined' && typeof AbortSignal.timeout === 'function') {
                    requestOptions = { ...options, signal: AbortSignal.timeout(10000) };
                } else if (typeof AbortController !== 'undefined') {
                    const controller = new AbortController();
                    fallbackTimer = setTimeout(() => controller.abort(), 10000);
                    requestOptions = { ...options, signal: controller.signal };
                }
            }
            try {
                return await fetchFn(url, requestOptions);
            } finally {
                if (fallbackTimer) clearTimeout(fallbackTimer);
            }
        }, queueOptions.priority || 0, queueOptions.key || null);
    }
    
    // Global debounce for fetchDevices to prevent API flood when multiple nodes load
    let globalFetchDebounceTimer = null;
    let globalFetchPromise = null;
    let pendingDeviceSyncs = [];
    let deviceSyncInProgress = false;
    
    // Shared function to get devices - uses T2HAUtils cache (socket-based)
    // Falls back to HTTP if cache is empty
    async function fetchDevicesDebounced() {
        // Try cache first (populated via socket 'device-list-update')
        const { getCachedDevices, hasDeviceCache, requestDeviceRefresh } = window.T2HAUtils || {};
        
        if (hasDeviceCache && hasDeviceCache()) {
            return getCachedDevices();
        }
        
        // Cache empty - request refresh via socket (much faster than HTTP)
        if (requestDeviceRefresh) {
            requestDeviceRefresh();
            // Wait a bit for socket response, then return whatever cache has
            await new Promise(r => setTimeout(r, 300));
            if (hasDeviceCache && hasDeviceCache()) {
                return getCachedDevices();
            }
        }
        
        // Fallback to HTTP if socket cache still empty
        if (globalFetchPromise) return globalFetchPromise;
        
        // Clear any pending timer
        if (globalFetchDebounceTimer) clearTimeout(globalFetchDebounceTimer);
        
        return new Promise((resolve) => {
            globalFetchDebounceTimer = setTimeout(async () => {
                globalFetchPromise = (async () => {
                    try {
                        const res = await queuedFetch('/api/devices');
                        const data = await res.json();
                        
                        if (!data.success || !data.devices) {
                            return [];
                        }
                        
                        // Flatten the device groups into a single array
                        const allDevices = [];
                        for (const [prefix, devices] of Object.entries(data.devices)) {
                            if (Array.isArray(devices)) {
                                devices.forEach(d => {
                                    // Preserve original type, only extract from ID if missing
                                    let deviceType = d.type;
                                    if (!deviceType && d.id?.includes('.')) {
                                        deviceType = d.id.split('.')[0].replace(/^(ha_|kasa_|hue_)/, '');
                                    }
                                    allDevices.push({
                                        ...d,
                                        type: deviceType || 'unknown',
                                        source: prefix.replace('_', '')
                                    });
                                });
                            }
                        }
                        return allDevices;
                    } catch (e) {
                        console.error('[HAGenericDeviceNode] Failed to fetch devices:', e);
                        return [];
                    } finally {
                        // Clear promise after a delay to allow cache reuse
                        setTimeout(() => { globalFetchPromise = null; }, 5000);
                    }
                })();
                resolve(globalFetchPromise);
            }, 200); // 200ms debounce
        });
    }
    
    // Queue device sync operations to prevent API flood
    function queueDeviceSync(node, turnOn, hsvInput) {
        pendingDeviceSyncs.push({ node, turnOn, hsvInput });
        processDeviceSyncQueue();
    }
    
    async function processDeviceSyncQueue() {
        if (deviceSyncInProgress || pendingDeviceSyncs.length === 0) return;
        deviceSyncInProgress = true;
        
        // Process one at a time with small delay between
        while (pendingDeviceSyncs.length > 0) {
            const { node, turnOn, hsvInput } = pendingDeviceSyncs.shift();
            try {
                if (turnOn !== undefined) {
                    // Pass HSV input when turning on so color is included in command
                    await node.setDevicesState(turnOn, turnOn ? hsvInput : null);
                } else if (hsvInput) {
                    // HSV-only update (no on/off change)
                    await node.applyHSVInput(hsvInput);
                }
            } catch (e) {
                console.error('[HAGenericDeviceNode] Sync failed:', e);
            }
            // Small delay between nodes to prevent API flood
            if (pendingDeviceSyncs.length > 0) {
                await new Promise(r => setTimeout(r, 100));
            }
        }
        
        deviceSyncInProgress = false;
    }

    // -------------------------------------------------------------------------
    // NODE CLASS
    // -------------------------------------------------------------------------

    function coerceBoolean(value) {
        if (value === undefined || value === null) return undefined;
        if (typeof value === 'boolean') return value;
        if (typeof value === 'number') return value !== 0;
        if (typeof value === 'string') {
            const s = value.trim().toLowerCase();
            if (s === '' || s === '0' || s === 'false' || s === 'off' || s === 'no' || s === 'n') return false;
            if (s === '1' || s === 'true' || s === 'on' || s === 'yes' || s === 'y') return true;
        }
        return !!value;
    }
    class HAGenericDeviceNode extends ClassicPreset.Node {
        constructor(changeCallback) {
            super("HA Generic Device");
            this.width = 420;
            this.baseHeight = 280;  // Base height with no devices
            this.deviceRowHeight = 85;  // Height per device row
            this.height = this.baseHeight;  // Will be updated when devices are added
            this.changeCallback = changeCallback;

            this.properties = {
                selectedDeviceIds: [],
                selectedDeviceNames: [],
                status: "Initializing...",
                haConnected: false,
                haWsConnected: false,
                debug: false,
                haToken: sessionStorage.getItem('ha_token') || localStorage.getItem('ha_token') || "",
                transitionTime: 1000,
                filterType: "All",
                triggerMode: "Follow",
                customTitle: "",  // User-editable title for the node
                enforceState: false  // Periodically enforce device state matches trigger
            };

            this.lastTriggerValue = undefined;
            this.hadConnection = false;  // Track if trigger input had a connection
            this.lastHsvInfo = null;
            this.devices = [];
            this.perDeviceState = {};
            this.skipInitialTrigger = true; // Skip first trigger processing after load
            this._desiredFollowState = null;
            this._commandWakeTimer = null;
            this._evaluatingData = false;
            this.deviceCommandStates = {};
            this._confirmationTimers = {};
            this._initialTriggerRetries = 0;
            this._initialTriggerRetryTimer = null;
            this._restoreTimers = [];
            this._restoreGraphLoadHandler = null;
            this._lifecycleTimers = new Set();
            this._destroyed = false;
            this._pendingHsvInfo = null;
            this._hsvRetryTimer = null;
            this._hsvRetryDueAt = null;
            this._hsvRetryAttempt = 0;

            try {
                this.addInput("trigger", new ClassicPreset.Input(sockets.boolean || new ClassicPreset.Socket('boolean'), "Trigger"));
                this.addInput("hsv_info", new ClassicPreset.Input(sockets.object || new ClassicPreset.Socket('object'), "HSV Info"));
                this.addOutput("all_devices", new ClassicPreset.Output(sockets.lightInfo || new ClassicPreset.Socket('lightInfo'), "All Devices"));
            } catch (e) {
                console.error("[HAGenericDeviceNode] Error adding sockets:", e);
            }

            this.setupControls();
            this.initializeSocketIO();
            // Note: Auto-refresh removed - devices fetched once on graph load
            // User can reload graph if new devices are added to HA
        }

        // compareNames is now imported from T2HAUtils (DRY)
        static compareNames(a = "", b = "") {
            return compareNames(a, b);
        }

        // getDeviceApiInfo is now imported from T2HAUtils (DRY)
        getDeviceApiInfo(id) {
            return getDeviceApiInfo(id);
        }

        getTransitionMs() {
            const transition = Number(this.properties.transitionTime);
            return Number.isFinite(transition) && transition >= 0 ? transition : undefined;
        }

        buildCommandSource(nodeTitle) {
            if (!this.id) return undefined;
            return {
                nodeId: String(this.id).slice(0, 128),
                nodeType: 'HAGenericDeviceNode',
                reason: String(nodeTitle || this.label || 'HA Generic Device').slice(0, 200)
            };
        }

        async ensureDeviceCommandContract() {
            const shared = window.T2SharedLogic || {};
            if (shared._ready) await shared._ready;
            const required = [
                'createDeviceCommandState',
                'setDesiredDeviceState',
                'recordObservedDeviceState',
                'isExternalDeviceOverride',
                'adoptObservedDeviceState',
                'beginDeviceCommand',
                'recordDeviceCommandResult',
                'isRetryableHttpStatus',
                'normalizeObservedPowerState',
                'shouldIssueDeviceCommand'
            ];
            if (required.some(name => typeof shared[name] !== 'function')) {
                throw new Error('Shared device command contract is unavailable');
            }
            return shared;
        }

        getDeviceCommandState(id, logic = window.T2SharedLogic || {}) {
            if (!this.deviceCommandStates[id]) {
                this.deviceCommandStates[id] = logic.createDeviceCommandState();
            }
            return this.deviceCommandStates[id];
        }

        setDeviceDesiredState(id, desiredState, logic = window.T2SharedLogic || {}) {
            const current = this.getDeviceCommandState(id, logic);
            if (current.desiredState !== desiredState && this._confirmationTimers[id]) {
                clearTimeout(this._confirmationTimers[id]);
                delete this._confirmationTimers[id];
            }
            this.deviceCommandStates[id] = logic.setDesiredDeviceState(current, desiredState);
            this.updateCommandStatus();
            return this.deviceCommandStates[id];
        }

        recordDeviceObservedState(id, observedState, logic = window.T2SharedLogic || {}) {
            if (typeof logic.recordObservedDeviceState !== 'function') return;
            const current = this.getDeviceCommandState(id, logic);
            const respectsManualOverride =
                (this.properties.triggerMode || 'Follow') === 'Follow' &&
                !this.properties.enforceState &&
                logic.isExternalDeviceOverride(current, observedState);
            this.deviceCommandStates[id] = respectsManualOverride
                ? logic.adoptObservedDeviceState(current, observedState)
                : logic.recordObservedDeviceState(current, observedState);
            if (respectsManualOverride && this._confirmationTimers[id]) {
                clearTimeout(this._confirmationTimers[id]);
                delete this._confirmationTimers[id];
            }
            if (
                this.deviceCommandStates[id].phase === 'confirmed' &&
                (this.properties.triggerMode || 'Follow') !== 'Follow'
            ) {
                this.deviceCommandStates[id] = logic.setDesiredDeviceState(
                    this.deviceCommandStates[id],
                    undefined
                );
            }
            this.scheduleCommandWake(logic);
            this.updateCommandStatus();
        }

        recordDeviceDelivery(id, result, logic = window.T2SharedLogic || {}) {
            const current = this.getDeviceCommandState(id, logic);
            this.deviceCommandStates[id] = logic.recordDeviceCommandResult(current, result);
            this.scheduleCommandWake(logic);
            this.updateCommandStatus();
            return this.deviceCommandStates[id];
        }

        beginDeviceDelivery(id, logic = window.T2SharedLogic || {}) {
            const started = logic.beginDeviceCommand(this.getDeviceCommandState(id, logic));
            this.deviceCommandStates[id] = started.state;
            this.updateCommandStatus();
            return started.command;
        }

        updateCommandStatus() {
            const states = this.properties.selectedDeviceIds
                .filter(Boolean)
                .map(id => this.deviceCommandStates[id])
                .filter(Boolean);
            if (states.length === 0) return;

            const retrying = states.filter(state => state.phase === 'retrying');
            const failed = states.filter(state => state.phase === 'failed');
            const pending = states.filter(state => state.phase === 'pending');
            const confirmed = states.filter(state => state.phase === 'confirmed');
            const delegated = states.filter(state => state.phase === 'delegated');

            if (failed.length > 0) this.properties.status = `${failed.length} device command${failed.length === 1 ? '' : 's'} failed`;
            else if (retrying.length > 0) this.properties.status = `Retrying ${retrying.length} device command${retrying.length === 1 ? '' : 's'}...`;
            else if (pending.length > 0) this.properties.status = `Waiting for HA confirmation (${pending.length})...`;
            else if (confirmed.length === states.length) this.properties.status = `Confirmed ${states[0].desiredState ? 'On' : 'Off'}`;
            else if (delegated.length === states.length) this.properties.status = 'Frontend control delegated';
            else this.properties.status = 'Waiting for trigger';
            this.triggerUpdate();
        }

        async clearFollowIntent() {
            const logic = await this.ensureDeviceCommandContract();
            this.clearCommandWake();
            this._desiredFollowState = null;
            this.properties.selectedDeviceIds.filter(Boolean).forEach(id => {
                this.setDeviceDesiredState(id, undefined, logic);
            });
        }

        clearCommandWake() {
            if (this._commandWakeTimer) clearTimeout(this._commandWakeTimer);
            this._commandWakeTimer = null;
        }

        setLifecycleTimeout(callback, delay) {
            const timer = setTimeout(() => {
                this._lifecycleTimers.delete(timer);
                if (!this._destroyed) callback();
            }, delay);
            this._lifecycleTimers.add(timer);
            return timer;
        }

        clearHsvRetry() {
            if (this._hsvRetryTimer) {
                clearTimeout(this._hsvRetryTimer);
                this._lifecycleTimers.delete(this._hsvRetryTimer);
            }
            this._hsvRetryTimer = null;
            this._hsvRetryDueAt = null;
            this._pendingHsvInfo = null;
            this._hsvRetryAttempt = 0;
        }

        scheduleHsvRetry(info) {
            if (this._hsvRetryTimer) {
                clearTimeout(this._hsvRetryTimer);
                this._lifecycleTimers.delete(this._hsvRetryTimer);
            }
            this._pendingHsvInfo = { ...info };
            this._hsvRetryAttempt++;
            const delay = Math.min(2000 * (2 ** (this._hsvRetryAttempt - 1)), 60000);
            this._hsvRetryDueAt = Date.now() + delay;
            this._hsvRetryTimer = this.setLifecycleTimeout(() => {
                this._hsvRetryTimer = null;
                this._hsvRetryDueAt = null;
                this.triggerUpdate();
            }, delay);
        }

        async processHSVInput(info) {
            if (!info || typeof info !== 'object') {
                this.clearHsvRetry();
                return false;
            }

            const serialized = JSON.stringify(info);
            if (serialized === this.lastHsvInfo) {
                if (this._pendingHsvInfo) this.clearHsvRetry();
                return false;
            }

            this._pendingHsvInfo = { ...info };
            if (this._hsvRetryDueAt && Date.now() < this._hsvRetryDueAt) return false;

            const result = await this.applyHSVInput(info);
            if (result.success || !result.retryable) {
                this.lastHsvInfo = serialized;
                this.clearHsvRetry();
            } else {
                this.scheduleHsvRetry(info);
            }
            return true;
        }

        scheduleCommandWake(logic = window.T2SharedLogic || {}) {
            this.clearCommandWake();
            const dueTimes = Object.values(this.deviceCommandStates).flatMap(state => {
                if (state.phase === 'retrying' && state.nextRetryAt !== null) return [state.nextRetryAt];
                if (
                    state.phase === 'pending' &&
                    !state.activeCommand &&
                    state.confirmationDueAt === null &&
                    state.desiredState !== null
                ) return [Date.now()];
                return [];
            });
            if (dueTimes.length === 0) return;

            const delay = Math.max(0, Math.min(...dueTimes) - Date.now());
            this._commandWakeTimer = setTimeout(() => {
                this._commandWakeTimer = null;
                this.triggerUpdate();
            }, delay);
        }

        async processDueCommands(hsvInfo = null) {
            const logic = await this.ensureDeviceCommandContract();
            const groups = new Map();
            this.properties.selectedDeviceIds.filter(Boolean).forEach(id => {
                const state = this.getDeviceCommandState(id, logic);
                if (!logic.shouldIssueDeviceCommand(state)) return;
                const key = state.desiredState ? 'on' : 'off';
                if (!groups.has(key)) groups.set(key, []);
                groups.get(key).push(id);
            });

            for (const [key, ids] of groups) {
                const turnOn = key === 'on';
                await this.setDevicesState(turnOn, turnOn ? hsvInfo : null, ids);
            }
        }

        scheduleDeviceConfirmation(id, desiredState, confirmAfterMs = null) {
            if (this._confirmationTimers[id]) clearTimeout(this._confirmationTimers[id]);
            const delayMs = confirmAfterMs ?? Math.max(2500, (this.getTransitionMs() ?? 1000) + 1500);
            this._confirmationTimers[id] = setTimeout(() => {
                delete this._confirmationTimers[id];
                this.verifyDeviceConfirmation(id, desiredState);
            }, delayMs);
        }

        async verifyDeviceConfirmation(id, desiredState) {
            if (this.deviceCommandStates[id]?.desiredState !== desiredState) return;

            try {
                const logic = await this.ensureDeviceCommandContract();
                const confirmedState = await this.fetchDeviceState(id, { fresh: true });
                if (this.deviceCommandStates[id]?.desiredState !== desiredState) return;

                const confirmedOn = logic.normalizeObservedPowerState(confirmedState);
                if (confirmedOn !== null) this.recordDeviceObservedState(id, confirmedOn, logic);
                if (
                    this.deviceCommandStates[id]?.desiredState === desiredState &&
                    (confirmedOn === null || confirmedOn !== desiredState)
                ) {
                    this.recordDeviceDelivery(id, {
                        success: false,
                        retryable: true,
                        reason: confirmedOn === null ? 'confirmation_unavailable' : 'confirmation_mismatch'
                    }, logic);
                }
            } catch (error) {
                const logic = await this.ensureDeviceCommandContract();
                this.recordDeviceDelivery(id, {
                    success: false,
                    retryable: true,
                    reason: error.message || 'confirmation_failed'
                }, logic);
            }
        }

        buildOutputs() {
            const outputs = {};
            const selectedStates = [];
            this.properties.selectedDeviceIds.forEach((id, i) => {
                if (id) {
                    const state = this.perDeviceState[id] || { on: null, state: 'unknown', available: false };
                    outputs[`device_out_${i}`] = state;
                    selectedStates.push(state);
                } else {
                    outputs[`device_out_${i}`] = null;
                }
            });
            outputs.all_devices = selectedStates.length > 0 ? selectedStates : null;
            return outputs;
        }
        
        // Trace back through connections to find the original trigger source
        // Returns { nodeName, originName } where nodeName is this node and originName is the source trigger
        getEffectiveTriggerSource() {
            const nodeName = this.properties.customTitle?.trim() || this.label || 'HA Device';
            
            // Try to trace back to find the original trigger source
            const originName = this.traceTriggerOrigin();
            
            if (originName && originName !== nodeName) {
                return `${nodeName} ← ${originName}`;
            }
            return nodeName;
        }
        
        // Walk back through the graph to find what triggered this node
        traceTriggerOrigin() {
            const editor = window._t2Editor;
            if (!editor) return null;
            
            const visited = new Set();
            const queue = [this.id];
            
            // Node types that are considered "trigger sources"
            const triggerSourceTypes = [
                'SchedulerNode', 'TimeRangeNode', 'SunriseSunsetNode', 
                'ToggleNode', 'PushbuttonNode', 'Toggle',
                'CurrentTimeNode', 'DayOfWeekNode',
                'ReceiverNode' // Receiver indicates wireless input - get buffer name
            ];
            
            while (queue.length > 0) {
                const nodeId = queue.shift();
                if (visited.has(nodeId)) continue;
                visited.add(nodeId);
                
                // Get all connections where this node is the target
                const connections = editor.getConnections().filter(c => c.target === nodeId);
                
                for (const conn of connections) {
                    const sourceNode = editor.getNode(conn.source);
                    if (!sourceNode) continue;
                    
                    // Check if this is a trigger source node
                    const nodeType = sourceNode.constructor?.name || sourceNode.label;
                    
                    if (triggerSourceTypes.some(t => nodeType?.includes(t) || sourceNode.label?.includes(t))) {
                        // For ReceiverNode, get the buffer name as the source
                        if (nodeType?.includes('Receiver') || sourceNode.label?.includes('Receiver')) {
                            const bufferName = sourceNode.properties?.selectedBuffer?.replace(/^\[.+\]\s*/, '') || 'Buffer';
                            return bufferName;
                        }
                        // For other trigger sources, use their custom name or label
                        return sourceNode.properties?.customName?.trim() || 
                               sourceNode.properties?.name?.trim() ||
                               sourceNode.label || 
                               nodeType;
                    }
                    
                    // Otherwise, keep walking back
                    queue.push(conn.source);
                }
            }
            
            return null;
        }
        normalizeSelectedDeviceNames() {
            const uniqueDevices = this.getAllDevicesWithUniqueNames();
            const displayNameMap = new Map(uniqueDevices.map(item => [item.device.id, item.displayName]));

            this.properties.selectedDeviceIds.forEach((id, idx) => {
                if (!id) return;
                const displayName = displayNameMap.get(id);
                if (displayName) this.properties.selectedDeviceNames[idx] = displayName;
            });
        }

        // Auto-refresh removed for performance - was polling every 30s per node
        // Devices are fetched once on graph load; reload graph to see new HA devices

        restore(state) {
            if (this._restoreGraphLoadHandler) {
                window.removeEventListener('graphLoadComplete', this._restoreGraphLoadHandler);
                this._restoreGraphLoadHandler = null;
            }
            this._restoreTimers.forEach(timer => clearTimeout(timer));
            this._restoreTimers = [];

            if (state.properties) Object.assign(this.properties, state.properties);
            
            // Force debug OFF on restore (old saves may have debug: true)
            this.properties.debug = false;
            
            // Skip trigger processing on first data() call after restore
            this.skipInitialTrigger = true;
            
            if (this.controls.filter) this.controls.filter.value = this.properties.filterType;
            if (this.controls.trigger_mode) this.controls.trigger_mode.value = this.properties.triggerMode || "Follow";
            if (this.controls.transition) this.controls.transition.value = this.properties.transitionTime;
            if (this.controls.debug) this.controls.debug.value = false;
            if (this.controls.enforce_state) this.controls.enforce_state.value = this.properties.enforceState || false;
            
            // Start enforce interval if it was enabled in saved state
            if (this.properties.enforceState) {
                this.startEnforceInterval();
            }

            this.properties.selectedDeviceIds.forEach((id, index) => {
                const base = `device_${index}_`;
                const name = this.properties.selectedDeviceNames[index] || "Device " + (index + 1);
                const entityType = id ? id.split('.')[0] : "light";

                this.addControl(`${base}select`, new DropdownControl(`Device ${index + 1}`, ["Select Device", ...this.getDeviceOptions()], name, (v) => this.onDeviceSelected(v, index)));
                this.addControl(`${base}indicator`, new StatusIndicatorControl({ state: "off" }));
                this.addControl(`${base}colorbar`, new ColorBarControl({ brightness: 0, hs_color: [0, 0], entityType: entityType }));
                this.addControl(`${base}power`, new PowerStatsControl({ power: null, energy: null }));
                this.addControl(`${base}state`, new DeviceStateControl(id, (devId) => this.perDeviceState[devId]));
                this.addOutput(`device_out_${index}`, new ClassicPreset.Output(sockets.lightInfo || new ClassicPreset.Socket('lightInfo'), `Device ${index + 1}`));
            });
            
            // Update height based on restored devices
            this.updateNodeHeight();
            
            // Defer device state fetches until after graph loading is complete
            // NOTE: Device LIST fetching is handled by _onGraphLoadComplete in initializeSocketIO()
            // This block only handles per-device STATE fetches for the selected devices
            if (typeof window !== 'undefined' && window.graphLoading) {
                const onGraphLoadComplete = () => {
                    window.removeEventListener('graphLoadComplete', onGraphLoadComplete);
                    this._restoreGraphLoadHandler = null;
                    // Stagger individual device state fetches to prevent API flood
                    // Device list is already fetched by _onGraphLoadComplete
                    this.properties.selectedDeviceIds.forEach((id, index) => {
                        if (id) {
                            const timer = setTimeout(() => this.fetchDeviceState(id), 500 + index * 100);
                            this._restoreTimers.push(timer);
                        }
                    });
                };
                this._restoreGraphLoadHandler = onGraphLoadComplete;
                window.addEventListener('graphLoadComplete', onGraphLoadComplete);
                
                // Fallback: if event never fires (e.g., error during load), check after 10s
                const fallbackTimer = setTimeout(() => {
                    if (!window.graphLoading) {
                        window.removeEventListener('graphLoadComplete', onGraphLoadComplete);
                        this._restoreGraphLoadHandler = null;
                        // Also ensure devices are loaded if they weren't
                        if (!this.devices || this.devices.length === 0) {
                            this.fetchDevices(true);
                        }
                    }
                }, 10000);
                this._restoreTimers.push(fallbackTimer);
            } else {
                // Not during graph load - fetch immediately
                this.fetchDevices();
                this.properties.selectedDeviceIds.forEach(id => {
                    if (id) this.fetchDeviceState(id);
                });
            }
        }

        async data(inputs) {
            // Skip all processing during graph loading to prevent API flood
            if (typeof window !== 'undefined' && window.graphLoading) {
                return {};  // Return empty outputs during load
            }

            this._evaluatingData = true;
            try {
            
            const hsvInput = inputs.hsv_info?.[0];
            const triggerRaw = inputs.trigger?.[0];
            // Ensure trigger is always a boolean for consistent edge detection
            // (important: some sources may provide "false" as a string)
            const trigger = coerceBoolean(triggerRaw);
            // Track if we have an actual connection (triggerRaw is not undefined)
            const hasConnection = trigger !== undefined;
            let needsUpdate = false;

            await this.ensureDeviceCommandContract();

            if (!hasConnection && !this.skipInitialTrigger) {
                if (
                    this._desiredFollowState !== null ||
                    Object.values(this.deviceCommandStates).some(state => state.desiredState !== null)
                ) {
                    await this.clearFollowIntent();
                }
                this.hadConnection = false;
                await this.processHSVInput(hsvInput);
                return this.buildOutputs();
            }



            // On first call after load, sync devices to match trigger input (for Follow mode)
            // This is a HARD RESET - no edge detection, just match the input state
            if (this.skipInitialTrigger) {
                this.skipInitialTrigger = false;

                const mode = this.properties.triggerMode || "Follow";
                const nodeTitle = this.properties.customTitle || this.label || 'HAGenericDevice';
                
                // DEBUG: Log what we see during initial sync
                console.log(`[HAGenericDeviceNode] SYNC CHECK: ${nodeTitle} → triggerRaw=${triggerRaw}, trigger=${trigger}, hasConnection=${hasConnection}, mode=${mode}`);
                
                // For Follow mode with a connection: SYNC DEVICES TO MATCH TRIGGER NOW
                if (mode === "Follow" && hasConnection) {
                    this._initialTriggerRetries = 0;
                    console.log(`[HAGenericDeviceNode] SYNC on load: ${nodeTitle} → trigger=${trigger}`);
                    await this.syncFollowState(trigger, trigger ? hsvInput : null);
                    this.lastTriggerValue = trigger;
                    this.hadConnection = hasConnection;
                }
                // For Follow mode WITHOUT connection but we might have a trigger wire:
                // Check if we have a trigger wire but the upstream hasn't processed yet
                // In this case, schedule a retry to sync later
                else if (mode === "Follow" && !hasConnection) {
                    // Check if any wires are connected to our trigger input
                    const hasTriggerWire = this._checkHasTriggerWire();
                    if (hasTriggerWire && this._initialTriggerRetries < 10) {
                        this._initialTriggerRetries++;
                        console.log(`[HAGenericDeviceNode] SYNC DELAYED: ${nodeTitle} has trigger wire but upstream not ready, retrying in 500ms`);
                        // Retry after upstream nodes have processed
                        this._initialTriggerRetryTimer = setTimeout(() => {
                            this._initialTriggerRetryTimer = null;
                            this.skipInitialTrigger = true;
                            this.triggerUpdate();
                        }, 500);
                    } else {
                        console.log(`[HAGenericDeviceNode] ${hasTriggerWire ? 'TRIGGER VALUE UNAVAILABLE' : 'NO TRIGGER WIRE'}: ${nodeTitle} - not syncing`);
                        await this.clearFollowIntent();
                        this.lastTriggerValue = trigger;
                        this.hadConnection = hasConnection;
                    }
                }
                // For non-Follow modes, record state without syncing
                else {
                    this.lastTriggerValue = trigger;
                    this.hadConnection = hasConnection;
                }
                
                // Record HSV state for change detection
                if (hsvInput && typeof hsvInput === 'object') {
                    if (hasConnection) {
                        this.lastHsvInfo = JSON.stringify(hsvInput);
                    } else {
                        needsUpdate = await this.processHSVInput(hsvInput) || needsUpdate;
                    }
                }
            } else {
                const risingEdge = trigger && !this.lastTriggerValue;
                const fallingEdge = !trigger && this.lastTriggerValue;
                // Detect when a new connection is made (had no connection, now has one)
                const newConnection = hasConnection && !this.hadConnection;
                const mode = this.properties.triggerMode || "Follow";
                let sentHsvWithTurnOn = false;

                // DEBUG: Log sync decisions on newConnection
                if (newConnection && mode === "Follow") {
                    const nodeTitle = this.properties.customTitle || this.label;
                    const firstDevice = this.properties.selectedDeviceNames?.[0] || 'unknown';
                    console.log(`[SYNC] ${nodeTitle} (${firstDevice}): trigger=${trigger}, lastTrigger=${this.lastTriggerValue}, action=${trigger ? 'ON' : 'OFF'}`);
                }

                if (mode === "Toggle" && risingEdge) { await this.onTrigger(); needsUpdate = true; }
                else if (mode === "Follow" && (risingEdge || fallingEdge || newConnection)) {
                    // Pass HSV input when turning on so color is included in the command
                    const result = await this.syncFollowState(trigger, trigger ? hsvInput : null);
                    if (trigger && hsvInput && typeof hsvInput === 'object' && result && result.attempted > 0 && result.success) {
                        this.lastHsvInfo = JSON.stringify(hsvInput);
                        this.clearHsvRetry();
                        sentHsvWithTurnOn = true;
                    }
                    needsUpdate = true; 
                }
                else if (mode === "Turn On" && risingEdge) {
                    const result = await this.setDevicesState(true, hsvInput);
                    if (hsvInput && typeof hsvInput === 'object' && result && result.attempted > 0 && result.success) {
                        this.lastHsvInfo = JSON.stringify(hsvInput);
                        this.clearHsvRetry();
                        sentHsvWithTurnOn = true;
                    }
                    needsUpdate = true;
                }
                else if (mode === "Turn Off" && risingEdge) { await this.setDevicesState(false); needsUpdate = true; }

                if (!sentHsvWithTurnOn) {
                    needsUpdate = await this.processHSVInput(hsvInput) || needsUpdate;
                }

                this.lastTriggerValue = trigger;
                this.hadConnection = hasConnection;
            }

            await this.processDueCommands(hsvInput);

            const outputs = this.buildOutputs();
            if (needsUpdate) this.triggerUpdate();
            return outputs;
            } finally {
                this._evaluatingData = false;
            }
        }

        triggerUpdate() {
            if (this._evaluatingData) {
                if (typeof window !== 'undefined' && window._t2Area && this.id) {
                    try { window._t2Area.update("node", this.id); } catch (e) { /* ignore */ }
                }
                return;
            }
            if (this.changeCallback) this.changeCallback();
        }

        async syncFollowState(turnOn, hsvInfo = null) {
            const desiredState = !!turnOn;
            if (this._desiredFollowState !== desiredState) {
                this.clearCommandWake();
                this._desiredFollowState = desiredState;
            }

            return this.setDevicesState(desiredState, desiredState ? hsvInfo : null);
        }

        // Check if we have any wire connected to our trigger input
        // This helps distinguish "no connection" from "connection exists but upstream not processed yet"
        _checkHasTriggerWire() {
            // Try to access the Rete editor to check connections
            if (typeof window === 'undefined') return false;
            
            const editor = window._t2Editor || window.reteEditorInstance;
            if (!editor) return false;
            
            try {
                const connections = editor.getConnections();
                // Look for any connection where target is this node and targetInput is 'trigger'
                const triggerWire = connections.find(c => 
                    c.target === this.id && c.targetInput === 'trigger'
                );
                return !!triggerWire;
            } catch (e) {
                return false;
            }
        }

        setupControls() {
            // Filter options: All, Light, Switch (includes HA switches and Kasa plugs/wall switches), Valve (e.g. RainBird zones)
            this.addControl("filter", new DropdownControl("Filter Devices", ["All", "Light", "Switch", "Plug", "Valve"], "All", (v) => { this.properties.filterType = v; this.updateDeviceSelectorOptions(); this.triggerUpdate(); }));
            this.addControl("trigger_mode", new DropdownControl("Input Mode", ["Toggle", "Follow", "Turn On", "Turn Off"], "Follow", (v) => { this.properties.triggerMode = v; }));
            this.addControl("add_device", new ButtonControl("➕ Add Device", () => this.onAddDevice()));
            this.addControl("remove_device", new ButtonControl("➖ Remove Device", () => this.onRemoveDevice()));
            this.addControl("refresh", new ButtonControl("🔄 Refresh", () => this.refreshDevicesAndStates()));
            this.addControl("trigger_btn", new ButtonControl("🔄 Manual Trigger", () => this.onTrigger()));
            this.addControl("transition", new NumberControl("Transition (ms)", 1000, (v) => this.properties.transitionTime = v, { min: 0, max: 10000 }));
            this.addControl("debug", new SwitchControl("Debug Logs", false, (v) => this.properties.debug = v));
            this.addControl("enforce_state", new SwitchControl("Enforce State", false, (v) => {
                this.properties.enforceState = v;
                if (v) {
                    this.startEnforceInterval();
                    // Immediately check and sync
                    this.checkAndEnforceState();
                } else {
                    this.stopEnforceInterval();
                }
            }));
        }

        // Start periodic enforcement of device state (every 60 seconds)
        startEnforceInterval() {
            this.stopEnforceInterval(); // Clear any existing
            this._enforceIntervalId = setInterval(() => {
                this.checkAndEnforceState();
            }, 60000); // Check every 60 seconds
            if (this.properties.debug) {
                console.log('[HAGenericDeviceNode] Enforce State interval started');
            }
        }

        // Stop the enforcement interval
        stopEnforceInterval() {
            if (this._enforceIntervalId) {
                clearInterval(this._enforceIntervalId);
                this._enforceIntervalId = null;
                if (this.properties.debug) {
                    console.log('[HAGenericDeviceNode] Enforce State interval stopped');
                }
            }
        }

        // Check if device state matches what trigger says it should be, and fix if not
        async checkAndEnforceState() {
            if (!this.properties.enforceState) return;
            if (window.graphLoading || this.skipInitialTrigger || !this.hadConnection) return;
            
            const expectedOn = !!this.lastTriggerValue;
            const mode = this.properties.triggerMode || "Follow";
            
            // Only enforce in Follow mode - other modes are edge-triggered
            if (mode !== "Follow") return;
            
            const sharedLogic = window.T2SharedLogic || {};
            let mismatchFound = false;
            
            for (const id of this.properties.selectedDeviceIds) {
                if (!id) continue;
                const freshState = typeof this.fetchDeviceState === 'function'
                    ? await this.fetchDeviceState(id, { fresh: true })
                    : null;
                const state = freshState || this.perDeviceState[id];
                const actualOn = sharedLogic.normalizeObservedPowerState(state);
                if (actualOn === null) continue;
                
                if (expectedOn !== actualOn) {
                    mismatchFound = true;
                    const cmdState = this.deviceCommandStates[id];
                    if (cmdState?.phase === 'failed' && typeof sharedLogic.rearmDeviceCommandState === 'function') {
                        this.deviceCommandStates[id] = sharedLogic.rearmDeviceCommandState(cmdState);
                    }
                    if (this.properties.debug) {
                        console.log(`[HAGenericDeviceNode] ENFORCE: Device ${id} is ${actualOn ? 'ON' : 'OFF'} but should be ${expectedOn ? 'ON' : 'OFF'}`);
                    }
                }
            }
            
            if (mismatchFound) {
                console.log(`[HAGenericDeviceNode] Enforce State: Correcting mismatch (trigger=${expectedOn})`);
                let hsvInfo = null;
                if (expectedOn && this.lastHsvInfo) {
                    try {
                        hsvInfo = typeof this.lastHsvInfo === 'string'
                            ? JSON.parse(this.lastHsvInfo)
                            : this.lastHsvInfo;
                    } catch (error) {
                        hsvInfo = null;
                    }
                }
                await this.syncFollowState(expectedOn, hsvInfo);
            }
        }
        
        // New method: Refresh both device list AND individual device states
        async refreshDevicesAndStates() {
            console.log('[HAGenericDeviceNode] 🔄 Refreshing devices and states...');
            await this.fetchDevices(true);
            
            // Also refresh state for each selected device
            for (const id of this.properties.selectedDeviceIds) {
                if (id) {
                    await this.fetchDeviceState(id);
                }
            }
            console.log('[HAGenericDeviceNode] ✅ Refresh complete');
        }
        
        // Lightweight method: Only refresh states for already-selected devices
        // Called on socket reconnect and tab visibility change to sync stale UI
        async refreshSelectedDeviceStates() {
            const ids = this.properties.selectedDeviceIds.filter(id => id);
            if (ids.length === 0) return;
            
            if (this.properties.debug) {
                console.log(`[HAGenericDeviceNode] 🔄 Refreshing ${ids.length} device states...`);
            }
            
            // Stagger requests slightly to avoid API flood
            for (let i = 0; i < ids.length; i++) {
                const id = ids[i];
                try {
                    await this.fetchDeviceState(id);
                } catch (e) {
                    console.error(`[HAGenericDeviceNode] Failed to refresh state for ${id}:`, e);
                }
                // Small delay between requests
                if (i < ids.length - 1) {
                    await new Promise(r => setTimeout(r, 50));
                }
            }
            
            if (this.properties.debug) {
                console.log('[HAGenericDeviceNode] ✅ Device states refreshed');
            }
        }
        
        initializeSocketIO() {
            if (window.socket) {
                // Store bound handlers so we can remove them in destroy()
                this._onDeviceStateUpdate = (data) => this.handleDeviceStateUpdate(data);
                this._onHaConnectionStatus = (data) => {
                    this.properties.haConnected = data.connected;
                    this.properties.haWsConnected = data.wsConnected;
                    if (data.connected) {
                        this.updateStatus(`HA Connected (${data.deviceCount} devices)`);
                    } else {
                        this.updateStatus("HA Disconnected");
                    }
                    this.triggerUpdate();
                };
                this._onConnect = () => {
                    window.socket.emit("request-ha-status");
                    // Don't fetch devices during graph loading - will be fetched via graphLoadComplete
                    if (!window.graphLoading) {
                        this.fetchDevices();
                        // CRITICAL FIX: Also refresh device STATES on reconnect
                        // This ensures stale state is cleared after overnight disconnect/reconnect
                        this.refreshSelectedDeviceStates();
                    }
                };
                
                // Handle visibility change - refresh states when user returns to tab
                // This fixes stale state after overnight screensaver/sleep
                this._onVisibilityChange = () => {
                    if (document.visibilityState === 'visible' && window.socket?.connected) {
                        // User returned to tab - refresh device states to ensure UI is current
                        // Small delay to let socket stabilize after tab becomes active
                        this.setLifecycleTimeout(() => {
                            this.refreshSelectedDeviceStates();
                            // After refreshing states, check if enforcement is needed
                            if (this.properties.enforceState) {
                                this.setLifecycleTimeout(() => this.checkAndEnforceState(), 1000);
                            }
                        }, 500);
                    }
                };
                document.addEventListener('visibilitychange', this._onVisibilityChange);
                
                // Listen for graph load complete event to refresh devices and sync state
                this._onGraphLoadComplete = async () => {
                    // Use debounced fetch to prevent API flood when multiple nodes load
                    let devices = await fetchDevicesDebounced();
                    if (devices.length > 0) {
                        this.devices = devices;
                    } else {
                        // Cache was empty - fall back to HTTP fetch
                        // This ensures devices load even if socket cache isn't ready yet
                        await this.fetchDevices(true);
                    }
                    
                    // If still no devices, wait a bit and try again (server might still be starting)
                    if (!this.devices || this.devices.length === 0) {
                        await new Promise(r => setTimeout(r, 1000));
                        await this.fetchDevices(true);
                    }
                    
                    // CRITICAL: Wait for React to finish rendering the dropdown controls
                    // The controls were created in restore(), but React hasn't mounted them yet.
                    // We use multiple RAF + setTimeout to ensure the React render cycle completes.
                    await new Promise(resolve => {
                        requestAnimationFrame(() => {
                            requestAnimationFrame(() => {
                                setTimeout(resolve, 100); // Increased from 50ms
                            });
                        });
                    });
                    
                    // Now update the dropdown options - React should have mounted the controls
                    this.updateDeviceSelectorOptions();
                    
                    // If devices are STILL empty but we have saved device names, schedule another try
                    if ((!this.devices || this.devices.length === 0) && this.properties.selectedDeviceIds.length > 0) {
                        this.setLifecycleTimeout(async () => {
                            await this.fetchDevices(true);
                            if (this.devices && this.devices.length > 0) {
                                this.updateDeviceSelectorOptions();
                            }
                        }, 2000);
                    }
                    
                    // Skip individual device state fetches during load - use cached data
                    // This prevents N*M API calls (N nodes × M devices)
                    
                    // Reset the skip flag so next data() call records the trigger state
                    this.skipInitialTrigger = true;
                    
                    // First update - records lastTriggerValue and hadConnection
                    this.triggerUpdate();

                    // SETTLING DELAY: Wait 1 second before triggering sync
                    // This allows all nodes (especially Receiver nodes reading buffers)
                    // to process their inputs first.
                    this.setLifecycleTimeout(() => {
                        // Reset the skip flag and trigger an update
                        // The data() method will handle syncing devices to match trigger input
                        this.skipInitialTrigger = true;
                        this.triggerUpdate();
                    }, 1000);
                };
                
                // Register for device cache updates (socket-based, shared across all nodes)
                const { onDeviceCacheUpdate } = window.T2HAUtils || {};
                if (onDeviceCacheUpdate) {
                    this._cacheUnsubscribe = onDeviceCacheUpdate((devices) => {
                        if (devices && devices.length > 0) {
                            this.devices = devices.slice().sort((a, b) =>
                                HAGenericDeviceNode.compareNames(a.name || a.id, b.name || b.id)
                            );
                            this.updateDeviceSelectorOptions();
                            if (this.properties.debug) {
                                console.log(`[HAGenericDeviceNode] Cache update: ${devices.length} devices`);
                            }
                        }
                    });
                }
                
                window.socket.on("device-state-update", this._onDeviceStateUpdate);
                window.socket.on("ha-connection-status", this._onHaConnectionStatus);
                window.socket.on("connect", this._onConnect);
                window.addEventListener("graphLoadComplete", this._onGraphLoadComplete);
                
                // Request current HA status
                window.socket.emit("request-ha-status");
                
                // Only fetch devices if not during graph loading
                if (window.socket.connected && !window.graphLoading) this.fetchDevices();
            }
        }

        async fetchDevices(force = false) {
            // Skip API calls during graph loading (unless forced)
            if (!force && typeof window !== 'undefined' && window.graphLoading) return;
            
            try {
                // Use T2HAUtils cache first (socket-based, shared across all nodes)
                const { getCachedDevices, hasDeviceCache, requestDeviceRefresh } = window.T2HAUtils || {};
                let allDevices = [];
                
                if (hasDeviceCache && hasDeviceCache()) {
                    // Use cached devices
                    allDevices = getCachedDevices();
                    if (this.properties.debug) {
                        console.log('[HAGenericDeviceNode] Using cached devices:', allDevices.length);
                    }
                } else if (requestDeviceRefresh) {
                    // Request via socket and wait briefly
                    if (this.properties.debug) {
                        console.log('[HAGenericDeviceNode] Cache empty, requesting refresh via socket...');
                    }
                    requestDeviceRefresh();
                    await new Promise(r => setTimeout(r, 500));
                    if (hasDeviceCache && hasDeviceCache()) {
                        allDevices = getCachedDevices();
                    }
                }
                
                // Fallback to direct HA HTTP endpoint if cache is empty (like HADeviceStateOutputNode does)
                if (allDevices.length === 0) {
                    if (this.properties.debug) {
                        console.log('[HAGenericDeviceNode] Cache still empty, trying direct HTTP to /api/lights/ha/...');
                    }
                    const fetchFn = window.apiFetch || fetch;
                    const response = await fetchFn('/api/lights/ha/', { 
                        headers: { 'Authorization': `Bearer ${this.properties.haToken}` } 
                    });
                    const data = await response.json();
                    
                    if (data.success && data.devices) {
                        if (this.properties.debug) {
                            console.log('[HAGenericDeviceNode] Got devices from /api/lights/ha/:', data.devices.length);
                        }
                        data.devices.forEach(d => {
                            let deviceType = d.type;
                            if (!deviceType && d.id?.includes('.')) {
                                deviceType = d.id.split('.')[0].replace(/^(ha_|kasa_|hue_)/, '');
                            }
                            allDevices.push({
                                ...d,
                                type: deviceType || 'unknown',
                                source: 'ha'
                            });
                        });
                    }
                }
                
                // Second fallback: try /api/devices (aggregated endpoint)
                if (allDevices.length === 0) {
                    if (this.properties.debug) {
                        console.log('[HAGenericDeviceNode] Still empty, trying /api/devices...');
                    }
                    const response = await queuedFetch('/api/devices', { headers: { 'Authorization': `Bearer ${this.properties.haToken}` } });
                    const data = await response.json();
                    
                    if (data.success && data.devices) {
                        for (const [prefix, devices] of Object.entries(data.devices)) {
                            if (Array.isArray(devices)) {
                                devices.forEach(d => {
                                    let deviceType = d.type;
                                    if (!deviceType && d.id?.includes('.')) {
                                        deviceType = d.id.split('.')[0].replace(/^(ha_|kasa_|hue_)/, '');
                                    }
                                    allDevices.push({
                                        ...d,
                                        type: deviceType || 'unknown',
                                        source: prefix.replace('_', '')
                                    });
                                });
                            }
                        }
                    }
                }
                
                if (allDevices.length > 0) {
                    this.devices = allDevices.sort((a, b) =>
                        HAGenericDeviceNode.compareNames(a.name || a.id, b.name || b.id)
                    );
                    
                    // Always log device loading success for debugging
                    console.log(`[HAGenericDeviceNode] ✅ Loaded ${this.devices.length} devices for dropdown`);
                    
                    if (this.properties.debug) {
                        const typeCounts = this.devices.reduce((acc, d) => {
                            acc[d.type] = (acc[d.type] || 0) + 1;
                            return acc;
                        }, {});
                        console.log('[HAGenericDeviceNode] Device breakdown:', typeCounts);
                    }
                    
                    this.normalizeSelectedDeviceNames();
                    this.updateStatus(`Loaded ${this.devices.length} devices`);
                    this.updateDeviceSelectorOptions();
                    this.triggerUpdate();
                } else {
                    console.warn('[HAGenericDeviceNode] ⚠️ No devices loaded - dropdown will be empty');
                    this.updateStatus("No devices found");
                }
            } catch (e) {
                console.error("[HAGenericDeviceNode] ❌ Fetch devices error:", e);
                this.updateStatus("Connection failed");
            }
        }

        updateStatus(text) { this.properties.status = text; this.triggerUpdate(); }

        updateNodeHeight() {
            const deviceCount = this.properties.selectedDeviceIds.length;
            this.height = this.baseHeight + (deviceCount * this.deviceRowHeight);
        }

        async onAddDevice() {
            const index = this.properties.selectedDeviceIds.length;
            this.properties.selectedDeviceIds.push(null);
            this.properties.selectedDeviceNames.push(null);
            const base = `device_${index}_`;
            
            // If devices haven't loaded yet, force fetch them BEFORE creating dropdown
            if (!this.devices || this.devices.length === 0) {
                console.log('[HAGenericDeviceNode] No devices loaded, fetching before creating dropdown...');
                await this.fetchDevices(true);
            }
            
            this.addControl(`${base}select`, new DropdownControl(`Device ${index + 1}`, ["Select Device", ...this.getDeviceOptions()], "Select Device", (v) => this.onDeviceSelected(v, index)));
            this.addControl(`${base}indicator`, new StatusIndicatorControl({ state: "off" }));
            this.addControl(`${base}colorbar`, new ColorBarControl({ brightness: 0, hs_color: [0, 0], entityType: "light" }));
            this.addControl(`${base}power`, new PowerStatsControl({ power: null, energy: null }));
            this.addControl(`${base}state`, new DeviceStateControl(null, (id) => this.perDeviceState[id]));
            this.addOutput(`device_out_${index}`, new ClassicPreset.Output(sockets.lightInfo || new ClassicPreset.Socket('lightInfo'), `Device ${index + 1}`));
            this.updateNodeHeight();
            this.triggerUpdate();
            
            // Also update dropdown options after React has time to mount
            setTimeout(() => this.updateDeviceSelectorOptions(), 100);
        }

        onRemoveDevice() {
            if (this.properties.selectedDeviceIds.length === 0) return;
            const index = this.properties.selectedDeviceIds.length - 1;
            const base = `device_${index}_`;
            this.properties.selectedDeviceIds.pop();
            this.properties.selectedDeviceNames.pop();
            this.removeControl(`${base}select`);
            this.removeControl(`${base}indicator`);
            this.removeControl(`${base}colorbar`);
            this.removeControl(`${base}power`);
            this.removeControl(`${base}state`);
            this.removeOutput(`device_out_${index}`);
            this.updateNodeHeight();
            this.triggerUpdate();
        }

        getAllDevicesWithUniqueNames() {
            const devices = this.devices || [];

            // Dedupe by entity id - the same device can arrive twice (e.g. a
            // cached friendly-name entry plus a raw entity-id entry).
            const seenIds = new Set();
            const dedupedDevices = devices.filter(device => {
                const key = device.id || device.entity_id || device.name;
                if (!key || seenIds.has(key)) return false;
                seenIds.add(key);
                return true;
            });

            // Filter out auxiliary HA entities using shared utility (DRY)
            const filteredDevices = dedupedDevices.filter(device => {
                const name = (device.name || device.id || "").trim();
                return !isAuxiliaryEntity(name);
            });
            
            // Count how many devices share the same name (for disambiguation)
            const nameCounts = filteredDevices.reduce((acc, device) => {
                const key = (device.name || device.id || "").trim();
                acc[key] = (acc[key] || 0) + 1;
                return acc;
            }, {});

            return filteredDevices
                .map(device => {
                    const baseName = (device.name || device.id || "").trim();
                    let displayName = baseName;
                    
                    // Only add disambiguation for duplicate names
                    if (nameCounts[baseName] > 1) {
                        // Use source type (ha/kasa/hue) for cleaner disambiguation
                        const source = device.source || (device.id?.startsWith('ha_') ? 'HA' : 
                                        device.id?.startsWith('kasa_') ? 'Kasa' : 
                                        device.id?.startsWith('hue_') ? 'Hue' : '');
                        displayName = source ? `${baseName} (${source})` : `${baseName} [${device.type || 'unknown'}]`;
                    }
                    
                    return { device, displayName };
                })
                .sort((a, b) => HAGenericDeviceNode.compareNames(a.displayName, b.displayName));
        }

        getDeviceOptions() {
            let list = this.getAllDevicesWithUniqueNames();
            
            if (this.properties.filterType !== "All") {
                const filterType = this.properties.filterType.toLowerCase();
                list = list.filter(item => {
                    const deviceType = (item.device.type || '').toLowerCase();
                    
                    // Normalize device types for filtering:
                    // - "light" filter: HA lights, Kasa bulbs, Hue lights
                    // - "switch" filter: HA switches only (on/off, no dimming)
                    // - "plug" filter: Kasa plugs/smart outlets
                    
                    if (filterType === 'light') {
                        return deviceType === 'light' || deviceType === 'bulb';
                    }
                    if (filterType === 'switch') {
                        return deviceType === 'switch';
                    }
                    if (filterType === 'plug') {
                        return deviceType === 'plug';
                    }
                    // Direct match for other types (sensor, fan, cover, etc.)
                    return deviceType === filterType;
                });
            }
            
            if (this.properties.debug) {
                console.log('[HAGenericDeviceNode] getDeviceOptions:', {
                    filter: this.properties.filterType,
                    totalDevices: this.devices?.length || 0,
                    filteredCount: list.length
                });
            }
            
            return list.map(item => item.displayName);
        }

        updateDeviceSelectorOptions(retryCount = 0) {
            let anyMissingUpdateFn = false;
            let anyControlsMissing = false;
            
            this.properties.selectedDeviceIds.forEach((_, i) => {
                const ctrl = this.controls[`device_${i}_select`];
                if (!ctrl) {
                    anyControlsMissing = true;
                    return;
                }
                const current = ctrl.value || "Select Device";
                const baseOptions = this.getDeviceOptions();
                let sortedOptions = [...baseOptions];

                if (current !== "Select Device" && !baseOptions.includes(current)) {
                    sortedOptions = [...sortedOptions, current].sort((a, b) =>
                        HAGenericDeviceNode.compareNames(a, b)
                    );
                }

                ctrl.values = ["Select Device", ...sortedOptions];
                ctrl.value = current;
                
                // Trigger React re-render of the dropdown
                if (ctrl.updateDropdown) {
                    ctrl.updateDropdown();
                } else {
                    // React component hasn't mounted yet - flag for retry
                    anyMissingUpdateFn = true;
                }
            });
            
            // If any dropdown's updateDropdown wasn't ready, or controls don't exist yet,
            // retry after React has time to mount. Use RAF + setTimeout for more reliable timing.
            if ((anyMissingUpdateFn || anyControlsMissing) && retryCount < 10) {
                // Use requestAnimationFrame to wait for next render cycle, then setTimeout
                requestAnimationFrame(() => {
                    const delay = 50 * (retryCount + 1); // 50ms, 100ms, 150ms... up to 500ms
                    setTimeout(() => this.updateDeviceSelectorOptions(retryCount + 1), delay);
                });
            }
        }

        async onDeviceSelected(name, index) {
            if (name === "Select Device") { this.properties.selectedDeviceIds[index] = null; return; }
            const item = this.getAllDevicesWithUniqueNames().find(i => i.displayName === name);
            if (!item) return;
            const dev = item.device;
            this.properties.selectedDeviceIds[index] = dev.id;
            this.properties.selectedDeviceNames[index] = item.displayName || dev.name;
            const stateCtrl = this.controls[`device_${index}_state`];
            if (stateCtrl) stateCtrl.deviceId = dev.id;
            const colorbar = this.controls[`device_${index}_colorbar`];
            // Use the device's type field, or extract from id (handling ha_ prefix)
            const entityType = dev.type || (dev.id?.includes('.') ? dev.id.split('.')[0].replace(/^ha_/, '') : 'light');
            if (colorbar) colorbar.data.entityType = entityType;
            await this.fetchDeviceState(dev.id);
            
            // SYNC NEW DEVICE: If the current trigger state contradicts the device's actual state,
            // immediately sync the device to match the trigger. This ensures newly added devices
            // match the node's intent without requiring a trigger toggle.
            const mode = this.properties.triggerMode || "Follow";
            if (mode === "Follow" && this.hadConnection && this.lastTriggerValue !== undefined) {
                const deviceState = this.perDeviceState[dev.id];
                const deviceIsOn = deviceState?.on || deviceState?.state === 'on';
                const triggerWantsOn = !!this.lastTriggerValue;
                
                if (deviceIsOn !== triggerWantsOn) {
                    console.log(`[HAGenericDeviceNode] New device "${item.displayName}" state mismatch: device=${deviceIsOn ? 'ON' : 'OFF'}, trigger=${triggerWantsOn ? 'ON' : 'OFF'}. Syncing...`);
                    
                    let hsvInput = null;
                    if (triggerWantsOn && this.lastHsvInfo) {
                        try {
                            hsvInput = JSON.parse(this.lastHsvInfo);
                        } catch (error) {
                            hsvInput = null;
                        }
                    }
                    await this.setDevicesState(triggerWantsOn, hsvInput, [dev.id]);
                    
                    console.log(`[HAGenericDeviceNode] Device "${item.displayName}" synced to ${triggerWantsOn ? 'ON' : 'OFF'}`);
                }
            }
            
            this.triggerUpdate();
        }

        async fetchDeviceState(id, options = {}) {
            if (!id) return;
            // Note: We DO fetch device state during graph loading - this is a READ operation
            // that shows current device state without changing anything
            try {
                const apiInfo = this.getDeviceApiInfo(id);
                if (!apiInfo) return;
                
                // HA-only: All devices go through Home Assistant API
                const freshQuery = options.fresh ? '?fresh=true' : '';
                const res = await queuedFetch(`${apiInfo.endpoint}/${apiInfo.cleanId}/state${freshQuery}`, { 
                    headers: { 'Authorization': `Bearer ${this.properties.haToken}` } 
                });
                const data = await res.json();
                if (data.success && data.state) {
                    this.perDeviceState[id] = data.state;
                    const observedOn = (window.T2SharedLogic || {}).normalizeObservedPowerState(data.state);
                    if (observedOn !== null) this.recordDeviceObservedState(id, observedOn);
                    this.updateDeviceControls(id, data.state);
                    // updateDeviceControls already calls triggerUpdate and _t2Area.update
                    return data.state;
                }
            } catch (e) { console.error("Failed to fetch state for", id, e); }
            return null;
        }

        async isDeviceActuallyOn(id) {
            const freshState = await this.fetchDeviceState(id, { fresh: true });
            if (!freshState) {
                if (this.properties.debug) {
                    console.log(`[HAGenericDeviceNode] Skipping HSV for ${id} - current HA state unavailable`);
                }
                return null;
            }

            const isOn = (window.T2SharedLogic || {}).normalizeObservedPowerState(freshState);
            if (isOn === null) return null;
            if (!isOn && this.properties.debug) {
                console.log(`[HAGenericDeviceNode] Skipping HSV for ${id} - HA says device is off`);
            }
            return isOn;
        }

        async applyHSVInput(info) {
            if (!info || typeof info !== "object" || this._destroyed) {
                return { success: false, retryable: false, attempted: 0, succeeded: 0, failed: 0 };
            }
            // Skip API calls during graph loading
            if (typeof window !== 'undefined' && window.graphLoading) {
                return { success: false, retryable: true, attempted: 0, succeeded: 0, failed: 0 };
            }
            const transitionMs = this.getTransitionMs();
            
            // Check for device exclusions from upstream HueEffectNodes
            const excludeDevices = info._excludeDevices || [];
            
            // Filter out any devices that are currently under effect control
            const ids = this.properties.selectedDeviceIds.filter(id => {
                if (!id) return false;
                if (excludeDevices.some(ex => isSameDevice(ex, id))) {
                    if (this.properties.debug) {
                        console.log(`[HAGenericDeviceNode] Skipping ${id} - under effect control`);
                    }
                    return false;
                }
                return true;
            });
            
            if (ids.length === 0) {
                return { success: true, retryable: false, attempted: 0, succeeded: 0, failed: 0 };
            }
            this.updateStatus("Applying control...");
            let attempted = 0;
            let succeeded = 0;
            let failed = 0;
            let retryableFailures = 0;
            
            // Register pending commands so the Event Log knows this change came from the app
            const nodeTitle = this.getEffectiveTriggerSource();
            const nodeId = this.id;
            if (typeof window !== 'undefined' && window.registerPendingCommand) {
                ids.forEach(id => window.registerPendingCommand(id, nodeTitle, 'color', nodeId));
            }
            
            // Process devices sequentially to prevent API flood
            for (let i = 0; i < ids.length; i++) {
                const id = ids[i];
                const apiInfo = this.getDeviceApiInfo(id);
                if (!apiInfo) {
                    failed++;
                    continue;
                }
                
                const device = this.devices.find(d => d.id === id);
                const deviceType = device?.type || (id.includes('.') ? id.split('.')[0].replace(/^ha_/, '') : 'light');
                const isLight = deviceType === "light" || deviceType === "bulb";
                
                // HSV input should NOT turn on a device that is off.
                // Verify against HA now; the local cache can be stale after schedules/manual changes.
                const isCurrentlyOn = await this.isDeviceActuallyOn(id);
                
                // If device is off, don't apply HSV (and don't turn it on!)
                if (isCurrentlyOn === null) {
                    failed++;
                    retryableFailures++;
                    continue;
                }
                if (!isCurrentlyOn) continue;
                
                // Use shared logic if available, otherwise fallback to inline
                const sharedLogic = window.T2SharedLogic || {};
                let hs_color = null;
                let color_temp_kelvin = null;
                let brightness = null;
                
                if (sharedLogic.normalizeHSVInput) {
                    const normalized = sharedLogic.normalizeHSVInput(info);
                    hs_color = normalized.hs_color;
                    color_temp_kelvin = normalized.colorTemp;
                    brightness = normalized.brightness;
                } else {
                    // Fallback - inline logic
                    const useTemp = info.mode === 'temp' && info.colorTemp;
                    if (useTemp) {
                        color_temp_kelvin = info.colorTemp;
                    } else {
                        if (Array.isArray(info.hs_color)) hs_color = info.hs_color;
                        else if (info.h !== undefined && info.s !== undefined) hs_color = [info.h, (info.s ?? 0) * 100];
                        else if (info.hue !== undefined && info.saturation !== undefined) hs_color = [info.hue * 360, info.saturation * 100];
                    }
                    if (info.brightness !== undefined) brightness = info.brightness;
                    else if (info.v !== undefined) brightness = Math.round((info.v ?? 0) * 255);
                    if (brightness === 0) brightness = 1;
                }
                
                // Build HA payload - HA handles all device-specific translation
                const payload = { on: true, state: "on" };
                if (isLight) {
                    if (color_temp_kelvin) payload.color_temp_kelvin = color_temp_kelvin;
                    else if (hs_color) payload.hs_color = hs_color;
                    if (brightness !== null) payload.brightness = Math.max(1, Math.min(255, Math.round(brightness)));
                    if (transitionMs !== undefined) payload.transition = transitionMs;
                }
                const colorSource = this.buildCommandSource(nodeTitle);
                if (colorSource) payload.t2Source = colorSource;
                
                try {
                    const response = await queuedFetch(`${apiInfo.endpoint}/${apiInfo.cleanId}/state`, { 
                        method: "PUT", 
                        headers: { "Content-Type": "application/json", 'Authorization': `Bearer ${this.properties.haToken}` }, 
                        body: JSON.stringify(payload) 
                    }, () => {
                        if (this._destroyed) return false;
                        if (this.deviceCommandStates[id]?.desiredState === false) return false;
                        const observed = (window.T2SharedLogic || {}).normalizeObservedPowerState(
                            this.perDeviceState[id]
                        );
                        if (observed === false) return false;
                        attempted++;
                        return true;
                    }, {
                        key: `hsv:${this.id || 'node'}:${id}`,
                        priority: -1
                    });
                    if (response.t2CommandSkipped) continue;
                    if (!response.ok) {
                        failed++;
                        if ((window.T2SharedLogic || {}).isRetryableHttpStatus(response.status)) {
                            retryableFailures++;
                        }
                        continue;
                    }
                    succeeded++;
                    // Update local state (brightness as 0-100 for UI)
                    const current = this.perDeviceState[id] || {};
                    const brightnessPercent = brightness !== null ? Math.round((brightness / 255) * 100) : current.brightness;
                    this.perDeviceState[id] = { 
                        ...current, 
                        on: true, 
                        state: "on", 
                        ...(hs_color ? { hs_color } : {}), 
                        ...(color_temp_kelvin ? { color_temp_kelvin } : {}), 
                        ...(brightnessPercent !== undefined ? { brightness: brightnessPercent } : {}) 
                    };
                    this.updateDeviceControls(id, this.perDeviceState[id]);
                } catch (e) {
                    failed++;
                    retryableFailures++;
                    console.error(`Control apply failed for ${id}`, e);
                }
                
                // Small delay between requests
                if (i < ids.length - 1) {
                    await new Promise(r => setTimeout(r, 50));
                }
            }
            this.triggerUpdate();
            this.setLifecycleTimeout(() => {
                this.updateStatus(failed > 0
                    ? `Color update failed for ${failed} device${failed === 1 ? '' : 's'}`
                    : `Control applied to ${succeeded} devices`);
            }, 600);
            return {
                success: failed === 0,
                retryable: retryableFailures > 0,
                attempted,
                succeeded,
                failed
            };
        }

        async setDevicesState(turnOn, hsvInfo = null, targetIds = null) {
            if (this._destroyed) {
                return { success: false, retryable: false, attempted: 0, succeeded: 0, failed: 0, reason: 'node_destroyed' };
            }
            // Skip API calls during graph loading to prevent resource exhaustion
            if (typeof window !== 'undefined' && window.graphLoading) {
                return { success: false, attempted: 0, succeeded: 0, failed: 0, reason: 'graph_loading' };
            }
            
            this.updateStatus(turnOn ? "Turning On..." : "Turning Off...");
            let ids = Array.isArray(targetIds) ? targetIds.filter(Boolean) : this.properties.selectedDeviceIds.filter(Boolean);
            if (ids.length === 0) {
                return { success: true, attempted: 0, succeeded: 0, failed: 0, reason: 'no_devices' };
            }
            
            // Check for device exclusions from upstream HueEffectNodes
            // These devices are under effect control and should not receive on/off or HSV commands
            const excludeDevices = hsvInfo?._excludeDevices || [];
            if (excludeDevices.length > 0) {
                ids = ids.filter(id => {
                    if (excludeDevices.some(ex => isSameDevice(ex, id))) {
                        if (this.properties.debug) {
                            console.log(`[HAGenericDeviceNode] Skipping ${id} - under effect control (setDevicesState)`);
                        }
                        return false;
                    }
                    return true;
                });
                if (ids.length === 0) {
                    this.updateStatus("All devices under effect control");
                    return { success: true, attempted: 0, succeeded: 0, failed: 0, reason: 'effect_control' };
                }
            }
            
            const transitionMs = this.getTransitionMs();
            const confirmAfterMs = Math.max(2500, (transitionMs ?? 1000) + 1500);
            
            // Parse HSV / color temp info for color values when turning on
            let hs_color = null;
            let color_temp_kelvin = null;
            let brightness = null;
            if (turnOn && hsvInfo && typeof hsvInfo === 'object') {
                const sharedLogic = window.T2SharedLogic || {};
                if (sharedLogic.normalizeHSVInput) {
                    const normalized = sharedLogic.normalizeHSVInput(hsvInfo);
                    hs_color = normalized.hs_color;
                    color_temp_kelvin = normalized.colorTemp;
                    brightness = normalized.brightness;
                } else {
                    // Fallback - inline logic
                    if (hsvInfo.mode === 'temp' && hsvInfo.colorTemp) {
                        color_temp_kelvin = hsvInfo.colorTemp;
                    } else if (Array.isArray(hsvInfo.hs_color)) {
                        hs_color = hsvInfo.hs_color;
                    } else if (hsvInfo.h !== undefined && hsvInfo.s !== undefined) {
                        hs_color = [hsvInfo.h, (hsvInfo.s ?? 0) * 100];
                    } else if (hsvInfo.hue !== undefined && hsvInfo.saturation !== undefined) {
                        hs_color = [hsvInfo.hue * 360, hsvInfo.saturation * 100];
                    }
                    if (hsvInfo.brightness !== undefined) {
                        brightness = Math.max(1, Math.min(255, Math.round(hsvInfo.brightness)));
                    } else if (hsvInfo.v !== undefined) {
                        brightness = Math.max(1, Math.round((hsvInfo.v ?? 0) * 255));
                    }
                }
            }
            
            const contract = await this.ensureDeviceCommandContract();
            ids.forEach(id => this.setDeviceDesiredState(id, turnOn, contract));
            const commandIds = ids.filter(id => contract.shouldIssueDeviceCommand(
                this.getDeviceCommandState(id, contract)
            ));

            if (commandIds.length === 0) {
                this.updateCommandStatus();
                return { success: true, retryable: false, attempted: 0, succeeded: 0, failed: 0 };
            }

            // Register pending commands so the Event Log knows this change came from the app
            const nodeTitle = this.getEffectiveTriggerSource();
            const nodeId = this.id;
            if (typeof window !== 'undefined' && window.registerPendingCommand) {
                commandIds.forEach(id => window.registerPendingCommand(id, nodeTitle, turnOn ? 'turn_on' : 'turn_off', nodeId));
            }

            let succeeded = 0;
            let failed = 0;
            let retryableFailures = 0;
            let attempted = 0;
            // Process devices sequentially to prevent API flood
            for (let i = 0; i < commandIds.length; i++) {
                const id = commandIds[i];
                const currentCommandState = this.getDeviceCommandState(id, contract);
                if (
                    currentCommandState.desiredState !== turnOn ||
                    !contract.shouldIssueDeviceCommand(currentCommandState)
                ) continue;

                const commandToken = this.beginDeviceDelivery(id, contract);
                const apiInfo = this.getDeviceApiInfo(id);
                if (!apiInfo) {
                    failed++;
                    this.recordDeviceDelivery(id, {
                        success: false,
                        retryable: false,
                        reason: 'unsupported_device',
                        commandToken
                    }, contract);
                    continue;
                }
                
                const device = this.devices.find(d => d.id === id);
                const deviceType = device?.type || (id.includes('.') ? id.split('.')[0].replace(/^ha_/, '') : 'light');
                const isLight = deviceType === 'light' || deviceType === 'bulb';
                
                // Build HA payload - HA handles all device-specific translation
                const payload = { on: turnOn, state: turnOn ? "on" : "off" };
                if (turnOn && isLight) {
                    if (color_temp_kelvin) payload.color_temp_kelvin = color_temp_kelvin;
                    else if (hs_color) payload.hs_color = hs_color;
                    if (brightness !== null) payload.brightness = brightness;
                }
                if (transitionMs !== undefined) payload.transition = transitionMs;
                const commandSource = this.buildCommandSource(nodeTitle);
                if (commandSource) payload.t2Source = commandSource;
                
                try {
                    const res = await queuedFetch(`${apiInfo.endpoint}/${apiInfo.cleanId}/state`, { 
                        method: "PUT", 
                        headers: { "Content-Type": "application/json", 'Authorization': `Bearer ${this.properties.haToken}` }, 
                        body: JSON.stringify(payload)
                    }, () => {
                        const latest = this.deviceCommandStates[id];
                        const commandIsCurrent =
                            !this._destroyed &&
                            latest?.desiredState === turnOn &&
                            latest?.activeCommand?.intentVersion === commandToken?.intentVersion &&
                            latest?.activeCommand?.desiredState === commandToken?.desiredState;
                        if (commandIsCurrent) attempted++;
                        return commandIsCurrent;
                    }, {
                        priority: 10
                    });
                    if (res.t2CommandSkipped) {
                        if (this._destroyed) continue;
                        this.recordDeviceDelivery(id, {
                            success: false,
                            retryable: true,
                            reason: 'superseded_before_send',
                            commandToken
                        }, contract);
                        continue;
                    }
                    if (!res.ok) {
                        console.error(`Set state failed for ${id} (HTTP ${res.status})`);
                        failed++;
                        const retryable = contract.isRetryableHttpStatus(res.status);
                        if (retryable) retryableFailures++;
                        this.recordDeviceDelivery(id, {
                            success: false,
                            retryable,
                            reason: `HTTP ${res.status}`,
                            commandToken
                        }, contract);
                        continue;
                    }
                    succeeded++;
                    this.recordDeviceDelivery(id, {
                        success: true,
                        confirmAfterMs,
                        commandToken
                    }, contract);
                    this.scheduleDeviceConfirmation(id, turnOn, confirmAfterMs);
                } catch (e) {
                    failed++;
                    retryableFailures++;
                    this.recordDeviceDelivery(id, {
                        success: false,
                        retryable: true,
                        reason: e.message || 'network_error',
                        commandToken
                    }, contract);
                    console.error(`Set state failed for ${id}`, e);
                }
                
                // Small delay between requests to prevent API flood
                if (i < commandIds.length - 1) {
                    await new Promise(r => setTimeout(r, 50));
                }
            }
            this.triggerUpdate();
            const success = failed === 0 && succeeded === attempted;
            this.updateCommandStatus();
            return {
                success,
                retryable: retryableFailures > 0,
                attempted,
                succeeded,
                failed
            };
        }

        async onTrigger() {
            this.updateStatus("Toggling...");
            const ids = this.properties.selectedDeviceIds.filter(Boolean);
            if (ids.length === 0) { this.updateStatus("No devices selected"); return; }

            for (let i = 0; i < ids.length; i++) {
                const id = ids[i];
                const current = await this.fetchDeviceState(id, { fresh: true });
                const observedOn = (window.T2SharedLogic || {}).normalizeObservedPowerState(current);
                if (observedOn === null) {
                    console.error(`[HAGenericDeviceNode] Cannot toggle ${id} - HA state unavailable`);
                    continue;
                }
                await this.setDevicesState(!observedOn, null, [id]);
            }
        }

        handleDeviceStateUpdate(data) {
            let id, state;
            // Handle HA entity state updates (via Socket.IO from homeAssistantManager)
            if (data.entity_id && data.new_state) {
                id = data.entity_id;
                const a = data.new_state.attributes || {};
                const rawState = data.new_state.state;
                const normalizedOn = (window.T2SharedLogic || {}).normalizeObservedPowerState(rawState);
                // Normalize brightness from HA's 0-255 to 0-100 percentage (matches homeAssistantManager format)
                const brightnessNormalized = a.brightness ? Math.round((a.brightness / 255) * 100) : 0;
                state = { 
                    on: normalizedOn,
                    state: rawState,
                    available: rawState !== 'unavailable' && rawState !== 'unknown',
                    brightness: brightnessNormalized, 
                    hs_color: a.hs_color ?? [0, 0], 
                    power: a.power || a.current_power_w || a.load_power || null, 
                    energy: a.energy || a.energy_kwh || a.total_energy_kwh || null 
                };
            }
            // Handle direct id-based updates (generic format)
            else if (data.id) {
                id = data.id;
                const directState = data.state ?? (
                    data.on === true ? 'on' : data.on === false ? 'off' : 'unknown'
                );
                const normalizedOn = (window.T2SharedLogic || {}).normalizeObservedPowerState({
                    ...data,
                    state: directState
                });
                state = {
                    ...data,
                    on: normalizedOn,
                    state: directState,
                    available: data.available ?? (directState !== 'unavailable' && directState !== 'unknown')
                };
            }
            
            if (!id) return;
            
            // Find matching device using normalized comparison (handles ha_ prefix mismatch)
            const matchedId = this.properties.selectedDeviceIds.find(devId => isSameDevice(devId, id));
            
            if (!matchedId) return; // Not a device we're tracking
            
            this.perDeviceState[matchedId] = { ...this.perDeviceState[matchedId], ...state };
            const observedOn = (window.T2SharedLogic || {}).normalizeObservedPowerState(state);
            if (observedOn !== null) this.recordDeviceObservedState(matchedId, observedOn);
            this.updateDeviceControls(matchedId, state);
        }

        updateDeviceControls(id, state) {
            let updated = false;
            this.properties.selectedDeviceIds.forEach((devId, i) => {
                if (devId !== id) return;
                const base = `device_${i}_`;
                const indicator = this.controls[`${base}indicator`];
                const colorbar = this.controls[`${base}colorbar`];
                const power = this.controls[`${base}power`];
                
                if (indicator) indicator.data = { state: state.state || (state.on ? "on" : "off") };
                if (colorbar) {
                    colorbar.data = { 
                        brightness: state.brightness ?? 0, 
                        hs_color: state.hs_color ?? [0, 0], 
                        entityType: id.split('.')[0],
                        state: state.state || (state.on ? "on" : "off"),
                        on: state.on
                    };
                    // CRITICAL: Notify the control that data changed so React re-renders
                    if (colorbar.notifyChange) colorbar.notifyChange();
                }
                if (power) power.data = { power: state.power ?? null, energy: state.energy ?? null };
                updated = true;
            });
            // Force React re-render AND Rete node update to show updated state
            if (updated) {
                this.triggerUpdate();
                // CRITICAL: Tell Rete to re-render this node so controls show updated data
                if (typeof window !== 'undefined' && window._t2Area && this.id) {
                    try { window._t2Area.update("node", this.id); } catch (e) { /* ignore */ }
                }
            }
        }

        // -------------------------------------------------------------------------
        // SERIALIZATION - Only save essential configuration, NOT runtime data
        // -------------------------------------------------------------------------
        serialize() {
            // Only return user-configurable settings that need to persist
            return {
                selectedDeviceIds: this.properties.selectedDeviceIds || [],
                selectedDeviceNames: this.properties.selectedDeviceNames || [],
                filterType: this.properties.filterType || "All",
                triggerMode: this.properties.triggerMode || "Follow",
                transitionTime: this.properties.transitionTime ?? 1000,
                debug: this.properties.debug ?? false,
                autoRefreshInterval: this.properties.autoRefreshInterval || 30000,
                customTitle: this.properties.customTitle || "",
                enforceState: this.properties.enforceState || false
            };
        }

        toJSON() {
            // Override default toJSON to prevent saving runtime data like devices[], perDeviceState, etc.
            return {
                id: this.id,
                label: this.label,
                properties: this.serialize()
                // Note: inputs, outputs, controls are NOT saved - they are reconstructed on load
            };
        }

        destroy() {
            this._destroyed = true;
            const logic = window.T2SharedLogic || {};
            if (typeof logic.setDesiredDeviceState === 'function') {
                Object.keys(this.deviceCommandStates || {}).forEach(id => {
                    this.deviceCommandStates[id] = logic.setDesiredDeviceState(
                        this.deviceCommandStates[id],
                        undefined
                    );
                });
            }
            // Stop enforce state interval
            this.stopEnforceInterval();
            this.clearCommandWake();
            Object.values(this._confirmationTimers || {}).forEach(timer => clearTimeout(timer));
            this._confirmationTimers = {};
            if (this._initialTriggerRetryTimer) clearTimeout(this._initialTriggerRetryTimer);
            this._initialTriggerRetryTimer = null;
            this.clearHsvRetry();
            if (this._restoreGraphLoadHandler) {
                window.removeEventListener('graphLoadComplete', this._restoreGraphLoadHandler);
                this._restoreGraphLoadHandler = null;
            }
            this._restoreTimers.forEach(timer => clearTimeout(timer));
            this._restoreTimers = [];
            this._lifecycleTimers.forEach(timer => clearTimeout(timer));
            this._lifecycleTimers.clear();
            
            // Remove socket listeners to prevent memory leaks
            if (window.socket) {
                if (this._onDeviceStateUpdate) window.socket.off("device-state-update", this._onDeviceStateUpdate);
                if (this._onHaConnectionStatus) window.socket.off("ha-connection-status", this._onHaConnectionStatus);
                if (this._onConnect) window.socket.off("connect", this._onConnect);
            }
            
            // Remove window event listener
            if (this._onGraphLoadComplete) {
                window.removeEventListener("graphLoadComplete", this._onGraphLoadComplete);
            }
            
            // Remove visibility change listener
            if (this._onVisibilityChange) {
                document.removeEventListener('visibilitychange', this._onVisibilityChange);
            }
            
            // Unsubscribe from device cache updates
            if (this._cacheUnsubscribe) {
                this._cacheUnsubscribe();
                this._cacheUnsubscribe = null;
            }
            
            super.destroy?.();
        }
    }

    // -------------------------------------------------------------------------
    // COMPONENT
    // -------------------------------------------------------------------------
    function HAGenericDeviceNodeComponent({ data, emit }) {
        const [seed, setSeed] = useState(0);
        const [isCollapsed, setIsCollapsed] = useState(false);
        const [customTitle, setCustomTitle] = useState(data.properties.customTitle || "");
        const [isEditingTitle, setIsEditingTitle] = useState(false);
        const titleInputRef = useRef(null);

        // CRITICAL: Clean up socket listeners when component unmounts to prevent memory leak
        useEffect(() => {
            return () => {
                if (data.destroy) {
                    data.destroy();
                }
            };
        }, [data]);

        useEffect(() => {
            data.changeCallback = () => {
                setSeed(s => s + 1);
                setCustomTitle(data.properties.customTitle || "");
            };
            return () => { data.changeCallback = null; };
        }, [data]);

        useEffect(() => {
            if (isEditingTitle && titleInputRef.current) {
                titleInputRef.current.focus();
                titleInputRef.current.select();
            }
        }, [isEditingTitle]);

        const handleTitleChange = (e) => {
            setCustomTitle(e.target.value);
            data.properties.customTitle = e.target.value;
        };

        const handleTitleBlur = () => {
            setIsEditingTitle(false);
            if (data.changeCallback) data.changeCallback();
        };

        const handleTitleKeyDown = (e) => {
            if (e.key === 'Enter') {
                setIsEditingTitle(false);
                if (data.changeCallback) data.changeCallback();
            }
            if (e.key === 'Escape') {
                setCustomTitle(data.properties.customTitle || "");
                setIsEditingTitle(false);
            }
        };

        const inputs = Object.entries(data.inputs);
        const outputs = Object.entries(data.outputs);
        const allControls = Object.entries(data.controls);

        const globalControls = [];
        const deviceGroups = {};

        allControls.forEach(([key, control]) => {
            if (key.startsWith("device_")) {
                const parts = key.split("_");
                const index = parts[1];
                if (!deviceGroups[index]) deviceGroups[index] = [];
                deviceGroups[index].push({ key, control });
            } else {
                globalControls.push({ key, control });
            }
        });

        // Check if ANY device is currently ON
        const anyDeviceOn = Object.values(data.perDeviceState || {}).some(state => 
            state?.on || state?.state === 'on'
        );
        
        // Use CSS class for active state - allows hover effects to work
        const activeClass = anyDeviceOn ? 'ha-node-tron ha-device-active' : 'ha-node-tron';

        return React.createElement('div', { 
            className: activeClass
        }, [
            // Header
            React.createElement('div', { key: 'header', className: 'ha-node-header' }, [
                React.createElement('div', { key: 'row', style: { display: "flex", alignItems: "center", gap: "8px", width: "100%" } }, [
                    React.createElement('div', { 
                        key: 'toggle',
                        style: { cursor: "pointer", fontSize: "12px", userSelect: "none" },
                        onPointerDown: (e) => { e.stopPropagation(); setIsCollapsed(!isCollapsed); }
                    }, isCollapsed ? "▶" : "▼"),
                    // Editable custom title
                    isEditingTitle
                        ? React.createElement('input', {
                            key: 'title-input',
                            ref: titleInputRef,
                            type: 'text',
                            className: 'ha-node-title-input',
                            value: customTitle,
                            placeholder: data.label || "HA Generic Device",
                            onChange: handleTitleChange,
                            onBlur: handleTitleBlur,
                            onKeyDown: handleTitleKeyDown,
                            onPointerDown: (e) => e.stopPropagation(),
                            style: { flex: 1 }
                        })
                        : React.createElement('div', { 
                            key: 'title', 
                            className: 'ha-node-title', 
                            style: { flex: 1, cursor: 'text' },
                            onDoubleClick: (e) => { e.stopPropagation(); setIsEditingTitle(true); },
                            onPointerDown: (e) => e.stopPropagation(),
                            title: 'Double-click to edit title'
                        }, customTitle || data.label || "HA Generic Device"),
                    // HA Connection Status Indicator
                    React.createElement('div', { 
                        key: 'ha-status',
                        style: { 
                            display: 'flex', 
                            alignItems: 'center', 
                            gap: '6px',
                            padding: '4px 8px',
                            borderRadius: '12px',
                            background: data.properties.haConnected 
                                ? 'rgba(0, 255, 100, 0.15)' 
                                : 'rgba(255, 50, 50, 0.15)',
                            border: `1px solid ${data.properties.haConnected ? '#00ff64' : '#ff3232'}`
                        }
                    }, [
                        React.createElement('div', { 
                            key: 'dot',
                            style: { 
                                width: '8px', 
                                height: '8px', 
                                borderRadius: '50%',
                                background: data.properties.haConnected ? '#00ff64' : '#ff3232',
                                boxShadow: data.properties.haConnected 
                                    ? '0 0 6px #00ff64' 
                                    : '0 0 6px #ff3232',
                                animation: data.properties.haConnected ? 'none' : 'blink 1s infinite'
                            }
                        }),
                        React.createElement('span', { 
                            key: 'label',
                            style: { 
                                fontSize: '9px', 
                                fontWeight: 'bold',
                                textTransform: 'uppercase',
                                letterSpacing: '0.5px',
                                color: data.properties.haConnected ? '#00ff64' : '#ff3232'
                            }
                        }, data.properties.haConnected ? 'HA' : 'HA ✕')
                    ]),
                    // Help icon with node tooltip
                    HelpIcon && React.createElement(HelpIcon, { key: 'help', text: tooltips.node, size: 14 })
                ]),
                React.createElement('div', { key: 'status', className: 'ha-node-status' }, data.properties.status)
            ]),

            // IO
            React.createElement('div', { key: 'io', className: 'ha-io-container' }, [
                React.createElement('div', { key: 'in', className: 'inputs' }, 
                    inputs.map(([key, input]) => React.createElement('div', { key: key, style: { display: "flex", alignItems: "center", gap: "8px", marginBottom: "4px" } }, [
                        React.createElement(RefComponent, {
                            key: 'ref',
                            init: ref => emit({ type: "render", data: { type: "socket", element: ref, payload: input.socket, nodeId: data.id, side: "input", key } }),
                            unmount: ref => emit({ type: "unmount", data: { element: ref } })
                        }),
                        React.createElement('span', { key: 'l', className: 'ha-socket-label' }, input.label),
                        HelpIcon && tooltips.inputs[key] && React.createElement(HelpIcon, { key: 'help', text: tooltips.inputs[key], size: 10 })
                    ]))
                ),
                React.createElement('div', { key: 'out', className: 'outputs' }, 
                    outputs.map(([key, output]) => React.createElement('div', { key: key, style: { display: "flex", alignItems: "center", gap: "8px", justifyContent: "flex-end", marginBottom: "4px" } }, [
                        HelpIcon && tooltips.outputs[key] && React.createElement(HelpIcon, { key: 'help', text: tooltips.outputs[key], size: 10 }),
                        React.createElement('span', { key: 'l', className: 'ha-socket-label' }, output.label),
                        React.createElement(RefComponent, {
                            key: 'ref',
                            init: ref => emit({ type: "render", data: { type: "socket", element: ref, payload: output.socket, nodeId: data.id, side: "output", key } }),
                            unmount: ref => emit({ type: "unmount", data: { element: ref } })
                        })
                    ]))
                )
            ]),

            // Collapsed View
            isCollapsed && React.createElement('div', { 
                key: 'collapsed', 
                className: 'ha-controls-container',
                onWheel: (e) => e.stopPropagation()
            }, 
                Object.entries(deviceGroups).map(([index, groupControls]) => {
                    const select = groupControls.find(c => c.key.endsWith("_select"));
                    const indicator = groupControls.find(c => c.key.endsWith("_indicator"));
                    const name = select?.control?.value || `Device ${parseInt(index) + 1}`;
                    const isOn = indicator?.control?.data?.state === "on";
                    if (name === "Select Device") return null;
                    return React.createElement('div', { key: index, style: { display: "flex", alignItems: "center", gap: "8px", fontSize: "11px", color: "#c5cdd3" } }, [
                        React.createElement('div', { key: 'dot', style: { width: "8px", height: "8px", borderRadius: "50%", background: isOn ? "#4fc3f7" : "#333", boxShadow: isOn ? "0 0 5px #4fc3f7" : "none" } }),
                        React.createElement('span', { key: 'name' }, name)
                    ]);
                })
            ),

            // Expanded View
            !isCollapsed && React.createElement('div', { 
                key: 'expanded', 
                className: 'ha-controls-container',
                onWheel: (e) => e.stopPropagation()
            }, [
                // Global Controls
                ...globalControls.map(({ key, control }) => React.createElement(RefComponent, {
                    key: key,
                    init: ref => emit({ type: "render", data: { type: "control", element: ref, payload: control } }),
                    unmount: ref => emit({ type: "unmount", data: { element: ref } })
                })),

                // Device Groups
                ...Object.entries(deviceGroups).map(([index, groupControls]) => {
                    const findControl = (suffix) => groupControls.find(c => c.key.endsWith(suffix));
                    const select = findControl("_select");
                    const indicator = findControl("_indicator");
                    const colorbar = findControl("_colorbar");
                    const power = findControl("_power");
                    const state = findControl("_state");
                    const entityType = colorbar?.control?.data?.entityType || "light";
                    const isSwitch = entityType.includes("switch");
                    const isLight = entityType.includes("light");
                    
                    // Get color bar data directly for inline rendering
                    const colorBarData = colorbar?.control?.data || {};
                    const cbBrightness = colorBarData.brightness ?? 0;
                    const cbHsColor = colorBarData.hs_color || [0, 0];
                    const cbState = colorBarData.state;
                    const cbOn = colorBarData.on;
                    const cbIsOn = cbState === 'on' || cbOn === true;
                    // Brightness should already be 0-100, but normalize defensively
                    const cbWidthPercent = cbIsOn ? Math.max(0, Math.min(100, cbBrightness)) : 0;
                    const cbBarColor = (cbHsColor && cbHsColor.length === 2 && cbHsColor[1] > 0) 
                        ? `hsl(${cbHsColor[0]}, ${cbHsColor[1]}%, 50%)` 
                        : '#ffaa00';

                    return React.createElement('div', { key: index, className: 'ha-device-item' }, [
                        select && React.createElement('div', { key: 'sel', style: { marginBottom: '5px' } }, React.createElement(RefComponent, {
                            init: ref => emit({ type: "render", data: { type: "control", element: ref, payload: select.control } }),
                            unmount: ref => emit({ type: "unmount", data: { element: ref } })
                        })),
                        React.createElement('div', { key: 'row', style: { display: 'flex', alignItems: 'center', gap: '8px', marginBottom: '5px' } }, [
                            indicator && React.createElement('div', { key: 'ind', style: { flex: '0 0 auto' } }, React.createElement(RefComponent, {
                                init: ref => emit({ type: "render", data: { type: "control", element: ref, payload: indicator.control } }),
                                unmount: ref => emit({ type: "unmount", data: { element: ref } })
                            })),
                            power && (isSwitch || power.control.data.power !== null) && React.createElement('div', { key: 'pwr', style: { flex: '0 0 auto' } }, React.createElement(RefComponent, {
                                init: ref => emit({ type: "render", data: { type: "control", element: ref, payload: power.control } }),
                                unmount: ref => emit({ type: "unmount", data: { element: ref } })
                            })),
                            // Render color bar inline instead of via RefComponent (fixes brightness display bug)
                            colorbar && isLight && React.createElement('div', { 
                                key: 'col', 
                                style: { 
                                    flex: '1 1 auto',
                                    height: '8px',
                                    backgroundColor: 'rgba(0, 20, 30, 0.6)',
                                    borderRadius: '4px',
                                    overflow: 'hidden',
                                    border: '1px solid rgba(0, 243, 255, 0.2)'
                                },
                                onPointerDown: (e) => e.stopPropagation()
                            }, React.createElement('div', {
                                style: {
                                    width: `${cbWidthPercent}%`,
                                    height: '100%',
                                    backgroundColor: cbBarColor,
                                    transition: 'all 0.3s ease',
                                    boxShadow: cbWidthPercent > 0 ? `0 0 10px ${cbBarColor}` : 'none'
                                }
                            }))
                        ]),
                        state && React.createElement('div', { key: 'st' }, React.createElement(RefComponent, {
                            init: ref => emit({ type: "render", data: { type: "control", element: ref, payload: state.control } }),
                            unmount: ref => emit({ type: "unmount", data: { element: ref } })
                        }))
                    ]);
                })
            ])
        ]);
    }

    window.nodeRegistry.register('HAGenericDeviceNode', {
        label: "HA Generic Device",
        category: "Home Assistant",
        order: 1,  // Show first in menu - main device control node
        description: "Control HA devices - connect trigger + optional color",
        nodeClass: HAGenericDeviceNode,
        factory: (cb) => new HAGenericDeviceNode(cb),
        component: HAGenericDeviceNodeComponent
    });
})();
