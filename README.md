# Marble Card Game

A multiplayer team-based marble racing game for exactly 4 players (2v2).


## Development Notes

The game uses:
- **Node.js + Express** for the server
- **Socket.IO** for real-time multiplayer
- **Vanilla JavaScript** for client-side logic
- **SVG** for board rendering


## Running it

The server needs a game password in the `GAME_PASSWORD` environment variable and will not start without one:

```
npm install
GAME_PASSWORD=choose-a-password npm start
```

Then open http://localhost:3000. On a host such as Render, set `GAME_PASSWORD` in the service's environment settings.

Players enter the password once; their browser remembers it and sends it whenever it reconnects. Changing the password asks everyone for the new one.

## Playtesting alone

`npm run playtest` starts the game on your computer, opens it in your browser and seats 3 computer players at your table. Type your name, tap **Start a new game**, wait for the bots to sit down, then tap **Start the game**. The bots need Microsoft Edge or Google Chrome installed. Press Ctrl+C in the terminal to stop.

`npm run playtest:phone` does the same, but opens the game in a window the size and shape of an iPhone, to check how it looks on a phone. Closing that window stops the playtest.

## Inviting friends

The host taps **Start a new game**, then **📨 Invite friends** and sends the link by text. Friends open it, type their name and are seated. The link includes the password, so they never have to type it. Only send it to people you'd give the password to.

Before the game starts, players can tap another seat to switch places (swapping with whoever sits there, person or computer). If someone's phone locks or they reload, they go back to their seat on their own.

The **☰ Menu** button at the top left has the rules, a sound on/off switch, an invite link while a computer player is in the game, **Leave** (a computer player takes your seat) and, for the host, **Start over** and **End the game for everyone**. Leaving, starting over and ending need a second tap.

Sound effects can be turned off in the Menu. On iPhones with iOS 17 or newer they play even with the silent switch on; on older iPhones the silent switch mutes them.

Add `?debug` to the address to show the debug panel.

## Computer players

Short on players? In the waiting room the host taps **🤖 Add computer** on any empty seat, and **✕** takes one out again. Computer players (Bot Ann, Bot Ben, Bot Cal, Bot Dee) run on the game server, play by the same rules (their moves go through the same checks as everyone else's) and wait a few seconds before each move so everyone can follow along.

- A friend who opens the invite link after the seats are full takes over a computer player's seat.
- Computer players pause while no person is connected and carry on when someone comes back. A table with only computer players left is closed, as is one nobody has been back to for 30 minutes.
- `bots.js` has the code. They try every move their cards allow on a scratch copy of the board and pick the one that leaves their team furthest ahead.

## Voice chat

Players at a table can tap **🎧 Voice** to talk to each other, in the waiting room and lobby as well as during the game. Everyone at the table hears voice chat even without tapping Voice (no microphone needed); **Hear voice chat** in the Menu turns that off, and the choice is remembered. Phones may need one tap on the screen before the sound starts. Audio goes directly between the players' browsers (WebRTC); the game server only passes connection details along, so voice adds almost no load to it.

- The microphone only works on a secure (`https://`) page, or on `localhost` when testing.
- On Wi-Fi, players usually connect directly. Phones on cell networks often can't, and need a relay (TURN) server. Without one, some players may hear no one. Configure one with environment variables:
  - `TURN_URLS`: comma-separated, e.g. `turn:turn.example.com:3478,turns:turn.example.com:5349`
  - `TURN_USERNAME` and `TURN_CREDENTIAL` for a relay with a fixed login, **or** `TURN_SECRET` for a relay using time-limited logins (coturn's `use-auth-secret`)
  - `STUN_URLS` (optional): defaults to Google's public STUN server
