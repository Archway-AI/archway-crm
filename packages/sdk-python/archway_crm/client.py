"""Archway CRM API client. Uses only the Python standard library."""

from __future__ import annotations

import http.client
import json
import re
import socket
import time
import urllib.error
import urllib.parse
import urllib.request
import uuid
from typing import Any, Dict, Iterator, List, Mapping, Optional, Sequence, Tuple
from .gtm import GtmMixin
from .platform import PlatformMixin
from .platform_extended import PlatformExtendedMixin
from .v24 import V24Mixin
from .v25 import V25Mixin
from .wave12 import Wave12Mixin

__version__ = "2.7.0"

Json = Dict[str, Any]

_RETRY_DELAY_SECONDS = 0.15


class ArchwayCrmError(Exception):
    """An API, MCP or network failure.

    ``status`` is the HTTP status, or 0 when no response arrived. A failed MCP call has the status
    of its HTTP response, which is normally 200, so branch on ``code``.
    """

    def __init__(
        self,
        status: int,
        code: str,
        message: str,
        details: Any = None,
        remediation: Optional[Json] = None,
    ) -> None:
        super().__init__(f"{code} ({status}): {message}")
        self.status = status
        self.code = code
        self.message = message
        self.details = details
        self.remediation = remediation


class ArchwayPaginationError(ArchwayCrmError):
    """Raised when cursor pagination encounters a broken/repeating cursor loop."""

    def __init__(
        self,
        message: str,
        *,
        cursor: Any = None,
        pages_fetched: int = 0,
        items_yielded: int = 0,
        code: str = "PAGINATION_CURSOR_LOOP",
    ) -> None:
        super().__init__(
            0,
            code,
            message,
            details={
                "cursor": cursor,
                "pages_fetched": pages_fetched,
                "items_yielded": items_yielded,
            },
        )
        self.cursor = cursor
        self.pages_fetched = pages_fetched
        self.items_yielded = items_yielded


class ArchwayPaginationLimitError(ArchwayPaginationError):
    """Raised when ``iter_records(..., max_pages=N)`` reaches ``max_pages`` with more pages left."""

    def __init__(
        self,
        *,
        max_pages: int,
        next_cursor: Any,
        pages_fetched: int,
        items_yielded: int,
        message: Optional[str] = None,
    ) -> None:
        text = message or (
            f"Pagination stopped at max_pages={max_pages} after yielding {items_yielded} item(s) "
            "with more pages remaining; pass cursor=err.next_cursor to resume or allow_truncate=True"
        )
        super().__init__(
            text,
            cursor=next_cursor,
            pages_fetched=pages_fetched,
            items_yielded=items_yielded,
            code="PAGINATION_LIMIT_EXCEEDED",
        )
        self.max_pages = max_pages
        self.next_cursor = next_cursor
        self.details = {
            "max_pages": max_pages,
            "next_cursor": next_cursor,
            "pages_fetched": pages_fetched,
            "items_yielded": items_yielded,
        }


class _NoRedirect(urllib.request.HTTPRedirectHandler):
    """urllib would send the bearer token on to whatever host a redirect names."""

    def redirect_request(self, *args: Any, **kwargs: Any) -> None:
        return None


def _segment(value: str) -> str:
    """Escapes one path segment. Thread keys and file paths contain ``:`` and ``/``."""
    if not value or value in (".", ".."):
        raise ValueError(f"Invalid path value {value!r}")
    return urllib.parse.quote(value, safe="")


def _present(**values: Any) -> Json:
    """Drops arguments the caller left out."""
    return {key: value for key, value in values.items() if value is not None}


class ArchwayCrmClient(
    Wave12Mixin,
    PlatformExtendedMixin,
    V24Mixin,
    V25Mixin,
    GtmMixin,
    PlatformMixin,
):
    """Client for one Archway CRM workspace.

    Methods return the decoded JSON response and raise :class:`ArchwayCrmError` on failure.

    Every mutating method sends an ``Idempotency-Key``. A new one is generated per call and reused
    across that call's automatic retries. Pass ``idempotency_key`` to make your own retries safe too.
    """

    def __init__(
        self,
        base_url: str,
        token: str,
        org_id: Optional[str] = None,
        actor_id: Optional[str] = None,
        role: Optional[str] = None,
        timeout: float = 15.0,
        *,
        max_retries: int = 2,
    ) -> None:
        if urllib.parse.urlsplit(base_url).scheme not in ("http", "https"):
            raise ValueError("base_url must start with http:// or https://")
        self.base_url = base_url.rstrip("/")
        self.timeout = timeout
        self.max_retries = max(0, max_retries)
        self._auth_headers = {
            "Authorization": f"Bearer {token}",
            **{
                name: value
                for name, value in (
                    ("X-Archway-Org-Id", org_id),
                    ("X-Archway-Actor-Id", actor_id),
                    ("X-Archway-Role", role),
                )
                if value
            },
        }
        self._opener = urllib.request.build_opener(_NoRedirect)
        self._rpc_id = 0

    # -- Transport ---------------------------------------------------------

    def _request(
        self,
        method: str,
        path: str,
        body: Optional[Mapping[str, Any]] = None,
        *,
        query: Optional[Mapping[str, Any]] = None,
        headers: Optional[Mapping[str, str]] = None,
        auth: bool = True,
        retry_server_errors: bool = True,
    ) -> Json:
        url = self.base_url + path
        if query:
            url += "?" + urllib.parse.urlencode(query)
        all_headers = {
            "Accept": "application/json",
            "User-Agent": f"archway-crm-python/{__version__}",
            **(self._auth_headers if auth else {}),
            **(headers or {}),
        }
        data = None
        if body is not None:
            data = json.dumps(body, allow_nan=False).encode("utf-8")
            all_headers["Content-Type"] = "application/json"

        attempt = 0
        while True:
            status, raw = self._send(method, url, data, all_headers)
            retryable = status == 429 or (retry_server_errors and status in (502, 503, 504))
            if not retryable or attempt >= self.max_retries:
                return self._decode(status, raw)
            attempt += 1
            time.sleep(_RETRY_DELAY_SECONDS * attempt)

    def _send(self, method: str, url: str, data: Optional[bytes], headers: Mapping[str, str]) -> Tuple[int, bytes]:
        status, raw, _ = self._send_with_headers(method, url, data, headers)
        return status, raw

    def _send_with_headers(
        self, method: str, url: str, data: Optional[bytes], headers: Mapping[str, str]
    ) -> Tuple[int, bytes, Dict[str, str]]:
        request = urllib.request.Request(url, data=data, headers=dict(headers), method=method)
        try:
            try:
                response = self._opener.open(request, timeout=self.timeout)
            except urllib.error.HTTPError as err:
                response = err
            with response:
                resp_headers = {k.lower(): v for k, v in response.headers.items()} if response.headers else {}
                return response.getcode(), response.read(), resp_headers
        except (OSError, http.client.HTTPException) as err:
            reason = getattr(err, "reason", None) or err
            # Before Python 3.10, socket.timeout is not a TimeoutError.
            if isinstance(reason, socket.timeout):
                raise ArchwayCrmError(0, "TIMEOUT", f"No response within {self.timeout} seconds") from err
            raise ArchwayCrmError(0, "NETWORK_ERROR", str(reason) or type(reason).__name__) from err

    def _request_text(
        self,
        method: str,
        path: str,
        *,
        query: Optional[Mapping[str, Any]] = None,
        headers: Optional[Mapping[str, str]] = None,
        auth: bool = True,
        retry_server_errors: bool = True,
    ) -> str:
        url = self.base_url + path
        if query:
            url += "?" + urllib.parse.urlencode(query)
        all_headers = {
            "Accept": "text/plain, */*",
            "User-Agent": f"archway-crm-python/{__version__}",
            **(self._auth_headers if auth else {}),
            **(headers or {}),
        }
        attempt = 0
        while True:
            status, raw = self._send(method, url, None, all_headers)
            retryable = status == 429 or (retry_server_errors and status in (502, 503, 504))
            if not retryable or attempt >= self.max_retries:
                if 200 <= status < 300:
                    return raw.decode("utf-8", errors="replace")
                raise ArchwayCrmError(status, "HTTP_ERROR", raw.decode("utf-8", errors="replace") or f"HTTP {status}")
            attempt += 1
            time.sleep(_RETRY_DELAY_SECONDS * attempt)

    def _download(self, path: str) -> Dict[str, Any]:
        url = self.base_url + path
        all_headers = {
            "User-Agent": f"archway-crm-python/{__version__}",
            **self._auth_headers,
        }
        attempt = 0
        while True:
            status, raw, resp_headers = self._send_with_headers("GET", url, None, all_headers)
            retryable = status in (429, 502, 503, 504)
            if not retryable or attempt >= self.max_retries:
                if not (200 <= status < 300):
                    raise ArchwayCrmError(status, "DOWNLOAD_ERROR", f"Document download failed ({status})")
                cd = resp_headers.get("content-disposition", "")
                fn_match = re.search(r'filename="([^"]+)"', cd)
                return {
                    "bytes": raw,
                    "content_type": resp_headers.get("content-type", "application/octet-stream"),
                    "filename": fn_match.group(1) if fn_match else None,
                }
            attempt += 1
            time.sleep(_RETRY_DELAY_SECONDS * attempt)

    @staticmethod
    def _decode(status: int, raw: bytes) -> Json:
        try:
            payload = json.loads(raw) if raw.strip() else {}
        except ValueError:
            payload = None
        if 200 <= status < 300:
            if not isinstance(payload, dict):
                raise ArchwayCrmError(status, "INVALID_RESPONSE", "The server did not return a JSON object")
            return payload
        error = payload.get("error") if isinstance(payload, dict) else None
        if not isinstance(error, dict):
            error = {"message": error} if isinstance(error, str) else {}
        raise ArchwayCrmError(
            status,
            error.get("code") or "API_ERROR",
            error.get("message") or f"Request failed ({status})",
            error.get("details"),
            error.get("remediation"),
        )

    def _write(
        self,
        method: str,
        path: str,
        body: Optional[Mapping[str, Any]] = None,
        idempotency_key: Optional[str] = None,
        headers: Optional[Mapping[str, str]] = None,
    ) -> Json:
        key = idempotency_key or str(uuid.uuid4())
        return self._request(
            method, path, {} if body is None else body, headers={"Idempotency-Key": key, **(headers or {})}
        )

    # -- Health and records ------------------------------------------------

    def health(self) -> Json:
        """Checks the server without sending credentials."""
        return self._request("GET", "/healthz", auth=False)

    def query_records(
        self,
        object_slug: str,
        *,
        filter: Optional[Json] = None,
        sort: Any = None,
        cursor: Optional[Any] = None,
        limit: Optional[int] = None,
        fields: Optional[Sequence[str]] = None,
        compact: Optional[bool] = None,
    ) -> Json:
        body = _present(
            filter=filter,
            sort=sort,
            cursor=cursor,
            limit=limit,
            fields=fields,
            compact=compact,
        )
        return self._request("POST", f"/v1/objects/{_segment(object_slug)}/query", body)

    def iter_records(
        self,
        object_slug: str,
        *,
        filter: Optional[Json] = None,
        sort: Any = None,
        cursor: Optional[Any] = None,
        limit: Optional[int] = None,
        fields: Optional[Sequence[str]] = None,
        compact: Optional[bool] = None,
        max_pages: Optional[int] = None,
        allow_truncate: bool = False,
    ) -> Iterator[Json]:
        """Yields matching records across keyset-paginated pages until ``nextCursor`` is exhausted.

        Omit ``max_pages`` to fetch all pages. If ``max_pages`` is set and the server returns a
        further cursor on the final allowed page, raises :class:`ArchwayPaginationLimitError`
        (carrying ``next_cursor``) unless ``allow_truncate=True``. Raises
        :class:`ArchwayPaginationError` if the server returns a repeating cursor.
        """
        cap: Optional[int] = None
        if max_pages is not None:
            if isinstance(max_pages, bool) or not isinstance(max_pages, int) or max_pages < 1:
                raise ValueError("max_pages must be a positive integer")
            cap = max_pages

        next_cursor = cursor
        seen_cursors: set[str] = set()
        if cursor is not None and cursor != "":
            seen_cursors.add(json.dumps(cursor, sort_keys=True, separators=(",", ":")))

        pages_fetched = 0
        items_yielded = 0
        while True:
            page = self.query_records(
                object_slug,
                filter=filter,
                sort=sort,
                cursor=next_cursor,
                limit=limit,
                fields=fields,
                compact=compact,
            )
            pages_fetched += 1
            rows = page.get("rows")
            if isinstance(rows, list):
                for row in rows:
                    items_yielded += 1
                    yield row
            next_cursor = page.get("nextCursor") or page.get("next_cursor")
            if not next_cursor:
                break
            cursor_key = json.dumps(next_cursor, sort_keys=True, separators=(",", ":"))
            if cursor_key in seen_cursors:
                raise ArchwayPaginationError(
                    f"Pagination aborted after {pages_fetched} page(s) ({items_yielded} items): "
                    "server returned a repeating cursor",
                    cursor=next_cursor,
                    pages_fetched=pages_fetched,
                    items_yielded=items_yielded,
                )
            seen_cursors.add(cursor_key)
            if cap is not None and pages_fetched >= cap:
                if allow_truncate:
                    break
                raise ArchwayPaginationLimitError(
                    max_pages=cap,
                    next_cursor=next_cursor,
                    pages_fetched=pages_fetched,
                    items_yielded=items_yielded,
                )

    def get_record(self, object_slug: str, record_id: str) -> Json:
        return self._request("GET", self._record_path(object_slug, record_id))

    def create_record(
        self, object_slug: str, data: Mapping[str, Any], *, idempotency_key: Optional[str] = None
    ) -> Json:
        return self._write("POST", f"/v1/objects/{_segment(object_slug)}/records", data, idempotency_key)

    def update_record(
        self,
        object_slug: str,
        record_id: str,
        patch: Mapping[str, Any],
        *,
        warrant_token: Optional[str] = None,
        idempotency_key: Optional[str] = None,
    ) -> Json:
        """Updates a record. A stage move that needs approval, such as ``closed_won``, also needs an
        Action Ledger ``warrant_token``."""
        headers = {"X-Archway-Warrant": warrant_token} if warrant_token else None
        return self._write("PATCH", self._record_path(object_slug, record_id), patch, idempotency_key, headers)

    def list_deleted_items(self, *, object_slug: Optional[str] = None, limit: Optional[int] = None) -> Json:
        return self._request("GET", "/v1/deleted-items", query=_present(object_slug=object_slug, limit=limit))

    def restore_deleted_record(
        self, object_slug: str, record_id: str, *, idempotency_key: Optional[str] = None
    ) -> Json:
        return self._write(
            "POST", f"{self._record_path(object_slug, record_id)}/restore", idempotency_key=idempotency_key
        )

    @staticmethod
    def _record_path(object_slug: str, record_id: str) -> str:
        return f"/v1/objects/{_segment(object_slug)}/records/{_segment(record_id)}"

    # -- Search and the revenue agent --------------------------------------

    def hybrid_search(
        self, query: str, *, object_slugs: Optional[Sequence[str]] = None, limit: Optional[int] = None
    ) -> Json:
        return self._request(
            "POST", "/v1/search/hybrid", _present(query=query, object_slugs=object_slugs, limit=limit)
        )

    def ask_revenue_agent(
        self,
        question: str,
        *,
        route_context: Optional[str] = None,
        record_object_slug: Optional[str] = None,
        record_id: Optional[str] = None,
        idempotency_key: Optional[str] = None,
    ) -> Json:
        body = _present(
            question=question,
            route_context=route_context,
            record_object_slug=record_object_slug,
            record_id=record_id,
        )
        return self._write("POST", "/v1/agent/ask", body, idempotency_key)

    def execute_ask_action(
        self,
        session_id: str,
        action_id: str,
        *,
        mode: Optional[str] = None,
        idempotency_key: Optional[str] = None,
    ) -> Json:
        """Runs an action the agent proposed. ``mode`` is ``execute`` or ``queue_autopilot``."""
        body = _present(session_id=session_id, action_id=action_id, mode=mode)
        return self._write("POST", "/v1/agent/ask/execute", body, idempotency_key)

    # -- Auto-capture ------------------------------------------------------

    def list_capture_suggestions(self, *, status: Optional[str] = None, limit: Optional[int] = None) -> Json:
        """``status`` is ``pending``, ``accepted``, ``dismissed`` or ``all``."""
        return self._request("GET", "/v1/capture/suggestions", query=_present(status=status, limit=limit))

    def scan_auto_capture(
        self,
        *,
        lookback_days: Optional[int] = None,
        limit: Optional[int] = None,
        idempotency_key: Optional[str] = None,
    ) -> Json:
        body = _present(lookback_days=lookback_days, limit=limit)
        return self._write("POST", "/v1/capture/scan", body, idempotency_key)

    def accept_capture_suggestion(self, suggestion_id: str, *, idempotency_key: Optional[str] = None) -> Json:
        path = f"/v1/capture/suggestions/{_segment(suggestion_id)}/accept"
        return self._write("POST", path, idempotency_key=idempotency_key)

    # -- Collaborative inbox -----------------------------------------------

    def list_inbox_threads(
        self,
        *,
        limit: Optional[int] = None,
        cursor: Optional[str] = None,
        status: Optional[str] = None,
        assignee: Optional[str] = None,
    ) -> Json:
        query = _present(limit=limit, cursor=cursor, status=status, assignee=assignee)
        return self._request("GET", "/v1/inbox/threads", query=query or None)

    def update_inbox_thread_state(
        self, thread_key: str, state: Mapping[str, Any], *, idempotency_key: Optional[str] = None
    ) -> Json:
        """Changes only the keys in ``state``: ``status``, ``assignee_actor_id``, ``priority``,
        ``snoozed_until`` and ``tags``. Send ``None`` to clear the assignee or the snooze time."""
        return self._write("PATCH", f"/v1/inbox/threads/{_segment(thread_key)}/state", state, idempotency_key)

    def add_inbox_thread_note(
        self,
        thread_key: str,
        body_text: str,
        *,
        author_name: Optional[str] = None,
        idempotency_key: Optional[str] = None,
    ) -> Json:
        """Adds an internal note. The buyer never sees it."""
        body = _present(body_text=body_text, author_name=author_name)
        return self._write("POST", f"/v1/inbox/threads/{_segment(thread_key)}/notes", body, idempotency_key)

    def draft_inbox_copilot_reply(
        self,
        thread_key: str,
        *,
        tone: Optional[str] = None,
        instruction: Optional[str] = None,
        idempotency_key: Optional[str] = None,
    ) -> Json:
        """Drafts a reply without sending it. ``tone`` is ``concise``, ``warm``, ``executive`` or
        ``objection_handle``."""
        body = _present(tone=tone, instruction=instruction)
        path = f"/v1/inbox/threads/{_segment(thread_key)}/copilot-draft"
        return self._write("POST", path, body, idempotency_key)

    # -- Knowledge, skills, memory and governance --------------------------

    def list_filesystem(
        self,
        *,
        root: Optional[str] = None,
        scope: Optional[str] = None,
        query: Optional[str] = None,
    ) -> Json:
        """Lists knowledge articles and skills."""
        params = _present(root=root, scope=scope, q=query)
        return self._request("GET", "/v1/filesystem", query=params or None)

    def read_filesystem(self, path: str) -> Json:
        return self._request("GET", f"/v1/filesystem/{_segment(path)}")

    def put_filesystem(
        self,
        path: str,
        content_markdown: str,
        *,
        title: str,
        root: str = "knowledge",
        scope: str = "workspace",
        tldr: Optional[str] = None,
        idempotency_key: Optional[str] = None,
    ) -> Json:
        """Creates or replaces a file. ``root`` is ``knowledge`` or ``skills``, and ``scope`` is
        ``workspace`` or ``user``."""
        body = _present(
            path=path, root=root, scope=scope, title=title, tldr=tldr, content_markdown=content_markdown
        )
        return self._write("PUT", f"/v1/filesystem/{_segment(path)}", body, idempotency_key)

    def list_user_memories(self) -> Json:
        return self._request("GET", "/v1/agent/memory")

    def add_user_memory(
        self, content: str, *, kind: str = "preference", idempotency_key: Optional[str] = None
    ) -> Json:
        """Remembers something for the current user's agent. ``kind`` is ``preference``,
        ``follow_up``, ``correction`` or ``context``."""
        return self._write("POST", "/v1/agent/memory", {"kind": kind, "content": content}, idempotency_key)

    def get_workspace_policy(self) -> Json:
        return self._request("GET", "/v1/governance/policies")

    def list_mcp_connectors(self) -> Json:
        return self._request("GET", "/v1/connectors/mcp")

    # -- Meetings ----------------------------------------------------------

    def generate_meeting_prep(
        self,
        *,
        booking_id: Optional[str] = None,
        object_slug: Optional[str] = None,
        record_id: Optional[str] = None,
        idempotency_key: Optional[str] = None,
    ) -> Json:
        """Generates a brief for a booking, or for a record given ``object_slug`` and ``record_id``."""
        if not booking_id and not (object_slug and record_id):
            raise ValueError("Pass booking_id, or both object_slug and record_id")
        body = _present(booking_id=booking_id, object_slug=object_slug, record_id=record_id)
        return self._write("POST", "/v1/meetings/prep", body, idempotency_key)

    # -- MCP ---------------------------------------------------------------

    def mcp_call_tool(self, name: str, arguments: Optional[Mapping[str, Any]] = None) -> Any:
        """Calls an MCP tool and returns its structured result.

        The MCP endpoint ignores idempotency keys, so a call that may have reached the server is
        never retried.
        """
        self._rpc_id += 1
        rpc_id = self._rpc_id
        envelope = self._request(
            "POST",
            "/v1/mcp",
            {
                "jsonrpc": "2.0",
                "id": rpc_id,
                "method": "tools/call",
                "params": {"name": name, "arguments": dict(arguments or {})},
            },
            retry_server_errors=False,
        )
        error = envelope.get("error")
        if isinstance(error, dict):
            raise ArchwayCrmError(
                200, f"MCP_{error.get('code')}", str(error.get("message") or "MCP call failed"), error.get("data")
            )
        result = envelope.get("result")
        if envelope.get("id") != rpc_id or not isinstance(result, dict):
            raise ArchwayCrmError(200, "INVALID_RESPONSE", "The server returned an invalid MCP response")
        if result.get("isError"):
            raise self._tool_error(result.get("content") or [])
        return result.get("structuredContent", result)

    @staticmethod
    def _tool_error(content: List[Json]) -> ArchwayCrmError:
        """Tool failures carry ``{code, message, details}`` as JSON text."""
        text = str(content[0].get("text", "")) if content else ""
        try:
            error = json.loads(text)
        except ValueError:
            error = None
        if not isinstance(error, dict):
            error = {"message": text}
        return ArchwayCrmError(
            200, error.get("code") or "TOOL_ERROR", error.get("message") or "Tool call failed", error.get("details")
        )
