/** Formats an epoch timestamp in milliseconds as local wall-clock time (HH:MM:SS). */
export function formatClockTime(ts: number): string {
  const date = new Date(ts)
  const pad = (value: number) => String(value).padStart(2, '0')
  return `${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`
}

/**
 * Formats an elapsed duration in seconds as MM:SS. Minutes are not capped;
 * negative or non-finite values render as 00:00.
 */
export function formatElapsed(value: number): string {
  const safe = Number.isFinite(value) ? Math.max(0, value) : 0
  const m = Math.floor(safe / 60)
  const s = Math.floor(safe % 60)
  return `${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`
}
