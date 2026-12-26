// Both extensions must be built for one identical origin. Keep this validation
// shared so the manifest permissions and the embedded protocol cannot diverge.
export function browserSite(input = process.env.OVERLEAF_SYNC_ORIGIN ?? 'https://latex.example.org') {
  if (typeof input !== 'string' || !/^https:\/\/[a-z0-9.-]+\/?$/i.test(input)) {
    throw Error('OVERLEAF_SYNC_ORIGIN 必须是单个 HTTPS 域名，不可包含端口、路径或通配符。');
  }
  const parsed = new URL(input);
  const host = parsed.hostname;
  const labels = host.split('.');
  if (
    parsed.origin + (input.endsWith('/') ? '/' : '') !== input.toLowerCase() ||
    host.length > 253 ||
    labels.length < 2 ||
    labels.some((label) => !/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(label)) ||
    !/[a-z]/.test(labels.at(-1)) ||
    host === 'overleaf.com' ||
    host.endsWith('.overleaf.com') ||
    host === 'localhost' ||
    host.endsWith('.localhost')
  ) {
    throw Error('OVERLEAF_SYNC_ORIGIN 必须是有效的第三方 HTTPS 域名。');
  }
  return parsed.origin;
}
