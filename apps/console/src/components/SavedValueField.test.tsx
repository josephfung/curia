// @vitest-environment happy-dom
// The saved-row field (#2908). The state matrix lives here once. Setup and Settings each
// get a single wiring case, not another copy of Replace, Cancel, and blur.
import { useState } from 'react';
import { describe, it, expect, afterEach, vi } from 'vitest';
import { act, type ReactNode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { SavedValueField, savedPreviewText } from './SavedValueField.js';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let root: Root | null = null;
let host: HTMLDivElement | null = null;

async function render(node: ReactNode): Promise<void> {
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
  await act(async () => { root!.render(node); });
}

function field(label: string): HTMLElement {
  return [...document.querySelectorAll<HTMLElement>('.saved-value-field')].find((el) =>
    (el.textContent ?? '').trim().startsWith(label))!;
}

function type(label: string, value: string): void {
  const input = field(label).querySelector('input')!;
  act(() => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, value);
    input.dispatchEvent(new Event('input', { bubbles: true }));
  });
}

afterEach(() => {
  act(() => root?.unmount());
  host?.remove();
  root = null;
  host = null;
});

describe('savedPreviewText', () => {
  it('keeps a short value and shortens a long one to its last few characters', () => {
    expect(savedPreviewText('+14165550100')).toEqual({ text: '+14165550100' });
    const path = '/var/run/signal-cli/very/long/socket-path.sock';
    const shown = savedPreviewText(path);
    expect(shown.text).toBe(`…${path.slice(-8)}`);
    expect(shown.title).toBe(path);
    expect(shown.text).not.toContain('/var/run');
  });
});

describe('SavedValueField', () => {
  it('shows a saved secret as a row, a non-secret with its value, and an empty field as an input', async () => {
    await render(
      <>
        <SavedValueField label="API key" saved secret preview="KEY_LEAK" value="" onChange={() => {}} />
        <SavedValueField label="Number" saved secret={false} preview="+14165550100" value="" onChange={() => {}} />
        <SavedValueField label="Socket path" saved={false} secret={false} value="" onChange={() => {}} placeholder="Enter Socket path" />
      </>,
    );
    expect(field('API key').querySelector('input')).toBeNull();
    expect(field('API key').textContent).toContain('Replace');
    expect(document.body.textContent).not.toContain('KEY_LEAK');
    expect(field('Number').textContent).toContain('+14165550100');
    expect(field('Number').querySelector('input')).toBeNull();
    expect(field('Socket path').querySelector('input')).not.toBeNull();
    expect(field('Socket path').textContent).not.toContain('Replace');
  });

  it('Replace opens the input, and Cancel or blur sends nothing', async () => {
    const onSave = vi.fn();
    function Harness(): ReactNode {
      const [value, setValue] = useState('');
      return <SavedValueField label="API key" saved secret value={value} onChange={setValue} onSave={onSave} />;
    }
    await render(<Harness />);
    act(() => { field('API key').querySelector('button')!.click(); });
    const input = field('API key').querySelector('input')!;
    expect(input.value).toBe('');
    type('API key', 'KEY_2');
    await act(async () => { input.focus(); input.blur(); });
    expect(onSave).not.toHaveBeenCalled();
    act(() => {
      [...field('API key').querySelectorAll('button')].find((b) => b.textContent === 'Cancel')!.click();
    });
    expect(onSave).not.toHaveBeenCalled();
    expect(field('API key').querySelector('input')).toBeNull();
    expect(document.body.textContent).not.toContain('KEY_2');
  });

  it('Cancel is disabled while a save is in flight, so a submitted draft cannot be discarded', async () => {
    function Harness({ saving }: { saving: boolean }): ReactNode {
      const [value, setValue] = useState('');
      return <SavedValueField label="API key" saved secret value={value} onChange={setValue} saving={saving} />;
    }
    await render(<Harness saving />);
    act(() => { field('API key').querySelector('button')!.click(); });
    const cancel = [...field('API key').querySelectorAll('button')].find((b) => b.textContent === 'Cancel')!;
    expect(cancel.disabled).toBe(true);
    // The input stops taking edits too, so a correction typed after Enter is not silently dropped.
    expect(field('API key').querySelector('input')!.readOnly).toBe(true);
  });

  it('Enter saves, and clearing the value returns the saved row', async () => {
    const onSave = vi.fn();
    function Harness(): ReactNode {
      const [value, setValue] = useState('');
      return (
        <SavedValueField
          label="API key"
          saved
          secret
          value={value}
          onChange={setValue}
          onSave={() => { onSave(value); setValue(''); }}
        />
      );
    }
    await render(<Harness />);
    act(() => { field('API key').querySelector('button')!.click(); });
    type('API key', 'KEY_2');
    // The open settings row is itself the form, so Enter submits that element.
    await act(async () => { (field('API key') as HTMLFormElement).requestSubmit(); });
    expect(onSave).toHaveBeenCalledWith('KEY_2');
    expect(field('API key').querySelector('input')).toBeNull();
    expect(field('API key').textContent).toContain('Saved');
    expect(document.activeElement).toBe(field('API key').querySelector('button'));
  });

  it('first save of an empty field moves focus to Replace', async () => {
    function Harness(): ReactNode {
      const [value, setValue] = useState('');
      const [saved, setSaved] = useState(false);
      return (
        <SavedValueField
          label="API key"
          saved={saved}
          secret
          value={value}
          onChange={setValue}
          onSave={() => { setSaved(true); setValue(''); }}
        />
      );
    }
    await render(<Harness />);
    type('API key', 'KEY_1');
    act(() => { field('API key').querySelector('input')!.focus(); });
    await act(async () => { (field('API key') as HTMLFormElement).requestSubmit(); });
    expect(field('API key').querySelector('input')).toBeNull();
    expect(document.activeElement).toBe(field('API key').querySelector('button'));
  });

  it('clicking the row\'s Save button also returns focus to Replace', async () => {
    function Harness(): ReactNode {
      const [value, setValue] = useState('');
      return <SavedValueField label="API key" saved secret value={value} onChange={setValue} onSave={() => setValue('')} />;
    }
    await render(<Harness />);
    act(() => { field('API key').querySelector('button')!.click(); });
    type('API key', 'KEY_2');
    const save = [...field('API key').querySelectorAll('button')].find((b) => b.textContent === 'Save')!;
    act(() => { save.focus(); });
    await act(async () => { save.click(); });
    expect(field('API key').querySelector('input')).toBeNull();
    expect(document.activeElement).toBe(field('API key').querySelector('button'));
  });

  it('a first save does not pull focus back once the user has tabbed to another control', async () => {
    let clearValue = (): void => {};
    let markSaved = (): void => {};
    function Harness(): ReactNode {
      const [value, setValue] = useState('');
      const [saved, setSaved] = useState(false);
      clearValue = () => setValue('');
      markSaved = () => setSaved(true);
      return (
        <>
          <SavedValueField label="API key" saved={saved} secret value={value} onChange={setValue} />
          <button type="button" id="elsewhere">Elsewhere</button>
        </>
      );
    }
    await render(<Harness />);
    type('API key', 'KEY_1');
    act(() => { field('API key').querySelector('input')!.focus(); });
    // The parent clears the value (save landed) before the status reload marks the field saved.
    act(() => { clearValue(); });
    const elsewhere = document.getElementById('elsewhere')!;
    act(() => { elsewhere.focus(); });
    await act(async () => { markSaved(); });
    expect(field('API key').querySelector('input')).toBeNull();
    expect(document.activeElement).toBe(elsewhere);
  });

  // A Save disabled mid-save drops focus to the body with no relatedTarget; the user then focuses
  // another control before the save lands. Replace path (focus on Save) and first-save path (focus
  // on the input) alike.
  it.each([
    ['replacing a saved value', true],
    ['a first save', false],
  ])('%s does not pull focus back after focus left through the body', async (_name, startSaved) => {
    let land = (): void => {};
    function Harness(): ReactNode {
      const [value, setValue] = useState('');
      const [saved, setSaved] = useState(startSaved);
      land = () => { setValue(''); setSaved(true); };
      return (
        <>
          <SavedValueField label="API key" saved={saved} secret value={value} onChange={setValue} onSave={() => {}} />
          <button type="button" id="elsewhere">Elsewhere</button>
        </>
      );
    }
    await render(<Harness />);
    if (startSaved) act(() => { field('API key').querySelector('button')!.click(); });
    type('API key', 'KEY_2');
    const from = startSaved
      ? [...field('API key').querySelectorAll('button')].find((b) => b.textContent === 'Save')!
      : field('API key').querySelector('input')!;
    act(() => { from.focus(); from.blur(); });
    const elsewhere = document.getElementById('elsewhere')!;
    act(() => { elsewhere.focus(); });
    await act(async () => { land(); });
    expect(field('API key').querySelector('input')).toBeNull();
    expect(document.activeElement).toBe(elsewhere);
  });
});
