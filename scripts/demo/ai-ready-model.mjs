// "Aurora Retail - AI Ready": the same data as the generic model, built with best practices and prepared for AI with the Copilot tooling experience (Prep data for AI): a star schema with
// a marked date table, business names, a description on every table, column and measure, explicit documented measures, correct summarization, row labels and sort columns, an AI data schema
// with synonyms, AI instructions and example prompts. Everything is stored in the definition (TMDL and the Copilot/ parts).
export const AI_READY_NAME = 'Aurora Retail - AI Ready';
export const AI_READY_KEY = 'ai-ready';

const MODEL_DESCRIPTION = 'Sales and supply chain of Aurora Retail, a fictional omnichannel retailer (USD, calendar years, data from 2023-01-01 to 2025-09-30). Answers questions about sales, margin, customers, returns, '
  + 'inventory and supplier purchase orders by date, product, store, channel, customer and warehouse. Filter dates through the Date table, never through the date columns of the fact tables. '
  + 'Synthetic data: no row-level security and no personal data beyond made-up customer names. Out of scope: forecasts, payroll, marketing spend, web traffic and refund amounts (only returned units are modelled).';

const INSTRUCTIONS = `Scope: Aurora Retail, a fictional omnichannel retailer (USD). Users: sales, merchandising, supply chain and finance analysts. Answers cover sales, margin, customers, returns, inventory and supplier purchasing. Out of scope: forecasts, payroll, marketing spend, web traffic, refund amounts (only returned units are modelled). No row-level security; no personal data beyond made-up customer names.

Terms: AOV = [Average Order Value]. OTD = [On-Time Delivery %]. DOH or days on hand = [Days of Supply]. SKU = Product[Product SKU]. Countries are full names (US = United States, UK = United Kingdom).

Dates: filter and group only through the Date table, never through the date columns of the fact tables. For sales and purchasing, "order date" means Date[Date], the day the order was placed. Stock has no order date: it is "as of" a month-end snapshot, picked with Date[Date] or Year Month; the latest snapshot is the default. [Net Sales by Ship Date] is for shipments only, [Units Received by Receipt Date] for receipts by day, [Next Expected Delivery Date] for when open purchase orders are due (Delivery Status = Not Yet Due for the next one ahead).

Time: fiscal year = calendar year. Peak season = November and December. The data ends 2025-09-30, so 2025 is incomplete. Anchor relative periods on [Latest Sales Date], never on today. Period measures exist for net sales only: [Net Sales YTD], [Net Sales QTD], [Net Sales MTD] (YTD, QTD, MTD: year, quarter, month to date, to the latest sales date), [Net Sales PY], [Net Sales YoY %], [Net Sales Last 30 Days]; filter any other measure by Year, Quarter, Month Name, Year Month or Date. With no period given, use all dates; "recent" = the last 30 days.

Measures: revenue, sales, turnover = [Net Sales]; sales before discounts = [Gross Sales]; profit or margin amount = [Gross Margin]; margin or margin % = [Gross Margin %]; return rate = [Return Rate]; stock = [Units on Hand]; purchase or supplier spend = [Purchase Spend]; open purchase orders (orders) = [Open Purchase Orders]; units still to receive = [Open Units]; on-time delivery rate (lines) = [On-Time Delivery %]; late deliveries (lines) = [Late PO Lines]; lead time = [Average Lead Time Days].

Defaults: group sales by Year Month or Category, stock by Warehouse Name, purchasing by Supplier Name. Rankings are top 10, descending.

Other measures, last 30 days:
EVALUATE ROW("Units Sold Last 30 Days", CALCULATE([Units Sold], DATESINPERIOD('Date'[Date], [Latest Sales Date], -30, DAY)))`;

const EXAMPLE_PROMPTS = [
  'What were net sales and gross margin % by product category in 2024?',
  'Which 10 customers bought the most in the last 30 days?',
  'How did net sales change versus the same period last year, by month in 2025?',
  'What is the return rate by brand?',
  'How much stock do we have by warehouse and what is its value?',
  'Which products are below their reorder point and how many days of supply do they have left?',
  'Which suppliers have the lowest on-time delivery rate in 2025?',
  'What is the open purchase order quantity and the number of late PO lines by warehouse?',
];

const MONEY = '$#,0';
const MONEY_CENTS = '$#,0.00';
const PERCENT = '0.0%';
const COUNT = '#,0';

export function buildAiReady(data) {
  const t = data.tables;
  const c = (name, type, value, description, extra = {}) => ({ name, type, value, description, ...extra });
  const key = (name, description) => c(name, 'int', null, description, { hidden: true, summarize: 'none' });
  const keyOf = (name, field, description) => ({ ...key(name, description), value: (r) => r[field] });

  const tables = [
    {
      name: 'Date', dataCategory: 'Time', synonyms: ['calendar'], rows: t.calendar,
      description: 'Calendar, one row per day, 2023-01-01 to 2025-12-31 (sales end 2025-09-30). Filter and group every fact by year, quarter, month, week or weekday here, never by the date columns of the fact tables.',
      columns: [
        c('Date', 'date', (r) => r.date, 'Calendar date at day grain, the key of the marked date table. It dates sales and purchase orders by the day the order was placed and stock by its month-end snapshot ("as of" date). Use it for date filters and trends.', { key: true, synonyms: ['calendar date', 'day', 'order date'] }),
        c('Year', 'int', (r) => r.year, 'Calendar year, for example 2024. The fiscal year is the calendar year. Use for year filters and comparisons.', { summarize: 'none', format: '0', synonyms: ['calendar year'] }),
        c('Quarter', 'text', (r) => r.quarter, 'Calendar quarter label, Q1 to Q4, without the year. Combine it with Year, or use Year Quarter.'),
        c('Year Quarter', 'text', (r) => r.yearQuarter, 'Year and quarter such as 2025 Q3; sorts chronologically. Use for quarterly trends.'),
        c('Month Number', 'int', (r) => r.monthNumber, 'Month number, 1 to 12. Sort helper for Month Name: not for analysis.', { hidden: true, summarize: 'none' }),
        c('Month Name', 'text', (r) => r.monthName, 'Month name, January to December, without the year. Combine it with Year, or use Year Month for a trend.', { sortBy: 'Month Number', synonyms: ['month'] }),
        c('Year Month', 'text', (r) => r.yearMonth, 'Year and month such as 2025-09; sorts chronologically. Use for monthly trends.'),
        c('Week of Year', 'int', (r) => r.weekOfYear, 'ISO week number, 1 to 53, within the calendar year. Use for weekly patterns.', { summarize: 'none', format: '0' }),
        c('Day of Week Number', 'int', (r) => r.dayOfWeekNumber, 'Weekday number, 1 Monday to 7 Sunday. Sort helper for Day of Week: not for analysis.', { hidden: true, summarize: 'none' }),
        c('Day of Week', 'text', (r) => r.dayOfWeek, 'Weekday name, Monday to Sunday. Use to compare weekdays, for example the weekend uplift.', { sortBy: 'Day of Week Number', synonyms: ['weekday'] }),
        c('Is Weekend', 'bool', (r) => r.isWeekend, 'True for Saturday and Sunday. Use to compare weekend and weekday sales.'),
      ],
    },
    {
      name: 'Customer', synonyms: ['client', 'shopper'], rows: t.customers,
      description: 'Customers who bought from Aurora Retail, one row per customer. Use for sales by segment, country, region, city or loyalty tier. Names are synthetic and no other personal data is stored.',
      columns: [
        keyOf('Customer Key', 'key', 'Surrogate key that joins Sales to Customer. Technical: do not use.'),
        c('Customer ID', 'text', (r) => r.id, 'Business identifier of the customer, such as C-00042. Unique per customer.', { synonyms: ['client ID', 'customer number'] }),
        c('Customer Name', 'text', (r) => r.name, 'Full name of the customer (synthetic). Use to look up or list customers.', { label: true, synonyms: ['client name'] }),
        c('Segment', 'text', (r) => r.segment, 'Customer type: Consumer, Small Business or Corporate.', { synonyms: ['customer segment', 'customer type'] }),
        c('Country', 'text', (r) => r.country, 'Country of the customer: United States, Canada, United Kingdom, Germany, France or Australia. It can differ from the country of the store where they bought (see Store).', { synonyms: ['customer country'] }),
        c('Region', 'text', (r) => r.region, 'Sales region of the customer: North America, Europe or Asia Pacific, derived from Country.', { synonyms: ['customer region', 'market'] }),
        c('City', 'text', (r) => r.city, 'City where the customer lives (synthetic). The location of the customer, not of a store or a warehouse; use Country or Region for wider groups.', { synonyms: ['customer city'] }),
        c('Loyalty Tier', 'text', (r) => r.loyaltyTier, 'Loyalty program tier, from lowest to highest: None, Silver, Gold, Platinum.', { sortBy: 'Loyalty Tier Sort', synonyms: ['tier', 'loyalty level', 'membership level'] }),
        c('Loyalty Tier Sort', 'int', (r) => r.loyaltySort, 'Sort order of Loyalty Tier, 1 None to 4 Platinum. Technical: do not use.', { hidden: true, summarize: 'none' }),
        c('First Purchase Date', 'date', (r) => r.firstPurchaseDate, 'Date of the first purchase of the customer; before 2023 for long-standing customers. Use to separate new from existing customers.', { synonyms: ['customer since'] }),
      ],
    },
    {
      name: 'Product', synonyms: ['item', 'article'], rows: t.products,
      description: 'Product catalogue, one row per product (SKU): category, subcategory, brand, standard cost and list price. Use to analyse sales, stock and purchasing by product, category or brand. Includes discontinued products.',
      columns: [
        keyOf('Product Key', 'key', 'Surrogate key that joins Sales, Inventory Snapshot and Purchase Orders to Product. Technical: do not use.'),
        c('Product SKU', 'text', (r) => r.sku, 'Stock keeping unit code of the product, such as SKU-1001. Unique per product.', { synonyms: ['SKU', 'item code', 'article number'] }),
        c('Product Name', 'text', (r) => r.name, 'Product name, made of brand, product type and variant (Standard or Premium). Use to list or look up products.', { label: true, synonyms: ['item name'] }),
        c('Category', 'text', (r) => r.category, 'Top level of the product hierarchy: Home & Kitchen, Electronics, Apparel, Sports & Outdoors or Beauty & Personal Care.', { synonyms: ['product category', 'department'] }),
        c('Subcategory', 'text', (r) => r.subcategory, 'Second level of the product hierarchy, 15 values inside Category, for example Audio, Footwear or Skincare.', { synonyms: ['product subcategory', 'product type'] }),
        c('Brand', 'text', (r) => r.brand, 'Brand of the product; 8 brands, including the private label Aurora Basics.', { synonyms: ['product brand'] }),
        c('Unit Cost', 'decimal', (r) => r.unitCost, 'Standard cost of one unit in USD. A price per unit: never add it up. Use Cost of Goods Sold for cost totals.', { summarize: 'none', format: MONEY_CENTS, synonyms: ['standard cost'] }),
        c('List Price', 'decimal', (r) => r.listPrice, 'Current catalogue price of one unit in USD, an attribute of the product. Not what sales were charged: the price charged is on each sales line and can differ. Not revenue: use Net Sales.', { summarize: 'none', format: MONEY_CENTS, synonyms: ['catalogue price'] }),
        c('Launch Date', 'date', (r) => r.launchDate, 'Date the product was launched; sales start on or after it.'),
        c('Product Status', 'text', (r) => r.status, 'Active, or Discontinued (no longer sold, may still have stock).', { synonyms: ['active or discontinued'] }),
        c('Preferred Supplier', 'text', (r) => r.supplierName, 'Name of the supplier that normally makes the product. The supplier of an actual purchase order is in Supplier[Supplier Name].'),
      ],
    },
    {
      name: 'Store', synonyms: ['shop', 'branch'], rows: t.stores,
      description: 'Selling locations, one row per store: Flagship, Mall and Outlet stores plus three online stores. Use for sales by store, store type, channel (Online or In-Store), country or region.',
      columns: [
        keyOf('Store Key', 'key', 'Surrogate key that joins Sales to Store. Technical: do not use.'),
        c('Store Name', 'text', (r) => r.name, 'Name of the store, such as Aurora Flagship London or Aurora Online Europe.', { label: true, synonyms: ['shop name'] }),
        c('Store Type', 'text', (r) => r.type, 'Flagship, Mall, Outlet or Online.', { synonyms: ['store format', 'format'] }),
        c('Sales Channel', 'text', (r) => r.channel, 'Online for the online stores, In-Store for every physical store (derived from Store Type). Use for online versus in-store comparisons.', { synonyms: ['channel', 'online versus in-store'] }),
        c('Country', 'text', (r) => r.country, 'Country of the store; for an online store, its main market. Not the country of the customer (see Customer).', { synonyms: ['store country'] }),
        c('Region', 'text', (r) => r.region, 'Sales region of the store: North America, Europe or Asia Pacific.', { synonyms: ['store region'] }),
        c('Open Date', 'date', (r) => r.openDate, 'Date the store opened; it has sales only from this date.', { synonyms: ['opening date'] }),
      ],
    },
    {
      name: 'Supplier', synonyms: ['vendor'], rows: t.suppliers,
      description: 'Suppliers Aurora Retail buys from, one row per supplier, with country, standard lead time and reliability tier. Use for purchasing and delivery performance by supplier.',
      columns: [
        keyOf('Supplier Key', 'key', 'Surrogate key that joins Purchase Orders to Supplier. Technical: do not use.'),
        c('Supplier Name', 'text', (r) => r.name, 'Name of the supplier. Use to list suppliers or compare their delivery performance.', { label: true, synonyms: ['vendor name'] }),
        c('Country', 'text', (r) => r.country, 'Country the supplier ships from.', { synonyms: ['supplier country'] }),
        c('Standard Lead Time Days', 'int', (r) => r.leadTimeDays, 'Usual number of days from purchase order to delivery that is agreed with the supplier. The actual average is Average Lead Time Days.', { summarize: 'none', format: '0', synonyms: ['agreed lead time', 'standard lead time'] }),
        c('Reliability Tier', 'text', (r) => r.reliability, 'Rating of the supplier by past on-time delivery: High, Medium or Low.', { sortBy: 'Reliability Tier Sort', synonyms: ['supplier rating', 'supplier reliability'] }),
        c('Reliability Tier Sort', 'int', (r) => r.reliabilitySort, 'Sort order of Reliability Tier, 1 High to 3 Low. Technical: do not use.', { hidden: true, summarize: 'none' }),
      ],
    },
    {
      name: 'Warehouse', synonyms: ['distribution center', 'fulfilment center', 'DC'], rows: t.warehouses,
      description: 'Distribution centers, one row per warehouse (4 in total). Use for stock, purchase receipts and the warehouse that fulfilled a sales line, by warehouse, country or region.',
      columns: [
        keyOf('Warehouse Key', 'key', 'Surrogate key that joins Sales, Inventory Snapshot and Purchase Orders to Warehouse. Technical: do not use.'),
        c('Warehouse Name', 'text', (r) => r.name, 'Name of the warehouse, for example Columbus Distribution Center.', { label: true }),
        c('Country', 'text', (r) => r.country, 'Country where the warehouse (distribution center) is located: United States, Germany or Australia. Not the country of a customer, a supplier or a store.', { synonyms: ['warehouse country'] }),
        c('Region', 'text', (r) => r.region, 'Sales region of the warehouse: North America, Europe or Asia Pacific.', { synonyms: ['warehouse region'] }),
      ],
    },
    {
      name: 'Sales', synonyms: ['sales lines', 'order lines', 'sales transactions'], rows: t.sales,
      description: 'Sales order lines, one row per product on an order. Use for sales, discounts, margin, units, orders, returns and customers by date, product, store, customer or warehouse. Amounts are in USD.',
      columns: [
        c('Order Number', 'text', (r) => r.orderNumber, 'Sales order number, such as SO-100123. An order has one or more lines: count distinct values for the number of orders.', { synonyms: ['order ID', 'sales order'] }),
        c('Order Date', 'date', (r) => r.orderDate, 'Date the order was placed. Hidden: it only relates Sales to the Date table, so filter and group by the Date table instead.', { hidden: true }),
        c('Ship Date', 'date', (r) => r.shipDate, 'Date the order was shipped (the order date for in-store sales). Hidden: it feeds the inactive relationship to the Date table, used by Net Sales by Ship Date.', { hidden: true }),
        keyOf('Customer Key', 'customerKey', 'Key that joins to Customer. Technical: do not use.'),
        keyOf('Product Key', 'productKey', 'Key that joins to Product. Technical: do not use.'),
        keyOf('Store Key', 'storeKey', 'Key that joins to Store. Technical: do not use.'),
        keyOf('Warehouse Key', 'warehouseKey', 'Key that joins to Warehouse: the warehouse that fulfilled the line. Technical: do not use.'),
        c('Quantity', 'int', (r) => r.quantity, 'Units sold on the line, before returns. Use Units Sold for totals.', { summarize: 'sum', format: COUNT, synonyms: ['line quantity'] }),
        c('Unit Price', 'decimal', (r) => r.unitPrice, 'Price actually charged for one unit in USD, before discount; it can differ from the current List Price of the product. A price: never add it up. Use Gross Sales or Net Sales for totals.', { summarize: 'none', format: MONEY_CENTS }),
        c('Line Discount %', 'decimal', (r) => r.discountRate, 'Discount given on the line as a fraction of its gross amount (0.10 = 10%). Not additive: use the Discount % measure for an overall rate.', { summarize: 'none', format: '0%' }),
        c('Gross Amount', 'decimal', (r) => r.grossAmount, 'Quantity times Unit Price in USD, before discount. Use Gross Sales for totals.', { summarize: 'sum', format: MONEY_CENTS }),
        c('Discount Amount', 'decimal', (r) => r.discountAmount, 'Discount of the line in USD. Gross Amount minus Discount Amount is Net Amount. Use Discounts for totals.', { summarize: 'sum', format: MONEY_CENTS }),
        c('Net Amount', 'decimal', (r) => r.netAmount, 'Revenue of the line in USD after discount, before returns. Use Net Sales for totals.', { summarize: 'sum', format: MONEY_CENTS }),
        c('Cost Amount', 'decimal', (r) => r.costAmount, 'Cost of goods sold of the line in USD: Quantity times the standard unit cost. Use Cost of Goods Sold for totals.', { summarize: 'sum', format: MONEY_CENTS }),
        c('Returned Quantity', 'int', (r) => r.returnedQuantity, 'Units of the line that the customer returned. Use Returned Units and Return Rate for totals.', { summarize: 'sum', format: COUNT }),
      ],
      measures: [
        { name: 'Gross Sales', expression: 'SUM(Sales[Gross Amount])', format: MONEY, folder: 'Sales', synonyms: ['gross revenue', 'sales before discount'],
          description: 'Sales value in USD before discounts: units times the unit price actually charged on each sales line. Not at list price: the current list price is a Product attribute. Net Sales is the revenue after discounts.' },
        { name: 'Discounts', expression: 'SUM(Sales[Discount Amount])', format: MONEY, folder: 'Sales', synonyms: ['discount value', 'markdowns'],
          description: 'Total discount given, in USD. Gross Sales minus Discounts equals Net Sales. For the rate use Discount %.' },
        { name: 'Net Sales', expression: 'SUM(Sales[Net Amount])', format: MONEY, folder: 'Sales', synonyms: ['revenue', 'sales', 'turnover', 'net revenue', 'sales amount'],
          description: 'Revenue in USD after discounts, before returns. The default answer to sales, revenue and turnover questions. Not profit (see Gross Margin) and not units (see Units Sold).' },
        { name: 'Cost of Goods Sold', expression: 'SUM(Sales[Cost Amount])', format: MONEY, folder: 'Sales', synonyms: ['COGS', 'cost of sales', 'cost'],
          description: 'Cost of the goods sold in USD (units times standard unit cost). Subtract it from Net Sales for the margin.' },
        { name: 'Gross Margin', expression: '[Net Sales] - [Cost of Goods Sold]', format: MONEY, folder: 'Sales', synonyms: ['profit', 'gross profit', 'margin amount'],
          description: 'Profit in USD: Net Sales minus Cost of Goods Sold. The amount; for the percentage use Gross Margin %.' },
        { name: 'Gross Margin %', expression: 'DIVIDE([Gross Margin], [Net Sales])', format: PERCENT, folder: 'Sales', synonyms: ['margin', 'margin %', 'profit margin', 'gross margin percent'],
          description: 'Gross Margin as a share of Net Sales (0 to 1, shown as %). Use for margin and profit margin questions; the amount is Gross Margin.' },
        { name: 'Units Sold', expression: 'SUM(Sales[Quantity])', format: COUNT, folder: 'Sales', synonyms: ['quantity sold', 'volume', 'items sold'],
          description: 'Total units sold, before returns. Not revenue: see Net Sales.' },
        { name: 'Orders', expression: 'DISTINCTCOUNT(Sales[Order Number])', format: COUNT, folder: 'Sales', synonyms: ['order count', 'number of orders'],
          description: 'Number of distinct sales orders. An order can have several lines; the number of lines is the row count of Sales.' },
        { name: 'Average Order Value', expression: 'DIVIDE([Net Sales], [Orders])', format: MONEY_CENTS, folder: 'Sales', synonyms: ['AOV', 'average basket', 'basket value', 'average ticket'],
          description: 'Net Sales divided by Orders: average revenue per order in USD. Not the average of the order lines.' },
        { name: 'Active Customers', expression: 'COUNTROWS(SUMMARIZE(Sales, Customer[Customer ID]))', format: COUNT, folder: 'Sales', synonyms: ['buyers', 'unique customers', 'customer count', 'number of customers'],
          description: 'Number of distinct customers with at least one order in the selected period or filter. Customers who did not buy are not counted.' },
        { name: 'Discount %', expression: 'DIVIDE([Discounts], [Gross Sales])', format: PERCENT, folder: 'Sales', synonyms: ['discount rate', 'average discount'],
          description: 'Discounts as a share of Gross Sales (0 to 1, shown as %): the overall discount rate, weighted by value. Not the average of the line discounts.' },
        { name: 'Returned Units', expression: 'SUM(Sales[Returned Quantity])', format: COUNT, folder: 'Sales', synonyms: ['returns', 'returned quantity'],
          description: 'Units that customers returned, as recorded on the order lines. A count of units, not money: refund amounts are not in the model. For the share of units sold use Return Rate.' },
        { name: 'Return Rate', expression: 'DIVIDE([Returned Units], [Units Sold])', format: PERCENT, folder: 'Sales', synonyms: ['return %', 'return percentage', 'returns rate'],
          description: 'Share of units returned: Returned Units as a share of Units Sold (0 to 1, shown as %). Not a refund rate: refund amounts and credit notes are not in the model, only returned units.' },
        { name: 'Latest Sales Date', expression: 'CALCULATE(MAX(Sales[Order Date]), REMOVEFILTERS())', format: 'yyyy-MM-dd', folder: 'Sales\\Time Intelligence', synonyms: ['last sale date', 'data as of', 'most recent order date'],
          description: 'Most recent order date in the data (2025-09-30 at the last refresh), whatever the filters. The anchor for relative periods: use it instead of today.' },
        { name: 'Net Sales YTD', format: MONEY, folder: 'Sales\\Time Intelligence', synonyms: ['revenue YTD', 'sales year to date', 'YTD sales'],
          description: 'Net Sales from 1 January up to the last selected date, cut at the latest data date (blank for a period that begins after it). Counts only the selected weekdays when a weekday or weekend filter is set. Not the full year: see Net Sales.',
          expression: `
VAR _LatestDate = [Latest Sales Date]
VAR _SelectedWeekdays = FILTERS('Date'[Day of Week])
VAR _SelectedWeekend = FILTERS('Date'[Is Weekend])
RETURN
    CALCULATE(
        CALCULATE([Net Sales], DATESYTD('Date'[Date]), _SelectedWeekdays, _SelectedWeekend),
        KEEPFILTERS('Date'[Date] <= _LatestDate),
        REMOVEFILTERS(Sales[Order Date])
    )` },
        { name: 'Net Sales QTD', format: MONEY, folder: 'Sales\\Time Intelligence', synonyms: ['sales quarter to date', 'QTD sales'],
          description: 'Net Sales from the start of the quarter up to the last selected date, cut at the latest data date (blank for a period that begins after it). Counts only the selected weekdays when a weekday or weekend filter is set. Not the full quarter.',
          expression: `
VAR _LatestDate = [Latest Sales Date]
VAR _SelectedWeekdays = FILTERS('Date'[Day of Week])
VAR _SelectedWeekend = FILTERS('Date'[Is Weekend])
RETURN
    CALCULATE(
        CALCULATE([Net Sales], DATESQTD('Date'[Date]), _SelectedWeekdays, _SelectedWeekend),
        KEEPFILTERS('Date'[Date] <= _LatestDate),
        REMOVEFILTERS(Sales[Order Date])
    )` },
        { name: 'Net Sales MTD', format: MONEY, folder: 'Sales\\Time Intelligence', synonyms: ['sales month to date', 'MTD sales'],
          description: 'Net Sales from the start of the month up to the last selected date, cut at the latest data date (blank for a period that begins after it). Counts only the selected weekdays when a weekday or weekend filter is set. Not the full month.',
          expression: `
VAR _LatestDate = [Latest Sales Date]
VAR _SelectedWeekdays = FILTERS('Date'[Day of Week])
VAR _SelectedWeekend = FILTERS('Date'[Is Weekend])
RETURN
    CALCULATE(
        CALCULATE([Net Sales], DATESMTD('Date'[Date]), _SelectedWeekdays, _SelectedWeekend),
        KEEPFILTERS('Date'[Date] <= _LatestDate),
        REMOVEFILTERS(Sales[Order Date])
    )` },
        { name: 'Net Sales PY', format: MONEY, folder: 'Sales\\Time Intelligence', synonyms: ['sales same period last year', 'same-period prior year sales', 'year-ago sales'],
          description: 'Net Sales of the selected period one year earlier; not last calendar year\'s total (use Net Sales). Cut at the latest data date; a weekday or weekend selection applies to both years. Blank without a selected period or an earlier year.',
          expression: `
VAR _LatestDate = [Latest Sales Date]
VAR _FirstDate = CALCULATE(MIN('Date'[Date]), REMOVEFILTERS('Date'))
VAR _PeriodStart = MIN('Date'[Date])
VAR _SelectedWeekdays = FILTERS('Date'[Day of Week])
VAR _SelectedWeekend = FILTERS('Date'[Is Weekend])
RETURN
    IF(
        EDATE(_PeriodStart, -12) >= _FirstDate,
        CALCULATE(
            CALCULATE(
                [Net Sales],
                CALCULATETABLE(SAMEPERIODLASTYEAR('Date'[Date]), REMOVEFILTERS('Date'[Day of Week]), REMOVEFILTERS('Date'[Day of Week Number]), REMOVEFILTERS('Date'[Is Weekend])),
                _SelectedWeekdays,
                _SelectedWeekend
            ),
            KEEPFILTERS('Date'[Date] <= _LatestDate)
        )
    )` },
        { name: 'Net Sales YoY %', format: PERCENT, folder: 'Sales\\Time Intelligence', synonyms: ['YoY growth', 'year over year growth', 'sales growth', 'growth %'],
          description: 'Growth of Net Sales against the same period last year, as a share of Net Sales PY (0.1 = 10%); a weekday or weekend selection applies to both years. Blank without a prior-year period, for example in 2023 or over all years together.',
          expression: `
VAR _Current = [Net Sales]
VAR _Previous = [Net Sales PY]
RETURN
    DIVIDE(_Current - _Previous, _Previous)` },
        { name: 'Net Sales Last 30 Days', format: MONEY, folder: 'Sales\\Time Intelligence', synonyms: ['last 30 days sales', 'revenue last 30 days', 'recent sales'],
          description: 'Net Sales of the 30 days ending on Latest Sales Date, anchored on the data, not on today. Ignores year, quarter and month selections; a weekday or weekend selection still applies. For recent and last 30 days questions; not a default period.',
          expression: `
VAR _WindowDays = 30
VAR _SelectedWeekdays = FILTERS('Date'[Day of Week])
VAR _SelectedWeekend = FILTERS('Date'[Is Weekend])
RETURN
    CALCULATE(
        [Net Sales],
        DATESINPERIOD('Date'[Date], [Latest Sales Date], -_WindowDays, DAY),
        _SelectedWeekdays,
        _SelectedWeekend,
        REMOVEFILTERS(Sales[Order Date])
    )` },
        { name: 'Net Sales by Ship Date', expression: 'CALCULATE([Net Sales], USERELATIONSHIP(Sales[Ship Date], \'Date\'[Date]))', format: MONEY, folder: 'Sales\\Time Intelligence', synonyms: ['sales by shipment date', 'shipped sales'],
          description: 'Net Sales assigned to the ship date instead of the order date, through the inactive relationship to the Date table. Use only for questions about shipments.' },
      ],
    },
    {
      name: 'Inventory Snapshot', synonyms: ['stock snapshots', 'month-end stock'], rows: t.inventory,
      description: 'Month-end inventory snapshot, one row per product, warehouse and month-end date. Quantities are not additive over dates: use the inventory measures instead of summing the columns over time.',
      columns: [
        c('Snapshot Date', 'date', (r) => r.snapshotDate, 'Last day of a month on which the stock was counted; the latest is 2025-09-30. Hidden: it only relates the table to the Date table, so filter and group by the Date table instead.', { hidden: true }),
        keyOf('Product Key', 'productKey', 'Key that joins to Product. Technical: do not use.'),
        keyOf('Warehouse Key', 'warehouseKey', 'Key that joins to Warehouse. Technical: do not use.'),
        c('On Hand Quantity', 'int', (r) => r.unitsOnHand, 'Units in stock at the snapshot date. Not additive over dates: use the Units on Hand measure.', { summarize: 'none', format: COUNT }),
        c('On Order Quantity', 'int', (r) => r.unitsOnOrder, 'Units ordered from suppliers and not yet received at the snapshot date. Not additive over dates: use the Units on Order measure.', { summarize: 'none', format: COUNT }),
        c('Reorder Point', 'int', (r) => r.reorderPoint, 'Stock level of the product in the warehouse below which it should be reordered.', { summarize: 'none', format: COUNT, synonyms: ['reorder level'] }),
        c('Unit Cost', 'decimal', (r) => r.unitCost, 'Standard cost of one unit in USD at the snapshot. Use Inventory Value for the value of stock.', { summarize: 'none', format: MONEY_CENTS }),
        c('Below Reorder Point', 'bool', (r) => r.belowReorderPoint, 'True when On Hand Quantity is below Reorder Point at the snapshot date. Use for low-stock lists.', { synonyms: ['low stock flag'] }),
      ],
      measures: [
        { name: 'Units on Hand', format: COUNT, folder: 'Inventory', synonyms: ['stock', 'stock on hand', 'inventory', 'on-hand units', 'SOH'],
          description: 'Units in stock at the last month-end snapshot of the selected dates, summed over the selected products and warehouses. Never added over months. For the latest stock use no date filter.',
          expression: `
VAR _SnapshotDate = MAX('Inventory Snapshot'[Snapshot Date])
RETURN
    CALCULATE(SUM('Inventory Snapshot'[On Hand Quantity]), 'Inventory Snapshot'[Snapshot Date] = _SnapshotDate)` },
        { name: 'Units on Order', format: COUNT, folder: 'Inventory', synonyms: ['incoming stock', 'on order units', 'stock on order'],
          description: 'Units ordered from suppliers and not yet received at the last snapshot of the selected dates. Differs from Open Units, which sums purchase order lines by the date the purchase order was placed.',
          expression: `
VAR _SnapshotDate = MAX('Inventory Snapshot'[Snapshot Date])
RETURN
    CALCULATE(SUM('Inventory Snapshot'[On Order Quantity]), 'Inventory Snapshot'[Snapshot Date] = _SnapshotDate)` },
        { name: 'Inventory Value', format: MONEY, folder: 'Inventory', synonyms: ['stock value', 'inventory valuation'],
          description: 'Value of the stock in USD at the last snapshot of the selected dates: Units on Hand times Unit Cost.',
          expression: `
VAR _SnapshotDate = MAX('Inventory Snapshot'[Snapshot Date])
RETURN
    CALCULATE(
        SUMX('Inventory Snapshot', 'Inventory Snapshot'[On Hand Quantity] * 'Inventory Snapshot'[Unit Cost]),
        'Inventory Snapshot'[Snapshot Date] = _SnapshotDate
    )` },
        { name: 'Days of Supply', format: '0.0', folder: 'Inventory', synonyms: ['DOH', 'days on hand', 'stock cover', 'days of inventory'],
          description: 'Days the stock lasts at the average daily Units Sold of the 90 days before the last snapshot. Use for stock cover; blank when nothing was sold in the window.',
          expression: `
VAR _SnapshotDate = MAX('Inventory Snapshot'[Snapshot Date])
VAR _WindowDays = 90
VAR _UnitsSold =
    CALCULATE(
        [Units Sold],
        REMOVEFILTERS('Date'),
        REMOVEFILTERS(Sales[Order Date]),
        DATESINPERIOD('Date'[Date], _SnapshotDate, -_WindowDays, DAY)
    )
RETURN
    DIVIDE([Units on Hand], DIVIDE(_UnitsSold, _WindowDays))` },
        { name: 'Products Below Reorder Point', format: COUNT, folder: 'Inventory', synonyms: ['low stock products', 'products to reorder'],
          description: 'Number of products with at least one warehouse below its Reorder Point at the last snapshot of the selected dates.',
          expression: `
VAR _SnapshotDate = MAX('Inventory Snapshot'[Snapshot Date])
RETURN
    CALCULATE(
        COUNTROWS(SUMMARIZE('Inventory Snapshot', Product[Product SKU])),
        'Inventory Snapshot'[Snapshot Date] = _SnapshotDate,
        KEEPFILTERS('Inventory Snapshot'[Below Reorder Point] = TRUE())
    )` },
      ],
    },
    {
      name: 'Purchase Orders', synonyms: ['POs', 'procurement', 'purchasing'], rows: t.purchaseOrders,
      description: 'Supplier purchase order lines, one row per product on a purchase order. Use for spend, units ordered and received, open orders, lead time and on-time delivery by supplier, product, warehouse or the date the purchase order was placed.',
      columns: [
        c('PO Number', 'text', (r) => r.poNumber, 'Purchase order number, such as PO-200123. A purchase order has one or more lines: count distinct values for the number of purchase orders (Purchase Order Count, Open Purchase Orders).', { synonyms: ['purchase order number'] }),
        c('PO Date', 'date', (r) => r.poDate, 'Date the purchase order was placed. Hidden: kept only for the relationship that lets the Date table filter purchase orders, so filter and group by the Date table instead.', { hidden: true }),
        c('Expected Date', 'date', (r) => r.expectedDate, 'Delivery date promised by the supplier. Hidden: Delivery Status compares it with the receipt date, and Next Expected Delivery Date gives the earliest one of the open lines. Not related to the Date table.', { hidden: true }),
        c('Received Date', 'date', (r) => r.receivedDate, 'Date the goods were received; empty while the line is open and for cancelled lines. Hidden: it feeds the inactive relationship to the Date table, used by Units Received by Receipt Date.', { hidden: true }),
        keyOf('Supplier Key', 'supplierKey', 'Key that joins to Supplier. Technical: do not use.'),
        keyOf('Product Key', 'productKey', 'Key that joins to Product. Technical: do not use.'),
        keyOf('Warehouse Key', 'warehouseKey', 'Key that joins to Warehouse: the warehouse that receives the goods. Technical: do not use.'),
        c('Quantity Ordered', 'int', (r) => r.quantityOrdered, 'Units ordered on the line, cancelled lines included. Use Units Ordered for totals.', { summarize: 'sum', format: COUNT }),
        c('Quantity Received', 'int', (r) => r.quantityReceived, 'Units received so far; less than Quantity Ordered for a short delivery, which is closed with the line, not on back order. Use Units Received for totals.', { summarize: 'sum', format: COUNT }),
        c('Unit Cost', 'decimal', (r) => r.unitCost, 'Price of one unit in USD agreed on the purchase order line. A price: never add it up. Use Purchase Spend for totals.', { summarize: 'none', format: MONEY_CENTS }),
        c('Line Amount', 'decimal', (r) => r.lineAmount, 'Quantity Ordered times Unit Cost in USD. Cancelled lines are left out by the Purchase Spend measure.', { summarize: 'sum', format: MONEY_CENTS }),
        c('Status', 'text', (r) => r.status, 'State of the line: Received, Open (not received yet) or Cancelled.', { synonyms: ['PO status', 'order status'] }),
        c('Delivery Status', 'text', (r) => r.deliveryStatus, 'On Time or Late (received after, or still open after, the date promised by the supplier), Not Yet Due (open and due later) or Cancelled.', { synonyms: ['delivery timeliness', 'lateness'] }),
        c('Lead Time Days', 'int', (r) => r.leadTimeDays, 'Days from the purchase order date to the receipt date; empty until received. Use Average Lead Time Days for the average.', { summarize: 'none', format: '0', synonyms: ['lead time'] }),
      ],
      measures: [
        { name: 'Purchase Spend', expression: `CALCULATE(SUM('Purchase Orders'[Line Amount]), KEEPFILTERS('Purchase Orders'[Status] <> "Cancelled"))`, format: MONEY, folder: 'Purchasing', synonyms: ['procurement spend', 'supplier spend', 'PO value', 'buying spend', 'purchases'],
          description: 'Value in USD of the purchase order lines placed in the period, cancelled lines excluded (units ordered times unit cost). Supplier spend, not sales.' },
        { name: 'Units Ordered', expression: `CALCULATE(SUM('Purchase Orders'[Quantity Ordered]), KEEPFILTERS('Purchase Orders'[Status] <> "Cancelled"))`, format: COUNT, folder: 'Purchasing', synonyms: ['quantity ordered', 'ordered units'],
          description: 'Units (not lines or orders) on the purchase order lines placed in the period, cancelled lines excluded. Compare with Units Received.' },
        { name: 'Units Received', expression: "SUM('Purchase Orders'[Quantity Received])", format: COUNT, folder: 'Purchasing', synonyms: ['received units', 'quantity received'],
          description: 'Units received against the purchase order lines placed in the period (by the date the purchase order was placed). For the day the goods arrived use Units Received by Receipt Date.' },
        { name: 'Units Received by Receipt Date', expression: `CALCULATE([Units Received], USERELATIONSHIP('Purchase Orders'[Received Date], 'Date'[Date]))`, format: COUNT, folder: 'Purchasing', synonyms: ['receipts by date', 'goods received by day', 'deliveries received'],
          description: 'Units received on the day the goods arrived, through the inactive relationship to the Date table: a month holds the units that arrived in it. Units Received counts the same units by the day the purchase order was placed.' },
        { name: 'Open Units', expression: `CALCULATE(SUM('Purchase Orders'[Quantity Ordered]), KEEPFILTERS('Purchase Orders'[Status] = "Open"))`, format: COUNT, folder: 'Purchasing', synonyms: ['open PO units', 'outstanding units', 'backorder units', 'units still to receive'],
          description: 'Units (not orders or lines) on purchase order lines that are not received yet (status Open), late lines included. A short delivery on a received line is closed, not open. Open orders: Open Purchase Orders. Stock on order: Units on Order.' },
        { name: 'Open Purchase Orders', expression: `CALCULATE(DISTINCTCOUNT('Purchase Orders'[PO Number]), KEEPFILTERS('Purchase Orders'[Status] = "Open"))`, format: COUNT, folder: 'Purchasing', synonyms: ['open purchase orders', 'open POs', 'outstanding purchase orders'],
          description: 'Number of distinct purchase orders (orders, not lines or units) with at least one open line in the selection. An order can have several lines, so this is at most the number of open lines. Units still to receive: Open Units.' },
        { name: 'Next Expected Delivery Date', expression: `CALCULATE(MIN('Purchase Orders'[Expected Date]), KEEPFILTERS('Purchase Orders'[Status] = "Open"))`, format: 'yyyy-MM-dd', folder: 'Purchasing', synonyms: ['expected delivery date', 'next delivery date'],
          description: 'Earliest delivery date promised by the supplier among the open purchase order lines in the selection; blank when none is open. Can be in the past for overdue lines: for the next delivery still ahead, filter Delivery Status to Not Yet Due.' },
        { name: 'Purchase Order Count', expression: "DISTINCTCOUNT('Purchase Orders'[PO Number])", format: COUNT, folder: 'Purchasing', synonyms: ['number of POs', 'PO count'],
          description: 'Number of distinct purchase orders (orders, not lines or units) placed in the period, cancelled ones included. A purchase order can have several lines. Open orders only: Open Purchase Orders.' },
        { name: 'On-Time PO Lines', expression: `CALCULATE(COUNTROWS('Purchase Orders'), KEEPFILTERS('Purchase Orders'[Delivery Status] = "On Time"))`, format: COUNT, folder: 'Purchasing', synonyms: ['on-time deliveries', 'on time lines'],
          description: 'Number of purchase order lines (lines, not orders or units) received on or before the date promised by the supplier. Numerator of On-Time Delivery %.' },
        { name: 'Late PO Lines', expression: `CALCULATE(COUNTROWS('Purchase Orders'), KEEPFILTERS('Purchase Orders'[Delivery Status] = "Late"))`, format: COUNT, folder: 'Purchasing', synonyms: ['late deliveries', 'overdue deliveries', 'late POs'],
          description: 'Number of purchase order lines (lines, not orders or units) received after the date promised by the supplier, plus open lines already past it. Not yet due lines are not counted.' },
        { name: 'On-Time Delivery %', format: PERCENT, folder: 'Purchasing', synonyms: ['OTD', 'on-time delivery', 'on-time rate', 'supplier on-time %', 'delivery performance'],
          description: 'Share of due purchase order lines delivered on time: On-Time PO Lines over on-time plus late lines. Open lines already past their promised date count as late. A line-level rate, not an order or unit rate. Not yet due lines are left out.',
          expression: `
VAR _OnTime = COALESCE([On-Time PO Lines], 0)
VAR _Late = COALESCE([Late PO Lines], 0)
RETURN
    DIVIDE(_OnTime, _OnTime + _Late)` },
        { name: 'Average Lead Time Days', expression: "AVERAGE('Purchase Orders'[Lead Time Days])", format: '0.0', folder: 'Purchasing', synonyms: ['average lead time', 'delivery lead time'],
          description: 'Average days from the purchase order date to the receipt date over the received lines. The agreed lead time of a supplier is Standard Lead Time Days.' },
      ],
    },
  ];

  const relationships = [
    { from: ['Sales', 'Customer Key'], to: ['Customer', 'Customer Key'] },
    { from: ['Sales', 'Product Key'], to: ['Product', 'Product Key'] },
    { from: ['Sales', 'Store Key'], to: ['Store', 'Store Key'] },
    { from: ['Sales', 'Warehouse Key'], to: ['Warehouse', 'Warehouse Key'] },
    { from: ['Sales', 'Order Date'], to: ['Date', 'Date'] },
    { from: ['Sales', 'Ship Date'], to: ['Date', 'Date'], active: false },
    { from: ['Inventory Snapshot', 'Product Key'], to: ['Product', 'Product Key'] },
    { from: ['Inventory Snapshot', 'Warehouse Key'], to: ['Warehouse', 'Warehouse Key'] },
    { from: ['Inventory Snapshot', 'Snapshot Date'], to: ['Date', 'Date'] },
    { from: ['Purchase Orders', 'Supplier Key'], to: ['Supplier', 'Supplier Key'] },
    { from: ['Purchase Orders', 'Product Key'], to: ['Product', 'Product Key'] },
    { from: ['Purchase Orders', 'Warehouse Key'], to: ['Warehouse', 'Warehouse Key'] },
    { from: ['Purchase Orders', 'PO Date'], to: ['Date', 'Date'] },
    { from: ['Purchase Orders', 'Received Date'], to: ['Date', 'Date'], active: false },
  ];

  const spec = {
    key: AI_READY_KEY, name: AI_READY_NAME, description: MODEL_DESCRIPTION, qnaEnabled: false, discourageImplicitMeasures: true, autoDateTimeOff: true, tables, relationships,
    prep: {
      instructions: INSTRUCTIONS, examplePrompts: EXAMPLE_PROMPTS, indexingEnabled: true,
      // The date columns of the fact tables are hidden (people and Copilot filter through the Date table), and the measures below still read them: see "Decisions and limits" of docs/demo-models.md.
      // Purchase Orders[PO Date] is hidden and read by no measure: it is kept only for the relationship that lets the Date table filter the purchase orders.
      hiddenDependencies: ['Sales[Order Date]', 'Sales[Ship Date]', 'Inventory Snapshot[Snapshot Date]', 'Purchase Orders[Received Date]', 'Purchase Orders[Expected Date]', 'Date[Day of Week Number]'],
    },
  };

  // Independent expectations that the DAX of the model must reproduce.
  const totals = data.totals;
  const sales = t.sales;
  const cents = (value) => Math.round(value * 100);
  const sumOf = (rows, pick) => rows.reduce((sum, row) => sum + pick(row), 0);
  const sumNet = (from, to) => sumOf(sales.filter((row) => row.orderDate >= from && row.orderDate <= to), (row) => cents(row.netAmount)) / 100;
  const net2023 = sumNet('2023-01-01', '2023-12-31');
  const net2024 = sumNet('2024-01-01', '2024-12-31');
  const netSeptember2025 = sumNet('2025-09-01', '2025-09-30');
  const ytd2024 = sumNet('2024-01-01', '2024-09-30');
  const ytd2025 = sumNet('2025-01-01', '2025-09-30');
  const unitsLast90 = sumOf(sales.filter((row) => row.orderDate >= '2025-07-03' && row.orderDate <= '2025-09-30'), (row) => row.quantity);
  const daysOfSupply = totals.inventoryUnitsOnHandLatest / (unitsLast90 / 90);
  const received = t.purchaseOrders.filter((row) => row.leadTimeDays !== null);
  const averageLeadTime = received.reduce((sum, row) => sum + row.leadTimeDays, 0) / received.length;
  const margin = totals.netAmount - totals.costAmount;

  // What the purchasing measures return for the lines that a slicer leaves, worked out from the rows; null where the measure is blank because no line is left.
  const orders = t.purchaseOrders;
  const countOf = (rows, deliveryStatus) => rows.filter((row) => row.deliveryStatus === deliveryStatus).length;
  const unlessNone = (rows, value) => (rows.length ? value(rows) : null);
  const openOnly = (rows) => rows.filter((row) => row.status === 'Open');
  const purchasing = {
    'Purchase Spend': (rows) => unlessNone(rows.filter((row) => row.status !== 'Cancelled'), (kept) => sumOf(kept, (row) => cents(row.lineAmount)) / 100),
    'Units Ordered': (rows) => unlessNone(rows.filter((row) => row.status !== 'Cancelled'), (kept) => sumOf(kept, (row) => row.quantityOrdered)),
    'Open Units': (rows) => unlessNone(openOnly(rows), (kept) => sumOf(kept, (row) => row.quantityOrdered)),
    'Open Purchase Orders': (rows) => unlessNone(openOnly(rows), (kept) => new Set(kept.map((row) => row.poNumber)).size),
    'Next Expected Delivery Date': (rows) => unlessNone(openOnly(rows), (kept) => kept.map((row) => row.expectedDate).sort()[0]),
    'On-Time PO Lines': (rows) => unlessNone(rows.filter((row) => row.deliveryStatus === 'On Time'), (kept) => kept.length),
    'Late PO Lines': (rows) => unlessNone(rows.filter((row) => row.deliveryStatus === 'Late'), (kept) => kept.length),
    'On-Time Delivery %': (rows) => {
      const [onTime, late] = [countOf(rows, 'On Time'), countOf(rows, 'Late')];
      return onTime + late ? onTime / (onTime + late) : null;
    },
  };
  const slicers = [];
  for (const [column, field, values] of [['Status', 'status', ['Open', 'Received', 'Cancelled']], ['Delivery Status', 'deliveryStatus', ['On Time', 'Late', 'Not Yet Due']]]) {
    for (const value of values) {
      const rows = orders.filter((row) => row[field] === value);
      for (const [measure, expected] of Object.entries(purchasing)) {
        slicers.push({ label: `${measure} with ${column} = ${value}`, dax: `CALCULATE([${measure}], 'Purchase Orders'[${column}] = "${value}")`, expected: expected(rows), tolerance: measure === 'On-Time Delivery %' ? 1e-9 : 0.005 });
      }
    }
  }
  // A direct filter on the date column of a fact table must not change a measure that works on periods of the Date table (the Date table is not filtered then, so a period measure covers the data up to its latest date).
  const direct = "'Sales'[Order Date] = DATE(2025, 9, 30)";
  const underDirect = (measure) => `CALCULATE([${measure}], ${direct})`;
  const underMonth = (measure) => `CALCULATE([${measure}], 'Date'[Year Month] = "2025-06")`;
  const onHandAt = (day) => sumOf(t.inventory.filter((row) => row.snapshotDate === day), (row) => row.unitsOnHand);
  const receivedIn = (from, to) => sumOf(orders.filter((row) => row.receivedDate !== null && row.receivedDate >= from && row.receivedDate <= to), (row) => row.quantityReceived);
  const placedIn = (from, to) => sumOf(orders.filter((row) => row.poDate >= from && row.poDate <= to), (row) => row.quantityReceived);

  // Weekday and weekend selections of the Date table: a period measure counts only the selected days (the cumulative range ends on the last selected day, which is why 2024 weekends end on 29 December),
  // and the prior year uses the same selection. Worked out from the calendar and the order lines.
  const latest = data.latestDate;
  const calendar = new Map(t.calendar.map((day) => [day.date, day]));
  const categoryOf = new Map(t.products.map((product) => [product.key, product.category]));
  const netOn = (from, to, { day, category } = {}) => sumOf(
    sales.filter((row) => row.orderDate >= from && row.orderDate <= to && (!day || day(calendar.get(row.orderDate))) && (!category || categoryOf.get(row.productKey) === category)),
    (row) => cents(row.netAmount),
  ) / 100;
  const lastDay = (from, to, day) => t.calendar.filter((entry) => entry.date >= from && entry.date <= (to < latest ? to : latest) && day(entry)).at(-1).date;
  const quarterStart = (iso) => `${iso.slice(0, 4)}-${String(3 * Math.floor((Number(iso.slice(5, 7)) - 1) / 3) + 1).padStart(2, '0')}-01`;
  const yearBack = (iso) => `${Number(iso.slice(0, 4)) - 1}${iso.slice(4)}`;
  const weekends = (day) => day.isWeekend;
  const mondays = (day) => day.dayOfWeek === 'Monday';
  const selections = [
    { name: '2024 weekends', dax: "'Date'[Year] = 2024, 'Date'[Is Weekend] = TRUE()", from: '2024-01-01', to: '2024-12-31', day: weekends },
    { name: '2025 weekends', dax: "'Date'[Year] = 2025, 'Date'[Is Weekend] = TRUE()", from: '2025-01-01', to: '2025-12-31', day: weekends },
    { name: 'June 2025 weekends', dax: "'Date'[Year Month] = \"2025-06\", 'Date'[Is Weekend] = TRUE()", from: '2025-06-01', to: '2025-06-30', day: weekends },
    { name: 'September 2025 Electronics Mondays', dax: "'Date'[Year Month] = \"2025-09\", 'Date'[Day of Week] = \"Monday\", Product[Category] = \"Electronics\"", from: '2025-09-01', to: '2025-09-30', day: mondays, category: 'Electronics' },
    // A row of a weekday visual: Power BI groups a column that is sorted by another one with that sort column too, so the weekday name comes with its number.
    { name: '2024 Mondays with the sort key of the weekday', dax: "'Date'[Year] = 2024, 'Date'[Day of Week] = \"Monday\", 'Date'[Day of Week Number] = 1", from: '2024-01-01', to: '2024-12-31', day: mondays },
  ];
  const weekdayFilters = [];
  for (const selection of selections) {
    const { name, dax, from, to, day, category } = selection;
    const last = lastDay(from, to, day);
    const starts = { YTD: `${last.slice(0, 4)}-01-01`, QTD: quarterStart(last), MTD: `${last.slice(0, 7)}-01` };
    for (const [kind, start] of Object.entries(starts)) {
      weekdayFilters.push({ label: `Net Sales ${kind}, ${name}`, dax: `CALCULATE([Net Sales ${kind}], ${dax})`, expected: netOn(start, last, { day, category }) });
    }
  }
  for (const selection of selections.filter((entry) => entry.name !== 'June 2025 weekends')) {
    const { name, dax, from, to, day, category } = selection;
    const end = to < latest ? to : latest;
    const previous = netOn(yearBack(from), yearBack(end), { day, category });
    weekdayFilters.push({ label: `Net Sales PY, ${name}`, dax: `CALCULATE([Net Sales PY], ${dax})`, expected: previous });
    weekdayFilters.push({ label: `Net Sales YoY %, ${name}`, dax: `CALCULATE([Net Sales YoY %], ${dax})`, expected: netOn(from, end, { day, category }) / previous - 1, tolerance: 1e-9 });
  }
  const windowFrom = '2025-09-01';
  weekdayFilters.push(
    { label: 'Net Sales Last 30 Days, weekends', dax: "CALCULATE([Net Sales Last 30 Days], 'Date'[Is Weekend] = TRUE())", expected: netOn(windowFrom, latest, { day: weekends }) },
    { label: 'Net Sales Last 30 Days, 2024 weekends (the year is ignored, the weekend selection is not)', dax: "CALCULATE([Net Sales Last 30 Days], 'Date'[Year] = 2024, 'Date'[Is Weekend] = TRUE())", expected: netOn(windowFrom, latest, { day: weekends }) },
    { label: 'Net Sales Last 30 Days, Electronics Mondays', dax: "CALCULATE([Net Sales Last 30 Days], 'Date'[Day of Week] = \"Monday\", Product[Category] = \"Electronics\")", expected: netOn(windowFrom, latest, { day: mondays, category: 'Electronics' }) },
  );
  // A single day, as in a row of a daily trend: it has one weekday, but the weekday is not a selection, so the cumulative range must still count every day.
  const singleDay = "'Date'[Date] = DATE(2025, 6, 17)";
  weekdayFilters.push(
    { label: 'Net Sales YTD on a single day (a Tuesday: every day of the range counts)', dax: `CALCULATE([Net Sales YTD], ${singleDay})`, expected: sumNet('2025-01-01', '2025-06-17') },
    { label: 'Net Sales QTD on a single day', dax: `CALCULATE([Net Sales QTD], ${singleDay})`, expected: sumNet('2025-04-01', '2025-06-17') },
    { label: 'Net Sales MTD on a single day', dax: `CALCULATE([Net Sales MTD], ${singleDay})`, expected: sumNet('2025-06-01', '2025-06-17') },
    { label: 'Net Sales PY on a single day (the same date one year earlier)', dax: `CALCULATE([Net Sales PY], ${singleDay})`, expected: sumNet('2024-06-17', '2024-06-17') },
    { label: 'Net Sales Last 30 Days on a single day (the window does not move)', dax: `CALCULATE([Net Sales Last 30 Days], ${singleDay})`, expected: netSeptember2025 },
  );

  const filters = [
    ...slicers,
    { label: 'Net Sales YTD with a direct filter on the order date', dax: underDirect('Net Sales YTD'), expected: ytd2025 },
    { label: 'Net Sales QTD with a direct filter on the order date', dax: underDirect('Net Sales QTD'), expected: sumNet('2025-07-01', '2025-09-30') },
    { label: 'Net Sales MTD with a direct filter on the order date', dax: underDirect('Net Sales MTD'), expected: netSeptember2025 },
    { label: 'Net Sales PY with a direct filter on the order date (no period in the Date table: blank)', dax: underDirect('Net Sales PY'), expected: null },
    { label: 'Net Sales YoY % with a direct filter on the order date (no period in the Date table: blank)', dax: underDirect('Net Sales YoY %'), expected: null },
    { label: 'Net Sales Last 30 Days with a direct filter on the order date', dax: underDirect('Net Sales Last 30 Days'), expected: netSeptember2025 },
    { label: 'Days of Supply with a direct filter on the order date', dax: underDirect('Days of Supply'), expected: daysOfSupply, tolerance: 1e-6 },
    { label: 'Net Sales YTD in June 2025', dax: underMonth('Net Sales YTD'), expected: sumNet('2025-01-01', '2025-06-30') },
    { label: 'Net Sales QTD in June 2025', dax: underMonth('Net Sales QTD'), expected: sumNet('2025-04-01', '2025-06-30') },
    { label: 'Net Sales MTD in June 2025', dax: underMonth('Net Sales MTD'), expected: sumNet('2025-06-01', '2025-06-30') },
    { label: 'Net Sales PY in June 2025', dax: underMonth('Net Sales PY'), expected: sumNet('2024-06-01', '2024-06-30') },
    ...weekdayFilters,
    { label: 'Units on Hand in 2024 (the last snapshot of the year)', dax: "CALCULATE([Units on Hand], 'Date'[Year] = 2024)", expected: onHandAt('2024-12-31') },
    { label: 'Units on Hand in June 2025 (the snapshot of 30 June)', dax: underMonth('Units on Hand'), expected: onHandAt('2025-06-30') },
    { label: 'Products Below Reorder Point with Below Reorder Point = False (blank)', dax: "CALCULATE([Products Below Reorder Point], 'Inventory Snapshot'[Below Reorder Point] = FALSE())", expected: null },
    { label: 'Units Received by Receipt Date (all dates)', dax: '[Units Received by Receipt Date]', expected: totals.unitsReceived },
    { label: 'Units Received by Receipt Date in 2024', dax: "CALCULATE([Units Received by Receipt Date], 'Date'[Year] = 2024)", expected: receivedIn('2024-01-01', '2024-12-31') },
    { label: 'Units Received in 2024 (by the date the purchase order was placed)', dax: "CALCULATE([Units Received], 'Date'[Year] = 2024)", expected: placedIn('2024-01-01', '2024-12-31') },
  ];
  const checks = {
    rowCounts: Object.fromEntries(tables.map((table) => [table.name, table.rows.length])),
    measures: tables.flatMap((table) => (table.measures ?? []).map((measure) => measure.name)),
    // Measures that return a date, and the filter under which a measure is evaluated because it is blank without a period (a prior year needs a complete earlier year).
    dateMeasures: ['Latest Sales Date', 'Next Expected Delivery Date'],
    contexts: { 'Net Sales PY': "'Date'[Year] = 2024", 'Net Sales YoY %': "'Date'[Year] = 2024" },
    plausible: {
      'Gross Margin %': [0.2, 0.6], 'Discount %': [0, 0.3], 'Return Rate': [0, 0.2], 'On-Time Delivery %': [0.4, 1], 'Net Sales YoY %': [-0.5, 1.5], 'Days of Supply': [1, 2000],
      'Average Order Value': [50, 1000], 'Average Lead Time Days': [5, 120],
    },
    reconcile: [
      { label: 'Net Sales', dax: '[Net Sales]', expected: totals.netAmount },
      { label: 'Gross Sales', dax: '[Gross Sales]', expected: totals.grossAmount },
      { label: 'Discounts', dax: '[Discounts]', expected: totals.discountAmount },
      { label: 'Cost of Goods Sold', dax: '[Cost of Goods Sold]', expected: totals.costAmount },
      { label: 'Gross Margin', dax: '[Gross Margin]', expected: margin },
      { label: 'Gross Margin %', dax: '[Gross Margin %]', expected: margin / totals.netAmount, tolerance: 1e-9 },
      { label: 'Units Sold', dax: '[Units Sold]', expected: totals.units },
      { label: 'Orders', dax: '[Orders]', expected: totals.orders },
      { label: 'Active Customers', dax: '[Active Customers]', expected: totals.customersWithOrders },
      { label: 'Average Order Value', dax: '[Average Order Value]', expected: totals.netAmount / totals.orders, tolerance: 1e-4 },
      { label: 'Discount %', dax: '[Discount %]', expected: totals.discountAmount / totals.grossAmount, tolerance: 1e-9 },
      { label: 'Returned Units', dax: '[Returned Units]', expected: totals.returnedUnits },
      { label: 'Return Rate', dax: '[Return Rate]', expected: totals.returnedUnits / totals.units, tolerance: 1e-9 },
      { label: 'Net Sales 2024', dax: "CALCULATE([Net Sales], 'Date'[Year] = 2024)", expected: totals.netAmount2024 },
      { label: 'Net Sales YTD (all dates, so 2025 to date)', dax: '[Net Sales YTD]', expected: ytd2025 },
      { label: 'Net Sales Last 30 Days (September 2025)', dax: '[Net Sales Last 30 Days]', expected: netSeptember2025 },
      { label: 'Net Sales by Ship Date (all dates)', dax: '[Net Sales by Ship Date]', expected: totals.netAmount },
      { label: 'Net Sales YoY % in 2024', dax: "CALCULATE([Net Sales YoY %], 'Date'[Year] = 2024)", expected: net2024 / net2023 - 1, tolerance: 1e-9 },
      { label: 'Net Sales YoY % in 2025 (like for like to 30 September)', dax: "CALCULATE([Net Sales YoY %], 'Date'[Year] = 2025)", expected: ytd2025 / ytd2024 - 1, tolerance: 1e-9 },
      { label: 'Units on Hand at the latest snapshot', dax: '[Units on Hand]', expected: totals.inventoryUnitsOnHandLatest },
      { label: 'Units on Order at the latest snapshot', dax: '[Units on Order]', expected: totals.inventoryUnitsOnOrderLatest },
      { label: 'Inventory Value at the latest snapshot', dax: '[Inventory Value]', expected: totals.inventoryValueLatest },
      { label: 'Days of Supply (90 days to 30 September 2025)', dax: '[Days of Supply]', expected: daysOfSupply, tolerance: 1e-6 },
      { label: 'Products Below Reorder Point', dax: '[Products Below Reorder Point]', expected: totals.productsBelowReorderPointLatest },
      { label: 'Purchase Spend', dax: '[Purchase Spend]', expected: totals.purchaseSpend },
      { label: 'Units Ordered', dax: '[Units Ordered]', expected: totals.unitsOrdered },
      { label: 'Units Received', dax: '[Units Received]', expected: totals.unitsReceived },
      { label: 'Open Units', dax: '[Open Units]', expected: totals.openUnits },
      { label: 'Open Purchase Orders', dax: '[Open Purchase Orders]', expected: purchasing['Open Purchase Orders'](orders) },
      { label: 'Next Expected Delivery Date', dax: '[Next Expected Delivery Date]', expected: purchasing['Next Expected Delivery Date'](orders) },
      { label: 'Purchase Order Count', dax: '[Purchase Order Count]', expected: totals.purchaseOrders },
      { label: 'On-Time PO Lines', dax: '[On-Time PO Lines]', expected: totals.onTimeLines },
      { label: 'Late PO Lines', dax: '[Late PO Lines]', expected: totals.lateLines },
      { label: 'On-Time Delivery %', dax: '[On-Time Delivery %]', expected: totals.onTimeLines / (totals.onTimeLines + totals.lateLines), tolerance: 1e-9 },
      { label: 'Average Lead Time Days', dax: '[Average Lead Time Days]', expected: averageLeadTime, tolerance: 1e-6 },
    ],
    // How the measures behave under a slicer or a direct filter, against the rows (null = blank).
    filters,
    knownDifferences: [],
  };
  return { spec, checks };
}
