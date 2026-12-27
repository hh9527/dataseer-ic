import assert from 'node:assert/strict';

export function checkTable(payload, fetched) {
  assert.ok(payload && Array.isArray(payload.columns) && Array.isArray(payload.rows), 'missing tablePayload');
  assert.deepEqual(Object.keys(payload).sort(), ['columns','rows']);
  for (const column of payload.columns) {
    assert.equal(typeof column.label, 'string');
    assert.ok(Object.keys(column).every(k => ['label','align'].includes(k)));
    if (column.align !== undefined) assert.equal(column.align, 'right');
  }
  assert.equal(payload.rows.length, fetched);
  for (const row of payload.rows) {
    assert.ok(Array.isArray(row) && row.every(cell => typeof cell === 'string'));
    assert.equal(row.length, payload.columns.length);
  }
}

// 在执行端使用 viewId 和实例键，在签名交付端额外要求已激活的实例身份。
export function checkPresentation(tree, widgets, delivered = false) {
  assert.ok(Array.isArray(tree), 'missing answerTree');
  assert.ok(Array.isArray(widgets), 'missing answerWidgets');
  assert.deepEqual(JSON.parse(JSON.stringify(tree)),tree,'answerTree must round-trip through JSON');
  const ids = [], views = new Set(), instances = new Set();
  function visit(node) {
    if (typeof node === 'string') return;
    assert.ok(node && typeof node === 'object' && !Array.isArray(node));
    assert.ok(Object.keys(node).every(k => ['kind','props','children','widgetId'].includes(k)));
    assert.ok(typeof node.kind === 'string' && node.kind && node.kind !== 'Answer');
    if ('props' in node) {
      assert.ok(node.props && typeof node.props === 'object' && !Array.isArray(node.props));
      for (const [name,value] of Object.entries(node.props)) {
        assert.ok(['id','class','lang','title','data-oks-shrink','cols','label','note','href','text','ref','src'].includes(name),name);
        assert.equal(typeof value,name === 'cols' ? 'number' : 'string',name);
      }
    }
    if (node.kind === 'Widget') {
      assert.ok(typeof node.widgetId === 'string' && node.widgetId);
      ids.push(node.widgetId);
    } else assert.ok(!('widgetId' in node));
    if ('children' in node) {
      assert.ok(Array.isArray(node.children));
      node.children.forEach(visit);
    }
  }
  tree.forEach(visit);
  assert.equal(new Set(ids).size,ids.length,'duplicate Widget reference');
  assert.deepEqual(ids.sort(),widgets.map(w=>w.widgetId).sort(),'active widgets differ from tree');
  for (const w of widgets) {
    assert.ok(typeof w.caption === 'string' && w.caption.length,`missing caption ${w.widgetId}`);
    assert.ok(!('tableHtml' in w));
    assert.ok(typeof w.viewId === 'string' && w.viewId);
    const view=JSON.stringify([w.viewId,w.instanceKey??null]);
    assert.ok(!views.has(view),`duplicate view ${view}`);
    views.add(view);
    if (delivered && w.interactive === 'viewport') {
      assert.ok(typeof w.instanceId === 'string' && w.instanceId && !instances.has(w.instanceId));
      instances.add(w.instanceId);
      assert.equal(w.revision,0);
    }
    if (w.component === 'table') checkTable(w.tablePayload,w.fetched);
    else {
      assert.equal(w.component,'chart');
      assert.ok(w.chartPayload && !w.tablePayload);
    }
  }
}
