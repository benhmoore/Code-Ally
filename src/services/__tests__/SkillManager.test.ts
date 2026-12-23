import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { mkdtemp, mkdir, rm, writeFile } from 'fs/promises';
import { tmpdir } from 'os';
import { join } from 'path';
import { SkillManager } from '../SkillManager.js';

/**
 * Skill loading, focused on the frontmatter contract. A skill is addressed by
 * its directory, and skills written for Claude Code routinely carry only a
 * description, so the directory has to be able to supply the name.
 */
describe('SkillManager', () => {
  let root: string;
  let manager: SkillManager;

  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), 'ally-skills-'));
    manager = new SkillManager(root);
  });

  afterEach(async () => {
    await rm(root, { recursive: true, force: true });
  });

  async function skill(dirName: string, contents: string, folder = '.claude/skills'): Promise<void> {
    const dir = join(root, folder, dirName);
    await mkdir(dir, { recursive: true });
    await writeFile(join(dir, 'SKILL.md'), contents);
  }

  it('takes the name from the directory when frontmatter omits it', async () => {
    await skill('triage-infra-error', '---\ndescription: "Runbook for unattended triage batches."\n---\n\nFollow these steps.\n');

    expect(await manager.getSkill('triage-infra-error')).toMatchObject({
      name: 'triage-infra-error',
      description: 'Runbook for unattended triage batches.',
      instructions: 'Follow these steps.',
      source: 'project',
    });
  });

  it('lets an explicit frontmatter name win over the directory', async () => {
    await skill('some-directory', '---\nname: preferred-name\ndescription: "Has its own name."\n---\n\nBody.\n');

    expect(await manager.getSkill('preferred-name')).not.toBeNull();
    expect(await manager.getSkill('some-directory')).toBeNull();
  });

  it('still requires a description', async () => {
    await skill('no-description', '---\nname: no-description\n---\n\nBody.\n');

    expect(await manager.getSkill('no-description')).toBeNull();
  });

  it('rejects a directory name that is not a valid skill name', async () => {
    await skill('Not Kebab Case', '---\ndescription: "Bad directory name."\n---\n\nBody.\n');

    expect(await manager.listSkills()).toEqual([]);
  });

  it('finds the skills in every project folder, of which the one for Ally counts', async () => {
    await skill('review', '---\ndescription: "Shared."\n---\n\nShared.\n', '.github/skills');
    await skill('deploy', '---\ndescription: "Claude."\n---\n\nClaude.\n');
    await skill('review', '---\ndescription: "Own."\n---\n\nOwn.\n', '.ally/skills');

    expect(await manager.listSkills()).toEqual([
      { name: 'deploy', description: 'Claude.', source: 'project' },
      { name: 'review', description: 'Own.', source: 'project' },
    ]);
  });
});
