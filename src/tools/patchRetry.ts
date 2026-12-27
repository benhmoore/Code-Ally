import { TextEditInputError } from './PreparedTextEditTool.js';

type Edit = { file_path: string; patch: string };

/** Replace whole hunks only. Never use line numbers as offsets into the source. */
export function correctHunks(edits: Edit[], corrections: unknown, limit: number): void {
  if (!Array.isArray(corrections) || !corrections.length)
    throw new TextEditInputError('Provide a nonempty corrections array or omit it.');
  const grouped = new Map<Edit, Map<number, string>>();
  let size = 0;
  for (const item of corrections) {
    if (!item || typeof item !== 'object' || Array.isArray(item) ||
        Object.keys(item).some(key => !['file_index', 'hunk_index', 'patch'].includes(key)) ||
        !Number.isSafeInteger(item.file_index) || !Number.isSafeInteger(item.hunk_index) ||
        item.hunk_index < 1 || typeof item.patch !== 'string')
      throw new TextEditInputError('Each correction needs one-based file_index and hunk_index and a patch.');
    const edit = edits[item.file_index - 1];
    if (!edit) throw new TextEditInputError('Unknown file_index in corrections.');
    size += item.patch.length;
    if (size > limit) throw new TextEditInputError('Corrections are too large.');
    const patch: string = item.patch.replace(/\r\n/g, '\n').replace(/\n$/, '');
    const [header, ...body] = patch.split('\n');
    const validHeader = /^@@\s+-\d+(?:,\d+)?\s+\+\d+(?:,\d+)?\s+@@.*$/.test(header!) ||
      /^@@(?:\s+(?!-\d).*?)?\s*$/.test(header!);
    if (!validHeader || !body.some(line => /^[+-]/.test(line)) ||
        body.some(line => !/^(?:[ +-]|\\ No newline at end of file$)/.test(line)) || /^--- .*\n\+\+\+ /m.test(patch))
      throw new TextEditInputError('Each correction must contain exactly one complete @@ hunk without file headers.');
    const replacements = grouped.get(edit) ?? new Map<number, string>();
    if (replacements.has(item.hunk_index)) throw new TextEditInputError('Duplicate hunk correction.');
    replacements.set(item.hunk_index, patch);
    grouped.set(edit, replacements);
  }
  for (const [edit, replacements] of grouped) {
    const parts = edit.patch.replace(/\r\n/g, '\n').split(/(?=^@@)/m);
    const prefix = parts[0]?.startsWith('@@') ? '' : parts.shift() ?? '';
    for (const [index, patch] of replacements) {
      if (index > parts.length) throw new TextEditInputError('Unknown hunk_index in corrections.');
      parts[index - 1] = patch + (index < parts.length || edit.patch.endsWith('\n') ? '\n' : '');
    }
    edit.patch = prefix + parts.join('');
  }
}
