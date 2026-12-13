// LOCAL: first-person exploration of the village, layered on top of the app's own camera rig.
//
// Requires the patch to Ot() in __common (exposes the rig's pose J and world K) and is only
// loaded with ?esplora. Press F inside "Esplora il villaggio" to toggle.
//
// Rig model (module 969): the camera orbits a target (tx,ty,tz) at `distance`, with `yaw`,
// `pitch` (eye elevation over the target) and `look` (extra upward gaze). The eye sits at
//   eye = target + distance * (cos(pitch) sin(yaw), sin(pitch), cos(pitch) cos(yaw))
// and looks along -back, where back uses (pitch - look). First person = keep `distance` at the
// rig minimum and place the target so the eye lands where the walker's head is.
(function () {
  "use strict";

  // The tunable values are in config/primaPersona.mjs (window.__lupusTuning.primaPersona, site/config.js, 2026-12-12),
  // copied into the variables below at start and every 250 ms, so a change from the console is felt at once.
  // Going below the rig's normal ground clearances (eye 7.2, target 4.8) needs the first-person
  // patch in __common (module 969, Dt/At use 1 unit while window.__lupusFirstPerson is set).
  var EYE_HEIGHT, WALK_SPEED, RUN_SPEED; // world units, units per second
  // C: crouch while held, as in FPS games (2026-12-08): the eye goes down to CROUCH_EYE over CROUCH_TIME; the feet, the stairs and the
  // walls work as standing (only the eye is lowered); slower, no running, no jumping
  var CROUCH_EYE, CROUCH_TIME, CROUCH_SPEED;
  var crouched = false, crouch = 0; // crouch: 0 standing .. 1 down, eased
  var BODY_RADIUS; // keep this far from walls
  var MOVE_STEP; // longest move tested at once
  var MOUSE_SENSITIVITY; // radians per pixel
  var MAX_LOOK_UP, MAX_LOOK_DOWN; // radians (degrees in the config)
  var HEIGHT_SMOOTHING; // how fast the eye follows ground height changes (1/s)
  var TURN_SPEED; // radians per second for Q/E
  var JUMP_HEIGHT, JUMP_TIME, GRAVITY, JUMP_SPEED;
  var STEP_UP, FALL_FROM, CLIMB, SPAWN_OFFSET, SPIKE, MAX_STEP, DEFAULT_GRAVES;
  var JOY_R, JOY_DEAD, JOY_RUN, LOOK_TURN_RATE, LOOK_TILT_RATE, JOY_LEFT, JOY_BOTTOM, JOY_SIZE;
  var FROG = {};
  function syncFirstPerson() {
    var P = (window.__lupusTuning || {}).primaPersona;
    if (!P) return;
    function num(v, d) { return typeof v === "number" ? v : d; }
    var A = P.accucciato || {}, J = P.salto || {}, K = P.scatti || {}, T = P.tocco || {}, R = P.rana || {};
    EYE_HEIGHT = num(P.occhi, EYE_HEIGHT); WALK_SPEED = num(P.passo, WALK_SPEED); RUN_SPEED = num(P.corsa, RUN_SPEED);
    CROUCH_EYE = num(A.occhi, CROUCH_EYE); CROUCH_TIME = num(A.tempo, CROUCH_TIME); CROUCH_SPEED = num(A.velocita, CROUCH_SPEED);
    BODY_RADIUS = num(P.corpo, BODY_RADIUS); MOVE_STEP = num(P.provaMossa, MOVE_STEP); MOUSE_SENSITIVITY = num(P.mouse, MOUSE_SENSITIVITY);
    if (typeof P.guardaSu === "number") MAX_LOOK_UP = (P.guardaSu * Math.PI) / 180;
    if (typeof P.guardaGiu === "number") MAX_LOOK_DOWN = (P.guardaGiu * Math.PI) / 180;
    HEIGHT_SMOOTHING = num(P.seguiTerreno, HEIGHT_SMOOTHING); TURN_SPEED = num(P.girata, TURN_SPEED);
    JUMP_HEIGHT = num(J.altezza, JUMP_HEIGHT); JUMP_TIME = num(J.tempo, JUMP_TIME);
    GRAVITY = (2 * JUMP_HEIGHT) / (JUMP_TIME * JUMP_TIME);
    JUMP_SPEED = GRAVITY * JUMP_TIME;
    STEP_UP = num(P.gradino, STEP_UP); FALL_FROM = num(P.caduta, FALL_FROM); CLIMB = num(P.scalata, CLIMB);
    SPAWN_OFFSET = num(P.partenza, SPAWN_OFFSET); SPIKE = num(K.scarta, SPIKE); MAX_STEP = num(K.massimo, MAX_STEP);
    DEFAULT_GRAVES = num(P.tombe, DEFAULT_GRAVES);
    JOY_R = num(T.raggio, JOY_R); JOY_DEAD = num(T.morto, JOY_DEAD); JOY_RUN = num(T.corsa, JOY_RUN);
    LOOK_TURN_RATE = num(T.girata, LOOK_TURN_RATE); LOOK_TILT_RATE = num(T.inclina, LOOK_TILT_RATE);
    JOY_LEFT = num(T.sinistra, JOY_LEFT); JOY_BOTTOM = num(T.basso, JOY_BOTTOM); JOY_SIZE = num(T.misura, JOY_SIZE);
    var f = { near: R.vicino, above: R.sopra, reach: R.salto, dur: R.durata, arc: R.arco, rest: R.pausa, calm: R.calma, far: R.lontano, settle: R.assesta };
    for (var k in f) if (f[k] !== undefined) FROG[k] = f[k];
  }
  syncFirstPerson();
  setInterval(syncFirstPerson, 250);

  var rig = null;
  var active = false;
  var saved = null; // pose + flags to restore on exit
  var eye = [0, 0, 0];
  var heading = 0; // yaw
  var gaze = 0; // >0 looks down, <0 looks up
  var keys = {};
  var standY = 0; // smoothed ground + EYE_HEIGHT
  var air = 0; // height above standY while jumping
  var vy = 0; // vertical speed while jumping
  var jumpQueued = false;
  var lastFrame = 0;
  var dirty = false;

  function world() { return window.__lupusWorld; }
  function pose() { return window.__lupusCamPose; }
  function inLandscape() { return !!document.querySelector('[data-qa="landscape"]'); }

  function ensureRig() {
    if (!rig) rig = window.__r(969);
    if (!pose()) rig.orbitBy(0, 0); // runs the patched Ot(), which publishes J and K
    return !!(pose() && world());
  }

  function minDistance() {
    var L = rig.FREE_LIMITS;
    return L.nearest * window.__r(966).WORLD_BAND;
  }

  // Same test as the rig's own block collision (_t in module 969), on standing buildings only.
  // Only outside the height field: inside it the buildings' real walls are in the field, while these
  // boxes are coarse (they have margins) and would close the narrow passages.
  function blocked(x, y, z, r) {
    if (fieldAt(x, z) !== null) return false;
    var blocks = world().blocks;
    for (var i = 0; i < blocks.length; i++) {
      var b = blocks[i];
      if (!b.stands || y < b.low - r || y > b.high + r) continue;
      var dx = x - b.x, dz = z - b.z;
      var u = dx * b.c - dz * b.s, v = dx * b.s + dz * b.c;
      if (u > b.box[0] - r && u < b.box[1] + r && v > b.box[2] - r && v < b.box[3] + r) return true;
    }
    return false;
  }

  // Walkable height: a fine height field built from the real terrain and building meshes
  // (tools/ground/build-heightfield.mjs -> fps-ground.bin, 0.5 u cells over the village). It has the
  // terraces, retaining walls, stairs and trees that the game's coarse ground() smooths away (defect 02).
  // Outside the field (or before it loads) the game's ground() is used.
  // STEP_UP: highest step a walker climbs without jumping; FALL_FROM: drops bigger than this become a fall (gravity)
  // instead of a smooth step down (config/primaPersona.mjs gradino, caduta)
  // Two fields: the village's, and a small one for the props outside it (the stone bridge, the water
  // mill, the wolves' den: tools/ground/build-props-field.mjs -> fps-props.bin). The first that covers (x, z) answers.
  var fields = [], uppers = [];
  // a second layer where one place has two floors (the wolves' den: the tunnel and the rock over it,
  // fps-upper.bin): the walker stands on the upper one when its feet are near it
  var feetRef = -Infinity;
  [["/lupus3d/fps-ground.bin", fields], ["/lupus3d/fps-props.bin", fields], ["/lupus3d/fps-upper.bin", uppers]].forEach(function (pair) {
    var url = pair[0], into = pair[1];
    fetch(url).then(function (r) { return r.ok ? r.arrayBuffer() : null; }).then(function (buf) {
      if (!buf) return;
      // one or more fields one after the other: a 24-byte header, then nx * nz heights
      for (var off = 0; off + 24 <= buf.byteLength;) {
        var h = new Float32Array(buf.slice(off, off + 24)), nx = h[3] | 0, nz = h[4] | 0; // a copy: the header may be unaligned
        into.push({ x0: h[0], z0: h[1], cell: h[2], nx: nx, nz: nz, scale: h[5], data: new Uint16Array(buf, off + 24, nx * nz) });
        off += 24 + nx * nz * 2;
      }
    }).catch(function () { /* fall back to ground() */ });
  });

  function upperAt(x, z) {
    for (var f = 0; f < uppers.length; f++) {
      var u = uppers[f], i = Math.floor((x - u.x0) / u.cell), k = Math.floor((z - u.z0) / u.cell);
      if (i < 0 || k < 0 || i >= u.nx || k >= u.nz) continue;
      var v = u.data[k * u.nx + i];
      return v ? v / u.scale : null;
    }
    return null;
  }
  function fieldAt(x, z) {
    var up = upperAt(x, z), low = null;
    for (var f = 0; f < fields.length; f++) { var h = oneFieldAt(fields[f], x, z); if (h !== null) { low = h; break; } }
    // on the upper floor: within a step of it, or well above the lower one (then a higher upper surface,
    // a block on the outcrop, is a wall, not a hole down to the tunnel's floor)
    if (up !== null && (feetRef >= up - STEP_UP - 1 || (low !== null && feetRef > low + 4))) return up;
    return low;
  }

  function oneFieldAt(field, x, z) {
    var fx = (x - field.x0) / field.cell - 0.5, fz = (z - field.z0) / field.cell - 0.5;
    var i = Math.floor(fx), k = Math.floor(fz);
    if (i < 0 || k < 0 || i >= field.nx - 1 || k >= field.nz - 1) return null;
    var d = field.data, n = field.nx, s = field.scale;
    var h00 = d[k * n + i], h10 = d[k * n + i + 1], h01 = d[(k + 1) * n + i], h11 = d[(k + 1) * n + i + 1];
    if (!h00 || !h10 || !h01 || !h11) return null;
    var lo = Math.min(h00, h10, h01, h11), hi = Math.max(h00, h10, h01, h11);
    var u = fx - i, v = fz - k;
    // across a wall keep the cliff sharp (nearest cell); on gentle ground interpolate
    if ((hi - lo) / s > 0.8) return d[(k + (v > 0.5 ? 1 : 0)) * n + i + (u > 0.5 ? 1 : 0)] / s;
    return ((h00 * (1 - u) + h10 * u) * (1 - v) + (h01 * (1 - u) + h11 * u) * v) / s;
  }

  function groundAt(x, z) {
    var h = fieldAt(x, z);
    return h === null ? world().ground(x, z) : h;
  }

  // The floor the walker stands on: the ground under the feet and 0.35 u around, without what rises
  // more than a step over the feet (the top of a thin wall cell beside them), taking the highest of
  // the rest (so a one-cell crack does not drop the eye either). A single cell read flickered at wall
  // edges and cracks: the eye jumped up onto a wall top or fell into a crack for a moment.
  var AROUND = [[0, 0], [0.35, 0], [-0.35, 0], [0, 0.35], [0, -0.35]];
  function standingGround(x, z, feet) {
    var best = -Infinity;
    for (var i = 0; i < AROUND.length; i++) {
      var g = groundAt(x + AROUND[i][0], z + AROUND[i][1]);
      if (g <= feet + STEP_UP && g > best) best = g;
    }
    return best > -Infinity ? best : groundAt(x, z);
  }

  // Something taller than a step ahead of the body (a wall, a house, a tree): probe the new position
  // and a fan of points in the direction of motion (0, +-30 deg at 1/3, 2/3 and 3/3 of BODY_RADIUS:
  // at most 0.5 u apart, so a one-cell wall or a cypress trunk cannot slip between them). A probe d
  // ahead may be up to STEP_UP + CLIMB * d higher than the feet: steep stairs (1 u up every 0.5 u)
  // are climbed, walls (vertical) are not. Only probing ahead means a walker standing close to a wall
  // can always step away from it or slide along it.
  var PROBE_ANGLES = [0, Math.PI / 6, -Math.PI / 6];
  // CLIMB: config/primaPersona.mjs scalata
  function wallAhead(x, z, dirX, dirZ, feetY) {
    if (groundAt(x, z) > feetY + STEP_UP) return true;
    var base = Math.atan2(dirZ, dirX);
    for (var a = 0; a < PROBE_ANGLES.length; a++) {
      var c = Math.cos(base + PROBE_ANGLES[a]), s = Math.sin(base + PROBE_ANGLES[a]);
      for (var r = 1; r <= 3; r++) {
        var d = (BODY_RADIUS * r) / 3;
        if (groundAt(x + c * d, z + s * d) > feetY + STEP_UP + CLIMB * d) return true;
      }
    }
    return false;
  }
  // Spawn check: free all around.
  function wallAround(x, z, feetY) {
    return wallAhead(x, z, 1, 0, feetY) || wallAhead(x, z, -1, 0, feetY) || wallAhead(x, z, 0, 1, feetY) || wallAhead(x, z, 0, -1, feetY);
  }

  function maxRadius() {
    return rig.FREE_LIMITS.wander * window.__r(966).WORLD_BAND - 20;
  }

  // SPAWN_OFFSET: start this far from the village centre, on the side the panorama looks from (config partenza)

  // Free spot near `start` (spiral search).
  function freeSpotNear(start) {
    for (var ring = 0; ring < 60; ring++) {
      var steps = Math.max(1, ring * 8);
      for (var k = 0; k < steps; k++) {
        var a = (k / steps) * 2 * Math.PI;
        var x = start[0] + Math.cos(a) * ring * 6;
        var z = start[1] + Math.sin(a) * ring * 6;
        var g = groundAt(x, z), y = g + EYE_HEIGHT;
        if (!blocked(x, y, z, BODY_RADIUS * 2) && !wallAround(x, z, g)) return [x, y, z];
      }
    }
    return [start[0], groundAt(start[0], start[1]) + EYE_HEIGHT, start[1]];
  }

  // Heading whose forward direction -(sin y, cos y) points from `from` to `to`.
  function headingTowards(from, to) {
    return Math.atan2(-(to[0] - from[0]), -(to[1] - from[2]));
  }

  // Write the walker's head/gaze into the rig pose and let the rig clamp + redraw.
  function apply() {
    var J = pose();
    var d = minDistance();
    var p = gaze > 0 ? gaze : 0; // looking down: tilt the orbit
    var look = gaze < 0 ? -gaze : 0; // looking up: use the rig's skyward gaze
    J.yaw = heading;
    J.pitch = p;
    J.look = look;
    J.distance = d;
    J.tx = eye[0] - d * Math.cos(p) * Math.sin(heading);
    J.ty = eye[1] - d * Math.sin(p);
    J.tz = eye[2] - d * Math.cos(p) * Math.cos(heading);
    rig.orbitBy(0, 0);
  }

  function enter() {
    if (active || !inLandscape() || !ensureRig()) return;
    var J = pose();
    saved = { pose: Object.assign({}, J), pitchFlag: window.__lupusPitch };
    window.__lupusPitch = null; // stop the zoom patch from forcing the landscape tilt
    window.__lupusFirstPerson = true;
    // Centre = the panorama's orbit target; the panorama camera sits along +(sin yaw, cos yaw).
    var centre = [J.tx, J.tz];
    eye = freeSpotNear([
      centre[0] + Math.sin(J.yaw) * SPAWN_OFFSET,
      centre[1] + Math.cos(J.yaw) * SPAWN_OFFSET,
    ]);
    heading = headingTowards(eye, centre);
    standY = eye[1];
    air = 0;
    vy = 0;
    gaze = 0;
    active = true;
    document.body.classList.add("lupus-fp");
    apply();
    lastFrame = performance.now();
    requestAnimationFrame(tick);
  }

  // For tools and tests: place the walker (first person must be active) and read its state.
  window.__lupusFP = {
    teleport: function (x, z, yaw) {
      if (!active) return false;
      var g = groundAt(x, z);
      eye = [x, g + EYE_HEIGHT, z];
      standY = eye[1]; air = 0; vy = 0;
      feetRef = g;
      if (yaw !== undefined) heading = yaw;
      apply();
      return true;
    },
    floor: function (x, z) { return { field: fieldAt(x, z), game: world() ? world().ground(x, z) : null }; },
    state: function () {
      return { eye: eye.slice(), heading: heading, air: air, ground: groundAt(eye[0], eye[2]), fieldLoaded: fields.length > 0, crouched: crouched, crouch: crouch };
    },
  };

  function exit() {
    if (!active) return;
    active = false;
    crouched = false; crouch = 0; // standing again next time
    window.__lupusFirstPerson = false;
    document.body.classList.remove("lupus-fp");
    if (document.pointerLockElement) document.exitPointerLock();
    if (saved && pose()) {
      Object.assign(pose(), saved.pose);
      window.__lupusPitch = saved.pitchFlag;
      rig.orbitBy(0, 0);
    }
    saved = null;
    keys = {};
  }

  function tick(now) {
    if (!active) return;
    if (!inLandscape()) { exit(); return; }
    var dt = Math.min(0.1, (now - lastFrame) / 1000);
    lastFrame = now;
    feetRef = standY - EYE_HEIGHT + air; // which floor of a two-floor place the walker is on (upperAt)

    var turn = (keys.KeyE ? 1 : 0) - (keys.KeyQ ? 1 : 0);
    if (turn) { heading -= turn * TURN_SPEED * dt; dirty = true; }
    // the look stick (touch, bottom right): the view turns while it is held, faster the further it is pushed
    if (lj.on) {
      var curve = function (v) { var a = Math.max(0, (Math.abs(v) - JOY_DEAD) / (1 - JOY_DEAD)); return (v < 0 ? -1 : 1) * Math.pow(a, 1.6); };
      var lx = curve(lj.x), ly = curve(lj.y);
      if (lx || ly) {
        heading -= lx * LOOK_TURN_RATE * dt;
        gaze = Math.max(-MAX_LOOK_UP, Math.min(MAX_LOOK_DOWN, gaze + ly * LOOK_TILT_RATE * dt));
        dirty = true;
      }
    }

    crouched = !!keys.KeyC; // held down
    var fwd = (keys.KeyW || keys.ArrowUp ? 1 : 0) - (keys.KeyS || keys.ArrowDown ? 1 : 0);
    var side = (keys.KeyD || keys.ArrowRight ? 1 : 0) - (keys.KeyA || keys.ArrowLeft ? 1 : 0);
    var push = 1; // how far the joystick is pushed: the touch walker's pace
    if (!fwd && !side && joy.on && Math.hypot(joy.x, joy.y) > JOY_DEAD) {
      fwd = -joy.y; side = joy.x; push = Math.min(1, Math.hypot(joy.x, joy.y));
    }
    if (fwd || side) {
      var run = !crouched && (keys.ShiftLeft || keys.ShiftRight || (joy.on && push > JOY_RUN));
      var speed = (run ? RUN_SPEED : WALK_SPEED * push * (crouched ? CROUCH_SPEED : 1)) * dt;
      var len = Math.hypot(fwd, side);
      fwd /= len; side /= len;
      // Camera looks along -back: forward on the ground is -(sin yaw, cos yaw); right is (cos yaw, -sin yaw).
      var mx = (-Math.sin(heading) * fwd + Math.cos(heading) * side) * speed;
      var mz = (-Math.cos(heading) * fwd - Math.sin(heading) * side) * speed;
      // Move, sliding along walls: try both axes, then each axis alone. The feet (lifted while
      // jumping) may climb at most STEP_UP; going down is always allowed (it becomes a fall).
      // the real ground under the walker, not the smoothed eye height (it lags behind on stairs)
      var feet = Math.max(standY - EYE_HEIGHT, groundAt(eye[0], eye[2])) + air;
      // in sub-steps no longer than MOVE_STEP, so a fast walker cannot skip over a thin wall
      var parts = Math.max(1, Math.ceil(Math.hypot(mx, mz) / MOVE_STEP));
      for (var p = 0; p < parts; p++) {
        var sx = mx / parts, sz = mz / parts, moved = false;
        var tries = [[sx, sz], [sx, 0], [0, sz]];
        for (var i = 0; i < tries.length; i++) {
          if (!tries[i][0] && !tries[i][1]) continue;
          var nx = eye[0] + tries[i][0], nz = eye[2] + tries[i][1];
          if (Math.hypot(nx, nz) > maxRadius()) continue;
          if (wallAhead(nx, nz, tries[i][0], tries[i][1], feet)) continue;
          var ny = Math.max(groundAt(nx, nz), feet) + EYE_HEIGHT;
          if (!blocked(nx, ny, nz, BODY_RADIUS)) { eye[0] = nx; eye[2] = nz; moved = true; break; }
        }
        if (!moved) break;
        // climbing a stair: the feet follow the ground between sub-steps (no more than a step at once)
        var g = groundAt(eye[0], eye[2]);
        if (g > feet && g <= feet + STEP_UP) feet = g;
      }
      dirty = true;
    }
    // Jump: start only when standing on the ground.
    // jumpQueued catches quick taps that start and end between two frames.
    if ((keys.Space || jumpQueued) && air === 0 && vy === 0 && !crouched) vy = JUMP_SPEED;
    jumpQueued = false;
    if (air > 0 || vy > 0) {
      vy -= GRAVITY * dt;
      air += vy * dt;
      if (air <= 0) { air = 0; vy = 0; }
      dirty = true;
    }
    var targetY = standingGround(eye[0], eye[2], standY - EYE_HEIGHT + air) + EYE_HEIGHT;
    if (standY - targetY > FALL_FROM) {
      // walked off a terrace or a wall: keep the height and let gravity take over
      air += standY - targetY;
      standY = targetY;
      if (vy > 0) vy = 0;
      dirty = true;
    } else if (Math.abs(targetY - standY) > 0.01) {
      standY += (targetY - standY) * Math.min(1, HEIGHT_SMOOTHING * dt);
      dirty = true;
    }
    var crouchTo = crouched ? 1 : 0;
    if (crouch !== crouchTo) { crouch = crouchTo > crouch ? Math.min(1, crouch + dt / CROUCH_TIME) : Math.max(0, crouch - dt / CROUCH_TIME); dirty = true; }
    var ease = crouch * crouch * (3 - 2 * crouch);
    eye[1] = standY + air - (EYE_HEIGHT - CROUCH_EYE) * ease;
    if (dirty) { dirty = false; apply(); }
    requestAnimationFrame(tick);
  }

  // --- input -------------------------------------------------------------------------------

  // Touch (phones, tablets): a virtual joystick bottom left walks (analog: a light push walks slowly,
  // pushed to the rim it runs), a second one bottom right looks round (held, it keeps turning the view,
  // faster the further it is pushed; down looks down), the jump button sits between them at the bottom
  // centre, buttons top right enter/leave first person and go full screen. Shown only on touch screens (or with ?touch in the URL). Its handlers sit on the
  // window in the capture phase, ahead of the ones that keep the app's orbit drag out while walking.
  // ?touch forces them on a desktop, where the mouse then plays the finger (no pointer lock): to try them out
  var TOUCH_FORCED = /[?&]touch\b/.test(location.search);
  var TOUCH = TOUCH_FORCED || (window.matchMedia && window.matchMedia("(pointer: coarse)").matches);
  var asFinger = function (ev) { return ev.pointerType !== "mouse" || TOUCH_FORCED; };
  // JOY_R, JOY_DEAD, JOY_RUN, LOOK_TURN_RATE, LOOK_TILT_RATE (rad/s at full push): config/primaPersona.mjs tocco
  var joy = { on: false, id: null, cx: 0, cy: 0, x: 0, y: 0 }, lj = { on: false, id: null, cx: 0, cy: 0, x: 0, y: 0 };
  var joyEl = null, knobEl = null, ljEl = null, ljKnobEl = null;
  function onButton(ev) { var t = ev.target; return t && t.closest && t.closest(".lupus-touch-btn"); }
  // the joysticks stay put in the bottom corners; a touch on one (or just round it) drives it, other
  // touches do nothing
  // JOY_LEFT, JOY_BOTTOM, JOY_SIZE: config/primaPersona.mjs tocco (sinistra, basso, misura)
  function stickCentre(right) { return [right ? window.innerWidth - JOY_LEFT - JOY_SIZE / 2 : JOY_LEFT + JOY_SIZE / 2, window.innerHeight - JOY_BOTTOM - JOY_SIZE / 2]; }
  function inStickZone(x, y, right) { var c = stickCentre(right); return Math.hypot(x - c[0], y - c[1]) < JOY_SIZE * 0.8; }
  function setKnob() {
    if (knobEl) knobEl.style.transform = "translate(" + joy.x * JOY_R + "px," + joy.y * JOY_R + "px)";
    if (ljKnobEl) ljKnobEl.style.transform = "translate(" + lj.x * JOY_R + "px," + lj.y * JOY_R + "px)";
  }
  function grab(st, ev, right) {
    var c = stickCentre(right);
    st.on = true; st.id = ev.pointerId; st.cx = c[0]; st.cy = c[1];
    drag(st, ev);
    document.body.classList.add(right ? "lupus-look-on" : "lupus-joy-on");
  }
  function drag(st, ev) {
    var dx = (ev.clientX - st.cx) / JOY_R, dy = (ev.clientY - st.cy) / JOY_R, l = Math.hypot(dx, dy);
    if (l > 1) { dx /= l; dy /= l; }
    st.x = dx; st.y = dy; setKnob();
  }
  if (TOUCH) {
    window.addEventListener("pointerdown", function (ev) {
      if (!asFinger(ev)) return;
      var btn = onButton(ev);
      if (btn) { ev.stopPropagation(); ev.preventDefault(); return; } // acted on at pointerup
      if (!active) return;
      ev.stopPropagation(); ev.preventDefault();
      if (!joy.on && inStickZone(ev.clientX, ev.clientY, false)) grab(joy, ev, false);
      else if (!lj.on && inStickZone(ev.clientX, ev.clientY, true)) grab(lj, ev, true);
    }, true);
    window.addEventListener("pointermove", function (ev) {
      if (!asFinger(ev) || !active) return;
      var st = joy.on && ev.pointerId === joy.id ? joy : lj.on && ev.pointerId === lj.id ? lj : null;
      if (st) { drag(st, ev); ev.stopPropagation(); ev.preventDefault(); }
    }, true);
    ["pointerup", "pointercancel"].forEach(function (type) {
      window.addEventListener(type, function (ev) {
        if (!asFinger(ev)) return;
        var btn = onButton(ev);
        if (btn && type === "pointerup") {
          var what = btn.getAttribute("data-act");
          if (what === "walk") { active ? exit() : enter(); }
          else if (what === "jump" && active) jumpQueued = true;
          else if (what === "hour") cycleHour();
          // "full": on its click (below), the event the browser counts as the user's gesture for full screen
          ev.stopPropagation(); ev.preventDefault();
          return;
        }
        if (joy.on && ev.pointerId === joy.id) { joy.on = false; joy.x = joy.y = 0; document.body.classList.remove("lupus-joy-on"); setKnob(); }
        if (lj.on && ev.pointerId === lj.id) { lj.on = false; lj.x = lj.y = 0; document.body.classList.remove("lupus-look-on"); setKnob(); }
        if (active) ev.stopPropagation();
      }, true);
    });
    // Full screen (Fullscreen API; Safari on iPhone has none for pages: there the button is not shown,
    // "Add to Home Screen" gives a full-screen app instead). In landscape the phone's bars go away.
    var fsEl = function () { return document.fullscreenElement || document.webkitFullscreenElement; };
    var fullscreenOk = function () { var d = document.documentElement; return !!(d.requestFullscreen || d.webkitRequestFullscreen); };
    var toggleFullscreen = function () {
      var d = document.documentElement;
      if (fsEl()) (document.exitFullscreen || document.webkitExitFullscreen).call(document);
      else {
        var p = (d.requestFullscreen || d.webkitRequestFullscreen).call(d, { navigationUI: "hide" });
        // in full screen, turn to landscape where allowed (Android); ignore refusals
        if (p && p.then) p.then(function () { try { screen.orientation.lock("landscape").catch(function () {}); } catch (e) { /* not supported */ } }).catch(function (e) { console.warn("full screen refused", e && e.message); });
      }
    };
    ["fullscreenchange", "webkitfullscreenchange"].forEach(function (t) {
      document.addEventListener(t, function () { document.body.classList.toggle("lupus-full", !!fsEl()); });
    });
    var addTouchUi = function () {
      document.body.classList.add("lupus-touch");
      joyEl = document.createElement("div"); joyEl.id = "lupus-joy";
      knobEl = document.createElement("div"); knobEl.id = "lupus-joy-knob";
      joyEl.appendChild(knobEl);
      document.body.appendChild(joyEl);
      ljEl = document.createElement("div"); ljEl.id = "lupus-look";
      ljKnobEl = document.createElement("div"); ljKnobEl.className = "lupus-knob";
      ljEl.appendChild(ljKnobEl);
      document.body.appendChild(ljEl);
      // top right: enter/leave and full screen; bottom centre, while walking: jump
      var bar = document.createElement("div"); bar.id = "lupus-touch-bar";
      bar.innerHTML = '<button class="lupus-touch-btn" data-act="walk"><span class="in">Cammina</span><span class="out">Esci</span></button>' +
        (fullscreenOk() ? '<button class="lupus-touch-btn lupus-fs" data-act="full" aria-label="Schermo intero"><span class="in">&#x26F6;</span><span class="out">&#x2715;</span></button>' : '');
      document.body.appendChild(bar);
      var fsBtn = bar.querySelector(".lupus-fs");
      if (fsBtn) fsBtn.addEventListener("click", function (ev) { ev.stopPropagation(); toggleFullscreen(); });
      var jump = document.createElement("button"); jump.className = "lupus-touch-btn lupus-jump"; jump.setAttribute("data-act", "jump"); jump.textContent = "Salta";
      document.body.appendChild(jump);
    };
    if (document.body) addTouchUi(); else document.addEventListener("DOMContentLoaded", addTouchUi);
  }

  window.addEventListener("keydown", function (ev) {
    if (ev.code === "KeyF" && !ev.metaKey && !ev.ctrlKey) {
      active ? exit() : enter();
      ev.preventDefault();
      return;
    }
    if (ev.code === "KeyH" && !ev.repeat && inLandscape()) {
      setHudHidden(!document.body.classList.contains("lupus-hud-hidden"));
      return;
    }
    if (ev.code === "KeyN" && !ev.repeat && inLandscape()) {
      cycleHour();
      return;
    }
    if ((ev.key === "-" || ev.code === "Minus" || ev.code === "NumpadSubtract") && !ev.repeat && !ev.metaKey && !ev.ctrlKey && inLandscape()) {
      toggleSound();
      return;
    }
    if (ev.key === "Shift") document.body.classList.add("lupus-shift");
    if (!active) return;
    keys[ev.code] = true;
    if (ev.code === "Space" && !ev.repeat) jumpQueued = true;
    if (ev.code.indexOf("Arrow") === 0 || ev.code === "Space") ev.preventDefault();
  });
  window.addEventListener("keyup", function (ev) {
    keys[ev.code] = false;
    if (ev.key === "Shift") document.body.classList.remove("lupus-shift");
  });
  window.addEventListener("blur", function () {
    keys = {};
    document.body.classList.remove("lupus-shift");
  });

  // Panorama: Shift + drag moves the camera instead of orbiting: left-right along its right (rig panBy),
  // up-down in height. The events are kept from the app's orbit drag (PanResponder in 1337).
  var panning = null; // { x, y } of the last pointer position while Shift-dragging
  var panPrefD = null; // the orbit distance before the camera was brought down (Shift + drag up-down)
  window.addEventListener("pointerdown", function (ev) {
    if (active || !ev.shiftKey || ev.button !== 0 || !inLandscape() || !ensureRig()) return;
    panning = { x: ev.clientX, y: ev.clientY };
    ev.stopPropagation();
    ev.preventDefault();
  }, true);
  window.addEventListener("pointermove", function (ev) {
    if (!panning) return;
    var dx = ev.clientX - panning.x, dy = ev.clientY - panning.y;
    // left-right: the rig's own pan, along the camera's right only
    if (dx) rig.panBy(dx, 0);
    // up-down: the camera goes straight up and down, its place on the map and its view's angle unchanged;
    // as with the sideways pan the scene follows the pointer (drag down: the scene goes down, the camera
    // up). The rig orbits a target at a distance: moving the eye down along the vertical means moving the
    // target down the same line of sight, and once that meets the ground, drawing the target nearer (the
    // distance shrinks), so the camera can come right down to the ground; going up, the distance grows
    // back to what it was when the drag began. The rig still keeps the eye a little over the ground and
    // out of the houses (Dt / At in module 969).
    if (dy) {
      if (!pose() || !window.__lupusWorld) rig.orbitBy(0, 0); // exposes pose and world (Ot patch)
      var P = pose(), W = window.__lupusWorld;
      if (P && W) {
        // the distance to grow back to going up: the largest the camera had before it came down (kept across
        // drags, so a second drag up from the ground does not stay a few units from its target)
        if (panning.d == null) panning.d = Math.max(P.distance, panPrefD || 0);
        var focal = window.innerHeight / (2 * Math.tan((20 * Math.PI) / 180)); // the rig's 40 deg vertical field
        var cp = Math.cos(P.pitch), sp = Math.sin(P.pitch), sy = Math.sin(P.yaw), cy = Math.cos(P.yaw);
        var ex = P.tx + cp * sy * P.distance, ey = P.ty + sp * P.distance, ez = P.tz + cp * cy * P.distance;
        ey += dy * Math.max(P.distance, 60) / focal;
        // the target: where the line of sight, followed from the eye, comes within 2 u of the ground (or at
        // the drag's starting distance, if it gets there first)
        var d = panning.d;
        var over = function (t) { var g = W.ground(ex - cp * sy * t, ez - cp * cy * t); return ey - sp * t - (isFinite(g) ? g : -1e9) - 2; };
        for (var t0 = 0, t = 2; t < panning.d; t0 = t, t += Math.max(1, t * 0.03)) {
          if (over(t) > 0) continue;
          for (var k = 0; k < 12; k++) { var m = (t0 + t) / 2; if (over(m) > 0) t0 = m; else t = m; } // the steps are coarse: find the contact
          d = Math.max(4, t0);
          break;
        }
        P.distance = d;
        P.tx = ex - cp * sy * d; P.ty = ey - sp * d; P.tz = ez - cp * cy * d;
        rig.orbitBy(0, 0); // clamp and redraw
      }
    }
    panning.x = ev.clientX;
    panning.y = ev.clientY;
    ev.stopPropagation();
  }, true);
  ["pointerup", "pointercancel"].forEach(function (type) {
    window.addEventListener(type, function (ev) {
      if (!panning) return;
      if (panning.d != null) panPrefD = panning.d;
      panning = null;
      ev.stopPropagation();
    }, true);
  });
  // Panorama: the app's drag only orbits horizontally (orbitBy(dx, 0) in module 1337).
  // Add the vertical part ourselves: drag down = look from higher up, drag up = lower/skyward.
  var tilting = null; // last pointer y during a plain drag
  window.addEventListener("pointerdown", function (ev) {
    if (active || ev.shiftKey || ev.button !== 0 || !inLandscape()) return;
    tilting = { y: ev.clientY };
  }, true);
  window.addEventListener("pointermove", function (ev) {
    if (!tilting || panning || active) return;
    if (!(ev.buttons & 1) && ev.pointerType === "mouse") { tilting = null; return; }
    var dy = ev.clientY - tilting.y;
    tilting.y = ev.clientY;
    if (!dy || !ensureRig()) return;
    // The zoom patch re-applies window.__lupusPitch on every update: move that baseline with the drag.
    var base = window.__lupusPitch;
    window.__lupusPitch = null;
    rig.orbitBy(0, dy);
    if (base != null) window.__lupusPitch = pose().pitch;
  }, true);
  ["pointerup", "pointercancel"].forEach(function (type) {
    window.addEventListener(type, function () { tilting = null; }, true);
  });

  // The compatibility mouse/touch events of a Shift-drag must not start an orbit either.
  ["mousedown", "mousemove", "mouseup", "touchstart", "touchmove"].forEach(function (type) {
    window.addEventListener(type, function (ev) {
      if (panning || (type === "mousedown" && ev.shiftKey && !active && inLandscape())) ev.stopPropagation();
    }, true);
  });

  // While walking, mouse/touch must not reach the app's orbit drag (PanResponder in module 1337).
  ["pointerdown", "mousedown", "touchstart"].forEach(function (type) {
    window.addEventListener(type, function (ev) {
      if (!active) return;
      ev.stopPropagation();
      if (type === "pointerdown" && ev.pointerType === "mouse" && !TOUCH_FORCED && !document.pointerLockElement && document.body.requestPointerLock) {
        document.body.requestPointerLock();
      }
    }, true);
  });

  // With the pointer locked, browsers now and then report one huge movement (a spike of hundreds of
  // pixels: the view jumped up or down "by itself"). Such events are dropped, the others capped.
  // SPIKE, MAX_STEP: config/primaPersona.mjs scatti
  window.addEventListener("mousemove", function (ev) {
    if (!active || document.pointerLockElement !== document.body) return;
    var mx = ev.movementX, my = ev.movementY;
    if (Math.abs(mx) > SPIKE || Math.abs(my) > SPIKE) return;
    mx = Math.max(-MAX_STEP, Math.min(MAX_STEP, mx));
    my = Math.max(-MAX_STEP, Math.min(MAX_STEP, my));
    heading -= mx * MOUSE_SENSITIVITY;
    gaze = Math.max(-MAX_LOOK_UP, Math.min(MAX_LOOK_DOWN, gaze + my * MOUSE_SENSITIVITY));
    dirty = true;
  });

  // --- HUD ---------------------------------------------------------------------------------

  var style = document.createElement("style");
  style.textContent =
    "#lupus-fp-hud{position:fixed;left:16px;bottom:16px;z-index:9999;padding:10px 14px;border-radius:10px;" +
    "background:rgba(14,16,32,.72);color:#fff;font:13px/1.45 system-ui,sans-serif;pointer-events:none;display:none}" +
    "#lupus-fp-cross{position:fixed;left:50%;top:50%;width:6px;height:6px;margin:-3px 0 0 -3px;border-radius:50%;" +
    "background:rgba(255,255,255,.85);box-shadow:0 0 0 1px rgba(0,0,0,.35);z-index:9999;pointer-events:none;display:none}" +
    "body.lupus-fp #lupus-fp-hud,body.lupus-fp #lupus-fp-cross{display:block}" +
    "body.lupus-fp.lupus-hud-hidden #lupus-fp-hud{display:none}" +
    "body.lupus-hud-hidden #lupus-fp-tip{display:none!important}" +
    "body.lupus-landscape.lupus-shift:not(.lupus-fp),body.lupus-landscape.lupus-shift:not(.lupus-fp) *{cursor:move!important}" +
    "#lupus-fp-tip{position:fixed;right:16px;bottom:16px;z-index:9999;padding:8px 12px;border-radius:10px;" +
    "background:rgba(14,16,32,.6);color:#fff;font:12px/1.5 system-ui,sans-serif;pointer-events:none;display:none}" +
    "body.lupus-landscape:not(.lupus-fp) #lupus-fp-tip{display:block}" +
    // hide the app's "scorri per girare" plaque while walking
    "body.lupus-fp [data-qa=\"landscape\"] > div:first-child{display:none!important}" +
    // touch: joystick (a faint ring at rest bottom left, under the thumb while held), buttons, no hints
    "body.lupus-touch.lupus-fp{touch-action:none;overscroll-behavior:none}" +
    "#lupus-joy,#lupus-look{position:fixed;left:28px;bottom:60px;width:112px;height:112px;border-radius:50%;z-index:9999;" +
    "background:rgba(14,16,32,.28);border:2px solid rgba(255,255,255,.45);pointer-events:none;display:none}" +
    "#lupus-look{left:auto;right:28px}" +
    "body.lupus-touch.lupus-fp #lupus-joy,body.lupus-touch.lupus-fp #lupus-look{display:block}" +
    "body.lupus-touch:not(.lupus-joy-on) #lupus-joy,body.lupus-touch:not(.lupus-look-on) #lupus-look{opacity:.7}" +
    "#lupus-joy-knob,#lupus-look .lupus-knob{position:absolute;left:31px;top:31px;width:50px;height:50px;border-radius:50%;" +
    "background:rgba(255,255,255,.8);box-shadow:0 1px 4px rgba(0,0,0,.4)}" +
    "#lupus-touch-bar{position:fixed;right:16px;top:16px;z-index:10000;display:none;flex-direction:row;gap:10px}" +
    "body.lupus-touch.lupus-landscape #lupus-touch-bar{display:flex}" +
    ".lupus-touch-btn{font:600 15px system-ui,sans-serif;color:#fff;background:rgba(14,16,32,.72);border:1px solid rgba(255,255,255,.35);" +
    "border-radius:22px;padding:11px 18px;min-width:96px;touch-action:none;-webkit-user-select:none;user-select:none}" +
    ".lupus-touch-btn .out{display:none}body.lupus-fp .lupus-touch-btn .out{display:inline}body.lupus-fp .lupus-touch-btn .in{display:none}" +
    // the full-screen button: its own state (in/out of full screen), not first person's
    ".lupus-fs{min-width:46px;padding:9px 12px;font-size:18px}" +
    "body .lupus-fs .in{display:inline!important}body .lupus-fs .out{display:none!important}" +
    "body.lupus-full .lupus-fs .in{display:none!important}body.lupus-full .lupus-fs .out{display:inline!important}" +
    ".lupus-jump{position:fixed;left:50%;bottom:85px;transform:translateX(-50%);z-index:10000;display:none;min-width:84px;padding:22px 18px;border-radius:50px}" +
    "body.lupus-touch.lupus-fp .lupus-jump{display:block}" +
    "body.lupus-touch #lupus-fp-hud,body.lupus-touch #lupus-fp-tip{display:none!important}";
  document.head.appendChild(style);

  // H toggles the help panel; the choice is remembered per browser (best effort).
  var HUD_KEY = "lupus-fp-hud-hidden";
  function setHudHidden(hidden) {
    document.body.classList.toggle("lupus-hud-hidden", hidden);
    try { localStorage.setItem(HUD_KEY, hidden ? "1" : "0"); } catch (e) { /* storage unavailable */ }
  }

  function addHud() {
    var hiddenBefore = false;
    try { hiddenBefore = localStorage.getItem(HUD_KEY) === "1"; } catch (e) { /* storage unavailable */ }
    document.body.classList.toggle("lupus-hud-hidden", hiddenBefore);
    var hud = document.createElement("div");
    hud.id = "lupus-fp-hud";
    hud.innerHTML = "<b>Prima persona</b><br>Click: cattura mouse &middot; Mouse: guarda<br>" +
      "WASD / frecce: cammina &middot; Q/E: gira &middot; Shift: corri<br>C (tieni premuto): abbassati &middot; Spazio: salta &middot; Esc: libera mouse &middot; F: esci<br>" +
      "N: notte / giorno / ciclo &middot; &minus;: suoni &middot; H: nascondi questo pannello";
    var cross = document.createElement("div");
    cross.id = "lupus-fp-cross";
    var tip = document.createElement("div");
    tip.id = "lupus-fp-tip";
    tip.innerHTML = "Premi F per la prima persona<br>Trascina: ruota (anche su/giù)<br>" +
      "Shift + trascina: sposta la camera (destra-sinistra, su-giù)<br>N: notte / giorno / ciclo<br>&minus;: suoni sì / no<br>H: nascondi";
    document.body.appendChild(hud);
    document.body.appendChild(cross);
    document.body.appendChild(tip);
    new MutationObserver(function () {
      document.body.classList.toggle("lupus-landscape", inLandscape());
    }).observe(document.body, { childList: true, subtree: true });
  }
  if (document.body) addHud(); else document.addEventListener("DOMContentLoaded", addHud);

  // --- Cemetery: graves and ghosts ---------------------------------------------------------
  // The village layout comes from the app's sky/town settings (module 812 useSkyDebug), which
  // normally apply only with debug on. A patch in __common lets window.__lupusSky override them.
  // Ghosts rise from the graves on their own (module 849): ~85% chance every 12 s at night, never by day (patched: the app had 4% by day).
  // DEFAULT_GRAVES: config/primaPersona.mjs tombe
  function setupCemetery() {
    try {
      var limits = window.__r(972); // MAX_HOUSES, MAX_GRAVES
      var asked = parseInt(new URLSearchParams(location.search).get("tombe"), 10);
      var graves = Math.max(0, Math.min(limits.MAX_GRAVES, isNaN(asked) ? DEFAULT_GRAVES : asked));
      // ?tombe=0 leaves the village exactly as the app builds it (used by maps, survey and video tools:
      // risen graves become collision blocks with `stands: true`)
      if (graves === 0) return;
      window.__lupusSky = Object.assign({}, window.__lupusSky, { houses: limits.MAX_HOUSES, graves: graves }); // keeps what site/tuning.js put there (meteo)
      window.__r(812).setSkyDebug({}); // notify the subscribers so the village re-reads the settings
    } catch (e) {
      console.warn("cimitero non disponibile", e);
    }
  }
  if (document.readyState === "complete") setupCemetery(); else window.addEventListener("load", setupCemetery);

  // N cycles the light: night -> day -> normal cycle. Uses the app's own `hour` setting (as the
  // debug panel does), so world time keeps running: smoke, birds and ghosts stay animated.
  // (window.__lupusSkyTime would freeze the whole world clock; it is meant for the video recorder.)
  var HOURS = [{ hour: "night", name: "Notte" }, { hour: "day", name: "Giorno" }, { hour: "auto", name: "Ciclo normale" }];
  var hourIndex = -1;
  function cycleHour() {
    hourIndex = (hourIndex + 1) % HOURS.length;
    window.__lupusSky = Object.assign({}, window.__lupusSky, { hour: HOURS[hourIndex].hour });
    try { window.__r(812).setSkyDebug({}); } catch (e) { /* settings unavailable */ }
    try { window.__r(981).toast.info(HOURS[hourIndex].name); } catch (e) { /* no toast */ }
  }

  // ---- Sound effects (key "-" in the landscape, remembered): Web Audio, one master gain.
  // The light comes from the World bundle (window.__lupusDaylight: 0 night ... 1 day, patched where uDay
  // is set), the season from window.__lupusSeasonNow (weights spring, summer, autumn, winter).
  //   crickets: night-loop.mp3 looped, very soft, at night and in summer only (volume x the summer weight)
  //   rooster:  rooster.mp3 once at each dawn (the light rising past DAWN), every season
  //   sheep:    sheep-….mp3 now and then near the sheepfold (FOLD), every season and hour
  //   river:    soothing-river-flow-….mp3 looped all along the river, by the distance from it (RIVER)
  //   cicadas:  cicadas-18654.mp3 by day in summer (volume x the summer weight); 5 min long, so streamed
  //             through an <audio> element rather than decoded whole (~110 MB)
  //   ghost:    ghost-487677.mp3 once as a ghost rises over a grave at night, if the camera is near (GHOST)
  //   bell:     church-bell-329569.mp3 at each sunset (the light falling past DUSK), every season; loudest at the
  //             village's centre, fainter and muffled farther off (BELL)
  //   birds:    birds-chirping-201697.mp3 looped in spring, from dawn to dusk (volume x the spring weight, BIRDS_LIGHT)
  //   rain:     gentle-rain-437316.mp3 looped in autumn, only while the rain is seen: the World bundle's weather
  //             comes and goes over minutes (window.__lupusWeatherN, amount smoothstep(RAIN_SHOWER), as the drops drawn), weather not off
  //   wind:     winter-wind-305577.mp3 looped in winter, day and night (volume x the winter weight), in slow gusts
  //   frogs:    frogs-26828.mp3 looped near the river, every season but winter (FROGS)
  //   mill:     watermill-75266.mp3 looped, softer, near the water mill (MILL_SOUND)
  //   wolves:   wolf-howl-2-….mp3 at night, now and then; louder and more often nearer the north woods (WOODS)
  var SOUND_KEY = "lupus-sound";
  var SOUNDS = {
    crickets: { src: "/lupus3d/assets/assets/audio/night-loop.c31bb66eb55784fd44e7cd0268a7a16a.mp3" },
    rooster: { src: "/lupus3d/assets/assets/audio/rooster.7c365a57b4ce9fc29ecb9a47c6511bc7.mp3" },
    sheep: { src: "/lupus3d/assets/assets/audio/sheep-01KK1JVJ142XDMQCS6D5BDHZ30.mp3" },
    river: { src: "/lupus3d/assets/assets/audio/soothing-river-flow-372456.mp3" },
    ghost: { src: "/lupus3d/assets/assets/audio/ghost-487677.mp3" },
    bell: { src: "/lupus3d/assets/assets/audio/church-bell-329569.mp3" },
    birds: { src: "/lupus3d/assets/assets/audio/birds-chirping-201697.mp3" },
    rain: { src: "/lupus3d/assets/assets/audio/gentle-rain-437316.mp3" },
    wind: { src: "/lupus3d/assets/assets/audio/winter-wind-305577.mp3" },
    cicadas: { src: "/lupus3d/assets/assets/audio/cicadas-18654.mp3" },
    frogs: { src: "/lupus3d/assets/assets/audio/frogs-26828.mp3" },
    mill: { src: "/lupus3d/assets/assets/audio/watermill-75266.mp3" },
    wolf: { src: "/lupus3d/assets/assets/audio/wolf-howl-2-359870.mp3" },
  };
  // the river: its flow, all along its course (tools/land/river.mjs WAYPOINTS, the line it wanders round by
  // ~10 u), a loop always running whose volume, muffling and side follow the distance from the water
  var RIVER = {
    course: [[-1500, -4000], [-700, -2700], [-150, -1950], [250, -1450], [600, -1150], [880, -1000], [1020, -840], [1020, -760], [960, -520], [900, -330], [790, -220], [640, -190], [500, -170], [400, -130], [357, -40], [347, 80], [345, 200], [390, 330], [430, 520], [452, 760], [500, 900], [620, 1060], [850, 1300], [1250, 1700], [2000, 2450], [3500, 4000]],
    // near, far: from its centre line, full volume within near, silent past far; muffle: low-pass (Hz), far, near
  };
  // the frogs: by the river only (closer than its flow is heard), every season but winter
  var FROGS = {};
  // the water mill (tools/land/props.json mill.centre): its wheel's creak and splash, a loop heard near it
  var MILL_SOUND = { at: [411, 291] };
  // the wolves: at night, now and then, a howl from the woods north of the village (tools/props/forest.mjs
  // FOREST.outline): faint, muffled and rare from afar; louder, clearer and more often nearer the woods
  var WOODS = {
    outline: [[-430, -1650], [10, -1650], [-30, -1300], [30, -1050], [-10, -900], [20, -800], [-20, -700], [10, -600], [-30, -500], [-90, -450], [-160, -440], [-240, -460], [-310, -510], [-370, -620], [-390, -720], [-470, -830], [-600, -860], [-720, -790], [-800, -640], [-820, -480], [-790, -390], [-860, -330], [-960, -410], [-1020, -600], [-990, -800], [-890, -960], [-730, -1080], [-600, -1250], [-520, -1450]],
    // near, far: distance from the woods' edge, loudest within near, faintest past far; every: seconds between
    // howls, far, near; muffle: low-pass (Hz), far, near; night: how dark (0 day ... 1 night) before they howl
  };
  // the sheep: bleats now and then while the camera is near the sheepfold (tools/land/props.json
  // sheepfold), louder nearer, panned to its side of the view
  var FOLD = { at: [-285, -290] }; // near, far: full volume within near, silent past far; every: seconds between bleats
  // daylight thresholds: NIGHT full crickets below the first, none over the second; DAY no cicadas below the first,
  // full over the second; BIRDS_LIGHT the same for the birds
  var NIGHT, DAY, BIRDS_LIGHT;
  // the ghosts: the World bundle publishes them (window.__lupusGhosts: { slot, life, x, y, z, shown }, patched in its
  // ghost scene's frame); each one heard as it rises, softly, within far of the camera
  var GHOST = {};
  var DUSK, DUSK_REARM; // the bell rings when the light falls past DUSK; again after it rose over DUSK_REARM
  var BELL = { at: [-50, -60] }; // the village's centre; least: the volume share at far
  var DAWN, DAWN_REARM; // the rooster crows when the light rises past DAWN; again after it fell under DAWN_REARM
  var FADE = {}; // time constants (s): the master on / off, the crickets, the other beds, the placed loops
  // config/suoni.mjs (window.__lupusTuning.suoni, site/config.js; 2026-12-10, in config/ since 2026-12-12): the
  // numbers of the objects above, filled in at start and at every sound tick, so a change from the console is heard
  // within 250 ms
  function syncTuning() {
    var T = (window.__lupusTuning || {}).suoni;
    if (!T) return;
    function put(o, k, v) { if (v !== undefined) o[k] = v; }
    var V = T.volumi || {}, names = { grilli: "crickets", gallo: "rooster", pecore: "sheep", fiume: "river", fantasmi: "ghost", campana: "bell", uccelli: "birds", pioggia: "rain", vento: "wind", cicale: "cicadas", rane: "frogs", mulino: "mill", lupi: "wolf" };
    for (var k in names) put(SOUNDS[names[k]], "volume", V[k]);
    var placed = [[T.fiume, RIVER], [T.rane, FROGS], [T.mulino, MILL_SOUND], [T.fantasmi, GHOST], [T.campana, BELL], [T.pecore, FOLD], [T.lupi, WOODS]];
    placed.forEach(function (p) { var t = p[0], o = p[1]; if (!t) return; put(o, "near", t.vicino); put(o, "far", t.lontano); put(o, "muffle", t.filtro); if (o !== BELL) put(o, "every", t.ogni); });
    if (T.campana) { put(SOUNDS.bell, "repeat", T.campana.rintocchi); put(SOUNDS.bell, "every", T.campana.ogni); put(BELL, "least", T.campana.minimo); }
    if (T.lupi) put(WOODS, "night", T.lupi.buio);
    var L = T.luce || {};
    if (L.grilli) NIGHT = L.grilli; if (L.cicale) DAY = L.cicale; if (L.uccelli) BIRDS_LIGHT = L.uccelli;
    if (L.tramonto !== undefined) DUSK = L.tramonto; if (L.tramontoRiarmo !== undefined) DUSK_REARM = L.tramontoRiarmo;
    if (L.alba !== undefined) DAWN = L.alba; if (L.albaRiarmo !== undefined) DAWN_REARM = L.albaRiarmo;
    var P = T.pioggia || {};
    if (P.scrosci) RAIN_SHOWER = P.scrosci; if (P.curva !== undefined) RAIN_CURVE = P.curva;
    var D = T.dissolvenze || {};
    put(FADE, "on", D.accendi); put(FADE, "off", D.spegni); put(FADE, "crickets", D.grilli); put(FADE, "beds", D.ambiente); put(FADE, "placed", D.luoghi);
  }
  var soundOn = false, ctx = null, master = null, buffers = {}, cricketGain = null, cicadaGain = null, windGain = null, rainGain = null, birdGain = null, soundTimer = 0;
  var duskArmed = false, tolls = 0, lastBell = null, ghostsHeard = 0, ghostsSeen = {}, lastGhost = null;
  var lastLight = null, dawnArmed = false, crows = 0, bleats = 0, nextBleat = 0, foldDist = null, howls = 0, nextHowl = 0, woodsDist = null;
  var river = null, riverDist = null, ticks = 0, mill = null, millDist = null, frogs = null;
  // for checks (tools, console): the state of the sound
  window.__lupusSoundState = function () {
    return { on: soundOn, context: ctx ? ctx.state : "none", crickets: cricketGain ? +cricketGain.gain.value.toFixed(4) : 0, cicadas: cicadaGain ? +cicadaGain.gain.value.toFixed(4) : 0, wind: windGain ? +windGain.gain.value.toFixed(4) : 0, rain: rainGain ? +rainGain.gain.value.toFixed(4) : 0, shower: lastRain, birds: birdGain ? +birdGain.gain.value.toFixed(4) : 0, crows: crows, tolls: tolls, ghosts: ghostsHeard, ghost: lastGhost, bell: lastBell, howls: howls, woods: woodsDist == null ? null : Math.round(woodsDist), river: riverDist == null ? null : Math.round(riverDist), riverGain: river ? +river.gain.gain.value.toFixed(4) : 0, frogsGain: frogs ? +frogs.gain.gain.value.toFixed(4) : 0, mill: millDist == null ? null : Math.round(millDist), millGain: mill ? +mill.gain.gain.value.toFixed(4) : 0, bleats: bleats, fold: foldDist == null ? null : Math.round(foldDist), light: lastLight, dawnArmed: dawnArmed };
  };
  try { soundOn = localStorage.getItem(SOUND_KEY) === "1"; } catch (e) { /* storage unavailable */ }
  // ?suoni=0 / ?suoni=1 force the sound off / on for this visit, without touching the remembered choice
  var soundParam = new URLSearchParams(location.search).get("suoni");
  var soundTuned = ((window.__lupusTuning || {}).suoni || {}).attivi; // config/suoni.mjs: null = the remembered choice
  if (soundParam === "0" || soundParam === "1") soundOn = soundParam === "1";
  else if (soundTuned === true || soundTuned === false) soundOn = soundTuned;

  var RAIN_SHOWER, RAIN_CURVE, lastRain = 0; // RAIN_CURVE: volume = full x amount^curve (config/suoni.mjs pioggia)
  syncTuning();
  // the drawn rain's amount over the weather noise (World bundle)
  function smooth(a, b, x) { var t = Math.min(1, Math.max(0, (x - a) / (b - a))); return t * t * (3 - 2 * t); }
  function loadSound(name) {
    if (buffers[name]) return buffers[name];
    buffers[name] = fetch(SOUNDS[name].src).then(function (r) { return r.arrayBuffer(); })
      .then(function (b) { return ctx.decodeAudioData(b); });
    return buffers[name];
  }
  function startSound() {
    if (!ctx) {
      var AC = window.AudioContext || window.webkitAudioContext;
      if (!AC) return;
      ctx = new AC();
      master = ctx.createGain(); master.connect(ctx.destination);
      cricketGain = ctx.createGain(); cricketGain.gain.value = 0; cricketGain.connect(master);
      cicadaGain = ctx.createGain(); cicadaGain.gain.value = 0; cicadaGain.connect(master);
      windGain = ctx.createGain(); windGain.gain.value = 0; windGain.connect(master);
      rainGain = ctx.createGain(); rainGain.gain.value = 0; rainGain.connect(master);
      birdGain = ctx.createGain(); birdGain.gain.value = 0; birdGain.connect(master);
      loadSound("birds").then(function (buf) {
        var src = ctx.createBufferSource(); src.buffer = buf; src.loop = true; src.connect(birdGain); src.start();
      }).catch(function () { /* no birds */ });
      loadSound("rain").then(function (buf) {
        var src = ctx.createBufferSource(); src.buffer = buf; src.loop = true; src.connect(rainGain); src.start();
      }).catch(function () { /* no rain */ });
      loadSound("wind").then(function (buf) {
        var src = ctx.createBufferSource(); src.buffer = buf; src.loop = true; src.connect(windGain); src.start();
      }).catch(function () { /* no wind */ });
      try {
        var el = new Audio(SOUNDS.cicadas.src); el.loop = true; el.crossOrigin = "anonymous"; el.preload = "auto";
        ctx.createMediaElementSource(el).connect(cicadaGain);
        cicadaGain.el = el;
      } catch (e) { /* no cicadas */ }
      river = placeLoop("river", RIVER.muffle[0]);
      mill = placeLoop("mill", MILL_SOUND.muffle[0]);
      frogs = placeLoop("frogs", FROGS.muffle[0]);
      loadSound("crickets").then(function (buf) {
        var src = ctx.createBufferSource(); src.buffer = buf; src.loop = true; src.connect(cricketGain); src.start();
      }).catch(function () { /* no crickets */ });
      loadSound("rooster").catch(function () { /* no rooster */ });
      loadSound("sheep").catch(function () { /* no sheep */ });
      loadSound("wolf").catch(function () { /* no wolves */ });
      loadSound("river").catch(function () { /* no river */ });
      loadSound("mill").catch(function () { /* no mill */ });
      loadSound("bell").catch(function () { /* no bell */ });
      loadSound("ghost").catch(function () { /* no ghost */ });
      loadSound("frogs").catch(function () { /* no frogs */ });
    }
    if (ctx.state !== "running") ctx.resume();
    if (cicadaGain && cicadaGain.el) cicadaGain.el.play().catch(function () { /* not yet */ });
    master.gain.setTargetAtTime(1, ctx.currentTime, FADE.on);
    if (!soundTimer) soundTimer = setInterval(soundTick, 250);
  }
  function stopSound() {
    if (ctx) { master.gain.setTargetAtTime(0, ctx.currentTime, FADE.off); setTimeout(function () { if (!soundOn && ctx) { ctx.suspend(); if (cicadaGain && cicadaGain.el) cicadaGain.el.pause(); } }, 800); }
  }
  // the camera's eye on the map and its right (x, z), from the rig's pose (as in the Shift drag)
  function hearer() {
    var P = pose();
    if (!P) { try { ensureRig(); } catch (e) { /* not ready */ } P = pose(); }
    if (!P) return null;
    var cp = Math.cos(P.pitch), sy = Math.sin(P.yaw), cy = Math.cos(P.yaw);
    return { x: P.tx + cp * sy * P.distance, z: P.tz + cp * cy * P.distance, right: [cy, -sy] };
  }
  function sheepTick(audible) {
    if (!audible || !ctx) { nextBleat = 0; return; }
    var h = hearer();
    if (!h) return;
    var dx = FOLD.at[0] - h.x, dz = FOLD.at[1] - h.z, d = Math.hypot(dx, dz);
    foldDist = d;
    var now = performance.now() / 1000;
    if (d > FOLD.far) { nextBleat = 0; return; }
    if (!nextBleat) nextBleat = now + 1 + Math.random() * 3; // soon after coming near
    if (now < nextBleat) return;
    nextBleat = now + FOLD.every[0] + Math.random() * (FOLD.every[1] - FOLD.every[0]);
    var vol = SOUNDS.sheep.volume * (1 - smooth(FOLD.near, FOLD.far, d)) * (0.75 + 0.25 * Math.random());
    var pan = d > 1 ? Math.max(-1, Math.min(1, (dx * h.right[0] + dz * h.right[1]) / d)) * 0.8 : 0;
    loadSound("sheep").then(function (buf) {
      var g = ctx.createGain(); g.gain.value = vol;
      var out = g;
      if (ctx.createStereoPanner) { var sp = ctx.createStereoPanner(); sp.pan.value = pan; g.connect(sp); out = sp; }
      out.connect(master);
      var src = ctx.createBufferSource(); src.buffer = buf; src.playbackRate.value = 0.94 + 0.12 * Math.random(); // a different sheep each time
      src.connect(g); src.start(); bleats++;
    }).catch(function () { /* no sheep */ });
  }
  // distance from (x, z) to the woods' edge (0 inside) and the nearest point of it
  function toWoods(x, z) {
    var o = WOODS.outline, inside = false, best = Infinity, bx = x, bz = z;
    for (var i = 0, j = o.length - 1; i < o.length; j = i++) {
      var xi = o[i][0], zi = o[i][1], xj = o[j][0], zj = o[j][1];
      if ((zi > z) !== (zj > z) && x < ((xj - xi) * (z - zi)) / (zj - zi) + xi) inside = !inside;
      var ex = xj - xi, ez = zj - zi, t = Math.max(0, Math.min(1, ((x - xi) * ex + (z - zi) * ez) / (ex * ex + ez * ez)));
      var px = xi + t * ex, pz = zi + t * ez, d = Math.hypot(x - px, z - pz);
      if (d < best) { best = d; bx = px; bz = pz; }
    }
    return { d: inside ? 0 : best, at: [bx, bz] };
  }
  function toLine(line, x, z) {
    var best = Infinity, bx = x, bz = z;
    for (var i = 1; i < line.length; i++) {
      var xi = line[i - 1][0], zi = line[i - 1][1], ex = line[i][0] - xi, ez = line[i][1] - zi;
      var t = Math.max(0, Math.min(1, ((x - xi) * ex + (z - zi) * ez) / (ex * ex + ez * ez)));
      var px = xi + t * ex, pz = zi + t * ez, d = Math.hypot(x - px, z - pz);
      if (d < best) { best = d; bx = px; bz = pz; }
    }
    return { d: best, at: [bx, bz] };
  }
  // a loop heard from a place: low-pass -> gain -> panner -> master, silent until a tick sets it
  function placeLoop(name, cut) {
    var n = { lp: ctx.createBiquadFilter(), gain: ctx.createGain(), pan: ctx.createStereoPanner ? ctx.createStereoPanner() : null };
    n.lp.type = "lowpass"; n.lp.frequency.value = cut; n.gain.gain.value = 0;
    n.lp.connect(n.gain);
    if (n.pan) { n.gain.connect(n.pan); n.pan.connect(master); } else n.gain.connect(master);
    loadSound(name).then(function (buf) {
      var src = ctx.createBufferSource(); src.buffer = buf; src.loop = true; src.connect(n.lp); src.start();
    }).catch(function () { /* no sound */ });
    return n;
  }
  // set a place loop from the hearer h and the place's nearest point r ({ d, at }): volume, muffling, side
  function placeSet(n, h, r, P, volume) {
    var close = h ? 1 - smooth(P.near, P.far, r.d) : 0;
    if (h) {
      n.lp.frequency.setTargetAtTime(P.muffle[0] * Math.pow(P.muffle[1] / P.muffle[0], close), ctx.currentTime, 0.5);
      if (n.pan) {
        var dx = r.at[0] - h.x, dz = r.at[1] - h.z, dd = Math.hypot(dx, dz);
        // at the place itself: from all round; farther: from its side of the view
        var side = dd > 1 ? (dx * h.right[0] + dz * h.right[1]) / dd : 0;
        n.pan.pan.setTargetAtTime(side * 0.7 * smooth(P.near * 0.5, P.near * 2, r.d), ctx.currentTime, 0.4);
      }
    }
    n.gain.gain.setTargetAtTime(volume * close, ctx.currentTime, FADE.placed);
  }
  function millTick(audible) {
    if (!ctx || !mill) return;
    var h = audible ? hearer() : null, r = null;
    if (h) { r = { d: Math.hypot(MILL_SOUND.at[0] - h.x, MILL_SOUND.at[1] - h.z), at: MILL_SOUND.at }; millDist = r.d; }
    placeSet(mill, h, r, MILL_SOUND, SOUNDS.mill.volume);
  }
  function riverTick(audible) {
    if (!ctx || !river) return;
    var h = audible ? hearer() : null, r = null;
    if (h) { r = toLine(RIVER.course, h.x, h.z); riverDist = r.d; }
    placeSet(river, h, r, RIVER, SOUNDS.river.volume);
    // the frogs along the same water, silent in winter (x 1 - its weight)
    if (frogs) {
      var season = window.__lupusSeasonNow, winter = season ? season.w : 0;
      placeSet(frogs, h, r, FROGS, SOUNDS.frogs.volume * (1 - winter));
    }
  }
  function wolfTick(audible, dark) {
    if (!audible || !ctx || dark < WOODS.night) { nextHowl = 0; return; }
    var h = hearer();
    if (!h) return;
    var w = toWoods(h.x, h.z), close = 1 - smooth(WOODS.near, WOODS.far, w.d);
    woodsDist = w.d;
    var now = performance.now() / 1000;
    var gap = function () { var a = WOODS.every[0], b = WOODS.every[1], lo = a[0] + (b[0] - a[0]) * close, hi = a[1] + (b[1] - a[1]) * close; return lo + Math.random() * (hi - lo); };
    if (!nextHowl) nextHowl = now + 0.3 * gap(); // the first a while after night falls (or on coming)
    if (now > nextHowl + 60) nextHowl = now + 0.3 * gap(); // came nearer meanwhile: no long wait from afar
    if (now < nextHowl) return;
    nextHowl = now + gap();
    var V = SOUNDS.wolf.volume, vol = (V[0] + (V[1] - V[0]) * close) * (0.8 + 0.2 * Math.random());
    var dx = w.at[0] - h.x, dz = w.at[1] - h.z, dd = Math.hypot(dx, dz);
    var pan = w.d > 5 && dd > 1 ? Math.max(-1, Math.min(1, (dx * h.right[0] + dz * h.right[1]) / dd)) * 0.7 : (Math.random() - 0.5) * 0.8;
    var cut = WOODS.muffle[0] * Math.pow(WOODS.muffle[1] / WOODS.muffle[0], close);
    loadSound("wolf").then(function (buf) {
      var lp = ctx.createBiquadFilter(); lp.type = "lowpass"; lp.frequency.value = cut;
      var g = ctx.createGain(); g.gain.value = vol;
      lp.connect(g);
      var out = g;
      if (ctx.createStereoPanner) { var sp = ctx.createStereoPanner(); sp.pan.value = pan; g.connect(sp); out = sp; }
      out.connect(master);
      var src = ctx.createBufferSource(); src.buffer = buf; src.playbackRate.value = 0.92 + 0.14 * Math.random(); // another wolf each time
      src.connect(lp); src.start(); howls++;
    }).catch(function () { /* no wolves */ });
  }
  function ghostTick(audible, dark) {
    var list = window.__lupusGhosts || [], now = {};
    for (var k = 0; k < list.length; k++) {
      var gh = list[k], key = gh.slot;
      now[key] = true;
      if (ghostsSeen[key] || gh.life > 0.3) continue; // already heard (or found halfway up: not at its rising)
      ghostsSeen[key] = true;
      if (!audible || !ctx || dark < 0.5) continue;
      var h = hearer();
      if (!h) continue;
      var dx = gh.x - h.x, dz = gh.z - h.z, d = Math.hypot(dx, dz);
      if (d > GHOST.far) continue;
      var close = 1 - smooth(GHOST.near, GHOST.far, d), vol = SOUNDS.ghost.volume * close;
      var pan = d > 1 ? Math.max(-1, Math.min(1, (dx * h.right[0] + dz * h.right[1]) / d)) * 0.8 : 0;
      var cut = GHOST.muffle[0] * Math.pow(GHOST.muffle[1] / GHOST.muffle[0], close);
      lastGhost = { d: Math.round(d), volume: +vol.toFixed(3) };
      playOnce("ghost", vol, pan, cut, 0.9 + 0.2 * Math.random());
      ghostsHeard++;
    }
    for (var s in ghostsSeen) if (!now[s]) delete ghostsSeen[s]; // gone: the next one over that grave is new
  }
  // one sound, once: low-pass -> gain -> panner -> master
  function playOnce(name, vol, pan, cut, rate) {
    loadSound(name).then(function (buf) {
      var lp = ctx.createBiquadFilter(); lp.type = "lowpass"; lp.frequency.value = cut;
      var g = ctx.createGain(); g.gain.value = vol; lp.connect(g);
      var out = g;
      if (ctx.createStereoPanner) { var sp = ctx.createStereoPanner(); sp.pan.value = pan; g.connect(sp); out = sp; }
      out.connect(master);
      var src = ctx.createBufferSource(); src.buffer = buf; src.playbackRate.value = rate || 1; src.connect(lp); src.start();
    }).catch(function () { /* no sound */ });
  }
  function soundTick() {
    syncTuning();
    var light = window.__lupusDaylight;
    if (typeof light !== "number") return;
    ticks++;
    var here = soundOn && (inLandscape() || window.__lupusSoundForce) && !document.hidden; // __lupusSoundForce: for checks
    sheepTick(here);
    riverTick(here);
    millTick(here);
    wolfTick(here, 1 - smooth(NIGHT[0], NIGHT[1], light));
    ghostTick(here, 1 - smooth(NIGHT[0], NIGHT[1], light));
    var season = window.__lupusSeasonNow, summer = season ? season.y : 0;
    var audible = here;
    if (ctx && cricketGain) cricketGain.gain.setTargetAtTime(audible ? SOUNDS.crickets.volume * summer * (1 - smooth(NIGHT[0], NIGHT[1], light)) : 0, ctx.currentTime, FADE.crickets);
    if (ctx && birdGain) birdGain.gain.setTargetAtTime(audible ? SOUNDS.birds.volume * (season ? season.x : 0) * smooth(BIRDS_LIGHT[0], BIRDS_LIGHT[1], light) : 0, ctx.currentTime, FADE.beds);
    if (ctx && rainGain) {
      var shower = window.__lupusWeatherN == null ? 0 : smooth(RAIN_SHOWER[0], RAIN_SHOWER[1], window.__lupusWeatherN);
      var raining = window.__lupusWeatherOff ? 0 : smooth(0.4, 0.6, season ? season.z : 0) * Math.pow(shower, RAIN_CURVE); // as the rain drawn, light rain already heard
      lastRain = +shower.toFixed(3);
      rainGain.gain.setTargetAtTime(audible ? SOUNDS.rain.volume * raining : 0, ctx.currentTime, FADE.beds);
    }
    if (ctx && windGain) {
      var winter = season ? season.w : 0, t = performance.now() / 1000;
      var gust = 0.75 + 0.15 * Math.sin(t / 7.3) + 0.1 * Math.sin(t / 2.9 + 1.3); // slow swells over the loop
      windGain.gain.setTargetAtTime(audible ? SOUNDS.wind.volume * winter * gust : 0, ctx.currentTime, FADE.beds);
    }
    if (ctx && cicadaGain) cicadaGain.gain.setTargetAtTime(audible ? SOUNDS.cicadas.volume * summer * smooth(DAY[0], DAY[1], light) : 0, ctx.currentTime, FADE.beds);
    // dawn: armed in the dark, fires once as the light rises past DAWN
    // sunset: armed in full day, rings once as the light falls past DUSK
    if (light > DUSK_REARM && ticks > 20) duskArmed = true;
    if (duskArmed && lastLight !== null && lastLight > DUSK && light <= DUSK) {
      duskArmed = false;
      if (audible && ctx) ringBell();
    }
    if (light < DAWN_REARM && ticks > 20) dawnArmed = true; // not in the first seconds: the light starts dark and rises as the page opens
    if (dawnArmed && lastLight !== null && lastLight < DAWN && light >= DAWN) {
      dawnArmed = false;
      if (audible && ctx) loadSound("rooster").then(function (buf) {
        var g = ctx.createGain(); g.gain.value = SOUNDS.rooster.volume; g.connect(master);
        var src = ctx.createBufferSource(); src.buffer = buf; src.connect(g); src.start(); crows++;
      }).catch(function () { /* no rooster */ });
    }
    lastLight = light;
  }
  // the church bell, heard from the village's centre: louder and clearer nearer, from its side of the view
  function ringBell() {
    var h = hearer(), d = 0, pan = 0;
    if (h) {
      var dx = BELL.at[0] - h.x, dz = BELL.at[1] - h.z;
      d = Math.hypot(dx, dz);
      pan = d > 1 ? Math.max(-1, Math.min(1, (dx * h.right[0] + dz * h.right[1]) / d)) * 0.7 * smooth(BELL.near * 0.5, BELL.near * 2, d) : 0;
    }
    var close = 1 - smooth(BELL.near, BELL.far, d), vol = SOUNDS.bell.volume * (BELL.least + (1 - BELL.least) * close);
    var cut = BELL.muffle[0] * Math.pow(BELL.muffle[1] / BELL.muffle[0], close);
    lastBell = { d: Math.round(d), volume: +vol.toFixed(3), muffle: Math.round(cut) };
    loadSound("bell").then(function (buf) {
      var lp = ctx.createBiquadFilter(); lp.type = "lowpass"; lp.frequency.value = cut;
      var g = ctx.createGain(); g.gain.value = vol; lp.connect(g);
      var out = g;
      if (ctx.createStereoPanner) { var sp = ctx.createStereoPanner(); sp.pan.value = pan; g.connect(sp); out = sp; }
      out.connect(master);
      for (var k = 0; k < SOUNDS.bell.repeat; k++) {
        var src = ctx.createBufferSource(); src.buffer = buf; src.connect(lp); src.start(ctx.currentTime + k * SOUNDS.bell.every);
      }
      tolls++;
    }).catch(function () { /* no bell */ });
  }
  window.__lupusRingBell = function () { if (ctx) ringBell(); }; // for checks
  function toggleSound() {
    soundOn = !soundOn;
    if (soundParam !== "0" && soundParam !== "1") { try { localStorage.setItem(SOUND_KEY, soundOn ? "1" : "0"); } catch (e) { /* storage unavailable */ } }
    soundOn ? startSound() : stopSound();
    try { window.__r(981).toast.info(soundOn ? "Suoni attivi" : "Suoni spenti"); } catch (e) { /* no toast */ }
  }
  // the light is followed even while silent (so turning the sound on at dawn does not crow at once)
  soundTimer = setInterval(soundTick, 250);
  // remembered "on": the browser lets sound start only after a gesture, so it starts at the first one
  if (soundOn) {
    var firstGesture = function (ev) {
      if (ev.type === "keydown" && (ev.key === "-" || ev.code === "Minus" || ev.code === "NumpadSubtract")) return; // that key toggles it itself
      document.removeEventListener("pointerdown", firstGesture, true);
      document.removeEventListener("keydown", firstGesture, true);
      if (soundOn) startSound();
    };
    document.addEventListener("pointerdown", firstGesture, true);
    document.addEventListener("keydown", firstGesture, true);
  }
  document.addEventListener("visibilitychange", function () {
    if (!ctx) return;
    var el = cicadaGain && cicadaGain.el;
    if (document.hidden) { ctx.suspend(); if (el) el.pause(); } else if (soundOn) { ctx.resume(); if (el) el.play().catch(function () { /* not yet */ }); }
  });

  // ---- the frogs by the reed bed (site/frogs.json, written by tools/land/build-land.mjs from
  // tools/props/river-trees.mjs). A frog hops away from a camera that comes within FROG.near of it (its eye not
  // more than FROG.above over it), onto one of its spots on the bank (never the water), FROG.reach away and
  // farther from the eye; again and again while the eye follows. Left alone (the eye beyond FROG.far, or gone)
  // for FROG.calm seconds it hops back home and turns to the water again. The land shader turns and moves it by
  // window.__lupusFrogU (xyz its offset from home, w its turn: tools/props/patch-frog-shader.mjs).
  // FROG (near, above, reach, dur, arc, rest, calm, far, settle): config/primaPersona.mjs rana, kept in step by syncFirstPerson
  var frogList = null, frogLast = 0;
  function angleTo(a, b) { var d = b - a; while (d > Math.PI) d -= 2 * Math.PI; while (d < -Math.PI) d += 2 * Math.PI; return d; }
  function frogHop(fr, to, t, turnTo) {
    var dx = to[0] - fr.at[0], dz = to[2] - fr.at[2];
    // the model looks along (-sin(yaw + turn), cos(yaw + turn)): face the way it jumps
    var turn = turnTo != null ? turnTo : Math.atan2(-dx, dz) - fr.f.yaw;
    fr.hop = { from: fr.at.slice(), to: to.slice(), t0: t, turnFrom: fr.turn, turnTo: fr.turn + angleTo(fr.turn, turn) };
  }
  function frogFlee(fr, eye, others, t) {
    var d0 = Math.hypot(eye.x - fr.at[0], eye.z - fr.at[2]), best = null, score = -Infinity;
    fr.f.spots.forEach(function (s) {
      var r = Math.hypot(s[0] - fr.at[0], s[2] - fr.at[2]);
      if (r < FROG.reach[0] || r > FROG.reach[1]) return;
      if (others.some(function (o) { return Math.hypot(s[0] - o[0], s[2] - o[2]) < 1.2; })) return;
      var e = Math.hypot(s[0] - eye.x, s[2] - eye.z) + Math.random() * 0.8;
      if (e > score) { score = e; best = s; }
    });
    if (best && score > d0) frogHop(fr, best, t);
    fr.calm = 0;
  }
  function frogHome(fr, others, t) {
    var h = fr.f.home, dh = Math.hypot(h[0] - fr.at[0], h[2] - fr.at[2]);
    if (dh <= FROG.reach[1]) { frogHop(fr, h, t); return; }
    var best = null, bd = dh;
    fr.f.spots.forEach(function (s) {
      var r = Math.hypot(s[0] - fr.at[0], s[2] - fr.at[2]), d = Math.hypot(h[0] - s[0], h[2] - s[2]);
      if (r < FROG.reach[0] || r > FROG.reach[1] || d >= bd) return;
      if (others.some(function (o) { return Math.hypot(s[0] - o[0], s[2] - o[2]) < 1.2; })) return;
      bd = d; best = s;
    });
    if (best) frogHop(fr, best, t);
  }
  function frogTick(now) {
    requestAnimationFrame(frogTick);
    var U = window.__lupusFrogU;
    if (!U || !frogList) return;
    var t = now / 1000, dt = Math.min(0.1, Math.max(0, t - frogLast)); frogLast = t;
    var P = pose(), eye = null;
    if (P) {
      var cp = Math.cos(P.pitch);
      eye = { x: P.tx + cp * Math.sin(P.yaw) * P.distance, y: P.ty + Math.sin(P.pitch) * P.distance, z: P.tz + cp * Math.cos(P.yaw) * P.distance };
    }
    frogList.forEach(function (fr, i) {
      var others = frogList.filter(function (o) { return o !== fr; }).map(function (o) { return o.hop ? o.hop.to : o.at; });
      var pos = fr.at, lift = 0;
      if (fr.hop) {
        var k = (t - fr.hop.t0) / FROG.dur, H = fr.hop;
        if (k >= 1) { fr.at = H.to.slice(); fr.turn = angleTo(0, H.turnTo); fr.hop = null; fr.rest = t + FROG.rest; pos = fr.at; }
        else {
          var len = Math.hypot(H.to[0] - H.from[0], H.to[2] - H.from[2]);
          pos = [0, 1, 2].map(function (j) { return H.from[j] + (H.to[j] - H.from[j]) * k; });
          lift = (FROG.arc + 0.1 * len) * Math.sin(Math.PI * k);
          fr.turn = H.turnFrom + (H.turnTo - H.turnFrom) * Math.min(1, k * 3);
        }
      } else if (t >= fr.rest) {
        var d = eye ? Math.hypot(eye.x - fr.at[0], eye.z - fr.at[2]) : Infinity;
        var h = fr.f.home, atHome = Math.hypot(h[0] - fr.at[0], h[2] - fr.at[2]) < 0.05;
        if (eye && d < FROG.near && eye.y - fr.at[1] < FROG.above) frogFlee(fr, eye, others, t);
        else if (d > FROG.far && !atHome) { fr.calm += dt; if (fr.calm > FROG.calm) frogHome(fr, others, t); }
        else if (atHome) fr.turn = angleTo(0, fr.turn + angleTo(fr.turn, 0) * Math.min(1, dt * FROG.settle)); // back to the water
        else fr.calm = 0;
      }
      U[4 * i] = pos[0] - fr.f.home[0]; U[4 * i + 1] = pos[1] - fr.f.home[1] + lift; U[4 * i + 2] = pos[2] - fr.f.home[2]; U[4 * i + 3] = fr.turn;
    });
  }
  fetch("/lupus3d/frogs.json").then(function (r) { return r.ok ? r.json() : null; }).then(function (d) {
    if (!d || !d.frogs) return;
    frogList = d.frogs.map(function (f) { return { f: f, at: f.home.slice(), turn: 0, hop: null, rest: 0, calm: 0 }; });
    requestAnimationFrame(frogTick);
  }).catch(function () { /* no frogs */ });
  // for tools and tests: the frogs' state
  window.__lupusFrogs = function () { return frogList && frogList.map(function (fr) { return { at: fr.at, turn: +fr.turn.toFixed(3), hopping: !!fr.hop }; }); };
})();
