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

/**
 * @param {string} project
 * @returns {string} worktree folder, up to date with the project's current commit
 */
export function prepare(project) {
  const head = git(project, 'rev-parse', 'HEAD');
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
  return dir;
}

/** @param {string} dir @param {string} message @returns {boolean} whether there was something to commit */
export function commit(dir, message) {
  if (!git(dir, 'status', '--porcelain')) return false;
  git(dir, 'add', '-A');
  git(dir, ...identity(dir), '-c', 'commit.gpgsign=false', 'commit', '-m', message);
  return true;
}
