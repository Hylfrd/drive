export interface DriveItem {
  name: string;
  isDir: boolean;
  size: number;
  modified: string;
}

export function normalizePath(input: string): string {
  const cleaned = input.replace(/\/+/g, '/').trim();
  if (!cleaned || cleaned === '/') {
    return '/';
  }
  const withLeading = cleaned.startsWith('/') ? cleaned : `/${cleaned}`;
  return withLeading.length > 1 && withLeading.endsWith('/')
    ? withLeading.slice(0, -1)
    : withLeading;
}

export function joinPath(dir: string, name: string): string {
  const base = normalizePath(dir);
  const segment = name.replace(/^\/+/, '');
  return base === '/' ? `/${segment}` : `${base}/${segment}`;
}

export function parentPath(path: string): string {
  const normalized = normalizePath(path);
  if (normalized === '/') {
    return '/';
  }
  const idx = normalized.lastIndexOf('/');
  return idx <= 0 ? '/' : normalized.slice(0, idx);
}

export function formatFileSize(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) {
    return '0 B';
  }
  const units = ['B', 'KB', 'MB', 'GB', 'TB'] as const;
  let value = bytes;
  let unitIndex = 0;
  while (value >= 1024 && unitIndex < units.length - 1) {
    value /= 1024;
    unitIndex += 1;
  }
  if (unitIndex === 0) {
    return `${Math.round(value)} B`;
  }
  const decimals = value >= 100 ? 0 : value >= 10 ? 1 : 2;
  return `${value.toFixed(decimals)} ${units[unitIndex]}`;
}

export function formatExpiryTimestamp(unixSeconds: number): string {
  if (!Number.isFinite(unixSeconds) || unixSeconds <= 0) {
    return '';
  }
  const date = new Date(unixSeconds * 1000);
  if (Number.isNaN(date.getTime())) {
    return '';
  }
  const pad = (value: number) => String(value).padStart(2, '0');
  const year = date.getFullYear();
  const month = pad(date.getMonth() + 1);
  const day = pad(date.getDate());
  const hours = pad(date.getHours());
  const minutes = pad(date.getMinutes());
  return `${year}-${month}-${day} ${hours}:${minutes}`;
}

export function sortDriveItems(items: readonly DriveItem[]): DriveItem[] {
  return [...items].sort((a, b) => {
    if (a.isDir !== b.isDir) {
      return a.isDir ? -1 : 1;
    }
    return a.name.localeCompare(b.name, 'zh-CN', {
      numeric: true,
      sensitivity: 'base',
    });
  });
}

export function validateEntryName(raw: string, label: string): string | null {
  const trimmed = raw.trim();
  if (!trimmed) {
    return `请输入${label}`;
  }
  if (trimmed.length > 255) {
    return `${label}不能超过 255 个字符`;
  }
  if (trimmed === '.' || trimmed === '..') {
    return `${label}不能为 . 或 ..`;
  }
  if (/[/\\\x00-\x1f\x7f]/.test(trimmed)) {
    return `${label}不能包含 /、\\ 或控制字符`;
  }
  return null;
}
