// Lives in src (not skills/_shared) so the principal-mailboxes service can build it: the API key
// and grant id are then read where they are stored and never handed to skill code (F7).
// skills/_shared/ceo-nylas-client.ts re-exports it.
// Thin Nylas v3 REST API wrapper for principal inbox skills.
// Uses fetch() directly — no dependency on the core NylasClient or Nylas SDK.
// This is intentional: the principal's email is a separate data source accessed via
// dedicated secrets, not through the core's channel account infrastructure.

import { nylasApiUri } from '../../nylas/region.js';
import { budgetExpired, remainingMs } from '../../util/call-budget.js';
import type { CallBudget } from '../../util/call-budget.js';
import { markMessageRequestError } from './nylas-message-id.js';
import { withoutReadOnlySystemLabels } from './system-labels.js';


// Nylas guidance: requests with limit > 20 on list endpoints trigger concurrent-user 429s.
export const NYLAS_MAX_LIST_LIMIT = 20;
// Ceiling for listFolders. Nylas pages folders (default 50); a cursor that never
// ends must not loop. 500 is the same scan cap listAllDrafts uses.
const FOLDER_SCAN_LIMIT = 500;
// Maximum number of retry attempts for 429 / 5xx responses before giving up.
const NYLAS_MAX_RETRIES = 3;
// Base backoff delay in ms — doubles each attempt (plus ±25% jitter).
const NYLAS_BACKOFF_BASE_MS = 500;
// Upper cap for any computed backoff delay, including a Retry-After header value.
// Prevents a rogue or misbehaving Retry-After from hanging a skill indefinitely.
// A client with a CallBudget also refuses any delay that outlasts the budget.
const NYLAS_MAX_BACKOFF_MS = 30_000;
// How long a folder list is reused. Label, update-folders and read all need one,
// and folders change rarely. Five minutes covers a triage run's burst of calls.
// createFolder drops the entry, so a label it creates is seen at once (#2083).
const FOLDER_CACHE_TTL_MS = 5 * 60_000;

// Folder lists by grant id. Module-level because handlers build a fresh client
// on every call.
const folderCache = new Map<string, { folders: NylasFolder[]; expiresAt: number }>();

/** Drop every cached folder list. For tests. */
export function clearFolderCache(): void {
  folderCache.clear();
}

// ── Response types ──────────────────────────────────────────────────────────

export interface NylasParticipant {
  name?: string;
  email: string;
}

export interface NylasMessageSummary {
  id: string;
  threadId: string;
  subject: string;
  from: NylasParticipant[];
  // to and cc are included in list responses by the Nylas v3 API. Needed by
  // the Sent folder sweep (issue #633) so the contacts agent can collect recipient
  // addresses without a separate getMessage() call per message.
  to: NylasParticipant[];
  cc: NylasParticipant[];
  snippet: string;
  date: number;
  unread: boolean;
  folders: string[];
  attachments: EmailAttachmentMeta[];
}

export interface NylasMessageFull extends NylasMessageSummary {
  // to and cc are inherited from NylasMessageSummary
  bcc: NylasParticipant[];
  body: string;
  labels: string[];
  // attachments is inherited from NylasMessageSummary via extends
}

export interface NylasDraft {
  id: string;
  /** Nylas thread id when the draft is threaded; empty for cold compose. */
  threadId: string;
  subject: string;
  to: NylasParticipant[];
  cc: NylasParticipant[];
}

// Drafts are a *separate* Nylas v3 resource (`/drafts`), not part of the
// `/messages` collection. Listing the DRAFTS folder via `/messages?in=DRAFT`
// always returns an empty array regardless of how many drafts exist (issue #1000).
export interface NylasDraftSummary {
  id: string;
  threadId: string;
  subject: string;
  to: NylasParticipant[];
  cc: NylasParticipant[];
  snippet: string;
  date: number;
}

export interface NylasDraftFull extends NylasDraftSummary {
  bcc: NylasParticipant[];
  body: string;
  /** How many attachments the draft carries, inline parts included. The bytes are not read. */
  attachmentCount?: number;
  /** The message this draft replies to; empty for a draft that is not a reply. */
  replyToMessageId?: string;
}

// Partial update payload for an existing draft. Only the provided fields are
// sent to Nylas — omitted fields are left untouched on the server, so e.g.
// updating `to` alone must not blank out the draft's existing `cc`/`body`.
export interface UpdateDraftOptions {
  to?: NylasParticipant[];
  cc?: NylasParticipant[];
  subject?: string;
  body?: string;
}

export interface NylasFolder {
  id: string;
  name: string;
}

export interface EmailAttachmentMeta {
  /** Nylas attachment ID — pass to ceo-inbox-download-attachment. */
  id: string;
  /** Original filename (e.g. "receipt.pdf"). */
  filename: string;
  /** MIME type (e.g. "application/pdf"). */
  contentType: string;
  /** Size in bytes. */
  size: number;
  /** True when the attachment is a calendar invite payload (ICS / text/calendar). */
  isCalendarInvite?: boolean;
}

/**
 * A resolved outbound attachment ready to include in a draft.
 * Content is raw bytes — callers must read the file before constructing this.
 */
export interface DraftAttachment {
  filename: string;
  contentType: string;
  content: Buffer;
}

// ── List options ────────────────────────────────────────────────────────────

export interface ListMessagesOptions {
  limit?: number;
  folder?: string;
  unread?: boolean;
  query?: string;
  receivedAfter?: number;
  /** Inclusive upper bound (Unix seconds). Nylas returns messages with date <= this. Paired with
   *  receivedAfter, this bounds a sub-window for oldest-first backlog draining (#1431). */
  receivedBefore?: number;
  /** Only messages in this Nylas thread (`thread_id`), as the voice calibration reads a reply's thread (#2802). */
  threadId?: string;
}

// Gmail system labels use specific IDs that don't always match the display
// name shown in the Gmail UI.  LLMs (and humans) commonly use the display
// name or a plausible variation.  This map normalizes the most frequent
// mismatches so callers don't need to know the exact Gmail label ID.
const GMAIL_FOLDER_ALIASES: Record<string, string> = {
  DRAFTS: 'DRAFT',     // Gmail UI: "Drafts" → API label: DRAFT
  STARRED: 'STARRED',  // No-op — already correct, listed for completeness
};

// ── Logger interface (matches pino's signature) ─────────────────────────────

interface Logger {
  info(obj: Record<string, unknown>, msg: string): void;
  warn(obj: Record<string, unknown>, msg: string): void;
  error(obj: Record<string, unknown>, msg: string): void;
  debug(obj: Record<string, unknown>, msg: string): void;
}

// ── Error class ─────────────────────────────────────────────────────────────

export class NylasApiError extends Error {
  constructor(
    public readonly status: number,
    public readonly endpoint: string,
    message: string,
  ) {
    super(message);
    this.name = 'NylasApiError';
  }
}

/** How a paced listing ended early on an error it could not retry past (#2362). */
export type ListingEndKind = 'rate_limited' | 'server_error' | 'network';

/**
 * The kind of a transient Nylas failure: 429 (rate limited), 5xx (server) or 0 (the fetch
 * itself failed: DNS, reset, timeout). Null for anything else (auth, bad request, a bug).
 */
export function transientEndKind(status: number | undefined): ListingEndKind | null {
  if (status === 429) return 'rate_limited';
  if (status === 0) return 'network';
  if (status !== undefined && status >= 500 && status <= 599) return 'server_error';
  return null;
}

// ── Client ──────────────────────────────────────────────────────────────────

export class CeoNylasClient {
  // ECMAScript private (#), not TypeScript `private` (item 8, B6): the grant (in the URL) and the
  // API key (in the Authorization header) are not reachable at runtime from code holding a client.
  // The request helpers are # too: each takes any URL and attaches the Authorization header.
  readonly #baseUrl: string;
  readonly #grantId: string;
  readonly #headers: Record<string, string>;
  private readonly log: Logger;
  private readonly budget: CallBudget | undefined;

  /**
   * @param budget  The tool call's time budget. Handlers pass `ctx`. When it runs
   *                out, the in-flight request is aborted and no further request
   *                is sent.
   * @param apiUri  The Nylas region's API host (nylasApiUri); defaults to the US region.
   */
  constructor(apiKey: string, grantId: string, log: Logger, budget?: CallBudget, apiUri: string = nylasApiUri('us')) {
    this.#baseUrl = `${apiUri}/v3/grants/${grantId}`;
    this.#grantId = grantId;
    this.#headers = {
      Authorization: `Bearer ${apiKey}`,
      Accept: 'application/json',
      'Content-Type': 'application/json',
    };
    this.log = log;
    this.budget = budget;
  }

  // ── Messages ────────────────────────────────────────────────────────────

  async listMessages(options: ListMessagesOptions = {}): Promise<NylasMessageSummary[]> {
    const { messages } = await this.listMessagesPage(options);
    return messages;
  }

  // One page of listMessages, plus Nylas's `next_cursor` so callers can keep
  // paging. A follow-up page re-sends the in/unread/received_* filters with
  // `page_token`: the cursor does NOT carry them, and a token-only request
  // pages through the whole mailbox (#2377). A search_query_native follow-up
  // stays token-only; re-sending filters there is rejected.
  async listMessagesPage(
    options: ListMessagesOptions & { pageToken?: string } = {},
  ): Promise<{ messages: NylasMessageSummary[]; nextCursor?: string }> {
    const params = new URLSearchParams();
    params.set('limit', String(Math.min(options.limit ?? NYLAS_MAX_LIST_LIMIT, NYLAS_MAX_LIST_LIMIT)));
    if (options.pageToken) {
      params.set('page_token', options.pageToken);
    }
    if (options.query) {
      if (!options.pageToken) {
        // Nylas v3: search_query_native cannot be combined with any other filter
        // param except limit and page_token — sending in/unread/received_after
        // alongside it returns HTTP 400 "invalid_request_error".
        if (options.folder || options.unread !== undefined || options.receivedAfter !== undefined || options.receivedBefore !== undefined || options.threadId !== undefined) {
          this.log.warn(
            { suppressedOptions: { folder: options.folder, unread: options.unread, receivedAfter: options.receivedAfter, receivedBefore: options.receivedBefore, threadId: options.threadId } },
            'nylas: listMessages — folder/unread/receivedAfter/receivedBefore/threadId ignored because search_query_native is set (Nylas v3 limitation)',
          );
        }
        params.set('search_query_native', options.query);
      }
    } else {
      this.setMessageFilters(params, options, !options.pageToken);
    }

    const url = `${this.#baseUrl}/messages?${params}`;
    const { data, nextCursor } = await this.#requestWithCursor<NylasApiMessage[]>('GET', url, 'listMessages');

    return { messages: data.map(normalizeMessageSummary), nextCursor };
  }

  // The in/unread/received_*/thread_id filters for a /messages request. Sent on every
  // page, follow-ups included, because Nylas's cursor does not carry them.
  private setMessageFilters(
    params: URLSearchParams,
    options: ListMessagesOptions,
    logAlias: boolean,
  ): void {
    if (options.folder) {
      const normalized = GMAIL_FOLDER_ALIASES[options.folder] ?? options.folder;
      if (logAlias && normalized !== options.folder) {
        this.log.info(
          { original: options.folder, normalized },
          'nylas: listMessages — normalized folder alias to Gmail label ID',
        );
      }
      params.set('in', normalized);
    }
    if (options.unread !== undefined) params.set('unread', String(options.unread));
    if (options.receivedAfter !== undefined) params.set('received_after', String(options.receivedAfter));
    if (options.receivedBefore !== undefined) params.set('received_before', String(options.receivedBefore));
    if (options.threadId !== undefined) params.set('thread_id', options.threadId);
  }

  // Exhaustively list messages by following Nylas's `next_cursor`, up to `maxScan`
  // total messages. Nylas returns messages newest-first, so a single fixed-limit
  // listMessages() call silently drops everything past the first page — on a busy
  // Sent folder that means lost observations (issue: #1429 review). This walks all
  // pages so a watermark-scoped poll actually sees every message in the window.
  //
  // Filters (in/unread/received_after/received_before) are re-sent with every
  // page_token: Nylas's cursor does not carry them, so a token-only follow-up
  // pages through the whole mailbox (#2377). `truncated` is true when the maxScan
  // ceiling was hit with more pages still available — callers must NOT treat the
  // window as fully drained in that case.
  async listAllMessages(
    options: ListMessagesOptions & {
      maxScan?: number;
      /** Sleep between pages (default 0: none). Doubles, up to 30 s, after a page that saw a 429. */
      pageDelayMs?: number;
      /**
       * Called once per page with the HTTP requests it took (retries included) and whether any was
       * a 429. A page that arrived includes its `messages`; a page that failed does not. Returning
       * `false` stops paging after this page (`truncated` if a cursor remains), so a caller with a
       * request budget keeps the messages read so far (#2362).
       *
       * Setting it also keeps what was read when a later page fails transiently (429 or 5xx
       * after retries, or a failed fetch): the listing returns those messages with
       * `truncated: true` and `endedOn` naming the error, instead of throwing. A failed page
       * is still reported to onPage (its requests count). A first page that fails still throws.
       */
      onPage?: (info: { requests: number; rateLimited: boolean; messages?: NylasMessageSummary[] }) => boolean | void;
    } = {},
  ): Promise<{ messages: NylasMessageSummary[]; truncated: boolean; endedOn?: ListingEndKind }> {
    const maxScan = options.maxScan ?? 500;
    let pageDelayMs = options.pageDelayMs ?? 0;
    const pageSize = Math.min(options.limit ?? NYLAS_MAX_LIST_LIMIT, NYLAS_MAX_LIST_LIMIT);

    const messages: NylasMessageSummary[] = [];
    let pageToken: string | undefined;
    let truncated = false;

    for (;;) {
      const params = new URLSearchParams();
      params.set('limit', String(pageSize));
      if (pageToken) params.set('page_token', pageToken);
      this.setMessageFilters(params, options, false);
      const url = `${this.#baseUrl}/messages?${params}`;

      const stats: RequestStats = { requests: 0, rateLimited: false };
      let page: { data: NylasApiMessage[]; nextCursor?: string };
      try {
        page = await this.#requestWithCursor<NylasApiMessage[]>('GET', url, 'listAllMessages', undefined, stats);
      } catch (err) {
        if (!options.onPage) throw err;
        options.onPage({ requests: stats.requests, rateLimited: stats.rateLimited });
        const endedOn = err instanceof NylasApiError ? transientEndKind(err.status) : null;
        if (endedOn === null || messages.length === 0) throw err;
        this.log.warn(
          { endedOn, status: (err as NylasApiError).status, read: messages.length },
          'nylas: listAllMessages ended early on a transient error; keeping the pages already read',
        );
        return { messages: messages.slice(0, maxScan), truncated: true, endedOn };
      }
      const { data, nextCursor } = page;
      const pageMessages = data.map(normalizeMessageSummary);
      const keepGoing = options.onPage?.({ requests: stats.requests, rateLimited: stats.rateLimited, messages: pageMessages });
      if (stats.rateLimited) pageDelayMs = Math.min(pageDelayMs * 2, NYLAS_MAX_BACKOFF_MS);
      messages.push(...pageMessages);
      if (keepGoing === false) {
        truncated = Boolean(nextCursor);
        break;
      }

      // An empty page with a cursor would otherwise spin forever — bail out, but
      // treat a lingering cursor as truncation so the caller doesn't mistake an
      // incomplete walk for a fully-drained window.
      if (data.length === 0) {
        truncated = Boolean(nextCursor);
        break;
      }
      if (messages.length >= maxScan) {
        truncated = Boolean(nextCursor);
        break;
      }
      if (!nextCursor) break;
      pageToken = nextCursor;
      if (pageDelayMs > 0) await this.#pageDelay(pageDelayMs, 'listAllMessages');
    }

    // slice() defends against a final page overshooting maxScan when maxScan is not a
    // multiple of pageSize; if it actually trims anything, that's a truncation too even
    // if the last page carried no cursor.
    const capped = messages.slice(0, maxScan);
    return { messages: capped, truncated: truncated || capped.length < messages.length };
  }

  async getMessage(messageId: string): Promise<NylasMessageFull> {
    const url = `${this.#baseUrl}/messages/${encodeURIComponent(messageId)}`;
    const data = await this.#request<NylasApiMessage>('GET', url, 'getMessage').catch((err: unknown) => {
      throw markMessageRequestError(err);
    });
    return normalizeMessageFull(data);
  }

  // ── Drafts ──────────────────────────────────────────────────────────────

  async createDraftReply(options: {
    replyToMessageId: string;
    subject: string;
    body: string;
    to: NylasParticipant[];
    cc?: NylasParticipant[];
    attachments?: DraftAttachment[];
  }): Promise<NylasDraft> {
    const url = `${this.#baseUrl}/drafts`;
    const messagePayload: Record<string, unknown> = {
      reply_to_message_id: options.replyToMessageId,
      subject: options.subject,
      body: options.body,
      to: options.to,
    };
    if (options.cc && options.cc.length > 0) {
      messagePayload.cc = options.cc;
    }
    const data = await this.#requestDraft(url, 'createDraftReply', messagePayload, options.attachments);
    return {
      id: data.id,
      threadId: data.thread_id ?? '',
      subject: data.subject ?? '',
      to: (data.to ?? []).map(normParticipant),
      cc: (data.cc ?? []).map(normParticipant),
    };
  }

  // Create a brand-new draft (cold compose, no reply thread).
  // Unlike createDraftReply, this omits reply_to_message_id so the draft
  // lands in the principal's Drafts folder as a fresh outbound email.
  async createDraft(options: {
    subject: string;
    body: string;
    to: NylasParticipant[];
    cc?: NylasParticipant[];
    bcc?: NylasParticipant[];
    attachments?: DraftAttachment[];
  }): Promise<NylasDraft> {
    const url = `${this.#baseUrl}/drafts`;
    const messagePayload: Record<string, unknown> = {
      subject: options.subject,
      body: options.body,
      to: options.to,
    };
    if (options.cc && options.cc.length > 0) {
      messagePayload.cc = options.cc;
    }
    if (options.bcc && options.bcc.length > 0) {
      messagePayload.bcc = options.bcc;
    }
    const data = await this.#requestDraft(url, 'createDraft', messagePayload, options.attachments);
    return {
      id: data.id,
      threadId: data.thread_id ?? '',
      subject: data.subject ?? '',
      to: (data.to ?? []).map(normParticipant),
      cc: (data.cc ?? []).map(normParticipant),
    };
  }

  // List unsent drafts. Reads the dedicated `/drafts` resource — the `/messages`
  // collection never contains drafts, so the old `listMessages({folder:'DRAFTS'})`
  // path returned a silent empty array even when drafts existed (issue #1000).
  // Note: drafts have no "received" date, so there is no watermark/received_after
  // filter here — callers must not apply inbox watermarks to drafts.
  async listDrafts(options: { limit?: number } = {}): Promise<NylasDraftSummary[]> {
    const params = new URLSearchParams();
    params.set('limit', String(Math.min(options.limit ?? NYLAS_MAX_LIST_LIMIT, NYLAS_MAX_LIST_LIMIT)));
    const url = `${this.#baseUrl}/drafts?${params}`;
    const data = await this.#request<NylasApiDraftFull[]>('GET', url, 'listDrafts');
    return data.map(normalizeDraftSummary);
  }

  // Exhaustively list drafts by following Nylas's `next_cursor` pagination, up to
  // `maxScan` total drafts (a safety ceiling so a runaway mailbox can't loop
  // unbounded). Used by ceo-inbox-search, which filters client-side and would
  // otherwise miss matches beyond the first page — the exact "agent concludes the
  // draft doesn't exist" failure this work is fixing (issue #1000). `truncated`
  // is true when the ceiling was hit with more pages still available.
  async listAllDrafts(
    options: {
      maxScan?: number;
      pageSize?: number;
      /** Return after the page that contains a matching draft. The match is included. */
      stopWhen?: (draft: NylasDraftSummary) => boolean;
    } = {},
  ): Promise<{ drafts: NylasDraftSummary[]; truncated: boolean }> {
    const maxScan = options.maxScan ?? 500;
    const pageSize = Math.min(options.pageSize ?? NYLAS_MAX_LIST_LIMIT, NYLAS_MAX_LIST_LIMIT);

    const drafts: NylasDraftSummary[] = [];
    let pageToken: string | undefined;
    let truncated = false;

    for (;;) {
      const params = new URLSearchParams();
      params.set('limit', String(pageSize));
      if (pageToken) params.set('page_token', pageToken);
      const url = `${this.#baseUrl}/drafts?${params}`;

      const { data, nextCursor } = await this.#requestWithCursor<NylasApiDraftFull[]>('GET', url, 'listAllDrafts');
      const pageStart = drafts.length;
      drafts.push(...data.map(normalizeDraftSummary));

      // Stop on the page that contains the caller's match so a thread lookup
      // does not scan the rest of the mailbox. truncated stays false: the match
      // was found, the unread remainder was not a ceiling hit.
      const stopWhen = options.stopWhen;
      if (stopWhen && drafts.slice(pageStart).some((draft) => stopWhen(draft))) {
        return { drafts, truncated: false };
      }

      // An empty page with a cursor would otherwise spin forever — bail out.
      if (data.length === 0) break;

      if (drafts.length >= maxScan) {
        truncated = Boolean(nextCursor);
        break;
      }
      if (!nextCursor) break;
      pageToken = nextCursor;
    }

    return { drafts: drafts.slice(0, maxScan), truncated };
  }

  async getDraft(draftId: string): Promise<NylasDraftFull> {
    const url = `${this.#baseUrl}/drafts/${encodeURIComponent(draftId)}`;
    const data = await this.#request<NylasApiDraftFull>('GET', url, 'getDraft');
    return normalizeDraftFull(data);
  }

  // Update an existing draft (PUT /drafts/{id}). Only the provided fields are
  // sent; omitted fields are preserved server-side. This is the capability that
  // lets the principal fix a wrong-recipient or wrong-body draft without recreating it.
  async updateDraft(draftId: string, updates: UpdateDraftOptions): Promise<NylasDraftFull> {
    const url = `${this.#baseUrl}/drafts/${encodeURIComponent(draftId)}`;
    const payload: Record<string, unknown> = {};
    if (updates.to !== undefined) payload.to = updates.to;
    if (updates.cc !== undefined) payload.cc = updates.cc;
    if (updates.subject !== undefined) payload.subject = updates.subject;
    if (updates.body !== undefined) payload.body = updates.body;
    const data = await this.#request<NylasApiDraftFull>('PUT', url, 'updateDraft', payload);
    return normalizeDraftFull(data);
  }

  // Delete an unsent draft (DELETE /drafts/{id}).
  async deleteDraft(draftId: string): Promise<void> {
    const url = `${this.#baseUrl}/drafts/${encodeURIComponent(draftId)}`;
    await this.#request<unknown>('DELETE', url, 'deleteDraft');
  }

  // ── Message updates ──────────────────────────────────────────────────────

  async markAsRead(messageId: string): Promise<void> {
    const url = `${this.#baseUrl}/messages/${encodeURIComponent(messageId)}`;
    await this.#request<NylasApiMessage>('PUT', url, 'markAsRead', { unread: false }).catch((err: unknown) => {
      throw markMessageRequestError(err);
    });
  }

  async markAsStarred(messageId: string, starred = true): Promise<void> {
    const url = `${this.#baseUrl}/messages/${encodeURIComponent(messageId)}`;
    await this.#request<NylasApiMessage>('PUT', url, 'markAsStarred', { starred }).catch((err: unknown) => {
      throw markMessageRequestError(err);
    });
  }

  async updateMessageFolders(
    messageId: string,
    folders: string[],
  ): Promise<{ id: string; folders: string[] }> {
    const url = `${this.#baseUrl}/messages/${encodeURIComponent(messageId)}`;
    const payload = { folders: withoutReadOnlySystemLabels(folders) };
    const data = await this.#request<NylasApiMessage>('PUT', url, 'updateMessageFolders', payload).catch(
      (err: unknown) => {
        throw markMessageRequestError(err);
      },
    );
    return { id: data.id, folders: data.folders ?? [] };
  }

  // ── Folders ─────────────────────────────────────────────────────────────

  // Cached per grant for FOLDER_CACHE_TTL_MS. Returns a copy, so a caller that
  // edits the array cannot change what the next caller sees.
  async listFolders(): Promise<NylasFolder[]> {
    const cached = folderCache.get(this.#grantId);
    if (cached && cached.expiresAt > Date.now()) {
      return [...cached.folders];
    }

    const folders: NylasFolder[] = [];
    let pageToken: string | undefined;

    for (;;) {
      const params = new URLSearchParams();
      params.set('limit', String(NYLAS_MAX_LIST_LIMIT));
      if (pageToken) params.set('page_token', pageToken);
      const url = `${this.#baseUrl}/folders?${params}`;
      const { data, nextCursor } = await this.#requestWithCursor<NylasApiFolder[]>('GET', url, 'listFolders');
      folders.push(...data.map((f) => ({ id: f.id, name: f.name ?? '' })));

      // An empty page with a cursor would otherwise spin forever.
      if (data.length === 0 || !nextCursor) break;
      if (folders.length >= FOLDER_SCAN_LIMIT) {
        this.log.warn(
          { cap: FOLDER_SCAN_LIMIT },
          'nylas: listFolders hit the scan cap with more pages remaining',
        );
        break;
      }
      pageToken = nextCursor;
    }

    folderCache.set(this.#grantId, { folders, expiresAt: Date.now() + FOLDER_CACHE_TTL_MS });
    return [...folders];
  }

  async createFolder(name: string): Promise<NylasFolder> {
    const url = `${this.#baseUrl}/folders`;
    const payload = { name };
    const data = await this.#request<NylasApiFolder>('POST', url, 'createFolder', payload);
    folderCache.delete(this.#grantId);
    return { id: data.id, name: data.name ?? name };
  }

  // ── Attachments ─────────────────────────────────────────────────────────

  /**
   * Download a message attachment's raw bytes.
   * Uses a dedicated fetch (not the JSON request<T> wrapper) because the
   * download endpoint returns binary data, not a JSON envelope.
   *
   * @param attachmentId  Nylas attachment ID
   * @param messageId     ID of the message the attachment belongs to (required by Nylas API)
   */
  async downloadAttachment(attachmentId: string, messageId: string): Promise<Buffer> {
    const url = `${this.#baseUrl}/attachments/${encodeURIComponent(attachmentId)}/download?message_id=${encodeURIComponent(messageId)}`;
    this.log.debug({ operation: 'downloadAttachment' }, 'nylas: downloadAttachment');
    this.throwIfCancelled('downloadAttachment');

    let res: Response;
    try {
      res = await fetch(url, {
        method: 'GET',
        headers: {
          // Always set in the constructor; the Record<string, string> index access types
          // it as possibly-undefined, which the DOM HeadersInit (in scope for the skills
          // typecheck) rejects.
          Authorization: this.#headers.Authorization!,
          Accept: 'application/octet-stream',
        },
        signal: this.budget?.signal,
      });
    } catch (err) {
      this.throwIfCancelled('downloadAttachment');
      this.log.error({ err }, 'nylas: downloadAttachment fetch failed');
      throw new NylasApiError(0, 'downloadAttachment', `Fetch failed: ${String(err)}`);
    }

    if (!res.ok) {
      const text = await res.text().catch((bodyErr) => {
        this.log.warn({ bodyErr, status: res.status }, 'nylas: downloadAttachment could not read error response body');
        return '(unreadable body)';
      });
      this.log.error({ status: res.status }, 'nylas: downloadAttachment API error');
      throw new NylasApiError(
        res.status,
        'downloadAttachment',
        `Nylas downloadAttachment: HTTP ${res.status} — ${text}`,
      );
    }

    let arrayBuffer: ArrayBuffer;
    try {
      arrayBuffer = await res.arrayBuffer();
    } catch (err) {
      this.log.error({ err }, 'nylas: downloadAttachment body read failed');
      throw new NylasApiError(0, 'downloadAttachment', `Body read failed: ${String(err)}`);
    }
    return Buffer.from(arrayBuffer);
  }

  // ── Internal fetch wrapper ──────────────────────────────────────────────

  /**
   * POST a draft creation request to the Nylas REST API.
   *
   * When `attachments` is absent or empty, sends a plain JSON body (same as before).
   * When attachments are present, switches to multipart/form-data:
   *   - Part "message": JSON string of the draft metadata
   *   - Parts "file0", "file1", …: binary attachment content
   *
   * Nylas v3 REST requires multipart for any draft that includes file attachments.
   * The Node.js global `FormData` (available since Node 18) handles boundary encoding.
   * We intentionally omit the Content-Type header when using FormData so that fetch
   * can set it automatically with the correct multipart boundary.
   */
  async #requestDraft(
    url: string,
    operation: string,
    messagePayload: Record<string, unknown>,
    attachments?: DraftAttachment[],
  ): Promise<NylasApiDraft> {
    if (!attachments || attachments.length === 0) {
      return this.#request<NylasApiDraft>('POST', url, operation, messagePayload);
    }

    this.log.debug({ operation, attachmentCount: attachments.length }, `nylas: ${operation} (multipart)`);

    const form = new FormData();
    // Append as a plain string (not a Blob) so the part has no filename= attribute
    // in Content-Disposition — a Blob would produce filename="blob", causing Nylas
    // to treat the message metadata as a file upload and reject the request.
    form.append('message', JSON.stringify(messagePayload));
    for (let i = 0; i < attachments.length; i++) {
      const att = attachments[i]!;
      // Node's `Buffer` (typed `Buffer<ArrayBufferLike>`) is not assignable to the DOM
      // `BlobPart` union (in scope for the skills typecheck), which requires an
      // ArrayBufferView backed specifically by ArrayBuffer — a zero-copy view over the
      // Buffer keeps the ArrayBufferLike (possibly SharedArrayBuffer) buffer type. Copy
      // into a fresh ArrayBuffer-backed Uint8Array; attachments are email-sized, so the
      // copy is negligible and the bytes are identical.
      const bytes = new Uint8Array(att.content);
      form.append(`file${i}`, new Blob([bytes], { type: att.contentType }), att.filename);
    }

    // Omit Content-Type — fetch sets it automatically with the multipart boundary.
    const headersWithoutContentType: Record<string, string> = { ...this.#headers };
    delete headersWithoutContentType['Content-Type'];
    this.throwIfCancelled(operation);
    let res: Response;
    try {
      res = await fetch(url, {
        method: 'POST',
        headers: headersWithoutContentType,
        body: form,
        signal: this.budget?.signal,
      });
    } catch (err) {
      this.throwIfCancelled(operation);
      this.log.error({ err, operation }, `nylas: ${operation} fetch failed`);
      throw new NylasApiError(0, operation, `Fetch failed: ${String(err)}`);
    }

    if (!res.ok) {
      const text = await res.text().catch(() => '(unreadable body)');
      this.log.error({ status: res.status, operation }, `nylas: ${operation} API error`);
      throw new NylasApiError(res.status, operation, `Nylas ${operation}: HTTP ${res.status} — ${text}`);
    }

    const json = (await res.json()) as { data: NylasApiDraft };
    return json.data;
  }

  async #request<T>(
    method: string,
    url: string,
    operation: string,
    body?: unknown,
  ): Promise<T> {
    const { data } = await this.#requestWithCursor<T>(method, url, operation, body);
    return data;
  }

  // Same as request<T>, but also surfaces Nylas's `next_cursor` for paginated
  // list endpoints. request<T> delegates here and drops the cursor.
  //
  // 429 is retried regardless of HTTP method (the request was rejected before
  // processing, so there's no duplicate-action risk). 5xx is retried only for
  // GET — POST/PUT mutations may have been processed before the gateway returned
  // 502/503, so retrying them risks duplicate sends or double-writes.
  //
  // Backoff honors the Retry-After header (capped at NYLAS_MAX_BACKOFF_MS) and
  // falls back to exponential + ±25% jitter. After NYLAS_MAX_RETRIES attempts,
  // a typed NylasApiError is thrown with an explicit message so downstream
  // agents never misread a rate-limit as an auth/credential failure.
  //
  // With a budget, a delay that would end after the deadline is not slept: the
  // call fails at once with the same status, marked transient (#2083).
  async #requestWithCursor<T>(
    method: string,
    url: string,
    operation: string,
    body?: unknown,
    stats?: RequestStats,
  ): Promise<{ data: T; nextCursor?: string }> {
    this.log.debug({ operation, method }, `nylas: ${operation}`);

    const init: RequestInit = { method, headers: this.#headers, signal: this.budget?.signal };
    if (body !== undefined) {
      init.body = JSON.stringify(body);
    }

    const isGet = method.toUpperCase() === 'GET';

    let attempt = 0;
    for (;;) {
      this.throwIfCancelled(operation);
      // Counted before the fetch: an attempt that fails without a response still went out.
      if (stats) stats.requests++;
      let res: Response;
      try {
        res = await fetch(url, init);
      } catch (err) {
        this.throwIfCancelled(operation);
        this.log.error({ err, operation }, `nylas: ${operation} fetch failed`);
        throw new NylasApiError(0, operation, `Fetch failed: ${String(err)}`);
      }
      if (stats && res.status === 429) stats.rateLimited = true;

      // 429 is always retriable (rejected before processing). 5xx only on GET
      // (POST/PUT may have been processed before the gateway returned 5xx).
      const isRetriable = res.status === 429 || (res.status >= 500 && isGet);
      if (isRetriable && attempt < NYLAS_MAX_RETRIES) {
        // Discard the body to release the connection slot before sleeping.
        await res.body?.cancel();

        const retryAfterRaw = res.headers.get('Retry-After');
        const retryAfterSeconds = retryAfterRaw !== null ? Number(retryAfterRaw) : NaN;
        let baseDelayMs: number;
        if (Number.isFinite(retryAfterSeconds) && retryAfterSeconds > 0) {
          baseDelayMs = retryAfterSeconds * 1000;
          if (baseDelayMs > NYLAS_MAX_BACKOFF_MS) {
            this.log.warn(
              { retryAfterSeconds, operation },
              `nylas: Retry-After exceeds cap — clamping to ${NYLAS_MAX_BACKOFF_MS}ms`,
            );
            baseDelayMs = NYLAS_MAX_BACKOFF_MS;
          }
        } else {
          if (retryAfterRaw !== null) {
            // Header present but not a plain-integer delta-seconds value (e.g. HTTP-date
            // format). Log it and fall back to exponential backoff.
            this.log.warn({ retryAfterRaw, operation }, 'nylas: unparseable Retry-After header — using backoff');
          }
          baseDelayMs = Math.min(NYLAS_BACKOFF_BASE_MS * 2 ** attempt, NYLAS_MAX_BACKOFF_MS);
        }
        // ±25% jitter to spread concurrent retries from multiple ceo-inbox skills.
        const delayMs = Math.round(baseDelayMs * (0.75 + Math.random() * 0.5));
        const leftMs = remainingMs(this.budget);
        if (delayMs >= leftMs) {
          this.log.warn(
            { status: res.status, operation, attempt, delayMs, leftMs },
            `nylas: ${operation} transient error — retry delay outlasts the call's budget, failing fast`,
          );
          const what = res.status === 429 ? 'rate limited (HTTP 429)' : `HTTP ${res.status}`;
          throw new NylasApiError(
            res.status,
            operation,
            `Nylas ${operation}: ${what}. The retry wait (${delayMs}ms) is longer than the ` +
              `${Math.max(0, leftMs)}ms this call has left. Transient, not an auth/credential failure: retry shortly.`,
          );
        }
        this.log.warn(
          { status: res.status, operation, attempt, delayMs },
          `nylas: ${operation} transient error — retrying after ${delayMs}ms`,
        );
        await this.sleep(delayMs);
        attempt++;
        continue;
      }

      if (!res.ok) {
        const text = await res.text().catch(() => '(unreadable body)');
        if (res.status === 429) {
          // Retries exhausted on a rate-limit. Throw a message that unambiguously
          // identifies this as transient congestion, not an auth/credential problem,
          // so agents cannot misnarrate it as "OAuth token expired."
          this.log.error(
            { status: 429, operation, totalAttempts: attempt + 1 },
            `nylas: ${operation} rate limited — retries exhausted`,
          );
          throw new NylasApiError(
            429,
            operation,
            `Nylas ${operation}: rate limited (HTTP 429) — transient, not an auth/credential failure. ${text}`,
          );
        }
        this.log.error({ status: res.status, operation, totalAttempts: attempt + 1 }, `nylas: ${operation} API error`);
        throw new NylasApiError(res.status, operation, `Nylas ${operation}: HTTP ${res.status} — ${text}`);
      }

      // A DELETE may answer with just a request id and no data envelope.
      if (method.toUpperCase() === 'DELETE') {
        await res.body?.cancel();
        return { data: undefined as T };
      }

      const json = (await res.json()) as { data?: T; next_cursor?: string } | null;
      if (json == null || json.data === undefined) {
        this.log.error({ status: res.status, operation }, `nylas: ${operation} response missing data envelope`);
        throw new NylasApiError(res.status, operation, `Nylas ${operation}: response missing data envelope`);
      }
      return { data: json.data, nextCursor: json.next_cursor };
    }
  }

  // Refuse to send once the tool call has timed out. The execution layer has
  // given up on the call, so a request sent now is a write nobody waits for.
  private throwIfCancelled(operation: string): void {
    if (budgetExpired(this.budget)) {
      this.log.warn({ operation }, `nylas: ${operation} cancelled — the tool call timed out`);
      throw new NylasApiError(0, operation, `Nylas ${operation}: cancelled because the tool call timed out`);
    }
  }

  // The pause between pages of a paced scan. Like a retry wait, it is refused when it
  // would end after the call's deadline, so a paced scan cannot outlive its budget.
  async #pageDelay(delayMs: number, operation: string): Promise<void> {
    const leftMs = remainingMs(this.budget);
    if (delayMs >= leftMs) {
      this.log.warn({ operation, delayMs, leftMs }, `nylas: ${operation} page delay outlasts the call's budget, stopping`);
      throw new NylasApiError(
        0,
        operation,
        `Nylas ${operation}: the page delay (${delayMs}ms) is longer than the ${Math.max(0, leftMs)}ms this call has left`,
      );
    }
    await this.sleep(delayMs);
    this.throwIfCancelled(operation);
  }

  // A backoff sleep that ends early when the tool call times out. The caller's
  // next throwIfCancelled() then stops the retry.
  private sleep(ms: number): Promise<void> {
    const signal = this.budget?.signal;
    if (signal?.aborted) return Promise.resolve();
    return new Promise<void>((resolve) => {
      const done = () => {
        clearTimeout(timer);
        signal?.removeEventListener('abort', done);
        resolve();
      };
      const timer = setTimeout(done, ms);
      signal?.addEventListener('abort', done, { once: true });
    });
  }
}

// Filled in by #requestWithCursor so a caller can see what one logical request cost.
interface RequestStats {
  /** HTTP requests sent, retries included. */
  requests: number;
  /** True once any response was a 429, even if a retry then succeeded. */
  rateLimited: boolean;
}

// ── Nylas API raw shapes (internal) ─────────────────────────────────────────

interface NylasApiParticipant {
  name?: string;
  email: string;
}

interface NylasApiMessage {
  id: string;
  thread_id?: string;
  subject?: string;
  from?: NylasApiParticipant[];
  to?: NylasApiParticipant[];
  cc?: NylasApiParticipant[];
  bcc?: NylasApiParticipant[];
  body?: string;
  snippet?: string;
  date?: number;
  unread?: boolean;
  starred?: boolean;
  folders?: string[];
  labels?: string[];
  attachments?: NylasApiAttachment[];
}

interface NylasApiDraft {
  id: string;
  thread_id?: string;
  subject?: string;
  to?: NylasApiParticipant[];
  cc?: NylasApiParticipant[];
}

// Full raw draft shape returned by GET/PUT /drafts and GET /drafts/{id}.
interface NylasApiDraftFull {
  id: string;
  thread_id?: string;
  subject?: string;
  to?: NylasApiParticipant[];
  cc?: NylasApiParticipant[];
  bcc?: NylasApiParticipant[];
  body?: string;
  snippet?: string;
  date?: number;
  attachments?: NylasApiAttachment[];
  reply_to_message_id?: string;
}

interface NylasApiFolder {
  id: string;
  name?: string;
}

// Raw attachment shape from the Nylas v3 REST API (snake_case).
interface NylasApiAttachment {
  id: string;
  filename?: string;
  content_type: string;
  size?: number;
  is_inline?: boolean;
  content_disposition?: string;
}

// ── Normalization helpers ───────────────────────────────────────────────────

function normParticipant(p: NylasApiParticipant): NylasParticipant {
  return { name: p.name, email: p.email };
}

function normalizeAttachments(raw?: NylasApiAttachment[]): EmailAttachmentMeta[] {
  if (!raw || raw.length === 0) return [];
  return raw
    .filter((a) => {
      // Exclude inline parts (embedded images, signature graphics, CID-referenced content).
      // Check both fields: providers set either or both depending on their implementation.
      // Use startsWith for contentDisposition to catch 'inline; filename=...' variants.
      const markedInline = a.is_inline === true;
      const dispositionInline =
        typeof a.content_disposition === 'string' &&
        a.content_disposition.toLowerCase().startsWith('inline');
      return !markedInline && !dispositionInline;
    })
    .map((a) => ({
      id: a.id,
      filename: a.filename ?? 'unnamed',
      contentType: a.content_type,
      size: a.size ?? 0,
      ...(isCalendarInviteAttachment(a.filename, a.content_type) ? { isCalendarInvite: true } : {}),
    }));
}

function isCalendarInviteAttachment(filename: string | undefined, contentType: string | undefined): boolean {
  const lowerType = (contentType?.split(';', 1)[0] ?? '').trim().toLowerCase();
  const lowerName = filename?.toLowerCase() ?? '';
  return lowerType === 'text/calendar' ||
    lowerType === 'application/ics' ||
    lowerType === 'text/x-vcalendar' ||
    lowerName.endsWith('.ics');
}

function normalizeMessageSummary(msg: NylasApiMessage): NylasMessageSummary {
  return {
    id: msg.id,
    threadId: msg.thread_id ?? '',
    subject: msg.subject ?? '',
    from: (msg.from ?? []).map(normParticipant),
    // Nylas v3 list responses include to and cc. Expose them in the summary so
    // Sent-folder sweeps can collect recipient addresses without per-message reads.
    to: (msg.to ?? []).map(normParticipant),
    cc: (msg.cc ?? []).map(normParticipant),
    snippet: msg.snippet ?? '',
    date: msg.date ?? 0,
    unread: msg.unread ?? false,
    folders: msg.folders ?? [],
    attachments: normalizeAttachments(msg.attachments),
  };
}

function normalizeDraftSummary(draft: NylasApiDraftFull): NylasDraftSummary {
  return {
    id: draft.id,
    threadId: draft.thread_id ?? '',
    subject: draft.subject ?? '',
    to: (draft.to ?? []).map(normParticipant),
    cc: (draft.cc ?? []).map(normParticipant),
    snippet: draft.snippet ?? '',
    date: draft.date ?? 0,
  };
}

function normalizeDraftFull(draft: NylasApiDraftFull): NylasDraftFull {
  return {
    ...normalizeDraftSummary(draft),
    bcc: (draft.bcc ?? []).map(normParticipant),
    body: draft.body ?? '',
    attachmentCount: draft.attachments?.length ?? 0,
    replyToMessageId: draft.reply_to_message_id ?? '',
  };
}

function normalizeMessageFull(msg: NylasApiMessage): NylasMessageFull {
  return {
    ...normalizeMessageSummary(msg),
    // to and cc come from normalizeMessageSummary; only bcc is full-message-only.
    bcc: (msg.bcc ?? []).map(normParticipant),
    body: msg.body ?? '',
    labels: msg.labels ?? msg.folders ?? [],
  };
}

/**
 * The subject and sender of a message, for tools that report what they touched. The
 * spot-check pool (#2159) shows these to the principal so a triage sample is gradable.
 * The sender renders as "Name (email)", or just the email when there is no display name;
 * a missing or empty part is left out so callers can spread the result into their output.
 * Not "Name <email>": every skill result passes through sanitizeObjectOutput, which strips
 * "<...>" as a tag, so the address would never reach the agent or the digest.
 */
export function describeMessage(msg: Pick<NylasMessageSummary, 'subject' | 'from'>): { subject?: string; from?: string } {
  const sender = msg.from[0];
  const from = sender
    ? (sender.name?.trim() ? `${sender.name.trim()} (${sender.email})` : sender.email)
    : '';
  return {
    ...(msg.subject ? { subject: msg.subject } : {}),
    ...(from ? { from } : {}),
  };
}

// ── HTML → plain text utility ───────────────────────────────────────────────

// Block tags that start a new line. A Gmail signature often opens a <div> directly
// after the closing word, with no </div> or <br> between them; a newline only on
// the close glues "Thanks," to "-- ".
const BLOCK_OPEN =
  /<(?:div|p|li|tr|blockquote|h[1-6])\b[^>]*>/gi;
const BLOCK_CLOSE =
  /<\/(?:div|li|tr|blockquote|h[1-6])\s*>/gi;

/** Entities a href needs decoded before the scheme check. `&amp;` is last so `&amp;lt;` stays `&lt;`. */
function decodeHrefEntities(value: string): string {
  return value
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;|&apos;/gi, "'")
    .replace(/&nbsp;/gi, ' ')
    .replace(/&#(\d+);/g, (_, digits: string) => codePointChar(Number(digits)))
    .replace(/&#x([0-9a-f]+);/gi, (_, hex: string) => codePointChar(parseInt(hex, 16)))
    .replace(/&amp;/gi, '&');
}

function codePointChar(code: number): string {
  if (!Number.isInteger(code) || code < 0 || code > 0x10ffff || (code >= 0xd800 && code <= 0xdfff)) return '';
  return String.fromCodePoint(code);
}

/** The tag's own `href`. Walks the attributes, so `data-href` and a `href=` inside another value never match. */
function hrefAttribute(attrs: string): string | undefined {
  const attr = /([^\s"'<>/=]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'<>`]+)))?/g;
  for (let m = attr.exec(attrs); m !== null; m = attr.exec(attrs)) {
    if (m[1]!.toLowerCase() === 'href') return m[2] ?? m[3] ?? m[4];
  }
  return undefined;
}

/** http(s) and mailto only. javascript:, data:, whitespace, and control characters are dropped. */
function isSafeHref(decoded: string): boolean {
  if (decoded === '' || /[\u0000-\u001f\u007f<>\s]/.test(decoded)) return false;
  return /^(https?:\/\/|mailto:)/i.test(decoded);
}

/** Compare ignoring a mailto: prefix and one trailing slash; case only in the scheme and host (paths are case-sensitive). */
function hrefKey(decoded: string): string {
  let key = decoded.trim();
  if (/^mailto:/i.test(key)) return key.slice(7).toLowerCase();
  if (key.endsWith('/')) key = key.slice(0, -1);
  // markdown-it percent-encodes the href but shows the label decoded (café vs caf%C3%A9):
  // compare one spelling. decodeURI leaves reserved escapes (%2F, %3F) alone; malformed ones throw.
  try {
    key = decodeURI(key);
  } catch {
    // Not valid percent-encoding: compare the text as written.
  }
  return key.replace(/^(https?:\/\/[^/?#]*)/i, (origin) => origin.toLowerCase());
}

/**
 * The link text already is the URL, or already ends in `(URL)` from an earlier
 * conversion. Appending again turns one draft edit into `text (URL) (URL)`.
 */
function hrefAlreadyShown(decodedVisible: string, decodedHref: string): boolean {
  const key = hrefKey(decodedHref);
  if (key === '') return true;
  const full = decodedVisible.trim();
  // Exact first: a URL may itself end in punctuation (?q=hello!).
  if (hrefKey(full) === key) return true;
  let text = full;
  // A backward loop, not /[.,;:!?]+$/: that backtracks quadratically on a long punctuation run.
  let end = text.length;
  while (end > 0 && '.,;:!?'.includes(text[end - 1]!)) end--;
  text = text.slice(0, end);
  if (hrefKey(text) === key) return true;
  // Our own output is "text (URL)" and a URL holds no whitespace, so the group is the last
  // whitespace-delimited token: one comparison, linear in the label, parentheses in the URL included.
  if (!text.endsWith(')')) return false;
  let ws = text.length - 1;
  while (ws >= 0 && !/\s/.test(text[ws]!)) ws--;
  const tail = text.slice(ws + 1);
  return tail.startsWith('(') && hrefKey(tail.slice(1, -1)) === key;
}

/**
 * `<a href>` becomes `link text (URL)` so the model can see where the link goes.
 * The text stays even when the URL is dropped: a mismatch between the two is the
 * phishing signal, and a second copy of the same URL is not.
 */
function renderAnchors(html: string): string {
  // The opening tag skips quoted values whole, so a `>` inside `title="a > b"` does not end it.
  return html.replace(/<a\b((?:[^>"']|"[^"]*"|'[^']*')*)>([\s\S]*?)<\/a\s*>/gi, (_full, attrs: string, inner: string) => {
    const rawHref = hrefAttribute(attrs);
    if (rawHref === undefined) return inner;
    const decoded = decodeHrefEntities(rawHref).trim();
    if (/[<>]/.test(rawHref) || !isSafeHref(decoded)) return inner;
    const visible = decodeHrefEntities(inner.replace(/<[^>]+>/g, '')).trim();
    // The final text decode runs once more over the whole body: re-escape `&` so the
    // validated URL comes out decoded exactly once.
    const shown = decoded.replace(/&/g, '&amp;');
    if (visible === '') return shown;
    if (hrefAlreadyShown(visible, decoded)) return inner;
    return `${inner.trimEnd()} (${shown})`;
  });
}

export function htmlToPlainText(html: string | undefined | null): string {
  if (!html) return '';
  // First convert block-level tags to newlines (single-pass, not security-sensitive).
  // Open and close both break the line; </p> keeps a blank line. Runs of 3+ are
  // collapsed below, as before.
  let text = html
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(BLOCK_OPEN, '\n')
    .replace(/<\/p\s*>/gi, '\n\n')
    .replace(BLOCK_CLOSE, '\n');

  // Strip <script> and <style> blocks including their content. Loop until the
  // string stops changing to prevent nested-substitution bypass (e.g.
  // <scri<script>pt>…<scri<script>pt> leaves outer fragments that merge into
  // <script>…</script> after one pass; a second pass catches those).
  // [^>]* before the closing > handles padded tags like </script > and also
  // closing tags with unexpected attributes like </script foo> that \s* misses.
  for (let prev = ''; prev !== text; ) {
    prev = text;
    text = text.replace(/<script[^>]*>[\s\S]*?<\/script[^>]*>/gi, '');
    text = text.replace(/<style[^>]*>[\s\S]*?<\/style[^>]*>/gi, '');
  }

  // Anchors while the tags still exist. Script and style are already gone, so a
  // href hidden in one of those blocks is not rendered. The tag strip below
  // removes the <a> when the href was dropped.
  text = renderAnchors(text);

  // Strip all remaining HTML tags. Loop until stable — stripping a complete tag
  // can expose an incomplete <tagname fragment from a nested structure, and
  // stripping an incomplete fragment can in turn expose a new complete tag.
  // {0,500} caps the incomplete-tag pattern to prevent consuming large bodies
  // on inputs with a lone < far from any >.
  for (let prev = ''; prev !== text; ) {
    prev = text;
    text = text.replace(/<[^>]+>/g, ''); // complete tags
    text = text.replace(/<[a-zA-Z][^>]{0,500}/g, ''); // incomplete tags
  }

  // Decode HTML entities.
  // Order matters: &amp; must be decoded LAST to prevent double-decoding.
  // Decoding &amp; first would turn &amp;lt; into &lt; and then into <,
  // smuggling a literal < into the output.
  return text
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&nbsp;/g, ' ')
    .replace(/&amp;/g, '&')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}
