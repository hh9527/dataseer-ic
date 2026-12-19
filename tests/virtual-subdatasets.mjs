import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import {check} from '../vendors/dari/packages/dari-core/src/index.ts';
import {infoContracts} from '../vendors/dari/packages/dari-model/src/dari-info-contract.ts';
import {openModel} from '../vendors/dari/packages/dari-model/src/telora-model.ts';

const artifact = process.argv[2];
assert.ok(artifact, 'Pass the path to ic-model.wasm');
const bridge = await openModel(artifact);
const db = new DatabaseSync(':memory:');

function query(body, parameters = [], rank = false, model = bridge) {
    let plan;
    const checker = {
        ...model.model,
        check_type(intent, encoded) {
            const checked = model.model.check_type(intent, encoded);
            plan = checked.plan;
            return checked;
        }
    };
    const answer = rank ? 'Answer []' : 'Answer [Table(data=rows)]';
    check('data rows = query_remote! { ' + body + ' }; answer tree! { ' + answer + ' };', checker, {});
    const {sql, rankSql, bindings} = model.bind(plan, parameters);
    if (model !== bridge) assert.match(sql, /ROW_NUMBER\(\) OVER \(PARTITION BY .* ORDER BY .* DESC NULLS LAST\)/);
    if (rank) {
        assert.ok(rankSql);
        const placeholders = rankSql.match(/\?/g)?.length ?? 0;
        return db.prepare(rankSql).all(...bindings.slice(bindings.length - placeholders)).map(row => ({...row}));
    }
    return db.prepare(sql).all(...bindings).map(row => ({...row}));
}

try {
    db.exec(`
        CREATE TABLE EntPonElement (
            id TEXT, classification TEXT, createTime INTEGER, alias TEXT, tenantId TEXT, manufactureDate TEXT,
            name TEXT, ipAddress TEXT, mac TEXT, productName TEXT, sn TEXT, unifiedStatus TEXT, manufacturer TEXT
        );
        INSERT INTO EntPonElement (id, classification, tenantId, manufactureDate) VALUES
            ('olt', 'ne.category.olt', 'tenant-a', '2026-03-01'), ('onu', 'ne.category.pon.onu', 'tenant-a', NULL);
        CREATE TABLE PonDeviceKPI (resId TEXT, ts TEXT, nePingRespTime REAL, neContrlableRate REAL);
        INSERT INTO PonDeviceKPI (resId, ts) VALUES ('olt', '2026-12-01T00:00:00Z'), ('onu', '2026-12-01T00:00:00Z'),
            ('missing', '2026-12-01T00:00:00Z');
        CREATE TABLE EntCollaborationElement (
            id TEXT, projectId TEXT, createTime INTEGER, name TEXT, classification TEXT,
            ipAddress TEXT, mac TEXT, parentResId TEXT, productName TEXT, remark TEXT,
            sn TEXT, tenantId TEXT, version TEXT, unifiedStatus TEXT
        );
        INSERT INTO EntCollaborationElement (id, projectId, classification)
            VALUES ('device-a', 'project-a', 'Collaboration'), ('device-b', NULL, NULL);
        CREATE TABLE HuaweiStorageDevice (id TEXT, deviceType TEXT, name TEXT);
        CREATE TABLE EnterpriseNetworkLTP (id TEXT);
        INSERT INTO HuaweiStorageDevice VALUES ('olt','fcswitch','switch'),('disk','storage','disk');
        INSERT INTO EnterpriseNetworkLTP VALUES ('olt');
        CREATE TABLE EnterprisePhysicalLink (id TEXT, aNeResId TEXT, zNeResId TEXT, aPortDn TEXT, zPortDn TEXT);
        INSERT INTO EnterprisePhysicalLink VALUES ('a', 'olt', NULL, 'olt', NULL),
            ('z', NULL, 'olt', NULL, 'olt'), ('both', 'olt', 'olt', 'olt', 'olt'),
            ('neither', NULL, NULL, NULL, NULL);
    `);

    db.exec("UPDATE PonDeviceKPI SET neContrlableRate = CASE resId WHEN 'olt' THEN 70.0 WHEN 'onu' THEN 20.0 END");
    const rates = 'let k = from(ic::PonDeviceKpi::SOURCE); ';
    const threshold = 'ic::UnreachableRate(50.0)';
    assert.deepEqual(query(rates + 'k |> group_by({}) |> project({' +
        'n:count_if((k.ne_unreachable_rate > ' + threshold + ') |> unwrap_or(False))})', [50, false]), [{n:1}]);
    assert.deepEqual(query(rates + 'k |> filter((k.ne_unreachable_rate > ' + threshold +
        ') |> unwrap_or(False)) |> group_by({}) |> project({n:count()})', [50, false]), [{n:1}]);

    const count = ' |> group_by({}) |> project({n:count()})';
    const ponDates = 'let d = from(ic::PonDevice::SOURCE); ';
    const datePredicate = column => '(' + column + ' >= LocalDate("2026-01-01")) |> unwrap_or(False)';
    const dateProjection = ' |> project({day:d.manufacture_date}); ';
    const dateResult = ' |> order_by(asc(p.day)) |> top(5)';
    const beforeProjection = query(ponDates + 'let p = d |> filter(' +
        datePredicate('d.manufacture_date') + ')' + dateProjection + 'p' + dateResult, ['2026-01-01']);
    const afterProjection = query(ponDates + 'let p = d' + dateProjection +
        'let f = p |> filter(' + datePredicate('p.day') +
        '); f |> order_by(asc(f.day)) |> top(5)', ['2026-01-01', false]);
    assert.deepEqual(beforeProjection, [{day:'2026-03-01'}]);
    assert.deepEqual(afterProjection, beforeProjection);
    const collaboration = 'let d = from(ic::CollaborationDevice::SOURCE); ';
    const projectFilter = value => 'd |> filter((d.project_id == ' + value + ') |> unwrap_or(False))' + count;
    assert.deepEqual(query(collaboration + projectFilter('ic::CollaborationProjectId("project-a")'),
        ['project-a', false]), [{n:1}]);
    assert.throws(() => query(collaboration + projectFilter('"project-a"')), /Cannot compare/);
    assert.deepEqual(query('let d = from_union!(ic::AbstractDevice, [ic::CollaborationDevice::SOURCE]); ' +
        'let p = d |> project({id:d.device_id, cls:d.resource_class}); p |> order_by(asc(p.id)) |> top(5)'),
        [{id:'device-a', cls:'CollaborationTerminal'}, {id:'device-b', cls:null}]);
    assert.deepEqual(query('let o = from(ic::PonDevice::OLT); let k = from(ic::PonDeviceKpi::SOURCE); ' +
        'o |> filter(exists(ic::PON_DEVICE_HAS_KPI, o, k, True))' + count), [{n:1}]);

    const kpi = 'let k = from(ic::PonDeviceKpi::SOURCE); let o = from(ic::PonDevice::OLT); ';
    assert.deepEqual(query(kpi + 'k |> filter(!exists(ic::PON_DEVICE_HAS_KPI, o, k, True))' + count), [{n:2}]);
    const counts = ' |> group_by({}) |> project({total:count(),matched:count(o.id)})';
    assert.deepEqual(query(kpi + 'k |> connect(allow_none(ic::PON_DEVICE_HAS_KPI), o, k)' + counts),
        [{total:3,matched:1}]);
    assert.deepEqual(query(kpi + 'k |> connect(deny_none(ic::PON_DEVICE_HAS_KPI), o, k)' + counts),
        [{total:1,matched:1}]);
    assert.deepEqual(query(kpi + 'k |> connect(ic::PON_DEVICE_HAS_KPI, o, k)' + counts),
        [{total:1,matched:1}]);
    const bareWarn = check('data rows = query_remote! { ' + kpi + 'k |> connect(ic::PON_DEVICE_HAS_KPI, o, k)' + counts + ' }; answer tree! { Answer [Table(data=rows)] };', bridge.model, {});
    assert.equal(bareWarn.warnings.length, 1);
    assert.equal(bareWarn.warnings[0].code, 'optional-connect');

    db.exec("INSERT INTO PonDeviceKPI (resId, ts) VALUES ('olt', '2026-12-02T00:00:00Z')");
    const joined = kpi + 'let j = k |> connect(allow_none(ic::PON_DEVICE_HAS_KPI), o, k); ';
    assert.deepEqual(query(joined + 'let p = j |> project({owner:o.id}); ' +
        'p |> group_by({}) |> project({total:count(),matched:count(p.owner),' +
        'present:count_if(is_some(p.owner)),devices:count_distinct(p.owner)})'),
        [{total:4,matched:2,present:2,devices:1}]);

    assert.deepEqual(query('let o = from(ic::PonDevice::OLT); let g = o |> group_by({role:deny_none(o.pon_class)}); ' +
        'let p = g |> project({role:g.role,n:count()}); p |> order_by(desc(p.n)) |> top(3)'),
        [{role:'Olt',n:1}]);
    assert.deepEqual(query('let o = from(ic::PonDevice::OLT); ' +
        'o |> group_by({}) |> project({label:"OLT",n:count()})', ['OLT']),
        [{label:'OLT',n:1}]);
    assert.deepEqual(query('let o = from(ic::PonDevice::OLT); ' +
        'o |> group_by({}) |> project({share:ratio(count(), count())})'),
        [{share:1}]);

    db.exec(`
        CREATE TABLE T_CURRENT_ALARM (CSN INTEGER, MEDN TEXT, TENANTID TEXT, MECATEGORY TEXT);
        INSERT INTO T_CURRENT_ALARM VALUES
            (1, 'olt', 'tenant-a', 'EntPonElement'),
            (2, 'olt', 'tenant-b', 'EntPonElement'),
            (3, 'olt', 'tenant-a', 'FCSwitchDevice');
    `);
    assert.deepEqual(query('let a = from(ic::CurrentAlarm::SOURCE); let o = from(ic::PonDevice::OLT); ' +
        'a |> connect(deny_none(ic::ALARM_MAIN_PON_DEVICE), a, o)' +
        ' |> project({id:o.id}) |> order_by(asc(o.id)) |> top(10)'), [{id:'olt'}]);

    for (const [dataset, prefix] of [
        ['PonDevice::OLT', 'pon_device'], ['StorageDevice::SOURCE', 'storage_device'],
        ['StorageDevice::FC_SWITCH', 'storage_device'], ['NetworkPort::SOURCE', 'network_port']
    ]) {
        const declarations = 'let l = from(ic::PhysicalLink::SOURCE); let p = from(ic::' + dataset + '); ';
        const suffix = ' |> project({id:l.physical_link_id}) |> order_by(asc(l.physical_link_id)) |> top(10)';
        const a = query(declarations + 'l |> filter(exists(ic::' + prefix.toUpperCase() + '_AT_LINK_A_END, p, l, True))' + suffix);
        const z = query(declarations + 'l |> filter(exists(ic::' + prefix.toUpperCase() + '_AT_LINK_Z_END, p, l, True))' + suffix);
        const both = query(declarations + 'l |> filter(exists(ic::' + prefix.toUpperCase() + '_ATTACHED_LINK, l, p, True))' + suffix);
        assert.deepEqual(a.map(row => row.id), ['a', 'both']);
        assert.deepEqual(z.map(row => row.id), ['both', 'z']);
        assert.deepEqual(both.map(row => row.id), [...new Set([...a, ...z].map(row => row.id))].sort());
    }

    const fc = 'let f = from(ic::StorageDevice::FC_SWITCH); ';
    const firstFc = ' |> order_by(asc(f.id)) |> top(10)';
    // A base projection needs only the parent, even before an extension source exists.
    assert.deepEqual(query(fc + 'f |> project({id:f.id,name:f.name})' + firstFc), [{id:'olt',name:'switch'}]);
    db.exec(`CREATE TABLE FCSwitchDevice (id TEXT PRIMARY KEY, wwn TEXT, portNum INTEGER,
        virtualFabricId TEXT, domainId TEXT, fabricWwn TEXT);
        INSERT INTO FCSwitchDevice (id,wwn,portNum) VALUES ('olt','a',8),('disk','b',4);`);
    assert.deepEqual(query(fc + 'f |> project({id:f.id,w:f.wwn,n:f.port_num})' + firstFc), [{id:'olt',w:'a',n:8}]);
    assert.deepEqual(query(fc + 'f |> filter(deny_none(f.wwn == "a"))' + count,['a']), [{n:1}]);
    assert.throws(()=>query('let d = from_union!(ic::AbstractDevice, [ic::StorageDevice::SOURCE, ic::StorageDevice::FC_SWITCH]); d'+count),/互斥/);

    const pon = bridge.model.datasets['ic::PonDevice::SOURCE'];
    assert.deepEqual(pon.members.id.capabilities.filters, ['Eq','Ne']);
    assert.deepEqual(pon.members.pon_class.capabilities.filters, ['Eq','Ne']);
    assert.deepEqual(query('let p = from(ic::PonDevice::SOURCE); ' +
        'p |> filter(p.id != ic::PonElementById("olt"))' + count, ["olt"]), [{n:1}]);
    assert.throws(() => query('let p = from(ic::PonDevice::SOURCE); ' +
        'p |> filter(p.id != "olt")' + count), /Cannot compare ic::PonElementById and String/);
    assert.throws(() => query('let p = from(ic::PonDevice::SOURCE); ' +
        'p |> filter((p.pon_class == "Olt") |> unwrap_or(False))' + count), /Cannot compare ic::PonClass and String/);
    assert.deepEqual(query('let p = from(ic::PonDevice::SOURCE); ' +
        'p |> filter((p.pon_class != ic::PonClass::Olt) |> unwrap_or(False))' + count), [{n:1}]);

    db.exec("INSERT INTO EntPonElement (id, classification) VALUES ('unclassified', NULL)");
    const excluded = 'p.pon_class not_in [ic::PonClass::Olt]';
    for (const fallback of ['False', 'True']) {
        assert.deepEqual(query('let p = from(ic::PonDevice::SOURCE); ' +
            'p |> filter((' + excluded + ') |> unwrap_or(' + fallback + '))' + count),
            [{n: fallback === 'False' ? 1 : 2}]);
    }
    assert.throws(() => query('let p = from(ic::PonDevice::SOURCE); p |> filter(' + excluded + ')' + count),
        /Option\(Bool\)/);
    assert.deepEqual(query('let p = from(ic::PonDevice::SOURCE); ' +
        'p |> filter((!(p.pon_class == ic::PonClass::Olt)) |> unwrap_or(False))' + count), [{n:1}]);
    const rowDefault = '!((p.pon_class == ic::PonClass::Olt) |> unwrap_or(False))';
    assert.deepEqual(query('let p = from(ic::PonDevice::SOURCE); p |> filter(' + rowDefault + ')' + count,
        [false]), [{n:2}]);
    const projectedDefault = 'let a = from(ic::PonDevice::SOURCE); ' +
        'let p = a |> project({role:a.pon_class}); ' +
        'let selected = p |> filter(!((p.role == ic::PonClass::Olt) |> unwrap_or(False))); ';
    assert.deepEqual(query(projectedDefault + 'selected |> group_by({}) |> project({n:count()})',
        ['Olt', false]), [{n:2}]);
    assert.deepEqual(query('let p = from(ic::PonDevice::SOURCE); ' +
        'p |> filter(p.id == p.id && is_none(p.pon_class))' + count), [{n:1}]);
    assert.deepEqual(query('let a = from(ic::PonDevice::SOURCE); ' +
        'let p = a |> project({id:a.id, role:a.pon_class}); ' +
        'let selected = p |> filter(p.id == p.id && is_some(p.role)); ' +
        'selected |> group_by({}) |> project({n:count()})'), [{n:2}]);
    db.exec("DELETE FROM EntPonElement WHERE id = 'unclassified'");

    assert.deepEqual(query('let a = from(ic::PonDevice::SOURCE); ' +
        'let ids = a |> project({id:a.id}); ids |> count_distinct(ids.id)'), 2);

    const projectedDevices = 'let a = from(ic::PonDevice::SOURCE); let p = a |> project({id:a.id}); ';
    const renamed = projectedDevices + 'let q=p |> project({again:p.id}); ';
    assert.deepEqual(query(renamed+'q |> order_by(asc(q.again)) |> top(2)'),[{again:'olt'},{again:'onu'}]);
    assert.throws(() => query(renamed+'q'), /bound <= 500/);
    assert.throws(() => query(projectedDevices + 'p'), /bound <= 500/);
    assert.throws(() => query(projectedDevices + 'p |> order_by(asc(p.id)) |> top(501)'), /1\.\.500/);

    const group = 'let o = from(ic::PonDevice::SOURCE); let g = o |> group_by({role:deny_none(o.pon_class)}); ' +
        'let p = g |> project({role:g.role,n:count()}); ';
    assert.deepEqual(query(group + 'p |> filter(p.n >= 1) |> order_by(desc(p.n)) |> top(3)')
        .map(row => row.role).sort(), ['Olt','Onu']);
    assert.deepEqual(query(group + 'p |> filter(p.n >= 1 && (p.n == p.n || p.n > 1)) |> order_by(desc(p.n)) |> top(3)')
        .map(row => row.role).sort(), ['Olt','Onu']);
    assert.deepEqual(query(group + 'p |> filter(p.n not_in [2, 3] && !(p.n < 1)) |> count_distinct(p.role)'),
        2);
    assert.deepEqual(query(group + 'p |> filter((p.n * 2 + 1) == 3.0) |> count_distinct(p.role)'), 2);
    assert.deepEqual(query(group + 'p |> filter(p.n < 1.5) |> count_distinct(p.role)'), 2);
    assert.throws(() => query(group + 'p |> filter(p.role + 1 > 0) |> count_distinct(p.role)'),
        /ic::PonClass does not support \+ in arithmetic\s+表达式：p.role/);

    assert.deepEqual(query(group + 'p |> filter(p.n >= 2) |> filter(p.n < 5) |> order_by(desc(p.n)) |> top(3)'), []);
    assert.throws(() => query(group + 'p |> filter(p.n >= 1) |> top(1)'), /requires order_by/);
    assert.ok(Object.keys(bridge.model.relations).every(symbol => /^ic::[A-Z][A-Z0-9_]*$/.test(symbol)));

    assert.deepEqual(query(group + 'p |> filter(p.n >= 1) |> count_distinct(p.role)'), 2);
    assert.deepEqual(query(group + 'p |> filter(p.n > 1) |> count_distinct(p.role)'), 0);
    assert.deepEqual(query(group + 'let selected = p |> filter(p.n >= 1) |> distinct(); ' +
        'selected |> count_distinct(selected.role)'), 2);

    const union = 'let a = from(ic::PonDevice::OLT); let b = from(ic::PonDevice::ONU); let c = from(ic::PonDevice::OLT); ' +
        'let devices = union_all!(ic::AbstractDevice, [a, b, c]); ' +
        'let merged = devices |> project({role:devices.resource_class}); ';
    const prefilter = ' |> filter(merged.role == ic::ResourceClass::PonOlt)';
    const aggregate = ' |> group_by({}) |> project({n:count()})';
    assert.deepEqual(query(union + 'merged' + prefilter + aggregate, ["PonOlt"]), [{n:2}]);
    assert.deepEqual(query(union + 'merged |> distinct()' + prefilter + aggregate, ["PonOlt"]), [{n:1}]);

    const relativeGroup = union +
        'let g = merged |> group_by({role:merged.role}); let counts = g |> project({role:g.role,n:count()}); ' +
        'let passing = counts |> filter(counts.n >= avg(counts.n)); ' +
        'passing |> count_distinct(passing.role)';
    assert.deepEqual(query(relativeGroup), 1);

    const ranked = group + 'p |> top_per({role:p.role}, desc(p.n), 1)';
    assert.deepEqual(query(ranked +
        ' |> filter(p.n >= 1) |> filter(p.n <= 1) |> order_by(desc(p.n)) |> top(3)')
        .map(row => row.role).sort(), ['Olt', 'Onu']);
    assert.deepEqual(query(ranked + ' |> filter(p.n >= 1) |> order_by(desc(p.n))')
        .map(row => row.role).sort(), ['Olt', 'Onu']);
    assert.throws(() => query(ranked.replace('top_per', 'truncate_per') +
        ' |> filter(p.n >= 1) |> order_by(desc(p.n)) |> top(3)'),
        /Use top_per/);

    const uql = await openModel(artifact, 'Uql');
    try {
        const ranking = union + 'let g = merged |> group_by({role:merged.role}); ' +
            'let counts = g |> project({role:g.role, score:count()}); ' +
            'let selected = counts |> top_per({role:counts.role}, desc(counts.score), 1); ' +
            'selected |> order_by(desc(selected.score)) |> top(3)';
        const expected = [{role:'PonOlt', score:2}, {role:'PonOnu', score:1}];
        const sortByRole = rows => rows.sort((a, b) => a.role.localeCompare(b.role));
        assert.deepEqual(sortByRole(query(ranking)), expected);
        assert.deepEqual(sortByRole(query(ranking, [], false, uql)), expected);
    } finally {
        await uql.close();
    }

    const populations = 'let all = from(ic::PonDevice::SOURCE).as!(a) |> project({id:a.id}); ' +
        'let olt = from(ic::PonDevice::OLT).as!(b) |> project({id:b.id}); ';
    for (const [operator, id] of [['exists(olt)', 'olt'], ['!exists(olt)', 'onu']]) {
        assert.deepEqual(query(populations + 'let selected = all |> filter(' + operator +
            '); selected |> order_by(asc(selected.id)) |> top(3)'), [{id}]);
    }

    assert.deepEqual(query(populations +
        'let selected = all |> filter(exists(olt)); ' +
        'let groups = selected |> group_by({id:selected.id}); ' +
        'let counted = groups |> project({id:groups.id,n:count()}); ' +
        'counted |> order_by(asc(counted.id)) |> top(3)'), [{id:'olt',n:1}]);

    const groupedPopulation = 'let all = from(ic::PonDevice::SOURCE).as!(a) |> project({id:a.id}); ' +
        'let b = from(ic::PonDevice::OLT); let g = b |> group_by({id:b.id}); ' +
        'let counts = g |> project({olt_id:g.id,n:count()}); ';
    assert.deepEqual(query(groupedPopulation +
        'let joined = all |> connect(allow_none(counts)); joined |> order_by(asc(joined.id)) |> top(3)'),
        [{id:'olt',olt_id:'olt',n:1},{id:'onu',olt_id:null,n:null}]);
    assert.deepEqual(query(populations +
        'let joined = all |> connect(allow_none(olt)); joined |> order_by(asc(joined.id)) |> top(3)'),
        [{id:'olt'},{id:'onu'}]);
    assert.deepEqual(query('let a = from(ic::PonDevice::SOURCE); a |> group_by({}) |> project({n:count_if(a.id == a.id)})'),
        [{n:2}]);

    const info = infoContracts(bridge.model, [{id:'olt',kind:'Dataset',dataset:'pon_olt_role'}]).olt;
    assert.ok(info.members.some(member => member.symbol === 'pon_class'));
    assert.ok(info.inheritedRelations.some(relation =>
        relation.from === 'ic::PonDevice::OLT' && relation.symbol === 'ic::PON_DEVICE_HAS_KPI'));
    console.log('Virtual subset members, dimensions and relation cardinality, and four A/Z alternatives passed');
} finally {
    db.close();
    await bridge.close();
}
