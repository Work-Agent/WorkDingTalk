/**
 * 合并包构建：钉钉审批（真实）+ 日清工作台。
 *
 * 合并后仍然是同一个插件 `dingtalk-oa`：
 * - dist/engine.js              两套引擎合并后的主进程入口
 * - dist/index.html             页面路由：按资源地址里的 ref 选择审批页或日清页
 * - dist/approval/…             审批页面（来自 page/live.html）
 * - dist/ledger/…               日清页面（来自 src/ledger/page）
 * - dist/dws/…                  一份 DWS 运行时，两个引擎共用
 *
 * 发布流水线通过 `npm run package:live` 调用本构建（通用四平台运行时）；
 * 本机联调执行 `npm run build:merged`，默认从 runtime/<platform>/ 复制当前平台运行时。
 */
import { chmod, copyFile, mkdir, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { pathToFileURL, fileURLToPath } from 'node:url';
import { buildPlugin } from '@work-studio/sdk/build';
import { build } from 'esbuild';
import { stageDws } from './stage-dws.mjs';

const root = fileURLToPath(new URL('../', import.meta.url));

const shim = '<script src="../shim.js"></script>';

function withShim(html) {
  return html.replace('<script type="module" src="./page.js"></script>', `${shim}\n<script type="module" src="./page.js"></script>`);
}

export async function buildMerged(destination, { universal = false } = {}) {
  const dist = join(destination, 'dist');
  const { name, version, type, description, exports } = JSON.parse(
    await readFile(join(root, 'package.json'), 'utf8'),
  );
  const workstudio = {
    id: 'dingtalk-oa',
    label: '钉钉审批',
    icon: 'clipboard-list',
    claims: [{ prefixes: ['dingtalk-oa://'] }],
    pages: { content: 'dist/index.html', settings: 'dist/index.html' },
    skills: ['skills/dingtalk-oa', 'skills/ledger-today'],
  };

  await rm(destination, { recursive: true, force: true });
  await mkdir(join(dist, 'approval'), { recursive: true });
  await mkdir(join(dist, 'ledger'), { recursive: true });

  const approvalHtml = withShim((await readFile(join(root, 'page', 'live.html'), 'utf8')).replaceAll('只读', '真实'));
  const ledgerHtml = withShim(await readFile(join(root, 'src', 'ledger', 'page', 'index.html'), 'utf8'));

  await Promise.all([
    build({
      absWorkingDir: root,
      entryPoints: ['src/merge-engine.ts'],
      outfile: join(dist, 'engine.js'),
      bundle: true,
      format: 'esm',
      platform: 'node',
      target: 'node20',
      banner: { js: "import { createRequire as pluginCreateRequire } from 'node:module'; const require = pluginCreateRequire(import.meta.url);" },
    }),
    build({
      absWorkingDir: root,
      entryPoints: ['src/live-approval-page.ts'],
      outdir: join(dist, 'approval'),
      entryNames: 'page',
      chunkNames: 'preview/[name]-[hash]',
      splitting: true,
      bundle: true,
      format: 'esm',
      platform: 'browser',
      target: 'chrome125',
    }),
    build({
      absWorkingDir: root,
      entryPoints: ['src/ledger/page/main.ts'],
      outdir: join(dist, 'ledger'),
      entryNames: 'page',
      bundle: true,
      format: 'esm',
      platform: 'browser',
      target: 'chrome125',
    }),
    build({
      absWorkingDir: root,
      entryPoints: ['src/router.ts'],
      outfile: join(dist, 'router.js'),
      bundle: true,
      format: 'esm',
      platform: 'browser',
      target: 'chrome125',
    }),
    build({
      absWorkingDir: root,
      entryPoints: ['src/shim.ts'],
      outfile: join(dist, 'shim.js'),
      bundle: true,
      format: 'iife',
      platform: 'browser',
      target: 'chrome125',
    }),
    build({
      absWorkingDir: root,
      entryPoints: { 'approval/page': 'page/page.css', 'ledger/page': 'src/ledger/page/page.css' },
      bundle: true, outdir: dist, target: 'chrome125',
    }),
    copyFile(join(root, 'node_modules', 'pdfjs-dist', 'build', 'pdf.worker.min.mjs'), join(dist, 'pdf.worker.min.mjs')),
    writeFile(join(dist, 'approval', 'index.html'), approvalHtml),
    writeFile(join(dist, 'ledger', 'index.html'), ledgerHtml),
    writeFile(join(dist, 'index.html'), await readFile(join(root, 'src', 'router.html'), 'utf8')),
    writeFile(
      join(destination, 'package.json'),
      JSON.stringify({ name, version, type, description: '钉钉审批与日清工作台（合并插件）', exports, workstudio }, null, 2) + '\n',
    ),
  ]);

  const notices = join(dist, 'licenses');
  await mkdir(notices, { recursive: true });
  for (const module of ['pdfjs-dist', 'mammoth', 'read-excel-file', 'unpdf']) {
    await copyFile(join(root, 'node_modules', module, 'LICENSE'), join(notices, module + '.txt'));
  }

  if (universal) {
    await stageDws(dist, true);
  } else {
    // 一份 DWS 运行时，两个引擎共用：审批 reader 与日清 client 都读 dataDir/dws/config。
    const platform = process.platform + '-' + process.arch;
    const dws = join(dist, 'dws', platform);
    await mkdir(join(dws, 'licenses'), { recursive: true });
    await copyFile(join(root, 'runtime', platform, 'dws'), join(dws, 'dws'));
    await chmod(join(dws, 'dws'), 0o700);
    for (const file of await readdir(join(root, 'runtime', platform, 'licenses'))) {
      await copyFile(join(root, 'runtime', platform, 'licenses', file), join(dws, 'licenses', file));
    }
  }

  for (const skill of workstudio.skills) {
    await mkdir(join(destination, skill), { recursive: true });
    await copyFile(join(root, skill, 'SKILL.md'), join(destination, skill, 'SKILL.md'));
  }

  await buildPlugin(destination);
  return destination;
}

const invoked = process.argv[1] ? pathToFileURL(resolve(process.argv[1])).href : '';
if (invoked === import.meta.url) {
  const universal = process.env.DINGTALK_OA_UNIVERSAL === '1' || process.argv.includes('--universal');
  const destination = await buildMerged(join(root, 'build', 'dingtalk-oa-merged'), { universal });
  console.log('WorkStudio 本地安装目录', destination);
}
