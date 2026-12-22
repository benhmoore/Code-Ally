/**
 * GrepTool - Search file contents using regex patterns
 *
 * Provides pattern-based search across files with filtering,
 * context lines, line numbering, and multiple output modes.
 */

import { consumeAutoGrepRead } from '../security/GrepReadBoundary.js';
import { BaseTool } from './BaseTool.js';
import { ToolCapability } from './ToolCapability.js';
import { ToolExecutionContext, ToolResult, FunctionDefinition } from '../types/index.js';
import { ActivityStream } from '../services/ActivityStream.js';
import { resolvePath } from '../utils/pathUtils.js';
import { validateExists } from '../utils/pathValidator.js';
import { formatError } from '../utils/errorUtils.js';
import { TOOL_LIMITS, TOOL_OUTPUT_ESTIMATES } from '../config/toolDefaults.js';
import { rgPath } from '@vscode/ripgrep';
import { spawn } from 'child_process';
import { CONTEXT_SIZES, TOKEN_MANAGEMENT } from '../config/constants.js';
import { groupByFile, parseRipgrepJson, pathFromCwd, type GrepFileMatches } from './grepResults.js';

type OutputMode = 'files_with_matches' | 'content' | 'count';

interface FileCount {
  file: string;
  count: number;
}

export class GrepTool extends BaseTool {
  readonly name = 'grep';
  readonly displayName = 'Search';
  readonly description =
    'Search files with a Rust regex. Returns matching file paths by default; use output_mode=content for matching lines.';
  readonly capabilities = [ToolCapability.FsRead] as const;
  readonly isExploratoryTool = true;
  readonly usageGuidance = `**When to use grep:**
Locate patterns across files. Modes: files_with_matches (default), content (with context), count.
Content lines are prefixed "12:" for a match and "13-" for context.`;

  private static readonly MAX_RESULTS = TOOL_LIMITS.MAX_SEARCH_RESULTS;
  private static readonly MAX_FILE_SIZE = TOOL_LIMITS.MAX_FILE_SIZE;
  private static readonly MAX_CONTEXT_LINES = TOOL_LIMITS.MAX_CONTEXT_LINES;

  constructor(activityStream: ActivityStream) {
    super(activityStream);
  }

  /**
   * Validate GrepTool arguments
   */
  validateArgs(
    args: Record<string, unknown>
  ): { valid: boolean; error?: string; error_type?: string; suggestion?: string } | null {
    // Note: Regex pattern validation is deferred to ripgrep execution
    // since JS RegExp and Rust regex have different syntax rules.
    // Invalid patterns will be caught and reported by ripgrep.

    // Validate context line parameters
    const contextParams = [
      ['after_context', '-A'],
      ['before_context', '-B'],
      ['context', '-C'],
    ] as const;
    for (const [param, legacyParam] of contextParams) {
      const raw = args[param] ?? args[legacyParam];
      if (raw !== undefined && raw !== null) {
        const value = Number(raw);
        if (isNaN(value) || value < 0) {
          return {
            valid: false,
            error: `${param} must be a non-negative number`,
            error_type: 'validation_error',
            suggestion: `Example: ${param}=3 (show 3 context lines)`,
          };
        }
      }
    }

    return null;
  }

  /**
   * Provide custom function definition
   */
  getFunctionDefinition(): FunctionDefinition {
    return {
      type: 'function',
      function: {
        name: this.name,
        description: this.description,
        parameters: {
          type: 'object',
          properties: {
            pattern: {
              type: 'string',
              description: 'Regex pattern to search (Rust regex syntax, compatible with most PCRE patterns)',
            },
            path: {
              type: 'string',
              format: 'local-path',
              description: 'File or directory to search (default: cwd)',
            },
            glob: {
              type: 'string',
              description: 'Glob pattern to filter files (e.g. "*.js")',
            },
            type: {
              type: 'string',
              description: 'Ripgrep file type, e.g. ts, js, py, rust, or go.',
            },
            case_insensitive: {
              type: 'boolean',
              description: 'Case insensitive search',
            },
            output_mode: {
              type: 'string',
              enum: ['files_with_matches', 'content', 'count'],
              description: 'Result shape (default: files_with_matches)',
            },
            after_context: {
              type: 'number',
              description: `Lines after match (content mode only, capped at ${GrepTool.MAX_CONTEXT_LINES})`,
            },
            before_context: {
              type: 'number',
              description: `Lines before match (content mode only, capped at ${GrepTool.MAX_CONTEXT_LINES})`,
            },
            context: {
              type: 'number',
              description: `Lines before+after match (content mode only, capped at ${GrepTool.MAX_CONTEXT_LINES})`,
            },
            multiline: {
              type: 'boolean',
              description: 'Enable multiline mode where . matches newlines',
            },
            pcre2: {
              type: 'boolean',
              description: 'Enable PCRE2 engine for backreferences and lookahead/lookbehind',
            },
            max_results: {
              type: 'integer',
              description: `Max matches in content mode, otherwise max files (default: ${GrepTool.MAX_RESULTS})`,
            },
          },
          required: ['pattern'],
        },
      },
    };
  }

  protected async executeImpl(
    args: any,
    _toolCallId?: string,
    _isUserInitiated?: boolean,
    _isContextFile?: boolean,
    executionContext?: ToolExecutionContext
  ): Promise<ToolResult> {
    // Capture parameters
    this.captureParams(args);

    // Extract and validate parameters
    const pattern = args.pattern as string;
    const searchPath = (args.path as string) || '.';
    const fileType = args.type as string | undefined;
    const filePattern = args.glob as string | undefined;
    const caseInsensitive = Boolean(args.case_insensitive ?? args['-i']);
    const multiline = Boolean(args.multiline);
    const pcre2 = Boolean(args.pcre2);
    const outputMode = (args.output_mode as OutputMode) || 'files_with_matches';

    const linesAfter = Math.min(Math.max(0, Number(args.after_context ?? args['-A']) || 0), GrepTool.MAX_CONTEXT_LINES);
    const linesBefore = Math.min(
      Math.max(0, Number(args.before_context ?? args['-B']) || 0),
      GrepTool.MAX_CONTEXT_LINES
    );
    const linesContext = Math.min(Math.max(0, Number(args.context ?? args['-C']) || 0), GrepTool.MAX_CONTEXT_LINES);

    // If -C is provided, it overrides -A and -B
    const contextAfter = linesContext > 0 ? linesContext : linesAfter;
    const contextBefore = linesContext > 0 ? linesContext : linesBefore;

    const maxResults = Math.min(Number(args.max_results) || GrepTool.MAX_RESULTS, GrepTool.MAX_RESULTS);

    if (!pattern) {
      return this.formatErrorResponse(
        'pattern parameter is required',
        'validation_error',
        'Example: grep(pattern="class.*Test", path="src/")'
      );
    }

    try {
      const admission = await consumeAutoGrepRead(args);
      if (admission.kind === 'rejected') return this.formatErrorResponse(admission.reason, 'policy_denied');
      // Resolve search path; an Auto grant binds it to its canonical admission target.
      const absolutePath = admission.kind === 'approved' ? admission.target : resolvePath(searchPath);

      // Validate focus constraint if active
      const registry = this.getExecutionRegistry(executionContext);
      const readScopeId = this.getReadScopeId(executionContext);
      const focusManager = registry.get('focus_manager');

      if (focusManager && focusManager.isFocused()) {
        const validation = await focusManager.validatePathInFocus(absolutePath);
        if (!validation.success) {
          return this.formatErrorResponse(validation.message, 'permission_error');
        }
      }

      // Check if path exists
      const validation = await validateExists(absolutePath);
      if (!validation.valid) {
        return this.formatErrorResponse(validation.error!, 'validation_error');
      }

      // Build ripgrep arguments
      const rgArgs: string[] = [
        '--json',
        '--no-ignore', // Don't use gitignore (we control filtering)
        '-e',
        pattern,
      ];

      // Add case insensitive flag
      if (caseInsensitive) {
        rgArgs.push('-i');
      }

      // Add multiline flags
      if (multiline) {
        rgArgs.push('-U', '--multiline-dotall');
      }

      // Enable PCRE2 for advanced patterns (backreferences, lookahead/lookbehind)
      if (pcre2) {
        rgArgs.push('--pcre2');
      }

      // Add context flags
      if (contextAfter > 0) {
        rgArgs.push('-A', contextAfter.toString());
      }
      if (contextBefore > 0) {
        rgArgs.push('-B', contextBefore.toString());
      }

      // Add glob pattern if provided
      if (filePattern) {
        rgArgs.push('-g', filePattern);
      }

      // Add type filter if provided (ripgrep has built-in types)
      if (fileType) {
        rgArgs.push('-t', fileType);
      }

      // Add standard exclusions
      rgArgs.push('--glob', '!node_modules/**');
      rgArgs.push('--glob', '!.git/**');
      rgArgs.push('--glob', '!dist/**');
      rgArgs.push('--glob', '!build/**');

      // Limit file size
      rgArgs.push('--max-filesize', `${GrepTool.MAX_FILE_SIZE}`);

      // Add search path
      rgArgs.push(absolutePath);

      // Spawn ripgrep process
      // Automatic searches cannot load execution-capable ripgrep configuration.
      if (admission.kind === 'approved') rgArgs.splice(rgArgs.length - 1, 0, ...admission.extraArguments);
      const rgResult = await this.executeRipgrep(rgArgs, admission.kind === 'approved');

      // Parse JSON output
      const { matches: rawMatches, filesSearched } = parseRipgrepJson(rgResult.stdout, contextAfter);

      // Apply focus manager filtering if active
      let filteredMatches = rawMatches;
      if (focusManager && focusManager.isFocused()) {
        filteredMatches = [];
        for (const match of rawMatches) {
          const validation = await focusManager.validatePathInFocus(match.file);
          if (validation.success) {
            filteredMatches.push(match);
          }
        }
      }

      // Totals describe the whole search; only the listed records are limited.
      const matchCounts = new Map<string, number>();
      for (const { file } of filteredMatches) matchCounts.set(file, (matchCounts.get(file) ?? 0) + 1);
      const files = [...matchCounts.keys()];
      const totals = {
        files_searched: filesSearched,
        total_files: files.length,
        ...(outputMode === 'files_with_matches' ? {} : { total_matches: filteredMatches.length }),
      };
      const available = outputMode === 'content' ? filteredMatches.length : files.length;
      let shown = Math.min(available, maxResults);

      // Structured records are the model payload. The formatted duplicate
      // belongs only to terminal rendering.
      const formatRecords = (count: number): ToolResult => {
        let records: object;
        let display: string[];
        if (outputMode === 'files_with_matches') {
          display = files.slice(0, count).map(pathFromCwd);
          records = { files: display };
        } else if (outputMode === 'count') {
          const counts: FileCount[] = files.slice(0, count)
            .map(file => ({ file: pathFromCwd(file), count: matchCounts.get(file)! }));
          display = counts.map(entry => `${entry.count}:${entry.file}`);
          records = { file_counts: counts };
        } else {
          const matches = groupByFile(filteredMatches.slice(0, count), pathFromCwd);
          display = matches.flatMap(({ file, lines }) => lines.map(line => `${file}:${line}`));
          records = { matches };
        }
        return this.formatSuccessResponse({
          output_mode: outputMode, ...totals, limited_results: count < available, ...records,
          display_content: display.join('\n'),
        });
      };

      const contextSize = registry.get('token_manager')?.getContextSize() ?? CONTEXT_SIZES.MEDIUM;
      const budget = this.getOutputTokenAllowance(
        Math.floor(contextSize * TOKEN_MANAGEMENT.READ_CONTEXT_MAX_PERCENT),
        executionContext
      );
      let result = this.admitCompleteResult(formatRecords(shown), budget);
      while (!result) {
        if (shown <= 1) {
          return this.formatErrorResponse(
            'Insufficient output budget for a complete search result.',
            'validation_error',
            'Narrow the search, reduce context lines, use files_with_matches, or issue fewer calls together.'
          );
        }
        shown = Math.floor(shown / 2);
        result = this.admitCompleteResult(formatRecords(shown), budget);
      }

      // Only admitted, complete lines authorize edits. Protect these records
      // from the generic text truncator after recording their observation.
      if (outputMode === 'content') {
        const readStateManager = registry.get('read_state_manager');
        for (const { file, lines } of filteredMatches.slice(0, shown)) {
          for (const { number } of lines) readStateManager?.trackRead(file, number, number, readScopeId);
        }
      }
      return result;
    } catch (error) {
      const errorMsg = formatError(error);

      // Check if it's a regex parse error from ripgrep
      if (errorMsg.includes('regex parse error') || errorMsg.includes('error: unclosed')) {
        return this.formatErrorResponse(
          `Invalid regex pattern: ${errorMsg}`,
          'validation_error',
          'Use simpler patterns or escape special characters'
        );
      }

      return this.formatErrorResponse(`Error searching files: ${errorMsg}`, 'system_error');
    }
  }

  /**
   * Execute ripgrep and return stdout/stderr
   */
  private executeRipgrep(args: string[], autoRead = false): Promise<{ stdout: string; stderr: string }> {
    return new Promise((resolve, reject) => {
      const process = spawn(rgPath, args, { shell: false, ...(autoRead ? { env: { LANG: 'C', LC_ALL: 'C', TZ: 'UTC' } } : {}) });

      let stdout = '';
      let stderr = '';

      process.stdout.on('data', data => {
        stdout += data.toString();
      });

      process.stderr.on('data', data => {
        stderr += data.toString();
      });

      process.on('close', code => {
        // Exit codes: 0 = matches found, 1 = no matches, 2+ = error
        if (code === 0 || code === 1) {
          resolve({ stdout, stderr });
        } else {
          reject(new Error(`ripgrep exited with code ${code}: ${stderr}`));
        }
      });

      process.on('error', error => {
        reject(error);
      });
    });
  }

  /**
   * Format subtext for display in UI
   * Shows pattern being searched for when description is not provided
   */
  formatSubtext(args: Record<string, any>): string | null {
    const description = args.description as string;
    if (description) return description;

    const pattern = args.pattern as string;
    if (!pattern) return null;

    return `'${pattern}'`;
  }

  /**
   * Get parameters shown in subtext
   */
  getSubtextParameters(): string[] {
    return ['description', 'pattern'];
  }

  /**
   * Get truncation guidance for grep output
   */
  getTruncationGuidance(): string {
    return 'Refine your search pattern or use the glob parameter to filter files';
  }

  /**
   * Get estimated output size for grep operations
   */
  getEstimatedOutputSize(): number {
    return TOOL_OUTPUT_ESTIMATES.GREP;
  }

  getResultPreview(result: ToolResult, maxLines: number = 3): string[] {
    if (!result.success) {
      return super.getResultPreview(result, maxLines);
    }

    const outputMode = result.output_mode as OutputMode;
    const totalFiles = result.total_files ?? 0;
    const summary = outputMode === 'files_with_matches'
      ? `Found ${totalFiles} file(s) with matches (searched ${result.files_searched ?? 0})`
      : `Found ${result.total_matches ?? 0} match(es) in ${totalFiles} file(s)`;

    const records = outputMode === 'files_with_matches'
      ? (result.files as string[] | undefined) ?? []
      : outputMode === 'count'
        ? ((result.file_counts as FileCount[] | undefined) ?? []).map(({ file, count }) => `${count}: ${file}`)
        : ((result.matches as GrepFileMatches[] | undefined) ?? [])
          .flatMap(({ file, lines }) => lines.map(line => `${file}:${line.trim()}`));
    const previewed = records.slice(0, Math.max(0, maxLines - 1)).map(record => `  ${record}`);
    return [summary, ...previewed, ...(records.length > previewed.length ? ['  ...'] : [])];
  }
}
