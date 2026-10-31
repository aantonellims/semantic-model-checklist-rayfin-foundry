export function testStore() {
  const rows = { ReviewRun: [], ReviewFinding: [], AgentArtifact: [] };
  class Query {
    constructor(table, fields) { this.table = table; this.fields = fields; this.limit = 100; this.offset = 0; this.filter = {}; }
    select(fields) { this.fields = fields; return this; }
    where(filter) { this.filter = filter; return this; }
    orderBy(order) { this.order = order; return this; }
    first(limit) { this.limit = limit; return this; }
    after(cursor) { this.offset = Number(cursor); return this; }
    items() {
      const selected = rows[this.table].filter((row) => Object.entries(this.filter).every(([key, condition]) => row[key] === condition.eq));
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
        FOUNDRY_TENANT_ID: 'test-tenant', FOUNDRY_CLIENT_ID: 'test-client', FOUNDRY_CLIENT_SECRET: 'test-secret',
      },
      Tokens: { Fabric: 'test-fabric-token' },
    },
    owner: subject,
  };
}
