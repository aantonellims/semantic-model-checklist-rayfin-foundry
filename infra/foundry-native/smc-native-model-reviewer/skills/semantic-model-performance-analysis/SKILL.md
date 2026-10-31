---
name: semantic-model-performance-analysis
description: Benchmark real DAX queries with measured server and request timings, validate representative filters and totals, and report precisely which performance dimensions were tested.
---

# Read-only DAX performance analysis

1. Use the attached `semantic-model-authoring` Skill's DAX performance decision guide and pattern references.
2. Select representative existing measures and real dimensions from the supplied model. For question-to-DAX checks, reuse the exact saved question IDs and queries.
3. Execute totals and dimension-filtered/grouped queries through `run_dax`. Correct an invalid generated query once and identify that correction separately.
4. Report `executionTimeMs` as server execution time. Report `requestTimeMs` separately as end-to-end request time. Never use network latency as pure engine time.
5. Test correctness, totals and filter behavior before claiming a fast query is suitable.
6. Recommend concrete rewrites only when supported by the model expressions and query evidence.

The app does not expose cache clearing, traces or Power BI Desktop visual capture. Do not claim cold-cache, CPU/server-trace timings, visual rendering performance or a Power BI Performance Analyzer recording. A model URL alone does not provide report visual performance.

Keep all source operations read-only and use recorded evidence rather than remembered measurements.
