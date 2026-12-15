// CardUseRepo over a real card_use_requests table (migration 119). Windows use the DB clock, so
// back-dating created_at / approved_at via SQL exercises the 30-minute bounds.
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import pg from 'pg';
import { randomBytes, randomUUID } from 'node:crypto';
import { CardUseRepo } from '../../src/secrets/card-use-repo.js';
import { requireCuriaTestDatabase } from './require-test-db.js';

const { Pool } = pg;
const DATABASE_URL = process.env['DATABASE_URL'];
const describeIf = DATABASE_URL ? describe : describe.skip;

describeIf('CardUseRepo', () => {
  let pool: pg.Pool;
  let repo: CardUseRepo;
  const suffix = randomBytes(4).toString('hex');
  let seq = 0;

  beforeAll(async () => {
    pool = new Pool({ connectionString: DATABASE_URL });
    await requireCuriaTestDatabase(pool);
    repo = new CardUseRepo(pool);
  });

  afterAll(async () => {
    await pool.query(`DELETE FROM card_use_requests WHERE secret_name LIKE $1`, [`user.cu_${suffix}%`]);
    await pool.end();
  });

  // Each test gets its own secret name + conversation so grants never leak between tests.
  function fixture() {
    seq += 1;
    return { secretName: `user.cu_${suffix}_${seq}`, last4: '1111', cardId: randomUUID(), conversationId: `conv-${suffix}-${seq}` };
  }

  async function createApproved(f: { secretName: string; last4: string; cardId: string; conversationId: string }, siteUrl = 'https://www.aircanada.com/checkout') {
    const { id } = await repo.create({
      ...f,
      siteUrl,
      taskId: 'task-1',
      amount: 'CAD 100.00',
      purpose: 'flight',
      origin: { conversationId: f.conversationId },
    });
    expect(await repo.approve(id)).toBe('approved');
    return id;
  }

  it('create stores the registrable domain and round-trips through get', async () => {
    const f = fixture();
    const { id, siteDomain } = await repo.create({
      ...f,
      siteUrl: 'https://www.aircanada.com/checkout',
      taskId: 't',
      amount: '1',
      purpose: 'p',
      origin: { agentId: 'travel' },
    });
    expect(siteDomain).toBe('aircanada.com');
    await repo.setShortRef(id, 'ab12');
    const row = await repo.get(id);
    expect(row).toMatchObject({
      id,
      secretName: f.secretName,
      last4: '1111',
      siteDomain: 'aircanada.com',
      status: 'pending',
      approvalShortRef: 'ab12',
      origin: { agentId: 'travel' },
      approvedAt: null,
    });
    expect(row?.createdAt).toBeInstanceOf(Date);
    expect(await repo.get('00000000-0000-0000-0000-000000000000')).toBeNull();
  });

  it('create throws when the site has no registrable domain', async () => {
    const f = fixture();
    await expect(
      repo.create({ ...f, siteUrl: 'http://127.0.0.1/x', taskId: 't', amount: '1', purpose: 'p', origin: {} }),
    ).rejects.toThrow();
  });

  it('grant matches subdomain of approved site, refuses other top-level site', async () => {
    const f = fixture();
    await createApproved(f);
    const q = { ...f, field: 'number' as const };
    expect(await repo.consumeFill({ ...q, siteUrl: 'https://pay.aircanada.com/x' })).toBe('ok');
    expect(await repo.consumeFill({ ...q, siteUrl: 'https://checkout.example-pay.com' })).toBe('no_grant');
  });

  it('third number fill is refused', async () => {
    const f = fixture();
    await createApproved(f);
    const q = { ...f, siteUrl: 'https://www.aircanada.com', field: 'number' as const };
    expect(await repo.consumeFill(q)).toBe('ok');
    expect(await repo.consumeFill(q)).toBe('ok');
    expect(await repo.consumeFill(q)).toBe('fill_limit');
    // CVV has its own counter.
    expect(await repo.consumeFill({ ...q, field: 'cvv' })).toBe('ok');
  });

  it('public-field fills are unlimited', async () => {
    const f = fixture();
    await createApproved(f);
    const q = { ...f, siteUrl: 'https://www.aircanada.com', field: null };
    for (let i = 0; i < 5; i++) expect(await repo.consumeFill(q)).toBe('ok');
  });

  it('grant older than 30 minutes is refused', async () => {
    const f = fixture();
    const id = await createApproved(f);
    await pool.query(`UPDATE card_use_requests SET approved_at = now() - interval '31 minutes' WHERE id = $1`, [id]);
    expect(
      await repo.consumeFill({ ...f, siteUrl: 'https://www.aircanada.com', field: 'number' }),
    ).toBe('no_grant');
  });

  it('hasLiveGrant is true inside the window and false once it closes', async () => {
    const f = fixture();
    const q = { ...f, siteUrl: 'https://www.aircanada.com' };
    expect(await repo.hasLiveGrant(q)).toBe(false);
    const id = await createApproved(f);
    expect(await repo.hasLiveGrant(q)).toBe(true);
    await pool.query(`UPDATE card_use_requests SET approved_at = now() - interval '31 minutes' WHERE id = $1`, [id]);
    expect(await repo.hasLiveGrant(q)).toBe(false);
  });

  it('approve after 30 minutes expires the row', async () => {
    const f = fixture();
    const { id } = await repo.create({
      ...f,
      siteUrl: 'https://www.aircanada.com',
      taskId: 't',
      amount: '1',
      purpose: 'p',
      origin: {},
    });
    await pool.query(`UPDATE card_use_requests SET created_at = now() - interval '31 minutes' WHERE id = $1`, [id]);
    expect(await repo.approve(id)).toBe('expired');
    expect((await repo.get(id))?.status).toBe('expired');
  });

  it('second approve is already_resolved', async () => {
    const f = fixture();
    const id = await createApproved(f);
    expect(await repo.approve(id)).toBe('already_resolved');
  });

  it('decide resolves a pending row once', async () => {
    const f = fixture();
    const { id } = await repo.create({
      ...f,
      siteUrl: 'https://www.aircanada.com',
      taskId: 't',
      amount: '1',
      purpose: 'p',
      origin: {},
    });
    expect(await repo.decide(id, 'denied')).toBe(true);
    expect(await repo.decide(id, 'expired')).toBe(false);
    expect(await repo.approve(id)).toBe('already_resolved');
    expect((await repo.get(id))?.status).toBe('denied');
  });

  it('other conversation has no grant', async () => {
    const f = fixture();
    await createApproved(f);
    expect(
      await repo.consumeFill({
        secretName: f.secretName,
        cardId: f.cardId,
        conversationId: `${f.conversationId}-other`,
        siteUrl: 'https://www.aircanada.com',
        field: 'number',
      }),
    ).toBe('no_grant');
  });

  it('a card replaced during the window has no grant, even with the same last four', async () => {
    const f = fixture();
    await createApproved(f);
    const q = { ...f, siteUrl: 'https://www.aircanada.com', field: 'number' as const };
    const replaced = { ...q, cardId: randomUUID() };
    expect(replaced.last4).toBe(f.last4);
    expect(await repo.consumeFill(replaced)).toBe('no_grant');
    expect(await repo.hasLiveGrant(replaced)).toBe(false);
    expect(await repo.consumeFill(q)).toBe('ok');
  });

  describe('findRecentFilledPurchases (#2743)', () => {
    const site = 'https://www.aircanada.com/checkout';
    const lookup = (f: { secretName: string }, siteUrl = site) => repo.findRecentFilledPurchases({ secretName: f.secretName, siteUrl });

    it('finds an approved and filled request from another conversation, on any subdomain', async () => {
      const f = fixture();
      const id = await createApproved(f);
      expect(await repo.consumeFill({ ...f, siteUrl: site, field: 'number' })).toBe('ok');
      const priors = await lookup(f, 'https://pay.aircanada.com/again');
      expect(priors).toHaveLength(1);
      expect(priors[0]).toMatchObject({ id, amount: 'CAD 100.00', purpose: 'flight', conversationId: f.conversationId });
      expect(priors[0]!.approvedAt).toBeInstanceOf(Date);
    });

    it('finds a request whose only fill was the CVV', async () => {
      const f = fixture();
      await createApproved(f);
      expect(await repo.consumeFill({ ...f, siteUrl: site, field: 'cvv' })).toBe('ok');
      expect(await lookup(f)).toHaveLength(1);
    });

    it('ignores an approval with no card fills', async () => {
      const f = fixture();
      await createApproved(f);
      expect(await repo.consumeFill({ ...f, siteUrl: site, field: null })).toBe('ok');
      expect(await lookup(f)).toEqual([]);
    });

    it('ignores expired and denied requests', async () => {
      const f = fixture();
      for (const status of ['expired', 'denied'] as const) {
        const { id } = await repo.create({ ...f, siteUrl: site, taskId: 't', amount: '1', purpose: 'p', origin: {} });
        expect(await repo.decide(id, status)).toBe(true);
        // A fill and approved_at on a request that never became a grant can't happen; set them to prove status alone excludes it.
        await pool.query(`UPDATE card_use_requests SET number_fills = 1, approved_at = now() WHERE id = $1`, [id]);
      }
      expect(await lookup(f)).toEqual([]);
    });

    it('ignores another site and another card', async () => {
      const f = fixture();
      await createApproved(f);
      expect(await repo.consumeFill({ ...f, siteUrl: site, field: 'number' })).toBe('ok');
      expect(await lookup(f, 'https://www.westjet.com/checkout')).toEqual([]);
      expect(await lookup(fixture())).toEqual([]);
    });

    it('returns every filled purchase, newest first', async () => {
      const f = fixture();
      const older = await createApproved(f);
      expect(await repo.consumeFill({ ...f, siteUrl: site, field: 'number' })).toBe('ok');
      await pool.query(`UPDATE card_use_requests SET approved_at = now() - interval '2 hours' WHERE id = $1`, [older]);
      const newer = await createApproved(f);
      expect(await repo.consumeFill({ ...f, siteUrl: site, field: 'number' })).toBe('ok');
      expect((await lookup(f)).map((p) => p.id)).toEqual([newer, older]);
    });

    it('ignores a purchase approved more than 48 hours ago', async () => {
      const f = fixture();
      const id = await createApproved(f);
      expect(await repo.consumeFill({ ...f, siteUrl: site, field: 'number' })).toBe('ok');
      await pool.query(`UPDATE card_use_requests SET approved_at = now() - interval '49 hours' WHERE id = $1`, [id]);
      expect(await lookup(f)).toEqual([]);
    });
  });

  it('concurrent number fills never exceed 2', async () => {
    const f = fixture();
    await createApproved(f);
    const q = { ...f, siteUrl: 'https://www.aircanada.com', field: 'number' as const };
    const results = await Promise.all(Array.from({ length: 5 }, () => repo.consumeFill(q)));
    expect(results.filter((r) => r === 'ok')).toHaveLength(2);
    expect(results.filter((r) => r === 'fill_limit')).toHaveLength(3);
  });
});
