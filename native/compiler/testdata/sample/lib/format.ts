export function plural(n: number, word: string): string {
  return `${n} ${word}${n === 1 ? "" : "s"}`;
}

export const describeDevice = (v: { model: string; sdk: number; via: string }) =>
  `${v.model}, Android SDK ${v.sdk} (answered by ${v.via})`;
