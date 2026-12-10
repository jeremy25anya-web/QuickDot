// Client-side mirror of spec §6 limits (backend/src/main/resources/application.properties).
// These are UX pre-checks only — the server re-checks everything (the client is never trusted).

export const MAX_FILE_BYTES = 100 * 1024 * 1024;
export const CHUNK_SIZE_BYTES = 256 * 1024;

/** Pause sending while the browser has this much queued on the socket (16 chunks), so a 100 MB file never sits in memory. */
export const UPLOAD_BUFFER_HIGH_WATER_BYTES = 4 * 1024 * 1024;
/** How long to wait for the server to accept a file-start before failing that file. */
export const ACCEPT_TIMEOUT_MS = 10_000;
/** How long after sending before a missing receipt is flagged. A late receipt still counts. */
export const CONFIRM_TIMEOUT_MS = 60_000;
/** The room's upload rate limit is a sliding window; wait this long between retries when it says "slow down". */
export const RATE_LIMIT_RETRY_MS = 4_000;
export const RATE_LIMIT_MAX_RETRIES = 20;
/** How long a queued file waits for a dropped connection to come back before it fails. */
export const RECONNECT_WAIT_MS = 20_000;

export const BLOCKED_EXTENSIONS = [
  'exe', 'bat', 'cmd', 'com', 'msi', 'scr', 'ps1', 'sh', 'bash', 'vbs', 'vbe',
  'jar', 'apk', 'deb', 'dmg', 'pkg', 'app', 'gadget', 'cpl', 'msc', 'wsf', 'hta', 'reg'
];

export function fileExtension(name: string): string {
  const parts = name.split('.');
  return parts.length > 1 ? (parts.pop() ?? '').toLowerCase() : '';
}

export function formatSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}
