import { useState, useEffect, useCallback } from 'react';
import { AuthPage } from './components/auth/AuthPage';
import { Dashboard } from './components/dashboard/Dashboard';
import { IDEShell } from './components/ide/IDEShell';
import { JoinWorkspacePage } from './components/ide/JoinWorkspacePage';
import { Spinner } from './components/ui/Spinner';
import { useAuth } from './context/AuthContext';
import type { Workspace, WorkspaceRole } from './types';

const BASE_URL = (import.meta.env.VITE_API_URL as string | undefined) ?? 'http://localhost:5000';

const getWorkspaceIdFromUrl = () => {
  const wsId = new URLSearchParams(window.location.search).get('workspace');
  return wsId ? wsId.trim() : null;
};

export function App() {
  const { user, isLoading } = useAuth();
  const [activeWorkspace, setActiveWorkspace] = useState<Workspace | null>(null);
  const [restoringWorkspace, setRestoringWorkspace] = useState<boolean>(() => Boolean(getWorkspaceIdFromUrl()));
  const [ideReloadKey, setIdeReloadKey] = useState<number>(0);
  const [joinCode, setJoinCode] = useState<string | null>(() => {
    const params = new URLSearchParams(window.location.search);
    const code = params.get('join') || params.get('code');
    if (code) {
      sessionStorage.setItem('codesync_pending_join', code);
      return code;
    }
    return sessionStorage.getItem('codesync_pending_join');
  });

  const syncUrlWorkspace = useCallback((workspaceId: string | null, replace = false) => {
    const url = new URL(window.location.href);
    if (workspaceId) {
      url.searchParams.set('workspace', workspaceId);
    } else {
      url.searchParams.delete('workspace');
    }
    const target = `${url.pathname}${url.search}`;
    if (replace) {
      window.history.replaceState({ workspaceId }, '', target);
    } else if (`${window.location.pathname}${window.location.search}` !== target) {
      window.history.pushState({ workspaceId }, '', target);
    }
  }, []);

  const fetchWorkspaceById = useCallback(async (workspaceId: string, fallbackRole?: WorkspaceRole): Promise<Workspace | null> => {
    try {
      const token = localStorage.getItem('codesync_token');
      const res = await fetch(`${BASE_URL}/api/workspaces/${encodeURIComponent(workspaceId)}`, {
        headers: token ? { Authorization: `Bearer ${token}` } : {},
      });
      if (!res.ok) return null;
      const data = await res.json();
      if (data.success && data.workspace) {
        return {
          ...data.workspace,
          myRole: (data.workspace.myRole || data.myRole || fallbackRole || 'viewer') as WorkspaceRole,
        };
      }
      return null;
    } catch {
      return null;
    }
  }, []);

  const handleOpenWorkspace = useCallback((ws: Workspace, role: WorkspaceRole) => {
    syncUrlWorkspace(ws.id);
    setActiveWorkspace({ ...ws, myRole: role });
  }, [syncUrlWorkspace]);

  const handleCloseWorkspace = useCallback(() => {
    syncUrlWorkspace(null);
    setActiveWorkspace(null);
  }, [syncUrlWorkspace]);

  const handleReloadIde = useCallback(async () => {
    if (!activeWorkspace) return;
    const latest = await fetchWorkspaceById(activeWorkspace.id, activeWorkspace.myRole);
    if (latest) {
      setActiveWorkspace(latest);
    }
    setIdeReloadKey((prev) => prev + 1);
  }, [activeWorkspace, fetchWorkspaceById]);

  // Restore active workspace when browser refreshes on /?workspace=<id>
  useEffect(() => {
    if (isLoading || !user || joinCode) return;

    const urlWsId = getWorkspaceIdFromUrl();
    if (!urlWsId) {
      setRestoringWorkspace(false);
      return;
    }
    if (activeWorkspace?.id === urlWsId) {
      setRestoringWorkspace(false);
      return;
    }

    let cancelled = false;
    setRestoringWorkspace(true);
    fetchWorkspaceById(urlWsId).then((ws) => {
      if (cancelled) return;
      if (ws) {
        setActiveWorkspace(ws);
      } else {
        syncUrlWorkspace(null, true);
        setActiveWorkspace(null);
      }
      setRestoringWorkspace(false);
    });

    return () => {
      cancelled = true;
    };
  }, [isLoading, user, joinCode, activeWorkspace?.id, fetchWorkspaceById, syncUrlWorkspace]);

  // Keep workspace state in sync with browser Back/Forward navigation
  useEffect(() => {
    const onPopState = () => {
      const urlWsId = getWorkspaceIdFromUrl();
      if (!urlWsId) {
        setActiveWorkspace(null);
        setRestoringWorkspace(false);
      } else if (user && activeWorkspace?.id !== urlWsId) {
        setRestoringWorkspace(true);
        fetchWorkspaceById(urlWsId).then((ws) => {
          if (ws) setActiveWorkspace(ws);
          else {
            syncUrlWorkspace(null, true);
            setActiveWorkspace(null);
          }
          setRestoringWorkspace(false);
        });
      }
    };
    window.addEventListener('popstate', onPopState);
    return () => window.removeEventListener('popstate', onPopState);
  }, [user, activeWorkspace?.id, fetchWorkspaceById, syncUrlWorkspace]);

  const handleJoined = async (workspaceId: string, role: string) => {
    sessionStorage.removeItem('codesync_pending_join');
    const url = new URL(window.location.href);
    url.searchParams.delete('join');
    url.searchParams.delete('code');
    url.searchParams.set('workspace', workspaceId);
    window.history.replaceState({ workspaceId }, '', `${url.pathname}${url.search}`);
    setJoinCode(null);

    const fetched = await fetchWorkspaceById(workspaceId, role as WorkspaceRole);
    const ws: Workspace = fetched || { id: workspaceId, name: `Workspace ${workspaceId}`, myRole: role as WorkspaceRole };
    setActiveWorkspace(ws);
  };

  if (isLoading || (user && !joinCode && restoringWorkspace)) return <Spinner fullScreen />;
  if (!user) return <AuthPage />;
  
  if (joinCode) {
    return <JoinWorkspacePage inviteCode={joinCode} onJoined={handleJoined} />;
  }

  if (activeWorkspace) {
    return (
      <IDEShell
        key={`${activeWorkspace.id}:${ideReloadKey}`}
        workspace={activeWorkspace}
        myRole={activeWorkspace.myRole || 'owner'}
        onBack={handleCloseWorkspace}
        onReloadIde={handleReloadIde}
      />
    );
  }
  
  return <Dashboard onOpen={handleOpenWorkspace} />;
}

export default App;
