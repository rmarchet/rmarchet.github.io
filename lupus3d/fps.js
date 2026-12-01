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

  // Human scale: street-level doors are ~6.5-7 units tall, so eyes at ~90% of a door.
  // Going below the rig's normal ground clearances (eye 7.2, target 4.8) needs the first-person
  // patch in __common (module 969, Dt/At use 1 unit while window.__lupusFirstPerson is set).
  var EYE_HEIGHT = 6; // world units (houses are ~25 wide, ~30-37 tall)
  var WALK_SPEED = 21; // units per second (scaled with the eye height: same feel, human pace)
  var RUN_SPEED = 54;
  var BODY_RADIUS = 1; // keep this far from walls (alleys and stairs between houses are ~2-3 u wide)
  var MOVE_STEP = 0.4; // longest move tested at once: walls in the height field are one 0.5 u cell thick
  var MOUSE_SENSITIVITY = 0.0025; // radians per pixel
  var MAX_LOOK_UP = (70 * Math.PI) / 180; // rig allows `look` up to 75 deg
  var MAX_LOOK_DOWN = (40 * Math.PI) / 180; // more would push the target under the rig's ground clamp
  var HEIGHT_SMOOTHING = 7; // how fast the eye follows ground height changes (1/s): kerbs and steps glide, not snap
  var TURN_SPEED = 1.8; // radians per second for Q/E
  var JUMP_HEIGHT = 3.6; // world units at the top of a jump (eye is 6 above ground)
  var JUMP_TIME = 0.35; // seconds to reach the top
  var GRAVITY = (2 * JUMP_HEIGHT) / (JUMP_TIME * JUMP_TIME);
  var JUMP_SPEED = GRAVITY * JUMP_TIME;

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
  var STEP_UP = 2.6; // highest step a walker climbs without jumping (the models' stairs have chunky steps, up to ~2.5 u)
  var FALL_FROM = 2.0; // drops bigger than this become a fall (gravity) instead of a smooth step down (a 1 u kerb is a step, not a fall)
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
        var h = new Float32Array(buf, off, 6), nx = h[3] | 0, nz = h[4] | 0;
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
  var CLIMB = 1.5;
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

  var SPAWN_OFFSET = 50; // start this far from the village centre, on the side the panorama looks from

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
      return { eye: eye.slice(), heading: heading, air: air, ground: groundAt(eye[0], eye[2]), fieldLoaded: fields.length > 0 };
    },
  };

  function exit() {
    if (!active) return;
    active = false;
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

    var fwd = (keys.KeyW || keys.ArrowUp ? 1 : 0) - (keys.KeyS || keys.ArrowDown ? 1 : 0);
    var side = (keys.KeyD || keys.ArrowRight ? 1 : 0) - (keys.KeyA || keys.ArrowLeft ? 1 : 0);
    var push = 1; // how far the joystick is pushed: the touch walker's pace
    if (!fwd && !side && joy.on && Math.hypot(joy.x, joy.y) > JOY_DEAD) {
      fwd = -joy.y; side = joy.x; push = Math.min(1, Math.hypot(joy.x, joy.y));
    }
    if (fwd || side) {
      var run = keys.ShiftLeft || keys.ShiftRight || (joy.on && push > JOY_RUN);
      var speed = (run ? RUN_SPEED : WALK_SPEED * push) * dt;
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
    if ((keys.Space || jumpQueued) && air === 0 && vy === 0) vy = JUMP_SPEED;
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
    eye[1] = standY + air;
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
  var JOY_R = 56, JOY_DEAD = 0.12, JOY_RUN = 0.92, LOOK_TURN_RATE = 2.4, LOOK_TILT_RATE = 1.4; // rad/s at full push
  var joy = { on: false, id: null, cx: 0, cy: 0, x: 0, y: 0 }, lj = { on: false, id: null, cx: 0, cy: 0, x: 0, y: 0 };
  var joyEl = null, knobEl = null, ljEl = null, ljKnobEl = null;
  function onButton(ev) { var t = ev.target; return t && t.closest && t.closest(".lupus-touch-btn"); }
  // the joysticks stay put in the bottom corners; a touch on one (or just round it) drives it, other
  // touches do nothing
  var JOY_LEFT = 28, JOY_BOTTOM = 60, JOY_SIZE = 112;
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

  // Panorama: Shift + drag moves the camera (rig panBy, as the app's right-drag in free camera)
  // instead of orbiting. The events are kept from the app's orbit drag (PanResponder in 1337).
  var panning = null; // { x, y } of the last pointer position while Shift-dragging
  window.addEventListener("pointerdown", function (ev) {
    if (active || !ev.shiftKey || ev.button !== 0 || !inLandscape() || !ensureRig()) return;
    panning = { x: ev.clientX, y: ev.clientY };
    ev.stopPropagation();
    ev.preventDefault();
  }, true);
  window.addEventListener("pointermove", function (ev) {
    if (!panning) return;
    rig.panBy(ev.clientX - panning.x, ev.clientY - panning.y);
    panning.x = ev.clientX;
    panning.y = ev.clientY;
    ev.stopPropagation();
  }, true);
  ["pointerup", "pointercancel"].forEach(function (type) {
    window.addEventListener(type, function (ev) {
      if (!panning) return;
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
  var SPIKE = 150, MAX_STEP = 60;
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
      "WASD / frecce: cammina &middot; Q/E: gira &middot; Shift: corri<br>Spazio: salta &middot; Esc: libera mouse &middot; F: esci<br>" +
      "N: notte / giorno / ciclo &middot; H: nascondi questo pannello";
    var cross = document.createElement("div");
    cross.id = "lupus-fp-cross";
    var tip = document.createElement("div");
    tip.id = "lupus-fp-tip";
    tip.innerHTML = "Premi F per la prima persona<br>Trascina: ruota (anche su/giù)<br>" +
      "Shift + trascina: sposta la camera<br>N: notte / giorno / ciclo<br>H: nascondi";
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
  var DEFAULT_GRAVES = 9;
  function setupCemetery() {
    try {
      var limits = window.__r(972); // MAX_HOUSES, MAX_GRAVES
      var asked = parseInt(new URLSearchParams(location.search).get("tombe"), 10);
      var graves = Math.max(0, Math.min(limits.MAX_GRAVES, isNaN(asked) ? DEFAULT_GRAVES : asked));
      // ?tombe=0 leaves the village exactly as the app builds it (used by maps, survey and video tools:
      // risen graves become collision blocks with `stands: true`)
      if (graves === 0) return;
      window.__lupusSky = { houses: limits.MAX_HOUSES, graves: graves };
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
})();
