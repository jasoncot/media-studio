import { parseStudioConfig } from './config';
import { startStudioService } from './service';

async function main(): Promise<void> {
  const service = await startStudioService(parseStudioConfig(process.env));
  let stopping = false;
  const stop = (): void => {
    if (stopping) return;
    stopping = true;
    void service.close().catch(() => { process.exitCode = 1; });
  };
  process.once('SIGINT', stop);
  process.once('SIGTERM', stop);
  process.stdout.write(JSON.stringify({ event: 'studio_media_ready', address: service.address.href }) + '\n');
}

void main().catch(() => {
  process.stderr.write('studio_media_start_failed\n');
  process.exitCode = 1;
});
