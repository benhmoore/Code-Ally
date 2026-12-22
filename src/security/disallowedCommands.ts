// Match dangerous command targets, not string prefixes. A substring check
// for `rm -rf /` also matches every absolute descendant such as /tmp/x,
// turning ordinary isolated-test cleanup into a false security failure.
const DISALLOWED: ReadonlyArray<{ label: string; pattern: RegExp }> = [
  { label: 'rm -rf /', pattern: /\brm\s+-rf\s+\/(?=$|[\s;&|])/ },
  { label: 'rm -rf /*', pattern: /\brm\s+-rf\s+\/\*(?=$|[\s;&|])/ },
  { label: 'mkfs', pattern: /\bmkfs(?:\.[a-z0-9_-]+)?\b/i },
  { label: 'dd if=/dev/zero', pattern: /\bdd\s+[^\n;&|]*\bif=\/dev\/zero\b/ },
  { label: ':(){:|:&};:', pattern: /:\(\)\{:\|:&\};:/ },
];

/** The catastrophic pattern a command contains, which no approval can allow. */
export function disallowedPattern(command: string): string | undefined {
  return DISALLOWED.find(({ pattern }) => pattern.test(command))?.label;
}
