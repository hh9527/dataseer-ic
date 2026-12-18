import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {check} from '../vendors/dari/packages/dari-core/src/compiler.ts';
import {createIntegration} from '../vendors/dari/packages/dari-model/src/dari-integration.ts';

const [model] = process.argv.slice(2);
assert.ok(model, 'Pass the model WASM path');
const source = readFileSync(new URL('./fixtures/cpu-rank-joined-sources.dari', import.meta.url), 'utf8');

for (const dialect of ['Sqlite', 'Uql']) {
    const integration = await createIntegration({model, dialect, checkOnly:true});
    try {
        const start = performance.now();
        const program = check(source, integration.checker, integration.options);
        const ranked = program.bindings.get('ranked');
        assert.equal(ranked.result.maxRows, 3);
        assert.ok(ranked.result.keyColumns.includes('device_id'));
        const {sql} = integration.prepare(ranked.modelPlan, []);
        assert.match(sql, /ROW_NUMBER\(\) OVER \(PARTITION BY/i);
        assert.match(sql, /LIMIT 3\s*$/i);
        console.log(`${dialect}: joined CPU rank proved in ${Math.round(performance.now() - start)} ms`);
    } finally {
        await integration.close();
    }
}
