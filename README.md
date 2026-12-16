# Instant Messenger

Private real-time chat: Node.js, Express, Socket.IO, MongoDB.

## Run
1. Install Node.js 22+ and start MongoDB.
2. `npm install`
3. Copy `.env.example` to `.env` (or keep your own) and set `JWT_SECRET` to the output of
   `node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"`
4. `npm start`, then open http://localhost:3000. Use two tabs to sign up two users.

## Features
Sign up and log in, profile pictures, contact search, online status, private messages,
typing indicator, sent/delivered/read ticks, unread badges, file sharing up to 25 MB with
image and video preview, emoji and sticker reactions, edit, delete for me or everyone,
delete chat, mobile layout.

## Test
`npm test` (needs MongoDB running; it empties the `realtime_chat_test` database).
