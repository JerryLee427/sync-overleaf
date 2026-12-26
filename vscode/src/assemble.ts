/** Join independently selected line ranges without gluing adjacent lines.
 * Empty choices represent removed lines and do not introduce blank lines. */
export function assemble(parts: readonly { value: string }[]): string {
  let result = '';
  for (const { value } of parts) {
    if (!value) continue;
    if (result && !result.endsWith('\n')) result += '\n';
    result += value;
  }
  return result;
}
