// Executed in the project tab's ISOLATED world. Binary contents stay in that
// world and travel to the paired extension in bounded chunks.
export async function assetIo(site: string, projectId: string, req: Record<string, unknown>) {
  type Handle = { data: Uint8Array; offset: number; kind: 'read' | 'write'; digest?: string };
  const w = window as unknown as { __overleafSyncAssets?: Map<string, Handle> };
  const handles = (w.__overleafSyncAssets ??= new Map());
  const max = 50 * 1024 * 1024, chunk = 192 * 1024;
  const active = () => location.origin === site && location.pathname.replace(/\/$/, '') === '/project/' + projectId;
  if (!active() || !/^[a-f0-9]{24}$/i.test(projectId)) throw Error('项目已切换。');
  if (req.action === 'reset') { handles.clear(); return { reset: true }; }
  const id = typeof req.id === 'string' ? req.id : '';
  const key = /^[a-f0-9-]{36}$/i.test(id) ? id : crypto.randomUUID();
  const csrf = () => document.querySelector<HTMLMetaElement>('meta[name="ol-csrfToken"]')?.content ||
    document.querySelector<HTMLMetaElement>('meta[name="_csrf"]')?.content || '';
  const digest = async (bytes: Uint8Array) =>
    [...new Uint8Array(await crypto.subtle.digest('SHA-256', Uint8Array.from(bytes)))].map((n) => n.toString(16).padStart(2, '0')).join('');
  const fetchBytes = async (type: string, entity: string, path: string) => {
    if (!/^[a-f0-9]{24}$/i.test(entity) || !['file', 'doc'].includes(type)) throw Error('文件身份无效。');
    const suffix = type === 'doc' ? '/download' : '';
    // File IDs can survive replacement. A unique URL and explicit revalidation
    // prevent stale browser or intermediary caches from confirming old bytes.
    const url = site + '/project/' + projectId + '/' + type + '/' + entity + suffix +
      '?_overleaf_sync=' + crypto.randomUUID();
    const response = await fetch(url, { credentials: 'same-origin', mode: 'same-origin', cache: 'no-store',
      headers: { 'Cache-Control': 'no-cache', 'Pragma': 'no-cache' },
      redirect: 'manual', signal: AbortSignal.timeout(req.action === 'check' ? 8000 : 30000) });
    if (!active() || response.status !== 200 || response.redirected || response.url !== url ||
        Number(response.headers.get('content-length')) > max || !response.body) throw Error('无法读取网页文件，请检查权限、网络和大小限制。');
    if (/^text\/html(?:;|$)/i.test(response.headers.get('content-type') || '') && !/\.html?$/i.test(path))
      throw Error('下载返回了 HTML 页面，请检查登录状态。');
    const reader = response.body.getReader(), parts: Uint8Array[] = [];
    let total = 0;
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      total += value.length;
      if (total > max) { await reader.cancel(); throw Error('文件超过 50 MiB。'); }
      parts.push(value);
    }
    const result = new Uint8Array(total);
    let offset = 0;
    for (const part of parts) { result.set(part, offset); offset += part.length; }
    if (!active()) throw Error('项目已切换。');
    return result;
  };
  if (req.action === 'open') {
    if (handles.size >= 4) throw Error('文件读取尚未结束。');
    const bytes = await fetchBytes(String(req.type), String(req.entity), String(req.path));
    const hash = await digest(bytes);
    handles.set(key, { data: bytes, offset: 0, kind: 'read', digest: hash });
    return { id: key, size: bytes.length, digest: hash };
  }
  if (req.action === 'read') {
    const handle = handles.get(id), offset = req.offset;
    if (!handle || handle.kind !== 'read' || !Number.isSafeInteger(offset) || offset !== handle.offset) throw Error('读取顺序无效。');
    const bytes = handle.data.subarray(handle.offset, handle.offset + chunk);
    let raw = '';
    for (const n of bytes) raw += String.fromCharCode(n);
    handle.offset += bytes.length;
    return { id, offset, data: btoa(raw), done: handle.offset === handle.data.length };
  }
  if (req.action === 'start') {
    const size = req.size;
    if (!Number.isSafeInteger(size) || (size as number) < 0 || (size as number) > max || handles.size >= 4) throw Error('文件超过 50 MiB 或任务过多。');
    handles.set(key, { data: new Uint8Array(size as number), offset: 0, kind: 'write' });
    return { id: key };
  }
  if (req.action === 'chunk') {
    const handle = handles.get(id), offset = req.offset, encoded = req.data;
    if (!handle || handle.kind !== 'write' || !Number.isSafeInteger(offset) || offset !== handle.offset ||
        typeof encoded !== 'string' || encoded.length > Math.ceil(chunk / 3) * 4) throw Error('上传顺序无效。');
    const raw = atob(encoded);
    if (handle.offset + raw.length > handle.data.length || (!raw.length && handle.data.length)) throw Error('上传片段无效。');
    for (let n = 0; n < raw.length; n++) handle.data[handle.offset + n] = raw.charCodeAt(n);
    handle.offset += raw.length;
    return { id };
  }
  if (req.action === 'check') {
    const bytes = await fetchBytes(String(req.type), String(req.entity), String(req.path));
    return { digest: await digest(bytes) };
  }
  if (req.action === 'folder') {
    const parent = String(req.parent), name = String(req.name), token = csrf();
    if (!token || !/^[a-f0-9]{24}$/i.test(parent) || !name || /[\/\\\x00-\x1f\x7f:]/.test(name)) throw Error('无法核对创建目录的权限。');
    const url = site + '/project/' + projectId + '/folder';
    const response = await fetch(url, { method: 'POST', credentials: 'same-origin', mode: 'same-origin', redirect: 'manual',
      headers: { 'Content-Type': 'application/json', 'X-CSRF-Token': token }, body: JSON.stringify({ parent_folder_id: parent, name }),
      signal: AbortSignal.timeout(30000) });
    if (!active() || !response.ok || response.redirected || response.url !== url) throw Error('创建目录未确认，请重新检查。');
    const data = await response.json();
    const folder = data.folder?._id ?? data.folder_id ?? data._id ?? data.id;
    if (!/^[a-f0-9]{24}$/i.test(folder)) throw Error('创建目录的结果未确认，请重新检查。');
    return { id: folder };
  }
  if (req.action === 'commit') {
    const handle = handles.get(id), folder = String(req.folder), name = String(req.name), token = csrf();
    if (!handle || handle.kind !== 'write' || handle.offset !== handle.data.length ||
        !/^[a-f0-9]{24}$/i.test(folder) || !name || /[\/\\\x00-\x1f\x7f:]/.test(name) || !token) throw Error('上传准备不完整。');
    const url = site + '/project/' + projectId + '/upload?folder_id=' + encodeURIComponent(folder);
    const form = new FormData();
    form.append('qqfile', new Blob([Uint8Array.from(handle.data)]), name);
    form.append('name', name);
    const expectedDigest = await digest(handle.data);
    // Once dispatched, any missing or ambiguous response is an uncertain write.
    try {
      const response = await fetch(url, { method: 'POST', credentials: 'same-origin', mode: 'same-origin',
        redirect: 'manual', headers: { 'X-CSRF-Token': token }, body: form, signal: AbortSignal.timeout(30000) });
      if (active() && response.url === url && !response.redirected &&
          response.status >= 400 && response.status < 500 && response.status !== 408)
        return { rejected: '网页拒绝上传（HTTP ' + response.status + '），请检查权限或文件大小。' };
      if (!active() || !response.ok || response.redirected || response.url !== url) return { uncertain: true };
      const data = await response.json();
      if (data.success === false || (data.success !== true && !data.entity_id && !data.entity?._id)) return { uncertain: true };
      return { submitted: true, digest: expectedDigest };
    } catch { return { uncertain: true }; }
    finally { handles.delete(id); }
  }
  if (req.action === 'close') { handles.delete(id); return { id }; }
  throw Error('不支持的文件操作。');
}
