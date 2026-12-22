import { readdirSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

export function loadCrmFlowExtensionManifest(): Record<string, unknown> {
  return JSON.parse(readFileSync(new URL('../crm.manifest.json', import.meta.url), 'utf8')) as Record<string, unknown>;
}

export function loadCrmFlowTemplates(): Array<Record<string, unknown>> {
  const dir = fileURLToPath(new URL('../templates', import.meta.url));
  return readdirSync(dir)
    .filter((f) => f.endsWith('.flow.json'))
    .sort()
    .map((f) => JSON.parse(readFileSync(new URL(`../templates/${f}`, import.meta.url), 'utf8')) as Record<string, unknown>);
}
