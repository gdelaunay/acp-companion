// npm publish guard (prepublishOnly): clean Git tree, type-check and tests before anything leaves.
// The build itself is done by prepack. node scripts/prepublish.mjs
import { spawnSync } from 'node:child_process';
import { join } from 'node:path';

const root = join(import.meta.dirname, '..');
// npm is npm.cmd on Windows: go through the shell, fixed command names only
const run = (command) => spawnSync(command, { cwd: root, stdio: 'inherit', shell: true }).status === 0;

// Tracked or not-ignored files: what would ship without being committed
const status = spawnSync('git', ['status', '--porcelain'], { cwd: root, encoding: 'utf8' });
if (status.status !== 0) {
  console.error('Publish refused: unreadable Git state (git missing, or not a repository).');
  process.exit(1);
}
if (status.stdout.trim()) {
  console.error(`Publish refused: uncommitted changes.\n${status.stdout}`);
  process.exit(1);
}
if (!run('npm run check')) {
  console.error('Publish refused: type errors.');
  process.exit(1);
}
if (!run('npm test')) {
  console.error('Publish refused: failing tests.');
  process.exit(1);
}
