import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import {check} from '../vendors/dari/packages/dari-core/src/index.ts';
import {infoContracts} from '../vendors/dari/packages/dari-model/src/dari-info-contract.ts';
import {openModel} from '../vendors/dari/packages/dari-model/src/telora-model.ts';

const artifact = process.argv[2];
assert.ok(artifact, 'Pass the path to ic-model.wasm');
const bridge = await openModel(artifact);
const db = new DatabaseSync(':memory:');

function query(body) {
    let plan;
    const checker = {
        ...bridge.model,
        check_type(intent, encoded) {
            const checked = bridge.model.check_type(intent, encoded);
            plan = checked.plan;
            return checked;
        }
    };
    check('data rows = query_remote! { ' + body + ' }; answer tree! { Answer [Table(data=rows)] };', checker);
    const {sql, bindings} = bridge.bind(plan, []);
    return db.prepare(sql).all(...bindings).map(row => ({...row}));
}

try {
    db.exec(`
        CREATE TABLE EntPonElement (id TEXT, classification TEXT, createTime INTEGER);
        INSERT INTO EntPonElement (id, classification) VALUES ('olt', 'ne.category.olt'), ('onu', 'ne.category.pon.onu');
        CREATE TABLE PonDeviceKPI (resId TEXT, ts TEXT);
        INSERT INTO PonDeviceKPI VALUES ('olt', '2026-12-01T00:00:00Z'), ('onu', '2026-12-01T00:00:00Z'),
            ('missing', '2026-12-01T00:00:00Z');
        CREATE TABLE HuaweiStorageDevice (id TEXT);
        CREATE TABLE FCSwitchDevice (id TEXT);
        CREATE TABLE EnterpriseNetworkLTP (id TEXT);
        INSERT INTO HuaweiStorageDevice VALUES ('olt');
        INSERT INTO FCSwitchDevice VALUES ('olt');
        INSERT INTO EnterpriseNetworkLTP VALUES ('olt');
        CREATE TABLE EnterprisePhysicalLink (id TEXT, aNeResId TEXT, zNeResId TEXT, aPortDn TEXT, zPortDn TEXT);
        INSERT INTO EnterprisePhysicalLink VALUES ('a', 'olt', NULL, 'olt', NULL),
            ('z', NULL, 'olt', NULL, 'olt'), ('both', 'olt', 'olt', 'olt', 'olt'),
            ('neither', NULL, NULL, NULL, NULL);
    `);

    const count = ' |> group_by({}) |> project({n:count()})';
    assert.deepEqual(query('let o = from(ic::PON_OLT); let k = from(ic::PON_DEVICE_KPI); ' +
        'o |> exists(ic::pon_device_has_kpi, o, k, True)' + count), [{n:1}]);

    const kpi = 'let k = from(ic::PON_DEVICE_KPI); let o = from(ic::PON_OLT); ';
    const counts = ' |> group_by({}) |> project({total:count(),matched:count(o.pon_id)})';
    assert.deepEqual(query(kpi + 'k |> connect(allow_none(ic::pon_device_has_kpi), o, k)' + counts),
        [{total:3,matched:1}]);
    assert.deepEqual(query(kpi + 'k |> connect(deny_none(ic::pon_device_has_kpi), o, k)' + counts),
        [{total:1,matched:1}]);
    assert.throws(() => query(kpi + 'k |> connect(ic::pon_device_has_kpi, o, k)' + counts),
        /choose allow_none or deny_none/);

    assert.deepEqual(query('let o = from(ic::PON_OLT); let g = o |> group_by({role:deny_none(o.pon_class)}); ' +
        'let p = g |> project({role:g.role,n:count()}); p |> order_by(desc(p.n)) |> top(3)'),
        [{role:'Olt',n:1}]);

    for (const [dataset, prefix] of [
        ['PON_OLT', 'pon_device'], ['STORAGE_DEVICE', 'storage_device'],
        ['FC_SWITCH', 'fc_switch'], ['NETWORK_PORT', 'network_port']
    ]) {
        const declarations = 'let l = from(ic::PHYSICAL_LINK); let p = from(ic::' + dataset + '); ';
        const suffix = ' |> project({id:l.physical_link_id}) |> order_by(asc(l.physical_link_id)) |> top(10)';
        const a = query(declarations + 'l |> exists(ic::' + prefix + '_at_link_a_end, p, l, True)' + suffix);
        const z = query(declarations + 'l |> exists(ic::' + prefix + '_at_link_z_end, p, l, True)' + suffix);
        const both = query(declarations + 'l |> exists(ic::' + prefix + '_attached_link, l, p, True)' + suffix);
        assert.deepEqual(a.map(row => row.id), ['a', 'both']);
        assert.deepEqual(z.map(row => row.id), ['both', 'z']);
        assert.deepEqual(both.map(row => row.id), [...new Set([...a, ...z].map(row => row.id))].sort());
    }

    const info = infoContracts(bridge.model, [{id:'olt',kind:'Dataset',dataset:'pon_olt_role'}]).olt;
    assert.ok(info.members.some(member => member.symbol === 'pon_class'));
    assert.ok(info.inheritedRelations.some(relation =>
        relation.from === 'ic::PON_OLT' && relation.symbol === 'ic::pon_device_has_kpi'));
    console.log('Virtual subset members, dimensions and relation cardinality, and four A/Z alternatives passed');
} finally {
    db.close();
    await bridge.close();
}
