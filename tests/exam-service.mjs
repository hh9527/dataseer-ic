import assert from 'node:assert/strict';
import {createServer} from 'node:http';
import {createHash} from 'node:crypto';
import {execFile, spawn} from 'node:child_process';
import {promisify} from 'node:util';
import {once} from 'node:events';
import {setTimeout as sleep} from 'node:timers/promises';
import {mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync} from 'node:fs';
import {join} from 'node:path';

const prompts = [], events = [];
let pending, socket;
function record(type, data) {
  events.push({event: {type, seq: events.length + 1, time: Date.now(), data}});
}
const server = createServer(async (req, res) => {
  if (req.url.startsWith('/?token=')) return res.writeHead(200, {'set-cookie': 'test=yes'}).end();
  assert.equal(req.headers.cookie, 'test=yes');
  if (req.url === '/') return res.end();
  let text = '';
  for await (const chunk of req) text += chunk;
  const {method, payload: {args}} = JSON.parse(text);
  const ok = value => res.end(JSON.stringify({result: {ok: true, value}}));
  switch (method) {
    case 'session/create': return ok({sessionId: 'mock'});
    case 'session/rename': return ok({title: args.request.title});
    case 'session/state': return ok({cursor: events.length, running: Boolean(pending)});
    case 'session/prompt':
      prompts.push(args.request.content[0].text);
      record('turn/start', {});
      record('user/message', {source: {rpcId: args.request.requestId}});
      if (prompts.length === 1) record('turn/end', {reason: {kind: 'completed'}});
      else {
        pending = {type: 'waterfall', event: 'user-questions/request', agentId: 'mock',
          eventId: 'ask', request: {questions: [{id: 'scope', question: '范围？'}]}};
        send(pending);
      }
      return ok({});
    case '$events/result':
      assert.equal(args.eventId, pending.eventId);
      if (pending.eventId === 'ask') {
        assert.equal(args.outcome.value.answers[0].custom, '容量按 MB 刻度，1 TB = 1000000 MB');
        pending = {type: 'waterfall', event: 'approval/request', agentId: 'mock',
          eventId: 'approve', request: {toolName: 'edit', reason: '确认'}};
        send(pending);
        return ok({});
      }
      assert.equal(args.outcome.value, 'rejected');
      pending = null;
      record('turn/end', {reason: {kind: 'completed'}});
      return ok({});
    case 'session/wait':
      return ok({reason: pending ? 'input-required' : 'idle', state: {cursor: events.length},
        output: {records: [{event: {data: {content: '已完成'}}}]}});
    case 'session/events': return ok({cursor: events.length, records: events});
    default: assert.fail(method);
  }
});

// 只需发送短文本帧，重连时重放当前待办。
function send(value) {
  const body = Buffer.from(JSON.stringify({value}));
  const header = body.length < 126 ? [129, body.length] : [129, 126, 0, body.length];
  socket.write(Buffer.concat([Buffer.from(header), body]));
}
server.on('upgrade', (req, client) => {
  socket = client;
  const accept = createHash('sha1').update(req.headers['sec-websocket-key'] +
    '258EAFA5-E914-47DA-95CA-C5AB0DC85B11').digest('base64');
  client.write('HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ' + accept + '\r\n\r\n');
  client.once('data', () => {
    send({type: 'ready', clientId: 'client'});
    if (pending) send(pending);
    client.once('data', () => client.end());
  });
});
server.listen(0, '127.0.0.1');
await once(server, 'listening');
const port = String(server.address().port);
const root = mkdtempSync(join(process.env.TMPDIR, 'exam-test-'));
const dir = join(root, port);
mkdirSync(join(dir, 'dsh'), {recursive: true});
writeFileSync(join(dir, 'dsh/token'), 'http://127.0.0.1:' + port + '/?token=test');
const env = {...process.env, DEPLOY_ROOT: root};
const cli = async (...args) => {
  const {stdout} = await promisify(execFile)('just', ['exam', port, ...args], {env, timeout: 10000});
  return JSON.parse(stdout);
};
const service = spawn('just', ['exam-service', port], {env, detached: true, stdio: ['ignore', 'pipe', 'inherit']});
let ready = 0;
service.stdout.setEncoding('utf8').on('data', chunk => { if (chunk.includes('考官已就绪')) ready++; });
async function started(count) {
  for (let i = 0; i < 100 && ready < count; i++) await sleep(100);
  assert.equal(ready, count);
}
try {
  await started(1);
  await cli('create', 's');
  await assert.rejects(cli('create', 's'));
  await assert.rejects(cli('enqueue', 's', 'D2-014', '../invalid'));
  assert.equal((await cli('enqueue', 's', '_OPENING', 'D2-014')).queued, 2);
  await assert.rejects(cli('decide', '{"items":{"s":{"kind":"Follow"}}}'), {stdout: /decides/});
  await cli('decide', '{"decides":{"s":{"kind":"Follow"}}}');
  const waiting = cli('wait', '4');
  await sleep(250);
  await cli('advance', 's');
  assert.equal((await waiting).pending[0].kind, 'Completed');
  assert.equal(prompts[0], readFileSync('exam/开场白.md', 'utf8').trim());
  await cli('advance', 's');
  assert.equal((await cli('wait', '4')).pending[0].kind, 'Clarification');
  assert.doesNotMatch(prompts[1], /可澄清点|考核要点/);
  writeFileSync(join(dir, 'exam-service/.ctrl'), 'restart');
  await started(2);
  const [item] = (await cli('wait', '4')).pending;
  assert.equal(item.context.task_id, 'D2-014');
  await assert.rejects(cli('answer', 's', 'stale', '{}'));
  await assert.rejects(cli('answer', 's', item.item_id, '{"scope":"自行决定"}'));
  await cli('answer', 's', item.item_id, '{"scope":["p0"]}');
  const approval = (await cli('wait', '4')).pending[0];
  assert.equal(approval.kind, 'Approval');
  await assert.rejects(cli('approve', 's', approval.item_id, 'Maybe'));
  await cli('approve', 's', approval.item_id, 'Reject');
  assert.equal((await cli('wait', '4')).pending[0].reply, '已完成');
  assert.equal((await cli('advance', 's')).decisions[0].progress, 'finished');
  assert.equal((await cli('report')).questions, 1);
  assert.equal(prompts.length, 2);
  console.log('exam-service passed');
} finally {
  if (service.exitCode === null) process.kill(-service.pid, 'SIGTERM');
  if (service.exitCode === null) await once(service, 'exit');
  socket?.destroy();
  server.close();
  rmSync(root, {recursive: true, force: true});
}
