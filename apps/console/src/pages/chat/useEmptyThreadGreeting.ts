// apps/console/src/pages/chat/useEmptyThreadGreeting.ts
import { useEffect, useState } from 'react';

/**
 * Whether a chat surface should show its opening greeting, so it doesn't open blank. True
 * once the first history request has come back empty (not before it has run), and it stays
 * true after the first message, so the greeting doesn't vanish mid-conversation. The greeting
 * lives in the browser only: never saved, never sent to the model.
 */
export function useEmptyThreadGreeting(session: {
  historyLoaded: boolean;
  hasMore: boolean;
  /**
   * The first history response was empty. Required, and not judged from the messages on screen:
   * a message sent while history loaded is there already, but the thread was still empty.
   */
  historyEmpty: boolean;
}): boolean {
  const { historyLoaded, hasMore, historyEmpty } = session;
  const [greet, setGreet] = useState(false);
  useEffect(() => {
    if (historyLoaded && historyEmpty && !hasMore) setGreet(true);
  }, [historyLoaded, historyEmpty, hasMore]);
  return greet;
}
