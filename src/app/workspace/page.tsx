'use client';

/**
 * @fileoverview Route entry point for `/workspace`.
 * Wraps `WorkspaceContent` in a React `Suspense` boundary because it reads
 * query string parameters via `useSearchParams()`.
 */

import React, { Suspense } from 'react';
import WorkspaceContent from './WorkspaceContent';

/**
 * Workspace page component with a suspense loading fallback.
 */
export default function WorkspacePage() {
  return (
    <Suspense
      fallback={
        <div className="flex-1 p-6 text-xs text-slate-500 font-mono bg-slate-950 flex items-center justify-center">
          <span className="animate-pulse">Loading workspace dependencies...</span>
        </div>
      }
    >
      <WorkspaceContent />
    </Suspense>
  );
}
