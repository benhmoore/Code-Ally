import type { ToolCapability } from '../tools/ToolCapability.js';

/** Host-owned invocation effects and paths, derived from the tool's declared schema. */
export interface ToolPermissionMetadata {
  capabilities: readonly ToolCapability[];
  /** Set by the host only for the two built-in web readers. */
  webReader?: 'web-search' | 'web-fetch';
  localPaths: readonly string[];
  /** The invocation only stops work the calling agent started, per the owning service. */
  ownWork?: boolean;
}
