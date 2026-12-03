'use strict';

// When a program with "Restart on crash" exits with an error, how long to wait
// before starting it again, and when to stop trying.
//
// The delay grows with each crash inside the window, so a program that dies
// once gets straight back up while one that dies on every start doesn't spin
// the CPU or flood the logs. Past MAX_RESTARTS crashes in the window the
// manager gives up and says so on the card, until someone starts it by hand.

const RESTART_DELAYS_MS = [2000, 5000, 15000, 30000, 60000];
const CRASH_WINDOW_MS = 10 * 60 * 1000;
const MAX_RESTARTS = RESTART_DELAYS_MS.length;

// `crashTimes` includes the crash being handled. Returns the crashes still
// inside the window (to keep as the new history) and either a delay before
// the next attempt or { giveUp: true }.
function planRestart(crashTimes, now = Date.now()) {
  const recent = crashTimes.filter(t => now - t < CRASH_WINDOW_MS);
  if (recent.length > MAX_RESTARTS) {
    return { giveUp: true, crashes: recent.length, recent };
  }
  const attempt = Math.max(recent.length, 1);
  return {
    giveUp: false,
    attempt,
    maxAttempts: MAX_RESTARTS,
    delayMs: RESTART_DELAYS_MS[Math.min(attempt, RESTART_DELAYS_MS.length) - 1],
    recent
  };
}

module.exports = {
  planRestart,
  RESTART_DELAYS_MS,
  CRASH_WINDOW_MS,
  MAX_RESTARTS
};
