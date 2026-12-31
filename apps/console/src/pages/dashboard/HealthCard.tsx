// HealthCard — traffic-light system health from GET /api/health.
//
// A 503 "down" body is rendered as a red status, NOT an error state (that
// branch lives in fetchHealth). Per-check pills reuse the existing .status-pill
// classes; nested mcp.* checks are flattened into their own pills.

import { Link } from '@tanstack/react-router';
import {
  fetchSetupGaps,
  flattenHealthChecks,
  formatMemory,
  healthCheckPillClass,
  healthStatusMeta,
  formatUptime,
} from './dashboard-utils.js';
import { useAsyncData, TONE_COLOR } from './useAsyncData.js';
import { useHealthPoll, HEALTH_TIMEOUT_MS } from './useHealthPoll.js';

export function HealthCard() {
  const { data, error, unresponsive, retry } = useHealthPoll();
  // Setup is its own request: a registry failure must not hide the health lights.
  const setup = useAsyncData(fetchSetupGaps);

  return (
    <article className="dash-card">
      <div className="dash-card-head">
        <span className="dash-card-title">System health</span>
      </div>

      {!data && !error && !unresponsive && <div className="dash-card-quiet">Checking…</div>}

      {unresponsive && (
        <div className="dash-health-status">
          <span className="dash-dot dash-dot-lg" style={{ background: TONE_COLOR.danger }} />
          <div className="dash-health-status-text">
            <span className="dash-health-label">Backend unresponsive</span>
            <span className="dash-health-meta">no reply in {HEALTH_TIMEOUT_MS / 1000} s · still checking</span>
          </div>
        </div>
      )}

      {error && (
        <div className="dash-alert danger">
          <div className="dash-alert-title">Health check unavailable</div>
          <div className="dash-alert-body">{error}</div>
          <button type="button" className="btn btn-secondary btn-sm" onClick={retry}>Retry</button>
        </div>
      )}

      {data && (() => {
        const meta = healthStatusMeta(data.status);
        const pills = flattenHealthChecks(data.checks);
        const httpCode = data.status === 'down' ? 'HTTP 503' : 'HTTP 200';
        return (
          <>
            <div className="dash-health-status">
              <span className="dash-dot dash-dot-lg" style={{ background: TONE_COLOR[meta.tone] }} />
              <div className="dash-health-status-text">
                <span className="dash-health-label">{meta.label}</span>
                <span className="dash-health-meta">uptime {formatUptime(data.uptime_s)} · {httpCode}</span>
                {data.resources && (
                  <span className="dash-health-meta">memory {formatMemory(data.resources.memory)}</span>
                )}
              </div>
            </div>
            <div className="dash-pills">
              {pills.map(p => (
                <span key={p.name} className={`status-pill ${healthCheckPillClass(p.result)}`}>{p.name}</span>
              ))}
            </div>
          </>
        );
      })()}

      {setup.error && (
        <div className="dash-card-quiet">
          Setup status unavailable.{' '}
          <button type="button" className="dash-text-btn" onClick={setup.retry}>Retry</button>
        </div>
      )}
      {setup.data && setup.data.length > 0 && (
        <Link to="/channels" className="dash-setup-line">
          Setup · {setup.data.map((gap) => gap.title).join(' · ')}
        </Link>
      )}
    </article>
  );
}
