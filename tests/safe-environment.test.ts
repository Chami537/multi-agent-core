import { afterEach, describe, expect, it } from 'vitest';
import { safeEnvironment } from '../dist/host/manager.js';
import { cleanup, makeRuntime, state, workspace } from './helpers/runtime.js';

const PROXY_AND_TLS_VARS = {
  HTTP_PROXY: 'http://127.0.0.1:7890',
  HTTPS_PROXY: 'http://127.0.0.1:7891',
  NO_PROXY: 'localhost,127.0.0.1,.internal',
  http_proxy: 'http://127.0.0.1:7892',
  https_proxy: 'http://127.0.0.1:7893',
  no_proxy: 'localhost,::1',
  SSL_CERT_FILE: '/etc/ssl/certs/custom-ca.pem',
  SSL_CERT_DIR: '/etc/ssl/custom-certs',
} as const;

const SCRUBBED_EXTRAS = {
  OPENAI_API_KEY: 'sk-secret-openai',
  OPENAI_BASE_URL: 'https://override.example/v1',
  ANTHROPIC_API_KEY: 'sk-ant-secret',
  ANTHROPIC_BASE_URL: 'https://ant-override.example',
  GITHUB_TOKEN: 'ghp_secret',
  CODEX_HOME: '/tmp/foreign-codex-home',
  NODE_EXTRA_CA_CERTS: '/tmp/extra-ca.pem',
  MAC_CONFORMANCE: '1',
  CUSTOM_ARBITRARY_VAR: 'should-not-leak',
} as const;

const BASE_ENV = {
  PATH: '/usr/bin:/bin',
  LANG: 'C.UTF-8',
  TZ: 'UTC',
  HOME: '/acct/home',
  TMPDIR: '/run/scratch',
  MAC_ACCOUNT_HOME: '/acct/home',
  MAC_ACCOUNT_ID: 'fake',
  MAC_INSTANCE_ID: 'd1',
  MAC_SESSION_KIND: 'run',
  MAC_RUNNER_PROTOCOL: '0.2',
  MAC_ARTIFACTS_DIR: '/run/artifacts',
  PWD: '/repo/cwd',
  GIT_TERMINAL_PROMPT: '0',
};

function withPatchedProcessEnv(overrides: Record<string, string | undefined>, fn: () => void | Promise<void>): Promise<void> | void {
  const previous = new Map<string, string | undefined>();
  for (const [key, value] of Object.entries(overrides)) {
    previous.set(key, process.env[key]);
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  const restore = () => {
    for (const [key, value] of previous) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  };
  try {
    const result = fn();
    if (result && typeof (result as Promise<void>).then === 'function') {
      return (result as Promise<void>).finally(restore);
    }
    restore();
  } catch (err) {
    restore();
    throw err;
  }
}

afterEach(cleanup);

describe('safeEnvironment proxy & TLS passthrough', () => {
  it('passes through network proxy and TLS CA variables when set in parent process.env', () => {
    withPatchedProcessEnv(
      {
        ...PROXY_AND_TLS_VARS,
        ...SCRUBBED_EXTRAS,
        PATH: '/custom/unsafe/bin',
        HOME: '/unsafe/home',
        LANG: 'en_US.UTF-8',
        TZ: 'Asia/Shanghai',
        TMPDIR: '/unsafe/tmp',
        PWD: '/unsafe/pwd',
      },
      () => {
        const env = safeEnvironment('/repo/cwd', '/acct/home', '/run/artifacts', '/run/scratch');
        expect(env).toEqual({
          ...BASE_ENV,
          ...PROXY_AND_TLS_VARS,
        });
      },
    );
  });

  it('omits proxy and TLS CA variables when unset or empty in parent process.env', () => {
    const unsetAll: Record<string, undefined> = Object.fromEntries(
      Object.keys(PROXY_AND_TLS_VARS).map(k => [k, undefined]),
    );
    withPatchedProcessEnv({ ...unsetAll, ...SCRUBBED_EXTRAS }, () => {
      const env = safeEnvironment('/repo/cwd', '/acct/home', '/run/artifacts', '/run/scratch');
      expect(env).toEqual(BASE_ENV);
      for (const key of Object.keys(PROXY_AND_TLS_VARS)) {
        expect(Object.hasOwn(env, key)).toBe(false);
      }
      for (const key of Object.keys(SCRUBBED_EXTRAS)) {
        expect(Object.hasOwn(env, key)).toBe(false);
      }
    });

    withPatchedProcessEnv({ HTTP_PROXY: '', HTTPS_PROXY: '', SSL_CERT_FILE: '', ...SCRUBBED_EXTRAS }, () => {
      const env = safeEnvironment('/repo/cwd', '/acct/home', '/run/artifacts', '/run/scratch');
      expect(Object.hasOwn(env, 'HTTP_PROXY')).toBe(false);
      expect(Object.hasOwn(env, 'HTTPS_PROXY')).toBe(false);
      expect(Object.hasOwn(env, 'SSL_CERT_FILE')).toBe(false);
    });
  });

  it('keeps Runtime.start() endpoint env aligned with process.env proxy vars while scrubbing secrets', async () => {
    await withPatchedProcessEnv(
      {
        HTTP_PROXY: PROXY_AND_TLS_VARS.HTTP_PROXY,
        HTTPS_PROXY: PROXY_AND_TLS_VARS.HTTPS_PROXY,
        NO_PROXY: PROXY_AND_TLS_VARS.NO_PROXY,
        http_proxy: undefined,
        https_proxy: undefined,
        no_proxy: undefined,
        SSL_CERT_FILE: undefined,
        SSL_CERT_DIR: undefined,
        ...SCRUBBED_EXTRAS,
      },
      async () => {
        const rt = makeRuntime();
        const launches: Array<Parameters<typeof rt.host.launch>[0]> = [];
        const origLaunch = rt.host.launch.bind(rt.host);
        rt.host.launch = req => {
          launches.push(req);
          return origLaunch(req);
        };
        const r = rt.create({ workspace: workspace(rt) });
        rt.start(r.id);
        await state(rt, r.id, 'done');

        expect(launches).toHaveLength(1);
        const launchEnv = launches[0]!.env;
        expect(launchEnv.HTTP_PROXY).toBe(PROXY_AND_TLS_VARS.HTTP_PROXY);
        expect(launchEnv.HTTPS_PROXY).toBe(PROXY_AND_TLS_VARS.HTTPS_PROXY);
        expect(launchEnv.NO_PROXY).toBe(PROXY_AND_TLS_VARS.NO_PROXY);
        expect(launchEnv.MAC_RUN_ID).toBe(r.id);
        expect(Object.hasOwn(launchEnv, 'http_proxy')).toBe(false);
        expect(Object.hasOwn(launchEnv, 'SSL_CERT_FILE')).toBe(false);
        for (const key of Object.keys(SCRUBBED_EXTRAS)) {
          expect(Object.hasOwn(launchEnv, key)).toBe(false);
        }
      },
    );
  });
});
