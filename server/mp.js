// =============================================================================
// Multiplayer in the local network. No dependencies, no master server.
//   - Every game talks only to the server on its own computer (built into the Windows app; start.bat runs it with
//     Node.js; a browser on another computer talks to the server its page came from). The servers find each other
//     over UDP and connect among themselves.
//   - The room lives in one of them: who is in it, the votes, the chat, the score. The others pass on what their
//     players say and hear. Whoever looks first finds nothing and holds the room; two rooms that find each other
//     become one, the younger gives way to the older.
//   - Between two servers it is TCP where that gets through, UDP otherwise. A firewall lets in the answers to what its
//     own computer sent, and these servers keep sending to each other all the time: so the UDP way works even where
//     both firewalls let nobody in, whatever anybody answered when Windows asked.
//   - The game itself runs in the browsers: everybody moves himself, the bots run with one of the players, and a hit
//     goes to whoever owns the one that was hit.
// =============================================================================
const dgram = require('dgram');
const crypto = require('crypto');
const os = require('os');
const net = require('net');
const firewall = require('./firewall.js');

const VERSION = 7;
// (tests: several servers on one computer, each with a UDP port of its own on 127.0.0.1, sending to the others' ports;
// a firewall that lets in only the answers to what went out and no TCP at all; lost, late and doubled packets)
const TEST = !!process.env.BW69_TEST_NET;
const UDP_PORT = +process.env.BW69_UDP_PORT || 48069;
const TEST_PEERS = String(process.env.BW69_UDP_PEERS || '').split(',').map(Number).filter((p) => p > 0);
const TEST_FW = !!process.env.BW69_TEST_FW, NO_TCP = !!process.env.BW69_NO_TCP_LINK;
const TEST_LOSS = +process.env.BW69_TEST_LOSS || 0, TEST_DUP = +process.env.BW69_TEST_DUP || 0, TEST_JITTER = +process.env.BW69_TEST_JITTER || 0;
const GROUP = '239.69.0.69';
// a search listens this long at most, and a bit once it has heard of a room; then it joins the oldest room it gets
// into, or opens one
const LOOK_MS = 1800, SETTLE_MS = 500, BEACON_MS = 1000, SWEEP_EVERY = 2, PEER_MS = 5000, RETRY_MS = 3000;
// links between two servers: TCP first, UDP a moment later (or at once where TCP says no); a link that hears nothing
// for DEAD_MS is gone. A firewall forgets an answer's way back after a while (FLOW_MS, the test one)
const LINK_MS = 4000, UDP_AFTER_MS = 250, HELLO_MS = 150, IDLE_MS = 1000, DEAD_MS = 6000, FLOW_MS = 60000;
// UDP: messages go in pieces of CHUNK characters, PACKET at most to one packet, WINDOW pieces on their way at once
// (sizes as they go out: a piece of JSON grows when it is written into the packet's JSON, and the acks come along; 1472 bytes fit
// a packet on any Ethernet or Wi-Fi without being cut up). A piece sent GIVE_UP times without an answer: that link is broken.
const CHUNK = 600, PACKET = 1200, WINDOW = 256, GIVE_UP = 40, MAX_LINKS = 32, MAX_PORTS = 24, BARE_MS = 5000;
// network cards that aren't the way to the others: virtual machines, VPNs, Bluetooth and the like
const VIRTUAL = /v-?ethernet|virtual|vmware|vmnet|vbox|hyper-?v|wsl|docker|virbr|^br-|bridge|loopback|bluetooth|tailscale|zerotier|hamachi|radmin|wireguard|nordlynx|vpn|^tap|^tun|^utun|^wg\d|awdl|llw|lan-verbindung\s*\*|local area connection\s*\*/i;
const VOTE_MS = 20000, COUNTDOWN_MS = 8000, LOAD_MS = 20000, SMOOTH_FPS = 40, FULL_LINE = 262144;
const MAX_TOTAL = { tdm: 10, ffa: 10, br: 20, gun: 10, wing: 4 };
const GUN_LEVELS = 15; // Gun Game: 14 guns, then the knife
const MATCH_MS = 600000, WING_MS = 480000; // (Wingman: always 8 minutes)
const MAPS = ['drydock', 'citadel', 'blacksite', 'poolday', 'backrooms', 'sirocco', 'atrium', 'dynamo', 'millrace', 'cornice', 'nightline'];
// the maps that have the flag of Wingman (src/game/points.js, or the map's own wingman list)
const WING_MAPS = ['millrace', 'cornice', 'nightline', 'sirocco', 'atrium', 'dynamo', 'blacksite', 'citadel', 'backrooms', 'drydock', 'poolday'];
// Search and Destroy has maps of its own, the same as SD_MAP_LIST in src/world/maps/index.js; BW69_SD_MAPS adds some
// to try it out on
const SD_MAPS = ['qanat', 'lindenhof', ...(process.env.BW69_SD_MAPS || '').split(',').filter(Boolean)];
const SD_SIZES = ['1', '4', '5', '6'];
const TEAMS = (mode) => mode === 'tdm' || mode === 'wing' || mode === 'sd';
const BOT_NAMES = ['Ghost', 'Viper', 'Havoc', 'Reaper', 'Nomad', 'Saber', 'Raptor', 'Blitz', 'Wolf', 'Hunter', 'Specter', 'Cobra', 'Rook', 'Jackal', 'Falcon', 'Onyx', 'Kodiak', 'Mako', 'Talon', 'Vandal', 'Bishop', 'Echo', 'Fuchs', 'Bär', 'Krähe', 'Mamba', 'Nox', 'Orca', 'Puma', 'Quill'];
const WEAPON_WEIGHTS = { ar: 26, burst: 14, smg: 20, pdw: 14, shotgun: 10, autoshot: 8, lmg: 10, dmr: 12, sniper: 9, amr: 4 };
const FFA_OUTFITS = ['raven', 'jungle', 'urban', 'desert', 'vanguard'];

const pick = (a) => a[Math.floor(Math.random() * a.length)];
const shuffled = (a) => { const o = [...a]; for (let i = o.length - 1; i > 0; i--) { const j = Math.floor(Math.random() * (i + 1)); [o[i], o[j]] = [o[j], o[i]]; } return o; };
function pickWeapon() {
  const ids = Object.keys(WEAPON_WEIGHTS), total = ids.reduce((s, k) => s + WEAPON_WEIGHTS[k], 0);
  let r = Math.random() * total;
  for (const id of ids) { r -= WEAPON_WEIGHTS[id]; if (r <= 0) return id; }
  return 'ar';
}

// ---------------------------------------------------------------------------
// WebSocket, as much of it as this needs: text frames, ping, close
// ---------------------------------------------------------------------------
// (raw: the text as it came, for the links between two servers; otherwise the message read from it)
class Socket {
  constructor(sock, raw = false) {
    this.sock = sock; this.raw = raw; this.buf = Buffer.alloc(0); this.closed = false; this.onmessage = null; this.onclose = null;
    sock.setNoDelay(true);
    sock.on('data', (d) => this.feed(d));
    sock.on('close', () => this.gone());
    sock.on('error', () => this.gone());
  }
  gone() { if (this.closed) return; this.closed = true; if (this.onclose) this.onclose(); }
  close() { try { this.frame(0x8, Buffer.alloc(0)); this.sock.end(); } catch (e) { /* already gone */ } this.gone(); }
  frame(op, data) {
    const n = data.length;
    let head;
    if (n < 126) head = Buffer.from([0x80 | op, n]);
    else if (n < 65536) { head = Buffer.alloc(4); head[0] = 0x80 | op; head[1] = 126; head.writeUInt16BE(n, 2); } else { head = Buffer.alloc(10); head[0] = 0x80 | op; head[1] = 127; head.writeBigUInt64BE(BigInt(n), 2); }
    // (everything written for him while this one message is being handled leaves in one packet: fewer packets, and no wait)
    if (!this.corked) { this.corked = true; this.sock.cork(); process.nextTick(() => { this.corked = false; this.sock.uncork(); }); }
    this.sock.write(head); this.sock.write(data);
  }
  // how much is still waiting to go out to him: a slow line gets no stale states piled up
  get backlog() { return this.sock.writableLength; }
  send(obj) { if (!this.closed) { try { this.frame(0x1, Buffer.from(JSON.stringify(obj))); } catch (e) { this.gone(); } } }
  sendRaw(text) { if (!this.closed) { try { this.frame(0x1, Buffer.from(text)); } catch (e) { this.gone(); } } }
  feed(d) {
    this.buf = this.buf.length ? Buffer.concat([this.buf, d]) : d;
    for (;;) {
      const b = this.buf;
      if (b.length < 2) return;
      const op = b[0] & 0x0f, masked = b[1] & 0x80;
      let n = b[1] & 0x7f, at = 2;
      if (n === 126) { if (b.length < 4) return; n = b.readUInt16BE(2); at = 4; } else if (n === 127) { if (b.length < 10) return; n = Number(b.readBigUInt64BE(2)); at = 10; }
      if (n > (this.raw ? 8 << 20 : 1 << 20)) return this.close(); // nothing in here is that long (a link carries what a game sent, and a little more)
      if (b.length < at + (masked ? 4 : 0) + n) return;
      let data;
      if (masked) { const m = b.subarray(at, at + 4); at += 4; data = Buffer.from(b.subarray(at, at + n)); for (let i = 0; i < n; i++) data[i] ^= m[i & 3]; } else data = b.subarray(at, at + n);
      this.buf = b.subarray(at + n);
      if (op === 0x8) return this.close();
      if (op === 0x9) { this.frame(0xa, data); continue; }
      if (op !== 0x1) continue;
      if (this.raw) { if (this.onmessage) this.onmessage(data.toString()); if (this.closed) return; continue; }
      let msg = null;
      try { msg = JSON.parse(data.toString()); } catch (e) { continue; }
      if (msg && this.onmessage) this.onmessage(msg);
    }
  }
}
// The game's own page: a game only ever talks to the server its page came from, so the origin is this server, under a name or
// address of this computer or this network. Any other website (on another port, another computer of the network, or one whose
// name was made to point here: that is a dotted public name) could otherwise talk to the room through the browser of whoever plays.
function fromHere(origin, host) {
  if (!origin) return true; // (not a browser)
  let u;
  try { u = new URL(origin); } catch (e) { return false; }
  if (u.host !== String(host || '').toLowerCase()) return false;
  const h = u.hostname;
  return !h.includes('.') || /^(127\.\d+\.\d+|10\.\d+\.\d+|192\.168\.\d+|169\.254\.\d+|172\.(1[6-9]|2\d|3[01])\.\d+)\.\d+$/.test(h) || /\.(local|lan|home|internal)$/.test(h);
}
function acceptUpgrade(req, sock) {
  const key = req.headers['sec-websocket-key'];
  if (!key) { sock.destroy(); return null; }
  const accept = crypto.createHash('sha1').update(key + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11').digest('base64');
  sock.write('HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ' + accept + '\r\n\r\n');
  return new Socket(sock);
}

// ---------------------------------------------------------------------------
// The room
// ---------------------------------------------------------------------------
class Room {
  constructor(service) {
    this.service = service;
    this.id = crypto.randomBytes(4).toString('hex');
    this.born = Date.now();
    this.players = new Map();
    this.nextId = 1;
    this.chat = [];
    this.resetLobby();
  }

  get phase() { return this.state; }
  connected() { return [...this.players.values()]; }
  hasGuests() { return this.connected().some((p) => p.guest); }

  resetLobby() {
    clearTimeout(this.timer); clearTimeout(this.loadTimer); clearInterval(this.clock); clearTimeout(this.matchTimer);
    this.state = 'lobby';
    this.stage = 'mode';
    this.votes = { mode: new Map(), map: new Map(), size: new Map(), bots: new Map() };
    this.choice = {};
    this.endsAt = 0; this.startsAt = 0; this.waitingSolo = false;
    this.match = null;
  }

  // ---- people
  add(sock, name) {
    const id = 'p' + this.nextId++;
    const p = { id, name: this.cleanName(name), sock, loaded: false };
    this.players.set(id, p);
    sock.send({ t: 'welcome', you: id, room: this.id, ver: VERSION, chat: this.chat.slice(-40) });
    this.say(null, p.name + ' ist da');
    this.broadcastLobby();
    // the votes may have been waiting for a second person
    if (this.state === 'lobby') this.after();
    else if (this.state === 'match' && this.match.joinable) this.joinRunning(p);
    return p;
  }

  cleanName(name) {
    const base = String(name || '').replace(/[^\p{L}\p{N} _.\-]/gu, '').trim().slice(0, 16) || 'Spieler';
    let n = base, i = 2;
    const taken = new Set(this.connected().map((p) => p.name.toLowerCase()));
    while (taken.has(n.toLowerCase())) n = base.slice(0, 13) + ' ' + i++;
    return n;
  }

  remove(p) {
    if (!this.players.has(p.id)) return;
    this.players.delete(p.id);
    for (const v of Object.values(this.votes)) v.delete(p.id);
    this.say(null, p.name + ' ist gegangen');
    if (!this.players.size) { this.resetLobby(); this.broadcastLobby(); return; }
    if (this.match) {
      const m = this.match;
      this.others(null, { t: 'left', id: p.id });
      if (m.auth === p.id) this.passAuth();
      if (!this.connected().some((q) => q.inMatch)) { this.endMatch(null); return; }
      m.alive.delete(p.id);
      this.refill(m.roster.find((r) => r.id === p.id));
      if (this.state === 'match') this.checkLast();
      else if (this.state === 'loading') this.checkLoaded();
    } else this.after();
    this.broadcastLobby();
  }

  // droppable: a state, the next one will be newer, so it is skipped for whoever can't keep up (and over UDP it may
  // get lost on the way)
  others(from, msg, droppable = false) { const text = JSON.stringify(msg); for (const q of this.players.values()) if (q !== from && (q.inMatch || msg.t === 'left' || msg.t === 'auth') && !(droppable && q.sock.backlog > FULL_LINE)) q.sock.sendRaw(text, droppable); }
  everyone(msg) { const text = JSON.stringify(msg); for (const q of this.players.values()) q.sock.sendRaw(text); }

  say(from, text) {
    const line = { from: from ? from.name : null, text, at: Date.now() };
    this.chat.push(line);
    if (this.chat.length > 200) this.chat.shift();
    this.everyone({ t: 'chat', ...line });
  }

  // ---- lobby: what everyone sees
  lobbyState() {
    const tally = (m) => { const o = {}; for (const v of m.values()) o[v] = (o[v] || 0) + 1; return o; };
    return {
      t: 'lobby', state: this.state, stage: this.stage, choice: this.choice,
      players: this.connected().map((p) => ({ id: p.id, name: p.name, voted: this.votes[this.stage] ? this.votes[this.stage].has(p.id) : false, inMatch: !!p.inMatch })),
      tally: this.votes[this.stage] ? tally(this.votes[this.stage]) : {},
      left: this.endsAt ? Math.max(0, this.endsAt - Date.now()) : 0,
      starts: this.startsAt ? Math.max(0, this.startsAt - Date.now()) : 0,
      solo: this.waitingSolo,
      joinable: !!(this.match && this.match.joinable),
      ...this.service.netInfo(),
    };
  }
  broadcastLobby() { this.everyone(this.lobbyState()); }

  vote(p, stage, value) {
    if (this.state !== 'lobby' || stage !== this.stage) return;
    const valid = stage === 'mode' ? ['tdm', 'ffa', 'br', 'gun', 'wing', 'sd'].includes(value) && (value !== 'sd' || SD_MAPS.length > 0) : stage === 'map' ? (this.choice.mode === 'wing' ? WING_MAPS : this.choice.mode === 'sd' ? SD_MAPS : MAPS).includes(value) : stage === 'size' ? SD_SIZES.includes(value) : stage === 'bots' ? ['yes', 'no'].includes(value) : false;
    if (!valid) return;
    this.votes[stage].set(p.id, value);
    this.after();
    this.broadcastLobby();
  }

  // the state of the votes: everybody has voted, or the first one started the clock
  after() {
    if (this.state !== 'lobby') return;
    if (this.stage === 'done') { this.armStart(); return; }
    const V = this.votes[this.stage], n = this.players.size;
    if (!V || !V.size) { clearTimeout(this.timer); this.endsAt = 0; return; }
    if (V.size >= n) { clearTimeout(this.timer); this.endsAt = 0; this.closeStage(); return; }
    if (!this.endsAt) { this.endsAt = Date.now() + VOTE_MS; this.timer = setTimeout(() => { this.endsAt = 0; this.closeStage(); this.broadcastLobby(); }, VOTE_MS); }
  }

  closeStage() {
    const stage = this.stage, V = this.votes[stage];
    const count = {};
    for (const v of V.values()) count[v] = (count[v] || 0) + 1;
    const top = Math.max(...Object.values(count)), best = Object.keys(count).filter((k) => count[k] === top);
    this.choice[stage] = pick(best); // a tie is decided by chance
    this.say(null, stage === 'mode' ? 'Modus: ' + { tdm: 'Team Deathmatch', ffa: 'Free for All', br: 'Warzone', gun: 'Gun Game', wing: 'Wingman', sd: 'Search and Destroy' }[this.choice.mode] : stage === 'map' ? 'Karte: ' + this.choice.map : stage === 'size' ? 'Teams: ' + this.choice.size + ' gegen ' + this.choice.size : 'Bots: ' + (this.choice.bots === 'yes' ? 'ja' : 'nein'));
    if (stage === 'mode') this.stage = this.choice.mode === 'br' ? 'bots' : 'map';
    else if (stage === 'map') this.stage = this.choice.mode === 'sd' ? 'size' : 'bots';
    else if (stage === 'size') this.stage = 'bots';
    else this.stage = 'done';
    this.after();
  }

  // alone you decide when, two or more get a short countdown so nobody has to be fast
  armStart() {
    if (this.players.size < 2) { clearTimeout(this.timer); this.waitingSolo = true; this.startsAt = 0; return; }
    this.waitingSolo = false;
    if (!this.startsAt) { this.startsAt = Date.now() + COUNTDOWN_MS; this.timer = setTimeout(() => this.startMatch(), COUNTDOWN_MS); }
  }

  solo(p) { if (this.state === 'lobby' && this.stage === 'done' && this.players.size === 1) { void p; this.startMatch(); } }

  // ---- the match
  startMatch() {
    clearTimeout(this.timer);
    const c = this.choice, mode = c.mode, players = this.connected();
    if (!players.length) return;
    const total = mode === 'sd' ? +c.size * 2 : MAX_TOTAL[mode], bots = c.bots === 'yes' ? Math.max(0, total - players.length) : 0;
    const roster = [], names = shuffled(BOT_NAMES);
    const seed = crypto.randomBytes(4).readUInt32LE(0);
    let tA = 0, tB = 0;
    const teamFor = () => (tA <= tB ? (tA++, 0) : (tB++, 1));
    players.forEach((p, i) => {
      const team = TEAMS(mode) ? teamFor() : 2 + i;
      p.team = team; p.inMatch = true; p.loaded = false;
      roster.push({ id: p.id, name: p.name, team, bot: false, outfit: TEAMS(mode) ? (team === 0 ? 'vanguard' : 'raven') : FFA_OUTFITS[i % FFA_OUTFITS.length] });
    });
    for (let i = 0; i < bots; i++) {
      const team = TEAMS(mode) ? teamFor() : 2 + players.length + i;
      roster.push({ id: 'b' + (i + 1), name: names[i % names.length], team, bot: true, outfit: TEAMS(mode) ? (team === 0 ? 'vanguard' : 'raven') : FFA_OUTFITS[(players.length + i) % FFA_OUTFITS.length], weapon: mode === 'gun' || mode === 'sd' ? 'pistol' : pickWeapon() });
    }
    const limit = mode === 'ffa' ? 25 : mode === 'gun' ? GUN_LEVELS : mode === 'tdm' ? 50 + (roster.length - 1) * 5 : 0; // (Wingman: no kill limit, the points decide; S&D: the rounds)
    // (the bots run in somebody's browser: a PC that already has enough to do with itself is spared that)
    const carrier = players.find((p) => !(p.fps < SMOOTH_FPS)) || players.reduce((a, b) => (b.fps > a.fps ? b : a));
    this.match = {
      mode, map: mode === 'br' ? 'island' : c.map, size: mode === 'sd' ? +c.size : 0, seed, roster, limit, auth: carrier.id,
      score: new Map(roster.map((r) => [r.id, { kills: 0, deaths: 0, points: 0, team: r.team, tier: 0 }])), team: [0, 0],
      alive: new Set(roster.map((r) => r.id)), joinable: mode !== 'br', taken: new Set(),
      // (with bots, the match keeps its size: a bot makes room for whoever comes in, and comes back for whoever goes)
      total, fill: bots > 0 || c.bots === 'yes', botSeq: bots,
    };
    this.state = 'loading'; this.startsAt = 0; this.lateOk = false;
    this.everyone({ t: 'start', cfg: this.startCfg(), you: null });
    this.broadcastLobby();
    this.loadTimer = setTimeout(() => { this.lateOk = true; this.checkLoaded(); }, LOAD_MS);
  }

  startCfg() {
    const m = this.match;
    // (whoever has left, or sits in the room for now, isn't in it: 'joined' brings him in again if he comes back)
    const roster = m.roster.filter((r) => r.bot || (this.players.get(r.id) && this.players.get(r.id).inMatch));
    return { mode: m.mode, map: m.map, size: m.size, seed: m.seed, roster, limit: m.limit, auth: m.auth, difficulty: 'regular', leftMs: m.endsAt ? Math.max(0, m.endsAt - Date.now()) : m.mode === 'wing' ? WING_MS : MATCH_MS, obj: m.obj || null, board: [...m.score].map(([id, s]) => ({ id, kills: s.kills, deaths: s.deaths, points: s.points, tier: s.tier })), team: m.team };
  }

  // Everybody is there, or the time is up and somebody is: whoever is late comes in when he can.
  checkLoaded() {
    if (this.state !== 'loading') return;
    const q = this.connected().filter((p) => p.inMatch);
    if (q.every((p) => p.loaded) || (this.lateOk && q.some((p) => p.loaded))) this.go();
  }

  go() {
    clearTimeout(this.loadTimer);
    if (this.state !== 'loading') return;
    const m = this.match, here = this.connected().filter((p) => p.inMatch && p.loaded);
    // (without the one who runs the bots there is nobody out there: if he is among the late ones they go to somebody who isn't)
    if (here.length && !here.some((p) => p.id === m.auth)) m.auth = here[0].id;
    this.state = 'match';
    m.startedAt = Date.now();
    const len = m.mode === 'wing' ? WING_MS : MATCH_MS;
    m.endsAt = m.mode === 'br' || m.mode === 'sd' ? 0 : m.startedAt + len;
    this.everyone({ t: 'go', auth: m.auth });
    this.evenOut();
    this.broadcastLobby();
    if (m.endsAt) this.matchTimer = setTimeout(() => this.timeUp(), len);
    this.clock = setInterval(() => this.others(null, { t: 'clock', ms: Date.now() - m.startedAt, left: m.endsAt ? m.endsAt - Date.now() : 0, pings: this.pings() }), 3000);
  }

  // time is up: whoever is ahead, if anybody is
  leader() {
    const M = this.match;
    if (TEAMS(M.mode)) return M.team[0] === M.team[1] ? null : M.team[0] > M.team[1] ? 0 : 1; // (Wingman out of time: more kills)
    if (M.mode === 'gun') {
      const R = [...M.score].sort((a, b) => b[1].tier - a[1].tier || b[1].kills - a[1].kills);
      return R.length && (R.length < 2 || R[0][1].tier > R[1][1].tier || R[0][1].kills > R[1][1].kills) ? R[0][0] : null;
    }
    const rows = [...M.score].sort((a, b) => b[1].kills - a[1].kills);
    return rows.length && (rows.length < 2 || rows[0][1].kills > rows[1][1].kills) ? rows[0][0] : null;
  }

  // someone comes in while it is running: he gets the same world, a body and the score so far, and goes once he has loaded
  joinRunning(p) {
    const m = this.match;
    let entry = m.roster.find((r) => r.id === p.id); // (he has been here before and went to the lobby for a moment)
    // (back on his old side, unless it is full with no bot to make room and the other side has room or a bot)
    if (entry && TEAMS(m.mode) && m.fill && this.teamSize(entry.team) >= m.total / 2 && !this.botToGo(entry.team)) {
      const o = 1 - entry.team;
      if (this.teamSize(o) < m.total / 2 || this.botToGo(o)) {
        entry.team = o; entry.outfit = o === 0 ? 'vanguard' : 'raven';
        if (m.score.has(p.id)) m.score.get(p.id).team = o;
      }
    }
    if (!entry) {
      const n = m.roster.filter((r) => !r.bot).length + 1;
      const team = TEAMS(m.mode) ? this.teamForJoiner() : 2 + 100 + n;
      entry = { id: p.id, name: p.name, team, bot: false, outfit: TEAMS(m.mode) ? (team === 0 ? 'vanguard' : 'raven') : FFA_OUTFITS[n % FFA_OUTFITS.length] };
      m.roster.push(entry);
      m.score.set(p.id, { kills: 0, deaths: 0, points: 0, team, tier: 0 });
    }
    m.alive.add(p.id);
    p.team = entry.team; p.inMatch = true; p.loaded = false;
    this.others(p, { t: 'joined', entry, score: m.score.get(p.id) });
    // a bot makes room for him, if the match is fuller than it was made for: one of his side, if his side now has
    // more than its half (any one where there are no sides). The computer that runs the bots lets it go where
    // nobody sees it vanish: when it is down, or as the next round begins (Search and Destroy; in the freeze before
    // a round, as soon as he is up in it).
    if (m.fill && (TEAMS(m.mode) ? this.teamSize(entry.team) > m.total / 2 : this.headcount() > m.total)) {
      const go = this.botToGo(entry.team);
      if (go) { go.leaving = true; this.others(p, { t: 'botout', id: go.id }); }
    }
    p.sock.send({ t: 'start', cfg: this.startCfg() });
    this.broadcastLobby();
  }
  // the side for someone new: the smaller one; between even sides the one with a bot to make room for him, then the
  // one with fewer people on it
  teamForJoiner() {
    const s0 = this.teamSize(0), s1 = this.teamSize(1);
    if (s0 !== s1) return s0 < s1 ? 0 : 1;
    const b0 = !!this.botToGo(0), b1 = !!this.botToGo(1);
    if (b0 !== b1) return b0 ? 0 : 1;
    return this.humans(0) <= this.humans(1) ? 0 : 1;
  }
  inMatchNow(r) { return r.bot ? !r.leaving : !!(this.players.get(r.id) && this.players.get(r.id).inMatch); }
  teamSize(t) { return this.match.roster.filter((r) => r.team === t && this.inMatchNow(r)).length; }
  humans(t) { return this.match.roster.filter((r) => r.team === t && !r.bot && this.inMatchNow(r)).length; }
  headcount() { return this.match.roster.filter((r) => this.inMatchNow(r)).length; }
  botToGo(team) {
    const M = this.match, sides = TEAMS(M.mode), list = M.roster.filter((r) => r.bot && !r.leaving && (!sides || r.team === team));
    return list[list.length - 1] || null;
  }
  // Someone has left the running match (gone, or back to the room for a while): with bots, the match keeps its size.
  // A bot that was to make room on his side stays after all; if it has gone already, a new one comes in for him.
  refill(entry) {
    const m = this.match;
    // (not in Warzone: nobody comes into it once it runs, and a bot added there would never leave the plane; while
    // the match loads, go() evens it out)
    if (!m || !m.fill || !m.joinable || !entry || entry.bot || this.state !== 'match') return;
    const sides = TEAMS(m.mode), team = entry.team;
    if (!this.short(team)) return;
    const stay = m.roster.filter((r) => r.bot && r.leaving && (!sides || r.team === team)).pop();
    if (stay) { stay.leaving = false; this.others(null, { t: 'botstay', id: stay.id }); return; }
    this.botIn(team);
  }
  // that side has fewer than its half of the match (or, without sides, the match fewer than it was made for)
  short(team) { const m = this.match; return TEAMS(m.mode) ? this.teamSize(team) < m.total / 2 : this.headcount() < m.total; }
  // the bots go to somebody else in the match: one whose match is built already, if there is one
  passAuth() {
    const m = this.match, q = this.connected().filter((x) => x.inMatch);
    m.auth = (q.find((x) => x.loaded) || q[0])?.id || null;
    if (m.auth) this.others(null, { t: 'auth', id: m.auth });
  }
  // a new bot comes into the running match on that side: everybody gets it as one who joined, the PC with the bots
  // makes it real
  botIn(team) {
    const m = this.match, sides = TEAMS(m.mode);
    const taken = new Set(m.roster.map((r) => r.name)), name = shuffled(BOT_NAMES).find((x) => !taken.has(x)) || 'Bot ' + (m.botSeq + 1);
    const id = 'b' + ++m.botSeq, n = m.roster.length;
    const bot = { id, name, team: sides ? team : 2 + 200 + m.botSeq, bot: true, outfit: sides ? (team === 0 ? 'vanguard' : 'raven') : FFA_OUTFITS[n % FFA_OUTFITS.length], weapon: m.mode === 'gun' || m.mode === 'sd' ? 'pistol' : pickWeapon() };
    m.roster.push(bot);
    m.score.set(id, { kills: 0, deaths: 0, points: 0, team: bot.team, tier: 0 });
    m.alive.add(id);
    this.others(null, { t: 'joined', entry: bot, score: m.score.get(id) });
  }
  // as the match goes live: whoever dropped out while it loaded leaves a gap, a bot fills it
  evenOut() {
    const m = this.match;
    if (!m || !m.fill || !m.joinable) return;
    const sides = TEAMS(m.mode);
    for (let guard = 0; guard < 24; guard++) {
      const t = sides ? (this.short(0) && (!this.short(1) || this.teamSize(0) <= this.teamSize(1)) ? 0 : this.short(1) ? 1 : -1) : this.short(0) ? 0 : -1;
      if (t < 0) break;
      this.botIn(t);
    }
  }

  // what somebody says about his body
  died(from, m) {
    const M = this.match;
    if (!M || this.state !== 'match') return;
    if (M.mode === 'br' && !M.alive.has(m.id)) return; // (two got him at the same moment: the first one did)
    const v = M.score.get(m.id), k = m.by && M.score.get(m.by);
    if (v) v.deaths++;
    if (k && m.by !== m.id) {
      k.kills++;
      k.points += 100 + (m.part === 'head' ? 25 : 0);
      if (TEAMS(M.mode) && (k.team === 0 || k.team === 1)) M.team[k.team]++;
    }
    // Gun Game: a kill with a gun is the next weapon. Stabbed: the victim falls back and the knife gains nothing, except on the last level, where it wins.
    let gunWon = false;
    if (M.mode === 'gun') {
      const last = GUN_LEVELS - 1;
      if (!k || m.by === m.id) { if (v) v.tier = Math.max(0, v.tier - 1); }
      else if (m.w === 'knife' || m.w === 'MESSER') { if (k.tier >= last) gunWon = true; else if (v) v.tier = Math.max(0, v.tier - 1); } // (a person's stab comes by the knife's id, a bot's by its name)
      else if (k.tier < last) k.tier++;
    }
    this.others(from, { ...m, t: 'died', from: from.id });
    this.others(null, { t: 'sc', id: m.id, d: v ? v.deaths : 0, by: m.by || null, k: k ? k.kills : undefined, p: k ? k.points : undefined, team: M.team, tv: v ? v.tier : undefined, tk: k ? k.tier : undefined });
    if (M.mode === 'br') {
      M.alive.delete(m.id);
      this.checkLast(m.rest);
    } else if (M.mode === 'tdm') {
      if (M.team[0] >= M.limit || M.team[1] >= M.limit) this.endMatch(M.team[0] >= M.limit ? 0 : 1);
    } else if (M.mode === 'gun') {
      if (gunWon) this.endMatch(m.by);
    } else if (M.mode !== 'wing' && M.mode !== 'sd' && k && k.kills >= M.limit) this.endMatch(m.by); // (Wingman: the flag decides, or the clock; S&D: the rounds)
  }

  checkLast(rest = 0) {
    const M = this.match;
    if (M.mode !== 'br' || this.ending) return;
    // one left, or nobody left who is a person: nobody has to wait for the bots to finish it among themselves
    const people = [...M.alive].filter((id) => { const p = this.players.get(id); return p && p.inMatch; });
    if (M.alive.size > 1 && people.length) return;
    // (so the last shot gets seen, and a finisher finishes)
    this.ending = true;
    setTimeout(() => { this.ending = false; if (this.match === M) this.endMatch(M.alive.size === 1 ? [...M.alive][0] : null); }, 2500 + Math.min(10, +rest || 0) * 2000);
  }

  // the clock has run out. Wingman: whoever holds the flag (nobody: more kills)
  timeUp() {
    const M = this.match, o = M && M.mode === 'wing' && Array.isArray(M.obj) && M.obj[0] ? M.obj[0][0] : -1;
    this.endMatch(o === 0 || o === 1 ? o : this.leader(), 'time');
  }

  endMatch(winner, how) {
    const M = this.match;
    if (!M || this.state === 'lobby') return;
    const board = M.roster.map((r) => { const s = M.score.get(r.id) || { kills: 0, deaths: 0, tier: 0 }; return { id: r.id, name: r.name, bot: r.bot, team: r.team, kills: s.kills, deaths: s.deaths, tier: s.tier }; }).sort((a, b) => (M.mode === 'gun' ? b.tier - a.tier : 0) || b.kills - a.kills);
    this.everyone({ t: 'end', winner, how: how || null, board, team: M.team, mode: M.mode });
    for (const p of this.connected()) { p.inMatch = false; p.loaded = false; }
    this.resetLobby();
    this.broadcastLobby();
  }

  pings() { const o = {}; for (const p of this.players.values()) o[p.id] = p.rtt || 0; return o; }

  // ---- everything that arrives: one message, or several said in one go
  take(p, m) {
    if (!m || typeof m !== 'object' || !this.players.has(p.id)) return;
    if (m.t === 'B' && Array.isArray(m.m)) { for (const x of m.m.slice(0, 64)) if (x && typeof x === 'object' && x.t !== 'B') this.receive(p, x); } else this.receive(p, m);
  }

  receive(p, m) {
    switch (m.t) {
      case 'ping': p.rtt = Math.max(0, Math.min(9999, Math.round(+m.r) || 0)); p.sock.send({ t: 'pong', c: m.c }); break;
      case 'chat': { const text = String(m.text || '').trim().slice(0, 160); if (text) this.say(p, text); break; }
      case 'vote': this.vote(p, m.stage, m.v); break;
      case 'solo': this.solo(p); break;
      case 'fps': p.fps = +m.v || 0; break;
      case 'rejoin': if (this.state === 'match' && this.match.joinable && !p.inMatch) this.joinRunning(p); break;
      case 'loaded':
        p.loaded = true;
        if (this.state === 'match' && p.inMatch) p.sock.send({ t: 'go', auth: this.match.auth, running: true });
        else this.checkLoaded();
        break;
      case 'died': this.died(p, m); break;
      case 'botgone': {
        // the bot that made room has gone on the computer that ran it: out of the match for everybody
        const M = this.match;
        if (!M || p.id !== M.auth) break;
        const i = M.roster.findIndex((r) => r.id === m.id && r.bot);
        if (i < 0) break;
        const r = M.roster[i];
        M.roster.splice(i, 1); M.score.delete(m.id); M.alive.delete(m.id);
        this.others(p, { t: 'left', id: m.id, bot: true });
        // (it was told to stay, as whoever it made room for went again, but it had gone already: a new one comes in)
        if (!r.leaving && M.fill && M.joinable && this.state === 'match' && this.short(r.team)) this.botIn(r.team);
        break;
      }
      case 'hit': {
        if (!this.match || !p.inMatch) break;
        // to whoever owns the one that was hit: his own client decides what it does to him
        const owner = m.to[0] === 'b' ? this.players.get(this.match.auth) : this.players.get(m.to);
        if (owner && owner !== p) owner.sock.send({ ...m, from: p.id });
        break;
      }
      case 'take': {
        // two grabbing the same thing: the first one has it
        if (!this.match || !p.inMatch) break;
        if (this.match.taken.has(m.nid)) { p.sock.send({ t: 'lost', nid: m.nid }); break; }
        this.match.taken.add(m.nid);
        this.others(p, { ...m, from: p.id });
        break;
      }
      case 'obj':
        // Wingman: the flag as the PC with the bots sees it (it decides it); a team that held it for the minute has won
        if (!this.match || this.state !== 'match' || p.id !== this.match.auth || (this.match.mode !== 'wing' && this.match.mode !== 'sd')) break;
        this.match.obj = m.s;
        this.others(p, { t: 'obj', s: m.s });
        if (m.win === 0 || m.win === 1) this.endMatch(m.win, this.match.mode === 'sd' ? 'rounds' : 'hold');
        break;
      case 'st': case 'bots':
        if (this.match && p.inMatch) this.others(p, { ...m, from: p.id }, true);
        break;
      case 'shot': case 'ev':
        if (this.match && p.inMatch) this.others(p, { ...m, from: p.id });
        break;
      case 'bye': this.remove(p); p.sock.close(); break;
      case 'tolobby':
        // he has seen enough: back in the lobby while the others go on (also while it loads, from the wait for the others)
        if (this.match && p.inMatch && (this.state === 'match' || this.state === 'loading')) {
          p.inMatch = false; p.loaded = false; this.match.alive.delete(p.id); this.others(p, { t: 'left', id: p.id, stays: true });
          if (this.match.auth === p.id) this.passAuth();
          if (!this.connected().some((q) => q.inMatch)) this.endMatch(null);
          else if (this.state === 'loading') { this.checkLoaded(); this.broadcastLobby(); }
          else { this.refill(this.match.roster.find((r) => r.id === p.id)); this.checkLast(); this.broadcastLobby(); }
        }
        break;
      default: break;
    }
  }
}

// ---------------------------------------------------------------------------
// Links between two servers. The room's server holds one per server whose players are in the room, and every other
// server holds one to the room. On it: the players' messages (channel|message) and a few words of their own (!{...}).
// ---------------------------------------------------------------------------
// One player of another computer, seen from the room: what the room says to him goes over the link.
class RemotePort {
  constructor(link, c) { this.link = link; this.c = c; this.p = null; this.closed = false; }
  send(obj) { this.sendRaw(JSON.stringify(obj)); }
  sendRaw(text, droppable = false) { if (!this.closed) this.link.send(this.c + '|' + text, droppable); }
  get backlog() { return this.link.backlog; }
  // the room sends him away (he said bye): over there his game hears it
  close() { if (this.closed) return; this.link.control({ k: 'close', c: this.c }); this.gone(); }
  // he is gone, whichever way
  gone() {
    this.closed = true;
    if (this.link.ports) this.link.ports.delete(this.c);
    const room = this.link.svc.room, p = this.p;
    this.p = null;
    if (p && room) room.remove(p);
  }
}

// TCP: the same frames as the WebSocket of the browsers, the text as it is
class TcpLink {
  constructor(svc, sock, peer, head) {
    this.svc = svc; this.peer = peer; this.kind = 'tcp'; this.up = true; this.closed = false;
    this.onframe = null; this.onclose = null;
    this.lastIn = Date.now(); this.lastOut = Date.now();
    this.sock = new Socket(sock, true);
    this.sock.onmessage = (text) => {
      this.lastIn = Date.now();
      if (text === '!ka' || !this.onframe) return;
      try { this.onframe(text); } catch (e) { console.error('mp link: ' + e.message); }
    };
    this.sock.onclose = () => this.close(false);
    if (head && head.length) this.sock.feed(head);
  }
  get backlog() { return this.sock.backlog; }
  send(text, droppable = false) {
    if (this.closed || (droppable && this.sock.backlog > FULL_LINE)) return;
    this.sock.sendRaw(text); this.lastOut = Date.now();
  }
  control(obj) { this.send('!' + JSON.stringify(obj)); }
  tick(now) {
    if (this.closed) return;
    if (now - this.lastIn > DEAD_MS) { this.close(); return; }
    if (now - this.lastOut > IDLE_MS) { this.sock.sendRaw('!ka'); this.lastOut = now; }
  }
  close() {
    if (this.closed) return;
    this.closed = true;
    try { this.sock.close(); } catch (e) { /* gone anyway */ }
    const f = this.onclose; this.onclose = null;
    if (f) f();
  }
}

// UDP: numbered pieces that are sent again until the other side says it has them, and states that may get lost (the
// next one is newer anyway). Everything goes through the server's one UDP socket: the answers to its own packets are
// what a firewall lets in.
class UdpLink {
  constructor(svc, peer, id) {
    this.svc = svc; this.peer = peer; this.id = id; this.kind = 'udp';
    this.up = false; this.closed = false; this.onframe = null; this.onclose = null; this.onaccept = null;
    this.seq = 0; this.flight = new Map(); this.queue = []; this.bytes = 0;  // going out
    this.next = 1; this.held = new Map(); this.part = '';                   // coming in
    this.uout = []; this.useq = 0; this.uin = 0;                            // states
    this.ackDue = false; this.soonSet = false;
    this.lastIn = Date.now(); this.lastOut = 0; this.srtt = 0; this.rto = 200;
  }
  get backlog() { return this.bytes; }
  send(text, droppable = false) {
    if (this.closed) return;
    if (droppable) this.uout.push(text);
    else for (let i = 0; i < text.length; i += CHUNK) { const piece = text.slice(i, i + CHUNK); this.queue.push([++this.seq, piece, i + CHUNK < text.length ? 1 : 0]); this.bytes += piece.length; }
    this.soon();
  }
  control(obj) { this.send('!' + JSON.stringify(obj)); }
  soon() { if (this.soonSet) return; this.soonSet = true; setImmediate(() => { this.soonSet = false; this.flush(); }); }
  due(e, now) { return !e.at || now - e.at >= this.rto * Math.min(4, 1 << Math.max(0, e.n - 1)); }

  flush(now = Date.now()) {
    if (this.closed) return;
    while (this.queue.length && this.flight.size < WINDOW) { const it = this.queue.shift(); this.flight.set(it[0], { it, at: 0, n: 0 }); }
    let s = [], u = [], size = 0;
    const out = () => {
      const pkt = { t: 'L', l: this.id, a: this.next - 1 };
      if (this.held.size) pkt.k = [...this.held.keys()].slice(0, 32);
      if (s.length) pkt.s = s;
      if (u.length) pkt.u = u;
      this.svc.sendTo(this.peer, pkt);
      this.lastOut = now; this.ackDue = false; s = []; u = []; size = 0;
    };
    // (sizes as written into the packet: quotes and the like come out longer)
    const bytes = (x) => Buffer.byteLength(JSON.stringify(x));
    for (const e of this.flight.values()) {
      if (!this.due(e, now)) continue;
      // (sent this often and never answered: the way there is broken, whatever still comes from there)
      if (e.n >= GIVE_UP) { this.close(); return; }
      const b = e.b || (e.b = bytes(e.it) + 1);
      if (size + b > PACKET && (s.length || u.length)) out();
      s.push(e.it); size += b; e.at = now; e.n++;
    }
    for (const text of this.uout) {
      const item = [++this.useq, text], b = bytes(item) + 1;
      if (size + b > PACKET && (s.length || u.length)) out();
      u.push(item); size += b;
    }
    this.uout = [];
    if (s.length || u.length || this.ackDue) out();
  }

  packet(m) {
    if (this.closed) return;
    this.lastIn = Date.now();
    if (m.t === 'LA' || m.t === 'LN') { if (!this.up && this.onaccept) this.onaccept(m.t === 'LA'); return; }
    if (m.x) { this.close(false); return; }
    if (!this.up && this.onaccept) this.onaccept(true); // (data from the other side: it has taken the link)
    // (only what this end would send: whole numbers, pieces no longer than a piece)
    if (Number.isInteger(m.a)) this.acked(m.a, Array.isArray(m.k) ? m.k.slice(0, 32).filter(Number.isInteger) : null);
    let got = false;
    if (Array.isArray(m.s)) for (const it of m.s) {
      if (!Array.isArray(it) || !Number.isInteger(it[0]) || typeof it[1] !== 'string' || it[1].length > CHUNK) continue;
      got = true;
      if (it[0] >= this.next && it[0] < this.next + WINDOW * 2 && !this.held.has(it[0])) this.held.set(it[0], it);
    }
    while (this.held.has(this.next)) {
      const it = this.held.get(this.next);
      this.held.delete(this.next); this.next++;
      this.part += it[1];
      if (this.part.length > (4 << 20)) { this.close(); return; }
      if (!it[2]) { const text = this.part; this.part = ''; this.deliver(text); if (this.closed) return; }
    }
    if (got) { this.ackDue = true; this.soon(); }
    if (Array.isArray(m.u)) for (const x of m.u) {
      if (!Array.isArray(x) || !Number.isInteger(x[0]) || typeof x[1] !== 'string' || x[0] <= this.uin) continue;
      this.uin = x[0];
      this.deliver(x[1]);
      if (this.closed) return;
    }
  }
  acked(a, sack) {
    const now = Date.now();
    for (const [seq, e] of this.flight) {
      if (seq > a && !(sack && sack.includes(seq))) continue;
      if (e.n === 1 && e.at) { const r = now - e.at; this.srtt = this.srtt ? this.srtt * 0.875 + r * 0.125 : r; this.rto = Math.max(60, Math.min(1000, this.srtt * 2 + 40)); }
      this.flight.delete(seq); this.bytes -= e.it[1].length;
    }
    if (this.queue.length) this.soon();
  }
  deliver(text) { if (this.onframe) { try { this.onframe(text); } catch (e) { console.error('mp link: ' + e.message); } } }
  tick(now) {
    if (this.closed) return;
    if (now - this.lastIn > (this.up ? DEAD_MS : LINK_MS + 1000)) { this.close(); return; }
    if (!this.up) return;
    let go = this.ackDue || now - this.lastOut > IDLE_MS; // (nothing to say for a while: an empty packet keeps the way open)
    if (!go) for (const e of this.flight.values()) if (this.due(e, now)) { go = true; break; }
    if (go) { this.ackDue = true; this.flush(now); }
  }
  close(tell = true) {
    if (this.closed) return;
    this.closed = true;
    clearInterval(this.hello);
    if (tell && this.up) for (let i = 0; i < 3; i++) this.svc.sendTo(this.peer, { t: 'L', l: this.id, x: 1 });
    this.svc.udpLinks.delete(this.id);
    if (this.onaccept && !this.up) { const a = this.onaccept; this.onaccept = null; a(false); }
    const f = this.onclose; this.onclose = null;
    if (f) f();
  }
}

const wait = (ms) => new Promise((r) => setTimeout(r, ms));

// ---------------------------------------------------------------------------
// One per server: the games connected to it, the search for the room, the room itself or the way to it
// ---------------------------------------------------------------------------
class Service {
  constructor(port) {
    this.port = port;                 // (the HTTP port: the way in for browsers and TCP links)
    this.me = crypto.randomBytes(4).toString('hex');
    this.state = 'idle';              // idle | search | host | member
    this.room = null;                 // the room, when it is on this computer
    this.up = null; this.upPeer = null; // the link to the room on another computer
    this.clients = new Map(); this.nextClient = 1; // the games connected to this server
    this.links = new Set();           // other servers' links into the room here
    this.udpLinks = new Map();        // the UDP ones, both ways, by id
    this.peers = new Map();           // the other servers heard of
    this.cant = new Map();            // rooms (by address) this computer didn't get into, and when
    this.foreign = new Map();         // servers of another version of the game: address, when last heard
    this.trying = new Set();
    this.sentTo = new Map();          // (the test firewall: where packets went, and when)
    this.fw = null; this.fwBusy = false; // 'blocked': the firewall here probably keeps browsers of other computers out
    this.udp = null; this.udpReady = null; this.udpPort = 0;
    this.onLan = null; this.started = false; this.timer = null; this.ticks = 0; this.slowAt = 0; this.emptyFor = 0;
    this.lastLobby = null;            // (member) the room's last word on the lobby, to show again with this computer's notes
    this.lastInfo = null; this.addrCache = null; this.addrAt = 0;
  }

  // ---- the games on this computer (and browsers of others that got their page from here)
  accept(req, sock) {
    if (!fromHere(req.headers.origin, req.headers.host)) { sock.destroy(); return; }
    const ws = acceptUpgrade(req, sock);
    if (!ws) return;
    const peer = String(req.socket.remoteAddress).replace('::ffff:', '');
    const c = { id: this.nextClient++, ws, name: null, guest: !this.isLocalIp(peer), p: null, open: false };
    ws.onclose = () => this.dropClient(c);
    ws.onmessage = (m) => { try { this.fromClient(c, m); } catch (e) { console.error('mp: ' + e.message); } };
  }

  fromClient(c, m) {
    if (!c.name) {
      if (!m || m.t !== 'hello') return;
      if (m.ver !== VERSION) { c.ws.send({ t: 'refused', why: 'Andere Spielversion' }); c.ws.close(); return; }
      c.name = String(m.name || '').slice(0, 32) || 'Spieler';
      this.clients.set(c.id, c);
      this.start();
      this.place(c);
      return;
    }
    if (c.p) { if (this.room) this.room.take(c.p, m); return; }
    if (c.open && this.up) this.forward(c, m);
    // (while the search runs there is no room yet: nothing he says matters until then)
  }

  // to the room on the other computer: states may get lost on the way, everything else arrives, in order
  forward(c, m) {
    const list = m && m.t === 'B' && Array.isArray(m.m) ? m.m.slice(0, 64) : [m], keep = [];
    for (const x of list) {
      if (!x || typeof x !== 'object' || x.t === 'B') continue;
      if (x.t === 'st' || x.t === 'bots') this.up.send(c.id + '|' + JSON.stringify(x), true);
      else keep.push(x);
    }
    if (keep.length) this.up.send(c.id + '|' + JSON.stringify(keep.length === 1 ? keep[0] : { t: 'B', m: keep }));
  }

  // where somebody new goes: into the room here, through the link to the one over there, or he waits for the search
  place(c) {
    if (this.state === 'host' && this.room) this.enter(c);
    else if (this.state === 'member' && this.up) this.openChannel(c);
    else { c.ws.send({ t: 'search' }); this.search(); }
  }
  enter(c) { c.open = false; c.p = this.room.add(c.ws, c.name); c.p.guest = c.guest; }
  openChannel(c) {
    c.p = null; c.open = true;
    this.up.control({ k: 'open', c: c.id });
    this.up.send(c.id + '|' + JSON.stringify({ t: 'hello', name: c.name, ver: VERSION }));
  }

  dropClient(c) {
    if (!this.clients.delete(c.id)) return;
    if (c.p && this.room) this.room.remove(c.p);
    if (c.open && this.up) this.up.control({ k: 'close', c: c.id });
    c.p = null; c.open = false;
    if (this.clients.size) return;
    // nobody on this computer plays any more (a room here stays as long as somebody is in it)
    if (this.state === 'member') this.leaveUp();
    else if (this.state === 'search') { this.searchToken = null; this.state = 'idle'; }
  }
  leaveUp() {
    const l = this.up;
    this.up = null; this.upPeer = null; this.lastLobby = null; this.state = 'idle';
    if (l) { l.onclose = null; l.close(); }
  }

  // ---- the search: the oldest room this computer gets into, or a room of its own
  search() {
    if (this.state === 'search') return;
    this.state = 'search';
    const token = this.searchToken = {};
    // (whatever goes wrong in there, the games here don't wait forever: a new search a moment later)
    this.runSearch(token).catch((e) => {
      console.error('mp search: ' + e.message);
      if (token !== this.searchToken) return;
      this.searchToken = null; this.state = 'idle';
      setTimeout(() => { if (this.state === 'idle' && this.clients.size) this.search(); }, 1000);
    });
  }
  async runSearch(token) {
    await this.listenUdp();
    const t0 = Date.now();
    let asked = 0;
    for (;;) {
      if (token !== this.searchToken) return;
      const gone = Date.now() - t0;
      if (asked * 600 <= gone) { asked++; this.discover(); }
      if (gone >= LOOK_MS || (gone >= SETTLE_MS && this.roomsNow().length)) break;
      await wait(100);
    }
    for (const peer of this.roomsNow()) {
      const link = await this.connectTo(peer);
      if (token !== this.searchToken) { if (link) link.close(); return; }
      if (link) { this.becomeMember(link, peer); return; }
    }
    if (token === this.searchToken) this.becomeHost();
  }
  discover() { this.sendAll({ t: 'who' }); this.sweep({ t: 'who' }); }
  // the rooms heard of lately, the oldest first
  roomsNow() {
    const now = Date.now();
    return [...this.peers.values()].filter((p) => p.room && p.udp && now - p.roomAt < PEER_MS).sort((a, b) => a.room.born - b.room.born || (a.room.id < b.room.id ? -1 : 1));
  }

  becomeHost() {
    this.searchToken = null;
    if (!this.clients.size) { this.state = 'idle'; return; }
    this.state = 'host';
    this.room = new Room(this);
    this.emptyFor = 0;
    for (const c of this.clients.values()) this.enter(c);
    this.beacon();
    this.sweep(this.roomInfo());
  }

  becomeMember(link, peer) {
    this.searchToken = null;
    if (!this.clients.size) { link.close(); this.state = 'idle'; return; }
    this.state = 'member'; this.up = link; this.upPeer = peer; this.lastLobby = null;
    link.onframe = (text) => this.fromHost(link, text);
    link.onclose = () => this.upLost(link);
    for (const c of this.clients.values()) this.openChannel(c);
  }

  fromHost(link, text) {
    if (link !== this.up) return;
    if (text[0] === '!') {
      let m;
      try { m = JSON.parse(text.slice(1)); } catch (e) { return; }
      if (!m || typeof m !== 'object') return;
      if (m.k === 'close') { const c = this.clients.get(m.c); if (c && c.open) { c.open = false; c.ws.close(); } }
      else if (m.k === 'moved' && m.to && typeof m.to === 'object') this.follow(m.to);
      return;
    }
    const bar = text.indexOf('|'), c = bar > 0 ? this.clients.get(+text.slice(0, bar)) : null;
    if (!c || !c.open) return;
    let body = text.slice(bar + 1);
    // (what the lobby says about the network is about this computer, not the one with the room)
    if (body.startsWith('{"t":"lobby"')) { this.lastLobby = body; body = this.withInfo(body); if (!body) return; }
    c.ws.sendRaw(body);
  }
  withInfo(body) { try { return JSON.stringify(Object.assign(JSON.parse(body), this.netInfo())); } catch (e) { return null; } }

  // the room over there is gone: the games here wait for the next one, which the search finds or opens
  upLost(link) {
    if (link !== this.up) return;
    // (that room is gone with it: the search doesn't wait for it to answer)
    if (this.upPeer) { this.upPeer.room = null; this.cant.delete(this.upPeer.ip); }
    this.up = null; this.upPeer = null; this.lastLobby = null; this.state = 'idle';
    for (const c of this.clients.values()) { c.open = false; c.ws.send({ t: 'search', lost: true }); }
    if (this.clients.size) this.search();
  }

  // the room has gone over to another computer: after it
  follow(to) {
    const old = this.up;
    if (old) { old.onclose = null; setTimeout(() => old.close(), 200); }
    this.up = null; this.upPeer = null; this.lastLobby = null;
    for (const c of this.clients.values()) c.open = false;
    this.state = 'search';
    const token = this.searchToken = {};
    const known = this.peers.get(String(to.id));
    const peer = known && known.room && known.udp ? known : this.peerFrom(to);
    this.connectTo(peer).then((link) => {
      if (token !== this.searchToken) { if (link) link.close(); return; }
      if (link) { this.becomeMember(link, peer); return; }
      this.state = 'idle';
      for (const c of this.clients.values()) c.ws.send({ t: 'search', lost: true });
      if (this.clients.size) this.search();
    }).catch((e) => { console.error('mp follow: ' + e.message); if (token === this.searchToken) { this.searchToken = null; this.state = 'idle'; if (this.clients.size) this.search(); } });
  }
  // (the address as the room's old computer saw it: if the new room is on that computer, its own address)
  peerFrom(to) {
    const ip = String(to.ip || ''), id = String(to.id || '');
    const p = { id, ip: this.isLocalIp(ip) ? '127.0.0.1' : ip, lan: ip, udp: +to.udp || 0, http: +to.http || 0, room: to.room && typeof to.room === 'object' ? { id: String(to.room.id), born: +to.room.born || 0, players: 0, state: 'lobby', cant: [] } : null, roomAt: Date.now(), at: Date.now() };
    if (id) this.peers.set(id, p);
    return p;
  }

  // Two rooms in one network become one: the younger gives way to the older. Unless nobody gets into the older one
  // from where the younger is: then the room ends up where it works.
  consider(peer) {
    const r = this.room, pr = peer.room;
    if (this.state !== 'host' || !r || r.state !== 'lobby' || !pr || pr.id === r.id || this.trying.size) return;
    const older = pr.born < r.born || (pr.born === r.born && pr.id < r.id);
    const shut = !older && !this.links.size && !this.guestsHere() && pr.cant.some((ip) => this.isLocalIp(ip));
    if (!older && !shut) return;
    if (Date.now() - (this.cant.get(peer.ip) || 0) < RETRY_MS) return;
    this.trying.add(peer.id);
    this.connectTo(peer).then((link) => {
      this.trying.delete(peer.id);
      if (!link) return;
      if (this.state !== 'host' || this.room !== r || r.state !== 'lobby') { link.close(); return; }
      this.giveWay(link, peer, pr);
    }).catch((e) => { this.trying.delete(peer.id); console.error('mp merge: ' + e.message); });
  }

  // this room goes into the other one: whoever is in it over the network follows, the players here come along
  // (pr: that room as it was heard of when this began; by now the other computer may have said something else)
  giveWay(link, peer, pr) {
    const r = this.room;
    const to = { id: peer.id, ip: peer.ip === '127.0.0.1' ? (this.lanAddress() || '127.0.0.1') : peer.ip, udp: peer.udp, http: peer.http, room: { id: pr.id, born: pr.born } };
    for (const l of this.links) { l.onclose = null; l.control({ k: 'moved', to }); setTimeout(() => l.close(), 300); }
    this.links.clear();
    this.room = null;
    if (r) r.resetLobby();
    this.tellNoRoom();
    for (const c of this.clients.values()) c.p = null;
    this.becomeMember(link, peer);
  }

  closeRoom() {
    const r = this.room;
    this.room = null;
    if (r) r.resetLobby();
    for (const l of [...this.links]) { l.onclose = null; l.close(); }
    this.links.clear();
    this.tellNoRoom();
    if (this.state === 'host') this.state = 'idle';
  }

  // ---- links: TCP where it gets through, UDP a moment later or where it doesn't
  connectTo(peer) {
    return new Promise((resolve) => {
      let done = false, udp = null, cancelTcp = null, later = null;
      const finish = (link) => {
        if (done) { if (link) link.close(); return; }
        done = true; clearTimeout(timer); clearTimeout(later);
        if (cancelTcp) { const c = cancelTcp; cancelTcp = null; c(); }
        if (udp && udp !== link) udp.close(udp.up);
        if (link) this.cant.delete(peer.ip); else this.cant.set(peer.ip, Date.now());
        resolve(link);
      };
      const timer = setTimeout(() => finish(null), LINK_MS);
      const goUdp = () => { if (done || udp || !this.udp || !peer.udp) return; udp = this.openUdpLink(peer, (l) => finish(l)); };
      if (!NO_TCP && peer.http) {
        cancelTcp = this.tcpLink(peer, (l) => { cancelTcp = null; if (l) finish(l); else goUdp(); });
        later = setTimeout(goUdp, UDP_AFTER_MS);
      } else goUdp();
    });
  }

  tcpLink(peer, done) {
    let settled = false, buf = Buffer.alloc(0);
    const s = net.connect({ host: peer.ip, port: peer.http });
    const fail = () => { if (settled) return; settled = true; clearTimeout(t); s.destroy(); done(null); };
    const t = setTimeout(fail, LINK_MS - 300);
    s.on('error', fail);
    s.once('connect', () => s.write(`GET /mp/link HTTP/1.1\r\nHost: ${peer.ip}:${peer.http}\r\nUpgrade: bw69-link\r\nConnection: Upgrade\r\nX-BW69: ${VERSION} ${this.me} ${peer.room ? peer.room.id : '-'}\r\n\r\n`));
    const onData = (d) => {
      buf = Buffer.concat([buf, d]);
      const end = buf.indexOf('\r\n\r\n');
      if (end < 0) { if (buf.length > 4096) fail(); return; }
      s.removeListener('data', onData);
      if (!/^HTTP\/1\.1 101/.test(buf.subarray(0, end).toString('latin1'))) { fail(); return; }
      settled = true; clearTimeout(t);
      s.removeListener('error', fail);
      done(new TcpLink(this, s, peer, buf.subarray(end + 4)));
    };
    s.on('data', onData);
    return fail;
  }

  // (the room's end of a TCP link)
  acceptLink(req, sock, head) {
    const h = String(req.headers['x-bw69'] || '').split(' ');
    if (req.headers.origin || String(req.headers.upgrade || '').toLowerCase() !== 'bw69-link' || +h[0] !== VERSION || !h[1] || TEST_FW) { sock.destroy(); return; }
    if (this.state !== 'host' || !this.room || this.room.id !== h[2] || this.links.size >= MAX_LINKS) { try { sock.end('HTTP/1.1 409 Conflict\r\nConnection: close\r\n\r\n'); } catch (e) { sock.destroy(); } return; }
    sock.write('HTTP/1.1 101 Switching Protocols\r\nUpgrade: bw69-link\r\nConnection: Upgrade\r\n\r\n');
    const ip = String(req.socket.remoteAddress).replace('::ffff:', '');
    this.adopt(new TcpLink(this, sock, { id: h[1], ip }, head));
  }

  openUdpLink(peer, done) {
    const id = crypto.randomBytes(6).toString('hex'), l = new UdpLink(this, peer, id);
    this.udpLinks.set(id, l);
    const hello = () => this.sendTo(peer, { t: 'LH', l: id, room: peer.room ? peer.room.id : '-' });
    l.onaccept = (ok) => { l.onaccept = null; clearInterval(l.hello); if (ok) { l.up = true; done(l); } else { l.close(false); done(null); } };
    l.hello = setInterval(hello, HELLO_MS);
    hello();
    return l;
  }

  // (the room's end of a UDP link: the same link however often the hello comes, it may have crossed an answer)
  linkHello(peer, m) {
    const id = String(m.l || '');
    if (!/^[0-9a-f]{8,16}$/.test(id)) return;
    let l = this.udpLinks.get(id);
    if (!l) {
      if (this.state !== 'host' || !this.room || this.room.id !== m.room || this.links.size >= MAX_LINKS) { this.sendTo(peer, { t: 'LN', l: id }); return; }
      l = new UdpLink(this, peer, id);
      l.up = true;
      this.udpLinks.set(id, l);
      this.adopt(l);
    }
    if (l.peer.id === peer.id) { l.peer = peer; this.sendTo(peer, { t: 'LA', l: id }); }
  }

  // a link into the room here: the players of that computer come and go on it
  adopt(l) {
    this.links.add(l);
    l.ports = new Map(); l.born = Date.now(); l.bareSince = Date.now();
    l.onframe = (text) => this.fromMember(l, text);
    l.onclose = () => { this.links.delete(l); for (const port of [...l.ports.values()]) port.gone(); };
  }

  fromMember(l, text) {
    if (!this.links.has(l)) return;
    if (text[0] === '!') {
      let m;
      try { m = JSON.parse(text.slice(1)); } catch (e) { return; }
      if (!m || typeof m !== 'object') return;
      const c = +m.c;
      if (!(c > 0 && Number.isInteger(c))) return;
      if (m.k === 'open' && !l.ports.has(c)) {
        // (a room this full has no place left: he is told so instead of waiting for nothing)
        if (l.ports.size >= MAX_PORTS) { l.send(c + '|' + JSON.stringify({ t: 'refused', why: 'Der Raum ist voll.' })); l.control({ k: 'close', c }); return; }
        l.ports.set(c, new RemotePort(l, c));
        l.bareSince = 0;
      } else if (m.k === 'close') {
        const port = l.ports.get(c);
        if (port) port.gone();
        if (!l.ports.size) l.bareSince = Date.now();
      }
      return;
    }
    const bar = text.indexOf('|'), port = bar > 0 ? l.ports.get(+text.slice(0, bar)) : null;
    if (!port || !this.room) return;
    let m;
    try { m = JSON.parse(text.slice(bar + 1)); } catch (e) { return; }
    if (!m || typeof m !== 'object') return;
    if (!port.p) {
      // his first word: who he is
      if (m.t !== 'hello') return;
      if (m.ver !== VERSION) { port.send({ t: 'refused', why: 'Andere Spielversion' }); port.close(); return; }
      port.p = this.room.add(port, m.name);
      port.p.guest = true;
      return;
    }
    try { this.room.take(port.p, m); } catch (e) { console.error('mp: ' + e.message); }
  }

  // ---- UDP: one socket for finding each other and for the links
  listenUdp() {
    if (this.udpReady) return this.udpReady;
    this.udpReady = new Promise((resolve) => {
      // (the usual port first; a second server on this computer takes any other: it still finds the rest, they answer it)
      const bind = (port, again) => {
        const s = dgram.createSocket({ type: 'udp4' });
        s.on('message', (b, from) => { try { this.onPacket(b, from); } catch (e) { console.error('mp udp: ' + e.message); } });
        s.once('error', () => { try { s.close(); } catch (e) { /* never bound */ } if (again) bind(0, false); else resolve(false); });
        s.bind({ port, address: TEST ? '127.0.0.1' : undefined }, () => {
          s.removeAllListeners('error');
          s.on('error', () => { /* a packet nobody could take, or no way there: never mind */ });
          this.udp = s; this.udpPort = s.address().port;
          if (!TEST) {
            try { s.setBroadcast(true); s.setMulticastTTL(1); s.setMulticastLoopback(true); } catch (e) { /* plain packets still work */ }
            try { s.addMembership(GROUP); } catch (e) { /* no multicast here */ }
            for (const a of this.addresses()) { try { s.addMembership(GROUP, a.address); } catch (e) { /* this card doesn't do multicast */ } }
          }
          resolve(true);
        });
      };
      bind(UDP_PORT, true);
    });
    return this.udpReady;
  }

  packet(obj) { return Buffer.from(JSON.stringify({ g: 'bw69', v: VERSION, from: this.me, ...obj })); }
  raw(b, port, ip) {
    if (!this.udp || !port) return;
    if (TEST_FW) this.sentTo.set(ip + ':' + port, Date.now());
    if (TEST_LOSS && Math.random() < TEST_LOSS) return;
    const go = () => { try { this.udp.send(b, port, ip); } catch (e) { /* no way there */ } };
    if (TEST_JITTER) setTimeout(go, Math.random() * TEST_JITTER); else go();
    if (TEST_DUP && Math.random() < TEST_DUP) setTimeout(go, Math.random() * (TEST_JITTER || 20));
  }
  sendTo(peer, obj) { this.raw(this.packet(obj), peer.udp, peer.ip); }
  // to everybody: multicast and broadcast, and to every server heard of (that keeps the way back open through firewalls)
  sendAll(obj) {
    if (!this.udp) return;
    const b = this.packet(obj), now = Date.now();
    if (TEST) { for (const p of TEST_PEERS) if (p !== this.udpPort) this.raw(b, p, '127.0.0.1'); return; }
    for (const addr of [GROUP, '255.255.255.255', ...this.broadcasts()]) this.raw(b, UDP_PORT, addr);
    for (const p of this.peers.values()) if (now - p.at < 60000) this.raw(b, p.udp, p.ip);
  }
  // Every computer around, one at a time. Plenty of routers swallow broadcasts between wireless devices but not this, and a
  // firewall that keeps out everything from outside lets in what answers a packet of its own: two servers that both do
  // this get through to each other.
  sweep(obj) {
    if (!this.udp) return;
    const b = this.packet(obj);
    if (TEST) { for (const p of TEST_PEERS) if (p !== this.udpPort) this.raw(b, p, '127.0.0.1'); return; }
    for (const a of this.addresses()) {
      if (a.address.startsWith('169.254.') || VIRTUAL.test(a.name)) continue;
      const net24 = a.address.slice(0, a.address.lastIndexOf('.') + 1);
      for (let i = 1; i < 255; i++) if (net24 + i !== a.address) this.raw(b, UDP_PORT, net24 + i);
    }
  }

  onPacket(buf, from) {
    // (the test firewall: only what answers a packet sent there lately)
    if (TEST_FW && Date.now() - (this.sentTo.get(from.address + ':' + from.port) || 0) >= FLOW_MS) return;
    if (buf.length > 65000) return;
    let m;
    try { m = JSON.parse(buf.toString()); } catch (e) { return; }
    if (!m || m.g !== 'bw69' || typeof m.from !== 'string' || m.from.length > 32 || m.from === this.me) return;
    if (m.v !== VERSION) { if (m.t === 'room' && (this.foreign.size < 64 || this.foreign.has(from.address))) this.foreign.set(from.address, Date.now()); return; }
    const now = Date.now(), ip = this.isLocalIp(from.address) ? '127.0.0.1' : from.address;
    let peer = this.peers.get(m.from);
    if (!peer) {
      // (a full table makes room by forgetting whoever was heard from longest ago, never the room this one is in)
      if (this.peers.size >= 256) {
        let old = null;
        for (const p of this.peers.values()) if (p !== this.upPeer && (!old || p.at < old.at)) old = p;
        if (old) this.peers.delete(old.id);
      }
      peer = { id: m.from, room: null, roomAt: 0, http: 0 };
      this.peers.set(m.from, peer);
    }
    peer.ip = ip; peer.lan = from.address; peer.udp = from.port; peer.at = now;
    switch (m.t) {
      case 'who': if (this.state === 'host' && this.room) this.sendTo(peer, this.roomInfo()); break;
      case 'room':
        peer.room = { id: String(m.id), born: +m.born || 0, players: +m.players || 0, state: String(m.state || ''), cant: Array.isArray(m.cant) ? m.cant.slice(0, 16).map(String) : [] };
        peer.http = +m.port || 0; peer.roomAt = now;
        this.consider(peer);
        break;
      case 'noroom': peer.room = null; break;
      case 'LH': this.linkHello(peer, m); break;
      case 'LA': case 'LN': case 'L': { const l = this.udpLinks.get(String(m.l)); if (l && l.peer.id === peer.id) { l.peer = peer; l.packet(m); } break; }
      default: break;
    }
  }

  roomInfo() { const r = this.room; return { t: 'room', id: r.id, born: r.born, port: this.port, players: r.players.size, state: r.state, cant: this.cantNow() }; }
  beacon() { if (this.room) this.sendAll(this.roomInfo()); }
  tellNoRoom() { this.sendAll({ t: 'noroom' }); }

  // the rooms this computer knows of and doesn't get into (only as long as they are still there)
  cantNow() {
    const now = Date.now();
    return [...this.cant].filter(([ip, at]) => now - at < 20000 && [...this.peers.values()].some((p) => p.ip === ip && p.room && now - p.roomAt < PEER_MS)).map(([ip]) => ip);
  }
  guestsHere() { return [...this.clients.values()].some((c) => c.guest); }

  // what the people in the lobby should know about the network, from this computer's point of view
  netInfo() {
    const now = Date.now();
    return {
      addr: TEST ? [] : this.shareAddresses().slice(0, 3).map((ip) => ip + ':' + this.port),
      blocked: this.cantNow(),
      foreign: [...this.foreign].filter((f) => now - f[1] < 5000).map((f) => f[0]),
      // (somebody from another computer is in here through his browser: whatever the firewall settings say, it lets him in)
      fw: this.guestsHere() ? 'ok' : this.fw,
      via: this.up ? this.up.kind : this.room ? 'here' : null,
    };
  }
  // (a member shows the room's lobby again with its own notes when they change)
  pushInfo() {
    if (this.room) { this.room.broadcastLobby(); return; }
    if (!this.lastLobby) return;
    const body = this.withInfo(this.lastLobby);
    if (body) for (const c of this.clients.values()) if (c.open) c.ws.sendRaw(body);
  }

  // ---- the first time somebody here plays multiplayer: the network
  start() {
    if (this.started) return;
    this.started = true;
    if (this.onLan && !TEST) this.onLan();
    this.listenUdp();
    if (!TEST) this.checkFirewall();
    this.timer = setInterval(() => { try { this.tick(); } catch (e) { console.error('mp tick: ' + e.message); } }, 50);
  }

  tick() {
    const now = Date.now();
    for (const l of [...this.udpLinks.values()]) l.tick(now);
    for (const l of [...this.links]) if (l.kind === 'tcp') l.tick(now);
    if (this.up && this.up.kind === 'tcp') this.up.tick(now);
    if (now - this.slowAt < BEACON_MS) return;
    // ---- once a second
    this.slowAt = now; this.ticks++;
    if (this.room) this.beacon();
    // (everybody who plays keeps sweeping the network: that is how latecomers and firewalls get through)
    if ((this.room || this.clients.size) && this.ticks % SWEEP_EVERY === 0) this.sweep(this.room ? this.roomInfo() : { t: 'who' });
    if (this.fw === 'blocked' && this.ticks % 15 === 0) this.checkFirewall();
    // a room nobody is in any more, with nobody on this computer who wants one, closes
    if (this.room && !this.room.players.size && !this.clients.size) { if (++this.emptyFor >= 5) this.closeRoom(); } else this.emptyFor = 0;
    for (const [id, p] of this.peers) if (now - p.at > 60000) this.peers.delete(id);
    for (const [ip, at] of this.cant) if (now - at > 60000) this.cant.delete(ip);
    for (const [ip, at] of this.foreign) if (now - at > 60000) this.foreign.delete(ip);
    // (a link into the room that has no player on it for a while is no use to anybody: it only takes a place)
    for (const l of [...this.links]) if (l.bareSince && now - l.bareSince > BARE_MS) { l.onclose = null; this.links.delete(l); l.close(); }
    for (const [k, at] of this.sentTo) if (now - at > FLOW_MS) this.sentTo.delete(k);
    const info = JSON.stringify(this.netInfo());
    if (info !== this.lastInfo) { this.lastInfo = info; this.pushInfo(); }
  }

  // the app is closing: the others hear it now instead of after a while
  shutdown() {
    for (const l of [...this.udpLinks.values()]) l.close(true);
    for (const l of [...this.links]) l.close();
    if (this.up) this.up.close();
    if (this.room) this.tellNoRoom();
  }

  // ---- this computer's addresses
  addresses() {
    const now = Date.now();
    if (this.addrCache && now - this.addrAt < 2000) return this.addrCache;
    const out = [];
    for (const [name, list] of Object.entries(os.networkInterfaces())) for (const a of list || []) if ((a.family === 'IPv4' || a.family === 4) && !a.internal) out.push({ ...a, name });
    this.addrCache = out; this.addrAt = now;
    return out;
  }
  broadcasts() {
    return this.addresses().map((a) => {
      const ip = a.address.split('.').map(Number), mask = a.netmask.split('.').map(Number);
      return ip.map((b, i) => (b & mask[i]) | (~mask[i] & 255)).join('.');
    });
  }
  isLocalIp(ip) { return /^127\./.test(ip) || ip === '::1' || this.addresses().some((a) => a.address === ip); }
  // The network cards others can reach this computer by, the likeliest first. Nothing is ruled out: on a direct cable 169.254 is all there
  // is, and a computer sharing its own hotspot does end in .1. Elsewhere that usually means a virtual card.
  rankedAddresses() {
    const rank = (a) => (a.address.startsWith('169.254.') ? 16 : 0) + (VIRTUAL.test(a.name) ? 8 : 0) + (a.address.endsWith('.1') ? 4 : 0) + (a.address.startsWith('192.168.') ? 0 : a.address.startsWith('10.') ? 1 : 2);
    return this.addresses().map((a) => ({ ...a, rank: rank(a) })).sort((a, b) => a.rank - b.rank);
  }
  shareAddresses() {
    const list = this.rankedAddresses(), good = list.filter((a) => a.rank < 8);
    return (good.length ? good : list.slice(0, 1)).map((a) => a.address);
  }
  lanAddress() { return this.shareAddresses()[0] || null; }
  mainAdapter() { const a = this.rankedAddresses()[0]; return a ? a.name : null; }

  // ---- the Windows firewall: only browsers of other computers need it to let them in
  checkFirewall(done) {
    if (this.fwBusy) { if (done) done(); return; }
    this.fwBusy = true;
    firewall.check(this.mainAdapter(), (s) => { this.fwBusy = false; this.fw = s; if (done) done(); });
  }
  // whoever sits at this computer asked for it, and Windows asks once more
  openFirewall(done) { firewall.open((ok) => { this.fwBusy = false; this.checkFirewall(() => done({ ok, fw: this.fw })); }); }
}

module.exports = { Service, VERSION };
