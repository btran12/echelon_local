#!/usr/bin/env node
/*
 * Plan-engine checks for static/trainer.js, run by tests/test_trainer.py.
 * Prints one JSON object: { ok, checks: [{ name, ok, detail }] }.
 */
'use strict';

const plans = require('../static/trainer.js');

const { GOAL_KEYS, DURATIONS, buildPlan, stateAt, buildCues, summarise } = plans;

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

const failures = checks.filter((item) => !item.ok);
process.stdout.write(JSON.stringify({ ok: failures.length === 0, checks }, null, 2));
if (failures.length) process.exitCode = 1;
