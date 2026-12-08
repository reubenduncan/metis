"""Open a generated API client for one Metis library."""

import os
import re
from contextlib import contextmanager
from urllib.parse import urlsplit, urlunsplit

from .api.default_api import DefaultApi
from .api_client import ApiClient
from .configuration import Configuration


@contextmanager
def connect(origin=None, library=None, token=None):
    """Use explicit settings or the METIS_API_ORIGIN, METIS_LIBRARY_ID and METIS_TOKEN variables."""
    url = urlsplit(origin if origin is not None else os.environ.get("METIS_API_ORIGIN", ""))
    library = library if library is not None else os.environ.get("METIS_LIBRARY_ID", "")
    token = token if token is not None else os.environ.get("METIS_TOKEN", "")
    loopback = url.hostname in ("localhost", "127.0.0.1", "::1")
    if (not url.hostname or (url.scheme != "https" and not (loopback and url.scheme == "http"))
            or url.username is not None or url.password is not None
            or url.path not in ("", "/") or url.query or url.fragment):
        raise ValueError("Use an HTTPS Metis origin or a loopback HTTP origin, with only its hostname and port.")
    if not re.fullmatch(r"[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}", library):
        raise ValueError("Set METIS_LIBRARY_ID to a lowercase library UUID.")
    if not re.fullmatch(r"[!-~]{32,}", token):
        raise ValueError("Set METIS_TOKEN to the library credential.")
    host = urlunsplit((url.scheme, url.netloc, "/v1/libraries/" + library, "", ""))
    client = ApiClient(Configuration(host=host, access_token=token, retries=False))
    try:
        yield DefaultApi(client)
    finally:
        client.rest_client.pool_manager.clear()
