"""Linux/macOS compatibility layer. On Linux every function keeps the original behavior.

macOS differences handled here:
- AF_UNIX has no SOCK_SEQPACKET: the controller IPC uses SOCK_STREAM with a length prefix.
- No SO_PEERCRED, pidfd or O_PATH: LOCAL_PEERCRED/LOCAL_PEERPID, kqueue and short socket paths.
- No SO_BINDTODEVICE: IP_BOUND_IF with the interface index.
- No util-linux prlimit: a compatible shim that applies setrlimit and execs the command.
- CoreBluetooth identifies peripherals by UUID, not by MAC address.
"""
from __future__ import annotations

import hashlib
import os
from pathlib import Path
import re
import select
import shutil
import signal
import socket
import stat
import struct
import sys
import time

IS_DARWIN = sys.platform == "darwin"

# ---------------------------------------------------------------- BLE addresses
MAC_ADDRESS = r"(?:[0-9a-fA-F]{2}:){5}[0-9a-fA-F]{2}"
COREBLUETOOTH_UUID = r"[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}"
BLE_ADDRESS = f"(?:{MAC_ADDRESS}|{COREBLUETOOTH_UUID})" if IS_DARWIN else MAC_ADDRESS


def valid_ble_address(value) -> bool:
    return isinstance(value, str) and re.fullmatch(BLE_ADDRESS, value) is not None


# ---------------------------------------------------------------- resource limits
_SHIM = '''#!{python}
# neo2-control prlimit shim for macOS (generated). Applies limits, then execs.
import resource, os, sys
from neo2_control.platform_compat import prlimit_main
prlimit_main(sys.argv[1:])
'''


def prlimit_main(argv):
    """Subset of util-linux prlimit used by neo2-control: --as --nofile --fsize --cpu --nproc --core."""
    import resource
    names = {"--as": "RLIMIT_AS", "--nofile": "RLIMIT_NOFILE", "--fsize": "RLIMIT_FSIZE",
             "--cpu": "RLIMIT_CPU", "--nproc": "RLIMIT_NPROC", "--core": "RLIMIT_CORE",
             "--data": "RLIMIT_DATA", "--stack": "RLIMIT_STACK"}
    try:
        separator = argv.index("--")
    except ValueError:
        sys.stderr.write("prlimit shim: missing --\n")
        os._exit(2)
    for option in argv[:separator]:
        name, _, value = option.partition("=")
        if name not in names or not value:
            sys.stderr.write(f"prlimit shim: unsupported option {option}\n")
            os._exit(2)
        soft, _, hard = value.partition(":")
        limit = int(soft)
        hard_limit = int(hard) if hard else limit
        try:
            resource.setrlimit(getattr(resource, names[name]), (limit, hard_limit))
        except (ValueError, OSError):
            # macOS does not enforce RLIMIT_AS and rejects some values: keep going with the
            # limits the kernel supports instead of refusing to run the decoder.
            pass
    command = argv[separator + 1:]
    if not command:
        os._exit(2)
    os.execvp(command[0], command)


def limiter() -> str | None:
    """Path of a prlimit-compatible executable (util-linux on Linux, a generated shim on macOS)."""
    found = shutil.which("prlimit")
    if found or not IS_DARWIN:
        return found
    directory = Path.home() / ".cache" / "neo2-control"
    directory.mkdir(mode=0o700, parents=True, exist_ok=True)
    shim = directory / "prlimit"
    content = _SHIM.format(python=sys.executable)
    if not shim.exists() or shim.read_text() != content:
        tmp = directory / f".prlimit.{os.getpid()}"
        tmp.write_text(content)
        tmp.chmod(0o700)
        os.replace(tmp, shim)
    # The shim imports neo2_control: make sure it resolves in the child.
    package_root = str(Path(__file__).resolve().parent.parent)
    current = os.environ.get("PYTHONPATH", "")
    if package_root not in current.split(os.pathsep):
        os.environ["PYTHONPATH"] = package_root + (os.pathsep + current if current else "")
    return str(shim)


# ---------------------------------------------------------------- network interface binding
IP_BOUND_IF = 25  # <netinet/in.h> on macOS


def bind_to_interface(sock: socket.socket, interface: str) -> None:
    """Send and receive only through `interface` (the drone Wi-Fi)."""
    if hasattr(socket, "SO_BINDTODEVICE"):
        sock.setsockopt(socket.SOL_SOCKET, socket.SO_BINDTODEVICE, interface.encode() + b"\x00")
        return
    if IS_DARWIN:
        sock.setsockopt(socket.IPPROTO_IP, IP_BOUND_IF, socket.if_nametoindex(interface))
        return
    raise RuntimeError("interface binding requires Linux SO_BINDTODEVICE or macOS IP_BOUND_IF")


def interface_binding_supported() -> bool:
    return hasattr(socket, "SO_BINDTODEVICE") or IS_DARWIN


# ---------------------------------------------------------------- controller IPC
IPC_SOCKET_TYPE = socket.SOCK_STREAM if IS_DARWIN else socket.SOCK_SEQPACKET
_HEADER = struct.Struct("!I")


IPC_BUFFER_BYTES = 4 * 1024 * 1024
IPC_MAX_MESSAGE = 32768 + _HEADER.size


def ipc_configure(channel: socket.socket) -> socket.socket:
    """macOS: large buffers and a low-water mark of one whole message, so a non-blocking
    socket is only ever writable when a complete message fits (SEQPACKET-like atomicity)."""
    if IPC_SOCKET_TYPE == socket.SOCK_STREAM:
        channel.setsockopt(socket.SOL_SOCKET, socket.SO_SNDBUF, IPC_BUFFER_BYTES)
        channel.setsockopt(socket.SOL_SOCKET, socket.SO_RCVBUF, IPC_BUFFER_BYTES)
        channel.setsockopt(socket.SOL_SOCKET, socket.SO_SNDLOWAT, IPC_MAX_MESSAGE + 1024)
    return channel


def ipc_send(channel: socket.socket, data: bytes) -> None:
    if IPC_SOCKET_TYPE == socket.SOCK_SEQPACKET:
        if channel.send(data) != len(data):
            raise OSError("controller IPC short send")
        return
    frame = _HEADER.pack(len(data)) + data
    if channel.gettimeout() == 0.0 and not select.select([], [channel], [], 0)[1]:
        # Same contract as a full SEQPACKET socket: nothing written, caller sees EAGAIN.
        raise BlockingIOError("controller IPC queue full")
    previous = channel.gettimeout()
    try:
        if previous == 0.0:
            channel.settimeout(2.0)  # the low-water mark guarantees room: completes at once
        channel.sendall(frame)
    finally:
        channel.settimeout(previous)


def _recv_exact(channel: socket.socket, size: int, first: bool) -> bytes:
    chunks, received = [], 0
    previous = channel.gettimeout()
    try:
        while received < size:
            chunk = channel.recv(size - received)
            if not chunk:
                if first and received == 0:
                    raise EOFError
                raise ValueError("controller IPC packet truncated")
            chunks.append(chunk)
            received += len(chunk)
            if previous == 0.0 or (previous is not None and previous < 2.0):
                # A message already started: finish it even on a non-blocking socket.
                channel.settimeout(2.0)
            first = False
    finally:
        channel.settimeout(previous)
    return b"".join(chunks)


def ipc_receive(channel: socket.socket, maximum: int) -> bytes:
    if IPC_SOCKET_TYPE == socket.SOCK_SEQPACKET:
        data, _, flags, _ = channel.recvmsg(maximum)
        if flags & socket.MSG_TRUNC:
            raise ValueError("controller IPC packet truncated")
        if not data:
            raise EOFError
        return data
    (size,) = _HEADER.unpack(_recv_exact(channel, _HEADER.size, True))
    if not 0 < size <= maximum:
        raise ValueError("controller IPC packet limit")
    return _recv_exact(channel, size, False)


def peer_credentials(connection: socket.socket) -> tuple[int, int, int]:
    """(pid, uid, gid) of the process at the other end of an AF_UNIX socket."""
    if hasattr(socket, "SO_PEERCRED"):
        return struct.unpack("3i", connection.getsockopt(socket.SOL_SOCKET, socket.SO_PEERCRED,
                                                         struct.calcsize("3i")))
    if IS_DARWIN:
        SOL_LOCAL, LOCAL_PEERCRED, LOCAL_PEERPID = 0, 0x001, 0x002
        pid = struct.unpack("i", connection.getsockopt(SOL_LOCAL, LOCAL_PEERPID, 4))[0]
        # struct xucred { u_int cr_version; uid_t cr_uid; short cr_ngroups; gid_t cr_groups[16]; }
        raw = connection.getsockopt(SOL_LOCAL, LOCAL_PEERCRED, 4 + 4 + 2 + 2 + 16 * 4)
        _version, uid, ngroups = struct.unpack_from("IIh", raw)
        gid = struct.unpack_from("I", raw, 12)[0] if ngroups > 0 else -1
        return pid, uid, gid
    raise OSError("peer credentials unavailable on this platform")


def unix_address(path: Path, call):
    """bind/connect an AF_UNIX socket. Linux keeps the directory-fd trick; macOS (104-byte
    sun_path, no O_PATH) maps long paths to a private short directory, deterministically so
    both ends agree."""
    if hasattr(os, "O_PATH"):
        directory = os.open(path.parent, os.O_PATH | os.O_DIRECTORY | os.O_CLOEXEC)
        try:
            return call(f"/proc/self/fd/{directory}/{path.name}")
        finally:
            os.close(directory)
    text = str(path)
    if len(text.encode()) < 100:
        return call(text)
    short = Path("/tmp") / f"neo2-{os.getuid()}"
    try:
        short.mkdir(mode=0o700)
        os.chmod(short, 0o700)  # mkdir obeys umask (the owner runs with 0o177): fix it explicitly
    except FileExistsError:
        pass
    info = short.lstat()
    if not stat.S_ISDIR(info.st_mode) or info.st_uid != os.getuid() or info.st_mode & 0o077:
        raise OSError("unsafe short socket directory")
    return call(str(short / (hashlib.sha256(text.encode()).hexdigest()[:24] + ".sock")))


def _short_socket(path: Path) -> Path | None:
    if hasattr(os, "O_PATH") or len(str(path).encode()) < 100:
        return None
    return Path("/tmp") / f"neo2-{os.getuid()}" / (hashlib.sha256(str(path).encode()).hexdigest()[:24] + ".sock")


def unix_publish(path: Path) -> None:
    """After binding a long path on macOS, leave a symlink where callers look for it (glob)."""
    short = _short_socket(path)
    if short is not None and not path.exists():
        os.symlink(short, path)


def unix_unlink(path: Path) -> None:
    """Remove a rendezvous socket wherever unix_address placed it."""
    candidates = [path]
    short = _short_socket(path)
    if short is not None:
        candidates.append(short)
    for candidate in candidates:
        try:
            candidate.unlink()
        except FileNotFoundError:
            pass


class PidWatch:
    """Follows one exact process: pidfd on Linux, kqueue EVFILT_PROC on macOS."""

    def __init__(self, pid: int):
        self.pid = pid
        self._pidfd = None
        self._kqueue = None
        if hasattr(os, "pidfd_open"):
            self._pidfd = os.pidfd_open(pid)
        elif hasattr(select, "kqueue"):
            self._kqueue = select.kqueue()
            event = select.kevent(pid, filter=select.KQ_FILTER_PROC, flags=select.KQ_EV_ADD | select.KQ_EV_ONESHOT,
                                  fflags=select.KQ_NOTE_EXIT)
            try:
                self._kqueue.control([event], 0, 0)
            except ProcessLookupError:
                self._kqueue.close()
                self._kqueue = None
                self._exited = True
                return
        else:
            raise OSError("process watching unavailable")
        self._exited = False

    def exited(self) -> bool:
        if self._exited:
            return True
        if self._pidfd is not None:
            if select.select([self._pidfd], [], [], 0)[0]:
                os.close(self._pidfd)
                self._pidfd = None
                self._exited = True
        elif self._kqueue is not None:
            if self._kqueue.control(None, 1, 0):
                self._kqueue.close()
                self._kqueue = None
                self._exited = True
        return self._exited

    def send_signal(self, number: int) -> None:
        if self.exited():
            return
        if self._pidfd is not None:
            signal.pidfd_send_signal(self._pidfd, number)
        else:
            os.kill(self.pid, number)  # kqueue confirmed the process had not exited


def fd_path(fd: int) -> str:
    """Path that refers to an open directory fd: /proc/self/fd on Linux, F_GETPATH on macOS."""
    if os.path.isdir("/proc/self/fd"):
        return f"/proc/self/fd/{fd}"
    import fcntl
    F_GETPATH = 50  # <sys/fcntl.h> on macOS
    raw = fcntl.fcntl(fd, F_GETPATH, b"\0" * 1024)
    return raw.split(b"\0", 1)[0].decode()


_SYSTEM_SYMLINKS = ("tmp", "var", "etc")


def system_path(path) -> Path:
    """macOS: /tmp, /var and /etc are symlinks to /private/... Code that walks a path with
    O_NOFOLLOW (against symlink attacks) must start from the real location. Only these
    root-owned system links are translated; any other symlink is still refused."""
    path = Path(path)
    if IS_DARWIN and path.is_absolute() and len(path.parts) > 1 and path.parts[1] in _SYSTEM_SYMLINKS:
        root = Path("/" + path.parts[1])
        try:
            info = root.lstat()
        except OSError:
            return path
        if stat.S_ISLNK(info.st_mode) and info.st_uid == 0 and os.readlink(root) == f"private/{path.parts[1]}":
            return Path("/private", *path.parts[1:])
    return path


def release_ble_link(address: str) -> None:
    """Drop a BLE link a vanished process still holds. BlueZ keeps it; CoreBluetooth releases
    links when the owning process exits, so macOS needs nothing here."""
    if IS_DARWIN:
        return
    import subprocess
    try:
        subprocess.run(["bluetoothctl", "disconnect", address], stdin=subprocess.DEVNULL,
                       stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, timeout=5, check=False)
    except (OSError, subprocess.TimeoutExpired):
        pass


def wait_until(predicate, timeout: float, step: float = 0.05) -> bool:
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        if predicate():
            return True
        time.sleep(step)
    return predicate()
