// html-to-text ships no types. This file uses one function.
declare module 'html-to-text' {
  export function convert(html: string, options?: object): string;
}
