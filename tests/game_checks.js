#!/usr/bin/env node
/*
 * Rule checks for static/game-engine.js, run by tests/test_game.py.
 * Prints one JSON object: { ok, checks: [{ name, ok, detail }] }.
 */
'use strict';

const engine = require('../static/game-engine.js');
const {
  LANES, LANE_COUNT, DURATIONS, LIVES, MAX_MULTIPLIER, ORBS_PER_MULTIPLIER,
  SURGE_SECONDS, SURGE_SPEED_FACTOR, SURGE_SCORE_FACTOR, SLOW_FACTOR,
  OBSTACLE_CLEAR_Z, SPAWN_DISTANCE, ORB_POINTS,
  createRng, speedForCadence, speedKph, multiplierForChain, chargeRate,
  createState, steer, autoSteer, step, effectiveSpeed, summary,
} = engine;

const checks = [];
function check(name, condition, detail) {
  checks.push({ name, ok: Boolean(condition), detail: condition ? undefined : detail });
}
const approx = (value, want, tolerance) => Math.abs(value - want) <= tolerance;
const dt = 1 / 60;

function isolate(state) {
  state.nextSpawnAt = 1e9;
  state.objects.length = 0;
  return state;
}

function put(state, type, lane, dz) {
  const object = {
    id: state.nextObjectId++,
    type,
    lane,
    dz,
    resolved: false,
    taken: false,
  };
  state.objects.push(object);
  return object;
}

function run(state, seconds, telemetry, collect) {
  const events = [];
  const steps = Math.round(seconds / dt);
  for (let index = 0; index < steps && state.phase === 'running'; index += 1) {
    const input = typeof telemetry === 'function' ? telemetry(state, index) : telemetry;
    const stepEvents = step(state, dt, input);
    for (const event of stepEvents) events.push(event);
    if (collect) collect(state, index, stepEvents);
  }
  return events;
}

function stepUntil(state, predicate, maxSteps, telemetry) {
  const events = [];
  for (let index = 0; index < maxSteps && state.phase === 'running'; index += 1) {
    const input = typeof telemetry === 'function' ? telemetry(state, index) : telemetry;
    const stepEvents = step(state, dt, input);
    for (const event of stepEvents) events.push(event);
    if (predicate(state, stepEvents)) break;
  }
  return events;
}

/* --------------------------------------------------------------- constants */
check('three lanes are defined', LANE_COUNT === 3 && LANES.length === 3, LANES);
check('lanes are symmetric around the centre', LANES[1] === 0 && LANES[0] === -LANES[2], LANES);
check('run lengths are 60, 90 and 120 seconds', DURATIONS.join(',') === '60,90,120', DURATIONS);
check('three lives and at most a x5 multiplier',
  LIVES === 3 && MAX_MULTIPLIER === 5 && ORBS_PER_MULTIPLIER === 4,
  { LIVES, MAX_MULTIPLIER, ORBS_PER_MULTIPLIER });
check('surge lasts six seconds',
  SURGE_SECONDS === 6 && SURGE_SPEED_FACTOR > 1 && SURGE_SCORE_FACTOR === 2, SURGE_SECONDS);

/* ---------------------------------------------------------- pure helpers */
const rngA = createRng(42);
const rngB = createRng(42);
const sequenceA = Array.from({ length: 8 }, () => rngA());
const sequenceB = Array.from({ length: 8 }, () => rngB());
check('seeded RNG is deterministic',
  sequenceA.every((value, index) => value === sequenceB[index]), { sequenceA, sequenceB });
check('seeded RNG stays in [0, 1)', sequenceA.every((value) => value >= 0 && value < 1), sequenceA);
const sequenceC = Array.from({ length: 8 }, () => createRng(43)());
check('different seeds produce different streams',
  sequenceA.some((value, index) => value !== sequenceC[index]));

check('cadence zero means no speed', speedForCadence(0) === 0 && speedForCadence(null) === 0);
check('cadence maps linearly to speed', approx(speedForCadence(50), 8, 1e-9)
  && approx(speedForCadence(100), 16, 1e-9), [speedForCadence(50), speedForCadence(100)]);
check('cadence speed has an upper bound',
  speedForCadence(500) <= 30 && speedForCadence(500) === speedForCadence(500)
  && Number.isFinite(speedForCadence(500)), speedForCadence(500));
check('speed in km/h is 3.6 times world speed', approx(speedKph(10), 36, 1e-9)
  && speedKph(-5) === 0 && speedKph(null) === 0);

check('multiplier grows every four cores and caps at x5',
  multiplierForChain(0) === 1 && multiplierForChain(3) === 1
  && multiplierForChain(4) === 2 && multiplierForChain(8) === 3
  && multiplierForChain(12) === 4 && multiplierForChain(16) === 5
  && multiplierForChain(40) === 5 && multiplierForChain(400) === 5,
  [0, 3, 4, 8, 12, 16, 40].map(multiplierForChain));

check('surge does not charge without cadence', chargeRate(0, 20) === 0 && chargeRate(null, 20) === 0);
check('more resistance charges surge faster',
  chargeRate(100, 20) > chargeRate(100, 5) && chargeRate(100, 5) > 0,
  [chargeRate(100, 5), chargeRate(100, 20)]);
check('more cadence charges surge faster',
  chargeRate(110, 15) > chargeRate(60, 15) && chargeRate(60, 15) > 0,
  [chargeRate(60, 15), chargeRate(110, 15)]);
check('surge charge handles odd inputs',
  Number.isFinite(chargeRate('80', '10')) && chargeRate(100, -4) > 0
  && chargeRate(100, 999) >= chargeRate(100, 32), chargeRate(100, 999));

/* ---------------------------------------------------------- state creation */
const initial = createState({ duration: 60, seed: 7 });
check('new run starts on the centre lane with full lives',
  initial.phase === 'running' && initial.lane === 1 && initial.lives === LIVES
  && initial.timeLeft === 60 && initial.duration === 60,
  { phase: initial.phase, lane: initial.lane, lives: initial.lives, timeLeft: initial.timeLeft });
check('new run starts empty',
  initial.score === 0 && initial.distance === 0 && initial.speed === 0
  && initial.chain === 0 && initial.multiplier === 1 && initial.objects.length === 0
  && initial.surges === 0 && initial.pickups === 0 && initial.crashes === 0);
check('run lengths clamp to a sane range',
  createState({ duration: 1 }).duration === 15
  && createState({ duration: 9999 }).duration === 600
  && createState({ duration: 'nope' }).duration === 60
  && createState({ duration: 90.4 }).duration === 90,
  [createState({ duration: 1 }).duration, createState({ duration: 9999 }).duration]);
for (const seconds of DURATIONS) {
  const state = createState({ duration: seconds, seed: 1 });
  check(`offered length ${seconds}s is accepted unchanged`,
    state.duration === seconds && state.timeLeft === seconds);
}

/* --------------------------------------------------------------- steering */
const steering = createState({ duration: 60, seed: 1 });
check('steering moves one lane', steer(steering, 'left') === true && steering.lane === 0);
check('steering cannot leave the road', steer(steering, 'left') === false && steering.lane === 0);
check('steering accepts numeric direction', steer(steering, 1) === true && steering.lane === 1);
check('steering right reaches the outside lane', steer(steering, 'right') === true && steering.lane === 2);
check('steering right at the edge does nothing', steer(steering, 'right') === false && steering.lane === 2);
check('unknown steering input does nothing', steer(steering, 'up') === false && steer(steering, 0) === false);
check('steering works in both directions from the centre',
  steering.lane === 2 && steer(steering, -1) === true && steering.lane === 1);

/* ------------------------------------------------------ cadence and speed */
{
  const state = isolate(createState({ duration: 60, seed: 3 }));
  step(state, 2, { cadence_rpm: 90, resistance: 10 });
  check('time advances by dt clamped to 0.25s', approx(state.timeLeft, 59.75, 1e-9), state.timeLeft);
  run(state, 2, { cadence_rpm: 90, resistance: 10 });
  check('constant cadence reaches its target speed',
    approx(state.targetSpeed, speedForCadence(90), 1e-9) && approx(state.speed, speedForCadence(90), 0.05),
    { target: state.targetSpeed, speed: state.speed });
  check('riding accumulates distance, score and top speed',
    state.distance > 25 && state.score > state.distance * 2 && state.topSpeed > 13,
    { distance: state.distance, score: state.score, topSpeed: state.topSpeed });
  check('cadence and resistance telemetry is retained',
    state.cadence === 90 && state.resistance === 10, { cadence: state.cadence, resistance: state.resistance });
  check('summary reports average speed over elapsed time',
    approx(summary(state).avgSpeedKph, (state.distance / (state.duration - state.timeLeft)) * 3.6, 1e-6),
    summary(state));

  const distanceBefore = state.distance;
  run(state, 15, { cadence_rpm: 0, resistance: 0 });
  check('stopping pedalling coasts to a halt',
    state.speed < 0.01 && state.targetSpeed === 0
    && state.distance - distanceBefore < 12, { speed: state.speed, coasted: state.distance - distanceBefore });
}

{
  const state = createState({ duration: 60, seed: 4 });
  const frozenTime = state.timeLeft;
  check('negative and zero dt are ignored',
    step(state, 0).length === 0 && step(state, -1).length === 0 && state.timeLeft === frozenTime);
  step(state, 5, { cadence_rpm: 100, resistance: 12 });
  check('oversized dt is clamped to 0.25s', approx(state.timeLeft, 59.75, 1e-9), state.timeLeft);
  check('state stays finite after odd telemetry', (() => {
    const odd = isolate(createState({ duration: 60, seed: 5 }));
    step(odd, dt, null);
    step(odd, dt, {});
    step(odd, dt, { cadence_rpm: 'abc', resistance: 'xyz' });
    step(odd, dt, { cadence_rpm: -20, resistance: -4 });
    return Number.isFinite(odd.speed) && Number.isFinite(odd.distance) && Number.isFinite(odd.score)
      && odd.cadence === 0 && odd.resistance === 0;
  })());
  check('telemetry resistance clamps to the bike range', (() => {
    const high = isolate(createState({ duration: 60, seed: 6 }));
    step(high, dt, { cadence_rpm: 80, resistance: 99 });
    const low = isolate(createState({ duration: 60, seed: 6 }));
    step(low, dt, { cadence_rpm: 80, resistance: -3 });
    return high.resistance === 32 && low.resistance === 0;
  })());
}

/* --------------------------------------------------------------- pickups */
{
  const state = isolate(createState({ duration: 60, seed: 11 }));
  state.lane = 0;
  state.speed = 10;
  const scoreStart = state.score;
  const orbEvents = [];
  for (let index = 0; index < 20; index += 1) {
    put(state, 'orb', 0, 0.8);
    orbEvents.push(...step(state, 0.05, { cadence_rpm: 90, resistance: 10 }));
  }
  const taken = orbEvents.filter((event) => event.type === 'orb');
  check('twenty cores in the player lane all count',
    taken.length === 20 && state.pickups === 20 && state.bestChain === 20,
    { events: taken.length, pickups: state.pickups, bestChain: state.bestChain });
  check('chain raises the multiplier at each fourth core',
    taken[3].multiplier === 2 && taken[7].multiplier === 3 && taken[11].multiplier === 4
    && taken[15].multiplier === 5 && taken[19].multiplier === 5,
    [3, 7, 11, 15, 19].map((index) => taken[index].multiplier));
  check('core points follow the multiplier',
    taken.slice(0, 3).every((event) => event.value === ORB_POINTS)
    && taken.slice(3, 7).every((event) => event.value === ORB_POINTS * 2)
    && taken.slice(7, 11).every((event) => event.value === ORB_POINTS * 3)
    && taken.slice(11, 15).every((event) => event.value === ORB_POINTS * 4)
    && taken.slice(15).every((event) => event.value === ORB_POINTS * 5),
    taken.map((event) => event.value));
  check('multiplier state tracks the chain',
    state.chain === 20 && state.multiplier === MAX_MULTIPLIER && state.maxMultiplier === MAX_MULTIPLIER
    && state.score > scoreStart, { chain: state.chain, multiplier: state.multiplier });
  check('orb events carry the lane and streak',
    taken[0].lane === 0 && taken[0].chain === 1 && taken[3].chain === 4 && taken[0].surge === false,
    taken[0]);
}
{
  const state = isolate(createState({ duration: 60, seed: 12 }));
  state.lane = 0;
  state.speed = 10;
  put(state, 'orb', 2, 0.8);
  const events = step(state, 0.05, { cadence_rpm: 90, resistance: 10 });
  check('a core in another lane is not collected',
    !events.some((event) => event.type === 'orb') && state.pickups === 0 && state.chain === 0
    && state.objects[0].resolved === true, state.objects[0]);
  run(state, 2, { cadence_rpm: 90, resistance: 10 });
  check('passed objects are pruned', state.objects.length === 0, state.objects);
}

/* ------------------------------------------------------ barriers and lives */
{
  const state = isolate(createState({ duration: 60, seed: 21 }));
  state.lane = 0;
  state.speed = 10;
  put(state, 'barrier', 2, 0.8);
  let events = step(state, 0.05, { cadence_rpm: 90, resistance: 10 });
  check('a barrier in another lane is harmless',
    !events.some((event) => event.type === 'hit') && state.lives === LIVES && state.crashes === 0);

  put(state, 'orb', 0, 0.8);
  step(state, 0.05, { cadence_rpm: 90, resistance: 10 });
  state.chain = 9;
  state.multiplier = multiplierForChain(9);
  put(state, 'barrier', 0, 0.8);
  events = step(state, 0.05, { cadence_rpm: 90, resistance: 10 });
  const hit = events.find((event) => event.type === 'hit');
  check('hitting a barrier costs a life and reports it',
    Boolean(hit) && hit.lives === LIVES - 1 && state.lives === 2 && state.crashes === 1, { hit, lives: state.lives });
  check('a hit resets the chain and multiplier',
    state.chain === 0 && state.multiplier === 1 && state.bestChain >= 1,
    { chain: state.chain, multiplier: state.multiplier, bestChain: state.bestChain });
  check('a hit slows the rider and grants a mercy window',
    state.slowTimer > 0 && state.invuln > 0 && approx(effectiveSpeed(state), state.speed * SLOW_FACTOR, 1e-9),
    { slowTimer: state.slowTimer, invuln: state.invuln, speed: state.speed, effective: effectiveSpeed(state) });

  // A barrier during the mercy window shatters instead of costing another life.
  put(state, 'barrier', 0, 0.62);
  events = step(state, 0.05, { cadence_rpm: 90, resistance: 10 });
  const smash = events.find((event) => event.type === 'smash');
  check('a barrier inside the mercy window is smashed',
    Boolean(smash) && smash.surge === false && state.lives === 2 && state.crashes === 1,
    { smash, lives: state.lives, crashes: state.crashes });

  run(state, 1.6, { cadence_rpm: 90, resistance: 10 });
  check('mercy window and slow-down expire',
    state.invuln === 0 && state.slowTimer === 0 && state.lives === 2,
    { invuln: state.invuln, slowTimer: state.slowTimer });

  put(state, 'barrier', 0, 1.1);
  events = stepUntil(state, (snapshot, stepEvents) => stepEvents.some((event) => event.type === 'hit'), 30,
    { cadence_rpm: 90, resistance: 10 });
  check('a clean hit after the window costs the second life',
    state.lives === 1 && state.crashes === 2 && events.some((event) => event.type === 'hit' && event.lives === 1),
    { lives: state.lives, crashes: state.crashes });

  run(state, 1.6, { cadence_rpm: 90, resistance: 10 });
  put(state, 'barrier', 0, 1.1);
  events = stepUntil(state, (snapshot) => snapshot.phase === 'finished', 30, { cadence_rpm: 90, resistance: 10 });
  check('the third hit ends the run as a wipe-out',
    state.lives === 0 && state.crashes === 3 && state.phase === 'finished' && state.finishReason === 'wiped_out',
    { lives: state.lives, crashes: state.crashes, phase: state.phase, reason: state.finishReason });
  const finish = events.find((event) => event.type === 'finish');
  check('wipe-out emits one finish event marked incomplete',
    Boolean(finish) && finish.reason === 'wiped_out' && finish.summary.completed === false
    && finish.summary.lives === 0 && events.filter((event) => event.type === 'finish').length === 1,
    finish);
  const frozen = JSON.stringify(summary(state));
  check('finished runs ignore further steps', step(state, dt, { cadence_rpm: 120, resistance: 20 }).length === 0
    && JSON.stringify(summary(state)) === frozen);
  check('finished runs cannot steer', steer(state, 'left') === false && state.lane === 0);
}

/* ---------------------------------------------------------------- surge */
{
  const state = isolate(createState({ duration: 60, seed: 31 }));
  state.lives = 99;
  state.speed = 15;
  const events = stepUntil(
    state,
    (snapshot, stepEvents) => stepEvents.some((event) => event.type === 'surge'),
    60 * 60,
    { cadence_rpm: 110, resistance: 20 },
  );
  const surge = events.find((event) => event.type === 'surge');
  check('hard spinning and resistance charge a surge',
    Boolean(surge) && surge.seconds === SURGE_SECONDS && state.surges === 1,
    { surge, surges: state.surges, charge: state.charge });
  check('surge starts empty and shields for its full duration',
    surge && state.charge === 0 && state.surgeTime > SURGE_SECONDS - 2 * dt
    && state.invuln >= state.surgeTime && state.surgeTime <= SURGE_SECONDS,
    { charge: state.charge, surgeTime: state.surgeTime, invuln: state.invuln });
  const expectedSurgeSpeed = state.speed * SURGE_SPEED_FACTOR;
  check('surge makes the rider faster',
    approx(effectiveSpeed(state), expectedSurgeSpeed, 1e-9), { effective: effectiveSpeed(state), expected: expectedSurgeSpeed });

  // Charge must not refill while a surge is active.
  run(state, 0.3, { cadence_rpm: 110, resistance: 20 });
  check('surge does not recharge itself while active', state.charge === 0 && state.surgeTime > 0,
    { charge: state.charge, surgeTime: state.surgeTime });

  state.lane = 1;
  put(state, 'orb', 1, 0.9);
  let stepEvents = step(state, 0.05, { cadence_rpm: 110, resistance: 20 });
  const orb = stepEvents.find((event) => event.type === 'orb');
  check('cores score double during surge',
    Boolean(orb) && orb.surge === true && orb.value === ORB_POINTS * state.multiplier * SURGE_SCORE_FACTOR,
    { orb, multiplier: state.multiplier });

  put(state, 'barrier', 1, 0.9);
  stepEvents = step(state, 0.05, { cadence_rpm: 110, resistance: 20 });
  const smash = stepEvents.find((event) => event.type === 'smash');
  check('surge smashes barriers without losing a life',
    Boolean(smash) && smash.surge === true && state.lives === 99 && state.crashes === 0,
    { smash, lives: state.lives, crashes: state.crashes });

  const tail = run(state, SURGE_SECONDS + 0.5, { cadence_rpm: 110, resistance: 20 });
  check('surge ends after six seconds',
    state.surgeTime === 0 && tail.some((event) => event.type === 'surgeEnd'),
    { surgeTime: state.surgeTime, tail: tail.map((event) => event.type) });
  check('surge does not leave a lasting shield',
    state.invuln <= 0.2, { invuln: state.invuln });
  run(state, 0.5, { cadence_rpm: 110, resistance: 20 });
  check('the surge meter starts refilling after the surge', state.charge > 0 && state.surgeTime === 0,
    { charge: state.charge });

  const slow = isolate(createState({ duration: 60, seed: 32 }));
  slow.slowTimer = 1;
  step(slow, dt, { cadence_rpm: 110, resistance: 20 });
  check('the surge meter does not fill while slowed', slow.charge === 0, slow.charge);
}

/* ------------------------------------------------------- timer and finish */
{
  const state = isolate(createState({ duration: 15, seed: 41 }));
  const events = run(state, 20, { cadence_rpm: 80, resistance: 10 });
  const finishes = events.filter((event) => event.type === 'finish');
  const sum = summary(state);
  check('the run ends when the clock reaches zero',
    state.phase === 'finished' && state.finishReason === 'time' && state.timeLeft === 0,
    { phase: state.phase, reason: state.finishReason, timeLeft: state.timeLeft });
  check('timer expiry emits exactly one finish event',
    finishes.length === 1 && finishes[0].reason === 'time' && finishes[0].summary.completed === true,
    finishes);
  check('finished summary reports elapsed time, distance and speeds',
    sum.completed === true && approx(sum.elapsed, 15, 0.05) && sum.distance > 100
    && sum.score > 0 && sum.avgSpeedKph > 20 && sum.topSpeedKph >= sum.avgSpeedKph
    && sum.duration === 15 && sum.crashes === 0 && sum.pickups === 0,
    sum);
  check('timer never goes negative', (() => {
    const quick = isolate(createState({ duration: 15, seed: 42 }));
    run(quick, 30, { cadence_rpm: 60, resistance: 10 });
    return quick.timeLeft === 0 && quick.phase === 'finished';
  })());
}

/* -------------------------------------------------------------- spawning */
{
  const state = createState({ duration: 600, seed: 123 });
  state.lives = 999;
  const seen = new Set();
  const groups = [];
  let previousSpeed = 0;
  run(state, 110, { cadence_rpm: 110, resistance: 12 }, (snapshot) => {
    const fresh = [];
    for (const object of snapshot.objects) {
      if (!seen.has(object.id)) {
        seen.add(object.id);
        fresh.push({ id: object.id, type: object.type, lane: object.lane, dz: object.dz });
      }
    }
    if (fresh.length) groups.push({ at: snapshot.distance, items: fresh });
    previousSpeed = snapshot.speed;
  });
  const rows = groups.map((group) => {
    const barriers = group.items.filter((item) => item.type === 'barrier');
    const orbs = group.items.filter((item) => item.type === 'orb');
    return {
      at: group.at,
      barriers: barriers.length,
      barrierLanes: barriers.map((item) => item.lane),
      orbs: orbs.length,
    };
  });
  check('spawner produces plenty of rows',
    rows.length > 60 && rows.every((row) => row.barriers > 0 || row.orbs > 0),
    { rows: rows.length, speed: previousSpeed });
  check('no spawn row ever blocks all three lanes',
    rows.every((row) => row.barriers <= 2 && new Set(row.barrierLanes).size === row.barriers
      && row.barrierLanes.every((lane) => lane >= 0 && lane < LANE_COUNT)),
    rows.filter((row) => row.barriers > 2 || new Set(row.barrierLanes).size !== row.barriers).slice(0, 3));
  check('spawner mixes single barriers, double barriers and cores',
    rows.some((row) => row.barriers === 1) && rows.some((row) => row.barriers === 2)
    && rows.some((row) => row.orbs > 0),
    {
      single: rows.filter((row) => row.barriers === 1).length,
      double: rows.filter((row) => row.barriers === 2).length,
      withOrbs: rows.filter((row) => row.orbs > 0).length,
    });
  check('all spawned objects are legal lane objects near the spawn distance',
    groups.every((group) => group.items.every((item) => (
      (item.type === 'orb' || item.type === 'barrier')
      && item.lane >= 0 && item.lane < LANE_COUNT
      && item.dz > SPAWN_DISTANCE - 5 && item.dz <= SPAWN_DISTANCE + 15
      && Number.isFinite(item.dz)))),
    groups[0]);
  check('openings stay fair before the run gets going',
    rows.filter((row) => row.at < 80).every((row) => row.barriers <= 1),
    rows.filter((row) => row.at < 80));
  check('at least one barrier or core crosses the player when fast',
    state.objects.some((object) => object.dz <= OBSTACLE_CLEAR_Z && object.resolved) || seen.size > 80,
    { objects: state.objects.length, spawned: seen.size });
}

/* -------------------------------------------------------- auto-steer */
{
  const state = isolate(createState({ duration: 60, seed: 51, autoSteer: true }));
  const idleBefore = state.lane;
  check('auto-steer waits for the rider to move', autoSteer(state) === false && state.lane === idleBefore);

  state.speed = 10;
  state.lane = 1;
  put(state, 'barrier', 1, 10);
  put(state, 'orb', 0, 10);
  const moved = autoSteer(state);
  check('auto-steer leaves a blocked lane and prefers a safe core lane',
    moved === true && state.lane === 0, { lane: state.lane });
  check('auto-steer ignored once the run is finished', (() => {
    const done = isolate(createState({ duration: 60, seed: 52, autoSteer: true }));
    done.speed = 10;
    done.lane = 0;
    done.nextSpawnAt = 1e9;
    put(done, 'barrier', 0, 8);
    put(done, 'barrier', 1, 8);
    done.phase = 'finished';
    return autoSteer(done) === false && done.lane === 0;
  })());

  // Two-barrier row with the centre lane as the only opening: the bike needs
  // to cross two lanes without touching either barrier.
  const slalom = isolate(createState({ duration: 60, seed: 53, autoSteer: true }));
  slalom.speed = 12;
  slalom.lane = 0;
  put(slalom, 'barrier', 0, 8);
  put(slalom, 'barrier', 1, 8);
  let slalomEvents = [];
  for (let index = 0; index < 80 && slalom.phase === 'running'; index += 1) {
    slalomEvents.push(...step(slalom, dt, { cadence_rpm: 90, resistance: 8 }));
  }
  check('auto-steer crosses a double-barrier row unharmed',
    slalom.lane === 2 && slalom.crashes === 0 && slalom.lives === LIVES
    && !slalomEvents.some((event) => event.type === 'hit'),
    { lane: slalom.lane, crashes: slalom.crashes, events: slalomEvents.map((event) => event.type) });

  // A barrier directly in the current lane is smashed while Surge is active,
  // not dodged.
  const surge = isolate(createState({ duration: 60, seed: 54, autoSteer: true }));
  surge.speed = 10;
  surge.lane = 0;
  surge.surgeTime = 5;
  surge.invuln = 5;
  put(surge, 'barrier', 0, 5);
  let smashEvents = [];
  for (let index = 0; index < 80 && surge.phase === 'running'; index += 1) {
    smashEvents.push(...step(surge, dt, { cadence_rpm: 90, resistance: 8 }));
  }
  check('auto-steer smashes barriers during Surge instead of dodging',
    smashEvents.some((event) => event.type === 'smash' && event.surge === true)
    && surge.crashes === 0 && surge.lives === LIVES,
    { lane: surge.lane, events: smashEvents.map((event) => event.type) });

  // Full runs using only telemetry: no manual steer calls at all.
  for (const seed of [1, 42, 123, 777]) {
    const auto = createState({ duration: 60, seed, autoSteer: true });
    run(auto, 60.5, { cadence_rpm: 90, resistance: 12 });
    const sum = summary(auto);
    check(`auto-steer completes a 60s ride unharmed (seed ${seed})`,
      auto.phase === 'finished' && auto.finishReason === 'time'
      && sum.completed === true && sum.crashes === 0 && sum.lives === LIVES
      && sum.pickups > 25 && sum.score > 10000,
      { phase: auto.phase, reason: auto.finishReason, crashes: sum.crashes, pickups: sum.pickups, score: sum.score });
  }

  const fast = createState({ duration: 120, seed: 909, autoSteer: true });
  const fastEvents = [];
  run(fast, 120.5, { cadence_rpm: 110, resistance: 18 }, (snapshot, index, stepEvents) => {
    fastEvents.push(...stepEvents);
  });
  check('auto-steer survives a fast 120s ride and still collects cores',
    fast.phase === 'finished' && fast.crashes === 0 && fast.pickups > 60
    && fast.surges >= 1 && fastEvents.filter((event) => event.type === 'finish').length === 1,
    { phase: fast.phase, crashes: fast.crashes, pickups: fast.pickups, surges: fast.surges });

  // Manual nudge still works, and safety takes over again on the next step.
  const nudged = isolate(createState({ duration: 60, seed: 55, autoSteer: true }));
  nudged.speed = 10;
  nudged.lane = 1;
  put(nudged, 'orb', 1, 9);
  check('manual nudge moves the lane while auto-steer is enabled',
    steer(nudged, 'right') === true && nudged.lane === 2);
  const safety = isolate(createState({ duration: 60, seed: 56, autoSteer: true }));
  safety.speed = 10;
  safety.lane = 0;
  put(safety, 'barrier', 1, 8);
  steer(safety, 'right');
  autoSteer(safety);
  check('auto-steer protects after a manual nudge into a blocked lane',
    safety.lane === 0, safety.lane);
}

/* ------------------------------------------------------- determinism */
{
  function simulate(seed) {
    const state = isolate(createState({ duration: 90, seed }));
    state.lives = 999;
    state.nextSpawnAt = 25;
    const allEvents = [];
    for (let index = 0; index < 60 * 25 && state.phase === 'running'; index += 1) {
      if (index > 0 && index % 75 === 0) steer(state, index % 150 === 0 ? 'left' : 'right');
      allEvents.push(...step(state, dt, { cadence_rpm: 95, resistance: 9 }));
    }
    return {
      summary: summary(state),
      lane: state.lane,
      objects: state.objects.map((object) => [object.id, object.type, object.lane, Number(object.dz.toFixed(6))]),
      events: allEvents.map((event) => [event.type, event.lane, event.value, event.chain, event.lives]),
    };
  }
  const first = simulate(777);
  const second = simulate(777);
  const third = simulate(778);
  check('same seed and inputs replay identically',
    JSON.stringify(first) === JSON.stringify(second) && first.summary.score > 0,
    { first: first.summary.score, second: second.summary.score });
  check('different seeds change the run',
    JSON.stringify(first.events) !== JSON.stringify(third.events)
    || JSON.stringify(first.objects) !== JSON.stringify(third.objects),
    { a: first.events.length, b: third.events.length });
}

const failures = checks.filter((item) => !item.ok);
process.stdout.write(JSON.stringify({ ok: failures.length === 0, checks }, null, 2));
if (failures.length) process.exitCode = 1;
