const asyncHandler = require('../utils/asyncHandler');
const { send } = require('../utils/apiResponse');
const summaryReportService = require('../services/summaryReport.service');

exports.getSummary = asyncHandler(async (req, res) => {
  const query = req.validated?.query || req.query;
  const data = await summaryReportService.getSummary(query, req.permissionCodes || []);
  send(res, 200, 'Business summary fetched', data);
});

exports.getDrilldown = asyncHandler(async (req, res) => {
  const query = req.validated?.query || req.query;
  const data = await summaryReportService.getDrilldown(query, req.permissionCodes || []);
  send(res, 200, 'Summary transactions fetched', data);
});
