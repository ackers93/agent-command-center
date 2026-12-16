import { useEffect, useState } from 'react';
import type { CSSProperties, ReactNode } from 'react';
import { Image } from 'lucide-react';

const scenes = [
  { name: 'Meadow', wide: 'meadow-day.jpg', portrait: 'meadow-day-portrait-v2.jpg' },
  { name: 'Shrine', wide: 'ridge-night.jpg', portrait: 'ridge-night-portrait-v2.jpg' },
  { name: 'Train station', wide: 'station.jpg', portrait: 'station-portrait.jpg' },
  { name: 'Country store', wide: 'country-store-portrait.jpg', portrait: 'country-store-portrait.jpg', position: 'center 24%' },
  { name: 'City Konbini', wide: 'city-konbini-portrait.jpg', portrait: 'city-konbini-portrait.jpg', position: 'center 30%' },
  { name: 'Snowy Sentō', wide: 'snowy-sento-portrait.jpg', portrait: 'snowy-sento-portrait.jpg', position: 'center 11%' },
  { name: 'Rice Terraces', wide: 'rice-terraces-portrait.jpg', portrait: 'rice-terraces-portrait.jpg', position: 'center 10%' },
  { name: 'Riverside Vending', wide: 'riverside-vending-portrait.jpg', portrait: 'riverside-vending-portrait.jpg', position: 'center 27%' },
  { name: 'Seaside Bus Stop', wide: 'seaside-bus-stop-portrait.jpg', portrait: 'seaside-bus-stop-portrait.jpg', position: 'center 17%' },
  { name: 'Shopping Arcade', wide: 'shopping-arcade-portrait.jpg', portrait: 'shopping-arcade-portrait.jpg', position: 'center 25%' },
  { name: 'Night Laundromat', wide: 'night-laundromat-portrait.jpg', portrait: 'night-laundromat-portrait.jpg', position: 'center 26%' },
];

const hour = 60 * 60 * 1000;
const storageKey = 'agent-dashboard-background';
type Rotation = { index: number; nextAt: number };

function advance(rotation: Rotation, now: number): Rotation {
  if (now < rotation.nextAt) return rotation;
  const elapsed = Math.floor((now - rotation.nextAt) / hour) + 1;
  return {
    index: (rotation.index + elapsed) % scenes.length,
    nextAt: rotation.nextAt + elapsed * hour,
  };
}

function initialRotation(): Rotation {
  const now = Date.now();
  try {
    const saved = JSON.parse(localStorage.getItem(storageKey) ?? 'null');
    if (saved && Number.isInteger(saved.index) && saved.index >= 0 && saved.index < scenes.length &&
        Number.isFinite(saved.nextAt) && saved.nextAt > 0 && saved.nextAt <= now + hour) {
      return advance(saved, now);
    }
  } catch {
    // Rotation still works when the browser disables storage.
  }
  return { index: 0, nextAt: now + hour };
}

export function Backgrounds({ children }: { children: ReactNode }) {
  const [rotation, setRotation] = useState(initialRotation);
  const scene = scenes[rotation.index];

  useEffect(() => {
    try { localStorage.setItem(storageKey, JSON.stringify(rotation)); } catch { /* Storage is optional. */ }

    let timer: number;
    function update() {
      window.clearTimeout(timer);
      const now = Date.now();
      const next = advance(rotation, now);
      if (next !== rotation) setRotation(current => advance(current, now));
      else timer = window.setTimeout(update, Math.min(hour, rotation.nextAt - now));
    }
    update();
    document.addEventListener('visibilitychange', update);
    return () => {
      window.clearTimeout(timer);
      document.removeEventListener('visibilitychange', update);
    };
  }, [rotation]);

  return <>
    <div className="scene-backdrop" aria-hidden="true" style={{
      '--scene-wide': `url('/${scene.wide}')`,
      '--scene-portrait': `url('/${scene.portrait}')`,
      '--scene-position': scene.position,
    } as CSSProperties} />
    <div className="dashboard-tools">
      {children}
      <label className="background-picker" title="The background changes every hour">
        <span className="sr-only">Background</span>
        <span className="background-name" aria-hidden="true"><Image size={15} />{scene.name}</span>
        <span className="background-slider" style={{ '--scene-progress': `${rotation.index / (scenes.length - 1) * 100}%` } as CSSProperties}>
          <span className="background-stops" aria-hidden="true">
            {scenes.map(({ name }, index) => <span key={name} className={index < rotation.index ? 'passed' : undefined} />)}
          </span>
          <input type="range" min={0} max={scenes.length - 1} step={1} value={rotation.index} aria-valuetext={scene.name}
            onChange={event => setRotation({ index: event.currentTarget.valueAsNumber, nextAt: Date.now() + hour })} />
        </span>
      </label>
    </div>
  </>;
}
