jest.mock('../src/logging/logWithTimestamp', () => jest.fn());

const HueLight = require('../src/devices/managers/utils/HueLight');

describe('HueLight startup state reporting', () => {
  function createLight(states) {
    const getLight = jest.fn();
    states.forEach((state) => getLight.mockResolvedValueOnce({ data: { state } }));
    return new HueLight(
      { id: 7, name: 'Kitchen Bar Spot 1', type: 'Extended color light', _rawData: { state: { on: true } } },
      { lights: { getLight } }
    );
  }

  test('marks only the first poll as a startup snapshot', async () => {
    const light = createLight([
      { on: true, bri: 200, hue: 1000, sat: 100, ct: 300, xy: [0.4, 0.4] },
      { on: false, bri: 200, hue: 1000, sat: 100, ct: 300, xy: [0.4, 0.4] }
    ]);
    const io = { emit: jest.fn() };

    await light.updateState(io, null);
    await light.updateState(io, null);

    expect(io.emit.mock.calls[0][1]).toMatchObject({ on: true, initial: true });
    expect(io.emit.mock.calls[1][1]).toMatchObject({ on: false });
    expect(io.emit.mock.calls[1][1]).not.toHaveProperty('initial');
  });

  test('does not flag a later real change when the first poll emitted nothing', async () => {
    const unchanged = { on: true };
    const light = createLight([unchanged, { on: false }]);
    light.state = { on: true, bri: 0, hue: 0, sat: 0, colorTemp: 0, xy: [0, 0] };
    light.previousState = { ...light.state };
    const io = { emit: jest.fn() };

    await light.updateState(io, null);
    await light.updateState(io, null);

    expect(io.emit).toHaveBeenCalledTimes(1);
    expect(io.emit.mock.calls[0][1]).toMatchObject({ on: false });
    expect(io.emit.mock.calls[0][1]).not.toHaveProperty('initial');
  });
});

describe('HueLightNode hsv_info command handling', () => {
  const fs = require('fs');
  const path = require('path');
  const vm = require('vm');

  function createNode(lightIds = ['7', '8']) {
    const sandbox = {
      module: { exports: {} },
      exports: {},
      require: (id) =>
        id === '../BackendNodeRegistry'
          ? { register: () => {} }
          : require(id),
      console
    };
    vm.runInNewContext(
      fs.readFileSync(path.join(__dirname, '../src/engine/nodes/HueLightNodes.js'), 'utf8'),
      sandbox
    );
    const node = new sandbox.module.exports.HueLightNode();
    node.properties.lightIds = lightIds;
    return node;
  }

  test('applies an hsv_info color update while on and emits one command per light', async () => {
    const node = createNode();
    const setLightState = jest.fn().mockResolvedValue({ success: true });
    node.setLightState = setLightState;

    await node.data({ trigger: [true] });
    expect(setLightState).toHaveBeenCalledTimes(2);

    setLightState.mockClear();
    await node.data({ trigger: [true], hsv_info: [{ hue: 0.3, saturation: 80, brightness: 200 }] });

    expect(setLightState).toHaveBeenCalledTimes(2);
    setLightState.mock.calls.forEach(([lightId, state]) => {
      expect(lightId).toBeDefined();
      expect(state).toMatchObject({ on: true, hue: Math.round(0.3 * 65535), sat: Math.round(0.8 * 254), bri: 200 });
    });
  });

  test('repeated unchanged hsv_info ticks send no duplicate commands', async () => {
    const node = createNode(['7']);
    const setLightState = jest.fn().mockResolvedValue({ success: true });
    node.setLightState = setLightState;
    const hsv = { hue: 0.5, saturation: 90, brightness: 254 };

    await node.data({ trigger: [true] });
    await node.data({ trigger: [true], hsv_info: [hsv] });
    expect(setLightState).toHaveBeenCalledTimes(2); // one turn-on + one color command

    // Subsequent ticks with the same hsv_info (100ms loop) must not re-send
    for (let i = 0; i < 10; i++) {
      await node.data({ trigger: [true], hsv_info: [hsv] });
    }

    expect(setLightState).toHaveBeenCalledTimes(2);
    expect(setLightState.mock.calls[1][1]).toMatchObject({
      on: true,
      hue: Math.round(0.5 * 65535),
      sat: Math.round(0.9 * 254),
      bri: 254
    });
  });
});
