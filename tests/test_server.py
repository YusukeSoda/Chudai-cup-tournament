"""サーバーのテスト（python -m unittest discover -s tests -v）"""

import json
import socket
import sys
import tempfile
import threading
import time
import unittest
import urllib.error
import urllib.parse
import urllib.request
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))
import server  # noqa: E402


class ServerTest(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.data_dir = Path(self.tmp.name)

    def tearDown(self):
        if getattr(self, "httpd", None):
            self.httpd.shutdown()
            self.httpd.server_close()
        self.tmp.cleanup()

    def start(self, pin=None):
        self.store = server.Store(self.data_dir)
        self.httpd = server.make_server(self.store, "127.0.0.1", 0, pin=pin)
        self.base = f"http://127.0.0.1:{self.httpd.server_address[1]}"
        threading.Thread(target=self.httpd.serve_forever, daemon=True).start()

    def request(self, method, path, body=None, headers=None):
        data = None if body is None else json.dumps(body).encode("utf-8")
        req = urllib.request.Request(self.base + path, data=data, method=method, headers={"Content-Type": "application/json", **(headers or {})})
        try:
            with urllib.request.urlopen(req, timeout=5) as res:
                return res.status, res.read(), res.headers
        except urllib.error.HTTPError as e:
            return e.code, e.read(), e.headers

    def json(self, method, path, body=None, headers=None):
        status, raw, _ = self.request(method, path, body, headers)
        return status, json.loads(raw)

    def test_save_and_conflict(self):
        self.start()
        status, doc = self.json("GET", "/api/state")
        self.assertEqual((status, doc["rev"], doc["state"], doc["epoch"]), (200, 0, None, self.store.epoch))
        status, doc = self.json("PUT", "/api/state", {"baseRev": 0, "state": {"title": "A"}})
        self.assertEqual((status, doc["rev"], doc["state"]), (200, 1, {"title": "A"}))
        # 古い rev からの保存は断る（ほかの端末の変更を消さない）
        status, doc = self.json("PUT", "/api/state", {"baseRev": 0, "state": {"title": "B"}})
        self.assertEqual((status, doc["rev"], doc["state"]), (409, 1, {"title": "A"}))
        # 起動し直すと epoch が変わる（画面側で、起動し直しと古い通知を見分ける）
        self.assertNotEqual(server.Store(self.data_dir).epoch, self.store.epoch)

    def test_undo(self):
        self.start()
        self.json("PUT", "/api/state", {"baseRev": 0, "state": {"n": 1}})
        self.json("PUT", "/api/state", {"baseRev": 1, "state": {"n": 2}})
        self.json("PUT", "/api/state", {"baseRev": 2, "state": {"n": 3}, "history": False})
        status, doc = self.json("POST", "/api/undo")
        # history: false の保存（表示の切り替えなど）は戻す対象にしない
        self.assertEqual((status, doc["state"]), (200, {"n": 1}))
        status, doc = self.json("POST", "/api/undo")
        self.assertEqual((status, doc["state"]), (200, None))
        status, doc = self.json("POST", "/api/undo")
        self.assertEqual(status, 409)

    def test_undo_keeps_display(self):
        self.start()
        self.json("PUT", "/api/state", {"baseRev": 0, "state": {"n": 0, "display": {"screen": "auto"}}})
        self.json("PUT", "/api/state", {"baseRev": 1, "state": {"n": 1, "display": {"screen": "auto"}}})
        # 結果を記録したあとに表示を切り替え、元に戻す → 結果だけ戻り、表示はそのまま
        self.json("PUT", "/api/state", {"baseRev": 2, "state": {"n": 1, "display": {"screen": "bracket"}}, "history": False})
        status, doc = self.json("POST", "/api/undo")
        self.assertEqual((status, doc["state"]), (200, {"n": 0, "display": {"screen": "bracket"}}))

    def test_persistence_and_backups(self):
        self.start()
        self.json("PUT", "/api/state", {"baseRev": 0, "state": {"robots": ["ガンテツ"]}})
        reloaded = server.Store(self.data_dir)
        self.assertEqual((reloaded.rev, reloaded.state), (1, {"robots": ["ガンテツ"]}))
        backups = list((self.data_dir / "backups").glob("*.json"))
        self.assertEqual(len(backups), 1)
        saved = json.loads(backups[0].read_text(encoding="utf-8"))
        self.assertEqual(saved, {"rev": 1, "state": {"robots": ["ガンテツ"]}})

    def test_broken_characters_are_replaced(self):
        self.start()
        # ブラウザの JSON.stringify は、ペアになっていないサロゲート（絵文字のかけら）を \ud83e のまま送ってくる
        status, doc = self.json("PUT", "/api/state", {"baseRev": 0, "state": {"title": "中大杯", "robots": [{"id": "r1", "name": "ロボ\ud83e"}], "ロ\udd16": 1}})
        self.assertEqual(status, 200)
        self.assertEqual(doc["state"], {"title": "中大杯", "robots": [{"id": "r1", "name": "ロボ�"}], "ロ�": 1})
        # 保存・読み取り・画面への通知がどれも続けられる
        self.assertEqual(self.json("GET", "/api/state")[1]["state"]["robots"][0]["name"], "ロボ�")
        self.assertIn("ロボ�", (self.data_dir / "state.json").read_text(encoding="utf-8"))
        # 絵文字（ペアになっているもの）はそのまま
        status, doc = self.json("PUT", "/api/state", {"baseRev": 1, "state": {"title": "🤖中大杯"}})
        self.assertEqual((status, doc["state"]["title"]), (200, "🤖中大杯"))

    def test_values_browsers_cannot_read_are_rejected(self):
        self.start()
        self.json("PUT", "/api/state", {"baseRev": 0, "state": {"n": 1}})
        for bad in (float("nan"), float("inf")):
            status, doc = self.json("PUT", "/api/state", {"baseRev": 1, "state": {"n": bad}})
            self.assertEqual(status, 400)
        self.assertEqual((self.store.rev, self.json("GET", "/api/state")[1]["state"]), (1, {"n": 1}))

    def test_state_file_with_broken_characters_is_repaired(self):
        (self.data_dir / "state.json").write_text('{"rev": 3, "state": {"title": "\\ud800中大杯"}}', encoding="utf-8")
        store = server.Store(self.data_dir)
        # 捨てずに、壊れた文字だけ置き換えて続きから使う
        self.assertEqual((store.rev, store.state), (3, {"title": "�中大杯"}))
        self.assertEqual(list(self.data_dir.glob("state-broken-*.json")), [])

    def test_full_width_pin(self):
        self.start(pin="1234")
        full = urllib.parse.quote("１２３４")
        self.assertEqual(self.json("PUT", "/api/state", {"baseRev": 0, "state": {}}, {"X-Operator-Pin": full})[0], 200)
        # 起動するときに全角で指定しても、半角で入力できる
        self.httpd.shutdown()
        self.httpd.server_close()
        self.start(pin="５６７８")
        # 409 = 暗証番号は通った（起動し直したばかりで、戻せる操作がない）
        self.assertEqual(self.json("POST", "/api/undo", headers={"X-Operator-Pin": "5678"})[0], 409)
        self.assertEqual(self.json("POST", "/api/undo", headers={"X-Operator-Pin": "0000"})[0], 401)

    def test_broken_file_is_moved_aside(self):
        (self.data_dir / "state.json").write_text("{壊れたデータ", encoding="utf-8")
        store = server.Store(self.data_dir)
        self.assertEqual((store.rev, store.state), (0, None))
        self.assertEqual(len(list(self.data_dir.glob("state-broken-*.json"))), 1)

    def test_pin(self):
        self.start(pin="1234")
        self.assertEqual(self.json("PUT", "/api/state", {"baseRev": 0, "state": {}})[0], 401)
        self.assertEqual(self.json("PUT", "/api/state", {"baseRev": 0, "state": {}}, {"X-Operator-Pin": "9999"})[0], 401)
        self.assertEqual(self.json("PUT", "/api/state", {"baseRev": 0, "state": {}}, {"X-Operator-Pin": "1234"})[0], 200)
        self.assertEqual(self.json("POST", "/api/undo")[0], 401)
        # 読み取り（表示画面）は暗証番号なしでよい
        self.assertEqual(self.json("GET", "/api/state")[0], 200)
        self.assertTrue(self.json("GET", "/api/info")[1]["pinRequired"])

    def test_pin_guessing_is_slowed_down(self):
        self.start(pin="1234")
        wrong = {"X-Operator-Pin": "0000"}
        # まだ入力していない（空の）ときは、間違えた回数に数えない
        for _ in range(server.PIN_TRIES + 2):
            self.assertEqual(self.json("POST", "/api/undo")[0], 401)
        for _ in range(server.PIN_TRIES - 1):
            self.assertEqual(self.json("POST", "/api/undo", headers=wrong)[0], 401)
        # 正しい番号を入れれば、間違えた回数は数え直し
        self.assertEqual(self.json("POST", "/api/undo", headers={"X-Operator-Pin": "1234"})[0], 409)
        for _ in range(server.PIN_TRIES):
            self.json("POST", "/api/undo", headers=wrong)
        # 続けて間違えたら、正しい番号でもしばらく受け付けない
        status, doc = self.json("POST", "/api/undo", headers={"X-Operator-Pin": "1234"})
        self.assertEqual(status, 429)
        self.assertIn("待って", doc["error"])
        self.assertEqual(self.json("GET", "/api/state")[0], 200)

    def test_pin_wait_doubles(self):
        guard = server.PinGuard()
        waits = []
        for _ in range(4):
            for _ in range(server.PIN_TRIES):
                guard.miss("192.168.0.9")
            waits.append(guard.wait_seconds("192.168.0.9"))
            count, _, penalty = guard.misses["192.168.0.9"]
            guard.misses["192.168.0.9"] = (count, 0.0, penalty)  # 待ち時間が終わったことにする
        self.assertEqual(waits, [30, 60, 120, 240])
        self.assertEqual(guard.wait_seconds("192.168.0.8"), 0)  # ほかの端末は待たされない
        guard.hit("192.168.0.9")
        self.assertEqual(guard.wait_seconds("192.168.0.9"), 0)

    def test_rejects_writes_from_other_sites(self):
        self.start()
        self.json("PUT", "/api/state", {"baseRev": 0, "state": {"n": 1}})
        # ほかのWebサイトのフォームなどから送られる形（JSON ではない）は断る
        for content_type in ("text/plain", "application/x-www-form-urlencoded", "multipart/form-data; boundary=x"):
            status, _, _ = self.request("POST", "/api/undo", headers={"Content-Type": content_type})
            self.assertEqual(status, 415, content_type)
        self.assertEqual(self.store.snapshot()["state"], {"n": 1})

    def test_second_server_on_same_port_fails(self):
        self.start()
        port = self.httpd.server_address[1]
        # 2つ目を起動すると、画面ごとに別のサーバーにつながってしまうので、起動できないこと
        with self.assertRaises(OSError):
            server.make_server(server.Store(self.data_dir), "127.0.0.1", port)

    def test_blocked_console_does_not_stop_saving(self):
        self.start()
        gate = threading.Event()

        class StuckConsole:  # 黒い画面の文字を選んでいる間と同じく、書き込みが終わらない
            def write(self, text):
                gate.wait(10)
                return len(text)

            def flush(self):
                pass

        original = sys.stdout
        sys.stdout = StuckConsole()
        try:
            started = time.monotonic()
            for rev in range(3):
                status, doc = self.json("PUT", "/api/state", {"baseRev": rev, "state": {"n": rev}})
                self.assertEqual((status, doc["rev"]), (200, rev + 1))
            self.assertLess(time.monotonic() - started, 3)
        finally:
            gate.set()
            sys.stdout = original

    def test_bad_requests(self):
        self.start()
        self.assertEqual(self.request("PUT", "/api/state")[0], 400)
        self.assertEqual(self.json("PUT", "/api/state", {"baseRev": 0})[0], 400)
        self.assertEqual(self.json("PUT", "/api/state", {"state": {}})[0], 400)
        self.assertEqual(self.json("PUT", "/api/other", {"baseRev": 0, "state": {}})[0], 404)

    def test_static_files(self):
        self.start()
        status, body, headers = self.request("GET", "/js/tournament.js")
        self.assertEqual(status, 200)
        self.assertTrue(headers["Content-Type"].startswith("text/javascript"))
        status, body, headers = self.request("GET", "/")
        self.assertEqual(status, 200)
        self.assertIn("text/html", headers["Content-Type"])
        # public フォルダの外は見せない
        for path in ("/../server.py", "/%2e%2e/server.py", "/..%5cserver.py"):
            self.assertEqual(self.request("GET", path)[0], 404, path)

    def test_events(self):
        self.start()
        sock = socket.create_connection(("127.0.0.1", self.httpd.server_address[1]), timeout=5)
        try:
            sock.sendall(b"GET /api/events HTTP/1.1\r\nHost: localhost\r\n\r\n")
            reader = sock.makefile("rb")

            def next_event():
                lines = []
                while True:
                    line = reader.readline().decode("utf-8").rstrip("\r\n")
                    if line.startswith("data: "):
                        lines.append(line[6:])
                    elif line == "" and lines:
                        return json.loads("\n".join(lines))

            epoch = self.store.epoch
            self.assertEqual(next_event(), {"rev": 0, "state": None, "epoch": epoch})
            self.json("PUT", "/api/state", {"baseRev": 0, "state": {"phase": "prelim"}})
            self.assertEqual(next_event(), {"rev": 1, "state": {"phase": "prelim"}, "epoch": epoch})
        finally:
            sock.close()


if __name__ == "__main__":
    unittest.main()
