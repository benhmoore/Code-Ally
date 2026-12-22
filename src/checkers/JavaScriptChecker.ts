/**
 * JavaScript syntax checker using node --check
 *
 * Checks JavaScript files for syntax errors using Node.js's built-in syntax checker.
 */

import * as fs from 'fs/promises';
import * as path from 'path';
import * as os from 'os';
import { FileChecker, CheckResult, CheckIssue } from './types.js';
import { API_TIMEOUTS } from '../config/constants.js';
import { logger } from '../services/Logger.js';
import { runCommand } from './utils.js';
import { collectImportIssues } from './moduleImports.js';

export class JavaScriptChecker implements FileChecker {
  readonly name = 'javascript';

  canCheck(filePath: string): boolean {
    return (
      filePath.endsWith('.js') ||
      filePath.endsWith('.jsx') ||
      filePath.endsWith('.mjs') ||
      filePath.endsWith('.cjs')
    );
  }

  async check(filePath: string, content: string): Promise<CheckResult> {
    const start = performance.now();
    const errors: CheckIssue[] = [];

    // Write content to temporary file
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'node-check-'));
    const ext = path.extname(filePath);
    const tmpPath = path.join(tmpDir, `check${ext}`);

    try {
      await fs.writeFile(tmpPath, content, 'utf-8');

      const { stderr, code } = await runCommand(process.execPath, ['--check', tmpPath], {
        timeout: API_TIMEOUTS.NODE_SYNTAX_CHECK_TIMEOUT,
      });

      if (code !== 0) {
        const issue = /SyntaxError:/.test(stderr) && this.parseNodeError(stderr);
        if (!issue) throw new Error(stderr.split('\n').find(line => line.includes('Error')) || 'Node syntax check failed');
        errors.push(issue);
      }
    } catch (error) {
      return {
        checker: this.name, passed: false, errors: [], warnings: [],
        skipped: (error instanceof Error ? error.message : String(error)).slice(0, 400),
        checkTimeMs: performance.now() - start,
      };
    } finally {
      // Clean up temporary directory
      await fs.rm(tmpDir, { recursive: true, force: true }).catch((error) => {
        logger.debug(`Failed to clean up temporary directory ${tmpDir}:`, error);
      });
    }

    // Syntax is per-file; module-graph drift is not. Only meaningful once the
    // file parses, since a parse failure makes import extraction unreliable.
    if (errors.length === 0) {
      try {
        errors.push(...collectImportIssues(filePath, content));
      } catch (error) {
        logger.debug(`[JavaScriptChecker] Import check skipped for ${filePath}:`, error);
      }
    }

    const elapsed = performance.now() - start;

    return {
      checker: this.name,
      passed: errors.length === 0,
      covers: 'syntax and relative imports of this file; files importing it were not checked',
      errors,
      warnings: [],
      checkTimeMs: elapsed,
    };
  }

  /**
   * Parse node --check error output
   *
   * Format: "file.js:10\n  error message\n  ^\nSyntaxError: ..."
   */
  private parseNodeError(stderr: string): CheckIssue | null {
    try {
      // Extract line number from first line
      const lineMatch = stderr.match(/:(\d+)/);
      const lineNum = lineMatch && lineMatch[1] ? parseInt(lineMatch[1], 10) : 1;

      // Extract error message (usually after "SyntaxError:" or similar)
      const errorMatch = stderr.match(/(SyntaxError|ReferenceError|TypeError):\s*(.+)/);
      const message = errorMatch && errorMatch[2] ? errorMatch[2].trim() : stderr.split('\n')[0] || 'Unknown error';

      return {
        line: lineNum,
        message,
        severity: 'error',
        code: 'syntax-error',
      };
    } catch (error) {
      logger.warn('[JavaScriptChecker] Failed to parse error:', error);
      return null;
    }
  }

}
