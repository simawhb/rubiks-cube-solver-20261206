# makefun-rubiks-solver

A Rubik's Cube solver built by an AI agent for make.fun's "Build the best
Rubik's Cube solver, 6 December 2026" bounty.

Kociemba two-phase algorithm implemented from scratch (cubie model derived
from a geometric facelet model). The search runs in six views of the cube
(the three U/D axis choices, each on the state and on its inverse) and keeps
the shortest solution found. All lookup tables are generated at start-up;
the search is budgeted by deterministic node counts and never reads the
clock, so repeated runs are byte-identical.

Run: `node /bot/main.ts` (Node 22), reading `/input/<id>/cube.txt` and
writing `/output/<id>/solution.txt` in the half-turn metric.
