// ============ COMPUTER PLAYERS ============
// Computer players ("bots") can fill empty seats at a real table, so two friends can play a
// full game. They run inside the game server: no browser, no screen.
//
// On its turn a bot tries every move its cards allow on a scratch copy of the board, using the
// server's own move code (so it can only make moves a person could make), scores how each one
// leaves the board, and plays the best through the same functions a person's move goes through.
// The pace is slowed down so everyone can watch each move play out.

const BOT_NAMES = ['Bot Ann', 'Bot Ben', 'Bot Cal', 'Bot Dee'];
const PACE = Number(process.env.BOT_DELAY_SCALE) || 1; // tests can speed bots up; 1 in real games
const TURN_DELAY_MS = 2800 * PACE;         // wait after the last move before playing
const TURN_JITTER_MS = 600 * PACE;         // plus a little randomness, so it feels less mechanical
const SPLIT_SECOND_HALF_MS = 1700 * PACE;  // between the two halves of a 7 or 9
const RESHUFFLE_PAUSE_MS = 2600 * PACE;    // the phones' reshuffle animation (cards fly in, deck shuffles)
const DEAL_PAUSE_MS = 3600 * PACE;         // the phones' opening deal, one card at a time
const WATCHDOG_MS = 5000;              // how often to check that no bot turn got forgotten
const ABANDONED_TABLE_MS = 30 * 60 * 1000; // close a table with bots once no person has been there this long

// When nothing can be played, throw away the least useful card first
const DISCARD_ORDER = ['2', '3', '5', '6', '10', '4', '9', '8', 'A', 'J', 'Q', 'K', '7', 'Joker'];

module.exports = function createBots(api) {
    const timers = {};         // tableId -> the bot's next scheduled step
    const lastPersonSeen = {}; // tableId -> when a person was last connected

    function isBot(gs, pos) {
        return !!(gs.players[pos] && gs.players[pos].isBot);
    }

    function hasBots(gs) {
        return Object.values(gs.players).some(p => p.isBot);
    }

    function hasPeople(gs) {
        return Object.values(gs.players).some(p => !p.isBot);
    }

    function hasConnectedPerson(gs) {
        return Object.values(gs.players).some(p => !p.isBot && !p.disconnected && api.isSocketLive(p.socketId));
    }

    function nextName(gs) {
        const taken = new Set(Object.values(gs.players).map(p => p.name.toLowerCase()));
        return BOT_NAMES.find(n => !taken.has(n.toLowerCase())) || `Bot ${Object.keys(gs.players).length + 1}`;
    }

    // ---------- Turn timing ----------

    // Call after anything that might make it a bot's turn. Does nothing if it isn't, or if a bot
    // step is already waiting. Bots pause while no person is connected, and carry on when one returns.
    function kick(gs) {
        if (!gs || api.getTable(gs.id) !== gs) return;
        if (!gs.gameStarted || gs.gameOver || timers[gs.id]) return;
        const pos = gs.playerOrder[gs.currentPlayerIndex];
        if (!isBot(gs, pos) || !hasConnectedPerson(gs)) return;
        // The deck was just reshuffled: wait for the animation too, so play pauses for everyone
        const reshuffling = gs.reshuffle && Date.now() - gs.reshuffle.at < 2000 ? RESHUFFLE_PAUSE_MS : 0;
        // ...and at the start of a game, for the deal
        const dealingNow = gs.dealtAt && gs.movesLog.length === 0 && Date.now() - gs.dealtAt < 2000 ? DEAL_PAUSE_MS : 0;
        schedule(gs, TURN_DELAY_MS + reshuffling + dealingNow + Math.random() * TURN_JITTER_MS, () => takeTurn(gs, pos));
    }

    function schedule(gs, ms, step) {
        timers[gs.id] = setTimeout(() => {
            delete timers[gs.id];
            if (api.getTable(gs.id) !== gs || !gs.gameStarted || gs.gameOver) return;
            if (!hasConnectedPerson(gs)) return; // everyone left while it was thinking: carry on when someone's back
            try {
                step();
            } catch (err) {
                api.logError('bot-turn', err);
                rescue(gs);
            }
            kick(gs);
        }, ms);
    }

    function stop(gs) {
        if (!gs) return;
        clearTimeout(timers[gs.id]);
        delete timers[gs.id];
        delete lastPersonSeen[gs.id];
    }

    // ---------- Playing a turn ----------

    function takeTurn(gs, pos, options = {}) {
        if (gs.playerOrder[gs.currentPlayerIndex] !== pos || !isBot(gs, pos)) return;
        if (gs.pendingSplitMove && gs.pendingSplitMove.player === pos) {
            api.undoPendingSplit(gs); // a leftover half move: start the turn over
            api.emitState(gs);
        }

        let moves = findMoves(gs, pos);
        if (options.noSplits) moves = moves.filter(m => m.kind !== 'split');
        for (const move of moves.slice(0, 6)) {
            if (tryMove(gs, pos, move)) return;
        }
        if (moves.length > 0) {
            api.logError('bot-moves-refused', new Error(`${pos}: ${moves.length} moves found but none were accepted`));
        }
        discard(gs, pos);
    }

    // Returns true once the server has accepted the move (or the first half of a split)
    function tryMove(gs, pos, move) {
        const { reply, sent } = collector();

        if (move.kind === 'play') {
            api.handlePlayCard(gs, { position: pos, cardIndex: move.cardIndex, moveData: move.moveData }, reply);
            return !sent('error');
        }

        // A 7 or 9: first half now, second half after everyone has seen it
        api.handlePartialMove(gs, {
            position: pos, cardIndex: move.cardIndex, cardType: move.cardType, moveData: move.first
        }, reply);
        if (sent('error')) return false;
        if (sent('partialMoveSuccess') && move.second) {
            schedule(gs, SPLIT_SECOND_HALF_MS, () => finishSplit(gs, pos, move));
        }
        return true;
    }

    function finishSplit(gs, pos, move) {
        if (gs.playerOrder[gs.currentPlayerIndex] !== pos || !isBot(gs, pos)) return;
        if (!gs.pendingSplitMove || gs.pendingSplitMove.player !== pos) return;
        const { reply, sent } = collector();
        api.handleCompleteSplitMove(gs, { position: pos, moveData: move.second }, reply);
        if (!sent('error')) return;
        // Shouldn't happen (the move was tried out first): take the half move back and play something else
        api.logError('bot-split-refused', new Error(`${pos}: second half of a ${move.cardType} was refused`));
        api.undoPendingSplit(gs);
        api.emitState(gs);
        takeTurn(gs, pos, { noSplits: true });
    }

    function discard(gs, pos) {
        const hand = gs.players[pos].hand;
        if (hand.length === 0) return;
        let cardIndex = 0;
        hand.forEach((card, i) => {
            if (DISCARD_ORDER.indexOf(card.value) < DISCARD_ORDER.indexOf(hand[cardIndex].value)) cardIndex = i;
        });
        const { reply, sent } = collector();
        api.handleDiscardCard(gs, { position: pos, cardIndex }, reply);
        if (!sent('error')) return;
        // The server sees a move the bot couldn't find. Never leave the table stuck: pass the turn.
        api.logError('bot-no-move-found', new Error(`${pos}: no move found, but the server says one exists`));
        api.handleDiscardCard(gs, { position: pos, cardIndex }, reply, { force: true });
    }

    // Something went badly wrong during a bot's turn: make sure the game can carry on
    function rescue(gs) {
        try {
            const pos = gs.playerOrder[gs.currentPlayerIndex];
            if (!isBot(gs, pos)) return;
            if (gs.pendingSplitMove && gs.pendingSplitMove.player === pos) api.undoPendingSplit(gs);
            const { reply } = collector();
            api.handleDiscardCard(gs, { position: pos, cardIndex: 0 }, reply, { force: true });
        } catch (err) {
            api.logError('bot-rescue', err);
        }
    }

    function collector() {
        const messages = [];
        return {
            reply: (event, payload) => messages.push({ event, payload }),
            sent: event => messages.some(m => m.event === event)
        };
    }

    // ---------- Finding moves ----------

    // A scratch copy of everything a move can change
    function copyState(gs) {
        const players = {};
        for (const p of gs.playerOrder) {
            players[p] = Object.assign({}, gs.players[p], { marbles: JSON.parse(JSON.stringify(gs.players[p].marbles)) });
        }
        return Object.assign({}, gs, {
            players,
            board: JSON.parse(JSON.stringify(gs.board)),
            currentMoveLandingEffects: []
        });
    }

    // Whether a forward move passes (or starts on) the marble's home entrance,
    // in which case it can either go into home or carry on around the board
    function homeChoices(s, owner, marble, spaces) {
        if (marble.location !== 'track') return [undefined];
        const homeEntry = s.board[owner].homeEntry;
        for (let i = 0; i <= spaces; i++) {
            if ((marble.position + i) % 72 === homeEntry) return [true, false];
        }
        return [undefined];
    }

    function withHome(moveData, enterHome) {
        if (enterHome !== undefined) moveData.enterHome = enterHome;
        return moveData;
    }

    // Every legal move for every card in hand, best first
    function findMoves(gs, pos) {
        const hand = gs.players[pos].hand;
        const before = scoreBoard(gs, pos);
        const moves = [];
        const add = (move, after) => {
            move.value = scoreBoard(after, pos) - before - cardCost(hand[move.cardIndex]) + Math.random() * 2;
            moves.push(move);
        };

        hand.forEach((card, cardIndex) => {
            const value = api.getCardValue(card);
            const controllable = api.getControllableMarbles(gs, pos);
            const marbleOf = c => gs.players[c.owner].marbles[c.marbleId];

            const tryPlay = moveData => {
                const s = copyState(gs);
                const result = api.processCardPlay(s, pos, card, moveData);
                if (result && result.success) add({ kind: 'play', cardIndex, moveData }, s);
            };

            if (value === 'joker') {
                for (const c of controllable) {
                    const source = marbleOf(c);
                    if (source.location !== 'track' && source.location !== 'start') continue;
                    for (const target of gs.playerOrder) {
                        if (target === c.owner) continue;
                        for (const targetMarbleId in gs.players[target].marbles) {
                            if (gs.players[target].marbles[targetMarbleId].location !== 'track') continue;
                            tryPlay({ marbleOwner: c.owner, sourceMarbleId: c.marbleId, targetPlayer: target, targetMarbleId });
                        }
                    }
                }
                return;
            }

            if (value === 7 || value === 9) {
                findSplits(gs, pos, cardIndex, value, add);
                return;
            }

            if (value === 8) {
                for (const c of controllable) {
                    if (marbleOf(c).location === 'track') tryPlay({ marbleId: c.marbleId, marbleOwner: c.owner });
                }
                return;
            }

            if (value === 1 || value === 'face') {
                // Coming out of start (one marble per player is enough: they're all the same)
                const owners = [...new Set(controllable.map(c => c.owner))];
                for (const owner of owners) {
                    const inStart = Object.keys(gs.players[owner].marbles).find(id => gs.players[owner].marbles[id].location === 'start');
                    if (inStart) tryPlay({ action: 'enter', marbleId: inStart, marbleOwner: owner });
                }
            }

            const spaces = value === 'face' ? 10 : value;
            if (typeof spaces !== 'number' || isNaN(spaces)) return;
            for (const c of controllable) {
                const marble = marbleOf(c);
                if (marble.location !== 'track' && marble.location !== 'home') continue;
                for (const enterHome of homeChoices(gs, c.owner, marble, spaces)) {
                    tryPlay(withHome({ marbleId: c.marbleId, marbleOwner: c.owner }, enterHome));
                }
            }
        });

        moves.sort((a, b) => b.value - a.value);
        return moves;
    }

    // 7: forward with one marble, or split forward between two.
    // 9: forward 1-8 with one marble, then the rest backward with a different one.
    // Tried out exactly the way the server plays them: first half, then second half.
    function findSplits(gs, pos, cardIndex, cardType, add) {
        const maxFirst = cardType === 7 ? 7 : 8;
        for (const a of api.getControllableMarbles(gs, pos)) {
            const marbleA = gs.players[a.owner].marbles[a.marbleId];
            if (marbleA.location !== 'track' && marbleA.location !== 'home') continue;

            for (let spaces = 1; spaces <= maxFirst; spaces++) {
                for (const enterHome of homeChoices(gs, a.owner, marbleA, spaces)) {
                    const first = withHome({ marbleId: a.marbleId, marbleOwner: a.owner, spaces }, enterHome);

                    // The server's check before a split 7: with only one marble able to move, it must use all 7
                    if (cardType === 7 && spaces < 7) {
                        const willFinish = api.wouldBeFinishedAfterMove(gs, a.owner, a.marbleId, enterHome);
                        if (api.countMoveableMarbles(gs, pos, willFinish) === 1) continue;
                    }

                    const s1 = copyState(gs);
                    if (!api.moveForward(s1, a.owner, first, spaces).success) continue;
                    if (cardType === 7 && spaces === 7) {
                        add({ kind: 'split', cardIndex, cardType, first, second: null }, s1);
                        continue;
                    }

                    const rest = (cardType === 7 ? 7 : 9) - spaces;
                    for (const b of api.getControllableMarbles(s1, pos)) {
                        if (b.owner === a.owner && b.marbleId === a.marbleId) continue;
                        const marbleB = s1.players[b.owner].marbles[b.marbleId];
                        if (cardType === 9) {
                            if (marbleB.location !== 'track') continue;
                            const s2 = copyState(s1);
                            const second = { marbleId: b.marbleId, marbleOwner: b.owner };
                            if (api.moveBackwards(s2, b.owner, second, rest).success) {
                                add({ kind: 'split', cardIndex, cardType, first, second }, s2);
                            }
                            continue;
                        }
                        if (marbleB.location !== 'track' && marbleB.location !== 'home') continue;
                        for (const enterHome2 of homeChoices(s1, b.owner, marbleB, rest)) {
                            const s2 = copyState(s1);
                            const second = withHome({ marbleId: b.marbleId, marbleOwner: b.owner }, enterHome2);
                            if (api.moveForward(s2, b.owner, second, rest).success) {
                                add({ kind: 'split', cardIndex, cardType, first, second }, s2);
                            }
                        }
                    }
                }
            }
        }
    }

    // ---------- Judging a position ----------

    // How far along a marble is: 0 in start, more the closer it is to its home entrance, most once home
    function progress(s, owner, marble) {
        if (marble.location === 'start') return 0;
        if (marble.location === 'home') return 100 + marble.position * 3;
        const toHomeEntry = (s.board[owner].homeEntry - marble.position + 72) % 72;
        return 12 + (71 - toHomeEntry);
    }

    // Our team's progress minus the other team's, with a small worry for marbles an opponent could land on
    function scoreBoard(s, pos) {
        const team = [pos, api.getTeammate(s, pos)];
        let total = 0;
        const ours = [];
        const theirs = [];
        for (const p of s.playerOrder) {
            const mine = team.includes(p);
            for (const id in s.players[p].marbles) {
                const marble = s.players[p].marbles[id];
                total += (mine ? 1 : -1) * progress(s, p, marble);
                if (marble.location === 'track') (mine ? ours : theirs).push(marble.position);
            }
        }
        for (const p of ours) {
            for (const q of theirs) {
                const gap = (p - q + 72) % 72;
                if (gap >= 1 && gap <= 13) total -= 3;
            }
        }
        return total;
    }

    // Save the flexible cards for when they matter
    function cardCost(card) {
        if (!card) return 0;
        if (card.value === 'Joker') return 12;
        if (card.value === '7') return 2;
        return 0;
    }

    // ---------- Housekeeping ----------

    // Picks up any bot turn that got missed, and closes tables everyone has walked away from
    setInterval(() => {
        try {
            for (const gs of api.allTables()) {
                if (!hasBots(gs)) continue;
                if (hasConnectedPerson(gs)) {
                    lastPersonSeen[gs.id] = Date.now();
                    kick(gs);
                    continue;
                }
                if (!lastPersonSeen[gs.id]) lastPersonSeen[gs.id] = Date.now();
                if (Date.now() - lastPersonSeen[gs.id] > ABANDONED_TABLE_MS) {
                    console.log(`[BOTS] Closing ${gs.id}: no one has been there for 30 minutes`);
                    stop(gs);
                    api.closeTable(gs);
                }
            }
        } catch (err) {
            api.logError('bot-watchdog', err);
        }
    }, WATCHDOG_MS).unref();

    return { kick, stop, nextName, hasPeople, isBot, findMoves };
};
