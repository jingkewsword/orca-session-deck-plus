import { readControls as readSharedControls, timeRangeStart as sharedStart } from "../../filter-settings";
export { DEFAULT_CONTROLS } from "../../filter-settings";

// Keep Plus ranges outside the pinned shared preferences.
const eighteenHours = "1080";

function validMinutes(value: unknown): value is number {
  return typeof value === "number" && Number.isInteger(value) && value >= 1 && value <= 525600;
}

export function parseMinutes(text: string): number | undefined {
  const minutes = Number(text);
  if (/^[0-9]+$/.test(text) && validMinutes(minutes)) return minutes;
}

export function readControls(value: unknown) {
  const controls = readSharedControls(value);
  const saved = value && typeof value === "object" ? value as Record<string, unknown> : {};
  const customMinutes = validMinutes(saved.customMinutes) ? saved.customMinutes : undefined;
  if (saved.completed === eighteenHours || (saved.completed === "custom" && customMinutes !== undefined))
    controls.completed = saved.completed;
  return { ...controls, customMinutes };
}

export function timeRangeStart(range: string, now: number): number | null {
  const minutes = range === eighteenHours ? Number(range)
    : range.startsWith("custom:") ? parseMinutes(range.slice("custom:".length)) : undefined;
  if (minutes !== undefined && Number.isFinite(now)) return now - minutes * 60_000;
  return sharedStart(range, now);
}
