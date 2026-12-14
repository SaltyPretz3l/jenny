/* Circuit Trace board generator: a seeded, routed two-layer PCB (few parts,
 * many solid nodes) on the pitch grid. Pure: no DOM, no listeners, no clock.
 * Approved mockup: D:/scratch/po-mockups/circuit-trace/routed-board.html
 * (owner, 2026-09-30). */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory(
      require('./renderer-circuit-trace-core.js'),
      require('./renderer-circuit-trace-layout.js')
    );
    return;
  }
  root.rendererCircuitTraceBoard = factory(
    root.rendererCircuitTraceCore || {},
    root.rendererCircuitTraceLayout
  );
})(typeof globalThis !== 'undefined' ? globalThis : this, function (core, layout) {
  'use strict';

  var DEFAULT_PITCH = core.DEFAULT_PITCH, MIN_PITCH = core.MIN_PITCH, MAX_PITCH = core.MAX_PITCH;
  var clamp = core.clamp, isDrilled = core.isDrilled;
  var DIRS = layout.DIRS, CLEAR = layout.CLEAR;
  var finiteOr = layout.finiteOr, recum = layout.recum, dirOf = layout.dirOf, validateBoard = layout.validateBoard;
  // Tuning (serpentine) geometry at 14 px pitch.
  var TUNE_A = 8, TUNE_W = 8, TUNE_GAP = 8, TUNE_CH = 2;
  var PAIR_S = 2.6, PAIR_PAD = 7;







  function emptyBoard(width, height, pitch) {
    return {
      w: width, h: height, pitch: pitch, s: pitch / DEFAULT_PITCH, cols: 0, rows: 0,
      nodes: [], traces: [], buses: [], nets: [], chips: [], headers: [], passives: [],
    };
  }

  /* Build a routed board covering [0..width] × [0..height].
   * opts: { width, height, pitch, density, rng } — rng is an injected
   * [0, 1) stream, so a seed always yields the same board. */
  function buildBoard(opts) {
    var o = opts || {};
    var W = Math.max(0, finiteOr(o.width, 0));
    var H = Math.max(0, finiteOr(o.height, 0));
    var P = clamp(finiteOr(o.pitch, DEFAULT_PITCH), MIN_PITCH, MAX_PITCH);
    var density = clamp(finiteOr(o.density, 1), 0.1, 3);
    var rng = typeof o.rng === 'function' ? o.rng : Math.random;
    var S = P / DEFAULT_PITCH;
    var cols = Math.floor(W / P), rows = Math.floor(H / P);
    var board = emptyBoard(W, H, P);
    board.cols = cols;
    board.rows = rows;
    // Too small for a part and its escape room (the Settings preview strip, a
    // narrow gallery tile): a compact board is just the wired node field.
    if (cols < 6 || rows < 5) { return board; }
    var compact = cols < 24 || rows < 16;

    var pairS = PAIR_S * S, pairPad = PAIR_PAD * S;
    var tuneA = TUNE_A * S, tuneW = TUNE_W * S, tuneGap = TUNE_GAP * S, tuneCh = TUNE_CH * S, clear = CLEAR * S;
    var occ = new Int8Array(cols * rows);
    var busOcc = new Int16Array(cols * rows);
    var diagUsed = new Uint8Array((2 * rows + 2) * (2 * cols + 2));
    var nodes = board.nodes, traces = board.traces, buses = board.buses, chips = board.chips;
    var headers = board.headers, passives = board.passives, nets = [], loose = [];
    // The live occupancy grids and the net list: rip-up (restore) and the inner layer swap them, so the router,
    // placement and tuning parts read them through this object (row 236 W2.3).
    var live = {
      get occ() { return occ; }, set occ(value) { occ = value; },
      get busOcc() { return busOcc; }, set busOcc(value) { busOcc = value; },
      get diagUsed() { return diagUsed; }, set diagUsed(value) { diagUsed = value; },
      get nets() { return nets; }, set nets(value) { nets = value; },
    };


    function ci(c, r) { return r * cols + c; }
    function inb(c, r) { return c >= 0 && r >= 0 && c < cols && r < rows; }
    function cx(c) { return c * P + P / 2; }
    function cy(r) { return r * P + P / 2; }
    function midKey(c, r, d) { return (2 * r + DIRS[d][1] + 1) * (2 * cols + 2) + (2 * c + DIRS[d][0] + 1); }
    function addNode(kind, c, r, extra) {
      var n = { id: nodes.length, kind: kind, c: c, r: r, x: cx(c), y: cy(r), traces: [], chip: -1, dir: -1 };
      if (extra) { for (var k in extra) { n[k] = extra[k]; } }
      nodes.push(n);
      return n.id;
    }
    function makeTrace(cells, a, b, layer, bus) {
      var pts = [{ x: cx(cells[0][0]), y: cy(cells[0][1]) }];
      for (var i = 1; i < cells.length - 1; i++) {
        var d0x = cells[i][0] - cells[i - 1][0], d0y = cells[i][1] - cells[i - 1][1];
        var d1x = cells[i + 1][0] - cells[i][0], d1y = cells[i + 1][1] - cells[i][1];
        if (d0x !== d1x || d0y !== d1y) { pts.push({ x: cx(cells[i][0]), y: cy(cells[i][1]) }); }
      }
      pts.push({ x: cx(cells[cells.length - 1][0]), y: cy(cells[cells.length - 1][1]) });
      var t = { id: traces.length, pts: pts, cum: null, len: 0, a: a, b: b, layer: layer, bus: bus, tuned: false };
      recum(t);
      traces.push(t);
      nodes[a].traces.push(t.id);
      nodes[b].traces.push(t.id);
      if (layer === 0 && bus < 0 && t.len > 2.5 * P) { nets.push(t.id); }
      return t.id;
    }
    function commit(cells, busId) {
      for (var i = 0; i < cells.length; i++) {
        var k = ci(cells[i][0], cells[i][1]);
        if (occ[k] === 0) { occ[k] = 1; }
        busOcc[k] = busId + 1;
        if (i > 0) {
          var dx = cells[i][0] - cells[i - 1][0], dy = cells[i][1] - cells[i - 1][1];
          if (dx !== 0 && dy !== 0) { diagUsed[midKey(cells[i - 1][0], cells[i - 1][1], dirOf(dx, dy))] = 1; }
        }
      }
    }
    function areaFree(c0, r0, c1, r1) {
      for (var r = r0; r <= r1; r++) {
        for (var c = c0; c <= c1; c++) {
          if (!inb(c, r) || occ[ci(c, r)] !== 0) { return false; }
        }
      }
      return true;
    }
    function freeCell(c, r) { return inb(c, r) && occ[ci(c, r)] === 0; }
    function degree(id) {
      var n = 0, list = nodes[id].traces;
      for (var i = 0; i < list.length; i++) { if (traces[list[i]].layer === 0) { n++; } }
      return n;
    }



    var routeCtx = { cols: cols, rows: rows, nodes: nodes, live: live, ci: ci, inb: inb, midKey: midKey, freeCell: freeCell, commit: commit, makeTrace: makeTrace };
    var routeNodes = layout.createRouter(routeCtx).routeNodes;
    var placement = layout.createPlacement({
      W: W, cols: cols, rows: rows, P: P, rng: rng, compact: compact, density: density, pairS: pairS, pairPad: pairPad,
      nodes: nodes, traces: traces, chips: chips, headers: headers, loose: loose, buses: buses, live: live,
      ci: ci, cx: cx, cy: cy, inb: inb, addNode: addNode, makeTrace: makeTrace, commit: commit, areaFree: areaFree,
      freeCell: freeCell, degree: degree, routeNodes: routeNodes, snapshot: snapshot, restore: restore,
    });
    var placeBga = placement.placeBga, placeSoic = placement.placeSoic, placeHeaders = placement.placeHeaders;
    var tieParts = placement.tieParts, placeDiffPair = placement.placeDiffPair, placeLoose = placement.placeLoose;
    var matchLengths = layout.createTuning({
      S: S, P: P, clear: clear, tuneA: tuneA, tuneW: tuneW, tuneGap: tuneGap, tuneCh: tuneCh,
      nodes: nodes, traces: traces, live: live, ci: ci, inb: inb,
    }).matchLengths;

    // Buses between part sides: Kruskal so every part is wired in, then one
    // extra. Pairings nest instead of crossing, and each bus is length-matched.
    function sidesList() {
      var s = [];
      chips.forEach(function (ch) {
        var dirs = ch.kind === 'bga' ? [6, 2, 4, 0] : [6, 2];
        dirs.forEach(function (d) {
          var pins = ch.pins.filter(function (p) { return nodes[p].dir === d; });
          s.push({ owner: 'c' + ch.idx, dir: d, axis: d === 0 || d === 4 ? 'r' : 'c', step: ch.kind === 'bga' ? 2 : 1, pins: pins });
        });
      });
      headers.forEach(function (hd, i) { s.push({ owner: 'h' + i, dir: hd.top ? 2 : 6, axis: 'c', step: 1, pins: hd.pins.slice() }); });
      s.forEach(function (side) {
        var n = Math.max(1, side.pins.length);
        side.mc = side.pins.reduce(function (acc, p) { return acc + nodes[p].c; }, 0) / n;
        side.mr = side.pins.reduce(function (acc, p) { return acc + nodes[p].r; }, 0) / n;
      });
      return s;
    }
    function freePins(side) {
      return side.pins.filter(function (p) { return nodes[p].traces.length === 0 || (nodes[p].kind === 'ball' && degree(p) === 0); })
        .sort(function (x, y) { return nodes[x][side.axis] - nodes[y][side.axis]; });
    }
    function pickBlock(side, k, toward) {
      var list = freePins(side);
      if (list.length < k) { return null; }
      var best = -1, bd = Infinity;
      for (var i = 0; i + k <= list.length; i++) {
        var lo = nodes[list[i]][side.axis], hi = nodes[list[i + k - 1]][side.axis];
        if (hi - lo !== (k - 1) * side.step) { continue; }
        var d = Math.abs((lo + hi) / 2 - toward);
        if (d < bd) { bd = d; best = i; }
      }
      return best < 0 ? null : list.slice(best, best + k);
    }
    // Rip-up: a bus lands whole or not at all.
    function snapshot() {
      return { occ: occ.slice(), busOcc: busOcc.slice(), diag: diagUsed.slice(), nT: traces.length, nN: nets.length };
    }
    function restore(sn) {
      occ = sn.occ; busOcc = sn.busOcc; diagUsed = sn.diag; nets.length = sn.nN;
      while (traces.length > sn.nT) {
        var t = traces.pop();
        [t.a, t.b].forEach(function (id) { var l = nodes[id].traces; l.splice(l.indexOf(t.id), 1); });
      }
    }
    function faces(A, B) { return DIRS[A.dir][0] * (B.mc - A.mc) + DIRS[A.dir][1] * (B.mr - A.mr) > 2; }
    function routeBuses() {
      // The pairing cap grows with the board so a large scene still wires its parts.
      var sides = sidesList(), cands = [], parent = {}, cap = Math.max(58, 0.48 * (cols + rows));
      function find(o) { while (parent[o] !== o) { o = parent[o]; } return o; }
      sides.forEach(function (A) { parent[A.owner] = A.owner; });
      sides.forEach(function (A, ia) {
        sides.forEach(function (B, ib) {
          if (ib <= ia || B.owner === A.owner || !A.pins.length || !B.pins.length) { return; }
          var score = Math.abs(A.mc - B.mc) + Math.abs(A.mr - B.mr) + (faces(A, B) ? 0 : 14) + (faces(B, A) ? 0 : 14);
          if (score > cap) { return; }
          cands.push({ A: A, B: B, score: score });
        });
      });
      cands.sort(function (x, y) { return x.score - y.score; });
      function tryBus(cd) {
        // A 4×4 BGA side has only two straight pins: narrow the bus to what both sides offer.
        var k = 3 + Math.floor(rng() * 2), minK = W > 900 ? 3 : 2, pa = null, pb = null;
        for (; k >= minK && !(pa && pb); k--) {
          pa = pickBlock(cd.A, k, cd.A.axis === 'c' ? cd.B.mc : cd.B.mr);
          pb = pickBlock(cd.B, k, cd.B.axis === 'c' ? cd.A.mc : cd.A.mr);
        }
        k++;
        if (!pa || !pb) { return false; }
        function lead(id) { var n = nodes[id]; return { x: n.c + 2 * DIRS[n.dir][0], y: n.r + 2 * DIRS[n.dir][1] }; }
        function cost(rev) {
          var s = 0;
          for (var i = 0; i < k; i++) { var p = lead(pa[i]), q = lead(pb[rev ? k - 1 - i : i]); s += Math.hypot(p.x - q.x, p.y - q.y); }
          return s;
        }
        var rev = cost(true) < cost(false), pairs = [];
        for (var i = 0; i < k; i++) {
          var p = lead(pa[i]), q = lead(pb[rev ? k - 1 - i : i]);
          pairs.push({ a: pa[i], b: pb[rev ? k - 1 - i : i], d: Math.hypot(p.x - q.x, p.y - q.y) });
        }
        pairs.sort(function (x, y) { return x.d - y.d; });
        var busId = buses.length, bus = { id: busId, traces: [], pair: false, spread: 0 }, snap = snapshot();
        pairs.forEach(function (pr) {
          var tr = routeNodes(pr.a, pr.b, busId, 1.8, 6);
          if (tr >= 0) { bus.traces.push(tr); }
        });
        var lens = bus.traces.map(function (id) { return traces[id].len; });
        if (bus.traces.length === k && Math.max.apply(null, lens) < 1.3 * Math.min.apply(null, lens)) {
          buses.push(bus);
          matchLengths(bus);
          return true;
        }
        restore(snap);
        return false;
      }
      cands.forEach(function (cd) {
        if (find(cd.A.owner) === find(cd.B.owner)) { return; }
        if (tryBus(cd)) { parent[find(cd.A.owner)] = find(cd.B.owner); }
      });
      var extra = 1;
      cands.forEach(function (cd) { if (extra > 0 && cd.score < cap * 45 / 58 && tryBus(cd)) { extra--; } });
    }
    // BGA outer ring: route to the nearest free node ahead of the ball,
    // otherwise a classic fanout (straight, then 45° away from the side's centre) to a via.
    function escapeBga() {
      chips.forEach(function (ch) {
        if (ch.kind !== 'bga') { return; }
        var ctr = { c: ch.c0 + ch.n - 1, r: ch.r0 + ch.n - 1 };
        ch.pins.forEach(function (p) {
          var b = nodes[p];
          if (b.dir < 0 || degree(p) > 0) { return; }
          var best = -1, bd = 14 * 14;
          loose.forEach(function (q) {
            var n = nodes[q];
            if (n.kind === 'gone' || degree(q) > 1) { return; }
            var dx = n.c - b.c, dy = n.r - b.r, d2 = dx * dx + dy * dy;
            if (DIRS[b.dir][0] * dx + DIRS[b.dir][1] * dy > 3 && d2 < bd) { bd = d2; best = q; }
          });
          if (best >= 0 && rng() < 0.7 && routeNodes(p, best, -1, 1.45, 3) >= 0) { return; }
          if (rng() < 0.25) { return; }
          var d = b.dir, off = (b.dir & 1) ? 0 : (d === 0 || d === 4 ? b.r - ctr.r : b.c - ctr.c), seq = [d, d];
          if (off !== 0) {
            var turn = [(d + 1) % 8, (d + 7) % 8].filter(function (m) {
              return Math.sign(d === 0 || d === 4 ? DIRS[m][1] : DIRS[m][0]) === Math.sign(off);
            })[0];
            seq.push(turn, turn);
          } else {
            seq.push(d);
          }
          fanTo(p, seq, 'via');
        });
      });
    }
    function fanTo(p, seq, kind) {
      var n = nodes[p], cells = [[n.c, n.r]], c = n.c, r = n.r;
      for (var i = 0; i < seq.length; i++) {
        var m = seq[i], nc = c + DIRS[m][0], nr = r + DIRS[m][1];
        if (!freeCell(nc, nr) || ((m & 1) && diagUsed[midKey(c, r, m)])) { return false; }
        cells.push([nc, nr]);
        c = nc; r = nr;
      }
      for (var q = 0; q < 8; q++) {
        var qc = c + DIRS[q][0], qr = r + DIRS[q][1];
        if (inb(qc, qr) && occ[ci(qc, qr)] === -2 && !(qc === n.c && qr === n.r)) { return false; }
      }
      var end = addNode(kind, c, r);
      commit(cells, -1);
      occ[ci(c, r)] = -2;
      makeTrace(cells, p, end, 0, -1);
      return true;
    }
    // The node field is wired as a minimum spanning tree over free pads and
    // vias (short edges only), plus a few extra short links for junctions.
    function wireField() {
      var edges = [], parent = {}, field = loose.filter(function (id) { return nodes[id].kind !== 'gone'; });
      field.forEach(function (a, i) {
        parent[a] = a;
        field.forEach(function (b, j) {
          if (j <= i) { return; }
          var A = nodes[a], B = nodes[b], d = Math.hypot(A.c - B.c, A.r - B.r);
          if (d <= 12.5) { edges.push({ a: a, b: b, d: d }); }
        });
      });
      function find(o) { while (parent[o] !== o) { o = parent[o]; } return o; }
      edges.sort(function (x, y) { return x.d - y.d; });
      var spare = [];
      edges.forEach(function (e) {
        if (degree(e.a) >= 3 || degree(e.b) >= 3) { return; }
        if (find(e.a) === find(e.b)) { spare.push(e); return; }
        if (routeNodes(e.a, e.b, -1) >= 0) { parent[find(e.a)] = find(e.b); }
      });
      spare.forEach(function (e) {
        if (e.d <= 7 && rng() < 0.12 && degree(e.a) < 3 && degree(e.b) < 3) { routeNodes(e.a, e.b, -1); }
      });
    }
    // SOIC spare pins: nested fanout, at most two small passives on the way.
    function fanSoic() {
      chips.forEach(function (ch) {
        if (ch.kind !== 'soic') { return; }
        ch.pins.forEach(function (p) {
          var n = nodes[p];
          if (n.traces.length) { return; }
          var right = n.c >= ch.c0 + 3, d = n.dir;
          var dd = d === 6 ? (right ? 7 : 5) : (right ? 1 : 3), off = right ? n.c - (ch.c0 + 3) : (ch.c0 + 2) - n.c;
          var seq = [d];
          for (var i = 0; i < 1 + (1 - off); i++) { seq.push(d); }
          seq.push(dd, dd, d);
          if (passives.length < 2 && rng() < 0.4 && passiveAfter(p, seq)) { return; }
          fanTo(p, seq, rng() < 0.6 ? 'via' : 'pad');
        });
      });
    }
    function passiveAfter(p, seq) {
      var n = nodes[p], cells = [[n.c, n.r]], c = n.c, r = n.r, d = seq[seq.length - 1];
      for (var i = 0; i < seq.length; i++) {
        var m = seq[i], nc = c + DIRS[m][0], nr = r + DIRS[m][1];
        if (!freeCell(nc, nr) || ((m & 1) && diagUsed[midKey(c, r, m)])) { return false; }
        cells.push([nc, nr]);
        c = nc; r = nr;
      }
      var rest = [[c + DIRS[d][0], r + DIRS[d][1]], [c + 2 * DIRS[d][0], r + 2 * DIRS[d][1]],
        [c + 3 * DIRS[d][0], r + 3 * DIRS[d][1]], [c + 4 * DIRS[d][0], r + 4 * DIRS[d][1]]];
      for (i = 0; i < rest.length; i++) { if (!freeCell(rest[i][0], rest[i][1])) { return false; } }
      commit(cells, -1);
      var pad1 = addNode('smd', c, r, { dir: d }), pad2 = addNode('smd', rest[1][0], rest[1][1], { dir: d });
      makeTrace(cells, p, pad1, 0, -1);
      var body = [[c, r], rest[0], rest[1]];
      commit(body, -1);
      makeTrace(body, pad1, pad2, 2, -1);
      passives.push({ a: pad1, b: pad2 });
      var via = addNode('via', rest[3][0], rest[3][1]), tail = rest.slice(1);
      commit(tail, -1);
      makeTrace(tail, pad2, via, 0, -1);
      occ[ci(c, r)] = -2;
      occ[ci(rest[1][0], rest[1][1])] = -2;
      occ[ci(rest[3][0], rest[3][1])] = -2;
      return true;
    }
    // Ground stitching along the top and bottom edges.
    function stitch() {
      [1, rows - 2].forEach(function (r) {
        for (var c = 2; c < cols - 2; c += 3) {
          if (areaFree(c - 1, r - 1, c + 1, r + 1)) { addNode('stitch', c, r); occ[ci(c, r)] = -2; }
        }
      });
    }
    // The inner layer has its own occupancy and diagonal bookkeeping. Only
    // drilled holes block it. Vias are joined via to via where a short route
    // exists; a via with no partner gets a short inner escape.
    function innerLayer() {
      var top = { occ: occ, diag: diagUsed, bus: busOcc };
      occ = new Int8Array(cols * rows);
      diagUsed = new Uint8Array(top.diag.length);
      busOcc = new Int16Array(cols * rows);
      nodes.forEach(function (n) { if (isDrilled(n)) { occ[ci(n.c, n.r)] = -2; } });
      var vias = nodes.filter(function (n) { return n.kind === 'via'; }), pairs = [];
      vias.forEach(function (a, i) {
        vias.forEach(function (b, j) {
          if (j <= i) { return; }
          // two dogbones never join each other (that would short two balls)
          if (a.dogbone !== undefined && b.dogbone !== undefined) { return; }
          var d = Math.hypot(a.c - b.c, a.r - b.r);
          if (d >= 4 && d <= 16) { pairs.push({ a: a.id, b: b.id, d: d }); }
        });
      });
      pairs.sort(function (x, y) { return x.d - y.d; });
      function innerDeg(id) {
        var k = 0;
        nodes[id].traces.forEach(function (t) { if (traces[t].layer === 1) { k++; } });
        return k;
      }
      pairs.forEach(function (pr) {
        if (innerDeg(pr.a) || innerDeg(pr.b)) { return; }
        routeNodes(pr.a, pr.b, -1, 1.5, 3, 1);
      });
      function escape(v) {
        for (var attempt = 0; attempt < 8; attempt++) {
          var d = (attempt + Math.floor(rng() * 8)) % 8, cells = [[v.c, v.r]], c = v.c, r = v.r;
          var len = 3 + Math.floor(rng() * 4), turn = rng() < 0.5 ? 1 : 7;
          for (var k = 0; k < len + 3; k++) {
            var m = k < len ? d : (d + turn) % 8, nc = c + DIRS[m][0], nr = r + DIRS[m][1];
            if (!inb(nc, nr) || occ[ci(nc, nr)] !== 0 || ((m & 1) && diagUsed[midKey(c, r, m)])) { break; }
            cells.push([nc, nr]);
            c = nc; r = nr;
          }
          if (cells.length < 4) { continue; }
          var end = addNode('inner', c, r);
          commit(cells, -1);
          occ[ci(c, r)] = -2;
          makeTrace(cells, v.id, end, 1, -1);
          return;
        }
      }
      vias.forEach(function (v) { if (!innerDeg(v.id)) { escape(v); } });
      occ = top.occ; diagUsed = top.diag; busOcc = top.bus;
    }

    var side = rng() < 0.5 ? -1 : 1;
    if (!compact) {
      placeBga(side);
      if (W > 900) { placeSoic(-side); }
      placeHeaders(side);
    }
    placeLoose();
    routeBuses();
    tieParts();
    placeDiffPair(-side);
    escapeBga();
    fanSoic();
    wireField();
    loose.forEach(function (id) {
      var n = nodes[id];
      if (n.kind !== 'gone' && !n.traces.length) { n.kind = 'gone'; occ[ci(n.c, n.r)] = 0; }
    });
    if (!compact) { stitch(); }
    innerLayer();
    board.nets = nets;
    return board;
  }

  /* Final copper check (tests only): no two unrelated top traces closer than
   * the clearance, no trace grazing a node it does not connect to, no inner
   * crossings. Returns a list of human-readable violations. */

  return {
    CLEAR: CLEAR,
    buildBoard: buildBoard,
    validateBoard: validateBoard,
  };
});
