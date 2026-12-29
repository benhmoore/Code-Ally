/**
 * Tests for patchApplier - applying unified diffs forward and reverse
 */

import { describe, it, expect } from 'vitest';
import { applyModelPatch, applyUnifiedDiff, simulatePatchApplication } from '../patchApplier.js';
import { createUnifiedDiff } from '../diffUtils.js';

describe('patchApplier', () => {
describe('applyModelPatch', () => {
  it('says how a hunk line must start when one has no marker', () => {
    const result = applyModelPatch('@@\n-one\n+ONE\n two\nclass Three:\n', 'one\ntwo\nclass Three:\n');
    expect(result.error).toMatch(/invalid line class Three:.*Start every line of a hunk with a space/);
  });

  it('applies adjacent ordered hunks without duplicating source', () => {
    const result = applyModelPatch(
      '@@ -1,1 +1,2 @@\n-first\n+FIRST\n+INSERTED\n@@ -2,1 +3,1 @@\n-second\n+SECOND',
      'first\nsecond\nthird\n',
    );
    expect(result.success).toBe(true);
    expect(result.content).toBe('FIRST\nINSERTED\nSECOND\nthird\n');
    expect(result.editRanges).toEqual([
      { oldStart: 1, oldEnd: 1, newStart: 1, newEnd: 2 },
      { oldStart: 2, oldEnd: 2, newStart: 3, newEnd: 3 },
    ]);
  });

  it('rejects multiple context-free insertion hunks into an empty file', () => {
    const result = applyModelPatch('@@ -0,0 +1,1 @@\n+first\n@@ -0,0 +2,1 @@\n+second', '');
    expect(result.success).toBe(false);
    expect(result.error).toContain('one combined hunk');
  });

  it('applies hunks written in any order', () => {
    const result = applyModelPatch(
      '@@ -3,2 +3,2 @@\n third anchor\n-fourth line\n+FOURTH\n@@\n first anchor\n-second line\n+SECOND\n+added',
      'first anchor\nsecond line\nthird anchor\nfourth line\n',
    );
    expect(result.success, result.error).toBe(true);
    expect(result.content).toBe('first anchor\nSECOND\nadded\nthird anchor\nFOURTH\n');
    expect(result.editRanges).toEqual([
      { oldStart: 1, oldEnd: 2, newStart: 1, newEnd: 3 },
      { oldStart: 3, oldEnd: 4, newStart: 4, newEnd: 5 },
    ]);
  });

  it.each([
    '@@ -1,3 +1,3 @@\n first anchor\n-second line\n+SECOND\n third anchor\n@@ -3,2 +3,2 @@\n third anchor\n-fourth line\n+FOURTH',
    '@@ -3,2 +3,2 @@\n third anchor\n-fourth line\n+FOURTH\n@@ -1,3 +1,3 @@\n first anchor\n-second line\n+SECOND\n third anchor',
  ])('rejects overlapping source ranges before applying a patch', patch => {
    const result = applyModelPatch(patch, 'first anchor\nsecond line\nthird anchor\nfourth line\n');
    expect(result.success).toBe(false);
    expect(result.content).toBeUndefined();
    expect(result.error).toContain('Hunks 1 and 2 both cover original line 3.');
  });

  it('locates bare @@ hunks by unique context and derives their counts', () => {
    const result = applyModelPatch(
      '@@\n alpha\n-old\n+new\n+added\n@@ function tail() {\n omega\n-last\n+LAST',
      'intro\nalpha\nold\nmiddle\nomega\nlast\n',
    );

    expect(result.success).toBe(true);
    expect(result.content).toBe('intro\nalpha\nnew\nadded\nmiddle\nomega\nLAST\n');
    expect(result.editRanges).toEqual([
      { oldStart: 2, oldEnd: 3, newStart: 2, newEnd: 4 },
      { oldStart: 5, oldEnd: 6, newStart: 6, newEnd: 7 },
    ]);
  });

  it('refuses a bare @@ hunk whose context matches several locations', () => {
    // The placeholder start of a bare header must not pick the first match.
    const result = applyModelPatch('@@\n-dup\n+changed', 'dup\nother\ndup\n');

    expect(result.success).toBe(false);
    expect(result.content).toBeUndefined();
    expect(result.error).toContain('match 2 locations');
    expect(result.error).toContain('bare @@ header has no line number');
  });

  it('still explains the required header when a patch has no hunks at all', () => {
    const result = applyModelPatch('-old\n+new', 'old\n');

    expect(result.success).toBe(false);
    expect(result.error).toContain('@@ -12,3 +12,4 @@');
  });

  it('reports surviving unique anchors when a hunk context is stale', () => {
    const source = [
      'export function buildAtlas() {',
      '  const canvas = document.createElement("canvas");',
      '  return canvas;',
      '}',
    ].join('\n');
    const result = applyModelPatch(
      '@@ -90,3 +90,3 @@\n export function buildAtlas() {\n-  stale line\n+  replacement\n   return canvas;',
      source
    );

    expect(result.success).toBe(false);
    expect(result.error).toContain('current file lines 1, 3');
    expect(result.error).toContain('Current lines 1-4:\n1\texport function buildAtlas() {\n2\t  const canvas');
  });

  it('quotes the current region when a skipped blank line makes the anchors disagree', () => {
    const result = applyModelPatch(
      '@@\n first unique anchor\n second unique anchor\n-old closing line\n+new closing line',
      'first unique anchor\n\nsecond unique anchor\nold closing line\n',
    );
    expect(result.success).toBe(false);
    expect(result.error).toContain('2\t\n3\tsecond unique anchor\n4\told closing line');
    expect(result.error).not.toContain('Re-read');
  });

  it('shows literal whitespace differences without accepting an inexact patch', () => {
    const source = 'function example() {\n  return "  - ";\n}\n';
    const result = applyModelPatch(
      '@@ -1,3 +1,3 @@\n function example() {\n-  return "    - ";\n+  return "changed";\n }', source,
    );
    expect(result.success).toBe(false);
    expect(result.content).toBeUndefined();
    expect(result.error).toContain('candidate file line 2, column 13');
    expect(result.error).toContain(`patch expects ${JSON.stringify('  return "    - ";')}`);
    expect(result.error).toContain(`file contains ${JSON.stringify('  return "  - ";')}`);
  });

  it('does not guess a mismatch position when unique anchors disagree', () => {
    const result = applyModelPatch(
      '@@ -1,3 +1,3 @@\n first unique anchor\n-missing old content\n+replacement\n last unique anchor',
      'first unique anchor\ninserted\nactual content\nlast unique anchor\n',
    );
    expect(result.success).toBe(false);
    expect(result.error).not.toContain('candidate file line');
  });

  it('bounds mismatch excerpts around the differing Unicode character', () => {
    const prefix = '😀'.repeat(500);
    const result = applyModelPatch(
      `@@ -1,2 +1,2 @@\n unique anchor line\n-${prefix}expected\n+replacement`,
      `unique anchor line\n${prefix}actual\n`,
    );
    expect(result.success).toBe(false);
    expect(result.error).toContain('column 501');
    expect(result.error!.length).toBeLessThan(1200);
    expect(result.error).toContain('expected');
    expect(result.error).toContain('actual');
  });

    it('applies headerless unified hunks and reports their actual source ranges', () => {
      const result = applyModelPatch(
        '@@ -1,3 +1,3 @@\n alpha\n-beta\n+BETA\n gamma',
        'alpha\nbeta\ngamma\n'
      );

      expect(result).toMatchObject({
        success: true,
        content: 'alpha\nBETA\ngamma\n',
        readRanges: [{ start: 1, end: 3 }],
        editRanges: [{ oldStart: 1, oldEnd: 3, newStart: 1, newEnd: 3 }],
        hunkCount: 1,
      });
    });

    it('locates uniquely matching context when a hunk line hint has drifted', () => {
      const result = applyModelPatch(
        '@@ -1,2 +1,2 @@\n target\n-old\n+new',
        'prefix\nprefix2\ntarget\nold\n'
      );

      expect(result.success).toBe(true);
      expect(result.content).toBe('prefix\nprefix2\ntarget\nnew\n');
      expect(result.readRanges).toEqual([{ start: 3, end: 4 }]);
    });

    it('rejects a consistent indentation drift rather than translating additions', () => {
      const result = applyModelPatch(
        '@@ -40,1 +40,2 @@\n-            block = 11;\n+            block = 10;\n+            frozen = true;',
        'function generate() {\n             if (snowy) {\n             block = 11;\n}\n'
      );

      expect(result.success).toBe(false);
      expect(result.content).toBeUndefined();
    });

    it('preserves authored indentation when whitespace is the intended change', () => {
      const result = applyModelPatch(
        '@@ -2,1 +2,1 @@\n-     """doc"""\n+    """doc"""',
        'class Parser:\n     """doc"""\n'
      );

      expect(result.success).toBe(true);
      expect(result.content).toBe('class Parser:\n    """doc"""\n');
      expect(result.readRanges).toEqual([{ start: 2, end: 2 }]);
    });

    it('rejects whitespace-only matching when indentation drift is inconsistent', () => {
      const result = applyModelPatch(
        '@@ -1,2 +1,2 @@\n one\n-  two\n+  changed',
        ' one\n    two\n'
      );

      expect(result.success).toBe(false);
      expect(result.error).toContain('original lines were not found');
    });

    it('derives hunk counts from the body when the model miscounts them', () => {
      const result = applyModelPatch(
        '@@ -8,7 +8,7 @@\n const ATLAS_ROWS = 3;\n\n-function createTextureAtlas() {\n+export function createTextureAtlas() {\n const canvas = document.createElement(\'canvas\');\n canvas.width = 256;',
        'prefix\nconst ATLAS_ROWS = 3;\n\nfunction createTextureAtlas() {\nconst canvas = document.createElement(\'canvas\');\ncanvas.width = 256;\n'
      );

      expect(result.success).toBe(true);
      expect(result.content).toContain('export function createTextureAtlas()');
      expect(result.readRanges).toEqual([{ start: 2, end: 6 }]);
    });

    it('rejects inexact context even when removals match exactly', () => {
      const result = applyModelPatch(
        '@@ -182,2 +182,1 @@\n    const { signature: _sig, ...rest } = record;\n-    void _sig;\n    return canonicalStringify(rest);',
        [
          '  private signingPayload(record: LeaseRecord): string {',
          '    const { signature: _sig, ...rest } = record;',
          '    void _sig;',
          '    return canonicalStringify(rest);',
          '  }',
          '',
        ].join('\n')
      );

      expect(result.success).toBe(false);
      expect(result.content).toBeUndefined();
    });

    it.each([
      ['  old', ' old'],
      ['old  ', 'old '],
      ['\told', ' old'],
    ])('does not reinterpret literal whitespace in %j', (source, authored) => {
      const result = applyModelPatch(
        `@@ -2,1 +2,1 @@\n-${authored}\n+ new`,
        `payload = """\n${source}\n"""\n`,
      );
      expect(result.success).toBe(false);
      expect(result.content).toBeUndefined();
      expect(result.readRanges).toBeUndefined();
    });

    it('rejects partially encoded quote escapes instead of guessing at source text', () => {
      const result = applyModelPatch(
        '@@ -1,2 +1,2 @@\n-parser.add_argument(\\"--strict\\")\n-print(\\"old\\")\n+parser.add_argument(\\"--strict\\", required=True)\n+print(\\"new\\")',
        'parser.add_argument("--strict")\nprint("old")\n'
      );

      expect(result.success).toBe(false);
      expect(result.error).toContain('original lines were not found');
    });

    it('preserves intentional escaped quotes when the exact patch matches', () => {
      const result = applyModelPatch(
        String.raw`@@ -1,1 +1,1 @@
-const quoted = '\"old\"';
+const quoted = '\"new\"';`,
        String.raw`const quoted = '\"old\"';` + '\n'
      );

      expect(result.success).toBe(true);
      expect(result.content).toBe(String.raw`const quoted = '\"new\"';` + '\n');
    });

    it('repairs a completely double-encoded single-line patch argument', () => {
      const result = applyModelPatch(
        String.raw`@@ -1,2 +1,2 @@\n fn example() {\n-    let value = b\"old\";\n+    let value = b\"new\";`,
        'fn example() {\n    let value = b"old";\n}\n'
      );

      expect(result.success).toBe(true);
      expect(result.content).toBe('fn example() {\n    let value = b"new";\n}\n');
    });

    it('does not decode escaped newline literals in a normally multiline patch', () => {
      const result = applyModelPatch(
        String.raw`@@ -1,1 +1,1 @@
-const value = "old\ntext";
+const value = "new\ntext";`,
        String.raw`const value = "old\ntext";` + '\n'
      );

      expect(result.success).toBe(true);
      expect(result.content).toBe(String.raw`const value = "new\ntext";` + '\n');
    });

    it('rejects escaped separators inside a multiline patch as ambiguous', () => {
      const result = applyModelPatch(
        String.raw`@@ -2,1 +2,2 @@
-                Record::Nack { .. } => {}\n+                Record::Nack { .. } => {}\n+                Record::Lease { .. } => {}`,
        'start\n                Record::Nack { .. } => {}\nend\n'
      );

      expect(result.success).toBe(false);
    });

    it('preserves escaped newline-like text when physical lines satisfy the hunk counts', () => {
      const result = applyModelPatch(
        String.raw`@@ -1,1 +1,1 @@
-const value = "old";
+const value = "new\n+literal";`,
        'const value = "old";\n'
      );

      expect(result.success).toBe(true);
      expect(result.content).toBe(String.raw`const value = "new\n+literal";` + '\n');
    });

    it('rejects mixed partial encodings instead of composing heuristic repairs', () => {
      const result = applyModelPatch(
        String.raw`@@ -2,9 +2,7 @@
-        let _file = OpenOptions::new().open(\".lock\")?;\n+        let file = OpenOptions::new().open(\".lock\")?;\n\n-        // obsolete\n         acquire(file)`,
        'start\n        let _file = OpenOptions::new().open(".lock")?;\n\n        // obsolete\n        acquire(file)\nend\n'
      );

      expect(result.success).toBe(false);
    });

    it('never turns an intended escaped addition into diff structure', () => {
      const result = applyModelPatch(
        String.raw`@@ -1,2 +1,3 @@
-const a = "old";\n+const a = "new";
 const b = "x";
+const c = "intent\n+literal";`,
        'const a = "old";\nconst b = "x";\n'
      );

      expect(result.success).toBe(false);
    });

    it('keeps an intentional escaped separator in an addition despite wrong authored counts', () => {
      const result = applyModelPatch(
        String.raw`@@ -1,8 +1,9 @@
-const value = "old";
+const value = "new\n+literal";`,
        'const value = "old";\n'
      );

      expect(result.success).toBe(true);
      expect(result.content).toBe(String.raw`const value = "new\n+literal";` + '\n');
    });

    it('rejects ambiguous context unless the hunk line hint identifies a match', () => {
      const ambiguous = applyModelPatch(
        '@@ -2,1 +2,1 @@\n-same\n+changed',
        'same\nother\nsame\n'
      );
      expect(ambiguous.success).toBe(false);
      expect(ambiguous.error).toContain('match 2 locations');

      const disambiguated = applyModelPatch(
        '@@ -3,1 +3,1 @@\n-same\n+changed',
        'same\nother\nsame\n'
      );
      expect(disambiguated.success).toBe(true);
      expect(disambiguated.content).toBe('same\nother\nchanged\n');
    });

    it('rejects context-free insertion into a non-empty file', () => {
      const result = applyModelPatch('@@ -1,0 +1,1 @@\n+surprise', 'existing\n');
      expect(result.success).toBe(false);
      expect(result.error).toContain('no original-file context');
    });

    it('rejects creation, deletion, multiple file patches, and no-op patches', () => {
      expect(applyModelPatch(
        '--- /dev/null\n+++ b/new.txt\n@@ -0,0 +1,1 @@\n+new',
        ''
      ).success).toBe(false);
      expect(applyModelPatch(
        '--- a/a\n+++ b/a\n@@ -1,1 +1,1 @@\n-a\n+A\n--- a/b\n+++ b/b\n@@ -1,1 +1,1 @@\n-b\n+B',
        'a\n'
      ).success).toBe(false);
      expect(applyModelPatch('@@ -1,1 +1,1 @@\n same', 'same\n').error).toContain('no changes');
    });
  });

  describe('applyUnifiedDiff - forward', () => {
    it('should apply a simple diff forward', () => {
      const original = 'Hello\nWorld\n';
      const modified = 'Hello\nCodeAlly\n';
      const diff = createUnifiedDiff(original, modified, '/test/file.txt');

      const result = applyUnifiedDiff(diff, original, false);

      expect(result.success).toBe(true);
      expect(result.content).toBe(modified);
      expect(result.error).toBeUndefined();
    });

    it('should apply diff for file creation', () => {
      const original = '';
      const modified = 'New content\n';
      const diff = createUnifiedDiff(original, modified, '/test/new.txt');

      const result = applyUnifiedDiff(diff, original, false);

      expect(result.success).toBe(true);
      expect(result.content).toBe(modified);
    });

    it('should apply diff for file deletion', () => {
      const original = 'Old content\n';
      const modified = '';
      const diff = createUnifiedDiff(original, modified, '/test/deleted.txt');

      const result = applyUnifiedDiff(diff, original, false);

      expect(result.success).toBe(true);
      expect(result.content).toBe(modified);
    });

    it('should handle multiline changes', () => {
      const original = 'Line1\nLine2\nLine3\nLine4\nLine5\n';
      const modified = 'Line1\nModified2\nModified3\nLine4\nLine5\n';
      const diff = createUnifiedDiff(original, modified, '/test/multi.txt');

      const result = applyUnifiedDiff(diff, original, false);

      expect(result.success).toBe(true);
      expect(result.content).toBe(modified);
    });

    it('should handle additions at the beginning', () => {
      const original = 'Line2\nLine3\n';
      const modified = 'Line1\nLine2\nLine3\n';
      const diff = createUnifiedDiff(original, modified, '/test/prepend.txt');

      const result = applyUnifiedDiff(diff, original, false);

      expect(result.success).toBe(true);
      expect(result.content).toBe(modified);
    });

    it('should handle additions at the end', () => {
      const original = 'Line1\nLine2\n';
      const modified = 'Line1\nLine2\nLine3\n';
      const diff = createUnifiedDiff(original, modified, '/test/append.txt');

      const result = applyUnifiedDiff(diff, original, false);

      expect(result.success).toBe(true);
      expect(result.content).toBe(modified);
    });

    it('should fail on invalid diff', () => {
      const original = 'Hello\n';
      const invalidDiff = 'Not a valid diff';

      const result = applyUnifiedDiff(invalidDiff, original, false);

      expect(result.success).toBe(false);
      expect(result.error).toContain('Failed to parse');
    });

    it('should fail when current content does not match diff expectations', () => {
      const original = 'Hello\nWorld\n';
      const modified = 'Hello\nCodeAlly\n';
      const diff = createUnifiedDiff(original, modified, '/test/file.txt');

      // Try to apply to different content
      const wrongContent = 'Different\nContent\n';
      const result = applyUnifiedDiff(diff, wrongContent, false);

      expect(result.success).toBe(false);
      expect(result.error).toContain('Failed to apply patch');
    });
  });

  describe('applyUnifiedDiff - reverse', () => {
    it('should apply a simple diff in reverse', () => {
      const original = 'Hello\nWorld\n';
      const modified = 'Hello\nCodeAlly\n';
      const diff = createUnifiedDiff(original, modified, '/test/file.txt');

      // Apply in reverse to modified content should give original
      const result = applyUnifiedDiff(diff, modified, true);

      expect(result.success).toBe(true);
      expect(result.content).toBe(original);
    });

    it('should reverse file creation (deletion)', () => {
      const original = '';
      const modified = 'New content\n';
      const diff = createUnifiedDiff(original, modified, '/test/new.txt');

      const result = applyUnifiedDiff(diff, modified, true);

      expect(result.success).toBe(true);
      expect(result.content).toBe(original);
    });

    it('should reverse file deletion (creation)', () => {
      const original = 'Old content\n';
      const modified = '';
      const diff = createUnifiedDiff(original, modified, '/test/deleted.txt');

      const result = applyUnifiedDiff(diff, modified, true);

      expect(result.success).toBe(true);
      expect(result.content).toBe(original);
    });

    it('should reverse multiline changes', () => {
      const original = 'Line1\nLine2\nLine3\n';
      const modified = 'Line1\nModified\nLine3\n';
      const diff = createUnifiedDiff(original, modified, '/test/multi.txt');

      const result = applyUnifiedDiff(diff, modified, true);

      expect(result.success).toBe(true);
      expect(result.content).toBe(original);
    });

    it('should fail reverse when content does not match', () => {
      const original = 'Hello\nWorld\n';
      const modified = 'Hello\nCodeAlly\n';
      const diff = createUnifiedDiff(original, modified, '/test/file.txt');

      const wrongContent = 'Different\nContent\n';
      const result = applyUnifiedDiff(diff, wrongContent, true);

      expect(result.success).toBe(false);
      expect(result.error).toBeDefined();
    });
  });

  describe('simulatePatchApplication', () => {
    it('should simulate forward application without side effects', () => {
      const original = 'Hello\nWorld\n';
      const modified = 'Hello\nCodeAlly\n';
      const diff = createUnifiedDiff(original, modified, '/test/file.txt');

      const result = simulatePatchApplication(diff, original, false);

      expect(result).toBe(modified);
    });

    it('should simulate reverse application without side effects', () => {
      const original = 'Hello\nWorld\n';
      const modified = 'Hello\nCodeAlly\n';
      const diff = createUnifiedDiff(original, modified, '/test/file.txt');

      const result = simulatePatchApplication(diff, modified, true);

      expect(result).toBe(original);
    });

    it('should return null on simulation failure', () => {
      const original = 'Hello\nWorld\n';
      const modified = 'Hello\nCodeAlly\n';
      const diff = createUnifiedDiff(original, modified, '/test/file.txt');

      const wrongContent = 'Different\nContent\n';
      const result = simulatePatchApplication(diff, wrongContent, false);

      expect(result).toBeNull();
    });

    it('should not modify original content', () => {
      const original = 'Hello\nWorld\n';
      const modified = 'Hello\nCodeAlly\n';
      const diff = createUnifiedDiff(original, modified, '/test/file.txt');

      const originalCopy = original;
      simulatePatchApplication(diff, original, false);

      // Original should be unchanged
      expect(original).toBe(originalCopy);
    });
  });

  describe('round-trip application', () => {
    it('should apply forward then reverse to get original', () => {
      const original = 'Line1\nLine2\nLine3\n';
      const modified = 'Line1\nModified\nLine3\n';
      const diff = createUnifiedDiff(original, modified, '/test/file.txt');

      // Forward application
      const forward = applyUnifiedDiff(diff, original, false);
      expect(forward.success).toBe(true);
      expect(forward.content).toBe(modified);

      // Reverse application
      const reverse = applyUnifiedDiff(diff, forward.content!, true);
      expect(reverse.success).toBe(true);
      expect(reverse.content).toBe(original);
    });

    it('should handle complex multiline round-trip', () => {
      const original = `function test() {
  console.log('Hello');
  return true;
}
`;
      const modified = `function test() {
  console.log('World');
  console.log('Extra line');
  return true;
}
`;
      const diff = createUnifiedDiff(original, modified, '/test/code.js');

      const forward = applyUnifiedDiff(diff, original, false);
      expect(forward.success).toBe(true);

      const reverse = applyUnifiedDiff(diff, forward.content!, true);
      expect(reverse.success).toBe(true);
      expect(reverse.content).toBe(original);
    });

    it('should handle empty file round-trip', () => {
      const original = '';
      const modified = 'New content\n';
      const diff = createUnifiedDiff(original, modified, '/test/new.txt');

      const forward = applyUnifiedDiff(diff, original, false);
      expect(forward.success).toBe(true);

      const reverse = applyUnifiedDiff(diff, forward.content!, true);
      expect(reverse.success).toBe(true);
      expect(reverse.content).toBe(original);
    });
  });

  describe('edge cases', () => {
    it('should handle very large content', () => {
      const original = 'Line\n'.repeat(10000);
      const modified = 'Line\n'.repeat(5000) + 'Modified\n' + 'Line\n'.repeat(4999);
      const diff = createUnifiedDiff(original, modified, '/test/large.txt');

      const result = applyUnifiedDiff(diff, original, false);

      expect(result.success).toBe(true);
      expect(result.content).toBe(modified);
    });

    it('should handle unicode characters', () => {
      const original = 'Hello 世界\n';
      const modified = 'Hello 🌍\n';
      const diff = createUnifiedDiff(original, modified, '/test/unicode.txt');

      const result = applyUnifiedDiff(diff, original, false);

      expect(result.success).toBe(true);
      expect(result.content).toBe(modified);
    });

    it('should handle special characters', () => {
      const original = 'Hello $world\nTest @here\n';
      const modified = 'Hello $world\nTest @there!\n';
      const diff = createUnifiedDiff(original, modified, '/test/special.txt');

      const result = applyUnifiedDiff(diff, original, false);

      expect(result.success).toBe(true);
      expect(result.content).toBe(modified);
    });

    it('should handle trailing newline differences', () => {
      const original = 'Line1\nLine2';
      const modified = 'Line1\nLine2\n';
      const diff = createUnifiedDiff(original, modified, '/test/trailing.txt');

      const result = applyUnifiedDiff(diff, original, false);

      expect(result.success).toBe(true);
      // diffUtils normalizes by adding newlines
      expect(result.content).toBe(modified);
    });

    it('should handle empty lines', () => {
      const original = 'Line1\n\nLine3\n';
      const modified = 'Line1\nLine2\nLine3\n';
      const diff = createUnifiedDiff(original, modified, '/test/empty.txt');

      const result = applyUnifiedDiff(diff, original, false);

      expect(result.success).toBe(true);
      expect(result.content).toBe(modified);
    });
  });
});
