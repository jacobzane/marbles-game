const express = require('express');
const app = express();
const http = require('http').createServer(app);
const io = require('socket.io')(http, {
  pingTimeout: 60000,    // 60 seconds before considering connection dead
  pingInterval: 25000    // ping every 25 seconds
});
const path = require('path');
const fs = require('fs');
const crypto = require('crypto');

// The game password must come from the environment; there is deliberately no default,
// because anything written here is public in the repository.
const GAME_PASSWORD = process.env.GAME_PASSWORD;
if (!GAME_PASSWORD) {
  console.error('GAME_PASSWORD is not set. Set it in the environment before starting, e.g.:');
  console.error('  GAME_PASSWORD=your-password npm start');
  console.error('On a host such as Render, add GAME_PASSWORD under the service\'s environment variables.');
  process.exit(1);
}

function passwordMatches(candidate) {
  if (typeof candidate !== 'string' || candidate.length === 0) return false;
  // Compare hashes so the comparison takes the same time whatever the input
  const a = crypto.createHash('sha256').update(candidate).digest();
  const b = crypto.createHash('sha256').update(GAME_PASSWORD).digest();
  return crypto.timingSafeEqual(a, b);
}

// A browser that already knows the password sends it when it (re)connects
io.use((socket, next) => {
  socket.data.authed = passwordMatches(socket.handshake.auth && socket.handshake.auth.password);
  next();
});

// File-based crash logging for diagnosing server issues
// Uses async writes to prevent OneDrive sync locks from freezing the event loop
const LOG_FILE = 'server-errors.log';
function logError(context, err) {
  const timestamp = new Date().toISOString();
  const message = `[${timestamp}] [${context}] ${err.stack || err}\n`;
  console.error(message);
  fs.appendFile(LOG_FILE, message, () => {}); // async, non-blocking
}

app.use(express.static('public'));

// Health check endpoint - also serves as keepalive target for Render free tier
app.get('/health', (req, res) => {
  res.status(200).json({ status: 'ok', tables: Object.keys(tables).length });
});

// Phones drop their connection when the screen locks or the player switches apps.
// A disconnected player keeps their turn this long before it is auto-skipped.
const TURN_DISCONNECT_GRACE_MS = 45000;
const turnSkipTimers = {};  // Map of tableId -> timeout for a pending auto-skip check

// ============ VOICE CHAT CONFIG ============
// Voice audio goes directly between the players' browsers (WebRTC). The server only passes
// connection details between them. Phones on cell networks often can't connect directly, so
// a TURN relay server can be configured with environment variables:
//   TURN_URLS        comma-separated, e.g. "turn:turn.example.com:3478,turns:turn.example.com:5349"
//   TURN_USERNAME + TURN_CREDENTIAL    for a relay with a fixed login, or
//   TURN_SECRET                        for a relay using time-limited logins (coturn's use-auth-secret)
//   STUN_URLS        optional, defaults to Google's public STUN server
const STUN_URLS = (process.env.STUN_URLS || 'stun:stun.l.google.com:19302').split(',').map(u => u.trim()).filter(Boolean);
const TURN_URLS = (process.env.TURN_URLS || '').split(',').map(u => u.trim()).filter(Boolean);

function getIceServers(position) {
  const servers = [{ urls: STUN_URLS }];
  if (TURN_URLS.length > 0) {
    if (process.env.TURN_SECRET) {
      // Time-limited login valid for 12 hours (TURN REST API scheme)
      const username = `${Math.floor(Date.now() / 1000) + 12 * 3600}:${position}`;
      const credential = crypto.createHmac('sha1', process.env.TURN_SECRET).update(username).digest('base64');
      servers.push({ urls: TURN_URLS, username, credential });
    } else {
      servers.push({ urls: TURN_URLS, username: process.env.TURN_USERNAME, credential: process.env.TURN_CREDENTIAL });
    }
  }
  return servers;
}

// tableId -> { position -> { socketId, muted, listener } } for players in voice chat.
// Listeners have no microphone on: they hear everyone talking but send nothing.
const voiceMembers = {};

// Multi-table support
let tables = {};  // Map of tableId -> gameState
let playerToTable = {};  // Map of socketId -> tableId
let disconnectionTimeouts = {};  // Map of `${tableId}-${position}` -> timeout

const SEATS = ['Seat1', 'Seat2', 'Seat3', 'Seat4'];

// Computer players (see bots.js). They play through the same functions people's moves go through.
const createBots = require('./bots');
const bots = createBots({
  getTable: (id) => tables[id],
  allTables: () => Object.values(tables),
  isSocketLive: (socketId) => !!(socketId && io.sockets.sockets.get(socketId)),
  emitState: (gameState) => io.to(gameState.id).emit('gameStateUpdate', gameState),
  closeTable: (gameState) => closeTable(gameState),
  logError: (context, err) => logError(context, err),
  getCardValue: (card) => getCardValue(card),
  getTeammate: (gameState, player) => getTeammate(gameState, player),
  getControllableMarbles: (gameState, position) => getControllableMarbles(gameState, position),
  countMoveableMarbles: (...args) => countMoveableMarbles(...args),
  wouldBeFinishedAfterMove: (...args) => wouldBeFinishedAfterMove(...args),
  processCardPlay: (...args) => processCardPlay(...args),
  moveForward: (...args) => moveForward(...args),
  moveBackwards: (...args) => moveBackwards(...args),
  undoPendingSplit: (gameState) => undoPendingSplit(gameState),
  handlePlayCard: (...args) => handlePlayCard(...args),
  handlePartialMove: (...args) => handlePartialMove(...args),
  handleCompleteSplitMove: (...args) => handleCompleteSplitMove(...args),
  handleDiscardCard: (...args) => handleDiscardCard(...args)
});

// Seat a computer player (before the game starts)
function seatBot(gameState, position) {
  gameState.players[position] = {
    socketId: null,
    clientId: null,
    name: bots.nextName(gameState),
    position,
    hand: [],
    marbles: {},
    discardPile: [],
    disconnected: false,
    isBot: true
  };
  for (let i = 0; i < 5; i++) {
    gameState.players[position].marbles[`marble${i}`] = { location: 'start', position: i };
    gameState.board[position].start[i].marble = position;
  }
  gameState.playerOrder.push(position);
}

// Close a table for everyone at it
function closeTable(gameState) {
  const tableId = gameState.id;
  if (tables[tableId] !== gameState) return;
  bots.stop(gameState);
  io.to(tableId).emit('tableClosed');
  for (let pos in gameState.players) {
    const player = gameState.players[pos];
    if (player.socketId) {
      delete playerToTable[player.socketId];
      const sock = io.sockets.sockets.get(player.socketId);
      if (sock) sock.leave(tableId);
    }
  }
  for (let key in disconnectionTimeouts) {
    if (key.startsWith(tableId + '-')) {
      clearTimeout(disconnectionTimeouts[key]);
      delete disconnectionTimeouts[key];
    }
  }
  if (turnSkipTimers[tableId]) {
    clearTimeout(turnSkipTimers[tableId]);
    delete turnSkipTimers[tableId];
  }
  delete tables[tableId];
  io.emit('tableListUpdated');
}

// Short code for invite links. No 0/O/1/I/L so it can be read out loud without confusion.
function makeInviteCode() {
  const alphabet = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';
  let code;
  do {
    code = Array.from({ length: 5 }, () => alphabet[crypto.randomInt(alphabet.length)]).join('');
  } while (Object.values(tables).some(t => t.inviteCode === code));
  return code;
}

// Names are shown to everyone: trim, squash spaces, cap the length
function cleanName(name) {
  return String(name || '').replace(/\s+/g, ' ').trim().slice(0, 20);
}

// Random id each browser makes for itself, so a player reopening an invite link gets their own seat back
function cleanClientId(id) {
  return typeof id === 'string' ? id.slice(0, 64) : null;
}

function sameName(a, b) {
  return String(a).trim().toLowerCase() === String(b).trim().toLowerCase();
}

// Generate sequential table ID ("Table 1", "Table 2", etc.)
let nextTableNumber = 1;
function generateTableId() {
  while (tables[`Table ${nextTableNumber}`]) {
    nextTableNumber++;
  }
  return `Table ${nextTableNumber++}`;
}

// Create a new table/game state
function createNewTable(tableId, hostName) {
  return {
    id: tableId,
    inviteCode: makeInviteCode(),
    hostName: hostName,
    players: {},
    playerOrder: [],
    teams: {
      team1: ['Seat1', 'Seat3'],
      team2: ['Seat2', 'Seat4']
    },
    currentPlayerIndex: 0,
    deck: [],
    discardPile: [],
    board: initializeBoard(),
    gameStarted: false,
    pendingSplitMove: null,
    movesLog: [],
    currentMoveLandingEffects: [],  // Per-table landing effects
    createdAt: Date.now()
  };
}

// Get table by socket ID
function getTableForSocket(socketId) {
  const tableId = playerToTable[socketId];
  return tableId ? tables[tableId] : null;
}

// Get player position by socket ID
function getPositionForSocket(socketId) {
  const tableId = playerToTable[socketId];
  if (!tableId || !tables[tableId]) return null;

  for (let pos in tables[tableId].players) {
    if (tables[tableId].players[pos].socketId === socketId) {
      return pos;
    }
  }
  return null;
}

function initializeBoard() {
  return {
    Seat1: {
      start: Array(5).fill(null).map((_, i) => ({ id: `S1-start-${i}`, marble: null })),
      home: Array(5).fill(null).map((_, i) => ({ id: `S1-home-${i}`, marble: null })),
      trackEntry: 0,
      homeEntry: 67
    },
    Seat2: {
      start: Array(5).fill(null).map((_, i) => ({ id: `S2-start-${i}`, marble: null })),
      home: Array(5).fill(null).map((_, i) => ({ id: `S2-home-${i}`, marble: null })),
      trackEntry: 18,
      homeEntry: 13
    },
    Seat3: {
      start: Array(5).fill(null).map((_, i) => ({ id: `S3-start-${i}`, marble: null })),
      home: Array(5).fill(null).map((_, i) => ({ id: `S3-home-${i}`, marble: null })),
      trackEntry: 36,
      homeEntry: 31
    },
    Seat4: {
      start: Array(5).fill(null).map((_, i) => ({ id: `S4-start-${i}`, marble: null })),
      home: Array(5).fill(null).map((_, i) => ({ id: `S4-home-${i}`, marble: null })),
      trackEntry: 54,
      homeEntry: 49
    }
  };
}

function createDeck() {
  const suits = ['hearts', 'diamonds', 'clubs', 'spades'];
  const values = ['A', '2', '3', '4', '5', '6', '7', '8', '9', '10', 'J', 'Q', 'K'];
  let deck = [];
  
  for (let deckNum = 0; deckNum < 2; deckNum++) {
    for (let suit of suits) {
      for (let value of values) {
        deck.push({ value, suit });
      }
    }
    deck.push({ value: 'Joker', suit: 'red' });
    deck.push({ value: 'Joker', suit: 'black' });
  }
  
  return shuffleDeck(deck);
}

function shuffleDeck(deck) {
  for (let i = deck.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [deck[i], deck[j]] = [deck[j], deck[i]];
  }
  return deck;
}

function dealCards(gameState, playerId, count) {
  if (!gameState.players[playerId]) return;

  for (let i = 0; i < count; i++) {
    if (gameState.deck.length === 0) {
      // Collect all cards from player discard piles
      const allDiscards = [];
      const fromSeats = {}; // how many cards came from each player, for the reshuffle animation
      for (let player of gameState.playerOrder) {
        if (gameState.players[player] && gameState.players[player].discardPile) {
          fromSeats[player] = gameState.players[player].discardPile.length;
          allDiscards.push(...gameState.players[player].discardPile);
          gameState.players[player].discardPile = [];
        }
      }

      // Also add any cards from the old global discard pile
      if (gameState.discardPile && gameState.discardPile.length > 0) {
        allDiscards.push(...gameState.discardPile);
        gameState.discardPile = [];
      }

      // Shuffle and create new deck
      if (allDiscards.length > 0) {
        gameState.deck = shuffleDeck(allDiscards);
        // Phones see a new id and play the reshuffle animation (computer players wait for it, see bots.js)
        gameState.reshuffle = { id: `${Date.now()}-${Math.random().toString(36).slice(2, 7)}`, at: Date.now(), fromSeats, size: allDiscards.length };
      }
    }
    if (gameState.deck.length > 0) {
      gameState.players[playerId].hand.push(gameState.deck.pop());
    }
  }
}

function getCardValue(card) {
  if (card.value === 'Joker') return 'joker';
  if (card.value === 'A') return 1;
  if (card.value === 'J' || card.value === 'Q' || card.value === 'K') return 'face';
  return parseInt(card.value);
}

function addMoveToLog(gameState, player, card, action = 'played', landingEffects = []) {
  const playerName = gameState.players[player]?.name || player;

  // Format card display
  let cardDisplay = card.value;
  if (card.suit !== 'red' && card.suit !== 'black') {
    const suitSymbols = {
      hearts: '♥',
      diamonds: '♦',
      clubs: '♣',
      spades: '♠'
    };
    cardDisplay = `${card.value}${suitSymbols[card.suit] || ''}`;
  }

  // Format landing effects for display
  const formattedEffects = landingEffects.map(effect => {
    const targetName = gameState.players[effect.targetPlayer]?.name || effect.targetPlayer;
    if (effect.type === 'teammate') {
      return { targetName, result: 'sent to home entrance' };
    } else {
      return { targetName, result: 'sent back to start' };
    }
  });

  const logEntry = {
    player: playerName,
    card: cardDisplay,
    action: action, // 'played' or 'discarded'
    landingEffects: formattedEffects,
    timestamp: Date.now()
  };

  gameState.movesLog.unshift(logEntry); // Add to front
  console.log(`Move logged: ${playerName} ${action} ${cardDisplay}, effects: ${formattedEffects.length}, total moves: ${gameState.movesLog.length}`);

  // Keep only last 20 moves
  if (gameState.movesLog.length > 20) {
    gameState.movesLog = gameState.movesLog.slice(0, 20);
  }
}

function getMarbleOnTrack(gameState, trackPosition) {
  for (let player of gameState.playerOrder) {
    const marbles = gameState.players[player].marbles;
    for (let marbleId in marbles) {
      if (marbles[marbleId].position === trackPosition && marbles[marbleId].location === 'track') {
        return { player, marbleId };
      }
    }
  }
  return null;
}

function getTeammate(gameState, player) {
  if (gameState.teams.team1.includes(player)) {
    return gameState.teams.team1.find(p => p !== player);
  } else {
    return gameState.teams.team2.find(p => p !== player);
  }
}

// Check if landing on a teammate is valid (their home entry must not be occupied by their own marble)
function canLandOnTeammate(gameState, teammate) {
  const homeEntry = gameState.board[teammate].homeEntry;
  const occupant = getMarbleOnTrack(gameState, homeEntry);

  // If no one is at home entry, landing is allowed
  if (!occupant) {
    return true;
  }

  // If home entry is occupied by teammate's own marble, landing is NOT allowed
  if (occupant.player === teammate) {
    return false;
  }

  // If home entry is occupied by someone else (enemy), chain reaction will handle it
  return true;
}

function isPlayerFinished(gameState, player) {
  let inHome = 0;
  for (let marbleId in gameState.players[player].marbles) {
    if (gameState.players[player].marbles[marbleId].location === 'home') {
      inHome++;
    }
  }
  return inHome === 5;
}

function canControlMarble(gameState, actingPlayer, marbleOwner) {
  if (actingPlayer === marbleOwner) return true;
  if (isPlayerFinished(gameState, actingPlayer) && getTeammate(gameState, actingPlayer) === marbleOwner) return true;
  return false;
}

// Count moveable marbles for a player (considering teammate if finished)
// If assumeFinishedAfterMove is true, count teammate's marbles even if not finished yet
// (used when checking if a 7/9 card split is valid when the first move would finish the player)
function countMoveableMarbles(gameState, actingPlayer, assumeFinishedAfterMove = false) {
  let count = 0;

  // Check own marbles (exclude home position 4 - can't move forward from last slot)
  for (let marbleId in gameState.players[actingPlayer].marbles) {
    const marble = gameState.players[actingPlayer].marbles[marbleId];
    if (marble.location === 'track' || (marble.location === 'home' && marble.position < 4)) {
      count++;
    }
  }

  // Check teammate's marbles if finished (or will be finished after this move)
  if (isPlayerFinished(gameState, actingPlayer) || assumeFinishedAfterMove) {
    const teammate = getTeammate(gameState, actingPlayer);
    for (let marbleId in gameState.players[teammate].marbles) {
      const marble = gameState.players[teammate].marbles[marbleId];
      if (marble.location === 'track' || (marble.location === 'home' && marble.position < 4)) {
        count++;
      }
    }
  }

  return count;
}

// Check if a player would be finished after moving a specific marble to home
// This checks if the player has 4 marbles in home and only 1 marble left to move
// (meaning if that marble enters home, they'd be finished)
function wouldBeFinishedAfterMove(gameState, player, marbleId, enteringHome) {
  // Count how many marbles are already in home
  let inHome = 0;
  let onTrackOrHome = 0;

  for (let mId in gameState.players[player].marbles) {
    const marble = gameState.players[player].marbles[mId];
    if (marble.location === 'home') {
      inHome++;
    }
    if (marble.location === 'track' || marble.location === 'home') {
      onTrackOrHome++;
    }
  }

  // If 4 are already home and enteringHome is true/undefined (could enter), player might finish
  // We're optimistic here - if the player has 4 in home and is moving their last marble,
  // we assume it could potentially enter home to allow the split move
  if (inHome === 4 && (enteringHome === true || enteringHome === undefined)) {
    return true;
  }

  return false;
}

// Count marbles on track only (for 9 card backward requirement)
function countMarblesOnTrack(gameState, actingPlayer) {
  let count = 0;

  // Check own marbles
  for (let marbleId in gameState.players[actingPlayer].marbles) {
    const marble = gameState.players[actingPlayer].marbles[marbleId];
    if (marble.location === 'track') {
      count++;
    }
  }

  // Check teammate's marbles if finished
  if (isPlayerFinished(gameState, actingPlayer)) {
    const teammate = getTeammate(gameState, actingPlayer);
    for (let marbleId in gameState.players[teammate].marbles) {
      const marble = gameState.players[teammate].marbles[marbleId];
      if (marble.location === 'track') {
        count++;
      }
    }
  }

  return count;
}

function isPathBlocked(gameState, player, startPos, endPos, direction = 'forward') {
  if (direction === 'forward') {
    let current = (startPos + 1) % 72;
    let safety = 0;
    while (current !== endPos && safety++ < 72) {
      const occupant = getMarbleOnTrack(gameState, current);
      if (occupant && occupant.player === player) {
        return true;
      }
      current = (current + 1) % 72;
    }
  } else {
    let current = startPos - 1;
    if (current < 0) current += 72;
    let safety = 0;
    while (current !== endPos && safety++ < 72) {
      const occupant = getMarbleOnTrack(gameState, current);
      if (occupant && occupant.player === player) {
        return true;
      }
      current = current - 1;
      if (current < 0) current += 72;
    }
  }
  return false;
}

// Check if a specific home position is occupied by checking marble objects (source of truth)
function isHomePositionOccupied(gameState, player, homeIndex) {
  for (let marbleId in gameState.players[player].marbles) {
    const marble = gameState.players[player].marbles[marbleId];
    if (marble.location === 'home' && marble.position === homeIndex) {
      return true;
    }
  }
  return false;
}

function isHomePathBlocked(gameState, player, startHomePos, endHomePos) {
  for (let i = startHomePos + 1; i < endHomePos; i++) {
    // Use marble objects as source of truth instead of board state
    if (isHomePositionOccupied(gameState, player, i)) {
      return true;
    }
  }
  return false;
}

function isHomePathBlockedFromStart(gameState, player, targetHomeIndex) {
  for (let i = 0; i < targetHomeIndex; i++) {
    // Use marble objects as source of truth instead of board state
    if (isHomePositionOccupied(gameState, player, i)) {
      return true;
    }
  }
  return false;
}

function isPathBlockedIncludingHomeEntry(gameState, player, startPos, endPos, homeEntry) {
  let current = (startPos + 1) % 72;
  let safety = 0;
  while (current !== endPos && safety++ < 72) {
    if (current !== homeEntry) {
      const occupant = getMarbleOnTrack(gameState, current);
      if (occupant && occupant.player === player) {
        return true;
      }
    }
    current = (current + 1) % 72;
  }
  return false;
}

function getSpacesToPosition(start, target, direction = 'forward') {
  let spaces = 0;
  if (direction === 'forward') {
    let current = start;
    while (current !== target && spaces < 72) {
      spaces++;
      current = (current + 1) % 72;
    }
  } else {
    let current = start;
    while (current !== target && spaces < 72) {
      spaces++;
      current = current - 1;
      if (current < 0) current += 72;
    }
  }
  return spaces;
}

// ============ LEGAL PLAY CHECKING ============

// Check if player has any legal play with any card in their hand
function hasLegalPlay(gameState, position) {
  const player = gameState.players[position];
  if (!player || !player.hand) return false;

  for (let card of player.hand) {
    if (canPlayCard(gameState, position, card)) {
      return true;
    }
  }
  return false;
}

// Check if a specific card can be legally played
function canPlayCard(gameState, position, card) {
  const cardValue = card.value;

  // Handle face cards and special cards
  if (cardValue === 'A') {
    // Ace: Enter from start OR move 1
    if (canAnyControllableEnter(gameState, position)) return true;
    if (canMoveAnyMarbleForward(gameState, position, 1)) return true;
    return false;
  }

  if (cardValue === 'K' || cardValue === 'J' || cardValue === 'Q') {
    // Face cards: Enter from start OR move 10
    if (canAnyControllableEnter(gameState, position)) return true;
    if (canMoveAnyMarbleForward(gameState, position, 10)) return true;
    return false;
  }

  if (cardValue === 'Joker') {
    // Joker: land on any other player's marble (source can be from start or track)
    return canJokerMove(gameState, position);
  }

  if (cardValue === '4') {
    // 4: Move forward 4 spaces
    return canMoveAnyMarbleForward(gameState, position, 4);
  }

  if (cardValue === '7') {
    // 7: Split forward move - need at least one marble that can move 1-7 spaces forward
    return canMove7Card(gameState, position);
  }

  if (cardValue === '9') {
    // 9: Split move - forward 1-8, then different marble backward remainder
    return canMove9Card(gameState, position);
  }

  if (cardValue === '8') {
    // 8: Move backward 8 spaces
    return canMoveAnyMarbleBackward(gameState, position, 8);
  }

  // Regular number cards (2, 3, 5, 6, 10)
  const spaces = parseInt(cardValue);
  if (!isNaN(spaces)) {
    return canMoveAnyMarbleForward(gameState, position, spaces);
  }

  return false;
}

// A finished player plays their partner's marbles, including bringing them out of start (enterBoard allows it)
function canAnyControllableEnter(gameState, position) {
  if (canEnterFromStart(gameState, position)) return true;
  return isPlayerFinished(gameState, position) && canEnterFromStart(gameState, getTeammate(gameState, position));
}

// Check if player can enter a marble from start
function canEnterFromStart(gameState, position) {
  const player = gameState.players[position];

  // Check if player has any marble in start
  let hasMarbleInStart = false;
  for (let marbleId in player.marbles) {
    if (player.marbles[marbleId].location === 'start') {
      hasMarbleInStart = true;
      break;
    }
  }
  if (!hasMarbleInStart) return false;

  // Check if track entry is not blocked by own marble
  const entryPosition = gameState.board[position].trackEntry;
  const occupant = getMarbleOnTrack(gameState, entryPosition);

  if (occupant && occupant.player === position) {
    return false; // Blocked by own marble
  }

  // Check if landing on teammate and their home entry is blocked
  const teammate = getTeammate(gameState, position);
  if (occupant && occupant.player === teammate && !canLandOnTeammate(gameState, teammate)) {
    return false;
  }

  return true;
}

// Check if any controllable marble can move forward the given spaces
function canMoveAnyMarbleForward(gameState, position, spaces) {
  const controllableMarbles = getControllableMarbles(gameState, position);

  for (let { owner, marbleId } of controllableMarbles) {
    if (canMarbleMoveForward(gameState, owner, marbleId, spaces)) {
      return true;
    }
  }
  return false;
}

// Check if a specific marble can move forward the given spaces
function canMarbleMoveForward(gameState, owner, marbleId, spaces) {
  const marble = gameState.players[owner].marbles[marbleId];
  if (!marble) return false;

  // Must be on track or in home
  if (marble.location !== 'track' && marble.location !== 'home') {
    return false;
  }

  // If in home, check if can move within home
  if (marble.location === 'home') {
    const currentHomePos = marble.position;
    const newHomePos = currentHomePos + spaces;
    if (newHomePos > 4) return false; // Would go past end of home

    // Check path is clear using marble objects as source of truth
    for (let i = currentHomePos + 1; i <= newHomePos; i++) {
      if (isHomePositionOccupied(gameState, owner, i)) {
        return false;
      }
    }
    return true;
  }

  // On track - check if can move forward
  const startPos = marble.position;
  const homeEntry = gameState.board[owner].homeEntry;

  // Check if crosses or lands on home entry
  let crossesHome = false;
  let spacesToHomeEntry = 0;
  const onHomeEntry = startPos === homeEntry;

  if (!onHomeEntry) {
    for (let i = 1; i <= spaces; i++) {
      if ((startPos + i) % 72 === homeEntry) {
        crossesHome = true;
        spacesToHomeEntry = i;
        break;
      }
    }
  }

  // If on home entry or crosses it, check home entry option
  if (onHomeEntry || crossesHome) {
    const spacesIntoHome = onHomeEntry ? spaces : spaces - spacesToHomeEntry;

    // Check if can enter home
    if (spacesIntoHome > 0 && spacesIntoHome <= 5) {
      const homeIndex = spacesIntoHome - 1;
      if (!isHomePathBlockedFromStart(gameState, owner, homeIndex) &&
          !isHomePositionOccupied(gameState, owner, homeIndex)) {
        return true; // Can enter home
      }
    }

    // Check if can pass home and continue on track
    const trackDest = (startPos + spaces) % 72;
    if (!isPathBlockedIncludingHomeEntry(gameState, owner, startPos, trackDest, homeEntry)) {
      const occupant = getMarbleOnTrack(gameState, trackDest);
      if (!occupant || occupant.player !== owner) {
        // Check teammate landing validity
        const teammate = getTeammate(gameState, owner);
        if (occupant && occupant.player === teammate && !canLandOnTeammate(gameState, teammate)) {
          return false;
        }
        return true;
      }
    }
  } else {
    // Normal forward move not crossing home
    const newPosition = (startPos + spaces) % 72;
    if (!isPathBlocked(gameState, owner, startPos, newPosition, 'forward')) {
      const occupant = getMarbleOnTrack(gameState, newPosition);
      if (!occupant || occupant.player !== owner) {
        const teammate = getTeammate(gameState, owner);
        if (occupant && occupant.player === teammate && !canLandOnTeammate(gameState, teammate)) {
          return false;
        }
        return true;
      }
    }
  }

  return false;
}

// Check if any controllable marble can move backward the given spaces
function canMoveAnyMarbleBackward(gameState, position, spaces) {
  const controllableMarbles = getControllableMarbles(gameState, position);

  for (let { owner, marbleId } of controllableMarbles) {
    const marble = gameState.players[owner].marbles[marbleId];
    if (marble.location !== 'track') continue;

    let newPosition = marble.position - spaces;
    if (newPosition < 0) newPosition += 72;

    if (!isPathBlocked(gameState, owner, marble.position, newPosition, 'backward')) {
      const occupant = getMarbleOnTrack(gameState, newPosition);
      if (!occupant || occupant.player !== owner) {
        const teammate = getTeammate(gameState, owner);
        if (occupant && occupant.player === teammate && !canLandOnTeammate(gameState, teammate)) {
          continue;
        }
        return true;
      }
    }
  }
  return false;
}

// Check if player can make a valid joker move
function canJokerMove(gameState, position) {
  // Mirrors placeJoker: the jumping marble must be on the track or in start, and it lands on
  // another player's track marble (a teammate only if their home entry is clear)
  for (let { owner, marbleId } of getControllableMarbles(gameState, position)) {
    const source = gameState.players[owner].marbles[marbleId];
    if (source.location !== 'track' && source.location !== 'start') continue;
    const teammate = getTeammate(gameState, owner);
    for (let player of gameState.playerOrder) {
      if (player === owner) continue;
      if (player === teammate && !canLandOnTeammate(gameState, teammate)) continue;
      for (let targetId in gameState.players[player].marbles) {
        if (gameState.players[player].marbles[targetId].location === 'track') return true;
      }
    }
  }
  return false;
}

// Returns array of {location, position} destinations for a marble moving exactly `spaces` forward.
// Mirrors canMarbleMoveForward logic but returns destinations instead of boolean.
// A marble near its home entry may have two valid destinations (enter home OR continue on track).
function computeForwardDestinations(gameState, owner, marbleId, spaces) {
  const marble = gameState.players[owner].marbles[marbleId];
  const destinations = [];

  if (marble.location !== 'track' && marble.location !== 'home') {
    return destinations;
  }

  // Home marble: can only move within home
  if (marble.location === 'home') {
    const newHomePos = marble.position + spaces;
    if (newHomePos > 4) return destinations;
    for (let i = marble.position + 1; i <= newHomePos; i++) {
      if (isHomePositionOccupied(gameState, owner, i)) {
        return destinations;
      }
    }
    destinations.push({ location: 'home', position: newHomePos });
    return destinations;
  }

  // Track marble
  const startPos = marble.position;
  const homeEntry = gameState.board[owner].homeEntry;

  let crossesHome = false;
  let spacesToHomeEntry = 0;
  const onHomeEntry = startPos === homeEntry;

  if (!onHomeEntry) {
    for (let i = 1; i <= spaces; i++) {
      if ((startPos + i) % 72 === homeEntry) {
        crossesHome = true;
        spacesToHomeEntry = i;
        break;
      }
    }
  }

  if (onHomeEntry || crossesHome) {
    const spacesIntoHome = onHomeEntry ? spaces : spaces - spacesToHomeEntry;

    // Option 1: Enter home
    if (spacesIntoHome > 0 && spacesIntoHome <= 5) {
      const homeIndex = spacesIntoHome - 1;
      if (!isHomePathBlockedFromStart(gameState, owner, homeIndex) &&
          !isHomePositionOccupied(gameState, owner, homeIndex)) {
        destinations.push({ location: 'home', position: homeIndex });
      }
    }

    // Option 2: Continue on track past home entry
    const trackDest = (startPos + spaces) % 72;
    if (!isPathBlockedIncludingHomeEntry(gameState, owner, startPos, trackDest, homeEntry)) {
      const occupant = getMarbleOnTrack(gameState, trackDest);
      if (!occupant || occupant.player !== owner) {
        const teammate = getTeammate(gameState, owner);
        if (!(occupant && occupant.player === teammate && !canLandOnTeammate(gameState, teammate))) {
          destinations.push({ location: 'track', position: trackDest });
        }
      }
    }
  } else {
    // Normal forward move not crossing home
    const newPosition = (startPos + spaces) % 72;
    if (!isPathBlocked(gameState, owner, startPos, newPosition, 'forward')) {
      const occupant = getMarbleOnTrack(gameState, newPosition);
      if (!occupant || occupant.player !== owner) {
        const teammate = getTeammate(gameState, owner);
        if (!(occupant && occupant.player === teammate && !canLandOnTeammate(gameState, teammate))) {
          destinations.push({ location: 'track', position: newPosition });
        }
      }
    }
  }

  return destinations;
}

// Check if player can play a 7 card
// Uses temporary state mutation: temporarily moves marble A to its destination,
// then checks if marble B can move the remainder. This naturally handles:
// - First marble unblocking path for second marble
// - First marble entering home unlocking teammate's marbles
function canMove7Card(gameState, position) {
  const controllableMarbles = getControllableMarbles(gameState, position);

  // Check if any single marble can move exactly 7
  for (let { owner, marbleId } of controllableMarbles) {
    if (canMarbleMoveForward(gameState, owner, marbleId, 7)) {
      return true;
    }
  }

  // Check split moves: marble A moves 1-6, marble B moves the remainder
  for (let { owner: ownerA, marbleId: marbleIdA } of controllableMarbles) {
    const marbleA = gameState.players[ownerA].marbles[marbleIdA];
    if (marbleA.location !== 'track' && marbleA.location !== 'home') continue;
    if (marbleA.location === 'home' && marbleA.position >= 4) continue;

    for (let firstSpaces = 1; firstSpaces <= 6; firstSpaces++) {
      const destinations = computeForwardDestinations(gameState, ownerA, marbleIdA, firstSpaces);

      for (let dest of destinations) {
        // Temporarily mutate marble A to its destination
        const origLocation = marbleA.location;
        const origPosition = marbleA.position;
        marbleA.location = dest.location;
        marbleA.position = dest.position;

        const remainingSpaces = 7 - firstSpaces;

        // Re-get controllable marbles (if this move finishes the player, teammate unlocks)
        const newControllable = getControllableMarbles(gameState, position);

        let found = false;
        for (let { owner: ownerB, marbleId: marbleIdB } of newControllable) {
          if (ownerA === ownerB && marbleIdA === marbleIdB) continue;

          if (canMarbleMoveForward(gameState, ownerB, marbleIdB, remainingSpaces)) {
            found = true;
            break;
          }
        }

        // Restore marble A
        marbleA.location = origLocation;
        marbleA.position = origPosition;

        if (found) return true;
      }
    }
  }

  return false;
}

// Check if player can play a 9 card
// 9 card: forward 1-8 on one marble, backward (9-forward) on a DIFFERENT marble on track.
// Uses temporary state mutation so the backward marble's checks see the forward marble's new position.
// This naturally handles: forward marble unblocking backward path, and finishing player unlocking teammate.
function canMove9Card(gameState, position) {
  const controllableMarbles = getControllableMarbles(gameState, position);

  for (let { owner: ownerA, marbleId: marbleIdA } of controllableMarbles) {
    const marbleA = gameState.players[ownerA].marbles[marbleIdA];
    if (marbleA.location !== 'track' && marbleA.location !== 'home') continue;
    if (marbleA.location === 'home' && marbleA.position >= 4) continue;

    for (let forwardSpaces = 1; forwardSpaces <= 8; forwardSpaces++) {
      const destinations = computeForwardDestinations(gameState, ownerA, marbleIdA, forwardSpaces);

      for (let dest of destinations) {
        // Temporarily mutate marble A to its destination
        const origLocation = marbleA.location;
        const origPosition = marbleA.position;
        marbleA.location = dest.location;
        marbleA.position = dest.position;

        const backwardSpaces = 9 - forwardSpaces;

        // Re-get controllable marbles (if this move finishes the player, teammate unlocks)
        const newControllable = getControllableMarbles(gameState, position);

        let found = false;
        for (let { owner: ownerB, marbleId: marbleIdB } of newControllable) {
          if (ownerA === ownerB && marbleIdA === marbleIdB) continue;

          const marbleB = gameState.players[ownerB].marbles[marbleIdB];
          if (marbleB.location !== 'track') continue;

          let backPos = marbleB.position - backwardSpaces;
          if (backPos < 0) backPos += 72;

          if (!isPathBlocked(gameState, ownerB, marbleB.position, backPos, 'backward')) {
            const occupant = getMarbleOnTrack(gameState, backPos);
            if (!occupant || occupant.player !== ownerB) {
              const teammate = getTeammate(gameState, ownerB);
              if (occupant && occupant.player === teammate && !canLandOnTeammate(gameState, teammate)) {
                continue;
              }
              found = true;
              break;
            }
          }
        }

        // Restore marble A
        marbleA.location = origLocation;
        marbleA.position = origPosition;

        if (found) return true;
      }
    }
  }

  return false;
}

// Get all marbles the player can control (own + teammate's if finished)
function getControllableMarbles(gameState, position) {
  const marbles = [];

  // Own marbles
  for (let marbleId in gameState.players[position].marbles) {
    marbles.push({ owner: position, marbleId });
  }

  // Teammate's marbles if finished
  if (isPlayerFinished(gameState, position)) {
    const teammate = getTeammate(gameState, position);
    for (let marbleId in gameState.players[teammate].marbles) {
      marbles.push({ owner: teammate, marbleId });
    }
  }

  return marbles;
}

// ============ END LEGAL PLAY CHECKING ============

function enterLobby(gameState) {
  gameState.playerOrder.sort((a, b) => {
    const order = ['Seat1', 'Seat2', 'Seat3', 'Seat4'];
    return order.indexOf(a) - order.indexOf(b);
  });

  io.to(gameState.id).emit('lobbyReady', gameState);
}

function startGame(gameState, startingPlayer) {
  gameState.deck = createDeck();
  gameState.gameStarted = true;
  gameState.movesLog = []; // Reset moves log for new game
  gameState.gameOver = null;

  // Set starting player
  const startIndex = gameState.playerOrder.indexOf(startingPlayer);
  if (startIndex !== -1) {
    gameState.currentPlayerIndex = startIndex;
  }

  for (let player of gameState.playerOrder) {
    dealCards(gameState, player, 5);
  }
  gameState.dealtAt = Date.now(); // phones show the deal card by card; computer players wait for it (bots.js)

  io.to(gameState.id).emit('gameStarted', gameState);
  bots.kick(gameState);
}

io.on('connection', (socket) => {
  console.log('User connected:', socket.id);

  // Wrap all socket event handlers in try-catch to prevent server crashes,
  // and ignore every event except the password check until the password is given
  const origOn = socket.on.bind(socket);
  const openEvents = new Set(['checkPassword', 'disconnect', 'disconnecting']);
  socket.on = (event, handler) => {
    origOn(event, (...args) => {
      if (!socket.data.authed && !openEvents.has(event)) {
        socket.emit('authRequired');
        return;
      }
      try {
        handler(...args);
      } catch (err) {
        logError(`socket:${event}`, err);
      }
    });
    return socket; // Preserve chaining for Socket.io internals
  };

  socket.on('checkPassword', (data) => {
    const password = data && data.password;
    if (passwordMatches(password)) {
      socket.data.authed = true;
      socket.emit('passwordCorrect');
    } else {
      socket.emit('passwordIncorrect');
    }
  });

  // ============ VOICE CHAT (signaling only) ============
  // Registered before the table handlers so these run while the seat mapping still exists.

  function voiceSeat() {
    const tableId = playerToTable[socket.id];
    const position = tableId ? getPositionForSocket(socket.id) : null;
    return position ? { tableId, position } : null;
  }

  function voiceLeave(reason) {
    for (const tableId of Object.keys(voiceMembers)) {
      const members = voiceMembers[tableId];
      for (const position of Object.keys(members)) {
        if (members[position].socketId !== socket.id) continue;
        delete members[position];
        io.to(tableId).emit('voicePeerLeft', { position });
        console.log(`[VOICE] ${position} left voice at ${tableId} (${reason})`);
      }
      if (Object.keys(members).length === 0) delete voiceMembers[tableId];
    }
  }

  socket.on('voiceJoin', (data) => {
    const seat = voiceSeat();
    if (!seat) return;
    const listener = !!(data && data.listen);
    voiceLeave('rejoin');
    const members = voiceMembers[seat.tableId] || (voiceMembers[seat.tableId] = {});
    // The newcomer calls everyone already in voice (they answer). Two listeners have nothing to say to each other.
    const peers = Object.keys(members)
      .filter(position => !(listener && members[position].listener))
      .map(position => ({ position, muted: members[position].muted, listener: members[position].listener }));
    members[seat.position] = { socketId: socket.id, muted: false, listener };
    socket.emit('voiceWelcome', { position: seat.position, peers, iceServers: getIceServers(seat.position) });
    socket.to(seat.tableId).emit('voicePeerJoined', { position: seat.position, listener });
    console.log(`[VOICE] ${seat.position} ${listener ? 'is listening' : 'joined voice'} at ${seat.tableId} (${peers.length} connections)`);
  });

  socket.on('voiceSignal', (data) => {
    const seat = voiceSeat();
    if (!seat || !data || typeof data.to !== 'string') return;
    const members = voiceMembers[seat.tableId];
    if (!members || !members[seat.position] || members[seat.position].socketId !== socket.id) return;
    const target = members[data.to];
    if (!target) return;
    io.to(target.socketId).emit('voiceSignal', { from: seat.position, description: data.description, candidate: data.candidate });
  });

  socket.on('voiceMute', (data) => {
    const seat = voiceSeat();
    if (!seat) return;
    const member = voiceMembers[seat.tableId] && voiceMembers[seat.tableId][seat.position];
    if (!member || member.socketId !== socket.id) return;
    member.muted = !!(data && data.muted);
    io.to(seat.tableId).emit('voiceState', { position: seat.position, muted: member.muted });
  });

  // Who is in voice at my table (so players not yet in voice can see who is)
  socket.on('voiceRosterRequest', () => {
    const seat = voiceSeat();
    if (!seat) return;
    const members = voiceMembers[seat.tableId] || {};
    socket.emit('voiceRoster', { members: Object.keys(members).map(position => ({ position, muted: members[position].muted, listener: members[position].listener })) });
  });

  socket.on('voiceLeave', () => voiceLeave('left'));
  socket.on('leaveTable', () => voiceLeave('left table'));
  socket.on('disconnect', () => voiceLeave('disconnected'));
  socket.on('hostCloseTable', () => {
    const seat = voiceSeat();
    if (seat && seat.position === 'Seat1') delete voiceMembers[seat.tableId];
  });

  // ============ TABLE MANAGEMENT ============

  // Get list of available tables
  socket.on('getTables', () => {
    const tableList = Object.values(tables).map(t => {
      const seats = {};
      const disconnectedSeats = {};
      for (const seat of ['Seat1', 'Seat2', 'Seat3', 'Seat4']) {
        if (t.players[seat]) {
          seats[seat] = t.players[seat].name;
          // Check actual socket liveness (handles refresh race condition)
          const existingSocket = io.sockets.sockets.get(t.players[seat].socketId);
          disconnectedSeats[seat] = !t.players[seat].isBot && (t.players[seat].disconnected || !existingSocket);
        } else {
          seats[seat] = null;
          disconnectedSeats[seat] = false;
        }
      }
      const hasOpenSeat = Object.values(disconnectedSeats).some(d => d === true) ||
        Object.values(seats).some(s => s === null);
      return {
        id: t.id,
        hostName: t.hostName,
        playerCount: Object.keys(t.players).length,
        gameStarted: t.gameStarted,
        seats,
        disconnectedSeats,
        hasOpenSeat,
        inviteCode: t.inviteCode
      };
    });
    socket.emit('tableList', tableList);
  });

  // Create a new table
  socket.on('createTable', (data) => {
    const playerName = cleanName(data && data.playerName);
    if (!playerName) {
      socket.emit('joinError', 'Please type your name first');
      return;
    }
    const tableId = generateTableId();
    const gameState = createNewTable(tableId, playerName);
    tables[tableId] = gameState;

    // Join as Seat1 (host)
    const position = 'Seat1';
    gameState.players[position] = {
      socketId: socket.id,
      clientId: cleanClientId(data && data.clientId),
      name: playerName,
      position,
      hand: [],
      marbles: {},
      discardPile: [],
      disconnected: false
    };

    for (let i = 0; i < 5; i++) {
      gameState.players[position].marbles[`marble${i}`] = {
        location: 'start',
        position: i
      };
      gameState.board[position].start[i].marble = position;
    }

    gameState.playerOrder.push(position);
    playerToTable[socket.id] = tableId;
    socket.join(tableId);

    socket.emit('joinSuccess', { position, gameState });
    io.to(tableId).emit('waitingRoomUpdate', gameState);

    // Broadcast updated table list to everyone not in a game
    io.emit('tableListUpdated');
  });

  // Join an existing table
  const handleJoinTable = (data) => {
    const tableId = data && data.tableId;
    const position = data && data.position;
    const playerName = cleanName(data && data.playerName);
    if (!playerName || !SEATS.includes(position)) {
      socket.emit('joinError', 'Please type your name first');
      return;
    }
    const gameState = tables[tableId];

    if (!gameState) {
      socket.emit('joinError', 'Table not found');
      return;
    }

    // Check if seat is taken
    if (gameState.players[position]) {
      const existingPlayer = gameState.players[position];

      // Check if existing socket is actually still connected
      const existingSocket = io.sockets.sockets.get(existingPlayer.socketId);
      const isActuallyDisconnected = existingPlayer.disconnected || !existingSocket;

      // Allow takeover if: seat is disconnected, OR same player reconnecting with a new socket
      // (handles the case where pingTimeout hasn't expired yet but the player's transport died)
      const isSamePlayer = existingPlayer.name === playerName && existingPlayer.socketId !== socket.id;

      if (isActuallyDisconnected || isSamePlayer) {
        // If old socket is still alive (stale), force-disconnect it
        if (existingSocket && existingPlayer.socketId !== socket.id) {
          console.log(`[RECONNECT] Force-disconnecting stale socket ${existingPlayer.socketId} for ${playerName}`);
          delete playerToTable[existingPlayer.socketId];
          existingSocket.leave(tableId);
          existingSocket.disconnect(true);
        }

        const timeoutKey = `${tableId}-${position}`;
        if (disconnectionTimeouts[timeoutKey]) {
          clearTimeout(disconnectionTimeouts[timeoutKey]);
          delete disconnectionTimeouts[timeoutKey];
        }

        // Clean up old socket mapping if it still exists
        if (existingPlayer.socketId && existingPlayer.socketId !== socket.id) {
          delete playerToTable[existingPlayer.socketId];
        }

        const tookBotSeat = !!existingPlayer.isBot;
        const botName = existingPlayer.name;
        if (tookBotSeat) console.log(`[BOTS] ${playerName} took over ${botName}'s seat (${position})`);
        existingPlayer.isBot = false; // a person taking a computer player's seat plays it from here on
        existingPlayer.socketId = socket.id;
        existingPlayer.name = playerName;
        existingPlayer.disconnected = false;
        existingPlayer.disconnectedAt = null;
        if (data && data.clientId) existingPlayer.clientId = cleanClientId(data.clientId);
        playerToTable[socket.id] = tableId;
        socket.join(tableId);

        // Validate hand size
        if (existingPlayer.hand.length > 5) {
          console.warn(`[RECONNECT] Player ${playerName} had ${existingPlayer.hand.length} cards, trimming to 5`);
          const excessCards = existingPlayer.hand.splice(5);
          gameState.deck.unshift(...excessCards);
        }

        // Clear pending split move if it belongs to this player
        if (gameState.pendingSplitMove && gameState.pendingSplitMove.player === position) {
          console.log(`[RECONNECT] Undoing unfinished split move for ${playerName}`);
          undoPendingSplit(gameState);
        }

        const currentPlayer = gameState.playerOrder[gameState.currentPlayerIndex];
        const currentPlayerName = gameState.players[currentPlayer]?.name || 'Unknown';
        console.log(`[RECONNECT] ${playerName} took over ${position} at table ${tableId} (hand: ${existingPlayer.hand.length} cards, currentTurn: ${currentPlayer}/${currentPlayerName}, oldSocketAlive: ${!!existingSocket})`);
        socket.emit('joinSuccess', { position, gameState });
        io.to(tableId).emit('playerReconnected', { position, playerName, replaced: tookBotSeat ? botName : null });
        io.to(tableId).emit('gameStateUpdate', gameState);
        if (!gameState.gameStarted) io.to(tableId).emit('waitingRoomUpdate', gameState);
        io.emit('tableListUpdated');
        bots.kick(gameState); // computer players carry on once someone is back
        return;
      } else {
        socket.emit('joinError', 'Position already taken');
        return;
      }
    }

    if (Object.keys(gameState.players).length >= 4) {
      socket.emit('joinError', 'Table is full');
      return;
    }

    if (gameState.gameStarted) {
      socket.emit('joinError', 'Game already in progress');
      return;
    }

    gameState.players[position] = {
      socketId: socket.id,
      clientId: cleanClientId(data && data.clientId),
      name: playerName,
      position,
      hand: [],
      marbles: {},
      discardPile: [],
      disconnected: false
    };

    for (let i = 0; i < 5; i++) {
      gameState.players[position].marbles[`marble${i}`] = {
        location: 'start',
        position: i
      };
      gameState.board[position].start[i].marble = position;
    }

    gameState.playerOrder.push(position);
    playerToTable[socket.id] = tableId;
    socket.join(tableId);

    socket.emit('joinSuccess', { position, gameState });
    io.to(tableId).emit('gameStateUpdate', gameState);
    io.to(tableId).emit('waitingRoomUpdate', gameState);

    if (Object.keys(gameState.players).length === 4) {
      enterLobby(gameState);
    }

    // Broadcast updated table list
    io.emit('tableListUpdated');
  };
  socket.on('joinTable', handleJoinTable);

  // Join from an invite link: find the table by its code and pick a seat automatically
  socket.on('joinByInvite', (data) => {
    const code = String((data && data.code) || '').toUpperCase().trim();
    const playerName = cleanName(data && data.playerName);
    if (!playerName) {
      socket.emit('joinError', 'Please type your name first');
      return;
    }
    const gameState = Object.values(tables).find(t => t.inviteCode === code);
    if (!gameState) {
      socket.emit('joinError', 'That game has ended or the link is old. Ask for a new invite link.');
      return;
    }

    // Already sitting at this table (e.g. tapped Join twice)
    if (playerToTable[socket.id] === gameState.id) {
      const current = getPositionForSocket(socket.id);
      if (current) {
        socket.emit('joinSuccess', { position: current, gameState });
        return;
      }
    }

    const isLive = (pos) => {
      const p = gameState.players[pos];
      return !!p && !p.disconnected && !!io.sockets.sockets.get(p.socketId);
    };

    // Coming back on the same phone: their own seat, even if the old connection hasn't timed out yet
    const clientId = cleanClientId(data && data.clientId);
    let position = clientId ? SEATS.find(pos => gameState.players[pos] && gameState.players[pos].clientId === clientId) : null;
    if (position) {
      const existing = gameState.players[position];
      handleJoinTable({ tableId: gameState.id, playerName: existing.name, position, clientId });
      return;
    }

    // Coming back on another phone: a seat with this name that isn't connected
    position = SEATS.find(pos => gameState.players[pos] && !isLive(pos) && sameName(gameState.players[pos].name, playerName));
    if (!position) {
      if (SEATS.some(pos => isLive(pos) && sameName(gameState.players[pos].name, playerName))) {
        socket.emit('joinError', `Someone here is already called ${playerName}. Add a letter to your name.`);
        return;
      }
      if (!gameState.gameStarted) position = SEATS.find(pos => !gameState.players[pos]);
      if (!position) position = SEATS.find(pos => gameState.players[pos] && !isLive(pos));
    }
    if (!position) {
      socket.emit('joinError', 'This game is full.');
      return;
    }
    handleJoinTable({ tableId: gameState.id, playerName, position, clientId });
  });

  // For the invite screen: whose game this link is for
  socket.on('inviteInfo', (data) => {
    const code = String((data && data.code) || '').toUpperCase().trim();
    const gameState = Object.values(tables).find(t => t.inviteCode === code);
    if (!gameState) {
      socket.emit('inviteInfo', { found: false });
      return;
    }
    socket.emit('inviteInfo', {
      found: true,
      hostName: gameState.hostName,
      playerNames: SEATS.filter(pos => gameState.players[pos]).map(pos => gameState.players[pos].name),
      gameStarted: gameState.gameStarted
    });
  });

  // Before the game starts, players (except the host in Seat 1) can move to another seat.
  // An empty seat: they just move. Someone sitting there (a computer player or a friend): they swap.
  socket.on('changeSeat', (data) => {
    const gameState = getTableForSocket(socket.id);
    if (!gameState || gameState.gameStarted) return;
    const from = getPositionForSocket(socket.id);
    const to = data && data.position;
    if (!from || from === 'Seat1' || to === 'Seat1' || !SEATS.includes(to) || to === from) return;

    const mover = gameState.players[from];
    const other = gameState.players[to] || null;
    gameState.players[to] = mover;
    mover.position = to;
    if (other) {
      gameState.players[from] = other;
      other.position = from;
    } else {
      delete gameState.players[from];
      gameState.playerOrder = gameState.playerOrder.map(p => (p === from ? to : p));
    }
    for (let i = 0; i < 5; i++) {
      gameState.board[from].start[i].marble = other ? from : null;
      gameState.board[to].start[i].marble = to;
    }

    socket.emit('joinSuccess', { position: to, gameState });
    if (other && !other.isBot && other.socketId) {
      io.to(other.socketId).emit('joinSuccess', { position: from, gameState });
      io.to(other.socketId).emit('seatSwapped', { by: mover.name });
    }
    io.to(gameState.id).emit('waitingRoomUpdate', gameState);
    io.to(gameState.id).emit('gameStateUpdate', gameState);
    io.emit('tableListUpdated');
  });

  // During a game, a player (not the host) who has to go can hand their seat to a computer player
  socket.on('handOverToBot', () => {
    const gameState = getTableForSocket(socket.id);
    const position = getPositionForSocket(socket.id);
    if (!gameState || !position || position === 'Seat1' || !gameState.gameStarted || gameState.gameOver) return;
    const player = gameState.players[position];
    const playerName = player.name;
    if (gameState.pendingSplitMove && gameState.pendingSplitMove.player === position) undoPendingSplit(gameState);
    player.name = bots.nextName(gameState);
    player.isBot = true;
    player.socketId = null;
    player.clientId = null;
    player.disconnected = false;
    player.disconnectedAt = null;
    voiceLeave('handed seat to a computer');
    delete playerToTable[socket.id];
    socket.leave(gameState.id);
    console.log(`[BOTS] ${playerName} handed ${position} at ${gameState.id} to ${player.name}`);
    socket.emit('handedOver', { botName: player.name });
    io.to(gameState.id).emit('playerHandedOver', { position, playerName, botName: player.name });
    io.to(gameState.id).emit('gameStateUpdate', gameState);
    io.emit('tableListUpdated');
    if (!bots.hasPeople(gameState)) closeTable(gameState);
    else bots.kick(gameState);
  });

  // Host: put a computer player in an empty seat (the one tapped, or the next free one)
  socket.on('addBot', (data) => {
    const gameState = getTableForSocket(socket.id);
    if (!gameState || gameState.gameStarted) return;
    if (getPositionForSocket(socket.id) !== 'Seat1') {
      socket.emit('error', 'Only the host can add computer players');
      return;
    }
    const wanted = data && data.position;
    const position = SEATS.includes(wanted) && !gameState.players[wanted] ? wanted : SEATS.find(pos => !gameState.players[pos]);
    if (!position) return;
    seatBot(gameState, position);
    console.log(`[BOTS] ${gameState.players[position].name} sat down at ${gameState.id} (${position})`);
    io.to(gameState.id).emit('gameStateUpdate', gameState);
    io.to(gameState.id).emit('waitingRoomUpdate', gameState);
    if (Object.keys(gameState.players).length === 4) enterLobby(gameState);
    io.emit('tableListUpdated');
  });

  // Host: take a computer player out of its seat (before the game starts)
  socket.on('removeBot', (data) => {
    const gameState = getTableForSocket(socket.id);
    if (!gameState || gameState.gameStarted) return;
    if (getPositionForSocket(socket.id) !== 'Seat1') return;
    const position = data && data.position;
    if (!SEATS.includes(position) || !bots.isBot(gameState, position)) return;
    delete gameState.players[position];
    gameState.playerOrder = gameState.playerOrder.filter(p => p !== position);
    for (let i = 0; i < 5; i++) gameState.board[position].start[i].marble = null;
    io.to(gameState.id).emit('waitingRoomUpdate', gameState);
    io.to(gameState.id).emit('gameStateUpdate', gameState);
    io.emit('tableListUpdated');
  });

  // Lets the current player's screen say "no moves possible" using the real rules
  socket.on('checkCanPlay', () => {
    const gameState = getTableForSocket(socket.id);
    const position = getPositionForSocket(socket.id);
    if (!gameState || !position || !gameState.gameStarted) return;
    const isTurn = gameState.playerOrder[gameState.currentPlayerIndex] === position;
    socket.emit('canPlayResult', {
      canPlay: !isTurn || hasLegalPlay(gameState, position),
      turnIndex: gameState.currentPlayerIndex
    });
  });

  // Leave table (go back to lobby)
  socket.on('leaveTable', () => {
    const tableId = playerToTable[socket.id];
    if (!tableId || !tables[tableId]) return;

    const gameState = tables[tableId];
    const position = getPositionForSocket(socket.id);

    if (position && gameState.players[position]) {
      delete gameState.players[position];
      gameState.playerOrder = gameState.playerOrder.filter(p => p !== position);
    }

    delete playerToTable[socket.id];
    socket.leave(tableId);

    // If no people are left (only computer players, or nobody), clean it up
    if (!bots.hasPeople(gameState)) {
      closeTable(gameState);
    } else {
      io.to(tableId).emit('waitingRoomUpdate', gameState);
      io.to(tableId).emit('gameStateUpdate', gameState);
    }

    io.emit('tableListUpdated');
  });

  // ============ GAME EVENTS ============

  // Lobby: Select starting player (Seat 1 only, but broadcast to table)
  socket.on('selectStartingPlayer', (data) => {
    const tableId = playerToTable[socket.id];
    if (!tableId) return;
    const { startingPlayer } = data;
    io.to(tableId).emit('startingPlayerSelected', { startingPlayer });
  });

  // Lobby: Start game (Seat 1 only)
  socket.on('startGame', (data) => {
    const gameState = getTableForSocket(socket.id);
    if (!gameState) return;
    const { startingPlayer } = data;

    if (!startingPlayer) {
      socket.emit('error', 'No starting player selected');
      return;
    }

    startGame(gameState, startingPlayer);
    io.emit('tableListUpdated');
  });

  // Handle partial move for 7/9 cards (first part)
  socket.on('partialMove', (data) => {
    const gameState = getTableForSocket(socket.id);
    if (!gameState) return;
    handlePartialMove(gameState, data, (event, payload) => socket.emit(event, payload));
    bots.kick(gameState);
  });

  // Handle completing a split move (second part of 7/9)
  socket.on('completeSplitMove', (data) => {
    const gameState = getTableForSocket(socket.id);
    if (!gameState) return;
    handleCompleteSplitMove(gameState, data, (event, payload) => socket.emit(event, payload));
    bots.kick(gameState);
  });

  // Take back the first half of a 7 or 9 split
  socket.on('cancelSplitMove', () => {
    const gameState = getTableForSocket(socket.id);
    if (!gameState) return;
    if (gameState.gameOver) return;
    const position = getPositionForSocket(socket.id);
    const pending = gameState.pendingSplitMove;
    if (!pending || pending.player !== position) {
      socket.emit('splitMoveCancelled');
      return;
    }
    undoPendingSplit(gameState);
    io.to(gameState.id).emit('gameStateUpdate', gameState);
    socket.emit('splitMoveCancelled');
  });

  socket.on('playCard', (data) => {
    const gameState = getTableForSocket(socket.id);
    if (!gameState) return;
    handlePlayCard(gameState, data, (event, payload) => socket.emit(event, payload));
    bots.kick(gameState);
  });

  socket.on('discardCard', (data) => {
    const gameState = getTableForSocket(socket.id);
    if (!gameState) return;
    handleDiscardCard(gameState, data, (event, payload) => socket.emit(event, payload));
    bots.kick(gameState);
  });

  // ============ HOST CONTROLS ============

  // Host restarts game at same table
  socket.on('hostRestartGame', () => {
    const gameState = getTableForSocket(socket.id);
    if (!gameState) return;

    const position = getPositionForSocket(socket.id);
    if (position !== 'Seat1') {
      socket.emit('error', 'Only the host can restart the game');
      return;
    }

    // Reset game state but keep players
    bots.stop(gameState);
    gameState.board = initializeBoard();
    gameState.deck = [];
    gameState.discardPile = [];
    gameState.gameStarted = false;
    gameState.pendingSplitMove = null;
    delete splitSnapshots[gameState.id];
    gameState.gameOver = null;
    gameState.movesLog = [];
    gameState.currentMoveLandingEffects = [];
    gameState.currentPlayerIndex = 0;

    // Reset all player marbles and hands
    for (let pos of gameState.playerOrder) {
      const player = gameState.players[pos];
      player.hand = [];
      player.discardPile = [];
      player.marbles = {};
      for (let i = 0; i < 5; i++) {
        player.marbles[`marble${i}`] = {
          location: 'start',
          position: i
        };
        gameState.board[pos].start[i].marble = pos;
      }
    }

    io.to(gameState.id).emit('gameRestarted', gameState);
    io.to(gameState.id).emit('lobbyReady', gameState);
    io.emit('tableListUpdated');
  });

  // Host closes table
  socket.on('hostCloseTable', () => {
    const tableId = playerToTable[socket.id];
    if (!tableId || !tables[tableId]) return;

    const gameState = tables[tableId];
    const position = getPositionForSocket(socket.id);
    if (position !== 'Seat1') {
      socket.emit('error', 'Only the host can close the table');
      return;
    }

    // Notify all players and clean up
    closeTable(gameState);
  });

  // ============ DISCONNECT ============

  socket.on('disconnect', () => {
    console.log('User disconnected:', socket.id);

    const tableId = playerToTable[socket.id];
    if (!tableId || !tables[tableId]) {
      delete playerToTable[socket.id];
      return;
    }

    const gameState = tables[tableId];
    const position = getPositionForSocket(socket.id);

    if (position && gameState.players[position]) {
      const playerName = gameState.players[position].name;

      gameState.players[position].disconnected = true;
      gameState.players[position].disconnectedAt = Date.now();

      console.log(`[DISCONNECT] ${playerName} at ${position} disconnected from table ${tableId}`);

      io.to(tableId).emit('playerDisconnected', { position, playerName });
      io.emit('tableListUpdated');

      try {
        if (!gameState.gameStarted) {
          // Pre-game: remove after 30 seconds (no game state to preserve)
          const timeoutKey = `${tableId}-${position}`;
          disconnectionTimeouts[timeoutKey] = setTimeout(() => {
            try {
              if (tables[tableId] && tables[tableId].players[position] && tables[tableId].players[position].disconnected) {
                console.log(`[DISCONNECT] ${playerName} at ${position} removed from table ${tableId} (pre-game timeout)`);

                delete tables[tableId].players[position];
                tables[tableId].playerOrder = tables[tableId].playerOrder.filter(p => p !== position);
                delete disconnectionTimeouts[timeoutKey];

                io.to(tableId).emit('playerRemoved', { position, playerName });
                io.to(tableId).emit('gameStateUpdate', tables[tableId]);

                if (!bots.hasPeople(tables[tableId])) {
                  closeTable(tables[tableId]);
                }
                io.emit('tableListUpdated');
              }
            } catch (err) {
              logError('disconnect-timeout', err);
            }
          }, 30000);
        } else {
          // During active game: if it's their turn, give them a grace period to come back
          // (phones disconnect whenever the screen locks) before auto-skipping their turn.
          const currentPlayer = gameState.playerOrder[gameState.currentPlayerIndex];
          if (currentPlayer === position) {
            console.log(`[DISCONNECT] ${playerName} disconnected on their turn, skipping in ${TURN_DISCONNECT_GRACE_MS / 1000}s unless they return`);
            scheduleTurnSkipCheck(gameState, TURN_DISCONNECT_GRACE_MS);
          }
        }
      } catch (err) {
        console.error(`[DISCONNECT ERROR] Error in disconnect handler for ${playerName} at ${position}:`, err.stack || err);
      }
    }

    delete playerToTable[socket.id];
  });
});

// ============ PLAYING CARDS ============
// Shared by people (through their socket) and computer players. `reply` sends a message
// back to whoever made the move; everything the whole table sees goes out from here.

function handlePartialMove(gameState, data, reply) {
  if (gameState.gameOver) return; // the game has been won

  const { position, cardIndex, cardType, moveData } = data;

  const currentPlayer = gameState.playerOrder[gameState.currentPlayerIndex];
  console.log(`[partialMove] Attempt by ${position}, currentPlayer is ${currentPlayer}, cardType ${cardType}`);

  if (position !== currentPlayer) {
    console.log(`[partialMove] REJECTED - Not your turn. ${position} tried but it's ${currentPlayer}'s turn`);
    logTurnState(gameState, 'partialMove-rejected');
    reply('error', 'Not your turn');
    return;
  }

  const player = gameState.players[position];
  if (!player || cardIndex < 0 || cardIndex >= player.hand.length) {
    reply('error', 'Invalid card selection');
    return;
  }

  const marbleOwner = moveData.marbleOwner || position;

  if (!canControlMarble(gameState, position, marbleOwner)) {
    reply('error', 'Cannot move that marble');
    return;
  }

  if (cardType === 7) {
    const willFinishAfterMove = wouldBeFinishedAfterMove(gameState, marbleOwner, moveData.marbleId, moveData.enterHome);
    const moveableCount = countMoveableMarbles(gameState, position, willFinishAfterMove);
    if (moveableCount === 1 && moveData.spaces !== 7) {
      reply('error', 'Only 1 marble can move - must use all 7 spaces');
      return;
    }
  }

  // Starting a split again replaces any unfinished one
  if (gameState.pendingSplitMove && gameState.pendingSplitMove.player === position) {
    undoPendingSplit(gameState);
  }
  snapshotForSplit(gameState);

  // Reset landing effects before processing
  gameState.currentMoveLandingEffects = [];
  const result = moveForward(gameState, marbleOwner, moveData, moveData.spaces);
  if (!result.success) delete splitSnapshots[gameState.id];

  if (result.success) {
    const totalSpaces = cardType === 7 ? 7 : 9;
    const remainingSpaces = totalSpaces - moveData.spaces;

    // If used all spaces (for 7 card), complete immediately
    if (remainingSpaces === 0) {
      const card = player.hand.splice(cardIndex, 1)[0];
      player.discardPile.push(card);
      addMoveToLog(gameState, position, card, 'played', gameState.currentMoveLandingEffects);
      dealCards(gameState, position, 1);

      gameState.pendingSplitMove = null;
      delete splitSnapshots[gameState.id];

      if (checkWinCondition(gameState, position)) {
        const teammate = getTeammate(gameState, position);

        if (checkWinCondition(gameState, teammate)) {
          io.to(gameState.id).emit('gameStateUpdate', gameState);
          const name1 = gameState.players[position].name;
          const name2 = gameState.players[teammate].name;
          gameState.gameOver = { winner: `${name1} and ${name2}`, seats: [position, teammate] };
          io.to(gameState.id).emit('gameWon', {
            winner: `${name1} and ${name2}`,
          seats: [position, teammate]
          });
          return;
        }
      }

      nextTurn(gameState);
      io.to(gameState.id).emit('gameStateUpdate', gameState);
      reply('splitMoveComplete');
      return;
    }

    // Store pending split move state
    gameState.pendingSplitMove = {
      player: position,
      cardIndex: cardIndex,
      cardType: cardType,
      firstMove: moveData,
      remainingSpaces: remainingSpaces,
      firstPhaseLandingEffects: [...gameState.currentMoveLandingEffects]
    };

    io.to(gameState.id).emit('gameStateUpdate', gameState);
    reply('partialMoveSuccess', {
      remainingSpaces,
      cardType,
      playerFinished: isPlayerFinished(gameState, position)
    });
  } else {
    reply('error', result.message);
  }
}

function handleCompleteSplitMove(gameState, data, reply) {
  if (gameState.gameOver) return; // the game has been won

  const { position, moveData } = data;

  const currentPlayer = gameState.playerOrder[gameState.currentPlayerIndex];
  console.log(`[completeSplitMove] Attempt by ${position}, currentPlayer is ${currentPlayer}`);

  if (position !== currentPlayer) {
    console.log(`[completeSplitMove] REJECTED - Not your turn. ${position} tried but it's ${currentPlayer}'s turn`);
    logTurnState(gameState, 'completeSplitMove-rejected');
    reply('error', 'Not your turn');
    return;
  }

  if (!gameState.pendingSplitMove || gameState.pendingSplitMove.player !== position) {
    console.log(`[completeSplitMove] REJECTED - No pending split move for ${position}`);
    reply('error', 'No pending split move');
    return;
  }

  const pending = gameState.pendingSplitMove;
  const player = gameState.players[position];

  const marbleOwner = moveData.marbleOwner || position;

  if (!canControlMarble(gameState, position, marbleOwner)) {
    reply('error', 'Cannot move that marble');
    return;
  }

  const firstMarbleOwner = pending.firstMove.marbleOwner || position;
  if (marbleOwner === firstMarbleOwner && moveData.marbleId === pending.firstMove.marbleId) {
    reply('error', 'Must use a different marble');
    return;
  }

  gameState.currentMoveLandingEffects = [...pending.firstPhaseLandingEffects];
  let result;
  if (pending.cardType === 7) {
    result = moveForward(gameState, marbleOwner, moveData, pending.remainingSpaces);
  } else {
    result = moveBackwards(gameState, marbleOwner, moveData, pending.remainingSpaces);
  }

  if (result.success) {
    const card = player.hand.splice(pending.cardIndex, 1)[0];
    player.discardPile.push(card);
    addMoveToLog(gameState, position, card, 'played', gameState.currentMoveLandingEffects);
    dealCards(gameState, position, 1);

    gameState.pendingSplitMove = null;
    delete splitSnapshots[gameState.id];

    if (checkWinCondition(gameState, position)) {
      const teammate = getTeammate(gameState, position);

      if (checkWinCondition(gameState, teammate)) {
        io.to(gameState.id).emit('gameStateUpdate', gameState);
        const name1 = gameState.players[position].name;
        const name2 = gameState.players[teammate].name;
        gameState.gameOver = { winner: `${name1} and ${name2}`, seats: [position, teammate] };
        io.to(gameState.id).emit('gameWon', {
          winner: `${name1} and ${name2}`,
          seats: [position, teammate]
        });
        return;
      }
    }

    nextTurn(gameState);
    io.to(gameState.id).emit('gameStateUpdate', gameState);
  } else {
    reply('error', result.message);
  }
}

function handlePlayCard(gameState, data, reply) {
  if (gameState.gameOver) return; // the game has been won

  const { position, cardIndex, moveData } = data;

  const currentPlayer = gameState.playerOrder[gameState.currentPlayerIndex];
  console.log(`[playCard] Attempt by ${position}, currentPlayer is ${currentPlayer}, index ${gameState.currentPlayerIndex}`);

  if (position !== currentPlayer) {
    console.log(`[playCard] REJECTED - Not your turn. ${position} tried to play but it's ${currentPlayer}'s turn`);
    logTurnState(gameState, 'playCard-rejected');
    reply('error', 'Not your turn');
    return;
  }

  // Playing a different card abandons an unfinished split, which puts its first half back
  undoPendingSplit(gameState);

  const player = gameState.players[position];
  if (!player || cardIndex < 0 || cardIndex >= player.hand.length) {
    reply('error', 'Invalid card selection');
    return;
  }

  const card = player.hand[cardIndex];
  console.log(`[playCard] ${position} playing ${card.value} of ${card.suit}`);

  gameState.currentMoveLandingEffects = [];
  gameState.lastPlayedCard = card.value;
  const result = processCardPlay(gameState, position, card, moveData);

  if (result.success) {
    player.hand.splice(cardIndex, 1);
    player.discardPile.push(card);
    addMoveToLog(gameState, position, card, 'played', gameState.currentMoveLandingEffects);
    dealCards(gameState, position, 1);

    if (checkWinCondition(gameState, position)) {
      const teammate = getTeammate(gameState, position);

      if (checkWinCondition(gameState, teammate)) {
        io.to(gameState.id).emit('gameStateUpdate', gameState);
        const name1 = gameState.players[position].name;
        const name2 = gameState.players[teammate].name;
        gameState.gameOver = { winner: `${name1} and ${name2}`, seats: [position, teammate] };
        io.to(gameState.id).emit('gameWon', {
          winner: `${name1} and ${name2}`,
          seats: [position, teammate]
        });
        return;
      }
    }

    nextTurn(gameState);
    logTurnState(gameState, 'playCard-afterTurn');
    io.to(gameState.id).emit('gameStateUpdate', gameState);
  } else {
    reply('error', result.message);
  }
}

function handleDiscardCard(gameState, data, reply, options = {}) {
  if (gameState.gameOver) return; // the game has been won

  const { position, cardIndex } = data;

  const currentPlayer = gameState.playerOrder[gameState.currentPlayerIndex];
  console.log(`[discardCard] Attempt by ${position}, currentPlayer is ${currentPlayer}`);

  if (position !== currentPlayer) {
    console.log(`[discardCard] REJECTED - Not your turn. ${position} tried but it's ${currentPlayer}'s turn`);
    logTurnState(gameState, 'discardCard-rejected');
    reply('error', 'Not your turn');
    return;
  }

  const player = gameState.players[position];
  if (!player || cardIndex < 0 || cardIndex >= player.hand.length) {
    reply('error', 'Invalid card');
    return;
  }

  if (gameState.pendingSplitMove && gameState.pendingSplitMove.player === position) {
    undoPendingSplit(gameState);
    io.to(gameState.id).emit('gameStateUpdate', gameState);
  }

  if (!options.force && hasLegalPlay(gameState, position)) {
    console.log(`[discardCard] REJECTED - ${position} has a legal play available`);
    reply('error', 'You have a legal play available - you must play a card');
    return;
  }

  const card = player.hand.splice(cardIndex, 1)[0];
  console.log(`[discardCard] ${position} discarding ${card.value} of ${card.suit} (no legal plays available)`);
  player.discardPile.push(card);
  addMoveToLog(gameState, position, card, 'discarded', []);
  dealCards(gameState, position, 1);
  gameState.lastPlayedCard = null;

  gameState.pendingSplitMove = null;

  nextTurn(gameState);
  logTurnState(gameState, 'discardCard-afterTurn');
  io.to(gameState.id).emit('gameStateUpdate', gameState);
}

function processCardPlay(gameState, actingPlayer, card, moveData) {
  const cardValue = getCardValue(card);

  const marbleOwner = moveData.marbleOwner || actingPlayer;

  if (moveData.marbleId && !canControlMarble(gameState, actingPlayer, marbleOwner)) {
    return { success: false, message: 'Cannot move that marble' };
  }

  if (cardValue === 'face' || cardValue === 1) {
    if (moveData.action === 'enter') {
      return enterBoard(gameState, marbleOwner, moveData);
    } else {
      const spaces = cardValue === 'face' ? 10 : 1;
      return moveForward(gameState, marbleOwner, moveData, spaces);
    }
  }

  if (cardValue === 'joker') {
    return placeJoker(gameState, actingPlayer, marbleOwner, moveData);
  }

  if (cardValue === 7) {
    return move7(gameState, actingPlayer, moveData);
  }

  if (cardValue === 8) {
    return moveBackwards(gameState, marbleOwner, moveData, 8);
  }

  if (cardValue === 9) {
    return move9(gameState, actingPlayer, moveData);
  }

  return moveForward(gameState, marbleOwner, moveData, cardValue);
}

function enterBoard(gameState, player, moveData) {
  const { marbleId } = moveData;
  const marble = gameState.players[player].marbles[marbleId];

  if (marble.location !== 'start') {
    return { success: false, message: 'Marble not in start area' };
  }

  const entryPosition = gameState.board[player].trackEntry;

  const occupant = getMarbleOnTrack(gameState, entryPosition);
  if (occupant && occupant.player === player) {
    return { success: false, message: 'Cannot land on your own marble' };
  }

  // Check if landing on teammate is valid (their home entry must be available)
  const teammate = getTeammate(gameState, player);
  if (occupant && occupant.player === teammate && !canLandOnTeammate(gameState, teammate)) {
    return { success: false, message: 'Cannot land on teammate - their home entry is blocked by their own marble' };
  }

  gameState.board[player].start[marble.position].marble = null;

  marble.location = 'track';
  marble.position = entryPosition;

  if (occupant) {
    handleLanding(gameState, player, occupant.player, occupant.marbleId);
  }

  return { success: true };
}

function moveForward(gameState, player, moveData, spaces) {
  const { marbleId, enterHome } = moveData;
  const marble = gameState.players[player].marbles[marbleId];

  if (marble.location !== 'track' && marble.location !== 'home') {
    return { success: false, message: 'Marble not on track or in home' };
  }

  if (marble.location === 'home') {
    const currentHomePos = marble.position;
    const newHomePos = currentHomePos + spaces;

    if (newHomePos > 4) {
      return { success: false, message: 'Move exceeds home zone' };
    }

    if (isHomePathBlocked(gameState, player, currentHomePos, newHomePos)) {
      return { success: false, message: 'Path blocked by your own marble in home' };
    }

    if (isHomePositionOccupied(gameState, player, newHomePos)) {
      return { success: false, message: 'Home space occupied' };
    }

    gameState.board[player].home[currentHomePos].marble = null;
    marble.position = newHomePos;
    gameState.board[player].home[newHomePos].marble = player;
    return { success: true };
  }

  const homeEntry = gameState.board[player].homeEntry;
  const startPos = marble.position;

  const onHomeEntry = startPos === homeEntry;
  let crossesHome = false;
  let spacesToHomeEntry = 0;

  if (!onHomeEntry) {
    for (let i = 1; i <= spaces; i++) {
      if ((startPos + i) % 72 === homeEntry) {
        crossesHome = true;
        spacesToHomeEntry = i;
        break;
      }
    }
  }

  if (onHomeEntry || crossesHome) {
    const spacesIntoHome = onHomeEntry ? spaces : spaces - spacesToHomeEntry;

    const canEnterHome = spacesIntoHome > 0 && spacesIntoHome <= 5 &&
      !isHomePathBlockedFromStart(gameState, player, spacesIntoHome - 1) &&
      !isHomePositionOccupied(gameState, player, spacesIntoHome - 1);

    const trackDestination = (startPos + spaces) % 72;
    const canPassHome = !isPathBlockedIncludingHomeEntry(gameState, player, startPos, trackDestination, homeEntry) &&
      !(getMarbleOnTrack(gameState, trackDestination)?.player === player);

    if (enterHome === true) {
      if (!canEnterHome) {
        return { success: false, message: 'Cannot enter home' };
      }
      const homeIndex = spacesIntoHome - 1;
      marble.location = 'home';
      marble.position = homeIndex;
      gameState.board[player].home[homeIndex].marble = player;
      return { success: true };
    } else if (enterHome === false) {
      if (!canPassHome) {
        return { success: false, message: 'Cannot pass home' };
      }
      const occupant = getMarbleOnTrack(gameState, trackDestination);
      const teammate = getTeammate(gameState, player);
      if (occupant && occupant.player === teammate && !canLandOnTeammate(gameState, teammate)) {
        return { success: false, message: 'Cannot land on teammate - their home entry is blocked by their own marble' };
      }
      marble.position = trackDestination;
      if (occupant && occupant.player !== player) {
        handleLanding(gameState, player, occupant.player, occupant.marbleId);
      }
      return { success: true };
    }

    if (canEnterHome && !canPassHome) {
      const homeIndex = spacesIntoHome - 1;
      marble.location = 'home';
      marble.position = homeIndex;
      gameState.board[player].home[homeIndex].marble = player;
      return { success: true };
    } else if (!canEnterHome && canPassHome) {
      const occupant = getMarbleOnTrack(gameState, trackDestination);
      const teammate = getTeammate(gameState, player);
      if (occupant && occupant.player === teammate && !canLandOnTeammate(gameState, teammate)) {
        return { success: false, message: 'Cannot land on teammate - their home entry is blocked by their own marble' };
      }
      marble.position = trackDestination;
      if (occupant && occupant.player !== player) {
        handleLanding(gameState, player, occupant.player, occupant.marbleId);
      }
      return { success: true };
    } else if (canEnterHome && canPassHome) {
      const homeIndex = spacesIntoHome - 1;
      marble.location = 'home';
      marble.position = homeIndex;
      gameState.board[player].home[homeIndex].marble = player;
      return { success: true };
    } else {
      return { success: false, message: 'No valid move available' };
    }
  }

  const newPosition = (startPos + spaces) % 72;

  if (isPathBlocked(gameState, player, startPos, newPosition, 'forward')) {
    return { success: false, message: 'Path blocked by your own marble' };
  }

  const occupant = getMarbleOnTrack(gameState, newPosition);
  if (occupant && occupant.player === player) {
    return { success: false, message: 'Cannot land on your own marble' };
  }

  const teammate = getTeammate(gameState, player);
  if (occupant && occupant.player === teammate && !canLandOnTeammate(gameState, teammate)) {
    return { success: false, message: 'Cannot land on teammate - their home entry is blocked by their own marble' };
  }

  marble.position = newPosition;

  if (occupant) {
    handleLanding(gameState, player, occupant.player, occupant.marbleId);
  }

  return { success: true };
}

function moveBackwards(gameState, player, moveData, spaces) {
  const { marbleId } = moveData;
  const marble = gameState.players[player].marbles[marbleId];

  if (marble.location !== 'track') {
    return { success: false, message: 'Marble not on track' };
  }

  let newPosition = marble.position - spaces;
  if (newPosition < 0) newPosition += 72;

  if (isPathBlocked(gameState, player, marble.position, newPosition, 'backward')) {
    return { success: false, message: 'Path blocked by your own marble' };
  }

  const occupant = getMarbleOnTrack(gameState, newPosition);
  if (occupant && occupant.player === player) {
    return { success: false, message: 'Cannot land on your own marble' };
  }

  const teammate = getTeammate(gameState, player);
  if (occupant && occupant.player === teammate && !canLandOnTeammate(gameState, teammate)) {
    return { success: false, message: 'Cannot land on teammate - their home entry is blocked by their own marble' };
  }

  marble.position = newPosition;

  if (occupant) {
    handleLanding(gameState, player, occupant.player, occupant.marbleId);
  }

  return { success: true };
}

function move7(gameState, actingPlayer, moveData) {
  const { moves } = moveData;

  if (!moves || moves.length === 0) {
    return { success: false, message: 'No moves specified' };
  }

  let totalSpaces = 0;
  for (let move of moves) {
    totalSpaces += move.spaces;
  }

  if (totalSpaces !== 7) {
    return { success: false, message: 'Moves must total 7 spaces' };
  }

  const owners = moves.map(m => m.marbleOwner || actingPlayer);

  if (moves.length === 2) {
    const sameOwnerSameMarble = owners[0] === owners[1] && moves[0].marbleId === moves[1].marbleId;
    if (sameOwnerSameMarble) {
      return { success: false, message: 'Must use two different marbles when splitting' };
    }
  }

  for (let move of moves) {
    const owner = move.marbleOwner || actingPlayer;
    if (!canControlMarble(gameState, actingPlayer, owner)) {
      return { success: false, message: 'Cannot move that marble' };
    }
    const result = moveForward(gameState, owner, {
      marbleId: move.marbleId,
      enterHome: move.enterHome
    }, move.spaces);
    if (!result.success) {
      return result;
    }
  }

  return { success: true };
}

function move9(gameState, actingPlayer, moveData) {
  const { forward, backward } = moveData;

  if (!forward || !backward) {
    return { success: false, message: 'Must specify both forward and backward moves' };
  }

  if (forward.spaces + backward.spaces !== 9) {
    return { success: false, message: 'Moves must total 9 spaces' };
  }

  const forwardOwner = forward.marbleOwner || actingPlayer;
  const backwardOwner = backward.marbleOwner || actingPlayer;

  const sameOwnerSameMarble = forwardOwner === backwardOwner && forward.marbleId === backward.marbleId;
  if (sameOwnerSameMarble) {
    return { success: false, message: 'Must use two different marbles for 9' };
  }

  if (!canControlMarble(gameState, actingPlayer, forwardOwner)) {
    return { success: false, message: 'Cannot move that marble' };
  }
  if (!canControlMarble(gameState, actingPlayer, backwardOwner)) {
    return { success: false, message: 'Cannot move that marble' };
  }

  let result = moveForward(gameState, forwardOwner, {
    marbleId: forward.marbleId,
    enterHome: forward.enterHome
  }, forward.spaces);
  if (!result.success) return result;

  result = moveBackwards(gameState, backwardOwner, { marbleId: backward.marbleId }, backward.spaces);
  if (!result.success) return result;

  return { success: true };
}

function placeJoker(gameState, actingPlayer, marbleOwner, moveData) {
  const { sourceMarbleId, targetPlayer, targetMarbleId } = moveData;
  const sourceMarble = gameState.players[marbleOwner].marbles[sourceMarbleId];
  const targetMarble = gameState.players[targetPlayer].marbles[targetMarbleId];

  if (sourceMarble.location !== 'track' && sourceMarble.location !== 'start') {
    return { success: false, message: 'Source marble must be on track or in start' };
  }

  if (targetMarble.location !== 'track') {
    return { success: false, message: 'Target marble must be on track' };
  }

  if (marbleOwner === targetPlayer) {
    return { success: false, message: 'Cannot joker onto your own marble' };
  }

  const teammate = getTeammate(gameState, marbleOwner);
  if (targetPlayer === teammate && !canLandOnTeammate(gameState, teammate)) {
    return { success: false, message: 'Cannot land on teammate - their home entry is blocked by their own marble' };
  }

  if (sourceMarble.location === 'start') {
    gameState.board[marbleOwner].start[sourceMarble.position].marble = null;
  }

  const targetPosition = targetMarble.position;
  sourceMarble.location = 'track';
  sourceMarble.position = targetPosition;

  handleLanding(gameState, marbleOwner, targetPlayer, targetMarbleId);

  return { success: true };
}

function handleLanding(gameState, landingPlayer, targetPlayer, targetMarbleId) {
  // Use iterative approach with a queue to prevent stack overflow from chain reactions
  const queue = [{ landingPlayer, targetPlayer, targetMarbleId }];
  const processed = new Set();

  while (queue.length > 0) {
    const { landingPlayer: lp, targetPlayer: tp, targetMarbleId: tmId } = queue.shift();

    // Prevent infinite loops - skip if we already processed this marble
    const key = `${tp}-${tmId}`;
    if (processed.has(key)) continue;
    processed.add(key);

    const targetMarble = gameState.players[tp].marbles[tmId];
    const teammate = getTeammate(gameState, lp);

    if (tp === teammate) {
      // Send teammate to home entry
      const homeEntry = gameState.board[tp].homeEntry;

      // Check if there's already a marble at the home entry BEFORE moving
      const occupant = getMarbleOnTrack(gameState, homeEntry);

      targetMarble.position = homeEntry;
      gameState.currentMoveLandingEffects.push({ targetPlayer: tp, type: 'teammate' });

      // If there's an occupant at the home entry, queue chain reaction
      if (occupant && !processed.has(`${occupant.player}-${occupant.marbleId}`)) {
        queue.push({ landingPlayer: tp, targetPlayer: occupant.player, targetMarbleId: occupant.marbleId });
      }
    } else {
      // Send enemy back to start
      const startIndex = parseInt(tmId.replace('marble', ''));
      targetMarble.location = 'start';
      targetMarble.position = startIndex;
      gameState.board[tp].start[startIndex].marble = tp;
      gameState.currentMoveLandingEffects.push({ targetPlayer: tp, type: 'enemy' });
    }
  }
}

function checkWinCondition(gameState, player) {
  const teammate = getTeammate(gameState, player);
  return isPlayerFinished(gameState, player) && isPlayerFinished(gameState, teammate);
}

// Snapshots taken just before the first half of a 7 or 9 split, so an unfinished split can be undone
// (kept outside gameState so they aren't sent to every player)
const splitSnapshots = {};

function snapshotForSplit(gameState) {
  splitSnapshots[gameState.id] = JSON.parse(JSON.stringify({
    marbles: Object.fromEntries(gameState.playerOrder.map(p => [p, gameState.players[p].marbles])),
    board: gameState.board
  }));
}

// Put the board back the way it was before an unfinished split started. Returns true if anything was undone.
function undoPendingSplit(gameState) {
  const snap = splitSnapshots[gameState.id];
  delete splitSnapshots[gameState.id];
  if (!gameState.pendingSplitMove) return false;
  gameState.pendingSplitMove = null;
  if (!snap) return false;
  for (const p of Object.keys(snap.marbles)) {
    if (gameState.players[p]) gameState.players[p].marbles = snap.marbles[p];
  }
  gameState.board = snap.board;
  return true;
}

function nextTurn(gameState) {
  // A split still waiting for its second half when the turn moves on is undone
  undoPendingSplit(gameState);
  const previousIndex = gameState.currentPlayerIndex;
  const previousPlayer = gameState.playerOrder[previousIndex];
  gameState.currentPlayerIndex = (gameState.currentPlayerIndex + 1) % 4;
  const newPlayer = gameState.playerOrder[gameState.currentPlayerIndex];
  console.log(`[TURN] Turn changed: ${previousPlayer} (index ${previousIndex}) -> ${newPlayer} (index ${gameState.currentPlayerIndex})`);

  // Auto-skip disconnected players (discard a card for them and advance)
  skipDisconnectedPlayers(gameState);
}

function skipDisconnectedPlayers(gameState) {
  if (gameState.gameOver) return;
  // Skip up to 3 disconnected players in a row (avoid infinite loop if all disconnected)
  for (let i = 0; i < 3; i++) {
    const currentPlayer = gameState.playerOrder[gameState.currentPlayerIndex];
    const player = gameState.players[currentPlayer];
    if (!player || !player.disconnected) break;

    // Check if socket is actually gone (not just marked)
    const existingSocket = io.sockets.sockets.get(player.socketId);
    if (existingSocket) break; // Socket is alive, don't skip

    // Recently disconnected: wait out the grace period, then check again
    const disconnectedFor = Date.now() - (player.disconnectedAt || 0);
    if (disconnectedFor < TURN_DISCONNECT_GRACE_MS) {
      scheduleTurnSkipCheck(gameState, TURN_DISCONNECT_GRACE_MS - disconnectedFor);
      break;
    }

    console.log(`[TURN-SKIP] Auto-skipping disconnected player ${currentPlayer} (${player.name})`);

    // Auto-discard their first card
    if (player.hand.length > 0) {
      const card = player.hand.splice(0, 1)[0];
      player.discardPile.push(card);
      addMoveToLog(gameState, currentPlayer, card, 'discarded', []);
      dealCards(gameState, currentPlayer, 1);
    }

    undoPendingSplit(gameState);
    gameState.currentPlayerIndex = (gameState.currentPlayerIndex + 1) % 4;
    const nextPlayer = gameState.playerOrder[gameState.currentPlayerIndex];
    console.log(`[TURN-SKIP] Advanced to ${nextPlayer}`);
  }
}

// After a delay, skip the current player's turn if they are still disconnected.
function scheduleTurnSkipCheck(gameState, delayMs) {
  const tableId = gameState.id;
  if (turnSkipTimers[tableId]) clearTimeout(turnSkipTimers[tableId]);
  turnSkipTimers[tableId] = setTimeout(() => {
    delete turnSkipTimers[tableId];
    try {
      const current = tables[tableId];
      if (!current || current !== gameState || !current.gameStarted) return;
      const before = current.currentPlayerIndex;
      skipDisconnectedPlayers(current);
      if (current.currentPlayerIndex !== before) {
        io.to(tableId).emit('gameStateUpdate', current);
      }
      bots.kick(current);
    } catch (err) {
      logError('turn-skip-timer', err);
    }
  }, delayMs + 50);
}

function logTurnState(gameState, context) {
  const currentPlayer = gameState.playerOrder[gameState.currentPlayerIndex];
  const currentPlayerName = gameState.players[currentPlayer]?.name || 'Unknown';
  console.log(`[DEBUG ${context}] Current turn: ${currentPlayer} (${currentPlayerName}), index: ${gameState.currentPlayerIndex}, playerOrder: ${gameState.playerOrder.join(', ')}`);
}

// ============ PROCESS ERROR HANDLING ============
process.on('uncaughtException', (err) => {
  logError('uncaughtException', err);
});

process.on('unhandledRejection', (reason) => {
  logError('unhandledRejection', reason instanceof Error ? reason : new Error(String(reason)));
});

// Log when the process is about to exit so we can diagnose mystery crashes
process.on('exit', (code) => {
  const timestamp = new Date().toISOString();
  const msg = `[${timestamp}] [process:exit] Process exiting with code ${code}\n`;
  try { fs.appendFileSync(LOG_FILE, msg); } catch(e) {}
});

process.on('SIGTERM', () => {
  logError('process:SIGTERM', new Error('Received SIGTERM signal'));
  process.exit(0);
});

process.on('SIGINT', () => {
  logError('process:SIGINT', new Error('Received SIGINT signal'));
  process.exit(0);
});

// Heartbeat - log every 60s so we can see when the server was last alive
setInterval(() => {
  const timestamp = new Date().toISOString();
  const tableCount = Object.keys(tables).length;
  const msg = `[${timestamp}] [heartbeat] alive, ${tableCount} active table(s)\n`;
  fs.appendFile(LOG_FILE, msg, () => {}); // async, non-blocking
}, 60000);

const PORT = process.env.PORT || 3000;
http.listen(PORT, () => {
  console.log(`Server running on port ${PORT}`);
  console.log(`Open http://localhost:${PORT} in your browser`);
});
