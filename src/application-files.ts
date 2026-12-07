import { createHash, randomUUID } from 'node:crypto';
import { extname, isAbsolute } from 'node:path';
import { fileURLToPath } from 'node:url';
import { object } from './dws.js';
import { records } from './live-data.js';
import { applicationImageAccept, compatibleFileFields, isFileField, type ApplicationField, type ApplicationFile, type ApplicationFileType } from './application-contract.js';

const imageExtensions = new Set(applicationImageAccept.split(','));
const maxFiles = 20;
const maxFileBytes = 40 * 1024 * 1024;

export type FileSource = { read: () => Promise<Uint8Array>; dispose?: () => Promise<void> };
export type DraftFile = FileSource & { info: ApplicationFile; digest: string; uploads?: Partial<Record<ApplicationFileType, unknown>> };

export function chatFiles(value: unknown) {
  if (value === undefined) return [];
  if (!Array.isArray(value) || value.length > maxFiles) throw new Error('请选择最多 20 个当前对话中的文件。');
  const seen = new Set<string>();
  return value.flatMap((input: unknown) => {
    const item = typeof input === 'string' ? { ref: input } : object(input);
    const ref = item?.ref;
    if (typeof ref !== 'string' || !ref || ref.length > 4096 || /[\u0000-\u001f]/.test(ref)
      || (!ref.startsWith('file://') && !isAbsolute(ref))
      || (item?.field !== undefined && typeof item.field !== 'string')) {
      throw new Error('请传入用户在对话中提供的原文件绝对地址。相对附件路径需按当前工作区文件根转换为 file:// 地址。');
    }
    if (seen.has(ref)) return [];
    seen.add(ref);
    const path = ref.startsWith('file://') ? fileURLToPath(ref) : ref;
    const name = path.split(/[/\\]/).at(-1)?.replace(/^\d+-[a-f0-9-]{36}-/i, '') ?? '';
    return [{ ref, name, field: typeof item?.field === 'string' ? item.field : '' }];
  });
}

function digest(bytes: Uint8Array) {
  return createHash('sha256').update(bytes).digest('hex');
}

async function readFile(source: FileSource, name: string) {
  const bytes = await source.read().catch(() => { throw new Error('无法读取原文件「' + name + '」，请重新选择。'); });
  if (!bytes.byteLength || bytes.byteLength > maxFileBytes) throw new Error('「' + name + '」须为非空且不超过 40 MB 的文件。');
  return bytes;
}

export async function registerFile(fields: ApplicationField[], source: FileSource, rawName: string, selected = ''): Promise<DraftFile> {
  const name = rawName.split(/[/\\]/).at(-1)?.replace(/[\u0000-\u001f\u007f]/g, '').trim().slice(-200);
  if (!name || name === '.' || name === '..') throw new Error('文件名无法识别，请重新选择。');
  const image = imageExtensions.has(extname(name).toLowerCase());
  const available = compatibleFileFields(fields, image);
  if (selected && !available.some(({ name }) => name === selected)) throw new Error('「' + name + '」不能放入「' + selected + '」。');
  const preferred = image && available.some((field) => field.input === 'image')
    ? available.filter((field) => field.input === 'image') : available;
  const field = selected || (preferred.length === 1 ? preferred[0]!.name : '');
  return { ...source, info: { id: randomUUID(), name, image, field }, digest: digest(await readFile(source, name)) };
}

export function selectFiles(fields: ApplicationField[], pool: Map<string, DraftFile>, raw: unknown): ApplicationFile[] {
  if (!Array.isArray(raw) || raw.length > maxFiles) throw new Error('一份申请最多可添加 20 个文件。');
  const counts = new Set<string>();
  return raw.map((value: unknown) => {
    const choice = object(value);
    const id = typeof choice?.id === 'string' ? choice.id : '';
    const file = pool.get(id)?.info;
    if (!file || counts.has(id)) throw new Error('文件已移除或失效，请重新选择。');
    counts.add(id);
    const field = choice?.field;
    if (typeof field !== 'string' || !compatibleFileFields(fields, file.image).some(({ name }) => name === field)) {
      throw new Error('请为「' + file.name + '」选择表单中的图片或附件栏，或移除它。');
    }
    return { ...file, field };
  });
}

export function requireFiles(fields: ApplicationField[], files: ApplicationFile[]) {
  for (const field of fields.filter(isFileField)) {
    if (field.required && !files.some((file) => file.field === field.name)) throw new Error('请添加「' + field.name + '」。');
  }
}

export async function confirmedFile(file: DraftFile, type: ApplicationFileType) {
  const bytes = await readFile(file, file.info.name);
  if (digest(bytes) !== file.digest) throw new Error('「' + file.info.name + '」的内容已变化，请移除后重新添加。');
  if (type === 'image' && bytes.byteLength > 10 * 1024 * 1024) throw new Error('图片「' + file.info.name + '」超过 10 MB。');
  return bytes;
}

export function fileExtension(name: string) {
  const extension = extname(name);
  return /^\.[a-z0-9]{1,15}$/i.test(extension) ? extension : '';
}

export function fileReceipt(reply: unknown, type: ApplicationFileType, name: string) {
  const string = (value: unknown) => typeof value === 'string' || typeof value === 'number' ? String(value) : '';
  for (const row of records(reply)) {
    if (row.success === false || row.ok === false) break;
    if (type === 'image' && typeof row.mediaIdV2 === 'string' && row.mediaIdV2) return row.mediaIdV2;
    if (type === 'attachment') {
      const info = { fileId: string(row.fileId), spaceId: string(row.spaceId), fileName: string(row.fileName),
        fileSize: string(row.fileSize), fileType: string(row.fileType) };
      if (Object.values(info).every(Boolean) && /^\d+$/.test(info.fileSize)) return info;
    }
  }
  throw new Error('钉钉没有返回「' + name + '」的有效上传回执。');
}
