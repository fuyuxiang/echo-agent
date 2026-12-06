import errno
import os
import stat
from concurrent.futures import ThreadPoolExecutor
from threading import Event, current_thread

import pytest
from cryptography.fernet import Fernet

from echo_agent.permissions.credential_key import resolve_or_create_key
from echo_agent.permissions.manager import CredentialManager

ENV = "ECHO_AGENT_CREDENTIAL_KEY"


def test_uses_valid_env_key(tmp_path, monkeypatch):
    key = Fernet.generate_key()
    monkeypatch.setenv(ENV, key.decode())
    assert resolve_or_create_key(tmp_path / ".credential_key") == key
    assert not (tmp_path / ".credential_key").exists()  # env 命中不落盘


def test_invalid_env_key_raises(tmp_path, monkeypatch):
    monkeypatch.setenv(ENV, "not-a-valid-fernet-key")
    with pytest.raises(ValueError, match="ECHO_AGENT_CREDENTIAL_KEY"):
        resolve_or_create_key(tmp_path / ".credential_key")


def test_generates_and_persists_when_absent(tmp_path, monkeypatch):
    monkeypatch.delenv(ENV, raising=False)
    key = resolve_or_create_key(tmp_path / ".credential_key")
    Fernet(key)  # 不抛即合法
    key_file = tmp_path / ".credential_key"
    assert key_file.exists()
    assert key_file.read_bytes() == key
    mode = stat.S_IMODE(key_file.stat().st_mode)
    assert mode == 0o600


def test_reuses_existing_file(tmp_path, monkeypatch):
    monkeypatch.delenv(ENV, raising=False)
    key_file = tmp_path / ".credential_key"
    existing_key = Fernet.generate_key()
    key_file.write_bytes(existing_key)

    assert resolve_or_create_key(key_file) == existing_key
    assert key_file.read_bytes() == existing_key


@pytest.mark.parametrize(
    "hard_links_supported",
    [
        True,
        pytest.param(
            False,
            marks=pytest.mark.skipif(os.name == "nt", reason="Windows publishes using rename"),
        ),
    ],
    ids=["normal", "without-hard-links"],
)
def test_concurrent_first_initialization_uses_same_complete_key(tmp_path, monkeypatch, hard_links_supported):
    monkeypatch.delenv(ENV, raising=False)
    key_file = tmp_path / ".credential_key"
    if not hard_links_supported:
        def link_unavailable(*args):
            raise OSError(errno.EOPNOTSUPP, "hard links are unavailable")

        monkeypatch.setattr(os, "link", link_unavailable)

    first_generating = Event()
    release_first = Event()
    generate_key = Fernet.generate_key

    def pause_first_generator():
        if not first_generating.is_set():
            first_generating.set()
            assert release_first.wait(timeout=10)
        return generate_key()

    monkeypatch.setattr(Fernet, "generate_key", staticmethod(pause_first_generator))
    with ThreadPoolExecutor(max_workers=2) as executor:
        first = executor.submit(resolve_or_create_key, key_file)
        try:
            assert first_generating.wait(timeout=5)
            second = executor.submit(resolve_or_create_key, key_file)
            second_key = second.result(timeout=5)
        finally:
            release_first.set()
        first_key = first.result(timeout=5)

    Fernet(second_key)
    assert first_key == second_key == key_file.read_bytes()
    assert not list(tmp_path.glob("*.tmp"))


@pytest.mark.skipif(os.name == "nt", reason="Windows publishes using rename")
def test_link_and_fallback_publishers_share_one_key(tmp_path, monkeypatch):
    import fcntl

    monkeypatch.delenv(ENV, raising=False)
    key_file = tmp_path / ".credential_key"
    fallback_ready = Event()
    linker_arrived = Event()
    link, replace, flock = os.link, os.replace, fcntl.flock

    def link_with_process_policy(source, destination):
        if current_thread().name.startswith("fallback"):
            raise PermissionError(errno.EPERM, "hard links denied for this publisher")
        link(source, destination)
        linker_arrived.set()

    def observe_lock(fd, operation):
        if current_thread().name.startswith("linker"):
            linker_arrived.set()
        flock(fd, operation)

    def pause_fallback(source, destination):
        fallback_ready.set()
        assert linker_arrived.wait(timeout=5)
        replace(source, destination)

    monkeypatch.setattr(os, "link", link_with_process_policy)
    monkeypatch.setattr(os, "replace", pause_fallback)
    monkeypatch.setattr(fcntl, "flock", observe_lock)
    with (
        ThreadPoolExecutor(max_workers=1, thread_name_prefix="fallback") as fallback,
        ThreadPoolExecutor(max_workers=1, thread_name_prefix="linker") as linker,
    ):
        first = fallback.submit(resolve_or_create_key, key_file)
        assert fallback_ready.wait(timeout=5)
        second = linker.submit(resolve_or_create_key, key_file)
        assert first.result(timeout=5) == second.result(timeout=5) == key_file.read_bytes()

    assert not list(tmp_path.glob("*.tmp"))


def test_failed_key_write_leaves_path_available_for_retry(tmp_path, monkeypatch):
    monkeypatch.delenv(ENV, raising=False)
    key_file = tmp_path / ".credential_key"

    def fail_sync(_fd):
        raise OSError(errno.ENOSPC, "disk full")

    with monkeypatch.context() as patch:
        patch.setattr(os, "fsync", fail_sync)
        with pytest.raises(OSError, match="disk full"):
            resolve_or_create_key(key_file)

    assert not list(tmp_path.iterdir())
    assert resolve_or_create_key(key_file) == key_file.read_bytes()


def test_corrupted_key_file_raises(tmp_path, monkeypatch):
    monkeypatch.delenv(ENV, raising=False)
    (tmp_path / ".credential_key").write_bytes(b"garbage")
    with pytest.raises(ValueError, match=str(tmp_path)):
        resolve_or_create_key(tmp_path / ".credential_key")


def test_empty_env_falls_back_to_file(tmp_path, monkeypatch):
    monkeypatch.setenv(ENV, "")  # 空串当未设置：回退到生成文件
    key = resolve_or_create_key(tmp_path / ".credential_key")
    Fernet(key)  # 不抛即合法
    assert (tmp_path / ".credential_key").exists()


def test_manager_roundtrip_fernet(tmp_path, monkeypatch):
    monkeypatch.delenv(ENV, raising=False)
    store = tmp_path / "data" / "credentials.json"
    key_path = tmp_path / ".credential_key"
    mgr = CredentialManager(store_path=store, key_path=key_path)
    mgr.store("openai", "sk-secret-123")

    raw = store.read_text(encoding="utf-8")
    assert '"encoding": "fernet"' in raw
    assert "sk-secret-123" not in raw

    mgr2 = CredentialManager(store_path=store, key_path=key_path)
    assert mgr2.get("openai") == "sk-secret-123"


def test_manager_rejects_undecryptable_legacy(tmp_path, monkeypatch):
    """异密钥加密的密文与新 key 不兼容时，必须清晰报错而非静默吞。"""
    monkeypatch.delenv(ENV, raising=False)
    import json
    store = tmp_path / "data" / "credentials.json"
    store.parent.mkdir(parents=True, exist_ok=True)
    other = Fernet(Fernet.generate_key())
    store.write_text(json.dumps({
        "format": "echo-agent-credentials-v2",
        "credentials": [{
            "id": "x1", "name": "legacy", "tool_scope": "*",
            "value_hash": "", "created_at": "", "rotated_at": "",
            "encoding": "fernet", "value_enc": other.encrypt(b"old").decode(),
        }],
    }), encoding="utf-8")
    with pytest.raises(RuntimeError, match="凭证密钥"):
        CredentialManager(store_path=store, key_path=tmp_path / ".credential_key")
