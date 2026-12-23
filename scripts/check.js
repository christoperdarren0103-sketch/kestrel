// Syntax and metadata check for Kestrel package.
// Runs `node --check` on all source files and validates package.json.

import fsp from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');

const SOURCE_DIRS = ['src', 'bin', 'test', 'scripts'];
const REQUIRED_FILES = ['README.md', 'LICENSE', 'CHANGELOG.md'];

let hasErrors = false;

function error(msg) {
  console.error(`✗ ${msg}`);
  hasErrors = true;
}

function ok(msg) {
  console.log(`✓ ${msg}`);
}

async function checkSyntax(file) {
  const result = spawnSync('node', ['--check', file], { cwd: ROOT, encoding: 'utf8' });
  if (result.status !== 0) {
    error(`Syntax error in ${file}:\n${result.stderr}`);
    return false;
  }
  return true;
}

async function main() {
  console.log('Checking syntax...');
  
  // Check all JS files in source directories
  for (const dir of SOURCE_DIRS) {
    const dirPath = path.join(ROOT, dir);
    try {
      const entries = await fsp.readdir(dirPath, { withFileTypes: true });
      for (const entry of entries) {
        if (entry.isFile() && entry.name.endsWith('.js')) {
          const file = path.join(dir, entry.name);
          if (await checkSyntax(file)) {
            ok(`Syntax OK: ${file}`);
          }
        } else if (entry.isDirectory()) {
          // Recurse into subdirectories
          const subDir = path.join(dir, entry.name);
          const subEntries = await fsp.readdir(path.join(ROOT, subDir), { withFileTypes: true });
          for (const subEntry of subEntries) {
            if (subEntry.isFile() && subEntry.name.endsWith('.js')) {
              const file = path.join(subDir, subEntry.name);
              if (await checkSyntax(file)) {
                ok(`Syntax OK: ${file}`);
              }
            }
          }
        }
      }
    } catch (err) {
      if (err.code !== 'ENOENT') {
        error(`Failed to read ${dir}: ${err.message}`);
      }
    }
  }

  // Check package.json
  console.log('\nChecking package.json...');
  const pkgPath = path.join(ROOT, 'package.json');
  const pkg = JSON.parse(await fsp.readFile(pkgPath, 'utf8'));
  
  if (pkg.dependencies && Object.keys(pkg.dependencies).length > 0) {
    error('package.json must not have runtime dependencies (dependencies should be empty)');
  } else {
    ok('No runtime dependencies');
  }
  
  if (!pkg.bin || !pkg.bin.kestrel) {
    error('package.json must have bin.kestrel entry');
  } else if (!pkg.bin.kestrel.endsWith('bin/kestrel.js')) {
    error('bin.kestrel must point to bin/kestrel.js');
  } else {
    ok('Binary entry correct');
  }
  
  for (const file of REQUIRED_FILES) {
    const filePath = path.join(ROOT, file);
    try {
      await fsp.access(filePath);
      ok(`Required file exists: ${file}`);
    } catch {
      error(`Missing required file: ${file}`);
    }
  }
  
  if (pkg.type !== 'module') {
    error('package.json must have "type": "module"');
  } else {
    ok('ESM package type');
  }
  
  if (!pkg.engines || !pkg.engines.node || !pkg.engines.node.includes('20')) {
    error('package.json engines.node should require Node >= 20');
  } else {
    ok('Node engine requirement');
  }

  // Check scripts
  const requiredScripts = ['test', 'check', 'start', 'prepublishOnly'];
  for (const script of requiredScripts) {
    if (!pkg.scripts || !pkg.scripts[script]) {
      error(`Missing required script: ${script}`);
    } else {
      ok(`Script exists: ${script}`);
    }
  }

  // Check files array
  if (!pkg.files || !Array.isArray(pkg.files)) {
    error('package.json must have files array');
  } else {
    const requiredInFiles = ['bin', 'src', 'README.md', 'LICENSE', 'CHANGELOG.md'];
    for (const f of requiredInFiles) {
      if (!pkg.files.includes(f)) {
        error(`files array must include ${f}`);
      } else {
        ok(`files includes ${f}`);
      }
    }
    // Ensure test and scripts are NOT in files
    for (const f of ['test', 'scripts']) {
      if (pkg.files.includes(f)) {
        error(`files array should not include ${f}`);
      } else {
        ok(`files excludes ${f}`);
      }
    }
  }

  console.log('\n' + (hasErrors ? '✗ CHECKS FAILED' : '✓ ALL CHECKS PASSED'));
  process.exitCode = hasErrors ? 1 : 0;
}

main().catch((err) => {
  console.error('Fatal error:', err);
  process.exit(1);
});
