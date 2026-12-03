# 【補足】このファイルの役割: fixture_server.py のユニットテスト（Python 標準の unittest）。
# 実際にサーバーを起動し、HTTP でエンドポイントを叩いて振る舞いを確認する。
# 実行例: `python3 -m unittest test_fixture_server.py`（このディレクトリで）【推測】。
from __future__ import annotations

import json
import threading
import unittest
from urllib.parse import urlencode
from urllib.request import Request, urlopen

from fixture_server import FixtureServer


class FixtureServerTest(unittest.TestCase):
    # 【補足】各テスト前にサーバーを起動する。ポート 0 を指定すると OS が空きポートを割り当てるので、
    # 他のプロセスとのポート衝突を避けられる。serve_forever はブロックするため、デーモンスレッドで動かす。
    def setUp(self) -> None:
        self.server = FixtureServer(("127.0.0.1", 0))
        self.thread = threading.Thread(target=self.server.serve_forever, daemon=True)
        self.thread.start()
        self.url = f"http://127.0.0.1:{self.server.server_port}"

    # 【補足】各テスト後にサーバーを停止・クローズし、スレッドの終了を最大 2 秒待つ。
    def tearDown(self) -> None:
        self.server.shutdown()
        self.server.server_close()
        self.thread.join(timeout=2)

    def request(self, path: str, *, method: str = "GET", data: bytes | None = None):
        return urlopen(Request(f"{self.url}{path}", method=method, data=data), timeout=2)

    # 【補足】一連の流れを検証する:
    #   1. GET / のページに autofocus があること（サンプルが座標指定なしで入力できる前提）。
    #   2. POST /submit で値を送ると「Action received」が返ること。
    #   3. GET /state が送信値を返すこと（外部検証の根拠になる部分）。
    #   4. POST /reset が 204 を返し、その後 /state が null に戻ること。
    def test_submit_reset_and_state(self) -> None:
        with self.request("/") as response:
            self.assertIn(b"autofocus", response.read())

        data = urlencode({"value": "verified-token"}).encode()
        with self.request("/submit", method="POST", data=data) as response:
            self.assertIn(b"Action received", response.read())

        with self.request("/state") as response:
            self.assertEqual(json.loads(response.read()), {"submitted": "verified-token"})

        with self.request("/reset", method="POST") as response:
            self.assertEqual(response.status, 204)
        with self.request("/state") as response:
            self.assertEqual(json.loads(response.read()), {"submitted": None})


if __name__ == "__main__":
    unittest.main()
