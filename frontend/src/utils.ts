export interface DriveItem {
  name: string;
  isDir: boolean;
  size: number;
  modified: string;
}

export type FileCategory = 'image' | 'video' | 'audio' | 'archive' | 'code' | 'document' | 'file';

const IMAGE_EXTS = new Set([
  'png',
  'jpg',
  'jpeg',
  'gif',
  'webp',
  'svg',
  'bmp',
  'ico',
  'avif',
  'heic',
  'tif',
  'tiff',
]);
const VIDEO_EXTS = new Set(['mp4', 'mkv', 'avi', 'mov', 'webm', 'flv', 'm4v', 'wmv', 'mpeg']);
const AUDIO_EXTS = new Set(['mp3', 'flac', 'wav', 'aac', 'ogg', 'm4a', 'opus', 'wma']);
const ARCHIVE_EXTS = new Set([
  'zip',
  'tar',
  'gz',
  'tgz',
  'bz2',
  'xz',
  '7z',
  'rar',
  'zst',
  'iso',
  'jar',
  'apk',
]);
const CODE_EXTS = new Set([
  'js',
  'jsx',
  'mjs',
  'cjs',
  'ts',
  'tsx',
  'py',
  'go',
  'rs',
  'java',
  'c',
  'cc',
  'cpp',
  'h',
  'hpp',
  'cs',
  'php',
  'rb',
  'sh',
  'bash',
  'zsh',
  'ps1',
  'html',
  'htm',
  'css',
  'scss',
  'less',
  'json',
  'yaml',
  'yml',
  'toml',
  'xml',
  'sql',
  'ini',
  'conf',
  'env',
  'vue',
  'svelte',
]);
const DOC_EXTS = new Set([
  'pdf',
  'doc',
  'docx',
  'xls',
  'xlsx',
  'ppt',
  'pptx',
  'txt',
  'md',
  'markdown',
  'csv',
  'rtf',
  'odt',
  'ods',
  'odp',
  'log',
]);

export function getFileCategory(fileName: string): FileCategory {
  const dotIdx = fileName.lastIndexOf('.');
  if (dotIdx <= 0 || dotIdx === fileName.length - 1) {
    return 'file';
  }
  const ext = fileName.slice(dotIdx + 1).toLowerCase();
  if (IMAGE_EXTS.has(ext)) {
    return 'image';
  }
  if (VIDEO_EXTS.has(ext)) {
    return 'video';
  }
  if (AUDIO_EXTS.has(ext)) {
    return 'audio';
  }
  if (ARCHIVE_EXTS.has(ext)) {
    return 'archive';
  }
  if (CODE_EXTS.has(ext)) {
    return 'code';
  }
  if (DOC_EXTS.has(ext)) {
    return 'document';
  }
  return 'file';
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

function formatDateObj(date: Date): string {
  if (Number.isNaN(date.getTime())) {
    return '';
  }
  const pad = (value: number) => String(value).padStart(2, '0');
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

export function formatExpiryTimestamp(unixSeconds: number): string {
  if (!Number.isFinite(unixSeconds) || unixSeconds <= 0) {
    return '';
  }
  return formatDateObj(new Date(unixSeconds * 1000));
}

export function formatModifiedDate(isoOrDate: string): string {
  if (!isoOrDate) {
    return '';
  }
  const parsed = new Date(isoOrDate);
  if (Number.isNaN(parsed.getTime())) {
    return '';
  }
  return formatDateObj(parsed);
}

export function formatDuration(seconds: number): string {
  if (!Number.isFinite(seconds) || seconds < 0) {
    return '0 秒';
  }
  const total = Math.floor(seconds);
  const days = Math.floor(total / 86400);
  const hours = Math.floor((total % 86400) / 3600);
  const minutes = Math.floor((total % 3600) / 60);
  const secs = total % 60;

  if (days > 0) {
    return hours > 0 ? `${days} 天 ${hours} 小时` : `${days} 天`;
  }
  if (hours > 0) {
    return minutes > 0 ? `${hours} 小时 ${minutes} 分钟` : `${hours} 小时`;
  }
  if (minutes > 0) {
    return `${minutes} 分钟`;
  }
  return `${secs} 秒`;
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

export function validateUsername(raw: string): string | null {
  const trimmed = raw.trim();
  if (!trimmed) {
    return '请输入用户名';
  }
  if (trimmed.length > 64) {
    return '用户名不能超过 64 个字符';
  }
  if (!/^[A-Za-z0-9._-]+$/.test(trimmed)) {
    return '用户名仅支持字母、数字、点、下划线和连字符';
  }
  if (trimmed.toLowerCase() === 'openlist') {
    return 'openlist 为保留账号名称';
  }
  return null;
}

export function createRipple(target: HTMLElement, event: PointerEvent): void {
  if (event.button !== 0) {
    return;
  }
  const rect = target.getBoundingClientRect();
  const size = Math.max(rect.width, rect.height);
  if (size <= 0) {
    return;
  }
  const ripple = document.createElement('span');
  ripple.className = 'md-ripple';
  ripple.style.width = `${size}px`;
  ripple.style.height = `${size}px`;
  ripple.style.left = `${event.clientX - rect.left - size / 2}px`;
  ripple.style.top = `${event.clientY - rect.top - size / 2}px`;
  target.appendChild(ripple);
  ripple.addEventListener(
    'animationend',
    () => {
      ripple.remove();
    },
    { once: true },
  );
}

export function attachRipple(element: HTMLElement): void {
  element.addEventListener('pointerdown', (event) => {
    createRipple(element, event);
  });
}

export function createIndeterminateProgress(hidden: boolean): HTMLElement {
  const progressBar = document.createElement('div');
  progressBar.className = 'md-progress';
  progressBar.hidden = hidden;
  const progressInner = document.createElement('div');
  progressInner.className = 'md-progress__bar';
  progressBar.appendChild(progressInner);
  return progressBar;
}

export function triggerDownloadUrl(url: string, fileName: string): void {
  const link = document.createElement('a');
  link.href = url;
  link.download = fileName;
  link.rel = 'noreferrer';
  link.style.display = 'none';
  document.body.appendChild(link);
  link.click();
  link.remove();
}

export async function copyToClipboard(
  text: string,
  fallbackInput?: HTMLInputElement,
): Promise<boolean> {
  if (navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
    try {
      await navigator.clipboard.writeText(text);
      return true;
    } catch {
      // Fall back to selection + execCommand.
    }
  }
  if (fallbackInput) {
    try {
      fallbackInput.focus();
      fallbackInput.select();
      fallbackInput.setSelectionRange(0, text.length);
      return document.execCommand('copy');
    } catch {
      return false;
    }
  }
  try {
    const temp = document.createElement('textarea');
    temp.value = text;
    temp.setAttribute('readonly', '');
    temp.style.position = 'fixed';
    temp.style.opacity = '0';
    temp.style.pointerEvents = 'none';
    document.body.appendChild(temp);
    temp.select();
    const ok = document.execCommand('copy');
    temp.remove();
    return ok;
  } catch {
    return false;
  }
}

export function createFooter(): HTMLElement {
  const footer = document.createElement('footer');
  footer.className = 'icp-footer';

  const link = document.createElement('a');
  link.className = 'icp-footer__link';
  link.href = 'https://beian.miit.gov.cn/';
  link.target = '_blank';
  link.rel = 'noreferrer';
  link.textContent = '粤ICP备2025433394号-1';

  footer.appendChild(link);
  return footer;
}

export function animateRemoveScrim(scrim: HTMLElement): void {
  if (!scrim.isConnected || scrim.classList.contains('md-dialog-scrim--closing')) {
    return;
  }
  scrim.classList.add('md-dialog-scrim--closing');
  const finish = () => {
    scrim.remove();
  };
  scrim.addEventListener('animationend', finish, { once: true });
  window.setTimeout(finish, 180);
}
