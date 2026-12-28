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
const DEFAULT_WEBAPP_URL = 'https://tare-bingo-server-2.onrender.com';
const rawWebappUrl = (process.env.WEBAPP_URL || process.env.RENDER_EXTERNAL_URL || DEFAULT_WEBAPP_URL).trim();
const WEBAPP_URL = rawWebappUrl.includes('your-service-name') ? DEFAULT_WEBAPP_URL : rawWebappUrl.replace(/\/+$/, '');

const COMMISSION_RATE = 0.20;
const TOTAL_CARDS = 600;
const PICK_SECONDS = 20;

const DATA_DIR = (process.env.DATA_DIR || __dirname).trim();
fs.mkdirSync(DATA_DIR, { recursive: true });
const DB_FILE = path.join(DATA_DIR, 'data.json');
const LEGACY_DB_FILE = path.join(__dirname, 'data.json');

let db = {
  users: {},
  ledger: { deposits: 0, withdrawals: 0, commission: 0, casinoVolume: 0, casinoProfit: 0 },
  deposits: {},
  withdrawals: {},
  usedSmsRefs: {},
  casinoHistory: {}
};

function loadDb() {
  const sourceFile = fs.existsSync(DB_FILE)
    ? DB_FILE
    : (fs.existsSync(LEGACY_DB_FILE) ? LEGACY_DB_FILE : null);
  if (!sourceFile) return;
  try {
    const parsed = JSON.parse(fs.readFileSync(sourceFile, 'utf8'));
    db = {
      users: parsed.users || {},
      ledger: {
        deposits: Number(parsed.ledger?.deposits || 0),
        withdrawals: Number(parsed.ledger?.withdrawals || 0),
        commission: Number(parsed.ledger?.commission || 0),
        casinoVolume: Number(parsed.ledger?.casinoVolume || 0),
        casinoProfit: Number(parsed.ledger?.casinoProfit || 0)
      },
      deposits: parsed.deposits || {},
      withdrawals: parsed.withdrawals || {},
      usedSmsRefs: parsed.usedSmsRefs || {},
      casinoHistory: parsed.casinoHistory || {}
    };
  } catch (e) {
    console.error('[DB_LOAD_ERR]', e.message);
  }
}
loadDb();

let saveTimer = null;
function writeDbNow() {
  const tmpFile = DB_FILE + '.tmp';
  fs.writeFileSync(tmpFile, JSON.stringify(db, null, 2));
  fs.renameSync(tmpFile, DB_FILE);
}
function saveDb() {
  if (saveTimer) clearTimeout(saveTimer);
  saveTimer = setTimeout(() => {
    saveTimer = null;
    try { writeDbNow(); } catch (e) { console.error('[DB_SAVE_ERR]', e.message); }
  }, 150);
}

function formatTelegramDisplayName(tgUser, fallback = 'Player') {
  if (!tgUser) return fallback;
  if (tgUser.username) return `@${String(tgUser.username).replace(/^@/, '')}`;
  const full = [tgUser.first_name, tgUser.last_name].filter(Boolean).join(' ').trim();
  return full || fallback;
}

function ensureUser(id, name = 'Player', phone = '') {
  const key = String(id);
  if (!db.users[key]) {
    db.users[key] = { name, phone: phone || '', balance: 0, gamesPlayed: 0, deposits: [], withdrawals: [] };
  } else {
    if (name && name !== 'Player') db.users[key].name = name;
    if (phone) db.users[key].phone = phone;
    if (!Array.isArray(db.users[key].deposits)) db.users[key].deposits = [];
    if (!Array.isArray(db.users[key].withdrawals)) db.users[key].withdrawals = [];
  }
  return db.users[key];
}

function emitUserProfile(userId) {
  const key = String(userId);
  const u = ensureUser(key);
  io.to(`user_${key}`).emit('user_data', {
    id: key,
    name: u.name,
    phone: u.phone || '',
    balance: u.balance,
    gamesPlayed: u.gamesPlayed,
    deposits: u.deposits,
    withdrawals: u.withdrawals,
    depositPhone: DEPOSIT_PHONE
  });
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
      id: depRecord.id, amount: amt, sms: depRecord.sms || '',
      status: 'Verified', time: depRecord.time || new Date().toLocaleTimeString()
    };
    if (idx >= 0) user.deposits[idx] = entry;
    else user.deposits.unshift(entry);
  }
  writeDbNow();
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
  if (!initData || !BOT_TOKEN) return null;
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

const bot = BOT_TOKEN ? new TelegramBot(BOT_TOKEN, { polling: { params: { timeout: 25 } } }) : null;
const pendingDepositStep = {};
const pendingWithdrawStep = {};

function phoneRequestKeyboard() {
  return {
    keyboard: [[{ text: '📱 Share Your Phone Number', request_contact: true }]],
    resize_keyboard: true,
    one_time_keyboard: true
  };
}

function startMenuKeyboard() {
  const playBtn = WEBAPP_URL.startsWith('https://')
    ? { text: '▶️ Play (ታሬ ቢንጎ ክፈት)', web_app: { url: WEBAPP_URL } }
    : { text: '▶️ Play (Link)', callback_data: 'play_info' };
  return {
    inline_keyboard: [
      [playBtn],
      [
        { text: '💰 ዲፖዚት', callback_data: 'dep_start' },
        { text: '💸 ወጪ', callback_data: 'wd_start' },
        { text: '👛 ባላንስ', callback_data: 'bal_check' }
      ],
      [
        { text: '🎰 ካሲኖ & ቨርቹዋል', web_app: { url: WEBAPP_URL } }
      ]
    ]
  };
}

function createDepositRequest(userId, name, amount, sms) {
  const cleanSms = String(sms || '').trim();
  const dup = cleanSms && db.usedSmsRefs[cleanSms.toUpperCase()];
  const depId = 'D' + Date.now();
  const time = new Date().toLocaleTimeString();
  const u = ensureUser(userId, name || 'Player');
  const dep = { id: depId, userId: String(userId), name: u.name, phone: u.phone || '', amount: Number(amount), sms: cleanSms, duplicateWarning: Boolean(dup), status: 'pending', time };
  db.deposits[depId] = dep;
  u.deposits.unshift({ id: depId, amount: dep.amount, sms: cleanSms, status: 'Pending', time });
  writeDbNow();
  io.to(`user_${userId}`).emit('deposits_update', u.deposits);
  const warn = dup ? `\n⚠️ Duplicate Ref: ${dup}` : '';
  const phoneLine = u.phone ? `\n📱 ${u.phone}` : '';
  if (bot) {
    bot.sendMessage(ADMIN_ID, `💳 አዲስ ዲፖዚት\n👤 ${u.name} (${dep.userId})${phoneLine}\n💵 ${dep.amount} Birr\n📝 ${cleanSms || '-'}\n🔖 ${depId}${warn}`, {
      reply_markup: { inline_keyboard: [[{ text: '✅ አጽድቅ', callback_data: `dep_ok_${depId}` }, { text: '❌ ውድቅ', callback_data: `dep_no_${depId}` }]] }
    }).catch(() => {});
  }
  return u.deposits[0];
}

function createWithdrawRequest(userId, name, amount, phone) {
  const key = String(userId);
  const amt = Number(amount);
  const u = ensureUser(key, name || 'Player');
  const cleanPhone = String(phone || u.phone || '').trim();
  if (isNaN(amt) || amt < 10) return { ok: false, error: 'ዝቅተኛ ወጪ 10 Birr ነው።' };
  if (!/^09\d{8}$/.test(cleanPhone)) return { ok: false, error: 'ትክክለኛ 09XXXXXXXX ስልክ ያስገቡ።' };
  if (u.balance < amt) return { ok: false, error: 'በቂ ባላንስ የለዎትም።' };
  u.phone = cleanPhone;
  u.balance = Number((u.balance - amt).toFixed(2));
  const wdId = 'W' + Date.now();
  const time = new Date().toLocaleTimeString();
  const wd = { id: wdId, userId: key, name: u.name, amount: amt, phone: cleanPhone, status: 'pending', time };
  db.withdrawals[wdId] = wd;
  u.withdrawals.unshift({ id: wdId, amount: amt, phone: cleanPhone, status: 'Pending', time });
  writeDbNow();
  io.to(`user_${key}`).emit('balance_update', u.balance);
  io.to(`user_${key}`).emit('withdrawals_update', u.withdrawals);
  if (bot) {
    bot.sendMessage(ADMIN_ID, `💸 አዲስ ወጪ\n👤 ${u.name} (${key})\n💵 ${amt} Birr\n📱 ${cleanPhone}\n🔖 ${wdId}`, {
      reply_markup: { inline_keyboard: [[{ text: '✅ ተከፍሏል', callback_data: `wd_ok_${wdId}` }, { text: '↩️ መልስ', callback_data: `wd_no_${wdId}` }]] }
    }).catch(() => {});
  }
  return { ok: true, withdrawal: u.withdrawals[0], balance: u.balance };
}

if (bot) {
  bot.on('polling_error', (err) => console.error('[POLLING_ERROR]', err.code || '', err.message));

  bot.onText(/\/start/, (msg) => {
    const id = String(msg.from.id);
    const displayName = formatTelegramDisplayName(msg.from, 'Player');
    const user = ensureUser(id, displayName);
    writeDbNow();
    if (!user.phone) {
      bot.sendMessage(
        msg.chat.id,
        `🎯 እንኳን ወደ ታሬ ቢንጎ በደህና መጡ (${displayName})!\nለመቀጠል እባክዎ ከታች ያለውን "Share Your Phone Number" በመጫን ስልክዎን ያጋሩ።`,
        { reply_markup: phoneRequestKeyboard() }
      ).catch(() => {});
      return;
    }
    bot.sendMessage(
      msg.chat.id,
      `🎯 እንኳን ወደ ታሬ ቢንጎ በደህና መጡ (${user.name})!\n📱 ስልክ: ${user.phone}\n💳 ዲፖዚት: ${DEPOSIT_PHONE}\n💵 ባላንስ: ${user.balance.toFixed(2)} Birr\n🌐 Mini App: ${WEBAPP_URL}`,
      { reply_markup: startMenuKeyboard() }
    ).catch(() => {});
  });

  bot.on('contact', (msg) => {
    const contact = msg.contact;
    if (!contact) return;
    const id = String(msg.from.id);
    const rawPhone = String(contact.phone_number || '').replace(/\s+/g, '');
    const normPhone = rawPhone.startsWith('+251') ? '0' + rawPhone.slice(4) : (rawPhone.startsWith('251') ? '0' + rawPhone.slice(3) : rawPhone);
    const displayName = formatTelegramDisplayName(msg.from, contact.first_name || 'Player');
    const user = ensureUser(id, displayName, normPhone);
    writeDbNow();
    emitUserProfile(id);
    bot.sendMessage(msg.chat.id, `✅ ስልክዎ (${normPhone}) ተመዝግቦ ወደ Mini App ተልኳል።`, { reply_markup: { remove_keyboard: true } }).catch(() => {});
    bot.sendMessage(
      msg.chat.id,
      `🎯 ታሬ ቢንጎ ዝግጁ ነው!\n👤 ${user.name}\n📱 ${user.phone}\n💵 ባላንስ: ${user.balance.toFixed(2)} Birr`,
      { reply_markup: startMenuKeyboard() }
    ).catch(() => {});
  });

  bot.onText(/\/admin/, (msg) => {
    if (String(msg.from.id) !== ADMIN_ID) return;
    const pDep = Object.values(db.deposits).filter(d => d.status === 'pending').length;
    const pWd = Object.values(db.withdrawals).filter(w => w.status === 'pending').length;
    const text =
      `📊 ታሬ ቢንጎ - የአድሚን ሪፖርት\n` +
      `👥 ተጫዋቾች: ${Object.keys(db.users).length}\n` +
      `⏳ Pending: Dep ${pDep} | Wd ${pWd}\n` +
      `💰 Deposits: ${db.ledger.deposits.toFixed(2)} Birr\n` +
      `💸 Withdrawals: ${db.ledger.withdrawals.toFixed(2)} Birr\n` +
      `🏦 Bingo Comm: ${db.ledger.commission.toFixed(2)} Birr\n` +
      `🎰 Casino Vol: ${Number(db.ledger.casinoVolume || 0).toFixed(2)} | Net: ${Number(db.ledger.casinoProfit || 0).toFixed(2)} Birr\n` +
      `🌐 Mini App: ${WEBAPP_URL}`;
    bot.sendMessage(msg.chat.id, text, { reply_markup: startMenuKeyboard() }).catch(() => {});
  });

  bot.on('callback_query', (q) => {
    const chatId = q.message.chat.id;
    const fromId = String(q.from.id);
    if (q.data === 'play_info') {
      bot.answerCallbackQuery(q.id).catch(() => {});
      return bot.sendMessage(chatId, `🌐 Mini App: ${WEBAPP_URL}`, { reply_markup: startMenuKeyboard() });
    }
    if (q.data === 'bal_check') {
      const u = ensureUser(fromId);
      bot.answerCallbackQuery(q.id).catch(() => {});
      return bot.sendMessage(chatId, `👛 ባላንስዎ: ${u.balance.toFixed(2)} Birr`);
    }
    if (q.data === 'dep_start') {
      pendingDepositStep[fromId] = true;
      delete pendingWithdrawStep[fromId];
      bot.answerCallbackQuery(q.id).catch(() => {});
      return bot.sendMessage(chatId, `📱 ወደ ${DEPOSIT_PHONE} ከላኩ በኋላ መጠኑን ይጻፉ፡`);
    }
    if (q.data === 'wd_start') {
      pendingWithdrawStep[fromId] = { step: 'amount' };
      delete pendingDepositStep[fromId];
      bot.answerCallbackQuery(q.id).catch(() => {});
      return bot.sendMessage(chatId, '💸 የሚወጡትን ብር ይጻፉ (min 10):');
    }

    if (q.data.startsWith('dep_ok_') || q.data.startsWith('dep_no_')) {
      if (fromId !== ADMIN_ID) return bot.answerCallbackQuery(q.id, { text: 'Admin only' }).catch(() => {});
      const ok = q.data.startsWith('dep_ok_');
      const depId = q.data.replace(/^dep_(ok|no)_/, '');
      const dep = db.deposits[depId];
      if (!dep || dep.status !== 'pending') return bot.answerCallbackQuery(q.id, { text: 'Done' }).catch(() => {});
      dep.status = ok ? 'approved' : 'rejected';
      if (ok) {
        if (dep.sms) db.usedSmsRefs[dep.sms.toUpperCase()] = depId;
        creditUserBalance(dep.userId, dep.amount, dep);
        bot.sendMessage(dep.userId, `✅ ዲፖዚትዎ (${dep.amount} Birr) ጸድቋል! ባላንስ: ${db.users[dep.userId].balance.toFixed(2)}`).catch(() => {});
      } else {
        const u = ensureUser(dep.userId, dep.name);
        const idx = u.deposits.findIndex(d => d.id === dep.id);
        if (idx >= 0) u.deposits[idx].status = 'Rejected';
        writeDbNow();
        io.to(`user_${dep.userId}`).emit('deposits_update', u.deposits);
        bot.sendMessage(dep.userId, `❌ ዲፖዚትዎ (${dep.amount} Birr) አልጸደቀም።`).catch(() => {});
      }
      bot.answerCallbackQuery(q.id, { text: ok ? 'Credited' : 'Rejected' }).catch(() => {});
      bot.editMessageReplyMarkup({ inline_keyboard: [] }, { chat_id: chatId, message_id: q.message.message_id }).catch(() => {});
    }

    if (q.data.startsWith('wd_ok_') || q.data.startsWith('wd_no_')) {
      if (fromId !== ADMIN_ID) return bot.answerCallbackQuery(q.id, { text: 'Admin only' }).catch(() => {});
      const ok = q.data.startsWith('wd_ok_');
      const wdId = q.data.replace(/^wd_(ok|no)_/, '');
      const wd = db.withdrawals[wdId];
      if (!wd || wd.status !== 'pending') return bot.answerCallbackQuery(q.id, { text: 'Done' }).catch(() => {});
      const u = ensureUser(wd.userId, wd.name);
      const idx = u.withdrawals.findIndex(w => w.id === wd.id);
      if (ok) {
        wd.status = 'paid';
        db.ledger.withdrawals = Number((db.ledger.withdrawals + wd.amount).toFixed(2));
        if (idx >= 0) u.withdrawals[idx].status = 'Paid';
        writeDbNow();
        io.to(`user_${wd.userId}`).emit('withdrawals_update', u.withdrawals);
        bot.sendMessage(wd.userId, `✅ ወጪዎ (${wd.amount} Birr) ተልኳል።`).catch(() => {});
      } else {
        wd.status = 'refunded';
        u.balance = Number((u.balance + wd.amount).toFixed(2));
        if (idx >= 0) u.withdrawals[idx].status = 'Refunded';
        writeDbNow();
        io.to(`user_${wd.userId}`).emit('balance_update', u.balance);
        io.to(`user_${wd.userId}`).emit('withdrawals_update', u.withdrawals);
        bot.sendMessage(wd.userId, `↩️ ወጪዎ (${wd.amount} Birr) ተመልሷል። ባላንስ: ${u.balance.toFixed(2)}`).catch(() => {});
      }
      bot.answerCallbackQuery(q.id, { text: ok ? 'Paid' : 'Refunded' }).catch(() => {});
      bot.editMessageReplyMarkup({ inline_keyboard: [] }, { chat_id: chatId, message_id: q.message.message_id }).catch(() => {});
    }
  });

  bot.on('message', (msg) => {
    if (msg.contact) return;
    const fromId = String(msg.from.id);
    if (!msg.text || msg.text.startsWith('/')) return;
    if (pendingDepositStep[fromId]) {
      const amount = parseFloat(msg.text.trim());
      if (isNaN(amount) || amount < 5) return bot.sendMessage(msg.chat.id, 'ቢያንስ 5 Birr ያስገቡ።');
      delete pendingDepositStep[fromId];
      const rec = createDepositRequest(fromId, formatTelegramDisplayName(msg.from, 'Player'), amount, 'Telegram Deposit');
      return bot.sendMessage(msg.chat.id, `⏳ ተልኳል (${amount} Birr) Ref: ${rec.id}`).catch(() => {});
    }
    if (pendingWithdrawStep[fromId]) {
      const st = pendingWithdrawStep[fromId];
      if (st.step === 'amount') {
        const amount = parseFloat(msg.text.trim());
        if (isNaN(amount) || amount < 10) return bot.sendMessage(msg.chat.id, 'ቢያንስ 10 Birr።');
        if (ensureUser(fromId).balance < amount) return bot.sendMessage(msg.chat.id, 'በቂ ባላንስ የለም።');
        pendingWithdrawStep[fromId] = { step: 'phone', amount };
        return bot.sendMessage(msg.chat.id, '📱 ስልክ (09XXXXXXXX) ይጻፉ፡');
      }
      if (st.step === 'phone') {
        delete pendingWithdrawStep[fromId];
        const res = createWithdrawRequest(fromId, formatTelegramDisplayName(msg.from, 'Player'), st.amount, msg.text.trim());
        return bot.sendMessage(msg.chat.id, res.ok ? `⏳ ወጪ ተልኳል Ref: ${res.withdrawal.id}` : `❌ ${res.error}`).catch(() => {});
      }
    }
  });
}

// --- CASINO & VIRTUAL ENGINE (SERVER-VERIFIED) ---
const activeMinesSessions = {};

function recordCasinoPlay(userId, game, bet, payout, summary) {
  const key = String(userId);
  const u = ensureUser(key);
  const b = Number(bet);
  const p = Number(payout);
  db.ledger.casinoVolume = Number((Number(db.ledger.casinoVolume || 0) + b).toFixed(2));
  db.ledger.casinoProfit = Number((Number(db.ledger.casinoProfit || 0) + (b - p)).toFixed(2));
  if (!db.casinoHistory[key]) db.casinoHistory[key] = [];
  db.casinoHistory[key].unshift({
    id: 'C' + Date.now() + Math.floor(Math.random() * 99),
    game, bet: b, payout: p, summary,
    time: new Date().toLocaleTimeString()
  });
  db.casinoHistory[key] = db.casinoHistory[key].slice(0, 30);
  writeDbNow();
  io.to(`user_${key}`).emit('balance_update', u.balance);
  io.to(`user_${key}`).emit('casino_history', db.casinoHistory[key]);
}

function playDice(userId, bet, target) {
  const key = String(userId);
  const u = ensureUser(key);
  const amt = Number(bet);
  const tgt = Math.max(10, Math.min(90, Number(target) || 50));
  if (isNaN(amt) || amt < 5) return { ok: false, error: 'ቢያንስ 5 Birr።' };
  if (u.balance < amt) return { ok: false, error: 'በቂ ባላንስ የለም።' };
  u.balance = Number((u.balance - amt).toFixed(2));
  const roll = Number((crypto.randomInt(0, 10000) / 100).toFixed(2));
  const win = roll < tgt;
  const mult = win ? Number((95 / tgt).toFixed(2)) : 0;
  const payout = win ? Number((amt * mult).toFixed(2)) : 0;
  u.balance = Number((u.balance + payout).toFixed(2));
  recordCasinoPlay(key, 'Dice', amt, payout, `${win ? 'WIN' : 'LOSS'} roll ${roll} (<${tgt})`);
  return { ok: true, roll, win, mult, payout, balance: u.balance };
}

function playCrash(userId, bet, cashoutAt) {
  const key = String(userId);
  const u = ensureUser(key);
  const amt = Number(bet);
  const target = Math.max(1.1, Math.min(20, Number(cashoutAt) || 2.0));
  if (isNaN(amt) || amt < 5) return { ok: false, error: 'ቢያንስ 5 Birr።' };
  if (u.balance < amt) return { ok: false, error: 'በቂ ባላንስ የለም።' };
  u.balance = Number((u.balance - amt).toFixed(2));
  const r = crypto.randomInt(1, 10000) / 10000;
  const crashPoint = Number(Math.max(1.0, Math.min(25, 0.96 / (1 - r * 0.96))).toFixed(2));
  const win = crashPoint >= target;
  const payout = win ? Number((amt * target).toFixed(2)) : 0;
  u.balance = Number((u.balance + payout).toFixed(2));
  recordCasinoPlay(key, 'Crash', amt, payout, `${win ? 'CASHED' : 'CRASH'} @${crashPoint}x (target ${target}x)`);
  return { ok: true, crashPoint, target, win, payout, balance: u.balance };
}

function playSpin(userId, bet) {
  const key = String(userId);
  const u = ensureUser(key);
  const amt = Number(bet);
  if (isNaN(amt) || amt < 5) return { ok: false, error: 'ቢያንስ 5 Birr።' };
  if (u.balance < amt) return { ok: false, error: 'በቂ ባላንስ የለም።' };
  u.balance = Number((u.balance - amt).toFixed(2));
  const slices = [
    { label: '0x', mult: 0 }, { label: '1.2x', mult: 1.2 }, { label: '0.5x', mult: 0.5 },
    { label: '2x', mult: 2 }, { label: '0x', mult: 0 }, { label: '3x', mult: 3 },
    { label: '1.5x', mult: 1.5 }, { label: '5x', mult: 5 }
  ];
  const idx = crypto.randomInt(0, slices.length);
  const pick = slices[idx];
  const payout = Number((amt * pick.mult).toFixed(2));
  u.balance = Number((u.balance + payout).toFixed(2));
  recordCasinoPlay(key, 'Spin Wheel', amt, payout, `${pick.label}`);
  return { ok: true, index: idx, slice: pick, payout, balance: u.balance };
}

function startMines(userId, bet, minesCount = 4) {
  const key = String(userId);
  const u = ensureUser(key);
  const amt = Number(bet);
  const mCount = Math.max(2, Math.min(10, Number(minesCount) || 4));
  if (isNaN(amt) || amt < 5) return { ok: false, error: 'ቢያንስ 5 Birr።' };
  if (u.balance < amt) return { ok: false, error: 'በቂ ባላንስ የለም።' };
  u.balance = Number((u.balance - amt).toFixed(2));
  const mines = new Set();
  while (mines.size < mCount) mines.add(crypto.randomInt(0, 25));
  activeMinesSessions[key] = { bet: amt, minesCount: mCount, mines: Array.from(mines), revealed: [], active: true };
  writeDbNow();
  io.to(`user_${key}`).emit('balance_update', u.balance);
  return { ok: true, bet: amt, minesCount: mCount, balance: u.balance };
}

function revealMines(userId, cell) {
  const key = String(userId);
  const sess = activeMinesSessions[key];
  if (!sess || !sess.active) return { ok: false, error: 'ንቁ Mines ጨዋታ የለም።' };
  const idx = Number(cell);
  if (idx < 0 || idx > 24 || sess.revealed.includes(idx)) return { ok: false, error: 'የተከፈተ ሳጥን ነው።' };
  if (sess.mines.includes(idx)) {
    sess.active = false;
    recordCasinoPlay(key, 'Mines', sess.bet, 0, `BOOM @${idx + 1}`);
    return { ok: true, boom: true, mines: sess.mines, balance: ensureUser(key).balance };
  }
  sess.revealed.push(idx);
  const safeSteps = sess.revealed.length;
  const mult = Number((1 + safeSteps * (sess.minesCount * 0.14)).toFixed(2));
  const potential = Number((sess.bet * mult).toFixed(2));
  return { ok: true, boom: false, revealed: sess.revealed, mult, potential };
}

function cashoutMines(userId) {
  const key = String(userId);
  const sess = activeMinesSessions[key];
  if (!sess || !sess.active || !sess.revealed.length) return { ok: false, error: 'Cash out ለማድረግ ቢያንስ 1 ሳጥን ይክፈቱ።' };
  sess.active = false;
  const mult = Number((1 + sess.revealed.length * (sess.minesCount * 0.14)).toFixed(2));
  const payout = Number((sess.bet * mult).toFixed(2));
  const u = ensureUser(key);
  u.balance = Number((u.balance + payout).toFixed(2));
  recordCasinoPlay(key, 'Mines', sess.bet, payout, `CASHOUT ${mult}x`);
  return { ok: true, payout, mult, mines: sess.mines, balance: u.balance };
}

const virtualState = {
  raceId: 1,
  runners: ['⚡ Bolt', '🔥 Blaze', '🌪️ Storm', '💎 Nova', '🦁 Leo', '🐺 Rex'],
  odds: { 0: 2.2, 1: 3.1, 2: 3.8, 3: 4.5, 4: 5.2, 5: 6.4 },
  bets: {}, // userId -> { runnerIndex, amount }
  lastResult: null
};

function playVirtualRace(userId, runnerIndex, bet) {
  const key = String(userId);
  const u = ensureUser(key);
  const amt = Number(bet);
  const rIdx = Number(runnerIndex);
  if (isNaN(amt) || amt < 5) return { ok: false, error: 'ቢያንስ 5 Birr።' };
  if (rIdx < 0 || rIdx > 5) return { ok: false, error: 'ተወዳዳሪ ይምረጡ።' };
  if (u.balance < amt) return { ok: false, error: 'በቂ ባላንስ የለም።' };
  u.balance = Number((u.balance - amt).toFixed(2));
  const scores = virtualState.runners.map((_, i) => crypto.randomInt(50, 100) + (6 - i) * 2);
  const winnerIdx = scores.indexOf(Math.max(...scores));
  const odd = virtualState.odds[rIdx] || 2.5;
  const win = winnerIdx === rIdx;
  const payout = win ? Number((amt * odd).toFixed(2)) : 0;
  u.balance = Number((u.balance + payout).toFixed(2));
  virtualState.lastResult = {
    raceId: virtualState.raceId++,
    winnerIndex: winnerIdx,
    winnerName: virtualState.runners[winnerIdx],
    scores
  };
  recordCasinoPlay(key, 'Virtual Race', amt, payout, `${virtualState.runners[rIdx]} vs ${virtualState.lastResult.winnerName}`);
  return { ok: true, result: virtualState.lastResult, win, payout, balance: u.balance };
}

// --- BINGO ROOMS ---
const rooms = {};
const cardLocks = new Set();
[5, 10, 20, 50, 100].forEach(stake => {
  rooms[stake] = { stake, roundId: 1, status: 'countdown', countdown: PICK_SECONDS, takenCards: {}, players: {}, calledNumbers: [], totalPot: 0, prizePool: 0, commissionCut: 0, winningCard: null, lastWinner: null, timer: null, caller: null, resetTimer: null };
});
function roomSnapshot(room) {
  return {
    stake: room.stake, roundId: room.roundId, totalCards: TOTAL_CARDS, status: room.status,
    countdown: room.countdown, takenCards: room.takenCards, players: room.players,
    calledNumbers: room.calledNumbers, totalPot: room.totalPot, prizePool: room.prizePool,
    commissionCut: room.commissionCut, winningCard: room.winningCard, lastWinner: room.lastWinner
  };
}
function broadcastRoom(stake) { io.to(`room_${stake}`).emit('room_state', roomSnapshot(rooms[stake])); }

function startCountdown(stake) {
  const room = rooms[stake];
  if (room.timer) clearInterval(room.timer);
  if (room.caller) { clearInterval(room.caller); room.caller = null; }
  room.status = 'countdown'; room.countdown = PICK_SECONDS; broadcastRoom(stake);
  room.timer = setInterval(() => {
    room.countdown--;
    io.to(`room_${stake}`).emit('countdown', { stake, countdown: room.countdown });
    if (room.countdown <= 0) { clearInterval(room.timer); room.timer = null; startAutoGame(stake); }
  }, 1000);
}

function startAutoGame(stake) {
  const room = rooms[stake];
  if (!Object.keys(room.takenCards).length) {
    const pickNo = 1 + Math.floor(Math.random() * TOTAL_CARDS);
    room.players['auto_bot'] = { telegramId: 'auto_bot', name: '@TareBingoBot', cards: [generateCardByNumber(pickNo)] };
    room.takenCards[pickNo] = { telegramId: 'auto_bot', name: '@TareBingoBot' };
  }
  room.status = 'playing'; room.calledNumbers = []; room.winningCard = null;
  db.ledger.commission = Number((db.ledger.commission + room.commissionCut).toFixed(2));
  saveDb(); broadcastRoom(stake);
  const pool = Array.from({ length: 75 }, (_, i) => i + 1).sort(() => Math.random() - 0.5);
  room.caller = setInterval(() => {
    if (room.status !== 'playing') { clearInterval(room.caller); room.caller = null; return; }
    if (!pool.length) { clearInterval(room.caller); room.caller = null; return finishRound(stake, null); }
    const num = pool.pop(); room.calledNumbers.push(num);
    const calledSet = new Set(room.calledNumbers);
    let winnerInfo = null;
    for (const p of Object.values(room.players)) {
      for (const c of p.cards) {
        const hit = checkBingoPattern(c.grid, calledSet);
        if (hit) {
          const winnerName = p.telegramId === 'auto_bot' ? '@TareBingoBot' : ensureUser(p.telegramId, p.name).name;
          winnerInfo = { telegramId: p.telegramId, name: winnerName, cardNum: c.number, grid: c.grid, pattern: hit.pattern, cells: hit.cells };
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
  const room = rooms[stake]; room.status = 'finished'; const prize = room.prizePool;
  if (winnerInfo) {
    if (winnerInfo.telegramId !== 'auto_bot') {
      const u = ensureUser(winnerInfo.telegramId, winnerInfo.name);
      u.balance = Number((u.balance + prize).toFixed(2));
      writeDbNow();
      io.to(`user_${winnerInfo.telegramId}`).emit('balance_update', u.balance);
    }
    room.winningCard = { ...winnerInfo, prize };
    room.lastWinner = { name: winnerInfo.name, cardNum: winnerInfo.cardNum, pattern: winnerInfo.pattern, prize, roundId: room.roundId };
    io.to(`room_${stake}`).emit('winner_announced', { stake, winner: room.lastWinner });
  }
  broadcastRoom(stake);
  if (room.resetTimer) clearTimeout(room.resetTimer);
  room.resetTimer = setTimeout(() => {
    room.roundId += 1; room.takenCards = {}; room.players = {}; room.calledNumbers = [];
    room.totalPot = 0; room.prizePool = 0; room.commissionCut = 0; room.winningCard = null;
    startCountdown(stake);
  }, 5000);
}

app.get('/health', (req, res) => res.json({ ok: true, webappUrl: WEBAPP_URL, dbFile: DB_FILE }));
app.get('/api/user/:id', (req, res) => {
  const u = ensureUser(req.params.id);
  res.json({ ok: true, id: String(req.params.id), name: u.name, phone: u.phone || '', balance: u.balance, gamesPlayed: u.gamesPlayed, deposits: u.deposits, withdrawals: u.withdrawals, casinoHistory: db.casinoHistory[String(req.params.id)] || [] });
});
app.post('/api/phone', (req, res) => {
  const { userId, name, phone } = req.body || {};
  if (!userId || !phone) return res.status(400).json({ ok: false, error: 'Phone required' });
  const u = ensureUser(userId, name || 'Player', String(phone).trim());
  writeDbNow(); emitUserProfile(userId);
  res.json({ ok: true, phone: u.phone });
});
app.post('/api/deposit', (req, res) => {
  const { userId, name, amount, sms } = req.body || {};
  const amt = Number(amount);
  if (!userId || isNaN(amt) || amt < 5) return res.status(400).json({ ok: false, error: 'ቢያንስ 5 Birr ያስገቡ።' });
  res.json({ ok: true, deposit: createDepositRequest(userId, name, amt, sms) });
});
app.post('/api/withdraw', (req, res) => {
  const { userId, name, amount, phone } = req.body || {};
  if (!userId) return res.status(400).json({ ok: false, error: 'User ID ያስፈልጋል።' });
  const r = createWithdrawRequest(userId, name, amount, phone);
  if (!r.ok) return res.status(400).json(r);
  res.json(r);
});
app.post('/api/deposit/approve', (req, res) => {
  const { depId, adminId } = req.body || {};
  if (String(adminId || '') !== ADMIN_ID) return res.status(403).json({ ok: false, error: 'Admin only' });
  const dep = db.deposits[depId];
  if (!dep || dep.status !== 'pending') return res.status(404).json({ ok: false, error: 'Pending deposit not found' });
  dep.status = 'approved';
  if (dep.sms) db.usedSmsRefs[dep.sms.toUpperCase()] = depId;
  creditUserBalance(dep.userId, dep.amount, dep);
  if (bot) bot.sendMessage(dep.userId, `✅ ዲፖዚትዎ (${dep.amount} Birr) ጸድቋል! ባላንስ: ${db.users[dep.userId].balance.toFixed(2)}`).catch(() => {});
  res.json({ ok: true, balance: db.users[dep.userId].balance, deposit: dep });
});
app.post('/api/deposit/reject', (req, res) => {
  const { depId, adminId } = req.body || {};
  if (String(adminId || '') !== ADMIN_ID) return res.status(403).json({ ok: false, error: 'Admin only' });
  const dep = db.deposits[depId];
  if (!dep || dep.status !== 'pending') return res.status(404).json({ ok: false, error: 'Pending deposit not found' });
  dep.status = 'rejected';
  const u = ensureUser(dep.userId, dep.name);
  const idx = u.deposits.findIndex(d => d.id === dep.id);
  if (idx >= 0) u.deposits[idx].status = 'Rejected';
  writeDbNow(); io.to(`user_${dep.userId}`).emit('deposits_update', u.deposits);
  if (bot) bot.sendMessage(dep.userId, `❌ ዲፖዚትዎ (${dep.amount} Birr) አልጸደቀም።`).catch(() => {});
  res.json({ ok: true, deposit: dep });
});

app.post('/api/casino/play', (req, res) => {
  const { userId, game, bet, target, cashoutAt, minesCount, cell } = req.body || {};
  if (!userId) return res.status(400).json({ ok: false, error: 'User required' });
  let r;
  if (game === 'dice') r = playDice(userId, bet, target);
  else if (game === 'crash') r = playCrash(userId, bet, cashoutAt);
  else if (game === 'spin') r = playSpin(userId, bet);
  else if (game === 'mines_start') r = startMines(userId, bet, minesCount);
  else if (game === 'mines_reveal') r = revealMines(userId, cell);
  else if (game === 'mines_cashout') r = cashoutMines(userId);
  else return res.status(400).json({ ok: false, error: 'Unknown game' });
  if (!r.ok) return res.status(400).json(r);
  res.json(r);
});

app.get('/api/virtual/state', (req, res) => res.json({ ok: true, virtual: virtualState }));
app.post('/api/virtual/bet', (req, res) => {
  const { userId, runnerIndex, bet } = req.body || {};
  if (!userId) return res.status(400).json({ ok: false, error: 'User required' });
  const r = playVirtualRace(userId, runnerIndex, bet);
  if (!r.ok) return res.status(400).json(r);
  res.json(r);
});

io.on('connection', (socket) => {
  socket.on('auth', ({ initData, devUser }) => {
    const tgUser = verifyInitData(initData) || devUser;
    if (!tgUser || !tgUser.id) return;
    const id = String(tgUser.id);
    const displayName = formatTelegramDisplayName(tgUser, 'Player');
    const u = ensureUser(id, displayName);
    saveDb(); socket.data.telegramId = id; socket.join(`user_${id}`);
    socket.emit('user_data', { id, name: u.name, phone: u.phone || '', balance: u.balance, gamesPlayed: u.gamesPlayed, deposits: u.deposits, withdrawals: u.withdrawals, depositPhone: DEPOSIT_PHONE });
    socket.emit('casino_history', db.casinoHistory[id] || []);
  });
  socket.on('join_room', (stake) => { const room = rooms[Number(stake)]; if (!room) return; socket.join(`room_${room.stake}`); socket.emit('room_state', roomSnapshot(room)); });
  socket.on('select_card', ({ stake, cardNumber }) => {
    const id = socket.data.telegramId; const room = rooms[Number(stake)]; const cardNo = Number(cardNumber); const user = ensureUser(id);
    if (!id || !room) return socket.emit('error_msg', 'መጀመሪያ ይግቡ።');
    if (room.status !== 'countdown') return socket.emit('error_msg', 'ዙሩ ተጀምሯል።');
    if (!Number.isInteger(cardNo) || cardNo < 1 || cardNo > TOTAL_CARDS) return socket.emit('error_msg', '1-600 ይምረጡ።');
    const lockKey = `${room.stake}_${cardNo}`;
    if (cardLocks.has(lockKey)) return socket.emit('error_msg', 'ሌላ ተጫዋች እየመረጠው ነው።');
    cardLocks.add(lockKey);
    try {
      if (room.takenCards[cardNo]) return socket.emit('error_msg', `ካርቴላ #${cardNo} ተይዟል።`);
      if (user.balance < room.stake) return socket.emit('error_msg', `በቂ ባላንስ የለዎትም (${room.stake} Birr ያስፈልጋል)።`);
      user.balance = Number((user.balance - room.stake).toFixed(2));
      user.gamesPlayed = (user.gamesPlayed || 0) + 1;
      if (!room.players[id]) room.players[id] = { telegramId: id, name: user.name, cards: [] };
      room.players[id].cards.push(generateCardByNumber(cardNo));
      room.takenCards[cardNo] = { telegramId: id, name: user.name };
      const humanCount = Object.values(room.takenCards).filter(t => t.telegramId !== 'auto_bot').length;
      room.totalPot = Number((humanCount * room.stake).toFixed(2));
      room.commissionCut = Number((room.totalPot * COMMISSION_RATE).toFixed(2));
      room.prizePool = Number((room.totalPot - room.commissionCut).toFixed(2));
      writeDbNow();
      io.to(`user_${id}`).emit('balance_update', user.balance);
      broadcastRoom(room.stake);
    } finally { cardLocks.delete(lockKey); }
  });
});

const PORT = process.env.PORT || 3000;
(async () => {
  try {
    if (bot) {
      await bot.deleteWebHook({ drop_pending_updates: false });
      const me = await bot.getMe();
      console.log(`Bot connected: @${me.username} (${me.id}) -> ${WEBAPP_URL}`);
      if (WEBAPP_URL.startsWith('https://')) {
        await bot.setChatMenuButton({ menu_button: { type: 'web_app', text: '▶️ Play', web_app: { url: WEBAPP_URL } } });
      }
    }
  } catch (e) { console.error('[BOT_INIT_ERR]', e.message); }
  Object.keys(rooms).forEach(stake => startCountdown(Number(stake)));
  server.listen(PORT, '0.0.0.0', () => console.log(`Tare Bingo AUTO Server running on port ${PORT} (DB: ${DB_FILE})`));
})();
