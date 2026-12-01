
import fs from 'fs';
import path from 'path';
import { STORAGE_ROOT } from '../config/workspaceConfig.js';
import workspaceService from './workspaceService.js';

class FlightRecorderService {
  constructor() {
    this.recordingDir = path.join(STORAGE_ROOT, '.flight-recorder');
    fs.mkdirSync(this.recordingDir, { recursive: true });
  }

  getLogPath(workspaceId) {
    if (typeof workspaceId !== 'string' || !/^ws-[a-zA-Z0-9-]+$/.test(workspaceId)) {
      throw new Error('Invalid workspace ID');
    }

    return path.join(this.recordingDir, `${workspaceId}.jsonl`);
  }


  sanitize(value, depth = 0) {
    if (depth > 10) return '[MAX_DEPTH]';

    const sensitiveKey =
      /password|passwd|pwd|token|secret|api[_-]?key|access[_-]?key|authorization|cookie|credential|private[_-]?key/i;

    if (typeof value === 'string') {
      return value
        .slice(0, 3000)
        .replace(
          /(--password|--token|--secret|--api-key)\s+\S+/gi,
          '$1 [REDACTED]'
        )
	.replace(
  	  /\b(authorization|proxy-authorization)\s*[:=]\s*(?:(?:Bearer|Basic)\s+)?[^\s,;]+/gi,
  	  '$1=[REDACTED]'
	)
        .replace(
          /\b(password|passwd|pwd|token|secret|api[_-]?key|access[_-]?key|authorization|cookie|credential)\s*[:=]\s*("[^"]*"|'[^']*'|[^\s,;]+)/gi,
          '$1=[REDACTED]'
        )
        .replace(
          /\b(Bearer)\s+[A-Za-z0-9._~+/-]+=*/gi,
          '$1 [REDACTED]'
        );
    }

    if (Array.isArray(value)) {
      return value
        .slice(0, 50)
        .map(item => this.sanitize(item, depth + 1));
    }

    if (value && typeof value === 'object') {
      const safeObject = {};

      for (const [key, item] of Object.entries(value).slice(0, 30)) {
        safeObject[key] = sensitiveKey.test(key)
          ? '[REDACTED]'
          : this.sanitize(item, depth + 1);
      }

      return safeObject;
    }

    return value;
  }


async record(workspaceId, event) {
  try {
    const workspace = await workspaceService.getWorkspace(workspaceId);

    if (!workspace || workspace.type !== 'professional') {
      return null;
    }

    const safeEvent = this.sanitize(event || {});

    const entry = {
      ...safeEvent,
      id: `${Date.now()}-${Math.random().toString(36).slice(2, 9)}`,
      workspaceId,
      timestamp: new Date().toISOString(),
    };

    const line = JSON.stringify(entry);

    if (line.length > 10000) {
      return null;
    }

    await fs.promises.appendFile(
      this.getLogPath(workspaceId),
      line + '\n',
      'utf8'
    );

    return entry;
  } catch (error) {
    console.error('[Flight Recorder]', error.message);
    return null;
  }
}
  async getEvents(workspaceId, limit = 100) {
    const workspace = await workspaceService.getWorkspace(workspaceId);

    if (!workspace || workspace.type !== 'professional') {
      return [];
    }
    const logPath = this.getLogPath(workspaceId);

    try {
      const content = await fs.promises.readFile(logPath, 'utf8');

return content
  .split('\n')
  .filter(Boolean)
  .slice(-Math.min(Math.max(Number(limit) || 100, 1), 1000))
  .flatMap(line => {
    try {
      return [JSON.parse(line)];
    } catch {
      console.warn('[Flight Recorder] Skipping malformed log entry.');
      return [];
    }
  });    } catch (error) {
      if (error.code === 'ENOENT') return [];
      throw error;
    }
  }
}

export default new FlightRecorderService();
