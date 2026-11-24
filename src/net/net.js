import * as THREE from 'three';
import { Puppet, F, WEAPON_IDS, OPTIC_IDS } from './puppet.js';
import { Clock } from './track.js';
import { WEAPONS } from '../weapons/defs.js';
import { SKIN_IDS } from '../weapons/skins.js';

// =============================================================================
// The game's end of the room in server/mp.js: the connection, the lobby state, and everything
// a match has to tell the others or hears from them. Everybody owns his own body, one
// player owns the bots; a hit goes to the owner, and he says when somebody is dead.
// The game only ever talks to the server its page came from. That server finds the room
// (on this computer or another one) and passes everything on; when the room changes or
// goes away, this hears it from there and simply waits for the next one.
// =============================================================================
const VERSION = 7, SEND_EVERY = 0.05, BOTS_EVERY = 0.05, PING_MS = 2000, FULL_LINE = 32768;

export class Net {
  constructor(game) {
    this.game = game;
    this.ws = null; this.you = null; this.lobby = null; this.chat = []; this.cfg = null;
    this.status = 'off'; // off | search | lobby | match
    this.onChange = null; // the lobby screen listens here
    this.byId = new Map();
    this.sendT = 0; this.botsT = 0; this.counter = 0; this.clockT = 0;
    this.name = ''; this.tries = 0; this.offline = false; this.searchNote = null;
    this.out = []; this.clocks = new Map(); this.rtt = 0; this.pings = {}; this.pinger = null;
  }

  changed() { if (this.onChange) this.onChange(); }

  // ---------------------------------------------------------------- connecting
  // To the server of this page; it does the searching. A page opened straight from the disk has no server: the lobby
  // asks for the address of a computer that has one (offline).
  join(name) {
    this.name = name; this.error = null; this.offline = false; this.tries = 0; this.searchNote = null;
    if (location.protocol === 'file:') { this.status = 'off'; this.offline = true; this.changed(); return; }
    this.status = 'search'; this.changed();
    this.connect();
  }

  get onThisPc() { return /^(localhost|127\.)/.test(location.hostname); }

  connect() {
    this.drop(); // (never two connections at once: the old one would stay in the room as a second player)
    const ws = this.ws = new WebSocket((location.protocol === 'https:' ? 'wss://' : 'ws://') + location.host + '/mp');
    // (a server that hangs doesn't say no, it just never answers)
    const slow = setTimeout(() => { if (ws === this.ws && ws.readyState === 0) ws.close(); }, 5000);
    // (one given up on while it was still on its way says nothing once it gets there: it closes again)
    ws.onopen = () => { clearTimeout(slow); if (ws !== this.ws) { try { ws.close(); } catch (e) { /* gone */ } return; } ws.send(JSON.stringify({ t: 'hello', name: this.name, ver: VERSION })); };
    ws.onmessage = (e) => { if (ws === this.ws) { try { this.receive(JSON.parse(e.data)); } catch (err) { console.error(err); } } };
    ws.onclose = () => { clearTimeout(slow); if (ws === this.ws) this.lost(); };
    ws.onerror = () => {};
  }

  // the connection goes, saying goodbye if it is up (bye: the room lets him go at once)
  drop(bye = false) {
    const ws = this.ws;
    this.ws = null;
    if (!ws) return;
    if (bye && ws.readyState === 1) { try { ws.send(JSON.stringify({ t: 'bye' })); } catch (e) { /* gone anyway */ } }
    try { ws.close(); } catch (e) { /* gone anyway */ }
  }

  fail(text) {
    const g = this.game;
    this.drop();
    this.status = 'off'; this.error = text; this.lobby = null;
    hideLoading();
    // (the end of a match still on the screen goes, or it would cover the lobby once there is one again)
    if (g.match && g.state !== 'menu') g.leaveNetMatch();
    this.changed();
  }

  // The connection to this page's own server is gone. That one doesn't go away while the game runs (the app has it
  // inside, start.bat keeps it running), so it is tried again a few times before the lobby says so.
  lost() {
    const g = this.game;
    this.ws = null;
    if (this.status === 'off') return;
    const wasMatch = this.status === 'match';
    this.teardownMatch();
    this.lobby = null;
    hideLoading();
    if (++this.tries > 4) {
      if (wasMatch) g.leaveNetMatch();
      return this.fail(this.onThisPc ? 'Der Spielserver auf diesem PC antwortet nicht mehr. Starte das Spiel neu.' : 'Der PC, von dem diese Seite kommt, antwortet nicht mehr. Läuft das Spiel dort noch?');
    }
    this.status = 'search'; this.changed();
    if (wasMatch) g.leaveNetMatch();
    setTimeout(() => { if (this.status === 'search' && !this.ws) this.connect(); }, 400 * this.tries);
  }

  // the room is being looked for (again): whatever ran in the old one is over
  waitForRoom(lost) {
    const g = this.game, wasMatch = this.status === 'match';
    this.teardownMatch();
    this.lobby = null;
    hideLoading(); // (it may have gone in the moment a match was being prepared)
    this.searchNote = lost ? 'Die Verbindung zum Raum ist weg. Gleich geht es im nächsten weiter.' : null;
    if (lost) this.chat.push({ from: null, text: 'Verbindung zum Raum verloren, suche neu' });
    this.status = 'search'; this.changed();
    if (wasMatch) g.leaveNetMatch();
  }

  leave() {
    this.status = 'off'; this.cfg = null;
    this.drop(true);
    this.teardownMatch();
    this.lobby = null; this.chat = [];
  }

  // Everything said in one go leaves as one message, right after what is happening now is done.
  // A state that can't get out because the line is full is left out: the next one is newer anyway.
  send(m, droppable = false) {
    const ws = this.ws;
    if (!ws || ws.readyState !== 1 || (droppable && ws.bufferedAmount > FULL_LINE)) return;
    this.out.push(m);
    if (this.out.length === 1) queueMicrotask(() => this.flush());
  }
  flush() {
    const ws = this.ws, out = this.out;
    this.out = [];
    if (ws && ws.readyState === 1 && out.length) ws.send(JSON.stringify(out.length === 1 ? out[0] : { t: 'B', m: out }));
  }
  // the sender's clock, one per computer that sends states
  clockOf(id) { let c = this.clocks.get(id); if (!c) this.clocks.set(id, (c = new Clock())); return c; }
  // how long a message takes there and back, told to the room so everybody sees everybody's
  startPing() {
    clearInterval(this.pinger);
    this.pinger = setInterval(() => { if (this.status === 'off' || !this.ws) { clearInterval(this.pinger); this.pinger = null; return; } this.send({ t: 'ping', c: performance.now(), r: Math.round(this.rtt) }); }, PING_MS);
  }
  vote(stage, v) { this.send({ t: 'vote', stage, v }); }
  say(text) { this.send({ t: 'chat', text }); }
  solo() { this.send({ t: 'solo' }); }
  rejoin() { this.send({ t: 'rejoin' }); }
  get isAuth() { return !!this.cfg && this.cfg.auth === this.you; }
  get inMatch() { return this.status === 'match'; }
  newId() { return this.you + ':' + (++this.counter); }

  // ---------------------------------------------------------------- everything that comes in
  receive(m) {
    const g = this.game;
    switch (m.t) {
      // (a welcome while a match runs here: the room has changed under it, that match is over)
      case 'welcome': if (this.status === 'match') this.waitForRoom(false); this.you = m.you; this.tries = 0; this.searchNote = null; this.chat = m.chat || []; this.lobby = null; this.status = 'lobby'; g.player.netId = m.you; this.changed(); this.measure(); this.startPing(); break;
      case 'search': this.waitForRoom(!!m.lost); break;
      case 'pong': { const r = performance.now() - m.c; this.rtt = this.rtt ? this.rtt * 0.7 + r * 0.3 : r; break; }
      case 'refused': this.fail(m.why); break;
      case 'lobby': this.lobby = m; this.lobbyAt = performance.now(); if (this.status === 'search') this.status = 'lobby'; this.changed(); break;
      case 'chat': this.chat.push(m); if (this.chat.length > 200) this.chat.shift(); this.changed(); if (m.from && this.status === 'lobby') g.audio.play('uiClick', { vol: 0.25 }); break;
      case 'start': this.startMatch(m.cfg); break;
      case 'go':
        if (m.auth && m.auth !== this.you && this.isAuth) this.giveUpBots();
        if (m.auth) this.setAuth(m.auth);
        g.netWait = false; g.showNetWait(false);
        // (the browser only hands over the mouse on a click: the game says so in the middle until then, see updateClickHint)
        break;
      case 'clock': this.clock(m); break;
      case 'st': { const p = this.byId.get(m.from); if (p && p.receive) { const ck = this.clockOf(m.from); p.receive(m.s, m.c === undefined ? performance.now() : ck.local(m.c, performance.now()), ck); } break; }
      case 'bots': if (!this.isAuth) { const ck = this.clockOf(m.from), t = m.c === undefined ? performance.now() : ck.local(m.c, performance.now()); for (const k of Object.keys(m.s)) { const p = this.byId.get(k); if (p && p.receive) p.receive(m.s[k], t, ck); } } break;
      case 'shot': this.onShot(m); break;
      case 'hit': this.onHit(m); break;
      case 'died': this.onDied(m); break;
      case 'sc': this.onScore(m); break;
      case 'obj': if (!this.isAuth && g.match && g.match.points) g.match.points.unpack(m.s); else if (!this.isAuth && g.match && g.match.sd) g.match.sd.apply(m.s); break;
      case 'take': if (g.br) g.br.loot.netTake(m.nid); else if (g.match && g.match.sd) g.match.sd.shop.netTake(m.nid); break;
      case 'lost': if (g.br) g.br.onItemLost(m.nid); break;
      case 'ev': if (g.br) g.br.onNetEvent(m); else if (m.k === 'gfin') { if (g.finale) g.finale.onNet(m); } else if (m.k === 'sd') { if (g.match && g.match.sd) g.match.sd.onNet(m); } else if (g.mapDef && g.mapDef.onNetEvent) g.mapDef.onNetEvent(g, m); break;
      case 'joined': { this.addEntry(m.entry); const c = this.byId.get(m.entry.id); if (c && m.score) { c.kills = m.score.kills; c.deaths = m.score.deaths; c.score = m.score.points; c.tier = m.score.tier || 0; } this.note(m.entry.name + ' ist dazugekommen'); break; }
      case 'left': this.onLeft(m); break;
      case 'botout': {
        // a bot is to make room for someone who came in: whoever runs it lets it go (see Match, SearchDestroy)
        const e = this.cfg && this.cfg.roster.find((r) => r.id === m.id), c = this.byId.get(m.id);
        if (e) e.leaving = true;
        if (c) c.leaving = true;
        break;
      }
      case 'botstay': {
        // ... and stays after all: whoever it was to make room for has gone again before it went
        const e = this.cfg && this.cfg.roster.find((r) => r.id === m.id), c = this.byId.get(m.id);
        if (e) e.leaving = false;
        if (c) c.leaving = false;
        break;
      }
      case 'auth': this.setAuth(m.id); break;
      case 'end': this.onEnd(m); break;
      default: break;
    }
  }

  note(text) { if (this.game.hud) this.game.hud.message('<span style="font-size:20px">' + esc(text) + '</span>', 2.5); }

  // How smoothly this PC runs, measured in the lobby: the room gives the bots to one that can carry them.
  // (a tab in the background gets no frames and says nothing)
  measure() {
    if (this.measuring) return;
    this.measuring = true;
    let frames = 0, from = 0, last = 0;
    const step = (now) => {
      if (this.status === 'off') { this.measuring = false; return; }
      if (this.status !== 'lobby' || now - last > 1000) { frames = 0; from = now; }
      else if (++frames >= 30 && now - from >= 1000) { this.send({ t: 'fps', v: Math.round((frames * 1000) / (now - from)) }); frames = 0; from = now; }
      last = now;
      requestAnimationFrame(step);
    };
    requestAnimationFrame(step);
  }

  // ---------------------------------------------------------------- a match starts
  startMatch(cfg) {
    const g = this.game;
    this.cfg = cfg;
    this.ptWon = false; this.ptKey = null;
    this.status = 'match';
    this.changed();
    this.keepRunning();
    g.paused = false;
    const L = document.getElementById('loading');
    document.getElementById('load-msg').textContent = cfg.mode === 'br' ? 'Die Insel wird vorbereitet' : 'Die Karte wird vorbereitet';
    document.getElementById('load-fill').style.width = '100%';
    L.classList.remove('hidden');
    g.menu.hide();
    g.netWait = true;
    setTimeout(() => {
      if (this.status !== 'match') { L.classList.add('hidden'); return; } // (the room went in the meantime)
      g.startMatch({ ...cfg, net: true, bots: cfg.roster.filter((r) => r.bot).length });
      L.classList.add('hidden');
      for (const r of cfg.board || []) { const c = r.id === this.you ? g.player : this.byId.get(r.id); if (c) { c.kills = r.kills; c.deaths = r.deaths; c.score = r.points; if (g.match.gun && r.tier) g.match.setTier(c, r.tier); } }
      if (cfg.team && g.match.teams) g.match.score = [cfg.team[0], cfg.team[1]];
      if (cfg.obj && g.match.points) g.match.points.unpack(cfg.obj); // (Wingman, coming in late: how the points stand)
      if (cfg.obj && g.match.sd) g.match.sd.apply(cfg.obj, true); // (S&D: which round, who has the bomb; also where the bots came here just now)
      g.showNetWait(g.netWait);
      this.send({ t: 'loaded' });
    }, 60);
  }

  // A tab in the background gets no frames, and the others still need this one: its body, and the bots if it runs them.
  // (the browser slows down the timers in there as well, but not the ones of a worker)
  keepRunning() {
    if (this.ticker) return;
    const g = this.game;
    this.ticker = new Worker(URL.createObjectURL(new Blob(['setInterval(() => postMessage(0), 33)'], { type: 'text/javascript' })));
    this.ticker.onmessage = () => {
      if (!this.inMatch || performance.now() - g.drawnAt < 250) return;
      g.engine.noDraw = true;
      g.frame(performance.now(), true);
      g.engine.noDraw = false;
    };
  }

  // who's who: bots are made real by whoever runs them. make(entry) builds a real bot.
  buildCombatants(make) {
    const g = this.game, list = [];
    this.byId.clear();
    for (const e of this.cfg.roster) {
      if (e.id === this.you) { g.player.team = e.team; g.player.name = e.name; this.byId.set(e.id, g.player); continue; }
      const real = e.bot && this.isAuth;
      const c = real ? make(e) : new Puppet(g, e);
      c.netId = e.id; c.leaving = !!e.leaving; // (a bot told to make room before this PC had built anybody)
      this.byId.set(e.id, c);
      list.push(c);
    }
    return list;
  }

  addEntry(e) {
    const g = this.game;
    if (this.byId.has(e.id) || e.id === this.you) return;
    // (one who comes back may play on the other side now)
    const k = this.cfg.roster.findIndex((r) => r.id === e.id);
    if (k >= 0) this.cfg.roster[k] = e; else this.cfg.roster.push(e);
    // (a bot that comes in for someone who has gone: real on the PC that runs the bots, a puppet everywhere else)
    const real = !!(e.bot && this.isAuth && g.match);
    const c = real ? g.match.makeNetBot(e) : new Puppet(g, e);
    c.netId = e.id;
    this.byId.set(e.id, c);
    g.bots.push(c); g.combatants.push(c);
    if (real) g.match.placeNetBot(c);
  }

  // ---------------------------------------------------------------- who runs the bots now
  setAuth(id) {
    const old = this.cfg && this.cfg.auth;
    if (this.cfg) this.cfg.auth = id;
    if (this.cfg && id === this.you && old !== id) this.adoptBots(); // (no match running here: nothing to take over)
  }

  // it took this PC too long to load and somebody else runs them by now: puppets here as well
  giveUpBots() {
    const g = this.game;
    for (const e of this.cfg.roster) {
      const b = this.byId.get(e.id);
      if (!e.bot || !b || b.remote) continue;
      const pu = new Puppet(g, e), i = g.bots.indexOf(b), j = g.combatants.indexOf(b);
      pu.netId = e.id;
      g.hud.dropTag(b);
      b.dispose();
      if (i >= 0) g.bots[i] = pu;
      if (j >= 0) g.combatants[j] = pu;
      this.byId.set(e.id, pu);
    }
    if (g.match && g.match.sd) g.match.sd.reresolve(); // (S&D: who has the bomb, in the new objects)
  }

  // whoever ran them is gone: they carry on here from where they were last seen
  adoptBots() {
    const g = this.game;
    for (const e of this.cfg.roster) {
      if (!e.bot) continue;
      const pu = this.byId.get(e.id);
      if (!pu || !pu.remote) continue;
      const i = g.bots.indexOf(pu), j = g.combatants.indexOf(pu);
      const b = g.match.makeNetBot(e);
      b.netId = e.id; b.kills = pu.kills; b.deaths = pu.deaths; b.score = pu.score; b.leaving = !!e.leaving;
      if (g.match.gun && pu.tier) { b.tier = pu.tier; b.setWeapon(pu.wdef.id, pu.skin); }
      // (S&D: the gun it bought stays in its hands; its money was only known where it ran: it gets what the player
      // here has, the same rounds won and lost behind it on his side, much the same on the other)
      if (g.match.sd) {
        if (pu.wdef) b.setWeapon(pu.wdef.id, pu.skin || 'standard', pu.optic);
        b.money = g.match.sd.shop.money(g.player);
        // (taken over between two rounds: who lived keeps the gun into the next one, also where this PC has come in
        // after the round's end and so never counted it)
        b.sdKeep = g.match.sd.phase === 'post' ? !!pu.alive : !!pu.sdKeep;
      }
      // (one still in the plane isn't alive yet, but not out of it either)
      if (g.br ? pu.out : !pu.alive) g.match.adoptDead(b, pu);
      else g.match.adoptAt(b, pu);
      pu.dispose();
      if (i >= 0) g.bots[i] = b;
      if (j >= 0) g.combatants[j] = b;
      this.byId.set(e.id, b);
    }
    if (g.match && g.match.sd) g.match.sd.reresolve(); // (S&D: who has the bomb, and this PC decides now)
  }

  // (on the computer that runs the bots) the bot that makes room goes: here at once, then everywhere else
  botGone(b) {
    const g = this.game, i = g.bots.indexOf(b), j = g.combatants.indexOf(b);
    if (i >= 0) g.bots.splice(i, 1);
    if (j >= 0) g.combatants.splice(j, 1);
    b.alive = false; b.out = true;
    g.hud.dropTag(b);
    b.dispose();
    this.byId.delete(b.netId);
    const k = this.cfg.roster.findIndex((r) => r.id === b.netId);
    if (k >= 0) this.cfg.roster.splice(k, 1);
    this.note(b.name + ' macht Platz');
    this.send({ t: 'botgone', id: b.netId });
  }

  onLeft(m) {
    const g = this.game, c = this.byId.get(m.id);
    // (a bot gone for good leaves the roster too, and so does anybody who left before this PC has built anybody, also
    // for the room: the build would bring them back as one that never moves. Who comes back is in it again with 'joined')
    if (this.cfg && m.id !== this.you && (m.bot || !c)) { const k = this.cfg.roster.findIndex((r) => r.id === m.id); if (k >= 0) this.cfg.roster.splice(k, 1); }
    if (!c || c === g.player) return;
    this.note(c.name + (m.bot ? ' macht Platz' : ' hat das Match verlassen'));
    this.byId.delete(m.id);
    // (whoever had him in his sights lets go)
    c.alive = false; c.out = true;
    if (c.remote) {
      const i = g.bots.indexOf(c), j = g.combatants.indexOf(c);
      if (i >= 0) g.bots.splice(i, 1);
      if (j >= 0) g.combatants.splice(j, 1);
      g.hud.dropTag(c);
      c.dispose();
    }
  }

  clock(m) {
    const g = this.game, br = g.br;
    if (m.pings) this.pings = m.pings;
    if (g.netWait || !g.match) return;
    if (!br) { if (m.left) g.match.timeLeft = m.left / 1000; return; }
    // the zone and the plane run on the same time everywhere
    const here = br.netTime, diff = m.ms / 1000 - here;
    if (Math.abs(diff) > 0.4) br.netCatchUp(diff);
  }

  // ---------------------------------------------------------------- once per frame: what goes out
  tick(dt) {
    const g = this.game;
    if (!this.inMatch || g.netWait) return;
    this.sendT -= dt;
    if (this.sendT <= 0) { this.sendT = Math.max(0, this.sendT + SEND_EVERY); this.send({ t: 'st', s: this.playerState(), c: Math.round(performance.now()) }, true); }
    if (this.isAuth) {
      this.botsT -= dt;
      if (this.botsT <= 0) {
        this.botsT = Math.max(0, this.botsT + BOTS_EVERY);
        const s = {};
        for (const b of g.bots) if (!b.remote && b.netId) s[b.netId] = this.botState(b);
        if (Object.keys(s).length) this.send({ t: 'bots', s, c: Math.round(performance.now()) }, true);
      }
    }
  }

  playerState() {
    const g = this.game, p = g.player, W = g.weapons, br = g.br, m = p.mode, st = br ? br.playerState : '';
    let f = 0;
    if (p.alive) f |= F.alive;
    if (p.stance === 'crouch' && m === 'normal') f |= F.crouch;
    if (m === 'slide') f |= F.slide;
    if (m === 'dive') f |= F.dive;
    if (p.stance === 'prone' && m === 'normal') f |= F.prone;
    if (p.supine) f |= F.supine;
    if (!p.onGround && m === 'normal') f |= F.air;
    if (m === 'mantle') f |= F.mantle;
    if (p.tac) f |= F.tac;
    if (p.sprinting) f |= F.sprint;
    if (W.state === 'reload') f |= F.reload;
    if (W.adsAmount > 0.5) f |= F.ads;
    if (st === 'plane') f |= F.plane;
    if (st === 'fall') f |= F.fall;
    if (st === 'chute') f |= F.chute;
    if (st === 'vehicle') f |= F.seat;
    if (st === 'downed') { f |= F.downed; f &= ~F.prone; if (g.input.down('interact')) f |= F.reviving; }
    const w = W.w, fwd = p.moveInput ? p.moveInput.y : 0, side = p.moveInput ? p.moveInput.x : 0;
    return [+p.pos.x.toFixed(3), +p.pos.y.toFixed(3), +p.pos.z.toFixed(3), +p.yaw.toFixed(3), +p.pitch.toFixed(3), +(p.bodyYaw ?? p.yaw).toFixed(3), +(p.speedH || 0).toFixed(2), +Math.atan2(side, fwd || (side ? 0 : 1)).toFixed(2), f, p.proneSpin !== undefined ? +p.proneSpin.toFixed(2) : 9, w ? WEAPON_IDS.indexOf(w.def.id) : 0, w ? OPTIC_IDS.indexOf(w.optic) : 0, Math.round(p.health), Math.round(p.armor || 0), w ? Math.max(0, SKIN_IDS.indexOf(w.skin)) : 0];
  }

  botState(b) {
    const a = b.animState();
    let f = 0;
    if (b.alive) f |= F.alive;
    if (a.crouch) f |= F.crouch;
    if (a.slide) f |= F.slide;
    if (a.prone) f |= F.prone;
    if (a.air) f |= F.air;
    if (a.tac) f |= F.tac;
    if (a.sprint) f |= F.sprint;
    if (a.reload || (a.reloadK > 0)) f |= F.reload;
    if (b.sky === 'plane') f |= F.plane;
    if (b.sky === 'fall') f |= F.fall;
    if (b.sky === 'chute') f |= F.chute;
    if (b.downed) f |= F.downed;
    const oi = OPTIC_IDS.indexOf(b.optic || 'iron');
    return [+b.pos.x.toFixed(2), +b.pos.y.toFixed(2), +b.pos.z.toFixed(2), +a.yaw.toFixed(3), +a.pitch.toFixed(3), +a.yaw.toFixed(3), +a.speed.toFixed(2), +a.moveAngle.toFixed(2), f, 9, WEAPON_IDS.indexOf(b.wdef.id), oi < 0 ? 0 : oi, Math.round(b.health), Math.round(b.armor || 0), Math.max(0, SKIN_IDS.indexOf(b.skin))];
  }

  // ---------------------------------------------------------------- shots
  sendShot(shooter, origin, dir, def) {
    this.send({ t: 'shot', b: shooter.netId && shooter !== this.game.player ? shooter.netId : undefined, o: [+origin.x.toFixed(2), +origin.y.toFixed(2), +origin.z.toFixed(2)], d: [+dir.x.toFixed(3), +dir.y.toFixed(3), +dir.z.toFixed(3)], w: def.id });
  }

  onShot(m) {
    const g = this.game, c = this.byId.get(m.b || m.from), def = WEAPONS[m.w];
    if (!c || !c.remote || !def || g.netWait) return;
    // (watched in his own eyes: out of the gun on screen, and as loud as your own)
    const mine = !!(g.watch && g.watch.who === c);
    const muzzle = (mine && g.watch.muzzle(new THREE.Vector3())) || c.soldier.muzzleWorld(new THREE.Vector3()), o = new THREE.Vector3(m.o[0], m.o[1], m.o[2]), d = new THREE.Vector3(m.d[0], m.d[1], m.d[2]);
    g.fireBullet(o, d, def, c, muzzle, true, true);
    g.audio.gunshot(def.sound, mine ? undefined : { pos: c.pos.clone().setY(c.pos.y + 1.4) });
    if (mine) g.watch.shot(c); else g.fx.muzzleWorld(muzzle, def.heavy || def.id === 'shotgun' || def.id === 'sniper' ? 0.8 : 0.5);
    c.lastRadar = g.time;
    g.recentAction = { pos: c.pos.clone(), t: g.time };
    for (const b of g.bots) if (!b.remote && b !== c) b.hear(c.pos, c);
  }

  // ---------------------------------------------------------------- Wingman: the flag, decided here when this PC runs the bots
  // (sent when it changes, and once a second for the minute the others have; that alone doesn't count as a change)
  sendPoints(points, won) {
    const s = points.pack(), key = JSON.stringify(s.map((v) => v.slice(0, 4))), now = performance.now();
    if (won < 0 && key === this.ptKey && now - (this.ptAt || 0) < 1000) return;
    if (this.ptWon) return; // (the end is said once)
    this.ptKey = key; this.ptAt = now;
    if (won >= 0) this.ptWon = true;
    this.send(won >= 0 ? { t: 'obj', s, win: won } : { t: 'obj', s });
  }

  // ---------------------------------------------------------------- hits: to the owner, who decides
  sendHit(victim, dmg, attacker, info) {
    const by = attacker === this.game.player ? this.you : attacker && attacker.netId;
    this.send({ t: 'hit', to: victim.netId, by, dmg: +dmg.toFixed(1), part: info && info.part, dir: info && info.dir ? [+info.dir.x.toFixed(3), +info.dir.y.toFixed(3), +info.dir.z.toFixed(3)] : null, p: info && info.point ? [+info.point.x.toFixed(2), +info.point.y.toFixed(2), +info.point.z.toFixed(2)] : null, w: info && info.weapon ? (info.weapon.id || info.weapon.name) : null });
  }

  infoFrom(m) {
    const w = m.w && WEAPONS[m.w] ? WEAPONS[m.w] : { name: m.w || '', damage: [30, 30] };
    return { part: m.part, dir: m.dir ? new THREE.Vector3(m.dir[0], m.dir[1], m.dir[2]) : new THREE.Vector3(0, 0, 1), point: m.p ? new THREE.Vector3(m.p[0], m.p[1], m.p[2]) : null, weapon: w };
  }

  onHit(m) {
    const g = this.game, v = m.to === this.you ? g.player : this.byId.get(m.to);
    if (!v || v.remote || !v.alive || g.netWait) return;
    g.applyDamage(v, m.dmg, this.byId.get(m.by) || null, this.infoFrom(m));
  }

  // ---------------------------------------------------------------- deaths: said by the owner, or whoever ended him in a scene
  sendDied(victim, killer, info) {
    const by = killer === this.game.player ? this.you : killer && killer.netId;
    const id = victim === this.game.player ? this.you : victim.netId;
    this.send({ t: 'died', id, by: by || null, part: info && info.part, dir: info && info.dir ? [+info.dir.x.toFixed(3), +info.dir.y.toFixed(3), +info.dir.z.toFixed(3)] : null, p: info && info.point ? [+info.point.x.toFixed(2), +info.point.y.toFixed(2), +info.point.z.toFixed(2)] : null, w: info && info.weapon ? (info.weapon.id || info.weapon.name) : null, staged: info && info.staged ? 1 : 0, strength: info && info.strength, rest: info && info.rest });
  }

  onDied(m) {
    const g = this.game, v = m.id === this.you ? g.player : this.byId.get(m.id), k = m.by === this.you ? g.player : this.byId.get(m.by);
    if (!v || !v.alive) return;
    const info = this.infoFrom(m);
    info.fromNet = true;
    if (m.staged) info.staged = true;
    if (m.strength) info.strength = m.strength;
    if (g.br && v === g.player && g.br.finisher && g.br.finisher.victimView) { g.br.finisher.killPending = { k, info }; return; }
    if (v === g.player) info.staged = false; // (the scene was over here before the word came: no body is lying there)
    g.kill(v, k || null, info);
    if (k === g.player && v !== g.player) { g.hud.hitmarker('kill'); g.audio.play('kill', { vol: 0.7 }); if (g.br) g.br.stats.kills++; }
  }

  // the room's count is the count, whatever got lost on the way
  onScore(m) {
    const g = this.game, get = (id) => (id === this.you ? g.player : this.byId.get(id));
    const v = get(m.id), k = m.by ? get(m.by) : null;
    if (v) v.deaths = m.d;
    if (k && m.k !== undefined) { k.kills = m.k; k.score = m.p; }
    if (g.match && g.match.teams && m.team) g.match.score = [m.team[0], m.team[1]];
    if (g.match && g.match.gun) {
      if (v && m.tv !== undefined) g.match.setTier(v, m.tv);
      if (k && m.tk !== undefined) g.match.setTier(k, m.tk);
    }
  }

  // ---------------------------------------------------------------- the end
  onEnd(m) {
    const g = this.game;
    this.status = 'lobby';
    this.lastEnd = m;
    g.lobby.lastBoard = lastBoard(m);
    g.netWait = false;
    g.showNetWait(false);
    if (!g.match) { this.changed(); return; }
    let won;
    if (m.mode === 'tdm' || m.mode === 'wing' || m.mode === 'sd') won = m.winner === null ? null : m.winner === g.player.team;
    else won = m.winner === null ? null : m.winner === this.you;
    if (g.br) g.br.netFinish(won, m);
    else { const sc = g.match; sc.ended = true; if (m.mode === 'wing' && sc.wingNote) sc.endNote = sc.wingNote(m.winner, m.how); if (sc.sd) sc.endNote = 'RUNDEN ' + sc.sd.score[g.player.team] + ' : ' + sc.sd.score[1 - g.player.team]; g.onMatchEnd(won); }
    this.cfgEnded = true;
  }

  // what is left when a match is over: nobody here any more
  teardownMatch() {
    this.byId.clear();
    this.clocks.clear();
    this.cfg = null;
    this.ptWon = false; this.ptKey = null;
  }
}

// what stays up in the lobby after a match
function lastBoard(m) {
  const name = { tdm: 'Team Deathmatch', ffa: 'Free for All', br: 'Warzone', gun: 'Gun Game', wing: 'Wingman', sd: 'Search and Destroy' }[m.mode], teams = m.mode === 'tdm' || m.mode === 'wing' || m.mode === 'sd';
  const won = teams ? null : (m.board.find((r) => r.id === m.winner) || {}).name;
  return { title: 'Letztes Match: ' + name + (teams ? ' ' + m.team[0] + ' : ' + m.team[1] : won ? ', gewonnen von ' + won : ''), rows: m.board };
}

// the loading screen of a match that was being prepared
function hideLoading() { const L = document.getElementById('loading'); if (L) L.classList.add('hidden'); }

export function esc(s) { return String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c])); }
