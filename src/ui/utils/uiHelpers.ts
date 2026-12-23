/**
 * UI Helper Functions
 *
 * Common UI patterns and utilities for consistent rendering across components.
 */

import { RULE } from '../theme/glyphs.js';

/** Fill the caller's available content width; padding belongs to the layout. */
export function createDivider(availableWidth: number): string {
  return RULE.repeat(Math.max(1, Math.floor(availableWidth)));
}

/**
 * Formats a name for display by converting kebab/snake case to Title Case
 *
 * Transforms names from their internal format (lowercase with hyphens/underscores)
 * to a human-readable format with proper capitalization. Works for both agent
 * names and tool names.
 *
 * @param name - The internal name (e.g., "math-expert", "sessions", "web-fetch")
 * @returns The formatted display name (e.g., "Math Expert", "Sessions", "Web Fetch")
 *
 * @example
 * ```typescript
 * formatDisplayName('math-expert');      // Returns: 'Math Expert'
 * formatDisplayName('sessions');          // Returns: 'Sessions'
 * formatDisplayName('web-fetch');        // Returns: 'Web Fetch'
 * ```
 */
export function formatDisplayName(name: string): string {
  return name
    .split(/[-_]/)  // Split by hyphens or underscores
    .map(word => word.charAt(0).toUpperCase() + word.slice(1).toLowerCase())  // Capitalize each word
    .join(' ');  // Join with spaces
}
