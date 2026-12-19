/**
 * The newest tools whose estimated rows fit a budget, in their original order.
 * Older tools are dropped first, since the newest is what the user is watching.
 */
export function fitToolsToBudget<T>(tools: readonly T[], budgetRows: number, estimateRows: (tool: T) => number): T[] {
  const kept: T[] = [];
  let used = 0;
  for (let index = tools.length - 1; index >= 0; index--) {
    const tool = tools[index]!;
    const rows = estimateRows(tool);
    if (kept.length > 0 && used + rows > budgetRows) {
      break;
    }
    kept.unshift(tool);
    used += rows;
  }
  return kept;
}
