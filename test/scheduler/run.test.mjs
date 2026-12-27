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
  assert.deepEqual(loadScheduler().done[a], ['write a']);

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

test('PARTITION_PROJECT overrides the folder', () => {
  process.env.PARTITION_PROJECT = '/real/project';
  try {
    assert.equal(findProject(root), '/real/project');
  } finally {
    delete process.env.PARTITION_PROJECT;
  }
});
