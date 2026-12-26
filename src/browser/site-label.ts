import { CLOUD } from './protocol';

export const THIRD_PARTY_SITE = '其他基于 Overleaf 二次开发的网站';
export const BROWSER_SUPPORT = '可连接 Overleaf 官网，也可尝试连接其他基于 Overleaf 二次开发的网站。仅限已配置的站点。';
export const THIRD_PARTY_WARNING = '第三方网站的编辑器可能有所不同，不保证同步成功。';

/** Display labels only; the real origin remains in connection and binding records. */
export function siteLabel(site: string): string {
  return site === CLOUD ? CLOUD : '第三方平台';
}

export function projectLabel(site: string, projectId: string): string {
  return site === CLOUD ? CLOUD + '/project/' + projectId : siteLabel(site) + ' · 项目 ID ' + projectId;
}
