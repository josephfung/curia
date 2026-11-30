import { describe, it, expect, vi, beforeEach } from 'vitest';

const { mockMessages, mockFolders } = vi.hoisted(() => {
  const mockMessages = {
    list: vi.fn(),
    find: vi.fn(),
    send: vi.fn(),
    update: vi.fn(),
  };
  const mockFolders = {
    list: vi.fn(),
    create: vi.fn(),
  };
  return { mockMessages, mockFolders };
});

vi.mock('nylas', () => {
  class MockNylas {
    messages = mockMessages;
    drafts = { create: vi.fn() };
    folders = mockFolders;
  }
  return { default: MockNylas };
});

import { NylasClient } from '../../../../src/channels/email/nylas-client.js';
import pino from 'pino';

const logger = pino({ level: 'silent' });

function mockMsg(overrides: { folders?: string[]; unread?: boolean } = {}) {
  return {
    id: 'msg-1',
    threadId: 'thread-1',
    subject: 'Test subject',
    from: [{ name: 'Sender', email: 'sender@example.com' }],
    to: [{ email: 'ceo@example.com' }],
    cc: [],
    bcc: [],
    body: 'Body text',
    snippet: 'Body text',
    date: 1744000000,
    unread: overrides.unread ?? true,
    starred: false,
    folders: overrides.folders ?? ['INBOX'],
    headers: undefined,
  };
}

describe('NylasClient.markAsRead', () => {
  let client: NylasClient;

  beforeEach(() => {
    vi.clearAllMocks();
    client = new NylasClient('test-api-key', 'test-grant-id', logger);
  });

  it('calls messages.update with unread: false', async () => {
    mockMessages.update.mockResolvedValue({ data: mockMsg({ unread: false }) });

    await client.markAsRead('msg-1');

    expect(mockMessages.update).toHaveBeenCalledWith({
      identifier: 'test-grant-id',
      messageId: 'msg-1',
      requestBody: { unread: false },
    });
  });

  it('throws if the Nylas update call fails', async () => {
    mockMessages.update.mockRejectedValue(new Error('Nylas API 500'));

    await expect(client.markAsRead('msg-1')).rejects.toThrow('Nylas API 500');
  });
});

describe('NylasClient.listFolders', () => {
  let client: NylasClient;

  beforeEach(() => {
    vi.clearAllMocks();
    client = new NylasClient('test-api-key', 'test-grant-id', logger);
  });

  it('returns normalized folder objects', async () => {
    mockFolders.list.mockResolvedValue({
      data: [
        { id: 'folder-1', name: 'INBOX', object: 'folder', grantId: 'test-grant-id' },
        { id: 'folder-2', name: 'SECURITY', object: 'folder', grantId: 'test-grant-id' },
      ],
    });

    const folders = await client.listFolders();

    expect(folders).toEqual([
      { id: 'folder-1', name: 'INBOX' },
      { id: 'folder-2', name: 'SECURITY' },
    ]);
    expect(mockFolders.list).toHaveBeenCalledWith({
      identifier: 'test-grant-id',
    });
  });

  it('throws if the Nylas API call fails', async () => {
    mockFolders.list.mockRejectedValue(new Error('Nylas API 403'));

    await expect(client.listFolders()).rejects.toThrow('Nylas API 403');
  });

  it('follows next_cursor to the last page (#2083)', async () => {
    mockFolders.list
      .mockResolvedValueOnce({ data: [{ id: 'INBOX', name: 'INBOX' }], nextCursor: 'c2' })
      .mockResolvedValueOnce({ data: [{ id: 'Label_7', name: 'Receipts' }] });

    const folders = await client.listFolders();

    expect(folders.map((f) => f.id)).toEqual(['INBOX', 'Label_7']);
    expect(mockFolders.list).toHaveBeenLastCalledWith({
      identifier: 'test-grant-id',
      queryParams: { pageToken: 'c2' },
    });
  });

  it('stops on an empty page even if a cursor is present', async () => {
    mockFolders.list.mockResolvedValue({ data: [], nextCursor: 'forever' });

    expect(await client.listFolders()).toEqual([]);
    expect(mockFolders.list).toHaveBeenCalledTimes(1);
  });

  it('reuses the list until createFolder runs', async () => {
    mockFolders.list.mockResolvedValue({ data: [{ id: 'INBOX', name: 'INBOX' }] });
    mockFolders.create.mockResolvedValue({ data: { id: 'Label_9', name: 'New' } });

    await client.listFolders();
    await client.listFolders();
    expect(mockFolders.list).toHaveBeenCalledTimes(1);

    await client.createFolder('New');
    await client.listFolders();
    expect(mockFolders.list).toHaveBeenCalledTimes(2);
  });

  it('passes a sub-second remainder to the SDK in seconds', async () => {
    // The SDK reads a timeout under 1000 as seconds, so 400 ms must go as 0.4.
    mockFolders.list.mockResolvedValue({ data: [] });

    await client.listFolders({ deadline: Date.now() + 400 });

    const timeout = mockFolders.list.mock.calls[0]![0].overrides.timeout as number;
    expect(timeout).toBeGreaterThan(0.3);
    expect(timeout).toBeLessThanOrEqual(0.4);
  });
});

describe('NylasClient.createFolder', () => {
  let client: NylasClient;

  beforeEach(() => {
    vi.clearAllMocks();
    client = new NylasClient('test-api-key', 'test-grant-id', logger);
  });

  it('creates a folder and returns the normalized result', async () => {
    mockFolders.create.mockResolvedValue({
      data: { id: 'folder-new', name: 'SECURITY', object: 'folder', grantId: 'test-grant-id' },
    });

    const folder = await client.createFolder('SECURITY');

    expect(folder).toEqual({ id: 'folder-new', name: 'SECURITY' });
    expect(mockFolders.create).toHaveBeenCalledWith({
      identifier: 'test-grant-id',
      requestBody: { name: 'SECURITY' },
    });
  });

  it('throws if the Nylas API call fails', async () => {
    mockFolders.create.mockRejectedValue(new Error('Nylas API 409'));

    await expect(client.createFolder('DUPLICATE')).rejects.toThrow('Nylas API 409');
  });

  it('drops the cached folder list even when the create throws', async () => {
    // A 5xx can follow a committed create; the "list to check" advice must see fresh data.
    mockFolders.list.mockResolvedValue({ data: [{ id: 'INBOX', name: 'INBOX' }] });
    mockFolders.create.mockRejectedValue(new Error('Nylas API 503'));

    await client.listFolders();
    await expect(client.createFolder('New')).rejects.toThrow('Nylas API 503');
    await client.listFolders();

    expect(mockFolders.list).toHaveBeenCalledTimes(2);
  });

  it.each([
    ['succeeds', () => mockFolders.create.mockResolvedValue({ data: { id: 'L9', name: 'New' } })],
    ['fails', () => mockFolders.create.mockRejectedValue(new Error('Nylas API 503'))],
  ])('does not cache a list that began before a create that %s', async (_label, arrange) => {
    arrange();
    let release!: (v: unknown) => void;
    mockFolders.list.mockReturnValueOnce(new Promise((resolve) => { release = resolve; }));
    mockFolders.list.mockResolvedValue({ data: [{ id: 'INBOX', name: 'INBOX' }, { id: 'L9', name: 'New' }] });

    const staleList = client.listFolders();
    await client.createFolder('New').catch(() => undefined);
    release({ data: [{ id: 'INBOX', name: 'INBOX' }] });
    await staleList;

    const fresh = await client.listFolders();
    expect(mockFolders.list).toHaveBeenCalledTimes(2);
    expect(fresh.map((f) => f.id)).toEqual(['INBOX', 'L9']);
  });
});

describe('NylasClient.updateMessageFolders', () => {
  let client: NylasClient;

  beforeEach(() => {
    vi.clearAllMocks();
    client = new NylasClient('test-api-key', 'test-grant-id', logger);
  });

  it('updates the message folder list and returns normalized message', async () => {
    const updatedFolders = ['INBOX', 'folder-security'];
    mockMessages.update.mockResolvedValue({ data: mockMsg({ folders: updatedFolders }) });

    const result = await client.updateMessageFolders('msg-1', updatedFolders);

    expect(result.folders).toEqual(updatedFolders);
    expect(mockMessages.update).toHaveBeenCalledWith({
      identifier: 'test-grant-id',
      messageId: 'msg-1',
      requestBody: { folders: updatedFolders },
    });
  });

  it('throws if the Nylas update call fails', async () => {
    mockMessages.update.mockRejectedValue(new Error('Nylas API 500'));

    await expect(client.updateMessageFolders('msg-1', ['INBOX'])).rejects.toThrow('Nylas API 500');
  });
});
