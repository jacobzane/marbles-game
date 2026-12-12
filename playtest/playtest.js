// Play a test game on this computer: you take one seat, 3 computer players take the rest.
// Run from the main folder with:  npm run playtest
// To see it the size of an iPhone:  npm run playtest:phone
// Stop with Ctrl+C.
//
// The computer players run in a hidden copy of Microsoft Edge or Google Chrome,
// whichever is installed. They tap the board the same way a person does.

const { spawn, exec } = require('child_process');
const path = require('path');
const http = require('http');
const { chromium, devices } = require('playwright-core');

const PORT = process.env.PORT || 3000;
const PASSWORD = 'playtest';
const URL = `http://localhost:${PORT}`;
const BOT_NAMES = ['Bot Ann', 'Bot Ben', 'Bot Cal'];
const ROOT = path.join(__dirname, '..');

const PHONE = process.argv.includes('--phone');

let server = null;
let browser = null;
let phoneBrowser = null;
let stopping = false;

function log(msg) { console.log(`[playtest] ${msg}`); }

function stopAll(code = 0) {
  stopping = true;
  if (browser) browser.close().catch(() => {});
  if (phoneBrowser) phoneBrowser.close().catch(() => {});
  if (server) server.kill('SIGKILL');
  setTimeout(() => process.exit(code), 300);
}
process.on('SIGINT', () => { log('Stopping.'); stopAll(0); });

function isUp() {
  return new Promise(resolve => {
    http.get(`${URL}/health`, res => { res.resume(); resolve(res.statusCode === 200); })
      .on('error', () => resolve(false));
  });
}

async function startServer() {
  if (await isUp()) {
    log(`Something is already running at ${URL}. Close it first (or set PORT to another number).`);
    process.exit(1);
  }
  server = spawn(process.execPath, ['server.js'], {
    cwd: ROOT,
    env: { ...process.env, GAME_PASSWORD: PASSWORD, PORT: String(PORT) },
    stdio: ['ignore', 'ignore', 'inherit']
  });
  server.on('exit', code => { if (code) { log(`The game server stopped (code ${code}).`); stopAll(1); } });
  for (let i = 0; i < 100; i++) {
    if (await isUp()) return;
    await new Promise(r => setTimeout(r, 200));
  }
  log('The game server did not start. Did you run "npm install" in the main folder?');
  stopAll(1);
}

async function launchBrowser(extra = {}) {
  const tries = [];
  if (process.env.BOT_BROWSER) tries.push({ executablePath: process.env.BOT_BROWSER });
  tries.push({ channel: 'msedge' }, { channel: 'chrome' }, {});
  for (const opts of tries) {
    try { return await chromium.launch({ headless: true, ...opts, ...extra }); } catch (e) { /* try the next one */ }
  }
  log('Could not find Microsoft Edge or Google Chrome for the computer players. Install one of them and try again.');
  stopAll(1);
}

function openForYou(url) {
  if (process.env.NO_OPEN) return;
  const cmd = process.platform === 'win32' ? `start "" "${url}"`
    : process.platform === 'darwin' ? `open "${url}"` : `xdg-open "${url}"`;
  exec(cmd, err => { if (err) log(`Open this in your browser: ${url}`); });
}

// A window shaped like an iPhone (same screen size, touch and phone layout), for seeing how the game looks on a phone
async function openPhoneWindow(url) {
  phoneBrowser = await launchBrowser({ headless: false, args: ['--window-position=80,40'] });
  const phone = { ...devices['iPhone 15'] };
  delete phone.defaultBrowserType;
  const ctx = await phoneBrowser.newContext(phone);
  const page = await ctx.newPage();
  page.on('close', () => { if (!stopping) { log('The phone window was closed. Stopping.'); stopAll(0); } });
  await page.goto(url);
}

// ---------- computer player ----------

const snap = p => p.evaluate(() => ({
  stamp: gameState && gameState.movesLog && gameState.movesLog[0] ? gameState.movesLog[0].timestamp : 0,
  hand: gameState && myPosition && gameState.players[myPosition] ? gameState.players[myPosition].hand.length : 0
}));

const targetPoints = p => p.evaluate(() => getTapTargets().map(t => {
  const b = t.getBoundingClientRect();
  return { x: b.x + b.width / 2, y: b.y + b.height / 2 };
}));

async function waitForMove(p, stamp, ms) {
  for (let t = 0; t < ms; t += 100) {
    if ((await snap(p)).stamp !== stamp) return true;
    await p.waitForTimeout(100);
  }
  return false;
}

const pause = (p, min, max) => p.waitForTimeout(min + Math.random() * (max - min));

// Try cards in a random order; for each, tap a random highlighted spot until a move goes through.
async function takeTurn(p) {
  const start = await snap(p);
  const order = [...Array(start.hand).keys()].sort(() => Math.random() - 0.5);
  for (const idx of order) {
    if (await p.evaluate(i => selectedCard !== i, idx)) await p.click(`#playerHand .card >> nth=${idx}`);
    await pause(p, 250, 450);
    for (let step = 0; step < 6; step++) {
      const pts = await targetPoints(p);
      if (pts.length === 0) break;
      const pt = pts[Math.floor(Math.random() * pts.length)];
      await p.mouse.click(pt.x, pt.y);
      if (await waitForMove(p, start.stamp, 900)) return;
      await pause(p, 200, 400);
    }
    if ((await snap(p)).stamp !== start.stamp) return;
  }
  // Nothing could move: throw a card away
  if (await p.evaluate(() => selectedCard === null)) await p.click('#playerHand .card >> nth=0');
  await pause(p, 200, 300);
  if (await p.isEnabled('#discardBtn')) await p.click('#discardBtn');
  await waitForMove(p, start.stamp, 1500);
}

async function playForever(p, name) {
  for (;;) {
    try {
      const ready = await p.evaluate(() =>
        !!document.querySelector('#gameScreen.active') && gameState && gameState.gameStarted &&
        gameState.playerOrder[gameState.currentPlayerIndex] === myPosition &&
        turnGlowPlayerIndex === gameState.currentPlayerIndex && !isAnimating);
      if (ready) {
        await pause(p, 900, 1700); // think like a person
        await takeTurn(p);
      }
    } catch (e) {
      if (stopping || /closed|Target/.test(e.message)) return;
      log(`${name} had a hiccup: ${e.message.split('\n')[0]}`);
    }
    await p.waitForTimeout(400);
  }
}

async function joinYourGame(p, name) {
  await p.goto(`${URL}/#key=${PASSWORD}`);
  await p.waitForSelector('#tableLobbyScreen.active');
  let code = '';
  while (!code) {
    await p.click('#refreshTablesBtn').catch(() => {});
    await p.waitForTimeout(1500);
    code = await p.evaluate(() => {
      const card = document.querySelector('.table-card[data-invite-code]');
      return card ? card.dataset.inviteCode : '';
    });
  }
  await p.goto('about:blank'); // so the next address is a fresh page load, which reads the link
  await p.goto(`${URL}/#join=${code}&key=${PASSWORD}`);
  await p.waitForSelector('#inviteScreen.active');
  await p.fill('#inviteName', name);
  await p.click('#inviteJoinBtn');
  await p.waitForSelector('#waitingScreen.active, #lobbyScreen.active');
  log(`${name} sat down.`);
}

(async () => {
  log('Starting the game...');
  await startServer();
  browser = await launchBrowser();
  const bots = [];
  for (const name of BOT_NAMES) {
    const ctx = await browser.newContext({ viewport: { width: 1200, height: 900 } });
    const p = await ctx.newPage();
    p.on('dialog', d => d.dismiss());
    bots.push({ p, name });
  }
  if (PHONE) await openPhoneWindow(`${URL}/#key=${PASSWORD}`);
  else openForYou(`${URL}/#key=${PASSWORD}`);
  console.log('');
  console.log(PHONE ? '  A phone-sized window is opening. In it:' : '  A browser tab is opening. In it:');
  console.log('    1. Type your name and tap "Start a new game".');
  console.log('    2. Wait a few seconds: 3 computer players will sit down.');
  console.log('    3. Tap "Start the game".');
  console.log(`  (If no tab opened, go to ${URL} and use the password "${PASSWORD}".)`);
  console.log('  Press Ctrl+C here when you are done.');
  console.log('');
  for (const b of bots) await joinYourGame(b.p, b.name);
  log('Everyone is seated. Tap "Start the game" when ready. Have fun!');
  await Promise.all(bots.map(b => playForever(b.p, b.name)));
})().catch(e => {
  if (stopping) return;
  log(`Something went wrong: ${e.message}`);
  stopAll(1);
});
