import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { ActivityStream } from '../../services/ActivityStream.js';
import { SerperProvider } from '../../services/providers/index.js';
import { ServiceRegistry } from '../../services/ServiceRegistry.js';
import { WebSearchTool } from '../WebSearchTool.js';

const search = (results: { title: string; url: string; snippet: string }[]) => {
  vi.spyOn(SerperProvider.prototype, 'search').mockResolvedValue(results);
  return new WebSearchTool(new ActivityStream()).execute({ query: 'ink' }, 'call');
};

beforeEach(() => {
  ServiceRegistry.getInstance().registerInstance('integration_store', {
    isSearchConfigured: () => true, getSettings: () => ({ searchProvider: 'serper', searchAPIKey: 'key' }),
    incrementSearchCount: () => undefined, saveSettings: async () => undefined,
  } as any);
});
afterEach(() => vi.restoreAllMocks());

it('shows the user the pages it found', async () => {
  const page = (name: string) => ({ title: name, url: `https://${name}.example`, snippet: `About ${name}` });
  expect(await search([page('one'), page('two')])).toMatchObject({
    success: true, result_count: 2, display_content: 'one\nhttps://one.example\n\ntwo\nhttps://two.example',
  });
});

it('says that it found nothing', async () => {
  expect((await search([])).display_content).toBe('No results');
});
