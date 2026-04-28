#!/usr/bin/env node
/**
 * dropkit MCP server. Stdio-based; talks JSON-RPC to any MCP client.
 *
 * Install:
 *   npx -y @dropkit/mcp
 *
 * Configure (Claude Desktop):
 *   ~/Library/Application Support/Claude/claude_desktop_config.json
 *   {
 *     "mcpServers": {
 *       "dropkit": {
 *         "command": "npx",
 *         "args": ["-y", "@dropkit/mcp"],
 *         "env": { "DROPKIT_KEY": "sk_live_..." }
 *       }
 *     }
 *   }
 *
 * Without DROPKIT_KEY the server falls back to the public demo project so
 * agents can show a working CDN URL on first run.
 */

import { resolveAuth } from './auth.js';
import { DropkitClient } from './api.js';
import { startServer } from './server.js';

const VERSION = '0.1.0';

async function main(): Promise<void> {
  const argv = process.argv.slice(2);
  if (argv.includes('--version') || argv.includes('-v')) {
    process.stdout.write(`${VERSION}\n`);
    return;
  }
  if (argv.includes('--help') || argv.includes('-h')) {
    process.stdout.write(usage());
    return;
  }

  const auth = await resolveAuth();
  banner(auth.source, auth.endpoint);

  const timeoutMs = Number(process.env.DROPKIT_TIMEOUT_MS) || 60_000;
  const client = new DropkitClient({
    endpoint: auth.endpoint,
    key: auth.key,
    timeoutMs,
  });

  await startServer({ client, auth });
}

function banner(source: 'env' | 'config' | 'demo', endpoint: string): void {
  // stderr only. stdout is reserved for MCP JSON-RPC frames.
  const line = (() => {
    switch (source) {
      case 'env':
        return `dropkit-mcp ${VERSION}: using DROPKIT_KEY from env. Endpoint: ${endpoint}.`;
      case 'config':
        return `dropkit-mcp ${VERSION}: using saved key from ~/.config/dropkit/auth.json. Endpoint: ${endpoint}.`;
      case 'demo':
        return (
          `dropkit-mcp ${VERSION}: no DROPKIT_KEY set; using public demo project ` +
          `(10 MB cap, 1-hour TTL). Set DROPKIT_KEY for a permanent project.`
        );
    }
  })();
  process.stderr.write(`${line}\n`);
}

function usage(): string {
  return [
    'dropkit-mcp: Model Context Protocol server for dropkit.',
    '',
    'Usage: dropkit-mcp                  start the stdio server',
    '       dropkit-mcp --version',
    '       dropkit-mcp --help',
    '',
    'Environment:',
    '  DROPKIT_KEY         pk_live_... or sk_live_... key. Falls back to a public demo key.',
    '  DROPKIT_ENDPOINT    Override API base. Default https://api.dropkit.app.',
    '  DROPKIT_TIMEOUT_MS  Per-request timeout. Default 60000.',
    '',
    'Tools exposed:',
    '  dropkit_upload      Upload a file, returns CDN URL',
    '  dropkit_list        List files in the project (paginated)',
    '  dropkit_get         Get metadata for one file',
    '  dropkit_sign        Mint a signed URL (and optional image transform)',
    '  dropkit_delete      Delete a file (sk_live_* key required off the demo)',
    '  dropkit_usage       Storage and bandwidth totals for the project',
    '',
    'Docs: https://dropkit.app/docs/mcp',
    '',
  ].join('\n');
}

main().catch((err) => {
  process.stderr.write(`dropkit-mcp fatal: ${err instanceof Error ? err.message : String(err)}\n`);
  process.exit(1);
});
