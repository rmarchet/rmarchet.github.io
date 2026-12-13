// Grass blades round the camera (prototype, 2026-12-08): loaded by index.html with ?esplora when site/tuning.js has
// erba.attiva (or with &erba=1; &erba=0 keeps it off).
//
// The blades are built here, in patches (CH u squares) within RADIUS of the camera, from the land mesh's own
// vertices: each tuft copies the attributes of the ground triangle under it (its paint, light, zone, lamps, the
// atlas texel), so it is drawn with the land's own shader (a copy of its material sharing its uniforms, both
// sides) and takes its ground's colour, light, season and night. Grass grows only on the ground's grass: kind 0
// (not the reserved UV corner), a green texel in the land's atlas times a green paint, a slope under ~40°, and
// nothing else on top (a road, a field, water, sand, a wall, a rock; trees and bushes do not count).
// The World bundle hands over the land mesh (window.__lupusLand, src/world/) and moves
// the blades in its vertex shader: aFlow.y < -9000 marks a blade (its height -9000 - aFlow.y), aFlow.x its height
// along it (0 foot, 1 tip) + 2 * a shade 0..7 + 16 if it stays still; the wind sways them and they sink into the ground towards
// window.__lupusGrassR (the uniform uGrassR) from the camera. Out of winter only (aSeason 7). Nothing is drawn
// while the camera is more than RADIUS over the ground (the panorama).
//
// window.__lupusGrass: { on, radius, density, perFrame, stats(), init, why (why points were left bare) } for tests;
// &erba=init (only the setup), build (built, not drawn), manual (__lupusGrass.start()) to find a fault.
// The land's attributes come interleaved (one buffer, a stride of 40 bytes): window.__lupusLand.arrays gives each
// one's view, stride and offset.
(function () {
  "use strict";
  var q = new URLSearchParams(location.search).get("erba");
  if (!window.__lupusGrassOn) return; // index.html decides: site/tuning.js erba.attiva, or ?erba=0|1 (q: the test modes)

  var G = (window.__lupusGrass = {
    on: true,
    radius: 130, // u (the eye stands 6 u over the ground)
    // thinner far off (2026-12-08): every tuft has a rank (0..1); all of them stand within near * radius, beyond that
    // only those whose rank is under the share left, which falls to `far` at the radius; each sinks into the ground
    // past its own reach (the shader: uGrassR and the rank), so none pops; the far ones are wider
    near: 0.3, far: 0.1, fernReach: 72, // (the share falls along a curve: far + (1 - far) * (1 - t)^2)
    density: 1.5, // tufts per square u
    blades: [5, 8], // per tuft
    height: [1.0, 2.3], // u
    width: [0.16, 0.3], // u, at the foot
    bare: 0.3, // broad bare patches: where a slow noise (0..1) is under this, no grass (fading in over 0.15)
    still: 0.5, // share of the tufts that do not sway
    bend: [0.15, 0.5], // how far a blade's tip leans out, a share of its height (2026-12-10: curved blades)
    // (2026-12-10) the meadow creeping over an earth path's rim: tufts on the path within `reach` u of the grass, with
    // this chance (less further in), `height` times as tall, leaning onto the path
    edge: { reach: 2.2, chance: 1, height: 0.65 },
    // pebbles on the earth paths: a point on the path, past the creeping tufts, has this chance; only the tufts' ranks
    // under `share` (they reach ~70 u), so they thin out far off like the grass
    pebbles: { chance: 0.08, share: 0.5, size: [0.25, 0.6] },
    // (2026-12-12) none on the village's streets: inside `box` [x0, x1, z0, z1] on ground over `above` u (the hilltop,
    // its terraces and the cemetery; the roads down the hill below it keep them)
    village: { box: [-210, 130, -250, 50], above: 78 },
    // (2026-12-11) the cemetery: its three flat terraces (inside `box` [x0, x1, z0, z1], ground within `tol` of a level)
    // keep a mown lawn: `height` times as tall, leaning less (`bend`), no broad bare patches; and no tuft within
    // `grave` u of a grave's foot (all 24 slots of the game, module 835 `graves`, whether risen or not)
    cemetery: { box: [-50, 110, -272, -198], levels: [88.77, 98.31, 107.85], tol: 0.8, height: 0.3, bend: 0.4, grave: 2.4 },
    // ferns: in the wood (site/flora.json), thicker towards its rim, fewer in its clearings, a few just outside
    ferns: { step: 3.2, inside: 0.22, rim: 0.38, outside: 0.08, length: [2.6, 4.2], fronds: [5, 8] },
    stats: function () { return { chunks: live.size, blades: liveBlades(), built: built }; },
  });
  if (window.__lupusApplyTuning) window.__lupusApplyTuning(); // site/tuning.js (erba): its values over these, before the first patch is built
  var CH = 16; // the patches' side, u
  G.perFrame = 3; // patches built per frame (no hitch)

  var land, T, material, cam = null, built = 0, flora = null, floraDone = false;
  fetch("/lupus3d/flora.json").then(function (r) { return r.ok ? r.json() : null; }).then(function (j) { flora = j; }).catch(function () {}).then(function () { floraDone = true; }); // where the wood is (the ferns)
  var live = new Map(); // "i,j" -> { mesh, blades, box }
  var cells = new Map(); // "i,j" -> triangle indices touching the patch (bounding box)
  // the land's broad triangles (the far landscape: some cross thousands of patches; put in every patch they touch
  // they made 83 million entries and the page ran out of memory) are kept apart with their bounds, and a patch
  // takes those whose bounds meet it when it is built
  var BIG = 16; // patches: a triangle touching more goes to the broad ones
  var bigT = [], bigB = [];
  var P, tri, attrs, tex, texSize, kind, nY, bareT, UVA, PAINT;

  function liveBlades() { var n = 0; live.forEach(function (c) { n += c.blades; }); return n; }
  function hash(a, b, c) { var h = Math.sin(a * 127.1 + b * 311.7 + c * 74.7) * 43758.5453; return h - Math.floor(h); }
  function vnoise(x, z) {
    var i = Math.floor(x), j = Math.floor(z), fx = x - i, fz = z - j;
    fx = fx * fx * (3 - 2 * fx); fz = fz * fz * (3 - 2 * fz);
    var a = hash(i, j, 9), b = hash(i + 1, j, 9), c = hash(i, j + 1, 9), d = hash(i + 1, j + 1, 9);
    return a + (b - a) * fx + (c - a) * fz + (a - b - c + d) * fx * fz;
  }

  // the land shader's kind of a vertex (vPlant), from its UV and paint
  function kindOf(u, v, r, g, b) {
    if (!(u < 0.0018 && v < 0.0005)) return 0;
    var pm = Math.max(r, g, b), pn = pm - Math.min(r, g, b);
    if (u > 0.00128 && u < 0.00132) return 15;
    if (u > 0.00105 && u < 0.00115) return 13;
    if (u > 0.00122 && u < 0.00128) return 14;
    if (u > 0.00132 && u < 0.0014) return 12;
    if (u > 0.0014) return v > 0.00048 ? 11 : v > 0.00043 ? 10 : v > 0.00035 ? 9 : v > 0.0002 ? 8 : 7;
    if (u < 0.0003) return 5;
    if (u > 0.0006 && u < 0.001) return 6;
    if (pn < 0.06) return -1; // plain painted stuff in the corner: covers the ground
    return pm > 0.72 ? 4 : r > g + 0.04 ? 3 : u > 0.001 ? 2 : 1;
  }
  var SEE_THROUGH = { 1: 1, 2: 1, 3: 1, 4: 1, 9: 1, 10: 1, 11: 1, 15: 1 }; // plants and glows: grass grows under them

  function init() {
    var t0 = performance.now(), mesh = land.mesh, geo = mesh.geometry;
    T = land.THREE;
    var arr = land.arrays;
    var pa = arr.position, nv = geo.attributes.position.count;
    P = new Float32Array(3 * nv); // compact: the land's attributes are interleaved
    for (var v = 0; v < nv; v++) for (var e = 0; e < 3; e++) P[3 * v + e] = pa.d[pa.o + v * pa.s + e];
    var n = land.index ? land.index.length / 3 : nv / 3;
    tri = land.index;
    attrs = ["normal", "uv", "aPaint", "aLand", "aLamps", "aSeason", "aShade"].filter(function (k) { return geo.attributes[k]; })
      .map(function (k) { var A = geo.attributes[k], d = arr[k].d; return { name: k, d: d, s: arr[k].s, o: arr[k].o, size: A.itemSize, k: !A.normalized ? 1 : d instanceof Uint8Array ? 1 / 255 : d instanceof Uint16Array ? 1 / 65535 : d instanceof Int8Array ? 1 / 127 : d instanceof Int16Array ? 1 / 32767 : 1 }; });
    var byName = {}; attrs.forEach(function (A) { byName[A.name] = A; });
    var get = function (A, i, c) { return A.d[A.o + i * A.s + c] * A.k; };
    var img = mesh.material.uniforms.uLand.value.image;
    tex = img.data; texSize = img.width;
    var uv = byName.uv, paint = byName.aPaint;
    kind = new Int8Array(n); nY = new Float32Array(n); bareT = new Uint8Array(n); UVA = uv; PAINT = paint;
    for (var t = 0; t < n; t++) {
      var a = vi(t, 0), b = vi(t, 1), c = vi(t, 2);
      var ax = P[3 * a], ay = P[3 * a + 1], az = P[3 * a + 2];
      var ux = P[3 * b] - ax, uy = P[3 * b + 1] - ay, uz = P[3 * b + 2] - az;
      var wx = P[3 * c] - ax, wy = P[3 * c + 1] - ay, wz = P[3 * c + 2] - az;
      var nx = uy * wz - uz * wy, ny = uz * wx - ux * wz, nz = ux * wy - uy * wx, l = Math.hypot(nx, ny, nz) || 1;
      ny = Math.abs(ny / l);
      nY[t] = ny;
      var k = kindOf(get(uv, a, 0), get(uv, a, 1), get(paint, a, 0), get(paint, a, 1), get(paint, a, 2));
      kind[t] = k;
      if (k !== 0) bareT[t] = 1;
      else { var tx0 = texel(get(uv, a, 0), get(uv, a, 1)), pr = get(paint, a, 0) * tx0[0], pg = get(paint, a, 1) * tx0[1], pb = get(paint, a, 2) * tx0[2]; if (!(pg > pr - 0.02 && pg > pb + 0.06)) bareT[t] = 1; } // not grass: earth, paving, stone
      if (ny < 0.5 || SEE_THROUGH[k]) continue; // neither grass nor a cover over it
      var x0 = Math.min(ax, ax + ux, ax + wx), x1 = Math.max(ax, ax + ux, ax + wx);
      var z0 = Math.min(az, az + uz, az + wz), z1 = Math.max(az, az + uz, az + wz);
      if (!(Math.abs(x0) < 1e5 && Math.abs(x1) < 1e5 && Math.abs(z0) < 1e5 && Math.abs(z1) < 1e5)) continue; // never a runaway loop on bad data
      var i0 = Math.floor(x0 / CH), i1 = Math.floor(x1 / CH), j0 = Math.floor(z0 / CH), j1 = Math.floor(z1 / CH);
      if ((i1 - i0 + 1) * (j1 - j0 + 1) > BIG) { bigT.push(t); bigB.push(x0, z0, x1, z1); continue; }
      for (var i = Math.floor(x0 / CH); i <= Math.floor(x1 / CH); i++)
        for (var j = Math.floor(z0 / CH); j <= Math.floor(z1 / CH); j++) {
          var key = i + "," + j, list = cells.get(key);
          if (!list) cells.set(key, (list = []));
          list.push(t);
        }
    }
    var m = mesh.material;
    material = new T.ShaderMaterial({
      vertexShader: m.vertexShader, fragmentShader: m.fragmentShader, uniforms: m.uniforms,
      side: T.DoubleSide, extensions: m.extensions, defines: m.defines, glslVersion: m.glslVersion,
    });
    // the grass after the land (renderOrder below). The painted look draws the frame without the grass first (its
    // meshes found by this material), works out the shades on that depth, then draws the grass over with its depth;
    // each blade's shade is looked up in the sun's maps every frame (the World bundle's smoother module, 2026-12-09)
    window.__lupusGrassMat = material;
    var before = mesh.onBeforeRender;
    mesh.onBeforeRender = function (r, s, camera) {
      // the game's camera has its matrix set, not its position: read the eye from the matrix. Not the sun's (an
      // orthographic camera: the painted look's shadow maps draw the land from the sun every few seconds, and taking
      // its place for the eye rebuilt the grass round the sun's spot, then back, 2026-12-09)
      if (!camera.isOrthographicCamera) cam = camera;
      if (before) before.apply(this, arguments);
    };
    G.init = { ms: Math.round(performance.now() - t0), triangles: n, cells: cells.size, broad: bigT.length };
    if (q !== "init") requestAnimationFrame(tick); // erba=init: only this (a test)
  }
  // the triangles that may lie over the patch (i, j)
  function listFor(i, j) {
    var own = cells.get(i + "," + j) || [], out = own.slice(), x0 = i * CH, z0 = j * CH, x1 = x0 + CH, z1 = z0 + CH;
    for (var n = 0; n < bigT.length; n++)
      if (bigB[4 * n] <= x1 && bigB[4 * n + 2] >= x0 && bigB[4 * n + 1] <= z1 && bigB[4 * n + 3] >= z0) out.push(bigT[n]);
    return out;
  }
  function vi(t, k) { return tri ? tri[3 * t + k] : 3 * t + k; }

  // the top surface at (x, z) among the patch's triangles: { t, y, w: barycentric weights } or null
  function topAt(list, x, z) {
    var best = null;
    for (var n = 0; n < list.length; n++) {
      var t = list[n], a = vi(t, 0), b = vi(t, 1), c = vi(t, 2);
      var ax = P[3 * a], az = P[3 * a + 2], bx = P[3 * b], bz = P[3 * b + 2], cx = P[3 * c], cz = P[3 * c + 2];
      var d = (bz - cz) * (ax - cx) + (cx - bx) * (az - cz);
      if (Math.abs(d) < 1e-9) continue;
      var w0 = ((bz - cz) * (x - cx) + (cx - bx) * (z - cz)) / d, w1 = ((cz - az) * (x - cx) + (ax - cx) * (z - cz)) / d, w2 = 1 - w0 - w1;
      if (w0 < -1e-4 || w1 < -1e-4 || w2 < -1e-4) continue;
      var y = w0 * P[3 * a + 1] + w1 * P[3 * b + 1] + w2 * P[3 * c + 1];
      // a bare surface (packed earth, a path, paving) laid just over or under the meadow wins: the grass never pokes
      // through it where the two cross
      var sc = y + (bareT[t] ? 0.3 : 0);
      if (!best || sc > best.sc + 0.02) best = { t: t, y: y, sc: sc, w: [w0, w1, w2], v: [a, b, c] };
    }
    return best;
  }
  function texel(u, v) {
    var x = Math.min(texSize - 1, Math.max(0, Math.floor(u * texSize))), y = Math.min(texSize - 1, Math.max(0, Math.floor(v * texSize)));
    var o = 4 * (y * texSize + x);
    return [tex[o] / 255, tex[o + 1] / 255, tex[o + 2] / 255];
  }
  // the ground's attributes at a point (interpolated), or null where no grass grows
  function groundAt(hit, any) { // any: whatever the ground is (a pebble's)
    var W = G.why || (G.why = { none: 0, kind: {}, steep: 0, colour: 0, ok: 0 });
    if (!hit) { W.none++; return null; }
    if (any) return attrsAt(hit);
    if (kind[hit.t] !== 0) { W.kind[kind[hit.t]] = (W.kind[kind[hit.t]] || 0) + 1; return null; }
    if (nY[hit.t] < 0.76) { W.steep++; return null; }
    var out = attrsAt(hit);
    var tx = texel(out.uv[0], out.uv[1]), p = out.aPaint;
    var r = tx[0] * p[0], g = tx[1] * p[1], b = tx[2] * p[2];
    // green as it is drawn: the texel times the paint (the hills and the wood's floor are painted on the white texel)
    if (!(g > r - 0.02 && g > b + 0.06 && Math.max(r, g, b) - Math.min(r, g, b) > 0.08)) { W.colour++; return null; }
    W.ok++;
    if (G.trace) G.trace.push([hit.w[0] * P[3 * hit.v[0]] + hit.w[1] * P[3 * hit.v[1]] + hit.w[2] * P[3 * hit.v[2]], hit.w[0] * P[3 * hit.v[0] + 2] + hit.w[1] * P[3 * hit.v[1] + 2] + hit.w[2] * P[3 * hit.v[2] + 2]]); // where tufts grow (a test)
    return out;
  }
  // the ground's attributes at a hit, interpolated
  function attrsAt(hit) {
    var out = {};
    for (var n = 0; n < attrs.length; n++) {
      var A = attrs[n], val = [];
      for (var c = 0; c < A.size; c++) {
        var s = 0;
        for (var k = 0; k < 3; k++) s += hit.w[k] * A.d[A.o + hit.v[k] * A.s + c] * A.k;
        val.push(s);
      }
      out[A.name] = val;
    }
    return out;
  }
  // (2026-12-10) an earth path under a point: kind 0, nearly flat, its drawn colour (at the point: a path's soft rim
  // fades from earth to the meadow) not the meadow's green and not grey (paving, stone)
  function onPath(hit) {
    if (!hit || kind[hit.t] !== 0 || nY[hit.t] < 0.76) return false;
    var c = [0, 0, 0, 0, 0], ch = [UVA, UVA, PAINT, PAINT, PAINT], ci = [0, 1, 0, 1, 2];
    for (var e = 0; e < 5; e++) for (var k = 0; k < 3; k++) { var A = ch[e]; c[e] += hit.w[k] * A.d[A.o + hit.v[k] * A.s + ci[e]] * A.k; }
    var tx = texel(c[0], c[1]), r = tx[0] * c[2], g = tx[1] * c[3], b = tx[2] * c[4];
    if (g > r - 0.02 && g > b + 0.06 && Math.max(r, g, b) - Math.min(r, g, b) > 0.08) return false; // the meadow
    return r - b > 0.05 || g - b > 0.05;
  }
  // the nearest meadow round a point on a path, within G.edge.reach and at about its height: { d, g, dx, dz } (dx, dz
  // from the meadow towards the point: the way its tufts lean) or null
  var RIM_DIRS = [[1, 0], [0.71, 0.71], [0, 1], [-0.71, 0.71], [-1, 0], [-0.71, -0.71], [0, -1], [0.71, -0.71]];
  function rimAt(list, x, z, hit) {
    var R = G.edge.reach;
    for (var d = R / 3; d <= R + 1e-6; d += R / 3)
      for (var k = 0; k < 8; k++) {
        var D = RIM_DIRS[k], h2 = topAt(list, x + D[0] * d, z + D[1] * d);
        if (!h2 || bareT[h2.t] || kind[h2.t] !== 0 || Math.abs(h2.y - hit.y) > 0.6) continue;
        var g2 = groundAt(h2);
        if (g2) return { d: d, g: g2, dx: -D[0], dz: -D[1] };
      }
    return null;
  }
  // a pebble: a low six-sided dome lying on the path, a pale stone of its own shade; its top lit, its rim darker
  // (aFlow's height: 1 at the top, 0 at the rim), still. Returns its top
  var PEBBLE = [[0.74, 0.7, 0.63], [0.66, 0.64, 0.6], [0.78, 0.72, 0.62], [0.58, 0.55, 0.5]];
  function pebble(verts, a, b, x, y, z, g, rankQ) {
    if (!g) return y;
    var PB = G.pebbles, r = PB.size[0] + (PB.size[1] - PB.size[0]) * Math.pow(hash(a, b, 70), 2), h = r * (0.35 + 0.3 * hash(a, b, 71));
    var c = PEBBLE[Math.floor(hash(a, b, 72) * 3.99)], v = 0.9 + 0.2 * hash(a, b, 73), turn = hash(a, b, 74) * 6.283, sq = 0.6 + 0.4 * hash(a, b, 75);
    var col = painted([c[0] * v, c[1] * v, c[2] * v]), still = 16 + rankQ, base = y - 0.04;
    var top = [x, base + h, z, 1, h, 7, g, still, col, 15], ring = [];
    for (var k = 0; k < 6; k++) {
      var t = turn + (k / 6) * 6.283, rr = r * (0.85 + 0.3 * hash(a, b, 80 + k));
      ring.push([x + Math.cos(t) * rr, base, z + Math.sin(t) * rr * sq, 0, h, 2, g, still, col, 15]);
    }
    for (var k2 = 0; k2 < 6; k2++) verts.push(ring[k2], ring[(k2 + 1) % 6], top);
    return base + h;
  }


  // ---- ferns (2026-12-08; the flowers, first here too, are fixed in the land mesh now: tools/props/meadow-flowers.mjs,
  // as they popped up when the camera came near): drawn like the blades (aFlow marks them, so they sway, sink at the edge and
  // are darker at the foot), but in their own colours on the atlas' white texel instead of their ground's
  var WHITE_UV = [0.002, 0.002], UP = [0, 1, 0];
  function painted(col) { return { uv: WHITE_UV, aPaint: [col[0], col[1], col[2], 0], normal: UP }; }
  // a fern: 5-8 fronds round (x, z), rising nearly upright and arching over at the end; each a rib in five steps with
  // two narrow leaflets either side at each step, slanting towards the tip (fishbone), darker by the rib, lighter at
  // the leaflets' tips, each fern its own green; half of them sway. Returns the top
  var FERN_RIB = [0.16, 0.3, 0.11], FERN_TIP = [0.3, 0.5, 0.16];
  function fern(verts, a, b, x, y, z, g) {
    var FE = G.ferns, n = FE.fronds[0] + Math.floor(hash(a, b, 64) * (FE.fronds[1] - FE.fronds[0] + 1));
    var L0 = FE.length[0] + (FE.length[1] - FE.length[0]) * hash(a, b, 65), turn = hash(a, b, 66) * 6.283, top = y;
    var hue = 0.88 + 0.24 * hash(a, b, 68), yel = 0.9 + 0.2 * hash(a, b, 69);
    var rib = painted([FERN_RIB[0] * yel, FERN_RIB[1] * hue, FERN_RIB[2]]), tip = painted([FERN_TIP[0] * yel, FERN_TIP[1] * hue, FERN_TIP[2]]);
    var still = (hash(a, b, 67) < 0.5 ? 16 : 0) + 7 * 32, S = 5, H = 0.85 * L0, by = y - 0.05; // rank 7 of 15: they reach ~72 u
    var hOf = function (yy) { return Math.min(1, Math.max(0, (yy - by) / H)); };
    for (var k = 0; k < n; k++) {
      var yaw = turn + (k / n) * 6.283 + (hash(a, b, 130 + k) - 0.5) * 0.6, L = L0 * (0.7 + 0.45 * hash(a, b, 140 + k));
      var cy = Math.cos(yaw), sy = Math.sin(yaw), e0 = 1.15 + 0.3 * hash(a, b, 150 + k), e1 = -0.35 - 0.3 * hash(a, b, 160 + k); // rise at the foot, droop at the tip
      var px = x + cy * 0.12, pz = z + sy * 0.12, py = by, pts = [[px, py, pz]];
      for (var t = 1; t <= S; t++) { // the rib
        var th = e0 + (e1 - e0) * Math.pow((t - 0.5) / S, 1.4), st = L / S;
        px += cy * Math.cos(th) * st; pz += sy * Math.cos(th) * st; py += Math.sin(th) * st;
        pts.push([px, py, pz]);
      }
      for (var t2 = 0; t2 < S; t2++) {
        var p0 = pts[t2], p1 = pts[t2 + 1], u = (t2 + 0.5) / S, w = L * 0.17 * Math.sin(Math.PI * Math.min(1, u * 0.9 + 0.12));
        if (t2 === 0) w *= 0.4; // bare near the foot
        for (var half = 0; half < 2; half++) { // two leaflets a side on each step
          var fa = half / 2, fb = (half + 1) / 2;
          var ax = p0[0] + (p1[0] - p0[0]) * fa, ay = p0[1] + (p1[1] - p0[1]) * fa, az = p0[2] + (p1[2] - p0[2]) * fa;
          var bx2 = p0[0] + (p1[0] - p0[0]) * fb, by2 = p0[1] + (p1[1] - p0[1]) * fb, bz2 = p0[2] + (p1[2] - p0[2]) * fb;
          for (var sd = -1; sd <= 1; sd += 2) {
            // the tip: sideways, slanting towards the frond's tip, drooping a little
            var tx = bx2 - sy * sd * w + (p1[0] - p0[0]) * 0.35, tz = bz2 + cy * sd * w + (p1[2] - p0[2]) * 0.35, ty = by2 + (p1[1] - p0[1]) * 0.35 - 0.22 * w;
            verts.push([ax, ay, az, hOf(ay), H, 4, g, still, rib, 7], [bx2, by2, bz2, hOf(by2), H, 4, g, still, rib, 7], [tx, ty, tz, hOf(ty), H, 4, g, still, tip, 7]);
            top = Math.max(top, by2, ty);
          }
        }
      }
    }
    return top;
  }
  // the ferns' chance at a point: by the distance into the wood (site/flora.json), fewer in its clearings
  function inside(poly, x, z) {
    var c = false, d = Infinity;
    for (var i = 0, j = poly.length - 1; i < poly.length; j = i++) {
      var xi = poly[i][0], zi = poly[i][1], xj = poly[j][0], zj = poly[j][1];
      if ((zi > z) !== (zj > z) && x < ((xj - xi) * (z - zi)) / (zj - zi) + xi) c = !c;
      var ex = xj - xi, ez = zj - zi, t = Math.max(0, Math.min(1, ((x - xi) * ex + (z - zi) * ez) / (ex * ex + ez * ez)));
      d = Math.min(d, Math.hypot(x - xi - t * ex, z - zi - t * ez));
    }
    return c ? d : -d;
  }
  function fernChance(x, z) {
    var F = flora && flora.forest, FE = G.ferns;
    if (!F) return 0;
    var d = inside(F.outline, x, z);
    if (d < -25) return 0;
    var c = d < 0 ? FE.outside * (1 + d / 25) : d < 60 ? FE.rim : FE.inside;
    for (var k = 0; k < F.clearings.length; k++) { var cl = F.clearings[k], e = Math.hypot(x - cl[0], z - cl[1]) - cl[2]; if (e < 0) c *= e > -8 ? 1 : 0.25; } // a clearing: a ring of ferns round it, few in it
    var clump = vnoise(x / 13 + 3.3, z / 13 + 8.7); // in clumps, with gaps between
    return c * 2.2 * Math.min(1, Math.max(0, (clump - 0.38) / 0.3));
  }

  // (2026-12-11) the cemetery's lawn: is (x, y, z) on one of its terraces? and near a grave?
  var graveFeet = null;
  function graves() {
    if (graveFeet) return graveFeet;
    try { var M = window.__r(835); graveFeet = (M.default || M).graves.map(function (g) { return g.foot; }); } catch (e) { graveFeet = []; }
    return graveFeet;
  }
  function inCemetery(x, y, z) {
    var C = G.cemetery;
    if (!C || x < C.box[0] || x > C.box[1] || z < C.box[2] || z > C.box[3]) return false;
    for (var n = 0; n < C.levels.length; n++) if (Math.abs(y - C.levels[n]) < C.tol) return true;
    return false;
  }
  function onGrave(x, z) {
    var F = graves(), r2 = G.cemetery.grave * G.cemetery.grave;
    for (var n = 0; n < F.length; n++) { var dx = x - F[n][0], dz = z - F[n][2]; if (dx * dx + dz * dz < r2) return true; }
    return false;
  }
  // the share of the tufts standing at distance d (as the shader has it)
  function shareAt(d) { var n = G.near * G.radius, t = Math.min(1, Math.max(0, (d - n) / (G.radius - n))); return G.far + (1 - G.far) * (1 - t) * (1 - t); }
  // the detail a patch needs at its nearest distance d: 0..7 (an eighth of the tufts .. all of them), with half a
  // patch's margin so its tufts are there before they rise
  function levelAt(d) { return Math.min(7, Math.max(0, Math.ceil(shareAt(Math.max(0, d - CH / 2)) * 8 - 1e-6) - 1)); }
  function build(i, j, level, dmin) {
    var list = listFor(i, j), share = (level + 1) / 8;
    if (!list.length) return { mesh: null, blades: 0, box: null, level: level };
    var step = 1 / Math.sqrt(G.density), n0 = Math.floor((i * CH) / step), m0 = Math.floor((j * CH) / step);
    var n1 = Math.floor(((i + 1) * CH) / step), m1 = Math.floor(((j + 1) * CH) / step);
    var verts = []; // [x, y, z, h, H, shade, ground]
    var y0 = Infinity, y1 = -Infinity;
    for (var a = n0; a <= n1; a++)
      for (var b = m0; b <= m1; b++) {
        var x = (a + hash(a, b, 1)) * step, z = (b + hash(a, b, 2)) * step;
        if (x < i * CH || x >= (i + 1) * CH || z < j * CH || z >= (j + 1) * CH) continue; // only this patch's own points: its triangles are for them
        var patch = vnoise(x / 23, z / 23);
        var rank = hash(a, b, 9); // its share: built only in patches that need it
        if (rank >= share) continue;
        var rankQ = Math.ceil(rank * 15) * 32, wide = 1 + 0.9 * Math.max(0, 1 - rank / 0.5); // the far-reaching ones wider
        var hit = topAt(list, x, z), mown = !!hit && inCemetery(x, hit.y, z);
        if (mown && onGrave(x, z)) { var Wg = G.why || (G.why = { none: 0, kind: {}, steep: 0, colour: 0, ok: 0 }); Wg.grave = (Wg.grave || 0) + 1; continue; }
        var path = onPath(hit), g = path ? null : groundAt(hit), lean = null;
        if (path) {
          // (2026-12-10) an earth path: within G.edge.reach of the meadow its tufts creep over it, shorter, leaning
          // onto it, with the meadow's colour (more of them nearer the meadow); elsewhere on it, now and then a pebble
          var rim = rimAt(list, x, z, hit), W = G.why || (G.why = { none: 0, kind: {}, steep: 0, colour: 0, ok: 0 });
          W.path = (W.path || 0) + 1;
          if (rim && hash(a, b, 7) < G.edge.chance * Math.pow(Math.max(0, 1.2 - rim.d / G.edge.reach), 2)) { g = rim.g; lean = rim; W.edge = (W.edge || 0) + 1; }
          else {
            var V = G.village, town = V && x > V.box[0] && x < V.box[1] && z > V.box[2] && z < V.box[3] && hit.y > V.above;
            if (!town && hash(a, b, 8) < G.pebbles.chance && rank < G.pebbles.share) {
              var pb = pebble(verts, a, b, x, hit.y, z, groundAt(hit, true), rankQ);
              y0 = Math.min(y0, hit.y - 0.1); y1 = Math.max(y1, pb); W.pebbles = (W.pebbles || 0) + 1;
            }
            continue;
          }
        } else {
          if (hash(a, b, 3) > 0.6 + 0.6 * patch) continue; // thinner in patches
          // and none at all in broad bare patches (a third of the meadow or so), thinning out towards them
          var bare = vnoise(x / 38 + 5.3, z / 38 + 9.1);
          if (!mown && hash(a, b, 5) > Math.min(1, Math.max(0, (bare - G.bare) / 0.15))) continue;
        }
        if (!g) continue;
        var nb = G.blades[0] + Math.floor(hash(a, b, 4) * (G.blades[1] - G.blades[0] + 1)), tall = (0.65 + 0.6 * patch) * (lean ? G.edge.height : 1) * (mown ? G.cemetery.height : 1);
        for (var k = 0; k < nb; k++) {
          var r1 = hash(a, b, 10 + k), r2 = hash(a, b, 20 + k), r3 = hash(a, b, 30 + k), r4 = hash(a, b, 40 + k);
          var H = (G.height[0] + (G.height[1] - G.height[0]) * r1) * tall, W = (G.width[0] + (G.width[1] - G.width[0]) * r2) * wide;
          var ang = r3 * Math.PI * 2, out = (G.bend[0] + (G.bend[1] - G.bend[0]) * r4) * (mown ? G.cemetery.bend : 1);
          if (lean) { ang = Math.atan2(lean.dz, lean.dx) + (r3 - 0.5) * 1.6; out *= 1.4; } // onto the path
          var bx = x + Math.cos(ang) * 0.3 * r4, bz = z + Math.sin(ang) * 0.3 * r4, by = hit.y - 0.08;
          var face = ang + 1.2 + r2; // the blade's plane, not facing the tuft's centre
          var sx = Math.cos(face) * W / 2, sz = Math.sin(face) * W / 2, ca = Math.cos(ang) * out * H, sa = Math.sin(ang) * out * H;
          var shade = Math.floor(hash(a, b, 50 + k) * 7.99), still = (hash(a, b, 6) < G.still ? 16 : 0) + rankQ; // a whole tuft still or swaying; + its rank
          // (2026-12-10) curved: a foot, a knee at 0.55 of its height (0.8 of its width, a third of its lean), a tip;
          // three triangles. aFlow's height along the blade (0..1) is the knee's too, so it sways less than the tip
          var kh = 0.55, kx = bx + ca * 0.3, kz = bz + sa * 0.3, ky = by + H * kh * (1 - 0.15 * out), kw = 0.8;
          var fL = [bx - sx, by, bz - sz, 0, H, shade, g, still], fR = [bx + sx, by, bz + sz, 0, H, shade, g, still];
          var kL = [kx - sx * kw, ky, kz - sz * kw, kh, H, shade, g, still], kR = [kx + sx * kw, ky, kz + sz * kw, kh, H, shade, g, still];
          var tp = [bx + ca, by + H * (1 - 0.35 * out * out), bz + sa, 1, H, shade, g, still];
          if (level === 7) verts.push(fL, fR, kL, fR, kR, kL, kL, kR, tp);
          else verts.push(fL, fR, tp); // far off (a patch not at full detail, past ~45 u): one triangle, as before
          y0 = Math.min(y0, by); y1 = Math.max(y1, by + H);
        }
      }
    // ferns: on their own coarser grid, in the wood
    if (flora && dmin < G.fernReach + CH) { // (the ferns reach to fernReach: their rank, 12 of 15)
      var FE = G.ferns, fs = FE.step, f0 = Math.floor((i * CH) / fs), g0 = Math.floor((j * CH) / fs), f1 = Math.floor(((i + 1) * CH) / fs), g1 = Math.floor(((j + 1) * CH) / fs);
      for (var fa = f0; fa <= f1; fa++)
        for (var fb = g0; fb <= g1; fb++) {
          var fx = (fa + hash(fa, fb, 61)) * fs, fz = (fb + hash(fa, fb, 62)) * fs;
          if (fx < i * CH || fx >= (i + 1) * CH || fz < j * CH || fz >= (j + 1) * CH) continue;
          if (hash(fa, fb, 63) > fernChance(fx, fz)) continue;
          var fh = topAt(list, fx, fz), fg = groundAt(fh);
          if (!fg) continue;
          y1 = Math.max(y1, fern(verts, fa, fb, fx, fh.y, fz, fg));
          y0 = Math.min(y0, fh.y - 0.1);
        }
    }
    if (!verts.length) return { mesh: null, blades: 0, box: null };
    var nv = verts.length, geo = new T.BufferGeometry();
    var pos = new Float32Array(3 * nv), flow = new Float32Array(2 * nv), season = new Float32Array(nv);
    var arrs = {};
    attrs.forEach(function (A) { if (A.name !== "aSeason") arrs[A.name] = new Float32Array(A.size * nv); });
    for (var v = 0; v < nv; v++) {
      var e = verts[v], over = e[8];
      pos[3 * v] = e[0]; pos[3 * v + 1] = e[1]; pos[3 * v + 2] = e[2];
      flow[2 * v] = e[3] + 2 * e[5] + e[7]; flow[2 * v + 1] = -9000 - e[4];
      season[v] = e[9] || 7; // grass: spring, summer, autumn
      for (var name in arrs) { var s = (over && over[name]) || e[6][name], size = s.length; for (var c = 0; c < size; c++) arrs[name][size * v + c] = s[c]; }
    }
    geo.setAttribute("position", new T.BufferAttribute(pos, 3));
    for (var nm in arrs) geo.setAttribute(nm, new T.BufferAttribute(arrs[nm], arrs[nm].length / nv));
    geo.setAttribute("aFlow", new T.BufferAttribute(flow, 2));
    geo.setAttribute("aSeason", new T.BufferAttribute(season, 1));
    geo.computeBoundingSphere();
    var mesh = new T.Mesh(geo, material);
    mesh.matrixAutoUpdate = false;
    mesh.renderOrder = land.mesh.renderOrder + 0.5; // after the land (see __lupusGrassMat)
    if (q !== "build") land.root.add(mesh); // erba=build: built, not drawn (a test)
    built++;
    return { mesh: mesh, blades: nv / 3, box: [i * CH, y0, j * CH, (i + 1) * CH, y1, (j + 1) * CH], level: level };
  }
  function drop(key) {
    var c = live.get(key);
    if (c && c.mesh) { land.root.remove(c.mesh); c.mesh.geometry.dispose(); }
    live.delete(key);
  }
  function boxDist(b, x, y, z) {
    var dx = Math.max(b[0] - x, 0, x - b[3]), dy = Math.max(b[1] - y, 0, y - b[4]), dz = Math.max(b[2] - z, 0, z - b[5]);
    return Math.hypot(dx, dy, dz);
  }

  function tick() {
    requestAnimationFrame(tick);
    if (!cam || !floraDone) return; // (no patch built before the wood is known: it would have no ferns)
    var R = G.radius;
    window.__lupusGrassR && (window.__lupusGrassR.value = R);
    var me = cam.matrixWorld.elements, x = me[12], y = me[13], z = me[14];
    G.eye = [x, y, z];
    var ci = Math.floor(x / CH), cj = Math.floor(z / CH), list = listFor(ci, cj);
    var under = list ? topAt(list, x, z) : null;
    var low = G.on && (!under || y - under.y < R);
    // the patches in reach, nearest first
    var want = [], span = Math.ceil(R / CH) + 1;
    if (low)
      for (var i = ci - span; i <= ci + span; i++)
        for (var j = cj - span; j <= cj + span; j++) {
          var dx = Math.max(i * CH - x, 0, x - (i + 1) * CH), dz = Math.max(j * CH - z, 0, z - (j + 1) * CH);
          if (Math.hypot(dx, dz) < R) want.push([Math.hypot(dx, dz), i, j]);
        }
    want.sort(function (a, b) { return a[0] - b[0]; });
    var made = 0;
    for (var w = 0; w < want.length && made < G.perFrame; w++) {
      var key = want[w][1] + "," + want[w][2], need = levelAt(want[w][0]), had = live.get(key);
      // new, or too thin for how near it is now, or (by two steps) thicker than it needs: built again, then swapped
      if (!had || had.level < need || had.level > need + 2) {
        var fresh = build(want[w][1], want[w][2], need, want[w][0]);
        if (had) drop(key);
        live.set(key, fresh); made++;
      }
    }
    live.forEach(function (c, key) {
      var p = key.split(","), dx = Math.max(p[0] * CH - x, 0, x - (+p[0] + 1) * CH), dz = Math.max(p[1] * CH - z, 0, z - (+p[1] + 1) * CH);
      if (Math.hypot(dx, dz) > R + 3 * CH) return drop(key);
      if (c.mesh) c.mesh.visible = low && boxDist(c.box, x, y, z) < R;
    });
  }

  (function wait() {
    land = window.__lupusLand;
    if (land && land.arrays && q === "manual") { G.start = function () { try { init(); } catch (e) { G.error = String(e && e.stack || e); } }; return; } // erba=manual: started by hand (a test)
    if (land && land.arrays && land.mesh.material.uniforms.uLand.value.image) { try { init(); } catch (e) { G.error = String(e && e.stack || e); } }
    else setTimeout(wait, 200);
  })();
})();
