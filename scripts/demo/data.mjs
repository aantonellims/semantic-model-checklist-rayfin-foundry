// Deterministic synthetic data of the fictional omnichannel retailer "Aurora Retail" (USD): sales order lines, stores and an online channel, a product catalogue,
// customers, month-end inventory snapshots by warehouse and supplier purchase orders. Everything is derived from one seed by a small PRNG, so the same seed always gives
// the same bytes. No real person or company is used: the names are made up from lists. Money is calculated in whole cents, so the totals are exact.
import { createHash } from 'node:crypto';

export const DEFAULT_SEED = 20250937;
export const HISTORY_START = '2023-01-01';
export const LATEST_DATE = '2025-09-30';
export const CALENDAR_END = '2025-12-31';
const CUSTOMER_COUNT = 1200;
const AVERAGE_LINES_PER_ORDER = 1.96;

const DAY_MS = 86_400_000;
export const toDay = (iso) => Math.round(Date.parse(`${iso}T00:00:00Z`) / DAY_MS);
export const fromDay = (day) => new Date(day * DAY_MS).toISOString().slice(0, 10);
const dayParts = (day) => {
  const date = new Date(day * DAY_MS);
  return { year: date.getUTCFullYear(), month: date.getUTCMonth() + 1, dom: date.getUTCDate(), dow: date.getUTCDay() };
};
const pad = (value, width) => String(value).padStart(width, '0');
const dollars = (amount) => amount / 100;

export function createRandom(seed) {
  let state = seed >>> 0;
  const next = () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  const int = (min, max) => min + Math.floor(next() * (max - min + 1));
  const pick = (list) => list[Math.floor(next() * list.length)];
  const chance = (probability) => next() < probability;
  const weighted = (items, weightOf) => {
    let total = 0;
    for (const item of items) total += weightOf(item);
    let at = next() * total;
    for (const item of items) {
      at -= weightOf(item);
      if (at < 0) return item;
    }
    return items[items.length - 1];
  };
  const normal = () => Math.sqrt(-2 * Math.log(Math.max(next(), 1e-12))) * Math.cos(2 * Math.PI * next());
  return { next, int, pick, chance, weighted, normal };
}

// ---------- reference lists ----------
const COUNTRIES = [
  { name: 'United States', region: 'North America', weight: 0.4, cities: ['New York', 'Los Angeles', 'Chicago', 'Houston', 'Atlanta', 'Seattle', 'Denver', 'Boston'] },
  { name: 'Canada', region: 'North America', weight: 0.06, cities: ['Toronto', 'Vancouver', 'Montreal', 'Calgary', 'Ottawa'] },
  { name: 'United Kingdom', region: 'Europe', weight: 0.17, cities: ['London', 'Manchester', 'Birmingham', 'Leeds', 'Glasgow'] },
  { name: 'Germany', region: 'Europe', weight: 0.11, cities: ['Berlin', 'Munich', 'Hamburg', 'Cologne', 'Frankfurt'] },
  { name: 'France', region: 'Europe', weight: 0.14, cities: ['Paris', 'Lyon', 'Marseille', 'Toulouse', 'Nantes'] },
  { name: 'Australia', region: 'Asia Pacific', weight: 0.12, cities: ['Sydney', 'Melbourne', 'Brisbane', 'Perth', 'Adelaide'] },
];
const REGION_OF = new Map(COUNTRIES.map((country) => [country.name, country.region]));

const FIRST_NAMES = ['Adrian', 'Aisha', 'Alba', 'Amara', 'Anders', 'Andre', 'Anika', 'Arjun', 'Beatrix', 'Benno', 'Bianca', 'Callum', 'Camille', 'Carmen', 'Chloe', 'Cormac', 'Dalia', 'Dario', 'Dev', 'Eleni',
  'Elias', 'Emil', 'Esme', 'Farid', 'Freya', 'Gael', 'Greta', 'Hana', 'Hector', 'Ilse', 'Imani', 'Ines', 'Isidro', 'Jonas', 'Joon', 'Kai', 'Kalani', 'Keira', 'Lars', 'Leila', 'Lena', 'Liam', 'Lior', 'Lucia',
  'Magnus', 'Maeve', 'Mateo', 'Mei', 'Mira', 'Nadia', 'Nico', 'Noor', 'Odette', 'Omar', 'Orla', 'Paloma', 'Petra', 'Quinn', 'Rafael', 'Rhea', 'Rosa', 'Ruben', 'Saoirse', 'Selma', 'Soren', 'Talia', 'Thea',
  'Tomas', 'Uma', 'Valentin', 'Vera', 'Wren', 'Xavier', 'Yara', 'Yusuf', 'Zane', 'Zoe'];
const LAST_NAMES = ['Abbott', 'Alvarez', 'Andersen', 'Archer', 'Bailey', 'Bauer', 'Bellamy', 'Brandt', 'Calloway', 'Carvalho', 'Castillo', 'Chandra', 'Clarke', 'Costa', 'Dalgaard', 'Delacroix', 'Doyle',
  'Eriksen', 'Fairbanks', 'Ferrand', 'Fischer', 'Fontaine', 'Garrido', 'Gallagher', 'Haas', 'Hartmann', 'Holloway', 'Ibarra', 'Ishikawa', 'Jansen', 'Kessler', 'Kowalski', 'Lambert', 'Lindqvist', 'Lowe',
  'Marchetti', 'Mercer', 'Moreau', 'Nakamura', 'Navarro', 'Novak', 'Okafor', 'Oliveira', 'Pemberton', 'Petrov', 'Quintero', 'Rasmussen', 'Reyes', 'Rinaldi', 'Rossi', 'Santos', 'Schaefer', 'Sinclair',
  'Sorensen', 'Takahashi', 'Thornton', 'Tran', 'Ulrich', 'Vance', 'Vidal', 'Wagner', 'Whitfield', 'Winter', 'Yamamoto', 'Zielinski', 'Zimmer', 'Ashworth', 'Brennan', 'Dumont', 'Falk', 'Gruber', 'Hale',
  'Keller', 'Larsen', 'Moretti', 'Nolan', 'Ortega', 'Pryce', 'Roux'];

const MONTH_NAMES = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];
const DAY_NAMES = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];

const SEGMENTS = [['Consumer', 0.72], ['Small Business', 0.2], ['Corporate', 0.08]];
const LOYALTY = [['None', 0.45, 1], ['Silver', 0.3, 1.4], ['Gold', 0.18, 2], ['Platinum', 0.07, 3]];

const STORE_LIST = [
  ['Aurora Flagship New York', 'Flagship', 'United States', '2013-04-12'], ['Aurora Flagship Los Angeles', 'Flagship', 'United States', '2015-09-03'],
  ['Aurora Mall Chicago', 'Mall', 'United States', '2016-03-18'], ['Aurora Mall Dallas', 'Mall', 'United States', '2018-10-05'], ['Aurora Mall Atlanta', 'Mall', 'United States', '2019-05-21'],
  ['Aurora Outlet Orlando', 'Outlet', 'United States', '2017-11-10'], ['Aurora Outlet Las Vegas', 'Outlet', 'United States', '2020-02-14'], ['Aurora Mall Toronto', 'Mall', 'Canada', '2017-06-23'],
  ['Aurora Flagship London', 'Flagship', 'United Kingdom', '2014-10-17'], ['Aurora Mall Manchester', 'Mall', 'United Kingdom', '2018-03-02'], ['Aurora Outlet Birmingham', 'Outlet', 'United Kingdom', '2021-08-27'],
  ['Aurora Mall Berlin', 'Mall', 'Germany', '2017-09-15'], ['Aurora Mall Munich', 'Mall', 'Germany', '2024-03-15'], ['Aurora Flagship Paris', 'Flagship', 'France', '2016-05-06'],
  ['Aurora Mall Lyon', 'Mall', 'France', '2023-09-01'], ['Aurora Mall Sydney', 'Mall', 'Australia', '2019-11-08'], ['Aurora Outlet Melbourne', 'Outlet', 'Australia', '2022-04-29'],
  ['Aurora Online United States', 'Online', 'United States', '2019-03-01'], ['Aurora Online Europe', 'Online', 'Germany', '2019-06-01'], ['Aurora Online Asia Pacific', 'Online', 'Australia', '2020-01-15'],
];
const STORE_WEIGHT = { Flagship: 2.2, Mall: 1, Outlet: 0.85 };
const ONLINE_COVERS = { 'Aurora Online United States': ['United States', 'Canada'], 'Aurora Online Europe': ['United Kingdom', 'Germany', 'France'], 'Aurora Online Asia Pacific': ['Australia'] };
const ONLINE_WEIGHT = { 'Aurora Online United States': 0.5, 'Aurora Online Europe': 0.3, 'Aurora Online Asia Pacific': 0.2 };

const WAREHOUSE_LIST = [
  ['Columbus Distribution Center', 'United States'], ['Dallas Fulfilment Center', 'United States'], ['Duisburg Logistics Hub', 'Germany'], ['Sydney Distribution Center', 'Australia'],
];
const REGION_WAREHOUSES = { 'North America': [1, 2], Europe: [3], 'Asia Pacific': [4] };
const WAREHOUSE_PAIRS = [[[1, 3], 0.2], [[1, 4], 0.1], [[2, 3], 0.2], [[2, 4], 0.1], [[1, 2], 0.25], [[3, 4], 0.15]];

const SUPPLIER_LIST = [
  ['Alder & Finch Manufacturing', 'Poland', 21, 'High'], ['Baltic Ridge Supply', 'Poland', 28, 'Medium'], ['Corvid Industrial', 'China', 52, 'Low'], ['Dunmore Textiles', 'Portugal', 35, 'High'],
  ['Elmstead Logistics', 'Netherlands', 18, 'High'], ['Fairhaven Components', 'Vietnam', 49, 'Medium'], ['Granite Bay Goods', 'United States', 14, 'Medium'], ['Harrow Electronics', 'China', 58, 'Low'],
  ['Ironwood Trading', 'Turkey', 33, 'Medium'], ['Juniper Lane Wholesale', 'Canada', 16, 'High'], ['Kestrel Source Co.', 'India', 45, 'Low'], ['Lakeshore Home Products', 'Mexico', 24, 'Medium'],
];
const ON_TIME_PROBABILITY = { High: 0.93, Medium: 0.76, Low: 0.5 };

const BRANDS = ['Aurora Basics', 'Northvale', 'Tidewater', 'Ironleaf', 'Solbright', 'Quillon', 'Marlowe & Finch', 'Cobaltine'];
const VARIANTS = [['Standard', 1], ['Premium', 1.35]];
// Category, subcategories with their product types and a price range, and the suppliers (1-based) that usually make them.
const CATALOG = [
  { category: 'Home & Kitchen', suppliers: [1, 7, 12], returns: 0.025, season: [1, 1, 1, 1, 1, 1, 1, 1, 1.05, 1.1, 1.35, 1.5], subcategories: [
    { name: 'Cookware', price: [28, 95], nouns: ['Frying Pan', 'Saucepan', 'Stock Pot', 'Casserole Dish'] },
    { name: 'Small Appliances', price: [35, 160], nouns: ['Electric Kettle', 'Toaster', 'Blender', 'Coffee Maker'] },
    { name: 'Storage and Organization', price: [12, 55], nouns: ['Storage Bin', 'Pantry Jar Set', 'Shelf Organizer', 'Drawer Divider'] },
  ] },
  { category: 'Electronics', suppliers: [3, 8, 6], returns: 0.04, season: [0.95, 0.9, 0.95, 0.95, 1, 1, 1, 1.05, 1, 1.2, 1.9, 2], subcategories: [
    { name: 'Audio', price: [30, 210], nouns: ['Bluetooth Speaker', 'Wireless Earbuds', 'Soundbar', 'Headphones'] },
    { name: 'Smart Home', price: [25, 190], nouns: ['Smart Plug', 'Security Camera', 'Smart Thermostat', 'Video Doorbell'] },
    { name: 'Chargers and Cables', price: [9, 70], nouns: ['Phone Charger', 'USB-C Cable', 'Power Bank', 'Laptop Stand'] },
  ] },
  { category: 'Apparel', suppliers: [4, 9, 11], returns: 0.07, season: [1.25, 0.95, 0.9, 0.9, 0.85, 0.8, 0.8, 0.9, 1.1, 1.4, 1.6, 1.7], subcategories: [
    { name: 'Outerwear', price: [45, 180], nouns: ['Rain Jacket', 'Fleece Jacket', 'Puffer Vest', 'Windbreaker'] },
    { name: 'Footwear', price: [40, 150], nouns: ['Running Shoes', 'Trail Boots', 'Canvas Sneakers', 'Slip-On Loafers'] },
    { name: 'Hats and Scarves', price: [10, 48], nouns: ['Wool Beanie', 'Knit Scarf', 'Sun Hat', 'Fleece Gloves'] },
  ] },
  { category: 'Sports & Outdoors', suppliers: [2, 5, 10], returns: 0.03, season: [0.8, 0.85, 1, 1.2, 1.45, 1.55, 1.5, 1.35, 1, 0.85, 0.9, 1], subcategories: [
    { name: 'Camping', price: [20, 230], nouns: ['Two-Person Tent', 'Sleeping Bag', 'Camp Stove', 'Headlamp'] },
    { name: 'Fitness', price: [12, 120], nouns: ['Yoga Mat', 'Dumbbell Set', 'Resistance Bands', 'Jump Rope'] },
    { name: 'Cycling', price: [14, 110], nouns: ['Bike Helmet', 'Bike Lock', 'Cycling Gloves', 'Water Bottle'] },
  ] },
  { category: 'Beauty & Personal Care', suppliers: [5, 7, 12], returns: 0.03, season: [0.95, 1, 1.05, 1, 1, 0.95, 0.95, 0.95, 1, 1.05, 1.3, 1.8], subcategories: [
    { name: 'Skincare', price: [10, 62], nouns: ['Daily Moisturizer', 'Face Cleanser', 'Mineral Sunscreen', 'Night Cream'] },
    { name: 'Haircare', price: [8, 85], nouns: ['Shampoo', 'Conditioner', 'Hair Dryer', 'Styling Brush'] },
    { name: 'Wellness', price: [14, 70], nouns: ['Essential Oil Set', 'Massage Roller', 'Bath Salts', 'Aroma Diffuser'] },
  ] },
];

const SEASON = [0.86, 0.8, 0.9, 0.93, 1, 0.96, 0.94, 0.96, 1.02, 1.12, 1.6, 1.9];
const WEEKDAY = [1.2, 0.85, 0.85, 0.9, 0.95, 1.1, 1.35];
const GROWTH = { 2023: 1, 2024: 1.13, 2025: 1.13 * 1.12 };
const ONLINE_SHARE = { 2023: 0.26, 2024: 0.31, 2025: 0.36 };
const PRICE_FACTOR = { 2023: 0.96, 2024: 0.98, 2025: 1 };
const COMMENTS = ['gift wrap requested', 'customer asked for expedited delivery', 'price match applied at checkout', 'repeat order', 'delivery to office address', 'damaged box, credit note issued',
  'loyalty bonus applied', 'back-order released', 'left at neighbour', 'promo code AURORA10 used'];

const sha = (text) => createHash('sha1').update(text).digest('hex');
/** A GUID that depends only on the text, so a rebuilt model keeps the lineage tags of its objects. */
export const hashedGuid = (text) => {
  const hex = sha(text);
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-5${hex.slice(13, 16)}-a${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
};

function isoWeek(day) {
  const date = new Date(day * DAY_MS);
  const thursday = new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate() + 4 - (date.getUTCDay() || 7)));
  const yearStart = Date.UTC(thursday.getUTCFullYear(), 0, 1);
  return Math.ceil(((thursday - yearStart) / DAY_MS + 1) / 7);
}

// ---------- the generator ----------
export function generateData({ seed = DEFAULT_SEED, salesLines = 9000 } = {}) {
  const rnd = createRandom(seed);
  const startDay = toDay(HISTORY_START);
  const latestDay = toDay(LATEST_DATE);
  const calendarEnd = toDay(CALENDAR_END);

  const suppliers = SUPPLIER_LIST.map(([name, country, leadTimeDays, reliability], index) => ({ key: index + 1, name, country, leadTimeDays, reliability, sort: { High: 1, Medium: 2, Low: 3 }[reliability] }));
  const warehouses = WAREHOUSE_LIST.map(([name, country], index) => ({ key: index + 1, name, country, region: REGION_OF.get(country) }));
  const stores = STORE_LIST.map(([name, type, country, opened], index) => ({
    key: index + 1, name, type, channel: type === 'Online' ? 'Online' : 'In-Store', country, region: REGION_OF.get(country), openDate: opened, openDay: toDay(opened), weight: STORE_WEIGHT[type] ?? 0,
  }));
  const onlineStores = stores.filter((store) => store.type === 'Online');
  const physicalStores = stores.filter((store) => store.type !== 'Online');

  // ----- products -----
  const products = [];
  let brandTurn = 0;
  CATALOG.forEach((entry, categoryIndex) => {
    for (const subcategory of entry.subcategories) {
      for (const noun of subcategory.nouns) {
        for (const [variant, factor] of VARIANTS) {
          const brand = BRANDS[brandTurn++ % BRANDS.length];
          const price = Math.round((subcategory.price[0] + rnd.next() * (subcategory.price[1] - subcategory.price[0])) * factor);
          const listPriceCents = price * 100 - 1;
          products.push({
            key: products.length + 1, sku: `SKU-${1001 + products.length}`, name: `${brand} ${noun} ${variant}`, category: entry.category, categoryIndex, subcategory: subcategory.name, brand,
            listPriceCents, unitCostCents: Math.round(listPriceCents * (0.42 + rnd.next() * 0.26)), supplier: rnd.pick(entry.suppliers), popularity: Math.exp(0.8 * rnd.normal()),
            returnRate: entry.returns * (0.6 + rnd.next() * 0.9), launchDay: rnd.int(toDay('2016-01-01'), toDay('2022-12-31')), discontinuedDay: null,
            warehouses: rnd.weighted(WAREHOUSE_PAIRS, (pair) => pair[1])[0],
          });
        }
      }
    }
  });
  // A few products launched inside the history, a few discontinued, and a few that come back often.
  const order = products.map((product) => [rnd.next(), product]).sort((a, b) => a[0] - b[0]).map((entry) => entry[1]);
  order.slice(0, 12).forEach((product) => { product.launchDay = rnd.int(toDay('2023-02-01'), toDay('2025-06-30')); });
  order.slice(12, 24).forEach((product) => { product.discontinuedDay = rnd.int(toDay('2024-03-01'), toDay('2025-02-28')); });
  order.slice(24, 32).forEach((product) => { product.returnRate = 0.12 + rnd.next() * 0.08; });
  for (const product of products) product.active = product.discontinuedDay === null;

  // ----- the days of the history and the customers -----
  const days = [];
  for (let day = startDay; day <= latestDay; day += 1) {
    const { year, month, dow } = dayParts(day);
    days.push({ day, year, month, dow, factor: GROWTH[year] * SEASON[month - 1] * WEEKDAY[dow] });
  }
  const cumulative = [];
  days.reduce((sum, entry) => { cumulative.push(sum + entry.factor); return sum + entry.factor; }, 0);
  const factorSum = cumulative[cumulative.length - 1];
  const dayByWeight = () => {
    const at = rnd.next() * factorSum;
    let low = 0;
    let high = cumulative.length - 1;
    while (low < high) {
      const mid = (low + high) >> 1;
      if (cumulative[mid] < at) low = mid + 1; else high = mid;
    }
    return days[low].day;
  };

  const customers = [];
  const usedNames = new Set();
  for (let key = 1; key <= CUSTOMER_COUNT; key += 1) {
    const country = rnd.weighted(COUNTRIES, (entry) => entry.weight);
    let name;
    do { name = `${rnd.pick(FIRST_NAMES)} ${rnd.pick(LAST_NAMES)}`; } while (usedNames.has(name));
    usedNames.add(name);
    const tier = rnd.weighted(LOYALTY, (entry) => entry[1]);
    const joinDay = rnd.chance(0.4) ? dayByWeight() : rnd.int(toDay('2019-01-01'), startDay - 1);
    customers.push({
      key, id: `C-${pad(key, 5)}`, name, segment: rnd.weighted(SEGMENTS, (entry) => entry[1])[0], country: country.name, region: country.region, city: rnd.pick(country.cities),
      loyaltyTier: tier[0], loyaltySort: LOYALTY.findIndex((entry) => entry[0] === tier[0]) + 1, joinDay, activity: Math.exp(0.7 * rnd.normal()) * tier[2],
    });
  }
  const customersByCountry = new Map(COUNTRIES.map((country) => [country.name, customers.filter((customer) => customer.country === country.name)]));
  const forced = customers.filter((customer) => customer.joinDay >= startDay);
  const forcedByDay = new Map();
  for (const customer of forced) forcedByDay.set(customer.joinDay, [...(forcedByDay.get(customer.joinDay) ?? []), customer]);

  // ----- sales -----
  const baseOrders = (salesLines / AVERAGE_LINES_PER_ORDER - forced.length) / factorSum;
  const sales = [];
  let orderCounter = 0;
  const openStores = (day) => physicalStores.filter((store) => store.openDay <= day);
  const eligible = (countries, day) => countries.flatMap((country) => customersByCountry.get(country)).filter((customer) => customer.joinDay <= day);

  const discountFor = (day, store, customer) => {
    let percent = rnd.weighted([0, 5, 10, 15], (value) => ({ 0: 0.52, 5: 0.2, 10: 0.2, 15: 0.08 })[value]);
    const { month, dom } = dayParts(day);
    if (month === 1) percent += rnd.chance(0.5) ? 10 : 5;
    if (month === 7 && rnd.chance(0.5)) percent += 10;
    if (month === 11) percent += dom >= 20 ? rnd.int(15, 25) : rnd.int(0, 10);
    if (month === 12 && rnd.chance(0.4)) percent += 10;
    if (store.type === 'Outlet') percent += 10;
    if (customer.loyaltyTier === 'Gold' || customer.loyaltyTier === 'Platinum') percent += 5;
    return Math.min(40, percent);
  };

  const placeOrder = (info, customerOrNull) => {
    const day = info.day;
    let store;
    let customer = customerOrNull;
    const online = rnd.chance(ONLINE_SHARE[info.year] * (info.month >= 11 ? 1.15 : 1));
    if (customer) {
      store = online
        ? onlineStores.find((candidate) => ONLINE_COVERS[candidate.name].includes(customer.country))
        : rnd.weighted(openStores(day).filter((candidate) => candidate.country === customer.country), (candidate) => candidate.weight);
    } else if (online) {
      store = rnd.weighted(onlineStores, (candidate) => ONLINE_WEIGHT[candidate.name]);
      customer = rnd.weighted(eligible(ONLINE_COVERS[store.name], day), (candidate) => candidate.activity);
    } else {
      store = rnd.weighted(openStores(day), (candidate) => candidate.weight);
      customer = rnd.weighted(eligible([store.country], day), (candidate) => candidate.activity);
    }
    orderCounter += 1;
    const orderNumber = `SO-${100000 + orderCounter}`;
    const lineCount = rnd.weighted([1, 2, 3, 4, 5], (count) => [0, 0.45, 0.28, 0.16, 0.08, 0.03][count]);
    const chosen = new Set();
    const shipDay = Math.min(latestDay, store.type === 'Online' ? day + rnd.weighted([1, 2, 3, 4, 5], (value) => [0, 0.2, 0.35, 0.25, 0.12, 0.08][value]) : day);
    for (let line = 1; line <= lineCount; line += 1) {
      const candidates = products.filter((product) => product.launchDay <= day && (product.discontinuedDay === null || product.discontinuedDay >= day) && !chosen.has(product.key));
      const product = rnd.weighted(candidates, (entry) => entry.popularity * CATALOG[entry.categoryIndex].season[info.month - 1] * (day - entry.launchDay < 90 ? 1.8 : 1));
      chosen.add(product.key);
      let quantity = rnd.weighted([1, 2, 3, 4, 5, 6], (value) => [0, 0.7, 0.2, 0.05, 0.03, 0.01, 0.01][value]);
      if (customer.segment === 'Corporate') quantity *= rnd.int(2, 6);
      else if (customer.segment === 'Small Business') quantity *= rnd.int(1, 3);
      const unitPrice = Math.round(product.listPriceCents * PRICE_FACTOR[info.year]);
      const discountPercent = discountFor(day, store, customer);
      const gross = quantity * unitPrice;
      const discount = Math.round((gross * discountPercent) / 100);
      let returned = 0;
      const returnRate = product.returnRate * (store.type === 'Online' ? 1.6 : 1);
      for (let unit = 0; unit < quantity; unit += 1) if (rnd.chance(returnRate)) returned += 1;
      const homeWarehouses = REGION_WAREHOUSES[store.region].filter((key) => product.warehouses.includes(key));
      sales.push({
        orderNumber, lineNumber: line, orderDay: day, shipDay, customerKey: customer.key, productKey: product.key, storeKey: store.key, warehouseKey: homeWarehouses[0] ?? product.warehouses[0],
        quantity, unitPriceCents: unitPrice, discountPercent, grossCents: gross, discountCents: discount, netCents: gross - discount, costCents: quantity * product.unitCostCents, returnedQuantity: returned,
      });
    }
    customer.firstOrderDay ??= day;
  };

  for (const info of days) {
    for (const customer of forcedByDay.get(info.day) ?? []) placeOrder(info, customer);
    // The orders of a day are its expected number with some noise and a random rounding, which keeps the yearly growth close to the one that was asked for.
    const expected = baseOrders * info.factor * (0.8 + rnd.next() * 0.4);
    for (let n = Math.floor(expected) + (rnd.chance(expected - Math.floor(expected)) ? 1 : 0); n > 0; n -= 1) placeOrder(info, null);
  }
  for (const customer of customers) customer.firstPurchaseDay = customer.joinDay < startDay ? customer.joinDay : Math.min(customer.joinDay, customer.firstOrderDay ?? customer.joinDay);

  // ----- inventory snapshots and purchase orders: a month by month simulation of every product in every warehouse it is stocked in -----
  const monthOf = (day) => { const { year, month } = dayParts(day); return (year - 2023) * 12 + month - 1; };
  const monthStart = (index) => toDay(`${2023 + Math.floor(index / 12)}-${pad((index % 12) + 1, 2)}-01`);
  const monthCount = monthOf(latestDay) + 1;
  const shippedUnits = new Map();
  for (const line of sales) {
    const key = `${line.productKey}|${line.warehouseKey}`;
    if (!shippedUnits.has(key)) shippedUnits.set(key, new Array(monthCount).fill(0));
    shippedUnits.get(key)[monthOf(line.orderDay)] += line.quantity;
  }
  const productByKey = new Map(products.map((product) => [product.key, product]));
  const supplierByKey = new Map(suppliers.map((supplier) => [supplier.key, supplier]));
  const placementDays = new Map();
  const lines = [];
  const inventory = [];
  let pairIndex = 0;
  for (const product of products) {
    const supplier = supplierByKey.get(product.supplier);
    for (const warehouseKey of product.warehouses) {
      pairIndex += 1;
      const shipped = shippedUnits.get(`${product.key}|${warehouseKey}`) ?? new Array(monthCount).fill(0);
      const firstMonth = Math.max(0, monthOf(product.launchDay));
      const lastSaleMonth = product.discontinuedDay === null ? monthCount - 1 : monthOf(product.discontinuedDay);
      const activeMonths = Math.max(1, lastSaleMonth + 1 - firstMonth);
      const average = Math.max(0.5, shipped.reduce((sum, units) => sum + units, 0) / activeMonths);
      const risky = pairIndex % 14 === 0;
      const heavy = pairIndex % 11 === 0;
      const reorderPoint = Math.max(4, Math.ceil(average * (supplier.leadTimeDays / 30 + 0.6) * (risky ? 0.35 : 1)));
      let onHand = Math.max(12, Math.ceil(average * 2.2 * (0.6 + rnd.next() * 0.9) * (risky ? 0.4 : 1)));
      const orders = [];
      for (let month = firstMonth; month < monthCount; month += 1) {
        const from = monthStart(month);
        const to = monthStart(month + 1) - 1;
        const outstanding = orders.filter((entry) => !entry.cancelled && entry.placedDay < from && (entry.receivedDay === null || entry.receivedDay >= from)).reduce((sum, entry) => sum + entry.quantity, 0);
        if (month <= lastSaleMonth + 1 && onHand + outstanding <= reorderPoint) {
          const groupKey = `${month}|${supplier.key}|${warehouseKey}`;
          if (!placementDays.has(groupKey)) placementDays.set(groupKey, from + rnd.int(1, 11));
          const placedDay = placementDays.get(groupKey);
          const expectedDay = placedDay + supplier.leadTimeDays;
          const season = CATALOG[product.categoryIndex].season[(month + Math.ceil(supplier.leadTimeDays / 30)) % 12];
          const quantity = Math.ceil(Math.max(12, average * season * 2.4 * (heavy ? 3 : 1)) / 6) * 6;
          const cancelled = rnd.chance(0.03);
          const onTime = rnd.chance(ON_TIME_PROBABILITY[supplier.reliability]);
          const delay = onTime ? -rnd.int(0, 3) : rnd.chance(supplier.reliability === 'Low' ? 0.4 : 0.2) ? rnd.int(13, 35) : rnd.int(1, 12);
          const lost = !cancelled && rnd.chance(0.004);
          const receivedDay = cancelled || lost ? null : expectedDay + delay;
          const open = !cancelled && (receivedDay === null || receivedDay > latestDay);
          const short = !open && !cancelled && rnd.chance(0.08);
          const entry = {
            placedDay, expectedDay, receivedDay: open || cancelled ? null : receivedDay, supplierKey: supplier.key, productKey: product.key, warehouseKey, quantity, cancelled, open,
            quantityReceived: open || cancelled ? 0 : short ? Math.floor(quantity * (0.6 + rnd.next() * 0.35)) : quantity,
            unitCostCents: Math.round(product.unitCostCents * (0.97 + rnd.next() * 0.06)),
          };
          orders.push(entry);
          lines.push(entry);
        }
        const received = orders.filter((entry) => entry.receivedDay !== null && entry.receivedDay >= from && entry.receivedDay <= to).reduce((sum, entry) => sum + entry.quantityReceived, 0);
        onHand = Math.max(0, onHand + received - shipped[month]);
        const onOrder = orders.filter((entry) => !entry.cancelled && entry.placedDay <= to && (entry.receivedDay === null || entry.receivedDay > to)).reduce((sum, entry) => sum + entry.quantity, 0);
        inventory.push({ snapshotDay: to, productKey: product.key, warehouseKey, unitsOnHand: onHand, unitsOnOrder: onOrder, reorderPoint, unitCostCents: product.unitCostCents, belowReorderPoint: onHand < reorderPoint });
      }
    }
  }
  inventory.sort((a, b) => a.snapshotDay - b.snapshotDay || a.productKey - b.productKey || a.warehouseKey - b.warehouseKey);
  lines.sort((a, b) => a.placedDay - b.placedDay || a.supplierKey - b.supplierKey || a.warehouseKey - b.warehouseKey || a.productKey - b.productKey);
  let poCounter = 0;
  let lineNumber = 0;
  let lastGroup = '';
  const purchaseOrders = lines.map((entry) => {
    const group = `${entry.placedDay}|${entry.supplierKey}|${entry.warehouseKey}`;
    if (group !== lastGroup) { poCounter += 1; lineNumber = 0; lastGroup = group; }
    lineNumber += 1;
    const status = entry.cancelled ? 'Cancelled' : entry.open ? 'Open' : 'Received';
    const late = status === 'Received' ? entry.receivedDay > entry.expectedDay : status === 'Open' && entry.expectedDay < latestDay;
    const deliveryStatus = status === 'Cancelled' ? 'Cancelled' : late ? 'Late' : status === 'Received' ? 'On Time' : 'Not Yet Due';
    return {
      poNumber: `PO-${200000 + poCounter}`, lineNumber, poDay: entry.placedDay, expectedDay: entry.expectedDay, receivedDay: entry.receivedDay, supplierKey: entry.supplierKey, productKey: entry.productKey,
      warehouseKey: entry.warehouseKey, quantityOrdered: entry.quantity, quantityReceived: entry.quantityReceived, unitCostCents: entry.unitCostCents, lineAmountCents: entry.quantity * entry.unitCostCents,
      status, deliveryStatus, onTime: deliveryStatus === 'On Time' ? true : deliveryStatus === 'Late' ? false : null, leadTimeDays: entry.receivedDay === null ? null : entry.receivedDay - entry.placedDay,
    };
  });

  // ----- calendar -----
  const calendar = [];
  for (let day = startDay; day <= calendarEnd; day += 1) {
    const { year, month, dow } = dayParts(day);
    calendar.push({ day, year, quarter: Math.ceil(month / 3), month, monthName: MONTH_NAMES[month - 1], dow: dow === 0 ? 7 : dow, dayName: DAY_NAMES[dow], week: isoWeek(day), weekend: dow === 0 || dow === 6 });
  }

  // ----- the tables in the shape the models read (money in dollars with two decimals, dates as ISO text) -----
  const iso = fromDay;
  const tables = {
    customers: customers.map((c) => ({
      key: c.key, id: c.id, name: c.name, segment: c.segment, country: c.country, region: c.region, city: c.city, loyaltyTier: c.loyaltyTier, loyaltySort: c.loyaltySort, firstPurchaseDate: iso(c.firstPurchaseDay),
    })),
    products: products.map((p) => ({
      key: p.key, sku: p.sku, name: p.name, category: p.category, subcategory: p.subcategory, brand: p.brand, unitCost: dollars(p.unitCostCents), listPrice: dollars(p.listPriceCents), launchDate: iso(p.launchDay),
      status: p.active ? 'Active' : 'Discontinued', active: p.active, supplierKey: p.supplier, supplierName: supplierByKey.get(p.supplier).name,
    })),
    stores: stores.map((s) => ({ key: s.key, name: s.name, type: s.type, channel: s.channel, country: s.country, region: s.region, openDate: s.openDate })),
    suppliers: suppliers.map((s) => ({ key: s.key, name: s.name, country: s.country, leadTimeDays: s.leadTimeDays, reliability: s.reliability, reliabilitySort: s.sort })),
    warehouses: warehouses.map((w) => ({ key: w.key, name: w.name, country: w.country, region: w.region })),
    calendar: calendar.map((d) => ({
      date: iso(d.day), year: d.year, quarter: `Q${d.quarter}`, yearQuarter: `${d.year} Q${d.quarter}`, monthNumber: d.month, monthName: d.monthName, yearMonth: `${d.year}-${pad(d.month, 2)}`, weekOfYear: d.week,
      dayOfWeekNumber: d.dow, dayOfWeek: d.dayName, isWeekend: d.weekend,
    })),
    sales: sales.map((s, index) => {
      const store = stores[s.storeKey - 1];
      const customer = customers[s.customerKey - 1];
      const product = productByKey.get(s.productKey);
      const hex = sha(`${seed}|row|${index}`);
      return {
        orderNumber: s.orderNumber, lineNumber: s.lineNumber, orderDate: iso(s.orderDay), shipDate: iso(s.shipDay), customerKey: s.customerKey, productKey: s.productKey, storeKey: s.storeKey, warehouseKey: s.warehouseKey,
        quantity: s.quantity, unitPrice: dollars(s.unitPriceCents), discountRate: s.discountPercent / 100, discountPercent: s.discountPercent, grossAmount: dollars(s.grossCents), discountAmount: dollars(s.discountCents),
        netAmount: dollars(s.netCents), costAmount: dollars(s.costCents), returnedQuantity: s.returnedQuantity,
        // What an organically grown model repeats in its wide sales table.
        customerName: customer.name, productName: product.name, category: product.category, storeType: store.type, region: store.region, channel: store.channel,
        rowGuid: `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}`,
        comment: hex.charCodeAt(0) % 9 === 0 ? COMMENTS[parseInt(hex.slice(1, 3), 16) % COMMENTS.length] : '',
      };
    }),
    inventory: inventory.map((i) => ({
      snapshotDate: iso(i.snapshotDay), productKey: i.productKey, warehouseKey: i.warehouseKey, unitsOnHand: i.unitsOnHand, unitsOnOrder: i.unitsOnOrder, reorderPoint: i.reorderPoint,
      unitCost: dollars(i.unitCostCents), inventoryValue: dollars(i.unitsOnHand * i.unitCostCents), belowReorderPoint: i.belowReorderPoint,
    })),
    purchaseOrders: purchaseOrders.map((p) => ({
      poNumber: p.poNumber, lineNumber: p.lineNumber, poDate: iso(p.poDay), expectedDate: iso(p.expectedDay), receivedDate: p.receivedDay === null ? null : iso(p.receivedDay), supplierKey: p.supplierKey,
      productKey: p.productKey, warehouseKey: p.warehouseKey, quantityOrdered: p.quantityOrdered, quantityReceived: p.quantityReceived, unitCost: dollars(p.unitCostCents), lineAmount: dollars(p.lineAmountCents),
      status: p.status, deliveryStatus: p.deliveryStatus, onTime: p.onTime, leadTimeDays: p.leadTimeDays,
    })),
  };

  return { seed, latestDate: LATEST_DATE, tables, totals: totalsOf(tables, sales, inventory, purchaseOrders) };
}

// The totals both models must return, calculated here from the integer cents, independently of any DAX.
function totalsOf(tables, sales, inventory, purchaseOrders) {
  const latest = toDay(LATEST_DATE);
  const sum = (rows, pick) => rows.reduce((total, row) => total + pick(row), 0);
  const atLatest = inventory.filter((row) => row.snapshotDay === latest);
  const nonCancelled = purchaseOrders.filter((row) => row.status !== 'Cancelled');
  const in2024 = sales.filter((row) => row.orderDay >= toDay('2024-01-01') && row.orderDay <= toDay('2024-12-31'));
  return {
    salesLines: sales.length,
    orders: new Set(sales.map((row) => row.orderNumber)).size,
    customersWithOrders: new Set(sales.map((row) => row.customerKey)).size,
    units: sum(sales, (row) => row.quantity),
    grossAmount: dollars(sum(sales, (row) => row.grossCents)),
    discountAmount: dollars(sum(sales, (row) => row.discountCents)),
    netAmount: dollars(sum(sales, (row) => row.netCents)),
    costAmount: dollars(sum(sales, (row) => row.costCents)),
    returnedUnits: sum(sales, (row) => row.returnedQuantity),
    netAmount2024: dollars(sum(in2024, (row) => row.netCents)),
    inventoryRows: inventory.length,
    inventoryUnitsOnHandLatest: sum(atLatest, (row) => row.unitsOnHand),
    inventoryUnitsOnOrderLatest: sum(atLatest, (row) => row.unitsOnOrder),
    inventoryValueLatest: dollars(sum(atLatest, (row) => row.unitsOnHand * row.unitCostCents)),
    productsBelowReorderPointLatest: new Set(atLatest.filter((row) => row.belowReorderPoint).map((row) => row.productKey)).size,
    purchaseOrderLines: purchaseOrders.length,
    purchaseOrders: new Set(purchaseOrders.map((row) => row.poNumber)).size,
    purchaseSpend: dollars(sum(nonCancelled, (row) => row.lineAmountCents)),
    unitsOrdered: sum(nonCancelled, (row) => row.quantityOrdered),
    unitsReceived: sum(purchaseOrders, (row) => row.quantityReceived),
    openUnits: sum(purchaseOrders.filter((row) => row.status === 'Open'), (row) => row.quantityOrdered),
    lateLines: purchaseOrders.filter((row) => row.deliveryStatus === 'Late').length,
    onTimeLines: purchaseOrders.filter((row) => row.deliveryStatus === 'On Time').length,
    calendarDays: tables.calendar.length,
  };
}

// ---------- CSV ----------
const csvCell = (value) => {
  if (value === null || value === undefined) return '';
  const text = String(value);
  return /[",\n\r]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
};

/** A column is { name, type: 'text' | 'int' | 'decimal' | 'number' | 'date' | 'bool', value: (row) => any, scale?: digits after the point }. */
export function toCsv(columns, rows) {
  const text = (column, value) => {
    if (value === null || value === undefined || value === '') return '';
    if (column.type === 'bool') return value ? 'true' : 'false';
    if (column.type === 'decimal' || column.type === 'number') return Number(value).toFixed(column.scale ?? 2);
    return value;
  };
  const lines = [columns.map((column) => csvCell(column.name)).join(',')];
  for (const row of rows) lines.push(columns.map((column) => csvCell(text(column, column.value(row)))).join(','));
  return Buffer.from(`${lines.join('\n')}\n`, 'utf8');
}
