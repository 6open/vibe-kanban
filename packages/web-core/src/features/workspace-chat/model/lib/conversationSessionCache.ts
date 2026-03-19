import type {
  ExecutionProcess,
  ExecutionProcessStatus,
  PatchType,
  TokenUsageInfo,
} from 'shared/types';
import { streamJsonPatchEntries } from '@/shared/lib/streamJsonPatchEntries';
import type {
  ExecutionProcessStateStore,
  PatchTypeWithKey,
} from '@/shared/hooks/useConversationHistory/types';
import { trimCompactedEntries } from './compaction';

const HISTORIC_STREAM_TIMEOUT_MS = 12_000;
const HISTORIC_STREAM_MAX_ATTEMPTS = 3;
const HISTORIC_STREAM_RETRY_DELAY_MS = 300;
const PRELOAD_HISTORIC_PROCESS_LIMIT = 3;
const MAX_CACHED_SESSIONS = 256;

const isConversationProcess = (executionProcess: ExecutionProcess) =>
  executionProcess.run_reason === 'setupscript' ||
  executionProcess.run_reason === 'cleanupscript' ||
  executionProcess.run_reason === 'archivescript' ||
  executionProcess.run_reason === 'codingagent';

function cloneExecutionProcessStateStore(
  source: ExecutionProcessStateStore
): ExecutionProcessStateStore {
  const cloned: ExecutionProcessStateStore = {};
  for (const [executionProcessId, state] of Object.entries(source)) {
    cloned[executionProcessId] = {
      executionProcess: { ...state.executionProcess },
      entries: state.entries.map((entry) => ({ ...entry })),
    };
  }
  return cloned;
}

function patchWithKey(
  patch: PatchType,
  executionProcessId: string,
  index: number
): PatchTypeWithKey {
  return {
    ...patch,
    patchKey: `${executionProcessId}:${index}`,
    executionProcessId,
  };
}

function isTokenUsageInfoEntry(
  entry: PatchTypeWithKey
): entry is PatchTypeWithKey & {
  type: 'NORMALIZED_ENTRY';
  content: { entry_type: TokenUsageInfo };
} {
  return (
    entry.type === 'NORMALIZED_ENTRY' &&
    entry.content.entry_type.type === 'token_usage_info'
  );
}

export interface SessionConversationCacheSnapshot {
  displayedExecutionProcesses: ExecutionProcessStateStore;
  hasSetupScriptRun: boolean;
  hasCleanupScriptRun: boolean;
  hasRunningProcess: boolean;
  tokenUsageInfo: TokenUsageInfo | null;
  updatedAt: number;
}

const sessionCache = new Map<string, SessionConversationCacheSnapshot>();
const warmSessionInFlight = new Map<string, Promise<void>>();

function pruneSessionCacheIfNeeded() {
  if (sessionCache.size <= MAX_CACHED_SESSIONS) return;
  const entries = [...sessionCache.entries()].sort(
    (a, b) => a[1].updatedAt - b[1].updatedAt
  );
  const overflow = sessionCache.size - MAX_CACHED_SESSIONS;
  for (let i = 0; i < overflow; i++) {
    const oldest = entries[i];
    if (oldest) {
      sessionCache.delete(oldest[0]);
    }
  }
}

export function getSessionConversationCache(
  sessionId: string
): SessionConversationCacheSnapshot | null {
  const cached = sessionCache.get(sessionId);
  if (!cached) return null;

  const touched = {
    ...cached,
    updatedAt: Date.now(),
    displayedExecutionProcesses: cloneExecutionProcessStateStore(
      cached.displayedExecutionProcesses
    ),
  };
  sessionCache.set(sessionId, touched);
  return touched;
}

export function setSessionConversationCache(
  sessionId: string,
  snapshot: Omit<SessionConversationCacheSnapshot, 'updatedAt'>
) {
  sessionCache.set(sessionId, {
    ...snapshot,
    displayedExecutionProcesses: cloneExecutionProcessStateStore(
      snapshot.displayedExecutionProcesses
    ),
    updatedAt: Date.now(),
  });
  pruneSessionCacheIfNeeded();
}

async function fetchSessionExecutionProcesses(sessionId: string) {
  const params = new URLSearchParams({
    session_id: sessionId,
    show_soft_deleted: 'true',
  });
  const response = await fetch(
    `/api/execution-processes?${params.toString()}`,
    {
      credentials: 'include',
    }
  );
  if (!response.ok) return [];

  const payload = (await response.json()) as {
    success?: boolean;
    data?: ExecutionProcess[];
  };

  if (!payload.success || !Array.isArray(payload.data)) return [];
  return payload.data;
}

async function loadEntriesForHistoricExecutionProcess(
  executionProcess: ExecutionProcess
) {
  let url = '';
  if (executionProcess.executor_action.typ.type === 'ScriptRequest') {
    url = `/api/execution-processes/${executionProcess.id}/raw-logs/ws`;
  } else {
    url = `/api/execution-processes/${executionProcess.id}/normalized-logs/ws`;
  }

  const loadOnce = () =>
    new Promise<{
      entries: PatchType[];
      reason: 'finished' | 'timeout' | 'error';
    }>((resolve) => {
      let settled = false;
      let latestEntries: PatchType[] = [];
      let controller: ReturnType<
        typeof streamJsonPatchEntries<PatchType>
      > | null = null;

      const settle = (
        entries: PatchType[],
        reason: 'finished' | 'timeout' | 'error'
      ) => {
        if (settled) return;
        settled = true;
        window.clearTimeout(timeoutId);
        controller?.close();
        resolve({ entries, reason });
      };

      const timeoutId = window.setTimeout(() => {
        settle(latestEntries, 'timeout');
      }, HISTORIC_STREAM_TIMEOUT_MS);

      controller = streamJsonPatchEntries<PatchType>(url, {
        onEntries: (entries) => {
          latestEntries = entries;
        },
        onFinished: (allEntries) => {
          settle(allEntries, 'finished');
        },
        onError: () => {
          settle(latestEntries, 'error');
        },
      });
    });

  for (
    let attemptIndex = 0;
    attemptIndex < HISTORIC_STREAM_MAX_ATTEMPTS;
    attemptIndex++
  ) {
    const { entries, reason } = await loadOnce();
    const trimmedEntries = trimCompactedEntries(entries);
    if (
      reason === 'finished' ||
      trimmedEntries.length > 0 ||
      attemptIndex === HISTORIC_STREAM_MAX_ATTEMPTS - 1
    ) {
      return trimmedEntries;
    }
    await new Promise((resolve) =>
      window.setTimeout(resolve, HISTORIC_STREAM_RETRY_DELAY_MS)
    );
  }

  return [];
}

function selectProcessesForPreload(executionProcesses: ExecutionProcess[]) {
  const conversationProcesses = executionProcesses
    .filter(isConversationProcess)
    .sort(
      (a, b) =>
        new Date(a.created_at as unknown as string).getTime() -
        new Date(b.created_at as unknown as string).getTime()
    );

  const running = conversationProcesses.filter(
    (process) => process.status === 'running'
  );
  const historic = conversationProcesses
    .filter((process) => process.status !== 'running')
    .slice(-PRELOAD_HISTORIC_PROCESS_LIMIT);

  const selectedById = new Map<string, ExecutionProcess>();
  for (const process of [...historic, ...running]) {
    selectedById.set(process.id, process);
  }

  return [...selectedById.values()].sort(
    (a, b) =>
      new Date(a.created_at as unknown as string).getTime() -
      new Date(b.created_at as unknown as string).getTime()
  );
}

async function warmConversationCacheForSessionImpl(sessionId: string) {
  const executionProcesses = await fetchSessionExecutionProcesses(sessionId);
  if (executionProcesses.length === 0) return;

  const selectedProcesses = selectProcessesForPreload(executionProcesses);
  if (selectedProcesses.length === 0) return;

  const displayedExecutionProcesses: ExecutionProcessStateStore = {};
  let tokenUsageInfo: TokenUsageInfo | null = null;
  let hasSetupScriptRun = false;
  let hasCleanupScriptRun = false;
  let hasRunningProcess = false;

  for (const process of selectedProcesses) {
    if (
      process.executor_action.typ.type === 'ScriptRequest' &&
      process.executor_action.typ.context === 'SetupScript'
    ) {
      hasSetupScriptRun = true;
    }
    if (
      process.executor_action.typ.type === 'ScriptRequest' &&
      process.executor_action.typ.context === 'CleanupScript'
    ) {
      hasCleanupScriptRun = true;
    }
    if ((process.status as ExecutionProcessStatus) === 'running') {
      hasRunningProcess = true;
    }

    if ((process.status as ExecutionProcessStatus) === 'running') {
      displayedExecutionProcesses[process.id] = {
        executionProcess: process,
        entries: [],
      };
      continue;
    }

    const patches = await loadEntriesForHistoricExecutionProcess(process);
    const entriesWithKey = patches.map((patch, index) =>
      patchWithKey(patch, process.id, index)
    );
    const latestTokenUsageEntry = entriesWithKey.findLast(
      isTokenUsageInfoEntry
    );
    if (latestTokenUsageEntry) {
      tokenUsageInfo = latestTokenUsageEntry.content.entry_type;
    }

    displayedExecutionProcesses[process.id] = {
      executionProcess: process,
      entries: entriesWithKey,
    };
  }

  setSessionConversationCache(sessionId, {
    displayedExecutionProcesses,
    hasSetupScriptRun,
    hasCleanupScriptRun,
    hasRunningProcess,
    tokenUsageInfo,
  });
}

export async function warmConversationCacheForSession(sessionId: string) {
  if (!sessionId) return;
  if (sessionCache.has(sessionId)) return;

  const existing = warmSessionInFlight.get(sessionId);
  if (existing) {
    await existing;
    return;
  }

  const promise = warmConversationCacheForSessionImpl(sessionId).finally(() => {
    warmSessionInFlight.delete(sessionId);
  });
  warmSessionInFlight.set(sessionId, promise);
  await promise;
}

export function warmConversationCacheForSessions(sessionIds: string[]) {
  for (const sessionId of sessionIds) {
    if (!sessionId || sessionCache.has(sessionId)) continue;
    if (warmSessionInFlight.has(sessionId)) continue;
    void warmConversationCacheForSession(sessionId);
  }
}
