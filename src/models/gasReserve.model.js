const mongoose = require('mongoose');

const gasReserveSchema = new mongoose.Schema(
  {
    reserveNumber: {
      type: String,
      required: [true, 'reserveNumber is required'],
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
    reserveQuantityKg: {
      type: Number,
      required: [true, 'reserveQuantityKg is required'],
      min: [0.01, 'reserveQuantityKg must be greater than 0'],
    },
    costPerKg: {
      type: Number,
      min: [0, 'costPerKg cannot be negative'],
      default: 0,
    },
    valueAmount: {
      type: Number,
      min: [0, 'valueAmount cannot be negative'],
      default: 0,
    },
    reservedAt: {
      type: Date,
      required: [true, 'reservedAt is required'],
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

gasReserveSchema.index({ reservedAt: -1 });
gasReserveSchema.index({ storageTankId: 1, reservedAt: -1 });

module.exports = mongoose.model('GasReserve', gasReserveSchema);
