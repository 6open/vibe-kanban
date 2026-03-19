import type { PatchType } from 'shared/types';

const COMPACTION_TAIL_ENTRY_LIMIT = 240;
const COMPACTION_MARKERS = [
  '[vibe-kanban] Auto session compression',
  'Codex context compaction detected',
  'Context compacted',
];

const extractPatchText = (entry: PatchType): string | null => {
  if (entry.type === 'STDOUT' || entry.type === 'STDERR') {
    return entry.content;
  }
  if (entry.type === 'NORMALIZED_ENTRY') {
    return entry.content.content;
  }
  return null;
};

export const trimCompactedEntries = (entries: PatchType[]): PatchType[] => {
  if (entries.length === 0) return entries;

  let markerIndex = -1;
  for (let index = entries.length - 1; index >= 0; index--) {
    const text = extractPatchText(entries[index]);
    if (!text) continue;
    if (COMPACTION_MARKERS.some((marker) => text.includes(marker))) {
      markerIndex = index;
      break;
    }
  }

  if (markerIndex < 0) {
    return entries;
  }

  const startIndex = Math.max(
    markerIndex,
    entries.length - COMPACTION_TAIL_ENTRY_LIMIT
  );
  if (startIndex <= 0) {
    return entries;
  }

  return entries.slice(startIndex);
};
