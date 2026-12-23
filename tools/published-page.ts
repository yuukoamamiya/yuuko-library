import { Parser } from 'htmlparser2';

type Attributes = Record<string, string>;

/** Only real elements count. Comments, script examples and template content cannot supply a download. */
export function inspectPublishedPage(html: string, expectedUrl?: string | null) {
  const anchors: Attributes[] = [], inputs: Attributes[] = [];
  let inactive = 0, preview = false;
  const inert = new Set(['template', 'noscript', 'script', 'style', 'textarea', 'title']);
  const parser = new Parser({
    onopentag(name, attrs) {
      if (inert.has(name)) inactive++;
      if (inactive) return;
      if (name === 'a') anchors.push(attrs);
      if (name === 'input') inputs.push(attrs);
      if (name === 'meta' && attrs.name?.trim().toLowerCase() === 'robots'
        && /\bnoindex\b/iu.test(attrs.content ?? '')) preview = true;
    },
    onclosetag(name) {
      if (inert.has(name)) inactive--;
    },
    ontext(text) {
      if (!inactive && (text.includes('本地预览 · 尚未发布') || text.includes('下载将在发布后开放')
        || text.includes('当前为本地预览，下载尚未开放。'))) preview = true;
    },
  });
  parser.end(html);
  const download = Boolean(expectedUrl) && anchors.some(a => a.href === expectedUrl
    && a.class?.split(/[\t\n\f\r ]+/u).includes('download-button'));
  return { preview, download, anchors, inputs };
}
