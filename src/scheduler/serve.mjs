// Service entry point (server or container): settings page plus the task scheduler.
import { randomBytes } from 'node:crypto';
import { mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { setup } from '../commands/setup.mjs';
import { paths } from '../store/paths.mjs';
import { startServer } from '../ui/server.mjs';
import { optionsFromEnv, runLoop } from './run.mjs';
import { updateScheduler } from './store.mjs';

const PORT = 8765;

/** The token survives restarts, so a bookmarked link keeps working. */
function loadToken() {
  const file = join(paths.home, 'ui-token');
  try {
    const saved = readFileSync(file, 'utf8').trim();
    if (saved) return saved;
  } catch {}
  const token = randomBytes(24).toString('hex');
  mkdirSync(paths.home, { recursive: true });
  writeFileSync(file, token, { mode: 0o600 });
  return token;
}

/** @param {string} root first project folder, or the root itself */
function firstProject(root) {
  const dirs = readdirSync(root, { withFileTypes: true })
    .filter((e) => e.isDirectory() && !e.name.startsWith('.'))
    .map((e) => e.name)
    .sort();
  return dirs.length ? join(root, dirs[0]) : root;
}

const root = process.env.PARTITION_PROJECTS_DIR || process.cwd();
const publicUrl = new URL(process.env.PARTITION_UI_URL || `http://localhost:${PORT}`);

console.log(setup());
process.env.PARTITION_SCHEDULER = process.env.PARTITION_AUTORUN === 'off' ? '' : 'on';

const server = await startServer({
  project: firstProject(root),
  port: PORT,
  host: '0.0.0.0',
  token: loadToken(),
  allowedHosts: [publicUrl.host, `localhost:${PORT}`],
});
server.setWindowManaged(true); // never shut down because no browser is open
console.log(`Settings page: ${publicUrl.origin}/#${server.token}`);

const stop = new AbortController();
for (const signal of ['SIGINT', 'SIGTERM']) process.once(signal, () => { stop.abort(); server.close(); });
// A restart in the middle of a task leaves it marked as running.
updateScheduler((s) => { s.running = null; });
if (process.env.PARTITION_SCHEDULER) void runLoop(optionsFromEnv(), stop.signal);
await server.closed;
process.exit(0);
