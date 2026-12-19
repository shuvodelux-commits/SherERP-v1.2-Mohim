'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { createGasEnvironment, mustOk } = require('./helpers/gasHarness');

test('Multi-invoice batch return supports Payment Detail Version 1 (split, single-method, Due) and legacy invoices with auditable idempotency', () => {
  const { ctx, token, advanceSeconds } = createGasEnvironment({ nowIso: '2026-11-15T10:00:00+06:00' });
  mustOk(ctx.startCashSession(token, 10000, 'Open'));
  ctx.setSetting_('POS Multi Payment Enabled', 'true');

  const bank = mustOk(ctx.addBankAccount(token, {
    name: 'City Bank Main',
    accountType: 'Bank',
    openingBalance: 5000
  }));
  const cust = mustOk(ctx.addCustomerChecked(token, {
    name: 'Mohim Client',
    phone: '01788880001',
    openingBalance: 0
  }));
  const prod = mustOk(ctx.addProduct(token, {
    name: 'Sanitary Valve',
    purchasePrice: 100,
    sellingPrice: 200,
    stock: 20,
    minStock: 2
  }));

  // Invoice 1: Split-payment v1 (Cash 300 + Bank 300 = 600, 3 units)
  const inv1 = mustOk(ctx.completeSale(token, {
    customerId: cust.id,
    customerName: 'Mohim Client',
    customerPhone: '01788880001',
    discount: 0,
    date: '2026-11-15',
    operationId: 'sale-split-op-0001',
    payments: [
      { id: 'p1', method: 'Cash', amount: 300 },
      { id: 'p2', method: 'Bank', accountId: bank.id, amount: 300 }
    ],
    items: [{ productId: prod.id, name: 'Sanitary Valve', qty: 3, unitPrice: 200, priceMode: 'manual' }]
  }));
  advanceSeconds(5);

  // Invoice 2: Single-method v1 Due sale (payments: [], 4 units = 800 Due)
  const inv2 = mustOk(ctx.completeSale(token, {
    customerId: cust.id,
    customerName: 'Mohim Client',
    customerPhone: '01788880001',
    discount: 0,
    date: '2026-11-15',
    operationId: 'sale-duev1-op-0002',
    payments: [],
    items: [{ productId: prod.id, name: 'Sanitary Valve', qty: 4, unitPrice: 200, priceMode: 'manual' }]
  }));
  advanceSeconds(5);

  // Invoice 3: Legacy non-v1 Cash sale (2 units = 400)
  const inv3 = mustOk(ctx.completeSale(token, {
    customerId: cust.id,
    customerName: 'Mohim Client',
    customerPhone: '01788880001',
    paymentType: 'Cash',
    paymentMethod: 'Cash',
    discount: 0,
    date: '2026-11-15',
    items: [{ productId: prod.id, name: 'Sanitary Valve', qty: 2, unitPrice: 200, priceMode: 'manual' }]
  }));
  advanceSeconds(5);

  // All 3 invoices must be selectable with exact returnableQty
  const custInvsBefore = mustOk(ctx.getCustomerInvoicesForReturn(token, cust.id));
  assert.equal(custInvsBefore.invoices.length, 3);
  const byIdBefore = Object.fromEntries(custInvsBefore.invoices.map(i => [i.invoiceId, i]));
  assert.equal(byIdBefore[inv1.invoiceId].selectable, true);
  assert.equal(byIdBefore[inv1.invoiceId].returnableQty, 3);
  assert.equal(byIdBefore[inv2.invoiceId].selectable, true);
  assert.equal(byIdBefore[inv2.invoiceId].returnableQty, 4);
  assert.equal(byIdBefore[inv3.invoiceId].selectable, true);
  assert.equal(byIdBefore[inv3.invoiceId].returnableQty, 2);

  // Stock after 9 sold: 20 - 9 = 11
  assert.equal(ctx.getAllRows_('PRODUCTS').find(p => p['Product ID'] === prod.id)['Current Stock'], 11);

  // Batch return across all 3 invoices (Store Credit) with stable operationId
  const batchPayload = {
    operationId: 'ret-batch-op-0001',
    refundMethod: 'Store Credit',
    reason: 'Bulk return across invoices',
    notes: 'All returnable lines',
    date: '2026-11-15',
    invoiceReturns: [
      { invoiceId: inv1.invoiceId, items: [{ productId: prod.id, name: 'Sanitary Valve', qty: 2, price: 200, condition: 'Sellable' }] },
      { invoiceId: inv2.invoiceId, items: [{ productId: prod.id, name: 'Sanitary Valve', qty: 4, price: 200, condition: 'Sellable' }] },
      { invoiceId: inv3.invoiceId, items: [{ productId: prod.id, name: 'Sanitary Valve', qty: 1, price: 200, condition: 'Sellable' }] }
    ]
  };
  const batchRes = mustOk(ctx.completeReturnBatch(token, batchPayload));
  assert.ok(batchRes.batchId.startsWith('SRB-'));
  assert.equal(batchRes.returnIds.length, 3);
  assert.equal(batchRes.totalReturnAmount, 1400);

  // Stock restored: 11 + (2 + 4 + 1) = 18
  assert.equal(ctx.getAllRows_('PRODUCTS').find(p => p['Product ID'] === prod.id)['Current Stock'], 18);
  // Customer Due: 800 - 1400 = -600
  assert.equal(ctx.getAllRows_('CUSTOMERS').find(c => c['Customer ID'] === cust.id)['Current Due'], -600);

  // Idempotent replay with exact same operationId returns same batch without duplicating rows
  const replayRes = mustOk(ctx.completeReturnBatch(token, batchPayload));
  assert.equal(JSON.stringify(replayRes), JSON.stringify(batchRes));
  assert.equal(ctx.activeRows_('SALES_RETURN').length, 3);
  assert.equal(ctx.getAllRows_('PRODUCTS').find(p => p['Product ID'] === prod.id)['Current Stock'], 18);

  // Different payload reusing same operationId must fail
  const conflictRes = ctx.completeReturnBatch(token, {
    ...batchPayload,
    notes: 'Tampered retry'
  });
  assert.equal(conflictRes.success, false);

  // Check updated selectability: inv2 is now Fully Returned (0 left), inv1 has 1 left, inv3 has 1 left
  const custInvsAfter = mustOk(ctx.getCustomerInvoicesForReturn(token, cust.id));
  const byIdAfter = Object.fromEntries(custInvsAfter.invoices.map(i => [i.invoiceId, i]));
  assert.equal(byIdAfter[inv1.invoiceId].selectable, true);
  assert.equal(byIdAfter[inv1.invoiceId].returnableQty, 1);
  assert.equal(byIdAfter[inv2.invoiceId].selectable, false);
  assert.equal(byIdAfter[inv2.invoiceId].returnableQty, 0);
  assert.equal(byIdAfter[inv2.invoiceId].returnStatus, 'Fully Returned');
  assert.equal(byIdAfter[inv3.invoiceId].selectable, true);
  assert.equal(byIdAfter[inv3.invoiceId].returnableQty, 1);

  // Second batch return (Cash refund) taking the remaining 1 + 1 units from inv1 and inv3
  advanceSeconds(5);
  const cashBefore = ctx.getCashBalance_();
  const batchCashRes = mustOk(ctx.completeReturnBatch(token, {
    operationId: 'ret-batch-op-0002',
    refundMethod: 'Cash',
    reason: 'Final remaining items',
    date: '2026-11-15',
    invoiceReturns: [
      { invoiceId: inv1.invoiceId, items: [{ productId: prod.id, name: 'Sanitary Valve', qty: 1, price: 200, condition: 'Sellable' }] },
      { invoiceId: inv3.invoiceId, items: [{ productId: prod.id, name: 'Sanitary Valve', qty: 1, price: 200, condition: 'Sellable' }] }
    ]
  }));
  assert.equal(batchCashRes.totalReturnAmount, 400);
  assert.equal(ctx.getCashBalance_(), cashBefore - 400);
  assert.equal(ctx.getAllRows_('PRODUCTS').find(p => p['Product ID'] === prod.id)['Current Stock'], 20);

  // Balance Sheet must reconcile to 0.00
  const bs = mustOk(ctx.getBalanceSheetReport(token));
  assert.equal(bs.reconciliation.difference, 0);
  assert.equal(bs.reconciliation.balanced, true);
});

test('Multi-invoice batch return validates all invoices atomically before writing any child return', () => {
  const { ctx, token, advanceSeconds } = createGasEnvironment({ nowIso: '2026-11-15T10:00:00+06:00' });
  mustOk(ctx.startCashSession(token, 10000, 'Open'));
  ctx.setSetting_('POS Multi Payment Enabled', 'true');
  const cust = mustOk(ctx.addCustomerChecked(token, { name: 'Atomic Cust', phone: '01788880002', openingBalance: 0 }));
  const prod = mustOk(ctx.addProduct(token, { name: 'Elbow Joint', purchasePrice: 50, sellingPrice: 100, stock: 10, minStock: 1 }));

  const inv1 = mustOk(ctx.completeSale(token, {
    customerId: cust.id, customerName: 'Atomic Cust', customerPhone: '01788880002',
    discount: 0, date: '2026-11-15', operationId: 'sale-atom-op-0001',
    payments: [{ id: 'p1', method: 'Cash', amount: 200 }],
    items: [{ productId: prod.id, name: 'Elbow Joint', qty: 2, unitPrice: 100, priceMode: 'manual' }]
  }));
  advanceSeconds(5);
  const inv2 = mustOk(ctx.completeSale(token, {
    customerId: cust.id, customerName: 'Atomic Cust', customerPhone: '01788880002',
    discount: 0, date: '2026-11-15', operationId: 'sale-atom-op-0002',
    payments: [{ id: 'p1', method: 'Cash', amount: 100 }],
    items: [{ productId: prod.id, name: 'Elbow Joint', qty: 1, unitPrice: 100, priceMode: 'manual' }]
  }));
  advanceSeconds(5);

  // Requesting 2 from inv2 (only 1 sold) must fail with zero writes to SALES_RETURN or STOCK
  const bad = ctx.completeReturnBatch(token, {
    operationId: 'ret-batch-atomic-01',
    refundMethod: 'Cash',
    reason: 'Over return test',
    date: '2026-11-15',
    invoiceReturns: [
      { invoiceId: inv1.invoiceId, items: [{ productId: prod.id, name: 'Elbow Joint', qty: 1, price: 100 }] },
      { invoiceId: inv2.invoiceId, items: [{ productId: prod.id, name: 'Elbow Joint', qty: 2, price: 100 }] }
    ]
  });
  assert.equal(bad.success, false);
  assert.equal(ctx.activeRows_('SALES_RETURN').length, 0);
  assert.equal(ctx.getAllRows_('PRODUCTS').find(p => p['Product ID'] === prod.id)['Current Stock'], 7);
});
