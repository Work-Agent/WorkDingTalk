import { copyFile, lstat, mkdir, mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import type { PluginScope } from '@work-studio/sdk';
import { records } from './live-data.js';

export type UploadType = 'image' | 'attachment';
type Attachment = { spaceId: string; fileName: string; fileSize: string; fileType: string; fileId: string };
export type ApplicationUpload = { type: UploadType; name: string; value: string | Attachment };

export async function stageApplicationUpload(scope: PluginScope, type: UploadType, token: string, name: string,
  upload: (path: string, name: string) => Promise<unknown>): Promise<ApplicationUpload> {
  if (!name.trim() || name.length > 255 || /[\/\\\u0000-\u001f]/.test(name) || name === '.' || name === '..') throw new Error('文件名无效。');
  const source = scope.files.resolveInput(token);
  const info = await lstat(source);
  if (!info.isFile() || !info.size || info.size > (type === 'image' ? 10 : 40) * 1024 * 1024) {
    throw new Error(type === 'image' ? '请选择小于或等于 10 MB 的图片。' : '请选择小于或等于 40 MB 的文件。');
  }
  if (type === 'image' && !/\.(jpg|jpeg|png|gif|webp|bmp)$/i.test(name)) throw new Error('请选择钉钉支持的图片格式。');
  await mkdir(scope.tempDir, { recursive: true, mode: 0o700 });
  const folder = await mkdtemp(join(scope.tempDir, 'approval-upload-'));
  try {
    const path = join(folder, name);
    await copyFile(source, path);
    const result = records(await upload(path, name));
    if (type === 'image') {
      const value = result.find((row) => typeof row.mediaIdV2 === 'string' && row.mediaIdV2.trim())?.mediaIdV2;
      if (typeof value === 'string') return { type, name, value };
    } else {
      const valid = (value: unknown) => typeof value === 'number' && Number.isSafeInteger(value) || typeof value === 'string' && value.trim();
      const keys = ['spaceId', 'fileName', 'fileSize', 'fileType', 'fileId'] as const;
      const receipt = result.find((row) => keys.every((key) => valid(row[key])));
      if (receipt) return { type, name, value: { spaceId: String(receipt.spaceId), fileName: String(receipt.fileName),
        fileSize: String(receipt.fileSize), fileType: String(receipt.fileType), fileId: String(receipt.fileId) } };
    }
    throw new Error('钉钉未返回可用于本申请的上传凭证。');
  } finally {
    await rm(folder, { recursive: true, force: true });
  }
}
