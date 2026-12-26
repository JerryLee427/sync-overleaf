import * as v from 'vscode';
import { randomBytes } from 'node:crypto';

export function resources(uri: v.Uri) {
  return {
    enableScripts: true,
    localResourceRoots: ['assets', 'dist'].map((name) => v.Uri.joinPath(uri, name)),
  };
}
export function page(view: v.Webview, uri: v.Uri, name: 'sidebar' | 'review' | 'compare' | 'pairing' | 'backups', body: string) {
  const nonce = randomBytes(16).toString('hex');
  const url = (dir: string, file: string) => view.asWebviewUri(v.Uri.joinPath(uri, dir, file));
  return `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8">
    <meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src ${view.cspSource}; script-src 'nonce-${nonce}';">
    <meta name="viewport" content="width=device-width,initial-scale=1">
    <link rel="stylesheet" href="${url('assets', 'ui.css')}">
    <link rel="stylesheet" href="${url('assets', name + '.css')}"></head>
    <body>${body}<script nonce="${nonce}" src="${url('dist', name + '.js')}"></script></body></html>`;
}
