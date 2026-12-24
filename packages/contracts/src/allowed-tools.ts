import { z } from 'zod';

const toolNameSchema = z
  .string()
  .max(128)
  .regex(
    /^[A-Za-z][A-Za-z0-9_.:-]*$/,
    'Each allowed tool must be an exact tool name; wildcards, spaces and empty strings are rejected',
  );

/** The exact tool names an agent principal may call. Omitted means none. */
export const allowedToolsSchema = z.array(toolNameSchema).max(128).default([]);

export function validateAllowedTools(tools: unknown): string[] {
  return allowedToolsSchema.parse(tools);
}
