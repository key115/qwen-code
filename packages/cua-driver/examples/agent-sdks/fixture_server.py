"""Serve a deterministic desktop fixture for Cua Driver examples.

The browser page has one autofocus input. Submitting it records the value on a
loopback-only endpoint so examples can verify the GUI action independently of
the driver's own response.
"""
# （上の docstring の訳）Cua Driver のサンプル用に、決定的に振る舞うデスクトップ用フィクスチャを配信する。
# ブラウザのページには autofocus 付きの入力欄が 1 つある。送信すると値がループバック限定の
# エンドポイントに記録されるので、サンプルはドライバ自身の応答とは独立に GUI 操作の成否を検証できる。
# 【補足】このファイルの役割: native_driver.py / native_driver.ts の検証相手となる小さな HTTP サーバー。
# エンドポイント:
#   GET  /        入力フォームのページ（ブラウザで開いておき、エージェントがここに入力する）
#   GET  /state   送信済みの値を JSON で返す（例: {"submitted": "cua-1a2b3c"}、未送信なら null）
#   POST /reset   状態を初期化（204 No Content）
#   POST /submit  フォーム送信先。値を記録して「受け取った」ページを返す
# 127.0.0.1 のみで待ち受けるので外部からはアクセスできない。テストは test_fixture_server.py。

from __future__ import annotations

import argparse
import html
import json
import threading
import webbrowser
from http import HTTPStatus
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import parse_qs


# 【補足】GET / で返す HTML。autofocus により、ページを開くと入力欄にフォーカスが当たり、
# 座標を指定しなくても文字入力 → ENTER で送信できる。
PAGE = """<!doctype html>
<html lang="en">
<meta charset="utf-8">
<title>Cua Driver action fixture</title>
<style>
  body { font: 20px system-ui; display: grid; min-height: 90vh; place-items: center; }
  main { width: min(640px, 85vw); text-align: center; }
  input, button { box-sizing: border-box; font: inherit; margin: 8px; padding: 16px; }
  input { width: min(440px, 75vw); }
  output { display: block; margin-top: 20px; font-family: monospace; }
</style>
<main>
  <h1>Cua Driver action fixture</h1>
  <p>Keep this window focused. The input below has autofocus.</p>
  <form method="post" action="/submit">
    <input name="value" autofocus required aria-label="verification value">
    <button type="submit">Submit</button>
  </form>
  <output>status=waiting</output>
</main>
</html>
"""


# 【補足】送信後のページ。値は html.escape でエスケープし、HTML インジェクションを防ぐ。
# f-string 内の {{ }} は波括弧そのものを出力するためのエスケープ。
def submitted_page(value: str) -> bytes:
    safe = html.escape(value)
    return f"""<!doctype html>
<html lang="en"><meta charset="utf-8"><title>Cua Driver verified</title>
<style>body {{ font: 24px system-ui; display:grid; min-height:90vh; place-items:center; }}</style>
<main><h1>Action received</h1><output>status=submitted:{safe}</output></main>
</html>""".encode()


# 【補足】送信値を保持する状態オブジェクト。ThreadingHTTPServer はリクエストごとに別スレッドで
# 処理するため、threading.Lock で読み書きを排他する（Java の synchronized ブロックに相当）。
class FixtureState:
    def __init__(self) -> None:
        self._lock = threading.Lock()
        self._submitted: str | None = None

    def reset(self) -> None:
        with self._lock:
            self._submitted = None

    def submit(self, value: str) -> None:
        with self._lock:
            self._submitted = value

    def snapshot(self) -> dict[str, str | None]:
        with self._lock:
            return {"submitted": self._submitted}


# 【補足】リクエストハンドラー。標準ライブラリの規約で、HTTP メソッドごとに do_GET / do_POST が呼ばれる
# （名前が規約で決まっているため noqa で命名規則チェックを抑止している）。
# server 属性の型注釈は、self.server が FixtureServer（state を持つ）であることを型チェッカーに伝えるため。
class FixtureHandler(BaseHTTPRequestHandler):
    server: "FixtureServer"

    def do_GET(self) -> None:  # noqa: N802 - BaseHTTPRequestHandler API
        if self.path == "/":
            self._send(HTTPStatus.OK, "text/html; charset=utf-8", PAGE.encode())
            return
        if self.path == "/state":
            payload = json.dumps(self.server.state.snapshot()).encode()
            self._send(HTTPStatus.OK, "application/json", payload)
            return
        self.send_error(HTTPStatus.NOT_FOUND)

    def do_POST(self) -> None:  # noqa: N802 - BaseHTTPRequestHandler API
        if self.path == "/reset":
            self.server.state.reset()
            self._send(HTTPStatus.NO_CONTENT, "text/plain", b"")
            return
        if self.path == "/submit":
            length = int(self.headers.get("Content-Length", "0"))
            values = parse_qs(self.rfile.read(length).decode())
            value = values.get("value", [""])[0]
            if not value:
                self.send_error(HTTPStatus.BAD_REQUEST, "value is required")
                return
            self.server.state.submit(value)
            self._send(HTTPStatus.OK, "text/html; charset=utf-8", submitted_page(value))
            return
        self.send_error(HTTPStatus.NOT_FOUND)

    # 【補足】既定ではアクセスログを標準エラーに出すので、空実装で上書きして出力を抑える。
    def log_message(self, format: str, *args: object) -> None:
        return

    def _send(self, status: HTTPStatus, content_type: str, payload: bytes) -> None:
        self.send_response(status)
        self.send_header("Content-Type", content_type)
        self.send_header("Content-Length", str(len(payload)))
        self.end_headers()
        self.wfile.write(payload)


# 【補足】状態（FixtureState）を 1 つ持つマルチスレッド HTTP サーバー。
class FixtureServer(ThreadingHTTPServer):
    def __init__(self, address: tuple[str, int]) -> None:
        self.state = FixtureState()
        super().__init__(address, FixtureHandler)


def parse_args() -> argparse.Namespace:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--port", type=int, default=8765)
    parser.add_argument("--no-open", action="store_true")
    return parser.parse_args()


# 【補足】127.0.0.1:<port>（既定 8765）で起動し、--no-open が無ければ既定ブラウザでページを開く。
# Ctrl+C（KeyboardInterrupt）で停止し、finally でソケットを閉じる。
def main() -> None:
    args = parse_args()
    server = FixtureServer(("127.0.0.1", args.port))
    url = f"http://127.0.0.1:{server.server_port}/"
    print(f"Fixture ready at {url}", flush=True)
    if not args.no_open:
        webbrowser.open(url)
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        pass
    finally:
        server.server_close()


if __name__ == "__main__":
    main()
