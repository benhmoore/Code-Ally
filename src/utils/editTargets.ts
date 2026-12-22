/** Which files a tool call edits, for every policy and display that needs to know. */
const FILE_EDIT_TOOLS: ReadonlySet<string> = new Set(['write', 'apply-patch', 'edit', 'format']);

export function isFileEditTool(toolName: string): boolean {
  return FILE_EDIT_TOOLS.has(toolName);
}

/** Paths exactly as the call names them, or none when the tool does not edit files. */
export function editTargets(toolName: string, args: Readonly<Record<string, unknown>> | undefined): string[] {
  if (!isFileEditTool(toolName) || !args) return [];
  const files = Array.isArray(args.files) ? args.files as Array<{ file_path?: unknown } | null> : [];
  const paths = toolName === 'format' && Array.isArray(args.file_paths) ? args.file_paths : [];
  return [args.file_path, ...files.map(file => file?.file_path), ...paths]
    .filter((value): value is string => typeof value === 'string' && value.trim().length > 0);
}
