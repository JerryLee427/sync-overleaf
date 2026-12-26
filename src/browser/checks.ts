// Only these names and boolean / absent values are rendered. Never stringify
// React contexts, download headers, file names or arbitrary page strings.
export const groups = {
  文件与模型: [
    'singleEditor',
    'viewPlugin',
    'storeViewMatches',
    'domViewMatches',
    'metaProjectMatches',
    'contextProjectMatches',
    'storeIdMatches',
    'openedIdMatches',
    'contextIdMatches',
    'contextNameMatches',
    'treeMatches',
    'modelIdMatches',
    'attachedView',
    'snapshotMatches',
    'opening',
    'errorState',
    'fileTreeFromHistory',
  ],
  连接和保存: ['online', 'isConnected', 'connected', 'joined', 'getPendingOp', 'getInflightOp', 'hasBufferedOps'],
  源代码和权限: [
    'showVisual',
    'store.showVisual',
    'composing',
    'readOnly',
    'isContentEditable',
    'fileTreeReadOnly',
    'write',
    'permissions.write',
    'trackedWrite',
    'permissions.trackedWrite',
    'permissionsLevel.write',
    'permissionsLevel.review',
    'permissionsLevel.readOnly',
    'permissionsLevel.known',
    'sourceConfirmed',
    'writeConfirmed',
  ],
  修订和批注: [
    'trackChanges',
    'wantTrackChanges',
    'reviewContextVerified',
    'reviewContextConflict',
    'reviewPairPresent',
    'reviewPairMultiple',
    'reviewPairDisagree',
    'reviewPairBothFalse',
    'reviewPairHasTrue',
    'reviewPairBothSetters',
    'reviewPairOnlyTrackSetter',
    'reviewPairOnlyWantSetter',
    'reviewPairNoSetters',
    'reviewSetterOnlyTrack',
    'reviewSetterOnlyWant',
    'reviewSetterOnlyBoth',
    'reviewExtraSetterOnly',
    'reviewAnyTrackTrue',
    'reviewAnyWantTrue',
    'reviewProbeUnknown',
    'getTrackingChanges',
    'track_changes_as',
    'historyOT',
    'historyOTConflict',
    'ranges',
    'ranges.comments',
    'ranges.changes',
    'reviewSafe',
  ],
  '页面条件（还需服务器一致）': ['pull', 'push'],
} as const;
export type Flag = (typeof groups)[keyof typeof groups][number];
export type Flags = Record<Flag, boolean | null>;

// These indicators expose provider shapes only. They never return a provider,
// arbitrary page data, a document name or the value of an unknown property.
export type ReviewProviderDiagnostics = Record<
  'reviewPairPresent' | 'reviewPairMultiple' | 'reviewPairDisagree' |
  'reviewPairBothFalse' | 'reviewPairHasTrue' | 'reviewPairBothSetters' |
  'reviewPairOnlyTrackSetter' | 'reviewPairOnlyWantSetter' | 'reviewPairNoSetters' |
  'reviewSetterOnlyTrack' | 'reviewSetterOnlyWant' | 'reviewSetterOnlyBoth' |
  'reviewExtraSetterOnly' | 'reviewAnyTrackTrue' | 'reviewAnyWantTrue' | 'reviewProbeUnknown',
  boolean
>;
export function reviewProviderDiagnostics(values: unknown[]): ReviewProviderDiagnostics {
  const flags: ReviewProviderDiagnostics = {
    reviewPairPresent: false, reviewPairMultiple: false, reviewPairDisagree: false,
    reviewPairBothFalse: false, reviewPairHasTrue: false, reviewPairBothSetters: false,
    reviewPairOnlyTrackSetter: false, reviewPairOnlyWantSetter: false, reviewPairNoSetters: false,
    reviewSetterOnlyTrack: false, reviewSetterOnlyWant: false, reviewSetterOnlyBoth: false,
    reviewExtraSetterOnly: false, reviewAnyTrackTrue: false, reviewAnyWantTrue: false,
    reviewProbeUnknown: false,
  };
  let first: [boolean, boolean] | undefined;
  for (const value of values) {
    if (!value || typeof value !== 'object') continue;
    try {
      const hasTrack = Object.hasOwn(value, 'trackChanges');
      const hasWant = Object.hasOwn(value, 'wantTrackChanges');
      const hasSetTrack = Object.hasOwn(value, 'setTrackChanges');
      const hasSetWant = Object.hasOwn(value, 'setWantTrackChanges');
      if (!hasTrack && !hasWant && !hasSetTrack && !hasSetWant) continue;
      const track = hasTrack ? Reflect.get(value, 'trackChanges') : undefined;
      const want = hasWant ? Reflect.get(value, 'wantTrackChanges') : undefined;
      const setTrack = hasSetTrack ? Reflect.get(value, 'setTrackChanges') : undefined;
      const setWant = hasSetWant ? Reflect.get(value, 'setWantTrackChanges') : undefined;
      if ((hasTrack && typeof track !== 'boolean') || (hasWant && typeof want !== 'boolean') ||
          (hasSetTrack && typeof setTrack !== 'function') || (hasSetWant && typeof setWant !== 'function'))
        flags.reviewProbeUnknown = true;
      if (track === true) flags.reviewAnyTrackTrue = true;
      if (want === true) flags.reviewAnyWantTrue = true;
      const trackSetter = typeof setTrack === 'function', wantSetter = typeof setWant === 'function';
      if (typeof track === 'boolean' && typeof want === 'boolean') {
        if (first) {
          flags.reviewPairMultiple = true;
          if (first[0] !== track || first[1] !== want) flags.reviewPairDisagree = true;
        } else first = [track, want];
        flags.reviewPairPresent = true;
        if (!track && !want) flags.reviewPairBothFalse = true;
        if (track || want) flags.reviewPairHasTrue = true;
        if (trackSetter && wantSetter) flags.reviewPairBothSetters = true;
        else if (trackSetter) flags.reviewPairOnlyTrackSetter = true;
        else if (wantSetter) flags.reviewPairOnlyWantSetter = true;
        else flags.reviewPairNoSetters = true;
      } else if (!hasTrack && !hasWant) {
        if (trackSetter && wantSetter) flags.reviewSetterOnlyBoth = true;
        else if (trackSetter) flags.reviewSetterOnlyTrack = true;
        else if (wantSetter) flags.reviewSetterOnlyWant = true;
      }
    } catch {
      flags.reviewProbeUnknown = true;
    }
  }
  flags.reviewExtraSetterOnly = flags.reviewPairPresent &&
    (flags.reviewSetterOnlyTrack || flags.reviewSetterOnlyWant || flags.reviewSetterOnlyBoth);
  return flags;
}

// Track-changes capability on a user-features provider has the same property
// name as the live editor state. Keep both live values from one provider.
export function reviewContextEvidence(values: unknown[], official: boolean): {
  trackChanges: boolean | null;
  wantTrackChanges: boolean | null;
  verified: boolean;
  conflict: boolean;
} {
  const missing = { trackChanges: null, wantTrackChanges: null, verified: false, conflict: false };
  const verified: [boolean, boolean][] = [], legacy: [boolean, boolean][] = [];
  try {
    // Some older third-party editors expose both live booleans and only the
    // intent setter. Accept exactly one such provider only when every observed
    // review value is inactive and no competing or unknown evidence exists.
    if (!official) {
      const d = reviewProviderDiagnostics(values);
      if (d.reviewPairPresent && !d.reviewPairMultiple && !d.reviewPairDisagree &&
          d.reviewPairBothFalse && !d.reviewPairHasTrue && d.reviewPairOnlyWantSetter &&
          !d.reviewPairBothSetters && !d.reviewPairOnlyTrackSetter && !d.reviewPairNoSetters &&
          !d.reviewExtraSetterOnly && !d.reviewAnyTrackTrue && !d.reviewAnyWantTrue && !d.reviewProbeUnknown) {
        let matches = 0, extraSetter = false;
        for (const value of values) {
          if (!value || typeof value !== 'object') continue;
          const hasTrack = Object.hasOwn(value, 'trackChanges');
          const hasWant = Object.hasOwn(value, 'wantTrackChanges');
          if (hasTrack && hasWant) {
            if (Reflect.get(value, 'trackChanges') !== false || Reflect.get(value, 'wantTrackChanges') !== false ||
                Reflect.has(value, 'setTrackChanges') || !Object.hasOwn(value, 'setWantTrackChanges') ||
                typeof Reflect.get(value, 'setWantTrackChanges') !== 'function') {
              extraSetter = true;
              break;
            }
            matches++;
          } else if (Reflect.has(value, 'setTrackChanges') || Reflect.has(value, 'setWantTrackChanges')) {
            extraSetter = true;
            break;
          }
        }
        if (matches === 1 && !extraSetter)
          return { trackChanges: false, wantTrackChanges: false, verified: false, conflict: false };
      }
    }
    for (const value of values) {
      if (!value || typeof value !== 'object') continue;
      const hasTrack = Object.hasOwn(value, 'trackChanges');
      const hasWant = Object.hasOwn(value, 'wantTrackChanges');
      const setTrack = Reflect.get(value, 'setTrackChanges');
      const setWant = Reflect.get(value, 'setWantTrackChanges');
      if (!official && ((Object.hasOwn(value, 'setTrackChanges') && setTrack === undefined) ||
          (Object.hasOwn(value, 'setWantTrackChanges') && setWant === undefined)))
        return { ...missing, conflict: true };
      const isCandidate = setTrack !== undefined || setWant !== undefined;
      if (!isCandidate && (!hasTrack || !hasWant)) continue;
      const track = hasTrack ? Reflect.get(value, 'trackChanges') : undefined;
      const want = hasWant ? Reflect.get(value, 'wantTrackChanges') : undefined;
      if (isCandidate && (typeof setTrack !== 'function' || typeof setWant !== 'function' ||
          typeof track !== 'boolean' || typeof want !== 'boolean'))
        return { ...missing, conflict: true };
      if (typeof track !== 'boolean' || typeof want !== 'boolean') continue;
      (isCandidate ? verified : legacy).push([track, want]);
    }
    const candidates = verified.length ? verified : official ? [] : legacy;
    const first = candidates[0];
    if (!first) return missing;
    if (candidates.some(([track, want]) => track !== first[0] || want !== first[1]))
      return { ...missing, conflict: true };
    return { trackChanges: first[0], wantTrackChanges: first[1], verified: verified.length > 0, conflict: false };
  } catch {
    return { ...missing, conflict: true };
  }
}

// Older deployments may expose no OT type at all. Preserve that distinction
// from a throwing probe, an unrecognized type, or contradictory evidence.
export function historyEvidence(model: unknown): { history: boolean | null; conflict: boolean } {
  if (!model || typeof model !== 'object') return { history: null, conflict: false };
  try {
    const method = Reflect.get(model, 'isHistoryOT');
    let reported: boolean | null = null;
    if (method !== undefined) {
      if (typeof method !== 'function') return { history: null, conflict: true };
      const value: unknown = Reflect.apply(method, model, []);
      if (typeof value !== 'boolean') return { history: null, conflict: true };
      reported = value;
    }
    const share = Reflect.get(model, 'shareDoc');
    const wrapper = Reflect.get(model, 'doc');
    const inner = wrapper && typeof wrapper === 'object' ? Reflect.get(wrapper, '_doc') : undefined;
    const types: unknown[] = [];
    for (const item of [share, inner]) {
      if (item == null) continue;
      if (typeof item !== 'object') return { history: null, conflict: true };
      const value: unknown = Reflect.get(item, 'otType');
      if (value !== undefined && value !== null) types.push(value);
    }
    if (types.some((type) => type !== 'history-ot' && type !== 'sharejs-text-ot'))
      return { history: null, conflict: true };
    const history = types.includes('history-ot'), sharejs = types.includes('sharejs-text-ot');
    if ((history && sharejs) || (reported === false && history) || (reported === true && sharejs))
      return { history: true, conflict: true };
    return { history: history ? true : sharejs ? false : reported, conflict: false };
  } catch {
    return { history: null, conflict: true };
  }
}
export function historySafe(evidence: { history: boolean | null; conflict: boolean }, official: boolean) {
  return !evidence.conflict && (evidence.history === false || (!official && evidence.history === null));
}
export function projectIdentitySafe(meta: boolean | null, context: boolean | null, official: boolean) {
  return meta !== false && context !== false && (!official || meta === true || context === true);
}
export function bufferedOpsEvidence(model: unknown): boolean | null {
  if (!model || typeof model !== 'object') return null;
  try {
    const method = Reflect.get(model, 'hasBufferedOps');
    if (method === undefined) return null;
    if (typeof method !== 'function') return true;
    const value: unknown = Reflect.apply(method, model, []);
    return typeof value === 'boolean' ? value : true;
  } catch {
    return true;
  }
}
export function bufferedOpsSafe(value: boolean | null, official: boolean) {
  return value === false || (!official && value === null);
}
export function diagnosticLines(flags: Partial<Flags>) {
  return Object.entries(groups)
    .map(
      ([label, keys]) =>
        label +
        '\n' +
        keys
          .map(
            (key) => key + ' = ' + (flags[key] === true ? 'true' : flags[key] === false ? 'false' : '缺失'),
          )
          .join('\n'),
    )
    .join('\n\n');
}
