import { buildConsoleSignOut, readConsoleConfig } from '@/lib/console-session';

export async function POST() {
  let cfg = null;
  try {
    cfg = readConsoleConfig();
  } catch {
    cfg = null;
  }
  return buildConsoleSignOut(cfg);
}
