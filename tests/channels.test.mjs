import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { readFile } from 'node:fs/promises';
import { between, statement } from './source.mjs';

const app = await readFile(new URL('../app.js', import.meta.url), 'utf8');
const radio = await readFile(new URL('../radio.js', import.meta.url), 'utf8');
const tabs = vm.runInNewContext(between(app, 'const lteBand', 'let gainMode') + 'CHANNEL_TABS');

test('Bluetooth lists LE advertising first, then Classic and distinct LE data frequencies', () => {
  const { groups } = tabs.find((tab) => tab.label === 'Bluetooth');
  assert.equal(groups[0].name, 'LE advertising channels');
  assert.equal(groups[1].name, 'Bluetooth Classic');
  assert.deepEqual(Array.from(groups[1].entries, (entry) => entry.freq), [2441]);
  assert.equal(groups[2].name, 'LE data channels');
  const advertising = [2402, 2426, 2480];
  const data = Array.from({ length: 40 }, (_, i) => 2402 + 2 * i).filter((f) => !advertising.includes(f));
  assert.deepEqual(
    Array.from(groups[0].entries, ({ name, freq }) => [name, freq]),
    advertising.map((freq, i) => [`Channel ${37 + i}`, freq]),
  );
  assert.deepEqual(
    Array.from(groups[2].entries, ({ name, freq }) => [name, freq]),
    data.map((freq, i) => [`Channel ${i}`, freq]),
  );
});

test('Wi-Fi channel 144 and LTE uplinks use their respective centre frequencies', () => {
  const wifi = tabs.find((tab) => tab.label === 'Wi-Fi').groups.flatMap((group) => group.entries);
  assert.equal(wifi.find((entry) => entry.name === 'Channel 144').freq, 5720);
  const lte = tabs.find((tab) => tab.label === 'LTE');
  const uplink = lte.groups.find((group) => group.name.includes('uplink'));
  assert.deepEqual(
    Array.from(uplink.entries, ({ name, freq }) => [name, freq]),
    [
      ['Band 1', 1950],
      ['Band 7', 2535],
    ],
  );
});

test('European DECT carriers and FPV Raceband have separate tabs', () => {
  const entries = (label) => tabs.find((tab) => tab.label === label).groups.flatMap((group) => group.entries);
  const frequencies = (label) => Array.from(entries(label), (entry) => entry.freq);
  assert.deepEqual(frequencies('DECT'), [1897, 1896, 1894, 1892, 1890, 1889, 1887, 1885, 1884, 1882]);
  assert.deepEqual(frequencies('FPV'), [5658, 5695, 5732, 5769, 5806, 5843, 5880]);
  assert.equal(entries('More').find((entry) => entry.name === 'Microwave oven').freq, 2450);
});

test('channel presets overlap measured reception or the C5 Wi-Fi band', () => {
  const measured = vm.runInNewContext(statement(radio, 'const MEASURED_RANGES') + 'MEASURED_RANGES');
  const ranges = [...Object.values(measured).flat(), [5150, 5895]];
  for (const { label, groups } of tabs) {
    for (const { name, freq, note } of groups.flatMap((group) => group.entries)) {
      const edges = note?.match(/^(\d+(?:\.\d+)?)–(\d+(?:\.\d+)?)/);
      const [low, high] = edges ? edges.slice(1).map(Number) : [freq, freq];
      assert.equal(freq, Math.round((low + high) / 2), `${label} ${name}`);
      assert.ok(ranges.some(([min, max]) => low <= max && high >= min), `${label} ${name}`);
    }
  }
});
