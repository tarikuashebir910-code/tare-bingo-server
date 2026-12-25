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
const DB_FILE = path.join(__dirname, 'data.json');

let db = { users: {}, ledger: { deposits: 0, withdrawals: 0, commission: 0 }, deposits: {} };
if (fs.existsSync(DB_FILE)) {
  try { db = JSON.parse(fs.readFileSync(DB_FILE, 'utf8')); } catch {}
}
function saveDb() {
  fs.writeFileSync(DB_FILE, JSON.stringify(db, null, 2));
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
    for (let c = 0; c < 5; c++) {
      row.push(r === 2 && c === 2 ? 'FREE' : cols[c][r]);
    }
    grid.push(row);
  }
  return { number: cardNo, grid };
}

function checkBingo(grid, calledSet) {
  const marked = (r, c) => grid[r][c] === 'FREE' || calledSet.has(grid[r][c]);
  for (let i = 0; i < 5; i++) {
    if ([0, 1, 2, 3, 4].every(c => marked(i, c))) return true;
    if ([0, 1, 2, 3, 4].every(r => marked(r, i))) return true;
  }
  if ([0, 1, 2, 3, 4].every(i => marked(i, i))) return true;
  if ([0, 1, 2, 3, 4].every(i => marked(i, 4 - i))) return true;
  return false;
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
bot.on('webhook_error', (err) => console.error('[WEBHOOK_ERROR]', err.message));

function startMenuKeyboard() {
  const isHttps = WEBAPP_URL.startsWith('https://');
  const playRow = isHttps
    ? [{ text: '▶️ Play (ቢንጎ ክፈት)', web_app: { url: WEBAPP_URL } }]
    : [{ text: '▶️ Play (ሊንክ አሳይ)', callback_data: 'play_info' }];

  return {
    inline_keyboard: [
      playRow,
      [
        { text: '💰 ዲፖዚት አድርግ', callback_data: 'dep_start' },
        { text: '👛 ባላንስ', callback_data: 'bal_check' }
      ]
    ]
  };
}

bot.onText(/\/start/, (msg) => {
  const id = String(msg.from.id);
  if (!db.users[id]) {
    db.users[id] = { name: msg.from.username || msg.from.first_name || 'Player', balance: 0, gamesPlayed: 0 };
    saveDb();
  }
  const note = WEBAPP_URL.startsWith('https://') ? '' : `\n🌐 Local Web: ${WEBAPP_URL}\n(ለቀጥታ Mini App በRender/HTTPS ሊንክ ያዘምኑ)`;
  bot.sendMessage(
    msg.chat.id,
    `🎯 እንኳን ወደ ታሬ ቢንጎ በደህና መጡ!\n📱 የዲፖዚት ስልክ: ${DEPOSIT_PHONE}\n💵 ባላንስ: ${db.users[id].balance.toFixed(2)} Birr${note}`,
    { reply_markup: startMenuKeyboard() }
  ).catch((e) => console.error('[SEND_START_ERR]', e.message));
});

bot.onText(/\/play/, (msg) => {
  if (WEBAPP_URL.startsWith('https://')) {
    bot.sendMessage(msg.chat.id, '🎮 ቢንጎ ለመጀመር ከታች ያለውን በተን ይጫኑ፡', {
      reply_markup: { inline_keyboard: [[{ text: '▶️ Play', web_app: { url: WEBAPP_URL } }]] }
    });
  } else {
    bot.sendMessage(msg.chat.id, `🌐 Local Web: ${WEBAPP_URL}\nለቴሌግራም Mini App በRender/HTTPS ላይ ስቀሉት።`);
  }
});

bot.onText(/\/admin/, (msg) => {
  if (String(msg.from.id) !== ADMIN_ID) return;
  const pendingCount = Object.values(db.deposits).filter(d => d.status === 'pending').length;
  bot.sendMessage(
    msg.chat.id,
    `📊 ታሬ ቢንጎ - የአድሚን ሪፖርት\n` +
    `👥 ተጫዋቾች: ${Object.keys(db.users).length}\n` +
    `⏳ በመጠባበቅ ላይ ዲፖዚት: ${pendingCount}\n` +
    `💰 ገቢ: ${db.ledger.deposits.toFixed(2)} Birr\n` +
    `💸 ወጪ: ${db.ledger.withdrawals.toFixed(2)} Birr\n` +
    `🏦 20% ኮሚሽን: ${db.ledger.commission.toFixed(2)} Birr`
  ).catch((e) => console.error('[SEND_ADMIN_ERR]', e.message));
});

bot.on('callback_query', (q) => {
  const chatId = q.message.chat.id;
  const fromId = String(q.from.id);
  if (q.data === 'play_info') {
    bot.answerCallbackQuery(q.id).catch(() => {});
    return bot.sendMessage(chatId, `▶️ ጨዋታውን ለመክፈት:\n• በኮምፒዩተር: ${WEBAPP_URL}\n• በቴሌግራም ውስጥ ለሁሉም: WEBAPP_URLን ወደ https:// ቀይሩ።`);
  }
  if (q.data === 'bal_check') {
    const u = db.users[fromId] || { balance: 0 };
    bot.answerCallbackQuery(q.id).catch(() => {});
    return bot.sendMessage(chatId, `👛 ባላንስዎ: ${u.balance.toFixed(2)} Birr`);
  }
  if (q.data === 'dep_start') {
    pendingDepositStep[fromId] = true;
    bot.answerCallbackQuery(q.id).catch(() => {});
    return bot.sendMessage(chatId, `📱 ወደ ${DEPOSIT_PHONE} ብር ከላኩ በኋላ የላኩትን መጠን (ለምሳሌ 50) ይጻፉ፡`);
  }
  if (q.data.startsWith('dep_ok_') || q.data.startsWith('dep_no_')) {
    if (fromId !== ADMIN_ID) return bot.answerCallbackQuery(q.id, { text: 'Admin only' }).catch(() => {});
    const approve = q.data.startsWith('dep_ok_');
    const depId = q.data.replace(/^dep_(ok|no)_/, '');
    const dep = db.deposits[depId];
    if (!dep || dep.status !== 'pending') return bot.answerCallbackQuery(q.id, { text: 'Already processed' }).catch(() => {});
    dep.status = approve ? 'approved' : 'rejected';
    if (approve) {
      if (!db.users[dep.userId]) db.users[dep.userId] = { name: dep.name, balance: 0, gamesPlayed: 0 };
      db.users[dep.userId].balance += dep.amount;
      db.ledger.deposits += dep.amount;
      bot.sendMessage(dep.userId, `✅ ዲፖዚትዎ (${dep.amount} Birr) ጸድቋል! አዲስ ባላንስ: ${db.users[dep.userId].balance.toFixed(2)} Birr`);
    } else {
      bot.sendMessage(dep.userId, `❌ ዲፖዚትዎ (${dep.amount} Birr) አልጸደቀም።`);
    }
    saveDb();
    bot.answerCallbackQuery(q.id, { text: approve ? 'Approved' : 'Rejected' }).catch(() => {});
    bot.editMessageReplyMarkup({ inline_keyboard: [] }, { chat_id: chatId, message_id: q.message.message_id }).catch(() => {});
  }
});

bot.on('message', (msg) => {
  const fromId = String(msg.from.id);
  if (!pendingDepositStep[fromId] || !msg.text || msg.text.startsWith('/')) return;
  const amount = parseFloat(msg.text.trim());
  if (isNaN(amount) || amount < 5) {
    return bot.sendMessage(msg.chat.id, 'እባክዎ ከ5 Birr በላይ የሆነ ቁጥር ያስገቡ።');
  }
  delete pendingDepositStep[fromId];
  const depId = 'D' + Date.now();
  const name = msg.from.username || msg.from.first_name || 'Player';
  db.deposits[depId] = { id: depId, userId: fromId, name, amount, status: 'pending' };
  saveDb();
  bot.sendMessage(msg.chat.id, `⏳ ጥያቄዎ (${amount} Birr) ለአድሚን ተልኳል። (Ref: ${depId})`);
  bot.sendMessage(
    ADMIN_ID,
    `💳 አዲስ ዲፖዚት ጥያቄ\n👤 ${name} (${fromId})\n💵 ${amount} Birr\n🔖 ${depId}`,
    {
      reply_markup: {
        inline_keyboard: [[
          { text: '✅ አጽድቅ', callback_data: `dep_ok_${depId}` },
          { text: '❌ ውድቅ', callback_data: `dep_no_${depId}` }
        ]]
      }
    }
  );
});

const rooms = {};
[5, 10, 20, 50, 100].forEach(stake => {
  rooms[stake] = {
    stake, roundId: 1, status: 'waiting', countdown: 20,
    takenCards: {}, players: {}, calledNumbers: [],
    totalPot: 0, prizePool: 0, commissionCut: 0, winners: [],
    timer: null, caller: null, resetTimer: null
  };
});

function roomSnapshot(room) {
  return {
    stake: room.stake, roundId: room.roundId, totalCards: TOTAL_CARDS,
    status: room.status, countdown: room.countdown, takenCards: room.takenCards,
    players: room.players, calledNumbers: room.calledNumbers, totalPot: room.totalPot,
    prizePool: room.prizePool, commissionCut: room.commissionCut, winners: room.winners,
    serverTime: Date.now()
  };
}

function broadcastRoom(stake) { io.to(`room_${stake}`).emit('room_state', roomSnapshot(rooms[stake])); }

function startCountdown(stake) {
  const room = rooms[stake];
  if (room.timer || room.status === 'playing') return;
  room.status = 'countdown';
  room.countdown = 20;
  broadcastRoom(stake);
  room.timer = setInterval(() => {
    room.countdown--;
    io.to(`room_${stake}`).emit('countdown', { stake, countdown: room.countdown });
    if (room.countdown <= 0) { clearInterval(room.timer); room.timer = null; startAutoGame(stake); }
  }, 1000);
}

function startAutoGame(stake) {
  const room = rooms[stake];
  if (!Object.keys(room.takenCards).length) { room.status = 'waiting'; room.countdown = 20; return broadcastRoom(stake); }
  room.status = 'playing'; room.calledNumbers = []; room.winners = [];
  db.ledger.commission += room.commissionCut; saveDb();
  broadcastRoom(stake);
  const pool = Array.from({ length: 75 }, (_, i) => i + 1).sort(() => Math.random() - 0.5);
  room.caller = setInterval(() => {
    if (room.status !== 'playing') { clearInterval(room.caller); room.caller = null; return; }
    if (!pool.length) { clearInterval(room.caller); room.caller = null; return finishRound(stake, []); }
    const num = pool.pop();
    room.calledNumbers.push(num);
    const calledSet = new Set(room.calledNumbers);
    const winners = [];
    Object.values(room.players).forEach(p => {
      const cards = p.cards.filter(c => checkBingo(c.grid, calledSet)).map(c => c.number);
      if (cards.length) winners.push({ telegramId: p.telegramId, name: p.name, cards });
    });
    io.to(`room_${stake}`).emit('number_called', { stake, number: num, calledNumbers: room.calledNumbers, prizePool: room.prizePool });
    if (winners.length) { clearInterval(room.caller); room.caller = null; finishRound(stake, winners); }
  }, 1800);
}

function finishRound(stake, winners) {
  const room = rooms[stake];
  room.status = 'finished';
  const share = winners.length ? room.prizePool / winners.length : 0;
  room.winners = winners.map(w => {
    if (db.users[w.telegramId]) {
      db.users[w.telegramId].balance += share;
      db.users[w.telegramId].gamesPlayed = (db.users[w.telegramId].gamesPlayed || 0) + 1;
      saveDb();
      io.to(`user_${w.telegramId}`).emit('balance_update', db.users[w.telegramId].balance);
    }
    return { ...w, prize: share };
  });
  broadcastRoom(stake);
  if (room.resetTimer) clearTimeout(room.resetTimer);
  room.resetTimer = setTimeout(() => {
    room.roundId += 1; room.status = 'waiting'; room.countdown = 20;
    room.takenCards = {}; room.players = {}; room.calledNumbers = [];
    room.totalPot = 0; room.prizePool = 0; room.commissionCut = 0; room.winners = [];
    broadcastRoom(stake);
  }, 6000);
}

io.on('connection', (socket) => {
  socket.on('auth', ({ initData, devUser }) => {
    const tgUser = verifyInitData(initData) || devUser;
    if (!tgUser || !tgUser.id) return socket.emit('error_msg', 'Unauthorized');
    const id = String(tgUser.id);
    if (!db.users[id]) { db.users[id] = { name: tgUser.username || tgUser.first_name || 'Player', balance: 0, gamesPlayed: 0 }; saveDb(); }
    socket.data.telegramId = id; socket.join(`user_${id}`);
    socket.emit('user_data', { id, name: db.users[id].name, balance: db.users[id].balance, isAdmin: id === ADMIN_ID, depositPhone: DEPOSIT_PHONE });
  });
  socket.on('join_room', (stake) => { const room = rooms[Number(stake)]; if (!room) return; socket.join(`room_${room.stake}`); socket.emit('room_state', roomSnapshot(room)); });
  socket.on('select_card', ({ stake, cardNumber }) => {
    const id = socket.data.telegramId, room = rooms[Number(stake)], cardNo = Number(cardNumber), user = db.users[id];
    if (!id || !room || !user) return socket.emit('error_msg', 'መጀመሪያ ይግቡ።');
    if (room.status === 'playing' || room.status === 'finished') return socket.emit('error_msg', 'ዙሩ ተጀምሯል፤ ቀጣዩን ዙር ይጠብቁ።');
    if (!Number.isInteger(cardNo) || cardNo < 1 || cardNo > TOTAL_CARDS) return socket.emit('error_msg', 'ትክክለኛ የካርቴላ ቁጥር (1-600) ይምረጡ።');
    if (room.takenCards[cardNo]) return socket.emit('error_msg', `ካርቴላ #${cardNo} ተይዟል፤ ሌላ ይምረጡ።`);
    if (user.balance < room.stake) return socket.emit('error_msg', 'በቂ ባላንስ የለዎትም! በቦቱ ዲፖዚት ያድርጉ።');
    user.balance -= room.stake; saveDb();
    if (!room.players[id]) room.players[id] = { telegramId: id, name: user.name, cards: [] };
    room.players[id].cards.push(generateCardByNumber(cardNo));
    room.takenCards[cardNo] = { telegramId: id, name: user.name };
    const totalBought = Object.keys(room.takenCards).length;
    room.totalPot = totalBought * room.stake;
    room.commissionCut = room.totalPot * COMMISSION_RATE;
    room.prizePool = room.totalPot - room.commissionCut;
    io.to(`user_${id}`).emit('balance_update', user.balance);
    broadcastRoom(room.stake);
    if (room.status === 'waiting') startCountdown(room.stake);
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
  server.listen(PORT, () => console.log(`Tare Bingo AUTO Server running on port ${PORT}`));
})();
