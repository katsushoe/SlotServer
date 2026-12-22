"""テスト用の入口（Python 版）。使い方: python server.py <ポート>。ユーザーはヘッダー X-Test-User の番号"""
import http.server
import json
import os
import sys
import urllib.parse

sys.path.insert(0, os.path.join(os.path.dirname(os.path.abspath(__file__)), '..', 'python'))
import slot_server

store = slot_server.SlotStore(os.environ['SLOT_DB'])


class Handler(http.server.BaseHTTPRequestHandler):
    def do(self):
        url = urllib.parse.urlsplit(self.path)
        body = dict(urllib.parse.parse_qsl(url.query))
        if self.command == 'POST':
            try:
                body = json.loads(self.rfile.read(int(self.headers.get('Content-Length') or 0)))
            except ValueError:
                body = None
        uid = int(self.headers.get('X-Test-User') or 1)
        code, out = store.handle(self.command, url.path[1:], body, {'id': uid, 'name': ['', 'アキ', 'ボブ', '<b>'][uid]})
        data = json.dumps(out).encode()
        self.send_response(code)
        self.send_header('Content-Length', str(len(data)))
        self.end_headers()
        self.wfile.write(data)

    do_GET = do_POST = do

    def log_message(self, *args):
        pass


http.server.ThreadingHTTPServer(('127.0.0.1', int(sys.argv[1])), Handler).serve_forever()
