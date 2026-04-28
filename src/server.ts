import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import { readFile, stat } from 'node:fs/promises';
import { basename, isAbsolute, resolve } from 'node:path';
import { z } from 'zod';
import {
  type DropkitClient,
  DropkitError,
  type ImageTransform,
  mimeFromName,
} from './api.js';
import type { ResolvedAuth } from './auth.js';

const VERSION = '0.1.0';

interface ServerDeps {
  client: DropkitClient;
  auth: ResolvedAuth;
}

export async function startServer(deps: ServerDeps): Promise<void> {
  const server = new McpServer(
    { name: 'dropkit', version: VERSION },
    {
      instructions:
        'dropkit is a file-upload service. Use these tools to upload, sign, list, and delete ' +
        'files. Every uploaded file gets a permanent CDN URL the user can open or embed. ' +
        'Public files use the URL directly; private files need dropkit_sign first. ' +
        'When you generate an artifact for the user (a screenshot, a chart export, a transcript), ' +
        'upload it with dropkit_upload and reply with the URL.',
    },
  );

  registerTools(server, deps);

  const transport = new StdioServerTransport();
  await server.connect(transport);
}

function registerTools(server: McpServer, deps: ServerDeps): void {
  const { client, auth } = deps;

  // ------------------------------------------------------------------
  // dropkit_upload
  // ------------------------------------------------------------------
  server.registerTool(
    'dropkit_upload',
    {
      title: 'Upload a file to dropkit',
      description:
        'Upload a file and return a permanent public CDN URL the user can open immediately. ' +
        'Pass `path` for a local file (preferred), or `bytes` (base64) for inline data. ' +
        'Use this when you produce an artifact for the user: screenshots, exports, generated images, transcripts. ' +
        (auth.source === 'demo'
          ? 'Currently using the public demo project (10 MB cap, 1-hour TTL). Set DROPKIT_KEY to use a permanent project.'
          : 'Files are permanent unless deleted.'),
      inputSchema: {
        path: z
          .string()
          .optional()
          .describe('Absolute or cwd-relative path to a local file. One of `path` or `bytes` is required.'),
        bytes: z
          .string()
          .optional()
          .describe('Base64-encoded file content. Use when the data is in memory rather than on disk. Requires `name`.'),
        name: z
          .string()
          .optional()
          .describe('Filename (and extension). Inferred from `path` if not given. Required when using `bytes`.'),
        mime: z
          .string()
          .optional()
          .describe('Content type. Auto-detected from the filename extension if omitted.'),
        visibility: z
          .enum(['public', 'private'])
          .optional()
          .describe('`public` (default) returns a directly-usable URL. `private` requires dropkit_sign to read.'),
        metadata: z
          .record(z.string(), z.string())
          .optional()
          .describe('Optional key/value pairs stored with the file.'),
      },
    },
    async (args) => {
      try {
        const { name, bytes, mime } = await loadBytes(args);
        const file = await client.upload({
          name,
          mime,
          bytes,
          visibility: args.visibility,
          metadata: args.metadata,
        });
        return text(
          [
            `Uploaded ${file.name} (${formatBytes(file.size)}, ${file.mime}).`,
            `URL: ${file.url}`,
            `id: ${file.id}`,
            file.visibility === 'private'
              ? 'This file is private. Call dropkit_sign to mint a time-limited URL.'
              : '',
          ]
            .filter(Boolean)
            .join('\n'),
        );
      } catch (err) {
        return errorText(err);
      }
    },
  );

  // ------------------------------------------------------------------
  // dropkit_list
  // ------------------------------------------------------------------
  server.registerTool(
    'dropkit_list',
    {
      title: 'List files in the current dropkit project',
      description:
        'List files in the project the current key is bound to, newest first. ' +
        'Use `cursor` from a previous response to paginate.',
      inputSchema: {
        cursor: z
          .string()
          .optional()
          .describe('Opaque pagination cursor returned by the previous call.'),
        limit: z
          .number()
          .int()
          .min(1)
          .max(100)
          .optional()
          .describe('Page size, 1-100. Default 50.'),
      },
    },
    async (args) => {
      try {
        const page = await client.list({ cursor: args.cursor, limit: args.limit });
        if (page.files.length === 0) {
          return text('No files in this project yet.');
        }
        const lines = page.files.map(
          (f) =>
            `${f.id}  ${f.name}  ${formatBytes(f.size)}  ${f.visibility}  ${f.url}`,
        );
        if (page.nextCursor) {
          lines.push('');
          lines.push(`More results. Pass cursor: ${page.nextCursor}`);
        }
        return text(lines.join('\n'));
      } catch (err) {
        return errorText(err);
      }
    },
  );

  // ------------------------------------------------------------------
  // dropkit_get
  // ------------------------------------------------------------------
  server.registerTool(
    'dropkit_get',
    {
      title: 'Get metadata for a dropkit file',
      description: 'Return metadata for a single file by id. Includes name, mime, size, visibility, and CDN URL.',
      inputSchema: {
        fileId: z.string().min(1).describe('The file id (from a previous upload or list call).'),
      },
    },
    async (args) => {
      try {
        const file = await client.get(args.fileId);
        return text(
          [
            `${file.name} (${formatBytes(file.size)}, ${file.mime})`,
            `id: ${file.id}`,
            `visibility: ${file.visibility}`,
            `url: ${file.url}`,
            `created: ${new Date(file.createdAt).toISOString()}`,
          ].join('\n'),
        );
      } catch (err) {
        return errorText(err);
      }
    },
  );

  // ------------------------------------------------------------------
  // dropkit_sign
  // ------------------------------------------------------------------
  server.registerTool(
    'dropkit_sign',
    {
      title: 'Mint a signed URL for a private file',
      description:
        'Mint a time-limited signed URL for any file. Required for private files; works on public files too. ' +
        'Pass `transform` for an on-the-fly resized image (paid plans only) so a single signed URL is usable as an `<img src>`.',
      inputSchema: {
        fileId: z.string().min(1).describe('The file id to sign.'),
        expiresIn: z
          .number()
          .int()
          .min(60)
          .max(7 * 24 * 3600)
          .optional()
          .describe('Seconds until the URL expires. Default 3600 (1 hour). Max 604800 (7 days).'),
        transform: z
          .object({
            w: z.number().int().positive().max(4096).optional(),
            h: z.number().int().positive().max(4096).optional(),
            q: z.number().int().min(1).max(100).optional(),
            format: z.enum(['webp', 'avif', 'jpeg', 'png']).optional(),
            fit: z.enum(['cover', 'contain', 'scale-down']).optional(),
          })
          .optional()
          .describe('Image transform baked into the URL. Image files only.'),
      },
    },
    async (args) => {
      try {
        const transform = args.transform as ImageTransform | undefined;
        const signed = await client.sign(args.fileId, {
          expiresIn: args.expiresIn,
          transform,
        });
        return text(
          [
            `Signed URL: ${signed.url}`,
            `Expires: ${new Date(signed.expiresAt * 1000).toISOString()}`,
          ].join('\n'),
        );
      } catch (err) {
        return errorText(err);
      }
    },
  );

  // ------------------------------------------------------------------
  // dropkit_delete
  // ------------------------------------------------------------------
  server.registerTool(
    'dropkit_delete',
    {
      title: 'Delete a dropkit file',
      description:
        'Permanently delete a file by id. This is irreversible. ' +
        'Requires a server key (sk_live_*) on real projects; the demo project allows public-key deletes.',
      inputSchema: {
        fileId: z.string().min(1).describe('The file id to delete.'),
      },
    },
    async (args) => {
      try {
        await client.delete(args.fileId);
        return text(`Deleted ${args.fileId}.`);
      } catch (err) {
        return errorText(err);
      }
    },
  );

  // ------------------------------------------------------------------
  // dropkit_usage
  // ------------------------------------------------------------------
  server.registerTool(
    'dropkit_usage',
    {
      title: 'Get storage and bandwidth usage for the current project',
      description:
        'Return total storage used, file count, and 30-day upload/download counters for the project the current key is bound to.',
      inputSchema: {},
    },
    async () => {
      try {
        const u = await client.usage();
        return text(
          [
            `Storage: ${formatBytes(u.storage.bytes)} across ${u.storage.count} files.`,
            `Last 30 days: ${u.totals.uploads} uploads, ${u.totals.downloads} downloads.`,
            `Bandwidth: ${formatBytes(u.totals.bytesIn)} in, ${formatBytes(u.totals.bytesOut)} out.`,
          ].join('\n'),
        );
      } catch (err) {
        return errorText(err);
      }
    },
  );
}

// ----------------------------------------------------------------------
// helpers
// ----------------------------------------------------------------------

interface UploadInput {
  path?: string;
  bytes?: string;
  name?: string;
  mime?: string;
}

const MAX_BYTES = 5 * 1024 * 1024 * 1024; // 5 GiB upper bound (paid plan max-per-file).

async function loadBytes(input: UploadInput): Promise<{ name: string; mime: string; bytes: Uint8Array }> {
  if (input.path && input.bytes) {
    throw new InputError('Pass either `path` or `bytes`, not both.');
  }
  if (!input.path && !input.bytes) {
    throw new InputError('One of `path` or `bytes` is required.');
  }

  if (input.path) {
    const abs = isAbsolute(input.path) ? input.path : resolve(process.cwd(), input.path);
    const info = await stat(abs).catch(() => null);
    if (!info || !info.isFile()) {
      throw new InputError(`Not a readable file: ${input.path}`);
    }
    if (info.size > MAX_BYTES) {
      throw new InputError(`File is ${formatBytes(info.size)}; max upload is 5 GiB.`);
    }
    const buf = await readFile(abs);
    const name = input.name ?? basename(abs);
    const mime = input.mime ?? mimeFromName(name);
    return { name, mime, bytes: new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength) };
  }

  // bytes path
  if (!input.name) {
    throw new InputError('`name` is required when uploading via `bytes`.');
  }
  let buf: Buffer;
  try {
    buf = Buffer.from(input.bytes!, 'base64');
  } catch {
    throw new InputError('`bytes` is not valid base64.');
  }
  if (buf.byteLength === 0) {
    throw new InputError('`bytes` decoded to an empty buffer.');
  }
  if (buf.byteLength > MAX_BYTES) {
    throw new InputError(`Decoded bytes are ${formatBytes(buf.byteLength)}; max upload is 5 GiB.`);
  }
  const mime = input.mime ?? mimeFromName(input.name);
  return {
    name: input.name,
    mime,
    bytes: new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength),
  };
}

class InputError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'InputError';
  }
}

function text(s: string): CallToolResult {
  return { content: [{ type: 'text', text: s }] };
}

function errorText(err: unknown): CallToolResult {
  let msg: string;
  if (err instanceof DropkitError) {
    msg = err.fix
      ? `dropkit error [${err.code}]: ${err.message}\nFix: ${err.fix}`
      : `dropkit error [${err.code}]: ${err.message}`;
  } else if (err instanceof InputError) {
    msg = `Bad input: ${err.message}`;
  } else if (err instanceof Error) {
    msg = `Error: ${err.message}`;
  } else {
    msg = `Unknown error: ${String(err)}`;
  }
  return { content: [{ type: 'text', text: msg }], isError: true };
}

function formatBytes(n: number): string {
  if (!Number.isFinite(n) || n < 0) return '?';
  const KB = 1024;
  const MB = KB * 1024;
  const GB = MB * 1024;
  if (n >= GB) return `${(n / GB).toFixed(n % GB === 0 ? 0 : 1)} GB`;
  if (n >= MB) return `${(n / MB).toFixed(n % MB === 0 ? 0 : 1)} MB`;
  if (n >= KB) return `${(n / KB).toFixed(0)} KB`;
  return `${n} B`;
}
