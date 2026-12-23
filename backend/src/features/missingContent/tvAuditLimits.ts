// One shared deadline and episode allowance across all tracked series in a scope.
export const TV_AUDIT_LIMITS = {
  seconds: 90,
  series: 12,
  episodes: 20_000,
  releasesPerSeries: 500,
  historyPerSeries: 50_000,
  comparisonRequests: 202,
} as const;
