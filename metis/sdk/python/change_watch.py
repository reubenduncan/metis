"""Follow the library change feed through temporary HTTP and transport failures."""

from __future__ import annotations

import re
from collections.abc import Iterator
from email.utils import parsedate_to_datetime
from random import random
from threading import TIMEOUT_MAX, Event
from time import monotonic, time

from urllib3.exceptions import ProtocolError, TimeoutError

from .api.default_api import DefaultApi
from .exceptions import ApiException
from .models.change_receipt import ChangeReceipt


_RETRYABLE = {408, 425, 429, 502, 503, 504}
_MAX_CURSOR = 9223372036854775807


def _retry_after(headers):
    hint = (headers or {}).get("Retry-After", "")
    if re.fullmatch(r"[0-9]{1,10}", hint):
        return int(hint)
    try:
        date = parsedate_to_datetime(hint)
        return max(0, date.timestamp() - time()) if date.tzinfo else 0
    except (ValueError, OverflowError):
        return 0


def _pause(stop, delay):
    until = monotonic() + delay
    while not stop.is_set():
        remaining = until - monotonic()
        if remaining <= 0:
            return
        stop.wait(min(remaining, TIMEOUT_MAX))


def watch_changes(api: DefaultApi, *, after: str, wait: int = 25, stop: Event | None = None) -> Iterator[ChangeReceipt]:
    """Yield consecutive receipts. Setting stop ends the iterator between HTTP requests."""
    if not isinstance(after, str) or not re.fullmatch(r"[0-9]{1,19}", after) or int(after) > _MAX_CURSOR:
        raise ValueError("Pass the last applied change cursor as a decimal string.")
    if type(wait) is not int or not 1 <= wait <= 25:
        raise ValueError("Wait must be an integer from 1 to 25 seconds.")
    stop = stop if stop is not None else Event()
    cursor = int(after)
    backoff = 0.25
    while not stop.is_set():
        started = monotonic()
        try:
            page = api.list_changes(after=str(cursor), wait=wait, _request_timeout=(8.0, float(wait + 8)))
        except ApiException as error:
            if error.status not in _RETRYABLE:
                raise
            delay = _retry_after(error.headers)
        except (ProtocolError, TimeoutError):
            delay = 0
        else:
            for offset, receipt in enumerate(page.changes, 1):
                expected = cursor + offset
                if receipt.actual_instance.cursor != str(expected) or expected > _MAX_CURSOR:
                    raise ValueError(f"The Metis change page is missing cursor {expected}.")
            backoff = 0.25
            for receipt in page.changes:
                if stop.is_set():
                    return
                cursor += 1
                yield receipt
            if not page.changes:
                stop.wait(max(0, 0.25 - (monotonic() - started)))
            continue
        _pause(stop, max(delay, backoff) + random() * backoff / 4)
        backoff = min(backoff * 2, 15)
