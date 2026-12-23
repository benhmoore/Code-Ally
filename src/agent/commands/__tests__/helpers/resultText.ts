import type { CommandResult } from '../../CommandResult.js';

/** The words of a result, whichever way they are shown. */
export function resultText(result: CommandResult | undefined): string {
  switch (result?.kind) {
    case 'notice': return result.text;
    case 'report': return result.markdown;
    case 'error': return result.message;
    default: throw new Error(`Nothing to read in ${JSON.stringify(result)}`);
  }
}
