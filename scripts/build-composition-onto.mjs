// Build dist/dari_ic.wasm composing flattened `vendors/lab-ontology/` crates
// (`sql_ir`, `onto`, `onto_bridge`, `daric`, `onto_ic`, with syntax generated from `dari_grammar`)
// and composition root `composition/` (`dari_ic`).
// Usage: node scripts/build-composition-onto.mjs

import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { performance } from "node:perf_hooks";

const UMBRELLA = path.resolve(path.dirname(new URL(import.meta.url).pathname), "..");
const TELORA_BIN = process.env.TELORA_BIN || path.join(UMBRELLA, "vendors", "telora", "target", "release", "telora");
const DIST_DIR = path.join(UMBRELLA, "dist");
const OUT_WASM = path.join(DIST_DIR, "dari_ic.wasm");
const LAB_ROOT = path.join(UMBRELLA, "vendors", "lab-ontology");

fs.mkdirSync(DIST_DIR, { recursive: true });
const stage = fs.mkdtempSync(path.join(DIST_DIR, ".composition-onto-"));
const t0 = performance.now();

try {
  // 1. Copy flattened platform & IC domain crates + composition root
  for (const crate of ["sql_ir", "onto", "onto_bridge", "daric", "onto_ic"]) {
    fs.cpSync(path.join(LAB_ROOT, crate), path.join(stage, crate), { recursive: true });
    fs.rmSync(path.join(stage, crate, ".telora-cache"), { recursive: true, force: true });
  }
  fs.cpSync(path.join(UMBRELLA, "composition"), path.join(stage, "dari_ic"), { recursive: true });

  // 2. Ensure daric/src/syntax.telora is generated from vendors/lab-ontology/dari_grammar
  const gStage = path.join(stage, ".grammar");
  fs.mkdirSync(gStage, { recursive: true });
  fs.cpSync(path.join(LAB_ROOT, "dari_grammar"), path.join(gStage, "dari_grammar"), { recursive: true });
  fs.writeFileSync(
    path.join(gStage, "telora-config.json"),
    JSON.stringify({ version: 1, members: ["dari_grammar"], runtime: { requestFuel: 100000, memoryLimit: 256 } })
  );
  execFileSync(TELORA_BIN, ["-C", gStage, "lock"], { stdio: "inherit" });
  const gOut = execFileSync(TELORA_BIN, ["-C", path.join(gStage, "dari_grammar"), "run", "@src/lib"], {
    input: JSON.stringify({ method: "grammar", input: null }),
    maxBuffer: 32 * 1024 * 1024,
    encoding: "utf8",
  });
  const syntaxSrc = JSON.parse(gOut.trim());
  fs.writeFileSync(path.join(stage, "daric", "src", "syntax.telora"), syntaxSrc);
  fs.rmSync(gStage, { recursive: true, force: true });

  // 3. Write workspace telora-config.json
  const config = {
    version: 1,
    members: ["sql_ir", "onto", "onto_bridge", "onto_ic", "daric", "dari_ic"],
    runtime: {
      buildtimeFuel: 2000000,
      buildtimeMemoryLimit: 256,
      initializationFuel: 2000000,
      requestFuel: 2000000,
      memoryLimit: 256,
    },
  };
  fs.writeFileSync(path.join(stage, "telora-config.json"), JSON.stringify(config, null, 2));

  // 4. Lock & build dari_ic.wasm
  execFileSync(TELORA_BIN, ["-C", stage, "lock"], { stdio: "inherit" });
  const stagedWasm = path.join(stage, "dari_ic.wasm");
  execFileSync(TELORA_BIN, ["-C", path.join(stage, "dari_ic"), "build", "dari_ic", "-o", stagedWasm], { stdio: "inherit" });
  fs.renameSync(stagedWasm, OUT_WASM);

  // 5. Copy domain-defaults.md alongside artifact
  const defaultsSrc = path.join(LAB_ROOT, "model_ic", "domain-defaults.md");
  const defaultsDir = path.join(DIST_DIR, "dari_ic");
  if (fs.existsSync(defaultsSrc)) {
    fs.mkdirSync(defaultsDir, { recursive: true });
    fs.copyFileSync(defaultsSrc, path.join(defaultsDir, "domain-defaults.md"));
  }

  const size = fs.statSync(OUT_WASM).size;
  console.log(
    `[build-composition-onto] Built ${OUT_WASM} (${size} B = ${(size / 1024 / 1024).toFixed(2)} MiB) in ${((performance.now() - t0) / 1000).toFixed(1)}s`
  );
} finally {
  fs.rmSync(stage, { recursive: true, force: true });
}
