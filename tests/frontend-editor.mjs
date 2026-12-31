import assert from 'node:assert/strict';
import {LanguageServer} from '../vendors/dari/packages/dari/src/lsp/server.ts';
import {positionAt} from '../vendors/dari/packages/dari/src/lsp/protocol.ts';
export function testEditor(compiler){
 const uri='file:///draft.dari';
 let diagnostics,version=0;
 const server=new LanguageServer(compiler,(_,message)=>{diagnostics=message.diagnostics});
 const open=text=>{
  const requests=compiler.bridge.stats.requests;
  server.handle('textDocument/didOpen',{textDocument:{uri,text,version:++version}});
  assert.equal(compiler.bridge.stats.requests,requests+1);
  return server.documents.get(uri);
 };
 const query='// 中文 🧭\r\ndata rows=query! {from(ic::NETWORK_DEVICE as d) |> project({name:d.name}) |> order_by(asc($.name)) |> top(1)};';
 const source=query+'\nanswer tree! {Answer [Table(data=rows)]};';
 const doc=open(source);
 assert.deepEqual(diagnostics,[]);
 assert.ok(doc.summary.references.some(r=>r.at===source.indexOf('d.name')&&r.symbol==='ic::NETWORK_DEVICE.name'));
 assert.ok(doc.summary.treeNodes.some(n=>n.at===source.indexOf('Table')&&n.contract));
 for(const word of ['name})','Table','rows)']){
  const hover=server.handle('textDocument/hover',{textDocument:{uri},position:positionAt(source,source.indexOf(word))});
  assert.ok(hover?.contents,word);
 }
 assert.ok(open(query).summary.declarations.has('rows'));
 for(const [bad,word,code] of [
  [source.replace('d.name','d.missing'),'d.missing','unknown-model-member'],
  [source.replace('$.name','$.missing'),'$.missing','unknown-projected-column'],
  [source.replace('$.name','d.name'),'d.name','relation-scope'],
 ]){
  open(bad);
  assert.equal(diagnostics.length,1,JSON.stringify(diagnostics));
  const [d]=diagnostics,at=bad.lastIndexOf(word);
  assert.equal(d.code,code,JSON.stringify(d));
  assert.deepEqual(d.range,{start:positionAt(bad,at),end:positionAt(bad,at+word.length)},JSON.stringify(d));
  assert.doesNotMatch(d.message,/@model-diag/);
  assert.match(d.message,/原因：.*修复建议：/s);
  assert.throws(()=>compiler.checkSummary(bad),e=>e.diagnostics.length===1&&e.diagnostics[0].expression===word&&e.diagnostics[0].stage==='model');
 }
 for(const [scan,member] of [
  ['from(ic::NETWORK_DEVICE as d)','name'],
  ['from_union!(ic::AbstractDevice + ic::IsManaged, ic::ALL_DEVICES as d)','unified_status'],
 ]){
  const draft=`// 中文 🧭\r\ndata rows=query! {${scan} |> project({v:d.})};`;
  const partial=open(draft);
  const before=compiler.bridge.stats.requests;
  const result=server.handle('textDocument/completion',{textDocument:{uri},position:positionAt(draft,draft.lastIndexOf('d.')+2)});
  assert.equal(compiler.bridge.stats.requests,before);
  assert.ok(result.items.some(i=>i.label===member),JSON.stringify([scan,partial.sourceHints?.size,result.items.slice(0,5)]));
 }
 const expired=query.replace('asc($.name)','asc(d.)');
 open(expired);
 const beforeExpired=compiler.bridge.stats.requests;
 const none=server.handle('textDocument/completion',{textDocument:{uri},position:positionAt(expired,expired.lastIndexOf('d.')+2)});
 assert.deepEqual(none.items,[]);
 assert.equal(compiler.bridge.stats.requests,beforeExpired);
 const broken='// 中文 🧭\ndata x = ;';
 open(broken);
 assert.deepEqual(diagnostics[0].range.start,positionAt(broken,broken.indexOf(';')));
 const draft='data row = {n:1}; data result = row.;';
 const partial=open(draft);
 assert.equal(partial.summary,undefined);
 assert.ok(partial.partialTypes.get('row').fields.n);
 const before=compiler.bridge.stats.requests;
 const completion=server.handle('textDocument/completion',{textDocument:{uri},position:positionAt(draft,draft.indexOf('row.')+4)});
 assert.ok(completion.items.some(i=>i.label==='n'),JSON.stringify(completion));
 assert.equal(compiler.bridge.stats.requests,before);
 const unfinished=query+'\nanswer tree! {Answer [Table(data=rows,spec={columns:[$.]})]};';
 const recovered=open(unfinished);
 assert.equal(recovered.summary,undefined);
 assert.ok(recovered.partialTypes.get('rows').inner.fields.name);
 const columns=server.handle('textDocument/completion',{textDocument:{uri},position:positionAt(unfinished,unfinished.lastIndexOf('$.')+2)});
 assert.deepEqual(columns.items.map(i=>i.label),['name']);
}
