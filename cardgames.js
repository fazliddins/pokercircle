// ═══════════════════════════ 108 и Бура ═══════════════════════════
// Общий «карточный стол» (места, боты, чат, ставки, таймеры) и два движка поверх него.
// Ставки: каждый ставит одинаково; проигравшие теряют ставку, победители её делят.
'use strict';

const SUITS = ['s', 'h', 'd', 'c'];
const SUIT_RU = { s: '♠', h: '♥', d: '♦', c: '♣' };
const RANK_RU = r => ({ 11: 'В', 12: 'Д', 13: 'К', 14: 'Т' }[r] || String(r));
const cardTxt = c => RANK_RU(c.r) + SUIT_RU[c.s];
const sameCard = (a, b) => a && b && a.r === b.r && a.s === b.s;
const BOT_NAMES = ['Артём', 'Вадим', 'Олег', 'Ирина', 'Макс', 'Дима', 'Тимур', 'Рустам', 'Жасур', 'Нодир', 'Алишер', 'Камила', 'Санжар', 'Диёра', 'Шерзод', 'Азиз', 'Лола', 'Фарход'];
const GAME_RU = { '108': '108', bura: 'Бура' };

function deck36() {
  const d = [];
  for (const s of SUITS) for (let r = 6; r <= 14; r++) d.push({ r, s });
  shuffle(d); return d;
}
function shuffle(d) { for (let i = d.length - 1; i > 0; i--) { const j = Math.floor(Math.random() * (i + 1)); [d[i], d[j]] = [d[j], d[i]]; } return d; }
function perms(n) {
  const out = [], a = [...Array(n).keys()];
  const rec = k => { if (k === n) return out.push([...a]); for (let i = k; i < n; i++) { [a[k], a[i]] = [a[i], a[k]]; rec(k + 1); [a[k], a[i]] = [a[i], a[k]]; } };
  rec(0); return out;
}
const PERMS = [[], perms(1), perms(2), perms(3), perms(4)];

module.exports = function createCardGames(api) {
  const { send, clients, Wallet, broadcastLobby, clean, pick, avatars, profiles, saveProfiles } = api;
  const rooms = new Map();
  const TURN_MS = 30000, NEXT_MS = 9000;

  function newId(type) { const p = type === 'bura' ? 'B' : 'S'; let id; do { id = p + (100 + Math.floor(Math.random() * 900)); } while (rooms.has(id)); return id; }

  // ═══════════ общий стол ═══════════
  class CardRoom {
    constructor(o, type) {
      this.type = type; this.id = newId(type);
      this.name = o.name; this.password = o.password || '';
      this.maxSeats = Math.max(2, Math.min(type === 'bura' ? 4 : 6, +o.maxSeats || 4));
      this.stake = Math.max(0, Math.min(1e7, Math.floor(+o.stake || 0)));
      this.hostPid = o.hostPid;
      this.seats = new Array(this.maxSeats).fill(null);
      this.g = null; this.chat = []; this.timer = null; this.botTimer = null; this.nextAt = 0; this.gameNo = 0;
      this.lastResult = null; this.emptySince = 0;
    }
    conns() { return [...clients].filter(c => c.cgRoom === this.id); }
    seatOf(pid) { return this.seats.findIndex(p => p && p.pid === pid); }
    summary() {
      return {
        id: this.id, game: this.type, name: this.name, isPrivate: !!this.password, variant: this.variantLabel(), stake: this.stake,
        players: this.seats.filter(Boolean).length, maxSeats: this.maxSeats, playing: this.playing(),
        names: this.seats.filter(Boolean).map(p => p.name), bots: this.seats.filter(p => p && p.bot).length
      };
    }
    variantLabel() { return ''; }
    playing() { return !!(this.g && !this.g.over); }
    pushChat(m) { m.time = Date.now(); this.chat.push(m); if (this.chat.length > 120) this.chat.shift(); for (const c of this.conns()) send(c, 'cgChat', m); }
    info(text) { this.pushChat({ from: 'Стол', text, system: true }); }
    nm(i) { const g = this.g; return (g && g.players[i] && g.players[i].name) || (this.seats[i] && this.seats[i].name) || '—'; }

    sit(c, seat) {
      const u = c.user;
      if (this.seatOf(u.pid) >= 0) return 'Вы уже за столом';
      if (seat == null || seat < 0) seat = this.seats.findIndex(x => !x);
      if (seat < 0 || seat >= this.maxSeats || this.seats[seat]) return 'Место занято';
      if (this.playing()) return 'Идёт партия — сядете в следующую';
      if (this.stake && Wallet.bal(u.pid) < this.stake) return `Для этого стола нужно ${this.stake.toLocaleString('ru-RU')} фишек на балансе`;
      this.seats[seat] = { pid: u.pid, name: u.name, avatar: u.avatar, photo: u.photo || '', connected: true, bot: null };
      this.info(`${u.name} садится за стол`);
      this.changed(); this.scheduleStart();
      return null;
    }
    addBots(n) {
      let added = 0;
      for (let k = 0; k < n; k++) {
        const free = this.seats.map((p, i) => (p ? -1 : i)).filter(i => i >= 0);
        if (free.length <= (this.seats.some(p => p && !p.bot) ? 0 : 1)) break;
        if (this.playing()) break;
        const used = new Set(this.seats.filter(Boolean).map(p => p.name));
        let name, t = 0; do { name = pick(BOT_NAMES); } while (used.has(name) && ++t < 40);
        const av = pick(avatars.filter(a => !this.seats.some(q => q && q.avatar === a))) || pick(avatars);
        this.seats[free[0]] = { pid: 'bot:' + Math.random().toString(36).slice(2, 9), name, avatar: av, photo: '', connected: true, bot: {} };
        added++;
      }
      if (added) { this.changed(); this.scheduleStart(); }
      return added;
    }
    stand(pid) {
      const i = this.seatOf(pid); if (i < 0) return;
      const p = this.seats[i];
      if (this.playing() && this.g.order.includes(i) && this.inMatch(i)) {
        this.info(`${p.name} покинул партию — проигрыш`);
        this.onQuit(i);
      }
      this.seats[i] = null;
      this.changed();
      if (this.seats.filter(Boolean).length < 2) { clearTimeout(this.startT); this.nextAt = 0; }
    }
    inMatch() { return true; }

    scheduleStart() {
      if (this.playing()) return;
      clearTimeout(this.startT);
      const ready = this.seats.filter(Boolean);
      if (ready.length < 2 || !ready.some(p => !p.bot)) { this.nextAt = 0; this.changed(); return; }
      this.nextAt = Date.now() + (this.g ? NEXT_MS : 5000);
      this.startT = setTimeout(() => this.start(), this.nextAt - Date.now());
      this.changed();
    }
    start() {
      this.nextAt = 0;
      for (let i = 0; i < this.maxSeats; i++) {
        const p = this.seats[i]; if (!p) continue;
        if (!p.bot && this.stake && !Wallet.charge(p.pid, this.stake)) {
          this.info(`${p.name}: не хватает фишек на ставку — встаёт из-за стола`);
          for (const c of clients) if (c.user && c.user.pid === p.pid) send(c, 'toast', { text: `Не хватает фишек на ставку (${GAME_RU[this.type]})`, err: true });
          this.seats[i] = null;
        }
      }
      const order = this.seats.map((p, i) => (p ? i : -1)).filter(i => i >= 0);
      if (order.length < 2 || !order.some(i => !this.seats[i].bot)) {
        for (const i of order) if (!this.seats[i].bot && this.stake) Wallet.credit(this.seats[i].pid, this.stake);
        this.changed(); return;
      }
      for (const i of order) if (!this.seats[i].bot && this.stake) Wallet.inPlay(this.seats[i].pid, 'cg' + this.id, this.stake);
      this.gameNo++;
      const players = {};
      for (const i of order) { const p = this.seats[i]; players[i] = { pid: p.pid, name: p.name, bot: !!p.bot }; }
      this.g = { no: this.gameNo, order, players, over: false, pot: this.stake * order.length, deadline: 0, turn: -1, phase: '', hands: {} };
      this.info(`Новая партия в ${GAME_RU[this.type]}${this.stake ? ` · ставка ${this.stake.toLocaleString('ru-RU')}` : ''}`);
      this.begin();
      this.sfx('deal');
      this.step();
    }
    // победители делят ставки проигравших
    finishMatch(winners, losers, text) {
      const g = this.g; if (!g || g.over) return;
      g.over = true; g.turn = -1; clearTimeout(this.timer); clearTimeout(this.botTimer); clearTimeout(this.phaseT);
      const res = { winners: winners.map(i => this.nm(i)), losers: losers.map(i => this.nm(i)), pays: [], text };
      if (this.stake) {
        if (!winners.length) { for (const i of g.order) { const p = g.players[i]; if (!p.bot) Wallet.credit(p.pid, this.stake); } }
        else {
          const lost = this.stake * losers.length;
          const share = Math.floor(lost / winners.length), rest = lost - share * winners.length;
          winners.forEach((i, k) => {
            const p = g.players[i], amt = share + (k === 0 ? rest : 0);
            if (!p.bot) Wallet.credit(p.pid, this.stake + amt);
            res.pays.push({ name: p.name, amt });
          });
        }
        for (const i of g.order) { const p = g.players[i]; if (!p.bot) Wallet.inPlay(p.pid, 'cg' + this.id, 0); }
      }
      for (const i of g.order) {
        const p = g.players[i]; if (p.bot) continue;
        const pr = profiles.get(String(p.pid).slice(2)); if (!pr) continue;
        pr.cg = pr.cg || {}; const st = pr.cg[this.type] = pr.cg[this.type] || { games: 0, wins: 0 };
        st.games++; if (winners.includes(i)) st.wins++;
      }
      saveProfiles();
      this.lastResult = res;
      this.info(text);
      this.sfx('win');
      this.changed();
      setTimeout(() => { if (this.g === g) this.scheduleStart(); }, 1500);
    }
    // после каждого хода
    step() {
      const g = this.g; if (!g || g.over) { this.changed(); return; }
      clearTimeout(this.timer);
      const i = g.turn;
      if (i >= 0 && g.players[i]) {
        const p = this.seats[i];
        const human = p && !p.bot && p.connected;
        const ms = human ? TURN_MS : p && p.bot ? 15000 : 4000;
        g.deadline = Date.now() + ms;
        this.timer = setTimeout(() => { if (this.g === g && !g.over && g.turn === i) { this.autoMove(i); this.step(); } }, ms);
      } else g.deadline = 0;
      this.changed();
      this.botsThink();
    }
    botsThink() {
      clearTimeout(this.botTimer);
      const g = this.g; if (!g || g.over) return;
      const who = this.botActor(); if (who < 0) return;
      this.botTimer = setTimeout(() => {
        if (this.g !== g || g.over) return;
        const w = this.botActor(); if (w < 0) return;
        try { this.botMove(w); } catch (e) { console.error('cg bot', e); this.autoMove(w); }
        this.step();
      }, 650 + Math.random() * 900);
    }
    botActor() { const g = this.g, i = g.turn; return i >= 0 && this.seats[i] && this.seats[i].bot ? i : -1; }
    act(pid, type, d) {
      const g = this.g; if (!g || g.over) return 'Партия не идёт';
      const i = this.seatOf(pid); if (i < 0 || !g.order.includes(i)) return 'Вы не в партии';
      const e = this.move(i, type, d || {});
      if (!e) this.step();
      return e;
    }
    sfx(name) { for (const c of this.conns()) send(c, 'cgSfx', { name }); }
    stateFor(pid) {
      const g = this.g, my = this.seatOf(pid);
      const seats = this.seats.map((p, i) => p && Object.assign({
        i, name: p.name, avatar: p.avatar, photo: p.photo, bot: !!p.bot, connected: p.connected,
        inGame: !!(g && !g.over && g.order.includes(i)), turn: !!(g && !g.over && g.turn === i),
        count: g && g.hands[i] ? g.hands[i].length : 0
      }, this.seatExtra(i)));
      return {
        id: this.id, type: this.type, name: this.name, variant: this.variantLabel(), stake: this.stake, maxSeats: this.maxSeats,
        isHost: pid === this.hostPid, isPrivate: !!this.password, mySeat: my, seats, now: Date.now(), nextAt: this.nextAt,
        game: g ? Object.assign({ no: g.no, over: g.over, turn: g.turn, phase: g.phase, deadline: g.deadline, pot: g.pot, result: g.over ? this.lastResult : null }, this.gameState(my)) : null,
        you: g && my >= 0 && g.order.includes(my) && !g.over ? this.youState(my) : null
      };
    }
    changed() {
      for (const c of this.conns()) send(c, 'cgState', this.stateFor(c.user.pid));
      broadcastLobby();
    }
    stopAll() { clearTimeout(this.timer); clearTimeout(this.botTimer); clearTimeout(this.startT); clearTimeout(this.phaseT); if (this.g) this.g.over = true; }
  }

  // ═══════════ 108 ═══════════
  // Масть или достоинство в масть; дама — на любую карту с заказом масти.
  // 6 — следующий берёт 2 (можно перекрыть своей 6 — тогда дальше 4…), 7 — берёт 1 (так же),
  // 8 — надо покрыть самому (нечем — тянешь, пока не покроешь), ♠К — следующий берёт 4, туз — следующий пропускает.
  // Взявший штрафные карты пропускает ход. Очки: 6–10 по номиналу, В 2, Д 3, К 4, Т 11;
  // одна дама на руках +20 (♠Д +40); закончил дамой −20 (♠Д −40). Ровно 107 — обнуление; 108 и больше — выбыл.
  const VAL108 = r => (r <= 10 ? r : r === 11 ? 2 : r === 12 ? 3 : r === 13 ? 4 : 11);
  class Room108 extends CardRoom {
    constructor(o) { super(o, '108'); }
    variantLabel() { return 'до 108 очков'; }
    inMatch(i) { return !this.g.out.has(i); }
    begin() {
      const g = this.g;
      g.scores = {}; for (const i of g.order) g.scores[i] = 0;
      g.out = new Set(); g.round = 0; g.dealer = pick(g.order);
      this.newRound(true);
    }
    act108() { return this.g.order.filter(i => !this.g.out.has(i)); }
    next(i) { const g = this.g, o = g.order, k = o.indexOf(i); for (let s = 1; s <= o.length; s++) { const j = o[(k + s) % o.length]; if (!g.out.has(j)) return j; } return i; }
    newRound(first) {
      const g = this.g, act = this.act108();
      g.round++;
      if (!first) {
        // сдаёт тот, у кого больше всего очков
        let best = -1, bs = -Infinity, j = g.dealer;
        for (let s = 0; s < g.order.length; s++) { j = this.next(j); if (g.out.has(j)) continue; if (g.scores[j] > bs) { bs = g.scores[j]; best = j; } }
        g.dealer = best >= 0 ? best : act[0];
      }
      if (g.out.has(g.dealer)) g.dealer = this.next(g.dealer);
      g.deck = deck36(); g.hands = {};
      for (const i of act) g.hands[i] = [];
      for (let k = 0; k < 4; k++) for (const i of act) g.hands[i].push(g.deck.pop());
      g.pile = []; g.top = null; g.suit = null; g.pending = null; g.cover = false; g.drew = null; g.first = true;
      g.turn = g.dealer; g.phase = 'play'; g.roundRes = null;
      this.info(`Раунд ${g.round}. Сдаёт и ходит первым ${this.nm(g.dealer)}`);
    }
    fits(c) { const g = this.g; if (g.first || !g.top) return true; if (c.r === 12) return true; return c.s === g.suit || c.r === g.top.r; }
    playable(i) {
      const g = this.g; if (g.turn !== i || g.phase !== 'play') return [];
      const h = g.hands[i];
      if (g.pending) return h.filter(c => c.r === g.pending.r);
      if (g.drew) return h.filter(c => sameCard(c, g.drew) && this.fits(c));
      return h.filter(c => this.fits(c));
    }
    drawCards(i, n) {
      const g = this.g, got = [];
      for (let k = 0; k < n; k++) {
        if (!g.deck.length && g.pile.length > 1) { const top = g.pile.pop(); g.deck = shuffle(g.pile); g.pile = [top]; this.info('Колода перемешана из сброса'); }
        if (!g.deck.length) break;
        const c = g.deck.pop(); g.hands[i].push(c); got.push(c);
      }
      return got;
    }
    move(i, type, d) {
      const g = this.g;
      if (g.phase !== 'play') return 'Подождите';
      if (g.turn !== i) return 'Сейчас не ваш ход';
      const h = g.hands[i];
      if (type === 'play') {
        const card = d.card, k = h.findIndex(x => sameCard(x, card));
        if (k < 0) return 'Нет такой карты';
        if (!this.playable(i).some(x => sameCard(x, card))) return g.pending ? `Можно только перекрыть ${g.pending.r}-кой или взять` : 'Эта карта не подходит';
        const c = h.splice(k, 1)[0];
        g.pile.push(c); g.top = c; g.first = false; g.drew = null;
        g.suit = c.r === 12 ? (SUITS.includes(d.suit) ? d.suit : this.bestSuit(h)) : c.s;
        this.sfx('card');
        if (c.r === 12) this.info(`${this.nm(i)}: дама, заказ — ${SUIT_RU[g.suit]}`);
        if (g.pending) {                                   // перекрыл шестёрку/семёрку
          g.pending.n += c.r === 6 ? 2 : 1;
          this.info(`${this.nm(i)} перекрывает — следующему брать ${g.pending.n}`);
          if (!h.length) return this.endRound(i, c);
          g.turn = this.next(i); return null;
        }
        if (c.r === 8) { g.cover = true; return null; }    // восьмёрку кроет сам
        g.cover = false;
        if (c.r === 6 || c.r === 7) { g.pending = { r: c.r, n: c.r === 6 ? 2 : 1 }; if (!h.length) return this.endRound(i, c); g.turn = this.next(i); return null; }
        if (c.r === 13 && c.s === 's') {
          const v = this.next(i); const got = this.drawCards(v, 4);
          this.info(`♠К: ${this.nm(v)} берёт ${got.length} и пропускает ход`);
          if (!h.length) return this.endRound(i, c);
          g.turn = this.next(v); return null;
        }
        if (c.r === 14) {
          const v = this.next(i);
          this.info(`Туз: ${this.nm(v)} пропускает ход`);
          if (!h.length) return this.endRound(i, c);
          g.turn = this.next(v); return null;
        }
        if (!h.length) return this.endRound(i, c);
        g.turn = this.next(i); return null;
      }
      if (type === 'take' || (type === 'draw' && g.pending)) {
        if (!g.pending) return 'Нечего брать';
        const got = this.drawCards(i, g.pending.n);
        this.info(`${this.nm(i)} берёт ${got.length} и пропускает ход`);
        g.pending = null; g.turn = this.next(i); this.sfx('deal'); return null;
      }
      if (type === 'draw') {
        if (g.cover) {
          if (this.playable(i).length) return 'Есть чем покрыть восьмёрку';
          const got = this.drawCards(i, 1);
          if (!got.length) { this.info(`${this.nm(i)}: карт больше нет — восьмёрка остаётся`); g.cover = false; g.turn = this.next(i); }
          this.sfx('deal'); return null;
        }
        if (g.drew) return 'Вы уже взяли карту';
        if (this.playable(i).length) return 'Есть чем ходить';
        const got = this.drawCards(i, 1);
        if (!got.length || !this.fits(got[0])) { g.drew = null; g.turn = this.next(i); this.info(`${this.nm(i)} берёт карту и пропускает`); }
        else g.drew = got[0];
        this.sfx('deal'); return null;
      }
      if (type === 'pass') {
        if (!g.drew) return 'Пропустить можно только после взятой карты';
        g.drew = null; g.turn = this.next(i); return null;
      }
      return 'Неизвестный ход';
    }
    bestSuit(h) { const n = {}; for (const c of h) if (c.r !== 12) n[c.s] = (n[c.s] || 0) + VAL108(c.r) + 3; return Object.keys(n).sort((a, b) => n[b] - n[a])[0] || pick(SUITS); }
    handPts(h) { if (h.length === 1 && h[0].r === 12) return h[0].s === 's' ? 40 : 20; return h.reduce((s, c) => s + VAL108(c.r), 0); }
    endRound(w, last) {
      const g = this.g;
      // последняя карта всё равно действует на следующего
      if (g.pending) { const v = this.next(w); this.drawCards(v, g.pending.n); g.pending = null; }
      else if (last.r === 13 && last.s === 's') this.drawCards(this.next(w), 4);
      const res = [];
      for (const i of this.act108()) {
        const add = i === w ? (last.r === 12 ? (last.s === 's' ? -40 : -20) : 0) : this.handPts(g.hands[i]);
        let total = g.scores[i] + add, note = '';
        if (total === 107) { total = 0; note = 'ровно 107 — обнуление!'; }
        if (total >= 108) { g.out.add(i); note = 'выбывает'; }
        g.scores[i] = total;
        res.push({ i, name: this.nm(i), add, total, note, win: i === w, cards: g.hands[i].slice() });
      }
      g.roundRes = res; g.phase = 'between'; g.turn = -1; g.cover = false; g.drew = null;
      this.info(`${this.nm(w)} закончил раунд. ` + res.filter(r => !r.win).map(r => `${r.name} +${r.add}${r.note ? ' (' + r.note + ')' : ''}`).join(', '));
      const left = this.act108();
      if (left.length <= 1) {
        const winner = left.length ? left[0] : res.slice().sort((a, b) => a.total - b.total)[0].i;
        const losers = g.order.filter(i => i !== winner);
        this.finishMatch([winner], losers, `🏆 Победил ${this.nm(winner)} — остальные набрали 108`);
        return null;
      }
      clearTimeout(this.phaseT);
      g.nextRoundAt = Date.now() + 6000;
      this.phaseT = setTimeout(() => { if (this.g === g && !g.over) { this.newRound(false); this.sfx('deal'); this.step(); } }, 6000);
      return null;
    }
    onQuit(i) {
      const g = this.g; g.out.add(i);
      if (g.hands[i]) { g.pile.unshift(...g.hands[i]); g.hands[i] = []; }
      const left = this.act108();
      if (left.length <= 1) return this.finishMatch(left, g.order.filter(j => !left.includes(j)), `🏆 Победил ${this.nm(left[0])}`);
      if (g.turn === i) { g.pending = null; g.cover = false; g.drew = null; g.turn = this.next(i); }
      if (g.dealer === i) g.dealer = this.next(i);
      this.step();
    }
    autoMove(i) {
      const g = this.g;
      for (let guard = 0; guard < 40 && g.turn === i && g.phase === 'play' && !g.over; guard++) {
        if (g.pending) { const p = this.playable(i)[0]; this.move(i, p ? 'play' : 'take', { card: p }); return; }
        const p = this.playable(i)[0];
        if (p) { this.move(i, 'play', { card: p, suit: this.bestSuit(g.hands[i].filter(c => !sameCard(c, p))) }); if (!g.cover || g.turn !== i) return; continue; }
        if (g.drew) { this.move(i, 'pass'); return; }
        this.move(i, 'draw');
        if (!g.cover && !g.drew) return;
      }
    }
    botMove(i) {
      const g = this.g, h = g.hands[i];
      if (g.pending) { const p = this.playable(i)[0]; this.move(i, p ? 'play' : 'take', { card: p }); return; }
      const opts = this.playable(i);
      if (!opts.length) { this.move(i, g.drew ? 'pass' : 'draw'); return; }
      const nxt = this.next(i), nxtCnt = g.hands[nxt].length;
      const score = c => {
        let s = VAL108(c.r);
        const rest = h.filter(x => !sameCard(x, c));
        if (c.r === 12) s = rest.length === 0 ? 50 : rest.length <= 1 ? 18 : -12 + (rest.every(x => x.r === 12) ? 30 : 0);
        if (c.r === 8) s += rest.some(x => x.s === c.s || x.r === 8 || x.r === 12) ? 4 : -25;
        if ((c.r === 6 || c.r === 7 || c.r === 14 || (c.r === 13 && c.s === 's')) && nxtCnt <= 3) s += 8;
        if (c.r === 13 && c.s === 's') s += 4;
        return s + Math.random() * 2;
      };
      const c = opts.sort((a, b) => score(b) - score(a))[0];
      this.move(i, 'play', { card: c, suit: this.bestSuit(h.filter(x => !sameCard(x, c))) });
    }
    seatExtra(i) { const g = this.g; return g && g.scores ? { score: g.scores[i] != null ? g.scores[i] : null, out: g.out.has(i), dealer: g.dealer === i } : {}; }
    gameState() {
      const g = this.g;
      return { round: g.round, top: g.top, suit: g.suit, pending: g.pending, cover: g.cover, deck: g.deck ? g.deck.length : 0, pile: g.pile ? g.pile.length : 0, dealer: g.dealer, roundRes: g.roundRes, nextRoundAt: g.phase === 'between' ? g.nextRoundAt : 0, first: g.first };
    }
    youState(my) {
      const g = this.g; if (g.out.has(my)) return { hand: [], out: true };
      const mine = g.turn === my && g.phase === 'play';
      const pl = this.playable(my);
      return {
        hand: g.hands[my] || [], playable: pl, myTurn: mine,
        canTake: mine && !!g.pending, canDraw: mine && !g.pending && !g.drew && !pl.length, canPass: mine && !!g.drew, cover: mine && g.cover
      };
    }
  }

  // ═══════════ Бура ═══════════
  // 36 карт, по 4. Козырь — открытая нижняя карта. Старшинство: Т, 10, К, Д, В, 9, 8, 7, 6.
  // Очки: Т 11, 10 10, К 4, Д 3, В 2 (всего 120). Ходят 1–4 картами одной масти; следующие либо бьют
  // все карты (старшей той же масти или козырем), либо сбрасывают столько же втёмную. Взятку забирает последний побивший.
  // Конец кона — очки считаются: 0 очков +6 штрафа, меньше 31 +4, 31 и больше, но не первый, +2. Ничья — штрафы
  // следующего кона удваиваются. 4 козыря — «бура», можно сходить без очереди. Кто набрал 12 штрафных — проиграл.
  const STR = r => (r === 10 ? 13.5 : r);
  const PTS = r => ({ 14: 11, 10: 10, 13: 4, 12: 3, 11: 2 }[r] || 0);
  class RoomBura extends CardRoom {
    constructor(o) { super(o, 'bura'); this.teams = !!o.teams && this.maxSeats === 4; }
    variantLabel() { return this.teams ? '2 на 2' : 'каждый за себя'; }
    begin() {
      const g = this.g;
      g.teams = this.teams && g.order.length === 4;
      g.side = {}; g.order.forEach((i, k) => { g.side[i] = g.teams ? k % 2 : k; });
      g.pen = {}; for (const i of g.order) g.pen[g.side[i]] = 0;
      g.mult = 1; g.round = 0; g.dealer = g.order[g.order.length - 1];
      this.newRound();
    }
    next(i) { const o = this.g.order; return o[(o.indexOf(i) + 1) % o.length]; }
    newRound() {
      const g = this.g;
      g.round++; g.dealer = this.next(g.dealer);
      g.deck = deck36(); g.trumpCard = g.deck[0]; g.trump = g.trumpCard.s;
      g.hands = {}; g.taken = {};
      for (const i of g.order) { g.hands[i] = []; g.taken[i] = []; }
      let j = g.dealer;
      for (let k = 0; k < 4; k++) for (let s = 0; s < g.order.length; s++) { j = this.next(j); g.hands[j].push(g.deck.pop()); }
      g.trick = null; g.last = null; g.phase = 'lead'; g.turn = this.next(g.dealer); g.roundRes = null;
      this.info(`Кон ${g.round}. Козырь — ${cardTxt(g.trumpCard)}${g.mult > 1 ? ` · штрафы ×${g.mult}` : ''}`);
    }
    beats(a, d) { const t = this.g.trump; if (d.s === a.s) return STR(d.r) > STR(a.r); return d.s === t && a.s !== t; }
    beatsAll(prev, mine) {
      if (prev.length !== mine.length) return false;
      return PERMS[prev.length].some(p => prev.every((a, j) => this.beats(a, mine[p[j]])));
    }
    minHand() { return Math.min(...this.g.order.map(i => this.g.hands[i].length)); }
    hasBura(i) { const h = this.g.hands[i]; return h.length === 4 && h.every(c => c.s === this.g.trump); }
    takeCards(i, cards) {
      const h = this.g.hands[i], out = [];
      for (const c of cards || []) { const k = h.findIndex(x => sameCard(x, c)); if (k < 0) return null; out.push(h.splice(k, 1)[0]); }
      return out;
    }
    hasAll(i, cards) {
      const h = this.g.hands[i].slice();
      for (const c of cards || []) { const k = h.findIndex(x => sameCard(x, c)); if (k < 0) return false; h.splice(k, 1); }
      return true;
    }
    lead(i, cards, bura) {
      const g = this.g;
      const got = this.takeCards(i, cards);
      g.trick = { k: got.length, plays: [{ i, cards: got, open: true, lead: true }], best: 0, bura: !!bura };
      g.queue = []; let j = i; for (let s = 1; s < g.order.length; s++) { j = this.next(j); g.queue.push(j); }
      g.phase = 'respond'; g.turn = g.queue[0]; g.last = null;
      if (bura) this.info(`${this.nm(i)}: «Бура!» — четыре козыря`);
      this.sfx('card');
    }
    move(i, type, d) {
      const g = this.g;
      if (type === 'bura') {
        if (g.phase !== 'lead') return 'Бура объявляется перед ходом';
        if (!this.hasBura(i)) return 'Для буры нужны 4 козыря';
        if (this.minHand() < 4) return 'Сейчас у кого-то меньше 4 карт';
        this.lead(i, g.hands[i].slice(), true); return null;
      }
      if (g.turn !== i) return 'Сейчас не ваш ход';
      const cards = Array.isArray(d.cards) ? d.cards.slice(0, 4) : [];
      if (type === 'lead') {
        if (g.phase !== 'lead') return 'Сейчас не ваш заход';
        if (!cards.length || !this.hasAll(i, cards)) return 'Выберите карты';
        if (!cards.every(c => c.s === cards[0].s)) return 'Ходят картами одной масти';
        if (cards.length > this.minHand()) return `Сейчас можно ходить не больше ${this.minHand()} карт`;
        this.lead(i, cards, this.hasBura(i) && cards.length === 4);
        return null;
      }
      if (type === 'respond') {
        if (g.phase !== 'respond') return 'Сейчас не ваш ход';
        const t = g.trick;
        if (cards.length !== t.k) return `Нужно выложить ${t.k} карт${t.k === 1 ? 'у' : t.k < 5 ? 'ы' : ''}`;
        if (!this.hasAll(i, cards)) return 'Нет таких карт';
        const beat = d.mode === 'beat';
        if (beat && !this.beatsAll(t.plays[t.best].cards, cards)) return 'Этими картами не побить';
        const got = this.takeCards(i, cards);
        t.plays.push({ i, cards: got, open: beat });
        if (beat) t.best = t.plays.length - 1;
        this.sfx('card');
        g.queue.shift();
        if (g.queue.length) { g.turn = g.queue[0]; return null; }
        return this.resolve();
      }
      return 'Неизвестный ход';
    }
    resolve() {
      const g = this.g, t = g.trick, w = t.plays[t.best].i;
      const all = t.plays.flatMap(p => p.cards);
      g.taken[w].push(...all);
      g.phase = 'show'; g.turn = -1;
      g.last = { winner: w, pts: all.reduce((s, c) => s + PTS(c.r), 0) };
      clearTimeout(this.phaseT);
      this.phaseT = setTimeout(() => {
        if (this.g !== g || g.over) return;
        g.trick = null;
        // добор по 4, начиная с забравшего
        let j = w;
        for (let s = 0; s < g.order.length; s++) { const h = g.hands[j]; while (h.length < 4 && g.deck.length) h.push(g.deck.pop()); j = this.next(j); }
        if (!g.deck.length && this.minHand() === 0) { this.endRound(); this.step(); return; }
        g.phase = 'lead'; g.turn = w;
        this.step();
      }, 1700);
      return null;
    }
    sidePlayers(s) { return this.g.order.filter(i => this.g.side[i] === s); }
    sideName(s) { const g = this.g; return g.teams ? this.sidePlayers(s).map(i => this.nm(i)).join(' и ') : this.nm(this.sidePlayers(s)[0]); }
    endRound() {
      const g = this.g;
      const sides = [...new Set(g.order.map(i => g.side[i]))];
      const pts = {}; for (const s of sides) pts[s] = this.sidePlayers(s).reduce((a, i) => a + g.taken[i].reduce((b, c) => b + PTS(c.r), 0), 0);
      const top = Math.max(...sides.map(s => pts[s]));
      const tops = sides.filter(s => pts[s] === top);
      const res = { pts, pen: {}, tie: tops.length > 1, mult: g.mult };
      if (tops.length > 1) {
        g.mult *= 2;
        this.info(`Ничья по очкам (${top}) — штрафы следующего кона ×${g.mult}`);
      } else {
        for (const s of sides) {
          if (s === tops[0]) { res.pen[s] = 0; continue; }
          const p = (pts[s] < 1 ? 6 : pts[s] < 31 ? 4 : 2) * g.mult;
          res.pen[s] = p; g.pen[s] += p;
        }
        this.info(`Кон: ` + sides.map(s => `${this.sideName(s)} ${pts[s]} очк.${res.pen[s] ? ` (+${res.pen[s]} штр.)` : ' — лучший'}`).join(', '));
        g.mult = 1;
      }
      g.roundRes = res; g.phase = 'between'; g.turn = -1; g.trick = null;
      const lostSides = sides.filter(s => g.pen[s] >= 12);
      if (lostSides.length) {
        const losers = g.order.filter(i => lostSides.includes(g.side[i]));
        const winners = g.order.filter(i => !losers.includes(i));
        this.finishMatch(winners, losers, `🏆 ${winners.map(i => this.nm(i)).join(', ')} — победа! ${lostSides.map(s => this.sideName(s)).join(', ')} набрал${g.teams ? 'и' : ''} 12 штрафных`);
        return;
      }
      g.nextRoundAt = Date.now() + 6000;
      clearTimeout(this.phaseT);
      this.phaseT = setTimeout(() => { if (this.g === g && !g.over) { this.newRound(); this.sfx('deal'); this.step(); } }, 6000);
    }
    onQuit(i) {
      const g = this.g, s = g.side[i];
      const losers = g.order.filter(j => g.side[j] === s), winners = g.order.filter(j => g.side[j] !== s);
      this.finishMatch(winners, losers, `🏆 ${winners.map(j => this.nm(j)).join(', ')} — победа (соперник вышел)`);
    }
    cost(c) { return PTS(c.r) * 2 + (c.s === this.g.trump ? 14 : 0) + STR(c.r) / 10; }
    cheapest(h, k) { return h.slice().sort((a, b) => this.cost(a) - this.cost(b)).slice(0, k); }
    bestBeat(i) {
      const g = this.g, t = g.trick, prev = t.plays[t.best].cards, h = g.hands[i];
      let best = null, bc = Infinity;
      const pickK = (start, cur) => {
        if (cur.length === t.k) { if (this.beatsAll(prev, cur)) { const c = cur.reduce((s, x) => s + this.cost(x), 0); if (c < bc) { bc = c; best = cur.slice(); } } return; }
        for (let j = start; j < h.length; j++) { cur.push(h[j]); pickK(j + 1, cur); cur.pop(); }
      };
      pickK(0, []);
      return best ? { cards: best, cost: bc } : null;
    }
    autoMove(i) {
      const g = this.g;
      if (g.phase === 'lead') { this.move(i, 'lead', { cards: this.cheapest(g.hands[i], 1) }); return; }
      if (g.phase === 'respond') { this.move(i, 'respond', { mode: 'give', cards: this.cheapest(g.hands[i], g.trick.k) }); }
    }
    botActor() {
      const g = this.g;
      if (g.phase === 'lead' && this.minHand() >= 4) { const b = g.order.find(i => this.seats[i] && this.seats[i].bot && this.hasBura(i)); if (b != null) return b; }
      return super.botActor();
    }
    botMove(i) {
      const g = this.g, h = g.hands[i];
      if (g.phase === 'lead') {
        if (this.hasBura(i) && this.minHand() >= 4) return this.move(i, 'bura', {});
        if (g.turn !== i) return;
        // заходим мелочью; пару мелких одной масти — вместе
        const plain = h.filter(c => c.s !== g.trump && PTS(c.r) === 0);
        const bySuit = {}; for (const c of plain) (bySuit[c.s] = bySuit[c.s] || []).push(c);
        const grp = Object.values(bySuit).filter(a => a.length >= 2)[0];
        if (grp && this.minHand() >= 2 && Math.random() < 0.5) return this.move(i, 'lead', { cards: grp.slice(0, Math.min(grp.length, this.minHand(), 3)) });
        return this.move(i, 'lead', { cards: this.cheapest(h, 1) });
      }
      if (g.phase !== 'respond' || g.turn !== i) return;
      const t = g.trick, owner = t.plays[t.best].i;
      const mate = g.side[owner] === g.side[i];
      const onTable = t.plays.reduce((s, p) => s + p.cards.reduce((a, c) => a + PTS(c.r), 0), 0);
      if (mate) {
        // взятка у партнёра — подкладываем очки
        const give = h.slice().sort((a, b) => (PTS(b.r) - (b.s === g.trump ? 8 : 0)) - (PTS(a.r) - (a.s === g.trump ? 8 : 0))).slice(0, t.k);
        return this.move(i, 'respond', { mode: 'give', cards: give });
      }
      const b = this.bestBeat(i);
      const usesTrump = b && b.cards.some(c => c.s === g.trump);
      const lateDeck = g.deck.length <= 6;
      if (b && (onTable >= 10 || !usesTrump || lateDeck || (onTable >= 3 && b.cards.every(c => PTS(c.r) < 10)))) return this.move(i, 'respond', { mode: 'beat', cards: b.cards });
      return this.move(i, 'respond', { mode: 'give', cards: this.cheapest(h, t.k) });
    }
    seatExtra(i) {
      const g = this.g; if (!g || !g.side) return {};
      return { side: g.side[i], pen: g.pen[g.side[i]], taken: g.taken[i] ? g.taken[i].length : 0, dealer: g.dealer === i };
    }
    gameState(my) {
      const g = this.g, t = g.trick;
      return {
        round: g.round, trump: g.trump, trumpCard: g.deck && g.deck.length ? g.trumpCard : null, deck: g.deck ? g.deck.length : 0,
        teams: g.teams, mult: g.mult, pen: g.pen, sides: g.order.map(i => g.side[i]),
        sideNames: [...new Set(g.order.map(i => g.side[i]))].map(s => ({ s, name: this.sideName(s), pen: g.pen[s] })),
        trick: t ? { k: t.k, best: t.best, bura: t.bura, plays: t.plays.map(p => ({ i: p.i, open: p.open, lead: !!p.lead, cards: p.open || p.i === my ? p.cards : p.cards.length })) } : null,
        last: g.last, roundRes: g.roundRes, nextRoundAt: g.phase === 'between' ? g.nextRoundAt : 0, maxLead: g.hands && g.hands[g.order[0]] ? this.minHand() : 0
      };
    }
    youState(my) {
      const g = this.g, h = g.hands[my] || [];
      const mine = g.turn === my;
      const myPts = (g.taken[my] || []).reduce((s, c) => s + PTS(c.r), 0);
      return {
        hand: h, myTurn: mine, points: myPts,
        canLead: mine && g.phase === 'lead', maxLead: this.minHand(),
        canBura: g.phase === 'lead' && this.hasBura(my) && this.minHand() >= 4,
        respondK: mine && g.phase === 'respond' ? g.trick.k : 0,
        beatTarget: mine && g.phase === 'respond' ? g.trick.plays[g.trick.best].cards : null,
        canBeat: mine && g.phase === 'respond' ? !!this.bestBeat(my) : false
      };
    }
  }

  // ═══════════ сообщения ═══════════
  function join(c, room) {
    if (c.cgRoom && c.cgRoom !== room.id) leave(c);
    if (api.leaveOthers) api.leaveOthers(c);
    c.cgRoom = room.id; room.emptySince = 0;
    const i = room.seatOf(c.user.pid);
    if (i >= 0) { const p = room.seats[i]; p.connected = true; p.name = c.user.name; p.avatar = c.user.avatar; p.photo = c.user.photo || ''; }
    send(c, 'cgJoined', { id: room.id, type: room.type, chat: room.chat.slice(-60) });
    room.changed();
  }
  function leave(c) {
    const room = rooms.get(c.cgRoom); c.cgRoom = null;
    if (!room) return;
    room.stand(c.user.pid);
    if (!room.conns().length) room.emptySince = Date.now();
    broadcastLobby();
  }
  const R = c => rooms.get(c.cgRoom);
  const handlers = {
    cgCreate(c, d) {
      const type = d.game === 'bura' ? 'bura' : '108';
      const o = { name: clean(d.name, 28) || `${GAME_RU[type]} у ${c.user.name}`, password: clean(d.password, 24), maxSeats: d.maxSeats, stake: d.stake, hostPid: c.user.pid, teams: d.teams };
      const room = type === 'bura' ? new RoomBura(o) : new Room108(o);
      rooms.set(room.id, room);
      join(c, room);
      room.info(`Стол создан: ${GAME_RU[type]}${room.variantLabel() ? ' (' + room.variantLabel() + ')' : ''}${room.stake ? `, ставка ${room.stake.toLocaleString('ru-RU')}` : ', без ставки'}.`);
      const e = room.sit(c, 0); if (e) send(c, 'error', { text: e });
      const nb = Math.max(0, Math.min(room.maxSeats - 1, Math.floor(+d.bots || 0)));
      if (nb) room.addBots(nb);
    },
    cgJoin(c, d) {
      const room = rooms.get(String(d.id || ''));
      if (!room) return send(c, 'error', { text: 'Стол не найден' });
      if (room.password && room.password !== String(d.password || '') && room.seatOf(c.user.pid) < 0 && room.hostPid !== c.user.pid)
        return send(c, 'needPassword', { id: room.id, name: room.name, wrong: !!d.password, game: room.type });
      join(c, room);
    },
    cgLeave(c) { leave(c); send(c, 'cgLeft', {}); },
    cgSit(c, d) { const r = R(c); if (!r) return; const e = r.sit(c, d.seat != null ? +d.seat : null); if (e) send(c, 'error', { text: e }); },
    cgStand(c) { const r = R(c); if (r) r.stand(c.user.pid); },
    cgAct(c, d) { const r = R(c); if (!r) return; const e = r.act(c.user.pid, String(d.type || ''), d); if (e) send(c, 'error', { text: e }); },
    cgBots(c, d) {
      const r = R(c); if (!r) return;
      if (c.user.pid !== r.hostPid) return send(c, 'error', { text: 'Ботов добавляет создатель стола' });
      if (d.action === 'add') { if (!r.addBots(Math.max(1, Math.min(5, +d.count || 1)))) send(c, 'error', { text: 'Нет свободных мест или идёт партия' }); }
      else if (d.action === 'removeAll') { if (r.playing()) return send(c, 'error', { text: 'Дождитесь конца партии' }); r.seats.forEach((p, i) => { if (p && p.bot) r.seats[i] = null; }); r.changed(); }
    },
    cgChat(c, d) {
      const r = R(c); if (!r) return;
      const text = clean(d.text, 200); if (!text) return;
      const now = Date.now(); if (c.lastChat && now - c.lastChat < 400) return; c.lastChat = now;
      r.pushChat({ from: c.user.name, avatar: c.user.avatar, photo: c.user.photo || '', text });
    }
  };
  function onClose(c) {
    if (!c.user || !c.cgRoom) return;
    const r = rooms.get(c.cgRoom); if (!r) return;
    if ([...clients].some(x => x !== c && x.user && x.user.pid === c.user.pid && x.cgRoom === r.id)) return;
    const i = r.seatOf(c.user.pid);
    if (i >= 0) {
      r.seats[i].connected = false; r.changed();
      const pid = c.user.pid;
      setTimeout(() => { const j = r.seatOf(pid); if (j >= 0 && !r.seats[j].connected && !(r.playing() && r.g.order.includes(j))) r.stand(pid); }, 120000);
    }
    if (!r.conns().length) r.emptySince = Date.now();
  }
  setInterval(() => {
    let ch = false;
    for (const [id, r] of rooms) {
      const empty = !r.conns().length && !r.seats.some(p => p && !p.bot);
      if (!empty) { r.emptySince = 0; continue; }
      if (!r.emptySince) r.emptySince = Date.now();
      if (Date.now() - r.emptySince > 20000) { r.stopAll(); rooms.delete(id); ch = true; }
    }
    if (ch) broadcastLobby();
  }, 5000).unref();

  return { rooms, handlers, onClose, leave, Room108, RoomBura, _util: { STR, PTS, VAL108 } };
};
