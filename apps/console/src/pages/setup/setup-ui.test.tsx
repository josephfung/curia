// @vitest-environment happy-dom
// The Setup page's radio cards follow the WAI-ARIA radio pattern (#2358): one tab stop,
// arrow keys move the selection and the focus.
import { describe, it, expect, afterEach } from 'vitest';
import { act, useState, type JSX } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { ChoiceGroup } from './setup-ui.js';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

type Route = 'app' | 'signal' | 'sms' | 'phone';

function Harness({ initial, withPhone = false, disabled = false, trailing = false }: { initial: Route | null; withPhone?: boolean; disabled?: boolean; trailing?: boolean }): JSX.Element {
  const [value, setValue] = useState<Route | null>(initial);
  return (
    <ChoiceGroup<Route>
      disabled={disabled}
      label="Messaging route"
      value={value}
      onChange={setValue}
      options={[
        { value: 'app', title: 'Curia app', description: 'a', trailing: trailing ? <button type="button">Play</button> : undefined },
        { value: 'signal', title: 'Signal', description: 's' },
        { value: 'sms', title: 'Text message', description: 't' },
        ...(withPhone ? [{ value: 'phone' as const, title: 'Phone', description: 'coming soon', disabled: true }] : []),
      ]}
    />
  );
}

let root: Root | null = null;
let host: HTMLDivElement | null = null;

function mount(initial: Route | null, withPhone = false, disabled = false, trailing = false): void {
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
  act(() => root!.render(<Harness initial={initial} withPhone={withPhone} disabled={disabled} trailing={trailing} />));
}

afterEach(() => {
  act(() => root?.unmount());
  host?.remove();
  root = null;
  host = null;
});

const radios = (): HTMLButtonElement[] => Array.from(document.querySelectorAll<HTMLButtonElement>('[role="radio"]'));
const checked = (): string[] => radios().filter((r) => r.getAttribute('aria-checked') === 'true').map((r) => r.textContent ?? '');

function press(el: HTMLElement, key: string): void {
  act(() => { el.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true })); });
}

describe('ChoiceGroup', () => {
  it("takes no pick from an arrow key on a card's side control", () => {
    mount('app', false, false, true);
    const play = Array.from(document.querySelectorAll<HTMLButtonElement>('button')).find((b) => b.textContent === 'Play')!;
    press(play, 'ArrowDown');
    expect(checked()).toEqual([radios()[0]!.textContent]);
  });

  it('has one tab stop: the checked card', () => {
    mount('signal');
    expect(radios().map((r) => r.tabIndex)).toEqual([-1, 0, -1]);
  });

  it('makes the first card the tab stop when none is checked', () => {
    mount(null);
    expect(radios().map((r) => r.tabIndex)).toEqual([0, -1, -1]);
  });

  it('moves the selection and the focus with the arrow keys, wrapping at the ends', () => {
    mount('app');
    const [app, signal, sms] = radios();
    app!.focus();
    press(app!, 'ArrowDown');
    expect(checked()).toEqual(['Signals']);
    expect(document.activeElement).toBe(signal);
    press(signal!, 'ArrowRight');
    expect(document.activeElement).toBe(sms);
    press(sms!, 'ArrowDown');
    expect(checked()[0]).toMatch(/^Curia app/);
    press(app!, 'ArrowUp');
    expect(checked()[0]).toMatch(/^Text message/);
    expect(document.activeElement).toBe(sms);
  });

  it('ignores other keys', () => {
    mount('app');
    press(radios()[0]!, 'a');
    expect(checked()[0]).toMatch(/^Curia app/);
  });

  it('shows a disabled option that the arrow keys skip and a click cannot select', () => {
    mount('sms', true);
    const phone = radios()[3]!;
    expect(phone.getAttribute('aria-disabled')).toBe('true');
    expect(phone.tabIndex).toBe(-1);
    press(radios()[2]!, 'ArrowDown');
    expect(checked()[0]).toMatch(/^Curia app/);
    act(() => { phone.click(); });
    expect(checked()[0]).toMatch(/^Curia app/);
    expect(phone.getAttribute('aria-checked')).toBe('false');
  });

  it('while disabled, keeps showing the checked card but takes no click or key', () => {
    mount('signal', false, true);
    const [app, signal] = radios();
    expect(signal!.getAttribute('aria-checked')).toBe('true');
    expect(app!.getAttribute('aria-disabled')).toBe('true');
    act(() => { app!.click(); });
    press(signal!, 'ArrowDown');
    expect(checked()[0]).toMatch(/^Signal/);
  });
});
