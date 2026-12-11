#!/usr/bin/env node
/*
 * Node harness for tests/test_webbt_parity.py.
 *
 * Reads one JSON request from stdin and writes one JSON result to stdout so
 * the Python implementations in protocol.py / storage.py can be compared
 * against the browser ports. No dependencies, no test framework.
 *
 *   {"op": "protocol", "challenges": [...], "polls": [...], "frames": [...]}
 *   {"op": "record",   "base_ms": 0, "start": "manual", "steps": [{"at": 0, "metrics": {...}}]}
 *   {"op": "fixtures", "days": 30, "workouts": [{...}]}
 */
'use strict';

const protocol = require('./webbt-protocol.js');
const storeLib = require('./webbt-store.js');

function toHex(bytes) {
  return Array.from(bytes)
    .map((byte) => (byte & 0xFF).toString(16).padStart(2, '0').toUpperCase())
    .join(' ');
}

function fromHex(text) {
  const clean = String(text).replace(/\s+/g, '');
  const bytes = [];
  for (let i = 0; i < clean.length; i += 2) bytes.push(parseInt(clean.slice(i, i + 2), 16));
  return bytes;
}

function runProtocol(payload) {
  return {
    init: protocol.initFrames().map(toHex),
    activation: toHex(protocol.activationCommand()),
    polls: (payload.polls || []).map((counter) => toHex(protocol.pollCommand(counter))),
    responses: (payload.challenges || []).map((challenge) => {
      try {
        return { ok: true, hex: toHex(protocol.responseForChallenge(fromHex(challenge))) };
      } catch (error) {
        return { ok: false, error: error.message };
      }
    }),
    decode: (payload.frames || []).map((frame) => protocol.decodeTelemetry(fromHex(frame))),
  };
}

async function runRecord(payload) {
  const store = storeLib.createStore(storeLib.memoryBackend());
  const baseMs = payload.base_ms;
  let clockValue = 0;
  const recorder = storeLib.createRecorder(store, {
    now: () => baseMs + Math.round(clockValue * 1000),
    clock: () => clockValue,
  });
  // Recording only ever starts explicitly; the harness asks for it.
  if (payload.start) await recorder.start(payload.start);
  const events = [];
  for (const step of payload.steps || []) {
    clockValue = step.at;
    const outcome = await recorder.handle(step.metrics);
    if (outcome) events.push({ at: step.at, outcome });
  }
  const summary = await recorder.stop();
  return {
    summary,
    events,
    workouts: (await store.listWorkouts(100, 0)).workouts,
    stats: await store.stats(30),
    csv: store.csv(await store.exportRows()),
  };
}

async function runFixtures(payload) {
  const store = storeLib.createStore(storeLib.memoryBackend());
  for (const workout of payload.workouts || []) {
    const id = await store.createWorkout(workout.started_ms, workout.source || 'auto');
    if (workout.fields) await store.updateWorkout(id, workout.fields);
    if (workout.samples && workout.samples.length) await store.appendSamples(id, workout.samples);
  }
  return {
    stats: await store.stats(payload.days || 30),
    list: await store.listWorkouts(500, 0),
    csv: store.csv(await store.exportRows()),
  };
}

function main() {
  const chunks = [];
  process.stdin.on('data', (chunk) => chunks.push(chunk));
  process.stdin.on('end', async () => {
    let payload;
    try {
      payload = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    } catch (error) {
      process.stdout.write(JSON.stringify({ error: `bad request: ${error.message}` }));
      process.exitCode = 1;
      return;
    }
    try {
      let result;
      if (payload.op === 'protocol') result = runProtocol(payload);
      else if (payload.op === 'record') result = await runRecord(payload);
      else if (payload.op === 'fixtures') result = await runFixtures(payload);
      else throw new Error(`unknown op: ${payload.op}`);
      process.stdout.write(JSON.stringify(result));
    } catch (error) {
      process.stdout.write(JSON.stringify({ error: String(error && error.message ? error.message : error) }));
      process.exitCode = 1;
    }
  });
}

main();
