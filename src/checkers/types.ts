/**
 * Type definitions for file checking system
 *
 * Defines interfaces for syntax/type checking across multiple languages
 */

/**
 * Represents a single issue found during checking
 */
export interface CheckIssue {
  /** Line number where issue occurs (1-indexed) */
  line: number;

  /** Column number where issue occurs (1-indexed, optional) */
  column?: number;

  /** Human-readable error/warning message */
  message: string;

  /** Error/warning code (e.g., 'TS2304', 'E0001') */
  code?: string;

  /** Severity level */
  severity: 'error' | 'warning';

  /** Absolute path, only when the issue is in a file other than the one checked. */
  file?: string;
}

/**
 * Result of checking a file
 */
export interface CheckResult {
  /** Name of checker that performed the check */
  checker: string;

  /** Whether the file passed all checks (no errors) */
  passed: boolean;
  skipped?: string;

  /** What a pass vouches for, in words, so it is never read as more than that. */
  covers?: string;

  /**
   * Errors the edit caused in files that import this one. Only reported when the
   * previous content is known; errors those files already had are left out.
   */
  dependentErrors?: CheckIssue[];

  /** List of errors found */
  errors: CheckIssue[];

  /** List of warnings found */
  warnings: CheckIssue[];

  /** Time taken to check in milliseconds */
  checkTimeMs: number;
}

/**
 * Interface for language-specific file checkers
 *
 * Each checker handles one or more file types and provides
 * syntax/type checking using appropriate tools.
 */
export interface FileChecker {
  /** Unique identifier for this checker */
  readonly name: string;

  /**
   * Check if this checker can handle the given file
   *
   * @param filePath - Path to file to check
   * @returns True if checker can handle this file type
   */
  canCheck(filePath: string): boolean;

  /**
   * Check a file for syntax/type errors
   *
   * @param filePath - Path to file being checked
   * @param content - File content to check
   * @param previousContent - Content before an edit, to also find importers the edit broke
   * @returns Check result with errors/warnings
   */
  check(filePath: string, content: string, previousContent?: string, originals?: ReadonlyMap<string, string>): Promise<CheckResult>;
}
