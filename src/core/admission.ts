import { createHash } from 'node:crypto';
import { existsSync, lstatSync, readdirSync, readFileSync, readlinkSync, realpathSync, statSync } from 'node:fs';
import { basename, dirname, isAbsolute, join, posix, relative, resolve } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import type { AccountCapability, RunnerCapability, RunnerFeatures } from '../api/types.js';
import { bridgeOf, bridgeScript, type HostConfig } from './endpoint.js';

export type AdmissionReason =
  | 'conformance_report_missing'
  | 'report_failed'
  | 'report_identity_mismatch'
  | 'protocol_version_mismatch'
  | 'suite_version_mismatch'
  | 'artifact_changed'
  | 'artifact_boundary_invalid'
  | 'report_hash_mismatch'
  | 'admission_expired'
  | 'suspended';

export interface AdmissionRecord {
  runner: string;
  bridge_version: string;
  suite: string;
  suite_version: string;
  protocol_version: string;
  report_sha256: string;
  artifact_sha256: string;
  profiles: string[];
  admitted_at: string;
  expires_at: string | null;
  status: 'admitted' | 'suspended';
  report_path?: string | null;
  artifact_path?: string | null;
  native_version?: string | null;
  source?: string | null;
}

export type AdmissionRecordInput = Omit<AdmissionRecord, 'suite' | 'protocol_version' | 'profiles' | 'status' | 'expires_at'> & {
  suite?: string;
  protocol_version?: string;
  profiles?: string[];
  status?: 'admitted' | 'suspended';
  expires_at?: string | null;
};

export type AdmissionRegistryInput =
  | readonly AdmissionRecordInput[]
  | { records: readonly AdmissionRecordInput[] }
  | Record<string, Omit<AdmissionRecordInput, 'runner'> & { runner?: string }>;

export type AdmissionCheckResult =
  | { ok: true; record: AdmissionRecord }
  | { ok: false; code: string; reason: AdmissionReason; message: string };

export interface LiveCertificationSpec {
  runner: string;
  bridge_version: string;
  suite: string;
  suite_version: string;
  protocol_version: string;
  report_sha256: string;
  artifact_sha256: string;
  profiles: string[];
  admitted_at: string;
}

export const DEFAULT_SUITE = 'mac.runner';
export const DEFAULT_SUITE_VERSION = '0.2.0';
export const DEFAULT_PROTOCOL_VERSION = '0.2';
export const CERTIFIED_LIVE_DOC_SHA256 = '7443e1ad870e15209420b7b781f414786df1591e57b03986cf0c0660509a1739';
const SHA256_RE = /^[a-f0-9]{64}$/;
const ZERO_SHA256 = '0'.repeat(64);
const SLUG_RE = /^[\w-]+$/;

// Compiled files relative to dist/ root that constitute each bridge's executable artifact closure.
export const BRIDGE_ARTIFACT_FILES: Readonly<Record<string, readonly string[]>> = {
  claude: [
    'runners/bridge.js',
    'runners/claude-map.js',
    'runners/claude.js',
    'core/types.js',
    'host/logs.js',
    'host/process.js',
  ],
  codex: [
    'runners/bridge.js',
    'runners/claude-map.js',
    'runners/codex-map.js',
    'runners/codex.js',
    'core/types.js',
    'host/logs.js',
    'host/process.js',
  ],
  copilot: [
    'runners/bridge.js',
    'runners/claude-map.js',
    'runners/copilot-map.js',
    'runners/copilot.js',
    'core/types.js',
    'host/logs.js',
    'host/process.js',
  ],
  antigravity: [
    'runners/bridge.js',
    'runners/claude-map.js',
    'runners/antigravity-map.js',
    'runners/antigravity.js',
    'core/types.js',
    'host/logs.js',
    'host/process.js',
  ],
  fake: [
    'runners/fake.js',
    'runners/scenarios.js',
    'core/types.js',
  ],
};

// Live smoke certifications recorded in docs/runner-certification.md (2026-12-02, baseline main=776b28d).
// Both report_sha256 and artifact_sha256 are pinned to the certified 2026-12-02 artifacts so modified bridges
// cannot inherit the historical certification without re-running the conformance suite (§16.6).
export const CERTIFIED_LIVE_RUNNERS_2026_12_02: readonly LiveCertificationSpec[] = [
  {
    runner: 'claude',
    bridge_version: '0.1.0',
    suite: DEFAULT_SUITE,
    suite_version: DEFAULT_SUITE_VERSION,
    protocol_version: DEFAULT_PROTOCOL_VERSION,
    report_sha256: CERTIFIED_LIVE_DOC_SHA256,
    artifact_sha256: 'db79d5af67a0a13d387d55add9e2ded3d08202ff893da1576b82633849600787',
    profiles: ['core', 'live'],
    admitted_at: '2026-12-02T23:51:09.000Z',
  },
  {
    runner: 'codex',
    bridge_version: '0.1.0',
    suite: DEFAULT_SUITE,
    suite_version: DEFAULT_SUITE_VERSION,
    protocol_version: DEFAULT_PROTOCOL_VERSION,
    report_sha256: CERTIFIED_LIVE_DOC_SHA256,
    artifact_sha256: '68b119cfbb8ed5ae00be2d465bfb025212a1255a67f2f11dc36e91d534a45000',
    profiles: ['core', 'live'],
    admitted_at: '2026-12-02T23:51:09.000Z',
  },
  {
    runner: 'antigravity',
    bridge_version: '0.1.0',
    suite: DEFAULT_SUITE,
    suite_version: DEFAULT_SUITE_VERSION,
    protocol_version: DEFAULT_PROTOCOL_VERSION,
    report_sha256: CERTIFIED_LIVE_DOC_SHA256,
    artifact_sha256: '55f43e2db8af29307edd95bde9b4242394b99aa37eaea11eca1878ed32d9683f',
    profiles: ['core', 'live'],
    admitted_at: '2026-12-02T23:51:09.000Z',
  },
  {
    runner: 'copilot',
    bridge_version: '0.1.0',
    suite: DEFAULT_SUITE,
    suite_version: DEFAULT_SUITE_VERSION,
    protocol_version: DEFAULT_PROTOCOL_VERSION,
    report_sha256: CERTIFIED_LIVE_DOC_SHA256,
    artifact_sha256: '8a754a24a31711b0fed07980be625a96beeff79cf3cc6ef7c7e7d094224da131',
    profiles: ['core', 'live'],
    admitted_at: '2026-12-02T23:51:09.000Z',
  },
];

function invalid(detail: string): never {
  throw new Error(`admission_registry_invalid: ${detail}`);
}

function repoRoot(): string {
  return fileURLToPath(new URL('../..', import.meta.url));
}

function defaultCertificationDocPath(): string {
  return join(repoRoot(), 'docs/runner-certification.md');
}

function resolveFilePath(p: string): string {
  if (isAbsolute(p)) return p;
  const fromCwd = resolve(p);
  if (existsSync(fromCwd)) return fromCwd;
  return join(repoRoot(), p);
}

export function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(v => (v === undefined ? 'null' : canonicalJson(v))).join(',')}]`;
  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([, v]) => v !== undefined)
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${canonicalJson(v)}`).join(',')}}`;
}

export function sha256Hex(input: string | Buffer): string {
  return createHash('sha256').update(input).digest('hex');
}

export function sha256File(filePath: string): string {
  return sha256Hex(readFileSync(resolveFilePath(filePath)));
}

export function computeFeaturesSha256(
  protocolVersion: string,
  features: RunnerFeatures | Record<string, unknown>,
  extensions: unknown[] = [],
): string {
  return sha256Hex(canonicalJson({
    protocol_version: protocolVersion,
    features,
    extensions,
  }));
}

function utf8Compare(a: string, b: string): number {
  return Buffer.compare(Buffer.from(a, 'utf8'), Buffer.from(b, 'utf8'));
}

// Per docs/runner-protocol.md §16.5: recursive manifest sorted by UTF-8 byte order of relative path.
export function computeArtifactManifestSha256(
  rootDir: string,
  filterRelPath?: (relPath: string) => boolean,
): string {
  const absRoot = resolveFilePath(rootDir);
  if (!existsSync(absRoot) || !statSync(absRoot).isDirectory()) {
    throw new Error(`artifact_boundary_invalid: artifact directory missing: ${rootDir}`);
  }
  const entries: { rel: string; line: string }[] = [];
  const walk = (dir: string): void => {
    for (const name of readdirSync(dir)) {
      const full = join(dir, name);
      const st = lstatSync(full);
      const rel = relative(absRoot, full).split(/[\\/]/).join(posix.sep);
      if (st.isDirectory()) {
        walk(full);
      } else if (st.isSymbolicLink()) {
        if (filterRelPath && !filterRelPath(rel)) continue;
        entries.push({ rel, line: `l ${readlinkSync(full)} ${rel}\n` });
      } else if (st.isFile()) {
        if (filterRelPath && !filterRelPath(rel)) continue;
        const execBit = (st.mode & 0o111) !== 0 ? 'x' : '-';
        const digest = sha256Hex(readFileSync(full));
        entries.push({ rel, line: `f ${digest} ${execBit} ${rel}\n` });
      }
    }
  };
  walk(absRoot);
  if (entries.length === 0) {
    throw new Error(`artifact_boundary_invalid: no artifact files matched in ${rootDir}`);
  }
  entries.sort((a, b) => utf8Compare(a.rel, b.rel));
  return sha256Hex(entries.map(e => e.line).join(''));
}

function isWithinDir(parentReal: string, childReal: string): boolean {
  const rel = relative(parentReal, childReal);
  return rel !== '' && !rel.startsWith('..') && !isAbsolute(rel);
}

type BraceKind = 'block' | 'fn_expr' | 'object' | 'class_decl' | 'class_expr';

type JsToken = {
  type: 'ident' | 'string' | 'template_full' | 'template_head' | 'template_middle' | 'template_tail' | 'punct' | 'number' | 'regex';
  value: string;
  lineBreakBefore: boolean;
  braceContext: BraceKind | null;
};

const EXPR_PREV_KEYWORDS = new Set([
  'return', 'throw', 'case', 'delete', 'void', 'typeof',
  'await', 'yield', 'in', 'instanceof', 'of', 'new',
]);

const REGEX_PREV_KEYWORDS = new Set([
  ...EXPR_PREV_KEYWORDS, 'default', 'else', 'do',
]);

const STMT_HEADER_KEYWORDS = new Set(['if', 'while', 'for', 'with']);

const REGEX_BLOCKING_PUNCT = new Set([')', ']', '++', '--']);

const MULTI_CHAR_PUNCTUATORS = [
  '>>>=', '===', '!==', '>>>', '<<=', '>>=', '**=', '&&=', '||=', '??=',
  '...', '=>', '++', '--', '<<', '>>', '<=', '>=', '==', '!=',
  '&&', '||', '??', '**', '+=', '-=', '*=', '/=', '%=', '&=', '|=', '^=',
];

function decodeEscape(code: string, pos: number): { char: string; next: number } {
  const n = code.length;
  if (pos >= n) return { char: '', next: pos };
  const esc = code[pos]!;
  if (esc === '\r') {
    return { char: '', next: code[pos + 1] === '\n' ? pos + 2 : pos + 1 };
  }
  if (esc === '\n' || esc === '\u2028' || esc === '\u2029') {
    return { char: '', next: pos + 1 };
  }
  const simple: Record<string, string> = {
    n: '\n', r: '\r', t: '\t', b: '\b', f: '\f', v: '\v', '0': '\0',
    '\\': '\\', "'": "'", '"': '"', '`': '`',
  };
  if (esc in simple && !(esc === '0' && pos + 1 < n && /[0-9]/.test(code[pos + 1]!))) {
    return { char: simple[esc]!, next: pos + 1 };
  }
  if (esc === 'x' && pos + 2 < n) {
    const hex = code.slice(pos + 1, pos + 3);
    if (/^[0-9a-fA-F]{2}$/.test(hex)) return { char: String.fromCharCode(parseInt(hex, 16)), next: pos + 3 };
  }
  if (esc === 'u') {
    if (code[pos + 1] === '{') {
      const end = code.indexOf('}', pos + 2);
      if (end !== -1) {
        const hex = code.slice(pos + 2, end);
        if (/^[0-9a-fA-F]+$/.test(hex)) {
          const cp = parseInt(hex, 16);
          if (cp <= 0x10ffff) return { char: String.fromCodePoint(cp), next: end + 1 };
        }
      }
    } else if (pos + 4 < n) {
      const hex = code.slice(pos + 1, pos + 5);
      if (/^[0-9a-fA-F]{4}$/.test(hex)) return { char: String.fromCharCode(parseInt(hex, 16)), next: pos + 5 };
    }
  }
  return { char: esc, next: pos + 1 };
}

function tokenizeJs(code: string): JsToken[] {
  const tokens: JsToken[] = [];
  type PendingFnState = { kind: 'decl' | 'expr'; stage: 'after_fn' | 'after_star' | 'after_name' } | null;
  type PendingClassState = { kind: 'decl' | 'expr'; stage: 'after_class' | 'after_name' | 'after_extends' } | null;
  type ScopeFrame =
    | { kind: 'template'; ternaryCount: number; pendingFn: PendingFnState; pendingClass: PendingClassState }
    | { kind: 'brace'; braceKind: BraceKind; ternaryCount: number; pendingFn: PendingFnState; pendingClass: PendingClassState }
    | { kind: 'bracket'; ternaryCount: number; pendingFn: PendingFnState; pendingClass: PendingClassState }
    | { kind: 'paren'; parenKind: 'expr' | 'stmt_header' | 'fn_decl_params' | 'fn_expr_params'; ternaryCount: number; pendingFn: PendingFnState; pendingClass: PendingClassState };
  const scopeStack: ScopeFrame[] = [
    { kind: 'brace', braceKind: 'block', ternaryCount: 0, pendingFn: null, pendingClass: null },
  ];
  const n = code.length;
  let i = 0;
  let sawLineBreak = false;
  let lastClosedBraceWasExpr = false;
  let lastClosedParenWasStmtHeader = false;
  let lastClosedParenFnKind: 'decl' | 'expr' | null = null;
  let lastTernaryColonIdx = -1;

  const topFrame = (): ScopeFrame => scopeStack[scopeStack.length - 1]!;

  const isLineTerminator = (ch: string): boolean =>
    ch === '\n' || ch === '\r' || ch === '\u2028' || ch === '\u2029';

  const advancePendingStates = (type: JsToken['type'], value: string): void => {
    const top = topFrame();
    if (top.pendingFn !== null) {
      if (top.pendingFn.stage === 'after_fn' && type === 'punct' && value === '*') {
        top.pendingFn.stage = 'after_star';
      } else if ((top.pendingFn.stage === 'after_fn' || top.pendingFn.stage === 'after_star') && type === 'ident') {
        top.pendingFn.stage = 'after_name';
      } else {
        top.pendingFn = null;
      }
    }
    if (top.pendingClass !== null) {
      if (top.pendingClass.stage === 'after_class') {
        if (type === 'ident' && value === 'extends') {
          top.pendingClass.stage = 'after_extends';
        } else if (type === 'ident') {
          top.pendingClass.stage = 'after_name';
        } else {
          top.pendingClass = null;
        }
      } else if (top.pendingClass.stage === 'after_name') {
        if (type === 'ident' && value === 'extends') {
          top.pendingClass.stage = 'after_extends';
        } else {
          top.pendingClass = null;
        }
      } else if (type === 'punct' && (value === ';' || value === ',' || value === '=' || value === ':')) {
        top.pendingClass = null;
      }
    }
  };

  const pushToken = (type: JsToken['type'], value: string): void => {
    advancePendingStates(type, value);
    const top = topFrame();
    tokens.push({
      type,
      value,
      lineBreakBefore: sawLineBreak,
      braceContext: top.kind === 'brace' ? top.braceKind : null,
    });
    sawLineBreak = false;
    lastClosedBraceWasExpr = false;
    lastClosedParenWasStmtHeader = false;
    lastClosedParenFnKind = null;
  };

  if (code.startsWith('#!')) {
    while (i < n && !isLineTerminator(code[i]!)) i++;
  }

  const readQuoted = (quote: string): string => {
    let val = '';
    i++; // consume opening quote
    while (i < n) {
      const ch = code[i]!;
      if (ch === '\\') {
        const dec = decodeEscape(code, i + 1);
        val += dec.char;
        i = dec.next;
        continue;
      }
      if (ch === quote) {
        i++;
        return val;
      }
      val += ch;
      i++;
    }
    return val;
  };

  const readTemplateSegment = (isStart: boolean): void => {
    let val = '';
    i++; // consume opening ` or closing }
    while (i < n) {
      const ch = code[i]!;
      if (ch === '\\') {
        const dec = decodeEscape(code, i + 1);
        val += dec.char;
        i = dec.next;
        continue;
      }
      if (ch === '`') {
        i++;
        pushToken(isStart ? 'template_full' : 'template_tail', val);
        return;
      }
      if (ch === '$' && code[i + 1] === '{') {
        i += 2;
        scopeStack.push({ kind: 'template', ternaryCount: 0, pendingFn: null, pendingClass: null });
        pushToken(isStart ? 'template_head' : 'template_middle', val);
        return;
      }
      val += ch;
      i++;
    }
    pushToken(isStart ? 'template_full' : 'template_tail', val);
  };

  const isMemberNameAt = (idx: number): boolean => {
    const before = tokens[idx - 1];
    return before?.type === 'punct' && (before.value === '.' || before.value === '?.' || before.value === '#');
  };

  const isExprPosition = (forBrace: boolean): boolean => {
    let checkIdx = tokens.length - 1;
    const prev = tokens[checkIdx];
    if (!prev) return false;
    if (!forBrace && prev.type === 'ident' && prev.value === 'async' && !isMemberNameAt(checkIdx)) {
      checkIdx--;
    }
    const p = tokens[checkIdx];
    if (!p) return false;
    if (p.type === 'template_head' || p.type === 'template_middle') return true;
    if (p.type === 'ident') {
      if (isMemberNameAt(checkIdx)) return false;
      if (p.value === 'default' && tokens[checkIdx - 1]?.type === 'ident' && tokens[checkIdx - 1]!.value === 'export') {
        return forBrace;
      }
      return EXPR_PREV_KEYWORDS.has(p.value);
    }
    if (p.type === 'punct') {
      if (p.value === '=>' || p.value === ';' || p.value === '}' || p.value === '{' || p.value === ')' || p.value === '++' || p.value === '--') {
        return false;
      }
      if (p.value === ':') {
        const top = topFrame();
        return checkIdx === lastTernaryColonIdx || (top.kind === 'brace' && top.braceKind === 'object');
      }
      if (p.value === ',') {
        const top = topFrame();
        if (top.kind === 'brace' && top.braceKind === 'object') return false;
      }
      return true;
    }
    return false;
  };

  const canStartRegex = (): boolean => {
    const prev = tokens[tokens.length - 1];
    if (!prev) return true;
    if (prev.type === 'template_head' || prev.type === 'template_middle') return true;
    if (prev.type === 'ident') return REGEX_PREV_KEYWORDS.has(prev.value);
    if (prev.type === 'punct') {
      if (prev.value === '}') return !lastClosedBraceWasExpr;
      if (prev.value === ')') return lastClosedParenWasStmtHeader;
      return !REGEX_BLOCKING_PUNCT.has(prev.value);
    }
    return false;
  };

  const isIdentStart = (ch: string): boolean => /[A-Za-z_$\u0080-\uffff]/.test(ch);
  const isIdentPart = (ch: string): boolean => /[A-Za-z0-9_$\u0080-\uffff]/.test(ch);

  while (i < n) {
    const ch = code[i]!;
    if (ch === ' ' || ch === '\t' || ch === '\r' || ch === '\n' || ch === '\f' || ch === '\v' || ch === '\u00a0' || ch === '\ufeff' || ch === '\u2028' || ch === '\u2029') {
      if (isLineTerminator(ch)) sawLineBreak = true;
      i++;
      continue;
    }
    if (ch === '/' && code[i + 1] === '/') {
      while (i < n && !isLineTerminator(code[i]!)) i++;
      continue;
    }
    if (ch === '/' && code[i + 1] === '*') {
      i += 2;
      while (i < n && !(code[i] === '*' && code[i + 1] === '/')) {
        if (isLineTerminator(code[i]!)) sawLineBreak = true;
        i++;
      }
      i += 2;
      continue;
    }
    if (ch === '/' && canStartRegex()) {
      const start = i;
      i++;
      let inClass = false;
      while (i < n) {
        const rc = code[i]!;
        if (rc === '\\') {
          i += 2;
          continue;
        }
        if (rc === '[') {
          inClass = true;
          i++;
          continue;
        }
        if (rc === ']') {
          inClass = false;
          i++;
          continue;
        }
        if (!inClass && rc === '/') {
          i++;
          break;
        }
        if (rc === '\n' || rc === '\r') break;
        i++;
      }
      while (i < n && /[a-zA-Z]/.test(code[i]!)) i++;
      pushToken('regex', code.slice(start, i));
      continue;
    }
    if (ch === '\'' || ch === '"') {
      pushToken('string', readQuoted(ch));
      continue;
    }
    if (ch === '`') {
      readTemplateSegment(true);
      continue;
    }
    if (ch === '{') {
      const top = topFrame();
      const prev = tokens[tokens.length - 1];
      let braceKind: BraceKind;
      if (prev?.type === 'punct' && prev.value === ')' && lastClosedParenFnKind !== null) {
        braceKind = lastClosedParenFnKind === 'expr' ? 'fn_expr' : 'block';
      } else if (top.pendingClass !== null) {
        braceKind = top.pendingClass.kind === 'expr' ? 'class_expr' : 'class_decl';
      } else {
        braceKind = isExprPosition(true) ? 'object' : 'block';
      }
      top.pendingFn = null;
      top.pendingClass = null;
      scopeStack.push({ kind: 'brace', braceKind, ternaryCount: 0, pendingFn: null, pendingClass: null });
      pushToken('punct', '{');
      i++;
      continue;
    }
    if (ch === '}') {
      const top = topFrame();
      if (top.kind === 'template') {
        scopeStack.pop();
        readTemplateSegment(false);
      } else {
        let wasExpr = false;
        if (scopeStack.length > 1 && top.kind === 'brace') {
          scopeStack.pop();
          wasExpr = top.braceKind === 'object' || top.braceKind === 'class_expr' || top.braceKind === 'fn_expr';
        }
        pushToken('punct', '}');
        lastClosedBraceWasExpr = wasExpr;
        i++;
      }
      continue;
    }
    if (ch === '(') {
      const top = topFrame();
      const prev = tokens[tokens.length - 1];
      let parenKind: 'expr' | 'stmt_header' | 'fn_decl_params' | 'fn_expr_params' = 'expr';
      if (top.pendingFn !== null) {
        parenKind = top.pendingFn.kind === 'expr' ? 'fn_expr_params' : 'fn_decl_params';
        top.pendingFn = null;
      } else if (prev?.type === 'ident' && !isMemberNameAt(tokens.length - 1) && STMT_HEADER_KEYWORDS.has(prev.value)) {
        parenKind = 'stmt_header';
      }
      if (top.pendingClass !== null && top.pendingClass.stage !== 'after_extends') {
        top.pendingClass = null;
      }
      scopeStack.push({ kind: 'paren', parenKind, ternaryCount: 0, pendingFn: null, pendingClass: null });
      pushToken('punct', '(');
      i++;
      continue;
    }
    if (ch === ')') {
      const top = topFrame();
      let wasStmtHeader = false;
      let fnKind: 'decl' | 'expr' | null = null;
      if (scopeStack.length > 1 && top.kind === 'paren') {
        scopeStack.pop();
        wasStmtHeader = top.parenKind === 'stmt_header';
        fnKind = top.parenKind === 'fn_expr_params' ? 'expr' : top.parenKind === 'fn_decl_params' ? 'decl' : null;
      }
      pushToken('punct', ')');
      lastClosedParenWasStmtHeader = wasStmtHeader;
      lastClosedParenFnKind = fnKind;
      i++;
      continue;
    }
    if (ch === '[') {
      const top = topFrame();
      top.pendingFn = null;
      if (top.pendingClass !== null && top.pendingClass.stage !== 'after_extends') {
        top.pendingClass = null;
      }
      scopeStack.push({ kind: 'bracket', ternaryCount: 0, pendingFn: null, pendingClass: null });
      pushToken('punct', '[');
      i++;
      continue;
    }
    if (ch === ']') {
      if (scopeStack.length > 1 && topFrame().kind === 'bracket') {
        scopeStack.pop();
      }
      pushToken('punct', ']');
      i++;
      continue;
    }
    if (/[0-9]/.test(ch) || (ch === '.' && i + 1 < n && /[0-9]/.test(code[i + 1]!))) {
      const start = i;
      if (ch === '0' && (code[i + 1] === 'x' || code[i + 1] === 'X' || code[i + 1] === 'b' || code[i + 1] === 'B' || code[i + 1] === 'o' || code[i + 1] === 'O')) {
        i += 2;
        while (i < n && /[0-9a-fA-F_]/.test(code[i]!)) i++;
      } else {
        while (i < n && /[0-9_]/.test(code[i]!)) i++;
        if (code[i] === '.' && code[i + 1] !== '.') {
          i++;
          while (i < n && /[0-9_]/.test(code[i]!)) i++;
        }
        if (code[i] === 'e' || code[i] === 'E') {
          i++;
          if (code[i] === '+' || code[i] === '-') i++;
          while (i < n && /[0-9_]/.test(code[i]!)) i++;
        }
      }
      if (code[i] === 'n') i++;
      pushToken('number', code.slice(start, i));
      continue;
    }
    if (isIdentStart(ch)) {
      const start = i;
      i++;
      while (i < n && isIdentPart(code[i]!)) i++;
      const word = code.slice(start, i);
      const prev = tokens[tokens.length - 1];
      const isMember = prev?.type === 'punct' && (prev.value === '.' || prev.value === '?.' || prev.value === '#');
      const top = topFrame();
      const inMemberContainer = top.kind === 'brace'
        && (top.braceKind === 'object' || top.braceKind === 'class_decl' || top.braceKind === 'class_expr');
      const expr = !isMember && (word === 'function' || word === 'class') ? isExprPosition(false) : false;
      pushToken('ident', word);
      // Object literals and class bodies cannot directly host FunctionDeclaration/ClassDeclaration statements;
      // a non-expression `class`/`function` there is a member name, not a header keyword.
      if (!isMember && (expr || !inMemberContainer)) {
        if (word === 'function') {
          top.pendingFn = { kind: expr ? 'expr' : 'decl', stage: 'after_fn' };
        } else if (word === 'class') {
          top.pendingClass = { kind: expr ? 'expr' : 'decl', stage: 'after_class' };
        }
      }
      continue;
    }
    if (ch === '?' && code[i + 1] === '.' && !(i + 2 < n && /[0-9]/.test(code[i + 2]!))) {
      pushToken('punct', '?.');
      i += 2;
      continue;
    }
    const multi = MULTI_CHAR_PUNCTUATORS.find(p => code.startsWith(p, i));
    if (multi) {
      pushToken('punct', multi);
      i += multi.length;
      continue;
    }
    if (ch === '?') {
      topFrame().ternaryCount++;
    } else if (ch === ':') {
      const top = topFrame();
      if (top.ternaryCount > 0) {
        top.ternaryCount--;
        lastTernaryColonIdx = tokens.length;
      }
    } else if (ch === ';') {
      const top = topFrame();
      top.ternaryCount = 0;
      top.pendingFn = null;
      top.pendingClass = null;
    }
    pushToken('punct', ch);
    i++;
  }

  return tokens;
}

function findMatchingClose(tokens: readonly JsToken[], openIdx: number): number {
  const open = tokens[openIdx];
  if (!open) return -1;
  const isOpen = (t: JsToken): boolean =>
    (t.type === 'punct' && (t.value === '(' || t.value === '[' || t.value === '{')) || t.type === 'template_head';
  const matches = (o: JsToken, c: JsToken): boolean => {
    if (o.type === 'template_head') return c.type === 'template_tail';
    if (o.type !== 'punct' || c.type !== 'punct') return false;
    return (o.value === '(' && c.value === ')') || (o.value === '[' && c.value === ']') || (o.value === '{' && c.value === '}');
  };
  const stack: JsToken[] = [open];
  for (let i = openIdx + 1; i < tokens.length; i++) {
    const t = tokens[i]!;
    if (isOpen(t)) {
      stack.push(t);
    } else if ((t.type === 'punct' && (t.value === ')' || t.value === ']' || t.value === '}')) || t.type === 'template_tail') {
      const top = stack.pop();
      if (!top || !matches(top, t)) return -1;
      if (stack.length === 0) return i;
    }
  }
  return -1;
}

function firstCallArgTokens(tokens: readonly JsToken[], openParenIdx: number, closeParenIdx: number): JsToken[] {
  let depth = 0;
  const out: JsToken[] = [];
  for (let i = openParenIdx + 1; i < closeParenIdx; i++) {
    const t = tokens[i]!;
    if ((t.type === 'punct' && (t.value === '(' || t.value === '[' || t.value === '{')) || t.type === 'template_head') {
      depth++;
    } else if ((t.type === 'punct' && (t.value === ')' || t.value === ']' || t.value === '}')) || t.type === 'template_tail') {
      depth--;
    } else if (depth === 0 && t.type === 'punct' && t.value === ',') {
      break;
    }
    out.push(t);
  }
  return out;
}

function unwrapParens(tokens: readonly JsToken[]): readonly JsToken[] {
  let slice = tokens;
  while (
    slice.length >= 2
    && slice[0]!.type === 'punct' && slice[0]!.value === '('
    && slice[slice.length - 1]!.type === 'punct' && slice[slice.length - 1]!.value === ')'
  ) {
    if (findMatchingClose(slice, 0) !== slice.length - 1) break;
    slice = slice.slice(1, -1);
  }
  return slice;
}

// Extract static ESM import/export and dynamic import() specifiers across expressions and template literals,
// flagging unresolvable dynamic import() or require() calls so they cannot silently bypass closure verification.
function analyzeModuleDependencies(code: string): { specifiers: string[]; issues: string[] } {
  const tokens = tokenizeJs(code);
  const specifiers: string[] = [];
  const issues: string[] = [];

  const isMemberAccess = (idx: number): boolean =>
    idx > 0 && tokens[idx - 1]!.type === 'punct'
    && (tokens[idx - 1]!.value === '.' || tokens[idx - 1]!.value === '?.' || tokens[idx - 1]!.value === '#');

  const isMethodDefinition = (callIdentIdx: number, closeParenIdx: number): boolean => {
    const after = tokens[closeParenIdx + 1];
    if (!after || after.type !== 'punct' || after.value !== '{') return false;
    if (isMemberAccess(callIdentIdx)) return false;
    const ctx = tokens[callIdentIdx]!.braceContext;
    if (ctx !== 'object' && ctx !== 'class_decl' && ctx !== 'class_expr') return false;

    const isClassElementBoundary = (startIdx: number, allowAsi: boolean): boolean => {
      const before = startIdx > 0 ? tokens[startIdx - 1] : undefined;
      if (!before) return false;
      if (ctx === 'object') {
        return before.type === 'punct' && (before.value === '{' || before.value === ',');
      }
      if (before.type === 'punct' && (before.value === '{' || before.value === ';' || before.value === '}')) {
        return true;
      }
      if (!allowAsi) return false;
      const firstMethodTok = tokens[startIdx]!;
      const canEndClassField =
        (before.type === 'ident' && (!EXPR_PREV_KEYWORDS.has(before.value) || isMemberAccess(startIdx - 1)))
        || before.type === 'number'
        || before.type === 'string'
        || before.type === 'template_full'
        || before.type === 'template_tail'
        || before.type === 'regex'
        || (before.type === 'punct' && (before.value === ')' || before.value === ']' || before.value === '++' || before.value === '--'));
      return firstMethodTok.lineBreakBefore && canEndClassField;
    };

    const isMod = (idx: number, name: string): boolean =>
      idx >= 0 && tokens[idx]!.type === 'ident' && tokens[idx]!.value === name && !isMemberAccess(idx);

    const withOptionalStatic = (startIdx: number, allowAsi: boolean): boolean =>
      isClassElementBoundary(startIdx, allowAsi)
      || (ctx !== 'object' && isMod(startIdx - 1, 'static') && isClassElementBoundary(startIdx - 1, true));

    // Generator prefix `*` cannot start a class element via ASI (it parses as multiplication).
    if (callIdentIdx > 0 && tokens[callIdentIdx - 1]!.type === 'punct' && tokens[callIdentIdx - 1]!.value === '*') {
      const starIdx = callIdentIdx - 1;
      if (isClassElementBoundary(starIdx, false)) return true;
      if (isMod(starIdx - 1, 'async') && !tokens[starIdx]!.lineBreakBefore && withOptionalStatic(starIdx - 1, true)) {
        return true;
      }
      return ctx !== 'object' && isMod(starIdx - 1, 'static') && isClassElementBoundary(starIdx - 1, true);
    }

    // Check unprefixed method boundary before peeling `async`/`get`/`set`/`static` so a prior class field
    // value ending in one of those identifiers (e.g. `x = async\n import(x) {}`) does not cross `=` or `.`.
    if (isClassElementBoundary(callIdentIdx, true)) return true;
    if (isMod(callIdentIdx - 1, 'async') && !tokens[callIdentIdx]!.lineBreakBefore && withOptionalStatic(callIdentIdx - 1, true)) {
      return true;
    }
    if ((isMod(callIdentIdx - 1, 'get') || isMod(callIdentIdx - 1, 'set')) && withOptionalStatic(callIdentIdx - 1, true)) {
      return true;
    }
    return ctx !== 'object' && isMod(callIdentIdx - 1, 'static') && isClassElementBoundary(callIdentIdx - 1, true);
  };

  const isFnOrClassDeclName = (identIdx: number): boolean => {
    const prev = tokens[identIdx - 1];
    if (prev?.type === 'ident' && (prev.value === 'function' || prev.value === 'class')) return true;
    return prev?.type === 'punct' && prev.value === '*'
      && tokens[identIdx - 2]?.type === 'ident' && tokens[identIdx - 2]!.value === 'function';
  };

  const inspectCallFirstArg = (kind: 'import' | 'require', callIdentIdx: number, openParenIdx: number): void => {
    const closeIdx = findMatchingClose(tokens, openParenIdx);
    if (closeIdx === -1) {
      issues.push(`unterminated dynamic ${kind}()`);
      return;
    }
    const firstArg = firstCallArgTokens(tokens, openParenIdx, closeIdx);
    const afterIsMethodBody = isMethodDefinition(callIdentIdx, closeIdx);
    if (firstArg.length === 0) {
      if (!afterIsMethodBody) issues.push(`empty dynamic ${kind}()`);
      return;
    }
    if (afterIsMethodBody) return;
    const unwrapped = unwrapParens(firstArg);
    if (unwrapped.length === 1 && (unwrapped[0]!.type === 'string' || unwrapped[0]!.type === 'template_full')) {
      specifiers.push(unwrapped[0]!.value);
    } else {
      issues.push(`unresolvable dynamic ${kind}() specifier`);
    }
  };

  for (let k = 0; k < tokens.length; k++) {
    const t = tokens[k]!;
    if (t.type !== 'ident') continue;

    if (
      (t.value === 'getBuiltinModule' || t.value === 'createRequire' || t.value === 'dlopen')
      && tokens[k + 1]?.type === 'punct' && tokens[k + 1]!.value === '('
    ) {
      if (!isFnOrClassDeclName(k)) {
        const closeIdx = findMatchingClose(tokens, k + 1);
        if (closeIdx === -1 || !isMethodDefinition(k, closeIdx)) {
          issues.push(`disallowed dynamic loader call ${t.value}()`);
        }
      }
      continue;
    }

    if (isMemberAccess(k)) continue;

    if (t.value === 'require') {
      if (isFnOrClassDeclName(k)) continue;
      if (tokens[k + 1]?.type === 'punct' && tokens[k + 1]!.value === '(') {
        inspectCallFirstArg('require', k, k + 1);
      }
      continue;
    }

    if (t.value === 'import') {
      const next = tokens[k + 1];
      if (!next) continue;
      if (next.type === 'punct' && (next.value === '.' || next.value === ':')) continue;
      if (next.type === 'punct' && next.value === '(') {
        inspectCallFirstArg('import', k, k + 1);
        // Advance only past `import(` so any nested import() in remaining arguments is also scanned.
        k += 1;
        continue;
      }
      if (next.type === 'string') {
        specifiers.push(next.value);
        k += 1;
        continue;
      }
      let braceDepth = 0;
      for (let j = k + 1; j < tokens.length; j++) {
        const st = tokens[j]!;
        if (st.type === 'punct' && st.value === '{') {
          braceDepth++;
        } else if (st.type === 'punct' && st.value === '}') {
          braceDepth = Math.max(0, braceDepth - 1);
        } else if (braceDepth === 0) {
          if (st.type === 'ident' && st.value === 'from' && tokens[j + 1]?.type === 'string') {
            specifiers.push(tokens[j + 1]!.value);
            k = j + 1;
            break;
          }
          if ((st.type === 'punct' && st.value === ';') || (st.type === 'ident' && (st.value === 'import' || st.value === 'export'))) {
            break;
          }
        }
      }
      continue;
    }

    if (t.value === 'export') {
      const next = tokens[k + 1];
      if (!next || (next.type === 'punct' && next.value === ':')) continue;
      if (next.type === 'punct' && next.value === '*') {
        if (tokens[k + 2]?.type === 'ident' && tokens[k + 2]!.value === 'from' && tokens[k + 3]?.type === 'string') {
          specifiers.push(tokens[k + 3]!.value);
          k += 3;
        } else if (
          tokens[k + 2]?.type === 'ident'
          && tokens[k + 2]!.value === 'as'
          && tokens[k + 4]?.type === 'ident'
          && tokens[k + 4]!.value === 'from'
          && tokens[k + 5]?.type === 'string'
        ) {
          specifiers.push(tokens[k + 5]!.value);
          k += 5;
        }
        continue;
      }
      if (next.type === 'punct' && next.value === '{') {
        const closeBrace = findMatchingClose(tokens, k + 1);
        if (
          closeBrace !== -1
          && tokens[closeBrace + 1]?.type === 'ident'
          && tokens[closeBrace + 1]!.value === 'from'
          && tokens[closeBrace + 2]?.type === 'string'
        ) {
          specifiers.push(tokens[closeBrace + 2]!.value);
          k = closeBrace + 2;
        }
      }
    }
  }

  return { specifiers, issues };
}

function resolveBridgeArtifactClosure(
  bridge: string,
  runnersDirOverride?: string,
): { distRoot: string; realDistRoot: string; relFiles: Set<string>; absFiles: string[] } {
  const runnersDir = runnersDirOverride ? resolveFilePath(runnersDirOverride) : dirname(bridgeScript(bridge));
  const entryScript = join(runnersDir, `${bridge}.js`);
  if (!existsSync(entryScript) || !statSync(entryScript).isFile()) {
    throw new Error(`artifact_boundary_invalid: missing bridge artifact entrypoint ${entryScript}`);
  }
  const distRoot = basename(runnersDir) === 'runners' ? dirname(runnersDir) : runnersDir;
  if (!existsSync(distRoot) || !statSync(distRoot).isDirectory()) {
    throw new Error(`artifact_boundary_invalid: artifact root missing: ${distRoot}`);
  }
  const realDistRoot = realpathSync(distRoot);

  const queue: string[] = [entryScript];
  const expected = BRIDGE_ARTIFACT_FILES[bridge];
  if (expected) {
    for (const rel of expected) {
      const full = join(distRoot, rel);
      if (!existsSync(full) || !statSync(full).isFile()) {
        throw new Error(`artifact_boundary_invalid: missing bridge artifact file ${full}`);
      }
      queue.push(full);
    }
  }

  const visited = new Set<string>();
  const relFiles = new Set<string>();
  const absFiles: string[] = [];

  while (queue.length > 0) {
    const file = queue.pop()!;
    const realFile = realpathSync(file);
    if (visited.has(realFile)) continue;
    if (!isWithinDir(realDistRoot, realFile)) {
      throw new Error(`artifact_boundary_invalid: module ${file} escapes artifact root ${distRoot}`);
    }
    visited.add(realFile);
    const rel = relative(realDistRoot, realFile).split(/[\\/]/).join(posix.sep);
    relFiles.add(rel);
    absFiles.push(realFile);

    const code = readFileSync(realFile, 'utf8');
    const deps = analyzeModuleDependencies(code);
    if (deps.issues.length > 0) {
      throw new Error(`artifact_boundary_invalid: ${deps.issues[0]} in ${rel}`);
    }
    for (const spec of deps.specifiers) {
      if (spec === 'node:module') {
        throw new Error(`artifact_boundary_invalid: disallowed module specifier '${spec}' in ${rel}`);
      }
      if (spec.startsWith('node:')) continue;
      if (!spec.startsWith('./') && !spec.startsWith('../')) {
        throw new Error(`artifact_boundary_invalid: non-local module specifier '${spec}' in ${rel}`);
      }
      const target = resolve(dirname(realFile), spec);
      if (!existsSync(target) || !statSync(target).isFile()) {
        throw new Error(`artifact_boundary_invalid: missing imported module '${spec}' referenced by ${rel}`);
      }
      queue.push(target);
    }
  }

  return { distRoot, realDistRoot, relFiles, absFiles };
}

export function computeBridgeArtifactSha256(
  bridge: string,
  artifactPath?: string | null,
  runnersDirOverride?: string,
): string {
  const closure = resolveBridgeArtifactClosure(bridge, runnersDirOverride);
  if (artifactPath !== undefined && artifactPath !== null) {
    if (!artifactPath.trim()) {
      throw new Error('artifact_boundary_invalid: artifact_path must be a non-empty directory path');
    }
    const resolved = resolveFilePath(artifactPath);
    if (!existsSync(resolved)) {
      throw new Error(`artifact_boundary_invalid: artifact path missing: ${artifactPath}`);
    }
    const st = statSync(resolved);
    if (!st.isDirectory()) {
      throw new Error(`artifact_boundary_invalid: artifact_path must be a directory: ${artifactPath}`);
    }
    const realArtifactRoot = realpathSync(resolved);
    for (const absFile of closure.absFiles) {
      if (!isWithinDir(realArtifactRoot, absFile)) {
        throw new Error(
          `artifact_boundary_invalid: bridge artifact ${absFile} is outside registered artifact_path ${artifactPath}`,
        );
      }
    }
    return computeArtifactManifestSha256(resolved);
  }
  return computeArtifactManifestSha256(closure.distRoot, rel => closure.relFiles.has(rel));
}

function majorMinor(version: string): string | null {
  const m = /^(\d+)\.(\d+)(?:\.\d+.*)?$/.exec(version);
  return m ? `${m[1]}.${m[2]}` : null;
}

export function parseAdmissionRecord(raw: unknown, fallbackRunner?: string): AdmissionRecord {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    invalid('admission entry must be an object');
  }
  const obj = raw as Record<string, unknown>;
  const runner = typeof obj.runner === 'string' ? obj.runner : fallbackRunner;
  if (typeof runner !== 'string' || !SLUG_RE.test(runner) || runner === '__proto__' || runner === 'constructor') {
    invalid(`invalid runner id: ${String(runner)}`);
  }
  if (typeof obj.bridge_version !== 'string' || !obj.bridge_version) {
    invalid(`${runner}.bridge_version must be a non-empty string`);
  }
  const suite = obj.suite === undefined ? DEFAULT_SUITE : obj.suite;
  if (typeof suite !== 'string' || !suite) {
    invalid(`${runner}.suite must be a non-empty string`);
  }
  if (typeof obj.suite_version !== 'string' || !majorMinor(obj.suite_version)) {
    invalid(`${runner}.suite_version must be a semver string`);
  }
  const protocolVersion = obj.protocol_version === undefined ? DEFAULT_PROTOCOL_VERSION : obj.protocol_version;
  if (typeof protocolVersion !== 'string' || !protocolVersion) {
    invalid(`${runner}.protocol_version must be a non-empty string`);
  }
  if (typeof obj.report_sha256 !== 'string' || !SHA256_RE.test(obj.report_sha256)) {
    invalid(`${runner}.report_sha256 must be a 64-char lowercase hex sha256`);
  }
  if (typeof obj.artifact_sha256 !== 'string' || !SHA256_RE.test(obj.artifact_sha256)) {
    invalid(`${runner}.artifact_sha256 must be a 64-char lowercase hex sha256`);
  }
  if (typeof obj.admitted_at !== 'string' || !Number.isFinite(Date.parse(obj.admitted_at))) {
    invalid(`${runner}.admitted_at must be a valid ISO timestamp`);
  }
  const expiresAt = obj.expires_at === undefined ? null : obj.expires_at;
  if (expiresAt !== null && (typeof expiresAt !== 'string' || !Number.isFinite(Date.parse(expiresAt)))) {
    invalid(`${runner}.expires_at must be null or a valid ISO timestamp`);
  }
  const status = obj.status === undefined ? 'admitted' : obj.status;
  if (status !== 'admitted' && status !== 'suspended') {
    invalid(`${runner}.status must be 'admitted' or 'suspended'`);
  }
  const profiles = obj.profiles === undefined ? ['core'] : obj.profiles;
  if (!Array.isArray(profiles) || profiles.some(p => typeof p !== 'string' || !p)) {
    invalid(`${runner}.profiles must be an array of strings`);
  }
  if (obj.report_path !== undefined && obj.report_path !== null && typeof obj.report_path !== 'string') {
    invalid(`${runner}.report_path must be string or null`);
  }
  if (obj.artifact_path !== undefined && obj.artifact_path !== null && typeof obj.artifact_path !== 'string') {
    invalid(`${runner}.artifact_path must be string or null`);
  }
  if (obj.native_version !== undefined && obj.native_version !== null && typeof obj.native_version !== 'string') {
    invalid(`${runner}.native_version must be string or null`);
  }
  if (obj.source !== undefined && obj.source !== null && typeof obj.source !== 'string') {
    invalid(`${runner}.source must be string or null`);
  }

  return {
    runner,
    bridge_version: obj.bridge_version,
    suite,
    suite_version: obj.suite_version,
    protocol_version: protocolVersion,
    report_sha256: obj.report_sha256,
    artifact_sha256: obj.artifact_sha256,
    profiles: [...profiles],
    admitted_at: obj.admitted_at,
    expires_at: expiresAt,
    status,
    ...(obj.report_path !== undefined ? { report_path: obj.report_path } : {}),
    ...(obj.artifact_path !== undefined ? { artifact_path: obj.artifact_path } : {}),
    ...(obj.native_version !== undefined ? { native_version: obj.native_version } : {}),
    ...(obj.source !== undefined ? { source: obj.source } : {}),
  };
}

export function parseAdmissionRegistry(value: unknown): AdmissionRecord[] {
  let items: AdmissionRecord[];
  if (Array.isArray(value)) {
    items = value.map(v => parseAdmissionRecord(v));
  } else if (value && typeof value === 'object') {
    const obj = value as Record<string, unknown>;
    if (Array.isArray(obj.records)) {
      items = obj.records.map(v => parseAdmissionRecord(v));
    } else {
      items = Object.entries(obj).map(([k, v]) => parseAdmissionRecord(v, k));
    }
  } else {
    invalid('expected array, { records: [...] }, or object keyed by runner id');
  }
  const seen = new Set<string>();
  for (const item of items) {
    if (seen.has(item.runner)) invalid(`duplicate runner entry: ${item.runner}`);
    seen.add(item.runner);
  }
  return items;
}

export function loadAdmissionRegistry(env: NodeJS.ProcessEnv = process.env): AdmissionRecord[] | null {
  const file = env.MAC_ADMISSION_REGISTRY;
  if (!file) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(resolveFilePath(file), 'utf8'));
  } catch (e) {
    invalid(`MAC_ADMISSION_REGISTRY ${file}: ${(e as Error).message}`);
  }
  return parseAdmissionRegistry(parsed);
}

export function ensureAdmissionSchema(db: DatabaseSync): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS runner_admissions (
      runner TEXT PRIMARY KEY,
      payload TEXT NOT NULL,
      updated_at INTEGER NOT NULL
    );
  `);
}

export function upsertAdmission(db: DatabaseSync, input: AdmissionRecordInput, now = Date.now()): AdmissionRecord {
  ensureAdmissionSchema(db);
  const record = parseAdmissionRecord(input);
  db.prepare('INSERT INTO runner_admissions(runner, payload, updated_at) VALUES (?,?,?) ON CONFLICT(runner) DO UPDATE SET payload=excluded.payload, updated_at=excluded.updated_at')
    .run(record.runner, JSON.stringify(record), now);
  return record;
}

export function getAdmission(db: DatabaseSync, runner: string): AdmissionRecord | null {
  ensureAdmissionSchema(db);
  const row = db.prepare('SELECT payload FROM runner_admissions WHERE runner=?').get(runner) as { payload: string } | undefined;
  return row ? (JSON.parse(row.payload) as AdmissionRecord) : null;
}

export function listAdmissions(db: DatabaseSync): AdmissionRecord[] {
  ensureAdmissionSchema(db);
  const rows = db.prepare('SELECT payload FROM runner_admissions ORDER BY runner ASC').all() as { payload: string }[];
  return rows.map(r => JSON.parse(r.payload) as AdmissionRecord);
}

export function deleteAdmission(db: DatabaseSync, runner: string): boolean {
  ensureAdmissionSchema(db);
  const result = db.prepare('DELETE FROM runner_admissions WHERE runner=?').run(runner);
  return Number(result.changes) > 0;
}

// Build an admission record from a mac.conformance-report/0.2 JSON object (§16.5).
// Requires a persisted report file on disk (reportPath) whose contents match the report object.
export function admissionFromConformanceReport(
  report: unknown,
  options: {
    reportPath?: string | null;
    artifactPath?: string | null;
    runnersDir?: string;
    expiresAt?: string | null;
    status?: 'admitted' | 'suspended';
  } = {},
): AdmissionRecord {
  if (typeof options.reportPath !== 'string' || !options.reportPath.trim()) {
    invalid('conformance_report_missing: reportPath is required');
  }
  const resolvedReportPath = resolveFilePath(options.reportPath);
  if (!existsSync(resolvedReportPath) || !statSync(resolvedReportPath).isFile()) {
    invalid(`conformance_report_missing: report file missing at ${options.reportPath}`);
  }
  const rawBytes = readFileSync(resolvedReportPath);
  let fileReport: unknown;
  try {
    fileReport = JSON.parse(rawBytes.toString('utf8'));
  } catch (e) {
    invalid(`conformance report at ${options.reportPath} is not valid JSON: ${(e as Error).message}`);
  }
  if (!fileReport || typeof fileReport !== 'object' || Array.isArray(fileReport)) {
    invalid('conformance report must be an object');
  }
  if (report !== undefined && report !== null && canonicalJson(fileReport) !== canonicalJson(report)) {
    invalid(`conformance report object does not match file contents at ${options.reportPath}`);
  }
  const r = fileReport as Record<string, unknown>;
  if (r.schema !== 'mac.conformance-report/0.2') invalid(`unsupported conformance report schema: ${String(r.schema)}`);
  if (r.suite !== DEFAULT_SUITE) invalid(`conformance report suite must be ${DEFAULT_SUITE}`);
  if (r.result !== 'pass') invalid(`conformance report result is not pass: ${String(r.result)}`);
  const subject = r.subject as Record<string, unknown> | undefined;
  if (
    !subject
    || typeof subject !== 'object'
    || Array.isArray(subject)
    || typeof subject.runner_id !== 'string'
    || typeof subject.impl_version !== 'string'
  ) {
    invalid('conformance report missing subject.runner_id or subject.impl_version');
  }
  if (typeof subject.artifact_sha256 !== 'string' || !SHA256_RE.test(subject.artifact_sha256)) {
    invalid('conformance report missing valid subject.artifact_sha256');
  }
  if (options.artifactPath !== undefined && options.artifactPath !== null || options.runnersDir || Object.hasOwn(BRIDGE_ARTIFACT_FILES, subject.runner_id)) {
    const actualArtifactSha = computeBridgeArtifactSha256(subject.runner_id, options.artifactPath, options.runnersDir);
    if (actualArtifactSha !== subject.artifact_sha256) {
      invalid(`conformance report subject.artifact_sha256 (${subject.artifact_sha256}) does not match artifact (${actualArtifactSha})`);
    }
  }
  if (!Array.isArray(r.profiles)) {
    invalid('conformance report missing profiles array');
  }
  const profileEntries = r.profiles as { id?: unknown; required?: unknown; status?: unknown }[];
  if (profileEntries.some(p => p && p.required === true && p.status !== 'pass')) {
    invalid('conformance report has failing required profile');
  }
  if (Array.isArray(r.cases) && (r.cases as { status?: unknown }[]).some(c => c && c.status === 'fail')) {
    invalid('conformance report has failing case');
  }
  const reportSha = sha256Hex(rawBytes);
  const profiles = [...new Set(profileEntries.filter(p => p.status === 'pass' && typeof p.id === 'string').map(p => p.id as string))];
  if (!profiles.includes('core')) {
    invalid('conformance report must pass core profile');
  }
  const admittedAt = typeof r.finished_at === 'string' && Number.isFinite(Date.parse(r.finished_at))
    ? r.finished_at
    : new Date().toISOString();

  return parseAdmissionRecord({
    runner: subject.runner_id,
    bridge_version: subject.impl_version,
    suite: r.suite,
    suite_version: r.suite_version,
    protocol_version: r.protocol_version,
    report_sha256: reportSha,
    artifact_sha256: subject.artifact_sha256,
    profiles,
    admitted_at: admittedAt,
    expires_at: options.expiresAt ?? null,
    status: options.status ?? 'admitted',
    report_path: options.reportPath,
    artifact_path: options.artifactPath ?? null,
    native_version: typeof subject.native_version === 'string' ? subject.native_version : null,
    source: 'conformance-report',
  });
}

// Build an admission record for one of the 2026-12-02 live-certified runners from docs/runner-certification.md.
// Refuses to re-bless modified artifacts or modified certification documents with the 2026-12-02 certification.
export function admissionFromCertificationDoc(
  runner: string,
  options: {
    reportPath?: string;
    runnersDir?: string;
    artifactPath?: string | null;
    expiresAt?: string | null;
  } = {},
): AdmissionRecord {
  const spec = CERTIFIED_LIVE_RUNNERS_2026_12_02.find(s => s.runner === runner);
  if (!spec) {
    throw new Error(`runner_unadmitted: runner '${runner}' is not listed in 2026-12-02 live certification`);
  }
  const reportPath = options.reportPath ?? defaultCertificationDocPath();
  if (!existsSync(resolveFilePath(reportPath))) {
    throw new Error(`conformance_report_missing: certification document missing at ${reportPath}`);
  }
  const reportSha = sha256File(reportPath);
  if (reportSha !== spec.report_sha256) {
    throw new Error(
      `report_hash_mismatch: certification document at ${reportPath} (${reportSha}) does not match 2026-12-02 certification (${spec.report_sha256})`,
    );
  }
  const actualArtifactSha = computeBridgeArtifactSha256(runner, options.artifactPath, options.runnersDir);
  if (actualArtifactSha !== spec.artifact_sha256) {
    throw new Error(
      `artifact_changed: runner '${runner}' artifact (${actualArtifactSha}) changed since 2026-12-02 certification (${spec.artifact_sha256}); run conformance suite for a new report`,
    );
  }
  return parseAdmissionRecord({
    runner: spec.runner,
    bridge_version: spec.bridge_version,
    suite: spec.suite,
    suite_version: spec.suite_version,
    protocol_version: spec.protocol_version,
    report_sha256: spec.report_sha256,
    artifact_sha256: spec.artifact_sha256,
    profiles: spec.profiles,
    admitted_at: spec.admitted_at,
    expires_at: options.expiresAt ?? null,
    status: 'admitted',
    report_path: reportPath,
    artifact_path: options.artifactPath ?? null,
    source: '2026-12-02-live',
  });
}

export function defaultCertifiedAdmissions(options: {
  runners?: readonly string[];
  reportPath?: string;
  runnersDir?: string;
  expiresAt?: string | null;
} = {}): AdmissionRecord[] {
  const selected = options.runners ?? CERTIFIED_LIVE_RUNNERS_2026_12_02.map(s => s.runner);
  return selected.map(r => admissionFromCertificationDoc(r, {
    ...(options.reportPath ? { reportPath: options.reportPath } : {}),
    ...(options.runnersDir ? { runnersDir: options.runnersDir } : {}),
    ...(options.expiresAt !== undefined ? { expiresAt: options.expiresAt } : {}),
  }));
}

export function verifyRunnerAdmission(params: {
  runner: string;
  record: AdmissionRecord | null;
  runnerCap?: RunnerCapability | undefined;
  hostConfig?: HostConfig | undefined;
  expectedSuiteVersion?: string;
  expectedProtocolVersion?: string;
  now?: number;
  runnersDir?: string;
}): AdmissionCheckResult {
  const {
    runner,
    record,
    runnerCap,
    hostConfig,
    expectedSuiteVersion = DEFAULT_SUITE_VERSION,
    expectedProtocolVersion = runnerCap?.protocol_version ?? DEFAULT_PROTOCOL_VERSION,
    now = Date.now(),
    runnersDir,
  } = params;

  if (!record) {
    return {
      ok: false,
      code: 'runner_unadmitted',
      reason: 'conformance_report_missing',
      message: `Runner '${runner}' has no admission registry entry`,
    };
  }
  if (record.runner !== runner) {
    return {
      ok: false,
      code: 'runner_admission_identity_mismatch',
      reason: 'report_identity_mismatch',
      message: `Runner '${runner}' admission entry identity '${record.runner}' does not match`,
    };
  }
  if (record.status === 'suspended') {
    return {
      ok: false,
      code: 'runner_admission_suspended',
      reason: 'suspended',
      message: `Runner '${runner}' admission is suspended`,
    };
  }
  if (record.expires_at !== null) {
    const expiresMs = Date.parse(record.expires_at);
    if (!Number.isFinite(expiresMs) || expiresMs <= now) {
      return {
        ok: false,
        code: 'runner_admission_expired',
        reason: 'admission_expired',
        message: `Runner '${runner}' admission expired at ${record.expires_at}`,
      };
    }
  }
  if (record.suite !== DEFAULT_SUITE) {
    return {
      ok: false,
      code: 'runner_admission_identity_mismatch',
      reason: 'report_identity_mismatch',
      message: `Runner '${runner}' suite '${record.suite}' does not match expected '${DEFAULT_SUITE}'`,
    };
  }
  if (majorMinor(record.suite_version) !== majorMinor(expectedSuiteVersion)) {
    return {
      ok: false,
      code: 'runner_admission_version_mismatch',
      reason: 'suite_version_mismatch',
      message: `Runner '${runner}' suite_version '${record.suite_version}' does not match '${expectedSuiteVersion}'`,
    };
  }
  if (record.protocol_version !== expectedProtocolVersion) {
    return {
      ok: false,
      code: 'runner_admission_version_mismatch',
      reason: 'protocol_version_mismatch',
      message: `Runner '${runner}' protocol_version '${record.protocol_version}' does not match '${expectedProtocolVersion}'`,
    };
  }
  if (runnerCap) {
    if (runnerCap.admission.status !== 'admitted') {
      return {
        ok: false,
        code: 'runner_admission_suspended',
        reason: 'suspended',
        message: `Runner '${runner}' capability admission status is '${runnerCap.admission.status}'`,
      };
    }
    if (runnerCap.impl_version !== record.bridge_version) {
      return {
        ok: false,
        code: 'runner_admission_version_mismatch',
        reason: 'report_identity_mismatch',
        message: `Runner '${runner}' bridge_version '${record.bridge_version}' does not match capability impl_version '${runnerCap.impl_version}'`,
      };
    }
    if (runnerCap.admission.report_sha256 !== ZERO_SHA256 && runnerCap.admission.report_sha256 !== record.report_sha256) {
      return {
        ok: false,
        code: 'runner_admission_hash_mismatch',
        reason: 'report_hash_mismatch',
        message: `Runner '${runner}' capability report_sha256 does not match registered report_sha256`,
      };
    }
    if (runnerCap.admission.artifact_sha256 !== ZERO_SHA256 && runnerCap.admission.artifact_sha256 !== record.artifact_sha256) {
      return {
        ok: false,
        code: 'runner_admission_hash_mismatch',
        reason: 'artifact_changed',
        message: `Runner '${runner}' capability artifact_sha256 does not match registered artifact_sha256`,
      };
    }
  }
  if (record.report_sha256 === ZERO_SHA256 || record.artifact_sha256 === ZERO_SHA256) {
    return {
      ok: false,
      code: 'runner_admission_hash_mismatch',
      reason: 'artifact_changed',
      message: `Runner '${runner}' admission contains placeholder zero sha256`,
    };
  }

  let bridge = runner;
  if (hostConfig) {
    try {
      bridge = bridgeOf(runner, hostConfig);
    } catch {
      if (!record.artifact_path) {
        return {
          ok: false,
          code: 'runner_unknown',
          reason: 'artifact_boundary_invalid',
          message: `Runner '${runner}' has no launchable bridge`,
        };
      }
    }
  }
  let actualArtifactSha: string;
  try {
    actualArtifactSha = computeBridgeArtifactSha256(bridge, record.artifact_path, runnersDir);
  } catch (err) {
    return {
      ok: false,
      code: 'runner_admission_hash_mismatch',
      reason: 'artifact_boundary_invalid',
      message: `Runner '${runner}' artifact verification failed: ${err instanceof Error ? err.message : String(err)}`,
    };
  }
  if (actualArtifactSha !== record.artifact_sha256) {
    return {
      ok: false,
      code: 'runner_admission_hash_mismatch',
      reason: 'artifact_changed',
      message: `Runner '${runner}' artifact_sha256 mismatch (expected ${actualArtifactSha}, registered ${record.artifact_sha256})`,
    };
  }

  if (typeof record.report_path !== 'string' || !record.report_path.trim()) {
    return {
      ok: false,
      code: 'runner_unadmitted',
      reason: 'conformance_report_missing',
      message: `Runner '${runner}' admission is missing conformance report_path`,
    };
  }
  const resolvedReport = resolveFilePath(record.report_path);
  if (!existsSync(resolvedReport) || !statSync(resolvedReport).isFile()) {
    return {
      ok: false,
      code: 'runner_admission_hash_mismatch',
      reason: 'conformance_report_missing',
      message: `Runner '${runner}' certification report missing at ${record.report_path}`,
    };
  }
  const rawReport = readFileSync(resolvedReport);
  const actualReportSha = sha256Hex(rawReport);
  if (actualReportSha !== record.report_sha256) {
    return {
      ok: false,
      code: 'runner_admission_hash_mismatch',
      reason: 'report_hash_mismatch',
      message: `Runner '${runner}' report_sha256 mismatch (expected ${actualReportSha}, registered ${record.report_sha256})`,
    };
  }

  if (record.source === '2026-12-02-live') {
    const spec = CERTIFIED_LIVE_RUNNERS_2026_12_02.find(s => s.runner === runner);
    if (
      !spec
      || record.report_sha256 !== spec.report_sha256
      || record.artifact_sha256 !== spec.artifact_sha256
      || record.admitted_at !== spec.admitted_at
      || record.bridge_version !== spec.bridge_version
    ) {
      return {
        ok: false,
        code: 'runner_admission_identity_mismatch',
        reason: 'report_identity_mismatch',
        message: `Runner '${runner}' does not match pinned 2026-12-02 live certification`,
      };
    }
  } else {
    const contentFailure = verifyConformanceReportContent({
      runner,
      record,
      rawReport,
      runnerCap,
    });
    if (contentFailure) return contentFailure;
  }

  return { ok: true, record };
}

function verifyConformanceReportContent(params: {
  runner: string;
  record: AdmissionRecord;
  rawReport: Buffer;
  runnerCap?: RunnerCapability | undefined;
}): AdmissionCheckResult | null {
  const { runner, record, rawReport, runnerCap } = params;
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawReport.toString('utf8'));
  } catch {
    return {
      ok: false,
      code: 'runner_admission_identity_mismatch',
      reason: 'report_identity_mismatch',
      message: `Runner '${runner}' conformance report at ${record.report_path} is not valid JSON`,
    };
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return {
      ok: false,
      code: 'runner_admission_identity_mismatch',
      reason: 'report_identity_mismatch',
      message: `Runner '${runner}' conformance report must be a JSON object`,
    };
  }
  const r = parsed as Record<string, unknown>;
  if (r.schema !== 'mac.conformance-report/0.2' || r.suite !== DEFAULT_SUITE) {
    return {
      ok: false,
      code: 'runner_admission_identity_mismatch',
      reason: 'report_identity_mismatch',
      message: `Runner '${runner}' conformance report schema/suite mismatch (${String(r.schema)} / ${String(r.suite)})`,
    };
  }
  if (r.result !== 'pass') {
    return {
      ok: false,
      code: 'runner_admission_report_failed',
      reason: 'report_failed',
      message: `Runner '${runner}' conformance report result is '${String(r.result)}' (expected 'pass')`,
    };
  }
  if (r.protocol_version !== record.protocol_version) {
    return {
      ok: false,
      code: 'runner_admission_version_mismatch',
      reason: 'protocol_version_mismatch',
      message: `Runner '${runner}' conformance report protocol_version '${String(r.protocol_version)}' does not match '${record.protocol_version}'`,
    };
  }
  if (typeof r.suite_version !== 'string' || majorMinor(r.suite_version) !== majorMinor(record.suite_version)) {
    return {
      ok: false,
      code: 'runner_admission_version_mismatch',
      reason: 'suite_version_mismatch',
      message: `Runner '${runner}' conformance report suite_version '${String(r.suite_version)}' does not match '${record.suite_version}'`,
    };
  }
  const subject = r.subject as Record<string, unknown> | undefined;
  if (!subject || typeof subject !== 'object' || Array.isArray(subject)) {
    return {
      ok: false,
      code: 'runner_admission_identity_mismatch',
      reason: 'report_identity_mismatch',
      message: `Runner '${runner}' conformance report missing subject`,
    };
  }
  if (subject.runner_id !== runner || subject.runner_id !== record.runner) {
    return {
      ok: false,
      code: 'runner_admission_identity_mismatch',
      reason: 'report_identity_mismatch',
      message: `Runner '${runner}' conformance report subject.runner_id '${String(subject.runner_id)}' does not match`,
    };
  }
  if (subject.impl_version !== record.bridge_version) {
    return {
      ok: false,
      code: 'runner_admission_identity_mismatch',
      reason: 'report_identity_mismatch',
      message: `Runner '${runner}' conformance report subject.impl_version '${String(subject.impl_version)}' does not match '${record.bridge_version}'`,
    };
  }
  if (subject.artifact_sha256 !== record.artifact_sha256) {
    return {
      ok: false,
      code: 'runner_admission_hash_mismatch',
      reason: 'artifact_changed',
      message: `Runner '${runner}' conformance report subject.artifact_sha256 does not match registered artifact_sha256`,
    };
  }
  if (!Array.isArray(r.profiles)) {
    return {
      ok: false,
      code: 'runner_admission_identity_mismatch',
      reason: 'report_identity_mismatch',
      message: `Runner '${runner}' conformance report missing profiles array`,
    };
  }
  const profileEntries = r.profiles as { id?: unknown; required?: unknown; status?: unknown }[];
  if (profileEntries.some(p => p && p.required === true && p.status !== 'pass')) {
    return {
      ok: false,
      code: 'runner_admission_report_failed',
      reason: 'report_failed',
      message: `Runner '${runner}' conformance report has failing required profile`,
    };
  }
  const passedProfiles = new Set(profileEntries.filter(p => p && p.status === 'pass' && typeof p.id === 'string').map(p => p.id as string));
  if (!passedProfiles.has('core') || record.profiles.some(p => !passedProfiles.has(p))) {
    return {
      ok: false,
      code: 'runner_admission_report_failed',
      reason: 'report_failed',
      message: `Runner '${runner}' conformance report missing passing required profiles`,
    };
  }
  if (r.cases !== undefined) {
    if (!Array.isArray(r.cases)) {
      return {
        ok: false,
        code: 'runner_admission_identity_mismatch',
        reason: 'report_identity_mismatch',
        message: `Runner '${runner}' conformance report cases must be an array`,
      };
    }
    if ((r.cases as { status?: unknown }[]).some(c => c && c.status === 'fail')) {
      return {
        ok: false,
        code: 'runner_admission_report_failed',
        reason: 'report_failed',
        message: `Runner '${runner}' conformance report contains failing case`,
      };
    }
  }
  if (Array.isArray(r.capability_classes) && r.capability_classes.length > 0 && runnerCap) {
    const classHashes = new Set(
      (r.capability_classes as { features_sha256?: unknown }[])
        .map(c => c?.features_sha256)
        .filter((h): h is string => typeof h === 'string'),
    );
    for (const acc of runnerCap.accounts.filter(a => a.admission.status === 'admitted')) {
      const expectedFeatSha = computeFeaturesSha256(record.protocol_version, mergeFeatures(runnerCap, acc), []);
      if (!classHashes.has(expectedFeatSha)) {
        return {
          ok: false,
          code: 'runner_admission_identity_mismatch',
          reason: 'report_identity_mismatch',
          message: `Runner '${runner}' account '${acc.id}' features_sha256 is not covered by conformance report capability_classes`,
        };
      }
    }
  }
  return null;
}

function mergeFeatures(runner: RunnerCapability, account: AccountCapability): RunnerFeatures {
  return {
    read_only: { ...runner.features.read_only, ...(account.features_delta.read_only ?? {}) },
    usage: { ...runner.features.usage, ...(account.features_delta.usage ?? {}) },
    cancel: { ...runner.features.cancel, ...(account.features_delta.cancel ?? {}) },
    interaction: { ...runner.features.interaction, ...(account.features_delta.interaction ?? {}) },
    model_reporting: account.features_delta.model_reporting ?? runner.features.model_reporting,
    effort_reporting: account.features_delta.effort_reporting ?? runner.features.effort_reporting,
    limits: { ...runner.features.limits, ...(account.features_delta.limits ?? {}) },
    forbidden_enforcement: account.features_delta.forbidden_enforcement ?? runner.features.forbidden_enforcement,
  };
}

// Hydrate a RunnerCapability entry with verified hashes and metadata from an AdmissionRecord.
export function applyAdmissionRecord(cap: RunnerCapability, record: AdmissionRecord): RunnerCapability {
  const next = structuredClone(cap);
  next.impl_version = record.bridge_version;
  next.protocol_version = record.protocol_version;
  next.admission = {
    ...next.admission,
    status: record.status,
    suite: record.suite,
    suite_version: record.suite_version,
    protocol_version: record.protocol_version,
    report_sha256: record.report_sha256,
    artifact_sha256: record.artifact_sha256,
    profiles: [...record.profiles],
    admitted_at: record.admitted_at,
  };
  next.accounts = next.accounts.map(a => ({
    ...a,
    admission: {
      ...a.admission,
      status: record.status,
      features_sha256: a.admission.features_sha256 === ZERO_SHA256
        ? computeFeaturesSha256(record.protocol_version, mergeFeatures(next, a), [])
        : a.admission.features_sha256,
    },
  }));
  return next;
}
