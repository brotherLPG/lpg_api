const mongoose = require('mongoose');
const {
  LPGReceipt,
  FillingBatch,
  GasLeak,
  GasReserve,
  Supplier,
  StorageTank,
  CylinderType,
  InventoryItem,
  Employee,
  Payment,
} = require('../models');
const cache = require('../config/cache');
const ApiError = require('../utils/ApiError');
const { parsePagination, paginated } = require('../utils/pagination');
const { peekSequentialCode, useSequentialCode } = require('../utils/nextCode');
const { writeAudit } = require('./audit.service');
const { receiptFinance } = require('./finance.service');
const { quoteLeakCost, recomputeTankCosts } = require('./gasCost.service');
const {
  operationKey,
  findApplied,
  remember,
  isOperationConflict,
  replayIfApplied,
} = require('./idempotency.service');
const {
  RECEIPT_STATUSES,
  BATCH_STATUSES,
  PAYMENT_METHOD_OPTIONS,
  PAYMENT_STATUS_OPTIONS,
} = require('../constants/masters');

const RECEIPT_POPULATE = [
  { path: 'supplierId', select: 'supplierCode supplierName contactPersonName phoneNumber city isActive' },
  { path: 'storageTankId', select: 'tankCode tankName capacityKg currentQuantityKg tankStatus' },
  { path: 'receivedByUserId', select: 'fullName emailAddress' },
  { path: 'receivedByEmployeeId', select: 'employeeCode fullName jobTitle employmentStatus' },
];

const FILLING_POPULATE = [
  { path: 'storageTankId', select: 'tankCode tankName capacityKg currentQuantityKg tankStatus' },
  { path: 'cylinderTypeId', select: 'typeCode typeName capacityKg cylinderCategory sellingPricePerCylinder isActive' },
  { path: 'lines.cylinderTypeId', select: 'typeCode typeName capacityKg cylinderCategory sellingPricePerCylinder isActive' },
  { path: 'operatorEmployeeId', select: 'employeeCode fullName jobTitle employmentStatus' },
  { path: 'createdByUserId', select: 'fullName emailAddress' },
];

function roundMoney(value) {
  return Math.round((Number(value) || 0) * 100) / 100;
}

function computePurchaseAmount(quantityKg, rate) {
  return roundMoney(quantityKg * (rate || 0));
}

function receiptStockKg(receivedQuantityKg, leakQuantityKg) {
  const billed = roundMoney(receivedQuantityKg);
  const leak = roundMoney(leakQuantityKg || 0);
  if (leak < 0) {
    throw new ApiError(400, 'Leak quantity cannot be negative');
  }
  if (!(billed > 0)) {
    throw new ApiError(400, 'Received quantity must be greater than 0');
  }
  if (leak >= billed) {
    throw new ApiError(400, 'Leak quantity must be less than the supplier quantity');
  }
  return {
    receivedQuantityKg: billed,
    leakQuantityKg: leak,
    netQuantityKg: roundMoney(billed - leak),
  };
}

function storedReceiptNetKg(doc) {
  if (!doc) return 0;
  if (doc.netQuantityKg != null && doc.netQuantityKg !== '') return roundMoney(doc.netQuantityKg);
  return roundMoney((Number(doc.receivedQuantityKg) || 0) - (Number(doc.leakQuantityKg) || 0));
}

function paymentStatusLabel(status) {
  return PAYMENT_STATUS_OPTIONS.find((item) => item.value === status)?.label || status || 'Unpaid';
}

function paymentMethodLabel(value) {
  return PAYMENT_METHOD_OPTIONS.find((item) => item.value === value)?.label || value || '';
}

function pickReceiptAccountId(body) {
  const raw = body?.accountId || body?.paymentAccountId || body?.paidFromAccountId || body?.payment?.accountId;
  if (!raw) return null;
  if (typeof raw === 'object' && raw._id) return raw._id;
  return raw;
}

function pickReceiptPaymentMethod(body) {
  return body?.paymentMethod || body?.payment?.paymentMethod;
}

function pickReceiptReferenceNumber(body) {
  if (body?.referenceNumber !== undefined) return body.referenceNumber;
  if (body?.payment?.referenceNumber !== undefined) return body.payment.referenceNumber;
  return undefined;
}

function pickReceiptAmountPaid(body, fallback = 0) {
  if (body?.amountPaid !== undefined) return roundMoney(body.amountPaid);
  if (body?.payment?.paymentAmount !== undefined) return roundMoney(body.payment.paymentAmount);
  return roundMoney(fallback);
}

function receiptPaymentBalances(totalAmount, paidAmount) {
  return receiptFinance.deriveBalances(totalAmount, paidAmount, 0);
}

function dayWindow(value) {
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return null;
  const utcMidnight = date.getUTCHours() === 0
    && date.getUTCMinutes() === 0
    && date.getUTCSeconds() === 0
    && date.getUTCMilliseconds() === 0;
  const start = utcMidnight
    ? new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate()))
    : new Date(date.getFullYear(), date.getMonth(), date.getDate());
  return { start, end: new Date(start.getTime() + 24 * 60 * 60 * 1000) };
}

function applyDateRange(filter, field, query) {
  if (query.date) {
    const window = dayWindow(query.date);
    if (window) filter[field] = { $gte: window.start, $lt: window.end };
    return filter;
  }
  if (!query.startDate && !query.endDate) return filter;
  filter[field] = {};
  if (query.startDate) {
    const window = dayWindow(query.startDate);
    if (window) filter[field].$gte = window.start;
  }
  if (query.endDate) {
    const window = dayWindow(query.endDate);
    if (window) filter[field].$lt = window.end;
  }
  return filter;
}

function receiptStatusOf(doc) {
  return doc.receiptStatus || 'confirmed';
}

function receiptStatusLabel(status) {
  return RECEIPT_STATUSES.find((item) => item.value === status)?.label || 'Confirmed';
}

function employeeLabel(employee) {
  if (!employee || !employee.fullName) return '';
  return employee.jobTitle ? `${employee.fullName} (${employee.jobTitle})` : employee.fullName;
}

function resolveReceiptStatus(body, fallback = 'confirmed') {
  if (body.saveAsDraft === true) return 'pending';
  if (body.receiptStatus) return body.receiptStatus;
  return fallback;
}

function toReceiptItem(doc) {
  const receiptStatus = receiptStatusOf(doc);
  const tank = doc.storageTankId && doc.storageTankId.tankCode ? doc.storageTankId : null;
  const employee = doc.receivedByEmployeeId && doc.receivedByEmployeeId.fullName
    ? doc.receivedByEmployeeId
    : null;

  return {
    _id: doc._id,
    receiptNumber: doc.receiptNumber,
    supplierId: doc.supplierId?._id || doc.supplierId,
    supplierName: doc.supplierId?.supplierName || '',
    supplier: doc.supplierId && doc.supplierId.supplierName
      ? {
          _id: doc.supplierId._id,
          supplierCode: doc.supplierId.supplierCode,
          supplierName: doc.supplierId.supplierName,
        }
      : doc.supplierId,
    receivedAt: doc.receivedAt,
    truckRegistrationNumber: doc.truckRegistrationNumber || '',
    receivedQuantityKg: doc.receivedQuantityKg,
    leakQuantityKg: roundMoney(doc.leakQuantityKg || 0),
    netQuantityKg: doc.netQuantityKg != null && doc.netQuantityKg !== ''
      ? roundMoney(doc.netQuantityKg)
      : roundMoney((Number(doc.receivedQuantityKg) || 0) - (Number(doc.leakQuantityKg) || 0)),
    purchaseRatePerKg: doc.purchaseRatePerKg || 0,
    totalPurchaseAmount: doc.totalPurchaseAmount || 0,
    paidAmount: roundMoney(doc.paidAmount || 0),
    outstandingAmount: roundMoney(
      doc.outstandingAmount
      ?? ((doc.totalPurchaseAmount || 0) - (doc.paidAmount || 0))
    ),
    paymentStatus: doc.paymentStatus || 'unpaid',
    paymentStatusLabel: paymentStatusLabel(doc.paymentStatus || 'unpaid'),
    paymentMethod: doc.paymentMethod || '',
    paymentMethodLabel: doc.paymentMethod ? paymentMethodLabel(doc.paymentMethod) : '',
    referenceNumber: doc.referenceNumber || '',
    receiptStatus,
    receiptStatusLabel: receiptStatusLabel(receiptStatus),
    supplierInvoiceNumber: doc.supplierInvoiceNumber || '',
    remarks: doc.remarks || '',
    receivedByUserId: doc.receivedByUserId,
    receivedByEmployeeId: employee
      ? {
          _id: employee._id,
          employeeCode: employee.employeeCode,
          fullName: employee.fullName,
          jobTitle: employee.jobTitle || '',
        }
      : doc.receivedByEmployeeId || null,
    receivedByEmployeeName: employeeLabel(employee),
    storageTankId: tank?._id || doc.storageTankId || null,
    tank: tank
      ? {
          _id: tank._id,
          tankCode: tank.tankCode,
          tankName: tank.tankName,
          currentQuantityKg: tank.currentQuantityKg,
          capacityKg: tank.capacityKg,
        }
      : null,
    createdAt: doc.createdAt,
    updatedAt: doc.updatedAt,
  };
}

function resolveBatchStatus(body, fallback = 'pending') {
  if (body.batchStatus) return body.batchStatus;
  return fallback;
}

function batchStatusOf(doc) {
  return doc.batchStatus || 'completed';
}

function batchStatusLabel(status) {
  return BATCH_STATUSES.find((item) => item.value === status)?.label || 'Completed';
}

function tankDisplayName(tank) {
  if (!tank) return '';
  const current = tank.currentQuantityKg || 0;
  const capacity = tank.capacityKg || 0;
  return `${tank.tankCode} — ${tank.tankName} (${current.toLocaleString('en-US')} / ${capacity.toLocaleString('en-US')} KG)`;
}

function populatedCylinderType(value) {
  return value && value.typeName ? value : null;
}

function sourceFillingLines(doc) {
  if (Array.isArray(doc.lines) && doc.lines.length > 0) return doc.lines;
  return [{
    cylinderTypeId: doc.cylinderTypeId,
    cylinderCount: doc.cylinderCount,
    targetFillWeightKg: doc.targetFillWeightKg,
    residualRecoveredKg: doc.residualRecoveredKg || 0,
    reserveGasKg: doc.reserveGasKg || 0,
    actualLpgUsedKg: doc.actualLpgUsedKg,
  }];
}

function mapFillingLine(line) {
  const type = populatedCylinderType(line.cylinderTypeId);
  const cylinderCount = Number(line.cylinderCount) || 0;
  const targetFillWeightKg = Number(line.targetFillWeightKg) || 0;
  const residualRecoveredKg = Number(line.residualRecoveredKg) || 0;
  const expectedFillKg = roundMoney(cylinderCount * targetFillWeightKg);
  const actualLpgUsedKg = line.actualLpgUsedKg != null
    ? roundMoney(line.actualLpgUsedKg)
    : expectedFillKg;
  const reserveGasKg = line.reserveGasKg != null && line.reserveGasKg !== ''
    ? roundMoney(line.reserveGasKg)
    : roundMoney(Math.max(0, actualLpgUsedKg + residualRecoveredKg - expectedFillKg));

  return {
    cylinderTypeId: type?._id || line.cylinderTypeId || null,
    cylinderTypeName: type?.typeName || '',
    cylinderType: type
      ? {
          _id: type._id,
          typeCode: type.typeCode,
          typeName: type.typeName,
          capacityKg: type.capacityKg,
        }
      : null,
    cylinderCount,
    targetFillWeightKg,
    expectedFillKg,
    residualRecoveredKg,
    reserveGasKg,
    actualLpgUsedKg,
  };
}

function toFillingItem(doc) {
  const batchStatus = batchStatusOf(doc);
  const tank = doc.storageTankId && doc.storageTankId.tankCode ? doc.storageTankId : null;
  const operator = doc.operatorEmployeeId && doc.operatorEmployeeId.fullName ? doc.operatorEmployeeId : null;
  const lines = sourceFillingLines(doc).map(mapFillingLine);
  const first = lines[0] || {};
  const cylinderCount = lines.reduce((sum, line) => sum + line.cylinderCount, 0);
  const expectedFillKg = roundMoney(lines.reduce((sum, line) => sum + line.expectedFillKg, 0));
  const residualRecoveredKg = roundMoney(lines.reduce((sum, line) => sum + line.residualRecoveredKg, 0));
  const reserveGasKg = roundMoney(lines.reduce((sum, line) => sum + (line.reserveGasKg || 0), 0));
  const actualLpgUsedKg = roundMoney(lines.reduce((sum, line) => sum + line.actualLpgUsedKg, 0));
  const cylinderTypeName = lines.length > 1
    ? lines
      .filter((line) => line.cylinderTypeName)
      .map((line) => `${line.cylinderTypeName} × ${line.cylinderCount}`)
      .join(', ')
    : (first.cylinderTypeName || '');

  return {
    _id: doc._id,
    batchNumber: doc.batchNumber,
    fillingDate: doc.fillingDate,
    cylinderCount,
    targetFillWeightKg: first.targetFillWeightKg ?? doc.targetFillWeightKg,
    expectedFillKg,
    residualRecoveredKg,
    reserveGasKg,
    actualLpgUsedKg,
    lines,
    remarks: doc.remarks || '',
    batchStatus,
    batchStatusLabel: batchStatusLabel(batchStatus),
    storageTankId: tank?._id || doc.storageTankId || null,
    sourceTankName: tank?.tankName || '',
    tank: tank
      ? {
          _id: tank._id,
          tankCode: tank.tankCode,
          tankName: tank.tankName,
          currentQuantityKg: tank.currentQuantityKg,
          capacityKg: tank.capacityKg,
          displayName: tankDisplayName(tank),
        }
      : null,
    cylinderTypeId: first.cylinderTypeId || doc.cylinderTypeId || null,
    cylinderTypeName,
    cylinderType: first.cylinderType || null,
    operatorEmployeeId: operator?._id || doc.operatorEmployeeId || null,
    operatorName: employeeLabel(operator),
    operator: operator
      ? {
          _id: operator._id,
          employeeCode: operator.employeeCode,
          fullName: operator.fullName,
          jobTitle: operator.jobTitle || '',
        }
      : null,
    createdByUserId: doc.createdByUserId,
    createdAt: doc.createdAt,
    updatedAt: doc.updatedAt,
  };
}

function currentMonthRange(now = new Date()) {
  const start = new Date(now.getFullYear(), now.getMonth(), 1);
  const end = new Date(now.getFullYear(), now.getMonth() + 1, 1);
  return { start, end };
}

function invalidateOps() {
  cache.delByPrefix('storage-tanks:');
  cache.delByPrefix('inventory-items:');
  cache.delByPrefix('lpg-receipts:');
  cache.delByPrefix('filling-batches:');
  cache.delByPrefix('payments:');
  cache.delByPrefix('suppliers:');
  cache.delByPrefix('accounts:');
  cache.delByPrefix('reports:summary:');
}

async function withTransaction(work) {
  const session = await mongoose.startSession();
  try {
    let result;
    await session.withTransaction(async () => {
      result = await work(session);
    });
    return result;
  } finally {
    await session.endSession();
  }
}

async function assignNumber(Model, field, prefix, provided, session, pad = 3) {
  return useSequentialCode(Model, field, prefix, provided, pad, session);
}

async function assertSupplier(supplierId, session) {
  const supplier = await Supplier.findById(supplierId).session(session);
  if (!supplier) {
    throw new ApiError(400, 'Supplier not found');
  }
  if (!supplier.isActive) {
    throw new ApiError(400, 'Supplier is inactive');
  }
  return supplier;
}

async function resolveTankId(storageTankId, session) {
  if (storageTankId) {
    await assertTank(storageTankId, session);
    return storageTankId;
  }
  const tank = await StorageTank.findOne().sort({ createdAt: 1 }).session(session);
  if (!tank) {
    throw new ApiError(400, 'No storage tank is configured');
  }
  await assertTank(tank._id, session);
  return tank._id;
}

async function assertTank(tankId, session, { mustBeOperational = true } = {}) {
  const tank = await StorageTank.findById(tankId).session(session);
  if (!tank) {
    throw new ApiError(400, 'StorageTank not found');
  }
  if (mustBeOperational && tank.tankStatus !== 'operational') {
    throw new ApiError(400, 'StorageTank is not operational');
  }
  return tank;
}

async function assertCylinderType(cylinderTypeId, session) {
  const cylinderType = await CylinderType.findById(cylinderTypeId).session(session);
  if (!cylinderType) {
    throw new ApiError(400, 'CylinderType not found');
  }
  if (!cylinderType.isActive) {
    throw new ApiError(400, 'CylinderType is inactive');
  }
  return cylinderType;
}

async function assertEmployee(employeeId, session) {
  const employee = await Employee.findById(employeeId).session(session);
  if (!employee) {
    throw new ApiError(400, 'Employee not found');
  }
  if (employee.employmentStatus === 'terminated') {
    throw new ApiError(400, 'Employee is terminated');
  }
  return employee;
}

async function findCylinderStock(cylinderTypeId, itemCategory, session) {
  return InventoryItem.findOne({
    cylinderTypeId,
    itemCategory,
    isActive: true,
  }).session(session);
}

async function incrementTank(tankId, quantityKg, session) {
  const tank = await StorageTank.findOneAndUpdate(
    {
      _id: tankId,
      tankStatus: 'operational',
      $expr: { $lte: [{ $add: ['$currentQuantityKg', quantityKg] }, '$capacityKg'] },
    },
    { $inc: { currentQuantityKg: quantityKg } },
    { new: true, session }
  );
  if (!tank) {
    throw new ApiError(400, 'Tank cannot accept this quantity (capacity or status)');
  }
  return tank;
}

async function decrementTank(tankId, quantityKg, session) {
  const tank = await StorageTank.findOneAndUpdate(
    {
      _id: tankId,
      currentQuantityKg: { $gte: quantityKg },
    },
    { $inc: { currentQuantityKg: -quantityKg } },
    { new: true, session }
  );
  if (!tank) {
    throw new ApiError(400, 'Tank does not have enough LPG for this quantity');
  }
  return tank;
}

async function incrementFilled(itemId, count, session) {
  return InventoryItem.findByIdAndUpdate(
    itemId,
    { $inc: { currentQuantity: count } },
    { new: true, session }
  );
}

async function restoreTank(tankId, quantityKg, session) {
  const tank = await StorageTank.findByIdAndUpdate(
    tankId,
    { $inc: { currentQuantityKg: quantityKg } },
    { new: true, session }
  );
  if (!tank) {
    throw new ApiError(400, 'StorageTank not found');
  }
  return tank;
}

function populateQuery(query, paths) {
  paths.forEach((path) => {
    query = query.populate(path);
  });
  return query;
}

async function getReceiptFormOptions(query = {}) {
  const [suppliers, employees, tank, nextReceiptNumber, accounts] = await Promise.all([
    Supplier.find({ isActive: true }).select('supplierCode supplierName contactPersonName').sort({ supplierName: 1 }).lean(),
    Employee.find({ employmentStatus: { $ne: 'terminated' } })
      .select('employeeCode fullName jobTitle employmentStatus')
      .sort({ fullName: 1 })
      .lean(),
    StorageTank.findOne().sort({ createdAt: 1 }).lean(),
    peekSequentialCode(LPGReceipt, 'receiptNumber', 'RCP'),
    receiptFinance.loadActiveAccounts(),
  ]);

  if (!tank) {
    throw new ApiError(400, 'No storage tank is configured');
  }

  let ledgerBalance = 0;
  let outstandingReceipts = [];
  if (query.supplierId) {
    [ledgerBalance, outstandingReceipts] = await Promise.all([
      receiptFinance.supplierLedgerOutstanding(query.supplierId),
      receiptFinance.outstandingReceiptsForSupplier(query.supplierId),
    ]);
  }

  return {
    nextReceiptNumber,
    paymentMethods: PAYMENT_METHOD_OPTIONS,
    paymentStatuses: PAYMENT_STATUS_OPTIONS,
    statuses: RECEIPT_STATUSES,
    ledgerBalance,
    ledgerBalanceLabel: query.supplierId ? `Rs. ${roundMoney(ledgerBalance).toLocaleString('en-US')} Outstanding` : '',
    outstandingReceipts,
    suppliers: suppliers.map((supplier) => ({
      _id: supplier._id,
      supplierCode: supplier.supplierCode,
      supplierName: supplier.supplierName,
    })),
    employees: employees.map((employee) => ({
      _id: employee._id,
      employeeCode: employee.employeeCode,
      fullName: employee.fullName,
      jobTitle: employee.jobTitle || '',
      displayName: employeeLabel(employee),
    })),
    tank: {
      _id: tank._id,
      tankCode: tank.tankCode,
      tankName: tank.tankName,
      currentQuantityKg: tank.currentQuantityKg,
      capacityKg: tank.capacityKg,
      availableCapacityKg: roundMoney((tank.capacityKg || 0) - (tank.currentQuantityKg || 0)),
      tankStatus: tank.tankStatus,
    },
    accounts: accounts.map(receiptFinance.mapAccountOption),
  };
}

async function getFillingFormOptions() {
  const [cylinderTypes, employees, tank, nextBatchNumber] = await Promise.all([
    CylinderType.find({ isActive: true })
      .select('typeCode typeName capacityKg cylinderCategory tareWeightKg sellingPricePerCylinder')
      .sort({ capacityKg: 1 })
      .lean(),
    Employee.find({ employmentStatus: { $ne: 'terminated' } })
      .select('employeeCode fullName jobTitle employmentStatus')
      .sort({ fullName: 1 })
      .lean(),
    StorageTank.findOne().sort({ createdAt: -1 }).lean(),
    peekSequentialCode(FillingBatch, 'batchNumber', 'FLL'),
  ]);

  if (!tank) {
    throw new ApiError(400, 'No storage tank is configured');
  }

  return {
    nextBatchNumber,
    statuses: BATCH_STATUSES,
    tank: {
      _id: tank._id,
      tankCode: tank.tankCode,
      tankName: tank.tankName,
      currentQuantityKg: tank.currentQuantityKg,
      capacityKg: tank.capacityKg,
      availableCapacityKg: roundMoney((tank.capacityKg || 0) - (tank.currentQuantityKg || 0)),
      tankStatus: tank.tankStatus,
      displayName: tankDisplayName(tank),
    },
    cylinderTypes: cylinderTypes.map((type) => ({
      _id: type._id,
      typeCode: type.typeCode,
      typeName: type.typeName,
      capacityKg: type.capacityKg,
      cylinderCategory: type.cylinderCategory || '',
    })),
    employees: employees.map((employee) => ({
      _id: employee._id,
      employeeCode: employee.employeeCode,
      fullName: employee.fullName,
      jobTitle: employee.jobTitle || '',
      displayName: employeeLabel(employee),
    })),
  };
}

async function getReceiptById(id) {
  const doc = await populateQuery(LPGReceipt.findById(id), RECEIPT_POPULATE);
  if (!doc) {
    throw new ApiError(404, 'LPGReceipt not found');
  }
  const plain = typeof doc.toObject === 'function' ? doc.toObject() : doc;
  const [receipt] = await receiptFinance.attachReceiptPaymentAccounts([toReceiptItem(plain)]);
  const [form, balances] = await Promise.all([
    getReceiptFormOptions({ supplierId: receipt.supplierId }),
    receiptFinance.supplierBalancesForReceipt(receipt.supplierId, receipt._id, receipt.receiptStatus),
  ]);
  return {
    ...receipt,
    ...balances,
    form,
  };
}

async function getFillingById(id) {
  const [doc, form] = await Promise.all([
    populateQuery(FillingBatch.findById(id), FILLING_POPULATE),
    getFillingFormOptions(),
  ]);
  if (!doc) {
    throw new ApiError(404, 'FillingBatch not found');
  }
  return {
    ...toFillingItem(doc),
    form,
  };
}

async function listReceipts(query) {
  const { page, limit, skip } = parsePagination(query);
  await receiptFinance.backfillReceiptPaymentBalances();
  const filter = applyDateRange({}, 'receivedAt', query);
  if (query.supplierId) filter.supplierId = query.supplierId;
  if (query.storageTankId) filter.storageTankId = query.storageTankId;
  if (query.paymentStatus) filter.paymentStatus = query.paymentStatus;
  if (query.receiptStatus === 'pending') {
    filter.receiptStatus = 'pending';
  } else if (query.receiptStatus === 'confirmed') {
    filter.receiptStatus = { $ne: 'pending' };
  }

  if (query.search) {
    const search = query.search.trim();
    const matchingSuppliers = await Supplier.find({
      supplierName: { $regex: search, $options: 'i' },
    }).select('_id');
    filter.$or = [
      { receiptNumber: { $regex: search, $options: 'i' } },
      { supplierInvoiceNumber: { $regex: search, $options: 'i' } },
      { truckRegistrationNumber: { $regex: search, $options: 'i' } },
      { supplierId: { $in: matchingSuppliers.map((supplier) => supplier._id) } },
    ];
  }

  const { start: monthStart, end: monthEnd } = currentMonthRange();
  const hasDate = Boolean(query.date || query.startDate || query.endDate);
  const monthMatch = hasDate ? filter : { ...filter, receivedAt: { $gte: monthStart, $lt: monthEnd } };
  const pendingMatch = filter.receiptStatus && filter.receiptStatus !== 'pending'
    ? { _id: { $exists: false } }
    : { ...filter, receiptStatus: 'pending' };
  const findQuery = populateQuery(
    LPGReceipt.find(filter).sort({ receivedAt: -1, createdAt: -1 }).skip(skip).limit(limit),
    RECEIPT_POPULATE
  );

  const [items, total, monthAgg, pendingReceipts, outstandingAgg, suppliers] = await Promise.all([
    findQuery.lean(),
    LPGReceipt.countDocuments(filter),
    LPGReceipt.aggregate([
      { $match: monthMatch },
      {
        $group: {
          _id: null,
          shipmentCount: { $sum: 1 },
          quantityKg: { $sum: '$receivedQuantityKg' },
          purchaseCost: { $sum: '$totalPurchaseAmount' },
        },
      },
    ]),
    LPGReceipt.countDocuments(pendingMatch),
    LPGReceipt.aggregate([
      { $match: { receiptStatus: 'confirmed' } },
      { $group: { _id: null, outstanding: { $sum: '$outstandingAmount' } } },
    ]),
    Supplier.find({ isActive: true }).select('supplierCode supplierName').sort({ supplierName: 1 }).lean(),
  ]);

  const month = monthAgg[0] || { shipmentCount: 0, quantityKg: 0, purchaseCost: 0 };
  const mapped = await receiptFinance.attachReceiptPaymentAccounts(items.map(toReceiptItem));

  return {
    ...paginated(mapped, total, page, limit),
    summary: {
      thisMonthReceipts: month.shipmentCount || 0,
      thisMonthQuantityKg: roundMoney(month.quantityKg || 0),
      thisMonthPurchaseCost: roundMoney(month.purchaseCost || 0),
      pendingReceipts,
      outstandingPurchaseAmount: roundMoney(outstandingAgg[0]?.outstanding),
    },
    meta: {
      statuses: RECEIPT_STATUSES,
      paymentStatuses: PAYMENT_STATUS_OPTIONS,
      suppliers: suppliers.map((supplier) => ({
        _id: supplier._id,
        supplierCode: supplier.supplierCode,
        supplierName: supplier.supplierName,
      })),
    },
  };
}

async function listFillings(query) {
  const { page, limit, skip } = parsePagination(query);
  const filter = applyDateRange({}, 'fillingDate', query);
  if (query.storageTankId) filter.storageTankId = query.storageTankId;
  if (query.cylinderTypeId) {
    filter.$and = filter.$and || [];
    filter.$and.push({
      $or: [
        { cylinderTypeId: query.cylinderTypeId },
        { 'lines.cylinderTypeId': query.cylinderTypeId },
      ],
    });
  }
  if (query.operatorEmployeeId) filter.operatorEmployeeId = query.operatorEmployeeId;
  if (query.batchStatus === 'pending') {
    filter.batchStatus = 'pending';
  } else if (query.batchStatus === 'completed') {
    filter.batchStatus = { $ne: 'pending' };
  }

  if (query.search) {
    const search = query.search.trim();
    const regex = { $regex: search, $options: 'i' };
    const [tanks, types, operators] = await Promise.all([
      StorageTank.find({ $or: [{ tankName: regex }, { tankCode: regex }] }).select('_id'),
      CylinderType.find({ $or: [{ typeName: regex }, { typeCode: regex }] }).select('_id'),
      Employee.find({ fullName: regex }).select('_id'),
    ]);
    filter.$or = [
      { batchNumber: regex },
      { remarks: regex },
      { storageTankId: { $in: tanks.map((item) => item._id) } },
      { cylinderTypeId: { $in: types.map((item) => item._id) } },
      { 'lines.cylinderTypeId': { $in: types.map((item) => item._id) } },
      { operatorEmployeeId: { $in: operators.map((item) => item._id) } },
    ];
  }

  const findQuery = populateQuery(
    FillingBatch.find(filter).sort({ fillingDate: -1, createdAt: -1 }).skip(skip).limit(limit),
    FILLING_POPULATE
  );

  const summaryPipeline = Object.keys(filter).length ? [{ $match: filter }] : [];
  const [items, total, summaryAgg, pending] = await Promise.all([
    findQuery.lean(),
    FillingBatch.countDocuments(filter),
    FillingBatch.aggregate([
      ...summaryPipeline,
      {
        $group: {
          _id: null,
          totalBatches: { $sum: 1 },
          totalQuantityKg: {
            $sum: {
              $cond: [{ $ne: ['$batchStatus', 'pending'] }, '$actualLpgUsedKg', 0],
            },
          },
          totalResidualRecoveredKg: {
            $sum: {
              $cond: [{ $ne: ['$batchStatus', 'pending'] }, { $ifNull: ['$residualRecoveredKg', 0] }, 0],
            },
          },
          totalReserveGasKg: {
            $sum: {
              $cond: [{ $ne: ['$batchStatus', 'pending'] }, { $ifNull: ['$reserveGasKg', 0] }, 0],
            },
          },
          completed: {
            $sum: { $cond: [{ $ne: ['$batchStatus', 'pending'] }, 1, 0] },
          },
        },
      },
    ]),
    FillingBatch.countDocuments(
      filter.batchStatus && filter.batchStatus !== 'pending'
        ? { _id: { $exists: false } }
        : { ...filter, batchStatus: 'pending' }
    ),
  ]);

  const stats = summaryAgg[0] || {
    totalBatches: 0,
    totalQuantityKg: 0,
    totalResidualRecoveredKg: 0,
    totalReserveGasKg: 0,
    completed: 0,
  };

  return {
    ...paginated(items.map(toFillingItem), total, page, limit),
    summary: {
      totalBatches: stats.totalBatches || 0,
      totalQuantityKg: roundMoney(stats.totalQuantityKg || 0),
      totalResidualRecoveredKg: roundMoney(stats.totalResidualRecoveredKg || 0),
      totalReserveGasKg: roundMoney(stats.totalReserveGasKg || 0),
      completed: stats.completed || 0,
      pending,
    },
    meta: {
      statuses: BATCH_STATUSES,
    },
  };
}

async function createReceipt(body, req) {
  const operationId = operationKey(req, body);
  if (operationId) {
    const replay = await replayIfApplied(operationId, getReceiptById);
    if (replay) return replay;
  }

  let result;
  try {
    result = await withTransaction(async (session) => {
    if (operationId) {
      const prior = await findApplied(operationId, session);
      if (prior?.entityId) return { replayId: prior.entityId };
    }
    await assertSupplier(body.supplierId, session);
    await assertEmployee(body.receivedByEmployeeId, session);
    const tank = await StorageTank.findById(await resolveTankId(body.storageTankId, session)).session(session);
    if (!tank) {
      throw new ApiError(400, 'No storage tank is configured');
    }
    await assertTank(tank._id, session);

    const receiptNumber = await assignNumber(LPGReceipt, 'receiptNumber', 'RCP', body.receiptNumber, session);
    const stock = receiptStockKg(body.receivedQuantityKg, body.leakQuantityKg);
    const receivedQuantityKg = stock.receivedQuantityKg;
    const purchaseRatePerKg = body.purchaseRatePerKg;
    const receiptStatus = resolveReceiptStatus(body, 'confirmed');
    const totalPurchaseAmount = computePurchaseAmount(receivedQuantityKg, purchaseRatePerKg);
    const amountPaid = pickReceiptAmountPaid(body, 0);
    if (amountPaid > totalPurchaseAmount) {
      throw new ApiError(400, 'Amount paid cannot exceed purchase total');
    }
    const balances = receiptPaymentBalances(totalPurchaseAmount, amountPaid);
    const quantityBeforeKg = tank.currentQuantityKg || 0;
    const payload = {
      receiptNumber,
      supplierId: body.supplierId,
      storageTankId: tank._id,
      receivedQuantityKg,
      leakQuantityKg: stock.leakQuantityKg,
      netQuantityKg: stock.netQuantityKg,
      purchaseRatePerKg,
      totalPurchaseAmount,
      paidAmount: amountPaid,
      outstandingAmount: balances.outstandingAmount,
      paymentStatus: balances.paymentStatus,
      paymentMethod: pickReceiptPaymentMethod(body),
      referenceNumber: pickReceiptReferenceNumber(body) || '',
      truckRegistrationNumber: body.truckRegistrationNumber,
      receivedAt: body.receivedAt || new Date(),
      supplierInvoiceNumber: body.supplierInvoiceNumber,
      receivedByUserId: req.user._id,
      receivedByEmployeeId: body.receivedByEmployeeId,
      remarks: body.remarks || '',
      receiptStatus,
      ...(operationId ? { clientOperationId: operationId } : {}),
    };

    const [doc] = await LPGReceipt.create([payload], { session });
    let quantityAfterKg = quantityBeforeKg;
    if (receiptStatus === 'confirmed') {
      const updatedTank = await incrementTank(tank._id, stock.netQuantityKg, session);
      quantityAfterKg = updatedTank.currentQuantityKg;
      if (amountPaid > 0) {
        await receiptFinance.postSupplierPayment({
          receipt: doc,
          supplierId: body.supplierId,
          amount: amountPaid,
          accountId: pickReceiptAccountId(body),
          paymentMethod: pickReceiptPaymentMethod(body),
          paymentDate: payload.receivedAt,
          referenceNumber: payload.referenceNumber,
          userId: req.user._id,
        }, session);
      }
    }

    await recomputeTankCosts([tank._id], session);

    await writeAudit({
      req,
      session,
      actionName: 'create',
      moduleName: 'lpg-receipts',
      entityName: 'LPGReceipt',
      entityId: doc._id,
      newValues: {
        ...payload,
        tankQuantityAfterKg: quantityAfterKg,
      },
    });

    if (operationId) {
      await remember(session, {
        operationId,
        entity: 'lpg-receipts',
        action: 'create',
        entityId: doc._id,
      });
    }

    return {
      id: doc._id,
      inventoryUpdate: {
        tankCode: tank.tankCode,
        tankName: tank.tankName,
        quantityBeforeKg,
        quantityAfterKg,
        applied: receiptStatus === 'confirmed',
      },
    };
    });
  } catch (error) {
    if (operationId && isOperationConflict(error)) {
      const replay = await replayIfApplied(operationId, getReceiptById);
      if (replay) return replay;
    }
    throw error;
  }

  if (result?.replayId) return getReceiptById(result.replayId);
  invalidateOps();
  const receipt = await getReceiptById(result.id);
  return {
    ...receipt,
    tankQuantityAfterKg: result.inventoryUpdate.quantityAfterKg,
    inventoryUpdate: result.inventoryUpdate,
  };
}

async function updateReceipt(id, body, req) {
  const operationId = operationKey(req, body);
  if (operationId) {
    const replay = await replayIfApplied(operationId, getReceiptById);
    if (replay) return replay;
  }

  let result;
  try {
    result = await withTransaction(async (session) => {
    if (operationId) {
      const prior = await findApplied(operationId, session);
      if (prior?.entityId) return { replayId: prior.entityId };
    }
    const existing = await LPGReceipt.findById(id).session(session);
    if (!existing) {
      throw new ApiError(404, 'LPGReceipt not found');
    }

    if (body.receiptNumber && body.receiptNumber !== existing.receiptNumber) {
      const taken = await LPGReceipt.findOne({ receiptNumber: body.receiptNumber, _id: { $ne: id } }).session(session);
      if (taken) {
        throw new ApiError(409, 'receiptNumber already exists');
      }
    }

    const nextSupplierId = body.supplierId || existing.supplierId;
    const nextTankId = body.storageTankId || existing.storageTankId;
    const nextQty = body.receivedQuantityKg ?? existing.receivedQuantityKg;
    const nextLeak = body.leakQuantityKg !== undefined ? body.leakQuantityKg : (existing.leakQuantityKg || 0);
    const nextStock = receiptStockKg(nextQty, nextLeak);
    const nextRate = body.purchaseRatePerKg ?? existing.purchaseRatePerKg;
    const previousStatus = receiptStatusOf(existing);
    const nextStatus = resolveReceiptStatus(body, previousStatus);
    const nextTotal = computePurchaseAmount(nextStock.receivedQuantityKg, nextRate);
    const wantsAmountPaid = body.amountPaid !== undefined || body.payment?.paymentAmount !== undefined;
    const nextPaidAmount = wantsAmountPaid
      ? pickReceiptAmountPaid(body, existing.paidAmount || 0)
      : roundMoney(existing.paidAmount || 0);

    if (String(nextSupplierId) !== String(existing.supplierId)) {
      if ((existing.paidAmount || 0) > 0) {
        throw new ApiError(400, 'Cannot change supplier on a receipt that has payments');
      }
      await assertSupplier(nextSupplierId, session);
    }
    if (body.receivedByEmployeeId && String(body.receivedByEmployeeId) !== String(existing.receivedByEmployeeId)) {
      await assertEmployee(body.receivedByEmployeeId, session);
    }

    if (nextPaidAmount > nextTotal) {
      throw new ApiError(400, 'Amount paid cannot exceed purchase total');
    }

    const previousNetKg = storedReceiptNetKg(existing);
    const qtyChanged = nextStock.netQuantityKg !== previousNetKg;
    const tankChanged = String(nextTankId) !== String(existing.storageTankId);
    const wasConfirmed = previousStatus === 'confirmed';
    const willConfirm = nextStatus === 'confirmed';

    if (wasConfirmed && !willConfirm && (existing.paidAmount || 0) > 0) {
      throw new ApiError(400, 'Cannot mark a paid LPG receipt as pending');
    }
    if (wasConfirmed && wantsAmountPaid) {
      throw new ApiError(400, 'Record a supplier payment instead of changing amount paid on a confirmed receipt');
    }

    if (wasConfirmed && willConfirm && (qtyChanged || tankChanged)) {
      await decrementTank(existing.storageTankId, previousNetKg, session);
      await assertTank(nextTankId, session);
      await incrementTank(nextTankId, nextStock.netQuantityKg, session);
    } else if (!wasConfirmed && willConfirm) {
      await assertTank(nextTankId, session);
      await incrementTank(nextTankId, nextStock.netQuantityKg, session);
    } else if (wasConfirmed && !willConfirm) {
      await decrementTank(existing.storageTankId, previousNetKg, session);
    }

    const oldValues = {
      receivedQuantityKg: existing.receivedQuantityKg,
      storageTankId: existing.storageTankId,
      purchaseRatePerKg: existing.purchaseRatePerKg,
      paidAmount: existing.paidAmount,
    };

    existing.receiptNumber = body.receiptNumber || existing.receiptNumber;
    existing.supplierId = nextSupplierId;
    existing.storageTankId = nextTankId;
    existing.receivedQuantityKg = nextStock.receivedQuantityKg;
    existing.leakQuantityKg = nextStock.leakQuantityKg;
    existing.netQuantityKg = nextStock.netQuantityKg;
    existing.purchaseRatePerKg = nextRate;
    existing.totalPurchaseAmount = nextTotal;
    existing.paidAmount = nextPaidAmount;
    const balances = receiptPaymentBalances(nextTotal, nextPaidAmount);
    existing.outstandingAmount = balances.outstandingAmount;
    existing.paymentStatus = balances.paymentStatus;
    existing.receiptStatus = nextStatus;
    if (body.receivedByEmployeeId !== undefined) existing.receivedByEmployeeId = body.receivedByEmployeeId;
    if (body.truckRegistrationNumber !== undefined) existing.truckRegistrationNumber = body.truckRegistrationNumber;
    if (body.receivedAt !== undefined) existing.receivedAt = body.receivedAt;
    if (body.supplierInvoiceNumber !== undefined) existing.supplierInvoiceNumber = body.supplierInvoiceNumber;
    if (body.remarks !== undefined) existing.remarks = body.remarks;
    if (body.paymentMethod !== undefined || body.payment?.paymentMethod !== undefined) {
      existing.paymentMethod = pickReceiptPaymentMethod(body);
    }
    if (body.referenceNumber !== undefined || body.payment?.referenceNumber !== undefined) {
      existing.referenceNumber = pickReceiptReferenceNumber(body) || '';
    }
    if (operationId) existing.clientOperationId = operationId;
    await existing.save({ session });
    await recomputeTankCosts([oldValues.storageTankId, nextTankId], session);

    if (!wasConfirmed && willConfirm && nextPaidAmount > 0) {
      const alreadyPaid = await Payment.countDocuments({
        paymentType: 'pay',
        lpgReceiptId: existing._id,
        paymentStatus: { $ne: 'pending' },
      }).session(session);
      if (!alreadyPaid) {
        await receiptFinance.postSupplierPayment({
          receipt: existing,
          supplierId: nextSupplierId,
          amount: nextPaidAmount,
          accountId: pickReceiptAccountId(body),
          paymentMethod: pickReceiptPaymentMethod(body) || existing.paymentMethod,
          paymentDate: existing.receivedAt,
          referenceNumber: pickReceiptReferenceNumber(body) ?? existing.referenceNumber,
          userId: req.user._id,
        }, session);
      }
    }

    await writeAudit({
      req,
      session,
      actionName: 'update',
      moduleName: 'lpg-receipts',
      entityName: 'LPGReceipt',
      entityId: existing._id,
      oldValues,
      newValues: body,
    });

    if (operationId) {
      await remember(session, {
        operationId,
        entity: 'lpg-receipts',
        action: 'update',
        entityId: existing._id,
      });
    }

    return existing._id;
    });
  } catch (error) {
    if (operationId && isOperationConflict(error)) {
      const replay = await replayIfApplied(operationId, getReceiptById);
      if (replay) return replay;
    }
    throw error;
  }

  if (result?.replayId) return getReceiptById(result.replayId);
  invalidateOps();
  return getReceiptById(result);
}

async function applyFillingLines({ storageTankId, lines }, session) {
  await assertTank(storageTankId, session);
  const totalUsedKg = roundMoney(lines.reduce((sum, line) => sum + Number(line.actualLpgUsedKg || 0), 0));
  const tank = await decrementTank(storageTankId, totalUsedKg, session);

  for (const line of lines) {
    const filledItem = await findCylinderStock(line.cylinderTypeId, 'filled-cylinder', session);
    if (!filledItem) {
      const cylinderType = await CylinderType.findById(line.cylinderTypeId).session(session);
      const name = cylinderType?.typeName || 'this cylinder type';
      throw new ApiError(400, `No active filled inventory item for ${name}`);
    }
    await incrementFilled(filledItem._id, line.cylinderCount, session);
  }

  return tank;
}

async function reverseFillingLines({ storageTankId, lines }, session) {
  const totalUsedKg = roundMoney(lines.reduce((sum, line) => sum + Number(line.actualLpgUsedKg || 0), 0));
  await restoreTank(storageTankId, totalUsedKg, session);

  for (const line of lines) {
    const filledItem = await findCylinderStock(line.cylinderTypeId, 'filled-cylinder', session);
    if (!filledItem) continue;
    const updated = await InventoryItem.findOneAndUpdate(
      { _id: filledItem._id, currentQuantity: { $gte: line.cylinderCount } },
      { $inc: { currentQuantity: -line.cylinderCount } },
      { new: true, session }
    );
    if (!updated) {
      const cylinderType = await CylinderType.findById(line.cylinderTypeId).session(session);
      const name = cylinderType?.typeName || 'this cylinder type';
      throw new ApiError(400, `Cannot reverse filling; filled stock for ${name} was already used`);
    }
  }
}

function valueProvided(value) {
  return value !== undefined && value !== null && value !== '';
}

function resolveFillingQty(body, cylinderType, existing) {
  const label = cylinderType?.typeName || '';
  const fail = (message) => {
    throw new ApiError(400, label ? `${label}: ${message}` : message);
  };

  const cylinderCount = body.cylinderCount ?? existing?.cylinderCount;
  const targetFillWeightKg = body.targetFillWeightKg ?? existing?.targetFillWeightKg ?? cylinderType.capacityKg;
  if (!cylinderCount || Number(cylinderCount) < 1) {
    fail('cylinder count must be at least 1');
  }
  const expectedFillKg = roundMoney(cylinderCount * targetFillWeightKg);

  const residualProvided = valueProvided(body.residualRecoveredKg);
  const actualProvided = valueProvided(body.actualLpgUsedKg);
  const reserveProvided = valueProvided(body.reserveGasKg);

  let residualRecoveredKg = 0;
  let reserveGasKg = 0;
  let actualLpgUsedKg = expectedFillKg;

  if (!residualProvided && !actualProvided && !reserveProvided) {
    // First fill. Do not keep an older leftover or reserve.
    residualRecoveredKg = 0;
    reserveGasKg = 0;
    actualLpgUsedKg = expectedFillKg;
  } else if (actualProvided && !residualProvided && !reserveProvided) {
    actualLpgUsedKg = Number(body.actualLpgUsedKg);
    if (actualLpgUsedKg > expectedFillKg) {
      residualRecoveredKg = 0;
      reserveGasKg = roundMoney(actualLpgUsedKg - expectedFillKg);
    } else {
      residualRecoveredKg = roundMoney(Math.max(0, expectedFillKg - actualLpgUsedKg));
      reserveGasKg = 0;
    }
  } else {
    residualRecoveredKg = residualProvided ? Number(body.residualRecoveredKg) : 0;
    reserveGasKg = reserveProvided ? Number(body.reserveGasKg) : 0;
    const computed = roundMoney(expectedFillKg - residualRecoveredKg + reserveGasKg);
    if (actualProvided) {
      actualLpgUsedKg = Number(body.actualLpgUsedKg);
      if (Math.abs(roundMoney(actualLpgUsedKg) - computed) > 0.01) {
        fail(`tank usage must equal expected fill − residual + reserve (${computed} KG)`);
      }
    } else {
      actualLpgUsedKg = computed;
    }
  }

  residualRecoveredKg = roundMoney(residualRecoveredKg);
  reserveGasKg = roundMoney(reserveGasKg);
  actualLpgUsedKg = roundMoney(actualLpgUsedKg);

  if (residualRecoveredKg < 0) {
    fail('residual recovered cannot be negative');
  }
  if (reserveGasKg < 0) {
    fail('reserve gas cannot be negative');
  }
  if (residualRecoveredKg > expectedFillKg) {
    fail('residual recovered cannot exceed expected fill (count × fill weight)');
  }
  if (actualLpgUsedKg <= 0) {
    fail('actual LPG used must be greater than 0');
  }
  const accounted = roundMoney(residualRecoveredKg + actualLpgUsedKg);
  const required = roundMoney(expectedFillKg + reserveGasKg);
  if (Math.abs(accounted - required) > 0.01) {
    fail(`residual (${residualRecoveredKg}) + tank usage (${actualLpgUsedKg}) must equal expected fill + reserve (${required})`);
  }

  return {
    cylinderCount: Number(cylinderCount),
    targetFillWeightKg,
    expectedFillKg,
    residualRecoveredKg,
    reserveGasKg,
    actualLpgUsedKg,
  };
}

function rawLinesFromBody(body) {
  if (Array.isArray(body?.lines) && body.lines.length > 0) return body.lines;
  if (body?.cylinderTypeId) {
    return [{
      cylinderTypeId: body.cylinderTypeId,
      cylinderCount: body.cylinderCount,
      targetFillWeightKg: body.targetFillWeightKg,
      residualRecoveredKg: body.residualRecoveredKg,
      reserveGasKg: body.reserveGasKg,
      actualLpgUsedKg: body.actualLpgUsedKg,
    }];
  }
  return null;
}

function storedLines(doc) {
  if (Array.isArray(doc?.lines) && doc.lines.length > 0) {
    return doc.lines.map((line) => ({
      cylinderTypeId: line.cylinderTypeId?._id || line.cylinderTypeId,
      cylinderCount: line.cylinderCount,
      targetFillWeightKg: line.targetFillWeightKg,
      residualRecoveredKg: Number(line.residualRecoveredKg) || 0,
      reserveGasKg: Number(line.reserveGasKg) || 0,
      actualLpgUsedKg: line.actualLpgUsedKg,
    }));
  }
  if (!doc?.cylinderTypeId) return [];
  return [{
    cylinderTypeId: doc.cylinderTypeId?._id || doc.cylinderTypeId,
    cylinderCount: doc.cylinderCount,
    targetFillWeightKg: doc.targetFillWeightKg,
    residualRecoveredKg: Number(doc.residualRecoveredKg) || 0,
    reserveGasKg: Number(doc.reserveGasKg) || 0,
    actualLpgUsedKg: doc.actualLpgUsedKg,
  }];
}

function summarizeLines(lines) {
  const cylinderCount = lines.reduce((sum, line) => sum + Number(line.cylinderCount || 0), 0);
  const expectedFillKg = roundMoney(
    lines.reduce((sum, line) => sum + Number(line.cylinderCount || 0) * Number(line.targetFillWeightKg || 0), 0)
  );
  const residualRecoveredKg = roundMoney(
    lines.reduce((sum, line) => sum + Number(line.residualRecoveredKg || 0), 0)
  );
  const reserveGasKg = roundMoney(
    lines.reduce((sum, line) => sum + Number(line.reserveGasKg || 0), 0)
  );
  const actualLpgUsedKg = roundMoney(
    lines.reduce((sum, line) => sum + Number(line.actualLpgUsedKg || 0), 0)
  );

  return {
    lines,
    cylinderCount,
    targetFillWeightKg: Number(lines[0]?.targetFillWeightKg) || 0,
    expectedFillKg,
    residualRecoveredKg,
    reserveGasKg,
    actualLpgUsedKg,
    cylinderTypeId: lines[0]?.cylinderTypeId || null,
  };
}

function linesSignature(lines) {
  return [...lines]
    .map((line) => [
      String(line.cylinderTypeId?._id || line.cylinderTypeId),
      Number(line.cylinderCount),
      roundMoney(line.targetFillWeightKg),
      roundMoney(line.residualRecoveredKg || 0),
      roundMoney(line.reserveGasKg || 0),
      roundMoney(line.actualLpgUsedKg),
    ].join(':'))
    .sort()
    .join('|');
}

async function resolveBatchLines(body, session, existingDoc) {
  const incoming = rawLinesFromBody(body);
  const previous = storedLines(existingDoc);
  if (!incoming) {
    if (!previous.length) {
      throw new ApiError(400, 'At least one cylinder type is required');
    }
    return summarizeLines(previous);
  }

  const seen = new Set();
  const lines = [];
  for (const raw of incoming) {
    const typeId = String(raw.cylinderTypeId?._id || raw.cylinderTypeId || '');
    if (seen.has(typeId)) {
      throw new ApiError(400, 'Each cylinder type can be added only once in a filling batch');
    }
    seen.add(typeId);
    const cylinderType = await assertCylinderType(typeId, session);
    const previousLine = previous.find((line) => String(line.cylinderTypeId) === String(cylinderType._id));
    const qty = resolveFillingQty(raw, cylinderType, previousLine);
    lines.push({
      cylinderTypeId: cylinderType._id,
      cylinderCount: qty.cylinderCount,
      targetFillWeightKg: qty.targetFillWeightKg,
      residualRecoveredKg: qty.residualRecoveredKg,
      reserveGasKg: qty.reserveGasKg,
      actualLpgUsedKg: qty.actualLpgUsedKg,
    });
  }

  return summarizeLines(lines);
}

async function createFilling(body, req) {
  const operationId = operationKey(req, body);
  if (operationId) {
    const replay = await replayIfApplied(operationId, getFillingById);
    if (replay) return replay;
  }

  let result;
  try {
    result = await withTransaction(async (session) => {
    if (operationId) {
      const prior = await findApplied(operationId, session);
      if (prior?.entityId) return { replayId: prior.entityId };
    }
    await assertEmployee(body.operatorEmployeeId, session);
    const summary = await resolveBatchLines(body, session);
    const storageTankId = await resolveTankId(body.storageTankId, session);
    const tank = await StorageTank.findById(storageTankId).session(session);
    const batchStatus = resolveBatchStatus(body, 'pending');
    const quantityBeforeKg = tank?.currentQuantityKg || 0;

    let stockTank = tank;
    if (batchStatus === 'completed') {
      stockTank = await applyFillingLines({
        storageTankId,
        lines: summary.lines,
      }, session);
    }

    const batchNumber = await assignNumber(FillingBatch, 'batchNumber', 'FLL', body.batchNumber, session);
    const payload = {
      batchNumber,
      storageTankId,
      lines: summary.lines,
      cylinderTypeId: summary.cylinderTypeId,
      cylinderCount: summary.cylinderCount,
      targetFillWeightKg: summary.targetFillWeightKg,
      residualRecoveredKg: summary.residualRecoveredKg,
      reserveGasKg: summary.reserveGasKg,
      actualLpgUsedKg: summary.actualLpgUsedKg,
      fillingDate: body.fillingDate,
      operatorEmployeeId: body.operatorEmployeeId,
      createdByUserId: req.user._id,
      remarks: body.remarks || '',
      batchStatus,
      ...(operationId ? { clientOperationId: operationId } : {}),
    };

    const [doc] = await FillingBatch.create([payload], { session });
    await recomputeTankCosts([storageTankId], session);
    const quantityAfterKg = stockTank?.currentQuantityKg ?? quantityBeforeKg;
    await writeAudit({
      req,
      session,
      actionName: 'create',
      moduleName: 'filling-batches',
      entityName: 'FillingBatch',
      entityId: doc._id,
      newValues: {
        ...payload,
        tankQuantityAfterKg: quantityAfterKg,
      },
    });

    if (operationId) {
      await remember(session, {
        operationId,
        entity: 'filling-batches',
        action: 'create',
        entityId: doc._id,
      });
    }

    return {
      id: doc._id,
      inventoryUpdate: {
        tankCode: tank.tankCode,
        tankName: tank.tankName,
        quantityBeforeKg,
        quantityAfterKg,
        expectedFillKg: summary.expectedFillKg,
        residualRecoveredKg: summary.residualRecoveredKg,
        reserveGasKg: summary.reserveGasKg,
        lpgUsedKg: summary.actualLpgUsedKg,
        lineCount: summary.lines.length,
        applied: batchStatus === 'completed',
      },
    };
    });
  } catch (error) {
    if (operationId && isOperationConflict(error)) {
      const replay = await replayIfApplied(operationId, getFillingById);
      if (replay) return replay;
    }
    throw error;
  }

  if (result?.replayId) return getFillingById(result.replayId);
  invalidateOps();
  const batch = await getFillingById(result.id);
  return {
    ...batch,
    tankQuantityAfterKg: result.inventoryUpdate.quantityAfterKg,
    inventoryUpdate: result.inventoryUpdate,
  };
}

async function updateFilling(id, body, req) {
  const operationId = operationKey(req, body);
  if (operationId) {
    const replay = await replayIfApplied(operationId, getFillingById);
    if (replay) return replay;
  }

  let result;
  try {
    result = await withTransaction(async (session) => {
    if (operationId) {
      const prior = await findApplied(operationId, session);
      if (prior?.entityId) return { replayId: prior.entityId };
    }
    const existing = await FillingBatch.findById(id).session(session);
    if (!existing) {
      throw new ApiError(404, 'FillingBatch not found');
    }

    if (body.batchNumber && body.batchNumber !== existing.batchNumber) {
      const taken = await FillingBatch.findOne({ batchNumber: body.batchNumber, _id: { $ne: id } }).session(session);
      if (taken) {
        throw new ApiError(409, 'batchNumber already exists');
      }
    }

    const nextTankId = body.storageTankId || existing.storageTankId;
    const nextEmployeeId = body.operatorEmployeeId || existing.operatorEmployeeId;
    const previousStatus = batchStatusOf(existing);
    const nextStatus = resolveBatchStatus(body, previousStatus);
    if (String(nextEmployeeId) !== String(existing.operatorEmployeeId)) {
      await assertEmployee(nextEmployeeId, session);
    }

    const previousLines = storedLines(existing);
    const summary = await resolveBatchLines(body, session, existing);

    const stockChanged =
      String(nextTankId) !== String(existing.storageTankId)
      || linesSignature(summary.lines) !== linesSignature(previousLines);
    const wasCompleted = previousStatus === 'completed';
    const willComplete = nextStatus === 'completed';

    if (wasCompleted && willComplete && stockChanged) {
      await reverseFillingLines({
        storageTankId: existing.storageTankId,
        lines: previousLines,
      }, session);
      await applyFillingLines({
        storageTankId: nextTankId,
        lines: summary.lines,
      }, session);
    } else if (!wasCompleted && willComplete) {
      await applyFillingLines({
        storageTankId: nextTankId,
        lines: summary.lines,
      }, session);
    } else if (wasCompleted && !willComplete) {
      await reverseFillingLines({
        storageTankId: existing.storageTankId,
        lines: previousLines,
      }, session);
    }

    const oldValues = {
      cylinderCount: existing.cylinderCount,
      residualRecoveredKg: existing.residualRecoveredKg || 0,
      actualLpgUsedKg: existing.actualLpgUsedKg,
      storageTankId: existing.storageTankId,
      cylinderTypeId: existing.cylinderTypeId,
      lines: previousLines,
    };

    existing.batchNumber = body.batchNumber || existing.batchNumber;
    existing.storageTankId = nextTankId;
    existing.lines = summary.lines;
    existing.markModified('lines');
    existing.cylinderTypeId = summary.cylinderTypeId;
    existing.cylinderCount = summary.cylinderCount;
    existing.targetFillWeightKg = summary.targetFillWeightKg;
    existing.residualRecoveredKg = summary.residualRecoveredKg;
    existing.reserveGasKg = summary.reserveGasKg;
    existing.actualLpgUsedKg = summary.actualLpgUsedKg;
    existing.operatorEmployeeId = nextEmployeeId;
    existing.batchStatus = nextStatus;
    if (body.fillingDate !== undefined) existing.fillingDate = body.fillingDate;
    if (body.remarks !== undefined) existing.remarks = body.remarks;
    if (operationId) existing.clientOperationId = operationId;
    await existing.save({ session });
    await recomputeTankCosts([oldValues.storageTankId, nextTankId], session);

    await writeAudit({
      req,
      session,
      actionName: 'update',
      moduleName: 'filling-batches',
      entityName: 'FillingBatch',
      entityId: existing._id,
      oldValues,
      newValues: body,
    });

    if (operationId) {
      await remember(session, {
        operationId,
        entity: 'filling-batches',
        action: 'update',
        entityId: existing._id,
      });
    }

    return existing._id;
    });
  } catch (error) {
    if (operationId && isOperationConflict(error)) {
      const replay = await replayIfApplied(operationId, getFillingById);
      if (replay) return replay;
    }
    throw error;
  }

  if (result?.replayId) return getFillingById(result.replayId);
  invalidateOps();
  return getFillingById(result);
}

function assertLeakDate(value, label = 'Leak date') {
  const date = value ? new Date(value) : new Date();
  if (Number.isNaN(date.getTime())) {
    throw new ApiError(400, `${label} is not valid`);
  }
  const endOfToday = new Date();
  endOfToday.setHours(23, 59, 59, 999);
  if (date > endOfToday) {
    throw new ApiError(400, `${label} cannot be in the future. Use the day it happened, even if you are writing it today.`);
  }
  return date;
}

function toGasLeakItem(doc) {
  const tank = doc.storageTankId && doc.storageTankId.tankCode ? doc.storageTankId : null;
  return {
    _id: doc._id,
    leakNumber: doc.leakNumber,
    leakedAt: doc.leakedAt,
    leakQuantityKg: roundMoney(doc.leakQuantityKg),
    costPerKg: Number(doc.costPerKg) || 0,
    lossAmount: roundMoney(doc.lossAmount || 0),
    remarks: doc.remarks || '',
    storageTankId: tank?._id || doc.storageTankId || null,
    tankName: tank?.tankName || '',
    tank: tank
      ? {
          _id: tank._id,
          tankCode: tank.tankCode,
          tankName: tank.tankName,
          currentQuantityKg: tank.currentQuantityKg,
          capacityKg: tank.capacityKg,
        }
      : null,
    recordedByUserId: doc.recordedByUserId,
    createdAt: doc.createdAt,
    updatedAt: doc.updatedAt,
  };
}

async function getGasLeakById(id) {
  const doc = await GasLeak.findById(id).populate('storageTankId', 'tankCode tankName capacityKg currentQuantityKg tankStatus');
  if (!doc) throw new ApiError(404, 'Gas leak not found');
  return toGasLeakItem(doc);
}

async function listGasLeaks(query) {
  const { page, limit, skip } = parsePagination(query);
  const filter = applyDateRange({}, 'leakedAt', query);
  if (query.storageTankId) filter.storageTankId = query.storageTankId;
  if (query.search) {
    const search = query.search.trim();
    filter.$or = [
      { leakNumber: { $regex: search, $options: 'i' } },
      { remarks: { $regex: search, $options: 'i' } },
    ];
  }
  const [items, total] = await Promise.all([
    GasLeak.find(filter)
      .populate('storageTankId', 'tankCode tankName capacityKg currentQuantityKg tankStatus')
      .sort({ leakedAt: -1, createdAt: -1 })
      .skip(skip)
      .limit(limit)
      .lean(),
    GasLeak.countDocuments(filter),
  ]);
  return paginated(items.map(toGasLeakItem), total, page, limit);
}

async function createGasLeak(body, req) {
  const operationId = operationKey(req, body);
  if (operationId) {
    const replay = await replayIfApplied(operationId, getGasLeakById);
    if (replay) return replay;
  }

  let result;
  try {
    result = await withTransaction(async (session) => {
      if (operationId) {
        const prior = await findApplied(operationId, session);
        if (prior?.entityId) return { replayId: prior.entityId };
      }
      const tankId = await resolveTankId(body.storageTankId, session);
      const tank = await StorageTank.findById(tankId).session(session);
      const leakQuantityKg = roundMoney(body.leakQuantityKg);
      if (!(leakQuantityKg > 0)) throw new ApiError(400, 'Leak quantity must be greater than 0');
      if (leakQuantityKg > roundMoney(tank.currentQuantityKg || 0)) {
        throw new ApiError(400, 'Leak quantity is greater than the gas still in the tank');
      }
      const leakedAt = assertLeakDate(body.leakedAt);
      const quote = await quoteLeakCost(tank._id, {
        leakedAt,
        leakQuantityKg,
        createdAt: new Date(),
      }, session);
      const leakNumber = await assignNumber(GasLeak, 'leakNumber', 'LKG', body.leakNumber, session);
      const payload = {
        leakNumber,
        storageTankId: tank._id,
        leakQuantityKg,
        costPerKg: quote.costPerKg,
        lossAmount: quote.lossAmount,
        leakedAt,
        remarks: body.remarks || '',
        recordedByUserId: req.user._id,
        ...(operationId ? { clientOperationId: operationId } : {}),
      };
      const [doc] = await GasLeak.create([payload], { session });
      const updatedTank = await decrementTank(tank._id, leakQuantityKg, session);
      await recomputeTankCosts([tank._id], session);
      await writeAudit({
        req,
        session,
        actionName: 'create',
        moduleName: 'lpg-receipts',
        entityName: 'GasLeak',
        entityId: doc._id,
        newValues: { ...payload, tankQuantityAfterKg: updatedTank.currentQuantityKg },
      });
      if (operationId) {
        await remember(session, {
          operationId,
          entity: 'gas-leaks',
          action: 'create',
          entityId: doc._id,
        });
      }
      return doc._id;
    });
  } catch (error) {
    if (operationId && isOperationConflict(error)) {
      const replay = await replayIfApplied(operationId, getGasLeakById);
      if (replay) return replay;
    }
    throw error;
  }

  if (result?.replayId) return getGasLeakById(result.replayId);
  invalidateOps();
  return getGasLeakById(result);
}

async function updateGasLeak(id, body, req) {
  const operationId = operationKey(req, body);
  if (operationId) {
    const replay = await replayIfApplied(operationId, getGasLeakById);
    if (replay) return replay;
  }

  let result;
  try {
    result = await withTransaction(async (session) => {
      if (operationId) {
        const prior = await findApplied(operationId, session);
        if (prior?.entityId) return { replayId: prior.entityId };
      }
      const existing = await GasLeak.findById(id).session(session);
      if (!existing) throw new ApiError(404, 'Gas leak not found');
      const nextTankId = body.storageTankId || existing.storageTankId;
      const nextKg = roundMoney(body.leakQuantityKg ?? existing.leakQuantityKg);
      if (!(nextKg > 0)) throw new ApiError(400, 'Leak quantity must be greater than 0');
      const nextDate = body.leakedAt !== undefined ? assertLeakDate(body.leakedAt) : existing.leakedAt;
      const sameTank = String(nextTankId) === String(existing.storageTankId);
      const oldKg = roundMoney(existing.leakQuantityKg);

      if (sameTank) {
        const delta = roundMoney(nextKg - oldKg);
        if (delta > 0) await decrementTank(existing.storageTankId, delta, session);
        else if (delta < 0) await incrementTank(existing.storageTankId, roundMoney(-delta), session);
      } else {
        await incrementTank(existing.storageTankId, oldKg, session);
        await assertTank(nextTankId, session);
        await decrementTank(nextTankId, nextKg, session);
      }

      const quote = await quoteLeakCost(nextTankId, {
        leakedAt: nextDate,
        leakQuantityKg: nextKg,
        ignoreLeakId: existing._id,
        createdAt: existing.createdAt,
      }, session);
      existing.storageTankId = nextTankId;
      existing.leakQuantityKg = nextKg;
      existing.costPerKg = quote.costPerKg;
      existing.lossAmount = quote.lossAmount;
      existing.leakedAt = nextDate;
      if (body.remarks !== undefined) existing.remarks = body.remarks;
      if (body.leakNumber) existing.leakNumber = body.leakNumber;
      if (operationId) existing.clientOperationId = operationId;
      await existing.save({ session });
      await recomputeTankCosts([existing.storageTankId, nextTankId], session);
      await writeAudit({
        req,
        session,
        actionName: 'update',
        moduleName: 'lpg-receipts',
        entityName: 'GasLeak',
        entityId: existing._id,
        oldValues: { leakQuantityKg: oldKg },
        newValues: body,
      });
      if (operationId) {
        await remember(session, {
          operationId,
          entity: 'gas-leaks',
          action: 'update',
          entityId: existing._id,
        });
      }
      return existing._id;
    });
  } catch (error) {
    if (operationId && isOperationConflict(error)) {
      const replay = await replayIfApplied(operationId, getGasLeakById);
      if (replay) return replay;
    }
    throw error;
  }

  if (result?.replayId) return getGasLeakById(result.replayId);
  invalidateOps();
  return getGasLeakById(result);
}

async function getGasLeakFormOptions(query = {}) {
  const tankId = await resolveTankId(query.storageTankId);
  return quoteLeakCost(tankId, {
    leakedAt: query.leakedAt || new Date(),
    leakQuantityKg: query.leakQuantityKg,
    ignoreLeakId: query.ignoreId,
  });
}

const gasLeak = {
  create: createGasLeak,
  list: listGasLeaks,
  getById: getGasLeakById,
  update: updateGasLeak,
  getFormOptions: getGasLeakFormOptions,
};

function toGasReserveItem(doc) {
  const tank = doc.storageTankId && doc.storageTankId.tankCode ? doc.storageTankId : null;
  return {
    _id: doc._id,
    reserveNumber: doc.reserveNumber,
    reservedAt: doc.reservedAt,
    reserveQuantityKg: roundMoney(doc.reserveQuantityKg),
    costPerKg: Number(doc.costPerKg) || 0,
    valueAmount: roundMoney(doc.valueAmount || 0),
    remarks: doc.remarks || '',
    storageTankId: tank?._id || doc.storageTankId || null,
    tankName: tank?.tankName || '',
    recordedByUserId: doc.recordedByUserId,
    createdAt: doc.createdAt,
    updatedAt: doc.updatedAt,
  };
}

async function getGasReserveById(id) {
  const doc = await GasReserve.findById(id).populate('storageTankId', 'tankCode tankName capacityKg currentQuantityKg tankStatus');
  if (!doc) throw new ApiError(404, 'Gas reserve not found');
  return toGasReserveItem(doc);
}

async function listGasReserves(query) {
  const { page, limit, skip } = parsePagination(query);
  const filter = applyDateRange({}, 'reservedAt', query);
  if (query.storageTankId) filter.storageTankId = query.storageTankId;
  if (query.search) {
    const search = query.search.trim();
    filter.$or = [
      { reserveNumber: { $regex: search, $options: 'i' } },
      { remarks: { $regex: search, $options: 'i' } },
    ];
  }
  const [items, total] = await Promise.all([
    GasReserve.find(filter)
      .populate('storageTankId', 'tankCode tankName capacityKg currentQuantityKg tankStatus')
      .sort({ reservedAt: -1, createdAt: -1 })
      .skip(skip)
      .limit(limit)
      .lean(),
    GasReserve.countDocuments(filter),
  ]);
  return paginated(items.map(toGasReserveItem), total, page, limit);
}

async function createGasReserve(body, req) {
  const operationId = operationKey(req, body);
  if (operationId) {
    const replay = await replayIfApplied(operationId, getGasReserveById);
    if (replay) return replay;
  }

  let result;
  try {
    result = await withTransaction(async (session) => {
      if (operationId) {
        const prior = await findApplied(operationId, session);
        if (prior?.entityId) return { replayId: prior.entityId };
      }
      const tankId = await resolveTankId(body.storageTankId, session);
      const tank = await StorageTank.findById(tankId).session(session);
      const reserveQuantityKg = roundMoney(body.reserveQuantityKg);
      if (!(reserveQuantityKg > 0)) throw new ApiError(400, 'Reserve quantity must be greater than 0');
      if (reserveQuantityKg > roundMoney(tank.currentQuantityKg || 0)) {
        throw new ApiError(400, 'Reserve quantity is greater than the gas still in the tank');
      }
      const reservedAt = assertLeakDate(body.reservedAt, 'Reserve date');
      const quote = await quoteLeakCost(tank._id, {
        leakedAt: reservedAt,
        leakQuantityKg: reserveQuantityKg,
        createdAt: new Date(),
      }, session);
      const reserveNumber = await assignNumber(GasReserve, 'reserveNumber', 'RSV', body.reserveNumber, session);
      const payload = {
        reserveNumber,
        storageTankId: tank._id,
        reserveQuantityKg,
        costPerKg: quote.costPerKg,
        valueAmount: quote.lossAmount,
        reservedAt,
        remarks: body.remarks || '',
        recordedByUserId: req.user._id,
        ...(operationId ? { clientOperationId: operationId } : {}),
      };
      const [doc] = await GasReserve.create([payload], { session });
      const updatedTank = await decrementTank(tank._id, reserveQuantityKg, session);
      await recomputeTankCosts([tank._id], session);
      await writeAudit({
        req,
        session,
        actionName: 'create',
        moduleName: 'filling-batches',
        entityName: 'GasReserve',
        entityId: doc._id,
        newValues: { ...payload, tankQuantityAfterKg: updatedTank.currentQuantityKg },
      });
      if (operationId) {
        await remember(session, {
          operationId,
          entity: 'gas-reserves',
          action: 'create',
          entityId: doc._id,
        });
      }
      return doc._id;
    });
  } catch (error) {
    if (operationId && isOperationConflict(error)) {
      const replay = await replayIfApplied(operationId, getGasReserveById);
      if (replay) return replay;
    }
    throw error;
  }

  if (result?.replayId) return getGasReserveById(result.replayId);
  invalidateOps();
  return getGasReserveById(result);
}

async function updateGasReserve(id, body, req) {
  const operationId = operationKey(req, body);
  if (operationId) {
    const replay = await replayIfApplied(operationId, getGasReserveById);
    if (replay) return replay;
  }

  let result;
  try {
    result = await withTransaction(async (session) => {
      if (operationId) {
        const prior = await findApplied(operationId, session);
        if (prior?.entityId) return { replayId: prior.entityId };
      }
      const existing = await GasReserve.findById(id).session(session);
      if (!existing) throw new ApiError(404, 'Gas reserve not found');
      const nextTankId = body.storageTankId || existing.storageTankId;
      const nextKg = roundMoney(body.reserveQuantityKg ?? existing.reserveQuantityKg);
      if (!(nextKg > 0)) throw new ApiError(400, 'Reserve quantity must be greater than 0');
      const nextDate = body.reservedAt !== undefined ? assertLeakDate(body.reservedAt, 'Reserve date') : existing.reservedAt;
      const sameTank = String(nextTankId) === String(existing.storageTankId);
      const oldKg = roundMoney(existing.reserveQuantityKg);

      if (sameTank) {
        const delta = roundMoney(nextKg - oldKg);
        if (delta > 0) await decrementTank(existing.storageTankId, delta, session);
        else if (delta < 0) await incrementTank(existing.storageTankId, roundMoney(-delta), session);
      } else {
        await incrementTank(existing.storageTankId, oldKg, session);
        await assertTank(nextTankId, session);
        await decrementTank(nextTankId, nextKg, session);
      }

      const quote = await quoteLeakCost(nextTankId, {
        leakedAt: nextDate,
        leakQuantityKg: nextKg,
        ignoreReserveId: existing._id,
        createdAt: existing.createdAt,
      }, session);
      existing.storageTankId = nextTankId;
      existing.reserveQuantityKg = nextKg;
      existing.costPerKg = quote.costPerKg;
      existing.valueAmount = quote.lossAmount;
      existing.reservedAt = nextDate;
      if (body.remarks !== undefined) existing.remarks = body.remarks;
      if (body.reserveNumber) existing.reserveNumber = body.reserveNumber;
      if (operationId) existing.clientOperationId = operationId;
      await existing.save({ session });
      await recomputeTankCosts([existing.storageTankId, nextTankId], session);
      await writeAudit({
        req,
        session,
        actionName: 'update',
        moduleName: 'filling-batches',
        entityName: 'GasReserve',
        entityId: existing._id,
        oldValues: { reserveQuantityKg: oldKg },
        newValues: body,
      });
      if (operationId) {
        await remember(session, {
          operationId,
          entity: 'gas-reserves',
          action: 'update',
          entityId: existing._id,
        });
      }
      return existing._id;
    });
  } catch (error) {
    if (operationId && isOperationConflict(error)) {
      const replay = await replayIfApplied(operationId, getGasReserveById);
      if (replay) return replay;
    }
    throw error;
  }

  if (result?.replayId) return getGasReserveById(result.replayId);
  invalidateOps();
  return getGasReserveById(result);
}

async function getGasReserveFormOptions(query = {}) {
  const tankId = await resolveTankId(query.storageTankId);
  const quote = await quoteLeakCost(tankId, {
    leakedAt: query.reservedAt || new Date(),
    leakQuantityKg: query.reserveQuantityKg,
    ignoreReserveId: query.ignoreId,
  });
  return {
    costPerKg: quote.costPerKg,
    valueAmount: quote.lossAmount,
    stockKg: quote.stockKg,
  };
}

const gasReserve = {
  create: createGasReserve,
  list: listGasReserves,
  getById: getGasReserveById,
  update: updateGasReserve,
  getFormOptions: getGasReserveFormOptions,
};

const receipt = {
  create: createReceipt,
  list: listReceipts,
  getById: getReceiptById,
  update: updateReceipt,
  getFormOptions: getReceiptFormOptions,
};

const filling = {
  create: createFilling,
  list: listFillings,
  getById: getFillingById,
  update: updateFilling,
  getFormOptions: getFillingFormOptions,
};

module.exports = {
  receipt,
  filling,
  gasLeak,
  gasReserve,
};
