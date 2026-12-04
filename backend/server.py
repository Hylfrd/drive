#!/usr/bin/env python3
"""Authenticated personal cloud drive gateway backed by OpenList."""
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
SHARES_FILE = Path(os.environ.get('SHARES_FILE', '/var/lib/hmcl-drive-web/shares.json'))

COOKIE_NAME = '__Secure-drive-session'
SESSION_TTL = 7200
MAX_SESSIONS = 256
SHARE_TTL = 24 * 60 * 60
MAX_SHARES = 10000
LOGIN_MIN_INTERVAL = 3.0
LOGIN_MAX_FAILS = 5
LOGIN_LOCK_SECONDS = 300.0
ATTEMPT_TTL = 600.0
MAX_JSON_BODY = 65536
MAX_DELETE_NAMES = 100
MAX_UPLOAD_BYTES = 10 * 1024 * 1024 * 1024
UPLOAD_CHUNK_SIZE = 65536
UPLOAD_CLIENT_TIMEOUT = 300
UPLOAD_UPSTREAM_TIMEOUT = 7200
API_UPSTREAM_TIMEOUT = 30

CLOCK = time.monotonic
WALL_CLOCK = time.time
UUID_RE = re.compile(r'^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$')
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


def _normalize_root(root):
    if not isinstance(root, str) or not root.startswith('/'):
        raise Problem(500, '用户目录配置无效。')
    if '\\' in root or _has_control_char(root):
        raise Problem(500, '用户目录配置无效。')
    segments = []
    for seg in root.split('/'):
        if not seg:
            continue
        if seg in ('.', '..'):
            raise Problem(500, '用户目录配置无效。')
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


def _check_not_hidden(session, clean_rel):
    hidden = session.get('hidden')
    if not hidden or clean_rel == '/':
        return
    first_segment = clean_rel.split('/', 2)[1]
    if first_segment in hidden:
        raise Problem(404, '目标文件或文件夹不存在。')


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


def _save_shares_locked(shares):
    SHARES_FILE.parent.mkdir(parents=True, exist_ok=True)
    tmp = SHARES_FILE.parent / f'.{SHARES_FILE.name}.{secrets.token_hex(8)}.tmp'
    try:
        with open(
            tmp,
            'w',
            encoding='utf-8',
            opener=lambda path, flags: os.open(path, flags, 0o600),
        ) as stream:
            json.dump(shares, stream, ensure_ascii=False, indent=2)
            stream.flush()
            os.fsync(stream.fileno())
        os.replace(tmp, SHARES_FILE)
    except OSError:
        try:
            tmp.unlink(missing_ok=True)
        except OSError:
            pass
        raise Problem(500, '保存分享记录失败。') from None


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
        _save_shares_locked(shares)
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
        if error.code in (401, 403):
            raise Problem(502, '存储服务鉴权失败，请联系管理员。') from None
        raise Problem(502, '存储服务暂时不可用，请稍后重试。') from None
    except (URLError, TimeoutError, OSError, ValueError):
        raise Problem(502, '无法连接存储服务，请稍后重试。') from None
    return _check_openlist_payload(payload)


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
            session = SESSIONS.get(token)
            if not session or session['expires'] < now:
                SESSIONS.pop(token, None)
                raise Problem(401, '登录已过期，请重新登录。')
            session['expires'] = now + SESSION_TTL
            snapshot = dict(session)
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

    def _handle_login(self, data):
        supplied = data.get('token')
        if not isinstance(supplied, str) or not 1 <= len(supplied) <= 1024:
            raise Problem(400, '请输入访问密码。')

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
        admin_token = config.get('adminToken', 'admin')
        if isinstance(admin_token, str) and admin_token:
            if secrets.compare_digest(supplied, admin_token):
                with STATE_LOCK:
                    attempt['fails'] = 0
                    attempt['until'] = 0.0
                self._send(200, {'redirect': openlist_subpath or '/admin'})
                return

        users = config.get('users')
        matched_user = None
        if isinstance(users, dict):
            for key, info in users.items():
                if isinstance(key, str) and isinstance(info, dict):
                    if secrets.compare_digest(supplied, key):
                        matched_user = info

        if matched_user is None:
            with STATE_LOCK:
                attempt['fails'] += 1
                if attempt['fails'] >= LOGIN_MAX_FAILS:
                    attempt['until'] = now + LOGIN_LOCK_SECONDS
                    raise Problem(
                        429,
                        f'密码错误次数过多，请在 {int(LOGIN_LOCK_SECONDS)} 秒后重试。',
                    )
            raise Problem(401, '访问密码不正确，请重新输入。')

        upstream = _openlist_context_from_config(config)
        clean_root = _normalize_root(matched_user.get('root'))
        hidden = _normalize_hidden(matched_user.get('hidden'))
        username = str(matched_user.get('name') or '').strip()
        if not username:
            raise Problem(500, '用户配置不完整。')

        session_token = secrets.token_urlsafe(32)
        session = {
            'username': username,
            'root': clean_root,
            'hidden': hidden,
            'openlist_url': upstream['openlist_url'],
            'openlist_subpath': upstream['openlist_subpath'],
            'openlist_token': upstream['openlist_token'],
            'expires': now + SESSION_TTL,
        }
        with STATE_LOCK:
            stale = [key for key, value in SESSIONS.items() if value['expires'] < now]
            for key in stale:
                SESSIONS.pop(key, None)
            if len(SESSIONS) >= MAX_SESSIONS:
                raise Problem(503, '当前会话过多，请稍后重试。')
            SESSIONS[session_token] = session
            attempt['fails'] = 0
            attempt['until'] = 0.0

        self._send(
            200,
            {'username': username},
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

    def _send_redirect(self, raw_url):
        self.send_response(302)
        self.send_header('Location', raw_url)
        self.send_header('Cache-Control', 'no-store')
        self.send_header('Referrer-Policy', 'no-referrer')
        self.send_header('X-Content-Type-Options', 'nosniff')
        self.send_header('X-Frame-Options', 'DENY')
        self.send_header('Content-Length', '0')
        self.end_headers()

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

    def _handle_upload(self, session_token, session, query):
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
                        {'authenticated': True, 'username': session['username']},
                        send_body=send_body,
                    )
                elif url.path == '/drive-api/list':
                    self._handle_list(session, query)
                elif url.path == '/drive-api/download':
                    self._handle_download(session, query)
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
            _, session = self._require_session()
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
