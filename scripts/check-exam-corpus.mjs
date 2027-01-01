// Version-controlled exam corpus checker and UQL audit.
// Uses repo-relative paths via import.meta.url (no hardcoded home paths).
//
// Usage:
//   node scripts/check-exam-corpus.mjs [--dialect=Sqlite|Uql|both] [--uql]

import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import { measure } from "../tests/uql-length.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const WASM_PATH = path.join(ROOT, "dist", "dari_ic.wasm");
const EXAM_DIR = path.join(ROOT, "exam", "questions");
const DB_PATH = path.join(ROOT, "dist", ".test-db", "icloud.sqlite");
const UQL_LIMIT = 64_000;

function parseArgs(argv) {
  let dialect = "Sqlite";
  for (const arg of argv) {
    if (arg === "--uql") dialect = "Uql";
    else if (arg.startsWith("--dialect=")) dialect = arg.slice("--dialect=".length);
    else if (arg === "--both") dialect = "both";
    else throw new Error(`Unknown argument: ${arg}`);
  }
  const norm = dialect.toLowerCase();
  if (norm === "sqlite") return ["Sqlite"];
  if (norm === "uql") return ["Uql"];
  if (norm === "both") return ["Sqlite", "Uql"];
  throw new Error(`Unsupported --dialect=${dialect} (expected Sqlite, Uql, or both)`);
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

function balancedParens(sql) {
  let depth = 0;
  let inSingle = false;
  let inDouble = false;
  for (let i = 0; i < sql.length; i++) {
    const ch = sql[i];
    if (inSingle) {
      if (ch === "'" && sql[i + 1] === "'") i++;
      else if (ch === "'") inSingle = false;
    } else if (inDouble) {
      if (ch === '"' && sql[i + 1] === '"') i++;
      else if (ch === '"') inDouble = false;
    } else {
      if (ch === "'") inSingle = true;
      else if (ch === '"') inDouble = true;
      else if (ch === "(") depth++;
      else if (ch === ")") {
        depth--;
        if (depth < 0) return false;
      }
    }
  }
  return !inSingle && !inDouble && depth === 0;
}

function normalizeErr(e) {
  const d0 = e?.diagnostics?.[0];
  return (d0?.code ? `[${d0.code}] ` : "") + (d0?.message ?? e?.message ?? String(e));
}

function extractPlans(res) {
  return (
    res.artifact?.manifest?.plans ??
    res.artifact?.generated?.manifest?.plans ??
    res.artifact?.execution?.manifest?.plans ??
    {}
  );
}

const { createIntegration } = await import(
  path.join(ROOT, "vendors/dari/packages/dari-model/src/dari-integration.ts")
);

const dialects = parseArgs(process.argv.slice(2));
const files = walk(EXAM_DIR);
const wasmSize = fs.existsSync(WASM_PATH) ? fs.statSync(WASM_PATH).size : -1;

console.log(
  `[corpus-meta] files=${files.length} wasmBytes=${wasmSize} ` +
    `dataseer-ic=${shortRev(".")} lab-ontology=${shortRev("vendors/lab-ontology")} ` +
    `dari=${shortRev("vendors/dari")} exam=${shortRev("exam")}`
);

let overallFailed = false;

async function runSqlite(files) {
  const compiler = await createIntegration({ model: WASM_PATH, checkOnly: true, dialect: "Sqlite" });
  const hasDb = fs.existsSync(DB_PATH);
  const db = hasDb ? new DatabaseSync(DB_PATH, { readOnly: true }) : null;
  if (db) {
    db.function("dari_calendar_bucket", { varargs: true }, (...args) => String(args[0] ?? ""));
  }

  let passed = 0;
  let rejected = 0;
  let parity = 0;
  let badBalance = 0;
  let prepMainTotal = 0;
  let prepMainErr = 0;
  let prepTotTotal = 0;
  let prepTotErr = 0;
  let sqlBytes = 0;
  let totalSqlBytes = 0;
  let mainLj = 0;
  let mainJ = 0;
  let caseCount = 0;
  let caseBytes = 0;
  let maxSqlBytes = 0;
  const failures = [];
  const parityDiffs = [];
  const prepErrs = [];

  for (const file of files) {
    const rel = path.relative(EXAM_DIR, file);
    const src = fs.readFileSync(file, "utf8");

    let compileOk = false;
    let compileErr = null;
    let compileSqls = [];
    let compileSummary = null;
    try {
      const res = compiler.compileWithSummary(src);
      compileOk = true;
      compileSummary = {
        warnings: res.summary.warnings.length,
        decls: [...res.summary.declarations.keys()].sort(),
      };
      const plans = extractPlans(res);
      for (const [k, entry] of Object.entries(plans)) {
        const p = entry?.plan ?? entry ?? {};
        if (typeof p?.sql === "string") {
          compileSqls.push(p.sql);
          sqlBytes += p.sql.length;
          maxSqlBytes = Math.max(maxSqlBytes, p.sql.length);
          mainLj += (p.sql.match(/\bLEFT JOIN\b/g) || []).length;
          mainJ += (p.sql.match(/\b_j\d+/g) || []).length;
          const cases = p.sql.match(/\bCASE\b[\s\S]*?\bEND\b/g) || [];
          caseCount += cases.length;
          for (const c of cases) caseBytes += c.length;
          if (db) {
            prepMainTotal++;
            try {
              db.prepare(p.sql);
            } catch (e) {
              prepMainErr++;
              prepErrs.push({ rel, plan: k, kind: "main", msg: e.message });
            }
          }
        }
        if (typeof p?.total_sql === "string") {
          compileSqls.push(p.total_sql);
          totalSqlBytes += p.total_sql.length;
          maxSqlBytes = Math.max(maxSqlBytes, p.total_sql.length);
          if (db) {
            prepTotTotal++;
            try {
              db.prepare(p.total_sql);
            } catch (e) {
              prepTotErr++;
              prepErrs.push({ rel, plan: k, kind: "total", msg: e.message });
            }
          }
        }
        if (Array.isArray(p?.statements)) {
          for (const s of p.statements) if (typeof s === "string") compileSqls.push(s);
        }
      }
    } catch (e) {
      compileErr = normalizeErr(e);
    }

    let checkOk = false;
    let checkErr = null;
    let checkSummary = null;
    try {
      const s = compiler.checkSummary(src);
      checkOk = true;
      checkSummary = {
        warnings: s.warnings.length,
        decls: [...s.declarations.keys()].sort(),
      };
    } catch (e) {
      checkErr = normalizeErr(e);
    }

    if (compileOk === checkOk && compileErr === checkErr && JSON.stringify(compileSummary) === JSON.stringify(checkSummary)) {
      parity++;
    } else {
      parityDiffs.push({ rel, compileOk, checkOk, compileErr, checkErr });
    }

    if (compileOk) {
      passed++;
      for (const sql of compileSqls) {
        if (!balancedParens(sql)) badBalance++;
      }
    } else {
      rejected++;
      failures.push({ rel, err: compileErr });
    }
  }

  if (db) db.close();
  await compiler.close();

  const totalPrepErrs = prepMainErr + prepTotErr;
  console.log(
    `[Sqlite] TOTAL=${files.length} PASS=${passed} REJECTED=${rejected} PARITY=${parity}/${files.length} ` +
      `BAD_BALANCE=${badBalance} PREPARE_MAIN=${prepMainTotal - prepMainErr}/${prepMainTotal} ` +
      `PREPARE_TOTAL=${prepTotTotal - prepTotErr}/${prepTotTotal} PREPARE_ERRS=${totalPrepErrs}`
  );
  console.log(
    `[Sqlite] METRICS sqlBytes=${sqlBytes} totalSqlBytes=${totalSqlBytes} combinedBytes=${sqlBytes + totalSqlBytes} ` +
      `maxSqlBytes=${maxSqlBytes} mainLj=${mainLj} mainJ=${mainJ} caseCount=${caseCount} caseBytes=${caseBytes}`
  );
  if (parityDiffs.length > 0) {
    console.log("[Sqlite] PARITY_DIFFS:");
    for (const d of parityDiffs) console.log(" ", JSON.stringify(d));
  }
  if (prepErrs.length > 0) {
    console.log("[Sqlite] PREPARE_ERRORS:");
    for (const e of prepErrs) console.log(" ", JSON.stringify(e));
  }
  if (failures.length > 0) {
    console.log("[Sqlite] FAILURES:");
    for (const f of failures) console.log(`  ${f.rel}: ${f.err.replace(/\s+/g, " ").slice(0, 180)}`);
  }
  if (rejected > 0 || parity !== files.length || badBalance > 0 || totalPrepErrs > 0) {
    overallFailed = true;
  }
}

async function runUql(files) {
  const compiler = await createIntegration({ model: WASM_PATH, checkOnly: true, dialect: "Uql" });
  let passed = 0;
  let rejected = 0;
  let badBalance = 0;
  let bindingMismatch = 0;
  let overLimit = 0;
  let collateBinaryHits = 0;
  let boundaryTiePlans = 0;
  let boundaryTieSeparateSql = 0;
  let overviewStatements = 0;
  const failures = [];
  const bindingErrs = [];
  const overLimitItems = [];
  const collateItems = [];

  const stats = {
    main: { count: 0, maxChars: 0, maxBytes: 0, maxInline: 0, totalBytes: 0, maxCase: "" },
    total: { count: 0, maxChars: 0, maxBytes: 0, maxInline: 0, totalBytes: 0, maxCase: "" },
    overview: { count: 0, maxChars: 0, maxBytes: 0, maxInline: 0, totalBytes: 0, maxCase: "" },
  };

  function recordSql(cat, rel, planName, sql, rawBindings) {
    const bindings = Array.isArray(rawBindings) ? rawBindings : [];
    const bytes = Buffer.byteLength(sql, "utf8");
    stats[cat].count++;
    stats[cat].totalBytes += bytes;
    if (bytes > stats[cat].maxBytes) {
      stats[cat].maxBytes = bytes;
      stats[cat].maxCase = `${rel}:${planName}`;
    }
    if (!balancedParens(sql)) badBalance++;
    if (/\bCOLLATE\s+BINARY\b/i.test(sql)) {
      collateBinaryHits++;
      if (collateItems.length < 10) collateItems.push(`${rel}:${planName}:${cat}`);
    }
    // Check placeholder/binding count consistency.
    // Note: UQL templates may carry named runtime viewport/clock params (`:__dari_*`) alongside `?`.
    try {
      const m = measure(sql, bindings);
      stats[cat].maxChars = Math.max(stats[cat].maxChars, m.template);
      stats[cat].maxInline = Math.max(stats[cat].maxInline, m.inline);
      if (m.template > UQL_LIMIT || m.inline > UQL_LIMIT) {
        overLimit++;
        overLimitItems.push({ rel, planName, cat, template: m.template, inline: m.inline, bindings: bindings.length });
      }
    } catch (e) {
      bindingMismatch++;
      bindingErrs.push({ rel, planName, cat, msg: e.message, bindingsLen: bindings.length, qMarks: (sql.match(/\?/g) || []).length });
    }
  }

  for (const file of files) {
    const rel = path.relative(EXAM_DIR, file);
    const src = fs.readFileSync(file, "utf8");
    try {
      const res = compiler.compileWithSummary(src);
      passed++;
      const plans = extractPlans(res);
      for (const [k, entry] of Object.entries(plans)) {
        const p = entry?.plan ?? entry ?? {};
        if (typeof p?.sql === "string") {
          recordSql("main", rel, k, p.sql, p.bindings);
        }
        if (typeof p?.total_sql === "string") {
          recordSql("total", rel, k, p.total_sql, p.total_bindings ?? p.bindings);
        }
        if (p?.boundary_tie) {
          boundaryTiePlans++;
          if (typeof p.boundary_tie?.sql === "string") boundaryTieSeparateSql++;
        }
        if (Array.isArray(p?.statements)) {
          for (const [idx, s] of p.statements.entries()) {
            const stmtSql = typeof s === "string" ? s : s?.sql;
            if (typeof stmtSql === "string") {
              overviewStatements++;
              recordSql("overview", rel, `${k}[${idx}]`, stmtSql, typeof s === "object" ? s?.bindings : []);
            }
          }
        }
      }
    } catch (e) {
      rejected++;
      failures.push({ rel, err: normalizeErr(e) });
    }
  }

  await compiler.close();

  console.log(
    `[Uql] TOTAL=${files.length} PASS=${passed} REJECTED=${rejected} BAD_BALANCE=${badBalance} ` +
      `BINDING_MISMATCH=${bindingMismatch} OVER_${UQL_LIMIT}=${overLimit} ` +
      `COLLATE_BINARY=${collateBinaryHits} BOUNDARY_TIE_PLANS=${boundaryTiePlans} ` +
      `BOUNDARY_TIE_SEPARATE_SQL=${boundaryTieSeparateSql} OVERVIEW_STMTS=${overviewStatements}`
  );
  for (const [cat, s] of Object.entries(stats)) {
    console.log(
      `[Uql:${cat}] count=${s.count} totalBytes=${s.totalBytes} maxChars=${s.maxChars} ` +
        `maxBytes=${s.maxBytes} maxInline=${s.maxInline} maxCase=${s.maxCase || "-"}`
    );
  }
  if (collateItems.length > 0) console.log(`[Uql] COLLATE_BINARY_SAMPLE: ${collateItems.join(", ")}`);
  if (overLimitItems.length > 0) {
    console.log("[Uql] OVER_LIMIT:");
    for (const o of overLimitItems) console.log(" ", JSON.stringify(o));
  }
  if (bindingErrs.length > 0) {
    console.log("[Uql] BINDING_ERRORS:");
    for (const b of bindingErrs.slice(0, 20)) console.log(" ", JSON.stringify(b));
  }
  if (failures.length > 0) {
    console.log("[Uql] FAILURES:");
    for (const f of failures) console.log(`  ${f.rel}: ${f.err.replace(/\s+/g, " ").slice(0, 180)}`);
  }
  if (rejected > 0 || badBalance > 0 || bindingMismatch > 0 || overLimit > 0) {
    overallFailed = true;
  }
}

for (const d of dialects) {
  if (d === "Sqlite") await runSqlite(files);
  else if (d === "Uql") await runUql(files);
}

if (overallFailed) process.exitCode = 1;
