// An offer! Fireworks over the whole page and their sound, made here: a canvas on top that lets
// clicks through and goes when the last spark has, and Web Audio (a short fanfare, a whistle up per
// rocket, a bang per burst), so there's no file to load. Called from a click, so the browser lets it
// play. Reduced motion: the sound only.

const ROCKETS = 7;
const SPARKS = 70;
const GRAVITY = 0.05; // px per frame², at 60 fps
const DRAG = 0.985;

type Spark = { x: number; y: number; vx: number; vy: number; hue: number; life: number; decay: number };
type Rocket = { x: number; y: number; vy: number; hue: number; at: number; burstY: number; launched: boolean };

export function celebrate() {
  if (typeof window === 'undefined') return;
  const sound = makeSound();
  sound?.fanfare();
  if ('matchMedia' in window && window.matchMedia('(prefers-reduced-motion: reduce)').matches) return;
  fireworks(sound);
}

function fireworks(sound: Sound | null) {
  const canvas = document.createElement('canvas');
  const ctx = canvas.getContext('2d');
  if (!ctx) return;
  const ratio = window.devicePixelRatio || 1;
  const width = window.innerWidth;
  const height = window.innerHeight;
  canvas.width = width * ratio;
  canvas.height = height * ratio;
  canvas.setAttribute('aria-hidden', 'true');
  canvas.dataset.celebrate = '';
  Object.assign(canvas.style, {
    position: 'fixed',
    inset: '0',
    width: `${width}px`,
    height: `${height}px`,
    pointerEvents: 'none',
    zIndex: '9999',
  });
  document.body.append(canvas);
  ctx.scale(ratio, ratio);

  const start = performance.now();
  const rockets: Rocket[] = Array.from({ length: ROCKETS }, (_, i) => ({
    x: width * (0.15 + 0.7 * Math.random()),
    y: height,
    vy: -(height / 70 + Math.random() * 3),
    hue: Math.floor(Math.random() * 360),
    at: start + i * 260 + Math.random() * 150,
    burstY: height * (0.15 + 0.3 * Math.random()),
    launched: false,
  }));
  let sparks: Spark[] = [];
  let last = start;

  const frame = (now: number) => {
    const step = Math.min((now - last) / (1000 / 60), 3); // frames at 60 fps since the last one
    last = now;
    ctx.globalCompositeOperation = 'destination-out'; // trails: the last frame fades instead of clearing
    ctx.fillStyle = 'rgba(0,0,0,0.25)';
    ctx.fillRect(0, 0, width, height);
    ctx.globalCompositeOperation = 'lighter';

    for (const rocket of rockets) {
      if (now < rocket.at || rocket.y <= rocket.burstY) continue;
      if (!rocket.launched) {
        rocket.launched = true;
        sound?.whistle();
      }
      rocket.y += rocket.vy * step;
      ctx.fillStyle = `hsl(${rocket.hue} 100% 75%)`;
      ctx.fillRect(rocket.x - 1.5, rocket.y, 3, 8);
      if (rocket.y <= rocket.burstY) {
        sparks = sparks.concat(burst(rocket));
        sound?.bang();
      }
    }

    for (const spark of sparks) {
      spark.vx *= DRAG ** step;
      spark.vy = spark.vy * DRAG ** step + GRAVITY * step;
      spark.x += spark.vx * step;
      spark.y += spark.vy * step;
      spark.life -= spark.decay * step;
      ctx.fillStyle = `hsl(${spark.hue} 100% 65% / ${Math.max(spark.life, 0)})`;
      ctx.beginPath();
      ctx.arc(spark.x, spark.y, 2, 0, Math.PI * 2);
      ctx.fill();
    }
    sparks = sparks.filter((spark) => spark.life > 0);

    const done = rockets.every((rocket) => rocket.y <= rocket.burstY) && sparks.length === 0;
    if (done || now - start > 8000) canvas.remove();
    else requestAnimationFrame(frame);
  };
  requestAnimationFrame(frame);
}

function burst(rocket: Rocket): Spark[] {
  return Array.from({ length: SPARKS }, () => {
    const angle = Math.random() * Math.PI * 2;
    const speed = 1.5 + Math.random() * 4;
    return {
      x: rocket.x,
      y: rocket.burstY,
      vx: Math.cos(angle) * speed,
      vy: Math.sin(angle) * speed,
      hue: rocket.hue + Math.random() * 40 - 20,
      life: 1,
      decay: 0.012 + Math.random() * 0.012,
    };
  });
}

type Sound = { fanfare: () => void; whistle: () => void; bang: () => void };

function makeSound(): Sound | null {
  if (!('AudioContext' in window)) return null;
  const audio = new AudioContext();
  const out = audio.createGain();
  out.gain.value = 0.35;
  out.connect(audio.destination);
  // closed once the last sound has played out, so contexts don't pile up offer after offer
  let closeTimer: ReturnType<typeof setTimeout> | undefined;
  const later = (seconds: number) => {
    clearTimeout(closeTimer);
    closeTimer = setTimeout(() => void audio.close(), (seconds + 1) * 1000);
  };

  const tone = (freq: number, at: number, length: number, type: OscillatorType = 'triangle', volume = 0.5) => {
    const osc = audio.createOscillator();
    const gain = audio.createGain();
    osc.type = type;
    osc.frequency.value = freq;
    gain.gain.setValueAtTime(0.0001, at);
    gain.gain.exponentialRampToValueAtTime(volume, at + 0.02);
    gain.gain.exponentialRampToValueAtTime(0.0001, at + length);
    osc.connect(gain).connect(out);
    osc.start(at);
    osc.stop(at + length + 0.05);
  };

  const noise = audio.createBuffer(1, audio.sampleRate, audio.sampleRate);
  const data = noise.getChannelData(0);
  for (let i = 0; i < data.length; i++) data[i] = Math.random() * 2 - 1;

  // a tab left in the background can outlive the context: then it stays quiet
  const live = (play: () => void) => () => {
    if (audio.state !== 'closed') play();
  };

  return {
    // C E G C', the last held
    fanfare: live(() => {
      const now = audio.currentTime;
      [523.25, 659.25, 783.99].forEach((freq, i) => tone(freq, now + i * 0.12, 0.2));
      tone(1046.5, now + 0.36, 0.7);
      tone(523.25, now + 0.36, 0.7, 'sine', 0.3);
      later(1.2);
    }),
    whistle: live(() => {
      const now = audio.currentTime;
      const osc = audio.createOscillator();
      const gain = audio.createGain();
      osc.type = 'sine';
      osc.frequency.setValueAtTime(600 + Math.random() * 200, now);
      osc.frequency.exponentialRampToValueAtTime(1800 + Math.random() * 600, now + 0.6);
      gain.gain.setValueAtTime(0.0001, now);
      gain.gain.exponentialRampToValueAtTime(0.06, now + 0.1);
      gain.gain.exponentialRampToValueAtTime(0.0001, now + 0.6);
      osc.connect(gain).connect(out);
      osc.start(now);
      osc.stop(now + 0.65);
      later(0.7);
    }),
    bang: live(() => {
      const now = audio.currentTime;
      const source = audio.createBufferSource();
      source.buffer = noise;
      const filter = audio.createBiquadFilter();
      filter.type = 'lowpass';
      filter.frequency.setValueAtTime(3000, now);
      filter.frequency.exponentialRampToValueAtTime(200, now + 0.8);
      const gain = audio.createGain();
      gain.gain.setValueAtTime(1, now);
      gain.gain.exponentialRampToValueAtTime(0.0001, now + 0.9);
      source.connect(filter).connect(gain).connect(out);
      source.start(now, Math.random() * 0.1);
      source.stop(now + 1);
      later(1);
    }),
  };
}
