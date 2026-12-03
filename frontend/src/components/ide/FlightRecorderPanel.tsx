
import { useCallback, useEffect, useState } from 'react';
import {
  Activity,
  AlertCircle,
  Clock,
  RefreshCw,
  Terminal,
  X,
} from 'lucide-react';

interface FlightEvent {
  id?: string;
  type?: string;
  timestamp?: string;
  username?: string;
  command?: string;
  chunk?: string;
  message?: string;
  exitCode?: number;
  cwd?: string;
  isGlobal?: boolean;
  [key: string]: unknown;
}

interface Props {
  workspaceId: string;
  token: string | null;
  onClose: () => void;
}

const configuredUrl =
  (import.meta.env.VITE_API_URL as string | undefined) ??
  'http://localhost:5000';

const API_ROOT = configuredUrl.replace(/\/+$/, '');


function getEventDescription(event: FlightEvent): string {
  const type = String(event.type ?? '');
  const filePath =
    typeof event.filePath === 'string' ? event.filePath : '';

  const status = String(event.status ?? '');
  const exitCode = event.exitCode;
  const durationMs = Number(event.durationMs);

  const duration =
    Number.isFinite(durationMs) && durationMs >= 0
      ? ` · ${(durationMs / 1000).toFixed(1)} sec`
      : '';

  if (type === 'code.execution.started') {
    return `${filePath || 'Code'} · Execution started`;
  }
  
  if (type === 'code.execution.timeout') {
  const code =
    exitCode !== undefined ? ` · Exit code ${exitCode}` : '';

  return `${filePath || 'Code'} · Execution timed out${code}${duration}`;
}
  if (type === 'code.execution.finished') {
    const successful =
      status === 'success' || exitCode === 0;

    const result = successful ? 'Execution successful' : 'Execution failed';
    const code =
      exitCode !== undefined ? ` · Exit code ${exitCode}` : '';

    return `${filePath || 'Code'} · ${result}${code}${duration}`;
  }

  if (type === 'code.execution.failed') {
    const error =
      typeof event.error === 'string' ? event.error : 'Execution failed';

    return `${filePath || 'Code'} · ${error}${duration}`;
  }

  if (type === 'file.saved' || event.filePath) {
    const method =
      event.method === 'websocket'
        ? 'WebSocket'
        : event.method === 'rest-api'
          ? 'REST API'
          : 'File Save';

    return `${filePath} · Saved via ${method}`;
  }

  if (typeof event.command === 'string') {
    return event.command;
  }

  if (type === 'terminal.stdout') {
    return 'Terminal output recorded';
  }

  if (type === 'terminal.stderr') {
    return 'Terminal error output recorded';
  }

  if (type === 'terminal.command.started') {
    return 'Terminal command started';
  }

  if (type === 'terminal.command.finished') {
    return 'Terminal command completed';
  }

  if (typeof event.message === 'string') {
    return event.message;
  }

  return 'Activity recorded';
}


function formatTimestamp(timestamp?: string): string {
  if (!timestamp) return 'Unknown time';

  const date = new Date(timestamp);

  if (Number.isNaN(date.getTime())) return timestamp;

  return date.toLocaleString();
}

function getEventColor(type?: string): string {
  if (type?.includes('finished')) return '#16a34a';
  if (type?.includes('stderr')) return '#dc2626';
  if (type?.includes('stdout')) return '#2563eb';
  if (type?.includes('started')) return '#d97706';
  return 'var(--accent)';
}

export function FlightRecorderPanel({
  workspaceId,
  token,
  onClose,
}: Props) {
  const [events, setEvents] = useState<FlightEvent[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [lastUpdated, setLastUpdated] = useState<Date | null>(null);

  const fetchEvents = useCallback(async (signal?: AbortSignal) => {
    if (!token) {
      setError('Authentication token not found. Please log in again.');
      setLoading(false);
      return;
    }

    setLoading(true);
    setError('');

    try {
      const apiRoot = API_ROOT.endsWith('/api')
        ? API_ROOT
        : `${API_ROOT}/api`;

      const response = await fetch(
        `${apiRoot}/workspaces/${encodeURIComponent(workspaceId)}/flight-recorder?limit=100`,
        {
          method: 'GET',
          headers: {
            Authorization: `Bearer ${token}`,
            'Content-Type': 'application/json',
          },
          signal,
        }
      );

      const data = await response.json();

      if (!response.ok || !data.success) {
        throw new Error(
          data.message || `Request failed (${response.status})`
        );
      }

      setEvents(
        Array.isArray(data.events)
          ? [...data.events].sort(
              (a: FlightEvent, b: FlightEvent) =>
                new Date(b.timestamp || 0).getTime() -
                new Date(a.timestamp || 0).getTime()
            )
          : []
      );

      setLastUpdated(new Date());
    } catch (err) {
      if (err instanceof Error && err.name === 'AbortError') return;

      setError(
        err instanceof Error
          ? err.message
          : 'Unable to load recorded activity.'
      );
    } finally {
  if (!signal?.aborted) {
    await new Promise(resolve => setTimeout(resolve, 600));

    if (!signal?.aborted) {
      setLoading(false);
    }
  }
}
  }, [workspaceId, token]);

  useEffect(() => {
    const controller = new AbortController();
    void fetchEvents(controller.signal);

    return () => controller.abort();
  }, [fetchEvents]);

  return (
    <div
      className="fixed inset-y-0 right-0 z-[100] flex flex-col border-l shadow-2xl"
      style={{
        width: '420px',
        maxWidth: '95vw',
        background: 'var(--surface)',
        color: 'var(--text)',
        borderColor: 'var(--border)',
      }}
    >
      {/* Header */}
      <div
        className="flex items-center justify-between p-4 border-b shrink-0"
        style={{ borderColor: 'var(--border)' }}
      >
        <div className="flex items-center gap-3">
          <div
            className="p-2 rounded-lg"
            style={{ background: 'var(--surface-2)' }}
          >
            <Activity size={19} style={{ color: 'var(--accent)' }} />
          </div>

          <div>
            <h2 className="text-sm font-semibold">
              Session Flight Recorder
            </h2>
            <p className="text-xs" style={{ color: 'var(--muted)' }}>
              Workspace activity timeline
            </p>
          </div>
        </div>

        <button
          onClick={onClose}
          className="p-2 rounded-md hover:bg-[var(--surface-2)]"
          title="Close Flight Recorder"
        >
          <X size={18} />
        </button>
      </div>

      {/* Toolbar */}
      <div
        className="flex items-center justify-between px-4 py-3 border-b shrink-0"
        style={{ borderColor: 'var(--border)' }}
      >
        <div className="text-xs" style={{ color: 'var(--muted)' }}>
          <span className="font-semibold" style={{ color: 'var(--text)' }}>
            {events.length}
          </span>{' '}
          recorded events
        </div>

        <button
onClick={async () => {
  const startTime = Date.now();

  await fetchEvents();

  const elapsed = Date.now() - startTime;
  const remaining = Math.max(0, 600 - elapsed);

  if (remaining > 0) {
    await new Promise(resolve => setTimeout(resolve, remaining));
  }
}}
>
  <RefreshCw
    size={13}
    className={loading ? 'animate-spin' : ''}
  />
  {loading ? 'Refreshing...' : 'Refresh'}
</button>
      </div>

      {/* Last updated */}
      {lastUpdated && (
        <div
          className="px-4 py-2 text-[10px] border-b"
          style={{
            color: 'var(--muted)',
            borderColor: 'var(--border)',
          }}
        >
          Last updated: {lastUpdated.toLocaleTimeString()}
        </div>
      )}

      {/* Timeline */}
      <div className="flex-1 overflow-y-auto p-4">
        {loading && events.length === 0 ? (
          <div
            className="flex flex-col items-center justify-center py-16 gap-3"
            style={{ color: 'var(--muted)' }}
          >
            <RefreshCw size={22} className="animate-spin" />
            <p className="text-sm">Loading recorded activity...</p>
          </div>
        ) : error ? (
          <div
            className="flex flex-col items-center text-center py-12 gap-3"
            style={{ color: 'var(--muted)' }}
          >
            <AlertCircle size={28} color="#dc2626" />
            <p className="text-sm font-medium" style={{ color: 'var(--text)' }}>
              Unable to load activity
            </p>
            <p className="text-xs">{error}</p>
            <button
              onClick={() => void fetchEvents()}
              className="px-3 py-2 rounded-md text-xs"
              style={{
                background: 'var(--surface-2)',
                color: 'var(--text)',
              }}
            >
              Try again
            </button>
          </div>
        ) : events.length === 0 ? (
          <div
            className="flex flex-col items-center justify-center py-16 gap-3 text-center"
            style={{ color: 'var(--muted)' }}
          >
            <Terminal size={30} />
            <p className="text-sm font-medium" style={{ color: 'var(--text)' }}>
              No activity recorded yet
            </p>
            <p className="text-xs max-w-[240px]">
              Run a command in the workspace terminal. Its recorded events
              will appear here.
            </p>
          </div>
        ) : (
          <div className="relative">
            <div
              className="absolute left-[7px] top-2 bottom-2 w-px"
              style={{ background: 'var(--border)' }}
            />

            <div className="space-y-5">
              {events.map((event, index) => (
                <div
                  key={event.id || `${event.timestamp}-${index}`}
                  className="relative pl-7"
                >
                  <span
                    className="absolute left-0 top-1.5 w-[15px] h-[15px] rounded-full border-[3px]"
                    style={{
                      background: 'var(--surface)',
                      borderColor: getEventColor(event.type),
                    }}
                  />

                  <div
                    className="rounded-lg border p-3"
                    style={{
                      borderColor: 'var(--border)',
                      background: 'var(--surface-2)',
                    }}
                  >
                    <div className="flex items-center justify-between gap-2 mb-2">
                      <span
                        className="text-xs font-semibold"
                        style={{ color: getEventColor(event.type) }}
                      >
                        {(event.type || 'activity').replaceAll('.', ' ')}
                      </span>

                      <span
                        className="flex items-center gap-1 text-[10px] shrink-0"
                        style={{ color: 'var(--muted)' }}
                      >
                        <Clock size={10} />
                        {formatTimestamp(event.timestamp)}
                      </span>
                    </div>

                    <pre
                      className="text-xs whitespace-pre-wrap break-words font-mono"
                      style={{ color: 'var(--text)' }}
                    >
                      {getEventDescription(event)}
                    </pre>

                    <div
                      className="flex flex-wrap gap-x-3 gap-y-1 mt-2 text-[10px]"
                      style={{ color: 'var(--muted)' }}
                    >
                      {event.username && <span>By: {event.username}</span>}
                      {event.cwd && <span>Directory: {event.cwd}</span>}
                      {typeof event.exitCode === 'number' && (
                        <span>
                          Exit code: {event.exitCode}
                        </span>
                      )}
                      {event.isGlobal && <span>Global terminal</span>}
                    </div>
                  </div>
                </div>
              ))}
            </div>
          </div>
        )}
      </div>

      {/* Footer */}
      <div
        className="px-4 py-3 border-t text-[10px] shrink-0"
        style={{
          borderColor: 'var(--border)',
          color: 'var(--muted)',
        }}
      >
        Showing the latest 100 recorded events.
      </div>
    </div>
  );
}
