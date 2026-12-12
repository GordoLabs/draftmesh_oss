// Issue #596: the words a history list ends with when the host withheld
// versions older than the account's history READ window
// (`VersionHistoryPage.historyWindowStart`, the hosted Free tier's 90 days).
// One sentence for every surface that prints a list — the web History panel
// and `draftmesh doc history` — so the two cannot drift. Plain on purpose: no
// price, and nothing that says the versions are gone (nothing is purged).

export const HISTORY_WINDOW_END_LINE = "Older versions are outside the Free plan's 90-day history.";
