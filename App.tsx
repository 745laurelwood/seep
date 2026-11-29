import React, { useState, useEffect, useReducer, useRef } from 'react';
import { flushSync } from 'react-dom';
import mqtt from 'mqtt';
import { Card, ChatMessage, GameState, House, Player, Spectator, Suit } from './types';
import { findSumCombinations, getPossibleMoves, canCaptureWithRank, canPerfectlyPartition, canCaptureFromFloor, getBuildOptions } from './utils/gameLogic';
import { sounds } from './utils/sound';
import { flipTransition } from '@laurelwood/card-class';
import { loadSession, saveSession, clearSession, SavedSession } from './utils/session';
import { createIdentity, restoreIdentity, serializeIdentity, makeInvite, parseInvite, createHostTransport, createClientTransport, HostTransport, ClientTransport, Identity, WirePacket } from './utils/secureTransport';
import { redactStateForSeat, revealPlayedCard, isLegalMove, sanitizeClientAction } from './utils/multiplayer';
import {
  getRankLabel,
  SEEP_ANIM_DURATION_MS, AI_BID_DELAY_MS, AI_PLAY_DELAY_MS, RESHUFFLE_DELAY_MS,
  EMPTY_SLOT_NAME, CHAT_MAX_LEN, SESSION_SAVE_DEBOUNCE_MS,
} from './constants';
import {
  NUM_PLAYERS,
  MIN_HOUSE_RANK, VALID_HOUSE_RANKS,
  getPointsForCard,
} from './rules';
import { Action, INITIAL_STATE, makeEmptyPlayer, gameReducer } from './gameReducer';
import { GameProvider, GameContextValue } from './GameContext';
import { MobileView } from './views/MobileView';
import { DesktopView } from './views/DesktopView';
import { Lobby } from './views/Lobby';

const MQTT_BROKER = 'wss://broker.emqx.io:8084/mqtt';

export default function App() {
  const [state, dispatch] = useReducer(gameReducer, INITIAL_STATE);

  // Local UI state
  const [selectedCardId, setSelectedCardId] = useState<string | null>(null);
  const [selectedFloorIds, setSelectedFloorIds] = useState<Set<string>>(new Set());
  const [selectedHouseIds, setSelectedHouseIds] = useState<Set<string>>(new Set());
  const [previewHouseId, setPreviewHouseId] = useState<string | null>(null);
  const [showMyCaptures, setShowMyCaptures] = useState(false);
  const [visualThrow, setVisualThrow] = useState<{ cardId: string; playerIndex: number } | null>(null);
  const [mobileOpponentSource, setMobileOpponentSource] = useState<{ cardId: string; playerIndex: number } | null>(null);
  const [visualCapturePile, setVisualCapturePile] = useState<string[]>([]);
  const [sweepingToPlayer, setSweepingToPlayer] = useState<number | null>(null);
  const [aiThinking, setAiThinking] = useState(false);
  const [showSeepAnim, setShowSeepAnim] = useState(false);
  const prevSeepsTotal = useRef(0);
  const logEndRef = useRef<HTMLDivElement>(null);

  // Mobile layout (phone-shaped) — detect via media query
  const [isMobile, setIsMobile] = useState(() =>
    typeof window !== 'undefined' && window.matchMedia('(max-width: 720px)').matches
  );
  useEffect(() => {
    const mq = window.matchMedia('(max-width: 720px)');
    const handler = (e: MediaQueryListEvent) => setIsMobile(e.matches);
    mq.addEventListener('change', handler);
    return () => mq.removeEventListener('change', handler);
  }, []);
  const [mobileLogOpen, setMobileLogOpen] = useState(false);
  const [mobileChatOpen, setMobileChatOpen] = useState(false);
  const [chatUnread, setChatUnread] = useState(0);
  const lastSeenChatLenRef = useRef(0);

  // Networking state
  const [isMultiplayer, setIsMultiplayer] = useState(false);
  const [isHost, setIsHost] = useState(false);
  const [peerId, setPeerId] = useState('');
  const [joinId, setJoinId] = useState('');
  const [inviteCode, setInviteCode] = useState('');
  const [playerName, setPlayerName] = useState(() => localStorage.getItem('seep_playerName') || '');
  const [fragileHouses, setFragileHouses] = useState(() => {
    const saved = localStorage.getItem('seep_fragileHouses');
    return saved !== null ? saved === 'true' : true;
  });
  const [myIndex, setMyIndex] = useState(0);
  const [isDisconnected, setIsDisconnected] = useState(false);
  const [savedSession, setSavedSession] = useState<SavedSession | null>(() => loadSession());
  const [isSpectator, setIsSpectator] = useState(false);
  const [joinError, setJoinError] = useState<string | null>(null);
  const mqttClientRef = useRef<mqtt.MqttClient | null>(null);
  const handleDataRef = useRef<(data: any, senderPeerId: string) => Promise<void>>(async () => {});
  const stateRef = useRef(state);
  const peerIdRef = useRef('');
  const isOrchestratingRef = useRef(false);
  const pendingSyncStateRef = useRef<GameState | null>(null);
  const clientRejoinRef = useRef<{ roomId: string; name: string; myPeerId: string } | null>(null);
  const wakeLockRef = useRef<any | null>(null);
  const hostInitializedRef = useRef(false);
  const hostRoomIdRef = useRef<string | null>(null);
  const inviteCodeRef = useRef('');
  const secureIdentityRef = useRef<Identity | null>(null);
  const identityPromiseRef = useRef<Promise<Identity> | null>(null);
  const hostTransportRef = useRef<HostTransport | null>(null);
  const clientTransportRef = useRef<ClientTransport | null>(null);
  const peerLastSeenRef = useRef(new Map<string, number>());
  const lastHostSeenRef = useRef(Date.now());
  const lastHandshakeRef = useRef(0);
  const executeOrchestratedMoveRef = useRef<(payload: any, commit: (payload: any) => void, onStep1?: () => void) => Promise<void>>(async () => {});

  // Identity of *this* host session. Room ids are reused (session resume keeps
  // the old code, and the 4-char space is small on a shared public broker), so
  // a room id alone can't tell a live host from a stale tab that woke up and
  // rebroadcast a game from hours ago. Every SYNC_STATE carries the boot id,
  // the boot timestamp and a monotonic sequence; clients use those to reject
  // snapshots from an older host and out-of-order snapshots from the live one.
  const hostBootIdRef = useRef('');
  const hostBootTsRef = useRef(0);
  const syncSeqRef = useRef(0);

  const syncEnvelope = (payload: GameState) => ({
    type: 'SYNC_STATE',
    payload,
    hostBootId: hostBootIdRef.current,
    hostBootTs: hostBootTsRef.current,
    seq: ++syncSeqRef.current,
  });

  const ensureIdentity = (): Promise<Identity> => {
    if (!identityPromiseRef.current) identityPromiseRef.current = (async () => {
      const saved = localStorage.getItem('seep_transport_identity_v1');
      const identity = saved ? await restoreIdentity(JSON.parse(saved)) : await createIdentity();
      localStorage.setItem('seep_transport_identity_v1', JSON.stringify(await serializeIdentity(identity)));
      secureIdentityRef.current = identity;
      return identity;
    })();
    return identityPromiseRef.current;
  };

  const publishWire = (packet: WirePacket) => {
    const client = mqttClientRef.current;
    const room = hostRoomIdRef.current;
    if (client && room && packet.type === 'SECURE_MESSAGE' && packet.roomId === room) client.publish(`seep_game_${room}`, JSON.stringify(packet));
  };
  const sendToPeer = async (peerId: string, payload: unknown) => {
    const transport = hostTransportRef.current;
    if (!transport) return;
    try { publishWire(await transport.seal(peerId, payload)); } catch { /* peer has not reauthenticated yet */ }
  };
  const sendToHost = async (payload: unknown) => {
    const transport = clientTransportRef.current;
    if (!transport?.ready) return;
    try { publishWire(await transport.seal(payload)); } catch (error) { console.error('Encrypted send failed:', error); }
  };
  const broadcastMessage = async (payload: unknown) => {
    const snapshot = stateRef.current;
    const peers = [...snapshot.players.filter(p => p.isHuman).map(p => p.peerId), ...snapshot.spectators.map(p => p.peerId)];
    for (const id of peers) if (id && id !== secureIdentityRef.current?.peerId) await sendToPeer(id, payload);
  };
  const broadcastState = async (snapshot: GameState) => {
    const stamp = syncEnvelope(snapshot);
    for (const player of snapshot.players) {
      if (player.isHuman && player.peerId && player.peerId !== secureIdentityRef.current?.peerId) {
        await sendToPeer(player.peerId, { ...stamp, payload: redactStateForSeat(snapshot, player.id) });
      }
    }
    for (const spectator of snapshot.spectators) await sendToPeer(spectator.peerId, { ...stamp, payload: redactStateForSeat(snapshot) });
  };

  // Close any live client before opening another. Every mqtt.connect() that
  // isn't torn down leaves a still-subscribed socket whose message handler
  // keeps dispatching into the current reducer — including traffic from the
  // room it was connected to previously.
  const teardownClient = () => {
    const existing = mqttClientRef.current;
    mqttClientRef.current = null;
    hostTransportRef.current = null;
    clientTransportRef.current = null;
    if (existing) { try { existing.end(true); } catch { /* already gone */ } }
  };
  useEffect(() => () => teardownClient(), []);

  // Keep refs in sync
  useEffect(() => { stateRef.current = state; }, [state]);
  useEffect(() => { peerIdRef.current = peerId; }, [peerId]);
  useEffect(() => { localStorage.setItem('seep_playerName', playerName); }, [playerName]);
  useEffect(() => { localStorage.setItem('seep_fragileHouses', fragileHouses.toString()); }, [fragileHouses]);

  // ── Screen wake lock: keep screen on while game is active and visible ──
  useEffect(() => {
    if (state.gamePhase === 'LOBBY' || state.gamePhase === 'GAME_OVER') return;
    const lock = async () => {
      try {
        if ('wakeLock' in navigator && document.visibilityState === 'visible') {
          wakeLockRef.current = await (navigator as any).wakeLock.request('screen');
        }
      } catch (e) { /* not supported or denied — ignore */ }
    };
    lock();
    const onVis = () => { if (document.visibilityState === 'visible') lock(); };
    document.addEventListener('visibilitychange', onVis);
    return () => {
      document.removeEventListener('visibilitychange', onVis);
      wakeLockRef.current?.release().catch(() => {});
      wakeLockRef.current = null;
    };
  }, [state.gamePhase]);

  // ── Host-side wake: force reconnect if stale, rebroadcast state to clients ──
  useEffect(() => {
    if (!isMultiplayer || !isHost) return;
    const onVis = () => {
      if (document.visibilityState !== 'visible') return;
      const client = mqttClientRef.current;
      const roomId = hostRoomIdRef.current;
      if (!client || !roomId) return;
      try {
        if (!client.connected) { client.reconnect(); return; }
      } catch { /* fall through */ }
      try {
        void broadcastState(stateRef.current);
      } catch (e) { console.error('Host wake rebroadcast error:', e); }
    };
    document.addEventListener('visibilitychange', onVis);
    window.addEventListener('pageshow', onVis);
    return () => {
      document.removeEventListener('visibilitychange', onVis);
      window.removeEventListener('pageshow', onVis);
    };
  }, [isMultiplayer, isHost]);

  // ── Re-associate on tab/PWA wake: republish PLAYER_JOINED and force MQTT reconnect ──
  useEffect(() => {
    if (!isMultiplayer || isHost) return;
    const onVis = () => {
      if (document.visibilityState !== 'visible') return;
      const info = clientRejoinRef.current;
      const client = mqttClientRef.current;
      if (!info || !client) return;
      // If the socket is stale, force a reconnect. On successful reconnect,
      // our on('connect') handler will re-subscribe and re-publish PLAYER_JOINED.
      try {
        if (!client.connected) { client.reconnect(); return; }
      } catch { /* fall through to manual republish */ }
      // Socket still live — republish PLAYER_JOINED so the host rebroadcasts
      // SYNC_STATE to us in case we missed anything during the suspend.
      try {
        const transport = clientTransportRef.current;
        if (transport) { lastHandshakeRef.current = Date.now(); void transport.hello().then(publishWire).catch(() => {}); }
      } catch (e) { console.error('Client re-associate error:', e); }
    };
    document.addEventListener('visibilitychange', onVis);
    window.addEventListener('pageshow', onVis);
    return () => {
      document.removeEventListener('visibilitychange', onVis);
      window.removeEventListener('pageshow', onVis);
    };
  }, [isMultiplayer, isHost]);

  // ── Chat notification sound (plays for messages from others, not our own) ──
  const prevChatLenRef = useRef<number | null>(null);
  useEffect(() => {
    const len = state.chatLog?.length ?? 0;
    if (prevChatLenRef.current === null) {
      prevChatLenRef.current = len;
      return;
    }
    if (len > prevChatLenRef.current) {
      const latest = state.chatLog[len - 1];
      if (latest && latest.playerIndex !== myIndex) sounds.chat();
    }
    prevChatLenRef.current = len;
  }, [state.chatLog, myIndex]);

  // ── Chat unread tracking ──
  // Increment when chatLog grows while chat is closed; reset on open.
  useEffect(() => {
    const len = state.chatLog?.length ?? 0;
    const prev = lastSeenChatLenRef.current;
    if (len > prev) {
      if (isMobile && mobileChatOpen) {
        lastSeenChatLenRef.current = len;
      } else {
        setChatUnread(u => u + (len - prev));
      }
    } else if (len < prev) {
      lastSeenChatLenRef.current = len;
    }
  }, [state.chatLog, isMobile, mobileChatOpen]);

  // ── Auto-save host session ──
  // Serialising the whole game state into localStorage is a synchronous main-
  // thread write, and this effect sees every state change — including the ones
  // fired mid-animation. Trailing-debounce it so it lands between frames
  // instead of competing with the FLIP transitions.
  useEffect(() => {
    if (!isMultiplayer || !isHost || !state.roomId) return;
    if (state.gamePhase === 'LOBBY') return;
    if (state.gamePhase === 'GAME_OVER') { clearSession(); return; }
    const roomId = state.roomId;
    const t = setTimeout(() => {
      saveSession({ role: 'host', roomId, playerName, state });
    }, SESSION_SAVE_DEBOUNCE_MS);
    return () => clearTimeout(t);
  }, [isMultiplayer, isHost, state, playerName]);

  // Mirror host session persistence on the client side, but only once the
  // game is actually under way. Saving in LOBBY would surface a stale
  // resume hint after a player leaves a room before the round starts.
  useEffect(() => {
    if (!isMultiplayer || isHost || !state.roomId || !peerId) return;
    if (state.gamePhase === 'LOBBY' || state.gamePhase === 'GAME_OVER') {
      clearSession();
      return;
    }
    const me = state.players.find(p => p.peerId === peerId);
    saveSession({
      role: 'client',
      roomId: inviteCodeRef.current,
      playerName: me?.name || playerName,
      myPeerId: peerId,
    });
  }, [isMultiplayer, isHost, state.roomId, state.gamePhase, state.players, peerId, playerName]);

  // ── Seep animation ──
  useEffect(() => {
    if (!state?.seeps) return;
    const currentTotal = state.seeps.team0 + state.seeps.team1;
    if (state.gamePhase === 'BIDDING' || state.gamePhase === 'LOBBY') {
      if (currentTotal === 0) prevSeepsTotal.current = 0;
    }
    if (currentTotal > prevSeepsTotal.current) {
      sounds.seep();
      setShowSeepAnim(true);
      setTimeout(() => setShowSeepAnim(false), SEEP_ANIM_DURATION_MS);
    }
    prevSeepsTotal.current = currentTotal;
  }, [state?.seeps, state?.gamePhase]);

  // Every broker payload is authenticated and encrypted for one peer. Only
  // the authoritative host keeps all hands and the undealt deck.
  useEffect(() => {
    if (isHost && isMultiplayer && mqttClientRef.current && state.roomId) void broadcastState(state);
  }, [state, isHost, isMultiplayer]);

  useEffect(() => {
    handleDataRef.current = async (data: any, senderPeerId: string) => {
      const s = stateRef.current;
      if (!s.roomId || !data || typeof data !== 'object') return;
      peerLastSeenRef.current.set(senderPeerId, Date.now());
      const reply = (message: unknown) => sendToPeer(senderPeerId, message);
      const commit = (action: Action) => flushSync(() => dispatch(action));
      if (data.type === 'PLAYER_JOINED') {
        const name = typeof data.payload?.name === 'string' ? data.payload.name.trim().slice(0, 40) : '';
        if (!name) return;
        const peerId = senderPeerId;
        const specs = s.spectators ?? [];
        const existing = s.players.findIndex(p => p.peerId === peerId && p.isHuman);
        if (existing !== -1) {
          const players = s.players.map((p, index) => index === existing ? { ...p, isOnline: true } : p);
          commit({ type: 'UPDATE_PLAYERS', payload: players });
          await reply({ type: 'JOIN_ACCEPTED', peerId, role: 'player', playerIndex: existing });
          await broadcastState({ ...s, players });
          return;
        }
        if (specs.some(sp => sp.peerId === peerId)) {
          await reply({ type: 'JOIN_ACCEPTED', peerId, role: 'spectator' });
          await broadcastState(s);
          return;
        }
        if (s.players.some(p => p.isHuman && p.name === name) || specs.some(sp => sp.name === name)) {
          await reply({ type: 'JOIN_REJECTED', peerId, reason: 'NAME_TAKEN' });
          return;
        }
        if (s.gamePhase === 'LOBBY') {
          const slot = s.players.findIndex((p, index) => index !== 0 && p.name === EMPTY_SLOT_NAME);
          if (slot === -1) { await reply({ type: 'JOIN_REJECTED', peerId, reason: 'LOBBY_FULL' }); return; }
          const players = s.players.map((p, index) => index === slot ? { ...p, name, isHuman: true, peerId, isOnline: true } : p);
          commit({ type: 'UPDATE_PLAYERS', payload: players });
          await reply({ type: 'JOIN_ACCEPTED', peerId, role: 'player', playerIndex: slot });
          await broadcastState({ ...s, players });
          return;
        }
        const spectator: Spectator = { name, peerId };
        commit({ type: 'ADD_SPECTATOR', payload: spectator });
        await reply({ type: 'JOIN_ACCEPTED', peerId, role: 'spectator' });
        await broadcastState({ ...s, spectators: [...specs, spectator] });
        return;
      }
      if (data.type === 'PRESENCE') {
        const player = s.players.find(p => p.peerId === senderPeerId && p.isHuman);
        if (player && !player.isOnline) commit({ type: 'UPDATE_PLAYERS', payload: s.players.map(p => p.id === player.id ? { ...p, isOnline: true } : p) });
        if (player || s.spectators.some(p => p.peerId === senderPeerId)) await reply({ type: 'PRESENCE_ACK' });
        return;
      }
      if (data.type === 'CLIENT_ACTION' || data.type === 'MOVE_ANNOUNCE') {
        const candidate = data.type === 'MOVE_ANNOUNCE' ? { type: 'PLAY_MOVE', payload: data.payload } : data.payload;
        const action = sanitizeClientAction(s, senderPeerId, candidate);
        if (!action) { await sendToPeer(senderPeerId, syncEnvelope(redactStateForSeat(s, s.players.find(p => p.peerId === senderPeerId)?.id))); return; }
        if (action.type === 'PLAY_MOVE') {
          if (isOrchestratingRef.current) return;
          await broadcastMessage({ type: 'MOVE_ANNOUNCE', payload: { ...action.payload, playedCard: s.players[action.payload.playerIndex].hand.find(c => c.id === action.payload.cardId) }, originatorPeerId: senderPeerId });
          await executeOrchestratedMoveRef.current(action.payload, payload => dispatch({ type: 'PLAY_MOVE', payload }));
        } else commit(action);
        return;
      }
      if (data.type === 'PLAYER_OFFLINE' || data.type === 'PLAYER_LEAVE') {
        if (s.spectators.some(sp => sp.peerId === senderPeerId)) {
          commit({ type: 'REMOVE_SPECTATOR', payload: { peerId: senderPeerId } });
          return;
        }
        const index = s.players.findIndex(p => p.peerId === senderPeerId && p.isHuman);
        if (index <= 0) return;
        if (data.type === 'PLAYER_LEAVE' && s.gamePhase === 'LOBBY') {
          commit({ type: 'UPDATE_PLAYERS', payload: s.players.map((p, seat) => seat === index ? makeEmptyPlayer(seat, EMPTY_SLOT_NAME, false) : p) });
        } else commit({ type: 'SET_PLAYER_OFFLINE', payload: { peerId: senderPeerId } });
      }
    };
  });

  const initHostWithRef = async (resume?: Extract<SavedSession, { role: 'host' }>) => {
    try {
      const identity = await ensureIdentity();
      // Old plaintext sessions have no provable seat identities. Keep their
      // saved snapshot intact; do not expose it on the new secure protocol.
      if (resume && resume.state.players[0]?.peerId !== identity.peerId) {
        setJoinError('This saved room predates secure invitations. Its saved game is preserved; start a new room to play online.');
        return;
      }
      teardownClient();
      const roomId = resume?.roomId ?? Array.from(crypto.getRandomValues(new Uint8Array(4)), n => 'ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789'[n % 36]).join('');
      const invite = makeInvite(roomId, identity.publicKey);
      inviteCodeRef.current = invite;
      setInviteCode(invite);
      setPeerId(identity.peerId);
      peerIdRef.current = identity.peerId;
      setIsMultiplayer(true); setIsHost(true); setMyIndex(0); setIsDisconnected(false); setJoinError(null);
      if (!resume) clearSession();
      hostInitializedRef.current = false;
      hostRoomIdRef.current = roomId;
      hostBootIdRef.current = crypto.randomUUID();
      hostBootTsRef.current = Date.now();
      syncSeqRef.current = 0;
      hostTransportRef.current = createHostTransport(identity, roomId);
      peerLastSeenRef.current.clear();
      const client = mqtt.connect(MQTT_BROKER);
      mqttClientRef.current = client;
      const isCurrent = () => mqttClientRef.current === client;
      client.on('connect', () => {
        if (!isCurrent()) return;
        setIsDisconnected(false);
        client.subscribe(`seep_game_${roomId}`, err => {
          if (err || !isCurrent()) return;
          if (!hostInitializedRef.current) {
            hostInitializedRef.current = true;
            if (resume) dispatch({ type: 'SET_GAME_STATE', payload: { ...resume.state, players: resume.state.players.map(p => p.isHuman && p.id !== 0 ? { ...p, isOnline: false } : p) } });
            else {
              dispatch({ type: 'INIT_LOBBY', payload: { isHost: true, roomId, hostName: playerName || 'You (Host)', allowFragileHouses: fragileHouses } });
              dispatch({ type: 'UPDATE_PLAYERS', payload: [makeEmptyPlayer(0, playerName || 'You (Host)', true, identity.peerId), ...[1, 2, 3].map(i => makeEmptyPlayer(i, EMPTY_SLOT_NAME, false))] });
            }
          } else void broadcastState(stateRef.current);
        });
      });
      let inbound = Promise.resolve();
      client.on('message', (_topic, message) => {
        inbound = inbound.then(async () => {
          if (!isCurrent() || !hostTransportRef.current) return;
          try {
            const verified = await hostTransportRef.current.receive(JSON.parse(message.toString()));
            if (!isCurrent()) return;
            if (verified.reply) publishWire(verified.reply);
            if (verified.message) await handleDataRef.current(verified.message.payload, verified.message.peerId);
          } catch { /* malformed or unauthenticated broker traffic */ }
        }).catch(error => console.error('Host message failed:', error));
      });
      client.on('close', () => { if (isCurrent()) setIsDisconnected(true); });
    } catch (error) { setJoinError('Secure room setup failed. Please use a browser with WebCrypto support.'); console.error('Host setup failed:', error); }
  };

  const joinGame = async (resume?: Extract<SavedSession, { role: 'client' }>) => {
    const invitation = parseInvite(resume?.roomId ?? joinId);
    if (!invitation) { setJoinError('Paste the complete invitation copied by the host. A room ID alone cannot verify the host.'); return; }
    try {
      const identity = await ensureIdentity();
      if (resume && resume.myPeerId !== identity.peerId) {
        setJoinError('This saved seat predates secure invitations. Its saved session is preserved; join a new room with a complete invitation.');
        return;
      }
      teardownClient();
      const { roomId, hostPublicKey } = invitation;
      const invite = makeInvite(roomId, hostPublicKey);
      inviteCodeRef.current = invite; setInviteCode(invite); setJoinId(invite);
      const displayName = (resume?.playerName ?? playerName) || `Player ${identity.peerId.slice(0, 4)}`;
      setPeerId(identity.peerId); peerIdRef.current = identity.peerId;
      setIsMultiplayer(true); setIsHost(false); setIsDisconnected(true); setIsSpectator(false); setJoinError(null);
      hostRoomIdRef.current = roomId;
      clientRejoinRef.current = { roomId, name: displayName, myPeerId: identity.peerId };
      clientTransportRef.current = createClientTransport(identity, roomId, hostPublicKey);
      const client = mqtt.connect(MQTT_BROKER);
      mqttClientRef.current = client;
      const isCurrent = () => mqttClientRef.current === client;
      let confirmedRole: 'player' | 'spectator' | null = null;
      let hostBootId: string | null = null;
      let hostBootTs = 0;
      let lastSyncSeq = 0;
      client.on('connect', () => {
        if (!isCurrent()) return;
        confirmedRole = null;
        setIsDisconnected(true);
        client.subscribe(`seep_game_${roomId}`, async err => {
          if (err || !isCurrent() || !clientTransportRef.current) return;
          lastHandshakeRef.current = Date.now();
          try { publishWire(await clientTransportRef.current.hello()); } catch { setIsDisconnected(true); }
        });
      });
      let inbound = Promise.resolve();
      client.on('message', (_topic, message) => {
        inbound = inbound.then(async () => {
          if (!isCurrent() || !clientTransportRef.current) return;
          const verified = await clientTransportRef.current.receive(JSON.parse(message.toString()));
          if (!isCurrent()) return;
          if (verified.ready || verified.message) lastHostSeenRef.current = Date.now();
          if (verified.ready) {
            hostBootId = null; hostBootTs = 0; lastSyncSeq = 0;
            await sendToHost({ type: 'PLAYER_JOINED', payload: { name: displayName } });
            return;
          }
          const data = verified.message?.payload;
          if (!data || typeof data !== 'object') return;
          if (data.type === 'JOIN_REJECTED') {
            setJoinError(data.reason === 'NAME_TAKEN' ? 'A player with that name is already in this room.' : 'This room is full.');
            teardownClient(); setIsMultiplayer(false); setIsSpectator(false); clientRejoinRef.current = null;
            return;
          }
          if (data.type === 'JOIN_ACCEPTED') {
            if (data.role !== 'player' && data.role !== 'spectator') return;
            confirmedRole = data.role;
            setIsSpectator(data.role === 'spectator');
            if (data.role === 'player' && Number.isInteger(data.playerIndex)) setMyIndex(data.playerIndex);
            return;
          }
          if (data.type === 'PRESENCE_ACK') { setIsDisconnected(false); return; }
          if (!confirmedRole) return;
          if (data.type === 'SYNC_STATE') {
            if (typeof data.hostBootId !== 'string' || typeof data.hostBootTs !== 'number' || typeof data.seq !== 'number') return;
            if (hostBootId === null || data.hostBootTs > hostBootTs) {
              hostBootId = data.hostBootId; hostBootTs = data.hostBootTs; lastSyncSeq = 0;
            } else if (data.hostBootId !== hostBootId) return;
            if (data.seq <= lastSyncSeq) return;
            lastSyncSeq = data.seq;
            setIsDisconnected(false);
            const next = data.payload as GameState;
            if (confirmedRole === 'player') {
              const me = next.players.find(p => p.peerId === identity.peerId);
              if (!me) return;
              setMyIndex(me.id);
            }
            if (isOrchestratingRef.current) pendingSyncStateRef.current = next;
            else dispatch({ type: 'SET_GAME_STATE', payload: next });
          } else if (data.type === 'MOVE_ANNOUNCE' && data.originatorPeerId !== identity.peerId) {
            const next = revealPlayedCard(stateRef.current, data.payload);
            stateRef.current = next;
            flushSync(() => dispatch({ type: 'SET_GAME_STATE', payload: next }));
            void executeOrchestratedMoveRef.current(data.payload, payload => dispatch({ type: 'PLAY_MOVE', payload }));
          }
        }).catch(() => { /* malformed or unauthenticated broker traffic */ });
      });
      client.on('close', () => { if (isCurrent()) setIsDisconnected(true); });
    } catch (error) { setJoinError('Secure connection setup failed. Please use a browser with WebCrypto support.'); console.error('Join setup failed:', error); }
  };

  // Signed heartbeats replace spoofable plaintext MQTT wills. A returning
  // player reauthenticates and rejoins its existing fingerprint-bound seat.
  useEffect(() => {
    if (!isMultiplayer) return;
    const timer = window.setInterval(() => {
      if (isHost) {
        const now = Date.now();
        for (const player of stateRef.current.players) {
          if (player.isHuman && player.id !== 0 && player.isOnline && player.peerId && now - (peerLastSeenRef.current.get(player.peerId) ?? now) > 90_000) {
            dispatch({ type: 'SET_PLAYER_OFFLINE', payload: { peerId: player.peerId } });
          }
        }
      } else if (mqttClientRef.current?.connected) {
        const now = Date.now();
        const transport = clientTransportRef.current;
        if (transport && now - lastHostSeenRef.current > 45_000 && now - lastHandshakeRef.current > 30_000) {
          setIsDisconnected(true);
          lastHandshakeRef.current = now;
          void transport.hello().then(publishWire).catch(() => {});
        } else void sendToHost({ type: 'PRESENCE' });
      }
    }, 15_000);
    return () => window.clearInterval(timer);
  }, [isMultiplayer, isHost]);

  // ── Auto-scroll game log ──
  useEffect(() => { logEndRef.current?.scrollIntoView({ behavior: 'smooth' }); }, [state.gameLog]);

  // ── Reshuffle detection ──
  useEffect(() => {
    if (state.gamePhase !== 'BIDDING' || !isHost) return;
    const bidder = state.players[state.bidderIndex];
    if (bidder.hand.length === 0) {
      setTimeout(() => dispatch({ type: 'START_ROUND' }), RESHUFFLE_DELAY_MS);
    }
  }, [state.gamePhase, state.players, state.bidderIndex, isHost]);

  // ── Animation Sequence Helper ──
  const FLIP_FLY_MS = 1000;
  const FLIP_STACK_MS = 500;
  const FLIP_SWEEP_MS = 1000;

  const executeOrchestratedMove = async (
    actionPayload: any,
    commitDispatch: (payload: any) => void,
    onStep1?: () => void
  ) => {
    const commitFinal = (isSweepCapture = false) => {
      return flipTransition(() => {
        if (!isSweepCapture) {
          setVisualThrow(null);
          setVisualCapturePile([]);
        }
        if (isSweepCapture) setSweepingToPlayer(actionPayload.playerIndex);
        commitDispatch(actionPayload);
      }, isSweepCapture ? FLIP_SWEEP_MS : FLIP_FLY_MS);
    };

    isOrchestratingRef.current = true;
    // On mobile, opponents have no rendered hand cards — so FLIP has no "before"
    // position for their played card. Seed an invisible ghost at the opponent's
    // avatar BEFORE collectRects runs, giving FLIP a source to animate from.
    const isOpponent = actionPayload.playerIndex !== myIndex;
    if (isOpponent) {
      flushSync(() => setMobileOpponentSource({
        cardId: actionPayload.cardId,
        playerIndex: actionPayload.playerIndex,
      }));
    }
    try {
      if (actionPayload.action === 'THROW') {
        sounds.throwCard();
        await flipTransition(() => {
          if (onStep1) onStep1();
          setMobileOpponentSource(null);
          setVisualThrow(null);
          commitDispatch(actionPayload);
        }, FLIP_FLY_MS);
      } else {

      await flipTransition(() => {
        if (onStep1) onStep1();
        setMobileOpponentSource(null);
        setVisualThrow({ cardId: actionPayload.cardId, playerIndex: actionPayload.playerIndex });
      }, FLIP_FLY_MS);

      if (actionPayload.action === 'CAPTURE') {
        sounds.capture();
        const targets = [...(actionPayload.capturedIds || []), ...(actionPayload.capturedHouseIds || [])];
        for (const targetId of targets) {
          await flipTransition(() => {
            setVisualCapturePile(prev => [...prev, targetId]);
          }, FLIP_STACK_MS);
        }
        await new Promise(r => setTimeout(r, 375));
        await commitFinal(true);
        flushSync(() => {
          setSweepingToPlayer(null);
          setVisualThrow(null);
          setVisualCapturePile([]);
        });
      } else if (actionPayload.action === 'BUILD') {
        sounds.build();
        await new Promise(r => setTimeout(r, 225));
        await commitFinal();
      }
      }
    } finally {
      isOrchestratingRef.current = false;
      const pending = pendingSyncStateRef.current;
      if (pending) {
        pendingSyncStateRef.current = null;
        const me = pending.players.find(p => p.peerId === peerIdRef.current);
        if (me) setMyIndex(me.id);
        dispatch({ type: 'SET_GAME_STATE', payload: pending });
      }
    }

    // ── End-of-round sweep: animate any leftover floor/house cards to the
    // last capturer, then finalize scores. Only the host dispatches END_ROUND
    // in multiplayer; clients receive the state broadcast.
    const postState = stateRef.current;
    const allHandsEmpty = postState.players.every(p => p.hand.length === 0);
    const hasLeftovers = postState.floor.length > 0 || postState.houses.length > 0;
    const stillPlaying = postState.gamePhase === 'PLAYING';
    if (stillPlaying && allHandsEmpty && (!isMultiplayer || isHost)) {
      isOrchestratingRef.current = true;
      try {
        const lastCapturerIdx = postState.lastBidder === -1
          ? postState.dealerIndex
          : postState.lastBidder;
        if (hasLeftovers) {
          sounds.capture();
          // Pick any leftover card id — this anchors the sweep-receiving ghost
          // after END_ROUND puts the leftovers into the capturer's pile.
          const anchorCardId = postState.floor[0]?.id
            ?? postState.houses[0]?.cards[0]?.id
            ?? '';
          flushSync(() => {
            setVisualThrow({ cardId: anchorCardId, playerIndex: lastCapturerIdx });
          });

          const targetIds = [
            ...postState.floor.map(c => c.id),
            ...postState.houses.map(h => h.id),
          ];
          for (const targetId of targetIds) {
            await flipTransition(() => {
              setVisualCapturePile(prev => [...prev, targetId]);
            }, FLIP_STACK_MS);
          }
          await new Promise(r => setTimeout(r, 300));
          await flipTransition(() => {
            setSweepingToPlayer(lastCapturerIdx);
            dispatch({ type: 'END_ROUND' });
          }, FLIP_SWEEP_MS);
          flushSync(() => {
            setSweepingToPlayer(null);
            setVisualThrow(null);
            setVisualCapturePile([]);
          });
        } else {
          dispatch({ type: 'END_ROUND' });
        }
      } finally {
        isOrchestratingRef.current = false;
      }
    }
  };

  executeOrchestratedMoveRef.current = executeOrchestratedMove;

  const publishMoveAnnounce = (actionPayload: any) => {
    if (!mqttClientRef.current) return;
    if (isHost) {
      if (!isLegalMove(stateRef.current, actionPayload)) return;
      const playedCard = stateRef.current.players[actionPayload.playerIndex].hand.find(c => c.id === actionPayload.cardId);
      void broadcastMessage({ type: 'MOVE_ANNOUNCE', payload: { ...actionPayload, playedCard }, originatorPeerId: peerIdRef.current });
    } else void sendToHost({ type: 'MOVE_ANNOUNCE', payload: actionPayload });
  };

  // ── AI engine trigger ──
  useEffect(() => {
    if (!isHost && isMultiplayer) return;

    if (state.gamePhase === 'BIDDING') {
      const bidder = state.players[state.bidderIndex];
      if (!bidder.isHuman && !aiThinking) {
        setAiThinking(true);
        setTimeout(() => {
          const possible = VALID_HOUSE_RANKS.filter(r => bidder.hand.some(c => c.rank === r));
          if (possible.length > 0) {
            sounds.bid();
            dispatch({ type: 'BID', payload: { rank: possible[possible.length - 1] } });
          } else {
            dispatch({ type: 'START_ROUND' });
          }
          setAiThinking(false);
        }, AI_BID_DELAY_MS);
      }
    }

    if (state.gamePhase === 'PLAYING') {
      const currentPlayer = state.players[state.currentTurn];
      if (!currentPlayer.isHuman && !aiThinking) {
        const runAI = async () => {
          setAiThinking(true);
          await new Promise(r => setTimeout(r, AI_PLAY_DELAY_MS));

          const validMoves = getPossibleMoves(currentPlayer.hand, state.floor, state.houses, currentPlayer.id, state.players, state.allowFragileHouses);
          const isFirstTurn = currentPlayer.id === state.players[state.bidderIndex].id
            && state.deck.length > 0;

          let moves = validMoves;
          if (isFirstTurn && state.bidRank) {
            const bidMoves = validMoves.filter(m =>
              (m.type === 'BUILD' && m.buildRank === state.bidRank) ||
              (m.type === 'CAPTURE' && m.card.rank === state.bidRank)
            );

            if (bidMoves.length > 0) {
              moves = bidMoves;
            } else {
              const bidCard = currentPlayer.hand.find(c => c.rank === state.bidRank);
              if (bidCard) {
                const capturable = findSumCombinations(state.floor, state.bidRank);
                if (capturable.length > 0) {
                  moves = [{ card: bidCard, type: 'CAPTURE' as const, capturedCards: capturable[0] }];
                } else {
                  moves = [{ card: bidCard, type: 'THROW' as const }];
                }
              }
            }
          }

          const pickRandom = <T,>(arr: T[]): T => arr[Math.floor(Math.random() * arr.length)];
          const captureValue = (m: typeof moves[number]): number => {
            if (m.type !== 'CAPTURE') return 0;
            const cards = [
              ...(m.capturedCards || []),
              ...(m.capturedHouses || []).flatMap(h => h.cards),
              m.card,
            ];
            return cards.reduce((s, c) => s + getPointsForCard(c), 0);
          };

          const floorCount = state.floor.length;
          const houseCount = state.houses.length;
          const seepCaptures = moves.filter(m =>
            m.type === 'CAPTURE' &&
            (m.capturedCards?.length || 0) === floorCount &&
            (m.capturedHouses?.length || 0) === houseCount &&
            (floorCount + houseCount) > 0
          );

          // ── Bot memory: count every card visible across the table ──
          // Hand, floor, houses, and every player's capture pile are public. Any
          // rank not fully accounted for could still be with another player.
          const seenCounts = new Array(14).fill(0);
          for (const c of currentPlayer.hand) seenCounts[c.rank]++;
          for (const c of state.floor) seenCounts[c.rank]++;
          for (const h of state.houses) for (const c of h.cards) seenCounts[c.rank]++;
          for (const p of state.players) for (const c of p.capturedCards) seenCounts[c.rank]++;
          const threatRanks: number[] = [];
          for (let R = 1; R <= 13; R++) {
            if (seenCounts[R] < 4) threatRanks.push(R);
          }

          const simulateMove = (m: typeof moves[number]): { newFloor: Card[]; newHouses: House[] } => {
            let newFloor = [...state.floor];
            let newHouses = [...state.houses];
            const capFloorIds = new Set((m.capturedCards || []).map(c => c.id));
            const capHouseIds = new Set((m.capturedHouses || []).map(h => h.id));
            if (m.type === 'THROW') {
              newFloor.push(m.card);
            } else if (m.type === 'CAPTURE') {
              newFloor = newFloor.filter(c => !capFloorIds.has(c.id));
              newHouses = newHouses.filter(h => !capHouseIds.has(h.id));
            } else if (m.type === 'BUILD') {
              const usedHouses = newHouses.filter(h => capHouseIds.has(h.id));
              newFloor = newFloor.filter(c => !capFloorIds.has(c.id));
              newHouses = newHouses.filter(h => !capHouseIds.has(h.id));
              const newHouseCards = [
                ...(m.capturedCards || []),
                ...usedHouses.flatMap(h => h.cards),
                m.card,
              ];
              newHouses.push({
                id: 'sim',
                rank: m.buildRank || 0,
                cards: newHouseCards,
                ownerIndices: [],
                isCemented: false,
              });
            }
            return { newFloor, newHouses };
          };

          const allowsSeep = (floor: Card[], houses: House[]): boolean => {
            if (floor.length === 0 && houses.length === 0) return false;
            const allowFragile = state.allowFragileHouses;
            for (const R of threatRanks) {
              // Houses that must rank-match R exactly for a single-R play to sweep
              // them: in standard mode this is every house; in laurelwood it's only
              // the cemented houses (uncemented ones can combine with loose cards).
              const mustMatchR = allowFragile ? houses.filter(h => h.isCemented) : houses;
              if (!mustMatchR.every(h => h.rank === R)) continue;

              // Laurelwood: uncemented houses act as rank-units joining the partition.
              const partitionHouses = allowFragile ? houses.filter(h => !h.isCemented) : [];
              const partitionItems = [
                ...floor,
                ...partitionHouses.map(h => ({ id: h.id, rank: h.rank } as Card)),
              ];

              // Every loose card and every uncemented house must fit in a group
              // summing to R — otherwise something would remain on the floor.
              if (partitionItems.length > 0 && !canPerfectlyPartition(partitionItems, R)) continue;

              return true;
            }
            return false;
          };

          const isUnsafe = (m: typeof moves[number]): boolean => {
            const { newFloor, newHouses } = simulateMove(m);
            return allowsSeep(newFloor, newHouses);
          };

          const safeOnly = <T extends typeof moves[number]>(arr: T[]): T[] =>
            arr.filter(m => !isUnsafe(m));

          // ── Build classification ──
          const myTeam = currentPlayer.team;
          const handRankCount = (rank: number, excludeId?: string) =>
            currentPlayer.hand.filter((c: Card) => c.rank === rank && c.id !== excludeId).length;

          // Ownable build = after playing, bot still holds a card of the target rank
          // (so the reserved-for-capture rule keeps the house recoverable).
          const isOwnableBuild = (m: typeof moves[number]): boolean => {
            if (m.type !== 'BUILD') return false;
            const target = m.buildRank || 0;
            return handRankCount(target, m.card.id) >= 1;
          };

          // Merge onto a house my partner already owns — helps the team even
          // though I don't gain ownership.
          const isPartnerMerge = (m: typeof moves[number]): boolean => {
            if (m.type !== 'BUILD') return false;
            return (m.capturedHouses || []).some(h =>
              h.ownerIndices.some(idx => idx !== currentPlayer.id && state.players[idx].team === myTeam)
            );
          };

          // ── Throw scoring: higher = more painful to throw ──
          const throwCost = (c: Card): number => {
            let cost = 0;
            // Spades have rank-value points; throwing any is a direct point loss.
            if (c.suit === Suit.Spades) cost += c.rank + 8;
            // 10 of diamonds is worth 6 points.
            if (c.suit === Suit.Diamonds && c.rank === 10) cost += 15;
            // Non-spade Aces each worth 1 point.
            if (c.suit !== Suit.Spades && c.rank === 1) cost += 4;
            // House-rank cards (9+): duplicates are very valuable for building/owning.
            if (c.rank >= MIN_HOUSE_RANK) {
              const copies = handRankCount(c.rank, c.id);
              if (copies >= 2) cost += 40;
              else if (copies === 1) cost += 15;
              else cost += 5; // lone high card — least bad among valuables
            }
            return cost;
          };

          const throwsSorted = moves
            .filter(m => m.type === 'THROW')
            .slice()
            .sort((a, b) => throwCost(a.card) - throwCost(b.card));

          // ── Captures (any value), with sorting by real points captured ──
          const allCaptures = moves
            .filter(m => m.type === 'CAPTURE')
            .slice()
            .sort((a, b) => captureValue(b) - captureValue(a));
          const safeCaptures = safeOnly(allCaptures);
          const safeBigCaptures = safeCaptures.filter(m => captureValue(m) >= 5);

          const safeOwnableBuilds = safeOnly(moves.filter(isOwnableBuild));
          const safePartnerMerges = safeOnly(moves.filter(isPartnerMerge));
          const safeAnyBuild = safeOnly(moves.filter(m => m.type === 'BUILD'));

          const safeThrows = throwsSorted.filter(m => !isUnsafe(m));
          const allThrows = throwsSorted;
          const safeAll = safeOnly(moves);

          const chosen =
            // 1. Seep capture — always take it.
            seepCaptures.length > 0    ? pickRandom(seepCaptures) :
            // 2. Any capture worth ≥ 5 real points that doesn't hand a seep to the next player.
            safeBigCaptures.length > 0 ? safeBigCaptures[0] :
            // 3. Build a house I can own (I retain another matching card).
            safeOwnableBuilds.length > 0 ? pickRandom(safeOwnableBuilds) :
            // 4. Merge into partner's same-rank house.
            safePartnerMerges.length > 0 ? pickRandom(safePartnerMerges) :
            // 5. Any non-empty safe capture (take what's there, even small).
            safeCaptures.length > 0    ? safeCaptures[0] :
            // 6. Any other safe build.
            safeAnyBuild.length > 0    ? pickRandom(safeAnyBuild) :
            // 7. Throw the least valuable card that's safe.
            safeThrows.length > 0      ? safeThrows[0] :
            // Fallbacks when nothing is safe:
            allThrows.length > 0       ? allThrows[0] :
            safeAll.length > 0         ? pickRandom(safeAll) :
            pickRandom(moves);

          if (chosen) {
            const actionPayload = {
              playerIndex: state.currentTurn,
              cardId: chosen.card.id,
              action: chosen.type,
              capturedIds: chosen.capturedCards?.map(c => c.id),
              capturedHouseIds: chosen.capturedHouses?.map(h => h.id),
              buildRank: chosen.buildRank,
            };

            if (isMultiplayer) publishMoveAnnounce(actionPayload);
            await executeOrchestratedMove(actionPayload, (payload) => {
              dispatch({ type: 'PLAY_MOVE', payload });
              setAiThinking(false);
            });
          } else {
            setAiThinking(false);
          }
        };
        runAI();
      }
    }
  }, [state, isHost, isMultiplayer, aiThinking]);

  // ── Dispatch (local or network) ──
  // Clients optimistically apply deterministic actions locally so FLIP animations have correct
  // before/after DOM state. The host's SYNC_STATE echo will authoritatively replace local state.
  // START_ROUND builds a freshly-shuffled deck, so only the host may run it — clients publish only.
  const handleDispatch = (action: Action) => {
    if (isHost) {
      dispatch(action);
      return;
    }
    // Spectators have no action surface — block defensively.
    if (isSpectator) return;
    if (isMultiplayer && !clientTransportRef.current?.ready) return;
    if (action.type !== 'START_ROUND' && action.type !== 'BID') {
      dispatch(action);
    }
    if (mqttClientRef.current) {
      void sendToHost({ type: 'CLIENT_ACTION', payload: action });
    }
  };

  // ── Chat helpers ──
  const markChatRead = () => {
    lastSeenChatLenRef.current = state.chatLog?.length ?? 0;
    setChatUnread(0);
  };

  const sendChat = (text: string) => {
    if (!isMultiplayer) return;
    const trimmed = text.trim();
    if (!trimmed) return;
    const me = state.players[myIndex];
    if (!me) return;
    const msg: ChatMessage = {
      id: `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
      playerIndex: myIndex,
      name: me.name,
      team: me.team,
      text: trimmed.slice(0, CHAT_MAX_LEN),
      ts: Date.now(),
    };
    handleDispatch({ type: 'SEND_CHAT', payload: msg });
  };

  // ── Human move execution ──
  const executeAction = (type: 'CAPTURE' | 'THROW' | 'BUILD', requestedBuildRank?: number) => {
    if (!selectedCardId || isOrchestratingRef.current || isDisconnected || (isMultiplayer && !isHost && !clientTransportRef.current?.ready)) return;
    const handCard = state.players[myIndex].hand.find(c => c.id === selectedCardId);
    const actions = getActions();
    if ((type === 'THROW' && !actions.canThrow) || (type === 'CAPTURE' && !actions.canCapture) || (type === 'BUILD' && !actions.canBuild)) return;
    const buildRank = type === 'BUILD' && handCard ? requestedBuildRank ?? actions.buildTarget : undefined;
    if (type === 'BUILD' && !actions.buildTargets.includes(buildRank!)) return;

    const actionPayload = {
      playerIndex: myIndex,
      cardId: selectedCardId,
      action: type,
      capturedIds: Array.from(selectedFloorIds) as string[],
      capturedHouseIds: Array.from(selectedHouseIds) as string[],
      buildRank,
    };

    if (isMultiplayer) publishMoveAnnounce(actionPayload);
    executeOrchestratedMove(actionPayload, (payload) => {
      dispatch({ type: 'PLAY_MOVE', payload });
    }, () => {
      setSelectedCardId(null); setSelectedFloorIds(new Set()); setSelectedHouseIds(new Set());
    });
  };

  // ── Bid availability ──
  const bidSelectedCard = selectedCardId ? state.players[myIndex]?.hand.find((c: Card) => c.id === selectedCardId) : undefined;
  const canBid =
    !isSpectator &&
    state.gamePhase === 'BIDDING' &&
    state.bidderIndex === myIndex &&
    !!bidSelectedCard &&
    bidSelectedCard.rank >= MIN_HOUSE_RANK;
  const bidReason: string | undefined =
    state.gamePhase !== 'BIDDING' || state.bidderIndex !== myIndex
      ? undefined
      : !bidSelectedCard
        ? 'Select a card of rank 9 or higher'
        : bidSelectedCard.rank < MIN_HOUSE_RANK
          ? `Bid card < ${MIN_HOUSE_RANK}`
          : undefined;

  // ── Human bid execution ──
  const executeBid = () => {
    if (state.gamePhase !== 'BIDDING' || state.bidderIndex !== myIndex) return;
    if (!selectedCardId) return;
    const handCard = state.players[myIndex].hand.find(c => c.id === selectedCardId);
    if (!handCard || handCard.rank < MIN_HOUSE_RANK) return;
    sounds.bid();
    handleDispatch({ type: 'BID', payload: { rank: handCard.rank } });
    setSelectedCardId(null);
  };

  // ── Compute available actions ──
  const getActions = () => {
    const noReasons: { throw?: string; capture?: string; build?: string } = {};
    const noActions = {
      canThrow: false, canCapture: false, canBuild: false,
      buildTarget: undefined as number | undefined,
      buildTargets: [] as number[],
      reasons: noReasons,
    };
    if (!state.players[myIndex]) return { ...noActions, reasons: { throw: 'Waiting for player', capture: 'Waiting for player', build: 'Waiting for player' } };
    if (state.gamePhase !== 'PLAYING') return { ...noActions, reasons: { throw: 'Round not in play', capture: 'Round not in play', build: 'Round not in play' } };
    if (state.currentTurn !== myIndex) return { ...noActions, reasons: { throw: "Not your turn", capture: "Not your turn", build: "Not your turn" } };

    const handCard = state.players[myIndex].hand.find(c => c.id === selectedCardId);
    if (!handCard) return { ...noActions, reasons: { throw: 'Select a card from your hand', capture: 'Select a card from your hand', build: 'Select a card from your hand' } };

    const floorSelected = state.floor.filter(c => selectedFloorIds.has(c.id));
    const housesSelected = state.houses.filter(h => selectedHouseIds.has(h.id));

    const reasons: { throw?: string; capture?: string; build?: string } = {};
    const handLabel = getRankLabel(handCard.rank);

    // Is handCard my last copy of a rank I own a house for? If so, I must
    // reserve it to eventually capture that house — only CAPTURE is allowed.
    const myHandCopiesOfRank = state.players[myIndex].hand.filter((c: Card) => c.rank === handCard.rank).length;
    const iOwnHouseOfHandRank = state.houses.some((h: House) =>
      h.rank === handCard.rank && h.ownerIndices.includes(myIndex)
    );
    const lastCardReservedForOwnedHouse = myHandCopiesOfRank === 1 && iOwnHouseOfHandRank;
    const reservedReason = `Last ${handLabel} must capture ${handLabel}🏠`;

    // ── Throw Validation ──
    let canThrow = floorSelected.length === 0 && housesSelected.length === 0;
    if (!canThrow) reasons.throw = 'Deselect floor items to throw';
    if (canThrow) {
      if (canCaptureFromFloor(state.floor, state.houses, handCard.rank, state.allowFragileHouses)) {
        canThrow = false;
        reasons.throw = `This ${handLabel} can capture something on the floor`;
      }
    }
    if (canThrow && lastCardReservedForOwnedHouse) {
      canThrow = false;
      reasons.throw = reservedReason;
    }

    // ── Capture Validation ──
    let canCapture = false;
    if (floorSelected.length === 0 && housesSelected.length === 0) {
      reasons.capture = 'Select loose cards or a house on the floor to capture';
    } else if (state.allowFragileHouses) {
      const cementedHouses = housesSelected.filter(h => h.isCemented);
      const uncementedHouses = housesSelected.filter(h => !h.isCemented);
      if (!cementedHouses.every((h: House) => h.rank === handCard.rank)) {
        reasons.capture = `Cemented house rank must match your card (${handLabel})`;
      } else {
        // Cemented houses captured directly (rank matches). Remaining items
        // (loose cards + uncemented houses as rank-units) must partition into
        // groups each summing to handCard.rank.
        const simulatedFloor = [...floorSelected, ...uncementedHouses.map((h: House) => ({ id: h.id, rank: h.rank } as Card))];
        const looseValid = simulatedFloor.length === 0 || canPerfectlyPartition(simulatedFloor, handCard.rank);
        if (looseValid) {
          canCapture = true;
        } else {
          reasons.capture = `Selection doesn't split into groups that each sum to ${handLabel}`;
        }
      }
    } else {
      const housesAllMatch = housesSelected.every((h: House) => h.rank === handCard.rank);
      const looseValid = floorSelected.length === 0 || canPerfectlyPartition(floorSelected, handCard.rank);
      if (!housesAllMatch) {
        reasons.capture = `All selected houses must match your card (${handLabel})`;
      } else if (!looseValid) {
        reasons.capture = `Selected loose cards don't split into groups of ${handLabel}`;
      } else {
        canCapture = true;
      }
    }

    const unselectedFloor = state.floor.filter(c => !selectedFloorIds.has(c.id));
    const unselectedHouses = state.houses.filter(h => !selectedHouseIds.has(h.id));

    // Greedy Capture Constraint
    if (canCapture) {
      let blocked: boolean;
      if (state.allowFragileHouses) {
        const unselectedUncemented = unselectedHouses.filter((h: House) => !h.isCemented);
        const simulated = [...unselectedFloor, ...unselectedUncemented.map((h: House) => ({ id: h.id, rank: h.rank } as Card))];
        const unselectedCementedSameRank = unselectedHouses.some((h: House) => h.isCemented && h.rank === handCard.rank);
        blocked = unselectedCementedSameRank || canCaptureWithRank(simulated, handCard.rank);
      } else {
        blocked = unselectedHouses.some((h: House) => h.rank === handCard.rank) || canCaptureWithRank(unselectedFloor, handCard.rank);
      }
      if (blocked) {
        canCapture = false;
        reasons.capture = `You must also capture every other group that sums to ${handLabel}`;
      }
    }

    // ── Build Validation ──
    const isFirstTurn = state.currentTurn === state.bidderIndex
      && (state.undealtCount ?? state.deck.length) > 0;
    const buildOptions = getBuildOptions({
      hand: state.players[myIndex].hand, card: handCard, floor: state.floor, houses: state.houses,
      selectedFloor: floorSelected, selectedHouses: housesSelected, myIndex, players: state.players,
      allowFragileHouses: state.allowFragileHouses,
      requiredRank: isFirstTurn && state.bidRank ? state.bidRank : undefined,
    });
    const buildTargets = buildOptions.ranks;
    const canBuild = buildTargets.length > 0;
    const buildTarget = buildTargets[0];
    if (!canBuild) reasons.build = buildOptions.reason;

    // ── First-turn constraint ──
    if (isFirstTurn && state.bidRank) {
      const bidLabel = getRankLabel(state.bidRank);
      if (canCapture && handCard.rank !== state.bidRank) {
        canCapture = false;
        reasons.capture = `Only the bid card (${bidLabel}) can capture on the first turn`;
      }
      if (canThrow && handCard.rank !== state.bidRank) {
        canThrow = false;
        reasons.throw = `Only the bid card (${bidLabel}) can be thrown on the first turn`;
      }
    }

    return { canThrow, canCapture, canBuild, buildTarget, buildTargets, reasons };
  };

  const { canThrow, canCapture, canBuild, buildTarget, buildTargets, reasons: actionReasons } = getActions();

  const toggleFloorCard = (id: string) => {
    if (state.currentTurn !== myIndex) return;
    setSelectedFloorIds(prev => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id); else next.add(id);
      return next;
    });
  };

  const toggleHouse = (id: string) => {
    if (state.currentTurn !== myIndex) return;
    setSelectedHouseIds(prev => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id); else next.add(id);
      return next;
    });
  };

  // Map player indices to visual positions
  const positionFor = (pIndex: number): 'bottom' | 'left' | 'top' | 'right' => {
    const positions = ['bottom', 'left', 'top', 'right'] as const;
    return positions[(pIndex - myIndex + NUM_PLAYERS) % NUM_PLAYERS];
  };

  const topPlayer    = state.players.findIndex((_, i) => positionFor(i) === 'top');
  const leftPlayer   = state.players.findIndex((_, i) => positionFor(i) === 'left');
  const rightPlayer  = state.players.findIndex((_, i) => positionFor(i) === 'right');
  const bottomPlayer = state.players.findIndex((_, i) => positionFor(i) === 'bottom');

  const offlinePlayers = state.players.filter(p => p.isHuman && p.id !== 0 && !p.isOnline);
  const isPaused = (offlinePlayers.length > 0 && state.gamePhase !== 'LOBBY') || isDisconnected;

  // Pre-game leave: tell the host to vacate our slot, then tear down locally.
  // Hosts just clear their session — the room dies with their tab.
  const onLeaveRoom = () => {
    const finish = () => { clearSession(); window.location.reload(); };
    if (isMultiplayer && !isHost && mqttClientRef.current && peerId) {
      void sendToHost({ type: 'PLAYER_LEAVE' }).finally(() => setTimeout(finish, 200));
      return;
    }
    finish();
  };

  if (state.gamePhase === 'LOBBY') {
    return (
      <Lobby
        state={state}
        isMultiplayer={isMultiplayer}
        isHost={isHost}
        peerId={peerId}
        inviteCode={inviteCode}
        myIndex={myIndex}
        playerName={playerName}
        setPlayerName={setPlayerName}
        fragileHouses={fragileHouses}
        setFragileHouses={setFragileHouses}
        joinId={joinId}
        setJoinId={setJoinId}
        savedSession={savedSession}
        setSavedSession={setSavedSession}
        joinError={joinError}
        clearJoinError={() => setJoinError(null)}
        onCreateRoom={initHostWithRef}
        onJoinRoom={joinGame}
        onStartSinglePlayer={() => {
          setIsHost(true);
          setIsMultiplayer(true);
          setMyIndex(0);
          dispatch({ type: 'START_GAME', payload: { playerName: playerName || 'You', allowFragileHouses: fragileHouses } });
        }}
        onStartRound={() => dispatch({ type: 'START_ROUND' })}
        onSetTeam={(playerIndex, team) => handleDispatch({ type: 'SET_PLAYER_TEAM', payload: { playerIndex, team } })}
        onLeaveRoom={onLeaveRoom}
      />
    );
  }

  const gameContext: GameContextValue = {
    state, dispatch, handleDispatch,
    myIndex, isHost, isMultiplayer, isSpectator, peerId, joinId, inviteCode, isDisconnected,
    selectedCardId, setSelectedCardId,
    selectedFloorIds, setSelectedFloorIds,
    selectedHouseIds, setSelectedHouseIds,
    previewHouseId, setPreviewHouseId,
    showMyCaptures, setShowMyCaptures,
    mobileLogOpen, setMobileLogOpen,
    mobileChatOpen, setMobileChatOpen,
    chatUnread, markChatRead, sendChat,
    visualThrow, visualCapturePile, sweepingToPlayer, mobileOpponentSource,
    showSeepAnim,
    canThrow, canCapture, canBuild, buildTarget, buildTargets, actionReasons,
    executeAction, executeBid, canBid, bidReason,
    toggleFloorCard, toggleHouse,
    topPlayer, leftPlayer, rightPlayer, bottomPlayer,
    logEndRef,
    isPaused, offlinePlayers,
  };

  return (
    <GameProvider value={gameContext}>
      {isMobile ? <MobileView /> : <DesktopView />}
    </GameProvider>
  );
}
