import assert from 'node:assert/strict';
import { test } from 'node:test';

import { Secret } from '../src/config.js';
import { createLogger, createRedactor, sdkLogger } from '../src/log.js';

test('the redactor removes every known secret, including ones added later and JSON-escaped forms', () => {
    const redactor = createRedactor([new Secret('client-"secret"')]);
    redactor.add(new Secret('access-token-1'));
    assert.equal(
        redactor.scrub('a client-"secret"  b {"x":"client-\\"secret\\""} c access-token-1'),
        'a [redacted]  b {"x":"[redacted]"} c [redacted]',
    );
});

test('a removed secret is no longer redacted in any form, and a second secret with the same value keeps it redacted', () => {
    const redactor = createRedactor([new Secret('client-secret')]);
    const token = new Secret('token "one"');
    redactor.add(token);
    redactor.add(new Secret('token "one"'));
    const text = 'client-secret | token "one" | token \\"one\\" | token%20%22one%22';
    assert.equal(redactor.scrub(text), '[redacted] | [redacted] | [redacted] | [redacted]');
    redactor.remove(token);
    assert.equal(redactor.scrub(text), '[redacted] | [redacted] | [redacted] | [redacted]');
    redactor.remove(token);
    assert.equal(redactor.scrub(text), `[redacted] | token "one" | token \\"one\\" | token%20%22one%22`);
});

test('the logger writes one scrubbed JSON line per event', () => {
    const lines: string[] = [];
    const log = createLogger((line) => lines.push(line), createRedactor([new Secret('pw-9')]));
    log('warn', 'upstream', { detail: 'echo pw-9', status: 400 });
    assert.equal(lines.length, 1);
    assert.equal(lines[0]?.endsWith('\n'), true);
    const parsed = JSON.parse(lines[0] ?? '') as Record<string, unknown>;
    assert.equal(parsed.level, 'warn');
    assert.equal(parsed.event, 'upstream');
    assert.equal(parsed.detail, 'echo [redacted]');
    assert.equal(parsed.status, 400);
});

test('SDK diagnostics go through the same sink', () => {
    const lines: string[] = [];
    const log = createLogger((line) => lines.push(line), createRedactor([new Secret('pw-9')]));
    sdkLogger(log).warn?.('bad', new Error('pw-9 leaked'));
    const parsed = JSON.parse(lines[0] ?? '') as Record<string, unknown>;
    assert.equal(parsed.event, 'sdk');
    assert.equal(parsed.message, 'bad Error: [redacted] leaked');
});

test('a long SDK diagnostic is scrubbed before it is cut, so the cut leaves no part of a secret', () => {
    const lines: string[] = [];
    const log = createLogger((line) => lines.push(line), createRedactor([new Secret('pw-9-long-secret')]));
    sdkLogger(log).warn?.(`${'x'.repeat(1990)} pw-9-long-secret and more`);
    const parsed = JSON.parse(lines[0] ?? '') as Record<string, unknown>;
    assert.equal(parsed.message, `${'x'.repeat(1990)} [redacted`);
});
