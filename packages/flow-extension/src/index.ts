import { readFileSync } from 'node:fs';

export function loadCrmFlowExtensionManifest(): Record<string, unknown> {
  return JSON.parse(readFileSync(new URL('../crm.manifest.json', import.meta.url), 'utf8')) as Record<string, unknown>;
}
