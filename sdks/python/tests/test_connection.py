import logging
import os
import socket
import threading
import time

import pytest

import stockintel
from stockintel._proto import capri_pb2 as pb
from stockintel.errors import KEY_REFUSED

from fake_capri import ACCOUNT, QUOTAS, SANDBOX_KEY, fake_capri, receive, refusing_capri, send, silenceable, welcome
from test_orders_place import ACK, answer_handler, error, place

LIVE_KEY = "si_lv_" + SANDBOX_KEY[6:]


@pytest.mark.parametrize("status, body, message", [
    (401, "unauthorized\n", KEY_REFUSED),
    (403, "not_eligible\n", "This key can't trade: open a brokerage account through StockIntel first."),
    (403, "invalid_plan\n", "This key can't trade: your Trading API plan is not active."),
    (403, "ip_not_allowed\n",
     "This key can't be used from this computer: its IP address is not on the key's allowed list."),
])
def test_ac08_refused_key_names_the_reason_and_does_not_retry(status, body, message):
    with refusing_capri(status, body) as (url, attempts):
        with pytest.raises(stockintel.AccessDenied) as raised:
            stockintel.connect(SANDBOX_KEY, url=url)
    assert str(raised.value) == message
    assert len(attempts) == 1


def test_server_side_failure_at_connect_says_unavailable_and_does_not_retry():
    with refusing_capri(502, "bad gateway\n") as (url, attempts):
        with pytest.raises(stockintel.StockIntelError) as raised:
            stockintel.connect(SANDBOX_KEY, url=url)
    assert str(raised.value) == "The Trading API is unavailable. Try again later. (HTTP 502)"
    assert len(attempts) == 1


def placed_then(after):
    """Acknowledge one order, then call after(ws)."""
    return answer_handler(ACK, after=after)


def lost_while_following(after):
    """Place an order, let the server drop the connection, and return (error from updates(), next call's error)."""
    handler = placed_then(after)
    with fake_capri(handler) as url:
        client = stockintel.connect(SANDBOX_KEY, url=url, quiet=True)
        order = client.place_order("OGDC", "buy", 1000, 100.0, "1234")
        with pytest.raises(stockintel.ConnectionLost) as during:
            list(order.updates())
        with pytest.raises(stockintel.ConnectionLost) as next_call:
            client.place_order("OGDC", "buy", 1000, 100.0, "1234")
        connections = fake_capri.connections
    assert connections == 1  # never reconnected
    assert [f.WhichOneof("command") for f in handler.seen] == ["place_order"]  # the second order was not sent
    assert str(next_call.value) == str(during.value)
    return str(during.value)


def test_ac24_missed_heartbeat_says_the_connection_stopped_responding():
    message = lost_while_following(lambda ws: ws.close(1001, "PING_TIMEOUT"))
    assert message == (
        "Connection lost: the connection stopped responding. The package does not reconnect on its own. "
        "Check your orders in StockIntel before connecting again."
    )


def test_ac24_server_restart_says_the_server_is_restarting():
    assert lost_while_following(lambda ws: ws.close(1001, "GOING_AWAY")).startswith(
        "Connection lost: the server is restarting.")


def test_ac24_network_drop_says_connection_lost():
    assert lost_while_following(lambda ws: ws.socket.shutdown(socket.SHUT_RDWR)).startswith(
        "Connection lost: the network connection dropped.")


@pytest.mark.parametrize("code, why", [
    (4000, "the Trading API could not read a message from this program"),
    (4001, "the key was refused while the emailed code was being entered"),
    (4004, "this program did not read updates fast enough"),
    (1011, "the server had an internal error"),
])
def test_ac24_close_codes_say_why(code, why):
    assert lost_while_following(lambda ws: ws.close(code)).startswith(f"Connection lost: {why}.")


def test_ac24_network_gone_silent_without_closing_is_reported(monkeypatch):
    monkeypatch.setattr(stockintel.client, "KEEPALIVE", 0.2)
    with fake_capri(placed_then(None)) as url, silenceable(url) as (relay, silence):
        client = stockintel.connect(SANDBOX_KEY, url=relay, quiet=True)
        order = client.place_order("OGDC", "buy", 1000, 100.0, "1234")
        silence.set()
        started = time.monotonic()
        with pytest.raises(stockintel.ConnectionLost, match="^Connection lost: the network connection dropped."):
            list(order.updates())
        assert time.monotonic() - started < 3


def test_pings_are_answered_and_no_update_lost_while_the_program_does_not_read():
    pong = threading.Event()

    def burst(ws):
        for i in range(40):  # well past websockets' 16-message buffer
            send(ws, ws.place_id, execution_event=pb.ExecutionEvent(execution=pb.OrderExecution(
                status=pb.ORDER_STATUS_PARTIAL, quantity_executed=i + 1)))
        if ws.ping().wait(2):
            pong.set()
        send(ws, ws.place_id, execution_event=pb.ExecutionEvent(execution=pb.OrderExecution(
            status=pb.ORDER_STATUS_FILLED, quantity_executed=41)))

    def handler(ws):
        send(ws, welcome=welcome())
        ws.place_id = receive(ws).request_id
        send(ws, ws.place_id, place_order=pb.PlaceOrderResponse())
        burst(ws)

    with fake_capri(handler) as url:
        client = stockintel.connect(SANDBOX_KEY, url=url, quiet=True)
        order = client.place_order("OGDC", "buy", 41, 100.0, "1234")
        assert pong.wait(5)  # the program is not reading updates meanwhile
        filled = [u.filled for u in order.updates()]
        client.close()
    assert filled == list(range(1, 42))


def test_ac23_same_key_elsewhere_stops_the_first_copy_and_the_second_keeps_working():
    connections, placed = [], []

    def handler(ws):
        if connections:
            connections[-1].close(4002, "SESSION_SUPERSEDED")  # newest wins
        connections.append(ws)
        send(ws, welcome=welcome())
        frame = receive(ws)
        placed.append(frame)
        send(ws, frame.request_id, place_order=pb.PlaceOrderResponse())

    with fake_capri(handler) as url:
        a = stockintel.connect(SANDBOX_KEY, url=url, quiet=True)
        order_a = a.place_order("OGDC", "buy", 1000, 100.0, "1234")
        b = stockintel.connect(SANDBOX_KEY, url=url, quiet=True)
        with pytest.raises(stockintel.ConnectionLost, match="^Connection lost: this key connected from somewhere else."):
            list(order_a.updates())
        b.place_order("PPL", "buy", 10, 100.0, "1234")
        with pytest.raises(stockintel.ConnectionLost):
            a.place_order("OGDC", "buy", 1000, 100.0, "1234")
        b.close()
        count = fake_capri.connections
    assert count == 2
    assert [f.place_order.symbol for f in placed] == ["OGDC", "PPL"]


@pytest.mark.parametrize("code, reason, start", [
    (pb.ERROR_CODE_UNAUTHENTICATED, "invalid_token", "This key was revoked or has expired."),
    (pb.ERROR_CODE_PERMISSION_DENIED, "invalid_plan", "Your Trading API plan has stopped."),
    (pb.ERROR_CODE_PERMISSION_DENIED, "not_eligible", "Your Trading API plan has stopped."),
])
def test_ac25_key_revoked_or_plan_stopped_while_connected_fails_next_order(code, reason, start):
    raised, order, _ = place(answer_handler(error(code, reason)))
    assert isinstance(raised, stockintel.AccessDenied) and order is None
    assert str(raised) == (
        f"{start} No order was placed. Orders already placed are not cancelled; check them in StockIntel."
    )


ACCOUNT_2 = pb.AccountMeta(broker_code="SB02", client_code="C2002", status=pb.ACCOUNT_STATUS_ACTIVE)
CLOSED_ACCOUNT = pb.AccountMeta(broker_code="SB03", client_code="C3003", status=pb.ACCOUNT_STATUS_UNSPECIFIED)


def accounts_handler(*accounts):
    def handler(ws):
        send(ws, welcome=pb.Welcome(environment="live", accounts=accounts, quotas=QUOTAS))
        frame = receive(ws)
        handler.seen.append(frame)
        send(ws, frame.request_id, place_order=pb.PlaceOrderResponse())
    handler.seen = []
    return handler


def test_ac35_one_active_account_is_used_without_asking():
    handler = accounts_handler(ACCOUNT, CLOSED_ACCOUNT)
    with fake_capri(handler) as url:
        client = stockintel.connect(LIVE_KEY, url=url, quiet=True)
        client.place_order("OGDC", "buy", 10, 100.0, "1234")
        client.close()
    assert client.account.client_code == "C1001"
    assert handler.seen[0].place_order.client_code == "C1001"


def test_ac35_several_active_accounts_send_nothing_and_list_them():
    handler = accounts_handler(ACCOUNT, ACCOUNT_2)
    with fake_capri(handler) as url:
        client = stockintel.connect(LIVE_KEY, url=url, quiet=True)  # connecting is fine
        with pytest.raises(stockintel.ChooseAccount) as raised:
            client.place_order("OGDC", "buy", 10, 100.0, "1234")
        with pytest.raises(stockintel.ChooseAccount):
            client.account
        client.close()
    assert handler.seen == []
    assert str(raised.value) == (
        'This key has more than one active account. Name one with account="<client code>":\n'
        "  broker SB01, client code C1001\n"
        "  broker SB02, client code C2002"
    )


def test_ac35_naming_an_account_by_client_code_uses_it():
    handler = accounts_handler(ACCOUNT, ACCOUNT_2)
    with fake_capri(handler) as url:
        client = stockintel.connect(LIVE_KEY, url=url, quiet=True, account="C2002")
        client.place_order("OGDC", "buy", 10, 100.0, "1234")
        client.close()
    assert handler.seen[0].place_order.client_code == "C2002"


def test_ac27_pin_never_shown_or_logged_and_no_files_written(caplog, tmp_path, monkeypatch):
    pin = "97531"
    monkeypatch.chdir(tmp_path)
    caplog.set_level(logging.DEBUG)
    handler = answer_handler(error(pb.ERROR_CODE_INVALID_PIN))
    with fake_capri(handler) as url:
        client = stockintel.connect(SANDBOX_KEY, url=url)
        with pytest.raises(stockintel.ApiError) as raised:
            client.place_order("OGDC", "buy", 10, 100.0, pin)
        client.close()
    client_side = [r.getMessage() for r in caplog.records if not r.name.startswith("websockets.server")]
    shown = "\n".join([*client_side, str(raised.value), repr(raised.value), repr(client), str(client)])
    assert pin not in shown and SANDBOX_KEY[6:] not in shown
    assert handler.seen[0].place_order.pin == pin  # it was sent, just never shown
    assert os.listdir(tmp_path) == []


def test_ac26_sandbox_and_live_clients_in_one_program_each_send_to_their_own_connection():
    def server(environment):
        def handler(ws):
            send(ws, welcome=pb.Welcome(environment=environment, accounts=[ACCOUNT], quotas=QUOTAS))
            frame = receive(ws)
            handler.seen.append(frame)
            send(ws, frame.request_id, place_order=pb.PlaceOrderResponse())
            send(ws, frame.request_id, execution_event=pb.ExecutionEvent(execution=pb.OrderExecution(
                symbol=frame.place_order.symbol, status=pb.ORDER_STATUS_FILLED, quantity_executed=10)))
        handler.seen = []
        return handler

    sandbox, live = server("sandbox"), server("live")
    with fake_capri(sandbox) as sandbox_url, fake_capri(live) as live_url:
        a = stockintel.connect(SANDBOX_KEY, url=sandbox_url, quiet=True)
        b = stockintel.connect(LIVE_KEY, url=live_url, quiet=True)
        order_b = b.place_order("PPL", "buy", 10, 100.0, "1234")
        order_a = a.place_order("OGDC", "buy", 10, 100.0, "1234")
        updates = [[u.status for u in o.updates()] for o in (order_a, order_b)]
        a.close()
        b.close()
    assert (a.environment, b.environment) == ("sandbox", "live")
    assert [f.place_order.symbol for f in sandbox.seen] == ["OGDC"]
    assert [f.place_order.symbol for f in live.seen] == ["PPL"]
    assert updates == [["filled"], ["filled"]]
