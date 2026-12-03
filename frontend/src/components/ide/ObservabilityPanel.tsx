
import { useCallback, useEffect, useState } from 'react';
import { Activity, AlertCircle, CheckCircle2, Clock, RefreshCw, X } from 'lucide-react';

interface FlightEvent {
  id?: string;
  type?: string;
  timestamp?: string;
  username?: string;
  command?: string;
  chunk?: string;
  message?: string;
  exitCode?: number;
  filePath?: string;
  [key: string]: unknown;
}

interface RunRecord {
  id: string;
  command: string;
  startedAt: string;
  finishedAt?: string;
  duration?: number;
  exitCode?: number;
  error?: string;
  timedOut?: boolean;
  interrupted?: boolean;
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

function formatTime(value?: string) {
  if (!value) return 'Unknown time';
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? value : date.toLocaleTimeString();
}

function formatDuration(ms?: number) {
  if (ms === undefined) return 'Running';
  if (ms < 1000) return `${ms} ms`;
  return `${(ms / 1000).toFixed(2)} s`;
}



function buildRuns(events: FlightEvent[]): RunRecord[] {
  const chronological = [...events].sort(
    (a, b) =>
      new Date(a.timestamp || 0).getTime() -
      new Date(b.timestamp || 0).getTime()
  );

  const runs: RunRecord[] = [];

  const active: Array<{
    run: RunRecord;
    family: 'terminal' | 'code';
    identity: string;
  }> = [];

  for (const event of chronological) {
    const type = event.type || '';
    const time = event.timestamp || new Date().toISOString();

    const isCode = type.startsWith('code.execution.');
    const isTerminal = type.startsWith('terminal.command.');

    const family = isCode ? 'code' : isTerminal ? 'terminal' : null;

    const identity = isCode
      ? String(event.filePath || '')
      : String(event.command || '');

    if (
      type === 'terminal.command.started' ||
      type === 'code.execution.started'
    ) {
      const run: RunRecord = {
        id: event.id || `${time}-${runs.length}`,
        command: event.command || event.filePath || 'Code execution',
        startedAt: time,
      };

      runs.push(run);
      active.push({
        run,
        family: family!,
        identity,
      });

      continue;
    }

    if (
      type === 'terminal.command.finished' ||
      type === 'code.execution.finished' ||
      type === 'code.execution.timeout' ||
      type === 'code.execution.failed'
    ) {
      let index = -1;

      for (let i = active.length - 1; i >= 0; i--) {
        const candidate = active[i];

        if (
          candidate.family === family &&
          (!identity || !candidate.identity ||
            candidate.identity === identity)
        ) {
          index = i;
          break;
        }
      }

      let run: RunRecord;

      if (index >= 0) {
        run = active[index].run;
        active.splice(index, 1);
      } else {
        run = {
          id: event.id || `${time}-${runs.length}`,
          command: event.command || event.filePath || 'Code execution',
          startedAt: time,
        };
        runs.push(run);
      }

      run.finishedAt = time;

      run.exitCode =
        typeof event.exitCode === 'number'
          ? event.exitCode
          : type === 'code.execution.failed' ||
              type === 'code.execution.timeout'
            ? -1
            : undefined;

      run.timedOut = type === 'code.execution.timeout';

      const durationMs = Number(event.durationMs);

      run.duration =
        Number.isFinite(durationMs) && durationMs >= 0
          ? durationMs
          : Math.max(
              0,
              new Date(time).getTime() -
                new Date(run.startedAt).getTime()
            );

      if (run.timedOut) {
        run.error = 'Execution timed out';
      } else if (type === 'code.execution.failed') {
        run.error =
          typeof event.error === 'string'
            ? event.error
            : 'Execution failed';
      }

      continue;
    }

    if (type === 'terminal.stderr' || type === 'terminal.stdout') {
      const candidate = [...active]
        .reverse()
        .find(item => item.family === 'terminal');

      if (candidate && type === 'terminal.stderr') {
        const chunk =
          typeof event.chunk === 'string' ? event.chunk : '';

        if (chunk.trim()) {
          candidate.run.error =
            `${candidate.run.error || ''}${chunk}`.slice(-500);
        }
      }
    }
  }

    // An unmatched start older than 60 seconds is considered interrupted.
  const now = Date.now();
  const INTERRUPTED_AFTER_MS = 60 * 1000;

  for (const item of active) {
    const age = now - new Date(item.run.startedAt).getTime();

    if (age > INTERRUPTED_AFTER_MS) {
      item.run.interrupted = true;
      item.run.error = 'Execution interrupted — completion event missing';
      item.run.finishedAt = item.run.startedAt;
    }
  }

  return runs
    .sort(
      (a, b) =>
        new Date(b.finishedAt || b.startedAt).getTime() -
        new Date(a.finishedAt || a.startedAt).getTime()
    )
    .slice(0, 30);
}



export function ObservabilityPanel({
  workspaceId,
  token,
  onClose,
}: Props) {
  const [events, setEvents] = useState<FlightEvent[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [lastUpdated, setLastUpdated] = useState<Date | null>(null); 
  const [hasLoaded, setHasLoaded] = useState(false);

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
          cache: 'no-store',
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
          data.message || data.error || `Request failed (${response.status})`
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
      setHasLoaded(true);
    } catch (err) {
      if (err instanceof Error && err.name === 'AbortError') return;

      setError(
        err instanceof Error ? err.message : 'Unable to load run metrics.'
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

  const runs = buildRuns(events);
  const completed = runs.filter(run => run.finishedAt);
  const failed = completed.filter(run => run.exitCode !== 0);
  const running = runs.filter(
  run => !run.finishedAt && !run.interrupted
);

const timedOut = runs.filter(run => run.timedOut);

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
      <div
        className="flex items-center justify-between p-4 border-b shrink-0"
        style={{ borderColor: 'var(--border)' }}
      >
        <div className="flex items-center gap-3">
          <div className="p-2 rounded-lg" style={{ background: 'var(--surface-2)' }}>
            <Activity size={19} style={{ color: 'var(--accent)' }} />
          </div>
          <div>
            <h2 className="text-sm font-semibold">In-IDE Observability</h2>
            <p className="text-xs" style={{ color: 'var(--muted)' }}>
              Execution health and run metrics
            </p>
          </div>
        </div>
        <button
          onClick={onClose}
          className="p-2 rounded-md hover:bg-[var(--surface-2)]"
          title="Close Observability"
        >
          <X size={18} />
        </button>
      </div>

      <div
        className="grid grid-cols-3 gap-2 p-4 border-b"
        style={{ borderColor: 'var(--border)' }}
      >
        <div className="rounded-lg p-3" style={{ background: 'var(--surface-2)' }}>
          <div className="text-[10px]" style={{ color: 'var(--muted)' }}>Runs</div>
          <div className="text-xl font-semibold">{hasLoaded ? runs.length : '—'}</div>
        </div>
        <div className="rounded-lg p-3" style={{ background: 'var(--surface-2)' }}>
          <div className="text-[10px]" style={{ color: 'var(--muted)' }}>Failed</div>
          <div className="text-xl font-semibold" style={{ color: failed.length ? '#dc2626' : 'var(--text)' }}>
            {hasLoaded ? failed.length : '—'}
          </div>
        </div>
        <div className="rounded-lg p-3" style={{ background: 'var(--surface-2)' }}>
          <div className="text-[10px]" style={{ color: 'var(--muted)' }}>Running</div>
          <div className="text-xl font-semibold">{hasLoaded ? running.length : '—'}</div>
        </div>
	<div className="rounded-lg p-3" style={{ background: 'var(--surface-2)' }}>
  <div className="text-[10px]" style={{ color: 'var(--muted)' }}>Timeouts</div>
  <div className="text-xl font-semibold" style={{ color: timedOut.length ? '#d97706' : 'var(--text)' }}>
    {hasLoaded ? timedOut.length : '—'}
  </div>
</div>
      </div>

      <div
        className="flex items-center justify-between px-4 py-3 border-b"
        style={{ borderColor: 'var(--border)' }}
      >
        <span className="text-xs" style={{ color: 'var(--muted)' }}>
          Recent executions
        </span>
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
          className="flex items-center gap-1.5 text-xs"
          style={{ color: 'var(--accent)' }}
        >
          <RefreshCw size={13} className={loading ? 'animate-spin' : ''} />
          {loading ? 'Refreshing' : 'Refresh'}
        </button>
      </div>

      <div className="flex-1 overflow-y-auto p-4 space-y-3">
        {error && (
          <div
            className="text-xs rounded-lg p-3 space-y-2"
            style={{ color: '#dc2626', background: 'var(--surface-2)' }}
            role="alert"
          >
            <div>{error}</div>

            {events.length > 0 && (
              <div style={{ color: 'var(--muted)' }}>
                Showing previously loaded data. This data may be outdated.
                {lastUpdated && (
                  <div>
                    Last successful update: {lastUpdated.toLocaleTimeString()}
                  </div>
                )}
              </div>
            )}

            <button
              onClick={() => void fetchEvents()}
              disabled={loading}
              className="underline font-medium"
            >
              {loading ? 'Retrying...' : 'Try again'}
            </button>
          </div>
        )}

        {!loading && !error && runs.length === 0 && (
          <div className="text-center py-10">
            <Activity size={28} className="mx-auto mb-3" style={{ color: 'var(--muted)' }} />
            <p className="text-sm font-medium">No execution data yet</p>
            <p className="text-xs mt-1" style={{ color: 'var(--muted)' }}>
              Run a program or terminal command to see metrics here.
            </p>
          </div>
        )}

        {runs.map(run => {
          const isRunning = !run.finishedAt;
          const isFailed = !isRunning && run.exitCode !== 0 && !run.timedOut;

          return (
            <div
              key={run.id}
              className="rounded-lg border p-3"
              style={{ borderColor: 'var(--border)', background: 'var(--surface-2)' }}
            >
              <div className="flex items-start justify-between gap-2">
                <div className="flex items-center gap-2 min-w-0">
                  {isRunning ? (
                    <Clock size={15} className="shrink-0" style={{ color: '#d97706' }} />
                  ) : isFailed ? (
                    <AlertCircle size={15} className="shrink-0" style={{ color: '#dc2626' }} />
                  ) : (
                    <CheckCircle2 size={15} className="shrink-0" style={{ color: '#16a34a' }} />
                  )}
                  <span className="text-xs font-medium truncate">{run.command}</span>
                </div>
                <span
                  className="text-[10px] shrink-0"
                  style={{
  color: run.interrupted
    ? '#6b7280'
    : isRunning
      ? '#d97706'
      : isFailed
        ? '#dc2626'
        : '#16a34a'
}}
                >
                  {run.interrupted
  ? 'INTERRUPTED'
  : isRunning
    ? 'RUNNING'
    : run.timedOut
      ? 'TIMEOUT'
      : isFailed
        ? 'FAILED'
        : 'SUCCESS'}
                </span>
              </div>

              <div className="flex items-center justify-between mt-2 text-[10px]" style={{ color: 'var(--muted)' }}>
                <span>{formatTime(run.startedAt)}</span>
                <span>{formatDuration(run.duration)}</span>
              </div>

              {(isFailed || run.timedOut) && (
                <div className="mt-2 text-[10px]" style={{ color: 'var(--muted)' }}>
                  Exit code: {run.exitCode ?? 'unknown'}
                </div>
              )}

              {run.error && (
                <pre className="mt-2 p-2 rounded text-[10px] whitespace-pre-wrap break-words overflow-hidden" style={{ color: '#dc2626', background: 'var(--bg)' }}>
                  {run.error}
                </pre>
              )}
            </div>
          );
        })}
      </div>
    </div>
  );
}
