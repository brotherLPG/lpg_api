const { z } = require('zod');
const {
  objectId,
  code,
  nonNegative,
  positiveKg,
  idParamSchema,
  listMasterQuery,
  atLeastOneField,
} = require('./common.validation');
const { RECEIPT_STATUS_VALUES, BATCH_STATUS_VALUES, PAYMENT_METHODS, PAYMENT_STATUSES } = require('../constants/masters');

const optionalDate = z.coerce.date().optional();
const optionalCode = code.optional();
const optionalAccountId = z.preprocess((value) => {
  if (value === undefined || value === null || value === '') return undefined;
  if (typeof value === 'object' && value._id) return String(value._id);
  return value;
}, objectId.optional());

const receiptPayment = z.object({
  accountId: optionalAccountId,
  paymentAmount: nonNegative.optional(),
  paymentMethod: z.enum(PAYMENT_METHODS).optional(),
  referenceNumber: z.string().trim().max(80).optional(),
});

const receiptPaymentFields = {
  amountPaid: nonNegative.optional(),
  accountId: optionalAccountId,
  paymentAccountId: optionalAccountId,
  paidFromAccountId: optionalAccountId,
  paymentMethod: z.enum(PAYMENT_METHODS).optional(),
  referenceNumber: z.string().trim().max(80).optional(),
  payment: receiptPayment.optional(),
};

const receiptCreateBody = {
  receiptNumber: optionalCode,
  supplierId: objectId,
  storageTankId: objectId.optional(),
  receivedQuantityKg: positiveKg,
  leakQuantityKg: nonNegative.optional(),
  purchaseRatePerKg: nonNegative,
  truckRegistrationNumber: z.string().trim().min(3).max(40),
  receivedAt: optionalDate,
  supplierInvoiceNumber: z.string().trim().min(2).max(80),
  receivedByEmployeeId: objectId,
  remarks: z.string().trim().max(1000).optional(),
  receiptStatus: z.enum(RECEIPT_STATUS_VALUES).optional(),
  saveAsDraft: z.boolean().optional(),
  ...receiptPaymentFields,
};

const receiptUpdateBody = {
  receiptNumber: optionalCode,
  supplierId: objectId.optional(),
  storageTankId: objectId.optional(),
  receivedQuantityKg: positiveKg.optional(),
  leakQuantityKg: nonNegative.optional(),
  purchaseRatePerKg: nonNegative.optional(),
  truckRegistrationNumber: z.string().trim().min(3).max(40).optional(),
  receivedAt: optionalDate,
  supplierInvoiceNumber: z.string().trim().min(2).max(80).optional(),
  receivedByEmployeeId: objectId.optional(),
  remarks: z.string().trim().max(1000).optional(),
  receiptStatus: z.enum(RECEIPT_STATUS_VALUES).optional(),
  saveAsDraft: z.boolean().optional(),
  ...receiptPaymentFields,
};

const fillingLine = z.object({
  cylinderTypeId: objectId,
  cylinderCount: z.coerce.number().int().min(1),
  targetFillWeightKg: positiveKg,
  residualRecoveredKg: nonNegative.optional(),
  reserveGasKg: nonNegative.optional(),
  actualLpgUsedKg: positiveKg.optional(),
});

function rejectDuplicateCylinderTypes(lines, ctx) {
  if (!lines?.length) return;
  const seen = new Set();
  lines.forEach((line, index) => {
    if (seen.has(line.cylinderTypeId)) {
      ctx.addIssue({
        code: 'custom',
        path: ['lines', index, 'cylinderTypeId'],
        message: 'Each cylinder type can be added only once in a filling batch',
      });
    }
    seen.add(line.cylinderTypeId);
  });
}

const fillingCreateBody = z.object({
  batchNumber: optionalCode,
  storageTankId: objectId.optional(),
  cylinderTypeId: objectId.optional(),
  cylinderCount: z.coerce.number().int().min(1).optional(),
  targetFillWeightKg: positiveKg.optional(),
  residualRecoveredKg: nonNegative.optional(),
  reserveGasKg: nonNegative.optional(),
  actualLpgUsedKg: positiveKg.optional(),
  lines: z.array(fillingLine).min(1).max(20).optional(),
  fillingDate: z.coerce.date(),
  operatorEmployeeId: objectId,
  remarks: z.string().trim().max(1000).optional(),
  batchStatus: z.enum(BATCH_STATUS_VALUES).optional(),
}).superRefine((body, ctx) => {
  if (body.lines?.length) {
    rejectDuplicateCylinderTypes(body.lines, ctx);
    return;
  }
  if (!body.cylinderTypeId) {
    ctx.addIssue({
      code: 'custom',
      path: ['lines'],
      message: 'Add at least one cylinder type',
    });
  }
  if (!body.cylinderCount) {
    ctx.addIssue({
      code: 'custom',
      path: ['cylinderCount'],
      message: 'cylinderCount is required',
    });
  }
  if (body.targetFillWeightKg == null) {
    ctx.addIssue({
      code: 'custom',
      path: ['targetFillWeightKg'],
      message: 'targetFillWeightKg is required',
    });
  }
});

const fillingUpdateBody = z.object({
  batchNumber: optionalCode,
  storageTankId: objectId.optional(),
  cylinderTypeId: objectId.optional(),
  cylinderCount: z.coerce.number().int().min(1).optional(),
  targetFillWeightKg: positiveKg.optional(),
  residualRecoveredKg: nonNegative.optional(),
  reserveGasKg: nonNegative.optional(),
  actualLpgUsedKg: positiveKg.optional(),
  lines: z.array(fillingLine).min(1).max(20).optional(),
  fillingDate: optionalDate,
  operatorEmployeeId: objectId.optional(),
  remarks: z.string().trim().max(1000).optional(),
  batchStatus: z.enum(BATCH_STATUS_VALUES).optional(),
}).superRefine((body, ctx) => {
  if (body.lines?.length) rejectDuplicateCylinderTypes(body.lines, ctx);
});

const receiptList = listMasterQuery({
  supplierId: objectId.optional(),
  storageTankId: objectId.optional(),
  receiptStatus: z.enum(RECEIPT_STATUS_VALUES).optional(),
  paymentStatus: z.enum(PAYMENT_STATUSES).optional(),
  date: z.coerce.date().optional(),
  startDate: z.coerce.date().optional(),
  endDate: z.coerce.date().optional(),
});

const fillingList = listMasterQuery({
  storageTankId: objectId.optional(),
  cylinderTypeId: objectId.optional(),
  operatorEmployeeId: objectId.optional(),
  batchStatus: z.enum(BATCH_STATUS_VALUES).optional(),
  date: z.coerce.date().optional(),
  startDate: z.coerce.date().optional(),
  endDate: z.coerce.date().optional(),
});

const lpgReceipt = {
  create: z.object({ body: z.object(receiptCreateBody) }),
  update: z.object({
    params: z.object({ id: objectId }),
    body: atLeastOneField(z.object(receiptUpdateBody)),
  }),
  list: receiptList,
  idParam: idParamSchema,
};

const fillingBatch = {
  create: z.object({ body: fillingCreateBody }),
  update: z.object({
    params: z.object({ id: objectId }),
    body: atLeastOneField(fillingUpdateBody),
  }),
  list: fillingList,
  idParam: idParamSchema,
};

const gasLeakCreateBody = z.object({
  leakNumber: optionalCode,
  storageTankId: objectId.optional(),
  leakQuantityKg: positiveKg,
  leakedAt: z.coerce.date(),
  remarks: z.string().trim().max(1000).optional(),
});

const gasLeakUpdateBody = z.object({
  leakNumber: optionalCode,
  storageTankId: objectId.optional(),
  leakQuantityKg: positiveKg.optional(),
  leakedAt: optionalDate,
  remarks: z.string().trim().max(1000).optional(),
});

const gasLeak = {
  create: z.object({ body: gasLeakCreateBody }),
  update: z.object({
    params: z.object({ id: objectId }),
    body: atLeastOneField(gasLeakUpdateBody),
  }),
  list: listMasterQuery({
    storageTankId: objectId.optional(),
    date: z.coerce.date().optional(),
    startDate: z.coerce.date().optional(),
    endDate: z.coerce.date().optional(),
  }),
  idParam: idParamSchema,
};

const gasReserveCreateBody = z.object({
  reserveNumber: optionalCode,
  storageTankId: objectId.optional(),
  reserveQuantityKg: positiveKg,
  reservedAt: z.coerce.date(),
  remarks: z.string().trim().max(1000).optional(),
});

const gasReserveUpdateBody = z.object({
  reserveNumber: optionalCode,
  storageTankId: objectId.optional(),
  reserveQuantityKg: positiveKg.optional(),
  reservedAt: optionalDate,
  remarks: z.string().trim().max(1000).optional(),
});

const gasReserve = {
  create: z.object({ body: gasReserveCreateBody }),
  update: z.object({
    params: z.object({ id: objectId }),
    body: atLeastOneField(gasReserveUpdateBody),
  }),
  list: listMasterQuery({
    storageTankId: objectId.optional(),
    date: z.coerce.date().optional(),
    startDate: z.coerce.date().optional(),
    endDate: z.coerce.date().optional(),
  }),
  idParam: idParamSchema,
};

module.exports = { lpgReceipt, fillingBatch, gasLeak, gasReserve };
