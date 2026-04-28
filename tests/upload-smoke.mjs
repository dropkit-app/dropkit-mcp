#!/usr/bin/env node
/**
 * End-to-end: upload a tiny file via the MCP server (demo key path) and
 * confirm we get a real cdn.dropkit.app URL back. Hits production.
 */
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const here = dirname(fileURLToPath(import.meta.url));
const bin = join(here, '..', 'dist', 'index.js');

const child = spawn('node', [bin], { stdio: ['pipe', 'pipe', 'pipe'] });

let buffer = '';
const responses = new Map();
child.stdout.on('data', (chunk) => {
  buffer += chunk.toString('utf-8');
  for (;;) {
    const nl = buffer.indexOf('\n');
    if (nl < 0) break;
    const line = buffer.slice(0, nl).trim();
    buffer = buffer.slice(nl + 1);
    if (!line) continue;
    const msg = JSON.parse(line);
    if (msg.id !== undefined) {
      const r = responses.get(msg.id);
      if (r) {
        responses.delete(msg.id);
        r(msg);
      }
    }
  }
});
child.stderr.on('data', (c) => process.stderr.write(`[stderr] ${c}`));

let nextId = 1;
function call(method, params) {
  const id = nextId++;
  return new Promise((resolve) => {
    responses.set(id, resolve);
    child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
  });
}
function notify(method) {
  child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', method })}\n`);
}

async function main() {
  await call('initialize', {
    protocolVersion: '2024-11-05',
    capabilities: {},
    clientInfo: { name: 'upload-smoke', version: '0' },
  });
  notify('notifications/initialized');

  const payload = `dropkit-mcp smoke ${new Date().toISOString()}\n`;
  const b64 = Buffer.from(payload, 'utf-8').toString('base64');
  const result = await call('tools/call', {
    name: 'dropkit_upload',
    arguments: { bytes: b64, name: 'mcp-smoke.txt', mime: 'text/plain' },
  });
  const text = result.result?.content?.[0]?.text ?? '';
  if (result.result?.isError) throw new Error(`upload tool isError: ${text}`);
  const urlMatch = text.match(/https:\/\/cdn\.dropkit\.app\/[a-z0-9]+/);
  if (!urlMatch) throw new Error(`no cdn URL in result: ${text}`);
  console.log(`OK upload: ${urlMatch[0]}`);

  // verify the URL actually serves the bytes back
  const fetched = await fetch(urlMatch[0]);
  if (!fetched.ok) throw new Error(`CDN GET failed: ${fetched.status}`);
  const got = await fetched.text();
  if (got !== payload) throw new Error(`CDN body mismatch:\nexpected: ${payload}\ngot: ${got}`);
  console.log(`OK CDN round-trip (${got.length} bytes)`);

  child.kill();
  await once(child, 'exit');
  console.log('PASS');
}

main().catch((err) => {
  console.error('FAIL', err);
  child.kill();
  process.exit(1);
});
