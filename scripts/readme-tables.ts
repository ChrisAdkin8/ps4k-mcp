/**
 * Generates the README configuration and tool tables from `ENV` and `allTools`, so the README
 * cannot drift from the code. `npm run docs` rewrites them in place. A test fails when the README
 * differs from what this script would write.
 */
import { readFileSync, writeFileSync } from 'node:fs';

import type * as z from 'zod/v4';

import { ENV } from '../src/config.js';
import { allTools } from '../src/domains/index.js';

const README = new URL('../README.md', import.meta.url);

function cell(text: string): string {
    return text.replaceAll('|', '\\|').replaceAll('\n', ' ');
}

export function configTable(): string {
    const lines = ['| Variable | Mode | Default | Meaning |', '| --- | --- | --- | --- |'];
    for (const [name, variable] of Object.entries(ENV)) {
        const fallback = variable.default === null ? 'required' : variable.default === '' ? 'none' : `\`${variable.default}\``;
        const modes = variable.modes.length === 2 ? 'both' : variable.modes.join(', ');
        lines.push(`| \`${name}\` | ${modes} | ${fallback} | ${cell(variable.doc)} |`);
    }
    return lines.join('\n');
}

function firstSentence(text: string): string {
    const end = text.search(/\.(\s|$)/);
    return end === -1 ? text : text.slice(0, end + 1);
}

export function toolTable(): string {
    const lines = ['| Tool | What it answers | Arguments (`?` optional) |', '| --- | --- | --- |'];
    for (const tool of allTools) {
        const args = Object.entries(tool.input.shape as Record<string, z.ZodType>).map(
            ([name, schema]) => `\`${name}${schema.safeParse(undefined).success ? '?' : ''}\``,
        );
        const name = tool.access === 'destructive' ? `\`${tool.name}\` (only with \`PS4K_MCP_ALLOW_DELETE=true\`)` : `\`${tool.name}\``;
        lines.push(`| ${name} | ${cell(firstSentence(tool.description))} | ${args.length === 0 ? 'none' : args.join(', ')} |`);
    }
    return lines.join('\n');
}

function between(text: string, marker: string, content: string): string {
    const start = `<!-- ${marker}:start -->`;
    const end = `<!-- ${marker}:end -->`;
    const from = text.indexOf(start);
    const to = text.indexOf(end);
    if (from === -1 || to === -1) throw new Error(`README.md lacks the ${marker} markers`);
    return `${text.slice(0, from + start.length)}\n${content}\n${text.slice(to)}`;
}

export function renderReadme(text: string): string {
    return between(between(text, 'config-table', configTable()), 'tool-table', toolTable());
}

if (process.argv.includes('--write')) {
    const current = readFileSync(README, 'utf8');
    writeFileSync(README, renderReadme(current));
}
