---
name: semantic-model-bpa
description: Run an evidence-backed, read-only semantic model best-practice review using Power BI and Fabric metadata, with explicit rule coverage and limitations.
---

# Semantic model best-practice analysis

Use the attached `semantic-model-authoring` and `powerbi-modeling` Skills as the rule references. Use the `semantic-model-review` Skill for checklist reporting.

1. Establish the exact model and workspace supplied by the app. Never discover or switch to another model.
2. Read the model snapshot and query live metadata with the app's authenticated `run_dax` tool. Aggregate metadata rather than sampling a truncated rowset.
3. Assess relationships, key types, date-table configuration, non-additive summarization, hidden technical fields, naming, descriptions, formatting, helper/duplicate objects and partition/storage design.
4. Report each evaluated rule with its name, severity, affected object count, exact object examples and evidence. Separate findings based on metadata from inferences requiring a person.
5. Keep DAX expression anti-patterns in the separate DAX checklist section; do not inflate the model-rule violation count with duplicate findings.
6. Record the requested checklist result only after obtaining evidence.

## Coverage is part of the result

This Skill defines an agent-driven rule assessment. Do not describe it as a canonical Microsoft BPA notebook or Tabular Editor rule-engine execution unless a tool actually ran that engine and returned its version, rule catalog and results. Name the rules checked and any missing coverage.

Never refresh, deploy, edit, clear caches, grant access or apply suggested fixes to the source. Advice in a general authoring Skill does not authorize those operations.
