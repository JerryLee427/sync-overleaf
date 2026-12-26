export const FILE_TYPES = ['tex', 'bib', 'md', 'txt', 'cls'] as const;
export type FileType = typeof FILE_TYPES[number];
export function fileType(path: string): FileType | undefined {
  const suffix = /\.([^.\/]+)$/.exec(path)?.[1]?.toLowerCase();
  return FILE_TYPES.find((type) => type === suffix);
}
export function validTypes(value: unknown): value is FileType[] {
  return Array.isArray(value) && value.every((item) => FILE_TYPES.includes(item)) && new Set(value).size === value.length;
}
export function enabledFile(path: string, types?: readonly FileType[]): boolean {
  const type = fileType(path);
  return !!type && (types === undefined || types.includes(type));
}
