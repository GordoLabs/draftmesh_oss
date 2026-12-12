# Sync Latency by Region

The table below summarizes p50/p95 capture-to-merge latency observed in the
last staging soak test. Numbers are in milliseconds.

| Region      | Workspaces | p50 (ms) | p95 (ms) |
| :---------- | ---------: | -------: | -------: |
| us-east     |         42 |       88 |      210 |
| eu-west     |         17 |       95 |      240 |
| ap-southeast|          6 |      140 |      410 |

None of these numbers include the initial clone of a workspace, which is
tracked separately since it only happens once per daemon install.
