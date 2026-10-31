---
name: semantic-model-memory-analysis
description: Measure semantic model storage using live INFO metadata, explain table and column memory costs, and distinguish measured evidence from unavailable analyzer capabilities.
---

# Semantic model storage and memory analysis

1. Use the exact source model selected by the app.
2. Inspect storage metadata schemas with small bounded queries before choosing column names.
3. Through `run_dax`, query and aggregate supported `INFO.STORAGETABLES`, `INFO.STORAGETABLECOLUMNS` and `INFO.STORAGETABLECOLUMNSEGMENTS` rowsets.
4. Report the measured size basis and units, top tables, top columns, cardinality and encoding where available. Do not mix dictionary, segment and hierarchy sizes or double-count overlapping rowsets.
5. Ground estimated savings in measured sizes and actual model dependencies. Hiding a column does not remove its storage.
6. If storage metadata is refused, say what is unavailable. Do not manufacture sizes or savings from TMDL or row counts.

This is a live storage-metadata analysis, not a claim that a packaged VertiPaq/Semantic Link analyzer was executed. Only claim such an execution when a tool returns the actual analyzer's output and version.

Use the attached Power BI modeling and Fabric metadata Skills for interpretation. The app supplies authenticated read-only queries; never attempt developer login, source modification or cache clearing.
