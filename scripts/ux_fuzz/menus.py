"""Commands and what they open: menus, settings, questions and forms."""

# What each command opens says.
MENUS = {
    "help": "Help", "config": "Settings", "model": "Primary model", "connections": "Model connections",
    "model background": "Background model", "model vision": "Vision model", "usage": "Usage",
    "resume": "Resume session", "rewind": "Rewind conversation", "undo": "Undo a file change", "todo": "Todos",
    "processes": "Background commands", "memory": "Project memory", "skill": "Skills", "mcp": "MCP servers",
    "instructions": "instructions", "project": "Project instructions", "debug": "Diagnostics",
}


def menus(ally):
    ally.ask("markdown")
    before = ally.answered()
    for command, title in MENUS.items():
        ally.send(f"/{command}")
        ally.see(lambda screen: title in screen and "esc close" in screen, f"the menu of /{command}")
        ally.press("Down", "Up", "Escape")
        ally.see(lambda screen: screen == before, f"the conversation as it was before /{command}")


def settings(ally):
    ally.send("/config set context_size=8192")
    ally.see("Context size set to 8,192 tokens")
    for change, problem in [("context_size=-1", "must be at least 1"), ("temperature=warm", "✕ Temperature"), ("madeup=1", "✕ No setting")]:
        ally.send(f"/config set {change}")
        ally.see(problem)
    ally.send("/config show context_size")
    ally.see("Current: 8,192 tokens")
    ally.send("/config reset context_size")
    ally.see("> Cancel")
    ally.press("Down", "Enter")
    ally.see("32,768 tokens")


def questions(ally):
    """Something is deleted only after someone agrees, however the command was entered."""
    ally.ask("markdown")
    ally.answered()
    ally.type("/cle")
    ally.see("> /clear")
    ally.press("Enter")
    ally.see("> Cancel")
    ally.press("Enter")
    ally.see("Type a message")
    ally.check("Fixture complete." in ally.screen(), "Cancel cleared the conversation")
    ally.send("/clear")
    ally.see("> Cancel")
    ally.press("Down", "Enter")
    ally.gone("Fixture complete.")
    ally.see("Type a message")


def setup(ally):
    ally.send("/config setup")
    ally.see("1 of 6")
    ally.press("Enter")
    ally.see("2 of 6")
    ally.press("C-u")
    ally.type("nowhere")
    ally.press("Enter", "Enter")
    ally.see("http")
    ally.check("2 of 6" in ally.screen(), "went on with an address that cannot be used")
    ally.press("Up", "C-u")
    ally.type(ally.endpoint)
    ally.press("Enter", "Enter")
    for step in ["3 of 6", "4 of 6", "5 of 6"]:
        ally.see(step)
        ally.press("Enter")
    ally.see("6 of 6")
    ally.press("Escape")
    ally.see("5 of 6")
    ally.press("Enter")
    ally.see("> Save")
    ally.press("Enter")
    ally.see("Type a message")


def project(ally):
    """A form keeps what was entered on the way back and asks before it throws it away."""
    ally.send("/project init")
    ally.see("1 of 8")
    ally.press("C-u")
    ally.type("試験 🦊")
    ally.press("Enter")
    ally.see("2 of 8")
    ally.press("Escape")
    ally.see("試験 🦊")
    ally.press("Escape")
    ally.see("Discard what you entered?")
    ally.press("Down", "Enter")
    ally.see("Type a message")


def usage(ally):
    ally.ask("markdown")
    before = ally.answered()
    periods = ["session", "today", "week", "month", "all"]
    labels = ["Session", "Today", "7 days", "30 days", "All time"] if ally.columns >= 70 else ["Session", "Today", "7d", "30d", "All"]
    ally.send("/usage")
    ally.see("[Overview]")
    for label in [*labels, "Overview"]:
        ally.press("Tab")
        ally.see(f"[{label}]")
    for label in reversed(labels):
        ally.press("Left")
        ally.see(f"[{label}]")
    ally.press("BTab")
    ally.see("[Overview]")
    ally.press("Escape")
    for period, label in zip(periods, labels):
        ally.send(f"/usage {period}")
        ally.see(f"[{label}]")
        ally.press("Escape")
        ally.see(lambda screen: screen == before, "the conversation after usage")


def additions(ally):
    for command, title, parent in [("connections", "Add a connection", "Model connections"),
                                   ("mcp", "Add an MCP server", "MCP servers")]:
        ally.send(f"/{command} add")
        ally.see(title)
        ally.press("Escape")
        ally.see(parent)
        ally.press("Escape")
        ally.see("Type a message")
