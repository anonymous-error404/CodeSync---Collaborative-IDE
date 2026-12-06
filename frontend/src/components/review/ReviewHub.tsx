import { useState, useEffect, useMemo, useRef } from 'react';
import {
  Globe,
  Server,
  Smartphone,
  Monitor,
  Database,
  Terminal,
  Cpu,
  Layers,
  Network,
  Plus,
  MapPin,
  FileText,
  Split,
  ShieldCheck,
  Users,
  GitPullRequest,
  X,
  Maximize2,
  Menu,
} from 'lucide-react';
import type {
  PreviewEnvironment,
  PreviewAnnotation,
  ReviewMemo,
  PreviewEnvironmentType,
  AnnotationType,
  WorkspaceRole,
  CodeReview,
} from '../../types';
import { reviewApi } from '../../services/reviewApi';
import { ProfessionalPanel } from '../ide/ProfessionalPanel';
import { TechnicalAnnotationPanel } from './TechnicalAnnotationPanel';
import { ReviewMemoModal } from './ReviewMemoModal';
import { EnvironmentComparisonModal } from './EnvironmentComparisonModal';
import { AutomatedTestReportModal } from './AutomatedTestReportModal';

// Dedicated universal review surfaces
import { WebPreviewSurface } from './surfaces/WebPreviewSurface';
import { BackendPreviewSurface } from './surfaces/BackendPreviewSurface';
import { MobilePreviewSurface } from './surfaces/MobilePreviewSurface';
import { DesktopPreviewSurface } from './surfaces/DesktopPreviewSurface';
import { DatabasePreviewSurface } from './surfaces/DatabasePreviewSurface';
import { CliPreviewSurface } from './surfaces/CliPreviewSurface';
import { AIMLPreviewSurface } from './surfaces/AIMLPreviewSurface';
import { DistributedPreviewSurface } from './surfaces/DistributedPreviewSurface';
import { InfrastructurePreviewSurface } from './surfaces/InfrastructurePreviewSurface';

export interface ReviewHubCollaborator {
  id?: string | number;
  username: string;
  color?: string;
  role?: string;
}

interface Props {
  workspaceId: string;
  previewPort: number | null;
  onPortChange?: (port: number) => void;
  onOpenInIDE?: (filePath: string) => void;
  onLaunchDevServer?: () => void;
  openReviewsCount?: number;
  currentUsername?: string;
  currentUserRole?: string;
  collaborators?: ReviewHubCollaborator[];
  initialSection?: 'visual' | 'technical' | 'code_reviews';
  myRole?: WorkspaceRole;
  currentUserId?: number;
  token?: string | null;
  activeFilePath?: string | null;
  onReviewCreated?: (review: CodeReview) => void;
  onReviewUpdated?: (review: CodeReview) => void;
}

export function ReviewHub({
  workspaceId,
  previewPort,
  onPortChange,
  onOpenInIDE,
  onLaunchDevServer,
  openReviewsCount,
  currentUsername,
  currentUserRole,
  collaborators = [],
  initialSection = 'visual',
  myRole,
  currentUserId = 0,
  token = null,
  activeFilePath,
  onReviewCreated,
  onReviewUpdated,
}: Props) {
  const [previews, setPreviews] = useState<PreviewEnvironment[]>([]);
  const [activePreview, setActivePreview] = useState<PreviewEnvironment | null>(null);
  const [annotations, setAnnotations] = useState<PreviewAnnotation[]>([]);
  const [memo, setMemo] = useState<ReviewMemo | null>(null);
  const [loading, setLoading] = useState(true);

  // Interaction State
  const [pinModeActive, setPinModeActive] = useState(false);
  const [viewportMode, setViewportMode] = useState<'desktop' | 'tablet' | 'mobile'>('desktop');
  const [activeSurfaceTab, setActiveSurfaceTab] = useState<'visual' | 'technical' | 'code_reviews'>(initialSection);
  const [isSurfaceMenuOpen, setIsSurfaceMenuOpen] = useState(false);
  const surfaceMenuRef = useRef<HTMLDivElement | null>(null);
  const surfaceAreaRef = useRef<HTMLDivElement | null>(null);
  const [pinContextMenu, setPinContextMenu] = useState<{ x: number; y: number } | null>(null);
  const [pendingDropCoords, setPendingDropCoords] = useState<{ x: number; y: number; nonce: number } | null>(null);

  const supportsVisualPins =
    activeSurfaceTab === 'visual' &&
    (!activePreview?.type || activePreview.type === 'web' || activePreview.type === 'mobile' || activePreview.type === 'desktop');

  const isPreviewUiVisible = () =>
    supportsVisualPins && Boolean(surfaceAreaRef.current?.querySelector('iframe'));

  useEffect(() => {
    setActiveSurfaceTab(initialSection);
  }, [initialSection]);

  useEffect(() => {
    const handleOutsideClick = (e: MouseEvent) => {
      if (surfaceMenuRef.current && !surfaceMenuRef.current.contains(e.target as Node)) {
        setIsSurfaceMenuOpen(false);
      }
      setPinContextMenu(null);
    };
    if (isSurfaceMenuOpen || pinContextMenu) {
      document.addEventListener('mousedown', handleOutsideClick);
    }
    return () => {
      document.removeEventListener('mousedown', handleOutsideClick);
    };
  }, [isSurfaceMenuOpen, pinContextMenu]);

  // Listen for right-click events forwarded from proxied preview iframes
  useEffect(() => {
    const handleMessage = (e: MessageEvent) => {
      if (e.data?.type !== 'codesync-preview-contextmenu' || !isPreviewUiVisible()) return;
      const iframe = surfaceAreaRef.current?.querySelector('iframe');
      if (!iframe) return;
      const rect = iframe.getBoundingClientRect();
      setPinContextMenu({
        x: rect.left + (Number(e.data.clientX) || 0),
        y: rect.top + (Number(e.data.clientY) || 0),
      });
    };
    window.addEventListener('message', handleMessage);
    return () => window.removeEventListener('message', handleMessage);
  }, [supportsVisualPins]);

  const handleSurfaceContextMenu = (e: React.MouseEvent<HTMLDivElement>) => {
    if (!isPreviewUiVisible()) return;
    e.preventDefault();
    setPinContextMenu({ x: e.clientX, y: e.clientY });
  };

  const handleTriggerContextPinDrop = () => {
    if (!pinContextMenu) return;
    const pinCanvas =
      (surfaceAreaRef.current?.querySelector('[data-pin-canvas="true"]') as HTMLElement | null) ||
      surfaceAreaRef.current;

    if (pinCanvas) {
      const rect = pinCanvas.getBoundingClientRect();
      const x = Math.max(2, Math.min(98, Math.round(((pinContextMenu.x - rect.left) / Math.max(1, rect.width)) * 100)));
      const y = Math.max(2, Math.min(98, Math.round(((pinContextMenu.y - rect.top) / Math.max(1, rect.height)) * 100)));
      setPendingDropCoords({ x, y, nonce: Date.now() });
    } else {
      setPinModeActive(true);
    }
    setPinContextMenu(null);
  };
  const [syncNavEnabled, setSyncNavEnabled] = useState(true);

  // Inspector Drawer (Flaw 1 resolved: Non-blocking side panel)
  const [inspectorMode, setInspectorMode] = useState<'tests' | 'compare' | 'memo' | null>(null);
  const [isModalView, setIsModalView] = useState(false);

  // Modals
  const [showNewPreviewModal, setShowNewPreviewModal] = useState(false);

  // New Preview Form State
  const [newPreviewType, setNewPreviewType] = useState<PreviewEnvironmentType>('web');
  const [newPreviewName, setNewPreviewName] = useState('');

  // Active production presence: authenticated user + real online peers
  const activeReviewers = useMemo(() => {
    const list = [
      {
        id: 'me',
        name: currentUsername || 'You',
        role: currentUserRole || 'Developer',
        color: '#e8420c',
      },
    ];

    if (collaborators && collaborators.length > 0) {
      collaborators.forEach((c, idx) => {
        if (c.username && c.username !== currentUsername && !list.some(l => l.name === c.username)) {
          list.push({
            id: String(c.id || idx),
            name: c.username,
            role: c.role || 'Reviewer',
            color: c.color || '#3b82f6',
          });
        }
      });
    }

    return list;
  }, [currentUsername, currentUserRole, collaborators]);

  useEffect(() => {
    loadPreviews();
  }, [workspaceId]);

  useEffect(() => {
    if (activePreview) {
      loadPreviewDetails(activePreview.id);
    }
  }, [activePreview?.id]);

  const loadPreviews = async () => {
    setLoading(true);
    try {
      const list = await reviewApi.getPreviews(workspaceId);
      setPreviews(list);
      if (list.length > 0) {
        setActivePreview(list[0]);
      } else {
        // Auto-provision initial web preview if none exists
        const initial = await reviewApi.createPreview(workspaceId, {
          name: 'Primary Web Application Preview',
          type: 'web',
          port: previewPort || 5173,
        });
        setPreviews([initial]);
        setActivePreview(initial);
      }
    } catch (err) {
      console.error('Failed to load previews:', err);
    } finally {
      setLoading(false);
    }
  };

  const loadPreviewDetails = async (previewId: string) => {
    try {
      const [annList, memoData] = await Promise.all([
        reviewApi.getAnnotations(previewId),
        reviewApi.getMemo(previewId),
      ]);
      setAnnotations(annList);
      setMemo(memoData);
    } catch (err) {
      console.error('Failed to load preview details:', err);
    }
  };

  const handleCreatePreview = async (e: React.FormEvent) => {
    e.preventDefault();
    try {
      const created = await reviewApi.createPreview(workspaceId, {
        name: newPreviewName.trim() || `${newPreviewType.toUpperCase()} Preview`,
        type: newPreviewType,
        port: previewPort || 5173,
      });
      setPreviews([created, ...previews]);
      setActivePreview(created);
      setShowNewPreviewModal(false);
      setNewPreviewName('');
    } catch (err: any) {
      alert(`Provisioning error: ${err.message}`);
    }
  };

  const handleAddPin = async (
    coords: { x: number; y: number },
    payload: { title: string; comment: string; type: AnnotationType; priority: string; severity: string }
  ) => {
    if (!activePreview) return;
    try {
      const annotation = await reviewApi.createAnnotation(activePreview.id, {
        surface: activePreview.type === 'web' || activePreview.type === 'mobile' ? 'web' : 'desktop',
        title: payload.title,
        comment: payload.comment,
        type: payload.type,
        priority: payload.priority as any,
        severity: payload.severity as any,
        coordinates: {
          x: coords.x,
          y: coords.y,
        },
      });
      setAnnotations([...annotations, annotation]);
      setPinModeActive(false);
    } catch (err: any) {
      alert(`Failed to add pin: ${err.message}`);
    }
  };

  const handleUpdateAnnotation = async (id: string, payload: Partial<PreviewAnnotation>) => {
    try {
      const updated = await reviewApi.updateAnnotation(id, payload);
      setAnnotations(annotations.map((a) => (a.id === id ? updated : a)));
    } catch (err: any) {
      alert(`Update failed: ${err.message}`);
    }
  };

  const handleAddReply = async (annotationId: string, comment: string) => {
    try {
      const res = await reviewApi.addReply(annotationId, comment);
      setAnnotations(annotations.map((a) => (a.id === annotationId ? res.annotation : a)));
    } catch (err: any) {
      alert(`Reply error: ${err.message}`);
    }
  };

  const handleAddTechnicalAnnotation = async (payload: Partial<PreviewAnnotation>) => {
    if (!activePreview) return;
    try {
      const annotation = await reviewApi.createAnnotation(activePreview.id, payload);
      setAnnotations([...annotations, annotation]);
    } catch (err: any) {
      alert(`Failed to attach technical finding: ${err.message}`);
    }
  };

  const handleUpdateMemo = async (payload: Partial<ReviewMemo>) => {
    if (!activePreview) return;
    try {
      const updated = await reviewApi.updateMemo(activePreview.id, payload);
      setMemo(updated);
    } catch (err: any) {
      alert(`Memo update error: ${err.message}`);
    }
  };

  const getTypeIcon = (type: PreviewEnvironmentType) => {
    switch (type) {
      case 'web':
        return Globe;
      case 'backend':
        return Server;
      case 'mobile':
        return Smartphone;
      case 'desktop':
        return Monitor;
      case 'database':
        return Database;
      case 'cli':
        return Terminal;
      case 'ml':
        return Cpu;
      case 'distributed':
        return Network;
      case 'infrastructure':
        return Layers;
      default:
        return Layers;
    }
  };

  const BASE_URL = (import.meta.env.VITE_API_URL as string | undefined) ?? 'http://localhost:5000';
  const previewProxyUrl = `${BASE_URL}/api/preview/${workspaceId}/${previewPort ? `?_port=${previewPort}` : ''}`;

  return (
    <div
      className="flex flex-col h-full w-full overflow-hidden"
      style={{ background: 'var(--bg)', color: 'var(--text)' }}
    >
      {/* Top Environment Bar */}
      <div
        className="flex items-center justify-between px-4 py-2 border-b shrink-0 transition-colors"
        style={{ background: 'var(--surface)', borderColor: 'var(--border)' }}
      >
        <div className="flex items-center gap-2 overflow-x-auto">
          <span className="text-xs font-bold uppercase tracking-wider mr-1" style={{ color: 'var(--muted)' }}>
            Previews:
          </span>

          {previews.map((prev) => {
            const Icon = getTypeIcon(prev.type);
            const isActive = prev.id === activePreview?.id;
            return (
              <button
                key={prev.id}
                onClick={() => setActivePreview(prev)}
                className="flex items-center gap-1.5 px-3 py-1.5 rounded-xl text-xs font-semibold transition-all cursor-pointer border"
                style={{
                  background: isActive ? 'var(--accent)' : 'var(--surface-2)',
                  borderColor: isActive ? 'var(--accent)' : 'var(--border)',
                  color: isActive ? 'var(--accent-fg)' : 'var(--text)',
                  boxShadow: isActive ? 'var(--shadow-sm)' : 'none',
                }}
              >
                <Icon size={14} />
                <span>{prev.name}</span>
              </button>
            );
          })}

          <button
            onClick={() => setShowNewPreviewModal(true)}
            className="flex items-center gap-1 px-2.5 py-1.5 rounded-xl text-xs font-semibold transition-all cursor-pointer border border-dashed"
            style={{
              background: 'transparent',
              borderColor: 'var(--border)',
              color: 'var(--muted)',
            }}
          >
            <Plus size={14} />
            <span>New Environment</span>
          </button>
        </div>

        {/* Global Review Actions & Presence */}
        <div className="flex items-center gap-2.5">
          {/* Active Reviewers Presence Avatars */}
          <div
            className="flex items-center -space-x-1.5 px-2 py-1 rounded-xl border"
            style={{ background: 'var(--surface-2)', borderColor: 'var(--border)' }}
          >
            {activeReviewers.map((rev) => (
              <div
                key={rev.id}
                title={`${rev.name} (${rev.role}) - Online`}
                className="w-5 h-5 rounded-full ring-2 flex items-center justify-center text-[10px] font-bold text-white uppercase select-none relative"
                style={{
                  backgroundColor: rev.color,
                  borderColor: 'var(--surface-2)',
                }}
              >
                {rev.name[0]}
                <span className="absolute bottom-0 right-0 w-1.5 h-1.5 rounded-full bg-emerald-400 ring-1 ring-white" />
              </div>
            ))}
          </div>

          {/* Synchronized Navigation Toggle */}
          <button
            onClick={() => setSyncNavEnabled(!syncNavEnabled)}
            className="flex items-center gap-1.5 px-2.5 py-1.5 rounded-xl text-xs font-semibold transition-all cursor-pointer border"
            style={{
              background: syncNavEnabled ? 'var(--accent-subtle)' : 'var(--surface-2)',
              borderColor: syncNavEnabled ? 'var(--accent-border)' : 'var(--border)',
              color: syncNavEnabled ? 'var(--accent)' : 'var(--muted)',
            }}
            title="When active, all reviewers navigate the application in synchronized lockstep"
          >
            <Users size={13} />
            <span>Sync Nav {syncNavEnabled ? 'ON' : 'OFF'}</span>
          </button>

          {/* Compare Revisions */}
          <button
            onClick={() => {
              setInspectorMode(m => m === 'compare' ? null : 'compare');
              setIsModalView(false);
            }}
            className={`flex items-center gap-1.5 px-3 py-1.5 rounded-xl text-xs font-semibold border transition-all cursor-pointer ${
              inspectorMode === 'compare' ? 'btn-physical-primary' : ''
            }`}
            style={{
              background: inspectorMode === 'compare' ? undefined : 'var(--surface-2)',
              borderColor: 'var(--border)',
              color: inspectorMode === 'compare' ? '#fff' : 'var(--text)',
            }}
          >
            <Split size={14} />
            <span>Compare</span>
          </button>

          {/* Testing Suite & Contract Runner */}
          <button
            onClick={() => {
              setInspectorMode(m => m === 'tests' ? null : 'tests');
              setIsModalView(false);
            }}
            className={`flex items-center gap-1.5 px-3 py-1.5 rounded-xl text-xs font-semibold border transition-all cursor-pointer ${
              inspectorMode === 'tests' ? 'btn-physical-primary' : ''
            }`}
            style={{
              background: inspectorMode === 'tests' ? undefined : 'var(--surface-2)',
              borderColor: 'var(--border)',
              color: inspectorMode === 'tests' ? '#fff' : 'var(--text)',
            }}
          >
            <ShieldCheck size={14} />
            <span>Test Suite</span>
          </button>

          {/* Structured Review Memo */}
          <button
            onClick={() => {
              setInspectorMode(m => m === 'memo' ? null : 'memo');
              setIsModalView(false);
            }}
            className={`flex items-center gap-1.5 px-3.5 py-1.5 rounded-xl text-xs font-bold shadow transition-all cursor-pointer ${
              inspectorMode === 'memo' ? 'btn-physical-primary ring-2 ring-[var(--accent)]' : ''
            }`}
            style={{
              background: inspectorMode === 'memo' ? undefined : 'var(--accent)',
              color: 'var(--accent-fg)',
            }}
          >
            <FileText size={14} />
            <span>Review Memo</span>
            {memo && (
              <span className="w-2 h-2 rounded-full bg-emerald-400 animate-pulse ml-0.5" />
            )}
          </button>
        </div>
      </div>

      {/* Main Review Surface Area with Non-blocking Split Inspector Pane (Flaw 1 resolved) */}
      <div className="flex-1 relative overflow-hidden flex flex-row w-full h-full" style={{ background: 'var(--bg)' }}>
        {/* Left: Active Review Surface */}
        <div
          ref={surfaceAreaRef}
          onContextMenu={handleSurfaceContextMenu}
          className="flex-1 relative overflow-hidden flex flex-col min-w-0 h-full"
        >
          {activeSurfaceTab === 'code_reviews' ? (
            <ProfessionalPanel
              workspaceId={workspaceId}
              myRole={myRole || ((currentUserRole as WorkspaceRole) || 'developer')}
              currentUserId={currentUserId}
              token={token}
              activeFilePath={activeFilePath}
              onOpenFile={(filePath) => onOpenInIDE?.(filePath)}
              onClose={() => setActiveSurfaceTab('visual')}
              onReviewCreated={onReviewCreated}
              onReviewUpdated={onReviewUpdated}
              embedded={true}
              selectedTab="reviews"
            />
          ) : loading && previews.length === 0 ? (
            <div className="flex items-center justify-center h-full text-xs" style={{ color: 'var(--muted)' }}>
              Provisioning isolated review environment...
            </div>
          ) : activeSurfaceTab === 'technical' ? (
            <TechnicalAnnotationPanel
              annotations={annotations}
              previewType={activePreview?.type || 'backend'}
              onAddAnnotation={handleAddTechnicalAnnotation}
              onUpdateAnnotation={handleUpdateAnnotation}
              onAddReply={handleAddReply}
            />
          ) : (
            (() => {
              switch (activePreview?.type) {
                case 'web':
                  return (
                    <WebPreviewSurface
                      previewUrl={previewProxyUrl}
                      previewPort={previewPort}
                      onPortChange={onPortChange}
                      onLaunchDevServer={onLaunchDevServer}
                      viewportMode={viewportMode}
                      onViewportModeChange={setViewportMode}
                      pinModeActive={pinModeActive}
                      annotations={annotations}
                      onAddPin={handleAddPin}
                      onUpdateAnnotation={handleUpdateAnnotation}
                      onAddReply={handleAddReply}
                      pendingDropCoords={pendingDropCoords}
                    />
                  );
                case 'backend':
                  return (
                    <BackendPreviewSurface
                      annotations={annotations}
                      onAddTechnicalAnnotation={handleAddTechnicalAnnotation}
                      onAddReply={handleAddReply}
                    />
                  );
                case 'mobile':
                  return (
                    <MobilePreviewSurface
                      previewUrl={previewProxyUrl}
                      pinModeActive={pinModeActive}
                      annotations={annotations}
                      onAddPin={handleAddPin}
                      onUpdateAnnotation={handleUpdateAnnotation}
                      onAddReply={handleAddReply}
                      pendingDropCoords={pendingDropCoords}
                    />
                  );
                case 'desktop':
                  return (
                    <DesktopPreviewSurface
                      previewUrl={previewProxyUrl}
                      pinModeActive={pinModeActive}
                      annotations={annotations}
                      onAddPin={handleAddPin}
                      onUpdateAnnotation={handleUpdateAnnotation}
                      onAddReply={handleAddReply}
                      pendingDropCoords={pendingDropCoords}
                    />
                  );
                case 'database':
                  return (
                    <DatabasePreviewSurface
                      annotations={annotations}
                      onAddTechnicalAnnotation={handleAddTechnicalAnnotation}
                    />
                  );
                case 'cli':
                  return (
                    <CliPreviewSurface
                      annotations={annotations}
                      onAddTechnicalAnnotation={handleAddTechnicalAnnotation}
                    />
                  );
                case 'ml':
                  return (
                    <AIMLPreviewSurface
                      annotations={annotations}
                      onAddTechnicalAnnotation={handleAddTechnicalAnnotation}
                    />
                  );
                case 'distributed':
                  return (
                    <DistributedPreviewSurface
                      annotations={annotations}
                      onAddTechnicalAnnotation={handleAddTechnicalAnnotation}
                    />
                  );
                case 'infrastructure':
                  return (
                    <InfrastructurePreviewSurface
                      annotations={annotations}
                      onAddTechnicalAnnotation={handleAddTechnicalAnnotation}
                    />
                  );
                default:
                  return (
                    <WebPreviewSurface
                      previewUrl={previewProxyUrl}
                      previewPort={previewPort}
                      onPortChange={onPortChange}
                      onLaunchDevServer={onLaunchDevServer}
                      viewportMode={viewportMode}
                      onViewportModeChange={setViewportMode}
                      pinModeActive={pinModeActive}
                      annotations={annotations}
                      onAddPin={handleAddPin}
                      onUpdateAnnotation={handleUpdateAnnotation}
                      onAddReply={handleAddReply}
                      pendingDropCoords={pendingDropCoords}
                    />
                  );
              }
            })()
          )}

          {/* Right-Click Context Menu for Dropping Figma Pins */}
          {pinContextMenu && (
            <div
              onMouseDown={(e) => e.stopPropagation()}
              className="fixed z-50 min-w-[175px] rounded-xl border p-1 shadow-2xl animate-fade-in"
              style={{
                top: Math.min(pinContextMenu.y, window.innerHeight - 60),
                left: Math.min(pinContextMenu.x, window.innerWidth - 190),
                background: 'var(--surface)',
                borderColor: 'var(--border)',
                boxShadow: 'var(--shadow-lg)',
              }}
            >
              <button
                type="button"
                onClick={handleTriggerContextPinDrop}
                className="flex items-center gap-2 w-full px-3 py-2 rounded-lg text-xs font-semibold hover:bg-[var(--accent-subtle)] transition-colors cursor-pointer text-left"
                style={{ color: 'var(--text)' }}
              >
                <MapPin size={14} style={{ color: 'var(--accent)' }} />
                <span>Drop Figma Pin</span>
              </button>
            </div>
          )}
        </div>

        {/* Right: Non-blocking Review Inspector Pane */}
        {inspectorMode && !isModalView && (
          <div
            className="w-[480px] xl:w-[540px] h-full border-l flex flex-col shrink-0 animate-fadeIn z-30"
            style={{ background: 'var(--surface)', borderColor: 'var(--border)' }}
          >
            <div
              className="flex items-center justify-between px-4 py-2 border-b shrink-0"
              style={{ background: 'var(--surface-2)', borderColor: 'var(--border)' }}
            >
              <div className="flex items-center gap-2 text-xs font-bold" style={{ color: 'var(--text)' }}>
                {inspectorMode === 'tests' && <><ShieldCheck size={14} style={{ color: 'var(--accent)' }} /><span>Test Suite</span></>}
                {inspectorMode === 'compare' && <><Split size={14} style={{ color: 'var(--accent)' }} /><span>Compare Revisions</span></>}
                {inspectorMode === 'memo' && <><FileText size={14} style={{ color: 'var(--accent)' }} /><span>Review Memo</span></>}
              </div>

              <div className="flex items-center gap-1">
                <button
                  onClick={() => setIsModalView(true)}
                  className="p-1 rounded-lg btn-physical-surface cursor-pointer text-[var(--muted)]"
                  title="Expand to Fullscreen Modal"
                >
                  <Maximize2 size={13} />
                </button>
                <button
                  onClick={() => setInspectorMode(null)}
                  className="p-1 rounded-lg btn-physical-surface cursor-pointer text-[var(--muted)]"
                  title="Close Inspector"
                >
                  <X size={14} />
                </button>
              </div>
            </div>

            <div className="flex-1 overflow-hidden flex flex-col">
              {inspectorMode === 'tests' && activePreview && (
                <AutomatedTestReportModal
                  previewId={activePreview.id}
                  isEmbedded={true}
                  onOpenInIDE={onOpenInIDE}
                />
              )}
              {inspectorMode === 'compare' && (
                <div className="flex-1 overflow-y-auto">
                  <EnvironmentComparisonModal
                    workspaceId={workspaceId}
                    onClose={() => setInspectorMode(null)}
                  />
                </div>
              )}
              {inspectorMode === 'memo' && (
                <div className="flex-1 overflow-y-auto">
                  <ReviewMemoModal
                    memo={memo}
                    annotations={annotations}
                    onClose={() => setInspectorMode(null)}
                    onUpdateMemo={handleUpdateMemo}
                  />
                </div>
              )}
            </div>
          </div>
        )}

        {/* Bottom-Right Floating Surface Switcher Menu */}
        <div ref={surfaceMenuRef} className="absolute bottom-4 right-4 z-40 flex flex-col items-end gap-2">
          {isSurfaceMenuOpen && (
            <div
              className="w-60 rounded-xl border p-1.5 shadow-2xl animate-fade-in flex flex-col gap-1"
              style={{
                background: 'var(--surface)',
                borderColor: 'var(--border)',
                boxShadow: 'var(--shadow-lg)',
              }}
            >
              <div className="px-2.5 py-1 text-[10px] font-bold uppercase tracking-wider" style={{ color: 'var(--muted)' }}>
                Review View
              </div>

              <button
                onClick={() => {
                  setActiveSurfaceTab('visual');
                  setIsSurfaceMenuOpen(false);
                }}
                className="flex items-center justify-between w-full px-2.5 py-2 rounded-lg text-xs font-semibold transition-colors cursor-pointer text-left"
                style={{
                  background: activeSurfaceTab === 'visual' ? 'var(--accent-subtle)' : 'transparent',
                  color: activeSurfaceTab === 'visual' ? 'var(--accent)' : 'var(--text)',
                }}
              >
                <span className="flex items-center gap-2">
                  <Globe size={14} />
                  <span>Interactive {activePreview?.type?.toUpperCase() || 'UI'} Surface</span>
                </span>
              </button>

              <button
                onClick={() => {
                  setActiveSurfaceTab('technical');
                  setIsSurfaceMenuOpen(false);
                }}
                className="flex items-center justify-between w-full px-2.5 py-2 rounded-lg text-xs font-semibold transition-colors cursor-pointer text-left"
                style={{
                  background: activeSurfaceTab === 'technical' ? 'var(--accent-subtle)' : 'transparent',
                  color: activeSurfaceTab === 'technical' ? 'var(--accent)' : 'var(--text)',
                }}
              >
                <span className="flex items-center gap-2">
                  <Server size={14} />
                  <span>Technical Findings</span>
                </span>
                <span
                  className="px-1.5 py-0.2 rounded-full text-[10px] font-mono text-white"
                  style={{ background: 'var(--accent)' }}
                >
                  {annotations.length}
                </span>
              </button>

              <button
                onClick={() => {
                  setActiveSurfaceTab('code_reviews');
                  setIsSurfaceMenuOpen(false);
                }}
                className="flex items-center justify-between w-full px-2.5 py-2 rounded-lg text-xs font-semibold transition-colors cursor-pointer text-left"
                style={{
                  background: activeSurfaceTab === 'code_reviews' ? 'var(--accent-subtle)' : 'transparent',
                  color: activeSurfaceTab === 'code_reviews' ? 'var(--accent)' : 'var(--text)',
                }}
              >
                <span className="flex items-center gap-2">
                  <GitPullRequest size={14} className="text-purple-400" />
                  <span>Code Reviews</span>
                </span>
                {(openReviewsCount ?? 0) > 0 && (
                  <span className="px-1.5 py-0.2 rounded-full text-[10px] font-bold bg-amber-500 text-black font-mono">
                    {openReviewsCount}
                  </span>
                )}
              </button>
            </div>
          )}

          <button
            onClick={() => setIsSurfaceMenuOpen((v) => !v)}
            className="relative flex items-center justify-center w-10 h-10 rounded-full shadow-lg border transition-all cursor-pointer btn-physical-primary"
            title="Switch Review View (Interactive Surface, Technical Findings, Code Reviews)"
          >
            {isSurfaceMenuOpen ? <X size={16} /> : <Menu size={16} />}
            {(openReviewsCount ?? 0) > 0 && !isSurfaceMenuOpen && (
              <span className="absolute -top-1 -right-1 w-4 h-4 rounded-full bg-amber-500 text-black text-[9px] font-bold flex items-center justify-center font-mono">
                {openReviewsCount}
              </span>
            )}
          </button>
        </div>
      </div>

      {/* Fullscreen Modals when explicitly requested via expand */}
      {isModalView && (
        <>
          {inspectorMode === 'tests' && activePreview && (
            <AutomatedTestReportModal
              previewId={activePreview.id}
              onClose={() => { setInspectorMode(null); setIsModalView(false); }}
              onOpenInIDE={onOpenInIDE}
            />
          )}
          {inspectorMode === 'compare' && (
            <EnvironmentComparisonModal
              workspaceId={workspaceId}
              onClose={() => { setInspectorMode(null); setIsModalView(false); }}
            />
          )}
          {inspectorMode === 'memo' && (
            <ReviewMemoModal
              memo={memo}
              annotations={annotations}
              onClose={() => { setInspectorMode(null); setIsModalView(false); }}
              onUpdateMemo={handleUpdateMemo}
            />
          )}
        </>
      )}

      {/* New Preview Provision Modal (Styled after Web Preview schematic & skeuo system) */}
      {showNewPreviewModal && (
        <div className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-black/60 backdrop-blur-sm animate-fadeIn">
          <div
            className="w-full max-w-lg p-6 rounded-2xl border shadow-2xl skeuo-card select-text"
            style={{
              background: 'var(--surface)',
              borderColor: 'var(--border)',
              color: 'var(--text)',
            }}
          >
            <div
              className="w-12 h-12 rounded-xl flex items-center justify-center mb-3 border shrink-0"
              style={{ background: 'var(--accent-subtle)', borderColor: 'var(--accent-border)', color: 'var(--accent)' }}
            >
              <Globe size={22} />
            </div>

            <h3 className="text-base font-extrabold text-[var(--text)] mb-1 tracking-tight">
              Provision Preview Environment
            </h3>
            <p className="text-xs text-[var(--muted)] leading-relaxed mb-4">
              Spin up an isolated, reviewable environment representing workspace revision <code className="text-xs font-mono font-semibold" style={{ color: 'var(--accent)' }}>{activePreview?.revisionId || 'HEAD'}</code>.
            </p>

            <form onSubmit={handleCreatePreview} className="space-y-4">
              <div className="p-3.5 rounded-xl border skeuo-card" style={{ background: 'var(--surface-2)', borderColor: 'var(--border)' }}>
                <label className="block text-[11px] font-bold text-[var(--text)] mb-1">
                  Environment Identifier / Name
                </label>
                <input
                  type="text"
                  required
                  placeholder="e.g. Staging QA Preview"
                  value={newPreviewName}
                  onChange={(e) => setNewPreviewName(e.target.value)}
                  className="w-full px-3 py-2 text-xs rounded-lg border outline-none font-mono"
                  style={{
                    background: 'var(--surface)',
                    borderColor: 'var(--border)',
                    color: 'var(--text)',
                  }}
                />
              </div>

              <div>
                <label className="block text-xs font-bold mb-2" style={{ color: 'var(--text)' }}>
                  Target Runtime Architecture
                </label>
                <div className="grid grid-cols-3 gap-2">
                  {[
                    { id: 'web', label: 'Web App', icon: Globe },
                    { id: 'backend', label: 'Backend API', icon: Server },
                    { id: 'mobile', label: 'Mobile Device', icon: Smartphone },
                    { id: 'desktop', label: 'Desktop Remote', icon: Monitor },
                    { id: 'database', label: 'Database Sandbox', icon: Database },
                    { id: 'cli', label: 'CLI & Terminal', icon: Terminal },
                    { id: 'ml', label: 'AI/ML Model', icon: Cpu },
                    { id: 'distributed', label: 'Distributed Mesh', icon: Network },
                    { id: 'infrastructure', label: 'Infra (IaC)', icon: Layers },
                  ].map((cat) => {
                    const CatIcon = cat.icon;
                    const isSelected = newPreviewType === cat.id;
                    return (
                      <button
                        key={cat.id}
                        type="button"
                        onClick={() => setNewPreviewType(cat.id as PreviewEnvironmentType)}
                        className={`p-2.5 rounded-xl border text-left flex flex-col justify-between transition-all cursor-pointer ${
                          isSelected ? 'btn-physical-primary' : 'btn-physical-surface'
                        }`}
                        style={{
                          background: isSelected ? 'var(--accent-subtle)' : 'var(--surface-2)',
                          borderColor: isSelected ? 'var(--accent)' : 'var(--border)',
                          color: isSelected ? 'var(--accent)' : 'var(--muted)',
                        }}
                      >
                        <CatIcon size={16} style={{ color: isSelected ? 'var(--accent)' : 'var(--muted)' }} />
                        <span className="text-[11px] font-bold mt-2">{cat.label}</span>
                      </button>
                    );
                  })}
                </div>
              </div>

              <div className="flex justify-end gap-2.5 pt-3 border-t" style={{ borderColor: 'var(--border)' }}>
                <button
                  type="button"
                  onClick={() => setShowNewPreviewModal(false)}
                  className="btn-physical-surface text-xs px-4 py-2"
                >
                  Cancel
                </button>
                <button
                  type="submit"
                  className="btn-physical-primary text-xs px-4 py-2"
                >
                  Provision Environment
                </button>
              </div>
            </form>
          </div>
        </div>
      )}
    </div>
  );
}
