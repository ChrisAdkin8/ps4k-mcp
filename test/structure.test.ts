import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';

const SRC = new URL('../src/', import.meta.url).pathname;

function sourceFiles(dir: string): string[] {
    return readdirSync(dir, { withFileTypes: true }).flatMap((entry) =>
        entry.isDirectory() ? sourceFiles(join(dir, entry.name)) : entry.name.endsWith('.ts') ? [join(dir, entry.name)] : [],
    );
}

test('nothing in src/ writes to stdout, which is the protocol channel in stdio mode', () => {
    const offenders = sourceFiles(SRC).filter((file) => /\bconsole\.|process\.stdout/.test(readFileSync(file, 'utf8')));
    assert.deepEqual(offenders, []);
});
