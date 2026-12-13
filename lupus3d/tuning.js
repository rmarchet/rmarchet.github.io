// Applica le regolazioni del villaggio (2026-12-10; i valori dal 2026-12-12 sono in config/, compilati da
// `npm run world` in site/config.js, che index.html carica subito prima di questo file).
//
// Legge window.__lupusTuning ogni mezzo secondo e, se è cambiato, lo copia nelle variabili window.__lupus* lette dal
// World bundle (ombre, stile), da site/grass.js (erba), da index.html (fotogrammi) e in window.__lupusSky (meteo, letto
// dal modulo 812). Così un valore cambiato dalla console (__lupusTuning.ombre.accorcia = 1.6) vale subito.
// Una di quelle variabili cambiata a mano dalla console resta com'è finché non si cambia qualcosa in __lupusTuning.
// suoni e primaPersona li legge site/fps.js da sé; esplora index.html. Cosa vuol dire ogni valore: config/*.mjs.
// I parametri dell'URL vincono: ?dpr=N, ?fps=full, ?stile=0|1, ?weather=0|1.
(function () {
  var q = new URLSearchParams(location.search);
  var last = "", seen = {};
  function set(o, k, v) { if (o && v !== undefined) o[k] = v; }
  function apply(force) {
    var T = window.__lupusTuning || {};
    var snap = JSON.stringify(T);
    var W = window, look = W.__lupusStyleLook, grass = W.__lupusGrass, strokes = W.__lupusStrokes, cap = W.__lupusFrameCap;
    // the objects the game makes later (the painted look's uniforms, the grass): applied once as they appear
    var now = { look: !!look, grass: !!grass, strokes: !!strokes, cap: !!cap };
    var appeared = Object.keys(now).some(function (k) { return now[k] && !seen[k]; });
    seen = now;
    if (!force && snap === last && !appeared) return;
    last = snap;
    var O = T.ombre || {}, S = T.stile || {}, E = T.erba || {}, F = T.fotogrammi || {};
    W.__lupusShadow = W.__lupusShadow || {};
    set(W.__lupusShadow, "cast", O.proiettate); set(W.__lupusShadow, "contact", O.contatto); set(W.__lupusShadow, "ssao", O.ssao);
    if (O.accorcia !== undefined) W.__lupusShadowLift = O.accorcia;
    if (O.mappeSole !== undefined) W.__lupusSunMap = O.mappeSole;
    if (S.bassaRisoluzione !== undefined) W.__lupusStyleLow = S.bassaRisoluzione;
    // the painted look: the URL's ?stile= (or ?style=) wins; read by the World bundle (865 smoother) through __lupusStyle
    var su = q.has("stile") ? q.get("stile") : q.has("style") ? q.get("style") : null;
    if (su !== null) { if (force) W.__lupusStyle = su !== "0"; } else if (S.attivo !== undefined) W.__lupusStyle = !!S.attivo;
    if (strokes) set(strokes, "value", S.pennellate);
    if (look) {
      var u = function (n, v) { if (look[n] && v !== undefined) look[n].value = v; };
      u("uSat", S.saturazione); u("uContrast", S.contrasto); u("uCanvas", S.tela); u("uAniso", S.allungamento);
      u("uFarKeep", S.lontano); u("uGlint", S.riflessi);
      if (look.uReach) look.uReach.value.set(S.pieno !== undefined ? S.pieno : look.uReach.value.x, S.svanito !== undefined ? S.svanito : look.uReach.value.y);
      if (look.uBoost) look.uBoost.value.set(S.piante !== undefined ? S.piante : look.uBoost.value.x, S.edifici !== undefined ? S.edifici : look.uBoost.value.y);
    }
    if (grass) {
      set(grass, "radius", E.raggio); set(grass, "density", E.densita); set(grass, "height", E.altezza); set(grass, "width", E.larghezza);
      set(grass, "blades", E.fili); set(grass, "bare", E.radure); set(grass, "still", E.ferme); set(grass, "bend", E.piega);
      if (grass && E.bordi) { set(grass.edge, "reach", E.bordi.fin); set(grass.edge, "chance", E.bordi.quota); set(grass.edge, "height", E.bordi.altezza); }
      if (grass && E.sassolini) { set(grass.pebbles, "chance", E.sassolini.quota); set(grass.pebbles, "size", E.sassolini.misura); }
      if (grass && E.cimitero) { set(grass.cemetery, "height", E.cimitero.altezza); set(grass.cemetery, "bend", E.cimitero.piega); set(grass.cemetery, "grave", E.cimitero.tombe); }
    }
    if (cap) {
      if (!/[?&]fps=full(&|$)/.test(location.search)) set(cap, "idleFps", F.fermo);
      set(cap, "holdMs", F.dopoInput); set(cap, "blurFps", F.sfondo);
    }
    if (!q.has("dpr") && F.maxDpr !== undefined) W.__lupusMaxDpr = F.maxDpr;
    // the weather (snow, rain, petals): the "weather" layer hidden in window.__lupusSky, which module 812 reads
    // without debug; ?weather=0|1 wins
    var M = T.meteo || {}, wq = q.get("weather");
    var wOn = wq === "0" || wq === "1" ? wq === "1" : M.attivo !== false;
    var sky = W.__lupusSky || {}, hid = (sky.hidden || []).filter(function (h) { return h !== "weather"; });
    if (!wOn) hid.push("weather");
    if (!W.__lupusSky || (sky.hidden || []).join() !== hid.join()) {
      W.__lupusSky = Object.assign({}, sky, { hidden: hid });
      try { if (W.__r) W.__r(812).setSkyDebug({}); } catch (e) { /* the game not up yet: it reads __lupusSky when it starts */ }
    }
  }
  window.__lupusApplyTuning = function () { apply(true); };
  apply(true);
  setInterval(apply, 500);
})();
