import { execFileSync } from 'node:child_process';
import { readFileSync, rmSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../', import.meta.url));
const test = process.argv.includes('--test');
const approval = process.argv.includes('--live');
const readOnly = process.argv.includes('--readonly');
const built = join(root, 'build', approval ? 'dingtalk-oa-live' : test ? 'dingtalk-oa-test' : readOnly ? 'dingtalk-oa-readonly' : 'dingtalk-oa');
const { version, workstudio } = JSON.parse(readFileSync(join(built, 'package.json'), 'utf8'));
const suffix = approval ? '.zip' : test ? (process.env.DINGTALK_OA_TEST_SCOPE ? '-test-mac-arm64.zip' : '-test-unconfigured-mac-arm64.zip')
  : readOnly ? '-readonly-mac-arm64.zip' : '-demo.zip';
const archive = join(root, 'build', 'dingtalk-oa-' + version + suffix);
rmSync(archive, { force: true });
execFileSync('zip', ['-q', '-r', archive, 'package.json', 'commands.json', 'api.json', 'api.d.ts', 'dist',
  ...(workstudio.skills ?? [])], {
  cwd: built,
});
const bytes = statSync(archive).size;
if (bytes > 64 * 1024 * 1024) {
  rmSync(archive);
  throw new Error('WorkStudio 插件 ZIP 超过 64 MiB。');
}
console.log(archive, '(' + (bytes / 1024 / 1024).toFixed(2) + ' MiB)');
