#!/usr/bin/env python3
"""Resize the built Ally CLI in a private tmux server with a loopback fixture.

Run npm run build, then python3 scripts/ux-fuzz-resize.py. Pass --output DIR
to keep plain-text screens and scrollback. Requires tmux with resize-window.
"""
import argparse
import json
from pathlib import Path
import shlex
import subprocess
import tempfile
import time

REPO = Path(__file__).resolve().parents[1]
CLI = REPO / "dist/cli.js"
DRAFT = "DRAFT abcdefghijklmnop 界 café"
REPLY = "Fixture complete."


def exercise(root, output):
    failures = []

    def tmux(*args, check=True):
        return subprocess.run(
            ["tmux", "-S", str(root / "sock"), "-f", "/dev/null", *args],
            check=check, capture_output=True, text=True, timeout=10,
        ).stdout

    def check(name, condition, message):
        if not condition:
            failures.append(f"{name}: {message}")

    def capture(name, ready=None, history=False):
        if ready:
            deadline = time.monotonic() + 15
            while not ready(tmux("capture-pane", "-p", *(["-S", "-"] if history else []))):
                if time.monotonic() >= deadline:
                    raise RuntimeError(f"{name} timed out\n{tmux('capture-pane', '-p')}")
                time.sleep(0.1)
        # Let deferred repaint and the last streaming flush settle before checking.
        time.sleep(0.45)
        view = tmux("capture-pane", "-p")
        if output:
            (output / f"{name}.screen").write_text(view)
            (output / f"{name}.ansi").write_text(tmux("capture-pane", "-p", "-e"))
            (output / f"{name}.all").write_text(tmux("capture-pane", "-p", "-S", "-"))
        return view

    def resize(width, height):
        tmux("resize-window", "-x", str(width), "-y", str(height))

    def submit(value):
        tmux("send-keys", "-l", value)
        time.sleep(0.12)
        tmux("send-keys", "Enter")

    def reply(number, resize_during_stream=False):
        label = f"TEST_{number}"
        submit(f"UX:markdown {label}")
        if resize_during_stream:
            partial = capture("streaming", lambda s: label in s and "Fixture response" in s.split(label)[-1])
            check("streaming", REPLY not in partial.split(label)[-1], "missed streaming interval")
            resize(72, 24)
            time.sleep(0.15)
            resize(100, 40)

        def complete(screen):
            tail = screen.rpartition(label)[2]
            return label in screen and REPLY in tail and "Ready" in tail

        return capture(label, complete, history=True)

    def draft_view(name):
        view = capture(name)
        check(name, view.count("DRAFT") == 1 and DRAFT in view, "draft missing, torn or duplicated")
        check(name, REPLY in view, "latest reply missing")
        return view

    def permission(name):
        view = capture(name)
        check(name, "permission-demo.txt" in view.split("Permission ·")[-1], "approval target hidden")
        check(name, "> Allow This Target" in view, "approval selection lost")

    workspace = root / "workspace"
    data = root / "data"
    profile = data / "profiles/default"
    profile.mkdir(parents=True)
    with subprocess.Popen([
        "node", REPO / "scripts/ux-fuzz-provider.mjs", "--port", "0",
        "--workdir", workspace, "--delay-ms", "58",
    ], stdout=subprocess.PIPE, text=True) as provider:
        try:
            fixture = json.loads(provider.stdout.readline())
            (profile / "config.json").write_text(json.dumps(dict(
                setup_completed=True, provider="ollama", endpoint=fixture["endpoint"],
                model=fixture["model"], context_size=32768,
                permission_mode="manual", mouse_support="off",
            )))
            # Keep the pane alive after a normal exit to inspect shell scrollback.
            command = (
                "echo BEFORE_ALLY; "
                f"env ALLY_DATA_DIR={shlex.quote(str(data))} node {shlex.quote(str(CLI))}; "
                'echo AFTER_ALLY_$?; sleep 30'
            )
            tmux("new-session", "-d", "-s", "resize", "-x", "100", "-y", "40",
                 "-c", str(workspace), command)
            capture("startup", lambda s: "Type a message" in s)
            initial = reply(1)
            for name, width, height in [
                ("grow", 100, 46), ("restore", 100, 40),
                ("narrow", 90, 40), ("widen", 100, 40),
            ]:
                resize(width, height)
                view = capture(name)
                for label in ("TEST_1", "café 界", "deterministic", 'console.log("fixture")',
                              REPLY, "Type a message"):
                    check(name, view.count(label) == 1, f"missing or duplicated {label!r}")
                if (width, height) == (100, 40):
                    check(name, view == initial, "screen changed after round trip")

            reply(2, resize_during_stream=True)
            reply(3)
            tmux("send-keys", "-l", DRAFT)
            capture("draft", lambda s: DRAFT in s)
            resize(40, 13)
            draft_view("compact")
            resize(120, 42)
            large = draft_view("large")
            check("large", large.count("TEST_3") == 1, "latest prompt missing or duplicated")
            resize(120, 18)
            draft_view("short")
            resize(120, 42)
            check("tall", draft_view("tall") == large, "screen changed after height round trip")
            for width in (52, 35, 75, 135, 80, 100, 52, 120):
                resize(width, 42)
                time.sleep(0.03)
            check("drag", draft_view("drag") == large, "screen changed after rapid resizing")

            tmux("send-keys", "PageUp")
            earlier = capture("page-up")
            check("page-up", "UX:markdown TEST_1" in earlier or "UX:markdown TEST_2" in earlier,
                  "earlier messages not visible")
            tmux("send-keys", "PageDown")
            check("page-down", draft_view("page-down") == large, "did not return to live view")
            tmux("send-keys", "C-f")
            time.sleep(0.2)
            tmux("send-keys", "-l", "TEST_1")
            check("search", "UX:markdown TEST_1" in capture("search"), "first message not found")
            tmux("send-keys", "Escape")
            draft_view("leave-search")

            # Paste via the isolated server so embedded newlines cannot submit.
            tmux("set-buffer", "\nsecond café")
            tmux("paste-buffer", "-p", "-r")
            capture("multiline", lambda s: "second café" in s)
            tmux("send-keys", "Left")
            resize(52, 16)
            capture("multiline-narrow")
            resize(120, 42)
            time.sleep(0.45)
            tmux("send-keys", "-l", "!")
            restored = capture("multiline-restored")
            check("multiline", DRAFT in restored and "second caf!é" in restored,
                  "draft or cursor position changed across resize")

            tmux("send-keys", "C-e", "C-u")
            capture("cleared", lambda s: "Type a message" in s)
            submit("UX:permission")
            capture("approval", lambda s: "> Allow" in s)
            tmux("send-keys", "Down")
            permission("selected")
            resize(42, 12)
            permission("compact-approval")
            resize(100, 36)
            permission("restored-approval")
            tmux("send-keys", "Escape")
            capture("denied", lambda s: "Type a message" in s and "Ready" in s)
            check("denied", not (workspace / "permission-demo.txt").exists(), "unexpected write")

            # Approve one fixture write inside the temporary workspace.
            submit("UX:review")
            capture("edit-approval", lambda s: "> Allow" in s and "review-demo.txt" in s)
            tmux("send-keys", "Enter")
            compact = capture("edit-summary", lambda s: "Ready" in s and "review-demo.txt" in s)
            fixture_text = "Deterministic bounded reviewer UX fixture"
            check("edit-summary", "+1" in compact and fixture_text not in compact, "expected only the edit count")
            tmux("send-keys", "C-o")
            capture("edit-details", lambda s: fixture_text in s)
            resize(72, 24)
            # The final reply fills a short pane. Page up to the expanded edit.
            capture("edit-tail", lambda s: REPLY in s)
            tmux("send-keys", "PageUp")
            capture("edit-narrow", lambda s: fixture_text in s)
            tmux("send-keys", "Escape")
            resize(100, 36)
            capture("edit-restored", lambda s: fixture_text in s)
            tmux("send-keys", "C-o")
            capture("edit-closed", lambda s: "+1" in s and fixture_text not in s)

            # Menus should leave the transcript unchanged. Exercise each through
            # real completion, command dispatch, modal routing, and Escape.
            for command, title in [
                ("help", "Command help"), ("config", "Settings"), ("skill", "Skills"),
                ("todo", "Todos"), ("task", "Background tasks"), ("memory", "Project memory"),
                ("schedule", "Scheduled tasks"), ("marketplace", "Plugin marketplace"),
                ("instructions", "Profile instructions"), ("run", "Resumable objectives"),
                ("project", "Project instructions"), ("debug", "Diagnostics"),
            ]:
                submit("/" + command)
                capture("menu-" + command, lambda s: title in s and "esc" in s.lower())
                tmux("send-keys", "Escape")
                returned = capture("back-" + command, lambda s: "Type a message" in s)
                check(command, "> /" + command not in returned, "menu echoed into transcript")

            for partial in ["cl", "config r"]:
                tmux("send-keys", "-l", "/" + partial)
                capture("suggest-" + partial, lambda s: "suggestion" in s and "enter accept" in s)
                tmux("send-keys", "Enter")
                expected = "/clear" if partial == "cl" else "/config reset"
                suggestion = capture("partial-" + partial)
                check(partial, "Confirm command" not in suggestion and "> " + expected in suggestion,
                      "partial command was submitted or lost")
                if "suggestion" in suggestion:
                    tmux("send-keys", "Escape")
                    time.sleep(0.2)
                tmux("send-keys", "C-u")
                capture("reset-input-" + partial, lambda s: "Type a message" in s)

            for command in ["clear", "config reset"]:
                submit("/" + command)
                capture("confirm-" + command, lambda s: "Confirm command" in s and "> Cancel" in s)
                tmux("send-keys", "Enter")
                canceled = capture("cancel-" + command, lambda s: "Type a message" in s)
                check(command, REPLY in canceled and "Manual" in canceled, "cancel changed the session")

            submit("/exit")
            end = capture("exit", lambda s: "AFTER_ALLY_" in s)
            check("exit", "AFTER_ALLY_0" in end, "unsuccessful CLI exit")
            check("exit", "BEFORE_ALLY" in tmux("capture-pane", "-p", "-S", "-"),
                  "pre-existing shell history erased")
        finally:
            provider.terminate()
            tmux("kill-server", check=False)
    return failures


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--output", type=Path)
    args = parser.parse_args()
    if not CLI.is_file():
        parser.error("Build Ally first with npm run build")
    if args.output:
        args.output.mkdir(parents=True, exist_ok=True)
    with tempfile.TemporaryDirectory(prefix="ally-resize-") as directory:
        failures = exercise(Path(directory).resolve(), args.output)
    print("\n".join(failures) if failures else "Terminal resize checks passed")
    raise SystemExit(bool(failures))
