const cache = require('../config/cache');
const ApiError = require('../utils/ApiError');
const {
  Sale,
  SalesReturn,
  LPGReceipt,
  FillingBatch,
  Expense,
  Payment,
  Customer,
  CylinderType,
  StorageTank,
  InventoryItem,
  Supplier,
  GasLeak,
  GasReserve,
} = require('../models');
const math = require('./summaryReport.math');

const DRILL_PERMISSIONS = {
  sales: ['sales.read', 'sales-returns.read'],
  profit: ['sales.read', 'sales-returns.read'],
  receipts: ['lpg-receipts.read'],
  expenses: ['expenses.read'],
  collections: ['payments.read'],
};

function asId(value, label) {
  const text = String(value || '').trim();
  if (!text) return '';
  if (!/^[a-f\d]{24}$/i.test(text)) {
    throw new ApiError(400, `${label} is not valid`);
  }
  return text;
}

function rangeOr(field, ranges) {
  return {
    $or: ranges.map((range) => ({
      [field]: { $gte: range.start, $lt: range.end },
    })),
  };
}

function cacheKey(resolved) {
  return `reports:summary:${JSON.stringify({
    start: resolved.period.start.toISOString(),
    end: resolved.period.end.toISOString(),
    comparisonStart: resolved.comparison ? resolved.comparison.start.toISOString() : '',
    comparisonEnd: resolved.comparison ? resolved.comparison.end.toISOString() : '',
    comparison: resolved.comparison ? resolved.comparison.mode : 'off',
    customerId: resolved.customerId,
    storageTankId: resolved.storageTankId,
    cylinderTypeId: resolved.cylinderTypeId,
    groupBy: resolved.groupBy,
  })}`;
}

async function resolveQuery(query = {}) {
  let period;
  let comparison;
  try {
    math.assertPlantBranch(query.branchId);
    period = math.resolvePeriod({
      preset: query.preset,
      from: query.from,
      to: query.to,
      month: query.month,
      year: query.year,
    });
    const compare = query.compare || 'previous';
    if (!['previous', 'yoy', 'off'].includes(compare)) {
      throw new ApiError(400, 'Comparison is not valid');
    }
    comparison = math.comparisonOf(period, compare);
  } catch (error) {
    if (error instanceof math.ReportError) throw new ApiError(error.statusCode, error.message);
    throw error;
  }

  const customerId = asId(query.customerId, 'Customer');
  const storageTankId = asId(query.storageTankId, 'Storage tank');
  const cylinderTypeId = asId(query.cylinderTypeId, 'Cylinder type');
  const [customer, tank, cylinder] = await Promise.all([
    customerId ? Customer.findById(customerId).select('customerName customerCode').lean() : null,
    storageTankId ? StorageTank.findById(storageTankId).select('tankName tankCode').lean() : null,
    cylinderTypeId ? CylinderType.findById(cylinderTypeId).select('typeName capacityKg').lean() : null,
  ]);
  if (customerId && !customer) throw new ApiError(404, 'Customer not found');
  if (storageTankId && !tank) throw new ApiError(404, 'Storage tank not found');
  if (cylinderTypeId && !cylinder) throw new ApiError(404, 'Cylinder type not found');

  return {
    period,
    comparison,
    groupBy: math.chooseGroupBy(period, query.groupBy || 'auto'),
    customerId,
    storageTankId,
    cylinderTypeId,
    names: {
      customerName: customer ? customer.customerName : '',
      tankName: tank ? `${tank.tankCode} – ${tank.tankName}` : '',
      cylinderName: cylinder ? cylinder.typeName : '',
    },
  };
}

function mapLine(line, itemMap, typeMap) {
  const item = itemMap.get(String(line.inventoryItemId || ''));
  const typeId = item?.cylinderTypeId ? String(item.cylinderTypeId) : '';
  const type = typeId ? typeMap.get(typeId) : null;
  return {
    quantity: line.quantity,
    unitPriceAmount: line.unitPriceAmount,
    discountAmount: line.discountAmount || 0,
    lineTotalAmount: line.lineTotalAmount,
    cylinderTypeId: typeId,
    cylinderName: type?.typeName || item?.itemName || 'Item',
    capacityKg: Number(type?.capacityKg) || 0,
  };
}

async function loadFacts(resolved) {
  const ranges = [resolved.period, resolved.comparison].filter(Boolean);
  const historyEnd = ranges.reduce((latest, range) => (range.end > latest ? range.end : latest), ranges[0].end);
  const saleFilter = {
    saleStatus: { $nin: ['cancelled', 'draft'] },
    ...rangeOr('invoiceDate', ranges),
  };
  const returnFilter = rangeOr('returnDate', ranges);
  const paymentFilter = {
    paymentStatus: { $ne: 'pending' },
    paymentType: { $in: ['receive', 'refund'] },
    ...rangeOr('paymentDate', ranges),
  };
  if (resolved.customerId) {
    saleFilter.customerId = resolved.customerId;
    returnFilter.customerId = resolved.customerId;
    paymentFilter.customerId = resolved.customerId;
  }

  const [sales, returns, receipts, fills, expenses, payments, customers, cylinderTypes, tanks, leaks, reserves] = await Promise.all([
    Sale.find(saleFilter)
      .select('customerId invoiceDate saleType invoiceNumber saleNumber subtotalAmount tradeDiscountAmount taxAmount totalAmount lineItems')
      .lean(),
    SalesReturn.find(returnFilter)
      .select('customerId returnDate returnNumber totalReturnAmount returnItems originalSaleId')
      .lean(),
    LPGReceipt.find({
      receiptStatus: { $nin: ['pending', 'cancelled'] },
      receivedAt: { $lt: historyEnd },
    })
      .select('supplierId receivedAt createdAt receivedQuantityKg purchaseRatePerKg totalPurchaseAmount storageTankId supplierInvoiceNumber receiptNumber receiptStatus')
      .lean(),
    FillingBatch.find({
      batchStatus: { $ne: 'pending' },
      fillingDate: { $lt: historyEnd },
    })
      .select('fillingDate createdAt actualLpgUsedKg batchStatus')
      .lean(),
    Expense.find(rangeOr('expenseDate', ranges))
      .select('expenseNumber expenseDate expenseAmount expenseDescription vendorPayeeName expenseStatus')
      .lean(),
    Payment.find(paymentFilter)
      .select('paymentNumber paymentDate paymentAmount paymentType paymentStatus customerId')
      .lean(),
    Customer.find().select('customerCode customerName').sort({ customerName: 1 }).limit(5000).lean(),
    CylinderType.find().select('typeName typeCode capacityKg isActive').sort({ capacityKg: 1, typeName: 1 }).lean(),
    StorageTank.find().select('tankCode tankName').sort({ tankName: 1 }).lean(),
    GasLeak.find({ leakedAt: { $lt: historyEnd } })
      .select('leakedAt leakQuantityKg costPerKg lossAmount storageTankId')
      .lean(),
    GasReserve.find({ reservedAt: { $lt: historyEnd } })
      .select('reservedAt reserveQuantityKg costPerKg valueAmount storageTankId')
      .lean(),
  ]);

  const itemIds = new Set();
  for (const sale of sales) {
    for (const line of sale.lineItems || []) itemIds.add(String(line.inventoryItemId));
  }
  for (const ret of returns) {
    for (const line of ret.returnItems || []) itemIds.add(String(line.inventoryItemId));
  }
  const originalIds = [...new Set(returns.map((ret) => String(ret.originalSaleId)).filter(Boolean))];
  const supplierIds = [...new Set(receipts.map((receipt) => String(receipt.supplierId)).filter(Boolean))];

  const [items, originals, suppliers] = await Promise.all([
    itemIds.size
      ? InventoryItem.find({ _id: { $in: [...itemIds] } }).select('cylinderTypeId itemName').lean()
      : [],
    originalIds.length
      ? Sale.find({ _id: { $in: originalIds } }).select('saleStatus invoiceDate').lean()
      : [],
    supplierIds.length
      ? Supplier.find({ _id: { $in: supplierIds } }).select('supplierName').lean()
      : [],
  ]);

  const typeMap = new Map(cylinderTypes.map((type) => [String(type._id), type]));
  const itemMap = new Map(items.map((item) => [String(item._id), item]));
  const customerMap = new Map(customers.map((customer) => [String(customer._id), customer]));
  const originalMap = new Map(originals.map((sale) => [String(sale._id), sale]));
  const supplierMap = new Map(suppliers.map((supplier) => [String(supplier._id), supplier]));
  const customerName = (id) => {
    if (!id) return '';
    return customerMap.get(String(id))?.customerName || 'Customer';
  };

  const deduped = math.dedupeReceipts(receipts.map((receipt) => ({
    ...receipt,
    id: String(receipt._id),
    supplierId: String(receipt.supplierId),
    supplierName: supplierMap.get(String(receipt.supplierId))?.supplierName || 'Supplier',
    storageTankId: receipt.storageTankId ? String(receipt.storageTankId) : '',
  })));

  return {
    period: resolved.period,
    comparison: resolved.comparison,
    filters: {
      groupBy: resolved.groupBy,
      customerId: resolved.customerId,
      storageTankId: resolved.storageTankId,
      cylinderTypeId: resolved.cylinderTypeId,
      branchId: 'plant',
    },
    names: resolved.names,
    sales: sales.map((sale) => ({
      id: String(sale._id),
      customerId: String(sale.customerId),
      customerName: customerName(sale.customerId),
      invoiceNumber: sale.invoiceNumber,
      saleNumber: sale.saleNumber,
      invoiceDate: sale.invoiceDate,
      saleType: sale.saleType,
      subtotalAmount: sale.subtotalAmount,
      tradeDiscountAmount: sale.tradeDiscountAmount,
      taxAmount: sale.taxAmount,
      totalAmount: sale.totalAmount,
      lines: (sale.lineItems || []).map((line) => mapLine(line, itemMap, typeMap)),
    })),
    returns: returns.map((ret) => {
      const original = originalMap.get(String(ret.originalSaleId));
      const active = original && !['cancelled', 'draft'].includes(original.saleStatus);
      return {
        id: String(ret._id),
        customerId: String(ret.customerId),
        customerName: customerName(ret.customerId),
        returnNumber: ret.returnNumber,
        returnDate: ret.returnDate,
        originalInvoiceDate: original?.invoiceDate || null,
        originalActive: Boolean(active),
        totalReturnAmount: ret.totalReturnAmount,
        lines: (ret.returnItems || []).map((line) => mapLine(line, itemMap, typeMap)),
      };
    }),
    receipts: deduped.receipts,
    costReceipts: deduped.receipts,
    fills,
    reserves: reserves.map((reserve) => ({
      id: String(reserve._id),
      reservedAt: reserve.reservedAt,
      reserveQuantityKg: reserve.reserveQuantityKg,
      costPerKg: reserve.costPerKg,
      valueAmount: reserve.valueAmount,
      storageTankId: reserve.storageTankId ? String(reserve.storageTankId) : '',
    })),
    leaks: leaks.map((leak) => ({
      id: String(leak._id),
      leakedAt: leak.leakedAt,
      leakQuantityKg: leak.leakQuantityKg,
      costPerKg: leak.costPerKg,
      lossAmount: leak.lossAmount,
      storageTankId: leak.storageTankId ? String(leak.storageTankId) : '',
    })),
    expenses: expenses.map((expense) => ({
      id: String(expense._id),
      expenseNumber: expense.expenseNumber,
      expenseDate: expense.expenseDate,
      expenseAmount: expense.expenseAmount,
      expenseDescription: expense.expenseDescription,
      vendorPayeeName: expense.vendorPayeeName,
      expenseStatus: expense.expenseStatus,
    })),
    payments: payments.map((payment) => ({
      id: String(payment._id),
      paymentNumber: payment.paymentNumber,
      paymentDate: payment.paymentDate,
      paymentAmount: payment.paymentAmount,
      paymentType: payment.paymentType,
      paymentStatus: payment.paymentStatus,
      customerId: payment.customerId ? String(payment.customerId) : '',
      customerName: customerName(payment.customerId),
    })),
    receiptStats: { excludedDuplicate: deduped.excludedDuplicate },
    options: {
      branches: [{ id: 'plant', name: 'Brother LPG Plant' }],
      customers: customers.map((customer) => ({
        _id: customer._id,
        customerCode: customer.customerCode,
        customerName: customer.customerName,
        label: `${customer.customerCode} – ${customer.customerName}`,
      })),
      cylinderTypes: cylinderTypes.map((type) => ({
        _id: type._id,
        typeName: type.typeName,
        typeCode: type.typeCode,
        capacityKg: type.capacityKg,
        isActive: type.isActive,
      })),
      storageTanks: tanks.map((tank) => ({
        _id: tank._id,
        tankCode: tank.tankCode,
        tankName: tank.tankName,
        label: `${tank.tankCode} – ${tank.tankName}`,
      })),
    },
  };
}

async function compute(resolved) {
  const facts = await loadFacts(resolved);
  const built = math.buildSummaryFromFacts(facts);
  return {
    report: built.report,
    transactions: built.transactions,
    totals: built.totals,
    options: facts.options,
  };
}

function drillFlags(permissionCodes = []) {
  const codes = new Set(permissionCodes);
  return Object.fromEntries(
    Object.entries(DRILL_PERMISSIONS).map(([metric, required]) => [
      metric,
      required.every((code) => codes.has(code)),
    ])
  );
}

async function cachedSummary(query) {
  const resolved = await resolveQuery(query);
  return cache.getOrSet(cacheKey(resolved), () => compute(resolved));
}

async function getSummary(query = {}, permissionCodes = []) {
  const data = await cachedSummary(query);
  return {
    ...data.report,
    options: data.options,
    drilldown: drillFlags(permissionCodes),
  };
}

async function getDrilldown(query = {}, permissionCodes = []) {
  const metric = String(query.metric || '');
  const required = DRILL_PERMISSIONS[metric];
  if (!required) throw new ApiError(400, 'Metric is not valid');
  if (!required.every((code) => permissionCodes.includes(code))) {
    throw new ApiError(403, 'You do not have permission for this action');
  }

  const data = await cachedSummary(query);
  const rows = metric === 'receipts'
    ? data.transactions.receipts
    : metric === 'expenses'
      ? data.transactions.expenses
      : metric === 'collections'
        ? data.transactions.collections
        : data.transactions.sales;
  const page = math.paginateRows(rows, query.page, query.limit);
  const reconciledAmount = metric === 'expenses'
    ? data.totals.expenses
    : metric === 'collections'
      ? data.totals.collections
      : metric === 'profit'
        ? data.totals.grossProfit
        : metric === 'receipts'
          ? null
          : data.totals.netSales;

  return {
    metric,
    ...page,
    reconciledAmount,
    reconciledQuantityKg: metric === 'receipts' ? data.totals.lpgKg : null,
    costStatus: data.report.kpis.grossProfit.costStatus,
    scopeNote: data.report.scope.metrics[{
      sales: 'sales',
      profit: 'grossProfit',
      receipts: 'lpgReceived',
      expenses: 'expenses',
      collections: 'collections',
    }[metric]]?.note || '',
  };
}

module.exports = {
  getSummary,
  getDrilldown,
};
