/**
 * What can come next in the prompt: a command and its arguments after `/`, a
 * program or file after `!`, and a file after `@`.
 */
import { promises as fs } from 'fs';
import { dirname, basename } from 'path';
import * as os from 'os';
import { BUFFER_SIZES, CACHE_TIMEOUTS } from '../config/constants.js';
import { parsePrompt } from '../ui/prompt/parsePrompt.js';
import { formatError } from '../utils/errorUtils.js';
import { classifyPath } from '../utils/pathUtils.js';
import { completeCommand } from './commandCompletions.js';
import { settle, type Completion, type PathArgument, type Suggestion } from './completion.js';
import { FuzzyFilePathMatcher, type FuzzyMatchResult } from './FuzzyFilePathMatcher.js';
import { logger } from './Logger.js';
import type { ServiceRegistry } from './ServiceRegistry.js';

export interface CompletionContext {
  cursorPosition: number;
  wordStart: number;
  wordEnd: number;
  currentWord: string;
  lineStart: string;
}

/** What a shell takes for something else than a character of a name. */
const SHELL_SPECIAL = /[\s!"#$&'()*;<>?[\\\]^`{|}]/g;

function formatMentionPath(relativePath: string, isDirectory: boolean): string {
  const pathWithSuffix = isDirectory && !relativePath.endsWith('/')
    ? `${relativePath}/`
    : relativePath;

  return /\s/.test(pathWithSuffix) ? `@"${pathWithSuffix}"` : `@${pathWithSuffix}`;
}

export class CompletionProvider {
  private commandNamesCache: string[] = [];
  private commandsCacheTime: number = 0;
  private readonly cacheTTL = CACHE_TIMEOUTS.COMPLETION_CACHE_TTL;
  private readonly fuzzyMatcher: FuzzyFilePathMatcher;

  constructor(private readonly registry: ServiceRegistry, workingDirectory = process.cwd()) {
    this.fuzzyMatcher = new FuzzyFilePathMatcher(workingDirectory);
  }

  /**
   * Get completions for the current input
   *
   * @param input - Full input string
   * @param cursorPosition - Cursor position in the input
   * @returns Array of completions
   */
  async getCompletions(input: string, cursorPosition: number, child = false): Promise<Completion[]> {
    const { mode, prefix } = parsePrompt(input);
    // The cursor is still in front of what the prefix selects.
    if (cursorPosition < prefix) return [];
    const context = this.parseContext(input, cursorPosition, prefix, mode === 'shell');
    const suggestions = mode === 'command'
      ? await completeCommand(input, prefix, cursorPosition, {
        registry: this.registry, child, completePath: (typed, start, accepts) => this.getFileCompletions({ currentWord: typed, wordStart: start }, accepts),
      })
      : mode === 'shell' ? await this.getBashCompletions(context)
        : mode === 'chat' && context.currentWord.startsWith('@') ? await this.getFuzzyFilePathCompletions(context) : [];
    return suggestions.map(suggestion => ({ replaceStart: context.wordStart, replaceEnd: context.wordEnd, ...suggestion }));
  }

  /**
   * Parse the input to understand completion context
   */
  private parseContext(input: string, cursorPosition: number, prefix: number, shell: boolean): CompletionContext {
    // In a shell, an escaped space is part of a word.
    const isBoundary = (index: number) => /\s/.test(input[index]!) && !(shell && input[index] === ' ' && input[index - 1] === '\\');
    let wordStart = cursorPosition;
    let wordEnd = cursorPosition;
    while (wordStart > prefix && !isBoundary(wordStart - 1)) wordStart--;
    while (wordEnd < input.length && !isBoundary(wordEnd)) wordEnd++;

    const currentWord = input.slice(wordStart, wordEnd);

    // Everything between the prefix and the cursor.
    const lineStart = input.slice(prefix, cursorPosition);

    return {
      cursorPosition,
      wordStart,
      wordEnd,
      currentWord,
      lineStart,
    };
  }

  /**
   * Get bash completions (for !bash syntax)
   *
   * Enter runs what is typed, so every one is settled: another command is not
   * a completion of it.
   */
  private async getBashCompletions(context: CompletionContext): Promise<Suggestion[]> {
    const { lineStart, cursorPosition, wordStart, currentWord: word } = context;
    const isFirst = wordStart === cursorPosition - lineStart.length;
    if (isFirst && !word) return [];
    if (isFirst && !word.includes('/')) {
      return (await this.getCommandNameCompletions(word)).map(suggestion => ({ ...suggestion, settled: true }));
    }
    const files = await this.getFileCompletions({ ...context, currentWord: word.replace(/\\(.)/g, '$1') });
    return files.map(suggestion => ({
      ...suggestion,
      insertText: suggestion.value.replace(SHELL_SPECIAL, '\\$&'),
      replaceStart: wordStart + word.lastIndexOf('/') + 1,
      settled: true,
    }));
  }

  /**
   * Get command name completions from PATH
   */
  private async getCommandNameCompletions(prefix: string): Promise<Suggestion[]> {
    const commandNames = await this.getCommandNames();
    return commandNames
      .filter(name => name.startsWith(prefix))
      .map(name => ({
        value: name,
        description: 'Command',
        type: 'command' as const,
      }));
  }

  /**
   * Get fuzzy file path completions (for @filepath syntax)
   *
   * Uses fuzzy matching to find files that match the query string after the @ symbol.
   * Results are sorted by relevance score, with bonuses for recent files and proximity.
   *
   * @param context - Completion context containing the current word and cursor position
   * @returns Array of file path completions sorted by relevance
   */
  private async getFuzzyFilePathCompletions(context: CompletionContext): Promise<Suggestion[]> {
    try {
      // Strip the @ prefix from the query
      const query = context.currentWord.slice(1);

      // If query is empty, return empty results
      if (!query || query.trim().length === 0) {
        return [];
      }

      // Search for matching files using fuzzy matcher
      const results: FuzzyMatchResult[] = await this.fuzzyMatcher.search(query);

      // Map results to Completion format
      return settle(results.map(result => ({
        value: result.filename, // Show just the filename in left label
        description: dirname(result.relativePath), // Show directory in right label
        type: result.isDirectory ? ('directory' as const) : ('file' as const),
        insertText: formatMentionPath(result.relativePath, result.isDirectory),
        continueInput: false,
      })), query);
    } catch (error) {
      logger.debug(`Fuzzy file path completion failed: ${formatError(error)}`);
      return [];
    }
  }

  /**
   * Get file path completions
   */
  private async getFileCompletions(context: Pick<CompletionContext, 'currentWord' | 'wordStart'>, accepts: PathArgument = 'any'): Promise<Suggestion[]> {
    try {
      let path = context.currentWord;

      // If path ends with /, user has completed a directory name
      // Show contents of that directory instead of filtering by name
      const endsWithSlash = path.endsWith('/');
      if (endsWithSlash && path.length > 1) {
        path = path.slice(0, -1); // Remove trailing slash for processing
      }

      // Resolve relative paths
      let baseDir: string;
      let searchPattern: string;

      if (endsWithSlash) {
        // User typed trailing slash - show contents of this directory
        if (path.startsWith('/')) {
          // Absolute path: /foo/bar/ -> show contents of /foo/bar
          baseDir = path || '/';
        } else if (path.startsWith('~')) {
          // Home directory: ~/foo/ -> show contents of ~/foo
          const homedir = os.homedir();
          baseDir = path.replace('~', homedir);
        } else {
          // Relative path: src/ -> show contents of src
          baseDir = path || '.';
        }
        searchPattern = ''; // Show all entries in the directory
      } else {
        // User is typing - show completions that match partial name
        if (path.startsWith('/')) {
          // Absolute path
          baseDir = dirname(path) || '/';
          searchPattern = basename(path);
        } else if (path.startsWith('~')) {
          // Home directory
          const homedir = os.homedir();
          const expandedPath = path.replace('~', homedir);
          baseDir = dirname(expandedPath);
          searchPattern = basename(expandedPath);
        } else {
          // Relative path - check if it contains a separator
          const hasSeparator = path.includes('/') || path.includes('\\');
          baseDir = hasSeparator ? dirname(path) : '.';
          searchPattern = basename(path);
        }
      }

      // Read directory
      const entries = await fs.readdir(baseDir, { withFileTypes: true });

      // Filter and map to completions
      const completions: Suggestion[] = [];
      const lastSeparator = Math.max(
        context.currentWord.lastIndexOf('/'),
        context.currentWord.lastIndexOf('\\')
      );
      const replaceStart = context.wordStart + lastSeparator + 1;

      for (const entry of entries) {
        // Hidden ones are offered once a dot is typed, as in a shell.
        if (searchPattern ? entry.name.startsWith(searchPattern) : !entry.name.startsWith('.')) {
          const isDir = entry.isDirectory() || (entry.isSymbolicLink() && classifyPath(`${baseDir}/${entry.name}`) === 'directory');
          // Only a directory leads anywhere when one is asked for.
          if (accepts === 'directory' && !isDir) continue;

          completions.push({
            value: isDir ? `${entry.name}/` : entry.name,
            description: isDir ? 'Directory' : 'File',
            type: isDir ? 'directory' : 'file',
            insertText: isDir ? `${entry.name}/` : entry.name,
            replaceStart,
            continueInput: isDir,
          });
        }
      }

      // Sort: directories first, then alphabetically
      completions.sort((a, b) => {
        const aIsDir = a.description === 'Directory';
        const bIsDir = b.description === 'Directory';

        if (aIsDir && !bIsDir) return -1;
        if (!aIsDir && bIsDir) return 1;
        return a.value.localeCompare(b.value);
      });

      return settle(completions.slice(0, BUFFER_SIZES.MAX_COMPLETION_RESULTS), context.currentWord, accepts);
    } catch (error) {
      // Directory doesn't exist or can't be read - this is expected for new installations
      logger.debug(`Unable to read command directory: ${formatError(error)}`);
      return [];
    }
  }

  /**
   * Get list of available command names from PATH
   */
  private async getCommandNames(): Promise<string[]> {
    // Use cache if fresh
    const now = Date.now();
    if (this.commandNamesCache.length > 0 && now - this.commandsCacheTime < this.cacheTTL) {
      return this.commandNamesCache;
    }

    try {
      const pathEnv = process.env.PATH || '';
      const pathDirs = pathEnv.split(':').filter(dir => dir.length > 0);
      const commandSet = new Set<string>();

      // Read each directory in PATH
      for (const dir of pathDirs) {
        try {
          const entries = await fs.readdir(dir, { withFileTypes: true });

          for (const entry of entries) {
            // Only add executable files
            if (entry.isFile()) {
              try {
                // Check if file is executable by attempting to stat with mode check
                const filePath = `${dir}/${entry.name}`;
                const stats = await fs.stat(filePath);
                // Check for executable permission (user, group, or other)
                const isExecutable = (stats.mode & 0o111) !== 0;

                if (isExecutable) {
                  commandSet.add(entry.name);
                }
              } catch {
                // Skip files we can't stat
              }
            }
          }
        } catch {
          // Skip directories we can't read
        }
      }

      this.commandNamesCache = Array.from(commandSet).sort();
      this.commandsCacheTime = now;

      return this.commandNamesCache;
    } catch (error) {
      logger.debug(`Unable to read PATH directories: ${formatError(error)}`);
      return [];
    }
  }
}
