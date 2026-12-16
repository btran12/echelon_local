/*
 * Echelon Rush — pure game engine.
 *
 * No DOM, no Three.js and no timers live here, so the rules can be exercised
 * in Node (tests/test_game.py). The browser UI in static/game.js feeds this
 * engine cadence/resistance telemetry and turns the returned events into 3D
 * effects, sound and HUD updates.
 */
(function (root) {
  'use strict';

  const LANES = [-2.4, 0, 2.4];
  const LANE_COUNT = LANES.length;
  const DURATIONS = [60, 90, 120];
  const LIVES = 3;
  const MAX_MULTIPLIER = 5;
  const ORBS_PER_MULTIPLIER = 4;
  const SURGE_SECONDS = 6;
  const SURGE_SPEED_FACTOR = 1.18;
  const SURGE_SCORE_FACTOR = 2;
  const SLOW_SECONDS = 1.1;
  const SLOW_FACTOR = 0.42;
  const INVULN_SECONDS = 1.4;
  const OBSTACLE_CLEAR_Z = 0.55;
  const SPAWN_DISTANCE = 80;
  const FIRST_SPAWN_DISTANCE = 30;
  const SPEED_PER_RPM = 0.16;
  const MAX_SPEED = 26;
  const SCORE_PER_UNIT = 2.2;
  const ORB_POINTS = 100;
  const CHARGE_PER_SECOND = 0.05;
  const CHAIN_SPACING = 6.2;

  const clamp = (value, min, max) => Math.min(max, Math.max(min, value));
  const num = (value) => (typeof value === 'number' && Number.isFinite(value) ? value : null);

  function createRng(seed) {
    let state = (Number(seed) >>> 0) || 1;
    return function next() {
      state = (state + 0x6D2B79F5) >>> 0;
      let t = state;
      t = Math.imul(t ^ (t >>> 15), 1 | t);
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
  }

  // World speed is metres per second. One pedal revolution ≈ 0.58 m/s,
  // matching the dashboard's speed estimate closely enough to feel honest.
  function speedForCadence(cadence) {
    const rpm = num(Number(cadence));
    if (rpm === null || rpm <= 0) return 0;
    return Math.min(MAX_SPEED, rpm * SPEED_PER_RPM);
  }

  function speedKph(unitsPerSecond) {
    return Math.max(0, Number(unitsPerSecond) || 0) * 3.6;
  }

  function multiplierForChain(chain) {
    return Math.min(MAX_MULTIPLIER, 1 + Math.floor(Math.max(0, Number(chain) || 0) / ORBS_PER_MULTIPLIER));
  }

  // Surge fills from both cadence and resistance: a smooth spin at a decent
  // resistance is the quickest way to charge it.
  function chargeRate(cadence, resistance) {
    const rpm = num(Number(cadence));
    if (rpm === null || rpm <= 0) return 0;
    const level = clamp(num(Number(resistance)) ?? 1, 1, 32);
    const effort = clamp(rpm / 100, 0, 1.25);
    const load = 0.5 + clamp(level / 20, 0, 1.6) * 0.5;
    return effort * load * CHARGE_PER_SECOND;
  }

  function createState(options) {
    const opts = options || {};
    const duration = clamp(Math.round(Number(opts.duration) || 60), 15, 600);
    const seed = Number.isFinite(Number(opts.seed))
      ? Number(opts.seed)
      : ((Date.now() ^ Math.floor(Math.random() * 0xFFFFFFFF)) >>> 0);
    return {
      duration,
      timeLeft: duration,
      phase: 'running',
      finishReason: null,
      seed,
      rng: createRng(seed),
      lane: 1,
      cadence: 0,
      resistance: 0,
      targetSpeed: 0,
      speed: 0,
      topSpeed: 0,
      distance: 0,
      score: 0,
      chain: 0,
      bestChain: 0,
      multiplier: 1,
      maxMultiplier: 1,
      lives: LIVES,
      invuln: 0,
      slowTimer: 0,
      charge: 0,
      surgeTime: 0,
      surges: 0,
      pickups: 0,
      crashes: 0,
      nextObjectId: 1,
      nextSpawnAt: FIRST_SPAWN_DISTANCE,
      objects: [],
      autoSteer: Boolean(opts.autoSteer),
    };
  }

  function addObject(state, type, lane, dz) {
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

  function pickOtherLane(rng, lane) {
    const options = [0, 1, 2].filter((item) => item !== lane);
    return options[Math.floor(rng() * options.length) % options.length];
  }

  function spawnPattern(state) {
    const rng = state.rng;
    const at = state.nextSpawnAt;
    const difficulty = clamp(state.distance / Math.max(120, state.duration * 14), 0, 1);
    const spacing = 12.5 - difficulty * 2.5 + rng() * 2.5;
    const roll = rng();
    const lane = Math.floor(rng() * LANE_COUNT) % LANE_COUNT;

    // A line of energy cores rewards holding a lane and building the chain.
    if (roll < 0.34) {
      const length = state.distance > 45 && rng() < 0.5 ? 3 : 2;
      for (let index = 0; index < length; index += 1) {
        addObject(state, 'orb', lane, SPAWN_DISTANCE + index * CHAIN_SPACING);
      }
      state.nextSpawnAt = at + (length - 1) * CHAIN_SPACING + spacing;
      return;
    }

    // Two cores side by side: pick one, then cut back across for the next row.
    if (roll < 0.46) {
      addObject(state, 'orb', lane, SPAWN_DISTANCE);
      addObject(state, 'orb', pickOtherLane(rng, lane), SPAWN_DISTANCE);
      state.nextSpawnAt = at + spacing;
      return;
    }

    // One barrier, usually with a core in another lane as a tempting line.
    const singleChance = 0.74 - 0.06 * difficulty;
    if (roll < singleChance || state.distance < 80) {
      addObject(state, 'barrier', lane, SPAWN_DISTANCE);
      if (rng() < 0.65) addObject(state, 'orb', pickOtherLane(rng, lane), SPAWN_DISTANCE);
      state.nextSpawnAt = at + spacing;
      return;
    }

    // Two barriers after the opening straight, leaving exactly one open lane.
    if (roll < 0.90) {
      const open = Math.floor(rng() * LANE_COUNT) % LANE_COUNT;
      for (let other = 0; other < LANE_COUNT; other += 1) {
        if (other !== open) addObject(state, 'barrier', other, SPAWN_DISTANCE);
      }
      if (rng() < 0.7) addObject(state, 'orb', open, SPAWN_DISTANCE);
      state.nextSpawnAt = at + spacing;
      return;
    }

    // Slalom: dodge a barrier and then swing across for a core just behind it.
    addObject(state, 'barrier', lane, SPAWN_DISTANCE);
    const orbLane = lane === 1 ? (rng() < 0.5 ? 0 : 2) : 1;
    addObject(state, 'orb', orbLane, SPAWN_DISTANCE + 6.5);
    state.nextSpawnAt = at + 6.5 + spacing;
  }

  function finish(state, reason) {
    if (state.phase !== 'running') return;
    state.phase = 'finished';
    state.finishReason = reason;
  }

  function effectiveSpeed(state) {
    let speed = state.speed;
    if (state.slowTimer > 0) speed *= SLOW_FACTOR;
    if (state.surgeTime > 0) speed *= SURGE_SPEED_FACTOR;
    return speed;
  }

  function steer(state, direction) {
    if (!state || state.phase !== 'running') return false;
    const delta = (direction === 'left' || direction === -1) ? -1
      : (direction === 'right' || direction === 1) ? 1 : 0;
    if (!delta) return false;
    const next = clamp(state.lane + delta, 0, LANE_COUNT - 1);
    if (next === state.lane) return false;
    state.lane = next;
    return true;
  }

  // Indoor bikes have no steering sensor, so the autopilot reads the road and
  // picks a lane: it clears the nearest barriers first, then chases the nearest
  // reachable energy core. Manual steer() input can still nudge the bike, and
  // the autopilot takes over again on the next step whenever safety requires it.
  function autoSteer(state) {
    if (!state || state.phase !== 'running') return false;
    const speed = effectiveSpeed(state);
    if (speed < 0.25) return false;

    const barTrigger = Math.max(14, speed * 0.82 + 6);
    const clearHorizon = barTrigger + 8;
    const orbLook = Math.max(20, speed * 1.2 + 8);
    const barriers = [Infinity, Infinity, Infinity];
    const orbs = [Infinity, Infinity, Infinity];

    // During Surge the shield lets us smash straight through barriers, so keep
    // chasing cores instead of dodging.
    const shielded = state.surgeTime > 0;
    for (const object of state.objects) {
      if (object.resolved) continue;
      const lane = object.lane;
      if (lane < 0 || lane >= LANE_COUNT) continue;
      if (object.type === 'barrier') {
        if (!shielded && object.dz < barriers[lane]) barriers[lane] = object.dz;
      } else if (object.type === 'orb' && object.dz <= orbLook && object.dz > OBSTACLE_CLEAR_Z) {
        if (object.dz < orbs[lane]) orbs[lane] = object.dz;
      }
    }

    const current = state.lane;
    let target = current;

    if (barriers[current] <= barTrigger) {
      // Barrier in our lane: move to the lane whose next barrier is furthest
      // away. A core in that lane is only a tie-breaker once it is past the
      // barrier, so the bike never chases a core into a known obstacle.
      let bestScore = -Infinity;
      for (let lane = 0; lane < LANE_COUNT; lane += 1) {
        let score = Math.min(barriers[lane], clearHorizon) * 10;
        const orbDz = orbs[lane];
        if (orbDz <= orbLook && barriers[lane] > orbDz + 3) score += 2;
        if (lane === current) score += 0.5;
        if (score > bestScore) {
          bestScore = score;
          target = lane;
        }
      }
    } else {
      // No barrier imminent: drift toward the nearest reachable core. Stay in
      // the current lane unless another lane has a clearly closer core so the
      // bike does not ricochet between equal options (and keeps orb chains).
      const currentReachable = orbs[current] <= orbLook && barriers[current] > orbs[current] + 3;
      let bestDz = currentReachable ? orbs[current] + 3 : Infinity;
      for (let lane = 0; lane < LANE_COUNT; lane += 1) {
        if (lane === current) continue;
        const orbDz = orbs[lane];
        if (orbDz > orbLook || barriers[lane] <= orbDz + 3) continue;
        if (barriers[lane] <= barTrigger) continue;
        // Do not cross a lane that has an imminent barrier to reach a core.
        const minLane = Math.min(current, lane);
        const maxLane = Math.max(current, lane);
        let crossed = false;
        for (let between = minLane + 1; between < maxLane; between += 1) {
          if (barriers[between] <= barTrigger) { crossed = true; break; }
        }
        if (crossed) continue;
        if (orbDz < bestDz) {
          bestDz = orbDz;
          target = lane;
        }
      }
    }

    if (target === current) return false;
    const direction = target < current ? -1 : 1;
    return steer(state, direction);
  }

  function step(state, dt, telemetry) {
    const events = [];
    if (!state || state.phase !== 'running') return events;
    const delta = clamp(Number(dt) || 0, 0, 0.25);
    if (delta <= 0) return events;

    const input = telemetry || {};
    const cadence = Math.max(0, num(Number(input.cadence_rpm ?? input.cadence)) ?? 0);
    const resistance = clamp(num(Number(input.resistance)) ?? 0, 0, 32);
    state.cadence = cadence;
    state.resistance = resistance;

    state.timeLeft = Math.max(0, state.timeLeft - delta);
    state.targetSpeed = speedForCadence(cadence);
    const response = state.targetSpeed < state.speed ? 1.5 : 2.6;
    state.speed += (state.targetSpeed - state.speed) * (1 - Math.exp(-delta * response));

    state.invuln = Math.max(0, state.invuln - delta);
    state.slowTimer = Math.max(0, state.slowTimer - delta);

    if (state.surgeTime > 0) {
      state.surgeTime = Math.max(0, state.surgeTime - delta);
      if (state.surgeTime === 0) events.push({ type: 'surgeEnd' });
    } else if (state.speed > 0.5 && state.slowTimer <= 0) {
      state.charge = Math.min(1, state.charge + chargeRate(cadence, resistance) * delta);
      if (state.charge >= 1) {
        state.charge = 0;
        state.surgeTime = SURGE_SECONDS;
        state.invuln = Math.max(state.invuln, SURGE_SECONDS + 0.15);
        state.surges += 1;
        events.push({ type: 'surge', seconds: SURGE_SECONDS });
      }
    }

    const speed = effectiveSpeed(state);
    state.topSpeed = Math.max(state.topSpeed, speed);
    const surgeFactor = state.surgeTime > 0 ? SURGE_SCORE_FACTOR : 1;
    const travelled = speed * delta;
    state.distance += travelled;
    state.score += travelled * SCORE_PER_UNIT * state.multiplier * surgeFactor;

    while (state.distance >= state.nextSpawnAt) spawnPattern(state);
    if (state.autoSteer) autoSteer(state);

    for (const object of state.objects) {
      object.dz -= travelled;
      if (object.resolved) continue;
      if (object.dz > OBSTACLE_CLEAR_Z) continue;
      object.resolved = true;

      if (object.lane !== state.lane) continue;

      if (object.type === 'orb') {
        object.taken = true;
        state.chain += 1;
        state.bestChain = Math.max(state.bestChain, state.chain);
        state.pickups += 1;
        state.multiplier = multiplierForChain(state.chain);
        state.maxMultiplier = Math.max(state.maxMultiplier, state.multiplier);
        const points = Math.round(ORB_POINTS * state.multiplier * surgeFactor);
        state.score += points;
        events.push({
          type: 'orb',
          id: object.id,
          lane: object.lane,
          value: points,
          multiplier: state.multiplier,
          chain: state.chain,
          surge: surgeFactor > 1,
        });
      } else if (state.invuln > 0) {
        // Surge (or the brief mercy window after a hit) smashes straight through.
        object.taken = true;
        events.push({ type: 'smash', id: object.id, lane: object.lane, surge: state.surgeTime > 0 });
      } else {
        state.lives = Math.max(0, state.lives - 1);
        state.crashes += 1;
        state.chain = 0;
        state.multiplier = 1;
        state.slowTimer = SLOW_SECONDS;
        state.invuln = INVULN_SECONDS;
        events.push({ type: 'hit', id: object.id, lane: object.lane, lives: state.lives });
        if (state.lives <= 0) {
          finish(state, 'wiped_out');
          break;
        }
      }
    }

    state.objects = state.objects.filter((object) => !object.taken && object.dz > -4);

    if (state.phase === 'running' && state.timeLeft <= 0) {
      finish(state, 'time');
    }

    if (state.phase === 'finished') {
      events.push({ type: 'finish', reason: state.finishReason, summary: summary(state) });
    }
    return events;
  }

  function summary(state) {
    const elapsed = Math.max(0, state.duration - state.timeLeft);
    return {
      score: Math.round(state.score),
      distance: state.distance,
      duration: state.duration,
      elapsed,
      timeLeft: state.timeLeft,
      pickups: state.pickups,
      crashes: state.crashes,
      lives: state.lives,
      bestChain: state.bestChain,
      multiplier: state.multiplier,
      maxMultiplier: state.maxMultiplier,
      surges: state.surges,
      topSpeed: state.topSpeed,
      topSpeedKph: speedKph(state.topSpeed),
      avgSpeedKph: elapsed > 0 ? speedKph(state.distance / elapsed) : 0,
      finishReason: state.finishReason,
      completed: state.finishReason === 'time',
    };
  }

  const api = {
    LANES,
    LANE_COUNT,
    DURATIONS,
    LIVES,
    MAX_MULTIPLIER,
    ORBS_PER_MULTIPLIER,
    SURGE_SECONDS,
    SURGE_SPEED_FACTOR,
    SURGE_SCORE_FACTOR,
    SLOW_FACTOR,
    OBSTACLE_CLEAR_Z,
    SPAWN_DISTANCE,
    ORB_POINTS,
    createRng,
    speedForCadence,
    speedKph,
    multiplierForChain,
    chargeRate,
    createState,
    steer,
    autoSteer,
    step,
    effectiveSpeed,
    summary,
  };

  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  root.EchelonGameEngine = api;
})(typeof globalThis === 'object' ? globalThis : this);
