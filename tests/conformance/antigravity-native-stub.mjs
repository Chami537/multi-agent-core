// Native stand-in for the Antigravity bridge (Runner Protocol §16.2). The bridge launches it through
// MAC_CONFORMANCE_NATIVE_CMD with the exact argv it would give the real `agy` binary, appended after the
// stub's own leading `--stub-*` options. It answers `--version`, `models` and `-p /effort` like agy 1.5.20,
// and replays fixtures/antigravity/<scenario>/native.stdout for a stream-json print-mode run.
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { appendFileSync, existsSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const fixtures = join(dirname(fileURLToPath(import.meta.url)), 'fixtures', 'antigravity');
const own = {}, argv = process.argv.slice(2);
while (argv[0]?.startsWith('--stub-')) { const key = argv.shift().slice(7); own[key] = argv.shift(); }
const out = line => process.stdout.write(`${line}\n`);
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const forever = () => new Promise(() => { setInterval(() => {}, 60_000); });
// stdout may be an asynchronous pipe: exiting before the queue drains would truncate long lines.
const exit = code => process.stdout.write('', () => process.exit(code));
const flag = name => { const i = argv.indexOf(name); return i < 0 ? undefined : argv[i + 1]; };
const log = entry => { if (own['launch-log']) appendFileSync(own['launch-log'], `${JSON.stringify({ ...entry, cwd: process.cwd(), env: Object.keys(process.env).sort(), home: process.env.HOME })}\n`); };
const signedOut = { conversation_id: '', status: 'ERROR', response: '', error: 'authentication failed or timed out', duration_seconds: 0, num_turns: 0,
  usage: { input_tokens: 0, output_tokens: 0, thinking_tokens: 0, cache_read_tokens: 0, total_tokens: 0 }, finished_reason: 'error' };

if (argv.includes('--version')) {
  if (own.version !== 'none') out(own.version ?? '1.5.20');
  process.exit(own.version === 'none' ? 1 : 0);
}
if (argv[0] === 'models') {
  log({ query: argv });
  if (own['models-delay']) await sleep(Number(own['models-delay']));
  process.stderr.write('Fetching available models...\n');
  if (own.auth === 'garbled') { process.stderr.write('panic: runtime error\n'); process.exit(2); }
  if (own.auth === 'logged_out') { process.stderr.write(readFileSync(join(fixtures, 'models.logged_out.stderr'), 'utf8').split('\n').slice(1).join('\n')); process.exit(1); }
  if (own.catalog === 'none') { process.stderr.write('Error: timed out waiting for available models\n'); process.exit(1); }
  process.stdout.write(readFileSync(join(fixtures, 'models.account.stdout'), 'utf8'));
  if (own.catalog === 'extra') out('gemini-5-oxygen-low\tGemini 5 Oxygen (Low)');
  exit(0);
} else if (flag('-p') === '/effort') {
  log({ query: argv });
  if (own['effort-delay']) await sleep(Number(own['effort-delay']));
  if (own.auth === 'logged_out') { out(JSON.stringify(signedOut)); process.exit(1); }
  if (own.effort === 'none' || flag('--model') !== 'gemini-4-hydrogen') {
    out(JSON.stringify({ ...signedOut, error: `invalid model selection (--model "${flag('--model')}" --effort ""): model ${flag('--model')} is not recognized as a known model or custom model in settings` }));
    process.exit(1);
  }
  process.stdout.write(readFileSync(join(fixtures, 'effort.gemini-4-hydrogen.json'), 'utf8'));
  exit(0);
} else if (flag('--input-format') !== 'stream-json') { process.stderr.write(`antigravity-native-stub: unsupported argv ${JSON.stringify(argv)}\n`); process.exit(2); }
else {
  const resuming = flag('--conversation');
  let input = '';
  process.stdin.setEncoding('utf8').on('data', chunk => { input += chunk; });
  await new Promise(resolve => process.stdin.once('end', resolve));
  const prompt = input.split('\n').filter(Boolean).map(l => JSON.parse(l)).find(m => m.event === 'user')?.message?.content ?? null;
  log({ argv, prompt });
  if (own.crash !== undefined) process.exit(Number(own.crash));

  const raw = process.env.MAC_CONFORMANCE_SCENARIO;
  const requested = raw === undefined ? (resuming ? 'resume_turn2' : 'ok_simple') : JSON.parse(raw);
  const scenario = typeof requested === 'string' ? { fixture: requested } : requested;
  const dir = join(fixtures, scenario.fixture ?? 'ok_simple');
  if (!existsSync(dir)) { process.stderr.write(`antigravity-native-stub: unknown fixture ${scenario.fixture}\n`); process.exit(2); }
  const script = { ...JSON.parse(readFileSync(join(dir, 'script.json'), 'utf8')), ...scenario };
  const recorded = readFileSync(join(dir, 'native.stdout'), 'utf8').split('\n').filter(Boolean);
  // A new conversation gets a fresh native ID; a resumed one keeps the ID it was resumed by (--conversation).
  const sid = script.conversation_id ?? resuming ?? randomUUID();
  const vars = { '<session-id>': sid, '<cwd>': process.cwd(), ...script.vars };
  const fill = line => Object.entries(vars).reduce((text, [key, value]) => text.split(key).join(value), line);
  const replay = async (from = 0, to = recorded.length, delay = 0) => {
    for (const line of recorded.slice(from, to)) { out(fill(line)); if (delay) await sleep(delay); }
  };
  const stderrReplay = () => process.stderr.write(readFileSync(join(dir, 'native.stderr'), 'utf8'));

  let ignoreTerm = false;
  process.on('SIGTERM', async () => {
    if (ignoreTerm) return;
    const tail = script.on_sigterm;
    if (tail?.from !== undefined) await replay(tail.from, tail.to);
    if (tail?.stderr) stderrReplay();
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
      case 'spawn_orphan': {
        const orphan = spawn(process.execPath, ['-e', `process.on('SIGTERM',()=>{}); setTimeout(()=>{}, ${step.ms ?? 60_000})`],
          { stdio: 'ignore', detached: Boolean(step.detached) });
        orphan.unref();
        if (own['launch-log']) appendFileSync(own['launch-log'], `${JSON.stringify({ orphan: orphan.pid, detached: Boolean(step.detached) })}\n`);
        break;
      }
      case 'large_text': {
        const update = (state, text_delta) => ({ event: 'step_update', step_update: { conversation_id: sid, step_index: 90, state, step_type: 'agent_response', text_delta } });
        out(JSON.stringify(update('ACTIVE', (step.char ?? 'x').repeat(step.chars))));
        out(JSON.stringify({ ...update('DONE', '\n'), step_update: { ...update('DONE', '\n').step_update, usage: { input_tokens: 1, output_tokens: 1, thinking_tokens: 0, cache_read_tokens: 0, total_tokens: 2 } } }));
        break;
      }
      case 'large_tool_result': {
        const tool = (state, output) => ({ event: 'step_update', step_update: { conversation_id: sid, step_index: 91, state, step_type: 'tool', tool_name: 'run_command',
          tool_info: { name: 'run_command', parameters: { CommandLine: `echo ${'y'.repeat(100_000)}` }, ...(output === undefined ? {} : { output }) } } });
        out(JSON.stringify(tool('ACTIVE')));
        out(JSON.stringify(tool('DONE', `Command exited with code 0.\n\nCommand output:\n${'z'.repeat(step.chars)}`)));
        break;
      }
      case 'kill': process.stdout.write('', () => process.kill(process.pid, step.signal)); await forever(); break;
      case 'exit': exit(step.code ?? 0); await forever(); break;
      default: process.stderr.write(`antigravity-native-stub: unknown op ${step.op}\n`); process.exit(2);
    }
  }
  exit(0);
}
