#!/usr/bin/env node

/**
 * Version Sync Script
 *
 * Synchronizes the version from root package.json to all sub-packages.
 * Run this before creating a release to ensure all packages have the same version.
 *
 * Usage:
 *   node scripts/sync-version.js
 *   node scripts/sync-version.js 0.3.1
 *   npm run sync-version -- 0.3.1
 */

const fs = require('fs');
const path = require('path');
const { execSync } = require('child_process');

const rootPackageJsonPath = path.join(__dirname, '..', 'package.json');

// Optional target version: updates root package.json (the source of truth) first.
const targetVersion = process.argv[2];
if (targetVersion && !/^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/.test(targetVersion)) {
  console.error(`✗  Invalid version: ${targetVersion}`);
  process.exit(1);
}

const rootPackageJson = JSON.parse(fs.readFileSync(rootPackageJsonPath, 'utf-8'));

if (targetVersion && rootPackageJson.version !== targetVersion) {
  console.log(`📦 Updating root package.json: ${rootPackageJson.version} → ${targetVersion}`);
  rootPackageJson.version = targetVersion;
  fs.writeFileSync(
    rootPackageJsonPath,
    JSON.stringify(rootPackageJson, null, 2) + '\n',
    'utf-8'
  );
}

const version = rootPackageJson.version;

console.log(`📦 Syncing version: ${version}\n`);

// List of package.json files to sync
const packageJsonPaths = [
  "frontend/apps/web/package.json",
  "frontend/apps/admin/package.json",
  "frontend/packages/api-client/package.json",
  "frontend/packages/i18n/package.json",
  "frontend/packages/logger/package.json",
  "frontend/packages/types/package.json",
  "frontend/packages/ui/package.json",
  "frontend/package.json",
  "frontend/apps/web/src-tauri/tauri.conf.json",
];

// TOML files to sync (backend + desktop crate)
const tomlPaths = [
  'backend/pyproject.toml',
  'frontend/apps/web/src-tauri/Cargo.toml',
];

let hasErrors = false;

// Sync package.json files
for (const relativePath of packageJsonPaths) {
  const fullPath = path.join(__dirname, '..', relativePath);

  if (!fs.existsSync(fullPath)) {
    console.log(`⚠️  Skipping (not found): ${relativePath}`);
    continue;
  }

  try {
    const packageJson = JSON.parse(fs.readFileSync(fullPath, 'utf-8'));
    const oldVersion = packageJson.version;

    if (oldVersion === version) {
      console.log(`✓  Already up to date: ${relativePath}`);
    } else {
      packageJson.version = version;
      fs.writeFileSync(fullPath, JSON.stringify(packageJson, null, 2) + '\n', 'utf-8');
      console.log(`✓  Updated: ${relativePath} (${oldVersion} → ${version})`);
    }
  } catch (error) {
    console.error(`✗  Error updating ${relativePath}: ${error.message}`);
    hasErrors = true;
  }
}

// Root npm lockfile mirrors the root package version
if (!hasErrors) {
  const npmLockPath = path.join(__dirname, '..', 'package-lock.json');
  if (fs.existsSync(npmLockPath)) {
    const lock = JSON.parse(fs.readFileSync(npmLockPath, 'utf-8'));
    const rootEntry = lock.packages && lock.packages[''];
    if (lock.version !== version || (rootEntry && rootEntry.version !== version)) {
      const oldVersion = lock.version;
      lock.version = version;
      if (rootEntry) rootEntry.version = version;
      fs.writeFileSync(npmLockPath, JSON.stringify(lock, null, 2) + '\n', 'utf-8');
      console.log(`✓  Updated: package-lock.json (${oldVersion} → ${version})`);
    } else {
      console.log('✓  Already up to date: package-lock.json');
    }
  }
}

// Sync TOML files (pyproject.toml / Cargo.toml)
for (const relativePath of tomlPaths) {
  const fullPath = path.join(__dirname, '..', relativePath);

  if (!fs.existsSync(fullPath)) {
    console.log(`⚠️  Skipping (not found): ${relativePath}`);
    continue;
  }

  try {
    let content = fs.readFileSync(fullPath, 'utf-8');

    // Match the first package version line (e.g., version = "0.1.0")
    const versionRegex = /^version\s*=\s*"([^"]+)"/m;
    const match = content.match(versionRegex);

    if (match) {
      const oldVersion = match[1];

      if (oldVersion === version) {
        console.log(`✓  Already up to date: ${relativePath}`);
      } else {
        content = content.replace(versionRegex, `version = "${version}"`);
        fs.writeFileSync(fullPath, content, 'utf-8');
        console.log(`✓  Updated: ${relativePath} (${oldVersion} → ${version})`);
      }
    } else {
      console.log(`⚠️  No version found in: ${relativePath}`);
    }
  } catch (error) {
    console.error(`✗  Error updating ${relativePath}: ${error.message}`);
    hasErrors = true;
  }
}

// Update Cargo.lock so the desktop crate's own version matches Cargo.toml
if (!hasErrors) {
  const cargoLockPath = path.join(
    __dirname,
    '..',
    'frontend/apps/web/src-tauri/Cargo.lock'
  );
  if (fs.existsSync(cargoLockPath)) {
    const content = fs.readFileSync(cargoLockPath, 'utf-8');
    const updated = content.replace(
      /(name = "glean-desktop"\nversion = ")[^"]+(")/,
      `$1${version}$2`
    );
    if (updated !== content) {
      fs.writeFileSync(cargoLockPath, updated, 'utf-8');
      console.log('✓  Updated: frontend/apps/web/src-tauri/Cargo.lock');
    }
  }
}

// Update uv.lock to reflect the new backend version
if (!hasErrors) {
  const backendDir = path.join(__dirname, '..', 'backend');
  console.log('\n🔒 Updating uv.lock...');
  try {
    execSync('uv lock', { cwd: backendDir, stdio: 'inherit' });
    console.log('✓  uv.lock updated');
  } catch (error) {
    console.error('✗  Failed to update uv.lock:', error.message);
    hasErrors = true;
  }
}

console.log('\n' + (hasErrors ? '❌ Sync completed with errors' : '✅ Version sync complete!'));
console.log(`\nNext steps:`);
console.log(`  1. Review the changes: git diff`);
console.log(`  2. Commit: git commit -am "chore: bump version to ${version}"`);
console.log(`  3. Tag: git tag v${version}`);
console.log(`  4. Push: git push && git push --tags`);

process.exit(hasErrors ? 1 : 0);
