---
description: Write release notes for a range of commits
allowed-tools: Bash(git log:*), Bash(git diff:*), Read
---

Write release notes for these commits: $ARGUMENTS

Use the range since the last tag if none is given. Load the release-style skill
first and follow it. Read the diff of a commit whose message does not say what
changed for the user.
