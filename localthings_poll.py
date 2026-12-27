#!/usr/bin/env python3
"""Poll Samsung appliances directly over LAN using `smartthings-local` (CoAP-DTLS).

Always runs inside `/usr/bin/python3 -I -B` without executing any third-party
binary. When a dedicated virtualenv directory is provided via `--venv`, every
directory component from `/` down to `<venv>/lib/pythonX.Y/site-packages` (and
optional `pyvenv.cfg` / `.pth` files) is verified via `openat` + `O_NOFOLLOW`
for safe ownership and non-group/world-writable modes before adding
`site-packages` to `sys.path`.

All configured certificate, private key, and optional `devices.json` files are
similarly verified with single-open `openat` + `O_NOFOLLOW` + `O_NONBLOCK`
before reading. Only read-only appliance status resources from `/oic/d`,
`/oic/p`, and `/device/0` are emitted to stdout as bounded JSON for `Model.js`.
"""

from __future__ import annotations

import argparse
import concurrent.futures
import errno
import ipaddress
import json
import math
import os
import re
import stat
import sys
from typing import Any

MAX_SYMLINK_HOPS = 8
MAX_DEVICES = 50
MAX_RESOURCES = 256
MAX_CBOR_BYTES = 256 * 1024
MAX_CONFIG_BYTES = 256 * 1024
MAX_PEM_BYTES = 64 * 1024
MAX_WORKERS = 4
DISCOVERY_TIMEOUT_SEC = 3.0
CONNECT_TIMEOUT_SEC = 6.0
READ_TIMEOUT_SEC = 5.0

HOSTNAME_RE = re.compile(r"^[A-Za-z0-9](?:[A-Za-z0-9.-]{0,251}[A-Za-z0-9])?$")
HEX_RE = re.compile(r"^[0-9a-fA-F]+$")

# Only forward read-only display/identification resources to Model.js; never
# forward Wi-Fi credentials, security ACLs, serial numbers, or MAC addresses.
ALLOWED_EXACT_HREFS = frozenset(
    {
        "/operational/state/vs/0",
        "/information/vs/0",
        "/power/0",
        "/power/vs/0",
        "/temperatures/vs/0",
        "/doors/vs/0",
        "/refrigeration/0",
        "/refrigeration/vs/0",
        "/dishwasher/vs/0",
        "/mode/vs/0",
        "/oven/vs/0",
        "/cooktop/status/vs/0",
        "/cooktopmonitoring/vs/0",
        "/hood/fanspeed/vs/0",
        "/hood/lamp/vs/0",
    }
)
ALLOWED_PREFIX_HREFS = (
    "/temperature/current/",
    "/door/",
)
ALLOWED_INFO_KEYS = frozenset(
    {
        "x.com.samsung.da.modelNum",
        "x.com.samsung.da.description",
        "x.com.samsung.da.deviceSubType",
        "x.com.samsung.da.deviceType",
    }
)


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


def check_file_stat(
    st: os.stat_result,
    my_uid: int,
    *,
    require_private: bool = False,
    max_bytes: int | None = None,
    missing_code: str = "missing",
    unsafe_code: str = "unsafePath",
) -> None:
    if not stat.S_ISREG(st.st_mode):
        fail(unsafe_code)
    if st.st_uid not in (0, my_uid):
        fail(unsafe_code)
    if (st.st_mode & 0o022) != 0:
        fail(unsafe_code)
    if require_private and (st.st_mode & 0o077) != 0:
        fail(unsafe_code)
    if (st.st_mode & 0o6000) != 0:
        fail(unsafe_code)
    if max_bytes is not None and (st.st_size <= 0 or st.st_size > max_bytes):
        fail(missing_code)


def validate_path(raw: str, *, allow_dir: bool = False, bad_code: str = "badPath") -> str:
    if not raw or len(raw) > 4096 or raw[0] != "/":
        fail(bad_code)
    if not allow_dir and raw.endswith("/"):
        fail(bad_code)
    if any(ord(ch) < 32 or ord(ch) == 127 for ch in raw):
        fail(bad_code)
    parts = [p for p in raw.split("/") if p not in ("", ".")]
    if not parts or any(p == ".." for p in parts):
        fail(bad_code)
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


def open_verified_entry(
    path: str,
    *,
    expect_dir: bool = False,
    allow_missing: bool = False,
    require_private: bool = False,
    max_bytes: int | None = None,
    missing_code: str = "missing",
    unsafe_code: str = "unsafePath",
) -> tuple[int, str, os.stat_result] | None:
    """Walk every component with openat + O_NOFOLLOW, verifying ownership & mode."""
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
            if not is_last or expect_dir:
                flags |= os.O_DIRECTORY
            else:
                flags |= os.O_NONBLOCK

            try:
                next_fd = os.open(comp, flags, dir_fd=dfd)
            except OSError as exc:
                if exc.errno == errno.ENOENT:
                    if allow_missing:
                        return None
                    fail(missing_code)
                if exc.errno in (errno.ELOOP, errno.ENOTDIR):
                    try:
                        lst = os.lstat(comp, dir_fd=dfd)
                    except OSError as le:
                        if allow_missing and le.errno == errno.ENOENT:
                            return None
                        fail(missing_code if le.errno == errno.ENOENT else unsafe_code)
                    if not stat.S_ISLNK(lst.st_mode):
                        fail("badPath")
                    if lst.st_uid not in (0, my_uid):
                        fail(unsafe_code)
                    symlink_hops += 1
                    if symlink_hops > MAX_SYMLINK_HOPS:
                        fail("badPath")
                    try:
                        target = os.readlink(comp, dir_fd=dfd)
                    except OSError:
                        fail(unsafe_code)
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
                fail(unsafe_code)

            if is_last:
                st = os.fstat(next_fd)
                try:
                    if expect_dir:
                        check_dir_stat(st, my_uid)
                    else:
                        check_file_stat(
                            st,
                            my_uid,
                            require_private=require_private,
                            max_bytes=max_bytes,
                            missing_code=missing_code,
                            unsafe_code=unsafe_code,
                        )
                except SystemExit:
                    os.close(next_fd)
                    raise
                resolved_parts.append(comp)
                return next_fd, "/" + "/".join(resolved_parts), st
            else:
                try:
                    check_dir_stat(os.fstat(next_fd), my_uid)
                except SystemExit:
                    os.close(next_fd)
                    raise
                os.close(dfd)
                dfd = next_fd
                resolved_parts.append(comp)
    finally:
        if dfd >= 0:
            try:
                os.close(dfd)
            except OSError:
                pass

    fail("badPath")
    raise AssertionError("unreachable")


def read_fd_text(fd: int, max_bytes: int, missing_code: str, unsafe_code: str) -> str:
    try:
        chunks: list[bytes] = []
        total = 0
        while True:
            chunk = os.read(fd, 65536)
            if not chunk:
                break
            total += len(chunk)
            if total > max_bytes:
                fail(unsafe_code)
            chunks.append(chunk)
        return b"".join(chunks).decode("utf-8", errors="strict")
    except UnicodeDecodeError:
        fail(missing_code)


def read_verified_text(
    path: str,
    *,
    require_private: bool = False,
    max_bytes: int = MAX_PEM_BYTES,
    missing_code: str = "missing",
    unsafe_code: str = "unsafePath",
) -> str:
    opened = open_verified_entry(
        path,
        expect_dir=False,
        require_private=require_private,
        max_bytes=max_bytes,
        missing_code=missing_code,
        unsafe_code=unsafe_code,
    )
    assert opened is not None
    fd, _, _ = opened
    try:
        return read_fd_text(fd, max_bytes, missing_code, unsafe_code)
    finally:
        os.close(fd)


def activate_verified_venv(venv_raw: str) -> None:
    """Verify `<venv>/lib/pythonX.Y/site-packages` ownership & mode and add it to sys.path."""
    if not venv_raw:
        return
    venv_path = validate_path(venv_raw, allow_dir=True)
    # Verify the venv root exists and is safe.
    root_res = open_verified_entry(
        venv_path,
        expect_dir=True,
        missing_code="localMissingDep",
        unsafe_code="unsafePath",
    )
    assert root_res is not None
    os.close(root_res[0])

    # If pyvenv.cfg is present, verify it is safe (never writable by others).
    cfg_res = open_verified_entry(
        os.path.join(venv_path, "pyvenv.cfg"),
        expect_dir=False,
        allow_missing=True,
        max_bytes=64 * 1024,
        missing_code="localMissingDep",
        unsafe_code="unsafePath",
    )
    if cfg_res is not None:
        os.close(cfg_res[0])

    py_ver = f"python{sys.version_info.major}.{sys.version_info.minor}"
    candidates = [
        os.path.join(venv_path, "lib", py_ver, "site-packages"),
        os.path.join(venv_path, "lib64", py_ver, "site-packages"),
    ]
    added: list[str] = []
    my_uid = os.getuid()

    for cand in candidates:
        sp_res = open_verified_entry(
            cand,
            expect_dir=True,
            allow_missing=True,
            missing_code="localMissingDep",
            unsafe_code="unsafePath",
        )
        if sp_res is None:
            continue
        sp_fd, canonical_sp, _ = sp_res
        try:
            # Verify top-level entries inside site-packages are not group/world-writable
            # or owned by another non-root user.
            with os.scandir(sp_fd) as it:
                for entry in it:
                    lst = os.lstat(entry.name, dir_fd=sp_fd)
                    if lst.st_uid not in (0, my_uid):
                        fail("unsafePath")
                    if not stat.S_ISLNK(lst.st_mode) and (lst.st_mode & 0o022) != 0:
                        fail("unsafePath")
        finally:
            os.close(sp_fd)
        if canonical_sp not in added:
            added.append(canonical_sp)

    if not added:
        fail("localMissingDep")

    for sp in reversed(added):
        if sp not in sys.path:
            sys.path.insert(0, sp)


def validate_host(raw: str) -> str:
    host = (raw or "").strip()
    if not host or len(host) > 253 or any(ord(ch) <= 32 or ord(ch) == 127 for ch in host):
        fail("badHost")
    try:
        ipaddress.ip_address(host)
        return host
    except ValueError:
        pass
    if HOSTNAME_RE.match(host):
        return host
    fail("badHost")


def parse_port(raw: Any) -> int:
    try:
        p = int(raw)
    except (TypeError, ValueError):
        fail("badHost")
    if p < 1 or p > 65535:
        fail("badHost")
    return p


def parse_host_entry(raw: str) -> dict[str, Any]:
    item = raw.strip()
    label = ""
    if "=" in item:
        left, right = item.split("=", 1)
        label = left.strip()[:64]
        item = right.strip()

    port: int | None = None
    if item.startswith("["):
        end = item.find("]")
        if end < 0:
            fail("badHost")
        host = item[1:end]
        rest = item[end + 1 :]
        if rest:
            if not rest.startswith(":"):
                fail("badHost")
            port = parse_port(rest[1:])
    elif item.count(":") == 1:
        host, port_s = item.rsplit(":", 1)
        port = parse_port(port_s)
    else:
        host = item

    return {
        "host": validate_host(host),
        "label": label,
        "port": port,
        "fragmenting": False,
        "certPath": "",
        "keyPath": "",
        "pskIdentity": "",
        "pskKey": "",
    }


def expand_home(raw: str) -> str:
    s = (raw or "").strip()
    if s.startswith("~/"):
        home = os.environ.get("HOME", "").strip()
        if not home or not home.startswith("/"):
            fail("badPath")
        return home.rstrip("/") + s[1:]
    return s


def load_devices_file(path_raw: str) -> list[dict[str, Any]]:
    if not path_raw:
        return []
    path = validate_path(path_raw)
    # Single-open verification: verify every ancestor directory and open the
    # file once so permission checks and JSON reads refer to the same inode.
    opened = open_verified_entry(
        path,
        expect_dir=False,
        allow_missing=True,
        require_private=False,
        max_bytes=MAX_CONFIG_BYTES,
        missing_code="localNoDevices",
        unsafe_code="unsafePath",
    )
    if opened is None:
        return []
    fd, _, st = opened
    try:
        text = read_fd_text(fd, MAX_CONFIG_BYTES, "parse", "unsafePath")
    finally:
        os.close(fd)

    try:
        data = json.loads(text)
    except json.JSONDecodeError:
        fail("parse")
    if isinstance(data, dict) and isinstance(data.get("devices"), list):
        data = data["devices"]
    if not isinstance(data, list):
        fail("parse")

    # If the devices file stores inline PSKs, enforce owner-only permissions on
    # the exact fstat captured during the single open above.
    has_secrets = any(
        isinstance(entry, dict) and (entry.get("pskKey") or entry.get("pskIdentity"))
        for entry in data
    )
    if has_secrets and (st.st_mode & 0o077) != 0:
        fail("localUnsafeKey")

    specs: list[dict[str, Any]] = []
    for entry in data[:MAX_DEVICES]:
        if isinstance(entry, str):
            specs.append(parse_host_entry(entry))
            continue
        if not isinstance(entry, dict):
            continue
        host = validate_host(str(entry.get("host") or ""))
        port = parse_port(entry["port"]) if entry.get("port") not in (None, "") else None
        specs.append(
            {
                "host": host,
                "label": str(entry.get("label") or "").strip()[:64],
                "port": port,
                "fragmenting": bool(entry.get("fragmenting", False)),
                "certPath": expand_home(str(entry.get("certPath") or "")),
                "keyPath": expand_home(str(entry.get("keyPath") or "")),
                "pskIdentity": str(entry.get("pskIdentity") or "").strip(),
                "pskKey": str(entry.get("pskKey") or "").strip(),
            }
        )
    return specs


def load_targets(hosts_raw: str, devices_file_raw: str) -> list[dict[str, Any]]:
    specs: list[dict[str, Any]] = []
    seen: set[str] = set()

    for spec in load_devices_file(devices_file_raw):
        key = f"{spec['host']}:{spec['port'] or ''}"
        if key not in seen and len(specs) < MAX_DEVICES:
            seen.add(key)
            specs.append(spec)

    if hosts_raw:
        for chunk in re.split(r"[,;\n]+", hosts_raw):
            chunk = chunk.strip()
            if not chunk:
                continue
            spec = parse_host_entry(chunk)
            key = f"{spec['host']}:{spec['port'] or ''}"
            if key not in seen and len(specs) < MAX_DEVICES:
                seen.add(key)
                specs.append(spec)

    if not specs:
        fail("localNoDevices")
    return specs


def decode_psk_bytes(raw: str) -> bytes:
    s = raw.strip()
    if s.startswith("hex:"):
        hex_part = s[4:]
        if not hex_part or len(hex_part) % 2 != 0 or not HEX_RE.match(hex_part):
            fail("localMissingCert")
        return bytes.fromhex(hex_part)
    if len(s) >= 16 and len(s) % 2 == 0 and HEX_RE.match(s):
        return bytes.fromhex(s)
    return s.encode("utf-8")


def json_safe(value: Any, depth: int = 0) -> Any:
    if depth > 6:
        return None
    if value is None or isinstance(value, (bool, int)):
        return value
    if isinstance(value, float):
        return value if math.isfinite(value) else None
    if isinstance(value, str):
        return value[:512]
    if isinstance(value, (bytes, bytearray)):
        return value.hex()[:256]
    if isinstance(value, (list, tuple)):
        return [json_safe(v, depth + 1) for v in value[:128]]
    if isinstance(value, dict):
        out: dict[str, Any] = {}
        for k, v in list(value.items())[:128]:
            if isinstance(k, str):
                out[k[:128]] = json_safe(v, depth + 1)
        return out
    return str(value)[:256]


def filter_resources(raw_tree: dict[str, Any]) -> dict[str, dict[str, Any]]:
    out: dict[str, dict[str, Any]] = {}
    for href, rep in raw_tree.items():
        if len(out) >= MAX_RESOURCES:
            break
        if not isinstance(href, str) or not isinstance(rep, dict):
            continue
        if href == "/information/vs/0":
            out[href] = {
                k: json_safe(v)
                for k, v in rep.items()
                if k in ALLOWED_INFO_KEYS
            }
        elif href in ALLOWED_EXACT_HREFS or href.startswith(ALLOWED_PREFIX_HREFS):
            out[href] = json_safe(rep)
    return out


def parse_device0_batch(device0: Any) -> dict[str, dict[str, Any]]:
    if not isinstance(device0, list):
        return {}
    out: dict[str, dict[str, Any]] = {}
    for entry in device0[:MAX_RESOURCES]:
        if not isinstance(entry, dict):
            continue
        href = entry.get("href")
        rep = entry.get("rep")
        if not isinstance(href, str) or not href or not isinstance(rep, dict):
            continue
        rt = rep.get("rt") or ()
        if isinstance(rt, (list, tuple)) and "oic.wk.col" in rt:
            continue
        out[href] = rep
    return out


def load_auth_material(
    spec: dict[str, Any],
    default_cert_path: str,
    default_key_path: str,
    cert_cache: dict[tuple[str, str], tuple[str, str]],
) -> dict[str, Any]:
    has_psk_id = bool(spec["pskIdentity"])
    has_psk_key = bool(spec["pskKey"])
    if has_psk_id or has_psk_key:
        if not (has_psk_id and has_psk_key):
            fail("localMissingCert")
        return {
            "kind": "psk",
            "identity": decode_psk_bytes(spec["pskIdentity"]),
            "key": decode_psk_bytes(spec["pskKey"]),
        }
    raw_cert = spec["certPath"] or default_cert_path
    raw_key = spec["keyPath"] or default_key_path
    if not raw_cert or not raw_key:
        fail("localMissingCert")
    cert_path = validate_path(raw_cert)
    key_path = validate_path(raw_key)
    cache_key = (cert_path, key_path)
    if cache_key not in cert_cache:
        cert_pem = read_verified_text(
            cert_path,
            require_private=False,
            max_bytes=MAX_PEM_BYTES,
            missing_code="localMissingCert",
            unsafe_code="unsafePath",
        )
        key_pem = read_verified_text(
            key_path,
            require_private=True,
            max_bytes=MAX_PEM_BYTES,
            missing_code="localMissingCert",
            unsafe_code="localUnsafeKey",
        )
        cert_cache[cache_key] = (cert_pem, key_pem)
    cert_pem, key_pem = cert_cache[cache_key]
    return {
        "kind": "cert",
        "cert_pem": cert_pem,
        "key_pem": key_pem,
        "fragmenting": bool(spec["fragmenting"]),
    }


def poll_one(
    spec: dict[str, Any],
    auth_material: dict[str, Any],
    libs: dict[str, Any],
) -> tuple[dict[str, Any], bool]:
    cbor2 = libs["cbor2"]
    DtlsCoapSession = libs["DtlsCoapSession"]
    CertificateAuth = libs["CertificateAuth"]
    FragmentingCertificateAuth = libs["FragmentingCertificateAuth"]
    PskAuth = libs["PskAuth"]
    discover_ocf_secure_ports = libs["discover_ocf_secure_ports"]
    probe_dtls_ports = libs["probe_dtls_ports"]

    host = spec["host"]
    offline_record = {
        "id": host,
        "host": host,
        "label": spec["label"] or host,
        "deviceTypes": [],
        "model": "",
        "manufacturer": "Samsung",
        "online": False,
        "resources": {},
    }

    if spec["port"] is not None:
        ports = [spec["port"]]
    else:
        try:
            disc = discover_ocf_secure_ports(host, timeout=DISCOVERY_TIMEOUT_SEC, retries=1)
            ports = list(disc.ports)
        except Exception:
            ports = []
        if not ports:
            return offline_record, False
        if len(ports) > 1 and probe_dtls_ports is not None:
            try:
                probed = probe_dtls_ports(host, ports, timeout=2.0, retries=1)
                if probed.selected_port in ports:
                    ports = [probed.selected_port] + [p for p in ports if p != probed.selected_port]
            except Exception:
                pass

    auth_attempts: list[Any] = []
    if auth_material["kind"] == "psk":
        auth_attempts.append(PskAuth(identity=auth_material["identity"], key=auth_material["key"]))
    elif auth_material["fragmenting"] and FragmentingCertificateAuth is not None:
        auth_attempts.append(
            FragmentingCertificateAuth.from_memory(auth_material["cert_pem"], auth_material["key_pem"])
        )
    else:
        auth_attempts.append(
            CertificateAuth.from_memory(auth_material["cert_pem"], auth_material["key_pem"])
        )
        if FragmentingCertificateAuth is not None:
            auth_attempts.append(
                FragmentingCertificateAuth.from_memory(auth_material["cert_pem"], auth_material["key_pem"])
            )

    def read_cbor(sess: Any, segs: list[str]) -> Any:
        code, body = sess.get(segs, timeout=READ_TIMEOUT_SEC)
        if code != 0x45 or not body or len(body) > MAX_CBOR_BYTES:
            return None
        return cbor2.loads(body)

    for port in ports[:3]:
        for auth in auth_attempts:
            sess = DtlsCoapSession(host, port, auth=auth)
            try:
                sess.connect(timeout=CONNECT_TIMEOUT_SEC)
                sess.start_reader()

                oic_d = read_cbor(sess, ["oic", "d"])
                oic_p = read_cbor(sess, ["oic", "p"])
                device0 = read_cbor(sess, ["device", "0"])

                # If every read returned non-2.05 (e.g. 4.01 Unauthorized), do
                # not report the appliance as online with empty state.
                if oic_d is None and oic_p is None and device0 is None:
                    continue

                d_dict = oic_d if isinstance(oic_d, dict) else {}
                p_dict = oic_p if isinstance(oic_p, dict) else {}
                rt_raw = d_dict.get("rt")
                if isinstance(rt_raw, str):
                    device_types = [rt_raw]
                elif isinstance(rt_raw, (list, tuple)):
                    device_types = [str(x) for x in rt_raw if isinstance(x, str)]
                else:
                    device_types = []

                resources = filter_resources(parse_device0_batch(device0))
                di = d_dict.get("di")
                device_id = str(di) if isinstance(di, str) and di else host
                name = spec["label"] or (str(d_dict.get("n") or "").strip()) or (str(p_dict.get("mnmo") or "").strip()) or host

                return (
                    {
                        "id": device_id,
                        "host": host,
                        "label": name,
                        "deviceTypes": device_types,
                        "model": str(p_dict.get("mnmo") or ""),
                        "manufacturer": str(p_dict.get("mnmn") or "Samsung"),
                        "online": True,
                        "resources": resources,
                    },
                    True,
                )
            except Exception:
                continue
            finally:
                try:
                    sess.close()
                except Exception:
                    pass

    return offline_record, False


def import_smartthings_local() -> dict[str, Any]:
    try:
        import cbor2
        from smartthings_local.protocol import auth as stl_auth
        from smartthings_local.protocol.dtls_probe import probe_dtls_ports
        from smartthings_local.protocol.dtls_session import DtlsCoapSession
        from smartthings_local.protocol.ocf_discovery import discover_ocf_secure_ports
    except ImportError:
        fail("localMissingDep")

    return {
        "cbor2": cbor2,
        "DtlsCoapSession": DtlsCoapSession,
        "CertificateAuth": stl_auth.CertificateAuth,
        "FragmentingCertificateAuth": getattr(stl_auth, "FragmentingCertificateAuth", None),
        "PskAuth": stl_auth.PskAuth,
        "discover_ocf_secure_ports": discover_ocf_secure_ports,
        "probe_dtls_ports": probe_dtls_ports,
    }


def main() -> None:
    parser = argparse.ArgumentParser(add_help=False, exit_on_error=False)
    parser.add_argument("--venv", default="")
    parser.add_argument("--hosts", default="")
    parser.add_argument("--devices-file", default="")
    parser.add_argument("--cert", default="")
    parser.add_argument("--key", default="")
    try:
        args, unknown = parser.parse_known_args()
    except (argparse.ArgumentError, SystemExit):
        fail("badPath")
    if unknown:
        fail("badPath")

    if args.venv:
        activate_verified_venv(args.venv)

    targets = load_targets(args.hosts, args.devices_file)
    libs = import_smartthings_local()

    cert_cache: dict[tuple[str, str], tuple[str, str]] = {}
    auth_by_index = [
        load_auth_material(spec, args.cert, args.key, cert_cache)
        for spec in targets
    ]

    results: list[tuple[dict[str, Any], bool]] = [({}, False)] * len(targets)
    workers = min(MAX_WORKERS, len(targets))
    with concurrent.futures.ThreadPoolExecutor(max_workers=workers) as pool:
        futures = {
            pool.submit(poll_one, targets[i], auth_by_index[i], libs): i
            for i in range(len(targets))
        }
        for fut in concurrent.futures.as_completed(futures):
            idx = futures[fut]
            try:
                results[idx] = fut.result()
            except Exception:
                spec = targets[idx]
                results[idx] = (
                    {
                        "id": spec["host"],
                        "host": spec["host"],
                        "label": spec["label"] or spec["host"],
                        "deviceTypes": [],
                        "model": "",
                        "manufacturer": "Samsung",
                        "online": False,
                        "resources": {},
                    },
                    False,
                )

    devices = [r[0] for r in results]
    any_ok = any(r[1] for r in results)
    if not any_ok:
        fail("failed")

    out = json.dumps(
        {"schema": "localthings-ocf", "devices": devices},
        separators=(",", ":"),
        allow_nan=False,
    )
    sys.stdout.write(out + "\n")
    sys.stdout.flush()


if __name__ == "__main__":
    main()
