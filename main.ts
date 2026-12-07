// Rubik's Cube solver for make.fun "Build the best Rubik's Cube solver".
// Kociemba two-phase algorithm, implemented from scratch (cubie model derived
// from a geometric facelet model). Plain JavaScript in a .ts file (erasable
// syntax only), Node built-ins only, no installation step.
//
// v2 (optimization round): the two-phase search runs in six views of the
// cube -- the three choices of U/D axis pair (identity, rotX, rotZ whole-cube
// rotations), each on the state and on its inverse -- and keeps the shortest
// solution found. Phase 1 tracks the cubie state in preallocated per-depth
// arrays (no allocation in the search loop), and a third phase-1 pruning
// table (twist x flip) joins slice x twist and slice x flip.
//
// Runtime contract (competition rules):
//   node /bot/main.ts   (Node 22), reads /input/<id>/cube.txt for every
//   instance directory, writes /output/<id>/solution.txt with a whitespace
//   separated move string in the half-turn metric.
//   Deterministic: the search is budgeted by node counts, never by the clock;
//   the program reads no wall clock and no environment for variation.
//   All lookup tables are generated at start-up (repository stays tiny).
//
// Local run on the practice set:
//   MAKEFUN_INPUT_DIR=practice/input MAKEFUN_OUTPUT_DIR=out node main.ts

import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

// ---------------------------------------------------------------------------
// 1. Facelet model, derived geometrically.
//
// Facelet index = face * 9 + (n - 1), faces in Kociemba's order U, R, F, D,
// L, B. Every facelet gets the 3D position of its cubie (x: R+, y: U+,
// z: F+) and its outward normal. A clockwise quarter turn (seen looking at
// the face) is a -90 degree rotation of that layer about the face axis.
// ---------------------------------------------------------------------------

const FACE_NAMES = 'URFDLB';

function buildFaceletGeometry() {
  // returns array of 54 {pos:[x,y,z], nrm:[x,y,z]}
  const out = [];
  for (let face = 0; face < 6; face++) {
    for (let n = 0; n < 9; n++) {
      const r = (n / 3) | 0, c = n % 3;
      let pos, nrm;
      switch (face) {
        case 0: pos = [c - 1, 1, r - 1]; nrm = [0, 1, 0]; break;   // U: F at bottom
        case 1: pos = [1, 1 - r, 1 - c]; nrm = [1, 0, 0]; break;   // R
        case 2: pos = [c - 1, 1 - r, 1]; nrm = [0, 0, 1]; break;   // F
        case 3: pos = [c - 1, -1, 1 - r]; nrm = [0, -1, 0]; break; // D: F at top
        case 4: pos = [-1, 1 - r, c - 1]; nrm = [-1, 0, 0]; break; // L
        default: pos = [1 - c, 1 - r, -1]; nrm = [0, 0, -1]; break; // B
      }
      out.push({ pos, nrm });
    }
  }
  return out;
}

const FACELETS = buildFaceletGeometry();
const FACELET_KEY = new Map();
FACELETS.forEach((f, i) => FACELET_KEY.set(f.pos.join(',') + '|' + f.nrm.join(','), i));

// Clockwise quarter-turn rotations per face (applied to pos and nrm alike).
const ROT = [
  (v) => [-v[2], v[1], v[0]],  // U (layer y=+1)
  (v) => [v[0], v[2], -v[1]],  // R (layer x=+1)
  (v) => [v[1], -v[0], v[2]],  // F (layer z=+1)
  (v) => [v[2], v[1], -v[0]],  // D (layer y=-1)
  (v) => [v[0], -v[2], v[1]],  // L (layer x=-1)
  (v) => [-v[1], v[0], v[2]],  // B (layer z=-1)
];
const LAYER = [ // [axis index, layer value] per face
  [1, 1], [0, 1], [2, 1], [1, -1], [0, -1], [2, -1],
];

// FACELET_PERM[face][i] = index the sticker at i moves to, for a clockwise
// quarter turn of that face.
const FACELET_PERM = [];
for (let face = 0; face < 6; face++) {
  const [axis, val] = LAYER[face];
  const perm = new Int8Array(54);
  for (let i = 0; i < 54; i++) {
    const f = FACELETS[i];
    if (f.pos[axis] !== val) { perm[i] = i; continue; }
    const p = ROT[face](f.pos), n = ROT[face](f.nrm);
    perm[i] = FACELET_KEY.get(p.join(',') + '|' + n.join(','));
  }
  FACELET_PERM.push(perm);
}

// Move ids: id = face * 3 + (power - 1); power 1 = CW, 2 = half, 3 = CCW.
const MOVE_FACE = [], MOVE_POWER = [];
for (let id = 0; id < 18; id++) { MOVE_FACE.push((id / 3) | 0); MOVE_POWER.push(id % 3 + 1); }
const MOVE_TOKEN = [];
for (let id = 0; id < 18; id++) {
  MOVE_TOKEN.push(FACE_NAMES[MOVE_FACE[id]] + (MOVE_POWER[id] === 2 ? '2' : MOVE_POWER[id] === 3 ? "'" : ''));
}
const TOKEN_TO_ID = new Map(MOVE_TOKEN.map((t, i) => [t, i]));

export function applyMoveToFacelets(state, moveId) {
  // state: array of 54 chars (or string); returns new array of chars.
  const perm = FACELET_PERM[MOVE_FACE[moveId]];
  let cur = typeof state === 'string' ? state.split('') : state.slice();
  for (let rep = 0; rep < MOVE_POWER[moveId]; rep++) {
    const next = new Array(54);
    for (let i = 0; i < 54; i++) next[perm[i]] = cur[i];
    cur = next;
  }
  return cur;
}

export function applyMovesToFacelets(state, moveIds) {
  let cur = typeof state === 'string' ? state.split('') : state.slice();
  for (const m of moveIds) cur = applyMoveToFacelets(cur, m);
  return cur;
}

export const SOLVED_FACELETS = 'UUUUUUUUURRRRRRRRRFFFFFFFFFDDDDDDDDDLLLLLLLLLBBBBBBBBB';

// Whole-cube rotations, for the multi-axis views. ROTX turns the cube about
// the R/L axis (the F/B pair becomes the U/D pair); ROTZ about the F/B axis
// (the R/L pair becomes the U/D pair). A view's facelet string is the input
// with every sticker carried by the rotation; a move made in the view maps
// back to the original cube through the inverse rotation of its face normal.
const ROTX_FN = (v) => [v[0], -v[2], v[1]];
const ROTX_INV_FN = (v) => [v[0], v[2], -v[1]];
const ROTZ_FN = (v) => [-v[1], v[0], v[2]];
const ROTZ_INV_FN = (v) => [v[1], -v[0], v[2]];
const FACE_NORMALS = [[0, 1, 0], [1, 0, 0], [0, 0, 1], [0, -1, 0], [-1, 0, 0], [0, 0, -1]];

function rotationFaceletPerm(rotFn) {
  const perm = new Int8Array(54);
  for (let i = 0; i < 54; i++) {
    const f = FACELETS[i];
    const p = rotFn(f.pos), n = rotFn(f.nrm);
    perm[i] = FACELET_KEY.get(p.join(',') + '|' + n.join(','));
  }
  return perm;
}
function applyFaceletPerm(state, perm) {
  const cur = typeof state === 'string' ? state.split('') : state;
  const next = new Array(54);
  for (let i = 0; i < 54; i++) next[perm[i]] = cur[i];
  return next.join('');
}
// A rotated view of a cube: carry every sticker by the rotation AND rename
// each sticker's colour letter by the same rotation (the face its home
// normal rotates to). The renaming puts the centres back in standard
// places, so the view is an ordinary cube state in the fixed frame; solving
// it and mapping the moves back through the inverse rotation solves the
// original. (Without the renaming the parsed state is expressed against
// permuted centres and the mapped-back moves do not solve the original.)
function rotationRenameMap(rotFn) {
  const map = {};
  for (let f = 0; f < 6; f++) {
    const n = rotFn(FACE_NORMALS[f]);
    const g = FACE_NORMALS.findIndex((v) => v[0] === n[0] && v[1] === n[1] && v[2] === n[2]);
    map[FACE_NAMES[f]] = FACE_NAMES[g];
  }
  return map;
}
function applyRotationView(state, perm, rename) {
  const cur = typeof state === 'string' ? state.split('') : state;
  const next = new Array(54);
  for (let i = 0; i < 54; i++) next[perm[i]] = rename[cur[i]];
  return next.join('');
}
const ROTX_RENAME = rotationRenameMap(ROTX_FN);
const ROTZ_RENAME = rotationRenameMap(ROTZ_FN);
function rotationMoveBackMap(rotInvFn) {
  // map[move in view] = the same physical turn expressed on the original cube
  const map = new Array(18);
  for (let f = 0; f < 6; f++) {
    const n = rotInvFn(FACE_NORMALS[f]);
    const g = FACE_NORMALS.findIndex((v) => v[0] === n[0] && v[1] === n[1] && v[2] === n[2]);
    for (let p = 0; p < 3; p++) map[f * 3 + p] = g * 3 + p;
  }
  return map;
}
const ROTX_PERM = rotationFaceletPerm(ROTX_FN);
const ROTZ_PERM = rotationFaceletPerm(ROTZ_FN);
const ROTX_BACK = rotationMoveBackMap(ROTX_INV_FN);
const ROTZ_BACK = rotationMoveBackMap(ROTZ_INV_FN);

// ---------------------------------------------------------------------------
// 2. Cubie model. Corners URF, UFL, ULB, UBR, DFR, DLF, DBL, DRB; edges UR,
// UF, UL, UB, DR, DF, DL, DB, FR, FL, BL, BR (Kociemba's numbering).
// CORNER_FACELETS[i] = facelet indices of corner position i, slot 0 first
// (the U/D-face slot); EDGE_FACELETS likewise (slot 0 = U/D face for the
// eight U/D edges, F/B face for the four slice edges).
// ---------------------------------------------------------------------------

const CORNER_FACELETS = [
  [8, 9, 20], [6, 18, 38], [0, 36, 47], [2, 45, 11],
  [29, 26, 15], [27, 44, 24], [33, 53, 42], [35, 17, 51],
];
const EDGE_FACELETS = [
  [5, 10], [7, 19], [3, 37], [1, 46], [32, 16], [28, 25],
  [30, 43], [34, 52], [23, 12], [21, 41], [50, 39], [48, 14],
];

// Home colours of each cubie, from the solved cube's slot faces.
function slotFace(idx) { return FACE_NAMES[(idx / 9) | 0]; }
const CORNER_BY_COLOURS = new Map();
CORNER_FACELETS.forEach((slots, j) => {
  CORNER_BY_COLOURS.set(slots.map(slotFace).sort().join(''), j);
});
const EDGE_BY_COLOURS = new Map();
EDGE_FACELETS.forEach((slots, j) => {
  EDGE_BY_COLOURS.set(slots.map(slotFace).sort().join(''), j);
});

// Parse a 54-letter facelet string into {cp, co, ep, eo}.
export function parseFacelets(str) {
  const s = str.trim();
  if (s.length !== 54) throw new Error('facelet string must have 54 letters');
  const cp = new Array(8), co = new Array(8), ep = new Array(12), eo = new Array(12);
  for (let i = 0; i < 8; i++) {
    const slots = CORNER_FACELETS[i];
    const letters = slots.map((ix) => s[ix]);
    const j = CORNER_BY_COLOURS.get(letters.slice().sort().join(''));
    if (j === undefined) throw new Error('bad corner at position ' + i);
    cp[i] = j;
    co[i] = letters.findIndex((ch) => ch === 'U' || ch === 'D');
  }
  for (let i = 0; i < 12; i++) {
    const slots = EDGE_FACELETS[i];
    const letters = slots.map((ix) => s[ix]);
    const j = EDGE_BY_COLOURS.get(letters.slice().sort().join(''));
    if (j === undefined) throw new Error('bad edge at position ' + i);
    ep[i] = j;
    // Orientation 0 when the cubie's primary colour sits on slot 0. The
    // primary face of cubie j is the face of its home slot 0.
    const primary = slotFace(EDGE_FACELETS[j][0]);
    eo[i] = letters[0] === primary ? 0 : 1;
  }
  return { cp, co, ep, eo };
}

// Build the facelet string of a cubie state (inverse of parseFacelets).
export function buildFacelets(state) {
  const out = new Array(54);
  for (let face = 0; face < 6; face++) out[face * 9 + 4] = FACE_NAMES[face];
  for (let i = 0; i < 8; i++) {
    const j = state.cp[i], o = state.co[i], slots = CORNER_FACELETS[i];
    for (let sIdx = 0; sIdx < 3; sIdx++) {
      const homeSlot = (sIdx - o + 3) % 3;
      out[slots[sIdx]] = slotFace(CORNER_FACELETS[j][homeSlot]);
    }
  }
  for (let i = 0; i < 12; i++) {
    const j = state.ep[i], o = state.eo[i], slots = EDGE_FACELETS[i];
    for (let sIdx = 0; sIdx < 2; sIdx++) {
      const homeSlot = (sIdx - o + 2) % 2;
      out[slots[sIdx]] = slotFace(EDGE_FACELETS[j][homeSlot]);
    }
  }
  return out.join('');
}

// Cubie move tables for the six clockwise quarter turns, derived from the
// facelet model: label every sticker with (cubie, home slot), turn the
// solved cube, read the result back.
const CUBIE_MOVE = [];
{
  // label encoding: corners id*3+slot (0..23), edges 24+id*2+slot, centres 48+face
  const labels = new Array(54);
  CORNER_FACELETS.forEach((slots, j) => slots.forEach((ix, sIdx) => { labels[ix] = j * 3 + sIdx; }));
  EDGE_FACELETS.forEach((slots, j) => slots.forEach((ix, sIdx) => { labels[ix] = 24 + j * 2 + sIdx; }));
  for (let face = 0; face < 6; face++) labels[face * 9 + 4] = 48 + face;
  for (let face = 0; face < 6; face++) {
    const perm = FACELET_PERM[face];
    const moved = new Array(54);
    for (let i = 0; i < 54; i++) moved[perm[i]] = labels[i];
    const cp = new Array(8), co = new Array(8), ep = new Array(12), eo = new Array(12);
    for (let i = 0; i < 8; i++) {
      const slots = CORNER_FACELETS[i];
      const lab = slots.map((ix) => moved[ix]);
      const j = (lab[0] / 3) | 0;
      cp[i] = j;
      co[i] = lab.findIndex((v) => v === j * 3); // slot holding the primary sticker
    }
    for (let i = 0; i < 12; i++) {
      const slots = EDGE_FACELETS[i];
      const lab = slots.map((ix) => moved[ix]);
      const j = ((lab[0] - 24) / 2) | 0;
      ep[i] = j;
      eo[i] = lab[0] === 24 + j * 2 ? 0 : 1;
    }
    CUBIE_MOVE.push({ cp, co, ep, eo });
  }
}

// All 18 moves as cubie moves (quarter turn applied 1..3 times).
function multiplyCubie(a, b) {
  // state after applying a, then b
  const cp = new Array(8), co = new Array(8), ep = new Array(12), eo = new Array(12);
  for (let i = 0; i < 8; i++) {
    cp[i] = a.cp[b.cp[i]];
    co[i] = (a.co[b.cp[i]] + b.co[i]) % 3;
  }
  for (let i = 0; i < 12; i++) {
    ep[i] = a.ep[b.ep[i]];
    eo[i] = (a.eo[b.ep[i]] + b.eo[i]) % 2;
  }
  return { cp, co, ep, eo };
}
const IDENTITY_CUBIE = {
  cp: [0, 1, 2, 3, 4, 5, 6, 7], co: [0, 0, 0, 0, 0, 0, 0, 0],
  ep: [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11], eo: [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0],
};
const MOVE_CUBIE = [];
for (let face = 0; face < 6; face++) {
  let cur = IDENTITY_CUBIE;
  for (let p = 0; p < 3; p++) {
    cur = multiplyCubie(cur, CUBIE_MOVE[face]);
    MOVE_CUBIE.push(cur);
  }
}
// Inverse move id (same face, power 4 - power).
function inverseMove(id) {
  const face = MOVE_FACE[id], power = MOVE_POWER[id];
  return face * 3 + (3 - power);
}
// The inverse cubie state: multiplyCubie(state, inverseState(state)) is the
// identity (derived from multiplyCubie's definition; covered by tests).
export function inverseState(st) {
  const cp = new Array(8), co = new Array(8), ep = new Array(12), eo = new Array(12);
  const cpInv = new Array(8), epInv = new Array(12);
  for (let i = 0; i < 8; i++) cpInv[st.cp[i]] = i;
  for (let i = 0; i < 12; i++) epInv[st.ep[i]] = i;
  for (let i = 0; i < 8; i++) { cp[i] = cpInv[i]; co[i] = (3 - st.co[cpInv[i]]) % 3; }
  for (let i = 0; i < 12; i++) { ep[i] = epInv[i]; eo[i] = st.eo[epInv[i]]; }
  return { cp, co, ep, eo };
}

// ---------------------------------------------------------------------------
// 3. Coordinates and their move tables.
// ---------------------------------------------------------------------------

const CHOOSE = [];
for (let n = 0; n <= 12; n++) {
  CHOOSE.push([]);
  for (let k = 0; k <= 12; k++) {
    CHOOSE[n][k] = (k < 0 || k > n) ? 0 : (k === 0 || k === n) ? 1 : CHOOSE[n - 1][k - 1] + CHOOSE[n - 1][k];
  }
}

function twistCoord(co) {
  let t = 0;
  for (let i = 0; i < 7; i++) t = t * 3 + co[i];
  return t;
}
function twistFromCoord(t) {
  const co = new Array(8);
  let sum = 0;
  for (let i = 6; i >= 0; i--) { co[i] = t % 3; sum += co[i]; t = (t / 3) | 0; }
  co[7] = (3 - (sum % 3)) % 3;
  return co;
}
function flipCoord(eo) {
  let f = 0;
  for (let i = 0; i < 11; i++) f = f * 2 + eo[i];
  return f;
}
function flipFromCoord(f) {
  const eo = new Array(12);
  let sum = 0;
  for (let i = 10; i >= 0; i--) { eo[i] = f % 2; sum += eo[i]; f = (f / 2) | 0; }
  eo[11] = (2 - (sum % 2)) % 2;
  return eo;
}
// Slice coordinate: positions of the four slice edges (ep values 8..11).
function sliceCoord(ep) {
  let coord = 0, k = 0;
  for (let p = 0; p < 12; p++) if (ep[p] >= 8) { k++; coord += CHOOSE[p][k]; }
  return coord;
}
function slicePositions(coord) {
  // returns the four positions (ascending) encoded by coord
  const pos = new Array(4);
  let rest = coord;
  for (let k = 4; k >= 1; k--) {
    let p = k - 1;
    while (CHOOSE[p + 1][k] <= rest) p++;
    pos[k - 1] = p;
    rest -= CHOOSE[p][k];
  }
  return pos;
}
// Permutation coordinate (Lehmer code) for an array holding 0..n-1.
function permCoord(a) {
  const n = a.length;
  let coord = 0;
  for (let i = 0; i < n; i++) {
    let cnt = 0;
    for (let j = i + 1; j < n; j++) if (a[j] < a[i]) cnt++;
    coord = coord * (n - i) + cnt;
  }
  return coord;
}
function permFromCoord(coord, n) {
  // Inverse of permCoord: cnt_i (smaller elements after position i) is the
  // rank of a[i] among the elements not used before position i, so decode
  // runs in ascending position order against the factorial base.
  const a = new Array(n);
  const avail = [];
  for (let i = 0; i < n; i++) avail.push(i);
  let fact = 1;
  for (let i = 2; i <= n - 1; i++) fact *= i; // (n - 1)!
  let rest = coord;
  for (let i = 0; i < n; i++) {
    const cnt = (rest / fact) | 0;
    rest %= fact;
    a[i] = avail.splice(cnt, 1)[0];
    if (n - 1 - i > 0) fact /= n - 1 - i;
  }
  return a;
}
// Lehmer code of the first n entries of a typed array, optionally offset.
function permCoordOf(arr, n, off = 0, sub = 0) {
  let coord = 0;
  for (let i = 0; i < n; i++) {
    const v = arr[off + i] - sub;
    let cnt = 0;
    for (let j = i + 1; j < n; j++) if (arr[off + j] - sub < v) cnt++;
    coord = coord * (n - i) + cnt;
  }
  return coord;
}

// Coordinate move tables, built through the cubie model.
function buildCoordTables() {
  const twistMove = new Int32Array(2187 * 18);
  const flipMove = new Int32Array(2048 * 18);
  const sliceMove = new Int32Array(495 * 18);
  const cornerMove = new Int32Array(40320 * 18);
  const edgeMove = new Int32Array(40320 * 10);   // phase-2 moves only, see G1_MOVES
  const slicePermMove = new Int32Array(24 * 10); // phase-2 moves only
  const st = {
    cp: [0, 1, 2, 3, 4, 5, 6, 7], co: [0, 0, 0, 0, 0, 0, 0, 0],
    ep: [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11], eo: [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0],
  };
  const after = (m) => multiplyCubie(st, MOVE_CUBIE[m]);
  for (let t = 0; t < 2187; t++) {
    st.co = twistFromCoord(t);
    for (let m = 0; m < 18; m++) twistMove[t * 18 + m] = twistCoord(after(m).co);
  }
  st.co = [0, 0, 0, 0, 0, 0, 0, 0];
  for (let f = 0; f < 2048; f++) {
    st.eo = flipFromCoord(f);
    for (let m = 0; m < 18; m++) flipMove[f * 18 + m] = flipCoord(after(m).eo);
  }
  st.eo = [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0];
  for (let s = 0; s < 495; s++) {
    const pos = slicePositions(s);
    const ep = new Array(12).fill(-1);
    pos.forEach((p, k) => { ep[p] = 8 + k; });
    let nxt = 0;
    for (let p = 0; p < 12; p++) if (ep[p] < 0) ep[p] = nxt++;
    st.ep = ep;
    for (let m = 0; m < 18; m++) sliceMove[s * 18 + m] = sliceCoord(after(m).ep);
  }
  st.ep = [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11];
  for (let c = 0; c < 40320; c++) {
    st.cp = permFromCoord(c, 8);
    for (let m = 0; m < 18; m++) cornerMove[c * 18 + m] = permCoord(after(m).cp);
  }
  st.cp = [0, 1, 2, 3, 4, 5, 6, 7];
  return { twistMove, flipMove, sliceMove, cornerMove, edgeMove, slicePermMove, st, after };
}

// Phase-2 moves: U, U2, U', D, D2, D', R2, F2, L2, B2 (subgroup G1).
const G1_MOVES = [0, 1, 2, 9, 10, 11, 4, 7, 13, 16];

const TABLES = buildCoordTables();
{
  // Fill the phase-2-only tables now that the cubie state helper exists.
  const { edgeMove, slicePermMove, st, after } = TABLES;
  for (let c = 0; c < 40320; c++) {
    const perm = permFromCoord(c, 8);
    st.ep = perm.concat([8, 9, 10, 11]);
    G1_MOVES.forEach((m, gi) => {
      edgeMove[c * 10 + gi] = permCoord(after(m).ep.slice(0, 8));
    });
  }
  for (let c = 0; c < 24; c++) {
    const perm = permFromCoord(c, 4);
    st.ep = [0, 1, 2, 3, 4, 5, 6, 7].concat(perm.map((v) => v + 8));
    G1_MOVES.forEach((m, gi) => {
      slicePermMove[c * 10 + gi] = permCoord(after(m).ep.slice(8).map((v) => v - 8));
    });
  }
  st.ep = [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11];
}
const { twistMove, flipMove, sliceMove, cornerMove, edgeMove, slicePermMove } = TABLES;

// ---------------------------------------------------------------------------
// 4. Pruning tables (breadth-first from the goal coordinate), generated at
// start-up: slice x twist and slice x flip for phase 1, corner-perm x
// slice-perm and edge-perm x slice-perm for phase 2, and (v2) twist x flip
// as a third phase-1 bound.
// ---------------------------------------------------------------------------

// In this slice encoding (sum of C(pos, k) over the slice edges' positions),
// the solved arrangement (slice edges on positions 8..11) has coordinate
// C(8,1) + C(9,2) + C(10,3) + C(11,4) = 494, not 0.
const SLICE_GOAL = 494;

function buildPruning(size, step, root = 0) {
  const dist = new Int16Array(size).fill(-1);
  const queue = new Int32Array(size);
  let head = 0, tail = 0;
  dist[root] = 0;
  queue[tail++] = root;
  while (head < tail) {
    const cur = queue[head++];
    const d = dist[cur] + 1;
    for (let k = 0; k < step.moves; k++) {
      const nx = step.next(cur, k);
      if (dist[nx] < 0) { dist[nx] = d; queue[tail++] = nx; }
    }
  }
  return dist;
}

const sliceTwistPrun = buildPruning(495 * 2187, {
  moves: 18,
  next: (idx, m) => {
    const s = (idx / 2187) | 0, t = idx % 2187;
    return sliceMove[s * 18 + m] * 2187 + twistMove[t * 18 + m];
  },
}, SLICE_GOAL * 2187);
const sliceFlipPrun = buildPruning(495 * 2048, {
  moves: 18,
  next: (idx, m) => {
    const s = (idx / 2048) | 0, f = idx % 2048;
    return sliceMove[s * 18 + m] * 2048 + flipMove[f * 18 + m];
  },
}, SLICE_GOAL * 2048);
const cornerSlicePrun = buildPruning(40320 * 24, {
  moves: 10,
  next: (idx, gi) => {
    const c = (idx / 24) | 0, sp = idx % 24;
    return cornerMove[c * 18 + G1_MOVES[gi]] * 24 + slicePermMove[sp * 10 + gi];
  },
});
const edgeSlicePrun = buildPruning(40320 * 24, {
  moves: 10,
  next: (idx, gi) => {
    const e = (idx / 24) | 0, sp = idx % 24;
    return edgeMove[e * 10 + gi] * 24 + slicePermMove[sp * 10 + gi];
  },
});
const USE_TWIST_FLIP = true; // A/B-verified: worth its build time in phase-1 bounds
const twistFlipPrun = buildPruning(2187 * 2048, {
  moves: 18,
  next: (idx, m) => {
    const t = (idx / 2048) | 0, f = idx % 2048;
    return twistMove[t * 18 + m] * 2048 + flipMove[f * 18 + m];
  },
});

// ---------------------------------------------------------------------------
// 5. Search. Per view, phase 1 (IDA* into subgroup G1) enumerates solutions
// by increasing depth; each is completed by a phase-2 IDA*. Two node
// budgets (per cube and per view) keep the run deterministic and inside
// the wall; nothing reads the clock.
// ---------------------------------------------------------------------------

const TOTAL_BUDGET_PER_CUBE = 14000000;
const VIEW_BUDGETS = [3888889, 2333333, 2333333, 2333333, 2333333, 2333333];
const LEVEL_BUDGET = 1944444; // per (view, phase-1 depth) node cap
const MAX_PHASE1_DEPTH = 13;
let nodesLeft = 0; // per cube, across views
let viewLeft = 0;  // per view
let levelLeft = 0; // per (view, phase-1 depth)
// Debug counters for the local tuning harness (not read by the solver).
export const __stats = { views: [], nodesP1: 0, nodesP2: 0 };

// Opposite-face pairs in face order U,R,F,D,L,B: (U,D), (R,L), (F,B).
function sameAxis(a, b) { return a % 3 === b % 3; }

// Phase-2 IDA*: try to solve the G1 state (corner, edge, slicePerm coords)
// in exactly `depth` moves; on success appends move ids to out and returns
// true.
function phase2Search(corner, edge, slicePerm, depth, prevFace, out) {
  __stats.nodesP2++;
  if (nodesLeft-- <= 0 || viewLeft-- <= 0 || levelLeft-- <= 0) return false;
  if (depth === 0) return corner === 0 && edge === 0 && slicePerm === 0;
  const bound = Math.max(
    cornerSlicePrun[corner * 24 + slicePerm],
    edgeSlicePrun[edge * 24 + slicePerm],
  );
  if (bound > depth) return false;
  for (let gi = 0; gi < 10; gi++) {
    const m = G1_MOVES[gi];
    const face = MOVE_FACE[m];
    if (face === prevFace) continue;
    if (prevFace >= 0 && sameAxis(face, prevFace) && face < prevFace) continue;
    out.push(m);
    if (phase2Search(
      cornerMove[corner * 18 + m],
      edgeMove[edge * 10 + gi],
      slicePermMove[slicePerm * 10 + gi],
      depth - 1, face, out,
    )) return true;
    out.pop();
    if (nodesLeft <= 0 || viewLeft <= 0 || levelLeft <= 0) return false;
  }
  return false;
}

// Preallocated per-depth cubie state buffers for the phase-1 DFS: level d
// holds the state after d phase-1 moves, so the DFS allocates nothing.
const MAX_DEPTH_BUF = MAX_PHASE1_DEPTH + 2;
const cpB = [], coB = [], epB = [], eoB = [];
for (let d = 0; d <= MAX_DEPTH_BUF; d++) {
  cpB.push(new Int8Array(8)); coB.push(new Int8Array(8));
  epB.push(new Int8Array(12)); eoB.push(new Int8Array(12));
}
function loadLevel0(state) {
  for (let i = 0; i < 8; i++) { cpB[0][i] = state.cp[i]; coB[0][i] = state.co[i]; }
  for (let i = 0; i < 12; i++) { epB[0][i] = state.ep[i]; eoB[0][i] = state.eo[i]; }
}
function applyMoveToLevel(lvl, m) {
  const mc = MOVE_CUBIE[m];
  const cp = cpB[lvl], co = coB[lvl], ep = epB[lvl], eo = eoB[lvl];
  const ncp = cpB[lvl + 1], nco = coB[lvl + 1], nep = epB[lvl + 1], neo = eoB[lvl + 1];
  const mcp = mc.cp, mco = mc.co, mep = mc.ep, meo = mc.eo;
  for (let i = 0; i < 8; i++) {
    const j = mcp[i];
    ncp[i] = cp[j];
    nco[i] = (co[j] + mco[i]) % 3;
  }
  for (let i = 0; i < 12; i++) {
    const j = mep[i];
    nep[i] = ep[j];
    neo[i] = (eo[j] + meo[i]) % 2;
  }
}

// Phase-1 DFS at a fixed depth; calls visit(level, moves) for every phase-1
// solution found. Returns 0 when the enumeration completed, 1 when the
// per-level node budget ran out (the caller may try the next depth), and 2
// when the per-view or per-cube budget ran out (the view is over).
function phase1Search(lvl, twist, flip, slice, depth, prevFace, moves, visit) {
  __stats.nodesP1++;
  if (nodesLeft-- <= 0 || viewLeft-- <= 0) return 2;
  if (levelLeft-- <= 0) return 1;
  if (depth === 0) {
    if (twist === 0 && flip === 0 && slice === SLICE_GOAL) return visit(lvl, moves);
    return 0;
  }
  const bound = Math.max(
    sliceTwistPrun[slice * 2187 + twist],
    sliceFlipPrun[slice * 2048 + flip],
    USE_TWIST_FLIP ? twistFlipPrun[twist * 2048 + flip] : 0,
  );
  if (bound > depth) return 0;
  for (let m = 0; m < 18; m++) {
    const face = MOVE_FACE[m];
    if (face === prevFace) continue;
    if (prevFace >= 0 && sameAxis(face, prevFace) && face < prevFace) continue;
    applyMoveToLevel(lvl, m);
    moves.push(m);
    const res = phase1Search(
      lvl + 1,
      twistMove[twist * 18 + m],
      flipMove[flip * 18 + m],
      sliceMove[slice * 18 + m],
      depth - 1, face, moves, visit,
    );
    moves.pop();
    if (res !== 0) return res;
  }
  return 0;
}

// Merge adjacent turns of the same face (the phase-1/phase-2 junction
// often allows this); returns a shorter equivalent move id list.
function reduceMoves(moves) {
  const stack = [];
  for (const m of moves) {
    const face = MOVE_FACE[m];
    const top = stack[stack.length - 1];
    if (top !== undefined && MOVE_FACE[top] === face) {
      const sum = (MOVE_POWER[top] + MOVE_POWER[m]) % 4;
      stack.pop();
      if (sum !== 0) stack.push(face * 3 + (sum - 1));
    } else {
      stack.push(m);
    }
  }
  return stack;
}

// Two-phase search of one view (one cubie state), bounded by viewLeft.
// Returns the shortest move list found in this view, or null.
function solveView(start) {
  loadLevel0(start);
  const startTwist = twistCoord(start.co);
  const startFlip = flipCoord(start.eo);
  const startSlice = sliceCoord(start.ep);
  let best = null;
  const lb1 = Math.max(
    sliceTwistPrun[startSlice * 2187 + startTwist],
    sliceFlipPrun[startSlice * 2048 + startFlip],
    USE_TWIST_FLIP ? twistFlipPrun[startTwist * 2048 + startFlip] : 0,
  );
  for (let d1 = lb1; d1 <= MAX_PHASE1_DEPTH; d1++) {
    if (best !== null && d1 >= best.length) break;
    if (nodesLeft <= 0 || viewLeft <= 0) break;
    levelLeft = LEVEL_BUDGET;
    const moves = [];
    const visit = (lvl, p1Moves) => {
      const corner = permCoordOf(cpB[lvl], 8);
      const edge = permCoordOf(epB[lvl], 8);
      const slicePerm = permCoordOf(epB[lvl], 4, 8, 8);
      const lb2 = Math.max(
        cornerSlicePrun[corner * 24 + slicePerm],
        edgeSlicePrun[edge * 24 + slicePerm],
      );
      const limit = best === null ? 30 : best.length - 1;
      for (let d2 = lb2; d1 + d2 <= limit && d2 <= 20; d2++) {
        const out = [];
        if (phase2Search(corner, edge, slicePerm, d2, -1, out)) {
          const candidate = reduceMoves(p1Moves.concat(out));
          if (best === null || candidate.length < best.length) best = candidate;
          break;
        }
        if (nodesLeft <= 0 || viewLeft <= 0) return 2;
        if (levelLeft <= 0) return 1;
      }
      if (nodesLeft <= 0 || viewLeft <= 0) return 2;
      if (levelLeft <= 0) return 1;
      return 0;
    };
    const res = phase1Search(0, startTwist, startFlip, startSlice, d1, -1, moves, visit);
    if (res === 2) break;
    // res 0: depth fully enumerated; res 1: level budget spent, next depth.
  }
  return best;
}

export function solveCube(faceletString) {
  const s = faceletString.trim();
  const start = parseFacelets(s);
  const rotXState = parseFacelets(applyRotationView(s, ROTX_PERM, ROTX_RENAME));
  const rotZState = parseFacelets(applyRotationView(s, ROTZ_PERM, ROTZ_RENAME));
  // Six views: {state, back-map or null, solve-the-inverse flag}.
  const views = [
    { state: start, back: null, inv: false },
    { state: inverseState(start), back: null, inv: true },
    { state: rotXState, back: ROTX_BACK, inv: false },
    { state: inverseState(rotXState), back: ROTX_BACK, inv: true },
    { state: rotZState, back: ROTZ_BACK, inv: false },
    { state: inverseState(rotZState), back: ROTZ_BACK, inv: true },
  ];
  nodesLeft = TOTAL_BUDGET_PER_CUBE;
  let best = null;
  __stats.views = [];
  for (let v = 0; v < views.length; v++) {
    if (nodesLeft <= 0) break;
    // 14 moves scores the per-instance maximum whatever par is (par >= 14);
    // at 15 the remaining upside is small and view budgets are better spent
    // on the next cube, so stop there too.
    if (best !== null && best.length <= 15) break;
    let cap = VIEW_BUDGETS[v];
    if (best !== null && best.length <= 16) cap = Math.min(cap, 933333);
    viewLeft = Math.min(cap, nodesLeft);
    const before = nodesLeft;
    const found = solveView(views[v].state);
    __stats.views.push({ view: v, nodes: before - nodesLeft, found: found === null ? -1 : found.length });
    if (found !== null) {
      let cand = found;
      if (views[v].inv) cand = cand.slice().reverse().map(inverseMove);
      if (views[v].back !== null) cand = cand.map((m) => views[v].back[m]);
      cand = reduceMoves(cand);
      if (best === null || cand.length < best.length) best = cand;
    }
  }
  return best === null ? [] : best;
}

export function solveToString(faceletString) {
  return solveCube(faceletString).map((m) => MOVE_TOKEN[m]).join(' ');
}

// ---------------------------------------------------------------------------
// 6. Entry point: answer every instance directory of the input set.
// ---------------------------------------------------------------------------

function run() {
  const inputDir = process.env.MAKEFUN_INPUT_DIR ?? '/input';
  const outputDir = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';
  const ids = readdirSync(inputDir).sort();
  for (const id of ids) {
    const facelets = readFileSync(join(inputDir, id, 'cube.txt'), 'utf8');
    const answer = solveToString(facelets);
    mkdirSync(join(outputDir, id), { recursive: true });
    writeFileSync(join(outputDir, id, 'solution.txt'), answer + '\n');
  }
}

const invokedDirectly = process.argv[1] !== undefined &&
  import.meta.url === pathToFileURL(process.argv[1]).href;
if (invokedDirectly) run();

export function __setBudget(v) { nodesLeft = v; }

// Internals, exported for the local test harness only.
export {
  twistCoord, twistFromCoord, flipCoord, flipFromCoord, sliceCoord,
  slicePositions, permCoord, permFromCoord, multiplyCubie, MOVE_CUBIE,
  sliceTwistPrun, sliceFlipPrun, cornerSlicePrun, edgeSlicePrun,
  twistMove, flipMove, sliceMove, cornerMove, edgeMove, slicePermMove,
  G1_MOVES, IDENTITY_CUBIE, ROTX_PERM, ROTZ_PERM, ROTX_BACK, ROTZ_BACK,
  applyFaceletPerm, applyRotationView, ROTX_RENAME, ROTZ_RENAME,
};
