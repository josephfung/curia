import { describe, it, expect, vi } from 'vitest';
import { isDiagnosticsRequester, refuseUnlessDiagnosticsRequester } from '../../../src/diagnostics/requester-guard.js';
import { AuditQueryHandler } from '../../../skills/diagnostics/tools/audit-query/handler.js';
import { AuditTraceHandler } from '../../../skills/diagnostics/tools/audit-trace/handler.js';
import { OpsLookupHandler } from '../../../skills/diagnostics/tools/ops-lookup/handler.js';
import type { ToolContext } from '../../../src/skills/types.js';
import { createSilentLogger } from '../../../src/logger.js';

const principal = { originator: { systemRole: 'principal', authenticated: true } };
const operator = { originator: { systemRole: 'external', operator: true, authenticated: true } };

describe('diagnostics requester guard', () => {
  it('allows the authenticated principal', () => {
    expect(isDiagnosticsRequester(principal)).toBe(true);
    expect(refuseUnlessDiagnosticsRequester(principal)).toBeUndefined();
  });

  it('allows the authenticated operator', () => {
    expect(isDiagnosticsRequester(operator)).toBe(true);
    expect(refuseUnlessDiagnosticsRequester(operator)).toBeUndefined();
  });

  it.each([
    ['no metadata', undefined],
    ['no originator', {}],
    ['an outsider', { originator: { systemRole: 'external', authenticated: true } }],
    ['an unauthenticated principal', { originator: { systemRole: 'principal', authenticated: false } }],
    ['an unauthenticated operator', { originator: { systemRole: 'external', operator: true, authenticated: false } }],
    ['a system originator', { originator: { systemRole: 'system', authenticated: true } }],
    ['a truthy but non-true operator flag', { originator: { operator: 'true', authenticated: true } }],
  ])('refuses %s', (_name, metadata) => {
    expect(isDiagnosticsRequester(metadata)).toBe(false);
    const result = refuseUnlessDiagnosticsRequester(metadata);
    expect(result?.success).toBe(false);
  });

  it.each([
    ['audit-query', new AuditQueryHandler(), { event_id: 'e1' }],
    ['audit-trace', new AuditTraceHandler(), { event_id: 'e1' }],
    ['ops-lookup', new OpsLookupHandler(), { source: 'scheduled_jobs' }],
  ])('%s refuses an outsider before touching any repo', async (_name, handler, input) => {
    const touched = vi.fn();
    const repo = new Proxy({}, { get: () => touched });
    const ctx = {
      input,
      log: createSilentLogger(),
      auditLogRepo: repo,
      diagnosticsRepo: repo,
      taskMetadata: { originator: { systemRole: 'external', authenticated: true } },
    } as unknown as ToolContext;
    const result = await handler.execute(ctx);
    expect(result.success).toBe(false);
    expect(touched).not.toHaveBeenCalled();
  });
});
