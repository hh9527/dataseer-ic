// Fixed-Node warm latency (check vs compile SQL+bindings) and multi-round steady RSS benchmark.
//
// Usage:
//   node scripts/bench-runtime.mjs [--rounds=3] [--model=dist/dari_ic.wasm]

import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

function parseArgs(argv) {
  let rounds = 3;
  let model = path.join(ROOT, "dist", "dari_ic.wasm");
  for (const arg of argv) {
    if (arg.startsWith("--rounds=")) rounds = Number(arg.slice("--rounds=".length));
    else if (arg.startsWith("--model=")) model = path.resolve(arg.slice("--model=".length));
    else throw new Error(`Unknown argument: ${arg}`);
  }
  if (!Number.isInteger(rounds) || rounds < 1) throw new Error(`Invalid --rounds=${rounds}`);
  return { rounds, model };
}

function shortRev(repoRel) {
  try {
    return execFileSync("git", ["-C", path.join(ROOT, repoRel), "rev-parse", "--short", "HEAD"], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
  } catch {
    return "unknown";
  }
}

function walk(dir) {
  const out = [];
  for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, ent.name);
    if (ent.isDirectory()) out.push(...walk(p));
    else if (ent.name.endsWith(".dari")) out.push(p);
  }
  return out.sort();
}

function rssMiB() {
  return Math.round((process.memoryUsage.rss() / 1048576) * 10) / 10;
}

function pct(sorted, p) {
  if (sorted.length === 0) return 0;
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return Math.round(sorted[idx] * 100) / 100;
}

function summarize(timings) {
  const sorted = [...timings].sort((a, b) => a - b);
  const total = sorted.reduce((a, b) => a + b, 0);
  return {
    calls: sorted.length,
    totalMs: Math.round(total * 10) / 10,
    avgMs: Math.round((total / sorted.length) * 100) / 100,
    p50Ms: pct(sorted, 50),
    p90Ms: pct(sorted, 90),
    p95Ms: pct(sorted, 95),
    maxMs: Math.round(sorted[sorted.length - 1] * 100) / 100,
  };
}

const { rounds, model } = parseArgs(process.argv.slice(2));
const examDir = path.join(ROOT, "exam", "questions");
const files = walk(examDir).filter((f) => /D[1-6]\/D\d-\d{3}\.dari$/.test(f.replaceAll("\\", "/")));
assert.equal(files.length, 237, `expected 237 exam .dari files, got ${files.length}`);
const sources = files.map((f) => fs.readFileSync(f, "utf8"));

const { createIntegration } = await import(
  path.join(ROOT, "vendors/dari/packages/dari-model/src/dari-integration.ts")
);

const initialRssMiB = rssMiB();
const tInit0 = performance.now();
const host = await createIntegration({ model, dialect: "Sqlite", checkOnly: true });
const initMs = Math.round((performance.now() - tInit0) * 10) / 10;
const afterLoadRssMiB = rssMiB();

try {
  // Warmup pass (1x compileWithSummary over all 237 queries)
  let warmPlans = 0;
  for (const src of sources) {
    const { artifact } = host.compileWithSummary(src);
    warmPlans += Object.keys(artifact.manifest?.plans ?? {}).length;
  }
  const afterWarmupRssMiB = rssMiB();

  // Warm check pass
  const checkTimings = [];
  const checkRoundRssMiB = [];
  for (let r = 0; r < rounds; r++) {
    for (const src of sources) {
      const t0 = performance.now();
      const s = host.checkSummary(src);
      const dt = performance.now() - t0;
      assert.ok(s?.declarations, "checkSummary missing declarations");
      checkTimings.push(dt);
    }
    checkRoundRssMiB.push(rssMiB());
  }

  // Warm compile (SQL + bindings) pass
  const compileTimings = [];
  const compileRoundRssMiB = [];
  let totalSqlBytesLastRound = 0;
  for (let r = 0; r < rounds; r++) {
    let roundBytes = 0;
    for (const src of sources) {
      const t0 = performance.now();
      const { artifact } = host.compileWithSummary(src);
      const dt = performance.now() - t0;
      const plans = artifact.manifest?.plans ?? {};
      for (const entry of Object.values(plans)) {
        const p = entry?.plan ?? entry ?? {};
        if (typeof p?.sql === "string") roundBytes += p.sql.length;
        if (typeof p?.total_sql === "string") roundBytes += p.total_sql.length;
      }
      compileTimings.push(dt);
    }
    totalSqlBytesLastRound = roundBytes;
    compileRoundRssMiB.push(rssMiB());
  }

  const finalRssMiB = rssMiB();
  const peakRssMiB = Math.round((process.resourceUsage().maxRSS / 1024) * 10) / 10;

  const result = {
    env: {
      nodeVersion: process.version,
      platform: `${process.platform}/${process.arch}`,
      cpuModel: os.cpus()?.[0]?.model ?? "unknown",
      modelBytes: fs.statSync(model).size,
      queries: sources.length,
      rounds,
      revs: {
        "dataseer-ic": shortRev("."),
        "lab-ontology": shortRev("vendors/lab-ontology"),
        dari: shortRev("vendors/dari"),
        exam: shortRev("exam"),
      },
    },
    initMs,
    warmPlans,
    totalSqlBytesLastRound,
    check: { ...summarize(checkTimings), roundRssMiB: checkRoundRssMiB },
    compile: { ...summarize(compileTimings), roundRssMiB: compileRoundRssMiB },
    memory: {
      initialRssMiB,
      afterLoadRssMiB,
      afterWarmupRssMiB,
      finalRssMiB,
      peakRssMiB,
      steadyRssTargetMiB: 500,
      steadyRssPass: finalRssMiB < 500 && peakRssMiB < 500,
    },
    targets: {
      p90TargetMs: 10,
      checkP90Pass: summarize(checkTimings).p90Ms < 10,
      compileP90Pass: summarize(compileTimings).p90Ms < 10,
    },
  };

  console.log(JSON.stringify(result, null, 2));
} finally {
  await host.close();
}
