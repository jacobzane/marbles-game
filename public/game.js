// The saved game password is sent on every (re)connect so the server knows this browser
const PASSWORD_KEY = 'gamePassword';
const NAME_KEY = 'marblesName';

// A random id this browser keeps, so reopening an invite link puts a player back in their own seat
const CLIENT_ID = localStorage.getItem('marblesClientId') || (() => {
    const id = (crypto.randomUUID ? crypto.randomUUID() : String(Math.random()).slice(2) + Date.now());
    localStorage.setItem('marblesClientId', id);
    return id;
})();

// Invite links look like https://the-site/#join=CODE&key=PASSWORD
// The part after # never reaches the server's logs. We save the password and tidy the address bar.
const inviteFromLink = (() => {
    const params = new URLSearchParams(location.hash.slice(1));
    const code = params.get('join');
    const key = params.get('key');
    if (key) localStorage.setItem(PASSWORD_KEY, key);
    if (code || key) history.replaceState(null, '', location.pathname + location.search);
    return code ? code.toUpperCase() : null;
})();

function escapeHtml(text) {
    return String(text).replace(/[&<>"']/g, ch => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[ch]));
}

const socket = io({
    auth: (cb) => cb({ password: localStorage.getItem(PASSWORD_KEY) || '' })
});

// The debug panel is only shown when the address ends in ?debug
if (new URLSearchParams(location.search).has('debug')) document.body.classList.add('debug-on');

// Keepalive ping every 5 minutes to prevent Render free tier from spinning down
setInterval(() => { fetch('/health').catch(() => {}); }, 5 * 60 * 1000);

let gameState = null;
let myPosition = null;
let myPlayerName = null;
let currentTableId = null;
let selectedCard = null;
let selectedMarbles = [];

// State for 7 and 9 card split moves
let splitMoveState = null;

// State for home choice on regular cards
let homeChoiceState = null;

// Disconnect/reconnect state
let isReconnecting = false;

// ---- Saved seat ----
// Phones reload pages and throw away background tabs. Remembering the table and seat
// lets the page rejoin the same seat automatically (the server allows this for the same name).
const SESSION_KEY = 'marblesSession';
const SESSION_MAX_AGE_MS = 6 * 60 * 60 * 1000;

function saveSession() {
    if (!currentTableId || !myPlayerName || !myPosition) return;
    localStorage.setItem(SESSION_KEY, JSON.stringify({
        tableId: currentTableId,
        name: myPlayerName,
        position: myPosition,
        savedAt: Date.now()
    }));
}

function clearSavedSession() {
    localStorage.removeItem(SESSION_KEY);
}

function restoreSession() {
    if (inviteFromLink) return false; // the invite link decides where to go
    try {
        const saved = JSON.parse(localStorage.getItem(SESSION_KEY));
        if (!saved || !saved.tableId || Date.now() - saved.savedAt > SESSION_MAX_AGE_MS) {
            clearSavedSession();
            return false;
        }
        // The 'connect' handler below re-joins whenever these are set
        currentTableId = saved.tableId;
        myPlayerName = saved.name;
        myPosition = saved.position;
        return true;
    } catch (err) {
        clearSavedSession();
        return false;
    }
}

const restoringSession = restoreSession();

function showDisconnectOverlay() {
    const overlay = document.getElementById('disconnectOverlay');
    if (overlay) overlay.classList.add('active');
}

function hideDisconnectOverlay() {
    const overlay = document.getElementById('disconnectOverlay');
    if (overlay) overlay.classList.remove('active');
}

socket.on('disconnect', () => {
    console.log('[SOCKET] Disconnected');
    showDisconnectOverlay();
});

socket.on('connect', () => {
    console.log('[SOCKET] Connected, socket id:', socket.id);

    // If we were in a game, re-join to map our new socket ID on the server
    if (currentTableId && myPlayerName && myPosition) {
        isReconnecting = true;
        console.log(`[RECONNECT] Re-joining ${currentTableId} as ${myPlayerName} (${myPosition})`);
        socket.emit('joinTable', {
            tableId: currentTableId,
            playerName: myPlayerName,
            position: myPosition,
            clientId: CLIENT_ID
        });
        // Overlay stays visible until joinSuccess or joinError
    } else {
        // Not in a game, just hide overlay
        hideDisconnectOverlay();
    }
});

// Animation state
let isAnimating = false;
let animationQueue = []; // Moves waiting their turn to be shown, oldest first
let dealing = null;           // the opening deal is playing: { remaining, myShown } (cards still in the deck, yours shown so far)
let reshuffleShowing = false; // a reshuffle is waiting or playing: the deck is drawn empty until it has
let currentAnimation = null; // The move being shown right now
let animationHidden = []; // Marbles drawn by the animation layer instead of the board
let pendingTurnGlow = false; // The turn changed while a move was still being shown
let animationSafetyTimer = null;
let dealState = null; // { index }: the new card in your hand that is still flying in from the deck
let turnGlowPlayerIndex = null; // Which player's turn glow to show (delayed for smooth animations)
let turnGlowTimeout = null; // Timeout for delayed turn glow updates
let moveCountMarble = null; // { owner, marbleId }: the marble whose move counts are showing
// Moving marbles, ripples and flying cards live here so redrawing the board never wipes them
const animLayer = document.createElementNS('http://www.w3.org/2000/svg', 'g');
animLayer.setAttribute('pointer-events', 'none');

// DOM Elements
const passwordScreen = document.getElementById('passwordScreen');
const tableLobbyScreen = document.getElementById('tableLobbyScreen');
const waitingScreen = document.getElementById('waitingScreen');
const lobbyScreen = document.getElementById('lobbyScreen');
const gameScreen = document.getElementById('gameScreen');
const winScreen = document.getElementById('winScreen');
const gamePasswordInput = document.getElementById('gamePassword');
const passwordSubmitBtn = document.getElementById('passwordSubmitBtn');
const passwordError = document.getElementById('passwordError');
const playerNameInput = document.getElementById('playerName');
const gameBoard = document.getElementById('gameBoard');
const playerHand = document.getElementById('playerHand');
const discardBtn = document.getElementById('discardBtn');

// Table lobby elements
const createTableBtn = document.getElementById('createTableBtn');
const refreshTablesBtn = document.getElementById('refreshTablesBtn');
const tableListEl = document.getElementById('tableList');
const tableLobbyError = document.getElementById('tableLobbyError');

// Lobby elements
const lobbyControls = document.getElementById('lobbyControls');
const lobbyWaiting = document.getElementById('lobbyWaiting');
const startPlayerButtons = document.querySelectorAll('.start-player-btn');
const randomizeStartBtn = document.getElementById('randomizeStartBtn');
const beginGameBtn = document.getElementById('beginGameBtn');
let selectedStartingPlayer = null;

// Moves log elements
const movesLogToggle = document.getElementById('movesLogToggle');
const movesLogPanel = document.getElementById('movesLogPanel');

// Toggle moves log panel
if (movesLogToggle && movesLogPanel) {
    movesLogToggle.addEventListener('click', () => {
        movesLogPanel.classList.toggle('visible');
    });
}

// Debug panel elements
const debugPanelToggle = document.getElementById('debugPanelToggle');
const debugPanelContent = document.getElementById('debugPanelContent');

// Toggle debug panel
if (debugPanelToggle && debugPanelContent) {
    debugPanelToggle.addEventListener('click', () => {
        debugPanelContent.classList.toggle('visible');
    });
}

// ============ MENU ============
// One button at the top left: rules, sounds, inviting someone, and leaving or ending the game.
// Anything that ends or leaves a game needs a second tap, so it can't happen by accident.
const menuToggle = document.getElementById('menuToggle');
const menuPanel = document.getElementById('menuPanel');
const rulesPanelContent = document.getElementById('rulesPanelContent');
let menuConfirmTimer = null;

function closeMenu() {
    menuPanel.classList.remove('visible');
    rulesPanelContent.classList.remove('visible');
    menuToggle.setAttribute('aria-expanded', 'false');
    resetMenuConfirm();
}

function openMenu() {
    renderMenu();
    rulesPanelContent.classList.remove('visible');
    menuPanel.classList.add('visible');
    menuToggle.setAttribute('aria-expanded', 'true');
}

function renderMenu() {
    const started = !!(gameState && gameState.gameStarted && !gameState.gameOver);
    const isHost = myPosition === 'Seat1';
    const muted = window.Sound && window.Sound.isMuted();
    document.getElementById('menuSound').textContent = muted ? '🔇 Sounds: off (tap to turn on)' : '🔊 Sounds: on (tap to turn off)';
    // Hearing voice chat without joining it (it is always heard once you join with your microphone)
    const hearBtn = document.getElementById('menuHearVoice');
    const vc = window.voiceChat;
    hearBtn.hidden = !vc || vc.state.active;
    if (vc) hearBtn.textContent = vc.hearsVoice() ? '🎧 Hear voice chat: on (tap to turn off)' : '🔕 Hear voice chat: off (tap to turn on)';
    // A friend can join mid-game in a computer player's seat, or the seat of someone who left
    const openSeat = !!(gameState && Object.values(gameState.players).some(p => p.isBot || p.disconnected));
    document.getElementById('menuInvite').hidden = !(started && openSeat);
    document.getElementById('menuHandOver').hidden = !(started && !isHost);
    document.getElementById('menuRestart').hidden = !(started && isHost);
    document.getElementById('menuEnd').hidden = !(started && isHost);
}

function resetMenuConfirm() {
    clearTimeout(menuConfirmTimer);
    menuPanel.querySelectorAll('.menu-item.confirming').forEach(btn => {
        btn.classList.remove('confirming');
        btn.textContent = btn.dataset.label;
    });
}

// First tap asks "Tap again to …"; the second tap (within 4 seconds) does it
function confirmThen(btn, action) {
    if (btn.classList.contains('confirming')) {
        closeMenu();
        action();
        return;
    }
    resetMenuConfirm();
    btn.dataset.label = btn.textContent;
    btn.textContent = btn.dataset.confirm;
    btn.classList.add('confirming');
    menuConfirmTimer = setTimeout(resetMenuConfirm, 4000);
}

menuToggle.addEventListener('click', () => {
    const open = menuPanel.classList.contains('visible') || rulesPanelContent.classList.contains('visible');
    if (open) closeMenu(); else openMenu();
});
document.getElementById('menuRules').addEventListener('click', () => {
    menuPanel.classList.remove('visible');
    rulesPanelContent.classList.add('visible');
});
document.getElementById('rulesBack').addEventListener('click', openMenu);
document.getElementById('menuSound').addEventListener('click', () => {
    if (!window.Sound) return;
    window.Sound.setMuted(!window.Sound.isMuted());
    if (!window.Sound.isMuted()) window.Sound.play('select');
    renderMenu();
});
document.getElementById('menuHearVoice').addEventListener('click', () => {
    if (!window.voiceChat) return;
    window.voiceChat.setHearVoice(!window.voiceChat.hearsVoice());
    renderMenu();
});
document.getElementById('menuInvite').addEventListener('click', () => {
    closeMenu();
    shareInvite();
});
document.getElementById('menuHandOver').addEventListener('click', (e) => {
    confirmThen(e.currentTarget, () => socket.emit('handOverToBot'));
});
document.getElementById('menuRestart').addEventListener('click', (e) => {
    confirmThen(e.currentTarget, () => socket.emit('hostRestartGame'));
});
document.getElementById('menuEnd').addEventListener('click', (e) => {
    confirmThen(e.currentTarget, () => socket.emit('hostCloseTable'));
});
// Tapping anywhere else closes it
document.addEventListener('click', (e) => {
    if (!e.target.closest('#rulesPanel')) closeMenu();
}, true);

// Password submission
let pendingPassword = null;
passwordSubmitBtn.addEventListener('click', () => {
    const password = gamePasswordInput.value.trim();
    if (!password) {
        passwordError.textContent = 'Please enter a password';
        return;
    }
    pendingPassword = password;
    socket.emit('checkPassword', { password });
});

gamePasswordInput.addEventListener('keypress', (e) => {
    if (e.key === 'Enter') {
        passwordSubmitBtn.click();
    }
});

// Socket event listeners
socket.on('passwordCorrect', () => {
    if (pendingPassword) localStorage.setItem(PASSWORD_KEY, pendingPassword);
    pendingPassword = null;
    localStorage.removeItem('gameAuthenticated'); // flag used by older versions
    if (currentTableId && myPlayerName && myPosition) {
        isReconnecting = true;
        showDisconnectOverlay();
        socket.emit('joinTable', { tableId: currentTableId, playerName: myPlayerName, position: myPosition, clientId: CLIENT_ID });
        return;
    }
    if (inviteFromLink) {
        showInviteScreen();
        return;
    }
    showLobby();
});

// The server didn't accept this browser's saved password (missing, or the password was changed)
socket.on('authRequired', () => {
    localStorage.removeItem(PASSWORD_KEY);
    localStorage.removeItem('gameAuthenticated');
    isReconnecting = false;
    hideDisconnectOverlay();
    showScreen('passwordScreen');
    passwordError.textContent = currentTableId ? 'Enter the password to rejoin your game' : '';
});

socket.on('passwordIncorrect', () => {
    passwordError.textContent = 'Incorrect password';
    gamePasswordInput.value = '';
});

socket.on('joinSuccess', (data) => {
    myPosition = data.position;
    gameState = data.gameState;
    currentTableId = data.gameState.id;
    myPlayerName = gameState.players[data.position].name;
    saveSession();

    // Clear reconnection state
    if (isReconnecting) {
        console.log(`[RECONNECT] Successfully rejoined ${currentTableId} as ${myPlayerName} (${myPosition})`);
        isReconnecting = false;
        // Reset client state that could be stale from before disconnect
        resetAnimations();
        splitMoveState = null;
        homeChoiceState = null;
        selectedCard = null;
        selectedMarbles = [];
    }
    hideDisconnectOverlay();

    // Handle reconnection to different game states
    if (gameState.gameStarted) {
        // Reconnecting to an active game
        turnGlowPlayerIndex = gameState.currentPlayerIndex;
        lastAnnouncedMove = latestMoveStamp();
        lastMoveText = gameState.movesLog && gameState.movesLog[0] ? describeMove(gameState.movesLog[0]) : '';
        showScreen('gameScreen');
        renderGame();
        updateTurnGlow();
        if (gameState.gameOver) {
            showWinScreen(gameState.gameOver, 0); // came back after the game was won
        } else {
            onTurnShown();
        }
    } else if (Object.keys(gameState.players).length === 4) {
        // All 4 players, show lobby
        showScreen('lobbyScreen');
        updateLobbyDisplay();
    } else {
        showScreen('waitingScreen');
        updateWaitingRoom();
    }
});

socket.on('joinError', (message) => {
    console.log(`[JOIN ERROR] ${message}, isReconnecting: ${isReconnecting}`);

    if (isReconnecting) {
        // Auto-rejoin failed (server probably restarted and lost state)
        console.log('[RECONNECT] Failed to rejoin - clearing stale session');
        isReconnecting = false;
        clearSavedSession();
        currentTableId = null;
        myPosition = null;
        myPlayerName = null;
        gameState = null;
        splitMoveState = null;
        homeChoiceState = null;
        selectedCard = null;
        resetAnimations();
        hideDisconnectOverlay();
        showLobby();
        showNotification('That game has ended (the server may have restarted). Start a new one or ask for a new invite.', 'error');
    } else {
        const active = document.querySelector('.screen.active');
        const errorEl = active && active.id === 'inviteScreen' ? document.getElementById('inviteError') : tableLobbyError;
        if (errorEl) errorEl.textContent = message;
        inviteJoinBtn.disabled = false;
    }
});

socket.on('lobbyReady', (state) => {
    if (!document.getElementById('lobbyScreen').classList.contains('active')) sfx('join');
    gameState = state;
    selectedStartingPlayer = null;
    updateStartingPlayerDisplay(null);
    showScreen('lobbyScreen');
    updateLobbyDisplay();
});

socket.on('waitingRoomUpdate', (state) => {
    const before = gameState ? Object.keys(gameState.players).length : 0;
    gameState = state;
    if (Object.keys(state.players).length > before && before > 0) sfx('join');
    refreshPreGameScreen();
});

socket.on('startingPlayerSelected', (data) => {
    const { startingPlayer } = data;
    selectedStartingPlayer = startingPlayer;
    updateStartingPlayerDisplay(startingPlayer);
});

socket.on('gameStarted', (state) => {
    gameState = state;
    // Clear all local state on game start
    splitMoveState = null;
    homeChoiceState = null;
    selectedCard = null;
    selectedMarbles = [];
    selectedStartingPlayer = null;
    turnGlowPlayerIndex = state.currentPlayerIndex; // Initialize turn glow immediately on game start
    resetAnimations();
    noMovesThisTurn = false;
    lastAnnouncedTurn = null;
    lastAnnouncedMove = 0;
    // The cards are dealt one at a time first; "Your turn!" comes once they're all out
    const cardsDealt = state.playerOrder.reduce((n, seat) => n + (state.players[seat] ? state.players[seat].hand.length : 0), 0);
    dealing = { remaining: cardsDealt, myShown: 0 };
    pendingTurnGlow = true;
    animationQueue.push({ changes: [], ghosts: {}, deal: true });
    showScreen('gameScreen');
    renderGame();
    updateTurnGlow(); // Update the bottom screen glow
    runNextAnimation();
});

socket.on('gameStateUpdate', (state) => {
    const previousIndex = gameState ? gameState.currentPlayerIndex : null;
    const previousPlayer = gameState ? gameState.playerOrder[gameState.currentPlayerIndex] : null;

    // Capture the latest move timestamp to detect new entries (length-based check breaks when log is capped at 20)
    const oldLatestTimestamp = gameState && gameState.movesLog && gameState.movesLog.length > 0 ? gameState.movesLog[0].timestamp : 0;
    const oldPendingSplit = gameState ? gameState.pendingSplitMove : null;
    const hadGame = !!(gameState && gameState.gameStarted);
    const oldReshuffleId = gameState && gameState.reshuffle ? gameState.reshuffle.id : null;
    const oldHand = gameState && myPosition && gameState.players[myPosition] ? gameState.players[myPosition].hand.slice() : null;
    const oldHandRects = Array.from(playerHand.children).map(el => el.getBoundingClientRect());

    // Capture old marble positions before updating state
    const oldPositions = captureMarblePositions();

    gameState = state;
    if (!gameState.gameStarted) {
        refreshPreGameScreen();
        return;
    }
    const currentPlayer = gameState.playerOrder[gameState.currentPlayerIndex];
    const isMyTurn = currentPlayer === myPosition;

    console.log(`[CLIENT gameStateUpdate] Turn: ${currentPlayer} (index ${gameState.currentPlayerIndex}), myPosition: ${myPosition}, isMyTurn: ${isMyTurn}`);

    if (previousPlayer !== currentPlayer) {
        console.log(`[CLIENT] Turn changed: ${previousPlayer} (index ${previousIndex}) -> ${currentPlayer} (index ${gameState.currentPlayerIndex})`);
    }

    // If turn changed, clear all local state
    if (previousPlayer !== currentPlayer) {
        splitMoveState = null;
        homeChoiceState = null;
        selectedCard = null;
        selectedMarbles = [];
        const instructionEl = document.getElementById('cardInstruction');
        if (instructionEl) {
            instructionEl.textContent = '';
        }
    }

    // Detect marble position changes for animation
    const newPositions = captureMarblePositions();
    const changes = detectMarbleChanges(oldPositions, newPositions);

    // Show the new turn after a short pause (1.5s), and never before the move has finished playing out
    if (turnGlowTimeout) {
        clearTimeout(turnGlowTimeout);
    }
    pendingTurnGlow = false;
    turnGlowTimeout = setTimeout(() => {
        turnGlowTimeout = null;
        if (isAnimating) {
            pendingTurnGlow = true; // shown as soon as the animation ends
            return;
        }
        showTurnNow();
    }, 1500);

    announceMove();
    if (previousPlayer !== currentPlayer) noMovesThisTurn = false;

    // What just happened: a new move-log entry, or the first half of a 7 or 9
    const newLatestTimestamp = gameState.movesLog && gameState.movesLog.length > 0 ? gameState.movesLog[0].timestamp : 0;
    const latestMove = newLatestTimestamp > oldLatestTimestamp ? gameState.movesLog[0] : null;
    const latestSeat = latestMove ? gameState.playerOrder.find(seat =>
        gameState.players[seat] && gameState.players[seat].name === latestMove.player) : null;
    const splitStarted = !oldPendingSplit && gameState.pendingSplitMove ? gameState.pendingSplitMove : null;
    const isJokerPlay = !!(latestMove && latestMove.action === 'played' && !oldPendingSplit && /joker/i.test(latestMove.card));

    // Which of your cards left your hand (for the new-card animation)
    let playedIndex = -1;
    const newHand = myPosition && gameState.players[myPosition] ? gameState.players[myPosition].hand : null;
    if (latestMove && latestSeat === myPosition && oldHand && newHand && oldHand.length === newHand.length && oldHand.length > 0) {
        playedIndex = oldHand.length - 1;
        for (let i = 0; i < newHand.length - 1; i++) {
            if (oldHand[i].value !== newHand[i].value || oldHand[i].suit !== newHand[i].suit) { playedIndex = i; break; }
        }
    }

    // The card that was just played: it is shown first, then the marble moves
    let playedCard = null;
    if (splitStarted) {
        const card = gameState.players[splitStarted.player] && gameState.players[splitStarted.player].hand[splitStarted.cardIndex];
        if (card) playedCard = { seat: splitStarted.player, label: cardLabel(card), fromRect: splitStarted.player === myPosition ? oldHandRects[splitStarted.cardIndex] : null };
    } else if (latestMove && latestSeat && latestMove.action === 'played' && !oldPendingSplit) {
        playedCard = { seat: latestSeat, label: latestMove.card, fromRect: latestSeat === myPosition ? oldHandRects[playedIndex] : null };
    }

    if (changes.length > 0) {
        // Moving marbles are drawn by the animation layer until they land
        queueAnimation(changes, isJokerPlay, playedCard);
    }
    // Someone needed a card and the deck was empty: the played cards were shuffled into a new deck
    if (hadGame && gameState.reshuffle && gameState.reshuffle.id !== oldReshuffleId) {
        queueReshuffle(gameState.reshuffle, changes.length === 0);
    }
    renderGame();
    if (playedCard && changes.length === 0) showPlayedCard(playedCard.seat, playedCard.label, playedCard.fromRect);

    if (latestMove && latestMove.action === 'discarded' && latestSeat) {
        // Thrown away: it tumbles face up to the same spot a played card goes
        showPlayedCard(latestSeat, latestMove.card, latestSeat === myPosition ? oldHandRects[playedIndex] : null, true);
    }

    // Your replacement card comes from the deck after a moment
    if (playedIndex >= 0) {
        animateNewCard(playedIndex, oldHandRects);
    }
});

// Show whose turn it is now (glow, "Your turn!" banner)
function showTurnNow() {
    if (!gameState || !gameState.gameStarted) return;
    turnGlowPlayerIndex = gameState.currentPlayerIndex;
    renderBoard();
    updateTurnGlow();
    onTurnShown();
}

socket.on('partialMoveSuccess', (data) => {
    const { remainingSpaces, cardType, playerFinished } = data;
    
    splitMoveState = {
        ...splitMoveState,
        awaitingDestination: false,
        awaitingSecondMarble: true,
        remainingSpaces: remainingSpaces,
        playerFinished: playerFinished
    };
    
    const direction = cardType === 7 ? 'forward' : 'BACKWARD';
    document.getElementById('cardInstruction').textContent =
        `${cardType}: Now tap a DIFFERENT marble to move it ${remainingSpaces} ${direction}. (Tap the card again to undo.)`;

    renderGame();

    checkSplitCanFinish();
});

// If nothing can finish a split, put the first part back instead of leaving the player stuck.
// Waits for the first marble's animation, since nothing counts as tappable while marbles move.
function checkSplitCanFinish() {
    if (!splitMoveState || !splitMoveState.awaitingSecondMarble || !gameState) return;
    if (isAnimating) {
        setTimeout(checkSplitCanFinish, 200);
        return;
    }
    const canFinish = gameState.playerOrder.some(owner =>
        Object.keys(gameState.players[owner].marbles).some(id => safeHasLegalMove(owner, id)));
    if (!canFinish) {
        undoSplitMove("That move can't be finished, so it was undone. Try another move.");
    }
}

let splitUndoMessage = null;
function undoSplitMove(message) {
    splitUndoMessage = message || 'Move undone';
    socket.emit('cancelSplitMove');
}

socket.on('splitMoveCancelled', () => {
    cancelSelection();
    showNotification(splitUndoMessage || 'Move undone', 'info', 3000);
    splitUndoMessage = null;
});

socket.on('splitMoveComplete', () => {
    // Split move completed with full spaces (e.g., 7 card with 7 spaces)
    splitMoveState = null;
    selectedCard = null;
    const instructionEl = document.getElementById('cardInstruction');
    if (instructionEl) {
        instructionEl.textContent = '';
    }
});

socket.on('gameWon', (data) => {
    // Delay win screen so players can see the final move animation
    showWinScreen(data, 3000);
});

function showWinScreen(data, delayMs) {
    const seats = data.seats || [];
    const iWon = seats.includes(myPosition);
    setTimeout(() => {
        document.getElementById('winTitle').textContent = iWon ? 'You won! 🎉' : 'Good game!';
        const winnerEl = document.getElementById('winnerText');
        if (seats.length === 2) {
            winnerEl.innerHTML = seats.map(seat =>
                `<span style="color:${getPlayerColor(seat)}">${escapeHtml(playerName(seat))}</span>`
            ).join(' and ') + ' win!';
        } else {
            winnerEl.textContent = `${data.winner} win!`;
        }
        showScreen('winScreen');
        sfx(iWon ? 'win' : 'lose');
        if (iWon && navigator.vibrate) navigator.vibrate([100, 60, 100, 60, 250]);
        startConfetti(seats.length ? seats.map(getPlayerColor) : null, iWon ? 260 : 120);

        // Show host controls for Seat1, waiting message for others
        const hostControls = document.getElementById('hostWinControls');
        const nonHostMessage = document.getElementById('nonHostWinMessage');
        if (myPosition === 'Seat1') {
            if (hostControls) hostControls.style.display = 'flex';
            if (nonHostMessage) nonHostMessage.style.display = 'none';
        } else {
            if (hostControls) hostControls.style.display = 'none';
            if (nonHostMessage) nonHostMessage.style.display = 'block';
            const hostName = playerName('Seat1');
            document.getElementById('nonHostWinText').textContent =
                `Waiting for ${hostName || 'the host'} to start a new game…`;
        }
    }, delayMs);
}

// Confetti for the win screen, in the winning team's colors
let confettiFrame = null;
function startConfetti(colors, count) {
    const canvas = document.getElementById('confettiCanvas');
    if (!canvas || window.matchMedia('(prefers-reduced-motion: reduce)').matches) return;
    if (confettiFrame) cancelAnimationFrame(confettiFrame);
    const ctx = canvas.getContext('2d');
    const dpr = window.devicePixelRatio || 1;
    const w = canvas.clientWidth, h = canvas.clientHeight;
    canvas.width = w * dpr; canvas.height = h * dpr;
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    const palette = (colors || []).concat(['#ffd700', '#ffffff']);
    const bits = Array.from({ length: count }, () => ({
        x: Math.random() * w,
        y: -20 - Math.random() * h * 0.8,
        vx: (Math.random() - 0.5) * 1.5,
        vy: 1.5 + Math.random() * 2.5,
        size: 6 + Math.random() * 6,
        spin: Math.random() * Math.PI,
        spinSpeed: (Math.random() - 0.5) * 0.25,
        color: palette[Math.floor(Math.random() * palette.length)],
        round: Math.random() < 0.3
    }));
    const started = performance.now();
    const tick = (now) => {
        const age = now - started;
        ctx.clearRect(0, 0, w, h);
        let alive = 0;
        for (const b of bits) {
            b.x += b.vx + Math.sin((now / 400) + b.spin) * 0.6;
            b.y += b.vy;
            b.spin += b.spinSpeed;
            if (b.y > h + 20) {
                if (age < 4000) { b.y = -20; b.x = Math.random() * w; } else continue;
            }
            alive++;
            ctx.save();
            ctx.translate(b.x, b.y);
            ctx.rotate(b.spin);
            ctx.fillStyle = b.color;
            if (b.round) {
                ctx.beginPath(); ctx.arc(0, 0, b.size / 2, 0, Math.PI * 2); ctx.fill();
            } else {
                ctx.fillRect(-b.size / 2, -b.size / 4, b.size, b.size / 2);
            }
            ctx.restore();
        }
        confettiFrame = alive && document.getElementById('winScreen').classList.contains('active')
            ? requestAnimationFrame(tick) : null;
        if (!confettiFrame) ctx.clearRect(0, 0, w, h);
    };
    confettiFrame = requestAnimationFrame(tick);
}

socket.on('error', (message) => {
    showToast(message);
    const heldCard = selectedCard !== null && gameState && myPosition ? gameState.players[myPosition].hand[selectedCard] : null;
    if (heldCard && getCardValue(heldCard) === 'joker') selectedMarbles = [];
    if (splitMoveState && splitMoveState.awaitingSecondMarble) {
        const el = document.getElementById('cardInstruction');
        if (el) el.textContent = `That marble can't do it. Tap a different marble, or tap the card again to undo.`;
    }
    // Don't clear split state on error - let user try again
    renderGame();
});

socket.on('playerDisconnected', (data) => {
    const { position, playerName } = data;
    showNotification(`${playerName} lost connection. Waiting for them to come back…`, 'warning');
});

socket.on('playerReconnected', (data) => {
    const { position, playerName } = data;
    if (position === myPosition) return;
    if (data.replaced) showNotification(`${playerName} joined and is playing for ${data.replaced}.`, 'success');
    else showNotification(`${playerName} is back!`, 'success');
});

// You left a game and a computer player took your seat
socket.on('handedOver', (data) => {
    clearSavedSession();
    resetAnimations();
    currentTableId = null;
    myPosition = null;
    gameState = null;
    splitMoveState = null;
    homeChoiceState = null;
    selectedCard = null;
    showLobby();
    showNotification(`${data.botName} is playing your seat now. Thanks for playing!`, 'info', 5000);
});

socket.on('playerHandedOver', (data) => {
    showNotification(`${data.playerName} had to go. ${data.botName} is playing for them.`, 'info', 5000);
});

socket.on('seatSwapped', (data) => {
    showNotification(`${data.by} switched seats with you.`, 'info', 4000);
});

socket.on('playerRemoved', (data) => {
    const { position, playerName } = data;
    showNotification(`${playerName} didn't come back, so their seat is open again.`, 'warning');
});

// ============ TABLE LOBBY EVENTS ============

socket.on('tableListUpdated', () => {
    // Re-fetch the table list
    socket.emit('getTables');
});

socket.on('tableClosed', () => {
    showNotification('The host closed the table.', 'warning');
    clearSavedSession();
    currentTableId = null;
    myPosition = null;
    gameState = null;
    showLobby();
});

socket.on('gameRestarted', (state) => {
    gameState = state;
    splitMoveState = null;
    homeChoiceState = null;
    selectedCard = null;
    selectedMarbles = [];
    selectedStartingPlayer = null;
    showScreen('lobbyScreen');
    updateLobbyDisplay();
});

// ============ TABLE LOBBY UI ============

function renderTableList(tables) {
    if (!tableListEl) return;

    if (tables.length === 0) {
        tableListEl.innerHTML = '<div class="table-list-empty">No tables available. Create one!</div>';
        return;
    }

    tableListEl.innerHTML = tables.map(table => {
        const seatInfo = ['Seat1', 'Seat2', 'Seat3', 'Seat4'].map(seat => {
            const name = table.seats[seat];
            const disconnected = table.disconnectedSeats && table.disconnectedSeats[seat];
            if (disconnected) {
                return `<span class="table-seat open">Open seat</span>`;
            }
            return `<span class="table-seat ${name ? 'taken' : 'open'}">${name ? escapeHtml(name) : 'Open seat'}</span>`;
        }).join('');

        const statusText = table.gameStarted ? 'Playing' : `${table.playerCount} of 4 here`;
        const statusClass = table.gameStarted ? 'status-ingame' : 'status-waiting';

        // Allow joining if there's an open/disconnected seat (even mid-game)
        const canJoin = table.hasOpenSeat && !(table.playerCount >= 4 && !Object.values(table.disconnectedSeats || {}).some(d => d));
        const btnDisabled = !canJoin;
        let btnText = 'Join';
        if (table.gameStarted && canJoin) btnText = 'Join Game';
        else if (!canJoin && table.gameStarted) btnText = 'In Progress';
        else if (!canJoin) btnText = 'Full';

        return `
            <div class="table-card" data-table-id="${escapeHtml(table.id)}" data-invite-code="${escapeHtml(table.inviteCode || '')}">
                <div class="table-card-header">
                    <span class="table-id">${escapeHtml(table.hostName)}'s game</span>
                    <span class="table-status ${statusClass}">${statusText}</span>
                </div>
                <div class="table-card-seats">${seatInfo}</div>
                <button class="btn btn-primary table-join-btn" ${btnDisabled ? 'disabled' : ''}>
                    ${btnText}
                </button>
            </div>
        `;
    }).join('');

    // Attach join button listeners
    tableListEl.querySelectorAll('.table-join-btn:not([disabled])').forEach(btn => {
        btn.addEventListener('click', () => {
            const tableCard = btn.closest('.table-card');
            const name = playerNameInput.value.trim();

            if (!name) {
                if (tableLobbyError) tableLobbyError.textContent = 'Type your name first';
                playerNameInput.focus();
                return;
            }

            localStorage.setItem(NAME_KEY, name);
            myPlayerName = name;
            socket.emit('joinByInvite', { code: tableCard.dataset.inviteCode, playerName: name, clientId: CLIENT_ID });
        });
    });
}

socket.on('tableList', (tables) => {
    renderTableList(tables);
});

// Create table button
if (createTableBtn) {
    createTableBtn.addEventListener('click', () => {
        const name = playerNameInput.value.trim();
        if (!name) {
            if (tableLobbyError) tableLobbyError.textContent = 'Type your name first';
            playerNameInput.focus();
            return;
        }
        localStorage.setItem(NAME_KEY, name);
        myPlayerName = name;
        socket.emit('createTable', { playerName: name, clientId: CLIENT_ID });
    });
}

// Refresh tables button
if (refreshTablesBtn) {
    refreshTablesBtn.addEventListener('click', () => {
        socket.emit('getTables');
    });
}

// Leave table button (from waiting room)
const leaveTableBtn = document.getElementById('leaveTableBtn');
if (leaveTableBtn) {
    leaveTableBtn.addEventListener('click', () => {
        socket.emit('leaveTable');
        clearSavedSession();
        currentTableId = null;
        myPosition = null;
        gameState = null;
        showLobby();
    });
}

// ============ WIN SCREEN HOST CONTROLS ============

const restartGameBtn = document.getElementById('restartGameBtn');
const closeTableBtn = document.getElementById('closeTableBtn');

if (restartGameBtn) {
    restartGameBtn.addEventListener('click', () => {
        socket.emit('hostRestartGame');
    });
}

if (closeTableBtn) {
    closeTableBtn.addEventListener('click', () => {
        socket.emit('hostCloseTable');
        clearSavedSession();
        currentTableId = null;
        myPosition = null;
        gameState = null;
        showLobby();
    });
}

// Discard button
discardBtn.addEventListener('click', () => {
    // Block interactions during animations
    if (isAnimating) return;

    if (selectedCard !== null) {
        socket.emit('discardCard', { position: myPosition, cardIndex: selectedCard });
        selectedCard = null;
        splitMoveState = null;
        homeChoiceState = null;

        const instructionEl = document.getElementById('cardInstruction');
        if (instructionEl) {
            instructionEl.textContent = '';
        }
    }
});

// Lobby: Starting player selection buttons
startPlayerButtons.forEach(btn => {
    btn.addEventListener('click', () => {
        const position = btn.dataset.position;
        selectStartingPlayer(position);
    });
});

// Lobby: Randomize button
randomizeStartBtn.addEventListener('click', () => {
    const positions = ['Seat1', 'Seat2', 'Seat3', 'Seat4'];
    const randomPosition = positions[Math.floor(Math.random() * positions.length)];
    selectStartingPlayer(randomPosition);
});

// Lobby: Begin game button
beginGameBtn.addEventListener('click', () => {
    let startingPlayer = selectedStartingPlayer;
    if (!startingPlayer) {
        const seats = ['Seat1', 'Seat2', 'Seat3', 'Seat4'];
        startingPlayer = seats[Math.floor(Math.random() * seats.length)];
    }
    beginGameBtn.disabled = true;
    setTimeout(() => { beginGameBtn.disabled = false; }, 3000);
    socket.emit('startGame', { startingPlayer });
});

// The "start or join a game" screen, with the remembered name filled in
function showLobby() {
    if (!playerNameInput.value) playerNameInput.value = localStorage.getItem(NAME_KEY) || '';
    if (tableLobbyError) tableLobbyError.textContent = '';
    showScreen('tableLobbyScreen');
    socket.emit('getTables');
}

// ---- Invite links ----
const inviteJoinBtn = document.getElementById('inviteJoinBtn');
const inviteNameInput = document.getElementById('inviteName');

function showInviteScreen() {
    if (!inviteNameInput.value) inviteNameInput.value = localStorage.getItem(NAME_KEY) || '';
    document.getElementById('inviteError').textContent = '';
    inviteJoinBtn.disabled = false;
    showScreen('inviteScreen');
    socket.emit('inviteInfo', { code: inviteFromLink });
}

socket.on('inviteInfo', (info) => {
    const headline = document.getElementById('inviteHeadline');
    if (!info.found) {
        headline.textContent = 'That game has ended or the link is old. Ask your friend for a new link.';
        inviteJoinBtn.textContent = 'See open games';
        inviteJoinBtn.dataset.mode = 'lobby';
        return;
    }
    inviteJoinBtn.textContent = 'Join the game';
    inviteJoinBtn.dataset.mode = 'join';
    const others = info.playerNames.filter(n => n !== info.hostName);
    let text = `${info.hostName} invited you to play!`;
    if (others.length > 0) text += ` ${others.join(' and ')} ${others.length === 1 ? 'is' : 'are'} already in.`;
    headline.textContent = text;
});

inviteJoinBtn.addEventListener('click', () => {
    if (inviteJoinBtn.dataset.mode === 'lobby') {
        showLobby();
        return;
    }
    const name = inviteNameInput.value.trim();
    const errorEl = document.getElementById('inviteError');
    if (!name) {
        errorEl.textContent = 'Type your name first';
        inviteNameInput.focus();
        return;
    }
    errorEl.textContent = '';
    localStorage.setItem(NAME_KEY, name);
    myPlayerName = name;
    inviteJoinBtn.disabled = true;
    socket.emit('joinByInvite', { code: inviteFromLink, playerName: name, clientId: CLIENT_ID });
});

inviteNameInput.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') inviteJoinBtn.click();
});

function getInviteLink() {
    const key = localStorage.getItem(PASSWORD_KEY) || '';
    return `${location.origin}/#join=${gameState.inviteCode}&key=${encodeURIComponent(key)}`;
}

async function shareInvite() {
    if (!gameState || !gameState.inviteCode) return;
    const url = getInviteLink();
    const text = `${myPlayerName} invited you to play Minnesota Marbles! Tap the link to join:`;
    if (navigator.share) {
        try {
            await navigator.share({ title: 'Minnesota Marbles', text, url });
            return;
        } catch (err) {
            if (err && err.name === 'AbortError') return; // they closed the share sheet
        }
    }
    try {
        await navigator.clipboard.writeText(`${text} ${url}`);
        showNotification('Invite link copied! Paste it into a text to your friends.', 'success');
    } catch (err) {
        window.prompt('Copy this link and send it to your friends:', url);
    }
}

document.getElementById('inviteBtn').addEventListener('click', shareInvite);

function showScreen(screenId) {
    document.querySelectorAll('.screen').forEach(s => s.classList.remove('active'));
    document.getElementById(screenId).classList.add('active');
    updateWakeLock();
}

// ---- Keep the screen on during a game (phones dim and lock after ~30s otherwise) ----
let wakeLock = null;

async function updateWakeLock() {
    const inGame = gameScreen.classList.contains('active') && document.visibilityState === 'visible';
    if (inGame && !wakeLock && 'wakeLock' in navigator) {
        try {
            wakeLock = await navigator.wakeLock.request('screen');
            wakeLock.addEventListener('release', () => { wakeLock = null; });
        } catch (err) {
            // Not allowed right now (e.g. low battery mode); the game works without it
        }
    } else if (!inGame && wakeLock) {
        wakeLock.release().catch(() => {});
        wakeLock = null;
    }
}

// Coming back to the app: reconnect straight away rather than waiting for the retry timer
document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible' && !socket.connected) {
        socket.connect();
    }
    updateWakeLock();
});

function updateLobbyDisplay() {
    if (!gameState) return;
    renderSeatCards('lobbyPlayer');

    // The host (Seat 1) starts the game; everyone else waits
    const hostName = gameState.players.Seat1 ? gameState.players.Seat1.name : 'the host';
    if (myPosition === 'Seat1') {
        lobbyControls.style.display = 'block';
        lobbyWaiting.style.display = 'none';
    } else {
        lobbyControls.style.display = 'none';
        lobbyWaiting.style.display = 'block';
        document.getElementById('lobbyWaitingMessage').textContent = `Waiting for ${hostName} to start the game…`;
    }
    const seatHint = document.getElementById('lobbySeatHint');
    if (seatHint) {
        seatHint.textContent = myPosition === 'Seat1'
            ? 'Partners sit across from each other. Players can tap a seat to switch places.'
            : 'Want a different partner? Tap another seat to switch places.';
    }
}

// Seat cards in the waiting room and lobby, grouped by team
function renderSeatCards(idPrefix) {
    const canMove = !gameState.gameStarted && myPosition && myPosition !== 'Seat1';
    const hostBeforeStart = !gameState.gameStarted && myPosition === 'Seat1';
    for (let i = 1; i <= 4; i++) {
        const position = `Seat${i}`;
        const nameEl = document.getElementById(`${idPrefix}${i}`);
        if (!nameEl) continue;
        const card = nameEl.closest('.seat-card');
        const player = gameState.players[position];
        // Anyone but the host can tap another seat: an empty one to move, a taken one to swap
        const movable = canMove && position !== myPosition && position !== 'Seat1';
        card.classList.toggle('empty', !player);
        card.classList.toggle('me', position === myPosition);
        card.classList.toggle('can-move', movable);
        card.classList.toggle('away', !!(player && player.disconnected));
        card.classList.toggle('bot', !!(player && player.isBot));
        card.classList.toggle('can-add-bot', !player && hostBeforeStart);
        if (player) {
            let html = escapeHtml(player.name);
            if (position === myPosition) html += ' <span class="seat-tag">You</span>';
            if (position === 'Seat1') html += ' <span class="seat-tag host">Host</span>';
            if (player.isBot) html += ' <span class="seat-tag bot">Computer</span>';
            if (player.disconnected) html += ' <span class="seat-tag away">away</span>';
            if (movable) html += ' <span class="seat-tag swap">⇄ swap</span>';
            if (player.isBot && hostBeforeStart) {
                html += ` <button type="button" class="seat-action remove-bot" data-remove-bot="${position}" aria-label="Remove ${escapeHtml(player.name)}">✕</button>`;
            }
            nameEl.innerHTML = html;
        } else if (hostBeforeStart) {
            nameEl.innerHTML = `<button type="button" class="seat-action add-bot" data-add-bot="${position}">🤖 Add computer</button>`;
        } else {
            nameEl.textContent = movable ? 'Tap to sit here' : 'Empty seat';
        }
    }
}

// Host: fill an empty seat with a computer player, or take one out
document.addEventListener('click', (e) => {
    const add = e.target.closest('[data-add-bot]');
    const remove = e.target.closest('[data-remove-bot]');
    if (!add && !remove) return;
    sfx('select');
    if (add) socket.emit('addBot', { position: add.dataset.addBot });
    else socket.emit('removeBot', { position: remove.dataset.removeBot });
});

// Tap another seat (before the game starts) to move there, or swap with whoever sits there
document.addEventListener('click', (e) => {
    const card = e.target.closest('.seat-card.can-move');
    if (!card) return;
    socket.emit('changeSeat', { position: card.dataset.position });
});

// Keep the waiting room and lobby in step as people join, leave or switch seats
function refreshPreGameScreen() {
    if (!gameState || gameState.gameStarted || !myPosition) return;
    const active = document.querySelector('.screen.active');
    if (!active || !['waitingScreen', 'lobbyScreen'].includes(active.id)) return;
    const full = Object.keys(gameState.players).length === 4;
    if (!full && active.id === 'lobbyScreen') showScreen('waitingScreen');
    updateWaitingRoom();
    updateLobbyDisplay();
}

function updateWaitingRoom() {
    if (!gameState) return;
    renderSeatCards('waitingPlayer');

    const playerCount = Object.keys(gameState.players).length;
    const missing = 4 - playerCount;
    const statusEl = document.getElementById('waitingStatus');
    if (statusEl) statusEl.textContent = `${playerCount} of 4 players here`;
    const messageEl = document.getElementById('waitingMessage');
    if (messageEl) {
        messageEl.textContent = missing === 1 ? 'Waiting for 1 more player…' : `Waiting for ${missing} more players…`;
    }
    const hint = document.getElementById('seatMoveHint');
    if (hint) {
        hint.textContent = myPosition === 'Seat1'
            ? 'Partners sit across from each other. Not enough friends? Tap "Add computer" on an empty seat.'
            : 'Partners sit across from each other. Tap another seat to switch places.';
    }
}

function selectStartingPlayer(position) {
    selectedStartingPlayer = position;
    updateStartingPlayerDisplay(position);
    // Let the other players see who will go first
    socket.emit('selectStartingPlayer', { startingPlayer: position });
}

function updateStartingPlayerDisplay(startingPlayer) {
    const name = startingPlayer && gameState && gameState.players[startingPlayer]
        ? gameState.players[startingPlayer].name
        : null;
    const displayText = name || 'picked at random';
    document.getElementById('selectedStartPlayer').textContent = displayText;
    document.getElementById('waitingStartPlayer').textContent = displayText;

    startPlayerButtons.forEach(btn => {
        btn.classList.toggle('selected', btn.dataset.position === startingPlayer);
        const player = gameState && gameState.players[btn.dataset.position];
        if (player) btn.textContent = player.name;
    });
}

function renderGame() {
    if (!gameState || !gameState.gameStarted) return;

    renderBoard();
    renderHand();
    renderGameInfo();
    renderMovesLog();
    renderDebugPanel();
}

// Update screen edge glows and background to indicate whose turn it is
function updateTurnGlow() {
    const edges = ['bottom', 'top', 'left', 'right'];
    const gameScreen = document.getElementById('gameScreen');

    // Ensure all 4 glow elements exist
    for (const edge of edges) {
        const id = `turnGlow-${edge}`;
        if (!document.getElementById(id)) {
            const el = document.createElement('div');
            el.id = id;
            el.className = `turn-glow-${edge}`;
            gameScreen.appendChild(el);
        }
    }

    if (!gameState || !gameState.gameStarted) {
        for (const edge of edges) {
            document.getElementById(`turnGlow-${edge}`).classList.remove('active');
        }
        gameScreen.classList.remove('my-turn');
        return;
    }

    // Use visual turn index for consistency with the board glow
    const visualTurnIndex = turnGlowPlayerIndex !== null ? turnGlowPlayerIndex : gameState.currentPlayerIndex;
    const visualCurrentPlayer = gameState.playerOrder[visualTurnIndex];
    const isMyTurn = visualCurrentPlayer === myPosition;

    // Calculate which edge the current player is on (relative to viewer)
    const currentSeatIndex = gameState.playerOrder.indexOf(visualCurrentPlayer);
    const mySeatIndex = gameState.playerOrder.indexOf(myPosition);
    const relativeSeatDiff = (currentSeatIndex - mySeatIndex + 4) % 4;

    // Map relative position to edge: 0=bottom(me), 1=left, 2=top, 3=right
    const edgeMap = { 0: 'bottom', 1: 'left', 2: 'top', 3: 'right' };
    const activeEdge = edgeMap[relativeSeatDiff];

    // Activate the correct edge glow, deactivate others
    for (const edge of edges) {
        const el = document.getElementById(`turnGlow-${edge}`);
        if (edge === activeEdge) {
            el.classList.add('active');
        } else {
            el.classList.remove('active');
        }
    }

    // Shift background to green on own turn
    if (isMyTurn) {
        gameScreen.classList.add('my-turn');
    } else {
        gameScreen.classList.remove('my-turn');
    }
}

function renderDebugPanel() {
    const debugContent = document.getElementById('debugContent');
    if (!debugContent || !gameState) return;

    const currentPlayer = gameState.playerOrder[gameState.currentPlayerIndex];
    const currentPlayerName = gameState.players[currentPlayer]?.name || currentPlayer;
    const isMyTurn = currentPlayer === myPosition;
    const myName = gameState.players[myPosition]?.name || myPosition;

    const turnClass = isMyTurn ? 'debug-my-turn' : 'debug-not-my-turn';

    debugContent.innerHTML = `
        <div>My Position: <strong>${myPosition}</strong> (${myName})</div>
        <div>Current Turn: <strong>${currentPlayer}</strong> (${currentPlayerName})</div>
        <div>Turn Index: <strong>${gameState.currentPlayerIndex}</strong></div>
        <div class="${turnClass}">Is My Turn: <strong>${isMyTurn ? 'YES' : 'NO'}</strong></div>
        <div>Order: ${gameState.playerOrder.join(' → ')}</div>
        <div>Split State: ${splitMoveState ? JSON.stringify({
            awaiting: splitMoveState.awaitingDestination ? 'dest' : (splitMoveState.awaitingSecondMarble ? '2nd marble' : 'none'),
            cardType: splitMoveState.cardType
        }) : 'null'}</div>
        <div>Sound: ${window.Sound && window.Sound.status ? escapeHtml(JSON.stringify(window.Sound.status())) : 'not loaded'}</div>
    `;
}

function isPlayerFinished(player) {
    if (!gameState.players[player]) return false;
    let inHome = 0;
    for (let marbleId in gameState.players[player].marbles) {
        if (gameState.players[player].marbles[marbleId].location === 'home') {
            inHome++;
        }
    }
    return inHome === 5;
}

function getTeammate(player) {
    if (gameState.teams.team1.includes(player)) {
        return gameState.teams.team1.find(p => p !== player);
    } else {
        return gameState.teams.team2.find(p => p !== player);
    }
}

function canControlMarble(marbleOwner) {
    if (myPosition === marbleOwner) return true;
    if (splitMoveState && splitMoveState.playerFinished && getTeammate(myPosition) === marbleOwner) {
        return true;
    }
    if (isPlayerFinished(myPosition) && getTeammate(myPosition) === marbleOwner) return true;
    return false;
}

// Count marbles that can be moved (on track or in home with room)
function countMoveableMarbles() {
    let count = 0;
    let marbles = [];
    
    // Check own marbles
    for (let marbleId in gameState.players[myPosition].marbles) {
        const marble = gameState.players[myPosition].marbles[marbleId];
        if (marble.location === 'track' || (marble.location === 'home' && marble.position < 4)) {
            count++;
            marbles.push({ owner: myPosition, marbleId, location: marble.location });
        }
    }
    
    // Check teammate's marbles if finished
    if (isPlayerFinished(myPosition)) {
        const teammate = getTeammate(myPosition);
        for (let marbleId in gameState.players[teammate].marbles) {
            const marble = gameState.players[teammate].marbles[marbleId];
            if (marble.location === 'track' || (marble.location === 'home' && marble.position < 4)) {
                count++;
                marbles.push({ owner: teammate, marbleId, location: marble.location });
            }
        }
    }
    
    return { count, marbles };
}

// Count marbles on track only (for backward moves)
function countMarblesOnTrack() {
    let count = 0;
    
    for (let marbleId in gameState.players[myPosition].marbles) {
        const marble = gameState.players[myPosition].marbles[marbleId];
        if (marble.location === 'track') {
            count++;
        }
    }
    
    if (isPlayerFinished(myPosition)) {
        const teammate = getTeammate(myPosition);
        for (let marbleId in gameState.players[teammate].marbles) {
            const marble = gameState.players[teammate].marbles[marbleId];
            if (marble.location === 'track') {
                count++;
            }
        }
    }
    
    return count;
}

// Check if player has enough marbles for a 9 card
// Need at least 1 marble that can move forward and 1 different marble on track for backward
// Exact check: some marble can go forward 1-8 and leave a different marble able to go back the rest
function nineHasAMove() {
    const owners = [myPosition];
    if (isPlayerFinished(myPosition)) owners.push(getTeammate(myPosition));
    return owners.some(owner => Object.keys(gameState.players[owner].marbles).some(id => {
        const marble = gameState.players[owner].marbles[id];
        if (marble.location !== 'track' && marble.location !== 'home') return false;
        return getValidDestinations(owner, id, 8, 'forward').some(d => canComplete9CardSplit(owner, id, d.spaces));
    }));
}

function canPlay9Card() {
    const { marbles } = countMoveableMarbles();
    const trackMarbles = marbles.filter(m => m.location === 'track');

    // Check if player has 4 marbles in home (could finish with first move and use teammate's marble)
    let inHome = 0;
    for (let marbleId in gameState.players[myPosition].marbles) {
        if (gameState.players[myPosition].marbles[marbleId].location === 'home') {
            inHome++;
        }
    }

    // If player has 4 in home and 1 marble that could move forward, AND teammate has track marbles
    if (inHome === 4 && marbles.length >= 1) {
        const teammate = getTeammate(myPosition);
        let teammateTrackMarbles = 0;
        for (let marbleId in gameState.players[teammate].marbles) {
            if (gameState.players[teammate].marbles[marbleId].location === 'track') {
                teammateTrackMarbles++;
            }
        }
        if (teammateTrackMarbles > 0) {
            return true; // Can finish with first move, then use teammate's marble for backward
        }
    }

    // Need at least 2 marbles total, and at least 1 on track for backward move
    if (marbles.length < 2 || trackMarbles.length < 1) {
        return false;
    }

    // We need at least 1 for forward and 1 different for backward
    if (marbles.length >= 2) {
        return true;
    }

    return false;
}

function getRotationOffset() {
    if (!myPosition) return 0;
    
    const seatRotations = {
        'Seat1': 0,
        'Seat2': -90,
        'Seat3': 180,
        'Seat4': 90
    };
    
    return seatRotations[myPosition] || 0;
}

function getSquarePosition(trackPos, centerX, centerY, squareSize, rotationDeg) {
    const halfSize = squareSize / 2;
    const spacing = squareSize / 18;
    
    let x, y;
    let normalizedPos = (trackPos - 64 + 72) % 72;
    
    if (normalizedPos < 18) {
        x = halfSize - (normalizedPos * spacing);
        y = halfSize;
    } else if (normalizedPos < 36) {
        const edgePos = normalizedPos - 18;
        x = -halfSize;
        y = halfSize - (edgePos * spacing);
    } else if (normalizedPos < 54) {
        const edgePos = normalizedPos - 36;
        x = -halfSize + (edgePos * spacing);
        y = -halfSize;
    } else {
        const edgePos = normalizedPos - 54;
        x = halfSize;
        y = -halfSize + (edgePos * spacing);
    }
    
    const rotationRad = (rotationDeg * Math.PI) / 180;
    const rotatedX = x * Math.cos(rotationRad) - y * Math.sin(rotationRad);
    const rotatedY = x * Math.sin(rotationRad) + y * Math.cos(rotationRad);
    
    return {
        x: centerX + rotatedX,
        y: centerY + rotatedY
    };
}

function getPerpendicularInward(trackPos, rotationDeg) {
    let normalizedPos = (trackPos - 64 + 72) % 72;
    
    let baseDir;
    if (normalizedPos < 18) {
        baseDir = { x: 0, y: -1 };
    } else if (normalizedPos < 36) {
        baseDir = { x: 1, y: 0 };
    } else if (normalizedPos < 54) {
        baseDir = { x: 0, y: 1 };
    } else {
        baseDir = { x: -1, y: 0 };
    }
    
    const rotationRad = (rotationDeg * Math.PI) / 180;
    return {
        x: baseDir.x * Math.cos(rotationRad) - baseDir.y * Math.sin(rotationRad),
        y: baseDir.x * Math.sin(rotationRad) + baseDir.y * Math.cos(rotationRad)
    };
}

function getLeftDirection(inwardDir) {
    return { x: inwardDir.y, y: -inwardDir.x };
}

function getMarbleIdAtHomePosition(player, homeIndex) {
    const marbles = gameState.players[player].marbles;
    for (let marbleId in marbles) {
        if (marbles[marbleId].location === 'home' && marbles[marbleId].position === homeIndex) {
            return marbleId;
        }
    }
    return null;
}

function getSpacesToPosition(start, target) {
    let spaces = 0;
    let current = start;
    while (current !== target && spaces < 72) {
        spaces++;
        current = (current + 1) % 72;
    }
    return spaces;
}

function getMarbleOnTrack(trackPosition) {
    for (let player of gameState.playerOrder) {
        const marbles = gameState.players[player].marbles;
        for (let marbleId in marbles) {
            if (marbles[marbleId].location === 'track' && marbles[marbleId].position === trackPosition) {
                return { player, marbleId };
            }
        }
    }
    return null;
}

function isPathBlocked(marbleOwner, startPos, endPos, direction = 'forward') {
    if (direction === 'forward') {
        let current = (startPos + 1) % 72;
        while (current !== endPos) {
            const occupant = getMarbleOnTrack(current);
            if (occupant && occupant.player === marbleOwner) {
                return true;
            }
            current = (current + 1) % 72;
        }
    } else {
        let current = startPos - 1;
        if (current < 0) current += 72;
        while (current !== endPos) {
            const occupant = getMarbleOnTrack(current);
            if (occupant && occupant.player === marbleOwner) {
                return true;
            }
            current = current - 1;
            if (current < 0) current += 72;
        }
    }
    return false;
}

function isHomePathBlocked(player, startHomePos, endHomePos) {
    for (let i = startHomePos + 1; i < endHomePos; i++) {
        // Use marble objects as source of truth instead of board state
        if (isHomePositionOccupied(player, i)) {
            return true;
        }
    }
    return false;
}

// Check if a specific home position is occupied by checking marble objects (source of truth)
function isHomePositionOccupied(player, homeIndex) {
    for (let marbleId in gameState.players[player].marbles) {
        const marble = gameState.players[player].marbles[marbleId];
        if (marble.location === 'home' && marble.position === homeIndex) {
            return true;
        }
    }
    return false;
}

function isHomePathBlockedFromStart(player, targetHomeIndex) {
    for (let i = 0; i < targetHomeIndex; i++) {
        // Use marble objects as source of truth instead of board state
        if (isHomePositionOccupied(player, i)) {
            return true;
        }
    }
    return false;
}

// Can a marble belonging to mover land where `occupant` is? (same rule as the server)
// Never on your own marble; on your partner's only while their home entrance isn't taken by their own marble.
function canLandOn(mover, occupant) {
    if (!occupant) return true;
    if (occupant.player === mover) return false;
    const partner = getTeammate(mover);
    if (occupant.player === partner) {
        const entryOccupant = getMarbleOnTrack(gameState.board[partner].homeEntry);
        if (entryOccupant && entryOccupant.player === partner) return false;
    }
    return true;
}

function getValidDestinations(marbleOwner, marbleId, maxSpaces, direction = 'forward') {
    const marble = gameState.players[marbleOwner].marbles[marbleId];
    if (!marble) return [];
    
    const validPositions = [];
    const homeEntry = gameState.board[marbleOwner].homeEntry;
    
    if (marble.location === 'home') {
        const currentHomePos = marble.position;
        for (let spaces = 1; spaces <= maxSpaces; spaces++) {
            const newHomePos = currentHomePos + spaces;
            if (newHomePos > 4) continue;

            // Check path is clear using marble objects as source of truth
            let blocked = false;
            for (let i = currentHomePos + 1; i < newHomePos; i++) {
                if (isHomePositionOccupied(marbleOwner, i)) {
                    blocked = true;
                    break;
                }
            }
            if (blocked) continue;

            // Check destination using marble objects as source of truth
            if (isHomePositionOccupied(marbleOwner, newHomePos)) continue;

            validPositions.push({
                type: 'home',
                spaces: spaces,
                homeIndex: newHomePos,
                enterHome: true,
                marbleOwner: marbleOwner
            });
        }
        return validPositions;
    }
    
    if (marble.location !== 'track') return [];
    
    const startPos = marble.position;
    
    for (let spaces = 1; spaces <= maxSpaces; spaces++) {
        if (direction === 'forward') {
            const trackDest = (startPos + spaces) % 72;
            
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
                
                if (spacesIntoHome > 0 && spacesIntoHome <= 5) {
                    const homeIndex = spacesIntoHome - 1;
                    if (!isHomePathBlockedFromStart(marbleOwner, homeIndex) &&
                        !isHomePositionOccupied(marbleOwner, homeIndex)) {
                        validPositions.push({
                            type: 'home', 
                            spaces: spaces, 
                            homeIndex: homeIndex,
                            enterHome: true,
                            marbleOwner: marbleOwner
                        });
                    }
                }
                
                let pathBlocked = false;
                let current = (startPos + 1) % 72;
                while (current !== trackDest) {
                    if (current !== homeEntry) {
                        const occupant = getMarbleOnTrack(current);
                        if (occupant && occupant.player === marbleOwner) {
                            pathBlocked = true;
                            break;
                        }
                    }
                    current = (current + 1) % 72;
                }
                
                if (!pathBlocked) {
                    const destOccupant = getMarbleOnTrack(trackDest);
                    if (canLandOn(marbleOwner, destOccupant)) {
                        validPositions.push({ 
                            type: 'track', 
                            spaces: spaces, 
                            position: trackDest,
                            enterHome: false,
                            marbleOwner: marbleOwner
                        });
                    }
                }
            } else {
                if (!isPathBlocked(marbleOwner, startPos, trackDest, 'forward')) {
                    const destOccupant = getMarbleOnTrack(trackDest);
                    if (canLandOn(marbleOwner, destOccupant)) {
                        validPositions.push({ 
                            type: 'track', 
                            spaces: spaces, 
                            position: trackDest,
                            enterHome: false,
                            marbleOwner: marbleOwner
                        });
                    }
                }
            }
        } else {
            let targetPos = startPos - spaces;
            if (targetPos < 0) targetPos += 72;
            
            if (!isPathBlocked(marbleOwner, startPos, targetPos, 'backward')) {
                const destOccupant = getMarbleOnTrack(targetPos);
                if (canLandOn(marbleOwner, destOccupant)) {
                    validPositions.push({ 
                        type: 'track', 
                        spaces: spaces, 
                        position: targetPos,
                        enterHome: false,
                        marbleOwner: marbleOwner
                    });
                }
            }
        }
    }
    
    return validPositions;
}

// Bug 4 Fix: Check if a 9-card split can be completed
function canComplete9CardSplit(firstMarbleOwner, firstMarbleId, firstSpaces) {
    const remainingSpaces = 9 - firstSpaces;
    const firstMarble = gameState.players[firstMarbleOwner].marbles[firstMarbleId];

    // Calculate where the first marble will be after moving
    let firstMarbleNewPosition;
    let firstMarbleNewLocation;

    // Check if first marble would enter home using getValidDestinations
    const firstMarbleDestinations = getValidDestinations(firstMarbleOwner, firstMarbleId, firstSpaces, 'forward');
    const firstMarbleDest = firstMarbleDestinations.find(d => d.spaces === firstSpaces);

    if (!firstMarbleDest) {
        return false; // First move isn't even valid
    }

    if (firstMarbleDest.type === 'home') {
        // First marble enters home, so it won't block track
        firstMarbleNewLocation = 'home';
        firstMarbleNewPosition = null;
    } else if (firstMarble.location === 'track') {
        firstMarbleNewLocation = 'track';
        firstMarbleNewPosition = firstMarbleDest.position;
    } else if (firstMarble.location === 'home') {
        // If moving within home, it won't block backward track moves
        firstMarbleNewLocation = 'home';
        firstMarbleNewPosition = null;
    } else {
        return false;
    }

    // Check all controllable marbles ON TRACK (backward move requires track)
    const marblesToCheck = [];

    // Own marbles on track
    for (let marbleId in gameState.players[myPosition].marbles) {
        const marble = gameState.players[myPosition].marbles[marbleId];
        if (marble.location === 'track') {
            marblesToCheck.push({ owner: myPosition, id: marbleId });
        }
    }

    // Teammate's marbles on track if finished or will finish after this move
    // We need to simulate: after first marble moves, will the player be finished?
    let willFinishAfterMove = false;
    if (firstMarbleNewLocation === 'home') {
        // Count how many marbles will be in home after this move
        let homeCount = 0;
        for (let marbleId in gameState.players[firstMarbleOwner].marbles) {
            const marble = gameState.players[firstMarbleOwner].marbles[marbleId];
            if (marble.location === 'home') {
                homeCount++;
            } else if (marbleId === firstMarbleId && firstMarbleNewLocation === 'home') {
                homeCount++; // This marble will move into home
            }
        }
        willFinishAfterMove = (homeCount === 5);
    }

    if (isPlayerFinished(myPosition) || willFinishAfterMove) {
        const teammate = getTeammate(myPosition);
        for (let marbleId in gameState.players[teammate].marbles) {
            const marble = gameState.players[teammate].marbles[marbleId];
            if (marble.location === 'track') {
                marblesToCheck.push({ owner: teammate, id: marbleId });
            }
        }
    }

    // Check if ANY marble (other than first) can move backward remaining spaces
    for (let marble of marblesToCheck) {
        // Skip the first marble
        if (marble.owner === firstMarbleOwner && marble.id === firstMarbleId) {
            continue;
        }

        const secondMarble = gameState.players[marble.owner].marbles[marble.id];
        const startPos = secondMarble.position;
        let targetPos = startPos - remainingSpaces;
        if (targetPos < 0) targetPos += 72;

        // Check if the backward path would be blocked by the first marble's NEW position
        let pathBlocked = false;
        let current = startPos - 1;
        if (current < 0) current += 72;

        while (current !== targetPos) {
            // Check if this position would be blocked
            const occupant = getMarbleOnTrack(current);

            // If first marble will be at this position, it's blocked
            if (current === firstMarbleNewPosition) {
                pathBlocked = true;
                break;
            }

            // If another marble is here (and it's not the first marble's current position), it's blocked
            if (occupant && !(occupant.player === firstMarbleOwner && occupant.marbleId === firstMarbleId)) {
                if (occupant.player === marble.owner) {
                    pathBlocked = true;
                    break;
                }
            }

            current = current - 1;
            if (current < 0) current += 72;
        }

        if (pathBlocked) {
            continue;
        }

        // Check destination isn't blocked (excluding first marble's current position)
        const destOccupant = getMarbleOnTrack(targetPos);
        if (destOccupant && !(destOccupant.player === firstMarbleOwner && destOccupant.marbleId === firstMarbleId)) {
            if (destOccupant.player === marble.owner) {
                continue;
            }
        }

        // Also check if destination would be the first marble's new position
        if (targetPos === firstMarbleNewPosition) {
            continue;
        }

        // Landing on your partner is only allowed while their home entrance is free of their own marble
        const partnerOfMover = getTeammate(marble.owner);
        if (destOccupant && destOccupant.player === partnerOfMover) {
            const entryOccupant = getMarbleOnTrack(gameState.board[partnerOfMover].homeEntry);
            if (entryOccupant && entryOccupant.player === partnerOfMover) continue;
        }

        // This marble can complete the backward move!
        return true;
    }

    return false;
}

// Bug 3 Fix: Check if a 7-card split can be completed (with future state simulation)
function canComplete7CardSplit(firstMarbleOwner, firstMarbleId, firstSpaces) {
    const remainingSpaces = 7 - firstSpaces;
    if (remainingSpaces === 0) return true; // Used all 7 on first marble

    // Calculate where the first marble will be after moving
    let firstMarbleNewLocation;
    let firstMarbleNewPosition;

    // Need to determine if first move lands on track or in home
    // This is complex, so we'll check based on the getValidDestinations result
    const firstMarbleDestinations = getValidDestinations(firstMarbleOwner, firstMarbleId, firstSpaces, 'forward');
    const firstMarbleDest = firstMarbleDestinations.find(d => d.spaces === firstSpaces);

    if (!firstMarbleDest) {
        return false; // First move isn't even valid
    }

    if (firstMarbleDest.type === 'home') {
        firstMarbleNewLocation = 'home';
        firstMarbleNewPosition = firstMarbleDest.homeIndex;
    } else {
        firstMarbleNewLocation = 'track';
        firstMarbleNewPosition = firstMarbleDest.position;
    }

    // Check all controllable marbles
    const marblesToCheck = [];

    // Own marbles
    for (let marbleId in gameState.players[myPosition].marbles) {
        const marble = gameState.players[myPosition].marbles[marbleId];
        if (marble.location === 'track' || marble.location === 'home') {
            marblesToCheck.push({ owner: myPosition, id: marbleId });
        }
    }

    // Teammate's marbles if finished, or if first move into home would finish the player
    let includeTeammate = isPlayerFinished(myPosition);
    // (only when the first marble is coming in from the track; one already home doesn't add to the count)
    if (!includeTeammate && firstMarbleDest.type === 'home' && firstMarbleOwner === myPosition &&
        gameState.players[firstMarbleOwner].marbles[firstMarbleId].location === 'track') {
        let homeCount = 0;
        for (let mId in gameState.players[myPosition].marbles) {
            if (gameState.players[myPosition].marbles[mId].location === 'home') homeCount++;
        }
        if (homeCount === 4) {
            includeTeammate = true;
        }
    }
    if (includeTeammate) {
        const teammate = getTeammate(myPosition);
        for (let marbleId in gameState.players[teammate].marbles) {
            const marble = gameState.players[teammate].marbles[marbleId];
            if (marble.location === 'track' || marble.location === 'home') {
                marblesToCheck.push({ owner: teammate, id: marbleId });
            }
        }
    }

    // Check if ANY marble (other than first) can move remaining spaces
    for (let marble of marblesToCheck) {
        // Skip the first marble
        if (marble.owner === firstMarbleOwner && marble.id === firstMarbleId) {
            continue;
        }

        const secondMarble = gameState.players[marble.owner].marbles[marble.id];

        // If second marble is in home, check if it can move remaining spaces
        if (secondMarble.location === 'home') {
            const currentHomePos = secondMarble.position;
            const newHomePos = currentHomePos + remainingSpaces;

            if (newHomePos <= 4) {
                // Check if path is clear
                let blocked = false;
                for (let i = currentHomePos + 1; i <= newHomePos; i++) {
                    // Check if first marble will be at this home position
                    if (firstMarbleNewLocation === 'home' &&
                        firstMarbleNewPosition === i &&
                        marble.owner === firstMarbleOwner) {
                        blocked = true;
                        break;
                    }
                    // Check if another marble is here (use marble objects as source of truth)
                    if (isHomePositionOccupied(marble.owner, i)) {
                        blocked = true;
                        break;
                    }
                }

                if (!blocked) {
                    // Check if destination is clear (use marble objects as source of truth)
                    const destOccupied = isHomePositionOccupied(marble.owner, newHomePos);
                    const firstMarbleAtDest = firstMarbleNewLocation === 'home' &&
                        firstMarbleNewPosition === newHomePos &&
                        marble.owner === firstMarbleOwner;

                    if (!destOccupied && !firstMarbleAtDest) {
                        return true;
                    }
                }
            }
        } else if (secondMarble.location === 'track') {
            // Manually check if second marble on track can move remaining spaces
            // We can't use getValidDestinations because it doesn't account for the first marble having moved
            const startPos = secondMarble.position;
            const homeEntry = gameState.board[marble.owner].homeEntry;
            const firstMarbleOriginalPos = gameState.players[firstMarbleOwner].marbles[firstMarbleId].position;
            const firstMarbleOriginalLocation = gameState.players[firstMarbleOwner].marbles[firstMarbleId].location;

            // Check if the second marble crosses or lands on home entry
            let crossesHome = false;
            let spacesToHomeEntry = 0;
            const onHomeEntry = startPos === homeEntry;

            if (!onHomeEntry) {
                for (let i = 1; i <= remainingSpaces; i++) {
                    if ((startPos + i) % 72 === homeEntry) {
                        crossesHome = true;
                        spacesToHomeEntry = i;
                        break;
                    }
                }
            }

            // Option 1: Move on track (possibly passing home)
            const trackDest = (startPos + remainingSpaces) % 72;
            let canMoveOnTrack = true;

            // Check if destination conflicts with first marble's new position
            if (firstMarbleNewLocation === 'track' && trackDest === firstMarbleNewPosition) {
                canMoveOnTrack = false;
            }

            // Check path to destination
            if (canMoveOnTrack) {
                let current = (startPos + 1) % 72;
                while (current !== trackDest) {
                    // Check if first marble's new position blocks the path
                    if (firstMarbleNewLocation === 'track' && current === firstMarbleNewPosition) {
                        canMoveOnTrack = false;
                        break;
                    }

                    // Check if another marble blocks (excluding first marble's original position)
                    if (current !== homeEntry) {
                        const occupant = getMarbleOnTrack(current);
                        if (occupant) {
                            // Ignore the first marble's current position (it will move away)
                            if (firstMarbleOriginalLocation === 'track' &&
                                occupant.player === firstMarbleOwner &&
                                occupant.marbleId === firstMarbleId &&
                                current === firstMarbleOriginalPos) {
                                // This is the first marble's old position, treat as empty
                            } else if (occupant.player === marble.owner) {
                                canMoveOnTrack = false;
                                break;
                            }
                        }
                    }
                    current = (current + 1) % 72;
                }

                // Check if destination has a marble (excluding first marble's original position)
                if (canMoveOnTrack) {
                    const destOccupant = getMarbleOnTrack(trackDest);
                    if (destOccupant) {
                        if (firstMarbleOriginalLocation === 'track' &&
                            destOccupant.player === firstMarbleOwner &&
                            destOccupant.marbleId === firstMarbleId &&
                            trackDest === firstMarbleOriginalPos) {
                            // Destination is first marble's old position, OK
                        } else if (destOccupant.player === marble.owner) {
                            canMoveOnTrack = false;
                        }
                    }
                }
            }

            if (canMoveOnTrack) {
                return true;
            }

            // Option 2: Enter home (if crossing or on home entry)
            if (onHomeEntry || crossesHome) {
                const spacesIntoHome = onHomeEntry ? remainingSpaces : remainingSpaces - spacesToHomeEntry;

                if (spacesIntoHome > 0 && spacesIntoHome <= 5) {
                    const homeIndex = spacesIntoHome - 1;

                    // Check if first marble would be at this home position
                    if (firstMarbleNewLocation === 'home' &&
                        firstMarbleNewPosition === homeIndex &&
                        marble.owner === firstMarbleOwner) {
                        // First marble will be here, can't enter
                    } else if (!isHomePathBlockedFromStart(marble.owner, homeIndex) &&
                               !isHomePositionOccupied(marble.owner, homeIndex)) {
                        return true;
                    }
                }
            }
        }
    }

    return false;
}

function getHomeChoiceOptions(marbleOwner, marbleId, spaces) {
    const marble = gameState.players[marbleOwner].marbles[marbleId];
    if (!marble || marble.location !== 'track') return null;
    
    const startPos = marble.position;
    const homeEntry = gameState.board[marbleOwner].homeEntry;
    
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
    
    if (!onHomeEntry && !crossesHome) return null;
    
    const spacesIntoHome = onHomeEntry ? spaces : spaces - spacesToHomeEntry;
    const trackDest = (startPos + spaces) % 72;
    
    let canEnterHome = false;
    let homeIndex = -1;
    if (spacesIntoHome > 0 && spacesIntoHome <= 5) {
        homeIndex = spacesIntoHome - 1;
        if (!isHomePathBlockedFromStart(marbleOwner, homeIndex) &&
            !isHomePositionOccupied(marbleOwner, homeIndex)) {
            canEnterHome = true;
        }
    }
    
    let canPassHome = false;
    let pathBlocked = false;
    let current = (startPos + 1) % 72;
    while (current !== trackDest) {
        if (current !== homeEntry) {
            const occupant = getMarbleOnTrack(current);
            if (occupant && occupant.player === marbleOwner) {
                pathBlocked = true;
                break;
            }
        }
        current = (current + 1) % 72;
    }
    if (!pathBlocked) {
        const destOccupant = getMarbleOnTrack(trackDest);
        if (canLandOn(marbleOwner, destOccupant)) {
            canPassHome = true;
        }
    }
    
    return {
        canEnterHome,
        canPassHome,
        homeIndex,
        trackDest,
        spaces,
        marbleOwner
    };
}

// ============ ANIMATION HELPERS ============

// Animation timing constants (in milliseconds)
const ANIMATION_STEP_DURATION = 80; // Time per track position
const ANIMATION_DIRECT_DURATION = 400; // Time for direct line animations

// Get visual position for a marble based on its location type
function getMarbleVisualPosition(location, position, owner) {
    const centerX = 400;
    const centerY = 400;
    const squareSize = 680;
    const rotationOffset = getRotationOffset();

    if (location === 'track') {
        return getSquarePosition(position, centerX, centerY, squareSize, rotationOffset);
    } else if (location === 'start') {
        // Start positions are in a cross pattern
        const trackEntry = gameState.board[owner].trackEntry;
        const entryPos = getSquarePosition(trackEntry, centerX, centerY, squareSize, rotationOffset);
        const entryInward = getPerpendicularInward(trackEntry, rotationOffset);
        const entryLeft = getLeftDirection(entryInward);

        const startCenterX = entryPos.x + entryInward.x * 65;
        const startCenterY = entryPos.y + entryInward.y * 65;

        const crossSpacing = 30;
        const crossOffsets = [
            { inward: 0, left: 0 },
            { inward: crossSpacing, left: 0 },
            { inward: 0, left: crossSpacing },
            { inward: 0, left: -crossSpacing },
            { inward: -crossSpacing, left: 0 }
        ];

        const offset = crossOffsets[position];
        return {
            x: startCenterX + entryInward.x * offset.inward + entryLeft.x * offset.left,
            y: startCenterY + entryInward.y * offset.inward + entryLeft.y * offset.left
        };
    } else if (location === 'home') {
        const homeEntry = gameState.board[owner].homeEntry;
        const homeEntryPos = getSquarePosition(homeEntry, centerX, centerY, squareSize, rotationOffset);
        const homeInward = getPerpendicularInward(homeEntry, rotationOffset);
        const homeLeft = getLeftDirection(homeInward);

        const homeSpacing = squareSize / 18;
        const homeStartOffset = homeSpacing;

        const homeOffsets = [
            { inward: homeStartOffset, left: 0 },
            { inward: homeStartOffset + homeSpacing, left: 0 },
            { inward: homeStartOffset + homeSpacing * 2, left: 0 },
            { inward: homeStartOffset + homeSpacing * 2, left: homeSpacing },
            { inward: homeStartOffset + homeSpacing * 3, left: homeSpacing }
        ];

        const offset = homeOffsets[position];
        return {
            x: homeEntryPos.x + homeInward.x * offset.inward + homeLeft.x * offset.left,
            y: homeEntryPos.y + homeInward.y * offset.inward + homeLeft.y * offset.left
        };
    }

    return { x: 400, y: 400 }; // Fallback to center
}

// Get array of track positions between start and end
function getTrackPath(startPos, endPos, direction = 'forward') {
    const path = [startPos];
    let current = startPos;

    if (direction === 'forward') {
        while (current !== endPos) {
            current = (current + 1) % 72;
            path.push(current);
        }
    } else {
        while (current !== endPos) {
            current = current - 1;
            if (current < 0) current += 72;
            path.push(current);
        }
    }

    return path;
}

// ============ SHINY MARBLES ============
// Each marble is filled with a gradient: a bright highlight up and to the left, the player's
// color in the middle, and a darker edge, so it looks like a glass marble catching the light.

function mixColor(hex, withHex, amount) {
    const a = parseInt(hex.slice(1), 16), b = parseInt(withHex.slice(1), 16);
    const ch = (v, shift) => (v >> shift) & 255;
    const mix = shift => Math.round(ch(a, shift) + (ch(b, shift) - ch(a, shift)) * amount);
    return '#' + ((1 << 24) | (mix(16) << 16) | (mix(8) << 8) | mix(0)).toString(16).slice(1);
}

// The gradient for one color, added to the board the first time it's needed
function marbleFill(color) {
    if (!/^#[0-9a-f]{6}$/i.test(color)) return color;
    const id = `marbleShine-${color.slice(1).toLowerCase()}`;
    const svg = document.getElementById('gameBoard');
    if (svg && !svg.querySelector(`#${id}`)) {
        let defs = svg.querySelector('defs.marble-defs');
        if (!defs) {
            defs = createSVGElement('defs', { class: 'marble-defs' });
            svg.insertBefore(defs, svg.firstChild);
        }
        const grad = createSVGElement('radialGradient', { id, cx: '0.36', cy: '0.3', r: '0.72', fx: '0.32', fy: '0.26' });
        [
            [0, mixColor(color, '#ffffff', 0.8)],
            [0.22, mixColor(color, '#ffffff', 0.25)],
            [0.55, color],
            [1, mixColor(color, '#000000', 0.3)]
        ].forEach(([offset, stop]) => grad.appendChild(createSVGElement('stop', { offset, 'stop-color': stop })));
        defs.appendChild(grad);
    }
    return `url(#${id})`;
}

// After the board is drawn: give every marble its shine and a darker rim of its own color
function shineMarbles(svg) {
    // Every seat's gradient, even with none of its marbles drawn: a marble mid-move may need it
    ['Seat1', 'Seat2', 'Seat3', 'Seat4'].forEach(seat => marbleFill(getPlayerColor(seat)));
    svg.querySelectorAll('circle.marble').forEach(marble => {
        const color = marble.getAttribute('fill');
        if (!color || !color.startsWith('#')) return;
        marble.setAttribute('fill', marbleFill(color));
        marble.setAttribute('stroke', mixColor(color, '#000000', 0.55));
    });
}

// Create an animated marble element for smooth transitions
function createAnimatedMarble(color, startX, startY) {
    const marble = createSVGElement('circle', {
        cx: startX,
        cy: startY,
        r: 12,
        fill: marbleFill(color),
        stroke: /^#[0-9a-f]{6}$/i.test(color) ? mixColor(color, '#000000', 0.55) : '#000',
        'stroke-width': 2,
        class: 'animated-marble'
    });
    return marble;
}

// Small helper so sound calls never fail if sounds.js didn't load
function sfx(name) {
    if (window.Sound) window.Sound.play(name);
}

// An expanding ring where something happened, so all four players notice it
function rippleAt(x, y, color, big = false) {
    const svg = document.getElementById('gameBoard');
    if (!svg) return;
    const ring = createSVGElement('circle', {
        cx: x, cy: y, r: 14,
        fill: 'none',
        stroke: color,
        'stroke-width': big ? 5 : 4,
        class: 'ripple',
        'pointer-events': 'none'
    });
    animLayer.appendChild(ring);
    const start = performance.now();
    const duration = big ? 700 : 550;
    const maxR = big ? 46 : 32;
    function frame(now) {
        const t = Math.min((now - start) / duration, 1);
        ring.setAttribute('r', 14 + (maxR - 14) * (1 - Math.pow(1 - t, 3)));
        ring.setAttribute('stroke-opacity', 1 - t);
        if (t < 1) requestAnimationFrame(frame); else ring.remove();
    }
    requestAnimationFrame(frame);
}

// Animate marble through a list of board points, hopping smoothly from space to space
function animateAlongPoints(marble, points, callback) {
    if (!points || points.length < 2) {
        if (callback) callback();
        return;
    }

    let index = 0;
    marble.setAttribute('cx', points[0].x);
    marble.setAttribute('cy', points[0].y);

    function hop() {
        if (index >= points.length - 1) {
            marble.setAttribute('r', 12);
            if (callback) callback();
            return;
        }
        const from = points[index];
        const to = points[index + 1];
        const start = performance.now();
        sfx('step');

        function frame(now) {
            const t = Math.min((now - start) / ANIMATION_STEP_DURATION, 1);
            const eased = t < 0.5 ? 2 * t * t : 1 - Math.pow(-2 * t + 2, 2) / 2;
            marble.setAttribute('cx', from.x + (to.x - from.x) * eased);
            marble.setAttribute('cy', from.y + (to.y - from.y) * eased);
            marble.setAttribute('r', 12 + 3 * Math.sin(Math.PI * t)); // a little hop
            if (t < 1) {
                requestAnimationFrame(frame);
            } else {
                index++;
                hop();
            }
        }
        requestAnimationFrame(frame);
    }

    hop();
}

// Animate marble in direct line (for joker/landing effects)
function animateDirectLine(marble, startPos, endPos, callback) {
    const startTime = performance.now();
    const duration = ANIMATION_DIRECT_DURATION;

    function animate(currentTime) {
        const elapsed = currentTime - startTime;
        const progress = Math.min(elapsed / duration, 1);

        // Ease out cubic for smooth deceleration
        const eased = 1 - Math.pow(1 - progress, 3);

        const x = startPos.x + (endPos.x - startPos.x) * eased;
        const y = startPos.y + (endPos.y - startPos.y) * eased;

        marble.setAttribute('cx', x);
        marble.setAttribute('cy', y);

        if (progress < 1) {
            requestAnimationFrame(animate);
        } else {
            if (callback) callback();
        }
    }

    requestAnimationFrame(animate);
}

// Capture current marble positions for change detection
function captureMarblePositions() {
    if (!gameState || !gameState.players) return null;

    const positions = {};
    for (let player of gameState.playerOrder) {
        if (!gameState.players[player]) continue;
        positions[player] = {};
        const marbles = gameState.players[player].marbles;
        for (let marbleId in marbles) {
            const marble = marbles[marbleId];
            positions[player][marbleId] = {
                location: marble.location,
                position: marble.position
            };
        }
    }
    return positions;
}

// Detect what marbles moved between old and new positions
function detectMarbleChanges(oldPositions, newPositions) {
    if (!oldPositions || !newPositions) return [];

    const changes = [];

    for (let player in newPositions) {
        if (!oldPositions[player]) continue;

        for (let marbleId in newPositions[player]) {
            const oldMarble = oldPositions[player][marbleId];
            const newMarble = newPositions[player][marbleId];

            if (!oldMarble) continue;

            // Check if position changed
            if (oldMarble.location !== newMarble.location ||
                oldMarble.position !== newMarble.position) {
                changes.push({
                    player,
                    marbleId,
                    from: { location: oldMarble.location, position: oldMarble.position },
                    to: { location: newMarble.location, position: newMarble.position }
                });
            }
        }
    }

    return changes;
}

// ---------- Move animation queue ----------
// Every game update that moves marbles becomes one entry. Entries play one after another,
// so a quick second move (like the back half of a 9) never skips its animation.

const marbleKey = c => `${c.player}-${c.marbleId}`;

let animationRun = 0; // bumped on reset, so leftover callbacks from before it do nothing

function resetAnimations() {
    animationRun++;
    reshuffleShowing = false;
    dealing = null;
    moveCountMarble = null;
    animationQueue = [];
    currentAnimation = null;
    animationHidden = [];
    isAnimating = false;
    pendingTurnGlow = false;
    if (animationSafetyTimer) clearTimeout(animationSafetyTimer);
    animationSafetyTimer = null;
    while (animLayer.firstChild) animLayer.firstChild.remove();
}

// A stand-in marble drawn where the real one was, until its animation moves it
function makeGhostMarble(change) {
    const pos = getMarbleVisualPosition(change.from.location, change.from.position, change.player);
    const el = createAnimatedMarble(getPlayerColor(change.player), pos.x, pos.y);
    animLayer.appendChild(el);
    return el;
}

// How long the played card is on show before its marble starts moving
const CARD_LEAD_MS = 800;

function queueAnimation(changes, isJoker, card = null) {
    // A marble already waiting in an earlier entry gets its stand-in when its own entry starts
    const busy = new Set();
    if (currentAnimation) currentAnimation.changes.forEach(c => busy.add(marbleKey(c)));
    animationQueue.forEach(e => e.changes.forEach(c => busy.add(marbleKey(c))));

    const entry = { changes, isJoker, card, ghosts: {} };
    changes.forEach(c => {
        if (!busy.has(marbleKey(c))) entry.ghosts[marbleKey(c)] = makeGhostMarble(c);
    });
    animationQueue.push(entry);
    animationHidden = animationHidden.concat(changes);
    if (!isAnimating) runNextAnimation();
}

function runNextAnimation() {
    const entry = animationQueue.shift();
    if (!entry) {
        isAnimating = false;
        currentAnimation = null;
        animationHidden = [];
        renderBoard();
        if (pendingTurnGlow) {
            pendingTurnGlow = false;
            showTurnNow();
        }
        return;
    }
    isAnimating = true;
    currentAnimation = entry;
    entry.changes.forEach(c => {
        if (!entry.ghosts[marbleKey(c)]) entry.ghosts[marbleKey(c)] = makeGhostMarble(c);
    });

    let finished = false;
    let leadTimer = null;
    const run = animationRun;
    const finish = () => {
        if (finished || run !== animationRun) return;
        finished = true;
        clearTimeout(animationSafetyTimer);
        clearTimeout(leadTimer);
        Object.values(entry.ghosts).forEach(g => g.remove());
        animationHidden = animationHidden.filter(c => !entry.changes.includes(c));
        currentAnimation = null;
        if (animationQueue.length > 0) renderBoard(); // show this move's result before the next one
        runNextAnimation();
    };
    // Never let a stuck animation freeze the game
    animationSafetyTimer = setTimeout(finish, 10000);
    if (entry.deal) {
        leadTimer = setTimeout(() => { if (!finished && run === animationRun) playOpeningDeal(finish); }, 350);
    } else if (entry.reshuffle) {
        leadTimer = setTimeout(() => { if (!finished && run === animationRun) playReshuffle(entry.reshuffle, finish); }, entry.delayMs || 0);
    } else if (entry.card) {
        // First everyone sees the card, then the marble moves
        showPlayedCard(entry.card.seat, entry.card.label, entry.card.fromRect);
        leadTimer = setTimeout(() => { if (!finished && run === animationRun) playMoveEntry(entry, finish); }, CARD_LEAD_MS);
    } else {
        playMoveEntry(entry, finish);
    }
}

// ============ OPENING DEAL ============
// At the start of a game the cards go out one at a time, clockwise from whoever goes first,
// until everyone has 5 (about 3.5 seconds). Yours fly into your hand and turn face up; the
// others fly to that player's side. Play waits for it, computer players too (see bots.js).
// (The server has already dealt the hands; this only shows it.)
const DEAL_GAP_MS = 140;   // between cards
const DEAL_FLY_MS = 380;   // one card's flight

function playOpeningDeal(done) {
    const finishDeal = () => {
        dealing = null;
        renderHand();
        updateStatusLine();
        done();
    };
    if (document.hidden || !gameState || !dealing) { finishDeal(); return; }
    const run = animationRun;
    const order = [];
    const startIndex = gameState.currentPlayerIndex;
    const seats = gameState.playerOrder.map((_, i) => gameState.playerOrder[(startIndex + i) % gameState.playerOrder.length]);
    const handSize = seat => (gameState.players[seat] ? gameState.players[seat].hand.length : 0);
    for (let round = 0; round < 5; round++) seats.forEach(seat => { if (round < handSize(seat)) order.push({ seat, round }); });
    updateStatusLine();
    sfx('deal');

    order.forEach((card, i) => {
        setTimeout(() => {
            if (run !== animationRun || !dealing) return;
            dealing.remaining = Math.max(0, dealing.remaining - 1);
            renderBoard(); // deck count goes down
            sfx('draw');
            if (card.seat === myPosition) dealToMe(card.round, run);
            else dealToSeat(card.seat);
        }, i * DEAL_GAP_MS);
    });
    setTimeout(() => { if (run === animationRun) finishDeal(); }, (order.length - 1) * DEAL_GAP_MS + DEAL_FLY_MS + 150);
}

// A card back flies from the deck to another player's side and tucks away there
function dealToSeat(seat) {
    const to = reshuffleSource(seat);
    const el = cardBack();
    animLayer.appendChild(el);
    const spin = (Math.random() - 0.5) * 50;
    const t0 = performance.now();
    function frame(now) {
        const p = Math.min(1, (now - t0) / DEAL_FLY_MS);
        const e = 1 - Math.pow(1 - p, 3);
        const x = 400 + (to.x - 400) * e, y = 400 + (to.y - 400) * e;
        el.setAttribute('transform', `translate(${x} ${y}) rotate(${spin * e}) scale(${1 - 0.35 * e})`);
        el.setAttribute('opacity', p < 0.75 ? 1 : 1 - (p - 0.75) / 0.25);
        if (p < 1) requestAnimationFrame(frame); else el.remove();
    }
    requestAnimationFrame(frame);
}

// A card flies from the deck into its spot in your hand and turns face up
function dealToMe(index, run) {
    const reveal = () => {
        if (run !== animationRun || !dealing) return;
        dealing.myShown = Math.max(dealing.myShown, index + 1);
        const el = playerHand.children[index];
        if (el) {
            el.classList.remove('card-incoming');
            if (el.animate) el.animate([{ transform: 'scale(1.12)' }, { transform: 'scale(1)' }], { duration: 220, easing: 'ease-out' });
        }
    };
    const slot = playerHand.children[index];
    const ctm = gameBoard.getScreenCTM();
    if (!slot || !ctm || !document.body.animate) { setTimeout(reveal, DEAL_FLY_MS); return; }
    const deck = new DOMPoint(400, 400).matrixTransform(ctm);
    const target = slot.getBoundingClientRect();
    const flyer = document.createElement('div');
    flyer.className = 'flying-card';
    flyer.style.width = target.width + 'px';
    flyer.style.height = target.height + 'px';
    flyer.style.left = target.left + 'px';
    flyer.style.top = target.top + 'px';
    document.body.appendChild(flyer);
    const sx = deck.x - (target.left + target.width / 2);
    const sy = deck.y - (target.top + target.height / 2);
    const s = Math.max(0.3, (80 * ctm.a) / target.width);
    flyer.animate([
        { transform: `translate(${sx}px, ${sy}px) scale(${s}) rotate(-10deg)` },
        { transform: 'translate(0, 0) scale(1) rotate(0deg)' }
    ], { duration: DEAL_FLY_MS, easing: 'cubic-bezier(0.2, 0.7, 0.3, 1)' }).onfinish = () => {
        flyer.remove();
        reveal();
    };
}

// ============ RESHUFFLE ============
// When someone needs a card and the deck is empty, every player's played cards stream into the
// middle, the deck shuffles, and play waits for it (it's a step in the animation queue, which
// blocks taps; computer players wait too, see bots.js). About 2.4 seconds.

const RESHUFFLE_STREAM_MS = 1050;
const RESHUFFLE_SHUFFLE_MS = 1050;
const RESHUFFLE_SETTLE_MS = 250;

function queueReshuffle(info, afterACard) {
    reshuffleShowing = true;
    // With no marble move ahead of it (a thrown-away card), give that card a moment first
    animationQueue.push({ changes: [], ghosts: {}, reshuffle: info, delayMs: afterACard ? 700 : 0 });
    if (!isAnimating) runNextAnimation();
}

// An empty deck: just a dashed outline where it sits
function showDeckAsEmpty(deckRect, ...patterns) {
    deckRect.setAttribute('fill', 'rgba(0,0,0,0.15)');
    deckRect.setAttribute('stroke', 'rgba(255,255,255,0.45)');
    deckRect.setAttribute('stroke-dasharray', '8 6');
    patterns.forEach(p => p && p.setAttribute('opacity', '0'));
}

function cardBack(w = 56, h = 76) {
    const g = createSVGElement('g', {});
    g.appendChild(createSVGElement('rect', { x: -w / 2, y: -h / 2, width: w, height: h, rx: 6, fill: '#c0392b', stroke: '#7b241c', 'stroke-width': 2 }));
    g.appendChild(createSVGElement('rect', { x: -w / 2 + 7, y: -h / 2 + 7, width: w - 14, height: h - 14, rx: 4, fill: 'none', stroke: '#ecf0f1', 'stroke-width': 1.5 }));
    return g;
}

// Where a player's cards come from: their side of the board, just inside the edge
function reshuffleSource(seat) {
    const diff = (gameState.playerOrder.indexOf(seat) - gameState.playerOrder.indexOf(myPosition) + 4) % 4;
    if (diff === 0) return { x: 400, y: 740 };
    if (diff === 2) return { x: 400, y: 60 };
    if (diff === 1) return { x: 60, y: 400 };
    return { x: 740, y: 400 };
}

function playReshuffle(info, done) {
    // A hidden or locked phone skips straight to the result
    if (document.hidden || !gameState) {
        reshuffleShowing = false;
        done();
        return;
    }
    reshuffleShowing = true;
    renderBoard(); // the deck drawn empty and its count hidden, under the animation
    updateStatusLine();
    const run = animationRun;
    const C = { x: 400, y: 400 };
    const ease = t => (t < 0.5 ? 2 * t * t : 1 - Math.pow(-2 * t + 2, 2) / 2);
    const layer = createSVGElement('g', { class: 'reshuffle', 'pointer-events': 'none' });
    animLayer.appendChild(layer);
    animLayer.querySelectorAll('.played-card').forEach(el => el.remove()); // they're part of the reshuffle now

    // "Shuffling…" where the card count goes
    const caption = createSVGElement('text', {
        x: C.x, y: C.y + 70, 'text-anchor': 'middle', 'font-size': 18, 'font-weight': 'bold',
        fill: '#FFD700', stroke: '#000', 'stroke-width': 1
    });
    caption.textContent = 'Shuffling…';

    // The pile in the middle: two halves that split apart and riffle back together
    const pile = createSVGElement('g', { opacity: 0 });
    const halves = [cardBack(80, 100), cardBack(80, 100)];
    halves.forEach(h => pile.appendChild(h));
    layer.appendChild(pile);
    layer.appendChild(caption);

    // Cards flying in from each player (a few per player, more if they played more)
    const flyers = [];
    const seats = gameState.playerOrder.filter(seat => (info.fromSeats || {})[seat] > 0);
    seats.forEach(seat => {
        const n = Math.max(2, Math.min(6, Math.round(info.fromSeats[seat] / 5)));
        const from = reshuffleSource(seat);
        for (let i = 0; i < n; i++) {
            const el = cardBack();
            el.setAttribute('opacity', 0);
            layer.insertBefore(el, pile);
            const start = (i / n) * (RESHUFFLE_STREAM_MS - 450);
            flyers.push({ el, from, start, spin: (Math.random() - 0.5) * 160, landed: false });
        }
    });
    if (flyers.length === 0) flyers.push({ el: cardBack(), from: { x: 400, y: 740 }, start: 0, spin: 0, landed: false });
    sfx('draw');

    const t0 = performance.now();
    let shuffleSounds = 0;
    function frame(now) {
        if (run !== animationRun) { layer.remove(); return; }
        const t = now - t0;

        // 1. Stream in
        flyers.forEach(f => {
            const p = Math.max(0, Math.min(1, (t - f.start) / 450));
            if (p <= 0) return;
            if (p >= 1) {
                if (!f.landed) { f.landed = true; f.el.remove(); pile.setAttribute('opacity', 1); }
                return;
            }
            const e = ease(p);
            const x = f.from.x + (C.x - f.from.x) * e;
            const y = f.from.y + (C.y - f.from.y) * e;
            f.el.setAttribute('opacity', Math.min(1, p * 4));
            f.el.setAttribute('transform', `translate(${x} ${y}) rotate(${f.spin * (1 - e)}) scale(${0.8 + 0.2 * e})`);
        });

        // 2. Shuffle: split apart and riffle together, twice
        const s = t - RESHUFFLE_STREAM_MS;
        let spread = 0, tilt = 0;
        if (s >= 0 && s < RESHUFFLE_SHUFFLE_MS) {
            const cycle = RESHUFFLE_SHUFFLE_MS / 2;
            const c = (s % cycle) / cycle;          // 0..1 within one split-and-riffle
            spread = Math.sin(c * Math.PI);         // out and back
            tilt = spread * 8;
            const cycleNo = Math.floor(s / cycle);
            if (c > 0.5 && shuffleSounds <= cycleNo) { shuffleSounds = cycleNo + 1; sfx('shuffle'); }
        }
        halves[0].setAttribute('transform', `translate(${C.x - spread * 48} ${C.y - spread * 6}) rotate(${-tilt})`);
        halves[1].setAttribute('transform', `translate(${C.x + spread * 48} ${C.y + spread * 6}) rotate(${tilt})`);

        // 3. Settle with a little bounce
        const u = t - RESHUFFLE_STREAM_MS - RESHUFFLE_SHUFFLE_MS;
        if (u >= 0) {
            const bounce = 1 + 0.08 * Math.sin(Math.min(1, u / RESHUFFLE_SETTLE_MS) * Math.PI);
            pile.setAttribute('transform', `translate(${C.x} ${C.y}) scale(${bounce}) translate(${-C.x} ${-C.y})`);
        }
        if (u >= RESHUFFLE_SETTLE_MS) {
            layer.remove();
            reshuffleShowing = false;
            done(); // ends the animation step, which redraws the board with the full deck and its new count
            updateStatusLine();
            return;
        }
        requestAnimationFrame(frame);
    }
    requestAnimationFrame(frame);
}

// b was sitting where a landed
function landedOn(a, b) {
    return a !== b && b.from.location === 'track' && a.to.location === 'track' && a.to.position === b.from.position;
}

function isBumpResult(c) {
    if (c.from.location !== 'track') return false;
    if (c.to.location === 'start') return true; // sent back to start
    const homeEntry = gameState.board[c.player] && gameState.board[c.player].homeEntry;
    return c.to.location === 'track' && c.to.position === homeEntry; // partner bumped to their home entrance
}

function playMoveEntry(entry, done) {
    const changes = entry.changes;
    let victims = changes.filter(b => isBumpResult(b) && changes.some(a => landedOn(a, b)));
    let movers = changes.filter(c => !victims.includes(c));
    if (movers.length === 0) { movers = changes; victims = []; } // should never happen; just play everything

    let remaining = changes.length;
    const started = new Set();
    const oneDone = () => { if (--remaining <= 0) done(); };

    // When a marble lands on someone, they go flying only once it actually arrives
    function hitWhoWasThere(attacker) {
        const hit = victims.filter(v => !started.has(v) && landedOn(attacker, v));
        if (hit.length > 0) {
            const at = getMarbleVisualPosition('track', attacker.to.position, attacker.player);
            sfx('hit');
            rippleAt(at.x, at.y, '#ffffff', true);
            if (navigator.vibrate && hit.some(v => v.player === myPosition)) navigator.vibrate(60);
        }
        hit.forEach(v => {
            started.add(v);
            animateBumped(v, entry.ghosts[marbleKey(v)], () => {
                hitWhoWasThere(v); // a bumped partner can bump whoever is on their home entrance
                oneDone();
            });
        });
    }

    movers.forEach(m => {
        started.add(m);
        animateMover(m, entry.ghosts[marbleKey(m)], entry.isJoker, () => {
            hitWhoWasThere(m);
            oneDone();
        });
    });

    // Anyone left over (shouldn't happen) still gets moved
    const leftover = victims.filter(v => !changes.some(a => landedOn(a, v)));
    leftover.forEach(v => { started.add(v); animateBumped(v, entry.ghosts[marbleKey(v)], oneDone); });
}

// Board points a marble passes through, one per space, for an ordinary move
function getStepPoints(change) {
    const { from, to, player } = change;
    const rotationOffset = getRotationOffset();
    const trackPoint = p => getSquarePosition(p, 400, 400, 680, rotationOffset);
    const homePoint = i => getMarbleVisualPosition('home', i, player);

    if (from.location === 'track' && to.location === 'track') {
        const fwd = (to.position - from.position + 72) % 72;
        const bwd = (from.position - to.position + 72) % 72;
        return getTrackPath(from.position, to.position, fwd <= bwd ? 'forward' : 'backward').map(trackPoint);
    }
    if (from.location === 'track' && to.location === 'home') {
        const homeEntry = gameState.board[player].homeEntry;
        const points = getTrackPath(from.position, homeEntry, 'forward').map(trackPoint);
        for (let i = 0; i <= to.position; i++) points.push(homePoint(i));
        return points;
    }
    if (from.location === 'home' && to.location === 'home') {
        const points = [];
        for (let i = from.position; i <= to.position; i++) points.push(homePoint(i));
        return points;
    }
    return null;
}

// The marble the card moved
function animateMover(change, marble, isJoker, done) {
    const endPos = getMarbleVisualPosition(change.to.location, change.to.position, change.player);
    const steps = isJoker ? null : getStepPoints(change);
    const land = () => {
        if (change.to.location === 'home') {
            sfx('home');
            rippleAt(endPos.x, endPos.y, '#FFD700', true);
        } else {
            rippleAt(endPos.x, endPos.y, getPlayerColor(change.player));
        }
        done();
    };
    if (steps && steps.length >= 2) {
        animateAlongPoints(marble, steps, land);
        return;
    }
    // Coming out of start, or a Joker jump: one smooth leap
    const startPos = getMarbleVisualPosition(change.from.location, change.from.position, change.player);
    sfx(change.from.location === 'start' && !isJoker ? 'enter' : 'bump');
    animateDirectLine(marble, startPos, endPos, land);
}

// A marble that was landed on
function animateBumped(change, marble, done) {
    const startPos = getMarbleVisualPosition(change.from.location, change.from.position, change.player);
    const endPos = getMarbleVisualPosition(change.to.location, change.to.position, change.player);
    if (change.to.location === 'start') {
        sfx('knock');
        rippleAt(startPos.x, startPos.y, '#ff5252', true);
        marble.classList.add('knocked');
    } else {
        sfx('bump');
    }
    animateDirectLine(marble, startPos, endPos, () => {
        rippleAt(endPos.x, endPos.y, change.to.location === 'start' ? '#ff5252' : getPlayerColor(change.player));
        done();
    });
}

// ---------- Card animations ----------

const SUIT_SYMBOLS = { hearts: '♥', diamonds: '♦', clubs: '♣', spades: '♠' };

// Same text the move log uses, e.g. "9♠" or "Joker"
function cardLabel(card) {
    return `${card.value}${SUIT_SYMBOLS[card.suit] || ''}`;
}

// Where a seat's cards come from, in board units (just off that side of the board)
function seatEdgePoint(seat) {
    const diff = (gameState.playerOrder.indexOf(seat) - gameState.playerOrder.indexOf(myPosition) + 4) % 4;
    if (diff === 0) return { x: 400, y: 880, rot: 0 };
    if (diff === 2) return { x: 400, y: -80, rot: 180 };
    if (diff === 1) return { x: -80, y: 400, rot: 90 };
    return { x: 880, y: 400, rot: -90 };
}

// Where a played card sits: in the gap between the deck (80x100 in the middle) and that player's side of the board
function playedCardRestPoint(seat) {
    const diff = (gameState.playerOrder.indexOf(seat) - gameState.playerOrder.indexOf(myPosition) + 4) % 4;
    if (diff === 0) return { x: 400, y: 532 }; // below the deck and its card count
    if (diff === 2) return { x: 400, y: 292 };
    if (diff === 1) return { x: 312, y: 400 };
    return { x: 488, y: 400 };
}

// Board units for a point on the screen
function screenToBoard(x, y) {
    const ctm = gameBoard.getScreenCTM();
    if (!ctm) return null;
    return new DOMPoint(x, y).matrixTransform(ctm.inverse());
}

// The card someone just played flies from their hand to beside the deck, on their side, for everyone to see.
// A thrown-away card goes to the same spot, but tumbles on the way and lands crooked, with a sad sound.
function showPlayedCard(seat, label, fromRect, discarded = false) {
    if (!gameState || !label) return;
    const isJoker = /joker/i.test(label);
    const isRed = /[♥♦]/.test(label);
    const value = label.replace(/[♥♦♣♠]/g, '');
    const suit = (label.match(/[♥♦♣♠]/) || [''])[0];

    let start = seatEdgePoint(seat);
    if (fromRect && fromRect.width) {
        const p = screenToBoard(fromRect.left + fromRect.width / 2, fromRect.top + fromRect.height / 2);
        if (p) start = { x: p.x, y: p.y, rot: 0 };
    }

    const W = 70, H = 98;
    animLayer.querySelectorAll(`.played-card[data-seat="${seat}"]`).forEach(el => el.remove()); // one card per player at a time
    const g = createSVGElement('g', { class: 'played-card' + (discarded ? ' discarded-card' : ''), 'data-seat': seat });
    g.appendChild(createSVGElement('rect', {
        x: -W / 2, y: -H / 2, width: W, height: H, rx: 8,
        fill: '#ffffff', stroke: getPlayerColor(seat), 'stroke-width': 5
    }));
    const textColor = isJoker ? '#8e44ad' : (isRed ? '#e74c3c' : '#2c3e50');
    const valueText = createSVGElement('text', {
        x: 0, y: isJoker ? 6 : -4, 'text-anchor': 'middle',
        'font-size': isJoker ? 19 : (value.length > 2 ? 22 : 32), 'font-weight': 'bold', fill: textColor
    });
    valueText.textContent = isJoker ? 'JOKER' : value;
    g.appendChild(valueText);
    if (suit) {
        const suitText = createSVGElement('text', { x: 0, y: 32, 'text-anchor': 'middle', 'font-size': 28, fill: textColor });
        suitText.textContent = suit;
        g.appendChild(suitText);
    }
    animLayer.appendChild(g);
    gameBoard.style.overflow = 'visible';
    sfx(discarded ? 'discard' : 'play');

    // It rests beside the deck, on the side of whoever played it
    const rest = playedCardRestPoint(seat);
    const flyMs = discarded ? 800 : 450, holdMs = 1800, fadeMs = 400;
    const spin = discarded ? 540 : 0;   // a turn and a half while it flies
    const tilt = discarded ? 14 : 0;    // and it lands crooked
    const t0 = performance.now();
    function frame(now) {
        const t = now - t0;
        let x = rest.x, y = rest.y, rot = tilt, scale = 1, opacity = 1;
        if (t < flyMs) {
            const p = 1 - Math.pow(1 - t / flyMs, 3);
            x = start.x + (rest.x - start.x) * p;
            y = start.y + (rest.y - start.y) * p;
            rot = start.rot * (1 - p) + spin * (1 - p) + tilt * p;
            scale = 0.7 + 0.3 * p;
        } else if (t > flyMs + holdMs) {
            const p = Math.min((t - flyMs - holdMs) / fadeMs, 1);
            opacity = 1 - p;
            scale = 1 - 0.1 * p;
        }
        g.setAttribute('transform', `translate(${x}, ${y}) rotate(${rot}) scale(${scale})`);
        g.setAttribute('opacity', opacity);
        if (t < flyMs + holdMs + fadeMs && g.isConnected !== false) {
            requestAnimationFrame(frame);
        } else {
            g.remove();
        }
    }
    requestAnimationFrame(frame);
}

// After you play: the cards to the right slide over, the last spot stays empty for a moment,
// then a new card flies from the deck into it. Only you see this.
function animateNewCard(playedIndex, oldRects) {
    const cards = Array.from(playerHand.children);
    const newIndex = cards.length - 1;
    if (newIndex < 0) return;

    // Slide the cards that moved over from where they were
    for (let i = playedIndex; i < newIndex; i++) {
        const el = cards[i];
        const old = oldRects[i + 1];
        if (!el || !old) continue;
        const dx = old.left - el.getBoundingClientRect().left;
        if (Math.abs(dx) < 1 || !el.animate) continue;
        el.animate([{ translate: `${dx}px 0` }, { translate: '0 0' }], { duration: 350, easing: 'cubic-bezier(0.2, 0.8, 0.2, 1)' });
    }

    dealState = { index: newIndex };
    if (cards[newIndex]) cards[newIndex].classList.add('card-incoming');

    setTimeout(() => {
        if (!dealState || dealState.index !== newIndex) return;
        const slot = playerHand.children[newIndex];
        const ctm = gameBoard.getScreenCTM();
        const reveal = () => {
            dealState = null;
            const el = playerHand.children[newIndex];
            if (el) el.classList.remove('card-incoming');
        };
        if (!slot || !ctm || !document.body.animate) { reveal(); return; }

        const deck = new DOMPoint(400, 400).matrixTransform(ctm);
        const deckW = 80 * ctm.a, deckH = 100 * ctm.a;
        const target = slot.getBoundingClientRect();
        const flyer = document.createElement('div');
        flyer.className = 'flying-card';
        flyer.style.width = target.width + 'px';
        flyer.style.height = target.height + 'px';
        flyer.style.left = target.left + 'px';
        flyer.style.top = target.top + 'px';
        document.body.appendChild(flyer);
        sfx('draw');
        const sx = deck.x - (target.left + target.width / 2);
        const sy = deck.y - (target.top + target.height / 2);
        const s = Math.max(0.3, deckW / target.width);
        flyer.animate([
            { transform: `translate(${sx}px, ${sy}px) scale(${s}, ${deckH / target.height}) rotate(-8deg)` },
            { transform: 'translate(0, 0) scale(1) rotate(0deg)' }
        ], { duration: 480, easing: 'cubic-bezier(0.2, 0.7, 0.3, 1)' }).onfinish = () => {
            flyer.remove();
            reveal();
        };
    }, 700);
}

// ============ END ANIMATION HELPERS ============

function renderBoard() {
    // While moves are playing out, moving marbles are drawn by the animation layer
    if (isAnimating) {
        renderBoardWithHiddenMarbles(animationHidden);
        return;
    }
    const svg = gameBoard;
    svg.innerHTML = '';
    
    const defs = createSVGElement('defs', {});
    const filter = createSVGElement('filter', { id: 'goldGlow', x: '-50%', y: '-50%', width: '200%', height: '200%' });
    const feGaussianBlur = createSVGElement('feGaussianBlur', { stdDeviation: '3', result: 'coloredBlur' });
    const feFlood = createSVGElement('feFlood', { 'flood-color': '#FFD700', 'flood-opacity': '0.8' });
    const feComposite = createSVGElement('feComposite', { in2: 'coloredBlur', operator: 'in' });
    const feMerge = createSVGElement('feMerge', {});
    const feMergeNode1 = createSVGElement('feMergeNode', {});
    const feMergeNode2 = createSVGElement('feMergeNode', { in: 'SourceGraphic' });
    feMerge.appendChild(feMergeNode1);
    feMerge.appendChild(feMergeNode2);
    filter.appendChild(feGaussianBlur);
    filter.appendChild(feFlood);
    filter.appendChild(feComposite);
    filter.appendChild(feMerge);
    defs.appendChild(filter);
    svg.appendChild(defs);
    
    const centerX = 400;
    const centerY = 400;
    const squareSize = 680;
    const marbleRadius = 12;
    
    const rotationOffset = getRotationOffset();

    let validDestinations = [];
    if (splitMoveState && splitMoveState.awaitingDestination && splitMoveState.firstMarbleId) {
        const maxSpaces = splitMoveState.cardType === 7 ? 7 : 8;
        const owner = splitMoveState.firstMarbleOwner || myPosition;
        validDestinations = getValidDestinations(
            owner,
            splitMoveState.firstMarbleId,
            maxSpaces,
            'forward'
        );

        const rawCount = validDestinations.length;

        // Bug 1 Fix: If only 1 moveable marble for 7 card, must use all 7 spaces
        if (splitMoveState.cardType === 7) {
            const moveableCount = countMoveableMarbles().count;
            if (moveableCount === 1) {
                validDestinations = validDestinations.filter(d => d.spaces === 7);
            } else {
                // Bug 3 Fix: Filter destinations where split can be completed
                validDestinations = validDestinations.filter(d =>
                    canComplete7CardSplit(
                        owner,
                        splitMoveState.firstMarbleId,
                        d.spaces
                    )
                );
            }
            console.log(`[RENDER-DEST] 7-card: marble ${owner}/${splitMoveState.firstMarbleId}, raw=${rawCount}, filtered=${validDestinations.length}, moveableCount=${moveableCount}`, validDestinations.map(d => `${d.type}@${d.type==='home'?d.homeIndex:d.position}(${d.spaces}sp)`));
        } else if (splitMoveState.cardType === 9) {
            // Bug 4 Fix: Filter destinations where backward move can be completed
            validDestinations = validDestinations.filter(d =>
                canComplete9CardSplit(
                    owner,
                    splitMoveState.firstMarbleId,
                    d.spaces
                )
            );
            console.log(`[RENDER-DEST] 9-card: marble ${owner}/${splitMoveState.firstMarbleId}, raw=${rawCount}, filtered=${validDestinations.length}`, validDestinations.map(d => `${d.type}@${d.type==='home'?d.homeIndex:d.position}(${d.spaces}sp)`));
        }
    } else if (splitMoveState && splitMoveState.awaitingSecondDestination && splitMoveState.secondMarbleValidDests) {
        // Show valid destinations for second marble in 7 card split
        validDestinations = splitMoveState.secondMarbleValidDests;
    }
    
    let homeChoiceHighlights = null;
    if (homeChoiceState) {
        homeChoiceHighlights = homeChoiceState;
    }
    
    for (let i = 0; i < 72; i++) {
        const pos = getSquarePosition(i, centerX, centerY, squareSize, rotationOffset);
        
        const isValidDest = validDestinations.some(d => d.type === 'track' && d.position === i);
        const isHomeChoiceDest = homeChoiceHighlights && homeChoiceHighlights.canPassHome && 
            homeChoiceHighlights.trackDest === i;
        
        let fillColor = '#e0e0e0';
        if (isValidDest || isHomeChoiceDest) {
            fillColor = '#90EE90';
        }
        
        const circle = createSVGElement('circle', {
            cx: pos.x,
            cy: pos.y,
            r: 15,
            fill: fillColor,
            stroke: '#333',
            'stroke-width': 2,
            'data-track-position': i
        });
        
        if (isValidDest) {
            circle.style.cursor = 'pointer';
            circle.setAttribute('data-tap-dest', '1');
            const destData = validDestinations.find(d => d.type === 'track' && d.position === i);
            circle.addEventListener('click', () => onDestinationClick(destData));
        } else if (isHomeChoiceDest) {
            circle.style.cursor = 'pointer';
            circle.setAttribute('data-tap-dest', '1');
            circle.addEventListener('click', () => onHomeChoiceClick(false));
        }
        
        svg.appendChild(circle);

        const marbleData = getMarbleAtTrackPosition(i);
        if (marbleData) {
            const hitArea = createSVGElement('circle', {
                cx: pos.x,
                cy: pos.y,
                r: marbleRadius + 8,
                fill: 'transparent',
                class: 'marble-hit-area',
                style: 'cursor: pointer;',
                'data-owner': marbleData.player,
                'data-marble': marbleData.marbleId
            });
            hitArea.addEventListener('click', (e) => {
                e.stopPropagation();
                onMarbleClick(marbleData.player, marbleData.marbleId);
            });
            svg.appendChild(hitArea);
            
            const marble = createSVGElement('circle', {
                cx: pos.x,
                cy: pos.y,
                r: marbleRadius,
                fill: getPlayerColor(marbleData.player),
                stroke: '#000',
                'stroke-width': 2,
                class: 'marble',
                'pointer-events': 'none'
            });
            svg.appendChild(marble);
        }
    }
    
    const positions = ['Seat1', 'Seat2', 'Seat3', 'Seat4'];
    positions.forEach((pos) => {
        if (!gameState.players[pos]) return;
        
        const trackEntry = gameState.board[pos].trackEntry;
        const homeEntry = gameState.board[pos].homeEntry;
        const playerFinished = isPlayerFinished(pos);
        
        const entryPos = getSquarePosition(trackEntry, centerX, centerY, squareSize, rotationOffset);
        const homeEntryPos = getSquarePosition(homeEntry, centerX, centerY, squareSize, rotationOffset);
        
        const homeInward = getPerpendicularInward(homeEntry, rotationOffset);
        const homeLeft = getLeftDirection(homeInward);
        
        const entryInward = getPerpendicularInward(trackEntry, rotationOffset);
        const entryLeft = getLeftDirection(entryInward);

        const startCenterX = entryPos.x + entryInward.x * 65;
        const startCenterY = entryPos.y + entryInward.y * 65;

        const crossSpacing = 30;
        const crossOffsets = [
            { inward: 0, left: 0 },
            { inward: crossSpacing, left: 0 },
            { inward: 0, left: crossSpacing },
            { inward: 0, left: -crossSpacing },
            { inward: -crossSpacing, left: 0 }
        ];
        
        // Use turnGlowPlayerIndex for the turn glow (delays during animations)
        const visualTurnIndex = turnGlowPlayerIndex !== null ? turnGlowPlayerIndex : gameState.currentPlayerIndex;
        const visualCurrentPlayer = gameState.playerOrder[visualTurnIndex];
        const isCurrentPlayer = pos === visualCurrentPlayer;

        for (let i = 0; i < 5; i++) {
            const offset = crossOffsets[i];
            const startX = startCenterX + entryInward.x * offset.inward + entryLeft.x * offset.left;
            const startY = startCenterY + entryInward.y * offset.inward + entryLeft.y * offset.left;

            const startCircle = createSVGElement('circle', {
                cx: startX,
                cy: startY,
                r: 15,
                fill: 'transparent',
                stroke: getPlayerColor(pos),
                'stroke-width': 2
            });
            svg.appendChild(startCircle);

            if (gameState.board[pos].start[i].marble) {
                const hitArea = createSVGElement('circle', {
                    cx: startX,
                    cy: startY,
                    r: marbleRadius + 8,
                    fill: 'transparent',
                    class: 'marble-hit-area',
                    style: 'cursor: pointer;',
                    'data-owner': pos,
                    'data-marble': `marble${i}`
                });
                hitArea.addEventListener('click', () => onMarbleClick(pos, `marble${i}`));
                svg.appendChild(hitArea);
                
                const marble = createSVGElement('circle', {
                    cx: startX,
                    cy: startY,
                    r: marbleRadius,
                    fill: getPlayerColor(pos),
                    stroke: '#000',
                    'stroke-width': 2,
                    class: 'marble',
                    'pointer-events': 'none'
                });
                svg.appendChild(marble);
            }
        }
        
        const homeSpacing = squareSize / 18; // Match track spacing
        const homeStartOffset = homeSpacing;

        const homeOffsets = [
            { inward: homeStartOffset, left: 0 },
            { inward: homeStartOffset + homeSpacing, left: 0 },
            { inward: homeStartOffset + homeSpacing * 2, left: 0 },
            { inward: homeStartOffset + homeSpacing * 2, left: homeSpacing },
            { inward: homeStartOffset + homeSpacing * 3, left: homeSpacing }
        ];
        
        for (let i = 0; i < 5; i++) {
            const offset = homeOffsets[i];
            const homeX = homeEntryPos.x + homeInward.x * offset.inward + homeLeft.x * offset.left;
            const homeY = homeEntryPos.y + homeInward.y * offset.inward + homeLeft.y * offset.left;
            
            const isValidHomeDest = validDestinations.some(d => d.type === 'home' && d.homeIndex === i && d.marbleOwner === pos);
            const isHomeChoiceHome = homeChoiceHighlights && 
                homeChoiceHighlights.canEnterHome && 
                homeChoiceHighlights.homeIndex === i &&
                homeChoiceHighlights.marbleOwner === pos;
            
            const homeCircle = createSVGElement('circle', {
                cx: homeX,
                cy: homeY,
                r: 15,
                fill: (isValidHomeDest || isHomeChoiceHome) ? '#90EE90' : 'transparent',
                stroke: playerFinished ? '#FFD700' : getPlayerColor(pos),
                'stroke-width': playerFinished ? 4 : 3,
                filter: playerFinished ? 'url(#goldGlow)' : '',
                'data-home-position': i,
                'data-home-player': pos
            });
            
            if (isValidHomeDest) {
                homeCircle.style.cursor = 'pointer';
                homeCircle.setAttribute('data-tap-dest', '1');
                const destData = validDestinations.find(d => d.type === 'home' && d.homeIndex === i && d.marbleOwner === pos);
                homeCircle.addEventListener('click', () => onDestinationClick(destData));
            } else if (isHomeChoiceHome) {
                homeCircle.style.cursor = 'pointer';
                homeCircle.setAttribute('data-tap-dest', '1');
                homeCircle.addEventListener('click', () => onHomeChoiceClick(true));
            }
            
            svg.appendChild(homeCircle);

            // Use marble objects as source of truth for rendering
            if (isHomePositionOccupied(pos, i)) {
                const marbleId = getMarbleIdAtHomePosition(pos, i);
                
                if (marbleId) {
                    const hitArea = createSVGElement('circle', {
                        cx: homeX,
                        cy: homeY,
                        r: marbleRadius + 8,
                        fill: 'transparent',
                        class: 'marble-hit-area',
                        style: 'cursor: pointer;',
                        'data-owner': pos,
                        'data-marble': marbleId
                    });
                    hitArea.addEventListener('click', () => onMarbleClick(pos, marbleId));
                    svg.appendChild(hitArea);
                    
                    const marble = createSVGElement('circle', {
                        cx: homeX,
                        cy: homeY,
                        r: marbleRadius,
                        fill: getPlayerColor(pos),
                        stroke: '#000',
                        'stroke-width': 2,
                        class: 'marble',
                        'pointer-events': 'none'
                    });
                    svg.appendChild(marble);
                }
            }
        }
        
        // Display player name at viewport edge for maximum board space
        if (gameState.players[pos]) {
            // Determine rotation and position based on relative seat
            const seatIndex = gameState.playerOrder.indexOf(pos);
            const mySeatIndex = gameState.playerOrder.indexOf(myPosition);
            const relativeSeatDiff = (seatIndex - mySeatIndex + 4) % 4;

            let labelX, labelY, textRotation = 0;

            if (relativeSeatDiff === 0) {
                // Bottom player (me) - position near bottom edge
                labelX = 400;
                labelY = 785;
            } else if (relativeSeatDiff === 2) {
                // Top player (across) - position near top edge
                labelX = 400;
                labelY = 15;
            } else if (relativeSeatDiff === 1) {
                // Left player - rotate 90° counter-clockwise, position near left edge
                labelX = 15;
                labelY = 400;
                textRotation = -90;
            } else {
                // Right player - rotate 90° clockwise, position near right edge
                labelX = 785;
                labelY = 400;
                textRotation = 90;
            }

            // Determine fill color: gold for current player or finished, otherwise player color
            let nameFill = getPlayerColor(pos);
            let nameFilter = '';
            if (isCurrentPlayer) {
                nameFill = '#FFD700';
                nameFilter = 'url(#goldGlow)';
            } else if (playerFinished) {
                nameFill = '#FFD700';
            }

            const nameLabel = createSVGElement('text', {
                'data-seat': pos,
                class: 'seat-name',
                x: labelX,
                y: labelY,
                'text-anchor': 'middle',
                'dominant-baseline': 'middle',
                fill: nameFill,
                'font-size': '20',
                'font-weight': 'bold',
                filter: nameFilter,
                transform: textRotation !== 0 ? `rotate(${textRotation}, ${labelX}, ${labelY})` : ''
            });
            nameLabel.textContent = seatLabelText(pos, playerFinished);
            if (gameState.players[pos].disconnected) nameLabel.setAttribute('opacity', '0.5');
            svg.appendChild(nameLabel);
        }
    });

    // Deck counter in center of board (empty until a reshuffle has played out; fuller while dealing)
    const deckCount = reshuffleShowing ? 0 : (gameState.deck ? gameState.deck.length : 0) + (dealing ? dealing.remaining : 0);

    // Draw deck background rectangle
    const deckRect = createSVGElement('rect', {
        x: centerX - 40,
        y: centerY - 50,
        width: 80,
        height: 100,
        rx: 8,
        fill: '#c0392b',
        stroke: '#922b21',
        'stroke-width': 3
    });
    svg.appendChild(deckRect);

    // Draw card back pattern (simple design)
    const pattern1 = createSVGElement('rect', {
        x: centerX - 30,
        y: centerY - 40,
        width: 60,
        height: 80,
        rx: 5,
        fill: 'none',
        stroke: '#ecf0f1',
        'stroke-width': 2
    });
    svg.appendChild(pattern1);

    const pattern2 = createSVGElement('rect', {
        x: centerX - 20,
        y: centerY - 30,
        width: 40,
        height: 60,
        rx: 3,
        fill: 'none',
        stroke: '#ecf0f1',
        'stroke-width': 2
    });
    svg.appendChild(pattern2);

    // Draw deck count text
    const deckCountText = createSVGElement('text', {
        x: centerX,
        y: centerY + 70,
        'text-anchor': 'middle',
        'font-size': '18',
        'font-weight': 'bold',
        fill: '#ffffff',
        stroke: '#000000',
        'stroke-width': '1'
    });
    deckCountText.textContent = `${deckCount} cards`;
    svg.appendChild(deckCountText);
    if (deckCount === 0) showDeckAsEmpty(deckRect, pattern1, pattern2);
    if (currentAnimation && currentAnimation.reshuffle) deckCountText.setAttribute('opacity', '0'); // "Shuffling…" is there

    drawActionableRings();
    shineMarbles(svg);
    drawMoveCounts();
    if (window.voiceChat) window.voiceChat.decorateBoard();
    svg.appendChild(animLayer);
}

// Render board but hide specific marbles (for animation)
function renderBoardWithHiddenMarbles(hiddenMarbles) {
    // hiddenMarbles is an array of { player, marbleId, from, to }
    // We need to hide marbles at their NEW positions (where gameState says they are)

    const hiddenSet = new Set();
    hiddenMarbles.forEach(h => {
        hiddenSet.add(`${h.player}-${h.marbleId}`);
    });

    const svg = gameBoard;
    svg.innerHTML = '';

    const defs = createSVGElement('defs', {});
    const filter = createSVGElement('filter', { id: 'goldGlow', x: '-50%', y: '-50%', width: '200%', height: '200%' });
    const feGaussianBlur = createSVGElement('feGaussianBlur', { stdDeviation: '3', result: 'coloredBlur' });
    const feFlood = createSVGElement('feFlood', { 'flood-color': '#FFD700', 'flood-opacity': '0.8' });
    const feComposite = createSVGElement('feComposite', { in2: 'coloredBlur', operator: 'in' });
    const feMerge = createSVGElement('feMerge', {});
    const feMergeNode1 = createSVGElement('feMergeNode', {});
    const feMergeNode2 = createSVGElement('feMergeNode', { in: 'SourceGraphic' });
    feMerge.appendChild(feMergeNode1);
    feMerge.appendChild(feMergeNode2);
    filter.appendChild(feGaussianBlur);
    filter.appendChild(feFlood);
    filter.appendChild(feComposite);
    filter.appendChild(feMerge);
    defs.appendChild(filter);
    svg.appendChild(defs);

    const centerX = 400;
    const centerY = 400;
    const squareSize = 680;
    const marbleRadius = 12;

    const rotationOffset = getRotationOffset();

    // Draw track circles (no destinations highlighted during animation)
    for (let i = 0; i < 72; i++) {
        const pos = getSquarePosition(i, centerX, centerY, squareSize, rotationOffset);

        const circle = createSVGElement('circle', {
            cx: pos.x,
            cy: pos.y,
            r: 15,
            fill: '#e0e0e0',
            stroke: '#333',
            'stroke-width': 2,
            'data-track-position': i
        });

        svg.appendChild(circle);

        const marbleData = getMarbleAtTrackPosition(i);
        if (marbleData && !hiddenSet.has(`${marbleData.player}-${marbleData.marbleId}`)) {
            const marble = createSVGElement('circle', {
                cx: pos.x,
                cy: pos.y,
                r: marbleRadius,
                fill: getPlayerColor(marbleData.player),
                stroke: '#000',
                'stroke-width': 2,
                class: 'marble',
                'pointer-events': 'none'
            });
            svg.appendChild(marble);
        }
    }

    const positions = ['Seat1', 'Seat2', 'Seat3', 'Seat4'];
    positions.forEach((pos) => {
        if (!gameState.players[pos]) return;

        const trackEntry = gameState.board[pos].trackEntry;
        const homeEntry = gameState.board[pos].homeEntry;
        const playerFinished = isPlayerFinished(pos);

        const entryPos = getSquarePosition(trackEntry, centerX, centerY, squareSize, rotationOffset);
        const homeEntryPos = getSquarePosition(homeEntry, centerX, centerY, squareSize, rotationOffset);

        const homeInward = getPerpendicularInward(homeEntry, rotationOffset);
        const homeLeft = getLeftDirection(homeInward);

        const entryInward = getPerpendicularInward(trackEntry, rotationOffset);
        const entryLeft = getLeftDirection(entryInward);

        const startCenterX = entryPos.x + entryInward.x * 65;
        const startCenterY = entryPos.y + entryInward.y * 65;

        const crossSpacing = 30;
        const crossOffsets = [
            { inward: 0, left: 0 },
            { inward: crossSpacing, left: 0 },
            { inward: 0, left: crossSpacing },
            { inward: 0, left: -crossSpacing },
            { inward: -crossSpacing, left: 0 }
        ];

        // Use turnGlowPlayerIndex for the turn glow (delays during animations)
        const visualTurnIndex = turnGlowPlayerIndex !== null ? turnGlowPlayerIndex : gameState.currentPlayerIndex;
        const visualCurrentPlayer = gameState.playerOrder[visualTurnIndex];
        const isCurrentPlayer = pos === visualCurrentPlayer;

        for (let i = 0; i < 5; i++) {
            const offset = crossOffsets[i];
            const startX = startCenterX + entryInward.x * offset.inward + entryLeft.x * offset.left;
            const startY = startCenterY + entryInward.y * offset.inward + entryLeft.y * offset.left;

            const startCircle = createSVGElement('circle', {
                cx: startX,
                cy: startY,
                r: 15,
                fill: 'transparent',
                stroke: getPlayerColor(pos),
                'stroke-width': 2
            });
            svg.appendChild(startCircle);

            if (gameState.board[pos].start[i].marble) {
                const marbleId = `marble${i}`;
                if (!hiddenSet.has(`${pos}-${marbleId}`)) {
                    const marble = createSVGElement('circle', {
                        cx: startX,
                        cy: startY,
                        r: marbleRadius,
                        fill: getPlayerColor(pos),
                        stroke: '#000',
                        'stroke-width': 2,
                        class: 'marble',
                        'pointer-events': 'none'
                    });
                    svg.appendChild(marble);
                }
            }
        }

        const homeSpacing = squareSize / 18;
        const homeStartOffset = homeSpacing;

        const homeOffsets = [
            { inward: homeStartOffset, left: 0 },
            { inward: homeStartOffset + homeSpacing, left: 0 },
            { inward: homeStartOffset + homeSpacing * 2, left: 0 },
            { inward: homeStartOffset + homeSpacing * 2, left: homeSpacing },
            { inward: homeStartOffset + homeSpacing * 3, left: homeSpacing }
        ];

        for (let i = 0; i < 5; i++) {
            const offset = homeOffsets[i];
            const homeX = homeEntryPos.x + homeInward.x * offset.inward + homeLeft.x * offset.left;
            const homeY = homeEntryPos.y + homeInward.y * offset.inward + homeLeft.y * offset.left;

            const homeCircle = createSVGElement('circle', {
                cx: homeX,
                cy: homeY,
                r: 15,
                fill: 'transparent',
                stroke: playerFinished ? '#FFD700' : getPlayerColor(pos),
                'stroke-width': playerFinished ? 4 : 3,
                filter: playerFinished ? 'url(#goldGlow)' : '',
                'data-home-position': i,
                'data-home-player': pos
            });

            svg.appendChild(homeCircle);

            // Use marble objects as source of truth for rendering
            if (isHomePositionOccupied(pos, i)) {
                const marbleId = getMarbleIdAtHomePosition(pos, i);

                if (marbleId && !hiddenSet.has(`${pos}-${marbleId}`)) {
                    const marble = createSVGElement('circle', {
                        cx: homeX,
                        cy: homeY,
                        r: marbleRadius,
                        fill: getPlayerColor(pos),
                        stroke: '#000',
                        'stroke-width': 2,
                        class: 'marble',
                        'pointer-events': 'none'
                    });
                    svg.appendChild(marble);
                }
            }
        }

        // Display player name
        if (gameState.players[pos]) {
            const seatIndex = gameState.playerOrder.indexOf(pos);
            const mySeatIndex = gameState.playerOrder.indexOf(myPosition);
            const relativeSeatDiff = (seatIndex - mySeatIndex + 4) % 4;

            let labelX, labelY, textRotation = 0;

            if (relativeSeatDiff === 0) {
                labelX = 400;
                labelY = 785;
            } else if (relativeSeatDiff === 2) {
                labelX = 400;
                labelY = 15;
            } else if (relativeSeatDiff === 1) {
                labelX = 15;
                labelY = 400;
                textRotation = -90;
            } else {
                labelX = 785;
                labelY = 400;
                textRotation = 90;
            }

            // Determine fill color: gold for current player or finished, otherwise player color
            let nameFill = getPlayerColor(pos);
            let nameFilter = '';
            if (isCurrentPlayer) {
                nameFill = '#FFD700';
                nameFilter = 'url(#goldGlow)';
            } else if (playerFinished) {
                nameFill = '#FFD700';
            }

            const nameLabel = createSVGElement('text', {
                'data-seat': pos,
                class: 'seat-name',
                x: labelX,
                y: labelY,
                'text-anchor': 'middle',
                'dominant-baseline': 'middle',
                fill: nameFill,
                'font-size': '20',
                'font-weight': 'bold',
                filter: nameFilter,
                transform: textRotation !== 0 ? `rotate(${textRotation}, ${labelX}, ${labelY})` : ''
            });
            nameLabel.textContent = seatLabelText(pos, playerFinished);
            if (gameState.players[pos].disconnected) nameLabel.setAttribute('opacity', '0.5');
            svg.appendChild(nameLabel);
        }
    });

    // Deck counter in center (empty until a reshuffle has played out; fuller while dealing)
    const deckCount = reshuffleShowing ? 0 : (gameState.deck ? gameState.deck.length : 0) + (dealing ? dealing.remaining : 0);

    const deckRect = createSVGElement('rect', {
        x: centerX - 40,
        y: centerY - 50,
        width: 80,
        height: 100,
        rx: 8,
        fill: '#c0392b',
        stroke: '#922b21',
        'stroke-width': 3
    });
    svg.appendChild(deckRect);

    const pattern1 = createSVGElement('rect', {
        x: centerX - 30,
        y: centerY - 40,
        width: 60,
        height: 80,
        rx: 5,
        fill: 'none',
        stroke: '#ecf0f1',
        'stroke-width': 2
    });
    svg.appendChild(pattern1);

    const pattern2 = createSVGElement('rect', {
        x: centerX - 20,
        y: centerY - 30,
        width: 40,
        height: 60,
        rx: 3,
        fill: 'none',
        stroke: '#ecf0f1',
        'stroke-width': 2
    });
    svg.appendChild(pattern2);

    const deckCountText = createSVGElement('text', {
        x: centerX,
        y: centerY + 70,
        'text-anchor': 'middle',
        'font-size': '18',
        'font-weight': 'bold',
        fill: '#ffffff',
        stroke: '#000000',
        'stroke-width': '1'
    });
    deckCountText.textContent = `${deckCount} cards`;
    svg.appendChild(deckCountText);
    if (deckCount === 0) showDeckAsEmpty(deckRect, pattern1, pattern2);
    if (currentAnimation && currentAnimation.reshuffle) deckCountText.setAttribute('opacity', '0'); // "Shuffling…" is there
    shineMarbles(svg);
    drawMoveCounts();
    if (window.voiceChat) window.voiceChat.decorateBoard();
    svg.appendChild(animLayer);
}

function renderHand() {
    if (!myPosition || !gameState.players[myPosition]) return;

    const hand = gameState.players[myPosition].hand;
    playerHand.innerHTML = '';

    hand.forEach((card, index) => {
        const cardEl = document.createElement('div');
        cardEl.className = 'card' + (selectedCard === index ? ' selected' : '') + (String(card.value).length > 2 ? ' card-long' : '') +
            (dealState && dealState.index === index ? ' card-incoming' : '') +
            (dealing && index >= dealing.myShown ? ' card-incoming' : '');
        cardEl.dataset.index = index;
        
        const isRed = card.suit === 'hearts' || card.suit === 'diamonds' || card.suit === 'red';
        cardEl.innerHTML = `
            <div class="card-value ${isRed ? 'red' : 'black'}">${card.value}</div>
            <div class="card-suit ${isRed ? 'red' : 'black'}">${getSuitSymbol(card.suit)}</div>
        `;
        
        cardEl.addEventListener('click', () => onCardClick(index));
        playerHand.appendChild(cardEl);
    });
    
    const isMyTurn = gameState.playerOrder[gameState.currentPlayerIndex] === myPosition;
    discardBtn.disabled = selectedCard === null || !isMyTurn;
    playerHand.classList.toggle('not-my-turn', !isMyTurn);
    updateStatusLine();
}

function renderGameInfo() {
    // These elements were removed when UI was simplified
    // Keeping function for potential future use
    return;
}

function renderMovesLog() {
    const movesLogContent = document.getElementById('movesLogContent');
    if (!movesLogContent) {
        console.log('movesLogContent element not found');
        return;
    }

    if (!gameState.movesLog) {
        console.log('gameState.movesLog is undefined');
        return;
    }

    console.log(`Rendering moves log with ${gameState.movesLog.length} entries`);
    movesLogContent.innerHTML = '';

    if (gameState.movesLog.length === 0) {
        movesLogContent.innerHTML = '<div class="move-entry" style="text-align: center; color: #888;">No moves yet</div>';
        return;
    }

    gameState.movesLog.forEach(entry => {
        const moveEntry = document.createElement('div');
        moveEntry.className = 'move-entry';

        // Build the main action text
        const action = entry.action || 'played';
        let text = `<span class="move-entry-player">${entry.player}:</span> ${action} ${entry.card}`;

        // Add landing effects if any
        if (entry.landingEffects && entry.landingEffects.length > 0) {
            const effectsText = entry.landingEffects.map(effect => {
                return `${effect.targetName} ${effect.result}`;
            }).join(', ');
            text += ` <span class="move-effect">→ ${effectsText}</span>`;
        }

        moveEntry.innerHTML = text;
        movesLogContent.appendChild(moveEntry);
    });
}

function onCardClick(cardIndex) {
    // Block interactions during animations
    if (isAnimating) return;

    const currentPlayer = gameState.playerOrder[gameState.currentPlayerIndex];
    const isMyTurn = currentPlayer === myPosition;

    console.log(`[CLIENT onCardClick] myPosition: ${myPosition}, currentPlayer: ${currentPlayer}, index: ${gameState.currentPlayerIndex}, isMyTurn: ${isMyTurn}`);

    if (!isMyTurn) {
        const name = gameState.players[currentPlayer] ? gameState.players[currentPlayer].name : 'someone else';
        showToast(`It's ${name}'s turn. Yours is coming!`);
        return;
    }
    moveCountMarble = null;

    if (splitMoveState && splitMoveState.awaitingSecondMarble) {
        if (selectedCard === cardIndex) {
            undoSplitMove();
        } else {
            showToast('Finish your move first: tap your second marble (or tap your card again to undo)');
        }
        return;
    }

    // Tapping the chosen card again puts it back
    if (selectedCard === cardIndex) {
        cancelSelection();
        return;
    }
    
    const card = gameState.players[myPosition].hand[cardIndex];
    const cardValue = getCardValue(card);

    selectedCard = cardIndex;
    splitMoveState = null;
    homeChoiceState = null;
    sfx('select');
    renderHand();

    const instructionEl = document.getElementById('cardInstruction');

    const canMoveTeammate = isPlayerFinished(myPosition);
    const extra = canMoveTeammate ? " (you can move your partner's marbles too)" : "";

    if (cardValue === 'face') {
        instructionEl.textContent = `${card.value}: Tap a glowing marble. One in start comes onto the board, or one on the track moves 10${extra}`;
    } else if (cardValue === 1) {
        instructionEl.textContent = `Ace: Tap a glowing marble. One in start comes onto the board, or one on the track moves 1${extra}`;
    } else if (cardValue === 'joker') {
        instructionEl.textContent = `Joker: Tap one of your marbles, then tap another player's marble on the track to jump onto it${extra}`;
    } else if (cardValue === 7) {
        instructionEl.textContent = `7: Tap a glowing marble to move it forward. You can split the 7 between two marbles${extra}`;
    } else if (cardValue === 8) {
        instructionEl.textContent = `8: Tap a glowing marble to move it BACKWARD 8${extra}`;
    } else if (cardValue === 9) {
        // Check if 9 card can be played
        if (!canPlay9Card() || !nineHasAMove()) {
            instructionEl.textContent = `9: Can't be used right now. One marble has to go forward and a different marble on the track goes back the rest, and none of yours can do that. Pick another card.`;
        } else {
            instructionEl.textContent = `9: Tap a marble to move FORWARD 1-8, then a different marble goes BACKWARD the rest${extra}`;
        }
    } else {
        instructionEl.textContent = `${card.value}: Tap a glowing marble to move it ${cardValue} forward${extra}`;
    }
    if (noMovesThisTurn) {
        instructionEl.textContent = `No moves possible. Tap "Throw away" to discard this ${card.value}.`;
    }
    
    renderBoard();
}

function onMarbleClick(marbleOwner, marbleId) {
    // When you aren't choosing a move, tapping a marble counts the spaces around it
    const choosingMove = isMyTurnNow() && (selectedCard !== null || splitMoveState || homeChoiceState);
    const tapped = gameState.players[marbleOwner] && gameState.players[marbleOwner].marbles[marbleId];
    if (!choosingMove && tapped && tapped.location !== 'start') {
        toggleMoveCounts(marbleOwner, marbleId);
        return;
    }

    // Block interactions during animations
    if (isAnimating) return;

    if (selectedCard === null && !splitMoveState?.awaitingSecondMarble) {
        showToast('Select a card first!');
        return;
    }

    const isMyTurn = gameState.playerOrder[gameState.currentPlayerIndex] === myPosition;
    if (!isMyTurn) return;

    // If awaiting destination selection for 7/9 card, check if marble is at a valid destination
    // If so, treat it as clicking that destination space
    if (splitMoveState && splitMoveState.awaitingDestination) {
        const marble = gameState.players[marbleOwner].marbles[marbleId];
        if (marble.location === 'track') {
            // Check if this track position is a valid destination
            const validDestinations = getValidDestinations(
                splitMoveState.firstMarbleOwner,
                splitMoveState.firstMarbleId,
                splitMoveState.cardType === 7 ? 7 : 8
            );
            const destData = validDestinations.find(d => d.type === 'track' && d.position === marble.position);
            if (destData) {
                onDestinationClick(destData);
                return;
            }
        }
        // If not a valid destination, ignore the click
        return;
    }

    if (splitMoveState && splitMoveState.awaitingSecondMarble) {
        handleSplitSecondMarble(marbleOwner, marbleId);
        return;
    }

    const card = gameState.players[myPosition].hand[selectedCard];
    const cardValue = getCardValue(card);
    
    if (cardValue === 7) {
        handle7CardMarbleClick(marbleOwner, marbleId);
        return;
    }
    
    if (cardValue === 9) {
        handle9CardMarbleClick(marbleOwner, marbleId);
        return;
    }

    if (cardValue === 'joker') {
        const pickJokerSource = () => {
            if (!canControlMarble(marbleOwner)) {
                showToast('You cannot move that marble');
                return;
            }
            if (!jokerSourceHasTarget(marbleOwner, marbleId)) {
                showToast('That marble can\'t jump. Pick one on the track or in start.');
                return;
            }
            selectedMarbles = [{ player: marbleOwner, marbleId }];
            sfx('select');
            renderBoard();
            document.getElementById('cardInstruction').textContent =
                `Joker: Now tap the marble you want to jump onto`;
        };
        if (selectedMarbles.length === 0) {
            pickJokerSource();
            return;
        } else {
            // Selecting target marble - can be ANY other player's marble
            const source = selectedMarbles[0];
            if (marbleOwner === source.player) {
                // Tapping another of your own marbles switches which one jumps
                if (marbleId !== source.marbleId) pickJokerSource();
                return;
            }
            const targetMarble = gameState.players[marbleOwner].marbles[marbleId];
            if (!jokerCanLandOn(source.player, marbleOwner, targetMarble)) {
                showToast(targetMarble.location !== 'track'
                    ? 'Target marble must be on the track'
                    : 'Can\'t land on your partner while their home entrance is blocked');
                return;
            }
            playCard({
                marbleOwner: source.player,
                sourceMarbleId: source.marbleId,
                targetPlayer: marbleOwner,
                targetMarbleId: marbleId
            });
            return;
        }
    }

    if (!canControlMarble(marbleOwner)) {
        showToast('You cannot move that marble');
        return;
    }
    
    if (cardValue === 'face' || cardValue === 1) {
        const marble = gameState.players[marbleOwner].marbles[marbleId];
        let moveData = { marbleId, marbleOwner };
        
        if (marble.location === 'start') {
            moveData.action = 'enter';
            playCard(moveData);
            return;
        } else if (marble.location === 'track' || marble.location === 'home') {
            moveData.action = 'move';
            const spaces = cardValue === 'face' ? 10 : 1;
            
            if (marble.location === 'track') {
                const homeChoice = getHomeChoiceOptions(marbleOwner, marbleId, spaces);
                if (homeChoice && homeChoice.canEnterHome && homeChoice.canPassHome) {
                    homeChoiceState = { ...homeChoice, marbleId, marbleOwner, action: 'move' };
                    document.getElementById('cardInstruction').textContent = 
                        `Your choice: tap the green HOME space to go in, or the green TRACK space to keep going`;
                    renderBoard();
                    return;
                }
            }
            
            playCard(moveData);
            return;
        }
        return;
    }
    
    const marble = gameState.players[marbleOwner].marbles[marbleId];
    
    if (marble.location === 'track') {
        const homeChoice = getHomeChoiceOptions(marbleOwner, marbleId, cardValue);
        if (homeChoice && homeChoice.canEnterHome && homeChoice.canPassHome) {
            homeChoiceState = { ...homeChoice, marbleId, marbleOwner };
            document.getElementById('cardInstruction').textContent = 
                `Your choice: tap the green HOME space to go in, or the green TRACK space to keep going`;
            renderBoard();
            return;
        }
    }
    
    playCard({ marbleId, marbleOwner });
}

function handle7CardMarbleClick(marbleOwner, marbleId) {
    if (!canControlMarble(marbleOwner)) {
        showToast('You cannot move that marble');
        return;
    }

    const marble = gameState.players[marbleOwner].marbles[marbleId];

    if (marble.location !== 'track' && marble.location !== 'home') {
        showToast('Marble must be on track or in home to move');
        return;
    }

    // Pre-check: does this marble have any valid 7-card destinations?
    const testDests = getValidDestinations(marbleOwner, marbleId, 7, 'forward');
    const moveableCount = countMoveableMarbles().count;
    let validDests;
    if (moveableCount === 1) {
        validDests = testDests.filter(d => d.spaces === 7);
    } else {
        validDests = testDests.filter(d => canComplete7CardSplit(marbleOwner, marbleId, d.spaces));
    }
    console.log(`[7-CARD PRE-CHECK] marble ${marbleOwner}/${marbleId} (${marble.location} pos ${marble.position}): ${testDests.length} raw dests, ${validDests.length} after split filter, moveableCount=${moveableCount}`);
    if (validDests.length === 0) {
        document.getElementById('cardInstruction').textContent =
            `7: This marble has no valid moves for a 7 card split. Try a different marble.`;
        return;
    }

    splitMoveState = {
        cardType: 7,
        firstMarbleId: marbleId,
        firstMarbleOwner: marbleOwner,
        firstSpaces: 0,
        firstEnterHome: false,
        awaitingDestination: true,
        awaitingSecondMarble: false
    };

    // Only one thing this marble can do (all 7 spaces): just do it, like any other card.
    // If it could also stop short (e.g. into home, with the rest going to a partner), the player chooses.
    if (validDests.length === 1 && validDests[0].spaces === 7) {
        onDestinationClick(validDests[0]);
        return;
    }

    document.getElementById('cardInstruction').textContent =
        `7: Tap a green space to move there (up to 7)`;

    renderBoard();
}

function handle9CardMarbleClick(marbleOwner, marbleId) {
    if (!canControlMarble(marbleOwner)) {
        showToast('You cannot move that marble');
        return;
    }

    const marble = gameState.players[marbleOwner].marbles[marbleId];

    if (marble.location !== 'track' && marble.location !== 'home') {
        showToast('First marble must be on track or in home to move forward');
        return;
    }

    // Pre-check: does this marble have any valid 9-card forward destinations?
    const testDests = getValidDestinations(marbleOwner, marbleId, 8, 'forward');
    const validDests = testDests.filter(d => canComplete9CardSplit(marbleOwner, marbleId, d.spaces));
    console.log(`[9-CARD PRE-CHECK] marble ${marbleOwner}/${marbleId} (${marble.location} pos ${marble.position}): ${testDests.length} raw dests, ${validDests.length} after split filter`);
    if (validDests.length === 0) {
        document.getElementById('cardInstruction').textContent =
            `9: That marble can't start this 9. Tap one of the glowing marbles.`;
        return;
    }

    splitMoveState = {
        cardType: 9,
        firstMarbleId: marbleId,
        firstMarbleOwner: marbleOwner,
        firstSpaces: 0,
        firstEnterHome: false,
        awaitingDestination: true,
        awaitingSecondMarble: false
    };

    document.getElementById('cardInstruction').textContent =
        `9: Tap a green space to move forward (up to 8)`;

    renderBoard();
}

function handleSplitSecondMarble(marbleOwner, marbleId) {
    if (!canControlMarble(marbleOwner)) {
        showToast('You cannot move that marble');
        return;
    }
    
    // Can't use the same marble
    if (marbleOwner === splitMoveState.firstMarbleOwner && marbleId === splitMoveState.firstMarbleId) {
        showToast('Must use a DIFFERENT marble');
        return;
    }
    
    const marble = gameState.players[marbleOwner].marbles[marbleId];
    
    if (splitMoveState.cardType === 7) {
        if (marble.location !== 'track' && marble.location !== 'home') {
            showToast('Marble must be on track or in home');
            return;
        }
        
        const validDests = getValidDestinations(marbleOwner, marbleId, splitMoveState.remainingSpaces, 'forward');
        const exactDest = validDests.find(d => d.spaces === splitMoveState.remainingSpaces);
        
        if (!exactDest) {
            showToast(`Cannot move this marble ${splitMoveState.remainingSpaces} spaces forward`);
            return;
        }
        
        const destsAtDistance = validDests.filter(d => d.spaces === splitMoveState.remainingSpaces);
        if (destsAtDistance.length > 1) {
            splitMoveState.secondMarbleId = marbleId;
            splitMoveState.secondMarbleOwner = marbleOwner;
            splitMoveState.awaitingSecondDestination = true;
            splitMoveState.awaitingSecondMarble = false;
            splitMoveState.secondMarbleValidDests = destsAtDistance;
            
            document.getElementById('cardInstruction').textContent = 
                `7: Tap a green space for your second marble (${splitMoveState.remainingSpaces} spaces)`;
            renderBoard();
            return;
        }
        
        socket.emit('completeSplitMove', {
            position: myPosition,
            moveData: {
                marbleId: marbleId,
                marbleOwner: marbleOwner,
                enterHome: exactDest.enterHome
            }
        });
    } else {
        if (marble.location !== 'track') {
            showToast('Second marble must be on track to move backward');
            return;
        }
        
        socket.emit('completeSplitMove', {
            position: myPosition,
            moveData: {
                marbleId: marbleId,
                marbleOwner: marbleOwner
            }
        });
    }
}

function onDestinationClick(destData) {
    // Block interactions during animations
    if (isAnimating) return;

    if (!splitMoveState) return;
    
    if (splitMoveState.awaitingSecondDestination) {
        socket.emit('completeSplitMove', {
            position: myPosition,
            moveData: {
                marbleId: splitMoveState.secondMarbleId,
                marbleOwner: splitMoveState.secondMarbleOwner,
                enterHome: destData.enterHome
            }
        });
        return;
    }
    
    if (!splitMoveState.awaitingDestination) return;
    
    const spaces = destData.spaces;
    
    socket.emit('partialMove', {
        position: myPosition,
        cardIndex: selectedCard,
        cardType: splitMoveState.cardType,
        moveData: {
            marbleId: splitMoveState.firstMarbleId,
            marbleOwner: splitMoveState.firstMarbleOwner,
            spaces: spaces,
            enterHome: destData.enterHome
        }
    });
    
    splitMoveState.firstSpaces = spaces;
    splitMoveState.firstEnterHome = destData.enterHome;
    splitMoveState.awaitingDestination = false;
}

function onHomeChoiceClick(enterHome) {
    // Block interactions during animations
    if (isAnimating) return;

    if (!homeChoiceState) return;
    
    const moveData = { 
        marbleId: homeChoiceState.marbleId,
        marbleOwner: homeChoiceState.marbleOwner,
        enterHome: enterHome
    };
    
    if (homeChoiceState.action) {
        moveData.action = homeChoiceState.action;
    }
    
    playCard(moveData);
}

function playCard(moveData) {
    socket.emit('playCard', {
        position: myPosition,
        cardIndex: selectedCard,
        moveData: moveData
    });
    
    selectedCard = null;
    selectedMarbles = [];
    splitMoveState = null;
    homeChoiceState = null;
    
    const instructionEl = document.getElementById('cardInstruction');
    if (instructionEl) {
        instructionEl.textContent = '';
    }
    
    renderHand();
}

function getMarbleAtTrackPosition(position) {
    for (let player of gameState.playerOrder) {
        const marbles = gameState.players[player].marbles;
        for (let marbleId in marbles) {
            if (marbles[marbleId].location === 'track' && marbles[marbleId].position === position) {
                return { player, marbleId };
            }
        }
    }
    return null;
}

function createSVGElement(type, attributes) {
    const el = document.createElementNS('http://www.w3.org/2000/svg', type);
    for (let key in attributes) {
        el.setAttribute(key, attributes[key]);
    }
    return el;
}

function getPlayerColor(position) {
    const colors = {
        Seat1: '#2196F3',
        Seat2: '#F44336',
        Seat3: '#9C27B0',
        Seat4: '#FF9800'
    };
    return colors[position] || '#999';
}

function getSuitSymbol(suit) {
    const symbols = {
        hearts: '♥',
        diamonds: '♦',
        clubs: '♣',
        spades: '♠',
        red: '🃏',
        black: '🃏'
    };
    return symbols[suit] || '';
}

function getCardValue(card) {
    if (card.value === 'Joker') return 'joker';
    if (card.value === 'A') return 1;
    if (card.value === 'J' || card.value === 'Q' || card.value === 'K') return 'face';
    return parseInt(card.value);
}

// ============ TURN CLARITY ============
// Helps four people keep track: whose turn it is, what just happened, and what to do now.

let noMovesThisTurn = false;    // the server says the current player has no legal play
let lastAnnouncedTurn = null;   // so "Your turn!" fires once per turn
let lastAnnouncedMove = 0;      // newest move-log entry already described
let lastMoveText = '';
const baseTitle = document.title;

function latestMoveStamp() {
    return gameState && gameState.movesLog && gameState.movesLog[0] ? gameState.movesLog[0].timestamp : 0;
}

function playerName(pos) {
    return gameState && gameState.players[pos] ? gameState.players[pos].name : '';
}

function seatLabelText(pos, finished) {
    let text = playerName(pos);
    if (finished) text += ' ✓';
    if (myPosition && pos !== myPosition && getTeammate(myPosition) === pos) text += ' · partner';
    if (gameState.players[pos] && gameState.players[pos].disconnected) text += ' · away';
    return text;
}

function describeMove(entry) {
    let text = `${entry.player} ${entry.action === 'discarded' ? 'threw away' : 'played'} ${entry.card}`;
    if (entry.landingEffects && entry.landingEffects.length > 0) {
        text += ': ' + entry.landingEffects.map(e => `${e.targetName} ${e.result}`).join(', ');
    }
    return text;
}

// Called on every game update: remembers the newest move and calls out anything done to you
function announceMove() {
    const entry = gameState.movesLog && gameState.movesLog[0];
    if (!entry || entry.timestamp === lastAnnouncedMove) return;
    const isFirstLook = lastAnnouncedMove === 0 && gameState.movesLog.length > 1;
    lastAnnouncedMove = entry.timestamp;
    lastMoveText = describeMove(entry);
    if (isFirstLook) return;
    (entry.landingEffects || []).forEach(effect => {
        if (effect.targetName !== myPlayerName || entry.player === myPlayerName) return;
        if (effect.result === 'sent back to start') {
            showNotification(`${entry.player} sent one of your marbles back to start!`, 'error', 3500);
        } else {
            showNotification(`${entry.player} bumped your marble ahead to your home entrance`, 'info', 3500);
        }
    });
}

// The turn shown on screen changed (runs after move animations finish)
function onTurnShown() {
    if (!gameState || !gameState.gameStarted) return;
    const current = gameState.playerOrder[gameState.currentPlayerIndex];
    const turnKey = `${gameState.currentPlayerIndex}:${latestMoveStamp()}`;
    if (turnKey === lastAnnouncedTurn) return;
    lastAnnouncedTurn = turnKey;
    renderHand();
    if (current !== myPosition) {
        document.title = baseTitle;
        return;
    }
    sfx('yourTurn');
    if (navigator.vibrate) navigator.vibrate([70, 50, 70]);
    showTurnBanner();
    if (document.visibilityState === 'hidden') document.title = '▶ Your turn! · ' + baseTitle;
    socket.emit('checkCanPlay');
}

document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible') document.title = baseTitle;
});

function showTurnBanner() {
    const old = document.querySelector('.turn-banner');
    if (old) old.remove();
    const banner = document.createElement('div');
    banner.className = 'turn-banner';
    banner.textContent = 'Your turn!';
    document.getElementById('gameScreen').appendChild(banner);
    setTimeout(() => banner.remove(), 1700);
}

socket.on('canPlayResult', ({ canPlay, turnIndex }) => {
    if (!gameState || turnIndex !== gameState.currentPlayerIndex) return;
    if (gameState.playerOrder[turnIndex] !== myPosition) return;
    noMovesThisTurn = !canPlay;
    if (noMovesThisTurn && selectedCard !== null) {
        const card = gameState.players[myPosition].hand[selectedCard];
        document.getElementById('cardInstruction').textContent = `No moves possible. Tap "Throw away" to discard this ${card.value}.`;
    }
    renderHand();
});

// Put the chosen card back and clear any half-chosen move
function cancelSelection() {
    selectedCard = null;
    selectedMarbles = [];
    splitMoveState = null;
    homeChoiceState = null;
    document.getElementById('cardInstruction').textContent = '';
    renderHand();
    renderBoard();
}

// The line above the cards: what just happened, and whose turn it is
function updateStatusLine() {
    const el = document.getElementById('cardInstruction');
    if (!el || !gameState || !gameState.gameStarted) return;
    const choosing = selectedCard !== null || splitMoveState || homeChoiceState;
    discardBtn.classList.toggle('discard-ready', noMovesThisTurn && isMyTurnNow());
    discardBtn.textContent = noMovesThisTurn && isMyTurnNow() ? '🗑 Throw away card' : 'Throw away card';
    if (choosing) {
        el.classList.remove('status-mode');
        return;
    }
    const visualIndex = turnGlowPlayerIndex !== null ? turnGlowPlayerIndex : gameState.currentPlayerIndex;
    const current = gameState.playerOrder[visualIndex];
    let now;
    if (currentAnimation && currentAnimation.reshuffle) {
        now = '<strong>The deck ran out.</strong> Shuffling the played cards…';
    } else if (dealing) {
        now = 'Dealing the cards…';
    } else if (current === myPosition) {
        now = noMovesThisTurn
            ? '<strong>No moves possible.</strong> Tap a card, then "Throw away".'
            : '<strong>Your turn!</strong> Tap a card.';
    } else {
        const partner = getTeammate(myPosition) === current ? ' (your partner)' : '';
        now = `Waiting for <span style="color:${getPlayerColor(current)}">${escapeHtml(playerName(current))}</span>${partner}…`
            + ' <span class="count-tip">Tap a marble to count spaces.</span>';
    }
    el.classList.add('status-mode');
    el.innerHTML = (lastMoveText ? `<div class="last-move">${escapeHtml(lastMoveText)}</div>` : '') + `<div>${now}</div>`;
}

// ============ MOVE COUNTS ============
// Tap any marble when you aren't choosing a move (no card picked, or not your turn) and every
// space shows how many moves away it is: most of the board ahead, the rest behind (in red),
// plus that marble's own finish spaces. A marble sitting on a space hides its number.

const COUNT_AHEAD = 50;  // about 70% of the 72 spaces
const COUNT_BEHIND = 21; // the other 30%

function toggleMoveCounts(owner, marbleId) {
    const same = moveCountMarble && moveCountMarble.owner === owner && moveCountMarble.marbleId === marbleId;
    moveCountMarble = same ? null : { owner, marbleId };
    sfx('select');
    renderBoard();
}

function drawMoveCounts() {
    if (!moveCountMarble || !gameState) return;
    const { owner, marbleId } = moveCountMarble;
    const marble = gameState.players[owner] && gameState.players[owner].marbles[marbleId];
    if (!marble || marble.location === 'start') { moveCountMarble = null; return; }

    const layer = createSVGElement('g', { class: 'move-counts', 'pointer-events': 'none' });
    const rotationOffset = getRotationOffset();
    const label = (point, n, behind, backdrop) => {
        if (backdrop) layer.appendChild(createSVGElement('circle', { cx: point.x, cy: point.y, r: 13, fill: '#ffffff', opacity: 0.9 }));
        const text = createSVGElement('text', {
            x: point.x, y: point.y + 0.5,
            'text-anchor': 'middle', 'dominant-baseline': 'central',
            'font-size': n < 10 ? 17 : 14, 'font-weight': 'bold',
            fill: behind ? '#c62828' : '#1a237e'
        });
        text.textContent = n;
        layer.appendChild(text);
    };

    // Finish spaces, counted from where the marble is
    const homeEntry = gameState.board[owner].homeEntry;
    const toHomeEntry = marble.location === 'track' ? (homeEntry - marble.position + 72) % 72 : null;
    for (let k = 0; k < 5; k++) {
        if (isHomePositionOccupied(owner, k)) continue;
        let n;
        if (marble.location === 'home') n = k > marble.position ? k - marble.position : null;
        else n = toHomeEntry + k + 1;
        if (n) label(getMarbleVisualPosition('home', k, owner), n, false, true);
    }

    // Track spaces ahead and behind
    if (marble.location === 'track') {
        const put = (offset, behind) => {
            const pos = (marble.position + (behind ? -offset : offset) + 72) % 72;
            if (getMarbleOnTrack(pos)) return;
            label(getSquarePosition(pos, 400, 400, 680, rotationOffset), offset, behind, false);
        };
        for (let i = 1; i <= COUNT_AHEAD; i++) put(i, false);
        for (let i = 1; i <= COUNT_BEHIND; i++) put(i, true);
    }

    // A ring around the marble being counted from
    const at = getMarbleVisualPosition(marble.location, marble.position, owner);
    layer.appendChild(createSVGElement('circle', { cx: at.x, cy: at.y, r: 18, fill: 'none', stroke: '#ffffff', 'stroke-width': 3 }));
    gameBoard.appendChild(layer);
}

// Tapping anywhere else on the board hides the counts
gameBoard.addEventListener('click', (e) => {
    if (!moveCountMarble) return;
    if (e.target.closest && e.target.closest('.marble-hit-area')) return;
    moveCountMarble = null;
    renderBoard();
});

// ============ TOUCH ASSIST ============
// On a phone the board is small (spaces are ~18px apart), so taps often miss.
// Marbles that can legally move with the selected card get a gold ring, and a tap that
// misses (or lands on a marble you can't move) goes to the nearest legal marble or
// highlighted space within reach.

const TAP_REACH_PX = 30; // how far from a target (in screen pixels) a tap still counts

function isMyTurnNow() {
    return !!gameState && gameState.playerOrder[gameState.currentPlayerIndex] === myPosition;
}

// Mirrors the checks in onMarbleClick: false means tapping this marble can only show an error
function isMarbleTappable(owner, marbleId) {
    if (!gameState || isAnimating || !isMyTurnNow()) return false;
    const marble = gameState.players[owner] && gameState.players[owner].marbles[marbleId];
    if (!marble) return false;

    if (splitMoveState) {
        if (splitMoveState.awaitingSecondMarble) {
            if (!canControlMarble(owner)) return false;
            if (owner === splitMoveState.firstMarbleOwner && marbleId === splitMoveState.firstMarbleId) return false;
            if (splitMoveState.cardType === 7) return marble.location === 'track' || marble.location === 'home';
            return marble.location === 'track';
        }
        return false; // choosing a destination: the highlighted spaces are the targets
    }
    if (homeChoiceState || selectedCard === null) return false;

    const card = gameState.players[myPosition].hand[selectedCard];
    if (!card) return false;
    const value = getCardValue(card);

    if (value === 'joker') {
        if (selectedMarbles.length === 0) return canControlMarble(owner) && jokerSourceHasTarget(owner, marbleId);
        return jokerCanLandOn(selectedMarbles[0].player, owner, marble);
    }
    if (!canControlMarble(owner)) return false;
    if (value === 'face' || value === 1) return true;
    return marble.location === 'track' || marble.location === 'home';
}

// Joker rules, the same as the server's: the jumping marble must be on the track or in start,
// and it lands on another player's track marble (a partner only if their home entrance is clear)
function jokerCanLandOn(sourceOwner, targetOwner, targetMarble) {
    if (targetOwner === sourceOwner || !targetMarble || targetMarble.location !== 'track') return false;
    if (targetOwner === getTeammate(sourceOwner)) {
        const occupant = getMarbleOnTrack(gameState.board[targetOwner].homeEntry);
        return !occupant || occupant.player !== targetOwner;
    }
    return true;
}

function jokerSourceHasTarget(owner, marbleId) {
    const marble = gameState.players[owner].marbles[marbleId];
    if (!marble || (marble.location !== 'track' && marble.location !== 'start')) return false;
    return gameState.playerOrder.some(p =>
        Object.values(gameState.players[p].marbles).some(t => jokerCanLandOn(owner, p, t)));
}

function hasMoveOfExactly(owner, marbleId, spaces, direction) {
    return getValidDestinations(owner, marbleId, spaces, direction).some(d => d.spaces === spaces);
}

// Whether this marble has a legal move right now (uses the same rules as the move highlighting)
function marbleHasLegalMove(owner, marbleId) {
    if (!isMarbleTappable(owner, marbleId)) return false;
    const marble = gameState.players[owner].marbles[marbleId];

    if (splitMoveState && splitMoveState.awaitingSecondMarble) {
        const remaining = splitMoveState.remainingSpaces;
        return hasMoveOfExactly(owner, marbleId, remaining, splitMoveState.cardType === 7 ? 'forward' : 'backward');
    }

    const value = getCardValue(gameState.players[myPosition].hand[selectedCard]);

    if (value === 'joker') return true;

    if (marble.location === 'start') {
        if (value !== 'face' && value !== 1) return false;
        return canLandOn(owner, getMarbleOnTrack(gameState.board[owner].trackEntry));
    }

    if (value === 7) {
        const dests = getValidDestinations(owner, marbleId, 7, 'forward');
        if (countMoveableMarbles().count === 1) return dests.some(d => d.spaces === 7);
        return dests.some(d => canComplete7CardSplit(owner, marbleId, d.spaces));
    }
    if (value === 9) {
        if (!canPlay9Card()) return false;
        return getValidDestinations(owner, marbleId, 8, 'forward').some(d => canComplete9CardSplit(owner, marbleId, d.spaces));
    }
    if (value === 8) return hasMoveOfExactly(owner, marbleId, 8, 'backward');
    const spaces = value === 'face' ? 10 : value;
    return hasMoveOfExactly(owner, marbleId, spaces, 'forward');
}

function safeHasLegalMove(owner, marbleId) {
    try {
        return marbleHasLegalMove(owner, marbleId);
    } catch (err) {
        console.warn('[TOUCH] legal-move check failed', err);
        return false;
    }
}

// Gold rings around the marbles you can move (drawn at the end of renderBoard)
function drawActionableRings() {
    const svg = gameBoard;
    svg.querySelectorAll('.marble-hit-area').forEach(hit => {
        if (!safeHasLegalMove(hit.dataset.owner, hit.dataset.marble)) return;
        svg.appendChild(createSVGElement('circle', {
            cx: hit.getAttribute('cx'),
            cy: hit.getAttribute('cy'),
            r: 19,
            class: 'actionable-ring'
        }));
    });
}

function getTapTargets() {
    const dests = Array.from(gameBoard.querySelectorAll('[data-tap-dest]'));
    if (dests.length > 0) return dests;
    return Array.from(gameBoard.querySelectorAll('.marble-hit-area'))
        .filter(hit => safeHasLegalMove(hit.dataset.owner, hit.dataset.marble));
}

// Runs before the board's own click handlers (capture phase)
gameBoard.addEventListener('click', (e) => {
    if (!e.isTrusted || !gameState || !gameState.gameStarted) return;

    // A direct hit on something that can act is left alone
    const direct = e.target;
    if (direct.hasAttribute && direct.hasAttribute('data-tap-dest')) return;
    if (direct.classList && direct.classList.contains('marble-hit-area') &&
        isMarbleTappable(direct.dataset.owner, direct.dataset.marble)) return;

    const targets = getTapTargets();
    if (targets.length === 0) return;

    const ctm = gameBoard.getScreenCTM();
    if (!ctm) return;
    const pt = new DOMPoint(e.clientX, e.clientY).matrixTransform(ctm.inverse());
    const reach = Math.max(20, TAP_REACH_PX / ctm.a); // in board units

    let best = null;
    let bestDist = Infinity;
    for (const t of targets) {
        const dx = parseFloat(t.getAttribute('cx')) - pt.x;
        const dy = parseFloat(t.getAttribute('cy')) - pt.y;
        const dist = Math.hypot(dx, dy);
        if (dist < bestDist) {
            bestDist = dist;
            best = t;
        }
    }
    if (!best || bestDist > reach) return;

    e.stopPropagation();
    e.preventDefault();
    best.dispatchEvent(new MouseEvent('click', { bubbles: true }));
}, true);

// Check if already authenticated on page load
window.addEventListener('load', () => {
    if (inviteFromLink) {
        if (localStorage.getItem(PASSWORD_KEY)) {
            showInviteScreen();
        } else {
            document.getElementById('passwordPrompt').textContent = 'Enter the password your friend gave you';
        }
        return;
    }
    if (restoringSession && localStorage.getItem(PASSWORD_KEY)) {
        // Rejoining a saved seat; joinSuccess/joinError decides which screen to show
        if (!gameState) showDisconnectOverlay();
        return;
    }
    if (localStorage.getItem(PASSWORD_KEY)) {
        showLobby();
    }
});

// Short warning toast (replaces blocking alert() popups, which are clumsy on phones)
function showToast(message) {
    sfx('error');
    showNotification(message, 'warning', 2500);
}

// Notification System
function showNotification(message, type = 'info', durationMs = 5000) {
    // Remove existing notification if any
    const existing = document.querySelector('.game-notification');
    if (existing) {
        existing.remove();
    }

    const notification = document.createElement('div');
    notification.className = `game-notification notification-${type}`;
    notification.textContent = message;
    document.body.appendChild(notification);

    // Auto-remove after the given time (default 5 seconds)
    setTimeout(() => {
        notification.classList.add('fade-out');
        setTimeout(() => notification.remove(), 500);
    }, durationMs);
}
