const assert = require('assert');
const {
  ReportError,
  resolvePeriod,
  comparisonOf,
  assertPlantBranch,
  chooseGroupBy,
  dedupeReceipts,
  buildSummaryFromFacts,
  karachiInstant,
} = require('./summaryReport.math');

const NOW = new Date('2026-12-08T07:09:00.000Z');

function sale({ id, customerId, customerName, when, qty, price, capacity, discount = 0, trade = 0, tax = 0, cylinderTypeId = 'cyl-11', cylinderName = '11 kg' }) {
  const subtotal = qty * price - discount;
  const total = subtotal - trade + tax;
  return {
    id,
    customerId,
    customerName,
    invoiceNumber: `INV-${id}`,
    invoiceDate: when,
    saleType: 'credit',
    subtotalAmount: subtotal,
    tradeDiscountAmount: trade,
    taxAmount: tax,
    totalAmount: total,
    lines: [
      {
        quantity: qty,
        unitPriceAmount: price,
        discountAmount: discount,
        cylinderTypeId,
        cylinderName,
        capacityKg: capacity,
      },
    ],
  };
}

function baseFacts(extra) {
  return {
    period: extra.period,
    comparison: extra.comparison || null,
    filters: {
      groupBy: 'day',
      customerId: '',
      storageTankId: '',
      cylinderTypeId: '',
      branchId: 'plant',
      ...(extra.filters || {}),
    },
    names: extra.names || {},
    sales: extra.sales || [],
    returns: extra.returns || [],
    receipts: extra.receipts || [],
    costReceipts: extra.costReceipts || extra.receipts || [],
    fills: extra.fills || [],
    expenses: extra.expenses || [],
    leaks: extra.leaks || [],
    reserves: extra.reserves || [],
    payments: extra.payments || [],
    receiptStats: extra.receiptStats || { excludedDuplicate: 0 },
  };
}

function monthPeriod() {
  const period = resolvePeriod({ preset: 'month' }, NOW);
  return { period, comparison: comparisonOf(period, 'previous') };
}

function testRanking() {
  const { period } = monthPeriod();
  const receipt = {
    id: 'r1',
    supplierId: 's1',
    receivedAt: '2026-12-01T04:00:00.000Z',
    receivedQuantityKg: 1000,
    purchaseRatePerKg: 100,
    totalPurchaseAmount: 100000,
    receiptStatus: 'confirmed',
    supplierInvoiceNumber: 'B-1',
  };
  const built = buildSummaryFromFacts(baseFacts({
    period,
    sales: [
      sale({
        id: 'high-revenue',
        customerId: 'cust-a',
        customerName: 'High Revenue',
        when: '2026-12-02T00:00:00.000Z',
        qty: 10,
        price: 1100,
        capacity: 10,
      }),
      sale({
        id: 'high-profit',
        customerId: 'cust-b',
        customerName: 'High Profit',
        when: '2026-12-03T00:00:00.000Z',
        qty: 2,
        price: 3000,
        capacity: 10,
      }),
    ],
    receipts: [receipt],
  }));
  const items = built.report.topCustomers.items;
  assert.strictEqual(items[0].customerId, 'cust-b', 'more profitable customer ranks first');
  assert.ok(items[0].grossProfit > items[1].grossProfit);
  assert.ok(items[1].netSales > items[0].netSales, 'higher revenue is not the ranking key');
  assert.strictEqual(items[0].rank, 1);
}

function testReturnReversesRevenueAndCogs() {
  const { period } = monthPeriod();
  const built = buildSummaryFromFacts(baseFacts({
    period,
    receipts: [{
      id: 'r1',
      supplierId: 's1',
      receivedAt: '2026-12-01T04:00:00.000Z',
      receivedQuantityKg: 1000,
      purchaseRatePerKg: 100,
      totalPurchaseAmount: 100000,
      receiptStatus: 'confirmed',
      supplierInvoiceNumber: 'B-2',
    }],
    sales: [
      sale({
        id: 'sale-1',
        customerId: 'cust-a',
        customerName: 'Alpha',
        when: '2026-12-02T00:00:00.000Z',
        qty: 2,
        price: 2000,
        capacity: 10,
      }),
    ],
    returns: [{
      id: 'ret-1',
      customerId: 'cust-a',
      customerName: 'Alpha',
      returnNumber: 'RET-1',
      returnDate: '2026-12-04T00:00:00.000Z',
      originalInvoiceDate: '2026-12-02T00:00:00.000Z',
      originalActive: true,
      totalReturnAmount: 2000,
      lines: [{
        quantity: 1,
        unitPriceAmount: 2000,
        lineTotalAmount: 2000,
        cylinderTypeId: 'cyl-11',
        cylinderName: '11 kg',
        capacityKg: 10,
      }],
    }],
  }));
  const kpi = built.report.kpis;
  assert.strictEqual(kpi.totalSales.amount, 2000, 'return reduces revenue from 4000 to 2000');
  assert.strictEqual(kpi.grossProfit.cogs, 1000, 'return reverses 10 kg at Rs 100');
  assert.strictEqual(kpi.grossProfit.amount, 1000);
  assert.strictEqual(kpi.grossProfit.costStatus, 'complete');
  const signed = built.transactions.sales.reduce((sum, row) => sum + row.amount, 0);
  assert.strictEqual(signed, kpi.totalSales.amount);
}

function testExpenseCountedOnce() {
  const { period } = monthPeriod();
  const built = buildSummaryFromFacts(baseFacts({
    period,
    expenses: [{
      id: 'ex-1',
      expenseNumber: 'EXP-1',
      expenseDate: '2026-12-03T00:00:00.000Z',
      expenseAmount: 800,
      expenseStatus: 'paid',
      expenseDescription: 'Wages',
      vendorPayeeName: 'Crew',
    }],
    payments: [
      {
        id: 'pay-supplier',
        paymentType: 'pay',
        paymentStatus: 'recorded',
        paymentDate: '2026-12-03T00:00:00.000Z',
        paymentAmount: 800,
        paymentNumber: 'PAY-1',
      },
      {
        id: 'pay-customer',
        paymentType: 'receive',
        paymentStatus: 'recorded',
        paymentDate: '2026-12-03T00:00:00.000Z',
        paymentAmount: 500,
        paymentNumber: 'PAY-2',
        customerId: 'cust-a',
        customerName: 'Alpha',
      },
    ],
  }));
  assert.strictEqual(built.report.kpis.totalExpenses.amount, 800);
  assert.strictEqual(built.transactions.expenses.length, 1);
  assert.strictEqual(built.report.kpis.totalSales.collectionsAmount, 500);
  const expenseSum = built.transactions.expenses.reduce((sum, row) => sum + row.amount, 0);
  assert.strictEqual(expenseSum, built.report.kpis.totalExpenses.amount);
}

function testReceipts() {
  const { period } = monthPeriod();
  const receipts = [
    {
      id: 'keep',
      supplierId: 's1',
      supplierName: 'Gas Co',
      receivedAt: '2026-12-02T04:00:00.000Z',
      receivedQuantityKg: 1500,
      totalPurchaseAmount: 300000,
      purchaseRatePerKg: 200,
      receiptStatus: 'confirmed',
      supplierInvoiceNumber: 'INV-9',
      receiptNumber: 'RCP-1',
      storageTankId: 'tank-1',
    },
    {
      id: 'dup',
      supplierId: 's1',
      receivedAt: '2026-12-03T04:00:00.000Z',
      receivedQuantityKg: 1500,
      totalPurchaseAmount: 300000,
      receiptStatus: 'confirmed',
      supplierInvoiceNumber: 'inv-9',
      receiptNumber: 'RCP-2',
      storageTankId: 'tank-1',
    },
    {
      id: 'pending',
      supplierId: 's1',
      receivedAt: '2026-12-02T05:00:00.000Z',
      receivedQuantityKg: 400,
      receiptStatus: 'pending',
      supplierInvoiceNumber: 'INV-10',
      storageTankId: 'tank-1',
    },
    {
      id: 'cancelled',
      supplierId: 's1',
      receivedAt: '2026-12-02T06:00:00.000Z',
      receivedQuantityKg: 200,
      receiptStatus: 'cancelled',
      supplierInvoiceNumber: 'INV-11',
      storageTankId: 'tank-1',
    },
    {
      id: 'other',
      supplierId: 's1',
      supplierName: 'Gas Co',
      receivedAt: '2026-12-05T04:00:00.000Z',
      receivedQuantityKg: 500,
      totalPurchaseAmount: 100000,
      receiptStatus: 'confirmed',
      supplierInvoiceNumber: 'INV-12',
      receiptNumber: 'RCP-3',
      storageTankId: 'tank-1',
    },
  ];
  const deduped = dedupeReceipts(receipts);
  assert.strictEqual(deduped.excludedPending, 1);
  assert.strictEqual(deduped.excludedCancelled, 1);
  assert.strictEqual(deduped.excludedDuplicate, 1);
  const built = buildSummaryFromFacts(baseFacts({
    period,
    filters: { cylinderTypeId: 'cyl-11' },
    receipts: deduped.receipts,
    costReceipts: deduped.receipts,
    receiptStats: { excludedDuplicate: deduped.excludedDuplicate },
    names: { cylinderName: '11 kg' },
  }));
  assert.strictEqual(built.report.kpis.totalLpgReceived.quantityKg, 2000);
  assert.strictEqual(built.report.kpis.totalLpgReceived.purchaseAmount, 400000);
  assert.strictEqual(built.report.scope.metrics.lpgReceived.cylinder, false);
  assert.match(built.report.scope.metrics.lpgReceived.note, /Not filtered by cylinder type/);
  const kg = built.transactions.receipts.reduce((sum, row) => sum + row.quantityKg, 0);
  assert.strictEqual(kg, built.report.kpis.totalLpgReceived.quantityKg);
}

function testCustomerFilterScopesReceiptsAndExpenses() {
  const { period } = monthPeriod();
  const receipt = {
    id: 'r1',
    supplierId: 's1',
    receivedAt: '2026-12-01T04:00:00.000Z',
    receivedQuantityKg: 1000,
    purchaseRatePerKg: 50,
    totalPurchaseAmount: 50000,
    receiptStatus: 'confirmed',
    supplierInvoiceNumber: 'B-3',
    storageTankId: 'tank-1',
  };
  const built = buildSummaryFromFacts(baseFacts({
    period,
    filters: { customerId: 'cust-b' },
    names: { customerName: 'High Profit' },
    receipts: [receipt],
    expenses: [{
      id: 'ex-1',
      expenseDate: '2026-12-02T00:00:00.000Z',
      expenseAmount: 300,
      expenseNumber: 'EXP-9',
    }],
    sales: [
      sale({
        id: 'a',
        customerId: 'cust-a',
        customerName: 'Alpha',
        when: '2026-12-02T00:00:00.000Z',
        qty: 4,
        price: 1000,
        capacity: 11,
      }),
      sale({
        id: 'b',
        customerId: 'cust-b',
        customerName: 'High Profit',
        when: '2026-12-03T00:00:00.000Z',
        qty: 1,
        price: 1500,
        capacity: 11,
      }),
    ],
  }));
  assert.strictEqual(built.report.kpis.totalSales.amount, 1500);
  assert.strictEqual(built.report.kpis.totalLpgReceived.quantityKg, 1000);
  assert.strictEqual(built.report.kpis.totalExpenses.amount, 300);
  assert.match(built.report.scope.metrics.lpgReceived.note, /All customers/);
  assert.match(built.report.scope.metrics.expenses.note, /All customers/);
  assert.strictEqual(built.report.profitAfterOperatingExpenses.available, false);
  assert.match(built.report.profitAfterOperatingExpenses.reason, /not deducted/i);
  assert.strictEqual(built.report.topCustomers.selected.customerId, 'cust-b');
}

function testMissingCostAndZeroSales() {
  const { period } = monthPeriod();
  const missing = buildSummaryFromFacts(baseFacts({
    period,
    receipts: [{
      id: 'r0',
      supplierId: 's1',
      receivedAt: '2026-12-01T04:00:00.000Z',
      receivedQuantityKg: 500,
      purchaseRatePerKg: 0,
      totalPurchaseAmount: 0,
      receiptStatus: 'confirmed',
      supplierInvoiceNumber: 'NO-RATE',
    }],
    sales: [
      sale({
        id: 'uncosted',
        customerId: 'cust-a',
        customerName: 'Alpha',
        when: '2026-12-02T00:00:00.000Z',
        qty: 2,
        price: 1800,
        capacity: 11,
      }),
    ],
  }));
  assert.strictEqual(missing.report.kpis.grossProfit.costStatus, 'unavailable');
  assert.strictEqual(missing.report.kpis.grossProfit.amount, null);
  assert.strictEqual(missing.report.kpis.grossProfit.display, 'Cost data unavailable');
  assert.notStrictEqual(missing.report.kpis.grossProfit.amount, 0);

  const empty = buildSummaryFromFacts(baseFacts({ period }));
  assert.strictEqual(empty.report.kpis.totalSales.amount, 0);
  assert.strictEqual(empty.report.kpis.grossProfit.marginPercent, null);
  assert.strictEqual(empty.report.kpis.grossProfit.amount, 0);
}

function testPeriodsAndTimezone() {
  const month = resolvePeriod({ preset: 'month' }, NOW);
  assert.strictEqual(month.startDate, '2026-12-01');
  assert.strictEqual(month.endDate, '2026-12-08');
  assert.strictEqual(month.inProgress, true);
  const previousMonth = comparisonOf(month, 'previous');
  assert.strictEqual(previousMonth.startDate, '2026-11-01');
  assert.strictEqual(previousMonth.endDate, '2026-11-08');

  const november = resolvePeriod({ preset: 'month', month: '2026-11' }, NOW);
  assert.strictEqual(november.startDate, '2026-11-01');
  assert.strictEqual(november.endDate, '2026-11-30');
  assert.strictEqual(november.inProgress, false);
  const previousNovember = comparisonOf(november, 'previous');
  assert.strictEqual(previousNovember.startDate, '2026-10-01');
  assert.strictEqual(previousNovember.endDate, '2026-10-31');

  const custom = resolvePeriod({ preset: 'custom', from: '2026-12-01', to: '2026-12-10' }, NOW);
  const previousCustom = comparisonOf(custom, 'previous');
  assert.strictEqual(previousCustom.startDate, '2026-11-21');
  assert.strictEqual(previousCustom.endDate, '2026-11-30');

  const year = resolvePeriod({ preset: 'year', year: '2025' }, NOW);
  assert.strictEqual(year.startDate, '2025-01-01');
  assert.strictEqual(year.endDate, '2025-12-31');
  const previousYear = comparisonOf(year, 'previous');
  assert.strictEqual(previousYear.startDate, '2024-01-01');
  assert.strictEqual(previousYear.endDate, '2024-12-31');

  const thisYear = resolvePeriod({ preset: 'year' }, NOW);
  assert.strictEqual(thisYear.endDate, '2026-12-08');
  const yoy = comparisonOf(month, 'yoy');
  assert.strictEqual(yoy.startDate, '2025-12-01');
  assert.strictEqual(yoy.endDate, '2025-12-08');

  const today = resolvePeriod({ preset: 'today' }, NOW);
  assert.strictEqual(today.start.toISOString(), '2026-12-07T19:00:00.000Z');
  assert.strictEqual(today.end.toISOString(), '2026-12-08T19:00:00.000Z');

  const facts = baseFacts({
    period: today,
    sales: [
      sale({
        id: 'edge-in',
        customerId: 'cust-a',
        customerName: 'Alpha',
        when: '2026-12-08T00:00:00.000Z',
        qty: 1,
        price: 100,
        capacity: 0,
        cylinderTypeId: '',
        cylinderName: 'Spare',
      }),
      sale({
        id: 'edge-out',
        customerId: 'cust-a',
        customerName: 'Alpha',
        when: '2026-12-08T19:00:00.000Z',
        qty: 1,
        price: 999,
        capacity: 0,
        cylinderTypeId: '',
        cylinderName: 'Spare',
      }),
      sale({
        id: 'pkt-early',
        customerId: 'cust-a',
        customerName: 'Alpha',
        when: '2026-12-07T19:30:00.000Z',
        qty: 1,
        price: 50,
        capacity: 0,
        cylinderTypeId: '',
        cylinderName: 'Spare',
      }),
    ],
  });
  const built = buildSummaryFromFacts(facts);
  assert.strictEqual(built.report.kpis.totalSales.amount, 150);

  const zeroBaseline = buildSummaryFromFacts(baseFacts({
    period: month,
    comparison: previousMonth,
    sales: [
      sale({
        id: 'only-now',
        customerId: 'cust-a',
        customerName: 'Alpha',
        when: '2026-12-02T00:00:00.000Z',
        qty: 1,
        price: 100,
        capacity: 0,
        cylinderTypeId: '',
        cylinderName: 'Spare',
      }),
    ],
  }));
  assert.strictEqual(zeroBaseline.report.kpis.totalSales.previousAmount, 0);
  assert.strictEqual(zeroBaseline.report.kpis.totalSales.percentAvailable, false);
  assert.strictEqual(zeroBaseline.report.kpis.totalSales.changePercent, null);
  assert.strictEqual(zeroBaseline.report.kpis.totalSales.delta, 100);
}

function testBranchRejection() {
  assert.throws(
    () => assertPlantBranch('other-branch'),
    (error) => error instanceof ReportError && error.statusCode === 403
  );
  const period = resolvePeriod({ preset: 'month' }, NOW);
  assert.throws(
    () => buildSummaryFromFacts(baseFacts({ period, filters: { branchId: 'north' } })),
    (error) => error.statusCode === 403
  );
}

function testTaxDiscountAndProfitAfterExpenses() {
  const period = resolvePeriod({ preset: 'month', month: '2026-11' }, NOW);
  const built = buildSummaryFromFacts(baseFacts({
    period,
    comparison: comparisonOf(period, 'off'),
    receipts: [{
      id: 'r1',
      supplierId: 's1',
      receivedAt: '2026-11-02T04:00:00.000Z',
      receivedQuantityKg: 100,
      purchaseRatePerKg: 10,
      totalPurchaseAmount: 1000,
      receiptStatus: 'confirmed',
      supplierInvoiceNumber: 'NOV',
    }],
    sales: [
      sale({
        id: 'disc',
        customerId: 'cust-a',
        customerName: 'Alpha',
        when: '2026-11-03T00:00:00.000Z',
        qty: 2,
        price: 1000,
        capacity: 10,
        discount: 100,
        trade: 50,
        tax: 25,
      }),
    ],
    expenses: [{
      id: 'ex',
      expenseDate: '2026-11-04T00:00:00.000Z',
      expenseAmount: 200,
      expenseNumber: 'EXP-11',
    }],
  }));
  assert.strictEqual(built.report.kpis.totalSales.amount, 1850, 'discounts reduce sales and tax is excluded');
  assert.strictEqual(built.report.kpis.grossProfit.costStatus, 'complete');
  assert.strictEqual(built.report.profitAfterOperatingExpenses.available, true);
  assert.strictEqual(
    built.report.profitAfterOperatingExpenses.amount,
    built.report.kpis.grossProfit.amount - 200
  );
  assert.notStrictEqual(built.report.profitAfterOperatingExpenses.label, 'Net Profit');
}

function testGasLeakReducesProfit() {
  const { period, comparison } = monthPeriod();
  const built = buildSummaryFromFacts(baseFacts({
    period,
    comparison,
    receipts: [{
      id: 'r-leak',
      supplierId: 's1',
      receivedAt: '2026-12-01T04:00:00.000Z',
      receivedQuantityKg: 1000,
      purchaseRatePerKg: 200,
      totalPurchaseAmount: 200000,
      receiptStatus: 'confirmed',
      supplierInvoiceNumber: 'LEAK-RATE',
    }],
    sales: [
      sale({
        id: 'sold',
        customerId: 'cust-a',
        customerName: 'Alpha',
        when: '2026-12-02T04:00:00.000Z',
        qty: 1,
        price: 3000,
        capacity: 10,
      }),
    ],
    expenses: [{
      id: 'ex-dec',
      expenseDate: '2026-12-03T04:00:00.000Z',
      expenseAmount: 100,
      expenseNumber: 'EXP-12',
    }],
    leaks: [{
      id: 'leak-1',
      leakedAt: '2026-12-04T07:00:00.000Z',
      leakQuantityKg: 5,
      costPerKg: 200,
      lossAmount: 1000,
      storageTankId: 'tank-1',
    }],
  }));
  const gross = built.report.kpis.grossProfit.amount;
  assert.strictEqual(built.report.profitAfterOperatingExpenses.gasLeakLoss, 1000);
  assert.strictEqual(built.report.profitAfterOperatingExpenses.amount, gross - 100 - 1000);
}

function testWeekAndGroupBy() {
  const week = resolvePeriod({ preset: 'week' }, NOW);
  assert.strictEqual(week.startDate, '2026-12-07');
  assert.strictEqual(week.endDate, '2026-12-08');
  const previous = comparisonOf(week, 'previous');
  assert.strictEqual(previous.startDate, '2026-11-30');
  assert.strictEqual(previous.endDate, '2026-12-01');
  const year = resolvePeriod({ preset: 'year', year: '2025' }, NOW);
  assert.strictEqual(chooseGroupBy(year, 'auto'), 'month');
  assert.ok(karachiInstant(2026, 11, 1));
}

function main() {
  testRanking();
  testReturnReversesRevenueAndCogs();
  testExpenseCountedOnce();
  testReceipts();
  testCustomerFilterScopesReceiptsAndExpenses();
  testMissingCostAndZeroSales();
  testPeriodsAndTimezone();
  testBranchRejection();
  testTaxDiscountAndProfitAfterExpenses();
  testGasLeakReducesProfit();
  testWeekAndGroupBy();
  console.log('summaryReport.math.test.js: all checks passed');
}

main();
