// geobukseon — Armor controller for battle.training Season 3 (s3.0.1)
// Objective-control bot: an APC owns the heavy centre, a tank kills whatever comes to
// contest it, light hulls take the flank and screen. Distance-field navigation, lead &
// stop-to-shoot gunnery, friendly-fire checks, artillery dodging.
// All numbers come from h.rules. Every value sent is an integer.

const FP = 65536;
const FULL = 4096;

let R, MP, W, H, side, spawnT, enemySpawnT, objs = [], centreIdx = -1;
let pass, ground, heights, fields = [], spawnField = -1, clear = null;
let mem = new Map();      // enemy id -> {id, kind, x, y, heading, speed, hpFrac, tick}
let backoff = new Map();  // unit id -> {until, steer}
let stuckT = new Map();   // unit id -> ticks blocked
let sayAt = -999;

const tileOf = (v) => Math.floor(v / FP);
const centreOf = (t) => (t << 16) + 32768;
const clamp = (v, a, b) => (v < a ? a : v > b ? b : v);
const dist2 = (ax, ay, bx, by) => {
  const dx = bx - ax, dy = by - ay;
  return Math.sqrt(dx * dx + dy * dy);
};
const angTo = (ax, ay, bx, by) => {
  const a = Math.atan2(by - ay, bx - ax) / (2 * Math.PI);
  return Math.round(a * FULL) & (FULL - 1);
};
const angDiff = (a, b) => {
  let d = (b - a) & (FULL - 1);
  return d > FULL / 2 ? d - FULL : d;
};

function passTile(tx, ty) {
  if (tx < 0 || ty < 0 || tx >= W || ty >= H) return false;
  const c = MP.terrain[ty * W + tx];
  return (R.terrainSpeed[c] ?? 0) > 0;
}

// ---------- distance fields (Dijkstra over passable tiles) ----------
function buildField(tx, ty) {
  const n = W * H;
  const dist = new Int32Array(n).fill(-1);
  if (!passTile(tx, ty)) {
    // nearest passable neighbour
    let best = -1, bd = 1e9;
    for (let dy = -1; dy <= 1; dy++) for (let dx = -1; dx <= 1; dx++) {
      const x = tx + dx, y = ty + dy;
      if (passTile(x, y)) { const d = dx * dx + dy * dy; if (d < bd) { bd = d; best = y * W + x; } }
    }
    if (best < 0) return dist;
    tx = best % W; ty = (best / W) | 0;
  }
  const cost = new Int32Array(n);
  for (let i = 0; i < n; i++) {
    const sp = R.terrainSpeed[MP.terrain[i]] ?? 0;
    cost[i] = sp > 0 ? Math.max(1, Math.round((65536 / sp) * 4)) + (3 - Math.min(3, clear ? clear[i] : 3)) * 4 : 0;
  }
  const dxs = [1, -1, 0, 0, 1, 1, -1, -1], dys = [0, 0, 1, -1, 1, -1, 1, -1];
  const start = ty * W + tx;
  dist[start] = 0;
  // binary heap of [dist, index]
  const heapD = [], heapI = [];
  const swap = (a, b) => {
    const td = heapD[a]; heapD[a] = heapD[b]; heapD[b] = td;
    const ti = heapI[a]; heapI[a] = heapI[b]; heapI[b] = ti;
  };
  const push = (d, i) => {
    heapD.push(d); heapI.push(i);
    let k = heapD.length - 1;
    while (k > 0) {
      const p = (k - 1) >> 1;
      if (heapD[p] <= heapD[k]) break;
      swap(p, k); k = p;
    }
  };
  const pop = () => {
    const d = heapD[0], i = heapI[0];
    const ld = heapD.pop(), li = heapI.pop();
    if (heapD.length) {
      heapD[0] = ld; heapI[0] = li;
      let k = 0;
      for (;;) {
        const l = k * 2 + 1, r = l + 1;
        let m = k;
        if (l < heapD.length && heapD[l] < heapD[m]) m = l;
        if (r < heapD.length && heapD[r] < heapD[m]) m = r;
        if (m === k) break;
        swap(m, k); k = m;
      }
    }
    return [d, i];
  };
  push(0, start);
  let guard = 0;
  while (heapD.length && guard++ < n * 8) {
    const [d, i] = pop();
    if (dist[i] !== d) continue;
    const x = i % W, y = (i / W) | 0;
    for (let k = 0; k < 8; k++) {
      const nx = x + dxs[k], ny = y + dys[k];
      if (nx < 0 || ny < 0 || nx >= W || ny >= H) continue;
      const ni = ny * W + nx;
      const c = cost[ni];
      if (!c) continue;
      if (k >= 4 && (!cost[y * W + nx] || !cost[ny * W + x])) continue; // no corner slip
      const nd = d + c + (k >= 4 ? 1 : 0);
      if (dist[ni] < 0 || nd < dist[ni]) {
        dist[ni] = nd;
        push(nd, ni);
      }
    }
  }
  return dist;
}

// value of field at a position (bilinear-ish: nearest tile)
function fieldAt(field, x, y) {
  const tx = clamp(tileOf(x), 0, W - 1), ty = clamp(tileOf(y), 0, H - 1);
  return field[ty * W + tx];
}

// straight-line passability for hull movement
function clearLine(ax, ay, bx, by, step, halfW) {
  const d = dist2(ax, ay, bx, by);
  if (d < 1) return true;
  const n = Math.max(2, Math.ceil(d / (step || (FP * 0.5))));
  const ux = (bx - ax) / d, uy = (by - ay) / d;
  const px = -uy, py = ux;
  const hw = (halfW === undefined ? 0.55 : halfW) * FP;
  for (let i = 1; i <= n; i++) {
    const t = i / n;
    const x = ax + (bx - ax) * t, y = ay + (by - ay) * t;
    if (!passTile(tileOf(x), tileOf(y))) return false;
    if (hw > 0) {
      if (!passTile(tileOf(x + px * hw), tileOf(y + py * hw))) return false;
      if (!passTile(tileOf(x - px * hw), tileOf(y - py * hw))) return false;
    }
  }
  return true;
}

// choose a waypoint by walking down the field gradient, then smoothing
function waypoint(u, field) {
  let tx = clamp(tileOf(u.x), 0, W - 1), ty = clamp(tileOf(u.y), 0, H - 1);
  const startTx = tx, startTy = ty;
  let best = null, bestVal = field[ty * W + tx];
  if (bestVal < 0) bestVal = 1e9;
  const dxs = [1, -1, 0, 0, 1, 1, -1, -1], dys = [0, 0, 1, -1, 1, -1, 1, -1];
  let path = [];
  for (let step = 0; step < 14; step++) {
    best = null;
    let bv = field[ty * W + tx];
    if (bv < 0) bv = 1e9;
    for (let k = 0; k < 8; k++) {
      const nx = tx + dxs[k], ny = ty + dys[k];
      if (nx < 0 || ny < 0 || nx >= W || ny >= H) continue;
      if (!passTile(nx, ny)) continue;
      if (k >= 4 && (!passTile(tx + dxs[k], ty) || !passTile(tx, ty + dys[k]))) continue;
      const v = field[ny * W + nx];
      if (v >= 0 && v < bv) { bv = v; best = [nx, ny]; }
    }
    if (!best) break;
    tx = best[0]; ty = best[1];
    path.push([centreOf(tx), centreOf(ty)]);
  }
  if (!path.length) return null;
  // smooth: farthest waypoint reachable in a straight line
  let target = path[path.length - 1];
  for (let i = path.length - 1; i >= 0; i--) {
    if (clearLine(u.x, u.y, path[i][0], path[i][1], FP * 0.5, 0.45)) { target = path[i]; break; }
  }
  return target;
}

// ---------- line of sight for gunnery (tile heights) ----------
function losClear(ux, uy, eye, tx, ty) {
  const dx = tx - ux, dy = ty - uy;
  const d = Math.sqrt(dx * dx + dy * dy);
  if (d < FP) return true;
  const steps = Math.ceil(d / (FP * 0.5));
  const tz = (heights[clamp(tileOf(ty), 0, H - 1) * W + clamp(tileOf(tx), 0, W - 1)] * R.heightScale) >> 16;
  for (let i = 1; i < steps; i++) {
    const t = i / steps;
    const px = ux + dx * t, py = uy + dy * t;
    const i2 = clamp(tileOf(py), 0, H - 1) * W + clamp(tileOf(px), 0, W - 1);
    const c = MP.terrain[i2];
    if (c === 6) return false; // ruin blocks always
    const h = (heights[i2] * R.heightScale) >> 16;
    const eyeZ = ((eye + (heights[clamp(tileOf(uy), 0, H - 1) * W + clamp(tileOf(ux), 0, W - 1)]) * R.heightScale) >> 16);
    const lineZ = eyeZ + (tz - eyeZ) * t;
    if (h > lineZ + 0.6) return false;
  }
  return true;
}

function friendlyInLine(u, ax, ay, bx, by, slack) {
  const dx = bx - ax, dy = by - ay;
  const len = Math.sqrt(dx * dx + dy * dy) || 1;
  for (const f of curUnits) {
    if (!f.alive || f.id === u.id) continue;
    const spec = R.units[f.kind];
    if (spec.air) continue;
    const px = f.x - ax, py = f.y - ay;
    const proj = (px * dx + py * dy) / len;
    if (proj < FP * 0.4 || proj > len + FP * 0.4) continue;
    const perp = Math.abs(px * dy - py * dx) / len;
    if (perp < (spec.radius || FP * 0.5) + slack * FP) return true;
  }
  return false;
}

// ---------- controller ----------
let curUnits = [];
let enemies = [];
let lastSeenTick = -999;
let lastSay = "";

globalThis.controller = {
  draft(h) {
    const d = h.draft;
    if (!d) return undefined;
    const wish = ["apc", "mbt", "mbt"];
    const cost = wish.reduce((c, k) => c + (d.costs[k] ?? 99), 0);
    const ok = wish.length >= d.min && wish.length <= d.max && cost <= d.budget && wish.every((k) => d.roster.includes(k));
    return ok ? wish : undefined;
  },

  hello(h) {
    R = h.rules;
    MP = h.map;
    W = MP.width; H = MP.height;
    side = h.side;
    heights = MP.heights;
    spawnT = MP.spawns[side];
    enemySpawnT = MP.spawns[side === 0 ? 1 : 0];
    objs = h.objectives || [];
    centreIdx = -1;
    const cx = centreOf((W >> 1) - 1), cy = centreOf((H >> 1) - 1);
    let bd = Infinity;
    for (let i = 0; i < objs.length; i++) {
      const d = dist2(objs[i].x, objs[i].y, cx, cy);
      if (d < bd) { bd = d; centreIdx = i; }
    }
    pass = null; // unused
    // clearance: tiles from the nearest impassable tile (capped at 3)
    clear = new Int8Array(W * H);
    for (let i = 0; i < W * H; i++) clear[i] = passTile(i % W, (i / W) | 0) ? 99 : 0;
    for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
      const i = y * W + x;
      if (!clear[i]) continue;
      let m = clear[i];
      if (x > 0) m = Math.min(m, clear[i - 1] + 1);
      if (y > 0) m = Math.min(m, clear[i - W] + 1);
      if (x > 0 && y > 0) m = Math.min(m, clear[i - W - 1] + 1);
      if (x < W - 1 && y > 0) m = Math.min(m, clear[i - W + 1] + 1);
      clear[i] = m > 3 ? 3 : m;
    }
    for (let y = H - 1; y >= 0; y--) for (let x = W - 1; x >= 0; x--) {
      const i = y * W + x;
      if (!clear[i]) continue;
      let m = clear[i];
      if (x < W - 1) m = Math.min(m, clear[i + 1] + 1);
      if (y < H - 1) m = Math.min(m, clear[i + W] + 1);
      if (x < W - 1 && y < H - 1) m = Math.min(m, clear[i + W + 1] + 1);
      if (x > 0 && y < H - 1) m = Math.min(m, clear[i + W - 1] + 1);
      clear[i] = m > 3 ? 3 : m;
    }
    fields = objs.map((o) => buildField(tileOf(o.x), tileOf(o.y)));
    spawnField = buildField(spawnT[0], spawnT[1]);
    mem = new Map(); backoff = new Map(); stuckT = new Map(); lastSay = "";
  },

  tick(o) {
    curUnits = o.units || [];
    for (const c of (o.contacts || [])) {
      mem.set(c.id, { id: c.id, kind: c.kind, x: c.x, y: c.y, heading: c.heading, speed: c.speed, hpFrac: c.hpFrac, tick: o.tick, seenBy: c.seenBy });
    }
    for (const [id, m] of mem) if (o.tick - m.tick > 400) mem.delete(id);
    if ((o.contacts || []).length) lastSeenTick = o.tick;

    const orders = [];
    enemies = [...mem.values()];
    const live = (o.contacts || []).map((c) => ({ ...c, tick: o.tick }));

    const slotCount = new Map();
    for (const u of curUnits) {
      if (!u.alive) continue;
      u.__slot = slotCount.get(u.kind) || 0;
      slotCount.set(u.kind, u.__slot + 1);
    }
    for (const u of curUnits) {
      if (!u.alive) continue;
      const spec = R.units[u.kind];
      const order = { id: u.id };
      const role = roleOf(u);
      u.__chase = false;
      if (u.id !== u.__id) { u.__id = u.id; u.__lastShot = 999; }
      u.__lastShot = (u.__lastShot === undefined ? 999 : u.__lastShot + 1);
      const seenLive = live.filter((c) => c.seenBy && c.seenBy.indexOf(u.id) >= 0);

      // ---- pick a target ----
      let target = null, tScore = -1e9;
      for (const c of live) {
        const d = dist2(u.x, u.y, c.x, c.y);
        const cs = R.units[c.kind];
        let v = 0;
        if (spec.gun.mode === "direct" || spec.gun.mode === "none") {
          v = (cs.hp / 40) * 40 / (1 + d / (FP * 10));
          if (cs.air && !spec.gun.antiAir && !(spec.secondary && spec.secondary.antiAir)) v *= 0.05;
        } else if (spec.gun.mode === "indirect") {
          v = 60 / (1 + d / (FP * 12)) + (c.kind === "mbt" ? 20 : 0);
        } else {
          v = 70 / (1 + d / (FP * 14));
        }
        if (c.hpFrac < 20000) v *= 1.6;
        if (c.kind === "artillery" || c.kind === "missile") v *= 1.5;
        if (v > tScore) { tScore = v; target = c; }
      }

      // nearest remembered enemy (to advance on when nothing is visible)
      let nearestMem = null, nmD = Infinity;
      for (const c of enemies) {
        const d = dist2(u.x, u.y, c.x, c.y);
        if (d < nmD) { nmD = d; nearestMem = c; }
      }

      // ---- movement goal + weapon behaviour ----
      const goal = chooseGoal(u, role, o, target || (nmD < FP * 26 ? nearestMem : null), u.__slot || 0);

      // ---- artillery dodge ----
      let dodge = null;
      const incoming = o.incoming || [];
      for (const inc of incoming) {
        if (inc.ticks > 30) continue;
        const d = dist2(u.x, u.y, inc.x, inc.y);
        if (d < FP * 3.2) {
          const a = angTo(inc.x, inc.y, u.x, u.y);
          const rad = (a / FULL) * Math.PI * 2;
          dodge = [clamp(u.x + Math.cos(rad) * FP * 4, FP, (W << 16) - FP), clamp(u.y + Math.sin(rad) * FP * 4, FP, (H << 16) - FP)];
          break;
        }
      }

      // ---- drive ----
      const wantFire = shouldFire(u, spec, target, seenLive, o);
      let moved = false;
      const arrived = false;
      if (o.canMove && !arrived && !(u.kind === "artillery" && wantFire && u.reload === 0)) {
        let wp = null;
        if (dodge) wp = dodge;
        else if (goal) wp = moveTowards(u, goal);
        if (wp) {
          moved = true;
          driveTo(u, spec, wp, o, order, wantFire && dist2(u.x, u.y, target.x, target.y) < FP * 22);
        }
      }
      if (!moved && o.canMove) {
        // hold still: cold gun, no dispersion, and let the turret settle
        order.throttle = 0;
      }

      // ---- gunnery ----
      fireControl(u, spec, target, seenLive, o, order, wantFire);
      if (order.fire) u.__lastShot = 0;

      orders.push(order);
    }

    if (o.tick > 40 && o.tick - sayAt > 400 && orders.length) {
      const held = (o.objectives || []).filter((x) => x.owner === side).length;
      lastSay = held >= 2 ? "points are ours, holding" : "taking the ground";
      sayAt = o.tick;
    }
    const out = { units: orders };
    if (lastSay && o.tick - sayAt === 0) out.say = lastSay;
    return out;
  },
};

function roleOf(u) {
  return u.kind;
}

const spawnPos = () => [centreOf(spawnT[0]), centreOf(spawnT[1])];
const enemySpawnPos = () => [centreOf(enemySpawnT[0]), centreOf(enemySpawnT[1])];

// a point inside an objective's radius, pulled toward `from` (so we hold the near side)
function holdPoint(ob, from, frac, lat) {
  const dx = from[0] - ob.x, dy = from[1] - ob.y;
  const d = Math.sqrt(dx * dx + dy * dy) || 1;
  const r = ob.radius * (frac ?? 0.55);
  const px = -dy / d, py = dx / d;
  const off = (lat || 0) * FP * 3.2;
  return [Math.round(ob.x + (dx / d) * r + px * off), Math.round(ob.y + (dy / d) * r + py * off)];
}

// goal point for this unit
function chooseGoal(u, kind, o, threat, slot) {
  const objsNow = o.objectives || objs;
  // centre and flank targets
  let centreOb = centreIdx >= 0 ? objsNow[centreIdx] : null;
  // flank = the non-centre objective nearest our spawn
  let flank = null, fd = Infinity;
  for (let i = 0; i < objsNow.length; i++) {
    if (i === centreIdx) continue;
    const d = dist2(objsNow[i].x, objsNow[i].y, centreOf(spawnT[0]), centreOf(spawnT[1]));
    if (d < fd) { fd = d; flank = objsNow[i]; }
  }
  const enemiesNear = (x, y, tiles) => enemies.some((c) => dist2(c.x, c.y, x, y) < tiles * FP);

  if (kind === "apc") {
    const ob = centreOb || flank;
    if (!ob) return [centreOf(W >> 1), centreOf(H >> 1)];
    const hp = u.hp / R.units.apc.hp;
    // how dangerous is the point right now? heavy hulls count double
    let danger = 0, enemyInside = false;
    for (const c of enemies) {
      const d = dist2(c.x, c.y, ob.x, ob.y);
      if (d < FP * 15) danger += (c.kind === "mbt" || c.kind === "missile" || c.kind === "artillery") ? 2 : 1;
      if (d < ob.radius) enemyInside = true;
    }
    const support = enemiesNear(ob.x, ob.y, 3) && false;
    // stay out of the open while enemy tanks are around, unless denying a held point
    if ((danger >= 2 && !enemyInside) || (hp < 0.5 && danger >= 1)) {
      return holdPoint(ob, spawnPos(), 1.9, slot * 0.4);
    }
    return holdPoint(ob, spawnPos(), 0.5, slot * 0.5);
  }
  if (kind === "scout") {
    const ob = flank || centreOb;
    if (!ob) return [centreOf(W >> 1), centreOf(H >> 1)];
    return holdPoint(ob, spawnPos(), 0.6, slot);
  }
  if (kind === "mbt") {
    // threat close to the point we defend: take it on
    if (threat) {
      const d = dist2(u.x, u.y, threat.x, threat.y);
      const stuckShooting = (u.__lastShot === undefined || u.__lastShot > 45) && d > FP * 9;
      if (d > FP * 16 || stuckShooting) { u.__chase = true; return [threat.x, threat.y]; }
      if (d < FP * 8) {
        const a = angTo(threat.x, threat.y, u.x, u.y);
        const rad = (a / FULL) * Math.PI * 2;
        u.__chase = true;
        return [clamp(u.x + Math.cos(rad) * FP * 6, FP, (W << 16) - FP), clamp(u.y + Math.sin(rad) * FP * 6, FP, (H << 16) - FP)];
      }
      return null; // hold and shoot
    }
    const centre = centreOb;
    // contested but nothing in sight: sweep the circle to flush a hidden hull out of cover
    if (centre && centre.state === "contested" && !threat) {
      const ang = ((o.tick >> 2) + slot * 2048) & (FULL - 1);
      const rad = (ang / FULL) * Math.PI * 2;
      const r = centre.radius * 0.62;
      u.__chase = true;
      return [Math.round(centre.x + Math.cos(rad) * r), Math.round(centre.y + Math.sin(rad) * r)];
    }
    if (centre && (centre.owner !== side || enemiesNear(centre.x, centre.y, 20))) {
      // guard the centre from the enemy side of the ring
      return holdPoint(centre, enemySpawnPos(), 1.0, slot - 0.5);
    }
    if (flank && flank.owner !== side) return holdPoint(flank, spawnPos(), 0.6, slot - 0.5);
    if (centre) return holdPoint(centre, enemySpawnPos(), 1.0, slot - 0.5);
    return null;
  }
  if (kind === "artillery") {
    if (threat) {
      const d = dist2(u.x, u.y, threat.x, threat.y);
      if (d < R.units.artillery.gun.minRange * 1.15) {
        const a = angTo(threat.x, threat.y, u.x, u.y);
        const rad = (a / FULL) * Math.PI * 2;
        return [clamp(u.x + Math.cos(rad) * FP * 7, FP, (W << 16) - FP), clamp(u.y + Math.sin(rad) * FP * 7, FP, (H << 16) - FP)];
      }
      if (d <= R.units.artillery.gun.maxRange * 0.85) return null; // in battery
    }
    const tgt = centreOb || flank;
    if (!tgt) return null;
    // stand back from the point, on our own side
    const d = dist2(u.x, u.y, tgt.x, tgt.y);
    if (d < FP * 13 || d > FP * 34) {
      const a = angTo(tgt.x, tgt.y, centreOf(spawnT[0]), centreOf(spawnT[1]));
      const rad = (a / FULL) * Math.PI * 2;
      return [clamp(tgt.x + Math.cos(rad) * FP * 20, FP, (W << 16) - FP), clamp(tgt.y + Math.sin(rad) * FP * 20, FP, (H << 16) - FP)];
    }
    return null;
  }
  if (kind === "engineer") {
    const ob = centreOb || flank;
    return ob ? [ob.x, ob.y] : null;
  }
  if (kind === "drone") {
    const t = threat || centreOb;
    return t ? [t.x, t.y] : null;
  }
  if (kind === "missile") {
    if (threat) {
      const d = dist2(u.x, u.y, threat.x, threat.y);
      if (d > R.units.missile.gun.maxRange * 0.9) return [threat.x, threat.y];
      if (d < R.units.missile.gun.minRange * 1.2) {
        const a = angTo(threat.x, threat.y, u.x, u.y);
        const rad = (a / FULL) * Math.PI * 2;
        return [clamp(u.x + Math.cos(rad) * FP * 6, FP, (W << 16) - FP), clamp(u.y + Math.sin(rad) * FP * 6, FP, (H << 16) - FP)];
      }
      return null;
    }
    const ob = centreOb || flank;
    return ob ? [ob.x, ob.y] : null;
  }
  return null;
}

// returns the waypoint (Q16.16) for this unit's goal, using the matching field
function moveTowards(u, goal) {
  // choose the field: spawn field when going home, else the objective field nearest the goal
  let field = null;
  const gx = goal[0], gy = goal[1];
  let bd = Infinity;
  for (let i = 0; i < objs.length; i++) {
    const d = dist2(objs[i].x, objs[i].y, gx, gy);
    if (d < bd && fields[i]) { bd = d; field = fields[i]; }
  }
  if (field && bd > FP * 6) {
    // goal is off-objective (a threat position): navigate to nearest objective then straight on
    const wp = waypoint(u, field);
    if (wp && dist2(wp[0], wp[1], gx, gy) > FP * 3) return wp;
    return [gx, gy];
  }
  if (field) return waypoint(u, field) || [gx, gy];
  return [gx, gy];
}

function driveTo(u, spec, wp, o, order, wantShoot) {
  // backoff handling
  const b = backoff.get(u.id);
  let st = stuckT.get(u.id) || 0;
  if (u.blocked) st++; else st = 0;
  stuckT.set(u.id, st);
  if (b && o.tick < b.until) {
    order.throttle = -Math.round(FP * 0.6);
    order.steer = b.steer;
    return;
  }
  if (st > 3) {
    const s = ((u.id + (o.tick >> 4)) & 1) ? FP : -FP;
    backoff.set(u.id, { until: o.tick + 12, steer: s });
    order.throttle = -Math.round(FP * 0.6);
    order.steer = s;
    return;
  }
  let want = angTo(u.x, u.y, wp[0], wp[1]);
  const diff = angDiff(u.heading, want);
  const maxTurn = spec.turnRate;
  order.steer = clamp(Math.round((diff / maxTurn) * FP), -FP, FP);
  const ad = Math.abs(diff);
  let th;
  if (ad > 900) th = 0.22;
  else if (ad > 450) th = 0.62;
  else th = 1;
  // stop to shoot when the shot is worth it and the target is in the cone
  if (wantShoot && ad < 120 && (u.reload === 0 || u.reload < 25)) th = 0;
  order.throttle = Math.round(FP * th);
}

function shouldFire(u, spec, target, seenLive, o) {
  if (!target) return false;
  const d = dist2(u.x, u.y, target.x, target.y);
  const g = spec.gun;
  if (g.mode === "indirect") {
    if (u.ammo === 0) return false;
    if (d < g.minRange * 1.05 || d > g.maxRange * 0.92) return false;
    if (friendlyNear(target.x, target.y, 3.6)) return false;
    return true;
  }
  if (g.mode === "direct") {
    if (u.ammo === 0) return false;
    if (d > g.maxRange * 0.98 || d < (g.minRange || 0)) return false;
    return true;
  }
  return false;
}

function friendlyNear(x, y, tiles) {
  for (const f of curUnits) {
    if (!f.alive) continue;
    if (dist2(f.x, f.y, x, y) < tiles * FP) return true;
  }
  return false;
}

function predict(c, ticks) {
  const rad = (c.heading / FULL) * Math.PI * 2;
  const sp = c.speed || 0;
  return [c.x + Math.cos(rad) * sp * ticks, c.y + Math.sin(rad) * sp * ticks];
}

function fireControl(u, spec, target, seenLive, o, order, wantFire) {
  const g = spec.gun;
  if (!target) {
    if (spec.secondary && u.reload2 === 0) { /* nothing to do */ }
    return;
  }
  const d = dist2(u.x, u.y, target.x, target.y);
  const cs = R.units[target.kind];
  if (g.mode === "direct" && spec.kind === "missile") {
    if (d >= g.minRange && d <= g.maxRange && seenLive.length) {
      order.target = target.id;
      order.aimAt = [target.x, target.y];
      if (u.lockTicks >= g.lockTicks && u.reload === 0 && u.ammo !== 0) order.fire = true;
    }
    return;
  }
  if (g.mode === "direct") {
    if (d > g.maxRange * 0.98) return;
    const flight = Math.max(1, Math.round(d / Math.max(1, g.shellSpeed)));
    const [px, py] = predict(target, flight);
    const want = angTo(u.x, u.y, px, py);
    order.aimAt = [Math.round(px), Math.round(py)];
    const aimed = Math.abs(angDiff(u.turret, want)) <= g.aimTolerance;
    const clear = !friendlyInLine(u, u.x, u.y, px, py, 0.35);
    const los = losClear(u.x, u.y, spec.eyeHeight, px, py);
    if (globalThis.__DBG) {
      const D = globalThis.__DBG;
      const k = u.kind;
      D[k] = D[k] || { tick: 0, reload: 0, aim: 0, friendly: 0, los: 0, fire: 0 };
      D[k].tick++;
      if (u.reload !== 0) D[k].reload++;
      if (!aimed) D[k].aim++;
      if (!clear) D[k].friendly++;
      if (!los) D[k].los++;
      if (u.reload === 0 && u.ammo !== 0 && aimed && clear && los) D[k].fire++;
    }
    if (u.reload === 0 && u.ammo !== 0 && aimed && clear && los) {
      order.fire = true;
    } else if (spec.secondary && u.reload2 === 0 && d <= spec.secondary.maxRange) {
      const w2 = angTo(u.x, u.y, px, py);
      if (Math.abs(angDiff(u.turret, w2)) <= spec.secondary.aimTolerance && clear && los) order.fire = true;
    }
    return;
  }
  if (g.mode === "indirect") {
    if (u.ammo === 0) return;
    if (d < g.minRange * 1.05 || d > g.maxRange * 0.92) {
      if (spec.secondary && u.reload2 === 0 && d <= spec.secondary.maxRange) {
        const w2 = angTo(u.x, u.y, target.x, target.y);
        order.aimAt = [target.x, target.y];
        if (Math.abs(angDiff(u.turret, w2)) <= spec.secondary.aimTolerance) order.fire = true;
      }
      return;
    }
    const flight = 40 + Math.round(d / FP);
    const [px, py] = predict(target, flight);
    order.aimAt = [Math.round(px), Math.round(py)];
    if (u.reload === 0 && !friendlyNear(px, py, 3.6)) {
      order.fire = [Math.round(px), Math.round(py)];
    }
  }
}
