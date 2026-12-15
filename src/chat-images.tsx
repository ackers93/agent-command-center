import { useId, useState } from 'react';
import { Download, ImagePlus, X } from 'lucide-react';

type UploadedReference = { id: string; name: string; file?: never };
export type Reference = { name: string; file: File; id?: never } | UploadedReference;
const acceptedFormats = ['image/png', 'image/jpeg', 'image/webp'];
const maxSize = 10 * 1024 * 1024;
export const maxReferences = 4;

export async function uploadReferences(references: Reference[]) {
  const uploaded: UploadedReference[] = [];
  for (const reference of references) {
    if (!reference.file) {
      uploaded.push(reference);
      continue;
    }
    const response = await fetch('/api/images', {
      method: 'POST', headers: { 'Content-Type': reference.file.type }, body: reference.file,
    });
    const result = await response.json().catch(() => ({})) as { id?: string; error?: string };
    if (!response.ok || !result.id) throw new Error(result.error || 'Could not upload ' + reference.name + '.');
    uploaded.push({ id: result.id, name: reference.name });
  }
  return uploaded;
}

export function ReferencePicker({ value, change, disabled, compact }: {
  value: Reference[]; change: (references: Reference[]) => void; disabled?: boolean; compact?: boolean;
}) {
  const input = useId();
  const [error, setError] = useState('');
  function choose(files: FileList | null) {
    if (!files?.length) return;
    const next = [...value];
    const rejected: string[] = [];
    for (const file of files) {
      if (next.length >= maxReferences) {
        rejected.push('Attach up to four images.');
        break;
      }
      if (!acceptedFormats.includes(file.type) || file.size === 0 || file.size > maxSize) {
        rejected.push(file.name + ' must be a PNG, JPEG, or WebP up to 10 MB.');
      } else next.push({ file, name: file.name });
    }
    setError(rejected.join(' '));
    change(next);
  }
  return <div className={compact ? 'reference-picker compact-references' : 'reference-picker'}>
    <label htmlFor={input} className={compact ? 'icon-button image-picker-label' : 'text-button image-picker-label'}
      title={compact ? 'Attach reference images' : undefined}>
      <ImagePlus size={16} aria-hidden="true" /><span className={compact ? 'sr-only' : undefined}>Attach reference images</span>
      <input className="sr-only" id={input} type="file" multiple accept={acceptedFormats.join(',')}
        disabled={disabled || value.length >= maxReferences} onChange={event => { choose(event.target.files); event.target.value = ''; }} />
    </label>
    {!!value.length && <ul className="reference-list">{value.map((reference, index) => <li key={index}>
      <span title={reference.name}>{reference.name}</span>
      <button type="button" className="icon-button" aria-label={`Remove ${reference.name}`} disabled={disabled}
        onClick={() => { setError(''); change(value.filter((_, current) => current !== index)); }}><X size={13} /></button>
    </li>)}</ul>}
    {error && <p className="error" role="alert">{error}</p>}
  </div>;
}

export function ChatImage({ id, reference = false, useReference }: {
  id: string; reference?: boolean; useReference?: (id: string) => void;
}) {
  const [failed, setFailed] = useState(false);
  const url = '/api/images/' + encodeURIComponent(id);
  const label = reference ? 'Reference image' : 'Generated image';
  return <div className="chat-image">
    {failed ? <p className="muted">Image preview unavailable.</p>
      : <a href={url} target="_blank" rel="noreferrer" aria-label={`Open ${label.toLowerCase()}`}>
        <img src={url} alt={label} loading="lazy" onError={() => setFailed(true)} />
      </a>}
    {!failed && <div className="chat-image-actions">
      {useReference && <button className="text-button" type="button" onClick={() => useReference(id)}><ImagePlus size={14} /> Use as reference</button>}
      <a className="text-button" href={url} download><Download size={14} /> Download</a>
    </div>}
  </div>;
}
