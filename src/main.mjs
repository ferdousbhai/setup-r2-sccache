import path from 'node:path';
import {
  DEFAULT_VERSION,
  appendLine,
  buildExportedEnv,
  getInput,
  installSccache,
  isolateArchRustSysroot,
  parseBool,
  resolveTriState,
  startServer,
  writeKeyValueFile,
} from './lib.mjs';

async function run() {
  const bucket = getInput('bucket');
  const endpoint = getInput('endpoint');
  if (!bucket) throw new Error('Input "bucket" is required.');
  if (!endpoint) throw new Error('Input "endpoint" is required.');

  const region = getInput('region') || 'auto';
  const keyPrefix = getInput('key-prefix');
  const accessKeyId = getInput('access-key-id');
  const secretAccessKey = getInput('secret-access-key');
  const runAs = getInput('run-as');
  const cmakeLauncher = parseBool(getInput('cmake-launcher'), false);
  const isolateArch = parseBool(getInput('isolate-arch-sysroot'), true);
  const version = getInput('version') || DEFAULT_VERSION;

  if (secretAccessKey) {
    console.log(`::add-mask::${secretAccessKey}`);
  }

  const hasCreds = Boolean(accessKeyId && secretAccessKey);
  const shouldStartServer = resolveTriState(getInput('start-server'), hasCreds);
  const shouldSummarize = resolveTriState(getInput('summary'), shouldStartServer);

  const sccachePath = await installSccache({ version });
  appendLine(process.env.GITHUB_PATH, path.dirname(sccachePath));

  let rustcPath = '';
  if (isolateArch) {
    const isolated = isolateArchRustSysroot();
    if (isolated) {
      rustcPath = isolated;
      console.log(`Isolated Arch rustc sysroot at /tmp/rust-sysroot -> RUSTC=${rustcPath}`);
    }
  }

  const exportedEnv = buildExportedEnv({
    bucket,
    endpoint,
    region,
    keyPrefix,
    sccachePath,
    cmakeLauncher,
    rustcPath,
  });

  writeKeyValueFile(process.env.GITHUB_ENV, exportedEnv);
  writeKeyValueFile(process.env.GITHUB_OUTPUT, {
    'sccache-path': sccachePath,
    'rustc-path': rustcPath,
  });

  let serverStarted = false;
  if (shouldStartServer) {
    const result = startServer({
      sccachePath,
      exportedEnv,
      accessKeyId,
      secretAccessKey,
      runAs,
    });
    if (result.ok) {
      serverStarted = true;
    } else {
      console.log(
        `::warning::sccache --start-server failed (${result.error || `exit ${result.status}`}); builds will fall back to local compilation`,
      );
    }
  }

  writeKeyValueFile(process.env.GITHUB_STATE, {
    SCCACHE_PATH: sccachePath,
    SHOULD_SUMMARIZE: shouldSummarize && serverStarted ? 'true' : 'false',
    BUCKET: bucket,
    KEY_PREFIX: keyPrefix,
    RUN_AS: runAs,
  });
}

run().catch((err) => {
  console.error(`::error::${err.message}`);
  process.exit(1);
});
