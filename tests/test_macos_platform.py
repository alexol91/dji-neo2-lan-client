"""macOS compatibility layer and drone Wi-Fi link (commands simulated; no radio is touched)."""
import asyncio
import os
import socket
import subprocess
import sys
import threading

import pytest

from neo2_control import platform_compat
from neo2_control.ble_bootstrap import WifiCredentials
from neo2_control.wifi_link import WifiLinkCancelled, WifiLinkError

darwin = pytest.mark.skipif(sys.platform != "darwin", reason="macOS only")


# ------------------------------------------------------------------ IPC framing
@darwin
def test_stream_ipc_is_atomic_and_never_blocks_when_full():
    a, b = (platform_compat.ipc_configure(s) for s in socket.socketpair(socket.AF_UNIX, platform_compat.IPC_SOCKET_TYPE))
    a.setblocking(False)
    payload = b"{" + b"x" * 30000 + b"}"
    sent = 0
    with pytest.raises(BlockingIOError):
        while True:
            platform_compat.ipc_send(a, payload)
            sent += 1
    assert sent > 10
    b.settimeout(2)
    for _ in range(sent):  # every message arrives whole: nothing was written half-way
        assert platform_compat.ipc_receive(b, 32768) == payload
    b.setblocking(False)
    with pytest.raises(BlockingIOError):
        platform_compat.ipc_receive(b, 32768)


@darwin
def test_stream_ipc_rejects_oversized_and_reports_eof():
    a, b = socket.socketpair(socket.AF_UNIX, platform_compat.IPC_SOCKET_TYPE)
    a.sendall((40000).to_bytes(4, "big") + b"x")
    with pytest.raises(ValueError):
        platform_compat.ipc_receive(b, 32768)
    a.close()
    c, d = socket.socketpair(socket.AF_UNIX, platform_compat.IPC_SOCKET_TYPE)
    c.close()
    with pytest.raises(EOFError):
        platform_compat.ipc_receive(d, 32768)


@darwin
def test_peer_credentials_report_this_process():
    a, b = socket.socketpair(socket.AF_UNIX, socket.SOCK_STREAM)
    pid, uid, _ = platform_compat.peer_credentials(a)
    assert pid == os.getpid() and uid == os.getuid()


@darwin
def test_pid_watch_follows_exact_process():
    child = subprocess.Popen([sys.executable, "-c", "import time; time.sleep(30)"])
    watch = platform_compat.PidWatch(child.pid)
    assert not watch.exited()
    watch.send_signal(15)
    child.wait(timeout=5)
    assert platform_compat.wait_until(watch.exited, 3)


@darwin
def test_long_unix_socket_paths_use_private_short_directory(tmp_path):
    deep = tmp_path / ("x" * 60) / ("y" * 60)
    deep.mkdir(parents=True)
    path = deep / "owner.sock"
    listener = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
    previous = os.umask(0o177)  # the controller owner binds with this umask
    try:
        platform_compat.unix_address(path, listener.bind)
        platform_compat.unix_publish(path)
    finally:
        os.umask(previous)
    listener.listen(1)
    assert path.is_symlink() and path.exists()
    client = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
    platform_compat.unix_address(path, client.connect)
    platform_compat.unix_unlink(path)
    assert not path.exists() and not path.is_symlink()


@darwin
def test_prlimit_shim_applies_limits_and_execs(tmp_path):
    shim = platform_compat.limiter()
    out = subprocess.run([shim, "--nofile=64", "--as=402653184", "--fsize=4194304", "--", sys.executable, "-c",
                          "import resource; print(resource.getrlimit(resource.RLIMIT_NOFILE)[0])"],
                         capture_output=True, text=True, timeout=30)
    assert out.returncode == 0 and out.stdout.strip() == "64"
    bad = subprocess.run([shim, "--bogus=1", "--", "true"], capture_output=True, text=True, timeout=30)
    assert bad.returncode == 2


def test_ble_addresses_by_platform():
    assert platform_compat.valid_ble_address("60:60:1F:AA:BB:CC")
    uuid = "1B2D3C4E-5F60-7182-93A4-B5C6D7E8F901"
    assert platform_compat.valid_ble_address(uuid) is (sys.platform == "darwin")
    assert not platform_compat.valid_ble_address("../etc")


# ------------------------------------------------------------------ Wi-Fi link
class FakeMac:
    """Simulated macOS network state for networksetup/route/ipconfig/ifconfig."""

    def __init__(self, default_iface="en5", join_ok=True, steal_default=False):
        self.default_iface, self.join_ok, self.steal_default = default_iface, join_ok, steal_default
        self.wifi_address = "192.168.0.19"
        self.joined = None
        self.preferred = set()
        self.calls = []

    def run(self, *args, timeout=15, check_output=True):
        self.calls.append(args)
        cmd = args[0]
        if args[:2] == ("networksetup", "-listallhardwareports"):
            return "Hardware Port: Ethernet\nDevice: en5\n\nHardware Port: Wi-Fi\nDevice: en0\n"
        if args[:2] == ("networksetup", "-setairportnetwork"):
            if not self.join_ok:
                return "Failed to join network DJI-NEO2.\n"
            self.joined, self.wifi_address = args[3], "192.168.2.20"
            self.preferred.add(args[3])
            if self.steal_default:
                self.default_iface = "en0"
            return ""
        if args[:2] == ("networksetup", "-removepreferredwirelessnetwork"):
            self.preferred.discard(args[3])
            return ""
        if args[:2] == ("networksetup", "-setairportpower"):
            if args[3] == "off":
                self.joined, self.wifi_address = None, None
            elif args[3] == "on" and self.joined is None:
                self.wifi_address = "192.168.0.19"
            return ""
        if cmd == "route":
            target = args[-1]
            if target == "default":
                return f"   route to: default\n  interface: {self.default_iface}\n"
            if target == "192.168.2.1" and self.wifi_address and self.wifi_address.startswith("192.168.2."):
                return "   route to: 192.168.2.1\n  interface: en0\n"
            return f"  interface: {self.default_iface}\n"
        if cmd == "ipconfig":
            return (self.wifi_address or "") + "\n"
        if cmd == "ifconfig":
            return "en5: flags=8863\n\tinet 192.168.0.30 netmask 0xffffff00\n"
        raise AssertionError(args)


@pytest.fixture
def mac(monkeypatch):
    from neo2_control import wifi_macos
    fake = FakeMac()
    monkeypatch.setattr(wifi_macos, "_run", fake.run)
    monkeypatch.setattr(wifi_macos.time, "sleep", lambda s: None)
    return fake


def credentials():
    return WifiCredentials(bssid=b"\x01\x02\x03\x04\x05\x06", ssid=b"DJI-NEO2-TEST", passphrase=b"secret123")


def test_link_joins_keeps_internet_route_and_cleans_up(mac, tmp_path):
    from neo2_control.wifi_macos import MacWifiLink

    async def scenario():
        link = MacWifiLink(credentials(), "en0", ownership_directory=tmp_path)
        async with link:
            assert link.connected and link.route_verified and link.default_routes_preserved
            assert mac.joined == "DJI-NEO2-TEST"
            assert list(tmp_path.iterdir())  # recovery journal while active
        return link
    link = asyncio.run(scenario())
    snapshot = link.snapshot()
    assert snapshot["cleanup_verified"] and not snapshot["connected"]
    assert "DJI-NEO2-TEST" not in mac.preferred  # never auto-joins the drone later
    assert not list(tmp_path.iterdir())
    assert "secret123" not in repr(snapshot)


def test_refuses_when_wifi_carries_the_internet_route(mac, tmp_path):
    from neo2_control.wifi_macos import MacWifiLink
    mac.default_iface = "en0"

    async def scenario():
        async with MacWifiLink(credentials(), "en0", ownership_directory=tmp_path):
            pass
    with pytest.raises(WifiLinkError, match="wifi_interface_carries_default_route"):
        asyncio.run(scenario())
    assert not any(c[:2] == ("networksetup", "-setairportpower") for c in mac.calls)  # home Wi-Fi untouched


def test_aborts_if_drone_wifi_takes_the_default_route(mac, tmp_path):
    from neo2_control.wifi_macos import MacWifiLink
    mac.steal_default = True

    async def scenario():
        async with MacWifiLink(credentials(), "en0", ownership_directory=tmp_path):
            pass
    with pytest.raises(WifiLinkError, match="drone_wifi_took_default_route"):
        asyncio.run(scenario())
    assert mac.joined is None and "DJI-NEO2-TEST" not in mac.preferred


def test_failed_join_is_reported_and_cleaned(mac, tmp_path):
    from neo2_control.wifi_macos import MacWifiLink
    mac.join_ok = False

    async def scenario():
        async with MacWifiLink(credentials(), "en0", ownership_directory=tmp_path):
            pass
    with pytest.raises(WifiLinkError, match="drone_wifi_join_failed"):
        asyncio.run(scenario())


def test_rejects_non_wifi_interface_and_cancellation(mac):
    from neo2_control.wifi_macos import require_wifi_ready
    with pytest.raises(WifiLinkError, match="interface_is_not_macos_wifi"):
        require_wifi_ready("en5")
    stop = threading.Event()
    stop.set()
    with pytest.raises(WifiLinkCancelled):
        require_wifi_ready("en0", cancel_event=stop)


def test_recovery_finishes_interrupted_cleanup(mac, tmp_path):
    from neo2_control.wifi_macos import MacWifiLink, recover_macos_wifi
    link = MacWifiLink(credentials(), "en0", ownership_directory=tmp_path)
    link._connect()  # simulates a crash while connected: no __aexit__
    assert mac.joined and list(tmp_path.iterdir())
    result = asyncio.run(recover_macos_wifi("en0", tmp_path))
    assert result["recovered"] and result["cleanup_verified"]
    assert mac.joined is None and not list(tmp_path.iterdir())
    assert asyncio.run(recover_macos_wifi("en0", tmp_path)) == {"recovered": False, "cleanup_verified": True}


def test_journal_directories_are_private(tmp_path):
    from neo2_control.wifi_macos import _journal
    target = tmp_path / "flight-incidents" / "wifi"
    _journal(target, "en0")
    for folder in (tmp_path / "flight-incidents", target):
        assert (folder.stat().st_mode & 0o777) == 0o700
