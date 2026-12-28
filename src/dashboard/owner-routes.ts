import type { DashboardClient } from './client';
import { pages, parseOperation, type OperationView } from './routes';
import { arr, bool, num, numOrNull, rec, str, strings, strOrNull } from './shape';

/** the owner routes beyond sites and operations; only the fields the commands print are checked */

const orgSite = (org: string, site: string) => `/api/v1/orgs/${org}/sites/${site}`;

// #region types

export interface FindingView {
	severity: string;
	code: string;
	subject: string;
	reason: string;
}

export interface BundleIntakeView {
	bundleId: string | null;
	sha256: string;
	fileName: string;
	deployable: boolean;
	findings: FindingView[];
}

export interface RevisionView {
	id: string;
	kind: string;
	release: string | null;
	version: string | null;
	note: string | null;
	createdAt: number;
	current: boolean;
	bundle: boolean;
}

export interface BackupView {
	id: string;
	operationId: string;
	bytes: number;
	restorable: boolean;
	notRestorableReason: string | null;
	verified: boolean;
	label: string | null;
	createdAt: string;
}

export interface RestorePointsView {
	items: {
		id: string;
		createdAt: string;
		label: string | null;
		verified: boolean;
		moves: string[];
		doesNotMove: string[];
	}[];
	layers: { layer: string; windowDays: number; moves: string[]; doesNotMove: string[] }[];
}

export interface ModuleView {
	name: string;
	label: string;
	kind: string;
	state: string;
	shipping: boolean;
	reason: string | null;
	needs: string[];
	installed: boolean | null;
}

export interface ModuleCheckView {
	ok: boolean;
	message: string;
	conflicts: { requires: string; constraint: string; installed: string | null; reason: string }[];
}

export interface SettingFieldView {
	key: string;
	label: string;
	group: string;
	value: unknown;
	provenance: string | null;
	danger: boolean;
	editable: boolean;
	readOnlyReason: string | null;
	type: string | null;
}

export interface SettingsReadView {
	state: string;
	stale: boolean;
	observedAt: string | null;
	reason: string | null;
	etag: string | null;
	fields: SettingFieldView[];
}

export interface SettingChangeView {
	id: string;
	operationId: string;
	key: string;
	label: string;
	before: unknown;
	after: unknown;
	actor: string;
	status: string;
	createdAt: string;
	reverted: boolean;
	revertable: boolean;
}

export interface EnvironmentView {
	id: string;
	kind: string;
	name: string;
	host: string;
	status: string;
	ttlAt: number | null;
	createdAt: number;
}

export interface RemoteView {
	id: string;
	repo: string;
	branch: string;
	mountPath: string;
	intervalMinutes: number;
	lastPullStatus: string | null;
	lastPullAt: number | null;
	lastPullReason: string | null;
}

export interface BudgetReadView {
	applicable: boolean;
	scope: string | null;
	percent: number | null;
	enforcement: string | null;
	ownerSet: boolean | null;
	allowanceViews: number | null;
	viewsLowerBound: number | null;
	state: string | null;
	enforcementFlag: string | null;
	appliesWithin: string | null;
	changed: boolean | null;
}

export interface UsageDayView {
	day: string;
	views: number;
	state: string;
}

export interface UsageView {
	month: string | null;
	views: number;
	state: string;
	allowanceViews: number | null;
	days: UsageDayView[];
	sites: { id: string; name: string; views: number; state: string }[];
}

export interface DomainView {
	ready: boolean;
	enabled: boolean;
	attached: { hostname: string; since: number }[];
	attachStatus: string | null;
}

export interface KeyListView {
	id: string;
	name: string;
	source: string;
	prefix: string | null;
	scopes: string[];
	expiresAt: string | null;
	lastUsedAt: string | null;
	revokedAt: string | null;
}

// #endregion

// #region push

export async function uploadBundle(
	client: DashboardClient,
	org: string,
	archive: Uint8Array,
	fileName: string
): Promise<BundleIntakeView> {
	const body = rec(
		await client.postBytes(`/api/v1/orgs/${org}/custom-bundles`, archive, 'application/gzip', {
			fileName
		}),
		'bundle'
	);
	return {
		bundleId: strOrNull(body['bundleId'], 'bundle.bundleId'),
		sha256: str(body['sha256'], 'bundle.sha256'),
		fileName: str(body['fileName'], 'bundle.fileName'),
		deployable: bool(body['deployable'], 'bundle.deployable'),
		findings: arr(body['findings'], 'bundle.findings').map((item, i) => {
			const f = rec(item, `bundle.findings[${i}]`);
			return {
				severity: str(f['severity'], `bundle.findings[${i}].severity`),
				code: str(f['code'], `bundle.findings[${i}].code`),
				subject: str(f['subject'], `bundle.findings[${i}].subject`),
				reason: str(f['reason'], `bundle.findings[${i}].reason`)
			};
		})
	};
}

export async function updateBundle(
	client: DashboardClient,
	org: string,
	site: string,
	bundleId: string,
	key: string
): Promise<OperationView> {
	return parseOperation(await client.post(`${orgSite(org, site)}/bundle`, { bundleId }, key));
}

export interface EditFile {
	path: string;
	content: string;
}

export async function modifyFiles(
	client: DashboardClient,
	org: string,
	site: string,
	body: { files: EditFile[]; note: string },
	key: string
): Promise<OperationView> {
	return parseOperation(await client.post(`${orgSite(org, site)}/modify`, body, key));
}

export async function rollbackEdit(
	client: DashboardClient,
	org: string,
	site: string,
	revision: string,
	key: string
): Promise<OperationView> {
	return parseOperation(
		await client.post(`${orgSite(org, site)}/modify/rollback`, { revision }, key)
	);
}

export async function listRevisions(
	client: DashboardClient,
	org: string,
	site: string
): Promise<RevisionView[]> {
	const body = rec(await client.get(`${orgSite(org, site)}/revisions`), 'revisions');
	return arr(body['items'], 'revisions.items').map((item, i) => {
		const r = rec(item, `revisions[${i}]`);
		return {
			id: str(r['id'], `revisions[${i}].id`),
			kind: str(r['kind'], `revisions[${i}].kind`),
			release: strOrNull(r['release'], `revisions[${i}].release`),
			version: strOrNull(r['version'], `revisions[${i}].version`),
			note: strOrNull(r['note'], `revisions[${i}].note`),
			createdAt: num(r['createdAt'], `revisions[${i}].createdAt`),
			current: bool(r['current'], `revisions[${i}].current`),
			bundle: bool(r['bundle'], `revisions[${i}].bundle`)
		};
	});
}

// #endregion

// #region backups and restore points

export async function listBackups(
	client: DashboardClient,
	org: string,
	site: string,
	limit = 25
): Promise<BackupView[]> {
	const items = await pages(client, `${orgSite(org, site)}/backups`, {}, limit);
	return items.map((item, i) => {
		const b = rec(item, `backups[${i}]`);
		return {
			id: str(b['id'], `backups[${i}].id`),
			operationId: str(b['operationId'], `backups[${i}].operationId`),
			bytes: num(b['bytes'], `backups[${i}].bytes`),
			restorable: bool(b['restorable'], `backups[${i}].restorable`),
			notRestorableReason: strOrNull(b['notRestorableReason'], `backups[${i}].reason`),
			verified: bool(b['verified'], `backups[${i}].verified`),
			label: strOrNull(b['label'], `backups[${i}].label`),
			createdAt: str(b['createdAt'], `backups[${i}].createdAt`)
		};
	});
}

export async function createBackup(
	client: DashboardClient,
	org: string,
	site: string,
	label: string | undefined,
	key: string
): Promise<OperationView> {
	return parseOperation(
		await client.post(
			`${orgSite(org, site)}/backups`,
			label === undefined ? {} : { label },
			key
		)
	);
}

export async function verifyBackup(
	client: DashboardClient,
	org: string,
	site: string,
	backup: string,
	key: string
): Promise<OperationView> {
	return parseOperation(
		await client.post(`${orgSite(org, site)}/backups/${backup}/verify`, undefined, key)
	);
}

export async function restoreBackup(
	client: DashboardClient,
	org: string,
	site: string,
	backup: string,
	targetSiteId: string,
	key: string
): Promise<OperationView> {
	return parseOperation(
		await client.post(`${orgSite(org, site)}/backups/${backup}/restore`, { targetSiteId }, key)
	);
}

export async function listRestorePoints(
	client: DashboardClient,
	org: string,
	site: string,
	limit = 25
): Promise<RestorePointsView> {
	const body = rec(
		await client.get(`${orgSite(org, site)}/restore-points`, { limit: Math.min(limit, 100) }),
		'restore points'
	);
	return {
		items: arr(body['items'], 'restore-points.items').map((item, i) => {
			const p = rec(item, `restore-points.items[${i}]`);
			return {
				id: str(p['id'], `restore-points.items[${i}].id`),
				createdAt: str(p['createdAt'], `restore-points.items[${i}].createdAt`),
				label: strOrNull(p['label'], `restore-points.items[${i}].label`),
				verified: bool(p['verified'], `restore-points.items[${i}].verified`),
				moves: strings(p['moves'], `restore-points.items[${i}].moves`),
				doesNotMove: strings(p['doesNotMove'], `restore-points.items[${i}].doesNotMove`)
			};
		}),
		layers: arr(body['layers'], 'restore-points.layers').map((item, i) => {
			const l = rec(item, `restore-points.layers[${i}]`);
			return {
				layer: str(l['layer'], `restore-points.layers[${i}].layer`),
				windowDays: num(l['windowDays'], `restore-points.layers[${i}].windowDays`),
				moves: strings(l['moves'], `restore-points.layers[${i}].moves`),
				doesNotMove: strings(l['doesNotMove'], `restore-points.layers[${i}].doesNotMove`)
			};
		})
	};
}

// #endregion

// #region modules

export async function searchModules(
	client: DashboardClient,
	org: string,
	site: string,
	query: { q?: string | undefined; state?: string | undefined; kind?: string | undefined }
): Promise<ModuleView[]> {
	const body = rec(
		await client.get(`${orgSite(org, site)}/modules`, {
			q: query.q,
			state: query.state,
			kind: query.kind
		}),
		'modules'
	);
	return arr(body['items'], 'modules.items').map((item, i) => {
		const m = rec(item, `modules.items[${i}]`);
		return {
			name: str(m['name'], `modules.items[${i}].name`),
			label: str(m['label'], `modules.items[${i}].label`),
			kind: str(m['kind'], `modules.items[${i}].kind`),
			state: str(m['state'], `modules.items[${i}].state`),
			shipping: bool(m['shipping'], `modules.items[${i}].shipping`),
			reason: strOrNull(m['reason'], `modules.items[${i}].reason`),
			needs: strings(m['needs'], `modules.items[${i}].needs`),
			installed:
				m['installed'] === null
					? null
					: bool(m['installed'], `modules.items[${i}].installed`)
		};
	});
}

export async function checkModule(
	client: DashboardClient,
	org: string,
	site: string,
	name: string
): Promise<ModuleCheckView> {
	const body = rec(await client.post(`${orgSite(org, site)}/modules/check`, { name }), 'check');
	return {
		ok: bool(body['ok'], 'check.ok'),
		message: str(body['message'], 'check.message'),
		conflicts: arr(body['conflicts'], 'check.conflicts').map((item, i) => {
			const c = rec(item, `check.conflicts[${i}]`);
			return {
				requires: str(c['requires'], `check.conflicts[${i}].requires`),
				constraint: str(c['constraint'], `check.conflicts[${i}].constraint`),
				installed: strOrNull(c['installed'], `check.conflicts[${i}].installed`),
				reason: str(c['reason'], `check.conflicts[${i}].reason`)
			};
		})
	};
}

export type ModuleAction = 'install' | 'enable' | 'remove';

export async function moduleOperation(
	client: DashboardClient,
	org: string,
	site: string,
	action: ModuleAction,
	body: { name: string; confirm?: boolean },
	key: string
): Promise<OperationView> {
	return parseOperation(await client.post(`${orgSite(org, site)}/modules/${action}`, body, key));
}

export async function setThemeDefault(
	client: DashboardClient,
	org: string,
	site: string,
	body: { name: string; target: 'default' | 'admin' },
	key: string
): Promise<OperationView> {
	return parseOperation(
		await client.post(`${orgSite(org, site)}/modules/theme-default`, body, key)
	);
}

// #endregion

// #region settings

export async function readSettings(
	client: DashboardClient,
	org: string,
	site: string,
	fresh: boolean
): Promise<SettingsReadView> {
	const body = rec(
		await client.get(`${orgSite(org, site)}/settings`, fresh ? { fresh: '1' } : {}),
		'settings'
	);
	const fields: SettingFieldView[] = [];
	for (const [g, group] of arr(body['groups'], 'settings.groups').entries()) {
		const gr = rec(group, `settings.groups[${g}]`);
		for (const [f, field] of arr(gr['fields'], `settings.groups[${g}].fields`).entries()) {
			const at = `settings.groups[${g}].fields[${f}]`;
			const fr = rec(field, at);
			const schema = fr['schema'];
			const type =
				schema !== null && typeof schema === 'object' && !Array.isArray(schema)
					? (schema as Record<string, unknown>)['type']
					: undefined;
			fields.push({
				key: str(fr['key'], `${at}.key`),
				label: str(fr['label'], `${at}.label`),
				group: str(fr['group'], `${at}.group`),
				value: fr['value'],
				provenance: strOrNull(fr['provenance'], `${at}.provenance`),
				danger: fr['danger'] === true,
				editable: bool(fr['editable'], `${at}.editable`),
				readOnlyReason: strOrNull(fr['readOnlyReason'], `${at}.readOnlyReason`),
				type: typeof type === 'string' ? type : null
			});
		}
	}
	return {
		state: str(body['state'], 'settings.state'),
		stale: bool(body['stale'], 'settings.stale'),
		observedAt: strOrNull(body['observedAt'], 'settings.observedAt'),
		reason: strOrNull(body['reason'], 'settings.reason'),
		etag: strOrNull(body['etag'], 'settings.etag'),
		fields
	};
}

export async function changeSettings(
	client: DashboardClient,
	org: string,
	site: string,
	body: { etag: string; changes: { key: string; value: string | number | null }[] },
	key: string
): Promise<OperationView> {
	return parseOperation(await client.put(`${orgSite(org, site)}/settings`, body, key));
}

export async function listSettingsHistory(
	client: DashboardClient,
	org: string,
	site: string,
	limit = 25
): Promise<SettingChangeView[]> {
	const items = await pages(client, `${orgSite(org, site)}/settings/history`, {}, limit);
	return items.map((item, i) => {
		const c = rec(item, `history[${i}]`);
		return {
			id: str(c['id'], `history[${i}].id`),
			operationId: str(c['operationId'], `history[${i}].operationId`),
			key: str(c['key'], `history[${i}].key`),
			label: str(c['label'], `history[${i}].label`),
			before: c['before'],
			after: c['after'],
			actor: str(c['actor'], `history[${i}].actor`),
			status: str(c['status'], `history[${i}].status`),
			createdAt: str(c['createdAt'], `history[${i}].createdAt`),
			reverted: bool(c['reverted'], `history[${i}].reverted`),
			revertable: bool(c['revertable'], `history[${i}].revertable`)
		};
	});
}

export async function revertSetting(
	client: DashboardClient,
	org: string,
	site: string,
	change: string,
	key: string
): Promise<OperationView> {
	return parseOperation(
		await client.post(
			`${orgSite(org, site)}/settings/history/${encodeURIComponent(change)}/revert`,
			undefined,
			key
		)
	);
}

// #endregion

// #region environments, previews and remotes

function parseEnvironment(item: unknown, at: string): EnvironmentView {
	const e = rec(item, at);
	return {
		id: str(e['id'], `${at}.id`),
		kind: str(e['kind'], `${at}.kind`),
		name: str(e['name'], `${at}.name`),
		host: str(e['host'], `${at}.host`),
		status: str(e['status'], `${at}.status`),
		ttlAt: numOrNull(e['ttlAt'], `${at}.ttlAt`),
		createdAt: num(e['createdAt'], `${at}.createdAt`)
	};
}

export async function listEnvironments(
	client: DashboardClient,
	org: string,
	site: string
): Promise<EnvironmentView[]> {
	const body = rec(await client.get(`${orgSite(org, site)}/environments`), 'environments');
	return arr(body['items'], 'environments.items').map((item, i) =>
		parseEnvironment(item, `environments.items[${i}]`)
	);
}

export interface EnvironmentStarted {
	environmentId: string;
	ttlAt: number | null;
	operation: OperationView;
}

function parseStarted(value: unknown): EnvironmentStarted {
	const body = rec(value, 'environment');
	return {
		environmentId: str(body['environmentId'], 'environment.environmentId'),
		ttlAt: numOrNull(body['ttlAt'], 'environment.ttlAt'),
		operation: parseOperation(body['operation'], 'environment.operation')
	};
}

export async function createEnvironment(
	client: DashboardClient,
	org: string,
	site: string,
	body: { kind: string; backupId?: string },
	key: string
): Promise<EnvironmentStarted> {
	return parseStarted(await client.post(`${orgSite(org, site)}/environments`, body, key));
}

export async function createPreview(
	client: DashboardClient,
	org: string,
	site: string,
	body: { backupId?: string; ttlHours?: number },
	key: string
): Promise<EnvironmentStarted> {
	return parseStarted(await client.post(`${orgSite(org, site)}/previews`, body, key));
}

export async function deleteEnvironment(
	client: DashboardClient,
	org: string,
	site: string,
	environment: string,
	key: string
): Promise<OperationView> {
	return parseOperation(
		await client.delete(`${orgSite(org, site)}/environments/${environment}`, key)
	);
}

export async function listRemotes(
	client: DashboardClient,
	org: string,
	site: string
): Promise<RemoteView[]> {
	const body = rec(await client.get(`${orgSite(org, site)}/remotes`), 'remotes');
	return arr(body['items'], 'remotes.items').map((item, i) => {
		const r = rec(item, `remotes.items[${i}]`);
		return {
			id: str(r['id'], `remotes.items[${i}].id`),
			repo: str(r['repo'], `remotes.items[${i}].repo`),
			branch: str(r['branch'], `remotes.items[${i}].branch`),
			mountPath: str(r['mountPath'], `remotes.items[${i}].mountPath`),
			intervalMinutes: num(r['intervalMinutes'], `remotes.items[${i}].intervalMinutes`),
			lastPullStatus: strOrNull(r['lastPullStatus'], `remotes.items[${i}].lastPullStatus`),
			lastPullAt: numOrNull(r['lastPullAt'], `remotes.items[${i}].lastPullAt`),
			lastPullReason: strOrNull(r['lastPullReason'], `remotes.items[${i}].lastPullReason`)
		};
	});
}

export async function pullRemote(
	client: DashboardClient,
	org: string,
	site: string,
	remote: string,
	key: string
): Promise<OperationView> {
	return parseOperation(
		await client.post(`${orgSite(org, site)}/remotes/${remote}/pull`, undefined, key)
	);
}

// #endregion

// #region budget, usage, domains and keys

function parseBudget(value: unknown): BudgetReadView {
	const b = rec(value, 'budget');
	if (b['status'] === 'not_applicable') {
		return {
			applicable: false,
			scope: null,
			percent: null,
			enforcement: null,
			ownerSet: null,
			allowanceViews: null,
			viewsLowerBound: null,
			state: null,
			enforcementFlag: null,
			appliesWithin: null,
			changed: null
		};
	}
	return {
		applicable: true,
		scope: str(b['scope'], 'budget.scope'),
		percent: numOrNull(b['percent'], 'budget.percent'),
		enforcement: strOrNull(b['enforcement'], 'budget.enforcement'),
		ownerSet: bool(b['ownerSet'], 'budget.ownerSet'),
		allowanceViews: numOrNull(b['allowanceViews'], 'budget.allowanceViews'),
		viewsLowerBound: numOrNull(b['viewsLowerBound'], 'budget.viewsLowerBound'),
		state: str(b['state'], 'budget.state'),
		enforcementFlag: str(b['enforcementFlag'], 'budget.enforcementFlag'),
		appliesWithin: str(b['appliesWithin'], 'budget.appliesWithin'),
		changed: typeof b['changed'] === 'boolean' ? b['changed'] : null
	};
}

const budgetPath = (org: string, site: string | null) =>
	site === null ? `/api/v1/orgs/${org}/budget` : `${orgSite(org, site)}/budget`;

export async function readBudget(
	client: DashboardClient,
	org: string,
	site: string | null
): Promise<BudgetReadView> {
	return parseBudget(await client.get(budgetPath(org, site)));
}

export async function setBudget(
	client: DashboardClient,
	org: string,
	site: string | null,
	body: { percent: number; enforcement: 'block' | 'alert' }
): Promise<BudgetReadView> {
	return parseBudget(await client.put(budgetPath(org, site), body));
}

function parseUsageDays(value: unknown, at: string): UsageDayView[] {
	return arr(value, at).map((item, i) => {
		const d = rec(item, `${at}[${i}]`);
		return {
			day: str(d['day'], `${at}[${i}].day`),
			views: num(d['views'], `${at}[${i}].views`),
			state: str(d['state'], `${at}[${i}].state`)
		};
	});
}

/** `views` is what is billed; `lowerBound` is not read, because an estimated hour bills its estimate */
export async function readUsage(
	client: DashboardClient,
	org: string,
	site: string | null,
	month: string | undefined
): Promise<UsageView> {
	const path = site === null ? `/api/v1/orgs/${org}/usage` : `${orgSite(org, site)}/usage`;
	const body = rec(await client.get(path, { month }), 'usage');
	const total = site === null ? rec(body['total'], 'usage.total') : body;
	const allowance = site === null ? rec(body['allowance'], 'usage.allowance') : null;
	return {
		month: strOrNull(body['month'], 'usage.month'),
		views: num(total['views'], 'usage.views'),
		state: str(total['state'], 'usage.state'),
		allowanceViews:
			allowance === null ? null : numOrNull(allowance['views'], 'usage.allowance.views'),
		days: parseUsageDays(body['days'], 'usage.days'),
		sites:
			site === null
				? arr(body['sites'], 'usage.sites').map((item, i) => {
						const s = rec(item, `usage.sites[${i}]`);
						return {
							id: str(s['siteId'], `usage.sites[${i}].siteId`),
							name: str(s['name'], `usage.sites[${i}].name`),
							views: num(s['views'], `usage.sites[${i}].views`),
							state: str(s['state'], `usage.sites[${i}].state`)
						};
					})
				: []
	};
}

export async function readDomain(
	client: DashboardClient,
	org: string,
	site: string
): Promise<DomainView> {
	const body = rec(await client.get(`${orgSite(org, site)}/domain`), 'domain');
	const attach = body['attach'];
	return {
		ready: bool(body['ready'], 'domain.ready'),
		enabled: bool(body['enabled'], 'domain.enabled'),
		attached: arr(body['attached'], 'domain.attached').map((item, i) => {
			const a = rec(item, `domain.attached[${i}]`);
			return {
				hostname: str(a['hostname'], `domain.attached[${i}].hostname`),
				since: num(a['since'], `domain.attached[${i}].since`)
			};
		}),
		attachStatus:
			attach === null || attach === undefined
				? null
				: strOrNull(rec(attach, 'domain.attach')['status'], 'domain.attach.status')
	};
}

export async function listKeys(
	client: DashboardClient,
	org: string,
	limit = 50
): Promise<KeyListView[]> {
	const items = await pages(client, `/api/v1/orgs/${org}/api-keys`, {}, limit);
	return items.map((item, i) => {
		const k = rec(item, `keys[${i}]`);
		return {
			id: str(k['id'], `keys[${i}].id`),
			name: str(k['name'], `keys[${i}].name`),
			source: str(k['source'], `keys[${i}].source`),
			prefix: strOrNull(k['prefix'], `keys[${i}].prefix`),
			scopes: strings(k['scopes'], `keys[${i}].scopes`),
			expiresAt: strOrNull(k['expiresAt'], `keys[${i}].expiresAt`),
			lastUsedAt: strOrNull(k['lastUsedAt'], `keys[${i}].lastUsedAt`),
			revokedAt: strOrNull(k['revokedAt'], `keys[${i}].revokedAt`)
		};
	});
}

export async function renameSite(
	client: DashboardClient,
	org: string,
	site: string,
	name: string
): Promise<{ id: string; name: string }> {
	const body = rec(await client.post(`${orgSite(org, site)}/rename`, { name }), 'site');
	return { id: str(body['id'], 'site.id'), name: str(body['name'], 'site.name') };
}

export async function cleanupSite(
	client: DashboardClient,
	org: string,
	site: string,
	key: string
): Promise<OperationView> {
	return parseOperation(await client.post(`${orgSite(org, site)}/cleanup`, undefined, key));
}

// #endregion

// #region repairs and the administrator password

export interface RepairView {
	id: string;
	title: string;
	status: string;
	statusText: string;
	createdAt: string;
	before: string;
	after: string | null;
	canUndo: boolean;
	undoReason: string | null;
}

export async function listRepairs(
	client: DashboardClient,
	org: string,
	site: string,
	limit = 25
): Promise<RepairView[]> {
	const items = await pages(client, `${orgSite(org, site)}/repairs`, {}, limit);
	return items.map((item, i) => {
		const r = rec(item, `repairs[${i}]`);
		return {
			id: str(r['id'], `repairs[${i}].id`),
			title: str(r['title'], `repairs[${i}].title`),
			status: str(r['status'], `repairs[${i}].status`),
			statusText: str(r['statusText'], `repairs[${i}].statusText`),
			createdAt: str(r['createdAt'], `repairs[${i}].createdAt`),
			before: str(r['before'], `repairs[${i}].before`),
			after: strOrNull(r['after'], `repairs[${i}].after`),
			canUndo: bool(r['canUndo'], `repairs[${i}].canUndo`),
			undoReason: strOrNull(r['undoReason'], `repairs[${i}].undoReason`)
		};
	});
}

export async function runRepair(
	client: DashboardClient,
	org: string,
	site: string,
	repairId: string,
	key: string
): Promise<OperationView> {
	return parseOperation(await client.post(`${orgSite(org, site)}/repairs`, { repairId }, key));
}

export async function undoRepair(
	client: DashboardClient,
	org: string,
	site: string,
	repair: string,
	key: string
): Promise<OperationView> {
	return parseOperation(
		await client.post(
			`${orgSite(org, site)}/repairs/${encodeURIComponent(repair)}/undo`,
			undefined,
			key
		)
	);
}

/** no idempotency key: a replay would need the dashboard to keep the password */
export async function resetSiteAdminPassword(
	client: DashboardClient,
	org: string,
	site: string
): Promise<{ username: string; password: string }> {
	const body = rec(
		await client.post(`${orgSite(org, site)}/admin-password`, undefined),
		'adminPassword'
	);
	return {
		username: str(body['username'], 'adminPassword.username'),
		password: str(body['password'], 'adminPassword.password')
	};
}

// #endregion
