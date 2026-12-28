"""Closing a terminal can signal just the shell, leaving Ally to notice EOF."""

import fcntl
import os
import pty
import select
import struct
import subprocess
import termios
import time

from .terminal import CLI, ESCAPE_SEQUENCE, Failure, PATIENCE


def without_signal(ally):
    # Share the fixture provider but give the child its own data and no controlling
    # terminal. Closing the master then exercises input loss without SIGHUP.
    data = ally.root / "hangup"
    data.mkdir()
    (data / "config.json").write_bytes(ally.config_file.read_bytes())
    ready = data / "ready"
    env = {"PATH": os.environ["PATH"], "HOME": str(ally.root / "home"),
           "TERM": "xterm-256color", "ALLY_DATA_DIR": str(data)}
    master, slave = pty.openpty()
    child = None
    try:
        with os.fdopen(master, "rb", buffering=0) as screen:
            with os.fdopen(slave, "r+b", buffering=0) as tty:
                fcntl.ioctl(tty, termios.TIOCSWINSZ, struct.pack("HHHH", ally.rows, ally.columns, 0, 0))
                child = subprocess.Popen(
                    ["node", CLI, "--ready-file", ready], cwd=ally.workspace, env=env,
                    stdin=tty, stdout=tty, stderr=subprocess.PIPE, start_new_session=True,
                )
            deadline = time.monotonic() + PATIENCE
            while not ready.exists():
                if child.poll() is not None or time.monotonic() >= deadline:
                    raise Failure("Ally never became ready in the test terminal")
                if select.select([screen], [], [], 0.05)[0]:
                    screen.read(65536)
        try:
            _, errors = child.communicate(timeout=10)
        except subprocess.TimeoutExpired:
            raise Failure("Ally survived the loss of its terminal") from None
        if child.returncode != 129 or ESCAPE_SEQUENCE.sub("", errors.decode()).strip():
            raise Failure(f"expected hangup exit 129, got {child.returncode}: {errors!r}")
    finally:
        if child is not None and child.poll() is None:
            child.kill()
            child.communicate()
