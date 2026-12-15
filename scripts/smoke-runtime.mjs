import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import { build } from 'esbuild';
import { unzipSync } from 'fflate';

const root = fileURLToPath(new URL('../', import.meta.url));
const { version } = JSON.parse(await readFile(join(root, 'package.json'), 'utf8'));
const zipPath = resolve(process.argv[2] ?? join(root, 'build', 'dingtalk-oa-' + version + '.zip'));
const targets = ['darwin-arm64', 'darwin-x64', 'linux-x64', 'win32-x64'];
const runtimePlatform = process.platform + '-' + process.arch;
const mib = 1024 * 1024;
const archive = await readFile(zipPath);
assert(archive.length <= 64 * mib, 'ZIP must fit the WorkStudio install limit');

let uncompressed = 0;
const objects = unzipSync(archive, { filter(file) {
  uncompressed += file.originalSize;
  assert(uncompressed <= 256 * mib, 'ZIP must fit the WorkStudio expansion limit');
  return !file.name.endsWith('/');
} });
const pkg = JSON.parse(Buffer.from(objects['package.json']).toString('utf8'));
assert.equal(pkg.workstudio.id, 'dingtalk-oa');
assert.equal(pkg.version, version);
assert.deepEqual(pkg.workstudio.skills, ['skills/dingtalk-oa', 'skills/ledger-today']);
const skill = Buffer.from(objects['skills/dingtalk-oa/SKILL.md'] ?? []).toString('utf8');
assert.match(skill, /^---\r?\nname: dingtalk-oa\r?\n/);
assert.match(skill, /^## 提问建议\s*\n\s*### 1\. 判断规则/m);
const ledgerSkill = Buffer.from(objects['skills/ledger-today/SKILL.md'] ?? []).toString('utf8');
assert.match(ledgerSkill, /^---\r?\nname: ledger-today\r?\n/);
const manifest = JSON.parse(Buffer.from(objects['dist/dws/runtimes.json']).toString('utf8'));
assert.deepEqual(Object.keys(manifest.platforms).sort(), targets);
assert(objects['dist/dws/runtimes.zst']?.length);
assert(objects['commands.json']?.length);
assert(objects['dist/engine.js']?.length);
assert(manifest.platforms[runtimePlatform], 'The runner must use one of the published architectures');

const temporary = await mkdtemp(join(tmpdir(), 'WorkStudio DWS smoke '));
try {
  const extracted = join(temporary, '插件目录');
  for (const [name, data] of Object.entries(objects)) {
    assert(!name.startsWith('/') && !name.includes(':') && !name.includes('\\') && !name.split('/').includes('..'));
    const file = join(extracted, name);
    await mkdir(dirname(file), { recursive: true });
    await writeFile(file, data);
  }
  const self = join(extracted, 'dist', 'runtime-smoke.mjs');
  const { workstudio } = await import(pathToFileURL(join(extracted, 'dist', 'engine.js')).href);
  const agentCommands = new Set([
    'resolveApprovalLink', 'reviewPending', 'readAttachmentText', 'prepareBatchApproval', 'batchApprovalStatus',
    'listApplicationForms', 'applicationForm', 'prepareApplication',
    'readAssessment', 'scoreAssessment', 'prepareAssessment', 'suggestAssessment',
    'tasks.list', 'tasks.add', 'tasks.setStatus', 'tasks.setType', 'tasks.instruction', 'today',
    'dws.status', 'dws.sync', 'note.today', 'note.add', 'note.toggleManual', 'note.write',
    'sync', 'status', 'notify.test', 'notify.preview',
  ].map((action) => 'dingtalk-oa.' + action));
  for (const [name, command] of Object.entries(workstudio.commands)) {
    assert.equal(command.expose?.agent, agentCommands.delete(name), name);
  }
  assert.deepEqual([...agentCommands], [], 'Every supported assistant command must be present');
  await build({ entryPoints: [join(root, 'src', 'dws-runtime.ts')], outfile: self,
    bundle: true, format: 'esm', platform: 'node', target: 'node24' });
  const entry = pathToFileURL(self).href;
  const { prepareDwsRuntime } = await import(entry);
  const dataDir = join(temporary, '本地缓存');
  const [binary, concurrent] = await Promise.all([prepareDwsRuntime(dataDir), prepareDwsRuntime(dataDir)]);
  assert.equal(binary, concurrent, 'Concurrent requests must share one installation');
  const initial = await stat(binary);
  assert.equal(initial.size, manifest.platforms[runtimePlatform].size);

  const fresh = await import(entry + '?fresh-process');
  assert.equal(await fresh.prepareDwsRuntime(dataDir), binary);
  assert.equal((await stat(binary)).mtimeMs, initial.mtimeMs, 'A valid runtime must be reused');

  const env = {
    ...Object.fromEntries(Object.entries(process.env).filter(([name]) => !name.startsWith('DWS_'))),
    DWS_CONFIG_DIR: join(dataDir, 'config'),
    DWS_KEYCHAIN_DIR: join(dataDir, 'keychain'),
    DWS_CACHE_DIR: join(dataDir, 'cache'),
    DWS_DISABLE_KEYCHAIN: '1',
    DWS_NO_SKILLS: '1',
  };
  const { stdout } = await promisify(execFile)(binary, ['oa', 'approval', '--help'], {
    cwd: root, env, windowsHide: true, timeout: 45_000,
  });
  assert.match(stdout, /list-pending/);
  assert.match(stdout, /create-instance/);
} finally {
  await rm(temporary, { recursive: true, force: true, maxRetries: 8, retryDelay: 125 });
}
console.log(runtimePlatform, 'verified DWS', manifest.version, 'from', zipPath);
