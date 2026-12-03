// The program the harness runs: `node /bot/main.ts` (node22). It loads every case from
// /input/cases.json, answers each one alone with run() from solve.js, and writes the answers
// in the cases' order to /output/answers.json as one JSON array. Outside a container the
// MAKEFUN_INPUT_DIR and MAKEFUN_OUTPUT_DIR variables stand in for /input and /output.

import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { setFlagsFromString } from 'node:v8';

// Incremental marking off, set before solve.js loads so the whole build runs under it;
// the rules let an entry tune V8's flags the same way the house baseline does.
// A 256 MB young generation (measured cold on the practice set: ~9% faster than the
// default, median 448k vs 493k over 10 runs each; 512 MB is no faster) means the
// short-lived strings of a build almost never trigger a scavenge. Peak RSS is
// unchanged at ~170 MB, far under the sandbox's 1024 MB.
setFlagsFromString('--no-incremental-marking --max-semi-space-size=256');

type Runner = (input: unknown) => unknown;

/** solve.js, loaded by its URL (a .js module carries no types) and typed by its contract. */
const { run } = (await import(new URL('./solve.js', import.meta.url).href)) as { run: Runner };

const inputDir = process.env.MAKEFUN_INPUT_DIR ?? '/input';
const outputDir = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';

interface Case {
  id: string;
  input: unknown;
}

const cases = JSON.parse(readFileSync(join(inputDir, 'cases.json'), 'utf8')) as Case[];
const answers = cases.map((c) => run(c.input));
writeFileSync(join(outputDir, 'answers.json'), JSON.stringify(answers));
