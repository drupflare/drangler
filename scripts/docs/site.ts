import { Marked } from 'marked';
import { gfmHeadingId } from 'marked-gfm-heading-id';
import { cpSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, posix } from 'node:path';
import { createHighlighter, type BundledLanguage } from 'shiki';
import { assemblePage, checkNav, itemHref, loadNav, navItems, type PageOptions } from './nav';
import {
	contentsOf,
	escapeHtml,
	readmeHeader,
	resolveLink,
	sourcePath,
	titleOf,
	walkDocs
} from './pages';

const root = new URL('../..', import.meta.url).pathname;
const out = process.env.DOCS_OUT ?? join(root, 'typedoc');
const repo = 'https://github.com/drupflare/drangler';
const ref = 'master';
const LANGUAGES: BundledLanguage[] = ['shellscript', 'json', 'typescript', 'yaml'];
const ALIASES: Record<string, BundledLanguage> = {
	sh: 'shellscript',
	bash: 'shellscript',
	jsonc: 'json',
	ts: 'typescript',
	yml: 'yaml'
};

const PLACEHOLDER = '<!-- readme -->';

const language = (lang: string | undefined): BundledLanguage | 'text' => {
	const named = lang?.trim().split(/\s+/)[0]?.toLowerCase() ?? '';
	const aliased = ALIASES[named] ?? (named as BundledLanguage);
	return LANGUAGES.includes(aliased) ? aliased : 'text';
};

const docs = walkDocs(root);
const items = navItems(loadNav(root));
checkNav(items, docs);

const resolve = (from: string, href: string) => resolveLink(from, href, docs, root, repo, ref);

const highlighter = await createHighlighter({
	themes: ['github-light', 'github-dark'],
	langs: LANGUAGES
});

async function render(from: string, markdown: string): Promise<string> {
	const renderer = new Marked({ async: true, gfm: true });
	renderer.use(gfmHeadingId());
	renderer.use({
		async: true,
		walkTokens(token) {
			if (token.type === 'link') token.href = resolve(from, token.href);
			if (token.type === 'code') {
				const drawn = token.lang?.trim().split(/\s+/)[0];
				token.text =
					drawn === 'mermaid' || drawn === 'math'
						? `<pre><code class="${drawn}">${escapeHtml(token.text)}</code></pre>`
						: highlighter.codeToHtml(token.text, {
								lang: language(token.lang),
								themes: { light: 'github-light', dark: 'github-dark' },
								defaultColor: false
							});
				token.escaped = true;
			}
		},
		renderer: { code: ({ text }) => text }
	});
	return (await renderer.parse(markdown))
		.replaceAll('<table>', '<div class="table"><table>')
		.replaceAll('</table>', '</table></div>')
		.replace(/src="docs\//g, 'src="');
}

const template = readFileSync(join(root, 'docs/template.html'), 'utf8');
if (!template.includes(PLACEHOLDER))
	throw new Error(`docs/template.html has no ${PLACEHOLDER} line`);

const page = (options: PageOptions) => assemblePage(template, items, options, repo);

const sources = Object.fromEntries(
	docs.map((name) => [name, readFileSync(join(root, sourcePath(name)), 'utf8')])
);
const titles = Object.fromEntries(docs.map((name) => [name, titleOf(sources[name]!, name)]));

const readme = readFileSync(join(root, 'README.md'), 'utf8');
const { header, tagline, badges } = readmeHeader(readme);

const card = (href: string, label: string, text: string) =>
	`<a class="card" href="${href}"><strong>${escapeHtml(label)}</strong><span>${escapeHtml(text)}</span></a>`;
const featured = items.filter((item) => item.entry.menu);
const groups = [
	[
		'Documentation',
		featured
			.filter((item) => item.kind === 'page')
			.map((item) => card(itemHref(item, 'index'), item.entry.title, item.entry.description))
	] as const,
	[
		'Code',
		featured
			.filter((item) => item.kind === 'reference')
			.map((item) => card(itemHref(item, 'index'), item.entry.title, item.entry.description))
	] as const
];
const cards = groups
	.map(
		([title, items]) =>
			`<h2 class="group">${title}</h2>\n<div class="links">\n${items.join('\n')}\n</div>`
	)
	.join('\n');

const hero = [
	'<h1>drangler</h1>',
	`<p class="lead">${escapeHtml(tagline)}</p>`,
	badges.length
		? `<p class="badges">${badges
				.map((badge) =>
					badge.replace(
						/^<a href="([^"]*)"/,
						(_, href) => `<a href="${resolve('README.md', href)}"`
					)
				)
				.join(' ')}</p>`
		: '',
	cards
].join('\n');

mkdirSync(out, { recursive: true });
const written: string[] = [];
const emitted = new Map<string, string>();
const emit = (file: string, html: string) => {
	mkdirSync(posix.dirname(join(out, file)), { recursive: true });
	writeFileSync(join(out, file), html);
	written.push(file);
	emitted.set(file, html);
};

/** every in-site link must land on a page we wrote and an id that page carries */
function brokenLinks(): string[] {
	const broken: string[] = [];
	for (const [file, html] of emitted)
		for (const [, href = '', hash = ''] of html.matchAll(/href="([^"#]*)(#[^"]*)?"/g)) {
			if (href && (!href.endsWith('.html') || /^[a-z][a-z0-9+.-]*:/i.test(href))) continue;
			const target = href && posix.join(posix.dirname(file), href);
			if (target && /^api\//.test(target)) continue;
			const page = target || file;
			const body = emitted.get(page);
			if (!body) broken.push(`${file}: ${target} is not a page`);
			else if (hash && !body.includes(`id="${decodeURIComponent(hash.slice(1))}"`))
				broken.push(`${file}: ${page}${hash} has no such heading`);
		}
	return [...new Set(broken)];
}

emit(
	'index.html',
	page({
		title: 'drangler',
		description: tagline,
		current: 'index',
		hero,
		body: await render('README.md', readme.slice(header.length))
	})
);
for (const name of docs) {
	const body = await render(sourcePath(name), sources[name]!);
	emit(
		`${name}.html`,
		page({
			title: `${titles[name]} - drangler`,
			description: items.find((item) => item.name === name)!.entry.description,
			current: name,
			hero: '',
			body: contentsOf(body)
		})
	);
}
highlighter.dispose();

cpSync(join(root, 'docs/CNAME'), join(out, 'CNAME'));
// GitHub Pages runs Jekyll otherwise, which drops some of TypeDoc's files
writeFileSync(join(out, '.nojekyll'), '');
cpSync(join(root, 'scripts/docs/render.js'), join(out, 'render.js'));

const broken = brokenLinks();
if (broken.length) throw new Error(`broken docs links:\n${broken.join('\n')}`);

console.log(`docs site: wrote ${written.join(', ')}`);
