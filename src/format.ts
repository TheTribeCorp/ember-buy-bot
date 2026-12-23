export function esc(value: unknown): string {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

export function shortAddress(address: string, start = 6, end = 4): string {
  if (!address) return '';
  if (address.length <= start + end + 1) return address;
  return `${address.slice(0, start)}…${address.slice(-end)}`;
}

export function shortHash(hash: string): string {
  if (!hash) return '';
  if (hash.length <= 18) return hash;
  return `${hash.slice(0, 10)}…${hash.slice(-6)}`;
}

function compact(value: number): string {
  return new Intl.NumberFormat('en-US', {
    notation: 'compact',
    maximumFractionDigits: 2,
  }).format(value);
}

export function fmtToken(value: number, useCompact = false): string {
  if (!Number.isFinite(value)) return '0';
  const abs = Math.abs(value);
  if (useCompact && abs >= 1_000_000) return compact(value);
  const digits = abs >= 1000 ? 2 : abs >= 1 ? 4 : 6;
  return value.toLocaleString('en-US', { maximumFractionDigits: digits });
}

export function fmtXrp(value: number, useCompact = false): string {
  if (!Number.isFinite(value)) return '0';
  const abs = Math.abs(value);
  if (useCompact && abs >= 1_000_000) return compact(value);
  return value.toLocaleString('en-US', { maximumFractionDigits: 6 });
}

export function fmtUsd(value: number, useCompact = false): string {
  if (!Number.isFinite(value)) return '$0';
  const abs = Math.abs(value);
  if (abs === 0) return '$0';
  if (useCompact && abs >= 1_000_000) return `$${compact(value)}`;
  const digits = abs >= 1 ? 2 : abs >= 0.01 ? 4 : Math.min(10, Math.max(2, 4 - Math.floor(Math.log10(abs))));
  return `$${value.toLocaleString('en-US', { maximumFractionDigits: digits })}`;
}

export function fmtPrice(value: number | null): string {
  if (value === null || !Number.isFinite(value) || value <= 0) return '—';
  const abs = Math.abs(value);
  if (abs >= 1e-12) {
    const digits = Math.min(18, Math.max(2, 4 - Math.floor(Math.log10(abs))));
    return value.toLocaleString('en-US', {
      maximumFractionDigits: digits,
      minimumFractionDigits: 0,
      useGrouping: false,
    });
  }
  return value.toExponential(3);
}

export function fmtNumber(value: number | null): string {
  if (value === null || !Number.isFinite(value)) return '—';
  return value.toLocaleString('en-US', { maximumFractionDigits: 0 });
}

export function fmtPercent(value: number | null): string {
  if (value === null || !Number.isFinite(value)) return '—';
  return `${value.toFixed(2)}%`;
}

export function fmtUtc(iso: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return '—';
  return `${date.toISOString().slice(11, 16)} UTC`;
}

/** Turn a ticker into the 3-character or 40-character hex code XRPL uses. */
export function tickerToCurrency(ticker: string): string {
  const clean = ticker.trim().toUpperCase();
  if (/^[A-Z0-9]{3}$/.test(clean) && clean !== 'XRP') return clean;
  let hex = '';
  for (const byte of new TextEncoder().encode(clean)) hex += byte.toString(16).padStart(2, '0');
  return hex.toUpperCase().padEnd(40, '0');
}

export function normalizeCurrency(currency: string): string {
  return currency.trim().toUpperCase();
}

/** Show a readable label for a 3-character or hex currency code. */
export function currencyLabel(currency: string): string {
  const clean = normalizeCurrency(currency);
  if (clean.length === 3) return clean;
  if (/^[0-9A-F]{40}$/.test(clean)) {
    const bytes: number[] = [];
    for (let i = 0; i < clean.length; i += 2) bytes.push(parseInt(clean.slice(i, i + 2), 16));
    while (bytes.length > 0 && bytes[bytes.length - 1] === 0) bytes.pop();
    const text = String.fromCharCode(...bytes);
    if (/^[\x20-\x7E]+$/.test(text) && text.trim().length >= 3) return text.trim();
  }
  return `${clean.slice(0, 6)}…`;
}

export function stripHtml(value: string): string {
  return value
    .replace(/<[^>]+>/g, '')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&amp;/g, '&');
}

export function isGifUrl(url: string): boolean {
  try {
    const path = new URL(url).pathname.toLowerCase();
    return path.endsWith('.gif') || path.endsWith('.mp4');
  } catch {
    const lower = url.toLowerCase().split('?')[0] ?? '';
    return lower.endsWith('.gif') || lower.endsWith('.mp4');
  }
}
