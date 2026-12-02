import { lazy, Suspense } from 'react';
import {
  createRouter,
  createRoute,
  createRootRoute,
  Outlet,
  redirect,
} from '@tanstack/react-router';
import LoginPage from './pages/LoginPage';
import { PwaChrome } from './pwa/PwaChrome';
import { PushNoticesBanner } from './pwa/PushNoticesBanner';
import { accessKeyLoginRequested, isStandaloneDisplay, signedOutPath } from './pwa/standalone';
import { getSessionInfo } from './api';
import { isStepId, setupRedirect, type StepId } from './pages/setup/setup-steps';
import { noteResolvedPath } from './pages/chat/ask-handoff';

// Route components are lazy-loaded so Vite produces separate chunks per route.
const DashboardPage = lazy(() => import('./pages/DashboardPage'));
const AutonomyPage = lazy(() =>
  import('./pages/SettingsPage').then(m => ({ default: m.AutonomyPage })),
);
const PersonalityPage = lazy(() => import('./pages/PersonalitySettingsPage'));
const SpokenVoicePage = lazy(() => import('./pages/SpokenVoiceSettingsPage'));
const GhostwritingPage = lazy(() => import('./pages/GhostwritingSettingsPage'));
const PosturePage = lazy(() => import('./pages/PostureSettingsPage'));
const EmailCalendarPage = lazy(() => import('./pages/EmailCalendarSettingsPage'));
const CapabilitiesPage = lazy(() => import('./pages/capabilities/CapabilitiesSettingsPage'));
const RetentionPage = lazy(() => import('./pages/RetentionSettingsPage'));
const OperatorPage = lazy(() => import('./pages/OperatorSettingsPage'));
const DevicesPage = lazy(() => import('./pages/DevicesSettingsPage'));
const AboutPage = lazy(() => import('./pages/AboutSettingsPage'));
const ToolsPage = lazy(() =>
  import('./pages/RegistrySettings').then(m => ({ default: m.ToolsPage })),
);
const AgentsPage = lazy(() =>
  import('./pages/RegistrySettings').then(m => ({ default: m.AgentsPage })),
);
const ChannelsPage = lazy(() =>
  import('./pages/ChannelSettings').then(m => ({ default: m.ChannelsPage })),
);
const McpToolsPage = lazy(() => import('./pages/McpToolsPage'));
const SetupPage = lazy(() => import('./pages/setup/SetupPage'));
const SecretCapturePage = lazy(() => import('./pages/SecretCapturePage'));
const MailboxSignInDonePage = lazy(() => import('./pages/MailboxSignInDonePage'));
const GoogleWorkspaceSignInDonePage = lazy(() => import('./pages/GoogleWorkspaceSignInDonePage'));
const PairPage = lazy(() => import('./pages/PairPage'));
const ContactsPage = lazy(() => import('./pages/ContactsPage'));
const JobsPage = lazy(() => import('./pages/JobsPage'));
const SecretsPage = lazy(() => import('./pages/SecretsPage'));
const TasksPage = lazy(() => import('./pages/TasksPage'));
const KgPage = lazy(() => import('./pages/KgPage'));
const DocumentsPage = lazy(() => import('./pages/DocumentsPage'));
const ChatPage = lazy(() => import('./pages/ChatPage'));

const rootRoute = createRootRoute({
  component: () => (
    <>
      <PwaChrome />
      <Suspense fallback={null}>
        <Outlet />
      </Suspense>
    </>
  ),
});

// Layout route that guards all protected pages.
// Checks auth and first-run state in one shot to avoid a double-fetch.
const authedRoute = createRoute({
  getParentRoute: () => rootRoute,
  id: 'authed',
  component: () => (
    <>
      <PushNoticesBanner />
      <Outlet />
    </>
  ),
  beforeLoad: async ({ location }) => {
    const session = await getSessionInfo();
    if (!session.valid) throw redirect({ to: signedOutPath(isStandaloneDisplay()) });
    // The Setup page (#2358) is the landing page on a new install until Setup is finished;
    // an install that isn't in Setup never sees it.
    const target = setupRedirect(location.pathname, session);
    if (target === '/setup') throw redirect({ to: '/setup' });
    if (target === '/') throw redirect({ to: '/' });
  },
});

const dashboardRoute = createRoute({
  getParentRoute: () => authedRoute,
  path: '/',
  component: DashboardPage,
});

const chatRoute = createRoute({
  getParentRoute: () => authedRoute,
  path: '/chat',
  component: ChatPage,
});

// The Setup page (#2358) — full-screen, no sidebar/topbar. `step` opens one step directly.
const setupRoute = createRoute({
  getParentRoute: () => authedRoute,
  path: '/setup',
  validateSearch: (search: Record<string, unknown>): { step?: StepId } => (
    isStepId(search['step']) ? { step: search['step'] } : {}
  ),
  component: SetupPage,
});

// Settings layout route — bare /settings redirects to the default section.
const settingsRoute = createRoute({
  getParentRoute: () => authedRoute,
  path: '/settings',
  beforeLoad: ({ location }) => {
    if (location.pathname === '/settings' || location.pathname === '/settings/') {
      throw redirect({ to: '/settings/personality' });
    }
  },
  component: () => (
    <Suspense fallback={null}>
      <Outlet />
    </Suspense>
  ),
});

const personalityRoute = createRoute({
  getParentRoute: () => settingsRoute,
  path: '/personality',
  component: PersonalityPage,
});

const spokenVoiceRoute = createRoute({
  getParentRoute: () => settingsRoute,
  path: '/spoken-voice',
  component: SpokenVoicePage,
});

const ghostwritingRoute = createRoute({
  getParentRoute: () => settingsRoute,
  path: '/ghostwriting',
  component: GhostwritingPage,
});

// Preserve the pre-rename URL introduced earlier in this PR (#1376).
const assistantRedirect = createRoute({
  getParentRoute: () => settingsRoute,
  path: '/assistant',
  beforeLoad: () => { throw redirect({ to: '/settings/personality' }); },
});

const postureRoute = createRoute({
  getParentRoute: () => settingsRoute,
  path: '/posture',
  component: PosturePage,
});

const emailCalendarRoute = createRoute({
  getParentRoute: () => settingsRoute,
  path: '/email-calendar',
  component: EmailCalendarPage,
});

const autonomyRoute = createRoute({
  getParentRoute: () => settingsRoute,
  path: '/autonomy',
  component: AutonomyPage,
});

const capabilitiesRoute = createRoute({
  getParentRoute: () => settingsRoute,
  path: '/capabilities',
  component: CapabilitiesPage,
});

// Settings → System: this install. Bare /system opens About.
const systemRoute = createRoute({
  getParentRoute: () => authedRoute,
  path: '/system',
  beforeLoad: ({ location }) => {
    if (location.pathname === '/system' || location.pathname === '/system/') {
      throw redirect({ to: '/system/about' });
    }
  },
  component: () => (
    <Suspense fallback={null}>
      <Outlet />
    </Suspense>
  ),
});

const aboutRoute = createRoute({
  getParentRoute: () => systemRoute,
  path: '/about',
  component: AboutPage,
});

const devicesRoute = createRoute({
  getParentRoute: () => systemRoute,
  path: '/devices',
  component: DevicesPage,
});

const retentionRoute = createRoute({
  getParentRoute: () => systemRoute,
  path: '/retention',
  component: RetentionPage,
});

// Who hears about technical problems (#2710).
const operatorRoute = createRoute({
  getParentRoute: () => systemRoute,
  path: '/operator',
  component: OperatorPage,
});

// Tools and Agents are standalone top-level pages (peer to Contacts/Tasks),
// no longer rendered inside the settings shell. Preserve old /settings/skills,
// /skills, and /settings/agents URLs by redirecting to the new paths.
const skillsSettingsRedirect = createRoute({
  getParentRoute: () => settingsRoute,
  path: '/skills',
  beforeLoad: () => { throw redirect({ to: '/tools' }); },
});

const legacySkillsRedirect = createRoute({
  getParentRoute: () => authedRoute,
  path: '/skills',
  beforeLoad: () => { throw redirect({ to: '/tools' }); },
});

const agentsSettingsRedirect = createRoute({
  getParentRoute: () => settingsRoute,
  path: '/agents',
  beforeLoad: () => { throw redirect({ to: '/agents' }); },
});

// Legacy stub — Workspace was removed in #1376; send bookmarks to the new default.
const workspaceRedirect = createRoute({
  getParentRoute: () => settingsRoute,
  path: '/workspace',
  beforeLoad: () => { throw redirect({ to: '/settings/personality' }); },
});

const loginRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: '/login',
  beforeLoad: async () => {
    if (!isStandaloneDisplay()) return;
    if (accessKeyLoginRequested(window.location.search)) return;
    const session = await getSessionInfo();
    if (!session.valid) throw redirect({ to: '/pair' });
  },
  component: LoginPage,
});

// Public pairing page. The code in the URL fragment is the credential; the
// session it creates is the cookie, not localStorage (#2341).
const pairRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: '/pair',
  component: PairPage,
});

// Public secret-capture form (#971). Child of rootRoute — NOT authedRoute — so it renders
// without a session: the single-use token in the path is the only credential.
const secretCaptureRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: '/secret-capture/$token',
  component: SecretCapturePage,
});

// Public mailbox sign-in result page (#2361). Also a child of rootRoute: the server redirects
// here after the Google sign-in with only the outcome in the query string, no session needed.
const mailboxSignInDoneRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: '/mailbox-signin/done',
  component: MailboxSignInDonePage,
});

// Public Google Workspace sign-in result page (#2683): same shape, outcome-only query string.
const googleWorkspaceSignInDoneRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: '/google-workspace/done',
  component: GoogleWorkspaceSignInDonePage,
});

const contactsRoute = createRoute({
  getParentRoute: () => authedRoute,
  path: '/contacts',
  component: ContactsPage,
});

const jobsRoute = createRoute({
  getParentRoute: () => authedRoute,
  path: '/jobs',
  component: JobsPage,
});

const secretsRoute = createRoute({
  getParentRoute: () => authedRoute,
  path: '/secrets',
  component: SecretsPage,
});

const jobDetailRoute = createRoute({
  getParentRoute: () => authedRoute,
  path: '/jobs/$jobId',
  component: JobsPage,
});

const tasksRoute = createRoute({
  getParentRoute: () => authedRoute,
  path: '/tasks',
  // owner and status preset the page's filters, e.g. from the home's Open tasks tile (#2350).
  validateSearch: (search: Record<string, unknown>): { task?: string; owner?: string; status?: string } => ({
    task: typeof search['task'] === 'string' ? search['task'] : undefined,
    owner: typeof search['owner'] === 'string' ? search['owner'] : undefined,
    status: typeof search['status'] === 'string' ? search['status'] : undefined,
  }),
  component: TasksPage,
});

const skillsRoute = createRoute({
  getParentRoute: () => authedRoute,
  path: '/tools',
  component: ToolsPage,
});

const agentsRoute = createRoute({
  getParentRoute: () => authedRoute,
  path: '/agents',
  component: AgentsPage,
});

const channelsRoute = createRoute({
  getParentRoute: () => authedRoute,
  path: '/channels',
  // channel opens that channel's drawer, e.g. Email & Calendar's link to Channels → Email.
  validateSearch: (search: Record<string, unknown>): { channel?: string } => ({
    channel: typeof search['channel'] === 'string' ? search['channel'] : undefined,
  }),
  component: ChannelsPage,
});

const mcpSkillsRoute = createRoute({
  getParentRoute: () => authedRoute,
  path: '/mcp-skills',
  component: McpToolsPage,
});

const kgRoute = createRoute({
  getParentRoute: () => authedRoute,
  path: '/kg',
  validateSearch: (search: Record<string, unknown>) => ({
    q: typeof search['q'] === 'string' ? search['q'] : undefined,
    node: typeof search['node'] === 'string' ? search['node'] : undefined,
  }),
  component: KgPage,
});

// Memory → Documents (#1821). `path` opens the live document at a path; `id` opens a
// specific row, which is how archived documents (several may share a path) are addressed.
const documentsRoute = createRoute({
  getParentRoute: () => authedRoute,
  path: '/documents',
  validateSearch: (search: Record<string, unknown>) => ({
    path: typeof search['path'] === 'string' ? search['path'] : undefined,
    id: typeof search['id'] === 'string' ? search['id'] : undefined,
  }),
  component: DocumentsPage,
});

const routeTree = rootRoute.addChildren([
  authedRoute.addChildren([
    dashboardRoute,
    chatRoute,
    setupRoute,
    contactsRoute,
    jobsRoute,
    jobDetailRoute,
    secretsRoute,
    tasksRoute,
    skillsRoute,
    legacySkillsRedirect,
    agentsRoute,
    channelsRoute,
    mcpSkillsRoute,
    kgRoute,
    documentsRoute,
    systemRoute.addChildren([
      aboutRoute,
      devicesRoute,
      retentionRoute,
      operatorRoute,
    ]),
    settingsRoute.addChildren([
      personalityRoute,
      spokenVoiceRoute,
      ghostwritingRoute,
      postureRoute,
      emailCalendarRoute,
      autonomyRoute,
      capabilitiesRoute,
      assistantRedirect,
      workspaceRedirect,
      skillsSettingsRedirect,
      agentsSettingsRedirect,
    ]),
  ]),
  loginRoute,
  pairRoute,
  secretCaptureRoute,
  mailboxSignInDoneRoute,
  googleWorkspaceSignInDoneRoute,
]);

export const router = createRouter({ routeTree });

// Drop a pending Ask Curia question once the principal lands anywhere but /chat (#2351).
router.subscribe('onResolved', ({ toLocation }) => noteResolvedPath(toLocation.pathname));

// Register router type for full type-safety on useNavigate, Link, etc.
declare module '@tanstack/react-router' {
  interface Register {
    router: typeof router;
  }
}
