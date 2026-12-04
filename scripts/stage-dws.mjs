import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { appendFile, chmod, copyFile, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const release = 'v1.0.71';
const sources = [
  { platform: 'darwin-arm64', asset: 'dws-darwin-arm64.tar.gz', executable: 'dws',
    sha256: '9f6a33341bdcdeace1110c5067c0f54ab059037e26fd8b15258ce307c4ac7897' },
  { platform: 'darwin-x64', asset: 'dws-darwin-amd64.tar.gz', executable: 'dws',
    sha256: '15bdb5c6367ee4d61081d5162a2973e954193a6671f65596d16606ae72289796' },
  { platform: 'linux-x64', asset: 'dws-linux-amd64.tar.gz', executable: 'dws',
    sha256: '5fbd26ca9861cefef071b02c0bde05826abb9bc48226bc4644d8f6d3d34dce2f' },
  { platform: 'win32-x64', asset: 'dws-windows-amd64.zip', executable: 'dws.exe',
    sha256: '8d9e0f00d7f58104bbf523bde55fa3517086b1396ce3412d4a6b86ddb895bd56' },
];
const licenseFiles = ['LICENSE', 'NOTICE'];

function sha256(bytes) {
  return createHash('sha256').update(bytes).digest('hex');
}

async function unpack(source, temporary, legacyPath) {
  const folder = join(temporary, source.platform);
  await mkdir(folder, { recursive: true });
  const format = source.asset.endsWith('.zip') ? 'zip' : 'tar.gz';
  const filename = join(temporary, source.asset);
  const assets = process.env.DINGTALK_OA_DWS_ASSETS_DIR;
  const url = 'https://github.com/DingTalk-Real-AI/dingtalk-workspace-cli/releases/download/' + release + '/' + source.asset;
  const archive = legacyPath ? await readFile(legacyPath) : assets ? await readFile(join(assets, source.asset)) : await download(url);
  if (sha256(archive) !== source.sha256) throw new Error('DWS 官方发布包校验失败：' + source.asset);
  await writeFile(filename, archive);
  const files = [source.executable, ...licenseFiles];
  if (format === 'zip') execFileSync('unzip', ['-qq', filename, ...files, '-d', folder]);
  else execFileSync('tar', ['-xzf', filename, '-C', folder, ...files.map((name) => './' + name)]);
  return folder;
}

export async function stageDws(dist, universal) {
  if (!universal && (process.platform !== 'darwin' || process.arch !== 'arm64')) {
    throw new Error('联调和只读包的单平台构建需要 Apple 芯片 Mac。');
  }
  const temporary = await mkdtemp(join(tmpdir(), 'workstudio-dws-build-'));
  const target = join(dist, 'dws');
  try {
    await rm(target, { recursive: true, force: true });
    await mkdir(target, { recursive: true });
    if (!universal) {
      const folder = await unpack(sources[0], temporary, process.env.DINGTALK_OA_DWS_ARCHIVE);
      for (const file of ['dws', ...licenseFiles]) await copyFile(join(folder, file), join(target, file));
      await chmod(join(target, 'dws'), 0o700);
      return;
    }

    const decoded = await Promise.all(sources.map((source) => unpack(source, temporary)));
    const binaryStream = join(temporary, 'runtimes');
    const manifest = { version: release, size: 0, platforms: {} };
    for (const [index, source] of sources.entries()) {
      const folder = decoded[index];
      const binary = await readFile(join(folder, source.executable));
      if (binary.length === 0) throw new Error('DWS 包内缺少可执行内容：' + source.platform);
      manifest.platforms[source.platform] = { offset: manifest.size, size: binary.length, sha256: sha256(binary) };
      manifest.size += binary.length;
      await appendFile(binaryStream, binary);
      const licenses = join(target, 'licenses', source.platform);
      await mkdir(licenses, { recursive: true });
      for (const name of licenseFiles) await copyFile(join(folder, name), join(licenses, name));
    }
    if (manifest.size > 256 * 1024 * 1024) throw new Error('DWS 运行程序解压总大小超过 256 MiB。');
    execFileSync('zstd', ['-19', '--long=27', '-T2', '-q', binaryStream, '-o', join(target, 'runtimes.zst')]);
    await writeFile(join(target, 'runtimes.json'), JSON.stringify(manifest, null, 2) + '\n');
  } finally {
    await rm(temporary, { recursive: true, force: true });
  }
}

async function download(url) {
  const response = await fetch(url, { signal: AbortSignal.timeout(180_000) });
  if (!response.ok) throw new Error('下载官方 DWS 发布包失败，HTTP ' + response.status);
  return Buffer.from(await response.arrayBuffer());
}
