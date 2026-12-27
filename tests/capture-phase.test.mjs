import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { readFile } from 'node:fs/promises';
import { between, statement } from './source.mjs';
const source = await readFile(new URL('../radio.js', import.meta.url), 'utf8');
const app = await readFile(new URL('../app.js', import.meta.url), 'utf8');

// A board that follows docs/protocol.md of esp-sdr for the commands used here.
function boardFixture({ supported = true, setting = 'OFF' } = {}) {
  const context = vm.createContext({ performance, setTimeout: (f) => f() });
  vm.runInContext(source, context);
  const radio = vm.runInContext('radio', context);
  const board = { setting, commands: [] };
  const payload = new Uint8Array(16380 * 2).fill(16);
  context.payload = payload;
  const crc = vm.runInContext('crc32(payload)', context).toString(16);
  const replies = [];
  radio.command = async (line) => {
    board.commands.push(line);
    if (line === 'CAPPHASE?') replies.push('CAPPHASE ' + board.setting);
    else if (line.startsWith('CAPPHASE ')) {
      const valid = /^(OFF|RANDOM|FIXED \d{1,3})$/.test(line.slice(9));
      if (valid) board.setting = line.slice(9);
      replies.push(valid ? 'OK' : 'ERR capphase_args');
    } else if (line === 'GAIN?') replies.push('GAIN HARDWARE -1 0 76 0');
    else if (line.startsWith('CAP16 ')) replies.push(`DATA 16380 ${crc} 205`);
    else replies.push('OK');
  };
  radio.line = async (prefix = '') => {
    const line = replies.shift();
    if (!line.startsWith(prefix)) throw Error(line);
    return line;
  };
  radio.read = async () => payload;
  radio.port = { close: async () => {}, setSignals: async () => {} };
  radio.reader = { cancel: async () => {}, releaseLock() {} };
  radio.writer = { releaseLock() {} };
  radio.hasGain = radio.hasHardwareAgc = true;
  radio.gainMax = 76;
  return { radio, board, connect: () => radio.negotiateCapturePhase(supported) };
}
const capture = (phase) => ({
  frequency: 2412,
  rate: 80000000,
  bits: 8,
  fft: 512,
  gainMode: 'HARDWARE',
  gain: 40,
  phase,
});
const phaseCommands = (board) => board.commands.filter((c) => c.startsWith('CAPPHASE'));

test('capture phase is read from boards that advertise it and never sent to others', async () => {
  const old = boardFixture({ supported: false });
  await old.connect();
  assert.equal((await old.radio.capture(capture('RANDOM'))).phase, null);
  await old.radio.close();
  assert.deepEqual(phaseCommands(old.board), []);

  const { radio, board, connect } = boardFixture({ setting: 'FIXED 250' });
  await connect();
  assert.equal(radio.hasCapturePhase, true);
  assert.equal(radio.capturePhase, 'FIXED 250');
  assert.deepEqual(board.commands, ['CAPPHASE?']);
});
test('malformed capture phase reports are rejected', async () => {
  for (const setting of ['', 'ON', 'FIXED', 'FIXED 1000', 'FIXED -1', 'FIXED 05', 'RANDOM 1', 'OFF <b>']) {
    const { connect } = boardFixture({ setting });
    await assert.rejects(connect(), /Invalid capture phase response/);
  }
});
test('capture phase is sent right before the capture, and only when it changes', async () => {
  const { radio, board, connect } = boardFixture();
  await connect();
  for (const phase of ['OFF', 'FIXED 0', 'FIXED 0', 'FIXED 999', 'RANDOM', 'RANDOM', 'OFF'])
    assert.equal((await radio.capture(capture(phase))).phase, phase);
  assert.deepEqual(phaseCommands(board), [
    'CAPPHASE?',
    'CAPPHASE FIXED 0',
    'CAPPHASE FIXED 999',
    'CAPPHASE RANDOM',
    'CAPPHASE OFF',
  ]);
  const at = board.commands.indexOf('CAPPHASE RANDOM');
  assert.match(board.commands[at + 1], /^CAP16 /);
});
test('invalid capture phases never reach the board', async () => {
  const { radio, board, connect } = boardFixture();
  await connect();
  for (const phase of ['FIXED 1000', 'FIXED NaN', 'FIXED 1.5', 'FIXED -1', 'random'])
    await assert.rejects(radio.capture(capture(phase)), /0 to 999/);
  assert.deepEqual(phaseCommands(board), ['CAPPHASE?']);
});
test('a rejected capture phase is not reported as active and is sent again', async () => {
  const { radio, board, connect } = boardFixture();
  await connect();
  const { line } = radio;
  radio.line = async (prefix) => {
    await line(prefix);
    throw Error('ERR capphase_args');
  };
  await assert.rejects(radio.setCapturePhase('RANDOM'), /capphase_args/);
  assert.equal(radio.capturePhase, null);
  radio.line = line;
  await radio.setCapturePhase('RANDOM');
  assert.equal(radio.capturePhase, 'RANDOM');
  assert.equal(phaseCommands(board).length, 3);
});
test('disconnecting returns the board to the default capture phase', async () => {
  for (const [phase, expected] of [
    ['OFF', ['CAPPHASE?']],
    ['RANDOM', ['CAPPHASE?', 'CAPPHASE RANDOM', 'CAPPHASE OFF']],
  ]) {
    const { radio, board, connect } = boardFixture();
    await connect();
    await radio.capture(capture(phase));
    await radio.close();
    assert.deepEqual(phaseCommands(board), expected);
    assert.equal(board.setting, 'OFF');
    assert.equal(radio.hasCapturePhase, false);
    assert.equal(radio.capturePhase, null);
  }
});
test('every setting is sent again after a silent USB-JTAG board was reset', async () => {
  const { radio, board, connect } = boardFixture();
  await connect();
  await radio.capture(capture('RANDOM'));
  board.setting = 'OFF';
  board.commands.length = 0;
  await radio.resetUsbJtag();
  await radio.capture(capture('RANDOM'));
  assert.deepEqual(board.commands, [
    'FREQ 2412',
    'GAIN HARDWARE',
    'GAIN?',
    'CAPPHASE RANDOM',
    'CAP16 16380 0',
  ]);
});

function uiFixture() {
  const elements = new Map();
  const get = (id) => {
    if (!elements.has(id))
      elements.set(id, {
        value: '0',
        setAttribute(k, v) {
          this[k] = v;
        },
        reportValidity: () => true,
      });
    return elements.get(id);
  };
  const radio = { hasCapturePhase: true, capturePhase: 'OFF' };
  const c = vm.createContext({
    $: get,
    radio,
    connected: true,
    gainMode: 'HARDWARE',
    analogBandwidth: 0,
    loFrequency: () => 2412,
  });
  vm.runInContext(between(app, 'let phaseMode=', 'let dismissedTuningFrequency'), c);
  vm.runInContext(statement(app, 'function config()'), c);
  vm.runInContext(statement(app, 'function phaseText('), c);
  c.usable = true;
  c.state = () => c.updatePhaseControls(c.usable);
  vm.runInContext(statement(app, 'for(const [mode, id] of Object.entries(PHASE_BUTTONS))$(id).onclick'), c);
  vm.runInContext(statement(app, "$('phaseOffset').onchange="), c);
  c.state();
  const pressed = () =>
    ['phaseOff', 'phaseFixed', 'phaseRandom'].filter((id) => get(id)['aria-pressed'] === 'true');
  return { c, get, radio, pressed, phase: () => vm.runInContext('config().phase', c) };
}
test('Off, Fixed and Random are exclusive and the offset applies to Fixed only', () => {
  const { get, pressed, phase } = uiFixture();
  assert.equal(phase(), 'OFF');
  assert.deepEqual(pressed(), ['phaseOff']);
  assert.equal(get('phaseOffset').disabled, true);

  get('phaseFixed').onclick();
  assert.equal(get('phaseOffset').disabled, false);
  get('phaseOffset').value = '250';
  get('phaseOffset').onchange();
  assert.equal(phase(), 'FIXED 250');
  assert.deepEqual(pressed(), ['phaseFixed']);
  assert.match(get('phaseNote').textContent, /250 µs/);

  // An invalid edit keeps the last valid offset, also after switching modes.
  get('phaseOffset').reportValidity = () => false;
  get('phaseOffset').value = '1000';
  get('phaseOffset').onchange();
  assert.equal(phase(), 'FIXED 250');
  get('phaseRandom').onclick();
  assert.equal(phase(), 'RANDOM');
  assert.deepEqual(pressed(), ['phaseRandom']);
  assert.equal(get('phaseOffset').disabled, true);
  get('phaseFixed').onclick();
  assert.equal(phase(), 'FIXED 250');
  assert.equal(get('phaseOffset').value, 250);
});
test('capture phase controls appear only for supporting firmware and lock while busy', () => {
  const { c, get, radio, phase } = uiFixture();
  assert.equal(get('phaseControl').hidden, false);
  c.usable = false;
  c.state();
  for (const id of ['phaseOff', 'phaseFixed', 'phaseRandom', 'phaseOffset'])
    assert.equal(get(id).disabled, true);
  get('phaseRandom').onclick();
  assert.equal(phase(), 'OFF');
  c.usable = true;
  radio.hasCapturePhase = false;
  c.state();
  assert.equal(get('phaseControl').hidden, true);
  radio.hasCapturePhase = true;
  c.connected = false;
  c.state();
  assert.equal(get('phaseControl').hidden, true);
});
test('the phase indicator names the setting of the displayed burst', () => {
  const { c } = uiFixture();
  assert.equal(c.phaseText('OFF'), 'off');
  assert.equal(c.phaseText('FIXED 250'), 'fixed 250 µs');
  assert.equal(c.phaseText('RANDOM'), 'random');
});
