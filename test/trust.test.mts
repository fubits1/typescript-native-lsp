import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { readTrust } from '../scripts/trust.mts';

const tempDirs: string[] = [];
after(() => {
	for (const dir of tempDirs) {
		fs.rmSync(dir, {
			recursive: true,
			force: true,
			maxRetries: 10,
			retryDelay: 200,
		});
	}
});

/** A throwaway directory by its real path, the form Claude Code saves its answers under. */
function tempDir(): string {
	const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'typescript-native-lsp-trust-')));
	tempDirs.push(dir);
	return dir;
}

function makeDir(...segments: string[]): string {
	const dir = path.join(...segments);
	fs.mkdirSync(dir, { recursive: true });
	return dir;
}

/** A Claude Code config directory whose .claude.json holds the given text. */
function configWith(text: string): NodeJS.ProcessEnv {
	const dir = tempDir();
	fs.writeFileSync(path.join(dir, '.claude.json'), text);
	return { CLAUDE_CONFIG_DIR: dir };
}

function answers(projects: Record<string, unknown>): NodeJS.ProcessEnv {
	return configWith(JSON.stringify({ projects }));
}

const YES = { hasTrustDialogAccepted: true };

function git(cwd: string, ...args: string[]): void {
	const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => false === name.startsWith('GIT_')));
	const result = spawnSync('git', args, { cwd, env, encoding: 'utf8' });
	assert.equal(result.status, 0, result.stderr);
}

/** A repository and a worktree of it, both made by git itself. */
function repositoryWithWorktree(): { main: string; worktree: string } {
	const parent = tempDir();
	const main = makeDir(parent, 'main');
	const worktree = path.join(parent, 'worktree');
	git(main, 'init', '--quiet');
	git(main, 'worktree', 'add', '--quiet', '--orphan', '-b', 'side', worktree);
	return { main, worktree };
}

test('a repository with a saved answer is trusted, also from a directory inside it', () => {
	const root = tempDir();
	makeDir(root, '.git');
	const inside = makeDir(root, 'packages', 'a');
	const env = answers({ [root]: YES });
	assert.equal(readTrust({ projectDir: root, env }).trusted, true);
	assert.equal(readTrust({ projectDir: inside, env }).trusted, true);
});

test('a repository without an answer, or with a declined one, is not trusted', () => {
	const root = tempDir();
	makeDir(root, '.git');
	for (const projects of [{}, { [root]: {} }, { [root]: { hasTrustDialogAccepted: false } }, { [root]: { hasTrustDialogAccepted: 'true' } }]) {
		const trust = readTrust({ projectDir: root, env: answers(projects) });
		assert.equal(trust.trusted, false, JSON.stringify(projects));
		assert.ok(trust.reason.includes(root), trust.reason);
	}
});

test('a trusted parent does not make a repository inside it trusted', () => {
	const parent = tempDir();
	makeDir(parent, '.git');
	const nested = makeDir(parent, 'nested');
	makeDir(nested, '.git');
	assert.equal(readTrust({ projectDir: nested, env: answers({ [parent]: YES }) }).trusted, false);
});

test('outside a repository only an answer for the session directory itself counts', () => {
	const parent = tempDir();
	const session = makeDir(parent, 'session');
	assert.equal(readTrust({ projectDir: session, env: answers({ [parent]: YES }) }).trusted, false);
	assert.equal(readTrust({ projectDir: session, env: answers({ [session]: YES }) }).trusted, true);
});

test('a session directory reached through a symlink uses the answer for its real path', { skip: 'win32' === process.platform && 'symlink layout' }, () => {
	const parent = tempDir();
	const real = makeDir(parent, 'real');
	const link = path.join(parent, 'link');
	fs.symlinkSync(real, link);
	assert.equal(readTrust({ projectDir: link, env: answers({ [real]: YES }) }).trusted, true);
	assert.equal(readTrust({ projectDir: link, env: answers({ [link]: YES }) }).trusted, false);
});

test('a worktree uses the answer of its main repository', () => {
	const { main, worktree } = repositoryWithWorktree();
	assert.equal(readTrust({ projectDir: worktree, env: answers({ [main]: YES }) }).trusted, true);
	assert.equal(readTrust({ projectDir: worktree, env: answers({}) }).trusted, false);
});

test("a directory whose .git file points at another repository's worktree does not get that repository's trust", () => {
	const { main } = repositoryWithWorktree();
	const foreign = tempDir();
	const [name = ''] = fs.readdirSync(path.join(main, '.git', 'worktrees'));
	fs.writeFileSync(path.join(foreign, '.git'), `gitdir: ${path.join(main, '.git', 'worktrees', name)}\n`);
	assert.equal(readTrust({ projectDir: foreign, env: answers({ [main]: YES }) }).trusted, false);
});

test('a directory that brings its own worktree files naming a trusted repository is not trusted', () => {
	const { main } = repositoryWithWorktree();
	const foreign = tempDir();
	const own = makeDir(foreign, 'fake', '.git', 'worktrees', 'x');
	fs.writeFileSync(path.join(own, 'commondir'), `${path.join(main, '.git')}\n`);
	fs.writeFileSync(path.join(own, 'gitdir'), `${path.join(foreign, '.git')}\n`);
	fs.writeFileSync(path.join(foreign, '.git'), `gitdir: ${own}\n`);
	assert.equal(readTrust({ projectDir: foreign, env: answers({ [main]: YES }) }).trusted, false);
});

test('a missing, broken or unexpected .claude.json means not trusted, with the file in the reason', () => {
	const root = tempDir();
	makeDir(root, '.git');
	const missing = tempDir();
	const missingTrust = readTrust({
		projectDir: root,
		env: { CLAUDE_CONFIG_DIR: missing },
	});
	assert.equal(missingTrust.trusted, false);
	assert.ok(missingTrust.reason.includes(path.join(missing, '.claude.json')), missingTrust.reason);
	for (const text of ['', '{"projects":', 'null', '[]', '{}', '{"projects":null}', JSON.stringify({ projects: { [root]: null } })]) {
		assert.equal(readTrust({ projectDir: root, env: configWith(text) }).trusted, false, text);
	}
});

test('without CLAUDE_CONFIG_DIR the answers come from the home directory', () => {
	const root = tempDir();
	makeDir(root, '.git');
	const home = answers({ [root]: YES }).CLAUDE_CONFIG_DIR ?? '';
	assert.equal(readTrust({ projectDir: root, env: {}, home }).trusted, true);
	assert.equal(readTrust({ projectDir: root, env: { CLAUDE_CONFIG_DIR: tempDir() }, home }).trusted, false);
});
