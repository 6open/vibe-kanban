import type { ReactNode } from 'react';
import { ChatEntryContainer } from './ChatEntryContainer';

export interface ChatAssistantMessageRenderProps {
  content: string;
  workspaceId?: string;
}

interface ChatAssistantMessageProps {
  content: string;
  workspaceId?: string;
  renderMarkdown: (props: ChatAssistantMessageRenderProps) => ReactNode;
}

export function ChatAssistantMessage({
  content,
  workspaceId,
  renderMarkdown,
}: ChatAssistantMessageProps) {
  return (
    <ChatEntryContainer variant="assistant" title="AI" expanded>
      {renderMarkdown({ content, workspaceId })}
    </ChatEntryContainer>
  );
}
