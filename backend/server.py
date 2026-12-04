#!/usr/bin/env python3
"""Authenticated personal cloud drive gateway backed by OpenList."""
import base64
import hashlib
import http.client
from http.cookies import SimpleCookie
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import json
import mimetypes
import os
from pathlib import Path
import posixpath
import re
import secrets
import threading
import time
from urllib.error import HTTPError, URLError
from urllib.parse import parse_qs, quote, unquote, urlsplit
from urllib.request import Request, urlopen
import uuid

PORT = int(os.environ.get('PORT', '18082'))
PUBLIC_ORIGIN = os.environ.get('PUBLIC_ORIGIN', 'https://drive.hmcl-helper.cn').rstrip('/')
DRIVE_CONFIG = Path(os.environ.get('DRIVE_CONFIG', '/etc/hmcl-drive-web/credentials.json'))
STATIC_DIR = Path(os.environ.get('STATIC_DIR', '/opt/hmcl-drive-web/dist'))
USERS_FILE = Path(os.environ.get('USERS_FILE', '/var/lib/hmcl-drive-web/users.json'))
SHARES_FILE = Path(os.environ.get('SHARES_FILE', '/var/lib/hmcl-drive-web/shares.json'))

COOKIE_NAME = '__Secure-drive-session'
SESSION_TTL = 7200
MAX_SESSIONS = 256
SHARE_TTL = 24 * 60 * 60
MAX_SHARES = 10000
PBKDF2_ITERATIONS = 260000
LOGIN_MIN_INTERVAL = 3.0
LOGIN_MAX_FAILS = 5
LOGIN_LOCK_SECONDS = 300.0
ATTEMPT_TTL = 600.0
MAX_JSON_BODY = 65536
MAX_DELETE_NAMES = 100
MAX_HIDDEN_ITEMS = 200
MAX_UPLOAD_BYTES = 10 * 1024 * 1024 * 1024
UPLOAD_CHUNK_SIZE = 65536
UPLOAD_CLIENT_TIMEOUT = 300
UPLOAD_UPSTREAM_TIMEOUT = 7200
API_UPSTREAM_TIMEOUT = 30
HEALTH_UPSTREAM_TIMEOUT = 5

PERMISSION_KEYS = ('download', 'upload', 'mkdir', 'rename', 'delete', 'share')
USERNAME_RE = re.compile(r'^[A-Za-z0-9_.-]{1,32}$')
UUID_RE = re.compile(r'^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$')

CLOCK = time.monotonic
WALL_CLOCK = time.time
SERVER_START_TIME = time.monotonic()
SESSIONS = {}
ATTEMPTS = {}
STATE_LOCK = threading.Lock()

MIME_TYPES = {
    '.html': 'text/html; charset=utf-8',
    '.js': 'text/javascript; charset=utf-8',
    '.mjs': 'text/javascript; charset=utf-8',
    '.css': 'text/css; charset=utf-8',
    '.json': 'application/json; charset=utf-8',
    '.svg': 'image/svg+xml',
    '.png': 'image/png',
    '.jpg': 'image/jpeg',
    '.jpeg': 'image/jpeg',
    '.gif': 'image/gif',
    '.webp': 'image/webp',
    '.ico': 'image/x-icon',
    '.woff': 'font/woff',
    '.woff2': 'font/woff2',
    '.ttf': 'font/ttf',
    '.txt': 'text/plain; charset=utf-8',
    '.map': 'application/json; charset=utf-8',
    '.webmanifest': 'application/manifest+json; charset=utf-8',
}


class Problem(Exception):
    def __init__(self, status, message):
        super().__init__(message)
        self.status = status
        self.message = message


def hash_password(plain):
    """Hash a plaintext password using PBKDF2-HMAC-SHA256 with a 16-byte random salt."""
    salt = secrets.token_bytes(16)
    digest = hashlib.pbkdf2_hmac('sha256', plain.encode('utf-8'), salt, PBKDF2_ITERATIONS)
    salt_b64 = base64.b64encode(salt).decode('ascii')
    hash_b64 = base64.b64encode(digest).decode('ascii')
    return f'pbkdf2_sha256${PBKDF2_ITERATIONS}${salt_b64}${hash_b64}'


def verify_password(plain, stored_hash):
    """Verify a plaintext password against a stored PBKDF2-HMAC-SHA256 hash."""
    if not isinstance(plain, str) or not isinstance(stored_hash, str):
        return False
    parts = stored_hash.split('$')
    if len(parts) != 4 or parts[0] != 'pbkdf2_sha256' or not parts[1].isdigit():
        return False
    iterations = int(parts[1])
    if not 1 <= iterations <= 5_000_000:
        return False
    try:
        salt = base64.b64decode(parts[2].encode('ascii'), validate=True)
        expected = base64.b64decode(parts[3].encode('ascii'), validate=True)
    except (ValueError, UnicodeError):
        return False
    actual = hashlib.pbkdf2_hmac('sha256', plain.encode('utf-8'), salt, iterations)
    return secrets.compare_digest(actual, expected)


DUMMY_PASSWORD_HASH = hash_password('dummy-password-for-constant-time-login')


def _has_control_char(value):
    return any(ord(ch) < 0x20 or 0x7F <= ord(ch) <= 0x9F for ch in value)


def validate_entry_name(name):
    """Validate a single file or folder name against traversal and control characters."""
    if not isinstance(name, str):
        raise Problem(400, '名称无效。')
    if not name or not name.strip() or len(name) > 255:
        raise Problem(400, '名称不能为空且不能超过 255 个字符。')
    if name in ('.', '..') or '/' in name or '\\' in name or _has_control_char(name):
        raise Problem(400, '名称包含非法字符。')
    return name


def _normalize_root(root, error_status=500):
    if not isinstance(root, str) or not root.startswith('/'):
        raise Problem(error_status, '用户目录配置无效。')
    if '\\' in root or _has_control_char(root):
        raise Problem(error_status, '用户目录配置无效。')
    segments = []
    for seg in root.split('/'):
        if not seg:
            continue
        if seg in ('.', '..'):
            raise Problem(error_status, '用户目录配置无效。')
        segments.append(seg)
    return '/' if not segments else '/' + '/'.join(segments)


def resolve_user_path(root, rel_path):
    """Resolve a user-supplied relative path strictly inside the user's OpenList root."""
    clean_root = _normalize_root(root)
    if not isinstance(rel_path, str):
        raise Problem(400, '路径无效。')
    if '\\' in rel_path or _has_control_char(rel_path):
        raise Problem(400, '路径包含非法字符。')
    segments = []
    for seg in rel_path.split('/'):
        if not seg:
            continue
        if seg in ('.', '..'):
            raise Problem(400, '路径不允许包含 . 或 ..。')
        segments.append(seg)
    clean_rel = '/' if not segments else '/' + '/'.join(segments)
    if clean_root == '/':
        full_path = clean_rel
    elif clean_rel == '/':
        full_path = clean_root
    else:
        full_path = clean_root + clean_rel
    normalized = posixpath.normpath(full_path)
    if clean_root == '/':
        in_jail = normalized.startswith('/')
    else:
        in_jail = normalized == clean_root or normalized.startswith(clean_root + '/')
    if not in_jail or normalized != full_path:
        raise Problem(400, '路径越界。')
    return clean_rel, full_path


def _normalize_subpath(raw_subpath):
    stripped = str(raw_subpath or '').strip('/')
    return f'/{stripped}' if stripped else ''


def _normalize_hidden(raw_hidden):
    if raw_hidden is None:
        return frozenset()
    if not isinstance(raw_hidden, list):
        raise Problem(500, '用户隐藏目录配置无效。')
    names = set()
    for item in raw_hidden:
        if not isinstance(item, str):
            raise Problem(500, '用户隐藏目录配置无效。')
        cleaned = item.strip('/')
        if cleaned:
            names.add(cleaned)
    return frozenset(names)


def _validate_hidden_list(raw_hidden):
    if raw_hidden is None:
        return []
    if not isinstance(raw_hidden, list) or len(raw_hidden) > MAX_HIDDEN_ITEMS:
        raise Problem(400, '隐藏目录列表格式无效。')
    result = []
    seen = set()
    for item in raw_hidden:
        name = validate_entry_name(item)
        if name not in seen:
            seen.add(name)
            result.append(name)
    return result


def _normalize_permissions(raw_perms, base=None, strict=False):
    defaults = (
        {key: bool(base.get(key, True)) for key in PERMISSION_KEYS}
        if isinstance(base, dict)
        else {key: True for key in PERMISSION_KEYS}
    )
    if raw_perms is None:
        return defaults
    if not isinstance(raw_perms, dict):
        if strict:
            raise Problem(400, '权限配置格式无效。')
        return defaults
    if strict:
        for key, value in raw_perms.items():
            if key not in PERMISSION_KEYS or not isinstance(value, bool):
                raise Problem(400, '权限项无效。')
    result = dict(defaults)
    for key in PERMISSION_KEYS:
        if key in raw_perms:
            result[key] = bool(raw_perms[key])
    return result


def _validate_password_input(password):
    if (
        not isinstance(password, str)
        or not 4 <= len(password) <= 128
        or _has_control_char(password)
    ):
        raise Problem(400, '密码长度需为 4–128 位且不能包含控制字符。')
    return password


def _validate_display_name(raw_value, fallback):
    if raw_value is None:
        return fallback
    if not isinstance(raw_value, str) or _has_control_char(raw_value):
        raise Problem(400, '显示名称无效。')
    cleaned = raw_value.strip()
    if not cleaned:
        return fallback
    if len(cleaned) > 64:
        raise Problem(400, '显示名称不能超过 64 个字符。')
    return cleaned


def _check_not_hidden(session, clean_rel):
    hidden = session.get('hidden')
    if not hidden or clean_rel == '/':
        return
    first_segment = clean_rel.split('/', 2)[1]
    if first_segment in hidden:
        raise Problem(404, '目标文件或文件夹不存在。')


def _require_permission(session, key):
    if not session['permissions'].get(key, False):
        raise Problem(403, '当前账号没有执行此操作的权限。')


def _require_admin(session):
    if session.get('role') != 'admin':
        raise Problem(403, '需要管理员权限。')


def _build_cookie(value, max_age):
    parts = [
        f'{COOKIE_NAME}={value}',
        'Path=/drive-api',
        'HttpOnly',
    ]
    if not PUBLIC_ORIGIN.startswith('http://'):
        parts.append('Secure')
    parts.append('SameSite=Strict')
    parts.append(f'Max-Age={max_age}')
    return '; '.join(parts)


def _save_json_atomic(path, payload, error_message):
    path.parent.mkdir(parents=True, exist_ok=True)
    tmp = path.parent / f'.{path.name}.{secrets.token_hex(8)}.tmp'
    try:
        with open(
            tmp,
            'w',
            encoding='utf-8',
            opener=lambda file_path, flags: os.open(file_path, flags, 0o600),
        ) as stream:
            json.dump(payload, stream, ensure_ascii=False, indent=2)
            stream.flush()
            os.fsync(stream.fileno())
        os.replace(tmp, path)
    except OSError:
        try:
            tmp.unlink(missing_ok=True)
        except OSError:
            pass
        raise Problem(500, error_message) from None


def _load_config():
    try:
        data = json.loads(DRIVE_CONFIG.read_text(encoding='utf-8'))
    except (OSError, ValueError):
        raise Problem(500, '服务配置读取失败。') from None
    if not isinstance(data, dict):
        raise Problem(500, '服务配置格式无效。')
    return data


def _openlist_context_from_config(config=None):
    cfg = _load_config() if config is None else config
    openlist_url = cfg.get('openlistUrl')
    openlist_token = cfg.get('openlistToken')
    if (
        not isinstance(openlist_url, str)
        or not openlist_url
        or not isinstance(openlist_token, str)
        or not openlist_token
    ):
        raise Problem(500, '存储服务配置不完整。')
    return {
        'openlist_url': openlist_url.rstrip('/'),
        'openlist_subpath': _normalize_subpath(cfg.get('openlistSubpath', '/admin')),
        'openlist_token': openlist_token,
    }


def _seed_users_from_config_locked():
    try:
        config = _load_config()
    except Problem:
        return {}
    raw_seed = config.get('seedUsers')
    if not isinstance(raw_seed, dict) or not raw_seed:
        return {}
    now_epoch = int(WALL_CLOCK())
    seeded = {}
    for uname, info in raw_seed.items():
        if not isinstance(uname, str) or not USERNAME_RE.fullmatch(uname):
            continue
        if not isinstance(info, dict):
            continue
        pw_hash = info.get('passwordHash')
        if not isinstance(pw_hash, str) or not pw_hash.startswith('pbkdf2_sha256$'):
            plain = info.get('password')
            if not isinstance(plain, str) or not plain:
                continue
            pw_hash = hash_password(plain)
        try:
            root = _normalize_root(info.get('root', '/'))
        except Problem:
            continue
        raw_hidden = info.get('hidden')
        hidden = (
            [
                str(item).strip('/')
                for item in raw_hidden
                if isinstance(item, str) and item.strip('/')
            ]
            if isinstance(raw_hidden, list)
            else []
        )
        seeded[uname] = {
            'displayName': str(info.get('displayName') or uname).strip() or uname,
            'passwordHash': pw_hash,
            'role': 'admin' if info.get('role') == 'admin' else 'user',
            'enabled': bool(info.get('enabled', True)),
            'root': root,
            'hidden': hidden,
            'permissions': _normalize_permissions(info.get('permissions')),
            'createdAt': now_epoch,
            'updatedAt': now_epoch,
            'lastLoginAt': None,
        }
    if seeded:
        _save_json_atomic(USERS_FILE, seeded, '初始化用户数据失败。')
    return seeded


def _load_users_locked():
    if not USERS_FILE.exists():
        return _seed_users_from_config_locked()
    try:
        raw = json.loads(USERS_FILE.read_text(encoding='utf-8'))
    except (OSError, ValueError):
        raise Problem(500, '用户数据读取失败。') from None
    if not isinstance(raw, dict):
        raise Problem(500, '用户数据格式无效。')
    users = {}
    for uname, entry in raw.items():
        if isinstance(uname, str) and isinstance(entry, dict):
            users[uname] = entry
    return users


def _sanitize_user(username, record):
    raw_hidden = record.get('hidden')
    hidden_list = (
        [str(item) for item in raw_hidden if isinstance(item, str)]
        if isinstance(raw_hidden, list)
        else []
    )
    last_login = record.get('lastLoginAt')
    return {
        'username': username,
        'displayName': str(record.get('displayName') or username),
        'role': 'admin' if record.get('role') == 'admin' else 'user',
        'enabled': bool(record.get('enabled', True)),
        'root': _normalize_root(record.get('root', '/')),
        'hidden': hidden_list,
        'permissions': _normalize_permissions(record.get('permissions')),
        'createdAt': int(record.get('createdAt') or 0),
        'updatedAt': int(record.get('updatedAt') or 0),
        'lastLoginAt': int(last_login) if isinstance(last_login, (int, float)) else None,
    }


def _load_active_shares_locked(now_epoch):
    if not SHARES_FILE.exists():
        return {}
    try:
        raw = json.loads(SHARES_FILE.read_text(encoding='utf-8'))
    except (OSError, ValueError):
        return {}
    if not isinstance(raw, dict):
        return {}
    active = {}
    for share_id, entry in raw.items():
        if not isinstance(share_id, str) or not UUID_RE.fullmatch(share_id):
            continue
        if not isinstance(entry, dict):
            continue
        expires_at = entry.get('expiresAt')
        if isinstance(expires_at, (int, float)) and expires_at > now_epoch:
            active[share_id] = entry
    return active


def _create_share(target_full, name, is_dir, username):
    now_epoch = int(WALL_CLOCK())
    expires_at = now_epoch + SHARE_TTL
    share_id = str(uuid.uuid4())
    record = {
        'targetPath': target_full,
        'name': name,
        'isDir': bool(is_dir),
        'createdBy': username,
        'createdAt': now_epoch,
        'expiresAt': expires_at,
    }
    with STATE_LOCK:
        shares = _load_active_shares_locked(now_epoch)
        if len(shares) >= MAX_SHARES:
            raise Problem(503, '当前有效分享过多，请稍后重试。')
        shares[share_id] = record
        _save_json_atomic(SHARES_FILE, shares, '保存分享记录失败。')
    return share_id, expires_at


def _get_active_share(share_id):
    if not isinstance(share_id, str) or not UUID_RE.fullmatch(share_id):
        raise Problem(404, '分享链接不存在或已过期。')
    now_ts = WALL_CLOCK()
    with STATE_LOCK:
        shares = _load_active_shares_locked(now_ts)
        entry = shares.get(share_id)
    if not entry:
        raise Problem(404, '分享链接不存在或已过期。')
    return dict(entry)


def _parse_refresh_param(query):
    raw_refresh = query.get('refresh', ['0'])[0].strip().lower()
    if raw_refresh in ('', '0', 'false'):
        return False
    if raw_refresh in ('1', 'true'):
        return True
    raise Problem(400, '刷新参数无效。')


def _format_list_items(data, filter_hidden=None):
    entries = (data or {}).get('content') or []
    items = []
    for entry in entries:
        if not isinstance(entry, dict):
            continue
        name = str(entry.get('name', ''))
        if filter_hidden and name in filter_hidden:
            continue
        items.append(
            {
                'name': name,
                'isDir': bool(entry.get('is_dir', False)),
                'size': int(entry.get('size', 0) or 0),
                'modified': str(entry.get('modified', '') or ''),
            }
        )
    items.sort(key=lambda item: (not item['isDir'], item['name'].lower(), item['name']))
    return items


def _check_openlist_payload(payload):
    if not isinstance(payload, dict):
        raise Problem(502, '存储服务响应格式无效。')
    code = payload.get('code')
    if code == 200:
        return payload.get('data')
    message = str(payload.get('message') or '').lower()
    if code in (401, 403):
        raise Problem(502, '存储服务鉴权失败，请联系管理员。')
    if code == 404 or 'object not found' in message or 'not found' in message:
        raise Problem(404, '目标文件或文件夹不存在。')
    if code == 409 or 'already exists' in message or 'file exists' in message:
        raise Problem(409, '同名文件或文件夹已存在。')
    raise Problem(502, '存储服务返回错误，请稍后重试。')


def _openlist_json(session, endpoint, body):
    base = session['openlist_url'].rstrip('/') + session['openlist_subpath']
    url = f"{base}/api/{endpoint.lstrip('/')}"
    request = Request(
        url,
        data=json.dumps(body, ensure_ascii=False).encode('utf-8'),
        headers={
            'Authorization': session['openlist_token'],
            'Content-Type': 'application/json',
        },
        method='POST',
    )
    try:
        with urlopen(request, timeout=API_UPSTREAM_TIMEOUT) as response:
            raw = response.read(4 * 1024 * 1024)
        payload = json.loads(raw.decode('utf-8'))
    except HTTPError as error:
        code = error.code
        error.close()
        if code in (401, 403):
            raise Problem(502, '存储服务鉴权失败，请联系管理员。') from None
        raise Problem(502, '存储服务暂时不可用，请稍后重试。') from None
    except (URLError, TimeoutError, OSError, ValueError):
        raise Problem(502, '无法连接存储服务，请稍后重试。') from None
    return _check_openlist_payload(payload)


def _check_openlist_health(upstream):
    base = upstream['openlist_url'].rstrip('/') + upstream['openlist_subpath']
    ping_ok = False
    try:
        req = Request(f'{base}/ping', method='GET')
        with urlopen(req, timeout=HEALTH_UPSTREAM_TIMEOUT) as resp:
            body = resp.read(256).decode('utf-8', errors='replace').strip().lower()
            ping_ok = resp.status == 200 and body == 'pong'
    except HTTPError as error:
        error.close()
        ping_ok = False
    except (URLError, TimeoutError, OSError):
        ping_ok = False

    storages = []
    try:
        req = Request(
            f'{base}/api/admin/storage/list',
            headers={'Authorization': upstream['openlist_token']},
            method='GET',
        )
        with urlopen(req, timeout=HEALTH_UPSTREAM_TIMEOUT) as resp:
            payload = json.loads(resp.read(1024 * 1024).decode('utf-8'))
        if isinstance(payload, dict) and payload.get('code') == 200:
            data = payload.get('data')
            entries = (
                data.get('content')
                if isinstance(data, dict)
                else (data if isinstance(data, list) else [])
            )
            if isinstance(entries, list):
                for entry in entries:
                    if not isinstance(entry, dict):
                        continue
                    storages.append(
                        {
                            'mountPath': str(
                                entry.get('mount_path') or entry.get('mountPath') or ''
                            ),
                            'driver': str(entry.get('driver') or ''),
                            'status': str(entry.get('status') or ''),
                        }
                    )
    except HTTPError as error:
        error.close()
        storages = []
    except (URLError, TimeoutError, OSError, ValueError):
        storages = []

    return ping_ok, storages


def _validate_download_url(raw_url):
    if not isinstance(raw_url, str) or not raw_url or _has_control_char(raw_url):
        raise Problem(502, '无法获取有效的下载地址。')
    parsed = urlsplit(raw_url)
    if parsed.scheme.lower() not in ('http', 'https') or not parsed.netloc:
        raise Problem(502, '无法获取有效的下载地址。')
    return raw_url


def _is_share_page_route(raw_path):
    decoded = unquote(raw_path)
    if not decoded.startswith('/share/'):
        return False
    if '\\' in decoded or _has_control_char(decoded):
        raise Problem(400, '请求路径无效。')
    tail = decoded[len('/share/'):]
    if tail.endswith('/'):
        tail = tail[:-1]
    if not tail:
        return False
    segments = tail.split('/')
    if any(seg in ('.', '..') for seg in segments):
        raise Problem(400, '请求路径无效。')
    return len(segments) == 1


def _resolve_static_file(raw_path):
    decoded = unquote(raw_path)
    if '\\' in decoded or _has_control_char(decoded):
        raise Problem(400, '请求路径无效。')
    if decoded in ('', '/', '/index.html'):
        parts = ['index.html']
    else:
        parts = []
        for seg in decoded.split('/'):
            if not seg:
                continue
            if seg in ('.', '..'):
                raise Problem(400, '请求路径无效。')
            parts.append(seg)
    try:
        static_root = STATIC_DIR.resolve(strict=True)
    except OSError:
        return None
    target = (static_root / Path(*parts)).resolve()
    if not target.is_relative_to(static_root):
        raise Problem(403, '禁止访问该路径。')
    if not target.is_file():
        return None
    return target


def _guess_mime(path):
    suffix = path.suffix.lower()
    if suffix in MIME_TYPES:
        return MIME_TYPES[suffix]
    guessed, _ = mimetypes.guess_type(path.name)
    return guessed or 'application/octet-stream'


class DriveHTTPServer(ThreadingHTTPServer):
    daemon_threads = True


class Handler(BaseHTTPRequestHandler):
    server_version = 'DriveGateway'

    def setup(self):
        super().setup()
        self.connection.settimeout(20)

    def log_message(self, format, *args):
        # Never log credentials, cookies, tokens, query params or signed download URLs.
        pass

    def _client_ip(self):
        forwarded = self.headers.get('X-Forwarded-For', '')
        if forwarded:
            first = forwarded.split(',')[0].strip()
            if first:
                return first
        return self.client_address[0]

    def _check_origin(self):
        if self.headers.get('Origin') != PUBLIC_ORIGIN:
            raise Problem(403, '请求来源无效，请从网盘页面操作。')

    def _read_cookie_token(self):
        cookie = SimpleCookie()
        try:
            cookie.load(self.headers.get('Cookie', ''))
            return cookie[COOKIE_NAME].value
        except (KeyError, ValueError):
            return None

    def _require_session(self):
        token = self._read_cookie_token()
        if not token:
            raise Problem(401, '请先登录。')
        now = CLOCK()
        with STATE_LOCK:
            sess = SESSIONS.get(token)
            if not sess or sess['expires'] < now:
                SESSIONS.pop(token, None)
                raise Problem(401, '登录已过期，请重新登录。')
            username = sess['username']
            users = _load_users_locked()
            record = users.get(username)
            if not isinstance(record, dict) or not record.get('enabled', True):
                SESSIONS.pop(token, None)
                raise Problem(401, '登录状态已失效，请重新登录。')
            sess['expires'] = now + SESSION_TTL
            user_copy = dict(record)

        upstream = _openlist_context_from_config()
        snapshot = {
            'username': username,
            'displayName': str(user_copy.get('displayName') or username),
            'role': 'admin' if user_copy.get('role') == 'admin' else 'user',
            'root': _normalize_root(user_copy.get('root', '/')),
            'hidden': _normalize_hidden(user_copy.get('hidden')),
            'permissions': _normalize_permissions(user_copy.get('permissions')),
            'openlist_url': upstream['openlist_url'],
            'openlist_subpath': upstream['openlist_subpath'],
            'openlist_token': upstream['openlist_token'],
        }
        return token, snapshot

    def _read_json_body(self):
        content_type = self.headers.get('Content-Type', '').split(';', 1)[0].strip().lower()
        if content_type != 'application/json':
            raise Problem(400, '请求格式应为 JSON。')
        raw_len = self.headers.get('Content-Length', '')
        if not raw_len.isdigit():
            raise Problem(400, '请求长度无效。')
        length = int(raw_len)
        if not 0 < length <= MAX_JSON_BODY:
            raise Problem(400, '请求内容大小无效。')
        try:
            data = json.loads(self.rfile.read(length).decode('utf-8'))
        except (ValueError, UnicodeError):
            raise Problem(400, '请求内容无效。') from None
        if not isinstance(data, dict):
            raise Problem(400, '请求内容格式无效。')
        return data

    def _send(
        self,
        status,
        data,
        content_type='application/json; charset=utf-8',
        headers=None,
        cache_control='no-store',
        send_body=True,
    ):
        body = (
            json.dumps(data, ensure_ascii=False).encode('utf-8')
            if isinstance(data, dict)
            else data
        )
        self.send_response(status)
        self.send_header('Content-Type', content_type)
        self.send_header('Content-Length', str(len(body)))
        self.send_header('Cache-Control', cache_control)
        self.send_header('X-Content-Type-Options', 'nosniff')
        self.send_header('X-Frame-Options', 'DENY')
        self.send_header('Referrer-Policy', 'no-referrer')
        for key, value in (headers or {}).items():
            self.send_header(key, value)
        self.end_headers()
        if send_body and self.command != 'HEAD' and body:
            self.wfile.write(body)

    def _send_redirect(self, raw_url):
        self.send_response(302)
        self.send_header('Location', raw_url)
        self.send_header('Cache-Control', 'no-store')
        self.send_header('Referrer-Policy', 'no-referrer')
        self.send_header('X-Content-Type-Options', 'nosniff')
        self.send_header('X-Frame-Options', 'DENY')
        self.send_header('Content-Length', '0')
        self.end_headers()

    def _handle_login(self, data):
        raw_username = data.get('username')
        raw_password = data.get('password', '')
        if not isinstance(raw_username, str) or not isinstance(raw_password, str):
            raise Problem(400, '请输入账号和密码。')
        username = raw_username.strip()
        if not 1 <= len(username) <= 64 or len(raw_password) > 1024:
            raise Problem(400, '请输入账号和密码。')

        address = self._client_ip()
        now = CLOCK()
        with STATE_LOCK:
            expired = [
                key
                for key, value in ATTEMPTS.items()
                if value['last'] is not None
                and value['last'] < now - ATTEMPT_TTL
                and value['until'] <= now
            ]
            for key in expired:
                ATTEMPTS.pop(key, None)
            attempt = ATTEMPTS.setdefault(address, {'last': None, 'fails': 0, 'until': 0.0})
            interval_wait = (
                attempt['last'] + LOGIN_MIN_INTERVAL - now
                if attempt['last'] is not None
                else 0.0
            )
            wait = max(attempt['until'] - now, interval_wait)
            if wait > 0:
                raise Problem(429, f'请在 {int(wait) + 1} 秒后重试。')
            if attempt['until'] and attempt['until'] <= now:
                attempt['fails'] = 0
                attempt['until'] = 0.0
            attempt['last'] = now

        config = _load_config()
        openlist_subpath = _normalize_subpath(config.get('openlistSubpath', '/admin'))
        redirect_key = str(config.get('openlistRedirectKey') or 'openlist')
        if (
            redirect_key
            and secrets.compare_digest(username, redirect_key)
            and (raw_password == '' or secrets.compare_digest(raw_password, redirect_key))
        ):
            with STATE_LOCK:
                attempt['fails'] = 0
                attempt['until'] = 0.0
            self._send(200, {'redirect': openlist_subpath or '/admin'})
            return

        if not raw_password:
            raise Problem(400, '请输入账号和密码。')

        with STATE_LOCK:
            users = _load_users_locked()
            matched_name = None
            matched_record = None
            for key, rec in users.items():
                if secrets.compare_digest(username, key):
                    matched_name = key
                    matched_record = dict(rec)

        stored_hash = matched_record.get('passwordHash') if matched_record is not None else None
        if isinstance(stored_hash, str):
            password_ok = verify_password(raw_password, stored_hash)
        else:
            verify_password(raw_password, DUMMY_PASSWORD_HASH)
            password_ok = False

        if matched_record is None or not password_ok:
            with STATE_LOCK:
                attempt['fails'] += 1
                if attempt['fails'] >= LOGIN_MAX_FAILS:
                    attempt['until'] = now + LOGIN_LOCK_SECONDS
                    raise Problem(
                        429,
                        f'登录失败次数过多，请在 {int(LOGIN_LOCK_SECONDS)} 秒后重试。',
                    )
            raise Problem(401, '账号或密码不正确。')

        if not matched_record.get('enabled', True):
            with STATE_LOCK:
                attempt['fails'] = 0
                attempt['until'] = 0.0
            raise Problem(403, '该账号已被停用，请联系管理员。')

        _openlist_context_from_config(config)
        now_epoch = int(WALL_CLOCK())
        session_token = secrets.token_urlsafe(32)
        with STATE_LOCK:
            users = _load_users_locked()
            live_record = users.get(matched_name)
            if not isinstance(live_record, dict) or not live_record.get('enabled', True):
                raise Problem(403, '该账号已被停用，请联系管理员。')
            live_record['lastLoginAt'] = now_epoch
            _save_json_atomic(USERS_FILE, users, '更新登录记录失败。')
            sanitized = _sanitize_user(matched_name, live_record)

            stale = [key for key, value in SESSIONS.items() if value['expires'] < now]
            for key in stale:
                SESSIONS.pop(key, None)
            if len(SESSIONS) >= MAX_SESSIONS:
                raise Problem(503, '当前会话过多，请稍后重试。')
            SESSIONS[session_token] = {'username': matched_name, 'expires': now + SESSION_TTL}
            attempt['fails'] = 0
            attempt['until'] = 0.0

        self._send(
            200,
            {
                'username': sanitized['username'],
                'displayName': sanitized['displayName'],
                'role': sanitized['role'],
                'permissions': sanitized['permissions'],
            },
            headers={'Set-Cookie': _build_cookie(session_token, SESSION_TTL)},
        )

    def _handle_logout(self):
        raw_len = self.headers.get('Content-Length', '')
        if raw_len.isdigit():
            length = int(raw_len)
            if 0 < length <= MAX_JSON_BODY:
                self.rfile.read(length)
        token = self._read_cookie_token()
        if token:
            with STATE_LOCK:
                SESSIONS.pop(token, None)
        self._send(
            200,
            {'ok': True},
            headers={'Set-Cookie': _build_cookie('', 0)},
        )

    def _handle_list(self, session, query):
        raw_path = query.get('path', ['/'])[0]
        refresh = _parse_refresh_param(query)
        clean_rel, full_path = resolve_user_path(session['root'], raw_path)
        _check_not_hidden(session, clean_rel)
        data = _openlist_json(
            session,
            'fs/list',
            {'path': full_path, 'refresh': refresh, 'page': 1, 'per_page': 0},
        )
        hidden = session.get('hidden') if clean_rel == '/' else None
        items = _format_list_items(data, filter_hidden=hidden)
        self._send(200, {'path': clean_rel, 'items': items})

    def _handle_download(self, session, query):
        _require_permission(session, 'download')
        raw_path = query.get('path', [''])[0]
        clean_rel, full_path = resolve_user_path(session['root'], raw_path)
        if clean_rel == '/':
            raise Problem(400, '不能直接下载根目录。')
        _check_not_hidden(session, clean_rel)
        data = _openlist_json(session, 'fs/get', {'path': full_path})
        if not isinstance(data, dict):
            raise Problem(502, '存储服务响应无效。')
        if data.get('is_dir'):
            raise Problem(400, '不能直接下载文件夹。')
        self._send_redirect(_validate_download_url(data.get('raw_url')))

    def _handle_mkdir(self, session, data):
        _require_permission(session, 'mkdir')
        raw_path = data.get('path', '/')
        clean_rel, _ = resolve_user_path(session['root'], raw_path)
        _check_not_hidden(session, clean_rel)
        entry_name = validate_entry_name(data.get('name'))
        target_rel = f'/{entry_name}' if clean_rel == '/' else f'{clean_rel}/{entry_name}'
        _check_not_hidden(session, target_rel)
        _, target_full = resolve_user_path(session['root'], target_rel)
        _openlist_json(session, 'fs/mkdir', {'path': target_full})
        self._send(201, {'ok': True})

    def _handle_delete(self, session, data):
        _require_permission(session, 'delete')
        raw_path = data.get('path', '/')
        clean_rel, dir_full = resolve_user_path(session['root'], raw_path)
        _check_not_hidden(session, clean_rel)
        raw_names = data.get('names')
        if not isinstance(raw_names, list) or not 1 <= len(raw_names) <= MAX_DELETE_NAMES:
            raise Problem(400, f'每次最多删除 1–{MAX_DELETE_NAMES} 个项目。')
        names = [validate_entry_name(item) for item in raw_names]
        hidden = session.get('hidden') or frozenset()
        if clean_rel == '/' and any(name in hidden for name in names):
            raise Problem(404, '目标文件或文件夹不存在。')
        _openlist_json(session, 'fs/remove', {'dir': dir_full, 'names': names})
        self._send(200, {'ok': True})

    def _handle_rename(self, session, data):
        _require_permission(session, 'rename')
        clean_dir, _ = resolve_user_path(session['root'], data.get('path', '/'))
        _check_not_hidden(session, clean_dir)
        old_name = validate_entry_name(data.get('name'))
        new_name = validate_entry_name(data.get('newName'))
        old_rel = f'/{old_name}' if clean_dir == '/' else f'{clean_dir}/{old_name}'
        new_rel = f'/{new_name}' if clean_dir == '/' else f'{clean_dir}/{new_name}'
        _check_not_hidden(session, old_rel)
        _check_not_hidden(session, new_rel)
        _, old_full = resolve_user_path(session['root'], old_rel)
        resolve_user_path(session['root'], new_rel)
        if old_name == new_name:
            self._send(200, {'ok': True})
            return
        _openlist_json(session, 'fs/rename', {'path': old_full, 'name': new_name})
        self._send(200, {'ok': True})

    def _handle_share(self, session, data):
        _require_permission(session, 'share')
        clean_dir, _ = resolve_user_path(session['root'], data.get('path', '/'))
        _check_not_hidden(session, clean_dir)
        entry_name = validate_entry_name(data.get('name'))
        item_rel = f'/{entry_name}' if clean_dir == '/' else f'{clean_dir}/{entry_name}'
        _check_not_hidden(session, item_rel)
        _, target_full = resolve_user_path(session['root'], item_rel)
        info = _openlist_json(session, 'fs/get', {'path': target_full})
        if not isinstance(info, dict):
            raise Problem(502, '存储服务响应无效。')
        is_dir = bool(info.get('is_dir', False))
        item_name = str(info.get('name') or entry_name)
        share_id, expires_at = _create_share(target_full, item_name, is_dir, session['username'])
        self._send(
            201,
            {
                'id': share_id,
                'url': f'{PUBLIC_ORIGIN}/share/{share_id}',
                'expiresAt': expires_at,
            },
        )

    def _handle_public_share_info(self, share_id, query):
        share = _get_active_share(share_id)
        upstream = _openlist_context_from_config()
        if not share.get('isDir'):
            info = _openlist_json(upstream, 'fs/get', {'path': share['targetPath']})
            if not isinstance(info, dict) or info.get('is_dir'):
                raise Problem(404, '分享链接不存在或已过期。')
            self._send(
                200,
                {
                    'id': share_id,
                    'name': str(info.get('name') or share['name']),
                    'isDir': False,
                    'size': int(info.get('size', 0) or 0),
                    'modified': str(info.get('modified', '') or ''),
                    'expiresAt': int(share['expiresAt']),
                },
            )
            return

        raw_path = query.get('path', ['/'])[0]
        refresh = _parse_refresh_param(query)
        clean_rel, full_path = resolve_user_path(share['targetPath'], raw_path)
        data = _openlist_json(
            upstream,
            'fs/list',
            {'path': full_path, 'refresh': refresh, 'page': 1, 'per_page': 0},
        )
        items = _format_list_items(data)
        self._send(
            200,
            {
                'id': share_id,
                'name': str(share['name']),
                'isDir': True,
                'path': clean_rel,
                'items': items,
                'expiresAt': int(share['expiresAt']),
            },
        )

    def _handle_public_share_download(self, share_id, query):
        share = _get_active_share(share_id)
        upstream = _openlist_context_from_config()
        if not share.get('isDir'):
            full_path = share['targetPath']
        else:
            raw_path = query.get('path', [''])[0]
            clean_rel, full_path = resolve_user_path(share['targetPath'], raw_path)
            if clean_rel == '/':
                raise Problem(400, '不能直接下载文件夹。')
        info = _openlist_json(upstream, 'fs/get', {'path': full_path})
        if not isinstance(info, dict):
            raise Problem(502, '存储服务响应无效。')
        if info.get('is_dir'):
            raise Problem(400, '不能直接下载文件夹。')
        self._send_redirect(_validate_download_url(info.get('raw_url')))

    def _handle_admin_overview(self, session):
        now_mono = CLOCK()
        now_wall = WALL_CLOCK()
        with STATE_LOCK:
            users = _load_users_locked()
            total_users = len(users)
            enabled_users = sum(1 for u in users.values() if u.get('enabled', True))
            admin_users = sum(1 for u in users.values() if u.get('role') == 'admin')
            active_sessions = sum(1 for s in SESSIONS.values() if s['expires'] >= now_mono)
            active_shares = len(_load_active_shares_locked(now_wall))

        ping_ok, storages = _check_openlist_health(session)
        uptime_seconds = max(0, int(now_mono - SERVER_START_TIME))
        self._send(
            200,
            {
                'users': {
                    'total': total_users,
                    'enabled': enabled_users,
                    'admins': admin_users,
                },
                'sessions': {'active': active_sessions},
                'shares': {'active': active_shares},
                'openlist': {
                    'ok': ping_ok,
                    'subpath': session['openlist_subpath'] or '/admin',
                    'storages': storages,
                },
                'system': {
                    'uptimeSeconds': uptime_seconds,
                    'shareTtlSeconds': SHARE_TTL,
                    'maxUploadBytes': MAX_UPLOAD_BYTES,
                },
            },
        )

    def _handle_admin_users_list(self):
        with STATE_LOCK:
            users = _load_users_locked()
            result = [_sanitize_user(uname, rec) for uname, rec in users.items()]
        result.sort(key=lambda item: (item['role'] != 'admin', item['username'].lower()))
        self._send(200, {'users': result})

    def _handle_admin_users_create(self, data):
        username = data.get('username')
        if not isinstance(username, str) or not USERNAME_RE.fullmatch(username):
            raise Problem(400, '用户名仅限 1–32 位字母、数字、下划线、点或横线。')
        config = _load_config()
        redirect_key = str(config.get('openlistRedirectKey') or 'openlist')
        if username.lower() == redirect_key.lower():
            raise Problem(400, '该用户名已被系统保留。')
        password = _validate_password_input(data.get('password'))
        display_name = _validate_display_name(data.get('displayName'), username)
        role = data.get('role', 'user')
        if role not in ('admin', 'user'):
            raise Problem(400, '角色无效。')
        enabled = data.get('enabled', True)
        if not isinstance(enabled, bool):
            raise Problem(400, '启用状态无效。')
        root = _normalize_root(data.get('root', '/'), error_status=400)
        hidden = _validate_hidden_list(data.get('hidden'))
        permissions = _normalize_permissions(data.get('permissions'), strict=True)

        pw_hash = hash_password(password)
        now_epoch = int(WALL_CLOCK())
        record = {
            'displayName': display_name,
            'passwordHash': pw_hash,
            'role': role,
            'enabled': enabled,
            'root': root,
            'hidden': hidden,
            'permissions': permissions,
            'createdAt': now_epoch,
            'updatedAt': now_epoch,
            'lastLoginAt': None,
        }
        with STATE_LOCK:
            users = _load_users_locked()
            if username in users:
                raise Problem(409, '用户名已存在。')
            users[username] = record
            _save_json_atomic(USERS_FILE, users, '保存用户数据失败。')
            sanitized = _sanitize_user(username, record)
        self._send(201, {'user': sanitized})

    def _handle_admin_users_update(self, session, data):
        username = data.get('username')
        if not isinstance(username, str) or not username:
            raise Problem(400, '用户名无效。')

        new_role = None
        if 'role' in data:
            if data['role'] not in ('admin', 'user'):
                raise Problem(400, '角色无效。')
            new_role = data['role']
        new_enabled = None
        if 'enabled' in data:
            if not isinstance(data['enabled'], bool):
                raise Problem(400, '启用状态无效。')
            new_enabled = data['enabled']
        new_root = None
        if 'root' in data:
            new_root = _normalize_root(data['root'], error_status=400)
        new_hidden = None
        if 'hidden' in data:
            new_hidden = _validate_hidden_list(data['hidden'])

        with STATE_LOCK:
            users = _load_users_locked()
            existing = users.get(username)
            if not isinstance(existing, dict):
                raise Problem(404, '用户不存在。')
            updated = dict(existing)
            if 'displayName' in data:
                updated['displayName'] = _validate_display_name(data['displayName'], username)
            if new_role is not None:
                updated['role'] = new_role
            if new_enabled is not None:
                updated['enabled'] = new_enabled
            if new_root is not None:
                updated['root'] = new_root
            if new_hidden is not None:
                updated['hidden'] = new_hidden
            if 'permissions' in data:
                updated['permissions'] = _normalize_permissions(
                    data['permissions'],
                    base=existing.get('permissions'),
                    strict=True,
                )

            if username == session['username'] and (
                not updated.get('enabled', True) or updated.get('role') != 'admin'
            ):
                raise Problem(400, '不能停用或降级当前登录的管理员账号。')

            enabled_admins = sum(
                1
                for key, rec in users.items()
                if (updated if key == username else rec).get('role') == 'admin'
                and (updated if key == username else rec).get('enabled', True)
            )
            if enabled_admins < 1:
                raise Problem(400, '系统至少需要保留一个启用的管理员账号。')

            updated['updatedAt'] = int(WALL_CLOCK())
            users[username] = updated
            _save_json_atomic(USERS_FILE, users, '更新用户数据失败。')
            if not updated.get('enabled', True):
                stale_tokens = [
                    tok for tok, sess in SESSIONS.items() if sess['username'] == username
                ]
                for tok in stale_tokens:
                    SESSIONS.pop(tok, None)
            sanitized = _sanitize_user(username, updated)
        self._send(200, {'user': sanitized})

    def _handle_admin_users_password(self, session_token, session, data):
        username = data.get('username')
        if not isinstance(username, str) or not username:
            raise Problem(400, '用户名无效。')
        password = _validate_password_input(data.get('password'))
        pw_hash = hash_password(password)

        with STATE_LOCK:
            users = _load_users_locked()
            if username not in users:
                raise Problem(404, '用户不存在。')
            users[username]['passwordHash'] = pw_hash
            users[username]['updatedAt'] = int(WALL_CLOCK())
            _save_json_atomic(USERS_FILE, users, '更新密码失败。')
            to_remove = [
                tok
                for tok, sess in SESSIONS.items()
                if sess['username'] == username
                and not (username == session['username'] and tok == session_token)
            ]
            for tok in to_remove:
                SESSIONS.pop(tok, None)
        self._send(200, {'ok': True})

    def _handle_admin_users_delete(self, session, data):
        username = data.get('username')
        if not isinstance(username, str) or not username:
            raise Problem(400, '用户名无效。')
        if username == session['username']:
            raise Problem(400, '不能删除当前登录的管理员账号。')

        with STATE_LOCK:
            users = _load_users_locked()
            if username not in users:
                raise Problem(404, '用户不存在。')
            remaining_admins = sum(
                1
                for key, rec in users.items()
                if key != username
                and rec.get('role') == 'admin'
                and rec.get('enabled', True)
            )
            if remaining_admins < 1:
                raise Problem(400, '系统至少需要保留一个启用的管理员账号。')
            users.pop(username)
            _save_json_atomic(USERS_FILE, users, '删除用户失败。')
            stale_tokens = [
                tok for tok, sess in SESSIONS.items() if sess['username'] == username
            ]
            for tok in stale_tokens:
                SESSIONS.pop(tok, None)
        self._send(200, {'ok': True})

    def _handle_admin_shares_list(self):
        with STATE_LOCK:
            shares = _load_active_shares_locked(WALL_CLOCK())
        items = [
            {
                'id': sid,
                'url': f'{PUBLIC_ORIGIN}/share/{sid}',
                'name': str(entry.get('name', '')),
                'targetPath': str(entry.get('targetPath', '')),
                'isDir': bool(entry.get('isDir', False)),
                'createdBy': str(entry.get('createdBy', '')),
                'createdAt': int(entry.get('createdAt') or 0),
                'expiresAt': int(entry.get('expiresAt') or 0),
            }
            for sid, entry in shares.items()
        ]
        items.sort(key=lambda item: item['createdAt'], reverse=True)
        self._send(200, {'shares': items})

    def _handle_admin_shares_revoke(self, data):
        share_id = data.get('id')
        if not isinstance(share_id, str) or not UUID_RE.fullmatch(share_id):
            raise Problem(400, '分享编号无效。')
        with STATE_LOCK:
            shares = _load_active_shares_locked(WALL_CLOCK())
            if share_id not in shares:
                raise Problem(404, '分享链接不存在或已过期。')
            shares.pop(share_id)
            _save_json_atomic(SHARES_FILE, shares, '撤销分享失败。')
        self._send(200, {'ok': True})

    def _handle_upload(self, session_token, session, query):
        _require_permission(session, 'upload')
        raw_path = query.get('path', [''])[0]
        clean_rel, full_path = resolve_user_path(session['root'], raw_path)
        if clean_rel == '/':
            raise Problem(400, '缺少上传文件路径。')
        validate_entry_name(clean_rel.rsplit('/', 1)[-1])
        _check_not_hidden(session, clean_rel)

        raw_len = self.headers.get('Content-Length', '').strip()
        if not raw_len.isdigit():
            raise Problem(400, '缺少有效的 Content-Length。')
        content_length = int(raw_len)
        if content_length > MAX_UPLOAD_BYTES:
            raise Problem(413, '上传文件超过大小限制。')

        parsed = urlsplit(session['openlist_url'])
        scheme = parsed.scheme.lower()
        if scheme not in ('http', 'https') or not parsed.hostname:
            raise Problem(502, '存储服务地址配置无效。')
        port = parsed.port or (443 if scheme == 'https' else 80)
        conn_cls = (
            http.client.HTTPSConnection
            if scheme == 'https'
            else http.client.HTTPConnection
        )
        base_path = parsed.path.rstrip('/') + session['openlist_subpath']
        upload_endpoint = f'{base_path}/api/fs/put'

        self.connection.settimeout(UPLOAD_CLIENT_TIMEOUT)
        conn = conn_cls(parsed.hostname, port, timeout=UPLOAD_UPSTREAM_TIMEOUT)
        try:
            conn.putrequest('PUT', upload_endpoint)
            conn.putheader('Authorization', session['openlist_token'])
            conn.putheader('File-Path', quote(full_path))
            conn.putheader('As-Task', 'false')
            conn.putheader('Content-Length', str(content_length))
            conn.putheader('Content-Type', 'application/octet-stream')
            conn.endheaders()

            remaining = content_length
            while remaining > 0:
                chunk = self.rfile.read(min(UPLOAD_CHUNK_SIZE, remaining))
                if not chunk:
                    raise Problem(400, '上传连接提前中断。')
                conn.send(chunk)
                remaining -= len(chunk)

            response = conn.getresponse()
            raw_resp = response.read(65536)
        except Problem:
            raise
        except (http.client.HTTPException, TimeoutError, OSError):
            raise Problem(502, '文件上传失败，请稍后重试。') from None
        finally:
            conn.close()

        if response.status in (401, 403):
            raise Problem(502, '存储服务鉴权失败，请联系管理员。')
        if response.status != 200:
            raise Problem(502, '文件上传失败，存储服务返回错误。')
        try:
            payload = json.loads(raw_resp.decode('utf-8'))
        except (ValueError, UnicodeError):
            raise Problem(502, '存储服务响应格式无效。') from None
        _check_openlist_payload(payload)

        with STATE_LOCK:
            active = SESSIONS.get(session_token)
            if active is not None:
                active['expires'] = CLOCK() + SESSION_TTL

        self._send(201, {'ok': True})

    def _serve_static(self, url_path, send_body=True):
        target = _resolve_static_file(url_path)
        if target is None:
            raise Problem(404, '页面不存在。')
        try:
            body = target.read_bytes()
        except OSError:
            raise Problem(404, '页面不存在。') from None
        if url_path.startswith('/assets/'):
            cache_control = 'public, max-age=31536000, immutable'
        elif url_path in ('/', '/index.html'):
            cache_control = 'no-store'
        else:
            cache_control = 'public, max-age=3600'
        self._send(
            200,
            body,
            content_type=_guess_mime(target),
            cache_control=cache_control,
            send_body=send_body,
        )

    def _handle_get(self, send_body=True):
        try:
            url = urlsplit(self.path)
            if url.path.startswith('/drive-api/public/share/'):
                rest = url.path[len('/drive-api/public/share/'):]
                query = parse_qs(url.query)
                if '/' not in rest:
                    self._handle_public_share_info(rest, query)
                elif rest.endswith('/download') and rest.count('/') == 1:
                    share_id = rest[:-len('/download')]
                    self._handle_public_share_download(share_id, query)
                else:
                    raise Problem(404, '接口不存在。')
                return
            if url.path == '/drive-api' or url.path.startswith('/drive-api/'):
                _, session = self._require_session()
                query = parse_qs(url.query)
                if url.path == '/drive-api/session':
                    self._send(
                        200,
                        {
                            'authenticated': True,
                            'username': session['username'],
                            'displayName': session['displayName'],
                            'role': session['role'],
                            'permissions': session['permissions'],
                        },
                        send_body=send_body,
                    )
                elif url.path == '/drive-api/list':
                    self._handle_list(session, query)
                elif url.path == '/drive-api/download':
                    self._handle_download(session, query)
                elif url.path.startswith('/drive-api/admin/'):
                    _require_admin(session)
                    if url.path == '/drive-api/admin/overview':
                        self._handle_admin_overview(session)
                    elif url.path == '/drive-api/admin/users':
                        self._handle_admin_users_list()
                    elif url.path == '/drive-api/admin/shares':
                        self._handle_admin_shares_list()
                    else:
                        raise Problem(404, '接口不存在。')
                else:
                    raise Problem(404, '接口不存在。')
                return
            if _is_share_page_route(url.path):
                self._serve_static('/index.html', send_body=send_body)
                return
            self._serve_static(url.path, send_body=send_body)
        except Problem as error:
            self._send(error.status, {'error': error.message}, send_body=send_body)
        except (BrokenPipeError, ConnectionResetError):
            pass
        except Exception as error:
            print('GET failed:', type(error).__name__, flush=True)
            self._send(500, {'error': '读取失败，请稍后重试。'}, send_body=send_body)

    def do_GET(self):
        self._handle_get(send_body=True)

    def do_HEAD(self):
        self._handle_get(send_body=False)

    def do_POST(self):
        try:
            self._check_origin()
            route = urlsplit(self.path).path
            if route == '/drive-api/login':
                self._handle_login(self._read_json_body())
                return
            if route == '/drive-api/logout':
                self._handle_logout()
                return
            session_token, session = self._require_session()
            if route.startswith('/drive-api/admin/'):
                _require_admin(session)
                data = self._read_json_body()
                if route == '/drive-api/admin/users':
                    self._handle_admin_users_create(data)
                elif route == '/drive-api/admin/users/update':
                    self._handle_admin_users_update(session, data)
                elif route == '/drive-api/admin/users/password':
                    self._handle_admin_users_password(session_token, session, data)
                elif route == '/drive-api/admin/users/delete':
                    self._handle_admin_users_delete(session, data)
                elif route == '/drive-api/admin/shares/revoke':
                    self._handle_admin_shares_revoke(data)
                else:
                    raise Problem(404, '接口不存在。')
                return
            data = self._read_json_body()
            if route == '/drive-api/mkdir':
                self._handle_mkdir(session, data)
            elif route == '/drive-api/delete':
                self._handle_delete(session, data)
            elif route == '/drive-api/rename':
                self._handle_rename(session, data)
            elif route == '/drive-api/share':
                self._handle_share(session, data)
            else:
                raise Problem(404, '接口不存在。')
        except Problem as error:
            self._send(error.status, {'error': error.message})
        except (BrokenPipeError, ConnectionResetError):
            pass
        except Exception as error:
            print('POST failed:', type(error).__name__, flush=True)
            self._send(500, {'error': '操作未完成，请稍后重试。'})

    def do_PUT(self):
        try:
            self._check_origin()
            url = urlsplit(self.path)
            if url.path != '/drive-api/upload':
                raise Problem(404, '接口不存在。')
            if self.headers.get('X-Drive-Upload') != '1':
                raise Problem(403, '缺少上传校验头。')
            session_token, session = self._require_session()
            self._handle_upload(session_token, session, parse_qs(url.query))
        except Problem as error:
            self.close_connection = True
            self._send(error.status, {'error': error.message})
        except (BrokenPipeError, ConnectionResetError):
            pass
        except Exception as error:
            self.close_connection = True
            print('PUT failed:', type(error).__name__, flush=True)
            self._send(500, {'error': '上传未完成，请稍后重试。'})


if __name__ == '__main__':
    DriveHTTPServer(('127.0.0.1', PORT), Handler).serve_forever()
