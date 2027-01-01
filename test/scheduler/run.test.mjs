import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { useTempHome } from '../helpers.mjs';
import { candidates, parseTasks, readUsage, runOnce } from '../../src/scheduler/run.mjs';
import { loadScheduler, updateScheduler } from '../../src/scheduler/store.mjs';
import { git } from '../../src/scheduler/workspace.mjs';
import { setProjectBudget } from '../../src/commands/budget.mjs';
import { findProject } from '../../src/project.mjs';
import { parseUsage } from '../../src/claude/usage.mjs';

const root = useTempHome();
const projects = join(root, 'projects');

function makeProject(/** @type {string} */ name, /** @type {string} */ tasks) {
  const dir = join(projects, name);
  mkdirSync(dir, { recursive: true });
  git(dir, 'init', '-q');
  git(dir, 'config', 'user.email', 't@example.test');
  git(dir, 'config', 'user.name', 't');
  writeFileSync(join(dir, 'TASKS.md'), tasks);
  git(dir, 'add', '-A');
  git(dir, 'commit', '-qm', 'init');
  return dir;
}

const usage = (/** @type {number} */ pct) => () => ({ five: pct, week: pct, limits: null });
/** A stand-in for `claude -p` that writes a file. */
const fake = (/** @type {string} */ file, /** @type {string} */ reply, code = 0) =>
  async (/** @type {{ cwd: string, args: string[], env: NodeJS.ProcessEnv }} */ o) => {
    writeFileSync(join(o.cwd, file), 'x\n');
    return { code, stdout: JSON.stringify({ result: reply, is_error: code !== 0 }), stderr: '' };
  };

test('parsing', () => {
  assert.deepEqual(parseTasks('# t\r\n- [ ] one\r\n- [x] two\r\n  * [ ] three \r\n'), ['one', 'three']);
  assert.deepEqual(readUsage('Current session: 0% used\nCurrent week (all models): 12% used'), { five: 0, week: 12, limits: null });
  assert.equal(readUsage('nonsense'), null);
});

test('only budgeted projects with tasks run; work lands on partition/auto and the checkout is untouched', async () => {
  const a = makeProject('a', '- [ ] write a\n- [ ] second\n');
  makeProject('nobudget', '- [ ] never\n');
  assert.deepEqual(candidates(projects), []);
  setProjectBudget(a, 'fiveHour', 30, 'en');
  assert.deepEqual(candidates(projects).map((c) => c.task), ['write a']);

  const head = git(a, 'rev-parse', 'HEAD');
  let seen;
  const r = await runOnce({ root: projects }, {
    usage: usage(10),
    claude: async (o) => { seen = o; return fake('a.txt', 'ok\nTASK_DONE')(o); },
  });
  assert.equal(r.ran, true);
  assert.equal(seen?.env.PARTITION_PROJECT, a);
  assert.equal(git(a, 'rev-parse', 'HEAD'), head);
  assert.equal(existsSync(join(a, 'a.txt')), false);
  assert.equal(git(a, 'show', 'partition/auto:a.txt'), 'x');
  assert.equal(readFileSync(join(a, 'TASKS.md'), 'utf8'), '- [x] write a\n- [ ] second\n');

  // The next task builds on the unmerged work.
  await runOnce({ root: projects }, { usage: usage(10), claude: fake('b.txt', 'TASK_DONE') });
  assert.equal(git(a, 'show', 'partition/auto:a.txt'), 'x');
  assert.equal(git(a, 'show', 'partition/auto:b.txt'), 'x');
  assert.equal(candidates(projects).length, 0);
});

test('keeps the reserve, fails closed without usage, respects pause', async () => {
  const c = makeProject('c', '- [ ] job\n');
  setProjectBudget(c, 'fiveHour', 30, 'en');
  const never = async () => { throw new Error('must not run'); };
  assert.match((await runOnce({ root: projects, reserve: 20 }, { usage: usage(80), claude: never })).note, /keeping 20%/);
  assert.match((await runOnce({ root: projects }, { usage: () => null, claude: never })).note, /cannot read/);
  updateScheduler((s) => { s.paused = true; });
  assert.equal((await runOnce({ root: projects }, { usage: usage(0), claude: never })).note, 'paused');
  updateScheduler((s) => { s.paused = false; });
});

test('a task that fails twice is skipped; partial work is kept', async () => {
  const c = join(projects, 'c');
  for (let i = 0; i < 2; i++) await runOnce({ root: projects }, { usage: usage(0), claude: fake(`f${i}`, 'broke', 1) });
  assert.equal(loadScheduler().failed[c].job, 2);
  assert.equal(candidates(projects).length, 0);
  assert.equal(git(c, 'show', 'partition/auto:f0'), 'x');
  assert.equal(readFileSync(join(c, 'TASKS.md'), 'utf8'), '- [ ] job\n');
});

test('partition.branch: finished work lands on that branch, unfinished work does not', async () => {
  const d = makeProject('d', '- [ ] good\n- [ ] half\n- [ ] also good\n');
  git(d, 'branch', 'dev');
  git(d, 'config', 'partition.branch', 'dev');
  const main = git(d, 'rev-parse', 'HEAD');
  setProjectBudget(d, 'fiveHour', 10, 'en');
  const run = (/** @type {ReturnType<typeof fake>} */ claude) => runOnce({ root: projects }, { usage: usage(0), claude });

  await run(fake('good.txt', 'TASK_DONE'));
  assert.equal(git(d, 'show', 'dev:good.txt'), 'x');
  assert.equal(git(d, 'rev-parse', 'HEAD'), main, 'the checked-out branch stays');

  updateScheduler((s) => { (s.done[d] ??= []).push('also good'); });
  await run(fake('half.txt', 'not yet', 1));
  assert.throws(() => git(d, 'show', 'dev:half.txt'));
  assert.match(git(d, 'branch', '--list', 'partition/wip-*'), /wip-/);

  git(d, 'checkout', '-q', 'dev');
  updateScheduler((s) => { s.done[d] = ['good', 'half']; });
  await run(fake('more.txt', 'TASK_DONE'));
  assert.equal(readFileSync(join(d, 'more.txt'), 'utf8').trim(), 'x', 'a checked-out target is updated on disk');
  assert.throws(() => git(d, 'show', 'dev:half.txt'));
});

test('reset times as printed by Claude Code 2.1.302, and a missing target branch', async () => {
  const now = Date.UTC(2026, 11, 27, 18);
  const limits = parseUsage('Current session: 3% used · resets Dec 27, 11pm (UTC)\nCurrent week (all models): 8% used · resets Jan 2, 2027, 12pm (UTC)', now);
  assert.equal(limits?.five_hour.resets_at, Date.UTC(2026, 11, 27, 23) / 1000);
  assert.equal(limits?.seven_day.resets_at, Date.UTC(2027, 0, 2, 12) / 1000);

  const extra = parseUsage('Current session: 6% used · 35m of 5h · resets Dec 27, 11pm (UTC)\nCurrent week (all models): 8% used · day 2 of 7 · resets Jan 2, 2027, 12pm (UTC)', now);
  assert.equal(extra?.five_hour.used_percentage, 6);
  assert.equal(extra?.seven_day.resets_at, Date.UTC(2027, 0, 2, 12) / 1000);

  const e = makeProject('e', '- [ ] task\n');
  git(e, 'config', 'partition.branch', 'nope');
  setProjectBudget(e, 'fiveHour', 5, 'en');
  const r = await runOnce({ root: projects }, { usage: usage(0), claude: async () => { throw new Error('must not run'); } });
  assert.equal(r.ran, false);
  assert.equal(loadScheduler().failed[e], undefined);
});

test('partition.test gates the target branch', async () => {
  const f = makeProject('f', '- [ ] breaks\n- [ ] works\n');
  git(f, 'branch', 'dev');
  git(f, 'config', 'partition.branch', 'dev');
  git(f, 'config', 'partition.test', 'node -e "process.exit(require(\'fs\').existsSync(\'bad.txt\')?1:0)"');
  setProjectBudget(f, 'fiveHour', 1, 'en');
  writeFileSync(join(projects, 'e', 'TASKS.md'), ''); // leave only this project with work

  await runOnce({ root: projects }, { usage: usage(0), claude: fake('bad.txt', 'TASK_DONE') });
  assert.throws(() => git(f, 'show', 'dev:bad.txt'));
  assert.match(loadScheduler().log[0].detail, /tests failed/);
  assert.equal(loadScheduler().failed[f].breaks, 1);

  updateScheduler((s) => { s.done[f] = ['breaks']; });
  await runOnce({ root: projects }, { usage: usage(0), claude: fake('ok.txt', 'TASK_DONE') });
  assert.equal(git(f, 'show', 'dev:ok.txt'), 'x');
  assert.match(loadScheduler().log[0].detail, /tests passed/);
});

test('new commits on origin are merged into the target branch before a task runs', async () => {
  const origin = makeProject('../origin', '');
  git(origin, 'checkout', '-qb', 'dev');
  const g = join(projects, 'g');
  git(projects, 'clone', '-q', '-b', 'dev', origin, g);
  git(g, 'config', 'user.email', 't@example.test');
  git(g, 'config', 'user.name', 't');
  git(g, 'config', 'partition.branch', 'dev');
  writeFileSync(join(g, 'TASKS.md'), '- [ ] job\n');
  writeFileSync(join(origin, 'upstream.txt'), 'new\n');
  git(origin, 'add', '-A');
  git(origin, 'commit', '-qm', 'upstream');
  setProjectBudget(g, 'fiveHour', 1, 'en');
  for (const other of ['d', 'f']) writeFileSync(join(projects, other, 'TASKS.md'), '');

  let sawUpstream = false;
  await runOnce({ root: projects }, { usage: usage(0), claude: async (o) => {
    sawUpstream = existsSync(join(o.cwd, 'upstream.txt'));
    return fake('job.txt', 'TASK_DONE')(o);
  } });
  assert.equal(sawUpstream, true);
  assert.equal(git(g, 'show', 'dev:job.txt'), 'x');
  assert.equal(git(g, 'show', 'dev:upstream.txt'), 'new');

  writeFileSync(join(g, 'TASKS.md'), '- [ ] later\n');
  git(g, 'remote', 'set-url', 'origin', join(root, 'gone'));
  const r = await runOnce({ root: projects }, { usage: usage(0), claude: async () => { throw new Error('must not run'); } });
  assert.match(r.note, /cannot fetch/);
  assert.equal(loadScheduler().failed[g], undefined);
});

test('PARTITION_PROJECT overrides the folder', () => {
  process.env.PARTITION_PROJECT = '/real/project';
  try {
    assert.equal(findProject(root), '/real/project');
  } finally {
    delete process.env.PARTITION_PROJECT;
  }
});
