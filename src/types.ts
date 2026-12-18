export const defaultRepositoryPath = '~/Desktop/code/';
export type RepositoryChoice = { path: string; label: string };
export type FolderSuggestion = { name: string; path: string };
export const agents = ['claude', 'codex', 'gemini'] as const;
export type Agent = typeof agents[number];
export type ModelChoice = { id: string; label: string };
export const names: Record<Agent, string> = { claude: 'Claude', codex: 'Codex', gemini: 'Gemini' };
export type Status = 'running' | 'waiting' | 'review' | 'failed' | 'stopped' | 'reviewed';
export type Project = { id: string; name: string; path: string; historyOnly?: boolean; standalone?: boolean };
export type Mcp = { id: string; name: string; url: string; tokenEnv: string };
export type Run = {
  id: string; projectId: string; agent: Agent; title: string; task: string;
  geminiBackend?: 'antigravity';
  status: Status; updated: number; created: number; base: string | null; worktree: string;
  chatCwd?: string;
  workspaceMode?: 'local' | 'worktree';
  allowGitWrites?: boolean;
  githubPullRequest?: string;
  jiraIssue?: JiraIssueLink;
  model?: string;
  archivedAt?: number; nativeTitleRevision?: string; titleSource?: 'agent' | 'native' | 'manual';
  sessionId: string | null; mcps: Mcp[]; queued: string | null; queuedImages?: string[]; queuedModel?: string;
};
export const comparisonAgents = ['claude', 'codex'] as const;
export type ComparisonAgent = typeof comparisonAgents[number];
export type Comparison = {
  id: string; projectId: string; task: string; base: string; created: number;
  runs: Record<ComparisonAgent, string>;
};
export type CommandSmokeResult = {
  passed: boolean; detail: string; durationMs: number; output: string; truncated: boolean;
};
export type ComparisonSmoke = {
  program: string; args: string[]; at: number;
  results: Record<ComparisonAgent, CommandSmokeResult>;
};
export type BranchCheckout = { path: string; branch: string };
export type BranchApplyPreview = {
  target: BranchCheckout;
  head: string;
  patch: string;
  files: string[];
  overlaps: string[];
  conflicts: string[];
  token?: string;
};
export type NotificationPermission = 'allowed' | 'denied' | 'not-determined' | 'unavailable';
export type NotificationSettings = { enabled: boolean; permission: NotificationPermission };
export type Log = { id: number; kind: 'user' | 'agent' | 'tool' | 'system' | 'image' | 'reference'; text: string; at: number };
export type NativeSession = {
  id: string; projectId: string; agent: Agent; sessionId: string; geminiBackend?: 'antigravity'; resumeExecutable?: string;
  title: string; cwd: string; updated: number; archivedAt?: number; source: 'native';
};
export type NativeConversation = {
  messages: { role: 'user' | 'assistant' | 'image' | 'reference'; text: string }[];
  older?: string;
};
export type NativeTurn = { id: string; status: 'running' | 'completed' | 'failed' | 'stopped'; error?: string; notStarted?: true };
export type NativeLiveTurn = {
  id: string; prompt: string; activity: string;
  replies: { id: string; text: string }[];
  images?: string[];
  references?: string[];
};
export type ProjectSession = Run | NativeSession;
export const isNativeSession = (session: ProjectSession): session is NativeSession => 'source' in session;
export type TrashItem = { kind: 'project' | 'chat'; id: string; title: string; detail: string; at: number };

export type State = {
  projects: Project[]; mcps: Mcp[]; runs: Run[]; nativeSessions: NativeSession[]; nativeSessionsLoading?: boolean;
  comparisons: (Comparison & { checking: boolean })[];
  workspaceRoot: string;
  nativeTurns?: Record<string, NativeTurn>;
  nativeReviews: NativeReview[];
  trash: TrashItem[];
  providers: Record<Agent, { installed: boolean; auth: 'signed-in' | 'sign-in-required' | 'unknown'; backend?: 'antigravity'; models?: ModelChoice[] }>;
};
export type Diff = { status: string; patch: string; truncated: boolean };
export type NativeReview = { id: string; sessionId: string; at: number; files: number; reviewedAt?: number };
export type NativeDiff = { turns: NativeReview[]; selected: string; diff: Diff };
export type SessionWorkspace = {
  cwd: string;
  git?: { worktree: string; branch: string | null; commit?: string };
};

export const canBulkArchive = (run: Run) => !run.archivedAt && run.status !== 'running' && run.status !== 'waiting';

export type GitHubCheck = {
  name: string; workflow?: string; url?: string; state: string;
  category: 'failed' | 'passed' | 'cancelled' | 'pending';
};
export type GitHubPullStatus = Pick<GitHubReview, 'state' | 'isDraft' | 'reviewDecision'>;
export type GitHubReview = {
  url: string; number: string; title: string; state: 'OPEN' | 'CLOSED' | 'MERGED'; isDraft: boolean;
  reviewDecision: string; headRefName: string; baseRefName: string; checks: GitHubCheck[];
  threads: {
    id: string; path: string; line: number | null; outdated: boolean; commentCount: number;
    comments: { id: string; body: string; author: string; url: string }[];
  }[];
};

export type JiraIssueLink = { key: string; url: string };
export type JiraIssueDraft = JiraIssueLink & Pick<JiraAssignedTicket, 'project' | 'updated' | 'dueDate'> & {
  title: string; task: string; description?: string; acceptanceCriteria?: string;
};

export type JiraTicketSummary = JiraIssueLink & { title: string; status?: string };
export type JiraAssignedTicket = JiraTicketSummary & {
  statusCategory?: 'new' | 'indeterminate' | 'done';
  priority?: string;
  issueType?: string;
  project?: { key: string; name: string };
  updated?: string;
  dueDate?: string;
};

export type CatchUpItem = {
  id: string; source: 'jira' | 'github'; kind: string; title: string; reference: string;
  url: string; updated: string; author?: string; body?: string; contextUrl?: string;
  jiraStatus?: string; jiraStatusCategory?: string; jiraTicketUrl?: string; relatedPulls?: CatchUpPull[];
  currentAction?: 'review' | 'changes' | 'checks';
};

export type CatchUpPull = {
  url: string; title?: string; headRefName?: string; updated?: string;
  status?: GitHubPullStatus;
  viewerIsAuthor?: boolean; createdAt?: string; lastCommitAt?: string; checkState?: string; autoMerge?: boolean;
  matchedBy?: 'run' | 'jiraComment' | 'titleOrBranch' | 'description';
};
export type CatchUpTicketPullLink = { ticket: string; pull: string };
export type CatchUpRelations = {
  pullsByTicket: Record<string, CatchUpPull[]>; pullsByUrl?: Record<string, CatchUpPull>; errors: string[];
};
