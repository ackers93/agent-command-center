import { StrictMode, useCallback, useEffect, useId, useRef, useState } from 'react';
import type { FormEvent, KeyboardEvent, ReactNode } from 'react';
import { createRoot } from 'react-dom/client';
import {
  Activity, Archive, ArchiveRestore, Copy, ArrowDownRight, ArrowRight, ArrowUp, Check, ChevronDown, ChevronRight, Clock,
  Code2, FolderGit2, FolderOpen, GitBranch, GitPullRequest, House, Inbox, ListTodo, LoaderCircle, MessageSquare, Pencil, Plus, Plug, RefreshCw,
  Send, Square, SquarePlus, Terminal, FlaskConical, Columns2, Trash2, Bell, X,
} from 'lucide-react';
import { agents, canBulkArchive, comparisonAgents, defaultRepositoryPath, isNativeSession, names } from './types.ts';
import type { Agent, Diff, FolderSuggestion, GitHubReview, JiraIssueDraft, Log, ModelChoice, NativeConversation, NativeDiff, NativeLiveTurn, NativeReview, NativeSession, NativeTurn, Project, ProjectSession, RepositoryChoice, Run, SessionWorkspace, State, Status, TrashItem } from './types.ts';
import type { BranchApplyPreview, BranchCheckout, CommandSmokeResult, Comparison, ComparisonAgent, ComparisonSmoke, NotificationSettings } from './types.ts';
import '@fontsource/pixelify-sans/latin-400.css';
import '@fontsource/pixelify-sans/latin-700.css';
import './styles.css';
import { parsePatch } from './diff.ts';
import { ChatImage, ReferencePicker, maxReferences, uploadReferences, type Reference } from './chat-images.tsx';
import { backgroundSmokePlan, dashboardSmokePlan, type SmokeResult } from './smoke-plan.ts';
import { GitHubReviewPanel } from './github-review.tsx';
import { Backgrounds } from './backgrounds.tsx';
import { JiraAssigned } from './jira-assigned.tsx';
import { CatchUp, catchUpTask, catchUpPullUrl, restoreDone, catchUpStorageKey } from './catch-up.tsx';
import type { CatchUpItem, CatchUpRelations, CatchUpTicketPullLink } from './types.ts';
const loadCatchUpRelations = (tickets: string[], pulls: string[], commentLinks: CatchUpTicketPullLink[], signal: AbortSignal) => api<CatchUpRelations>('/catch-up/related', { tickets, pulls, commentLinks }, undefined, signal);
const loadCatchUp = (source: CatchUpItem['source'], signal: AbortSignal) => api<CatchUpItem[]>(`/catch-up/${source}`, undefined, undefined, signal);

type Page = 'overview' | 'inbox' | 'runs' | 'connections' | 'projects' | 'trash' | 'smoke' | 'jira' | 'comparisons' | 'catch-up';
type Dialog = 'run' | 'chat' | 'attach' | 'project' | 'mcp' | 'comparison';
type ActivityTab = 'activity' | 'diff' | 'github';
type Placement = 'replace' | 'above';
type SessionPanel = { sessionId: string; tab: ActivityTab; collapsed?: boolean };
type SessionWorkspaceView = { panels: SessionPanel[]; activeId?: string };
const workspaceStorageKey = 'agent-dashboard-panels';
const sessionPanelId = (id: string) => 'session-panel-' + id;

function restoreWorkspace(): SessionWorkspaceView {
  try {
    const saved = JSON.parse(localStorage.getItem(workspaceStorageKey) ?? 'null') as Partial<SessionWorkspaceView> | null;
    if (!Array.isArray(saved?.panels)) return { panels: [] };
    const panels = new Map<string, SessionPanel>();
    for (const panel of saved.panels) {
      if (typeof panel?.sessionId !== 'string' || !panel.sessionId || panels.has(panel.sessionId)) continue;
      const tab = panel.tab === 'diff' || panel.tab === 'github' ? panel.tab : 'activity';
      panels.set(panel.sessionId, { sessionId: panel.sessionId, tab, collapsed: panel.collapsed === true });
    }
    const activeId = typeof saved.activeId === 'string' && panels.has(saved.activeId) ? saved.activeId : undefined;
    return { panels: [...panels.values()], activeId };
  } catch {
    return { panels: [] };
  }
}

type InboxEntry = { kind: 'run'; run: Run } | { kind: 'native'; session: NativeSession; review: NativeReview };
const runTaskLimit = 16_000;
const jiraRunInstructions = '\n\nRun instructions\n';
const nav = [
  { id: 'overview', label: 'Overview', icon: House },
  { id: 'inbox', label: 'Inbox', icon: Inbox },
  { id: 'catch-up', label: 'Catch up', icon: Bell },
  { id: 'runs', label: 'Sessions', icon: Activity },
  { id: 'connections', label: 'MCP Connections', icon: Plug },
  { id: 'projects', label: 'Projects', icon: FolderGit2 },
  { id: 'comparisons', label: 'Comparisons', icon: Columns2 },
  { id: 'smoke', label: 'Smoke test', icon: FlaskConical },
  { id: 'jira', label: 'Jira', icon: ListTodo },
] as const;
const statuses: Record<Status, string> = {
  running: 'Working', waiting: 'Needs input', review: 'Ready for review',
  failed: 'Failed', stopped: 'Stopped', reviewed: 'Reviewed',
};
const needsAttention = (run: Run) => !run.archivedAt && ['waiting', 'review', 'failed', 'stopped'].includes(run.status);
const runStatusLabel = (run: Run) => run.base === null && run.status === 'reviewed' ? 'Reply ready' : statuses[run.status];
function NativeStatusChip({ turn }: { turn?: NativeTurn }) {
  if (!turn) return <StatusChip status="reviewed" label="No tracked turn" />;
  if (turn.status === 'completed') return <StatusChip status="reviewed" label="Reply ready" />;
  return <StatusChip status={turn.status} />;
}
const listings: Record<Agent, { setup: string; command: string }> = {
  claude: { setup: 'Install Claude Code', command: 'claude auth login' },
  codex: { setup: 'Install Codex CLI', command: 'codex login' },
  gemini: { setup: 'Install Gemini CLI', command: 'npm run gemini:login' },
};

function submitMessageOnEnter(event: KeyboardEvent<HTMLTextAreaElement>) {
  if (event.key !== 'Enter' || event.shiftKey || event.altKey || event.nativeEvent.isComposing) return;
  event.preventDefault();
  const { form, value } = event.currentTarget;
  if (event.repeat || !value.trim() || !form) return;
  const send = form.querySelector<HTMLButtonElement>('button[type="submit"]');
  if (send && !send.disabled) form.requestSubmit(send);
}

async function api<T>(path: string, body?: unknown, method?: string, signal?: AbortSignal): Promise<T> {
  const response = await fetch('/api' + path, {
    method: method ?? (body === undefined ? 'GET' : 'POST'),
    signal,
    headers: body !== undefined ? { 'Content-Type': 'application/json' } : undefined,
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  if (!response.ok) {
    const value = await response.json().catch(() => ({})) as { error?: string };
    throw new Error(value.error ?? 'Could not reach the local runner.');
  }
  return response.json() as Promise<T>;
}

function AgentIcon({ agent, small = false }: { agent: Agent; small?: boolean }) {
  return <span className={`agent-icon ${agent} ${small ? 'small' : ''}`} aria-hidden="true">
    {agent === 'claude' ? <span className="agent-sun">✳</span> : agent === 'codex' ? <Code2 /> : <span className="agent-star">✦</span>}
  </span>;
}

function RunningAgents({ sessions, nativeTurns }: { sessions: ProjectSession[]; nativeTurns: State['nativeTurns'] }) {
  const counts: Record<Agent, number> = { claude: 0, codex: 0, gemini: 0 };
  for (const session of sessions) {
    const status = isNativeSession(session) ? nativeTurns?.[session.id]?.status : session.status;
    if (status === 'running') counts[session.agent]++;
  }

  return <div className="running-agents" role="status" aria-label="Running agents">
    {agents.map(agent => <span key={agent} className="running-agent" data-running={counts[agent] > 0}
      title={`${names[agent]}: ${counts[agent]} running`}>
      <img className="agent-logo" src={`/agent-icons/${agent}.png`} alt="" width={32} height={32} />
      <span className="sr-only">{names[agent]} </span>{counts[agent]}
    </span>)}
  </div>;
}

function StatusChip({ status, label = statuses[status] }: { status: Status; label?: string }) {
  return <span className={`status-chip ${status}`}><i />{label}</span>;
}

function Empty({ inbox = false }: { inbox?: boolean }) {
  const Icon = inbox ? Inbox : Clock;
  return <div className="empty"><span className={`empty-icon ${inbox ? 'coral' : ''}`}><Icon size={23} /></span>
    <strong>{inbox ? 'You’re all caught up' : 'No runs yet'}</strong>
    <p>{inbox ? 'Questions and results will appear here.' : 'Start a run to see its progress and results here.'}</p>
  </div>;
}

function InboxRows({ entries, open, projects, compact = false }: {
  entries: InboxEntry[]; open: (entry: InboxEntry) => void; projects: Project[]; compact?: boolean;
}) {
  if (!entries.length) return <Empty inbox />;
  return <div className={compact ? 'run-list compact' : 'run-list'}>{entries.map(entry => {
    const row = entry.kind === 'native' ? entry.session : entry.run;
    const status = entry.kind === 'native' ? 'review' : entry.run.status;
    const project = projects.find(project => project.id === row.projectId)?.name ?? 'Project';
    return <button className="run-row" key={entry.kind === 'native' ? entry.review.id : row.id} onClick={() => open(entry)}>
      {compact && entry.kind === 'run' ? <i className={`run-diamond ${status}`} aria-hidden="true" /> : <AgentIcon agent={row.agent} small />}
      <span className="run-text"><strong>{row.title}</strong>
        {!compact && <small>{names[row.agent]} · {project}{entry.kind === 'native' && ` · ${fileLabel(entry.review.files)} changed`}</small>}
      </span>
      <StatusChip status={status} />{!compact && <ArrowRight size={16} className="run-arrow" />}
    </button>;
  })}</div>;
}

const fileLabel = (count: number) => count + (count === 1 ? ' file' : ' files');
type TrashTarget = Pick<TrashItem, 'kind' | 'id' | 'title'>;
type ProjectFilters = { sort: 'name' | 'reverse' | 'recent' | 'count'; folders: 'all' | 'git' | 'history'; agent: 'all' | Agent };
const defaultFilters: ProjectFilters = { sort: 'name', folders: 'all', agent: 'all' };

function ProjectSessions({ projects, sessions, workspaceRoot, selected, open, openAbove, refresh, loading, filters, setFilters, onTrash }: {
  projects: Project[]; sessions: ProjectSession[]; workspaceRoot: string; selected?: ProjectSession;
  open: (session: ProjectSession) => void; openAbove: (session: ProjectSession) => void; refresh: () => Promise<void>; loading?: boolean;
  filters?: ProjectFilters; setFilters?: (filters: ProjectFilters) => void; onTrash: (target: TrashTarget) => void;
}) {
  const [expanded, setExpanded] = useState<Record<string, boolean>>({});
  const [archiving, setArchiving] = useState<string>();
  const [renameRun, setRenameRun] = useState<ProjectSession>();
  const [trashTarget, setTrashTarget] = useState<TrashTarget>();
  const [error, setError] = useState('');
  const [search, setSearch] = useState('');
  const query = search.trim().toLowerCase();
  const terms = query.split(/\s+/).filter(Boolean);
  const { sort, folders, agent } = filters ?? defaultFilters;
  const selectedProject = selected?.projectId;
  useEffect(() => {
    if (selectedProject) setExpanded(previous => ({ ...previous, [selectedProject]: true }));
  }, [selectedProject]);

  const byProject = new Map<string, ProjectSession[]>();
  for (const run of sessions) {
    const group = byProject.get(run.projectId) ?? [];
    group.push(run);
    byProject.set(run.projectId, group);
  }

  async function archiveFinished(project: Project) {
    setArchiving(project.id);
    setError('');
    try {
      await api('/projects/' + project.id + '/archive-finished', {});
      await refresh();
    } catch (error) { setError((error as Error).message); }
    finally { setArchiving(undefined); }
  }

  if (!projects.length) return <div className="empty">
    <span className="empty-icon"><FolderGit2 size={22} /></span>
    <strong>{loading ? 'Looking for sessions…' : 'No projects yet'}</strong>
    {!loading && <p>Pick a repository in New run to start its session history.</p>}
  </div>;

  function sessionRow(run: ProjectSession) {
    const native = isNativeSession(run);
    return <div className="session-list-row" key={run.id}>
      <button className="project-session" type="button" aria-current={selected?.id === run.id ? 'true' : undefined}
        title={`${run.title} · ${names[run.agent]} · ${native ? 'Native session' : runStatusLabel(run)} · Open in selected panel`} onClick={() => open(run)}>
        <AgentIcon agent={run.agent} small />
        <span className="sr-only">{names[run.agent]}:</span><span className="session-name">{run.title}</span>
        {native ? <span className="native-badge">Native</span>
          : !run.archivedAt && <i className={`run-diamond ${run.status}`} aria-label={runStatusLabel(run)} />}
      </button>
      <button className="icon-button open-above" type="button" title="Open in a panel above"
        aria-label={`Open ${run.title} in a panel above`} onClick={() => openAbove(run)}><SquarePlus size={15} /></button>
      <button className="icon-button" type="button" title={native && run.agent === 'gemini' ? 'Rename in the original CLI' : 'Rename session'}
        disabled={native && run.agent === 'gemini'} aria-label={`Rename ${run.title}`} onClick={() => setRenameRun(run)}>
        <Pencil size={14} />
      </button>
      <button className="icon-button trash-action" type="button" title="Move chat to Trash" aria-label={`Move chat ${run.title} to Trash`}
        onClick={() => setTrashTarget({ kind: 'chat', id: run.id, title: run.title })}><Trash2 size={14} /></button>
    </div>;
  }

  const isHistoryFolder = (project: Project) => !!project.historyOnly && !project.standalone && project.path !== workspaceRoot;
  const visibleGroups = projects.flatMap(project => {
    if ((folders === 'git' && project.historyOnly) || (folders === 'history' && !project.historyOnly)) return [];
    const folderText = (project.name + ' ' + project.path).toLowerCase();
    const matches = (text: string) => terms.every(term => text.includes(term));
    const sessions = (byProject.get(project.id) ?? []).filter(run => {
      const ticketKey = isNativeSession(run) ? '' : run.jiraIssue?.key ?? '';
      return (agent === 'all' || run.agent === agent) && matches(`${folderText} ${run.title} ${ticketKey}`.toLowerCase());
    })
      .sort((a, b) => b.updated - a.updated);
    return sessions.length || (agent === 'all' && matches(folderText)) ? [{ project, sessions }] : [];
  }).sort((a, b) => {
    const alphabetical = a.project.name.localeCompare(b.project.name, undefined, { numeric: true, sensitivity: 'base' })
      || a.project.path.localeCompare(b.project.path);
    if (sort === 'reverse') return -alphabetical;
    if (sort === 'recent') return (b.sessions[0]?.updated ?? 0) - (a.sessions[0]?.updated ?? 0) || alphabetical;
    if (sort === 'count') return b.sessions.length - a.sessions.length || alphabetical;
    return alphabetical;
  });
  const projectGroups = visibleGroups.filter(({ project }) => !isHistoryFolder(project));
  const historyGroups = visibleGroups.filter(({ project }) => isHistoryFolder(project));

  function groupRow({ project, sessions }: (typeof visibleGroups)[number], defaultOpen = false) {
    const active = sessions.filter(run => !run.archivedAt);
    const archived = sessions.filter(run => run.archivedAt);
    const isOpen = query ? true : expanded[project.id] ?? defaultOpen;
    const bulk = active.filter(session => !isNativeSession(session) && canBulkArchive(session)).length;
    return <div className="project-group" key={project.id}>
      <div className={project.standalone ? undefined : 'project-row'}><button className="project-toggle" type="button" aria-expanded={isOpen} aria-controls={'sessions-' + project.id}
        title={project.path} onClick={() => setExpanded(previous => ({ ...previous, [project.id]: !isOpen }))}>
        <ChevronRight size={15} />{project.standalone ? <MessageSquare size={16} /> : project.historyOnly ? <FolderOpen size={16} /> : <FolderGit2 size={16} />}
        <span className="project-name"><strong>{project.name}</strong>
          {isHistoryFolder(project) && <small>{project.path}</small>}
        </span>
        <span className="nav-count" title={`${active.length} sessions`}>{active.length}</span>
      </button>{!project.standalone && <button className="icon-button trash-action" type="button" title="Move project to Trash" aria-label={`Move project ${project.name} to Trash`}
        onClick={() => setTrashTarget({ kind: 'project', id: project.id, title: project.name })}><Trash2 size={15} /></button>}</div>
      {isOpen && <div className="project-children" id={'sessions-' + project.id}>
        {active.length ? active.map(sessionRow) : <p className="muted project-empty">No open sessions</p>}
        {bulk > 0 && <button className="text-button archive-finished" type="button" disabled={archiving === project.id}
          onClick={() => void archiveFinished(project)}><Archive size={14} /> Archive finished ({bulk})</button>}
        {archived.length > 0 && <details className="project-archive" open={query ? true : undefined}>
          <summary>Archived ({archived.length})</summary>
          {archived.map(sessionRow)}
        </details>}
      </div>}
    </div>;
  }

  return <div className="project-sessions">
    {filters && setFilters && <div className="project-controls">
      <input className="session-search" type="search" aria-label="Search projects and chats" placeholder="Search projects and chats"
        value={search} onChange={event => setSearch(event.target.value)} />
      <div className="project-filters">
        <label>Sort by<select value={sort} onChange={event => setFilters({ ...filters, sort: event.target.value as ProjectFilters['sort'] })}>
          <option value="name">Name A–Z</option><option value="reverse">Name Z–A</option>
          <option value="recent">Recent activity</option><option value="count">Most chats</option>
        </select></label>
        <label>Folders<select value={folders} onChange={event => setFilters({ ...filters, folders: event.target.value as ProjectFilters['folders'] })}>
          <option value="all">All folders</option><option value="git">Git repos</option><option value="history">Chat folders</option>
        </select></label>
        <label>Agent<select value={agent} onChange={event => setFilters({ ...filters, agent: event.target.value as ProjectFilters['agent'] })}>
          <option value="all">All agents</option>{agents.map(agent => <option key={agent} value={agent}>{names[agent]}</option>)}
        </select></label>
      </div>
    </div>}
    {error && <p className="error" role="alert">{error}</p>}
    {loading && <p className="muted project-empty" role="status">Looking for local chats…</p>}
    {!visibleGroups.length && <p className="muted project-empty">No matching chats or projects.</p>}
    {projectGroups.map((group, index) => groupRow(group, index === 0 && !selectedProject))}
    {!!historyGroups.length && <details className="other-chat-history"
      open={query || folders === 'history' || agent !== 'all' || historyGroups.some(group => group.project.id === selectedProject) ? true : undefined}>
      <summary><FolderOpen size={16} /> Other chat history</summary>
      <div className="other-chat-folders">{historyGroups.map(group => groupRow(group))}</div>
    </details>}
    {renameRun && <RenameSessionDialog run={renameRun} refresh={refresh} close={() => setRenameRun(undefined)} />}
    {trashTarget && <MoveToTrashDialog target={trashTarget} close={() => setTrashTarget(undefined)} moved={onTrash} refresh={refresh} />}
  </div>;
}

function RepositoryPathField() {
  const id = useId();
  const input = useRef<HTMLInputElement>(null);
  const browseButton = useRef<HTMLButtonElement>(null);
  const pickerRequest = useRef<AbortController>(undefined);
  const completionRequest = useRef<AbortController>(undefined);
  const [path, setPath] = useState(defaultRepositoryPath);
  const [menuOpen, setMenuOpen] = useState(false);
  const [active, setActive] = useState(-1);
  const [result, setResult] = useState<{ query: string; folders: FolderSuggestion[] }>();
  const [choosing, setChoosing] = useState(false);
  const [error, setError] = useState('');
  const options = result?.query === path ? result.folders : [];
  const expanded = menuOpen && options.length > 0;

  async function complete(query: string, signal: AbortSignal) {
    return api<FolderSuggestion[]>('/project-folders?path=' + encodeURIComponent(query), undefined, undefined, signal);
  }

  useEffect(() => {
    if (!menuOpen || !path || choosing) return;
    const controller = new AbortController();
    const timer = window.setTimeout(() => {
      void complete(path, controller.signal).then(folders => setResult({ query: path, folders })).catch(() => {});
    }, 85);
    return () => { window.clearTimeout(timer); controller.abort(); };
  }, [path, menuOpen, choosing]);
  useEffect(() => () => {
    pickerRequest.current?.abort();
    completionRequest.current?.abort();
  }, []);

  function apply(value: string) {
    setPath(value);
    setActive(-1);
    setMenuOpen(true);
    requestAnimationFrame(() => input.current?.setSelectionRange(value.length, value.length));
  }

  function finishTab(folders: FolderSuggestion[]) {
    if (!folders.length) { browseButton.current?.focus(); return; }
    if (active >= 0 && folders[active]) { apply(folders[active].path); return; }
    if (folders.length === 1) { apply(folders[0].path); return; }
    let prefix = folders[0].path;
    for (const folder of folders.slice(1)) {
      while (prefix && !folder.path.toLowerCase().startsWith(prefix.toLowerCase())) prefix = prefix.slice(0, -1);
    }
    if (prefix.length > path.length) apply(prefix);
    else { setMenuOpen(true); setActive(0); }
  }

  function handleKey(event: KeyboardEvent<HTMLInputElement>) {
    if (event.key === 'Escape' && expanded) {
      event.preventDefault();
      setMenuOpen(false);
      setActive(-1);
    } else if ((event.key === 'ArrowDown' || event.key === 'ArrowUp') && options.length) {
      event.preventDefault();
      setMenuOpen(true);
      const step = event.key === 'ArrowDown' ? 1 : -1;
      setActive(index => index < 0 ? (step === 1 ? 0 : options.length - 1) : (index + step + options.length) % options.length);
    } else if (event.key === 'Enter' && expanded && active >= 0 && options[active]) {
      event.preventDefault();
      apply(options[active].path);
    } else if (event.key === 'Tab' && !event.shiftKey && path && (active >= 0 || !path.endsWith('/'))) {
      if (result?.query === path && !options.length) return;
      event.preventDefault();
      if (result?.query === path) { finishTab(options); return; }
      completionRequest.current?.abort();
      const controller = new AbortController();
      completionRequest.current = controller;
      void complete(path, controller.signal).then(folders => {
        if (controller.signal.aborted || document.activeElement !== input.current) return;
        setResult({ query: path, folders });
        finishTab(folders);
      }).catch(() => { if (!controller.signal.aborted) browseButton.current?.focus(); });
    }
  }

  async function chooseFolder() {
    const controller = new AbortController();
    pickerRequest.current = controller;
    setMenuOpen(false);
    setActive(-1);
    setChoosing(true);
    setError('');
    try {
      const { path: selected } = await api<{ path: string | null }>('/project-folders/choose', {}, undefined, controller.signal);
      if (selected) setPath(selected);
    } catch (error) {
      if (!controller.signal.aborted) setError((error as Error).message);
    } finally {
      if (!controller.signal.aborted) setChoosing(false);
    }
  }

  useEffect(() => {
    if (expanded && active >= 0) document.getElementById(`${id}-folder-${active}`)?.scrollIntoView({ block: 'nearest' });
  }, [active, expanded, id]);

  return <div className="repository-field">
    <label htmlFor={`${id}-path`}>Repository path</label>
    <div className="repository-controls">
      <input id={`${id}-path`} ref={input} name="path" role="combobox" autoComplete="off" autoFocus required
        aria-autocomplete="list" aria-expanded={expanded} aria-controls={expanded ? `${id}-folders` : undefined}
        aria-activedescendant={expanded && options[active] ? `${id}-folder-${active}` : undefined}
        value={path} onFocus={() => setMenuOpen(true)} onBlur={() => { setMenuOpen(false); setActive(-1); }}
        onChange={event => {
          completionRequest.current?.abort();
          setPath(event.target.value);
          setMenuOpen(true);
          setActive(-1);
        }} onKeyDown={handleKey} />
      <button ref={browseButton} className="secondary" type="button" disabled={choosing} onClick={() => void chooseFolder()}>
        {choosing ? <LoaderCircle size={17} className="spin" /> : <FolderOpen size={17} />}
        {choosing ? 'Opening…' : 'Choose folder…'}
      </button>
    </div>
    {expanded && <ul id={`${id}-folders`} className="folder-suggestions" role="listbox" aria-label="Folder suggestions">
      {options.map((folder, index) => <li key={folder.path} id={`${id}-folder-${index}`} role="option" aria-selected={active === index}
        onMouseDown={event => event.preventDefault()} onClick={() => apply(folder.path)}>
        <FolderOpen size={15} aria-hidden="true" /><span>{folder.name}/</span>
      </li>)}
    </ul>}
    <p className="muted folder-hint">Type a folder name and press <kbd>Tab</kbd> to complete it.</p>
    {error && <p className="error" role="alert">{error}</p>}
  </div>;
}

function RunRepositoryField({ projects }: { projects: Project[] }) {
  const [repositories, setRepositories] = useState<RepositoryChoice[]>();
  const [manualPath, setManualPath] = useState(false);
  const [error, setError] = useState('');
  useEffect(() => {
    const controller = new AbortController();
    void api<RepositoryChoice[]>('/repositories', undefined, undefined, controller.signal)
      .then(setRepositories)
      .catch((error: Error) => { if (!controller.signal.aborted) setError(error.message); });
    return () => controller.abort();
  }, []);

  const discovered = repositories ?? [];
  const saved = projects.filter(project => !project.historyOnly && !discovered.some(repo => repo.path === project.path));
  if (manualPath) return <div className="run-repository">
    <RepositoryPathField />
    <button type="button" className="text-button repository-mode" onClick={() => setManualPath(false)}>Back to repository list</button>
  </div>;
  return <div className="run-repository">
    <label htmlFor="run-repository">Repository</label>
    <div className="repository-controls">
      <select id="run-repository" name="path" defaultValue="" required>
        <option value="" disabled>{!repositories && !error ? 'Looking in Desktop/code…' : 'Choose a Git repository'}</option>
        {!!discovered.length && <optgroup label="Desktop/code">
          {discovered.map(repo => {
            const separator = repo.label.lastIndexOf('/');
            const name = repo.label.slice(separator + 1);
            const parent = separator > 0 ? repo.label.slice(0, separator) : '';
            return <option key={repo.path} value={repo.path}>{parent ? name + ' · ' + parent : name}</option>;
          })}
        </optgroup>}
        {!!saved.length && <optgroup label="Saved projects">
          {saved.map(project => <option key={project.id} value={project.path}>{project.name}</option>)}
        </optgroup>}
      </select>
      <button type="button" className="secondary" onClick={() => setManualPath(true)}><FolderOpen size={17} /> Other folder…</button>
    </div>
    {error ? <p className="muted folder-hint" role="status">{error} You can still choose another folder.</p>
      : repositories?.length === 0 && <p className="muted folder-hint">No Git repositories found in ~/Desktop/code/.</p>}
  </div>;
}

function RunWorkspaceField({ agent }: { agent: Agent }) {
  const [mode, setMode] = useState('worktree');
  return <fieldset className="run-workspace">
    <label>Run in
      <select name="workspaceMode" value={mode} onChange={event => setMode(event.target.value)} aria-describedby="run-workspace-note">
        <option value="worktree">Separate worktree</option>
        <option value="local">Local checkout</option>
      </select>
    </label>
    <p id="run-workspace-note" className="form-note">{mode === 'local'
      ? 'Uses the selected repository’s current branch, including any files already in that checkout. Agent edits go directly into that folder.'
      : 'Starts from the current commit in a separate Git worktree with a detached HEAD.'}</p>
    {mode === 'local' && agent === 'codex' && <div className="mcp-options">
      <label><input type="checkbox" name="allowGitWrites" aria-describedby="git-writes-note" /> Allow Codex to write Git metadata</label>
      <p id="git-writes-note" className="form-note">Allows operations such as committing and cherry-picking in this repository.</p>
    </div>}
  </fieldset>;
}

function Modal({ title, onClose, children, className }: { title: string; onClose: () => void; children: ReactNode; className?: string }) {
  const ref = useRef<HTMLDialogElement>(null);
  useEffect(() => { ref.current?.showModal(); }, []);
  return <dialog ref={ref} className={className} onCancel={event => { event.preventDefault(); onClose(); }}
    onClick={event => { if (event.target === event.currentTarget) onClose(); }} aria-labelledby="dialog-title">
    <section className="modal-inner">
      <div className="modal-head"><h2 id="dialog-title">{title}</h2><button className="icon-button" onClick={onClose} aria-label="Close"><X size={20} /></button></div>
      {children}
    </section>
  </dialog>;
}

function NotificationsDialog({ close }: { close: () => void }) {
  const [settings, setSettings] = useState<NotificationSettings>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [message, setMessage] = useState('');
  useEffect(() => {
    const controller = new AbortController();
    void api<NotificationSettings>('/notifications', undefined, undefined, controller.signal).then(setSettings)
      .catch((error: Error) => { if (!controller.signal.aborted) setError(error.message); });
    return () => controller.abort();
  }, []);

  async function change(enabled: boolean) {
    setBusy(true);
    setError('');
    setMessage(enabled ? 'Checking macOS notification permission…' : '');
    try {
      setSettings(await api<NotificationSettings>('/notifications', { enabled }, 'PUT'));
      setMessage('');
    } catch (error) {
      setMessage('');
      setError((error as Error).message);
    } finally { setBusy(false); }
  }

  async function test() {
    setBusy(true);
    setError('');
    setMessage('');
    try {
      await api('/notifications/test', {});
      setMessage('Test notification scheduled.');
    } catch (error) { setError((error as Error).message); }
    finally { setBusy(false); }
  }

  return <Modal title="Notifications" onClose={() => { if (!busy) close(); }}>
    <div className="modal-form">
      <p>Get a macOS notification when a run needs input, fails, or has a diff ready to review.</p>
      {!settings && !error && <p className="muted" role="status">Checking notification settings…</p>}
      {settings && <>
        <p><strong>{settings.enabled ? 'Notifications on' : 'Notifications off'}</strong></p>
        {settings.permission === 'denied' && <p className="form-note">Allow Agent Dashboard in System Settings → Notifications.</p>}
        {settings.permission === 'unavailable' && <p className="form-note">Agent Dashboard could not reach macOS Notification Center. Check that the Finder launcher in this checkout is up to date.</p>}
      </>}
      {message && <p role="status" className="form-note">{message}</p>}
      {error && <p role="alert" className="error">{error}</p>}
      <div className="modal-actions">
        {settings?.enabled && settings.permission === 'allowed' && <button className="secondary" type="button" disabled={busy}
          onClick={() => void test()}>Send test notification</button>}
        {settings && <button className={settings.enabled ? 'secondary' : 'primary'} type="button"
          disabled={busy || (!settings.enabled && settings.permission === 'unavailable')}
          onClick={() => void change(!settings.enabled)}>{settings.enabled ? 'Turn off' : 'Turn on'}</button>}
      </div>
    </div>
  </Modal>;
}

function MoveToTrashDialog({ target, close, moved, refresh }: {
  target: TrashTarget; close: () => void; moved: (target: TrashTarget) => void; refresh: () => Promise<void>;
}) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setBusy(true);
    setError('');
    try {
      await api('/trash', { kind: target.kind, id: target.id });
      moved(target);
      await refresh();
      close();
    } catch (error) { setError((error as Error).message); }
    finally { setBusy(false); }
  }
  return <Modal title={`Move ${target.kind} to Trash?`} onClose={() => { if (!busy) close(); }}>
    <form className="modal-form" onSubmit={submit}>
      <strong>{target.title}</strong>
      <p className="muted">{target.kind === 'project'
        ? 'This project and its chats will be hidden from the dashboard. Your repository and original agent history stay on your Mac.'
        : 'This chat will be hidden from the dashboard. You can restore it from Trash.'}</p>
      {error && <p className="error" role="alert">{error}</p>}
      <div className="modal-actions">
        <button type="button" className="secondary" disabled={busy} onClick={close}>Cancel</button>
        <button className="primary" disabled={busy}>{busy ? 'Moving…' : 'Move to Trash'}</button>
      </div>
    </form>
  </Modal>;
}

function TrashView({ items, refresh }: { items: TrashItem[]; refresh: () => Promise<void> }) {
  const [pending, setPending] = useState<string>();
  const [error, setError] = useState('');
  async function restore(item: TrashItem) {
    setPending(item.kind + ':' + item.id);
    setError('');
    try {
      await api('/trash/restore', { kind: item.kind, id: item.id });
      await refresh();
    } catch (error) { setError((error as Error).message); }
    finally { setPending(undefined); }
  }
  return <section className="panel" aria-label="Trash">
    {error && <p className="error" role="alert">{error}</p>}
    {!items.length && <div className="empty"><span className="empty-icon"><Trash2 size={22} /></span><strong>Trash is empty</strong></div>}
    {items.map(item => <div className="resource-row" key={item.kind + ':' + item.id}>
      {item.kind === 'project' ? <FolderGit2 size={20} /> : <Activity size={20} />}
      <div><strong>{item.title}</strong><small>{item.detail}</small></div>
      <button className="secondary" type="button" aria-label={`Restore ${item.title}`} disabled={!!pending}
        onClick={() => void restore(item)}><ArchiveRestore size={15} /> {pending === item.kind + ':' + item.id ? 'Restoring…' : 'Restore'}</button>
    </div>)}
  </section>;
}

function RenameSessionDialog({ run, close, refresh }: { run: ProjectSession; close: () => void; refresh: () => Promise<void> }) {
  const [title, setTitle] = useState(run.title);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  async function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setBusy(true);
    setError('');
    try {
      const path = isNativeSession(run) ? '/native-sessions/' : '/runs/';
      await api(path + encodeURIComponent(run.id), { title }, 'PATCH');
      await refresh();
      close();
    } catch (error) { setError((error as Error).message); }
    finally { setBusy(false); }
  }

  const linked = run.sessionId && (run.agent === 'claude' || run.agent === 'codex');
  return <Modal title="Rename session" onClose={() => { if (!busy) close(); }}>
    <form className="modal-form" onSubmit={save}>
      <label>Session name<input value={title} onChange={event => setTitle(event.target.value)}
        required maxLength={100} autoFocus onFocus={event => event.currentTarget.select()} /></label>
      {linked && <p className="muted">Updates the name in {run.agent === 'claude' ? 'Claude Code' : 'Codex'} too.</p>}
      {error && <p className="error" role="alert">{error}</p>}
      <div className="modal-actions">
        <button type="button" className="secondary" disabled={busy} onClick={close}>Cancel</button>
        <button className="primary" disabled={busy || !title.trim()}>{busy ? 'Saving…' : 'Save name'}</button>
      </div>
    </form>
  </Modal>;
}

function DiffPatch({ patch }: { patch: string }) {
  const files = parsePatch(patch);
  return <div className="diff-files">{files.map((file, index) => <DiffFile key={file.path + ':' + index} file={file} initiallyOpen={index === 0} />)}</div>;
}

function DiffFile({ file, initiallyOpen }: { file: ReturnType<typeof parsePatch>[number]; initiallyOpen: boolean }) {
  const [open, setOpen] = useState(initiallyOpen);
  return <details className="diff-file" open={open} onToggle={event => setOpen(event.currentTarget.open)}>
    <summary>
      <ChevronRight size={15} /><span className="diff-filename" title={file.from ? `${file.from} → ${file.path}` : file.path}>
        {file.from ? `${file.from} → ${file.path}` : file.path}</span>
      {(file.added > 0 || file.removed > 0) && <span className="diff-count"><span>+{file.added}</span> <span>−{file.removed}</span></span>}
    </summary>
    {open && (file.rows.length ? <div className="patch" role="region" aria-label={`Patch for ${file.path}`} tabIndex={0}>
      <div className="patch-lines">{file.rows.map((row, index) =>
        row.kind === 'hunk' || row.kind === 'meta' ? <div key={index} className={`patch-row ${row.kind}`}>{row.text}</div> :
          <div key={index} className={`patch-row ${row.kind}`}>
            <span aria-hidden="true" className="patch-number">{row.old}</span><span aria-hidden="true" className="patch-number">{row.next}</span>
            <span className="patch-sign">{row.kind === 'added' ? '+' : row.kind === 'removed' ? '−' : ' '}</span><span>{row.text}</span>
          </div>
      )}</div>
    </div> : <p className="muted diff-no-lines">{file.from ? 'File renamed.' : 'No changed lines were saved for this file.'}</p>)}
  </details>;
}

function NativeDiffPanel({ path, finishedTurn, initialTurn = '', refresh }: {
  path: string; finishedTurn?: string; initialTurn?: string; refresh: () => Promise<void>;
}) {
  const [selection, setSelection] = useState(initialTurn);
  const [result, setResult] = useState<NativeDiff>();
  const [error, setError] = useState('');
  const [loading, setLoading] = useState(true);
  const [marking, setMarking] = useState(false);
  const [reviewError, setReviewError] = useState('');
  const [revision, setRevision] = useState(0);
  useEffect(() => {
    const controller = new AbortController();
    setError('');
    setReviewError('');
    setLoading(true);
    void api<NativeDiff>(path + '/diff' + (selection ? '?turn=' + encodeURIComponent(selection) : ''), undefined, undefined, controller.signal)
      .then(value => { if (!controller.signal.aborted) setResult(value); })
      .catch(err => { if (!controller.signal.aborted) setError((err as Error).message); })
      .finally(() => { if (!controller.signal.aborted) setLoading(false); });
    return () => controller.abort();
  }, [path, selection, finishedTurn, revision]);

  const recorded = result?.selected === 'recorded';
  const selected = result?.turns.find(turn => turn.id === result.selected);
  async function markReviewed(review: NativeReview) {
    setMarking(true);
    setReviewError('');
    try {
      await api(`${path}/diffs/${review.id}/review`, {});
      setResult(current => current && ({
        ...current, turns: current.turns.map(turn => turn.id === review.id ? { ...turn, reviewedAt: Date.now() } : turn),
      }));
      await refresh();
    } catch (error) { setReviewError((error as Error).message); }
    finally { setMarking(false); }
  }
  return <div className="diff-panel native-diff" aria-busy={loading}>
    <div className="diff-header">
      <select aria-label="Diff source" value={selection} onChange={event => setSelection(event.target.value)}>
        <option value="">Latest available diff</option>
        {result?.turns.map(turn => <option key={turn.id} value={turn.id}>{new Date(turn.at).toLocaleString()}</option>)}
        <option value="recorded">Edits saved by the agent</option>
      </select>
      <button className="secondary" onClick={() => setRevision(value => value + 1)}><RefreshCw size={15} /> Refresh</button>
    </div>
    {error ? <p role="alert" className="error">{error}</p> : loading || !result ? <p className="muted">Loading diff…</p> : <>
      {!!selected?.files && <div className="native-review-actions">
        <span>{fileLabel(selected.files)} changed</span>
        {selected.reviewedAt ? <span className="muted" role="status"><Check size={15} /> Reviewed</span>
          : <button type="button" className="secondary" disabled={marking} onClick={() => void markReviewed(selected)}>
            <Check size={15} /> {marking ? 'Saving…' : 'Mark reviewed'}</button>}
      </div>}
      {reviewError && <p className="error" role="alert">{reviewError}</p>}
      <p className="muted">{recorded ? 'Earlier chats show edits the agent saved. Some tools leave no patch in the transcript.'
        : 'Changes in this Git worktree during the follow-up, including simultaneous edits made outside the chat.'}</p>
      {result.diff.patch ? <DiffPatch patch={result.diff.patch} />
        : <p className="muted">{recorded ? 'No recorded patches in this conversation.' : 'No worktree changes during this follow-up.'}</p>}
      {result.diff.truncated && <p className="muted">This diff preview is trimmed.</p>}
    </>}
  </div>;
}

const modelPresets = {
  claude: [
    { label: 'Haiku', id: 'haiku' },
    { label: 'Sonnet', id: 'sonnet' },
    { label: 'Opus', id: 'opus' },
  ],
  codex: [
    { label: 'Luna', id: 'gpt-6-luna' },
    { label: 'Terra', id: 'gpt-6.1-terra' },
    { label: 'Sol', id: 'gpt-6.2-sol' },
    { label: 'Astra', id: 'gpt-6.3-astra' },
  ],
  gemini: [
    { label: 'Gemini 3.1 Pro', id: 'gemini-3.1-pro-preview' },
    { label: 'Gemini 3 Flash', id: 'gemini-3-flash-preview' },
    { label: 'Gemini 2.5 Pro', id: 'gemini-2.5-pro' },
    { label: 'Gemini 2.5 Flash', id: 'gemini-2.5-flash' },
  ],
};

function ModelField({ agent, model, disabled, compact, geminiBackend, geminiModels, fieldName, label }: {
  agent: Agent; model?: string; disabled?: boolean; compact?: boolean; geminiBackend?: Run['geminiBackend']; geminiModels?: ModelChoice[];
  fieldName?: string; label?: string;
}) {
  const presets = agent === 'gemini' && geminiBackend === 'antigravity' ? geminiModels ?? [] : modelPresets[agent];
  return <ModelButtons presets={presets} model={model} disabled={disabled} compact={compact} fieldName={fieldName} label={label} />;
}

function ModelButtons({ presets, model, disabled, compact, fieldName = 'model', label = 'Model' }: {
  presets: ModelChoice[]; model?: string; disabled?: boolean; compact?: boolean; fieldName?: string; label?: string;
}) {
  const [choice, setSelected] = useState<string | null | undefined>(model);
  const selected = choice && !presets.some(preset => preset.id === choice) ? null : choice;
  const [customModel, setCustomModel] = useState(() => selected === null ? model ?? '' : '');

  return <fieldset disabled={disabled} className={compact ? 'compact-model' : undefined}>
    {!compact && <legend>{label}</legend>}
    {compact || presets.length > 6 ? <select aria-label={label} value={selected === null ? 'custom' : selected ?? ''} onChange={event => {
      const value = event.target.value;
      setSelected(value === 'custom' ? null : value);
    }}>
      <option value="">Default model</option>
      {presets.map(({ id, label }) => <option key={id} value={id}>{label}</option>)}
      <option value="custom">Custom model</option>
    </select> : <div className="model-choices">
      <button type="button" aria-pressed={selected === undefined || selected === ''} onClick={() => setSelected('')}>Default</button>
      {presets.map(({ id, label }) => <button key={id} type="button" aria-pressed={selected === id}
        onClick={() => setSelected(id)}>{label}</button>)}
      <button type="button" aria-pressed={selected === null} onClick={() => setSelected(null)}>Custom</button>
    </div>}
    {selected === null
      ? <input name={fieldName} aria-label={label === 'Model' ? 'Custom model ID' : `Custom ${label} ID`} placeholder="Enter model ID" maxLength={256} required pattern={String.raw`\s*\S+\s*`}
        value={customModel} onChange={event => setCustomModel(event.currentTarget.value)}
        autoCapitalize="none" spellCheck={false} />
      : selected !== undefined && <input type="hidden" name={fieldName} value={selected} />}
  </fieldset>;
}

function WorkspaceSummary({ endpoint, worktree }: { endpoint: string; worktree?: string }) {
  const [git, setGit] = useState<SessionWorkspace['git']>();
  useEffect(() => {
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    async function read() {
      if (!document.hidden) {
        try {
          const result = await api<SessionWorkspace>(endpoint, undefined, undefined, controller.signal);
          if (!controller.signal.aborted) setGit(result.git);
        } catch {
          if (!controller.signal.aborted) setGit(undefined);
        }
      }
      if (!controller.signal.aborted) timer = setTimeout(read, 5000);
    }
    void read();
    return () => { controller.abort(); clearTimeout(timer); };
  }, [endpoint]);

  const name = (git?.worktree ?? worktree)?.split('/').filter(Boolean).at(-1);
  if (!name) return null;
  const branch = git?.branch ?? (git?.commit ? `Detached HEAD · ${git.commit}` : undefined);
  return <span className="workspace-summary" role="group" aria-label="Session workspace">
    <span title={`Worktree: ${name}`}><FolderGit2 size={13} aria-hidden="true" />
      <span className="workspace-name"><span className="sr-only">Worktree </span>{name}</span></span>
    {branch && <span title={`Branch: ${branch}`}><GitBranch size={13} aria-hidden="true" />
      <span className="workspace-name"><span className="sr-only">Branch </span>{branch}</span></span>}
  </span>;
}

function NativeSessionDetail({ session, project, expand, activeTurn, reviews, refresh, geminiModels }: {
  session: NativeSession; project?: Project; expand?: () => void; activeTurn?: NativeTurn; reviews: NativeReview[];
  refresh: () => Promise<void>; geminiModels?: ModelChoice[];
}) {
  const [copied, setCopied] = useState(false);
  const [showDiff, setShowDiff] = useState(false);
  const [inlineDiff, setInlineDiff] = useState(false);
  const [copyError, setCopyError] = useState('');
  const [conversation, setConversation] = useState<NativeConversation>();
  const [error, setError] = useState('');
  const [loading, setLoading] = useState(true);
  const [revision, setRevision] = useState(0);
  const [draft, setDraft] = useState('');
  const [references, setReferences] = useState<Reference[]>([]);
  const [sending, setSending] = useState(false);
  const [stopping, setStopping] = useState(false);
  const [followupError, setFollowupError] = useState('');
  const [accepted, setAccepted] = useState<{ turn: NativeTurn; previousId?: string }>();
  const [observed, setObserved] = useState<NativeTurn>();
  const [live, setLive] = useState<NativeLiveTurn>();
  const [savedTurn, setSavedTurn] = useState<string>();
  const submittedDraft = useRef<{ id: string; prompt: string; references: Reference[] }>(undefined);
  const request = useRef<AbortController>(undefined);
  const timeline = useRef<HTMLDivElement>(null);
  const scrollToLatest = useRef(false);
  const followLive = useRef(true);
  const label = session.agent === 'claude' ? 'Claude Code' : names[session.agent];
  const quote = (text: string) => "'" + text.replaceAll("'", "'\\''") + "'";
  const resume = session.agent === 'claude' ? 'claude --resume ' : session.agent === 'codex' ? 'codex resume '
    : quote(session.resumeExecutable ?? (session.geminiBackend === 'antigravity' ? 'agy' : 'gemini')) + ' --resume ';
  const nativePath = '/native-sessions/' + encodeURIComponent(session.id);
  const path = nativePath + '/messages';
  const currentTurn = accepted && activeTurn?.id === accepted.previousId ? accepted.turn : activeTurn;
  const turn = observed?.id === currentTurn?.id && observed?.status !== 'running' ? observed ?? currentTurn : currentTurn;
  const running = turn?.status === 'running';
  const finishedTurn = turn && !running ? turn.id : undefined;
  const latestReview = reviews.find(review => review.id === finishedTurn) ?? reviews[0];
  const preview = live?.id === turn?.id && live?.id !== savedTurn ? live : undefined;

  useEffect(() => {
    if (!currentTurn?.id || savedTurn === currentTurn.id) return;
    const id = currentTurn.id;
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    async function receive() {
      let keepReading = true;
      try {
        const state = await api<{ turn?: NativeTurn; live?: NativeLiveTurn }>(nativePath + '/live', undefined, undefined, controller.signal);
        if (controller.signal.aborted || state.turn?.id !== id) return;
        setLive(state.live);
        setObserved(state.turn);
        keepReading = state.turn.status === 'running';
        if (!keepReading && currentTurn?.status === 'running') void refresh();
      } catch { /* A temporary connection error is retried while the chat is open. */ }
      finally {
        if (keepReading && !controller.signal.aborted) timer = setTimeout(receive, 180);
      }
    }
    void receive();
    return () => { controller.abort(); clearTimeout(timer); };
  }, [nativePath, currentTurn?.id, savedTurn]);

  async function read(before?: string) {
    request.current?.abort();
    const controller = new AbortController();
    request.current = controller;
    setLoading(true);
    setError('');
    try {
      const page = await api<NativeConversation>(path + (before ? '?before=' + encodeURIComponent(before) : ''), undefined, undefined, controller.signal);
      if (!controller.signal.aborted) {
        scrollToLatest.current = !before && (!finishedTurn || followLive.current);
        setConversation(current => ({
          older: page.older,
          messages: before ? [...page.messages, ...current?.messages ?? []] : page.messages,
        }));
        if (!before) setSavedTurn(finishedTurn);
      }
    } catch (error) {
      if (!controller.signal.aborted) setError((error as Error).message);
    } finally {
      if (!controller.signal.aborted) setLoading(false);
    }
  }
  useEffect(() => {
    if (!running) void read();
    return () => request.current?.abort();
  }, [path, revision, running, finishedTurn]);
  useEffect(() => {
    if (timeline.current && scrollToLatest.current) timeline.current.scrollTop = timeline.current.scrollHeight;
    scrollToLatest.current = false;
  }, [conversation]);
  useEffect(() => {
    if (preview && followLive.current && timeline.current) timeline.current.scrollTop = timeline.current.scrollHeight;
  }, [preview]);
  useEffect(() => { if (!running) setStopping(false); }, [running]);
  useEffect(() => {
    const submission = submittedDraft.current;
    if (!submission || !turn || submission.id !== turn.id || running) return;
    submittedDraft.current = undefined;
    if (!turn.notStarted) return;
    setDraft(current => current || submission.prompt);
    setReferences(current => current.length ? current : submission.references);
  }, [turn, running]);

  async function send(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (running || sending || !draft.trim()) return;
    const model = new FormData(event.currentTarget).get('model') ?? undefined;
    setSending(true);
    setFollowupError('');
    try {
      const uploaded = await uploadReferences(references);
      setReferences(uploaded);
      const turn = await api<NativeTurn>(nativePath + '/follow-up', { prompt: draft, model, references: uploaded.map(reference => reference.id) });
      submittedDraft.current = { id: turn.id, prompt: draft, references: uploaded };
      followLive.current = true;
      setAccepted({ turn, previousId: activeTurn?.id });
      setDraft('');
      setReferences([]);
      await refresh();
    } catch (error) { setFollowupError((error as Error).message); }
    finally { setSending(false); }
  }

  function reuseImage(id: string) {
    setReferences(current => current.length < maxReferences && !current.some(reference => reference.id === id)
      ? [...current, { id, name: 'Image from chat' }] : current);
  }

  async function stop() {
    setStopping(true);
    setFollowupError('');
    try { await api(nativePath + '/stop', {}); await refresh(); }
    catch (error) { setFollowupError((error as Error).message); setStopping(false); }
  }

  async function copy() {
    try {
      await navigator.clipboard.writeText('cd ' + quote(session.cwd) + ' && ' + resume + quote(session.sessionId));
      setCopied(true);
    } catch { setCopyError('Could not copy the resume command.'); }
  }
  return <div className="native-session-detail">
    <div className="conversation-header">
      <h3 title={session.title}>{session.title}</h3>
      <div className="conversation-actions">
        <div className="tabs" aria-label="Chat view">
          <button type="button" aria-pressed={!showDiff} onClick={() => setShowDiff(false)}>Chat</button>
          <button type="button" aria-pressed={showDiff} onClick={() => setShowDiff(true)}>Diff</button>
        </div>
        {expand && <button type="button" className="text-button" onClick={expand}>Open in Projects <ArrowRight size={14} /></button>}
        {!showDiff && <button type="button" className="icon-button" title="Refresh conversation" aria-label="Refresh conversation"
          disabled={loading || running} onClick={() => setRevision(value => value + 1)}><RefreshCw size={14} /></button>}
      </div>
    </div>
    {showDiff ? <NativeDiffPanel path={nativePath} finishedTurn={finishedTurn} refresh={refresh} /> : <div className="timeline conversation-messages" ref={timeline} role="region" aria-label="Conversation" tabIndex={0} aria-busy={loading}
      onScroll={event => {
        const view = event.currentTarget;
        followLive.current = view.scrollHeight - view.scrollTop - view.clientHeight < 54;
      }}>
      {conversation?.older && <button type="button" className="text-button" disabled={loading}
        onClick={() => void read(conversation.older)}>Load older messages</button>}
      {loading && !running && <p className="muted" role="status">Loading messages…</p>}
      {error && <p className="error" role="alert">{error}</p>}
      {!loading && !error && !conversation?.messages.length && <p className="muted">No saved messages on this page.</p>}
      {conversation?.messages.map(({ role, text }, index, messages) => {
        const isUser = role === 'user' || role === 'reference';
        return <article className={`event ${isUser ? 'user' : 'agent'}`} key={messages.length - index}>
          <strong className="event-label">{isUser ? 'You' : label}</strong>
          {role === 'image' || role === 'reference'
            ? <ChatImage key={text} id={text} reference={isUser} useReference={!session.archivedAt && !running && !sending ? reuseImage : undefined} />
            : <p>{text}</p>}
        </article>;
      })}
      {preview && <>
        <article className="event user"><strong className="event-label">You</strong><p>{preview.prompt}</p></article>
        {preview.references?.map(id => <article key={'reference-' + id} className="event user"><strong className="event-label">You</strong>
          <ChatImage id={id} reference /></article>)}
        {preview.replies.map(item => <article className="event agent live-reply" key={item.id}>
          <strong className="event-label">{label}</strong><p>{item.text}</p></article>)}
        {preview.images?.map(id => <article key={id} className="event agent"><strong className="event-label">{label}</strong><ChatImage id={id} /></article>)}
      </>}
      {!running && <details className="chat-diff-card" onToggle={event => setInlineDiff(event.currentTarget.open)}>
        <summary><GitPullRequest size={16} /> {latestReview ? `Review diff · ${fileLabel(latestReview.files)} changed` : 'View changes saved in this chat'}</summary>
        {inlineDiff && <NativeDiffPanel key={latestReview?.id} path={nativePath} initialTurn={latestReview?.id}
          finishedTurn={finishedTurn} refresh={refresh} />}
      </details>}
    </div>}
    {!session.archivedAt && <form className="composer native-composer" onSubmit={send}>
      <div className="message-box">
        <textarea aria-label="Follow-up message" placeholder={`Follow up with ${label}…`} rows={1}
          maxLength={16_000} value={draft} onChange={event => setDraft(event.target.value)} onKeyDown={submitMessageOnEnter} />
        <div className="message-toolbar">
          {session.agent === 'codex' && <ReferencePicker compact value={references} change={setReferences} disabled={running || sending} />}
          <div className="message-actions">
            <ModelField compact agent={session.agent} disabled={running || sending} geminiBackend={session.geminiBackend} geminiModels={geminiModels} />
            {running ? <button type="button" className="icon-button stop-button" disabled={stopping} onClick={() => void stop()}
              aria-label={stopping ? 'Stopping follow-up' : 'Stop follow-up'} title="Stop follow-up"><Square size={14} /></button>
              : <button type="submit" className="primary message-send" disabled={sending || !draft.trim()}
                aria-label="Send follow-up" title="Send follow-up"><ArrowUp size={17} /></button>}
          </div>
        </div>
      </div>
      {(sending || running || turn?.status === 'stopped') && <p className="muted" role="status">
        {stopping ? 'Stopping the follow-up…' : running ? preview?.activity || `${label} is working…` : sending ? 'Sending…' : 'Follow-up stopped.'}</p>}
      {(followupError || (!sending && turn?.error)) && <p className="error" role="alert">{followupError || turn?.error}</p>}
    </form>}
    <details className="conversation-details">
      <summary>Session details</summary>
      <p className="muted">Started in {label} · {session.updated ? new Date(session.updated).toLocaleString() : 'No date'}</p>
      <dl><dt>Project folder</dt><dd>{project?.path ?? session.cwd}</dd>
        {project && project.path !== session.cwd && <><dt>Session folder</dt><dd>{session.cwd}</dd></>}
      </dl>
      <button className="secondary" onClick={() => void copy()}><Copy size={16} /> {copied ? 'Copied' : 'Copy resume command'}</button>
      {copyError && <p className="error" role="alert">{copyError}</p>}
    </details>
  </div>;
}

function useRunLogs(runId: string, revision: number) {
  const [entries, setEntries] = useState<Log[]>([]);
  const [error, setError] = useState('');
  const cursor = useRef(0);
  useEffect(() => {
    const controller = new AbortController();
    async function read() {
      try {
        let batch: Log[];
        do {
          batch = await api<Log[]>(`/runs/${runId}/logs?after=${cursor.current}`, undefined, undefined, controller.signal);
          if (controller.signal.aborted) return;
          if (batch.length) {
            cursor.current = batch[batch.length - 1].id;
            setEntries(previous => [...previous, ...batch].slice(-600));
          }
        } while (batch.length === 250);
        setError('');
      } catch (error) {
        if (!controller.signal.aborted) setError((error as Error).message);
      }
    }
    void read();
    return () => controller.abort();
  }, [runId, revision]);
  return { entries, error };
}

function RunLogEntries({ entries, agent, useReference }: {
  entries: Log[]; agent: Agent; useReference?: (id: string) => void;
}) {
  return entries.map(entry => entry.kind === 'image' || entry.kind === 'reference'
    ? <article key={entry.id} className={`event ${entry.kind === 'reference' ? 'user' : 'agent'}`}>
      <span className="event-label">{entry.kind === 'reference' ? 'You' : 'Codex'}</span>
      <ChatImage id={entry.text} reference={entry.kind === 'reference'} useReference={useReference} />
    </article> : <article key={entry.id} className={`event ${entry.kind}`}>
      <span className="event-label">{entry.kind === 'user' ? 'You' : entry.kind === 'agent' ? names[agent] : entry.kind === 'tool' ? 'Tool' : 'Runner'}</span>
      <p>{entry.text.replace(/^SESSION_TITLE:[^\n]*(?:\n|$)/gmi, '').replace(/\bNEEDS_INPUT\s*:\s*/i, '').trim()}</p>
    </article>);
}

function RunDetail({ run, revision, tab, setTab, refresh, attach, repositoryName, geminiModels }: {
  run: Run; revision: number; tab: ActivityTab; setTab?: (tab: ActivityTab) => void; refresh: () => Promise<void>;
  attach?: () => void; repositoryName?: string; geminiModels?: ModelChoice[];
}) {
  const { entries, error: logError } = useRunLogs(run.id, revision);
  const [diff, setDiff] = useState<Diff>();
  const [followup, setFollowup] = useState(run.queued ?? '');
  const [references, setReferences] = useState<Reference[]>([]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [diffError, setDiffError] = useState('');
  const [renaming, setRenaming] = useState(false);
  const timeline = useRef<HTMLDivElement>(null);
  const composer = useRef<HTMLTextAreaElement>(null);
  const reviewEndpoint = `/runs/${run.id}/github-review`;
  const loadReview = useCallback((signal: AbortSignal) => api<GitHubReview>(reviewEndpoint, undefined, 'GET', signal), [reviewEndpoint]);

  async function linkReview(url: string | null) {
    const result = await api<{ url: string | null }>(reviewEndpoint, { url }, 'PATCH');
    await refresh();
    return result;
  }

  function draftReview(prompt: string) {
    const next = followup.trim() ? `${followup}\n\n${prompt}` : prompt;
    if (next.length > 16000) {
      setError('The follow-up draft is full. Shorten it before adding this review item.');
    } else {
      setError('');
      setFollowup(next);
    }
    composer.current?.focus();
  }

  const followLatest = useRef(true);

  async function loadDiff() {
    setDiffError('');
    try { setDiff(await api<Diff>(`/runs/${run.id}/diff`)); }
    catch (err) { setDiffError((err as Error).message); }
  }
  useEffect(() => {
    if (tab === 'diff') void loadDiff();
  }, [tab]);
  useEffect(() => {
    if ((run.base !== null && !run.chatCwd) || run.status !== 'running') return;
    const timer = window.setInterval(() => void refresh(), 900);
    return () => clearInterval(timer);
  }, [run.id, run.base, run.chatCwd, run.status]);
  useEffect(() => {
    if (timeline.current && followLatest.current) timeline.current.scrollTop = timeline.current.scrollHeight;
  }, [entries, tab]);

  async function act(action: string, body: object = {}, method?: string) {
    setBusy(true);
    setError('');
    try {
      if (action === 'follow-up' && references.length) {
        const uploaded = await uploadReferences(references);
        setReferences(uploaded);
        body = { ...body, references: uploaded.map(reference => reference.id) };
      }
      await api(`/runs/${run.id}${action ? '/' + action : ''}`, body, method);
      if (action === 'follow-up' || action === 'redirect') setFollowup('');
      if (action === 'follow-up') setReferences([]);
      await refresh();
    } catch (err) { setError((err as Error).message); }
    finally { setBusy(false); }
  }

  function reuseImage(id: string) {
    setReferences(current => current.length < maxReferences && !current.some(reference => reference.id === id)
      ? [...current, { id, name: 'Image from chat' }] : current);
  }

  const followupId = useId();
  const standalone = run.base === null;
  const conversational = standalone || !!run.chatCwd;
  const grouped: Log[] = [];
  for (const entry of entries) {
    const last = grouped.at(-1);
    if (run.agent === 'gemini' && entry.kind === 'agent' && last?.kind === 'agent') {
      grouped[grouped.length - 1] = { ...last, text: last.text + entry.text };
    } else grouped.push(entry);
  }
  return <div className="run-detail">
    <div className="task-bar">
      <strong title={run.title}><i className={`run-diamond ${run.status}`} />{run.title}</strong>
      <button type="button" className="icon-button rename-session" title="Rename session" aria-label="Rename session" onClick={() => setRenaming(true)}><Pencil size={14} /></button>
      {standalone && attach && !run.archivedAt && <button type="button" className="secondary attach-repo"
        disabled={run.status === 'running'} onClick={attach}><FolderGit2 size={15} /> Attach repo</button>}
      {!standalone && <div className="tabs" aria-label="Run view">
        <button type="button" aria-pressed={tab === 'activity'} onClick={() => setTab?.('activity')}><Activity size={15} /> {conversational ? 'Chat' : 'Activity'}</button>
        <button type="button" aria-pressed={tab === 'diff'} onClick={() => setTab?.('diff')}><GitPullRequest size={15} /> Diff</button>
        <button type="button" aria-pressed={tab === 'github'} onClick={() => setTab?.('github')}>GitHub</button>
      </div>}
    </div>
    {run.jiraIssue && <p className="attached-repo"><a href={run.jiraIssue.url} target="_blank" rel="noreferrer"
      aria-label={`Open Jira ticket ${run.jiraIssue.key}`}>{run.jiraIssue.key}</a></p>}
    {run.chatCwd && <p className="attached-repo muted" title={run.worktree}><FolderGit2 size={14} /> {repositoryName ?? 'Attached repository'}</p>}
    {renaming && <RenameSessionDialog run={run} refresh={refresh} close={() => setRenaming(false)} />}
    {standalone || tab === 'activity' ? <div className="timeline" ref={timeline} aria-label={conversational ? 'Conversation' : 'Run activity'} tabIndex={0}
      onScroll={event => {
        const node = event.currentTarget;
        followLatest.current = node.scrollHeight - node.scrollTop - node.clientHeight < 54;
      }}>
        {!grouped.length && <p className="muted">Waiting for the agent’s first update…</p>}
        <RunLogEntries entries={grouped} agent={run.agent} useReference={!run.archivedAt && !busy ? reuseImage : undefined} />
      </div> : tab === 'github' ? <GitHubReviewPanel linkedUrl={run.githubPullRequest} archived={!!run.archivedAt}
        load={loadReview} link={linkReview} draft={draftReview} /> : <div className="diff-panel">
        <div className="diff-header"><div><strong>Working tree changes</strong><small title={run.worktree}>{run.worktree}</small></div>
          <button className="secondary" onClick={() => void loadDiff()}><RefreshCw size={15} /> Refresh</button></div>
        {diffError && <p role="alert" className="error">{diffError}</p>}
        {!diff && !diffError && <p className="muted">Loading diff…</p>}
        {run.workspaceMode === 'local' && <p className="muted">Compared with the starting commit. Includes changes made outside this run.</p>}
        {diff && !diff.patch && <p className="muted">No file changes since the starting commit.</p>}
        {diff?.patch && <DiffPatch patch={diff.patch} />}
        {diff?.truncated && <p className="muted">This preview is trimmed. Open the checkout to see the full diff.</p>}
      </div>}
      {(error || logError) && <p role="alert" className="error">{error || logError}</p>}
      {run.archivedAt ? <div className="session-actions">
        <span className="muted">Archived session</span>
        <button className="secondary" disabled={busy} onClick={() => void act('', { archived: false }, 'PATCH')}><ArchiveRestore size={16} /> Restore</button>
      </div> : <form className="composer" onSubmit={event => {
        event.preventDefault();
        if (!busy && followup.trim()) void act('follow-up', { prompt: followup, model: new FormData(event.currentTarget).get('model') ?? undefined });
      }}>
        {run.queued && <p className="queued"><Clock size={14} /> Follow-up queued · {run.queued}</p>}
        <div className="message-box">
          <label className="sr-only" htmlFor={followupId}>Send a follow-up</label>
          <textarea id={followupId} ref={composer} value={followup} onChange={event => setFollowup(event.target.value)} rows={1} maxLength={16000}
            placeholder={conversational ? `Message ${names[run.agent]}…` : run.status === 'running' ? 'Send a follow-up…' : 'Continue this run…'}
            onKeyDown={submitMessageOnEnter} />
          <div className="message-toolbar">
            {run.agent === 'codex' && <ReferencePicker compact value={references} change={setReferences} disabled={busy} />}
            {run.status !== 'running' && <div className="message-session-actions">
              {needsAttention(run) && <button type="button" className="icon-button" title="Mark reviewed" aria-label="Mark reviewed"
                disabled={busy} onClick={() => void act('review')}><Check size={15} /></button>}
              <button type="button" className="icon-button" title="Archive session" aria-label="Archive session"
                disabled={busy} onClick={() => void act('', { archived: true }, 'PATCH')}><Archive size={15} /></button>
            </div>}
            <div className="message-actions">
              <ModelField compact agent={run.agent} model={run.queuedModel ?? run.model} disabled={busy}
                geminiBackend={run.geminiBackend} geminiModels={geminiModels} />
              {run.status === 'running' && <button type="button" className="icon-button stop-button" disabled={busy}
                onClick={() => void act('stop')} aria-label="Stop run" title="Stop run"><Square size={13} /></button>}
              <button type="submit" className="primary message-send" disabled={busy || !followup.trim()}
                aria-label={run.status === 'running' ? 'Queue follow-up' : 'Send follow-up'}
                title={run.status === 'running' ? 'Queue follow-up' : 'Send follow-up'}><ArrowUp size={17} /></button>
            </div>
          </div>
        </div>
        {run.status === 'running' && run.sessionId && followup.trim() && !references.length && <button type="button" className="text-button composer-extra"
          disabled={busy} onClick={event => {
            const form = event.currentTarget.form;
            if (form?.reportValidity()) void act('redirect', { prompt: followup, model: new FormData(form).get('model') ?? undefined });
          }}>Interrupt and steer</button>}
      </form>}
  </div>;
}

function SmokePanel() {
  const [runner, setRunner] = useState<{ checkout: string; url: string }>();
  const [url, setUrl] = useState(window.location.origin + '/');
  const [steps, setSteps] = useState(() => JSON.stringify(dashboardSmokePlan.steps, null, 2));
  const [result, setResult] = useState<SmokeResult>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  useEffect(() => {
    const controller = new AbortController();
    api<{ checkout: string; url: string }>('/smoke', undefined, 'GET', controller.signal).then(setRunner)
      .catch(err => { if (!controller.signal.aborted) setError(err.message); });
    return () => controller.abort();
  }, []);

  async function run(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setBusy(true);
    setError('');
    setResult(undefined);
    try {
      let planSteps: unknown;
      try { planSteps = JSON.parse(steps); }
      catch { throw new Error('Enter the test steps as a valid JSON array.'); }
      setResult(await api('/smoke', { url, steps: planSteps }));
    } catch (err) { setError((err as Error).message); }
    finally { setBusy(false); }
  }

  function loadExample(example: typeof dashboardSmokePlan) {
    setUrl(runner?.url ?? window.location.origin + '/');
    setSteps(JSON.stringify(example.steps, null, 2));
    setResult(undefined);
    setError('');
  }

  return <>
    <div className="page-heading">
      <div><h1>Smoke test</h1><p>Run browser checks against any local web app.</p></div>
    </div>
    <section className="panel smoke-panel" aria-label="Smoke test setup and results">
      {runner && <dl><dt>Dashboard runner checkout</dt><dd><code>{runner.checkout}</code></dd></dl>}
      <form className="modal-form" onSubmit={run}>
        <label>Target URL<input type="url" value={url} required disabled={busy}
          onChange={event => setUrl(event.target.value)} /></label>
        <div className="project-actions">
          <button type="button" className="secondary" disabled={busy} onClick={() => loadExample(dashboardSmokePlan)}>Dashboard example</button>
          <button type="button" className="secondary" disabled={busy} onClick={() => loadExample(backgroundSmokePlan)}>Background slider example</button>
        </div>
        <label>Test steps<textarea value={steps} rows={12} spellCheck={false} disabled={busy}
          onChange={event => setSteps(event.target.value)} /></label>
        <p className="form-note">Use CSS selectors with visible, hidden, enabled, click, press, fill, text, value, or attribute steps.</p>
        <button className="primary" disabled={busy}>
          {busy ? <LoaderCircle className="spin" size={17} /> : <FlaskConical size={17} />}
          {busy ? 'Checking…' : 'Run smoke test'}
        </button>
      </form>
      {error && <p className="error" role="alert">{error}</p>}
      {result && <>
        <p role="status"><strong>{result.passed ? 'Passed' : 'Failed'}</strong> · {result.detail}</p>
        {!!result.steps.length && <ol>{result.steps.map((step, index) => <li key={index}>
          <strong>{step.passed ? 'Passed' : 'Failed'}</strong> · {step.action} <code>{step.selector}</code>
        </li>)}</ol>}
        {result.screenshot && <img src={`data:image/jpeg;base64,${result.screenshot}`}
          alt="Screenshot of the target page at the end of the smoke test" />}
      </>}
    </section>
  </>;
}

function ComparisonDiff({ run }: { run: Run }) {
  const [diff, setDiff] = useState<Diff>();
  const [error, setError] = useState('');
  const [reload, setReload] = useState(0);
  useEffect(() => {
    const controller = new AbortController();
    setError('');
    void api<Diff>(`/runs/${run.id}/diff`, undefined, undefined, controller.signal).then(setDiff).catch((error: Error) => {
      if (!controller.signal.aborted) setError(error.message);
    });
    return () => controller.abort();
  }, [run.id, run.updated, reload]);

  return <>
    <div className="diff-header"><h3>Changes from base</h3>
      <button type="button" className="secondary" onClick={() => setReload(value => value + 1)}><RefreshCw size={14} /> Refresh diff</button>
    </div>
    {error ? <p className="error" role="alert">{error}</p> : !diff ? <p className="muted">Loading diff…</p>
      : diff.patch ? <DiffPatch patch={diff.patch} /> : <p className="muted">No file changes since the starting commit.</p>}
    {diff?.truncated && <p className="muted">This preview is trimmed. Open the checkout to see the full diff.</p>}
  </>;
}

function ApplyComparisonDialog({ comparison, agent, onClose, onApplied }: {
  comparison: Comparison; agent: ComparisonAgent; onClose: () => void;
  onApplied: (result: { target: BranchCheckout; files: string[] }) => void;
}) {
  const [targets, setTargets] = useState<BranchCheckout[]>();
  const [path, setPath] = useState('');
  const [preview, setPreview] = useState<BranchApplyPreview>();
  const [busy, setBusy] = useState<'preview' | 'apply'>();
  const [error, setError] = useState('');
  const endpoint = `/comparisons/${comparison.id}`;
  useEffect(() => {
    const controller = new AbortController();
    void api<{ targets: BranchCheckout[]; preferredPath: string }>(endpoint + '/apply-targets', undefined, undefined, controller.signal)
      .then(({ targets, preferredPath }) => {
        setTargets(targets);
        setPath(targets.find(target => target.path === preferredPath)?.path ?? (targets.length === 1 ? targets[0].path : ''));
      })
      .catch((error: Error) => { if (!controller.signal.aborted) setError(error.message); });
    return () => controller.abort();
  }, [endpoint]);

  async function getPreview(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!path || busy) return;
    setBusy('preview');
    setError('');
    setPreview(undefined);
    try { setPreview(await api<BranchApplyPreview>(endpoint + '/apply-preview', { agent, path })); }
    catch (error) { setError((error as Error).message); }
    finally { setBusy(undefined); }
  }

  async function apply() {
    if (!preview?.token || busy) return;
    setBusy('apply');
    setError('');
    try {
      const result = await api<{ target: BranchCheckout; files: string[] }>(endpoint + '/apply', { agent, path, token: preview.token });
      onApplied(result);
    } catch (error) {
      setError((error as Error).message);
      setPreview(undefined);
    } finally { setBusy(undefined); }
  }

  return <Modal className="branch-apply-dialog" title={`Apply ${names[agent]} changes`} onClose={() => { if (!busy) onClose(); }}>
    <form className="modal-form" onSubmit={getPreview}>
      {!targets && !error && <p role="status" className="muted">Loading branch checkouts…</p>}
      {targets && (targets.length ? <>
        <label>Target branch checkout<select value={path} required disabled={!!busy} onChange={event => {
          setPath(event.target.value);
          setPreview(undefined);
          setError('');
        }}>
          <option value="" disabled>Choose a branch checkout</option>
          {targets.map(target => <option key={target.path} value={target.path}>{target.branch} · {target.path}</option>)}
        </select></label>
        <p className="form-note">Applying stages the run’s changes in the selected checkout for you to commit.</p>
        <button className="secondary branch-preview-button" type="submit" disabled={!path || !!busy}>
          {busy === 'preview' ? <LoaderCircle className="spin" size={16} /> : <GitBranch size={16} />}
          {busy === 'preview' ? 'Checking patch…' : preview ? 'Refresh preview' : 'Preview changes'}
        </button>
      </> : <p className="muted">No branch checkouts are available for this repository.</p>)}
    </form>
    {preview && <section aria-label="Patch preview" className="branch-preview">
      <h3>{preview.files.length ? `${preview.files.length} ${preview.files.length === 1 ? 'file' : 'files'} to apply` : 'No changes to apply'}</h3>
      <p className="muted">Target <strong>{preview.target.branch}</strong> at <code title={preview.head}>{preview.head.slice(0, 12)}</code></p>
      {preview.overlaps.length > 0 && <div className="error" role="alert"><strong>Overlapping local edits</strong>
        <ul>{preview.overlaps.map(path => <li key={path}><code>{path}</code></li>)}</ul>
      </div>}
      {preview.conflicts.length > 0 && <div className="error" role="alert"><strong>Git conflicts</strong>
        <pre>{preview.conflicts.join('\n')}</pre>
      </div>}
      {preview.token && <p className="muted" role="status">Git check passed. No overlapping local edits.</p>}
      {preview.patch && <DiffPatch patch={preview.patch} />}
    </section>}
    {error && <p className="error branch-preview" role="alert">{error}</p>}
    <div className="modal-actions branch-preview-actions">
      <button type="button" className="secondary" onClick={onClose} disabled={!!busy}>Cancel</button>
      <button type="button" className="primary" onClick={() => void apply()} disabled={!preview?.token || !!busy}>
        {busy === 'apply' && <LoaderCircle className="spin" size={16} />}
        {busy === 'apply' ? 'Applying…' : 'Apply and stage'}
      </button>
    </div>
  </Modal>;
}

function ComparisonRunLog({ run, revision }: { run: Run; revision: number }) {
  const { entries, error } = useRunLogs(run.id, revision);
  const timeline = useRef<HTMLDivElement>(null);
  const followLatest = useRef(true);
  useEffect(() => {
    if (timeline.current && followLatest.current) timeline.current.scrollTop = timeline.current.scrollHeight;
  }, [entries]);

  return <section className="comparison-run-log">
    <h3>Run log</h3>
    {error && <p className="error" role="alert">{error}</p>}
    <div className="timeline" ref={timeline} role="region" tabIndex={0} aria-label={`${names[run.agent]} run log`}
      onScroll={event => {
        const node = event.currentTarget;
        followLatest.current = node.scrollHeight - node.scrollTop - node.clientHeight < 54;
      }}>
      {!entries.length && !error && <p className="muted">{run.status === 'running' ? 'Waiting for the first update…' : 'No log entries yet.'}</p>}
      <RunLogEntries entries={entries} agent={run.agent} />
    </div>
  </section>;
}

function ComparisonSide({ agent, run, revision, result, checkedAt, openRun, selectApply, checking }: {
  agent: ComparisonAgent; run?: Run; result?: CommandSmokeResult; checkedAt?: number; openRun: (run: Run) => void;
  selectApply: (agent: ComparisonAgent) => void; checking: boolean; revision: number;
}) {
  return <section className="panel comparison-side" aria-label={names[agent]}>
    <div className="panel-head"><div><AgentIcon agent={agent} small /><h2>{names[agent]}</h2>
      {run && <StatusChip status={run.status} label={runStatusLabel(run)} />}</div>
      {run && <div className="comparison-side-actions">
        <button type="button" className="secondary" onClick={() => openRun(run)}>Open run</button>
        <button type="button" className="secondary" disabled={checking || run.status === 'running'}
          onClick={() => selectApply(agent)}>Apply to branch</button>
      </div>}
    </div>
    <div className="comparison-side-body">
      {run ? <p className="muted"><strong>{run.model || 'Provider default'}</strong> · <code>{run.worktree}</code></p>
        : <p className="muted">This run is in Trash.</p>}
      {run && <ComparisonRunLog key={run.id} run={run} revision={revision} />}
      <h3>Smoke test</h3>
      {result ? <>
        <StatusChip status={result.passed ? 'review' : 'failed'} label={result.passed ? 'Passed' : 'Failed'} />
        <p>{result.detail} <span className="muted">{(result.durationMs / 1000).toFixed(1)}s</span></p>
        {checkedAt && <p className="muted">Checked {new Date(checkedAt).toLocaleString()}</p>}
        {result.output && <details className="comparison-output" open><summary>Command output</summary><pre tabIndex={0}
          aria-label={`${names[agent]} smoke test output`}>{result.output}</pre></details>}
        {result.truncated && <p className="muted">Showing the end of the command output.</p>}
      </> : <p className="muted">No smoke test result yet.</p>}
      {run && (run.status === 'running' ? <p className="muted">Changes will appear when this turn ends.</p> : <ComparisonDiff run={run} />)}
    </div>
  </section>;
}

function ComparisonDetail({ comparison, runs, revision, openRun, refresh }: {
  comparison: State['comparisons'][number]; runs: Run[]; revision: number; openRun: (run: Run) => void; refresh: () => Promise<void>;
}) {
  const [smoke, setSmoke] = useState<ComparisonSmoke | null>();
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');
  const [applyAgent, setApplyAgent] = useState<ComparisonAgent>();
  const [applied, setApplied] = useState('');
  const endpoint = `/comparisons/${comparison.id}/smoke`;
  useEffect(() => {
    if (comparison.checking) return;
    const controller = new AbortController();
    void api<{ smoke: ComparisonSmoke | null }>(endpoint, undefined, undefined, controller.signal)
      .then(({ smoke }) => setSmoke(smoke))
      .catch((error: Error) => {
        if (!controller.signal.aborted) { setError(error.message); setSmoke(previous => previous ?? null); }
      });
    return () => controller.abort();
  }, [endpoint, comparison.checking]);

  const pair = {
    claude: runs.find(run => run.id === comparison.runs.claude),
    codex: runs.find(run => run.id === comparison.runs.codex),
  };
  const checking = saving || comparison.checking;
  const missing = !pair.claude || !pair.codex;
  const agentsWorking = pair.claude?.status === 'running' || pair.codex?.status === 'running';
  async function check(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (checking || missing || agentsWorking) return;
    const form = new FormData(event.currentTarget);
    const args = String(form.get('args')).split('\n').filter(Boolean);
    setSaving(true);
    setError('');
    try {
      const { smoke } = await api<{ smoke: ComparisonSmoke }>(endpoint, { program: form.get('program'), args });
      setSmoke(smoke);
      await refresh();
    } catch (error) { setError((error as Error).message); }
    finally { setSaving(false); }
  }

  return <>
    {applied && <p className="comparison-applied" role="status">{applied}</p>}
    <section className="panel comparison-setup" aria-label="Comparison setup">
      <p>Base commit <code>{comparison.base}</code></p>
      <details><summary>Shared prompt</summary><p className="comparison-prompt">{comparison.task}</p></details>
      {smoke !== undefined && <form className="comparison-smoke-form" onSubmit={check}>
        <label>Smoke test program<input name="program" placeholder="npm" defaultValue={smoke?.program} maxLength={4096} required disabled={checking} /></label>
        <label>Arguments <span className="muted">(one per line)</span>
          <textarea name="args" rows={2} placeholder={'run\nsmoke'} defaultValue={smoke?.args.join('\n')} disabled={checking} /></label>
        <button type="submit" className="primary" disabled={checking || missing || agentsWorking}>
          {checking ? <LoaderCircle className="spin" size={16} /> : <FlaskConical size={16} />}
          {checking ? 'Running smoke tests…' : 'Run smoke tests'}
        </button>
      </form>}
      <p className="muted form-note" role="status">{checking ? 'Running the same command in each worktree, Claude first.' :
        missing ? 'Restore both runs to run smoke tests.' : agentsWorking ? 'Smoke tests are available once both agents stop working.' :
          'The command runs in each worktree with a 60-second limit per checkout.'}</p>
      {error && <p className="error" role="alert">{error}</p>}
    </section>
    <div className="comparison-columns">
      {comparisonAgents.map(agent => <ComparisonSide key={agent} agent={agent} run={pair[agent]} revision={revision} result={smoke?.results[agent]}
        checkedAt={smoke?.at} openRun={openRun} selectApply={setApplyAgent} checking={checking} />)}
    </div>
    {applyAgent && <ApplyComparisonDialog comparison={comparison} agent={applyAgent} onClose={() => setApplyAgent(undefined)}
      onApplied={({ target, files }) => {
        setApplied(`Staged ${files.length} ${files.length === 1 ? 'file' : 'files'} from ${names[applyAgent]} on ${target.branch} in ${target.path}.`);
        setApplyAgent(undefined);
        void refresh();
      }} />}
  </>;
}

function App() {
  const [data, setData] = useState<State>();
  const [page, setPage] = useState<Page>('overview');
  const [showNotifications, setShowNotifications] = useState(false);
  const handledLink = useRef(false);
  const [projectFilters, setProjectFilters] = useState(defaultFilters);
  const [workspace, setWorkspace] = useState(restoreWorkspace);
  const [inboxReviewId, setInboxReviewId] = useState<string>();
  const [attachRunId, setAttachRunId] = useState<string>();
  const [comparisonId, setComparisonId] = useState<string>();
  const [dialog, setDialog] = useState<Dialog>();
  const [catchUpDraft, setCatchUpDraft] = useState<CatchUpItem>();
  const [catchUpDone, setCatchUpDone] = useState(restoreDone);
  useEffect(() => {
    try { localStorage.setItem(catchUpStorageKey, JSON.stringify(catchUpDone)); } catch { /* Retain state in memory. */ }
  }, [catchUpDone]);
  const [jiraRunTicket, setJiraRunTicket] = useState<JiraIssueDraft>();
  const [chosenAgent, setChosenAgent] = useState<Agent>('codex');
  const [references, setReferences] = useState<Reference[]>([]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [loadError, setLoadError] = useState('');
  const [revision, setRevision] = useState(0);
  const refreshing = useRef(false);
  const pending = useRef(false);
  const inboxReviewBox = useRef<HTMLElement>(null);

  useEffect(() => {
    try { localStorage.setItem(workspaceStorageKey, JSON.stringify(workspace)); }
    catch { /* Keep the layout in memory when browser storage is unavailable. */ }
  }, [workspace]);

  async function refresh() {
    if (refreshing.current) { pending.current = true; return; }
    refreshing.current = true;
    try {
      do {
        pending.current = false;
        setData(await api<State>('/state'));
        setLoadError('');
        setRevision(previous => previous + 1);
      } while (pending.current);
    } catch (err) { setLoadError((err as Error).message); }
    finally { refreshing.current = false; }
  }
  useEffect(() => {
    void refresh();
    const stream = new EventSource('/api/events');
    stream.addEventListener('update', () => void refresh());
    const timer = window.setInterval(() => void refresh(), 45_000);
    return () => { stream.close(); clearInterval(timer); };
  }, []);

  const attention = data?.runs.filter(needsAttention) ?? [];
  const projectSessions: ProjectSession[] = [...data?.runs ?? [], ...data?.nativeSessions ?? []];
  const sessionsById = new Map(projectSessions.map(session => [session.id, session]));
  const visiblePanels = workspace.panels.flatMap(panel => {
    const session = sessionsById.get(panel.sessionId);
    return session ? [{ ...panel, session }] : [];
  });
  const activePanel = visiblePanels.find(panel => panel.sessionId === workspace.activeId) ?? visiblePanels[0];
  const nativeReviews = data?.nativeReviews ?? [];
  const nativeById = new Map(data?.nativeSessions?.map(session => [session.id, session]));
  const inboxEntries: InboxEntry[] = [
    ...attention.map((run): InboxEntry => ({ kind: 'run', run })),
    ...nativeReviews.flatMap((review): InboxEntry[] => {
      const session = nativeById.get(review.sessionId);
      return !review.reviewedAt && session ? [{ kind: 'native', session, review }] : [];
    }),
  ];
  const entryTime = (entry: InboxEntry) => entry.kind === 'native' ? entry.review.at : entry.run.updated;
  inboxEntries.sort((left, right) => entryTime(right) - entryTime(left));
  const selectedReview = nativeReviews.find(review => review.id === inboxReviewId);
  const reviewSession = selectedReview && nativeById.get(selectedReview.sessionId);
  const readyForReview = inboxEntries.find(entry => entry.kind === 'native' || entry.run.status === 'review');
  const isSessionPage = page === 'overview' || page === 'runs' || page === 'projects';
  const comparison = data?.comparisons.find(item => item.id === comparisonId) ?? data?.comparisons[0];
  const unavailableComparisonAgents = comparisonAgents.filter(agent =>
    !data?.providers[agent].installed || data.providers[agent].auth === 'sign-in-required');

  function go(next: Page) { setPage(next); setError(''); }
  function removePanels(ids: Set<string>) {
    setWorkspace(previous => {
      const panels = previous.panels.filter(panel => !ids.has(panel.sessionId));
      if (panels.length === previous.panels.length) return previous;
      const index = previous.panels.findIndex(panel => panel.sessionId === previous.activeId);
      const activeId = previous.activeId && ids.has(previous.activeId)
        ? panels[Math.min(index, panels.length - 1)]?.sessionId : previous.activeId;
      return { panels, activeId };
    });
  }
  function onTrash(target: TrashTarget) {
    const ids = new Set(target.kind === 'chat' ? [target.id]
      : projectSessions.filter(session => session.projectId === target.id).map(session => session.id));
    removePanels(ids);
    if (reviewSession && ids.has(reviewSession.id)) setInboxReviewId(undefined);
  }
  function openRun(run: ProjectSession, placement: Placement = 'replace', tab?: ActivityTab) {
    if (!isSessionPage) go(!isNativeSession(run) && (run.base === null || run.chatCwd) ? 'runs' : 'overview');
    const nextTab = !isNativeSession(run) && run.base === null ? 'activity' : tab;
    setWorkspace(previous => {
      const existing = previous.panels.find(panel => panel.sessionId === run.id);
      if (existing) return {
        panels: previous.panels.map(panel => panel === existing
          ? { ...panel, tab: nextTab ?? panel.tab, collapsed: false } : panel),
        activeId: run.id,
      };
      const panels = [...previous.panels];
      const current = panels.findIndex(panel => panel.sessionId === previous.activeId && sessionsById.has(panel.sessionId));
      const index = current >= 0 ? current : panels.findIndex(panel => sessionsById.has(panel.sessionId));
      panels.splice(Math.max(0, index), index >= 0 && placement === 'replace' ? 1 : 0,
        { sessionId: run.id, tab: nextTab ?? 'activity' });
      return { panels, activeId: run.id };
    });
    requestAnimationFrame(() => document.getElementById(sessionPanelId(run.id))?.scrollIntoView({ block: 'nearest' }));
  }
  function updatePanel(sessionId: string, update: (panel: SessionPanel) => SessionPanel) {
    setWorkspace(previous => ({ ...previous, panels: previous.panels.map(panel =>
      panel.sessionId === sessionId ? update(panel) : panel) }));
  }
  function openInboxEntry(entry: InboxEntry, review = false) {
    if (entry.kind === 'run') {
      openRun(entry.run, 'replace', review ? 'diff' : undefined);
      return;
    }
    go('inbox');
    setInboxReviewId(entry.review.id);
    if (window.matchMedia('(max-width: 790px)').matches) {
      requestAnimationFrame(() => inboxReviewBox.current?.scrollIntoView({ block: 'start' }));
    }
  }
  useEffect(() => {
    if (!data || handledLink.current) return;
    const params = new URLSearchParams(window.location.search);
    const reviewId = params.get('review');
    const sessionId = params.get('run') ?? params.get('session');
    if ((reviewId || params.has('session')) && data.nativeSessionsLoading) return;
    handledLink.current = true;
    if (params.get('notifications') === '1') {
      go('inbox');
      setShowNotifications(true);
    } else if (reviewId) {
      const review = data.nativeReviews.find(review => review.id === reviewId);
      const session = review && nativeById.get(review.sessionId);
      if (review && session) openInboxEntry({ kind: 'native', session, review });
      else { go('inbox'); setError('This diff is no longer available.'); }
    } else if (sessionId) {
      const session = sessionsById.get(sessionId);
      if (session) openRun(session, 'replace', params.get('view') === 'diff' ? 'diff' : 'activity');
      else { go('inbox'); setError('This run is no longer available.'); }
    }
  }, [data]);

  function showDialog(name: Dialog) { setError(''); setDialog(name); }
  function newSession(mode: 'run' | 'chat', ticket?: JiraIssueDraft, item?: CatchUpItem) {
    setCatchUpDraft(item);
    setJiraRunTicket(ticket);
    setReferences([]);
    setChosenAgent(agents.find(candidate => data?.providers[candidate]?.auth === 'signed-in') ?? 'codex');
    showDialog(mode);
  }
  function closeDialog() {
    if (busy) return;
    setJiraRunTicket(undefined);
    setCatchUpDraft(undefined);
    setDialog(undefined);
    setError('');
  }

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = new FormData(event.currentTarget);
    setBusy(true);
    setError('');
    try {
      if (dialog === 'project') {
        await api('/projects', { path: form.get('path'), name: form.get('name') });
        await refresh();
        setDialog(undefined);
      } else if (dialog === 'mcp') {
        await api('/mcps', { name: form.get('name'), url: form.get('url'), tokenEnv: form.get('tokenEnv') });
        await refresh();
        setDialog(undefined);
      } else if (dialog === 'attach') {
        const chat = data?.runs.find(run => run.id === attachRunId && run.base === null);
        if (!chat) throw new Error('Open a standalone chat to attach a repository.');
        await api<Run>('/runs/' + chat.id + '/repository', { repositoryPath: form.get('path') });
        await refresh();
        setDialog(undefined);
      } else if (dialog === 'comparison') {
        const comparison = await api<Comparison>('/comparisons', {
          repositoryPath: form.get('path'), task: form.get('task'), mcpIds: form.getAll('mcps'),
          claudeModel: form.get('claudeModel') ?? undefined, codexModel: form.get('codexModel') ?? undefined,
        });
        setComparisonId(comparison.id);
        await refresh();
        setDialog(undefined);
        go('comparisons');
      } else {
        const uploaded = chosenAgent === 'codex' ? await uploadReferences(references) : [];
        setReferences(uploaded);
        const ticket = dialog === 'run' ? jiraRunTicket : undefined;
        const task = form.get('task');
        const instructions = typeof task === 'string' ? task.trim() : '';
        const run = await api<Run>(dialog === 'chat' ? '/chats' : '/runs', {
          agent: chosenAgent, ...(dialog === 'run' ? {
            repositoryPath: form.get('path'), workspaceMode: form.get('workspaceMode'), allowGitWrites: form.has('allowGitWrites'),
            jiraIssueUrl: ticket?.url ?? catchUpDraft?.jiraTicketUrl ?? (catchUpDraft?.source === 'jira' ? catchUpDraft.contextUrl : undefined),
            githubPullRequestUrl: catchUpPullUrl(catchUpDraft),
          } : {}),
          model: form.get('model') ?? undefined,
          task: ticket ? ticket.task + jiraRunInstructions + (instructions || 'Implement this Jira ticket in the selected repository.') : task,
          mcpIds: form.getAll('mcps'), references: uploaded.map(reference => reference.id),
        });
        await refresh();
        setJiraRunTicket(undefined);
        if (catchUpDraft) setCatchUpDone(previous => ({ ...previous, [catchUpDraft.id]: catchUpDraft.updated }));
        setCatchUpDraft(undefined);
        setDialog(undefined);
        openRun(run, form.get('placement') === 'replace' ? 'replace' : 'above');
      }
    } catch (err) { setError((err as Error).message); }
    finally { setBusy(false); }
  }
  async function checkAgents() {
    setBusy(true);
    setError('');
    try { await api('/providers/refresh', {}); await refresh(); }
    catch (err) { setError((err as Error).message); }
    finally { setBusy(false); }
  }

  return <div className="app">
    <header className="topbar">
      <nav aria-label="Main navigation">
        {nav.map(({ id, label, icon: Icon }) => <button key={id}
          className={page === id ? 'current' : ''} aria-current={page === id ? 'page' : undefined} onClick={() => go(id)}>
          <Icon size={18} /><span>{label}</span>{id === 'inbox' && inboxEntries.length > 0 && <span className="nav-count">{inboxEntries.length}</span>}
        </button>)}
      </nav>
      <div className="new-session-actions">
        <button className="secondary new-chat" disabled={!data} onClick={() => newSession('chat')}><MessageSquare size={17} /> New chat</button>
        <button className="primary new-run" disabled={!data} onClick={() => newSession('run')}><Plus size={19} /> New run</button>
      </div>
    </header>
    <Backgrounds>{data && <RunningAgents sessions={projectSessions} nativeTurns={data.nativeTurns} />}</Backgrounds>
    <main className={page === 'overview' ? 'main-overview' : 'main-subpage'}>
      <div className={page === 'overview' ? 'content overview-content' :
        page === 'comparisons' ? 'content subpage-content comparisons-content' : 'content subpage-content'}>
        {loadError && <p role="alert" className="error page-error">{loadError} <button onClick={() => void refresh()}>Retry</button></p>}
        {!data && !loadError && <div className="loading"><LoaderCircle className="spin" size={22} /> Connecting to your local runner…</div>}
        {data && isSessionPage ? <>
            {page !== 'overview' && <div className="page-heading">
              {page === 'runs' ? <div><h1>Sessions</h1><p>Standalone chats and sessions by project.</p></div>
                : <div><h1>Projects</h1><p>Browse agent chats by repository or working folder.</p></div>}
              <div className="project-actions">
                <button className="secondary" onClick={() => go('trash')}><Trash2 size={16} /> Trash</button>
                {page === 'projects' && <button className="secondary" onClick={() => showDialog('project')}><Plus size={17} /> Add project</button>}
              </div>
            </div>}
            <div className={page === 'overview' ? 'dashboard-grid session-layout' : 'project-review-grid session-layout'}>
              <section className="panel project-panel" aria-label="Projects">
                {page === 'overview' && <div className="panel-head"><div><FolderGit2 size={19} /><h2>Projects</h2></div>
                  <button className="icon-button" aria-label="Add project" title="Add project" onClick={() => showDialog('project')}><Plus size={17} /></button>
                </div>}
                <ProjectSessions projects={data.projects} sessions={projectSessions} workspaceRoot={data.workspaceRoot} onTrash={onTrash}
                  selected={activePanel?.session} open={openRun} openAbove={run => openRun(run, 'above')}
                  refresh={refresh} loading={data.nativeSessionsLoading} filters={page !== 'overview' ? projectFilters : undefined}
                  setFilters={setProjectFilters} />
              </section>
              {page === 'overview' && <section className="panel inbox-panel" aria-label="Inbox">
                <div className="panel-head"><div><Inbox size={19} /><h2>Inbox</h2>{inboxEntries.length > 0 && <span className="nav-count">{inboxEntries.length}</span>}</div>
                  <div><button className="icon-button" aria-label="Notifications" title="Notifications" onClick={() => setShowNotifications(true)}><Bell size={17} /></button>
                    {inboxEntries.length > 4 && <button className="icon-button" aria-label="View all inbox items" onClick={() => go('inbox')}><ChevronRight size={17} /></button>}
                  </div>
                </div>
                <div className="inbox-body"><InboxRows entries={inboxEntries.slice(0, 4)} open={openInboxEntry} projects={data.projects} compact /></div>
                {readyForReview && <div className="inbox-footer"><button className="secondary review-button" onClick={() => openInboxEntry(readyForReview, true)}>
                  <GitPullRequest size={18} /> Review diff <ChevronRight size={17} />
                </button></div>}
              </section>}
              <div className="session-panels" aria-label="Agent panels">
                {visiblePanels.map(({ session, tab, collapsed = false }) => {
                  const native = isNativeSession(session);
                  const nativeTurn = native ? data.nativeTurns?.[session.id] : undefined;
                  const project = data.projects.find(project => project.id === session.projectId);
                  const active = activePanel?.sessionId === session.id;
                  const bodyId = sessionPanelId(session.id) + '-body';
                  return <section key={session.id} id={sessionPanelId(session.id)} className="panel activity-panel"
                    data-active={active} data-collapsed={collapsed} aria-label={`${names[session.agent]} · ${session.title}`}>
                    <div className="panel-head activity-head">
                      <div><h2><button type="button" className="panel-select" title="Select this panel for the next session" aria-pressed={active}
                        aria-label={`Select panel for ${session.title}`} onClick={() => setWorkspace(previous => ({ ...previous, activeId: session.id }))}>
                        <AgentIcon agent={session.agent} small />{names[session.agent]}
                      </button></h2>
                        {native ? <WorkspaceSummary key={session.cwd} endpoint={`/native-sessions/${encodeURIComponent(session.id)}/workspace`} />
                          : session.base !== null && <WorkspaceSummary key={session.worktree} endpoint={`/runs/${session.id}/workspace`} worktree={session.worktree} />}
                        {collapsed && <span className="collapsed-session-title" title={session.title}>{session.title}</span>}
                        {native ? <NativeStatusChip turn={nativeTurn} /> : <StatusChip status={session.status} label={runStatusLabel(session)} />}
                      </div>
                      <div>
                        <button type="button" className="icon-button" title={collapsed ? 'Expand panel' : 'Collapse panel'}
                          aria-label={`${collapsed ? 'Expand' : 'Collapse'} panel for ${session.title}`}
                          aria-expanded={!collapsed} aria-controls={bodyId}
                          onClick={() => updatePanel(session.id, panel => ({ ...panel, collapsed: !panel.collapsed }))}>
                          {collapsed ? <ChevronRight size={19} /> : <ChevronDown size={19} />}
                        </button>
                        <button className="icon-button" title="Close panel" aria-label={`Close panel for ${session.title}`}
                          onClick={() => removePanels(new Set([session.id]))}><X size={19} /></button>
                      </div>
                    </div>
                    <div id={bodyId} className="session-panel-body" hidden={collapsed}>
                      {native ? <NativeSessionDetail session={session} activeTurn={nativeTurn} geminiModels={data.providers.gemini.models}
                        reviews={nativeReviews.filter(review => review.sessionId === session.id)} refresh={refresh} project={project}
                        expand={page === 'overview' ? () => go('projects') : undefined} />
                        : <RunDetail run={session} revision={revision} tab={tab} refresh={refresh} repositoryName={project?.name}
                          geminiModels={data.providers.gemini.models}
                          attach={() => { setAttachRunId(session.id); showDialog('attach'); }}
                          setTab={tab => updatePanel(session.id, panel => ({ ...panel, tab }))} />}
                    </div>
                  </section>;
                })}
                {!visiblePanels.length && <section className="panel activity-panel session-placeholder" aria-label="Agent activity">
                  <div className="panel-head"><div><Activity size={19} /><h2>Activity</h2></div></div>
                  <div className="empty activity-empty"><span className="empty-icon"><Activity size={22} /></span>
                    <strong>Select a session</strong><p>Click a session to open it, or use its plus button to open a panel above.</p>
                  </div>
                </section>}
              </div>
            </div>
          </> : data && page === 'inbox' ? <>
            <div className="page-heading"><div><h1>Inbox</h1><p>Answer questions, investigate failures, and review results.</p></div>
              <button className="secondary" onClick={() => setShowNotifications(true)}><Bell size={17} /> Notifications</button></div>
            <div className={reviewSession ? 'project-review-grid' : undefined}>
              <section className="panel project-panel" aria-label="Inbox items">
                <div className="inbox-body"><InboxRows entries={inboxEntries} open={openInboxEntry} projects={data.projects} /></div>
              </section>
              {selectedReview && reviewSession && <section className="panel inbox-review" ref={inboxReviewBox} aria-label="Follow-up diff">
                <div className="panel-head"><div><AgentIcon agent={reviewSession.agent} small /><h2 title={reviewSession.title}>{reviewSession.title}</h2></div>
                  <button className="icon-button" aria-label="Close diff review" onClick={() => setInboxReviewId(undefined)}><X size={19} /></button></div>
                <NativeDiffPanel key={selectedReview.id} path={'/native-sessions/' + encodeURIComponent(reviewSession.id)}
                  initialTurn={selectedReview.id} refresh={refresh} />
              </section>}
            </div>
          </> : data && page === 'comparisons' ? <>
            <div className="page-heading"><div><h1>Comparisons</h1><p>Review Claude and Codex runs from the same starting commit.</p></div>
              <button className="secondary" onClick={() => showDialog('comparison')}><Plus size={17} /> New comparison</button></div>
            {comparison ? <>
              <label className="comparison-picker">Comparison<select value={comparison.id} onChange={event => setComparisonId(event.target.value)}>
                {data.comparisons.map(item => <option key={item.id} value={item.id}>
                  {data.projects.find(project => project.id === item.projectId)?.name} · {item.task.split('\n')[0].slice(0, 75)} · {new Date(item.created).toLocaleString()}
                </option>)}
              </select></label>
              <ComparisonDetail key={comparison.id} comparison={comparison} runs={data.runs} revision={revision} openRun={openRun} refresh={refresh} />
            </> : <section className="panel"><div className="empty"><span className="empty-icon"><Columns2 size={22} /></span>
              <strong>No comparisons yet</strong><p>Start Claude and Codex in separate worktrees to compare their changes and smoke tests.</p></div></section>}
          </> : data && page === 'catch-up' ? <CatchUp load={loadCatchUp} loadRelations={loadCatchUpRelations} draft={item => newSession('run', undefined, item)} done={catchUpDone} setDone={setCatchUpDone} /> : page === 'smoke' ? <SmokePanel /> : page === 'jira' ? <JiraAssigned api={api} runs={data?.runs} openRun={openRun}
            runStatus={run => <StatusChip status={run.status} label={runStatusLabel(run)} />}
            startRun={data ? ticket => newSession('run', ticket) : undefined} /> : data && page === 'trash' ? <>
            <div className="page-heading"><div><h1>Trash</h1><p>Restore projects and chats to the dashboard.</p></div>
              <button className="secondary" onClick={() => go('projects')}><FolderGit2 size={16} /> Back to Projects</button></div>
            <TrashView items={data.trash ?? []} refresh={refresh} />
          </> : data && page === 'connections' ? <>
            <div className="page-heading"><div><h1>MCP connections</h1><p>Add remote MCP servers once and choose which ones each run can use.</p></div>
              <button className="secondary" onClick={() => showDialog('mcp')}><Plus size={17} /> Add connection</button></div>
            <section className="panel">{data.mcps.length ? data.mcps.map(server => <div className="resource-row" key={server.id}><Plug size={22} /><div><strong>{server.name}</strong><small>{server.url}{server.tokenEnv ? ' · ' + server.tokenEnv : ''}</small></div>
              <button className="icon-button" aria-label={`Remove ${server.name}`} onClick={async () => {
                setError('');
                try { await api('/mcps/' + server.id, undefined, 'DELETE'); await refresh(); }
                catch (err) { setError((err as Error).message); }
              }}><Trash2 size={17} /></button></div>)
              : <div className="empty"><span className="empty-icon"><Plug size={23} /></span><strong>No connections yet</strong><p>Add a Streamable HTTP MCP endpoint to share it across agents.</p></div>}</section>
          </> : null}
        {error && !dialog && <p className="error" role="alert">{error}</p>}
      </div>
    </main>

    {showNotifications && <NotificationsDialog close={() => setShowNotifications(false)} />}
    {dialog && data && <Modal title={dialog === 'comparison' ? 'Compare Claude and Codex' : dialog === 'run' ? (jiraRunTicket ? `Start a run for ${jiraRunTicket.key}` : 'Start a run') : dialog === 'chat' ? 'New chat' : dialog === 'attach'
      ? 'Attach a repository' : dialog === 'project' ? 'Add a project' : 'Add an MCP connection'}
      onClose={closeDialog}>
      <form key={dialog} className="modal-form" onSubmit={submit}>
        {dialog === 'project' ? <>
          <RepositoryPathField />
          <label>Display name <span className="muted">(optional)</span><input name="name" placeholder="My project" maxLength={80} /></label>
        </> : dialog === 'attach' ? <>
          <RunRepositoryField projects={data.projects} />
          <p className="form-note"><FolderGit2 size={16} /> The chat keeps its history and uses a separate worktree for repository changes.</p>
        </> : dialog === 'mcp' ? <>
          <label>Connection name<input name="name" placeholder="jira" pattern="[a-zA-Z0-9][a-zA-Z0-9_\x2D]{0,63}" required autoFocus /></label>
          <label>Streamable HTTP URL<input name="url" type="url" placeholder="https://example.com/mcp" required /></label>
          <label>Bearer token environment variable <span className="muted">(optional)</span><input name="tokenEnv" placeholder="JIRA_MCP_TOKEN" /></label>
          <p className="form-note"><Plug size={16} /> Save the variable name here. Set its value in the shell that starts the dashboard.</p>
        </> : dialog === 'comparison' ? <>
          <RunRepositoryField projects={data.projects} />
          <p className="form-note"><GitBranch size={16} /> Both runs use the repository’s current commit in separate worktrees.</p>
          {comparisonAgents.map(agent => <ModelField key={agent} agent={agent} disabled={busy}
            fieldName={`${agent}Model`} label={`${names[agent]} model`} />)}
          <label>Shared prompt<textarea name="task" rows={4} maxLength={runTaskLimit} required
            placeholder="Describe what both agents should do…" /></label>
          <button className="text-button agent-status-refresh" type="button" disabled={busy} onClick={() => void checkAgents()}><RefreshCw size={14} /> Refresh agent status</button>
          {unavailableComparisonAgents.map(agent => <p key={agent} className="form-note"><Terminal size={16} />
            {data.providers[agent].installed ? <>Sign in with <code>{listings[agent].command}</code> and refresh agent status.</>
              : <>{listings[agent].setup}, then refresh agent status.</>}</p>)}
        </> : <>
          {dialog === 'run' && !jiraRunTicket && !catchUpDraft && <button type="button" className="secondary" disabled={busy} onClick={() => showDialog('comparison')}>
            <Columns2 size={17} /> Compare Claude + Codex
          </button>}
          {jiraRunTicket && <p className="jira-run-ticket"><a href={jiraRunTicket.url} target="_blank" rel="noreferrer">{jiraRunTicket.key}</a> {jiraRunTicket.title}</p>}
          <fieldset><legend>Agent</legend><div className="agent-choices">{agents.map(agent => <button key={agent} type="button" aria-pressed={chosenAgent === agent}
            className={chosenAgent === agent ? 'chosen' : ''} onClick={() => setChosenAgent(agent)}><AgentIcon agent={agent} small />{names[agent]}</button>)}</div></fieldset>
          <button className="text-button agent-status-refresh" type="button" disabled={busy} onClick={() => void checkAgents()}><RefreshCw size={14} /> Refresh agent status</button>
          {!!visiblePanels.length && <label>Open in<select name="placement" defaultValue="above">
            <option value="above">New panel above the selected panel</option>
            <option value="replace">Replace the selected panel</option>
          </select></label>}
          <ModelField key={chosenAgent} agent={chosenAgent} disabled={busy}
            geminiBackend={data.providers.gemini.backend} geminiModels={data.providers.gemini.models} />
          {dialog === 'run' && <>
            <RunRepositoryField projects={data.projects} />
            <RunWorkspaceField agent={chosenAgent} />
          </>}
          <label>{jiraRunTicket ? <>Additional instructions <span className="muted">(optional)</span></> : dialog === 'run' ? 'Task' : 'Message'}
            <textarea name="task" rows={catchUpDraft ? 8 : 4} defaultValue={catchUpDraft ? catchUpTask(catchUpDraft) : undefined} maxLength={jiraRunTicket ? runTaskLimit - jiraRunTicket.task.length - jiraRunInstructions.length : runTaskLimit}
              placeholder={jiraRunTicket ? 'Add context or ask for a specific approach…' : dialog === 'run' ? 'Describe what the agent should do…' : `Message ${names[chosenAgent]}…`}
              required={!jiraRunTicket} autoFocus onKeyDown={dialog === 'chat' ? submitMessageOnEnter : undefined} /></label>
          {chosenAgent === 'codex' && <ReferencePicker value={references} change={setReferences} disabled={busy} />}
          {(!data.providers[chosenAgent].installed || data.providers[chosenAgent].auth === 'sign-in-required') &&
            <p className="form-note"><Terminal size={16} /> {data.providers[chosenAgent].installed ? <>Sign in with <code>{listings[chosenAgent].command}</code> and refresh agent status.</> : <>{listings[chosenAgent].setup}, then refresh agent status.</>}</p>}
        </>}
        {(dialog === 'run' || dialog === 'chat' || dialog === 'comparison') && !!data.mcps.length &&
          <fieldset><legend>MCP connections</legend><div className="mcp-options">{data.mcps.map(server => <label key={server.id}>
            <input type="checkbox" name="mcps" value={server.id} />{server.name}</label>)}</div></fieldset>}
        {error && <p className="error" role="alert">{error}</p>}
        <div className="modal-actions"><button type="button" className="secondary" disabled={busy} onClick={closeDialog}>Cancel</button>
          <button className="primary" type="submit" disabled={busy || (dialog === 'comparison' && unavailableComparisonAgents.length > 0) || ((dialog === 'run' || dialog === 'chat') &&
            (!data.providers[chosenAgent].installed || data.providers[chosenAgent].auth === 'sign-in-required'))}>
            {busy ? <LoaderCircle className="spin" size={17} /> : dialog === 'run' ? <ArrowDownRight size={17} /> : dialog === 'chat' ? <Send size={16} /> : <Plus size={17} />}
            {dialog === 'comparison' ? 'Start comparison' : dialog === 'run' ? 'Start run' : dialog === 'chat' ? 'Send' : dialog === 'attach' ? 'Attach repo' : 'Add'}
          </button></div>
      </form>
    </Modal>}
  </div>;
}

createRoot(document.getElementById('root')!).render(<StrictMode><App /></StrictMode>);
