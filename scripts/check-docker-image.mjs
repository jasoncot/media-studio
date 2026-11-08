import { spawnSync } from 'node:child_process';

const image = process.env.STUDIO_MEDIA_IMAGE ?? 'studio-media:local';
const args = process.argv.slice(2);
if (args.includes('--help')) {
  process.stdout.write('Usage: node scripts/check-docker-image.mjs [--build]\nChecks the pinned linux/amd64 image, Node/Python versions, runtime inventory and required files.\n');
  process.exit(0);
}
function run(command, argv) {
  const result = spawnSync(command, argv, { encoding: 'utf8', maxBuffer: 8_388_608 });
  if (result.error) throw result.error;
  if (result.status !== 0) {
    const output = result.stderr || result.stdout || command + ' failed';
    const diagnostic = output.split('\n').filter(line => /unresolved_native_library|Error:/.test(line)).slice(-8).join('\n');
    const aptErrors = output.split('\n').filter(line => /SSL connection failed|certificate verify failed|Failed to fetch|E: Unable to locate|E: Package '.+' has no installation candidate|^(#\d+ )?(Get:|Err:|Ign:|Hit:|W:)/.test(line)).slice(-30).join('\n');
    throw new Error(diagnostic || aptErrors || output.trim().slice(-6000));
  }
  return result.stdout.trim();
}
try {
  if (args.includes('--build')) run('docker', ['build', '--platform', 'linux/amd64', '--tag', image, '--file', 'Dockerfile', '.']);
  const info = JSON.parse(run('docker', ['image', 'inspect', image]))[0];
  if (info.Os !== 'linux' || info.Architecture !== 'amd64') throw new Error('image_architecture_invalid');
  const node = run('docker', ['run', '--rm', '--network', 'none', '--entrypoint', '/opt/node/bin/node', image, '--version']);
  if (node !== 'v24.18.0') throw new Error('node_version_invalid');
  const contentAudit = run('docker', ['run', '--rm', '--network', 'none', '--entrypoint', '/opt/node/bin/node', image, '-e', `
const fs = require('node:fs');
const path = require('node:path');
const forbiddenPaths = [
  '/app/.env', '/app/.analysis-runtime', '/app/.analysis-build', '/app/.analysis-wheelhouse',
  '/app/coverage', '/app/test-results', '/app/playwright-report',
  '/opt/studio-analysis-runtime/.build', '/opt/studio-analysis-runtime/.cache',
  '/opt/studio-analysis-runtime/.tmp', '/opt/studio-analysis-runtime/wheelhouse',
  '/opt/studio-analysis-runtime/native-packages',
];
const secretFile = /^\.env(?:\.|$)/i;
const privateDataFile = /\.(?:sqlite(?:-[^/]*)?|db|zip)$/i;
const sourceMedia = /\.(?:jpe?g|png|webp|heic|mp4|mov)$/i;
const findings = forbiddenPaths.filter(file => fs.existsSync(file));
function walk(directory) {
  if (!fs.existsSync(directory)) return;
  for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
    const file = path.join(directory, entry.name);
    const forbiddenFile = !entry.isDirectory() && (
      secretFile.test(entry.name)
      || privateDataFile.test(entry.name)
      || sourceMedia.test(entry.name)
    );
    if (forbiddenFile) findings.push(file);
    if (entry.isDirectory()) walk(file);
  }
}
walk('/var/lib/studio-media');
walk('/app/dist/resources');
process.stdout.write(JSON.stringify(findings));
`]);
  const forbiddenContent = JSON.parse(contentAudit);
  if (!Array.isArray(forbiddenContent) || forbiddenContent.length !== 0) throw new Error('private_or_test_data_found_in_image:' + JSON.stringify(forbiddenContent).slice(0, 1000));
  const report = run('docker', ['run', '--rm', '--network', 'none', '--entrypoint', '/bin/sh', image, '-ec', [
    'test -s /app/dist/main.mjs', 'test -s /app/dist/analysis-runtime.mjs', 'test -s /app/dist/workers/runtime.json',
    'test -d /app/dist/ui', 'test -s /opt/studio-analysis-runtime/runtime.json',
    'test ! -e /app/.env', 'test ! -e /var/lib/studio-media/db/studio.sqlite',
    'python=/opt/studio-analysis-runtime/python/bin/python3.12', 'test -x "$python"',
    '"$python" --version', 'sha256sum /opt/studio-analysis-runtime/runtime.json',
  ].join(' && ')]);
  const lines = report.split('\n');
  if (!lines.some(line => line.includes('Python 3.12.16'))) throw new Error('python_version_invalid');
  const inventorySha256 = /^[a-f0-9]{64}/.exec(lines.at(-1) ?? '')?.[0];
  if (!inventorySha256) throw new Error('runtime_inventory_missing');
  const imageId = info.Id;
  process.stdout.write(JSON.stringify({ result: 'pass', image: imageId, platform: `${info.Os}/${info.Architecture}`, node, python: '3.12.16', inventorySha256 }) + '\n');
} catch (error) {
  process.stderr.write(`docker_image_check_failed: ${error instanceof Error ? error.message : 'unknown_error'}\n`);
  process.exitCode = 1;
}
