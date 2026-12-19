/**
 * CommandRegistry - Central registry for command metadata
 *
 * Aggregates metadata from all registered commands to provide:
 * - Unified help content generation
 * - Completion data for CompletionProvider
 * - Command discovery
 */

import type { CommandMetadata, HelpCategory, SubcommandEntry } from './types.js';

export interface HelpEntry {
  usage: string;
  description: string;
}

export interface HelpSection {
  name: HelpCategory;
  entries: HelpEntry[];
}

export class CommandRegistryClass {
  private metadata: Map<string, CommandMetadata> = new Map();

  /**
   * Register command metadata
   * Called automatically when commands are instantiated
   */
  register(meta: CommandMetadata): void {
    // Normalize name (ensure leading slash)
    const name = meta.name.startsWith('/') ? meta.name : `/${meta.name}`;
    this.metadata.set(name, { ...meta, name });
  }

  /**
   * Get metadata for a specific command
   */
  get(commandName: string): CommandMetadata | undefined {
    const name = commandName.startsWith('/') ? commandName : `/${commandName}`;
    return this.metadata.get(name);
  }

  /**
   * Get all registered command metadata
   */
  getAll(child = false): CommandMetadata[] {
    return Array.from(this.metadata.values()).filter(meta =>
      !child || meta.scope === 'application' || meta.scope === 'foreground-conversation');
  }

  unregister(name: string): boolean {
    return this.metadata.delete(name.startsWith('/') ? name : '/' + name);
  }

  /**
   * Get commands grouped by help category
   */
  getByCategory(child = false): Map<HelpCategory, CommandMetadata[]> {
    const byCategory = new Map<HelpCategory, CommandMetadata[]>();

    for (const meta of this.getAll(child)) {
      const existing = byCategory.get(meta.helpCategory) || [];
      existing.push(meta);
      byCategory.set(meta.helpCategory, existing);
    }

    return byCategory;
  }

  /**
   * Get subcommands for a specific command (for completion)
   */
  getSubcommands(commandName: string): SubcommandEntry[] {
    const meta = this.get(commandName);
    return meta?.subcommands || [];
  }

  /** A single source of usage text for the menu, direct help and completion. */
  helpSections(child = false): HelpSection[] {
    const sections: HelpSection[] = [{
      name: 'Input Modes',
      entries: [
        { usage: '!', description: 'Run a shell command' },
        { usage: '#', description: 'Save a memory to ALLY.md' },
        { usage: '@', description: 'Mention a file or directory' },
      ],
    }];
    const categories = [...this.getByCategory(child)].sort(([a], [b]) => a.localeCompare(b));
    for (const [name, commands] of categories) {
      const entries: HelpEntry[] = [];
      for (const meta of commands.sort((a, b) => a.name.localeCompare(b.name))) {
        entries.push({ usage: meta.name, description: meta.description });
        for (const sub of meta.subcommands ?? []) {
          entries.push({ usage: [meta.name, sub.name, sub.args].filter(Boolean).join(' '), description: sub.description });
        }
      }
      sections.push({ name, entries });
    }
    return sections;
  }

  searchHelp(query: string, child = false): HelpSection[] {
    const sections = this.helpSections(child);
    const term = query.toLowerCase().trim().replace(/^\//, '');
    if (!term) return sections;
    for (const { name, entries } of sections) {
      const matched = entries.filter(entry => entry.usage === '/' + term || entry.usage.startsWith('/' + term + ' '));
      if (matched.length) return [{ name, entries: matched }];
    }
    return sections.map(section => ({
      name: section.name,
      entries: section.name.toLowerCase().includes(term) ? section.entries :
        section.entries.filter(entry => (entry.usage + ' ' + entry.description).toLowerCase().includes(term)),
    })).filter(section => section.entries.length);
  }

  /**
   * Clear all registered metadata (useful for testing)
   */
  clear(): void {
    this.metadata.clear();
  }
}

// Singleton instance
export const CommandRegistry = new CommandRegistryClass();
