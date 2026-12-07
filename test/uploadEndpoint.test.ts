/**
 * /api/upload/batch must check the token before reading the body and, like
 * /api/upload/single, answer an upstream error exactly once with only its
 * status and body. Answering twice crashes the BFF (ERR_STREAM_WRITE_AFTER_END).
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import http from 'node:http';
import express from 'express';
import {
  AuthRESTDataSource,
  rejectedWithoutToken,
  uploadErrorBody,
} from 'base-graphql';
import { applyUploadEndpoint } from '../endpoints/uploadEndpoint';

vi.mock('base-graphql', () => ({
  AuthRESTDataSource: vi.fn(),
  getCurrentEnvironment: vi.fn(() => ({
    api: { collectionApiUrl: 'http://collection-api' },
  })),
  extractErrorCode: (e: any) => e?.extensions?.response?.status ?? 500,
  rejectedWithoutToken: vi.fn(),
  uploadErrorBody: vi.fn(() => '{"sanitized":true}'),
}));

const upstream400 = Object.assign(new Error('400: Bad Request'), {
  extensions: {
    response: { url: 'http://collection-api/batch', status: 400, body: 'bad csv' },
  },
});

const post = (path: string, body: string, contentType = 'text/csv') =>
  new Promise<{ status: number; text: string; errors: Error[] }>((resolve) => {
    const errors: Error[] = [];
    const app = express();
    app.use(express.json());
    app.use((req: any, res, next) => {
      req.session = {};
      res.on('error', (e) => errors.push(e));
      next();
    });
    applyUploadEndpoint(app);
    const server = app.listen(0, () => {
      const req = http.request(
        {
          port: (server.address() as any).port,
          path,
          method: 'POST',
          headers: { 'content-type': contentType },
        },
        (res) => {
          let text = '';
          res.on('data', (c) => (text += c));
          res.on('end', () =>
            setImmediate(() => {
              server.close();
              resolve({ status: res.statusCode!, text, errors });
            })
          );
        }
      );
      req.end(body);
    });
  });

describe('mediafile upload endpoints', () => {
  beforeEach(() => {
    vi.mocked(rejectedWithoutToken).mockReset().mockResolvedValue(false);
    vi.mocked(AuthRESTDataSource).mockImplementation(function (this: any) {
      this.post = vi.fn().mockRejectedValue(upstream400);
    } as any);
  });

  it('/api/upload/batch stops when there is no valid token', async () => {
    vi.mocked(rejectedWithoutToken).mockImplementation(async (_req, res: any) => {
      res.status(401).end('{"message":"Upload failed."}');
      return true;
    });

    const result = await post('/api/upload/batch?filename=a.csv', 'a,b');

    expect(result.status).toBe(401);
    expect(AuthRESTDataSource).not.toHaveBeenCalled();
  });

  it.each([
    '/api/upload/batch?filename=a.csv&dry_run=1',
    '/api/upload/batch?filename=a.csv',
  ])('%s answers an upstream error once, sanitized', async (path) => {
    const result = await post(path, 'a,b');

    expect(result.status).toBe(400);
    expect(result.text).toBe('{"sanitized":true}');
    expect(uploadErrorBody).toHaveBeenCalledWith(upstream400);
    expect(result.errors).toEqual([]);
  });

  it('/api/upload/single answers an upstream error sanitized', async () => {
    const result = await post(
      '/api/upload/single?filename=a.jpg',
      '{"entityInput":{"metadata":[],"relations":[]}}',
      'application/json'
    );

    expect(result.status).toBe(400);
    expect(result.text).toBe('{"sanitized":true}');
  });
});
