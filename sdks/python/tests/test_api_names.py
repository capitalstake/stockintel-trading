"""Every Python name on the shared list (sdks/api-names.txt) exists on the package."""

import dataclasses
import inspect
from pathlib import Path

import pytest

import stockintel
from stockintel._proto import capri_pb2 as pb
from stockintel.orders import status_name

NAMES = Path(__file__).parents[2] / "api-names.txt"
ROWS = [
    [part.strip() for part in line.split("|")]
    for line in NAMES.read_text().splitlines()
    if line.strip() and not line.startswith("#")
]
# Attributes set in __init__ are only visible on an instance.
SAMPLES = {
    "Client": stockintel.Client("si_sb_test"),
    "Order": stockintel.Order("request"),
    "ApiError": stockintel.ApiError("code", "reason", "message"),
    "LimitReached": stockintel.LimitReached("code", "reason", "message", None),
    "CodeRequired": stockintel.CodeRequired("message", None),
    "ConnectionLost": stockintel.ConnectionLost("why"),
    "ChooseAccount": stockintel.ChooseAccount([]),
}


def resolve(dotted):
    target = stockintel
    for part in dotted.split("."):
        target = getattr(target, part)
    return target


def test_every_row_has_four_columns():
    assert ROWS and all(len(row) == 4 and all(row) for row in ROWS), [r for r in ROWS if len(r) != 4]


@pytest.mark.parametrize("kind,neutral,python,node", [r for r in ROWS if r[0] == "function"])
def test_function(kind, neutral, python, node):
    assert callable(resolve(python))


@pytest.mark.parametrize("kind,neutral,python,node", [r for r in ROWS if r[0] == "option"])
def test_option(kind, neutral, python, node):
    function, keyword = python.split(":")
    assert keyword in inspect.signature(resolve(function)).parameters


@pytest.mark.parametrize("kind,neutral,python,node", [r for r in ROWS if r[0] == "error"])
def test_error(kind, neutral, python, node):
    assert issubclass(resolve(python), stockintel.StockIntelError)


@pytest.mark.parametrize("kind,neutral,python,node", [r for r in ROWS if r[0] == "field"])
def test_field(kind, neutral, python, node):
    owner, attr = python.split(".")
    cls = resolve(owner)
    fields = {f.name for f in dataclasses.fields(cls)} if dataclasses.is_dataclass(cls) else set()
    assert attr in fields or hasattr(cls, attr) or attr in vars(SAMPLES.get(owner, object()))


def test_statuses_match_the_package():
    listed = {python for kind, _, python, node in ROWS if kind == "status"}
    produced = {status_name(value) for value in pb.OrderStatus.values()}
    assert listed == produced
    assert all(python == node for kind, _, python, node in ROWS if kind == "status")
