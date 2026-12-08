import { useEffect, useRef, useState, useCallback } from 'react';
import type { Socket } from 'socket.io-client';

export interface VoiceParticipant {
  socketId: string;
  userId?: number;
  username: string;
  role?: string;
  muted: boolean;
  speaking: boolean;
  joinedAt?: number;
  connectionState?: string;
}

function buildIceServers(): RTCIceServer[] {
  const servers: RTCIceServer[] = [
    { urls: 'stun:stun.l.google.com:19302' },
    { urls: 'stun:stun1.l.google.com:19302' },
    { urls: 'stun:stun2.l.google.com:19302' },
    { urls: 'stun:global.stun.twilio.com:3478' },
  ];

  const turnUrls = import.meta.env.VITE_TURN_URLS as string | undefined;
  if (turnUrls) {
    servers.push({
      urls: turnUrls.split(',').map((u) => u.trim()).filter(Boolean),
      username: (import.meta.env.VITE_TURN_USERNAME as string | undefined) || undefined,
      credential: (import.meta.env.VITE_TURN_CREDENTIAL as string | undefined) || undefined,
    });
  }

  return servers;
}

const RTC_CONFIG: RTCConfiguration = {
  iceServers: buildIceServers(),
  iceCandidatePoolSize: 4,
};

export function useVoiceCall(
  socket: Socket | null,
  workspaceId: string,
  _isBroadcaster = false
) {
  const [callActive, setCallActive] = useState(false);
  const [joined, setJoined] = useState(false);
  const [muted, setMuted] = useState(false);
  const [deafened, setDeafened] = useState(false);
  const [localSpeaking, setLocalSpeaking] = useState(false);
  const [participants, setParticipants] = useState<VoiceParticipant[]>([]);
  const [starterName, setStarterName] = useState('');
  const [callStartedAt, setCallStartedAt] = useState<number | null>(null);
  const [audioBlocked, setAudioBlocked] = useState(false);
  const [micUnavailable, setMicUnavailable] = useState(false);
  const [error, setError] = useState('');
  const [peerStatuses, setPeerStatuses] = useState<Record<string, string>>({});

  const peers = useRef(new Map<string, RTCPeerConnection>());
  const pendingIce = useRef(new Map<string, RTCIceCandidateInit[]>());
  const localStream = useRef<MediaStream | null>(null);
  const remoteAudios = useRef(new Map<string, HTMLAudioElement>());
  const remoteMonitors = useRef(new Map<string, () => void>());
  const localMonitorStop = useRef<(() => void) | null>(null);
  const audioCtxRef = useRef<AudioContext | null>(null);

  const joinedRef = useRef(false);
  const mutedRef = useRef(false);
  const deafenedRef = useRef(false);

  useEffect(() => { joinedRef.current = joined; }, [joined]);
  useEffect(() => { mutedRef.current = muted; }, [muted]);
  useEffect(() => { deafenedRef.current = deafened; }, [deafened]);

  const ensureAudioContext = useCallback((): AudioContext | null => {
    const Ctx = window.AudioContext || (window as any).webkitAudioContext;
    if (!Ctx) return null;
    if (!audioCtxRef.current || audioCtxRef.current.state === 'closed') {
      audioCtxRef.current = new Ctx();
    }
    if (audioCtxRef.current.state === 'suspended') {
      audioCtxRef.current.resume().catch(() => {});
    }
    return audioCtxRef.current;
  }, []);

  const monitorAudioLevel = useCallback(
    (stream: MediaStream, onSpeakingChange: (speaking: boolean) => void): (() => void) => {
      const ctx = ensureAudioContext();
      if (!ctx || stream.getAudioTracks().length === 0) {
        return () => {};
      }

      let stopped = false;
      let lastSpeaking = false;
      let holdFrames = 0;

      try {
        const source = ctx.createMediaStreamSource(stream);
        const analyser = ctx.createAnalyser();
        analyser.fftSize = 256;
        analyser.smoothingTimeConstant = 0.5;
        source.connect(analyser);

        const data = new Uint8Array(analyser.frequencyBinCount);
        const timer = window.setInterval(() => {
          if (stopped) return;
          analyser.getByteTimeDomainData(data);
          let sumSq = 0;
          for (let i = 0; i < data.length; i++) {
            const norm = (data[i] - 128) / 128;
            sumSq += norm * norm;
          }
          const rms = Math.sqrt(sumSq / data.length);
          const activeNow = rms > 0.022;

          if (activeNow) {
            holdFrames = 3; // keep indicator steady for ~360ms across word pauses
          } else if (holdFrames > 0) {
            holdFrames -= 1;
          }

          const nextSpeaking = activeNow || holdFrames > 0;
          if (nextSpeaking !== lastSpeaking) {
            lastSpeaking = nextSpeaking;
            onSpeakingChange(nextSpeaking);
          }
        }, 120);

        return () => {
          stopped = true;
          window.clearInterval(timer);
          try { source.disconnect(); } catch { /* ignore */ }
          try { analyser.disconnect(); } catch { /* ignore */ }
        };
      } catch {
        return () => {};
      }
    },
    [ensureAudioContext]
  );

  const getOrCreateAudioContainer = () => {
    let container = document.getElementById('codesync-voice-audio-sink');
    if (!container) {
      container = document.createElement('div');
      container.id = 'codesync-voice-audio-sink';
      container.style.display = 'none';
      document.body.appendChild(container);
    }
    return container;
  };

  const removeRemoteAudio = useCallback((peerId: string) => {
    remoteMonitors.current.get(peerId)?.();
    remoteMonitors.current.delete(peerId);

    const el = remoteAudios.current.get(peerId);
    if (el) {
      el.pause();
      el.srcObject = null;
      el.remove();
      remoteAudios.current.delete(peerId);
    }
  }, []);

  const attachRemoteStream = useCallback(
    (peerId: string, stream: MediaStream) => {
      if (stream.getAudioTracks().length === 0) return;

      let el = remoteAudios.current.get(peerId);
      if (!el) {
        el = document.createElement('audio');
        el.autoplay = true;
        (el as any).playsInline = true;
        el.setAttribute('playsinline', 'true');
        getOrCreateAudioContainer().appendChild(el);
        remoteAudios.current.set(peerId, el);
      }

      el.muted = deafenedRef.current;
      el.volume = 1;
      if (el.srcObject !== stream) {
        el.srcObject = stream;
      }

      el.play()
        .then(() => {
          setAudioBlocked(false);
        })
        .catch(() => {
          setAudioBlocked(true);
        });

      remoteMonitors.current.get(peerId)?.();
      const stopMonitor = monitorAudioLevel(stream, (speaking) => {
        setParticipants((prev) =>
          prev.map((p) => (p.socketId === peerId ? { ...p, speaking: speaking && !p.muted } : p))
        );
      });
      remoteMonitors.current.set(peerId, stopMonitor);
    },
    [monitorAudioLevel]
  );

  const closePeer = useCallback(
    (peerId: string) => {
      const pc = peers.current.get(peerId);
      if (pc) {
        pc.ontrack = null;
        pc.onicecandidate = null;
        pc.onconnectionstatechange = null;
        pc.close();
        peers.current.delete(peerId);
      }
      pendingIce.current.delete(peerId);
      removeRemoteAudio(peerId);
      setPeerStatuses((prev) => {
        if (!(peerId in prev)) return prev;
        const next = { ...prev };
        delete next[peerId];
        return next;
      });
    },
    [removeRemoteAudio]
  );

  const cleanupMediaAndPeers = useCallback(() => {
    for (const peerId of [...peers.current.keys()]) {
      closePeer(peerId);
    }
    peers.current.clear();
    pendingIce.current.clear();

    localMonitorStop.current?.();
    localMonitorStop.current = null;

    localStream.current?.getTracks().forEach((t) => t.stop());
    localStream.current = null;

    setJoined(false);
    setMuted(false);
    setLocalSpeaking(false);
    setAudioBlocked(false);
    setMicUnavailable(false);
    setPeerStatuses({});
  }, [closePeer]);

  const flushIce = async (peerId: string, pc: RTCPeerConnection) => {
    const queued = pendingIce.current.get(peerId) ?? [];
    pendingIce.current.delete(peerId);
    for (const c of queued) {
      await pc.addIceCandidate(c).catch(() => {});
    }
  };

  const createPeer = useCallback(
    (peerId: string) => {
      closePeer(peerId);
      const pc = new RTCPeerConnection(RTC_CONFIG);
      peers.current.set(peerId, pc);
      setPeerStatuses((prev) => ({ ...prev, [peerId]: 'connecting' }));

      pc.onicecandidate = (e) => {
        if (e.candidate && socket) {
          socket.emit('voice-signal', {
            workspaceId,
            to: peerId,
            data: { candidate: e.candidate.toJSON() },
          });
        }
      };

      pc.onconnectionstatechange = () => {
        const state = pc.connectionState;
        setPeerStatuses((prev) => ({ ...prev, [peerId]: state }));
        if (state === 'failed' && typeof pc.restartIce === 'function') {
          pc.restartIce();
        }
      };

      pc.ontrack = (e) => {
        const stream = e.streams?.[0] || new MediaStream([e.track]);
        attachRemoteStream(peerId, stream);
      };

      const stream = localStream.current;
      const tracks = stream?.getAudioTracks() || [];
      if (tracks.length > 0 && stream) {
        tracks.forEach((track) => pc.addTrack(track, stream));
      } else {
        // Ensure SDP still negotiates incoming audio even in listen-only mode
        pc.addTransceiver('audio', { direction: 'recvonly' });
      }

      return pc;
    },
    [socket, workspaceId, closePeer, attachRemoteStream]
  );

  // ── Socket listeners ──
  useEffect(() => {
    if (!socket) return;

    const onStarted = (payload: {
      starterName?: string;
      teacherName?: string;
      startedAt?: number;
      participants?: VoiceParticipant[];
    }) => {
      setCallActive(true);
      setStarterName(payload?.starterName || payload?.teacherName || '');
      if (payload?.startedAt) setCallStartedAt(payload.startedAt);
      if (Array.isArray(payload?.participants)) {
        setParticipants(payload.participants);
      }
    };

    const onParticipants = async (payload: {
      participants?: VoiceParticipant[];
      existingPeers?: VoiceParticipant[];
      starterName?: string;
      teacherName?: string;
      startedAt?: number;
    }) => {
      setCallActive(true);
      if (payload?.starterName || payload?.teacherName) {
        setStarterName(payload.starterName || payload.teacherName || '');
      }
      if (payload?.startedAt) setCallStartedAt(payload.startedAt);
      if (Array.isArray(payload?.participants)) {
        setParticipants(payload.participants);
      }

      // Newly joined peer initiates WebRTC offers to all existing peers (prevents glare)
      if (!joinedRef.current) return;
      const existing = payload?.existingPeers || [];
      for (const peer of existing) {
        if (!peer.socketId || peer.socketId === socket.id) continue;
        try {
          const pc = createPeer(peer.socketId);
          const offer = await pc.createOffer({ offerToReceiveAudio: true });
          await pc.setLocalDescription(offer);
          socket.emit('voice-signal', {
            workspaceId,
            to: peer.socketId,
            data: { sdp: pc.localDescription },
          });
        } catch (err) {
          console.error('[voice] createOffer failed', err);
        }
      }
    };

    const onPeerJoined = (payload: { participant?: VoiceParticipant; participants?: VoiceParticipant[] }) => {
      if (Array.isArray(payload?.participants)) {
        setParticipants(payload.participants);
      } else if (payload?.participant) {
        setParticipants((prev) =>
          prev.some((p) => p.socketId === payload.participant!.socketId)
            ? prev
            : [...prev, payload.participant!]
        );
      }
    };

    const onPeerLeft = (payload: { socketId: string; participants?: VoiceParticipant[] }) => {
      closePeer(payload.socketId);
      if (Array.isArray(payload?.participants)) {
        setParticipants(payload.participants);
      } else {
        setParticipants((prev) => prev.filter((p) => p.socketId !== payload.socketId));
      }
    };

    const onMediaState = ({ socketId, muted: peerMuted, speaking }: { socketId: string; muted: boolean; speaking: boolean }) => {
      setParticipants((prev) =>
        prev.map((p) =>
          p.socketId === socketId
            ? { ...p, muted: peerMuted, speaking: speaking && !peerMuted }
            : p
        )
      );
    };

    const onEnded = () => {
      setCallActive(false);
      setStarterName('');
      setCallStartedAt(null);
      setParticipants([]);
      cleanupMediaAndPeers();
    };

    const onSignal = async ({ from, data }: { from: string; data: any }) => {
      if (!joinedRef.current) return;
      try {
        if (data.sdp) {
          if (data.sdp.type === 'offer') {
            let pc = peers.current.get(from);
            if (!pc || pc.signalingState !== 'stable') {
              pc = createPeer(from);
            }
            await pc.setRemoteDescription(data.sdp);
            await flushIce(from, pc);
            const answer = await pc.createAnswer();
            await pc.setLocalDescription(answer);
            socket.emit('voice-signal', {
              workspaceId,
              to: from,
              data: { sdp: pc.localDescription },
            });
          } else if (data.sdp.type === 'answer') {
            const pc = peers.current.get(from);
            if (pc && pc.signalingState === 'have-local-offer') {
              await pc.setRemoteDescription(data.sdp);
              await flushIce(from, pc);
            }
          }
        } else if (data.candidate) {
          const pc = peers.current.get(from);
          if (pc && pc.remoteDescription) {
            await pc.addIceCandidate(data.candidate).catch(() => {});
          } else {
            const q = pendingIce.current.get(from) ?? [];
            q.push(data.candidate);
            pendingIce.current.set(from, q);
          }
        }
      } catch (err) {
        console.error('[voice] signal error', err);
      }
    };

    socket.on('voice-started', onStarted);
    socket.on('voice-participants', onParticipants);
    socket.on('voice-peer-joined', onPeerJoined);
    socket.on('voice-peer-left', onPeerLeft);
    socket.on('voice-media-state', onMediaState);
    socket.on('voice-ended', onEnded);
    socket.on('voice-signal', onSignal);

    return () => {
      socket.off('voice-started', onStarted);
      socket.off('voice-participants', onParticipants);
      socket.off('voice-peer-joined', onPeerJoined);
      socket.off('voice-peer-left', onPeerLeft);
      socket.off('voice-media-state', onMediaState);
      socket.off('voice-ended', onEnded);
      socket.off('voice-signal', onSignal);
    };
  }, [socket, workspaceId, createPeer, closePeer, cleanupMediaAndPeers]);

  // Cleanup when unmounting / leaving workspace
  useEffect(() => () => cleanupMediaAndPeers(), [cleanupMediaAndPeers]);

  const acquireMicStream = useCallback(async (): Promise<{ hasMic: boolean }> => {
    setError('');
    setMicUnavailable(false);

    if (!navigator.mediaDevices?.getUserMedia) {
      setMicUnavailable(true);
      setMuted(true);
      setError('Microphone not available in this browser (joined listen-only).');
      return { hasMic: false };
    }

    try {
      const stream = await navigator.mediaDevices.getUserMedia({
        audio: {
          echoCancellation: true,
          noiseSuppression: true,
          autoGainControl: true,
        },
      });
      localStream.current = stream;

      localMonitorStop.current?.();
      localMonitorStop.current = monitorAudioLevel(stream, (speaking) => {
        const effective = speaking && !mutedRef.current;
        setLocalSpeaking(effective);
        if (socket && joinedRef.current) {
          socket.emit('voice-media-state', {
            workspaceId,
            muted: mutedRef.current,
            speaking: effective,
          });
        }
      });

      return { hasMic: true };
    } catch {
      setMicUnavailable(true);
      setMuted(true);
      setError('Microphone blocked/unavailable — joined in listen-only mode.');
      return { hasMic: false };
    }
  }, [socket, workspaceId, monitorAudioLevel]);

  const unlockAudio = useCallback(() => {
    ensureAudioContext();
    let anyFailed = false;
    for (const el of remoteAudios.current.values()) {
      el.muted = deafenedRef.current;
      el.play().catch(() => {
        anyFailed = true;
      });
    }
    if (!anyFailed) setAudioBlocked(false);
  }, [ensureAudioContext]);

  const enterCall = useCallback(
    async (asStarter: boolean) => {
      if (!socket) return;
      ensureAudioContext();

      const { hasMic } = await acquireMicStream();
      const startMuted = !hasMic;
      setMuted(startMuted);
      setCallActive(true);
      setJoined(true);
      joinedRef.current = true;
      mutedRef.current = startMuted;

      socket.emit(asStarter ? 'voice-start' : 'voice-join', {
        workspaceId,
        muted: startMuted,
      });
    },
    [socket, workspaceId, ensureAudioContext, acquireMicStream]
  );

  const startCall = useCallback(() => enterCall(true), [enterCall]);
  const joinCall = useCallback(() => enterCall(false), [enterCall]);

  const leaveCall = useCallback(() => {
    socket?.emit('voice-leave', { workspaceId });
    cleanupMediaAndPeers();
  }, [socket, workspaceId, cleanupMediaAndPeers]);

  const endCall = useCallback(() => {
    socket?.emit('voice-stop', { workspaceId });
    setCallActive(false);
    setStarterName('');
    setCallStartedAt(null);
    setParticipants([]);
    cleanupMediaAndPeers();
  }, [socket, workspaceId, cleanupMediaAndPeers]);

  const toggleMute = useCallback(() => {
    const tracks = localStream.current?.getAudioTracks() || [];
    if (tracks.length === 0) {
      setError('No microphone available to unmute.');
      return;
    }
    const nextMuted = !mutedRef.current;
    tracks.forEach((t) => { t.enabled = !nextMuted; });
    setMuted(nextMuted);
    mutedRef.current = nextMuted;
    if (nextMuted) setLocalSpeaking(false);

    socket?.emit('voice-media-state', {
      workspaceId,
      muted: nextMuted,
      speaking: false,
    });
  }, [socket, workspaceId]);

  const toggleDeafen = useCallback(() => {
    const nextDeaf = !deafenedRef.current;
    setDeafened(nextDeaf);
    deafenedRef.current = nextDeaf;
    for (const el of remoteAudios.current.values()) {
      el.muted = nextDeaf;
    }
  }, []);

  return {
    callActive,
    joined,
    muted,
    deafened,
    localSpeaking,
    participants,
    starterName,
    teacherName: starterName,
    callStartedAt,
    audioBlocked,
    micUnavailable,
    peerStatuses,
    error,
    startCall,
    endCall,
    joinCall,
    leaveCall,
    toggleMute,
    toggleDeafen,
    unlockAudio,
  };
}
