export function checkTypecheckTestCoverage(
  root: string,
  exceptions?: string[],
): { code: 0 | 1 | 2; lines: string[] };
