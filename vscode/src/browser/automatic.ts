import { allowedSite, CLOUD } from '../../../src/browser/protocol';
import { assertNoNestedPairConflicts, browserResetId, inspectBindings, type BindingInfo } from '../bindings';
import { ConfigStore } from './mappings';
import { bindingConflicts } from './transfer';

/** Automatic connection may only adopt the exact mapping already reviewed by the user. */
export async function automaticBindings(home: string, root: string): Promise<BindingInfo[]> {
  const { bindings, problems } = await inspectBindings(home);
  if (problems.length || bindings.some((b) => b.kind === 'git' && b.root === root && b.pendingSummary))
    return [];
  const pending = bindings.find((b) => b.kind === 'browser' && b.root === root && b.pendingSummary);
  const candidates: BindingInfo[] = [];
  for (const binding of bindings) {
    const { site, projectId } = binding;
    if (binding.kind !== 'browser' || binding.synthetic || binding.root !== root || !allowedSite(site) ||
        (pending && (pending.site !== site || pending.projectId !== projectId)) ||
        (site === CLOUD && bindings.some((b) =>
          b.kind === 'git' && b.projectId === projectId && b.pendingSummary)) ||
        bindingConflicts(bindings, root, site, projectId).length)
      continue;
    const config = await new ConfigStore(home, root, projectId, site).load();
    if (!config || (config.resetId ?? '') !== await browserResetId(home, root, site, projectId)) continue;
    try {
      assertNoNestedPairConflicts(bindings, root, binding.pairs, { kind: 'browser', site, projectId });
    } catch {
      continue;
    }
    candidates.push(binding);
  }
  return candidates;
}
