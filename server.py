#!/usr/bin/env python3
"""中大杯 トーナメントシステムのサーバー

Python の標準ライブラリだけで動きます（追加のインストールは不要）。

  python server.py          このパソコンだけで使う（運営画面と表示画面を同じPCで開く）
  python server.py --lan    スマホや別のPCからも開けるようにする（操作には暗証番号が必要）

大会の状態は data/state.json に保存し、変更のたびに data/backups/ にも残します。
"""

from __future__ import annotations

import argparse
import json
import os
import queue
import secrets
import socket
import sys
import threading
import time
import unicodedata
import webbrowser
from datetime import datetime
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import unquote, urlparse

ROOT = Path(__file__).resolve().parent
PUBLIC = (ROOT / "public").resolve()
MAX_BODY = 2 * 1024 * 1024  # 受け付けるデータの上限（大会データは数十KB程度）
HISTORY_LIMIT = 200  # 「元に戻す」で戻れる回数
BACKUP_LIMIT = 500  # data/backups に残すファイルの数
PING_SECONDS = 15  # 表示画面との接続を保つための合図の間隔
PIN_TRIES = 10  # 暗証番号を続けて間違えられる回数
PIN_WAIT_SECONDS = 30  # 続けて間違えたあと、その端末からの操作を受け付けない時間（くり返すたびに倍にする）
PIN_WAIT_MAX = 600

MIME = {
    ".html": "text/html; charset=utf-8",
    ".js": "text/javascript; charset=utf-8",
    ".css": "text/css; charset=utf-8",
    ".json": "application/json; charset=utf-8",
    ".svg": "image/svg+xml",
    ".png": "image/png",
    ".ico": "image/x-icon",
    ".woff2": "font/woff2",
    ".txt": "text/plain; charset=utf-8",
}


_log_queue: queue.Queue = queue.Queue()


def _log_worker() -> None:
    while True:
        message = _log_queue.get()
        try:
            print(message, flush=True)
        except Exception:  # noqa: BLE001  表示できなくても、サーバーは止めない
            pass
        finally:
            _log_queue.task_done()


# 黒い画面への表示は別のスレッドで行う。黒い画面をクリックして文字を選んでいる間は
# Windows が表示を止めるので、保存の処理の中で直接表示すると、運営画面への返事まで止まってしまう
threading.Thread(target=_log_worker, name="log", daemon=True).start()


def log(message: str) -> None:
    _log_queue.put(f"[{datetime.now():%H:%M:%S}] {message}")


def flush_log(timeout: float = 2.0) -> None:
    """表示待ちの記録を出し切る（起動時の案内と順番が入れ替わらないように。止まっているときは待ちすぎない）"""
    deadline = time.monotonic() + timeout
    while _log_queue.unfinished_tasks and time.monotonic() < deadline:
        time.sleep(0.01)


def fix_text(value):
    """ペアになっていないサロゲート（絵文字を途中で切ったかけらなど、壊れた文字）を「�」に置き換える。
    そのままだと UTF-8 で書き出せず、保存にも画面への通知にも失敗して、全部の画面が止まってしまう"""
    if isinstance(value, str):
        return value.encode("utf-16", "surrogatepass").decode("utf-16", "replace")
    if isinstance(value, list):
        return [fix_text(v) for v in value]
    if isinstance(value, dict):
        return {fix_text(k): fix_text(v) for k, v in value.items()}
    return value


def _no_constant(name: str):
    # NaN や Infinity はブラウザの JSON で読めないので受け付けない
    raise ValueError(f"{name} は使えません")


def normalize_pin(pin: str | None) -> str:
    """暗証番号は全角で入力しても同じにする（「１２３４」→「1234」）"""
    return unicodedata.normalize("NFKC", pin or "").strip()


class Store:
    """大会の状態を1つだけ持つ。保存・元に戻す・変更の通知を担当する。

    状態の中身（ロボット・試合結果など）はブラウザ側のプログラムが決める。
    サーバーは rev（何回目の保存か）で、古い画面からの上書きを防ぐ。
    epoch はサーバーを起動するたびに変わる印（画面側で、古い通知と起動し直しを見分けるため）。
    """

    def __init__(self, data_dir: Path):
        self.data_dir = Path(data_dir)
        self.path = self.data_dir / "state.json"
        self.backup_dir = self.data_dir / "backups"
        self.lock = threading.Lock()
        self.listeners: set[queue.Queue] = set()
        self.history: list = []
        self.rev = 0
        self.state = None
        self.epoch = secrets.token_hex(4)
        self._load()

    def _load(self) -> None:
        if not self.path.exists():
            return
        try:
            doc = json.loads(self.path.read_text(encoding="utf-8"), parse_constant=_no_constant)
            self.rev = int(doc.get("rev", 0))
            self.state = fix_text(doc.get("state"))
        except (OSError, ValueError, AttributeError, TypeError) as e:
            broken = self.path.with_name(f"state-broken-{datetime.now():%Y%m%d-%H%M%S}.json")
            try:
                os.replace(self.path, broken)
            except OSError:
                pass
            self.rev, self.state = 0, None
            log(f"[注意] 保存データが読めなかったので {broken.name} に移して、空の状態から始めます（{e}）")

    def _doc(self) -> dict:
        return {"rev": self.rev, "state": self.state, "epoch": self.epoch}

    def snapshot(self) -> dict:
        with self.lock:
            return self._doc()

    def put(self, base_rev: int, state, keep_history: bool = True) -> tuple[bool, dict]:
        """base_rev が今の rev と同じときだけ保存する（古い画面からの上書きを防ぐ）"""
        with self.lock:
            if base_rev != self.rev:
                return False, self._doc()
            if keep_history:
                self.history.append(self.state)
                del self.history[:-HISTORY_LIMIT]
            self.state = state
            self.rev += 1
            doc = self._doc()
            self._persist(doc)
            # 通知も鍵を持ったまま送る（同時に保存されても、届く順番が入れ替わらないように）
            self._broadcast(doc)
        return True, doc

    def undo(self) -> tuple[bool, dict]:
        with self.lock:
            if not self.history:
                return False, self._doc()
            restored = self.history.pop()
            # プロジェクターの表示の切り替え（元に戻す対象にしていない操作）は、元に戻しても今のままにする
            if isinstance(restored, dict) and isinstance(self.state, dict) and "display" in self.state:
                restored = {**restored, "display": self.state["display"]}
            self.state = restored
            self.rev += 1
            doc = self._doc()
            self._persist(doc)
            self._broadcast(doc)
        return True, doc

    def _persist(self, doc: dict) -> None:
        text = json.dumps({"rev": doc["rev"], "state": doc["state"]}, ensure_ascii=False, indent=1)
        try:
            self.data_dir.mkdir(parents=True, exist_ok=True)
            tmp = self.path.with_name("state.json.tmp")
            tmp.write_text(text, encoding="utf-8")
            for attempt in range(10):
                try:
                    os.replace(tmp, self.path)
                    break
                except PermissionError:
                    # OneDrive やウイルス対策ソフトがファイルを一瞬つかんでいることがある
                    time.sleep(0.05 * (attempt + 1))
            else:
                log("[注意] state.json を更新できませんでした（バックアップには保存しています）")
        except OSError as e:
            log(f"[注意] 保存に失敗しました: {e}")
        self._backup(text, doc["rev"])

    def _backup(self, text: str, rev: int) -> None:
        try:
            self.backup_dir.mkdir(parents=True, exist_ok=True)
            (self.backup_dir / f"{datetime.now():%Y%m%d-%H%M%S}-r{rev:05d}.json").write_text(text, encoding="utf-8")
            for old in sorted(self.backup_dir.glob("*.json"))[:-BACKUP_LIMIT]:
                old.unlink(missing_ok=True)
        except OSError as e:
            log(f"[注意] バックアップを保存できませんでした: {e}")

    def subscribe(self) -> queue.Queue:
        q: queue.Queue = queue.Queue(maxsize=20)
        with self.lock:
            self.listeners.add(q)
        return q

    def unsubscribe(self, q: queue.Queue) -> None:
        with self.lock:
            self.listeners.discard(q)

    def _broadcast(self, doc: dict) -> None:
        """つながっている全画面へ送る（self.lock を持った状態で呼ぶ。待たずにすぐ終わる）"""
        data = json.dumps(doc, ensure_ascii=False)
        for q in self.listeners:
            while True:
                try:
                    q.put_nowait(data)
                    break
                except queue.Full:
                    try:
                        q.get_nowait()  # 届いていない古い通知は捨てて、最新だけ届ける
                    except queue.Empty:
                        pass


class PinGuard:
    """暗証番号の総当たりを防ぐ。同じ端末が続けて間違えたら、しばらく受け付けない"""

    def __init__(self):
        self.lock = threading.Lock()
        # 端末のアドレス → (続けて間違えた回数, 待ちが終わる時刻, 次に待たせる秒数)
        self.misses: dict[str, tuple[int, float, float]] = {}

    def wait_seconds(self, client: str) -> int:
        with self.lock:
            _, until, _ = self.misses.get(client, (0, 0.0, 0.0))
            return max(0, int(until - time.monotonic() + 0.999))

    def miss(self, client: str) -> None:
        with self.lock:
            count, until, penalty = self.misses.get(client, (0, 0.0, PIN_WAIT_SECONDS))
            count += 1
            if count >= PIN_TRIES:
                self.misses[client] = (0, time.monotonic() + penalty, min(penalty * 2, PIN_WAIT_MAX))
            else:
                self.misses[client] = (count, until, penalty)

    def hit(self, client: str) -> None:
        with self.lock:
            self.misses.pop(client, None)


class Handler(BaseHTTPRequestHandler):
    server_version = "ChudaiCup/1.0"
    timeout = 60  # 何も送ってこない接続を、いつまでも待たない
    store: Store
    pin: str | None = None
    lan: bool = False
    guard: PinGuard

    def log_message(self, format, *args):  # noqa: A002  通常のアクセスログは出さない
        pass

    # ---------- 読み取り（誰でも） ----------

    def do_GET(self):
        path = urlparse(self.path).path
        try:
            if path == "/api/state":
                self._json(200, self.store.snapshot())
            elif path == "/api/events":
                self._events()
            elif path == "/api/info":
                self._json(200, {
                    "pinRequired": bool(self.pin),
                    "lan": self.lan,
                    "addresses": lan_addresses() if self.lan else [],
                    "port": self.server.server_address[1],
                })
            else:
                self._static(path)
        except (BrokenPipeError, ConnectionResetError, ConnectionAbortedError):
            pass
        except Exception as e:  # 予期しないエラーでもサーバーは止めない
            log(f"[エラー] {path}: {e!r}")
            self._try_json(500, {"error": "サーバーでエラーが起きました"})

    # ---------- 書き込み（運営画面から） ----------

    def do_PUT(self):
        path = urlparse(self.path).path
        try:
            if path != "/api/state":
                return self._json(404, {"error": "見つかりません"})
            if not self._allowed():
                return None
            body = self._read_json()
            if body is None:
                return None
            state = body.get("state")
            if not isinstance(state, dict):
                return self._json(400, {"error": "保存する内容がありません"})
            state = fix_text(state)
            try:
                base_rev = int(body.get("baseRev"))
            except (TypeError, ValueError):
                return self._json(400, {"error": "baseRev がありません"})
            ok, doc = self.store.put(base_rev, state, keep_history=body.get("history", True) is not False)
            if ok:
                log(f"保存しました（{doc['rev']}回目）")
            return self._json(200 if ok else 409, doc)
        except (BrokenPipeError, ConnectionResetError, ConnectionAbortedError):
            return None
        except Exception as e:
            log(f"[エラー] PUT {path}: {e!r}")
            return self._try_json(500, {"error": "サーバーでエラーが起きました"})

    def do_POST(self):
        path = urlparse(self.path).path
        try:
            if path != "/api/undo":
                return self._json(404, {"error": "見つかりません"})
            if not self._allowed():
                return None
            ok, doc = self.store.undo()
            if ok:
                log(f"元に戻しました（{doc['rev']}回目）")
                return self._json(200, doc)
            return self._json(409, {**doc, "error": "これ以上は戻せません"})
        except (BrokenPipeError, ConnectionResetError, ConnectionAbortedError):
            return None
        except Exception as e:
            log(f"[エラー] POST {path}: {e!r}")
            return self._try_json(500, {"error": "サーバーでエラーが起きました"})

    # ---------- 内部 ----------

    def _allowed(self) -> bool:
        """書き込みを受け付けてよいか。だめなときは、ここで返事まで送る"""
        # 運営画面は必ず JSON で送る。ほかのWebサイトからの書き込み（フォームなど）は JSON で送れないので断る
        if self.headers.get("Content-Type", "").split(";")[0].strip().lower() != "application/json":
            self._json(415, {"error": "運営画面から操作してください"})
            return False
        if not self.pin:
            return True
        client = self.client_address[0]
        wait = self.guard.wait_seconds(client)
        if wait:
            self._json(429, {"error": f"暗証番号を続けて間違えたので、{wait}秒待ってからもう一度操作してください"})
            return False
        given = normalize_pin(fix_text(unquote(self.headers.get("X-Operator-Pin", ""))))
        if not secrets.compare_digest(given.encode("utf-8"), self.pin.encode("utf-8")):
            if given:  # まだ入力していない（空の）ときは、間違えた回数に数えない
                self.guard.miss(client)
            self._json(401, {"error": "暗証番号が違います"})
            return False
        self.guard.hit(client)
        return True

    def _read_json(self):
        try:
            length = int(self.headers.get("Content-Length") or 0)
        except ValueError:
            length = 0
        if length <= 0:
            self._json(400, {"error": "送られてきた内容が空です"})
            return None
        if length > MAX_BODY:
            self._json(413, {"error": "送られてきた内容が大きすぎます"})
            return None
        try:
            body = json.loads(self.rfile.read(length).decode("utf-8"), parse_constant=_no_constant)
        except (UnicodeDecodeError, ValueError):
            self._json(400, {"error": "送られてきた内容を読めませんでした"})
            return None
        if not isinstance(body, dict):
            self._json(400, {"error": "送られてきた内容の形が正しくありません"})
            return None
        return body

    def _json(self, code: int, obj) -> None:
        data = json.dumps(obj, ensure_ascii=False).encode("utf-8")
        self.send_response(code)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(data)))
        self.send_header("Cache-Control", "no-store")
        self.end_headers()
        self.wfile.write(data)

    def _try_json(self, code: int, obj) -> None:
        try:
            self._json(code, obj)
        except OSError:
            pass

    def _static(self, path: str) -> None:
        if path in ("", "/"):
            path = "/index.html"
        try:
            target = (PUBLIC / unquote(path).lstrip("/")).resolve()
        except (OSError, ValueError):
            target = None
        if target is None or not target.is_relative_to(PUBLIC) or not target.is_file():
            data = "見つかりません".encode("utf-8")
            self.send_response(404)
            self.send_header("Content-Type", "text/plain; charset=utf-8")
            self.send_header("Content-Length", str(len(data)))
            self.end_headers()
            self.wfile.write(data)
            return
        data = target.read_bytes()
        self.send_response(200)
        self.send_header("Content-Type", MIME.get(target.suffix.lower(), "application/octet-stream"))
        self.send_header("Content-Length", str(len(data)))
        self.send_header("Cache-Control", "no-store")
        self.end_headers()
        self.wfile.write(data)

    def _events(self) -> None:
        """Server-Sent Events: 状態が変わるたびに、つながっている全画面へ送る"""
        self.send_response(200)
        self.send_header("Content-Type", "text/event-stream; charset=utf-8")
        self.send_header("Cache-Control", "no-store")
        self.send_header("X-Accel-Buffering", "no")
        self.end_headers()
        q = self.store.subscribe()
        try:
            self.wfile.write(b"retry: 2000\n\n")
            self._send_event(json.dumps(self.store.snapshot(), ensure_ascii=False))
            while True:
                try:
                    data = q.get(timeout=PING_SECONDS)
                except queue.Empty:
                    self.wfile.write(b": ping\n\n")
                    self.wfile.flush()
                    continue
                self._send_event(data)
        except (BrokenPipeError, ConnectionResetError, ConnectionAbortedError, OSError):
            pass
        finally:
            self.store.unsubscribe(q)
            self.close_connection = True

    def _send_event(self, data: str) -> None:
        self.wfile.write(f"event: state\ndata: {data}\n\n".encode("utf-8"))
        self.wfile.flush()


class Server(ThreadingHTTPServer):
    daemon_threads = True
    block_on_close = False  # 表示画面がつながったままでも、すぐ終了できるように
    # Windows では SO_REUSEADDR を付けると、同じポートでサーバーを2つ起動できてしまう
    # （start.bat を2回押す・start.bat を閉じずに start-lan.bat を押す など）。
    # 2つ動くと画面ごとに別のサーバーにつながって記録がずれるので、2つ目は起動できないようにする
    allow_reuse_address = os.name != "nt"

    def server_bind(self):
        if os.name == "nt" and hasattr(socket, "SO_EXCLUSIVEADDRUSE"):
            self.socket.setsockopt(socket.SOL_SOCKET, socket.SO_EXCLUSIVEADDRUSE, 1)
        super().server_bind()


class Server6(Server):
    """IPv6 の受け口（IPv4 は Server が受け付けるので、こちらは IPv6 だけ）"""

    address_family = socket.AF_INET6

    def server_bind(self):
        try:
            self.socket.setsockopt(socket.IPPROTO_IPV6, socket.IPV6_V6ONLY, 1)
        except (OSError, AttributeError):
            pass
        super().server_bind()


def make_handler(store: Store, pin: str | None = None, lan: bool = False) -> type[Handler]:
    """受け口（IPv4・IPv6）で共通に使う処理。暗証番号を間違えた回数も共通で数える"""
    return type("BoundHandler", (Handler,), {"store": store, "pin": normalize_pin(pin) or None, "lan": lan, "guard": PinGuard()})


def make_server(store: Store, host: str, port: int, pin: str | None = None, lan: bool = False, handler: type[Handler] | None = None) -> Server:
    handler = handler or make_handler(store, pin, lan)
    return (Server6 if ":" in host else Server)((host, port), handler)


def lan_addresses() -> list[str]:
    """このパソコンの、同じネットワークの端末から見えるアドレス"""
    found = set()
    try:
        with socket.socket(socket.AF_INET, socket.SOCK_DGRAM) as s:
            s.connect(("10.255.255.255", 1))  # 実際には送信しない（使う経路を調べるだけ）
            found.add(s.getsockname()[0])
    except OSError:
        pass
    try:
        for info in socket.getaddrinfo(socket.gethostname(), None, socket.AF_INET):
            found.add(info[4][0])
    except OSError:
        pass
    return sorted(a for a in found if not a.startswith(("127.", "169.254.")))


def main(argv: list[str] | None = None) -> int:
    for stream in (sys.stdout, sys.stderr):
        try:
            stream.reconfigure(errors="replace")
        except (AttributeError, ValueError):
            pass

    parser = argparse.ArgumentParser(description="中大杯 トーナメントシステムのサーバー")
    parser.add_argument("--port", type=int, default=8000, help="使うポート番号（初期値 8000）")
    parser.add_argument("--lan", action="store_true", help="スマホや別のPCからも開けるようにする")
    parser.add_argument("--pin", help="操作用の暗証番号（--lan のとき。省略すると自動で決めます）")
    parser.add_argument("--no-pin", action="store_true", help="--lan でも暗証番号なしにする（おすすめしません）")
    parser.add_argument("--data", default=str(ROOT / "data"), help="大会データの保存先フォルダ")
    parser.add_argument("--no-browser", action="store_true", help="起動時にブラウザを開かない")
    args = parser.parse_args(argv)

    pin = None
    if args.lan and not args.no_pin:
        pin = normalize_pin(args.pin) or f"{secrets.randbelow(10000):04d}"
    elif args.pin:
        pin = normalize_pin(args.pin) or None

    store = Store(Path(args.data))
    handler = make_handler(store, pin, args.lan)
    host = "0.0.0.0" if args.lan else "127.0.0.1"
    try:
        httpd = make_server(store, host, args.port, handler=handler)
    except OSError as e:
        flush_log()
        print(f"ポート {args.port} を使えませんでした（{e}）。")
        print("すでにサーバーが動いていないか確認するか、--port 8001 のように別の番号を指定してください。")
        return 1
    # ブラウザは localhost を先に IPv6（::1）でつなごうとする。IPv6 でも受け付けないと、
    # 通信のたびに0.3秒ほど待たされる（IPv6 が使えないパソコンでは、IPv4 だけで動く）
    extra = []
    try:
        extra.append(make_server(store, "::" if args.lan else "::1", args.port, handler=handler))
    except OSError:
        pass
    for s in extra:
        threading.Thread(target=s.serve_forever, kwargs={"poll_interval": 0.5}, daemon=True).start()

    flush_log()
    local = f"http://localhost:{args.port}"
    line = "=" * 64
    print(line)
    print("  中大杯 トーナメントシステム（サーバー起動中）")
    print("-" * 64)
    print(f"  運営画面   {local}/operator.html")
    print(f"  表示画面   {local}/display.html   ← プロジェクターに映す")
    if args.lan:
        for addr in lan_addresses():
            print(f"  別の端末から  http://{addr}:{args.port}/")
        print(f"  操作用の暗証番号  {pin}" if pin else "  操作用の暗証番号  なし（同じネットワークの誰でも操作できます）")
    print(f"  保存先     {store.data_dir}")
    print("  終了するには、この画面で Ctrl + C を押してください")
    print(line, flush=True)

    if not args.no_browser:
        threading.Timer(0.8, webbrowser.open, args=(f"{local}/operator.html",)).start()
    try:
        httpd.serve_forever(poll_interval=0.5)
    except KeyboardInterrupt:
        print("\n終了します", flush=True)
    finally:
        httpd.server_close()
        for s in extra:
            s.server_close()
    return 0


if __name__ == "__main__":
    sys.exit(main())
