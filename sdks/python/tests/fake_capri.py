"""A local stand-in for the Trading API: a websockets server speaking binary capri.v1 frames.

Each test passes a handler(ws) that scripts the conversation, using send() and receive().
"""

from __future__ import annotations

import threading
from contextlib import contextmanager

from websockets.exceptions import ConnectionClosed
from websockets.sync.server import serve

from stockintel._proto import capri_pb2 as pb

SANDBOX_KEY = "si_sb_TESTKEY0000secret0000secret00"
ACCOUNT = pb.AccountMeta(broker_code="SB01", client_code="C1001", status=pb.ACCOUNT_STATUS_ACTIVE)
QUOTAS = pb.Quotas(
    orders_per_day=100,
    api_requests_per_minute=60,
    distinct_symbols_per_day=-1,
    order_types=[pb.ORDER_TYPE_MARKET, pb.ORDER_TYPE_LIMIT],
    good_till_cancelled=True,
    gtc_active_orders=10,
)


def send(ws, request_id: str = "", **payload) -> None:
    ws.send(pb.ServerFrame(request_id=request_id, **payload).SerializeToString())


def receive(ws) -> pb.ClientFrame:
    return pb.ClientFrame.FromString(ws.recv(timeout=5))


def welcome(**fields) -> pb.Welcome:
    if fields.get("otp_required"):
        return pb.Welcome(environment="sandbox", has_email=True, **fields)
    return pb.Welcome(environment="sandbox", accounts=[ACCOUNT], quotas=QUOTAS, **fields)


@contextmanager
def fake_capri(handler):
    """Serve handler on a free local port; yields the ws:// URL.

    The last client's request headers are kept in fake_capri.headers, the number of
    connections in fake_capri.connections."""
    fake_capri.connections = 0

    def on_connect(ws):
        fake_capri.headers = ws.request.headers
        fake_capri.connections += 1
        handler(ws)
        try:
            ws.recv(timeout=5)  # stay open until the client closes
        except ConnectionClosed:
            pass

    with serve(on_connect, "127.0.0.1", 0, subprotocols=["capri.v1"], compression=None) as server:
        threading.Thread(target=server.serve_forever, daemon=True).start()
        url = f"ws://127.0.0.1:{server.socket.getsockname()[1]}/ws/v1"
        yield url
        server.shutdown()


def drain(ws, seen: list, done: threading.Event) -> None:
    """Record every further client frame until the client closes, then set done."""
    try:
        while True:
            seen.append(receive(ws))
    except (ConnectionClosed, TimeoutError):
        pass
    finally:
        done.set()


@contextmanager
def refusing_capri(status: int, body: str):
    """A server that refuses every upgrade with this HTTP status and body; yields (url, attempts)."""
    attempts = []

    def refuse(conn, request):
        attempts.append(request)
        return conn.respond(status, body)

    with serve(lambda ws: None, "127.0.0.1", 0, process_request=refuse) as server:
        threading.Thread(target=server.serve_forever, daemon=True).start()
        yield f"ws://127.0.0.1:{server.socket.getsockname()[1]}/ws/v1", attempts
        server.shutdown()


@contextmanager
def silenceable(url):
    """A TCP relay in front of url; yields (relay url, silence). After silence.set() it passes
    nothing on in either direction but keeps both sockets open: a network gone quiet."""
    import socket

    silence = threading.Event()
    host, port = url.split("//")[1].split("/")[0].split(":")
    listener = socket.create_server(("127.0.0.1", 0))

    def pump(src, dst):
        try:
            while data := src.recv(65536):
                if not silence.is_set():
                    dst.sendall(data)
        except OSError:
            pass
        finally:
            dst.close()  # once one side has given up, end the other so the test can finish

    def accept():
        client, _ = listener.accept()
        server = socket.create_connection((host, int(port)))
        threading.Thread(target=pump, args=(client, server), daemon=True).start()
        threading.Thread(target=pump, args=(server, client), daemon=True).start()

    threading.Thread(target=accept, daemon=True).start()
    yield url.replace(f":{port}/", f":{listener.getsockname()[1]}/"), silence
    listener.close()
