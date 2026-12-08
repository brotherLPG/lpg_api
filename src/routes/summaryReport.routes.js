const express = require('express');
const { authenticate } = require('../middlewares/auth');
const authorize = require('../middlewares/authorize');
const validate = require('../middlewares/validate');
const {
  summaryQuerySchema,
  summaryDrilldownQuerySchema,
} = require('../validations/summaryReport.validation');
const summaryReportController = require('../controllers/summaryReport.controller');

const router = express.Router();

router.use(authenticate);

router.get(
  '/summary',
  authorize('reports.read'),
  validate(summaryQuerySchema),
  summaryReportController.getSummary
);

router.get(
  '/summary/transactions',
  authorize('reports.read'),
  validate(summaryDrilldownQuerySchema),
  summaryReportController.getDrilldown
);

module.exports = router;
