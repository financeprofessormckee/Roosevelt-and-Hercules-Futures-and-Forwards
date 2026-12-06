'use strict';

const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const { join } = require('node:path');
const { createContext, runInContext } = require('node:vm');

const gamePath = join(__dirname, '..', 'game.js');
const gameSource = readFileSync(gamePath, 'utf8');

function openGame(mode, eventNames, rolls) {
  const remainingRolls = rolls[Symbol.iterator]();
  const math = Object.create(Math);
  math.random = () => {
    const roll = remainingRolls.next();
    if (roll.done) throw new Error('Unexpected random draw');
    return roll.value;
  };

  // Load the browser script without running its DOMContentLoaded callback.
  const context = createContext({ document: { addEventListener() {} }, Math: math });
  runInContext(gameSource, context, { filename: gamePath });
  const game = runInContext(`({ newGame, submitDecision, nextMonth, borrow, runScenario,
    TR_EVENTS, HERC_EVENTS, NO_HEDGE_POLICY, get state() { return state; } })`, context);

  // Pick real game events in a fixed order, independent of their draw weights.
  const library = mode === 'TR' ? game.TR_EVENTS : game.HERC_EVENTS;
  const remainingEvents = eventNames[Symbol.iterator]();
  context.pickEvent = () => {
    const { value: name } = remainingEvents.next();
    const event = library.find(candidate => candidate.name === name);
    if (!event) throw new Error(`Unexpected event draw: ${name}`);
    return event;
  };

  game.newGame(mode);
  return game;
}

let checks = 0;
function equal(actual, expected, message) {
  assert.equal(actual, expected, message);
  checks++;
}

function close(actual, expected, message) {
  assert.ok(Math.abs(actual - expected) < 1e-8, `${message}: got ${actual}, expected ${expected}`);
  checks++;
}

function playMonths(game, cattle, grainByMonth, afterMonth = () => {}) {
  for (const [index, grain] of grainByMonth.entries()) {
    game.submitDecision(grain, index === 0 ? cattle : 0);
    afterMonth(index + 1, game.state);
    game.nextMonth();
  }
}

function checkSettlement(game, finalCash, benchmark, scenario) {
  equal(game.state.phase, 'ended', `${scenario} reaches settlement`);
  close(game.state.finalCash, finalCash, `${scenario} final cash`);
  close(game.state.finalBench, benchmark, `${scenario} unhedged benchmark`);
  close(game.runScenario(game.NO_HEDGE_POLICY).finalCash, benchmark, `${scenario} replayed benchmark`);
}

const quietRange = 'Quiet on the Range';
const roosevelt = openGame('TR', ['Railroad Strike!', ...Array(4).fill(quietRange)], Array(5).fill(0));
playMonths(roosevelt, 80, [80, 0, 0, 0, 0], (month, state) => {
  if (month === 1) {
    close(state.lastMtm, -1248, 'Short 80 futures loses $15.60 per head when the exchange price rises');
    close(state.monthHedgePnl, -40, 'Month 1 grain lock costs $0.50 more than spot on 80 units');
    close(state.cash, 2212, 'Month 1 cash includes futures loss, feed, and grain hedge');
  }
});
// Unhedged cash is $4000 - $2500 feed + $3500 sale = $5000. The cattle
// hedge earns $17 per head across monthly MTM and expiry, and grain costs $40.
checkSettlement(roosevelt, 6320, 5000, 'Roosevelt railroad strike');
close(roosevelt.state.futCattle, 35, 'Cattle futures converge to $35 spot at expiry');
const rooseveltPolicy = { cattleShort: () => 80, grainLock: month => month === 1 ? 80 : 0 };
close(roosevelt.runScenario(rooseveltPolicy).finalCash, 6320, 'Replay includes Roosevelt convergence once');

const herculesEvents = ['Bandit Attack!', 'Drought in Mycenae!', ...Array(3).fill('Calm on the Argolid')];
const herculesCases = [
  // Scenario, cattle contracted, final trust roll (0–1), honored, final cash
  ['Honored with enough cattle', 90, 0.79, true, 5980],
  ['Honored with a delivery shortfall', 100, 0.79, true, 5000],
  ['Defaulted with a delivery shortfall', 100, 0.80, false, 5800],
];
// The herd drops to 90. Feed costs $450 + four months at $585, and the spot
// sale brings $4500, giving $5710 unhedged. One grain lock adds $90. An
// honored cattle contract adds $2 per contracted head, with a $1000 penalty
// only if delivery is short. A final roll equal to 80% trust defaults.
for (const [scenario, cattle, finalRoll, honored, finalCash] of herculesCases) {
  const game = openGame('HERC', herculesEvents, [0, 0.79, 0.80, 0, 0, finalRoll]);
  const grain = [0, 90, 90, 0, 0];
  playMonths(game, cattle, grain);
  checkSettlement(game, finalCash, 5710, scenario);
  equal(game.state.kingHonoredCattle, honored, `${scenario} records the counterparty outcome`);
  equal(game.state.grainDefaults, 1, `${scenario} records only the failed grain lock`);
  const policy = { cattleShort: () => cattle, grainLock: month => grain[month - 1] };
  close(game.runScenario(policy).finalCash, finalCash, `${scenario} replays with the same honor rolls`);
}

const borrower = openGame('TR', Array(5).fill(quietRange), Array(5).fill(0));
playMonths(borrower, 0, [0, 0, 0, 0, 0], (month, state) => {
  if (month === 4) borrower.borrow(1000);
  if (month === 5) close(state.debt, 1100, 'Debt accrues one month of interest before settlement');
});
checkSettlement(borrower, 6400, 6500, 'Borrowing $1000 through the final month costs $100 net');
equal(borrower.state.debt, 0, 'Settlement pays off outstanding debt');

console.log(`${checks} settlement model checks passed.`);
