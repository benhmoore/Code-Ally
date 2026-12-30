"""The built Ally in a private tmux server, with everything it could touch in one temporary folder.

Wait for what the screen has to show instead of sleeping. A fixed pause is
either too short on a busy machine or a waste on any other.
"""

import contextlib
import json
import os
from pathlib import Path
import re
import shlex
import signal
import subprocess
import tempfile
import time

REPO = Path(__file__).resolve().parents[2]
CLI = REPO / "dist/cli.js"
PROVIDER = REPO / "scripts/ux-fuzz-provider.mjs"

PROMPT = "Type a message"
# Ally starts, and a turn of the fixture ends, in a fraction of this. It is for a machine that is busy with something else.
PATIENCE = 45
# Nothing else changes for this long once a screen is final.
QUIET = 0.4
# A request takes answers half a second after it came up, because until then a key may have been meant for the prompt.
ARMING = 0.8
# What moves for as long as something runs: the spinner and how long it took so far.
# Until the model answers, a circle blinks in place of the spinner.
SPINNER = re.compile("[◠◡◜◝◞◟]|[○ ] Thinking")
ELAPSED = re.compile(r"\b(\d+m )?\d+s\b")
ESCAPE_SEQUENCE = re.compile(r"\x1b\[[0-9;?]*[A-Za-z]")


class Failure(Exception):
    """What the terminal shows is not what it should."""


class Ally:
    """One run of Ally. Use it in a `with` block, which leaves no process and no file behind."""

    def __init__(self, columns, rows, delay_ms=5, output=None, **config):
        self.columns, self.rows = columns, rows
        self.delay_ms = delay_ms
        self.output = output
        self.config = config
        self.captures = 0

    def __enter__(self):
        self.folder = tempfile.TemporaryDirectory(prefix="ally-ux-")
        self.root = Path(self.folder.name).resolve()
        self.workspace = self.root / "workspace"
        self.data = self.root / "data"
        self.trace = self.root / "trace.jsonl"
        self.provider = None
        try:
            self._start()
        except BaseException:
            self.__exit__()
            raise
        return self

    def __exit__(self, *_):
        try:
            self._stop()
        finally:
            if self.provider:
                self.provider.terminate()
                self.provider.communicate(timeout=10)
            self.folder.cleanup()

    def _stop(self):
        """Close the terminal and wait for everything in it, which saves its data before it goes."""
        pane = self._tmux("display-message", "-p", "#{pane_pid}", check=False).strip()
        self._tmux("kill-server", check=False)
        if not pane:
            return
        # The shell of a pane leads a process group, and Ally is in it. macOS
        # says that a group is not permitted when all of it has ended.
        deadline = time.monotonic() + 15
        with contextlib.suppress(ProcessLookupError, PermissionError):
            while time.monotonic() < deadline:
                os.killpg(int(pane), 0)
                time.sleep(0.05)
            os.killpg(int(pane), signal.SIGKILL)

    def _start(self):
        self.provider = subprocess.Popen(
            ["node", PROVIDER, "--port", "0", "--workdir", self.workspace, "--trace", self.trace,
             "--delay-ms", str(self.delay_ms), "--max-requests", "3000"],
            stdout=subprocess.PIPE, text=True,
        )
        fixture = json.loads(self.provider.stdout.readline())
        self.endpoint = fixture["endpoint"]
        self.trace.touch()
        (self.root / "home").mkdir()
        self.data.mkdir()
        self.config_file = self.data / "config.json"
        self.config_file.write_text(json.dumps({
            "setup_completed": True, "provider": "ollama", "endpoint": self.endpoint, "model": fixture["model"],
            "context_size": 32768, "permission_mode": "manual", "mouse_support": "off",
            "enable_session_title_generation": False, **self.config,
        }))
        subprocess.run(["git", "init", "-q", self.workspace], check=True)
        # The shell outlives Ally, so that what it leaves on the screen can be read.
        command = f"echo BEFORE_ALLY; node {shlex.quote(str(CLI))} 2>{shlex.quote(str(self.root / 'stderr'))}; echo AFTER_ALLY_$?; sleep 600"
        self._tmux("new-session", "-d", "-x", str(self.columns), "-y", str(self.rows), "-c", str(self.workspace), command)
        self.see(PROMPT)

    def _tmux(self, *args, check=True):
        # Only this environment reaches Ally: no key, server or folder of whoever runs the checks.
        environment = {
            "PATH": os.environ["PATH"], "SHELL": "/bin/sh", "LANG": "C.UTF-8",
            "HOME": str(self.root / "home"), "ALLY_DATA_DIR": str(self.data),
        }
        result = subprocess.run(
            ["tmux", "-u", "-S", str(self.root / "sock"), "-f", "/dev/null", *args],
            capture_output=True, text=True, timeout=30, env=environment,
        )
        if check and result.returncode:
            raise Failure(f"tmux {args[0]}: {result.stderr.strip()}")
        return result.stdout

    # What someone does.

    def type(self, text):
        """Text without a line break. It arrives as fast as a paste, but is not one."""
        self._tmux("send-keys", "-l", text)
        ending = "".join(text.split())[-8:]
        self.see(lambda screen: ending in "".join(screen.split()), f"the typed {ending!r}")

    def paste(self, text):
        self._tmux("set-buffer", text)
        self._tmux("paste-buffer", "-p", "-r")

    def press(self, *keys):
        """Keys as tmux names them, one after another."""
        for key in keys:
            self._tmux("send-keys", key)
            # The key after an Escape would be read as Alt and that key.
            time.sleep(0.15 if key == "Escape" else 0.03)

    def send(self, text):
        self.type(text)
        self.press("Enter")

    def clear(self):
        """Empty the prompt, whatever is in it and wherever the cursor is."""
        self.press("C-c")
        self.see(PROMPT)

    def ask(self, marker, label=""):
        """Send a prompt that the fixture answers. The label tells it from others on the screen."""
        self.asked = len(self.requests())
        self.send(f"UX:{marker} {label}".strip())

    def resize(self, columns, rows):
        self.columns, self.rows = columns, rows
        self._tmux("resize-window", "-x", str(columns), "-y", str(rows))

    # What there is to see.

    def screen(self):
        return self._tmux("capture-pane", "-p")

    def history(self):
        return self._tmux("capture-pane", "-p", "-S", "-")

    def see(self, wanted, what=None, patience=PATIENCE):
        """Wait for a text, or for a function of the screen to be true. Returns the screen."""
        shows = wanted if callable(wanted) else lambda screen: wanted in screen
        deadline = time.monotonic() + patience
        while not shows(screen := self.screen()):
            if time.monotonic() > deadline:
                raise Failure(f"never showed {what or repr(wanted)}\n{self.framed(screen)}")
            time.sleep(0.05)
        self._keep(screen)
        return screen

    def answered(self):
        """Wait for the end of the turn that `ask` began."""
        def ended(screen):
            return PROMPT in screen and not SPINNER.search(screen) and len(self.requests()) > self.asked

        # Between two steps of a turn nothing runs for a moment.
        while not ended(screen := self.settled()):
            self.see(ended, "the end of the turn")
        return screen

    def answerable(self, wanted, what=None):
        """Wait for a request of an agent, until it takes an answer."""
        self.see(wanted, what)
        time.sleep(ARMING)

    def gone(self, text):
        return self.see(lambda screen: text not in screen, f"a screen without {text!r}")

    def settled(self):
        """The screen once nothing but a timer changes."""
        def still(screen):
            return ELAPSED.sub("", SPINNER.sub("", screen))

        last, since = self.screen(), time.monotonic()
        deadline = since + PATIENCE
        while time.monotonic() - since < QUIET:
            if time.monotonic() > deadline:
                raise Failure(f"never stopped drawing\n{self.framed(last)}")
            time.sleep(0.05)
            screen = self.screen()
            if still(screen) != still(last):
                since = time.monotonic()
            last = screen
        self._keep(last)
        return last

    def check(self, condition, message):
        if not condition:
            raise Failure(f"{message}\n{self.framed(self.screen())}")

    def requests(self):
        """What the model was asked, oldest first."""
        entries = map(json.loads, self.trace.read_text().splitlines())
        return [entry for entry in entries if entry["event"] == "request" and entry["url"] == "/api/chat"]

    def saved(self, text):
        """The files of the sessions with this text, once there are any. Ally saves a moment after a turn."""
        def files():
            return [path for path in self.data.glob("projects/*/sessions/*.json")
                    if path.name != "history.json" and text in path.read_text()]

        self.see(lambda _: files(), f"a saved session with {text!r}")
        return files()

    def told(self, text):
        """The last result of a tool that reached the model."""
        results = [message["content"] for message in self.requests()[-1]["messages"] if message["role"] == "tool"]
        self.check(text in results[-1], f"the model was told {results[-1]!r}, without {text!r}")

    def leave(self):
        """Exit, and check what is left behind: a successful exit, the shell as it was, and no complaint."""
        self.send("/exit")
        self.see("AFTER_ALLY_")
        self.check("AFTER_ALLY_0" in self.screen(), "exited with an error")
        self.check("BEFORE_ALLY" in self.history(), "erased what the shell had printed")
        complaint = ESCAPE_SEQUENCE.sub("", (self.root / "stderr").read_text()).strip()
        self.check(not complaint, f"wrote to stderr: {complaint}")

    def framed(self, screen):
        return f"{self.columns}x{self.rows}\n" + "\n".join(f"  |{line}" for line in screen.rstrip("\n").split("\n"))

    def _keep(self, screen):
        if not self.output:
            return
        self.captures += 1
        (self.output / f"{self.captures:03d}-{self.columns}x{self.rows}.txt").write_text(screen)
