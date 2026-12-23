/** Requested permission policy. */
export const PERMISSION_MODES = ['manual', 'auto', 'allow-all'] as const;
export type PermissionMode = (typeof PERMISSION_MODES)[number];

export const PERMISSION_MODE_LABELS: Readonly<Record<PermissionMode, string>> = {
  manual: 'Manual',
  auto: 'Auto',
  'allow-all': 'Allow-all',
};
