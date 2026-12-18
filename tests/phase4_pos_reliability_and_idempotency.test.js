'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { createGasEnvironment, mustOk } = require('./helpers/gasHarness');

test('POS performance & reliability: batched product updates, batch IDs, 15-item sale, idempotency, and findSaleByOperationId', () => {
  const { ctx, token, advanceSeconds } = createGasEnvironment({ nowIso: '2026-11-18T10:00:00+06:00' });
  mustOk(ctx.startCashSession(token, 50000, 'Open'));
  const cust = mustOk(ctx.addCustomerChecked(token, { name: 'Bulk Buyer', phone: '01799990001', openingBalance: 0 }));

  // Create 15 products to exercise batchUpdateRowsFields_ (>= 3 rows) and generateIdBatch_
  const products = [];
  for (let i = 1; i <= 15; i++) {
    const p = mustOk(ctx.addProduct(token, {
      name: 'Hardware Item ' + i,
      purchasePrice: 50 + i,
      sellingPrice: 100 + i,
      stock: 10,
      minStock: 1
    }));
    products.push({ id: p.id, name: 'Hardware Item ' + i, price: 100 + i });
  }
  advanceSeconds(5);

  const items = products.map((p, idx) => ({
    productId: p.id,
    name: p.name,
    qty: (idx % 3) + 1,
    unitPrice: p.price,
    priceMode: 'manual'
  }));

  const opId = 'pos-reliable-op-0001';
  // Before posting, findSaleByOperationId reports not_found
  assert.equal(mustOk(ctx.findSaleByOperationId(token, opId)).status, 'not_found');

  const payload = {
    customerId: cust.id,
    customerName: 'Bulk Buyer',
    customerPhone: '01799990001',
    paymentType: 'Cash',
    paymentMethod: 'Cash',
    discount: 0,
    date: '2026-11-18',
    operationId: opId,
    items
  };
  const inv = mustOk(ctx.completeSale(token, payload));
  assert.ok(inv.invoiceId);
  assert.equal(inv.items.length, 15);

  // Every product stock must be updated accurately and untouched columns (Name/Selling Price) preserved
  const prodRows = ctx.getAllRows_('PRODUCTS');
  products.forEach((p, idx) => {
    const row = prodRows.find(r => r['Product ID'] === p.id);
    const expectedQtySold = (idx % 3) + 1;
    assert.equal(row['Current Stock'], 10 - expectedQtySold);
    assert.equal(row['Product Name'], p.name);
    assert.equal(row['Selling Price'], p.price);
  });

  // All 15 stock movements must have unique contiguous IDs
  const movements = ctx.getAllRows_('STOCK_MOVEMENT').filter(m => m['Reference'] === inv.invoiceId);
  assert.equal(movements.length, 15);
  const uniqueMoveIds = new Set(movements.map(m => m['Movement ID']));
  assert.equal(uniqueMoveIds.size, 15);

  // findSaleByOperationId must report committed with exact invoice
  const lookup = mustOk(ctx.findSaleByOperationId(token, opId));
  assert.equal(lookup.status, 'committed');
  assert.equal(lookup.invoice.invoiceId, inv.invoiceId);

  // Exact retry with same operationId replays committed invoice without duplicating rows or deducting stock again
  const replay = mustOk(ctx.completeSale(token, payload));
  assert.equal(replay.invoiceId, inv.invoiceId);
  assert.equal(ctx.activeRows_('SALES').length, 1);
  assert.equal(ctx.getAllRows_('PRODUCTS').find(r => r['Product ID'] === products[0].id)['Current Stock'], 9);

  // Balance Sheet must reconcile to 0.00
  const bs = mustOk(ctx.getBalanceSheetReport(token));
  assert.equal(bs.reconciliation.difference, 0);
  assert.equal(bs.reconciliation.balanced, true);
});

test('completeSale returns clean fail_() response when ScriptLock waitLock times out', () => {
  const { ctx, token } = createGasEnvironment({ nowIso: '2026-11-18T10:00:00+06:00' });
  mustOk(ctx.startCashSession(token, 10000, 'Open'));
  const prod = mustOk(ctx.addProduct(token, { name: 'Lock Test Valve', purchasePrice: 50, sellingPrice: 100, stock: 5, minStock: 1 }));

  const origGetLock = ctx.LockService.getScriptLock;
  let released = false;
  ctx.LockService.getScriptLock = () => ({
    waitLock() { throw new Error('Lock timeout: another process was holding the lock for too long.'); },
    releaseLock() { released = true; }
  });
  try {
    const res = ctx.completeSale(token, {
      customerName: 'Busy Customer',
      customerPhone: '01799990002',
      paymentType: 'Cash',
      paymentMethod: 'Cash',
      discount: 0,
      date: '2026-11-18',
      operationId: 'pos-lock-timeout-001',
      items: [{ productId: prod.id, name: 'Lock Test Valve', qty: 1, unitPrice: 100, priceMode: 'manual' }]
    });
    assert.equal(res.success, false);
    assert.match(res.message, /Server is busy/i);
    assert.equal(released, false, 'releaseLock must not be called when lock was never acquired');
    assert.equal(ctx.activeRows_('SALES').length, 0);
  } finally {
    ctx.LockService.getScriptLock = origGetLock;
  }
});

test('generateIdBatch_ stays strictly contiguous with generateId_', () => {
  const { ctx } = createGasEnvironment({ nowIso: '2026-11-18T10:00:00+06:00' });
  const a = ctx.generateId_('STOCK_MOVEMENT');
  const batch = ctx.generateIdBatch_('STOCK_MOVEMENT', 4);
  const b = ctx.generateId_('STOCK_MOVEMENT');
  assert.equal(batch.length, 4);
  const nums = [a, ...batch, b].map(id => Number(id.split('-')[1]));
  for (let i = 1; i < nums.length; i++) {
    assert.equal(nums[i], nums[i - 1] + 1);
  }
});
