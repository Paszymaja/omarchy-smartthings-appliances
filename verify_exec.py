#!/usr/bin/env python3
"""Verify CLI path ownership, permissions and SHA-256 on one open fd, then fexecve."""

import errno
import fcntl
import hashlib
import hmac
import os
import re
import stat
import sys

MAX_SYMLINK_HOPS = 8
MAX_BINARY_BYTES = 512 * 1024 * 1024
READ_CHUNK_BYTES = 1024 * 1024
HEX64_RE = re.compile(r"^[0-9a-f]{64}$")
CLI_ARGS = ("devices", "--status", "--health", "--json")


def fail(code: str) -> "None":
    sys.stderr.write(f"ST_VERIFY_ERR:{code}\n")
    sys.stderr.flush()
    sys.exit(125)


def check_dir_stat(st: os.stat_result, my_uid: int) -> None:
    if not stat.S_ISDIR(st.st_mode):
        fail("unsafePath")
    if st.st_uid not in (0, my_uid):
        fail("unsafePath")
    if (st.st_mode & 0o022) != 0:
        fail("unsafePath")


def check_file_stat(st: os.stat_result, my_uid: int, my_gid: int) -> None:
    if not stat.S_ISREG(st.st_mode):
        fail("unsafePath")
    if st.st_uid not in (0, my_uid):
        fail("unsafePath")
    if (st.st_mode & 0o022) != 0:
        fail("unsafePath")
    if (st.st_mode & 0o6000) != 0:
        fail("unsafePath")
    if st.st_size <= 0 or st.st_size > MAX_BINARY_BYTES:
        fail("unverified")
    executable = (
        (st.st_mode & 0o001) != 0
        or (st.st_uid == my_uid and (st.st_mode & 0o100) != 0)
        or (st.st_gid == my_gid and (st.st_mode & 0o010) != 0)
    )
    if not executable:
        fail("unverified")


def validate_path(raw: str) -> str:
    if not raw or len(raw) > 4096 or raw[0] != "/" or raw.endswith("/"):
        fail("badPath")
    if any(ord(ch) < 32 or ord(ch) == 127 for ch in raw):
        fail("badPath")
    parts = [p for p in raw.split("/") if p not in ("", ".")]
    if not parts or any(p == ".." for p in parts):
        fail("badPath")
    return "/" + "/".join(parts)


def parse_digests(raw: str) -> list[str]:
    digests = [d.strip().lower() for d in raw.split(",") if d.strip()]
    if not digests or any(not HEX64_RE.match(d) for d in digests):
        fail("badSha256")
    return digests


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


def open_verified_fd(path: str, my_uid: int, my_gid: int) -> tuple[int, str]:
    """Walk every component with openat + O_NOFOLLOW, verifying ownership & mode."""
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
                    fail("missing")
                if exc.errno in (errno.ELOOP, errno.ENOTDIR):
                    try:
                        lst = os.lstat(comp, dir_fd=dfd)
                    except OSError as le:
                        fail("missing" if le.errno == errno.ENOENT else "unsafePath")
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
                        # Resolve relative symlinks safely against current verified stack.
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
                    check_file_stat(os.fstat(next_fd), my_uid, my_gid)
                except SystemExit:
                    os.close(next_fd)
                    raise
                resolved_parts.append(comp)
                return next_fd, "/" + "/".join(resolved_parts)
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


def hash_fd(fd: int) -> tuple[str, bool]:
    hasher = hashlib.sha256()
    total = 0
    first_two = b""
    while True:
        chunk = os.read(fd, READ_CHUNK_BYTES)
        if not chunk:
            break
        if len(first_two) < 2:
            first_two += chunk[: 2 - len(first_two)]
        total += len(chunk)
        if total > MAX_BINARY_BYTES:
            fail("unverified")
        hasher.update(chunk)
    if total == 0:
        fail("unverified")
    return hasher.hexdigest(), first_two == b"#!"


def main() -> None:
    if len(sys.argv) != 3:
        fail("badPath")

    raw_path = validate_path(sys.argv[1])
    allowed = parse_digests(sys.argv[2])
    my_uid = os.getuid()
    my_gid = os.getgid()

    fd, canonical_path = open_verified_fd(raw_path, my_uid, my_gid)
    try:
        digest, is_script = hash_fd(fd)
        matched = False
        for expected in allowed:
            if hmac.compare_digest(digest, expected):
                matched = True
                break
        if not matched:
            fail("unverified")

        os.lseek(fd, 0, os.SEEK_SET)
        fl = fcntl.fcntl(fd, fcntl.F_GETFL)
        fcntl.fcntl(fd, fcntl.F_SETFL, fl & ~os.O_NONBLOCK)
        # Linux requires the script fd to survive exec when executing a #!
        # interpreter via fexecve; ELF binaries keep O_CLOEXEC.
        if is_script:
            os.set_inheritable(fd, True)

        env = dict(os.environ)
        env["DISPLAY"] = ""
        env["WAYLAND_DISPLAY"] = ""
        env["BROWSER"] = ""
        env["NO_COLOR"] = "1"

        os.execve(fd, [canonical_path, *CLI_ARGS], env)
    except SystemExit:
        os.close(fd)
        raise
    except OSError as exc:
        os.close(fd)
        fail("missing" if exc.errno == errno.ENOENT else "unverified")


if __name__ == "__main__":
    main()
