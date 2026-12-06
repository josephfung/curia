// agent-registry.ts — tracks all running agents in the system.
//
// The registry is populated at startup when agent YAML configs are loaded.
// It provides lookup by name (for the delegate skill to verify targets),
// listing (for the Coordinator to know which specialists are available),
// and a summary method (the specialist roster in the Coordinator's system
// prompt and in ${available_specialists}).

export interface AgentRegistryEntry {
  name: string;
  role: string;
  description: string;
  /** Agent YAML `delegate_when`: the agent's roster line. Absent → `description`. */
  delegateWhen?: string;
  /** Agent YAML `limits` (#2496): appended to the roster line as "Cannot: …". */
  limits?: readonly string[];
  /**
   * Agent YAML `display_name` (#1860). Delegation-failure replies reject a
   * draft that uses it rather than showing it (#1975).
   * Absent when the file does not set one — callers derive a label from `name`.
   */
  displayName?: string;
  /** Expected wall-clock duration for delegate calls targeting this agent, in seconds.
   *  When set, the runtime injects timeout_ms into delegate calls, overriding anything the
   *  model emitted (#1797). Used only when the scheduler supplied no expectedDurationSeconds.
   *  See issue #387. */
  expectedDurationSeconds?: number;
  /** The `/shared/` documents this agent declares in `pinned_context` (#2338). doc-write
   *  lets an agent write a `/shared/` path only when it is listed here. */
  pinnedDocPaths?: readonly string[];
}

export class AgentRegistry {
  private agents = new Map<string, AgentRegistryEntry>();
  /** Agents installed on disk that this process did not load (#2885). */
  private notRunning = new Set<string>();

  register(name: string, info: Omit<AgentRegistryEntry, 'name'>): void {
    if (this.agents.has(name)) {
      throw new Error(`Agent '${name}' is already registered`);
    }
    this.agents.set(name, { name, ...info });
  }

  /**
   * Record the agents whose files are installed but that this process did not load: turned off
   * in the registry, or turned on since boot. delegate names them as switched off instead of
   * "not found", so the caller can tell the principal the real reason (#2885).
   */
  markNotRunning(names: Iterable<string>): void {
    for (const name of names) this.notRunning.add(name);
  }

  /** True for an installed agent this process is not running. A running agent never is. */
  isNotRunning(name: string): boolean {
    return !this.agents.has(name) && this.notRunning.has(name);
  }

  get(name: string): AgentRegistryEntry | undefined {
    return this.agents.get(name);
  }

  has(name: string): boolean {
    return this.agents.has(name);
  }

  list(): AgentRegistryEntry[] {
    return Array.from(this.agents.values());
  }

  listSpecialists(): AgentRegistryEntry[] {
    return this.list().filter(a => a.role !== 'coordinator');
  }

  /**
   * The roster: one line per specialist saying when to delegate to it. Agents without a
   * `delegate_when` (curia-deploy's custom agents, for now) show their description.
   * Whitespace runs collapse to one space, so a YAML literal block (`|`) keeps its whole
   * value on the agent's `- @name:` line instead of spilling onto unlabelled lines. An
   * agent's `limits` follow on the same line (#2496).
   */
  specialistSummary(): string {
    const specialists = this.listSpecialists();
    if (specialists.length === 0) {
      return 'No specialist agents are currently available.';
    }
    return specialists
      .map(s => `- @${s.name}: ${oneLine(s.delegateWhen ?? s.description)}${limitsSuffix(s.limits)}`)
      .join('\n');
  }

  /**
   * Specialists that will inherit `delegate.defaultTimeoutMs` (#1857).
   * The coordinator is not a delegate target, so it is excluded. Names are
   * sorted so the startup warning is stable across process starts.
   */
  specialistsWithoutDurationHint(): string[] {
    return this.listSpecialists()
      .filter((agent) => !isUsableDurationHint(agent.expectedDurationSeconds))
      .map((agent) => agent.name)
      .sort((a, b) => a.localeCompare(b));
  }
}

function oneLine(text: string): string {
  return text.replace(/\s+/g, ' ').trim();
}

/** " Cannot: a; b." for an agent with limits, '' otherwise. */
function limitsSuffix(limits: readonly string[] | undefined): string {
  if (!limits || limits.length === 0) return '';
  return ` Cannot: ${limits.map((l) => oneLine(l).replace(/[.;]+$/, '')).join('; ')}.`;
}

function isUsableDurationHint(value: number | undefined): boolean {
  return typeof value === 'number' && Number.isFinite(value) && value > 0;
}

/** Startup warning text. Names are in the message so a text log line is enough. */
export function missingDurationHintWarning(names: readonly string[]): string {
  return `Specialists with no expected_duration_seconds inherit delegate.defaultTimeoutMs: ${names.join(', ')}`;
}
