import type { FunctionDefinition } from '../types/index.js';

/** Search defaults to the working directory only when the caller omitted
 * a scope. Silently ignoring misspelled constraints can broaden a query. */
export function validateSearchArguments(
  definition: FunctionDefinition,
  args: Record<string, unknown>,
  flags: readonly string[] = [],
) {
  const { name, parameters } = definition.function;
  const unknown = Object.keys(args).find(key =>
    !Object.hasOwn(parameters.properties, key) && key !== 'description' && !flags.includes(key));
  if (unknown === undefined) return null;
  return {
    valid: false as const,
    error_type: 'validation_error' as const,
    error: `Unknown ${name} argument "${unknown}". Use "path" for the search root.`,
    suggestion: `Supported arguments: ${Object.keys(parameters.properties).join(', ')}`,
  };
}
