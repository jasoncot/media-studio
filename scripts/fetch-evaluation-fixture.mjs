import { createHash } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
const directory = fileURLToPath(new URL('../resources/evaluation/', import.meta.url));
const path = directory + 'astronaut.png';
const url = 'https://raw.githubusercontent.com/scikit-image/scikit-image/v0.25.2/skimage/data/astronaut.png';
const bytes = 791555, sha256 = '88431cd9653ccd539741b555fb0a46b61558b301d4110412b5bc28b5e3ea6cb5';
function verify(data) { if (data.length !== bytes || createHash('sha256').update(data).digest('hex') !== sha256) throw new Error('evaluation_fixture_integrity_failed'); }
try { verify(await readFile(path)); console.log('Verified existing technical fixture.'); }
catch (error) {
  if (error.code !== 'ENOENT') throw error;
  const response = await fetch(url, { signal: AbortSignal.timeout(30000) });
  if (!response.ok) throw new Error('evaluation_fixture_download_failed');
  const chunks = []; let count = 0;
  for await (const chunk of response.body) { count += chunk.length; if (count > bytes) throw new Error('evaluation_fixture_download_limit'); chunks.push(chunk); }
  const data = Buffer.concat(chunks); verify(data);
  await mkdir(directory, { recursive: true }); await writeFile(path, data, { flag: 'wx', mode: 0o600 });
  console.log('Downloaded and SHA-verified the technical fixture.');
}
