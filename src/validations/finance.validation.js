const { z } = require('zod');
const {
  objectId,
  code,
  nonNegative,
  idParamSchema,
  listMasterQuery,
  atLeastOneField,
} = require('./common.validation');
const {
  PAYMENT_TYPES,
  PAYMENT_METHODS,
  PAYMENT_DIRECTION_VALUES,
  PAYMENT_VOUCHER_STATUS_VALUES,
  EXPENSE_STATUS_VALUES,
  SALE_STATUSES,
  SALE_TYPE_VALUES,
  PAYMENT_STATUSES,
  RETURN_REASON_VALUES,
} = require('../constants/masters');

const paymentTermDays = z.coerce.number().int().min(0);

const allOr = (schema) =>
  z.preprocess((value) => {
    if (value === undefined || value === null || value === '') return undefined;
    if (typeof value === 'string' && value.toLowerCase() === 'all') return undefined;
    return value;
  }, schema.optional());

const optionalDate = z.coerce.date().optional();
const optionalCode = code.optional();
const positiveAmount = z.coerce.number().gt(0);
const positiveQty = z.coerce.number().gt(0);

const optionalAccountId = z.preprocess((value) => {
  if (value === undefined || value === null || value === '') return undefined;
  if (typeof value === 'object' && value._id) return String(value._id);
  return value;
}, objectId.optional());

const saleLine = z.object({
  inventoryItemId: objectId,
  itemDescription: z.string().trim().max(160).optional(),
  quantity: positiveQty,
  unitPriceAmount: nonNegative.optional(),
  discountAmount: nonNegative.optional(),
});

const optionalPaymentMethod = z.preprocess((value) => {
  if (value === undefined || value === null || value === '') return undefined;
  return value;
}, z.enum(PAYMENT_METHODS).optional());

const salePayment = z.object({
  accountId: optionalAccountId,
  paymentAmount: nonNegative.optional(),
  paymentMethod: optionalPaymentMethod,
  referenceNumber: z.string().trim().max(80).optional(),
});

const saleReceiptLine = z.object({
  accountId: optionalAccountId,
  paymentMethod: optionalPaymentMethod,
  amount: nonNegative.optional(),
  paymentAmount: nonNegative.optional(),
  referenceNumber: z.string().trim().max(80).optional(),
}).superRefine((line, ctx) => {
  const amount = Number(line.amount ?? line.paymentAmount ?? 0);
  if (!(amount > 0)) return;
  if (!line.accountId) {
    ctx.addIssue({
      code: 'custom',
      path: ['accountId'],
      message: 'accountId is required when amount is greater than 0',
    });
  }
  if (!line.paymentMethod) {
    ctx.addIssue({
      code: 'custom',
      path: ['paymentMethod'],
      message: 'paymentMethod is required when amount is greater than 0',
    });
  }
});

const saleAccountFields = {
  accountId: optionalAccountId,
  paymentAccountId: optionalAccountId,
  paidFromAccountId: optionalAccountId,
};

const salePaymentMetaFields = {
  paymentMethod: optionalPaymentMethod,
  referenceNumber: z.string().trim().max(80).optional(),
};

const sale = {
  create: z.object({
    body: z.object({
      invoiceNumber: optionalCode,
      saleNumber: optionalCode,
      customerId: objectId,
      invoiceDate: z.coerce.date(),
      paymentTermDays: paymentTermDays.optional(),
      lineItems: z.array(saleLine).min(1),
      tradeDiscountAmount: nonNegative.optional(),
      amountPaid: nonNegative.optional(),
      applyCustomerCredit: z.boolean().optional(),
      applyCustomerCreditAmount: nonNegative.optional(),
      ...saleAccountFields,
      ...salePaymentMetaFields,
      remarks: z.string().trim().max(500).optional(),
      internalRemarks: z.string().trim().max(500).optional(),
      saveAsDraft: z.boolean().optional(),
      payment: salePayment.optional(),
      payments: z.array(saleReceiptLine).optional(),
    }),
  }),
  update: z.object({
    params: z.object({ id: objectId }),
    body: atLeastOneField(
      z.object({
        customerId: objectId.optional(),
        invoiceDate: optionalDate,
        paymentTermDays: paymentTermDays.optional(),
        lineItems: z.array(saleLine).min(1).optional(),
        tradeDiscountAmount: nonNegative.optional(),
        amountPaid: nonNegative.optional(),
        applyCustomerCredit: z.boolean().optional(),
        applyCustomerCreditAmount: nonNegative.optional(),
        ...saleAccountFields,
        ...salePaymentMetaFields,
        remarks: z.string().trim().max(500).optional(),
        internalRemarks: z.string().trim().max(500).optional(),
        saveAsDraft: z.boolean().optional(),
        saleStatus: z.enum(['cancelled', 'confirmed']).optional(),
        payment: salePayment.optional(),
      })
    ),
  }),
  list: listMasterQuery({
    customerId: objectId.optional(),
    paymentStatus: allOr(z.enum(PAYMENT_STATUSES)),
    saleStatus: allOr(z.enum(SALE_STATUSES)),
    saleType: allOr(z.enum(SALE_TYPE_VALUES)),
    type: allOr(z.enum(SALE_TYPE_VALUES)),
    startDate: z.coerce.date().optional(),
    endDate: z.coerce.date().optional(),
    fromDate: z.coerce.date().optional(),
    toDate: z.coerce.date().optional(),
  }),
  idParam: idParamSchema,
};

const salesReturn = {
  create: z.object({
    body: z.object({
      returnNumber: optionalCode,
      originalSaleId: objectId.optional(),
      originalInvoiceNumber: z.string().trim().min(1).max(40).optional(),
      customerId: objectId.optional(),
      returnDate: z.coerce.date(),
      returnReason: z.enum(RETURN_REASON_VALUES),
      inspectionNotes: z.string().trim().max(1000).optional(),
      returnItems: z.array(
        z.object({
          inventoryItemId: objectId,
          quantity: positiveQty,
          unitPriceAmount: nonNegative.optional(),
        })
      ).min(1),
      refundNow: z.boolean().optional(),
      refundAmount: nonNegative.optional(),
      accountId: optionalAccountId,
      paymentAccountId: optionalAccountId,
      paidFromAccountId: optionalAccountId,
      paymentMethod: z.enum(PAYMENT_METHODS).optional(),
      referenceNumber: z.string().trim().max(80).optional(),
      payment: z.object({
        accountId: optionalAccountId,
        paymentAmount: nonNegative.optional(),
        paymentMethod: z.enum(PAYMENT_METHODS).optional(),
        referenceNumber: z.string().trim().max(80).optional(),
      }).optional(),
    }).superRefine((data, ctx) => {
      if (!data.originalSaleId && !data.originalInvoiceNumber) {
        ctx.addIssue({
          code: 'custom',
          message: 'originalSaleId or originalInvoiceNumber is required',
          path: ['originalInvoiceNumber'],
        });
      }
      const wantsRefund = data.refundNow === true
        || (data.refundAmount !== undefined && data.refundAmount > 0)
        || (data.payment?.paymentAmount !== undefined && data.payment.paymentAmount > 0);
      if (wantsRefund) {
        const accountId = data.accountId || data.paymentAccountId || data.paidFromAccountId || data.payment?.accountId;
        if (!accountId) {
          ctx.addIssue({
            code: 'custom',
            message: 'accountId is required when refunding on return',
            path: ['accountId'],
          });
        }
      }
    }),
  }),
  list: listMasterQuery({
    customerId: objectId.optional(),
    originalSaleId: objectId.optional(),
    startDate: z.coerce.date().optional(),
    endDate: z.coerce.date().optional(),
  }),
  idParam: idParamSchema,
};

const paymentAllocation = z.object({
  saleId: objectId.optional(),
  lpgReceiptId: objectId.optional(),
  amountApplied: positiveAmount,
}).superRefine((data, ctx) => {
  if (!data.saleId && !data.lpgReceiptId) {
    ctx.addIssue({ code: 'custom', message: 'saleId or lpgReceiptId is required', path: ['saleId'] });
  }
});

const payment = {
  create: z.object({
    body: z.object({
      paymentNumber: optionalCode,
      paymentType: z.enum(PAYMENT_TYPES).optional(),
      direction: z.enum(PAYMENT_DIRECTION_VALUES).optional(),
      customerId: objectId.optional(),
      supplierId: objectId.optional(),
      saleId: objectId.optional(),
      lpgReceiptId: objectId.optional(),
      accountId: objectId.optional(),
      paymentAmount: positiveAmount.optional(),
      paymentMethod: z.enum(PAYMENT_METHODS).optional(),
      paymentDate: z.coerce.date(),
      referenceNumber: z.string().trim().max(80).optional(),
      remarks: z.string().trim().max(500).optional(),
      allocations: z.array(paymentAllocation).optional(),
      payments: z.array(z.object({
        accountId: objectId,
        paymentMethod: z.enum(PAYMENT_METHODS),
        amount: positiveAmount,
        referenceNumber: z.string().trim().max(80).optional(),
      })).optional(),
      saveAsDraft: z.boolean().optional(),
    }).superRefine((data, ctx) => {
      const lines = Array.isArray(data.payments) ? data.payments : [];
      if (!lines.length) {
        if (!data.accountId) {
          ctx.addIssue({ code: 'custom', message: 'accountId is required', path: ['accountId'] });
        }
        if (!data.paymentAmount) {
          ctx.addIssue({ code: 'custom', message: 'paymentAmount is required', path: ['paymentAmount'] });
        }
        if (!data.paymentMethod) {
          ctx.addIssue({ code: 'custom', message: 'paymentMethod is required', path: ['paymentMethod'] });
        }
      }
      const paymentType = data.paymentType || data.direction;
      if (!paymentType) {
        ctx.addIssue({ code: 'custom', message: 'paymentType or direction is required', path: ['paymentType'] });
        return;
      }
      if (paymentType === 'receive' || paymentType === 'refund') {
        if (!data.customerId && !data.saleId && !(data.allocations && data.allocations.length)) {
          ctx.addIssue({ code: 'custom', message: 'customerId or saleId is required for this paymentType' });
        }
        if (data.supplierId) {
          ctx.addIssue({ code: 'custom', message: 'supplierId is not allowed for receive/refund' });
        }
      }
      if (paymentType === 'pay') {
        if (!data.supplierId && !data.lpgReceiptId && !(data.allocations && data.allocations.length)) {
          ctx.addIssue({ code: 'custom', message: 'supplierId or lpgReceiptId is required when paymentType is pay' });
        }
        if (data.customerId) {
          ctx.addIssue({ code: 'custom', message: 'customerId is not allowed for supplier payments' });
        }
      }
    }),
  }),
  update: z.object({
    params: z.object({ id: objectId }),
    body: atLeastOneField(
      z.object({
        paymentDate: optionalDate,
        paymentMethod: z.enum(PAYMENT_METHODS).optional(),
        accountId: objectId.optional(),
        paymentAmount: positiveAmount.optional(),
        referenceNumber: z.string().trim().max(80).optional(),
        remarks: z.string().trim().max(500).optional(),
        allocations: z.array(paymentAllocation).optional(),
        customerId: objectId.optional(),
        supplierId: objectId.optional(),
        saleId: objectId.optional(),
        lpgReceiptId: objectId.optional(),
        paymentStatus: z.enum(PAYMENT_VOUCHER_STATUS_VALUES).optional(),
        saveAsDraft: z.boolean().optional(),
      })
    ),
  }),
  list: listMasterQuery({
    customerId: objectId.optional(),
    supplierId: objectId.optional(),
    saleId: objectId.optional(),
    lpgReceiptId: objectId.optional(),
    accountId: objectId.optional(),
    paymentType: z.enum(PAYMENT_TYPES).optional(),
    direction: z.enum(PAYMENT_DIRECTION_VALUES).optional(),
    paymentStatus: z.enum(PAYMENT_VOUCHER_STATUS_VALUES).optional(),
    status: z.enum(PAYMENT_VOUCHER_STATUS_VALUES).optional(),
    startDate: z.coerce.date().optional(),
    endDate: z.coerce.date().optional(),
  }),
  idParam: idParamSchema,
};

const expense = {
  create: z.object({
    body: z.object({
      expenseNumber: optionalCode,
      expenseCategoryId: objectId,
      paidFromAccountId: optionalAccountId,
      accountId: optionalAccountId,
      paymentAccountId: optionalAccountId,
      expenseAmount: positiveAmount,
      expenseDescription: z.string().trim().min(2).max(1000),
      expenseDate: z.coerce.date(),
      vendorPayeeName: z.string().trim().max(160).optional(),
      paymentMethod: z.enum(PAYMENT_METHODS).optional(),
      referenceNumber: z.string().trim().max(80).optional(),
      paymentDate: optionalDate,
      remarks: z.string().trim().max(1000).optional(),
      expenseStatus: z.enum(EXPENSE_STATUS_VALUES).optional(),
      isApproved: z.boolean().optional(),
    }),
  }),
  update: z.object({
    params: z.object({ id: objectId }),
    body: atLeastOneField(
      z.object({
        expenseCategoryId: objectId.optional(),
        paidFromAccountId: optionalAccountId,
        accountId: optionalAccountId,
        paymentAccountId: optionalAccountId,
        expenseAmount: positiveAmount.optional(),
        expenseDescription: z.string().trim().min(2).max(1000).optional(),
        expenseDate: optionalDate,
        vendorPayeeName: z.string().trim().max(160).optional(),
        paymentMethod: z.enum(PAYMENT_METHODS).optional(),
        referenceNumber: z.string().trim().max(80).optional(),
        paymentDate: optionalDate,
        remarks: z.string().trim().max(1000).optional(),
        expenseStatus: z.enum(EXPENSE_STATUS_VALUES).optional(),
        isApproved: z.boolean().optional(),
      })
    ),
  }),
  list: listMasterQuery({
    expenseCategoryId: objectId.optional(),
    paidFromAccountId: objectId.optional(),
    accountId: objectId.optional(),
    expenseStatus: z.enum(EXPENSE_STATUS_VALUES).optional(),
    status: z.enum(EXPENSE_STATUS_VALUES).optional(),
    paymentMethod: z.enum(PAYMENT_METHODS).optional(),
    startDate: z.coerce.date().optional(),
    endDate: z.coerce.date().optional(),
  }),
  idParam: idParamSchema,
};

module.exports = { sale, salesReturn, payment, expense };
