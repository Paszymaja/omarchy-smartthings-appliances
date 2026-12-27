#!/usr/bin/env python3
"""Poll LocalThings devices from Home Assistant's REST API safely.

Reads the bearer token from an owner-only file verified via openat+O_NOFOLLOW
from `/`, queries POST <haUrl>/api/template with a fixed read-only Jinja
template scoped to the configured Home Assistant integration (default:
`localthings`), disables HTTP proxies and redirects so bearer tokens cannot
leak, enforces strict response size and timeout bounds, and emits a bounded
JSON payload for Model.js.
"""

from __future__ import annotations

import argparse
import errno
import json
import os
import re
import socket
import stat
import sys
import urllib.error
import urllib.parse
import urllib.request

MAX_SYMLINK_HOPS = 8
MAX_TOKEN_BYTES = 4096
MAX_RESPONSE_BYTES = 4 * 1024 * 1024
MAX_CONFIG_BYTES = 256 * 1024
MAX_DEVICES = 50
MAX_ENTITIES_PER_DEVICE = 128
REQUEST_TIMEOUT_SEC = 15

INTEGRATION_RE = re.compile(r"^[a-z0-9_]{1,48}$")


def fail(code: str) -> "None":
    sys.stderr.write(f"LT_ERR:{code}\n")
    sys.stderr.flush()
    sys.exit(125)


def check_dir_stat(st: os.stat_result, my_uid: int) -> None:
    if not stat.S_ISDIR(st.st_mode):
        fail("unsafePath")
    if st.st_uid not in (0, my_uid):
        fail("unsafePath")
    if (st.st_mode & 0o022) != 0:
        fail("unsafePath")


def check_secret_file_stat(st: os.stat_result, my_uid: int) -> None:
    if not stat.S_ISREG(st.st_mode):
        fail("haUnsafeToken")
    if st.st_uid not in (0, my_uid):
        fail("haUnsafeToken")
    # Secret token files must not be readable or writable by group/others.
    if (st.st_mode & 0o077) != 0:
        fail("haUnsafeToken")
    if (st.st_mode & 0o6000) != 0:
        fail("haUnsafeToken")
    if st.st_size <= 0 or st.st_size > MAX_TOKEN_BYTES:
        fail("haMissingToken")


def validate_path(raw: str) -> str:
    if not raw or len(raw) > 4096 or raw[0] != "/" or raw.endswith("/"):
        fail("badPath")
    if any(ord(ch) < 32 or ord(ch) == 127 for ch in raw):
        fail("badPath")
    parts = [p for p in raw.split("/") if p not in ("", ".")]
    if not parts or any(p == ".." for p in parts):
        fail("badPath")
    return "/" + "/".join(parts)


def open_root(my_uid: int) -> int:
    try:
        dfd = os.open("/", os.O_RDONLY | os.O_DIRECTORY | os.O_CLOEXEC)
    except OSError:
        fail("unsafePath")
    try:
        check_dir_stat(os.fstat(dfd), my_uid)
    except SystemExit:
        os.close(dfd)
        raise
    return dfd


def read_fd_bounded(fd: int, max_bytes: int, overflow_code: str) -> bytes:
    chunks: list[bytes] = []
    total = 0
    while True:
        chunk = os.read(fd, 4096)
        if not chunk:
            break
        total += len(chunk)
        if total > max_bytes:
            fail(overflow_code)
        chunks.append(chunk)
    return b"".join(chunks)


def read_verified_token(path: str) -> str:
    my_uid = os.getuid()
    dfd = open_root(my_uid)
    queue = [p for p in path.split("/") if p not in ("", ".")]
    resolved_parts: list[str] = []
    symlink_hops = 0

    try:
        while queue:
            comp = queue.pop(0)
            if comp in ("", "."):
                continue
            if comp == "..":
                fail("badPath")

            is_last = len(queue) == 0
            flags = os.O_RDONLY | os.O_NOFOLLOW | os.O_CLOEXEC
            if is_last:
                flags |= os.O_NONBLOCK
            else:
                flags |= os.O_DIRECTORY

            try:
                next_fd = os.open(comp, flags, dir_fd=dfd)
            except OSError as exc:
                if exc.errno == errno.ENOENT:
                    fail("haMissingToken")
                if exc.errno in (errno.ELOOP, errno.ENOTDIR):
                    try:
                        lst = os.lstat(comp, dir_fd=dfd)
                    except OSError as le:
                        fail("haMissingToken" if le.errno == errno.ENOENT else "unsafePath")
                    if not stat.S_ISLNK(lst.st_mode):
                        fail("badPath")
                    if lst.st_uid not in (0, my_uid):
                        fail("unsafePath")
                    symlink_hops += 1
                    if symlink_hops > MAX_SYMLINK_HOPS:
                        fail("badPath")
                    try:
                        target = os.readlink(comp, dir_fd=dfd)
                    except OSError:
                        fail("unsafePath")
                    if not target or any(ord(ch) < 32 or ord(ch) == 127 for ch in target):
                        fail("badPath")
                    target_parts = [p for p in target.split("/") if p not in ("", ".")]
                    if target.startswith("/"):
                        os.close(dfd)
                        dfd = -1
                        dfd = open_root(my_uid)
                        resolved_parts = []
                        queue = target_parts + queue
                    else:
                        base = list(resolved_parts)
                        for tp in target_parts:
                            if tp == "..":
                                if not base:
                                    fail("badPath")
                                base.pop()
                            else:
                                base.append(tp)
                        os.close(dfd)
                        dfd = -1
                        dfd = open_root(my_uid)
                        resolved_parts = []
                        queue = base + queue
                    continue
                fail("unsafePath")

            if is_last:
                try:
                    check_secret_file_stat(os.fstat(next_fd), my_uid)
                    data = read_fd_bounded(next_fd, MAX_TOKEN_BYTES, "haMissingToken")
                finally:
                    os.close(next_fd)
                token = data.decode("utf-8", errors="strict").strip()
                if not token or any(ord(ch) < 32 or ord(ch) == 127 for ch in token):
                    fail("haMissingToken")
                return token
            else:
                try:
                    check_dir_stat(os.fstat(next_fd), my_uid)
                except SystemExit:
                    os.close(next_fd)
                    raise
                os.close(dfd)
                dfd = next_fd
                resolved_parts.append(comp)
    except UnicodeDecodeError:
        fail("haMissingToken")
    finally:
        if dfd >= 0:
            try:
                os.close(dfd)
            except OSError:
                pass

    fail("haMissingToken")
    raise AssertionError("unreachable")


def validate_ha_url(raw: str) -> str:
    s = (raw or "").strip()
    if not s or len(s) > 512 or any(ord(ch) <= 32 or ord(ch) == 127 for ch in s):
        fail("badUrl")
    parsed = urllib.parse.urlsplit(s)
    if parsed.scheme not in ("http", "https"):
        fail("badUrl")
    if not parsed.hostname or "@" in parsed.netloc or parsed.netloc.endswith(":"):
        fail("badUrl")
    if parsed.query or parsed.fragment:
        fail("badUrl")
    try:
        port = parsed.port
    except ValueError:
        fail("badUrl")
    if port is not None and not (1 <= port <= 65535):
        fail("badUrl")
    base_path = parsed.path.rstrip("/")
    return urllib.parse.urlunsplit((parsed.scheme, parsed.netloc, base_path, "", ""))


def validate_integration(raw: str) -> str:
    slug = (raw or "localthings").strip()
    if not INTEGRATION_RE.match(slug):
        fail("badIntegration")
    return slug


def build_template(integration: str) -> str:
    # `integration` is strictly validated against ^[a-z0-9_]{1,48}$.
    # Avoid mutating dict/list methods so Home Assistant's sandboxed Jinja
    # engine executes this cleanly on all HA 2025.2+ releases.
    return (
        "{%- set ns = namespace(rows=[]) -%}"
        f"{{%- for eid in integration_entities('{integration}') -%}}"
        "{%- set st = states[eid] -%}"
        "{%- if st is not none -%}"
        "{%- set did = device_id(eid) or '' -%}"
        "{%- set ns.rows = ns.rows + [{"
        "'device_id': did,"
        "'device_name': (device_attr(did, 'name_by_user') or device_attr(did, 'name') or '') if did else '',"
        "'model': (device_attr(did, 'model') or '') if did else '',"
        "'manufacturer': (device_attr(did, 'manufacturer') or '') if did else '',"
        "'entity_id': eid,"
        "'state': st.state,"
        "'unit': st.attributes.get('unit_of_measurement') or '',"
        "'device_class': st.attributes.get('device_class') or '',"
        "'friendly_name': st.attributes.get('friendly_name') or '',"
        "'current_temperature': st.attributes.get('current_temperature'),"
        "'hvac_action': st.attributes.get('hvac_action') or ''"
        "}] -%}"
        "{%- endif -%}"
        "{%- endfor -%}"
        "{{ ns.rows | tojson }}"
    )


class NoRedirectHandler(urllib.request.HTTPRedirectHandler):
    """Never follow redirects automatically so the bearer token cannot leak."""

    def redirect_request(self, req, fp, code, msg, headers, newurl):
        return None


def make_opener() -> urllib.request.OpenerDirector:
    # Disable environment proxies and automatic redirects so the Home Assistant
    # bearer token is never forwarded to an unintended proxy or redirect target.
    return urllib.request.build_opener(urllib.request.ProxyHandler({}), NoRedirectHandler())


def read_http_bounded(resp, max_bytes: int) -> str:
    chunks: list[bytes] = []
    total = 0
    while True:
        chunk = resp.read(65536)
        if not chunk:
            break
        total += len(chunk)
        if total > max_bytes:
            fail("overflow")
        chunks.append(chunk)
    return b"".join(chunks).decode("utf-8", errors="strict")


def fetch_template_rows(base_url: str, token: str, integration: str) -> list[dict]:
    endpoint = f"{base_url}/api/template"
    payload = json.dumps({"template": build_template(integration)}, allow_nan=False).encode("utf-8")
    req = urllib.request.Request(
        endpoint,
        data=payload,
        method="POST",
        headers={
            "Authorization": f"Bearer {token}",
            "Content-Type": "application/json",
            "Accept": "application/json, text/plain",
        },
    )
    opener = make_opener()
    try:
        with opener.open(req, timeout=REQUEST_TIMEOUT_SEC) as resp:
            raw = read_http_bounded(resp, MAX_RESPONSE_BYTES)
    except urllib.error.HTTPError as exc:
        if exc.code in (401, 403):
            fail("haAuth")
        if exc.code == 404:
            fail("haNotFound")
        fail("failed")
    except (TimeoutError, socket.timeout):
        fail("timeout")
    except (urllib.error.URLError, OSError):
        fail("failed")
    except UnicodeDecodeError:
        fail("parse")

    try:
        rows = json.loads(raw)
    except json.JSONDecodeError:
        fail("parse")
    if not isinstance(rows, list):
        fail("parse")
    return [r for r in rows if isinstance(r, dict)]


def fetch_ha_temp_unit(base_url: str, token: str) -> str:
    """Best-effort lookup of HA's global temperature unit for climate entities."""
    req = urllib.request.Request(
        f"{base_url}/api/config",
        method="GET",
        headers={
            "Authorization": f"Bearer {token}",
            "Accept": "application/json",
        },
    )
    opener = make_opener()
    try:
        with opener.open(req, timeout=5) as resp:
            raw = read_http_bounded(resp, MAX_CONFIG_BYTES)
        cfg = json.loads(raw)
        if isinstance(cfg, dict):
            unit_sys = cfg.get("unit_system")
            if isinstance(unit_sys, dict) and isinstance(unit_sys.get("temperature"), str):
                return unit_sys["temperature"]
    except Exception:
        pass
    return ""


def group_rows(rows: list[dict], default_climate_unit: str = "") -> list[dict]:
    by_device: dict[str, dict] = {}
    order: list[str] = []

    for row in rows:
        eid = row.get("entity_id")
        if not isinstance(eid, str) or not eid:
            continue
        did = row.get("device_id")
        if not isinstance(did, str) or not did:
            did = eid
        dev = by_device.get(did)
        if dev is None:
            if len(order) >= MAX_DEVICES:
                continue
            name = row.get("device_name") or row.get("friendly_name") or did
            dev = {
                "id": did,
                "name": str(name),
                "model": str(row.get("model") or ""),
                "manufacturer": str(row.get("manufacturer") or ""),
                "entities": [],
            }
            by_device[did] = dev
            order.append(did)
        if len(dev["entities"]) >= MAX_ENTITIES_PER_DEVICE:
            continue
        unit = "" if row.get("unit") is None else str(row.get("unit"))
        if not unit and eid.startswith("climate.") and default_climate_unit:
            unit = default_climate_unit
        dev["entities"].append(
            {
                "entity_id": eid,
                "state": "" if row.get("state") is None else str(row.get("state")),
                "unit": unit,
                "device_class": "" if row.get("device_class") is None else str(row.get("device_class")),
                "friendly_name": "" if row.get("friendly_name") is None else str(row.get("friendly_name")),
                "current_temperature": row.get("current_temperature"),
                "hvac_action": "" if row.get("hvac_action") is None else str(row.get("hvac_action")),
            }
        )

    return [by_device[did] for did in order]


def main() -> None:
    parser = argparse.ArgumentParser(add_help=False, exit_on_error=False)
    parser.add_argument("--url", required=True)
    parser.add_argument("--token-file", required=True)
    parser.add_argument("--integration", default="localthings")
    try:
        args, unknown = parser.parse_known_args()
    except (argparse.ArgumentError, SystemExit):
        fail("badPath")
    if unknown:
        fail("badPath")

    base_url = validate_ha_url(args.url)
    token_path = validate_path(args.token_file)
    integration = validate_integration(args.integration)
    token = read_verified_token(token_path)

    rows = fetch_template_rows(base_url, token, integration)
    needs_climate_unit = any(
        isinstance(r.get("entity_id"), str)
        and r["entity_id"].startswith("climate.")
        and r.get("current_temperature") is not None
        and not r.get("unit")
        for r in rows
    )
    climate_unit = fetch_ha_temp_unit(base_url, token) if needs_climate_unit else ""
    devices = group_rows(rows, default_climate_unit=climate_unit)
    out = json.dumps(
        {"schema": "localthings-ha", "devices": devices},
        separators=(",", ":"),
        allow_nan=False,
    )
    sys.stdout.write(out + "\n")
    sys.stdout.flush()


if __name__ == "__main__":
    main()
