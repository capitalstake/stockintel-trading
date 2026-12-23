import logging
import socket
import threading

import pytest
from websockets.sync.server import serve

import stockintel
from stockintel import client as client_module
from stockintel._proto import capri_pb2 as pb
from stockintel.errors import INVALID_CODE_MESSAGE

from fake_capri import ACCOUNT, QUOTAS, SANDBOX_KEY, fake_capri, receive, send, welcome


def otp_handler(answers):
    """Gated Welcome, then answer each SubmitOtp with the next answer: 'ok' or an ErrorCode."""
    def handler(ws):
        send(ws, welcome=welcome(otp_required=True, otp_message="We emailed a code to a***@example.com."))
        for answer in answers:
            frame = receive(ws)
            assert frame.WhichOneof("command") == "submit_otp"
            if answer == "ok":
                send(ws, frame.request_id, submit_otp=pb.SubmitOtpResponse(
                    environment="sandbox", accounts=[ACCOUNT], quotas=QUOTAS))
            else:
                send(ws, frame.request_id, error=pb.Error(code=answer))
    return handler


def test_ac02_connected_shows_environment_and_order_limits(capsys):
    with fake_capri(lambda ws: send(ws, welcome=welcome())) as url:
        client = stockintel.connect(SANDBOX_KEY, url=url)
        headers = fake_capri.headers
        client.close()
    assert headers["Authorization"] == f"Bearer {SANDBOX_KEY}"
    assert headers["Sec-WebSocket-Protocol"] == "capri.v1"
    assert client.account.client_code == "C1001"
    assert capsys.readouterr().out == (
        "Connected to the StockIntel sandbox.\n"
        "Orders per day: 100\n"
        "Requests per minute: 60\n"
        "Different stocks per day: unlimited\n"
        "Order types: market, limit, GTC\n"
        "Active GTC orders: 10\n"
    )


def test_url_comes_from_environment_when_not_passed(monkeypatch):
    with fake_capri(lambda ws: send(ws, welcome=welcome())) as url:
        monkeypatch.setenv("STOCKINTEL_URL", url)
        stockintel.connect(SANDBOX_KEY, quiet=True).close()
    assert fake_capri.headers["Sec-WebSocket-Protocol"] == "capri.v1"


def test_ac02_live_key_says_live():
    key = "si_lv_" + SANDBOX_KEY[6:]
    with fake_capri(lambda ws: send(ws, welcome=welcome())) as url:
        client = stockintel.connect(key, url=url, quiet=True)
        client.close()
    assert client.summary().startswith("Connected to StockIntel live trading.\n")


def test_ac03_code_asked_at_keyboard_then_connected(monkeypatch, capsys):
    monkeypatch.setattr("builtins.input", lambda prompt: "12345")
    with fake_capri(otp_handler(["ok"])) as url:
        client = stockintel.connect(SANDBOX_KEY, url=url, interactive=True)
        client.close()
    out = capsys.readouterr().out
    assert out.startswith("We emailed a code to a***@example.com.\n")
    assert "Connected to the StockIntel sandbox." in out
    assert "Orders per day: 100" in out


def test_ac04_no_code_asked_when_not_required(monkeypatch):
    monkeypatch.setattr("builtins.input", lambda prompt: pytest.fail("asked for a code"))
    with fake_capri(lambda ws: send(ws, welcome=welcome())) as url:
        stockintel.connect(SANDBOX_KEY, url=url, interactive=True, quiet=True).close()


def test_ac05_no_keyboard_raises_code_required_then_one_call_passes_code(capsys):
    with fake_capri(otp_handler(["ok"])) as url:
        with pytest.raises(stockintel.CodeRequired) as raised:
            stockintel.connect(SANDBOX_KEY, url=url)  # stdin is not a TTY under pytest
        client = raised.value.client
        assert str(raised.value) == "We emailed a code to a***@example.com."
        client.submit_code("12345")
        client.close()
    assert client.account.client_code == "C1001"
    assert "Connected to the StockIntel sandbox." in capsys.readouterr().out


def test_ac06_wrong_code_shows_message_and_asks_again(monkeypatch, capsys):
    codes = iter(["11111", "12345"])
    monkeypatch.setattr("builtins.input", lambda prompt: next(codes))
    with fake_capri(otp_handler([pb.ERROR_CODE_INVALID_OTP, "ok"])) as url:
        stockintel.connect(SANDBOX_KEY, url=url, interactive=True).close()
    out = capsys.readouterr().out
    assert INVALID_CODE_MESSAGE + "\n" in out
    assert "Connected to the StockIntel sandbox." in out


def test_ac06_wrong_code_without_keyboard_raises_with_message():
    assert INVALID_CODE_MESSAGE == (
        "That code is wrong or has expired. If you've entered 5 wrong codes, wait 10 minutes, then try again."
    )
    with fake_capri(otp_handler([pb.ERROR_CODE_INVALID_OTP, "ok"])) as url:
        with pytest.raises(stockintel.CodeRequired) as raised:
            stockintel.connect(SANDBOX_KEY, url=url, quiet=True)
        client = raised.value.client
        with pytest.raises(stockintel.InvalidCode, match="^That code is wrong or has expired"):
            client.submit_code("11111")
        client.submit_code("12345")  # the session is still waiting for a code
        client.close()
    assert client.account is not None


def test_ac07_no_email_on_file_stops_with_settings_message():
    handler = lambda ws: send(ws, welcome=pb.Welcome(otp_required=True, has_email=False))
    with fake_capri(handler) as url:
        with pytest.raises(stockintel.StockIntelError, match="Add an email address in your StockIntel settings, then connect again."):
            stockintel.connect(SANDBOX_KEY, url=url, interactive=True)


def test_ac33_server_that_never_answers_times_out_without_retry():
    attempts = []
    server = socket.create_server(("127.0.0.1", 0))  # TCP connects, never completes the handshake
    port = server.getsockname()[1]
    try:
        with pytest.raises(stockintel.ConnectTimeout, match="^The Trading API didn't answer. Try again later.$"):
            stockintel.connect(SANDBOX_KEY, url=f"ws://127.0.0.1:{port}/ws/v1", timeout=1)
        server.settimeout(0.2)
        while True:
            try:
                attempts.append(server.accept()[0])
            except TimeoutError:
                break
    finally:
        server.close()
    assert len(attempts) == 1


def test_ac33_default_connect_timeout_is_15_seconds():
    assert client_module.DEFAULT_TIMEOUT == 15
    assert stockintel.connect.__kwdefaults__["timeout"] == 15


def client_log(caplog):
    # The fake server's own debug log shows the header it received; only the client side counts.
    return "\n".join(r.getMessage() for r in caplog.records if not r.name.startswith("websockets.server"))


def test_key_never_appears_in_repr_str_logs_or_errors(caplog):
    caplog.set_level(logging.DEBUG)
    with fake_capri(lambda ws: send(ws, welcome=welcome())) as url:
        client = stockintel.connect(SANDBOX_KEY, url=url, quiet=True)
        client.close()
    assert repr(client) == str(client) == "<stockintel.Client sandbox key=si_sb_…>"
    assert SANDBOX_KEY[6:] not in client_log(caplog)

    refuse = lambda conn, request: conn.respond(401, "Unauthorized\n")
    with serve(lambda ws: None, "127.0.0.1", 0, process_request=refuse) as srv:
        threading.Thread(target=srv.serve_forever, daemon=True).start()
        port = srv.socket.getsockname()[1]
        with pytest.raises(stockintel.StockIntelError) as raised:
            stockintel.connect(SANDBOX_KEY, url=f"ws://127.0.0.1:{port}/ws/v1")
        srv.shutdown()
    assert str(raised.value) == stockintel.errors.KEY_REFUSED
    assert SANDBOX_KEY not in str(raised.value) and SANDBOX_KEY not in repr(raised.value)
    assert SANDBOX_KEY[6:] not in client_log(caplog)
