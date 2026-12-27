#!/usr/bin/env python3
"""Mint a local self-signed OCF client certificate for Samsung appliances.

Creates a fresh RSA-2048 key pair and self-signed X.509 certificate carrying
the published Samsung OCF service UUID accepted by AC14K_M-compatible firmware
families (documented by QuiteYellow/SmartThings-Local). Runs completely offline
using the local `openssl` binary and atomically writes:

  <out-dir>/client.key            (mode 0600)
  <out-dir>/client_fullchain.pem  (mode 0644)
"""

from __future__ import annotations

import argparse
import os
import re
import secrets
import subprocess
import sys
import tempfile
from pathlib import Path

DEFAULT_CLIENT_UUID = "ab0b0ac4-aae9-4958-a04d-8ec36fe1b2f9"
UUID_RE = re.compile(r"^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$")


def default_out_dir() -> Path:
    return Path.home() / ".config" / "omarchy-smartthings-appliances" / "certs"


def write_atomic(dest: Path, data: bytes, mode: int) -> None:
    tmp_path = dest.parent / f".{dest.name}.{secrets.token_hex(8)}.tmp"
    flags = os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW | os.O_CLOEXEC
    fd = os.open(str(tmp_path), flags, mode)
    try:
        os.fchmod(fd, mode)
        with os.fdopen(fd, "wb") as f:
            fd = -1
            f.write(data)
            f.flush()
            os.fsync(f.fileno())
        os.replace(str(tmp_path), str(dest))
    except BaseException:
        if fd >= 0:
            os.close(fd)
        try:
            os.unlink(str(tmp_path))
        except OSError:
            pass
        raise


def generate_cert(out_dir: Path, client_uuid: str, force: bool = False) -> tuple[Path, Path]:
    if not UUID_RE.match(client_uuid):
        raise ValueError(f"Invalid UUID: {client_uuid!r}")

    if out_dir.is_symlink():
        raise ValueError(f"Refusing symlink output directory: {out_dir}")
    existed = out_dir.exists()
    out_dir.mkdir(parents=True, exist_ok=True)
    if not existed:
        os.chmod(out_dir, 0o700)

    key_path = out_dir / "client.key"
    cert_path = out_dir / "client_fullchain.pem"
    for p in (key_path, cert_path):
        if p.is_symlink():
            raise FileExistsError(f"Refusing to overwrite symlink at {p}")
        if not force and p.exists():
            raise FileExistsError(
                f"Certificate files already exist in {out_dir}. Pass --force to overwrite."
            )

    subject = f"/CN=uuid:{client_uuid}/OU=uuid:{client_uuid}"
    openssl_cfg = (
        "[req]\n"
        "distinguished_name = dn\n"
        "x509_extensions = v3_ext\n"
        "prompt = no\n"
        "[dn]\n"
        f"CN = uuid:{client_uuid}\n"
        f"OU = uuid:{client_uuid}\n"
        "[v3_ext]\n"
        "basicConstraints = CA:FALSE\n"
        "keyUsage = digitalSignature, keyEncipherment\n"
        "extendedKeyUsage = clientAuth\n"
        f"subjectAltName = URI:uuid:{client_uuid}\n"
    )

    with tempfile.TemporaryDirectory(prefix="lt-cert-") as tmp:
        tmp_dir = Path(tmp)
        cfg_path = tmp_dir / "openssl.cnf"
        tmp_key = tmp_dir / "client.key"
        tmp_cert = tmp_dir / "client_fullchain.pem"
        cfg_path.write_text(openssl_cfg, encoding="utf-8")

        subprocess.run(
            [
                "openssl",
                "req",
                "-x509",
                "-newkey",
                "rsa:2048",
                "-nodes",
                "-sha256",
                "-days",
                "3650",
                "-subj",
                subject,
                "-config",
                str(cfg_path),
                "-keyout",
                str(tmp_key),
                "-out",
                str(tmp_cert),
            ],
            check=True,
            stdout=subprocess.DEVNULL,
            stderr=subprocess.PIPE,
            text=True,
        )

        write_atomic(key_path, tmp_key.read_bytes(), 0o600)
        write_atomic(cert_path, tmp_cert.read_bytes(), 0o644)

    return cert_path, key_path


def main() -> None:
    parser = argparse.ArgumentParser(
        description="Mint a self-signed local OCF client certificate for Samsung appliances."
    )
    parser.add_argument(
        "--out-dir",
        type=Path,
        default=default_out_dir(),
        help="Destination directory (default: ~/.config/omarchy-smartthings-appliances/certs)",
    )
    parser.add_argument(
        "--uuid",
        default=os.environ.get("OCF_CLIENT_UUID", DEFAULT_CLIENT_UUID),
        help=f"OCF peer UUID (default: {DEFAULT_CLIENT_UUID})",
    )
    parser.add_argument("--force", action="store_true", help="Overwrite existing cert/key files")
    args = parser.parse_args()

    try:
        cert_path, key_path = generate_cert(args.out_dir, args.uuid, force=args.force)
    except Exception as exc:
        sys.stderr.write(f"Error: {exc}\n")
        sys.exit(1)

    print(f"Created:\n  Certificate: {cert_path}\n  Private key: {key_path} (mode 0600)")


if __name__ == "__main__":
    main()
