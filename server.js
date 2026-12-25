require('dotenv').config();
const express = require('express');
const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { Server } = require('socket.io');
const TelegramBot = require('node-telegram-bot-api');

const app = express();
const server = http.createServer(app);
const io = new Server(server, { cors: { origin: '*' } });

app.use(express.json());
app.use(express.static(path.join(__dirname, 'public')));

const BOT_TOKEN = (process.env.BOT_TOKEN || '').trim();
const ADMIN_ID = String(process.env.ADMIN_ID || '914411269').trim();
const DEPOSIT_PHONE = (process.env.DEPOSIT_PHONE || '0973703656').trim();
const WEBAPP_URL = (process.env.WEBAPP_URL || 'http://localhost:3000').trim();
const COMMISSION_RATE = 0.20;
const TOTAL_CARDS = 600;
const PICK_SECONDS = 20;
const DB_FILE = path.join(__dirname, 'data.json');

let db = { users: {}, ledger: { deposits: 0, withdrawals: 0, commission: 0 }, deposits: {} };
if (fs.existsSync(DB_FILE)) {
  try { db = JSON.parse(fs.readFileSync(DB_FILE, 'utf8')); } catch {}
}
function saveDb() {
  fs.writeFileSync(DB_FILE, JSON.stringify(db, null, 2));
}

function ensureUser(id, name = 'Player') {
  const key = String(id);
  if (!db.users[key]) {
    db.users[key] = { name, balance: 0, gamesPlayed: 0, deposits: [] };
  } else if (!Array.isArray(db.users[key].deposits)) {
    db.users[key].deposits = [];
  }
  return db.users[key];
}

function creditUserBalance(userId, amount, depRecord = null) {
  const key = String(userId);
  const user = ensureUser(key, depRecord?.name || 'Player');
  const amt = Number(amount) || 0;
  user.balance = Number((user.balance + amt).toFixed(2));
  db.ledger.deposits = Number((db.ledger.deposits + amt).toFixed(2));
  if (depRecord) {
    const idx = user.deposits.findIndex(d => d.id === depRecord.id);
    const entry = {
      id: depRecord.id,
      amount: amt,
      sms: depRecord.sms || '',
      status: 'Verified',
      time: depRecord.time || new Date().toLocaleTimeString()
    };
    if (idx >= 0) user.deposits[idx] = entry;
    else user.deposits.unshift(entry);
  }
  saveDb();
  io.to(`user_${key}`).emit('balance_update', user.balance);
  io.to(`user_${key}`).emit('deposits_update', user.deposits);
}

function mulberry32(seed) {
  let a = seed >>> 0;
  return function () {
    a |= 0; a = (a + 0x6D2B79F5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function generateCardByNumber(cardNo) {
  const rng = mulberry32(cardNo * 7919 + 104729);
  const ranges = [[1, 15], [16, 30], [31, 45], [46, 60], [61, 75]];
  const cols = ranges.map(([min, max]) => {
    const pool = [];
    for (let n = min; n <= max; n++) pool.push(n);
    const arr = [];
    while (arr.length < 5) {
      const idx = Math.floor(rng() * pool.length);
      arr.push(pool.splice(idx, 1)[0]);
    }
    return arr;
  });
  const grid = [];
  for (let r = 0; r < 5; r++) {
    const row = [];
    for (let c = 0; c < 5; c++) row.push(r === 2 && c === 2 ? 'FREE' : cols[c][r]);
    grid.push(row);
  }
  return { number: cardNo, grid };
}

function checkBingoPattern(grid, calledSet) {
  const marked = (r, c) => grid[r][c] === 'FREE' || calledSet.has(grid[r][c]);
  for (let r = 0; r < 5; r++) {
    if ([0, 1, 2, 3, 4].every(c => marked(r, c))) return { pattern: 'Horizontal Line', cells: grid[r] };
  }
  for (let c = 0; c < 5; c++) {
    if ([0, 1, 2, 3, 4].every(r => marked(r, c))) {
      return { pattern: 'Vertical Line', cells: [0, 1, 2, 3, 4].map(r => grid[r][c]) };
    }
  }
  if ([0, 1, 2, 3, 4].every(i => marked(i, i))) {
    return { pattern: 'Diagonal Line', cells: [0, 1, 2, 3, 4].map(i => grid[i][i]) };
  }
  if ([0, 1, 2, 3, 4].every(i => marked(i, 4 - i))) {
    return { pattern: 'Diagonal Line', cells: [0, 1, 2, 3, 4].map(i => grid[i][4 - i]) };
  }
  const corners = [grid[0][0], grid[0][4], grid[4][0], grid[4][4]];
  if (corners.every(v => v === 'FREE' || calledSet.has(v))) {
    return { pattern: 'Four Corners', cells: corners };
  }
  return null;
}

function verifyInitData(initData) {
  if (!initData) return null;
  const params = new URLSearchParams(initData);
  const hash = params.get('hash');
  if (!hash) return null;
  params.delete('hash');
  const checkString = Array.from(params.entries())
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([k, v]) => `${k}=${v}`).join('\n');
  const secret = crypto.createHmac('sha256', 'WebAppData').update(BOT_TOKEN).digest();
  const computed = crypto.createHmac('sha256', secret).update(checkString).digest('hex');
  if (computed !== hash) return null;
  try { return JSON.parse(params.get('user')); } catch { return null; }
}

const bot = new TelegramBot(BOT_TOKEN, { polling: { params: { timeout: 25 } } });
const pendingDepositStep = {};

bot.on('polling_error', (err) => console.error('[POLLING_ERROR]', err.code || '', err.message));

function startMenuKeyboard() {
  const playBtn = WEBAPP_URL.startsWith('https://')
    ? { text: '▶️ Play (ታሬ ቢንጎ ክፈት)', web_app: { url: WEBAPP_URL } }
    : { text: '▶️ Play (Local Link)', callback_data: 'play_info' };
  return {
    inline_keyboard: [
      [playBtn],
      [
        { text: '💰 ዲፖዚት አድርግ', callback_data: 'dep_start' },
        { text: '👛 ባላንስ', callback_data: 'bal_check' }
      ]
    ]
  };
}

bot.onText(/\/start/, (msg) => {
  const id = String(msg.from.id);
  const user = ensureUser(id, msg.from.username || msg.from.first_name || 'Player');
  saveDb();
  const note = WEBAPP_URL.startsWith('https://') ? '' : `\n🌐 Local Web: ${WEBAPP_URL}`;
  bot.sendMessage(
    msg.chat.id,
    `🎯 እንኳን ወደ ታሬ ቢንጎ በደህና መጡ!\n📱 የዲፖዚት ስልክ: ${DEPOSIT_PHONE}\n💵 ባላንስ: ${user.balance.toFixed(2)} Birr${note}`,
    { reply_markup: startMenuKeyboard() }
  ).catch(() => {});
});

bot.onText(/\/admin/, (msg) => {
  if (String(msg.from.id) !== ADMIN_ID) return;
  const pendingCount = Object.values(db.deposits).filter(d => d.status === 'pending').length;
  bot.sendMessage(
    msg.chat.id,
    `📊 ታሬ ቢንጎ - የአድሚን ሪፖርት\n👥 ተጫዋቾች: ${Object.keys(db.users).length}\n⏳ Pending: ${pendingCount}\n💰 Deposits: ${db.ledger.deposits.toFixed(2)} Birr\n🏦 Commission: ${db.ledger.commission.toFixed(2)} Birr`
  ).catch(() => {});
});

bot.on('callback_query', (q) => {
  const chatId = q.message.chat.id;
  const fromId = String(q.from.id);
  if (q.data === 'play_info') {
    bot.answerCallbackQuery(q.id).catch(() => {});
    return bot.sendMessage(chatId, `🌐 Local Web: ${WEBAPP_URL}\nለቴሌግራም Mini App በRender/HTTPS ያዘምኑ።`);
  }
  if (q.data === 'bal_check') {
    const u = ensureUser(fromId);
    bot.answerCallbackQuery(q.id).catch(() => {});
    return bot.sendMessage(chatId, `👛 ባላንስዎ: ${u.balance.toFixed(2)} Birr`);
  }
  if (q.data === 'dep_start') {
    pendingDepositStep[fromId] = true;
    bot.answerCallbackQuery(q.id).catch(() => {});
    return bot.sendMessage(chatId, `📱 ወደ ${DEPOSIT_PHONE} ብር ከላኩ በኋላ መጠኑን (ለምሳሌ 50) ይጻፉ፡`);
  }
  if (q.data.startsWith('dep_ok_') || q.data.startsWith('dep_no_')) {
    if (fromId !== ADMIN_ID) return bot.answerCallbackQuery(q.id, { text: 'Admin only' }).catch(() => {});
    const approve = q.data.startsWith('dep_ok_');
    const depId = q.data.replace(/^dep_(ok|no)_/, '');
    const dep = db.deposits[depId];
    if (!dep || dep.status !== 'pending') return bot.answerCallbackQuery(q.id, { text: 'Already processed' }).catch(() => {});
    dep.status = approve ? 'approved' : 'rejected';
    if (approve) {
      creditUserBalance(dep.userId, dep.amount, dep);
      bot.sendMessage(dep.userId, `✅ ዲፖዚትዎ (${dep.amount} Birr) ጸድቋል! አዲስ ባላንስ: ${db.users[dep.userId].balance.toFixed(2)} Birr`).catch(() => {});
    } else {
      const u = ensureUser(dep.userId, dep.name);
      const idx = u.deposits.findIndex(d => d.id === dep.id);
      if (idx >= 0) u.deposits[idx].status = 'Rejected';
      saveDb();
      io.to(`user_${dep.userId}`).emit('deposits_update', u.deposits);
      bot.sendMessage(dep.userId, `❌ ዲፖዚትዎ (${dep.amount} Birr) አልጸደቀም።`).catch(() => {});
    }
    bot.answerCallbackQuery(q.id, { text: approve ? 'Credited!' : 'Rejected' }).catch(() => {});
    bot.editMessageReplyMarkup({ inline_keyboard: [] }, { chat_id: chatId, message_id: q.message.message_id }).catch(() => {});
  }
});

bot.on('message', (msg) => {
  const fromId = String(msg.from.id);
  if (!pendingDepositStep[fromId] || !msg.text || msg.text.startsWith('/')) return;
  const amount = parseFloat(msg.text.trim());
  if (isNaN(amount) || amount < 5) return bot.sendMessage(msg.chat.id, 'እባክዎ ከ5 Birr በላይ ያስገቡ።');
  delete pendingDepositStep[fromId];
  const depId = 'D' + Date.now();
  const name = msg.from.username || msg.from.first_name || 'Player';
  const time = new Date().toLocaleTimeString();
  const dep = { id: depId, userId: fromId, name, amount, sms: 'Telegram Deposit', status: 'pending', time };
  db.deposits[depId] = dep;
  const u = ensureUser(fromId, name);
  u.deposits.unshift({ id: depId, amount, sms: 'Telegram Deposit', status: 'Pending', time });
  saveDb();
  io.to(`user_${fromId}`).emit('deposits_update', u.deposits);
  bot.sendMessage(msg.chat.id, `⏳ ጥያቄዎ (${amount} Birr) ተልኳል። Ref: ${depId}`).catch(() => {});
  bot.sendMessage(
    ADMIN_ID,
    `💳 አዲስ ዲፖዚት\n👤 ${name} (${fromId})\n💵 ${amount} Birr\n🔖 ${depId}`,
    { reply_markup: { inline_keyboard: [[{ text: '✅ አጽድቅ', callback_data: `dep_ok_${depId}` }, { text: '❌ ውድቅ', callback_data: `dep_no_${depId}` }]] } }
  ).catch(() => {});
});

const rooms = {};
[5, 10, 20, 50, 100].forEach(stake => {
  rooms[stake] = {
    stake, roundId: 1, status: 'countdown', countdown: PICK_SECONDS,
    takenCards: {}, players: {}, calledNumbers: [],
    totalPot: 0, prizePool: 0, commissionCut: 0, winningCard: null,
    timer: null, caller: null, resetTimer: null
  };
});

function roomSnapshot(room) {
  return {
    stake: room.stake, roundId: room.roundId, totalCards: TOTAL_CARDS,
    status: room.status, countdown: room.countdown, takenCards: room.takenCards,
    players: room.players, calledNumbers: room.calledNumbers, totalPot: room.totalPot,
    prizePool: room.prizePool, commissionCut: room.commissionCut, winningCard: room.winningCard
  };
}

function broadcastRoom(stake) {
  io.to(`room_${stake}`).emit('room_state', roomSnapshot(rooms[stake]));
}

function startCountdown(stake) {
  const room = rooms[stake];
  if (room.timer) clearInterval(room.timer);
  if (room.caller) { clearInterval(room.caller); room.caller = null; }
  room.status = 'countdown';
  room.countdown = PICK_SECONDS;
  broadcastRoom(stake);
  room.timer = setInterval(() => {
    room.countdown--;
    io.to(`room_${stake}`).emit('countdown', { stake, countdown: room.countdown });
    if (room.countdown <= 0) {
      clearInterval(room.timer);
      room.timer = null;
      startAutoGame(stake);
    }
  }, 1000);
}

function startAutoGame(stake) {
  const room = rooms[stake];
  if (!Object.keys(room.takenCards).length) {
    const pickNo = 1 + Math.floor(Math.random() * TOTAL_CARDS);
    room.players['auto_bot'] = { telegramId: 'auto_bot', name: 'Tare Bot', cards: [generateCardByNumber(pickNo)] };
    room.takenCards[pickNo] = { telegramId: 'auto_bot', name: 'Tare Bot' };
  }

  room.status = 'playing';
  room.calledNumbers = [];
  room.winningCard = null;
  db.ledger.commission = Number((db.ledger.commission + room.commissionCut).toFixed(2));
  saveDb();
  broadcastRoom(stake);

  const pool = Array.from({ length: 75 }, (_, i) => i + 1).sort(() => Math.random() - 0.5);
  room.caller = setInterval(() => {
    if (room.status !== 'playing') { clearInterval(room.caller); room.caller = null; return; }
    if (!pool.length) { clearInterval(room.caller); room.caller = null; return finishRound(stake, null); }
    const num = pool.pop();
    room.calledNumbers.push(num);
    const calledSet = new Set(room.calledNumbers);

    let winnerInfo = null;
    for (const p of Object.values(room.players)) {
      for (const c of p.cards) {
        const hit = checkBingoPattern(c.grid, calledSet);
        if (hit) {
          winnerInfo = { telegramId: p.telegramId, name: p.name, cardNum: c.number, grid: c.grid, pattern: hit.pattern, cells: hit.cells };
          break;
        }
      }
      if (winnerInfo) break;
    }

    io.to(`room_${stake}`).emit('number_called', { stake, number: num, calledNumbers: room.calledNumbers, prizePool: room.prizePool });
    if (winnerInfo) { clearInterval(room.caller); room.caller = null; finishRound(stake, winnerInfo); }
  }, 1700);
}

function finishRound(stake, winnerInfo) {
  const room = rooms[stake];
  room.status = 'finished';
  const prize = room.prizePool;
  if (winnerInfo) {
    if (winnerInfo.telegramId !== 'auto_bot') {
      const u = ensureUser(winnerInfo.telegramId, winnerInfo.name);
      u.balance = Number((u.balance + prize).toFixed(2));
      saveDb();
      io.to(`user_${winnerInfo.telegramId}`).emit('balance_update', u.balance);
    }
    room.winningCard = { ...winnerInfo, prize };
  }
  broadcastRoom(stake);
  if (room.resetTimer) clearTimeout(room.resetTimer);
  room.resetTimer = setTimeout(() => {
    room.roundId += 1;
    room.takenCards = {}; room.players = {}; room.calledNumbers = [];
    room.totalPot = 0; room.prizePool = 0; room.commissionCut = 0; room.winningCard = null;
    startCountdown(stake);
  }, 5000);
}

app.get('/api/user/:id', (req, res) => {
  const u = ensureUser(req.params.id);
  res.json({ ok: true, id: String(req.params.id), name: u.name, balance: u.balance, gamesPlayed: u.gamesPlayed, deposits: u.deposits });
});

app.post('/api/deposit', (req, res) => {
  const { userId, name, amount, sms } = req.body || {};
  const amt = Number(amount);
  if (!userId || isNaN(amt) || amt < 5) return res.status(400).json({ ok: false, error: 'Invalid deposit' });
  const depId = 'D' + Date.now();
  const time = new Date().toLocaleTimeString();
  const dep = { id: depId, userId: String(userId), name: name || 'Player', amount: amt, sms: sms || '', status: 'pending', time };
  db.deposits[depId] = dep;
  const u = ensureUser(userId, name || 'Player');
  u.deposits.unshift({ id: depId, amount: amt, sms: sms || '', status: 'Pending', time });
  saveDb();
  io.to(`user_${userId}`).emit('deposits_update', u.deposits);
  bot.sendMessage(
    ADMIN_ID,
    `💳 አዲስ ዲፖዚት (Mini App)\n👤 ${dep.name} (${dep.userId})\n💵 ${amt} Birr\n📝 ${sms || '-'}\n🔖 ${depId}`,
    { reply_markup: { inline_keyboard: [[{ text: '✅ አጽድቅ', callback_data: `dep_ok_${depId}` }, { text: '❌ ውድቅ', callback_data: `dep_no_${depId}` }]] } }
  ).catch(() => {});
  res.json({ ok: true, deposit: u.deposits[0] });
});

io.on('connection', (socket) => {
  socket.on('auth', ({ initData, devUser }) => {
    const tgUser = verifyInitData(initData) || devUser;
    if (!tgUser || !tgUser.id) return;
    const id = String(tgUser.id);
    const u = ensureUser(id, tgUser.username || tgUser.first_name || 'Player');
    saveDb();
    socket.data.telegramId = id;
    socket.join(`user_${id}`);
    socket.emit('user_data', { id, name: u.name, balance: u.balance, gamesPlayed: u.gamesPlayed, deposits: u.deposits, depositPhone: DEPOSIT_PHONE });
  });

  socket.on('join_room', (stake) => {
    const room = rooms[Number(stake)];
    if (!room) return;
    socket.join(`room_${room.stake}`);
    socket.emit('room_state', roomSnapshot(room));
  });

  socket.on('select_card', ({ stake, cardNumber }) => {
    const id = socket.data.telegramId;
    const room = rooms[Number(stake)];
    const cardNo = Number(cardNumber);
    const user = ensureUser(id);
    if (!id || !room) return socket.emit('error_msg', 'መጀመሪያ ይግቡ።');
    if (room.status === 'playing' || room.status === 'finished') return socket.emit('error_msg', 'ዙሩ ተጀምሯል።');
    if (!Number.isInteger(cardNo) || cardNo < 1 || cardNo > TOTAL_CARDS) return socket.emit('error_msg', '1-600 ይምረጡ።');
    if (room.takenCards[cardNo]) return socket.emit('error_msg', `ካርቴላ #${cardNo} ተይዟል።`);

    if (user.balance >= room.stake) {
      user.balance = Number((user.balance - room.stake).toFixed(2));
      const totalBought = Object.keys(room.takenCards).filter(k => room.takenCards[k].telegramId !== 'auto_bot').length + 1;
      room.totalPot = totalBought * room.stake;
      room.commissionCut = room.totalPot * COMMISSION_RATE;
      room.prizePool = room.totalPot - room.commissionCut;
    }
    user.gamesPlayed = (user.gamesPlayed || 0) + 1;
    saveDb();

    if (!room.players[id]) room.players[id] = { telegramId: id, name: user.name, cards: [] };
    room.players[id].cards.push(generateCardByNumber(cardNo));
    room.takenCards[cardNo] = { telegramId: id, name: user.name };

    io.to(`user_${id}`).emit('balance_update', user.balance);
    broadcastRoom(room.stake);
  });
});

const PORT = process.env.PORT || 3000;
(async () => {
  try {
    await bot.deleteWebHook({ drop_pending_updates: false });
    const me = await bot.getMe();
    console.log(`Bot connected: @${me.username} (${me.id})`);
    if (WEBAPP_URL.startsWith('https://')) {
      await bot.setChatMenuButton({ menu_button: { type: 'web_app', text: '▶️ Play', web_app: { url: WEBAPP_URL } } });
    }
  } catch (e) { console.error('[BOT_INIT_ERR]', e.message); }
  Object.keys(rooms).forEach(stake => startCountdown(Number(stake)));
  server.listen(PORT, () => console.log(`Tare Bingo AUTO Server running on port ${PORT}`));
})();
