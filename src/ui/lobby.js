import { esc } from '../net/net.js';
import { MAP_LIST, SD_MAP_LIST } from '../world/maps/index.js';
import { pointsOf } from '../game/points.js';

// =============================================================================
// Multiplayer in the menu: the name, the search for a room, and the room itself: who is there,
// what is being voted on, and the chat. Nobody runs this room, everybody votes.
// =============================================================================
const MODES = [['tdm', 'TEAM DEATHMATCH', 'Zwei Teams, die Karte wird gewählt.'], ['ffa', 'FREE FOR ALL', 'Jeder gegen jeden.'], ['gun', 'GUN GAME', 'Wettrüsten: Jeder Kill bringt die nächste Waffe, zuletzt zählt nur das Messer.'], ['wing', 'WINGMAN', '2 gegen 2 um eine Flagge. Wer sie eine Minute hält, gewinnt.'], ['sd', 'SEARCH & DESTROY', 'Eine Bombe, zwei Plätze, 6 Runden ohne Respawn. Mit Geld und Kaufphase.'], ['br', 'WARZONE', 'Die Insel Serena. Einer bleibt übrig.']];
const STAGES = { mode: 'WELCHER MODUS?', map: 'WELCHE KARTE?', size: 'WIE GROSS SIND DIE TEAMS?', bots: 'FREIE PLÄTZE MIT BOTS FÜLLEN?' };
const MODE_NAME = { tdm: 'Team Deathmatch', ffa: 'Free for All', br: 'Warzone', gun: 'Gun Game', wing: 'Wingman', sd: 'Search and Destroy' };

export class Lobby {
  constructor(game) { this.game = game; this.el = document.getElementById('menu'); this.draft = ''; this.tick = null; this.open = false; this.lastBoard = null; }

  // ---- "what do they call you?"
  ask() {
    const g = this.game, S = g.settings;
    this.open = true;
    if (location.protocol === 'file:') { this.askAddress(); return; }
    this.el.innerHTML = `<div class="menu-bg"></div><div class="menu-inner mp">
      <div class="logo">BLACK WARFARE <b>69</b><small>MULTIPLAYER IM LOKALEN NETZWERK</small></div>
      <div class="mp-name">
        <div class="section-title">WIE WILLST DU HEISSEN?</div>
        <input id="mp-name" maxlength="16" placeholder="Dein Multiplayer-Name" value="${esc(S.mpName || '')}" autocomplete="off" spellcheck="false">
        <div class="hint">Damit siehst du die anderen und sie dich. Gesucht wird ein Raum in deinem Netzwerk. Gibt es noch keinen, machst du ihn auf und alle anderen finden dich.</div>
        <div class="mp-row"><button class="btn" id="mp-go">RAUM SUCHEN</button><button class="btn ghost" id="mp-back">ZURÜCK</button></div>
        <div class="mp-err" id="mp-err">${esc(g.net.error || '')}</div>
      </div></div>`;
    const input = this.el.querySelector('#mp-name'), go = () => {
      const name = input.value.trim();
      if (!name) { input.focus(); this.el.querySelector('#mp-err').textContent = 'Ohne Namen geht es nicht.'; return; }
      S.mpName = name; g.saveSettings();
      g.audio.unlock();
      g.net.onChange = () => this.draw();
      g.net.join(name);
      this.draw();
    };
    input.focus(); input.select();
    input.addEventListener('keydown', (e) => { e.stopPropagation(); if (e.key === 'Enter') go(); });
    this.el.querySelector('#mp-go').addEventListener('click', () => { g.menu.sfx(); go(); });
    this.el.querySelector('#mp-back').addEventListener('click', () => { g.menu.sfx(); this.close(); g.menu.show('play'); });
  }

  // ---- opened straight from the disk there is no server here: the game comes from a computer that has one
  askAddress() {
    const g = this.game, S = g.settings;
    this.el.innerHTML = `<div class="menu-bg"></div><div class="menu-inner mp">
      <div class="logo">BLACK WARFARE <b>69</b><small>MULTIPLAYER IM LOKALEN NETZWERK</small></div>
      <div class="mp-name">
        <div class="section-title">MITSPIELEN ÜBER EINEN ANDEREN PC</div>
        <div class="hint">So direkt von der Festplatte geöffnet hat der Browser keinen Spielserver. Einer von euch startet die Windows-Version (oder start.bat) und drückt dort auf MULTIPLAYER. Seine Lobby zeigt eine Adresse wie <b>192.168.0.23:8069</b>. Die gibst du hier ein, dann kommt das Spiel von dort und du landest im selben Raum.</div>
        <input id="mp-addr" style="margin-top:14px" maxlength="64" placeholder="Adresse, z. B. 192.168.0.23:8069" value="${esc(S.mpAddr || '')}" autocomplete="off" spellcheck="false">
        <div class="mp-row"><button class="btn" id="mp-open">VERBINDEN</button><button class="btn ghost" id="mp-back">ZURÜCK</button></div>
        <div class="mp-err" id="mp-err"></div>
      </div></div>`;
    const input = this.el.querySelector('#mp-addr'), go = () => {
      const a = input.value.trim().replace(/^https?:\/\//i, '').replace(/\/.*$/, '');
      const m = /^([a-z0-9.-]+)(?::(\d{1,5}))?$/i.exec(a);
      // (the browser's own reading of it: 192.168.0.256 or port 99999 are no address either)
      let url = null;
      try { if (m && (!m[2] || +m[2] <= 65535)) url = new URL('http://' + m[1] + ':' + (m[2] || '8069') + '/?mp=1').href; } catch (e) { url = null; }
      if (!url) { input.focus(); this.el.querySelector('#mp-err').textContent = 'Das sieht nicht nach einer Adresse aus. Sie steht in der Lobby des anderen PCs, z. B. 192.168.0.23:8069.'; return; }
      S.mpAddr = a; g.saveSettings();
      location.href = url;
    };
    input.focus();
    input.addEventListener('keydown', (e) => { e.stopPropagation(); if (e.key === 'Enter') go(); });
    this.el.querySelector('#mp-open').addEventListener('click', () => { g.menu.sfx(); go(); });
    this.el.querySelector('#mp-back').addEventListener('click', () => { g.menu.sfx(); this.close(); g.menu.show('play'); });
  }

  close() { this.open = false; clearInterval(this.tick); this.tick = null; if (this.game.net) this.game.net.onChange = null; }

  // ---- whatever the state is right now
  draw() {
    const g = this.game, net = g.net;
    if (!this.open) return;
    if (net.status === 'off') { clearInterval(this.tick); this.tick = null; this.ask(); return; }
    if (net.status === 'match') { clearInterval(this.tick); this.tick = null; return; }
    if (g.match && g.state !== 'menu') return; // (the end screen is still up)
    if (net.status === 'search') {
      // (no room in the network: in a moment this computer opens one, and the others find it)
      this.el.innerHTML = `<div class="menu-bg"></div><div class="menu-inner mp"><div class="logo">BLACK WARFARE <b>69</b><small>MULTIPLAYER</small></div>
        <div class="mp-search"><div class="mp-dots"></div>SUCHE RAUM IM NETZWERK</div>${net.searchNote ? `<div class="hint">${esc(net.searchNote)}</div>` : ''}<div class="mp-row"><button class="btn ghost" id="mp-cancel">ABBRECHEN</button></div></div>`;
      this.el.querySelector('#mp-cancel').addEventListener('click', () => { g.menu.sfx(); net.leave(); this.ask(); });
      return;
    }
    this.drawRoom();
  }

  drawRoom() {
    const g = this.game, net = g.net, L = net.lobby;
    if (!L) return;
    // the chat line someone is typing survives the screen being drawn again
    const old = this.el.querySelector('#mp-chat');
    if (old) { this.draft = old.value; this.hadFocus = document.activeElement === old; }
    const you = L.players.find((p) => p.id === net.you), notes = this.notes(L);
    const names = L.players.map((p) => `<div class="mp-p ${p.id === net.you ? 'me' : ''}"><span class="d ${p.voted ? 'on' : ''}"></span>${esc(p.name)}${p.inMatch ? '<i>im Match</i>' : ''}</div>`).join('');
    this.el.innerHTML = `<div class="menu-bg"></div><div class="menu-inner mp room">
      <div class="logo">BLACK WARFARE <b>69</b><small>MULTIPLAYER-LOBBY · ${L.players.length} ${L.players.length === 1 ? 'SPIELER' : 'SPIELER'}</small></div>
      ${this.lastBoardHtml()}
      <div class="mp-grid">
        <div class="mp-col"><div class="section-title">IM RAUM</div><div class="mp-list">${names}</div>
          <div class="hint">${L.players.length < 2 ? 'Noch bist du allein. Wer im selben Netzwerk auf MULTIPLAYER drückt, landet automatisch hier. Findet ihr euch nicht, trennt vielleicht das WLAN die Geräte voneinander, wie oft im Gast-WLAN: Dann hilft ein anderes WLAN, ein Handy-Hotspot oder ein Kabel.' : 'Alle stimmen ab, niemand hat das Sagen.'}</div>
          ${notes}
          ${this.browserHint(L)}
          <div class="mp-row"><button class="btn ghost" id="mp-leave">RAUM VERLASSEN</button></div></div>
        <div class="mp-col wide" id="mp-vote">${this.votePanel(L, you)}</div>
        <div class="mp-col"><div class="section-title">CHAT</div><div class="mp-chatlog" id="mp-log">${net.chat.slice(-60).map((m) => (m.from ? `<div><b>${esc(m.from)}</b> ${esc(m.text)}</div>` : `<div class="sys">${esc(m.text)}</div>`)).join('')}</div>
          <input id="mp-chat" maxlength="160" placeholder="Nachricht, Enter schickt ab" autocomplete="off" spellcheck="false"></div>
      </div></div>`;
    const log = this.el.querySelector('#mp-log'); log.scrollTop = log.scrollHeight;
    const chat = this.el.querySelector('#mp-chat');
    chat.value = this.draft || '';
    if (this.hadFocus) { chat.focus(); chat.setSelectionRange(chat.value.length, chat.value.length); }
    chat.addEventListener('keydown', (e) => { e.stopPropagation(); if (e.key === 'Enter' && chat.value.trim()) { net.say(chat.value); chat.value = ''; this.draft = ''; } });
    chat.addEventListener('input', () => { this.draft = chat.value; });
    this.el.querySelector('#mp-leave').addEventListener('click', () => { g.menu.sfx(); net.leave(); this.lastBoard = null; this.close(); g.menu.show('play'); });
    this.el.querySelectorAll('[data-vote]').forEach((b) => b.addEventListener('click', () => { g.menu.sfx(); net.vote(L.stage, b.dataset.vote); this.myVote = { stage: L.stage, v: b.dataset.vote }; this.drawRoom(); }));
    const rejoin = this.el.querySelector('#mp-rejoin');
    if (rejoin) rejoin.addEventListener('click', () => { g.menu.sfx(); net.rejoin(); });
    const solo = this.el.querySelector('#mp-solo');
    if (solo) solo.addEventListener('click', () => { g.menu.sfx(); net.solo(); });
    const fw = this.el.querySelector('#mp-fw');
    if (fw) fw.addEventListener('click', () => { g.menu.sfx(); this.openFirewall(); });
    if (!this.tick) this.tick = setInterval(() => this.ticks(), 200);
    this.ticks();
  }

  // ---- what stands between this computer and the others
  notes(L) {
    let out = '';
    for (const ip of L.blocked || []) out += `<div class="mp-warn">Auf <b>${esc(ip)}</b> läuft noch ein Raum, aber dieser PC bekommt keine Verbindung dorthin. Seid ihr im selben Netzwerk? Gast-WLANs und manche Router trennen die Geräte voneinander, dann hilft ein anderes WLAN, ein Handy-Hotspot oder ein Kabel.</div>`;
    for (const ip of L.foreign || []) out += `<div class="mp-warn">Auf <b>${esc(ip)}</b> läuft eine andere Spielversion. Alle brauchen dieselbe Version.</div>`;
    return out;
  }

  // ---- in a browser, without the Windows version: this computer's address, and its firewall that has to let that in
  // (only browsers need the firewall's yes: the games' own servers get through to each other anyway)
  browserHint(L) {
    const net = this.game.net, addr = L.addr || [];
    if (!addr.length) return '';
    let fw = '';
    if (L.fw === 'blocked' && net.onThisPc) {
      fw = this.fwState === 'busy' ? ' <span class="mp-fwnote">Windows fragt gerade nach. Bitte dort bestätigen.</span>'
        : this.fwState === 'failed' ? ' <span class="mp-fwnote">Das hat nicht geklappt. Von Hand: Windows-Sicherheit, Firewall- &amp; Netzwerkschutz, „Zugriff von Apps durch die Firewall zulassen“, dort Black Warfare 69 (bei start.bat Node.js) für Privat und Öffentlich ankreuzen.</span> <button class="btn small" id="mp-fw">NOCHMAL</button>'
          : ' Dafür muss die Windows-Firewall dieses PCs den Browser hereinlassen. <button class="btn small" id="mp-fw">FREIGEBEN</button>';
    }
    return `<div class="hint">Mitspielen geht auch ohne Windows-Version, im Browser: ${addr.map((a) => `<b>http://${esc(a)}</b>`).join(' oder ')}.${fw}</div>`;
  }

  async openFirewall() {
    this.fwState = 'busy'; this.draw();
    let r = null;
    try { r = await (await fetch('/mp/firewall', { method: 'POST' })).json(); } catch (e) { /* the same as a no */ }
    this.fwState = r && r.fw === 'ok' ? null : 'failed';
    this.draw();
  }

  // ---- the clocks run without the screen being drawn again
  ticks() {
    const net = this.game.net, L = net.lobby;
    if (!L) return;
    const gone = performance.now() - (net.lobbyAt || 0), el = this.el.querySelector('#mp-clock');
    if (!el) return;
    if (L.starts > 0) el.textContent = 'START IN ' + Math.max(0, Math.ceil((L.starts - gone) / 1000));
    else if (L.left > 0) el.textContent = 'NOCH ' + Math.max(0, Math.ceil((L.left - gone) / 1000)) + ' SEKUNDEN';
    else el.textContent = '';
  }

  votePanel(L, you) {
    const mine = this.myVote && this.myVote.stage === L.stage && you && you.voted ? this.myVote.v : null;
    const clock = '<div class="mp-clock" id="mp-clock"></div>';
    const summary = () => {
      const c = L.choice, parts = [];
      if (c.mode) parts.push(MODE_NAME[c.mode]);
      if (c.map) parts.push(([...MAP_LIST, ...SD_MAP_LIST].find((m) => m.id === c.map) || { name: c.map }).name);
      if (c.size) parts.push(c.size + ' gegen ' + c.size);
      if (c.bots) parts.push(c.bots === 'yes' ? 'mit Bots' : 'ohne Bots');
      return parts.length ? `<div class="mp-sum">${parts.map(esc).join(' · ')}</div>` : '';
    };
    if (L.state !== 'lobby') return `<div class="section-title">MATCH LÄUFT</div>${summary()}<div class="hint">${you && you.inMatch ? '' : 'Die anderen spielen gerade. Sobald das Match vorbei ist, geht es hier weiter.'}</div>${L.state === 'match' && L.joinable && you && !you.inMatch ? '<div class="mp-row"><button class="btn" id="mp-rejoin">EINSTEIGEN</button></div>' : ''}`;
    if (L.stage === 'done') {
      return `<div class="section-title">ALLES ENTSCHIEDEN</div>${summary()}${clock}${L.solo ? '<div class="hint">Du bist noch allein. Warte auf andere oder fang schon an.</div><div class="mp-row"><button class="btn" id="mp-solo">ALLEINE STARTEN</button></div>' : ''}`;
    }
    const count = (k) => L.tally[k] || 0, total = L.players.length;
    const bar = (k) => `<span class="n">${esc(count(k))}</span><span class="b" style="width:${total ? Math.min(100, (+count(k) / total) * 100) || 0 : 0}%"></span>`;
    let opts = '';
    if (L.stage === 'mode') opts = MODES.filter(([k]) => k !== 'sd' || SD_MAP_LIST.length).map(([k, n, d]) => `<button class="mp-opt ${mine === k ? 'on' : ''}" data-vote="${k}"><h4>${n}</h4><p>${d}</p>${bar(k)}</button>`).join('');
    else if (L.stage === 'map' && L.choice && L.choice.mode === 'sd') opts = SD_MAP_LIST.map((m) => `<button class="mp-opt ${mine === m.id ? 'on' : ''}" data-vote="${m.id}"><h4>${esc(m.name)}</h4><p>${esc(m.desc)}</p>${bar(m.id)}</button>`).join('');
    else if (L.stage === 'size') opts = ['1', '4', '5', '6'].map((n) => `<button class="mp-opt ${mine === n ? 'on' : ''}" data-vote="${n}"><h4>${n} GEGEN ${n}</h4><p>${n === '1' ? 'Ein Duell, einer gegen einen. Ein Bot springt ein, wenn ihr das wollt.' : n + ' Spieler pro Team, Bots füllen auf, wenn ihr das wollt.'}</p>${bar(n)}</button>`).join('');
    else if (L.stage === 'map') opts = MAP_LIST.filter((m) => !m.large && (!L.choice || L.choice.mode !== 'wing' || pointsOf(m))).map((m) => `<button class="mp-opt ${mine === m.id ? 'on' : ''}" data-vote="${m.id}"><h4>${esc(m.name)}</h4><p>${esc(m.desc)}</p>${bar(m.id)}</button>`).join('');
    else {
      // Wingman: with bots it is 2 against 2, without them just you (two of you: 1 against 1)
      const wing = L.choice && L.choice.mode === 'wing';
      const yes = wing ? 'Bots füllen auf 2 gegen 2 auf.' : 'Die freien Plätze füllen Bots auf.', no = wing ? 'Nur ihr: zu zweit 1 gegen 1, zu viert 2 gegen 2.' : 'Nur ihr.';
      opts = `<button class="mp-opt ${mine === 'yes' ? 'on' : ''}" data-vote="yes"><h4>MIT BOTS</h4><p>${yes}</p>${bar('yes')}</button><button class="mp-opt ${mine === 'no' ? 'on' : ''}" data-vote="no"><h4>${wing ? 'OHNE BOTS · 1 GEGEN 1' : 'OHNE BOTS'}</h4><p>${no}</p>${bar('no')}</button>`;
    }
    return `<div class="section-title">${STAGES[L.stage]}</div>${summary()}<div class="mp-opts">${opts}</div>${clock}`;
  }

  // the last match stays up here until the next one
  lastBoardHtml() {
    const b = this.lastBoard;
    if (!b) return '';
    return `<div class="mp-last"><b>${esc(b.title)}</b> ${b.rows.slice(0, 4).map((r) => esc(r.name) + ' ' + esc(r.kills)).join(' · ')}</div>`;
  }
}
