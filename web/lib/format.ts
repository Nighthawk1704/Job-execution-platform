'use client';

export function timeAgo(iso: string | null): string {
  if (!iso) return '—';
  const s = Math.max(0, (Date.now() - new Date(iso).getTime()) / 1000);
  if (s < 2) return 'just now';
  if (s < 60) return `${Math.floor(s)}s ago`;
  if (s < 3600) return `${Math.floor(s / 60)}m ago`;
  return `${Math.floor(s / 3600)}h ago`;
}

export function secondsSince(iso: string): number {
  return (Date.now() - new Date(iso).getTime()) / 1000;
}

// Map heartbeat age to a freshness color + fill width (15s = dead threshold).
export function heartbeatHealth(lastHeartbeat: string, deadAt: 'ALIVE' | 'DEAD') {
  const age = secondsSince(lastHeartbeat);
  const ratio = Math.max(0, Math.min(1, 1 - age / 15));
  let color = 'var(--succeeded)';
  if (deadAt === 'DEAD' || age >= 15) color = 'var(--failed)';
  else if (age > 9) color = 'var(--retrying)';
  return { width: `${ratio * 100}%`, color, age };
}
