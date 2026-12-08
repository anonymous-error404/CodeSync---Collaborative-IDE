import flightRecorderService from '../services/flightRecorderService.js';
import workspaceService from '../services/workspaceService.js';
import storageService from '../services/storageService.js';
import executionService from '../services/executionService.js';
import { setPortNotifier, getPreviewPort } from '../services/previewService.js';
import attachWhiteboardSocketHandlers from './whiteboardSocket.js';
import jwt from 'jsonwebtoken';
import { JWT_SECRET } from '../config/authConfig.js';
import { WorkspaceMember, TeachingSession, WorkspaceLock, LineComment, User, ChatMessage } from '../models/index.js';
import { checkPathLocked } from '../controllers/lockController.js';
import { otManager } from '../services/otEngine.js';

/**
 * Attaches real-time workspace socket event handlers to Socket.io server.
 * Enforces both Workspace RBAC (Professional) and Teaching Session RBAC (Education).
 * @param {import('socket.io').Server} io
 */
// Module-level namespace reference so REST controllers can broadcast file tree updates without circular imports
let _workspaceNamespace = null;

// Deep Hibernation: stop idle workspace executions after 15 minutes
const HIBERNATION_DELAY_MS = 10 * 1000;
const hibernationTimers = new Map();

function cancelWorkspaceHibernation(workspaceId) {
  const timer = hibernationTimers.get(workspaceId);

  if (timer) {
    clearTimeout(timer);
    hibernationTimers.delete(workspaceId);
    console.log(`[Hibernation] Cancelled for workspace ${workspaceId}`);
  }
}

async function scheduleWorkspaceHibernation(workspaceId) {
  const workspace = await workspaceService.getWorkspace(workspaceId);

  if (!workspace || workspace.type !== 'professional') {
    cancelWorkspaceHibernation(workspaceId);
    return;
  }

  cancelWorkspaceHibernation(workspaceId);

  const timer = setTimeout(async () => {
    hibernationTimers.delete(workspaceId);

    try {
      const currentWorkspace = await workspaceService.getWorkspace(workspaceId);

      if (!currentWorkspace || currentWorkspace.type !== 'professional') {
        return;
      }

      if (workspaceService.getActiveUsers(workspaceId) > 0) {
        console.log(`[Hibernation] Skipped for workspace ${workspaceId}: users are still active`);
        return;
      }

      await executionService.stopWorkspaceExecutions(workspaceId);
      console.log(`[Hibernation] Workspace ${workspaceId} hibernated`);
    } catch (error) {
      console.error(`[Hibernation] Failed for ${workspaceId}:`, error);
    }
  }, HIBERNATION_DELAY_MS);

  hibernationTimers.set(workspaceId, timer);
}

/**
 * Broadcast an updated file tree to every client connected to a workspace room.
 * Called by workspaceController after create / delete / rename file operations.
 * @param {string} workspaceId
 */
export async function broadcastFileTreeUpdate(workspaceId) {
  if (!_workspaceNamespace || !workspaceId) return;
  try {
    const fileTree = await storageService.getFileTree(workspaceId);
    _workspaceNamespace.to(`workspace:${workspaceId}`).emit('tree-updated', { workspaceId, fileTree });
  } catch (err) {
    console.error('[Socket] Failed to broadcast file tree update:', err);
  }
}

/**
 * Broadcast task events (created, updated, deleted) to every client in the workspace room.
 * Called by professionalController after REST task operations.
 * @param {string} workspaceId
 * @param {string} event - e.g. 'task:created', 'task:updated', 'task:deleted'
 * @param {object} data
 */
export function broadcastTaskEvent(workspaceId, event, data) {
  if (!_workspaceNamespace || !workspaceId) return;
  try {
    _workspaceNamespace.to(`workspace:${workspaceId}`).emit(event, data);
  } catch (err) {
    console.error(`[Socket] Failed to broadcast task event ${event}:`, err);
  }
}

/**
 * Broadcast universal preview environment & Figma pin updates across workspace.
 */
export function broadcastPreviewEvent(workspaceId, event, data) {
  if (!_workspaceNamespace || !workspaceId) return;
  try {
    _workspaceNamespace.to(`workspace:${workspaceId}`).emit(event, data);
  } catch (err) {
    console.error(`[Socket] Failed to broadcast preview event ${event}:`, err);
  }
}

/**
 * Broadcast security / secret leakage alert across workspace.
 */
export function broadcastCredentialAlert(workspaceId, data) {
  if (!_workspaceNamespace || !workspaceId) return;
  try {
    _workspaceNamespace.to(`workspace:${workspaceId}`).emit('credential:alert', data);
  } catch (err) {
    console.error(`[Socket] Failed to broadcast credential alert:`, err);
  }
}

/**
 * Broadcast Golden Path provisioning progress across workspace.
 */
export function broadcastGoldenPathProgress(workspaceId, data) {
  if (!_workspaceNamespace || !workspaceId) return;
  try {
    _workspaceNamespace.to(`workspace:${workspaceId}`).emit('goldenpath:progress', data);
  } catch (err) {
    console.error(`[Socket] Failed to broadcast golden path progress:`, err);
  }
}


function initWorkspaceSockets(io) {
  const workspaceNamespace = io.of('/workspace');
  _workspaceNamespace = workspaceNamespace; // expose for broadcastFileTreeUpdate

  // Real-time notification when a terminal process starts listening on an HTTP port
  setPortNotifier((wsId, port) => {
    workspaceNamespace.to(`workspace:${wsId}`).emit('preview:port-detected', { port });
  });

  // Room voice call tracking: roomName -> { starterSocketId, starterName, startedAt, participants: Map<socketId, Participant> }
  const activeCalls = new Map();
  // In-memory chat history cache backed by ChatMessage DB table
  const workspaceChatHistory = new Map();

  const loadChatHistory = async (workspaceId) => {
    if (workspaceChatHistory.has(workspaceId)) {
      return workspaceChatHistory.get(workspaceId);
    }
    try {
      const rows = await ChatMessage.findAll({
        where: { workspaceId },
        order: [['createdAt', 'DESC']],
        limit: 200,
      });
      const history = rows
        .reverse()
        .map((r) => ({
          id: r.id,
          sender: r.sender,
          text: r.text,
          timestamp: r.timestamp,
        }));
      workspaceChatHistory.set(workspaceId, history);
      return history;
    } catch (err) {
      console.error('[Chat] Failed to load chat history:', err.message);
      return [];
    }
  };

  const ACCESS_NORMALIZATION_MAP = {
    comment: 'commenter',
    commenter: 'commenter',
    view: 'viewer',
    viewer: 'viewer',
    edit: 'editor',
    editor: 'editor',
    'no-view': 'no-view',
  };

  const normalizeStudentAccess = (access) => ACCESS_NORMALIZATION_MAP[access] || null;

  const getCallSnapshot = (call) => ({
    active: true,
    starterSocketId: call.starterSocketId,
    starterName: call.starterName,
    teacherSocketId: call.starterSocketId,
    teacherName: call.starterName,
    startedAt: call.startedAt,
    participants: [...call.participants.values()],
  });

  const removeParticipantFromCall = (roomName, targetSocketId) => {
    const call = activeCalls.get(roomName);
    if (!call || !call.participants.has(targetSocketId)) return;

    call.participants.delete(targetSocketId);
    if (call.participants.size === 0) {
      activeCalls.delete(roomName);
      workspaceNamespace.to(roomName).emit('voice-ended');
      return;
    }

    if (call.starterSocketId === targetSocketId) {
      const next = call.participants.values().next().value;
      if (next) {
        call.starterSocketId = next.socketId;
        call.starterName = next.username;
      }
    }

    workspaceNamespace.to(roomName).emit('voice-peer-left', {
      socketId: targetSocketId,
      ...getCallSnapshot(call),
    });
  };

  workspaceNamespace.on('connection', (socket) => {
    let currentWorkspaceId = null;

    console.log(`[Socket] Client connected: ${socket.id}`);

    // Attach Whiteboard Socket Listeners
    attachWhiteboardSocketHandlers(socket, workspaceNamespace);

    const inRoom = (wsId) => !!wsId && socket.rooms.has(`workspace:${wsId}`);
    // Clean up workspace presence exactly once when switching or disconnecting
const leaveCurrentWorkspace = () => {
  if (!currentWorkspaceId) return;

  const workspaceId = currentWorkspaceId;
  const roomName = `workspace:${workspaceId}`;

  // Clean up voice call presence
  removeParticipantFromCall(roomName, socket.id);

  // Notify others if a teacher disconnects
  if (socket.sessionRole === 'teacher') {
    socket.to(roomName).emit('session:teacher_disconnected', {
      username: socket.username,
      message: 'The teacher has disconnected',
    });
  }

  workspaceService.decrementUserCount(workspaceId);

  if (workspaceService.getActiveUsers(workspaceId) === 0) {
    scheduleWorkspaceHibernation(workspaceId).catch((error) => {
  console.error(`[Hibernation] Failed to schedule for ${workspaceId}:`, error);
});
  }

  socket.to(roomName).emit('user-left', { socketId: socket.id });
  socket.to(roomName).emit('remote-cursor-remove', { socketId: socket.id });

  socket.leave(roomName);
  currentWorkspaceId = null;
};

    // User joins workspace room
    socket.on('join-workspace', async ({ workspaceId, token }) => {
      if (!workspaceId) return;

      if (!token) {
        socket.emit('workspace-error', { message: 'Unauthorized: token missing' });
        return;
      }

      let decoded;
      try {
        decoded = jwt.verify(token, JWT_SECRET);
      } catch (err) {
        socket.emit('workspace-error', { message: 'Unauthorized: invalid token' });
        return;
      }

      const ws = await workspaceService.getWorkspace(workspaceId);
      const isCompetitive = ws?.type === 'competitive';
      const isEducational = ws?.type === 'educational';

      let membership = await WorkspaceMember.findOne({
        where: { workspaceId, userId: decoded.id }
      });

      if (!membership && isCompetitive) {
        const userEmail = (decoded.email || '').toLowerCase().trim();
        const allowed = (ws?.allowedEmails || []).map(e => (typeof e === 'string' ? e.toLowerCase().trim() : ''));
        const isCreator =
          (decoded.id && ws?.createdBy === decoded.id) ||
          (userEmail && (ws?.creatorEmail === userEmail || ws?.adminEmail === userEmail));

        if (isCreator) {
          membership = await WorkspaceMember.create({
            workspaceId,
            userId: decoded.id,
            role: 'admin',
            studentAccess: 'commenter',
          });
        } else if (userEmail && allowed.includes(userEmail)) {
          membership = await WorkspaceMember.create({
            workspaceId,
            userId: decoded.id,
            role: 'team_member',
            studentAccess: 'editor',
          });
        }
      }

      if (!membership) {
        const msg = isCompetitive
          ? 'Access denied: Only registered team members on the email allowlist can access this workspace.'
          : 'Not a member of this workspace';
        socket.emit('workspace-error', { message: msg });
        return;
      }
      const isNewWorkspaceJoin = currentWorkspaceId !== workspaceId;

if (currentWorkspaceId && isNewWorkspaceJoin) {
  leaveCurrentWorkspace();
}

      socket.userId = decoded.id;
      socket.username = decoded.username;
      socket.isCompetitive = isCompetitive;
      socket.role = membership.role;                 // 'owner' | 'admin' | 'editor' | 'viewer' | 'teacher' | 'student' | 'team_leader' | 'developer' | 'team_member'
      socket.sessionRole = membership.sessionRole;   // 'teacher' | 'student' | 'none'
      socket.editorLocked = membership.editorLocked; // boolean
      socket.handRaised = membership.handRaised;     // boolean
      socket.studentAccess = isCompetitive && membership.role === 'admin'
        ? 'commenter' // Admin can view and comment only!
        : membership.studentAccess ||
          (membership.role === 'tester' || membership.role === 'viewer' ? 'viewer' : 'editor');

currentWorkspaceId = workspaceId;
const roomName = `workspace:${workspaceId}`;

if (isNewWorkspaceJoin) {
  socket.join(roomName);
  workspaceService.incrementUserCount(workspaceId);
}

cancelWorkspaceHibernation(workspaceId);

      // Voice call presence for late joiners
      const call = activeCalls.get(roomName);
      if (call && call.participants.size > 0) {
        socket.emit('voice-started', getCallSnapshot(call));
      }

      // Teaching session state notification
      const activeSession = await TeachingSession.findOne({ where: { workspaceId, active: true } });
      if (activeSession) {
        socket.emit('session:active', {
          sessionId: activeSession.id,
          teacherId: activeSession.teacherUserId,
          teacherUserId: activeSession.teacherUserId,
          focusMode: activeSession.focusMode,
          focusedFilePath: activeSession.focusedFilePath,
          mySessionRole: membership.sessionRole,
          editorLocked: membership.editorLocked,
          handRaised: membership.handRaised,
        });
      }

      // Notify client of currently active web preview port if running
      // Send persisted chat history to joining client
      const chatHistory = await loadChatHistory(workspaceId);
      socket.emit('chat-history', { messages: chatHistory });

      const previewInfo = getPreviewPort(workspaceId);
      if (previewInfo?.port) {
        socket.emit('preview:port-detected', { port: previewInfo.port });
      }

      console.log(`[Socket] User ${socket.username} (${socket.id}) joined ${roomName} as [${socket.role}] / session:[${socket.sessionRole}] (locked: ${socket.editorLocked})`);

      // Notify others in the workspace room
if (isNewWorkspaceJoin) {
  socket.to(roomName).emit('user-joined', {
    socketId: socket.id,
    userId: socket.userId,
    username: socket.username,
    role: socket.role,
    sessionRole: socket.sessionRole,
    studentAccess: socket.studentAccess,
    activeUsers: workspaceService.getActiveUsers(workspaceId),
  });
}
      // Send initial file tree to joining client
      try {
        const isStudentWithoutSession = isEducational && socket.role === 'student' && !activeSession;
        const fileTree = isStudentWithoutSession ? [] : await storageService.getFileTree(workspaceId);
        const locks = await WorkspaceLock.findAll({ where: { workspaceId } });
        socket.emit('workspace-ready', {
          workspaceId,
          fileTree,
          myRole: socket.role,
          mySessionRole: socket.sessionRole,
          editorLocked: socket.editorLocked,
          studentAccess: socket.studentAccess,
          classInSession: Boolean(isEducational && activeSession),
          locks,
        });
      } catch (err) {
        socket.emit('workspace-error', { message: err.message });
      }
    });

    // Shared RBAC & lock check helper for file edits
    const canSocketEditFile = async (workspaceId, filePath) => {
      const ws = await workspaceService.getWorkspace(workspaceId);
      const isCompetitive = ws?.type === 'competitive';
      const isEducational = ws?.type === 'educational';

      if (isCompetitive && socket.role === 'admin') {
        socket.emit('workspace-error', { message: 'Admin has View & Comment only access in competitive workspaces.' });
        return false;
      }

      const isCommenterOnly = socket.studentAccess === 'commenter' || socket.studentAccess === 'comment';
      if (isCommenterOnly) {
        socket.emit('workspace-error', { message: 'Comment only: you cannot edit files' });
        return false;
      }

      const isViewOnly =
        socket.role === 'viewer' ||
        socket.studentAccess === 'viewer' ||
        socket.studentAccess === 'view';

      const hasFullAdmin = ['owner', 'admin', 'teacher', 'team_leader', 'team_member'].includes(socket.role);
      if (!hasFullAdmin && isViewOnly) {
        socket.emit('workspace-error', { message: 'View only: you cannot edit files' });
        return false;
      }

      if (isEducational && socket.role === 'student') {
        const activeSession = await TeachingSession.findOne({ where: { workspaceId, active: true } });
        if (!activeSession) {
          socket.emit('workspace-error', { message: 'Class is not in session. Please wait for your teacher to start the class.' });
          return false;
        }
      }

      if (socket.sessionRole === 'student' && socket.editorLocked) {
        socket.emit('workspace-error', { message: 'Your editor is locked by the teacher' });
        return false;
      }

      const lockCheck = await checkPathLocked(workspaceId, filePath, socket.userId);
      if (lockCheck.isLocked) {
        socket.emit('workspace-error', {
          message: `Cannot edit: ${filePath} is locked by ${lockCheck.lock.lockedByName}`,
        });
        return false;
      }

      return true;
    };

    // Full-Duplex Operational Transform (OT) delta edit
    socket.on('file-op', async ({ workspaceId, filePath, baseVersion, op }) => {
      if (!workspaceId || !filePath || !op) return;
      if (!(await canSocketEditFile(workspaceId, filePath))) return;

      try {
        if (!otManager.getDoc(workspaceId, filePath)) {
          let diskContent = '';
          try {
            const fileObj = await storageService.readFile(workspaceId, filePath);
            diskContent = typeof fileObj === 'string' ? fileObj : (fileObj?.content ?? '');
          } catch {
            diskContent = '';
          }
          otManager.initDoc(workspaceId, filePath, diskContent);
        }

        const result = otManager.applyClientOp(workspaceId, filePath, baseVersion, op, socket.id);
        await storageService.writeFile(workspaceId, filePath, result.content);

        socket.emit('file-op-ack', { filePath, version: result.version });
        socket.to(`workspace:${workspaceId}`).emit('file-op', {
          filePath,
          version: result.version,
          op: result.op,
          updatedBy: socket.id,
          username: socket.username || 'Collaborator',
        });
      } catch (err) {
        socket.emit('workspace-error', { message: `Failed to apply OT edit: ${err.message}` });
      }
    });

    // Real-time file content change (full-text fallback)
    socket.on('file-change', async ({ workspaceId, filePath, content }) => {
      if (!workspaceId || !filePath) return;
      if (!(await canSocketEditFile(workspaceId, filePath))) return;

      try {
        otManager.setFullContent(workspaceId, filePath, content, socket.id);
        await storageService.writeFile(workspaceId, filePath, content);

  // Flight Recorder: file saved
  void flightRecorderService.record(workspaceId, {
    type: 'file.saved',
    userId: socket.userId || 'guest',
    username: socket.username || 'Collaborator',
    filePath,
    method: 'websocket',
  });

  socket.to(`workspace:${workspaceId}`).emit('file-updated', {
    filePath,
    content,
    updatedBy: socket.id,
    username: socket.username || 'Collaborator',
  });
} catch (err) {
        socket.emit('workspace-error', { message: `Failed to sync file: ${err.message}` });
      }
    });

    // Real-time cursor/selection position sync
    socket.on('cursor-move', ({ workspaceId, filePath, cursor }) => {
      if (!workspaceId) return;
      socket.to(`workspace:${workspaceId}`).emit('remote-cursor', {
        socketId: socket.id,
        username: socket.username || 'Collaborator',
        filePath,
        cursor,
      });
    });

    // Real-time cursor leave / tab change
    socket.on('cursor-leave', ({ workspaceId, filePath }) => {
      if (!workspaceId) return;
      socket.to(`workspace:${workspaceId}`).emit('remote-cursor-remove', {
        socketId: socket.id,
        filePath,
      });
    });

    // ── Universal Review Hub Real-time Sync ──
    socket.on('preview:sync-nav', ({ workspaceId, previewId, route, viewport }) => {
      if (!workspaceId) return;
      socket.to(`workspace:${workspaceId}`).emit('preview:nav-synced', {
        previewId,
        route,
        viewport,
        syncedBy: socket.username || 'Reviewer',
      });
    });

    socket.on('preview:pin-interaction', ({ workspaceId, previewId, pinId, action, data }) => {
      if (!workspaceId) return;
      socket.to(`workspace:${workspaceId}`).emit('preview:pin-interacted', {
        previewId,
        pinId,
        action,
        data,
        by: socket.username || 'Reviewer',
      });
    });

    // Real-time file-tree sync (client-triggered redundancy path)
    socket.on('file-tree-changed', ({ workspaceId: wsId }) => {
      if (wsId) broadcastFileTreeUpdate(wsId);
    });

    // Real-time workspace chat (persisted in SQLite)
    socket.on('chatMessage', async ({ workspaceId, id, text, timestamp }) => {
      if (!workspaceId || typeof text !== 'string') return;
      const clean = text.trim().slice(0, 2000);
      if (!clean) return;

      const msgId = id || `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
      const messageObj = {
        id: msgId,
        sender: socket.username || 'Collaborator',
        text: clean,
        timestamp: timestamp || new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }),
      };

      const history = await loadChatHistory(workspaceId);
      if (!history.some((m) => m.id === messageObj.id)) {
        history.push(messageObj);
        if (history.length > 200) history.shift();
      }

      socket.to(`workspace:${workspaceId}`).emit('chatMessage', messageObj);

      try {
        await ChatMessage.findOrCreate({
          where: { id: messageObj.id },
          defaults: {
            id: messageObj.id,
            workspaceId,
            userId: socket.userId || null,
            sender: messageObj.sender,
            text: messageObj.text,
            timestamp: messageObj.timestamp,
          },
        });
      } catch (err) {
        console.error('[Chat] Failed to persist chat message:', err.message);
      }
    });

    // ── Collaborative Group Voice Call (full-mesh WebRTC signaling) ──
    const handleEnterCall = (workspaceId, muted = false, isStart = false) => {
      if (!inRoom(workspaceId)) return;
      const roomName = `workspace:${workspaceId}`;

      let call = activeCalls.get(roomName);
      const isNewCall = !call;
      if (!call) {
        call = {
          starterSocketId: socket.id,
          starterName: socket.username,
          startedAt: Date.now(),
          participants: new Map(),
        };
        activeCalls.set(roomName, call);
      }

      const existingPeers = [...call.participants.values()].filter(p => p.socketId !== socket.id);
      const selfParticipant = {
        socketId: socket.id,
        userId: socket.userId,
        username: socket.username || 'User',
        role: socket.sessionRole && socket.sessionRole !== 'none' ? socket.sessionRole : (socket.role || 'member'),
        muted: Boolean(muted),
        speaking: false,
        joinedAt: call.participants.get(socket.id)?.joinedAt || Date.now(),
      };
      call.participants.set(socket.id, selfParticipant);

      const snapshot = getCallSnapshot(call);
      socket.emit('voice-participants', {
        ...snapshot,
        existingPeers,
      });

      if (isNewCall || isStart) {
        socket.to(roomName).emit('voice-started', snapshot);
      }
      socket.to(roomName).emit('voice-peer-joined', {
        participant: selfParticipant,
        ...snapshot,
      });
    };

    socket.on('voice-start', ({ workspaceId, muted = false } = {}) => {
      handleEnterCall(workspaceId, muted, true);
    });

    socket.on('voice-join', ({ workspaceId, muted = false } = {}) => {
      handleEnterCall(workspaceId, muted, false);
    });

    socket.on('voice-leave', ({ workspaceId } = {}) => {
      if (!inRoom(workspaceId)) return;
      removeParticipantFromCall(`workspace:${workspaceId}`, socket.id);
    });

    socket.on('voice-signal', ({ workspaceId, to, data } = {}) => {
      if (!inRoom(workspaceId) || !to || !data) return;
      const target = workspaceNamespace.sockets.get(to);
      const roomName = `workspace:${workspaceId}`;
      if (!target || !target.rooms.has(roomName)) return;
      const call = activeCalls.get(roomName);
      target.emit('voice-signal', {
        from: socket.id,
        fromParticipant: call?.participants.get(socket.id) || {
          socketId: socket.id,
          userId: socket.userId,
          username: socket.username || 'User',
          role: socket.role || 'member',
        },
        data,
      });
    });

    socket.on('voice-media-state', ({ workspaceId, muted, speaking } = {}) => {
      if (!inRoom(workspaceId)) return;
      const roomName = `workspace:${workspaceId}`;
      const call = activeCalls.get(roomName);
      if (!call) return;
      const participant = call.participants.get(socket.id);
      if (!participant) return;

      participant.muted = Boolean(muted);
      participant.speaking = Boolean(speaking) && !participant.muted;

      socket.to(roomName).emit('voice-media-state', {
        socketId: socket.id,
        muted: participant.muted,
        speaking: participant.speaking,
      });
    });

    // Server-relayed audio fallback when direct P2P WebRTC is blocked by NAT/firewalls
    socket.on('voice-audio-chunk', ({ workspaceId, toSocketIds, pcm, sampleRate = 16000 } = {}) => {
      if (!inRoom(workspaceId) || !pcm) return;
      const roomName = `workspace:${workspaceId}`;
      const call = activeCalls.get(roomName);
      if (!call || !call.participants.has(socket.id)) return;

      const sender = call.participants.get(socket.id);
      if (sender?.muted) return;

      const payload = {
        from: socket.id,
        pcm,
        sampleRate,
      };

      const targets = Array.isArray(toSocketIds) && toSocketIds.length > 0
        ? toSocketIds
        : [...call.participants.keys()];

      for (const targetId of targets) {
        if (!targetId || targetId === socket.id || !call.participants.has(targetId)) continue;
        const target = workspaceNamespace.sockets.get(targetId);
        if (target && target.rooms.has(roomName)) {
          target.volatile.emit('voice-audio-chunk', payload);
        }
      }
    });

    socket.on('voice-stop', ({ workspaceId } = {}) => {
      if (!inRoom(workspaceId)) return;
      const roomName = `workspace:${workspaceId}`;
      const call = activeCalls.get(roomName);
      if (!call) return;

      const canEndAll =
        call.starterSocketId === socket.id ||
        socket.sessionRole === 'teacher' ||
        socket.role === 'teacher' ||
        socket.role === 'owner' ||
        socket.role === 'admin' ||
        socket.role === 'team_leader';

      if (canEndAll) {
        activeCalls.delete(roomName);
        workspaceNamespace.to(roomName).emit('voice-ended');
      } else {
        removeParticipantFromCall(roomName, socket.id);
      }
    });

    // ══════════════════════════════════════════════════════════════════════════
    // ── TEACHING SESSION SOCKET EVENTS (EDUCATION RBAC) ───────────────────────
    // ══════════════════════════════════════════════════════════════════════════

    /**
     * session:announce_start — Teacher announces session start.
     */
    socket.on('session:announce_start', async ({ workspaceId }) => {
      if (!inRoom(workspaceId)) return;
      const isTeacherOrAdmin =
        socket.role === 'teacher' ||
        socket.role === 'owner' ||
        socket.role === 'admin' ||
        socket.sessionRole === 'teacher';
      if (!isTeacherOrAdmin) {
        return;
      }
      socket.sessionRole = 'teacher';

      // Sync in-memory sockets with database session roles
      const roomSockets = await workspaceNamespace.in(`workspace:${workspaceId}`).fetchSockets();
      for (const s of roomSockets) {
        if (s.userId) {
          const m = await WorkspaceMember.findOne({ where: { workspaceId, userId: s.userId } });
          if (m) {
            s.sessionRole = m.sessionRole;
            s.editorLocked = m.editorLocked;
            s.handRaised = m.handRaised;
          }
        }
      }

      const session = await TeachingSession.findOne({ where: { workspaceId, active: true } });
      workspaceNamespace.to(`workspace:${workspaceId}`).emit('session:started', {
        sessionId: session?.id,
        teacherId: socket.userId,
        teacherUserId: socket.userId,
        teacherName: socket.username,
        teacherUsername: socket.username,
        focusMode: session?.focusMode ?? false,
      });
    });

    /**
     * session:announce_end — Teacher announces session end.
     */
    socket.on('session:announce_end', async ({ workspaceId }) => {
      if (!inRoom(workspaceId)) return;
      const isTeacherOrAdmin =
        socket.role === 'teacher' ||
        socket.role === 'owner' ||
        socket.role === 'admin' ||
        socket.sessionRole === 'teacher';
      if (!isTeacherOrAdmin) {
        return;
      }
      socket.sessionRole = 'none';

      // Reset in-memory session states
      const roomSockets = await workspaceNamespace.in(`workspace:${workspaceId}`).fetchSockets();
      for (const s of roomSockets) {
        s.sessionRole = 'none';
        s.editorLocked = false;
        s.handRaised = false;
      }

      workspaceNamespace.to(`workspace:${workspaceId}`).emit('session:ended', {
        message: 'The teaching session has ended',
      });
    });

    /**
     * session:lock_editor — Teacher locks a student's editor.
     */
    socket.on('session:lock_editor', async ({ workspaceId, targetSocketId }) => {
      if (!inRoom(workspaceId)) return;
      if (socket.sessionRole !== 'teacher') {
        socket.emit('workspace-error', { message: 'Only the teacher can lock student editors' });
        return;
      }

      const target = workspaceNamespace.sockets.get(targetSocketId);
      if (!target || !target.rooms.has(`workspace:${workspaceId}`)) return;

      target.editorLocked = true;
      if (target.userId) {
        await WorkspaceMember.update(
          { editorLocked: true },
          { where: { workspaceId, userId: target.userId } }
        );
      }

      target.emit('session:editor_locked', {
        lockedBy: socket.username,
        message: 'Your editor has been locked by the teacher',
      });

      socket.emit('session:lock_confirmed', { targetSocketId, username: target.username });
    });

    /**
     * session:unlock_editor — Teacher unlocks a student's editor.
     */
    socket.on('session:unlock_editor', async ({ workspaceId, targetSocketId }) => {
      if (!inRoom(workspaceId)) return;
      if (socket.sessionRole !== 'teacher') {
        socket.emit('workspace-error', { message: 'Only the teacher can unlock student editors' });
        return;
      }

      const target = workspaceNamespace.sockets.get(targetSocketId);
      if (!target || !target.rooms.has(`workspace:${workspaceId}`)) return;

      target.editorLocked = false;
      if (target.userId) {
        await WorkspaceMember.update(
          { editorLocked: false },
          { where: { workspaceId, userId: target.userId } }
        );
      }

      target.emit('session:editor_unlocked', {
        unlockedBy: socket.username,
        message: 'Your editor has been unlocked',
      });

      socket.emit('session:unlock_confirmed', { targetSocketId, username: target.username });
    });

    /**
     * session:lock_all — Teacher locks ALL students.
     */
    socket.on('session:lock_all', async ({ workspaceId }) => {
      if (!inRoom(workspaceId)) return;
      if (socket.sessionRole !== 'teacher') return;

      await WorkspaceMember.update(
        { editorLocked: true },
        { where: { workspaceId, sessionRole: 'student' } }
      );

      const roomSockets = await workspaceNamespace.in(`workspace:${workspaceId}`).fetchSockets();
      for (const s of roomSockets) {
        if (s.sessionRole === 'student') {
          s.editorLocked = true;
          s.emit('session:editor_locked', {
            lockedBy: socket.username,
            message: 'The teacher has locked all student editors',
          });
        }
      }
      socket.emit('session:lock_all_confirmed');
    });

    /**
     * session:unlock_all — Teacher unlocks all students.
     */
    socket.on('session:unlock_all', async ({ workspaceId }) => {
      if (!inRoom(workspaceId)) return;
      if (socket.sessionRole !== 'teacher') return;

      await WorkspaceMember.update(
        { editorLocked: false },
        { where: { workspaceId, sessionRole: 'student' } }
      );

      const roomSockets = await workspaceNamespace.in(`workspace:${workspaceId}`).fetchSockets();
      for (const s of roomSockets) {
        if (s.sessionRole === 'student') {
          s.editorLocked = false;
          s.emit('session:editor_unlocked', {
            unlockedBy: socket.username,
            message: 'The teacher has unlocked all student editors',
          });
        }
      }
      socket.emit('session:unlock_all_confirmed');
    });

    /**
     * session:focus — Teacher toggles focus mode and broadcast file.
     */
    socket.on('session:focus', async ({ workspaceId, filePath, enabled }) => {
      if (!inRoom(workspaceId)) return;
      if (socket.sessionRole !== 'teacher') return;

      await TeachingSession.update(
        { focusMode: enabled, focusedFilePath: enabled ? filePath : null },
        { where: { workspaceId, active: true } }
      );

      workspaceNamespace.to(`workspace:${workspaceId}`).emit('session:focus_changed', {
        enabled,
        filePath: enabled ? filePath : null,
        teacherName: socket.username,
      });
    });

    /**
     * session:raise_hand — Student raises hand.
     */
    socket.on('session:raise_hand', async ({ workspaceId }) => {
      if (!inRoom(workspaceId)) return;
      if (socket.sessionRole !== 'student') {
        socket.emit('workspace-error', { message: 'Only students can raise their hand' });
        return;
      }

      socket.handRaised = true;
      if (socket.userId) {
        await WorkspaceMember.update(
          { handRaised: true },
          { where: { workspaceId, userId: socket.userId } }
        );
      }

      workspaceNamespace.to(`workspace:${workspaceId}`).emit('session:hand_raised', {
        socketId: socket.id,
        userId: socket.userId,
        username: socket.username,
      });
    });

    /**
     * session:lower_hand — Lower student hand.
     */
    socket.on('session:lower_hand', async ({ workspaceId, targetSocketId }) => {
      if (!inRoom(workspaceId)) return;
      const isSelf = targetSocketId === socket.id;
      if (!isSelf && socket.sessionRole !== 'teacher') return;

      const target = targetSocketId ? workspaceNamespace.sockets.get(targetSocketId) : socket;
      if (target) {
        target.handRaised = false;
        if (target.userId) {
          await WorkspaceMember.update(
            { handRaised: false },
            { where: { workspaceId, userId: target.userId } }
          );
        }
      }

      workspaceNamespace.to(`workspace:${workspaceId}`).emit('session:hand_lowered', {
        socketId: targetSocketId || socket.id,
        userId: target?.userId || socket.userId,
      });
    });

    /**
     * session:takeover — Teacher opens a file on a student's IDE.
     */
    socket.on('session:takeover', ({ workspaceId, targetSocketId, filePath }) => {
      if (!inRoom(workspaceId)) return;
      if (socket.sessionRole !== 'teacher') return;

      const target = workspaceNamespace.sockets.get(targetSocketId);
      if (!target || !target.rooms.has(`workspace:${workspaceId}`)) return;

      target.emit('session:open_file', {
        filePath,
        requestedBy: socket.username,
        message: `The teacher has opened ${filePath} in your IDE`,
      });
    });

    /**
     * session:kick — Teacher removes a student from session.
     */
    socket.on('session:kick', async ({ workspaceId, targetSocketId }) => {
      if (!inRoom(workspaceId)) return;
      if (socket.sessionRole !== 'teacher') return;

      const target = workspaceNamespace.sockets.get(targetSocketId);
      if (!target || !target.rooms.has(`workspace:${workspaceId}`)) return;

      if (target.userId) {
        await WorkspaceMember.update(
          { sessionRole: 'none', editorLocked: false, handRaised: false },
          { where: { workspaceId, userId: target.userId } }
        );
      }

      target.sessionRole = 'none';
      target.editorLocked = false;
      target.handRaised = false;
      target.emit('session:kicked', {
        message: `You have been removed from the session by ${socket.username}`,
      });

      workspaceNamespace.to(`workspace:${workspaceId}`).emit('session:student_left', {
        socketId: targetSocketId,
        username: target.username,
      });
    });

    /**
     * session:request_help — Student asks teacher for help.
     */
    socket.on('session:request_help', ({ workspaceId, message }) => {
      if (!inRoom(workspaceId)) return;
      if (socket.sessionRole !== 'student') return;

      const clean = (message || '').trim().slice(0, 500);
      workspaceNamespace.to(`workspace:${workspaceId}`).emit('session:help_requested', {
        socketId: socket.id,
        userId: socket.userId,
        username: socket.username,
        message: clean,
        timestamp: Date.now(),
      });
    });

    /**
     * session:ping_students — Teacher pings all students for attention.
     */
    socket.on('session:ping_students', ({ workspaceId, message }) => {
      if (!inRoom(workspaceId)) return;
      if (socket.sessionRole !== 'teacher') return;

      const clean = (message || '').trim().slice(0, 300);
      workspaceNamespace.to(`workspace:${workspaceId}`).emit('session:ping', {
        from: socket.username,
        message: clean || 'The teacher is requesting your attention',
        timestamp: Date.now(),
      });
    });

    // Real-time File System changes (Professional & Education RBAC)
    socket.on('fs-action', async ({ workspaceId, action, payload }) => {
      if (!workspaceId) return;

      if (socket.role === 'no-view' || (socket.role === 'student' && socket.studentAccess === 'no-view')) {
        socket.emit('workspace-error', { message: 'Access restricted: no-view' });
        return;
      }

      const hasFullAdminFs = ['owner', 'admin', 'teacher', 'team_leader'].includes(socket.role);
      const isViewOnlyFs =
        socket.role === 'viewer' ||
        (socket.role === 'student' && socket.studentAccess !== 'editor' && socket.studentAccess !== 'edit') ||
        (socket.role === 'tester' && socket.studentAccess !== 'editor' && socket.studentAccess !== 'edit') ||
        (socket.role === 'developer' && (socket.studentAccess === 'viewer' || socket.studentAccess === 'view')) ||
        socket.studentAccess === 'viewer' ||
        socket.studentAccess === 'view';

      if (!hasFullAdminFs && isViewOnlyFs) {
        socket.emit('workspace-error', { message: 'View only: you cannot modify files' });
        return;
      }

      // Education RBAC
      if (socket.sessionRole === 'student' && socket.editorLocked) {
        socket.emit('workspace-error', { message: 'Your workspace is locked by the teacher' });
        return;
      }

      const roomName = `workspace:${workspaceId}`;
      try {
        let result;
        if (action === 'create') {
          result = await storageService.createItem(workspaceId, payload.filePath, payload.isDirectory);
        } else if (action === 'delete') {
          result = await storageService.deleteItem(workspaceId, payload.filePath);
        } else if (action === 'rename') {
          result = await storageService.renameItem(workspaceId, payload.oldPath, payload.newPath);
        }

        const fileTree = await storageService.getFileTree(workspaceId);

        workspaceNamespace.to(roomName).emit('fs-updated', {
          action,
          result,
          fileTree,
        });
      } catch (err) {
        socket.emit('workspace-error', { message: `FS action failed: ${err.message}` });
      }
    });

    // Trigger Code Execution (Per-member isolated container OR admin global run)
    socket.on('execute-code', async ({ workspaceId, filePath, isGlobal }) => {
      if (!workspaceId || !filePath) return;

      if (socket.role === 'no-view' || (socket.role === 'student' && socket.studentAccess === 'no-view')) {
        socket.emit('workspace-error', { message: 'Access denied: no-view' });
        return;
      }

      const hasFullAdminExec = ['owner', 'admin', 'teacher', 'team_leader'].includes(socket.role) || socket.sessionRole === 'teacher';
      const isViewOnlyExec =
        socket.role === 'viewer' ||
        (socket.role === 'student' && socket.studentAccess !== 'editor' && socket.studentAccess !== 'edit') ||
        (socket.role === 'tester' && socket.studentAccess !== 'editor' && socket.studentAccess !== 'edit') ||
        (socket.role === 'developer' && (socket.studentAccess === 'viewer' || socket.studentAccess === 'view')) ||
        socket.studentAccess === 'viewer' ||
        socket.studentAccess === 'view';

      if (!hasFullAdminExec && isViewOnlyExec) {
        socket.emit('workspace-error', { message: 'View only: you cannot execute code' });
        return;
      }

      // Education RBAC
      if (socket.sessionRole === 'student' && socket.editorLocked) {
        socket.emit('workspace-error', { message: 'Code execution is locked by the teacher' });
        return;
      }

      const isAdmin = ['owner', 'admin', 'teacher', 'team_leader'].includes(socket.role) || socket.sessionRole === 'teacher';
      const runGlobally = Boolean(isGlobal && isAdmin);

      const roomName = `workspace:${workspaceId}`;
      const userId = socket.userId || 'guest';
      const username = socket.username || 'User';

      // ── Docker Engine Pre-flight Check ────────────────────────────────────
      // Verify Docker availability before announcing execution-started so the
      // client never gets stuck in a "Running..." state when Docker is down.
      const isDocker = await executionService.isDockerRunning();
      if (!isDocker) {
        const errorMsg = '[Error] Runtime environment not available. Docker engine is not running.\nPlease start Docker Desktop to execute code.\n';
        if (runGlobally) {
          workspaceNamespace.to(roomName).emit('execution-stderr', { chunk: errorMsg, isGlobal: true });
          workspaceNamespace.to(roomName).emit('execution-finished', { exitCode: -1, isGlobal: true });
        } else {
          socket.emit('execution-stderr', { chunk: errorMsg, isGlobal: false });
          socket.emit('execution-finished', { exitCode: -1, isGlobal: false });
        }
        return;
      }

      if (runGlobally) {
        workspaceNamespace.to(roomName).emit('execution-started', { filePath, isGlobal: true, initiatedBy: username });
      } else {
        socket.emit('execution-started', { filePath, isGlobal: false, initiatedBy: username });
      }


      const executionStartedAt = Date.now();
      let stdoutBytes = 0;
      let stderrBytes = 0;

      void flightRecorderService.record(workspaceId, {
        type: 'code.execution.started',
        userId,
        username,
        filePath,
        isGlobal: runGlobally,
      });

      try {
        await executionService.executeFile({
          workspaceId,
          userId,
          username,
          isGlobal: runGlobally,
          filePath,

          onStdout: (chunk) => {
            stdoutBytes += Buffer.byteLength(String(chunk), 'utf8');

            if (runGlobally) {
              workspaceNamespace.to(roomName).emit('execution-stdout', { chunk, isGlobal: true });
            } else {
              socket.emit('execution-stdout', { chunk, isGlobal: false });
            }
          },

          onStderr: (chunk) => {
            stderrBytes += Buffer.byteLength(String(chunk), 'utf8');

            if (runGlobally) {
              workspaceNamespace.to(roomName).emit('execution-stderr', { chunk, isGlobal: true });
            } else {
              socket.emit('execution-stderr', { chunk, isGlobal: false });
            }
          },

          onExit: (exitCode, result = {}) => {
  const timedOut = result.reason === 'timeout';

  void flightRecorderService.record(workspaceId, {
    type: timedOut
      ? 'code.execution.timeout'
      : 'code.execution.finished',
    userId,
    username,
    filePath,
    isGlobal: runGlobally,
    exitCode,
    status: timedOut
      ? 'timeout'
      : exitCode === 0
        ? 'success'
        : 'failed',
    durationMs: Date.now() - executionStartedAt,
    stdoutBytes,
    stderrBytes,
  });

  if (runGlobally) {
    workspaceNamespace.to(roomName).emit('execution-finished', {
      exitCode,
      isGlobal: true,
      timedOut,
    });
  } else {
    socket.emit('execution-finished', {
      exitCode,
      isGlobal: false,
      timedOut,
    });
  }
},
        });
      } catch (err) {
        void flightRecorderService.record(workspaceId, {
          type: 'code.execution.failed',
          userId,
          username,
          filePath,
          isGlobal: runGlobally,
          error: err.message,
          durationMs: Date.now() - executionStartedAt,
          stdoutBytes,
          stderrBytes,
        });

        if (runGlobally) {
          workspaceNamespace.to(roomName).emit('execution-stderr', { chunk: `Execution failed: ${err.message}\n`, isGlobal: true });
          workspaceNamespace.to(roomName).emit('execution-finished', { exitCode: -1, isGlobal: true });
        } else {
          socket.emit('execution-stderr', { chunk: `Execution failed: ${err.message}\n`, isGlobal: false });
          socket.emit('execution-finished', { exitCode: -1, isGlobal: false });
        }
	}
      });


    // Stop execution
    socket.on('stop-execution', ({ workspaceId, targetUserId, isGlobal }) => {
      if (!workspaceId) return;
      if (
        socket.role === 'viewer' ||
        socket.role === 'no-view' ||
        (socket.role === 'student' && socket.studentAccess !== 'editor')
      ) {
        socket.emit('workspace-error', { message: 'Viewers cannot modify execution' });
        return;
      }

      const isAdmin = ['owner', 'admin', 'teacher', 'team_leader'].includes(socket.role) || socket.sessionRole === 'teacher';
      const targetId = (targetUserId && isAdmin) ? targetUserId : (socket.userId || 'guest');
      const stopGlobal = Boolean(isGlobal && isAdmin);

      const stoppedResult = executionService.stopExecutionByContext({
        workspaceId,
        userId: targetId,
        isGlobal: stopGlobal,
      });

      const roomName = `workspace:${workspaceId}`;
      if (!stoppedResult) {
        // No active running process was found; ensure finished is emitted so client UI never hangs
        if (stopGlobal) {
          workspaceNamespace.to(roomName).emit('execution-stderr', { chunk: '\n[Server] No active execution running.\n', isGlobal: true });
          workspaceNamespace.to(roomName).emit('execution-finished', { exitCode: 0, isGlobal: true });
        } else {
          socket.emit('execution-stderr', { chunk: '\n[Server] No active execution running.\n', isGlobal: false });
          socket.emit('execution-finished', { exitCode: 0, isGlobal: false });
        }
      } else {
        if (stopGlobal || stoppedResult.isGlobal) {
          workspaceNamespace.to(roomName).emit('execution-stderr', { chunk: '\n[Server] Global execution stopped.\n', isGlobal: true });
        } else {
          socket.emit('execution-stderr', { chunk: '\n[Server] Execution stopped by user.\n', isGlobal: false });
        }
      }
    });

    // ── Interactive Terminal Command Execution ──────────────────────────────
    socket.on('terminal:command', async ({ workspaceId, command, isGlobal }) => {
      if (!workspaceId || !command || !command.trim()) return;

      if (socket.role === 'no-view' || (socket.role === 'student' && socket.studentAccess === 'no-view')) {
        socket.emit('workspace-error', { message: 'Access denied: no-view' });
        return;
      }

      const hasFullAdminExec = ['owner', 'admin', 'teacher', 'team_leader'].includes(socket.role) || socket.sessionRole === 'teacher';
      const isViewOnlyExec =
        socket.role === 'viewer' ||
        (socket.role === 'student' && socket.studentAccess !== 'editor' && socket.studentAccess !== 'edit') ||
        (socket.role === 'tester' && socket.studentAccess !== 'editor' && socket.studentAccess !== 'edit') ||
        (socket.role === 'developer' && (socket.studentAccess === 'viewer' || socket.studentAccess === 'view')) ||
        socket.studentAccess === 'viewer' ||
        socket.studentAccess === 'view';

      if (!hasFullAdminExec && isViewOnlyExec) {
        socket.emit('workspace-error', { message: 'View only: you cannot execute terminal commands' });
        return;
      }

      if (socket.sessionRole === 'student' && socket.editorLocked) {
        socket.emit('workspace-error', { message: 'Terminal execution is locked by the teacher' });
        return;
      }

      const isAdmin = ['owner', 'admin', 'teacher', 'team_leader'].includes(socket.role) || socket.sessionRole === 'teacher';
      const runGlobally = Boolean(isGlobal && isAdmin);
      const roomName = `workspace:${workspaceId}`;
      const userId = socket.userId || 'guest';
      const username = socket.username || 'User';

      // Flight Recorder: terminal command started
void flightRecorderService.record(workspaceId, {
  type: 'terminal.command.started',
  userId,
  username,
  command,
  isGlobal: runGlobally,
});
      if (runGlobally) {
        workspaceNamespace.to(roomName).emit('execution-started', { filePath: command, isGlobal: true, initiatedBy: username, isTerminal: true });
      } else {
        socket.emit('execution-started', { filePath: command, isGlobal: false, initiatedBy: username, isTerminal: true });
      }

      try {
        await executionService.executeTerminalCommand({
          workspaceId,
          userId,
          username,
          isGlobal: runGlobally,
          command,
          onStdout: (chunk) => {
	   void flightRecorderService.record(workspaceId, {
    type: 'terminal.stdout',
    userId,
    username,
    chunk,
    isGlobal: runGlobally,
  });
            if (runGlobally) {
              workspaceNamespace.to(roomName).emit('execution-stdout', { chunk, isGlobal: true });
            } else {
              socket.emit('execution-stdout', { chunk, isGlobal: false });
            }
          },
          onStderr: (chunk) => {
	   void flightRecorderService.record(workspaceId, {
    type: 'terminal.stderr',
    userId,
    username,
    chunk,
    isGlobal: runGlobally,
  });
            if (runGlobally) {
              workspaceNamespace.to(roomName).emit('execution-stderr', { chunk, isGlobal: true });
            } else {
              socket.emit('execution-stderr', { chunk, isGlobal: false });
            }
          },
          onExit: (exitCode) => {
            const currentCwd = executionService.getCwd(runGlobally ? `${workspaceId}:global` : `${workspaceId}:${userId}`, workspaceId);
	    void flightRecorderService.record(workspaceId, {
  type: 'terminal.command.finished',
  userId,
  username,
  command,
  exitCode,
  cwd: currentCwd,
  isGlobal: runGlobally,
});
            if (runGlobally) {
              workspaceNamespace.to(roomName).emit('execution-finished', { exitCode, isGlobal: true, command, cwd: currentCwd });
            } else {
              socket.emit('execution-finished', { exitCode, isGlobal: false, command, cwd: currentCwd });
            }
          },
        });
      } catch (err) {
        if (runGlobally) {
          workspaceNamespace.to(roomName).emit('execution-stderr', { chunk: `Terminal execution failed: ${err.message}\n`, isGlobal: true });
          workspaceNamespace.to(roomName).emit('execution-finished', { exitCode: -1, isGlobal: true });
        } else {
          socket.emit('execution-stderr', { chunk: `Terminal execution failed: ${err.message}\n`, isGlobal: false });
          socket.emit('execution-finished', { exitCode: -1, isGlobal: false });
        }
      }
    });

    // Send input to stdin of running process
    socket.on('terminal:stdin', ({ workspaceId, input, isGlobal }) => {
      if (!workspaceId || input === undefined) return;
      const isAdmin = ['owner', 'admin', 'teacher', 'team_leader'].includes(socket.role) || socket.sessionRole === 'teacher';
      const runGlobally = Boolean(isGlobal && isAdmin);
      executionService.sendTerminalStdin({
        workspaceId,
        userId: socket.userId || 'guest',
        isGlobal: runGlobally,
        input,
      });
    });

    // Kill running terminal process (Ctrl+C)
    socket.on('terminal:kill', ({ workspaceId, isGlobal }) => {
      if (!workspaceId) return;
      const isAdmin = ['owner', 'admin', 'teacher', 'team_leader'].includes(socket.role) || socket.sessionRole === 'teacher';
      const stopGlobal = Boolean(isGlobal && isAdmin);
      executionService.stopExecutionByContext({
        workspaceId,
        userId: socket.userId || 'guest',
        isGlobal: stopGlobal,
      });
      const roomName = `workspace:${workspaceId}`;
      if (stopGlobal) {
        workspaceNamespace.to(roomName).emit('execution-stderr', { chunk: '\n^C [Process terminated]\n', isGlobal: true });
        workspaceNamespace.to(roomName).emit('execution-finished', { exitCode: 130, isGlobal: true });
      } else {
        socket.emit('execution-stderr', { chunk: '\n^C [Process terminated]\n', isGlobal: false });
        socket.emit('execution-finished', { exitCode: 130, isGlobal: false });
      }
    });

    // Environment management socket queries
    socket.on('env:get_status', async ({ workspaceId }) => {
      if (!workspaceId) return;
      const isAdmin = ['owner', 'admin', 'teacher', 'team_leader'].includes(socket.role) || socket.sessionRole === 'teacher';
      const supported = await executionService.getSupportedEnvironments();
      const allActive = executionService.listEnvironments(workspaceId);
      const myActive = allActive.filter(e => String(e.userId) === String(socket.userId));

      socket.emit('env:status', {
        supported,
        myEnvironment: myActive[0] || null,
        activeEnvironments: isAdmin ? allActive : myActive,
        isAdmin,
      });
    });

    socket.on('env:stop_member', async ({ workspaceId, targetUserId }) => {
      if (!workspaceId || !targetUserId) return;
      const isAdmin = ['owner', 'admin', 'teacher', 'team_leader'].includes(socket.role) || socket.sessionRole === 'teacher';
      if (!isAdmin) {
        socket.emit('workspace-error', { message: 'Only admins can terminate member environments' });
        return;
      }
      executionService.stopExecutionByContext({ workspaceId, userId: targetUserId });
      const allActive = executionService.listEnvironments(workspaceId);
      socket.emit('env:status', {
        supported: await executionService.getSupportedEnvironments(),
        activeEnvironments: allActive,
        isAdmin: true,
      });
    });

    // ══════════════════════════════════════════════════════════════════════════
    // ── RESOURCE LOCKING (FILE / FOLDER / CODE BLOCK) ─────────────────────────
    // ══════════════════════════════════════════════════════════════════════════

    socket.on('lock:create', async ({ workspaceId, lockType, targetPath, startLine, endLine, reason }) => {
      if (!workspaceId || !targetPath || !lockType) return;
      const isAdmin = ['owner', 'admin', 'teacher', 'team_leader'].includes(socket.role) || socket.sessionRole === 'teacher';
      const isEditor = socket.role === 'editor' || socket.studentAccess === 'editor';
      if (!isAdmin && !isEditor) {
        socket.emit('workspace-error', { message: 'Only Admins and Editors can lock resources' });
        return;
      }
      try {
        const normPath = targetPath.replace(/\\/g, '/');
        const existing = await WorkspaceLock.findOne({ where: { workspaceId, targetPath: normPath, lockType } });
        if (existing && existing.lockedBy !== socket.userId) {
          socket.emit('workspace-error', { message: `Already locked by ${existing.lockedByName}` });
          return;
        }
        const lock = await WorkspaceLock.create({
          workspaceId,
          lockType,
          targetPath: normPath,
          startLine: startLine ? Number(startLine) : null,
          endLine: endLine ? Number(endLine) : null,
          lockedBy: socket.userId,
          lockedByName: socket.username || 'User',
          reason: reason || null,
        });
        workspaceNamespace.to(`workspace:${workspaceId}`).emit('lock:created', { lock });
      } catch (err) {
        socket.emit('workspace-error', { message: `Lock failed: ${err.message}` });
      }
    });

    socket.on('lock:release', async ({ workspaceId, lockId }) => {
      if (!workspaceId || !lockId) return;
      try {
        const lock = await WorkspaceLock.findOne({ where: { id: lockId, workspaceId } });
        if (!lock) return;
        const isAdmin = ['owner', 'admin', 'teacher', 'team_leader'].includes(socket.role) || socket.sessionRole === 'teacher';
        if (lock.lockedBy !== socket.userId && !isAdmin) {
          socket.emit('workspace-error', { message: 'Only the locker or an Admin can release this lock' });
          return;
        }
        const targetPath = lock.targetPath;
        await lock.destroy();
        workspaceNamespace.to(`workspace:${workspaceId}`).emit('lock:released', { lockId, targetPath });
      } catch (err) {
        socket.emit('workspace-error', { message: `Release lock failed: ${err.message}` });
      }
    });

    socket.on('lock:list', async ({ workspaceId }) => {
      if (!workspaceId) return;
      try {
        const locks = await WorkspaceLock.findAll({ where: { workspaceId } });
        socket.emit('lock:list_response', { locks });
      } catch (err) {
        socket.emit('workspace-error', { message: `Fetch locks failed: ${err.message}` });
      }
    });

    // ══════════════════════════════════════════════════════════════════════════
    // ── EDUCATIONAL STUDENT ACCESS CONTROL (TEACHER -> STUDENT) ───────────────
    // ══════════════════════════════════════════════════════════════════════════

    /**
     * member:set_access — Teacher updates student access level (no-view, viewer, editor)
     */
    socket.on('member:set_access', async ({ workspaceId, userId, access }) => {
      if (!inRoom(workspaceId)) return;

      const isTeacher =
        socket.role === 'teacher' ||
        socket.sessionRole === 'teacher' ||
        socket.role === 'owner' ||
        socket.role === 'admin' ||
        socket.role === 'team_leader';

      if (!isTeacher) {
        socket.emit('workspace-error', { message: 'Only a teacher or workspace admin can modify access levels' });
        return;
      }

      const normalizedAccess = normalizeStudentAccess(access);
      if (!normalizedAccess) {
        socket.emit('workspace-error', { message: 'Invalid access level. Must be view, comment, or edit' });
        return;
      }

      // Admin/teacher cannot change their own access
      if (Number(userId) === Number(socket.userId)) {
        socket.emit('workspace-error', { message: 'Admins cannot change their own access levels' });
        return;
      }

      try {
        const targetMember = await WorkspaceMember.findOne({ where: { workspaceId, userId } });
        if (!targetMember) {
          socket.emit('workspace-error', { message: 'Target member not found' });
          return;
        }

        if (['owner', 'admin', 'team_leader'].includes(targetMember.role)) {
          socket.emit('workspace-error', { message: 'Cannot modify access level of workspace admin/owner' });
          return;
        }

        const isActorOwner = socket.role === 'owner' || socket.role === 'admin';
        if (targetMember.role === 'teacher' && !isActorOwner) {
          socket.emit('workspace-error', { message: 'Only workspace admin can modify teacher access control' });
          return;
        }

        const updateData = { studentAccess: normalizedAccess };

        await WorkspaceMember.update(
          updateData,
          { where: { workspaceId, userId } }
        );

        // Update active connected sockets for target user
        const roomSockets = await workspaceNamespace.in(`workspace:${workspaceId}`).fetchSockets();
        for (const s of roomSockets) {
          if (Number(s.userId) === Number(userId)) {
            s.studentAccess = normalizedAccess;
            s.emit('member:access_updated', {
              workspaceId,
              studentAccess: normalizedAccess,
              updatedBy: socket.username,
            });

            // If access restored from no-view to viewer/editor, send fileTree
            if (access !== 'no-view') {
              try {
                const fileTree = await storageService.getFileTree(workspaceId);
                s.emit('workspace-ready', {
                  workspaceId,
                  fileTree,
                  myRole: s.role,
                  mySessionRole: s.sessionRole,
                  editorLocked: s.editorLocked,
                  studentAccess: s.studentAccess,
                });
              } catch (e) {}
            }
          }
        }

        // Broadcast to all members so their member list updates
        workspaceNamespace.to(`workspace:${workspaceId}`).emit('member:access_changed', {
          workspaceId,
          userId,
          studentAccess: normalizedAccess,
          updatedBy: socket.username,
        });
      } catch (err) {
        socket.emit('workspace-error', { message: `Failed to update student access: ${err.message}` });
      }
    });

    /**
     * member:set_access_bulk — Teacher / Admin bulk updates access level for multiple members
     */
    socket.on('member:set_access_bulk', async ({ workspaceId, userIds, access }) => {
      if (!inRoom(workspaceId)) return;
      if (!Array.isArray(userIds) || userIds.length === 0) return;

      const isTeacher =
        socket.role === 'teacher' ||
        socket.sessionRole === 'teacher' ||
        socket.role === 'owner' ||
        socket.role === 'admin' ||
        socket.role === 'team_leader';

      if (!isTeacher) {
        socket.emit('workspace-error', { message: 'Only a teacher or workspace admin can modify access levels' });
        return;
      }

      const normalizedAccess = normalizeStudentAccess(access);
      if (!normalizedAccess) {
        socket.emit('workspace-error', { message: 'Invalid access level. Must be view, comment, or edit' });
        return;
      }

      try {
        const isActorOwner = socket.role === 'owner' || socket.role === 'admin';
        const members = await WorkspaceMember.findAll({
          where: { workspaceId, userId: userIds },
        });

        const eligible = members.filter(m => {
          if (Number(m.userId) === Number(socket.userId)) return false;
          if (['owner', 'admin', 'team_leader'].includes(m.role)) return false;
          if (m.role === 'teacher' && !isActorOwner) return false;
          return true;
        });

        if (eligible.length === 0) return;

        const eligibleIds = eligible.map(m => m.userId);

        await WorkspaceMember.update(
          { studentAccess: normalizedAccess },
          { where: { workspaceId, userId: eligibleIds } }
        );

        const roomSockets = await workspaceNamespace.in(`workspace:${workspaceId}`).fetchSockets();
        for (const s of roomSockets) {
          if (eligibleIds.includes(Number(s.userId))) {
            s.studentAccess = normalizedAccess;
            s.emit('member:access_updated', {
              workspaceId,
              studentAccess: normalizedAccess,
              updatedBy: socket.username,
            });

            if (normalizedAccess !== 'no-view') {
              try {
                const fileTree = await storageService.getFileTree(workspaceId);
                s.emit('workspace-ready', {
                  workspaceId,
                  fileTree,
                  myRole: s.role,
                  mySessionRole: s.sessionRole,
                  editorLocked: s.editorLocked,
                  studentAccess: s.studentAccess,
                });
              } catch (e) {}
            }
          }
        }

        for (const uid of eligibleIds) {
          workspaceNamespace.to(`workspace:${workspaceId}`).emit('member:access_changed', {
            workspaceId,
            userId: uid,
            studentAccess: normalizedAccess,
            updatedBy: socket.username,
          });
        }
      } catch (err) {
        socket.emit('workspace-error', { message: `Bulk access update failed: ${err.message}` });
      }
    });

    // ══════════════════════════════════════════════════════════════════════════
    // ── PROFESSIONAL WORKSPACE (TASKS, REVIEWS, DEV FOCUS) ───────────────────
    // ══════════════════════════════════════════════════════════════════════════

    /**
     * developer:focus_file — Developer or member broadcasts what file they are currently working on.
     */
    socket.on('developer:focus_file', ({ workspaceId, filePath }) => {
      if (!inRoom(workspaceId)) return;
      socket.to(`workspace:${workspaceId}`).emit('developer:file_focused', {
        userId: socket.userId,
        username: socket.username,
        filePath: filePath || null,
      });
    });

    /**
     * task:created — Broadcast newly created task.
     */
    socket.on('task:create', ({ workspaceId, task }) => {
      if (!inRoom(workspaceId) || !task) return;
      workspaceNamespace.to(`workspace:${workspaceId}`).emit('task:created', {
        task,
        createdBy: socket.username,
      });
    });

    /**
     * task:updated — Broadcast updated task.
     */
    socket.on('task:update', ({ workspaceId, task }) => {
      if (!inRoom(workspaceId) || !task) return;
      workspaceNamespace.to(`workspace:${workspaceId}`).emit('task:updated', {
        task,
        updatedBy: socket.username,
      });
    });

    /**
     * task:deleted — Broadcast deleted task ID.
     */
    socket.on('task:delete', ({ workspaceId, taskId }) => {
      if (!inRoom(workspaceId) || !taskId) return;
      workspaceNamespace.to(`workspace:${workspaceId}`).emit('task:deleted', {
        taskId,
        deletedBy: socket.username,
      });
    });

    /**
     * review:create — Broadcast new code review request.
     */
    socket.on('review:create', ({ workspaceId, review }) => {
      if (!inRoom(workspaceId) || !review) return;
      workspaceNamespace.to(`workspace:${workspaceId}`).emit('review:created', {
        review,
        authorName: socket.username,
      });
    });

    /**
     * review:update_status — Broadcast review status change (approved, changes_requested, etc).
     */
    socket.on('review:update_status', ({ workspaceId, review }) => {
      if (!inRoom(workspaceId) || !review) return;
      workspaceNamespace.to(`workspace:${workspaceId}`).emit('review:status_changed', {
        review,
        updatedBy: socket.username,
      });
    });

    /**
     * Line Comments Socket Events
     */
    socket.on('comment:create', async ({ workspaceId, filePath, lineNumber, content, parentId }) => {
      if (!workspaceId || !filePath || lineNumber === undefined || !content) return;
      try {
        const comment = await LineComment.create({
          workspaceId,
          filePath,
          lineNumber: Number(lineNumber),
          userId: socket.userId,
          content: content.trim(),
          parentId: parentId ? Number(parentId) : null,
        });
        const fullComment = await LineComment.findOne({
          where: { id: comment.id },
          include: [{ model: User, as: 'author', attributes: ['id', 'username', 'email'] }],
        });
        workspaceNamespace.to(`workspace:${workspaceId}`).emit('comment:created', {
          comment: fullComment,
        });
      } catch (err) {
        socket.emit('workspace-error', { message: `Failed to create comment: ${err.message}` });
      }
    });

    socket.on('comment:resolve', async ({ workspaceId, commentId, resolved }) => {
      if (!workspaceId || !commentId) return;
      try {
        const comment = await LineComment.findByPk(commentId);
        if (comment) {
          comment.resolved = Boolean(resolved);
          await comment.save();
          workspaceNamespace.to(`workspace:${workspaceId}`).emit('comment:updated', {
            commentId,
            resolved: comment.resolved,
          });
        }
      } catch (err) {
        socket.emit('workspace-error', { message: `Failed to resolve comment: ${err.message}` });
      }
    });

    socket.on('comment:delete', async ({ workspaceId, commentId }) => {
      if (!workspaceId || !commentId) return;
      try {
        const comment = await LineComment.findByPk(commentId);
        if (comment) {
          await LineComment.destroy({ where: { parentId: commentId } });
          await comment.destroy();
          workspaceNamespace.to(`workspace:${workspaceId}`).emit('comment:deleted', {
            commentId,
          });
        }
      } catch (err) {
        socket.emit('workspace-error', { message: `Failed to delete comment: ${err.message}` });
      }
    });

    /**
     * Educational Class in Session Socket Events
     */
    socket.on('class:start', async ({ workspaceId }) => {
      if (!workspaceId) return;
      try {
        let session = await TeachingSession.findOne({ where: { workspaceId } });
        if (session) {
          session.active = true;
          session.teacherUserId = socket.userId;
          await session.save();
        } else {
          session = await TeachingSession.create({
            workspaceId,
            teacherUserId: socket.userId,
            active: true,
          });
        }

        const fileTree = await storageService.getFileTree(workspaceId);
        workspaceNamespace.to(`workspace:${workspaceId}`).emit('class:started', {
          sessionId: session.id,
          teacherId: socket.userId,
          teacherName: socket.username,
          fileTree,
        });
      } catch (err) {
        socket.emit('workspace-error', { message: `Failed to start class: ${err.message}` });
      }
    });

    socket.on('class:end', async ({ workspaceId }) => {
      if (!workspaceId) return;
      try {
        const session = await TeachingSession.findOne({ where: { workspaceId, active: true } });
        if (session) {
          session.active = false;
          await session.save();
        }
        workspaceNamespace.to(`workspace:${workspaceId}`).emit('class:ended', {
          workspaceId,
          endedBy: socket.username,
        });
      } catch (err) {
        socket.emit('workspace-error', { message: `Failed to end class: ${err.message}` });
      }
    });

// Disconnect handler
socket.on('disconnect', () => {
  leaveCurrentWorkspace();
  console.log(`[Socket] Client disconnected: ${socket.id}`);
});
  });
}

export default initWorkspaceSockets;
