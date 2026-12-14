import { DOMParser } from '@xmldom/xmldom';
import { unzipSync } from 'fflate';

const presentation = 'ppt/presentation.xml';
const relationships = 'ppt/_rels/presentation.xml.rels';
const slidePath = /^ppt\/slides\/[^/\\]+\.xml$/;
const drawing = new Set(['http://schemas.openxmlformats.org/drawingml/2006/main',
  'http://purl.oclc.org/ooxml/drawingml/main']);

function xml(bytes: Uint8Array | undefined) {
  if (!bytes) throw new Error('演示文稿缺少页面或目录，无法完整读取。');
  const text = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  const invalid = () => { throw new Error('演示文稿 XML 格式异常，请查看原文件。'); };
  if (/<!DOCTYPE|<!ENTITY/i.test(text)) invalid();
  return new DOMParser({ errorHandler: invalid }).parseFromString(text, 'application/xml');
}

function children(parent: Element) {
  return Array.from(parent.childNodes).filter((node): node is Element => node.nodeType === 1);
}

// 演示顺序取自目录和关系表。只解析包内幻灯片，不读取备注、母版或外部链接。
export function openSlides(bytes: Uint8Array) {
  let total = 0;
  const paths = new Set<string>();
  const files = unzipSync(bytes, { filter(entry) {
    if (entry.name !== presentation && entry.name !== relationships && !slidePath.test(entry.name)) return false;
    total += entry.originalSize;
    if (entry.originalSize > 8 * 1024 * 1024 || total > 48 * 1024 * 1024 || paths.size >= 2002)
      throw new Error('演示文稿解压后过大，请保存原文件查看。');
    if (paths.has(entry.name)) throw new Error('演示文稿包含重复页面路径。');
    paths.add(entry.name);
    return true;
  } });
  const targets = new Map<string, string>();
  for (const rel of children(xml(files[relationships]).documentElement)) {
    if (!rel.getAttribute('Type')?.endsWith('/slide') || rel.getAttribute('TargetMode') === 'External') continue;
    const path = (rel.getAttribute('Target') || '').replace(/^\/ppt\/|^\.\//, '');
    const id = rel.getAttribute('Id');
    if (id && slidePath.test('ppt/' + path)) targets.set(id, 'ppt/' + path);
  }
  const list = children(xml(files[presentation]).documentElement).find(node => node.localName === 'sldIdLst');
  if (!list) throw new Error('没有可读取的幻灯片目录。');
  const slides = children(list).filter(node => node.localName === 'sldId').map(node => {
    const id = Array.from(node.attributes).find(a => a.localName === 'id' && a.namespaceURI?.endsWith('/relationships'));
    const path = id && targets.get(id.value);
    if (!path || !files[path]) throw new Error('幻灯片目录与页面不一致，无法完整读取。');
    return path;
  });
  if (!slides.length) throw new Error('演示文稿中没有幻灯片。');
  return {
    pages: slides.length,
    read(page: number) {
      const path = slides[page - 1];
      if (!Number.isSafeInteger(page) || !path) throw new Error('页码超出幻灯片范围。');
      const doc = xml(files[path]);
      const lines: string[] = [];
      for (const p of Array.from(doc.getElementsByTagNameNS('*', 'p'))) {
        if (!drawing.has(p.namespaceURI ?? '')) continue;
        const runs = children(p).map(run => {
          if (run.localName === 'br') return '\n';
          if (run.localName !== 'r' && run.localName !== 'fld') return '';
          return children(run).filter(n => n.localName === 't').map(n => n.textContent).join('');
        });
        const line = runs.join('').trim();
        if (line) lines.push(line);
      }
      const text = lines.join('\n');
      const message = text ? '仅提取幻灯片正文，图片和图表请对照原文件。' : '本页未提取到正文，请对照原文件核对图片和图表。';
      return { text, message };
    },
  };
}
