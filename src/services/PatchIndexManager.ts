/**
 * PatchIndexManager - Manages the patch index (patchIndex.json)
 *
 * This service handles all operations related to the patch index file,
 * including reading, writing, and updating patch metadata.
 */

import { logger } from './Logger.js';
import { PatchMetadata } from './PatchManager.js';
import { PatchValidator, PatchIndex } from './PatchValidator.js';
import { JsonFile } from '../utils/jsonFile.js';

/**
 * PatchIndexManager class
 * Handles all operations on the patch index
 */
export class PatchIndexManager {
  /** None while no session is active. */
  private file: JsonFile<PatchIndex> | undefined;
  private patchIndex: PatchIndex;
  private validator: PatchValidator;

  /**
   * Create a new PatchIndexManager
   *
   * @param indexFilePath - Path to patch index file (null if no active session)
   * @param validator - PatchValidator instance for validation
   */
  constructor(indexFilePath: string | null, validator: PatchValidator) {
    this.validator = validator;
    this.setIndexFilePath(indexFilePath);
    this.patchIndex = {
      next_patch_number: 1,
      patches: [],
    };
  }

  /**
   * Update the index file path (e.g., when session changes)
   *
   * @param indexFilePath - New index file path (null if no active session)
   */
  setIndexFilePath(indexFilePath: string | null): void {
    this.file = indexFilePath === null ? undefined : new JsonFile(indexFilePath, index => {
      if (!this.validator.validatePatchIndex(index)) throw new Error('it is not an index of patches');
      return index;
    }, 0o600);
  }

  /**
   * Load patch index from disk
   */
  async loadIndex(): Promise<void> {
    // Undo is lost with a damaged index, but not the patches it listed.
    this.patchIndex = await this.file?.readOrSetAside() ?? { next_patch_number: 1, patches: [] };
    logger.debug(`Loaded ${this.patchIndex.patches.length} patches from index`);
  }

  /**
   * Save patch index to disk
   */
  async saveIndex(): Promise<void> {
    try {
      await this.file?.write(this.patchIndex);
      logger.debug('Patch index saved');
    } catch (error) {
      logger.error('Failed to save patch index:', error);
      throw error;
    }
  }

  /**
   * Add a patch to the index
   *
   * @param patch - Patch metadata to add
   * @returns The patch number assigned
   */
  addPatch(patch: PatchMetadata): number {
    this.patchIndex.patches.push(patch);
    return patch.patch_number;
  }

  /**
   * Remove a patch from the index by patch number
   *
   * @param patchNumber - Patch number to remove
   * @returns True if removed, false if not found
   */
  removePatch(patchNumber: number): boolean {
    const initialLength = this.patchIndex.patches.length;
    this.patchIndex.patches = this.patchIndex.patches.filter(
      p => p.patch_number !== patchNumber
    );
    return this.patchIndex.patches.length < initialLength;
  }

  /**
   * Remove multiple patches from the index
   *
   * @param patchNumbers - Set of patch numbers to remove
   * @returns Number of patches removed
   */
  removePatches(patchNumbers: Set<number>): number {
    const initialLength = this.patchIndex.patches.length;
    this.patchIndex.patches = this.patchIndex.patches.filter(
      p => !patchNumbers.has(p.patch_number)
    );
    return initialLength - this.patchIndex.patches.length;
  }

  /**
   * Remove the first N patches from the index (oldest)
   *
   * @param count - Number of patches to remove from the beginning
   * @returns Array of removed patches
   */
  removeOldestPatches(count: number): PatchMetadata[] {
    const removed = this.patchIndex.patches.splice(0, count);
    return removed;
  }

  /**
   * Get all patches in the index
   *
   * @returns Array of all patches
   */
  getAllPatches(): PatchMetadata[] {
    return [...this.patchIndex.patches];
  }

  /**
   * Get a specific patch by patch number
   *
   * @param patchNumber - Patch number to find
   * @returns Patch metadata or undefined if not found
   */
  getPatch(patchNumber: number): PatchMetadata | undefined {
    return this.patchIndex.patches.find(p => p.patch_number === patchNumber);
  }

  /**
   * Get the last N patches from the index
   *
   * @param count - Number of patches to get
   * @returns Array of last N patches
   */
  getLastPatches(count: number): PatchMetadata[] {
    return this.patchIndex.patches.slice(-count);
  }

  /**
   * Get patches created after a specific timestamp
   *
   * @param timestamp - Unix timestamp in milliseconds
   * @returns Array of patches in chronological order (oldest first)
   */
  getPatchesSinceTimestamp(timestamp: number): PatchMetadata[] {
    return this.patchIndex.patches.filter(patch => {
      try {
        const patchTime = new Date(patch.timestamp).getTime();
        return patchTime >= timestamp;
      } catch (error) {
        logger.warn(`Failed to parse timestamp for patch ${patch.patch_number}: ${patch.timestamp}`);
        return false;
      }
    });
  }

  /**
   * Get the next patch number
   *
   * @returns Next patch number
   */
  getNextPatchNumber(): number {
    return this.patchIndex.next_patch_number;
  }

  /**
   * Increment the next patch number
   *
   * @returns The new next patch number
   */
  incrementPatchNumber(): number {
    this.patchIndex.next_patch_number += 1;
    return this.patchIndex.next_patch_number;
  }

  /**
   * Get the total number of patches
   *
   * @returns Number of patches in the index
   */
  getPatchCount(): number {
    return this.patchIndex.patches.length;
  }
}
