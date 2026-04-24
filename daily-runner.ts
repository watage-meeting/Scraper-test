/// <reference types="node" />
import * as fs from "fs";
import { spawnSync } from "child_process";
import { PREFECTURES_47 } from "./prefectures";

interface RunnerState {
  next_index: number;
  last_run: string | null;
  last_prefs: string[];
}

interface RunArgs {
  perDay: number;
  scrapeLimit: number;
  enrichLimit: number;
  retryLimit: number;
  dryRun: boolean;
}

const STATE_PATH = "./daily-runner-state.json";

function now() {
  return new Date().toISOString();
}

function parseArgs(argv: string[]): RunArgs {
  let perDay = 1;
  let scrapeLimit = 100;
  let enrichLimit = 100;
  let retryLimit = 30;
  let dryRun = false;

  for (const a of argv) {
    if (a.startsWith("--per-day=")) perDay = parseInt(a.split("=")[1] ?? "1", 10);
    if (a.startsWith("--scrape-limit=")) scrapeLimit = parseInt(a.split("=")[1] ?? "100", 10);
    if (a.startsWith("--enrich-limit=")) enrichLimit = parseInt(a.split("=")[1] ?? "100", 10);
    if (a.startsWith("--retry-limit=")) retryLimit = parseInt(a.split("=")[1] ?? "30", 10);
    if (a === "--dry-run") dryRun = true;
  }

  return { perDay, scrapeLimit, enrichLimit, retryLimit, dryRun };
}

function loadState(): RunnerState {
  if (fs.existsSync(STATE_PATH)) {
    return JSON.parse(fs.readFileSync(STATE_PATH, "utf-8"));
  }
  return { next_index: 0, last_run: null, last_prefs: [] };
}

function saveState(s: RunnerState) {
  fs.writeFileSync(STATE_PATH, JSON.stringify(s, null, 2));
}

function targetPrefs(start: number, perDay: number): string[] {
  const out: string[] = [];
  for (let i = 0; i < perDay; i++) {
    out.push(PREFECTURES_47[(start + i) % PREFECTURES_47.length]);
  }
  return out;
}

function run(command: string, args: string[]): number {
  const r = spawnSync(command, args, { stdio: "inherit", cwd: process.cwd() });
  return r.status ?? 1;
}

function main() {
  const args = parseArgs(process.argv.slice(2));
  const state = loadState();
  const prefs = targetPrefs(state.next_index, Math.max(1, args.perDay));
  const prefArg = prefs.join(",");

  console.log(`\n[${now()}] daily-runner start`);
  console.log(`target prefs: ${prefArg}`);
  console.log(
    `limits: scrape=${args.scrapeLimit} enrich=${args.enrichLimit} retry=${args.retryLimit}`
  );

  const commands: Array<[string, string[]]> = [
    ["npm", ["run", "scrape", "--", `--prefs=${prefArg}`, `--limit=${args.scrapeLimit}`]],
    ["npm", ["run", "enrich", "--", `--prefs=${prefArg}`, `--limit=${args.enrichLimit}`]],
    ["npm", ["run", "enrich", "--", "--retry", `--prefs=${prefArg}`, `--limit=${args.retryLimit}`]],
  ];

  if (args.dryRun) {
    for (const [cmd, cargs] of commands) {
      console.log(`${cmd} ${cargs.join(" ")}`);
    }
    return;
  }

  for (const [cmd, cargs] of commands) {
    const code = run(cmd, cargs);
    if (code !== 0) {
      console.error(`\n[${now()}] failed: ${cmd} ${cargs.join(" ")}`);
      process.exit(code);
    }
  }

  state.last_run = now();
  state.last_prefs = prefs;
  state.next_index = (state.next_index + prefs.length) % PREFECTURES_47.length;
  saveState(state);

  console.log(`\n[${now()}] daily-runner done`);
  console.log(`next index: ${state.next_index}`);
}

main();
