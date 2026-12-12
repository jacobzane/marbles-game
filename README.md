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
