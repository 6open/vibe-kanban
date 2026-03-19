import { useCallback, useEffect, useState } from 'react';
import { useJsonPatchWsStream } from '@/shared/hooks/useJsonPatchWsStream';
import type { ExecutionProcess } from 'shared/types';

type ExecutionProcessState = {
  execution_processes: Record<string, ExecutionProcess>;
};

interface UseExecutionProcessesResult {
  executionProcesses: ExecutionProcess[];
  executionProcessesById: Record<string, ExecutionProcess>;
  isAttemptRunning: boolean;
  isLoading: boolean;
  isConnected: boolean;
  error: string | null;
}

/**
 * Stream execution processes for a session via WebSocket (JSON Patch) and expose as array + map.
 * Server sends initial snapshot: replace /execution_processes with an object keyed by id.
 * Live updates arrive at /execution_processes/<id> via add/replace/remove operations.
 */
export const useExecutionProcesses = (
  sessionId: string | undefined,
  opts?: { showSoftDeleted?: boolean }
): UseExecutionProcessesResult => {
  const showSoftDeleted = opts?.showSoftDeleted;
  let endpoint: string | undefined;

  if (sessionId) {
    const params = new URLSearchParams({ session_id: sessionId });
    if (typeof showSoftDeleted === 'boolean') {
      params.set('show_soft_deleted', String(showSoftDeleted));
    }
    endpoint = `/api/execution-processes/stream/session/ws?${params.toString()}`;
  }

  const initialData = useCallback(
    (): ExecutionProcessState => ({ execution_processes: {} }),
    []
  );

  const { data, isConnected, isInitialized, error } =
    useJsonPatchWsStream<ExecutionProcessState>(
      endpoint,
      !!sessionId,
      initialData
    );

  const streamedExecutionProcesses = Object.values(
    data?.execution_processes ?? {}
  ).sort(
    (a, b) =>
      new Date(a.created_at as unknown as string).getTime() -
      new Date(b.created_at as unknown as string).getTime()
  );
  const streamedExecutionProcessesForSession = sessionId
    ? streamedExecutionProcesses.filter(
        (executionProcess) => executionProcess.session_id === sessionId
      )
    : streamedExecutionProcesses;

  const [fallbackExecutionProcesses, setFallbackExecutionProcesses] = useState<
    ExecutionProcess[]
  >([]);
  const [hasResolvedFallbackFetch, setHasResolvedFallbackFetch] =
    useState(false);

  useEffect(() => {
    setFallbackExecutionProcesses([]);
    setHasResolvedFallbackFetch(false);
  }, [sessionId]);

  useEffect(() => {
    if (!sessionId) return;
    if (isInitialized && streamedExecutionProcessesForSession.length > 0) {
      return;
    }

    let cancelled = false;
    const timeoutId = window.setTimeout(async () => {
      try {
        const params = new URLSearchParams({ session_id: sessionId });
        if (typeof showSoftDeleted === 'boolean') {
          params.set('show_soft_deleted', String(showSoftDeleted));
        }
        const response = await fetch(`/api/execution-processes?${params}`);
        if (!response.ok) return;
        const payload = (await response.json()) as {
          success?: boolean;
          data?: ExecutionProcess[];
        };
        if (!payload?.success || !Array.isArray(payload.data)) return;
        if (cancelled) return;
        setFallbackExecutionProcesses(payload.data);
      } catch {
        // ignore fallback errors; websocket remains source of truth
      } finally {
        if (!cancelled) {
          setHasResolvedFallbackFetch(true);
        }
      }
    }, 1_500);

    return () => {
      cancelled = true;
      window.clearTimeout(timeoutId);
    };
  }, [
    sessionId,
    showSoftDeleted,
    isInitialized,
    streamedExecutionProcessesForSession.length,
  ]);

  // Scope both data sources to the active session first, then pick source.
  // This avoids stale stream snapshots from a previous session masking
  // correctly fetched fallback data for the current session.
  const fallbackExecutionProcessesForSession = sessionId
    ? fallbackExecutionProcesses.filter(
        (executionProcess) => executionProcess.session_id === sessionId
      )
    : fallbackExecutionProcesses;

  const executionProcesses =
    streamedExecutionProcessesForSession.length > 0
      ? streamedExecutionProcessesForSession
      : fallbackExecutionProcessesForSession;

  const executionProcessesById = executionProcesses.reduce<
    Record<string, ExecutionProcess>
  >((processesById, executionProcess) => {
    processesById[executionProcess.id] = executionProcess;
    return processesById;
  }, {});

  const isAttemptRunning = executionProcesses.some(
    (process) =>
      (process.run_reason === 'codingagent' ||
        process.run_reason === 'setupscript' ||
        process.run_reason === 'cleanupscript' ||
        process.run_reason === 'archivescript') &&
      process.status === 'running'
  );
  const isLoading =
    !!sessionId &&
    !isInitialized &&
    !error &&
    fallbackExecutionProcesses.length === 0 &&
    !hasResolvedFallbackFetch;

  return {
    executionProcesses,
    executionProcessesById,
    isAttemptRunning,
    isLoading,
    isConnected,
    error,
  };
};
