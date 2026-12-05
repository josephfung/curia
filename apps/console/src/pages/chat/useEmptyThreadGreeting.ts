// apps/console/src/pages/chat/useEmptyThreadGreeting.ts
import { useEffect, useState } from 'react';

/**
 * Whether a chat surface should show its opening greeting, so it doesn't open blank. True
 * once the first history request has come back empty (not before it has run), and it stays
 * true after the first message, so the greeting doesn't vanish mid-conversation. The greeting
 * lives in the browser only: never saved, never sent to the model.
 */
export function useEmptyThreadGreeting(session: {
  messages: readonly unknown[];
  historyLoaded: boolean;
  hasMore: boolean;
  /** The first history response was empty. Absent: judged from `messages`. */
  historyEmpty?: boolean;
}): boolean {
  const { messages, historyLoaded, hasMore } = session;
  // A message sent while history loaded is on screen already, but the thread was still empty.
  const empty = session.historyEmpty ?? messages.length === 0;
  const [greet, setGreet] = useState(false);
  useEffect(() => {
    if (historyLoaded && empty && !hasMore) setGreet(true);
  }, [historyLoaded, empty, hasMore]);
  return greet;
}
