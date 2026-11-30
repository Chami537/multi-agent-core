// Native stand-in for the Claude bridge (Runner Protocol §16.2). The bridge launches it through
// MAC_CONFORMANCE_NATIVE_CMD with the exact argv it would give the real `claude` binary, appended
// after the stub's own leading `--stub-*` options. It replays fixtures/claude/<scenario>/native.stdout
// according to script.json and imitates the native process behaviour (signals, hangs, crashes, orphans).
import { spawn } from 'node:child_process';
import { appendFileSync, existsSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const fixtures = join(dirname(fileURLToPath(import.meta.url)), 'fixtures', 'claude');
const own = {}, argv = process.argv.slice(2);
while (argv[0]?.startsWith('--stub-')) { const key = argv.shift().slice(7); own[key] = argv.shift(); }
const flag = name => { const i = argv.indexOf(name); return i < 0 ? null : argv[i + 1] ?? null; };
const out = line => process.stdout.write(`${line}\n`);
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const forever = () => new Promise(() => { setInterval(() => {}, 60_000); });
// stdout may be an asynchronous pipe: exiting before the queue drains would truncate long lines.
const exit = code => process.stdout.write('', () => process.exit(code));

if (argv.includes('--version')) {
  if (own.version !== 'none') out(own.version ?? '2.1.310 (Claude Code)');
  process.exit(own.version === 'none' ? 1 : 0);
}
if (argv[0] === 'auth' && argv[1] === 'status') {
  const loggedIn = own.auth !== 'logged_out';
  out(JSON.stringify({ loggedIn, authMethod: loggedIn ? 'oauth_token' : 'none', apiProvider: 'firstParty' }, null, 2));
  process.exit(loggedIn ? 0 : 1);
}
if (!argv.includes('-p')) { process.stderr.write(`claude-native-stub: unsupported argv ${JSON.stringify(argv)}\n`); process.exit(2); }

let prompt = '';
process.stdin.setEncoding('utf8').on('data', chunk => { prompt += chunk; });
await new Promise(resolve => process.stdin.once('end', resolve));
if (own['launch-log']) appendFileSync(own['launch-log'], `${JSON.stringify({ argv, prompt, cwd: process.cwd(), env: Object.keys(process.env).sort() })}\n`);
if (own.crash !== undefined) process.exit(Number(own.crash));

const raw = process.env.MAC_CONFORMANCE_SCENARIO;
const requested = raw === undefined ? (argv.includes('--resume') ? 'resume_turn2' : 'ok_simple') : JSON.parse(raw);
const scenario = typeof requested === 'string' ? { fixture: requested } : requested;
const dir = join(fixtures, scenario.fixture ?? 'ok_simple');
if (!existsSync(dir)) { process.stderr.write(`claude-native-stub: unknown fixture ${scenario.fixture}\n`); process.exit(2); }
const script = { ...JSON.parse(readFileSync(join(dir, 'script.json'), 'utf8')), ...scenario };
const recorded = readFileSync(join(dir, 'native.stdout'), 'utf8').split('\n').filter(Boolean);
const vars = { '<session-id>': flag('--session-id') ?? flag('--resume') ?? '<session-id>', '<cwd>': process.cwd(), ...script.vars };
const fill = line => Object.entries(vars).reduce((text, [key, value]) => text.split(key).join(value), line);
const replay = async (from = 0, to = recorded.length, delay = 0) => {
  for (const line of recorded.slice(from, to)) { out(fill(line)); if (delay) await sleep(delay); }
};
const sid = vars['<session-id>'];

let ignoreTerm = false;
process.on('SIGTERM', async () => {
  if (ignoreTerm) return;
  const tail = script.on_sigterm;
  if (tail) await replay(tail.from, tail.to);
  exit(tail?.exit ?? 143);
});

for (const step of script.steps) {
  switch (step.op) {
    case 'replay': await replay(step.from, step.to, step.delay_ms); break;
    case 'emit': out(fill(typeof step.line === 'string' ? step.line : JSON.stringify(step.line))); break;
    case 'stderr': process.stderr.write(step.text); break;
    case 'sleep': await sleep(step.ms); break;
    case 'hang': await forever(); break;
    case 'ignore_sigterm': ignoreTerm = true; break;
    case 'spawn_orphan': {
      const orphan = spawn(process.execPath, ['-e', `process.on('SIGTERM',()=>{}); setTimeout(()=>{}, ${step.ms ?? 60_000})`],
        { stdio: 'ignore', detached: Boolean(step.detached) });
      orphan.unref();
      if (own['launch-log']) appendFileSync(own['launch-log'], `${JSON.stringify({ orphan: orphan.pid, detached: Boolean(step.detached) })}\n`);
      break;
    }
    case 'large_text':
      out(JSON.stringify({ type: 'assistant', message: { model: 'claude-haiku-5-5', id: 'msg_large_text', type: 'message', role: 'assistant',
        content: [{ type: 'text', text: (step.char ?? 'x').repeat(step.chars) }], stop_reason: null,
        usage: { input_tokens: 1, cache_creation_input_tokens: 0, cache_read_input_tokens: 0, output_tokens: 1 } }, parent_tool_use_id: null, session_id: sid }));
      break;
    case 'large_tool_result':
      out(JSON.stringify({ type: 'assistant', message: { model: 'claude-haiku-5-5', id: 'msg_large_tool', type: 'message', role: 'assistant',
        content: [{ type: 'tool_use', id: 'toolu_large', name: 'Bash', input: { command: 'y'.repeat(100_000), description: 'large input' } }], stop_reason: null,
        usage: { input_tokens: 1, cache_creation_input_tokens: 0, cache_read_input_tokens: 0, output_tokens: 1 } }, parent_tool_use_id: null, session_id: sid }));
      out(JSON.stringify({ type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'toolu_large', content: 'z'.repeat(step.chars), is_error: false }] },
        parent_tool_use_id: null, session_id: sid }));
      break;
    case 'kill': process.stdout.write('', () => process.kill(process.pid, step.signal)); await forever(); break;
    case 'exit': exit(step.code ?? 0); await forever(); break;
    default: process.stderr.write(`claude-native-stub: unknown op ${step.op}\n`); process.exit(2);
  }
}
exit(0);
