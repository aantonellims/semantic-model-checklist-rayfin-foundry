import assert from 'node:assert/strict';
import { retryPolicy } from '../../dist/resilience.js';

// A repeated database call waits a few milliseconds here, not the pause of a real service that did not answer.
retryPolicy.pausesMs = [2, 4];

export const TENANT = '11111111-1111-4111-8111-111111111111';
export const SIGN_IN_CLIENT = '22222222-2222-4222-8222-222222222222';
export const USER_OID = '33333333-3333-4333-8333-333333333333';

const encode = (value) => Buffer.from(JSON.stringify(value)).toString('base64url');

/** A claims-only delegated token shaped like the one the sign-in app receives (the signature is never checked by the app). */
export function userToken(overrides = {}, secondsFromNow = 3600) {
  const claims = {
    aud: 'https://analysis.windows.net/powerbi/api', iss: `https://sts.windows.net/${TENANT}/`, tid: TENANT,
    appid: SIGN_IN_CLIENT, oid: USER_OID, name: 'Test User', scp: 'Workspace.Read.All SemanticModel.ReadWrite.All Dataset.Read.All',
    exp: Math.floor(Date.now() / 1000) + secondsFromNow, ...overrides,
  };
  return `${encode({ alg: 'RS256', typ: 'JWT' })}.${encode(Object.fromEntries(Object.entries(claims).filter(([, value]) => value !== undefined)))}.${'s'.repeat(32)}`;
}

export function testStore() {
  const rows = { ReviewRun: [], ReviewFinding: [], AgentArtifact: [], ReviewSignoff: [], ReviewApproval: [], EvalRun: [], ModelBackup: [], ModelChange: [] };
  class Query {
    constructor(table, fields) { this.table = table; this.fields = fields; this.limit = 100; this.offset = 0; this.filter = {}; }
    select(fields) { this.fields = fields; return this; }
    where(filter) { this.filter = filter; return this; }
    orderBy(order) { this.order = order; return this; }
    first(limit) { this.limit = limit; return this; }
    after(cursor) { this.offset = Number(cursor); return this; }
    items() {
      const matches = (value, condition) => (condition.startsWith !== undefined ? typeof value === 'string' && value.startsWith(condition.startsWith) : value === condition.eq);
      const selected = rows[this.table].filter((row) => Object.entries(this.filter).every(([key, condition]) => matches(row[key], condition)));
      if (this.order) {
        const [key, direction] = Object.entries(this.order)[0];
        selected.sort((a, b) => (a[key] > b[key] ? 1 : a[key] < b[key] ? -1 : 0) * (direction === 'desc' ? -1 : 1));
      }
      return selected;
    }
    async execute() {
      return this.items().slice(this.offset, this.offset + this.limit).map((row) => Object.fromEntries(this.fields.map((key) => [key, row[key]])));
    }
    async executePaginated() {
      const items = await this.execute();
      const hasNextPage = this.items().length > this.offset + items.length;
      return { items, hasNextPage, endCursor: hasNextPage ? String(this.offset + items.length) : undefined };
    }
  }
  const data = Object.fromEntries(Object.keys(rows).map((table) => [table, {
    select: (fields) => new Query(table, fields),
    create: async (row) => {
      if (rows[table].some((entry) => entry.id === row.id)) throw new Error('Duplicate id');
      rows[table].push({ ...row });
      return row;
    },
    update: async ({ id }, fields) => {
      const row = rows[table].find((entry) => entry.id === id);
      if (!row) throw new Error('Missing row');
      Object.assign(row, fields);
      return row;
    },
    delete: async ({ id }) => { rows[table] = rows[table].filter((entry) => entry.id !== id); },
  }]));
  const subject = 'test-owner';
  return {
    rows,
    ctx: {
      getDataClient: () => data,
      accessToken: `test.${Buffer.from(JSON.stringify({ sub: `/tenants/test/users/${subject}`, idtyp: 'fmi' })).toString('base64url')}.signature`,
      Secrets: {
        FOUNDRY_PROJECT_ENDPOINT: 'https://test.services.ai.azure.com/api/projects/test',
        FOUNDRY_MODEL_DEPLOYMENT: 'test-deployment',
        FOUNDRY_TENANT_ID: TENANT, FOUNDRY_CLIENT_ID: 'test-client', FOUNDRY_CLIENT_SECRET: 'test-secret',
        USER_AUTH_CLIENT_ID: SIGN_IN_CLIENT,
      },
    },
    owner: subject,
  };
}

/**
 * A database that answers only when the test lets it: every read waits, so that the test sees which reads were asked for together. When the platform
 * throttles the capacity every request is delayed by 20 s, so what counts is how many rounds of requests a page waits for, not how many requests it makes.
 */
export function slowDatabase(ctx) {
  const data = ctx.getDataClient();
  const waiting = [];
  const asked = [];
  const wrap = (table) => ({
    ...data[table],
    select: (fields) => {
      const query = data[table].select(fields);
      // A paginated read goes through `execute`, so this is the one place every read passes.
      const original = query.execute.bind(query);
      query.execute = async () => {
        const name = query.filter?.name;
        asked.push(`${table}${name?.eq ? `:${name.eq}` : name?.startsWith ? `:${name.startsWith}*` : ''}`);
        await new Promise((resolve) => waiting.push(resolve));
        return original();
      };
      return query;
    },
  });
  const slow = { ...ctx, getDataClient: () => Object.fromEntries(Object.keys(data).map((table) => [table, wrap(table)])) };
  /** Waits until the page is waiting for exactly `count` answers, then answers them all: one round of the database. */
  const answerRound = async (count) => {
    for (let turn = 0; turn < 500 && waiting.length < count; turn++) await new Promise((resolve) => setImmediate(resolve));
    assert.equal(waiting.length, count, `${count} reads are asked for together; asked so far: ${asked.join(', ')}`);
    waiting.splice(0).forEach((answer) => answer());
  };
  return { slow, asked, answerRound };
}
