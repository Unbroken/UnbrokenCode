/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { execFile } from 'child_process';
import { constants as fsConstants } from 'fs';
import { access, lstat, mkdir, readFile, realpath, rename, stat, unlink, writeFile } from 'fs/promises';
import * as path from '../../../base/common/path.js';
import { getXdgDataDirs, getXdgDataHome } from '../../../base/node/xdgPaths.js';
import { ILogService } from '../../log/common/log.js';
import { IProductService } from '../../product/common/productService.js';

/**
 * How the application was installed, which decides how it updates:
 * - `archive`: extracted from the `.tar.gz` archive, which an update replaces the folder of
 * - `deb`, `rpm`: installed from the DEB or RPM package, which an update installs a newer package of
 */
export type LinuxInstallKind = 'archive' | 'deb' | 'rpm';

/**
 * An installation that the application updates itself, unlike snaps and installations of
 * packages that it doesn't publish, such as of other package managers.
 */
export interface ILinuxInstall {
	readonly kind: LinuxInstallKind;
	/** The folder of the installation. */
	readonly installDir: string;
	/** The application's executable in {@link installDir}. */
	readonly executable: string;
	/** The name of the package that installed the application, for DEB and RPM packages. */
	readonly packageName: string | undefined;
	/**
	 * Whether updating takes administrator rights: always to install a package, and for an archive
	 * whose folder the user can't replace, such as in `/usr/local` or `/opt`.
	 */
	readonly needsElevation: boolean;
	/** The `pkexec` that asks for administrator rights, if updating needs them and the system has one. */
	readonly pkexec: string | undefined;
}

/**
 * `pkexec` only elevates from its setuid install location, so it is only looked for there and
 * never in the `PATH`, which other programs of the user could put another `pkexec` first in.
 */
// Only where distributions install it, since some allow a group to write /usr/local/bin.
const PKEXEC_PATHS = ['/usr/bin/pkexec', '/bin/pkexec'];

/**
 * Returns whether a path doesn't exist, rather than can't be checked, such as without permission to
 * its folder. With `followSymlinks`, a symlink whose target doesn't exist is missing too.
 */
async function isMissing(filePath: string, followSymlinks = false): Promise<boolean> {
	try {
		await (followSymlinks ? stat : lstat)(filePath);
		return false;
	} catch (error) {
		const code = (error as NodeJS.ErrnoException).code;
		return code === 'ENOENT' || code === 'ENOTDIR';
	}
}

/** Returns whether only root can change the folder and the folders that contain it: root owns them and only root can write them. */
async function isRootControlledPath(dir: string): Promise<boolean> {
	for (let current = dir; ; current = path.dirname(current)) {
		try {
			const stats = await stat(current);
			if (stats.uid !== 0 || (stats.mode & 0o022) !== 0) {
				return false;
			}
		} catch {
			return false;
		}
		if (path.dirname(current) === current) {
			return true;
		}
	}
}

async function exists(filePath: string, mode: number = fsConstants.F_OK): Promise<boolean> {
	try {
		await access(filePath, mode);
		return true;
	} catch {
		return false;
	}
}

/** Runs a command and returns its output, or `undefined` if it isn't there or fails. */
function getOutput(command: string, args: readonly string[]): Promise<string | undefined> {
	return new Promise(resolve => {
		execFile(command, args, { timeout: 5000 }, (error, stdout) => resolve(error ? undefined : stdout.trim()));
	});
}

/**
 * Returns the package that installed the executable, or `undefined` if no package manager did.
 * The kind is `undefined` for package managers whose packages the application doesn't publish.
 */
async function getOwningPackage(executable: string): Promise<{ readonly kind: 'deb' | 'rpm' | undefined; readonly name: string } | undefined> {
	// `<package>[:<architecture>]: <path>`
	const dpkgOwner = await getOutput('dpkg-query', ['-S', executable]);
	const dpkgPackage = dpkgOwner && /^([^:\s,]+)(:[^:\s,]+)?: /.exec(dpkgOwner)?.[1];
	if (dpkgPackage) {
		return { kind: 'deb', name: dpkgPackage };
	}

	const rpmPackage = await getOutput('rpm', ['-qf', '--queryformat', '%{NAME}', executable]);
	if (rpmPackage) {
		return { kind: 'rpm', name: rpmPackage };
	}

	const pacmanPackage = await getOutput('pacman', ['-Qqo', executable]);
	if (pacmanPackage) {
		return { kind: undefined, name: pacmanPackage };
	}

	return undefined;
}

let linuxInstall: Promise<ILinuxInstall | undefined> | undefined;

/**
 * Returns the installation the running application is from, or `undefined` if the application
 * doesn't update it itself, such as a snap or a package of another package manager.
 */
export function getLinuxInstall(logService: ILogService): Promise<ILinuxInstall | undefined> {
	return linuxInstall ??= findLinuxInstall(logService);
}

/** Returns whether the file system that has /usr is mounted read-only, or can't be checked. */
async function isUsrReadOnly(): Promise<boolean> {
	try {
		const mounts = (await readFile('/proc/self/mounts', 'utf8')).split('\n').map(line => line.split(' '));
		// The last mount of /usr, or else of /, is the one in effect.
		const usrMount = mounts.filter(([, mountPoint]) => mountPoint === '/usr').at(-1) ?? mounts.filter(([, mountPoint]) => mountPoint === '/').at(-1);
		return !usrMount || usrMount[3].split(',').includes('ro');
	} catch {
		return true;
	}
}

/** Returns the path of `pkexec` in a system folder, not one that the user's `PATH` leads to. */
export async function findPkexec(): Promise<string | undefined> {
	for (const candidate of PKEXEC_PATHS) {
		if (await exists(candidate, fsConstants.X_OK)) {
			return candidate;
		}
	}
	return undefined;
}

async function findLinuxInstall(logService: ILogService): Promise<ILinuxInstall | undefined> {
	if (process.platform !== 'linux' || process.env['SNAP']) {
		return undefined;
	}

	// Running as root, whose environment may lead to a user's folders and programs, neither updates
	// nor registers the installation.
	if (process.getuid?.() === 0) {
		logService.info('update#getLinuxInstall - running as root');
		return undefined;
	}

	let executable: string;
	try {
		executable = await realpath(process.execPath);
	} catch (error) {
		logService.error('update#getLinuxInstall - failed to resolve the executable', error);
		return undefined;
	}

	// The archive extracts to a folder of its own, which an update replaces as a whole, so the
	// executable's folder is taken to hold only the installation.
	const installDir = path.dirname(executable);
	const owningPackage = await getOwningPackage(executable);

	if (owningPackage) {
		if (!owningPackage.kind) {
			logService.info('update#getLinuxInstall - another package manager installed the application', owningPackage.name);
			return undefined;
		}

		const install: ILinuxInstall = {
			kind: owningPackage.kind,
			installDir,
			executable,
			packageName: owningPackage.name,
			needsElevation: true,
			// OSTree systems, such as Fedora Silverblue, also with a temporarily writable /usr, and other
			// systems whose /usr is read-only, such as openSUSE MicroOS, install packages in a new deployment
			// or snapshot, which the installer doesn't use, so updates open the release page there.
			pkexec: await exists('/run/ostree-booted') || await isUsrReadOnly() ? undefined : await findPkexec(),
		};
		logService.info('update#getLinuxInstall - installed from a package', install);
		return install;
	}

	// Archives are never extracted to /usr/share or /usr/lib, where packages put applications.
	if (/^\/usr\/(share|lib|lib64)\//.test(executable)) {
		logService.info('update#getLinuxInstall - installed by an unknown package manager', executable);
		return undefined;
	}

	// Replacing the installation renames its folder, which takes write access to the folder and its
	// parent. A chrome-sandbox that root owns with setuid, as the sandbox may need, only root can keep.
	const parentWritable = await exists(path.dirname(installDir), fsConstants.W_OK);
	const sandbox = await stat(path.join(installDir, 'chrome-sandbox')).catch(() => undefined);
	const hasRootSandbox = !!sandbox && sandbox.uid === 0 && (sandbox.mode & 0o4000 /* setuid */) !== 0;
	const needsElevation = hasRootSandbox || !(parentWritable && await exists(installDir, fsConstants.W_OK));

	const install: ILinuxInstall = {
		kind: 'archive',
		installDir,
		executable,
		packageName: undefined,
		needsElevation,
		// The installer works in the parent folder, where as root it must not use paths that other
		// users could replace, so it only elevates if only root can change the folders on the way there.
		pkexec: needsElevation && await isRootControlledPath(path.dirname(installDir)) ? await findPkexec() : undefined,
	};
	logService.info('update#getLinuxInstall - installed from an archive', install);
	return install;
}

/**
 * The key that marks the desktop files that {@link ensureLinuxDesktopEntries} created, with the
 * executable they launch, so that only those are updated.
 */
const GENERATED_FOR_KEY = 'X-Archive-Install-Executable';

/**
 * Quotes an argument of the `Exec` key of a desktop file, and escapes it as a string value, as
 * the Desktop Entry Specification describes.
 */
export function quoteDesktopExecArgument(arg: string): string {
	let quoted = /[\s"'\\><~|&;$*?#()`]/.test(arg) ? `"${arg.replace(/["`$\\]/g, character => `\\${character}`)}"` : arg;
	quoted = quoted.replace(/%/g, '%%');
	return escapeDesktopString(quoted);
}

/** Escapes a string value of a desktop file. */
export function escapeDesktopString(value: string): string {
	return value.replace(/\\/g, '\\\\').replace(/\n/g, '\\n').replace(/\t/g, '\\t').replace(/\r/g, '\\r');
}

/**
 * Fills a template of `resources/linux` for an archive installation, as the DEB and RPM packages
 * fill it for theirs, with the executable and icon of the installation. A desktop file is marked
 * with {@link GENERATED_FOR_KEY}.
 */
export function fillLinuxDesktopTemplate(template: string, productService: IProductService, install: Pick<ILinuxInstall, 'executable'>, iconPath: string): string {
	const desktopName = productService.linuxDesktopName ?? productService.applicationName;
	// The specification doesn't allow `=` in the program's path, and GIO doesn't find one with `%`, so
	// such a path is passed to a shell.
	const exec = `${/[=%]/.test(install.executable) ? `/bin/sh -c ${quoteDesktopExecArgument('exec "$0" "$@"')} ` : ''}${quoteDesktopExecArgument(install.executable)}`;
	const values: Record<string, string> = {
		NAME_LONG: productService.nameLong,
		NAME_SHORT: productService.nameShort,
		DESKTOP_NAME: desktopName,
		NAME: productService.applicationName,
		EXEC: exec,
		ICON: escapeDesktopString(iconPath),
		URLPROTOCOL: productService.urlProtocol ?? '',
	};
	// Replace in one pass with a function, so that neither a `$` nor a placeholder in a path is replaced.
	let content = template.replace(/@@([A-Z_]+)@@/g, (placeholder, name: string) => values[name] ?? placeholder);

	content = content.replace(/^\[Desktop Entry\]$/m, () => `[Desktop Entry]\n${GENERATED_FOR_KEY}=${escapeDesktopString(install.executable)}`);

	return content.endsWith('\n') ? content : `${content}\n`;
}

const DESKTOP_STRING_ESCAPES: Readonly<Record<string, string>> = { n: '\n', t: '\t', r: '\r' };

/** Returns the executable that a desktop file that {@link ensureLinuxDesktopEntries} created is for, or `undefined` if it didn't create it. */
export function getGeneratedForExecutable(content: string): string | undefined {
	// Lines end only at CR or LF, not at the other characters that JavaScript takes as line terminators.
	const line = content.split(/\r?\n/).find(line => line.startsWith(`${GENERATED_FOR_KEY}=`));
	return line?.slice(GENERATED_FOR_KEY.length + 1).replace(/\\([\s\S])/g, (_, character: string) => DESKTOP_STRING_ESCAPES[character] ?? character);
}

/** Reads a file, or returns `undefined` if it doesn't exist. Other errors, such as of permissions, are thrown. */
async function readFileIfExists(filePath: string): Promise<string | undefined> {
	try {
		return await readFile(filePath, 'utf8');
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
			return undefined;
		}
		throw error;
	}
}

async function writeFileAtomically(filePath: string, content: string): Promise<void> {
	await mkdir(path.dirname(filePath), { recursive: true, mode: 0o700 }); // as the XDG Base Directory Specification asks
	const temporaryPath = `${filePath}.${process.pid}.tmp`;
	await writeFile(temporaryPath, content, { mode: 0o644 });
	await rename(temporaryPath, filePath);
}

function runIfAvailable(command: string, args: readonly string[], logService: ILogService): Promise<void> {
	return new Promise(resolve => {
		execFile(command, args, { timeout: 30 * 1000 }, error => {
			if ((error as NodeJS.ErrnoException | null)?.code === 'ENOENT') {
				logService.warn(`update#ensureLinuxDesktopEntries - ${command} isn't installed, so desktops may not find the application by its URLs or workspace files until it is`);
			} else if (error) {
				logService.warn(`update#ensureLinuxDesktopEntries - ${command} failed`, error);
			}
			resolve();
		});
	});
}

/** Returns the desktop files that the `mimeinfo.cache` of `applicationsDir` has for `mimeType`. */
async function getCachedHandlers(applicationsDir: string, mimeType: string): Promise<string[]> {
	const cache = await readFileIfExists(path.join(applicationsDir, 'mimeinfo.cache')).catch(() => undefined) ?? '';
	return cache.split('\n').find(line => line.startsWith(`${mimeType}=`))?.split('=')[1]?.split(';') ?? [];
}

/**
 * Returns whether the desktop file `fileName` that desktops use, the first in `applicationsDirs`,
 * claims `mimeType`, isn't hidden and is in the cache of its folder, which desktops find it by.
 */
async function opensMimeType(applicationsDirs: readonly string[], fileName: string, mimeType: string): Promise<boolean> {
	for (const applicationsDir of applicationsDirs) {
		const filePath = path.join(applicationsDir, fileName);
		const missing = await lstat(filePath).then(() => false, error => ['ENOENT', 'ENOTDIR'].includes((error as NodeJS.ErrnoException).code ?? ''));
		if (missing) {
			continue;
		}
		// A file that can't be read, such as a dangling link, still hides those of later folders.
		const content = await readFileIfExists(filePath).catch(() => undefined);
		return content !== undefined && claimsMimeType(content, mimeType) && (await getCachedHandlers(applicationsDir, mimeType)).includes(fileName);
	}
	return false;
}

/** Returns whether the `[Desktop Entry]` group of a desktop file claims `mimeType` and isn't hidden. */
function claimsMimeType(content: string, mimeType: string): boolean {
	// Lines end only at CR or LF, not at the other characters that JavaScript takes as line terminators,
	// and may be indented, as desktop tools accept.
	const group: string[] = [];
	let inEntry = false;
	for (const line of content.split(/\r?\n/).map(line => line.replace(/^[ \t]+/, ''))) {
		if (line.startsWith('[')) {
			inEntry = line.trimEnd() === '[Desktop Entry]';
		} else if (inEntry) {
			group.push(line);
		}
	}
	// The last of a key counts, as with the desktop tools.
	const mimeTypes = group.findLast(line => /^MimeType\s*=/.test(line))?.replace(/^MimeType\s*=/, '').split(';').map(mimeType => mimeType.trim()) ?? [];
	const hidden = group.findLast(line => /^Hidden\s*=/.test(line));
	return !(hidden && /^Hidden\s*=\s*(true|1)\s*$/.test(hidden)) && mimeTypes.includes(mimeType);
}

/** Returns whether the user's desktop file `fileName`, whoever made it, claims `mimeType`, unless hidden, but the cache doesn't have it. */
async function isMissingFromCache(applicationsDir: string, fileName: string, mimeType: string): Promise<boolean> {
	const handler = await readFileIfExists(path.join(applicationsDir, fileName)).catch(() => undefined);
	if (handler === undefined || !claimsMimeType(handler, mimeType)) {
		return false;
	}
	return !(await getCachedHandlers(applicationsDir, mimeType)).includes(fileName);
}

/** Returns whether one of `candidates` is a desktop file other than `filePath`, which a data folder may lead to too. */
async function hasOtherDesktopFile(filePath: string, candidates: readonly string[]): Promise<boolean> {
	const resolved = await realpath(filePath).catch(() => filePath);
	for (const candidate of candidates) {
		const resolvedCandidate = await realpath(candidate).catch(() => undefined);
		if (resolvedCandidate !== undefined && resolvedCandidate !== resolved) {
			return true;
		}
	}
	return false;
}

/**
 * Removes the desktop files that an archive installation created in the user's applications, if
 * that installation has been removed since, such as after switching to a DEB or RPM package, or
 * its path now leads to the package's `executable` and the package's desktop file is in `dataDirs`.
 * The user's desktop files take precedence over the system's that the package installed.
 */
async function removeStaleLinuxDesktopEntries(applicationsDir: string, fileNames: readonly string[], executable: string, dataDirs: readonly string[], logService: ILogService): Promise<boolean> {
	let changed = false;
	for (const fileName of fileNames) {
		const filePath = path.join(applicationsDir, fileName);
		try {
			if ((await lstat(filePath).catch(() => undefined))?.isSymbolicLink()) {
				continue; // a link that the user manages, such as to their dotfiles
			}
			const generatedFor = getGeneratedForExecutable(await readFileIfExists(filePath) ?? '');
			if (generatedFor !== undefined && (await isMissing(generatedFor, true) || (await realpath(generatedFor).catch(() => generatedFor) === executable
				&& await hasOtherDesktopFile(filePath, dataDirs.map(dataDir => path.join(dataDir, 'applications', fileName)))))) {
				await unlink(filePath);
				changed = true;
				logService.info(`update#ensureLinuxDesktopEntries - removed ${filePath}, whose installation was removed`);
			}
		} catch (error) {
			logService.warn(`update#ensureLinuxDesktopEntries - failed to remove ${filePath}`, error);
		}
	}

	if (changed) {
		await runIfAvailable('update-desktop-database', [applicationsDir], logService);
	}
	return changed;
}

/**
 * Registers the MIME type of workspace files in the user's MIME database, as the DEB and RPM
 * packages do in the system's, so that desktops open `*.code-workspace` files with the
 * application, which its desktop file claims, also over VS Code. A definition that the system
 * has already, such as from a package, or the user has, which they may have edited, is kept,
 * and the database is rebuilt when it's older than the user's definition.
 */
async function ensureWorkspaceMimeType(templateDir: string, dataHome: string, dataDirs: readonly string[], productService: IProductService, logService: ILogService): Promise<void> {
	const fileName = `${productService.applicationName}-workspace.xml`;
	const template = await readFileIfExists(path.join(templateDir, 'code-workspace.xml')).catch(() => undefined);
	if (template === undefined) {
		logService.info('update#ensureLinuxDesktopEntries - the installation has no code-workspace.xml');
		return;
	}

	const values: Record<string, string> = { NAME_LONG: productService.nameLong, NAME: productService.applicationName };
	const content = template.replace(/@@([A-Z_]+)@@/g, (placeholder, name: string) => values[name] ?? placeholder);
	const mimeDir = path.join(dataHome, 'mime');
	const filePath = path.join(mimeDir, 'packages', fileName);
	try {
		// A link is one that the user manages, such as to their dotfiles, which is kept like a file.
		const link = await lstat(filePath).catch(() => undefined);
		const definition = await stat(filePath).catch(() => undefined);
		if (link?.isSymbolicLink() && !definition) {
			return; // a link that leads nowhere
		}
		if (link && definition) {
			// Rebuild the database if it's older, such as after an earlier attempt failed, or than the
			// link, which may lead to an older file now, by their change times, which copies keep too.
			const database = await stat(path.join(mimeDir, 'mime.cache')).catch(() => undefined);
			if (database && database.mtimeMs >= Math.max(link.ctimeMs, definition.ctimeMs)) {
				return;
			}
		} else if ((await Promise.all(dataDirs.map(dataDir => exists(path.join(dataDir, 'mime', 'packages', fileName))))).some(Boolean)) {
			return; // installed for the system, such as by a package
		} else {
			await writeFileAtomically(filePath, content);
			logService.info(`update#ensureLinuxDesktopEntries - created ${filePath}`);
		}
	} catch (error) {
		logService.warn(`update#ensureLinuxDesktopEntries - failed to write ${filePath}`, error);
		return;
	}

	await runIfAvailable('update-mime-database', [mimeDir], logService);
}

/**
 * Creates the desktop files of an archive installation in the user's applications, as the DEB
 * and RPM packages install them in the system's, so that the application is in the desktop's
 * launcher, opens its URLs and is the window's application:
 * - `<linuxDesktopName>.desktop`, which launches the application and opens workspace files
 * - `<linuxDesktopName>.UrlHandler.desktop`, which opens its URLs
 *
 * It also registers the MIME type of workspace files, see {@link ensureWorkspaceMimeType}.
 *
 * A file that is already in the user's or the system's directories is kept, also one this created
 * earlier for this installation, which the user may have edited, unless it is one this created for
 * an installation that has been moved or removed since, which is updated to launch this one.
 *
 * Returns whether it changed any file.
 */
export async function ensureLinuxDesktopEntries(install: Pick<ILinuxInstall, 'kind' | 'executable'>, appRoot: string, productService: IProductService, logService: ILogService, env: NodeJS.ProcessEnv = process.env): Promise<boolean> {
	const desktopName = productService.linuxDesktopName;
	if (!desktopName || !productService.urlProtocol) {
		return false;
	}

	const templateDir = path.join(appRoot, 'resources', 'linux');
	const iconPath = path.join(templateDir, 'code.png');
	const dataHome = getXdgDataHome(env);
	const dataDirs = getXdgDataDirs(env).filter(dataDir => dataDir !== dataHome);
	const applicationsDir = path.join(dataHome, 'applications');

	if (install.kind !== 'archive') {
		return removeStaleLinuxDesktopEntries(applicationsDir, [`${desktopName}.desktop`, `${desktopName}.UrlHandler.desktop`], install.executable, dataDirs, logService);
	}

	let changedApplications = false;
	for (const [templateName, fileName] of [
		['code.desktop', `${desktopName}.desktop`],
		['code-url-handler.desktop', `${desktopName}.UrlHandler.desktop`],
	]) {
		const template = await readFileIfExists(path.join(templateDir, templateName));
		if (template === undefined) {
			logService.info(`update#ensureLinuxDesktopEntries - the installation has no ${templateName}`);
			continue;
		}

		const content = fillLinuxDesktopTemplate(template, productService, install, iconPath);
		const filePath = path.join(applicationsDir, fileName);
		if ((await lstat(filePath).catch(() => undefined))?.isSymbolicLink()) {
			continue; // a link that the user manages, such as to their dotfiles
		}
		let existing: string | undefined;
		try {
			existing = await readFileIfExists(filePath);
		} catch (error) {
			logService.warn(`update#ensureLinuxDesktopEntries - keeping ${filePath}, which can't be read`, error);
			continue;
		}

		if (existing !== undefined) {
			const generatedFor = getGeneratedForExecutable(existing);
			if (existing === content || generatedFor === undefined || generatedFor === install.executable) {
				continue; // up to date, not created by us, or for this installation, which the user may have edited, such as to hide it
			}
			// An old path that links to this installation, such as after a move, is this installation too.
			if (generatedFor !== install.executable && !await isMissing(generatedFor, true) && await realpath(generatedFor).catch(() => generatedFor) !== install.executable) {
				continue; // launches another installation that is still there
			}
			// It launches a removed installation, and would hide the system's, such as of a package.
			if (await isMissing(generatedFor, true) && await hasOtherDesktopFile(filePath, dataDirs.map(dataDir => path.join(dataDir, 'applications', fileName)))) {
				try {
					await unlink(filePath);
					changedApplications = true;
					logService.info(`update#ensureLinuxDesktopEntries - removed ${filePath}, which would hide the system's`);
				} catch (error) {
					logService.warn(`update#ensureLinuxDesktopEntries - failed to remove ${filePath}`, error);
				}
				continue;
			}
		} else if (!await isMissing(filePath)) {
			continue; // a file that can't be checked, which the user may have made
		} else if ((await Promise.all(dataDirs.map(dataDir => exists(path.join(dataDir, 'applications', fileName))))).some(Boolean)) {
			continue; // installed for the system, such as by a package
		}

		try {
			await writeFileAtomically(filePath, content);
			changedApplications = true;
			logService.info(`update#ensureLinuxDesktopEntries - ${existing === undefined ? 'created' : 'updated'} ${filePath}`);
		} catch (error) {
			logService.error(`update#ensureLinuxDesktopEntries - failed to write ${filePath}`, error);
		}
	}

	// Update the cache that desktops find applications by URL scheme and MIME type in, if the tool is
	// there, also when an earlier attempt didn't add the launchers, unless the user hid them.
	const workspaceMimeType = `application/x-${productService.applicationName}-workspace`;
	if (changedApplications
		|| await isMissingFromCache(applicationsDir, `${desktopName}.UrlHandler.desktop`, `x-scheme-handler/${productService.urlProtocol}`)
		|| await isMissingFromCache(applicationsDir, `${desktopName}.desktop`, workspaceMimeType)) {
		await runIfAvailable('update-desktop-database', [applicationsDir], logService);
	}

	// Register the type only when the launcher opens it, so that the files don't lose their application.
	if (await opensMimeType([dataHome, ...dataDirs].map(dataDir => path.join(dataDir, 'applications')), `${desktopName}.desktop`, workspaceMimeType)) {
		await ensureWorkspaceMimeType(templateDir, dataHome, dataDirs, productService, logService);
	}

	return changedApplications;
}
