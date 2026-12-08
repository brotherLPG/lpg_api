/**
 * Business summary calculations.
 *
 * Sources, as stored in this ERP (there is no separate journal):
 * - Sales: Sale.invoiceDate, saleStatus not in draft/cancelled. Net amount is
 *   totalAmount - taxAmount (line discounts and trade discount already inside
 *   that figure). Cash and credit are both included. Tax is excluded because
 *   GST is recorded on the invoice, not as revenue.
 * - Returns: SalesReturn.returnDate and totalReturnAmount. The original sale
 *   must still be an active invoice. Returns reduce the period they are posted
 *   in. Sale.returnedAmount is a running balance, so it is not subtracted again.
 * - LPG received: LPGReceipt.receivedAt and receivedQuantityKg, receiptStatus
 *   confirmed. Pending and cancelled are excluded. The same supplier invoice
 *   is counted once. There is no internal-transfer receipt type. Purchase value
 *   uses totalPurchaseAmount, or quantity × purchaseRatePerKg, on the receipt
 *   date. Receipts are bulk gas, not 11 kg / 22 kg cylinders.
 * - Expenses: Expense.expenseDate and expenseAmount, paid or pending. A payment
 *   voucher does not settle an expense (supplier payments settle LPG receipts;
 *   an expense payment only marks the same expense document). Vouchers are not
 *   added.
 * - COGS: sales do not store a cost. Cost is the historical plant moving average
 *   replayed from confirmed receipt values and completed filling issues, read
 *   at the original invoice time. StorageTank.averageCostPerKg is today's rate
 *   and is not used. A zero purchase value does not count as zero cost; it
 *   leaves the affected sale uncosted.
 * - Scope: one plant. Users are not assigned to branches. Storage tanks are the
 *   only location dimension, and only receipts are stored against a tank.
 * - Timezone: Asia/Karachi. The UI end date is inclusive; queries use the next
 *   Karachi midnight as an exclusive bound. Invoice dates stored at UTC midnight
 *   still fall on that same Karachi calendar day.
 */

const BUSINESS_TIMEZONE = 'Asia/Karachi';
const OFFSET_MS = 5 * 60 * 60 * 1000;
const PLANT_BRANCH_ID = 'plant';
const KG_EPSILON = 0.0001;
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

class ReportError extends Error {
  constructor(statusCode, message) {
    super(message);
    this.statusCode = statusCode;
  }
}

function roundMoney(value) {
  return Math.round((Number(value) || 0) * 100 + Number.EPSILON) / 100;
}

function roundKg(value) {
  return Math.round((Number(value) || 0) * 1000 + Number.EPSILON) / 1000;
}

function roundRate(value) {
  return Math.round((Number(value) || 0) * 10000 + Number.EPSILON) / 10000;
}

function roundPercent(value) {
  if (value == null || Number.isNaN(value)) return null;
  return Math.round((Number(value) || 0) * 10 + Number.EPSILON) / 10;
}

function formatRs(value) {
  const amount = roundMoney(value);
  return `Rs. ${amount.toLocaleString('en-US')}`;
}

function formatKg(value) {
  return `${roundKg(value).toLocaleString('en-US')} kg`;
}

function formatTon(kg) {
  const tons = roundKg(kg) / 1000;
  return `${tons.toLocaleString('en-US', { maximumFractionDigits: 3 })} t`;
}

function karachiParts(date) {
  const shifted = new Date(new Date(date).getTime() + OFFSET_MS);
  return {
    year: shifted.getUTCFullYear(),
    month: shifted.getUTCMonth(),
    day: shifted.getUTCDate(),
    hour: shifted.getUTCHours(),
    minute: shifted.getUTCMinutes(),
    second: shifted.getUTCSeconds(),
    millisecond: shifted.getUTCMilliseconds(),
    weekday: shifted.getUTCDay(),
  };
}

function karachiInstant(year, month, day, hour = 0, minute = 0, second = 0, millisecond = 0) {
  return new Date(Date.UTC(year, month, day, hour, minute, second, millisecond) - OFFSET_MS);
}

function startOfDay(date) {
  const parts = karachiParts(date);
  return karachiInstant(parts.year, parts.month, parts.day);
}

function addCalendarDays(date, days) {
  const parts = karachiParts(date);
  return karachiInstant(
    parts.year,
    parts.month,
    parts.day + days,
    parts.hour,
    parts.minute,
    parts.second,
    parts.millisecond
  );
}

function formatYmd(date) {
  const parts = karachiParts(date);
  const month = String(parts.month + 1).padStart(2, '0');
  const day = String(parts.day).padStart(2, '0');
  return `${parts.year}-${month}-${day}`;
}

function formatDayLabel(date) {
  const parts = karachiParts(date);
  return `${parts.day} ${MONTHS[parts.month]}`;
}

function formatRange(start, endExclusive) {
  const last = addCalendarDays(endExclusive, -1);
  const from = karachiParts(start);
  const to = karachiParts(last);
  if (from.year === to.year && from.month === to.month && from.day === to.day) {
    return `${from.day} ${MONTHS[from.month]} ${from.year}`;
  }
  return `${from.day} ${MONTHS[from.month]} ${from.year} – ${to.day} ${MONTHS[to.month]} ${to.year}`;
}

function parseYmd(value) {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(value || ''));
  if (!match) return null;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  if (month < 1 || month > 12 || day < 1 || day > 31) return null;
  const instant = karachiInstant(year, month - 1, day);
  const parts = karachiParts(instant);
  if (parts.year !== year || parts.month !== month - 1 || parts.day !== day) return null;
  return instant;
}

function daysInMonth(year, monthIndex) {
  return new Date(Date.UTC(year, monthIndex + 1, 0)).getUTCDate();
}

function shiftParts(parts, years, months) {
  const totalMonths = parts.year * 12 + parts.month + years * 12 + months;
  const year = Math.floor(totalMonths / 12);
  const month = totalMonths - year * 12;
  const dim = daysInMonth(year, month);
  if (parts.day <= dim) {
    return karachiInstant(year, month, parts.day, parts.hour, parts.minute, parts.second, parts.millisecond);
  }
  return karachiInstant(year, month + 1, 1, parts.hour, parts.minute, parts.second, parts.millisecond);
}

function startOfWeek(date) {
  const start = startOfDay(date);
  const weekday = karachiParts(start).weekday;
  const delta = weekday === 0 ? 6 : weekday - 1;
  return addCalendarDays(start, -delta);
}

function clipToToday(naturalStart, naturalEnd, now) {
  const tomorrow = addCalendarDays(startOfDay(now), 1);
  if (now < naturalStart) {
    return { start: naturalStart, end: naturalEnd, inProgress: false };
  }
  if (tomorrow < naturalEnd) {
    return { start: naturalStart, end: tomorrow, inProgress: true };
  }
  return { start: naturalStart, end: naturalEnd, inProgress: false };
}

function finishPeriod(kind, preset, naturalStart, naturalEnd, now, { clip = true } = {}) {
  const clipped = clip ? clipToToday(naturalStart, naturalEnd, now) : {
    start: naturalStart,
    end: naturalEnd,
    inProgress: now >= naturalStart && addCalendarDays(startOfDay(now), 1) < naturalEnd,
  };
  if (clipped.end <= clipped.start) {
    throw new ReportError(400, 'The selected period is empty');
  }
  const days = Math.round((clipped.end - clipped.start) / 86400000);
  if (days > 366 * 3) {
    throw new ReportError(400, 'Choose a range of three years or less');
  }
  return {
    kind,
    preset,
    start: clipped.start,
    end: clipped.end,
    naturalStart,
    naturalEnd,
    inProgress: clipped.inProgress,
    label: formatRange(clipped.start, clipped.end),
    startDate: formatYmd(clipped.start),
    endDate: formatYmd(addCalendarDays(clipped.end, -1)),
  };
}

function resolvePeriod(input = {}, now = new Date()) {
  const monthText = String(input.month || '').trim();
  const yearText = input.year == null || input.year === '' ? '' : String(input.year).trim();
  let preset = input.preset || (monthText ? 'month' : yearText ? 'year' : 'month');

  if (monthText && preset === 'month') {
    const match = /^(\d{4})-(\d{2})$/.exec(monthText);
    if (!match) throw new ReportError(400, 'Month must be YYYY-MM');
    const year = Number(match[1]);
    const month = Number(match[2]);
    if (month < 1 || month > 12) throw new ReportError(400, 'Month must be YYYY-MM');
    return finishPeriod(
      'month',
      'month',
      karachiInstant(year, month - 1, 1),
      karachiInstant(year, month, 1),
      now
    );
  }

  if (preset === 'year' || (yearText && preset === 'year')) {
    const year = yearText ? Number(yearText) : karachiParts(now).year;
    if (!Number.isInteger(year) || year < 2000 || year > 2100) {
      throw new ReportError(400, 'Year is not valid');
    }
    return finishPeriod('year', 'year', karachiInstant(year, 0, 1), karachiInstant(year + 1, 0, 1), now);
  }

  if (preset === 'today') {
    const start = startOfDay(now);
    return finishPeriod('today', 'today', start, addCalendarDays(start, 1), now);
  }

  if (preset === 'week') {
    const start = startOfWeek(now);
    return finishPeriod('week', 'week', start, addCalendarDays(start, 7), now);
  }

  if (preset === 'quarter') {
    const parts = karachiParts(now);
    const quarterStartMonth = Math.floor(parts.month / 3) * 3;
    return finishPeriod(
      'quarter',
      'quarter',
      karachiInstant(parts.year, quarterStartMonth, 1),
      karachiInstant(parts.year, quarterStartMonth + 3, 1),
      now
    );
  }

  if (preset === 'custom') {
    const start = parseYmd(input.from);
    const inclusiveEnd = parseYmd(input.to);
    if (!start || !inclusiveEnd) throw new ReportError(400, 'Enter a valid custom date range');
    if (inclusiveEnd < start) throw new ReportError(400, 'The end date is before the start date');
    const end = addCalendarDays(inclusiveEnd, 1);
    return finishPeriod('custom', 'custom', start, end, now, { clip: false });
  }

  const parts = karachiParts(now);
  return finishPeriod(
    'month',
    'month',
    karachiInstant(parts.year, parts.month, 1),
    karachiInstant(parts.year, parts.month + 1, 1),
    now
  );
}

function shiftPeriod(period, { days = 0, months = 0, years = 0 }) {
  if (days) {
    return {
      start: addCalendarDays(period.start, days),
      end: addCalendarDays(period.end, days),
    };
  }
  return {
    start: shiftParts(karachiParts(period.start), years, months),
    end: shiftParts(karachiParts(period.end), years, months),
  };
}

function comparisonOf(period, mode) {
  if (!mode || mode === 'off') return null;
  let shifted;
  if (mode === 'yoy') {
    shifted = shiftPeriod(period, { years: -1 });
  } else if (period.kind === 'custom') {
    const days = Math.round((period.end - period.start) / 86400000);
    shifted = {
      start: addCalendarDays(period.start, -days),
      end: new Date(period.start),
    };
  } else if (period.kind === 'today') {
    shifted = shiftPeriod(period, { days: -1 });
  } else if (period.kind === 'week') {
    shifted = shiftPeriod(period, { days: -7 });
  } else if (period.kind === 'quarter') {
    shifted = shiftPeriod(period, { months: -3 });
  } else if (period.kind === 'year') {
    shifted = shiftPeriod(period, { years: -1 });
  } else {
    shifted = shiftPeriod(period, { months: -1 });
  }

  if (!(shifted.end > shifted.start)) return null;
  return {
    mode,
    start: shifted.start,
    end: shifted.end,
    label: formatRange(shifted.start, shifted.end),
    startDate: formatYmd(shifted.start),
    endDate: formatYmd(addCalendarDays(shifted.end, -1)),
  };
}

function assertPlantBranch(branchId) {
  const value = String(branchId || '').trim();
  if (!value || value === PLANT_BRANCH_ID || value === 'all') {
    return { id: PLANT_BRANCH_ID, name: 'Brother LPG Plant' };
  }
  throw new ReportError(403, 'You cannot access another branch');
}

function chooseGroupBy(period, requested) {
  if (requested === 'day' || requested === 'week' || requested === 'month') return requested;
  const days = Math.round((period.end - period.start) / 86400000);
  if (days <= 31) return 'day';
  if (days <= 120) return 'week';
  return 'month';
}

function bucketStart(date, groupBy) {
  if (groupBy === 'month') {
    const parts = karachiParts(date);
    return karachiInstant(parts.year, parts.month, 1);
  }
  if (groupBy === 'week') return startOfWeek(date);
  return startOfDay(date);
}

function nextBucket(date, groupBy) {
  if (groupBy === 'month') {
    const parts = karachiParts(date);
    return karachiInstant(parts.year, parts.month + 1, 1);
  }
  if (groupBy === 'week') return addCalendarDays(date, 7);
  return addCalendarDays(date, 1);
}

function bucketLabel(date, groupBy) {
  const parts = karachiParts(date);
  if (groupBy === 'month') return `${MONTHS[parts.month]} ${parts.year}`;
  return formatDayLabel(date);
}

function inRange(date, range) {
  const time = new Date(date).getTime();
  return time >= range.start.getTime() && time < range.end.getTime();
}

function receiptPurchaseAmount(receipt) {
  const kg = Number(receipt.receivedQuantityKg) || 0;
  const total = Number(receipt.totalPurchaseAmount) || 0;
  if (total > 0) return total;
  return kg * (Number(receipt.purchaseRatePerKg) || 0);
}

function earlierReceipt(left, right) {
  const leftAt = new Date(left.receivedAt).getTime() || 0;
  const rightAt = new Date(right.receivedAt).getTime() || 0;
  if (leftAt !== rightAt) return leftAt < rightAt ? left : right;
  const leftCreated = new Date(left.createdAt).getTime() || 0;
  const rightCreated = new Date(right.createdAt).getTime() || 0;
  if (leftCreated !== rightCreated) return leftCreated < rightCreated ? left : right;
  return String(left.id || left._id) <= String(right.id || right._id) ? left : right;
}

function dedupeReceipts(receipts = []) {
  const kept = [];
  const byInvoice = new Map();
  let excludedPending = 0;
  let excludedCancelled = 0;
  let excludedDuplicate = 0;

  for (const receipt of receipts) {
    const status = receipt.receiptStatus || 'confirmed';
    if (status === 'pending') {
      excludedPending += 1;
      continue;
    }
    if (status === 'cancelled') {
      excludedCancelled += 1;
      continue;
    }
    const invoice = String(receipt.supplierInvoiceNumber || '').trim().toLowerCase();
    if (!invoice) {
      kept.push(receipt);
      continue;
    }
    const key = `${String(receipt.supplierId || '')}|${invoice}`;
    const existingIndex = byInvoice.get(key);
    if (existingIndex == null) {
      byInvoice.set(key, kept.length);
      kept.push(receipt);
      continue;
    }
    excludedDuplicate += 1;
    const keeper = earlierReceipt(receipt, kept[existingIndex]);
    kept[existingIndex] = keeper;
  }

  return { receipts: kept, excludedPending, excludedCancelled, excludedDuplicate };
}

function lineTaxable(line) {
  return (Number(line.quantity) || 0) * (Number(line.unitPriceAmount) || 0) - (Number(line.discountAmount) || 0);
}

function saleLineNet(line, sale) {
  const taxable = lineTaxable(line);
  const subtotal = Number(sale.subtotalAmount) || 0;
  const trade = Number(sale.tradeDiscountAmount) || 0;
  if (subtotal <= 0) return taxable;
  return taxable - trade * (taxable / subtotal);
}

function lineKg(line) {
  return (Number(line.quantity) || 0) * (Number(line.capacityKg) || 0);
}

function isGasLine(line) {
  return lineKg(line) > KG_EPSILON;
}

function buildCostCurve(receipts, fills) {
  const events = [];
  for (const receipt of receipts) {
    const kg = Number(receipt.receivedQuantityKg) || 0;
    if (kg <= 0) continue;
    const amount = receiptPurchaseAmount(receipt);
    events.push({
      at: new Date(receipt.receivedAt).getTime() || 0,
      createdAt: new Date(receipt.createdAt).getTime() || 0,
      kind: 'in',
      kg,
      amount,
      costed: amount > 0,
    });
  }
  for (const fill of fills || []) {
    if ((fill.batchStatus || 'completed') === 'pending') continue;
    const kg = Number(fill.actualLpgUsedKg) || 0;
    if (kg <= 0) continue;
    events.push({
      at: new Date(fill.fillingDate).getTime() || 0,
      createdAt: new Date(fill.createdAt).getTime() || 0,
      kind: 'out',
      kg,
    });
  }

  events.sort((left, right) => {
    if (left.at !== right.at) return left.at - right.at;
    if (left.kind !== right.kind) return left.kind === 'in' ? -1 : 1;
    return left.createdAt - right.createdAt;
  });

  let costedKg = 0;
  let costedValue = 0;
  let uncostedKg = 0;
  let lastReliableRate = 0;
  let issuedUncosted = false;
  const snapshots = [];

  for (const event of events) {
    if (event.kind === 'in') {
      if (event.costed) {
        costedValue += event.amount;
        costedKg += event.kg;
      } else {
        uncostedKg += event.kg;
      }
    } else {
      const total = costedKg + uncostedKg;
      if (total > KG_EPSILON) {
        const take = Math.min(event.kg, total);
        const costedTake = (costedKg / total) * take;
        const uncostedTake = take - costedTake;
        if (costedKg > KG_EPSILON) costedValue -= (costedValue / costedKg) * costedTake;
        costedKg -= costedTake;
        uncostedKg -= uncostedTake;
        if (uncostedTake > KG_EPSILON) issuedUncosted = true;
      }
    }

    if (costedKg <= KG_EPSILON) {
      costedKg = 0;
      costedValue = 0;
    }
    if (uncostedKg <= KG_EPSILON) uncostedKg = 0;

    const reliable = uncostedKg <= KG_EPSILON && costedKg > KG_EPSILON && costedValue > 0;
    if (reliable) {
      lastReliableRate = costedValue / costedKg;
      issuedUncosted = false;
    }

    snapshots.push({
      at: event.at,
      reliable,
      rate: reliable ? costedValue / costedKg : 0,
      uncosted: uncostedKg > KG_EPSILON,
      empty: costedKg <= KG_EPSILON && uncostedKg <= KG_EPSILON,
      lastReliableRate,
      contaminatedIssue: issuedUncosted,
    });
  }

  return snapshots;
}

function rateAt(snapshots, date) {
  const time = new Date(date).getTime();
  let snapshot = null;
  for (const item of snapshots) {
    if (item.at <= time) snapshot = item;
    else break;
  }
  if (!snapshot || snapshot.uncosted) return { reliable: false, rate: 0 };
  if (snapshot.reliable && snapshot.rate > 0) return { reliable: true, rate: snapshot.rate };
  if (snapshot.empty && snapshot.lastReliableRate > 0 && !snapshot.contaminatedIssue) {
    return { reliable: true, rate: snapshot.lastReliableRate };
  }
  return { reliable: false, rate: 0 };
}

function emptyBucket() {
  return {
    sales: 0,
    returns: 0,
    profitSales: 0,
    cogs: 0,
    gasActivity: 0,
    costedActivity: 0,
    expenses: 0,
    lpgKg: 0,
  };
}

function matchingLines(lines, cylinderTypeId) {
  if (!cylinderTypeId) return lines || [];
  return (lines || []).filter((line) => String(line.cylinderTypeId || '') === String(cylinderTypeId));
}

function accumulate(facts, range, filters, curve) {
  const cylinderTypeId = filters.cylinderTypeId || '';
  const tankId = filters.storageTankId || '';
  const customerId = filters.customerId || '';
  const customerOk = (id) => !customerId || String(id || '') === String(customerId);
  const buckets = new Map();
  const customers = new Map();
  const cylinders = new Map();
  const salesRows = [];
  const receiptRows = [];
  const expenseRows = [];
  const collectionRows = [];

  const totals = {
    invoiceNet: 0,
    returnNet: 0,
    collections: 0,
    expenses: 0,
    lpgKg: 0,
    lpgPurchase: 0,
    cylinderQuantity: 0,
    profitSales: 0,
    cogs: 0,
    gasActivity: 0,
    costedActivity: 0,
  };

  function bucketFor(date) {
    const key = formatYmd(bucketStart(date, filters.groupBy));
    if (!buckets.has(key)) buckets.set(key, emptyBucket());
    return buckets.get(key);
  }

  function customerFor(id, name) {
    const key = String(id || '');
    if (!customers.has(key)) {
      customers.set(key, {
        customerId: key,
        customerName: name || 'Customer',
        invoiceNet: 0,
        returnNet: 0,
        profitSales: 0,
        cogs: 0,
        gasActivity: 0,
        costedActivity: 0,
        quantity: 0,
      });
    }
    return customers.get(key);
  }

  function cylinderFor(line) {
    const key = String(line.cylinderTypeId || 'unassigned');
    if (!cylinders.has(key)) {
      cylinders.set(key, {
        cylinderTypeId: line.cylinderTypeId || null,
        cylinderName: line.cylinderName || 'Unassigned',
        capacityKg: Number(line.capacityKg) || 0,
        quantity: 0,
        netSales: 0,
        cogs: 0,
        profitSales: 0,
        gasActivity: 0,
        costedActivity: 0,
      });
    }
    return cylinders.get(key);
  }

  for (const sale of facts.sales || []) {
    if (!inRange(sale.invoiceDate, range)) continue;
    if (!customerOk(sale.customerId)) continue;
    const lines = matchingLines(sale.lines, cylinderTypeId);
    if (cylinderTypeId && lines.length === 0) continue;

    const valued = lines.map((line) => ({ line, net: saleLineNet(line, sale) }));
    if (!cylinderTypeId && valued.length) {
      const header = (Number(sale.totalAmount) || 0) - (Number(sale.taxAmount) || 0);
      const rawSum = valued.reduce((sum, item) => sum + item.net, 0);
      valued[0].net += header - rawSum;
    }

    const quote = rateAt(curve, sale.invoiceDate);
    let amount = 0;
    let profitSales = 0;
    let cogs = 0;
    let quantity = 0;
    let quantityKg = 0;
    let gasActivity = 0;
    let costedActivity = 0;
    let uncosted = false;

    for (const item of valued) {
      const net = item.net;
      const kg = lineKg(item.line);
      const gas = isGasLine(item.line);
      amount += net;
      if (gas) {
        gasActivity += Math.abs(net);
        quantity += Number(item.line.quantity) || 0;
        quantityKg += kg;
        if (quote.reliable && quote.rate > 0) {
          const lineCogs = kg * quote.rate;
          cogs += lineCogs;
          profitSales += net;
          costedActivity += Math.abs(net);
        } else {
          uncosted = true;
        }
      } else {
        profitSales += net;
      }

      const cylinder = cylinderFor(item.line);
      cylinder.quantity += gas ? Number(item.line.quantity) || 0 : 0;
      cylinder.netSales += net;
      cylinder.gasActivity += gas ? Math.abs(net) : 0;
      if (!gas || (quote.reliable && quote.rate > 0)) {
        cylinder.profitSales += net;
        cylinder.costedActivity += gas ? Math.abs(net) : 0;
        if (gas) cylinder.cogs += kg * quote.rate;
      }
    }

    amount = roundMoney(amount);
    profitSales = roundMoney(profitSales);
    cogs = roundMoney(cogs);
    quantity = roundKg(quantity);
    quantityKg = roundKg(quantityKg);

    totals.invoiceNet += amount;
    totals.profitSales += profitSales;
    totals.cogs += cogs;
    totals.cylinderQuantity += quantity;
    totals.gasActivity += gasActivity;
    totals.costedActivity += costedActivity;

    const bucket = bucketFor(sale.invoiceDate);
    bucket.sales += amount;
    bucket.profitSales += profitSales;
    bucket.cogs += cogs;
    bucket.gasActivity += gasActivity;
    bucket.costedActivity += costedActivity;

    const customer = customerFor(sale.customerId, sale.customerName);
    customer.invoiceNet += amount;
    customer.profitSales += profitSales;
    customer.cogs += cogs;
    customer.quantity += quantity;
    customer.gasActivity += gasActivity;
    customer.costedActivity += costedActivity;

    salesRows.push({
      id: `sale:${sale.id}`,
      sourceId: sale.id,
      kind: 'sale',
      date: sale.invoiceDate,
      reference: sale.invoiceNumber || sale.saleNumber || '',
      partyId: sale.customerId,
      partyName: sale.customerName || 'Customer',
      amount,
      quantity,
      quantityKg,
      cogs: uncosted && costedActivity === 0 ? null : cogs,
      grossProfit: uncosted && profitSales === 0 ? null : roundMoney(profitSales - cogs),
      saleType: sale.saleType || '',
      href: `/sales/view/${sale.id}`,
    });
  }

  for (const ret of facts.returns || []) {
    if (!inRange(ret.returnDate, range)) continue;
    if (!customerOk(ret.customerId)) continue;
    if (ret.originalActive === false) continue;
    const lines = matchingLines(ret.lines, cylinderTypeId);
    if (cylinderTypeId && lines.length === 0) continue;

    const header = Number(ret.totalReturnAmount) || 0;
    const scoped = cylinderTypeId ? lines : (ret.lines || []);
    const lineSum = scoped.reduce((sum, line) => sum + (Number(line.lineTotalAmount) || 0), 0);
    const valued = (cylinderTypeId ? lines : scoped).map((line) => {
      const base = Number(line.lineTotalAmount) || 0;
      const net = cylinderTypeId || lineSum <= 0 ? base : header * (base / lineSum);
      return { line, net };
    });
    if (!cylinderTypeId && valued.length === 0 && header > 0) {
      valued.push({ line: { quantity: 0, capacityKg: 0, cylinderName: 'Return' }, net: header });
    }

    const quote = rateAt(curve, ret.originalInvoiceDate || ret.returnDate);
    let amount = 0;
    let profitSales = 0;
    let cogs = 0;
    let quantity = 0;
    let quantityKg = 0;
    let gasActivity = 0;
    let costedActivity = 0;
    let uncosted = false;

    for (const item of valued) {
      const net = item.net;
      const kg = lineKg(item.line);
      const gas = isGasLine(item.line);
      amount += net;
      if (gas) {
        gasActivity += Math.abs(net);
        quantity += Number(item.line.quantity) || 0;
        quantityKg += kg;
        if (quote.reliable && quote.rate > 0) {
          cogs += kg * quote.rate;
          profitSales += net;
          costedActivity += Math.abs(net);
        } else {
          uncosted = true;
        }
      } else {
        profitSales += net;
      }

      if (item.line.cylinderTypeId || item.line.cylinderName) {
        const cylinder = cylinderFor(item.line);
        cylinder.quantity -= gas ? Number(item.line.quantity) || 0 : 0;
        cylinder.netSales -= net;
        cylinder.gasActivity += gas ? Math.abs(net) : 0;
        if (!gas || (quote.reliable && quote.rate > 0)) {
          cylinder.profitSales -= net;
          cylinder.costedActivity += gas ? Math.abs(net) : 0;
          if (gas) cylinder.cogs -= kg * quote.rate;
        }
      }
    }

    amount = roundMoney(amount);
    profitSales = roundMoney(profitSales);
    cogs = roundMoney(cogs);
    quantity = roundKg(quantity);

    totals.returnNet += amount;
    totals.profitSales -= profitSales;
    totals.cogs -= cogs;
    totals.cylinderQuantity -= quantity;
    totals.gasActivity += gasActivity;
    totals.costedActivity += costedActivity;

    const bucket = bucketFor(ret.returnDate);
    bucket.returns += amount;
    bucket.profitSales -= profitSales;
    bucket.cogs -= cogs;
    bucket.gasActivity += gasActivity;
    bucket.costedActivity += costedActivity;

    const customer = customerFor(ret.customerId, ret.customerName);
    customer.returnNet += amount;
    customer.profitSales -= profitSales;
    customer.cogs -= cogs;
    customer.quantity -= quantity;
    customer.gasActivity += gasActivity;
    customer.costedActivity += costedActivity;

    salesRows.push({
      id: `return:${ret.id}`,
      sourceId: ret.id,
      kind: 'return',
      date: ret.returnDate,
      reference: ret.returnNumber || '',
      partyId: ret.customerId,
      partyName: ret.customerName || 'Customer',
      amount: roundMoney(-amount),
      quantity: roundKg(-quantity),
      quantityKg: roundKg(-quantityKg),
      cogs: uncosted && costedActivity === 0 ? null : roundMoney(-cogs),
      grossProfit: uncosted && profitSales === 0 ? null : roundMoney(-(profitSales - cogs)),
      saleType: 'return',
      href: ret.customerId ? `/customers/view/${ret.customerId}` : '',
    });
  }

  for (const receipt of facts.receipts || []) {
    if (!inRange(receipt.receivedAt, range)) continue;
    if (tankId && String(receipt.storageTankId || '') !== String(tankId)) continue;
    const kg = roundKg(receipt.receivedQuantityKg);
    const purchase = roundMoney(receiptPurchaseAmount(receipt));
    totals.lpgKg += kg;
    totals.lpgPurchase += purchase;
    const bucket = bucketFor(receipt.receivedAt);
    bucket.lpgKg += kg;
    receiptRows.push({
      id: `receipt:${receipt.id}`,
      sourceId: receipt.id,
      kind: 'receipt',
      date: receipt.receivedAt,
      reference: receipt.receiptNumber || '',
      partyId: receipt.supplierId || null,
      partyName: receipt.supplierName || 'Supplier',
      amount: purchase,
      quantityKg: kg,
      href: `/lpg-receipts/view/${receipt.id}`,
    });
  }

  for (const expense of facts.expenses || []) {
    if (!inRange(expense.expenseDate, range)) continue;
    const amount = roundMoney(expense.expenseAmount);
    totals.expenses += amount;
    bucketFor(expense.expenseDate).expenses += amount;
    expenseRows.push({
      id: `expense:${expense.id}`,
      sourceId: expense.id,
      kind: 'expense',
      date: expense.expenseDate,
      reference: expense.expenseNumber || '',
      partyName: expense.vendorPayeeName || expense.expenseDescription || 'Expense',
      amount,
      expenseStatus: expense.expenseStatus || '',
      href: `/expenses/view/${expense.id}`,
    });
  }

  for (const payment of facts.payments || []) {
    if (!inRange(payment.paymentDate, range)) continue;
    if (!customerOk(payment.customerId)) continue;
    if (payment.paymentStatus === 'pending') continue;
    const type = payment.paymentType;
    if (type !== 'receive' && type !== 'refund') continue;
    const signed = roundMoney(type === 'refund' ? -Number(payment.paymentAmount) : Number(payment.paymentAmount));
    totals.collections += signed;
    collectionRows.push({
      id: `payment:${payment.id}`,
      sourceId: payment.id,
      kind: type,
      date: payment.paymentDate,
      reference: payment.paymentNumber || '',
      partyId: payment.customerId || null,
      partyName: payment.customerName || '',
      amount: signed,
      href: `/payments/view/${payment.id}`,
    });
  }

  return { totals, buckets, customers, cylinders, salesRows, receiptRows, expenseRows, collectionRows };
}

function costStatusOf(totals) {
  if (totals.gasActivity <= 0.0001) {
    return { status: 'complete', coveragePercent: totals.invoiceNet || totals.returnNet ? 100 : null };
  }
  const coverage = (totals.costedActivity / totals.gasActivity) * 100;
  if (totals.costedActivity <= 0.0001) {
    return { status: 'unavailable', coveragePercent: 0 };
  }
  if (coverage < 99.95) {
    return { status: 'incomplete', coveragePercent: roundPercent(coverage) };
  }
  return { status: 'complete', coveragePercent: 100 };
}

function moneyMetric(current, previous, comparisonOn) {
  const amount = roundMoney(current);
  if (!comparisonOn || previous == null) {
    return {
      amount,
      formattedAmount: formatRs(amount),
      previousAmount: null,
      previousFormattedAmount: null,
      delta: null,
      deltaFormatted: null,
      changePercent: null,
      percentAvailable: false,
    };
  }
  const prior = roundMoney(previous);
  const delta = roundMoney(amount - prior);
  const percentAvailable = prior !== 0;
  return {
    amount,
    formattedAmount: formatRs(amount),
    previousAmount: prior,
    previousFormattedAmount: formatRs(prior),
    delta,
    deltaFormatted: formatRs(delta),
    changePercent: percentAvailable ? roundPercent((delta / prior) * 100) : null,
    percentAvailable,
  };
}

function kgMetric(current, previous, comparisonOn) {
  const quantityKg = roundKg(current);
  if (!comparisonOn || previous == null) {
    return {
      quantityKg,
      formattedQuantity: formatKg(quantityKg),
      quantityTon: roundKg(quantityKg / 1000),
      formattedTon: formatTon(quantityKg),
      previousQuantityKg: null,
      previousFormattedQuantity: null,
      deltaKg: null,
      changePercent: null,
      percentAvailable: false,
    };
  }
  const prior = roundKg(previous);
  const delta = roundKg(quantityKg - prior);
  const percentAvailable = prior !== 0;
  return {
    quantityKg,
    formattedQuantity: formatKg(quantityKg),
    quantityTon: roundKg(quantityKg / 1000),
    formattedTon: formatTon(quantityKg),
    previousQuantityKg: prior,
    previousFormattedQuantity: formatKg(prior),
    deltaKg: delta,
    deltaFormatted: formatKg(delta),
    changePercent: percentAvailable ? roundPercent((delta / prior) * 100) : null,
    percentAvailable,
  };
}

function presentCustomers(customers, selectedCustomerId) {
  const rows = Array.from(customers.values()).map((row) => {
    const netSales = roundMoney(row.invoiceNet - row.returnNet);
    const cost = costStatusOf(row);
    const cogs = cost.status === 'unavailable' ? null : roundMoney(row.cogs);
    const grossProfit = cost.status === 'unavailable' ? null : roundMoney(row.profitSales - row.cogs);
    const marginPercent = cost.status === 'complete' && netSales > 0 && grossProfit != null
      ? roundPercent((grossProfit / netSales) * 100)
      : null;
    return {
      customerId: row.customerId,
      customerName: row.customerName,
      netSales,
      formattedNetSales: formatRs(netSales),
      cogs,
      formattedCogs: cogs == null ? null : formatRs(cogs),
      grossProfit,
      formattedGrossProfit: grossProfit == null ? null : formatRs(grossProfit),
      marginPercent,
      quantity: roundKg(row.quantity),
      costStatus: cost.status,
      coveragePercent: cost.coveragePercent,
      href: row.customerId ? `/customers/view/${row.customerId}` : '',
    };
  });

  rows.sort((left, right) => {
    const leftMissing = left.grossProfit == null;
    const rightMissing = right.grossProfit == null;
    if (leftMissing !== rightMissing) return leftMissing ? 1 : -1;
    if (!leftMissing && left.grossProfit !== right.grossProfit) return right.grossProfit - left.grossProfit;
    return String(left.customerId).localeCompare(String(right.customerId));
  });

  const incomplete = rows.some((row) => row.costStatus === 'incomplete' || row.costStatus === 'unavailable');
  const ranked = rows.map((row, index) => ({ ...row, rank: index + 1 }));
  const selected = selectedCustomerId
    ? ranked.find((row) => String(row.customerId) === String(selectedCustomerId)) || null
    : null;

  return {
    incomplete,
    items: ranked.slice(0, 5),
    selected,
  };
}

function presentCylinders(cylinders) {
  return Array.from(cylinders.values())
    .map((row) => {
      const netSales = roundMoney(row.netSales);
      const cost = costStatusOf(row);
      const cogs = cost.status === 'unavailable' ? null : roundMoney(row.cogs);
      const grossProfit = cost.status === 'unavailable' ? null : roundMoney(row.profitSales - row.cogs);
      return {
        cylinderTypeId: row.cylinderTypeId,
        cylinderName: row.cylinderName,
        capacityKg: row.capacityKg,
        quantity: roundKg(row.quantity),
        netSales,
        formattedNetSales: formatRs(netSales),
        cogs,
        formattedCogs: cogs == null ? null : formatRs(cogs),
        grossProfit,
        formattedGrossProfit: grossProfit == null ? null : formatRs(grossProfit),
        costStatus: cost.status,
      };
    })
    .filter((row) => row.quantity !== 0 || row.netSales !== 0)
    .sort((left, right) => (right.capacityKg || 0) - (left.capacityKg || 0) || left.cylinderName.localeCompare(right.cylinderName));
}

function presentTrend(period, groupBy, buckets) {
  const points = [];
  let cursor = bucketStart(period.start, groupBy);
  while (cursor < period.end) {
    const key = formatYmd(cursor);
    const bucket = buckets.get(key) || emptyBucket();
    const cost = costStatusOf(bucket);
    const netSales = roundMoney(bucket.sales - bucket.returns);
    const unavailable = cost.status === 'unavailable';
    points.push({
      key,
      label: bucketLabel(cursor, groupBy),
      sales: netSales,
      cogs: unavailable ? null : roundMoney(bucket.cogs),
      grossProfit: unavailable ? null : roundMoney(bucket.profitSales - bucket.cogs),
      expenses: roundMoney(bucket.expenses),
      lpgKg: roundKg(bucket.lpgKg),
      costStatus: cost.status,
    });
    cursor = nextBucket(cursor, groupBy);
  }
  return points;
}

function scopeFor(filters, names) {
  const customerOn = Boolean(filters.customerId);
  const tankOn = Boolean(filters.storageTankId);
  const cylinderOn = Boolean(filters.cylinderTypeId);
  return {
    branch: { id: PLANT_BRANCH_ID, name: 'Brother LPG Plant', applied: true },
    customer: {
      applied: customerOn,
      id: filters.customerId || null,
      name: names.customerName || null,
    },
    warehouse: {
      applied: tankOn,
      id: filters.storageTankId || null,
      name: names.tankName || null,
      note: 'Storage tanks are the plant’s bulk storage. Invoices are not stored against a tank.',
    },
    cylinderType: {
      applied: cylinderOn,
      id: filters.cylinderTypeId || null,
      name: names.cylinderName || null,
    },
    metrics: {
      sales: {
        customer: customerOn,
        warehouse: false,
        cylinder: cylinderOn,
        note: tankOn ? 'Not filtered by storage tank. Invoices are not stored against a tank.' : '',
      },
      cogs: {
        customer: customerOn,
        warehouse: false,
        cylinder: cylinderOn,
        note: 'Historical plant moving-average at the invoice time. Sales are not tied to a tank.',
      },
      grossProfit: {
        customer: customerOn,
        warehouse: false,
        cylinder: cylinderOn,
        note: tankOn ? 'Not filtered by storage tank.' : '',
      },
      lpgReceived: {
        customer: false,
        warehouse: tankOn,
        cylinder: false,
        note: [
          customerOn ? 'All customers. Bulk receipts are not sales to a customer.' : '',
          cylinderOn ? 'Not filtered by cylinder type. Bulk LPG is not received as filled cylinders.' : '',
          tankOn ? 'Filtered by storage tank.' : '',
        ].filter(Boolean).join(' '),
      },
      expenses: {
        customer: false,
        warehouse: false,
        cylinder: false,
        note: [
          customerOn ? 'All customers. Operating expenses are not assigned to a customer.' : '',
          cylinderOn ? 'Not filtered by cylinder type.' : '',
          tankOn ? 'Not filtered by storage tank.' : '',
        ].filter(Boolean).join(' '),
      },
      collections: {
        customer: customerOn,
        warehouse: false,
        cylinder: false,
        note: [
          cylinderOn ? 'Not filtered by cylinder type.' : '',
          tankOn ? 'Not filtered by storage tank.' : '',
        ].filter(Boolean).join(' '),
      },
    },
  };
}

function presentSide(totals, comparisonOn, previousTotals) {
  const netSales = roundMoney(totals.invoiceNet - totals.returnNet);
  const cost = costStatusOf(totals);
  const sales = moneyMetric(netSales, previousTotals ? previousTotals.invoiceNet - previousTotals.returnNet : null, comparisonOn);
  const lpg = kgMetric(totals.lpgKg, previousTotals ? previousTotals.lpgKg : null, comparisonOn);
  const purchase = moneyMetric(totals.lpgPurchase, previousTotals ? previousTotals.lpgPurchase : null, comparisonOn);
  const expenses = moneyMetric(totals.expenses, previousTotals ? previousTotals.expenses : null, comparisonOn);
  const collections = moneyMetric(totals.collections, previousTotals ? previousTotals.collections : null, comparisonOn);
  const cogsAmount = cost.status === 'unavailable' ? null : roundMoney(totals.cogs);
  const grossAmount = cost.status === 'unavailable' ? null : roundMoney(totals.profitSales - totals.cogs);
  const previousGross = previousTotals && costStatusOf(previousTotals).status !== 'unavailable'
    ? roundMoney(previousTotals.profitSales - previousTotals.cogs)
    : null;
  const gross = grossAmount == null
    ? {
      amount: null,
      formattedAmount: null,
      previousAmount: comparisonOn ? previousGross : null,
      previousFormattedAmount: comparisonOn && previousGross != null ? formatRs(previousGross) : null,
      delta: null,
      deltaFormatted: null,
      changePercent: null,
      percentAvailable: false,
    }
    : moneyMetric(grossAmount, previousGross, comparisonOn && previousGross != null);
  const marginPercent = cost.status === 'complete' && netSales > 0 && grossAmount != null
    ? roundPercent((grossAmount / netSales) * 100)
    : null;

  return {
    netSales,
    sales,
    collections,
    lpg,
    purchase,
    expenses,
    gross,
    cogsAmount,
    formattedCogs: cogsAmount == null ? null : formatRs(cogsAmount),
    marginPercent,
    cost,
    cylinderQuantity: roundKg(totals.cylinderQuantity),
  };
}

const METHODOLOGY = [
  'Net sales are confirmed and returned invoices on the invoice date, after discounts, excluding tax. Draft and cancelled invoices are omitted. Posted returns reduce sales on the return date and are not subtracted from the original invoice as well.',
  'LPG received is confirmed kilograms on the physical receipt date. Pending and cancelled receipts are excluded, and the same supplier invoice is counted once. Purchase value, when the receipt has one, uses that same receipt date. Bulk receipts are not 11 kg or 22 kg cylinder sales.',
  'Operating expenses are expense records on the expense date, whether paid or still pending. A payment voucher is not added again. Supplier payments settle LPG purchases, and paying an expense only updates that same expense.',
  'Gross profit is net sales minus historical gas cost. Cost is the plant moving average at the original invoice time, replayed from receipt purchase values and filling issues. Today’s tank price, a target margin, and zero are not used as substitutes. Returns reverse the original invoice rate when that rate is known. If cost does not cover the filtered sales, profit is marked incomplete or shown as cost data unavailable.',
];

function periodReserveValue(reserves, range, tankId) {
  let amount = 0;
  let kg = 0;
  for (const reserve of reserves || []) {
    if (!inRange(reserve.reservedAt, range)) continue;
    if (tankId && String(reserve.storageTankId || '') !== String(tankId)) continue;
    amount += Number(reserve.valueAmount) || 0;
    kg += Number(reserve.reserveQuantityKg) || 0;
  }
  return { amount: roundMoney(amount), kg: roundKg(kg) };
}

function periodLeakLoss(leaks, range, tankId) {
  let amount = 0;
  let kg = 0;
  for (const leak of leaks || []) {
    if (!inRange(leak.leakedAt, range)) continue;
    if (tankId && String(leak.storageTankId || '') !== String(tankId)) continue;
    amount += Number(leak.lossAmount) || 0;
    kg += Number(leak.leakQuantityKg) || 0;
  }
  return { amount: roundMoney(amount), kg: roundKg(kg) };
}

function buildSummaryFromFacts(facts) {
  const filters = facts.filters || {};
  const branch = assertPlantBranch(filters.branchId);
  const curve = buildCostCurve(facts.costReceipts || facts.receipts || [], facts.fills || []);
  const current = accumulate(facts, facts.period, filters, curve);
  const comparisonOn = Boolean(facts.comparison);
  const previous = comparisonOn ? accumulate(facts, facts.comparison, filters, curve) : null;
  const side = presentSide(current.totals, comparisonOn, previous ? previous.totals : null);
  const names = facts.names || {};
  const customerFilter = Boolean(filters.customerId);
  const tankFilter = Boolean(filters.storageTankId);
  const cylinderFilter = Boolean(filters.cylinderTypeId);
  const expensesAligned = !customerFilter && !tankFilter && !cylinderFilter;
  const profitReady = side.cost.status === 'complete' && side.gross.amount != null;
  const leakNow = periodLeakLoss(facts.leaks, facts.period, filters.storageTankId);
  const leakPrevious = previous ? periodLeakLoss(facts.leaks, facts.comparison, filters.storageTankId) : null;
  const reserveNow = periodReserveValue(facts.reserves, facts.period, filters.storageTankId);
  const reservePrevious = previous ? periodReserveValue(facts.reserves, facts.comparison, filters.storageTankId) : null;
  let profitAfter = null;
  if (profitReady && expensesAligned) {
    const amount = roundMoney(side.gross.amount - side.expenses.amount - leakNow.amount - reserveNow.amount);
    const previousAmount = comparisonOn && previous && leakPrevious && reservePrevious
      ? roundMoney((previous.totals.profitSales - previous.totals.cogs) - previous.totals.expenses - leakPrevious.amount - reservePrevious.amount)
      : null;
    const leakNote = leakNow.amount > 0
      ? ` Gas leak loss ${formatRs(leakNow.amount)} (${leakNow.kg.toLocaleString()} KG at the purchase rate) is included.`
      : '';
    const reserveNote = reserveNow.amount > 0
      ? ` Reserve gas ${formatRs(reserveNow.amount)} (${reserveNow.kg.toLocaleString()} KG at the purchase rate) is included.`
      : '';
    profitAfter = {
      available: true,
      label: 'Profit after operating expenses',
      ...moneyMetric(amount, previousAmount, comparisonOn),
      note: `Gross profit minus operating expenses.${leakNote}${reserveNote} This is not net profit.`,
      gasLeakLoss: leakNow.amount,
      formattedGasLeakLoss: formatRs(leakNow.amount),
      gasLeakKg: leakNow.kg,
      gasReserveValue: reserveNow.amount,
      formattedGasReserveValue: formatRs(reserveNow.amount),
      gasReserveKg: reserveNow.kg,
    };
  } else {
    let reason = 'Cost data does not cover every filtered sale, so expenses are not subtracted.';
    if (!expensesAligned && customerFilter) {
      reason = 'Operating expenses are not deducted from a selected customer’s gross profit.';
    } else if (!expensesAligned && cylinderFilter) {
      reason = 'Operating expenses are not assigned to a cylinder type, so they are not subtracted here.';
    } else if (!expensesAligned && tankFilter) {
      reason = 'Operating expenses are not assigned to a storage tank, so they are not subtracted here.';
    } else if (side.cost.status === 'unavailable') {
      reason = 'Cost data unavailable, so profit after expenses is not calculated.';
    }
    profitAfter = {
      available: false,
      label: 'Profit after operating expenses',
      amount: null,
      formattedAmount: null,
      reason,
    };
  }

  const customers = presentCustomers(current.customers, filters.customerId);
  const trend = presentTrend(facts.period, filters.groupBy, current.buckets);

  return {
    report: {
      title: 'Business Summary',
      timezone: BUSINESS_TIMEZONE,
      currency: 'PKR',
      branch,
      period: {
        preset: facts.period.preset,
        kind: facts.period.kind,
        label: facts.period.label,
        startDate: facts.period.startDate,
        endDate: facts.period.endDate,
        inProgress: facts.period.inProgress,
      },
      comparison: facts.comparison
        ? {
          mode: facts.comparison.mode,
          label: facts.comparison.label,
          startDate: facts.comparison.startDate,
          endDate: facts.comparison.endDate,
        }
        : { mode: 'off', label: null, startDate: null, endDate: null },
      groupBy: filters.groupBy,
      scope: scopeFor(filters, names),
      methodology: METHODOLOGY,
      kpis: {
        totalSales: {
          label: 'Total Sales',
          tooltip: 'Net invoices in the period, after discounts and posted returns, excluding tax. Cash and credit sales are both included. Collections are shown separately and are not part of this total.',
          ...side.sales,
          collectionsAmount: side.collections.amount,
          collectionsFormatted: side.collections.formattedAmount,
          collectionsPreviousAmount: side.collections.previousAmount,
          cylinderQuantity: side.cylinderQuantity,
        },
        totalLpgReceived: {
          label: 'Total LPG Received',
          tooltip: 'Confirmed bulk LPG received in the period, in kilograms, on the physical receipt date. Pending, cancelled, and duplicate supplier invoices are excluded. Purchase value uses the receipt date, not a separate purchase date.',
          ...side.lpg,
          purchaseAmount: side.purchase.amount,
          purchaseFormatted: side.purchase.formattedAmount,
          previousPurchaseAmount: side.purchase.previousAmount,
          dateBasis: 'receivedAt',
          excludedDuplicates: facts.receiptStats?.excludedDuplicate || 0,
        },
        totalExpenses: {
          label: 'Total Expenses',
          tooltip: 'Operating expenses recorded in the period. Payment vouchers and supplier settlements are not added, so an expense that has already been paid is counted once.',
          ...side.expenses,
        },
        grossProfit: {
          label: 'Gross Profit',
          tooltip: 'Net sales minus historical gas cost at the original invoice time. Margin is gross profit divided by net sales. When net sales are zero, margin is not shown. Missing cost is not treated as zero.',
          ...side.gross,
          cogs: side.cogsAmount,
          formattedCogs: side.formattedCogs,
          marginPercent: side.marginPercent,
          costStatus: side.cost.status,
          coveragePercent: side.cost.coveragePercent,
          display: side.cost.status === 'unavailable' ? 'Cost data unavailable' : null,
        },
      },
      profitAfterOperatingExpenses: profitAfter,
      cylinderBreakdown: presentCylinders(current.cylinders),
      trend,
      lpgTrend: trend.map((point) => ({
        key: point.key,
        label: point.label,
        quantityKg: point.lpgKg,
      })),
      topCustomers: {
        title: 'Top 5 Customers by Gross Profit',
        incomplete: customers.incomplete,
        items: customers.items,
        selected: customers.selected,
      },
    },
    transactions: {
      sales: current.salesRows,
      receipts: current.receiptRows,
      expenses: current.expenseRows,
      collections: current.collectionRows,
    },
    totals: {
      netSales: side.netSales,
      grossProfit: side.gross.amount,
      expenses: side.expenses.amount,
      lpgKg: side.lpg.quantityKg,
      collections: side.collections.amount,
    },
  };
}

function paginateRows(rows, page, limit) {
  const sorted = [...rows].sort((left, right) => {
    const delta = new Date(right.date).getTime() - new Date(left.date).getTime();
    if (delta) return delta;
    return String(left.id).localeCompare(String(right.id));
  });
  const safePage = Math.max(1, Number(page) || 1);
  const safeLimit = Math.min(100, Math.max(1, Number(limit) || 20));
  const start = (safePage - 1) * safeLimit;
  return {
    items: sorted.slice(start, start + safeLimit),
    pagination: {
      total: sorted.length,
      page: safePage,
      limit: safeLimit,
      totalPages: Math.max(1, Math.ceil(sorted.length / safeLimit)),
    },
  };
}

module.exports = {
  BUSINESS_TIMEZONE,
  PLANT_BRANCH_ID,
  ReportError,
  roundMoney,
  roundKg,
  roundRate,
  formatRs,
  formatYmd,
  resolvePeriod,
  comparisonOf,
  assertPlantBranch,
  chooseGroupBy,
  dedupeReceipts,
  buildCostCurve,
  rateAt,
  buildSummaryFromFacts,
  paginateRows,
  karachiInstant,
  receiptPurchaseAmount,
};
