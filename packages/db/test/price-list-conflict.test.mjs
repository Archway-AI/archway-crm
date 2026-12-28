import assert from 'node:assert/strict';
import test from 'node:test';
import { CrmRevenueRepository } from '../dist/revenue.js';

test('a conflicting price list rolls back any change to the default', async () => {
  const transactions = [];
  const client = {
    query: async sql => {
      if (sql === 'ROLLBACK' || sql === 'COMMIT') transactions.push(sql);
      // PostgreSQL returns no inserted rows when another creator won the race.
      return { rows: [] };
    },
    release() {},
  };
  const repo = new CrmRevenueRepository({ connect: async () => client });
  await assert.rejects(repo.createPriceBook(
    { orgId: '01944444-1000-7000-8000-000000000001' },
    { slug: 'retail', name: 'Retail', is_default: true },
  ), { status: 409, code: 'PRICE_BOOK_EXISTS' });
  assert.deepEqual(transactions, ['ROLLBACK']);
});
