import type { Command } from 'commander';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { buildProgram } from '../src/program';
import { testContext } from './helpers';

const root = new URL('..', import.meta.url).pathname;
const pages = [
	'README.md',
	...readdirSync(join(root, 'docs'), { recursive: true, encoding: 'utf8' })
		.filter((name) => name.endsWith('.md'))
		.map((name) => `docs/${name}`)
];

/** every `drangler ...` a reader would type: fenced shell lines and inline code spans */
function commandsIn(markdown: string): string[] {
	const found: string[] = [];
	let fence: string | null = null;
	const joined = markdown.replaceAll(/\\\n\s*/g, ' ');
	for (const line of joined.split('\n')) {
		const opened = /^\s*```(\w*)/.exec(line);
		if (opened) {
			fence = fence === null ? opened[1]! : null;
			continue;
		}
		if (fence === null) {
			for (const [, code] of line.matchAll(/`(drangler [^`]*)`/g)) found.push(code!);
		} else if (fence === 'sh' || fence === 'console') {
			const typed = /^(?:\$ )?(?:[A-Z_]+=\S+ )*(drangler .*)$/.exec(line.trim());
			if (typed) found.push(typed[1]!);
		}
	}
	return found.map((c) => c.replace(/\s#.*$/, '').trim());
}

/** why the CLI would not accept a documented command, or null when it would */
function problem(program: Command, typed: string): string | null {
	const words = typed.match(/"[^"]*"|'[^']*'|\S+/g)!.slice(1);
	let command = program;
	let at = 0;
	const known = (flag: string) => {
		for (let c: Command | null = command; c !== null; c = c.parent) {
			if (c.options.some((o) => o.long === flag || o.short === flag)) return true;
		}
		return ['--help', '-h', '--version', '-V'].includes(flag);
	};
	for (; at < words.length; at++) {
		const next = command.commands.find(
			(c) => c.name() === words[at] || c.aliases().includes(words[at]!)
		);
		if (next === undefined) break;
		command = next;
	}
	const rest = words.slice(at);
	// a bare group name in prose, such as `drangler modify`, is not a command to run
	const operand = rest.find((w) => /^[^-<….]/.test(w));
	if (command.commands.length > 0 && command.registeredArguments.length === 0 && operand) {
		return `\`${operand}\` is not a subcommand of ${command.name()}`;
	}
	for (const word of rest) {
		if (!word.startsWith('-') || word === '-') continue;
		const flag = word.split('=')[0]!;
		if (!known(flag)) return `${command.name()} has no ${flag}`;
	}
	return null;
}

describe('the guides', () => {
	const program = buildProgram(testContext());

	it.each(pages)('%s names only commands and flags the CLI has', (page) => {
		const wrong = commandsIn(readFileSync(join(root, page), 'utf8')).flatMap((typed) => {
			const why = problem(program, typed);
			return why === null ? [] : [`${typed}: ${why}`];
		});
		expect(wrong).toEqual([]);
	});

	it('catches a command and a flag that do not exist', () => {
		expect(problem(program, 'drangler site destroy')).toMatch(/not a subcommand/);
		expect(problem(program, 'drangler deploy --bastion x')).toMatch(/no --bastion/);
		expect(problem(program, 'drangler modify require drupal/key --enable')).toBeNull();
	});
});
