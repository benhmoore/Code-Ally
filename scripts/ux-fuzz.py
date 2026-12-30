#!/usr/bin/env python3
"""Check the built Ally in real terminals of several sizes, against a loopback model fixture.

Run `npm run build` first, then `npm run test:terminal`. Needs tmux and the Python standard library. Every
check has its own tmux server, data folder and project, and ~/.ally is not
read. Exits with 1 and the screen of each failure if anything is wrong.
"""

import argparse
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
import shutil
import sys
import time

from ux_fuzz import hangup, keys, menus, resize, work
from ux_fuzz.terminal import Ally, CLI, Failure

SIZES = [(100, 34), (44, 16)]
SMALL = (40, 12)


def checks(seed, extended=False):
    """Name, size and what to do."""
    yield "damaged", (100, 34), work.damaged
    yield "queue", (100, 34), work.queue
    yield "hangup", (100, 34), hangup.without_signal
    yield "crash", (100, 34), hangup.crash
    yield "resize-conversation", (100, 40), resize.conversation
    yield "resize-requests", (100, 36), resize.requests
    sizes = [*SIZES, (80, 24), (132, 42)] if extended else SIZES
    for size in [*sizes, SMALL]:
        yield "menus", size, menus.menus
        yield "usage", size, menus.usage
        yield "additions", size, menus.additions
        yield "columns", size, keys.columns
    for size in sizes:
        for check in [menus.settings, menus.questions, menus.setup, menus.project,
                      work.questions, work.permissions, work.plans, work.commands, work.sessions, work.agents, work.failures]:
            yield f"{check.__module__.split('.')[-1]}-{check.__name__}", size, check
    for each in range(seed, seed + (10 if extended else 2)):
        yield f"keys-{each}", (80, 24), lambda ally, seed=each: keys.random_keys(ally, seed)


def main():
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("only", nargs="*", help="run only the checks whose name contains one of these")
    parser.add_argument("--output", type=Path, help="keep every screen that was checked in this folder")
    parser.add_argument("--seed", type=int, default=1, help="for the random keys (default: %(default)s)")
    parser.add_argument("--extended", action="store_true", help="also check 80x24 and 132x42 and run ten key seeds")
    parser.add_argument("--jobs", type=int, default=4, help="checks at the same time (default: %(default)s)")
    args = parser.parse_args()
    if not CLI.is_file():
        parser.error("build Ally first: npm run build")
    if not shutil.which("tmux"):
        parser.error("tmux is not installed")

    def run(check):
        name, (columns, rows), act = check
        output = args.output and args.output / f"{name}-{columns}x{rows}"
        if output:
            output.mkdir(parents=True, exist_ok=True)
        start = time.monotonic()
        problem = None
        try:
            with Ally(columns, rows, output=output) as ally:
                act(ally)
                ally.leave()
        except Failure as failure:
            problem = str(failure)
        except Exception as error:
            problem = f"{type(error).__name__}: {error}"
        print(f"{'ok    ' if problem is None else 'FAILED'} {name} {columns}x{rows} ({time.monotonic() - start:.0f} s)", flush=True)
        if problem:
            print(problem, flush=True)
        return problem is None

    chosen = [check for check in checks(args.seed, args.extended) if not args.only or any(part in check[0] for part in args.only)]
    if not chosen:
        parser.error("no check has such a name")
    with ThreadPoolExecutor(args.jobs) as pool:
        passed = sum(pool.map(run, chosen))
    print(f"{passed} of {len(chosen)} checks passed")
    return passed != len(chosen)


if __name__ == "__main__":
    sys.exit(main())
