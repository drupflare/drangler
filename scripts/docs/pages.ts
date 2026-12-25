import { readdirSync, statSync } from 'node:fs';
import { join, posix } from 'node:path';

export type Header = { header: string; tagline: string; badges: string[] };

/** the README's opening block, as a centered div or as a title, a quoted tagline and badge links */
export function readmeHeader(readme: string): Header {
	const div = readme.match(/^<div[\s\S]*?\n<\/div>\n+(---\n+)?/)?.[0];
	if (div)
		return {
			header: div,
			tagline: div.match(/<p[^>]*>([^<]+)<\/p>/)?.[1] ?? '',
			badges: div.match(/<img src="https:\/\/img\.shields\.io[^>]*>/g) ?? []
		};
	const plain = readme.match(/^# [^\n]+\n+(?:> ([^\n]+)\n+)?((?:\[!\[[^\n]*\n)*)\n*(---\n+)?/);
	if (!plain) return { header: '', tagline: '', badges: [] };
	const badges = [...plain[2]!.matchAll(/\[!\[([^\]]*)\]\(([^)]+)\)\]\(([^)]+)\)/g)].map(
		([, alt, src, href]) =>
			`<a href="${escapeHtml(href!)}"><img src="${escapeHtml(src!)}" alt="${escapeHtml(alt!)}"></a>`
	);
	return { header: plain[0], tagline: plain[1] ?? '', badges };
}

/** text safe inside an element or a double-quoted attribute */
export const escapeHtml = (text: string) =>
	text.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('"', '&quot;');

/** a contents list of the level-two headings only, placed before the first one; none under two */
export function contentsOf(html: string): string {
	const items = [...html.matchAll(/<h2 id="([^"]+)">(.*?)<\/h2>/g)].map(
		([, id, text]) => `<li><a href="#${id}">${text}</a></li>`
	);
	if (items.length < 2) return html;
	const toc = `<nav class="toc" aria-label="Contents"><strong>Contents</strong><ol>${items.join('')}</ol></nav>`;
	return html.replace('<h2', () => `${toc}<h2`);
}

/** every page name under docs/, folder-qualified and without an extension */
export function walkDocs(root: string): string[] {
	const walk = (dir: string): string[] =>
		readdirSync(join(root, 'docs', dir), { withFileTypes: true }).flatMap((entry) => {
			const path = posix.join(dir, entry.name);
			if (entry.isDirectory()) return walk(path);
			return entry.name.endsWith('.md') ? [path.slice(0, -'.md'.length)] : [];
		});
	return walk('').sort();
}

export const sourcePath = (name: string) => `docs/${name}.md`;

/** the page a source file publishes as: README.md is index, docs/a/b.md is a/b */
export function pageOf(from: string): string {
	if (from === 'README.md') return 'index';
	return from.replace(/^docs\//, '').replace(/\.md$/, '');
}

/** the path that gets from the page `from` to the page `to`, both names without an extension */
export function pageHref(from: string, to: string): string {
	return posix.relative(posix.dirname(`${from}.html`), `${to}.html`);
}

/** a link written in the source file `from`, as a site link or else a repository URL */
export function resolveLink(
	from: string,
	href: string,
	docs: string[],
	root: string,
	repo: string,
	ref: string
): string {
	if (/^[a-z][a-z0-9+.-]*:|^[#/]/i.test(href)) return href;
	const [path = '', hash] = href.split('#');
	const target = posix.normalize(posix.join(posix.dirname(from), path)).replace(/\/$/, '');
	const suffix = hash ? `#${hash}` : '';
	const at = pageOf(from);
	if (target === 'README.md') return `${pageHref(at, 'index')}${suffix}`;
	const page = target.match(/^docs\/(.+)\.md$/)?.[1];
	if (page && docs.includes(page)) return `${pageHref(at, page)}${suffix}`;
	const directory = statSync(join(root, target), { throwIfNoEntry: false })?.isDirectory();
	return `${repo}/${directory ? 'tree' : 'blob'}/${ref}/${target}${suffix}`;
}

/** the prefix that gets from a page back to the site root: '' flat, '../' one folder down */
export const rootPrefix = (name: string) => '../'.repeat(name.split('/').length - 1);

/** the first level-one heading; a page without one has no title to publish */
export function titleOf(markdown: string, name: string): string {
	const title = markdown.match(/^# (.+)$/m)?.[1]?.trim();
	if (!title) throw new Error(`${sourcePath(name)} has no # title`);
	return title;
}
