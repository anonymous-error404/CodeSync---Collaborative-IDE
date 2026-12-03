import 'dotenv/config';
import http from 'http';
import express from 'express';
import cors from 'cors';
import { Server } from 'socket.io';
import {
  workspaceRoutes,
  authRoutes,
  memberRoutes,
  inviteRoutes,
  whiteboardRoutes,
  sessionRoutes,
  professionalRoutes,
  commentRoutes,
  previewRoutes,
  gitRoutes,
  gatewayRoutes,
  warmPoolRoutes,
  databaseBranchRoutes,
  multiRepoRoutes,
  credentialRoutes,
  goldenPathRoutes,
  initWorkspaceSockets
} from './src/index.js';
import { syncDatabase } from './src/models/index.js';
import lspRagRoutes from './src/routes/lspRagRoutes.js';

const app = express();
const server = http.createServer(app);

const PORT = process.env.PORT || 5000;

// CORS configuration
app.use(
  cors({
    origin: '*',
    methods: ['GET', 'POST', 'PUT', 'DELETE', 'OPTIONS', 'PATCH'],
    allowedHeaders: ['Content-Type', 'Authorization'],
  })
);

// JSON body parser
app.use(express.json());

// Ensure database sync completes before handling API requests, while allowing server.listen() immediately
let dbReadyResolve;
let dbReadyReject;
const dbReadyPromise = new Promise((resolve, reject) => {
  dbReadyResolve = resolve;
  dbReadyReject = reject;
});

app.use('/api', async (req, res, next) => {
  try {
    await dbReadyPromise;
    next();
  } catch (err) {
    next(err);
  }
});

// REST API routes
app.use('/api/auth', authRoutes);
app.use('/api', previewRoutes);
app.use('/', previewRoutes);
app.use('/api', workspaceRoutes);
app.use('/api', memberRoutes);
app.use('/api', inviteRoutes);
app.use('/api', whiteboardRoutes);
app.use('/api', sessionRoutes);
app.use('/api', professionalRoutes);
app.use('/api', commentRoutes);
app.use('/api', gatewayRoutes);
app.use('/api', warmPoolRoutes);
app.use('/api', databaseBranchRoutes);
app.use('/api', multiRepoRoutes);
app.use('/api', gitRoutes);
app.use('/api', credentialRoutes);
app.use('/api', goldenPathRoutes);
app.use('/api', lspRagRoutes);

// Health check endpoint
app.get('/health', (req, res) => {
  res.status(200).json({
    status: 'ok',
    service: 'CodeSync Collaborative Backend Service',
    timestamp: new Date().toISOString(),
  });
});

// Centralized Error Handler Middleware
app.use((err, req, res, next) => {
  console.error(`[Server Error]: ${err.stack || err.message}`);
  res.status(err.status || 500).json({
    success: false,
    error: err.message || 'Internal Server Error',
  });
});

// Socket.io server with CORS
const io = new Server(server, {
  cors: {
    origin: '*',
    methods: ['GET', 'POST'],
  },
});

// Attach Workspace Real-Time Socket Handlers
initWorkspaceSockets(io);

// Start Server immediately and synchronize SQLite Database concurrently
const startServer = async (port = PORT) => {
  try {
    syncDatabase()
      .then(() => dbReadyResolve())
      .catch((err) => {
        console.error('[Startup Error]: Database sync failed:', err);
        dbReadyReject(err);
      });

    return new Promise((resolve) => {
      server.listen(port, () => {
        console.log(`============================================`);
        console.log(`CodeSync Backend running on port ${port}`);
        console.log(`Auth REST API: http://localhost:${port}/api/auth`);
        console.log(`Workspace REST API: http://localhost:${port}/api/workspaces`);
        console.log(`WebSocket Namespace: ws://localhost:${port}/workspace`);
        console.log(`Health Check:  http://localhost:${port}/health`);
        console.log(`============================================`);
        resolve(server);
      });
    });
  } catch (error) {
    console.error('[Startup Error]: Could not start the server:', error);
    process.exit(1);
  }
};

// Automatically start the server unless explicitly disabled by NO_AUTO_START
if (!process.env.NO_AUTO_START) {
  startServer();
}

export { app, server, startServer };
