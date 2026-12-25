import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { globalNodeModules, resolveServer, ResolveError } from '../scripts/resolve.mts';

const here = path.dirname(fileURLToPath(import.meta.url));
const fixtures = path.join(here, 'fixtures');
const platform = process.platform;
const nativeBinary = path.join('lib', 'win32' === platform ? 'tsc.exe' : 'tsc');
/** Nothing on PATH, no global roots: only what the test lays out can be found. */
const hermetic = { env: { PATH: '' }, globalRoots: [] };
const noNode = path.join(os.tmpdir(), 'nowhere', 'bin', 'node');

const tempDirs: string[] = [];
after(() => {
	for (const dir of tempDirs) {
		fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
	}
});

function fixture(name: string): string {
	return path.join(fixtures, name);
}

function installed(name: string): boolean {
	return fs.existsSync(path.join(fixture(name), 'node_modules'));
}

/** The version npm installed in a fixture, so assertions follow the fixture's pin. */
function installedVersion(name: string, packageDir = 'typescript'): string {
	return JSON.parse(fs.readFileSync(path.join(fixture(name), 'node_modules', packageDir, 'package.json'), 'utf8')).version;
}

function tempDir(): string {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'typescript-native-lsp-'));
	tempDirs.push(dir);
	return dir;
}

function writeJson(filePath: string, data: unknown): void {
	fs.mkdirSync(path.dirname(filePath), { recursive: true });
	fs.writeFileSync(filePath, JSON.stringify(data));
}

/** A fake `typescript` package: package.json plus lib/tsc.js, no platform binary. */
function writeFakeTypescript(dir: string, version: string): void {
	writeJson(path.join(dir, 'package.json'), { name: 'typescript', version });
	fs.mkdirSync(path.join(dir, 'lib'), { recursive: true });
	fs.writeFileSync(path.join(dir, 'lib', 'tsc.js'), '');
}

function writeFakePlatformPackage(nodeModules: string): string {
	const dir = path.join(nodeModules, '@typescript', `typescript-${platform}-${process.arch}`);
	writeJson(path.join(dir, 'package.json'), { name: `@typescript/typescript-${platform}-${process.arch}`, version: '7.1.0' });
	fs.mkdirSync(path.join(dir, 'lib'), { recursive: true });
	fs.writeFileSync(path.join(dir, nativeBinary), '');
	return path.join(dir, nativeBinary);
}

test('TypeScript 7 project resolves to the native platform binary', { skip: false === installed('ts7') && 'run pnpm fixtures' }, () => {
	const plan = resolveServer({ projectDir: fixture('ts7'), ...hermetic });
	assert.ok(plan.command.endsWith(path.join('@typescript', `typescript-${platform}-${process.arch}`, nativeBinary)), plan.command);
	assert.deepEqual(plan.args, ['--lsp', '--stdio']);
	assert.equal(plan.native, true);
	assert.equal(plan.typescript?.version, installedVersion('ts7'));
	assert.match(plan.reason, /via node_modules\/typescript/);
});

test('aliased install picks the TypeScript 7 alias over the TypeScript 6 package named typescript', { skip: false === installed('aliased') && 'run pnpm fixtures' }, () => {
	const plan = resolveServer({ projectDir: fixture('aliased'), ...hermetic });
	assert.ok(plan.command.endsWith(nativeBinary), plan.command);
	assert.equal(plan.typescript?.version, installedVersion('aliased', path.join('@typescript', 'native')));
	assert.ok(plan.typescript?.dir.endsWith(path.join('@typescript', 'native')), plan.typescript?.dir);
	assert.match(plan.reason, /alias of typescript/);
});

test('nested directory walks up to the project TypeScript', { skip: false === installed('ts7') && 'run pnpm fixtures' }, () => {
	const plan = resolveServer({ projectDir: path.join(fixture('ts7'), 'src', 'deep'), ...hermetic });
	assert.equal(plan.typescript?.version, installedVersion('ts7'));
});

test('an aliased typescript is found by its package name, wherever it was hoisted', () => {
	const root = tempDir();
	fs.writeFileSync(path.join(root, 'package-lock.json'), '');
	writeJson(path.join(root, 'package.json'), { name: 'monorepo', workspaces: ['packages/*'] });
	writeJson(path.join(root, 'packages', 'lib', 'package.json'), { name: 'lib', devDependencies: { '@scope/ts-alias': 'npm:typescript@7.1.0', typescript: 'npm:@typescript/typescript6@6.0.2' } });
	writeFakeTypescript(path.join(root, 'node_modules', '@scope', 'ts-alias'), '7.1.0');
	writeJson(path.join(root, 'node_modules', 'typescript', 'package.json'), { name: '@typescript/typescript6', version: '6.0.2' });
	const plan = resolveServer({ projectDir: path.join(root, 'packages', 'lib'), ...hermetic });
	assert.equal(plan.typescript?.version, '7.1.0');
	assert.equal(plan.args[0], path.join(root, 'node_modules', '@scope', 'ts-alias', 'lib', 'tsc.js'));
	assert.match(plan.reason, /node_modules\/@scope\/ts-alias, an alias of typescript/);
});

test('a package named typescript but installed under another name still counts', () => {
	const root = tempDir();
	writeFakeTypescript(path.join(root, 'node_modules', 'ts-next'), '7.2.0');
	const plan = resolveServer({ projectDir: root, ...hermetic });
	assert.equal(plan.typescript?.version, '7.2.0');
});

test('pnpm-style symlinked typescript resolves the platform binary next to the real package', { skip: 'win32' === platform && 'symlink layout' }, () => {
	const root = tempDir();
	const store = path.join(root, 'node_modules', '.pnpm', 'typescript@7.1.0', 'node_modules');
	writeFakeTypescript(path.join(store, 'typescript'), '7.1.0');
	const binary = writeFakePlatformPackage(store);
	fs.mkdirSync(path.join(root, 'node_modules'), { recursive: true });
	fs.symlinkSync(path.join('.pnpm', 'typescript@7.1.0', 'node_modules', 'typescript'), path.join(root, 'node_modules', 'typescript'));
	const plan = resolveServer({ projectDir: root, ...hermetic });
	assert.equal(fs.realpathSync(plan.command), fs.realpathSync(binary));
});

test('TypeScript 7 without a platform package falls back to running lib/tsc.js with node', () => {
	const root = tempDir();
	writeFakeTypescript(path.join(root, 'node_modules', 'typescript'), '7.1.0');
	const plan = resolveServer({ projectDir: root, ...hermetic });
	assert.equal(plan.command, process.execPath);
	assert.equal(plan.args[0], path.join(root, 'node_modules', 'typescript', 'lib', 'tsc.js'));
});

test('workspace packages under a lockfile root are scanned and the highest version wins', () => {
	const root = tempDir();
	fs.writeFileSync(path.join(root, 'pnpm-lock.yaml'), '');
	writeFakeTypescript(path.join(root, 'packages', 'a', 'node_modules', 'typescript'), '6.0.3');
	writeFakeTypescript(path.join(root, 'apps', 'b', 'node_modules', 'typescript'), '7.1.0');
	const plan = resolveServer({ projectDir: path.join(root, 'tools'), ...hermetic });
	assert.equal(plan.typescript?.version, '7.1.0');
	assert.match(plan.reason, /workspace package apps\/b/);
});

test('workspace scan follows symlinked package directories', { skip: 'win32' === platform && 'symlink layout' }, () => {
	const root = tempDir();
	fs.writeFileSync(path.join(root, 'package-lock.json'), '');
	const real = path.join(root, 'elsewhere', 'lib-a');
	writeFakeTypescript(path.join(real, 'node_modules', 'typescript'), '7.1.0');
	fs.mkdirSync(path.join(root, 'packages'));
	fs.symlinkSync(real, path.join(root, 'packages', 'lib-a'));
	const plan = resolveServer({ projectDir: root, ...hermetic });
	assert.equal(plan.typescript?.version, '7.1.0');
});

test('walk-up stops at the lockfile root', () => {
	const outer = tempDir();
	writeFakeTypescript(path.join(outer, 'node_modules', 'typescript'), '7.1.0');
	const inner = path.join(outer, 'project');
	fs.mkdirSync(inner);
	fs.writeFileSync(path.join(inner, 'package-lock.json'), '');
	assert.throws(() => resolveServer({ projectDir: inner, ...hermetic }), ResolveError);
});

test('TYPESCRIPT_NATIVE_LSP_TSDK overrides project resolution, also as a relative path', () => {
	const root = tempDir();
	writeFakeTypescript(path.join(root, 'node_modules', 'typescript'), '6.0.3');
	const tsdk = path.join(root, 'elsewhere', 'typescript');
	writeFakeTypescript(tsdk, '7.1.0');
	const absolute = resolveServer({ projectDir: root, ...hermetic, env: { PATH: '', TYPESCRIPT_NATIVE_LSP_TSDK: tsdk } });
	assert.equal(absolute.typescript?.dir, tsdk);
	assert.match(absolute.reason, /TYPESCRIPT_NATIVE_LSP_TSDK/);
	const previous = process.cwd();
	process.chdir(root);
	try {
		const relative = resolveServer({ projectDir: root, ...hermetic, env: { PATH: '', TYPESCRIPT_NATIVE_LSP_TSDK: path.join('elsewhere', 'typescript') } });
		assert.equal(fs.realpathSync(relative.typescript?.dir ?? ''), fs.realpathSync(tsdk));
	} finally {
		process.chdir(previous);
	}
});

test('TYPESCRIPT_NATIVE_LSP_TSDK rejects non-typescript directories and TypeScript 6', () => {
	const root = tempDir();
	assert.throws(() => resolveServer({ projectDir: root, ...hermetic, env: { PATH: '', TYPESCRIPT_NATIVE_LSP_TSDK: root } }), /neither a typescript nor a tsrs package directory/);
	const tsdk = path.join(root, 'ts6');
	writeFakeTypescript(tsdk, '6.0.3');
	assert.throws(() => resolveServer({ projectDir: root, ...hermetic, env: { PATH: '', TYPESCRIPT_NATIVE_LSP_TSDK: tsdk } }), /TypeScript 7 or newer/);
});

test('a global TypeScript 7 under a global npm root is used when the project has none', () => {
	const root = tempDir();
	const globalRoot = path.join(root, 'global', 'lib', 'node_modules');
	writeFakeTypescript(path.join(globalRoot, 'typescript'), '7.1.0');
	const plan = resolveServer({ projectDir: path.join(root, 'project'), env: { PATH: '' }, globalRoots: [globalRoot] });
	assert.equal(plan.args[0], path.join(globalRoot, 'typescript', 'lib', 'tsc.js'));
	assert.match(plan.reason, /via a global install/);
});

for (const version of ['7.0.2', '6.0.3', '5.9.3']) {
	test(`a project on TypeScript ${version} is served by the global TypeScript`, () => {
		const root = tempDir();
		writeFakeTypescript(path.join(root, 'project', 'node_modules', 'typescript'), version);
		const globalRoot = path.join(root, 'global', 'node_modules');
		writeFakeTypescript(path.join(globalRoot, 'typescript'), '7.1.0');
		const plan = resolveServer({ projectDir: path.join(root, 'project'), env: { PATH: '' }, globalRoots: [globalRoot] });
		assert.equal(plan.typescript?.dir, path.join(globalRoot, 'typescript'));
	});

	test(`a global TypeScript ${version} is skipped`, () => {
		const root = tempDir();
		const old = path.join(root, 'old', 'node_modules');
		writeFakeTypescript(path.join(old, 'typescript'), version);
		assert.throws(() => resolveServer({ projectDir: root, env: { PATH: '' }, globalRoots: [old] }), ResolveError);
	});
}

test("a package on an older TypeScript is served by the repository root's own newer one", () => {
	const root = tempDir();
	fs.writeFileSync(path.join(root, 'pnpm-lock.yaml'), '');
	writeFakeTypescript(path.join(root, 'node_modules', 'typescript'), '7.1.0');
	writeFakeTypescript(path.join(root, 'packages', 'a', 'node_modules', 'typescript'), '6.0.3');
	const plan = resolveServer({ projectDir: path.join(root, 'packages', 'a'), ...hermetic });
	assert.equal(plan.typescript?.dir, path.join(root, 'node_modules', 'typescript'));
});

test("mise's newest TypeScript is the first global one, also when mise keeps its data elsewhere", () => {
	const installs = path.join('installs', 'npm-typescript', 'latest', 'node_modules');
	const first = (env: NodeJS.ProcessEnv): string | undefined => globalNodeModules({ env, platform: 'darwin', execPath: noNode })[0];
	const home = path.join(os.tmpdir(), 'home');
	assert.equal(first({ HOME: home }), path.join(home, '.local', 'share', 'mise', installs));
	assert.equal(first({ HOME: home, XDG_DATA_HOME: path.join(home, 'data') }), path.join(home, 'data', 'mise', installs));
	assert.equal(first({ HOME: home, XDG_DATA_HOME: path.join(home, 'data'), MISE_DATA_DIR: path.join(home, 'mise') }), path.join(home, 'mise', installs));
});

test("a project without TypeScript runs mise's, through the link mise keeps to its newest version", { skip: 'win32' === platform && 'symlink layout' }, () => {
	const root = tempDir();
	const installs = path.join(root, 'mise', 'installs', 'npm-typescript');
	writeFakeTypescript(path.join(installs, '7.1.0', 'node_modules', 'typescript'), '7.1.0');
	fs.symlinkSync('./7.1.0', path.join(installs, 'latest'));
	const project = path.join(root, 'project');
	fs.mkdirSync(project);
	const plan = resolveServer({ projectDir: project, env: { PATH: '', MISE_DATA_DIR: path.join(root, 'mise') } });
	assert.equal(plan.typescript?.dir, path.join(installs, 'latest', 'node_modules', 'typescript'));
});

test('nothing installed anywhere is an error naming what was tried', () => {
	const root = tempDir();
	assert.throws(() => resolveServer({ projectDir: root, ...hermetic, execPath: noNode }), /no TypeScript 7\.1 or newer found .* mise/);
});

test('tsc 7 on PATH is used when the project has no TypeScript', { skip: 'win32' === platform && 'PATH probing is POSIX only' }, () => {
	const root = tempDir();
	const binDir = path.join(root, 'bin');
	fs.mkdirSync(binDir);
	const fakeTsc = path.join(binDir, 'tsc');
	fs.writeFileSync(fakeTsc, '#!/bin/sh\necho "Version 7.1.0"\n');
	fs.chmodSync(fakeTsc, 0o755);
	const plan = resolveServer({ projectDir: root, env: { PATH: binDir }, globalRoots: [] });
	assert.equal(plan.command, fakeTsc);
	assert.deepEqual(plan.args, ['--lsp', '--stdio']);
	assert.match(plan.reason, /tsc 7\.1\.0 on PATH/);
});

test('tsc 6 on PATH is skipped', { skip: 'win32' === platform && 'PATH probing is POSIX only' }, () => {
	const root = tempDir();
	const binDir = path.join(root, 'bin');
	fs.mkdirSync(binDir);
	const fakeTsc = path.join(binDir, 'tsc');
	fs.writeFileSync(fakeTsc, '#!/bin/sh\necho "Version 6.0.3"\n');
	fs.chmodSync(fakeTsc, 0o755);
	assert.throws(() => resolveServer({ projectDir: root, env: { PATH: binDir }, globalRoots: [] }), ResolveError);
});

test('on Windows nothing on PATH is probed or run through a shell', () => {
	const root = tempDir();
	const binDir = path.join(root, 'bin');
	fs.mkdirSync(binDir);
	fs.writeFileSync(path.join(binDir, 'tsc.cmd'), '@echo Version 7.1.0\r\n');
	assert.throws(() => resolveServer({ projectDir: root, env: { PATH: binDir, PATHEXT: '.EXE;.CMD' }, platform: 'win32', globalRoots: [] }), ResolveError);
});

test('resolution reads package.json only for directories that look like a typescript package', context => {
	const root = tempDir();
	for (let i = 0; i < 200; i++) {
		writeJson(path.join(root, 'node_modules', `pkg-${i}`, 'package.json'), { name: `pkg-${i}`, version: '1.0.0' });
	}
	writeFakeTypescript(path.join(root, 'node_modules', 'typescript'), '7.1.0');
	const readFile = context.mock.method(fs, 'readFileSync');
	assert.equal(resolveServer({ projectDir: root, ...hermetic }).typescript?.version, '7.1.0');
	const reads = readFile.mock.calls.filter(call => String(call.arguments[0]).endsWith('package.json')).length;
	assert.ok(reads < 5, `read ${reads} package.json files`);
});

/** This machine's tsrs platform package, as npm installs it: on Linux the glibc build, which CI runners use. */
const hostTsrsPackage = 'linux' === platform ? `linux-${process.arch}-gnu` : `${platform}-${process.arch}`;

/** A fake `tsrs` package and, unless `binary` is false, the platform package holding its binary, under a node_modules. */
function writeFakeTsrs(nodeModules: string, { version = '0.22.0-ts7.1.0-beta', platformPackage = hostTsrsPackage, binary = true }: { version?: string; platformPackage?: string; binary?: boolean } = {}): string {
	writeJson(path.join(nodeModules, 'tsrs', 'package.json'), { name: 'tsrs', version });
	const dir = path.join(nodeModules, '@tsrs', platformPackage);
	writeJson(path.join(dir, 'package.json'), { name: `@tsrs/${platformPackage}`, version });
	const executable = path.join(dir, platformPackage.startsWith('win32') ? 'tsrs.exe' : 'tsrs');
	if (binary) {
		fs.writeFileSync(executable, '');
	}
	return executable;
}

/** Resolve options that name a server through TYPESCRIPT_NATIVE_LSP_TSDK, otherwise hermetic. */
const tsdk = (dir: string): { env: NodeJS.ProcessEnv; globalRoots: string[] } => ({ ...hermetic, env: { ...hermetic.env, TYPESCRIPT_NATIVE_LSP_TSDK: dir } });

test('TYPESCRIPT_NATIVE_LSP_TSDK pointing at a tsrs package runs tsrs', () => {
	const root = tempDir();
	writeFakeTypescript(path.join(root, 'node_modules', 'typescript'), '7.1.0');
	const binary = writeFakeTsrs(path.join(root, 'node_modules'));
	const plan = resolveServer({ projectDir: root, ...tsdk(path.join(root, 'node_modules', 'tsrs')) });
	assert.equal(fs.realpathSync(plan.command), fs.realpathSync(binary));
	assert.deepEqual(plan.args, ['--lsp', '--stdio']);
	assert.equal(plan.native, true);
	assert.equal(plan.tsrs?.version, '0.22.0-ts7.1.0-beta');
	assert.equal(plan.typescript, undefined);
	assert.match(plan.reason, /^tsrs 0\.22\.0-ts7\.1\.0-beta via TYPESCRIPT_NATIVE_LSP_TSDK/);
});

test('a relative TYPESCRIPT_NATIVE_LSP_TSDK is taken from the project directory, as a project settings file would set it', () => {
	const root = tempDir();
	const binary = writeFakeTsrs(path.join(root, 'node_modules'));
	const plan = resolveServer({ projectDir: root, ...tsdk('node_modules/tsrs') });
	assert.equal(fs.realpathSync(plan.command), fs.realpathSync(binary));
});

test("TYPESCRIPT_NATIVE_LSP_TSDK may name tsrs's tsdk directory or its platform package, as tsrs's editor setup does", () => {
	const root = tempDir();
	const binary = writeFakeTsrs(path.join(root, 'node_modules'));
	fs.mkdirSync(path.join(root, 'node_modules', 'tsrs', 'tsdk'));
	assert.equal(fs.realpathSync(resolveServer({ projectDir: root, ...tsdk('node_modules/tsrs/tsdk') }).command), fs.realpathSync(binary));
	assert.equal(resolveServer({ projectDir: root, ...tsdk(path.dirname(binary)) }).command, binary);
});

test('an installed tsrs is not used unless TYPESCRIPT_NATIVE_LSP_TSDK names it', () => {
	const root = tempDir();
	writeFakeTypescript(path.join(root, 'node_modules', 'typescript'), '7.1.0');
	writeFakeTsrs(path.join(root, 'node_modules'));
	const plan = resolveServer({ projectDir: root, ...hermetic });
	assert.equal(plan.typescript?.version, '7.1.0');
	assert.equal(plan.tsrs, undefined);
});

test('a tsrs without a binary for this platform is an error naming the packages it looked for', () => {
	const root = tempDir();
	writeFakeTsrs(path.join(root, 'node_modules'), { binary: false });
	assert.throws(() => resolveServer({ projectDir: root, ...tsdk('node_modules/tsrs') }), /none of @tsrs\/.* is installed/);
});

for (const libc of ['gnu', 'musl']) {
	test(`on Linux with ${libc} the ${libc} build of tsrs wins when both are installed`, () => {
		const root = tempDir();
		const gnu = writeFakeTsrs(path.join(root, 'node_modules'), { platformPackage: 'linux-x64-gnu' });
		const musl = writeFakeTsrs(path.join(root, 'node_modules'), { platformPackage: 'linux-x64-musl' });
		const plan = resolveServer({ projectDir: root, ...tsdk('node_modules/tsrs'), platform: 'linux', arch: 'x64', musl: 'musl' === libc });
		assert.equal(fs.realpathSync(plan.command), fs.realpathSync('musl' === libc ? musl : gnu));
	});
}

test('on Windows tsrs runs as tsrs.exe', () => {
	const root = tempDir();
	const binary = writeFakeTsrs(path.join(root, 'node_modules'), { platformPackage: 'win32-x64' });
	const plan = resolveServer({ projectDir: root, ...tsdk('node_modules/tsrs'), platform: 'win32', arch: 'x64' });
	assert.equal(fs.realpathSync(plan.command), fs.realpathSync(binary));
	assert.ok(plan.command.endsWith('tsrs.exe'), plan.command);
});

test('pnpm-style symlinked tsrs resolves the platform binary next to the real package', { skip: 'win32' === platform && 'symlink layout' }, () => {
	const root = tempDir();
	const store = path.join(root, 'node_modules', '.pnpm', 'tsrs@0.22.0', 'node_modules');
	const binary = writeFakeTsrs(store);
	fs.symlinkSync(path.join('.pnpm', 'tsrs@0.22.0', 'node_modules', 'tsrs'), path.join(root, 'node_modules', 'tsrs'));
	const plan = resolveServer({ projectDir: root, ...tsdk('node_modules/tsrs') });
	assert.equal(fs.realpathSync(plan.command), fs.realpathSync(binary));
});

test("TSRS_BINARY, tsrs's own variable for a local build, runs that build as an absolute path and says so", () => {
	const root = tempDir();
	writeFakeTsrs(path.join(root, 'node_modules'));
	fs.mkdirSync(path.join(root, 'target', 'debug'), { recursive: true });
	fs.writeFileSync(path.join(root, 'target', 'debug', 'tsrs'), '');
	const cwd = process.cwd();
	process.chdir(root);
	try {
		const plan = resolveServer({ projectDir: root, ...hermetic, env: { ...hermetic.env, TYPESCRIPT_NATIVE_LSP_TSDK: 'node_modules/tsrs', TSRS_BINARY: path.join('target', 'debug', 'tsrs') } });
		assert.equal(plan.command, path.join(fs.realpathSync(root), 'target', 'debug', 'tsrs'));
		assert.match(plan.reason, /^tsrs from TSRS_BINARY/);
		assert.throws(() => resolveServer({ projectDir: root, ...hermetic, env: { ...hermetic.env, TYPESCRIPT_NATIVE_LSP_TSDK: 'node_modules/tsrs', TSRS_BINARY: 'missing' } }), /TSRS_BINARY/);
	} finally {
		process.chdir(cwd);
	}
});

test('the tsrs fixture resolves to its platform binary through TYPESCRIPT_NATIVE_LSP_TSDK', { skip: false === installed('tsrs') && 'run pnpm fixtures' }, () => {
	const plan = resolveServer({ projectDir: fixture('tsrs'), ...tsdk('node_modules/tsrs') });
	assert.equal(plan.tsrs?.version, installedVersion('tsrs', 'tsrs'));
	assert.ok(plan.command.includes(path.join('node_modules', '@tsrs')), plan.command);
});
