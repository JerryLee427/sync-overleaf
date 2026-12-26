import type { Page, Snapshot } from './protocol';
export type Receipt = { server: Snapshot['server']; reason: string; text?: string };
// Serialized into the tab's ISOLATED world. Keep this function self-contained.
export async function download(
  page: Pick<Page, 'projectId' | 'path' | 'documentId'> & { text?: string },
  site: string,
): Promise<Receipt> {
  const { documentId, projectId, path, text } = page;
  const fail = (reason: string): Receipt => ({ server: 'unavailable', reason });
  if (
    location.origin !== site ||
    !/^\/project\/[a-f0-9]{24}\/?$/i.test(location.pathname) ||
    location.pathname.split('/')[2] !== projectId
  )
    return fail('站点或项目不匹配');
  if (!/^[a-f0-9]{24}$/i.test(documentId) || !path) return fail('缺少有效文档 ID 或文件名');
  const url = location.origin + '/project/' + projectId + '/doc/' + documentId + '/download';
  let stage = '请求失败，请检查网络、会话或站点策略';
  try {
    const response = await fetch(url, {
      mode: 'same-origin',
      credentials: 'same-origin',
      cache: 'no-store',
      redirect: 'manual',
      signal: AbortSignal.timeout(4500),
    });
    if (
      response.type === 'opaqueredirect' ||
      response.redirected ||
      (response.status >= 300 && response.status < 400)
    )
      return fail('下载发生跳转，已拒绝跟随，请核对登录状态');
    if (response.status !== 200) return fail('下载返回 HTTP ' + response.status);
    if (response.url !== url) return fail('下载地址不一致');
    const type = response.headers.get('content-type') || '';
    const disposition = response.headers.get('content-disposition') || '';
    if (!/^text\/plain(?:\s*;\s*charset="?utf-8"?)?$/i.test(type))
      return fail(
        '下载类型不符 · ' +
          (!type
            ? '未提供'
            : /^text\/html/i.test(type)
              ? 'HTML 页面'
              : /^application\/octet-stream/i.test(type)
                ? '二进制'
                : /^text\/plain/i.test(type)
                  ? '字符集不符'
                  : '非纯文本'),
      );
    stage = '附件名称编码无效';
    const extended = /filename\*=utf-8''([^;]+)/i.exec(disposition)?.[1];
    const filename = extended
      ? decodeURIComponent(extended)
      : /filename="?([^";]+)"?/i.exec(disposition)?.[1];
    if (disposition && !/^attachment\b/i.test(disposition)) return fail('下载响应不是附件');
    if (disposition && filename !== path.split('/').pop()) return fail('附件名称与当前文件不符');
    if (!response.body) return fail('下载没有正文流');
    if (Number(response.headers.get('content-length')) > 1048576) return fail('下载声明超过 1 MiB');
    const reader = response.body.getReader();
    const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
    let size = 0,
      raw = '';
    for (;;) {
      stage = '下载正文流中断';
      const { value, done } = await reader.read();
      if (done) break;
      size += value.length;
      if (size > 1048576) {
        await reader.cancel();
        return fail('下载超过 1 MiB');
      }
      stage = '正文不是有效 UTF-8';
      raw += decoder.decode(value, { stream: true });
    }
    stage = 'UTF-8 正文截断';
    raw += decoder.decode();
    if (/^\ufeff|\0/.test(raw)) return fail('正文含 BOM 或空字符');
    if (/^\s*<(?:!doctype|html|form|head|body|script)\b/i.test(raw)) return fail('疑似登录页或 HTML');
    if (/\r(?!\n)/.test(raw) || (raw.includes('\r\n') && /(^|[^\r])\n/.test(raw)))
      return fail('换行格式异常');
    const content = raw.replace(/\r\n/g, '\n');
    if (content.length > 262144) return fail('正文超过 262144 码元');
    if (text === undefined) return { server: 'match', reason: '服务器已回读', text: content };
    return content === text
      ? { server: 'match', reason: '服务器独立下载与网页全文一致' }
      : { server: 'different', reason: '服务器独立下载与网页全文不同' };
  } catch (e) {
    return fail(e instanceof DOMException && e.name === 'TimeoutError' ? '下载超过 4.5 秒' : stage);
  }
}
