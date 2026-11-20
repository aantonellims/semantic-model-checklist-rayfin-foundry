// "Aurora Retail - AI Ready": the same data as the generic model, built with best practices and prepared for AI with the Copilot tooling experience (Prep data for AI): a star schema with
// a marked date table, business names, a description on every table, column and measure, explicit documented measures, correct summarization, row labels and sort columns, an AI data schema
// with synonyms, AI instructions and example prompts. Everything is stored in the definition (TMDL and the Copilot/ parts).
export const AI_READY_NAME = 'Aurora Retail - AI Ready';
export const AI_READY_KEY = 'ai-ready';

const MODEL_DESCRIPTION = 'Sales and supply chain of Aurora Retail, a fictional omnichannel retailer (USD, calendar years, data from 2023-01-01 to 2025-09-30). Answers questions about sales, margin, customers, returns, '
  + 'inventory and supplier purchase orders by date, product, store, channel, customer and warehouse. Synthetic data: no row-level security and no personal data beyond made-up customer names. '
  + 'Out of scope: forecasts, payroll, marketing spend and web traffic.';

const INSTRUCTIONS = `Scope: Aurora Retail, a fictional omnichannel retailer (USD). Users are sales, merchandising, supply chain and finance analysts. Answer questions on sales, margin, customers, returns, inventory and supplier purchasing. Out of scope: forecasts, payroll, marketing spend, web traffic. The model has no row-level security and no personal data beyond made-up customer names.

Terms: AOV = [Average Order Value]. OTD = [On-Time Delivery %]. DOH or days on hand = [Days of Supply]. SKU = Product[Product SKU]. PO = purchase order. COGS = [Cost of Goods Sold]. Stock or inventory = [Units on Hand]. YTD = year to date. Countries are stored as full names: US = United States, UK = United Kingdom.

Time: fiscal year = calendar year. Peak season = November and December. The data runs from 2023-01-01 to 2025-09-30, so 2025 is incomplete. Anchor every relative period ("last N days", "recent", "so far this year") on [Latest Sales Date], never on today. When no period is given, use the last 30 days up to [Latest Sales Date] ([Net Sales Last 30 Days] for sales); stock questions use the latest snapshot and need no period. YTD = [Net Sales YTD]. Growth versus last year = [Net Sales YoY %], which compares like for like up to the latest date.

Measures: revenue, sales and turnover = [Net Sales] (after discounts, before returns); sales at list price = [Gross Sales]; profit amount = [Gross Margin]; margin or profit % = [Gross Margin %]; stock = [Units on Hand], a month-end snapshot that must never be summed over months; late deliveries = [Late PO Lines] and [On-Time Delivery %]; supplier spend = [Purchase Spend]; lead time = [Average Lead Time Days]. Never calculate sales or cost from Unit Price, Unit Cost or List Price.

Dates: sales use Order Date; use [Net Sales by Ship Date] only for shipments. Purchasing uses PO Date; Expected Date and Received Date are for delivery questions and are not related to the Date table. Inventory uses Snapshot Date (month-end).

Defaults: group sales by Year Month or Category, inventory by Warehouse Name, purchasing by Supplier Name. Rankings are top 10, descending. Channel means Store[Sales Channel] (Online or In-Store).

Last N days pattern:
DEFINE VAR _Latest = [Latest Sales Date]
EVALUATE ROW("Net Sales Last N Days", CALCULATE([Net Sales], DATESINPERIOD('Date'[Date], _Latest, -N, DAY)))`;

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
      description: 'Calendar, one row per day, 2023-01-01 to 2025-12-31 (sales end 2025-09-30). Group or filter any fact by year, quarter, month, week or weekday. Related by Order Date, Snapshot Date and PO Date; Ship Date is inactive.',
      columns: [
        c('Date', 'date', (r) => r.date, 'Calendar date at day grain; the key of the Date table, marked as the date table. Use it for date filters, trends and time intelligence.', { key: true }),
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
        c('City', 'text', (r) => r.city, 'City of the customer.', { synonyms: ['customer city'] }),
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
        c('List Price', 'decimal', (r) => r.listPrice, 'Current list price of one unit in USD, before discounts. Not revenue: use Net Sales for revenue.', { summarize: 'none', format: MONEY_CENTS, synonyms: ['catalogue price'] }),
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
        c('Country', 'text', (r) => r.country, 'Country of the warehouse.', { synonyms: ['warehouse country'] }),
        c('Region', 'text', (r) => r.region, 'Sales region of the warehouse: North America, Europe or Asia Pacific.', { synonyms: ['warehouse region'] }),
      ],
    },
    {
      name: 'Sales', synonyms: ['sales lines', 'order lines', 'sales transactions'], rows: t.sales,
      description: 'Sales order lines, one row per product on an order. Use for sales, discounts, margin, units, orders, returns and customers by date, product, store, customer or warehouse. Amounts are in USD.',
      columns: [
        c('Order Number', 'text', (r) => r.orderNumber, 'Sales order number, such as SO-100123. An order has one or more lines: count distinct values for the number of orders.', { synonyms: ['order ID', 'sales order'] }),
        c('Order Date', 'date', (r) => r.orderDate, 'Date the order was placed. The default date for sales: the Date table filters Sales by this column.', { synonyms: ['sale date', 'date ordered'] }),
        c('Ship Date', 'date', (r) => r.shipDate, 'Date the order was shipped (the order date for in-store sales). For sales by shipment date use Net Sales by Ship Date.', { synonyms: ['shipment date', 'dispatch date'] }),
        keyOf('Customer Key', 'customerKey', 'Key that joins to Customer. Technical: do not use.'),
        keyOf('Product Key', 'productKey', 'Key that joins to Product. Technical: do not use.'),
        keyOf('Store Key', 'storeKey', 'Key that joins to Store. Technical: do not use.'),
        keyOf('Warehouse Key', 'warehouseKey', 'Key that joins to Warehouse: the warehouse that fulfilled the line. Technical: do not use.'),
        c('Quantity', 'int', (r) => r.quantity, 'Units sold on the line, before returns. Use Units Sold for totals.', { summarize: 'sum', format: COUNT, synonyms: ['line quantity'] }),
        c('Unit Price', 'decimal', (r) => r.unitPrice, 'Price of one unit in USD before discount. A price: never add it up. Use Gross Sales or Net Sales for totals.', { summarize: 'none', format: MONEY_CENTS }),
        c('Line Discount %', 'decimal', (r) => r.discountRate, 'Discount given on the line as a fraction of its gross amount (0.10 = 10%). Not additive: use the Discount % measure for an overall rate.', { summarize: 'none', format: '0%' }),
        c('Gross Amount', 'decimal', (r) => r.grossAmount, 'Quantity times Unit Price in USD, before discount. Use Gross Sales for totals.', { summarize: 'sum', format: MONEY_CENTS }),
        c('Discount Amount', 'decimal', (r) => r.discountAmount, 'Discount of the line in USD. Gross Amount minus Discount Amount is Net Amount. Use Discounts for totals.', { summarize: 'sum', format: MONEY_CENTS }),
        c('Net Amount', 'decimal', (r) => r.netAmount, 'Revenue of the line in USD after discount, before returns. Use Net Sales for totals.', { summarize: 'sum', format: MONEY_CENTS }),
        c('Cost Amount', 'decimal', (r) => r.costAmount, 'Cost of goods sold of the line in USD: Quantity times the standard unit cost. Use Cost of Goods Sold for totals.', { summarize: 'sum', format: MONEY_CENTS }),
        c('Returned Quantity', 'int', (r) => r.returnedQuantity, 'Units of the line that the customer returned. Use Returned Units and Return Rate for totals.', { summarize: 'sum', format: COUNT }),
      ],
      measures: [
        { name: 'Gross Sales', expression: 'SUM(Sales[Gross Amount])', format: MONEY, folder: 'Sales', synonyms: ['gross revenue', 'sales before discount', 'list price sales'],
          description: 'Sales value in USD before discounts (units times unit price). Use for revenue at list price; Net Sales is the revenue after discounts.' },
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
          description: 'Units that customers returned, as recorded on the order lines. For the share of units sold use Return Rate.' },
        { name: 'Return Rate', expression: 'DIVIDE([Returned Units], [Units Sold])', format: PERCENT, folder: 'Sales', synonyms: ['return %', 'return percentage', 'returns rate'],
          description: 'Returned Units as a share of Units Sold (0 to 1, shown as %). Use for return and refund rate questions.' },
        { name: 'Latest Sales Date', expression: 'CALCULATE(MAX(Sales[Order Date]), REMOVEFILTERS())', format: 'yyyy-MM-dd', folder: 'Sales\\Time Intelligence', synonyms: ['last sale date', 'data as of', 'most recent order date'],
          description: 'Most recent order date in the data (2025-09-30 at the last refresh), whatever the filters. The anchor for relative periods: use it instead of today.' },
        { name: 'Net Sales YTD', format: MONEY, folder: 'Sales\\Time Intelligence', synonyms: ['revenue YTD', 'sales year to date', 'YTD sales'],
          description: 'Net Sales from 1 January of the year up to the last selected date, cut at the latest data date (calendar year). Year to date, not the full year: see Net Sales.',
          expression: `
VAR _LatestDate = [Latest Sales Date]
RETURN
    CALCULATE(TOTALYTD([Net Sales], 'Date'[Date]), KEEPFILTERS('Date'[Date] <= _LatestDate))` },
        { name: 'Net Sales QTD', format: MONEY, folder: 'Sales\\Time Intelligence', synonyms: ['sales quarter to date', 'QTD sales'],
          description: 'Net Sales from the start of the calendar quarter up to the last selected date, cut at the latest data date. Quarter to date, not the full quarter.',
          expression: `
VAR _LatestDate = [Latest Sales Date]
RETURN
    CALCULATE(TOTALQTD([Net Sales], 'Date'[Date]), KEEPFILTERS('Date'[Date] <= _LatestDate))` },
        { name: 'Net Sales MTD', format: MONEY, folder: 'Sales\\Time Intelligence', synonyms: ['sales month to date', 'MTD sales'],
          description: 'Net Sales from the start of the month up to the last selected date, cut at the latest data date. Month to date, not the full month.',
          expression: `
VAR _LatestDate = [Latest Sales Date]
RETURN
    CALCULATE(TOTALMTD([Net Sales], 'Date'[Date]), KEEPFILTERS('Date'[Date] <= _LatestDate))` },
        { name: 'Net Sales PY', format: MONEY, folder: 'Sales\\Time Intelligence', synonyms: ['last year sales', 'prior year sales', 'sales same period last year'],
          description: 'Net Sales of the same period one year earlier, cut at the latest data date so that an incomplete current period is compared like for like. Blank when the earlier period starts before the data does.',
          expression: `
VAR _LatestDate = [Latest Sales Date]
VAR _FirstDate = CALCULATE(MIN('Date'[Date]), REMOVEFILTERS('Date'))
VAR _PeriodStart = MIN('Date'[Date])
RETURN
    IF(
        EDATE(_PeriodStart, -12) >= _FirstDate,
        CALCULATE(
            CALCULATE([Net Sales], SAMEPERIODLASTYEAR('Date'[Date])),
            KEEPFILTERS('Date'[Date] <= _LatestDate)
        )
    )` },
        { name: 'Net Sales YoY %', format: PERCENT, folder: 'Sales\\Time Intelligence', synonyms: ['YoY growth', 'year over year growth', 'sales growth', 'growth %'],
          description: 'Growth of Net Sales against the same period last year, as a share of Net Sales PY (0.1 = 10%). Blank when there is no complete prior-year period, for example in 2023 or over all years together.',
          expression: `
VAR _Current = [Net Sales]
VAR _Previous = [Net Sales PY]
RETURN
    DIVIDE(_Current - _Previous, _Previous)` },
        { name: 'Net Sales Last 30 Days', format: MONEY, folder: 'Sales\\Time Intelligence', synonyms: ['last 30 days sales', 'revenue last 30 days', 'recent sales'],
          description: 'Net Sales of the 30 days that end on Latest Sales Date: a rolling window anchored on the data, not on today, that ignores other date selections. The default period when none is given.',
          expression: `
VAR _WindowDays = 30
RETURN
    CALCULATE([Net Sales], DATESINPERIOD('Date'[Date], [Latest Sales Date], -_WindowDays, DAY))` },
        { name: 'Net Sales by Ship Date', expression: 'CALCULATE([Net Sales], USERELATIONSHIP(Sales[Ship Date], \'Date\'[Date]))', format: MONEY, folder: 'Sales\\Time Intelligence', synonyms: ['sales by shipment date', 'shipped sales'],
          description: 'Net Sales assigned to the Ship Date instead of the Order Date, through the inactive relationship. Use only for questions about shipments.' },
      ],
    },
    {
      name: 'Inventory Snapshot', synonyms: ['stock snapshots', 'month-end stock'], rows: t.inventory,
      description: 'Month-end inventory snapshot, one row per product, warehouse and month-end date. Quantities are not additive over dates: use the inventory measures instead of summing the columns over time.',
      columns: [
        c('Snapshot Date', 'date', (r) => r.snapshotDate, 'Last day of a month on which the stock was counted; the latest is 2025-09-30. The Date table filters this table by this column.', { synonyms: ['stock date', 'inventory date'] }),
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
          description: 'Units ordered from suppliers and not yet received at the last snapshot of the selected dates. Differs from Open Units, which sums purchase order lines by PO Date.',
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
    CALCULATE([Units Sold], REMOVEFILTERS('Date'), DATESINPERIOD('Date'[Date], _SnapshotDate, -_WindowDays, DAY))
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
        'Inventory Snapshot'[Below Reorder Point] = TRUE()
    )` },
      ],
    },
    {
      name: 'Purchase Orders', synonyms: ['POs', 'procurement', 'purchasing'], rows: t.purchaseOrders,
      description: 'Supplier purchase order lines, one row per product on a purchase order. Use for spend, units ordered and received, open orders, lead time and on-time delivery by supplier, product, warehouse or PO Date.',
      columns: [
        c('PO Number', 'text', (r) => r.poNumber, 'Purchase order number, such as PO-200123. A purchase order has one or more lines: count distinct values for the number of purchase orders.', { synonyms: ['purchase order number'] }),
        c('PO Date', 'date', (r) => r.poDate, 'Date the purchase order was placed. The default date for purchasing: the Date table filters Purchase Orders by this column.', { synonyms: ['purchase date', 'order placed date'] }),
        c('Expected Date', 'date', (r) => r.expectedDate, 'Delivery date promised by the supplier. Compare with Received Date to judge lateness. Not related to the Date table.', { synonyms: ['promised date', 'due date'] }),
        c('Received Date', 'date', (r) => r.receivedDate, 'Date the goods were received; empty while the line is open and for cancelled lines. Not related to the Date table.', { synonyms: ['goods receipt date'] }),
        keyOf('Supplier Key', 'supplierKey', 'Key that joins to Supplier. Technical: do not use.'),
        keyOf('Product Key', 'productKey', 'Key that joins to Product. Technical: do not use.'),
        keyOf('Warehouse Key', 'warehouseKey', 'Key that joins to Warehouse: the warehouse that receives the goods. Technical: do not use.'),
        c('Quantity Ordered', 'int', (r) => r.quantityOrdered, 'Units ordered on the line, cancelled lines included. Use Units Ordered for totals.', { summarize: 'sum', format: COUNT }),
        c('Quantity Received', 'int', (r) => r.quantityReceived, 'Units received so far; less than Quantity Ordered for a short delivery. Use Units Received for totals.', { summarize: 'sum', format: COUNT }),
        c('Unit Cost', 'decimal', (r) => r.unitCost, 'Price of one unit in USD agreed on the purchase order line. A price: never add it up. Use Purchase Spend for totals.', { summarize: 'none', format: MONEY_CENTS }),
        c('Line Amount', 'decimal', (r) => r.lineAmount, 'Quantity Ordered times Unit Cost in USD. Cancelled lines are left out by the Purchase Spend measure.', { summarize: 'sum', format: MONEY_CENTS }),
        c('Status', 'text', (r) => r.status, 'State of the line: Received, Open (not received yet) or Cancelled.', { synonyms: ['PO status', 'order status'] }),
        c('Delivery Status', 'text', (r) => r.deliveryStatus, 'On Time or Late (received after, or still open after, the Expected Date), Not Yet Due (open and due later) or Cancelled.', { synonyms: ['delivery timeliness', 'lateness'] }),
        c('Lead Time Days', 'int', (r) => r.leadTimeDays, 'Days from PO Date to Received Date; empty until received. Use Average Lead Time Days for the average.', { summarize: 'none', format: '0', synonyms: ['lead time'] }),
      ],
      measures: [
        { name: 'Purchase Spend', expression: `CALCULATE(SUM('Purchase Orders'[Line Amount]), 'Purchase Orders'[Status] <> "Cancelled")`, format: MONEY, folder: 'Purchasing', synonyms: ['procurement spend', 'PO value', 'buying spend', 'purchases'],
          description: 'Value in USD of the purchase order lines placed in the period, cancelled lines excluded (units ordered times unit cost). Supplier spend, not sales.' },
        { name: 'Units Ordered', expression: `CALCULATE(SUM('Purchase Orders'[Quantity Ordered]), 'Purchase Orders'[Status] <> "Cancelled")`, format: COUNT, folder: 'Purchasing', synonyms: ['quantity ordered', 'ordered units'],
          description: 'Units on the purchase order lines placed in the period, cancelled lines excluded. Compare with Units Received.' },
        { name: 'Units Received', expression: "SUM('Purchase Orders'[Quantity Received])", format: COUNT, folder: 'Purchasing', synonyms: ['received units', 'quantity received'],
          description: 'Units received against the purchase order lines placed in the period (by PO Date, not by Received Date).' },
        { name: 'Open Units', expression: `CALCULATE(SUM('Purchase Orders'[Quantity Ordered]), 'Purchase Orders'[Status] = "Open")`, format: COUNT, folder: 'Purchasing', synonyms: ['open PO units', 'outstanding units', 'backorder units'],
          description: 'Units on purchase order lines that are not received yet (status Open), late lines included. Differs from Units on Order, which is the month-end inventory snapshot.' },
        { name: 'Purchase Order Count', expression: "DISTINCTCOUNT('Purchase Orders'[PO Number])", format: COUNT, folder: 'Purchasing', synonyms: ['number of POs', 'PO count'],
          description: 'Number of distinct purchase orders placed in the period, cancelled ones included. A purchase order can have several lines.' },
        { name: 'On-Time PO Lines', expression: `CALCULATE(COUNTROWS('Purchase Orders'), 'Purchase Orders'[Delivery Status] = "On Time")`, format: COUNT, folder: 'Purchasing', synonyms: ['on-time deliveries', 'on time lines'],
          description: 'Purchase order lines received on or before the Expected Date. Numerator of On-Time Delivery %.' },
        { name: 'Late PO Lines', expression: `CALCULATE(COUNTROWS('Purchase Orders'), 'Purchase Orders'[Delivery Status] = "Late")`, format: COUNT, folder: 'Purchasing', synonyms: ['late deliveries', 'overdue deliveries', 'late POs'],
          description: 'Purchase order lines received after the Expected Date, plus open lines that are already past it. Not yet due lines are not counted.' },
        { name: 'On-Time Delivery %', format: PERCENT, folder: 'Purchasing', synonyms: ['OTD', 'on-time rate', 'supplier on-time %', 'delivery performance'],
          description: 'On-Time PO Lines as a share of on-time plus late lines (0 to 1, shown as %): supplier delivery performance. Lines not yet due and cancelled lines are left out.',
          expression: `
VAR _OnTime = COALESCE([On-Time PO Lines], 0)
VAR _Late = COALESCE([Late PO Lines], 0)
RETURN
    DIVIDE(_OnTime, _OnTime + _Late)` },
        { name: 'Average Lead Time Days', expression: "AVERAGE('Purchase Orders'[Lead Time Days])", format: '0.0', folder: 'Purchasing', synonyms: ['average lead time', 'delivery lead time'],
          description: 'Average days from PO Date to Received Date over the received lines. The agreed lead time of a supplier is Standard Lead Time Days.' },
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
  ];

  const spec = {
    key: AI_READY_KEY, name: AI_READY_NAME, description: MODEL_DESCRIPTION, qnaEnabled: false, discourageImplicitMeasures: true, autoDateTimeOff: true, tables, relationships,
    prep: { instructions: INSTRUCTIONS, examplePrompts: EXAMPLE_PROMPTS, indexingEnabled: true },
  };

  // Independent expectations that the DAX of the model must reproduce.
  const totals = data.totals;
  const sales = t.sales;
  const sumNet = (from, to) => sales.filter((row) => row.orderDate >= from && row.orderDate <= to).reduce((sum, row) => sum + Math.round(row.netAmount * 100), 0) / 100;
  const net2023 = sumNet('2023-01-01', '2023-12-31');
  const net2024 = sumNet('2024-01-01', '2024-12-31');
  const netSeptember2025 = sumNet('2025-09-01', '2025-09-30');
  const ytd2024 = sumNet('2024-01-01', '2024-09-30');
  const ytd2025 = sumNet('2025-01-01', '2025-09-30');
  const unitsLast90 = sales.filter((row) => row.orderDate >= '2025-07-03' && row.orderDate <= '2025-09-30').reduce((sum, row) => sum + row.quantity, 0);
  const received = t.purchaseOrders.filter((row) => row.leadTimeDays !== null);
  const averageLeadTime = received.reduce((sum, row) => sum + row.leadTimeDays, 0) / received.length;
  const margin = totals.netAmount - totals.costAmount;
  const checks = {
    rowCounts: Object.fromEntries(tables.map((table) => [table.name, table.rows.length])),
    measures: tables.flatMap((table) => (table.measures ?? []).map((measure) => measure.name)),
    // Measures that return a date, and the filter under which a measure is evaluated because it is blank without a period (a prior year needs a complete earlier year).
    dateMeasures: ['Latest Sales Date'],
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
      { label: 'Days of Supply (90 days to 30 September 2025)', dax: '[Days of Supply]', expected: totals.inventoryUnitsOnHandLatest / (unitsLast90 / 90), tolerance: 1e-6 },
      { label: 'Products Below Reorder Point', dax: '[Products Below Reorder Point]', expected: totals.productsBelowReorderPointLatest },
      { label: 'Purchase Spend', dax: '[Purchase Spend]', expected: totals.purchaseSpend },
      { label: 'Units Ordered', dax: '[Units Ordered]', expected: totals.unitsOrdered },
      { label: 'Units Received', dax: '[Units Received]', expected: totals.unitsReceived },
      { label: 'Open Units', dax: '[Open Units]', expected: totals.openUnits },
      { label: 'Purchase Order Count', dax: '[Purchase Order Count]', expected: totals.purchaseOrders },
      { label: 'On-Time PO Lines', dax: '[On-Time PO Lines]', expected: totals.onTimeLines },
      { label: 'Late PO Lines', dax: '[Late PO Lines]', expected: totals.lateLines },
      { label: 'On-Time Delivery %', dax: '[On-Time Delivery %]', expected: totals.onTimeLines / (totals.onTimeLines + totals.lateLines), tolerance: 1e-9 },
      { label: 'Average Lead Time Days', dax: '[Average Lead Time Days]', expected: averageLeadTime, tolerance: 1e-6 },
    ],
    knownDifferences: [],
  };
  return { spec, checks };
}
