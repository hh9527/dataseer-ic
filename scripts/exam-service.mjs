import {createServer} from 'node:http';
import {existsSync, mkdirSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync} from 'node:fs';
import {basename, join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {createExamRuntime, sessionName, waitForItems} from '../vendors/dari/packages/dsh/dsh-plugin-exam/src/runtime.ts';
import {DshPort, connect} from '../vendors/dari/packages/dsh/dsh-plugin-exam/src/dsh-port.ts';
import {runDecisions} from '../vendors/dari/packages/dsh/dsh-plugin-exam/src/decisions.ts';
import {taskPlan} from '../vendors/dari/packages/dsh/dsh-plugin-exam/src/questions.ts';
import {parseProfile} from '../vendors/dari/packages/dsh/dsh-plugin-exam/src/profile.ts';
import {renderReport} from '../vendors/dari/packages/dsh/dsh-plugin-exam/src/report.ts';

const deployment = process.argv[2];
const exam = fileURLToPath(new URL('../exam/', import.meta.url));
const profile = parseProfile(readFileSync(join(exam, 'profiles/dari.json'), 'utf8'));
const address = URL.parse(readFileSync(join(deployment, 'dsh/token'), 'utf8').trim());
if (!address || !['localhost', '127.0.0.1', '[::1]'].includes(address.hostname)
    || address.port !== basename(deployment) || !address.searchParams.get('token')) {
  throw Error('考生登录链接无效或与本机端口不匹配');
}
const credentials = await connect(address);
const initial = existsSync('state.json') ? JSON.parse(readFileSync('state.json', 'utf8')) : null;
if (initial && (initial.version !== 1 || !initial.state)) throw Error('无法读取考官进度版本');
const runtime = createExamRuntime({
  port: new DshPort(() => credentials), initial: initial?.state, checkpoint,
});

function save(path, text) {
  writeFileSync(path + '.new', text, {mode: 0o600, flush: true});
  renameSync(path + '.new', path);
}

function checkpoint() {
  save('state.json', JSON.stringify({version: 1, state: runtime.snapshot()}));
}

async function request(method, path, name, payload) {
  const {code, body} = await runtime.dispatch(method, path, name, payload);
  if (code >= 400) throw Error(body.error);
  return body;
}

function task(name) {
  if (name === '_OPENING') return {name, path: '开场白.md'};
  const match = /^([A-Z]+\d*)-\d+$/.exec(name);
  if (!match) throw Error('请使用正式题号或 _OPENING');
  return {name, path: 'questions/' + match[1] + '/' + name + '.md'};
}

function decision(command, args) {
  const [name, id, value] = args;
  if (command === 'wait' && args.length <= 1) return {timeout: Number(name ?? 60)};
  if (command === 'advance' && args.length) return {decides: Object.fromEntries(args.map(key => [key, {kind: 'Advance'}]))};
  if (command === 'answer' && args.length === 3) return {decides: {[name]: {
    kind: 'AnswerClarificationRequest', items: [{item_id: id, answers: JSON.parse(value)}],
  }}};
  if (command === 'approve' && args.length === 3) return {decides: {[name]: {kind: 'Approve', item_id: id, decision: value}}};
  if (command === 'decide' && args.length === 1) return JSON.parse(name);
  throw Error('命令或参数错误，参见 help');
}

// 只串行化写操作。等待考生时其他终端仍可提交决策。
let writes = Promise.resolve();
function serialize(fn) {
  const result = writes.then(fn);
  writes = result.catch(() => {});
  return result;
}

async function execute({command, args}, signal) {
  if (!Array.isArray(args) || args.some(arg => typeof arg !== 'string')) throw Error('参数须为字符串数组');
  const [name, ...rest] = args;
  if (command === 'list' && !args.length) {
    const {sessions} = await request('GET', '/sessions');
    const states = new Map(runtime.snapshot().sessions);
    return {sessions: sessions.map(session => {
      const {position, context, plan, unconfirmedPrompt, queueFinished} = states.get(session.name);
      return {...session, context, remaining: plan.slice(position + 1).map(q => q.task_id),
        retryAdvance: Boolean(unconfirmedPrompt), finished: queueFinished && position + 1 === plan.length};
    })};
  }
  if (command === 'report') {
    const names = args.length ? [...new Set(args)] : runtime.snapshot().sessions.map(([key]) => key);
    const rows = [];
    for (const session of names) {
      const report = await request('GET', '/report', session, {profile});
      rows.push(...report.rows.map(row => ({...row, session})));
    }
    if (!rows.length) throw Error('尚无可统计的答卷');
    const path = join(process.cwd(), 'exam-' + Date.now() + '.md');
    save(path, renderReport(rows, profile, 'profiles/dari.json'));
    return {path, questions: rows.length};
  }
  if (['create', 'attach', 'enqueue'].includes(command)) {
    sessionName(name);
    return serialize(async () => {
      signal.throwIfAborted();
      let result;
      if (command === 'enqueue' && rest.length) {
        const plan = taskPlan(exam, rest.map(task));
        result = await request('POST', '/enqueue-tasks', name, {plan});
      } else if (command === 'attach' && rest.length === 1) {
        result = await request('POST', '/attach', name, {sessionId: rest[0]});
      } else if (command === 'create' && !rest.length) {
        if (runtime.snapshot().sessions.some(([key]) => key === name)) throw Error('会话名已存在');
        const cwd = join(deployment, 'exam_ws', name);
        mkdirSync(cwd, {recursive: true});
        if (realpathSync(cwd) !== join(realpathSync(deployment), 'exam_ws', name)) throw Error('工作区不能经符号链接跳转');
        result = await request('POST', '/new-session', name, {cwd, title: name, agentPreset: profile.agentPreset});
      } else throw Error('参数错误，参见 help');
      checkpoint();
      return {name, ...result};
    });
  }

  const spec = decision(command, args);
  if (!spec || typeof spec !== 'object' || Array.isArray(spec) ||
      Object.keys(spec).some(key => !['decides', 'timeout'].includes(key))) throw Error('decide 接受 decides 和 timeout');
  const {decides = {}, timeout = 0} = spec;
  if (!Number.isFinite(timeout) || timeout < 0 || timeout > 300) throw Error('timeout 须在 0 至 300 秒之间');
  if (!decides || Array.isArray(decides) || typeof decides !== 'object') throw Error('decides 须为以会话名为键的对象');
  for (const item of Object.values(decides)) {
    if (item?.kind === 'Approve' && (!item.item_id || !['Allow', 'Reject'].includes(item.decision))) {
      throw Error('审批需要待办 ID 和 Allow 或 Reject');
    }
  }
  const submit = () => runDecisions({decides, timeout: 0, request, wait: () => ({})});
  const result = Object.keys(decides).length ? await serialize(async () => {
    signal.throwIfAborted();
    const receipt = await submit();
    checkpoint();
    return receipt;
  }) : await submit();
  const next = await waitForItems(result.status === 'failed' ? 0 : timeout, runtime.pending, signal);
  return {...next, ...result};
}

const stop = new AbortController();
const server = createServer(async (req, res) => {
  const client = new AbortController();
  res.on('close', () => client.abort());
  try {
    let body = '';
    req.setEncoding('utf8');
    for await (const chunk of req) {
      body += chunk;
      if (body.length > 1024 * 1024) throw Error('命令过长');
    }
    const result = await execute(JSON.parse(body), AbortSignal.any([client.signal, stop.signal]));
    res.writeHead(result.status === 'failed' ? 409 : 200).end(JSON.stringify(result));
  } catch (error) {
    res.writeHead(400).end(JSON.stringify({error: error.message}));
  }
});

// just 持有独占锁，清除异常退出遗留的套接字。
rmSync('exam.sock', {force: true});
server.listen('exam.sock', () => console.log('考官已就绪'));
async function shutdown() {
  if (stop.signal.aborted) return;
  stop.abort();
  server.close();
  await writes;
  checkpoint();
  runtime.close();
}
process.on('SIGTERM', shutdown);
process.on('SIGINT', shutdown);
