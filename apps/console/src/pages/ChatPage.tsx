import { useState, useEffect } from 'react';
import { MobileMenuContext } from '../context/MobileMenu.js';
import { Sidebar } from '../components/Sidebar.js';
import { Topbar } from '../components/Topbar.js';
import { useTheme } from '../hooks/useTheme.js';
import { ChatThread } from './chat/ChatThread.js';
import { ChatComposer } from './chat/ChatComposer.js';
import { useChatSession } from './chat/useChatSession.js';
import { useVoiceCall } from './chat/useVoiceCall.js';
import { VoiceCallBar } from './chat/VoiceCallBar.js';
import { useHandedOffQuestion } from './chat/ask-handoff.js';
import { useEmptyThreadGreeting } from './chat/useEmptyThreadGreeting.js';
import type { Message } from './chat/types.js';

/**
 * Curia's opening line on a thread with no history (#2864). Chat is where the principal
 * lands after setup, so it opens the first conversation instead of leaving the page blank.
 */
export const CHAT_GREETING: Message = {
  id: 'chat-greeting',
  kind: 'agent',
  text: "Hi, I'm Curia. I'm here to take work off your plate: email, calendar and follow-ups. "
    + "A good place to start is how you like to work: how brief I should be, and when to check "
    + 'with you before I act. Or ask me anything.',
};

export default function ChatPage() {
  const [theme, setTheme] = useTheme();
  const [mobileOpen, setMobileOpen] = useState(false);
  const { messages, sending, hasMore, loadingHistory, historyLoaded, connectionError, send, loadMore } = useChatSession();
  const greet = useEmptyThreadGreeting({ messages, historyLoaded, hasMore });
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
              messages={greet ? [CHAT_GREETING, ...messages] : messages}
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
