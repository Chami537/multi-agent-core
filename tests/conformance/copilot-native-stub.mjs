// Native stand-in for the GitHub Copilot CLI bridge (Runner Protocol §16.2). The bridge launches it through
// MAC_CONFORMANCE_NATIVE_CMD with the exact argv it would give the real `copilot` binary, appended after the
// stub's own leading `--stub-*` options. It answers `--version` and the SDK server mode (`--headless --stdio`,
// Content-Length framed JSON-RPC) like copilot 1.0.117, and replays fixtures/copilot/<scenario>/native.stdout
// for a prompt-mode run (`--output-format json`, prompt on stdin), writing usage.json to --usage-output-file.
import { spawn } from 'node:child_process';
import { appendFileSync, existsSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const fixtures = join(dirname(fileURLToPath(import.meta.url)), 'fixtures', 'copilot');
const own = {}, argv = process.argv.slice(2);
while (argv[0]?.startsWith('--stub-')) { const key = argv.shift().slice(7); own[key] = argv.shift(); }
const out = line => process.stdout.write(`${line}\n`);
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const forever = () => new Promise(() => { setInterval(() => {}, 60_000); });
// stdout may be an asynchronous pipe: exiting before the queue drains would truncate long lines.
const exit = code => process.stdout.write('', () => process.exit(code));
const flag = name => { const i = argv.indexOf(name); return i < 0 ? undefined : argv[i + 1]; };
const log = entry => { if (own['launch-log']) appendFileSync(own['launch-log'], `${JSON.stringify({ ...entry, cwd: process.cwd(), env: Object.keys(process.env).sort(), home: process.env.HOME })}\n`); };

if (argv.includes('--version')) {
  if (own.version === 'none') process.exit(1);
  if (own.version) { process.stdout.write(`GitHub Copilot CLI ${own.version}.\n`); process.exit(0); }
  process.stdout.write(readFileSync(join(fixtures, 'version.stdout'), 'utf8'));
  process.exit(0);
}
if (argv.includes('--headless') && argv.includes('--stdio')) {
  // SDK server mode. Replies come from the recorded documents; a request with no recorded reply is method not found.
  log({ query: argv });
  if (own['server-orphan']) {
    for (const detached of [false, true]) {
      const child = spawn(process.execPath, ['-e', "process.on('SIGTERM',()=>{}); setInterval(()=>{}, 60_000)"],
        { stdio: 'ignore', detached });
      child.unref();
      appendFileSync(own['server-orphan'], `${JSON.stringify({ pid: child.pid, parent: process.pid, detached })}\n`);
    }
  }
  if (own.auth === 'garbled') { out('panic: runtime error'); process.exit(2); }
  const doc = JSON.parse(readFileSync(join(fixtures, own.auth === 'logged_out' ? 'server.logged_out.json' : 'server.account.json'), 'utf8'));
  if (own.catalog && own.catalog !== 'account' && own.auth !== 'logged_out') {
    doc['models.list'] = own.catalog === 'none'
      ? { error: { code: -32603, message: 'Request models.list failed with message: fetch failed: connect ETIMEDOUT' } }
      : { result: JSON.parse(readFileSync(join(fixtures, `models.${own.catalog}.json`), 'utf8')) };
  }
  let buf = Buffer.alloc(0), queue = Promise.resolve();
  const reply = async message => {
    if (own['server-delay']) await sleep(Number(own['server-delay']));
    const answer = doc[message.method] ?? { error: { code: -32601, message: `Unhandled method ${message.method}` } };
    const body = Buffer.from(JSON.stringify({ jsonrpc: '2.0', id: message.id, ...answer }));
    process.stdout.write(`Content-Length: ${body.length}\r\n\r\n`); process.stdout.write(body);
  };
  process.stdin.on('data', chunk => {
    buf = Buffer.concat([buf, chunk]);
    for (;;) {
      const head = buf.indexOf('\r\n\r\n');
      if (head < 0) return;
      const length = Number(/Content-Length: (\d+)/i.exec(buf.subarray(0, head).toString())?.[1]);
      if (buf.length < head + 4 + length) return;
      const message = JSON.parse(buf.subarray(head + 4, head + 4 + length).toString());
      buf = buf.subarray(head + 4 + length);
      queue = queue.then(() => reply(message));
    }
  });
  // Like the real server, the connection ends with stdin.
  process.stdin.on('end', () => { void queue.then(() => exit(0)); });
} else if (flag('--output-format') !== 'json') { process.stderr.write(`copilot-native-stub: unsupported argv ${JSON.stringify(argv)}\n`); process.exit(2); }
else {
  let prompt = '';
  process.stdin.setEncoding('utf8').on('data', chunk => { prompt += chunk; });
  await new Promise(resolve => process.stdin.once('end', resolve));
  log({ argv, prompt });
  if (own.crash !== undefined) process.exit(Number(own.crash));

  const resuming = flag('--resume');
  const raw = process.env.MAC_CONFORMANCE_SCENARIO;
  const requested = raw === undefined ? (resuming ? 'resume_turn2' : 'ok_simple') : JSON.parse(raw);
  const scenario = typeof requested === 'string' ? { fixture: requested } : requested;
  const dir = join(fixtures, scenario.fixture ?? 'ok_simple');
  if (!existsSync(dir)) { process.stderr.write(`copilot-native-stub: unknown fixture ${scenario.fixture}\n`); process.exit(2); }
  const script = { ...JSON.parse(readFileSync(join(dir, 'script.json'), 'utf8')), ...scenario };
  const recorded = readFileSync(join(dir, 'native.stdout'), 'utf8').split('\n').filter(Boolean);
  // A new session runs under the id the bridge chose (--session-id); a resumed one under the id it was resumed by.
  const sid = script.session_id ?? resuming ?? flag('--session-id') ?? '00000000-0000-4000-8000-000000000000';
  const home = process.env.HOME ?? '/nonexistent';
  const vars = { '<session-id>': sid, '<cwd>': process.cwd(), '<copilot-home>': join(home, '.copilot'), '<cache>': join(home, '.cache', 'copilot'), '<home>': home, ...script.vars };
  const fill = line => Object.entries(vars).reduce((text, [key, value]) => text.split(key).join(value), line);
  const replay = async (from = 0, to = recorded.length, delay = 0) => {
    for (const line of recorded.slice(from, to)) { out(fill(line)); if (delay) await sleep(delay); }
  };
  const stderrReplay = () => { if (existsSync(join(dir, 'native.stderr'))) process.stderr.write(readFileSync(join(dir, 'native.stderr'), 'utf8')); };
  // The CLI writes its usage summary when the session ends, even when it ends in an error or on SIGTERM.
  const usageFile = flag('--usage-output-file');
  const writeUsage = () => {
    const source = script.usage_fixture ? join(fixtures, script.usage_fixture, 'usage.json') : join(dir, 'usage.json');
    if (usageFile && script.usage !== false && existsSync(source)) writeFileSync(usageFile, fill(readFileSync(source, 'utf8')));
  };
  const event = (type, data, extra = {}) => out(JSON.stringify({ type, data, id: `stub-${type}`, timestamp: new Date().toISOString(), parentId: null, ...extra }));

  let ignoreTerm = false;
  process.on('SIGTERM', async () => {
    if (ignoreTerm) return;
    const tail = script.on_sigterm;
    if (tail?.from !== undefined) await replay(tail.from, tail.to);
    if (tail?.usage !== false) writeUsage();
    exit(tail?.exit ?? 143);
  });

  for (const step of script.steps) {
    switch (step.op) {
      case 'replay': await replay(step.from, step.to, step.delay_ms); break;
      case 'stderr_replay': stderrReplay(); break;
      case 'emit': out(fill(typeof step.line === 'string' ? step.line : JSON.stringify(step.line))); break;
      case 'stderr': process.stderr.write(step.text); break;
      case 'sleep': await sleep(step.ms); break;
      case 'hang': await forever(); break;
      case 'ignore_sigterm': ignoreTerm = true; break;
      case 'write_usage': writeUsage(); break;
      case 'spawn_orphan': {
        const orphan = spawn(process.execPath, ['-e', `process.on('SIGTERM',()=>{}); setTimeout(()=>{}, ${step.ms ?? 60_000})`],
          { stdio: 'ignore', detached: Boolean(step.detached) });
        orphan.unref();
        if (own['launch-log']) appendFileSync(own['launch-log'], `${JSON.stringify({ orphan: orphan.pid, detached: Boolean(step.detached) })}\n`);
        break;
      }
      case 'large_text':
        event('assistant.message', { messageId: 'stub-large', model: 'gpt-6-luna', content: (step.char ?? 'x').repeat(step.chars), toolRequests: [], turnId: '9' });
        break;
      case 'large_tool_result': {
        const call = { toolCallId: 'call_stub_large', toolName: 'bash', arguments: { command: `echo ${'y'.repeat(100_000)}`, description: 'large' }, turnId: '9', model: 'gpt-6-luna' };
        event('tool.execution_start', call);
        event('tool.execution_complete', { toolCallId: call.toolCallId, model: 'gpt-6-luna', turnId: '9', shellExecution: { exitCode: 0 }, success: true,
          result: { content: `${'z'.repeat(step.chars)}\n<shellId: 9 completed with exit code 0>` } });
        break;
      }
      case 'kill': process.stdout.write('', () => process.kill(process.pid, step.signal)); await forever(); break;
      case 'exit': exit(step.code ?? 0); await forever(); break;
      default: process.stderr.write(`copilot-native-stub: unknown op ${step.op}\n`); process.exit(2);
    }
  }
  writeUsage();
  exit(script.exit ?? 0);
}
