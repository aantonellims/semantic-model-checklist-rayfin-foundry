# Demo models: Aurora Retail

Two semantic models of the same fictional retailer, built from the same synthetic data, for demonstrating and testing the checklist app. `Aurora Retail - Generic` is a model as an analyst's work grows it: it refreshes and answers queries, but nothing in it is prepared for AI. `Aurora Retail - AI Ready` is the same business built with Microsoft's modelling guidance and prepared for AI with Prep data for AI. A review of the first should show a mix of passes, warnings and failures; a review of the second should show mostly passes.

`scripts/demo-models.mjs` creates both in a Fabric workspace of its own, refreshes them and checks them. Their data is embedded in the partitions of the models, so they need no data source, no credentials and no connection. Everything is deterministic: the same seed gives the same data and the same definitions, byte for byte.

## Contents

- [The business and the data](#the-business-and-the-data)
- [Model 1: Aurora Retail - Generic](#model-1-aurora-retail---generic)
- [Model 2: Aurora Retail - AI Ready](#model-2-aurora-retail---ai-ready)
- [What the app says about them](#what-the-app-says-about-them)
- [Build and rebuild](#build-and-rebuild)
- [What the script checks](#what-the-script-checks)
- [Decisions and limits](#decisions-and-limits)

## The business and the data

Aurora Retail is a made-up omnichannel retailer that sells home, electronics, apparel, sports and beauty products through physical stores and online stores, in USD. The history runs from 2023-01-01 to 2025-09-30 (the latest data date); the calendar runs to 2025-12-31. No real person or company is used: names come from lists.

| Entity | Rows | Notes |
|---|---:|---|
| Customer | 1,200 | Synthetic full name, segment (Consumer, Small Business, Corporate), country (United States, Canada, United Kingdom, Germany, France, Australia), region, city, loyalty tier, first purchase date. About 40 percent first buy inside the history, on the day of their first order. |
| Product | 120 | 5 categories, 15 subcategories, 8 brands, standard cost, list price, launch date, active or discontinued, preferred supplier. 12 products launch inside the history, 12 are discontinued, 8 have high return rates. |
| Store | 20 | Flagship, Mall and Outlet stores in six countries, plus three online stores. Two stores open inside the history. |
| Supplier | 12 | Country, standard lead time, reliability tier (High, Medium, Low) that drives how often they deliver on time. |
| Warehouse | 4 | Two in the United States, one in Germany, one in Australia. |
| Date | 1,096 | One row per day, 2023-01-01 to 2025-12-31. |
| Sales order lines (fact) | 9,011 | 4,575 orders. Order and ship dates, customer, product, store, fulfilling warehouse, quantity, unit price, discount, gross, discount, net and cost amounts, returned quantity. The channel follows from the store type. |
| Inventory snapshots (fact) | 7,632 | Month-end per product and warehouse (each product is stocked in two warehouses): units on hand, units on order, reorder point, unit cost. |
| Purchase order lines (fact) | 962 | 633 purchase orders. Dates (placed, expected, received), supplier, product, warehouse, quantities, unit cost, status, delivery status. |

The structure that was asked for is in the data and is tested (`test/demo-models.test.js`): yearly growth of about 12 percent (the default seed was chosen for it), a strong peak in November and December, more sales on weekends, promotions with deeper discounts in January, July, November and December, a few products with high returns, suppliers that differ in reliability, stock-outs and overstock, and purchase orders that are late (218 lines), open (390 units) or cancelled. Every key exists in its dimension, so there are no orphan rows. Prices rise over the years: a sales line is charged the list price of its product times a yearly factor (0.96 in 2023, 0.98 in 2024, 1.00 in 2025), so the price charged equals the current list price only for the sales of 2025. Inventory is a stylised month-by-month simulation (demand, reorder point, purchase orders, late deliveries), not a ledger: stock never goes below zero although sales continue.

### Totals that are identical in both models

The script calculates these from the generated rows (in whole cents), independently of any DAX, and checks both models against them after the refresh.

| Question | Value (seed 20250937) |
|---|---:|
| Net sales (after discounts, before returns) | 1,571,623.38 |
| Gross sales / discounts / cost of goods sold | 1,739,072.75 / 167,449.37 / 984,981.35 |
| Units sold / returned units | 18,933 / 1,031 |
| Orders / customers with at least one order | 4,575 / 1,123 |
| Net sales in 2024 | 603,927.85 |
| Units on hand, on order and stock value at 2025-09-30 | 2,580 / 390 / 123,495.06 |
| Purchase lines / purchase orders | 962 / 633 |
| Purchase spend (cancelled lines excluded) | 898,344.72 |
| Units ordered / received / open | 17,412 / 16,569 / 390 |
| Late / on-time purchase order lines | 218 / 702 |

The generic model also contains measures that are wrong on purpose and so do not return these numbers; they are listed below.

## Model 1: Aurora Retail - Generic

Eleven tables, fifteen measures, fifteen relationships. It is meant to look like a model that grew, not like a caricature: it works, most facts are joined correctly and the calendar is complete.

Tables: `Sales` (a wide, denormalised order-line table that repeats the customer name, product name, category, store type, region and channel next to the keys), `Cust`, `Prod`, `Subcategory`, `Category` (a snowflaked product dimension), `dim_store`, `Calendar`, `PO`, `Inv`, `Supplier` and `Warehouse`.

Relationships: `Sales` to `Cust` filters in both directions; `Sales[Region]` to `Warehouse[Region]` is many-to-many; `Sales[ShpDt]` to `Calendar` is inactive and no measure uses it; the other relationships are ordinary many-to-one.

Measures (no descriptions, no display folders, spread over the fact tables): `Total Sales`, `Revenue`, `Profit`, `Margin %`, `Avg Order Value`, `Orders`, `Customers`, `Sales LY`, `Growth %`, `Sales 2024`, `Big Orders`, `YTD Sales` in `Sales`; `Stock` in `Inv`; `Measure 1` and `On Time %` in `PO`. Ten of the fifteen have no format string.

Measures that do not answer the question they are named for (also written to the manifest):

| Measure | Returns | Why it is wrong |
|---|---:|---|
| `Avg Order Value` | 174.41 | Averages the order lines. The average per order is 343.52. |
| `Margin %` | 37.9 % | Averages the margin of each line instead of dividing the totals (37.3 %). |
| `Stock` | 80,981 | Adds month-end snapshots over time. The stock at 2025-09-30 is 2,580. |
| `Growth %` | 37.5 % | `IFERROR` turns a missing prior year into 0, and with no date filter it compares 33 months with 21. |

`Revenue` and `Total Sales` are the same number under two names, and `Revenue` and `Profit` use `SUMX` over the fact for no reason.

### What is deliberately generic and which checklist items it should trip

Item ids are the positions in the checklist as the app numbers them (`checklist.md`, then `checklist-extra.md`): i01 to i15 model optimization, i16 to i22 AI data schema, i23 to i29 verified answers, i30 to i38 AI instructions, i39 to i44 Data Agent configuration, i45 to i56 testing and validation, i57 to i69 DAX best practices, i70 to i77 question-to-DAX validation, i78 and i79 AI readiness.

| Deliberate weakness | Where | Items it should trip |
|---|---|---|
| Cryptic and mixed names: `cust_id`, `prod_nm`, `OrdDt`, `Amt`, `Qty`, `Disc`, `dim_store`, `Cust`, `Prod`, `PO`, `Inv`, `Measure 1`; a few friendly names (`Loyalty Tier`, `Category`) | All tables | i08 (about 44 percent of the names look technical to the app), i77 (terms do not resolve) |
| No description on any table, column or measure, no model description | All | i09, i15, i16 |
| No synonyms, no AI data schema, no AI instructions, no example prompts, no row labels; Q&A on, no Copilot tooling | Prep data for AI | i10, i11, i16, i17, i23, i30 to i35, i21, i24 (verified answers cannot be read or are absent); i78 passes |
| Wide denormalised `Sales` and a snowflaked product dimension | `Sales`, `Prod`, `Subcategory`, `Category` | i01 (warn: it works but is not a star), i06 |
| One bidirectional and one many-to-many relationship, one inactive and unused relationship | `Sales`, `Cust`, `Warehouse` | i01, i02, i69 |
| `Calendar` is not marked as a date table, its month name is not sorted by month number | `Calendar` | i65, i02 |
| Numbers and dates stored as text: `Prod[ListPrice]`, `PO[ExpDt]` (dd/MM/yyyy) | `Prod`, `PO` | i05, i02 |
| Status and flags as codes without labels: `PO[Sts]` (1, 2, 3), `PO[OT]`, `Prod[Active]` (Y, N), `Supplier[Tier]` | `PO`, `Prod`, `Supplier` | i05, i08, i30, i77 |
| Implicit measures allowed, and keys, years, months, unit prices and the discount summed by default | All numeric columns | i12, i13 |
| Several measures without a format string; no display folders | Measures | i12, i02 |
| Two names for one meaning (`Total Sales`, `Revenue`) | `Sales` | i15, i20, i32, i76 |
| Hard-coded year and literal (`Sales 2024`, `Big Orders` over 500), `/` instead of `DIVIDE`, `IFERROR`, `FILTER` over the whole table inside `CALCULATE`, `SUMX` over the fact for no reason | Measures | i58, i60, i61, i62, i65, i67 |
| Ratio of averages instead of a ratio of totals, `Avg Order Value` as the average line, `Stock` summed over time, `Growth %` over an incomplete year | Measures | i57 (fail), i69, i72, i73, i75 |
| Two calculated columns: `Sales[Margin]` and `Cust[FullLabel]` | `Sales`, `Cust` | i66 |
| A GUID and a free-text comment left visible; technical keys visible | `Sales[RowGuid]`, `Sales[Cmt]`, all keys | i06, i03, i13, i17 |
| Several date columns with no stated default: `OrdDt` and `ShpDt`; `PODt`, `ExpDt` and `RcvDt` | `Sales`, `PO` | i33, i72 |

What it should pass or not be asked about: the relationships between the facts and `Prod` and `Calendar` are correct (part of i01), column references in measures are qualified and no measure is built from `IF(HASONEVALUE(...))` (i63, i64), the model is small and uses Import mode (i03, i04), there are no reports (i14, i79), and there is no Data Agent (i22 and i39 to i44 are not applicable).

## Model 2: Aurora Retail - AI Ready

Nine tables, 38 measures, 14 relationships.

Tables: dimensions `Date`, `Customer`, `Product` (category, subcategory and brand are columns of it), `Store`, `Supplier`, `Warehouse`; facts `Sales`, `Inventory Snapshot`, `Purchase Orders`. Every relationship is single direction and many-to-one and active, except `Sales[Ship Date]` and `Purchase Orders[Received Date]` to `Date`, which are inactive and used by one measure each with `USERELATIONSHIP`. `Sales` also carries the warehouse that fulfilled the line, so sales, stock and purchases can all be cut by warehouse. The date columns of the three fact tables (`Sales[Order Date]`, `Sales[Ship Date]`, `Inventory Snapshot[Snapshot Date]`, `Purchase Orders[PO Date]`, `Expected Date` and `Received Date`) are hidden in the model and `Hidden` in the AI data schema: dates are filtered through the `Date` table only (see [Decisions and limits](#decisions-and-limits)). `Purchase Orders[PO Date]` is read by no measure: it is kept only for the active relationship that lets the `Date` table filter the purchase orders.

Measures, with display folders and format strings, placed in the fact table they belong to (so that no table is left without relationships):

- Sales: `Gross Sales`, `Discounts`, `Net Sales`, `Cost of Goods Sold`, `Gross Margin`, `Gross Margin %`, `Units Sold`, `Orders`, `Average Order Value`, `Active Customers`, `Discount %`, `Returned Units`, `Return Rate`.
- Sales \ Time Intelligence: `Latest Sales Date`, `Net Sales YTD`, `Net Sales QTD`, `Net Sales MTD`, `Net Sales PY`, `Net Sales YoY %`, `Net Sales Last 30 Days`, `Net Sales by Ship Date`.
- Inventory: `Units on Hand`, `Units on Order`, `Inventory Value`, `Days of Supply`, `Products Below Reorder Point`.
- Purchasing: `Purchase Spend`, `Units Ordered`, `Units Received`, `Units Received by Receipt Date`, `Open Units` (units), `Open Purchase Orders` (orders), `Next Expected Delivery Date`, `Purchase Order Count` (orders), `On-Time PO Lines` and `Late PO Lines` (lines), `On-Time Delivery %` (a rate of lines), `Average Lead Time Days`.

### What it does for each section of the checklist

**Semantic model optimization (i01 to i15).** A star schema (i01). Only the columns that are needed, correct data types (dates as dates, money as fixed decimal, flags as booleans, identifiers as text) and no auto date/time tables (i05, i06). Business names for every table, column and measure, with no underscores, prefixes or codes (i08). A description on every table, column and measure, at most about 200 characters for the key information, that says what the object is and how to use it, differentiates related fields (`Net Sales`, `Gross Sales`, `Units on Order`, `Open Units`, `Units Received` and `Units Received by Receipt Date`) and is honest about what the model does and does not hold: `Return Rate` is the share of units returned and refund amounts are not in the model; `Gross Sales` is units times the unit price actually charged on each line, not sales at list price (the current list price is a `Product` attribute and differs from what was charged); the purchasing measures say whether they count orders (`Purchase Order Count`, `Open Purchase Orders`), lines (`On-Time PO Lines`, `Late PO Lines`, and `On-Time Delivery %` as a rate of lines) or units (`Open Units`, `Units Ordered`) (i09, i15). Synonyms for the key tables, columns and measures, none shared by two objects (i10). A row label (`isDefaultLabel`) on the name column of every dimension except `Date` (i11). `discourageImplicitMeasures`, explicit measures with format strings, and a summarization that matches the meaning: none for keys, years, prices, rates and snapshot quantities, sum only where the column is additive (i12, i13). No report-scoped measures exist (i14). A marked date table (`dataCategory: Time`, a key date column, continuous), sort columns for month, weekday, loyalty tier and reliability tier, technical keys, sort helpers and the date columns of the facts hidden.

**AI data schema (i16 to i22).** `Copilot/schema.json` lists every table, column and measure; keys, sort helpers and the date columns of the facts are `Hidden` (24 columns, which are hidden in the model too), everything else is `Visible`. The `id` of every entry is the lineage tag of the object, and every table, column and measure has an explicit lineage tag. A measure that needs customers uses `COUNTROWS(SUMMARIZE(Sales, Customer[Customer ID]))`, not the hidden key, so no visible measure depends on a hidden key, sort helper or measure (i17 to i20). The one exception is deliberate: 13 visible measures read 5 hidden date columns (`Sales[Order Date]`, `Sales[Ship Date]`, `Inventory Snapshot[Snapshot Date]`, `Purchase Orders[Received Date]` and `Purchase Orders[Expected Date]`), which the model lists in `prep.hiddenDependencies`; see [Decisions and limits](#decisions-and-limits). The expected delivery dates of the open purchase orders stay available to the AI through the measure `Next Expected Delivery Date` (i21). The model description and the instructions state the scope, the users, what is out of scope (refund amounts included) and that there is no row-level security (i16). There is no Data Agent in this setup, so i22 and i39 to i44 do not apply.

**Verified answers (i23 to i29).** They cannot be authored through the definition API (Fabric drops them), so none exist. The eight example prompts cover sales, inventory and purchasing and use only fields that are visible to the AI (i21, i23). i24 to i29 remain open or not applicable.

**AI instructions (i30 to i38).** `Copilot/Instructions/instructions.md`, about 2,400 characters (the limit of this model is 2,500): scope (refund amounts are out of scope), terms (AOV, OTD, DOH, SKU) mapped to exact measures, a short paragraph on dates (filter and group through the Date table, never through the date columns of the fact tables; for sales and purchasing "order date" means `Date[Date]`, the day the order was placed; stock has no order date, it is "as of" a month-end snapshot picked with `Date[Date]` or `Year Month`, and the latest snapshot is the default, so an inventory snapshot date is never called an order date; `[Net Sales by Ship Date]` only for shipments, `[Units Received by Receipt Date]` only for receipts by day, `[Next Expected Delivery Date]` for when open purchase orders are due), time periods (fiscal year equals calendar year, peak season is November and December, the data ends 2025-09-30, relative periods anchor on `[Latest Sales Date]` and never on today; the period measures exist for net sales only, so any other measure is filtered by `Year`, `Quarter`, `Month Name`, `Year Month` or `Date`; with no period sales use the last 30 days and purchasing uses all dates), one routing line per question that used to be mixed up (on-time delivery rate in lines is `[On-Time Delivery %]`, late deliveries in lines are `[Late PO Lines]`, purchase or supplier spend is `[Purchase Spend]`, open purchase orders as orders are `[Open Purchase Orders]` and as units `[Open Units]`, the return rate is `[Return Rate]`, sales before discounts are `[Gross Sales]`), default groupings, and one example DAX pattern for the last N days. There are no calculation groups, field parameters or DAX user-defined functions to explain (i36), the instructions name no hidden field, and nothing contradicts the descriptions (i37).

**Data Agent configuration and testing (i39 to i56).** Not applicable to a model on its own. The script runs its own tests instead (see below).

**DAX best practices (i57 to i69).** Measures use `VAR` and `RETURN` where they are not trivial, `DIVIDE` for every ratio, no `IFERROR`, no `FILTER` over a whole table (column predicates, `KEEPFILTERS` and `REMOVEFILTERS` instead), table-qualified columns and unqualified measures, built-in time-intelligence functions on the marked date table, no hard-coded dates (the window of a rolling measure is a named variable), no calculated columns, `BLANK` for no data, and ratios built from totals so that subtotals are right. A filter of a measure on a column keeps the slicer of the user: `Purchase Spend`, `Units Ordered`, `Open Units`, `Open Purchase Orders`, `Next Expected Delivery Date`, `On-Time PO Lines`, `Late PO Lines` and `Products Below Reorder Point` write their condition in `KEEPFILTERS`, so a status that the user chose is respected and an excluded status gives blank. The measures that define a period (`Net Sales YTD`, `QTD`, `MTD`, `Last 30 Days` and `Days of Supply`) clear a direct filter on `Sales[Order Date]` with `REMOVEFILTERS`, so they return the same figure whatever stray filter a query puts on the fact table. A time-intelligence function on a marked date table clears every other filter of the `Date` table, weekdays included, so the period measures capture the selected `Day of Week` and `Is Weekend` values with `FILTERS` and apply them in the same `CALCULATE` as the date range (`Net Sales YTD`, `QTD`, `MTD` and `Last 30 Days`): a weekend or Monday selection counts only those days, and the range ends on the last selected day. `FILTERS` returns what was selected and every value when nothing was, where `VALUES` would return the weekday that a single day implies and a daily trend would count one weekday of the range only. `Net Sales PY` works out the same period of the year before without the weekday selection, then applies the selection to it, so weekends are compared with weekends. Time-to-date measures and the prior year are cut at the latest data date, so an incomplete year or month is compared like for like. Stock is semi-additive: the value at the last snapshot of the selected dates, never a sum over months. Measures that cannot be compared (the prior year of 2023, or of all years together, or when no period of the Date table is selected) are blank rather than wrong.

**Question-to-DAX validation and AI readiness (i70 to i79).** The model answers the questions of the example prompts with existing measures only. Q&A is off in `definition.pbism` and the model carries the `CopilotTooling_PrepDataForAI` annotation, so i78 does not apply. There are no reports (i79).

## What the app says about them

Measured on the deployed app on 2026-11-20, with the models as they are in this repository (the numbers move a little between two reviews of the same model: [How steady the score is](readiness.md#how-steady-the-score-is-between-two-runs)). The steps, the screenshots and what the journeys found in the app are in [the validation notes](validation.md#the-two-demo-models-step-by-step-on-the-deployed-app-2026-11-20-night-branch-featreview-stability).

| | Aurora Retail - Generic | Aurora Retail - AI Ready |
|---|---|---|
| **Review** (61 checks, about 22 to 24 minutes) | 16 pass, 26 warn, 14 fail, 5 not applicable: **Not ready yet, 30 of 50** from the checks alone; the showstoppers that fail are the descriptions (`i09`), the AI data schema (`i17`) and the key measures (`i57`) | 42 pass, 8 warn, 0 fail, 11 not applicable: **Can be enabled, with caveats, 47 of 50** from the checks alone; no showstopper fails, and the one that warns (`i71`) counted four queries that the agent itself had written with an invalid year filter (the guidance now has it correct them before it judges) |
| **Improve**, one round | 38 proposals from "Propose all quick wins" (20 change the model); 6 applied, 3 left for the next round because they change the same lines; Fabric read back exactly those 11 files; 4 checks better, none worse; **34 of 50** | (nothing to apply that the demo needs) |
| **Evaluate** (25 questions) | After the change: **98 %** (24 of 25); the card reads **Almost ready, 79 %**: the score is held at 79 while `i57` and `i17` fail, and the card says that putting them right would lift it to about 87 % | Second version of the model: **96 %** (23 of 25), **94 %** with the checks. The run on the third version was stopped by Power BI after 6 of 25 questions (it blocks a caller that asks too often); the app gave no confidence and said why |
| **Final approval** | Not run | Nothing locks it; the checks are advice. *Apply automatically* is refused by Power BI for the app's sign-in (HTTP 401) and the card says so; the manual steps work; both Copilot settings were put back |

What each model is for in a demo:

- **The generic model** shows what a review of a model that grew on its own looks like, what to do about it (Improve proposes, backs up, applies what fits together and reads the model back), and that a score is a guide: after one round the model is *Almost ready*, answers its questions 98 % of the time, and the card still names the four measures that give wrong figures (`i57`) as the first thing to fix, because an evaluation written from the model cannot see a measure that is wrong the same way in the question and in its reference query.
- **The AI ready model** shows what is left to do on a model that was built well and prepared for AI: a handful of small items (no verified answers, which cannot be authored outside Power BI; instructions that do not define YTD, QTD and MTD or route an unqualified "margin"; an example in the instructions that uses a variable it does not define; a "late POs" synonym that points to a line count; five hidden date columns that measures read, which is documented above). The app found real defects in the first versions of this model (status predicates that replaced the slicer's filter, fact-date filters that broke time intelligence, year-to-date measures that ignored a weekday slicer), and they are fixed above.

## Build and rebuild

Requirements: Node.js 20 or newer, the Azure CLI signed in to an account that can create workspaces and semantic models, and a capacity that is Active. The script never resumes, pauses, scales or assigns a capacity, and it refuses any write that is not listed in its header.

**The capacity.** A workspace that already exists is used as it is, so it needs no capacity. For a new workspace name the capacity with `--capacity-id <guid>` or `--capacity "<display name>"`; it must be Active. With neither option the script reads the capacities that the account can see: when exactly one is Active it uses that one, otherwise it stops and lists every capacity (name, id, state, SKU) and asks for `--capacity-id` or `--capacity`. A capacity that is not Active is refused.

**The administrators.** The account that runs the script creates the workspace and is its Admin. Nobody else is added unless you ask: `--admin-id <guid>` (an Entra user, by object id) and `--admin-group-id <guid>` (an Entra group), each of which can be repeated, add those principals to the demo workspace as Admin, unless they are members already. Only principals named this way can be added, only as Admin and only to the demo workspace.

```powershell
node scripts/demo-models.mjs --dry-run                              # generate and validate locally, write .demo, and say what a real run would do with the workspace, the capacity and the admins
node scripts/demo-models.mjs --capacity "<capacity display name>"  # create or update both models in "SMC Demo - Aurora Retail", refresh, verify
node scripts/demo-models.mjs --capacity-id <capacity guid> --admin-id <entra user object id> --admin-group-id <entra group object id>
node scripts/demo-models.mjs --models ai-ready                      # update the definition of the existing AI ready model in place (same item id), refresh, verify
node scripts/demo-models.mjs --models ai-ready --recreate           # delete the AI ready model in the demo workspace and create it again
node scripts/demo-models.mjs --workspace-name "My Aurora demo" --capacity-id <capacity guid>
node --test test/demo-models.test.js                                # the tests of the generator and of the definitions
```

An existing model is updated in place unless `--recreate` is given: `updateDefinition` keeps the item id, so whatever points at the model (a review, a Data Agent, a report) keeps working. After a change of the generator, apply it to the live model with `node scripts/demo-models.mjs --models ai-ready`: it updates the definition, refreshes the model and runs every check below against it.

The Improve page of the app changes the model it is applied to. To repeat a demo from the start, recreate the generic model with `node scripts/demo-models.mjs --models generic --recreate`: it deletes the generic model in the demo workspace and creates it again from the same definition, with a new item id.

| Option | Meaning |
|---|---|
| `--workspace-name "<name>"` | The workspace to use, created when it does not exist (default `SMC Demo - Aurora Retail`). It is the only workspace that is written to, and one that exists is used as it is. |
| `--capacity-id <guid>` | The capacity of a new workspace, by id. It must be Active. |
| `--capacity "<display name>"` | The same, by display name. With neither option the only Active capacity that the account can see is used; with none or several the script stops and lists them. Not used when the workspace exists. |
| `--admin-id <guid>` | Add this Entra user (its object id) to the demo workspace as Admin, unless it is a member already. Can be repeated. Default: nobody is added. |
| `--admin-group-id <guid>` | The same for an Entra group (its object id). Can be repeated. |
| `--models generic,ai-ready` | Which models to build (default both). |
| `--recreate` | Delete the model of that name in the demo workspace and create it again. Without it an existing model gets `updateDefinition` and keeps its id. |
| `--out-dir <folder>` | Where the generated definitions are also written, one folder per model (default `.demo`, ignored by git). |
| `--manifest <file>` | The JSON record of the run: workspace, models, row counts, every measure value, every reconciled total, the round trip (default `<out-dir>/manifest.json`). Runs for one model keep the entry of the other. |
| `--seed <n>` | The seed of the data (default 20250937). |
| `--app-dist <folder>` | The compiled functions of the checklist app (`rayfin-app/packages/functions/dist`), read only. When it exists its own parsers validate the models before they are uploaded; otherwise only the local checks run. The default is `SMC_APP_DIST`, else that folder of this repository. |
| `--dry-run` | Generate, validate and write `--out-dir`, and say what a real run would do with the workspace, the capacity and the admins. Nothing is written to Fabric: it only reads the workspaces and capacities that the account can see, and without a sign-in it says so and still succeeds. |

## What the script checks

Before anything is sent:

- Names are unique, every relationship column and sort column exists, the files that were generated hold the tables, columns, measures and relationships that were described, and every embedded partition decodes to the CSV that was built.
- For the AI ready model: every `id` of `Copilot/schema.json` is a lineage tag of the object it names, nothing is listed twice, no visible measure depends on a table, column or measure that the AI cannot use (except the hidden date columns that the model lists in `prep.hiddenDependencies`, which must each be read by at least one measure), no synonym belongs to two objects, the instructions are under 2,500 characters, and the model description and the tooling annotation exist.
- With the app's compiled parsers (`descriptionCounts`, `readPrepForAi`, `buildAiContext`, `scanModelObjects`, `describePrepForAi`): the description coverage of the objects in the AI scope is 100 percent for tables, columns and measures, the AI data schema parses, every schema entry matches an object by its id, and the Prep for AI digest is produced without a problem. For the generic model the same parsers show 0 described objects, no AI data schema and no Copilot parts.

After the refresh, with `executeQueries`:

- Every table has the expected number of rows.
- Every measure returns a value without an error (the prior-year measures are evaluated for 2024, where a complete earlier year exists; `Latest Sales Date` returns a date), and ratios and growth fall inside plausible ranges.
- Totals match the data: 19 reconciliations for the generic model, 35 for the AI ready model, including independent paths (month-to-date against the month, `Net Sales Last 30 Days` against September 2025, days of supply against stock divided by the units sold in the 90 days, year-over-year growth against the yearly sums, open purchase orders against the distinct purchase order numbers of the open lines, the next expected delivery date against the earliest expected date of the open lines).
- Filters are respected (the AI ready model only, 91 checks, listed as `filters` in the manifest). Each is a DAX expression evaluated under a slicer or a direct filter and compared with a figure worked out from the generated rows, where blank is an expected result:
  - The eight purchasing measures (`Purchase Spend`, `Units Ordered`, `Open Units`, `Open Purchase Orders`, `Next Expected Delivery Date`, `On-Time PO Lines`, `Late PO Lines`, `On-Time Delivery %`) with `Status` set to Open, Received and Cancelled and with `Delivery Status` set to On Time, Late and Not Yet Due. For example `Purchase Spend` is 17,527.50 for Open, 880,817.22 for Received and blank for Cancelled, `On-Time Delivery %` is 100 percent for On Time, and the next expected delivery date for Not Yet Due is after the latest data date.
  - The period measures under a direct filter on `Sales[Order Date]` (`Net Sales YTD`, `QTD`, `MTD`, `Last 30 Days` and `Days of Supply` keep their normal values; `Net Sales PY` and `Net Sales YoY %` are blank because no period of the Date table is selected), and for a single month and year of the Date table.
  - Weekday and weekend selections: `Net Sales YTD`, `QTD` and `MTD` for the weekends of 2024 (193,701.06, 72,945.07 and 29,818.28, ending on 29 December), for the weekends of 2025 (which ends on 28 September, so the quarter must be cut at the latest data date before it is worked out), for the weekends of June 2025 and for the Mondays of September 2025 in Electronics (18,184.59, 5,432.16 and 2,896.38, ending on 29 September); `Net Sales PY` and `Net Sales YoY %` for the weekends of 2024 and 2025 and for those Mondays, where the prior year is the weekends or Mondays of the year before; and `Net Sales Last 30 Days` for weekends and Mondays, with the year of the selection ignored and the weekday selection kept.
  - A single day, as in a row of a daily trend (a Tuesday, 17 June 2025): the day has one weekday, but that is not a selection, so `Net Sales YTD`, `QTD` and `MTD` must still count every day of their range, and `Net Sales PY` and `Net Sales Last 30 Days` must not change.
  - `Units on Hand` for a year and a month, `Products Below Reorder Point` with `Below Reorder Point` set to false (blank), and `Units Received by Receipt Date` against the rows grouped by receipt date, next to `Units Received` grouped by purchase order date.

The last live run of the AI ready model (an in-place update of the definition, which took about 4 seconds, and a refresh of about 7 seconds) returned a value for 38 of 38 measures and passed 35 of 35 totals and 91 of 91 filter checks, so the figures above are what the model returns, among them 193,701.06, 72,945.07 and 29,818.28 for the weekends of 2024, 18,184.59, 5,432.16 and 2,896.38 for the Mondays of September 2025 in Electronics, and 178,940.87 for the prior year of the weekends of 2024 (growth of 8.2 percent, against about 12 percent for all days). `Open Purchase Orders` is 16 (6 with a late line, 10 not yet due) and `Next Expected Delivery Date` is 2023-07-28 for the open lines and 2025-10-02 for the lines that are not yet due.

Finally the definition is read back with `getDefinition?format=TMDL` and compared with what was sent: dropped or added parts, the number of descriptions, lineage tags, and the Copilot parts. In the live runs nothing was lost: every part came back (22 for the AI ready model) with the descriptions of the model, tables, columns and measures, the same lineage tags, the same properties of every column, measure, table and relationship (hidden, key, row label, summarization, sort column, display folder, format string, date table category, activity and cardinality), and identical `Copilot/schema.json`, `examplePrompts.json`, `settings.json` and `instructions.md`. Fabric only normalises: the real logical id in `.platform`, whitespace at the end of files, calculated columns come back without their explicit data type (the two of the generic model), and `definition.pbism` of the generic model comes back as version 4.2 instead of 6.0 (the AI ready model keeps 6.0).

## Decisions and limits

- The script has no environment of its own built in: no default capacity and no default people. A new workspace goes on a capacity that is named or is the only Active one, and the only administrators are the ones given with `--admin-id` and `--admin-group-id`. A guard in the script refuses every write that is not one of those it makes: an administrator can be added only when it was named that way, only with the role Admin and only to the demo workspace, and a capacity is never paused, resumed, scaled or assigned.
- A workspace that already exists is used as it is: its capacity and its members do not change, apart from the administrators named on the command line, who are added when they are not members.
- Requests to Power BI are paced, so that a run does not get the caller blocked when the same account is busy with other work. Queries go one at a time, at least a second apart, and a request that the service refuses with HTTP 429 or 503 waits for the time that the service states (the `Retry-After` header, or the time in the message) before it is sent again, up to 30 minutes each time, and says so.
- Defects found by the app and fixed, first round. The app reviewed the first live AI ready model, tested its measures with its own DAX queries and failed it on a showstopper. Its findings were checked against the model and confirmed as real defects of the generator, which now fixes them:
  - A boolean filter in `CALCULATE` replaced the slicer on the same column. With `Purchase Orders[Status]` set to Open, Received or Cancelled, `Purchase Spend` returned 898,344.72 in every case (instead of 17,527.50, 880,817.22 and blank), and the same happened to `Units Ordered`, `Open Units`, `On-Time PO Lines` and `Late PO Lines`: with `Delivery Status` set to On Time, `On-Time Delivery %` was 76.3 percent instead of 100 percent. The conditions are now written with `KEEPFILTERS`, so a selected status is respected and an excluded one gives blank. `Products Below Reorder Point` had the same flaw on its flag and got the same fix.
  - The period measures were wrong when a query filtered the date column of the fact table instead of the `Date` table: `Net Sales YTD`, `QTD`, `MTD` and `Last 30 Days` returned the sales of the one day, and `Days of Supply` was about 78 times too high. The fact date columns are now hidden (below) and the period measures clear a direct filter on `Sales[Order Date]` with `REMOVEFILTERS`.
  - The description of `Return Rate` sent refund-rate questions to a measure of returned units. It now says that it is the share of units returned and that refund amounts are not in the model; the model description, `Returned Units` and the instructions say the same.
  - The instructions mapped time and delivery terms too broadly. They now name one measure for on-time delivery, late deliveries, purchase spend, open purchase orders and the return rate, say what "order date" means for sales, purchasing and inventory, and apply the default period of 30 days to sales questions only.
  - Receipt-date totals had no measure. `Units Received by Receipt Date` counts the units on the day the goods arrived, through a second inactive relationship (`Purchase Orders[Received Date]` to `Date`) and `USERELATIONSHIP`.
  - Left as they were: the fixed windows of 30 days (`Net Sales Last 30 Days`) and 90 days (`Days of Supply`) are named variables in the measure, which is as simple as it gets without a parameter table.
- Defects found by the app and fixed, second round. The fixed model then scored "can be enabled, with caveats" with no failing showstopper. What remained was checked the same way and fixed:
  - `Net Sales YTD`, `QTD` and `MTD` ignored a weekday or weekend selection (a failure of the check on totals and slicers, i69). With the weekends of 2024 selected, `Net Sales YTD` returned 598,928.08, the sales of every day up to 29 December, instead of 193,701.06, the sales of the weekend days; with the Mondays of September 2025 in Electronics it returned 134,501.53 instead of 18,184.59. The cause is standard DAX: on a marked date table, a time-intelligence function filters the date column and so clears every other filter of the `Date` table, weekday and weekend selections included. The measures now capture the selected `Day of Week` and `Is Weekend` values with `FILTERS` (what was selected, or every value when nothing was; `VALUES` would also return the weekday that a single day implies, and a daily trend would count one weekday of the range only) and apply them in the same `CALCULATE` as the date range, after the cut at the latest data date. The range still ends on the last selected day, and a year, quarter or month selection still defines the period.
  - `Net Sales PY`, `Net Sales YoY %` and `Net Sales Last 30 Days` were checked for the same flaw and have it in a milder form: their date filter also cleared the weekday selection. The prior year moved the selected days back by one year and counted whatever days they fell on, so weekend days were compared with days of other kinds, and the 30 day window counted every day. `Net Sales PY` now works out the same period of the year before without the weekday selection and applies the selection to it (weekends with weekends, Mondays with Mondays), and `Net Sales Last 30 Days` keeps a weekday selection while it still ignores year, quarter and month selections, as its description says. Without a weekday selection every figure is the one that was verified before.
  - The description of `Gross Sales` called the sales of transaction prices sales at list price. Sales lines are charged the price of their day, which was lower than the current list price in 2023 and 2024 (`Sales[Unit Price]` against `Product[List Price]`), so `Gross Sales` is now described as units times the unit price actually charged, the list price is described as an attribute of the product, and the synonym "list price sales" and the instruction "sales at list price" are gone.
  - The expected delivery dates of open purchase orders were out of reach of the AI once the date columns were hidden. `Next Expected Delivery Date` is the earliest `Purchase Orders[Expected Date]` among the open lines (`KEEPFILTERS` on the status); it can be in the past when open lines are overdue (the oldest open line was expected on 2023-07-28, so the earliest date of all open lines is more than two years old), and its description and the instructions say to filter `Delivery Status` to Not Yet Due for the next delivery that is still ahead (2025-10-02).
  - Counts of open purchase orders were not told apart from lines and units. `Open Purchase Orders` is the number of distinct purchase orders with an open line, and the descriptions of `Purchase Order Count`, `Open Units`, `Units Ordered`, `On-Time PO Lines`, `Late PO Lines` and `On-Time Delivery %` say whether they count orders, lines or units. The synonym "open purchase orders" moved from `Open Units` to the new measure.
  - The instructions generalised the sales time measures and blurred the inventory date terms. They now say that the period measures exist for net sales only, that other measures are filtered through the `Date` columns, that "order date" is for sales and purchasing, and that stock is "as of" a month-end snapshot, never an order date.
  - Left as they were: the literals of the rolling windows (i67), and the hidden date columns that measures read (i18, below). `Purchase Orders[PO Date]`, a hidden column that no measure reads (i06), stays because the relationship that lets the `Date` table filter purchase orders needs it; its description says so.
- The date columns of the fact tables are hidden because a person or Copilot who filters `Sales[Order Date]` instead of `Date[Date]` gets figures that look right and are not: the `Date` table is then unfiltered, so every time-intelligence measure, which works on the `Date` table, sees no period. Hiding the columns (in the model and in the AI data schema) removes the option; the instructions and the model description say to filter dates through the `Date` table, never through the date columns of the fact tables; and the period measures are made robust to a direct filter where that costs one line.
- The price of hiding them: 13 visible measures read 5 hidden date columns (`Sales[Order Date]` in `Latest Sales Date` and the period measures, `Sales[Ship Date]` in `Net Sales by Ship Date`, `Inventory Snapshot[Snapshot Date]` in the inventory measures, `Purchase Orders[Received Date]` in `Units Received by Receipt Date`, `Purchase Orders[Expected Date]` in `Next Expected Delivery Date`). The engine evaluates them without a problem, but the checklist asks that the dependencies of a selected measure are available to the AI (i18), so a review reports them as dependencies that are hidden (the last review counted 4 columns read by 14 measures). This is a deliberate exception, and the model lists it in `prep.hiddenDependencies`: the checks of the script fail if any other dependency on a hidden object appears or if a listed column is no longer read. The alternative is to leave those five columns visible, which brings the direct-filter problem back.
- `Net Sales PY` and `Net Sales YoY %` are blank when no period of the `Date` table is selected (all years together, or only a direct filter on a fact table), by design: there is nothing to compare with.
- The DAX of the fixes was checked by tests of the generator (the conditions, the hidden columns, the names the AI sees, the instructions, the expected figures) and is verified against the model when it is applied, by the `filters` checks above. The expected figures in the tests include the ones that the app measured on the live model. How a time-intelligence function treats a weekday selection is the one thing that only the model itself can confirm. To check new measures against an existing model without changing it, define them in a DAX query with `DEFINE MEASURE` (a query measure overrides the model measure of the same name for that query) and evaluate the same checks.
- Verified answers cannot be created here: the definition API ignores them. Checks that depend on them (i24 to i29) are open or not applicable for both models.
- There are no reports, so report-scoped measures and visual titles (i14, i79) have nothing to find, and there is no Data Agent (i22, i39 to i44).
- There is no row-level security in either model, and the data has no personal data beyond made-up names.
- `INFO.CALCDEPENDENCY` is not available through the Power BI REST `executeQueries` call, so the dependencies of the measures are checked from their DAX text by the script, and by the app's own review when it runs.
- Snapshot and purchase data are a simulation (see above); the inventory is not a ledger.
- Data is embedded as gzip and base64 text in the partitions, in pieces of 8,000 characters joined by `Text.Combine`. The largest partition is the generic `Sales` table (about 583 KB of text in 73 pieces; the AI ready `Sales` table is about 212 KB in 27). The service accepted both; a refresh takes about 7 to 15 seconds.
- Money columns of the AI ready model are fixed decimal. A ratio measure over them, such as `Average Order Value`, is therefore rounded to four decimals.
- `Net Sales Last 30 Days` is a window anchored on the data and ignores other date selections, as documented in its description.
- The default seed was chosen from a short list so that growth is close to 12 percent in both years. Another seed gives other numbers, and the totals in this guide change with it; the run prints and verifies the ones that apply.
