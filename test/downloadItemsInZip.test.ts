import { describe, it, expect, vi } from 'vitest';
import { mediafileResolver } from '../mediafileResolver';

vi.mock('@elody/base-graphql', () => ({
  getEntityId: vi.fn(),
  getMediafileId: vi.fn(),
  resolveId: vi.fn(),
  resolveRelations: vi.fn(),
  simpleReturn: vi.fn(),
}));

const downloadItemsInZip = async (args: Record<string, unknown>) => {
  const TranscodeService = { downloadItemsInZip: vi.fn() };
  const CollectionAPI = {
    createEntity: vi.fn(async () => ({
      id: 'DL-1',
      metadata: [{ key: 'title', value: 'Download' }],
    })),
  };
  await (mediafileResolver.Query as any).DownloadItemsInZip(
    undefined,
    {
      entities: ['PR-1'],
      mediafiles: [],
      basicCsv: true,
      includeAssetCsv: false,
      downloadEntity: { type: 'download', metadata: [], relations: [] },
      ...args,
    },
    { dataSources: { TranscodeService, CollectionAPI } }
  );
  return TranscodeService.downloadItemsInZip.mock.calls[0][0];
};

describe('DownloadItemsInZip', () => {
  it('asks the transcode service to name the zip after the given metadata key', async () => {
    const body = await downloadItemsInZip({ entityNameKey: 'title' });

    expect(body.entity_name_key).toBe('title');
    expect(body.download_entity_title).toBe('Download');
  });

  it('leaves the naming to the transcode service default without a key', async () => {
    const body = await downloadItemsInZip({});

    expect(body.entity_name_key).toBeUndefined();
  });
});
