// 读取 test-frontend-sql 全量快照。驱动只暴露模板与绑定，内联仅模拟发送长度。
import { globSync, readFileSync } from 'node:fs';
import { basename, join } from 'node:path';

const limit = 64_000;

function literal(value) {
  if (value === null) return 'NULL';
  if (typeof value === 'boolean') return value ? 'TRUE' : 'FALSE';
  if (Number.isFinite(value)) return String(value);
  if (typeof value === 'string') return `'${value.replaceAll('\\', '\\\\').replaceAll("'", "''")}'`;
  throw Error('不支持的绑定值类型');
}

export function measure(sql, bindings) {
  if (typeof sql !== 'string' || !sql.trim() || !Array.isArray(bindings)) throw Error('缺少模板或绑定数组');
  const template = [...sql].length;
  let inline = template, index = 0;
  for (let i = 0; i < sql.length; i++) {
    const c = sql[i];
    if (c === "'" || c === '"' || c === '`') {
      while (++i < sql.length) {
        if (sql[i] === '\\') i++;
        else if (sql[i] === c) {
          if (sql[i + 1] !== c) break;
          i++;
        }
      }
      if (i >= sql.length) throw Error('引号未闭合');
    } else if (sql.startsWith('--', i)) {
      while (i < sql.length && sql[i] !== '\n' && sql[i] !== '\r') i++;
    } else if (sql.startsWith('/*', i)) {
      const end = sql.indexOf('*/', i + 2);
      if (end < 0) throw Error('注释未闭合');
      i = end + 1;
    } else if (c === '?') {
      if (index >= bindings.length) throw Error(`缺少第 ${index + 1} 个绑定`);
      inline += [...literal(bindings[index++])].length - 1;
    }
  }
  if (index !== bindings.length) throw Error(`占位符 ${index} 个，绑定 ${bindings.length} 个`);
  return { template, inline };
}

export function audit(ids, load, expected) {
  const failures = [];
  let queries = 0, templates = 0, inlines = 0, maxTemplate = 0, maxInline = 0;
  if (!ids.length) throw Error('未找到参考题');
  for (const id of ids) {
    const { uql } = load(id);
    if (!Array.isArray(uql?.queries) || 'error' in uql) throw Error(`${id} UQL 快照无效或执行失败`);
    for (const [i, query] of uql.queries.entries()) {
      const location = `${id} #${i + 1} ${query?.total ? '计数' : '数据'}`;
      let lengths;
      try { lengths = measure(query?.sql, query?.bindings); }
      catch (error) { throw Error(`${location} ${error.message}`); }
      const { template, inline } = lengths;
      queries++;
      maxTemplate = Math.max(maxTemplate, template);
      maxInline = Math.max(maxInline, inline);
      if (template > limit) templates++;
      if (inline > limit) inlines++;
      if (template > limit || inline > limit) {
        failures.push(`${location} 绑定 ${query.bindings.length} 模板 ${template} 模拟内联 ${inline} 超出 ${Math.max(template, inline) - limit} 字符`);
      }
    }
  }
  if (queries !== expected) throw Error(`预期 ${expected} 条 UQL，实际 ${queries} 条`);
  const summary = `${ids.length} 题 ${queries} 条 UQL，限 ${limit} 字符，模板最大 ${maxTemplate} 超限 ${templates} 条，模拟内联最大 ${maxInline} 超限 ${inlines} 条`;
  return { failures, summary };
}

if (import.meta.main) {
  const [, , directory, expected] = process.argv;
  const ids = globSync('exam/questions/D[1-6]/D?-???.md').map(file => basename(file, '.md')).sort();
  const { failures, summary } = audit(ids, id => {
    try { return JSON.parse(readFileSync(join(directory, `${id}.json`), 'utf8')); }
    catch { throw Error(`${id} 快照无法读取或解析`); }
  }, Number(expected));
  for (const failure of failures) console.error(failure);
  console.log(summary);
  if (failures.length) process.exitCode = 1;
}
