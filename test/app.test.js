// End-to-end test. Needs MongoDB running; uses its own "realtime_chat_test" database.
const { spawn } = require("child_process");
const path = require("path");
const mongoose = require("mongoose");
const { io } = require("socket.io-client");

const PORT = 3999;
const BASE = `http://localhost:${PORT}`;
const URI = process.env.TEST_MONGODB_URI || "mongodb://127.0.0.1:27017/realtime_chat_test";
let server;
const tokens = {}, sockets = {};

const call = async (url, { user, json, ...options } = {}) => {
    const headers = {};
    if (user) headers.Authorization = "Bearer " + tokens[user];
    if (json) { headers["Content-Type"] = "application/json"; options.body = JSON.stringify(json); }
    return fetch(BASE + url, { ...options, headers });
};
const next = (user, event) => new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("No " + event)), 3000);
    sockets[user].once(event, (data) => { clearTimeout(timer); resolve(data); });
});
const connect = async (user) => {
    sockets[user] = io(BASE, { auth: { token: tokens[user] } });
    const history = next(user, "chatHistory");
    sockets[user].emit("joinChat");
    return history;
};

beforeAll(async () => {
    server = spawn(process.execPath, [...(process.env.TEST_PRELOAD ? ["-r", process.env.TEST_PRELOAD] : []), "server.js"], {
        cwd: path.join(__dirname, ".."),
        env: { ...process.env, PORT, MONGODB_URI: URI, JWT_SECRET: "test-secret" }
    });
    await new Promise((resolve, reject) => {
        server.stdout.on("data", (d) => String(d).includes("Server running") && resolve());
        server.stderr.on("data", (d) => process.stderr.write(d));
        server.on("exit", () => reject(new Error("Server did not start")));
    });
    if (!process.env.TEST_PRELOAD) {
        await mongoose.connect(URI);
        await mongoose.connection.dropDatabase();
    }
    for (const name of ["alice", "bob", "carol"]) {
        const body = { username: name, password: "secret123" };
        expect((await call("/api/register", { method: "POST", json: body })).status).toBe(201);
        tokens[name] = (await (await call("/api/login", { method: "POST", json: body })).json()).token;
    }
}, 30000);

afterAll(async () => {
    Object.values(sockets).forEach((s) => s.close());
    server?.kill();
    await mongoose.disconnect();
});

describe("instant messenger", () => {
    let textId, fileId;

    it("rejects bad credentials and duplicates", async () => {
        const post = (url, json) => call(url, { method: "POST", json });
        expect((await post("/api/login", { username: "alice", password: "wrong" })).status).toBe(401);
        expect((await post("/api/login", { username: { $ne: null }, password: "x" })).status).toBe(400);
        expect((await post("/api/register", { username: "alice", password: "secret123" })).status).toBe(400);
    });

    it("sends messages only to the two participants", async () => {
        await connect("alice");
        await connect("carol");
        const got = next("alice", "privateMessage");
        sockets.alice.emit("chatMessage", { receiver: "bob", message: "hi bob" });
        textId = (await got)._id;
        const history = await connect("bob");
        expect(history.map((m) => m.message)).toEqual(["hi bob"]);
        const carolHistory = next("carol", "privateChatHistory");
        sockets.carol.emit("loadPrivateChat", { receiver: { $ne: null } });
        expect((await carolHistory).messages).toEqual([]);
    });

    it("shows typing and read receipts", async () => {
        const typing = next("bob", "typing");
        sockets.alice.emit("typing", { receiver: "bob", typing: true });
        expect((await typing).username).toBe("alice");
        const status = next("alice", "messageStatus");
        sockets.bob.emit("markConversationRead", { sender: "alice" });
        expect((await status).readAt).toBeTruthy();
    });

    it("edits and reacts, with permission checks", async () => {
        const patch = (user) => call(`/api/messages/${textId}`, { method: "PATCH", user, json: { message: "hello bob" } });
        expect((await patch("bob")).status).toBe(404);
        expect((await patch("alice")).status).toBe(200);
        const react = (user) => call(`/api/messages/${textId}/reactions`, { method: "POST", user, json: { emoji: "👍", kind: "emoji" } });
        expect((await (await react("bob")).json()).reactions).toHaveLength(1);
        expect((await (await react("bob")).json()).reactions).toHaveLength(0);
        expect((await react("carol")).status).toBe(404);
    });

    it("sends files that only participants can open", async () => {
        const form = new FormData();
        form.append("receiver", "bob");
        form.append("file", new Blob(["file body"]), "notes.txt");
        const res = await call("/api/messages/attachments", { method: "POST", user: "alice", body: form });
        expect(res.status).toBe(201);
        fileId = (await res.json()).messageId;
        const download = await call(`/api/messages/${fileId}/attachment`, { user: "bob" });
        expect(await download.text()).toBe("file body");
        expect((await call(`/api/messages/${fileId}/attachment`, { user: "carol" })).status).toBe(404);
    });

    it("deletes for me, for everyone, and whole chats", async () => {
        const del = (id, scope, user) => call(`/api/messages/${id}?scope=${scope}`, { method: "DELETE", user });
        expect((await del(fileId, "everyone", "bob")).status).toBe(403);
        expect((await del(fileId, "everyone", "alice")).status).toBe(200);
        expect((await del(textId, "me", "bob")).status).toBe(200);
        expect((await call("/api/chats/bob", { method: "DELETE", user: "alice" })).status).toBe(200);
        const history = next("alice", "privateChatHistory");
        sockets.alice.emit("loadPrivateChat", { receiver: "bob" });
        expect((await history).messages).toEqual([]);
    });
});
