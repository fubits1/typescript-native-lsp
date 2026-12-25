/**
 * Whether the user has told Claude Code that they trust the session's folder.
 *
 * A content mapper is a command the repository names, and Claude Code starts
 * language servers in `claude -p` without asking for trust. So the launcher reads
 * the saved answer itself: `projects["<folder>"].hasTrustDialogAccepted` in
 * .claude.json. Everything that is not a clear yes counts as no.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export interface Trust {
	trusted: boolean;
	reason: string;
}

export interface TrustOptions {
	/** Directory the session is rooted at. */
	projectDir: string;
	env?: NodeJS.ProcessEnv;
	/** Holds .claude.json when CLAUDE_CONFIG_DIR is not set. */
	home?: string;
}

export function readTrust({ projectDir, env = process.env, home = os.homedir() }: TrustOptions): Trust {
	const configFile = path.join(env.CLAUDE_CONFIG_DIR || home, '.claude.json');
	const start = realPath(projectDir);
	if (null === start) {
		return { trusted: false, reason: `${projectDir} does not exist` };
	}
	const root = findRepository(start) ?? start;
	const projects = readProjects(configFile);
	if (null === projects) {
		return {
			trusted: false,
			reason: `${configFile} has no readable trust answers`,
		};
	}
	const main = mainRepositoryOf(root);
	for (const dir of null === main ? [root] : [root, main]) {
		if (isAccepted(projects, dir)) {
			return { trusted: true, reason: `${dir} is trusted in ${configFile}` };
		}
	}
	return {
		trusted: false,
		reason: `${main ?? root} is not trusted in ${configFile}`,
	};
}

/** The nearest directory at or above `start` that holds `.git`, so a repository inside a trusted one needs its own answer. */
function findRepository(start: string): string | null {
	for (let dir = start; ; dir = path.dirname(dir)) {
		if (fs.existsSync(path.join(dir, '.git'))) {
			return dir;
		}
		if (path.dirname(dir) === dir) {
			return null;
		}
	}
}

/**
 * The main repository of a git worktree, or null when `root` is not one.
 *
 * Any folder can hold a `.git` file that names a trusted repository. The link
 * counts only when it leads into that repository's own `.git/worktrees` and the
 * entry there names this folder in return, which only somebody with write access
 * to the main repository can arrange.
 */
function mainRepositoryOf(root: string): string | null {
	const gitFile = path.join(root, '.git');
	const target = /^gitdir: (.+)$/m.exec(readText(gitFile) ?? '')?.[1];
	if (undefined === target) {
		return null;
	}
	const entry = realPath(path.resolve(root, target));
	if (null === entry) {
		return null;
	}
	const worktrees = path.dirname(entry);
	const gitDir = path.dirname(worktrees);
	if ('worktrees' !== path.basename(worktrees) || '.git' !== path.basename(gitDir)) {
		return null;
	}
	const listed = readText(path.join(entry, 'gitdir'))?.trim();
	if (undefined === listed || '' === listed || realPath(path.resolve(entry, listed)) !== realPath(gitFile)) {
		return null;
	}
	return path.dirname(gitDir);
}

function readProjects(configFile: string): Record<string, unknown> | null {
	const text = readText(configFile);
	if (null === text) {
		return null;
	}
	let parsed: unknown;
	try {
		parsed = JSON.parse(text);
	} catch {
		return null;
	}
	return isRecord(parsed) && isRecord(parsed.projects) ? parsed.projects : null;
}

function isAccepted(projects: Record<string, unknown>, dir: string): boolean {
	const project = Object.hasOwn(projects, dir) ? projects[dir] : undefined;
	return isRecord(project) && true === project.hasTrustDialogAccepted;
}

function readText(file: string): string | null {
	try {
		return fs.readFileSync(file, 'utf8');
	} catch {
		return null;
	}
}

function realPath(file: string): string | null {
	try {
		return fs.realpathSync(file);
	} catch {
		return null;
	}
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return 'object' === typeof value && null !== value;
}
