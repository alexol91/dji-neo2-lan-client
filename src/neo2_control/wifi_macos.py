"""Temporary drone Wi-Fi link on macOS (networksetup), with the same guarantees as wifi_memory.

Linux uses an unsaved NetworkManager profile on a dedicated interface. On a Mac the built-in
Wi-Fi joins the drone while another service (Ethernet, USB tethering) keeps the default route:
- before joining: the Wi-Fi port must NOT carry the default route (or the Mac would lose
  Internet and Claude with it);
- after joining: the drone address is reachable through Wi-Fi only, and the default route is
  still on the other service; otherwise the link is torn down;
- cleanup: the drone network is removed from the preferred list (never auto-joins later) and
  Wi-Fi is power-cycled so the Mac rejoins its usual network; a private journal lets the next
  start finish a cleanup interrupted by a crash.
Credentials never touch disk here. networksetup needs the passphrase on its command line for
the few seconds of the join: acceptable on a single-user Mac, documented as a limitation.
"""
from __future__ import annotations

import asyncio
import hashlib
import ipaddress
import json
import os
from pathlib import Path
import re
import subprocess
import time

from .wifi_link import DRONE_HOST, WifiLinkCancelled, WifiLinkError

DRONE_NETWORK = ipaddress.ip_network("192.168.2.0/24")
JOIN_SECONDS = 25.0


def _run(*args: str, timeout: float = 15, check_output: bool = True) -> str:
    try:
        result = subprocess.run(list(args), stdin=subprocess.DEVNULL, capture_output=True, text=True,
                                timeout=timeout, check=False)
    except (OSError, subprocess.TimeoutExpired):
        raise WifiLinkError("macos_network_command_failed") from None
    return (result.stdout or "") + (result.stderr or "")


def wifi_device_names() -> list[str]:
    output = _run("networksetup", "-listallhardwareports")
    devices, port = [], None
    for line in output.splitlines():
        if line.startswith("Hardware Port:"):
            port = line.split(":", 1)[1].strip()
        elif line.startswith("Device:") and port in ("Wi-Fi", "AirPort"):
            devices.append(line.split(":", 1)[1].strip())
    return devices


def route_interface(destination: str) -> str | None:
    output = _run("route", "-n", "get", destination)
    match = re.search(r"^\s*interface:\s*(\S+)", output, re.MULTILINE)
    return match.group(1) if match else None


def interface_ipv4(interface: str) -> str | None:
    value = _run("ipconfig", "getifaddr", interface).strip()
    try:
        return str(ipaddress.ip_address(value))
    except ValueError:
        return None


def _other_interfaces_on_drone_network(interface: str) -> list[str]:
    output = _run("ifconfig", "-a", "inet")
    found, current = [], None
    for line in output.splitlines():
        if line and not line[0].isspace():
            current = line.split(":", 1)[0]
        match = re.search(r"inet (\d+\.\d+\.\d+\.\d+)", line)
        if match and current != interface and ipaddress.ip_address(match.group(1)) in DRONE_NETWORK:
            found.append(current)
    return found


def require_wifi_ready(interface: str, *, cancel_event=None) -> None:
    """Route guard: the Wi-Fi port exists and does not carry the Mac's Internet route."""
    if not isinstance(interface, str) or re.fullmatch(r"[A-Za-z0-9_.-]{1,15}", interface) is None:
        raise WifiLinkError("invalid_wifi_interface")
    if interface not in wifi_device_names():
        raise WifiLinkError("interface_is_not_macos_wifi")
    if route_interface("default") == interface:
        # Joining the drone would cut Internet: connect Ethernet (or USB tethering) and put it
        # above Wi-Fi in System Settings > Network > ... > Set Service Order.
        raise WifiLinkError("wifi_interface_carries_default_route")
    if _other_interfaces_on_drone_network(interface):
        raise WifiLinkError("drone_network_conflicts_with_another_interface")
    if cancel_event is not None and cancel_event.is_set():
        raise WifiLinkCancelled("wifi_link_cancelled")


def _journal(directory: Path | None, interface: str) -> Path | None:
    if directory is None:
        return None
    directory = Path(directory)
    # Every missing component is created private (0700): mkdir(parents=True) would give the
    # parents default permissions, and the flight incident store refuses non-private parents.
    missing = []
    probe = directory
    while not probe.exists():
        missing.append(probe)
        probe = probe.parent
    for component in reversed(missing):
        component.mkdir(mode=0o700)
        os.chmod(component, 0o700)
    return directory / (hashlib.sha256(("macos-wifi:" + interface).encode()).hexdigest() + ".json")


def _cleanup(interface: str, ssid: str | None) -> dict:
    """Forget the drone network, power-cycle Wi-Fi, verify the drone route is gone."""
    errors = []
    if ssid:
        _run("networksetup", "-removepreferredwirelessnetwork", interface, ssid)
    for state in ("off", "on"):
        out = _run("networksetup", "-setairportpower", interface, state)
        if "error" in out.lower():
            errors.append(f"power_{state}")
        time.sleep(1.0)
    deadline = time.monotonic() + 10
    still_on_drone = True
    while time.monotonic() < deadline:
        address = interface_ipv4(interface)
        still_on_drone = address is not None and ipaddress.ip_address(address) in DRONE_NETWORK
        if not still_on_drone:
            break
        time.sleep(0.5)
    return {"cleanup_verified": not still_on_drone and not errors, "errors": errors,
            "drone_address_released": not still_on_drone}


async def recover_macos_wifi(interface: str, directory, *, stop_event=None) -> dict:
    """Finish a cleanup interrupted by a crash (journal present), or report nothing to do."""
    path = _journal(Path(directory), interface)
    if path is None or not path.exists():
        return {"recovered": False, "cleanup_verified": True}
    try:
        record = json.loads(path.read_text())
    except (OSError, ValueError):
        record = {}
    result = await asyncio.to_thread(_cleanup, interface, record.get("ssid"))
    if result["cleanup_verified"]:
        path.unlink(missing_ok=True)
    return {"recovered": True, **result}


class MacWifiLink:
    """Async context manager with the MemoryWifiLink contract used by flight/camera sessions."""

    def __init__(self, credentials, interface: str, *, stop_event=None, event_sink=None,
                 ownership_directory=None):
        self._credentials, self.interface = credentials, interface
        self.stop_event, self.event_sink = stop_event, event_sink
        self._journal_path = _journal(ownership_directory, interface)
        self.state, self.reason = "new", None
        self.connected = self.route_verified = self.cleanup_verified = False
        self.default_routes_preserved = None
        self.cleanup_errors: list[str] = []
        self._used = False

    def _event(self, name: str, **details):
        if self.event_sink is not None:
            try:
                self.event_sink(name, **details)
            except Exception:
                pass

    def _cancelled(self) -> bool:
        return self.stop_event is not None and self.stop_event.is_set()

    @property
    def _ssid(self) -> str:
        return self._credentials.ssid.decode("utf-8", "strict")

    def _connect(self):
        require_wifi_ready(self.interface, cancel_event=self.stop_event)
        _run("networksetup", "-setairportpower", self.interface, "on")
        if self._journal_path is not None:
            fd = os.open(self._journal_path, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
            with os.fdopen(fd, "w") as stream:
                json.dump({"interface": self.interface, "ssid": self._ssid, "stage": "joining",
                           "started": time.time()}, stream)
        self.state = "joining"
        output = _run("networksetup", "-setairportnetwork", self.interface, self._ssid,
                      self._credentials.passphrase.decode("utf-8", "strict"), timeout=JOIN_SECONDS)
        if re.search(r"fail|error|could not|unable", output, re.IGNORECASE):
            raise WifiLinkError("drone_wifi_join_failed")
        deadline = time.monotonic() + JOIN_SECONDS
        while time.monotonic() < deadline:
            if self._cancelled():
                raise WifiLinkCancelled("wifi_link_cancelled")
            address = interface_ipv4(self.interface)
            if address and ipaddress.ip_address(address) in DRONE_NETWORK \
                    and route_interface(DRONE_HOST) == self.interface:
                break
            time.sleep(0.5)
        else:
            raise WifiLinkError("drone_wifi_address_unavailable")
        self.connected = self.route_verified = True
        default = route_interface("default")
        self.default_routes_preserved = default is not None and default != self.interface
        if not self.default_routes_preserved:
            raise WifiLinkError("drone_wifi_took_default_route")
        self.state = "active"
        self._event("wifi_link_active", interface=self.interface)

    async def __aenter__(self):
        if self._used:
            raise WifiLinkError("wifi_link_cannot_be_reused")
        self._used = True
        try:
            await asyncio.to_thread(self._connect)
        except BaseException as error:
            self.reason = str(error) if isinstance(error, WifiLinkError) else "wifi_link_failed"
            joined = self.state in ("joining", "active")
            self.state = "failed"
            if joined:
                await self._teardown()
            else:  # nothing was changed on the Mac: do not touch its Wi-Fi
                self.cleanup_verified = True
            raise
        return self

    async def _teardown(self):
        result = await asyncio.to_thread(_cleanup, self.interface, self._ssid)
        self.cleanup_verified = result["cleanup_verified"]
        self.cleanup_errors = result["errors"]
        self.connected = False
        if self.cleanup_verified and self._journal_path is not None:
            self._journal_path.unlink(missing_ok=True)
        self._event("wifi_link_cleanup", cleanup_verified=self.cleanup_verified)

    async def __aexit__(self, *_):
        if self.state == "active":
            self.state = "closing"
        await self._teardown()
        if self.state != "failed":
            self.state = "closed"
        return False

    def snapshot(self) -> dict:
        return {"state": self.state, "reason": self.reason, "interface": self.interface,
                "network": self._credentials.metadata() if self._credentials is not None else None,
                "profile_method": "macOS networksetup (temporary preferred network)",
                "autoconnect": False, "default_route": False, "use_drone_dns": False,
                "drone_route": DRONE_HOST + "/32", "connected": self.connected,
                "route_verified": self.route_verified, "cleanup_verified": self.cleanup_verified,
                "default_routes_preserved": self.default_routes_preserved,
                "cleanup_errors": list(self.cleanup_errors),
                "known_limitations": ["passphrase visible to local processes during the join",
                                      "BSSID not verified (macOS redacts it without Location access)"]}
