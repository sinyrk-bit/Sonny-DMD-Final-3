const express = require("express");
const http = require("http");
const { Server } = require("socket.io");
const { v4: uuidv4 } = require("uuid");

const app = express();
const server = http.createServer(app);
const io = new Server(server);

const PORT = process.env.PORT || 3000;
const HOST = "0.0.0.0";
const MAX_PLAYERS = 4;
const SUITS = [
  "gold", "sword", "map", "key", "chest",
  "cannon", "anchor", "hook", "oracle", "kraken", "mermaid"
];
const SUIT_LABEL = {
  gold: "Gold", sword: "Sword", map: "Map", key: "Key", chest: "Chest",
  cannon: "Cannon", anchor: "Anchor", hook: "Hook", oracle: "Oracle", kraken: "Kraken", mermaid: "Mermaid"
};
const THEME = {
  gold: "linear-gradient(180deg,#fcd34d,#92400e)",
  sword: "linear-gradient(180deg,#cbd5e1,#334155)",
  map: "linear-gradient(180deg,#f5deb3,#8b5a2b)",
  key: "linear-gradient(180deg,#fde68a,#a16207)",
  chest: "linear-gradient(180deg,#b45309,#451a03)",
  cannon: "linear-gradient(180deg,#64748b,#0f172a)",
  anchor: "linear-gradient(180deg,#38bdf8,#1e3a8a)",
  hook: "linear-gradient(180deg,#f59e0b,#78350f)",
  oracle: "linear-gradient(180deg,#a78bfa,#4c1d95)",
  kraken: "linear-gradient(180deg,#ec4899,#831843)",
  mermaid: "linear-gradient(180deg,#22d3ee,#0f766e)"
};

const rooms = {};

function makeDeck() {
  const deck = [];
  for (const suit of SUITS) {
    const start = suit === "mermaid" ? 4 : 2;
    const end = suit === "mermaid" ? 9 : 7;
    for (let value = start; value <= end; value++) deck.push({ suit, value, id: uuidv4() });
  }
  return shuffle(deck);
}

function shuffle(arr) {
  const a = [...arr];
  for (let i = a.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [a[i], a[j]] = [a[j], a[i]];
  }
  return a;
}

function drawInitialDiscard(deck) {
  const discard = [];
  for (const suit of SUITS) {
    const idx = deck.findIndex(c => c.suit === suit && c.value === (suit === "mermaid" ? 4 : 2));
    discard.push(deck.splice(idx, 1)[0]);
  }
  return discard;
}

function createRoom(hostName) {
  const roomId = uuidv4().slice(0, 6).toUpperCase();
  const deck = makeDeck();
  const discard = drawInitialDiscard(deck);
  rooms[roomId] = {
    id: roomId,
    state: "lobby",
    players: [],
    hostSocketId: null,
    turn: 0,
    deck,
    discard,
    playArea: [],
    pending: null,
    log: [],
    chat: [],
    winner: null,
    winnerTable: []
  };
  return roomId;
}

function avatarFor(name) {
  return `https://api.dicebear.com/9.x/adventurer/svg?seed=${encodeURIComponent(name || "Pirate")}`;
}

function scorePlayer(player) {
  const best = {};
  for (const suit of Object.keys(player.bank)) {
    const top = player.bank[suit][player.bank[suit].length - 1];
    if (top) best[suit] = top.value;
  }
  return Object.values(best).reduce((a, b) => a + b, 0);
}

function roomView(room, socketId) {
  return {
    id: room.id,
    state: room.state,
    inviteLink: `/ ?room=${room.id}`.replace(" ", ""),
    hostSocketId: room.hostSocketId,
    turn: room.turn,
    deckCount: room.deck.length,
    discardCount: room.discard.length,
    playArea: room.playArea,
    pending: room.pending,
    log: room.log.slice(-8),
    chat: room.chat.slice(-40),
    winner: room.winner,
    winnerTable: room.winnerTable,
    you: socketId,
    players: room.players.map((p, idx) => ({
      id: p.id,
      index: idx,
      name: p.name,
      avatar: p.avatar,
      connected: p.connected,
      score: scorePlayer(p),
      bankTop: Object.fromEntries(Object.entries(p.bank).map(([suit, cards]) => [suit, cards[cards.length - 1] || null])),
      bank: Object.fromEntries(Object.entries(p.bank).map(([suit, cards]) => [suit, cards.map(card => ({ ...card }))])),
      bankCounts: Object.fromEntries(Object.entries(p.bank).map(([suit, cards]) => [suit, cards.length])),
      bankTotalCards: Object.values(p.bank).reduce((n, cards) => n + cards.length, 0)
    }))
  };
}

function emitRoom(roomId) {
  const room = rooms[roomId];
  if (!room) return;
  for (const p of room.players) io.to(p.id).emit("state", roomView(room, p.id));
}

function addLog(room, msg) {
  room.log.push(msg);
  room.log = room.log.slice(-50);
}

function ensurePlayer(room, socketId) {
  return room.players.find(p => p.id === socketId);
}

function topBankCard(player, suit) {
  const pile = player.bank[suit];
  return pile && pile.length ? pile[pile.length - 1] : null;
}

function hasBankSuit(player, suit) {
  return !!topBankCard(player, suit);
}

function addToBank(player, card) {
  if (!player.bank[card.suit]) player.bank[card.suit] = [];
  player.bank[card.suit].push(card);
}

function removeTopBankCard(player, suit) {
  if (!player.bank[suit] || !player.bank[suit].length) return null;
  return player.bank[suit].pop();
}

function collectPlayArea(room, player) {
  for (const card of room.playArea) addToBank(player, card);
  room.playArea = [];
  room.pending = null;
}

function discardPlayArea(room) {
  room.discard.push(...room.playArea);
  room.playArea = [];
  room.pending = null;
}

function nextTurn(room) {
  room.pending = null;
  room.playArea = [];
  room.turn = (room.turn + 1) % room.players.length;
}

function currentPlayer(room) {
  return room.players[room.turn];
}

function duplicateSuitInPlay(playArea) {
  const seen = new Set();
  for (const c of playArea) {
    if (seen.has(c.suit)) return true;
    seen.add(c.suit);
  }
  return false;
}

function protectedCardsOnBust(playArea) {
  const anchorIndex = playArea.findIndex(c => c.suit === "anchor");
  if (anchorIndex === -1) return [];
  return playArea.slice(0, anchorIndex);
}

function randomTake(discard, count) {
  const taken = [];
  for (let i = 0; i < count && discard.length; i++) {
    const idx = Math.floor(Math.random() * discard.length);
    taken.push(discard.splice(idx, 1)[0]);
  }
  return taken;
}

function endGameIfNeeded(room) {
  if (room.deck.length > 0) return false;
  room.state = "ended";
  room.winnerTable = room.players
    .map(p => ({ name: p.name, score: scorePlayer(p), avatar: p.avatar }))
    .sort((a, b) => b.score - a.score);
  room.winner = room.winnerTable[0] || null;
  addLog(room, `🏆 ${room.winner?.name || "Niemand"} gewinnt!`);
  return true;
}

function canBank(room) {
  if (room.playArea.length === 0) return false;
  if (room.pending?.type === "kraken") return false;
  if (room.pending && room.pending.required) return false;
  return true;
}

function applyCardEffect(room, player, card) {
  const opponents = room.players.filter(p => p.id !== player.id);

  if (card.suit === "oracle") {
    room.pending = { type: "oraclePeek", peek: room.deck[room.deck.length - 1] || null };
    addLog(room, `🔮 ${player.name} sieht die nächste Karte.`);
    return;
  }

  if (card.suit === "kraken") {
    room.pending = { type: "kraken", remaining: 2, required: true };
    addLog(room, `🐙 ${player.name} muss noch 2 Karten hinzufügen.`);
    return;
  }

  if (card.suit === "map") {
    const options = [];
    const used = new Set();
    while (options.length < 3 && used.size < room.discard.length) {
      const idx = Math.floor(Math.random() * room.discard.length);
      if (used.has(idx)) continue;
      used.add(idx);
      options.push(room.discard[idx]);
    }
    room.pending = { type: "mapChoice", options, required: options.length > 0 };
    addLog(room, `🗺️ ${player.name} darf 1 von ${options.length} Ablagestapel-Karten wählen.`);
    return;
  }

  if (card.suit === "hook") {
    const options = Object.values(player.bank).flat().map(c => ({ ...c }));
    room.pending = { type: "hookChoice", options, required: options.length > 0 };
    addLog(room, `🪝 ${player.name} darf 1 eigene Bank-Karte erneut ausspielen.`);
    return;
  }

  if (card.suit === "cannon") {
    const options = [];
    for (const opp of opponents) {
      for (const suit of Object.keys(opp.bank)) {
        const top = topBankCard(opp, suit);
        if (top) options.push({ ownerId: opp.id, ownerName: opp.name, suit, card: top });
      }
    }
    room.pending = { type: "cannonChoice", options, required: options.length > 0 };
    addLog(room, `💣 ${player.name} darf 1 Karte aus einer gegnerischen Bank abwerfen.`);
    return;
  }

  if (card.suit === "sword") {
    const options = [];
    for (const opp of opponents) {
      for (const suit of Object.keys(opp.bank)) {
        const top = topBankCard(opp, suit);
        if (top && !hasBankSuit(player, suit)) options.push({ ownerId: opp.id, ownerName: opp.name, suit, card: top });
      }
    }
    room.pending = { type: "swordChoice", options, required: options.length > 0 };
    addLog(room, `⚔️ ${player.name} darf 1 fremde Kartenart stehlen, die er noch nicht hat.`);
    return;
  }

  if (card.suit === "key" || card.suit === "chest") {
    addLog(room, `🗝️/🧰 ${player.name} hat ${SUIT_LABEL[card.suit]} gezogen.`);
  }

  if (card.suit === "gold") addLog(room, `💰 ${player.name} hat Gold gezogen.`);
  if (card.suit === "anchor") addLog(room, `⚓ Vor dem Anker gezogene Karten sind gesichert.`);
  if (card.suit === "mermaid") addLog(room, `🧜 Mermaid ist viel wert, hat aber keinen Soforteffekt.`);
}

function resolveBust(room, player) {
  const safe = protectedCardsOnBust(room.playArea);
  const sunk = room.playArea.filter(c => !safe.includes(c));
  for (const c of safe) addToBank(player, c);
  room.discard.push(...sunk);
  addLog(room, `💥 ${player.name} bustet und verliert ${sunk.length} Karte(n). ${safe.length} durch Anker gesichert.`);
  room.playArea = [];
  room.pending = null;
  nextTurn(room);
}

function afterCardResolved(room, player) {
  if (duplicateSuitInPlay(room.playArea)) {
    resolveBust(room, player);
    return;
  }
  if (room.pending?.type === "kraken") {
    room.pending.remaining -= 1;
    if (room.pending.remaining <= 0) room.pending = null;
    else room.pending.required = true;
  }
}

function bankCurrentTurn(room, player) {
  const collectedCount = room.playArea.length;
  const hasKey = room.playArea.some(c => c.suit === "key");
  const hasChest = room.playArea.some(c => c.suit === "chest");
  collectPlayArea(room, player);

  if (hasKey && hasChest) {
    const bonus = randomTake(room.discard, collectedCount);
    for (const c of bonus) addToBank(player, c);
    addLog(room, `🪙 ${player.name} aktiviert Key + Chest und bekommt ${bonus.length} Bonuskarte(n) aus dem Ablagestapel.`);
  }

  addLog(room, `✅ ${player.name} bankt ${collectedCount} Karte(n).`);
  endGameIfNeeded(room);
  if (room.state !== "ended") nextTurn(room);
}

app.get("/", (_, res) => {
  res.type("html").send(`<!doctype html>
<html lang="de">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<title>Dead Man's Draw Online</title>
<style>
:root{
  --bg:#050b16; --bg2:#091427; --panel:rgba(10,18,34,.76); --panel2:rgba(14,24,44,.88);
  --line:rgba(91,138,255,.22); --line2:rgba(128,217,255,.30); --text:#edf4ff; --muted:#8ea7c7;
  --blue:#4cc9ff; --cyan:#67e8f9; --violet:#9b8cff; --gold:#ffbf3c; --orange:#ff8a00;
  --ok:#2ee6a6; --danger:#ff5e7e;
}
*{box-sizing:border-box} html,body{height:100%}
body{margin:0;color:var(--text);font:14px/1.45 Inter,Segoe UI,Arial,sans-serif;background:
radial-gradient(circle at 20% 15%, rgba(76,201,255,.12), transparent 22%),
radial-gradient(circle at 80% 10%, rgba(155,140,255,.13), transparent 24%),
radial-gradient(circle at 50% 80%, rgba(0,173,181,.07), transparent 26%),
linear-gradient(180deg,var(--bg2),var(--bg) 55%);overflow-x:hidden}
body::before{content:"";position:fixed;inset:0;background-image:linear-gradient(rgba(255,255,255,.02) 1px, transparent 1px),linear-gradient(90deg,rgba(255,255,255,.02) 1px, transparent 1px);background-size:38px 38px;opacity:.18;pointer-events:none}
.wrap{max-width:1600px;margin:0 auto;padding:24px}.hero{display:flex;justify-content:space-between;align-items:flex-start;gap:18px;flex-wrap:wrap;margin-bottom:20px}
.title{font-size:36px;font-weight:900;letter-spacing:.3px}.title span{background:linear-gradient(90deg,var(--gold),#ffd96b);-webkit-background-clip:text;background-clip:text;color:transparent}.sub{color:var(--muted);font-size:15px;margin-top:4px}
.badge{padding:8px 14px;border-radius:999px;border:1px solid var(--line);background:rgba(6,14,28,.65);box-shadow:0 0 24px rgba(76,201,255,.08) inset;color:#b8d7ff}
.panel{position:relative;background:linear-gradient(180deg,rgba(12,20,38,.82),rgba(7,12,24,.85));border:1px solid var(--line);border-radius:26px;backdrop-filter:blur(12px);box-shadow:0 20px 50px rgba(0,0,0,.35),0 0 0 1px rgba(255,255,255,.02) inset}
.panel::before{content:"";position:absolute;inset:0;border-radius:26px;padding:1px;background:linear-gradient(135deg,rgba(103,232,249,.22),transparent 30%,transparent 70%,rgba(155,140,255,.18));-webkit-mask:linear-gradient(#000 0 0) content-box,linear-gradient(#000 0 0);-webkit-mask-composite:xor;mask-composite:exclude;pointer-events:none}
.topgrid{display:grid;grid-template-columns:330px 1fr 320px;gap:18px;align-items:start}@media (max-width:1300px){.topgrid{grid-template-columns:1fr}}
.leftcol,.rightcol{display:grid;gap:18px}.pad{padding:18px}.stack{display:grid;gap:12px}
input{width:100%;background:linear-gradient(180deg,#081222,#060f1f);border:1px solid var(--line);color:var(--text);padding:14px 16px;border-radius:16px;outline:none;box-shadow:0 0 0 1px rgba(255,255,255,.02) inset}
input:focus{border-color:var(--line2);box-shadow:0 0 0 3px rgba(76,201,255,.08)}
.btnrow{display:flex;gap:10px;flex-wrap:wrap}
.btn{position:relative;border:none;border-radius:16px;padding:13px 18px;cursor:pointer;color:white;font-weight:800;letter-spacing:.2px;transition:.2s transform,.2s filter,.2s opacity;background:linear-gradient(180deg,#4f9cff,#2563eb);box-shadow:0 10px 30px rgba(37,99,235,.35),0 0 30px rgba(76,201,255,.12) inset}
.btn:hover{transform:translateY(-2px);filter:brightness(1.08)}.btn:disabled{opacity:.45;cursor:not-allowed;transform:none;filter:none}.btn.gold{background:linear-gradient(180deg,#ffcc52,#d97706);box-shadow:0 10px 30px rgba(217,119,6,.3),0 0 30px rgba(255,191,60,.12) inset}.btn.dark{background:linear-gradient(180deg,#334155,#1e293b);box-shadow:none}
.notice{padding:14px 16px;border-radius:16px;background:rgba(7,14,27,.72);border:1px solid var(--line);color:var(--muted)}
.hud{display:flex;gap:10px;flex-wrap:wrap}.chip{padding:10px 14px;border-radius:16px;background:rgba(6,14,28,.72);border:1px solid var(--line);color:#b6d1f2}.chip b{color:white}
.board{padding:18px;min-height:760px;display:grid;grid-template-rows:auto auto 1fr auto auto;gap:16px}
.opponents{display:grid;grid-template-columns:repeat(3,minmax(180px,1fr));gap:12px}@media (max-width:1100px){.opponents{grid-template-columns:1fr}}
.playerCard{padding:14px;border-radius:22px;background:linear-gradient(180deg,rgba(17,29,53,.8),rgba(9,16,31,.86));border:1px solid var(--line);box-shadow:0 0 22px rgba(76,201,255,.06) inset}.playerCard.active{border-color:rgba(103,232,249,.55);box-shadow:0 0 0 1px rgba(103,232,249,.18),0 0 26px rgba(103,232,249,.1) inset}
.playerTop{display:flex;align-items:center;gap:12px}.avatar{width:42px;height:42px;border-radius:50%;border:1px solid var(--line)}.name{font-weight:800}.small{font-size:12px;color:var(--muted)}.score{margin-left:auto;font-weight:900;color:var(--gold)}
.bankPreview{display:flex;gap:7px;flex-wrap:wrap;margin-top:10px}.mini{width:38px;height:54px;border-radius:10px;border:1px solid rgba(255,255,255,.13);display:flex;align-items:flex-end;justify-content:center;padding:4px;font-size:11px;font-weight:900;color:white;box-shadow:0 8px 18px rgba(0,0,0,.22)}
.arena{position:relative;border-radius:30px;border:1px solid var(--line);background:radial-gradient(circle at center,rgba(52,211,153,.04),transparent 28%),radial-gradient(circle at center,rgba(76,201,255,.08),transparent 45%),linear-gradient(180deg,rgba(7,15,29,.8),rgba(5,10,20,.95));min-height:360px;padding:22px;overflow:hidden}
.arena::before{content:"";position:absolute;inset:24px;border-radius:999px;border:1px solid rgba(103,232,249,.12);box-shadow:0 0 40px rgba(76,201,255,.05) inset;pointer-events:none}
.arenaLabel{position:relative;z-index:1;font-size:12px;color:#b7d4f8;text-transform:uppercase;letter-spacing:.18em}
.playArea{position:relative;z-index:1;display:flex;justify-content:center;align-items:center;gap:14px;flex-wrap:wrap;min-height:250px;margin-top:14px}
.card{width:148px;height:212px;border-radius:24px;border:1px solid rgba(255,255,255,.13);position:relative;padding:12px;display:flex;flex-direction:column;justify-content:space-between;color:white;box-shadow:0 18px 42px rgba(0,0,0,.32),0 0 24px rgba(76,201,255,.08);transform-origin:center bottom;animation:deal .32s ease both;overflow:hidden;background:#111827}
.card::before{content:"";position:absolute;inset:0;background:linear-gradient(180deg,rgba(255,255,255,.14),transparent 22%,transparent 78%,rgba(255,255,255,.05));pointer-events:none}.card::after{content:"";position:absolute;inset:0;border-radius:24px;box-shadow:0 0 0 1px rgba(255,255,255,.04) inset,0 0 32px rgba(76,201,255,.12) inset;pointer-events:none}
.card:hover{transform:translateY(-10px) scale(1.035);box-shadow:0 24px 50px rgba(0,0,0,.38),0 0 26px rgba(103,232,249,.2)}
.cardTop{display:flex;justify-content:space-between;align-items:flex-start;font-weight:900;position:relative;z-index:1}.cardSuit{font-size:13px;opacity:.95;max-width:90px}.cardValue{font-size:30px;line-height:1}
.cardArt{flex:1;position:relative;z-index:1;border-radius:16px;overflow:hidden;border:1px solid rgba(255,255,255,.10);background:rgba(0,0,0,.18);box-shadow:inset 0 0 18px rgba(255,255,255,.04)}
.cardArt svg{width:100%;height:100%;display:block}.cardBottom{position:relative;z-index:1;font-weight:800;font-size:12px;letter-spacing:.06em;text-transform:uppercase;opacity:.95}
@keyframes deal{from{transform:translateY(28px) scale(.9);opacity:0}to{transform:none;opacity:1}}
@keyframes bankAnim{0%{transform:translateY(0) scale(1);opacity:1}35%{transform:translateY(-26px) scale(1.08);filter:brightness(1.25)}100%{transform:translateY(140px) scale(.65);opacity:0;filter:brightness(.8) blur(2px)}}
@keyframes sinkAnim{0%{transform:translateY(0) scale(1);opacity:1}30%{transform:translateY(10px) rotate(-4deg) scale(1.04)}100%{transform:translateY(180px) rotate(-14deg) scale(.78);opacity:0;filter:blur(3px) brightness(.6)}}
.card.banking{animation:bankAnim .72s cubic-bezier(.2,.8,.2,1) forwards}.card.sinking{animation:sinkAnim .82s cubic-bezier(.2,.8,.2,1) forwards}
.controls{display:flex;justify-content:center;gap:12px;flex-wrap:wrap}.mePanel{padding:16px;border-radius:24px;border:1px solid var(--line2);background:linear-gradient(180deg,rgba(12,24,45,.86),rgba(8,15,30,.9));box-shadow:0 0 36px rgba(76,201,255,.08) inset}
.meHeader{display:flex;align-items:center;gap:12px;flex-wrap:wrap}.meName{font-size:18px;font-weight:900}.meScore{margin-left:auto;color:var(--gold);font-size:20px;font-weight:900}
.myBanks{display:grid;grid-template-columns:repeat(auto-fit,minmax(190px,1fr));gap:12px;margin-top:14px}.bankStack{padding:12px;border-radius:18px;border:1px solid rgba(103,232,249,.16);background:rgba(8,16,29,.7)}.bankStack h4{margin:0 0 8px;font-size:12px;color:#b5d5f8;text-transform:uppercase;letter-spacing:.12em}
.stackCards{display:flex;gap:7px;flex-wrap:wrap}
.choices{margin-top:14px}.choiceTitle{font-weight:900;margin-bottom:10px;color:#cbe2ff}.choiceGrid{display:flex;gap:10px;flex-wrap:wrap}
.chatBox,.logBox{height:260px;overflow:auto;padding:12px;border-radius:18px;background:rgba(6,14,28,.72);border:1px solid var(--line)}.chatMsg,.logMsg{margin:0 0 8px;color:var(--muted)} .chatMsg b,.logMsg b{color:var(--text)}
.winScreen{position:fixed;inset:0;display:none;place-items:center;background:rgba(2,6,18,.82);backdrop-filter:blur(9px);padding:20px}.winScreen.show{display:grid}.winCard{width:min(560px,100%);padding:30px;border-radius:30px;background:linear-gradient(180deg,rgba(16,31,54,.94),rgba(8,14,28,.96));border:1px solid var(--line2);box-shadow:0 30px 90px rgba(0,0,0,.45),0 0 44px rgba(103,232,249,.1) inset;text-align:center;animation:pulse 1.1s ease infinite alternate}
@keyframes pulse{from{transform:scale(1)}to{transform:scale(1.025)}}.rank{display:grid;gap:10px;margin-top:18px}.rankRow{display:flex;justify-content:space-between;padding:12px 14px;border-radius:14px;background:rgba(5,12,24,.72);border:1px solid var(--line)}.danger{color:var(--danger)} .ok{color:var(--ok)}
</style>
</head>
<body>
<div class="wrap">
  <div class="hero">
    <div>
      <div class="title"><span>Dead Man's Draw</span> Online</div>
      <div class="sub">Finale Cyberpunk-Piraten-Arena mit komplettem UI-Rework, echten eingebetteten Karten-Artworks und sichtbaren Bank-/Sink-Animationen.</div>
    </div>
    <div class="badge">Node + Socket.IO • 2-4 Spieler</div>
  </div>

  <div class="topgrid">
    <div class="leftcol">
      <div class="panel pad stack">
        <input id="name" placeholder="Dein Name" maxlength="20">
        <button class="btn" id="createBtn">Raum erstellen</button>
        <input id="roomCode" placeholder="Room Code">
        <button class="btn dark" id="joinBtn">Raum beitreten</button>
        <div class="notice" id="inviteBox">Erstelle einen Raum oder tritt einem bei.</div>
      </div>
      <div class="panel pad">
        <div style="font-size:16px;font-weight:900;margin-bottom:10px">Regelhinweis</div>
        <div class="notice">Duplicate Suit in der Play Area = Bust. <b>Anchor</b> schützt frühere Karten. <b>Key + Chest</b> geben Bonuskarten. <b>Kraken</b> erzwingt weitere Züge.</div>
        <div class="notice" id="peekBox" style="margin-top:10px">Oracle Peek: -</div>
      </div>
    </div>

    <div class="panel board">
      <div class="hud">
        <div class="chip">Room: <b id="roomId">-</b></div>
        <div class="chip">Status: <b id="status">Lobby</b></div>
        <div class="chip">Deck: <b id="deckCount">0</b></div>
        <div class="chip">Discard: <b id="discardCount">0</b></div>
      </div>
      <div class="opponents" id="opponents"></div>
      <div class="arena">
        <div class="arenaLabel">Play Area</div>
        <div class="playArea" id="playArea"></div>
        <div class="choices" id="choices"></div>
        <div class="notice" id="pendingInfo" style="margin-top:12px">Ziehe Karten, aber buste nicht.</div>
      </div>
      <div class="controls">
        <button class="btn gold" id="startBtn">Spiel starten</button>
        <button class="btn" id="drawBtn">Karte ziehen</button>
        <button class="btn dark" id="bankBtn">Banken</button>
      </div>
      <div class="mePanel" id="mePanel"></div>
    </div>

    <div class="rightcol">
      <div class="panel pad">
        <div style="font-size:16px;font-weight:900;margin-bottom:10px">Chat</div>
        <div class="chatBox" id="chat"></div>
        <div class="stack" style="margin-top:10px">
          <input id="chatInput" placeholder="Nachricht eingeben">
          <button class="btn dark" id="sendChatBtn">Senden</button>
        </div>
      </div>
      <div class="panel pad">
        <div style="font-size:16px;font-weight:900;margin-bottom:10px">Log</div>
        <div class="logBox" id="log"></div>
      </div>
    </div>
  </div>
</div>

<div class="winScreen" id="winScreen">
  <div class="winCard">
    <div class="small">Spiel beendet</div>
    <h1 style="margin:10px 0 0">🏆 <span id="winnerName">-</span></h1>
    <div class="sub">mit <b id="winnerScore">0</b> Punkten</div>
    <div class="rank" id="rank"></div>
  </div>
</div>

<audio id="sDraw" preload="auto"><source src="data:audio/wav;base64,UklGRjQAAABXQVZFZm10IBAAAAABAAEAQB8AAEAfAAABAAgAZGF0YRAAAAAA" type="audio/wav"></audio>
<audio id="sBank" preload="auto"><source src="data:audio/wav;base64,UklGRjQAAABXQVZFZm10IBAAAAABAAEAQB8AAEAfAAABAAgAZGF0YRAAAAAA" type="audio/wav"></audio>
<script src="/socket.io/socket.io.js"></script>
<script>
const socket = io();
let state = null;
const q = s => document.querySelector(s);
const suitLabel = ${JSON.stringify(SUIT_LABEL)};
const theme = ${JSON.stringify(THEME)};
const artClass = {
  gold:'Treasure Vault', sword:'Mono Blade', map:'Ghost Chart', key:'Access Key', chest:'Vault Chest',
  cannon:'Rail Cannon', anchor:'Gravity Anchor', hook:'Cyber Hook', oracle:'Neon Oracle', kraken:'Deep Kraken', mermaid:'Chrome Mermaid'
};
const cardIcon = { gold:'💰', sword:'⚔️', map:'🗺️', key:'🗝️', chest:'🧰', cannon:'💣', anchor:'⚓', hook:'🪝', oracle:'🔮', kraken:'🐙', mermaid:'🧜' };
let lastAction = null;

function escapeXml(v){return String(v).replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;').replace(/"/g,'&quot;').replace(/'/g,'&#39;');}
function cardArtData(card){
  const palette = {
    gold:['#ffdf7a','#7a3a00','#ff9b26'], sword:['#8be7ff','#102a7e','#2fd0ff'], map:['#e7d9a8','#355b66','#79f2d2'],
    key:['#fff2a4','#7b4f00','#ffd04d'], chest:['#ffb35f','#6e2100','#ff6d1b'], cannon:['#ff9f80','#40151a','#ff496d'],
    anchor:['#7ee8ff','#0b3b68','#49a4ff'], hook:['#d3a5ff','#5a1d85','#ff9c40'], oracle:['#c7a4ff','#230d66','#66d9ff'],
    kraken:['#ff8cd5','#2a0f63','#8a5cff'], mermaid:['#94fff3','#0d5b69','#40d1ff']
  }[card.suit] || ['#cbd5e1','#111827','#60a5fa'];
  const label = escapeXml(suitLabel[card.suit] || card.suit);
  const icon = escapeXml(cardIcon[card.suit] || '✦');
  const title = escapeXml(artClass[card.suit] || label);
  const svg = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 300 360">'
    + '<defs>'
    + '<linearGradient id="bg" x1="0" y1="0" x2="1" y2="1">'
    + '<stop offset="0%" stop-color="' + palette[0] + '"/>'
    + '<stop offset="55%" stop-color="' + palette[1] + '"/>'
    + '<stop offset="100%" stop-color="#050816"/>'
    + '</linearGradient>'
    + '<radialGradient id="orb" cx="50%" cy="38%" r="50%">'
    + '<stop offset="0%" stop-color="rgba(255,255,255,.95)"/>'
    + '<stop offset="18%" stop-color="' + palette[0] + '"/>'
    + '<stop offset="58%" stop-color="' + palette[2] + '"/>'
    + '<stop offset="100%" stop-color="rgba(0,0,0,0)"/>'
    + '</radialGradient>'
    + '<filter id="blur"><feGaussianBlur stdDeviation="10"/></filter>'
    + '</defs>'
    + '<rect width="300" height="360" fill="url(#bg)"/>'
    + '<g opacity=".26">'
    + '<circle cx="60" cy="65" r="2" fill="#fff"/><circle cx="240" cy="78" r="2" fill="#fff"/><circle cx="220" cy="310" r="2" fill="#fff"/>'
    + '<circle cx="90" cy="300" r="1.6" fill="#fff"/><circle cx="35" cy="190" r="1.6" fill="#fff"/><circle cx="270" cy="210" r="1.4" fill="#fff"/>'
    + '</g>'
    + '<circle cx="150" cy="150" r="92" fill="url(#orb)" filter="url(#blur)" opacity=".9"/>'
    + '<g transform="translate(150 170)"><text y="18" text-anchor="middle" font-size="112">' + icon + '</text></g>'
    + '<g opacity=".42" stroke="#fff" stroke-width="1.4">'
    + '<path d="M30 286 C74 238, 120 245, 150 260" fill="none"/>'
    + '<path d="M270 286 C226 238, 180 245, 150 260" fill="none"/>'
    + '<path d="M52 96 C80 72, 110 66, 144 70" fill="none"/>'
    + '<path d="M248 96 C220 72, 190 66, 156 70" fill="none"/>'
    + '</g>'
    + '<rect x="18" y="18" width="264" height="324" rx="18" fill="none" stroke="rgba(255,255,255,.18)"/>'
    + '<text x="24" y="336" fill="rgba(255,255,255,.9)" font-size="22" font-family="Arial" font-weight="700" letter-spacing="1.5">' + title + '</text>'
    + '<text x="24" y="32" fill="rgba(255,255,255,.22)" font-size="14" font-family="Arial" font-weight="700">' + label + '</text>'
    + '</svg>';
  return 'data:image/svg+xml;charset=utf-8,' + encodeURIComponent(svg);
}

function cardHTML(card, extra) {
  extra = extra || '';
  return '<div class="card" data-cardid="' + card.id + '" ' + extra + ' style="background:' + theme[card.suit] + '">' +
    '<div class="cardTop"><span class="cardSuit">' + suitLabel[card.suit] + '</span><span class="cardValue">' + card.value + '</span></div>' +
    '<div class="cardArt"><svg viewBox="0 0 1 1" preserveAspectRatio="none"><image href="' + cardArtData(card) + '" width="1" height="1" preserveAspectRatio="xMidYMid slice"/></svg></div>' +
    '<div class="cardBottom">' + artClass[card.suit] + '</div>' +
    '</div>';
}
function miniCard(card) {
  return '<div class="mini" title="' + suitLabel[card.suit] + ' ' + card.value + '" style="background:' + theme[card.suit] + '">' + card.value + '</div>';
}

function stackHTML(cards) {
  return '<div class="stackCards">' + cards.map(function(c) { return miniCard(c); }).join('') + '</div>';
}

function setInvite(id) {
  const url = window.location.origin + '/?room=' + id;
  q('#inviteBox').innerHTML = 'Einladungslink: <a href="' + url + '" target="_blank">' + url + '</a>';
}
function animateRemoved(prevIds, nextIds, mode) { const removed = prevIds.filter(id => !nextIds.includes(id)); if (!removed.length) return; document.querySelectorAll('#playArea .card').forEach(node => { if (removed.includes(node.dataset.cardid)) node.classList.add(mode === 'bank' ? 'banking' : 'sinking'); }); }

function renderPlayers() {
  if (!state) return;

  const me = state.players.find(p => p.id === state.you);
  const others = state.players.filter(p => p.id !== state.you);

  q('#opponents').innerHTML = others.map(function (p) {
    const topCards = Object.values(p.bankTop || {})
      .filter(Boolean)
      .map(function (c) { return miniCard(c); })
      .join('');

    return '<div class="playerCard ' + ((p.index === state.turn && state.state === "live") ? 'active' : '') + '">' +
      '<div class="playerTop">' +
        '<img class="avatar" src="' + p.avatar + '">' +
        '<div>' +
          '<div class="name">' + ((p.index === state.turn && state.state === "live") ? '👉 ' : '') + p.name + '</div>' +
          '<div class="small">' + (p.connected ? 'Online' : 'Offline') + '</div>' +
        '</div>' +
        '<div class="score">' + p.score + '</div>' +
      '</div>' +
      '<div class="bankPreview">' + topCards + '</div>' +
    '</div>';
  }).join('');

  if (!me) {
    q('#mePanel').innerHTML = '<div class="small">Du bist noch keinem Raum beigetreten.</div>';
    return;
  }

  const stacks = Object.entries(me.bank)
    .filter(function (entry) { return entry[1] && entry[1].length; })
    .map(function (entry) {
      const suit = entry[0];
      const cards = entry[1];
      return '<div class="bankStack">' +
        '<h4>' + suitLabel[suit] + ' × ' + cards.length + '</h4>' +
        stackHTML(cards) +
      '</div>';
    })
    .join('');

  q('#mePanel').innerHTML =
    '<div class="meHeader">' +
      '<img class="avatar" src="' + me.avatar + '">' +
      '<div>' +
        '<div class="meName">' + ((me.index === state.turn && state.state === "live") ? '👉 ' : '') + me.name + '</div>' +
        '<div class="small">Deine Bank • ' + me.bankTotalCards + ' Karten</div>' +
      '</div>' +
      '<div class="meScore">' + me.score + ' Punkte</div>' +
    '</div>' +
    '<div class="myBanks">' + (stacks || '<div class="notice">Noch keine gebankten Karten.</div>') + '</div>';
}

function render() {
  if (!state) return;
  q('#roomId').textContent = state.id || '-';
  q('#status').textContent = state.state === 'lobby' ? 'Lobby' : state.state === 'live' ? 'Läuft' : 'Beendet';
  q('#deckCount').textContent = state.deckCount;
  q('#discardCount').textContent = state.discardCount;
  if (state.id) setInvite(state.id);
  renderPlayers();
  q('#playArea').innerHTML = state.playArea.map(c => cardHTML(c)).join('');
  q('#chat').innerHTML = state.chat.map(m => '<p class="chatMsg"><b>'+m.name+':</b> '+m.text+'</p>').join('');
  q('#log').innerHTML = state.log.map(m => '<p class="logMsg">'+m+'</p>').join('');
  q('#chat').scrollTop = q('#chat').scrollHeight; q('#log').scrollTop = q('#log').scrollHeight;

  let pendingText = 'Ziehe Karten, aber buste nicht.'; q('#peekBox').textContent = 'Oracle Peek: -'; q('#choices').innerHTML = '';
  if (state.pending) {
    if (state.pending.type === 'oraclePeek' && state.pending.peek) { q('#peekBox').textContent = 'Oracle Peek: ' + suitLabel[state.pending.peek.suit] + ' ' + state.pending.peek.value; pendingText = 'Oracle zeigt die nächste Karte.'; }
    if (state.pending.type === 'kraken') pendingText = 'Kraken aktiv: noch ' + state.pending.remaining + ' Karte(n) hinzufügen.';
    if (state.pending.type === 'mapChoice') { pendingText = state.pending.options.length ? 'Wähle 1 Karte aus dem Ablagestapel.' : 'Map hat aktuell keine Auswahl.'; q('#choices').innerHTML = '<div class="choiceTitle">Map-Auswahl</div><div class="choiceGrid">' + state.pending.options.map(c => cardHTML(c, 'data-action="map" data-card="'+c.id+'"')).join('') + '</div>'; }
    if (state.pending.type === 'hookChoice') { pendingText = state.pending.options.length ? 'Wähle 1 eigene Bank-Karte zum erneuten Ausspielen.' : 'Hook hat keine gültige Karte.'; q('#choices').innerHTML = '<div class="choiceTitle">Hook-Auswahl</div><div class="choiceGrid">' + state.pending.options.map(c => cardHTML(c, 'data-action="hook" data-card="'+c.id+'"')).join('') + '</div>'; }
    if (state.pending.type === 'cannonChoice') { pendingText = state.pending.options.length ? 'Wähle 1 gegnerische Karte zum Abwerfen.' : 'Cannon findet keine gegnerische Karte.'; q('#choices').innerHTML = '<div class="choiceTitle">Cannon-Ziel</div><div class="choiceGrid">' + state.pending.options.map(o => cardHTML(o.card, 'data-action="cannon" data-owner="'+o.ownerId+'" data-suit="'+o.suit+'"')).join('') + '</div>'; }
    if (state.pending.type === 'swordChoice') { pendingText = state.pending.options.length ? 'Wähle 1 fremde Kartenart, die du noch nicht besitzt.' : 'Sword hat kein gültiges Ziel.'; q('#choices').innerHTML = '<div class="choiceTitle">Sword-Ziel</div><div class="choiceGrid">' + state.pending.options.map(o => cardHTML(o.card, 'data-action="sword" data-owner="'+o.ownerId+'" data-suit="'+o.suit+'"')).join('') + '</div>'; }
  }
  q('#pendingInfo').innerHTML = pendingText;

  const isMyTurn = state.players[state.turn] && state.players[state.turn].id === state.you;
  q('#startBtn').disabled = !(state.hostSocketId === state.you && state.state === 'lobby' && state.players.length >= 2);
  q('#drawBtn').disabled = !(isMyTurn && state.state === 'live' && (!state.pending || !state.pending.required || state.pending.type === 'kraken'));
  q('#bankBtn').disabled = !(isMyTurn && state.state === 'live' && !state.pending?.required && state.playArea.length);
  if (state.state === 'ended' && state.winner) { q('#winScreen').classList.add('show'); q('#winnerName').textContent = state.winner.name; q('#winnerScore').textContent = state.winner.score; q('#rank').innerHTML = state.winnerTable.map((r, i) => '<div class="rankRow"><span>#'+(i+1)+' '+r.name+'</span><b>'+r.score+' Punkte</b></div>').join(''); }
}

function getName() { return q('#name').value.trim() || 'Pirate'; }
q('#createBtn').onclick = () => socket.emit('createRoom', { name: getName() });
q('#joinBtn').onclick = () => socket.emit('joinRoom', { roomId: q('#roomCode').value.trim().toUpperCase(), name: getName() });
q('#startBtn').onclick = () => socket.emit('startGame');
q('#drawBtn').onclick = () => { lastAction = 'draw'; q('#sDraw').play().catch(()=>{}); socket.emit('drawCard'); };
q('#bankBtn').onclick = () => { lastAction = 'bank'; q('#sBank').play().catch(()=>{}); document.querySelectorAll('#playArea .card').forEach((c, i) => setTimeout(() => c.classList.add('banking'), i * 65)); setTimeout(() => socket.emit('bankCards'), 340); };
q('#sendChatBtn').onclick = () => { const text = q('#chatInput').value.trim(); if (!text) return; socket.emit('chat', { text }); q('#chatInput').value=''; };
q('#chatInput').addEventListener('keydown', e => { if (e.key === 'Enter') q('#sendChatBtn').click(); });
document.addEventListener('click', e => { const card = e.target.closest('.card[data-action]'); if (!card) return; const action = card.dataset.action; if (action === 'map') socket.emit('chooseMap', { cardId: card.dataset.card }); if (action === 'hook') socket.emit('chooseHook', { cardId: card.dataset.card }); if (action === 'cannon') socket.emit('chooseCannon', { ownerId: card.dataset.owner, suit: card.dataset.suit }); if (action === 'sword') socket.emit('chooseSword', { ownerId: card.dataset.owner, suit: card.dataset.suit }); });

socket.on('state', s => {
  const prev = state ? state.playArea.map(c => c.id) : [];
  const next = s.playArea.map(c => c.id);
  if (state && prev.length > next.length && lastAction !== 'bank') lastAction = 'sink';
  state = s; render(); if (prev.length && prev.length > next.length) animateRemoved(prev, next, lastAction === 'bank' ? 'bank' : 'sink');
  if (!next.length && prev.length && lastAction === 'sink') { q('#pendingInfo').innerHTML = '<span class="danger">💥 Karten wurden versenkt.</span>'; setTimeout(()=>{ if (state) render(); }, 900); }
  if (!next.length && prev.length && lastAction === 'bank') { q('#pendingInfo').innerHTML = '<span class="ok">✅ Karten wurden gebankt.</span>'; setTimeout(()=>{ if (state) render(); }, 900); }
});
socket.on('errorMessage', msg => alert(msg));
const params = new URLSearchParams(location.search); const roomFromUrl = params.get('room'); if (roomFromUrl) q('#roomCode').value = roomFromUrl.toUpperCase();
</script>
</body>
</html>`);
});

io.on("connection", socket => {
  socket.on("createRoom", ({ name }) => {
    const roomId = createRoom(name);
    const room = rooms[roomId];
    room.hostSocketId = socket.id;
    room.players.push({
      id: socket.id,
      connected: true,
      name: (name || "Pirate").slice(0, 20),
      avatar: avatarFor(name),
      bank: Object.fromEntries(SUITS.map(s => [s, []]))
    });
    socket.join(roomId);
    addLog(room, `🏴‍☠️ ${name || "Pirate"} hat den Raum erstellt.`);
    emitRoom(roomId);
  });

  socket.on("joinRoom", ({ roomId, name }) => {
    const room = rooms[(roomId || "").toUpperCase()];
    if (!room) return socket.emit("errorMessage", "Raum nicht gefunden.");
    if (room.players.length >= MAX_PLAYERS) return socket.emit("errorMessage", "Raum ist voll.");
    if (room.state !== "lobby") return socket.emit("errorMessage", "Spiel läuft bereits.");
    room.players.push({
      id: socket.id,
      connected: true,
      name: (name || "Pirate").slice(0, 20),
      avatar: avatarFor(name),
      bank: Object.fromEntries(SUITS.map(s => [s, []]))
    });
    socket.join(room.id);
    addLog(room, `⚓ ${name || "Pirate"} ist beigetreten.`);
    emitRoom(room.id);
  });

  function findRoomBySocket() {
    return Object.values(rooms).find(r => r.players.some(p => p.id === socket.id));
  }

  socket.on("startGame", () => {
    const room = findRoomBySocket();
    if (!room) return;
    if (room.hostSocketId !== socket.id) return socket.emit("errorMessage", "Nur der Host kann starten.");
    if (room.players.length < 2) return socket.emit("errorMessage", "Mindestens 2 Spieler nötig.");
    room.state = "live";
    addLog(room, "🃏 Das Spiel beginnt.");
    emitRoom(room.id);
  });

  socket.on("drawCard", () => {
    const room = findRoomBySocket();
    if (!room || room.state !== "live") return;
    const player = currentPlayer(room);
    if (!player || player.id !== socket.id) return;
    if (room.pending && room.pending.required && room.pending.type !== "kraken") return;
    if (!room.deck.length) return;

    const card = room.deck.pop();
    room.playArea.push(card);
    addLog(room, `${card.value} ${SUIT_LABEL[card.suit]} für ${player.name}.`);
    applyCardEffect(room, player, card);
    afterCardResolved(room, player);
    endGameIfNeeded(room);
    emitRoom(room.id);
  });

  socket.on("chooseMap", ({ cardId }) => {
    const room = findRoomBySocket();
    if (!room || room.state !== "live") return;
    const player = currentPlayer(room);
    if (!player || player.id !== socket.id) return;
    if (room.pending?.type !== "mapChoice") return;

    const choice = room.pending.options.find(c => c.id === cardId);
    room.pending = null;
    if (choice) {
      const idx = room.discard.findIndex(c => c.id === choice.id);
      if (idx >= 0) room.discard.splice(idx, 1);
      room.playArea.push(choice);
      addLog(room, `🗺️ ${player.name} spielt ${choice.value} ${SUIT_LABEL[choice.suit]} aus dem Ablagestapel.`);
      applyCardEffect(room, player, choice);
      afterCardResolved(room, player);
    }
    emitRoom(room.id);
  });

  socket.on("chooseHook", ({ cardId }) => {
    const room = findRoomBySocket();
    if (!room || room.state !== "live") return;
    const player = currentPlayer(room);
    if (!player || player.id !== socket.id) return;
    if (room.pending?.type !== "hookChoice") return;

    let chosen = null;
    for (const suit of Object.keys(player.bank)) {
      const idx = player.bank[suit].findIndex(c => c.id === cardId);
      if (idx >= 0) {
        chosen = player.bank[suit].splice(idx, 1)[0];
        break;
      }
    }
    room.pending = null;
    if (chosen) {
      room.playArea.push(chosen);
      addLog(room, `🪝 ${player.name} spielt ${chosen.value} ${SUIT_LABEL[chosen.suit]} erneut aus.`);
      applyCardEffect(room, player, chosen);
      afterCardResolved(room, player);
    }
    emitRoom(room.id);
  });

  socket.on("chooseCannon", ({ ownerId, suit }) => {
    const room = findRoomBySocket();
    if (!room || room.state !== "live") return;
    const player = currentPlayer(room);
    if (!player || player.id !== socket.id) return;
    if (room.pending?.type !== "cannonChoice") return;

    const victim = room.players.find(p => p.id === ownerId);
    const removed = victim ? removeTopBankCard(victim, suit) : null;
    room.pending = null;
    if (removed) {
      room.discard.push(removed);
      addLog(room, `💣 ${player.name} wirft ${removed.value} ${SUIT_LABEL[removed.suit]} von ${victim.name} ab.`);
    }
    emitRoom(room.id);
  });

  socket.on("chooseSword", ({ ownerId, suit }) => {
    const room = findRoomBySocket();
    if (!room || room.state !== "live") return;
    const player = currentPlayer(room);
    if (!player || player.id !== socket.id) return;
    if (room.pending?.type !== "swordChoice") return;

    const victim = room.players.find(p => p.id === ownerId);
    const stolen = victim ? removeTopBankCard(victim, suit) : null;
    room.pending = null;
    if (stolen) {
      room.playArea.push(stolen);
      addLog(room, `⚔️ ${player.name} stiehlt ${stolen.value} ${SUIT_LABEL[stolen.suit]} von ${victim.name}.`);
      applyCardEffect(room, player, stolen);
      afterCardResolved(room, player);
    }
    emitRoom(room.id);
  });

  socket.on("bankCards", () => {
    const room = findRoomBySocket();
    if (!room || room.state !== "live") return;
    const player = currentPlayer(room);
    if (!player || player.id !== socket.id) return;
    if (!canBank(room)) return socket.emit("errorMessage", "Du kannst gerade nicht banken.");
    bankCurrentTurn(room, player);
    emitRoom(room.id);
  });

  socket.on("chat", ({ text }) => {
    const room = findRoomBySocket();
    const player = room && ensurePlayer(room, socket.id);
    if (!room || !player) return;
    room.chat.push({ name: player.name, text: String(text || "").slice(0, 140) });
    emitRoom(room.id);
  });

  socket.on("disconnect", () => {
    const room = findRoomBySocket();
    if (!room) return;
    const p = ensurePlayer(room, socket.id);
    if (p) p.connected = false;
    addLog(room, `📴 ${p?.name || "Ein Spieler"} hat die Verbindung verloren.`);
    emitRoom(room.id);
  });
});

server.listen(PORT, HOST, () => {
  console.log(`Server running on http://${HOST}:${PORT}`);
});
