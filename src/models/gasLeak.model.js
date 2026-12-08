const mongoose = require('mongoose');

const gasLeakSchema = new mongoose.Schema(
  {
    leakNumber: {
      type: String,
      required: [true, 'leakNumber is required'],
      unique: true,
      trim: true,
    },
    clientOperationId: {
      type: String,
      trim: true,
      unique: true,
      sparse: true,
    },
    storageTankId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'StorageTank',
      required: [true, 'storageTankId is required'],
    },
    leakQuantityKg: {
      type: Number,
      required: [true, 'leakQuantityKg is required'],
      min: [0.01, 'leakQuantityKg must be greater than 0'],
    },
    costPerKg: {
      type: Number,
      min: [0, 'costPerKg cannot be negative'],
      default: 0,
    },
    lossAmount: {
      type: Number,
      min: [0, 'lossAmount cannot be negative'],
      default: 0,
    },
    leakedAt: {
      type: Date,
      required: [true, 'leakedAt is required'],
    },
    remarks: { type: String, trim: true, default: '' },
    recordedByUserId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'User',
      required: [true, 'recordedByUserId is required'],
    },
  },
  { timestamps: true }
);

gasLeakSchema.index({ leakedAt: -1 });
gasLeakSchema.index({ storageTankId: 1, leakedAt: -1 });

module.exports = mongoose.model('GasLeak', gasLeakSchema);
