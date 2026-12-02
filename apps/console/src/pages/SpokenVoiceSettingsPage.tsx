// Settings → Behaviour → Spoken voice (#2834): how Curia sounds on calls. Its own page,
// so the principal can try voices without touching Personality's form.
import { SettingsLayout } from './SettingsPage';
import { VoicePicker } from './VoicePicker';

export function SpokenVoicePage() {
  return (
    <SettingsLayout activeSection="spoken-voice">
      <div className="settings-page-header">
        <h2 className="settings-page-title">Spoken voice</h2>
        <p className="settings-page-sub">
          How Curia sounds on phone and Signal calls. A change applies to the next call.
        </p>
      </div>
      <section className="settings-section">
        <div className="settings-section-body">
          <VoicePicker variant="settings" />
        </div>
      </section>
    </SettingsLayout>
  );
}

export default SpokenVoicePage;
