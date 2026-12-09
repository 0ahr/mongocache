'use strict';

/**
 * scripts/build-native.js
 *
 * Compiles native/vendor/lz4/lz4.c, native/vendor/zstd/zstd.c, and native/mongocache.cc
 * into build/Release/mongocache.node with object caching for fast incremental rebuilds.
 */

const fs = require('fs');
const path = require('path');
const os = require('os');
const { execFileSync } = require('child_process');

const archArg = process.argv.find((a) => a.startsWith('--target-arch='));
const TARGET_ARCH = archArg ? archArg.split('=')[1] : (process.env.MONGOCACHE_TARGET_ARCH || process.arch);

const root = path.resolve(__dirname, '..');
const outDir = path.join(root, 'build', 'Release');
const objDir = path.join(outDir, 'obj');
const outFile = path.join(outDir, 'mongocache.node');
const prebuildDir = path.join(root, 'prebuilds', `${process.platform}-${TARGET_ARCH}`);
const prebuildFile = path.join(prebuildDir, 'mongocache.node');

const IS_INSTALL = process.argv.includes('--install') || process.env.npm_lifecycle_event === 'install';
const IS_PREBUILD = process.argv.includes('--prebuild');
const FORCE_BUILD = process.argv.includes('--force') || process.env.MONGOCACHE_FORCE_BUILD === '1';

function findNodeIncludeDir() {
  const ver = process.version.replace(/^v/, '');
  const execDir = path.dirname(process.execPath);
  const candidates = [
    path.join(execDir, '..', 'include', 'node'),
    path.join(execDir, 'include', 'node'),
    path.join(os.homedir(), '.cache', 'node-gyp', ver, 'include', 'node'),
    path.join(os.homedir(), 'Library', 'Caches', 'node-gyp', ver, 'include', 'node'),
    path.join(process.config?.variables?.node_prefix || '/usr', 'include', 'node'),
    '/usr/include/node',
    '/usr/local/include/node',
  ];
  for (const dir of candidates) {
    if (fs.existsSync(path.join(dir, 'node_api.h'))) return dir;
  }
  return null;
}

function canUsePrebuild(filePath) {
  if (!fs.existsSync(filePath)) return false;
  try {
    const mainSrc = path.join(root, 'native', 'mongocache.cc');
    if (fs.existsSync(mainSrc) && fs.statSync(mainSrc).mtimeMs > fs.statSync(filePath).mtimeMs) {
      return false;
    }
    const mod = { exports: {} };
    process.dlopen(mod, filePath);
    return typeof mod.exports.createEngine === 'function';
  } catch {
    return false;
  }
}

function findCompiler(candidates) {
  for (const c of candidates) {
    try {
      execFileSync('which', [c], { stdio: 'ignore' });
      return c;
    } catch {}
  }
  return null;
}

function needsRebuild(srcPath, objPath) {
  if (!fs.existsSync(objPath)) return true;
  return fs.statSync(srcPath).mtimeMs > fs.statSync(objPath).mtimeMs;
}

function runNodeGypRebuild() {
  // 1. Prefer npm's own bundled node-gyp script when invoked via npm
  const npmNodeGyp = process.env.npm_config_node_gyp;
  if (npmNodeGyp && fs.existsSync(npmNodeGyp)) {
    execFileSync(process.execPath, [npmNodeGyp, 'rebuild'], { cwd: root, stdio: 'inherit' });
    return;
  }

  // 2. Check alongside npm_execpath (node_modules/npm/node_modules/node-gyp/bin/node-gyp.js)
  if (process.env.npm_execpath) {
    const npmRoot = path.dirname(path.dirname(process.env.npm_execpath));
    const bundled = path.join(npmRoot, 'node_modules', 'node-gyp', 'bin', 'node-gyp.js');
    if (fs.existsSync(bundled)) {
      execFileSync(process.execPath, [bundled, 'rebuild'], { cwd: root, stdio: 'inherit' });
      return;
    }
  }

  // 3. Fallback to global node-gyp (using shell on Windows so .cmd resolves safely)
  if (process.platform === 'win32') {
    execFileSync('node-gyp.cmd', ['rebuild'], { cwd: root, stdio: 'inherit', shell: true });
  } else {
    execFileSync('node-gyp', ['rebuild'], { cwd: root, stdio: 'inherit' });
  }
}

function build() {
  if (IS_INSTALL && !FORCE_BUILD && !IS_PREBUILD && canUsePrebuild(prebuildFile)) {
    console.log(`[mongocache] Using verified prebuild: ${prebuildFile}`);
    return;
  }

  const targetDir = IS_PREBUILD ? prebuildDir : outDir;
  const targetFile = IS_PREBUILD ? prebuildFile : outFile;
  const activeObjDir = IS_PREBUILD ? path.join(outDir, `obj-prebuild-${TARGET_ARCH}`) : objDir;
  fs.mkdirSync(targetDir, { recursive: true });
  fs.mkdirSync(activeObjDir, { recursive: true });

  const inc = findNodeIncludeDir();
  if (inc && process.platform !== 'win32') {
    const cc = findCompiler(process.platform === 'darwin' ? ['clang', 'gcc'] : ['gcc', 'clang']);
    const cxx = findCompiler(process.platform === 'darwin' ? ['clang++', 'g++'] : ['g++', 'clang++']);

    if (cc && cxx) {
      const portable = IS_PREBUILD || process.env.MONGOCACHE_PORTABLE === '1';
      let archFlags = [];
      if (process.platform === 'darwin') {
        const appleArch = TARGET_ARCH === 'x64' ? 'x86_64' : TARGET_ARCH;
        archFlags = ['-arch', appleArch];
      } else if (process.arch === 'x64' && !portable) {
        archFlags = ['-march=native'];
      }

      const cUnits = [
        { src: path.join(root, 'native', 'vendor', 'lz4', 'lz4.c'), obj: path.join(activeObjDir, 'lz4.o'), inc: path.join(root, 'native', 'vendor', 'lz4') },
        { src: path.join(root, 'native', 'vendor', 'zstd', 'zstd.c'), obj: path.join(activeObjDir, 'zstd.o'), inc: path.join(root, 'native', 'vendor', 'zstd') },
      ];

      for (const u of cUnits) {
        if (needsRebuild(u.src, u.obj)) {
          execFileSync(cc, ['-O3', '-fPIC', ...archFlags, `-I${u.inc}`, '-c', u.src, '-o', u.obj], {
            stdio: 'inherit',
          });
        }
      }

      const mainSrc = path.join(root, 'native', 'mongocache.cc');
      const mainObj = path.join(activeObjDir, 'mongocache.o');
      execFileSync(
        cxx,
        [
          '-std=c++20',
          '-O3',
          '-fPIC',
          '-DNAPI_VERSION=8',
          ...archFlags,
          `-I${inc}`,
          `-I${path.join(root, 'native', 'vendor', 'lz4')}`,
          `-I${path.join(root, 'native', 'vendor', 'zstd')}`,
          '-c',
          mainSrc,
          '-o',
          mainObj,
        ],
        { stdio: 'inherit' }
      );

      const linkArgs = process.platform === 'darwin'
        ? ['-bundle', '-undefined', 'dynamic_lookup', '-O3', ...archFlags]
        : ['-shared', '-O3'];
      linkArgs.push(mainObj, ...cUnits.map((u) => u.obj), '-o', targetFile);
      execFileSync(cxx, linkArgs, { stdio: 'inherit' });
      console.log(`[mongocache] Built ${IS_PREBUILD ? 'portable prebuild' : 'native addon'} (${cxx} + lz4 + zstd): ${targetFile}`);
      return;
    }
  }

  runNodeGypRebuild();
  if (IS_PREBUILD && fs.existsSync(outFile)) {
    fs.copyFileSync(outFile, prebuildFile);
    console.log(`[mongocache] Copied portable prebuild: ${prebuildFile}`);
  }
}

build();
