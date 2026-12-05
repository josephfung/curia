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
}): boolean {
  const { messages, historyLoaded, hasMore } = session;
  const [greet, setGreet] = useState(false);
  useEffect(() => {
    if (historyLoaded && messages.length === 0 && !hasMore) setGreet(true);
  }, [historyLoaded, messages.length, hasMore]);
  return greet;
}
