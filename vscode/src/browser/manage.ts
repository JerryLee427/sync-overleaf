import * as v from 'vscode';
import { sameFile, type RemoteFile } from '../../../src/browser/protocol';
import { recommend, type Config } from './mappings';
import { pairing } from '../pairing';
import { FILE_TYPES } from '../../../src/shared/file-types';

export const modes = { preview: '仅检查', receive: '仅接收', auto: '自动双向' };
export interface Inventory {
  locals: string[];
  files: RemoteFile[];
  excluded: number;
  canOpen: boolean;
}
export function present(inv: Inventory, p: { local: string } & RemoteFile) {
  return inv.locals.includes(p.local) && inv.files.some((f) => sameFile(f, p));
}
export async function manage(uri: v.Uri, id: string, inv: Inventory, prev?: Config, source = '第三方平台') {
  const excluded = prev?.excluded ?? [];
  const pairs = prev ? [...prev.pairs] : recommend(inv.locals, inv.files, [], [], false);
  return pairing(uri, {
    source,
    project: id,
    locals: inv.locals,
    files: inv.files,
    pairs,
    excluded,
    filtered: inv.excluded,
    allowEmpty: true,
    canExclude: true,
    types: prev?.types ?? [...FILE_TYPES],
  });
}
