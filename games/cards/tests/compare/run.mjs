// Build the reference crate in a private temporary directory. Neither the
// working tree nor the regular test targets depend on a second checkout.
import { execFileSync } from 'node:child_process';
import { copyFileSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const cards = fileURLToPath(new URL('../../', import.meta.url));
const revision = '524d62c0336bf7ff1c72c6e97863fc5774c00b4f';
const read = file => execFileSync('git', ['show', revision + ':games/cards/' + file], { cwd: cards });
const parent = realpathSync(tmpdir());
const temp = mkdtempSync(join(parent, 'dock-cards-compare-'));
try {
  mkdirSync(join(temp, 'src'));
  for (const file of ['src/lib.rs', 'src/doudizhu.rs', 'src/shisanshui.rs']) {
    writeFileSync(join(temp, file), read(file));
  }
  const manifest = read('Cargo.toml').toString().replace('name = "dock-cards"', 'name = "dock-cards-reference"');
  writeFileSync(join(temp, 'Cargo.toml'), manifest +
    '\n[dependencies.dock-cards]\npath = ' + JSON.stringify(cards) +
    '\n\n[[bin]]\nname = "compare"\npath = "bench.rs"\n');
  copyFileSync(join(cards, 'Cargo.lock'), join(temp, 'Cargo.lock'));
  copyFileSync(new URL('bench.rs', import.meta.url), join(temp, 'bench.rs'));
  execFileSync('cargo', ['run', '--release', '--offline', '--bin', 'compare',
    '--manifest-path', join(temp, 'Cargo.toml'), '--', ...process.argv.slice(2)],
    { cwd: cards, stdio: 'inherit' });
} finally {
  if (dirname(realpathSync(temp)) === parent && basename(temp).startsWith('dock-cards-compare-')) {
    rmSync(temp, { recursive: true, force: true });
  }
}
