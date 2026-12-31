'use client';

import { createContext, useContext, type ReactNode } from 'react';

export const RememberRecord = createContext<((slug: string, id: string, title: string, subtitle?: string) => void) | null>(null);

export const TitleTools = createContext<{ create?: ReactNode; notices?: ReactNode }>({});

export function NewRecord() {
  return useContext(TitleTools).create;
}

export function Notices() {
  return useContext(TitleTools).notices;
}

// Directory tasks and portalled panels share the same live write check.
export const DirectoryAccess = createContext<{
  paused: boolean;
  canWrite: () => boolean;
  recovery: ReactNode;
}>({ paused: false, canWrite: () => true, recovery: null });

export function useDirectoryAccess() {
  return useContext(DirectoryAccess);
}
