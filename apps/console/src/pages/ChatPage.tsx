import { useState, useEffect } from 'react';
import { MobileMenuContext } from '../context/MobileMenu.js';
import { Sidebar } from '../components/Sidebar.js';
import { Topbar } from '../components/Topbar.js';
import { useTheme } from '../hooks/useTheme.js';
import { apiFetch } from '../api.js';
import { ChatThread } from './chat/ChatThread.js';
import { ChatComposer } from './chat/ChatComposer.js';
import { useChatSession } from './chat/useChatSession.js';
import { useVoiceCall } from './chat/useVoiceCall.js';
import { VoiceCallBar } from './chat/VoiceCallBar.js';
import { useHandedOffQuestion } from './chat/ask-handoff.js';
import { useEmptyThreadGreeting } from './chat/useEmptyThreadGreeting.js';
import type { Message } from './chat/types.js';

/**
 * The opening line on a thread with no history (#2864). Chat is where the principal lands
 * after setup, so it invites onboarding instead of leaving the page blank. `name` is the
 * configured assistant name; null when it couldn't be read, so no wrong name is shown.
 */
export function chatGreeting(name: string | null): Message {
  const hello = name ? `Hi, I'm ${name}.` : 'Hi there!';
  return {
    id: 'chat-greeting',
    kind: 'agent',
    text: `${hello} When you're ready to get me onboarded, let me know!`,
  };
}

const IDENTITY_TIMEOUT_MS = 5000;

/** The configured assistant name: undefined while loading, null when it couldn't be read. */
function useAssistantName(): string | null | undefined {
  const [name, setName] = useState<string | null | undefined>(undefined);
  useEffect(() => {
    let cancelled = false;
    const controller = new AbortController();
    // A stalled lookup must not hold the greeting back: past the deadline it goes out nameless.
    const deadline = setTimeout(() => controller.abort(), IDENTITY_TIMEOUT_MS);
    void (async () => {
      try {
        const res = await apiFetch('/api/identity', { signal: controller.signal });
        if (!res.ok) throw new Error(`identity fetch returned ${res.status}`);
        const data = await res.json() as { identity?: { assistant?: { name?: unknown } } };
        const value = data.identity?.assistant?.name;
        if (typeof value !== 'string' || !value.trim()) throw new Error('identity response has no assistant name');
        if (!cancelled) setName(value.trim());
      } catch (err) {
        // Best-effort: the greeting falls back to one without a name. Leaving the page aborts
        // the lookup; that is not a failure, so it is neither logged nor stored.
        if (!cancelled) {
          console.error('[ChatPage] failed to read the assistant name:', err);
          setName(null);
        }
      } finally {
        clearTimeout(deadline);
      }
    })();
    return () => { cancelled = true; clearTimeout(deadline); controller.abort(); };
  }, []);
  return name;
}

export default function ChatPage() {
  const [theme, setTheme] = useTheme();
  const [mobileOpen, setMobileOpen] = useState(false);
  const { messages, sending, hasMore, loadingHistory, historyLoaded, historyEmpty, connectionError, send, loadMore } = useChatSession();
  const assistantName = useAssistantName();
  // Wait for the name too, so the greeting doesn't change wording after it appears.
  const greet = useEmptyThreadGreeting({ historyLoaded, historyEmpty, hasMore }) && assistantName !== undefined;
  const voiceCall = useVoiceCall();
  useHandedOffQuestion(send);

  useEffect(() => {
    if (mobileOpen) {
      document.documentElement.dataset['mobileSidebar'] = 'open';
    } else {
      delete document.documentElement.dataset['mobileSidebar'];
    }
    return () => { delete document.documentElement.dataset['mobileSidebar']; };
  }, [mobileOpen]);

  return (
    <MobileMenuContext.Provider value={{ open: mobileOpen, setOpen: setMobileOpen }}>
      <div className="app-root">
        <Sidebar activeView="chat" theme={theme} onThemeChange={setTheme} />
        <main className="main">
          <Topbar crumb="Curia" title="Chat" />
          <div className="chat-page">
            {connectionError && (
              <p className="chat-connection" role="status">{connectionError}</p>
            )}
            <ChatThread
              messages={greet ? [chatGreeting(assistantName ?? null), ...messages] : messages}
              hasMore={hasMore}
              loadingHistory={loadingHistory}
              loadMore={loadMore}
            />
            <div className="chat-input-area">
              <VoiceCallBar {...voiceCall} />
              <ChatComposer disabled={sending} onSend={send} />
            </div>
          </div>
        </main>
      </div>
    </MobileMenuContext.Provider>
  );
}
