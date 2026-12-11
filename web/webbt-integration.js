#!/usr/bin/env node
/*
 * Headless check of the Web Bluetooth transport.
 *
 * Loads web/webbt.js with a fake BluetoothDevice/GATT peripheral, then drives
 * the same calls the dashboard makes (scan → connect → notifications, plus the
 * fetch and WebSocket shims). This is what proves the browser build actually
 * performs the QZ handshake without a bike in range; tests/test_webbt_transport.py
 * runs it.
 */
'use strict';

const fs = require('fs');
const path = require('path');

const protocol = require('./webbt-protocol.js');
const storeLib = require('./webbt-store.js');

const CHALLENGE = [0xF0, 0xE0, 0x12, 0x34, 0x56, 0x78, 0x90, 0xAB];
const TELEMETRY = [0x00, 0x00, 0x00, 0x00, 0x3C, 0x00, 0x00, 0x00, 0x64, 0x00, 0x50, 0x00, 0x00];

const checks = [];
function check(name, condition, detail) {
  checks.push({ name, ok: Boolean(condition), detail: condition ? undefined : detail });
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const hexOf = (bytes) => protocol.toHex(bytes);

function makePeripheral(onWrite) {
  const writes = [];
  const modes = [];
  const overlaps = [];
  const listeners = new Set();
  let writeCount = 0;
  let inFlight = false;

  const characteristic = {
    properties: { write: true, writeWithoutResponse: true },
    async startNotifications() { return characteristic; },
    addEventListener(type, handler) {
      if (type === 'characteristicvaluechanged') listeners.add(handler);
    },
    removeEventListener(type, handler) {
      if (type === 'characteristicvaluechanged') listeners.delete(handler);
    },
    async writeValueWithoutResponse(data) {
      await record(data, 'without');
    },
    async writeValueWithResponse(data) {
      await record(data, 'with');
    },
  };

  // A real write-with-response is an ATT round trip, which on Android is
  // routinely slower than the client's 80 ms minimum init gap. Model that so a
  // client that fires a second GATT operation is caught, not flattered.
  const WRITE_LATENCY_MS = 120;

  async function record(data, mode) {
    if (inFlight) overlaps.push(hexOf(Array.from(data)));
    inFlight = true;
    try {
      await sleep(WRITE_LATENCY_MS);
      writes.push(Array.from(data));
      modes.push(mode);
      writeCount += 1;
      await onWrite(writeCount);
    } finally {
      inFlight = false;
    }
  }

  const service = {
    async getCharacteristic(uuid) {
      if (uuid !== protocol.WRITE_UUID && !protocol.NOTIFY_UUIDS.includes(uuid)) {
        throw new Error(`unexpected characteristic ${uuid}`);
      }
      return characteristic;
    },
  };

  const server = {
    connected: true,
    async getPrimaryService(uuid) {
      if (uuid !== protocol.SERVICE_UUID) throw new Error(`unexpected service ${uuid}`);
      return service;
    },
    disconnect() { server.connected = false; },
  };

  const device = {
    id: 'fake-device-id',
    name: 'ECH-TEST',
    gatt: { connect: async () => server },
    addEventListener() {},
    removeEventListener() {},
  };

  function notify(bytes) {
    const view = new DataView(new Uint8Array(bytes).buffer);
    const target = { uuid: protocol.NOTIFY_UUIDS[0], value: view };
    listeners.forEach((handler) => handler({ target }));
  }

  return { device, writes, modes, overlaps, notify, server };
}

function installBrowserGlobals(devices) {
  const storage = new Map();
  const fetchImpl = globalThis.fetch;
  const dummySocket = function DummySocket() { throw new Error('unexpected native socket'); };
  let picked = 0;
  const requestOptions = [];

  const fakeWindow = { fetch: fetchImpl, WebSocket: dummySocket };
  const fakeDocument = {
    hidden: false,
    addEventListener() {},
    getElementById() { return null; },
    querySelector() { return null; },
    createElement() { return { click() {}, remove() {}, set href(value) {}, set download(value) {} }; },
    body: { appendChild() {} },
  };
  const fakeNavigator = {
    bluetooth: {
      async requestDevice(options) {
        requestOptions.push(options);
        return devices[picked++];
      },
      async getDevices() { return devices; },
    },
  };
  const fakeStorage = {
    getItem: (key) => (storage.has(key) ? storage.get(key) : null),
    setItem: (key, value) => storage.set(key, String(value)),
    removeItem: (key) => storage.delete(key),
  };

  fakeWindow.EchelonProtocol = protocol;
  fakeWindow.EchelonStore = storeLib;
  fakeWindow.navigator = fakeNavigator;
  fakeWindow.document = fakeDocument;
  fakeWindow.localStorage = fakeStorage;
  fakeWindow.__requestOptions = requestOptions;

  Object.defineProperty(globalThis, 'window', { value: fakeWindow, configurable: true, writable: true });
  Object.defineProperty(globalThis, 'document', { value: fakeDocument, configurable: true, writable: true });
  Object.defineProperty(globalThis, 'navigator', { value: fakeNavigator, configurable: true, writable: true });
  Object.defineProperty(globalThis, 'localStorage', { value: fakeStorage, configurable: true, writable: true });

  const code = fs.readFileSync(path.join(__dirname, 'webbt.js'), 'utf8');
  // eslint-disable-next-line no-new-func
  new Function('window', 'document', 'navigator', 'localStorage', code)(
    fakeWindow, fakeDocument, fakeNavigator, fakeStorage,
  );

  return fakeWindow;
}

async function main() {
  // Node writes console.info to stdout, which would corrupt the JSON result.
  console.info = (...args) => console.error(...args);
  console.warn = (...args) => console.error(...args);

  let peripheral;
  // The bike challenges early, while init frames are still going out, which is
  // exactly when the unlock response used to collide with the init write queue.
  peripheral = makePeripheral(async (count) => {
    if (count === 2) peripheral.notify(CHALLENGE);
  });
  const silent = makePeripheral(async () => { /* never challenges */ });
  silent.device.id = 'fake-device-id-2';
  silent.device.name = 'ECH-QUIET';
  const fakeWindow = installBrowserGlobals([peripheral.device, silent.device]);
  const bt = fakeWindow.EchelonWebBT;
  if (!bt) throw new Error('webbt.js did not expose EchelonWebBT');

  await bt.ready();

  const devices = await bt.scan();
  check('scan returns the picked device', devices.length === 1 && devices[0].address === 'fake-device-id', devices);

  const scanOptions = fakeWindow.__requestOptions[0] || {};
  check('the picker only offers Echelon devices',
    Array.isArray(scanOptions.filters)
      && scanOptions.filters.some((filter) => filter.namePrefix === 'ECH')
      && scanOptions.acceptAllDevices !== true, scanOptions);
  check('the picker falls back to the advertised service',
    scanOptions.filters.some((filter) => Array.isArray(filter.services)
      && filter.services.includes(protocol.ADVERTISED_SERVICE_UUID)), scanOptions.filters);
  check('the connected service is still granted',
    Array.isArray(scanOptions.optionalServices)
      && scanOptions.optionalServices.includes(protocol.SERVICE_UUID), scanOptions.optionalServices);

  const socket = new fakeWindow.WebSocket('ws://localhost/ws/telemetry');
  const messages = [];
  socket.addEventListener('message', (message) => messages.push(JSON.parse(message.data)));
  await sleep(20);

  const connected = await bt.connect(devices[0].address, devices[0].name);
  check('connect reports a live link', connected.connected === true, connected);

  await sleep(1600); // let the 500 ms unlock delay and the remaining init frames finish

  const written = peripheral.writes.map(hexOf);
  const initFrames = protocol.initFrames().map(hexOf);
  const initWritten = written.filter((frame) => initFrames.includes(frame));
  check('init frames are sent in order', initWritten.length === initFrames.length
    && initFrames.every((frame, index) => initWritten[index] === frame), written);
  check('init starts before anything else', written[0] === initFrames[0], written.slice(0, 4));
  check('writes use QZ write-with-response', peripheral.modes.every((mode) => mode === 'with'), peripheral.modes);
  check('no two GATT writes overlap', peripheral.overlaps.length === 0, peripheral.overlaps);

  const expectedResponse = hexOf(protocol.responseForChallenge(CHALLENGE));
  const activation = hexOf(protocol.activationCommand());
  const responseIndex = written.indexOf(expectedResponse);
  const activationIndex = written.indexOf(activation);
  check('challenge response is written', responseIndex !== -1, written);
  check('activation follows the response', activationIndex > responseIndex, written);
  check('no duplicate activation frame', written.filter((frame) => frame === activation).length === 1, written);

  const statusAfterConnect = await (await fakeWindow.fetch('/status')).json();
  check('challenge was observed', statusAfterConnect.unlock_challenge_seen === true, statusAfterConnect);

  peripheral.notify(TELEMETRY);
  await sleep(80);

  const status = await (await fakeWindow.fetch('/status')).json();
  check('telemetry is streaming', status.state === 'streaming', status);
  check('cadence reaches the dashboard', status.latest.cadence_rpm === 80, status.latest);
  check('distance reaches the dashboard', status.latest.distance_km === 1, status.latest);

  const telemetryMessages = messages.filter((message) => message.type === 'telemetry');
  check('websocket shim delivers telemetry', telemetryMessages.length > 0
    && telemetryMessages[telemetryMessages.length - 1].telemetry.cadence_rpm === 80, telemetryMessages.slice(-1));

  // Recording is explicit: pedalling on its own must not create a session.
  const beforeStart = await (await fakeWindow.fetch('/api/workout/active')).json();
  check('pedalling alone does not start a workout', beforeStart.active === false, beforeStart);

  const started = await (await fakeWindow.fetch('/api/workout/start', { method: 'POST' })).json();
  check('start endpoint begins recording', started.ok === true && Boolean(started.workout), started);

  peripheral.notify(TELEMETRY);
  await sleep(120);
  const active = await (await fakeWindow.fetch('/api/workout/active')).json();
  check('an explicit start records the ride', active.active === true, active);

  const workouts = await (await fakeWindow.fetch('/api/workouts?limit=10')).json();
  check('history endpoint answers', Array.isArray(workouts.workouts), workouts);

  const stats = await (await fakeWindow.fetch('/api/stats?days=7')).json();
  check('stats endpoint answers', stats.range_days === 7 && Array.isArray(stats.daily), stats);

  const disconnected = await bt.disconnect();
  check('disconnect clears the link', disconnected.connected === false, disconnected);

  // A bike that never challenges still gets the full init plus the QZ
  // fallback activation frame, which is what this client relied on before.
  const quietDevices = await bt.scan();
  await bt.connect(quietDevices[0].address, quietDevices[0].name);
  await sleep(400);
  const quietWrites = silent.writes.map(hexOf);
  const quietInit = quietWrites.filter((frame) => initFrames.includes(frame));
  check('quiet bike gets all six init frames',
    quietInit.length === initFrames.length && initFrames.every((frame, index) => quietInit[index] === frame), quietWrites);
  check('quiet bike gets the fallback activation',
    quietWrites[6] === hexOf(protocol.activationCommand()), quietWrites);
  const quietStatus = await (await fakeWindow.fetch('/status')).json();
  check('no challenge is reported as such', quietStatus.unlock_challenge_seen === false, quietStatus);
  await bt.disconnect();

  const failures = checks.filter((item) => !item.ok);
  process.stdout.write(JSON.stringify({ ok: failures.length === 0, checks }, null, 2));
  if (failures.length) process.exitCode = 1;
}

main().then(() => {
  setTimeout(() => process.exit(process.exitCode || 0), 10);
}, (error) => {
  process.stdout.write(JSON.stringify({ ok: false, error: String(error && error.stack ? error.stack : error) }));
  process.exit(1);
});
