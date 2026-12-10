/*
 * Web Bluetooth transport for the Echelon dashboard.
 *
 * Runs the QZ handshake (the same frames bike.py sends) straight from the
 * browser, so no agent is needed on the machine next to the bike. Requires the
 * Web Bluetooth API: Chrome or Edge on Android or on a desktop with Bluetooth.
 * Safari and every browser on iOS lack the API, which makes this build
 * Android/desktop only.
 *
 * This shim implements the same surface as app.py — /status, /scan, /connect,
 * /api/* and /ws/telemetry — so static/app.js runs unchanged.
 */
(function () {
  'use strict';

  const P = window.EchelonProtocol;
  const S = window.EchelonStore;
  if (!P || !S) {
    console.error('Echelon Web Bluetooth build is missing webbt-protocol.js or webbt-store.js');
    return;
  }

  const nativeFetch = window.fetch.bind(window);
  const NativeWebSocket = window.WebSocket;
  const DEVICE_KEY = 'echelon.webbt.deviceId';
  const POLL_INTERVAL_MS = 2000;
  const CONNECT_TIMEOUT_MS = 20000;
  // QZ paces the init sequence on the bike: after each frame it waits up to
  // 300 ms for a notification before sending the next one. Chrome resolves a
  // write-without-response the moment it queues the packet, so a fixed sleep is
  // the only pacing this code had and the bike can be slower than that.
  const INIT_NOTIFICATION_TIMEOUT_MS = 300;
  const MIN_INIT_GAP_MS = 80;
  // QZ gives the direct unlock 2.5 s from the activation before declaring the
  // attempt failed and letting a new challenge be answered.
  const UNLOCK_WATCHDOG_MS = 2500;
  const TELEMETRY_WARNING_MS = 12000;
  // Chrome rejects a write while any other GATT operation is in flight, so
  // every write goes through one queue (bleak does the same inside the client).
  const WRITE_TIMEOUT_MS = 4000;
  const WRITE_RETRY_MS = 150;
  const WRITE_ATTEMPTS = 3;

  const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
  const nowIso = () => new Date().toISOString();
  const hex = P.toHex;

  function emptyMetrics() {
    return {
      timestamp: null, connected: false, state: 'disconnected',
      cadence_rpm: null, resistance: null,
      distance_km: null, elapsed_seconds: null,
      last_frame_hex: null,
    };
  }

  // ------------------------------------------------------------------ state
  const bike = {
    state: 'disconnected',
    connected: false,
    lastError: null,
    deviceName: null,
    deviceAddress: null,
    unlockSeen: false,
    latest: emptyMetrics(),
    events: [],
    subscribers: new Set(),
  };

  let store = null;
  let recorder = null;
  let ready = Promise.resolve();
  let pendingDevice = null;
  let gattDevice = null;
  let server = null;
  let writeChar = null;
  let writeMode = null;
  let pollTimer = null;
  let pollCounter = 1;
  let unlockAttempted = false;
  let unlockSucceeded = false;
  let unlockWatchdog = null;
  let pendingNotification = null;
  let telemetryWarning = null;
  let sawTelemetry = false;
  let connecting = false;
  let frameQueue = Promise.resolve();

  const knownDevices = new Map();
  const notifiedCharacteristics = new Set();

  function logEvent(message, level = 'info', data = null) {
    const item = { timestamp: nowIso(), level, message, data };
    bike.events.push(item);
    if (bike.events.length > 200) bike.events = bike.events.slice(-200);
    (level === 'error' ? console.error : console.info)('[echelon]', message);
    broadcast({ type: 'event', event: item });
  }

  function broadcast(payload) {
    if (!bike.subscribers.size) return;
    const text = JSON.stringify(payload);
    bike.subscribers.forEach((socket) => socket.deliver(text));
  }

  function status() {
    return {
      state: bike.state,
      connected: bike.connected,
      device_name: bike.deviceName,
      device_address: bike.deviceAddress,
      last_error: bike.lastError,
      unlock_challenge_seen: bike.unlockSeen,
      auth_required: false,
      latest: { ...bike.latest },
      workout: recorder ? recorder.summary() : null,
    };
  }

  // ------------------------------------------------------------------ store
  ready = (async () => {
    let backend;
    try {
      backend = S.indexedDbBackend(await S.openIndexedDb());
    } catch (error) {
      console.warn('IndexedDB is unavailable; workout history will not persist.', error);
      backend = S.memoryBackend();
    }
    store = S.createStore(backend);
    await store.repairStaleWorkouts().catch((error) => console.warn('Workout repair failed', error));
    recorder = S.createRecorder(store);
  })();

  // -------------------------------------------------------------------- ble
  let writeQueue = Promise.resolve();

  /**
   * Serialise every GATT write. The init loop, the unlock response and the 2 s
   * keepalive all write independently; without this queue Chrome answers the
   * second one with "GATT operation already in progress" and drops it.
   */
  function writeFrame(bytes) {
    const attempt = writeQueue.then(() => performWrite(bytes), () => performWrite(bytes));
    writeQueue = attempt.then(() => undefined, () => undefined);
    return attempt;
  }

  function isOperationInProgress(error) {
    return /already in progress|InvalidStateError/i.test(
      String((error && `${error.name} ${error.message}`) || error),
    );
  }

  async function performWrite(bytes) {
    if (!writeChar) throw new Error('BLE write characteristic is not ready');
    if (!writeMode) throw new Error('BLE write characteristic does not support writes');
    const data = new Uint8Array(bytes);

    for (let attempt = 1; attempt <= WRITE_ATTEMPTS; attempt += 1) {
      try {
        if (writeMode === 'with') {
          await withTimeout(writeChar.writeValueWithResponse(data), WRITE_TIMEOUT_MS, 'BLE write timed out');
        } else {
          await withTimeout(writeChar.writeValueWithoutResponse(data), WRITE_TIMEOUT_MS, 'BLE write timed out');
        }
        return;
      } catch (error) {
        // A refused operation was never sent, so a retry cannot duplicate a frame.
        if (attempt < WRITE_ATTEMPTS && isOperationInProgress(error)) {
          logEvent(`BLE write found another GATT operation in progress; retrying (${attempt}/${WRITE_ATTEMPTS - 1}).`);
          await sleep(WRITE_RETRY_MS);
          continue;
        }
        if (attempt === 1 && writeMode === 'with' && /not ?supported/i.test(String(error.message || ''))) {
          writeMode = 'without';
          logEvent('This bike rejects write-with-response; falling back to write-without-response.');
          continue;
        }
        throw error;
      }
    }
  }

  function nextNotification(timeoutMs) {
    return new Promise((resolve) => {
      let timer = null;
      let settled = false;
      const finish = () => {
        if (settled) return;
        settled = true;
        if (timer !== null) clearTimeout(timer);
        if (pendingNotification === finish) pendingNotification = null;
        resolve();
      };
      pendingNotification = finish;
      timer = setTimeout(finish, timeoutMs);
    });
  }

  function clearUnlockWatchdog() {
    if (unlockWatchdog !== null) {
      clearTimeout(unlockWatchdog);
      unlockWatchdog = null;
    }
  }

  function armUnlockWatchdog() {
    clearUnlockWatchdog();
    if (unlockSucceeded) return;
    unlockWatchdog = setTimeout(() => {
      unlockWatchdog = null;
      if (unlockSucceeded) return;
      // Match QZ: give up on this attempt but allow a fresh challenge to be
      // answered, instead of locking the unlock out for the whole session.
      unlockAttempted = false;
      bike.lastError = 'The bike did not send telemetry after the unlock.';
      logEvent('No post-unlock traffic within 2.5 s. The bike likely rejected the activation; a new challenge will be answered.', 'error');
      broadcast({ type: 'status', status: status() });
    }, UNLOCK_WATCHDOG_MS);
  }

  function withTimeout(promise, ms, message) {
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(message)), ms);
      promise.then(
        (value) => { clearTimeout(timer); resolve(value); },
        (error) => { clearTimeout(timer); reject(error); },
      );
    });
  }

  function isPickerCancel(error) {
    return Boolean(error) && /cancel|chooser|no device selected|user denied/i.test(String(error.message || ''));
  }

  async function deviceFor(address) {
    if (pendingDevice && pendingDevice.id === address) return pendingDevice;
    if (knownDevices.has(address)) return knownDevices.get(address);
    if (navigator.bluetooth && navigator.bluetooth.getDevices) {
      const granted = await navigator.bluetooth.getDevices();
      const found = granted.find((device) => device.id === address);
      if (found) {
        knownDevices.set(found.id, found);
        return found;
      }
    }
    throw new Error('That bike is no longer available to this page. Scan again to pick it.');
  }

  async function scan() {
    if (!navigator.bluetooth) {
      throw new Error('This browser has no Web Bluetooth API. Use Chrome or Edge on Android, or a desktop with Bluetooth.');
    }
    if (!bike.connected) bike.state = 'scanning';
    logEvent('Opening the browser Bluetooth picker…');
    let device;
    try {
      // Only offer Echelon bikes: by advertised name, or by the service the
      // bike advertises (0bf669f0-…). The GATT service we connect to is
      // 0bf669f1-…, so it stays in optionalServices rather than the filter.
      device = await navigator.bluetooth.requestDevice({
        filters: [
          { namePrefix: 'ECH' },
          { services: [P.ADVERTISED_SERVICE_UUID] },
        ],
        optionalServices: [P.SERVICE_UUID],
      });
    } catch (error) {
      if (!bike.connected) bike.state = 'disconnected';
      if (isPickerCancel(error)) {
        throw new Error('Scan cancelled. If the picker listed nothing, wake the bike (a turn of the pedals) and scan again.');
      }
      throw error;
    }
    pendingDevice = device;
    knownDevices.set(device.id, device);
    if (!bike.connected) bike.state = 'disconnected';
    const name = device.name || '(unnamed Echelon device)';
    logEvent(`Selected ${name}. The picker is filtered to Echelon devices; Web Bluetooth exposes no RSSI or device list.`);
    return [{ name, address: device.id, rssi: null, service_uuids: [] }];
  }

  async function connect(address, name) {
    await ready;
    if (connecting) {
      throw new Error('A connection attempt is already running.');
    }
    if (!navigator.bluetooth) {
      throw new Error('This browser has no Web Bluetooth API. Use Chrome or Edge on Android, or a desktop with Bluetooth.');
    }
    connecting = true;
    try {
      return await runConnect(address, name);
    } finally {
      connecting = false;
    }
  }

  async function runConnect(address, name) {
    await disconnect(true);
    bike.state = 'connecting';
    bike.lastError = null;
    unlockAttempted = false;
    unlockSucceeded = false;
    sawTelemetry = false;
    notifiedCharacteristics.clear();
    bike.unlockSeen = false;
    if (recorder) recorder.resetForConnection();
    bike.deviceAddress = address;
    bike.deviceName = name || 'Echelon';
    bike.latest = emptyMetrics();
    logEvent(`Connecting to ${bike.deviceName} (${address})…`);

    const device = await deviceFor(address);
    gattDevice = device;

    try {
      server = await withTimeout(device.gatt.connect(), CONNECT_TIMEOUT_MS, 'BLE connection timed out');
      const service = await server.getPrimaryService(P.SERVICE_UUID).catch((error) => {
        throw new Error(
          `Expected QZ service ${P.SERVICE_UUID} not found (${error.message}). `
          + 'Web Bluetooth cannot list the bike\'s other services, so a different firmware protocol cannot be diagnosed from here.',
        );
      });
      writeChar = await service.getCharacteristic(P.WRITE_UUID);
      // QZ writes with response. Prefer it: a rejected packet surfaces as an
      // error instead of vanishing, and it paces the init sequence.
      writeMode = writeChar.properties.write ? 'with'
        : (writeChar.properties.writeWithoutResponse ? 'without' : null);
      if (!writeMode) throw new Error('The QZ write characteristic advertises no write support.');
      logEvent(`Using BLE writes ${writeMode === 'with' ? 'with' : 'without'} response.`);

      for (const uuid of P.NOTIFY_UUIDS) {
        const characteristic = await service.getCharacteristic(uuid);
        characteristic.addEventListener('characteristicvaluechanged', handleNotification);
        await characteristic.startNotifications();
      }
      device.addEventListener('gattserverdisconnected', handleDisconnected);
      bike.connected = true;
      logEvent('Subscribed to both QZ notification characteristics.');

      bike.state = 'initializing';
      for (const frame of P.initFrames()) {
        const started = performance.now();
        const notification = nextNotification(INIT_NOTIFICATION_TIMEOUT_MS);
        await writeFrame(frame);
        await notification;
        const elapsed = performance.now() - started;
        if (elapsed < MIN_INIT_GAP_MS) await sleep(MIN_INIT_GAP_MS - elapsed);
      }
      // QZ sends the ordinary activation frame only if a direct challenge was
      // not seen while the pre-activation initialization ran.
      if (!unlockAttempted) {
        await writeFrame(P.activationCommand());
        logEvent('No challenge observed during init; sent standard QZ activation frame.');
        armUnlockWatchdog();
      }

      bike.state = 'waiting_for_telemetry';
      bike.latest = { ...bike.latest, connected: true, state: bike.state };
      logEvent('Sent QZ initialization frames; waiting for challenge/telemetry.');
      startPolling();
      clearTimeout(telemetryWarning);
      telemetryWarning = setTimeout(() => {
        if (sawTelemetry || !bike.connected) return;
        logEvent(
          bike.unlockSeen
            ? 'No cadence frames yet: the bike answered the init but is only sending resistance. The unlock did not complete.'
            : 'No cadence frames yet: no F0 E0 challenge arrived. If the resistance value moves, the bike is awake but still locked.',
          'error',
        );
      }, TELEMETRY_WARNING_MS);
      try { localStorage.setItem(DEVICE_KEY, device.id); } catch (error) { /* private mode */ }
      broadcast({ type: 'status', status: status() });
      return status();
    } catch (error) {
      stopPolling();
      bike.lastError = error.message || String(error);
      bike.state = 'error';
      logEvent(`Connect/setup failed: ${bike.lastError}`, 'error');
      try { if (server && server.connected) server.disconnect(); } catch (ignored) { /* already gone */ }
      server = null;
      writeChar = null;
      bike.connected = false;
      throw error;
    }
  }

  function handleNotification(notifyEvent) {
    const characteristic = notifyEvent.target;
    if (characteristic && characteristic.uuid && !notifiedCharacteristics.has(characteristic.uuid)) {
      notifiedCharacteristics.add(characteristic.uuid);
      logEvent(`First notification on ${characteristic.uuid}.`);
    }
    // Release the init pacing wait before queueing the frame.
    if (pendingNotification) {
      const release = pendingNotification;
      pendingNotification = null;
      release();
    }
    const view = characteristic.value;
    const frame = Array.from(new Uint8Array(view.buffer, view.byteOffset, view.byteLength));    // Serialise frames so the recorder sees them in wire order even though
    // IndexedDB writes are asynchronous.
    frameQueue = frameQueue
      .then(() => processFrame(frame))
      .catch((error) => logEvent(`Frame handling failed: ${error.message || error}`, 'error'));
  }

  async function processFrame(frame) {
    const frameHex = hex(frame);
    logEvent(`BLE notification (${frame.length} bytes): ${frameHex}`, 'info', { frame_hex: frameHex });

    if (frame.length === 8 && frame[0] === 0xF0 && frame[1] === 0xE0) {
      bike.unlockSeen = true;
      if (!unlockAttempted) {
        unlockAttempted = true;
        let response = null;
        try {
          response = P.responseForChallenge(frame);
        } catch (error) {
          bike.lastError = error.message;
          logEvent(`Challenge did not match QZ codec: ${error.message}`, 'error');
        }
        if (response) {
          logEvent(`QZ challenge recognized (auth value ${response[4] >> 4}${response[4] & 0x0F}); sending response.`);
          await sendUnlock(response);
        }
      }
    }

    // QZ treats the F0 A5 01 0E A4 acknowledgement and 13-byte F0 D1 frames as
    // proof that the direct unlock took.
    const acknowledged = frame.length === 5 && frame[0] === 0xF0 && frame[1] === 0xA5;
    const telemetryFrame = frame.length === 13;
    if (telemetryFrame) sawTelemetry = true;
    if ((acknowledged || telemetryFrame) && !unlockSucceeded) {
      unlockSucceeded = true;
      clearUnlockWatchdog();
      logEvent('Echelon direct unlock confirmed by post-unlock traffic.');
    }

    const parsed = P.decodeTelemetry(frame);
    if (parsed) {
      const streaming = parsed.cadence_rpm !== undefined
        || parsed.resistance !== undefined
        || parsed.distance_km !== undefined;
      bike.latest = {
        ...bike.latest,
        ...parsed,
        timestamp: nowIso(),
        connected: bike.connected,
        state: streaming ? 'streaming' : bike.state,
        last_frame_hex: frameHex,
      };
      if (streaming) bike.state = 'streaming';
      if (recorder) {
        const outcome = await recorder.handle(parsed);
        if (outcome === 'started') {
          logEvent('Workout tracking started automatically.');
          broadcast({ type: 'workout', event: 'started', workout: recorder.summary() });
        }
      }
      broadcast({ type: 'telemetry', telemetry: { ...bike.latest } });
    }
    broadcast({ type: 'status', status: status() });
  }

  async function sendUnlock(response) {
    try {
      await writeFrame(response);
      logEvent(`Sent QZ direct challenge response: ${hex(response)}`);
      await sleep(500);
      if (!bike.connected) return;
      const activation = P.activationCommand();
      await writeFrame(activation);
      logEvent(`Sent QZ activation command: ${hex(activation)}`);
      armUnlockWatchdog();
    } catch (error) {
      bike.lastError = error.message;
      logEvent(`Unlock write failed: ${error.message}`, 'error');
    }
  }

  function startPolling() {
    stopPolling();
    pollCounter = 1;
    pollTimer = setInterval(() => {
      if (!bike.connected) return;
      const frame = P.pollCommand(pollCounter);
      pollCounter = (pollCounter % 255) + 1;
      writeFrame(frame).catch((error) => {
        bike.lastError = error.message;
        logEvent(`Keepalive poll failed: ${error.message}`, 'error');
      });
    }, POLL_INTERVAL_MS);
  }

  function stopPolling() {
    if (pollTimer !== null) {
      clearInterval(pollTimer);
      pollTimer = null;
    }
  }

  function handleDisconnected() {
    stopPolling();
    clearUnlockWatchdog();
    clearTimeout(telemetryWarning);
    bike.connected = false;
    server = null;
    writeChar = null;
    writeMode = null;
    finishWorkout().then(() => {
      bike.state = 'disconnected';
      bike.latest = { ...bike.latest, connected: false, state: 'disconnected' };
      logEvent('Bike disconnected.');
      broadcast({ type: 'status', status: status() });
    }).catch((error) => console.warn('Workout finalisation failed', error));
  }

  async function finishWorkout() {
    if (!recorder || !recorder.active) return null;
    const summary = await recorder.stop();
    if (!summary) return null;
    const minutes = Math.floor(summary.duration_seconds / 60);
    const seconds = String(summary.duration_seconds % 60).padStart(2, '0');
    logEvent(`Workout saved: ${minutes}m ${seconds}s · ${summary.distance_km.toFixed(2)} km · avg ${summary.avg_cadence || 0} rpm`);
    broadcast({ type: 'workout', event: 'saved', workout: summary });
    return summary;
  }

  async function disconnect(quiet = false) {
    stopPolling();
    clearUnlockWatchdog();
    clearTimeout(telemetryWarning);
    const activeServer = server;
    if (gattDevice) {
      try { gattDevice.removeEventListener('gattserverdisconnected', handleDisconnected); } catch (error) { /* ignore */ }
    }
    gattDevice = null;
    server = null;
    writeChar = null;
    writeMode = null;
    writeQueue = Promise.resolve();
    bike.connected = false;
    if (activeServer && activeServer.connected) {
      try { activeServer.disconnect(); } catch (error) { if (!quiet) logEvent(`Disconnect warning: ${error.message}`, 'error'); }
    }
    try {
      await finishWorkout();
    } catch (error) {
      console.warn('Workout finalisation failed', error);
    }
    bike.state = 'disconnected';
    bike.latest = { ...bike.latest, connected: false, state: 'disconnected' };
    if (!quiet) logEvent('Disconnected by request.');
    broadcast({ type: 'status', status: status() });
    return status();
  }

  async function startWorkout() {
    await ready;
    if (!recorder) return null;
    const summary = await recorder.start('manual');
    recorder.autoPaused = false;
    logEvent('Manual workout tracking started.');
    broadcast({ type: 'workout', event: 'started', workout: summary });
    broadcast({ type: 'status', status: status() });
    return summary;
  }

  async function stopWorkout() {
    await ready;
    if (!recorder) return null;
    recorder.autoPaused = true;
    const summary = await recorder.stop();
    if (summary) {
      const minutes = Math.floor(summary.duration_seconds / 60);
      const seconds = String(summary.duration_seconds % 60).padStart(2, '0');
      logEvent(`Workout stopped: ${minutes}m ${seconds}s · ${summary.distance_km.toFixed(2)} km · avg ${summary.avg_cadence || 0} rpm`);
    } else {
      logEvent('Workout stopped without enough data to save.');
    }
    broadcast({ type: 'workout', event: 'stopped', workout: summary });
    broadcast({ type: 'status', status: status() });
    return summary;
  }

  // ------------------------------------------------------------------- http
  function jsonResponse(data, code) {
    return new Response(JSON.stringify(data), {
      status: code || 200,
      headers: { 'content-type': 'application/json' },
    });
  }

  async function activeWorkoutPayload() {
    await ready;
    if (recorder && recorder.active) {
      return { active: true, workout: await recorder.liveSnapshot() };
    }
    const workout = await store.activeWorkout();
    return { active: workout !== null, workout };
  }

  async function exportCsvResponse() {
    await ready;
    const rows = await store.exportRows();
    return new Response(store.csv(rows), {
      status: 200,
      headers: {
        'content-type': 'text/csv',
        'content-disposition': 'attachment; filename="echelon-workouts.csv"',
      },
    });
  }

  function resolve(path, method) {
    if (method === 'GET' && path === '/status') return async () => jsonResponse(status());
    if (method === 'GET' && path === '/events') return async () => jsonResponse(bike.events.slice(-100));
    if (method === 'POST' && path === '/scan') return async () => jsonResponse({ devices: await scan() });
    if (method === 'POST' && path === '/connect') {
      return async (query, init) => {
        let body = {};
        try { body = init && init.body ? JSON.parse(init.body) : {}; } catch (error) { body = {}; }
        const address = String(body.address || '').trim();
        if (!address) return jsonResponse({ error: 'address is required' }, 400);
        try {
          return jsonResponse(await connect(address, body.name || 'Echelon'));
        } catch (error) {
          return jsonResponse({ error: error.message || String(error), status: status() }, 500);
        }
      };
    }
    if (method === 'POST' && path === '/disconnect') return async () => jsonResponse(await disconnect());
    if (method === 'GET' && path === '/api/stats') {
      return async (query) => {
        await ready;
        const days = Number(query.get('days')) || 30;
        return jsonResponse(await store.stats(days));
      };
    }
    if (method === 'GET' && path === '/api/workouts') {
      return async (query) => {
        await ready;
        const limit = Number(query.get('limit')) || 50;
        const offset = Number(query.get('offset')) || 0;
        return jsonResponse(await store.listWorkouts(limit, offset));
      };
    }
    if (method === 'GET' && path === '/api/workout/active') return async () => jsonResponse(await activeWorkoutPayload());
    if (method === 'POST' && path === '/api/workout/start') {
      return async () => {
        const workout = await startWorkout();
        return jsonResponse({ ok: workout !== null, workout });
      };
    }
    if (method === 'POST' && path === '/api/workout/stop') {
      return async () => jsonResponse({ ok: true, workout: await stopWorkout() });
    }
    if (method === 'GET' && path === '/api/export.csv') return exportCsvResponse;
    const workoutMatch = path.match(/^\/api\/workouts\/(\d+)$/);
    if (workoutMatch && method === 'GET') {
      return async () => {
        await ready;
        const workout = await store.getWorkout(Number(workoutMatch[1]));
        if (!workout) return jsonResponse({ error: 'workout not found' }, 404);
        return jsonResponse(workout);
      };
    }
    if (workoutMatch && method === 'DELETE') {
      return async () => {
        await ready;
        const id = Number(workoutMatch[1]);
        if (recorder && recorder.workoutId === id) {
          return jsonResponse({ error: 'Cannot delete the workout that is currently being recorded.' }, 409);
        }
        if (!(await store.deleteWorkout(id))) return jsonResponse({ error: 'workout not found' }, 404);
        broadcast({ type: 'workout', event: 'deleted', workout_id: id });
        return jsonResponse({ ok: true, id });
      };
    }
    return null;
  }

  window.fetch = function (input, init) {
    const url = typeof input === 'string' ? input : (input && input.url) || '';
    if (url.charAt(0) !== '/' || url.indexOf('//') === 0) return nativeFetch(input, init);
    const split = url.indexOf('?');
    const path = split === -1 ? url : url.slice(0, split);
    const query = new URLSearchParams(split === -1 ? '' : url.slice(split));
    const method = String((init && init.method) || 'GET').toUpperCase();
    const handler = resolve(path, method);
    if (!handler) return nativeFetch(input, init);
    return Promise.resolve()
      .then(() => handler(query, init))
      .catch((error) => jsonResponse({ error: error.message || String(error) }, 500));
  };

  // -------------------------------------------------------------- websocket
  class DashboardSocket {
    constructor() {
      this.listeners = new Map();
      this.closed = false;
      this.readyState = 1;
      bike.subscribers.add(this);
      setTimeout(() => {
        if (this.closed) return;
        this.emit('open');
        this.deliver(JSON.stringify({ type: 'status', status: status() }));
        this.deliver(JSON.stringify({ type: 'telemetry', telemetry: { ...bike.latest } }));
      }, 0);
    }

    addEventListener(type, handler) {
      if (!this.listeners.has(type)) this.listeners.set(type, []);
      this.listeners.get(type).push(handler);
    }

    removeEventListener(type, handler) {
      const handlers = this.listeners.get(type);
      if (handlers) this.listeners.set(type, handlers.filter((item) => item !== handler));
    }

    emit(type) {
      const event = new Event(type);
      (this.listeners.get(type) || []).slice().forEach((handler) => {
        try { handler(event); } catch (error) { console.error(error); }
      });
    }

    deliver(text) {
      if (this.closed) return;
      const event = new MessageEvent('message', { data: text });
      (this.listeners.get('message') || []).slice().forEach((handler) => {
        try { handler(event); } catch (error) { console.error(error); }
      });
    }

    send() { /* the in-page transport needs no client keepalive */ }

    close() {
      if (this.closed) return;
      this.closed = true;
      this.readyState = 3;
      bike.subscribers.delete(this);
      this.emit('close');
    }
  }

  window.WebSocket = function (url, protocols) {
    if (String(url).indexOf('/ws/telemetry') === -1) return new NativeWebSocket(url, protocols);
    return new DashboardSocket();
  };
  window.WebSocket.prototype = NativeWebSocket.prototype;

  // ------------------------------------------------------------- dashboard
  async function downloadCsv() {
    try {
      const response = await exportCsvResponse();
      const blob = await response.blob();
      const url = URL.createObjectURL(blob);
      const link = document.createElement('a');
      link.href = url;
      link.download = 'echelon-workouts.csv';
      document.body.appendChild(link);
      link.click();
      link.remove();
      setTimeout(() => URL.revokeObjectURL(url), 1000);
    } catch (error) {
      console.warn('Export failed', error);
    }
  }

  // "#detailExport" is a plain anchor, so it would navigate instead of using
  // the fetch shim. Intercept it and build the download in place.
  document.addEventListener('click', (clickEvent) => {
    const anchor = clickEvent.target && clickEvent.target.closest ? clickEvent.target.closest('a[href]') : null;
    if (!anchor) return;
    const href = String(anchor.getAttribute('href') || '').split('?')[0];
    if (href !== '/api/export.csv') return;
    clickEvent.preventDefault();
    downloadCsv();
  }, true);

  document.addEventListener('visibilitychange', () => {
    if (!document.hidden || !bike.connected) return;
    logEvent('Page hidden: the browser may throttle the keepalive poll and drop the bike.', 'error');
  });

  document.addEventListener('DOMContentLoaded', () => {
    const hint = document.getElementById('dbHint');
    if (hint) hint.textContent = 'History: this browser (IndexedDB)';
    const foot = document.querySelector('.page-foot span:first-child');
    if (foot) foot.textContent = 'Runs in this browser · no agent needed';

    if (!navigator.bluetooth) {
      logEvent('This browser has no Web Bluetooth. Open this page in Chrome or Edge on Android.', 'error');
      const sub = document.getElementById('deviceSub');
      if (sub) {
        let fallback = 'aws/';
        try { fallback = new URL('aws/', location.href).href; } catch (error) { /* keep the relative path */ }
        sub.textContent = `Web Bluetooth needs Chrome or Edge on Android (iOS has no support). The AWS agent build is at ${fallback}`;
        sub.title = '';
      }
    }

    // A granted device can reconnect without showing the picker again.
    try {
      const remembered = localStorage.getItem(DEVICE_KEY);
      if (remembered && navigator.bluetooth && navigator.bluetooth.getDevices) {
        navigator.bluetooth.getDevices().then((devices) => {
          const device = devices.find((item) => item.id === remembered);
          if (!device) return;
          knownDevices.set(device.id, device);
          const select = document.getElementById('deviceSelect');
          if (!select || select.options.length > 1) return;
          select.innerHTML = '';
          const option = document.createElement('option');
          option.value = device.id;
          option.dataset.name = device.name || 'Echelon';
          option.textContent = `${device.name || 'Echelon'} · remembered`;
          select.appendChild(option);
          select.dispatchEvent(new Event('change'));
        }).catch(() => { /* permission memory is optional */ });
      }
    } catch (error) { /* localStorage unavailable */ }
  });

  window.EchelonWebBT = {
    scan,
    connect,
    disconnect,
    status,
    ready: () => ready,
  };
})();
