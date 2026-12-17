/** Choices for how many screenshots the history keeps. */
export const HISTORY_LIMITS = [20, 50, 100, 200, 500] as const;
export const DEFAULT_HISTORY_LIMIT = 200;

/**
 * The choices to offer, with `current` added in order when it is not one of them
 * (a value set by hand in settings.json stays selectable instead of showing blank).
 */
export function historyLimitOptions(current: number | undefined): number[] {
  const n = Number.isInteger(current) && current! > 0 ? current! : DEFAULT_HISTORY_LIMIT;
  return [...new Set<number>([...HISTORY_LIMITS, n])].sort((a, b) => a - b);
}
