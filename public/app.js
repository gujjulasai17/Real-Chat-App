"use strict";
const $ = (id) => document.getElementById(id);
const EMOJIS = ["👍", "❤️", "😂", "😮", "😢", "🎉"];
const STICKERS = ["🐱", "🐼", "🦊", "✨", "🥳"];
const DEFAULT_PIC = "/images/default-avatar.png";

// sessionStorage keeps each tab separate, so two users can be tested side by side.
let token = sessionStorage.getItem("token");
let me = sessionStorage.getItem("username");
let socket, peer = null, users = [], registering = false, typingTimer, amTyping = false;
const messages = new Map();   // id -> message
const typing = new Set();     // users currently typing to me
const mediaCache = new Map(); // id -> object URL

// Always build DOM nodes with textContent, never innerHTML, to prevent XSS.
function el(tag, props = {}, ...children) {
  const node = Object.assign(document.createElement(tag), props);
  node.append(...children.filter(Boolean));
  return node;
}

function toast(text) {
  $("toast").textContent = text;
  $("toast").hidden = false;
  clearTimeout(toast.timer);
  toast.timer = setTimeout(() => ($("toast").hidden = true), 3500);
}

async function api(url, options = {}) {
  const headers = { ...options.headers };
  if (token) headers.Authorization = "Bearer " + token;
  if (options.json) {
    headers["Content-Type"] = "application/json";
    options.body = JSON.stringify(options.json);
  }
  const res = await fetch(url, { ...options, headers });
  if (res.status === 403 && token && /token/i.test((await res.clone().json()).message)) logout();
  if (!res.ok) {
    const data = await res.json().catch(() => ({}));
    throw new Error(data.message || "Request failed");
  }
  return res;
}

const run = (promise) => promise.catch((error) => toast(error.message));

// ---------- Auth ----------
$("authToggle").onclick = () => {
  registering = !registering;
  $("authSubtitle").textContent = registering ? "Create your account" : "Log in to your account";
  $("authSubmit").textContent = registering ? "Sign up" : "Log in";
  $("authToggle").textContent = registering ? "Have an account? Log in" : "New here? Create an account";
  $("picField").hidden = !registering;
  $("authError").textContent = "";
};

$("authForm").onsubmit = async (event) => {
  event.preventDefault();
  $("authError").textContent = "";
  const username = $("username").value.trim();
  const password = $("password").value;
  try {
    if (registering) {
      const form = new FormData();
      form.append("username", username);
      form.append("password", password);
      if ($("regPic").files[0]) form.append("profilePic", $("regPic").files[0]);
      await api("/api/register", { method: "POST", body: form });
    }
    const data = await (await api("/api/login", { method: "POST", json: { username, password } })).json();
    sessionStorage.setItem("token", data.token);
    sessionStorage.setItem("username", data.username);
    token = data.token;
    me = data.username;
    start();
  } catch (error) {
    $("authError").textContent = error.message;
  }
};

function logout() {
  sessionStorage.clear();
  location.reload();
}
$("logout").onclick = logout;

// ---------- Socket ----------
function start() {
  $("auth").hidden = true;
  $("app").hidden = false;
  $("myName").textContent = me;
  socket = io({ auth: { token } });

  socket.on("connect", () => {
    socket.emit("joinChat");
    if (peer) socket.emit("loadPrivateChat", { receiver: peer });
  });
  socket.on("connect_error", (error) => {
    if (/token/i.test(error.message)) logout();
  });
  socket.on("userList", (list) => { users = list; renderUsers(); renderHeader(); });
  socket.on("userStatus", ({ username, online }) => {
    const user = users.find((u) => u.username === username);
    if (user) user.online = online;
    if (!online) typing.delete(username);
    renderUsers();
    renderHeader();
  });
  socket.on("chatHistory", (list) => {
    messages.clear();
    list.forEach((m) => messages.set(m._id, m));
    if (peer) socket.emit("loadPrivateChat", { receiver: peer });
    renderUsers();
  });
  socket.on("privateChatHistory", ({ receiver, messages: list }) => {
    list.forEach((m) => messages.set(m._id, m));
    if (receiver === peer) { renderMessages(true); markRead(); }
    renderUsers();
  });
  socket.on("privateMessage", (m) => {
    messages.set(m._id, m);
    if (m.receiver === me) socket.emit("messageReceived", { messageId: m._id });
    if (otherOf(m) === peer) { renderMessages(true); markRead(); }
    else if (m.receiver === me) toast("New message from " + m.username);
    renderUsers();
  });
  socket.on("messageStatus", ({ messageIds, deliveredAt, readAt }) => {
    for (const id of messageIds) {
      const m = messages.get(id);
      if (!m) continue;
      m.deliveredAt = deliveredAt || m.deliveredAt;
      m.readAt = readAt || m.readAt;
    }
    renderMessages();
    renderUsers();
  });
  socket.on("messageUpdated", ({ messageId, message, editedAt }) => update(messageId, { message, editedAt }));
  socket.on("messageReactions", ({ messageId, reactions }) => update(messageId, { reactions }));
  socket.on("messageDeleted", ({ messageId }) => {
    forget(messageId);
    renderMessages();
    renderUsers();
  });
  socket.on("chatDeleted", ({ targetUsername }) => {
    for (const [id, m] of messages) if (otherOf(m) === targetUsername) forget(id);
    renderMessages();
    renderUsers();
  });
  socket.on("typing", ({ username, typing: isTyping }) => {
    isTyping ? typing.add(username) : typing.delete(username);
    renderHeader();
    renderUsers();
  });
}

const otherOf = (m) => (m.username === me ? m.receiver : m.username);

function update(id, changes) {
  const m = messages.get(id);
  if (!m) return;
  Object.assign(m, changes);
  renderMessages();
  renderUsers();
}

function forget(id) {
  if (mediaCache.has(id)) URL.revokeObjectURL(mediaCache.get(id));
  mediaCache.delete(id);
  messages.delete(id);
}

function markRead() {
  if (!peer || document.hidden) return;
  const unread = [...messages.values()].some((m) => m.username === peer && m.receiver === me && !m.readAt);
  if (unread) socket.emit("markConversationRead", { sender: peer });
}
document.addEventListener("visibilitychange", () => socket && markRead());

// ---------- Contacts ----------
function renderUsers() {
  const mine = users.find((u) => u.username === me);
  if (mine) $("myPic").src = mine.profilePic || DEFAULT_PIC;

  const last = new Map(), unread = new Map();
  for (const m of [...messages.values()].sort((a, b) => a.createdAt.localeCompare(b.createdAt))) {
    last.set(otherOf(m), m);
    if (m.receiver === me && !m.readAt) unread.set(m.username, (unread.get(m.username) || 0) + 1);
  }

  const query = $("search").value.trim().toLowerCase();
  const list = users
    .filter((u) => u.username !== me && u.username.toLowerCase().includes(query))
    .sort((a, b) =>
      (last.get(b.username)?.createdAt || "").localeCompare(last.get(a.username)?.createdAt || "") ||
      a.username.localeCompare(b.username));

  $("users").replaceChildren(...list.map((u) => {
    const m = last.get(u.username);
    const preview = typing.has(u.username) ? "typing…"
      : m ? (m.username === me ? "You: " : "") + (m.message || "📎 " + m.attachment?.originalName)
      : u.online ? "Online" : "Offline";
    const button = el("button", { type: "button", className: u.username === peer ? "active" : "", onclick: () => openChat(u.username) },
      el("span", { className: "avatarWrap" + (u.online ? " online" : "") },
        el("img", { src: u.profilePic || DEFAULT_PIC, alt: "" })),
      el("span", { className: "who" }, el("strong", { textContent: u.username }), el("small", { textContent: preview })),
      unread.get(u.username) && el("span", { className: "badge", textContent: unread.get(u.username) }));
    return el("li", {}, button);
  }));
}
$("search").oninput = renderUsers;

function renderHeader() {
  const user = users.find((u) => u.username === peer);
  if (!user) return;
  $("peerName").textContent = user.username;
  $("peerPic").src = user.profilePic || DEFAULT_PIC;
  $("peerStatus").textContent = typing.has(peer) ? "typing…" : user.online ? "Online" : "Offline";
}

function openChat(username) {
  stopTyping();
  if (username !== peer) { $("text").value = ""; clearFile(); }
  peer = username;
  $("empty").hidden = true;
  $("conversation").hidden = false;
  $("app").classList.add("chatting");
  renderHeader();
  renderUsers();
  renderMessages(true);
  socket.emit("loadPrivateChat", { receiver: peer });
}

$("back").onclick = () => {
  stopTyping();
  peer = null;
  $("app").classList.remove("chatting");
  $("conversation").hidden = true;
  $("empty").hidden = false;
  renderUsers();
};

// ---------- Messages ----------
function renderMessages(scroll) {
  if (!peer) return;
  const box = $("messages");
  const atBottom = box.scrollHeight - box.scrollTop - box.clientHeight < 60;
  const open = new Set([...box.querySelectorAll(".msg.open")].map((n) => n.dataset.id));
  const list = [...messages.values()]
    .filter((m) => otherOf(m) === peer)
    .sort((a, b) => a.createdAt.localeCompare(b.createdAt));
  box.replaceChildren(...list.map((m) => renderMessage(m, open.has(m._id))));
  if (scroll || atBottom) box.scrollTop = box.scrollHeight;
}

function renderMessage(m, open) {
  const mine = m.username === me;
  const item = el("li", { className: "msg" + (mine ? " mine" : "") + (open ? " open" : "") });
  item.dataset.id = m._id;
  if (m.attachment) item.append(renderAttachment(m));
  if (m.message) item.append(el("p", { textContent: m.message }));

  if (m.reactions?.length) {
    item.append(el("div", { className: "reactions" }, ...m.reactions.map((r) =>
      el("button", { type: "button", textContent: r.emoji, title: r.username, onclick: () => react(m._id, r.emoji, r.kind) }))));
  }

  const tick = m.readAt ? "✓✓" : m.deliveredAt ? "✓✓" : "✓";
  item.append(el("div", { className: "meta" },
    m.editedAt && el("span", { textContent: "edited" }),
    el("span", { textContent: new Date(m.createdAt).toLocaleString([], { day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" }) }),
    mine && el("span", { className: m.readAt ? "read" : "", textContent: tick, title: m.readAt ? "Read" : m.deliveredAt ? "Delivered" : "Sent" }),
    el("button", { type: "button", className: "more", textContent: "⋯", ariaLabel: "Message options", onclick: () => item.classList.toggle("open") })));

  const action = (label, onclick) => el("button", { type: "button", textContent: label, onclick });
  item.append(el("div", { className: "actions" },
    ...EMOJIS.map((e) => action(e, () => react(m._id, e, "emoji"))),
    ...STICKERS.map((s) => action(s, () => react(m._id, s, "sticker"))),
    mine && m.message && action("Edit", () => editMessage(m)),
    action("Delete for me", () => deleteMessage(m._id, "me")),
    mine && action("Delete for everyone", () => deleteMessage(m._id, "everyone"))));
  return item;
}

async function fetchAttachment(id, inline) {
  const res = await api(`/api/messages/${id}/attachment${inline ? "?inline=1" : ""}`);
  return URL.createObjectURL(await res.blob());
}

function renderAttachment(m) {
  const { originalName, mimeType = "", size } = m.attachment;
  const download = el("button", { type: "button", className: "fileLink",
    textContent: `⬇ ${originalName} (${size < 1048576 ? Math.ceil(size / 1024) + " KB" : (size / 1048576).toFixed(1) + " MB"})`,
    onclick: () => run(fetchAttachment(m._id).then((url) => {
      el("a", { href: url, download: originalName }).click();
      setTimeout(() => URL.revokeObjectURL(url), 10000);
    })) });

  const isImage = /^image\/(jpeg|png|gif|webp)/.test(mimeType);
  const isVideo = /^video\//.test(mimeType);
  if (!isImage && !isVideo) return download;

  const media = isImage ? el("img", { className: "media", alt: originalName }) : el("video", { controls: true });
  media.onloadeddata = media.onload = () => {
    const box = $("messages");
    if (box.scrollHeight - box.scrollTop - box.clientHeight < 340) box.scrollTop = box.scrollHeight;
  };
  if (mediaCache.has(m._id)) media.src = mediaCache.get(m._id);
  else fetchAttachment(m._id, true)
    .then((url) => { mediaCache.set(m._id, url); media.src = url; })
    .catch(() => media.remove());
  return el("div", {}, media, download);
}

const react = (id, emoji, kind) =>
  run(api(`/api/messages/${id}/reactions`, { method: "POST", json: { emoji, kind } }));

function editMessage(m) {
  const text = prompt("Edit message", m.message);
  if (text === null || text.trim() === m.message) return;
  run(api(`/api/messages/${m._id}`, { method: "PATCH", json: { message: text } }));
}

function deleteMessage(id, scope) {
  if (confirm(scope === "everyone" ? "Delete this message for everyone?" : "Delete this message for you?")) {
    run(api(`/api/messages/${id}?scope=${scope}`, { method: "DELETE" }));
  }
}

$("deleteChat").onclick = () => {
  if (confirm(`Delete your copy of the chat with ${peer}?`)) {
    run(api(`/api/chats/${encodeURIComponent(peer)}`, { method: "DELETE" }));
  }
};

// ---------- Composer ----------
function stopTyping() {
  clearTimeout(typingTimer);
  if (amTyping && peer) socket.emit("typing", { receiver: peer, typing: false });
  amTyping = false;
}

$("text").oninput = () => {
  if (!$("text").value) return stopTyping();
  if (!amTyping) socket.emit("typing", { receiver: peer, typing: true });
  amTyping = true;
  clearTimeout(typingTimer);
  typingTimer = setTimeout(stopTyping, 1500);
};

$("text").onkeydown = (event) => {
  if (event.key === "Enter" && !event.shiftKey && !event.isComposing) {
    event.preventDefault();
    $("composer").requestSubmit();
  }
};

function clearFile() {
  $("file").value = "";
  $("fileBar").hidden = true;
}
$("clearFile").onclick = clearFile;
$("file").onchange = () => {
  const file = $("file").files[0];
  if (!file) return clearFile();
  if (file.size > 25 * 1024 * 1024) { clearFile(); return toast("Files must be 25 MB or smaller."); }
  $("fileName").textContent = "📎 " + file.name;
  $("fileBar").hidden = false;
};

$("composer").onsubmit = async (event) => {
  event.preventDefault();
  const text = $("text").value.trim();
  const file = $("file").files[0];
  if (!text && !file) return;
  stopTyping();

  if (!file) {
    if (!socket.connected) return toast("You are offline. Reconnecting…");
    socket.emit("chatMessage", { receiver: peer, message: text }, (result) => result?.error && toast(result.error));
    $("text").value = "";
    return;
  }

  const form = new FormData();
  form.append("receiver", peer);
  form.append("message", text);
  form.append("file", file);
  $("send").disabled = true;
  try {
    await api("/api/messages/attachments", { method: "POST", body: form });
    $("text").value = "";
    clearFile();
  } catch (error) {
    toast(error.message);
  } finally {
    $("send").disabled = false;
  }
};

$("changePic").onchange = async () => {
  const file = $("changePic").files[0];
  if (!file) return;
  const form = new FormData();
  form.append("profilePic", file);
  await run(api("/api/profile-picture", { method: "POST", body: form }).then(() => toast("Profile picture updated")));
  $("changePic").value = "";
};

if (token && me) start();
