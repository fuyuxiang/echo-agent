"""Resolve or generate a valid Fernet key for credential encryption.

Single responsibility: hand back a usable Fernet key. Resolution order:
  1. ``env_name`` env var (validated as a real Fernet key)
  2. ``key_path`` file (validated)
  3. otherwise generate one and persist it with 0600 perms

This replaces the previous weak ``sha256(secret)`` KDF: we store a proper
Fernet key directly, so there is no passphrase and no derivation step.

IO failures (unwritable dir, read-only filesystem, etc.) are not wrapped: the
underlying ``OSError`` propagates directly, leaving fallback to the caller.
"""

from __future__ import annotations

import errno
import os
import tempfile
from pathlib import Path

from cryptography.fernet import Fernet
from loguru import logger

KEY_FILENAME = ".credential_key"


def _validate(raw: bytes, *, source: str) -> bytes:
    try:
        Fernet(raw)
    except (ValueError, TypeError) as exc:
        raise ValueError(
            f"Invalid Fernet key from {source}; expected a 44-byte urlsafe-base64 "
            f"key (generate one with Fernet.generate_key())"
        ) from exc
    return raw


def _publish_posix_key(staged: Path, key_file: Path) -> bool:
    import fcntl

    lock_file = key_file.with_name(f"{key_file.name}.lock")
    # Keep one lock inode for all publishers, including any already waiting.
    fd = os.open(lock_file, os.O_CREAT | os.O_WRONLY, 0o600)
    try:
        fcntl.flock(fd, fcntl.LOCK_EX)
        try:
            os.link(staged, key_file)
        except FileExistsError:
            return False
        except OSError as exc:
            if exc.errno not in (errno.EPERM, errno.ENOSYS, errno.ENOTSUP, errno.EOPNOTSUPP):
                raise
            # A per-process policy can deny links to just one publisher.
            # Both publication paths must use the same lock.
            if os.path.lexists(key_file):
                return False
            os.replace(staged, key_file)
        return True
    finally:
        os.close(fd)


def _publish_key(staged: Path, key_file: Path) -> bool:
    """Publish a complete key, returning False if another initializer won."""
    if os.name != "nt":
        return _publish_posix_key(staged, key_file)
    try:
        os.rename(staged, key_file)  # Fails if the destination exists on Windows.
    except FileExistsError:
        return False
    return True


def resolve_or_create_key(
    key_path: Path,
    env_name: str = "ECHO_AGENT_CREDENTIAL_KEY",
) -> bytes:
    env_value = os.environ.get(env_name, "")
    if env_value:
        return _validate(env_value.encode(), source=env_name)

    key_file = Path(key_path)
    if key_file.exists():
        return _validate(key_file.read_bytes(), source=str(key_file))

    key_file.parent.mkdir(parents=True, exist_ok=True)
    key = Fernet.generate_key()
    fd, temporary = tempfile.mkstemp(dir=key_file.parent, prefix=".credential_key.", suffix=".tmp")
    staged = Path(temporary)
    try:
        # The temporary file is private from creation. Publish only after all
        # bytes have been written and the file has been closed.
        with os.fdopen(fd, "wb") as handle:
            handle.write(key)
            handle.flush()
            os.fsync(handle.fileno())
        if not _publish_key(staged, key_file):
            return _validate(key_file.read_bytes(), source=str(key_file))
    finally:
        try:
            staged.unlink(missing_ok=True)
        except OSError as exc:
            logger.warning("Could not remove temporary credential key at {}: {}", staged, exc)
    logger.info("Generated credential encryption key at {}", key_file)
    return key
