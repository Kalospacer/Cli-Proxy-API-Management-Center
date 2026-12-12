import { buildProviderGroups } from '@/features/providers/useProviderWorkbench';
import { afterEach, expect, test } from 'bun:test';
import { apiClient } from '../src/services/api/client';
import { providersApi } from '../src/services/api/providers';
import { normalizeConfigResponse } from '../src/services/api/transformers';

const originalGet = apiClient.get;
const { captureConnection, getRaw } = apiClient;
function useVersionedConfig() {
  apiClient.captureConnection = () => apiClient;
  apiClient.getRaw = (async (url) => {
    expect(url).toBe('/config');
    return { data: await apiClient.get('/config'), headers: { etag: '"v1"' } };
  }) as typeof getRaw;
}
const originalPut = apiClient.put;
afterEach(() => {
  Object.assign(apiClient, {captureConnection, getRaw});
  apiClient.get = originalGet;
  apiClient.put = originalPut;
});

test('editing grouped keys preserves per-key policies and unrelated groups', async () => {
  const group = {
    name: 'team',
    'base-url': 'https://example.invalid/v1',
    models: [{ name: 'shared' }],
    keys: [
      { 'api-key': 'first', models: [{ name: 'private', future: true }], weight: 2 },
      { 'api-key': 'second', headers: { X: 'value' }, future: 'preserve' },
    ],
  };
  const other = { name: 'other', 'base-url': group['base-url'], keys: [{ 'api-key': 'third' }] };
  const groups = [group, other];
  let written: unknown;
  useVersionedConfig();
  apiClient.get = (async () => ({ 'api-keys': { codex: structuredClone(groups) } })) as typeof apiClient.get;
  apiClient.put = (async (url, value, options) => {
    expect(url).toBe('/config/api-keys/codex');
    expect(options?.headers).toEqual({ 'If-Match': '"v1"' });
    written = value;
  }) as typeof apiClient.put;
  const current = normalizeConfigResponse({ 'api-keys': { codex: groups } }).codexProviderGroups![0];
  await providersApi.saveNativeConnection('codex', current.source!, group, [
    { originalKeyIndex: 0, config: { ...current.members[0], weight: 7 } },
    { originalKeyIndex: 1 },
  ]);
  expect(written).toEqual([{ ...group, keys: [{ ...group.keys[0], weight: 7 }, group.keys[1]] }, other]);
});

test('group toggle retains each credential exclusion policy', async () => {
  const groups = [{
    name: 'team',
    'base-url': 'https://example.invalid/v1',
    'excluded-models': ['inherited'],
    keys: [
      { 'api-key': 'one', 'excluded-models': ['special'] },
      { 'api-key': 'two', future: 'keep' },
    ],
  }];
  let written: unknown;
  useVersionedConfig();
  apiClient.get = (async () => ({ 'api-keys': { codex: structuredClone(groups) } })) as typeof apiClient.get;
  apiClient.put = (async (url, value, options) => {
    expect(url).toBe('/config/api-keys/codex');
    expect(options?.headers).toEqual({ 'If-Match': '"v1"' });
    written = value;
  }) as typeof apiClient.put;
  const current = normalizeConfigResponse({ 'api-keys': { codex: groups } }).codexProviderGroups![0];
  await providersApi.setNativeGroupDisabled('codex', current.source!, true);
  expect(written).toEqual([{ ...groups[0], keys: [
    { ...groups[0].keys[0], 'excluded-models': ['special', '*'] },
    { ...groups[0].keys[1], 'excluded-models': ['inherited', '*'] },
  ] }]);
});

test('Codex group edits shared proxy and exclusions without overwriting key overrides', async () => {
  const group = {
    name: 'team',
    'base-url': 'https://example.invalid/v1',
    'proxy-url': 'direct',
    'excluded-models': ['old-model'],
    keys: [{ 'api-key': 'first', 'excluded-models': ['private'], future: true }],
  };
  let written: unknown;
  useVersionedConfig();
  apiClient.get = (async () => ({ 'api-keys': { codex: [structuredClone(group)] } })) as typeof apiClient.get;
  apiClient.put = (async (url, value, options) => {
    expect(url).toBe('/config/api-keys/codex');
    expect(options?.headers).toEqual({ 'If-Match': '"v1"' });
    written = value;
  }) as typeof apiClient.put;
  const current = normalizeConfigResponse({ 'api-keys': { codex: [group] } }).codexProviderGroups![0];
  expect(current.proxyUrl).toBe('direct');
  expect(current.excludedModels).toEqual(['old-model']);
  await providersApi.updateRawNativeGroup('codex', current.source!, { ...group, 'proxy-url': 'http://proxy.invalid', 'excluded-models': ['new-model'] });
  expect(written).toEqual([{ ...group, 'proxy-url': 'http://proxy.invalid', 'excluded-models': ['new-model'] }]);
});

test('creating a disabled Codex group stores keys without an unsupported group disabled field', async () => {
  let written: unknown;
  useVersionedConfig();
  apiClient.get = (async () => ({ 'api-keys': { codex: [] } })) as typeof apiClient.get;
  apiClient.put = (async (url, value, options) => {
    expect(url).toBe('/config/api-keys/codex');
    expect(options?.headers).toEqual({ 'If-Match': '"v1"' });
    written = value;
  }) as typeof apiClient.put;
  await providersApi.saveNativeConnection('codex', undefined,
    {name: 'new', 'base-url': 'https://example.invalid/v1'},
    [{ config: {apiKey: 'fixture-a'} }, {config: {apiKey: 'fixture-b', weight: 2}}], true);
  expect(written).toEqual([{ name: 'new', 'base-url': 'https://example.invalid/v1', keys: [
    { 'api-key': 'fixture-a', 'excluded-models': ['*'] },
    { 'api-key': 'fixture-b', weight: 2, 'excluded-models': ['*'] },
  ] }]);
});

test('stale Codex group edits fail before writing', async () => {
  const group = { name: 'team', keys: [{ 'api-key': 'fixture', weight: 1 }] };
  const current = normalizeConfigResponse({ 'api-keys': { codex: [group] } }).codexProviderGroups![0];
  let writes = 0;
  useVersionedConfig();
  apiClient.get = (async () => ({ 'api-keys': { codex: [{ ...group, keys: [{ ...group.keys[0], weight: 8 }] }] } })) as typeof apiClient.get;
  apiClient.put = (async () => { writes += 1; }) as typeof apiClient.put;
  await expect(providersApi.updateRawNativeGroup('codex', current.source!, group)).rejects.toThrow();
  expect(writes).toBe(0);
});

for (const [brand, wire] of [
  ['decisionOpenAI', 'decision-openai'],
  ['decisionGemini', 'decision-gemini'],
  ['typesafe', 'typesafe'],
] as const) {
  test(brand + ' edits only its own native family and preserves sibling keys', async () => {
    const group = {name: 'shared', keys: [{'api-key': 'fixture-a'}, {'api-key': 'fixture-b'}]};
    const snapshot = {'api-keys': {[wire]: [group]}};
    useVersionedConfig();
    apiClient.get = (async () => structuredClone(snapshot)) as typeof apiClient.get;
    let writes = 0;
    apiClient.put = (async (url, body, options) => {
      expect(url).toBe('/config/api-keys/' + wire);
      expect(options?.headers).toEqual({'If-Match':'"v1"'});
      expect(body).toEqual([{...group, name:'edited'}]);
      writes++;
    }) as typeof apiClient.put;
    const section = buildProviderGroups(normalizeConfigResponse(snapshot)).find(g=>g.id===brand)!.nativeSections![0];
    expect(section.members).toHaveLength(2);
    await providersApi.updateRawNativeGroup(brand,section.source,{name:'edited'});
    expect(writes).toBe(1);
  });
}
