// "Aurora Retail - Generic": the semantic model as an analyst's work grows it. It refreshes, it answers DAX queries and every measure returns a value, but it is not prepared
// for AI: cryptic and mixed names, a wide denormalised sales table, a snowflaked product dimension, a bidirectional and a many-to-many relationship, an unused inactive one, an
// unmarked calendar, numbers and dates stored as text, codes without labels, few and flawed measures, no descriptions, no synonyms and nothing in Prep data for AI.
// The data is the same as in the AI ready model, so the totals of both are identical (the measures that are wrong on purpose are listed in `knownDifferences`).
export const GENERIC_NAME = 'Aurora Retail - Generic';
export const GENERIC_KEY = 'generic';

const STATUS_CODE = { Received: 1, Open: 2, Cancelled: 3 };
const yesNo = (flag) => (flag === true ? 'Y' : flag === false ? 'N' : '');
const dayMonthYear = (iso) => (iso ? iso.split('-').reverse().join('/') : '');

export function buildGeneric(data) {
  const t = data.tables;
  const subcategories = [];
  const categories = [];
  for (const product of t.products) {
    if (!categories.includes(product.category)) categories.push(product.category);
    if (!subcategories.some((entry) => entry.name === product.subcategory)) subcategories.push({ name: product.subcategory, category: product.category });
  }
  const subcategoryId = new Map(subcategories.map((entry, index) => [entry.name, index + 1]));
  const categoryId = new Map(categories.map((name, index) => [name, index + 1]));

  const col = (name, type, value, extra = {}) => ({ name, type, value, ...extra });
  const tables = [
    {
      name: 'Sales', rows: t.sales,
      columns: [
        col('ord_id', 'text', (r) => r.orderNumber), col('ln', 'int', (r) => r.lineNumber), col('OrdDt', 'date', (r) => r.orderDate), col('ShpDt', 'date', (r) => r.shipDate),
        col('cust_id', 'int', (r) => r.customerKey), col('CustName', 'text', (r) => r.customerName), col('prod_id', 'int', (r) => r.productKey), col('prod_nm', 'text', (r) => r.productName),
        col('Category', 'text', (r) => r.category), col('store_id', 'int', (r) => r.storeKey), col('store_typ', 'text', (r) => r.storeType), col('Region', 'text', (r) => r.region),
        col('Chnl', 'text', (r) => r.channel), col('Qty', 'int', (r) => r.quantity), col('UnitPrice', 'number', (r) => r.unitPrice), col('Disc', 'int', (r) => r.discountPercent),
        col('Amt', 'number', (r) => r.netAmount), col('Cost', 'number', (r) => r.costAmount), col('RetQty', 'int', (r) => r.returnedQuantity), col('RowGuid', 'text', (r) => r.rowGuid),
        col('Cmt', 'text', (r) => r.comment), col('Margin', 'number', null, { calculated: 'Sales[Amt] - Sales[Cost]' }),
      ],
      measures: [
        { name: 'Total Sales', expression: 'SUM(Sales[Amt])', format: '#,0.00' },
        { name: 'Revenue', expression: 'SUMX(Sales, Sales[Amt])' },
        { name: 'Profit', expression: 'SUMX(Sales, Sales[Amt] - Sales[Cost])' },
        { name: 'Margin %', expression: 'AVERAGEX(Sales, (Sales[Amt] - Sales[Cost]) / Sales[Amt])' },
        { name: 'Avg Order Value', expression: 'AVERAGE(Sales[Amt])' },
        { name: 'Orders', expression: 'DISTINCTCOUNT(Sales[ord_id])', format: '#,0' },
        { name: 'Customers', expression: 'DISTINCTCOUNT(Sales[cust_id])', format: '0' },
        { name: 'Sales LY', expression: 'CALCULATE([Total Sales], SAMEPERIODLASTYEAR(Calendar[Date]))', format: '#,0.00' },
        { name: 'Growth %', expression: 'IFERROR(([Total Sales] - [Sales LY]) / [Sales LY], 0)' },
        { name: 'Sales 2024', expression: 'CALCULATE([Total Sales], Calendar[Year] = 2024)', format: '#,0' },
        { name: 'Big Orders', expression: 'CALCULATE(COUNTROWS(Sales), FILTER(Sales, Sales[Amt] > 500))' },
        { name: 'YTD Sales', expression: 'TOTALYTD([Total Sales], Calendar[Date])' },
      ],
    },
    {
      name: 'Cust', rows: t.customers,
      columns: [
        col('cust_id', 'int', (r) => r.key), col('cust_nm', 'text', (r) => r.name), col('Seg', 'text', (r) => r.segment), col('Ctry', 'text', (r) => r.country), col('Reg', 'text', (r) => r.region),
        col('City', 'text', (r) => r.city), col('Loyalty Tier', 'text', (r) => r.loyaltyTier), col('First Purchase Date', 'date', (r) => r.firstPurchaseDate),
        col('FullLabel', 'text', null, { calculated: 'Cust[cust_nm] & " - " & Cust[Ctry]' }),
      ],
    },
    {
      name: 'Prod', rows: t.products,
      columns: [
        col('prod_id', 'int', (r) => r.key), col('prod_nm', 'text', (r) => r.name), col('subcat_id', 'int', (r) => subcategoryId.get(r.subcategory)), col('Brand', 'text', (r) => r.brand),
        col('UnitCost', 'number', (r) => r.unitCost), col('ListPrice', 'text', (r) => r.listPrice.toFixed(2)), col('Launch', 'date', (r) => r.launchDate), col('Active', 'text', (r) => yesNo(r.active)),
        col('supp_id', 'int', (r) => r.supplierKey),
      ],
    },
    {
      name: 'Subcategory', rows: subcategories,
      columns: [col('subcat_id', 'int', (r) => subcategoryId.get(r.name)), col('SubCategory', 'text', (r) => r.name), col('cat_id', 'int', (r) => categoryId.get(r.category))],
    },
    { name: 'Category', rows: categories, columns: [col('cat_id', 'int', (r) => categoryId.get(r)), col('Category', 'text', (r) => r)] },
    {
      name: 'dim_store', rows: t.stores,
      columns: [
        col('store_id', 'int', (r) => r.key), col('store_nm', 'text', (r) => r.name), col('store_typ', 'text', (r) => r.type), col('Country', 'text', (r) => r.country),
        col('Region', 'text', (r) => r.region), col('open_dt', 'date', (r) => r.openDate),
      ],
    },
    {
      name: 'Calendar', rows: t.calendar,
      columns: [
        col('Date', 'date', (r) => r.date), col('Year', 'int', (r) => r.year), col('MonthNo', 'int', (r) => r.monthNumber), col('Month', 'text', (r) => r.monthName), col('Qtr', 'text', (r) => r.quarter),
        col('YearMonth', 'text', (r) => r.yearMonth), col('DayName', 'text', (r) => r.dayOfWeek),
      ],
    },
    {
      name: 'PO', rows: t.purchaseOrders,
      columns: [
        col('po_id', 'text', (r) => r.poNumber), col('po_ln', 'int', (r) => r.lineNumber), col('PODt', 'date', (r) => r.poDate), col('ExpDt', 'text', (r) => dayMonthYear(r.expectedDate)),
        col('RcvDt', 'date', (r) => r.receivedDate), col('supp_id', 'int', (r) => r.supplierKey), col('prod_id', 'int', (r) => r.productKey), col('wh_id', 'int', (r) => r.warehouseKey),
        col('QtyOrd', 'int', (r) => r.quantityOrdered), col('QtyRcv', 'int', (r) => r.quantityReceived), col('UnitCost', 'number', (r) => r.unitCost), col('Amt', 'number', (r) => r.lineAmount),
        col('Sts', 'int', (r) => STATUS_CODE[r.status]), col('OT', 'text', (r) => yesNo(r.onTime)),
      ],
      measures: [
        { name: 'Measure 1', expression: 'SUM(PO[QtyOrd])' },
        { name: 'On Time %', expression: 'COUNTROWS(FILTER(PO, PO[OT] = "Y")) / COUNTROWS(FILTER(PO, PO[OT] = "Y" || PO[OT] = "N"))' },
      ],
    },
    {
      name: 'Inv', rows: t.inventory,
      columns: [
        col('SnapDt', 'date', (r) => r.snapshotDate), col('prod_id', 'int', (r) => r.productKey), col('wh_id', 'int', (r) => r.warehouseKey), col('OnHand', 'int', (r) => r.unitsOnHand),
        col('OnOrder', 'int', (r) => r.unitsOnOrder), col('ROP', 'int', (r) => r.reorderPoint), col('UnitCost', 'number', (r) => r.unitCost),
      ],
      measures: [{ name: 'Stock', expression: 'SUM(Inv[OnHand])' }],
    },
    {
      name: 'Supplier', rows: t.suppliers,
      columns: [col('supp_id', 'int', (r) => r.key), col('supp_nm', 'text', (r) => r.name), col('Ctry', 'text', (r) => r.country), col('LeadDays', 'int', (r) => r.leadTimeDays), col('Tier', 'int', (r) => r.reliabilitySort)],
    },
    {
      name: 'Warehouse', rows: t.warehouses,
      columns: [col('wh_id', 'int', (r) => r.key), col('wh_nm', 'text', (r) => r.name), col('Country', 'text', (r) => r.country), col('Region', 'text', (r) => r.region)],
    },
  ];

  const relationships = [
    { from: ['Sales', 'cust_id'], to: ['Cust', 'cust_id'], bothDirections: true },
    { from: ['Sales', 'prod_id'], to: ['Prod', 'prod_id'] },
    { from: ['Prod', 'subcat_id'], to: ['Subcategory', 'subcat_id'] },
    { from: ['Subcategory', 'cat_id'], to: ['Category', 'cat_id'] },
    { from: ['Sales', 'store_id'], to: ['dim_store', 'store_id'] },
    { from: ['Sales', 'OrdDt'], to: ['Calendar', 'Date'] },
    { from: ['Sales', 'ShpDt'], to: ['Calendar', 'Date'], active: false },
    { from: ['PO', 'prod_id'], to: ['Prod', 'prod_id'] },
    { from: ['PO', 'supp_id'], to: ['Supplier', 'supp_id'] },
    { from: ['PO', 'wh_id'], to: ['Warehouse', 'wh_id'] },
    { from: ['PO', 'PODt'], to: ['Calendar', 'Date'] },
    { from: ['Inv', 'prod_id'], to: ['Prod', 'prod_id'] },
    { from: ['Inv', 'wh_id'], to: ['Warehouse', 'wh_id'] },
    { from: ['Inv', 'SnapDt'], to: ['Calendar', 'Date'] },
    { from: ['Sales', 'Region'], to: ['Warehouse', 'Region'], manyToMany: true },
  ];

  const spec = { key: GENERIC_KEY, name: GENERIC_NAME, qnaEnabled: true, discourageImplicitMeasures: false, tables, relationships };
  const totals = data.totals;
  const latest = 'DATE(2025, 9, 30)';
  const checks = {
    rowCounts: Object.fromEntries(tables.map((table) => [table.name, table.rows.length])),
    measures: tables.flatMap((table) => (table.measures ?? []).map((measure) => measure.name)),
    reconcile: [
      { label: 'Net sales', dax: 'SUM(Sales[Amt])', expected: totals.netAmount },
      { label: 'Total Sales', dax: '[Total Sales]', expected: totals.netAmount },
      { label: 'Revenue', dax: '[Revenue]', expected: totals.netAmount },
      { label: 'Units sold', dax: 'SUM(Sales[Qty])', expected: totals.units },
      { label: 'Cost of goods sold', dax: 'SUM(Sales[Cost])', expected: totals.costAmount },
      { label: 'Orders', dax: '[Orders]', expected: totals.orders },
      { label: 'Customers with orders', dax: '[Customers]', expected: totals.customersWithOrders },
      { label: 'Returned units', dax: 'SUM(Sales[RetQty])', expected: totals.returnedUnits },
      { label: 'Net sales 2024', dax: '[Sales 2024]', expected: totals.netAmount2024 },
      { label: 'Units on hand at the latest snapshot', dax: `CALCULATE(SUM(Inv[OnHand]), Inv[SnapDt] = ${latest})`, expected: totals.inventoryUnitsOnHandLatest },
      { label: 'Units on order at the latest snapshot', dax: `CALCULATE(SUM(Inv[OnOrder]), Inv[SnapDt] = ${latest})`, expected: totals.inventoryUnitsOnOrderLatest },
      { label: 'Purchase order lines', dax: 'COUNTROWS(PO)', expected: totals.purchaseOrderLines },
      { label: 'Purchase orders', dax: 'DISTINCTCOUNT(PO[po_id])', expected: totals.purchaseOrders },
      { label: 'Purchase spend (not cancelled)', dax: 'CALCULATE(SUM(PO[Amt]), PO[Sts] <> 3)', expected: totals.purchaseSpend },
      { label: 'Units ordered (not cancelled)', dax: 'CALCULATE(SUM(PO[QtyOrd]), PO[Sts] <> 3)', expected: totals.unitsOrdered },
      { label: 'Units received', dax: 'SUM(PO[QtyRcv])', expected: totals.unitsReceived },
      { label: 'Open units', dax: 'CALCULATE(SUM(PO[QtyOrd]), PO[Sts] = 2)', expected: totals.openUnits },
      { label: 'Late purchase order lines', dax: 'CALCULATE(COUNTROWS(PO), PO[OT] = "N")', expected: totals.lateLines },
      { label: 'On-time purchase order lines', dax: 'CALCULATE(COUNTROWS(PO), PO[OT] = "Y")', expected: totals.onTimeLines },
    ],
    // Measures that do not answer the business question they are named for, on purpose.
    knownDifferences: [
      { measure: 'Avg Order Value', why: 'averages the order lines, not the orders', truth: totals.netAmount / totals.orders },
      { measure: 'Margin %', why: 'averages the margin of every line instead of dividing the totals' },
      { measure: 'Stock', why: 'adds the month-end snapshots over time, so it is not the stock at a date', truth: totals.inventoryUnitsOnHandLatest },
      { measure: 'Growth %', why: 'IFERROR turns a missing prior year into 0 and the prior year of an incomplete year is a full year' },
    ],
  };
  return { spec, checks };
}
