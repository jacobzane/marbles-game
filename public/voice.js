// ============ VOICE CHAT ============
// Lets the 4 players at a table talk to each other. Audio goes directly between the
// browsers (WebRTC); the game server only passes connection details along (see server.js).
// Everyone at the table hears voice chat even before joining it ("listening": no microphone),
// unless they turn that off in the Menu. Tapping Voice turns their microphone on.
// Uses globals from game.js: socket, currentTableId, myPosition, gameState, showToast.
(function () {
    const SPEAKING_LEVEL = 0.035;   // loudness (RMS, 0-1) that counts as talking
    const SPEAKING_HOLD_MS = 350;   // keep the glow on briefly between words
    const HEAR_KEY = 'marblesHearVoice';

    const state = {
        active: false,        // this player has joined voice (mic on or muted)
        listening: false,     // hearing voice chat without a microphone
        hearVoice: localStorage.getItem(HEAR_KEY) !== '0',
        joining: false,
        muted: false,
        myPos: null,
        localStream: null,
        iceServers: [],
        audioCtx: null,
        peers: {},            // position -> { pc, offerer, pending: [], audioEl }
        members: {},          // position -> { muted, listener } for everyone in voice at the table
        meters: {},           // position -> { analyser, data, lastLoud }
        speaking: new Set()
    };

    // ---------- UI ----------
    const controls = document.createElement('div');
    controls.className = 'voice-controls';
    controls.innerHTML = `
        <button id="voiceJoinBtn" class="voice-btn voice-join" title="Join voice chat">🎧 Voice</button>
        <button id="voiceMuteBtn" class="voice-btn voice-mute" title="Mute or unmute your microphone">🎤</button>
        <button id="voiceLeaveBtn" class="voice-btn voice-leave" title="Leave voice chat">Leave</button>
    `;
    document.body.appendChild(controls);
    const joinBtn = controls.querySelector('#voiceJoinBtn');
    const muteBtn = controls.querySelector('#voiceMuteBtn');
    const leaveBtn = controls.querySelector('#voiceLeaveBtn');

    joinBtn.addEventListener('click', join);
    muteBtn.addEventListener('click', toggleMute);
    leaveBtn.addEventListener('click', leave);

    // Seats with a microphone on (listeners don't count)
    function talkers() {
        return Object.keys(state.members).filter(p => !state.members[p].listener);
    }

    function seated() {
        if (!currentTableId || !myPosition) return false;
        const active = document.querySelector('.screen.active');
        return !!active && ['gameScreen', 'waitingScreen', 'lobbyScreen', 'winScreen'].includes(active.id);
    }

    function renderControls() {
        const show = seated();
        controls.classList.toggle('visible', show);
        document.body.classList.toggle('voice-visible', show);
        controls.classList.toggle('in-voice', state.active);
        joinBtn.disabled = state.joining;
        joinBtn.textContent = state.joining ? '🎧 Connecting…' : '🎧 Voice';
        const others = talkers().filter(p => p !== myPosition).length;
        joinBtn.classList.toggle('others-talking', !state.active && others > 0);
        if (!state.active && others > 0) joinBtn.textContent = `🎧 Voice (${others})`;
        muteBtn.textContent = state.muted ? '🔇 Muted' : '🎤 On';
        muteBtn.classList.toggle('is-muted', state.muted);
    }

    // Seat names on the board: 🎧 for players in voice, 🔇 when muted, green glow while talking
    function decorateBoard() {
        const svg = document.getElementById('gameBoard');
        if (!svg) return;
        svg.querySelectorAll('.voice-badge').forEach(el => el.remove());
        svg.querySelectorAll('.seat-name').forEach(label => {
            const pos = label.dataset.seat;
            label.classList.toggle('speaking', state.speaking.has(pos));
            const member = state.members[pos];
            if (!member || member.listener) return;
            let box;
            try { box = label.getBBox(); } catch (err) { return; }
            const badge = document.createElementNS('http://www.w3.org/2000/svg', 'text');
            badge.setAttribute('class', 'voice-badge');
            badge.setAttribute('x', box.x + box.width + 14);
            badge.setAttribute('y', label.getAttribute('y'));
            badge.setAttribute('dominant-baseline', 'middle');
            badge.setAttribute('text-anchor', 'middle');
            badge.setAttribute('font-size', '18');
            const transform = label.getAttribute('transform');
            if (transform) badge.setAttribute('transform', transform);
            badge.textContent = member.muted ? '🔇' : '🎧';
            svg.appendChild(badge);
        });
        document.querySelectorAll('.lobby-player[data-position]').forEach(el => {
            const pos = el.dataset.position;
            el.classList.toggle('speaking', state.speaking.has(pos));
            el.classList.toggle('in-voice', !!(state.members[pos] && !state.members[pos].listener));
        });
    }

    function updateSpeakingClasses() {
        document.querySelectorAll('#gameBoard .seat-name').forEach(label => {
            label.classList.toggle('speaking', state.speaking.has(label.dataset.seat));
        });
        document.querySelectorAll('.lobby-player[data-position]').forEach(el => {
            el.classList.toggle('speaking', state.speaking.has(el.dataset.position));
        });
    }

    // ---------- Joining and leaving ----------
    async function join() {
        if (state.active || state.joining) return;
        if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia || !window.RTCPeerConnection) {
            showToast('Voice chat needs a secure (https) page in a current browser');
            return;
        }
        state.joining = true;
        renderControls();
        try {
            // Created and resumed during the tap: phones only allow audio to start from a tap
            if (!state.audioCtx) state.audioCtx = new (window.AudioContext || window.webkitAudioContext)();
            state.audioCtx.resume().catch(() => {});
            if (window.Sound) window.Sound.setCallAudio(true); // iPhones: call audio, so the microphone can start
            state.localStream = await getMicrophone();
        } catch (err) {
            if (window.Sound) window.Sound.setCallAudio(false);
            state.joining = false;
            renderControls();
            showToast(err && err.name === 'NotAllowedError'
                ? 'Microphone blocked. Allow it in your browser settings to use voice.'
                : 'Could not start your microphone');
            return;
        }
        state.joining = false;
        Object.keys(state.peers).forEach(closePeer); // the listening calls; everyone is called again with the microphone
        state.listening = false;
        state.active = true;
        state.muted = false;
        meter(myPosition, state.localStream);
        socket.emit('voiceJoin');
        renderControls();
    }

    // Hear the table's voice chat without a microphone
    function startListening() {
        if (state.active || state.listening || !state.hearVoice || !currentTableId || !myPosition) return;
        if (!window.RTCPeerConnection) return;
        state.listening = true;
        if (!state.audioCtx) {
            try { state.audioCtx = new (window.AudioContext || window.webkitAudioContext)(); } catch (err) { /* no level meters */ }
        }
        socket.emit('voiceJoin', { listen: true });
    }

    function setHearVoice(on) {
        state.hearVoice = on;
        localStorage.setItem(HEAR_KEY, on ? '1' : '0');
        if (on) startListening();
        else if (state.listening) {
            socket.emit('voiceLeave');
            teardown();
        }
    }

    function getMicrophone() {
        return navigator.mediaDevices.getUserMedia({
            audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true },
            video: false
        });
    }

    function leave() {
        if (!state.active && !state.joining) return;
        socket.emit('voiceLeave');
        teardown();
        startListening(); // still hear the others
    }

    function teardown() {
        Object.keys(state.peers).forEach(closePeer);
        if (state.localStream) state.localStream.getTracks().forEach(t => t.stop());
        state.localStream = null;
        if (window.Sound) window.Sound.setCallAudio(false);
        state.active = false;
        state.listening = false;
        state.joining = false;
        state.muted = false;
        delete state.members[myPosition];
        delete state.meters[myPosition];
        state.speaking.clear();
        renderControls();
        decorateBoard();
    }

    function toggleMute() {
        if (!state.active || !state.localStream) return;
        state.muted = !state.muted;
        state.localStream.getAudioTracks().forEach(t => { t.enabled = !state.muted; });
        socket.emit('voiceMute', { muted: state.muted });
        renderControls();
    }

    // ---------- Calls to each other player ----------
    function createPeer(pos, offerer) {
        closePeer(pos);
        const pc = new RTCPeerConnection({ iceServers: state.iceServers });
        const peer = { pc, offerer, pending: [], audioEl: null };
        state.peers[pos] = peer;

        if (state.localStream) state.localStream.getTracks().forEach(track => pc.addTrack(track, state.localStream));
        else if (offerer) pc.addTransceiver('audio', { direction: 'recvonly' }); // listening: receive only

        pc.onicecandidate = (e) => {
            if (e.candidate) socket.emit('voiceSignal', { to: pos, candidate: e.candidate.toJSON() });
        };
        pc.ontrack = (e) => playRemote(pos, e.streams[0] || new MediaStream([e.track]));
        pc.onconnectionstatechange = () => {
            if (state.peers[pos] !== peer) return;
            if (pc.connectionState === 'failed' && peer.offerer) {
                // Network changed (e.g. Wi-Fi to cellular): try again with fresh routes
                makeOffer(pos, true);
            }
        };

        if (offerer) makeOffer(pos, false);
        return peer;
    }

    async function makeOffer(pos, iceRestart) {
        const peer = state.peers[pos];
        if (!peer) return;
        try {
            const offer = await peer.pc.createOffer({ iceRestart });
            await peer.pc.setLocalDescription(offer);
            socket.emit('voiceSignal', { to: pos, description: { type: offer.type, sdp: offer.sdp } });
        } catch (err) {
            console.warn('[VOICE] offer failed', err);
        }
    }

    function closePeer(pos) {
        const peer = state.peers[pos];
        if (!peer) return;
        delete state.peers[pos];
        try { peer.pc.close(); } catch (err) { /* already closed */ }
        if (peer.audioEl) {
            peer.audioEl.srcObject = null;
            peer.audioEl.remove();
        }
        delete state.meters[pos];
        state.speaking.delete(pos);
    }

    function playRemote(pos, stream) {
        const peer = state.peers[pos];
        if (!peer) return;
        if (!peer.audioEl) {
            peer.audioEl = document.createElement('audio');
            peer.audioEl.autoplay = true;
            peer.audioEl.setAttribute('playsinline', '');
            peer.audioEl.className = 'voice-audio';
            document.body.appendChild(peer.audioEl);
        }
        peer.audioEl.srcObject = stream;
        peer.audioEl.play().catch(() => {
            // Phones only start sound after a tap: try again on the next one
            if (!state.toldToTap) {
                state.toldToTap = true;
                showToast('Tap the screen to hear voice chat');
            }
        });
        meter(pos, stream);
    }

    let leftPage = false;
    document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'hidden') leftPage = true; });

    function resumeAllAudio() {
        if (state.audioCtx && state.audioCtx.state !== 'running') state.audioCtx.resume().catch(() => {});
        const cameBack = leftPage;
        leftPage = false;
        Object.values(state.peers).forEach(p => {
            if (!p.audioEl || !p.audioEl.srcObject) return;
            if (cameBack) {
                // iPhones can leave the sound dead after switching apps: hook it up again
                const stream = p.audioEl.srcObject;
                p.audioEl.srcObject = null;
                p.audioEl.srcObject = stream;
                p.audioEl.play().catch(() => {});
            } else if (p.audioEl.paused) {
                p.audioEl.play().catch(() => {});
            }
        });
    }
    ['pointerdown', 'touchend', 'click', 'keydown'].forEach(type =>
        document.addEventListener(type, resumeAllAudio, { capture: true, passive: true }));

    async function flushCandidates(peer) {
        const pending = peer.pending.splice(0);
        for (const c of pending) {
            await peer.pc.addIceCandidate(c).catch(() => {});
        }
    }

    // ---------- Messages from the server ----------
    socket.on('voiceWelcome', (data) => {
        if (!state.active && !state.listening) return;
        state.myPos = data.position;
        state.iceServers = data.iceServers || [];
        state.members[data.position] = { muted: state.muted, listener: !state.active };
        data.peers.forEach(p => {
            state.members[p.position] = { muted: p.muted, listener: !!p.listener };
            createPeer(p.position, true);
        });
        if (state.muted) socket.emit('voiceMute', { muted: true });
        renderControls();
        decorateBoard();
    });

    socket.on('voicePeerJoined', ({ position, listener }) => {
        if (position === myPosition) return;
        state.members[position] = { muted: false, listener: !!listener };
        if (state.active || state.listening) closePeer(position); // drop any stale call; they will call us if needed
        renderControls();
        decorateBoard();
    });

    socket.on('voicePeerLeft', ({ position }) => {
        if (position === myPosition) return;
        delete state.members[position];
        closePeer(position);
        renderControls();
        decorateBoard();
    });

    socket.on('voiceState', ({ position, muted }) => {
        if (state.members[position]) state.members[position].muted = muted;
        decorateBoard();
    });

    socket.on('voiceRoster', ({ members }) => {
        const mine = state.members[myPosition];
        state.members = {};
        if (mine && (state.active || state.listening)) state.members[myPosition] = mine;
        members.forEach(m => { state.members[m.position] = { muted: m.muted, listener: !!m.listener }; });
        renderControls();
        decorateBoard();
    });

    socket.on('voiceSignal', async ({ from, description, candidate }) => {
        if (!state.active && !state.listening) return;
        let peer = state.peers[from];
        try {
            if (description && description.type === 'offer') {
                if (peer && peer.offerer && peer.pc.signalingState !== 'stable') {
                    // Both called each other at once: the lower seat number's call wins
                    if (myPosition < from) return;
                    peer = createPeer(from, false);
                }
                if (!peer) peer = createPeer(from, false);
                await peer.pc.setRemoteDescription(description);
                await flushCandidates(peer);
                const answer = await peer.pc.createAnswer();
                await peer.pc.setLocalDescription(answer);
                socket.emit('voiceSignal', { to: from, description: { type: answer.type, sdp: answer.sdp } });
            } else if (description && description.type === 'answer') {
                if (!peer || peer.pc.signalingState !== 'have-local-offer') return;
                await peer.pc.setRemoteDescription(description);
                await flushCandidates(peer);
            } else if (candidate) {
                if (!peer) return;
                if (!peer.pc.remoteDescription) peer.pending.push(candidate);
                else await peer.pc.addIceCandidate(candidate).catch(() => {});
            }
        } catch (err) {
            console.warn('[VOICE] signal handling failed', err);
        }
    });

    // Back at the table after a reconnect or reload: rejoin voice if we were in it
    socket.on('joinSuccess', () => {
        socket.emit('voiceRosterRequest');
        Object.keys(state.peers).forEach(closePeer);
        if (state.active) socket.emit('voiceJoin');
        else {
            state.listening = false;
            startListening();
        }
        renderControls();
    });

    socket.on('disconnect', () => {
        // The server drops us from voice; calls are rebuilt after rejoining the table
        Object.keys(state.peers).forEach(closePeer);
        state.members = state.active ? { [myPosition]: { muted: state.muted, listener: false } } : {};
        decorateBoard();
    });

    socket.on('tableClosed', teardown);
    socket.on('handedOver', teardown);
    socket.on('joinError', () => { if (!currentTableId) teardown(); });
    document.getElementById('leaveTableBtn').addEventListener('click', teardown);
    document.getElementById('closeTableBtn').addEventListener('click', teardown);

    // Phones may stop the microphone while the app is in the background; get it back on return
    document.addEventListener('visibilitychange', async () => {
        if (document.visibilityState !== 'visible' || !state.active || !state.localStream) return;
        if (state.audioCtx) state.audioCtx.resume().catch(() => {});
        const track = state.localStream.getAudioTracks()[0];
        if (track && track.readyState === 'live') return;
        try {
            const fresh = await getMicrophone();
            const newTrack = fresh.getAudioTracks()[0];
            newTrack.enabled = !state.muted;
            Object.values(state.peers).forEach(p => {
                const sender = p.pc.getSenders().find(s => s.track && s.track.kind === 'audio') || p.pc.getSenders()[0];
                if (sender) sender.replaceTrack(newTrack).catch(() => {});
            });
            state.localStream.getTracks().forEach(t => t.stop());
            state.localStream = fresh;
            meter(myPosition, fresh);
        } catch (err) {
            showToast('Your microphone stopped. Tap Leave, then Voice to restart it.');
        }
    });

    // ---------- Who is talking ----------
    function meter(pos, stream) {
        if (!state.audioCtx || !stream) return;
        try {
            const source = state.audioCtx.createMediaStreamSource(stream);
            const analyser = state.audioCtx.createAnalyser();
            analyser.fftSize = 512;
            source.connect(analyser);
            state.meters[pos] = { analyser, data: new Uint8Array(analyser.fftSize), lastLoud: 0 };
        } catch (err) {
            console.warn('[VOICE] level meter unavailable', err);
        }
    }

    setInterval(() => {
        const now = Date.now();
        let changed = false;
        for (const [pos, m] of Object.entries(state.meters)) {
            m.analyser.getByteTimeDomainData(m.data);
            let sum = 0;
            for (let i = 0; i < m.data.length; i++) {
                const v = (m.data[i] - 128) / 128;
                sum += v * v;
            }
            const level = Math.sqrt(sum / m.data.length);
            const silenced = pos === myPosition ? state.muted : !!(state.members[pos] && state.members[pos].muted);
            if (level > SPEAKING_LEVEL && !silenced) m.lastLoud = now;
            const talking = now - m.lastLoud < SPEAKING_HOLD_MS;
            if (talking !== state.speaking.has(pos)) {
                if (talking) state.speaking.add(pos); else state.speaking.delete(pos);
                changed = true;
            }
        }
        if (changed) updateSpeakingClasses();
    }, 100);

    // Show or hide the voice buttons as the player moves between screens
    setInterval(renderControls, 500);
    renderControls();

    window.voiceChat = { decorateBoard, state, setHearVoice, hearsVoice: () => state.hearVoice };
})();
