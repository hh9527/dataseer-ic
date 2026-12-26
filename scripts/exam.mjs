import {request} from 'node:http';
import {readFileSync} from 'node:fs';
import {join} from 'node:path';

const [root, port, command = 'help', ...args] = process.argv.slice(2);
if (command === 'help') {
  console.log(`just exam <考生端口> <命令>
  create 会话名
  attach 会话名 会话ID
  list
  enqueue 会话名 _OPENING D2-014 ...
  advance 会话名 ...
  wait [秒数]                       默认 60，0 立即返回
  answer 会话名 待办ID '{"问题ID":["p0"]}'
  approve 会话名 待办ID Allow|Reject
  decide '{"decides":{"s":{"kind":"Advance"}},"timeout":0}'
  report [会话名 ...]
JSON 参数写 - 时从标准输入读取。决策默认立即返回。`);
  process.exit(0);
}

try {
  if (!/^[1-9]\d{0,4}$/.test(port) || Number(port) > 65535) throw Error('需要有效的考生端口');
  const directory = join(root, port, 'exam-service');
  process.chdir(directory);
  if ((command === 'decide' || command === 'answer') && args.at(-1) === '-') {
    args[args.length - 1] = readFileSync(0, 'utf8');
  }
  const response = await new Promise((resolve, reject) => {
    const req = request({socketPath: 'exam.sock', method: 'POST', agent: false}, resolve);
    req.on('error', reject);
    req.end(JSON.stringify({command, args}));
  });
  let body = '';
  response.setEncoding('utf8');
  for await (const chunk of response) body += chunk;
  console.log(JSON.stringify(JSON.parse(body), null, 2));
  if (response.statusCode !== 200) process.exitCode = 1;
} catch (error) {
  console.error(JSON.stringify({error: ['ENOENT', 'ECONNREFUSED'].includes(error.code)
    ? '考官服务未启动，请先运行 just exam-service <考生端口>' : error.message}));
  process.exitCode = 1;
}
