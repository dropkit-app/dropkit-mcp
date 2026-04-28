import { readFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';

/**
 * Bundled demo key. Identical to the one shipped with @dropkit/cli and
 * @dropkit/sdk. Routes uploads to the public `demo_public` project: 10 MB
 * per file, 50 GB global cap, 1-hour TTL, 5 uploads/IP/min.
 *
 * Defined here (not imported) so the MCP server has zero runtime deps on
 * the SDK package. If this string ever changes upstream, mirror it here.
 */
export const DEMO_PUBLIC_KEY = 'pk_demo_dropkit_try_0001' as const;

export const DEFAULT_ENDPOINT = 'https://api.dropkit.app';

export interface ResolvedAuth {
  key: string;
  source: 'env' | 'config' | 'demo';
  endpoint: string;
}

interface CliConfigShape {
  apiBase?: string;
  defaultProject?: { key?: string };
}

/**
 * Resolve the dropkit key the MCP server should use.
 *
 * Precedence (matches @dropkit/cli):
 *   1. DROPKIT_KEY env var
 *   2. ~/.config/dropkit/auth.json `defaultProject.key`
 *   3. bundled demo key (zero-config first run)
 *
 * Endpoint precedence:
 *   1. DROPKIT_ENDPOINT env var
 *   2. config file `apiBase`
 *   3. https://api.dropkit.app
 */
export async function resolveAuth(): Promise<ResolvedAuth> {
  const config = await readCliConfig();
  const endpoint = process.env.DROPKIT_ENDPOINT ?? config?.apiBase ?? DEFAULT_ENDPOINT;

  const envKey = process.env.DROPKIT_KEY;
  if (envKey) return { key: envKey, source: 'env', endpoint };

  const cfgKey = config?.defaultProject?.key;
  if (cfgKey) return { key: cfgKey, source: 'config', endpoint };

  return { key: DEMO_PUBLIC_KEY, source: 'demo', endpoint };
}

async function readCliConfig(): Promise<CliConfigShape | null> {
  const path = join(homedir(), '.config', 'dropkit', 'auth.json');
  try {
    const raw = await readFile(path, 'utf-8');
    return JSON.parse(raw) as CliConfigShape;
  } catch {
    return null;
  }
}
