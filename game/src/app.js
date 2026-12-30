// Northlight Curling Club — a complete top-down curling match under the aurora.
//
// You skip the coral Northlight rink against the teal Fjord rink over three
// ends, four stones each per end. Aim with the mouse, choose the handle
// (curl) with A/D or the arrow keys, hold and release SPACE (or the mouse
// button) to deliver, then sweep — hold SPACE / mouse, or wiggle the brush —
// to carry the stone farther and straighten its line. Real sheet geometry
// drives the game: hog line, tee line, back line, the house, guards in the
// guard zone, takeouts, freezes, hammer, blank ends and closest-stone
// scoring. The Fjord skip reads the house and picks draws, guards, freezes
// and takeouts with human error, so every end is a small tactical argument.
//
// Everything is drawn in code on one canvas: pebbled ice, granite stones,
// frost brush trails, aurora ribbons over a night fjord. No assets, no
// network. Sound is synthesised with WebAudio after the first gesture.

const canvas = document.getElementById('game');
const ctx = canvas.getContext('2d');
const W = 1280, H = 720;

// ---- sheet geometry (pixels, top-down, delivery left -> house right) ----
const SHEET = { x: 96, y: 150, w: 1088, h: 430 };
const CENTRE_Y = SHEET.y + SHEET.h / 2;
const HACK_X = 170;              // delivery point
const HOG_X = 430;               // far hog line
const TEE_X = 1010;              // centre of the house
const BACK_X = 1132;             // back line
const HOUSE_R = 118;             // 12-foot ring
const STONE_R = 17;
const STONES_PER_END = 4;
const ENDS = 3;
const FRICTION = 46;             // px/s^2 on unswept ice
const SWEEP_FRICTION = 25;       // swept ice carries the stone
const CURL = 7.5;                // lateral accel at full handle, grows as stone slows

const TEAMS = [
  { name: 'NORTHLIGHT', short: 'NOR', colour: '#ff6b57', dark: '#c73e2c', light: '#ffb3a3' },
  { name: 'FJORD', short: 'FJO', colour: '#19b8a6', dark: '#0b7c70', light: '#8fe8dc' },
];

// Deterministic speckle so the ice looks the same in every screenshot.
function mulberry(seed) {
  return () => {
    seed |= 0; seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
const rng = mulberry(20261229);
const pebbles = Array.from({ length: 2600 }, () => ({
  x: SHEET.x + rng() * SHEET.w, y: SHEET.y + rng() * SHEET.h,
  r: 0.6 + rng() * 1.5, a: 0.05 + rng() * 0.13,
}));
const stars = Array.from({ length: 170 }, () => ({
  x: rng() * W, y: rng() * 150, r: 0.5 + rng() * 1.4, a: 0.25 + rng() * 0.7,
}));
const pines = Array.from({ length: 46 }, (_, i) => ({
  x: 18 + i * 28 + rng() * 12, h: 34 + rng() * 52, w: 13 + rng() * 10,
}));

// ---- state ----
let stones = [];        // {x,y,vx,vy,team,spin,moving,dead,trail:[]}
let brushTrail = [];    // frost streaks {x,y,life,angle}
let particles = [];
let phase = 'aim';      // aim | charge | sliding | ai-think | end-break | match-end
let end = 1;
let hammer = 0;         // team with last stone this end
let thrown = [0, 0];    // stones thrown this end, per team
let score = [0, 0];
let endScores = [];     // [a,b] per finished end
let turn = 1;           // team to throw (non-hammer first)
let aimAngle = 0;       // radians from +x
let handle = 1;         // -1 in-turn, +1 out-turn (curl direction)
let power = 0;          // 0..1 while charging
let chargeDir = 1;
let activeStone = null;
let message = '';
let subMessage = '';
let aiTimer = 0;
let breakTimer = 0;
let sweepHeat = 0;      // 0..1 how hard the ice is being swept
let mouse = { x: TEE_X, y: CENTRE_Y, down: false, lastX: 0, lastY: 0, wiggle: 0 };
let keys = {};
let time = 0;
let shotMode = new URLSearchParams(location.search).get('shot');
let lastScorer = -1;
let aiTargetX = TEE_X;   // where the Fjord skip wants its stone to stop

function resetMatch() {
  stones = []; brushTrail = []; particles = [];
  end = 1; hammer = 0; thrown = [0, 0]; score = [0, 0]; endScores = [];
  turn = 1 - hammer; phase = 'ai-think'; aiTimer = 0.9; activeStone = null; lastScorer = -1;
  message = 'End 1 — Fjord throws first, you hold the hammer.';
  subMessage = 'Aim with the mouse · A/D sets the handle · hold SPACE to deliver';
}
function resetEnd() {
  stones = []; brushTrail = []; thrown = [0, 0]; activeStone = null;
  turn = 1 - hammer; phase = 'aim';
}

function distToTee(s) { return Math.hypot(s.x - TEE_X, s.y - CENTRE_Y); }
function inHouse(s) { return distToTee(s) <= HOUSE_R + STONE_R; }
function liveStones() { return stones.filter((s) => !s.dead); }

// Closest-stone scoring: only the team owning the nearest stone scores,
// one point per stone closer than the opponent's best.
function endScore() {
  const live = liveStones().filter(inHouse).sort((a, b) => distToTee(a) - distToTee(b));
  if (!live.length) return { team: -1, points: 0, counting: [] };
  const team = live[0].team;
  const counting = [];
  for (const s of live) {
    if (s.team !== team) break;
    counting.push(s);
  }
  return { team, points: counting.length, counting };
}

// ---- delivery ----
function deliver(team, angle, speed, spin) {
  const stone = {
    x: HACK_X, y: CENTRE_Y,
    vx: Math.cos(angle) * speed, vy: Math.sin(angle) * speed,
    team, spin, moving: true, dead: false, crossedHog: false, touchedStone: false, trail: [],
  };
  stones.push(stone);
  activeStone = stone;
  thrown[team] += 1;
  phase = 'sliding';
  sweepHeat = 0;
  playSlide();
  return stone;
}

// Speed that stops near targetX on unswept ice, from v^2 = 2 a d.
function speedFor(targetX) {
  return Math.sqrt(2 * FRICTION * Math.max(40, targetX - HACK_X));
}

// power 0..1: guard ~0.08, draw to the tee ~0.40, firm takeout ~0.77,
// matching speedFor() on unswept ice (v^2 = 2 a d, friction 46).
function playerSpeed() { return 175 + power * 255; }

function playerDeliver() {
  const speed = playerSpeed();
  deliver(0, aimAngle, speed, handle);
  message = 'Stone away — sweep to carry it, ease off to let it curl.';
  subMessage = 'Hold SPACE / mouse to sweep · sweeping straightens the line';
  power = 0;
}

// ---- the Fjord skip ----
function aiShot() {
  const mine = liveStones().filter((s) => s.team === 1);
  const theirs = liveStones().filter((s) => s.team === 0);
  const house = liveStones().filter(inHouse).sort((a, b) => distToTee(a) - distToTee(b));
  const err = (spread) => (Math.random() * 2 - 1) * spread;
  let targetX = TEE_X, targetY = CENTRE_Y, weight = 1.0, call = 'draw to the button';

  const oppBest = house.find((s) => s.team === 0);
  const myBest = house.find((s) => s.team === 1);
  const lastStone = thrown[1] === STONES_PER_END - 1;

  if (oppBest && (!myBest || distToTee(oppBest) < distToTee(myBest)) && distToTee(oppBest) < 78) {
    // Takeout: hit the counting stone full, with enough weight to remove it.
    targetX = oppBest.x; targetY = oppBest.y; weight = 1.34;
    call = 'takeout on the counting stone';
  } else if (myBest && distToTee(myBest) < 60 && !lastStone) {
    // Sitting shot: guard it.
    targetX = HOG_X + 150; targetY = myBest.y + (myBest.y > CENTRE_Y ? 26 : -26);
    weight = 0.99; call = 'guard in front of shot stone';
  } else if (oppBest && distToTee(oppBest) < 95) {
    // Freeze onto their stone.
    targetX = oppBest.x - STONE_R * 2 + 4; targetY = oppBest.y; weight = 1.0;
    call = 'freeze to their stone';
  } else if (theirs.some((s) => !inHouse(s) && s.x > HOG_X && Math.abs(s.y - CENTRE_Y) < 70) && lastStone) {
    targetX = TEE_X - 30; targetY = CENTRE_Y + (Math.random() < 0.5 ? -46 : 46);
    weight = 1.02; call = 'draw around the guard';
  } else {
    targetX = TEE_X + err(18); targetY = CENTRE_Y + err(34);
    weight = 1.0; call = mine.length ? 'draw for another counter' : 'draw to the four-foot';
  }

  // Aim at the target, allowing for curl: aim wide, let the handle bring it in.
  const spin = targetY >= CENTRE_Y ? -1 : 1;
  const aimY = targetY - spin * 34;
  const angle = Math.atan2(aimY - CENTRE_Y, targetX - HACK_X) + err(0.0045);
  const speed = speedFor(targetX) * weight * (1 + err(0.016));
  aiTargetX = targetX;
  message = `Fjord skip calls: ${call}.`;
  subMessage = 'Watch the line — their sweepers are on it.';
  deliver(1, angle, speed, spin);
}

// ---- physics ----
function stepStone(s, dt) {
  if (!s.moving) return;
  const speed = Math.hypot(s.vx, s.vy);
  if (speed <= 0) { s.moving = false; return; }
  const sweeping = s === activeStone && sweepHeat > 0.25;
  const friction = sweeping ? SWEEP_FRICTION : FRICTION;
  // Curl: lateral acceleration perpendicular to travel, stronger as the
  // stone slows, tamed by sweeping. Sign follows the handle.
  const curlAccel = s.spin * CURL * Math.min(2.2, 190 / Math.max(60, speed)) * (sweeping ? 0.35 : 1);
  const px = -s.vy / speed, py = s.vx / speed;
  s.vx += px * curlAccel * dt;
  s.vy += py * curlAccel * dt;
  const ns = Math.max(0, speed - friction * dt);
  if (ns === 0) { s.vx = 0; s.vy = 0; s.moving = false; }
  else { s.vx *= ns / speed; s.vy *= ns / speed; }
  s.x += s.vx * dt;
  s.y += s.vy * dt;
  if (s.x - STONE_R > HOG_X) s.crossedHog = true;
  s.trail.push({ x: s.x, y: s.y });
  if (s.trail.length > 90) s.trail.shift();
  if (sweeping) {
    for (let i = 0; i < 3 && brushTrail.length < 900; i++) {
      brushTrail.push({
        x: s.x + 26 + (Math.random() - 0.5) * 44,
        y: s.y + (Math.random() - 0.5) * 30,
        life: 1, angle: Math.atan2(s.vy, s.vx) + (Math.random() - 0.5) * 0.7,
      });
    }
    if (Math.random() < 0.6) {
      particles.push({ x: s.x + 18, y: s.y + (Math.random() - 0.5) * 36, vx: 30 + Math.random() * 60, vy: (Math.random() - 0.5) * 70, life: 0.5, r: 1 + Math.random() * 2.2 });
    }
  }
}

function collide(dt) {
  const live = liveStones();
  for (let i = 0; i < live.length; i++) {
    for (let j = i + 1; j < live.length; j++) {
      const a = live[i], b = live[j];
      const dx = b.x - a.x, dy = b.y - a.y;
      const d = Math.hypot(dx, dy);
      const min = STONE_R * 2;
      if (d > 0 && d < min) {
        const nx = dx / d, ny = dy / d;
        const overlap = (min - d) / 2;
        a.x -= nx * overlap; a.y -= ny * overlap;
        b.x += nx * overlap; b.y += ny * overlap;
        // Equal-mass elastic exchange along the normal, slight energy loss.
        const va = a.vx * nx + a.vy * ny;
        const vb = b.vx * nx + b.vy * ny;
        a.touchedStone = true; b.touchedStone = true;
        if (va - vb > 0) {
          const impulse = (va - vb) * 0.94;
          a.vx -= impulse * nx; a.vy -= impulse * ny;
          b.vx += impulse * nx; b.vy += impulse * ny;
          a.moving = Math.hypot(a.vx, a.vy) > 4;
          b.moving = Math.hypot(b.vx, b.vy) > 4;
          if (Math.abs(va - vb) > 26) {
            playClack(Math.min(1, Math.abs(va - vb) / 260));
            for (let k = 0; k < 8; k++) {
              particles.push({ x: a.x + nx * STONE_R, y: a.y + ny * STONE_R, vx: (Math.random() - 0.5) * 130, vy: (Math.random() - 0.5) * 130, life: 0.4, r: 1 + Math.random() * 2 });
            }
          }
        }
      }
    }
  }
  for (const s of live) {
    // Out of play: past the back line, off the side, or short of the hog
    // line once everything stops (checked in settle()).
    if (s.x - STONE_R > BACK_X || s.y + STONE_R < SHEET.y || s.y - STONE_R > SHEET.y + SHEET.h || s.x < SHEET.x - 30) {
      s.dead = true; s.moving = false;
    }
    if (s.moving && Math.hypot(s.vx, s.vy) < 5) { s.vx = 0; s.vy = 0; s.moving = false; }
  }
}

function settle() {
  // Hog-line violation: a delivered stone that never crossed and touched
  // nothing is removed.
  if (activeStone && !activeStone.crossedHog && !activeStone.dead) {
    const touched = activeStone.touchedStone;
    if (!touched && activeStone.x < HOG_X) {
      activeStone.dead = true;
      message = 'Hogged — the stone never crossed the hog line and comes off.';
    }
  }
  activeStone = null;
  sweepHeat = 0;
  const totalThrown = thrown[0] + thrown[1];
  if (totalThrown >= STONES_PER_END * 2) {
    const result = endScore();
    endScores.push(result.team === 0 ? [result.points, 0] : result.team === 1 ? [0, result.points] : [0, 0]);
    if (result.team >= 0) {
      score[result.team] += result.points;
      lastScorer = result.team;
      // Hammer passes to the team that did not score.
      hammer = 1 - result.team;
      message = result.team === 0
        ? `End ${end}: Northlight scores ${result.points}.`
        : `End ${end}: Fjord scores ${result.points}.`;
    } else {
      lastScorer = -1;
      message = `End ${end} is blank — hammer stays with ${TEAMS[hammer].name.toLowerCase()}.`;
    }
    if (end >= ENDS) {
      phase = 'match-end';
      subMessage = score[0] > score[1] ? 'Northlight takes the club trophy under the lights.'
        : score[1] > score[0] ? 'Fjord takes it — the rematch is already chalked on the board.'
        : 'All square. The club shares the trophy and the cocoa.';
      if (score[0] !== score[1]) message = `${TEAMS[score[0] > score[1] ? 0 : 1].name} wins ${Math.max(...score)}–${Math.min(...score)}.`;
    } else {
      phase = 'end-break';
      breakTimer = 3.2;
      subMessage = `Score ${score[0]}–${score[1]} · ${TEAMS[hammer].name.toLowerCase()} holds the hammer next end.`;
    }
    return;
  }
  const hoggedNote = message.startsWith('Hogged') ? message : '';
  turn = 1 - turn;
  // Skip a team that has thrown all its stones (hammer order safety).
  if (thrown[turn] >= STONES_PER_END) turn = 1 - turn;
  if (turn === 1) {
    phase = 'ai-think';
    aiTimer = 1.15;
    message = 'Fjord to throw.';
    subMessage = 'Their skip is reading the house…';
  } else {
    phase = 'aim';
    const sitting = endScore();
    message = sitting.team === 0 ? `You are sitting ${sitting.points}. Protect it or add another.`
      : sitting.team === 1 ? `Fjord sits ${sitting.points}. Draw, freeze, or take it out.`
      : 'House is open — draw one to the button.';
    subMessage = 'Aim with the mouse · A/D handle · hold SPACE, release to deliver';
  }
  if (hoggedNote) subMessage = `${hoggedNote} ${subMessage}`;
}

// ---- sound (synthesised, starts on first gesture) ----
let audio = null;
function ensureAudio() {
  if (!audio) {
    try { audio = new (window.AudioContext || window.webkitAudioContext)(); } catch { audio = null; }
  }
  if (audio && audio.state === 'suspended') audio.resume();
}
function tone(freq, dur, gain, type = 'sine') {
  if (!audio) return;
  const o = audio.createOscillator(), g = audio.createGain();
  o.type = type; o.frequency.value = freq;
  g.gain.setValueAtTime(gain, audio.currentTime);
  g.gain.exponentialRampToValueAtTime(0.0001, audio.currentTime + dur);
  o.connect(g).connect(audio.destination);
  o.start(); o.stop(audio.currentTime + dur);
}
function playClack(strength) { tone(1900 + Math.random() * 500, 0.09, 0.12 * strength, 'triangle'); tone(640, 0.06, 0.06 * strength); }
function playSlide() { tone(180, 0.5, 0.035, 'sawtooth'); }

// ---- input ----
function canvasPos(e) {
  const r = canvas.getBoundingClientRect();
  return { x: (e.clientX - r.left) * W / r.width, y: (e.clientY - r.top) * H / r.height };
}
canvas.addEventListener('pointermove', (e) => {
  const p = canvasPos(e);
  mouse.wiggle = Math.min(1, mouse.wiggle + Math.hypot(p.x - mouse.lastX, p.y - mouse.lastY) / 260);
  mouse.lastX = p.x; mouse.lastY = p.y;
  mouse.x = p.x; mouse.y = p.y;
});
canvas.addEventListener('pointerdown', (e) => {
  ensureAudio();
  const p = canvasPos(e); mouse.x = p.x; mouse.y = p.y;
  // Tap the HANDLE box to flip the curl (touch has no A/D keys).
  if ((phase === 'aim' || phase === 'charge') && turn === 0 && p.x >= 566 && p.x <= 816 && p.y >= 574 && p.y <= 640) {
    handle = -handle; return;
  }
  mouse.down = true; pressAction();
});
window.addEventListener('pointerup', () => { mouse.down = false; releaseAction(); });
window.addEventListener('pointercancel', () => { mouse.down = false; releaseAction(); });
window.addEventListener('keydown', (e) => {
  if (e.repeat) return;
  keys[e.key.toLowerCase()] = true;
  ensureAudio();
  if (e.key === ' ') { e.preventDefault(); pressAction(); }
  if (e.key.toLowerCase() === 'a' || e.key === 'ArrowLeft') handle = -1;
  if (e.key.toLowerCase() === 'd' || e.key === 'ArrowRight') handle = 1;
  if (e.key.toLowerCase() === 'r' && phase === 'match-end') resetMatch();
});
window.addEventListener('keyup', (e) => {
  keys[e.key.toLowerCase()] = false;
  if (e.key === ' ') { e.preventDefault(); releaseAction(); }
});

function pressAction() {
  if (phase === 'aim' && turn === 0) { phase = 'charge'; power = 0; chargeDir = 1; }
  else if (phase === 'match-end') resetMatch();
}
function releaseAction() {
  if (phase === 'charge') playerDeliver();
}

// ---- update ----
function update(dt) {
  time += dt;
  mouse.wiggle = Math.max(0, mouse.wiggle - dt * 2.4);
  for (const b of brushTrail) b.life -= dt * 0.16;
  brushTrail = brushTrail.filter((b) => b.life > 0);
  for (const p of particles) { p.x += p.vx * dt; p.y += p.vy * dt; p.life -= dt; }
  particles = particles.filter((p) => p.life > 0);

  if (phase === 'aim' || phase === 'charge') {
    aimAngle = Math.atan2(mouse.y - CENTRE_Y, Math.max(60, mouse.x - HACK_X));
    aimAngle = Math.max(-0.30, Math.min(0.30, aimAngle));
  }
  if (phase === 'charge') {
    power += chargeDir * dt * 0.85;
    if (power >= 1) { power = 1; chargeDir = -1; }
    if (power <= 0) { power = 0; chargeDir = 1; }
  }
  if (phase === 'ai-think') {
    aiTimer -= dt;
    if (aiTimer <= 0) aiShot();
  }
  if (phase === 'end-break') {
    breakTimer -= dt;
    if (breakTimer <= 0) {
      end += 1;
      resetEnd();
      message = `End ${end} of ${ENDS} — ${turn === 0 ? 'you throw first' : 'Fjord throws first'}, ${hammer === 0 ? 'you hold' : 'Fjord holds'} the hammer.`;
      subMessage = turn === 0 ? 'Aim with the mouse · A/D handle · hold SPACE to deliver' : 'Their skip is reading the house…';
      if (turn === 1) { phase = 'ai-think'; aiTimer = 1.1; }
    }
  }
  if (phase === 'sliding') {
    const wantSweep = activeStone && activeStone.team === 0 && (keys[' '] || mouse.down || mouse.wiggle > 0.45);
    // Fjord sweeps only when the stone is dying short of its called target
    // (predicted stop on unswept ice), never all the way through the house.
    const aiSpeed = activeStone ? Math.hypot(activeStone.vx, activeStone.vy) : 0;
    const aiSweeps = activeStone && activeStone.team === 1 && aiSpeed > 70
      && activeStone.x + (aiSpeed * aiSpeed) / (2 * FRICTION) < aiTargetX - 8;
    sweepHeat += ((wantSweep || aiSweeps) ? 1 : -1) * dt * 3.2;
    sweepHeat = Math.max(0, Math.min(1, sweepHeat));
    const steps = 4;
    for (let i = 0; i < steps; i++) {
      for (const s of stones) stepStone(s, dt / steps);
      collide(dt / steps);
    }
    if (!stones.some((s) => s.moving && !s.dead)) settle();
  }
}

// ---- drawing ----
function roundRect(x, y, w, h, r) {
  ctx.beginPath();
  ctx.moveTo(x + r, y);
  ctx.arcTo(x + w, y, x + w, y + h, r);
  ctx.arcTo(x + w, y + h, x, y + h, r);
  ctx.arcTo(x, y + h, x, y, r);
  ctx.arcTo(x, y, x + w, y, r);
  ctx.closePath();
}

function drawBackdrop() {
  const sky = ctx.createLinearGradient(0, 0, 0, H);
  sky.addColorStop(0, '#06182e');
  sky.addColorStop(0.45, '#0a2742');
  sky.addColorStop(1, '#0d2f45');
  ctx.fillStyle = sky;
  ctx.fillRect(0, 0, W, H);
  for (const s of stars) {
    ctx.fillStyle = `rgba(230,244,255,${s.a * (0.7 + 0.3 * Math.sin(time * 1.7 + s.x))})`;
    ctx.beginPath(); ctx.arc(s.x, s.y, s.r, 0, Math.PI * 2); ctx.fill();
  }
  // Aurora ribbons.
  for (let band = 0; band < 3; band++) {
    ctx.beginPath();
    for (let x = -40; x <= W + 40; x += 24) {
      const y = 34 + band * 26 + Math.sin(x / 210 + time * 0.35 + band * 1.4) * 17 + Math.sin(x / 74 - time * 0.2) * 5;
      if (x === -40) ctx.moveTo(x, y); else ctx.lineTo(x, y);
    }
    for (let x = W + 40; x >= -40; x -= 24) {
      const y = 74 + band * 26 + Math.sin(x / 210 + time * 0.35 + band * 1.4) * 17;
      ctx.lineTo(x, y);
    }
    ctx.closePath();
    const g = ctx.createLinearGradient(0, 0, 0, 150);
    g.addColorStop(0, band === 1 ? 'rgba(90,240,200,0.38)' : 'rgba(70,220,170,0.28)');
    g.addColorStop(1, 'rgba(70,220,170,0)');
    ctx.fillStyle = g;
    ctx.fill();
  }
  // Fjord hills and pines behind the sheet.
  ctx.fillStyle = '#0a2036';
  ctx.beginPath();
  ctx.moveTo(0, 150);
  for (let x = 0; x <= W; x += 80) ctx.lineTo(x, 118 + Math.sin(x / 150) * 16);
  ctx.lineTo(W, 150); ctx.closePath(); ctx.fill();
  ctx.fillStyle = '#071a2c';
  for (const p of pines) {
    ctx.beginPath();
    ctx.moveTo(p.x, 152 - p.h);
    ctx.lineTo(p.x - p.w / 2, 152);
    ctx.lineTo(p.x + p.w / 2, 152);
    ctx.closePath(); ctx.fill();
  }
  // Snow banks below the sheet.
  ctx.fillStyle = '#dceef7';
  ctx.beginPath();
  ctx.moveTo(0, H);
  ctx.lineTo(0, 646);
  for (let x = 0; x <= W; x += 64) ctx.lineTo(x, 640 + Math.sin(x / 120 + 2) * 7);
  ctx.lineTo(W, H); ctx.closePath(); ctx.fill();
  ctx.fillStyle = 'rgba(150,190,215,0.35)';
  ctx.fillRect(0, 668, W, 3);
}

function drawSheet() {
  // Boards.
  ctx.save();
  ctx.shadowColor = 'rgba(0,0,0,0.45)';
  ctx.shadowBlur = 26;
  ctx.shadowOffsetY = 10;
  roundRect(SHEET.x - 14, SHEET.y - 14, SHEET.w + 28, SHEET.h + 28, 22);
  ctx.fillStyle = '#5a3d28';
  ctx.fill();
  ctx.restore();
  roundRect(SHEET.x - 14, SHEET.y - 14, SHEET.w + 28, SHEET.h + 28, 22);
  ctx.strokeStyle = '#7a5638'; ctx.lineWidth = 3; ctx.stroke();

  // Ice.
  const ice = ctx.createLinearGradient(SHEET.x, SHEET.y, SHEET.x + SHEET.w, SHEET.y + SHEET.h);
  ice.addColorStop(0, '#e8f4fa');
  ice.addColorStop(0.55, '#d7ecf6');
  ice.addColorStop(1, '#c4e2f2');
  roundRect(SHEET.x, SHEET.y, SHEET.w, SHEET.h, 12);
  ctx.fillStyle = ice; ctx.fill();
  ctx.save();
  roundRect(SHEET.x, SHEET.y, SHEET.w, SHEET.h, 12);
  ctx.clip();
  for (const p of pebbles) {
    ctx.fillStyle = `rgba(255,255,255,${p.a})`;
    ctx.beginPath(); ctx.arc(p.x, p.y, p.r, 0, Math.PI * 2); ctx.fill();
  }
  // Skate-polish sheen bands.
  for (let i = 0; i < 5; i++) {
    const x = SHEET.x + 120 + i * 230 + Math.sin(time * 0.4 + i) * 8;
    const sheen = ctx.createLinearGradient(x - 70, 0, x + 70, 0);
    sheen.addColorStop(0, 'rgba(255,255,255,0)');
    sheen.addColorStop(0.5, 'rgba(255,255,255,0.10)');
    sheen.addColorStop(1, 'rgba(255,255,255,0)');
    ctx.fillStyle = sheen;
    ctx.fillRect(x - 70, SHEET.y, 140, SHEET.h);
  }

  // House rings: 12, 8, 4 foot and the button.
  const rings = [
    [HOUSE_R, '#2e6fb7'], [HOUSE_R * 0.75, '#f4f9fc'],
    [HOUSE_R * 0.5, '#d94f3d'], [HOUSE_R * 0.25, '#f4f9fc'],
  ];
  for (const [r, colour] of rings) {
    ctx.beginPath(); ctx.arc(TEE_X, CENTRE_Y, r, 0, Math.PI * 2);
    ctx.fillStyle = colour; ctx.fill();
  }
  ctx.beginPath(); ctx.arc(TEE_X, CENTRE_Y, 7, 0, Math.PI * 2);
  ctx.fillStyle = '#173a5c'; ctx.fill();

  // Lines.
  ctx.lineWidth = 3;
  const line = (x, colour, dash = []) => {
    ctx.strokeStyle = colour; ctx.setLineDash(dash);
    ctx.beginPath(); ctx.moveTo(x, SHEET.y + 8); ctx.lineTo(x, SHEET.y + SHEET.h - 8); ctx.stroke();
    ctx.setLineDash([]);
  };
  line(HOG_X, '#d94f3d');                       // hog line
  line(TEE_X, 'rgba(23,58,92,0.55)');           // tee line
  line(BACK_X, 'rgba(23,58,92,0.55)');          // back line
  ctx.strokeStyle = 'rgba(23,58,92,0.4)';
  ctx.beginPath(); ctx.moveTo(SHEET.x + 10, CENTRE_Y); ctx.lineTo(SHEET.x + SHEET.w - 10, CENTRE_Y); ctx.stroke();
  // Guard zone tint between hog and tee, outside the house.
  ctx.fillStyle = 'rgba(46,111,183,0.06)';
  ctx.fillRect(HOG_X, SHEET.y + 8, TEE_X - HOUSE_R - HOG_X, SHEET.h - 16);

  // Hack.
  ctx.fillStyle = '#173a5c';
  roundRect(HACK_X - 26, CENTRE_Y - 5, 34, 10, 4); ctx.fill();
  ctx.fillStyle = '#f4f9fc';
  ctx.font = '600 13px Georgia, serif';
  ctx.textAlign = 'center';
  ctx.fillStyle = 'rgba(23,58,92,0.65)';
  ctx.fillText('HOG LINE', HOG_X, SHEET.y + 26);
  ctx.fillText('GUARD ZONE', (HOG_X + TEE_X - HOUSE_R) / 2, SHEET.y + SHEET.h - 16);
  ctx.fillText('BACK LINE', BACK_X, SHEET.y + 26);
  ctx.restore();

  // Far-end house (faint, behind the hack) and club lettering on the ice.
  ctx.save();
  ctx.globalAlpha = 0.16;
  for (const [r, colour] of rings) {
    ctx.beginPath(); ctx.arc(HACK_X + 6, CENTRE_Y, r * 0.82, 0, Math.PI * 2);
    ctx.fillStyle = colour; ctx.fill();
  }
  ctx.restore();
  ctx.fillStyle = 'rgba(23,58,92,0.34)';
  ctx.font = '700 25px Georgia, serif';
  ctx.textAlign = 'center';
  ctx.fillText('N O R T H L I G H T', 610, SHEET.y + 44);
  ctx.font = 'italic 15px Georgia, serif';
  ctx.fillText('est. under the lights · sheet one', 610, SHEET.y + SHEET.h - 38);
  // Lanterns along the boards.
  for (let i = 0; i < 9; i++) {
    const lx = SHEET.x + 40 + i * 128, ly = SHEET.y - 8;
    const glow = ctx.createRadialGradient(lx, ly, 2, lx, ly, 30);
    glow.addColorStop(0, 'rgba(255,205,84,0.85)');
    glow.addColorStop(1, 'rgba(255,205,84,0)');
    ctx.fillStyle = glow;
    ctx.beginPath(); ctx.arc(lx, ly, 30, 0, Math.PI * 2); ctx.fill();
    ctx.fillStyle = '#ffcd54';
    ctx.beginPath(); ctx.arc(lx, ly, 4.5, 0, Math.PI * 2); ctx.fill();
  }

  // Brush trail: frost streaks where the sweepers worked.
  for (const b of brushTrail) {
    ctx.save();
    ctx.translate(b.x, b.y);
    ctx.rotate(b.angle);
    ctx.fillStyle = `rgba(255,255,255,${0.5 * b.life})`;
    roundRect(-16, -3.2, 32, 6.4, 3.2);
    ctx.fill();
    ctx.restore();
  }
}

function drawStone(s, counting) {
  // Trail of the travelling stone.
  if (s.trail.length > 2 && s.moving) {
    ctx.beginPath();
    s.trail.forEach((p, i) => { if (i === 0) ctx.moveTo(p.x, p.y); else ctx.lineTo(p.x, p.y); });
    ctx.strokeStyle = 'rgba(255,255,255,0.55)';
    ctx.lineWidth = 5; ctx.lineCap = 'round'; ctx.stroke();
  }
  const team = TEAMS[s.team];
  ctx.save();
  ctx.shadowColor = 'rgba(20,50,80,0.4)';
  ctx.shadowBlur = 7; ctx.shadowOffsetY = 4;
  const granite = ctx.createRadialGradient(s.x - 6, s.y - 7, 3, s.x, s.y, STONE_R + 2);
  granite.addColorStop(0, '#9fb2bf');
  granite.addColorStop(0.55, '#5d7182');
  granite.addColorStop(1, '#33465a');
  ctx.beginPath(); ctx.arc(s.x, s.y, STONE_R, 0, Math.PI * 2);
  ctx.fillStyle = granite; ctx.fill();
  ctx.restore();
  // Granite speckle.
  const srng = mulberry(Math.round(s.x * 7 + s.y * 13 + s.team * 101));
  ctx.fillStyle = 'rgba(230,240,248,0.5)';
  for (let i = 0; i < 14; i++) {
    const a = srng() * Math.PI * 2, r = srng() * (STONE_R - 3);
    ctx.beginPath(); ctx.arc(s.x + Math.cos(a) * r, s.y + Math.sin(a) * r, 0.9, 0, Math.PI * 2); ctx.fill();
  }
  // Coloured band and handle.
  ctx.beginPath(); ctx.arc(s.x, s.y, STONE_R - 4.5, 0, Math.PI * 2);
  ctx.strokeStyle = team.colour; ctx.lineWidth = 5; ctx.stroke();
  ctx.beginPath(); ctx.arc(s.x, s.y, 7.5, 0, Math.PI * 2);
  ctx.fillStyle = team.dark; ctx.fill();
  const ha = time * 0.6 * s.spin + s.x * 0.01;
  ctx.strokeStyle = team.light; ctx.lineWidth = 3.4; ctx.lineCap = 'round';
  ctx.beginPath();
  ctx.moveTo(s.x - Math.cos(ha) * 6, s.y - Math.sin(ha) * 6);
  ctx.lineTo(s.x + Math.cos(ha) * 6, s.y + Math.sin(ha) * 6);
  ctx.stroke();
  if (counting) {
    ctx.beginPath(); ctx.arc(s.x, s.y, STONE_R + 6 + Math.sin(time * 3) * 1.6, 0, Math.PI * 2);
    ctx.strokeStyle = 'rgba(255,205,84,0.95)'; ctx.lineWidth = 3; ctx.stroke();
  }
}

function drawSweepers() {
  if (!activeStone || !activeStone.moving) return;
  const s = activeStone;
  const speed = Math.hypot(s.vx, s.vy);
  if (speed < 30) return;
  const ang = Math.atan2(s.vy, s.vx);
  for (const side of [-1, 1]) {
    const bx = s.x + Math.cos(ang) * 42 - Math.sin(ang) * side * 34;
    const by = s.y + Math.sin(ang) * 42 + Math.cos(ang) * side * 34;
    const scrub = Math.sin(time * 26 + side * 2) * (4 + sweepHeat * 7);
    // Brush head scrubbing ahead of the stone.
    ctx.save();
    ctx.translate(bx + Math.cos(ang + Math.PI / 2) * scrub, by + Math.sin(ang + Math.PI / 2) * scrub);
    ctx.rotate(ang);
    ctx.fillStyle = TEAMS[s.team].colour;
    roundRect(-15, -4.5, 30, 9, 4); ctx.fill();
    ctx.strokeStyle = '#3a2a1c'; ctx.lineWidth = 3;
    ctx.beginPath(); ctx.moveTo(0, 0); ctx.lineTo(-30, side * -16); ctx.stroke();
    ctx.restore();
    // Sweeper: simple top-down club figure.
    const fx = bx - Math.cos(ang) * 46 - Math.sin(ang) * side * 10, fy = by - Math.sin(ang) * 46 + Math.cos(ang) * side * 10;
    ctx.beginPath(); ctx.arc(fx, fy, 11, 0, Math.PI * 2);
    ctx.fillStyle = TEAMS[s.team].dark; ctx.fill();
    ctx.beginPath(); ctx.arc(fx, fy, 6.5, 0, Math.PI * 2);
    ctx.fillStyle = '#f2c9a4'; ctx.fill();
    ctx.beginPath(); ctx.arc(fx, fy - 2, 6.5, Math.PI, Math.PI * 2);
    ctx.fillStyle = TEAMS[s.team].colour; ctx.fill();
  }
  if (sweepHeat > 0.25) {
    ctx.fillStyle = 'rgba(23,58,92,0.85)';
    ctx.font = '700 17px Georgia, serif';
    ctx.textAlign = 'center';
    ctx.fillText('SWEEP!', s.x + 10, s.y - 44);
  }
}

function drawAim() {
  if (!((phase === 'aim' || phase === 'charge') && turn === 0)) return;
  // Predicted line with curl, dotted.
  let x = HACK_X, y = CENTRE_Y;
  const speed = phase === 'charge' ? playerSpeed() : speedFor(TEE_X);
  let vx = Math.cos(aimAngle) * speed, vy = Math.sin(aimAngle) * speed;
  ctx.fillStyle = 'rgba(23,58,92,0.75)';
  for (let i = 0; i < 130; i++) {
    const sp = Math.hypot(vx, vy);
    if (sp < 12) break;
    const curl = handle * CURL * Math.min(2.2, 190 / Math.max(60, sp));
    vx += (-vy / sp) * curl * 0.055;
    vy += (vx / sp) * curl * 0.055;
    const ns = Math.max(0, sp - FRICTION * 0.055);
    vx *= ns / sp; vy *= ns / sp;
    x += vx * 0.055; y += vy * 0.055;
    if (liveStones().some((st) => Math.hypot(st.x - x, st.y - y) < STONE_R * 2)) break;
    if (i % 3 === 0) {
      ctx.beginPath(); ctx.arc(x, y, 3.2 - i / 90, 0, Math.PI * 2); ctx.fill();
    }
    if (x > BACK_X + 20 || y < SHEET.y || y > SHEET.y + SHEET.h) break;
  }
  // Ghost stone at rest point.
  ctx.beginPath(); ctx.arc(x, y, STONE_R, 0, Math.PI * 2);
  ctx.strokeStyle = 'rgba(255,107,87,0.9)'; ctx.lineWidth = 2.5;
  ctx.setLineDash([5, 5]); ctx.stroke(); ctx.setLineDash([]);
  // Stone in the hack.
  drawStone({ x: HACK_X, y: CENTRE_Y, team: 0, spin: handle, moving: false, trail: [] }, false);
  // Broom target where the skip holds the brush.
  const tx = HACK_X + Math.cos(aimAngle) * 760, ty = CENTRE_Y + Math.sin(aimAngle) * 760;
  ctx.strokeStyle = '#c73e2c'; ctx.lineWidth = 4; ctx.lineCap = 'round';
  ctx.beginPath(); ctx.moveTo(tx, ty - 18); ctx.lineTo(tx, ty + 18); ctx.stroke();
  ctx.fillStyle = '#c73e2c';
  roundRect(tx - 4, ty + 16, 8, 16, 3); ctx.fill();

  // Power meter.
  const mx = 150, my = 604, mw = 380;
  ctx.fillStyle = 'rgba(7,26,44,0.94)';
  roundRect(mx - 14, my - 30, mw + 28, 66, 12); ctx.fill();
  ctx.fillStyle = '#dceef7';
  ctx.font = '600 14px Georgia, serif'; ctx.textAlign = 'left';
  ctx.fillText(phase === 'charge' ? 'WEIGHT — release to deliver' : 'WEIGHT — hold SPACE / mouse', mx, my - 10);
  const grad = ctx.createLinearGradient(mx, 0, mx + mw, 0);
  grad.addColorStop(0, '#19b8a6'); grad.addColorStop(0.55, '#ffcd54'); grad.addColorStop(1, '#ff6b57');
  ctx.fillStyle = 'rgba(255,255,255,0.16)';
  roundRect(mx, my, mw, 14, 7); ctx.fill();
  ctx.fillStyle = grad;
  if (power > 0) { roundRect(mx, my, mw * power, 14, 7); ctx.fill(); }
  ctx.fillStyle = '#dceef7'; ctx.font = '12px Georgia, serif';
  ctx.fillText('guard', mx, my + 30);
  ctx.textAlign = 'center'; ctx.fillText('draw', mx + mw * 0.40, my + 30);
  ctx.textAlign = 'center'; ctx.fillText('takeout', mx + mw * 0.77, my + 30);
  // Handle indicator.
  ctx.textAlign = 'left';
  ctx.fillStyle = 'rgba(7,26,44,0.94)';
  roundRect(566, my - 30, 250, 66, 12); ctx.fill();
  ctx.fillStyle = '#dceef7'; ctx.font = '600 14px Georgia, serif';
  ctx.fillText(`HANDLE ${handle > 0 ? '↷ curls right (D)' : '↶ curls left (A)'}`, 580, my - 10);
  ctx.font = '12px Georgia, serif';
  ctx.fillText('aim wide of the broom, let it curl in', 580, my + 12);
}

function drawHud() {
  // Title.
  ctx.textAlign = 'left';
  ctx.fillStyle = '#f4f9fc';
  ctx.font = '700 34px Georgia, serif';
  ctx.fillText('NORTHLIGHT CURLING CLUB', 42, 58);
  ctx.font = 'italic 16px Georgia, serif';
  ctx.fillStyle = 'rgba(220,238,247,0.85)';
  ctx.fillText('three ends under the aurora · closest stone scores', 44, 84);

  // Scoreboard.
  const bx = 806, by = 22, bw = 432, bh = 104;
  ctx.fillStyle = 'rgba(7,26,44,0.78)';
  roundRect(bx, by, bw, bh, 14); ctx.fill();
  ctx.strokeStyle = 'rgba(160,210,235,0.4)'; ctx.lineWidth = 1.5; ctx.stroke();
  ctx.font = '600 13px Georgia, serif'; ctx.fillStyle = 'rgba(220,238,247,0.75)';
  ctx.fillText(`END ${Math.min(end, ENDS)} OF ${ENDS}`, bx + 18, by + 24);
  ctx.textAlign = 'right';
  ctx.fillText(`HAMMER: ${TEAMS[hammer].name}`, bx + bw - 18, by + 24);
  ctx.textAlign = 'left';
  TEAMS.forEach((team, i) => {
    const y = by + 52 + i * 30;
    ctx.beginPath(); ctx.arc(bx + 28, y - 6, 10, 0, Math.PI * 2);
    ctx.fillStyle = team.colour; ctx.fill();
    ctx.fillStyle = '#f4f9fc';
    ctx.font = '700 19px Georgia, serif';
    ctx.fillText(team.name + (hammer === i ? '  ⚒' : ''), bx + 48, y);
    // Stones remaining this end.
    for (let k = 0; k < STONES_PER_END; k++) {
      ctx.beginPath();
      ctx.arc(bx + 238 + k * 24, y - 6, 8, 0, Math.PI * 2);
      ctx.fillStyle = k < STONES_PER_END - thrown[i] ? team.colour : 'rgba(255,255,255,0.16)';
      ctx.fill();
    }
    ctx.textAlign = 'right';
    ctx.fillStyle = '#f4f9fc';
    ctx.font = '700 26px Georgia, serif';
    ctx.fillText(String(score[i]), bx + bw - 20, y + 2);
    ctx.textAlign = 'left';
  });
  // End-by-end strip.
  ctx.font = '12px Georgia, serif'; ctx.fillStyle = 'rgba(220,238,247,0.7)';
  const strip = endScores.map((s, i) => `E${i + 1} ${s[0]}–${s[1]}`).join('   ');
  if (strip) ctx.fillText(strip, bx + 18, by + bh - 8);

  // Message banner.
  ctx.fillStyle = 'rgba(7,26,44,0.94)';
  roundRect(42, 612, phase === 'aim' || phase === 'charge' ? 0 : 760, 0, 1); // no-op keep layout stable
  if (!(phase === 'aim' || phase === 'charge')) {
    roundRect(120, 600, 760, 70, 14); ctx.fill();
    ctx.fillStyle = '#f4f9fc';
    ctx.font = '700 21px Georgia, serif'; ctx.textAlign = 'left';
    ctx.fillText(message, 144, 630);
    ctx.font = 'italic 15px Georgia, serif';
    ctx.fillStyle = 'rgba(220,238,247,0.85)';
    ctx.fillText(subMessage, 144, 656);
  } else {
    ctx.fillStyle = 'rgba(7,26,44,0.94)';
    roundRect(852, 600, 386, 70, 14); ctx.fill();
    ctx.fillStyle = '#f4f9fc';
    ctx.font = '700 16px Georgia, serif';
    wrapText(message, 872, 628, 350, 20);
  }
  // Sitting score chip.
  const sitting = endScore();
  if (sitting.team >= 0 && phase !== 'match-end') {
    ctx.fillStyle = TEAMS[sitting.team].dark;
    roundRect(42, 104, 250, 34, 17); ctx.fill();
    ctx.fillStyle = '#fff';
    ctx.font = '700 15px Georgia, serif'; ctx.textAlign = 'left';
    ctx.fillText(`${TEAMS[sitting.team].name} SITTING ${sitting.points}`, 60, 126);
  }
  if (phase === 'match-end') {
    ctx.fillStyle = 'rgba(7,26,44,0.22)';
    ctx.fillRect(0, 0, W, H);
    ctx.fillStyle = 'rgba(7,26,44,0.92)';
    roundRect(252, 252, 520, 216, 20); ctx.fill();
    ctx.strokeStyle = 'rgba(255,205,84,0.7)'; ctx.lineWidth = 2; ctx.stroke();
    ctx.textAlign = 'center';
    ctx.fillStyle = '#ffcd54';
    ctx.font = '700 42px Georgia, serif';
    ctx.fillText(score[0] === score[1] ? 'ALL SQUARE' : `${TEAMS[score[0] > score[1] ? 0 : 1].name} WINS`, 512, 320);
    ctx.fillStyle = '#f4f9fc';
    ctx.font = '700 64px Georgia, serif';
    ctx.fillText(`${score[0]} — ${score[1]}`, 512, 388);
    ctx.font = 'italic 17px Georgia, serif';
    ctx.fillStyle = 'rgba(220,238,247,0.9)';
    ctx.fillText(subMessage, 512, 424);
    ctx.font = '600 15px Georgia, serif';
    ctx.fillText('Press R or click for the rematch', 512, 452);
  }
}

function wrapText(text, x, y, maxWidth, lineHeight) {
  const words = text.split(' ');
  let line = '', yy = y;
  for (const word of words) {
    const test = line ? `${line} ${word}` : word;
    if (ctx.measureText(test).width > maxWidth && line) {
      ctx.fillText(line, x, yy); line = word; yy += lineHeight;
    } else line = test;
  }
  if (line) ctx.fillText(line, x, yy);
}

function draw() {
  drawBackdrop();
  drawSheet();
  const counting = new Set(endScore().counting);
  for (const s of liveStones()) if (!s.moving) drawStone(s, counting.has(s));
  for (const s of liveStones()) if (s.moving) drawStone(s, counting.has(s));
  drawSweepers();
  for (const p of particles) {
    ctx.fillStyle = `rgba(255,255,255,${Math.max(0, p.life)})`;
    ctx.beginPath(); ctx.arc(p.x, p.y, p.r, 0, Math.PI * 2); ctx.fill();
  }
  drawAim();
  drawHud();
}

// ---- pinned screenshot states (real game states, ?shot=…) ----
function placeStone(x, y, team, spin = 1) {
  const s = { x, y, vx: 0, vy: 0, team, spin, moving: false, dead: false, crossedHog: true, trail: [] };
  stones.push(s);
  return s;
}
function frostTrail(x0, y0, x1, y1, n = 26) {
  for (let i = 0; i < n; i++) {
    const t = i / n;
    brushTrail.push({
      x: x0 + (x1 - x0) * t + Math.sin(t * 9) * 12,
      y: y0 + (y1 - y0) * t + Math.cos(t * 7) * 10,
      life: 0.55 + t * 0.45,
      angle: Math.atan2(y1 - y0, x1 - x0) + Math.sin(t * 9) * 0.35,
    });
  }
}
function setupShot(name) {
  resetMatch();
  if (name === 'delivery') {
    end = 2; score = [2, 1]; endScores = [[2, 0]]; hammer = 0; thrown = [2, 2]; turn = 0;
    placeStone(TEE_X - 24, CENTRE_Y - 40, 1, -1);
    placeStone(TEE_X + 52, CENTRE_Y + 34, 0, 1);
    placeStone(TEE_X - 150, CENTRE_Y + 58, 0, -1);          // guard
    placeStone(HOG_X + 170, CENTRE_Y - 88, 1, 1);          // long guard
    const s = placeStone(690, CENTRE_Y - 26, 0, 1);
    s.vx = 210; s.vy = 14; s.moving = true;
    s.trail = Array.from({ length: 40 }, (_, i) => ({ x: 690 - (40 - i) * 7, y: CENTRE_Y - 26 - (40 - i) * 0.55 }));
    activeStone = s; phase = 'sliding'; sweepHeat = 1;
    frostTrail(470, CENTRE_Y - 52, 716, CENTRE_Y - 18, 30);
    message = 'Stone away — sweep to carry it past the guard.';
    subMessage = 'Hold SPACE / mouse to sweep · sweeping straightens the line';
  } else if (name === 'house') {
    end = 3; score = [3, 3]; endScores = [[2, 0], [1, 3]]; hammer = 1; thrown = [3, 3]; turn = 0;
    placeStone(TEE_X - 12, CENTRE_Y + 10, 0, 1);
    placeStone(TEE_X + 38, CENTRE_Y - 30, 0, -1);
    placeStone(TEE_X - 58, CENTRE_Y - 52, 1, 1);
    placeStone(TEE_X + 84, CENTRE_Y + 58, 1, -1);
    placeStone(TEE_X - 168, CENTRE_Y - 20, 0, 1);           // centre guard
    placeStone(HOG_X + 210, CENTRE_Y + 96, 1, -1);
    phase = 'charge'; aimAngle = -0.045; handle = 1; power = 0.42;
    frostTrail(560, CENTRE_Y + 40, 930, CENTRE_Y - 6, 26);
    message = 'You are sitting 2. Protect it or add another.';
    subMessage = 'Aim with the mouse · A/D handle · hold SPACE, release to deliver';
  } else if (name === 'takeout') {
    end = 2; score = [2, 1]; endScores = [[2, 0]]; hammer = 0; thrown = [3, 3]; turn = 0;
    placeStone(TEE_X - 30, CENTRE_Y - 18, 1, 1);
    placeStone(TEE_X + 46, CENTRE_Y + 44, 1, -1);
    placeStone(TEE_X - 86, CENTRE_Y + 66, 0, 1);
    const s = placeStone(TEE_X - 118, CENTRE_Y - 30, 0, -1);
    s.vx = 330; s.vy = 42; s.moving = true;
    s.trail = Array.from({ length: 44 }, (_, i) => ({ x: s.x - (44 - i) * 8, y: s.y - (44 - i) * 1.0 }));
    activeStone = s; phase = 'sliding'; sweepHeat = 0.9;
    frostTrail(520, CENTRE_Y - 74, 920, CENTRE_Y - 22, 30);
    for (let i = 0; i < 16; i++) particles.push({ x: s.x + 30 + Math.random() * 30, y: s.y + (Math.random() - 0.5) * 50, vx: 60, vy: 0, life: 0.6, r: 1.6 });
    message = 'Takeout weight — right on the nose.';
    subMessage = 'Fjord sits 2 · one stone to change the end';
  } else if (name === 'final') {
    end = 3; score = [4, 3]; endScores = [[2, 0], [1, 3], [1, 0]]; hammer = 1; thrown = [4, 4];
    placeStone(TEE_X - 16, CENTRE_Y - 8, 0, 1);
    placeStone(TEE_X + 54, CENTRE_Y + 30, 1, -1);
    placeStone(TEE_X - 70, CENTRE_Y + 58, 1, 1);
    placeStone(TEE_X + 96, CENTRE_Y - 62, 0, -1);
    placeStone(TEE_X - 176, CENTRE_Y + 14, 0, 1);
    phase = 'match-end';
    frostTrail(540, CENTRE_Y - 30, 950, CENTRE_Y + 2, 24);
    message = 'NORTHLIGHT wins 4–3.';
    subMessage = 'Northlight takes the club trophy under the lights.';
  }
}

resetMatch();
if (shotMode) setupShot(shotMode);

let last = performance.now();
function frame(now) {
  const dt = Math.min(0.05, (now - last) / 1000);
  last = now;
  if (!shotMode) update(dt);
  else time += dt;
  draw();
  if (shotMode) window.__shotReady = true;
  requestAnimationFrame(frame);
}
requestAnimationFrame(frame);

// Exposed for the headless rule tests (tools/test.mjs).
window.__curling = { endScore, speedFor, playerSpeed, deliver, settle, resetMatch, placeStone, update, getState: () => ({ stones, score, end, phase, thrown, turn }), setPower: (v) => { power = v; } };
