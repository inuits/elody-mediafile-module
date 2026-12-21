import { Express, Response, Request, NextFunction } from 'express';
import { getCurrentEnvironment, fetchWithTokenRefresh, extractErrorCode } from 'base-graphql';
import { Environment } from 'base-graphql';
import { Collection } from '../generated-types/type-defs';
import {
  createProxyMiddleware,
  responseInterceptor,
} from 'http-proxy-middleware';
import nodeFetch from 'node-fetch';
import { pipeline } from 'node:stream';

function extractIdFromMediafilePath(path: string): string | null {
  const regex = /\/api\/mediafile\/([a-f\d-]+)-[^\/]+$/;
  const match = path.match(regex);

  return match ? match[1] : null;
}

export const addHeaders = (proxyReq: any, req: Request, res: Response) => {
  const env: Environment = getCurrentEnvironment();
  const mediafileId = extractIdFromMediafilePath(req.originalUrl);
  if (mediafileId)
    res.setHeader(
      'Link',
      `${env?.api.collectionApiUrl}${Collection.Entities}/${mediafileId} ; rel="describedby" type="application/json"`
    );
};

const pump = (reader: any, res: any) => {
  reader
    .read()
    .then(({ done, value }: { done: any; value: any }) => {
      if (done) {
        reader.releaseLock();
        res.end();
        return;
      }
      res.write(value);
      pump(reader, res);
    })
    .catch((error: any) => {
      console.error('Error:', error);
      res.status(500).end(JSON.stringify({ error: 'Internal Server Error' }));
    });
};

const getDownloadUrlForMediafile = async (
  mediafileId: string,
  req: Request,
  environment: Environment,
  kind: 'transcode' | 'original' = 'transcode'
): Promise<string> => {
  try {
    const downloadUrls = await fetchWithTokenRefresh(
      `${environment.api.collectionApiUrl}/mediafiles/${mediafileId}/download-urls`,
      { method: 'GET' },
      req
    );
    const response: any = await downloadUrls.json();
    if (kind === 'transcode') return response['transcode_file_location'];
    else return response['original_file_location'];
  } catch (e) {
    console.error(e);
    return JSON.stringify(e);
  }
};

export const resolveExternalDownloadUrlToInternalUrl = (
  downloadUrl: string,
  environment: Environment
): string => {
  const externalToInternal = [
    [environment.api.storageApiUrlExt, environment.api.storageApiUrl],
    [environment.api.iiifUrlFrontend, environment.api.iiifUrl],
  ];
  for (const [externalUrl, internalUrl] of externalToInternal) {
    const externalPrefix = externalUrl.replace(/\/+$/, '');
    if (downloadUrl.startsWith(`${externalPrefix}/`))
      return internalUrl.replace(/\/+$/, '') + downloadUrl.slice(externalPrefix.length);
  }
  return downloadUrl;
};

const applyMediaFileEndpoint = (app: Express, environment: Environment) => {
  app.use(
    ['/api/mediafile/*', '/api/mediafile/download-with-ticket'],
    async (req: Request, res: Response, next: NextFunction) => {
      try {
        const urlWithoutParams = req.originalUrl.split('?')[0].split('/').filter(Boolean);
        const filename = urlWithoutParams.at(-1);
        if (!filename) throw new Error('Invalid URL');

        const isOriginal = req.query.original === 'true';
        const originalFilename = req.query.originalFilename as string | undefined;
        const kind = isOriginal ? 'original' : 'transcode';

        const downloadUrl = await getDownloadUrlForMediafile(filename, req, environment, kind);
        if (!downloadUrl) throw new Error('Invalid URL returned from helper');

        const internalUrl = resolveExternalDownloadUrlToInternalUrl(downloadUrl, environment);
        const range = req.headers.range;
        const fileResponse = await nodeFetch(internalUrl, {
          headers: range ? { Range: range } : {},
        });
        if (!fileResponse.ok) throw new Error(`Upstream error: ${fileResponse.status}`);

        res.status(fileResponse.status);

        const contentType = fileResponse.headers.get('content-type') || '';
        res.setHeader('Content-Type', contentType);

        for (const header of ['Content-Length', 'Content-Range', 'Accept-Ranges']) {
          const value = fileResponse.headers.get(header.toLowerCase());
          if (value) res.setHeader(header, value);
        }

        const storedExtension = downloadUrl.split(/[?#]/)[0].split('/').pop()?.match(/\.([^.]+)$/)?.[1];
        const extension = storedExtension || contentType.split('/')[1] || '';
        if (originalFilename && extension) {
          res.setHeader('Content-Disposition', `attachment; filename="${originalFilename}.${extension}"`);
        }

        // pipeline, not pipe: a client that disconnects (seeking, aborted range
        // requests) must close the upstream response too, or its unread data
        // stays in the kernel's socket buffers until the pod is OOM-killed
        pipeline(fileResponse.body!, res, (error: any) => {
          if (error && error.code !== 'ERR_STREAM_PREMATURE_CLOSE')
            console.error('Mediafile stream failed:', error.message);
        });
      } catch (error) {
        next(error);
      }
    }
  );

  app.use(
    '/api/iiif*.json',
    createProxyMiddleware({
      target: environment.api.iiifUrl,
      changeOrigin: true,
      selfHandleResponse: true,
      pathRewrite: (path: string, req: Request) => {
        return `${req.originalUrl.replace('/api', '')}`;
      },
      onProxyReq: (proxyReq, req, res) => {
        addHeaders(proxyReq, req, res);
      },
      onProxyRes: responseInterceptor(
        async (responseBuffer, proxyRes, req, res) => {
          try {
            const response = JSON.parse(responseBuffer.toString('utf8'));

            const idUrl = new URL(response.id);

            const updatedPath = idUrl.pathname.replace(
              /^\/iiif\/(?:image\/iiif\/|((\d+)\/))/,
              (_match, p1) => `/api/iiif/${p1 || ''}`
            );

            response.id = `${idUrl.origin}${updatedPath}`;

            return JSON.stringify(response);
          } catch (err) {
            console.error('Failed to rewrite IIIF id:', err);
            return responseBuffer;
          }
        }
      ),

      onError: (err, req, res) => {
        console.error('Proxy error:', err);
        res.status(500).send(err);
      },
    })
  );

  app.use('/api/iiif/*', async (req, res) => {
    const target = `${environment.api.iiifUrl}${req.originalUrl.replace('/api', '')}`;
    try {
      // If the caller already provided an Authorization header (e.g. a
      // service-to-service client like canopy-generator using its own
      // scoped JWT), pass it through as-is. Otherwise fall back to the
      // dashboard's session-based token. This keeps the proxy generic —
      // no tenant flags or referer heuristics.
      const incomingAuth = req.headers.authorization as string | undefined;
      const response = incomingAuth
        ? await fetch(target, { method: 'GET', headers: { Authorization: incomingAuth } })
        : await fetchWithTokenRefresh(target, { method: 'GET' }, req);

      if (!response.ok) {
        throw response;
      }

      const blob = await response.blob();
      res.setHeader('Content-Type', blob.type);
      // @ts-ignore
      const reader = blob.stream().getReader();

      pump(reader, res);
    } catch (error: any) {
      res
        .status(extractErrorCode(error))
        .set({
          'Cache-Control': 'no-store',
          Pragma: 'no-cache',
        })
        .end(JSON.stringify(error));
    }
  });
};

export default applyMediaFileEndpoint;
