/**
 * Resolves which TypeScript runs as the language server for a project.
 *
 * TypeScript 7 (the native Go compiler) serves LSP itself via `tsc --lsp --stdio`.
 * A project's own TypeScript is used when it is MINIMUM_VERSION or newer. Every
 * other project, whether it has an older TypeScript or none, is served by the
 * newest one installed with mise.
 *
 * Resolution order:
 *   1. TYPESCRIPT_NATIVE_LSP_TSDK: an explicit path, relative to the project
 *      directory, to a `typescript` package directory of TypeScript 7 or newer, or
 *      to tsrs (a Rust port of TypeScript 7 whose `tsrs --lsp --stdio` speaks the
 *      same protocol) in any of the forms tsrs documents for editors: its package
 *      directory, its `tsdk` directory, or its `@tsrs/<platform>` package.
 *   2. Every typescript package installed under `node_modules`, walking up from the
 *      project directory to the nearest lockfile or git root. A package counts by
 *      the name in its own package.json, not by its directory, so an alias such as
 *      `"@typescript/native": "npm:typescript@7"` is found wherever the package
 *      manager hoisted it. The highest version wins, so an aliased TypeScript 7 next
 *      to a TypeScript 6 API shim is picked up. Versions below MINIMUM_VERSION do
 *      not count, here and in every later step.
 *   3. Workspace packages under `packages/*` and `apps/*` of that root, same rule.
 *   4. mise's newest `npm:typescript`, whatever version mise puts on PATH.
 *   5. A `typescript` package under the global npm root.
 *   6. On POSIX, `tsc` or `tsgo` on PATH.
 *
 * Every result is an absolute command so it can be exec'd without a PATH lookup,
 * and nothing is ever run through a shell.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { spawnSync } from 'node:child_process';

const LSP_ARGS = ['--lsp', '--stdio'];
const ROOT_MARKERS = ['package-lock.json', 'npm-shrinkwrap.json', 'yarn.lock', 'pnpm-lock.yaml', 'bun.lock', 'bun.lockb', '.git'];
const WORKSPACE_DIRS = ['packages', 'apps'];
const SKIPPED_ENTRIES = new Set(['.bin', '.cache', '.package-lock.json', '.pnpm', '.modules.yaml', '.yarn-integrity']);
const MINIMUM_VERSION = '7.1';

export class ResolveError extends Error {}

export interface ResolveOptions {
	/** Directory the session is rooted at. */
	projectDir: string;
	env?: NodeJS.ProcessEnv;
	platform?: NodeJS.Platform;
	arch?: string;
	/** Node binary used to run JS entry points. */
	execPath?: string;
	/** Global `node_modules` directories to search; derived from env and execPath when omitted. */
	globalRoots?: string[] | undefined;
	/** Whether the C library is musl, for picking tsrs's Linux build; detected when omitted. */
	musl?: boolean;
}

interface Command {
	command: string;
	args: string[];
	/** True when the command is TypeScript's own language server (7 or newer). */
	native: boolean;
}

export interface Plan extends Command {
	reason: string;
	typescript?: { dir: string; version: string };
	tsrs?: { dir: string; version: string };
}

interface PackageJson {
	name: string;
	version: string;
}

interface FoundTypescript {
	dir: string;
	pkg: PackageJson;
	via: string;
}

interface Context {
	env: NodeJS.ProcessEnv;
	musl: boolean;
	platform: NodeJS.Platform;
	arch: string;
	execPath: string;
	globalRoots: string[];
}

export function resolveServer({ projectDir, env = process.env, platform = process.platform, arch = process.arch, execPath = process.execPath, globalRoots, musl }: ResolveOptions): Plan {
	const context: Context = { env, platform, arch, execPath, globalRoots: globalRoots ?? globalNodeModules({ env, platform, execPath }), musl: musl ?? runsOnMusl() };
	const start = path.resolve(projectDir);

	const override = env.TYPESCRIPT_NATIVE_LSP_TSDK;
	if (override) {
		const dir = path.resolve(start, override);
		const tsrs = tsrsPlan(dir, context);
		if (null !== tsrs) {
			return tsrs;
		}
		const pkg = readPackage(dir);
		if (null === pkg || 'typescript' !== pkg.name) {
			throw new ResolveError(`TYPESCRIPT_NATIVE_LSP_TSDK is set to "${override}" but that is neither a typescript nor a tsrs package directory`);
		}
		if (majorOf(pkg.version) < 7) {
			throw new ResolveError(`TYPESCRIPT_NATIVE_LSP_TSDK points at TypeScript ${pkg.version}; the override applies to TypeScript 7 or newer`);
		}
		return { ...nativeCommand(dir, context), reason: `TypeScript ${pkg.version} via TYPESCRIPT_NATIVE_LSP_TSDK at ${dir}`, typescript: { dir, version: pkg.version } };
	}

	const local = findProjectTypescript(start, findRootDir(start));
	if (null !== local) {
		return nativePlan(local, context);
	}

	const global = findGlobalTypescript(context);
	if (null !== global) {
		return nativePlan(global, context);
	}

	const onPath = findNativeOnPath(context);
	if (null !== onPath) {
		return onPath;
	}

	throw new ResolveError(`no TypeScript ${MINIMUM_VERSION} or newer found in ${start} or its parents, in mise, under a global npm root, or on PATH`);
}

function nativePlan(found: FoundTypescript, context: Context): Plan {
	return { ...nativeCommand(found.dir, context), reason: `TypeScript ${found.pkg.version} via ${found.via} at ${found.dir}`, typescript: { dir: found.dir, version: found.pkg.version } };
}

/* ---------- project TypeScript ---------- */

function findRootDir(start: string): string {
	let dir = start;
	while (true) {
		if (isRootDir(dir)) {
			return dir;
		}
		const parent = path.dirname(dir);
		if (parent === dir) {
			return dir;
		}
		dir = parent;
	}
}

function findProjectTypescript(start: string, rootDir: string): FoundTypescript | null {
	for (const dir of ancestors(start, rootDir)) {
		const found = bestTypescriptIn(dir);
		if (null !== found) {
			return found;
		}
	}
	return findWorkspaceTypescript(rootDir);
}

/**
 * The highest-versioned supported typescript package installed directly under a directory's
 * node_modules, found by the name in each package's own package.json so that
 * aliased installs count whatever directory they live in. Every typescript
 * package ships lib/tsc.js, so only directories that have one are read, which
 * keeps a large node_modules to a directory listing and a few file checks.
 */
function bestTypescriptIn(dir: string): FoundTypescript | null {
	const nodeModules = path.join(dir, 'node_modules');
	let best: FoundTypescript | null = null;
	for (const entry of listEntries(nodeModules)) {
		const pkgDir = path.join(nodeModules, entry);
		if (false === fs.existsSync(path.join(pkgDir, 'lib', 'tsc.js'))) {
			continue;
		}
		const pkg = readPackage(pkgDir);
		if (null === pkg || 'typescript' !== pkg.name || false === isSupported(pkg.version)) {
			continue;
		}
		if (null === best || compareVersions(pkg.version, best.pkg.version) > 0) {
			best = { dir: pkgDir, pkg, via: 'typescript' === entry ? 'node_modules/typescript' : `node_modules/${entry}, an alias of typescript` };
		}
	}
	return best;
}

/** Package directory names under a node_modules, with scoped packages as `@scope/name`. */
function listEntries(nodeModules: string): string[] {
	const entries = [];
	for (const name of listNames(nodeModules)) {
		if (SKIPPED_ENTRIES.has(name)) {
			continue;
		}
		if (name.startsWith('@')) {
			for (const scoped of listNames(path.join(nodeModules, name))) {
				entries.push(`${name}/${scoped}`);
			}
			continue;
		}
		entries.push(name);
	}
	return entries;
}

function listNames(dir: string): string[] {
	try {
		return fs.readdirSync(dir);
	} catch {
		return [];
	}
}

function findWorkspaceTypescript(rootDir: string): FoundTypescript | null {
	let best: FoundTypescript | null = null;
	for (const group of WORKSPACE_DIRS) {
		const groupDir = path.join(rootDir, group);
		for (const name of listDirectories(groupDir)) {
			const found = bestTypescriptIn(path.join(groupDir, name));
			if (null === found) {
				continue;
			}
			if (null === best || compareVersions(found.pkg.version, best.pkg.version) > 0) {
				best = { ...found, via: `${found.via} of workspace package ${group}/${name}` };
			}
		}
	}
	return best;
}

/* ---------- tsrs ---------- */

/**
 * tsrs as TYPESCRIPT_NATIVE_LSP_TSDK names it, in any of the places tsrs's own
 * editor setup points at: the `tsrs` package, its `tsdk` directory, or the
 * `@tsrs/<platform>` package that holds the binary. Null when the directory is
 * none of these; an error when it is tsrs without a binary for this platform.
 */
function tsrsPlan(dir: string, context: Context): Plan | null {
	const own = readPackage(dir);
	if (null !== own && own.name.startsWith('@tsrs/')) {
		const executable = path.join(dir, 'win32' === context.platform ? 'tsrs.exe' : 'tsrs');
		if (false === fs.existsSync(executable)) {
			throw new ResolveError(`TYPESCRIPT_NATIVE_LSP_TSDK points at ${own.name} ${own.version}, which has no ${path.basename(executable)}`);
		}
		return { command: executable, args: LSP_ARGS, native: true, reason: `tsrs ${own.version} via TYPESCRIPT_NATIVE_LSP_TSDK at ${dir}`, tsrs: { dir, version: own.version } };
	}
	const pkgDir = null !== own && 'tsrs' === own.name ? dir : 'tsdk' === path.basename(dir) ? path.dirname(dir) : null;
	const pkg = null === pkgDir ? null : readPackage(pkgDir);
	if (null === pkgDir || null === pkg || 'tsrs' !== pkg.name) {
		return null;
	}
	const override = context.env.TSRS_BINARY;
	if (override) {
		const executable = path.resolve(override);
		if (false === fs.existsSync(executable)) {
			throw new ResolveError(`TSRS_BINARY is set to "${override}", which does not exist`);
		}
		return { command: executable, args: LSP_ARGS, native: true, reason: `tsrs from TSRS_BINARY at ${executable}, for tsrs ${pkg.version} via TYPESCRIPT_NATIVE_LSP_TSDK at ${pkgDir}`, tsrs: { dir: pkgDir, version: pkg.version } };
	}
	const executable = tsrsExecutable(pkgDir, context);
	if (null === executable) {
		throw new ResolveError(`TYPESCRIPT_NATIVE_LSP_TSDK points at tsrs ${pkg.version} at ${pkgDir}, but none of ${tsrsPlatformPackages(context).join(', ')} is installed with it`);
	}
	return { command: executable, args: LSP_ARGS, native: true, reason: `tsrs ${pkg.version} via TYPESCRIPT_NATIVE_LSP_TSDK at ${pkgDir}`, tsrs: { dir: pkgDir, version: pkg.version } };
}

/**
 * Mirrors tsrs's own lib/getExePath.js: `tsrs` (`tsrs.exe` on Windows) at the
 * root of the platform package next to the tsrs package, `@tsrs/<platform>-<arch>`,
 * with a `-gnu` or `-musl` suffix on Linux. Resolution starts from the real path,
 * as for typescript's platform package, because pnpm keeps the platform package
 * next to the target of the link.
 */
function tsrsExecutable(pkgDir: string, context: Context): string | null {
	const { platform } = context;
	let realDir;
	try {
		realDir = fs.realpathSync(pkgDir);
	} catch {
		return null;
	}
	const require = createRequire(path.join(realDir, 'package.json'));
	for (const name of tsrsPlatformPackages(context)) {
		let platformPackageJson;
		try {
			platformPackageJson = require.resolve(`${name}/package.json`);
		} catch {
			continue;
		}
		const executable = path.join(path.dirname(platformPackageJson), 'win32' === platform ? 'tsrs.exe' : 'tsrs');
		if (fs.existsSync(executable)) {
			return 'win32' === platform && executable.length >= 248 ? `\\\\?\\${executable}` : executable;
		}
	}
	return null;
}

/** tsrs's platform packages for a platform, on Linux the build for the C library in use first. */
function tsrsPlatformPackages({ platform, arch, musl }: Context): string[] {
	const name = `@tsrs/${platform}-${arch}`;
	if ('linux' !== platform) {
		return [name];
	}
	return musl ? [`${name}-musl`, `${name}-gnu`] : [`${name}-gnu`, `${name}-musl`];
}

/** Whether this Node runs on musl, from Node's own diagnostic report as tsrs checks first; no process is started. */
function runsOnMusl(): boolean {
	if ('linux' !== process.platform) {
		return false;
	}
	let report: unknown;
	try {
		report = process.report.getReport();
	} catch {
		return false;
	}
	if (false === isRecord(report)) {
		return false;
	}
	if (isRecord(report.header) && undefined !== report.header.glibcVersionRuntime) {
		return false;
	}
	return Array.isArray(report.sharedObjects) && report.sharedObjects.some(file => 'string' === typeof file && (file.includes('libc.musl-') || file.includes('ld-musl-')));
}

/* ---------- native (TypeScript 7+) ---------- */

function nativeCommand(pkgDir: string, { platform, arch, execPath }: Context): Command {
	const executable = nativeExecutable(pkgDir, platform, arch);
	if (null !== executable) {
		return { command: executable, args: LSP_ARGS, native: true };
	}
	const wrapper = path.join(pkgDir, 'lib', 'tsc.js');
	if (fs.existsSync(wrapper)) {
		return { command: execPath, args: [wrapper, ...LSP_ARGS], native: true };
	}
	throw new ResolveError(`TypeScript at ${pkgDir} has neither a platform binary for ${platform}-${arch} nor lib/tsc.js`);
}

/**
 * Mirrors typescript's own lib/getExePath.js: the compiler binary lives in the
 * platform package next to the typescript package. Resolution starts from the
 * real path, because package managers that symlink packages keep the platform
 * package next to the target, not next to the link.
 */
function nativeExecutable(pkgDir: string, platform: NodeJS.Platform, arch: string): string | null {
	let realDir;
	try {
		realDir = fs.realpathSync(pkgDir);
	} catch {
		return null;
	}
	const require = createRequire(path.join(realDir, 'package.json'));
	let platformPackageJson;
	try {
		platformPackageJson = require.resolve(`@typescript/typescript-${platform}-${arch}/package.json`);
	} catch {
		return null;
	}
	const executable = path.join(path.dirname(platformPackageJson), 'lib', 'win32' === platform ? 'tsc.exe' : 'tsc');
	return fs.existsSync(executable) ? executable : null;
}

function findGlobalTypescript({ globalRoots }: Context): FoundTypescript | null {
	for (const root of globalRoots) {
		const dir = path.join(root, 'typescript');
		const pkg = readPackage(dir);
		if (null !== pkg && 'typescript' === pkg.name && isSupported(pkg.version)) {
			return { dir, pkg, via: 'a global install' };
		}
	}
	return null;
}

/** POSIX only: a `tsc` or `tsgo` on PATH that is not an npm package, such as a Homebrew install. */
function findNativeOnPath(context: Context): Plan | null {
	if ('win32' === context.platform) {
		return null;
	}
	for (const name of ['tsc', 'tsgo']) {
		const command = whichOnPath(name, context);
		if (null === command) {
			continue;
		}
		const version = versionFromCli(command);
		if (null !== version && isSupported(version)) {
			return { command, args: LSP_ARGS, native: true, reason: `${name} ${version} on PATH at ${command}` };
		}
	}
	return null;
}

export function globalNodeModules({ env, platform, execPath }: Pick<Context, 'env' | 'platform' | 'execPath'>): string[] {
	const roots = [miseTypescript(env)];
	if (env.npm_config_prefix) {
		roots.push(path.join(env.npm_config_prefix, 'win32' === platform ? 'node_modules' : path.join('lib', 'node_modules')));
	}
	if ('win32' === platform) {
		if (env.APPDATA) {
			roots.push(path.join(env.APPDATA, 'npm', 'node_modules'));
		}
		roots.push(path.join(path.dirname(execPath), 'node_modules'));
	} else {
		roots.push(path.join(path.dirname(execPath), '..', 'lib', 'node_modules'));
		roots.push('/usr/local/lib/node_modules', '/opt/homebrew/lib/node_modules');
	}
	return roots;
}

/** The node_modules of mise's `npm:typescript`, in the directory mise links to its newest installed version. */
function miseTypescript(env: NodeJS.ProcessEnv): string {
	const dataDir = env.MISE_DATA_DIR || path.join(env.XDG_DATA_HOME || path.join(env.HOME || os.homedir(), '.local', 'share'), 'mise');
	return path.join(dataDir, 'installs', 'npm-typescript', 'latest', 'node_modules');
}

/* ---------- helpers ---------- */

/** POSIX PATH lookup for a regular executable file. */
function whichOnPath(name: string, { env }: Context): string | null {
	for (const entry of (env.PATH ?? '').split(path.delimiter).filter(Boolean)) {
		const candidate = path.join(entry, name);
		if (isExecutable(candidate)) {
			return candidate;
		}
	}
	return null;
}

function versionFromCli(command: string): string | null {
	const result = spawnSync(command, ['--version'], { encoding: 'utf8', timeout: 5000 });
	if (0 !== result.status) {
		return null;
	}
	const match = /Version (\d+\.\d+\.\S+)/.exec(result.stdout ?? '');
	return match?.[1] ?? null;
}

function readPackage(dir: string): PackageJson | null {
	let text: string;
	try {
		text = fs.readFileSync(path.join(dir, 'package.json'), 'utf8');
	} catch {
		return null;
	}
	let parsed: unknown;
	try {
		parsed = JSON.parse(text);
	} catch {
		return null;
	}
	return isPackageJson(parsed) ? parsed : null;
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return 'object' === typeof value && null !== value;
}

function isPackageJson(value: unknown): value is PackageJson {
	return 'object' === typeof value && null !== value && 'name' in value && 'string' === typeof value.name && 'version' in value && 'string' === typeof value.version;
}

function majorOf(version: string): number {
	return Number.parseInt(version, 10);
}

function isSupported(version: string): boolean {
	return compareVersions(version, MINIMUM_VERSION) >= 0;
}

function compareVersions(a: string, b: string): number {
	const pa = a.split(/[.-]/).map(part => Number.parseInt(part, 10));
	const pb = b.split(/[.-]/).map(part => Number.parseInt(part, 10));
	for (let i = 0; i < 3; i++) {
		const diff = (pa[i] || 0) - (pb[i] || 0);
		if (0 !== diff) {
			return diff;
		}
	}
	return 0;
}

function isRootDir(dir: string): boolean {
	return ROOT_MARKERS.some(marker => fs.existsSync(path.join(dir, marker)));
}

/** `start` and its parents up to and including `rootDir`. */
function* ancestors(start: string, rootDir: string): Generator<string> {
	let dir = start;
	while (true) {
		yield dir;
		if (dir === rootDir) {
			return;
		}
		const parent = path.dirname(dir);
		if (parent === dir) {
			return;
		}
		dir = parent;
	}
}

function isExecutable(filePath: string): boolean {
	try {
		fs.accessSync(filePath, fs.constants.X_OK);
		return fs.statSync(filePath).isFile();
	} catch {
		return false;
	}
}

/** Subdirectories of `dir`, following symlinks, as package managers link workspace packages. */
function listDirectories(dir: string): string[] {
	try {
		return fs.readdirSync(dir).filter(name => {
			try {
				return fs.statSync(path.join(dir, name)).isDirectory();
			} catch {
				return false;
			}
		});
	} catch {
		return [];
	}
}
