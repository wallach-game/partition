// Picks the project that has used the least of its share and gives its next TASKS.md item to `claude -p`.
import { spawn, spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { check } from '../commands/check.mjs';
import { record } from '../claude/statusline.mjs';
import { FETCHING_ENV, findClaude, parseUsage } from '../claude/usage.mjs';
import { loadConfig } from '../store/config.mjs';
import { claudeDir, paths } from '../store/paths.mjs';
import { loadState, updateState } from '../store/state.mjs';
import { projectName } from '../project.mjs';
import { isAlive } from '../owner.mjs';
import { WINDOW_KEYS } from '../core/window.mjs';
import { loadScheduler, updateScheduler } from './store.mjs';
import { commit, git, prepare, publish } from './workspace.mjs';

const TASK_FILE = 'TASKS.md';
const DONE_MARK = 'TASK_DONE';
const MAX_FAILURES = 2;
const TASK_TIMEOUT_MS = 60 * 60 * 1000;

/** @param {string} text unchecked markdown checkboxes, in order */
export function parseTasks(text) {
  return [...text.matchAll(/^[ \t]*[-*] \[ \] +(.+?)[ \t\r]*$/gm)].map((m) => m[1]);
}

/**
 * Account usage for deciding whether to start. An unused window may come without a reset time,
 * so percentages alone are enough here; recording needs the full reading.
 * @param {string} text output of `claude -p "/usage"`
 */
export function readUsage(text) {
  const five = /^Current session: (\d+(?:\.\d+)?)% used/m.exec(text);
  const week = /^Current week \(all models\): (\d+(?:\.\d+)?)% used/m.exec(text);
  return five && week ? { five: Number(five[1]), week: Number(week[1]), limits: parseUsage(text) } : null;
}

function fetchAccountUsage() {
  const bin = findClaude();
  if (!bin) return null;
  const r = spawnSync(bin, ['-p', '/usage'], {
    cwd: tmpdir(), env: { ...process.env, [FETCHING_ENV]: '1' }, encoding: 'utf8', timeout: 30_000,
  });
  return r.status === 0 ? readUsage(r.stdout) : null;
}

/** @param {{ cwd: string, args: string[], env: NodeJS.ProcessEnv }} o @returns {Promise<{ code: number | null, stdout: string, stderr: string }>} */
function runClaude({ cwd, args, env }) {
  return new Promise((resolve) => {
    const bin = findClaude();
    if (!bin) return resolve({ code: 127, stdout: '', stderr: 'claude not found' });
    const child = spawn(bin, args, { cwd, env, stdio: ['ignore', 'pipe', 'pipe'], timeout: TASK_TIMEOUT_MS });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (c) => (stdout += c));
    child.stderr.on('data', (c) => (stderr = (stderr + c).slice(-2000)));
    child.on('error', (e) => resolve({ code: 1, stdout, stderr: e.message }));
    child.on('close', (code) => resolve({ code, stdout, stderr }));
  });
}

/**
 * Only projects that you gave a budget and that have an open task are ever run.
 * @param {string} root folder with one git repository per project
 */
export function candidates(root, nowSec = Date.now() / 1000) {
  const config = loadConfig();
  const state = loadState();
  const sched = loadScheduler();
  const out = [];
  for (const entry of readdirSync(root, { withFileTypes: true })) {
    if (!entry.isDirectory() || entry.name.startsWith('.')) continue;
    const project = join(root, entry.name);
    const budget = config.budgets[project];
    const taskFile = join(project, TASK_FILE);
    if (!budget || !existsSync(join(project, '.git')) || !existsSync(taskFile)) continue;
    const task = parseTasks(readFileSync(taskFile, 'utf8')).find(
      (t) => !sched.done[project]?.includes(t) && (sched.failed[project]?.[t] ?? 0) < MAX_FAILURES,
    );
    if (!task) continue;
    const c = check(project, config, state, nowSec);
    if (c.stage === 'wrap' || c.stage === 'block') continue;
    // Fraction of the share already used, in the tighter of the two windows.
    const spent = Math.max(0, ...WINDOW_KEYS.filter((k) => budget[k]).map((k) => c.windows[k].used / /** @type {number} */ (budget[k])));
    out.push({ project, task, spent, lastRun: sched.lastRun[project] ?? 0 });
  }
  return out.sort((a, b) => a.spent - b.spent || a.lastRun - b.lastRun);
}

/** Only one scheduler at a time may work. */
function takeRunLock() {
  const file = join(paths.home, 'run.pid');
  mkdirSync(paths.home, { recursive: true });
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      writeFileSync(file, String(process.pid), { flag: 'wx' });
      return () => rmSync(file, { force: true });
    } catch {
      let pid = 0;
      try { pid = Number(readFileSync(file, 'utf8')); } catch {}
      if (pid && isAlive(pid)) return null;
      rmSync(file, { force: true });
    }
  }
  return null;
}

/** Marks the task `- [x]` in TASKS.md. @param {string} file @param {string} task @returns {boolean} */
export function tickTask(file, task) {
  const lines = readFileSync(file, 'utf8').split('\n');
  const i = lines.findIndex((l) => parseTasks(l)[0] === task);
  if (i < 0) return false;
  lines[i] = lines[i].replace('[ ]', '[x]');
  writeFileSync(file, lines.join('\n'));
  return true;
}

/** @param {string} id */
function findTranscript(id) {
  const base = join(claudeDir(), 'projects');
  if (!existsSync(base)) return undefined;
  return readdirSync(base).map((d) => join(base, d, `${id}.jsonl`)).find((f) => existsSync(f));
}

/** Count this run for the project. `claude -p` has no status line, so the scheduler does it. */
function recordRun(/** @type {string} */ project, /** @type {string} */ session, /** @type {ReturnType<typeof readUsage>} */ usage) {
  if (!usage?.limits) return;
  const transcript = findTranscript(session);
  if (transcript) {
    // Register the file first so a long run is counted from its start, not only its last minutes.
    updateState((s) => (s.transcripts[transcript] ? s : {
      ...s, transcripts: { ...s.transcripts, [transcript]: { offset: 0, seen: {}, touchedAt: Date.now() } },
    }));
  }
  record({ cwd: project, transcript_path: transcript, rate_limits: usage.limits }, Date.now(), 'usage');
}

/** @param {string} project @param {string} task */
function promptFor(project, task) {
  return [
    `You are working unattended on the project "${projectName(project)}". Nobody can answer questions.`,
    `Do this one task from ${TASK_FILE}:`,
    '',
    task,
    '',
    `Do not edit ${TASK_FILE} and do not commit; your changes are committed for you.`,
    `If you made all the changes the task needs, end your reply with a line containing only ${DONE_MARK}.`,
    'Not being able to run commands or tests does not make it unfinished: say what should be run, then still add that line.',
    'Otherwise explain what is left.',
  ].join('\n');
}

/** `git config partition.test "<command>"`: must pass before work counts as done. */
function testCommandOf(/** @type {string} */ project) {
  try {
    return git(project, 'config', 'partition.test');
  } catch {
    return '';
  }
}

/** @param {string} command @param {string} cwd @returns {Promise<{ ok: boolean, output: string }>} */
export function runTests(command, cwd, timeoutMs = TASK_TIMEOUT_MS) {
  return new Promise((resolve) => {
    const unix = process.platform !== 'win32';
    // Own process group, so a timeout also stops everything the tests started.
    const child = spawn(command, { cwd, shell: true, detached: unix, stdio: ['ignore', 'pipe', 'pipe'], env: { ...process.env, CI: 'true' } });
    let output = '';
    const keep = (/** @type {Buffer} */ c) => { output = (output + c).slice(-4000); };
    child.stdout.on('data', keep);
    child.stderr.on('data', keep);
    const timer = setTimeout(() => {
      output += '\ntests timed out';
      try { if (unix && child.pid) process.kill(-child.pid, 'SIGKILL'); else child.kill(); } catch {}
    }, timeoutMs);
    child.on('error', (e) => { clearTimeout(timer); resolve({ ok: false, output: e.message }); });
    child.on('close', (code) => { clearTimeout(timer); resolve({ ok: code === 0, output }); });
  });
}

/**
 * @param {{ root: string, reserve?: number, allowedTools?: string }} options reserve: percent of each limit kept for you
 * @param {{ claude?: typeof runClaude, usage?: typeof fetchAccountUsage }} [deps] for tests
 * @returns {Promise<{ ran: boolean, note: string }>}
 */
export async function runOnce({ root, reserve = 20, allowedTools }, deps = {}) {
  const usageNow = deps.usage ?? fetchAccountUsage;
  const idle = (/** @type {string} */ note) => {
    updateScheduler((s) => { s.note = note; s.running = null; });
    return { ran: false, note };
  };
  const release = takeRunLock();
  if (!release) return { ran: false, note: 'another scheduler is already working' };
  try {
    if (loadScheduler().paused) return idle('paused');
    if (!candidates(root).length) return idle('no project has a share and an open task');
    const usage = usageNow();
    // Unlike the hooks, the scheduler does not start when it cannot see the usage.
    if (!usage) return idle('cannot read Claude usage (is Claude logged in?)');
    if (Math.max(usage.five, usage.week) >= 100 - reserve) return idle(`account is at ${Math.max(usage.five, usage.week)}%, keeping ${reserve}% for you`);
    if (usage.limits) record({ cwd: root, rate_limits: usage.limits }, Date.now(), 'usage');
    const next = candidates(root)[0];
    if (!next) return idle('every project with tasks has used its share');
    const { project, task } = next;

    // A repository problem (missing branch, merge conflict) is not the task's fault, so it is not counted against it.
    let dir;
    try {
      dir = prepare(project);
    } catch (err) {
      updateScheduler((s) => { s.lastRun[project] = Date.now(); });
      return idle(`${projectName(project)}: ${(err instanceof Error ? err.message : String(err)).trim().slice(-200)}`);
    }

    updateScheduler((s) => { s.running = { project, task, startedAt: Date.now() }; s.note = ''; s.lastRun[project] = Date.now(); });
    /** @type {'done' | 'unfinished' | 'failed'} */
    let status = 'failed';
    let detail = '';
    try {
      const session = randomUUID();
      const r = await (deps.claude ?? runClaude)({
        cwd: dir,
        args: ['-p', promptFor(project, task), '--session-id', session, '--permission-mode', 'acceptEdits',
          '--output-format', 'json', ...(allowedTools ? ['--allowedTools', allowedTools] : [])],
        env: { ...process.env, PARTITION_PROJECT: project },
      });
      let reply = { result: '', is_error: true };
      try { reply = JSON.parse(r.stdout); } catch {}
      recordRun(project, session, usageNow());
      const text = String(reply.result ?? '');
      const finished = r.code === 0 && !reply.is_error && new RegExp(`^${DONE_MARK}\\s*$`, 'm').test(text);
      const stage = check(project, loadConfig(), loadState(), Date.now() / 1000).stage;
      const limited = stage === 'wrap' || stage === 'block' || /usage limit|limit reached|rate.?limit|hit your .*limit/i.test(`${text}\n${r.stderr}`);
      status = finished ? 'done' : limited ? 'unfinished' : 'failed';
      // Commit before testing, so that files the tests create are not committed.
      const changed = commit(dir, `${status === 'done' ? '' : 'WIP: '}${task}\n\nRun by partition.`);
      let why = finished ? '' : (text || r.stderr).trim().slice(-300);
      const test = testCommandOf(project);
      let tested = '';
      if (finished && changed && test) {
        updateScheduler((s) => { if (s.running) s.running.task = `testing: ${task}`; });
        const t = await runTests(test, dir);
        if (t.ok) tested = ', tests passed';
        else { status = 'failed'; why = `tests failed: ${t.output.trim().slice(-600)}`; }
      }
      const branch = changed ? publish(project, dir, status === 'done') : '';
      detail = `${changed ? `committed to ${branch}` : 'no changes'}${tested}${why ? `: ${why}` : ''}`;
    } catch (err) {
      detail = err instanceof Error ? err.message.slice(0, 300) : String(err);
    }
    let ticked = false;
    if (status === 'done') {
      try { ticked = tickTask(join(project, TASK_FILE), task); } catch {}
    }
    updateScheduler((s) => {
      s.running = null;
      s.log.unshift({ at: Date.now(), project, task, status, detail });
      // A ticked box is the record; remember it here only if the file could not be ticked.
      if (status === 'done' && !ticked) (s.done[project] ??= []).push(task);
      if (status === 'failed') (s.failed[project] ??= {})[task] = (s.failed[project]?.[task] ?? 0) + 1;
    });
    return { ran: true, note: `${projectName(project)}: ${status} - ${task} (${detail})` };
  } finally {
    release();
  }
}

/**
 * @param {Parameters<typeof runOnce>[0] & { everyMinutes?: number }} options
 * @param {AbortSignal} [signal]
 */
export async function runLoop(options, signal) {
  const { setTimeout: sleep } = await import('node:timers/promises');
  let last = '';
  while (!signal?.aborted) {
    let result = { ran: false, note: '' };
    try {
      result = await runOnce(options);
    } catch (err) {
      result.note = err instanceof Error ? err.message : String(err);
    }
    if (result.note !== last) console.log(`scheduler: ${(last = result.note)}`);
    try {
      await sleep((result.ran ? 0.2 : options.everyMinutes ?? 5) * 60_000, undefined, { signal });
    } catch {}
  }
}

/** Options shared by `partition run` and the service. */
export function optionsFromEnv(env = process.env) {
  return {
    root: env.PARTITION_PROJECTS_DIR || process.cwd(),
    reserve: env.PARTITION_RESERVE ? Number(env.PARTITION_RESERVE) : 20,
    everyMinutes: env.PARTITION_EVERY ? Number(env.PARTITION_EVERY) : 5,
    allowedTools: env.PARTITION_ALLOWED_TOOLS || undefined,
  };
}
