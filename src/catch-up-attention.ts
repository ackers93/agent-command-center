import type { CatchUpItem, CatchUpPull } from './types.ts';

export type Attention = 'action' | 'waiting' | 'triage';
export type CatchUpAttention = { kind: Attention; reason: string };
export const attentionLabels: Record<Attention, string> = {
  action: 'Needs your action', waiting: 'Waiting on others', triage: 'Check feedback',
};

function time(value?: string) {
  return value ? Date.parse(value) || 0 : 0;
}

function lastWork(pull: CatchUpPull) {
  return Math.max(time(pull.createdAt), time(pull.lastCommitAt));
}

function returned(item: CatchUpItem) {
  return item.source === 'jira' && /\b(?:qa|test(?:ing)?)\s*[-_ ]*fail(?:ed|ure)?\b|\bfailed\s*[-_ ]*(?:qa|test(?:ing)?)\b|\b(?:returned|reopened|rejected)\b/i.test(item.kind);
}

export function classifyCatchUp(items: CatchUpItem[], ticket: CatchUpItem | undefined, pulls: CatchUpPull[], lookup: 'loading' | 'ready' | 'incomplete'): CatchUpAttention {
  const action = (reason: string): CatchUpAttention => ({ kind: 'action', reason });
  const waiting = (reason: string): CatchUpAttention => ({ kind: 'waiting', reason });
  const triage = (reason: string): CatchUpAttention => ({ kind: 'triage', reason });
  const open = pulls.filter(pull => pull.status?.state === 'OPEN');
  const current = open.filter(pull => !ticket || pull.matchedBy !== 'description' || items.some(item => item.source === 'github' && item.contextUrl?.toLowerCase() === pull.url.toLowerCase()));
  const ready = current.filter(pull => !pull.status?.isDraft);
  const status = ticket?.jiraStatus?.trim() ?? '';
  const waitingForReview = /\b(?:in|awaiting|pending|under|ready for)\s+(?:code\s+)?review\b|^code review$/i.test(status);
  const waitingForQa = /^(?:qa|qa test(?:ing)?|testing|in qa|ready for (?:qa|test(?:ing)?)|awaiting (?:qa|test(?:ing)?))$/i.test(status);
  const completed = ticket?.jiraStatusCategory === 'done' || /^(?:done|closed|resolved|completed)$/i.test(status);

  // Current account-specific GitHub searches take precedence over old notifications.
  if (items.some(item => item.currentAction === 'review')) return action('GitHub is asking you to review a PR.');
  if (items.some(item => item.currentAction === 'changes')) return action('Changes have been requested on your PR.');
  if (items.some(item => item.currentAction === 'checks')) return action('Checks are failing on your PR.');
  if (items.some(item => item.source === 'github' && item.kind === 'Assigned')) return action('GitHub assigned this work to you.');
  if (current.some(pull => pull.status?.reviewDecision === 'CHANGES_REQUESTED' && pull.viewerIsAuthor !== false)) return action('A related PR has changes requested.');
  if (current.some(pull => /^(FAILURE|ERROR)$/.test(pull.checkState ?? '') && pull.viewerIsAuthor !== false)) return action('A related PR has failing checks.');

  const latestWork = Math.max(0, ...ready.map(lastWork));
  const returnEvent = items.find(returned);
  if (returnEvent && !waitingForReview && !waitingForQa && !completed && (!latestWork || latestWork <= time(returnEvent.updated))) {
    return action('Jira returned this ticket and no newer PR fix is visible.');
  }
  if (lookup === 'loading') return triage('Checking the related PR and current review state…');
  if (lookup === 'incomplete' && !ready.length) return triage('PR information is incomplete. Check the ticket before deciding.');

  const newFeedback = items.some(item => (item.kind === 'Jira comment' || item.kind === 'GitHub comment' || item.kind === 'Mention' || item.kind === 'Team mention') &&
    latestWork > 0 && time(item.updated) > latestWork);
  if (newFeedback && ready.length) return triage('Feedback arrived after the latest related PR work.');
  if (items.some(item => item.kind === 'Mention' || item.kind === 'Team mention')) return triage('You were mentioned. Check whether a response is needed.');

  if (ready.some(pull => pull.status?.reviewDecision === 'APPROVED' && pull.viewerIsAuthor === true && pull.autoMerge === false && !pull.checkState?.match(/PENDING|EXPECTED/))) {
    return action('Your PR is approved and may be ready to merge.');
  }
  if (ready.some(pull => pull.status?.reviewDecision !== 'APPROVED' && pull.status?.reviewDecision !== 'CHANGES_REQUESTED')) return waiting('A related PR is awaiting code review.');
  if (ready.some(pull => pull.status?.reviewDecision === 'CHANGES_REQUESTED')) return waiting('Changes are requested from another PR author.');
  if (ready.some(pull => pull.status?.reviewDecision === 'APPROVED')) return waiting('A related PR is approved and awaiting merge.');
  if (current.some(pull => pull.status?.isDraft && pull.viewerIsAuthor !== false) && !completed) return action('A related PR is still a draft.');
  if (waitingForReview) return waiting('Jira is waiting for code review.');
  if (waitingForQa) return waiting('Jira is waiting for QA or testing.');
  if (completed) return triage('The Jira ticket is complete. Check any remaining feedback.');
  if (/\b(?:push to prod(?:uction)?|ready for (?:prod(?:uction)?|deploy(?:ment)?|release))\b/i.test(status)) return triage('Ready for deployment. Check who owns the next step.');
  if (ticket && /^(?:to do|open|in progress|reopened|development|in development|ready for development|selected for development)$/i.test(status)) return action('This ticket is assigned to you and has no PR currently in review.');
  if (ticket) return triage('Review the ticket status and feedback to decide the next step.');
  return triage('Check the notification to determine whether a response is needed.');
}
