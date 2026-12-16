/*
 * Workout trainer: interval plans with live target resistance/cadence, spoken
 * coaching, a live chart and a session summary.
 *
 * The plan engine (buildPlan / stateAt / buildCues / computeSessionStats) is
 * pure and runs in Node for tests. Everything below the DOM guard is the UI.
 *
 * Voice: Kokoro TTS (kokoro-js) runs in a dedicated Web Worker. The model is
 * ~80 MB of ONNX plus the WASM runtime; doing that on the main thread is what
 * used to freeze the app the first time a plan started. If a worker cannot be
 * used, the built-in speech synthesiser takes over and the label says so.
 */
(function (root) {
  'use strict';

  const RESISTANCE_MIN = 1;
  const RESISTANCE_MAX = 32;
  const MIN_BLOCK_SECONDS = 15;
  const LEVEL_MIN = 1;
  const LEVEL_MAX = 5;
  const LEVEL_RESISTANCE_STEP = 2;
  const LEVEL_CADENCE_STEP = 3;
  // Under-target coaching: how long the rider has to stay below before the
  // trainer says anything, and how long it then stays quiet for.
  const PUSH_AFTER_SECONDS = 12;
  const PUSH_COOLDOWN_SECONDS = 22;
  const TELEMETRY_STALE_MS = 8000;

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

  const LEVELS = [
    { level: 1, label: 'Easy' },
    { level: 2, label: 'Steady' },
    { level: 3, label: 'Standard' },
    { level: 4, label: 'Hard' },
    { level: 5, label: 'Beast' },
  ];

  const DURATIONS = [10, 15, 20, 30, 45, 60];

  // A bigger vocabulary keeps the coaching from sounding like a loop; every
  // line stays short so Kokoro synthesises and caches it quickly.
  const ENCOURAGEMENTS = [
    'Nice rhythm. Keep it up.',
    'You are doing great.',
    'Smooth and steady.',
    'Strong work. Hold this.',
    'Stay relaxed and keep pedalling.',
    'This is where it counts.',
    'Great pace. Keep going.',
    'You have got this.',
    'Right on target. Nicely done.',
    'Beautiful cadence. Stay there.',
    'Legs are turning well.',
    'Breathe deep and hold the pace.',
    'That is the effort I want.',
    'Settle in. You are strong here.',
    'Keep the pressure smooth.',
    'You are making this look easy.',
    'Hold that rhythm a little longer.',
    'Do not let the pace slip.',
    'Shoulders loose, legs working.',
    'Steady breathing, steady legs.',
    'That is it. Keep spinning.',
    'Quiet upper body, strong legs.',
    'Good. Stay with it.',
    'One more push. You are fine.',
  ];
  const REST_LINES = [
    'Good work. Catch your breath.',
    'Nice. Recover for the next effort.',
    'Breathe. Next block is coming.',
    'Let the legs spin out.',
    'Easy now. You earned this rest.',
    'Heart rate coming down. Well done.',
    'Sip some water if you need it.',
    'Nice recovery. Stay loose.',
    'Keep the legs moving gently.',
    'Rest is part of the plan. Use it.',
  ];
  // Only spoken when the rider has been under target for a while.
  const PUSH_LINES = {
    cadence: [
      'Pick the cadence up a little.',
      'Legs are slowing. Lift the rpm.',
      'A few more revolutions per minute.',
      'Spin it back up to target.',
      'Quick feet. Close the gap.',
      'Cadence is drifting. Bring it back.',
    ],
    resistance: [
      'Add a little resistance.',
      'You are under target. Turn it up.',
      'Push the resistance up a notch.',
      'A bit more gear to hit the target.',
      'Resistance is low. Wind it on.',
    ],
    both: [
      'You are under on both. Lift resistance and cadence.',
      'Push both numbers back up. You can do this.',
      'Catch the targets again. Strong and smooth.',
    ],
    rest: [
      'Keep the legs turning, even gently.',
      'Do not stop moving. Easy spin.',
      'Soft pedal. Keep the blood flowing.',
    ],
  };
  const COUNTDOWN = ['One.', 'Two.', 'Three.', 'Four.', 'Five.', 'Six.', 'Seven.', 'Eight.', 'Nine.', 'Ten.'];

  // Rotated per block so consecutive target calls do not share a sentence shape.
  const TARGET_TEMPLATES = [
    (interval) => `resistance ${interval.resistance}, cadence ${interval.cadence}`,
    (interval) => `resistance ${interval.resistance} at ${interval.cadence} rpm`,
    (interval) => `targets, resistance ${interval.resistance} and cadence ${interval.cadence}`,
    (interval) => `resistance ${interval.resistance}, ${interval.cadence} rpm on the legs`,
  ];

  // How long after its due moment a spoken line is still worth saying. A
  // countdown number read late is worse than silence, encouragement can wait a
  // few seconds, and a block's targets are worth a little more slack.
  const SPEECH_BUDGET_MS = { count: 900, target: 6000, cheer: 4500 };

  function speechStillUseful(kind, waitedMs) {
    const budget = SPEECH_BUDGET_MS[kind];
    return Number(waitedMs) <= (budget === undefined ? SPEECH_BUDGET_MS.cheer : budget);
  }

  const clamp = (value, min, max) => Math.min(max, Math.max(min, value));
  const num = (value) => (typeof value === 'number' && Number.isFinite(value) ? value : null);
  const mean = (values) => (values.length ? values.reduce((sum, value) => sum + value, 0) / values.length : null);

  const mmss = (seconds) => {
    const total = Math.max(0, Math.round(Number(seconds) || 0));
    return `${Math.floor(total / 60)}:${String(total % 60).padStart(2, '0')}`;
  };

  /* ---------------------------------------------------------------- plans */

  function levelInfo(level) {
    return LEVELS[clamp(Math.round(Number(level) || 3), LEVEL_MIN, LEVEL_MAX) - 1];
  }

  function levelOffset(level) {
    const value = clamp(Math.round(Number(level) || 3), LEVEL_MIN, LEVEL_MAX);
    return {
      level: value,
      resistance: (value - 3) * LEVEL_RESISTANCE_STEP,
      cadence: (value - 3) * LEVEL_CADENCE_STEP,
    };
  }

  function levelTargets(interval, level) {
    const offset = levelOffset(level);
    return {
      resistance: clamp(interval.resistance + offset.resistance, RESISTANCE_MIN, RESISTANCE_MAX),
      cadence: clamp(interval.cadence + offset.cadence, 50, 120),
    };
  }

  function buildPlan(options) {
    const opts = options || {};
    const goal = GOALS[opts.goal] ? opts.goal : 'endurance';
    const spec = GOALS[goal];
    const minutes = clamp(Math.round(Number(opts.minutes) || 30), 5, 120);
    const level = levelOffset(opts.level).level;
    const totalSeconds = minutes * 60;

    const warmupSeconds = clamp(Math.round((totalSeconds * 0.12) / 30) * 30, 120, 300);
    const cooldownSeconds = warmupSeconds;
    const body = Math.max(MIN_BLOCK_SECONDS, totalSeconds - warmupSeconds - cooldownSeconds);

    const base = [{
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
      base.push({
        kind: isWork ? 'work' : 'rest',
        label: block.label,
        seconds,
        cadence: block.cadence,
        resistance: block.resistance,
      });
      left -= seconds;
      index += 1;
    }
    if (left > 0) base[base.length - 1].seconds += left;

    base.push({ kind: 'cooldown', label: 'Cool down', seconds: cooldownSeconds, cadence: 60, resistance: 2 });

    const intervals = base.map((interval) => ({ ...interval, ...levelTargets(interval, level) }));
    return { goal, goalLabel: spec.label, minutes, level, totalSeconds, intervals };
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

  function cueForInterval(interval, variant) {
    const lead = interval.kind === 'warmup' ? 'Warm up'
      : interval.kind === 'cooldown' ? 'Cool down'
        : interval.kind === 'rest' ? 'Rest'
          : interval.label;
    const template = TARGET_TEMPLATES[Math.abs(Math.round(Number(variant) || 0)) % TARGET_TEMPLATES.length];
    const body = template(interval);
    return `${lead}. ${body.charAt(0).toUpperCase()}${body.slice(1)}.`;
  }

  /**
   * Spoken cues in order: the targets at each block change, encouragement
   * through the block, and a full ten-to-one countdown into every change.
   * Lines are picked from rotating pools so a long plan never repeats the same
   * sentence twice in a row. The completion line is announced by the caller.
   */
  function buildCues(plan) {
    const cues = [];
    let at = 0;
    let phrase = 0;

    plan.intervals.forEach((interval, index) => {
      const end = at + interval.seconds;
      cues.push({ at, text: cueForInterval(interval, index), kind: 'target' });

      // Count all the way down from ten, once per block change.
      if (interval.seconds >= 14) {
        for (let second = 10; second >= 1; second -= 1) {
          cues.push({ at: end - second, text: COUNTDOWN[second - 1], kind: 'count' });
        }
      }

      // Encouragement through the block, not only at its edges.
      if (interval.kind === 'work' || interval.kind === 'warmup') {
        const marks = [];
        if (interval.seconds >= 25) marks.push(Math.round(interval.seconds * 0.35));
        // The 35% mark and the fixed 75 s mark can land within a second of
        // each other on medium blocks; keep the spoken lines well apart.
        for (let mark = 75; mark < interval.seconds - 15; mark += 55) {
          if (marks.every((existing) => Math.abs(mark - existing) >= 12)) marks.push(mark);
        }
        marks.forEach((mark) => {
          cues.push({ at: at + mark, text: ENCOURAGEMENTS[phrase++ % ENCOURAGEMENTS.length], kind: 'cheer' });
        });
      } else if (interval.kind === 'rest' && interval.seconds >= 30) {
        const marks = [Math.round(interval.seconds * 0.5)];
        if (interval.seconds >= 110) marks.push(Math.round(interval.seconds * 0.8));
        marks.forEach((mark) => {
          cues.push({ at: at + mark, text: REST_LINES[phrase++ % REST_LINES.length], kind: 'cheer' });
        });
      }

      at = end;
    });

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

  /** Aggregate the telemetry captured during a session. */
  function computeSessionStats(samples) {
    const list = samples || [];
    const cadences = list.map((sample) => num(sample.cadence)).filter((value) => value !== null);
    const resistances = list.map((sample) => num(sample.resistance)).filter((value) => value !== null);
    // Only judge "on target" where the bike actually reported something;
    // otherwise a ride with no telemetry reads as 0% instead of unknown.
    const measured = list.filter((sample) => num(sample.cadence) !== null || num(sample.resistance) !== null);
    const onTarget = measured.filter((sample) => (
      num(sample.cadence) !== null && num(sample.resistance) !== null
      && Math.abs(sample.cadence - sample.targetCadence) <= 5
      && Math.abs(sample.resistance - sample.targetResistance) <= 1
    )).length;

    const avgCadence = mean(cadences);
    const avgResistance = mean(resistances);
    return {
      samples: measured.length,
      avgCadence: avgCadence === null ? null : Math.round(avgCadence * 10) / 10,
      maxCadence: cadences.length ? Math.max(...cadences) : null,
      avgResistance: avgResistance === null ? null : Math.round(avgResistance * 10) / 10,
      maxResistance: resistances.length ? Math.max(...resistances) : null,
      onTargetPct: measured.length ? Math.round((onTarget / measured.length) * 100) : null,
    };
  }

  const api = {
    GOALS,
    GOAL_KEYS,
    LEVELS,
    LEVEL_MIN,
    LEVEL_MAX,
    DURATIONS,
    ENCOURAGEMENTS,
    REST_LINES,
    PUSH_LINES,
    COUNTDOWN,
    RESISTANCE_MIN,
    RESISTANCE_MAX,
    buildPlan,
    stateAt,
    buildCues,
    cueForInterval,
    summarise,
    computeSessionStats,
    pushDecision,
    speechStillUseful,
    SPEECH_BUDGET_MS,
    PUSH_AFTER_SECONDS,
    PUSH_COOLDOWN_SECONDS,
    levelInfo,
    levelTargets,
    mmss,
  };

  root.EchelonTrainerPlans = api;
  if (typeof module === 'object' && module.exports) module.exports = api;
  if (typeof document === 'undefined') return;

  /* ------------------------------------------------------------------ ui */

  const STORAGE_KEY = 'echelon.trainer';
  const KOKORO_VOICE = 'af_heart';
  const TICK_MS = 250;
  const CHART_POINTS = 600;
  const KMH_PER_RPM = 0.37497622;
  // Lines are generated well ahead of the plan so playback hits the cache.
  const PREFETCH_AHEAD_SECONDS = 120;
  const SPEECH_MAX_QUEUE = 8;
  // Hard stop for a line whose audio never reports that it finished. A number
  // that is still "playing" a second later would hold up the countdown behind
  // it, so counts get a much shorter leash than sentences.
  const SPEECH_MAX_LINE_MS = 15000;
  const SPEECH_COUNT_GUARD_MS = 1500;

  const session = {
    goal: 'endurance',
    minutes: 30,
    level: 3,
    plan: null,
    run: null,
    telemetry: null,
    muted: false,
    samples: [],
    chart: [],
    distanceStart: null,
    distanceEnd: null,
    lastSampleSecond: -1,
    justSkipped: false,
    watch: { cadenceSince: null, resistanceSince: null, lastAt: -999, line: 0 },
  };

  // Runs the model where it cannot block the UI.
  const VOICE_WORKER = `
let ready = null;
let model = null;
const MODEL = 'onnx-community/Kokoro-82M-v1.0-ONNX';

self.onmessage = async (event) => {
  const data = event.data || {};
  try {
    if (data.type === 'init') {
      ready = ready || (async () => {
        const module = await import('https://cdn.jsdelivr.net/npm/kokoro-js@1/+esm');
        model = await module.KokoroTTS.from_pretrained(MODEL, { dtype: 'q8', device: 'wasm' });
        await model.generate('Ready.', { voice: data.voice });
      })();
      await ready;
      self.postMessage({ id: data.id, ok: true });
      return;
    }
    if (data.type === 'speak') {
      if (ready) await ready;
      if (!model) throw new Error('voice model is not loaded');
      const audio = await model.generate(data.text, { voice: data.voice });
      const buffer = audio && typeof audio.toBlob === 'function'
        ? await audio.toBlob().arrayBuffer()
        : encodeWav(audio);
      self.postMessage({ id: data.id, ok: true, buffer }, [buffer]);
      return;
    }
    throw new Error('unknown voice request');
  } catch (error) {
    self.postMessage({ id: data.id, ok: false, error: String((error && error.message) || error) });
  }
};

function encodeWav(audio) {
  const samples = audio && audio.audio ? audio.audio : audio;
  const rate = (audio && audio.sampling_rate) || 24000;
  const pcm = new Int16Array(samples.length);
  for (let index = 0; index < samples.length; index += 1) {
    pcm[index] = Math.max(-1, Math.min(1, samples[index])) * 0x7fff;
  }
  const buffer = new ArrayBuffer(44 + pcm.length * 2);
  const view = new DataView(buffer);
  const write = (offset, text) => {
    for (let index = 0; index < text.length; index += 1) view.setUint8(offset + index, text.charCodeAt(index));
  };
  write(0, 'RIFF');
  view.setUint32(4, 36 + pcm.length * 2, true);
  write(8, 'WAVE');
  write(12, 'fmt ');
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true);
  view.setUint16(22, 1, true);
  view.setUint32(24, rate, true);
  view.setUint32(28, rate * 2, true);
  view.setUint16(32, 2, true);
  view.setUint16(34, 16, true);
  write(36, 'data');
  view.setUint32(40, pcm.length * 2, true);
  new Int16Array(buffer, 44).set(pcm);
  return buffer;
}
`;

  const voice = {
    mode: 'idle',
    worker: null,
    seq: 0,
    pending: new Map(),
    cache: new Map(),
    fetching: false,
    loadPromise: null,
  };

  // The playback queue: one line at a time, in plan order.
  const speech = { queue: [], current: null, guard: null, audio: null, log: [] };

  const dom = {};
  const $ = (selector) => document.querySelector(selector);

  function bridge() {
    return window.EchelonRide || null;
  }

  function loadPrefs() {
    try {
      const saved = JSON.parse(localStorage.getItem(STORAGE_KEY) || '{}');
      if (GOALS[saved.goal]) session.goal = saved.goal;
      if (DURATIONS.includes(Number(saved.minutes))) session.minutes = Number(saved.minutes);
      if (Number(saved.level) >= LEVEL_MIN && Number(saved.level) <= LEVEL_MAX) session.level = Number(saved.level);
      session.muted = Boolean(saved.muted);
    } catch (error) { /* storage unavailable */ }
  }

  function savePrefs() {
    try {
      localStorage.setItem(STORAGE_KEY, JSON.stringify({
        goal: session.goal,
        minutes: session.minutes,
        level: session.level,
        muted: session.muted,
      }));
    } catch (error) { /* storage unavailable */ }
  }

  /* --------------------------------------------------------------- voice */

  function setVoiceLabel(text) {
    if (dom.voice) dom.voice.textContent = text || voiceLabel();
  }

  function voiceLabel() {
    if (session.muted) return 'Voice: muted';
    if (voice.mode === 'loading') return 'Voice: loading Kokoro in the background…';
    if (voice.mode === 'kokoro') return 'Voice: Kokoro';
    if (voice.mode === 'browser') return 'Voice: browser speech';
    return 'Voice: ready';
  }

  function voiceWorker() {
    if (voice.worker) return voice.worker;
    if (typeof Worker === 'undefined') return null;
    try {
      const url = URL.createObjectURL(new Blob([VOICE_WORKER], { type: 'text/javascript' }));
      const worker = new Worker(url, { type: 'module' });
      worker.onmessage = (event) => {
        const message = event.data || {};
        const entry = voice.pending.get(message.id);
        if (!entry) return;
        voice.pending.delete(message.id);
        clearTimeout(entry.timer);
        if (message.ok) entry.resolve(message);
        else entry.reject(new Error(message.error || 'voice failed'));
      };
      worker.onerror = () => failVoice('worker error');
      voice.worker = worker;
      return worker;
    } catch (error) {
      return null;
    }
  }

  function failVoice(reason) {
    voice.mode = 'browser';
    if (voice.worker) {
      try { voice.worker.terminate(); } catch (error) { /* already gone */ }
      voice.worker = null;
    }
    voice.pending.forEach((entry) => {
      clearTimeout(entry.timer);
      entry.reject(new Error(reason || 'voice unavailable'));
    });
    voice.pending.clear();
    setVoiceLabel();
  }

  function voiceCall(type, payload, timeoutMs) {
    const worker = voiceWorker();
    if (!worker) return Promise.reject(new Error('no voice worker'));
    return new Promise((resolve, reject) => {
      const id = ++voice.seq;
      const timer = setTimeout(() => {
        voice.pending.delete(id);
        reject(new Error('voice request timed out'));
      }, timeoutMs);
      voice.pending.set(id, { resolve, reject, timer });
      worker.postMessage({ id, type, voice: KOKORO_VOICE, ...payload });
    });
  }

  function ensureVoice() {
    if (voice.loadPromise) return voice.loadPromise;
    if (typeof Worker === 'undefined') {
      voice.mode = 'browser';
      setVoiceLabel();
      return Promise.resolve();
    }
    voice.mode = 'loading';
    setVoiceLabel();
    voice.loadPromise = voiceCall('init', {}, 300000)
      .then(() => { voice.mode = 'kokoro'; setVoiceLabel(); })
      .catch((error) => {
        console.warn('Kokoro voice unavailable, using browser speech', error);
        failVoice('load failed');
      });
    return voice.loadPromise;
  }

  function browserLine(item) {
    try {
      // Muting clears the queue, but an audio error can land a fallback here
      // after that, so the flag is checked again at the point of speech.
      if (session.muted || !window.speechSynthesis) {
        endLine(item);
        return;
      }
      const utterance = new SpeechSynthesisUtterance(item.text);
      // Numbers get a brisker read so each one fits inside its own second.
      utterance.rate = item.kind === 'count' ? 1.25 : 1.02;
      utterance.pitch = 1;
      utterance.onend = () => endLine(item);
      utterance.onerror = () => endLine(item);
      window.speechSynthesis.speak(utterance);
    } catch (error) {
      endLine(item);
    }
  }

  function playLine(url, item) {
    // A line that was cut while its audio was being prepared stays silent.
    if (speech.current !== item) return;
    try {
      if (speech.audio) {
        try { speech.audio.pause(); } catch (error) { /* already stopped */ }
      }
      const audio = new Audio(url);
      if (item.kind === 'count') audio.playbackRate = 1.15;
      speech.audio = audio;
      audio.onended = () => endLine(item);
      audio.onerror = () => { endLine(item); browserLine(item); };
      audio.play().catch(() => { endLine(item); browserLine(item); });
    } catch (error) {
      endLine(item);
      browserLine(item);
    }
  }

  function startLine(item) {
    const cached = voice.cache.get(item.text);
    if (cached) {
      playLine(cached, item);
      return;
    }
    if (voice.mode === 'kokoro') {
      // Synthesising now would land the line late. A countdown read late is
      // worse than no countdown at all (the clock carries those), and a block's
      // targets must not wait on the model: speak them with the instant browser
      // voice, and cache the Kokoro version for the next time the phrase comes
      // around.
      if (item.kind === 'count') {
        endLine(item);
        return;
      }
      if (item.kind === 'target') {
        browserLine(item);
        synthesize(item.text).catch(() => {});
        return;
      }
      synthesize(item.text)
        .then((url) => playLine(url, item))
        .catch(() => browserLine(item));
      return;
    }
    browserLine(item);
  }

  /** Stop whatever is playing without touching the queue. */
  function stopPlayback() {
    const item = speech.current;
    if (speech.audio) {
      try { speech.audio.pause(); } catch (error) { /* already stopped */ }
    }
    if (window.speechSynthesis) window.speechSynthesis.cancel();
    if (item) endLine(item);
  }

  function endLine(item) {
    if (speech.current !== item) return;
    speech.current = null;
    clearTimeout(speech.guard);
    pumpSpeech();
  }

  function remember(entry) {
    speech.log.push(entry);
    if (speech.log.length > 60) speech.log.shift();
  }

  /** Insert by urgency so a block's targets are not stuck behind chatter. */
  function enqueue(item) {
    const priority = speechPriority(item.kind);
    let index = speech.queue.findIndex((entry) => speechPriority(entry.kind) > priority);
    if (index === -1) index = speech.queue.length;
    speech.queue.splice(index, 0, item);
  }

  function speechPriority(kind) {
    if (kind === 'count') return 0;
    if (kind === 'target') return 1;
    return 2;
  }

  /**
   * Play the next line that is still worth saying. Lines leave the queue by
   * urgency, and lateness is measured from the plan second the line was
   * written for: a line that could not start inside its own budget is dropped
   * instead of arriving out of step with the timeline on screen.
   */
  function pumpSpeech() {
    if (speech.current) return;
    const next = speech.queue.shift();
    if (!next) return;
    const waited = Date.now() - next.dueAt;
    if (!speechStillUseful(next.kind, waited)) {
      remember({ text: next.text, kind: next.kind, waited, dropped: true });
      pumpSpeech();
      return;
    }
    speech.current = next;
    remember({ text: next.text, kind: next.kind, waited, dropped: false });
    const guard = next.kind === 'count' ? SPEECH_COUNT_GUARD_MS : SPEECH_MAX_LINE_MS;
    speech.guard = setTimeout(() => {
      // Only cut the line this guard was armed for; playback moved on already
      // if the engine reported its end first.
      if (speech.current === next) stopPlayback();
    }, guard);
    startLine(next);
  }

  /**
   * Queue a line. `kind` decides how late it may be, `at` is the plan second it
   * belongs to, and `elapsed` is where the session is now. Lateness is counted
   * from the plan second, not from the moment the queue picked the line up: a
   * stalled tick would otherwise enqueue a burst of old cues that all looked
   * fresh and play seconds or minutes behind the block the map is showing.
   */
  function speak(text, options) {
    if (session.muted || !text) return;
    const opts = options || {};
    const kind = opts.kind || 'cheer';
    const elapsed = Number(opts.elapsed);
    const at = Number(opts.at);
    const lateness = Number.isFinite(elapsed) && Number.isFinite(at)
      ? Math.max(0, (elapsed - at) * 1000)
      : 0;
    const item = {
      text,
      kind,
      at: Number.isFinite(at) ? at : null,
      dueAt: Date.now() - lateness,
    };
    if (kind === 'count') {
      // A number owns its second: drop queued chatter so the beat is not lost.
      speech.queue = speech.queue.filter((entry) => entry.kind === 'count');
    } else if (kind === 'target') {
      // A block change outranks whatever the block behind it still had to say.
      speech.queue = speech.queue.filter((entry) => entry.dueAt >= item.dueAt - 250);
    }
    enqueue(item);
    // Numbers are read at a brisker rate, so cutting the previous one keeps
    // every number starting on its own second instead of drifting behind it.
    if (kind === 'count' && speech.current) stopPlayback();
    // Do not let a sentence from the block that just ended blur the targets of
    // the one the plan map is now showing.
    else if (kind === 'target' && speech.current && speech.current.dueAt < item.dueAt - 250) {
      stopPlayback();
    }
    if (speech.queue.length > SPEECH_MAX_QUEUE) {
      const chatter = speech.queue.findIndex((entry) => entry.kind === 'cheer');
      if (chatter !== -1) speech.queue.splice(chatter, 1);
    }
    pumpSpeech();
  }

  function synthesize(text) {
    if (voice.cache.has(text)) return Promise.resolve(voice.cache.get(text));
    if (voice.mode !== 'kokoro') return Promise.reject(new Error('Kokoro is not ready'));
    return voiceCall('speak', { text }, 90000).then((message) => {
      const url = URL.createObjectURL(new Blob([message.buffer], { type: 'audio/wav' }));
      voice.cache.set(text, url);
      return url;
    });
  }

  /* ------------------------------------------------------------- block cues */

  const sound = { context: null };

  function audioContext() {
    if (sound.context) return sound.context;
    const Ctor = window.AudioContext || window.webkitAudioContext;
    if (!Ctor) return null;
    try {
      sound.context = new Ctor();
    } catch (error) {
      return null;
    }
    return sound.context;
  }

  /** One soft sine note, scheduled on the audio clock. */
  function note(context, frequency, at, duration, volume) {
    const oscillator = context.createOscillator();
    const gain = context.createGain();
    oscillator.type = 'sine';
    oscillator.frequency.setValueAtTime(frequency, at);
    gain.gain.setValueAtTime(0.0001, at);
    gain.gain.exponentialRampToValueAtTime(volume, at + 0.012);
    gain.gain.exponentialRampToValueAtTime(0.0001, at + duration);
    oscillator.connect(gain);
    gain.connect(context.destination);
    oscillator.start(at);
    oscillator.stop(at + duration + 0.02);
  }

  /**
   * Audible bookmarks for the plan map: two rising notes at the start of the
   * plan, a low-then-high pair on every block change (the end of one block and
   * the start of the next), and a falling pair when the plan ends. They are
   * synthesised with Web Audio, so they never wait on the TTS model.
   */
  function playBlockSound(kind) {
    if (session.muted) return;
    const context = audioContext();
    if (!context) return;
    try {
      if (context.state === 'suspended') context.resume().catch(() => {});
      const at = context.currentTime + 0.01;
      if (kind === 'start') {
        note(context, 659.25, at, 0.10, 0.16);
        note(context, 987.77, at + 0.11, 0.16, 0.16);
      } else if (kind === 'end') {
        note(context, 659.25, at, 0.12, 0.16);
        note(context, 440, at + 0.13, 0.24, 0.15);
      } else {
        note(context, 493.88, at, 0.09, 0.15);
        note(context, 783.99, at + 0.10, 0.14, 0.16);
      }
    } catch (error) { /* audio unavailable */ }
  }

  /**
   * Generate the lines that are about to be needed, so playback hits the cache
   * instead of waiting on the model. Runs one line at a time, in the background.
   * Block targets and countdown numbers are pinned to an instant and cannot be
   * replayed, so every one of them is warmed for the whole plan; there are only
   * a handful of distinct sentences and numerals. Chatter is warmed just ahead
   * of its mark.
   */
  function prefetchCues(run, elapsed) {
    if (voice.fetching || voice.mode !== 'kokoro' || session.muted) return;
    const texts = [];
    const add = (text) => {
      if (!text || voice.cache.has(text) || texts.includes(text)) return;
      texts.push(text);
    };
    for (let index = run.nextCue; index < run.cues.length; index += 1) {
      const cue = run.cues[index];
      if (cue.kind === 'target' || cue.kind === 'count') add(cue.text);
    }
    for (let index = run.nextCue; index < run.cues.length; index += 1) {
      const cue = run.cues[index];
      if (cue.at > elapsed + PREFETCH_AHEAD_SECONDS) break;
      add(cue.text);
    }
    if (!texts.length) return;
    voice.fetching = true;
    (async () => {
      for (const text of texts) {
        try {
          await synthesize(text);
        } catch (error) {
          break;
        }
      }
    })().finally(() => {
      voice.fetching = false;
      if (!session.muted && session.run) setVoiceLabel();
    });
  }

  /* ----------------------------------------------------------- plan setup */

  function plan() {
    return buildPlan({ goal: session.goal, minutes: session.minutes, level: session.level });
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
    if (dom.levels) {
      Array.from(dom.levels.querySelectorAll('button')).forEach((button) => {
        button.classList.toggle('is-active', Number(button.dataset.level) === session.level);
      });
    }
    if (dom.levelCaption) {
      const info = levelInfo(session.level);
      dom.levelCaption.textContent = `${info.label} · ${session.level}/${LEVEL_MAX}`;
    }
    if (dom.summary) dom.summary.textContent = summarise(current);
    if (dom.blurb) dom.blurb.textContent = GOALS[session.goal].blurb;
    if (dom.preview) renderBars(dom.preview, current, -1);
    renderFacts(current);
  }

  /** The at-a-glance numbers under the plan preview. */
  function renderFacts(current) {
    if (!dom.facts) return;
    const work = current.intervals.filter((interval) => interval.kind === 'work');
    const rests = current.intervals.filter((interval) => interval.kind === 'rest');
    const peak = current.intervals.reduce((high, interval) => Math.max(high, interval.resistance), 0);
    const facts = [
      ['Length', `${current.minutes} min`],
      ['Level', levelInfo(current.level).label],
      ['Efforts', work.length ? `${work.length} × ${mmss(work[0].seconds)}` : '—'],
      ['Rest', rests.length ? `${rests.length} × ${mmss(rests[0].seconds)}` : '—'],
      ['Peak resistance', String(peak)],
    ];
    dom.facts.innerHTML = '';
    facts.forEach(([label, value]) => {
      const cell = document.createElement('div');
      cell.className = 'trainer-fact';
      const strong = document.createElement('strong');
      strong.textContent = value;
      const span = document.createElement('span');
      span.textContent = label;
      cell.append(strong, span);
      dom.facts.appendChild(cell);
    });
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
    session.samples = [];
    session.chart = [];
    session.distanceStart = null;
    session.distanceEnd = null;
    session.lastSampleSecond = -1;
    session.justSkipped = false;
    session.watch = { cadenceSince: null, resistanceSince: null, lastAt: -999, line: 0 };

    session.run = {
      plan: planIn,
      cues: buildCues(planIn),
      nextCue: 0,
      blockIndex: -1,
      startedAt: Date.now(),
      pausedMs: 0,
      pausedAt: null,
      timer: null,
    };

    if (dom.setup) dom.setup.hidden = true;
    if (dom.done) dom.done.hidden = true;
    if (dom.session) dom.session.hidden = false;
    if (dom.pause) dom.pause.textContent = 'Pause';
    renderBars(dom.bars, planIn, 0);
    if (dom.hint) dom.hint.textContent = 'Following the plan. Targets update automatically.';

    const hooks = bridge();
    if (hooks && !hooks.isConnected()) {
      // The first block is announced on this tick; the warning follows so it
      // cannot delay the targets the rider needs to hear.
      setTimeout(() => {
        if (session.run) speak('No bike connected. Follow the targets on screen.', { kind: 'cheer' });
      }, 600);
    }
    if (hooks) hooks.startWorkout();

    session.run.timer = setInterval(tick, TICK_MS);
    tick();
    ensureVoice().then(() => { if (session.run) prefetchCues(session.run, elapsedSeconds()); });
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
    if (at && at.index !== run.blockIndex) {
      // The plan map has moved to a new block: mark the end of the old one and
      // the start of the new one with a sound the rider cannot miss.
      playBlockSound(run.blockIndex < 0 ? 'start' : 'boundary');
      run.blockIndex = at.index;
    }
    renderSession(elapsed, at);
    drawChart();
    watchTargets(elapsed, at);
    prefetchCues(run, elapsed);

    while (run.nextCue < run.cues.length) {
      const cue = run.cues[run.nextCue];
      if (cue.at > elapsed) break;
      run.nextCue += 1;
      // Do not replay cues that a Skip jumped over. A skip lands exactly on a
      // block boundary, so nothing from the block behind it is still wanted.
      const grace = session.justSkipped ? 0 : 1;
      if (cue.at >= elapsed - grace) speak(cue.text, { kind: cue.kind, at: cue.at, elapsed });
    }
    session.justSkipped = false;
  }

  function targetClass(actual, target, tolerance) {
    if (actual === null || actual === undefined || Number.isNaN(Number(actual))) return '';
    const delta = Number(actual) - Number(target);
    if (Math.abs(delta) <= tolerance) return 'is-good';
    return delta < 0 ? 'is-low' : 'is-high';
  }

  /** Continuous seconds under target, reset the moment the rider catches up. */
  function belowSeconds(watch, key, isLow, elapsed) {
    if (!isLow) {
      watch[key] = null;
      return 0;
    }
    if (watch[key] === null) watch[key] = elapsed;
    return elapsed - watch[key];
  }

  /**
   * Decide whether the rider has earned a nudge, updating the watch object it
   * is given. Pure so the timing rule is testable without a bike: a short dip
   * says nothing, a sustained one earns a line from the matching pool, and the
   * cooldown keeps the trainer from nagging.
   */
  function pushDecision(watch, options) {
    const { elapsed, interval, cadence, resistance } = options || {};
    if (!interval) {
      watch.cadenceSince = null;
      watch.resistanceSince = null;
      return null;
    }
    const cadenceLow = belowSeconds(watch, 'cadenceSince', cadence !== null && cadence !== undefined
      && cadence < interval.cadence - 5, elapsed);
    const resistanceLow = belowSeconds(watch, 'resistanceSince', resistance !== null && resistance !== undefined
      && resistance < interval.resistance - 1, elapsed);
    if (Math.max(cadenceLow, resistanceLow) < PUSH_AFTER_SECONDS) return null;
    if (elapsed - watch.lastAt < PUSH_COOLDOWN_SECONDS) return null;

    const resting = interval.kind === 'rest' || interval.kind === 'cooldown';
    let pool;
    if (resting) pool = PUSH_LINES.rest;
    else if (cadenceLow >= PUSH_AFTER_SECONDS && resistanceLow >= PUSH_AFTER_SECONDS) pool = PUSH_LINES.both;
    else if (cadenceLow >= PUSH_AFTER_SECONDS) pool = PUSH_LINES.cadence;
    else pool = PUSH_LINES.resistance;

    watch.lastAt = elapsed;
    watch.cadenceSince = null;
    watch.resistanceSince = null;
    return pool[watch.line++ % pool.length];
  }

  function telemetryIsFresh() {
    const stamp = session.telemetry && session.telemetry.timestamp;
    if (!stamp) return false;
    const at = Date.parse(stamp);
    return Number.isFinite(at) && Date.now() - at <= TELEMETRY_STALE_MS;
  }

  /** Speak the nudge the timing rule asks for, if any. */
  function watchTargets(elapsed, at) {
    const run = session.run;
    const watch = session.watch;
    if (!run || !at || run.pausedAt !== null || session.muted || !telemetryIsFresh()) {
      watch.cadenceSince = null;
      watch.resistanceSince = null;
      return;
    }
    const line = pushDecision(watch, {
      elapsed,
      interval: at.interval,
      cadence: num(session.telemetry.cadence_rpm),
      resistance: num(session.telemetry.resistance),
    });
    if (line) speak(line, { kind: 'cheer' });
  }

  function renderSession(elapsed, at) {
    if (!at) return;
    const interval = at.interval;
    if (dom.phase) dom.phase.textContent = `${interval.label} · L${session.level}`;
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
    const cadence = telemetry ? num(telemetry.cadence_rpm) : null;
    const resistance = telemetry ? num(telemetry.resistance) : null;
    const cadenceClass = targetClass(cadence, interval.cadence, 5);
    const resistanceClass = targetClass(resistance, interval.resistance, 1);
    if (dom.actualCadence) {
      dom.actualCadence.textContent = cadence === null ? 'now —' : `now ${cadence}`;
      dom.actualCadence.className = `trainer-actual ${cadenceClass}`;
    }
    if (dom.actualResistance) {
      dom.actualResistance.textContent = resistance === null ? 'now —' : `now ${resistance}`;
      dom.actualResistance.className = `trainer-actual ${resistanceClass}`;
    }
    // The pumping arrow is decorative; the "now" text carries the same state.
    if (dom.targetCadenceCard) dom.targetCadenceCard.classList.toggle('is-low', cadenceClass === 'is-low');
    if (dom.targetResistanceCard) dom.targetResistanceCard.classList.toggle('is-low', resistanceClass === 'is-low');
    if (dom.bars) {
      Array.from(dom.bars.children).forEach((bar, index) => {
        bar.classList.toggle('is-active', index === at.index);
        bar.classList.toggle('is-done', index < at.index);
      });
    }
    if (dom.chartCadence) dom.chartCadence.textContent = cadence === null ? '—' : `${cadence} rpm`;
    if (dom.chartSpeed) {
      const hooks = bridge();
      const kmh = cadence === null ? null : cadence * KMH_PER_RPM;
      const value = kmh === null ? null
        : (hooks && hooks.formatSpeed ? hooks.formatSpeed(kmh) : kmh.toFixed(1));
      const unit = hooks && hooks.speedUnit ? hooks.speedUnit() : 'km/h';
      dom.chartSpeed.textContent = value === null ? '—' : `${value} ${unit}`;
    }
  }

  function finishPlan(completed) {
    const run = session.run;
    if (!run) return;
    const elapsed = Math.min(elapsedSeconds(), run.plan.totalSeconds);
    clearInterval(run.timer);
    session.run = null;

    if (completed) {
      // Close the plan map with the same kind of audible bookmark it opened
      // with, then the spoken wrap-up.
      playBlockSound('end');
      speech.queue.length = 0;
      speak('Session complete. Great work.', { kind: 'cheer' });
    } else {
      silence();
    }
    const hooks = bridge();
    if (hooks) hooks.stopWorkout();

    if (dom.session) dom.session.hidden = true;
    if (dom.setup) dom.setup.hidden = false;
    if (dom.hint) {
      dom.hint.textContent = completed
        ? 'Plan complete. Nice work.'
        : 'Plan ended. Start again whenever you are ready.';
    }
    renderSetup();
    showSummary(completed, elapsed, run.plan.totalSeconds);
  }

  function showSummary(completed, elapsed, plannedSeconds) {
    if (!dom.done || !dom.doneStats) return;
    const stats = computeSessionStats(session.samples);
    const hooks = bridge();
    const distanceKm = session.distanceStart !== null && session.distanceEnd !== null
      ? Math.max(0, session.distanceEnd - session.distanceStart)
      : null;
    const distance = distanceKm === null ? null
      : (hooks && hooks.formatDistance ? hooks.formatDistance(distanceKm) : distanceKm.toFixed(2));
    const unit = hooks && hooks.distanceUnit ? hooks.distanceUnit() : 'km';

    if (dom.doneTitle) {
      dom.doneTitle.textContent = completed ? `${session.plan.goalLabel} complete` : 'Session ended early';
    }
    if (dom.doneSub) {
      dom.doneSub.textContent = completed
        ? `${mmss(elapsed)} of ${mmss(plannedSeconds)} at level ${session.level}.`
        : `${mmss(elapsed)} of ${mmss(plannedSeconds)} done at level ${session.level}.`;
    }

    const cells = [
      ['Time', mmss(elapsed)],
      ['Distance', distance === null ? '—' : `${distance} ${unit}`],
      ['Avg cadence', stats.avgCadence === null ? '—' : `${stats.avgCadence} rpm`],
      ['Max cadence', stats.maxCadence === null ? '—' : `${stats.maxCadence} rpm`],
      ['Avg resistance', stats.avgResistance === null ? '—' : String(stats.avgResistance)],
      ['On target', stats.onTargetPct === null ? '—' : `${stats.onTargetPct}%`],
    ];

    dom.doneStats.innerHTML = '';
    cells.forEach(([label, value]) => {
      const cell = document.createElement('div');
      cell.className = 'trainer-done-stat';
      const strong = document.createElement('strong');
      strong.textContent = value;
      const span = document.createElement('span');
      span.textContent = label;
      cell.appendChild(strong);
      cell.appendChild(span);
      dom.doneStats.appendChild(cell);
    });
    dom.done.hidden = false;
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
    // The queue belongs to the block that was just skipped.
    silence();
    session.justSkipped = true;
    tick();
  }

  /** Rebuild the running session at the current level. Durations never change. */
  function applyLevelToSession(announce) {
    const run = session.run;
    if (!run) return;
    const elapsed = elapsedSeconds();
    run.plan = buildPlan({ goal: session.goal, minutes: session.minutes, level: session.level });
    session.plan = run.plan;
    run.cues = buildCues(run.plan).filter((cue) => cue.at > elapsed);
    run.nextCue = 0;
    const at = stateAt(run.plan, elapsed);
    renderBars(dom.bars, run.plan, at ? at.index : 0);
    if (announce && at) speak(`Level ${session.level}. ${cueForInterval(at.interval)}`, { kind: 'target' });
    tick();
  }

  function setLevel(level, announce) {
    const next = clamp(Math.round(Number(level) || 3), LEVEL_MIN, LEVEL_MAX);
    if (next === session.level) return;
    session.level = next;
    savePrefs();
    renderSetup();
    applyLevelToSession(announce);
  }

  function updateTelemetry(telemetry) {
    session.telemetry = telemetry || null;
    const run = session.run;
    if (!run || !telemetry) return;

    const elapsed = elapsedSeconds();
    const second = Math.floor(elapsed);
    if (second !== session.lastSampleSecond) {
      session.lastSampleSecond = second;
      const at = stateAt(run.plan, elapsed);
      const cadence = num(telemetry.cadence_rpm);
      session.samples.push({
        t: second,
        cadence,
        resistance: num(telemetry.resistance),
        targetCadence: at ? at.interval.cadence : null,
        targetResistance: at ? at.interval.resistance : null,
      });
      session.chart.push({ cadence, speed: cadence === null ? null : cadence * KMH_PER_RPM });
      if (session.chart.length > CHART_POINTS) {
        session.chart.splice(0, session.chart.length - CHART_POINTS);
      }
    }

    const distance = num(telemetry.distance_km);
    if (distance !== null) {
      if (session.distanceStart === null) session.distanceStart = distance;
      session.distanceEnd = distance;
    }

    renderSession(elapsed, stateAt(run.plan, elapsed));
    drawChart();
  }

  /* ---------------------------------------------------------------- chart */

  function chartColor(name, fallback) {
    const value = getComputedStyle(document.documentElement).getPropertyValue(`--chart-${name}`).trim();
    return value || fallback;
  }

  /** #rrggbb plus an alpha, so gradients fade out instead of hard-stopping. */
  function withAlpha(color, alpha) {
    const hex = String(color).trim();
    if (!/^#[0-9a-f]{6}$/i.test(hex)) return hex;
    const value = parseInt(hex.slice(1), 16);
    return `rgba(${(value >> 16) & 255}, ${(value >> 8) & 255}, ${value & 255}, ${alpha})`;
  }

  function drawChart() {
    const canvas = dom.chart;
    if (!canvas) return;
    const width = canvas.clientWidth;
    const height = canvas.clientHeight;
    if (!width || !height) return;

    const dpr = window.devicePixelRatio || 1;
    if (canvas.width !== Math.round(width * dpr) || canvas.height !== Math.round(height * dpr)) {
      canvas.width = Math.round(width * dpr);
      canvas.height = Math.round(height * dpr);
    }
    const ctx = canvas.getContext('2d');
    if (!ctx) return;
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, width, height);

    const points = session.chart;
    if (points.length < 2) return;
    const top = 8;
    const bottom = height - 8;
    const stepX = width / (points.length - 1);
    const cadenceColor = chartColor('cadence', '#c2410c');
    const speedColor = chartColor('speed', '#0e7490');
    const guideColor = chartColor('grid-strong', '#d7dbe2');

    const values = (key) => points.map((point) => point[key]).filter((value) => value !== null);
    // One shared scale for both series. Speed is derived from cadence, so
    // scaling each series to its own peak would draw the two lines on top of
    // each other; on a shared scale they read as two separate curves.
    const peak = Math.max(60, ...values('cadence'), ...values('speed'));
    const yFor = (value) => bottom - (Math.min(value, peak) / peak) * (bottom - top);

    // Dashed line at the current cadence target, so drifting shows up plainly.
    const run = session.run;
    const at = run ? stateAt(run.plan, elapsedSeconds()) : null;
    if (at) {
      ctx.save();
      ctx.setLineDash([4, 5]);
      ctx.strokeStyle = guideColor;
      ctx.lineWidth = 1;
      ctx.beginPath();
      ctx.moveTo(0, yFor(at.interval.cadence));
      ctx.lineTo(width, yFor(at.interval.cadence));
      ctx.stroke();
      ctx.restore();
    }

    const path = (key) => {
      ctx.beginPath();
      let started = false;
      points.forEach((point, index) => {
        const value = point[key];
        if (value === null) {
          started = false;
          return;
        }
        const x = index * stepX;
        const y = yFor(value);
        if (!started) {
          ctx.moveTo(x, y);
          started = true;
        } else {
          ctx.lineTo(x, y);
        }
      });
    };

    const stroke = (key, color) => {
      if (values(key).length < 2) return;
      path(key);
      ctx.strokeStyle = color;
      ctx.lineWidth = 2;
      ctx.lineJoin = 'round';
      ctx.lineCap = 'round';
      ctx.stroke();
    };

    // Soft wash under the cadence line, then both series on top of it.
    if (values('cadence').length >= 2) {
      path('cadence');
      ctx.lineTo(width, bottom);
      ctx.lineTo(0, bottom);
      ctx.closePath();
      const wash = ctx.createLinearGradient(0, top, 0, bottom);
      wash.addColorStop(0, withAlpha(cadenceColor, 0.22));
      wash.addColorStop(1, withAlpha(cadenceColor, 0));
      ctx.fillStyle = wash;
      ctx.fill();
    }

    stroke('speed', speedColor);
    stroke('cadence', cadenceColor);
  }

  /* ---------------------------------------------------------------- mount */

  /** Drop everything queued and stop the line that is playing. */
  function silence() {
    speech.queue.length = 0;
    stopPlayback();
  }

  function toggleMute() {
    session.muted = !session.muted;
    if (dom.mute) {
      dom.mute.setAttribute('aria-pressed', String(session.muted));
      dom.mute.textContent = session.muted ? 'Unmute' : 'Mute';
    }
    if (session.muted) silence();
    savePrefs();
    setVoiceLabel();
  }

  function makeChips(container, items, onPick, toDataset) {
    if (!container) return;
    container.innerHTML = '';
    items.forEach((item) => {
      const button = document.createElement('button');
      button.type = 'button';
      Object.entries(toDataset(item)).forEach(([key, value]) => { button.dataset[key] = String(value); });
      button.textContent = item.label;
      button.addEventListener('click', () => onPick(item));
      container.appendChild(button);
    });
  }

  function mount() {
    dom.root = $('#train');
    if (!dom.root) return;
    dom.setup = $('#trainerSetup');
    dom.session = $('#trainerSession');
    dom.done = $('#trainerDone');
    dom.doneTitle = $('#trainerDoneTitle');
    dom.doneSub = $('#trainerDoneSub');
    dom.doneStats = $('#trainerDoneStats');
    dom.goals = $('#trainerGoals');
    dom.durations = $('#trainerDuration');
    dom.levels = $('#trainerLevel');
    dom.levelCaption = $('#trainerLevelCaption');
    dom.summary = $('#trainerSummary');
    dom.facts = $('#trainerFacts');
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
    dom.targetCadenceCard = dom.targetCadence ? dom.targetCadence.closest('.trainer-target') : null;
    dom.targetResistanceCard = dom.targetResistance ? dom.targetResistance.closest('.trainer-target') : null;
    dom.remaining = $('#trainerRemaining');
    dom.next = $('#trainerNext');
    dom.progress = $('#trainerProgress');
    dom.progressFill = $('#trainerProgressFill');
    dom.bars = $('#trainerBars');
    dom.pause = $('#trainerPause');
    dom.chart = $('#trainerChart');
    dom.chartCadence = $('#trainerChartCadence');
    dom.chartSpeed = $('#trainerChartSpeed');

    loadPrefs();

    makeChips(dom.goals, GOAL_KEYS.map((key) => ({ label: GOALS[key].label, key })), (item) => {
      session.goal = item.key;
      savePrefs();
      renderSetup();
    }, (item) => ({ goal: item.key }));

    makeChips(dom.durations, DURATIONS.map((minutes) => ({ label: `${minutes} min`, minutes })), (item) => {
      session.minutes = item.minutes;
      savePrefs();
      renderSetup();
    }, (item) => ({ minutes: item.minutes }));

    makeChips(dom.levels, LEVELS.map((entry) => ({ label: String(entry.level), level: entry.level })), (item) => {
      setLevel(item.level, true);
    }, (item) => ({ level: item.level }));

    const startButton = $('#trainerStart');
    if (startButton) startButton.addEventListener('click', startPlan);
    const stopButton = $('#trainerStop');
    if (stopButton) stopButton.addEventListener('click', () => finishPlan(false));
    const pauseButton = $('#trainerPause');
    if (pauseButton) pauseButton.addEventListener('click', togglePause);
    const skipButton = $('#trainerSkip');
    if (skipButton) skipButton.addEventListener('click', skipBlock);
    const harder = $('#trainerHarder');
    if (harder) harder.addEventListener('click', () => setLevel(session.level + 1, true));
    const easier = $('#trainerEasier');
    if (easier) easier.addEventListener('click', () => setLevel(session.level - 1, true));
    const again = $('#trainerAgain');
    if (again) again.addEventListener('click', () => {
      if (dom.done) dom.done.hidden = true;
      startPlan();
    });
    const newPlan = $('#trainerNewPlan');
    if (newPlan) newPlan.addEventListener('click', () => { if (dom.done) dom.done.hidden = true; });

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
    redraw: drawChart,
    get running() { return Boolean(session.run); },
    _session: session,
    _speech: speech,
  };

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', mount);
  else mount();
})(typeof globalThis === 'object' ? globalThis : this);
