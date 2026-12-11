import { createHash } from 'node:crypto';
import { createReadStream, createWriteStream } from 'node:fs';
import { chmod, mkdir, mkdtemp, readFile, rename, rm, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { fileURLToPath } from 'node:url';
import * as zlib from 'node:zlib';

type RuntimeEntry = { offset: number; size: number; sha256: string };
type RuntimeManifest = { version: string; size: number; platforms: Record<string, RuntimeEntry> };

const runtimeManifest = new URL('./dws/runtimes.json', import.meta.url);
const runtimeArchive = fileURLToPath(new URL('./dws/runtimes.zst', import.meta.url));
const maxExtracted = 256 * 1024 * 1024;
const preparations = new Map<string, Promise<string>>();

async function matchesFile(file: string, entry: RuntimeEntry): Promise<boolean> {
  try {
    const info = await stat(file);
    if (!info.isFile() || info.size !== entry.size) return false;
    const hash = createHash('sha256');
    for await (const chunk of createReadStream(file)) hash.update(chunk);
    return hash.digest('hex') === entry.sha256;
  } catch {
    return false;
  }
}

async function installRuntime(dataDir: string): Promise<string> {
  const text = await readFile(runtimeManifest, 'utf8').catch((error: NodeJS.ErrnoException) => {
    if (error.code !== 'ENOENT') throw error;
    return undefined;
  });
  if (text === undefined) {
    // 单平台包：优先 dist/dws/<platform>/dws，回落旧布局 dist/dws/dws。
    const platform = process.platform + '-' + process.arch;
    const candidate = fileURLToPath(new URL(`./dws/${platform}/dws`, import.meta.url));
    try {
      await chmod(candidate, 0o700);
      return candidate;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    }
    const legacy = fileURLToPath(new URL('./dws/dws', import.meta.url));
    await chmod(legacy, 0o700);
    return legacy;
  }

  const manifest = JSON.parse(text) as RuntimeManifest;
  const platform = process.platform + '-' + process.arch;
  const entry = manifest.platforms?.[platform];
  if (!entry) throw new Error('钉钉插件暂不支持 ' + platform + '。');
  if (!/^v\d+\.\d+\.\d+$/.test(manifest.version) || !Number.isSafeInteger(manifest.size)
    || manifest.size > maxExtracted || !Number.isSafeInteger(entry.offset) || entry.offset < 0
    || !Number.isSafeInteger(entry.size) || entry.size <= 0 || entry.offset + entry.size > manifest.size
    || !/^[a-f0-9]{64}$/.test(entry.sha256)) {
    throw new Error('钉钉运行程序的包内清单无效，请重新安装插件。');
  }
  const directory = join(dataDir, 'runtime', manifest.version, platform, entry.sha256.slice(0, 16));
  const filename = process.platform === 'win32' ? 'dws.exe' : 'dws';
  const destination = join(directory, filename);
  if (await matchesFile(destination, entry)) {
    if (process.platform !== 'win32') await chmod(destination, 0o700);
    return destination;
  }
  if (typeof zlib.createZstdDecompress !== 'function') {
    throw new Error('当前 WorkStudio 运行环境缺少 Zstandard 支持，请更新 WorkStudio 后重试。');
  }

  await mkdir(directory, { recursive: true, mode: 0o700 });
  const scratch = await mkdtemp(join(directory, 'extract-'));
  const partial = join(scratch, filename);
  try {
    let position = 0;
    const selectRuntime = new Transform({
      transform(chunk: Buffer, _encoding, callback) {
        const start = position;
        position += chunk.length;
        if (position > manifest.size) return callback(new Error('钉钉运行程序的解压长度超过清单。'));
        const from = Math.max(start, entry.offset);
        const to = Math.min(position, entry.offset + entry.size);
        callback(null, from < to ? chunk.subarray(from - start, to - start) : undefined);
      },
    });
    const decompress = zlib.createZstdDecompress({
      params: { [zlib.constants.ZSTD_d_windowLogMax]: 27 },
    });
    await pipeline(createReadStream(runtimeArchive), decompress, selectRuntime,
      createWriteStream(partial, { flags: 'wx', mode: 0o700 }));
    if (position !== manifest.size || !await matchesFile(partial, entry)) {
      throw new Error('钉钉运行程序校验失败，请重新安装插件。');
    }
    if (process.platform !== 'win32') await chmod(partial, 0o700);
    try {
      await rename(partial, destination);
    } catch (error) {
      if (!await matchesFile(destination, entry)) throw error;
    }
    return destination;
  } finally {
    await rm(scratch, { recursive: true, force: true });
  }
}

export function prepareDwsRuntime(dataDir: string): Promise<string> {
  const existing = preparations.get(dataDir);
  if (existing) return existing;
  const installing = installRuntime(dataDir).catch((error: unknown) => {
    preparations.delete(dataDir);
    throw error;
  });
  preparations.set(dataDir, installing);
  return installing;
}
