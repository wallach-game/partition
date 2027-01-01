// The scheduler never touches your checkout. It works in its own git worktree on the branch partition/auto.
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { paths } from '../store/paths.mjs';
import { projectName } from '../project.mjs';

export const BRANCH = 'partition/auto';

/** @param {string} cwd @param {...string} args */
export function git(cwd, ...args) {
  return execFileSync('git', ['-C', cwd, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
}

/** @param {string} cwd @param {...string} args */
function succeeds(cwd, ...args) {
  try {
    git(cwd, ...args);
    return true;
  } catch {
    return false;
  }
}

/** Commits made by the scheduler still work on a server with no git identity. */
function identity(/** @type {string} */ cwd) {
  return succeeds(cwd, 'config', 'user.email') ? [] : ['-c', 'user.name=partition', '-c', 'user.email=partition@localhost'];
}

/** The branch finished work should land on: `git config partition.branch dev`. */
function targetOf(/** @type {string} */ project) {
  return succeeds(project, 'config', 'partition.branch') ? git(project, 'config', 'partition.branch') : '';
}

/**
 * Brings new commits from origin into the target branch before a task starts, so it does not work on old code.
 * Throws when origin cannot be reached or conflicts: the task then waits instead of running.
 * @param {string} project
 * @param {string} dir
 * @param {string} target
 */
function pullOrigin(project, dir, target) {
  if (!succeeds(project, 'remote', 'get-url', 'origin')) return;
  try {
    execFileSync('git', ['-C', dir, 'fetch', '-q', 'origin', target], {
      stdio: ['ignore', 'pipe', 'pipe'], timeout: 120_000, env: { ...process.env, GIT_TERMINAL_PROMPT: '0' },
    });
  } catch (err) {
    const why = String(/** @type {{ stderr?: unknown }} */ (err).stderr ?? '').trim();
    // A branch that only exists here has nothing to pull.
    if (/couldn't find remote ref/i.test(why)) return;
    throw new Error(`cannot fetch ${target} from origin: ${why.slice(-150)}`);
  }
  if (succeeds(dir, 'merge-base', '--is-ancestor', 'FETCH_HEAD', 'HEAD')) return;
  if (!succeeds(dir, ...identity(dir), '-c', 'commit.gpgsign=false', 'merge', '--no-edit', 'FETCH_HEAD')) {
    succeeds(dir, 'merge', '--abort');
    throw new Error(`origin/${target} conflicts with your local ${target}. Merge it by hand.`);
  }
  if (publish(project, dir, true) !== target) throw new Error(`could not update ${target} with origin's commits`);
}

/**
 * Moves the worktree's commit where it belongs. Without a target branch everything stays on partition/auto.
 * @param {string} project
 * @param {string} dir
 * @param {boolean} finished
 * @returns {string} the branch that now holds the work
 */
export function publish(project, dir, finished) {
  const target = targetOf(project);
  if (!target) return BRANCH;
  if (!finished) {
    // Half-done work must not reach the target branch, now or along with a later task.
    const wip = `partition/wip-${Date.now()}`;
    git(dir, 'branch', wip, 'HEAD');
    git(dir, 'reset', '--hard', `refs/heads/${target}`);
    return wip;
  }
  const checkedOut = succeeds(project, 'symbolic-ref', '-q', 'HEAD') && git(project, 'symbolic-ref', '--short', 'HEAD') === target;
  // Fast-forward only: if the branch moved meanwhile, the next run merges it first.
  const moved = checkedOut
    ? succeeds(project, 'merge', '--ff-only', BRANCH)
    : succeeds(project, 'fetch', '.', `${BRANCH}:${target}`);
  return moved ? target : BRANCH;
}

/**
 * @param {string} project
 * @returns {string} worktree folder, up to date with the target branch (or the project's current commit)
 */
export function prepare(project) {
  const target = targetOf(project);
  const head = git(project, 'rev-parse', '--verify', target ? `refs/heads/${target}` : 'HEAD');
  const id = createHash('sha1').update(project).digest('hex').slice(0, 8);
  const dir = join(paths.home, 'worktrees', `${projectName(project)}-${id}`);
  if (!existsSync(dir)) {
    mkdirSync(join(paths.home, 'worktrees'), { recursive: true });
    git(project, 'worktree', 'prune');
    if (succeeds(project, 'rev-parse', '--verify', BRANCH)) git(project, 'worktree', 'add', dir, BRANCH);
    else git(project, 'worktree', 'add', '-b', BRANCH, dir, head);
  }
  // Leftovers from an interrupted run are stashed, not deleted.
  if (git(dir, 'status', '--porcelain')) git(dir, ...identity(dir), 'stash', 'push', '-u', '-m', 'partition leftovers');
  if (succeeds(dir, 'merge-base', '--is-ancestor', 'HEAD', head)) git(dir, 'reset', '--hard', head);
  else if (!succeeds(dir, ...identity(dir), 'merge', '--no-edit', head)) {
    succeeds(dir, 'merge', '--abort');
    throw new Error(`${BRANCH} conflicts with your branch. Merge or delete it first.`);
  }
  if (target) pullOrigin(project, dir, target);
  return dir;
}

/** @param {string} dir @param {string} message @returns {boolean} whether there was something to commit */
export function commit(dir, message) {
  if (!git(dir, 'status', '--porcelain')) return false;
  git(dir, 'add', '-A');
  git(dir, ...identity(dir), '-c', 'commit.gpgsign=false', 'commit', '-m', message);
  return true;
}
