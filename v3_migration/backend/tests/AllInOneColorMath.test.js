const fs = require('fs');
const path = require('path');

// The color math lives inside the node's React component, so load just those functions.
function loadColorMath() {
  const src = fs.readFileSync(path.join(__dirname, '../plugins/AllInOneColorNode.js'), 'utf8');
  const extract = (name) => {
    const start = src.indexOf(`const ${name} = `);
    const end = src.indexOf('\n        };', start);
    if (start < 0 || end < 0) throw new Error(`Could not find ${name}`);
    return src.slice(start, end + 11);
  };
  const body = ['calculateRGBFromTMI', 'calculateTMIFromRGB', 'kelvinToRGB'].map(extract).join('\n');
  return new Function(`${body}\nreturn { calculateRGBFromTMI, calculateTMIFromRGB, kelvinToRGB };`)();
}

describe('All-in-One Color math', () => {
  const { calculateRGBFromTMI, calculateTMIFromRGB, kelvinToRGB } = loadColorMath();

  test('RGB round-trips exactly through Temperature/Tint at any brightness', () => {
    for (const rgb of [[255, 0, 0], [180, 140, 100], [30, 90, 170], [128, 128, 128], [200, 120, 40], [12, 7, 3]]) {
      const tmi = calculateTMIFromRGB(...rgb);
      const back = calculateRGBFromTMI(tmi.temp, tmi.tint, tmi.sat, tmi.bri);
      expect([back.r, back.g, back.b]).toEqual(rgb);
    }
  });

  test('Kelvin color scaled to the current brightness keeps that brightness', () => {
    for (const kelvin of [2000, 2700, 5500, 9000]) {
      const full = kelvinToRGB(kelvin);
      const balance = calculateTMIFromRGB(full.r, full.g, full.b);
      const dimmed = calculateRGBFromTMI(balance.temp, balance.tint, balance.sat, 100);
      expect(calculateTMIFromRGB(dimmed.r, dimmed.g, dimmed.b).bri).toBe(100);
    }
  });
});

describe('Backend AllInOneColorNode RGB parity', () => {
  const { AllInOneColorNode } = require('../src/engine/nodes/AdditionalNodes');

  test('computes HSV from RGB instead of stale hueShift (Red & Green sconce regression)', () => {
    const redNode = new AllInOneColorNode('red_test');
    redNode.restore({
      properties: {
        red: 255, green: 0, blue: 0,
        brightness: 255, transitionTime: 700,
        hueShift: 34 // stale amber value from old schema
      }
    });
    const redOut = redNode.process({}).hsv_out;
    expect(redOut.hue).toBeCloseTo(0, 5);
    expect(redOut.saturation).toBeCloseTo(1, 5);
    expect(redOut.brightness).toBe(255);
    expect(redOut.rgb).toEqual({ r: 255, g: 0, b: 0 });

    const greenNode = new AllInOneColorNode('green_test');
    greenNode.restore({
      properties: {
        red: 21, green: 215, blue: 21,
        brightness: 215, transitionTime: 700,
        hueShift: 31 // stale amber value from old schema
      }
    });
    const greenOut = greenNode.process({}).hsv_out;
    expect(greenOut.hue).toBeCloseTo(1 / 3, 5); // 120° green, NOT 31° amber
    expect(greenOut.saturation).toBeCloseTo(194 / 215, 4);
    expect(greenOut.brightness).toBe(215);
    expect(greenOut.rgb).toEqual({ r: 21, g: 215, b: 21 });
  });

  test('passes through scene_hsv unchanged when connected', () => {
    const node = new AllInOneColorNode('scene_test');
    const scene = { hue: 0.75, saturation: 0.8, brightness: 180 };
    expect(node.process({ scene_hsv: [scene] }).hsv_out).toEqual(scene);
  });
});
