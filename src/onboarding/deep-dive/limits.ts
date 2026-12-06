// limits.ts — deep-dive defaults (#2362). Constants, not config: the existing onboarding
// pattern (see ../constants.ts).

/** How far back the history scan reaches. */
export const WINDOW_DAYS = 90;
/** Pause between Nylas pages (doubles after a 429). */
export const PAGE_DELAY_MS = 1000;
/** Cap on messages read; hitting it ends the scan as truncated. */
export const MAX_MESSAGES = 15000;
/** Cap on Nylas requests; hitting it ends the scan as truncated. */
export const MAX_REQUESTS = 1500;
/** Days of calendar read per listing window. */
export const CALENDAR_WINDOW_DAYS = 7;
/** Sent messages sampled for the writing-voice document. */
export const VOICE_SAMPLE_SIZE = 60;
/**
 * Unix seconds of 2022-11-30T00:00:00Z, the morning ChatGPT was released. Sent mail
 * strictly before this is the voice sample's source (#2799). Mail from that second on
 * is not.
 */
export const VOICE_PRE_AI_CUTOFF = Math.trunc(Date.UTC(2022, 10, 30) / 1000);
/** A correspondent needs this many messages in total, at least one each way, to count as two-way. */
export const TWO_WAY_MIN_MESSAGES = 3;
/** Most contacts backfilled from the scan. */
export const BACKFILL_CAP = 150;
/** A scanning/drafting run whose updatedAt is older than this is considered stalled and resumed. */
export const STALL_MINUTES = 30;
/** How often a running scan touches updatedAt, well inside STALL_MINUTES. */
export const HEARTBEAT_MINUTES = 5;
/** Output token cap for each drafting call. */
export const DRAFT_MAX_TOKENS = 16000;

// Writing-voice calibration with shadow replies (#2802). Every bound below caps paid calls or
// Nylas requests: one run makes at most CALIBRATION_MAX_ROUNDS × (learn drafts + 1 edits call +
// held-back drafts + held-back judgements), plus the round-1 baseline drafts.
/** Replied-to emails the calibration samples. */
export const CALIBRATION_SAMPLE_SIZE = 50;
/** Of the sample, how many are held back to score each round; they never feed the edits. */
export const CALIBRATION_HOLDOUT_SIZE = 15;
/** The smallest learning set worth a run: fewer replies than holdout + this skips calibration. */
export const CALIBRATION_MIN_LEARN = 15;
/** Most refinement rounds; the loop stops earlier when a round does not win. */
export const CALIBRATION_MAX_ROUNDS = 3;
/**
 * Fewer substantive and "other" replies than this in the pool skips calibration (#2887): a guide
 * learned from "Thanks!" and "Tuesday at 2 works" teaches little, and the run costs most of the
 * deep dive's time and spend.
 */
export const CALIBRATION_MIN_SUBSTANTIVE = 15;
/** Most acknowledgement, and most scheduling, replies in the sample (#2887). */
export const CALIBRATION_SHORT_TYPE_CAP = 5;
/**
 * A round is kept only when the candidate wins at least this many more held-back judgements than it
 * loses (#2887). 9–6 of 15 is within noise (one-sided p ≈ 0.30): with no ties, 10–5 is the first
 * split that clears it.
 */
export const CALIBRATION_KEEP_MARGIN = 4;
/** Most Sent-folder messages listed (all mailboxes) while looking for replies. */
export const CALIBRATION_MAX_LISTED = 3000;
/** Most Nylas requests one calibration makes: listings, thread lookups and body fetches. */
export const CALIBRATION_MAX_REQUESTS = 400;
/** Wall-clock budget for the whole mail read: the real bound, since the request cap counts a retried call once. */
export const CALIBRATION_READ_BUDGET_MS = 10 * 60_000;
/**
 * Longest guide calibration will produce. The Review now imports the voice with doc-write into the
 * writing style document, so this is not an import limit; calibration-loop.ts caps candidates with it.
 */
export const CALIBRATION_MAX_GUIDE_CHARS = 8000;
/** Reply candidates whose threads and bodies are read; the sample is picked from them by reply type. */
export const CALIBRATION_POOL_SIZE = 80;
/** With no sent mail before the cutoff, how many days from the oldest voice-sample message are listed. */
export const CALIBRATION_FALLBACK_SPAN_DAYS = 365;
/**
 * Output token cap for a shadow reply (standard tier, as triage drafts). Room for a thinking
 * model's reasoning too: a standard model that reasons past a small cap returns no text (#2224).
 */
export const CALIBRATION_DRAFT_MAX_TOKENS = 8000;
/** Output token cap for the edits call and for each judgement (powerful tier). */
export const CALIBRATION_REVIEW_MAX_TOKENS = 8000;
/** Failed model calls (errors, empty or unreadable replies) a run tolerates before it stops. */
export const CALIBRATION_MAX_FAILED_CALLS = 10;
/** Side-by-side examples shown in the draft's tested section. */
export const CALIBRATION_EXAMPLES = 3;
