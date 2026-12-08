// A credential or vault field (#2908). A saved value is a finished row — the name, a saved
// mark, and Replace — so the fields that still need a value are the ones with an open input.
// Replace opens the input; Cancel returns to the row and changes nothing. Nothing here saves
// on blur: Setup's surrounding form owns Save and Enter, and a settings row passes onSave so
// its own form does. A secret never renders any part of its value. A non-secret may show
// `preview` (a phone number, a socket path), which the server already decided was safe to send.
import { useEffect, useId, useRef, useState, type FormEvent, type JSX, type ReactNode } from 'react';

const PREVIEW_MAX = 32;
const PREVIEW_TAIL = 8;

/** Short non-secrets in full. Longer ones keep their last few characters; the full value is the tooltip. */
export function savedPreviewText(preview: string): { text: string; title?: string } {
  const trimmed = preview.trim();
  if (trimmed.length <= PREVIEW_MAX) return { text: trimmed };
  return { text: `…${trimmed.slice(-PREVIEW_TAIL)}`, title: trimmed };
}

export interface SavedValueFieldProps {
  label: string;
  /** A value is already stored. */
  saved: boolean;
  /** When true, `preview` is ignored. No part of a secret is rendered. */
  secret: boolean;
  /** Non-secret text the server already returned. Ignored when `secret` is true. */
  preview?: string;
  value: string;
  onChange: (value: string) => void;
  placeholder?: string;
  /** Defaults to password for a secret, otherwise text. */
  type?: 'text' | 'password' | 'email';
  /** Shown beside the label only while the field still has no saved value. */
  hint?: ReactNode;
  /** Quiet extra on the saved row, such as where a channel credential came from. */
  detail?: string;
  className?: string;
  /**
   * Settings saves one field at a time. When set, the open input is its own form, so Save
   * and Enter submit it. Setup leaves this unset: the surrounding form owns Save and Enter.
   */
  onSave?: () => void;
  saving?: boolean;
}

export function SavedValueField(props: SavedValueFieldProps): JSX.Element {
  const {
    label, saved, secret, preview, value, onChange, placeholder, hint, detail, className, onSave, saving,
  } = props;
  const type = props.type ?? (secret ? 'password' : 'text');
  const [replacing, setReplacing] = useState(false);
  const inputRef = useRef<HTMLInputElement>(null);
  const replaceRef = useRef<HTMLButtonElement>(null);
  const editorRef = useRef<HTMLDivElement>(null);
  const returnFocus = useRef(false);
  // Whether focus is inside the editor (the input or its Save/Cancel buttons). A blur with no
  // relatedTarget is also what removal or a disabled Save looks like, so it is not enough:
  // only focus landing on an element outside the editor clears it (the focusin listener below).
  const inputFocused = useRef(false);
  // The last value this field reported. A parent that clears it (the save landed) is not a
  // keystroke, so the row closes. Deleting the text goes through emit, which matches, so the
  // input stays open until Cancel or a save.
  const emitted = useRef(value);
  const inputId = useId();

  useEffect(() => {
    if (value === emitted.current) return;
    emitted.current = value;
    if (value === '') {
      // The save landed and the row closes: keep keyboard focus on the row if it was in the input.
      // The input is already gone by now, so focus is read from the flag its focus/blur handlers keep.
      if (inputFocused.current) returnFocus.current = true;
      setReplacing(false);
    }
  }, [value]);

  useEffect(() => {
    if (replacing) inputRef.current?.focus();
  }, [replacing]);

  // Runs when the row closes by any path: Cancel, or a save that cleared a field that was never
  // in replace mode (a first save), where `replacing` does not change.
  const clearedByParent = saved && value === '' && emitted.current !== '';
  const open = !clearedByParent && (!saved || replacing || value !== '');

  // Focus that lands outside the editor is the user's choice, so no pending restore may undo it.
  // Listening on the document also catches a move that starts from the body (a Save button that
  // was disabled mid-save drops focus there without a blur naming where it went).
  useEffect(() => {
    if (!open) return;
    function onFocusIn(e: FocusEvent): void {
      if (editorRef.current?.contains(e.target as Node)) return;
      inputFocused.current = false;
      returnFocus.current = false;
    }
    document.addEventListener('focusin', onFocusIn);
    return () => document.removeEventListener('focusin', onFocusIn);
  }, [open]);

  useEffect(() => {
    if (open) return;
    inputFocused.current = false;
    if (returnFocus.current) {
      returnFocus.current = false;
      replaceRef.current?.focus();
    }
  }, [open]);

  function emit(next: string): void {
    emitted.current = next;
    onChange(next);
  }

  function cancel(): void {
    returnFocus.current = true;
    setReplacing(false);
    if (value !== '') emit('');
  }

  function submit(e: FormEvent<HTMLFormElement>): void {
    e.preventDefault();
    if (!onSave || saving || value.length === 0) return;
    onSave();
  }

  // secret wins even if a caller passed a preview: the value must not reach the DOM.
  const shown = secret || !preview?.trim() ? undefined : savedPreviewText(preview);
  const rootClass = ['saved-value-field', className].filter(Boolean).join(' ');

  if (!open) {
    return (
      <div className={rootClass}>
        <div className="saved-value-row">
          <span className="saved-value-name">{label}</span>
          <span className="saved-value-mark"><span aria-hidden="true">✓</span><span>Saved</span></span>
          {shown && <span className="saved-value-preview" title={shown.title}>{shown.text}</span>}
          {detail && <span className="saved-value-detail">{detail}</span>}
          <button
            ref={replaceRef}
            type="button"
            className="link-button"
            aria-label={`Replace ${label}`}
            onClick={() => setReplacing(true)}
          >
            Replace
          </button>
        </div>
      </div>
    );
  }

  const editor = (
    <>
      <label htmlFor={inputId} className="setup-field-label">
        {label}
        {!saved && hint ? <> {hint}</> : null}
      </label>
      <div
        ref={editorRef}
        className="saved-value-edit"
        onFocus={() => { inputFocused.current = true; }}
      >
        <input
          ref={inputRef}
          id={inputId}
          type={type}
          autoComplete="off"
          value={value}
          readOnly={saving}
          placeholder={saved ? undefined : placeholder}
          onChange={(e) => emit(e.target.value)}
        />
        {onSave && (
          <button type="submit" className="btn btn-secondary btn-sm" disabled={saving || value.length === 0}>
            {saving ? 'Saving…' : 'Save'}
          </button>
        )}
        {saved && (
          <button
            type="button"
            className="link-button"
            aria-label={`Cancel replacing ${label}`}
            disabled={saving}
            onClick={cancel}
          >
            Cancel
          </button>
        )}
      </div>
    </>
  );

  // Settings: this row is the form, so Enter submits it. Setup: no form here, so Enter
  // reaches the field group's own form and nothing is nested.
  if (onSave) {
    return <form className={rootClass} onSubmit={submit} noValidate>{editor}</form>;
  }
  return <div className={rootClass}>{editor}</div>;
}
