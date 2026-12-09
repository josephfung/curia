// skills/config-store/handler.ts
//
// Generic key-value configuration store backed by the knowledge graph.
// Value get/set/list delegate to ConfigStore so exact-key semantics live in one
// place (#2252). This handler owns input validation, the meta-index, and the
// skill-facing ToolResult shape.
//
// KG storage model:
//   Namespace anchor: type=concept, label="config:{namespace}"
//     properties: { category: 'config', namespace }
//   Per-key facts on the anchor (via ConfigStore):
//     label=key, properties: { key, value, namespace, exact_key: true }, decayClass=permanent
//   Meta-index anchor: type=concept, label="config-store-index"
//     Per-namespace facts: label=namespace, properties: { key, namespace }, exactKey

import type { ToolHandler, ToolContext, ToolResult } from '../../src/skills/types.js';
import { ConfigStore } from '../../src/memory/config-store.js';
import {
  SEND_SETTING_KEY,
  SEND_SETTING_NAMESPACE,
  checkSendLevelWrite,
} from '../../src/skills/principal-send/send-level.js';
import { checkTriageCadenceWrite, TRIAGE_CADENCE_KEY } from '../../src/principal-mailboxes/triage-cadence.js';
import { TRIAGE_NAMESPACE } from '../../src/principal-mailboxes/triage-state.js';
import { checkFilingWrite, FILING_KEY } from '../../src/principal-mailboxes/filing-mode.js';

const INDEX_LABEL = 'config-store-index';

export class ConfigStoreHandler implements ToolHandler {
  async execute(ctx: ToolContext): Promise<ToolResult> {
    const { action } = ctx.input as { action?: string };

    if (!action || !['store', 'retrieve', 'list_namespaces'].includes(action)) {
      return {
        success: false,
        error: "Missing or invalid 'action' — must be 'store', 'retrieve', or 'list_namespaces'",
      };
    }

    if (!ctx.entityMemory) {
      ctx.log.error('config-store: entity memory not available — KG may be misconfigured');
      return { success: false, error: 'Knowledge graph not available — cannot access config store' };
    }

    if (action === 'store') return this.store(ctx);
    if (action === 'retrieve') return this.retrieve(ctx);
    return this.listNamespaces(ctx);
  }

  private async store(ctx: ToolContext): Promise<ToolResult> {
    const raw = ctx.input as {
      namespace?: string;
      key?: string;
      value?: string;
    };
    // Normalised once, before any check (#2475): the anchor lookup is case-insensitive
    // (findNodesByLabel compares lower(label)), so `CEO_INBOX` reaches the real ceo_inbox anchor
    // and must meet the same checks. The normalised form is what is stored.
    const namespace = normalizeNamespace(raw.namespace);
    // A case variant of the send-level key is that key: checked, and stored under its real name.
    const key = canonicalKey(namespace, normalizeKey(raw.key));
    const value = raw.value;

    if (!namespace || typeof namespace !== 'string') {
      return { success: false, error: missingStoreField('namespace', namespace, key) };
    }
    if (!key || typeof key !== 'string') {
      return { success: false, error: missingStoreField('key', namespace, key) };
    }
    if (typeof value !== 'string' || value.length === 0) {
      return { success: false, error: missingStoreField('value', namespace, key) };
    }
    if (namespace.length > 100) {
      return { success: false, error: 'namespace must be 100 characters or fewer' };
    }
    if (key.length > 200) {
      return { success: false, error: 'key must be 200 characters or fewer' };
    }
    if (value.length > 2000) {
      return { success: false, error: 'value must be 2000 characters or fewer' };
    }

    // Code-owned state (#2475, R65): triage counters and drain state, sent-observe watermarks and
    // the learning queues are written only by code through ConfigStore. A turn reading untrusted
    // mail could otherwise reset the daily ceiling or corrupt drain and learning state.
    if (isCodeOwnedStateKey(namespace, key)) {
      ctx.log.info({ namespace, key }, 'config-store: write to a code-owned state key refused');
      return { success: false, error: `${namespace}/${key} is state Curia keeps itself; it cannot be stored here.` };
    }

    // The mailbox-keyed settings are checked against the live mailboxes; without the directory
    // nothing can be checked, so nothing is stored (a reader would ignore a bad value while the
    // agent reported it set).
    const mailboxKeyed = (namespace === TRIAGE_NAMESPACE && key === TRIAGE_CADENCE_KEY) || isSendLevelKey(namespace, key)
      || isFilingKey(namespace, key);
    if (mailboxKeyed && !ctx.mailboxDirectory) {
      ctx.log.warn({ namespace, key }, 'config-store: mailbox directory unavailable — mailbox-keyed setting not stored');
      return { success: false, error: `The principal mailboxes are not available, so ${namespace}/${key} cannot be checked. Nothing was stored.` };
    }

    // ceo_inbox/triage holds per-mailbox cadences (R65): validated like the send level.
    if (namespace === TRIAGE_NAMESPACE && key === TRIAGE_CADENCE_KEY && ctx.mailboxDirectory) {
      const live = await liveMailboxes(ctx);
      if (!live.ok) return { success: false, error: live.error };
      const check = checkTriageCadenceWrite(value, live.mailboxes);
      if (!check.ok) {
        ctx.log.info({ namespace, key }, 'config-store: ceo_inbox/triage write refused — not live mailbox ids with valid cadences');
        return { success: false, error: check.error };
      }
    }

    // ceo_inbox/sending is keyed by mailbox id (#2475 SF5, B1): a key naming no live mailbox would
    // be ignored by the reader, so the agent would confirm a level with no effect. Refused here,
    // with the live ids and labels, which the success result carries too.
    let mailboxes: Array<{ id: string; label: string }> | undefined;
    if (isSendLevelKey(namespace, key) && ctx.mailboxDirectory) {
      const live = await liveMailboxes(ctx);
      if (!live.ok) return { success: false, error: live.error };
      const check = checkSendLevelWrite(value, live.mailboxes);
      if (!check.ok) {
        ctx.log.info({ namespace, key }, 'config-store: ceo_inbox/sending write refused — not keyed by live mailbox ids with valid levels');
        return { success: false, error: check.error };
      }
      mailboxes = live.mailboxes.map(({ id, label }) => ({ id, label }));
    }

    // ceo_inbox/filing (#2699) is keyed by mailbox id too: a key naming no live mailbox, or a mode
    // other than archive | leave_in_inbox, would be ignored by the reader while the agent said it was set.
    if (isFilingKey(namespace, key) && ctx.mailboxDirectory) {
      const live = await liveMailboxes(ctx);
      if (!live.ok) return { success: false, error: live.error };
      const check = checkFilingWrite(value, live.mailboxes);
      if (!check.ok) {
        ctx.log.info({ namespace, key }, 'config-store: ceo_inbox/filing write refused — not live mailbox ids with valid modes');
        return { success: false, error: check.error };
      }
      mailboxes = live.mailboxes.map(({ id, label }) => ({ id, label }));
    }

    // Use the context-aware source key so the rate limit counter matches what
    // AgentRuntime.resetRateLimit() clears. Without this, the counter accumulates
    // globally under 'skill:config-store' and is never reset.
    const writeSource = ctx.memoryWriteSource ?? 'skill:config-store';
    if (!ctx.memoryWriteSource) {
      ctx.log.debug({ namespace, key }, 'config-store: memoryWriteSource not set — using skill:config-store fallback');
    }

    let storeResult: { stored: boolean; action: string };

    try {
      // quiet: ConfigStore would otherwise duplicate the warn/error lines below.
      const configStore = new ConfigStore(ctx.entityMemory!, ctx.log);
      storeResult = await configStore.set(namespace, key, value, {
        confidence: 1.0,
        source: writeSource,
        anchorSource: 'skill:config-store',
        quiet: true,
      });

      if (!storeResult.stored) {
        ctx.log.warn(
          { namespace, key, action: storeResult.action },
          'Config value not written — storeFact rejected the write',
        );
      } else {
        ctx.log.info({ namespace, key, action: storeResult.action }, 'Stored config value');
      }
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      ctx.log.error({ err, namespace, key }, 'Failed to store config value');
      return { success: false, error: `Failed to store: ${message}` };
    }

    // Phase 2: register the namespace in the meta-index (best-effort), but only
    // when the value write was actually accepted.
    if (storeResult.stored) {
      try {
        await this.registerNamespace(ctx, namespace, writeSource);
      } catch (err) {
        ctx.log.error(
          { err, namespace, key },
          'Config value stored but meta-index registration failed — list_namespaces may not include this namespace',
        );
      }
    } else {
      ctx.log.debug(
        { namespace, key, action: storeResult.action },
        'Skipping namespace registration — value write was not accepted',
      );
    }

    return { success: true, data: { stored: storeResult.stored, action: storeResult.action, namespace, key, ...(mailboxes ? { mailboxes } : {}) } };
  }

  private async retrieve(ctx: ToolContext): Promise<ToolResult> {
    const raw = ctx.input as { namespace?: string; key?: string };
    // Same normalisation as store, so a read names the same entry a write did.
    const namespace = normalizeNamespace(raw.namespace);
    const key = canonicalKey(namespace, normalizeKey(raw.key));

    if (!namespace || typeof namespace !== 'string') {
      return { success: false, error: 'Missing required input: namespace' };
    }

    try {
      const configStore = new ConfigStore(ctx.entityMemory!, ctx.log);

      if (key) {
        const value = await configStore.get(namespace, key);
        // The send level is keyed by mailbox id: the read names the live ones (#2475 B1).
        let mailboxes: Array<{ id: string; label: string }> | undefined;
        if (isSendLevelKey(namespace, key) && ctx.mailboxDirectory) {
          const live = await liveMailboxes(ctx);
          if (live.ok) mailboxes = live.mailboxes.map(({ id, label }) => ({ id, label }));
        }
        const extra = mailboxes ? { mailboxes } : {};
        if (value === null) {
          return { success: true, data: { found: false, key, ...extra } };
        }
        ctx.log.info({ namespace, key }, 'Retrieved config value');
        return { success: true, data: { found: true, key, value, ...extra } };
      }

      const entries = await configStore.list(namespace);
      if (entries.length === 0) {
        // Distinguish empty namespace from never-written: list returns [] for both.
        // Preserve the prior "not stored yet" message when the anchor is absent.
        const anchors = await ctx.entityMemory!.findEntities(`config:${namespace}`);
        if (anchors.length === 0) {
          ctx.log.debug({ namespace }, 'Namespace anchor not found — no config stored yet');
          return {
            success: true,
            data: {
              entries: [],
              message: `No config stored in namespace '${namespace}' yet.`,
            },
          };
        }
      }

      ctx.log.info({ namespace, entryCount: entries.length }, 'Retrieved config entries');
      return { success: true, data: { entries } };
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      ctx.log.error({ err, namespace }, 'Failed to retrieve config');
      return { success: false, error: `Failed to retrieve: ${message}` };
    }
  }

  private async listNamespaces(ctx: ToolContext): Promise<ToolResult> {
    let indexNodeIds: string[] | undefined;
    try {
      const indexNodes = await ctx.entityMemory!.findEntities(INDEX_LABEL);

      if (indexNodes.length === 0) {
        return { success: true, data: { namespaces: [] } };
      }

      indexNodeIds = indexNodes.map((n) => n.id);
      const allFacts = await Promise.all(indexNodes.map((n) => ctx.entityMemory!.getFacts(n.id)));
      const namespaces = [
        ...new Set(
          allFacts.flat().map((f) =>
            (f.properties.key as string | undefined)
            ?? (f.properties.namespace as string | undefined)
            ?? f.label
          ),
        ),
      ];

      ctx.log.info({ namespaceCount: namespaces.length }, 'Listed config namespaces');
      return { success: true, data: { namespaces } };
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      ctx.log.error({ err, indexNodeIds }, 'Failed to list namespaces');
      return { success: false, error: `Failed to list namespaces: ${message}` };
    }
  }

  private async registerNamespace(ctx: ToolContext, namespace: string, writeSource: string): Promise<void> {
    const indexNodes = await ctx.entityMemory!.findEntities(INDEX_LABEL);

    let indexNodeId: string;
    if (indexNodes.length === 0) {
      const { entity } = await ctx.entityMemory!.createEntity({
        type: 'concept',
        label: INDEX_LABEL,
        properties: { category: 'config-meta' },
        source: 'skill:config-store',
      });
      indexNodeId = entity.id;
    } else {
      indexNodeId = indexNodes[0]!.id;
    }

    // Same rule as matchConfigFact: prefer properties.key / properties.namespace.
    // Do NOT match on label alone — a fact corrupted by the old semantic merge
    // can have label='travel_detection' with properties.namespace='travel_detection_v2',
    // and a label-only guard would permanently block re-registering travel_detection.
    const existingFacts = await ctx.entityMemory!.getFacts(indexNodeId);
    const alreadyRegistered = existingFacts.some((f) => {
      const propKey = f.properties.key as string | undefined;
      if (typeof propKey === 'string') return propKey === namespace;
      const propNs = f.properties.namespace as string | undefined;
      if (typeof propNs === 'string') return propNs === namespace;
      // True legacy: neither key nor namespace property — label is the only signal.
      return f.properties.key === undefined
        && f.properties.namespace === undefined
        && f.label === namespace;
    });
    if (alreadyRegistered) {
      ctx.log.debug({ namespace }, 'Namespace already in meta-index — skipping duplicate registration');
      return;
    }

    await ctx.entityMemory!.storeFact({
      entityNodeId: indexNodeId,
      label: namespace,
      // key mirrors namespace so exactKey can upsert; namespace kept for older readers.
      properties: { key: namespace, namespace, exact_key: true },
      confidence: 1.0,
      decayClass: 'permanent',
      source: writeSource,
      exactKey: true,
    });
  }
}

/** Keys in ceo_inbox that only code writes: triage, sent-observe and voice-learning state (R65). */
const CODE_OWNED_STATE_KEY = /^(triage|sent_observe|voice_learn)\./;

/** The onboarding program (#2360) keeps its state and triage hold here: every key is code-owned. */
const ONBOARDING_NAMESPACE = 'onboarding';

function isCodeOwnedStateKey(namespace: string, key: string): boolean {
  if (namespace === ONBOARDING_NAMESPACE) return true;
  return namespace === TRIAGE_NAMESPACE && CODE_OWNED_STATE_KEY.test(key);
}

/** Trimmed and lowercased: namespaces are matched case-insensitively by the anchor lookup. */
/**
 * A keyless store used to retry the same call (#2833). Name the missing field, say what
 * it is for, and give an example that uses the namespace the call already sent.
 */
function missingStoreField(
  field: 'namespace' | 'key' | 'value',
  namespace: string | undefined,
  key: string | undefined,
): string {
  const ns = namespace && namespace.length > 0 ? namespace : 'debrief';
  const keyName = key && key.length > 0 ? key : 'seen:<id>';
  if (field === 'namespace') {
    return `store needs namespace: the group to save this value under (e.g. namespace='${ns}', key='${keyName}')`;
  }
  if (field === 'key') {
    return `store needs key: the name to save this value under (e.g. key='seen:<id>' in namespace '${ns}')`;
  }
  return `store needs value: the text to save under this key (e.g. value='1' for key='${keyName}' in namespace '${ns}')`;
}

function normalizeNamespace(raw: unknown): string | undefined {
  return typeof raw === 'string' ? raw.trim().toLowerCase() : undefined;
}

/** Trimmed only: keys are matched exactly (matchConfigFact). */
function normalizeKey(raw: unknown): string | undefined {
  return typeof raw === 'string' ? raw.trim() : undefined;
}

/** The send-level key under its real name when `key` is a case variant of it; else unchanged. */
function canonicalKey(namespace: string | undefined, key: string | undefined): string | undefined {
  return namespace === SEND_SETTING_NAMESPACE && key?.toLowerCase() === SEND_SETTING_KEY ? SEND_SETTING_KEY : key;
}

/** The send-level entry (namespace and key arrive normalised). */
function isSendLevelKey(namespace: string, key: string | undefined): boolean {
  return namespace === SEND_SETTING_NAMESPACE && key === SEND_SETTING_KEY;
}

/** The per-mailbox filing-mode entry (namespace and key arrive normalised). */
function isFilingKey(namespace: string, key: string | undefined): boolean {
  return namespace === TRIAGE_NAMESPACE && key === FILING_KEY;
}

/** The principal's live mailboxes for the send-level key. A failed list is logged and reported. */
async function liveMailboxes(ctx: ToolContext): Promise<
  | { ok: true; mailboxes: Array<{ id: string; label: string; triageStartAt: Date | null }> }
  | { ok: false; error: string }
> {
  try {
    const list = await ctx.mailboxDirectory!.list();
    return { ok: true, mailboxes: list.map((m) => ({ id: m.id, label: m.label, triageStartAt: m.triageStartAt })) };
  } catch (err) {
    ctx.log.error({ errName: err instanceof Error ? err.name : typeof err }, 'config-store: could not list the principal mailboxes for a per-mailbox ceo_inbox key');
    return { ok: false, error: "Couldn't read the principal's connected mailboxes just now, so nothing was stored. Try again shortly." };
  }
}
