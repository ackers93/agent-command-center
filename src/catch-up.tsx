import { useEffect, useState } from 'react';
import { Check, ExternalLink, LoaderCircle, RefreshCw, RotateCcw, Send } from 'lucide-react';
import type { CatchUpItem } from './types.ts';

const sources = ['jira', 'github'] as const;
type Source = typeof sources[number];
const sourceName = { jira: 'Jira', github: 'GitHub' };
export const catchUpStorageKey = 'agent-village-catch-up-done';

export function restoreDone(): Record<string, string> {
  try { return JSON.parse(localStorage.getItem(catchUpStorageKey) ?? '{}') ?? {}; }
  catch { return {}; }
}

export function catchUpTask(item: CatchUpItem) {
  const feedback = item.body ? '\n\nFeedback from the source (quoted for context):\n' + item.body.split(/\r?\n/).map(line => `> ${line}`).join('\n') : '';
  return `Investigate and address this ${item.kind.toLowerCase()} on ${item.reference}. Verify the current source and repository state before making changes. Follow up on the underlying issue as appropriate.\n\n${item.title}\nSource: ${item.url}${item.contextUrl && item.contextUrl !== item.url ? '\nContext: ' + item.contextUrl : ''}${item.author ? '\nFrom: ' + item.author : ''}${feedback}`.slice(0, 15_500);
}

type Props = {
  load: (source: Source, signal: AbortSignal) => Promise<CatchUpItem[]>;
  draft: (item: CatchUpItem) => void;
  done: Record<string, string>;
  setDone: React.Dispatch<React.SetStateAction<Record<string, string>>>;
};

export function CatchUp({ load, draft, done, setDone }: Props) {
  const [results, setResults] = useState<Partial<Record<Source, CatchUpItem[]>>>({});
  const [errors, setErrors] = useState<Partial<Record<Source, string>>>({});
  const [loading, setLoading] = useState<Source[]>([...sources]);
  const [revision, setRevision] = useState(0);
  const [source, setSource] = useState<Source | 'all'>('all');
  const [showDone, setShowDone] = useState(false);
  const [search, setSearch] = useState('');
  const [expanded, setExpanded] = useState<string>();

  useEffect(() => {
    const controller = new AbortController();
    setLoading([...sources]);
    setErrors({});
    for (const channel of sources) {
      void load(channel, controller.signal).then(items => {
        if (!controller.signal.aborted) setResults(previous => ({ ...previous, [channel]: items }));
      }).catch((error: Error) => {
        if (!controller.signal.aborted) setErrors(previous => ({ ...previous, [channel]: error.message }));
      }).finally(() => {
        if (!controller.signal.aborted) setLoading(previous => previous.filter(value => value !== channel));
      });
    }
    return () => controller.abort();
  }, [load, revision]);

  const all = [...new Map(sources.flatMap(channel => results[channel] ?? []).map(item => [item.id, item])).values()];
  const isDone = (item: CatchUpItem) => done[item.id] === item.updated;
  const pending = all.filter(item => !isDone(item));
  const visible = all.filter(item => isDone(item) === showDone && (source === 'all' || item.source === source) &&
    [item.title, item.kind, item.reference, item.author, item.body].join(' ').toLowerCase().includes(search.trim().toLowerCase()))
    .sort((left, right) => Date.parse(right.updated) - Date.parse(left.updated));

  function toggle(item: CatchUpItem) {
    setDone(previous => {
      const next = { ...previous };
      if (isDone(item)) delete next[item.id];
      else next[item.id] = item.updated;
      return next;
    });
  }

  return <>
    <div className="page-heading jira-heading"><div><h1>Catch up</h1><p>Feedback and returned work that needs your attention.</p></div>
      <button className="secondary" onClick={() => setRevision(value => value + 1)} disabled={!!loading.length}><RefreshCw size={16} className={loading.length ? 'spin' : undefined} /> Refresh</button>
    </div>
    <div className="catch-up-summary" aria-label="Pending items by source">
      {([{ key: 'all', label: 'All items' }, ...sources.map(key => ({ key, label: sourceName[key] }))] as const).map(({ key, label }) =>
        <button className="panel catch-up-stat" key={key} aria-pressed={source === key} onClick={() => setSource(key)}>
          <span>{label}</span><strong>{pending.filter(item => key === 'all' || item.source === key).length}</strong>
        </button>)}
    </div>
    {sources.map(channel => errors[channel] && <p key={channel} className="error" role="alert">{sourceName[channel]} · {errors[channel]}{results[channel] && ' Showing the previous results.'}</p>)}
    <section className="panel catch-up-panel" aria-label="Catch-up items">
      <div className="catch-up-filters"><div className="catch-up-tabs" aria-label="Queue status">
        <button className="secondary" aria-pressed={!showDone} onClick={() => setShowDone(false)}>To do ({pending.length})</button>
        <button className="secondary" aria-pressed={showDone} onClick={() => setShowDone(true)}>Done ({all.length - pending.length})</button>
      </div><input type="search" aria-label="Search catch-up items" placeholder="Search feedback…" value={search} onChange={event => setSearch(event.target.value)} /></div>
      {!!loading.length && <p className="loading" role="status"><LoaderCircle size={17} className="spin" /> Loading {loading.map(channel => sourceName[channel]).join(' and ')}…</p>}
      {!visible.length && !loading.length && <p className="catch-up-empty">{showDone ? 'No completed items match these filters.' : Object.keys(errors).length ? 'No items from the available sources match these filters.' : 'You’re all caught up for these filters.'}</p>}
      <ul className="catch-up-list">{visible.map(item => <li key={item.id}>
        <div className="catch-up-item-meta"><span className="catch-up-source" data-source={item.source}>{sourceName[item.source]}</span><span>{item.kind}</span><span className="muted">{item.reference}</span><time dateTime={item.updated}>{new Date(item.updated).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' })}</time></div>
        <div className="catch-up-item-main"><div><a className="catch-up-title" href={item.url} target="_blank" rel="noreferrer">{item.title} <ExternalLink size={14} /></a>
          {item.author && <p className="muted catch-up-author">{item.author}</p>}
          {item.body && <p className={expanded === item.id ? 'catch-up-body' : 'catch-up-body preview'}>{item.body}</p>}
          {item.body && item.body.length > 180 && <button className="text-button" onClick={() => setExpanded(value => value === item.id ? undefined : item.id)}>{expanded === item.id ? 'Show less' : 'Read more'}</button>}
        </div><div className="catch-up-actions">
          {!showDone && <button className="primary" onClick={() => draft(item)}><Send size={15} /> Send to agent</button>}
          <button className="secondary" onClick={() => toggle(item)}>{showDone ? <RotateCcw size={15} /> : <Check size={15} />}{showDone ? 'Restore' : 'Mark done'}</button>
        </div></div>
      </li>)}</ul>
    </section>
    <p className="muted catch-up-note">GitHub unread notifications, open PRs awaiting your review or changes, and Jira comments from the past 30 days on your assigned tickets, plus tickets returned or failed in QA. Done items are saved in this dashboard and reappear when the source is updated.</p>
  </>;
}
