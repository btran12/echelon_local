/*
 * Echelon Rush - 3D arcade layer.
 *
 * static/game-engine.js owns the rules; static/game-world.js owns the Three.js
 * coast; this module owns the HUD, overlays, sound, input and the bridge to
 * EchelonRide's workout recorder.
 */
import { createWorld } from './game-world.js?v=b67df48078';

const ENGINE = window.EchelonGameEngine;
const $ = (selector, root = document) => root.querySelector(selector);
const clamp = (value, min, max) => Math.min(max, Math.max(min, value));

const STORAGE = {
  duration: 'echelon.gameDuration',
  best: 'echelon.gameBest',
  muted: 'echelon.gameMuted',
};
const KM_PER_METRE = 0.001;
const STALE_MS = 6000;

const ui = {
  phase: 'idle',
  duration: 60,
  best: 0,
  muted: false,
  world: null,
  game: null,
  countdown: 0,
  lastCount: null,
  goFlash: 0,
  coastSpeed: 0,
  telemetry: null,
  telemetrySeenAt: -Infinity,
  stageVisible: true,
  lastFrame: 0,
  startCheckAt: 0,
  lastLives: -1,
  lastMultiplier: 1,
  calloutTimer: null,
  popTimer: null,
  swipe: null,
  dom: {},
  reducedMotion: false,
};

function readDuration() {
  try {
    const value = Number(localStorage.getItem(STORAGE.duration));
    if (ENGINE.DURATIONS.includes(value)) return value;
  } catch (error) { /* storage unavailable */ }
  return 60;
}

function readBest() {
  try {
    const value = Number(localStorage.getItem(STORAGE.best));
    if (Number.isFinite(value) && value > 0) return Math.floor(value);
  } catch (error) { /* storage unavailable */ }
  return 0;
}

function readMuted() {
  try { return localStorage.getItem(STORAGE.muted) === '1'; } catch (error) { return false; }
}

function saveValue(key, value) {
  try { localStorage.setItem(key, String(value)); } catch (error) { /* storage unavailable */ }
}

function bridge() {
  return window.EchelonRide || null;
}

function connected() {
  const hooks = bridge();
  return Boolean(hooks && typeof hooks.isConnected === 'function' && hooks.isConnected());
}

function trainerRunning() {
  return Boolean(window.EchelonTrainer && window.EchelonTrainer.running);
}

function showToast(message, kind) {
  const hooks = bridge();
  if (hooks && typeof hooks.showToast === 'function') hooks.showToast(message, kind || '');
}

function formatClock(seconds) {
  const total = Math.max(0, Math.ceil(Number(seconds) || 0));
  return `${Math.floor(total / 60)}:${String(total % 60).padStart(2, '0')}`;
}

function formatSpeedParts(kph) {
  const hooks = bridge();
  if (hooks && typeof hooks.formatSpeed === 'function') {
    const value = hooks.formatSpeed(kph);
    return {
      value: value === null || value === undefined ? '0.0' : String(value),
      unit: hooks.speedUnit ? hooks.speedUnit() : 'mph',
    };
  }
  return { value: (Number(kph) * 0.621371).toFixed(1), unit: 'mph' };
}

function formatDistanceMetres(metres) {
  const hooks = bridge();
  const km = Math.max(0, Number(metres) || 0) * KM_PER_METRE;
  if (hooks && typeof hooks.formatDistance === 'function') {
    const value = hooks.formatDistance(km);
    return `${value === null || value === undefined ? '0.00' : value} ${hooks.distanceUnit ? hooks.distanceUnit() : 'km'}`;
  }
  return `${km.toFixed(2)} km`;
}

function formatDurationLong(seconds) {
  const total = Math.max(0, Math.round(Number(seconds) || 0));
  const minutes = Math.floor(total / 60);
  const secs = total % 60;
  if (minutes && secs) return `${minutes}m ${secs}s`;
  if (minutes) return `${minutes} min`;
  return `${secs} sec`;
}

/* ------------------------------------------------------------------ sound */
const sound = {
  ctx: null,
  ensure() {
    if (this.ctx) {
      if (this.ctx.state === 'suspended') this.ctx.resume().catch(() => {});
      return this.ctx;
    }
    const Ctor = window.AudioContext || window.webkitAudioContext;
    if (!Ctor) return null;
    try { this.ctx = new Ctor(); } catch (error) { return null; }
    return this.ctx;
  },
  tone(freq, duration, options) {
    if (ui.muted) return;
    const opts = options || {};
    const ctx = this.ensure();
    if (!ctx) return;
    try {
      const start = ctx.currentTime + (opts.delay || 0);
      const osc = ctx.createOscillator();
      const gain = ctx.createGain();
      osc.type = opts.type || 'sine';
      osc.frequency.setValueAtTime(Math.max(30, freq), start);
      if (opts.slide) osc.frequency.exponentialRampToValueAtTime(Math.max(30, opts.slide), start + duration);
      gain.gain.setValueAtTime(0.0001, start);
      gain.gain.exponentialRampToValueAtTime(Math.max(0.0002, opts.gain || 0.04), start + 0.012);
      gain.gain.exponentialRampToValueAtTime(0.0001, start + duration);
      osc.connect(gain);
      gain.connect(ctx.destination);
      osc.start(start);
      osc.stop(start + duration + 0.03);
    } catch (error) { /* audio is optional */ }
  },
  count() { this.tone(520, 0.12, { type: 'square', gain: 0.03 }); },
  go() {
    this.tone(880, 0.3, { type: 'triangle', gain: 0.055 });
    this.tone(1320, 0.3, { type: 'sine', gain: 0.03, delay: 0.04 });
  },
  steer() { this.tone(310, 0.05, { type: 'sine', gain: 0.018, slide: 380 }); },
  orb(chain) {
    const base = 620 + (Math.max(0, chain - 1) % 8) * 52;
    this.tone(base, 0.09, { type: 'triangle', gain: 0.045 });
    this.tone(base * 1.5, 0.11, { type: 'sine', gain: 0.028, delay: 0.055 });
  },
  hit() {
    this.tone(145, 0.32, { type: 'sawtooth', gain: 0.06, slide: 55 });
    this.tone(92, 0.2, { type: 'square', gain: 0.03, slide: 46, delay: 0.04 });
  },
  smash() { this.tone(700, 0.14, { type: 'square', gain: 0.04, slide: 1250 }); },
  surge() {
    [523, 659, 784, 1047].forEach((note, index) => {
      this.tone(note, 0.16, { type: 'triangle', gain: 0.045, delay: index * 0.07 });
    });
  },
  finish(completed) {
    const notes = completed ? [523, 659, 784, 1047] : [392, 330, 262];
    notes.forEach((note, index) => {
      this.tone(note, 0.3, { type: 'triangle', gain: 0.045, delay: index * 0.12 });
    });
  },
};

/* -------------------------------------------------------------------- dom */
function cacheDom() {
  const ids = {
    root: 'game', viewport: 'gameViewport', canvas: 'gameCanvas', hud: 'gameHud',
    score: 'gameScore', multiplier: 'gameMultiplier', timer: 'gameTimer', timeFill: 'gameTimeFill',
    hearts: 'gameHearts', end: 'gameEnd', speed: 'gameSpeed', speedUnit: 'gameSpeedUnit',
    cadence: 'gameCadence', resistance: 'gameResistance', signal: 'gameSignal',
    surge: 'gameSurge', surgeFill: 'gameSurgeFill', surgeLabel: 'gameSurgeLabel',
    left: 'gameLeft', right: 'gameRight', callout: 'gameCallout', idle: 'gameIdle',
    durations: 'gameDurations', start: 'gameStart', hint: 'gameHint',
    countdown: 'gameCountdown', countdownValue: 'gameCountdownValue',
    done: 'gameDone', doneKicker: 'gameDoneKicker', doneTitle: 'gameDoneTitle',
    doneSub: 'gameDoneSub', doneScore: 'gameDoneScore', doneBest: 'gameDoneBest',
    doneGrid: 'gameDoneGrid', again: 'gameAgain', change: 'gameChange',
    fallback: 'gameFallback', best: 'gameBest', mute: 'gameMute',
  };
  Object.keys(ids).forEach((key) => { ui.dom[key] = document.getElementById(ids[key]); });
  ui.dom.timerPanel = ui.dom.timer ? ui.dom.timer.closest('.game-timer-panel') : null;
}

function buildHearts() {
  if (!ui.dom.hearts) return;
  ui.dom.hearts.innerHTML = '';
  for (let index = 0; index < ENGINE.LIVES; index += 1) {
    const heart = document.createElement('span');
    heart.textContent = '\u2665';
    heart.setAttribute('aria-hidden', 'true');
    ui.dom.hearts.appendChild(heart);
  }
  updateHearts(ENGINE.LIVES);
}

function updateHearts(lives) {
  if (!ui.dom.hearts) return;
  Array.from(ui.dom.hearts.children).forEach((heart, index) => {
    heart.classList.toggle('is-lost', index >= lives);
  });
  ui.dom.hearts.setAttribute('aria-label', `${Math.max(0, lives)} of ${ENGINE.LIVES} lives remaining`);
}

function buildDurations() {
  if (!ui.dom.durations) return;
  ui.dom.durations.innerHTML = '';
  for (const seconds of ENGINE.DURATIONS) {
    const button = document.createElement('button');
    button.type = 'button';
    button.dataset.duration = String(seconds);
    button.textContent = seconds === 120 ? '2 min' : `${seconds} sec`;
    button.addEventListener('click', () => {
      if (ui.phase !== 'idle') return;
      ui.duration = seconds;
      saveValue(STORAGE.duration, seconds);
      syncDurations();
      updateStartState();
    });
    ui.dom.durations.appendChild(button);
  }
  syncDurations();
}

function syncDurations() {
  if (!ui.dom.durations) return;
  Array.from(ui.dom.durations.children).forEach((button) => {
    button.classList.toggle('is-active', Number(button.dataset.duration) === ui.duration);
  });
}

function updateBestLabel() {
  if (!ui.dom.best) return;
  ui.dom.best.textContent = ui.best > 0 ? `Best: ${ui.best.toLocaleString()}` : 'Best: \u2014';
}

function updateMuteButton() {
  if (!ui.dom.mute) return;
  ui.dom.mute.textContent = ui.muted ? 'Sound off' : 'Sound on';
  ui.dom.mute.setAttribute('aria-pressed', String(ui.muted));
  ui.dom.mute.title = ui.muted ? 'Turn game sound on' : 'Mute game sound';
}

function updateStartState() {
  if (!ui.dom.start || !ui.dom.hint) return;
  let disabled = false;
  let message = '';
  let warn = false;
  if (!ui.world) {
    disabled = true;
    message = '3D view unavailable. Check WebGL and hardware acceleration in this browser.';
  } else if (trainerRunning()) {
    disabled = true;
    warn = true;
    message = 'A trainer plan is running. Finish or end it before starting a game.';
  } else if (!connected()) {
    disabled = true;
    warn = true;
    message = 'Connect your bike in Settings, then come back to ride. The game uses your live cadence and resistance.';
  } else {
    message = 'Bike connected. Cadence sets speed, resistance charges Surge, auto-steer handles the lanes, and the ride is saved to your workouts.';
  }
  ui.dom.start.disabled = disabled;
  ui.dom.hint.textContent = message;
  ui.dom.hint.classList.toggle('is-warn', warn);
}

function showCallout(text, tone, duration) {
  const el = ui.dom.callout;
  if (!el) return;
  if (ui.calloutTimer) clearTimeout(ui.calloutTimer);
  el.textContent = text;
  el.className = 'game-callout';
  void el.offsetWidth;
  el.className = `game-callout is-show${tone ? ` is-${tone}` : ''}`;
  ui.calloutTimer = setTimeout(() => {
    el.className = 'game-callout';
    ui.calloutTimer = null;
  }, duration || 1000);
}

function popMultiplier() {
  const el = ui.dom.multiplier;
  if (!el) return;
  el.classList.remove('is-pop');
  void el.offsetWidth;
  el.classList.add('is-pop');
  if (ui.popTimer) clearTimeout(ui.popTimer);
  ui.popTimer = setTimeout(() => {
    el.classList.remove('is-pop');
    ui.popTimer = null;
  }, 180);
}

function setPhase(phase) {
  ui.phase = phase;
  const dom = ui.dom;
  dom.viewport.dataset.phase = phase;
  dom.idle.hidden = phase !== 'idle';
  dom.done.hidden = phase !== 'finished';
  dom.countdown.hidden = phase !== 'countdown';
  if (phase !== 'running') dom.countdown.classList.remove('is-go');
  dom.hud.hidden = !(phase === 'countdown' || phase === 'running');
  if (phase !== 'running') dom.hud.classList.remove('is-shielded');
}

/* --------------------------------------------------------------- telemetry */
function updateTelemetry(telemetry) {
  if (!telemetry) return;
  ui.telemetry = telemetry;
  ui.telemetrySeenAt = performance.now();
}

function liveTelemetry(now) {
  if (!connected()) return { data: null, reason: 'disconnected' };
  if (!ui.telemetry) return { data: null, reason: 'none' };
  if (now - ui.telemetrySeenAt > STALE_MS) return { data: null, reason: 'stale' };
  return { data: ui.telemetry, reason: null };
}

/* ------------------------------------------------------------------- flow */
function restartPop(element) {
  if (!element) return;
  element.style.animation = 'none';
  void element.offsetWidth;
  element.style.animation = '';
}

function resetHudForStart() {
  const dom = ui.dom;
  dom.score.textContent = '0';
  dom.multiplier.textContent = '\u00d71';
  dom.multiplier.classList.remove('is-surge', 'is-pop');
  dom.timer.textContent = formatClock(ui.duration);
  dom.timeFill.style.width = '100%';
  if (dom.timerPanel) dom.timerPanel.classList.remove('is-urgent');
  dom.callout.className = 'game-callout';
  updateHearts(ENGINE.LIVES);
  ui.lastLives = ENGINE.LIVES;
  ui.lastMultiplier = 1;
  dom.speed.textContent = '0.0';
  dom.speedUnit.textContent = formatSpeedParts(0).unit;
  dom.cadence.textContent = '0';
  dom.resistance.textContent = '0';
  dom.surgeFill.style.width = '0%';
  dom.surgeLabel.textContent = '0%';
  dom.surge.classList.remove('is-active');
  dom.hud.classList.remove('is-shielded');
}

function startGame() {
  if (ui.phase === 'countdown' || ui.phase === 'running') return;
  if (!ui.world) {
    updateStartState();
    return;
  }
  if (trainerRunning()) {
    showToast('Finish or end the trainer plan first.');
    return;
  }
  if (!connected()) {
    showToast('Connect your bike to start Echelon Rush.');
    updateStartState();
    return;
  }
  sound.ensure();
  ui.world.reset();
  ui.game = null;
  ui.coastSpeed = 0;
  ui.swipe = null;
  const hooks = bridge();
  if (hooks && typeof hooks.startWorkout === 'function') hooks.startWorkout();
  ui.countdown = 3.0;
  ui.lastCount = null;
  ui.goFlash = 0;
  setPhase('countdown');
  resetHudForStart();
  updateHud(liveTelemetry(performance.now()));
}

function beginRun() {
  const seed = ((Date.now() ^ Math.floor(Math.random() * 0xFFFFFFFF)) >>> 0);
  // Indoor bikes have no steering sensor: let the game pick lines and collect
  // cores automatically. Manual steering remains available as an optional nudge.
  ui.game = ENGINE.createState({ duration: ui.duration, seed, autoSteer: true });
  ui.lastMultiplier = 1;
  ui.lastLives = ui.game.lives;
  setPhase('running');
  ui.goFlash = 0.82;
  ui.dom.countdown.hidden = false;
  ui.dom.countdown.classList.add('is-go');
  ui.dom.countdownValue.textContent = 'GO!';
  restartPop(ui.dom.countdownValue);
  sound.go();
}

function abortCountdown() {
  if (ui.phase !== 'countdown') return;
  ui.world.reset();
  ui.game = null;
  setPhase('idle');
  const hooks = bridge();
  if (hooks && typeof hooks.stopWorkout === 'function') hooks.stopWorkout();
  updateStartState();
}

function handleEvent(event) {
  if (!event || !ui.game || !ui.world) return;
  if (event.type === 'orb') {
    const x = ENGINE.LANES[event.lane] || 0;
    ui.world.burst(x, 1.3, -0.5, 0xffc84a, event.chain % 4 === 0 ? 18 : 12);
    if (event.multiplier > ui.lastMultiplier) {
      showCallout(`COMBO \u00d7${event.multiplier}!`, '', 1050);
    } else {
      showCallout(`+${event.value}`, '', 720);
    }
    ui.lastMultiplier = event.multiplier;
    popMultiplier();
    sound.orb(event.chain);
  } else if (event.type === 'hit') {
    ui.world.burst(ENGINE.LANES[event.lane] || 0, 1.05, -0.35, 0xff3d6e, 24);
    ui.world.impact(0.5);
    showCallout(`BARRIER! ${event.lives} ${event.lives === 1 ? 'life' : 'lives'} left`, 'bad', 1200);
    updateHearts(event.lives);
    sound.hit();
  } else if (event.type === 'smash') {
    ui.world.burst(ENGINE.LANES[event.lane] || 0, 1.05, -0.35, 0x6ff0ff, 16);
    showCallout('SMASH!', 'surge', 800);
    sound.smash();
  } else if (event.type === 'surge') {
    ui.world.burst(ENGINE.LANES[ui.game.lane] || 0, 1.1, -0.2, 0x6ff0ff, 26);
    showCallout('SURGE! Double points', 'surge', 1400);
    sound.surge();
  }
}

function updateHud(live) {
  const dom = ui.dom;
  const game = ui.game;
  if (game) {
    const surge = game.surgeTime > 0;
    dom.score.textContent = Math.round(game.score).toLocaleString();
    const totalMultiplier = game.multiplier * (surge ? ENGINE.SURGE_SCORE_FACTOR : 1);
    dom.multiplier.textContent = `\u00d7${totalMultiplier}`;
    dom.multiplier.classList.toggle('is-surge', surge);
    dom.timer.textContent = formatClock(game.timeLeft);
    dom.timeFill.style.width = `${clamp((game.timeLeft / game.duration) * 100, 0, 100)}%`;
    if (dom.timerPanel) dom.timerPanel.classList.toggle('is-urgent', game.timeLeft <= 10);
    if (ui.lastLives !== game.lives) {
      updateHearts(game.lives);
      ui.lastLives = game.lives;
    }
    dom.hud.classList.toggle('is-shielded', surge);

    const speed = ENGINE.effectiveSpeed(game);
    const parts = formatSpeedParts(ENGINE.speedKph(speed));
    dom.speed.textContent = parts.value;
    dom.speedUnit.textContent = parts.unit;
    dom.cadence.textContent = String(Math.round(game.cadence));
    dom.resistance.textContent = String(Math.round(game.resistance));

    if (surge) {
      dom.surgeFill.style.width = `${clamp((game.surgeTime / ENGINE.SURGE_SECONDS) * 100, 0, 100)}%`;
      dom.surgeLabel.textContent = `SURGE ${Math.ceil(game.surgeTime)}s`;
      dom.surge.classList.add('is-active');
    } else {
      dom.surgeFill.style.width = `${clamp(game.charge * 100, 0, 100)}%`;
      dom.surgeLabel.textContent = `${Math.round(game.charge * 100)}%`;
      dom.surge.classList.remove('is-active');
    }
  } else {
    const preview = live && live.data ? live.data : null;
    const cadence = preview ? Math.max(0, Number(preview.cadence_rpm) || 0) : 0;
    const resistance = preview ? Math.max(0, Number(preview.resistance) || 0) : 0;
    const parts = formatSpeedParts(ENGINE.speedKph(ENGINE.speedForCadence(cadence)));
    dom.speed.textContent = parts.value;
    dom.speedUnit.textContent = parts.unit;
    dom.cadence.textContent = String(Math.round(cadence));
    dom.resistance.textContent = String(Math.round(resistance));
    dom.timer.textContent = formatClock(ui.duration);
    dom.timeFill.style.width = '100%';
    if (dom.timerPanel) dom.timerPanel.classList.remove('is-urgent');
    dom.surgeFill.style.width = '0%';
    dom.surgeLabel.textContent = '0%';
    dom.surge.classList.remove('is-active');
    dom.hud.classList.remove('is-shielded');
  }

  let signal = 'Auto-steer on \u00b7 Live bike data';
  let warn = false;
  if (!connected()) {
    signal = 'Bike disconnected \u2014 reconnect in Settings to keep riding.';
    warn = true;
  } else if (!live || !live.data) {
    signal = live && live.reason === 'stale'
      ? 'Waiting for bike data \u2014 check the connection or turn the pedals.'
      : 'Waiting for bike data and a turn of the pedals.';
    warn = true;
  } else if (game && game.surgeTime > 0) {
    signal = 'Surge active: double points and barrier shield.';
  }
  dom.signal.textContent = signal;
  dom.signal.classList.toggle('is-warn', warn);
}

/* ------------------------------------------------------------- completing */
function fillDone(sum, reason, isBest) {
  const dom = ui.dom;
  dom.doneScore.textContent = Math.round(sum.score).toLocaleString();
  dom.doneBest.hidden = !isBest;

  let title = 'Coast cleared';
  let kicker = 'Run complete';
  let sub = `You held the coast for ${formatDurationLong(sum.duration)}.`;
  if (reason === 'wiped_out') {
    title = 'Wiped out';
    kicker = 'Run over';
    sub = 'Three barriers is the limit. Keep the chain alive and give it another go.';
  } else if (reason === 'quit') {
    title = 'Run ended early';
    kicker = 'Ride saved';
    sub = `You stopped with ${formatClock(sum.timeLeft)} left. Your ride is still saved to your workouts.`;
  }
  dom.doneTitle.textContent = title;
  dom.doneKicker.textContent = kicker;
  dom.doneSub.textContent = sub;

  const speed = formatSpeedParts(sum.topSpeedKph);
  const stats = [
    ['Distance', formatDistanceMetres(sum.distance)],
    ['Top speed', `${speed.value} ${speed.unit}`],
    ['Cores', sum.pickups.toLocaleString()],
    ['Best chain', sum.bestChain ? `${sum.bestChain} \u00b7 \u00d7${sum.maxMultiplier}` : '0'],
    ['Surges', String(sum.surges)],
    ['Barriers hit', String(sum.crashes)],
  ];
  dom.doneGrid.innerHTML = '';
  for (const [label, value] of stats) {
    const tile = document.createElement('div');
    tile.className = 'game-done-stat';
    const strong = document.createElement('strong');
    strong.textContent = value;
    const span = document.createElement('span');
    span.textContent = label;
    tile.append(strong, span);
    dom.doneGrid.appendChild(tile);
  }
}

function completeGame(reason) {
  if (ui.phase !== 'running' || !ui.game) return;
  const game = ui.game;
  const sum = ENGINE.summary(game);
  if (reason === 'quit') {
    sum.completed = false;
    sum.finishReason = 'quit';
  }
  ui.coastSpeed = ENGINE.effectiveSpeed(game);

  const countsForBest = reason !== 'quit';
  const isBest = countsForBest && sum.score > ui.best;
  if (isBest) {
    ui.best = sum.score;
    saveValue(STORAGE.best, ui.best);
    updateBestLabel();
  }

  const hooks = bridge();
  if (hooks && typeof hooks.stopWorkout === 'function') hooks.stopWorkout();

  if (ui.calloutTimer) {
    clearTimeout(ui.calloutTimer);
    ui.calloutTimer = null;
  }
  ui.dom.callout.className = 'game-callout';
  setPhase('finished');
  fillDone(sum, reason, isBest);
  sound.finish(reason === 'time');
}

function endCurrent() {
  if (ui.phase === 'countdown') abortCountdown();
  else if (ui.phase === 'running') completeGame('quit');
}

function goIdleFromDone() {
  if (ui.phase !== 'finished') return;
  if (ui.world) ui.world.reset();
  ui.game = null;
  ui.coastSpeed = 0;
  setPhase('idle');
  updateStartState();
}

function leaveIfHidden() {
  // The Game page is the only #game route; navigating away ends or cancels a
  // run so a hidden canvas never keeps a workout recording in the background.
  if (location.hash === '#game') {
    if (ui.world) ui.world.resize();
    return;
  }
  if (ui.phase === 'running') completeGame('quit');
  else if (ui.phase === 'countdown') abortCountdown();
}

/* ------------------------------------------------------------ frame + input */
function doSteer(direction) {
  if (ui.phase !== 'running' || !ui.game) return;
  if (ENGINE.steer(ui.game, direction)) sound.steer();
}

function frame(now) {
  requestAnimationFrame(frame);
  if (!ui.lastFrame) ui.lastFrame = now;
  const dt = Math.min(0.05, Math.max(0, (now - ui.lastFrame) / 1000));
  ui.lastFrame = now;
  const time = now / 1000;
  const phase = ui.phase;

  if (phase === 'idle') {
    ui.startCheckAt += dt;
    if (ui.startCheckAt >= 0.25) {
      ui.startCheckAt = 0;
      updateStartState();
    }
    if (ui.world && ui.stageVisible) {
      ui.world.render(dt, { speed: 0, lane: 1, surge: false, time, objects: null });
    }
    return;
  }

  if (phase === 'countdown') {
    ui.countdown -= dt;
    const count = Math.max(1, Math.ceil(ui.countdown));
    if (count !== ui.lastCount) {
      ui.lastCount = count;
      ui.dom.countdownValue.textContent = String(count);
      restartPop(ui.dom.countdownValue);
      sound.count();
    }
    updateHud(liveTelemetry(now));
    if (ui.world) {
      ui.world.render(dt, { speed: 0, lane: 1, surge: false, time, objects: null });
    }
    if (ui.countdown <= 0) beginRun();
    return;
  }

  if (phase === 'running' && ui.game) {
    if (ui.goFlash > 0) {
      ui.goFlash -= dt;
      if (ui.goFlash <= 0) {
        ui.dom.countdown.hidden = true;
        ui.dom.countdown.classList.remove('is-go');
      }
    }
    const live = liveTelemetry(now);
    const input = live.data
      ? { cadence_rpm: live.data.cadence_rpm, resistance: live.data.resistance }
      : { cadence_rpm: 0, resistance: 0 };
    const events = ENGINE.step(ui.game, dt, input);
    for (const event of events) handleEvent(event);

    const surge = ui.game.surgeTime > 0;
    if (ui.world) {
      ui.world.render(dt, {
        speed: ENGINE.effectiveSpeed(ui.game),
        lane: ui.game.lane,
        surge,
        time,
        objects: ui.game.objects,
      });
    }
    updateHud(live);
    if (ui.game.phase === 'finished') completeGame(ui.game.finishReason);
    return;
  }

  if (phase === 'finished') {
    ui.coastSpeed = ui.coastSpeed > 0.05 ? ui.coastSpeed * Math.exp(-dt * 1.5) : 0;
    if (ui.world && (ui.stageVisible || ui.coastSpeed > 0)) {
      ui.world.render(dt, {
        speed: ui.coastSpeed,
        lane: ui.game ? ui.game.lane : 1,
        surge: false,
        time,
        objects: null,
      });
    }
  }
}

function bindInput() {
  const dom = ui.dom;
  if (dom.left) dom.left.addEventListener('click', () => doSteer('left'));
  if (dom.right) dom.right.addEventListener('click', () => doSteer('right'));
  if (dom.end) dom.end.addEventListener('click', endCurrent);
  if (dom.start) dom.start.addEventListener('click', startGame);
  if (dom.again) dom.again.addEventListener('click', startGame);
  if (dom.change) dom.change.addEventListener('click', goIdleFromDone);
  if (dom.mute) {
    dom.mute.addEventListener('click', () => {
      ui.muted = !ui.muted;
      saveValue(STORAGE.muted, ui.muted ? '1' : '0');
      updateMuteButton();
      if (!ui.muted) {
        sound.ensure();
        sound.tone(620, 0.1, { type: 'triangle', gain: 0.035 });
      }
    });
  }

  window.addEventListener('keydown', (event) => {
    if (ui.phase !== 'running') return;
    const target = event.target;
    const tag = target && target.tagName ? target.tagName : '';
    if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || (target && target.isContentEditable)) return;
    if (event.ctrlKey || event.metaKey || event.altKey) return;
    let direction = null;
    if (event.key === 'ArrowLeft' || event.key === 'a' || event.key === 'A') direction = 'left';
    else if (event.key === 'ArrowRight' || event.key === 'd' || event.key === 'D') direction = 'right';
    if (!direction) return;
    event.preventDefault();
    if (event.repeat) return;
    doSteer(direction);
  });

  if (dom.canvas) {
    dom.canvas.addEventListener('pointerdown', (event) => {
      if (ui.phase !== 'running' || event.button > 0) return;
      ui.swipe = { id: event.pointerId, x: event.clientX, y: event.clientY };
    });
    dom.canvas.addEventListener('pointerup', (event) => {
      if (!ui.swipe || ui.swipe.id !== event.pointerId) return;
      const dx = event.clientX - ui.swipe.x;
      const dy = event.clientY - ui.swipe.y;
      ui.swipe = null;
      if (Math.abs(dx) >= 26 && Math.abs(dx) > Math.abs(dy) * 0.55) {
        doSteer(dx < 0 ? 'left' : 'right');
      }
    });
    dom.canvas.addEventListener('pointercancel', () => { ui.swipe = null; });
  }

  window.addEventListener('hashchange', leaveIfHidden);
  document.addEventListener('visibilitychange', () => {
    if (!document.hidden) {
      ui.lastFrame = performance.now();
      if (ui.world) ui.world.resize();
    }
  });
}

/* ------------------------------------------------------------------ mount */
function mount() {
  if (!ENGINE) {
    console.warn('Echelon Rush: game engine did not load.');
    return;
  }
  if (!document.getElementById('game')) return;
  cacheDom();
  ui.duration = readDuration();
  ui.best = readBest();
  ui.muted = readMuted();
  ui.reducedMotion = Boolean(window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches);

  buildHearts();
  buildDurations();
  updateBestLabel();
  updateMuteButton();

  try {
    ui.world = createWorld(ui.dom.canvas);
  } catch (error) {
    console.warn('Echelon Rush: WebGL unavailable', error);
    ui.world = null;
  }

  if (!ui.world) {
    if (ui.dom.fallback) ui.dom.fallback.hidden = false;
    if (ui.dom.idle) ui.dom.idle.hidden = true;
    if (ui.dom.hud) ui.dom.hud.hidden = true;
    if (ui.dom.done) ui.dom.done.hidden = true;
    if (ui.dom.countdown) ui.dom.countdown.hidden = true;
    if (ui.dom.root) ui.dom.root.dataset.unavailable = 'true';
  }

  bindInput();
  updateStartState();

  if (ui.world) {
    if (typeof ResizeObserver !== 'undefined' && ui.dom.viewport) {
      const observer = new ResizeObserver(() => { if (ui.world) ui.world.resize(); });
      observer.observe(ui.dom.viewport);
      if (ui.dom.canvas) observer.observe(ui.dom.canvas);
    }
    window.addEventListener('resize', () => { if (ui.world) ui.world.resize(); });
  }
  if (typeof IntersectionObserver !== 'undefined' && ui.dom.viewport) {
    const visibility = new IntersectionObserver((entries) => {
      ui.stageVisible = entries.some((entry) => entry.isIntersecting);
    }, { threshold: 0.02 });
    visibility.observe(ui.dom.viewport);
  }

  ui.lastFrame = performance.now();
  requestAnimationFrame(frame);
}

window.EchelonGame = {
  updateTelemetry,
  mount,
  get running() { return ui.phase === 'running' || ui.phase === 'countdown'; },
  _ui: ui,
};

if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', mount);
else mount();
