import { describe, expect, it } from 'vitest';
import { sanitizeText, sanitizeValue } from '../dist/core/sanitize.js';

describe('sanitizeText / sanitizeValue (Supervisor §16.3)', () => {
  it('redacts host absolute paths immediately preceded by Chinese or other non-ASCII text', () => {
    expect(sanitizeText('无法打开/home/private-user/work/project')).toBe('无法打开[REDACTED_PATH]');
    expect(sanitizeText('无法打开/home/测试/项目')).toBe('无法打开[REDACTED_PATH]');
    expect(sanitizeText('路径/workspace')).toBe('路径[REDACTED_PATH]');
    expect(sanitizeText('无法打开~/测试/项目')).toBe('无法打开[REDACTED_PATH]');
    expect(sanitizeText('无法打开file:///home/测试/项目')).toBe('无法打开[REDACTED_PATH]');
    expect(sanitizeText('无法打开C:\\Users\\alice')).toBe('无法打开[REDACTED_PATH]');
  });

  it('redacts standalone single-root, non-ASCII, tilde, file URI, and Windows paths', () => {
    expect(sanitizeText('/workspace')).toBe('[REDACTED_PATH]');
    expect(sanitizeText('/home/测试/项目')).toBe('[REDACTED_PATH]');
    expect(sanitizeText('/home/private-user/work/project')).toBe('[REDACTED_PATH]');
    expect(sanitizeText('~/测试/项目')).toBe('[REDACTED_PATH]');
    expect(sanitizeText('file:///home/测试/项目')).toBe('[REDACTED_PATH]');
    expect(sanitizeText('C:\\')).toBe('[REDACTED_PATH]');
    expect(sanitizeText('C:/')).toBe('[REDACTED_PATH]');
  });

  it('preserves http(s)/ws(s) remote URLs, relative paths, and lone/double slashes', () => {
    expect(sanitizeText('http://example.com/a/b')).toBe('http://example.com/a/b');
    expect(sanitizeText('https://example.com/a/b')).toBe('https://example.com/a/b');
    expect(sanitizeText('ws://example.com/a/b')).toBe('ws://example.com/a/b');
    expect(sanitizeText('wss://example.com/a/b')).toBe('wss://example.com/a/b');
    expect(sanitizeText('https://user:pass@example.com/a/b')).toBe('https://[REDACTED]@example.com/a/b');
    expect(sanitizeText('read_only/advisory ./relative/path relative/path')).toBe(
      'read_only/advisory ./relative/path relative/path',
    );
    expect(sanitizeText('cwd=/workspace mode=read_only/advisory')).toBe('cwd=[REDACTED_PATH] mode=read_only/advisory');
    expect(sanitizeText('path /')).toBe('path /');
    expect(sanitizeText('path //workspace/share')).toBe('path //workspace/share');
  });

  it('recursively sanitizes nested values and sensitive keys', () => {
    expect(
      sanitizeValue({
        message: '无法打开/home/private-user/work/project',
        nested: {
          workspace: '/home/测试/项目',
          url: 'https://api.openai.com/v1/responses',
          relative: './relative/path',
          token: 'mact_SYNTHETIC_secret',
        },
      }),
    ).toEqual({
      message: '无法打开[REDACTED_PATH]',
      nested: {
        workspace: '[REDACTED_PATH]',
        url: 'https://api.openai.com/v1/responses',
        relative: './relative/path',
        token: '[REDACTED]',
      },
    });
  });
});
