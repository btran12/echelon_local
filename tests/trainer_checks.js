#!/usr/bin/env node
/*
 * Plan-engine checks for static/trainer.js, run by tests/test_trainer.py.
 * Prints one JSON object: { ok, checks: [{ name, ok, detail }] }.
 */
'use strict';

const plans = require('../static/trainer.js');

const { GOAL_KEYS, DURATIONS, LEVEL_MIN, LEVEL_MAX, ENCOURAGEMENTS, REST_LINES,
  PUSH_LINES, COUNTDOWN, buildPlan, stateAt, buildCues, summarise,
  computeSessionStats } = plans;

const checks = [];
function check(name, condition, detail) {
  checks.push({ name, ok: Boolean(condition), detail: condition ? undefined : detail });
}

const isAlternating = (intervals) => {
  const body = intervals.filter((interval) => interval.kind === 'work' || interval.kind === 'rest');
  for (let index = 1; index < body.length; index += 1) {
    if (body[index].kind === body[index - 1].kind) return false;
  }
  return true;
};

for (const goal of GOAL_KEYS) {
  for (const minutes of DURATIONS) {
    const label = `${goal}/${minutes}m`;
    const plan = buildPlan({ goal, minutes });
    const total = plan.intervals.reduce((sum, interval) => sum + interval.seconds, 0);

    check(`${label}: fills the requested duration`, total === minutes * 60, { total, want: minutes * 60 });
    check(`${label}: starts with warm up`, plan.intervals[0].kind === 'warmup', plan.intervals[0]);
    check(`${label}: ends with cool down`,
      plan.intervals[plan.intervals.length - 1].kind === 'cooldown', plan.intervals.slice(-1));
    check(`${label}: has work and rest`,
      plan.intervals.some((interval) => interval.kind === 'work')
      && plan.intervals.some((interval) => interval.kind === 'rest'));
    check(`${label}: alternates work and rest`, isAlternating(plan.intervals));
    check(`${label}: targets are rideable`, plan.intervals.every((interval) => (
      interval.cadence >= 55 && interval.cadence <= 120
      && interval.resistance >= 1 && interval.resistance <= 32)));
    check(`${label}: no sliver blocks`, plan.intervals.every((interval) => interval.seconds >= 15));
    check(`${label}: summary mentions the length`, summarise(plan).includes(`${minutes} min`), summarise(plan));

    // Every block boundary must resolve to that block, and the plan must end.
    let start = 0;
    let boundariesOk = true;
    plan.intervals.forEach((interval, index) => {
      const at = stateAt(plan, start);
      if (!at || at.index !== index) boundariesOk = false;
      start += interval.seconds;
    });
    check(`${label}: stateAt resolves every boundary`, boundariesOk);
    check(`${label}: stateAt clamps past the end`,
      stateAt(plan, plan.totalSeconds + 60).index === plan.intervals.length - 1);
    check(`${label}: stateAt clamps below zero`, stateAt(plan, -10).index === 0);

    const cues = buildCues(plan);
    check(`${label}: cues start at zero`, cues.length > 0 && cues[0].at === 0, cues.slice(0, 1));
    check(`${label}: cues are ordered`, cues.every((cue, index) => index === 0 || cue.at >= cues[index - 1].at));
    check(`${label}: cues stay inside the plan`, cues.every((cue) => cue.at >= 0 && cue.at < plan.totalSeconds));
    check(`${label}: every cue has text`, cues.every((cue) => typeof cue.text === 'string' && cue.text.length > 0));
  }
}

// Structure sanity: HIIT should produce more blocks than endurance over the same time.
const hiit = buildPlan({ goal: 'hiit', minutes: 20 });
const endurance = buildPlan({ goal: 'endurance', minutes: 20 });
check('HIIT has more blocks than endurance',
  hiit.intervals.length > endurance.intervals.length, { hiit: hiit.intervals.length, endurance: endurance.intervals.length });
check('HIIT work cadence is harder than endurance',
  hiit.intervals.find((interval) => interval.kind === 'work').cadence
  > endurance.intervals.find((interval) => interval.kind === 'work').cadence);

// Unknown/missing options must not throw.
const fallback = buildPlan({ goal: 'nope', minutes: 'x' });
check('unknown goal falls back to a valid plan',
  fallback.goal === 'endurance' && fallback.intervals.length > 2 && fallback.minutes === 30, fallback.goal);

/* ------------------------------------------------------------- difficulty */
const shape = (planIn) => planIn.intervals.map((interval) => interval.seconds).join(',');

for (const goal of GOAL_KEYS) {
  const easy = buildPlan({ goal, minutes: 20, level: LEVEL_MIN });
  const moderate = buildPlan({ goal, minutes: 20, level: 3 });
  const hard = buildPlan({ goal, minutes: 20, level: LEVEL_MAX });

  check(`${goal}: difficulty keeps the plan shape`,
    shape(easy) === shape(moderate) && shape(moderate) === shape(hard), shape(hard));
  check(`${goal}: harder raises every target`,
    hard.intervals.every((interval, index) => interval.resistance >= moderate.intervals[index].resistance
      && interval.cadence >= moderate.intervals[index].cadence), hard.intervals);
  check(`${goal}: easier lowers every target`,
    easy.intervals.every((interval, index) => interval.resistance <= moderate.intervals[index].resistance
      && interval.cadence <= moderate.intervals[index].cadence), easy.intervals);
  check(`${goal}: targets stay rideable at every level`,
    [easy, moderate, hard].every((planIn) => planIn.intervals.every((interval) => (
      interval.resistance >= 1 && interval.resistance <= 32
      && interval.cadence >= 50 && interval.cadence <= 120))));
}

check('difficulty is clamped to the scale',
  buildPlan({ goal: 'hiit', minutes: 10, level: 99 }).level === LEVEL_MAX
  && buildPlan({ goal: 'hiit', minutes: 10, level: -3 }).level === LEVEL_MIN);

/* --------------------------------------------------------------- cues */
for (const goal of GOAL_KEYS) {
  for (const minutes of DURATIONS) {
    const label = `${goal}/${minutes}m`;
    const planIn = buildPlan({ goal, minutes, level: 3 });
    const cues = buildCues(planIn);

    let start = 0;
    let countdownOk = true;
    let cheerOk = true;
    planIn.intervals.forEach((interval) => {
      const end = start + interval.seconds;
      if (interval.seconds >= 14) {
        for (let second = 1; second <= 10; second += 1) {
          const found = cues.some((cue) => cue.kind === 'count'
            && Math.abs(cue.at - (end - second)) < 1e-6
            && cue.text === COUNTDOWN[second - 1]);
          if (!found) countdownOk = false;
        }
      }
      if ((interval.kind === 'work' || interval.kind === 'warmup') && interval.seconds >= 25) {
        const found = cues.some((cue) => cue.kind === 'cheer' && cue.at > start && cue.at <= end - 12);
        if (!found) cheerOk = false;
      }
      start = end;
    });

    check(`${label}: counts down 10 to 1 before every block change`, countdownOk);
    check(`${label}: encourages during the block, not just at the edges`, cheerOk);

    const phrases = new Set([...ENCOURAGEMENTS, ...REST_LINES]);
    const cheers = cues.filter((cue) => cue.kind === 'cheer');
    check(`${label}: only uses known coaching lines`, cheers.every((cue) => phrases.has(cue.text)));
    check(`${label}: never says the same line twice in a row`,
      cheers.every((cue, index) => index === 0 || cue.text !== cheers[index - 1].text));
  }
}

// A loop of a few sentences is what makes a voice coach sound robotic.
check('the encouragement pool is deep enough to avoid repetition', ENCOURAGEMENTS.length >= 20,
  ENCOURAGEMENTS.length);
check('the rest pool has room to vary too', REST_LINES.length >= 8, REST_LINES.length);
check('encouragement lines are unique', new Set(ENCOURAGEMENTS).size === ENCOURAGEMENTS.length);
check('rest lines are unique', new Set(REST_LINES).size === REST_LINES.length);

Object.entries(PUSH_LINES).forEach(([kind, lines]) => {
  check(`under-target lines for "${kind}" are usable`,
    lines.length > 0 && lines.every((line) => typeof line === 'string' && line.length > 8)
    && new Set(lines).size === lines.length, lines);
});

// Target calls rotate their wording so repeated blocks do not sound identical.
const hiitTargets = buildPlan({ goal: 'hiit', minutes: 20 }).intervals;
check('target calls rotate through several phrasings',
  new Set(hiitTargets.map((interval, index) => plans.cueForInterval(interval, index))).size >= 3,
  hiitTargets.length);

const hiitCues = buildCues(buildPlan({ goal: 'hiit', minutes: 10 }));
check('a 10 minute HIIT plan has a countdown for each of its 12 blocks',
  hiitCues.filter((cue) => cue.kind === 'count').length === 120,
  hiitCues.filter((cue) => cue.kind === 'count').length);

/* --------------------------------------------------------------- summary */
const stats = computeSessionStats([
  { cadence: 90, resistance: 10, targetCadence: 90, targetResistance: 10 },
  { cadence: 80, resistance: 12, targetCadence: 90, targetResistance: 10 },
  { cadence: 95, resistance: 11, targetCadence: 90, targetResistance: 10 },
  { cadence: null, resistance: 9, targetCadence: 90, targetResistance: 10 },
]);
check('session summary averages cadence', stats.avgCadence === 88.3, stats.avgCadence);
check('session summary peaks cadence', stats.maxCadence === 95, stats.maxCadence);
check('session summary averages resistance', stats.avgResistance === 10.5, stats.avgResistance);
check('session summary peaks resistance', stats.maxResistance === 12, stats.maxResistance);
check('session summary scores time on target', stats.onTargetPct === 50, stats.onTargetPct);

const emptyStats = computeSessionStats([]);
check('empty session summary is null-safe',
  emptyStats.avgCadence === null && emptyStats.maxCadence === null && emptyStats.onTargetPct === null, emptyStats);

const noDataStats = computeSessionStats([
  { cadence: null, resistance: null, targetCadence: 90, targetResistance: 10 },
  { cadence: null, resistance: null, targetCadence: 90, targetResistance: 10 },
]);
check('sessions without bike data report unknown, not 0%', noDataStats.onTargetPct === null, noDataStats);

/* ------------------------------------------------- under-target nudges */
const workInterval = { kind: 'work', label: 'Effort', cadence: 90, resistance: 10 };
const newWatch = () => ({ cadenceSince: null, resistanceSince: null, lastAt: -999, line: 0 });
const nudgeAt = (watch, elapsed, cadence, resistance, interval = workInterval) => plans.pushDecision(watch, {
  elapsed, interval, cadence, resistance,
});

let watch = newWatch();
check('a short dip under target stays silent',
  nudgeAt(watch, 0, 70, 10) === null && nudgeAt(watch, 5, 70, 10) === null, watch);
check('catching the target restarts the clock',
  nudgeAt(watch, 8, 90, 10) === null && watch.cadenceSince === null, watch);
check('sustained low cadence earns a cadence nudge',
  nudgeAt(watch, 10, 70, 10) === null
  && nudgeAt(watch, 21, 70, 10) === null
  && PUSH_LINES.cadence.includes(nudgeAt(watch, 22, 70, 10)), watch);
check('the nudge is not repeated straight away',
  nudgeAt(watch, 30, 70, 10) === null && nudgeAt(watch, 33, 70, 10) === null, watch);
check('a later dip earns a new nudge',
  PUSH_LINES.cadence.includes(nudgeAt(watch, 45, 70, 10)), watch);

watch = newWatch();
nudgeAt(watch, 0, 90, 5);
check('low resistance alone earns a resistance nudge',
  PUSH_LINES.resistance.includes(nudgeAt(watch, 13, 90, 5)), watch);

watch = newWatch();
nudgeAt(watch, 0, 70, 5);
check('being under on both earns a combined nudge',
  PUSH_LINES.both.includes(nudgeAt(watch, 13, 70, 5)), watch);

watch = newWatch();
const restInterval = { kind: 'rest', label: 'Recover', cadence: 65, resistance: 5 };
nudgeAt(watch, 0, 40, 5, restInterval);
check('a rest block gets a gentle keep-moving line',
  PUSH_LINES.rest.includes(nudgeAt(watch, 13, 40, 5, restInterval)), watch);

watch = newWatch();
check('missing telemetry never nudges',
  nudgeAt(watch, 0, null, null) === null && nudgeAt(watch, 40, null, null) === null, watch);

/* ------------------------------------------------- lines worth saying late */
check('a countdown number may only be a beat late',
  plans.speechStillUseful('count', 400) && !plans.speechStillUseful('count', 1500),
  plans.SPEECH_BUDGET_MS.count);
check('encouragement tolerates a short delay',
  plans.speechStillUseful('cheer', 3000) && !plans.speechStillUseful('cheer', 9000),
  plans.SPEECH_BUDGET_MS.cheer);
check('block targets tolerate more delay than a countdown',
  plans.speechStillUseful('target', 5000) && plans.SPEECH_BUDGET_MS.target > plans.SPEECH_BUDGET_MS.count,
  plans.SPEECH_BUDGET_MS.target);
check('an unknown line kind falls back to the encouragement budget',
  plans.speechStillUseful('whatever', 3000) && !plans.speechStillUseful('whatever', 9000));

const failures = checks.filter((item) => !item.ok);
process.stdout.write(JSON.stringify({ ok: failures.length === 0, checks }, null, 2));
if (failures.length) process.exitCode = 1;
