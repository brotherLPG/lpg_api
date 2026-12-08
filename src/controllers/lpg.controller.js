const { createMasterController } = require('./master.controller');
const { receipt, filling, gasLeak, gasReserve } = require('../services/lpg.service');

const receiptController = createMasterController(receipt, {
  singular: 'LPG receipt',
  plural: 'LPG receipts',
});

const fillingController = createMasterController(filling, {
  singular: 'Filling batch',
  plural: 'Filling batches',
});

const gasLeakController = createMasterController(gasLeak, {
  singular: 'Gas leak',
  plural: 'Gas leaks',
});

const gasReserveController = createMasterController(gasReserve, {
  singular: 'Gas reserve',
  plural: 'Gas reserves',
});

module.exports = { receiptController, fillingController, gasLeakController, gasReserveController };
