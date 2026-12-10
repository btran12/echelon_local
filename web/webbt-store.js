/*
 * Workout history for the Web Bluetooth build: a port of storage.py on top of
 * IndexedDB, plus a memory backend so the logic can be exercised in Node.
 *
 * Same rules as the SQLite store: one sample every 5 seconds, a checkpoint
 * every 30 seconds, and sessions under 10 seconds / 2 samples are discarded.
 * History lives in this browser only, so it is per-device and survives a
 * reload, but not clearing site data.
 */
(function (root) {
  'use strict';

  const SAMPLE_INTERVAL_SECONDS = 5;
  const FLUSH_INTERVAL_SECONDS = 30;
  const KMH_PER_RPM = 0.37497622;
  const MIN_TRACKED_SECONDS = 10;
  const MIN_TRACKED_SAMPLES = 2;

  const SUMMARY_KEYS = [
    'id', 'started_at', 'ended_at', 'date', 'duration_seconds', 'distance_km',
    'avg_cadence', 'max_cadence', 'avg_speed', 'max_speed', 'avg_resistance',
    'max_resistance', 'sample_count', 'source',
  ];
  const AGGREGATE_KEYS = ['avg_cadence', 'max_cadence', 'avg_speed', 'max_speed', 'avg_resistance', 'max_resistance'];
  const UPDATABLE_KEYS = new Set([
    'ended_at', 'duration_seconds', 'distance_km', 'avg_cadence', 'max_cadence',
    'avg_speed', 'max_speed', 'avg_resistance', 'max_resistance', 'sample_count',
  ]);
  const CSV_COLUMNS = [
    'date', 'started_at', 'ended_at', 'duration_seconds', 'distance_km',
    'avg_cadence', 'max_cadence', 'avg_speed', 'max_speed',
    'avg_resistance', 'max_resistance', 'sample_count', 'source',
  ];

  // ------------------------------------------------------------------ time
  const pad2 = (value) => String(value).padStart(2, '0');

  /** Local-date key, matching Python's ``datetime.date().isoformat()``. */
  function dateKey(value) {
    const date = value instanceof Date ? value : new Date(value);
    return `${date.getFullYear()}-${pad2(date.getMonth() + 1)}-${pad2(date.getDate())}`;
  }

  /** Local timestamp with offset, matching ``isoformat(timespec="seconds")``. */
  function isoLocal(ms) {
    const date = new Date(ms);
    const offset = -date.getTimezoneOffset();
    const sign = offset >= 0 ? '+' : '-';
    const abs = Math.abs(offset);
    return `${dateKey(date)}T${pad2(date.getHours())}:${pad2(date.getMinutes())}:${pad2(date.getSeconds())}`
      + `${sign}${pad2(Math.floor(abs / 60))}:${pad2(abs % 60)}`;
  }

  function parseDateKey(key) {
    const [year, month, day] = String(key).split('-').map(Number);
    return new Date(year, (month || 1) - 1, day || 1);
  }

  function addDays(date, count) {
    return new Date(date.getFullYear(), date.getMonth(), date.getDate() + count);
  }

  // UTC-normalised day difference so DST shifts cannot skew the range.
  function dayIndex(date) {
    return Math.round(Date.UTC(date.getFullYear(), date.getMonth(), date.getDate()) / 86400000);
  }

  function round(value, digits) {
    const factor = Math.pow(10, digits);
    return Math.round(Number(value) * factor) / factor;
  }

  // Matching Python's round() exactly is not possible (banker's rounding), but
  // session averages do not land on .05 ties in practice.
  function rowToWorkout(row) {
    if (!row) return null;
    const workout = {};
    SUMMARY_KEYS.forEach((key) => {
      workout[key] = row[key] === undefined ? null : row[key];
    });
    workout.duration_seconds = Math.trunc(Number(workout.duration_seconds || 0));
    workout.distance_km = round(Number(workout.distance_km || 0), 2);
    AGGREGATE_KEYS.forEach((key) => {
      if (workout[key] !== null) workout[key] = round(Number(workout[key]), 1);
    });
    return workout;
  }

  function mean(values) {
    if (!values.length) return null;
    return values.reduce((sum, value) => sum + value, 0) / values.length;
  }

  // -------------------------------------------------------------- backends
  function memoryBackend() {
    const workouts = [];
    const samples = new Map();
    let nextId = 0;
    return {
      async addWorkout(record) {
        const id = ++nextId;
        workouts.push({ ...record, id });
        return id;
      },
      async putWorkout(record) {
        const index = workouts.findIndex((item) => item.id === record.id);
        if (index >= 0) workouts[index] = { ...record };
      },
      async getWorkout(id) {
        const found = workouts.find((item) => item.id === id);
        return found ? { ...found } : null;
      },
      async getAllWorkouts() {
        return workouts.map((item) => ({ ...item }));
      },
      async deleteWorkout(id) {
        const index = workouts.findIndex((item) => item.id === id);
        if (index >= 0) workouts.splice(index, 1);
        samples.delete(id);
        return index >= 0;
      },
      async appendSamples(id, rows) {
        const list = samples.get(id) || [];
        rows.forEach((row) => list.push({ ...row }));
        samples.set(id, list);
      },
      async getSamples(id) {
        return (samples.get(id) || []).map((row) => ({ ...row }));
      },
    };
  }

  function requestResult(request) {
    return new Promise((resolve, reject) => {
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    });
  }

  function transactionDone(transaction) {
    return new Promise((resolve, reject) => {
      transaction.oncomplete = () => resolve();
      transaction.onerror = () => reject(transaction.error);
      transaction.onabort = () => reject(transaction.error);
    });
  }

  function openIndexedDb(name = 'echelon-webbt') {
    return new Promise((resolve, reject) => {
      const request = indexedDB.open(name, 1);
      request.onupgradeneeded = () => {
        const db = request.result;
        if (!db.objectStoreNames.contains('workouts')) {
          db.createObjectStore('workouts', { keyPath: 'id', autoIncrement: true });
        }
        if (!db.objectStoreNames.contains('samples')) {
          const store = db.createObjectStore('samples', { keyPath: 'seq', autoIncrement: true });
          store.createIndex('workout_id', 'workout_id');
        }
      };
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    });
  }

  function indexedDbBackend(db) {
    function store(name, mode) {
      return db.transaction(name, mode || 'readonly').objectStore(name);
    }
    return {
      async addWorkout(record) {
        const transaction = db.transaction('workouts', 'readwrite');
        const done = transactionDone(transaction);
        const id = await requestResult(transaction.objectStore('workouts').add(record));
        await done;
        return id;
      },
      async putWorkout(record) {
        const transaction = db.transaction('workouts', 'readwrite');
        const done = transactionDone(transaction);
        await requestResult(transaction.objectStore('workouts').put(record));
        await done;
      },
      async getWorkout(id) {
        return requestResult(store('workouts').get(Number(id)));
      },
      async getAllWorkouts() {
        return requestResult(store('workouts').getAll());
      },
      async deleteWorkout(id) {
        const key = Number(id);
        const existing = await requestResult(store('workouts').get(key));
        if (!existing) return false;
        const transaction = db.transaction(['workouts', 'samples'], 'readwrite');
        const done = transactionDone(transaction);
        transaction.objectStore('workouts').delete(key);
        const sampleStore = transaction.objectStore('samples');
        const keys = await requestResult(sampleStore.index('workout_id').getAllKeys(key));
        keys.forEach((sampleKey) => sampleStore.delete(sampleKey));
        await done;
        return true;
      },
      async appendSamples(id, rows) {
        const transaction = db.transaction('samples', 'readwrite');
        const done = transactionDone(transaction);
        const sampleStore = transaction.objectStore('samples');
        rows.forEach((row) => {
          sampleStore.add({
            workout_id: id,
            t: row.t,
            cadence: row.cadence === undefined ? null : row.cadence,
            speed: row.speed === undefined ? null : row.speed,
            resistance: row.resistance === undefined ? null : row.resistance,
            distance: row.distance === undefined ? null : row.distance,
          });
        });
        await done;
      },
      async getSamples(id) {
        const rows = await requestResult(store('samples').index('workout_id').getAll(Number(id)));
        return rows
          .sort((a, b) => a.t - b.t)
          .map((row) => ({ t: row.t, cadence: row.cadence, speed: row.speed, resistance: row.resistance, distance: row.distance }));
      },
    };
  }

  // ----------------------------------------------------------------- store
  function createStore(backend) {
    async function getWorkout(id, includeSamples = true) {
      const workout = rowToWorkout(await backend.getWorkout(id));
      if (!workout) return null;
      if (includeSamples) workout.samples = await backend.getSamples(workout.id);
      return workout;
    }

    const store = {
      backend,
      getWorkout,

      async createWorkout(startedAtMs, source = 'auto') {
        return backend.addWorkout({
          started_at: isoLocal(startedAtMs),
          ended_at: null,
          date: dateKey(startedAtMs),
          duration_seconds: 0,
          distance_km: 0,
          avg_cadence: null,
          max_cadence: null,
          avg_speed: null,
          max_speed: null,
          avg_resistance: null,
          max_resistance: null,
          sample_count: 0,
          source,
        });
      },

      async updateWorkout(id, fields) {
        const existing = await backend.getWorkout(id);
        if (!existing) return;
        const patch = {};
        Object.keys(fields || {}).forEach((key) => {
          if (UPDATABLE_KEYS.has(key)) patch[key] = fields[key];
        });
        if (!Object.keys(patch).length) return;
        await backend.putWorkout({ ...existing, ...patch });
      },

      async appendSamples(id, rows) {
        if (rows && rows.length) await backend.appendSamples(id, rows);
      },

      async finishWorkout(id, fields) {
        await store.updateWorkout(id, fields);
        return getWorkout(id, false);
      },

      async deleteWorkout(id) {
        return backend.deleteWorkout(id);
      },

      async listWorkouts(limit = 50, offset = 0) {
        const capped = Math.max(1, Math.min(Math.trunc(Number(limit)) || 50, 500));
        const skip = Math.max(0, Math.trunc(Number(offset)) || 0);
        const all = (await backend.getAllWorkouts()).map(rowToWorkout);
        all.sort((a, b) => {
          if (a.started_at !== b.started_at) return a.started_at < b.started_at ? 1 : -1;
          return b.id - a.id;
        });
        return {
          workouts: all.slice(skip, skip + capped),
          total: all.length,
          limit: capped,
          offset: skip,
        };
      },

      async activeWorkout() {
        const open = (await backend.getAllWorkouts())
          .map(rowToWorkout)
          .filter((workout) => workout.ended_at === null)
          .sort((a, b) => b.id - a.id);
        if (!open.length) return null;
        const workout = open[0];
        workout.samples = await backend.getSamples(workout.id);
        return workout;
      },

      async allDates() {
        return (await backend.getAllWorkouts())
          .map((row) => row.date)
          .filter(Boolean)
          .sort();
      },

      async repairStaleWorkouts() {
        const rows = await backend.getAllWorkouts();
        for (const row of rows) {
          if (row.ended_at !== null && row.ended_at !== undefined) continue;
          const started = new Date(row.started_at);
          const ended = new Date(started.getTime() + (Number(row.duration_seconds) || 0) * 1000);
          await backend.putWorkout({ ...row, ended_at: isoLocal(ended.getTime()) });
        }
      },

      async stats(days = 30) {
        const rangeDays = Math.max(1, Math.min(Math.trunc(Number(days)) || 30, 365));
        const today = new Date();
        const start = addDays(today, -(rangeDays - 1));
        const startKey = dateKey(start);
        const workouts = (await backend.getAllWorkouts()).map(rowToWorkout);

        const byDate = new Map();
        workouts.forEach((workout) => {
          if (!workout.date || workout.date < startKey) return;
          const entry = byDate.get(workout.date) || {
            workouts: 0, seconds: 0, distance: 0,
            cadence: [], maxCadence: null, speed: [], resistance: [],
          };
          entry.workouts += 1;
          entry.seconds += workout.duration_seconds || 0;
          entry.distance += workout.distance_km || 0;
          if (workout.avg_cadence !== null) entry.cadence.push(workout.avg_cadence);
          if (workout.max_cadence !== null) {
            entry.maxCadence = entry.maxCadence === null
              ? workout.max_cadence : Math.max(entry.maxCadence, workout.max_cadence);
          }
          if (workout.avg_speed !== null) entry.speed.push(workout.avg_speed);
          if (workout.avg_resistance !== null) entry.resistance.push(workout.avg_resistance);
          byDate.set(workout.date, entry);
        });

        const daily = [];
        for (let offset = 0; offset < rangeDays; offset += 1) {
          const day = addDays(start, offset);
          const key = dateKey(day);
          const row = byDate.get(key);
          const cadence = row ? mean(row.cadence) : null;
          const speed = row ? mean(row.speed) : null;
          const resistance = row ? mean(row.resistance) : null;
          daily.push({
            date: key,
            workouts: row ? row.workouts : 0,
            minutes: row ? round(row.seconds / 60, 1) : 0,
            seconds: row ? row.seconds : 0,
            distance_km: row ? round(row.distance, 2) : 0,
            avg_cadence: cadence === null ? null : round(cadence, 1),
            max_cadence: row && row.maxCadence !== null ? round(row.maxCadence, 1) : null,
            avg_speed: speed === null ? null : round(speed, 1),
            avg_resistance: resistance === null ? null : round(resistance, 1),
          });
        }

        const within = (fromIndex) => {
          const rows = workouts.filter((workout) => workout.date && dayIndex(parseDateKey(workout.date)) >= fromIndex);
          const seconds = rows.reduce((sum, workout) => sum + (workout.duration_seconds || 0), 0);
          const distance = rows.reduce((sum, workout) => sum + (workout.distance_km || 0), 0);
          return {
            workouts: rows.length,
            seconds,
            minutes: round(seconds / 60, 1),
            distance_km: round(distance, 2),
          };
        };

        const bestOf = (key, isBetter) => {
          let best = null;
          workouts.forEach((workout) => {
            if (workout[key] === null) return;
            if (best === null || isBetter(workout[key], best[key])) best = workout;
          });
          return best;
        };

        return {
          generated_at: isoLocal(Date.now()),
          range_days: rangeDays,
          daily,
          totals: {
            today: daily.length ? daily[daily.length - 1] : null,
            week: within(dayIndex(today) - 6),
            lifetime: (() => {
              const seconds = workouts.reduce((sum, workout) => sum + (workout.duration_seconds || 0), 0);
              const distance = workouts.reduce((sum, workout) => sum + (workout.distance_km || 0), 0);
              return {
                workouts: workouts.length,
                seconds,
                minutes: round(seconds / 60, 1),
                distance_km: round(distance, 2),
              };
            })(),
          },
          streak_days: streak(await store.allDates(), today),
          bests: {
            longest: bestOf('duration_seconds', (value, current) => value > current),
            farthest: bestOf('distance_km', (value, current) => value > current),
            fastest_cadence: bestOf('max_cadence', (value, current) => value > current),
          },
        };
      },

      async exportRows() {
        const rows = (await backend.getAllWorkouts()).map(rowToWorkout);
        rows.sort((a, b) => {
          if (a.date !== b.date) return a.date < b.date ? -1 : 1;
          if (a.started_at !== b.started_at) return a.started_at < b.started_at ? -1 : 1;
          return a.id - b.id;
        });
        return rows;
      },

      csv(rows) {
        const escape = (value) => {
          if (value === null || value === undefined) return '';
          const text = String(value);
          return /[",\n\r]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
        };
        const lines = [CSV_COLUMNS.join(',')];
        rows.forEach((row) => {
          lines.push(CSV_COLUMNS.map((key) => escape(row[key])).join(','));
        });
        return `${lines.join('\n')}\n`;
      },
    };
    return store;
  }

  function streak(dateKeys, today) {
    const dates = new Set(dateKeys);
    if (!dates.size) return 0;
    let cursor = today;
    if (!dates.has(dateKey(cursor))) {
      cursor = addDays(cursor, -1);
      if (!dates.has(dateKey(cursor))) return 0;
    }
    let count = 0;
    while (dates.has(dateKey(cursor))) {
      count += 1;
      cursor = addDays(cursor, -1);
    }
    return count;
  }

  // -------------------------------------------------------------- recorder
  function createRecorder(store, options) {
    const nowMs = (options && options.now) || (() => Date.now());
    const clock = (options && options.clock) || (() => performance.now() / 1000);

    const recorder = {
      store,
      workoutId: null,
      autoPaused: false,
      source: 'auto',
      startedAt: null,
      startedClock: 0,
      lastSampleClock: 0,
      lastFlushClock: 0,
      pending: [],
      sampleCount: 0,
      startDistance: null,
      lastDistance: null,
      startElapsed: null,
      lastElapsed: null,
      cadenceSum: 0,
      cadenceCount: 0,
      cadenceMax: null,
      speedSum: 0,
      speedCount: 0,
      speedMax: null,
      resistanceSum: 0,
      resistanceCount: 0,
      resistanceMax: null,

      get active() {
        return recorder.workoutId !== null;
      },

      resetForConnection() {
        recorder.autoPaused = false;
      },

      fields() {
        let duration = Math.round(clock() - recorder.startedClock);
        if (recorder.lastElapsed !== null && recorder.startElapsed !== null
          && recorder.lastElapsed >= recorder.startElapsed) {
          duration = recorder.lastElapsed - recorder.startElapsed;
        }
        duration = Math.max(0, duration);

        let distance = 0;
        if (recorder.lastDistance !== null && recorder.startDistance !== null) {
          distance = recorder.lastDistance - recorder.startDistance;
          if (distance < 0) distance = recorder.lastDistance;
        }

        return {
          duration_seconds: duration,
          distance_km: round(Math.max(0, distance), 2),
          avg_cadence: recorder.cadenceCount ? round(recorder.cadenceSum / recorder.cadenceCount, 1) : null,
          max_cadence: recorder.cadenceMax,
          avg_speed: recorder.speedCount ? round(recorder.speedSum / recorder.speedCount, 1) : null,
          max_speed: recorder.speedMax,
          avg_resistance: recorder.resistanceCount ? round(recorder.resistanceSum / recorder.resistanceCount, 1) : null,
          max_resistance: recorder.resistanceMax,
          sample_count: recorder.sampleCount,
        };
      },

      summary() {
        if (!recorder.active || recorder.startedAt === null) return null;
        return {
          id: recorder.workoutId,
          started_at: isoLocal(recorder.startedAt),
          ended_at: null,
          date: dateKey(recorder.startedAt),
          ...recorder.fields(),
          source: recorder.source,
        };
      },

      async start(source = 'auto') {
        if (recorder.active) return recorder.summary();
        const started = nowMs();
        recorder.startedAt = started;
        recorder.source = source;
        recorder.startedClock = clock();
        recorder.lastSampleClock = 0;
        recorder.lastFlushClock = recorder.startedClock;
        recorder.pending = [];
        recorder.sampleCount = 0;
        recorder.startDistance = null;
        recorder.lastDistance = null;
        recorder.startElapsed = null;
        recorder.lastElapsed = null;
        recorder.cadenceSum = 0;
        recorder.cadenceCount = 0;
        recorder.speedSum = 0;
        recorder.speedCount = 0;
        recorder.resistanceSum = 0;
        recorder.resistanceCount = 0;
        recorder.cadenceMax = null;
        recorder.speedMax = null;
        recorder.resistanceMax = null;
        recorder.workoutId = await store.createWorkout(started, source);
        return recorder.summary();
      },

      /** Feed one telemetry snapshot. Resolves to "started" on auto-start. */
      async handle(metrics) {
        let event = null;
        if (!recorder.active) {
          const moving = (metrics.cadence_rpm || 0) > 0;
          if (recorder.autoPaused || !moving) return null;
          await recorder.start('auto');
          event = 'started';
        }

        const cadence = metrics.cadence_rpm;
        const speed = cadence !== null && cadence !== undefined ? round(cadence * KMH_PER_RPM, 2) : null;
        const resistance = metrics.resistance;
        const distance = metrics.distance_km;
        const elapsed = metrics.elapsed_seconds;

        if (cadence !== null && cadence !== undefined && cadence > 0) {
          recorder.cadenceSum += cadence;
          recorder.cadenceCount += 1;
          recorder.cadenceMax = Math.max(recorder.cadenceMax || 0, cadence);
        }
        if (speed !== null) {
          recorder.speedSum += speed;
          recorder.speedCount += 1;
          recorder.speedMax = Math.max(recorder.speedMax || 0, speed);
        }
        if (resistance !== null && resistance !== undefined) {
          recorder.resistanceSum += resistance;
          recorder.resistanceCount += 1;
          recorder.resistanceMax = Math.max(recorder.resistanceMax || 0, resistance);
        }
        if (distance !== null && distance !== undefined) {
          if (recorder.startDistance === null) recorder.startDistance = distance;
          recorder.lastDistance = distance;
        }
        if (elapsed !== null && elapsed !== undefined) {
          if (recorder.startElapsed === null) recorder.startElapsed = elapsed;
          recorder.lastElapsed = elapsed;
        }

        const now = clock();
        if (now - recorder.lastSampleClock >= SAMPLE_INTERVAL_SECONDS) {
          recorder.lastSampleClock = now;
          recorder.pending.push({
            t: Math.max(0, Math.trunc(now - recorder.startedClock)),
            cadence: cadence === undefined ? null : cadence,
            resistance: resistance === undefined ? null : resistance,
            distance: distance === undefined ? null : distance,
          });
          recorder.sampleCount += 1;
        }

        if (now - recorder.lastFlushClock >= FLUSH_INTERVAL_SECONDS && recorder.pending.length) {
          await recorder.checkpoint();
        }
        return event;
      },

      async checkpoint() {
        if (!recorder.active) return;
        await store.appendSamples(recorder.workoutId, recorder.pending);
        recorder.pending = [];
        await store.updateWorkout(recorder.workoutId, recorder.fields());
        recorder.lastFlushClock = clock();
      },

      async stop() {
        if (!recorder.active) return null;
        const workoutId = recorder.workoutId;
        const fields = recorder.fields();
        fields.ended_at = isoLocal(nowMs());
        await store.appendSamples(workoutId, recorder.pending);
        recorder.pending = [];
        const duration = fields.duration_seconds;
        const samples = fields.sample_count;

        recorder.workoutId = null;
        recorder.startedAt = null;
        if (duration < MIN_TRACKED_SECONDS && samples < MIN_TRACKED_SAMPLES) {
          await store.deleteWorkout(workoutId);
          return null;
        }
        return store.finishWorkout(workoutId, fields);
      },

      async liveSnapshot() {
        const summary = recorder.summary();
        if (summary === null || recorder.workoutId === null) return null;
        const stored = (await store.getWorkout(recorder.workoutId, true)) || {};
        summary.samples = [...(stored.samples || []), ...recorder.pending];
        return summary;
      },
    };

    return recorder;
  }

  const api = {
    KMH_PER_RPM,
    SAMPLE_INTERVAL_SECONDS,
    FLUSH_INTERVAL_SECONDS,
    CSV_COLUMNS,
    dateKey,
    isoLocal,
    parseDateKey,
    rowToWorkout,
    memoryBackend,
    openIndexedDb,
    indexedDbBackend,
    createStore,
    createRecorder,
  };

  root.EchelonStore = api;
  if (typeof module === 'object' && module.exports) module.exports = api;
})(typeof globalThis === 'object' ? globalThis : this);
