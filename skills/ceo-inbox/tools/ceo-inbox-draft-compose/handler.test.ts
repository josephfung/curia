import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { CeoInboxDraftComposeHandler, CURIA_ONLY_ERROR } from './handler.js';
import type { ToolContext } from '../../../../src/skills/types.js';
import type { IdentifierSources } from '../../../../src/contacts/identifier-provenance.js';
import {
  recipientContext,
  seedDraftRecipients,
  sourcesWith,
  type DraftRecipientFixture,
} from '../../../_shared/ceo-draft-recipients-test-helpers.js';
import { readFile, realpath } from 'node:fs/promises';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { mailboxView, stubPrincipalMailboxes } from '../../../_shared/principal-mailboxes-test-helpers.js';
import { ACCOUNT_NOT_IN_DOUBT } from '../../../../src/principal-mailboxes/evidence.js';

vi.mock('node:fs/promises', () => ({
  readFile: vi.fn(),
  realpath: vi.fn(),
}));
const mockReadFile = readFile as ReturnType<typeof vi.fn>;
const mockRealpath = realpath as ReturnType<typeof vi.fn>;

let fixture: DraftRecipientFixture;

function buildCtx(input?: Record<string, unknown>, sources: IdentifierSources = sourcesWith()): ToolContext {
  return {
    toolName: 'ceo-inbox-draft-compose',
    toolVersion: '0.4.0',
    input: input ?? {
      to: [fixture.aliceId],
      subject: 'Hello from CEO',
      body: 'Hi Alice, wanted to reach out.',
    },
    timezone: 'America/Toronto',
    principalMailboxes: stubPrincipalMailboxes({}),
    log: {
      info: vi.fn(),
      warn: vi.fn(),
      error: vi.fn(),
      debug: vi.fn(),
    },
    ...recipientContext(fixture, sources),
  } as unknown as ToolContext;
}

const DRAFT_RESPONSE = {
  data: {
    id: 'draft-compose-1',
    subject: 'Hello from CEO',
    to: [{ name: 'Alice Archer', email: 'alice@example.com' }],
    cc: [],
  },
};

/** The JSON payload of the first Nylas call. */
function sentPayload(mockFetch: ReturnType<typeof vi.spyOn>): Record<string, unknown> {
  const [, init] = mockFetch.mock.calls[0]!;
  return JSON.parse((init as RequestInit).body as string) as Record<string, unknown>;
}

describe('CeoInboxDraftComposeHandler', () => {
  let handler: CeoInboxDraftComposeHandler;
  let mockFetch: ReturnType<typeof vi.spyOn>;

  beforeEach(async () => {
    fixture = await seedDraftRecipients();
    handler = new CeoInboxDraftComposeHandler();
    mockFetch = vi.spyOn(globalThis, 'fetch');
    mockReadFile.mockReset();
    mockRealpath.mockReset();
    // Default: realpath is identity (no symlinks to resolve).
    mockRealpath.mockImplementation(async (p: string) => p);
    // readAttachmentFiles reads CURIA_TEMPFILE_DIR lazily; stub so file:///tmp/... passes the boundary check.
    vi.stubEnv('CURIA_TEMPFILE_DIR', '/tmp');
  });

  afterEach(() => {
    mockFetch.mockRestore();
    vi.unstubAllEnvs();
  });

  it('Case 1: Happy path — creates draft and returns draft_id', async () => {
    mockFetch.mockResolvedValue(
      new Response(JSON.stringify(DRAFT_RESPONSE), { status: 200 }),
    );

    const ctx = buildCtx();
    const result = await handler.execute(ctx);

    expect(result.success).toBe(true);
    expect((result as { data: Record<string, unknown> }).data).toMatchObject({
      draft_id: 'draft-compose-1',
      subject: 'Hello from CEO',
    });
  });

  // #2920: the draft and its thread land on the task it serves, from the draft's own result.
  it('links the new draft and its thread to the given task_id', async () => {
    mockFetch.mockResolvedValue(new Response(JSON.stringify({
      data: { ...DRAFT_RESPONSE.data, thread_id: 'thread-compose-1' },
    }), { status: 200 }));
    const addRefs = vi.fn().mockResolvedValue(true);
    const taskId = '00000000-0000-4000-8000-0000000000aa';
    const ctx = { ...buildCtx({ to: [fixture.aliceId], subject: 'Hello from CEO', body: 'Hi Alice.', task_id: taskId }), taskRepo: { addRefs } } as unknown as ToolContext;

    const result = await handler.execute(ctx);

    expect(result).toMatchObject({ success: true, data: { draft_id: 'draft-compose-1', task_linked: true } });
    expect(addRefs).toHaveBeenCalledWith(taskId, [
      expect.objectContaining({ kind: 'draft', id: 'draft-compose-1' }),
      expect.objectContaining({ kind: 'thread', id: 'thread-compose-1' }),
    ]);
  });

  it('saves no draft for a malformed task_id', async () => {
    const result = await handler.execute(buildCtx({ to: [fixture.aliceId], subject: 'Hi', body: 'Hi.', task_id: 'pay-contractor' }));
    expect(result).toMatchObject({ success: false, error: expect.stringContaining('No draft was saved') });
    expect(mockFetch).not.toHaveBeenCalled();
  });

  it('Case 2: Draft payload does not include reply_to_message_id', async () => {
    mockFetch.mockResolvedValue(
      new Response(JSON.stringify(DRAFT_RESPONSE), { status: 200 }),
    );

    const ctx = buildCtx();
    await handler.execute(ctx);

    const body = sentPayload(mockFetch);
    expect(body.reply_to_message_id).toBeUndefined();
    expect(body.subject).toBe('Hello from CEO');
  });

  it('Case 5: No To recipient — returns { success: false }', async () => {
    const ctx = buildCtx({ to: [], to_addresses: [], subject: 'Hello', body: 'Hi.' });
    const result = await handler.execute(ctx);

    expect(result.success).toBe(false);
    expect((result as { error: string }).error).toContain('to_addresses');
    expect(mockFetch).not.toHaveBeenCalled();
  });

  it('Case 6: Missing subject — returns { success: false }', async () => {
    const ctx = buildCtx({ to: [fixture.aliceId], subject: '', body: 'Hi.' });
    const result = await handler.execute(ctx);

    expect(result.success).toBe(false);
    expect((result as { error: string }).error).toContain('subject');
    expect(mockFetch).not.toHaveBeenCalled();
  });

  it('Case 7: Missing body — returns { success: false }', async () => {
    const ctx = buildCtx({ to: [fixture.aliceId], subject: 'Hello', body: '' });
    const result = await handler.execute(ctx);

    expect(result.success).toBe(false);
    expect((result as { error: string }).error).toContain('body');
    expect(mockFetch).not.toHaveBeenCalled();
  });

  it('Case 8: Nylas API error — returns { success: false }', async () => {
    mockFetch.mockResolvedValue(
      new Response('Internal Server Error', { status: 500 }),
    );

    const ctx = buildCtx();
    const result = await handler.execute(ctx);

    expect(result.success).toBe(false);
    expect((result as { error: string }).error).toBeTruthy();
  });

  it('Case 9: Body converted from markdown to HTML with clickable links', async () => {
    mockFetch.mockResolvedValue(
      new Response(JSON.stringify(DRAFT_RESPONSE), { status: 200 }),
    );

    const ctx = buildCtx({
      to: [fixture.aliceId],
      subject: 'Hello',
      body: '**Bold text** and [profile](https://example.com/profile)',
    });
    await handler.execute(ctx);

    const body = sentPayload(mockFetch);
    // markdownToHtml should produce HTML tags from the markdown input
    expect(body.body).toContain('<strong>Bold text</strong>');
    expect(body.body).toContain('<a href="https://example.com/profile"');
    expect(body.body).toContain('>profile</a>');
  });

  it('Case 10: No CC field in payload when cc is empty', async () => {
    mockFetch.mockResolvedValue(
      new Response(JSON.stringify(DRAFT_RESPONSE), { status: 200 }),
    );

    const ctx = buildCtx({
      to: [fixture.aliceId],
      subject: 'Hello',
      body: 'Hi.',
    });
    await handler.execute(ctx);

    // cc should be absent when not provided (not an empty array)
    expect(sentPayload(mockFetch).cc).toBeUndefined();
  });

  it('Case 11: Body exceeds max length — returns { success: false }', async () => {
    const ctx = buildCtx({
      to: [fixture.aliceId],
      subject: 'Hello',
      body: 'x'.repeat(50_001),
    });
    const result = await handler.execute(ctx);

    expect(result.success).toBe(false);
    expect((result as { error: string }).error).toContain('50000');
    expect(mockFetch).not.toHaveBeenCalled();
  });

  it('Case 13: No principal mailbox connected — returns { success: false } without calling Nylas', async () => {
    const ctx: ToolContext = {
      ...buildCtx(),
      principalMailboxes: stubPrincipalMailboxes({ mailboxes: [] }),
    } as unknown as ToolContext;

    const result = await handler.execute(ctx);

    expect(result.success).toBe(false);
    expect((result as { error: string }).error).toContain('No principal mailbox is connected');
    // No Nylas call should have been made
    expect(mockFetch).not.toHaveBeenCalled();
  });

  describe('mailbox choice (#2475)', () => {
    const folders = [
      { id: 'SENT', name: 'Sent', attributes: ['\\Sent'] },
      { id: 'INBOX', name: 'Inbox', attributes: ['\\Inbox'] },
    ];
    const sentToAlice = {
      id: 'm1', threadId: 't1', subject: 'Earlier note', from: [{ email: 'ceo@work.example.com' }],
      to: [{ email: 'alice@example.com' }], cc: [], bcc: [], body: '', snippet: '', date: 1000, unread: false, folders: [], attachments: [],
    };
    const fake = (sent: unknown[]) => ({
      listFolders: async () => folders,
      listMessages: async (o: { folders: string[] }) => (o.folders[0] === 'SENT' ? sent : []),
    });
    function twoCtx(extra: Record<string, unknown> = {}, history: 'work' | 'personal' = 'work'): ToolContext {
      const base = buildCtx();
      return {
        ...base,
        input: { ...(base.input as Record<string, unknown>), ...extra },
        principalMailboxes: stubPrincipalMailboxes({
          mailboxes: [
            mailboxView('work', 'Work', 'ceo@work.example.com', true),
            mailboxView('personal', 'Personal', 'ceo@personal.example.com'),
          ],
          grantId: (id) => `grant-${id}`,
          gatewayClients: history === 'work'
            ? { work: fake([sentToAlice]), personal: fake([]) }
            : { work: fake([]), personal: fake([{ ...sentToAlice, from: [{ email: 'ceo@personal.example.com' }] }]) },
        }),
      } as unknown as ToolContext;
    }

    it('returns needs_mailbox with evidence and creates nothing', async () => {
      const result = await handler.execute(twoCtx());
      expect(result.success).toBe(true);
      const data = (result as { data: { needs_mailbox: boolean; evidence: Array<{ mailbox: string; sent_count: number }> } }).data;
      expect(data.needs_mailbox).toBe(true);
      expect(data.evidence.find((e) => e.mailbox === 'work')!.sent_count).toBe(1);
      expect(mockFetch).not.toHaveBeenCalled();
    });

    it('creates in the stated mailbox and reports the verdict, keeping the label without the topic', async () => {
      mockFetch.mockResolvedValue(new Response(JSON.stringify(DRAFT_RESPONSE), { status: 200 }));
      const result = await handler.execute(twoCtx({ mailbox: 'work' }));
      expect(result.success).toBe(true);
      const data = (result as { data: Record<string, unknown> }).data;
      // Evidence alone is half of D5: with no topic asserted, the label stays and there is no note.
      expect(data).toMatchObject({ draft_id: 'draft-compose-1', mailbox: 'work', mailbox_label: 'Work', evidence: 'agrees' });
      expect(data).not.toHaveProperty('account_note');
      expect(String(mockFetch.mock.calls[0]![0])).toContain('grant-work');
    });

    it('evidence and topic both agreeing drop the label and add the note', async () => {
      mockFetch.mockResolvedValue(new Response(JSON.stringify(DRAFT_RESPONSE), { status: 200 }));
      const result = await handler.execute(twoCtx({ mailbox: 'work', topic_matches_account: true }));
      const data = (result as { data: Record<string, unknown> }).data;
      expect(data).toMatchObject({ draft_id: 'draft-compose-1', mailbox: 'work', evidence: 'agrees', account_note: ACCOUNT_NOT_IN_DOUBT });
      // No judgement call (D5): the label is left out so the agent does not name the account.
      expect(data).not.toHaveProperty('mailbox_label');
    });

    it('a personal contact on a work topic drafted in personal keeps the label and gets no note', async () => {
      mockFetch.mockResolvedValue(new Response(JSON.stringify(DRAFT_RESPONSE), { status: 200 }));
      // All the history is in personal (evidence agrees), but the agent does not assert the topic.
      const result = await handler.execute(twoCtx({ mailbox: 'personal', topic_matches_account: false }, 'personal'));
      const data = (result as { data: Record<string, unknown> }).data;
      expect(data).toMatchObject({ mailbox: 'personal', mailbox_label: 'Personal', evidence: 'agrees' });
      expect(data).not.toHaveProperty('account_note');
    });

    it('a created draft is still reported when evidence fails afterwards', async () => {
      mockFetch.mockResolvedValue(new Response(JSON.stringify(DRAFT_RESPONSE), { status: 200 }));
      const ctx = twoCtx({ mailbox: 'work' });
      const svc = ctx.principalMailboxes as unknown as { list: () => Promise<unknown[]> };
      const realList = svc.list;
      let calls = 0;
      svc.list = async () => {
        calls += 1;
        if (calls > 1) throw new Error('registry down');
        return realList();
      };
      const result = await handler.execute(ctx);
      expect(result.success).toBe(true);
      const data = (result as { data: Record<string, unknown> }).data;
      expect(data).toMatchObject({ draft_id: 'draft-compose-1', mailbox: 'work' });
      expect(data).not.toHaveProperty('evidence');
      expect(data).toMatchObject({ evidence_unavailable: true });
      expect((ctx.log.warn as ReturnType<typeof vi.fn>)).toHaveBeenCalled();
    });

    it('needs_mailbox path: an evidence failure returns an error and creates nothing', async () => {
      const ctx = twoCtx();
      const svc = ctx.principalMailboxes as unknown as { list: () => Promise<unknown[]> };
      const realList = svc.list;
      let calls = 0;
      svc.list = async () => {
        calls += 1;
        if (calls > 1) throw new Error('registry down');
        return realList();
      };
      const result = await handler.execute(ctx);
      expect(result.success).toBe(false);
      expect((result as { error: string }).error).toContain('mailbox');
      expect(mockFetch).not.toHaveBeenCalled();
      expect((ctx.log.warn as ReturnType<typeof vi.fn>)).toHaveBeenCalled();
    });

    it('rejects an unknown mailbox instead of falling back', async () => {
      const result = await handler.execute(twoCtx({ mailbox: 'nope' }));
      expect(result.success).toBe(false);
      expect(mockFetch).not.toHaveBeenCalled();
    });

    it('single mailbox needs no mailbox input and returns no evidence', async () => {
      mockFetch.mockResolvedValue(new Response(JSON.stringify(DRAFT_RESPONSE), { status: 200 }));
      const result = await handler.execute(buildCtx());
      expect(result.success).toBe(true);
      const data = (result as { data: Record<string, unknown> }).data;
      expect(data).not.toHaveProperty('evidence');
      expect(data).not.toHaveProperty('needs_mailbox');
      // The account is still named, as reply and edit do (B9).
      expect(data).toMatchObject({ mailbox: 'work', mailbox_label: 'Work' });
    });

    it('a mailbox list that throws is a plain failure, never a thrown skill (SF7)', async () => {
      const ctx = twoCtx({ mailbox: 'work' });
      (ctx.principalMailboxes as unknown as { list: () => Promise<unknown[]> }).list = async () => { throw new Error('registry down'); };
      const result = await handler.execute(ctx);
      expect(result).toEqual({ success: false, error: 'The principal mailboxes are unavailable. No draft was saved.' });
      expect(mockFetch).not.toHaveBeenCalled();
      expect((ctx.log.error as ReturnType<typeof vi.fn>)).toHaveBeenCalledWith(expect.objectContaining({ errName: 'Error' }), expect.any(String));
    });
  });

  // Recipients by reference, raw addresses by provenance (#2053, ADR-047).
  describe('recipients', () => {
    function ok(): void {
      mockFetch.mockResolvedValue(new Response(JSON.stringify(DRAFT_RESPONSE), { status: 200 }));
    }

    function refused(result: Awaited<ReturnType<CeoInboxDraftComposeHandler['execute']>>): string {
      expect(result.success).toBe(false);
      expect(mockFetch).not.toHaveBeenCalled();
      return (result as { error: string }).error;
    }

    it('saves a referenced contact with their display name', async () => {
      ok();
      const result = await handler.execute(buildCtx({ to: [fixture.aliceId], subject: 'Hello', body: 'Hi.' }));

      expect(result.success).toBe(true);
      expect(sentPayload(mockFetch).to).toEqual([{ name: 'Alice Archer', email: 'alice@example.com' }]);
    });

    it('resolves cc references and the principal alias; a contact with two addresses gets the primary', async () => {
      ok();
      const result = await handler.execute(buildCtx({
        to: [fixture.sanjayId],
        cc: ['principal', fixture.aliceId],
        subject: 'Hello',
        body: 'Hi.',
      }));

      expect(result.success).toBe(true);
      const payload = sentPayload(mockFetch);
      expect(payload.to).toEqual([{ name: 'Sanjay Rao', email: 'sanjay@work.example' }]);
      expect(payload.cc).toEqual([
        { name: 'Pat Principal', email: 'pat@home.example' },
        { name: 'Alice Archer', email: 'alice@example.com' },
      ]);
    });

    // #2262: "email me that" was delegated here and became a draft from the principal to themselves.
    it.each([
      { to: ['principal'] },
      { to: ['principal#personal'], cc: ['principal'] },
    ])('refuses a draft addressed only to the principal, and points at email-send (%j)', async (recipients) => {
      const error = refused(await handler.execute(buildCtx({ ...recipients, subject: 'Refresh done', body: 'Link.' })));
      expect(error).toMatch(/only to the principal/);
      expect(error).toContain('email-send');
      expect(error).toContain('No draft was saved.');
    });

    // #2822: a scheduled run's reply reaches no one, so "the coordinator sends it" lost every update.
    it.each(['scheduler', 'bullpen'])('on a %s turn, points the refusal at a Bullpen post to the coordinator', async (channelId) => {
      const ctx = { ...buildCtx({ to: ['principal'], subject: 'Inbox pass', body: 'Done.' }), channelId };
      const error = refused(await handler.execute(ctx));
      expect(error).toMatch(/only to the principal/);
      expect(error).toContain('bullpen-post');
      expect(error).toContain('["coordinator"]');
      expect(error).not.toContain('email-send');
      expect(error).toContain('No draft was saved.');
    });

    it('keeps the coordinator wording on a delegated turn', async () => {
      const ctx = { ...buildCtx({ to: ['principal'], subject: 'Refresh done', body: 'Link.' }), channelId: 'internal' };
      const error = refused(await handler.execute(ctx));
      expect(error).toContain('so the coordinator sends it to the principal with email-send');
      expect(error).not.toContain('bullpen-post');
    });

    it('marks the principal-only refusal as a policy hold, not a failure (#2587)', async () => {
      const result = await handler.execute(buildCtx({ to: ['principal'], subject: 'Refresh done', body: 'Link.' }));
      expect(result).toMatchObject({ success: false, errorType: 'POLICY_HOLD' });
      const byId = await handler.execute(buildCtx({ to: [fixture.principalId], subject: 'Refresh done', body: 'Link.' }));
      expect(byId).toMatchObject({ success: false, errorType: 'POLICY_HOLD' });
    });

    it('refuses a draft to the principal\'s contact ID, not just the alias', async () => {
      const error = refused(await handler.execute(buildCtx({ to: [fixture.principalId], subject: 'Refresh done', body: 'Link.' })));
      expect(error).toMatch(/only to the principal/);
    });

    // A sourced raw copy of the principal's address used to skip the check; the To/Cc
    // dedup then saved a draft to the principal alone (#2268 review).
    it.each([
      { to: ['principal'], to_addresses: ['pat@home.example'] },
      { to: ['principal'], cc_addresses: ['PAT@home.example'] },
      { to_addresses: ['pat@home.example'] },
    ])('refuses a principal-only draft that names the principal by raw address (%j)', async (recipients) => {
      const sources = sourcesWith('pat@home.example');
      const error = refused(await handler.execute(buildCtx({ ...recipients, subject: 'Refresh done', body: 'Link.' }, sources)));
      expect(error).toMatch(/only to the principal/);
    });

    it('still saves a draft to the principal plus a raw address that is someone else', async () => {
      ok();
      const sources = sourcesWith('jordan@quillfeather.example');
      const result = await handler.execute(buildCtx({
        to: ['principal'], to_addresses: ['jordan@quillfeather.example'], subject: 'Hello', body: 'Hi.',
      }, sources));
      expect(result.success).toBe(true);
    });

    it('still saves a draft to the principal when someone else is on it', async () => {
      ok();
      const result = await handler.execute(buildCtx({ to: ['principal', fixture.aliceId], subject: 'Hello', body: 'Hi.' }));
      expect(result.success).toBe(true);
    });

    // #3010: an attachment handed to the coordinator as a draft to Curia, left in the principal's Drafts.
    it.each([
      { name: 'boot list', ctx: { selfEmails: ['curia@office.example'] } },
      { name: 'live accounts', ctx: { curiaEmailAddresses: async () => ['Curia@Office.example'] } },
    ])('refuses a draft addressed only to Curia and points at the temp file ($name)', async ({ ctx: extra }) => {
      const sources = sourcesWith('curia@office.example');
      const ctx = { ...buildCtx({ to_addresses: ['curia@office.example'], subject: 'Fwd: invoice', body: 'For filing.' }, sources), ...extra } as ToolContext;
      const result = await handler.execute(ctx);
      expect(result).toEqual({ success: false, error: CURIA_ONLY_ERROR, errorType: 'POLICY_HOLD' });
      expect(CURIA_ONLY_ERROR).toContain('temp_file_url');
      expect(mockFetch).not.toHaveBeenCalled();
    });

    it('still saves a draft to Curia when someone else is on it', async () => {
      ok();
      const sources = sourcesWith('curia@office.example');
      const ctx = { ...buildCtx({ to: [fixture.aliceId], cc_addresses: ['curia@office.example'], subject: 'Hello', body: 'Hi.' }, sources), selfEmails: ['curia@office.example'] } as ToolContext;
      expect((await handler.execute(ctx)).success).toBe(true);
    });

    it('refuses a reference that matches no contact, and saves nothing', async () => {
      const error = refused(await handler.execute(buildCtx({
        to: ['4fdfd02a-1466-46ca-b37b-13bb564fe3f0'], subject: 'Hello', body: 'Hi.',
      })));
      expect(error).toContain('No contact has ID');
      expect(error).toContain('No draft was saved.');
      // Points at the raw path for someone with no verified email on file.
      expect(error).toContain('to_addresses');
    });

    it("refuses a sourced raw address that belongs to a blocked contact", async () => {
      const result = await handler.execute(buildCtx({
        to_addresses: ['blake@example.com'], subject: 'Hello', body: 'Hi.',
      }, sourcesWith('blake@example.com')));
      const error = refused(result);
      expect(error).toContain('blocked contact');
      expect(error).not.toContain('blake@example.com');
      // The check ran and refused by rule: a policy hold (#2587).
      expect(result).toMatchObject({ errorType: 'POLICY_HOLD' });
    });

    it('refuses a raw address when the blocked-contact check cannot run', async () => {
      const ctx = buildCtx({ to_addresses: ['jordan@quillfeather.example'], subject: 'Hello', body: 'Hi.' }, sourcesWith('jordan@quillfeather.example'));
      vi.spyOn(fixture.contacts, 'resolveByChannelIdentity').mockRejectedValue(new Error('db down'));
      const result = await handler.execute(ctx);
      const error = refused(result);
      expect(error).toContain('could not be checked');
      // A failed lookup is a failure, not a hold (#2587).
      expect(result).not.toHaveProperty('errorType');
    });

    it('refuses a blocked contact, and saves nothing', async () => {
      const error = refused(await handler.execute(buildCtx({
        to: [fixture.aliceId], cc: [fixture.blockedId], subject: 'Hello', body: 'Hi.',
      })));
      expect(error).toContain('blocked');
    });

    it('refuses a contact with no verified email, and never echoes the unverified address', async () => {
      const error = refused(await handler.execute(buildCtx({
        to: [fixture.unverifiedId], subject: 'Hello', body: 'Hi.',
      })));
      expect(error).toContain('no verified, active email address');
      expect(error).not.toContain('uma@example.com');
    });

    it('refuses an address in to and points at to_addresses', async () => {
      const error = refused(await handler.execute(buildCtx({
        to: ['alice@example.com'], subject: 'Hello', body: 'Hi.',
      })));
      expect(error).toContain('to_addresses');
      expect(error).not.toContain('alice@example.com');
    });

    it('accepts a raw address that has a source, including a mailing list, with no display name', async () => {
      ok();
      const sources = sourcesWith('Jordan@Quillfeather.example', 'board-list@groups.example');
      const result = await handler.execute(buildCtx({
        to_addresses: ['jordan@quillfeather.example'],
        cc_addresses: ['board-list@groups.example'],
        subject: 'Hello',
        body: 'Hi.',
      }, sources));

      expect(result.success).toBe(true);
      const payload = sentPayload(mockFetch);
      expect(payload.to).toEqual([{ email: 'jordan@quillfeather.example' }]);
      expect(payload.cc).toEqual([{ email: 'board-list@groups.example' }]);
    });

    it('refuses a raw address with no source — a typo of a sourced one — and saves nothing', async () => {
      const sources = sourcesWith('jordan@quillfeather.example');
      const error = refused(await handler.execute(buildCtx({
        to_addresses: ['jordan@quilfeather.example'], subject: 'Hello', body: 'Hi.',
      }, sources)));
      expect(error).toContain('to_addresses entry 1');
      expect(error).toContain('No draft was saved.');
      expect(error).not.toContain('quilfeather');
    });

    it('refuses the whole draft when one of several raw addresses has no source', async () => {
      const sources = sourcesWith('jordan@quillfeather.example');
      const error = refused(await handler.execute(buildCtx({
        to: [fixture.aliceId],
        to_addresses: ['jordan@quillfeather.example'],
        cc_addresses: ['invented@nowhere.example'],
        subject: 'Hello',
        body: 'Hi.',
      }, sources)));
      expect(error).toContain('cc_addresses entry 1');
    });

    it('refuses a raw address when the call has no sources at all', async () => {
      const ctx = buildCtx({ to_addresses: ['jordan@quillfeather.example'], subject: 'Hello', body: 'Hi.' });
      delete (ctx as { identifierSources?: unknown }).identifierSources;
      refused(await handler.execute(ctx));
    });

    it('refuses a contact reference in to_addresses', async () => {
      const error = refused(await handler.execute(buildCtx({
        to_addresses: [fixture.aliceId], subject: 'Hello', body: 'Hi.',
      })));
      expect(error).toContain('a contact ID goes in to');
    });

    it('keeps one entry for a recipient named twice, and drops a Cc that is already on To', async () => {
      ok();
      const sources = sourcesWith('alice@example.com');
      const result = await handler.execute(buildCtx({
        to: [fixture.aliceId],
        to_addresses: ['alice@example.com'],
        cc: [fixture.aliceId],
        subject: 'Hello',
        body: 'Hi.',
      }, sources));

      expect(result.success).toBe(true);
      const payload = sentPayload(mockFetch);
      expect(payload.to).toEqual([{ name: 'Alice Archer', email: 'alice@example.com' }]);
      expect(payload.cc).toBeUndefined();
    });

    it('refuses a malformed recipient input rather than dropping it', async () => {
      const error = refused(await handler.execute(buildCtx({
        to: [fixture.aliceId], cc: [123], subject: 'Hello', body: 'Hi.',
      })));
      expect(error).toContain('cc must be');
    });

    it('refuses more than 25 recipients', async () => {
      const error = refused(await handler.execute(buildCtx({
        to: Array.from({ length: 26 }, () => fixture.aliceId), subject: 'Hello', body: 'Hi.',
      })));
      expect(error).toContain('Too many recipients');
    });
  });

  describe('attachments', () => {
    it('uses multipart FormData when attachments are provided', async () => {
      mockReadFile.mockResolvedValue(Buffer.from('pdf content'));
      mockFetch.mockResolvedValue(
        new Response(JSON.stringify(DRAFT_RESPONSE), { status: 200 }),
      );

      const ctx = buildCtx({
        to: [fixture.aliceId],
        subject: 'See attached',
        body: 'Please review.',
        attachments: [
          { file_url: 'file:///tmp/report.pdf', filename: 'report.pdf', content_type: 'application/pdf' },
        ],
      });

      const result = await handler.execute(ctx);

      expect(result.success).toBe(true);
      // The fetch body must be FormData (not a JSON string) when attachments are present
      const [, init] = mockFetch.mock.calls[0]!;
      expect((init as RequestInit).body).toBeInstanceOf(FormData);
    });

    it('uses plain JSON when no attachments are provided', async () => {
      mockFetch.mockResolvedValue(
        new Response(JSON.stringify(DRAFT_RESPONSE), { status: 200 }),
      );

      const ctx = buildCtx();
      await handler.execute(ctx);

      const [, init] = mockFetch.mock.calls[0]!;
      // Without attachments, body is a JSON string (not FormData)
      expect(typeof (init as RequestInit).body).toBe('string');
    });

    it('returns error when attachments input is malformed', async () => {
      const ctx = buildCtx({
        to: [fixture.aliceId],
        subject: 'Hello',
        body: 'Hi',
        attachments: 'not-an-array',
      });

      const result = await handler.execute(ctx);

      expect(result.success).toBe(false);
      expect((result as { error: string }).error).toContain('array');
      expect(mockFetch).not.toHaveBeenCalled();
    });

    it('returns error when attachment file cannot be read', async () => {
      mockReadFile.mockRejectedValue(new Error('ENOENT: no such file'));

      const ctx = buildCtx({
        to: [fixture.aliceId],
        subject: 'Hello',
        body: 'Hi',
        attachments: [
          { file_url: 'file:///tmp/missing.pdf', filename: 'missing.pdf', content_type: 'application/pdf' },
        ],
      });

      const result = await handler.execute(ctx);

      expect(result.success).toBe(false);
      expect((result as { error: string }).error).toContain('Attachment error');
      expect(mockFetch).not.toHaveBeenCalled();
    });

    it('returns error when more than 10 attachments are provided', async () => {
      const ctx = buildCtx({
        to: [fixture.aliceId],
        subject: 'Hello',
        body: 'Hi',
        attachments: Array.from({ length: 11 }, (_, i) => ({
          file_url: `file:///tmp/file${i}.pdf`,
          filename: `file${i}.pdf`,
          content_type: 'application/pdf',
        })),
      });

      const result = await handler.execute(ctx);

      expect(result.success).toBe(false);
      expect((result as { error: string }).error).toContain('Attachment error');
      expect(mockFetch).not.toHaveBeenCalled();
    });

    it('returns error when attachments exceed the 20 MB total size limit', async () => {
      // Two 11 MB buffers = 22 MB > 20 MB limit
      mockReadFile.mockResolvedValue(Buffer.alloc(11 * 1024 * 1024));
      mockFetch.mockResolvedValue(
        new Response(JSON.stringify(DRAFT_RESPONSE), { status: 200 }),
      );

      const ctx = buildCtx({
        to: [fixture.aliceId],
        subject: 'Hello',
        body: 'Hi',
        attachments: [
          { file_url: 'file:///tmp/a.pdf', filename: 'a.pdf', content_type: 'application/pdf' },
          { file_url: 'file:///tmp/b.pdf', filename: 'b.pdf', content_type: 'application/pdf' },
        ],
      });

      const result = await handler.execute(ctx);

      expect(result.success).toBe(false);
      expect((result as { error: string }).error).toContain('Attachment error');
      expect(mockFetch).not.toHaveBeenCalled();
    });
  });
});

describe('ceo-inbox-draft-compose manifest', () => {
  // Some OpenRouter upstreams for the standard tier (Morph, Wafer) decode tool arguments
  // in schema property order. A model that opens with `subject` can then never go back
  // to an optional field listed before it, so recipients listed first were dropped and
  // the draft had no To line in half of case 30g's runs (#2209). Required fields first,
  // recipients after.
  it('lists subject and body before the recipient fields', () => {
    const manifest = JSON.parse(readFileSync(join(import.meta.dirname, 'tool.json'), 'utf8')) as {
      inputs: Record<string, string>;
    };
    const keys = Object.keys(manifest.inputs);
    expect(keys).toContain('subject');
    expect(keys).toContain('body');
    const lastRequired = Math.max(keys.indexOf('subject'), keys.indexOf('body'));
    for (const field of ['to', 'cc', 'to_addresses', 'cc_addresses']) {
      expect(keys.indexOf(field), field).toBeGreaterThan(lastRequired);
    }
  });
});
