const { z } = require('zod');

const blankToUndefined = (value) => {
  if (typeof value === 'string' && value.trim() === '') return undefined;
  return value;
};

const summaryQuery = z.object({
  preset: z.preprocess(blankToUndefined, z.enum(['today', 'week', 'month', 'quarter', 'year', 'custom']).optional()),
  from: z.preprocess(blankToUndefined, z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional()),
  to: z.preprocess(blankToUndefined, z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional()),
  month: z.preprocess(blankToUndefined, z.string().regex(/^\d{4}-\d{2}$/).optional()),
  year: z.preprocess(blankToUndefined, z.coerce.number().int().min(2000).max(2100).optional()),
  customerId: z.preprocess(blankToUndefined, z.string().optional()),
  storageTankId: z.preprocess(blankToUndefined, z.string().optional()),
  cylinderTypeId: z.preprocess(blankToUndefined, z.string().optional()),
  branchId: z.preprocess(blankToUndefined, z.string().optional()),
  compare: z.preprocess(blankToUndefined, z.enum(['previous', 'yoy', 'off']).optional()),
  groupBy: z.preprocess(blankToUndefined, z.enum(['auto', 'day', 'week', 'month']).optional()),
});

const summaryQuerySchema = z.object({
  query: summaryQuery,
});

const summaryDrilldownQuerySchema = z.object({
  query: summaryQuery.extend({
    metric: z.enum(['sales', 'profit', 'receipts', 'expenses', 'collections']),
    page: z.coerce.number().int().min(1).optional(),
    limit: z.coerce.number().int().min(1).max(100).optional(),
  }),
});

module.exports = {
  summaryQuerySchema,
  summaryDrilldownQuerySchema,
};
