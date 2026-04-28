/**
 * Thin client for the dropkit /v1 REST API. Zero deps on @dropkit/sdk so the
 * MCP server can ship and version independently.
 *
 * Wire format reference: https://dropkit.app/llms.txt
 */

export interface DropkitErrorShape {
  code: string;
  message: string;
  fix?: string;
}

export class DropkitError extends Error {
  readonly code: string;
  readonly fix?: string;
  readonly status: number;
  constructor(status: number, body: DropkitErrorShape) {
    super(body.message);
    this.name = 'DropkitError';
    this.code = body.code;
    this.fix = body.fix;
    this.status = status;
  }
}

export interface FileListItem {
  id: string;
  name: string;
  mime: string;
  size: number;
  createdAt: number;
  visibility: 'public' | 'private';
  url: string;
  metadata?: Record<string, string>;
}

export interface ListFilesResponse {
  files: FileListItem[];
  nextCursor: string | null;
}

export interface UploadedFile {
  id: string;
  url: string;
  name: string;
  size: number;
  mime: string;
  visibility: 'public' | 'private';
}

export interface ImageTransform {
  w?: number;
  h?: number;
  q?: number;
  format?: 'webp' | 'avif' | 'jpeg' | 'png';
  fit?: 'cover' | 'contain' | 'scale-down';
}

export interface SignedUrl {
  url: string;
  expiresAt: number;
}

export interface UsageReport {
  storage: { bytes: number; count: number };
  totals: { uploads: number; downloads: number; bytesIn: number; bytesOut: number };
  days: Array<{ date: string; uploads: number; downloads: number; bytesIn: number; bytesOut: number }>;
}

interface ClientOptions {
  endpoint: string;
  key: string;
  timeoutMs?: number;
}

export class DropkitClient {
  private endpoint: string;
  private key: string;
  private timeoutMs: number;

  constructor(opts: ClientOptions) {
    this.endpoint = opts.endpoint.replace(/\/$/, '');
    this.key = opts.key;
    this.timeoutMs = opts.timeoutMs ?? 60_000;
  }

  async list(opts: { cursor?: string; limit?: number } = {}): Promise<ListFilesResponse> {
    const params = new URLSearchParams();
    if (opts.cursor) params.set('cursor', opts.cursor);
    if (opts.limit !== undefined) params.set('limit', String(opts.limit));
    const qs = params.toString();
    return this.request('GET', `/v1/files${qs ? `?${qs}` : ''}`);
  }

  async get(fileId: string): Promise<FileListItem & { status?: string }> {
    return this.request('GET', `/v1/files/${encodeURIComponent(fileId)}`);
  }

  async sign(
    fileId: string,
    opts: { expiresIn?: number; transform?: ImageTransform } = {},
  ): Promise<SignedUrl> {
    return this.request('POST', `/v1/files/${encodeURIComponent(fileId)}/sign`, opts);
  }

  async delete(fileId: string): Promise<void> {
    await this.request('DELETE', `/v1/files/${encodeURIComponent(fileId)}`);
  }

  async usage(): Promise<UsageReport> {
    return this.request('GET', '/v1/usage');
  }

  /**
   * Upload via the signed-URL flow. Works for any size from 1 byte up to the
   * caller's plan max-per-file (5 GiB on paid plans, 100 MiB on free, 10 MiB
   * on demo). One code path keeps things simple.
   */
  async upload(input: {
    name: string;
    mime: string;
    bytes: Uint8Array;
    visibility?: 'public' | 'private';
    metadata?: Record<string, string>;
  }): Promise<UploadedFile> {
    const visibility = input.visibility ?? 'public';
    const sign = (await this.request('POST', '/v1/uploads/sign', {
      name: input.name,
      mime: input.mime,
      size: input.bytes.byteLength,
      visibility,
      metadata: input.metadata,
    })) as {
      fileId: string;
      uploadUrl: string;
      uploadHeaders: Record<string, string>;
      publicUrl: string;
      expiresAt: number;
    };

    const putRes = await this.fetchWithTimeout(sign.uploadUrl, {
      method: 'PUT',
      headers: sign.uploadHeaders,
      // Node's fetch accepts Uint8Array at runtime; the lib type is narrower.
      body: input.bytes as unknown as ArrayBuffer,
    });
    if (!putRes.ok) {
      const text = await putRes.text().catch(() => '');
      throw new DropkitError(putRes.status, {
        code: 'upload_failed',
        message: `R2 PUT failed with ${putRes.status}.`,
        fix: text ? `Upstream said: ${text.slice(0, 200)}` : 'Check network and retry.',
      });
    }

    const complete = (await this.request(
      'POST',
      `/v1/uploads/${encodeURIComponent(sign.fileId)}/complete`,
    )) as { file: { id: string; name: string; mime: string; size: number }; publicUrl: string };

    return {
      id: complete.file.id,
      url: complete.publicUrl,
      name: complete.file.name,
      size: complete.file.size,
      mime: complete.file.mime,
      visibility,
    };
  }

  private async request<T = unknown>(method: string, path: string, body?: unknown): Promise<T> {
    const headers: Record<string, string> = { authorization: `Bearer ${this.key}` };
    let bodyInit: string | undefined;
    if (body !== undefined) {
      headers['content-type'] = 'application/json';
      bodyInit = JSON.stringify(body);
    }

    const res = await this.fetchWithTimeout(`${this.endpoint}${path}`, {
      method,
      headers,
      body: bodyInit,
    });

    if (!res.ok) {
      const payload = (await res.json().catch(() => ({}))) as { error?: DropkitErrorShape };
      throw new DropkitError(
        res.status,
        payload.error ?? { code: `http_${res.status}`, message: `Request failed (${res.status}).` },
      );
    }

    if (res.status === 204) return undefined as T;
    return (await res.json()) as T;
  }

  private async fetchWithTimeout(url: string, init: RequestInit): Promise<Response> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.timeoutMs);
    try {
      return await fetch(url, { ...init, signal: controller.signal });
    } catch (err) {
      if (err instanceof Error && err.name === 'AbortError') {
        throw new DropkitError(0, {
          code: 'timeout',
          message: `Request to ${url} exceeded ${this.timeoutMs}ms.`,
          fix: 'Retry, or check network. Large uploads may need DROPKIT_TIMEOUT_MS raised.',
        });
      }
      throw err;
    } finally {
      clearTimeout(timer);
    }
  }
}

const EXT_MIME: Record<string, string> = {
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  gif: 'image/gif',
  webp: 'image/webp',
  avif: 'image/avif',
  svg: 'image/svg+xml',
  heic: 'image/heic',
  pdf: 'application/pdf',
  mp4: 'video/mp4',
  mov: 'video/quicktime',
  webm: 'video/webm',
  mp3: 'audio/mpeg',
  wav: 'audio/wav',
  ogg: 'audio/ogg',
  m4a: 'audio/mp4',
  txt: 'text/plain',
  md: 'text/markdown',
  csv: 'text/csv',
  json: 'application/json',
  html: 'text/html',
  css: 'text/css',
  js: 'application/javascript',
  zip: 'application/zip',
};

export function mimeFromName(name: string): string {
  const dot = name.lastIndexOf('.');
  if (dot < 0) return 'application/octet-stream';
  const ext = name.slice(dot + 1).toLowerCase();
  return EXT_MIME[ext] ?? 'application/octet-stream';
}
