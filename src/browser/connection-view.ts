import type { Scope } from './protocol';
import type { Diagnostic, Identity } from './session';
import type { NavigationSummary } from './navigation-log';

export const PANEL = 'overleaf-sync-panel';
export type WindowChoice = {
  id: string;
  port: number;
  label: string;
  scopes: readonly Scope[];
  manual: boolean;
  paused: boolean;
};
export type PanelState = {
  identity?: Identity | undefined;
  diagnostic?: Diagnostic | undefined;
  navigation?: NavigationSummary | undefined;
  status: string;
  tone: string;
  windows: WindowChoice[];
  window?: string | undefined;
  scope: Scope;
  confirming?: { id: string; sas: string } | undefined;
  connecting: boolean;
  connected: boolean;
  asked: boolean;
};
export type PanelCommand =
  | { kind: 'select'; window?: string; scope: Scope }
  | { kind: 'confirm'; id: string }
  | { kind: 'connect'; window: string }
  | { kind: 'discover' | 'cancel' | 'disconnect' | 'diagnose' };
