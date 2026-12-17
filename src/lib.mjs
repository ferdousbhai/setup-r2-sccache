import { spawnSync } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export const DEFAULT_VERSION = 'v0.21.0';

export const PINNED_CHECKSUMS = {
  'v0.21.0': {
    'x86_64-unknown-linux-musl': '178e37c0b0d48f8f95f72b6ea9e1f2c1327be93822dc98de36d25c851dc65c80',
    'aarch64-unknown-linux-musl': '3665b29aa28a6bf40eb13cbc559a0597822d3cf6c868015de1dacd8372266918',
    'x86_64-apple-darwin': '6147262d206bc0ab3ceff0bae4abdcbc22e9e0ff9993aea1f1d56217b84157de',
    'aarch64-apple-darwin': '64d017986906adbec6cadbae46d3c43ede9ce9a330c5a79fc4f00aaa80abecb1',
  },
};

export function resolveTarget(platform = process.platform, arch = process.arch) {
  if (platform === 'linux' && arch === 'x64') return 'x86_64-unknown-linux-musl';
  if (platform === 'linux' && arch === 'arm64') return 'aarch64-unknown-linux-musl';
  if (platform === 'darwin' && arch === 'x64') return 'x86_64-apple-darwin';
  if (platform === 'darwin' && arch === 'arm64') return 'aarch64-apple-darwin';
  throw new Error(`Unsupported platform/arch for sccache: ${platform}/${arch}`);
}

export function getInput(name, env = process.env) {
  const key = `INPUT_${name.replace(/ /g, '_').toUpperCase()}`;
  return (env[key] ?? '').trim();
}

export function parseBool(value, fallback = false) {
  const v = String(value ?? '').trim().toLowerCase();
  if (v === '' || v === 'auto') return fallback;
  if (v === 'true' || v === '1' || v === 'yes') return true;
  if (v === 'false' || v === '0' || v === 'no') return false;
  throw new Error(`Invalid boolean input: ${value}`);
}

export function resolveTriState(value, autoValue) {
  const v = String(value ?? '').trim().toLowerCase();
  if (v === '' || v === 'auto') return Boolean(autoValue);
  return parseBool(v, Boolean(autoValue));
}

export function sha256File(filePath) {
  const hash = createHash('sha256');
  hash.update(fs.readFileSync(filePath));
  return hash.digest('hex');
}

export function verifySha256(filePath, expectedHex) {
  const expected = expectedHex.trim().split(/\s+/)[0].toLowerCase();
  if (!/^[0-9a-f]{64}$/.test(expected)) {
    throw new Error(`Invalid SHA-256 digest: ${expectedHex}`);
  }
  const actual = sha256File(filePath);
  if (actual !== expected) {
    throw new Error(`SHA-256 mismatch for ${filePath}: expected ${expected}, got ${actual}`);
  }
  return actual;
}

export function formatFileCommandPair(name, value) {
  const s = String(value);
  if (!s.includes('\n') && !s.includes('\r')) {
    return `${name}=${s}\n`;
  }
  const delimiter = `ghadelim_${randomBytes(12).toString('hex')}`;
  return `${name}<<${delimiter}\n${s}\n${delimiter}\n`;
}

export function writeKeyValueFile(filePath, entries) {
  if (!filePath) return;
  let content = '';
  for (const [key, value] of Object.entries(entries)) {
    if (value === undefined || value === null) continue;
    content += formatFileCommandPair(key, value);
  }
  if (content) {
    fs.appendFileSync(filePath, content, 'utf8');
  }
}

export function appendLine(filePath, line) {
  if (!filePath) return;
  fs.appendFileSync(filePath, `${line}\n`, 'utf8');
}

export function buildExportedEnv({
  bucket,
  endpoint,
  region = 'auto',
  keyPrefix = 'v1/',
  sccachePath,
  cmakeLauncher = false,
  rustcPath = '',
}) {
  const env = {
    SCCACHE_BUCKET: bucket,
    SCCACHE_ENDPOINT: endpoint,
    SCCACHE_REGION: region || 'auto',
    SCCACHE_SKIP_CACHE_CHECK: '1',
    SCCACHE_IGNORE_SERVER_IO_ERROR: '1',
    SCCACHE_IDLE_TIMEOUT: '0',
    CARGO_INCREMENTAL: '0',
    RUSTC_WRAPPER: sccachePath,
  };
  if (keyPrefix) {
    env.SCCACHE_S3_KEY_PREFIX = keyPrefix;
  }
  if (cmakeLauncher) {
    env.CMAKE_C_COMPILER_LAUNCHER = sccachePath;
    env.CMAKE_CXX_COMPILER_LAUNCHER = sccachePath;
  }
  if (rustcPath) {
    env.RUSTC = rustcPath;
  }
  return env;
}

export function isArchRustSharedLib(filename) {
  return (
    (filename.startsWith('librustc_driver-') && filename.endsWith('.so')) ||
    (filename.startsWith('libstd-') && filename.endsWith('.so')) ||
    (filename.startsWith('libLLVM') && filename.endsWith('.so'))
  );
}

export function buildArchRustWrapper(rustcTarget = '/usr/bin/rustc', sysrootDir = '/tmp/rust-sysroot') {
  return [
    '#!/bin/sh',
    `for a in "$@"; do case "$a" in --sysroot|--sysroot=*) exec ${rustcTarget} "$@" ;; esac; done`,
    `exec ${rustcTarget} --sysroot ${sysrootDir} "$@"`,
    '',
  ].join('\n');
}

/**
 * Arch Linux installs rustc under /usr, so sccache hashes every *.so file in
 * /usr/lib and invalidates 100% of Rust entries on any unrelated package bump.
 * Build a minimal sysroot containing only rustlib and rustc/LLVM .so files.
 */
export function isolateArchRustSysroot({
  rustcBin = 'rustc',
  expectedSysroot = '/usr',
  sysrootDir = '/tmp/rust-sysroot',
  usrLibDir = '/usr/lib',
  rustcTarget = '/usr/bin/rustc',
} = {}) {
  const probe = spawnSync(rustcBin, ['--print=sysroot'], {
    encoding: 'utf8',
    timeout: 10_000,
  });
  if (probe.error || probe.status !== 0) {
    return null;
  }
  const detected = probe.stdout.trim();
  if (detected !== expectedSysroot) {
    return null;
  }

  fs.rmSync(sysrootDir, { recursive: true, force: true });
  const binDir = path.join(sysrootDir, 'bin');
  const libDir = path.join(sysrootDir, 'lib');
  fs.mkdirSync(binDir, { recursive: true, mode: 0o755 });
  fs.mkdirSync(libDir, { recursive: true, mode: 0o755 });

  const rustlibSrc = path.join(usrLibDir, 'rustlib');
  if (fs.existsSync(rustlibSrc)) {
    fs.symlinkSync(rustlibSrc, path.join(libDir, 'rustlib'));
  }

  for (const name of fs.readdirSync(usrLibDir).sort()) {
    if (!isArchRustSharedLib(name)) continue;
    const target = path.join(usrLibDir, name);
    if (fs.existsSync(target)) {
      fs.symlinkSync(target, path.join(libDir, name));
    }
  }

  const wrapperPath = path.join(binDir, 'rustc');
  fs.writeFileSync(wrapperPath, buildArchRustWrapper(rustcTarget, sysrootDir), { mode: 0o755 });
  fs.chmodSync(wrapperPath, 0o755);
  return wrapperPath;
}

async function fetchBufferWithRetry(url, attempts = 3) {
  let lastError;
  for (let i = 1; i <= attempts; i++) {
    try {
      const response = await fetch(url, { redirect: 'follow' });
      if (!response.ok) {
        throw new Error(`HTTP ${response.status} fetching ${url}`);
      }
      return Buffer.from(await response.arrayBuffer());
    } catch (err) {
      lastError = err;
      if (i < attempts) {
        await new Promise((resolve) => setTimeout(resolve, i * 1000));
      }
    }
  }
  throw lastError;
}

export async function installSccache({
  version = DEFAULT_VERSION,
  platform = process.platform,
  arch = process.arch,
  toolCacheDir = process.env.RUNNER_TOOL_CACHE || '',
  baseUrl = 'https://github.com/mozilla/sccache/releases/download',
} = {}) {
  const target = resolveTarget(platform, arch);
  const installRoot = toolCacheDir
    ? path.join(toolCacheDir, 'sccache', version, arch)
    : path.join(os.tmpdir(), `sccache-${version}-${arch}`);
  const binaryPath = path.join(installRoot, 'sccache');

  if (fs.existsSync(binaryPath)) {
    fs.chmodSync(binaryPath, 0o755);
    return binaryPath;
  }

  const archiveName = `sccache-${version}-${target}.tar.gz`;
  const archiveUrl = `${baseUrl}/${version}/${archiveName}`;
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'setup-r2-sccache-'));
  const archivePath = path.join(tmpDir, archiveName);

  try {
    console.log(`Downloading ${archiveUrl}`);
    const data = await fetchBufferWithRetry(archiveUrl);
    fs.writeFileSync(archivePath, data);

    let expectedSha = PINNED_CHECKSUMS[version]?.[target];
    if (!expectedSha) {
      const shaUrl = `${archiveUrl}.sha256`;
      console.log(`Fetching checksum ${shaUrl}`);
      expectedSha = (await fetchBufferWithRetry(shaUrl)).toString('utf8');
    }
    const verified = verifySha256(archivePath, expectedSha);
    console.log(`Verified SHA-256: ${verified}`);

    fs.mkdirSync(installRoot, { recursive: true, mode: 0o755 });
    const innerBinary = `sccache-${version}-${target}/sccache`;
    const extract = spawnSync(
      'tar',
      ['-xzf', archivePath, '--strip-components=1', '-C', installRoot, innerBinary],
      { encoding: 'utf8', timeout: 60_000 },
    );
    if (extract.error) throw extract.error;
    if (extract.status !== 0) {
      throw new Error(`tar extraction failed (exit ${extract.status}): ${extract.stderr}`);
    }
    fs.chmodSync(binaryPath, 0o755);
    return binaryPath;
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

export function startServer({
  sccachePath,
  exportedEnv,
  accessKeyId,
  secretAccessKey,
  runAs = '',
  baseEnv = process.env,
}) {
  const childEnv = {
    ...baseEnv,
    ...exportedEnv,
  };
  if (accessKeyId) childEnv.AWS_ACCESS_KEY_ID = accessKeyId;
  if (secretAccessKey) childEnv.AWS_SECRET_ACCESS_KEY = secretAccessKey;

  let cmd = sccachePath;
  let args = ['--start-server'];
  if (runAs) {
    const hasRunuser = spawnSync('runuser', ['--version'], { stdio: 'ignore' }).status === 0;
    if (hasRunuser) {
      cmd = 'runuser';
      args = ['-u', runAs, '--', sccachePath, '--start-server'];
    } else {
      cmd = 'su';
      args = [runAs, '-s', '/bin/sh', '-c', '"$1" --start-server', '--', sccachePath];
    }
  }

  // Inherit stdio so the background daemon cannot hold open a pipe and hang spawnSync.
  const res = spawnSync(cmd, args, {
    env: childEnv,
    stdio: 'inherit',
    timeout: 30_000,
  });
  return {
    ok: !res.error && res.status === 0,
    status: res.status,
    error: res.error ? res.error.message : '',
  };
}

export function parseStats(raw) {
  const stats = {};
  for (const line of String(raw ?? '').split('\n')) {
    const match = line.match(/^([A-Za-z0-9/+() -]+?)\s{2,}(.+?)\s*$/);
    if (match) {
      stats[match[1].trim()] = match[2].trim();
    }
  }
  return stats;
}

export function formatSummary(raw, { bucket = '', prefix = '' } = {}) {
  const stats = parseStats(raw);
  const rows = [
    ['Compile requests executed', stats['Compile requests executed'] ?? '0'],
    ['Cache hits', stats['Cache hits'] ?? '0'],
    ['Cache misses', stats['Cache misses'] ?? '0'],
    ['Cache hit rate', stats['Cache hits rate'] ?? '-'],
    ['Cache errors', stats['Cache errors'] ?? '0'],
  ];
  for (const lang of ['Rust', 'C/C++', 'Assembler']) {
    const rate = stats[`Cache hits rate (${lang})`];
    const hits = stats[`Cache hits (${lang})`];
    const misses = stats[`Cache misses (${lang})`];
    if (rate || hits || misses) {
      rows.push([
        lang,
        `${hits ?? '0'} hits / ${misses ?? '0'} misses (${rate ?? '-'})`,
      ]);
    }
  }
  const target = bucket ? `${bucket}${prefix ? `/${prefix.replace(/^\/+/, '')}` : ''}` : 'R2/S3';
  const lines = [
    `### sccache (${target})`,
    '',
    '| Metric | Value |',
    '| --- | --- |',
    ...rows.map(([k, v]) => `| ${k} | ${v} |`),
    '',
  ];
  return lines.join('\n');
}
