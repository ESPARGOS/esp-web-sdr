import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { readFile } from 'node:fs/promises';
const connectionSource = await readFile(new URL('../serial-transport.js', import.meta.url), 'utf8');
const source = await readFile(new URL('../radio.js', import.meta.url), 'utf8');
function makeRadio() {
  const context = vm.createContext({ performance, setTimeout: (f) => f() });
  vm.runInContext(connectionSource, context);
  vm.runInContext(source, context);
  return vm.runInContext('radio', context);
}

test('a UART bridge falls back to 921600 when 2 and 1 Mbaud do not synchronize', async () => {
  const r = makeRadio();
  const opened = [];
  const port = { getInfo: () => ({ usbVendorId: 0x10c4 }), setSignals: async () => {} };
  r.openPort = async (p, rate) => {
    r.port = p;
    r.baudRate = rate;
    opened.push(rate);
  };
  r.startUartFirmware = async () => {};
  r.closePort = async () => {};
  r.synchronize = async () => {
    if (r.baudRate !== 921600) throw Error('no SYNC echo');
  };
  await r.connectPort(port, 2000000);
  assert.deepEqual(opened, [2000000, 1000000, 921600]);
  assert.equal(r.baudRate, 921600);
});

// The original CP2102 cannot produce 1 Mbaud: asked for it, it runs at ~921600,
// so SYNC answers and firmware built for 921600 reports its real rate.
test('the port is reopened without a reset at the UART rate the firmware reports', async () => {
  const r = makeRadio();
  const port = {};
  const events = [];
  r.port = port;
  r.baudRate = 1000000;
  r.command = async (s) => events.push(s);
  const responses = ['TRANSPORT UART 921600', 'TRANSPORT UART 921600'];
  r.line = async () => responses.shift();
  r.closePort = async () => {
    events.push('close');
    r.port = null;
  };
  r.connectPort = async (p, rate, reset = true) => {
    events.push({ rate, reset });
    r.port = p;
    r.baudRate = rate;
  };
  await r.negotiateTransport(true);
  assert.deepEqual(events, ['TRANSPORT?', 'close', { rate: 921600, reset: false }, 'TRANSPORT?']);
  assert.equal(r.port, port);
  assert.equal(r.baudRate, 921600);
  assert.equal(r.transport, 'UART');
  assert.equal(r.supportsBaudChange, true);
});

test('a UART rate the viewer does not know is still rejected', async () => {
  const r = makeRadio();
  r.port = {};
  r.baudRate = 2000000;
  r.command = async () => {};
  r.line = async () => 'TRANSPORT UART 115200';
  r.connectPort = async () => assert.fail('unexpected reconnect');
  await assert.rejects(r.negotiateTransport(true), /Invalid serial transport response/);
});
