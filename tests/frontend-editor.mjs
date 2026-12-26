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
 const query='# 中文 🧭\r\ndata rows=query! {from(ic::NETWORK_DEVICE as d) |> project({name:d.name}) |> order_by(asc($.name)) |> top(1)};';
 const source=query+'\nanswer tree! {Answer [Table(data=rows)]};';
 const doc=open(source);
 assert.deepEqual(diagnostics,[]);
 assert.ok(doc.program.references.some(r=>r.at===source.indexOf('d.name')&&r.symbol==='ic::NETWORK_DEVICE.name'));
 assert.ok(doc.program.treeNodes.some(n=>n.at===source.indexOf('Table')&&n.contract));
 for(const word of ['name})','Table','rows)']){
  const hover=server.handle('textDocument/hover',{textDocument:{uri},position:positionAt(source,source.indexOf(word))});
  assert.ok(hover?.contents,word);
 }
 assert.ok(open(query).program.bindings.has('rows'));
 const broken='# 中文 🧭\ndata x = ;';
 open(broken);
 assert.deepEqual(diagnostics[0].range.start,positionAt(broken,broken.indexOf(';')));
 const draft='data row = {n:1}; data result = row.;';
 open(draft);
 const completion=server.handle('textDocument/completion',{textDocument:{uri},position:positionAt(draft,draft.indexOf('row.')+4)});
 assert.ok(completion.items.some(i=>i.label==='n'),JSON.stringify(completion));
}
