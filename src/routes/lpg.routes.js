const { createMasterRouter } = require('./master.router');
const { receiptController, fillingController, gasLeakController, gasReserveController } = require('../controllers/lpg.controller');
const { lpgReceipt, fillingBatch, gasLeak, gasReserve } = require('../validations/lpg.validation');

const lpgReceipts = createMasterRouter({
  moduleName: 'lpg-receipts',
  controller: receiptController,
  schemas: lpgReceipt,
  allowDelete: false,
});

const fillingBatches = createMasterRouter({
  moduleName: 'filling-batches',
  controller: fillingController,
  schemas: fillingBatch,
  allowDelete: false,
});

const gasLeaks = createMasterRouter({
  moduleName: 'lpg-receipts',
  controller: gasLeakController,
  schemas: gasLeak,
  allowDelete: false,
});

const gasReserves = createMasterRouter({
  moduleName: 'filling-batches',
  controller: gasReserveController,
  schemas: gasReserve,
  allowDelete: false,
});

module.exports = { lpgReceipts, fillingBatches, gasLeaks, gasReserves };
