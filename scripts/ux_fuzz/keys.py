"""Keys and sizes in any order leave a prompt that works."""

import random

KEYS = ["Up", "Down", "Left", "Right", "Home", "End", "Tab", "BTab", "Escape", "BSpace", "Enter",
        "C-a", "C-e", "C-f", "C-k", "C-o", "C-u", "C-w", "C-y", "C-z", "PageUp", "PageDown", "x", "界", "/", "é"]
SIZES = [(120, 36), (80, 24), (40, 12), (100, 40)]


def random_keys(ally, seed, events=240):
    pick = random.Random(seed)
    ally.ask("markdown")
    ally.answered()
    for event in range(events):
        if event % 20 == 0:
            ally.resize(*pick.choice(SIZES))
        # Without Ctrl+C, because a second one exits.
        ally.press(pick.choice(KEYS))
        if event % 40 == 0:
            ally.check("AFTER_ALLY_" not in ally.settled(), "Ally exited")
    # Out of whatever is open, one step at a time. Two at once on an empty prompt open the messages to rewind to.
    for _ in range(12):
        screen = ally.settled()
        if "Type a message" in screen:
            break
        ally.press("Escape" if "esc " in screen else "C-c")
    ally.type("STILL HERE")
    ally.clear()


def columns(ally):
    for text, expected in [("界", "ab!cd"), ("👩‍💻", "ab!cd"), ("é", "a!bcd")]:
        ally.paste(f"{text}\nabcd")
        ally.see("abcd")
        ally.press("Home", "Up", "End", "Down", "!")
        ally.see(expected)
        ally.clear()
