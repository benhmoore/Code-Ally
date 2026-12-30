"""The conversation, a draft and a request keep their place while the window changes size."""

import time

REPLY = "Fixture complete."
DRAFT = "DRAFT abcdefghijklmnop 界 café"
EDIT = "Deterministic bounded reviewer UX fixture"


def conversation(ally):
    ally.resize(100, 40)
    ally.ask("markdown", "TEST_1")
    before = ally.answered()
    for columns, rows in [(100, 46), (100, 40), (90, 40), (100, 40)]:
        ally.resize(columns, rows)
        screen = ally.settled()
        for text in ["TEST_1", "café 界", "deterministic", 'console.log("fixture")', REPLY, "Type a message"]:
            ally.check(screen.count(text) == 1, f"{text!r} is missing or there twice")
    ally.check(screen == before, "the same size does not look the same again")

    ally.ask("slow", "TEST_2")
    ally.see("Streaming fixture progress")
    for columns, rows in [(72, 24), (40, 13), (100, 40)]:
        ally.resize(columns, rows)
        time.sleep(0.2)
    ally.press("Escape")
    ally.see("Interrupted")
    ally.ask("markdown", "TEST_3")
    ally.answered()

    ally.type(DRAFT)
    ally.resize(40, 13)
    draft(ally)
    ally.resize(120, 42)
    large = draft(ally)
    ally.resize(120, 18)
    draft(ally)
    ally.resize(120, 42)
    ally.check(draft(ally) == large, "the same height does not look the same again")
    for columns in [52, 35, 75, 135, 80, 100, 52, 120]:
        ally.resize(columns, 42)
        time.sleep(0.03)
    ally.check(draft(ally) == large, "dragging the edge of the window left something behind")

    ally.press("PageUp")
    ally.see("esc latest")
    ally.press("PageDown")
    ally.see(lambda screen: screen == large, "the latest output again")
    ally.press("C-f")
    ally.type("TEST_1")
    ally.see("UX:markdown TEST_1")
    ally.press("Escape")
    draft(ally)

    ally.paste("\nsecond café")
    ally.see("second café")
    ally.press("Left")
    ally.resize(52, 16)
    ally.settled()
    ally.resize(120, 42)
    ally.press("!")
    ally.see("second caf!é")
    ally.check(DRAFT in ally.screen(), "the first line of the draft is gone")
    ally.clear()


def draft(ally):
    screen = ally.settled()
    ally.check(screen.count(DRAFT) == 1, "the draft is missing, torn or there twice")
    ally.check(REPLY in screen, "the latest reply is out of view")
    return screen


def requests(ally):
    ally.resize(100, 36)
    ally.ask("permission")
    ally.answerable("> Allow")
    ally.press("Down")
    for columns, rows in [(100, 36), (42, 12), (100, 36)]:
        ally.resize(columns, rows)
        screen = ally.settled()
        ally.check("permission-demo.txt" in screen.rpartition("Permission")[2], "what is asked for is out of view")
        ally.check("> Allow this target" in screen, "the selection moved")
    ally.press("Escape")
    ally.answered()
    ally.check(not (ally.workspace / "permission-demo.txt").exists(), "wrote what was denied")

    # Both lines start alike. A clipped suffix would hide the actual change.
    file = ally.workspace / "review-demo.txt"
    file.write_text("Deterministic bounded reviewer UX ORIGINAL.\n")
    ally.ask("wide-edit")
    ally.answerable("> Allow")
    ally.resize(40, 12)
    seen = set()
    for _ in range(12):
        page = ally.settled()
        for word in ("ORIGINAL", "UPDATED"):
            if word in page:
                seen.add(word)
        if len(seen) == 2:
            break
        ally.press("PageDown")
    ally.check(len(seen) == 2, "a permission diff hid the changed text")
    ally.resize(100, 36)
    ally.settled()
    ally.press("Escape")
    ally.answered()
    ally.check("ORIGINAL" in file.read_text(), "denied review changed the file")
    file.unlink()

    ally.ask("review")
    ally.answerable("> Allow")
    ally.press("Enter")
    screen = ally.answered()
    ally.check("+1" in screen and EDIT not in screen, "an edit starts with its content folded")
    ally.press("C-o")
    ally.see(EDIT)
    ally.resize(72, 14)
    for _ in range(4):
        if EDIT in ally.settled():
            break
        ally.press("PageUp")
    ally.check(EDIT in ally.screen(), "the content cannot be scrolled to")
    ally.press("Escape")
    ally.resize(100, 36)
    ally.see(EDIT)
    ally.press("C-o")
    ally.gone(EDIT)
