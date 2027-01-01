import { spawnSync } from 'node:child_process';
import { prepare, readSettings, readFileSettings } from './src/config.mjs';
import { dailyReady } from './src/daily-runner.mjs';
import { registry } from './src/groups.mjs';
import { sessions } from './src/routing.mjs';

process.umask(0o077);
const mode = process.argv[2] || 'start';
async function main() {
  if (!['start','doctor','panel','identify'].includes(mode)) throw Error('Use start, doctor, identify or panel');
  if (!globalThis.WebSocket || Number(process.versions.node.split('.')[0]) < 22)
    throw Error('Use Node.js 22.13+');
  if (mode === 'identify') {
    const { QQ_APP_ID, QQ_APP_SECRET } = readFileSettings();
    if (!QQ_APP_ID || !QQ_APP_SECRET) throw Error('Missing QQ_APP_ID or QQ_APP_SECRET');
    const { identify } = await import('./src/identify.mjs');
    try { await identify({ QQ_APP_ID, QQ_APP_SECRET }); }
    catch { throw Error('Use an interactive terminal. Check QQ setup, IP allowlist and timeout.'); }
    return;
  }
  const config = readSettings();
  if (mode === 'panel') {
    const { client, ensurePanel } = await import('./src/panels.mjs');
    const { accessToken } = await import('./src/qq-api.mjs');
    try {
      await ensurePanel(client(() => accessToken(config.qq)), 'c2c', [config.owner], true);
      console.log('Owner panel verified.');
    } catch { throw Error('Panel not confirmed. Check QQ permissions and existing panels.'); }
  } else {
    prepare(config);
    const check = (bin,args) => spawnSync(bin,args,{stdio:'ignore',timeout:8000}).status === 0;
    if (!check(config.cli,['send-user-msg','--help']))
      throw Error('Cannot run musegadget send-user-msg --help. Check MUSE_CLI_BIN and permissions.');
    if (mode === 'doctor') {
      registry(config.stateDir);
      sessions(config.stateDir);
      console.log('Local checks passed. Pairing, QQ connectivity and API grants still require a live test.');
      console.log('Allowed groups:',config.groups.size);
      console.log('Group image decoder:',check('/usr/bin/python3',['-I','-c','from PIL import Image, ImageOps'])?'ready':'optional dependency missing');
      console.log('Streaming runner:',config.python && dailyReady(spawnSync,config.python)?'ready':'off or unavailable');
      console.log('PC Bridge:',config.pc?'enabled (external CLI required)':'disabled');
    } else {
      const { start } = await import('./src/ws-gateway.mjs');
      await start(config);
    }
  }
}
try { await main(); } catch (error) {
  // Startup errors from JSON parsers and subprocesses may include input data.
  const known = /^(Missing |Set exactly |Invalid group allowlist|ENABLE_PC_BRIDGE |Use |Cannot run musegadget|Cannot load gateway|Panel not confirmed)/;
  console.error(known.test(error.message) ? error.message : 'Gateway startup failed. Check local configuration, state and directory permissions.');
  process.exitCode = 1;
}
