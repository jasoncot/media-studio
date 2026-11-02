import { open, readFile, readdir, unlink, writeFile } from 'node:fs/promises';
import { connect } from 'node:net';
import { openAnalysisRuntime } from './analysisWorkerRuntime';

async function denied(path: string): Promise<boolean> { try { await writeFile(path, 'probe'); return false; } catch { return true; } }
async function main(): Promise<void> {
  const runtime = await openAnalysisRuntime({ runtime: 'node', nodeVersion: process.versions.node });
  let init: Record<string, unknown> = {};
  for await (const message of runtime.commands) {
    if (message.type === 'init') { init = message.payload as Record<string, unknown>; continue; }
    if (message.type !== 'execute') throw new Error('invalid_probe_operation');
    const payload = message.payload as Record<string, unknown>;
    if (payload.operation !== 'inspect') throw new Error('invalid_probe_operation');
    const mounts = (await readFile('/proc/self/mountinfo', 'utf8')).split('\n').filter(Boolean).map(line => line.split(' '));
    const readOnly = (path: string): boolean => [...mounts].sort((a, b) => b[4].length - a[4].length).find(row => path === row[4] || path.startsWith(row[4].replace(/\/$/, '') + '/'))?.[5].split(',').includes('ro') ?? false;
    const tmp = mounts.find(row => row[4] === '/tmp'), size = /\bsize=(\d+)([kmg]?)(?:,|$)/.exec(tmp?.join(' ') ?? '');
    const tmpBounded = !!(tmp && tmp[tmp.indexOf('-') + 1] === 'tmpfs' && size && Number(size[1]) * 1024 ** ({ '': 0, k: 1, m: 2, g: 3 }[size[2]] ?? 10) === 67_108_864);
    const special = ['/dev/null', '/dev/zero', '/dev/full', '/dev/random', '/dev/urandom', '/dev/tty'];
    const writable = mounts.filter(row => row[5].split(',').includes('rw') && !special.includes(row[4]) && !(row[4] === '/dev/pts' && row[row.indexOf('-') + 1] === 'devpts')).map(row => row[4]);
    let privateFilesDenied = true;
    try { await readFile(typeof payload.forbiddenPath === 'string' ? payload.forbiddenPath : '/studio-private-database'); privateFilesDenied = false; } catch { /* Expected denial. */ }
    const networkDenied = await new Promise<boolean>(resolve => {
      const socket = connect({ host: '127.0.0.1', port: typeof payload.hostPort === 'number' ? payload.hostPort : 1 });
      socket.once('connect', () => { socket.destroy(); resolve(false); }); socket.once('error', () => resolve(true)); socket.setTimeout(200, () => { socket.destroy(); resolve(true); });
    });
    let tmpLimit = false;
    if (payload.hostPort) {
      const file = await open('/tmp/space', 'wx');
      try { const bytes = Buffer.alloc(1_048_576, 1); for (let n = 0; n < 65; n++) await file.write(bytes); }
      catch (error) { tmpLimit = error instanceof Error && 'code' in error && error.code === 'ENOSPC'; }
      finally { await file.close(); await unlink('/tmp/space'); }
    }
    const inputReadOnly = init.inputPath === '/input' && readOnly('/input') && await denied('/input');
    await runtime.send('result', { rootReadOnly: readOnly('/') && await denied('/probe'), runtimeReadOnly: readOnly('/runtime/node') && readOnly('/app/worker.mjs'), inputReadOnly, modelsReadOnly: init.modelInput === true && inputReadOnly, privateFilesDenied, environmentClean: !Object.keys(process.env).some(key => /SECRET|TOKEN|DBUS|^HOME$/.test(key)), tmpBounded, tmpLimit, onlyPrivateTmpWritable: writable.length === 1 && writable[0] === '/tmp', writableMounts: writable, gpuDenied: !(await readdir('/dev')).some(name => name === 'dri' || name.startsWith('nvidia')), networkDenied });
    break;
  }
  process.stdin.destroy();
}
void main().catch(() => { process.exitCode = 1; process.stdin.destroy(); });
