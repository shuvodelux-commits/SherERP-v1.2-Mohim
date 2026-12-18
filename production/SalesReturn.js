/**
 * SalesReturn.gs
 * ---------------------------------------------------------------------
 * A return is never edited into the original invoice — it's a separate,
 * linked Sales Return record (header in SALES_RETURN, lines in
 * SALES_RETURN_ITEMS), so Available Qty = Sold Qty − everything already
 * returned across every prior return on that invoice. Server re-checks
 * that math on every submit; the client's numbers are a UI convenience,
 * never trusted for the actual write.
 *
 * Phase 5 (permission wiring): every function here now requires a
 * session token and checks requirePermission_ against the 'returns'
 * module before doing anything.
 *
 * Review item 6 / P0 #4: the Cash Book / Bank Book entry this function
 * writes now carries the transaction's own date instead of defaulting to
 * today, so a backdated entry no longer lands on today's cash drawer.
 *
 * P3 drift (item 6): the backdate preamble is now
 * resolveTransactionDate_() in Utils.gs — same checks, same messages.
 *
 * Backdated Entry (Tier 1): 'Date' is now an optional, user-supplied
 * value (defaults to today), stored as a 'yyyy-MM-dd' string — switched
 * from a raw Date object, same as Purchase.gs's fix, for consistency
 * with every other backdatable module. The existing 'Reason' field is
 * unrelated (why the customer returned the item) — 'Backdated Reason'
 * is a separate new column. Every sub-write this function triggers
 * (Stock Movement, Cash Book, Customer Ledger) keeps stamping the real
 * 'now', unchanged — only the Return's own header row date moves.
 * ---------------------------------------------------------------------
 */

/** Exact gross line value for sale-return economics. New automatic
 * lot-priced sales can intentionally have a rounded visible Unit Price whose
 * Quantity x Unit Price differs by one paisa from the exact stored Line Total.
 * Legacy rows with no Line Total fall back to the old multiplication rule.
 */
function grossSaleItemLineTotal_(saleItem) {
  const raw = saleItem ? saleItem['Line Total'] : '';
  if (raw !== '' && raw !== null && raw !== undefined && isValidNonNegativeNumber_(raw)) {
    return Number(raw);
  }
  return (Number(saleItem['Quantity']) || 0) * (Number(saleItem['Unit Price']) || 0);
}

/**
 * Normalizes a requested return price and enforces the invoice's effective
 * per-unit sale price as the hard upper bound. Missing price preserves the
 * pre-editable-price behavior for a stale/open browser tab during deployment.
 */
function salesReturnRequestedUnitPrice_(requestedPrice, effectiveUnitPrice, productName) {
  const maxPrice = roundMoney_(effectiveUnitPrice);
  if (requestedPrice === undefined || requestedPrice === null || requestedPrice === '') return maxPrice;

  const numericPrice = Number(requestedPrice);
  if (!isFinite(numericPrice) || numericPrice < 0) {
    throw new Error((productName || 'Product') + ': return price must be zero or greater.');
  }

  const price = roundMoney_(numericPrice);
  if (price > maxPrice) {
    throw new Error(
      (productName || 'Product') + ': return price cannot exceed original sale price of ' + maxPrice + '.'
    );
  }
  return price;
}


/** Remaining amount that may be paid out as cash for this invoice. A cash
 * refund may never exceed actual money collected for this invoice: money paid
 * at the sale plus later customer payments attributed by CustomerSettlement,
 * less prior cash refunds for the same invoice. */
function salesReturnCashRefundAvailable_(invoiceId, paidAmount) {
  const collectedCash = typeof customerInvoiceCashCollected_ === 'function'
    ? customerInvoiceCashCollected_(invoiceId)
    : roundMoney_(Number(paidAmount) || 0);
  const priorCashRefunds = activeRows_('SALES_RETURN')
    .filter(function (r) {
      return r['Invoice ID'] === invoiceId && r['Refund Method'] === 'Cash';
    })
    .reduce(function (sum, r) { return sum + (Number(r['Total Return Amount']) || 0); }, 0);
  return Math.max(0, roundMoney_(collectedCash - priorCashRefunds));
}

function searchInvoicesForReturn(token, query) {
  try {
    requirePermission_(token, 'returns', 'view');
    const q = sanitizeInput_(query).toLowerCase();
    if (!q) return fail_('Type an invoice ID or a phone number.');

    const activeSales = activeRows_('SALES');
    const duplicateInvoiceIds = duplicateSalesInvoiceIdMap_(activeSales);
    const matches = activeSales
      .filter(function (s) {
        return String(s['Invoice ID']).toLowerCase().indexOf(q) !== -1 ||
          phoneMatchesSearch_(s['Customer Phone'], q);
      })
      .sort(function (a, b) { return String(b['Created At']).localeCompare(String(a['Created At'])); });

    const limited = matches.slice(0, 20);
    const needsSettlement = limited.some(function (s) {
      return String(s['Customer ID'] || '') && (Number(s['Due Amount']) || 0) > 0.004;
    });
    const settlementReturnRows = needsSettlement ? activeRows_('SALES_RETURN') : [];
    const ledgerByCustomer = {};
    if (needsSettlement) {
      getAllRows_('CUSTOMER_LEDGER').forEach(function (row) {
        const customerId = String(row['Customer ID'] || '');
        if (!ledgerByCustomer[customerId]) ledgerByCustomer[customerId] = [];
        ledgerByCustomer[customerId].push(row);
      });
    }
    const stateByCustomer = {};

    return ok_(limited.map(function (s) {
      const invoiceId = String(s['Invoice ID'] || '');
      const customerId = String(s['Customer ID'] || '');
      let paymentStatus = s['Payment Status'];
      if (customerId && (Number(s['Due Amount']) || 0) > 0.004 &&
          typeof customerSettlementState_ === 'function' &&
          typeof customerInvoiceSettlementSnapshotFromState_ === 'function') {
        if (!stateByCustomer[customerId]) {
          stateByCustomer[customerId] = customerSettlementState_(customerId, {
            ledgerRows: ledgerByCustomer[customerId] || [],
            returnRows: settlementReturnRows
          });
        }
        const settlement = customerInvoiceSettlementSnapshotFromState_(s, stateByCustomer[customerId]);
        if (settlement) paymentStatus = settlement.paymentStatus;
      }
      return {
        invoiceId: invoiceId, date: safeDateOnly_(s['Date']), customerId: customerId, customerName: s['Customer Name'],
        customerPhone: s['Customer Phone'], grandTotal: s['Grand Total'], paymentStatus: paymentStatus,
        duplicateInvoiceId: duplicateInvoiceIds[invoiceId] === true
      };
    }));
  } catch (err) {
    logError_('searchInvoicesForReturn', err);
    return fail_(err.message);
  }
}

/** Customer-first search for the multi-invoice return workflow. */
function searchCustomersForReturn(token, query) {
  try {
    requirePermission_(token, 'returns', 'view');
    const q = sanitizeInput_(query).toLowerCase();
    if (!q) return fail_('Type a customer name, phone number, or customer ID.');

    const matches = activeRows_('CUSTOMERS')
      .filter(function (c) {
        return String(c['Customer ID'] || '').toLowerCase().indexOf(q) !== -1 ||
          String(c['Customer Name'] || '').toLowerCase().indexOf(q) !== -1 ||
          phoneMatchesSearch_(c['Phone'], q);
      })
      .sort(function (a, b) {
        const byName = String(a['Customer Name'] || '').localeCompare(String(b['Customer Name'] || ''));
        return byName || String(a['Customer ID'] || '').localeCompare(String(b['Customer ID'] || ''));
      })
      .slice(0, 30)
      .map(function (c) {
        return {
          customerId: c['Customer ID'],
          customerName: c['Customer Name'],
          phone: c['Phone'] || '',
          address: c['Address'] || '',
          currentDue: Number(c['Current Due']) || 0,
          status: c['Status'] || 'Active'
        };
      });

    return ok_(matches);
  } catch (err) {
    logError_('searchCustomersForReturn', err);
    return fail_(err.message);
  }
}

/**
 * Sales-style invoice list for one exact Customer ID. This endpoint is scoped
 * to returns:view so a returns operator does not also need broad sales:view.
 */
function getCustomerInvoicesForReturn(token, customerId) {
  try {
    requirePermission_(token, 'returns', 'view');
    const id = sanitizeInput_(customerId);
    if (!id) return fail_('Select a customer.');

    const customer = activeRows_('CUSTOMERS').filter(function (c) {
      return String(c['Customer ID'] || '') === id;
    })[0];
    if (!customer) return fail_('Customer not found.');

    const allSales = getAllRows_('SALES');
    const duplicateInvoiceIds = duplicateSalesInvoiceIdMap_(allSales);
    const sales = allSales.filter(function (s) {
      return !isDeleted_(s) && String(s['Customer ID'] || '') === id;
    });
    const invoiceIds = {};
    sales.forEach(function (s) { invoiceIds[String(s['Invoice ID'] || '')] = true; });

    const soldByInvoice = {};
    getAllRows_('SALE_ITEMS').forEach(function (si) {
      const invoiceId = String(si['Invoice ID'] || '');
      if (!invoiceIds[invoiceId]) return;
      if (!soldByInvoice[invoiceId]) soldByInvoice[invoiceId] = {};
      const productId = String(si['Product ID'] || '');
      soldByInvoice[invoiceId][productId] = (soldByInvoice[invoiceId][productId] || 0) + (Number(si['Quantity']) || 0);
    });

    const saleByInvoice = {};
    sales.forEach(function (sale) { saleByInvoice[String(sale['Invoice ID'] || '')] = sale; });
    const returnedByInvoice = {};
    activeSalesReturnItems_().forEach(function (ri) {
      const invoiceId = String(ri['Invoice ID'] || '');
      if (!invoiceIds[invoiceId] || duplicateInvoiceIds[invoiceId]) return;
      const parent = saleByInvoice[invoiceId];
      if (!parent) return;
      if (!returnedByInvoice[invoiceId]) returnedByInvoice[invoiceId] = { amount: 0, byProduct: {} };
      returnedByInvoice[invoiceId].amount = roundMoney_(
        returnedByInvoice[invoiceId].amount + economicReturnLineAmount_(ri, parent['Subtotal'], parent['Grand Total'])
      );
      const productId = String(ri['Product ID'] || '');
      returnedByInvoice[invoiceId].byProduct[productId] =
        (returnedByInvoice[invoiceId].byProduct[productId] || 0) + (Number(ri['Return Quantity']) || 0);
    });

    const needsSettlement = sales.some(function (s) { return (Number(s['Due Amount']) || 0) > 0.004; });
    const settlementState = needsSettlement && typeof customerSettlementState_ === 'function'
      ? customerSettlementState_(id)
      : null;

    const list = sales.map(function (s) {
      const invoiceId = String(s['Invoice ID'] || '');
      const duplicateInvoiceId = duplicateInvoiceIds[invoiceId] === true;
      const sold = soldByInvoice[invoiceId] || {};
      const returned = duplicateInvoiceId ? { amount: null, byProduct: {} } :
        (returnedByInvoice[invoiceId] || { amount: 0, byProduct: {} });
      const productIds = Object.keys(sold);
      const returnableQty = duplicateInvoiceId ? 0 : productIds.reduce(function (sum, productId) {
        return sum + Math.max(0, (sold[productId] || 0) - (returned.byProduct[productId] || 0));
      }, 0);
      const hasReturnedQty = !duplicateInvoiceId && productIds.some(function (productId) {
        return (returned.byProduct[productId] || 0) > 0;
      });
      let returnStatus = duplicateInvoiceId ? 'Integrity Error' : 'No Return';
      if (!duplicateInvoiceId && productIds.length && (hasReturnedQty || returned.amount > 0)) {
        returnStatus = returnableQty <= 0 ? 'Fully Returned' : 'Partially Returned';
      }

      const settlement = settlementState && typeof customerInvoiceSettlementSnapshotFromState_ === 'function'
        ? customerInvoiceSettlementSnapshotFromState_(s, settlementState)
        : null;
      const returnedAmount = duplicateInvoiceId ? null : roundMoney_(Number(returned.amount) || 0);
      return {
        invoiceId: invoiceId,
        date: safeDateOnly_(s['Date']),
        time: safeTimeOnly_(s['Time']),
        customerId: id,
        customerName: s['Customer Name'],
        customerPhone: s['Customer Phone'],
        grandTotal: Number(s['Grand Total']) || 0,
        paidAmount: settlement ? Number(settlement.paidAmount) || 0 : Number(s['Paid Amount']) || 0,
        dueAmount: settlement ? Number(settlement.dueAmount) || 0 : Number(s['Due Amount']) || 0,
        paymentStatus: settlement ? settlement.paymentStatus : s['Payment Status'],
        returnedAmount: returnedAmount,
        netSale: duplicateInvoiceId ? null : roundMoney_((Number(s['Grand Total']) || 0) - returnedAmount),
        returnStatus: returnStatus,
        returnableQty: returnableQty,
        duplicateInvoiceId: duplicateInvoiceId,
        selectable: !duplicateInvoiceId && returnableQty > 0
      };
    }).sort(function (a, b) {
      return String(b.date + ' ' + b.time).localeCompare(String(a.date + ' ' + a.time));
    });

    return ok_({
      customer: {
        customerId: customer['Customer ID'],
        customerName: customer['Customer Name'],
        phone: customer['Phone'] || '',
        address: customer['Address'] || '',
        currentDue: Number(customer['Current Due']) || 0,
        status: customer['Status'] || 'Active'
      },
      invoices: list
    });
  } catch (err) {
    logError_('getCustomerInvoicesForReturn', err);
    return fail_(err.message);
  }
}

/** Invoice + every line with Sold / Previously Returned / Available quantities, for the Return Cart. */
function getInvoiceForReturn(token, invoiceId) {
  try {
    requirePermission_(token, 'returns', 'view');
    const sale = findUniqueSalesRow_(invoiceId);
    if (!sale || isDeleted_(sale)) return fail_('Invoice not found or has been deleted.');

    const saleItems = getAllRows_('SALE_ITEMS').filter(function (i) { return i['Invoice ID'] === invoiceId; });
    const returnItems = activeSalesReturnItems_().filter(function (i) { return i['Invoice ID'] === invoiceId; });
    const subtotal = Number(sale['Subtotal']) || 0;
    const grandTotal = Number(sale['Grand Total']) || 0;

    const vendorSourcedByProduct = {};
    activeRows_('VENDOR_SOURCING').forEach(function (v) {
      if (v['Invoice ID'] !== invoiceId) return;
      const key = v['Product ID'];
      vendorSourcedByProduct[key] = (vendorSourcedByProduct[key] || 0) + (Number(v['Quantity']) || 0);
    });
    const bundleSnapshots = getSaleBundleSnapshot_(invoiceId, getAllRows_('SALE_BUNDLE_COMPONENTS'));

    const returnedByProduct = {};
    let previouslyReturnedAmount = 0;
    returnItems.forEach(function (ri) {
      const key = ri['Product ID'];
      returnedByProduct[key] = (returnedByProduct[key] || 0) + (Number(ri['Return Quantity']) || 0);
      previouslyReturnedAmount += economicReturnLineAmount_(ri, subtotal, grandTotal);
    });

    const soldByProduct = {};
    saleItems.forEach(function (si) {
      const key = si['Product ID'];
      if (!soldByProduct[key]) {
        soldByProduct[key] = {
          productId: si['Product ID'], name: si['Product Name'],
          unitPrice: Number(si['Unit Price']) || 0, soldQty: 0, grossValue: 0
        };
      }
      const qty = Number(si['Quantity']) || 0;
      soldByProduct[key].soldQty += qty;
      soldByProduct[key].grossValue += grossSaleItemLineTotal_(si);
    });

    const items = Object.keys(soldByProduct).map(function (key) {
      const si = soldByProduct[key];
      const already = returnedByProduct[key] || 0;
      const available = Math.max(0, si.soldQty - already);
      const vendorSourced = vendorSourcedByProduct[key] || 0;
      const grossUnitPrice = si.soldQty > 0 ? si.grossValue / si.soldQty : si.unitPrice;
      const effectiveUnitPrice = effectiveTransactionUnitPrice_(grossUnitPrice, subtotal, grandTotal);
      return {
        productId: si.productId, name: si.name, unitPrice: roundMoney_(effectiveUnitPrice),
        soldQty: si.soldQty, vendorSourcedQty: vendorSourced,
        previouslyReturnedQty: already,
        availableQty: available
      };
    });
    const settlement = typeof customerInvoiceSettlementSnapshot_ === 'function'
      ? customerInvoiceSettlementSnapshot_(sale['Invoice ID'])
      : null;
    const paidAmount = settlement ? Number(settlement.paidAmount) || 0 : Number(sale['Paid Amount']) || 0;
    const dueAmount = settlement ? Number(settlement.dueAmount) || 0 : Number(sale['Due Amount']) || 0;
    return ok_({
      invoiceId: sale['Invoice ID'], date: safeDateOnly_(sale['Date']), customerId: sale['Customer ID'],
      customerName: sale['Customer Name'], customerPhone: sale['Customer Phone'], customerAddress: sale['Customer Address'],
      grandTotal: grandTotal, paidAmount: paidAmount,
      paymentDetailVersion: String(sale['Payment Detail Version'] || ''),
      dueAmount: dueAmount, previouslyReturnedAmount: previouslyReturnedAmount,
      netSale: grandTotal - previouslyReturnedAmount,
      cashRefundAvailable: salesReturnCashRefundAvailable_(sale['Invoice ID'], paidAmount),
      items: items
    });
  } catch (err) {
    logError_('getInvoiceForReturn', err);
    return fail_(err.message);
  }
}

/** Normalizes return line condition ('Sellable' default, or 'Damaged'). */
function normalizeSalesReturnCondition_(raw) {
  const text = sanitizeInput_(raw);
  if (!text) return 'Sellable';
  const lower = text.toLowerCase();
  if (lower === 'sellable') return 'Sellable';
  if (lower === 'damaged') return 'Damaged';
  throw new Error('Return condition must be Sellable or Damaged.');
}

/** Return date must preserve document chronology. */
function assertSalesReturnDateNotBeforeSale_(returnDateStr, sale) {
  const saleDate = safeDateOnly_(sale && sale['Date']);
  if (saleDate && returnDateStr < saleDate) {
    throw new Error('Return date cannot be before invoice date ' + saleDate + '.');
  }
}

/**
 * Read-only preparation for one Sales Return. All rejectable business rules
 * belong here so callers can validate a whole batch before the first write.
 * options may provide pre-read/indexed rows and shared virtual stock state.
 */
function prepareSalesReturn_(payload, options) {
  const opts = options || {};
  if (!payload || !payload.invoiceId) throw new Error('No invoice selected.');
  if (!payload.items || !payload.items.length) throw new Error('Select at least one product to return.');
  if (payload.refundMethod !== 'Cash' && payload.refundMethod !== 'Store Credit') throw new Error('Choose a refund method.');

  const txDate = opts.txDate;
  if (!txDate || !txDate.dateStr) throw new Error('Return date was not resolved.');
  const dateStr = txDate.dateStr;

  const sale = opts.sale || findUniqueSalesRow_(payload.invoiceId);
  if (!sale || isDeleted_(sale)) throw new Error('Invoice not found or has been deleted.');
  if (String(sale['Payment Detail Version']) === '1') {
    const originalPayments = readSalePaymentBreakdown_(sale, opts.salePaymentRows || getAllRows_('SALE_PAYMENTS'));
    assertSalePaymentBookEvidence_(sale['Invoice ID'], originalPayments,
      opts.cashBookRows || getAllRows_('CASH_BOOK'),
      opts.bankBookRows || getAllRows_('BANK_BOOK'));
  }
  assertSalesReturnDateNotBeforeSale_(dateStr, sale);

  const saleItemsSource = opts.saleItems || getAllRows_('SALE_ITEMS');
  const returnItemsSource = opts.returnItems || activeSalesReturnItems_();
  const saleItems = saleItemsSource.filter(function (i) { return i['Invoice ID'] === payload.invoiceId; });
  const returnItemsSoFar = returnItemsSource.filter(function (i) { return i['Invoice ID'] === payload.invoiceId; });
  const saleSubtotal = Number(sale['Subtotal']) || 0;
  const saleGrandTotal = Number(sale['Grand Total']) || 0;
  const bundleSnapshots = getSaleBundleSnapshot_(payload.invoiceId, opts.bundleSnapshotRows || getAllRows_('SALE_BUNDLE_COMPONENTS'));

  const outstandingOwnQty = opts.outstandingOwnQtyByProduct || outstandingSaleOwnStockByProduct_(
    payload.invoiceId,
    saleItems,
    returnItemsSoFar,
    opts.consumptionRows,
    opts.vendorSourcingRows
  );

  const soldByProduct = {};
  saleItems.forEach(function (si) {
    const key = si['Product ID'];
    if (!soldByProduct[key]) {
      soldByProduct[key] = {
        productId: si['Product ID'], name: si['Product Name'],
        unitPrice: Number(si['Unit Price']) || 0, soldQty: 0, grossValue: 0
      };
    }
    const qty = Number(si['Quantity']) || 0;
    soldByProduct[key].soldQty += qty;
    soldByProduct[key].grossValue += grossSaleItemLineTotal_(si);
  });

  const returnedByProduct = {};
  const returnedValueByProduct = {};
  const priorVendorAbsorbedByProduct = {};
  returnItemsSoFar.forEach(function (ri) {
    const productId = ri['Product ID'];
    returnedByProduct[productId] = (returnedByProduct[productId] || 0) + (Number(ri['Return Quantity']) || 0);
    returnedValueByProduct[productId] = roundMoney_(
      (returnedValueByProduct[productId] || 0) + economicReturnLineAmount_(ri, saleSubtotal, saleGrandTotal)
    );
    priorVendorAbsorbedByProduct[productId] = (priorVendorAbsorbedByProduct[productId] || 0) + (Number(ri['Vendor Absorbed Qty']) || 0);
  });

  let totalReturnAmount = 0;
  const seenProduct = {};
  const validated = payload.items.map(function (item, idx) {
    const qty = Number(item.qty);
    if (!isValidNonNegativeNumber_(qty) || qty <= 0) throw new Error('Line ' + (idx + 1) + ': quantity must be greater than zero.');
    if (seenProduct[item.productId]) throw new Error('Duplicate product in return. Combine it into one line.');
    seenProduct[item.productId] = true;

    const soldRow = soldByProduct[item.productId];
    if (!soldRow) throw new Error((item.name || item.productId) + ' was not part of this invoice.');

    const alreadyReturned = returnedByProduct[item.productId] || 0;
    if (bundleSnapshots[item.productId] && !Number.isSafeInteger(qty)) throw new Error('Bundle return quantity must be whole sets.');
    const available = Math.max(0, soldRow.soldQty - alreadyReturned);
    if (qty > available) throw new Error(soldRow.name + ': only ' + available + ' available to return.');

    const grossUnitPrice = soldRow.soldQty > 0 ? soldRow.grossValue / soldRow.soldQty : soldRow.unitPrice;
    const effectiveUnitPrice = effectiveTransactionUnitPrice_(grossUnitPrice, saleSubtotal, saleGrandTotal);
    const returnableQty = available + alreadyReturned;
    const maxReturnValue = roundMoney_(returnableQty * effectiveUnitPrice);
    const alreadyReturnedValue = returnedValueByProduct[item.productId] || 0;
    const remainingReturnValue = Math.max(0, roundMoney_(maxReturnValue - alreadyReturnedValue));
    // Return Price is operator-editable, but the source invoice remains the
    // accounting ceiling. The browser may request a lower price; the server
    // rejects negative/invalid values and anything above the invoice's
    // effective post-discount unit price.
    const requestedUnitPrice = salesReturnRequestedUnitPrice_(item.price, effectiveUnitPrice, soldRow.name);
    const requestedLineTotal = roundMoney_(qty * requestedUnitPrice);
    const lineTotal = Math.min(requestedLineTotal, remainingReturnValue);
    const storedUnitPrice = qty > 0 ? lineTotal / qty : 0;
    totalReturnAmount = roundMoney_(totalReturnAmount + lineTotal);
    const condition = normalizeSalesReturnCondition_(item.condition);
    const priorOrig = opts.priorOriginalItemsByProduct && opts.priorOriginalItemsByProduct[String(item.productId)];
    return {
      productId: item.productId,
      name: soldRow.name,
      qty: qty,
      price: storedUnitPrice,
      lineTotal: lineTotal,
      productType: bundleSnapshots[item.productId] ? 'Bundle' : 'Standard',
      condition: condition,
      vendorAbsorbedQty: (opts.skipPhysicalRestoration && priorOrig) ? (Number(priorOrig['Vendor Absorbed Qty']) || 0) : 0,
      vendorAbsorbedCost: (opts.skipPhysicalRestoration && priorOrig) ? (Number(priorOrig['Vendor Absorbed Cost']) || 0) : 0
    };
  });

  // Cash is an operator-selected outgoing payment, not a reimbursement
  // ceiling derived from this invoice's prior collections. On an unpaid
  // invoice it must leave the customer's existing due unchanged.
  // Preserve cash collection evidence as informational data in return views.
  const productsById = opts.productsById || (function () {
    const map = {};
    activeRows_('PRODUCTS').forEach(function (p) { map[p['Product ID']] = p; });
    return map;
  })();
  const virtualProductStockById = opts.virtualProductStockById || {};
  // Return a visible set only once in the financial return sheet, but
  // restore *each physical component* at its original sale recipe ratio.
  // Damaged items NEVER return to sellable STOCK_LOTS or Current Stock and
  // keep original SALE_ITEM_LOTS COGS so Net Profit reflects the loss.
  const physicalRestorations = [];
  validated.forEach(function(v) {
    if (v.condition === 'Damaged') return;
    if (v.productType === 'Bundle') {
      const snapshot = bundleSnapshots[v.productId];
      if (!snapshot || !snapshot.components.length) throw new Error('Original component details for this bundle cannot be found.');
      snapshot.components.forEach(function(c) {
        physicalRestorations.push({productId:c.productId,sourceSaleProductId:v.productId,qty:v.qty*c.qtyPerSet});
      });
    } else {
      physicalRestorations.push({productId:v.productId,sourceSaleProductId:v.productId,qty:v.qty});
    }
  });
  const stockChanges = (opts.skipPhysicalRestoration ? [] : physicalRestorations).map(function(v) {
    const product = productsById[v.productId];
    if (!product) throw new Error('Original physical component no longer exists: '+v.productId);
    if (!Object.prototype.hasOwnProperty.call(virtualProductStockById,v.productId)) {
      virtualProductStockById[v.productId] = Number(product['Current Stock']) || 0;
    }
    const newStock = (Number(virtualProductStockById[v.productId]) || 0) + v.qty;
    virtualProductStockById[v.productId] = newStock;
    return {productId:v.productId,name:product['Product Name'],qty:v.qty,
      sourceSaleProductId:v.sourceSaleProductId,rowIndex:product._rowIndex,newStock:newStock};
  });
  const restorationVirtualState = opts.restorationVirtualState || {};
  const validatedByProduct = {};
  validated.forEach(function (v) { validatedByProduct[String(v.productId)] = v; });
  const restorationPlans = (opts.skipPhysicalRestoration ? [] : physicalRestorations).map(function(v){
    const product = productsById[v.productId];
    const rPlan = planSaleReturnRestoration_(payload.invoiceId,v.productId,product['Product Name'],v.qty,{
      saleItemLots:opts.consumptionRows,stockLots:opts.stockLots,
      products:opts.products || Object.keys(productsById).map(function(k){return productsById[k];}),
      lotsById:opts.lotsById,virtualState:restorationVirtualState,
      sourceSaleProductId:v.sourceSaleProductId,
      vendorSourcingRows:opts.vendorSourcingRows,
      priorVendorAbsorbedQty:priorVendorAbsorbedByProduct[v.productId] || 0
    });
    const targetLine = validatedByProduct[String(v.sourceSaleProductId)];
    if (targetLine && (Number(rPlan.vendorAbsorbedQty) || 0) > 0) {
      targetLine.vendorAbsorbedQty = (Number(targetLine.vendorAbsorbedQty) || 0) + (Number(rPlan.vendorAbsorbedQty) || 0);
      targetLine.vendorAbsorbedCost = roundMoney_((Number(targetLine.vendorAbsorbedCost) || 0) + (Number(rPlan.vendorAbsorbedCost) || 0));
    }
    return rPlan;
  });

  let customerId = sanitizeInput_(sale['Customer ID']);
  let creditCustomer = null;
  let needsCustomerResolution = false;
  if (payload.refundMethod === 'Store Credit') {
    if (!customerId) {
      if (opts.requireExistingCustomer) {
        throw new Error('Multi-invoice Store Credit requires an existing customer account.');
      }
      needsCustomerResolution = true;
    } else {
      const customers = opts.customers || getAllRows_('CUSTOMERS');
      creditCustomer = customers.filter(function (c) {
        return c['Customer ID'] === customerId && !isDeleted_(c);
      })[0];
      if (!creditCustomer || creditCustomer['Status'] === 'Inactive') {
        throw new Error('Customer not found or inactive. Reactivate the customer before issuing store credit.');
      }
    }
  }

  return {
    sale: sale,
    invoiceId: payload.invoiceId,
    customerId: customerId,
    creditCustomer: creditCustomer,
    needsCustomerResolution: needsCustomerResolution,
    refundMethod: payload.refundMethod,
    totalReturnAmount: totalReturnAmount,
    validatedItems: validated,
    stockChanges: stockChanges,
    dateStr: dateStr,
    txDate: txDate,
    reason: sanitizeInput_(payload.reason),
    notes: sanitizeInput_(payload.notes),
    restorationPlans: restorationPlans
  };
}

/** Apply a prepared native Sales Return. No business validation belongs here. */
function commitPreparedSalesReturn_(prepared, options) {
  const opts = options || {};
  const returnId = opts.returnId;
  if (!returnId) throw new Error('Return ID is required.');
  const now = opts.now || new Date();
  const actingUser = opts.actingUser;
  let customerId = prepared.customerId;
  let creditCustomer = prepared.creditCustomer;

  // Preserve legacy single-return behavior: a Store Credit return from a
  // named/phone walk-in can create/resolve a customer, but do it before the
  // return header and stock writes.
  if (prepared.refundMethod === 'Store Credit' && !customerId) {
    customerId = resolveOrCreateCustomer_(
      prepared.sale['Customer Name'], prepared.sale['Customer Phone'], prepared.sale['Customer Address']
    );
    creditCustomer = getAllRows_('CUSTOMERS').filter(function (c) {
      return c['Customer ID'] === customerId && !isDeleted_(c);
    })[0];
    if (!creditCustomer || creditCustomer['Status'] === 'Inactive') {
      throw new Error('Customer not found or inactive. Reactivate the customer before issuing store credit.');
    }
  }

  appendRow_('SALES_RETURN', {
    'Return ID': returnId,
    'Date': prepared.dateStr,
    'Invoice ID': prepared.invoiceId,
    'Customer ID': customerId,
    'Customer Name': prepared.sale['Customer Name'],
    'Customer Phone': prepared.sale['Customer Phone'],
    'Refund Method': prepared.refundMethod,
    'Total Return Amount': prepared.totalReturnAmount,
    'Reason': prepared.reason,
    'Notes': prepared.notes,
    'Processed By': actorName_(actingUser),
    'Created At': now,
    'Is Backdated': prepared.txDate.isBackdated,
    'Backdated Days': prepared.txDate.backdatedDays,
    'Backdated Reason': prepared.txDate.reason,
    'Batch ID': opts.batchId || '',
    'Return Operation ID': opts.operationId || ''
  });

  const returnItemRows = prepared.validatedItems.map(function (v) {
    return {
      'Return ID': returnId,
      'Invoice ID': prepared.invoiceId,
      'Product ID': v.productId,
      'Product Name': v.name,
      'Return Quantity': v.qty,
      'Return Price': v.price,
      'Line Total': v.lineTotal,
      'Pricing Basis': 'NetAfterInvoiceDiscount',
      'Sold Product Type': v.productType || 'Standard',
      'Condition': v.condition || 'Sellable',
      'Vendor Absorbed Qty': v.vendorAbsorbedQty || 0,
      'Vendor Absorbed Cost': v.vendorAbsorbedCost || 0
    };
  });
  const stockMovementRows = [];

  prepared.stockChanges.forEach(function (c, idx) {
    updateRowFields_('PRODUCTS', c.rowIndex, { 'Current Stock': c.newStock, 'Updated At': now });
    const plan = prepared.restorationPlans && prepared.restorationPlans[idx];
    const restored = plan
      ? applySaleReturnRestorationPlan_(plan, returnId)
      : restoreStockToLots_(prepared.invoiceId, c.productId, c.name, c.qty, returnId);
    restored.forEach(function (r) {
      stockMovementRows.push({
        'Movement ID': generateId_('STOCK_MOVEMENT'), 'Date': now, 'Product ID': c.productId,
        'Product Name': c.name, 'Type': 'Sales Return', 'Reference': returnId,
        'Quantity In': r.qty, 'Quantity Out': '', 'Balance Stock': c.newStock,
        'Notes': opts.batchId ? ('Batch ' + opts.batchId) : '', 'Lot ID': r.lotId,
          'Source Sale Product ID': c.sourceSaleProductId,
          'Source Consumption Link ID': r.sourceConsumptionLinkId || ''
      });
    });
  });
  appendRows_('SALES_RETURN_ITEMS', returnItemRows);
  appendRows_('STOCK_MOVEMENT', stockMovementRows);

  let newDue = null;
  if (prepared.refundMethod === 'Cash') {
    addCashBookEntry_({
      Type: 'Sales Return', Reference: returnId, Description: 'Cash refund for ' + prepared.invoiceId,
      Debit: prepared.totalReturnAmount, Credit: '', PaymentMethod: 'Cash', Date: prepared.dateStr
    });
  } else {
    newDue = opts.storeCreditBalanceAfter !== undefined
      ? roundMoney_(opts.storeCreditBalanceAfter)
      : roundMoney_((Number(creditCustomer['Current Due']) || 0) - prepared.totalReturnAmount);
    updateRowFields_('CUSTOMERS', creditCustomer._rowIndex, { 'Current Due': newDue });
    appendRow_('CUSTOMER_LEDGER', {
      'Ledger ID': generateId_('CUSTOMER_LEDGER'), 'Date': prepared.dateStr, 'Customer ID': customerId,
      'Customer Name': creditCustomer['Customer Name'], 'Type': 'Sales Return Credit', 'Reference': returnId,
      'Debit': '', 'Credit': prepared.totalReturnAmount, 'Balance': newDue,
      'Notes': 'Store credit for return ' + returnId + (opts.batchId ? ' (Batch ' + opts.batchId + ')' : ''),
      'Created By': actorName_(actingUser), 'Created At': now
    });
  }

  return { returnId: returnId, totalReturnAmount: prepared.totalReturnAmount, customerId: customerId, newDue: newDue };
}

/**
 * payload = {
 *   invoiceId, items: [{ productId, name, qty, price }],
 *   refundMethod: 'Cash' | 'Store Credit', reason, notes,
 *   date (optional, 'yyyy-MM-dd'), backdatedReason
 * }
 */
function completeReturn(token, payload) {
  let returnJournalIndex = -1;
  let returnJournalStage = '';
  const lock = LockService.getScriptLock();
  lock.waitLock(CONFIG.LOCK_TIMEOUT_MS);
  try {
    const actingUser = requirePermission_(token, 'returns', 'add');
    const requestedInvoiceId = sanitizeInput_(payload && payload.invoiceId);
    // Resolve idempotent replay BEFORE return-quantity validation: a
    // successful first attempt has already consumed the available quantity.
    const originalSale = requestedInvoiceId ? findUniqueSalesRow_(requestedInvoiceId) : null;
    const isSplitReturn = !!(originalSale && String(originalSale['Payment Detail Version']) === '1');
    const optionalRetOpId = sanitizeInput_(payload && payload.operationId);
    const useReturnJournal = isSplitReturn || !!optionalRetOpId;
    let operationId = '';
    let paymentHash = '';
    let postingActor = '';
    if (useReturnJournal) {
      operationId = optionalRetOpId;
      if (!/^[A-Za-z0-9_-]{12,100}$/.test(operationId)) {
        throw new Error('A stable return operation ID is required.');
      }
      postingActor = String(actingUser['User ID'] || actorName_(actingUser));
      paymentHash = salePostingPayloadHash_({operationType:'Return',invoiceId:requestedInvoiceId,payload:payload});
      const prior = getAllRows_('SALE_POSTING_JOURNAL').filter(function (row) {
        return String(row['Operation ID']) === operationId;
      });
      if (prior.length > 1) throw new Error('Duplicate return journal. Needs Review.');
      if (prior.length) {
        const journal = prior[0];
        if (String(journal['Operation Type']) !== 'Return' ||
            String(journal['Actor']) !== postingActor ||
            String(journal['Invoice ID']) !== requestedInvoiceId) {
          throw new Error('Conflicting refund operation ID.');
        }
        if (salePostingJournalDecision_(journal,paymentHash) !== 'replay') {
          throw new Error('Refund operation interrupted. Needs Review; do not repost.');
        }
        const posted = getAllRows_('SALES_RETURN').filter(function (row) {
          return String(row['Return Operation ID']) === operationId &&
            String(row['Invoice ID']) === requestedInvoiceId && !isDeleted_(row);
        });
        if (posted.length !== 1) throw new Error('Committed refund is missing or ambiguous. Needs Review.');
        if ((Number(posted[0]['Edit Version']) || 0) > 0)
          throw new Error('Original refund has been corrected. Reload return history; do not replay the original request.');
        return ok_({returnId:posted[0]['Return ID'],
          totalReturnAmount:Number(posted[0]['Total Return Amount'])||0,
          customerId:posted[0]['Customer ID']||'',newDue:null});
      }
    }

    requireActiveCashSession_();
    const txDate = resolveTransactionDate_(token, 'returns', payload && payload.date, payload && payload.backdatedReason, 'Return');
    const prepared = prepareSalesReturn_(payload, { txDate: txDate });
    if (useReturnJournal) {
      const now = new Date();
      appendRow_('SALE_POSTING_JOURNAL',{
        'Operation ID':operationId,'Operation Type':'Return',
        'Payload Hash':paymentHash,'Invoice ID':prepared.invoiceId,
        State:'Writing','Last Completed Stage':'Validated',
        Actor:postingActor,'Created At':now,'Updated At':now,Error:''
      });
      returnJournalIndex = findRowIndex_('SALE_POSTING_JOURNAL','Operation ID',operationId);
      if (returnJournalIndex < 2) throw new Error('Refund journal reservation missing.');
      returnJournalStage = 'Validated';
    }
    const returnId = generateId_('SALES_RETURN');
    const completed = commitPreparedSalesReturn_(prepared, {
      returnId: returnId,
      batchId: '',
      operationId: operationId,
      actingUser: actingUser,
      now: new Date()
    });
    if (returnJournalIndex >= 2) {
      updateRowFields_('SALE_POSTING_JOURNAL',returnJournalIndex,{
        State:'Committed','Last Completed Stage':returnId,'Updated At':new Date()
      });
      returnJournalStage = 'Committed';
    }
    return ok_(completed);
  } catch (err) {
    if (returnJournalIndex >= 2) {
      try {
        updateRowFields_('SALE_POSTING_JOURNAL',returnJournalIndex,{
          State:'Needs Review','Last Completed Stage':returnJournalStage,
          'Updated At':new Date(),Error:String(err && err.message || err)
        });
      } catch (journalError) { logError_('completeReturnJournal',journalError); }
    }
    logError_('completeReturn', err);
    return fail_(err.message);
  } finally {
    lock.releaseLock();
  }
}

/** Derive a readable grouping ID without introducing a second counter. */
function deriveSalesReturnBatchId_(firstReturnId) {
  const match = String(firstReturnId || '').match(/(\d+)$/);
  if (!match) throw new Error('Unable to derive Sales Return Batch ID.');
  return 'SRB-' + match[1];
}

/**
 * One operator action spanning several source invoices for the same customer.
 * Every child is still a normal native Sales Return; Batch ID is metadata only.
 * Supports both legacy and Payment Detail Version 1 (including split-payment)
 * invoices with payment book integrity verification and auditable batch
 * idempotency via SALE_POSTING_JOURNAL.
 */
function completeReturnBatch(token, payload) {
  const lock = LockService.getScriptLock();
  lock.waitLock(CONFIG.LOCK_TIMEOUT_MS);
  let batchId = '';
  const completedReturnIds = [];
  let batchJournalIndex = -1;
  let batchJournalStage = '';
  try {
    const actingUser = requirePermission_(token, 'returns', 'add');

    const invoiceReturns = payload && Array.isArray(payload.invoiceReturns) ? payload.invoiceReturns : [];
    if (invoiceReturns.length < 2 || invoiceReturns.length > 50) {
      throw new Error('Select between 2 and 50 invoices for a batch return.');
    }
    if (payload.refundMethod !== 'Cash' && payload.refundMethod !== 'Store Credit') {
      throw new Error('Choose a refund method.');
    }

    let lineCount = 0;
    const seenInvoice = {};
    invoiceReturns.forEach(function (child, idx) {
      const invoiceId = sanitizeInput_(child && child.invoiceId);
      if (!invoiceId) throw new Error('Batch line ' + (idx + 1) + ': invoice is required.');
      if (seenInvoice[invoiceId]) throw new Error('Duplicate invoice in batch: ' + invoiceId + '.');
      seenInvoice[invoiceId] = true;
      if (!child.items || !child.items.length) throw new Error(invoiceId + ': select at least one product to return.');
      lineCount += child.items.length;
    });
    if (lineCount > 250) throw new Error('A batch return can contain at most 250 product lines.');

    // Resolve idempotent replay BEFORE return-quantity validation: a
    // successful first attempt has already consumed the available quantities.
    const operationId = sanitizeInput_(payload && payload.operationId);
    const useBatchJournal = !!operationId;
    let batchHash = '';
    let postingActor = '';
    if (useBatchJournal) {
      if (!/^[A-Za-z0-9_-]{12,100}$/.test(operationId)) {
        throw new Error('A stable return batch operation ID is required.');
      }
      postingActor = String(actingUser['User ID'] || actorName_(actingUser));
      batchHash = salePostingPayloadHash_({ operationType: 'ReturnBatch', payload: payload });
      const prior = getAllRows_('SALE_POSTING_JOURNAL').filter(function (row) {
        return String(row['Operation ID']) === operationId;
      });
      if (prior.length > 1) throw new Error('Duplicate return batch journal. Needs Review.');
      if (prior.length) {
        const journal = prior[0];
        if (String(journal['Operation Type']) !== 'ReturnBatch' ||
            String(journal['Actor']) !== postingActor) {
          throw new Error('Conflicting return batch operation ID.');
        }
        if (salePostingJournalDecision_(journal, batchHash) !== 'replay') {
          throw new Error('Return batch operation interrupted. Needs Review; do not repost.');
        }
        const committedBatchId = String(journal['Last Completed Stage'] || '');
        const posted = getAllRows_('SALES_RETURN').filter(function (row) {
          return String(row['Batch ID'] || '') === committedBatchId && !isDeleted_(row);
        });
        if (!committedBatchId || posted.length !== invoiceReturns.length) {
          throw new Error('Committed return batch is missing or ambiguous. Needs Review.');
        }
        if (posted.some(function (row) { return (Number(row['Edit Version']) || 0) > 0; })) {
          throw new Error('Original return batch has been corrected. Reload return history; do not replay the original request.');
        }
        const postedByInvoice = {};
        posted.forEach(function (row) { postedByInvoice[String(row['Invoice ID'])] = row; });
        const replayReturnIds = [];
        const replayChildren = [];
        let replayTotal = 0;
        invoiceReturns.forEach(function (child) {
          const invId = sanitizeInput_(child.invoiceId);
          const row = postedByInvoice[invId];
          if (!row) throw new Error('Committed return batch is missing invoice ' + invId + '. Needs Review.');
          const amt = Number(row['Total Return Amount']) || 0;
          replayReturnIds.push(row['Return ID']);
          replayTotal = roundMoney_(replayTotal + amt);
          replayChildren.push({
            returnId: row['Return ID'],
            invoiceId: invId,
            totalReturnAmount: amt
          });
        });
        return ok_({
          batchId: committedBatchId,
          returnIds: replayReturnIds,
          totalReturnAmount: replayTotal,
          childReturns: replayChildren
        });
      }
    }

    requireActiveCashSession_();
    const txDate = resolveTransactionDate_(token, 'returns', payload.date, payload.backdatedReason, 'Return');

    // Read once, index once. This keeps multi-invoice validation bounded and
    // lets every child share the same virtual stock/restoration state.
    const allSales = getAllRows_('SALES');
    const salesById = {};
    allSales.forEach(function (row) {
      const id = String(row['Invoice ID'] || '');
      if (!salesById[id]) salesById[id] = [];
      salesById[id].push(row);
    });
    const allSaleItems = getAllRows_('SALE_ITEMS');
    const allReturnItems = activeSalesReturnItems_();
    const activeProducts = activeRows_('PRODUCTS');
    const productsById = {};
    activeProducts.forEach(function (row) { productsById[row['Product ID']] = row; });
    const consumptionRows = getAllRows_('SALE_ITEM_LOTS');
    const stockLots = getAllRows_('STOCK_LOTS');
    const vendorSourcingRows = getAllRows_('VENDOR_SOURCING');
    const bundleSnapshotRows = getAllRows_('SALE_BUNDLE_COMPONENTS');
    const lotsById = {};
    stockLots.forEach(function (row) { lotsById[row['Lot ID']] = row; });
    const customers = payload.refundMethod === 'Store Credit' ? getAllRows_('CUSTOMERS') : [];

    let commonCustomerId = '';
    const salesForChildren = [];
    invoiceReturns.forEach(function (child) {
      const invoiceId = sanitizeInput_(child.invoiceId);
      const matches = salesById[invoiceId] || [];
      if (matches.length > 1) {
        throw new Error('Duplicate invoice ID detected: ' + invoiceId + '. This invoice must be repaired before Return actions can continue.');
      }
      const sale = matches[0];
      if (!sale || isDeleted_(sale)) throw new Error(invoiceId + ': invoice not found or has been deleted.');
      const customerId = sanitizeInput_(sale['Customer ID']);
      if (!customerId) {
        throw new Error('Multi-invoice returns require a customer account. Walk-in invoices must be returned one invoice at a time.');
      }
      if (!commonCustomerId) commonCustomerId = customerId;
      if (customerId !== commonCustomerId) throw new Error('All selected invoices must belong to the same customer.');
      salesForChildren.push(sale);
    });

    const hasVersionedSale = salesForChildren.some(function (sale) {
      return String(sale['Payment Detail Version']) === '1';
    });
    const salePaymentRows = hasVersionedSale ? getAllRows_('SALE_PAYMENTS') : null;
    const cashBookRows = hasVersionedSale ? getAllRows_('CASH_BOOK') : null;
    const bankBookRows = hasVersionedSale ? getAllRows_('BANK_BOOK') : null;

    if (payload.refundMethod === 'Store Credit') {
      const customer = customers.filter(function (row) {
        return row['Customer ID'] === commonCustomerId && !isDeleted_(row);
      })[0];
      if (!customer || customer['Status'] === 'Inactive') {
        throw new Error('Customer not found or inactive. Reactivate the customer before issuing store credit.');
      }
    }

    const virtualProductStockById = {};
    const restorationVirtualState = {};
    const preparedChildren = invoiceReturns.map(function (child, idx) {
      return prepareSalesReturn_({
        invoiceId: sanitizeInput_(child.invoiceId),
        items: child.items,
        refundMethod: payload.refundMethod,
        reason: payload.reason,
        notes: payload.notes
      }, {
        txDate: txDate,
        sale: salesForChildren[idx],
        saleItems: allSaleItems,
        returnItems: allReturnItems,
        productsById: productsById,
        products: activeProducts,
        virtualProductStockById: virtualProductStockById,
        restorationVirtualState: restorationVirtualState,
        consumptionRows: consumptionRows,
        stockLots: stockLots,
        lotsById: lotsById,
        vendorSourcingRows: vendorSourcingRows,
        bundleSnapshotRows: bundleSnapshotRows,
        salePaymentRows: salePaymentRows,
        cashBookRows: cashBookRows,
        bankBookRows: bankBookRows,
        customers: customers,
        requireExistingCustomer: true
      });
    });

    const now = new Date();
    if (useBatchJournal) {
      appendRow_('SALE_POSTING_JOURNAL', {
        'Operation ID': operationId,
        'Operation Type': 'ReturnBatch',
        'Payload Hash': batchHash,
        'Invoice ID': preparedChildren.map(function (p) { return p.invoiceId; }).join(','),
        State: 'Writing',
        'Last Completed Stage': 'Validated',
        Actor: postingActor,
        'Created At': now,
        'Updated At': now,
        Error: ''
      });
      batchJournalIndex = findRowIndex_('SALE_POSTING_JOURNAL', 'Operation ID', operationId);
      if (batchJournalIndex < 2) throw new Error('Return batch journal reservation missing.');
      batchJournalStage = 'Validated';
    }

    // ID allocation happens only after every rejectable validation has passed.
    const returnIds = preparedChildren.map(function () { return generateId_('SALES_RETURN'); });
    batchId = deriveSalesReturnBatchId_(returnIds[0]);
    let runningDue = null;
    if (payload.refundMethod === 'Store Credit') {
      const customer = preparedChildren[0].creditCustomer;
      runningDue = roundMoney_(Number(customer['Current Due']) || 0);
    }

    let totalReturnAmount = 0;
    const childResults = [];
    preparedChildren.forEach(function (prepared, idx) {
      const commitOptions = {
        returnId: returnIds[idx],
        batchId: batchId,
        operationId: operationId ? (operationId + ':' + prepared.invoiceId) : '',
        actingUser: actingUser,
        now: now
      };
      if (prepared.refundMethod === 'Store Credit') {
        runningDue = roundMoney_(runningDue - prepared.totalReturnAmount);
        commitOptions.storeCreditBalanceAfter = runningDue;
      }
      const childResult = commitPreparedSalesReturn_(prepared, commitOptions);
      completedReturnIds.push(childResult.returnId);
      totalReturnAmount = roundMoney_(totalReturnAmount + prepared.totalReturnAmount);
      childResults.push({
        returnId: childResult.returnId,
        invoiceId: prepared.invoiceId,
        totalReturnAmount: prepared.totalReturnAmount
      });
    });

    if (batchJournalIndex >= 2) {
      updateRowFields_('SALE_POSTING_JOURNAL', batchJournalIndex, {
        State: 'Committed',
        'Last Completed Stage': batchId,
        'Updated At': new Date()
      });
      batchJournalStage = 'Committed';
    }

    return ok_({
      batchId: batchId,
      returnIds: returnIds,
      totalReturnAmount: totalReturnAmount,
      childReturns: childResults
    });
  } catch (err) {
    if (batchJournalIndex >= 2 && batchJournalStage !== 'Committed') {
      try {
        updateRowFields_('SALE_POSTING_JOURNAL', batchJournalIndex, {
          State: 'Needs Review',
          'Last Completed Stage': batchId ? (batchId + ':' + completedReturnIds.join(',')) : batchJournalStage,
          'Updated At': new Date(),
          Error: String(err && err.message || err)
        });
      } catch (journalError) { logError_('completeReturnBatchJournal', journalError); }
    }
    let message = err.message;
    if (batchId) {
      message += ' Batch ' + batchId + ' write phase did not complete normally.';
      if (completedReturnIds.length) message += ' Completed child returns: ' + completedReturnIds.join(', ') + '.';
      message += ' Review the batch before retrying.';
    }
    logError_('completeReturnBatch', err);
    return fail_(message);
  } finally {
    lock.releaseLock();
  }
}

function getReturnBatchDetail(token, batchId) {
  try {
    requirePermission_(token, 'returns', 'view');
    const id = sanitizeInput_(batchId);
    if (!id) return fail_('Batch ID is required.');
    const headers = getAllRows_('SALES_RETURN').filter(function (row) {
      return !isDeleted_(row) && String(row['Batch ID'] || '') === id;
    });
    if (!headers.length) return fail_('Return batch not found.');
    headers.sort(function (a, b) { return String(a['Created At']).localeCompare(String(b['Created At'])); });
    const headerIds = {};
    headers.forEach(function (row) { headerIds[row['Return ID']] = true; });
    const allItems = activeSalesReturnItems_().filter(function (row) { return !!headerIds[row['Return ID']]; });
    const children = headers.map(function (header) {
      return {
        header: header,
        items: allItems.filter(function (item) { return item['Return ID'] === header['Return ID']; })
      };
    });
    const batchTotal = headers.reduce(function (sum, row) {
      return roundMoney_(sum + (Number(row['Total Return Amount']) || 0));
    }, 0);
    return ok_({
      batchId: id,
      customerId: headers[0]['Customer ID'] || '',
      customerName: headers[0]['Customer Name'] || '',
      customerPhone: headers[0]['Customer Phone'] || '',
      date: safeDateOnly_(headers[0]['Date']),
      refundMethod: headers[0]['Refund Method'] || '',
      reason: headers[0]['Reason'] || '',
      notes: headers[0]['Notes'] || '',
      batchTotal: batchTotal,
      children: children
    });
  } catch (err) {
    logError_('getReturnBatchDetail', err);
    return fail_(err.message);
  }
}

function getReturnHistory(token) {
  try {
    requirePermission_(token, 'returns', 'view');
    const returns = activeRows_('SALES_RETURN')
      .sort(function (a, b) { return String(b['Created At']).localeCompare(String(a['Created At'])); });
    return ok_(returns);
  } catch (err) {
    logError_('getReturnHistory', err);
    return fail_(err.message);
  }
}

function getReturnDetail(token, returnId) {
  try {
    requirePermission_(token, 'returns', 'view');
    const matches = getAllRows_('SALES_RETURN').filter(function (r) { return String(r['Return ID']) === String(returnId); });
    if (matches.length > 1) return fail_('Duplicate Return ID: record needs review.');
    const header = matches[0];
    if (!header || isDeleted_(header)) return fail_('Return not found.');
    const items = activeSalesReturnItems_().filter(function (i) { return String(i['Return ID']) === String(returnId); });
    return ok_({ header: header, items: items });
  } catch (err) {
    logError_('getReturnDetail', err);
    return fail_(err.message);
  }
}


/** Existing completed Sales Return, isolated for authorized correction. Read-only. */
function getReturnForEdit(token, returnId) {
  try {
    requirePermission_(token, 'returns', 'edit');
    const id = sanitizeInput_(returnId);
    if (!id) return fail_('Return ID is required.');
    const matches = getAllRows_('SALES_RETURN').filter(function (r) { return String(r['Return ID']) === id; });
    if (matches.length !== 1) return fail_(matches.length ? 'Duplicate Return ID: record needs review.' : 'Return not found.');
    const header = matches[0];
    if (isDeleted_(header)) return fail_('This return has been deleted.');
    const items = activeSalesReturnItems_().filter(function (row) { return String(row['Return ID']) === id; });
    if (!items.length) return fail_('Return has no active item lines. Needs Review.');
    const invoiceResult = getInvoiceForReturn(token, String(header['Invoice ID']));
    if (!invoiceResult || invoiceResult.success !== true) return fail_((invoiceResult && invoiceResult.message) || 'Source invoice unavailable.');
    return ok_({
      header: header,
      items: items,
      invoice: invoiceResult.data,
      version: Math.max(0, Number(header['Edit Version']) || 0),
      editable: true
    });
  } catch (err) {
    logError_('getReturnForEdit', err);
    return fail_(err.message);
  }
}


/**
 * Single native Sales Return correction planner. Every rejectable rule runs
 * before the journal reservation and before the first Sheets business write.
 * Edit excludes its own historical return from invoice return caps, while
 * the exact source-lot inverse is planned separately.
 */
function prepareSalesReturnChange_(token, returnId, requested, mode) {
  const payload = requested || {};
  const id = sanitizeInput_(returnId);
  if (mode !== 'Edit' && mode !== 'Delete') throw new Error('Unsupported return correction operation.');
  if (!id) throw new Error('Return ID is required.');
  const matches = getAllRows_('SALES_RETURN').filter(function(r){ return String(r['Return ID']) === id; });
  if (matches.length !== 1) throw new Error(matches.length ? 'Duplicate Sales Return ID. Needs Review.' : 'Sales Return not found.');
  const original = matches[0];
  if (isDeleted_(original)) throw new Error('This Sales Return was deleted.');
  const actingUser = mode === 'Delete'
    ? requireDeletePermission_(token, 'returns', original['Date'])
    : requirePermission_(token, 'returns', 'edit');
  requireActiveCashSession_();

  // A correction of an earlier session cannot rewrite a closed drawer.
  const sessions = getAllRows_('CASH_SESSIONS');
  if (sessions.length && typeof findSessionForTimestamp_ === 'function') {
    const historicalSession = findSessionForTimestamp_(sessions, original['Created At']);
    if (!historicalSession || historicalSession['Status'] !== 'Open')
      throw new Error('Original return Cash Session is closed. Manual reconciliation required.');
  }
  const expectedVersion = Number(original['Edit Version']) || 0;
  if (payload.expectedVersion !== undefined && Number(payload.expectedVersion) !== expectedVersion)
    throw new Error('Sales Return changed since it was opened. Reload before correcting.');
  const editReason = sanitizeInput_(mode === 'Delete' ? payload.reason : payload.editReason);
  if (!editReason) throw new Error(mode + ' reason is required.');
  if (payload.operationId !== undefined && !/^[A-Za-z0-9_-]{12,100}$/.test(String(payload.operationId)))
    throw new Error('Valid immutable return correction operation ID required.');
  const invoiceId = String(original['Invoice ID']);
  const sale = findUniqueSalesRow_(invoiceId);
  if (!sale || isDeleted_(sale)) throw new Error('Source invoice is missing or deleted. Needs Review.');
  const originalItems = activeSalesReturnItems_().filter(function(i){return String(i['Return ID']) === id;});
  if (!originalItems.length) throw new Error('Return has no active product lines. Needs Review.');
  const oldAmount = roundMoney_(Number(original['Total Return Amount']) || 0);
  const method = String(original['Refund Method'] || '');
  let moneyUndo;
  if (method === 'Cash') {
    const cash = activeRows_('CASH_BOOK').filter(function(row){
      return String(row['Reference']) === id && row['Type'] === 'Sales Return';
    });
    if (cash.length !== 1 || Math.abs((Number(cash[0]['Debit']) || 0) - oldAmount) > 0.005 ||
        Number(cash[0]['Credit'] || 0) !== 0)
      throw new Error('Original Cash refund evidence is missing or inconsistent. Needs Review.');
    moneyUndo = {kind:'Cash',rowIndex:cash[0]._rowIndex,amount:oldAmount};
  } else if (method === 'Store Credit') {
    const credits = activeRows_('CUSTOMER_LEDGER').filter(function(row){
      return String(row['Reference']) === id && row['Type'] === 'Sales Return Credit';
    });
    if (credits.length !== 1 || Math.abs((Number(credits[0]['Credit']) || 0) - oldAmount) > 0.005)
      throw new Error('Original Store Credit evidence is missing or inconsistent. Needs Review.');
    const credit = credits[0], customerId = String(original['Customer ID'] || '');
    if (!customerId || String(credit['Customer ID']) !== customerId)
      throw new Error('Store Credit customer attribution mismatch. Needs Review.');
    // Until dependent settlement replay is audited, disallow all later
    // customer transactions instead of silently reassigning used credit.
    const later = activeRows_('CUSTOMER_LEDGER').some(function(row){
      return String(row['Customer ID']) === customerId && row._rowIndex > credit._rowIndex;
    });
    if (later) throw new Error('Later customer settlement/ledger entries exist; reconcile Store Credit first.');
    const customerMatches = activeRows_('CUSTOMERS').filter(function(row){return String(row['Customer ID']) === customerId;});
    if (customerMatches.length !== 1) throw new Error('Store Credit customer missing or ambiguous. Needs Review.');
    moneyUndo = {kind:'Store Credit',rowIndex:credit._rowIndex,customer:customerMatches[0],
      customerId:customerId,amount:oldAmount};
  } else {
    throw new Error('Unsupported historical refund method. Needs Review.');
  }
  const otherReturnHeaders = activeRows_('SALES_RETURN').filter(function(row){return String(row['Invoice ID']) === invoiceId && String(row['Return ID']) !== id;});
  if (mode === 'Edit' && String(original['Batch ID'] || '')) {
    // The batch workflow stores one refund method on its shared summary.
    // Changing just one child to a different method would misstate that
    // summary and create an unsupported mixed-method batch. Fail BEFORE
    // posting any cash, customer credit, stock or journal changes.
    const siblings = activeRows_('SALES_RETURN').filter(function(row) {
      return String(row['Batch ID'] || '') === String(original['Batch ID']) &&
        String(row['Return ID']) !== id;
    });
    if (siblings.some(function(row) { return String(row['Refund Method'] || '') !== String(payload.refundMethod || ''); })) {
      throw new Error('Mixed-method Sales Return batch is not supported. Correct each child using the batch refund method, or resolve sibling returns first.');
    }
  }
  const otherReturnIds = {};
  otherReturnHeaders.forEach(function(row){otherReturnIds[String(row['Return ID'])]=true;});
  const otherReturnItems = activeSalesReturnItems_().filter(function(row){return !!otherReturnIds[String(row['Return ID'])];});
  let stockUndo = null, replacement = null, needsStockChange = mode === 'Delete', newDate = safeDateOnly_(original['Date']);
  if (mode === 'Edit') {
    if (!Array.isArray(payload.items) || !payload.items.length) throw new Error('Return correction requires at least one item.');
    if (payload.refundMethod !== 'Cash' && payload.refundMethod !== 'Store Credit')
      throw new Error('Choose a valid return refund method.');
    const oldQty = {}, newQty = {};
    originalItems.forEach(function(i){
      const cond = normalizeSalesReturnCondition_(i['Condition']);
      const k = String(i['Product ID']) + '|' + cond;
      oldQty[k] = (oldQty[k] || 0) + Number(i['Return Quantity'] || 0);
    });
    payload.items.forEach(function(i){
      const cond = normalizeSalesReturnCondition_(i.condition);
      const k = String(i.productId) + '|' + cond;
      newQty[k] = (newQty[k] || 0) + Number(i.qty || 0);
    });
    const keys=Object.keys(oldQty).concat(Object.keys(newQty));
    needsStockChange = keys.some(function(k){return Math.abs((oldQty[k] || 0)-(newQty[k] || 0)) > 1e-8;});
    if (payload.date && safeDateOnly_(payload.date) !== newDate) {
      newDate = resolveEditedTransactionDate_(token,'returns',payload.date,original['Date'],payload.backdatedReason,'Sales Return Edit');
    }
    if (payload.refundMethod === 'Store Credit' && !String(sale['Customer ID'] || ''))
      throw new Error('Editing to Store Credit requires an existing customer account.');
    const currentProducts = getAllRows_('PRODUCTS');
    const saleItems = getAllRows_('SALE_ITEMS');
    const currentConsumptions = getAllRows_('SALE_ITEM_LOTS');
    const currentLots = getAllRows_('STOCK_LOTS');
    const vProducts = currentProducts.map(function(r){return Object.assign({},r);});
    const vConsumptions = currentConsumptions.map(function(r){return Object.assign({},r);});
    const vLots = currentLots.map(function(r){return Object.assign({},r);});
    if (needsStockChange) {
      stockUndo = planSalesReturnStockUndo_(id,{});
      stockUndo.productDeltas.forEach(function(g){
        const row=vProducts.filter(function(r){return r._rowIndex===g.rowIndex;})[0];
        if (row) row['Current Stock']=g.newStock;
      });
      stockUndo.lotDeltas.forEach(function(g){
        const row=vLots.filter(function(r){return r._rowIndex===g.rowIndex;})[0];
        if (row) row['Remaining Quantity']=g.newRemaining;
      });
      stockUndo.saleConsumptionDeltas.forEach(function(g){
        const row=vConsumptions.filter(function(r){return r._rowIndex===g.rowIndex;})[0];
        if (row) row['Quantity']=g.newQuantity;
      });
    }
    const productsById={};
    vProducts.forEach(function(p){productsById[String(p['Product ID'])]=p;});
    // For price/method-only edits the source lots are not touched. The
    // previously returned owned quantity must still count as returnable.
    let availableOwn = null;
    if (!needsStockChange) {
      availableOwn = outstandingSaleOwnStockByProduct_(invoiceId,saleItems,otherReturnItems,currentConsumptions,getAllRows_('VENDOR_SOURCING'));
      originalItems.forEach(function(i){
        const pid = String(i['Product ID']);
        if (normalizeSalesReturnCondition_(i['Condition']) !== 'Damaged') {
          availableOwn[pid] = (availableOwn[pid] || 0) + Number(i['Return Quantity'] || 0);
        }
      });
    }
    const priorOriginalItemsByProduct = {};
    originalItems.forEach(function (i) { priorOriginalItemsByProduct[String(i['Product ID'])] = i; });
    replacement = prepareSalesReturn_({
      invoiceId:invoiceId,items:payload.items,refundMethod:payload.refundMethod,
      reason:payload.reason,notes:payload.notes
    },{
      txDate:{dateStr:newDate,isBackdated:newDate!==safeDateOnly_(original['Date']),
        backdatedDays:0,reason:sanitizeInput_(payload.backdatedReason)},
      sale:sale,saleItems:saleItems,returnItems:otherReturnItems,
      products:vProducts,productsById:productsById,consumptionRows:vConsumptions,stockLots:vLots,
      vendorSourcingRows:getAllRows_('VENDOR_SOURCING'),
      skipPhysicalRestoration:!needsStockChange,
      outstandingOwnQtyByProduct:availableOwn,
      priorOriginalItemsByProduct:priorOriginalItemsByProduct
    });
  } else {
    stockUndo = planSalesReturnStockUndo_(id,{});
  }
  return {original:original,originalItems:originalItems,invoiceId:invoiceId,sale:sale,
    moneyUndo:moneyUndo,stockUndo:stockUndo,replacement:replacement,
    needsStockChange:needsStockChange,mode:mode,reason:editReason,
    version:expectedVersion,newDate:newDate,actingUser:actingUser};
}


/**
 * Emits the positive portion of a replacement return after exact stock
 * inverse has already been committed within the same locked journal write.
 */
function applyPreparedSalesReturnStockForCorrection_(prepared, returnId, now) {
  const movementRows=[];
  (prepared.stockChanges || []).forEach(function(change,index){
    updateRowFields_('PRODUCTS',change.rowIndex,{'Current Stock':change.newStock,'Updated At':now});
    const plan=prepared.restorationPlans && prepared.restorationPlans[index];
    const restored=plan ? applySaleReturnRestorationPlan_(plan,returnId)
      : restoreStockToLots_(prepared.invoiceId,change.productId,change.name,change.qty,returnId);
    restored.forEach(function(row){
      movementRows.push({
        'Movement ID':generateId_('STOCK_MOVEMENT'),
        'Date':now,'Product ID':change.productId,'Product Name':change.name,
        'Type':'Sales Return','Reference':returnId,
        'Quantity In':row.qty,'Quantity Out':'','Balance Stock':change.newStock,
        'Lot ID':row.lotId,'Source Sale Product ID':change.sourceSaleProductId,
        'Source Consumption Link ID':row.sourceConsumptionLinkId || '',
        'Notes':'Reposted corrected Sales Return'
      });
    });
  });
  if (movementRows.length) appendRows_('STOCK_MOVEMENT',movementRows);
}

/**
 * Journal ownership is keyed to both a Return ID and invoice. Never start
 * another correction when an earlier transaction is in an ambiguous stage.
 */
function salesReturnCorrectionPriorJournal_(token, returnId, operationId, operationType, payload) {
  const user = requirePermission_(token,'returns',operationType === 'ReturnEdit'?'edit':'view');
  const actor=String(user['User ID'] || actorName_(user));
  const hash=salePostingPayloadHash_({operationType:operationType,returnId:returnId,payload:payload});
  const journals=getAllRows_('SALE_POSTING_JOURNAL');
  const prior=journals.filter(function(r){return String(r['Operation ID'])===operationId;});
  if (prior.length>1) throw new Error('Duplicate correction operation ID. Needs Review.');
  const otherPending=journals.some(function(r){
    return String(r['Return ID'] || '')===returnId && String(r['Operation ID'])!==operationId &&
      (r['Operation Type']==='ReturnEdit' || r['Operation Type']==='ReturnDelete') && r.State!=='Committed';
  });
  if (otherPending) throw new Error('Earlier correction interrupted. Needs Review.');
  if (prior.length) {
    const row=prior[0];
    if (String(row['Return ID'])!==returnId || row['Operation Type']!==operationType ||
        String(row.Actor)!==actor || salePostingJournalDecision_(row,hash)!=='replay')
      throw new Error('Correction operation interrupted or conflicting. Needs Review.');
    return {actor:actor,hash:hash,prior:row};
  }
  return {actor:actor,hash:hash,prior:null};
}

/** Save an authorized in-place correction while preserving Return ID and batch. */
function updateSalesReturn(token, payload) {
  const lock=LockService.getScriptLock();
  lock.waitLock(CONFIG.LOCK_TIMEOUT_MS);
  let journalIndex=-1, stage='';
  try {
    // Public RPC authorization must precede even the first payload check.
    requirePermission_(token,'returns','edit');
    const id=sanitizeInput_(payload && payload.returnId);
    const operationId=sanitizeInput_(payload && payload.operationId);
    if (!id || !/^[A-Za-z0-9_-]{12,100}$/.test(operationId))
      throw new Error('Return ID and stable correction operation ID are required.');
    const j=salesReturnCorrectionPriorJournal_(token,id,operationId,'ReturnEdit',payload);
    if (j.prior) {
      const match=getAllRows_('SALES_RETURN').filter(function(r){return String(r['Return ID'])===id;});
      if (match.length!==1 || isDeleted_(match[0]) ||
          j.prior['Last Completed Stage']!==id+'@'+String(Number(match[0]['Edit Version'])||0))
        throw new Error('Committed correction is no longer the current return revision. Reload.');
      return ok_({returnId:id,version:Number(match[0]['Edit Version'])||0,
        totalReturnAmount:Number(match[0]['Total Return Amount'])||0,
        refundMethod:match[0]['Refund Method']});
    }
    const plan=prepareSalesReturnChange_(token,id,payload,'Edit');
    const prepared=plan.replacement;
    if (!prepared) throw new Error('Replacement return could not be prepared.');
    const now=new Date(),newVersion=plan.version+1;
    const auditReason=plan.reason;
    appendRow_('SALE_POSTING_JOURNAL',{
      'Operation ID':operationId,'Operation Type':'ReturnEdit',
      'Payload Hash':j.hash,'Invoice ID':plan.invoiceId,'Return ID':id,
      'State':'Writing','Last Completed Stage':'Validated','Actor':j.actor,
      'Created At':now,'Updated At':now,'Error':''
    });
    journalIndex=findRowIndex_('SALE_POSTING_JOURNAL','Operation ID',operationId);
    if (journalIndex<2) throw new Error('Correction journal reservation missing. Needs Review.');
    stage='Validated';

    // Undo exactly the old physical and financial postings, never the
    // original invoice. Price-only edits must not touch inventory at all.
    if (plan.needsStockChange) {
      applySalesReturnStockUndo_(plan.stockUndo,operationId,'Edit');
      stage='Stock reversed';
      applyPreparedSalesReturnStockForCorrection_(prepared,id,now);
      stage='Stock reposted';
    }
    if (plan.moneyUndo.kind==='Cash') {
      markMatchingDeleted_('CASH_BOOK',function(row){
        return row['Reference']===id && row['Type']==='Sales Return';
      },plan.actingUser,auditReason,now);
    } else {
      markMatchingDeleted_('CUSTOMER_LEDGER',function(row){
        return row['Reference']===id && row['Type']==='Sales Return Credit';
      },plan.actingUser,auditReason,now);
    }
    stage='Old refund reversed';
    const oldCredit=plan.moneyUndo.kind==='Store Credit' ? plan.moneyUndo.amount : 0;
    const newCredit=prepared.refundMethod==='Store Credit' ? prepared.totalReturnAmount : 0;
    const customer=plan.moneyUndo.kind==='Store Credit'
      ? plan.moneyUndo.customer : prepared.creditCustomer;
    if (oldCredit || newCredit) {
      if (!customer || !customer._rowIndex) throw new Error('Store Credit customer evidence missing. Needs Review.');
      const revisedDue=roundMoney_((Number(customer['Current Due'])||0)+oldCredit-newCredit);
      updateRowFields_('CUSTOMERS',customer._rowIndex,{'Current Due':revisedDue});
      if (newCredit) {
        appendRow_('CUSTOMER_LEDGER',{
          'Ledger ID':generateId_('CUSTOMER_LEDGER'),'Date':prepared.dateStr,
          'Customer ID':customer['Customer ID'],'Customer Name':customer['Customer Name'],
          'Type':'Sales Return Credit','Reference':id,'Debit':'','Credit':newCredit,
          'Balance':revisedDue,'Notes':'Corrected return '+id,
          'Created By':actorName_(plan.actingUser),'Created At':now
        });
      }
    }
    if (prepared.refundMethod==='Cash') {
      addCashBookEntry_({Type:'Sales Return',Reference:id,
        Description:'Corrected Cash refund for '+plan.invoiceId,
        Debit:prepared.totalReturnAmount,Credit:'',PaymentMethod:'Cash',Date:prepared.dateStr});
    }
    stage='Refund reposted';

    markMatchingDeleted_('SALES_RETURN_ITEMS',function(row){
      return String(row['Return ID'])===id;
    },plan.actingUser,auditReason,now);
    appendRows_('SALES_RETURN_ITEMS',prepared.validatedItems.map(function(v){
      return {'Return ID':id,'Invoice ID':plan.invoiceId,'Product ID':v.productId,
        'Product Name':v.name,'Return Quantity':v.qty,'Return Price':v.price,
        'Line Total':v.lineTotal,'Pricing Basis':'NetAfterInvoiceDiscount',
        'Sold Product Type':v.productType || 'Standard',
        'Condition':v.condition || 'Sellable',
        'Vendor Absorbed Qty':v.vendorAbsorbedQty || 0,
        'Vendor Absorbed Cost':v.vendorAbsorbedCost || 0};
    }));
    updateRowFields_('SALES_RETURN',plan.original._rowIndex,{
      'Date':prepared.dateStr,'Refund Method':prepared.refundMethod,
      'Total Return Amount':prepared.totalReturnAmount,
      'Reason':prepared.reason,'Notes':prepared.notes,
      'Updated At':now,'Updated By':actorName_(plan.actingUser),
      'Edit Reason':auditReason,'Edit Version':newVersion
    });
    stage='Return updated';
    appendRow_('INVOICE_EDIT_LOG',{
      'Log ID':generateId_('INVOICE_EDIT_LOG'),'Invoice ID':plan.invoiceId,
      'Return ID':id,'Edit Date':now,'Reason':auditReason,
      'Before Return Amount':Number(plan.original['Total Return Amount'])||0,
      'After Return Amount':prepared.totalReturnAmount,
      'Before Return Items JSON':JSON.stringify(plan.originalItems),
      'After Return Items JSON':JSON.stringify(prepared.validatedItems),
      'Edited By':actorName_(plan.actingUser)
    });
    updateRowFields_('SALE_POSTING_JOURNAL',journalIndex,{
      State:'Committed','Last Completed Stage':id+'@'+newVersion,'Updated At':new Date()
    });
    stage='Committed';
    return ok_({returnId:id,version:newVersion,totalReturnAmount:prepared.totalReturnAmount,
      refundMethod:prepared.refundMethod});
  } catch(err) {
    if (journalIndex>=2 && stage!=='Committed') {
      try {updateRowFields_('SALE_POSTING_JOURNAL',journalIndex,{
        State:'Needs Review','Last Completed Stage':stage,'Updated At':new Date(),
        Error:String(err && err.message || err)
      });} catch(journalError) {logError_('updateSalesReturnJournal',journalError);}
    }
    logError_('updateSalesReturn',err);
    return fail_(err.message);
  } finally {lock.releaseLock();}
}


/** Soft-delete one Sales Return with exact undo, audit and one-way journal. */
function deleteSalesReturn(token, returnId, reason, operationId, expectedVersion) {
  const lock=LockService.getScriptLock();
  lock.waitLock(CONFIG.LOCK_TIMEOUT_MS);
  let journalIndex=-1,stage='';
  try {
    // Always authenticate a public RPC before inspecting untrusted input.
    requirePermission_(token,'returns','view');
    const id=sanitizeInput_(returnId);
    const why=sanitizeInput_(reason);
    if (!id) throw new Error('Return ID is required.');
    if (!why) throw new Error('Delete reason is required.');
    const op=sanitizeInput_(operationId) || ('return-delete-'+id);
    if (!/^[A-Za-z0-9_-]{12,100}$/.test(op)) throw new Error('Invalid deletion operation ID.');
    const request={returnId:id,reason:why,operationId:op};
    if (expectedVersion !== undefined && expectedVersion !== null) request.expectedVersion=expectedVersion;
    const j=salesReturnCorrectionPriorJournal_(token,id,op,'ReturnDelete',request);
    if (j.prior) {
      const records=getAllRows_('SALES_RETURN').filter(function(r){return String(r['Return ID'])===id;});
      if (records.length!==1 || !isDeleted_(records[0]) ||
          j.prior['Last Completed Stage']!==id+'@deleted')
        throw new Error('Committed deletion has inconsistent return evidence. Needs Review.');
      return ok_({returnId:id,deleted:true});
    }
    const plan=prepareSalesReturnChange_(token,id,request,'Delete');
    const now=new Date();
    appendRow_('SALE_POSTING_JOURNAL',{
      'Operation ID':op,'Operation Type':'ReturnDelete','Payload Hash':j.hash,
      'Invoice ID':plan.invoiceId,'Return ID':id,'State':'Writing',
      'Last Completed Stage':'Validated','Actor':j.actor,
      'Created At':now,'Updated At':now,'Error':''
    });
    journalIndex=findRowIndex_('SALE_POSTING_JOURNAL','Operation ID',op);
    if (journalIndex<2) throw new Error('Delete journal reservation missing. Needs Review.');
    stage='Validated';
    applySalesReturnStockUndo_(plan.stockUndo,op,'Delete');
    stage='Stock reversed';
    if (plan.moneyUndo.kind==='Cash') {
      markMatchingDeleted_('CASH_BOOK',function(row){
        return row['Reference']===id && row['Type']==='Sales Return';
      },plan.actingUser,why,now);
    } else {
      markMatchingDeleted_('CUSTOMER_LEDGER',function(row){
        return row['Reference']===id && row['Type']==='Sales Return Credit';
      },plan.actingUser,why,now);
      const customer=plan.moneyUndo.customer;
      updateRowFields_('CUSTOMERS',customer._rowIndex,{
        'Current Due':roundMoney_((Number(customer['Current Due'])||0)+plan.moneyUndo.amount)
      });
    }
    stage='Refund reversed';
    markRowDeleted_('SALES_RETURN',plan.original._rowIndex,plan.actingUser,why,now);
    markMatchingDeleted_('SALES_RETURN_ITEMS',function(row){
      return String(row['Return ID'])===id;
    },plan.actingUser,why,now);
    logDeletion_('returns',id,plan.invoiceId,why,plan.actingUser);
    stage='Return soft-deleted';
    updateRowFields_('SALE_POSTING_JOURNAL',journalIndex,{
      State:'Committed','Last Completed Stage':id+'@deleted','Updated At':new Date()
    });
    stage='Committed';
    return ok_({returnId:id,deleted:true});
  } catch(err) {
    if (journalIndex>=2 && stage!=='Committed') {
      try {
        updateRowFields_('SALE_POSTING_JOURNAL',journalIndex,{
          State:'Needs Review','Last Completed Stage':stage,'Updated At':new Date(),
          Error:String(err && err.message || err)
        });
      } catch(journalError) {logError_('deleteSalesReturnJournal',journalError);}
    }
    logError_('deleteSalesReturn',err);
    return fail_(err.message);
  } finally {lock.releaseLock();}
}

/**
 * Guided Product Exchange: atomically validates both legs (Sales Return +
 * Replacement Sale) before writing anything, then posts the linked return and
 * replacement invoice so only the net price difference moves Cash/Bank/Due
 * while preserving exact FIFO COGS on both legs.
 *
 * payload = {
 *   invoiceId,
 *   returnItems: [{ productId, name, qty, price, condition }],
 *   replacementItems: [{ productId, name, qty, unitPrice, priceMode }],
 *   replacementDiscount (optional),
 *   paidDifference (optional, when replacementTotal > returnTotal),
 *   paymentMethod (optional: 'Cash' | 'Bank' | 'Mobile Banking'),
 *   bankAccountId (optional),
 *   refundDiffMethod (optional: 'Store Credit' | 'Cash', when replacementTotal < returnTotal),
 *   date (optional), backdatedReason (optional), reason, notes
 * }
 */
function completeExchange(token, payload) {
  const lock = LockService.getScriptLock();
  lock.waitLock(CONFIG.LOCK_TIMEOUT_MS);
  try {
    const actingUser = requirePermission_(token, 'returns', 'add');
    requirePermission_(token, 'pos', 'add');
    requireActiveCashSession_();
    payload = payload || {};

    if (!payload.invoiceId) return fail_('No invoice selected.');
    if (!Array.isArray(payload.returnItems) || !payload.returnItems.length) {
      return fail_('Select at least one product to return.');
    }
    if (!Array.isArray(payload.replacementItems) || !payload.replacementItems.length) {
      return fail_('Add at least one replacement product.');
    }

    const txDate = resolveTransactionDate_(token, 'returns', payload.date, payload.backdatedReason, 'Exchange');
    const dateStr = txDate.dateStr;

    // 1. Validate replacement items & chronological FIFO before any write
    const productsById = {};
    activeRows_('PRODUCTS').forEach(function (p) { productsById[p['Product ID']] = p; });
    const allLots = getAllRows_('STOCK_LOTS');
    const seenRep = {};
    let replacementSubtotal = 0;
    const cleanedReplacementItems = payload.replacementItems.map(function (item, idx) {
      const qty = Number(item && item.qty);
      if (!isValidNonNegativeNumber_(qty) || qty <= 0) {
        throw new Error('Replacement line ' + (idx + 1) + ': quantity must be greater than zero.');
      }
      const productId = sanitizeInput_(item && item.productId);
      const product = productsById[productId];
      if (!product) throw new Error('Replacement product ' + ((item && item.name) || productId) + ' no longer exists.');
      if (seenRep[productId]) throw new Error(product['Product Name'] + ' appears more than once in replacement items.');
      seenRep[productId] = true;

      const priceMode = item.priceMode === 'auto' ? 'auto' : 'manual';
      let unitPrice = Number(item.unitPrice);
      if (priceMode === 'manual') {
        if (!isValidNonNegativeNumber_(unitPrice)) {
          throw new Error('Replacement line ' + (idx + 1) + ': price must be a valid number.');
        }
      } else {
        unitPrice = Number(product['Selling Price']) || 0;
      }
      const isBundle = bundleProductType_(product) === 'Bundle';
      if (!isBundle) {
        const plan = planStockConsumption_(productId, qty, allLots, product, dateStr);
        assertSalePlanChronology_(plan, product['Product Name'], dateStr);
        if (priceMode === 'auto') {
          unitPrice = computePlanSellingPrice_(plan, qty).unitPrice;
        }
      }
      replacementSubtotal = roundMoney_(replacementSubtotal + roundMoney_(qty * unitPrice));
      return {
        productId: productId,
        name: product['Product Name'],
        qty: qty,
        unitPrice: unitPrice,
        priceMode: priceMode
      };
    });

    const replacementDiscount = isValidNonNegativeNumber_(payload.replacementDiscount)
      ? roundMoney_(Number(payload.replacementDiscount))
      : 0;
    const replacementTotal = roundMoney_(Math.max(0, replacementSubtotal - replacementDiscount));

    // 2. Validate Return leg (writes nothing)
    const refundDiffMethod = payload.refundDiffMethod === 'Cash' ? 'Cash' : 'Store Credit';
    const baseNote = sanitizeInput_(payload.notes);
    const preparedReturn = prepareSalesReturn_({
      invoiceId: payload.invoiceId,
      items: payload.returnItems,
      refundMethod: 'Store Credit',
      reason: sanitizeInput_(payload.reason) || 'Product Exchange',
      notes: baseNote ? ('Exchange — ' + baseNote) : 'Product Exchange'
    }, { txDate: txDate });

    const returnTotal = roundMoney_(preparedReturn.totalReturnAmount);
    const netDifference = roundMoney_(replacementTotal - returnTotal);

    // 3. Determine exact settlement on both legs so Cash/Bank/Due reflect only netDifference
    let salePaymentType = 'Due';
    let salePaidAmount = 0;
    let salePaymentMethod = '';
    let saleBankAccountId = '';

    if (netDifference > 0) {
      const paidDiff = isValidNonNegativeNumber_(payload.paidDifference)
        ? roundMoney_(Number(payload.paidDifference))
        : 0;
      if (paidDiff > netDifference + 0.004) {
        return fail_('Paid difference (' + paidDiff + ') cannot exceed net difference (' + netDifference + ').');
      }
      if (paidDiff > 0) {
        salePaymentMethod = sanitizeInput_(payload.paymentMethod) || 'Cash';
        const bank = resolveBankAccount_(salePaymentMethod, payload.bankAccountId);
        saleBankAccountId = bank.id;
        salePaidAmount = paidDiff;
        salePaymentType = (Math.abs(paidDiff - replacementTotal) < 0.004) ? 'Cash' : 'Partial';
      } else {
        salePaymentType = 'Due';
      }
    } else if (netDifference < 0 && refundDiffMethod === 'Cash') {
      // Cash downgrade: return pays Cash (-returnTotal), replacement collects Cash (+replacementTotal)
      // => Net Cash = -(returnTotal - replacementTotal), Customer Due unchanged.
      preparedReturn.refundMethod = 'Cash';
      salePaymentType = 'Cash';
      salePaymentMethod = 'Cash';
      salePaidAmount = replacementTotal;
    } else {
      // Even exchange or Store Credit downgrade:
      // Leg 1 Store Credit (-returnTotal), Leg 2 Due (+replacementTotal) => net Due delta = netDifference.
      preparedReturn.refundMethod = 'Store Credit';
      salePaymentType = 'Due';
    }

    // 4. Write Phase: Commit Leg 1 (Return) then Leg 2 (Replacement Sale)
    const now = new Date();
    const returnId = generateId_('SALES_RETURN');
    const returnResult = commitPreparedSalesReturn_(preparedReturn, {
      returnId: returnId,
      now: now,
      actingUser: actingUser
    });

    const salePayload = {
      customerId: returnResult.customerId || preparedReturn.sale['Customer ID'] || '',
      customerName: preparedReturn.sale['Customer Name'],
      customerPhone: preparedReturn.sale['Customer Phone'],
      customerAddress: preparedReturn.sale['Customer Address'] || '',
      items: cleanedReplacementItems,
      discount: replacementDiscount,
      paymentType: salePaymentType,
      paidAmount: salePaidAmount,
      paymentMethod: salePaymentMethod || 'Cash',
      bankAccountId: saleBankAccountId,
      date: dateStr,
      backdatedReason: txDate.reason || sanitizeInput_(payload.backdatedReason)
    };
    const saleRes = completeSale(token, salePayload);
    if (!saleRes || !saleRes.success) {
      throw new Error((saleRes && saleRes.message) || 'Replacement sale failed after return was posted. Needs Review.');
    }

    // Cross-reference replacement invoice ID on the return header Notes
    const returnRowIdx = findRowIndex_('SALES_RETURN', 'Return ID', returnId);
    if (returnRowIdx >= 2) {
      const linkedNote = (preparedReturn.notes ? preparedReturn.notes + ' ' : '') + '(Replacement: ' + saleRes.invoiceId + ')';
      updateRowFields_('SALES_RETURN', returnRowIdx, { 'Notes': linkedNote });
    }

    return ok_({
      returnId: returnId,
      invoiceId: saleRes.invoiceId,
      returnTotal: returnTotal,
      replacementTotal: replacementTotal,
      netDifference: netDifference,
      returnRefundMethod: preparedReturn.refundMethod,
      salePaymentType: salePaymentType
    });
  } catch (err) {
    logError_('completeExchange', err);
    return fail_(err.message);
  } finally {
    lock.releaseLock();
  }
}