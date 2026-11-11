import { useRef } from 'react';
import type { MentionUser } from '../api/types';
import { useMentionChips } from '../lib/mentionChips';

export type { MentionUser };

/**
 * 마크다운 렌더 결과에 멘션 칩을 입혀 보여주는 래퍼.
 * 본문이 바뀌면 다시 칠해야 하므로 바뀌는 값을 deps로 넘긴다.
 */
export function MentionScope({
  mentions,
  deps = [],
  children,
}: {
  mentions: MentionUser[] | undefined;
  deps?: unknown[];
  children: React.ReactNode;
}) {
  const ref = useRef<HTMLDivElement>(null);
  useMentionChips(ref, mentions, deps);
  return <div ref={ref}>{children}</div>;
}
