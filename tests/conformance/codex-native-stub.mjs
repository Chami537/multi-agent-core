// Native stand-in for the Codex bridge (Runner Protocol §16.2). The bridge launches it through
// MAC_CONFORMANCE_NATIVE_CMD with the exact argv it would give the real `codex` binary, appended
// after the stub's own leading `--stub-*` options. It answers `--version`, `login status` and
// `debug models` like codex-cli 0.162.1, and replays fixtures/codex/<scenario>/native.stdout for `exec`.
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { appendFileSync, existsSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const fixtures = join(dirname(fileURLToPath(import.meta.url)), 'fixtures', 'codex');
const own = {}, argv = process.argv.slice(2);
while (argv[0]?.startsWith('--stub-')) { const key = argv.shift().slice(7); own[key] = argv.shift(); }
const out = line => process.stdout.write(`${line}\n`);
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const forever = () => new Promise(() => { setInterval(() => {}, 60_000); });
// stdout may be an asynchronous pipe: exiting before the queue drains would truncate long lines.
const exit = code => process.stdout.write('', () => process.exit(code));

if (argv.includes('--version')) {
  if (own.version !== 'none') out(own.version ?? 'codex-cli 0.162.1');
  process.exit(own.version === 'none' ? 1 : 0);
}
// codex-cli 0.162.1 answers `login status` on stderr: exit 0 when logged in, 1 with "Not logged in".
if (argv[0] === 'login' && argv[1] === 'status') {
  if (own.auth === 'garbled') { process.stderr.write('segfault\n'); process.exit(139); }
  const loggedIn = own.auth !== 'logged_out';
  process.stderr.write(loggedIn ? 'Logged in using ChatGPT\n' : 'Not logged in\n');
  process.exit(loggedIn ? 0 : 1);
}
if (argv[0] === 'debug' && argv[1] === 'models') {
  if (own.catalog === 'none') { process.stderr.write('Error: failed to load model catalog\n'); process.exit(1); }
  if (own['launch-log']) appendFileSync(own['launch-log'], `${JSON.stringify({ catalog: argv, cwd: process.cwd(), env: Object.keys(process.env).sort() })}\n`);
  process.stdout.write(readFileSync(join(fixtures, `catalog.${own.catalog ?? 'account'}.json`)));
  exit(0);
} else if (argv[0] !== 'exec') { process.stderr.write(`codex-native-stub: unsupported argv ${JSON.stringify(argv)}\n`); process.exit(2); }
else {
  const resuming = argv[1] === 'resume';
  let prompt = '';
  process.stdin.setEncoding('utf8').on('data', chunk => { prompt += chunk; });
  await new Promise(resolve => process.stdin.once('end', resolve));
  if (own['launch-log']) appendFileSync(own['launch-log'], `${JSON.stringify({ argv, prompt, cwd: process.cwd(), env: Object.keys(process.env).sort() })}\n`);
  if (own.crash !== undefined) process.exit(Number(own.crash));

  const raw = process.env.MAC_CONFORMANCE_SCENARIO;
  const requested = raw === undefined ? (resuming ? 'resume_turn2' : 'ok_simple') : JSON.parse(raw);
  const scenario = typeof requested === 'string' ? { fixture: requested } : requested;
  const dir = join(fixtures, scenario.fixture ?? 'ok_simple');
  if (!existsSync(dir)) { process.stderr.write(`codex-native-stub: unknown fixture ${scenario.fixture}\n`); process.exit(2); }
  const script = { ...JSON.parse(readFileSync(join(dir, 'script.json'), 'utf8')), ...scenario };
  const recorded = readFileSync(join(dir, 'native.stdout'), 'utf8').split('\n').filter(Boolean);
  // A new exec thread gets a fresh native ID; a resumed one keeps the ID it was resumed by (the argument before `-`).
  const sid = script.thread_id ?? (resuming ? argv[argv.length - 2] : randomUUID());
  const vars = { '<session-id>': sid, '<cwd>': process.cwd(), ...script.vars };
  const fill = line => Object.entries(vars).reduce((text, [key, value]) => text.split(key).join(value), line);
  const replay = async (from = 0, to = recorded.length, delay = 0) => {
    for (const line of recorded.slice(from, to)) { out(fill(line)); if (delay) await sleep(delay); }
  };

  let ignoreTerm = false;
  process.on('SIGTERM', async () => {
    if (ignoreTerm) return;
    const tail = script.on_sigterm;
    if (tail?.from !== undefined) await replay(tail.from, tail.to);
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
        out(JSON.stringify({ type: 'item.completed', item: { id: 'item_large_text', type: 'agent_message', text: (step.char ?? 'x').repeat(step.chars) } }));
        break;
      case 'large_tool_result': {
        const command = `/bin/bash -lc 'echo ${'y'.repeat(100_000)}'`;
        out(JSON.stringify({ type: 'item.started', item: { id: 'item_large_tool', type: 'command_execution', command, aggregated_output: '', exit_code: null, status: 'in_progress' } }));
        out(JSON.stringify({ type: 'item.completed', item: { id: 'item_large_tool', type: 'command_execution', command, aggregated_output: 'z'.repeat(step.chars), exit_code: 0, status: 'completed' } }));
        break;
      }
      case 'kill': process.stdout.write('', () => process.kill(process.pid, step.signal)); await forever(); break;
      case 'exit': exit(step.code ?? 0); await forever(); break;
      default: process.stderr.write(`codex-native-stub: unknown op ${step.op}\n`); process.exit(2);
    }
  }
  exit(0);
}
