export const CONFIG = {
  // 128 KB chunks balance WebRTC DataChannel frame safety across all browsers & deduplication granularity
  CHUNK_SIZE: 128 * 1024,

  // WebRTC binary sub-frame size (60 KB leaves headroom for frame header under 64 KB SCTP limit)
  FRAME_SIZE: 60 * 1024,

  // Max concurrent buffered bytes on a DataChannel before backpressure pause (4 MB fills LAN pipe)
  MAX_BUFFERED_BYTES: 4 * 1024 * 1024,

  // Default user-allocated storage quota per device (in MB)
  DEFAULT_QUOTA_MB: 256,

  // Public STUN servers for NAT traversal across different networks
  ICE_SERVERS: [
    { urls: 'stun:stun.l.google.com:19302' },
    { urls: 'stun:stun1.l.google.com:19302' },
  ],

  // Replication modes:
  //  'mirror'   -> replicate to ALL online devices with space (so any 1 surviving device has everything)
  //  'balanced' -> capacity-weighted placement across up to replicationFactor peers
  DEFAULT_REPLICATION_MODE: 'mirror',
  DEFAULT_REPLICATION_FACTOR: 2,

  // Request timeout for fetching a chunk from a remote peer (ms)
  CHUNK_REQUEST_TIMEOUT_MS: 12000,

  // How often to run background anti-entropy sync / self-healing (ms)
  HEAL_INTERVAL_MS: 8000,
};

export function formatBytes(bytes) {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 B';
  const units = ['B', 'KB', 'MB', 'GB', 'TB'];
  const i = Math.min(Math.floor(Math.log(bytes) / Math.log(1024)), units.length - 1);
  const val = bytes / Math.pow(1024, i);
  return `${val >= 10 || i === 0 ? val.toFixed(0) : val.toFixed(1)} ${units[i]}`;
}

export function randomId(prefix = '') {
  const bytes = new Uint8Array(8);
  crypto.getRandomValues(bytes);
  const hex = Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
  return prefix ? `${prefix}-${hex}` : hex;
}

export function detectDeviceName() {
  const ua = navigator.userAgent || '';
  if (/iPhone/i.test(ua)) return 'iPhone';
  if (/iPad/i.test(ua)) return 'iPad';
  if (/Android/i.test(ua)) return 'Android';
  if (/Macintosh|Mac OS X/i.test(ua)) return 'Mac';
  if (/Windows/i.test(ua)) return 'Windows PC';
  if (/Linux/i.test(ua)) return 'Linux PC';
  return 'Web Device';
}
