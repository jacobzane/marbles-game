// ============ SOUND EFFECTS ============
// All sounds are made on the fly with the Web Audio API: no files to download.
// Phones only allow audio after a tap, so the engine wakes up (again, if needed) on every touch.
// iPhones also pause it when the phone locks or you switch apps, and can leave it claiming to
// run while making no sound at all. So the engine is replaced with a fresh one (on the next tap,
// which phones require) whenever it may be broken: after a trip away from the page, when sounds
// are switched back on, when it won't start, or when its clock has stopped.
(function () {
    const MUTE_KEY = 'marblesSoundMuted';
    let ctx = null;
    let master = null;
    let muted = localStorage.getItem(MUTE_KEY) === '1';
    let lastStep = 0;
    let made = 0;              // engines started (shown in the debug panel)
    let needsFresh = false;    // replace the engine on the next tap
    let why = '';              // why it was last replaced (debug panel)
    let lastFresh = 0;

    function ensureContext() {
        if (!ctx) {
            const AudioCtx = window.AudioContext || window.webkitAudioContext;
            if (!AudioCtx) return null;
            ctx = new AudioCtx();
            made++;
            master = ctx.createGain();
            master.gain.value = 0.5;
            master.connect(ctx.destination);
        }
        // 'suspended' before the first tap; 'interrupted' on iPhones after the phone locks
        if (ctx.state !== 'running') ctx.resume().catch(() => {});
        return ctx;
    }

    // iPhones (Safari 17+): play game sounds even when the ring/silent switch is on.
    // Voice chat switches to call audio while it's on, so the microphone works.
    let inCall = false;
    function setCallAudio(on) {
        inCall = on;
        try {
            if (navigator.audioSession) navigator.audioSession.type = on ? 'play-and-record' : 'playback';
        } catch (err) { /* older phones: nothing to do */ }
    }
    setCallAudio(false);

    function markBroken(reason) {
        if (!needsFresh) why = reason;
        needsFresh = true;
    }

    // Throw the old engine away and nudge the phone into giving this page its sound back
    function startFresh() {
        const old = ctx;
        ctx = null;
        master = null;
        lastFresh = Date.now();
        if (old) old.close().catch(() => {});
        if (!inCall) {
            try {
                if (navigator.audioSession) {
                    navigator.audioSession.type = 'auto';
                    navigator.audioSession.type = 'playback';
                }
            } catch (err) { /* older phones: nothing to do */ }
        }
    }

    // A silent blip during the tap finishes waking audio on iPhones
    function blip(c) {
        try {
            const b = c.createBufferSource();
            b.buffer = c.createBuffer(1, 1, 22050);
            b.connect(c.destination);
            b.start(0);
        } catch (err) { /* ignore */ }
    }

    document.addEventListener('visibilitychange', () => {
        if (document.visibilityState === 'hidden') markBroken('left the page');
        else if (ctx && ctx.state !== 'running') ctx.resume().catch(() => {}); // sometimes works without a tap
    });
    window.addEventListener('pageshow', (e) => { if (e.persisted) markBroken('back/forward'); });

    function wakeAudio() {
        // At most one replacement per second and a half: one tap fires several events
        if (needsFresh && Date.now() - lastFresh > 1500) {
            needsFresh = false;
            startFresh();
        }
        const wasRunning = ctx && ctx.state === 'running';
        const c = ensureContext();
        if (!c || wasRunning) return;
        blip(c);
        // Still not running shortly after a tap: replace it on the next one
        setTimeout(() => {
            if (ctx === c && c.state !== 'running' && !document.hidden) markBroken('would not start');
        }, 600);
    }

    // A running engine's clock always moves. If it has stopped, the engine is dead: replace it.
    let lastClock = null;
    setInterval(() => {
        if (!ctx || document.hidden || ctx.state !== 'running') { lastClock = null; return; }
        if (lastClock !== null && ctx.currentTime === lastClock) markBroken('clock stopped');
        lastClock = ctx.currentTime;
    }, 2000);

    ['pointerdown', 'touchend', 'click', 'keydown'].forEach(evt =>
        document.addEventListener(evt, wakeAudio, { capture: true, passive: true }));

    // One tone with a quick attack and a smooth fade
    function tone({ freq, freqEnd, type = 'sine', start = 0, duration = 0.15, volume = 0.3, attack = 0.005 }) {
        const t = ctx.currentTime + start;
        const osc = ctx.createOscillator();
        const gain = ctx.createGain();
        osc.type = type;
        osc.frequency.setValueAtTime(freq, t);
        if (freqEnd) osc.frequency.exponentialRampToValueAtTime(freqEnd, t + duration);
        gain.gain.setValueAtTime(0.0001, t);
        gain.gain.exponentialRampToValueAtTime(volume, t + attack);
        gain.gain.exponentialRampToValueAtTime(0.0001, t + duration);
        osc.connect(gain).connect(master);
        osc.start(t);
        osc.stop(t + duration + 0.05);
    }

    // Filtered noise, for swishes and thumps
    function noise({ start = 0, duration = 0.2, volume = 0.2, freq = 1200, freqEnd, q = 1 }) {
        const t = ctx.currentTime + start;
        const length = Math.ceil(ctx.sampleRate * duration);
        const buffer = ctx.createBuffer(1, length, ctx.sampleRate);
        const data = buffer.getChannelData(0);
        for (let i = 0; i < length; i++) data[i] = Math.random() * 2 - 1;
        const src = ctx.createBufferSource();
        src.buffer = buffer;
        const filter = ctx.createBiquadFilter();
        filter.type = 'bandpass';
        filter.Q.value = q;
        filter.frequency.setValueAtTime(freq, t);
        if (freqEnd) filter.frequency.exponentialRampToValueAtTime(freqEnd, t + duration);
        const gain = ctx.createGain();
        gain.gain.setValueAtTime(volume, t);
        gain.gain.exponentialRampToValueAtTime(0.0001, t + duration);
        src.connect(filter).connect(gain).connect(master);
        src.start(t);
    }

    const sounds = {
        // Tapping a card
        select: () => tone({ freq: 900, type: 'triangle', duration: 0.06, volume: 0.15 }),
        // A marble hopping one space (pitch wobbles a little so runs don't sound robotic)
        step: () => {
            const now = performance.now();
            if (now - lastStep < 40) return;
            lastStep = now;
            tone({ freq: 1500 + Math.random() * 300, type: 'sine', duration: 0.035, volume: 0.08 });
        },
        // A marble leaving start onto the track
        enter: () => {
            tone({ freq: 320, freqEnd: 760, type: 'sine', duration: 0.14, volume: 0.28 });
            tone({ freq: 1200, type: 'triangle', start: 0.1, duration: 0.08, volume: 0.1 });
        },
        // A marble landing on another marble: a hard "clack" with a thump underneath
        hit: () => {
            noise({ duration: 0.05, volume: 0.45, freq: 3200, q: 1.2 });
            tone({ freq: 2100, freqEnd: 1300, type: 'square', duration: 0.04, volume: 0.07 });
            tone({ freq: 190, freqEnd: 60, type: 'sine', duration: 0.22, volume: 0.5 });
        },
        // A card played onto the table
        play: () => {
            noise({ duration: 0.12, volume: 0.13, freq: 1500, freqEnd: 4000, q: 0.9 });
            tone({ freq: 600, type: 'triangle', start: 0.1, duration: 0.05, volume: 0.08 });
        },
        // Drawing a new card from the deck
        draw: () => noise({ duration: 0.16, volume: 0.12, freq: 4000, freqEnd: 1800, q: 1.2 }),
        // An opponent's marble sent back to start
        knock: () => {
            tone({ freq: 520, freqEnd: 110, type: 'triangle', duration: 0.35, volume: 0.35 });
            noise({ duration: 0.12, volume: 0.25, freq: 400, q: 0.8 });
        },
        // A teammate bumped to their home entrance
        bump: () => {
            noise({ duration: 0.3, volume: 0.15, freq: 500, freqEnd: 2500, q: 2 });
            tone({ freq: 500, freqEnd: 900, type: 'sine', start: 0.05, duration: 0.2, volume: 0.15 });
        },
        // A marble reaching a home space
        home: () => {
            tone({ freq: 784, type: 'sine', duration: 0.5, volume: 0.22 });
            tone({ freq: 1175, type: 'sine', start: 0.08, duration: 0.6, volume: 0.18 });
        },
        // The deck being riffled back together: a quick burst of little card flicks
        shuffle: () => {
            for (let i = 0; i < 7; i++) noise({ start: i * 0.032, duration: 0.03, volume: 0.1, freq: 3500 + Math.random() * 1500, q: 1.5 });
        },
        // A card thrown away: a soft swish and a sad little "wah-wahh"
        discard: () => {
            noise({ duration: 0.18, volume: 0.1, freq: 2500, freqEnd: 700, q: 0.7 });
            tone({ freq: 415, freqEnd: 392, type: 'triangle', start: 0.12, duration: 0.22, volume: 0.17 });
            tone({ freq: 370, freqEnd: 262, type: 'triangle', start: 0.36, duration: 0.5, volume: 0.17 });
        },
        // It's your turn
        yourTurn: () => {
            tone({ freq: 1047, type: 'sine', duration: 0.35, volume: 0.25 });
            tone({ freq: 1319, type: 'sine', start: 0.13, duration: 0.5, volume: 0.25 });
        },
        // Something you tried isn't allowed
        error: () => {
            tone({ freq: 220, type: 'triangle', duration: 0.09, volume: 0.2 });
            tone({ freq: 196, type: 'triangle', start: 0.11, duration: 0.12, volume: 0.2 });
        },
        // Someone joined the table
        join: () => {
            tone({ freq: 660, type: 'sine', duration: 0.12, volume: 0.2 });
            tone({ freq: 990, type: 'sine', start: 0.09, duration: 0.18, volume: 0.2 });
        },
        // Cards being dealt at the start of a game
        deal: () => {
            for (let i = 0; i < 5; i++) noise({ start: i * 0.08, duration: 0.06, volume: 0.12, freq: 2500, q: 1.5 });
        },
        // Winners
        win: () => {
            [523, 659, 784, 1047].forEach((f, i) => tone({ freq: f, type: 'triangle', start: i * 0.13, duration: 0.3, volume: 0.25 }));
            tone({ freq: 1047, type: 'sine', start: 0.55, duration: 1.0, volume: 0.25 });
            tone({ freq: 1319, type: 'sine', start: 0.55, duration: 1.0, volume: 0.18 });
            tone({ freq: 1568, type: 'sine', start: 0.55, duration: 1.0, volume: 0.15 });
        },
        // Losing team: a friendly "aww"
        lose: () => {
            tone({ freq: 392, freqEnd: 370, type: 'triangle', duration: 0.35, volume: 0.2 });
            tone({ freq: 349, freqEnd: 262, type: 'triangle', start: 0.35, duration: 0.6, volume: 0.2 });
        }
    };

    function play(name) {
        if (muted || !sounds[name]) return;
        if (!ensureContext() || ctx.state !== 'running') return;
        try {
            sounds[name]();
        } catch (err) {
            // A sound failing should never break the game
        }
    }

    // Turned on and off from the game's Menu (during a tap). Turning sounds back on always
    // starts a fresh engine, since a phone may have broken the old one while it sat unused.
    function setMuted(value) {
        muted = value;
        localStorage.setItem(MUTE_KEY, muted ? '1' : '0');
        if (!muted) {
            needsFresh = false;
            why = 'sounds switched on';
            startFresh();
            const c = ensureContext();
            if (c) blip(c);
        }
    }

    window.Sound = {
        play, setMuted, isMuted: () => muted, setCallAudio, isInCall: () => inCall,
        status: () => ({ state: ctx ? ctx.state : 'none', engines: made, needsFresh, lastReplaced: why, clock: ctx ? Math.round(ctx.currentTime * 10) / 10 : null })
    };
})();
