// ═══════════════════════════ Дурак (подкидной и переводной) ═══════════════════════════
// Колода 36 карт (6…туз), 2–6 игроков, по 6 карт, козырь — нижняя карта колоды.
// Играют на фишки: перед партией каждый ставит одинаковую ставку; дурак её теряет,
// остальные забирают свою ставку назад и делят ставку дурака.
'use strict';

const SUITS = ['s', 'h', 'd', 'c'];
const SUIT_RU = { s: '♠', h: '♥', d: '♦', c: '♣' };
const RANK_RU = r => ({ 11: 'В', 12: 'Д', 13: 'К', 14: 'Т' }[r] || String(r));
const cardTxt = c => RANK_RU(c.r) + SUIT_RU[c.s];
const sameCard = (a, b) => a && b && a.r === b.r && a.s === b.s;

const BOT_NAMES = ['Артём', 'Вадим', 'Олег', 'Ирина', 'Макс', 'Дима', 'Тимур', 'Рустам', 'Жасур', 'Нодир', 'Алишер', 'Камила', 'Санжар', 'Диёра', 'Шерзод', 'Азиз', 'Лола', 'Фарход'];

module.exports = function createDurak(api) {
  const { send, clients, Wallet, broadcastLobby, clean, pick, avatars, profiles, saveProfiles } = api;
  const rooms = new Map();
  const TURN_MS = 30000, ADD_MS = 7000, NEXT_MS = 9000;

  function newId() { let id; do { id = 'D' + (100 + Math.floor(Math.random() * 900)); } while (rooms.has(id)); return id; }
  function deck36() {
    const d = [];
    for (const s of SUITS) for (let r = 6; r <= 14; r++) d.push({ r, s });
    for (let i = d.length - 1; i > 0; i--) { const j = Math.floor(Math.random() * (i + 1)); [d[i], d[j]] = [d[j], d[i]]; }
    return d;
  }

  class DurakRoom {
    constructor(o) {
      this.id = newId(); this.game = 'durak';
      this.name = o.name; this.password = o.password || '';
      this.variant = o.variant === 'perevodnoy' ? 'perevodnoy' : 'podkidnoy';
      this.maxSeats = Math.max(2, Math.min(6, +o.maxSeats || 4));
      this.stake = Math.max(0, Math.min(1e7, Math.floor(+o.stake || 0)));
      this.hostPid = o.hostPid;
      this.seats = new Array(this.maxSeats).fill(null);
      this.g = null; this.chat = []; this.timer = null; this.botTimer = null; this.nextAt = 0; this.gameNo = 0;
      this.lastResult = null; this.emptySince = 0;
    }
    conns() { return [...clients].filter(c => c.dkRoom === this.id); }
    seatOf(pid) { return this.seats.findIndex(p => p && p.pid === pid); }
    summary() {
      return {
        id: this.id, game: 'durak', name: this.name, isPrivate: !!this.password, variant: this.variant, stake: this.stake,
        players: this.seats.filter(Boolean).length, maxSeats: this.maxSeats, playing: !!(this.g && !this.g.over),
        names: this.seats.filter(Boolean).map(p => p.name), bots: this.seats.filter(p => p && p.bot).length
      };
    }
    pushChat(m) { m.time = Date.now(); this.chat.push(m); if (this.chat.length > 120) this.chat.shift(); for (const c of this.conns()) send(c, 'dkChat', m); }
    info(text) { this.pushChat({ from: 'Стол', text, system: true }); }

    // ——— рассадка ———
    sit(c, seat) {
      const u = c.user;
      if (this.seatOf(u.pid) >= 0) return 'Вы уже за столом';
      if (seat == null || seat < 0) seat = this.seats.findIndex(x => !x);
      if (seat < 0 || seat >= this.maxSeats || this.seats[seat]) return 'Место занято';
      if (this.g && !this.g.over) return 'Идёт партия — сядете в следующую';
      if (this.stake && Wallet.bal(u.pid) < this.stake) return `Для этого стола нужно ${this.stake.toLocaleString('ru-RU')} фишек на балансе`;
      this.seats[seat] = { pid: u.pid, name: u.name, avatar: u.avatar, photo: u.photo || '', connected: true, bot: null, hand: [] };
      this.info(`${u.name} садится за стол`);
      this.changed(); this.scheduleStart();
      return null;
    }
    addBots(n, level) {
      let added = 0;
      for (let k = 0; k < n; k++) {
        const free = this.seats.map((p, i) => (p ? -1 : i)).filter(i => i >= 0);
        if (free.length <= (this.seats.some(p => p && !p.bot) ? 0 : 1)) break;
        if (this.g && !this.g.over) break;
        const used = new Set(this.seats.filter(Boolean).map(p => p.name));
        let name, t = 0; do { name = pick(BOT_NAMES); } while (used.has(name) && ++t < 40);
        const av = pick(avatars.filter(a => !this.seats.some(q => q && q.avatar === a))) || pick(avatars);
        this.seats[free[0]] = { pid: 'bot:' + Math.random().toString(36).slice(2, 9), name, avatar: av, photo: '', connected: true, bot: { level: level || 'medium' }, hand: [] };
        added++;
      }
      if (added) { this.changed(); this.scheduleStart(); }
      return added;
    }
    stand(pid, why) {
      const i = this.seatOf(pid); if (i < 0) return;
      const p = this.seats[i];
      if (this.g && !this.g.over && this.g.order.includes(i) && !this.g.outSet.has(i)) {
        // ушёл посреди партии — он и остаётся в дураках
        this.info(`${p.name} покинул партию — проигрыш`);
        this.finish(i, true);
      }
      this.seats[i] = null;
      this.changed();
      if (this.seats.filter(Boolean).length < 2) { clearTimeout(this.startT); this.nextAt = 0; }
    }

    // ——— начало партии ———
    scheduleStart() {
      if (this.g && !this.g.over) return;
      clearTimeout(this.startT);
      const ready = this.seats.filter(Boolean);
      if (ready.length < 2 || !ready.some(p => !p.bot)) { this.nextAt = 0; this.changed(); return; }
      this.nextAt = Date.now() + (this.g ? NEXT_MS : 5000);
      this.startT = setTimeout(() => this.start(), this.nextAt - Date.now());
      this.changed();
    }
    start() {
      this.nextAt = 0;
      // ставки: у кого нет фишек — встаёт
      for (let i = 0; i < this.maxSeats; i++) {
        const p = this.seats[i]; if (!p) continue;
        if (!p.bot && this.stake && !Wallet.charge(p.pid, this.stake)) {
          this.info(`${p.name}: не хватает фишек на ставку — встаёт из-за стола`);
          for (const c of clients) if (c.user && c.user.pid === p.pid) send(c, 'toast', { text: 'Не хватает фишек на ставку в Дураке', err: true });
          this.seats[i] = null;
        }
      }
      const order = this.seats.map((p, i) => (p ? i : -1)).filter(i => i >= 0);
      if (order.length < 2 || !order.some(i => !this.seats[i].bot)) {
        for (const i of order) if (!this.seats[i].bot && this.stake) Wallet.credit(this.seats[i].pid, this.stake);
        this.changed(); return;
      }
      for (const i of order) if (!this.seats[i].bot && this.stake) Wallet.inPlay(this.seats[i].pid, 'dk' + this.id, this.stake);
      const deck = deck36();
      const trumpCard = deck[0];                         // нижняя карта — козырь (открыта)
      for (const i of order) this.seats[i].hand = [];
      for (let k = 0; k < 6; k++) for (const i of order) this.seats[i].hand.push(deck.pop());
      this.gameNo++;
      const g = this.g = {
        no: this.gameNo, deck, trump: trumpCard.s, trumpCard, order, outSet: new Set(), places: [], discard: 0,
        table: [], phase: 'attack', attacker: -1, defender: -1, passed: new Set(), boutLimit: 5, defStart: 6,
        deadline: 0, over: false, loser: -1, pot: this.stake * order.length, firstBout: true, log: []
      };
      // первым ходит тот, у кого младший козырь
      let first = order[0], low = 99;
      for (const i of order) for (const c of this.seats[i].hand) if (c.s === g.trump && c.r < low) { low = c.r; first = i; }
      if (this.lastLoser != null && order.includes(this.lastLoser)) first = this.prevActive(this.lastLoser);   // под дурака ходят
      this.info(`Новая партия${this.stake ? ` · ставка ${this.stake.toLocaleString('ru-RU')}` : ''}. Козырь — ${cardTxt(trumpCard)}`);
      this.newBout(first);
      this.sfx('deal'); this.botsThink();
    }
    active() { return this.g.order.filter(i => !this.g.outSet.has(i)); }
    nextActive(i, skip) {
      const a = this.active(); if (!a.length) return -1;
      const ord = this.g.order, k = ord.indexOf(i);
      for (let s = 1; s <= ord.length; s++) { const j = ord[(k + s) % ord.length]; if (!this.g.outSet.has(j) && j !== skip) return j; }
      return -1;
    }
    prevActive(i) {
      const ord = this.g.order, k = ord.indexOf(i);
      for (let s = 1; s <= ord.length; s++) { const j = ord[(k - s + ord.length * 2) % ord.length]; if (!this.g.outSet.has(j)) return j; }
      return i;
    }
    newBout(attacker) {
      const g = this.g;
      g.attacker = attacker; g.defender = this.nextActive(attacker);
      g.table = []; g.phase = 'attack'; g.passed = new Set();
      g.defStart = this.seats[g.defender].hand.length;
      g.boutLimit = Math.min(g.firstBout ? 5 : 6, g.defStart);
      this.arm(); this.changed();
    }
    // ——— проверки ———
    beats(a, d) { const t = this.g.trump; if (d.s === a.s) return d.r > a.r; return d.s === t && a.s !== t; }
    ranksOnTable() { const s = new Set(); for (const p of this.g.table) { s.add(p.a.r); if (p.d) s.add(p.d.r); } return s; }
    unbeaten() { return this.g.table.filter(p => !p.d).length; }
    roomForMore() {
      const g = this.g, def = this.seats[g.defender];
      const limit = g.phase === 'take' ? g.boutLimit : Math.min(g.boutLimit, g.table.length + (def.hand.length - this.unbeaten()));
      return g.table.length < Math.min(limit, g.boutLimit);
    }
    canThrow(i, card) {
      const g = this.g;
      if (i === g.defender || g.outSet.has(i) || !g.order.includes(i)) return false;
      if (!g.table.length) return i === g.attacker && g.phase === 'attack';
      if (!this.roomForMore()) return false;
      return !card || this.ranksOnTable().has(card.r);
    }
    canTransfer(card) {
      const g = this.g;
      if (this.variant !== 'perevodnoy' || g.phase !== 'defend' || !g.table.length || g.table.some(p => p.d)) return false;
      if (!g.table.every(p => p.a.r === card.r)) return false;
      const nd = this.nextActive(g.defender);
      if (nd < 0 || nd === g.defender) return false;
      return this.seats[nd].hand.length >= g.table.length + 1;
    }
    // ——— действия ———
    act(pid, type, d) {
      const g = this.g; if (!g || g.over) return 'Партия не идёт';
      const i = this.seatOf(pid); if (i < 0 || !g.order.includes(i) || g.outSet.has(i)) return 'Вы не в партии';
      const p = this.seats[i];
      const takeCard = c => { const k = p.hand.findIndex(x => sameCard(x, c)); return k >= 0 ? p.hand.splice(k, 1)[0] : null; };
      const has = c => c && p.hand.some(x => sameCard(x, c));
      if (type === 'attack') {
        const card = d && d.card;
        if (!has(card)) return 'Нет такой карты';
        if (!this.canThrow(i, card)) return g.table.length ? 'Эту карту подкинуть нельзя' : 'Сейчас ходит другой игрок';
        g.table.push({ a: takeCard(card), d: null, by: i });
        if (g.phase === 'attack') g.phase = 'defend';
        g.passed.delete(i);
        if (g.phase === 'defend') g.passed = new Set();
        this.sfx('card'); this.afterMove(); return null;
      }
      if (type === 'defend') {
        if (i !== g.defender || g.phase !== 'defend') return 'Сейчас не ваша защита';
        const card = d && d.card; if (!has(card)) return 'Нет такой карты';
        let t = d.target != null ? +d.target : g.table.findIndex(x => !x.d && this.beats(x.a, card));
        const pair = g.table[t];
        if (!pair || pair.d) return 'Выберите карту, которую бьёте';
        if (!this.beats(pair.a, card)) return 'Этой картой не побить';
        pair.d = takeCard(card);
        g.passed = new Set();
        this.sfx('card'); this.afterMove(); return null;
      }
      if (type === 'transfer') {
        if (i !== g.defender) return 'Переводит только отбивающийся';
        const card = d && d.card; if (!has(card)) return 'Нет такой карты';
        if (!this.canTransfer(card)) return 'Перевести нельзя';
        g.table.push({ a: takeCard(card), d: null, by: i });
        const nd = this.nextActive(i);
        g.attacker = i; g.defender = nd; g.passed = new Set();
        g.defStart = this.seats[nd].hand.length;
        g.boutLimit = Math.min(g.firstBout ? 5 : 6, g.defStart);
        this.info(`${p.name} переводит на ${this.seats[nd].name}`);
        this.sfx('card'); this.afterMove(); return null;
      }
      if (type === 'take') {
        if (i !== g.defender || g.phase !== 'defend' || !this.unbeaten()) return 'Сейчас нельзя взять';
        g.phase = 'take'; g.passed = new Set();
        this.info(`${p.name} берёт`);
        this.afterMove(); return null;
      }
      if (type === 'pass') {
        if (i === g.defender) return 'Отбивающийся не пасует';
        if (!g.table.length) return 'Сначала нужно сходить';
        g.passed.add(i);
        this.afterMove(); return null;
      }
      return 'Неизвестный ход';
    }
    throwers() { const g = this.g; return this.active().filter(i => i !== g.defender && this.seats[i].hand.length > 0); }
    // может ли кто-то из подкидывающих ещё что-то подкинуть
    anyCanThrow() {
      if (!this.roomForMore()) return false;
      const ranks = this.ranksOnTable();
      return this.throwers().some(i => !this.g.passed.has(i) && this.seats[i].hand.some(c => ranks.has(c.r)));
    }
    afterMove() {
      const g = this.g;
      if (g.phase === 'defend' || g.phase === 'take') {
        const allBeaten = g.phase === 'defend' && g.table.length && !this.unbeaten();
        const defEmpty = this.seats[g.defender].hand.length === 0;
        // отбился всем — и больше подкинуть нельзя или все отказались
        if (allBeaten && (defEmpty || !this.anyCanThrow())) return this.endBout(false);
        if (g.phase === 'take' && !this.anyCanThrow()) return this.endBout(true);
      }
      this.arm(); this.changed(); this.botsThink();
    }
    endBout(took) {
      const g = this.g, def = this.seats[g.defender];
      const cards = g.table.flatMap(p => (p.d ? [p.a, p.d] : [p.a]));
      if (took) def.hand.push(...cards);
      else { g.discard += cards.length; this.info('Бито'); }
      g.table = []; g.firstBout = false;
      // добор: сначала атакующий, потом остальные по кругу, отбивающийся последним
      const seq = [g.attacker]; let j = g.attacker;
      for (let k = 0; k < g.order.length; k++) { j = this.nextActive(j); if (j < 0 || seq.includes(j)) break; if (j !== g.defender) seq.push(j); }
      seq.push(g.defender);
      for (const i of seq) { const p = this.seats[i]; while (p.hand.length < 6 && g.deck.length) p.hand.push(g.deck.pop()); }
      // кто остался без карт при пустой колоде — вышел
      if (!g.deck.length) for (const i of this.active()) if (!this.seats[i].hand.length) { g.outSet.add(i); g.places.push(i); this.info(`${this.seats[i].name} выходит из игры`); }
      const left = this.active();
      if (left.length <= 1) return this.finish(left.length ? left[0] : -1);
      let next;
      if (took) next = this.nextActive(g.defender);
      else next = g.outSet.has(g.defender) ? this.nextActive(g.defender) : g.defender;
      if (g.outSet.has(next) || next < 0) next = left[0];
      this.newBout(next);
      this.botsThink();
    }
    finish(loser, quit) {
      const g = this.g; if (!g || g.over) return;
      g.over = true; g.loser = loser; clearTimeout(this.timer); clearTimeout(this.botTimer);
      const winners = g.order.filter(i => i !== loser);
      const res = { loser: loser >= 0 && this.seats[loser] ? this.seats[loser].name : null, pays: [] };
      if (this.stake) {
        if (loser < 0) { for (const i of g.order) { const p = this.seats[i]; if (p && !p.bot) Wallet.credit(p.pid, this.stake); } }
        else {
          const share = Math.floor(this.stake / winners.length), rest = this.stake - share * winners.length;
          winners.forEach((i, k) => {
            const p = this.seats[i]; if (!p) return;
            const win = this.stake + share + (k === 0 ? rest : 0);
            if (!p.bot) Wallet.credit(p.pid, win);
            res.pays.push({ name: p.name, amt: share + (k === 0 ? rest : 0) });
          });
        }
        for (const i of g.order) { const p = this.seats[i]; if (p && !p.bot) Wallet.inPlay(p.pid, 'dk' + this.id, 0); }
      }
      // статистика в профиле
      for (const i of g.order) {
        const p = this.seats[i]; if (!p || p.bot) continue;
        const pr = profiles.get(String(p.pid).slice(2)); if (!pr) continue;
        pr.dk = pr.dk || { games: 0, durak: 0 }; pr.dk.games++; if (i === loser) pr.dk.durak++;
      }
      saveProfiles();
      this.lastLoser = loser >= 0 ? loser : null;
      this.lastResult = res;
      this.info(loser >= 0 ? `🃏 Дурак — ${res.loser}!${quit ? '' : ''}` : 'Ничья — все вышли одновременно');
      this.sfx(loser >= 0 ? 'lose' : 'draw');
      this.changed();
      setTimeout(() => { if (this.g === g) this.scheduleStart(); }, 1500);
    }
    // ——— таймеры ———
    arm() {
      clearTimeout(this.timer);
      const g = this.g; if (!g || g.over) return;
      let ms, fn;
      if (g.phase === 'attack') {
        ms = this.seats[g.attacker].connected ? TURN_MS : 4000;
        fn = () => { const p = this.seats[g.attacker]; const c = this.lowest(p.hand); if (c) this.act(p.pid, 'attack', { card: c }); };
      } else if (g.phase === 'defend' && this.unbeaten()) {
        ms = this.seats[g.defender].connected ? TURN_MS : 4000;
        fn = () => this.act(this.seats[g.defender].pid, 'take');
      } else {
        // время подкинуть / сказать «бито»
        const humans = this.throwers().some(i => !this.seats[i].bot && !g.passed.has(i));
        ms = humans ? ADD_MS : 2500;
        fn = () => { for (const i of this.throwers()) g.passed.add(i); this.afterMoveForce(); };
      }
      g.deadline = Date.now() + ms;
      this.timer = setTimeout(() => { if (this.g === g && !g.over) fn(); }, ms);
    }
    afterMoveForce() {
      const g = this.g;
      if (g.phase === 'take') return this.endBout(true);
      if (g.phase === 'defend' && !this.unbeaten()) return this.endBout(false);
      this.arm(); this.changed();
    }
    lowest(hand) {
      const t = this.g.trump;
      return [...hand].sort((a, b) => (a.s === t) - (b.s === t) || a.r - b.r)[0];
    }
    // ——— боты ———
    botsThink() {
      clearTimeout(this.botTimer);
      const g = this.g; if (!g || g.over) return;
      const bots = this.active().filter(i => this.seats[i].bot);
      if (!bots.length) return;
      this.botTimer = setTimeout(() => this.botStep(), 700 + Math.random() * 900);
    }
    botStep() {
      const g = this.g; if (!g || g.over) return;
      const t = g.trump, late = g.deck.length <= 4;
      const val = c => c.r + (c.s === t ? 20 : 0);
      // защита
      if (g.phase === 'defend' && this.seats[g.defender].bot && this.unbeaten()) {
        const p = this.seats[g.defender];
        if (this.variant === 'perevodnoy') {
          const tr = p.hand.filter(c => this.canTransfer(c) && (c.s !== t || late)).sort((a, b) => val(a) - val(b))[0];
          if (tr && Math.random() < 0.85) { this.act(p.pid, 'transfer', { card: tr }); return; }
        }
        // бьём по одной, самой дешёвой подходящей картой
        const k = g.table.findIndex(x => !x.d);
        const a = g.table[k].a;
        const opts = p.hand.filter(c => this.beats(a, c)).sort((x, y) => val(x) - val(y));
        const best = opts[0];
        const tooCostly = best && best.s === t && best.r >= 12 && !late && g.table.length <= 2 && g.deck.length > 10;
        if (!best || tooCostly) { this.act(p.pid, 'take'); return; }
        this.act(p.pid, 'defend', { card: best, target: k });
        return;
      }
      // первый ход
      if (g.phase === 'attack' && this.seats[g.attacker].bot) {
        const p = this.seats[g.attacker];
        const byRank = {}; for (const c of p.hand) if (c.s !== t || late) (byRank[c.r] = byRank[c.r] || []).push(c);
        const pairs = Object.values(byRank).filter(a => a.length > 1).sort((a, b) => a[0].r - b[0].r);
        const lead = pairs.length && pairs[0][0].r <= 10 ? pairs[0][0] : this.lowest(p.hand);
        this.act(p.pid, 'attack', { card: lead });
        return;
      }
      // подкидывание / пас
      if (!g.table.length) return;
      for (const i of this.throwers()) {
        const p = this.seats[i]; if (!p.bot || g.passed.has(i)) continue;
        if (g.phase === 'defend' && this.unbeaten()) continue;   // ждём защиту
        const ranks = this.ranksOnTable();
        const c = p.hand.filter(x => ranks.has(x.r) && (x.s !== t || late) && (x.r <= 11 || late || g.phase === 'take')).sort((a, b) => val(a) - val(b))[0];
        if (c && this.roomForMore()) { this.act(p.pid, 'attack', { card: c }); return; }
        this.act(p.pid, 'pass'); return;
      }
    }
    sfx(name) { for (const c of this.conns()) send(c, 'dkSfx', { name }); }
    // ——— состояние для клиента ———
    stateFor(pid) {
      const g = this.g, my = this.seatOf(pid);
      const seats = this.seats.map((p, i) => p && {
        i, name: p.name, avatar: p.avatar, photo: p.photo, bot: !!p.bot, connected: p.connected, count: p.hand.length,
        out: g ? g.outSet.has(i) : false, inGame: g && !g.over ? g.order.includes(i) : false,
        role: g && !g.over ? (i === g.defender ? 'def' : i === g.attacker ? 'att' : '') : '',
        passed: g && !g.over ? g.passed.has(i) : false, loser: g && g.over && g.loser === i
      });
      const me = my >= 0 ? this.seats[my] : null;
      let you = null;
      if (g && !g.over && me && g.order.includes(my) && !g.outSet.has(my)) {
        you = {
          hand: me.hand,
          canAttack: me.hand.filter(c => this.canThrow(my, c)),
          canDefend: g.phase === 'defend' && my === g.defender ? me.hand.filter(c => g.table.some(x => !x.d && this.beats(x.a, c))) : [],
          canTransfer: my === g.defender ? me.hand.filter(c => this.canTransfer(c)) : [],
          canTake: my === g.defender && g.phase === 'defend' && this.unbeaten() > 0,
          canPass: my !== g.defender && g.table.length > 0 && !g.passed.has(my),
          role: my === g.defender ? 'def' : my === g.attacker ? 'att' : 'thr'
        };
      } else if (me && (!g || g.over)) you = { hand: g && g.over ? [] : me.hand };
      return {
        id: this.id, name: this.name, variant: this.variant, stake: this.stake, maxSeats: this.maxSeats, isHost: pid === this.hostPid,
        isPrivate: !!this.password, mySeat: my, seats, now: Date.now(), nextAt: this.nextAt,
        game: g ? {
          no: g.no, over: g.over, trump: g.trump, trumpCard: g.deck.length ? g.trumpCard : null, trumpSuit: g.trump, deck: g.deck.length, discard: g.discard,
          table: g.table.map(p => ({ a: p.a, d: p.d })), phase: g.phase, attacker: g.attacker, defender: g.defender,
          deadline: g.deadline, pot: g.pot, loser: g.loser, result: g.over ? this.lastResult : null,
          limit: g.boutLimit
        } : null,
        you
      };
    }
    changed() {
      for (const c of this.conns()) send(c, 'dkState', this.stateFor(c.user.pid));
      broadcastLobby();
    }
  }

  // ——— обработчики сообщений ———
  function join(c, room) {
    if (c.dkRoom && c.dkRoom !== room.id) leave(c);
    if (api.leavePoker) api.leavePoker(c);
    c.dkRoom = room.id; room.emptySince = 0;
    const i = room.seatOf(c.user.pid);
    if (i >= 0) { const p = room.seats[i]; p.connected = true; p.name = c.user.name; p.avatar = c.user.avatar; p.photo = c.user.photo || ''; }
    send(c, 'dkJoined', { id: room.id, chat: room.chat.slice(-60) });
    room.changed();
  }
  function leave(c) {
    const room = rooms.get(c.dkRoom); c.dkRoom = null;
    if (!room) return;
    room.stand(c.user.pid);
    if (!room.conns().length) room.emptySince = Date.now();
    broadcastLobby();
  }
  const handlers = {
    dkCreate(c, d) {
      const room = new DurakRoom({ name: clean(d.name, 28) || `Дурак у ${c.user.name}`, password: clean(d.password, 24), variant: d.variant, maxSeats: d.maxSeats, stake: d.stake, hostPid: c.user.pid });
      rooms.set(room.id, room);
      join(c, room);
      room.info(`Стол создан. ${room.variant === 'perevodnoy' ? 'Переводной' : 'Подкидной'} дурак${room.stake ? `, ставка ${room.stake.toLocaleString('ru-RU')}` : ', без ставки'}.`);
      const e = room.sit(c, 0); if (e) send(c, 'error', { text: e });
      const nb = Math.max(0, Math.min(room.maxSeats - 1, Math.floor(+d.bots || 0)));
      if (nb) room.addBots(nb, d.botLevel);
    },
    dkJoin(c, d) {
      const room = rooms.get(String(d.id || ''));
      if (!room) return send(c, 'error', { text: 'Стол не найден' });
      if (room.password && room.password !== String(d.password || '') && room.seatOf(c.user.pid) < 0 && room.hostPid !== c.user.pid)
        return send(c, 'needPassword', { id: room.id, name: room.name, wrong: !!d.password, game: 'durak' });
      join(c, room);
    },
    dkLeave(c) { leave(c); send(c, 'dkLeft', {}); },
    dkSit(c, d) { const r = rooms.get(c.dkRoom); if (!r) return; const e = r.sit(c, d.seat != null ? +d.seat : null); if (e) send(c, 'error', { text: e }); },
    dkStand(c) { const r = rooms.get(c.dkRoom); if (r) r.stand(c.user.pid); },
    dkAct(c, d) {
      const r = rooms.get(c.dkRoom); if (!r) return;
      const e = r.act(c.user.pid, String(d.type || ''), d); if (e) send(c, 'error', { text: e });
    },
    dkBots(c, d) {
      const r = rooms.get(c.dkRoom); if (!r) return;
      if (c.user.pid !== r.hostPid) return send(c, 'error', { text: 'Ботов добавляет создатель стола' });
      if (d.action === 'add') { if (!r.addBots(Math.max(1, Math.min(5, +d.count || 1)), d.level)) send(c, 'error', { text: 'Нет свободных мест или идёт партия' }); }
      else if (d.action === 'removeAll') { if (r.g && !r.g.over) return send(c, 'error', { text: 'Дождитесь конца партии' }); r.seats.forEach((p, i) => { if (p && p.bot) r.seats[i] = null; }); r.changed(); }
    },
    dkChat(c, d) {
      const r = rooms.get(c.dkRoom); if (!r) return;
      const text = clean(d.text, 200); if (!text) return;
      const now = Date.now(); if (c.lastChat && now - c.lastChat < 400) return; c.lastChat = now;
      r.pushChat({ from: c.user.name, avatar: c.user.avatar, photo: c.user.photo || '', text });
    }
  };
  function onClose(c) {
    if (!c.user || !c.dkRoom) return;
    const r = rooms.get(c.dkRoom); if (!r) return;
    const still = [...clients].some(x => x !== c && x.user && x.user.pid === c.user.pid && x.dkRoom === r.id);
    if (still) return;
    const i = r.seatOf(c.user.pid);
    if (i >= 0) {
      r.seats[i].connected = false; r.changed();
      const pid = c.user.pid;
      setTimeout(() => { const j = r.seatOf(pid); if (j >= 0 && !r.seats[j].connected && (!r.g || r.g.over || !r.g.order.includes(j))) r.stand(pid); }, 120000);
    }
    if (!r.conns().length) r.emptySince = Date.now();
  }
  // пустые столы исчезают
  setInterval(() => {
    let ch = false;
    for (const [id, r] of rooms) {
      const empty = !r.conns().length && !r.seats.some(p => p && !p.bot);
      if (!empty) { r.emptySince = 0; continue; }
      if (!r.emptySince) r.emptySince = Date.now();
      if (Date.now() - r.emptySince > 20000) { clearTimeout(r.timer); clearTimeout(r.botTimer); clearTimeout(r.startT); if (r.g && !r.g.over) { r.g.over = true; } rooms.delete(id); ch = true; }
    }
    if (ch) broadcastLobby();
  }, 5000).unref();

  return { rooms, handlers, onClose, leave, DurakRoom };
};
