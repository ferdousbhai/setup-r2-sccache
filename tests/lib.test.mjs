import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import {
  buildArchRustWrapper,
  buildExportedEnv,
  formatSummary,
  isArchRustSharedLib,
  isolateArchRustSysroot,
  parseStats,
  resolveTarget,
  resolveTriState,
  verifySha256,
  writeKeyValueFile,
} from '../src/lib.mjs';

test('resolveTarget maps supported platforms and rejects unsupported ones', () => {
  assert.equal(resolveTarget('linux', 'x64'), 'x86_64-unknown-linux-musl');
  assert.equal(resolveTarget('linux', 'arm64'), 'aarch64-unknown-linux-musl');
  assert.equal(resolveTarget('darwin', 'x64'), 'x86_64-apple-darwin');
  assert.equal(resolveTarget('darwin', 'arm64'), 'aarch64-apple-darwin');
  assert.throws(() => resolveTarget('win32', 'x64'), /Unsupported platform/);
});

test('resolveTriState handles auto, true, and false', () => {
  assert.equal(resolveTriState('auto', true), true);
  assert.equal(resolveTriState('auto', false), false);
  assert.equal(resolveTriState('', true), true);
  assert.equal(resolveTriState('false', true), false);
  assert.equal(resolveTriState('true', false), true);
});

test('verifySha256 accepts matching digest and rejects tampered files', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'r2-sccache-sha-'));
  try {
    const file = path.join(dir, 'sample.bin');
    fs.writeFileSync(file, 'hello sccache\n');
    const expected = createHash('sha256').update('hello sccache\n').digest('hex');
    assert.equal(verifySha256(file, `${expected}  sample.bin\n`), expected);
    assert.throws(() => verifySha256(file, '0'.repeat(64)), /SHA-256 mismatch/);
    assert.throws(() => verifySha256(file, 'not-a-hash'), /Invalid SHA-256/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('buildExportedEnv never exports AWS credentials and sets resilience flags', () => {
  const env = buildExportedEnv({
    bucket: 'ci-sccache',
    endpoint: 'https://example.r2.cloudflarestorage.com',
    region: 'auto',
    keyPrefix: 'v1/',
    sccachePath: '/opt/sccache',
    cmakeLauncher: true,
    rustcPath: '/tmp/rust-sysroot/bin/rustc',
  });
  assert.equal(env.SCCACHE_BUCKET, 'ci-sccache');
  assert.equal(env.SCCACHE_SKIP_CACHE_CHECK, '1');
  assert.equal(env.SCCACHE_IGNORE_SERVER_IO_ERROR, '1');
  assert.equal(env.SCCACHE_IDLE_TIMEOUT, '0');
  assert.equal(env.CARGO_INCREMENTAL, '0');
  assert.equal(env.RUSTC_WRAPPER, '/opt/sccache');
  assert.equal(env.CMAKE_C_COMPILER_LAUNCHER, '/opt/sccache');
  assert.equal(env.CMAKE_CXX_COMPILER_LAUNCHER, '/opt/sccache');
  assert.equal(env.RUSTC, '/tmp/rust-sysroot/bin/rustc');
  assert.equal('AWS_ACCESS_KEY_ID' in env, false);
  assert.equal('AWS_SECRET_ACCESS_KEY' in env, false);
});

test('isArchRustSharedLib matches only rustc/std/LLVM .so files', () => {
  assert.equal(isArchRustSharedLib('librustc_driver-abc123.so'), true);
  assert.equal(isArchRustSharedLib('libstd-def456.so'), true);
  assert.equal(isArchRustSharedLib('libLLVM-23.so'), true);
  assert.equal(isArchRustSharedLib('libLLVM.so'), true);
  assert.equal(isArchRustSharedLib('librsvg-2.so'), false);
  assert.equal(isArchRustSharedLib('libgtk-4.so'), false);
  assert.equal(isArchRustSharedLib('libLLVM.so.23.1'), false);
});

test('isolateArchRustSysroot links only rust/LLVM libs and wrapper preserves explicit --sysroot', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'r2-sccache-arch-'));
  try {
    const fakeUsr = path.join(dir, 'usr');
    const fakeLib = path.join(fakeUsr, 'lib');
    const fakeBin = path.join(fakeUsr, 'bin');
    const sysrootDir = path.join(dir, 'rust-sysroot');
    fs.mkdirSync(path.join(fakeLib, 'rustlib'), { recursive: true });
    fs.mkdirSync(fakeBin, { recursive: true });
    fs.writeFileSync(path.join(fakeLib, 'librustc_driver-123.so'), 'driver');
    fs.writeFileSync(path.join(fakeLib, 'libLLVM-23.so'), 'llvm');
    fs.writeFileSync(path.join(fakeLib, 'librsvg-2.so'), 'unrelated');

    const fakeRustc = path.join(fakeBin, 'rustc');
    fs.writeFileSync(
      fakeRustc,
      `#!/bin/sh\nif [ "$1" = "--print=sysroot" ]; then echo "${fakeUsr}"; else echo "ARGS:$*"; fi\n`,
      { mode: 0o755 },
    );

    const wrapper = isolateArchRustSysroot({
      rustcBin: fakeRustc,
      expectedSysroot: fakeUsr,
      sysrootDir,
      usrLibDir: fakeLib,
      rustcTarget: fakeRustc,
    });
    assert.equal(wrapper, path.join(sysrootDir, 'bin', 'rustc'));

    const entries = fs.readdirSync(path.join(sysrootDir, 'lib')).sort();
    assert.deepEqual(entries, ['libLLVM-23.so', 'librustc_driver-123.so', 'rustlib']);

    const defaultCall = execFileSync(wrapper, ['--crate-name', 'foo'], { encoding: 'utf8' }).trim();
    assert.equal(defaultCall, `ARGS:--sysroot ${sysrootDir} --crate-name foo`);

    const explicitCall = execFileSync(wrapper, ['--sysroot', '/custom', '--crate-name', 'foo'], {
      encoding: 'utf8',
    }).trim();
    assert.equal(explicitCall, 'ARGS:--sysroot /custom --crate-name foo');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('buildArchRustWrapper matches scripts/isolate-arch-rust-sysroot.sh byte-for-byte', () => {
  const script = fs.readFileSync(
    path.resolve(import.meta.dirname, '../scripts/isolate-arch-rust-sysroot.sh'),
    'utf8',
  );
  const match = script.match(/<<'WRAPPER'\n([\s\S]*?)\nWRAPPER/);
  assert.ok(match, 'expected WRAPPER heredoc in isolate-arch-rust-sysroot.sh');
  assert.equal(`${match[1]}\n`, buildArchRustWrapper('/usr/bin/rustc', '/tmp/rust-sysroot'));
});

test('parseStats and formatSummary render per-language hit rates', () => {
  const sample = [
    'Compile requests                    1281',
    'Compile requests executed           1281',
    'Cache hits                          1275',
    'Cache hits (Assembler)               274',
    'Cache hits (C/C++)                   520',
    'Cache hits (Rust)                    481',
    'Cache misses                           2',
    'Cache misses (Rust)                    2',
    'Cache hits rate                    99.84 %',
    'Cache hits rate (Assembler)       100.00 %',
    'Cache hits rate (C/C++)           100.00 %',
    'Cache hits rate (Rust)             99.59 %',
    'Cache errors                           0',
  ].join('\n');
  const parsed = parseStats(sample);
  assert.equal(parsed['Cache hits'], '1275');
  assert.equal(parsed['Cache hits rate (Rust)'], '99.59 %');

  const md = formatSummary(sample, { bucket: 'ci-sccache', prefix: 'v1/' });
  assert.match(md, /### sccache \(ci-sccache\/v1\/\)/);
  assert.match(md, /\| Rust \| 481 hits \/ 2 misses \(99\.59 %\) \|/);
  assert.match(md, /\| C\/C\+\+ \| 520 hits \/ 0 misses \(100\.00 %\) \|/);
});

test('writeKeyValueFile writes single and multiline values safely', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'r2-sccache-kv-'));
  try {
    const file = path.join(dir, 'env');
    writeKeyValueFile(file, { FOO: 'bar', MULTI: 'a\nb' });
    const text = fs.readFileSync(file, 'utf8');
    assert.match(text, /^FOO=bar\n/);
    assert.match(text, /MULTI<<ghadelim_[0-9a-f]+\na\nb\nghadelim_[0-9a-f]+\n/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
