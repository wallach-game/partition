// scheduler.json: what the scheduler has done, what it is doing, and whether it is paused.
import { join } from 'node:path';
import { paths } from '../store/paths.mjs';
import { readJson, withLock, writeJsonAtomic } from '../store/file.mjs';

const MAX_LOG = 50;

/** @typedef {{ at: number, project: string, task: string, status: 'done' | 'unfinished' | 'failed', detail: string }} LogEntry */
/**
 * @typedef {object} SchedulerState
 * @property {boolean} paused
 * @property {string} note why nothing is running
 * @property {{ project: string, task: string, startedAt: number } | null} running
 * @property {Record<string, string[]>} done
 * @property {Record<string, Record<string, number>>} failed
 * @property {Record<string, number>} lastRun
 * @property {LogEntry[]} log newest first
 */

const file = () => join(paths.home, 'scheduler.json');

/** @returns {SchedulerState} */
export function loadScheduler() {
  return { paused: false, note: '', running: null, done: {}, failed: {}, lastRun: {}, log: [], ...readJson(file(), {}) };
}

/** @param {(s: SchedulerState) => void} change */
export function updateScheduler(change) {
  return withLock(paths.lock, () => {
    const s = loadScheduler();
    change(s);
    s.log = s.log.slice(0, MAX_LOG);
    writeJsonAtomic(file(), s);
    return s;
  });
}
