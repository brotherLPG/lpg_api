/**
 * Load the September 2026 workbook.
 * Ilyas sales are recorded, but his gas is not taken from the plant tank.
 * Brought-forward placeholders posted for October are removed after the real
 * September documents exist, so those balances are not counted twice.
 *
 *   node src/jobs/importSeptember.js
 */
require('dotenv').config();

const { spawnSync } = require('child_process');
const fs = require('fs');
const path = require('path');
const { connectDB, disconnectDB } = require('../config/db');
const env = require('../config/env');
const lpgService = require('../services/lpg.service');
const finance = require('../services/finance.service');
const {
  User,
  Role,
  Employee,
  Customer,
  Supplier,
  CylinderType,
  InventoryItem,
  StorageTank,
  Account,
  ExpenseCategory,
  LPGReceipt,
  FillingBatch,
  Sale,
  Payment,
  Expense,
  SystemSetting,
} = require('../models');

const JSON_PATH = path.join(__dirname, '..', '..', 'excelDataBackup', '_september.json');
const EXPORT_SCRIPT = path.join(__dirname, 'exportSeptember.py');
const MARKER = 'workbook:7-9-2026';
const SETTING_KEY = 'workbookImport:202609';
const MISS_KEY = 'workbookImport:202609-tank-miss';
const TANK_MISS_KG = 499.4;
const FLOAT_BALANCE = 500000000;
const CYLINDERS = [
  { key: '11.8', typeCode: 'CYL-11.8', typeName: '11.8 KG Cylinder', capacityKg: 11.8, category: 'domestic' },
  { key: '15', typeCode: 'CYL-15', typeName: '15 KG Cylinder', capacityKg: 15, category: 'domestic' },
  { key: '35', typeCode: 'CYL-35', typeName: '35 KG Cylinder', capacityKg: 35, category: 'commercial' },
  { key: '45.4', typeCode: 'CYL-45.4', typeName: '45.4 KG Cylinder', capacityKg: 45.4, category: 'commercial' },
];

function roundMoney(value) {
  return Math.round((Number(value) || 0) * 100) / 100;
}

function isNetworkError(error) {
  const text = `${error?.name || ''} ${error?.message || ''}`;
  return /MongoNetwork|MongoServerSelection|ECONNRESET|ETIMEDOUT|timed out|topology/i.test(text);
}

async function attempt(label, fn) {
  for (let tryNo = 1; tryNo <= 6; tryNo += 1) {
    try {
      return await fn();
    } catch (error) {
      if (!isNetworkError(error) || tryNo === 6) throw error;
      console.log(`Network pause on ${label}, retry ${tryNo}: ${error.message}`);
      await new Promise((resolve) => setTimeout(resolve, 5000 * tryNo));
    }
  }
  return undefined;
}

function slug(value) {
  return String(value || '').toUpperCase().replace(/[^A-Z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 24) || 'ROW';
}

function noon(isoDate) {
  const [year, month, day] = String(isoDate || '2026-09-01').split('-').map(Number);
  return new Date(Date.UTC(year, month - 1, day, 12, 0, 0));
}

function carryDates(rows, fallback) {
  let carried = fallback;
  return rows.map((row) => {
    if (row.date) carried = row.date;
    return { ...row, date: row.date || carried };
  });
}

function saleBalances(total, paid, returned) {
  const outstanding = roundMoney((total || 0) - (returned || 0) - (paid || 0));
  let paymentStatus = 'unpaid';
  if (outstanding < 0) paymentStatus = 'refund-due';
  else if (outstanding === 0 && ((total || 0) > 0 || paid > 0)) paymentStatus = 'paid';
  else if (paid > 0) paymentStatus = 'partial';
  return { outstanding, paymentStatus };
}

function exportJson() {
  const result = spawnSync('python', [EXPORT_SCRIPT], { encoding: 'utf8' });
  if (result.stdout) process.stdout.write(result.stdout);
  if (result.status !== 0) {
    if (result.stderr) process.stderr.write(result.stderr);
    throw new Error('Could not read the September workbook');
  }
  return JSON.parse(fs.readFileSync(JSON_PATH, 'utf8'));
}

async function ensureUser() {
  const existing = await User.findOne({ emailAddress: env.admin.emailAddress }) || await User.findOne();
  if (existing) return existing;
  const role = await Role.findOneAndUpdate(
    { roleName: 'Super Admin' },
    { $setOnInsert: { roleName: 'Super Admin', roleDescription: 'Full access', permissionIds: [], isActive: true } },
    { upsert: true, new: true }
  );
  const bcrypt = require('bcryptjs');
  return User.create({
    fullName: env.admin.fullName,
    emailAddress: env.admin.emailAddress,
    username: env.admin.username,
    passwordHash: await bcrypt.hash(env.admin.password, env.bcryptRounds),
    roleId: role._id,
    isActive: true,
  });
}

async function ensureEmployee() {
  const existing = await Employee.findOne({ employmentStatus: { $ne: 'terminated' } }).sort({ createdAt: 1 });
  if (existing) return existing;
  return Employee.create({
    employeeCode: 'EMP-PLANT',
    fullName: 'Plant Operator',
    departmentName: 'filling',
    jobTitle: 'Filling operator',
    employmentStatus: 'active',
  });
}

async function ensureCylinders() {
  const types = {};
  const items = {};
  for (const cylinder of CYLINDERS) {
    const type = await CylinderType.findOneAndUpdate(
      { typeCode: cylinder.typeCode },
      {
        $setOnInsert: {
          typeCode: cylinder.typeCode,
          typeName: cylinder.typeName,
          cylinderCategory: cylinder.category,
          capacityKg: cylinder.capacityKg,
          tareWeightKg: 0,
          colorCode: 'red',
          sellingPricePerCylinder: 0,
          isActive: true,
        },
      },
      { upsert: true, new: true }
    );
    const itemCode = `FILLED-CYLINDER-${cylinder.capacityKg}KG`;
    const item = await InventoryItem.findOneAndUpdate(
      { itemCode },
      {
        $setOnInsert: {
          itemCode,
          itemName: `Filled ${cylinder.capacityKg} KG Cylinder`,
          itemCategory: 'filled-cylinder',
          unitOfMeasure: 'PCS',
          cylinderTypeId: type._id,
          currentQuantity: 0,
          isActive: true,
        },
      },
      { upsert: true, new: true }
    );
    types[cylinder.key] = type;
    items[cylinder.key] = item;
  }
  return { types, items };
}

async function ensureAccounts() {
  const defs = [
    { accountCode: 'CASH', accountName: 'Cash on Hand', accountType: 'cash' },
    { accountCode: 'BANK', accountName: 'Account Book', accountType: 'bank' },
    { accountCode: 'POCKET', accountName: 'Mujahid Pocket', accountType: 'cash' },
  ];
  const accounts = {};
  for (const item of defs) {
    accounts[item.accountCode] = await Account.findOneAndUpdate(
      { accountCode: item.accountCode },
      { $setOnInsert: { ...item, openingBalanceAmount: 0, currentBalanceAmount: 0, isActive: true } },
      { upsert: true, new: true }
    );
  }
  return accounts;
}

async function ensureCategories() {
  const defs = [['FUEL', 'Fuel'], ['MAINT', 'Maintenance'], ['SALARY', 'Salary'], ['UTIL', 'Utilities'], ['OFFICE', 'Office Supplies'], ['OTHER', 'Other']];
  const categories = {};
  for (const [categoryCode, categoryName] of defs) {
    categories[categoryCode] = await ExpenseCategory.findOneAndUpdate(
      { categoryCode },
      { $setOnInsert: { categoryCode, categoryName, isActive: true } },
      { upsert: true, new: true }
    );
  }
  return categories;
}

function categoryFor(description) {
  const text = description.toUpperCase();
  if (/FUEL|DIESEL|PETROL/.test(text)) return 'FUEL';
  if (/SALARY|SALRY|WAGE|ADVANCE/.test(text)) return 'SALARY';
  if (/WIFI|MOBILE|RECHARGE|SIM|ELECTRIC/.test(text)) return 'UTIL';
  if (/HOSE|MACHINE|SCALE|REPAIR|SERVICE|PART|GENERATOR/.test(text)) return 'MAINT';
  if (/PRINTER|PAPER|FILE|STAMP|PUNCH/.test(text)) return 'OFFICE';
  return 'OTHER';
}

async function fundAccounts(accounts) {
  const before = {};
  for (const [code, account] of Object.entries(accounts)) {
    before[code] = account.currentBalanceAmount || 0;
    account.currentBalanceAmount = FLOAT_BALANCE;
    await account.save();
  }
  return before;
}

async function settleAccounts(accounts, before) {
  for (const [code, account] of Object.entries(accounts)) {
    const fresh = await Account.findById(account._id);
    const movement = (fresh.currentBalanceAmount || 0) - FLOAT_BALANCE;
    fresh.currentBalanceAmount = roundMoney((before[code] || 0) + movement);
    await fresh.save();
  }
}

async function allocateReceipts(supplierId, amount, preferredId) {
  let left = roundMoney(amount);
  const allocations = [];
  if (preferredId && left >= 0.01) {
    const preferred = await LPGReceipt.findById(preferredId);
    const take = roundMoney(Math.min(left, preferred?.outstandingAmount || 0));
    if (take >= 0.01) {
      allocations.push({ lpgReceiptId: preferred._id, amountApplied: take });
      left = roundMoney(left - take);
    }
  }
  if (left >= 0.01) {
    const receipts = await LPGReceipt.find({
      supplierId,
      supplierInvoiceNumber: { $ne: 'WB-202609-OPEN' },
      receiptStatus: 'confirmed',
      outstandingAmount: { $gt: 0.009 },
    }).sort({ receivedAt: 1, createdAt: 1 });
    for (const receipt of receipts) {
      if (left < 0.01) break;
      if (allocations.some((item) => String(item.lpgReceiptId) === String(receipt._id))) continue;
      const take = roundMoney(Math.min(left, receipt.outstandingAmount || 0));
      if (take < 0.01) continue;
      allocations.push({ lpgReceiptId: receipt._id, amountApplied: take });
      left = roundMoney(left - take);
    }
  }
  return allocations;
}

async function allocateSales(customerId, amount) {
  let left = roundMoney(amount);
  const allocations = [];
  const sales = await Sale.find({
    customerId,
    invoiceNumber: { $not: /^WB-202609-OPEN-/ },
    saleStatus: 'confirmed',
    outstandingAmount: { $gt: 0.009 },
  }).sort({ invoiceDate: 1, createdAt: 1 });
  for (const sale of sales) {
    if (left < 0.01) break;
    const take = roundMoney(Math.min(left, sale.outstandingAmount || 0));
    if (take < 0.01) continue;
    allocations.push({ saleId: sale._id, amountApplied: take });
    left = roundMoney(left - take);
  }
  return allocations;
}

async function paySupplier(req, input) {
  if (input.amount < 0.01) return;
  const existing = await Payment.findOne({ referenceNumber: input.reference });
  if (existing) return;
  const allocations = await allocateReceipts(input.supplierId, input.amount, input.preferredId);
  await finance.payment.create({
    paymentType: 'pay',
    supplierId: input.supplierId,
    paymentAmount: input.amount,
    paymentDate: input.date,
    paymentMethod: input.method,
    accountId: input.accounts[input.accountCode]._id,
    referenceNumber: input.reference,
    remarks: input.remarks,
    allocations,
  }, req);
}

async function payCustomer(req, input) {
  if (input.amount < 0.01) return;
  const existing = await Payment.findOne({ referenceNumber: input.reference });
  if (existing) return;
  const allocations = await allocateSales(input.customerId, input.amount);
  await finance.payment.create({
    paymentType: 'receive',
    customerId: input.customerId,
    paymentAmount: input.amount,
    paymentDate: input.date,
    paymentMethod: input.method,
    accountId: input.accounts[input.accountCode]._id,
    referenceNumber: input.reference,
    remarks: input.remarks,
    allocations,
  }, req);
}

async function shiftFilledStock(items, counts, sign) {
  for (const [key, count] of Object.entries(counts)) {
    if (count >= 1 && items[key]) {
      await InventoryItem.updateOne({ _id: items[key]._id }, { $inc: { currentQuantity: sign * count } });
    }
  }
}

async function importSeptember(month, ctx) {
  const fallback = '2026-09-01';
  const supplier = await Supplier.findOneAndUpdate(
    { supplierCode: 'SUP-YAQOOB' },
    { $setOnInsert: { supplierCode: 'SUP-YAQOOB', supplierName: 'Yaqoob', isActive: true, openingBalanceAmount: 0 } },
    { upsert: true, new: true }
  );
  for (const customer of month.customers) {
    const customerCode = `CUST-${slug(customer.sheet)}`;
    await Customer.findOneAndUpdate(
      { customerCode },
      { $setOnInsert: { customerCode, customerName: customer.name, isActive: true, openingBalanceAmount: 0, creditLimitAmount: 0 } },
      { upsert: true }
    );
  }
  const customerIds = {};
  const savedCustomers = await Customer.find({ customerCode: /^CUST-/ }).select('customerCode').lean();
  savedCustomers.forEach((customer) => {
    customerIds[customer.customerCode] = customer._id;
  });

  for (const receipt of month.receipts) {
    const supplierInvoiceNumber = `WB-TK-${receipt.row}`;
    let doc = await LPGReceipt.findOne({ supplierInvoiceNumber });
    if (!doc) {
      await lpgService.receipt.create({
        supplierId: supplier._id,
        storageTankId: ctx.tank._id,
        receivedByEmployeeId: ctx.employee._id,
        receivedQuantityKg: receipt.kg,
        purchaseRatePerKg: receipt.kg ? receipt.price / receipt.kg : 0,
        receivedAt: noon(receipt.date),
        supplierInvoiceNumber,
        amountPaid: 0,
        remarks: `${MARKER} September tanker row ${receipt.row}. 11.8 kg rate ${receipt.cylinderRate}.`,
      }, ctx.req);
      doc = await LPGReceipt.findOne({ supplierInvoiceNumber });
      if (doc && (doc.paidAmount || 0) < 0.01 && Math.abs((doc.totalPurchaseAmount || 0) - receipt.price) >= 0.01) {
        doc.totalPurchaseAmount = receipt.price;
        doc.outstandingAmount = receipt.price;
        doc.purchaseRatePerKg = receipt.kg ? receipt.price / receipt.kg : 0;
        await doc.save();
      }
    }
    const note = receipt.cashNote ? ` Cash book: ${receipt.cashNote}.` : '';
    await paySupplier(ctx.req, {
      supplierId: supplier._id,
      accounts: ctx.accounts,
      amount: receipt.cash,
      method: 'cash',
      accountCode: 'CASH',
      date: noon(receipt.date),
      reference: `WB-SUP-R${receipt.row}-CASH`,
      remarks: `${MARKER} Cash paid on September tanker row ${receipt.row}.${note}`,
      preferredId: doc._id,
    });
    await paySupplier(ctx.req, {
      supplierId: supplier._id,
      accounts: ctx.accounts,
      amount: receipt.account,
      method: 'bank',
      accountCode: 'BANK',
      date: noon(receipt.date),
      reference: `WB-SUP-R${receipt.row}-ACCT`,
      remarks: `${MARKER} Posted to account on September tanker row ${receipt.row}.`,
      preferredId: doc._id,
    });
    console.log(`September receipt ${doc.receiptNumber} ${receipt.kg} kg`);
  }

  for (const payment of month.supplierPayments) {
    const note = payment.cashNote ? ` Cash book: ${payment.cashNote}.` : '';
    await paySupplier(ctx.req, {
      supplierId: supplier._id,
      accounts: ctx.accounts,
      amount: payment.cash,
      method: 'cash',
      accountCode: 'CASH',
      date: noon(payment.date),
      reference: `WB-SUP-R${payment.row}-CASH`,
      remarks: `${MARKER} September supplier cash payment row ${payment.row}.${note}`,
      preferredId: null,
    });
    await paySupplier(ctx.req, {
      supplierId: supplier._id,
      accounts: ctx.accounts,
      amount: payment.account,
      method: 'bank',
      accountCode: 'BANK',
      date: noon(payment.date),
      reference: `WB-SUP-R${payment.row}-ACCT`,
      remarks: `${MARKER} September supplier account payment row ${payment.row}.`,
      preferredId: null,
    });
  }

  const sales = [];
  const bySheet = new Map();
  for (const sale of month.sales) {
    if (!bySheet.has(sale.sheet)) bySheet.set(sale.sheet, []);
    bySheet.get(sale.sheet).push(sale);
  }
  for (const [sheet, rows] of bySheet) {
    sales.push(...carryDates(rows.sort((a, b) => a.row - b.row), fallback).map((row) => ({ ...row, sheet })));
  }

  for (const sale of sales) {
    if (sale.fill === false) continue;
    const batchNumber = `WB-FLL-${slug(sale.sheet)}-${sale.row}`;
    if (await FillingBatch.findOne({ batchNumber })) continue;
    const lines = Object.entries(sale.counts)
      .filter(([key, count]) => count >= 1 && ctx.types[key])
      .map(([key, count]) => ({
        cylinderTypeId: ctx.types[key]._id,
        cylinderCount: count,
        targetFillWeightKg: ctx.types[key].capacityKg,
      }));
    if (!lines.length) continue;
    await lpgService.filling.create({
      batchNumber,
      storageTankId: ctx.tank._id,
      operatorEmployeeId: ctx.employee._id,
      fillingDate: noon(sale.date),
      batchStatus: 'completed',
      lines,
      remarks: `${MARKER} Filling for ${sale.sheet} row ${sale.row}.`,
    }, ctx.req);
    console.log(`Filling ${batchNumber}`);
  }
  console.log('September filling batches ready. Ilyas was not filled from the tank.');

  for (const sale of sales) {
    const invoiceNumber = `WB-${slug(sale.sheet)}-${sale.row}`;
    if (await Sale.findOne({ invoiceNumber })) continue;
    const lineItems = Object.entries(sale.counts)
      .filter(([key, count]) => count >= 1 && ctx.items[key])
      .map(([key, count]) => ({
        inventoryItemId: ctx.items[key]._id,
        quantity: count,
        unitPriceAmount: roundMoney(sale.prices[key] || 0),
        itemDescription: `${ctx.types[key].typeName}`,
      }));
    if (!lineItems.length) continue;
    const payments = [];
    if (sale.cash >= 0.01) {
      payments.push({ accountId: ctx.accounts.CASH._id, paymentMethod: 'cash', amount: sale.cash, referenceNumber: `${invoiceNumber}-CASH` });
    }
    if (sale.account >= 0.01) {
      payments.push({ accountId: ctx.accounts.BANK._id, paymentMethod: 'bank', amount: sale.account, referenceNumber: `${invoiceNumber}-ACCT` });
    }
    if (sale.fill === false) await shiftFilledStock(ctx.items, sale.counts, 1);
    try {
      await finance.sale.create({
        invoiceNumber,
        customerId: customerIds[`CUST-${slug(sale.sheet)}`],
        invoiceDate: noon(sale.date),
        applyCustomerCredit: false,
        lineItems,
        payments,
        remarks: [`${MARKER}.`, sale.billName ? `Bill name ${sale.billName}.` : '', sale.invoiceNo ? `Workbook invoice ${sale.invoiceNo}.` : ''].filter(Boolean).join(' '),
      }, ctx.req);
    } catch (error) {
      if (sale.fill === false) await shiftFilledStock(ctx.items, sale.counts, -1);
      throw error;
    }
    console.log(`Sale ${invoiceNumber}`);
  }

  const paymentRows = [];
  const payBySheet = new Map();
  for (const payment of month.customerPayments) {
    if (!payBySheet.has(payment.sheet)) payBySheet.set(payment.sheet, []);
    payBySheet.get(payment.sheet).push(payment);
  }
  for (const [sheet, rows] of payBySheet) {
    paymentRows.push(...carryDates(rows.sort((a, b) => a.row - b.row), fallback).map((row) => ({ ...row, sheet })));
  }
  for (const payment of paymentRows) {
    const customerId = customerIds[`CUST-${slug(payment.sheet)}`];
    await payCustomer(ctx.req, {
      customerId,
      accounts: ctx.accounts,
      amount: payment.cash,
      method: 'cash',
      accountCode: 'CASH',
      date: noon(payment.date),
      reference: `WB-PAY-${slug(payment.sheet)}-${payment.row}-CASH`,
      remarks: `${MARKER} Cash received with no new cylinders.`,
    });
    await payCustomer(ctx.req, {
      customerId,
      accounts: ctx.accounts,
      amount: payment.account,
      method: 'bank',
      accountCode: 'BANK',
      date: noon(payment.date),
      reference: `WB-PAY-${slug(payment.sheet)}-${payment.row}-ACCT`,
      remarks: `${MARKER} Account receipt with no new cylinders.`,
    });
  }

  for (const expense of carryDates(month.expenses, fallback)) {
    const expenseNumber = `WB-EXP-${expense.book.toUpperCase()}-${expense.row}`;
    if (await Expense.findOne({ expenseNumber })) continue;
    await finance.expense.create({
      expenseNumber,
      expenseCategoryId: ctx.categories[categoryFor(expense.description)]._id,
      paidFromAccountId: ctx.accounts[expense.account]._id,
      expenseAmount: expense.amount,
      expenseDescription: expense.description,
      expenseDate: noon(expense.date),
      paymentMethod: 'cash',
      vendorPayeeName: expense.book === 'pocket' ? 'Mujahid' : '',
      remarks: `${MARKER} ${expense.book}.`,
    }, ctx.req);
  }
  console.log('September sales, receipts and expenses posted');
}

async function applyAmountToSales(payment, amount, excludeIds) {
  let left = roundMoney(amount);
  const allocations = (payment.allocations || []).map((item) => ({
    saleId: item.saleId || null,
    lpgReceiptId: item.lpgReceiptId || null,
    amountApplied: item.amountApplied,
  })).filter((item) => !(item.saleId && excludeIds.has(String(item.saleId))));
  if (left < 0.01) {
    payment.allocations = allocations;
    if (payment.saleId && excludeIds.has(String(payment.saleId))) payment.saleId = null;
    payment.markModified('allocations');
    await payment.save();
    return;
  }
  const sales = await Sale.find({
    customerId: payment.customerId,
    saleStatus: 'confirmed',
    outstandingAmount: { $gt: 0.009 },
  }).sort({ invoiceDate: 1, createdAt: 1 });
  for (const sale of sales) {
    if (left < 0.01) break;
    if (excludeIds.has(String(sale._id))) continue;
    const take = roundMoney(Math.min(left, sale.outstandingAmount || 0));
    if (take < 0.01) continue;
    allocations.push({ saleId: sale._id, lpgReceiptId: null, amountApplied: take });
    const paid = roundMoney((sale.paidAmount || 0) + take);
    const balances = saleBalances(sale.totalAmount, paid, sale.returnedAmount);
    sale.paidAmount = paid;
    sale.outstandingAmount = balances.outstanding;
    sale.paymentStatus = balances.paymentStatus;
    await sale.save();
    left = roundMoney(left - take);
  }
  payment.allocations = allocations;
  if (payment.saleId && excludeIds.has(String(payment.saleId))) payment.saleId = null;
  payment.markModified('allocations');
  await payment.save();
}

async function dropPlaceholders() {
  const openingSales = await Sale.find({ invoiceNumber: /^WB-202609-OPEN-/ });
  const openingIds = new Set(openingSales.map((sale) => String(sale._id)));
  if (openingIds.size) {
    const payments = await Payment.find({
      $or: [
        { saleId: { $in: openingSales.map((sale) => sale._id) } },
        { 'allocations.saleId': { $in: openingSales.map((sale) => sale._id) } },
      ],
    });
    for (const payment of payments) {
      if (/^WB-202609-OPEN-/.test(payment.referenceNumber || '')) continue;
      const released = roundMoney((payment.allocations || []).reduce((sum, item) => (
        item.saleId && openingIds.has(String(item.saleId)) ? sum + item.amountApplied : sum
      ), 0));
      await applyAmountToSales(payment, released, openingIds);
    }
    await Sale.deleteMany({ _id: { $in: openingSales.map((sale) => sale._id) } });
    console.log(`Removed ${openingSales.length} brought-forward customer balances`);
  }

  const credits = await Payment.find({ referenceNumber: /^WB-202609-OPEN-/ });
  for (const credit of credits) {
    if (credit.paymentType === 'receive') {
      await Account.updateOne({ _id: credit.accountId }, { $inc: { currentBalanceAmount: -credit.paymentAmount } });
    }
    await credit.deleteOne();
  }
  if (credits.length) console.log(`Removed ${credits.length} brought-forward customer credit`);

  const openingReceipt = await LPGReceipt.findOne({ supplierInvoiceNumber: 'WB-202609-OPEN' });
  if (openingReceipt) {
    const linked = await Payment.find({
      $or: [
        { lpgReceiptId: openingReceipt._id },
        { 'allocations.lpgReceiptId': openingReceipt._id },
      ],
    });
    for (const payment of linked) {
      payment.allocations = (payment.allocations || [])
        .filter((item) => String(item.lpgReceiptId || '') !== String(openingReceipt._id))
        .map((item) => ({
          saleId: item.saleId || null,
          lpgReceiptId: item.lpgReceiptId || null,
          amountApplied: item.amountApplied,
        }));
      if (String(payment.lpgReceiptId || '') === String(openingReceipt._id)) payment.lpgReceiptId = null;
      payment.markModified('allocations');
      await payment.save();
    }
    await StorageTank.updateOne(
      { _id: openingReceipt.storageTankId },
      { $inc: { currentQuantityKg: -(openingReceipt.receivedQuantityKg || 0) } }
    );
    await openingReceipt.deleteOne();
    console.log(`Removed the brought-forward tanker of ${openingReceipt.receivedQuantityKg} kg`);
  }

  const miss = await SystemSetting.findOne({ settingKey: MISS_KEY });
  if (!miss) {
    await StorageTank.updateOne({ tankCode: 'TNK-001' }, { $inc: { currentQuantityKg: -TANK_MISS_KG } });
    await SystemSetting.findOneAndUpdate(
      { settingKey: MISS_KEY },
      { $set: { settingValue: String(TANK_MISS_KG), settingDescription: 'September summary writes off 499.4 kg so the tank closes at 37776 kg' } },
      { upsert: true }
    );
    console.log('Wrote off 499.4 kg. The September summary closes the tank at 37776 kg.');
  }
}

async function main() {
  const month = exportJson();
  await connectDB();
  const done = await SystemSetting.findOne({ settingKey: SETTING_KEY });
  if (done?.settingValue === 'complete') {
    console.log('September 2026 is already imported.');
    await disconnectDB();
    return;
  }
  const accounts = await ensureAccounts();
  const before = await fundAccounts(accounts);
  try {
    const user = await ensureUser();
    const employee = await ensureEmployee();
    const { types, items } = await ensureCylinders();
    const categories = await ensureCategories();
    const tank = await StorageTank.findOne({ tankCode: 'TNK-001' });
    if (!tank) throw new Error('Main storage tank TNK-001 is missing');
    if ((tank.capacityKg || 0) < 250000) {
      tank.capacityKg = 250000;
      tank.maximumSafeQuantityKg = Math.max(tank.maximumSafeQuantityKg || 0, 250000);
      await tank.save();
    }
    const ctx = {
      req: { user, headers: { 'user-agent': 'workbook-september-import' }, ip: '' },
      employee,
      types,
      items,
      accounts,
      categories,
      tank,
    };
    await attempt('September 2026', () => importSeptember(month, ctx));
    await dropPlaceholders();
    await SystemSetting.findOneAndUpdate(
      { settingKey: SETTING_KEY },
      { $set: { settingValue: 'complete', settingDescription: 'September 2026 workbook imported', updatedByUserId: user._id } },
      { upsert: true }
    );
    const freshTank = await StorageTank.findOne({ tankCode: 'TNK-001' }).select('currentQuantityKg').lean();
    const [purchase] = await LPGReceipt.aggregate([
      { $match: { supplierInvoiceNumber: /^WB-TK-/ } },
      { $group: { _id: null, kg: { $sum: '$receivedQuantityKg' }, total: { $sum: '$totalPurchaseAmount' }, count: { $sum: 1 } } },
    ]);
    const [fillingCount, laterFillings, saleCount, laterSales] = await Promise.all([
      FillingBatch.countDocuments({ batchNumber: /^WB-FLL-/ }),
      FillingBatch.countDocuments({ batchNumber: /^WB-FLL-2026/ }),
      Sale.countDocuments({ invoiceNumber: /^WB-/ }),
      Sale.countDocuments({ invoiceNumber: /^WB-2026/ }),
    ]);
    console.log(JSON.stringify({
      receipts: purchase?.count || 0,
      receiptKg: roundMoney(purchase?.kg),
      receiptAmount: roundMoney(purchase?.total),
      fillings: fillingCount - laterFillings,
      sales: saleCount - laterSales,
      tankKg: roundMoney(freshTank?.currentQuantityKg),
    }, null, 2));
  } finally {
    await settleAccounts(accounts, before);
  }
  await disconnectDB();
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
