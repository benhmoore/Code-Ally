import type { ProfileManager } from '../../services/ProfileManager.js';
import { plural } from '../../ui/theme/format.js';
import { createTheme, paint } from '../../ui/theme/theme.js';
import { formatRelativeTime } from '../../ui/utils/timeUtils.js';
import type { CLIOptions } from '../arguments.js';

const when = (timestamp: string) => formatRelativeTime(new Date(timestamp));

async function list(profiles: ProfileManager, painted: (name: string) => Promise<string>): Promise<void> {
  for (const { name, description, created_at, plugin_count, prompt_count } of await profiles.listProfiles()) {
    console.log([
      await painted(name),
      [description, `created ${when(created_at)}`, plural(plugin_count, 'plugin'), plural(prompt_count, 'prompt')].filter(Boolean).join(', '),
    ].join('  '));
  }
}

async function show(profiles: ProfileManager, name: string, painted: (name: string) => Promise<string>): Promise<void> {
  const { description, created_at, updated_at, tags } = await profiles.loadProfile(name);
  const { plugin_count, prompt_count, config_overrides } = await profiles.getProfileStats(name);
  console.log([
    await painted(name),
    description,
    `Created ${when(created_at)}, changed ${when(updated_at)}`,
    `${plural(plugin_count, 'plugin')}, ${plural(prompt_count, 'prompt')}, ${plural(config_overrides, 'setting')} of its own`,
    tags?.length && `Tags: ${tags.join(', ')}`,
  ].filter(Boolean).join('\n'));
}

export async function runProfileMaintenance(options: CLIOptions, profiles: ProfileManager, color: boolean): Promise<boolean> {
  /** A profile is told apart by its color, in the conversation as here. */
  const painted = async (name: string) =>
    paint(name, createTheme({ accent: await profiles.getProfileColor(name), color }).accent);

  if (options.profileList) {
    await list(profiles, painted);
  } else if (options.profileInfo !== undefined) {
    await show(profiles, options.profileInfo, painted);
  } else if (options.profileCreate !== undefined) {
    await profiles.createProfile(options.profileCreate, { cloneFrom: options.profileFrom });
    console.log(`Created the profile ${options.profileCreate}. Use it with: ally --profile ${options.profileCreate}`);
  } else if (options.profileDelete !== undefined) {
    await profiles.deleteProfile(options.profileDelete, options.profileDeleteForce);
    console.log(`Deleted the profile ${options.profileDelete}`);
  } else {
    return false;
  }
  return true;
}
