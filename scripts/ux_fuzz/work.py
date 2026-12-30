"""What an agent asks for, and what it leaves running."""


import json


def questions(ally):
    ally.ask("question")
    ally.answerable("> Blue")
    ally.press("Down", "Enter")
    ally.answered()
    ally.told("Green")
    ally.ask("freeform")
    ally.answerable("What fixture label should I use?")
    ally.type("café 界")
    ally.press("Enter")
    ally.answered()
    ally.told("café 界")
    ally.ask("questions")
    ally.answerable("1 of 2")
    ally.press("Down", "Enter")
    ally.see("2 of 2")
    ally.press("Space", "Enter")
    ally.answered()
    ally.told("Green")
    ally.told("Unit")
    ally.ask("question")
    ally.answerable("> Blue")
    ally.press("Escape")
    ally.answered()


def permissions(ally):
    """Several requests at once: each answer goes to the one in view."""
    ally.ask("requests")
    ally.answerable("3 waiting")
    ally.press("Tab")
    ally.see("Second fixture request.")
    ally.press("Escape")
    ally.answerable("> Blue")
    ally.press("Enter")
    ally.answerable("First fixture request.")
    ally.press("Enter")
    ally.answered()
    written = sorted(path.name for path in ally.workspace.glob("request-*.txt"))
    ally.check(written == ["request-one.txt"], f"wrote {written} instead of what was allowed")


def plans(ally):
    ally.ask("plan")
    ally.answerable("Plan ready for review")
    ally.press("Down", "Down", "Down", "Enter")
    ally.type("Keep it small.")
    ally.press("Enter")
    ally.answered()
    ally.told("Keep it small.")
    ally.ask("plan")
    ally.answerable("> Approve")
    ally.press("Enter")
    ally.answered()
    ally.gone("Plan mode")


def commands(ally):
    ally.ask("command-error")
    ally.answerable("> Allow")
    ally.press("Enter")
    ally.answered()
    ally.see("exited with code 7")

    ally.ask("foreground")
    ally.answerable("> Allow")
    ally.press("Enter")
    ally.see("Running tools")
    ally.press("C-b")
    ally.see("○ Ready")
    ally.send("/exit")
    ally.see("Exit and stop 1 command?")
    # It ends while the question is open.
    ally.see("Exit Ally?")
    ally.press("Enter")
    ally.answered()
    ally.see("Background command ended")

    ally.ask("timeout")
    ally.answerable("> Allow")
    ally.press("Enter")
    ally.see("1 command running")
    ally.gone("1 command running")
    ally.answered()


def sessions(ally):
    """What a command left running has to say waits for the conversation that started it."""
    ally.ask("markdown")
    ally.answered()
    [first] = ally.saved("UX:markdown")
    first.with_name("other.json").write_text(first.read_text())

    ally.ask("foreground")
    ally.answerable("> Allow")
    ally.press("Enter")
    ally.see("Running tools")
    ally.press("C-b")
    ally.see("○ Ready")
    ally.send("/resume other")
    ally.gone("UX:foreground")
    ally.see("1 command running")
    asked = len(ally.requests())
    ally.gone("1 command running")
    ally.settled()
    ally.check(len(ally.requests()) == asked, "Ally replied in a conversation that did not start the command")
    ally.send(f"/resume {first.stem}")
    ally.see("Background command ended")
    ally.see(lambda _: len(ally.requests()) > asked, "a reply where the command was started")


def agents(ally):
    ally.ask("parallel")
    ally.see("agents running")
    ally.press("Down")
    ally.see("Fixture parallel child 3")
    ally.press("Down", "Down", "x")
    ally.see("⊘ Fixture parallel child 3")
    ally.press("Up", "Enter")
    ally.see("esc back to main")
    ally.press("Escape")
    ally.see("Type a message")
    ally.gone("agents running")
    ally.gone("agent running")
    ally.answered()

    ally.ask("message")
    ally.see("Message from Fixture messenger")
    ally.gone("agent running")
    ally.answered()

    ally.ask("delegate-permission")
    ally.answerable("> Allow")
    ally.press("Enter")
    ally.gone("agent running")
    ally.answered()
    ally.check((ally.workspace / "permission-demo.txt").exists(), "the agent did not write what was allowed")


def failures(ally):
    """The conversation goes on after a model server, a tool or an agent failed."""
    ally.ask("failure")
    ally.answered()
    ally.see("Fixture complete.")
    ally.ask("partial-error")
    ally.answered()
    ally.see("broke off twice")
    ally.ask("invalid-batch")
    ally.answered()
    ally.see("invalid tool calls")
    ally.check(len(ally.requests()) == ally.asked + 2, "malformed batch did not stop after one retry")
    ally.check(not any(m.get("tool_calls") for m in ally.requests()[-1]["messages"]),
               "replayed a malformed tool call in the repair request")
    ally.ask("tool-error")
    ally.answered()
    ally.see("File not found")
    ally.ask("delegate-fail")
    ally.answered()
    ally.ask("thinking")
    ally.answered()
    ally.see("Fixture complete.")


def damaged(ally):
    """A failed switch must leave the original conversation writable and the broken one untouched."""
    ally.ask("markdown", "BEFORE_DAMAGE")
    ally.answered()
    [first] = ally.saved("BEFORE_DAMAGE")
    broken = first.with_name("damaged.json")
    manifest = json.loads(first.read_text())
    manifest.update(id="damaged", name="damaged")
    manifest["messages"].append({"role": "assistant", "content": "", "tool_calls": [None]})
    original = json.dumps(manifest)
    broken.write_text(original)
    ally.ask("slow")
    ally.see("Streaming fixture progress")
    ally.send("/resume damaged")
    ally.see("Wait for active")
    ally.press("Escape")
    ally.see("Interrupted")
    ally.see("○ Ready")
    ally.send("/resume damaged")
    ally.see("cannot be read")
    ally.ask("markdown", "AFTER_DAMAGE")
    ally.answered()
    ally.check(ally.saved("AFTER_DAMAGE") == [first], "failed resume changed the active session")
    ally.check(broken.read_text() == original, "failed resume rewrote the damaged session")
