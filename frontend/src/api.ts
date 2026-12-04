import type { DriveItem } from './utils';

export interface SessionInfo {
  authenticated: true;
  username: string;
}

export type LoginResult = { redirect: string } | { username: string };

export interface ListResponse {
  path: string;
  items: DriveItem[];
}

export interface ShareCreateResponse {
  id: string;
  url: string;
  expiresAt: number;
}

export interface PublicFileShare {
  id: string;
  name: string;
  isDir: false;
  size: number;
  modified: string;
  expiresAt: number;
}

export interface PublicFolderShare {
  id: string;
  name: string;
  isDir: true;
  path: string;
  items: DriveItem[];
  expiresAt: number;
}

export type PublicShareInfo = PublicFileShare | PublicFolderShare;

export class ApiError extends Error {
  readonly status: number;

  constructor(status: number, message: string) {
    super(message);
    this.name = 'ApiError';
    this.status = status;
  }
}

function isDriveItem(entry: unknown): entry is DriveItem {
  return (
    typeof entry === 'object' &&
    entry !== null &&
    typeof (entry as DriveItem).name === 'string' &&
    typeof (entry as DriveItem).isDir === 'boolean' &&
    typeof (entry as DriveItem).size === 'number' &&
    typeof (entry as DriveItem).modified === 'string'
  );
}

function parseErrorText(text: string): string | null {
  if (!text) {
    return null;
  }
  try {
    const parsed = JSON.parse(text) as { error?: unknown; message?: unknown };
    if (typeof parsed.error === 'string' && parsed.error.trim()) {
      return parsed.error.trim();
    }
    if (typeof parsed.message === 'string' && parsed.message.trim()) {
      return parsed.message.trim();
    }
  } catch {
    // Ignore non-JSON error body.
  }
  return null;
}

async function readApiError(response: Response, fallback: string): Promise<ApiError> {
  const text = await response.text().catch(() => '');
  const parsed = parseErrorText(text);
  if (parsed) {
    return new ApiError(response.status, parsed);
  }
  if (response.status === 401) {
    return new ApiError(401, '未登录或会话已失效');
  }
  if (response.status === 429) {
    return new ApiError(429, '请求过于频繁，请稍后再试');
  }
  return new ApiError(response.status, fallback);
}

export async function getSession(): Promise<SessionInfo | null> {
  const response = await fetch('/drive-api/session', {
    method: 'GET',
    credentials: 'same-origin',
    cache: 'no-store',
  });

  if (response.status === 401) {
    return null;
  }

  if (!response.ok) {
    throw await readApiError(response, '获取登录状态失败');
  }

  const data = (await response.json()) as {
    authenticated?: unknown;
    username?: unknown;
  };
  if (data.authenticated === true && typeof data.username === 'string') {
    return { authenticated: true, username: data.username };
  }
  return null;
}

export async function login(token: string): Promise<LoginResult> {
  const response = await fetch('/drive-api/login', {
    method: 'POST',
    credentials: 'same-origin',
    headers: {
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({ token }),
  });

  if (!response.ok) {
    const fallback =
      response.status === 401
        ? 'Token 无效，请检查后重试'
        : response.status === 429
          ? '尝试次数过多，请稍后再试'
          : '登录失败，请稍后重试';
    throw await readApiError(response, fallback);
  }

  const data = (await response.json()) as {
    redirect?: unknown;
    username?: unknown;
  };
  if (typeof data.redirect === 'string' && data.redirect.length > 0) {
    return { redirect: data.redirect };
  }
  if (typeof data.username === 'string') {
    return { username: data.username };
  }
  throw new ApiError(response.status, '登录响应异常');
}

export async function logout(): Promise<void> {
  try {
    await fetch('/drive-api/logout', {
      method: 'POST',
      credentials: 'same-origin',
      headers: {
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({}),
    });
  } catch {
    // Clear local session regardless of network errors during logout.
  }
}

export async function listDirectory(
  path: string,
  refresh: boolean,
  signal?: AbortSignal,
): Promise<ListResponse> {
  const query = new URLSearchParams({
    path,
    refresh: refresh ? '1' : '0',
  });
  const response = await fetch(`/drive-api/list?${query.toString()}`, {
    method: 'GET',
    credentials: 'same-origin',
    cache: 'no-store',
    signal,
  });

  if (!response.ok) {
    throw await readApiError(response, '加载目录失败');
  }

  const data = (await response.json()) as {
    path?: unknown;
    items?: unknown;
  };
  const items = Array.isArray(data.items) ? data.items.filter(isDriveItem) : [];

  return {
    path: typeof data.path === 'string' ? data.path : path,
    items,
  };
}

export function getDownloadUrl(fullPath: string): string {
  return `/drive-api/download?path=${encodeURIComponent(fullPath)}`;
}

export async function createFolder(path: string, name: string): Promise<void> {
  const response = await fetch('/drive-api/mkdir', {
    method: 'POST',
    credentials: 'same-origin',
    headers: {
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({ path, name }),
  });

  if (!response.ok) {
    throw await readApiError(response, '创建文件夹失败');
  }
}

export async function renameItem(path: string, name: string, newName: string): Promise<void> {
  const response = await fetch('/drive-api/rename', {
    method: 'POST',
    credentials: 'same-origin',
    headers: {
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({ path, name, newName }),
  });

  if (!response.ok) {
    throw await readApiError(response, '重命名失败');
  }
}

export async function createShare(path: string, name: string): Promise<ShareCreateResponse> {
  const response = await fetch('/drive-api/share', {
    method: 'POST',
    credentials: 'same-origin',
    headers: {
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({ path, name }),
  });

  if (!response.ok) {
    throw await readApiError(response, '创建分享链接失败');
  }

  const data = (await response.json()) as {
    id?: unknown;
    url?: unknown;
    expiresAt?: unknown;
  };
  if (
    typeof data.id === 'string' &&
    typeof data.url === 'string' &&
    typeof data.expiresAt === 'number'
  ) {
    return {
      id: data.id,
      url: data.url,
      expiresAt: data.expiresAt,
    };
  }
  throw new ApiError(response.status, '分享响应格式异常');
}

export async function getPublicShare(
  shareId: string,
  path = '/',
  refresh = false,
  signal?: AbortSignal,
): Promise<PublicShareInfo> {
  const query = new URLSearchParams({
    path,
    refresh: refresh ? '1' : '0',
  });
  const response = await fetch(
    `/drive-api/public/share/${encodeURIComponent(shareId)}?${query.toString()}`,
    {
      method: 'GET',
      credentials: 'omit',
      cache: 'no-store',
      signal,
    },
  );

  if (!response.ok) {
    const fallback = response.status === 404 ? '分享链接不存在或已过期。' : '加载分享内容失败';
    throw await readApiError(response, fallback);
  }

  const data = (await response.json()) as {
    id?: unknown;
    name?: unknown;
    isDir?: unknown;
    size?: unknown;
    modified?: unknown;
    path?: unknown;
    items?: unknown;
    expiresAt?: unknown;
  };

  if (
    typeof data.id !== 'string' ||
    typeof data.name !== 'string' ||
    typeof data.isDir !== 'boolean' ||
    typeof data.expiresAt !== 'number'
  ) {
    throw new ApiError(response.status, '分享数据格式异常');
  }

  if (data.isDir) {
    return {
      id: data.id,
      name: data.name,
      isDir: true,
      path: typeof data.path === 'string' ? data.path : path,
      items: Array.isArray(data.items) ? data.items.filter(isDriveItem) : [],
      expiresAt: data.expiresAt,
    };
  }

  return {
    id: data.id,
    name: data.name,
    isDir: false,
    size: typeof data.size === 'number' ? data.size : 0,
    modified: typeof data.modified === 'string' ? data.modified : '',
    expiresAt: data.expiresAt,
  };
}

export function getPublicShareDownloadUrl(shareId: string, relPath?: string): string {
  const base = `/drive-api/public/share/${encodeURIComponent(shareId)}/download`;
  if (relPath !== undefined) {
    return `${base}?path=${encodeURIComponent(relPath)}`;
  }
  return base;
}

export async function deleteItems(path: string, names: string[]): Promise<void> {
  const response = await fetch('/drive-api/delete', {
    method: 'POST',
    credentials: 'same-origin',
    headers: {
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({ path, names }),
  });

  if (!response.ok) {
    throw await readApiError(response, '删除失败');
  }
}

export function uploadFile(
  targetPath: string,
  file: File,
  onProgress: (loaded: number, total: number) => void,
): Promise<void> {
  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    xhr.open('PUT', `/drive-api/upload?path=${encodeURIComponent(targetPath)}`);
    xhr.setRequestHeader('X-Drive-Upload', '1');
    xhr.setRequestHeader('Content-Type', 'application/octet-stream');

    xhr.upload.onprogress = (event) => {
      const total = event.lengthComputable && event.total > 0 ? event.total : file.size;
      onProgress(event.loaded, total);
    };

    xhr.onload = () => {
      if (xhr.status >= 200 && xhr.status < 300) {
        onProgress(file.size, file.size);
        resolve();
        return;
      }
      const parsed = parseErrorText(xhr.responseText);
      const fallback = xhr.status === 401 ? '会话已失效，请重新登录' : `上传失败 (${xhr.status})`;
      reject(new ApiError(xhr.status, parsed ?? fallback));
    };

    xhr.onerror = () => {
      reject(new ApiError(0, '网络异常，上传失败'));
    };

    xhr.onabort = () => {
      reject(new ApiError(0, '上传已取消'));
    };

    xhr.send(file);
  });
}
