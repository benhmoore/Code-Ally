/**
 * YAML frontmatter parsing utilities
 *
 * Provides functions for parsing YAML-style frontmatter from markdown files.
 * Used for skill and command metadata.
 */

/**
 * Parse YAML-style frontmatter from markdown content
 *
 * Supports:
 * - Simple key-value pairs (string, number, boolean)
 * - JSON arrays (e.g., tools: ["Read", "Write"], tags: ["code", "docs"])
 * - Boolean values (e.g., enabled: true, visible: false)
 * - Multiline strings using pipe syntax (key: |)
 * - Nested objects with 2-space indentation
 *
 * @param frontmatter - The frontmatter content (without --- delimiters)
 * @returns Parsed metadata object
 *
 * @example
 * ```typescript
 * const frontmatter = `
 * name: "My Skill"
 * tools: ["Read", "Write"]
 * tags: ["code", "docs"]
 * enabled: false
 * visible: true
 * requirements:
 *   require_tool_use: true
 *   max_retries: 2
 * `;
 * const metadata = parseFrontmatterYAML(frontmatter);
 * // { name: "My Skill", tools: ["Read", "Write"], tags: ["code", "docs"],
 * //   enabled: false, visible: true,
 * //   requirements: { require_tool_use: true, max_retries: 2 } }
 * ```
 */
/**
 * Strip surrounding quotes from a scalar value, unescaping standard sequences
 * (`\\`, `\"`, `\n`, `\r`, `\t`) inside double-quoted strings.
 *
 * Double-quoted values are parsed with JSON semantics (our serializer emits
 * JSON-compatible escapes) so they round-trip exactly; single-quoted and
 * unquoted values keep the original lenient quote-stripping behavior.
 */
function unquoteScalar(raw: string): string {
  const trimmed = raw.trim();
  if (trimmed.length >= 2 && trimmed.startsWith('"') && trimmed.endsWith('"')) {
    try {
      return JSON.parse(trimmed) as string;
    } catch {
      // Not valid JSON (e.g. an unterminated escape) — fall back to lenient strip
    }
  }
  return raw.replace(/^["']|["']$/g, '');
}

export function parseFrontmatterYAML(frontmatter: string): Record<string, any> {
  const metadata: Record<string, any> = {};

  // Parse YAML-style frontmatter
  const lines = frontmatter.split('\n');
  let i = 0;
  while (i < lines.length) {
    const line = lines[i];
    if (!line) {
      i++;
      continue;
    }

    const match = line.match(/^([\w-]+):\s*(.*)$/);

    if (match) {
      const key = match[1];
      const value = match[2];

      if (key && value !== undefined) {
        // Handle multiline strings (usage_guidelines: |)
        if (value.trim() === '|') {
          const multilineContent: string[] = [];
          i++;
          // Collect indented lines following the |
          while (i < lines.length) {
            const nextLine = lines[i];
            if (!nextLine || (!nextLine.startsWith('  ') && nextLine.trim() !== '')) {
              break;
            }
            // Remove the indentation (first 2 spaces)
            multilineContent.push(nextLine.replace(/^ {2}/, ''));
            i++;
          }
          metadata[key] = multilineContent.join('\n').trim();
          continue; // Don't increment i again, already done
        }
        // Handle JSON arrays (for tools, tags fields)
        else if (value.trim().startsWith('[')) {
          try {
            metadata[key] = JSON.parse(value);
          } catch {
            // If JSON parse fails, treat as string
            metadata[key] = value.replace(/^["']|["']$/g, '');
          }
        }
        // Handle boolean values (for enabled, visible fields)
        else if (value.trim() === 'true') {
          metadata[key] = true;
        }
        else if (value.trim() === 'false') {
          metadata[key] = false;
        }
        // Handle nested objects (requirements: or other future nested fields)
        else if (value.trim() === '' || value.trim() === ':') {
          // Check if the next indented lines are YAML array items (  - "value")
          // or nested key-value pairs (  key: value)
          const peekIdx = i + 1;
          const peekLine = peekIdx < lines.length ? lines[peekIdx] : '';
          const isArray = peekLine && /^\s+-\s+/.test(peekLine);

          if (isArray) {
            // YAML array syntax: collect "  - value" lines
            const arrayItems: any[] = [];
            i++;
            while (i < lines.length) {
              const nextLine = lines[i];
              if (!nextLine || (!nextLine.startsWith('  ') && nextLine.trim() !== '')) {
                break;
              }
              const itemMatch = nextLine.match(/^\s+-\s+(.+)$/);
              if (itemMatch && itemMatch[1]) {
                arrayItems.push(unquoteScalar(itemMatch[1]));
              }
              i++;
            }
            metadata[key] = arrayItems;
            continue;
          }

          // This is a nested object - collect indented key-value pairs
          const nestedObj: Record<string, any> = {};
          i++;
          while (i < lines.length) {
            const nextLine = lines[i];
            if (!nextLine || (!nextLine.startsWith('  ') && nextLine.trim() !== '')) {
              break;
            }
            // Parse nested key-value pair
            const nestedMatch = nextLine.match(/^ {2}([\w-]+):\s*(.*)$/);
            if (nestedMatch && nestedMatch[1] && nestedMatch[2] !== undefined) {
              const nestedKey = nestedMatch[1];
              const nestedValue = nestedMatch[2];
              // Parse nested value
              if (nestedValue.startsWith('[')) {
                try {
                  nestedObj[nestedKey] = JSON.parse(nestedValue);
                } catch {
                  nestedObj[nestedKey] = nestedValue.replace(/^["']|["']$/g, '');
                }
              } else if (nestedValue === 'true') {
                nestedObj[nestedKey] = true;
              } else if (nestedValue === 'false') {
                nestedObj[nestedKey] = false;
              } else if (nestedValue.trim() !== '' && !isNaN(Number(nestedValue))) {
                nestedObj[nestedKey] = Number(nestedValue);
              } else {
                nestedObj[nestedKey] = unquoteScalar(nestedValue);
              }
            }
            i++;
          }
          metadata[key] = nestedObj;
          continue;
        } else {
          // Remove quotes (unescaping double-quoted strings) from simple values
          const stripped = unquoteScalar(value);
          // Try to parse as number if it looks numeric (check for non-empty FIRST)
          if (stripped.trim() !== '' && !isNaN(Number(stripped))) {
            metadata[key] = Number(stripped);
          } else {
            metadata[key] = stripped;
          }
        }
      }
    }
    i++;
  }

  return metadata;
}

/**
 * Extract frontmatter and body from markdown content
 *
 * @param content - Full markdown content with frontmatter
 * @returns Object with frontmatter and body strings, or null if invalid format
 *
 * @example
 * ```typescript
 * const content = `---
 * name: "Skill"
 * ---
 * This is the body`;
 * const result = extractFrontmatter(content);
 * // { frontmatter: 'name: "Skill"', body: 'This is the body' }
 * ```
 */
export function extractFrontmatter(
  content: string
): { frontmatter: string; body: string } | null {
  const frontmatterMatch = content.match(/^---\n([\s\S]+?)\n---\n([\s\S]+)$/);

  if (!frontmatterMatch) {
    return null;
  }

  const frontmatter = frontmatterMatch[1];
  const body = frontmatterMatch[2];

  if (!frontmatter || !body) {
    return null;
  }

  return { frontmatter, body };
}
