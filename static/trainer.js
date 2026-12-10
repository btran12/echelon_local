/*
 * Workout trainer: interval plans with live target resistance/cadence and
 * spoken cues.
 *
 * The plan engine (buildPlan / stateAt / buildCues) is pure and runs in Node
 * for tests. Everything below the DOM guard is the browser UI.
 *
 * Voice: Kokoro TTS (kokoro-js, one-time ~80 MB model download, cached by the
 * browser) with the built-in speech synthesiser as a fallback. Cue phrases are
 * a small closed vocabulary, so they are synthesised once and replayed from a
 * cache for the rest of the session.
 */
(function (root) {
  'use strict';

  const RESISTANCE_MIN = 1;
  const RESISTANCE_MAX = 32;
  const MIN_BLOCK_SECONDS = 15;

  const GOALS = {
    endurance: {
      label: 'Endurance',
      blurb: 'Long steady blocks that build your aerobic base. Comfortable resistance, quick-ish legs.',
      work: { seconds: 300, cadence: 90, resistance: 10, label: 'Endurance block' },
      rest: { seconds: 60, cadence: 65, resistance: 5, label: 'Easy spin' },
    },
    hiit: {
      label: 'HIIT',
      blurb: 'Short hard efforts with real recoveries. Meant to be uncomfortable, not impossible.',
      work: { seconds: 30, cadence: 105, resistance: 14, label: 'Hard effort' },
      rest: { seconds: 45, cadence: 60, resistance: 5, label: 'Recover' },
    },
    tempo: {
      label: 'Tempo',
      blurb: 'Sustained hard-but-controlled blocks. You can talk in short sentences, not sing.',
      work: { seconds: 480, cadence: 88, resistance: 13, label: 'Tempo block' },
      rest: { seconds: 120, cadence: 65, resistance: 6, label: 'Recover' },
    },
    climb: {
      label: 'Climb',
      blurb: 'Big resistance, low cadence, seated grind. Stay smooth rather than stomping.',
      work: { seconds: 180, cadence: 62, resistance: 20, label: 'Climb' },
      rest: { seconds: 90, cadence: 80, resistance: 7, label: 'Spin out' },
    },
    recovery: {
      label: 'Recovery',
      blurb: 'Gentle spinning to flush the legs. If it feels like training, back off.',
      work: { seconds: 240, cadence: 72, resistance: 4, label: 'Easy block' },
      rest: { seconds: 60, cadence: 65, resistance: 2, label: 'Soft pedal' },
    },
  };

  const GOAL_KEYS = Object.keys(GOALS);
  const DURATIONS = [10, 15, 20, 30, 45, 60];

  const clamp = (value, min, max) => Math.min(max, Math.max(min, value));
  const mmss = (seconds) => {
    const total = Math.max(0, Math.round(Number(seconds) || 0));
    return `${Math.floor(total / 60)}:${String(total % 60).padStart(2, '0')}`;
  };

  /* ---------------------------------------------------------------- plans */

  function buildPlan(options) {
    const opts = options || {};
    const goal = GOALS[opts.goal] ? opts.goal : 'endurance';
    const spec = GOALS[goal];
    const minutes = clamp(Math.round(Number(opts.minutes) || 30), 5, 120);
    const totalSeconds = minutes * 60;

    const warmupSeconds = clamp(Math.round((totalSeconds * 0.12) / 30) * 30, 120, 300);
    const cooldownSeconds = warmupSeconds;
    const body = Math.max(MIN_BLOCK_SECONDS, totalSeconds - warmupSeconds - cooldownSeconds);

    const intervals = [{
      kind: 'warmup',
      label: 'Warm up',
      seconds: warmupSeconds,
      cadence: clamp(spec.work.cadence - 20, 55, 75),
      resistance: clamp(spec.work.resistance - 6, RESISTANCE_MIN, RESISTANCE_MAX),
    }];

    // Alternate work and rest until the body is filled; the last block is
    // truncated so the plan always lands exactly on the requested duration.
    // When the body is shorter than one full cycle, shrink the work block so a
    // rest still fits instead of producing one unbroken effort.
    let workSeconds = spec.work.seconds;
    let restSeconds = spec.rest.seconds;
    if (body < workSeconds + restSeconds) {
      restSeconds = Math.max(MIN_BLOCK_SECONDS, Math.min(restSeconds, Math.round(body * 0.25)));
      workSeconds = Math.max(MIN_BLOCK_SECONDS, body - restSeconds);
    }

    let left = body;
    let index = 0;
    while (left >= MIN_BLOCK_SECONDS) {
      const isWork = index % 2 === 0;
      const block = isWork ? spec.work : spec.rest;
      const seconds = Math.min(isWork ? workSeconds : restSeconds, left);
      intervals.push({
        kind: isWork ? 'work' : 'rest',
        label: block.label,
        seconds,
        cadence: block.cadence,
        resistance: block.resistance,
      });
      left -= seconds;
      index += 1;
    }
    if (left > 0) intervals[intervals.length - 1].seconds += left;

    intervals.push({
      kind: 'cooldown',
      label: 'Cool down',
      seconds: cooldownSeconds,
      cadence: 60,
      resistance: 2,
    });

    return {
      goal,
      goalLabel: spec.label,
      minutes,
      totalSeconds,
      intervals,
    };
  }

  /** Where the rider is at `elapsed` seconds into the plan. */
  function stateAt(plan, elapsedSeconds) {
    const t = clamp(Number(elapsedSeconds) || 0, 0, plan.totalSeconds);
    let start = 0;
    for (let index = 0; index < plan.intervals.length; index += 1) {
      const interval = plan.intervals[index];
      const end = start + interval.seconds;
      if (t < end || index === plan.intervals.length - 1) {
        return {
          index,
          interval,
          start,
          offset: Math.max(0, t - start),
          remaining: Math.max(0, end - t),
          next: plan.intervals[index + 1] || null,
          totalRemaining: Math.max(0, plan.totalSeconds - t),
          progress: plan.totalSeconds ? t / plan.totalSeconds : 0,
        };
      }
      start = end;
    }
    return null;
  }

  function cueForInterval(interval) {
    const targets = `Resistance ${interval.resistance}, cadence ${interval.cadence}.`;
    if (interval.kind === 'warmup') return `Warm up. ${targets}`;
    if (interval.kind === 'cooldown') return `Cool down. ${targets}`;
    if (interval.kind === 'rest') return `Rest. ${targets}`;
    return `${interval.label}. ${targets}`;
  }

  /** Spoken cues, in order. The completion line is announced by the caller. */
  function buildCues(plan) {
    const cues = [];
    let at = 0;
    plan.intervals.forEach((interval, index) => {
      cues.push({ at, text: cueForInterval(interval) });
      if (index > 0 && interval.seconds >= 45) {
        cues.push({ at: at + interval.seconds - 10, text: 'Ten seconds.' });
      }
      if (interval.seconds >= 300) {
        cues.push({ at: at + Math.round(interval.seconds / 2), text: `Halfway. Hold cadence ${interval.cadence}.` });
      }
      at += interval.seconds;
    });
    // "Ten seconds" lands after a mid-block cue on long blocks.
    return cues.sort((left, right) => left.at - right.at);
  }

  function summarise(plan) {
    const work = plan.intervals.filter((interval) => interval.kind === 'work');
    const rests = plan.intervals.filter((interval) => interval.kind === 'rest');
    const warmup = plan.intervals[0];
    const cooldown = plan.intervals[plan.intervals.length - 1];
    const parts = [`${plan.minutes} min`, `warm up ${mmss(warmup.seconds)}`];
    if (work.length) {
      const sizes = new Set(work.map((interval) => interval.seconds));
      const size = sizes.size === 1 ? mmss(work[0].seconds) : 'mixed';
      parts.push(`${work.length} × ${size} ${plan.goalLabel.toLowerCase()}`);
    }
    if (rests.length) parts.push(`${rests.length} × ${mmss(rests[0].seconds)} rest`);
    parts.push(`cool down ${mmss(cooldown.seconds)}`);
    return parts.join(' · ');
  }

  const api = {
    GOALS,
    GOAL_KEYS,
    DURATIONS,
    RESISTANCE_MIN,
    RESISTANCE_MAX,
    buildPlan,
    stateAt,
    buildCues,
    cueForInterval,
    summarise,
    mmss,
  };

  root.EchelonTrainerPlans = api;
  if (typeof module === 'object' && module.exports) module.exports = api;
  if (typeof document === 'undefined') return;

  /* ------------------------------------------------------------------ ui */

  const STORAGE_KEY = 'echelon.trainer';
  const KOKORO_URL = 'https://cdn.jsdelivr.net/npm/kokoro-js@1/+esm';
  const KOKORO_MODEL = 'onnx-community/Kokoro-82M-v1.0-ONNX';
  const KOKORO_VOICE = 'af_heart';
  const TICK_MS = 250;

  const session = {
    goal: 'endurance',
    minutes: 30,
    plan: null,
    run: null,
    telemetry: null,
    muted: false,
  };

  const voice = {
    mode: 'idle',
    tts: null,
    cache: new Map(),
    pending: new Map(),
    audio: null,
    loadPromise: null,
  };

  const dom = {};
  const $ = (selector) => document.querySelector(selector);

  function rideHooks() {
    return window.EchelonRide || null;
  }

  function loadPrefs() {
    try {
      const saved = JSON.parse(localStorage.getItem(STORAGE_KEY) || '{}');
      if (GOALS[saved.goal]) session.goal = saved.goal;
      if (DURATIONS.includes(Number(saved.minutes))) session.minutes = Number(saved.minutes);
      session.muted = Boolean(saved.muted);
    } catch (error) { /* storage unavailable */ }
  }

  function savePrefs() {
    try {
      localStorage.setItem(STORAGE_KEY, JSON.stringify({
        goal: session.goal,
        minutes: session.minutes,
        muted: session.muted,
      }));
    } catch (error) { /* storage unavailable */ }
  }

  /* --------------------------------------------------------------- voice */

  function setVoiceLabel(text) {
    if (dom.voice) dom.voice.textContent = text;
  }

  function voiceLabel() {
    if (session.muted) return 'Voice: muted';
    if (voice.mode === 'loading') return 'Voice: loading Kokoro…';
    if (voice.mode === 'kokoro') return 'Voice: Kokoro';
    if (voice.mode === 'browser') return 'Voice: browser speech';
    return 'Voice: ready';
  }

  function wavBlob(samples, sampleRate) {
    const pcm = new Int16Array(samples.length);
    for (let index = 0; index < samples.length; index += 1) {
      pcm[index] = Math.max(-1, Math.min(1, samples[index])) * 0x7FFF;
    }
    const buffer = new ArrayBuffer(44 + pcm.length * 2);
    const view = new DataView(buffer);
    const writeText = (offset, text) => {
      for (let index = 0; index < text.length; index += 1) view.setUint8(offset + index, text.charCodeAt(index));
    };
    writeText(0, 'RIFF');
    view.setUint32(4, 36 + pcm.length * 2, true);
    writeText(8, 'WAVE');
    writeText(12, 'fmt ');
    view.setUint32(16, 16, true);
    view.setUint16(20, 1, true);
    view.setUint16(22, 1, true);
    view.setUint32(24, sampleRate, true);
    view.setUint32(28, sampleRate * 2, true);
    view.setUint16(32, 2, true);
    view.setUint16(34, 16, true);
    writeText(36, 'data');
    view.setUint32(40, pcm.length * 2, true);
    new Int16Array(buffer, 44).set(pcm);
    return new Blob([buffer], { type: 'audio/wav' });
  }

  function toBlobUrl(audio) {
    if (audio && typeof audio.toBlob === 'function') {
      return Promise.resolve(audio.toBlob()).then((blob) => URL.createObjectURL(blob));
    }
    const samples = audio && audio.audio ? audio.audio : audio;
    const rate = (audio && audio.sampling_rate) || 24000;
    if (!samples || !samples.length) throw new Error('Kokoro returned no audio');
    return Promise.resolve(URL.createObjectURL(wavBlob(samples, rate)));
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

  function ensureVoice() {
    if (voice.loadPromise) return voice.loadPromise;
    voice.mode = 'loading';
    setVoiceLabel(voiceLabel());
    voice.loadPromise = (async () => {
      try {
        const module = await withTimeout(import(KOKORO_URL), 20000, 'Kokoro import timed out');
        const tts = await withTimeout(
          module.KokoroTTS.from_pretrained(KOKORO_MODEL, { dtype: 'q8', device: 'wasm' }),
          180000,
          'Kokoro model load timed out',
        );
        const probe = await withTimeout(
          tts.generate('Ready.', { voice: KOKORO_VOICE }),
          60000,
          'Kokoro synthesis timed out',
        );
        voice.cache.set('Ready.', await toBlobUrl(probe));
        voice.tts = tts;
        voice.mode = 'kokoro';
      } catch (error) {
        console.warn('Kokoro voice unavailable, falling back to browser speech', error);
        voice.mode = 'browser';
      }
      setVoiceLabel(voiceLabel());
    })();
    return voice.loadPromise;
  }

  function synthesize(text) {
    if (!voice.tts) return Promise.reject(new Error('Kokoro is not ready'));
    if (voice.cache.has(text)) return Promise.resolve(voice.cache.get(text));
    if (voice.pending.has(text)) return voice.pending.get(text);
    const task = voice.tts.generate(text, { voice: KOKORO_VOICE })
      .then(toBlobUrl)
      .then((url) => {
        voice.cache.set(text, url);
        voice.pending.delete(text);
        return url;
      })
      .catch((error) => {
        voice.pending.delete(text);
        throw error;
      });
    voice.pending.set(text, task);
    return task;
  }

  function browserSpeak(text) {
    try {
      if (!window.speechSynthesis) return;
      window.speechSynthesis.cancel();
      const utterance = new SpeechSynthesisUtterance(text);
      utterance.rate = 1.02;
      utterance.pitch = 1;
      window.speechSynthesis.speak(utterance);
    } catch (error) { /* no speech engine */ }
  }

  function playUrl(url, text) {
    try {
      if (voice.audio) voice.audio.pause();
      const audio = new Audio(url);
      voice.audio = audio;
      audio.play().catch(() => browserSpeak(text));
    } catch (error) {
      browserSpeak(text);
    }
  }

  function speak(text) {
    if (session.muted || !text) return;
    const cached = voice.cache.get(text);
    if (cached) {
      playUrl(cached, text);
      return;
    }
    if (voice.tts) {
      synthesize(text).then((url) => playUrl(url, text)).catch(() => browserSpeak(text));
      return;
    }
    browserSpeak(text);
  }

  function cueTexts(plan) {
    const texts = ['Session complete. Great work.'];
    buildCues(plan).forEach((cue) => {
      if (!texts.includes(cue.text)) texts.push(cue.text);
    });
    return texts;
  }

  async function warmVoice(plan) {
    await ensureVoice();
    if (voice.mode !== 'kokoro') return;
    const texts = cueTexts(plan);
    let done = 0;
    for (const text of texts) {
      if (!voice.cache.has(text)) {
        try {
          await synthesize(text);
        } catch (error) { /* fall back per cue */ }
      }
      done += 1;
      if (!session.muted) setVoiceLabel(`Voice: preparing ${done}/${texts.length}`);
    }
    setVoiceLabel(voiceLabel());
  }

  /* ----------------------------------------------------------- plan setup */

  function plan() {
    return buildPlan({ goal: session.goal, minutes: session.minutes });
  }

  function renderSetup() {
    const current = plan();
    if (dom.goals) {
      Array.from(dom.goals.querySelectorAll('button')).forEach((button) => {
        button.classList.toggle('is-active', button.dataset.goal === session.goal);
      });
    }
    if (dom.durations) {
      Array.from(dom.durations.querySelectorAll('button')).forEach((button) => {
        button.classList.toggle('is-active', Number(button.dataset.minutes) === session.minutes);
      });
    }
    if (dom.summary) dom.summary.textContent = summarise(current);
    if (dom.blurb) dom.blurb.textContent = GOALS[session.goal].blurb;
    if (dom.preview) renderBars(dom.preview, current, -1);
  }

  function renderBars(container, planIn, activeIndex) {
    if (!container) return;
    container.innerHTML = '';
    planIn.intervals.forEach((interval, index) => {
      const bar = document.createElement('span');
      bar.className = `trainer-bar ${interval.kind}`;
      if (index === activeIndex) bar.classList.add('is-active');
      else if (index < activeIndex) bar.classList.add('is-done');
      bar.style.flexGrow = String(Math.max(1, interval.seconds));
      bar.title = `${interval.label} · ${mmss(interval.seconds)} · resistance ${interval.resistance}, cadence ${interval.cadence}`;
      container.appendChild(bar);
    });
  }

  /* ----------------------------------------------------------- live session */

  function elapsedSeconds() {
    const run = session.run;
    if (!run) return 0;
    const now = run.pausedAt === null ? Date.now() : run.pausedAt;
    return clamp((now - run.startedAt - run.pausedMs) / 1000, 0, run.plan.totalSeconds);
  }

  function startPlan() {
    if (session.run) return;
    const planIn = plan();
    session.plan = planIn;
    session.run = {
      plan: planIn,
      cues: buildCues(planIn),
      nextCue: 0,
      startedAt: Date.now(),
      pausedMs: 0,
      pausedAt: null,
      timer: null,
    };
    if (dom.setup) dom.setup.hidden = true;
    if (dom.session) dom.session.hidden = false;
    if (dom.pause) dom.pause.textContent = 'Pause';
    renderBars(dom.bars, planIn, 0);
    if (dom.hint) dom.hint.textContent = 'Following the plan. Targets update automatically.';

    const hooks = rideHooks();
    if (hooks && !hooks.isConnected()) {
      speak('No bike connected. Follow the targets on screen.');
    }
    if (hooks) hooks.startWorkout();

    session.run.timer = setInterval(tick, TICK_MS);
    tick();
    warmVoice(planIn).catch(() => {});
  }

  function tick() {
    const run = session.run;
    if (!run) return;
    const elapsed = elapsedSeconds();
    if (elapsed >= run.plan.totalSeconds) {
      finishPlan(true);
      return;
    }
    const at = stateAt(run.plan, elapsed);
    renderSession(elapsed, at);

    while (run.nextCue < run.cues.length) {
      const cue = run.cues[run.nextCue];
      if (cue.at > elapsed) break;
      run.nextCue += 1;
      // Do not replay cues that a Skip jumped over.
      if (cue.at >= elapsed - 1) speak(cue.text);
    }
  }

  function targetClass(actual, target, tolerance) {
    if (actual === null || actual === undefined || Number.isNaN(Number(actual))) return '';
    const delta = Number(actual) - Number(target);
    if (Math.abs(delta) <= tolerance) return 'is-good';
    return delta < 0 ? 'is-low' : 'is-high';
  }

  function renderSession(elapsed, at) {
    if (!at) return;
    const interval = at.interval;
    if (dom.phase) dom.phase.textContent = interval.label;
    if (dom.clock) dom.clock.textContent = `${mmss(elapsed)} / ${mmss(session.plan.totalSeconds)}`;
    if (dom.targetResistance) dom.targetResistance.textContent = String(interval.resistance);
    if (dom.targetCadence) dom.targetCadence.textContent = String(interval.cadence);
    if (dom.remaining) {
      dom.remaining.textContent = at.next
        ? `${mmss(at.remaining)} left in this block`
        : `${mmss(at.remaining)} to the finish`;
    }
    if (dom.next) {
      dom.next.textContent = at.next
        ? `Next: ${at.next.label} · resistance ${at.next.resistance}, cadence ${at.next.cadence}`
        : 'Last block';
    }
    if (dom.progressFill) dom.progressFill.style.width = `${Math.round(at.progress * 100)}%`;
    if (dom.progress) dom.progress.setAttribute('aria-valuenow', String(Math.round(at.progress * 100)));

    const telemetry = session.telemetry;
    if (dom.actualCadence) {
      const cadence = telemetry ? telemetry.cadence_rpm : null;
      dom.actualCadence.textContent = cadence === null || cadence === undefined ? 'now —' : `now ${cadence}`;
      dom.actualCadence.className = `trainer-actual ${targetClass(cadence, interval.cadence, 5)}`;
    }
    if (dom.actualResistance) {
      const resistance = telemetry ? telemetry.resistance : null;
      dom.actualResistance.textContent = resistance === null || resistance === undefined ? 'now —' : `now ${resistance}`;
      dom.actualResistance.className = `trainer-actual ${targetClass(resistance, interval.resistance, 1)}`;
    }
    if (dom.bars) {
      Array.from(dom.bars.children).forEach((bar, index) => {
        bar.classList.toggle('is-active', index === at.index);
        bar.classList.toggle('is-done', index < at.index);
      });
    }
  }

  function finishPlan(completed) {
    const run = session.run;
    if (!run) return;
    clearInterval(run.timer);
    session.run = null;
    if (completed) speak('Session complete. Great work.');
    const hooks = rideHooks();
    if (hooks) hooks.stopWorkout();
    if (dom.session) dom.session.hidden = true;
    if (dom.setup) dom.setup.hidden = false;
    if (dom.hint) {
      dom.hint.textContent = completed
        ? 'Plan complete. Nice work.'
        : 'Plan ended. Start again whenever you are ready.';
    }
    renderSetup();
  }

  function togglePause() {
    const run = session.run;
    if (!run) return;
    if (run.pausedAt === null) {
      run.pausedAt = Date.now();
      if (dom.pause) dom.pause.textContent = 'Resume';
      if (dom.phase) dom.phase.textContent = 'Paused';
    } else {
      run.pausedMs += Date.now() - run.pausedAt;
      run.pausedAt = null;
      if (dom.pause) dom.pause.textContent = 'Pause';
      tick();
    }
  }

  function skipBlock() {
    const run = session.run;
    if (!run) return;
    const at = stateAt(run.plan, elapsedSeconds());
    if (!at || !at.next) {
      finishPlan(true);
      return;
    }
    run.startedAt -= at.remaining * 1000;
    tick();
  }

  function updateTelemetry(telemetry) {
    session.telemetry = telemetry || null;
    if (!session.run) return;
    const elapsed = elapsedSeconds();
    renderSession(elapsed, stateAt(session.run.plan, elapsed));
  }

  /* ---------------------------------------------------------------- mount */

  function toggleMute() {
    session.muted = !session.muted;
    if (dom.mute) {
      dom.mute.setAttribute('aria-pressed', String(session.muted));
      dom.mute.textContent = session.muted ? 'Unmute' : 'Mute';
    }
    if (session.muted && window.speechSynthesis) window.speechSynthesis.cancel();
    if (session.muted && voice.audio) voice.audio.pause();
    savePrefs();
    setVoiceLabel(voiceLabel());
  }

  function mount() {
    dom.root = $('#train');
    if (!dom.root) return;
    dom.setup = $('#trainerSetup');
    dom.session = $('#trainerSession');
    dom.goals = $('#trainerGoals');
    dom.durations = $('#trainerDuration');
    dom.summary = $('#trainerSummary');
    dom.blurb = $('#trainerBlurb');
    dom.preview = $('#trainerPreview');
    dom.hint = $('#trainerHint');
    dom.voice = $('#trainerVoice');
    dom.mute = $('#trainerMute');
    dom.phase = $('#trainerPhase');
    dom.clock = $('#trainerClock');
    dom.targetResistance = $('#trainerTargetResistance');
    dom.targetCadence = $('#trainerTargetCadence');
    dom.actualResistance = $('#trainerActualResistance');
    dom.actualCadence = $('#trainerActualCadence');
    dom.remaining = $('#trainerRemaining');
    dom.next = $('#trainerNext');
    dom.progress = $('#trainerProgress');
    dom.progressFill = $('#trainerProgressFill');
    dom.bars = $('#trainerBars');
    dom.pause = $('#trainerPause');

    loadPrefs();

    if (dom.goals) {
      dom.goals.innerHTML = '';
      GOAL_KEYS.forEach((key) => {
        const button = document.createElement('button');
        button.type = 'button';
        button.dataset.goal = key;
        button.textContent = GOALS[key].label;
        button.addEventListener('click', () => {
          session.goal = key;
          savePrefs();
          renderSetup();
        });
        dom.goals.appendChild(button);
      });
    }
    if (dom.durations) {
      dom.durations.innerHTML = '';
      DURATIONS.forEach((minutes) => {
        const button = document.createElement('button');
        button.type = 'button';
        button.dataset.minutes = String(minutes);
        button.textContent = `${minutes} min`;
        button.addEventListener('click', () => {
          session.minutes = minutes;
          savePrefs();
          renderSetup();
        });
        dom.durations.appendChild(button);
      });
    }

    const startButton = $('#trainerStart');
    if (startButton) startButton.addEventListener('click', startPlan);
    const stopButton = $('#trainerStop');
    if (stopButton) stopButton.addEventListener('click', () => finishPlan(false));
    const pauseButton = $('#trainerPause');
    if (pauseButton) pauseButton.addEventListener('click', togglePause);
    const skipButton = $('#trainerSkip');
    if (skipButton) skipButton.addEventListener('click', skipBlock);
    if (dom.mute) {
      dom.mute.setAttribute('aria-pressed', String(session.muted));
      dom.mute.textContent = session.muted ? 'Unmute' : 'Mute';
      dom.mute.addEventListener('click', toggleMute);
    }

    renderSetup();
    setVoiceLabel(voiceLabel());
  }

  window.EchelonTrainer = {
    mount,
    updateTelemetry,
    startPlan,
    stopPlan: () => finishPlan(false),
    get running() { return Boolean(session.run); },
    _session: session,
  };

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', mount);
  else mount();
})(typeof globalThis === 'object' ? globalThis : this);
