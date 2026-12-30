# Open-ended coding exercises

Run from a checkout with dependencies installed. Pick a new directory for each run.

```sh
node scripts/workbench/prepare.mjs rail /tmp/rail-run
node scripts/workbench/prepare.mjs studio /tmp/studio-run
```

Give Ally the contents of the generated `task` file, with only the corresponding `work` directory mounted in a disposable environment. Keep the evaluator and other runs outside it. The tasks use offline browser modules and Node 22+. Record the model, settings, tool permissions, harness revision and termination reason. Compare fresh runs under the same conditions.

After the model stops, copy `oracle.mjs` into that run's work directory. Inside the same isolation, with network access disabled and an outer timeout, run `node oracle.mjs rail` or `node oracle.mjs studio` from that directory. This executes generated code, including the CLI. The independent checks use fixed seeds, graph relaxation for routes and minute-level occupancy for scheduling. Report failing groups separately from the model's own tests and completion claim.

Review the browser yourself. Change a closure or a set of rooms, compare the displayed result with the CLI and check narrow layouts. Inspect the tests and usage notes. No score for these manual criteria is inferred from the automated checks.
