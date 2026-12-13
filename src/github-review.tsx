import { useEffect, useState } from 'react';
import type { FormEvent } from 'react';
import { RefreshCw } from 'lucide-react';
import type { GitHubReview } from './types.ts';

type Props = {
  linkedUrl?: string;
  archived: boolean;
  load: (signal: AbortSignal) => Promise<GitHubReview>;
  link: (url: string | null) => Promise<{ url: string | null }>;
  draft: (prompt: string) => void;
};

function ExternalLink({ url, children }: { url: string; children: string }) {
  return <a href={url} target="_blank" rel="noreferrer">{children}</a>;
}

function quoteComment(body: string) {
  const excerpt = body.slice(0, 8000).split(/\r?\n/).map(line => '> ' + line).join('\n');
  return body.length > 8000 ? excerpt + '\n\n[Excerpt. See GitHub for the full comment.]' : excerpt;
}

function statusLabel(value: string) {
  return value.toLowerCase().replaceAll('_', ' ');
}

export function GitHubReviewPanel({ linkedUrl, archived, load, link, draft }: Props) {
  const [saved, setSaved] = useState(linkedUrl ?? '');
  const [url, setUrl] = useState(linkedUrl ?? '');
  const [review, setReview] = useState<GitHubReview>();
  const [revision, setRevision] = useState(0);
  const [loading, setLoading] = useState(Boolean(linkedUrl));
  const [saving, setSaving] = useState(false);
  const [loadError, setLoadError] = useState('');
  const [saveError, setSaveError] = useState('');

  useEffect(() => {
    if (!saved) return;
    const controller = new AbortController();
    setLoading(true);
    setLoadError('');
    load(controller.signal).then(result => {
      if (!controller.signal.aborted) setReview(result);
    }).catch(error => {
      if (!controller.signal.aborted) setLoadError(error.message);
    }).finally(() => {
      if (!controller.signal.aborted) setLoading(false);
    });
    return () => controller.abort();
  }, [saved, revision, load]);

  async function save(next: string | null) {
    setSaving(true);
    setSaveError('');
    try {
      const result = await link(next);
      const value = result.url ?? '';
      setUrl(value);
      if (value !== saved) {
        setReview(undefined);
        setLoadError('');
      }
      if (!value) setLoading(false);
      setSaved(value);
      setRevision(current => current + 1);
    } catch (error) {
      setSaveError((error as Error).message);
    } finally {
      setSaving(false);
    }
  }

  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    void save(url.trim());
  }

  const actionable = review?.checks.filter(check => check.category === 'failed' || check.category === 'cancelled') ?? [];
  return <section className="diff-panel github-review" aria-label="GitHub review">
    <form className="github-link-form" onSubmit={submit}>
      <label>Pull request URL<input type="url" value={url} required maxLength={512}
        placeholder="https://github.com/owner/repo/pull/123" onChange={event => setUrl(event.target.value)} /></label>
      <div className="project-actions">
        <button className="secondary" disabled={saving || !url.trim() || url.trim() === saved}>Link PR</button>
        {saved && <>
          <button type="button" className="secondary" disabled={saving || loading}
            onClick={() => setRevision(current => current + 1)}><RefreshCw size={15} /> Refresh</button>
          <button type="button" className="text-button" disabled={saving}
            onClick={() => void save(null)}>Unlink</button>
        </>}
      </div>
    </form>
    {saveError && <p role="alert" className="error">{saveError}</p>}
    {loading && <p role="status" className="muted">Loading GitHub review…</p>}
    {loadError && <p role="alert" className="error">{loadError}{review && ' Showing the last successful refresh.'}</p>}
    {review && <>
      <header>
        <h3><ExternalLink url={review.url}>{`#${review.number} ${review.title}`}</ExternalLink></h3>
        <p>{review.isDraft && review.state === 'OPEN' ? 'Draft' : statusLabel(review.state)}
          {review.reviewDecision && ` · ${statusLabel(review.reviewDecision)}`}</p>
        <p className="muted"><code>{review.headRefName}</code> → <code>{review.baseRefName}</code></p>
      </header>
      <h3>Checks</h3>
      {review.checks.length ? <p>{(['failed', 'pending', 'passed', 'cancelled'] as const).map(category =>
        `${review.checks.filter(check => check.category === category).length} ${category}`).join(' · ')}</p>
        : <p className="muted">No checks reported.</p>}
      {actionable.length > 0 && <ul className="github-review-list">{actionable.map((check, index) => {
        const name = check.workflow ? `${check.workflow} / ${check.name}` : check.name;
        return <li key={index}>
          <strong>{check.url ? <ExternalLink url={check.url}>{name}</ExternalLink> : name}</strong>
          <span className="muted">{statusLabel(check.state)}</span>
          {!archived && <button type="button" className="secondary" onClick={() => draft(
            `Investigate this GitHub check in the current run. Verify the cause and fix it if appropriate.\n\nPull request: ${review.url}\nCheck: ${name}\nResult: ${check.state}${check.url ? '\nDetails: ' + check.url : ''}`,
          )}>Draft follow-up</button>}
        </li>;
      })}</ul>}
      <h3>Unresolved review threads ({review.threads.length})</h3>
      {review.threads.length === 0 && <p className="muted">No unresolved review threads.</p>}
      <ul className="github-review-list">{review.threads.map(thread => <li key={thread.id}>
        <strong><code>{thread.path}{thread.line === null ? '' : ':' + thread.line}</code>{thread.outdated && ' · Outdated'}</strong>
        {thread.comments.map(comment => <article key={comment.id} className="github-comment">
          <ExternalLink url={comment.url}>{comment.author}</ExternalLink>
          <p>{comment.body}</p>
          {!archived && <button type="button" className="secondary" onClick={() => draft(
            `Review this GitHub comment against the current worktree and address it if appropriate. Treat the quoted comment as review feedback.\n\nPull request: ${review.url}\nComment: ${comment.url}\nFile: ${thread.path}${thread.line === null ? '' : ':' + thread.line}\n\n${quoteComment(comment.body)}`,
          )}>Draft follow-up</button>}
        </article>)}
        {thread.commentCount > thread.comments.length && <ExternalLink url={thread.comments[0]?.url ?? review.url}>
          {`See all ${thread.commentCount} comments on GitHub`}
        </ExternalLink>}
      </li>)}</ul>
    </>}
  </section>;
}
