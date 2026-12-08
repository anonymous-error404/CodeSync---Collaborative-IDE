import { useEffect, useState } from 'react';
import {
  Phone,
  PhoneOff,
  Mic,
  MicOff,
  Volume2,
  VolumeX,
  X,
  Users,
  AlertCircle,
} from 'lucide-react';
import type { VoiceParticipant } from '../../hooks/useVoiceCall';

interface VoiceCallState {
  callActive: boolean;
  joined: boolean;
  muted: boolean;
  deafened: boolean;
  localSpeaking: boolean;
  participants: VoiceParticipant[];
  starterName?: string;
  callStartedAt: number | null;
  audioBlocked: boolean;
  micUnavailable: boolean;
  peerStatuses: Record<string, string>;
  error: string;
  startCall: () => void;
  endCall: () => void;
  joinCall: () => void;
  leaveCall: () => void;
  toggleMute: () => void;
  toggleDeafen: () => void;
  unlockAudio: () => void;
}

interface VoiceCallPanelProps {
  username: string;
  mySocketId?: string;
  voice: VoiceCallState;
  canEndForAll?: boolean;
  onClose: () => void;
}

const AVATAR_COLORS = [
  '#3fb950',
  '#58a6ff',
  '#a371f7',
  '#f0883e',
  '#db61a2',
  '#2f81f7',
  '#d29922',
];

function getAvatarColor(name: string): string {
  let h = 0;
  for (let i = 0; i < name.length; i++) h = name.charCodeAt(i) + ((h << 5) - h);
  return AVATAR_COLORS[Math.abs(h) % AVATAR_COLORS.length];
}

function formatDuration(seconds: number): string {
  const m = Math.floor(seconds / 60);
  const s = seconds % 60;
  return `${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
}

export default function VoiceCallPanel({
  username,
  mySocketId,
  voice,
  canEndForAll = false,
  onClose,
}: VoiceCallPanelProps) {
  const [elapsedSec, setElapsedSec] = useState(0);

  useEffect(() => {
    if (!voice.callActive || !voice.callStartedAt) {
      setElapsedSec(0);
      return;
    }
    const update = () => {
      setElapsedSec(Math.max(0, Math.floor((Date.now() - voice.callStartedAt!) / 1000)));
    };
    update();
    const id = window.setInterval(update, 1000);
    return () => window.clearInterval(id);
  }, [voice.callActive, voice.callStartedAt]);

  // Build participant list merging live local mic/speaking state seamlessly
  const mergedParticipants: Array<VoiceParticipant & { isMe: boolean; peerState?: string }> =
    voice.participants.map((p) => {
      const isMe = Boolean(mySocketId && p.socketId === mySocketId);
      return {
        ...p,
        isMe,
        muted: isMe ? voice.muted : p.muted,
        speaking: isMe ? voice.localSpeaking && !voice.muted : p.speaking && !p.muted,
        peerState: isMe ? 'connected' : voice.peerStatuses[p.socketId],
      };
    });

  // Ensure local tile displays immediately if user just clicked Start/Join before socket ack arrives
  if (voice.joined && (!mySocketId || !mergedParticipants.some((p) => p.isMe))) {
    mergedParticipants.unshift({
      socketId: mySocketId || 'self',
      username,
      muted: voice.muted,
      speaking: voice.localSpeaking && !voice.muted,
      isMe: true,
      peerState: 'connected',
    });
  }

  const activeSpeakerCount = mergedParticipants.filter((p) => p.speaking).length;

  return (
    <div
      className="flex flex-col h-full w-full"
      style={{ background: 'var(--surface)', color: 'var(--text)' }}
    >
      {/* Header */}
      <div className="card-header-tab">
        <div className="flex items-center gap-2">
          <Phone className="w-3.5 h-3.5 text-emerald-400" />
          <span>COLLAB // VOICE_CALL</span>
          {voice.joined ? (
            <span className="flex items-center gap-1 ml-1 font-mono text-[10px] text-emerald-400">
              <span className="h-1.5 w-1.5 rounded-full bg-emerald-400 animate-pulse" />
              {formatDuration(elapsedSec)}
            </span>
          ) : voice.callActive ? (
            <span className="flex items-center gap-1 ml-1 font-mono text-[10px] text-amber-400">
              <span className="h-1.5 w-1.5 rounded-full bg-amber-400 animate-pulse" />
              LIVE
            </span>
          ) : null}
        </div>
        <button
          onClick={onClose}
          className="p-1 rounded cursor-pointer transition-colors text-[var(--muted)] hover:text-[var(--text)] bg-transparent border-none"
          title="Minimize Call Drawer"
        >
          <X className="w-3.5 h-3.5" />
        </button>
      </div>

      {/* Audio / Mic Warnings */}
      {voice.audioBlocked && (
        <div className="px-3 py-2 bg-amber-500/15 border-b border-amber-500/30 flex items-center justify-between gap-2">
          <span className="text-[11px] text-amber-300 font-medium">
            Browser paused incoming call audio
          </span>
          <button
            onClick={voice.unlockAudio}
            className="px-2 py-1 rounded-md text-[10px] font-bold bg-amber-500 text-black cursor-pointer border-none shrink-0"
          >
            Enable Audio
          </button>
        </div>
      )}

      {voice.error && (
        <div className="px-3 py-2 bg-red-500/10 border-b border-red-500/30 flex items-center gap-2 text-[11px] text-red-400">
          <AlertCircle size={13} className="shrink-0" />
          <span className="leading-snug">{voice.error}</span>
        </div>
      )}

      {/* Body: WhatsApp Group Call View */}
      <div
        className="flex-1 overflow-y-auto p-4 flex flex-col gap-4"
        style={{ background: 'var(--bg)' }}
      >
        {/* Summary Status Strip */}
        <div
          className="flex items-center justify-between px-3 py-2 rounded-xl border text-[11px]"
          style={{ background: 'var(--surface)', borderColor: 'var(--border)' }}
        >
          <div className="flex items-center gap-2 font-medium" style={{ color: 'var(--text)' }}>
            <Users size={13} className="text-emerald-400" />
            <span>
              {mergedParticipants.length === 0
                ? 'Ready to start call'
                : `${mergedParticipants.length} ${mergedParticipants.length === 1 ? 'person' : 'people'} in call`}
            </span>
          </div>
          {activeSpeakerCount > 0 ? (
            <span className="text-[10px] font-mono font-semibold text-emerald-400 animate-pulse">
              Speaking…
            </span>
          ) : voice.joined ? (
            <span className="text-[10px] font-mono" style={{ color: 'var(--muted)' }}>
              {voice.micUnavailable ? 'Listen-only' : voice.muted ? 'Mic muted' : 'Mic active'}
            </span>
          ) : null}
        </div>

        {/* Standby / Pre-join Call State */}
        {!voice.joined && (
          <div
            className="flex-1 flex flex-col items-center justify-center text-center p-5 rounded-2xl border gap-4"
            style={{ background: 'var(--surface)', borderColor: 'var(--border)' }}
          >
            <div
              className={`w-16 h-16 rounded-full flex items-center justify-center ${
                voice.callActive ? 'bg-emerald-500/20 text-emerald-400 ring-2 ring-emerald-500/40 animate-pulse' : 'bg-[var(--surface-2)] text-[var(--muted)]'
              }`}
            >
              <Phone size={26} />
            </div>

            <div className="space-y-1">
              <h3 className="text-sm font-bold" style={{ color: 'var(--text)' }}>
                {voice.callActive ? 'Group Voice Call in Progress' : 'Workspace Voice Call'}
              </h3>
              <p className="text-xs leading-relaxed" style={{ color: 'var(--muted)' }}>
                {voice.callActive
                  ? `${voice.starterName || 'Team'} started a voice call (${mergedParticipants.length} connected). Join to talk with everyone.`
                  : 'Start an instant group voice call so teammates in this workspace can talk together.'}
              </p>
            </div>

            {voice.callActive && mergedParticipants.length > 0 && (
              <div className="flex flex-wrap items-center justify-center gap-1.5 w-full">
                {mergedParticipants.map((p) => (
                  <span
                    key={p.socketId}
                    className="text-[11px] px-2 py-0.5 rounded-full border font-medium"
                    style={{
                      background: 'var(--surface-2)',
                      borderColor: p.speaking ? '#3fb950' : 'var(--border)',
                      color: 'var(--text)',
                    }}
                  >
                    {p.username}
                  </span>
                ))}
              </div>
            )}

            <button
              onClick={voice.callActive ? voice.joinCall : voice.startCall}
              className="w-full flex items-center justify-center gap-2 py-2.5 px-4 rounded-xl text-xs font-bold text-white cursor-pointer border-none transition-transform active:scale-[0.98]"
              style={{
                background: 'linear-gradient(135deg, #2ea043, #238636)',
                boxShadow: '0 4px 14px rgba(46, 160, 67, 0.35)',
              }}
            >
              <Phone size={14} />
              <span>{voice.callActive ? 'Join Group Call' : 'Start Voice Call'}</span>
            </button>
          </div>
        )}

        {/* Active Participants Tile Grid (WhatsApp Group Call Layout) */}
        {voice.joined && (
          <div className={`grid gap-3 ${mergedParticipants.length >= 2 ? 'grid-cols-2' : 'grid-cols-1'}`}>
            {mergedParticipants.map((p) => {
              const avatarBg = getAvatarColor(p.username || 'U');
              const isSpeaking = p.speaking && !p.muted;
              const isPeerConnected = p.isMe || p.peerState === 'connected' || p.peerState === 'relay';
              const isRelay = !p.isMe && p.peerState === 'relay';
              const isPeerConnecting = !p.isMe && (!p.peerState || p.peerState === 'connecting' || p.peerState === 'new');

              return (
                <div
                  key={p.socketId}
                  className="relative flex flex-col items-center justify-center p-4 rounded-2xl border transition-all duration-150 gap-2.5 min-h-[136px]"
                  style={{
                    background: isSpeaking ? 'rgba(63, 185, 80, 0.08)' : 'var(--surface)',
                    borderColor: isSpeaking ? '#3fb950' : 'var(--border)',
                    boxShadow: isSpeaking ? '0 0 0 2px rgba(63, 185, 80, 0.3), 0 6px 18px rgba(63, 185, 80, 0.16)' : 'none',
                  }}
                >
                  {/* Top corner speaking bars / mute badge */}
                  <div className="absolute top-2.5 right-2.5 flex items-center gap-1">
                    {p.muted ? (
                      <span
                        className="p-1 rounded-full bg-red-500/15 text-red-400 border border-red-500/30"
                        title="Muted"
                      >
                        <MicOff size={11} />
                      </span>
                    ) : isSpeaking ? (
                      <span
                        className="flex items-end gap-0.5 h-3 px-1.5 py-0.5 rounded-full bg-emerald-500/20 border border-emerald-500/40"
                        title="Speaking"
                      >
                        <span className="w-0.5 h-2 bg-emerald-400 rounded-full animate-pulse" />
                        <span className="w-0.5 h-3 bg-emerald-400 rounded-full animate-pulse" />
                        <span className="w-0.5 h-1.5 bg-emerald-400 rounded-full animate-pulse" />
                      </span>
                    ) : null}
                  </div>

                  {/* Avatar with WhatsApp-style speaking ring */}
                  <div
                    className={`w-12 h-12 rounded-full flex items-center justify-center text-base font-extrabold text-white transition-all duration-150 ${
                      isSpeaking ? 'scale-105 ring-4 ring-emerald-400/45' : ''
                    }`}
                    style={{ background: avatarBg }}
                  >
                    {(p.username?.[0] || 'U').toUpperCase()}
                  </div>

                  {/* Name & Status */}
                  <div className="text-center min-w-0 w-full">
                    <p className="text-xs font-bold truncate" style={{ color: 'var(--text)' }}>
                      {p.username}{p.isMe ? ' (You)' : ''}
                    </p>
                    <p
                      className="text-[10px] font-mono truncate mt-0.5"
                      style={{
                        color: isSpeaking
                          ? '#3fb950'
                          : isPeerConnecting
                          ? '#f59e0b'
                          : isRelay
                          ? '#58a6ff'
                          : 'var(--muted)',
                      }}
                    >
                      {isSpeaking
                        ? 'Speaking'
                        : p.muted
                        ? 'Muted'
                        : isPeerConnecting
                        ? 'Connecting audio…'
                        : isRelay
                        ? 'Relay Audio'
                        : isPeerConnected
                        ? (p.role || 'Connected')
                        : `Audio: ${p.peerState}`}
                    </p>
                  </div>
                </div>
              );
            })}
          </div>
        )}
      </div>

      {/* Bottom Dock Controls (WhatsApp Call Action Bar) */}
      {voice.joined && (
        <div
          className="p-3.5 border-t flex flex-col gap-2 shrink-0"
          style={{ background: 'var(--surface)', borderColor: 'var(--border)' }}
        >
          <div className="flex items-center justify-center gap-3">
            {/* Mute / Unmute Mic */}
            <button
              onClick={voice.toggleMute}
              className="flex flex-col items-center justify-center gap-1 w-14 h-12 rounded-xl border cursor-pointer transition-colors"
              style={{
                background: voice.muted ? 'rgba(239, 68, 68, 0.14)' : 'var(--surface-2)',
                borderColor: voice.muted ? 'rgba(239, 68, 68, 0.45)' : 'var(--border)',
                color: voice.muted ? '#f87171' : 'var(--text)',
              }}
              title={voice.muted ? 'Unmute microphone' : 'Mute microphone'}
            >
              {voice.muted ? <MicOff size={16} /> : <Mic size={16} />}
              <span className="text-[9px] font-semibold">{voice.muted ? 'Unmute' : 'Mute'}</span>
            </button>

            {/* Deafen / Speaker Toggle */}
            <button
              onClick={voice.toggleDeafen}
              className="flex flex-col items-center justify-center gap-1 w-14 h-12 rounded-xl border cursor-pointer transition-colors"
              style={{
                background: voice.deafened ? 'rgba(245, 158, 11, 0.14)' : 'var(--surface-2)',
                borderColor: voice.deafened ? 'rgba(245, 158, 11, 0.45)' : 'var(--border)',
                color: voice.deafened ? '#fbbf24' : 'var(--text)',
              }}
              title={voice.deafened ? 'Unmute incoming audio' : 'Mute incoming audio'}
            >
              {voice.deafened ? <VolumeX size={16} /> : <Volume2 size={16} />}
              <span className="text-[9px] font-semibold">{voice.deafened ? 'Deafened' : 'Speaker'}</span>
            </button>

            {/* Leave Call */}
            <button
              onClick={voice.leaveCall}
              className="flex flex-col items-center justify-center gap-1 w-16 h-12 rounded-xl border-none cursor-pointer transition-transform active:scale-95 text-white"
              style={{ background: '#da3633', boxShadow: '0 3px 10px rgba(218, 54, 51, 0.35)' }}
              title="Leave Call"
            >
              <PhoneOff size={16} />
              <span className="text-[9px] font-bold">Leave</span>
            </button>
          </div>

          {canEndForAll && mergedParticipants.length > 1 && (
            <button
              onClick={voice.endCall}
              className="w-full text-[10px] font-semibold py-1 rounded hover:underline cursor-pointer bg-transparent border-none text-red-400"
            >
              End Call for Everyone
            </button>
          )}
        </div>
      )}
    </div>
  );
}
