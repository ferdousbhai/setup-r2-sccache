import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import { formatSummary } from './lib.mjs';

function runSccache(sccachePath, args, runAs) {
  let cmd = sccachePath;
  let cmdArgs = args;
  if (runAs) {
    const hasRunuser = spawnSync('runuser', ['--version'], { stdio: 'ignore' }).status === 0;
    if (hasRunuser) {
      cmd = 'runuser';
      cmdArgs = ['-u', runAs, '--', sccachePath, ...args];
    } else {
      cmd = 'su';
      cmdArgs = [runAs, '-s', '/bin/sh', '-c', '"$1" "$2"', '--', sccachePath, ...args];
    }
  }
  return spawnSync(cmd, cmdArgs, { encoding: 'utf8', timeout: 15_000 });
}

function run() {
  const shouldSummarize = process.env.STATE_SHOULD_SUMMARIZE === 'true';
  const sccachePath = process.env.STATE_SCCACHE_PATH || '';
  if (!shouldSummarize || !sccachePath) {
    return;
  }

  const bucket = process.env.STATE_BUCKET || '';
  const prefix = process.env.STATE_KEY_PREFIX || '';
  const runAs = process.env.STATE_RUN_AS || '';

  const statsRes = runSccache(sccachePath, ['--show-stats'], runAs);
  if (statsRes.status === 0 && statsRes.stdout) {
    process.stdout.write(statsRes.stdout);
    const summaryPath = process.env.GITHUB_STEP_SUMMARY;
    if (summaryPath) {
      fs.appendFileSync(summaryPath, formatSummary(statsRes.stdout, { bucket, prefix }), 'utf8');
    }
  } else {
    console.log('sccache stats unavailable (server not running).');
  }

  runSccache(sccachePath, ['--stop-server'], runAs);
}

run();
