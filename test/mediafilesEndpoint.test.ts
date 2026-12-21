import { describe, it, expect, vi, beforeEach } from 'vitest';
import nodeFetch from 'node-fetch';
import { fetchWithTokenRefresh } from 'base-graphql';
import { PassThrough, Writable } from 'node:stream';
import applyMediaFileEndpoint, {
  resolveExternalDownloadUrlToInternalUrl,
} from '../endpoints/mediafilesEndpoint';

vi.mock('base-graphql', () => ({
  getCurrentEnvironment: vi.fn(),
  extractErrorCode: vi.fn(),
  fetchWithTokenRefresh: vi.fn(async () => ({
    json: async () => ({
      transcode_file_location: 'https://podiumnet-uat.elody.eu/storage/v1/download/video.mp4',
    }),
  })),
}));

vi.mock('node-fetch', () => ({ default: vi.fn() }));

vi.mock('http-proxy-middleware', () => ({
  createProxyMiddleware: vi.fn(),
  responseInterceptor: vi.fn(),
}));

const environment: any = {
  api: {
    storageApiUrl: 'http://storage.ns.svc.cluster.local:8000',
    storageApiUrlExt: 'https://podiumnet-uat.elody.eu/storage/v1',
    iiifUrl: 'http://cantaloupe:8182',
    iiifUrlFrontend: 'https://podiumnet-uat.elody.eu/iiif',
  },
};

describe('resolveExternalDownloadUrlToInternalUrl', () => {
  it('maps the public storage url to the in-cluster service', () => {
    expect(
      resolveExternalDownloadUrlToInternalUrl(
        'https://podiumnet-uat.elody.eu/storage/v1/download-with-ticket/a.jpg?ticket_id=1',
        environment
      )
    ).toBe('http://storage.ns.svc.cluster.local:8000/download-with-ticket/a.jpg?ticket_id=1');
  });

  it('maps the public iiif url to the in-cluster image server', () => {
    expect(
      resolveExternalDownloadUrlToInternalUrl('https://podiumnet-uat.elody.eu/iiif/3/a.jpg/full/max/0/default.jpg', environment)
    ).toBe('http://cantaloupe:8182/3/a.jpg/full/max/0/default.jpg');
  });

  it('handles trailing slashes on the configured urls', () => {
    const localEnvironment: any = {
      api: {
        storageApiUrl: 'http://storage-api-elody:5000/',
        storageApiUrlExt: 'http://storage-api.elody.localhost:8000/',
        iiifUrl: 'http://cantaloupe:8182',
        iiifUrlFrontend: 'http://cantaloupe.elody.localhost:8000',
      },
    };
    expect(
      resolveExternalDownloadUrlToInternalUrl('http://storage-api.elody.localhost:8000/download/a.jpg', localEnvironment)
    ).toBe('http://storage-api-elody:5000/download/a.jpg');
  });

  it('leaves unrelated urls alone', () => {
    const presigned = 'https://s3.eu-west-par.io.cloud.ovh.net/bucket/a.jpg?X-Amz-Signature=x';
    expect(resolveExternalDownloadUrlToInternalUrl(presigned, environment)).toBe(presigned);
  });
});

describe('mediafile endpoint', () => {
  const getMediafileHandler = () => {
    const handlers: Record<string, any> = {};
    const app: any = {
      use: (path: any, handler: any) => {
        handlers[JSON.stringify(path)] = handler;
      },
    };
    applyMediaFileEndpoint(app, environment);
    return handlers[JSON.stringify(['/api/mediafile/*', '/api/mediafile/download-with-ticket'])];
  };

  const mockUpstream = (status: number, headers: Record<string, string>) => {
    const body = new PassThrough();
    vi.mocked(nodeFetch).mockResolvedValue({
      ok: status >= 200 && status < 300,
      status,
      headers: { get: (name: string) => headers[name.toLowerCase()] ?? null },
      body,
    } as any);
    return body;
  };

  const mockResponse = () => {
    const chunks: Buffer[] = [];
    const res: any = new Writable({
      write(chunk, _encoding, callback) {
        chunks.push(Buffer.from(chunk));
        callback();
      },
    });
    res.headers = {} as Record<string, string>;
    res.received = () => Buffer.concat(chunks).toString();
    res.setHeader = vi.fn((name: string, value: string) => {
      res.headers[name.toLowerCase()] = value;
    });
    res.status = vi.fn(() => res);
    return res;
  };

  const settle = () => new Promise((resolve) => setImmediate(resolve));

  const request = (
    headers: Record<string, string> = {},
    query: Record<string, string> = {}
  ): any => ({
    originalUrl: '/api/mediafile/abc123',
    query,
    headers,
  });

  const mockTranscodeLocation = (location: string) =>
    vi.mocked(fetchWithTokenRefresh).mockResolvedValueOnce({
      json: async () => ({ transcode_file_location: location }),
    } as any);

  beforeEach(() => {
    vi.mocked(nodeFetch).mockReset();
  });

  it('forwards the Range header and relays a partial response', async () => {
    const body = mockUpstream(206, {
      'content-type': 'video/mp4',
      'content-length': '1000',
      'content-range': 'bytes 500-1499/5000',
      'accept-ranges': 'bytes',
    });
    const res = mockResponse();
    const next = vi.fn();

    await getMediafileHandler()(request({ range: 'bytes=500-1499' }), res, next);

    expect(next).not.toHaveBeenCalled();
    expect(nodeFetch).toHaveBeenCalledWith(
      'http://storage.ns.svc.cluster.local:8000/download/video.mp4',
      { headers: { Range: 'bytes=500-1499' } }
    );
    expect(res.status).toHaveBeenCalledWith(206);
    expect(res.headers['content-length']).toBe('1000');
    expect(res.headers['content-range']).toBe('bytes 500-1499/5000');
    expect(res.headers['accept-ranges']).toBe('bytes');

    body.end('partial content');
    await settle();
    expect(res.received()).toBe('partial content');
  });

  it('requests the full file when no Range header is sent', async () => {
    mockUpstream(200, {
      'content-type': 'video/mp4',
      'content-length': '5000',
      'accept-ranges': 'bytes',
    });
    const res = mockResponse();

    await getMediafileHandler()(request(), res, vi.fn());

    expect(nodeFetch).toHaveBeenCalledWith(
      'http://storage.ns.svc.cluster.local:8000/download/video.mp4',
      { headers: {} }
    );
    expect(res.status).toHaveBeenCalledWith(200);
    expect(res.headers['content-length']).toBe('5000');
    expect(res.headers['accept-ranges']).toBe('bytes');
    expect(res.headers['content-range']).toBeUndefined();
  });

  it('names the download after the extension of the stored file', async () => {
    mockTranscodeLocation(
      'https://podiumnet-uat.elody.eu/storage/v1/download/abc-inscriptions_1.docx'
    );
    mockUpstream(200, {
      'content-type':
        'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
    });
    const res = mockResponse();

    await getMediafileHandler()(
      request({}, { originalFilename: 'inscriptions_1' }),
      res,
      vi.fn()
    );

    expect(res.headers['content-disposition']).toBe(
      'attachment; filename="inscriptions_1.docx"'
    );
  });

  it('falls back to the content type when the stored file has no extension', async () => {
    mockTranscodeLocation('https://podiumnet-uat.elody.eu/storage/v1/download/abc');
    mockUpstream(200, { 'content-type': 'image/jpeg' });
    const res = mockResponse();

    await getMediafileHandler()(
      request({}, { originalFilename: 'photo' }),
      res,
      vi.fn()
    );

    expect(res.headers['content-disposition']).toBe(
      'attachment; filename="photo.jpeg"'
    );
  });

  it('closes the upstream stream when the client disconnects', async () => {
    const body = mockUpstream(200, { 'content-type': 'video/mp4' });
    const res = mockResponse();

    await getMediafileHandler()(request(), res, vi.fn());
    body.write('first chunk');
    res.destroy();
    await settle();

    expect(body.destroyed).toBe(true);
  });
});
