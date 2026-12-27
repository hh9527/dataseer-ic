// Run with `just test-reference-sql PORT OUTPUT_DIRECTORY [QUESTION_PATTERN]`.
// The UQL reference executor runs on the same fixture, not a OneQuery server.
import { globSync, readFileSync, mkdirSync, writeFileSync } from 'node:fs';
import { basename, join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { checkPresentation } from './presentation.mjs';
import { resolve } from '../vendors/dari/packages/dari-core/src/index.ts';
import { createIntegration, createExecution } from '../vendors/dari/packages/dari-model/src/dari-integration.ts';
import { loadUqlExecutor } from '../vendors/dari/packages/dari-model/src/uql-executor.ts';
import { openSqlite } from '../vendors/dari/packages/dari-model/src/sqlite-executor.ts';
import { openUqlReferenceExecutor } from '../vendors/dari/tests/uql-reference-executor.ts';

const [model, database, out, pattern = '.'] = process.argv.slice(2);
if (!out) throw Error('Expected model, database, output directory and optional question pattern');
const external = process.argv[6] === 'external';
const adapter = process.argv[7];
if (external && !adapter) throw Error('Expected UQL executor module');
const filter = new RegExp(pattern);
const questions = globSync('exam/questions/D[1-6]/D?-???.md')
  .filter(file => filter.test(basename(file, '.md'))).sort();
if (!questions.length) throw Error('No questions selected');
mkdirSync(out, { recursive: !external, mode: 0o700 });
const context = {
  epochMillis: Date.parse(process.env.REFERENCE_NOW ?? '2026-12-25T08:00:00Z'),
  timeZone: process.env.REFERENCE_ZONE ?? 'Asia/Shanghai',
};
const json = data => JSON.stringify(data, (_, v) =>
  typeof v === 'bigint' ? String(v) : v instanceof Map ? Object.fromEntries(v) : v);

// Capture the actual page and count passed to the driver, including pivot SQL.
async function openHost(dialect, driver) {
  const queries = [];
  const recorder = {
    read(page, count) {
      queries.push({ sql: page.sql, bindings: page.bindings, columns: page.columns });
      if (count) queries.push({ sql: count.sql, bindings: count.bindings, total: true });
      return driver.read(page, count);
    },
    close: () => driver.close(),
  };
  const host = await createIntegration({ model, dialect, checkOnly:true });
  return { host, driver, queries, dialect, recorder };
}

function normalize(result) {
  const column = name => result.columns.find(c => c.name === name);
  const decode = (value, c) => c?.wire_encoding === 'epoch_millis' && c.type === 'DateTimeUtc' && value != null
    ? new Date(value).toISOString() : value;
  const rows = result.rows.map(row => Object.fromEntries(
    Object.entries(row).map(([key, value]) => [key, decode(value, column(key))])));
  const index = result.columns.find(c => c.wire_encoding === 'epoch_millis');
  const pivot = result.pivot?.map(p => ({ ...p, index: decode(p.index, index) }));
  const overview = result.overview?.map(b => ({
    ...b,
    axis: b.axis && Object.fromEntries(Object.entries(b.axis).map(([key, v]) => [key, {
      ...v, first: decode(v.first, column(key)), last: decode(v.last, column(key)),
    }])),
    first_index: decode(b.first_index, index), last_index: decode(b.last_index, index),
  }));
  return { rows, total: result.total, overview, pivot };
}

async function run({ host, queries, driver, dialect, recorder }, src) {
  queries.length = 0;
  if (!external && driver.statements) driver.statements.length = 0;
  const results = [];
  const before = host.bridge.stats.requests;
  let stage = 'check';
  try {
    const artifact = structuredClone(host.compile(src));
    stage = 'load';
    const loaded = createExecution({dialect,[dialect.toLowerCase()]:recorder},artifact,src,host.checker.implementationId);
    const plan = loaded.program;
    if (queries.length || plan.model) throw Error('compiler or loader crossed execution boundary');
    if (artifact.format !== 'dari-js' || !artifact.executable || artifact.manifest.dialect !== dialect) throw Error('invalid JS artifact');
    if (host.bridge.stats.requests - before !== 1) throw Error('unexpected compile_program count');
    stage = 'resolve';
    const executor = {
      ...loaded.executor,
      async execute(...args) {
        const slot = results.length;
        results.push(null);
        const result = await loaded.executor.execute(...args);
        results[slot] = normalize(result);
        return result;
      },
    };
    const answer = await resolve(plan, {}, {
      model: executor, contextContractId: host.options.contextContractId, context, interactiveAnswer: true,
    });
    if (host.bridge.stats.requests - before !== 1) throw Error('unexpected proof replay during execution');
    if (results.length && !queries.length) throw Error('no SQL executed');
    stage = 'presentation';
    checkPresentation(answer.answerTree,answer.answerWidgets);
    const widgets = JSON.parse(JSON.stringify(answer.answerWidgets));
    checkPresentation(answer.answerTree,widgets);
    return { queries, results, document: answer.dataDocument, text: answer.answer, html: answer.answerHtml,
      answerTree: answer.answerTree, widgets,
      warnings: plan.warnings.map(w => w.code) };
  } catch (e) {
    return { queries, results, stage, error: e.diagnostics?.map(d => d.message).join(' | ') ?? e.message };
  }
}

const resources = [];
async function register(dialect, driver) {
  resources.push(driver);
  const session = await openHost(dialect, driver);
  resources.push(session.host);
  return session;
}
let passed = 0;
try {
  const uql = await register('Uql', external
    ? await loadUqlExecutor(adapter, { model })
    : openUqlReferenceExecutor(database));
  const sqlite = await register('Sqlite', openSqlite(database));
  if (external) console.log('External UQL executor', basename(adapter));
  for (const file of questions) {
    const id = basename(file, '.md');
    const src = readFileSync(file.replace(/\.md$/, '.dari'), 'utf8');
    const [a, b] = await Promise.all([run(sqlite, src), run(uql, src)]);
    const problems = [];
    for (const [dialect, r] of [['SQLite', a], ['UQL', b]]) {
      if (r.warnings?.length) problems.push(`${dialect} warnings ${r.warnings.join(', ')}`);
      if (r.error) problems.push(`${dialect} ${r.stage} ${r.error.slice(0, 200)}`);
    }
    if (!problems.length) {
      if (!isDeepStrictEqual(JSON.parse(json(a.results)), JSON.parse(json(b.results)))) problems.push('result mismatch');
      if (a.document !== b.document) problems.push('document mismatch');
      for (const key of ['answerTree','widgets']) {
        if (!isDeepStrictEqual(a[key],b[key])) problems.push(`${key} mismatch`);
      }
      for (const key of ['text','html']) {
        if (typeof a[key] !== 'string' || a[key] !== b[key]) problems.push(`${key} mismatch`);
      }
    }
    if (process.env.REFERENCE_BASELINE) {
      const baseline = JSON.parse(readFileSync(join(process.env.REFERENCE_BASELINE,id+'.json'),'utf8'));
      if (!isDeepStrictEqual(context,baseline.context)) problems.push('baseline context mismatch');
      for (const [dialect,result] of [['sqlite',a],['uql',b]]) {
        const current = JSON.parse(json(result));
        for (const key of ['queries','results','document','text','html','warnings']) {
          if (!isDeepStrictEqual(current[key],baseline[dialect][key])) problems.push(`${dialect} baseline ${key} mismatch`);
        }
      }
    }
    writeFileSync(join(out, id + '.json'), json({ context, sqlite: a, uql: b, externalExecutor: external ? basename(adapter) : undefined }), { mode: 0o600 });
    console.log(id, problems.join(' | ') || 'OK', a.queries.length, b.queries.length);
    if (!problems.length) passed++;
  }
} finally {
  await Promise.all(resources.map(async resource => resource.close()));
}
console.log(`${passed}/${questions.length}`);
if (passed !== questions.length) process.exitCode = 1;
