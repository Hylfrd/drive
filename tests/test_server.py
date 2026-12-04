"""Unit and integration tests for the drive backend gateway and deployment assets."""
import http.client
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import importlib.util
import json
from pathlib import Path
import shutil
import subprocess
import tempfile
import threading
import unittest
from urllib.parse import quote, unquote

ROOT = Path(__file__).resolve().parents[1]
SPEC = importlib.util.spec_from_file_location('drive_server', ROOT / 'backend/server.py')
SERVER = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(SERVER)

GIT_BASH = Path('C:/Program Files/Git/bin/bash.exe')
BASH = str(GIT_BASH) if GIT_BASH.exists() else shutil.which('bash')


class MockOpenListState:
    def __init__(self):
        self.expected_token = 'openlist-secret-token'
        self.calls = []
        self.list_items = []
        self.get_by_path = {}
        self.get_response = {
            'code': 200,
            'message': 'success',
            'data': {
                'name': 'report.pdf',
                'is_dir': False,
                'size': 4096,
                'modified': '2026-12-04T00:00:00Z',
                'raw_url': 'https://cdn.example.com/signed/report.pdf?sig=abc',
            },
        }
        self.upload_status = 200
        self.upload_response = {'code': 200, 'message': 'success', 'data': {}}

    def reset(self):
        self.calls.clear()
        self.list_items = []
        self.get_by_path = {}
        self.get_response = {
            'code': 200,
            'message': 'success',
            'data': {
                'name': 'report.pdf',
                'is_dir': False,
                'size': 4096,
                'modified': '2026-12-04T00:00:00Z',
                'raw_url': 'https://cdn.example.com/signed/report.pdf?sig=abc',
            },
        }
        self.upload_status = 200
        self.upload_response = {'code': 200, 'message': 'success', 'data': {}}


def make_openlist_handler(state):
    class MockOpenListHandler(BaseHTTPRequestHandler):
        def log_message(self, format, *args):
            pass

        def _send_json(self, status, payload):
            raw = json.dumps(payload, ensure_ascii=False).encode('utf-8')
            self.send_response(status)
            self.send_header('Content-Type', 'application/json')
            self.send_header('Content-Length', str(len(raw)))
            self.end_headers()
            self.wfile.write(raw)

        def do_POST(self):
            length = int(self.headers.get('Content-Length', '0'))
            body = json.loads(self.rfile.read(length).decode('utf-8')) if length else {}
            state.calls.append(
                {
                    'method': 'POST',
                    'path': self.path,
                    'auth': self.headers.get('Authorization'),
                    'body': body,
                }
            )
            if self.headers.get('Authorization') != state.expected_token:
                self._send_json(200, {'code': 401, 'message': 'unauthorized', 'data': None})
                return
            if self.path == '/admin/api/fs/list':
                self._send_json(
                    200,
                    {'code': 200, 'message': 'success', 'data': {'content': state.list_items}},
                )
            elif self.path == '/admin/api/fs/get':
                target = body.get('path')
                resp = state.get_by_path.get(target, state.get_response)
                self._send_json(200, resp)
            elif self.path in (
                '/admin/api/fs/mkdir',
                '/admin/api/fs/remove',
                '/admin/api/fs/rename',
            ):
                self._send_json(200, {'code': 200, 'message': 'success', 'data': None})
            else:
                self._send_json(404, {'code': 404, 'message': 'not found', 'data': None})

        def do_PUT(self):
            length = int(self.headers.get('Content-Length', '0'))
            received = bytearray()
            remaining = length
            while remaining > 0:
                chunk = self.rfile.read(min(32768, remaining))
                if not chunk:
                    break
                received.extend(chunk)
                remaining -= len(chunk)
            state.calls.append(
                {
                    'method': 'PUT',
                    'path': self.path,
                    'auth': self.headers.get('Authorization'),
                    'file_path': self.headers.get('File-Path'),
                    'as_task': self.headers.get('As-Task'),
                    'content_type': self.headers.get('Content-Type'),
                    'content_length': self.headers.get('Content-Length'),
                    'body': bytes(received),
                }
            )
            self._send_json(state.upload_status, state.upload_response)

    return MockOpenListHandler


class PathSandboxTests(unittest.TestCase):
    def test_resolve_user_path_valid_cases(self):
        self.assertEqual(SERVER.resolve_user_path('/139', ''), ('/', '/139'))
        self.assertEqual(SERVER.resolve_user_path('/139', '/'), ('/', '/139'))
        self.assertEqual(SERVER.resolve_user_path('/139/', '///'), ('/', '/139'))
        self.assertEqual(
            SERVER.resolve_user_path('/139', '/docs/2026/v1..2 final.pdf'),
            ('/docs/2026/v1..2 final.pdf', '/139/docs/2026/v1..2 final.pdf'),
        )
        self.assertEqual(
            SERVER.resolve_user_path('/139', '中文目录/报告.docx/'),
            ('/中文目录/报告.docx', '/139/中文目录/报告.docx'),
        )
        self.assertEqual(
            SERVER.resolve_user_path('/', '/docs/a.txt'),
            ('/docs/a.txt', '/docs/a.txt'),
        )

    def test_resolve_user_path_rejects_traversal_and_control_chars(self):
        bad_paths = [
            '..',
            '/..',
            '/../etc/passwd',
            '/docs/../../1390/secret',
            '/docs/..',
            '/.',
            '/docs/./a',
            '/docs\\a.txt',
            '\\etc',
            '/docs/a\x00b.txt',
            '/docs/a\nb.txt',
            '/docs/a\rb.txt',
            '/docs/a\x7fb.txt',
            '/docs/a\x85b.txt',
            123,
        ]
        for bad in bad_paths:
            with self.subTest(bad=bad):
                with self.assertRaises(SERVER.Problem) as ctx:
                    SERVER.resolve_user_path('/139', bad)
                self.assertEqual(ctx.exception.status, 400)

    def test_resolve_user_path_rejects_invalid_root(self):
        for bad_root in ['', '139', '/139/../other', '/139\\x', '/139\x00']:
            with self.subTest(bad_root=bad_root):
                with self.assertRaises(SERVER.Problem) as ctx:
                    SERVER.resolve_user_path(bad_root, '/')
                self.assertEqual(ctx.exception.status, 500)

    def test_validate_entry_name(self):
        for ok in ['report.pdf', '新建文件夹', 'a..b.txt', 'my file (1).zip']:
            self.assertEqual(SERVER.validate_entry_name(ok), ok)
        bad_names = [
            '',
            '   ',
            '.',
            '..',
            'a/b',
            'a\\b',
            'bad\x00name',
            'bad\nname',
            'bad\tname',
            'bad\x7fname',
            'x' * 256,
            None,
            42,
        ]
        for bad in bad_names:
            with self.subTest(bad=bad):
                with self.assertRaises(SERVER.Problem) as ctx:
                    SERVER.validate_entry_name(bad)
                self.assertEqual(ctx.exception.status, 400)


class DriveGatewayTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.tmpdir = tempfile.TemporaryDirectory()
        cls.base = Path(cls.tmpdir.name)
        cls.static_dir = cls.base / 'dist'
        (cls.static_dir / 'assets').mkdir(parents=True)
        (cls.static_dir / 'index.html').write_text('<!doctype html><h1>Drive</h1>', 'utf-8')
        (cls.static_dir / 'assets/app.js').write_text('console.log(1);', 'utf-8')
        (cls.static_dir / 'assets/style.css').write_text('body{margin:0}', 'utf-8')
        (cls.static_dir / 'assets/logo.svg').write_text('<svg></svg>', 'utf-8')
        (cls.static_dir / 'favicon.ico').write_bytes(b'\x00\x00\x01\x00')
        (cls.base / 'secret.txt').write_text('outside-static-root', 'utf-8')

        cls.openlist_state = MockOpenListState()
        cls.openlist_server = ThreadingHTTPServer(
            ('127.0.0.1', 0),
            make_openlist_handler(cls.openlist_state),
        )
        cls.openlist_thread = threading.Thread(
            target=cls.openlist_server.serve_forever,
            daemon=True,
        )
        cls.openlist_thread.start()
        ol_host, ol_port = cls.openlist_server.server_address
        cls.openlist_url = f'http://{ol_host}:{ol_port}'

        cls.config_path = cls.base / 'credentials.json'
        cls.shares_path = cls.base / 'shares.json'
        cls.write_config()

        cls.orig_origin = SERVER.PUBLIC_ORIGIN
        cls.orig_config = SERVER.DRIVE_CONFIG
        cls.orig_static = SERVER.STATIC_DIR
        cls.orig_shares = SERVER.SHARES_FILE
        cls.orig_clock = SERVER.CLOCK
        cls.orig_wall_clock = SERVER.WALL_CLOCK

        SERVER.PUBLIC_ORIGIN = 'https://drive.hmcl-helper.cn'
        SERVER.DRIVE_CONFIG = cls.config_path
        SERVER.STATIC_DIR = cls.static_dir
        SERVER.SHARES_FILE = cls.shares_path

        cls.gateway_server = SERVER.DriveHTTPServer(('127.0.0.1', 0), SERVER.Handler)
        cls.gateway_thread = threading.Thread(
            target=cls.gateway_server.serve_forever,
            daemon=True,
        )
        cls.gateway_thread.start()

    @classmethod
    def tearDownClass(cls):
        cls.gateway_server.shutdown()
        cls.gateway_server.server_close()
        cls.gateway_thread.join()
        cls.openlist_server.shutdown()
        cls.openlist_server.server_close()
        cls.openlist_thread.join()
        SERVER.PUBLIC_ORIGIN = cls.orig_origin
        SERVER.DRIVE_CONFIG = cls.orig_config
        SERVER.STATIC_DIR = cls.orig_static
        SERVER.SHARES_FILE = cls.orig_shares
        SERVER.CLOCK = cls.orig_clock
        SERVER.WALL_CLOCK = cls.orig_wall_clock
        cls.tmpdir.cleanup()

    @classmethod
    def write_config(cls, extra_users=None):
        users = {'user-token-1': {'name': 'alice', 'root': '/139'}}
        if extra_users:
            users.update(extra_users)
        payload = {
            'openlistUrl': cls.openlist_url,
            'openlistSubpath': '/admin',
            'openlistToken': cls.openlist_state.expected_token,
            'adminToken': 'admin-secret',
            'users': users,
        }
        cls.config_path.write_text(json.dumps(payload), encoding='utf-8')

    def setUp(self):
        self.now = 1000.0
        self.wall_now = 1700000000.0
        SERVER.CLOCK = lambda: self.now
        SERVER.WALL_CLOCK = lambda: self.wall_now
        SERVER.PUBLIC_ORIGIN = 'https://drive.hmcl-helper.cn'
        SERVER.SHARES_FILE = self.shares_path
        self.shares_path.unlink(missing_ok=True)
        self.write_config()
        self.openlist_state.reset()
        with SERVER.STATE_LOCK:
            SERVER.SESSIONS.clear()
            SERVER.ATTEMPTS.clear()

    def request(self, method, path, body=None, headers=None):
        conn = http.client.HTTPConnection(*self.gateway_server.server_address, timeout=10)
        try:
            conn.request(method, path, body=body, headers=headers or {})
            resp = conn.getresponse()
            data = resp.read()
            hdrs = {k.lower(): v for k, v in resp.getheaders()}
            return resp.status, hdrs, data
        finally:
            conn.close()

    def login_as_user(self, token='user-token-1', ip='198.51.100.10'):
        status, headers, body = self.request(
            'POST',
            '/drive-api/login',
            json.dumps({'token': token}).encode('utf-8'),
            {
                'Origin': SERVER.PUBLIC_ORIGIN,
                'Content-Type': 'application/json',
                'X-Forwarded-For': ip,
            },
        )
        self.assertEqual(status, 200, body)
        cookie_pair = headers['set-cookie'].split(';', 1)[0]
        return cookie_pair, headers, json.loads(body.decode('utf-8'))

    def test_admin_token_redirects_without_cookie(self):
        status, headers, body = self.request(
            'POST',
            '/drive-api/login',
            json.dumps({'token': 'admin-secret'}).encode('utf-8'),
            {
                'Origin': SERVER.PUBLIC_ORIGIN,
                'Content-Type': 'application/json',
                'X-Forwarded-For': '198.51.100.1',
            },
        )
        self.assertEqual(status, 200)
        self.assertEqual(json.loads(body.decode('utf-8')), {'redirect': '/admin'})
        self.assertNotIn('set-cookie', headers)

    def test_user_login_session_logout_and_cookie_attributes(self):
        cookie, headers, payload = self.login_as_user()
        self.assertEqual(payload, {'username': 'alice'})
        set_cookie = headers['set-cookie']
        self.assertIn('__Secure-drive-session=', set_cookie)
        self.assertIn('Path=/drive-api', set_cookie)
        self.assertIn('HttpOnly', set_cookie)
        self.assertIn('Secure', set_cookie)
        self.assertIn('SameSite=Strict', set_cookie)
        self.assertIn('Max-Age=7200', set_cookie)

        status, _, body = self.request('GET', '/drive-api/session', headers={'Cookie': cookie})
        self.assertEqual(status, 200)
        self.assertEqual(
            json.loads(body.decode('utf-8')),
            {'authenticated': True, 'username': 'alice'},
        )

        status, logout_headers, body = self.request(
            'POST',
            '/drive-api/logout',
            headers={'Origin': SERVER.PUBLIC_ORIGIN, 'Cookie': cookie},
        )
        self.assertEqual(status, 200)
        self.assertEqual(json.loads(body.decode('utf-8')), {'ok': True})
        self.assertIn('Max-Age=0', logout_headers['set-cookie'])

        status, _, _ = self.request('GET', '/drive-api/session', headers={'Cookie': cookie})
        self.assertEqual(status, 401)

    def test_http_origin_omits_secure_cookie_attribute(self):
        SERVER.PUBLIC_ORIGIN = 'http://127.0.0.1:5173'
        _, headers, _ = self.login_as_user()
        set_cookie = headers['set-cookie']
        self.assertIn('__Secure-drive-session=', set_cookie)
        self.assertNotIn('Secure;', set_cookie)
        self.assertNotIn('; Secure', set_cookie)

    def test_dynamic_credentials_reload_without_restart(self):
        self.write_config(extra_users={'bob-token': {'name': 'bob', 'root': '/bob'}})
        _, _, payload = self.login_as_user(token='bob-token', ip='198.51.100.2')
        self.assertEqual(payload, {'username': 'bob'})

    def test_unauthenticated_api_requests_return_401(self):
        for path in ['/drive-api/session', '/drive-api/list', '/drive-api/download?path=/a.txt']:
            with self.subTest(path=path):
                status, _, _ = self.request('GET', path)
                self.assertEqual(status, 401)
        for path in ['/drive-api/mkdir', '/drive-api/delete']:
            with self.subTest(path=path):
                status, _, _ = self.request(
                    'POST',
                    path,
                    b'{}',
                    {'Origin': SERVER.PUBLIC_ORIGIN, 'Content-Type': 'application/json'},
                )
                self.assertEqual(status, 401)
        status, _, _ = self.request(
            'PUT',
            '/drive-api/upload?path=/a.txt',
            b'hi',
            {
                'Origin': SERVER.PUBLIC_ORIGIN,
                'X-Drive-Upload': '1',
                'Content-Length': '2',
            },
        )
        self.assertEqual(status, 401)

    def test_login_rate_limiting_interval_lockout_and_cleanup(self):
        ip = '203.0.113.55'
        headers = {
            'Origin': SERVER.PUBLIC_ORIGIN,
            'Content-Type': 'application/json',
            'X-Forwarded-For': ip,
        }
        wrong = json.dumps({'token': 'wrong'}).encode('utf-8')
        good = json.dumps({'token': 'user-token-1'}).encode('utf-8')

        # Attempt 1 fails with 401.
        status, _, _ = self.request('POST', '/drive-api/login', wrong, headers)
        self.assertEqual(status, 401)

        # Immediate retry within 3s is rate limited.
        self.now += 1.0
        status, _, _ = self.request('POST', '/drive-api/login', wrong, headers)
        self.assertEqual(status, 429)

        # Attempts 2, 3, 4 fail with 401; attempt 5 locks IP for 300s.
        for _ in range(3):
            self.now += 3.5
            status, _, _ = self.request('POST', '/drive-api/login', wrong, headers)
            self.assertEqual(status, 401)
        self.now += 3.5
        status, _, _ = self.request('POST', '/drive-api/login', wrong, headers)
        self.assertEqual(status, 429)

        # Even the valid token is blocked while locked out.
        self.now += 100.0
        status, _, _ = self.request('POST', '/drive-api/login', good, headers)
        self.assertEqual(status, 429)

        # After 300s lock expires, valid login succeeds.
        self.now += 205.0
        status, _, _ = self.request('POST', '/drive-api/login', good, headers)
        self.assertEqual(status, 200)

        # Old records are pruned automatically on subsequent logins from other IPs.
        self.now += 700.0
        other_headers = dict(headers, **{'X-Forwarded-For': '203.0.113.99'})
        status, _, _ = self.request('POST', '/drive-api/login', good, other_headers)
        self.assertEqual(status, 200)
        with SERVER.STATE_LOCK:
            self.assertNotIn(ip, SERVER.ATTEMPTS)

    def test_csrf_origin_and_upload_header_checks(self):
        cookie, _, _ = self.login_as_user()

        status, _, _ = self.request(
            'POST',
            '/drive-api/mkdir',
            b'{"path":"/","name":"a"}',
            {
                'Origin': 'https://evil.example',
                'Content-Type': 'application/json',
                'Cookie': cookie,
            },
        )
        self.assertEqual(status, 403)

        status, _, _ = self.request(
            'POST',
            '/drive-api/logout',
            headers={'Origin': 'https://evil.example', 'Cookie': cookie},
        )
        self.assertEqual(status, 403)

        status, _, _ = self.request(
            'PUT',
            '/drive-api/upload?path=/a.txt',
            b'data',
            {
                'Origin': 'https://evil.example',
                'X-Drive-Upload': '1',
                'Content-Length': '4',
                'Cookie': cookie,
            },
        )
        self.assertEqual(status, 403)

        status, _, _ = self.request(
            'PUT',
            '/drive-api/upload?path=/a.txt',
            b'data',
            {
                'Origin': SERVER.PUBLIC_ORIGIN,
                'Content-Length': '4',
                'Cookie': cookie,
            },
        )
        self.assertEqual(status, 403)

    def test_list_sorts_folders_first_and_enforces_path_jail(self):
        cookie, _, _ = self.login_as_user()
        self.openlist_state.list_items = [
            {'name': 'z.txt', 'is_dir': False, 'size': 12, 'modified': '2026-12-01T00:00:00Z'},
            {'name': 'beta', 'is_dir': True, 'size': 0, 'modified': '2026-12-02T00:00:00Z'},
            {'name': 'Alpha', 'is_dir': True, 'size': 0, 'modified': '2026-12-03T00:00:00Z'},
            {'name': 'a.txt', 'is_dir': False, 'size': 99, 'modified': '2026-12-04T00:00:00Z'},
        ]

        status, _, body = self.request(
            'GET',
            '/drive-api/list?path=/docs&refresh=1',
            headers={'Cookie': cookie},
        )
        self.assertEqual(status, 200)
        data = json.loads(body.decode('utf-8'))
        self.assertEqual(data['path'], '/docs')
        self.assertEqual(
            [item['name'] for item in data['items']],
            ['Alpha', 'beta', 'a.txt', 'z.txt'],
        )
        self.assertEqual(
            data['items'][0],
            {'name': 'Alpha', 'isDir': True, 'size': 0, 'modified': '2026-12-03T00:00:00Z'},
        )
        self.assertEqual(len(self.openlist_state.calls), 1)
        call = self.openlist_state.calls[0]
        self.assertEqual(call['path'], '/admin/api/fs/list')
        self.assertEqual(call['auth'], 'openlist-secret-token')
        self.assertEqual(
            call['body'],
            {'path': '/139/docs', 'refresh': True, 'page': 1, 'per_page': 0},
        )

        # Traversal is rejected before touching OpenList.
        self.openlist_state.calls.clear()
        status, _, _ = self.request(
            'GET',
            '/drive-api/list?path=/../other',
            headers={'Cookie': cookie},
        )
        self.assertEqual(status, 400)
        self.assertEqual(self.openlist_state.calls, [])

    def test_download_redirects_302_and_validates_raw_url(self):
        cookie, _, _ = self.login_as_user()

        status, headers, body = self.request(
            'GET',
            '/drive-api/download?path=/docs/report.pdf',
            headers={'Cookie': cookie},
        )
        self.assertEqual(status, 302)
        self.assertEqual(body, b'')
        self.assertEqual(
            headers['location'],
            'https://cdn.example.com/signed/report.pdf?sig=abc',
        )
        self.assertEqual(headers['cache-control'], 'no-store')
        self.assertEqual(headers['referrer-policy'], 'no-referrer')
        self.assertEqual(self.openlist_state.calls[0]['body'], {'path': '/139/docs/report.pdf'})

        # Root cannot be downloaded.
        status, _, _ = self.request(
            'GET',
            '/drive-api/download?path=/',
            headers={'Cookie': cookie},
        )
        self.assertEqual(status, 400)

        # Directory cannot be downloaded.
        self.openlist_state.get_response = {
            'code': 200,
            'message': 'success',
            'data': {'name': 'docs', 'is_dir': True, 'raw_url': ''},
        }
        status, _, _ = self.request(
            'GET',
            '/drive-api/download?path=/docs',
            headers={'Cookie': cookie},
        )
        self.assertEqual(status, 400)

        # Non-http(s) or CRLF-containing raw_url is rejected.
        for bad_url in [
            'javascript:alert(1)',
            'file:///etc/passwd',
            'https://cdn.example.com/a\r\nX-Injected: 1',
            '',
        ]:
            with self.subTest(bad_url=bad_url):
                self.openlist_state.get_response = {
                    'code': 200,
                    'message': 'success',
                    'data': {'name': 'x', 'is_dir': False, 'raw_url': bad_url},
                }
                status, _, _ = self.request(
                    'GET',
                    '/drive-api/download?path=/x',
                    headers={'Cookie': cookie},
                )
                self.assertEqual(status, 502)

    def test_mkdir_validates_name_and_forwards_full_path(self):
        cookie, _, _ = self.login_as_user()
        headers = {
            'Origin': SERVER.PUBLIC_ORIGIN,
            'Content-Type': 'application/json',
            'Cookie': cookie,
        }

        status, _, body = self.request(
            'POST',
            '/drive-api/mkdir',
            json.dumps({'path': '/docs', 'name': '新建目录'}).encode('utf-8'),
            headers,
        )
        self.assertEqual(status, 201)
        self.assertEqual(json.loads(body.decode('utf-8')), {'ok': True})
        self.assertEqual(
            self.openlist_state.calls[0]['body'],
            {'path': '/139/docs/新建目录'},
        )

        self.openlist_state.calls.clear()
        status, _, _ = self.request(
            'POST',
            '/drive-api/mkdir',
            json.dumps({'path': '/docs', 'name': '../escape'}).encode('utf-8'),
            headers,
        )
        self.assertEqual(status, 400)
        self.assertEqual(self.openlist_state.calls, [])

    def test_delete_validates_batch_and_forwards_to_openlist(self):
        cookie, _, _ = self.login_as_user()
        headers = {
            'Origin': SERVER.PUBLIC_ORIGIN,
            'Content-Type': 'application/json',
            'Cookie': cookie,
        }

        status, _, body = self.request(
            'POST',
            '/drive-api/delete',
            json.dumps({'path': '/docs', 'names': ['a.txt', 'b.txt']}).encode('utf-8'),
            headers,
        )
        self.assertEqual(status, 200)
        self.assertEqual(json.loads(body.decode('utf-8')), {'ok': True})
        self.assertEqual(
            self.openlist_state.calls[0]['body'],
            {'dir': '/139/docs', 'names': ['a.txt', 'b.txt']},
        )

        for bad_names in [[], ['ok'] * 101, ['../bad'], ['a/b']]:
            with self.subTest(count=len(bad_names)):
                status, _, _ = self.request(
                    'POST',
                    '/drive-api/delete',
                    json.dumps({'path': '/docs', 'names': bad_names}).encode('utf-8'),
                    headers,
                )
                self.assertEqual(status, 400)

    def test_streaming_upload_multi_chunk_and_unicode_path(self):
        cookie, _, _ = self.login_as_user()
        payload = bytes(range(256)) * 800  # 204,800 bytes (> 3 x 64 KiB chunks)
        encoded_path = quote('/文档/测试 100%.bin', safe='')

        status, _, body = self.request(
            'PUT',
            f'/drive-api/upload?path={encoded_path}',
            payload,
            {
                'Origin': SERVER.PUBLIC_ORIGIN,
                'X-Drive-Upload': '1',
                'Content-Type': 'application/pdf',
                'Content-Length': str(len(payload)),
                'Cookie': cookie,
            },
        )
        self.assertEqual(status, 201, body)
        self.assertEqual(json.loads(body.decode('utf-8')), {'ok': True})

        call = self.openlist_state.calls[0]
        self.assertEqual(call['method'], 'PUT')
        self.assertEqual(call['path'], '/admin/api/fs/put')
        self.assertEqual(call['auth'], 'openlist-secret-token')
        self.assertEqual(call['as_task'], 'false')
        self.assertEqual(call['content_type'], 'application/octet-stream')
        self.assertEqual(call['content_length'], str(len(payload)))
        self.assertEqual(unquote(call['file_path']), '/139/文档/测试 100%.bin')
        self.assertEqual(call['body'], payload)

        # Zero-byte file upload succeeds.
        self.openlist_state.calls.clear()
        status, _, _ = self.request(
            'PUT',
            '/drive-api/upload?path=/empty.txt',
            b'',
            {
                'Origin': SERVER.PUBLIC_ORIGIN,
                'X-Drive-Upload': '1',
                'Content-Length': '0',
                'Cookie': cookie,
            },
        )
        self.assertEqual(status, 201)
        self.assertEqual(self.openlist_state.calls[0]['body'], b'')

        # Oversized Content-Length rejected with 413 without reading body.
        orig_limit = SERVER.MAX_UPLOAD_BYTES
        try:
            SERVER.MAX_UPLOAD_BYTES = 10
            status, _, _ = self.request(
                'PUT',
                '/drive-api/upload?path=/too-big.bin',
                b'x' * 20,
                {
                    'Origin': SERVER.PUBLIC_ORIGIN,
                    'X-Drive-Upload': '1',
                    'Content-Length': '20',
                    'Cookie': cookie,
                },
            )
            self.assertEqual(status, 413)
        finally:
            SERVER.MAX_UPLOAD_BYTES = orig_limit

        # Root path upload rejected with 400.
        status, _, _ = self.request(
            'PUT',
            '/drive-api/upload?path=/',
            b'hi',
            {
                'Origin': SERVER.PUBLIC_ORIGIN,
                'X-Drive-Upload': '1',
                'Content-Length': '2',
                'Cookie': cookie,
            },
        )
        self.assertEqual(status, 400)

    def test_hidden_entries_filtered_and_blocked_across_all_endpoints(self):
        hidden_list = ['我的应用收藏', 'AI空间', '阿散「转存查看」', '手机图片']
        self.write_config(
            extra_users={
                'hidden-user': {
                    'name': 'restricted',
                    'root': '/139',
                    'hidden': hidden_list,
                }
            }
        )
        cookie, _, _ = self.login_as_user(token='hidden-user', ip='198.51.100.88')
        json_headers = {
            'Origin': SERVER.PUBLIC_ORIGIN,
            'Content-Type': 'application/json',
            'Cookie': cookie,
        }

        # Root list filters out hidden top-level entries.
        self.openlist_state.list_items = [
            {'name': 'AI空间', 'is_dir': True, 'size': 0, 'modified': '2026-12-01T00:00:00Z'},
            {'name': '手机图片', 'is_dir': True, 'size': 0, 'modified': '2026-12-01T00:00:00Z'},
            {'name': '我的应用收藏', 'is_dir': True, 'size': 0, 'modified': '2026-12-01T00:00:00Z'},
            {'name': '阿散「转存查看」', 'is_dir': True, 'size': 0, 'modified': '2026-12-01T00:00:00Z'},
            {'name': '公开资料', 'is_dir': True, 'size': 0, 'modified': '2026-12-02T00:00:00Z'},
            {'name': 'notes.txt', 'is_dir': False, 'size': 10, 'modified': '2026-12-03T00:00:00Z'},
        ]
        status, _, body = self.request('GET', '/drive-api/list?path=/', headers={'Cookie': cookie})
        self.assertEqual(status, 200)
        names = [item['name'] for item in json.loads(body.decode('utf-8'))['items']]
        self.assertEqual(names, ['公开资料', 'notes.txt'])

        # Same-named subfolder inside a visible directory is still visible.
        self.openlist_state.list_items = [
            {'name': 'AI空间', 'is_dir': True, 'size': 0, 'modified': '2026-12-01T00:00:00Z'},
        ]
        status, _, body = self.request(
            'GET',
            '/drive-api/list?path=' + quote('/公开资料', safe=''),
            headers={'Cookie': cookie},
        )
        self.assertEqual(status, 200)
        names = [item['name'] for item in json.loads(body.decode('utf-8'))['items']]
        self.assertEqual(names, ['AI空间'])

        # Direct file ops targeting hidden paths are blocked before OpenList.
        self.openlist_state.calls.clear()
        for hidden_path in ['/AI空间', '/AI空间/nested', '/阿散「转存查看」/file.txt']:
            with self.subTest(list_path=hidden_path):
                status, _, _ = self.request(
                    'GET',
                    '/drive-api/list?path=' + quote(hidden_path, safe=''),
                    headers={'Cookie': cookie},
                )
                self.assertEqual(status, 404)

        for hidden_dl in ['/手机图片/a.jpg', '/AI空间']:
            with self.subTest(download_path=hidden_dl):
                status, _, _ = self.request(
                    'GET',
                    '/drive-api/download?path=' + quote(hidden_dl, safe=''),
                    headers={'Cookie': cookie},
                )
                self.assertEqual(status, 404)

        for mkdir_payload in [
            {'path': '/AI空间', 'name': 'sub'},
            {'path': '/', 'name': 'AI空间'},
        ]:
            with self.subTest(mkdir_payload=mkdir_payload):
                status, _, _ = self.request(
                    'POST',
                    '/drive-api/mkdir',
                    json.dumps(mkdir_payload).encode('utf-8'),
                    json_headers,
                )
                self.assertEqual(status, 404)

        for delete_payload in [
            {'path': '/', 'names': ['手机图片']},
            {'path': '/', 'names': ['notes.txt', '我的应用收藏']},
            {'path': '/AI空间', 'names': ['secret.txt']},
        ]:
            with self.subTest(delete_payload=delete_payload):
                status, _, _ = self.request(
                    'POST',
                    '/drive-api/delete',
                    json.dumps(delete_payload).encode('utf-8'),
                    json_headers,
                )
                self.assertEqual(status, 404)

        for upload_path in ['/AI空间/evil.txt', '/手机图片']:
            with self.subTest(upload_path=upload_path):
                status, _, _ = self.request(
                    'PUT',
                    '/drive-api/upload?path=' + quote(upload_path, safe=''),
                    b'blocked',
                    {
                        'Origin': SERVER.PUBLIC_ORIGIN,
                        'X-Drive-Upload': '1',
                        'Content-Length': '7',
                        'Cookie': cookie,
                    },
                )
                self.assertEqual(status, 404)

        self.assertEqual(self.openlist_state.calls, [])

    def test_static_hosting_mime_cache_and_traversal_block(self):
        for route in ['/', '/index.html']:
            with self.subTest(route=route):
                status, headers, body = self.request('GET', route)
                self.assertEqual(status, 200)
                self.assertIn(b'<h1>Drive</h1>', body)
                self.assertEqual(headers['content-type'], 'text/html; charset=utf-8')
                self.assertEqual(headers['cache-control'], 'no-store')
                self.assertEqual(headers['x-content-type-options'], 'nosniff')
                self.assertEqual(headers['x-frame-options'], 'DENY')

        status, _, body = self.request('HEAD', '/')
        self.assertEqual(status, 200)
        self.assertEqual(body, b'')

        asset_cases = [
            ('/assets/app.js', 'text/javascript; charset=utf-8'),
            ('/assets/style.css', 'text/css; charset=utf-8'),
            ('/assets/logo.svg', 'image/svg+xml'),
        ]
        for path, mime in asset_cases:
            with self.subTest(path=path):
                status, headers, _ = self.request('GET', path)
                self.assertEqual(status, 200)
                self.assertEqual(headers['content-type'], mime)
                self.assertEqual(
                    headers['cache-control'],
                    'public, max-age=31536000, immutable',
                )

        status, headers, _ = self.request('GET', '/favicon.ico')
        self.assertEqual(status, 200)
        self.assertEqual(headers['content-type'], 'image/x-icon')

        for bad_static in [
            '/../secret.txt',
            '/%2e%2e/secret.txt',
            '/assets/../../secret.txt',
            '/assets/..\\..\\secret.txt',
            '/assets/bad%00.js',
        ]:
            with self.subTest(bad_static=bad_static):
                status, _, body = self.request('GET', bad_static)
                self.assertIn(status, (400, 403, 404))
                self.assertNotIn(b'outside-static-root', body)

        status, _, _ = self.request('GET', '/does-not-exist.txt')
        self.assertEqual(status, 404)

    def test_rename_happy_path_noop_validation_hidden_auth_and_csrf(self):
        self.write_config(
            extra_users={
                'hidden-renamer': {
                    'name': 'renamer',
                    'root': '/139',
                    'hidden': ['AI空间', '手机图片'],
                }
            }
        )
        cookie, _, _ = self.login_as_user(token='hidden-renamer', ip='198.51.100.31')
        headers = {
            'Origin': SERVER.PUBLIC_ORIGIN,
            'Content-Type': 'application/json',
            'Cookie': cookie,
        }

        # Happy path: rename file inside subfolder.
        status, _, body = self.request(
            'POST',
            '/drive-api/rename',
            json.dumps({'path': '/docs', 'name': 'old.txt', 'newName': 'new.txt'}).encode('utf-8'),
            headers,
        )
        self.assertEqual(status, 200)
        self.assertEqual(json.loads(body.decode('utf-8')), {'ok': True})
        self.assertEqual(self.openlist_state.calls[0]['path'], '/admin/api/fs/rename')
        self.assertEqual(
            self.openlist_state.calls[0]['body'],
            {'path': '/139/docs/old.txt', 'name': 'new.txt'},
        )

        # Happy path: rename folder at root.
        self.openlist_state.calls.clear()
        status, _, body = self.request(
            'POST',
            '/drive-api/rename',
            json.dumps({'path': '/', 'name': '旧目录', 'newName': '新目录'}).encode('utf-8'),
            headers,
        )
        self.assertEqual(status, 200)
        self.assertEqual(json.loads(body.decode('utf-8')), {'ok': True})
        self.assertEqual(
            self.openlist_state.calls[0]['body'],
            {'path': '/139/旧目录', 'name': '新目录'},
        )

        # No-op rename with identical name does not hit OpenList.
        self.openlist_state.calls.clear()
        status, _, body = self.request(
            'POST',
            '/drive-api/rename',
            json.dumps({'path': '/docs', 'name': 'same.txt', 'newName': 'same.txt'}).encode(
                'utf-8'
            ),
            headers,
        )
        self.assertEqual(status, 200)
        self.assertEqual(json.loads(body.decode('utf-8')), {'ok': True})
        self.assertEqual(self.openlist_state.calls, [])

        # Invalid names and path traversal return 400 without calling OpenList.
        for bad_payload in [
            {'path': '/docs', 'name': '../bad', 'newName': 'ok.txt'},
            {'path': '/docs', 'name': 'ok.txt', 'newName': 'a/b'},
            {'path': '/docs', 'name': 'ok.txt', 'newName': ''},
            {'path': '/docs', 'name': 'ok.txt', 'newName': 'bad\x00name'},
            {'path': '/../other', 'name': 'a.txt', 'newName': 'b.txt'},
        ]:
            with self.subTest(bad_payload=bad_payload):
                status, _, _ = self.request(
                    'POST',
                    '/drive-api/rename',
                    json.dumps(bad_payload).encode('utf-8'),
                    headers,
                )
                self.assertEqual(status, 400)
        self.assertEqual(self.openlist_state.calls, [])

        # Hidden source, hidden target at root, and inside hidden dir are all blocked (404).
        for hidden_payload in [
            {'path': '/', 'name': 'AI空间', 'newName': 'visible'},
            {'path': '/', 'name': 'AI空间', 'newName': 'AI空间'},
            {'path': '/', 'name': 'visible', 'newName': '手机图片'},
            {'path': '/AI空间', 'name': 'secret.txt', 'newName': 'other.txt'},
        ]:
            with self.subTest(hidden_payload=hidden_payload):
                status, _, _ = self.request(
                    'POST',
                    '/drive-api/rename',
                    json.dumps(hidden_payload).encode('utf-8'),
                    headers,
                )
                self.assertEqual(status, 404)
        self.assertEqual(self.openlist_state.calls, [])

        # Unauthenticated returns 401; wrong Origin returns 403.
        status, _, _ = self.request(
            'POST',
            '/drive-api/rename',
            b'{"path":"/","name":"a","newName":"b"}',
            {'Origin': SERVER.PUBLIC_ORIGIN, 'Content-Type': 'application/json'},
        )
        self.assertEqual(status, 401)

        status, _, _ = self.request(
            'POST',
            '/drive-api/rename',
            b'{"path":"/","name":"a","newName":"b"}',
            {
                'Origin': 'https://evil.example',
                'Content-Type': 'application/json',
                'Cookie': cookie,
            },
        )
        self.assertEqual(status, 403)

    def test_share_creation_persistence_auth_csrf_and_hidden(self):
        self.write_config(
            extra_users={
                'hidden-sharer': {
                    'name': 'sharer',
                    'root': '/139',
                    'hidden': ['AI空间'],
                }
            }
        )
        cookie, _, _ = self.login_as_user(token='hidden-sharer', ip='198.51.100.32')
        headers = {
            'Origin': SERVER.PUBLIC_ORIGIN,
            'Content-Type': 'application/json',
            'Cookie': cookie,
        }

        status, _, body = self.request(
            'POST',
            '/drive-api/share',
            json.dumps({'path': '/docs', 'name': 'report.pdf'}).encode('utf-8'),
            headers,
        )
        self.assertEqual(status, 201, body)
        result = json.loads(body.decode('utf-8'))
        share_id = result['id']
        self.assertRegex(share_id, SERVER.UUID_RE)
        self.assertEqual(result['url'], f'https://drive.hmcl-helper.cn/share/{share_id}')
        self.assertEqual(result['expiresAt'], int(self.wall_now) + 86400)

        # Verify persistence and absence of secrets in shares.json.
        raw_disk = self.shares_path.read_text(encoding='utf-8')
        self.assertNotIn(self.openlist_state.expected_token, raw_disk)
        self.assertNotIn('hidden-sharer', raw_disk)
        stored = json.loads(raw_disk)[share_id]
        self.assertEqual(stored['targetPath'], '/139/docs/report.pdf')
        self.assertEqual(stored['name'], 'report.pdf')
        self.assertFalse(stored['isDir'])
        self.assertEqual(stored['createdBy'], 'sharer')
        self.assertEqual(stored['createdAt'], int(self.wall_now))
        self.assertEqual(stored['expiresAt'], int(self.wall_now) + 86400)

        # Hidden entries cannot be shared.
        self.openlist_state.calls.clear()
        for hidden_payload in [
            {'path': '/', 'name': 'AI空间'},
            {'path': '/AI空间', 'name': 'secret.pdf'},
        ]:
            with self.subTest(hidden_payload=hidden_payload):
                status, _, _ = self.request(
                    'POST',
                    '/drive-api/share',
                    json.dumps(hidden_payload).encode('utf-8'),
                    headers,
                )
                self.assertEqual(status, 404)
        self.assertEqual(self.openlist_state.calls, [])

        # Auth and CSRF enforced.
        status, _, _ = self.request(
            'POST',
            '/drive-api/share',
            b'{"path":"/","name":"report.pdf"}',
            {'Origin': SERVER.PUBLIC_ORIGIN, 'Content-Type': 'application/json'},
        )
        self.assertEqual(status, 401)
        status, _, _ = self.request(
            'POST',
            '/drive-api/share',
            b'{"path":"/","name":"report.pdf"}',
            {
                'Origin': 'https://evil.example',
                'Content-Type': 'application/json',
                'Cookie': cookie,
            },
        )
        self.assertEqual(status, 403)

    def test_public_share_file_page_info_and_download(self):
        cookie, _, _ = self.login_as_user(ip='198.51.100.33')
        status, _, body = self.request(
            'POST',
            '/drive-api/share',
            json.dumps({'path': '/docs', 'name': 'report.pdf'}).encode('utf-8'),
            {
                'Origin': SERVER.PUBLIC_ORIGIN,
                'Content-Type': 'application/json',
                'Cookie': cookie,
            },
        )
        self.assertEqual(status, 201)
        share = json.loads(body.decode('utf-8'))
        share_id = share['id']

        # Share SPA page serves index.html with no-store for single-segment routes.
        for page_route in [f'/share/{share_id}', f'/share/{share_id}/']:
            with self.subTest(page_route=page_route):
                status, hdrs, page_body = self.request('GET', page_route)
                self.assertEqual(status, 200)
                self.assertIn(b'<h1>Drive</h1>', page_body)
                self.assertEqual(hdrs['content-type'], 'text/html; charset=utf-8')
                self.assertEqual(hdrs['cache-control'], 'no-store')

        for bad_page, expected_status in [
            ('/share/..', 400),
            ('/share/%2e%2e', 400),
            ('/share/a\\b', 400),
            ('/share/a%00b', 400),
            ('/share/a/b', 404),
            ('/share/', 404),
        ]:
            with self.subTest(bad_page=bad_page):
                status, _, _ = self.request('GET', bad_page)
                self.assertEqual(status, expected_status)

        # Public file share info works without session cookie and hides internal metadata.
        status, _, info_body = self.request('GET', f'/drive-api/public/share/{share_id}')
        self.assertEqual(status, 200, info_body)
        info = json.loads(info_body.decode('utf-8'))
        self.assertEqual(
            info,
            {
                'id': share_id,
                'name': 'report.pdf',
                'isDir': False,
                'size': 4096,
                'modified': '2026-12-04T00:00:00Z',
                'expiresAt': share['expiresAt'],
            },
        )
        self.assertNotIn('targetPath', info)
        self.assertNotIn('createdBy', info)

        # Public file download returns 302 redirect to CDN raw_url without session cookie.
        status, dl_headers, dl_body = self.request(
            'GET',
            f'/drive-api/public/share/{share_id}/download',
        )
        self.assertEqual(status, 302)
        self.assertEqual(dl_body, b'')
        self.assertEqual(
            dl_headers['location'],
            'https://cdn.example.com/signed/report.pdf?sig=abc',
        )
        self.assertEqual(dl_headers['cache-control'], 'no-store')
        self.assertEqual(dl_headers['referrer-policy'], 'no-referrer')

    def test_public_share_folder_listing_jail_and_download(self):
        self.openlist_state.get_by_path['/139/docs/shared-dir'] = {
            'code': 200,
            'message': 'success',
            'data': {'name': 'shared-dir', 'is_dir': True, 'size': 0, 'modified': ''},
        }
        self.openlist_state.get_by_path['/139/docs/shared-dir/sub/a.txt'] = {
            'code': 200,
            'message': 'success',
            'data': {
                'name': 'a.txt',
                'is_dir': False,
                'size': 55,
                'modified': '2026-12-04T01:00:00Z',
                'raw_url': 'https://cdn.example.com/signed/a.txt',
            },
        }
        cookie, _, _ = self.login_as_user(ip='198.51.100.34')
        status, _, body = self.request(
            'POST',
            '/drive-api/share',
            json.dumps({'path': '/docs', 'name': 'shared-dir'}).encode('utf-8'),
            {
                'Origin': SERVER.PUBLIC_ORIGIN,
                'Content-Type': 'application/json',
                'Cookie': cookie,
            },
        )
        self.assertEqual(status, 201)
        share = json.loads(body.decode('utf-8'))
        share_id = share['id']

        # Public folder listing inside shared folder works without cookie.
        self.openlist_state.calls.clear()
        self.openlist_state.list_items = [
            {'name': 'b.txt', 'is_dir': False, 'size': 20, 'modified': '2026-12-04T00:00:00Z'},
            {'name': 'inner', 'is_dir': True, 'size': 0, 'modified': '2026-12-04T00:00:00Z'},
            {'name': 'a.txt', 'is_dir': False, 'size': 55, 'modified': '2026-12-04T01:00:00Z'},
        ]
        status, _, list_body = self.request(
            'GET',
            f'/drive-api/public/share/{share_id}?path=/sub&refresh=1',
        )
        self.assertEqual(status, 200, list_body)
        data = json.loads(list_body.decode('utf-8'))
        self.assertEqual(data['id'], share_id)
        self.assertEqual(data['name'], 'shared-dir')
        self.assertTrue(data['isDir'])
        self.assertEqual(data['path'], '/sub')
        self.assertEqual([item['name'] for item in data['items']], ['inner', 'a.txt', 'b.txt'])
        self.assertEqual(data['expiresAt'], share['expiresAt'])
        self.assertNotIn('targetPath', data)
        self.assertNotIn('createdBy', data)
        self.assertEqual(
            self.openlist_state.calls[0]['body'],
            {'path': '/139/docs/shared-dir/sub', 'refresh': True, 'page': 1, 'per_page': 0},
        )

        # Path traversal outside shared folder is blocked with 400 before OpenList.
        self.openlist_state.calls.clear()
        status, _, _ = self.request(
            'GET',
            f'/drive-api/public/share/{share_id}?path=/../secret',
        )
        self.assertEqual(status, 400)
        status, _, _ = self.request(
            'GET',
            f'/drive-api/public/share/{share_id}/download?path=/../secret.txt',
        )
        self.assertEqual(status, 400)
        self.assertEqual(self.openlist_state.calls, [])

        # Downloading a file inside the shared folder returns 302.
        status, dl_headers, _ = self.request(
            'GET',
            f'/drive-api/public/share/{share_id}/download?path=/sub/a.txt',
        )
        self.assertEqual(status, 302)
        self.assertEqual(dl_headers['location'], 'https://cdn.example.com/signed/a.txt')
        self.assertEqual(
            self.openlist_state.calls[0]['body'],
            {'path': '/139/docs/shared-dir/sub/a.txt'},
        )

        # Downloading the shared folder root returns 400.
        for root_dl in [
            f'/drive-api/public/share/{share_id}/download',
            f'/drive-api/public/share/{share_id}/download?path=/',
        ]:
            with self.subTest(root_dl=root_dl):
                status, _, _ = self.request('GET', root_dl)
                self.assertEqual(status, 400)

    def test_public_share_expiration_pruning_and_invalid_uuids(self):
        # Unknown or malformed UUIDs return 404.
        for bad_id in [
            '00000000-0000-4000-8000-000000000000',
            'not-a-uuid',
            '550E8400-E29B-41D4-A716-446655440000',
        ]:
            with self.subTest(bad_id=bad_id):
                status, _, _ = self.request('GET', f'/drive-api/public/share/{bad_id}')
                self.assertEqual(status, 404)
                status, _, _ = self.request('GET', f'/drive-api/public/share/{bad_id}/download')
                self.assertEqual(status, 404)

        # Create share, verify active before 24h, expired after 24h.
        cookie, _, _ = self.login_as_user(ip='198.51.100.35')
        status, _, body = self.request(
            'POST',
            '/drive-api/share',
            json.dumps({'path': '/docs', 'name': 'report.pdf'}).encode('utf-8'),
            {
                'Origin': SERVER.PUBLIC_ORIGIN,
                'Content-Type': 'application/json',
                'Cookie': cookie,
            },
        )
        self.assertEqual(status, 201)
        first_id = json.loads(body.decode('utf-8'))['id']

        self.wall_now += 86399.0
        status, _, _ = self.request('GET', f'/drive-api/public/share/{first_id}')
        self.assertEqual(status, 200)

        # Advance past 86400s TTL -> both info and download return 404.
        self.wall_now += 2.0
        status, _, _ = self.request('GET', f'/drive-api/public/share/{first_id}')
        self.assertEqual(status, 404)
        status, _, _ = self.request('GET', f'/drive-api/public/share/{first_id}/download')
        self.assertEqual(status, 404)

        # Creating a subsequent share prunes the expired share from shares.json.
        status, _, body = self.request(
            'POST',
            '/drive-api/share',
            json.dumps({'path': '/docs', 'name': 'report.pdf'}).encode('utf-8'),
            {
                'Origin': SERVER.PUBLIC_ORIGIN,
                'Content-Type': 'application/json',
                'Cookie': cookie,
            },
        )
        self.assertEqual(status, 201)
        second_id = json.loads(body.decode('utf-8'))['id']
        persisted = json.loads(self.shares_path.read_text(encoding='utf-8'))
        self.assertNotIn(first_id, persisted)
        self.assertIn(second_id, persisted)


class DeploymentAssetTests(unittest.TestCase):
    def test_unix_lf_line_endings_and_trailing_newline(self):
        for rel in [
            'deploy/deploy.sh',
            'deploy/known_hosts',
            'hmcl-drive-web.service',
            'drive.caddy',
            '.github/workflows/deploy.yml',
            '.gitattributes',
            '.gitignore',
            'AGENTS.md',
            'backend/server.py',
            'tests/test_server.py',
        ]:
            with self.subTest(file=rel):
                raw = (ROOT / rel).read_bytes()
                self.assertNotIn(b'\r\n', raw, f'{rel} must use LF line endings')
                self.assertTrue(raw.endswith(b'\n'), f'{rel} must end with a newline')

    @unittest.skipUnless(BASH, 'Bash is required to check deployment rollback handling')
    def test_deploy_script_syntax_and_rollback(self):
        syntax = subprocess.run(
            [BASH, '-n', 'deploy/deploy.sh'],
            cwd=ROOT,
            capture_output=True,
            text=True,
            timeout=10,
        )
        self.assertEqual(syntax.returncode, 0, syntax.stderr)

        script = (ROOT / 'deploy/deploy.sh').read_text(encoding='utf-8')
        handlers = script[
            script.index('rollback() {'):script.index('for i in "${!targets[@]}"; do\n  install')
        ]
        for trigger, expected in [
            ('false', 1),
            ('kill -HUP $$', 129),
            ('kill -INT $$', 130),
            ('kill -TERM $$', 143),
            ('ROLLBACK_SIGNAL=1; kill -TERM $$', 143),
        ]:
            with self.subTest(trigger=trigger), tempfile.TemporaryDirectory() as temporary:
                folder = Path(temporary)
                (folder / 'backup').mkdir()
                (folder / 'backup/0').write_text('previous server', encoding='utf-8')
                (folder / 'app').write_text('broken server', encoding='utf-8')
                (folder / 'new-file').write_text('untracked file', encoding='utf-8')
                harness = (
                    r'''
set -euo pipefail
backup="$PWD/backup"
targets=("$PWD/app" "$PWD/new-file")
dist_stage=''
dist_old=''
systemctl() {
  printf '%s\n' "$*" >>"$PWD/services"
  if [[ ${ROLLBACK_SIGNAL:-0} == 1 ]]; then kill -TERM $$; fi
}
caddy() { return 0; }
rm() {
  case "${*: -1}" in
    /opt/hmcl-drive-web/*) return 0 ;;
  esac
  command rm "$@"
}
cp() {
  case "${*: -1}" in
    /opt/hmcl-drive-web/*) return 0 ;;
  esac
  command cp "$@"
}
'''
                    + handlers
                    + '\n'
                    + trigger
                    + '\n'
                )
                (folder / 'check.sh').write_text(harness, encoding='utf-8', newline='\n')
                result = subprocess.run(
                    [BASH, 'check.sh'],
                    cwd=folder,
                    capture_output=True,
                    text=True,
                    timeout=10,
                )
                self.assertEqual(result.returncode, expected, result.stderr)
                self.assertEqual((folder / 'app').read_text(encoding='utf-8'), 'previous server')
                self.assertFalse((folder / 'new-file').exists())
                commands = (folder / 'services').read_text(encoding='utf-8').splitlines()
                self.assertIn('daemon-reload', commands)
                self.assertIn('reload caddy', commands)


if __name__ == '__main__':
    unittest.main()
