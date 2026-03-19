import { useQuery } from '@tanstack/react-query';
import { useState, useCallback, useMemo, useEffect } from 'react';
import { sessionsApi } from '@/shared/lib/api';
import type { Session } from 'shared/types';

interface UseWorkspaceSessionsOptions {
  enabled?: boolean;
}

/** Discriminated union for session selection state */
export type SessionSelection =
  | { mode: 'existing'; sessionId: string; workspaceId: string | undefined }
  | { mode: 'new'; workspaceId: string | undefined };

interface UseWorkspaceSessionsResult {
  sessions: Session[];
  selectedSession: Session | undefined;
  selectedSessionId: string | undefined;
  selectSession: (sessionId: string) => void;
  selectLatestSession: () => void;
  isLoading: boolean;
  /** Whether user is creating a new session */
  isNewSessionMode: boolean;
  /** Enter new session mode */
  startNewSession: () => void;
}

/**
 * Hook for managing sessions within a workspace.
 * Fetches all sessions for a workspace and provides session switching capability.
 * Sessions are ordered by most recently used (latest non-dev server execution first).
 */
export function useWorkspaceSessions(
  workspaceId: string | undefined,
  options: UseWorkspaceSessionsOptions = {}
): UseWorkspaceSessionsResult {
  const { enabled = true } = options;
  const [selection, setSelection] = useState<SessionSelection | undefined>(
    undefined
  );
  const [cachedSessions, setCachedSessions] = useState<Session[]>([]);

  const { data, isLoading } = useQuery<Session[]>({
    queryKey: ['workspaceSessions', workspaceId],
    queryFn: () => sessionsApi.getByWorkspace(workspaceId!),
    enabled: enabled && !!workspaceId,
  });

  useEffect(() => {
    setCachedSessions([]);
  }, [workspaceId]);

  useEffect(() => {
    if (!data) {
      return;
    }

    if (data.length > 0) {
      setCachedSessions(data);
      return;
    }

    if (!isLoading) {
      setCachedSessions([]);
    }
  }, [data, isLoading]);

  const sessions = useMemo(() => {
    if (data && data.length > 0) {
      return data;
    }
    if (data && data.length === 0 && !isLoading) {
      return data;
    }
    return cachedSessions;
  }, [data, isLoading, cachedSessions]);

  const scopedSelection =
    selection && selection.workspaceId === workspaceId ? selection : undefined;

  const hasSelectedSession =
    scopedSelection?.mode === 'existing' &&
    sessions.some((session) => session.id === scopedSelection.sessionId);

  const isNewSessionMode =
    scopedSelection?.mode === 'new' || (!isLoading && sessions.length === 0);

  const selectedSessionId = isNewSessionMode
    ? undefined
    : hasSelectedSession
      ? scopedSelection.sessionId
      : sessions[0]?.id;

  const selectedSession = useMemo(
    () => sessions.find((s) => s.id === selectedSessionId),
    [sessions, selectedSessionId]
  );

  const selectSession = useCallback(
    (sessionId: string) => {
      setSelection({ mode: 'existing', sessionId, workspaceId });
    },
    [workspaceId]
  );

  const selectLatestSession = useCallback(() => {
    if (sessions.length > 0) {
      setSelection({
        mode: 'existing',
        sessionId: sessions[0].id,
        workspaceId,
      });
    }
  }, [sessions, workspaceId]);

  const startNewSession = useCallback(() => {
    setSelection({ mode: 'new', workspaceId });
  }, [workspaceId]);

  return {
    sessions,
    selectedSession,
    selectedSessionId,
    selectSession,
    selectLatestSession,
    isLoading,
    isNewSessionMode,
    startNewSession,
  };
}
