const mongoose = require("mongoose");

const attachmentSchema = new mongoose.Schema({
    filename: String,
    originalName: String,
    mimeType: String,
    size: Number
}, { _id: false });

const reactionSchema = new mongoose.Schema({
    username: String,
    emoji: String,
    kind: { type: String, enum: ["emoji", "sticker"] }
}, { _id: false });

const messageSchema = new mongoose.Schema({
    username: { type: String, required: true },   // sender
    receiver: { type: String, required: true },
    message: { type: String, default: "", maxlength: 5000 },
    attachment: { type: attachmentSchema, default: undefined },
    reactions: { type: [reactionSchema], default: [] },
    deletedFor: { type: [String], default: [] },
    deliveredAt: { type: Date, default: null },
    readAt: { type: Date, default: null },
    editedAt: { type: Date, default: null }
}, { timestamps: true });

messageSchema.index({ username: 1, receiver: 1, createdAt: 1 });
messageSchema.index({ receiver: 1, readAt: 1 });

module.exports = mongoose.model("Message", messageSchema);
