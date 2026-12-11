import { copyFile, lstat, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { ApplicationField } from './application-contract.js';
import { object } from './dws.js';
import { records } from './live-data.js';

export type UploadType = 'image' | 'attachment';
export type FileField = ApplicationField & { input: UploadType };
type Attachment = { spaceId: string; fileName: string; fileSize: string; fileType: string; fileId: string };
export type ApplicationUpload = string | Attachment;
export type StagedFile = { name: string; path: string; size: number };

const imageName = /\.(jpg|jpeg|png|gif|webp|bmp)$/i;
const imageLimit = 10 * 1024 * 1024;

export function isFileField(field: ApplicationField): field is FileField {
  return field.input === 'image' || field.input === 'attachment';
}

export function conversationFiles(raw: unknown) {
  if (!Array.isArray(raw) || raw.length > 20) throw new Error('请选择最多 20 个对话附件。');
  const seen = new Set<string>();
  return raw.flatMap((item: unknown) => {
    const row = object(item);
    const ref = typeof item === 'string' ? item : row?.ref;
    const field = row?.field;
    if (typeof ref !== 'string' || !ref.trim() || ref.length > 4096 || /[\u0000-\u001f]/.test(ref)
      || (field !== undefined && typeof field !== 'string')) throw new Error('对话附件引用或表单字段无效。');
    if (seen.has(ref)) return [];
    seen.add(ref);
    const path = ref.startsWith('file://') ? fileURLToPath(ref) : ref;
    const leaf = path.split(/[/\\]/).at(-1) ?? '';
    const name = /^\.workstudio[/\\]attachments[/\\]/.test(path)
      ? leaf.replace(/^\d+-[a-f0-9-]{36}-/i, '') : leaf;
    return [{ ref, field, name }];
  });
}

export function compatibleFileFields(fields: FileField[], name: string, size = 0) {
  const image = imageName.test(name) && size <= imageLimit;
  return fields.filter((field) => field.input === 'attachment' || image);
}

export function fileDestination(fields: FileField[], name: string, requested: string | undefined) {
  const compatible = compatibleFileFields(fields, name);
  if (requested) return compatible.find(({ name }) => name === requested);
  const photoFields = compatible.filter(({ input }) => input === 'image');
  const preferred = photoFields.length ? photoFields : compatible;
  return preferred.length === 1 ? preferred[0] : undefined;
}

export async function stageApplicationFile(tempDir: string, type: UploadType, name: string,
  source: string | Uint8Array): Promise<StagedFile> {
  if (!name.trim() || name.length > 255 || /[\/\\\u0000-\u001f]/.test(name) || name === '.' || name === '..') throw new Error('文件名无效。');
  if (type === 'image' && !imageName.test(name)) throw new Error('请选择钉钉支持的图片格式。');
  const info = typeof source === 'string' ? await lstat(source) : undefined;
  const size = typeof source === 'string' ? (info?.isFile() ? info.size : 0) : source.byteLength;
  if (!size || size > (type === 'image' ? imageLimit : 40 * 1024 * 1024)) {
    throw new Error(type === 'image' ? '请选择非空且小于或等于 10 MB 的图片。' : '请选择非空且小于或等于 40 MB 的文件。');
  }
  await mkdir(tempDir, { recursive: true, mode: 0o700 });
  const folder = await mkdtemp(join(tempDir, 'approval-upload-'));
  const path = join(folder, name);
  try {
    if (typeof source === 'string') await copyFile(source, path);
    else await writeFile(path, source, { mode: 0o600 });
    return { name, path, size };
  } catch (error) {
    await rm(folder, { recursive: true, force: true });
    throw error;
  }
}

export async function discardApplicationFile(file: StagedFile) {
  await rm(dirname(file.path), { recursive: true, force: true });
}

export async function uploadApplicationFile(type: UploadType, { path, name }: StagedFile,
  upload: (path: string, name: string) => Promise<unknown>): Promise<ApplicationUpload> {
  const result = records(await upload(path, name));
  if (type === 'image') {
    const value = result.find((row) => typeof row.mediaIdV2 === 'string' && row.mediaIdV2.trim())?.mediaIdV2;
    if (typeof value === 'string') return value;
  } else {
    const valid = (value: unknown) => typeof value === 'number' && Number.isSafeInteger(value) || typeof value === 'string' && value.trim();
    const keys = ['spaceId', 'fileName', 'fileSize', 'fileType', 'fileId'] as const;
    const receipt = result.find((row) => keys.every((key) => valid(row[key])));
    if (receipt) return { spaceId: String(receipt.spaceId), fileName: String(receipt.fileName),
      fileSize: String(receipt.fileSize), fileType: String(receipt.fileType), fileId: String(receipt.fileId) };
  }
  throw new Error('钉钉未返回可用于本申请的上传凭证。');
}
