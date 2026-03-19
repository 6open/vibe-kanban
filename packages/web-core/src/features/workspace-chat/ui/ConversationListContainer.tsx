import {
  DataWithScrollModifier,
  type ListScrollLocation,
  ScrollModifier,
  VirtuosoMessageList,
  VirtuosoMessageListLicense,
  VirtuosoMessageListMethods,
  VirtuosoMessageListProps,
} from '@virtuoso.dev/message-list';
import {
  forwardRef,
  useCallback,
  useEffect,
  useImperativeHandle,
  useMemo,
  useRef,
  useState,
} from 'react';
import { SpinnerIcon } from '@phosphor-icons/react';

import {
  INITIAL_TOP_ITEM,
  InitialDataScrollModifier,
  ScrollToBottomModifier,
} from '@/shared/lib/virtuoso-modifiers';
import DisplayConversationEntry from './DisplayConversationEntry';
import { ApprovalFormProvider } from '@/shared/hooks/ApprovalForm';
import { useEntries } from '../model/contexts/EntriesContext';
import {
  useResetProcess,
  type UseResetProcessResult,
} from '../model/hooks/useResetProcess';
import type {
  AddEntryType,
  PatchTypeWithKey,
  DisplayEntry,
} from '@/shared/hooks/useConversationHistory/types';
import {
  isAggregatedGroup,
  isAggregatedDiffGroup,
  isAggregatedThinkingGroup,
} from '@/shared/hooks/useConversationHistory/types';
import { useConversationHistory } from '../model/hooks/useConversationHistory';
import { aggregateConsecutiveEntries } from '@/shared/lib/aggregateEntries';
import type { WorkspaceWithSession } from '@/shared/types/attempt';
import type { RepoWithTargetBranch } from 'shared/types';
import { useWorkspaceContext } from '@/shared/hooks/useWorkspaceContext';
import { ChatScriptPlaceholder } from '@vibe/ui/components/ChatScriptPlaceholder';
import { ScriptFixerDialog } from '@/shared/dialogs/scripts/ScriptFixerDialog';

interface ConversationListProps {
  attempt: WorkspaceWithSession;
  onAtBottomChange?: (atBottom: boolean) => void;
}

export interface ConversationListHandle {
  scrollToPreviousUserMessage: () => void;
  scrollToBottom: () => void;
}

interface MessageListContext {
  attempt: WorkspaceWithSession;
  onConfigureSetup: (() => void) | undefined;
  onConfigureCleanup: (() => void) | undefined;
  showSetupPlaceholder: boolean;
  showCleanupPlaceholder: boolean;
  resetAction: UseResetProcessResult;
}

const AutoScrollToBottom: ScrollModifier = {
  type: 'auto-scroll-to-bottom',
  autoScroll: 'smooth',
};

const ScrollToTopOfLastItem: ScrollModifier = {
  type: 'item-location',
  location: {
    index: 'LAST',
    align: 'start',
  },
};

function renderConversationEntry(
  data: DisplayEntry,
  context: MessageListContext | undefined
) {
  const attempt = context?.attempt;
  const resetAction = context?.resetAction;

  if (isAggregatedGroup(data)) {
    if (!attempt || !resetAction) {
      return null;
    }
    return (
      <DisplayConversationEntry
        expansionKey={data.patchKey}
        aggregatedGroup={data}
        aggregatedDiffGroup={null}
        aggregatedThinkingGroup={null}
        entry={null}
        executionProcessId={data.executionProcessId}
        workspaceWithSession={attempt}
        resetAction={resetAction}
      />
    );
  }

  if (isAggregatedDiffGroup(data)) {
    if (!attempt || !resetAction) {
      return null;
    }
    return (
      <DisplayConversationEntry
        expansionKey={data.patchKey}
        aggregatedGroup={null}
        aggregatedDiffGroup={data}
        aggregatedThinkingGroup={null}
        entry={null}
        executionProcessId={data.executionProcessId}
        workspaceWithSession={attempt}
        resetAction={resetAction}
      />
    );
  }

  if (isAggregatedThinkingGroup(data)) {
    if (!attempt || !resetAction) {
      return null;
    }
    return (
      <DisplayConversationEntry
        expansionKey={data.patchKey}
        aggregatedGroup={null}
        aggregatedDiffGroup={null}
        aggregatedThinkingGroup={data}
        entry={null}
        executionProcessId={data.executionProcessId}
        workspaceWithSession={attempt}
        resetAction={resetAction}
      />
    );
  }

  if (data.type === 'STDOUT') {
    return <p>{data.content}</p>;
  }
  if (data.type === 'STDERR') {
    return <p>{data.content}</p>;
  }
  if (data.type === 'NORMALIZED_ENTRY') {
    if (!attempt || !resetAction) {
      return null;
    }
    return (
      <DisplayConversationEntry
        expansionKey={data.patchKey}
        entry={data.content}
        aggregatedGroup={null}
        aggregatedDiffGroup={null}
        aggregatedThinkingGroup={null}
        executionProcessId={data.executionProcessId}
        workspaceWithSession={attempt}
        resetAction={resetAction}
      />
    );
  }

  return null;
}

const ItemContent: VirtuosoMessageListProps<
  DisplayEntry,
  MessageListContext
>['ItemContent'] = ({ data, context }) => {
  return renderConversationEntry(data, context);
};

const computeItemKey: VirtuosoMessageListProps<
  DisplayEntry,
  MessageListContext
>['computeItemKey'] = ({ data }) => `conv-${data.patchKey}`;

const itemIdentity: VirtuosoMessageListProps<
  DisplayEntry,
  MessageListContext
>['itemIdentity'] = (item) => item.patchKey;

function getNormalizedVirtuosoLicenseKey() {
  const raw = import.meta.env.VITE_PUBLIC_REACT_VIRTUOSO_LICENSE_KEY;
  if (typeof raw !== 'string') {
    return '';
  }

  const normalized = raw.trim();
  if (!normalized) {
    return '';
  }

  const lower = normalized.toLowerCase();
  if (lower === 'undefined' || lower === 'null') {
    return '';
  }

  return normalized;
}

export const ConversationList = forwardRef<
  ConversationListHandle,
  ConversationListProps
>(function ConversationList({ attempt, onAtBottomChange }, ref) {
  const resetAction = useResetProcess();
  const [channelData, setChannelData] =
    useState<DataWithScrollModifier<DisplayEntry> | null>(null);
  const channelDataRef = useRef<DataWithScrollModifier<DisplayEntry> | null>(
    null
  );
  const [loading, setLoading] = useState(true);
  const { setEntries } = useEntries();
  const pendingUpdateRef = useRef<{
    entries: PatchTypeWithKey[];
    addType: AddEntryType;
    loading: boolean;
  } | null>(null);
  const debounceTimeoutRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const attemptSwitchAtRef = useRef(Date.now());

  const lastAtBottomRef = useRef(true);
  const handleScroll = useCallback(
    (location: ListScrollLocation) => {
      if (location.isAtBottom !== lastAtBottomRef.current) {
        lastAtBottomRef.current = location.isAtBottom;
        onAtBottomChange?.(location.isAtBottom);
      }
    },
    [onAtBottomChange]
  );

  // Get repos from workspace context to check if scripts are configured
  let repos: RepoWithTargetBranch[] = [];
  try {
    const workspaceContext = useWorkspaceContext();
    repos = workspaceContext.repos;
  } catch {
    // Context not available
  }

  // Use ref to access current repos without causing callback recreation
  const reposRef = useRef(repos);
  reposRef.current = repos;

  // Check if any repo has setup or cleanup scripts configured
  const hasSetupScript = repos.some((repo) => repo.setup_script);
  const hasCleanupScript = repos.some((repo) => repo.cleanup_script);

  // Handlers to open script fixer dialog for setup/cleanup scripts
  const handleConfigureSetup = useCallback(() => {
    const currentRepos = reposRef.current;
    if (currentRepos.length === 0) return;

    ScriptFixerDialog.show({
      scriptType: 'setup',
      repos: currentRepos,
      workspaceId: attempt.id,
      sessionId: attempt.session?.id,
    });
  }, [attempt.id, attempt.session?.id]);

  const handleConfigureCleanup = useCallback(() => {
    const currentRepos = reposRef.current;
    if (currentRepos.length === 0) return;

    ScriptFixerDialog.show({
      scriptType: 'cleanup',
      repos: currentRepos,
      workspaceId: attempt.id,
      sessionId: attempt.session?.id,
    });
  }, [attempt.id, attempt.session?.id]);

  // Determine if configure buttons should be shown
  const canConfigure = repos.length > 0;

  useEffect(() => {
    channelDataRef.current = channelData;
  }, [channelData]);

  useEffect(() => {
    if (debounceTimeoutRef.current) {
      clearTimeout(debounceTimeoutRef.current);
      debounceTimeoutRef.current = null;
    }
    pendingUpdateRef.current = null;
    attemptSwitchAtRef.current = Date.now();
    setLoading(true);
  }, [attempt.id]);

  useEffect(() => {
    return () => {
      if (debounceTimeoutRef.current) {
        clearTimeout(debounceTimeoutRef.current);
      }
    };
  }, []);

  const onEntriesUpdated = (
    newEntries: PatchTypeWithKey[],
    addType: AddEntryType,
    newLoading: boolean
  ) => {
    pendingUpdateRef.current = {
      entries: newEntries,
      addType,
      loading: newLoading,
    };

    if (debounceTimeoutRef.current) {
      clearTimeout(debounceTimeoutRef.current);
    }

    debounceTimeoutRef.current = setTimeout(() => {
      const pending = pendingUpdateRef.current;
      if (!pending) return;

      let scrollModifier: ScrollModifier;

      if (loading) {
        // First data load: purge estimated sizes and jump to bottom
        scrollModifier = InitialDataScrollModifier;
      } else if (pending.addType === 'plan') {
        scrollModifier = ScrollToTopOfLastItem;
      } else if (pending.addType === 'running') {
        scrollModifier = AutoScrollToBottom;
      } else {
        // Historic/subsequent updates: scroll to bottom but keep measured sizes
        scrollModifier = ScrollToBottomModifier;
      }

      const aggregatedEntries = aggregateConsecutiveEntries(pending.entries);

      // Filter out entries that render as null in the new design –
      // leaving them in creates empty Virtuoso items that add spacing.
      const filteredEntries = aggregatedEntries.filter((entry) => {
        if (
          'type' in entry &&
          entry.type === 'NORMALIZED_ENTRY' &&
          typeof entry.content !== 'string' &&
          'entry_type' in entry.content
        ) {
          const t = entry.content.entry_type.type;
          return t !== 'next_action' && t !== 'token_usage_info';
        }
        return true;
      });

      const keepPreviousDuringSwitch =
        loading &&
        pending.loading &&
        filteredEntries.length === 0 &&
        (Array.isArray(channelDataRef.current?.data)
          ? channelDataRef.current.data.length
          : 0) > 0 &&
        Date.now() - attemptSwitchAtRef.current < 1200;

      if (keepPreviousDuringSwitch) {
        setEntries(pending.entries);
        return;
      }

      setChannelData({ data: filteredEntries, scrollModifier });
      setEntries(pending.entries);

      setLoading((currentLoading) =>
        currentLoading ? pending.loading : currentLoading
      );
    }, 100);
  };

  const {
    hasSetupScriptRun,
    hasCleanupScriptRun,
    hasRunningProcess,
    isFirstTurn,
    isProcessListLoading,
    hasConversationProcesses,
  } = useConversationHistory({ attempt, onEntriesUpdated });

  // Determine if there are entries to show placeholders
  const entries = channelData?.data ?? [];
  const hasEntries = entries.length > 0;

  // Show placeholders only if script not configured AND not already run AND first turn
  const showSetupPlaceholder =
    !hasSetupScript && !hasSetupScriptRun && hasEntries;
  const showCleanupPlaceholder =
    !hasCleanupScript &&
    !hasCleanupScriptRun &&
    !hasRunningProcess &&
    hasEntries &&
    isFirstTurn;

  const messageListRef = useRef<VirtuosoMessageListMethods | null>(null);
  const fallbackScrollRef = useRef<HTMLDivElement | null>(null);
  const virtuosoLicenseKey = getNormalizedVirtuosoLicenseKey();
  const hasVirtuosoLicense = virtuosoLicenseKey.length > 0;
  const messageListContext = useMemo(
    () => ({
      attempt,
      onConfigureSetup: canConfigure ? handleConfigureSetup : undefined,
      onConfigureCleanup: canConfigure ? handleConfigureCleanup : undefined,
      showSetupPlaceholder,
      showCleanupPlaceholder,
      resetAction,
    }),
    [
      attempt,
      canConfigure,
      handleConfigureSetup,
      handleConfigureCleanup,
      showSetupPlaceholder,
      showCleanupPlaceholder,
      resetAction,
    ]
  );

  const isUserMessageEntry = useCallback((entry: DisplayEntry) => {
    if (!('type' in entry)) {
      return false;
    }
    if (
      entry.type !== 'NORMALIZED_ENTRY' ||
      typeof entry.content === 'string'
    ) {
      return false;
    }
    return entry.content.entry_type.type === 'user_message';
  }, []);

  const handleFallbackScrollEvent = useCallback(() => {
    const container = fallbackScrollRef.current;
    if (!container) return;

    const atBottom =
      container.scrollTop + container.clientHeight >=
      container.scrollHeight - 8;

    if (atBottom !== lastAtBottomRef.current) {
      lastAtBottomRef.current = atBottom;
      onAtBottomChange?.(atBottom);
    }
  }, [onAtBottomChange]);

  useEffect(() => {
    if (hasVirtuosoLicense) {
      return;
    }

    const container = fallbackScrollRef.current;
    if (!container) {
      return;
    }

    container.scrollTo({
      top: container.scrollHeight,
      behavior: 'auto',
    });

    const atBottom =
      container.scrollTop + container.clientHeight >=
      container.scrollHeight - 8;
    if (atBottom !== lastAtBottomRef.current) {
      lastAtBottomRef.current = atBottom;
      onAtBottomChange?.(atBottom);
    }
  }, [hasVirtuosoLicense, entries.length, onAtBottomChange]);

  // Expose scroll to previous user message functionality via ref
  useImperativeHandle(
    ref,
    () => ({
      scrollToPreviousUserMessage: () => {
        const data = channelData?.data;
        if (!data) {
          return;
        }

        if (hasVirtuosoLicense) {
          if (!messageListRef.current) return;

          const rendered = messageListRef.current.data.getCurrentlyRendered();
          if (!rendered.length) return;

          const firstVisibleKey = rendered[0]?.patchKey;
          const firstVisibleIndex = data.findIndex(
            (item) => item.patchKey === firstVisibleKey
          );

          const userMessageIndices: number[] = [];
          data.forEach((item, index) => {
            if (
              item.type === 'NORMALIZED_ENTRY' &&
              item.content.entry_type.type === 'user_message'
            ) {
              userMessageIndices.push(index);
            }
          });

          const targetIndex = userMessageIndices
            .reverse()
            .find((idx) => idx < firstVisibleIndex);

          if (targetIndex !== undefined) {
            messageListRef.current.scrollToItem({
              index: targetIndex,
              align: 'start',
              behavior: 'smooth',
            });
          }
          return;
        }

        const container = fallbackScrollRef.current;
        if (!container) {
          return;
        }

        const userNodes = Array.from(
          container.querySelectorAll<HTMLElement>('[data-user-message="true"]')
        );
        if (userNodes.length === 0) {
          return;
        }

        const target =
          userNodes
            .reverse()
            .find((node) => node.offsetTop < container.scrollTop - 8) ??
          userNodes[0];

        container.scrollTo({
          top: Math.max(target.offsetTop - 8, 0),
          behavior: 'smooth',
        });
      },
      scrollToBottom: () => {
        if (hasVirtuosoLicense) {
          if (!messageListRef.current) return;
          messageListRef.current.scrollToItem({
            index: 'LAST',
            align: 'end',
            behavior: 'smooth',
          });
          return;
        }

        const container = fallbackScrollRef.current;
        if (!container) {
          return;
        }

        container.scrollTo({
          top: container.scrollHeight,
          behavior: 'smooth',
        });
      },
    }),
    [channelData, hasVirtuosoLicense]
  );

  // Determine if content is ready to show (has data or finished loading)
  const hasContent = !loading || (channelData?.data?.length ?? 0) > 0;
  const showEmptyState =
    hasContent &&
    entries.length === 0 &&
    !isProcessListLoading &&
    !hasConversationProcesses;
  const messageListNode = (
    <VirtuosoMessageList<DisplayEntry, MessageListContext>
      ref={messageListRef}
      className="h-full scrollbar-none"
      data={channelData}
      initialLocation={INITIAL_TOP_ITEM}
      context={messageListContext}
      computeItemKey={computeItemKey}
      itemIdentity={itemIdentity}
      ItemContent={ItemContent}
      onScroll={handleScroll}
      Header={({ context }) => (
        <div className="pt-2">
          {context?.showSetupPlaceholder && (
            <div className="my-base px-double">
              <ChatScriptPlaceholder
                type="setup"
                onConfigure={context.onConfigureSetup}
              />
            </div>
          )}
        </div>
      )}
      Footer={({ context }) => (
        <div className="pb-2">
          {context?.showCleanupPlaceholder && (
            <div className="my-base px-double">
              <ChatScriptPlaceholder
                type="cleanup"
                onConfigure={context.onConfigureCleanup}
              />
            </div>
          )}
        </div>
      )}
    />
  );
  const fallbackMessageListNode = (
    <div
      ref={fallbackScrollRef}
      className="h-full overflow-y-auto scrollbar-none"
      onScroll={handleFallbackScrollEvent}
    >
      <div className="pt-2">
        {messageListContext.showSetupPlaceholder && (
          <div className="my-base px-double">
            <ChatScriptPlaceholder
              type="setup"
              onConfigure={messageListContext.onConfigureSetup}
            />
          </div>
        )}
      </div>
      {entries.map((entry) => (
        <div
          key={`fallback-${entry.patchKey}`}
          data-user-message={isUserMessageEntry(entry) ? 'true' : undefined}
        >
          {renderConversationEntry(entry, messageListContext)}
        </div>
      ))}
      <div className="pb-2">
        {messageListContext.showCleanupPlaceholder && (
          <div className="my-base px-double">
            <ChatScriptPlaceholder
              type="cleanup"
              onConfigure={messageListContext.onConfigureCleanup}
            />
          </div>
        )}
      </div>
    </div>
  );

  return (
    <ApprovalFormProvider>
      <div className="virtuoso-license-wrapper relative h-full overflow-hidden">
        {!hasContent && (
          <div className="absolute inset-0 flex items-center justify-center z-10">
            <SpinnerIcon className="size-6 animate-spin text-low" />
          </div>
        )}
        {showEmptyState && (
          <div className="absolute inset-0 flex items-center justify-center z-[1] pointer-events-none">
            <p className="text-sm text-low">No conversation yet.</p>
          </div>
        )}
        {virtuosoLicenseKey ? (
          <VirtuosoMessageListLicense licenseKey={virtuosoLicenseKey}>
            {messageListNode}
          </VirtuosoMessageListLicense>
        ) : (
          fallbackMessageListNode
        )}
      </div>
    </ApprovalFormProvider>
  );
});

export default ConversationList;
