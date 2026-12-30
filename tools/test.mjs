// Headless rule tests: stub the DOM, load the game module, exercise scoring.
import { readFileSync } from 'node:fs';
import vm from 'node:vm';

const noop = () => {};
const gradient = { addColorStop: noop };
const ctxStub = new Proxy({}, {
  get: (t, k) => (k === 'createLinearGradient' || k === 'createRadialGradient' ? () => gradient
    : k === 'measureText' ? () => ({ width: 10 }) : noop),
  set: () => true,
});
const canvasStub = { getContext: () => ctxStub, addEventListener: noop, getBoundingClientRect: () => ({ left: 0, top: 0, width: 1280, height: 720 }) };
const sandbox = {
  console, performance, URLSearchParams,
  document: { getElementById: () => canvasStub },
  location: { search: '' },
  requestAnimationFrame: noop,
};
sandbox.window = sandbox;
sandbox.window.addEventListener = noop;
vm.createContext(sandbox);
vm.runInContext(readFileSync(new URL('../game/src/app.js', import.meta.url), 'utf8'), sandbox);

const C = sandbox.window.__curling;
let passed = 0;
const check = (name, cond) => {
  if (!cond) { console.error('FAIL', name); process.exitCode = 1; }
  else { passed += 1; console.log('ok', name); }
};

// Closest-stone scoring: two coral inside teal's best = 2 points.
C.resetMatch();
C.placeStone(1010 - 10, 365, 0); C.placeStone(1010 + 30, 365, 0); C.placeStone(1010 + 70, 365, 1);
let r = C.endScore();
check('two counters score 2', r.team === 0 && r.points === 2);

// Opponent closer cuts the count.
C.resetMatch();
C.placeStone(1010 - 8, 365, 1); C.placeStone(1010 + 25, 365, 0); C.placeStone(1010 + 40, 365, 0);
r = C.endScore();
check('shot stone cuts count to 1', r.team === 1 && r.points === 1);

// Blank end: nothing in the house.
C.resetMatch();
C.placeStone(700, 365, 0); C.placeStone(760, 300, 1);
r = C.endScore();
check('blank end', r.team === -1 && r.points === 0);

// Draw weight reaches the tee area; guard weight stops short of the house.
check('draw speed sane', C.speedFor(1010) > 240 && C.speedFor(1010) < 340);
check('guard speed softer', C.speedFor(650) < C.speedFor(1010));

console.log(`${passed} checks passed`);

// Regression: opening must not soft-lock (Fjord throws first via ai-think).
C.resetMatch();
check('opening goes to ai-think, not locked aim', C.getState().phase === 'ai-think' && C.getState().turn === 1);

// Regression: player weight mapping matches the physics (draw ~0.40).
C.setPower(0.40);
check('draw power reaches tee speed', Math.abs(C.playerSpeed() - C.speedFor(1010)) < 12);
C.setPower(0.08);
check('guard power stops short of house', C.playerSpeed() < C.speedFor(892));
C.setPower(0.77);
check('takeout power is firm', C.playerSpeed() > C.speedFor(1010) * 1.25);
console.log('regression checks done');
