import { copyFile, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildPlugin } from '@work-studio/sdk/build';
import { build } from 'esbuild';
import { stageDws } from './stage-dws.mjs';

const root = fileURLToPath(new URL('../', import.meta.url));
const test = process.argv.includes('--test');
const approval = process.argv.includes('--live');
const live = approval || test || process.argv.includes('--readonly');
if (approval) {
  // 真实包 = 合并插件：审批 + 日清工作台共用一个引擎与一份 DWS 运行时。
  const { buildMerged } = await import('./build-merged.mjs');
  await buildMerged(join(root, 'build', 'dingtalk-oa-live'), { universal: true });
  process.exit(0);
}
const destination = join(root, 'build', approval ? 'dingtalk-oa-live' : test ? 'dingtalk-oa-test' : live ? 'dingtalk-oa-readonly' : 'dingtalk-oa');
const dist = join(destination, 'dist');
const { name, version, type, description, exports, workstudio } = JSON.parse(
  await readFile(join(root, 'package.json'), 'utf8'),
);
if (live) {
  workstudio.label = approval ? '钉钉审批 · 真实' : test ? '钉钉审批 · 联调' : '钉钉审批 · 只读';
  workstudio.pages.settings = 'dist/index.html';
}
if (approval) {
  const skill = 'skills/dingtalk-oa';
  workstudio.skills = [skill];
  await mkdir(join(destination, skill), { recursive: true });
  await copyFile(join(root, skill, 'SKILL.md'), join(destination, skill, 'SKILL.md'));
}

let scope = null;
if (test && process.env.DINGTALK_OA_TEST_SCOPE) {
  const input = JSON.parse(await readFile(process.env.DINGTALK_OA_TEST_SCOPE, 'utf8'));
  const validId = (id) => typeof id === 'string' && /^[a-zA-Z0-9_-]{1,160}$/.test(id);
  if (!input || typeof input !== 'object' || !validId(input.processCode) || !input.processCode.startsWith('PROC-')
    || !validId(input.organizationId) || !validId(input.accountId)
    || !Array.isArray(input.people) || input.people.some((person) => !person || !validId(person.id)
      || typeof person.name !== 'string' || !person.name.trim())
    || !Array.isArray(input.instances) || input.instances.some((instance) => !validId(instance))) {
    throw new Error('测试范围须包含流程编码、组织 ID、登录人 ID、测试人员和指定实例数组。');
  }
  const { processCode, organizationId, accountId, people, instances } = input;
  scope = { processCode, organizationId, accountId, people: people.map(({ id, name }) => ({ id, name: name.trim() })), instances };
}

const liveHtml = live ? await readFile(join(root, 'page', 'live.html'), 'utf8') : '';

await mkdir(dist, { recursive: true });
if (live) await rm(join(dist, 'preview'), { recursive: true, force: true });
await Promise.all([
  build({
    absWorkingDir: root,
    entryPoints: [approval ? 'src/live-approval-engine.ts' : test ? 'src/test-engine.ts' : live ? 'src/live-engine.ts' : 'src/engine.ts'],
    outfile: join(dist, 'engine.js'),
    bundle: true,
    format: 'esm',
    platform: 'node',
    target: 'node20',
    ...(live ? { banner: { js: "import { createRequire as pluginCreateRequire } from 'node:module'; const require = pluginCreateRequire(import.meta.url);" } } : {}),
    ...(test ? { define: { __DINGTALK_TEST_SCOPE__: JSON.stringify(scope) } } : {}),
  }),
  build({
    absWorkingDir: root,
    entryPoints: [approval ? 'src/live-approval-page.ts' : test ? 'src/test-page.ts' : live ? 'src/readonly-page.ts' : 'src/page.ts'],
    ...(live ? { outdir: dist, entryNames: 'page', chunkNames: 'preview/[name]-[hash]', splitting: true } : { outfile: join(dist, 'page.js') }),
    bundle: true,
    format: 'esm',
    platform: 'browser',
    target: 'chrome125',
  }),
  live ? writeFile(join(dist, 'index.html'), approval ? liveHtml.replaceAll('只读', '真实') : test ? liveHtml.replaceAll('只读', '联调') : liveHtml)
    : copyFile(join(root, 'page', 'index.html'), join(dist, 'index.html')),
  build({ absWorkingDir: root, entryPoints: ['page/page.css'], bundle: true, outdir: dist, target: 'chrome125' }),
  writeFile(
    join(destination, 'package.json'),
    JSON.stringify({ name, version, type, description: approval ? '真实钉钉待办、批量审批和发起申请' : description, exports, workstudio }, null, 2) + '\n',
  ),
]);
if (live) {
  await copyFile(join(root, 'node_modules', 'pdfjs-dist', 'build', 'pdf.worker.min.mjs'), join(dist, 'pdf.worker.min.mjs'));
  const notices = join(dist, 'licenses');
  await mkdir(notices, { recursive: true });
  for (const module of ['pdfjs-dist', 'mammoth', 'read-excel-file', 'unpdf']) {
    await copyFile(join(root, 'node_modules', module, 'LICENSE'), join(notices, module + '.txt'));
  }
  await stageDws(dist, approval);
}
await buildPlugin(destination);
console.log('WorkStudio 本地安装目录', destination);
