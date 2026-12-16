require("dotenv").config({ quiet: true });
const bcrypt = require("bcrypt");
const jwt = require("jsonwebtoken");
const express = require("express");
const http = require("http");
const { Server } = require("socket.io");
const mongoose = require("mongoose");
const multer = require("multer");
const path = require("path");
const fs = require("fs");
const { randomUUID } = require("crypto");

const Message = require("./models/Message");
const User = require("./models/User");

const JWT_SECRET = process.env.JWT_SECRET;
const PORT = process.env.PORT || 3000;
const HISTORY_LIMIT = 500;

const profileUploadDirectory = path.join(__dirname, "public", "uploads");
const privateUploadDirectory = path.join(__dirname, "private_uploads");
fs.mkdirSync(profileUploadDirectory, { recursive: true });
fs.mkdirSync(privateUploadDirectory, { recursive: true });

// The extension comes from the MIME type, never from the uploaded file name,
// so nobody can store an .html file in the public folder.
const imageExtensions = {
    "image/jpeg": ".jpg",
    "image/png": ".png",
    "image/webp": ".webp",
    "image/gif": ".gif"
};

const profileUpload = multer({
    storage: multer.diskStorage({
        destination: profileUploadDirectory,
        filename: (req, file, cb) => cb(null, randomUUID() + imageExtensions[file.mimetype])
    }),
    limits: { fileSize: 2 * 1024 * 1024 },
    fileFilter: (req, file, cb) => {
        if (imageExtensions[file.mimetype]) return cb(null, true);
        cb(new Error("Only JPG, PNG, WEBP, and GIF images are allowed"));
    }
});

const attachmentUpload = multer({
    storage: multer.diskStorage({
        destination: privateUploadDirectory,
        filename: (req, file, cb) => cb(null, randomUUID())
    }),
    limits: { fileSize: 25 * 1024 * 1024 },
    defParamCharset: "utf8"
});

const app = express();
const server = http.createServer(app);
const io = new Server(server);

app.use(express.json());
app.use(express.static(path.join(__dirname, "public"), {
    setHeaders: (res) => res.set("X-Content-Type-Options", "nosniff")
}));

// =========================
// HELPERS
// =========================

// Every tab of a user joins the same room, so multiple tabs/devices all work.
const room = (username) => "user:" + username;

function emitToMessageParticipants(message, eventName, payload) {
    io.to([room(message.username), room(message.receiver)]).emit(eventName, payload);
}

async function broadcastUserList() {
    const users = await User.find().select("username profilePic online -_id").lean();
    io.emit("userList", users);
}

function emitStatus(messages, deliveredAt, readAt) {
    const byPair = new Map();
    for (const m of messages) {
        const key = JSON.stringify([m.username, m.receiver]);
        if (!byPair.has(key)) byPair.set(key, { message: m, ids: [] });
        byPair.get(key).ids.push(String(m._id));
    }
    for (const { message, ids } of byPair.values()) {
        emitToMessageParticipants(message, "messageStatus", {
            messageIds: ids, deliveredAt, readAt
        });
    }
}

function verifyToken(token) {
    return jwt.verify(token, JWT_SECRET, { algorithms: ["HS256"] });
}

function authenticateToken(req, res, next) {
    const token = req.headers.authorization?.split(" ")[1];
    if (!token) {
        return res.status(401).json({ message: "Access denied. Token required." });
    }
    try {
        req.user = verifyToken(token);
        next();
    } catch {
        res.status(403).json({ message: "Invalid or expired token." });
    }
}

function uploadHandler(middleware, tooLargeMessage) {
    return (req, res, next) => middleware(req, res, (error) => {
        if (!error) return next();
        const tooLarge = error.code === "LIMIT_FILE_SIZE";
        res.status(tooLarge ? 413 : 400).json({
            message: tooLarge ? tooLargeMessage : error.message || "Unable to upload this file."
        });
    });
}

const handleProfilePictureUpload = uploadHandler(
    profileUpload.single("profilePic"), "Profile pictures must be 2 MB or smaller.");
const handleAttachmentUpload = uploadHandler(
    attachmentUpload.single("file"), "Files must be 25 MB or smaller.");

const removeFile = (filePath) => fs.promises.unlink(filePath).catch((error) => {
    if (error.code !== "ENOENT") console.error("Failed to remove file:", error);
});

// Limits repeated password guessing: 20 attempts per IP per 15 minutes.
const attempts = new Map();
function limitAuth(req, res, next) {
    const now = Date.now();
    let entry = attempts.get(req.ip);
    if (!entry || entry.reset < now) entry = { count: 0, reset: now + 15 * 60 * 1000 };
    attempts.set(req.ip, entry);
    if (++entry.count > Number(process.env.AUTH_LIMIT || 20)) {
        return res.status(429).json({ message: "Too many attempts. Try again later." });
    }
    next();
}

// =========================
// REGISTER / LOGIN
// =========================

app.post("/api/register", limitAuth, handleProfilePictureUpload, async (req, res) => {
    const fail = async (status, message) => {
        if (req.file) await removeFile(req.file.path);
        return res.status(status).json({ message });
    };
    try {
        const { username, password } = req.body || {};
        if (typeof username !== "string" || typeof password !== "string" || !username || !password) {
            return fail(400, "Username and password are required");
        }
        if (!/^[A-Za-z0-9_.-]{3,30}$/.test(username) || username === "." || username === "..") {
            return fail(400, "Username must be 3-30 letters, numbers, _ . or -");
        }
        if (password.length < 6 || password.length > 72) {
            return fail(400, "Password must be 6-72 characters");
        }
        if (await User.findOne({ username })) {
            return fail(400, "Username already exists");
        }
        await User.create({
            username,
            password: await bcrypt.hash(password, 10),
            ...(req.file && { profilePic: "/uploads/" + req.file.filename })
        });
        await broadcastUserList();
        res.status(201).json({ message: "Registration successful" });
    } catch (error) {
        if (error.code === 11000) return fail(400, "Username already exists");
        console.error("Registration error:", error);
        return fail(500, "Server error");
    }
});

app.post("/api/login", limitAuth, async (req, res) => {
    try {
        const { username, password } = req.body || {};
        if (typeof username !== "string" || typeof password !== "string" || !username || !password) {
            return res.status(400).json({ message: "Username and password are required" });
        }
        const user = await User.findOne({ username });
        if (!user || !(await bcrypt.compare(password, user.password))) {
            return res.status(401).json({ message: "Invalid username or password" });
        }
        const token = jwt.sign(
            { userId: user._id, username: user.username }, JWT_SECRET, { expiresIn: "1d" });
        res.json({ message: "Login successful", token, username: user.username });
    } catch (error) {
        console.error("Login error:", error);
        res.status(500).json({ message: "Server error" });
    }
});

// =========================
// PROFILE PICTURE
// =========================

app.post("/api/profile-picture", authenticateToken, handleProfilePictureUpload, async (req, res) => {
    try {
        if (!req.file) return res.status(400).json({ message: "Please select a picture" });
        const user = await User.findById(req.user.userId);
        if (!user) {
            await removeFile(req.file.path);
            return res.status(404).json({ message: "User not found" });
        }
        const previous = user.profilePic;
        user.profilePic = "/uploads/" + req.file.filename;
        await user.save();
        if (previous?.startsWith("/uploads/")) {
            await removeFile(path.join(profileUploadDirectory, path.basename(previous)));
        }
        await broadcastUserList();
        res.json({ message: "Profile picture updated", profilePic: user.profilePic });
    } catch (error) {
        console.error(error);
        res.status(500).json({ message: "Failed to update profile picture" });
    }
});

// =========================
// ATTACHMENTS
// =========================

app.post("/api/messages/attachments", authenticateToken, handleAttachmentUpload, async (req, res) => {
    const fail = async (status, message) => {
        if (req.file) await removeFile(req.file.path);
        return res.status(status).json({ message });
    };
    try {
        if (!req.file) return fail(400, "Please choose a file to send.");
        const sender = await User.findById(req.user.userId);
        if (!sender) return fail(404, "Sender account not found.");
        const receiver = await User.findOne({ username: String(req.body.receiver) });
        if (!receiver) return fail(404, "Recipient not found.");
        if (receiver.username === sender.username) {
            return fail(400, "You cannot send a file to yourself.");
        }
        const caption = typeof req.body.message === "string" ? req.body.message.trim() : "";
        if (caption.length > 5000) return fail(400, "Captions are limited to 5000 characters.");

        const message = await Message.create({
            username: sender.username,
            receiver: receiver.username,
            message: caption,
            attachment: {
                filename: req.file.filename,
                originalName: path.basename(req.file.originalname.replace(/\\/g, "/")),
                mimeType: req.file.mimetype || "application/octet-stream",
                size: req.file.size
            }
        });
        emitToMessageParticipants(message, "privateMessage", message);
        res.status(201).json({ message: "File sent.", messageId: message._id });
    } catch (error) {
        console.error("Attachment message failed:", error);
        return fail(500, "Unable to send this file.");
    }
});

function getInlineAttachmentMimeType(attachment) {
    const supported = new Set([
        "image/jpeg", "image/png", "image/gif", "image/webp",
        "video/mp4", "video/webm", "video/ogg", "video/quicktime", "video/x-m4v"
    ]);
    const mimeType = (attachment.mimeType || "").split(";")[0].trim().toLowerCase();
    if (supported.has(mimeType)) return mimeType;
    const byExtension = {
        ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".png": "image/png",
        ".gif": "image/gif", ".webp": "image/webp", ".mp4": "video/mp4",
        ".m4v": "video/x-m4v", ".webm": "video/webm", ".ogv": "video/ogg",
        ".ogg": "video/ogg", ".mov": "video/quicktime"
    };
    return byExtension[path.extname(attachment.originalName || "").toLowerCase()] || null;
}

app.get("/api/messages/:messageId/attachment", authenticateToken, async (req, res) => {
    try {
        const message = await Message.findOne({
            _id: req.params.messageId,
            deletedFor: { $ne: req.user.username },
            $or: [{ username: req.user.username }, { receiver: req.user.username }]
        });
        if (!message?.attachment) return res.status(404).json({ message: "File not found." });

        const filePath = path.resolve(privateUploadDirectory, message.attachment.filename);
        if (!filePath.startsWith(privateUploadDirectory + path.sep)) {
            return res.status(400).json({ message: "Invalid file reference." });
        }

        const headers = { "X-Content-Type-Options": "nosniff", "Cache-Control": "private, no-store" };
        const onError = (error) => {
            if (error && !res.headersSent) {
                res.status(error.code === "ENOENT" || error.status === 404 ? 404 : 500)
                    .json({ message: "File is no longer available." });
            }
        };

        if (req.query.inline === "1") {
            const mimeType = getInlineAttachmentMimeType(message.attachment);
            if (!mimeType) {
                return res.status(415).json({
                    message: "Inline preview is not supported for this file. Download it instead."
                });
            }
            res.set({ ...headers, "Content-Type": mimeType, "Content-Disposition": "inline" });
            return res.sendFile(filePath, { dotfiles: "allow" }, onError);
        }
        res.download(filePath, message.attachment.originalName, {
            dotfiles: "allow",
            headers: { ...headers, "Content-Type": "application/octet-stream" }
        }, onError);
    } catch (error) {
        console.error("Attachment lookup failed:", error);
        res.status(400).json({ message: "Unable to find this file." });
    }
});

// =========================
// EDIT / REACT / DELETE
// =========================

const allowedMessageEmojis = new Set(["👍", "❤️", "😂", "😮", "😢", "🎉"]);
const allowedMessageStickers = new Set(["🐱", "🐼", "🦊", "✨", "🥳"]);

function requireValidMessageId(req, res, next) {
    if (mongoose.isValidObjectId(req.params.messageId)) return next();
    res.status(400).json({ message: "Invalid message id." });
}

app.patch("/api/messages/:messageId", authenticateToken, requireValidMessageId, async (req, res) => {
    const text = typeof req.body?.message === "string" ? req.body.message.trim() : "";
    if (!text || text.length > 5000) {
        return res.status(400).json({ message: "Messages must contain between 1 and 5000 characters." });
    }
    try {
        const message = await Message.findOneAndUpdate(
            {
                _id: req.params.messageId,
                username: req.user.username,
                deletedFor: { $ne: req.user.username },
                message: { $ne: "" }
            },
            { $set: { message: text, editedAt: new Date() } },
            { returnDocument: "after", runValidators: true }
        );
        if (!message) {
            return res.status(404).json({ message: "Message not found or you cannot edit it." });
        }
        const update = { message: message.message, editedAt: message.editedAt };
        emitToMessageParticipants(message, "messageUpdated", { messageId: String(message._id), ...update });
        res.json(update);
    } catch (error) {
        console.error("Message edit failed:", error);
        res.status(500).json({ message: "Unable to edit this message." });
    }
});

app.post("/api/messages/:messageId/reactions", authenticateToken, requireValidMessageId, async (req, res) => {
    const { emoji, kind } = req.body || {};
    const choices = kind === "sticker" ? allowedMessageStickers
        : kind === "emoji" ? allowedMessageEmojis : null;
    if (!choices?.has(emoji)) {
        return res.status(400).json({ message: "Choose an available emoji or sticker." });
    }
    try {
        const message = await Message.findOne({
            _id: req.params.messageId,
            deletedFor: { $ne: req.user.username },
            $or: [{ username: req.user.username }, { receiver: req.user.username }]
        });
        if (!message) return res.status(404).json({ message: "Message not found." });

        const index = message.reactions.findIndex((r) => r.username === req.user.username);
        const removing = index !== -1 &&
            message.reactions[index].emoji === emoji && message.reactions[index].kind === kind;
        if (index !== -1) message.reactions.splice(index, 1);
        if (!removing) message.reactions.push({ username: req.user.username, emoji, kind });
        await message.save();

        const reactions = message.reactions.map((r) => ({ username: r.username, emoji: r.emoji, kind: r.kind }));
        emitToMessageParticipants(message, "messageReactions", { messageId: String(message._id), reactions });
        res.json({ reactions });
    } catch (error) {
        console.error("Message reaction update failed:", error);
        res.status(500).json({ message: "Unable to update this reaction." });
    }
});

app.delete("/api/messages/:messageId", authenticateToken, requireValidMessageId, async (req, res) => {
    const scope = req.query.scope;
    if (scope !== "me" && scope !== "everyone") {
        return res.status(400).json({ message: "Choose whether to delete this message for you or everyone." });
    }
    try {
        const username = req.user.username;
        const message = await Message.findOne({
            _id: req.params.messageId,
            deletedFor: { $ne: username },
            $or: [{ username }, { receiver: username }]
        });
        if (!message) return res.status(404).json({ message: "Message not found." });
        const messageId = String(message._id);

        if (scope === "me") {
            await Message.updateOne({ _id: message._id }, { $addToSet: { deletedFor: username } });
            io.to(room(username)).emit("messageDeleted", { messageId, scope, username });
            return res.json({ message: "Message deleted for you." });
        }

        if (message.username !== username) {
            return res.status(403).json({ message: "Only the sender can delete a message for everyone." });
        }
        await Message.deleteOne({ _id: message._id });
        if (message.attachment?.filename) {
            await removeFile(path.join(privateUploadDirectory, path.basename(message.attachment.filename)));
        }
        emitToMessageParticipants(message, "messageDeleted", { messageId, scope });
        res.json({ message: "Message deleted for everyone." });
    } catch (error) {
        console.error("Message deletion failed:", error);
        res.status(500).json({ message: "Unable to delete this message." });
    }
});

app.delete("/api/chats/:username", authenticateToken, async (req, res) => {
    const target = req.params.username;
    const current = req.user.username;
    if (target === current) {
        return res.status(400).json({ message: "Choose a valid contact to delete a chat with." });
    }
    try {
        if (!(await User.exists({ username: target }))) {
            return res.status(404).json({ message: "User not found." });
        }
        const result = await Message.updateMany(
            { $or: [{ username: current, receiver: target }, { username: target, receiver: current }] },
            { $addToSet: { deletedFor: current } }
        );
        io.to(room(current)).emit("chatDeleted", { username: current, targetUsername: target, scope: "me" });
        res.json({ message: `Chat with ${target} deleted for you.`, modifiedCount: result.modifiedCount });
    } catch (error) {
        console.error("Chat deletion failed:", error);
        res.status(500).json({ message: "Unable to delete this chat." });
    }
});

// =========================
// SOCKET.IO
// =========================

io.use(async (socket, next) => {
    try {
        socket.user = verifyToken(socket.handshake.auth.token);
        if (!(await User.exists({ _id: socket.user.userId }))) throw new Error("No such user");
        next();
    } catch {
        next(new Error("Invalid or expired token"));
    }
});

io.on("connection", (socket) => {
    const me = socket.user.username;
    socket.join(room(me));

    // Wraps a handler so bad input from a client can never crash the server.
    const on = (event, handler) => socket.on(event, async (data, ack) => {
        const reply = typeof ack === "function" ? ack : () => {};
        try {
            await handler(data || {}, reply);
        } catch (error) {
            console.error(`${event} failed:`, error);
            reply({ error: "Something went wrong." });
        }
    });

    socket.on("joinChat", async () => {
        try {
            await User.updateOne({ username: me }, { online: true });
            io.emit("userStatus", { username: me, online: true });
            await broadcastUserList();

            // Only this user's own conversations.
            const recent = await Message.find({
                deletedFor: { $ne: me },
                $or: [{ username: me }, { receiver: me }]
            }).sort({ createdAt: -1 }).limit(HISTORY_LIMIT);
            socket.emit("chatHistory", recent.reverse());

            // Anything sent while this user was offline is now delivered.
            const pending = await Message.find({ receiver: me, deliveredAt: null });
            if (pending.length) {
                const deliveredAt = new Date();
                await Message.updateMany({ _id: { $in: pending.map((m) => m._id) } }, { deliveredAt });
                emitStatus(pending, deliveredAt);
            }
        } catch (error) {
            console.error("Join chat failed:", error);
        }
    });

    on("chatMessage", async (data, reply) => {
        const text = typeof data.message === "string" ? data.message.trim() : "";
        if (!text || text.length > 5000) return reply({ error: "Messages must contain 1-5000 characters." });
        const receiver = String(data.receiver);
        if (receiver === me || !(await User.exists({ username: receiver }))) {
            return reply({ error: "Recipient not found." });
        }
        const message = await Message.create({ username: me, receiver, message: text });
        emitToMessageParticipants(message, "privateMessage", message);
        reply({ ok: true });
    });

    on("messageReceived", async (data) => {
        if (!mongoose.isValidObjectId(data.messageId)) return;
        const message = await Message.findOne({ _id: data.messageId, receiver: me });
        if (!message) return;
        if (!message.deliveredAt) {
            message.deliveredAt = new Date();
            await message.save();
        }
        emitStatus([message], message.deliveredAt, message.readAt);
    });

    on("markConversationRead", async (data) => {
        const unread = await Message.find({ username: String(data.sender), receiver: me, readAt: null });
        if (!unread.length) return;
        const readAt = new Date();
        await Message.updateMany({ _id: { $in: unread.map((m) => m._id) } }, { deliveredAt: readAt, readAt });
        emitStatus(unread, readAt, readAt);
    });

    on("loadPrivateChat", async (data) => {
        const other = String(data.receiver);
        const messages = await Message.find({
            deletedFor: { $ne: me },
            $or: [{ username: me, receiver: other }, { username: other, receiver: me }]
        }).sort({ createdAt: -1 }).limit(HISTORY_LIMIT);
        socket.emit("privateChatHistory", { receiver: other, messages: messages.reverse() });
    });

    on("typing", async (data) => {
        const receiver = String(data.receiver);
        io.to(room(receiver)).emit("typing", { username: me, receiver, typing: Boolean(data.typing) });
    });

    socket.on("disconnect", async () => {
        try {
            if (io.sockets.adapter.rooms.has(room(me))) return; // another tab is still open
            await User.updateOne({ username: me }, { online: false });
            io.emit("userStatus", { username: me, online: false });
            await broadcastUserList();
        } catch (error) {
            console.error("Disconnect update failed:", error);
        }
    });
});

// =========================
// START
// =========================

async function startServer() {
    if (!process.env.MONGODB_URI) throw new Error("MONGODB_URI is not configured");
    if (!JWT_SECRET) throw new Error("JWT_SECRET is not configured");

    await mongoose.connect(process.env.MONGODB_URI);
    console.log("MongoDB connected");
    await User.updateMany({}, { online: false }); // clear stale status after a restart

    await new Promise((resolve, reject) => {
        server.once("error", reject);
        server.listen(PORT, resolve);
    });
    console.log(`Server running on http://localhost:${PORT}`);
}

startServer().catch(async (error) => {
    console.error(error.code === "EADDRINUSE"
        ? `Port ${PORT} is already in use. Set PORT to a different port.`
        : `Server startup failed: ${error.message}`);
    process.exitCode = 1;
    await mongoose.disconnect();
});
