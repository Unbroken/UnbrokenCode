/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { ChildProcess, spawn } from 'child_process';
import electron from 'electron';
import { mkdir, readdir, readFile, realpath, unlink, writeFile } from 'fs/promises';
import { homedir } from 'os';
import { timeout } from '../../../base/common/async.js';
import { VSBuffer } from '../../../base/common/buffer.js';
import { CancellationToken, CancellationTokenSource } from '../../../base/common/cancellation.js';
import { isCancellationError } from '../../../base/common/errors.js';
import { hash } from '../../../base/common/hash.js';
import * as path from '../../../base/common/path.js';
import { isEqualOrParent } from '../../../base/common/extpath.js';
import { transform } from '../../../base/common/stream.js';
import { joinPath } from '../../../base/common/resources.js';
import { URI } from '../../../base/common/uri.js';
import { checksum } from '../../../base/node/crypto.js';
import * as pfs from '../../../base/node/pfs.js';
import { getXdgCacheHome } from '../../../base/node/xdgPaths.js';
import { IConfigurationService } from '../../configuration/common/configuration.js';
import { IEnvironmentMainService } from '../../environment/electron-main/environmentMainService.js';
import { IFileService } from '../../files/common/files.js';
import { ILifecycleMainService, LifecycleMainPhase } from '../../lifecycle/electron-main/lifecycleMainService.js';
import { ILogService } from '../../log/common/log.js';
import { IMeteredConnectionService } from '../../meteredConnection/common/meteredConnection.js';
import { INativeHostMainService } from '../../native/electron-main/nativeHostMainService.js';
import { IProductService } from '../../product/common/productService.js';
import { asJson, IRequestService } from '../../request/common/request.js';
import { IApplicationStorageMainService } from '../../storage/electron-main/storageMainService.js';
import { ITelemetryService } from '../../telemetry/common/telemetry.js';
import { AvailableForDownload, IQuitAndInstallOptions, IUpdate, State, StateType, UpdateType } from '../common/update.js';
import { AbstractUpdateService, createUpdateURL, IUpdateURLOptions, UpdateErrorClassification, UpdateErrorEvent } from './abstractUpdateService.js';
import { compareVersions } from '../common/updateFeed.js';
import { getLinuxInstall, ILinuxInstall } from './linuxInstall.js';
import { parseInstallerLog } from './linuxInstallerLog.js';
import { getAgentPluginsPath } from '../../userDataProfile/electron-main/userDataProfile.js';
import { getPosixRelaunchArguments } from './updateRelaunchArguments.js';

/**
 * Installs an update, as root if the installation needs it. It reports its progress on its
 * standard output, one line at a time, rather than in files, so that as root it never writes to
 * the user's folders, where a link could point it at a file of the system:
 * - `status: started`: it runs, so it was allowed to install the update
 * - `status: staged`: the update is checked, and it waits for the application to quit
 * - `status: done`: the update is installed
 * - `status: cancelled`: the application didn't quit after all, so it removed the update it prepared
 * - `error: <message>`: it failed, as do the package managers, whose output is in the log too
 *
 * It installs a copy of the downloaded update that it checks the hash of, so that the update
 * can't be changed after it was checked. Installations of:
 * - an archive: it extracts the update next to the installation, and replaces the installation by
 *   renaming folders, so that a failure leaves the previous version. It keeps the `data` folder of a
 *   portable installation.
 * - a DEB or RPM package: it checks that the update is a package of the same name, and installs it
 *   with the system's package manager, which also installs new dependencies.
 *
 * Arguments: the process ID of the application, the kind of installation (`archive`, `deb` or
 * `rpm`), the update, its SHA-256 hash, the installation folder, the name of the executable, the
 * name of the package, and the file whose existence cancels the update.
 */
export const LINUX_INSTALL_SCRIPT = `
pid=$1 kind=$2 update=$3 sha256=$4 install_dir=$5 executable=$6 package_name=$7 cancel=$8
work=
status() {
	echo "status: $1"
}
fail() {
	echo "error: $*"
	[ -n "$work" ] && rm -rf "$work"
	exit 1
}
has() {
	command -v "$1" >/dev/null 2>&1
}
is_running() {
	kill -0 "$1" 2>/dev/null && ! grep -q '^State:[[:space:]]*Z' "/proc/$1/status" 2>/dev/null
}
wait_for_quit() {
	while is_running "$pid"; do
		[ -e "$cancel" ] && break
		sleep 0.2
	done
	# Also after the application quit, in case it cancelled right before.
	if [ -e "$cancel" ]; then
		rm -rf "$work"
		status cancelled
		exit 0
	fi
}
status started
case "$kind" in
	archive)
		parent=$(dirname "$install_dir")
		base=$(basename "$install_dir")
		work=$(mktemp -d "$parent/.$base.update.XXXXXX") || { work=; fail "Could not create a folder in $parent"; }
		file="$work/update.tar.gz"
		;;
	deb|rpm)
		work=$(mktemp -d) || { work=; fail "Could not create a temporary folder"; }
		file="$work/update.$kind"
		;;
	*)
		fail "Unknown kind of installation: $kind"
		;;
esac
cp "$update" "$file" || fail "Could not copy the update"
[ "$(sha256sum < "$file" | cut -d ' ' -f 1)" = "$sha256" ] || fail "The downloaded update is damaged"
chmod 644 "$file"
# Lets the user that apt downloads as read the package, once it is known to be the update.
[ "$kind" = archive ] || chmod 755 "$work"
case "$kind" in
	archive)
		mkdir "$work/new" || fail "Could not create a folder in $work"
		tar -xzf "$file" -C "$work/new" --strip-components=1 --no-same-owner || fail "Could not extract the update"
		rm -f "$file"
		[ -x "$work/new/$executable" ] || fail "The update has no $executable"
		# Replacing the installation with an update that can't run here, such as for lack of its
		# libraries, would leave no version that does.
		ELECTRON_RUN_AS_NODE=1 "$work/new/$executable" -e 0 >/dev/null || fail "The update can't run on this system"
		chmod "$(stat -c %a "$install_dir")" "$work/new" || fail "Could not set the permissions of the update"
		if [ "$(id -u)" = 0 ]; then
			chown -R "$(stat -c %u:%g "$install_dir")" "$work/new" || fail "Could not set the owner of the update"
			if [ -u "$install_dir/chrome-sandbox" ] && [ -e "$work/new/chrome-sandbox" ]; then
				chown root:root "$work/new/chrome-sandbox" && chmod 4755 "$work/new/chrome-sandbox" || fail "Could not set up chrome-sandbox"
			fi
		fi
		status staged
		wait_for_quit
		# Keep the data of a portable installation, which is in its folder, or a link to it, by moving
		# it into the update before the swap, so a failure leaves the previous installation as it was.
		has_data=
		if { [ -d "$install_dir/data" ] || [ -L "$install_dir/data" ]; } && [ ! -e "$work/new/data" ]; then
			mv "$install_dir/data" "$work/new/data" || fail "Could not move the portable data of $install_dir"
			has_data=1
		fi
		restore_data() {
			if [ -n "$has_data" ] && ! mv "$work/new/data" "$install_dir/data"; then
				echo "error: $1, and could not move the portable data back, it is in $work/new/data"
				exit 1
			fi
			fail "$1"
		}
		mv "$install_dir" "$work/old" || restore_data "Could not move $install_dir away"
		if ! mv "$work/new" "$install_dir"; then
			if mv "$work/old" "$install_dir"; then
				restore_data "Could not move the update to $install_dir"
			fi
			echo "error: Could not move the update to $install_dir, the previous version is in $work/old\${has_data:+ and its portable data in $work/new/data}"
			exit 1
		fi
		;;
	deb)
		[ "$(dpkg-deb --field "$file" Package 2>/dev/null)" = "$package_name" ] || fail "The update is not a package of $package_name"
		status staged
		wait_for_quit
		if has apt-get; then
			DEBIAN_FRONTEND=noninteractive apt-get install -y --no-remove -o DPkg::Lock::Timeout=300 -o Dpkg::Options::=--force-confdef -o Dpkg::Options::=--force-confold "$file" || fail "apt-get could not install the update"
		else
			DEBIAN_FRONTEND=noninteractive dpkg -i --refuse-downgrade "$file" || fail "dpkg could not install the update"
		fi
		;;
	rpm)
		[ "$(rpm -qp --queryformat '%{NAME}' "$file" 2>/dev/null)" = "$package_name" ] || fail "The update is not a package of $package_name"
		status staged
		wait_for_quit
		if has dnf; then
			# Upgrade only, so a newer version installed meanwhile isn't replaced.
			dnf upgrade -y "$file" || fail "dnf could not install the update"
		elif has zypper; then
			zypper --non-interactive install --allow-unsigned-rpm "$file" || fail "zypper could not install the update"
		elif has yum; then
			yum upgrade -y "$file" || fail "yum could not install the update"
		else
			rpm -U --replacepkgs "$file" || fail "rpm could not install the update"
		fi
		# Package managers can skip a package they can't install, such as for a missing dependency, and
		# still succeed, so check that the installed version is the update's or newer, in rpm's order.
		installed=$(rpm -q --queryformat '%{VERSION}-%{RELEASE}' "$package_name" 2>/dev/null) || fail "The package manager did not install the update"
		update=$(rpm -qp --queryformat '%{VERSION}-%{RELEASE}' "$file" 2>/dev/null) || fail "Could not read the version of the update"
		case "$(rpm --eval "%{lua:print(rpm.vercmp('$installed', '$update'))}" 2>/dev/null)" in
			0|1) ;;
			-1) fail "The package manager did not install the update" ;;
			*) [ "$installed" = "$update" ] || fail "The package manager did not install the update" ;;
		esac
		;;
esac
rm -rf "$work"
status done
`;

/**
 * Runs {@link LINUX_INSTALL_SCRIPT} with `pkexec` or as the user, and relaunches the application
 * as the user once it quit and the script finished, unless the update was cancelled before. It
 * writes the output of the script and its exit code to the log, which the application reads.
 *
 * Arguments: the log, the file whose existence cancels the update, `1` to run the script with
 * `pkexec`, the `pkexec` to run, the script, the process ID of the application, the kind of
 * installation, the update, its SHA-256 hash, the installation folder, the name of the package,
 * the executable, and the arguments to relaunch it with.
 */
export const LINUX_INSTALL_LAUNCHER_SCRIPT = `
log=$1 cancel=$2 elevate=$3 pkexec=$4 script=$5 pid=$6 kind=$7 update=$8 sha256=$9
shift 9
install_dir=$1 package_name=$2 executable=$3
shift 3
is_running() {
	kill -0 "$1" 2>/dev/null && ! grep -q '^State:[[:space:]]*Z' "/proc/$1/status" 2>/dev/null
}
if [ "$elevate" = 1 ]; then
	"$pkexec" --disable-internal-agent /bin/sh -c "$script" sh "$pid" "$kind" "$update" "$sha256" "$install_dir" "$(basename "$executable")" "$package_name" "$cancel" >>"$log" 2>&1
else
	/bin/sh -c "$script" sh "$pid" "$kind" "$update" "$sha256" "$install_dir" "$(basename "$executable")" "$package_name" "$cancel" >>"$log" 2>&1
fi
echo "exit $?" >>"$log"
grep -qx 'status: staged' "$log" || exit 0
while is_running "$pid"; do
	[ -e "$cancel" ] && exit 0
	sleep 0.2
done
[ -e "$cancel" ] && exit 0
cd "$HOME" 2>/dev/null || cd /
exec "$executable" "$@" >/dev/null 2>&1
`;

/** The exit code of `pkexec` when the user dismissed the authentication dialog. */
const PKEXEC_DISMISSED = 126;

interface IAvailableUpdate {
	readonly update: IUpdate;
	readonly packagePath: string;
	readonly sha256hash: string;
}

interface IInstaller {
	readonly process: ChildProcess;
	readonly logPath: string;
	readonly cancelPath: string;
	readonly exited: Promise<void>;
}

type InstallerOutcome =
	| { readonly type: 'staged' }
	| { readonly type: 'dismissed' }
	| { readonly type: 'failed'; readonly message: string };

export class LinuxUpdateService extends AbstractUpdateService {

	private install: ILinuxInstall | undefined;
	/** Whether application data is in the folder of an archive installation, see {@link hasDataInArchiveInstall}. */
	private dataInArchiveInstall = false;
	/** Whether `pkexec` failed to elevate, such as without an authentication agent, so updates open the release page. */
	private elevationFailed = false;
	/** An update found in the archive feed for lack of the package's, which can only be downloaded from its release page. */
	private archiveFeedUpdate: IUpdate | undefined;
	private availableUpdate: IAvailableUpdate | undefined;
	private installer: IInstaller | undefined;
	/** Cancels an in-flight check/download chain (e.g. when updates are disabled at runtime). */
	private checkCancellationTokenSource: CancellationTokenSource | undefined;
	/** Settles when the in-flight check/download chain has fully unwound; used by the cancel path. */
	private checkPromise: Promise<unknown> | undefined;

	private get cachePath(): string {
		return path.join(getXdgCacheHome(), `${this.productService.applicationName}-update`);
	}

	/**
	 * The files of an installer, which are named after the process and its attempt to install, so
	 * that instances with other user data folders, and a retry after a quit was vetoed, don't use
	 * each other's.
	 */
	private getInstallerLogPath(id: string): string {
		return path.join(this.cachePath, `install-${id}.log`);
	}

	private getInstallerCancelPath(id: string): string {
		return path.join(this.cachePath, `install-${id}.cancel`);
	}

	private installerAttempts = 0;

	constructor(
		@ILifecycleMainService lifecycleMainService: ILifecycleMainService,
		@IConfigurationService configurationService: IConfigurationService,
		@IEnvironmentMainService environmentMainService: IEnvironmentMainService,
		@IRequestService requestService: IRequestService,
		@ILogService logService: ILogService,
		@INativeHostMainService private readonly nativeHostMainService: INativeHostMainService,
		@IProductService productService: IProductService,
		@ITelemetryService telemetryService: ITelemetryService,
		@IApplicationStorageMainService applicationStorageMainService: IApplicationStorageMainService,
		@IMeteredConnectionService meteredConnectionService: IMeteredConnectionService,
		@IFileService private readonly fileService: IFileService,
	) {
		// A newer update than the one that is ready isn't downloaded over it, which would check for
		// updates in the background whatever `update.mode` is: it is installed with the next update.
		super(lifecycleMainService, configurationService, environmentMainService, requestService, logService, productService, telemetryService, applicationStorageMainService, meteredConnectionService, false);
	}

	protected override async initialize(): Promise<void> {
		if (this.environmentMainService.isBuilt) {
			this.install = await getLinuxInstall(this.logService);
			this.dataInArchiveInstall = await this.hasDataInArchiveInstall();
		}

		await super.initialize();
	}

	protected override async postInitialize(): Promise<void> {
		if (!this.install) {
			return;
		}

		// Report how installing an update went, which ended after a previous session quit.
		let files: string[];
		try {
			files = await readdir(this.cachePath);
		} catch {
			return; // no update was downloaded
		}

		for (const file of files) {
			const id = /^install-(\d+-\d+)\.log$/.exec(file)?.[1];
			if (id) {
				await this.reportInstallerResult(id);
			}
		}
	}

	private async reportInstallerResult(id: string): Promise<void> {
		const logPath = this.getInstallerLogPath(id);
		let log: string;
		try {
			log = await readFile(logPath, 'utf8');
		} catch {
			return;
		}

		const result = parseInstallerLog(log);
		if (result.exitCode === undefined) {
			this.logService.info('update#postInitialize - an update is still being installed');
			return;
		}

		this.logService.info(`update#postInitialize - installing the update ended:\n${log}`);
		await this.unlink(logPath);
		await this.unlink(this.getInstallerCancelPath(id));

		if (result.done) {
			await this.cleanup();
		} else if (result.staged && !result.cancelled) {
			// The update failed after the previous session quit, so this is the previous version.
			const message = result.error ?? `Installing the update failed with exit code ${result.exitCode}`;
			this.telemetryService.publicLog2<UpdateErrorEvent, UpdateErrorClassification>('update:error', { messageHash: String(hash(message)) });
			this.logService.error(`update#postInitialize - installing the update failed: ${message}`);

			// Show the error once the windows are listening for it.
			this.lifecycleMainService.when(LifecycleMainPhase.Eventually).then(() => {
				if (this.state.type === StateType.Idle) {
					this.setState(State.Idle(UpdateType.Archive, message));
				}
			});
		}
	}

	protected buildUpdateFeedUrl(quality: string, commit: string, options?: IUpdateURLOptions): string {
		// Installations of DEB and RPM packages update with the package of the same kind, and other installations with the archive.
		const kind = this.install?.kind === 'deb' || this.install?.kind === 'rpm' ? `-${this.install.kind}` : '';
		return createUpdateURL(this.productService.updateUrl!, `linux-${process.arch}${kind}`, quality, commit, { ...options, releaseStream: this.releaseStream });
	}

	/**
	 * Whether the update can be downloaded and installed here, rather than from its release page:
	 * the application updates the installation (an archive, or a DEB or RPM package) as the user or
	 * with `pkexec`, and the feed has the hash that the update is checked against.
	 */
	private canInstall(update: IUpdate): boolean {
		return !!this.install
			// The hash comes from the feed, which only certificate verification proves is genuine.
			&& !electron.app.commandLine.hasSwitch('ignore-certificate-errors')
			&& (!this.install.needsElevation || (!!this.install.pkexec && !this.elevationFailed))
			&& !this.dataInArchiveInstall
			&& !!update.url
			&& /^[0-9a-f]{64}$/i.test(update.sha256hash ?? '');
	}

	/**
	 * Whether the user data, extensions or shared data are in the folder of an archive installation,
	 * which an update replaces, other than in the `data` folder of a portable installation, which it keeps.
	 */
	private async hasDataInArchiveInstall(): Promise<boolean> {
		if (this.install?.kind !== 'archive') {
			return false;
		}
		const installDir = this.install.installDir;
		const portableDataDir = path.join(installDir, 'data');
		const dataPaths = [
			this.environmentMainService.userDataPath,
			this.environmentMainService.extensionsPath,
			this.environmentMainService.appSharedDataHome.fsPath,
			getAgentPluginsPath(this.environmentMainService.args, joinPath(this.environmentMainService.userHome, this.productService.dataFolderName)),
			this.cachePath,
		];
		for (const dataPath of dataPaths) {
			// The installation's path is resolved, so the data's path is checked resolved too, as well
			// as unresolved, in case it is a symlink in the installation.
			const resolved = await realpath(dataPath).catch(() => dataPath);
			if ([dataPath, resolved].some(candidate => isEqualOrParent(candidate, installDir) && !isEqualOrParent(candidate, portableDataDir))) {
				return true;
			}
		}
		return false;
	}

	private setIdle(explicit: boolean, error?: string): void {
		this.setState(State.Idle(UpdateType.Archive, error, (!error && explicit) || undefined));
	}

	/** Returns the type of the state, which TypeScript doesn't narrow, unlike `this.state.type`, as `setState()` changes it. */
	private getStateType(): StateType {
		return this.state.type;
	}

	protected doCheckForUpdates(explicit: boolean, pendingCommit?: string): void {
		if (!this.quality) {
			return;
		}

		const internalOrg = this.getInternalOrg();
		const background = !explicit && !internalOrg;
		const url = this.buildUpdateFeedUrl(this.quality, pendingCommit ?? this.productService.commit!, { background, internalOrg });

		this.setState(State.CheckingForUpdates(explicit));

		// Track this check/download chain so it can be cancelled if updates are disabled at runtime.
		this.checkCancellationTokenSource?.dispose(true);
		const cts = this.checkCancellationTokenSource = new CancellationTokenSource();
		const token = cts.token;

		// A release stream may not have a feed of the installation's package yet, before its first
		// release with one: then its archive feed tells whether there is an update, from its release page.
		let fromArchiveFeed = false;
		const promise = this.requestService.request({ url, callSite: 'updateService.linux.checkForUpdates' }, token)
			.then(async context => {
				if (context.res.statusCode === 404 && (this.install?.kind === 'deb' || this.install?.kind === 'rpm')) {
					fromArchiveFeed = true;
					const archiveUrl = createUpdateURL(this.productService.updateUrl!, `linux-${process.arch}`, this.quality!, pendingCommit ?? this.productService.commit!, { background, internalOrg, releaseStream: this.releaseStream });
					return this.requestService.request({ url: archiveUrl, callSite: 'updateService.linux.checkForUpdates' }, token);
				}
				return context;
			})
			.then<IUpdate | null>(asJson)
			.then(async update => {
				// If updates were disabled mid-check, ignore the result so we don't leave the Disabled state.
				if (token.isCancellationRequested || this.state.type !== StateType.CheckingForUpdates) {
					return;
				}

				if (!update || !update.url || !update.version || !update.productVersion) {
					this.setIdle(explicit);
					return;
				}

				// Compare commits - if they're the same, no update is needed
				if (update.version === this.productService.commit) {
					this.logService.trace('update#doCheckForUpdates(): no update available, current commit matches server commit', { current: this.productService.commit, server: update.version });
					this.setIdle(explicit);
					return;
				}

				// Releases of other release streams can be older, which this doesn't go back to.
				if (compareVersions(update.productVersion, this.productService.version) < 0) {
					this.logService.trace('update#doCheckForUpdates(): the update is older than this version', { current: this.productService.version, server: update.productVersion });
					this.setIdle(explicit);
					return;
				}

				if (fromArchiveFeed || !this.canInstall(update)) {
					this.archiveFeedUpdate = fromArchiveFeed ? update : undefined;
					this.setState(State.AvailableForDownload(update));
					return;
				}

				if (this.deferAutomaticDownload(update, explicit)) {
					return;
				}

				await this.download(update, explicit, token);
			})
			.then(undefined, err => {
				// The chain was cancelled because updates are being disabled; leave state to the disable flow.
				if (token.isCancellationRequested || isCancellationError(err)) {
					return;
				}

				this.telemetryService.publicLog2<UpdateErrorEvent, UpdateErrorClassification>('update:error', { messageHash: String(hash(String(err))) });
				this.logService.error(err);

				// only show message when explicitly checking for updates
				this.setIdle(explicit, explicit ? (err.message || err) : undefined);
			});

		this.checkPromise = promise;

		promise.finally(() => {
			if (this.checkCancellationTokenSource === cts) {
				this.checkCancellationTokenSource = undefined;
			}
			if (this.checkPromise === promise) {
				this.checkPromise = undefined;
			}
			cts.dispose();
		});
	}

	private async download(update: IUpdate, explicit: boolean, token: CancellationToken): Promise<void> {
		const startTime = Date.now();
		this.setState(State.Downloading(update, explicit, this._overwrite, 0, undefined, startTime));

		await mkdir(this.cachePath, { recursive: true });
		await this.cleanup(update.version);

		const packagePath = this.getPackagePath(update.version);
		const sha256hash = update.sha256hash!.toLowerCase();

		// A package downloaded earlier may no longer be the update, such as after its asset was replaced.
		if (await pfs.Promises.exists(packagePath) && !await checksum(packagePath, sha256hash).then(() => true, () => false)) {
			await this.unlink(packagePath);
			if (await pfs.Promises.exists(packagePath)) {
				throw new Error(`Could not remove ${packagePath}, which is not the update`);
			}
		}

		if (!await pfs.Promises.exists(packagePath)) {
			if (this.deferAutomaticDownload(update, explicit)) {
				return;
			}

			const downloadPath = `${packagePath}.tmp`;
			const requestCts = new CancellationTokenSource(token);
			try {
				const context = await this.requestService.request({ url: update.url!, callSite: 'updateService.linux.downloadUpdate' }, requestCts.token);
				if (context.res.statusCode !== undefined && (context.res.statusCode < 200 || context.res.statusCode >= 300)) {
					throw new Error(`Downloading the update failed with status ${context.res.statusCode}`);
				}

				const contentLength = context.res.headers['content-length'];
				const totalBytes = typeof contentLength === 'string' ? parseInt(contentLength, 10) : undefined;

				// Track downloaded bytes and update state at most every 500 ms
				let downloadedBytes = 0;
				let lastProgressTime = 0;
				const progressStream = transform<VSBuffer, VSBuffer>(
					context.stream,
					{
						data: data => {
							downloadedBytes += data.byteLength;
							const now = Date.now();
							if (now - lastProgressTime >= 500 && this.state.type === StateType.Downloading) {
								lastProgressTime = now;
								this.setState(State.Downloading(update, explicit, this._overwrite, downloadedBytes, totalBytes, startTime));
							}
							return data;
						}
					},
					chunks => VSBuffer.concat(chunks)
				);

				await this.fileService.writeFile(URI.file(downloadPath), progressStream);
				await checksum(downloadPath, sha256hash);
				await pfs.Promises.rename(downloadPath, packagePath, false /* no retry */);
			} catch (error) {
				requestCts.cancel(); // stop the download, such as after failing to write it
				await this.unlink(downloadPath);
				throw error;
			} finally {
				requestCts.dispose();
			}
		}

		if (token.isCancellationRequested || this.state.type !== StateType.Downloading) {
			return;
		}

		this.availableUpdate = { update, packagePath, sha256hash };
		this.setState(State.Downloaded(update, explicit, this._overwrite));
		this.setState(State.Ready(update, explicit, this._overwrite));
	}

	protected override async doDownloadUpdate(state: AvailableForDownload): Promise<void> {
		if (state.update !== this.archiveFeedUpdate && this.canInstall(state.update)) {
			// The download was deferred, such as on a metered connection: download it now.
			this.setState(State.Idle(UpdateType.Archive));
			this.doCheckForUpdates(true);
			return;
		}

		// Prefer the release page of the offered update over the generic download URL, as the
		// latter points to the latest GitHub release which may not be the update being offered
		// (e.g. pre-releases are never the "latest" release). The release page is more useful
		// than the download for installations the application can't update, such as without `pkexec`.
		const url = this.getReleasePageUrl(state.update) || this.productService.downloadUrl || state.update.url;
		if (url) {
			this.nativeHostMainService.openExternal(undefined, url);
		}

		this.setState(State.Idle(UpdateType.Archive));
	}

	protected override resumeDeferredDownload(): void {
		this.setState(State.Idle(UpdateType.Archive));
		void this.checkForUpdates(false);
	}

	private getReleasePageUrl(update: IUpdate): string | undefined {
		if (!update.url) {
			return undefined;
		}

		// https://github.com/<owner>/<repo>/releases/download/<tag>/<asset> -> https://github.com/<owner>/<repo>/releases/tag/<tag>,
		// only in the repository of the product's download page, in case the feed isn't genuine.
		const githubRepo = /^(?<repo>https:\/\/github\.com\/[^/]+\/[^/]+)\//;
		const productRepo = this.productService.downloadUrl?.match(githubRepo)?.groups?.repo;
		const match = update.url.match(/^(?<repo>https:\/\/github\.com\/[^/]+\/[^/]+)\/releases\/download\/(?<tag>.+)\/[^/]+$/);
		// The tag's path segments, such as of `release/<version>`, mustn't let a browser resolve it to another repository.
		const isSafeTag = (tag: string) => tag.split('/').every(segment => /^[\w.+-]+$/.test(segment) && segment !== '.' && segment !== '..');
		return match?.groups && match.groups.repo === productRepo && isSafeTag(match.groups.tag) ? `${match.groups.repo}/releases/tag/${match.groups.tag}` : undefined;
	}

	private getPackageExtension(): string {
		return this.install?.kind === 'deb' || this.install?.kind === 'rpm' ? this.install.kind : 'tar.gz';
	}

	private getPackagePath(version: string): string {
		return path.join(this.cachePath, `${this.productService.applicationName}-${this.productService.quality}-${process.arch}-${version}.${this.getPackageExtension()}`);
	}

	/** Removes the downloaded updates, except the one of `exceptVersion`. */
	private async cleanup(exceptVersion?: string): Promise<void> {
		const keep = exceptVersion ? path.basename(this.getPackagePath(exceptVersion)) : undefined;
		let files: string[];
		try {
			files = await readdir(this.cachePath);
		} catch {
			return;
		}
		await Promise.all(files
			.filter(file => /\.(tar\.gz|deb|rpm)(\.tmp)?$/.test(file))
			.filter(file => file !== keep)
			.map(file => this.unlink(path.join(this.cachePath, file))));
	}

	protected override async prepareToQuitAndInstall(options?: IQuitAndInstallOptions): Promise<boolean> {
		if (this.state.type !== StateType.Ready || !this.availableUpdate || !this.install || this.installer) {
			return false;
		}

		// Don't ask for administrator rights when the user didn't ask for the restart.
		if (options?.unattended && this.install.needsElevation) {
			return false;
		}

		const { update, explicit } = this.state;
		this.setState(State.Updating(update, explicit));

		let outcome: InstallerOutcome;
		try {
			outcome = await this.startInstaller(this.install, this.availableUpdate);
		} catch (error) {
			outcome = { type: 'failed', message: error instanceof Error ? error.message : String(error) };
		}

		if (this.getStateType() !== StateType.Updating) {
			// Updates were disabled meanwhile. Stop the installer if it started after they were.
			await this.stopInstaller();
			return false;
		}

		switch (outcome.type) {
			case 'staged':
				this.setState(State.Ready(update, explicit, this._overwrite));
				return true;

			case 'dismissed':
				this.logService.info('update#prepareToQuitAndInstall - the user did not allow installing the update');
				this.installer = undefined;
				this.setState(State.Ready(update, explicit, this._overwrite));
				return false;

			case 'failed':
				this.logService.error(`update#prepareToQuitAndInstall - failed to prepare the update: ${outcome.message}`);
				this.telemetryService.publicLog2<UpdateErrorEvent, UpdateErrorClassification>('update:error', { messageHash: String(hash(outcome.message)), state: StateType.Updating });
				this.installer = undefined;
				const packagePath = this.availableUpdate.packagePath;
				this.availableUpdate = undefined;
				// Without elevation, the update is offered from its release page instead.
				this.setState(this.elevationFailed ? State.AvailableForDownload(update) : State.Idle(UpdateType.Archive, outcome.message));
				// Download the update again next time, in case the downloaded one is damaged.
				await this.unlink(packagePath);
				return false;
		}
	}

	/**
	 * Starts the installer, which asks for administrator rights if the installation needs them, and
	 * extracts the update next to the installation. It waits for the application to quit to replace
	 * the installation with it, and relaunches the application.
	 */
	private async startInstaller(install: ILinuxInstall, availableUpdate: IAvailableUpdate): Promise<InstallerOutcome> {
		const id = `${process.pid}-${++this.installerAttempts}`;
		const logPath = this.getInstallerLogPath(id);
		const cancelPath = this.getInstallerCancelPath(id);
		await mkdir(this.cachePath, { recursive: true });
		await this.unlink(cancelPath);
		await writeFile(logPath, '');

		// Don't start the installer if updates were disabled meanwhile, which found no installer to stop.
		if (this.getStateType() !== StateType.Updating) {
			return { type: 'failed', message: 'Installing the update was cancelled' };
		}

		const elevate = install.needsElevation;
		const env = { ...process.env };
		delete env['ELECTRON_RUN_AS_NODE'];
		delete env['ELECTRON_NO_ATTACH_CONSOLE'];
		// The relaunch runs from the home folder, where a relative portable folder would lead elsewhere.
		if (env['VSCODE_PORTABLE']) {
			env['VSCODE_PORTABLE'] = path.resolve(env['VSCODE_PORTABLE']);
		}

		const child = spawn('/bin/sh', [
			'-c', LINUX_INSTALL_LAUNCHER_SCRIPT, 'sh',
			logPath,
			cancelPath,
			elevate ? '1' : '0',
			install.pkexec ?? '',
			LINUX_INSTALL_SCRIPT,
			String(process.pid),
			install.kind,
			availableUpdate.packagePath,
			availableUpdate.sha256hash,
			install.installDir,
			install.packageName ?? '',
			install.executable,
			...getPosixRelaunchArguments(this.environmentMainService.args, process.argv),
		], {
			detached: true,
			stdio: 'ignore',
			cwd: homedir(),
			env,
		});
		child.unref();

		let exitedEarly: Error | undefined;
		const exited = new Promise<void>(resolve => {
			child.once('exit', () => resolve());
			child.once('error', error => {
				exitedEarly = error;
				resolve();
			});
		});

		this.installer = { process: child, logPath, cancelPath, exited };
		this.logService.info('update#startInstaller - started the installer', { elevate, installDir: install.installDir });

		let hasExited = false;
		exited.then(() => hasExited = true);

		while (this.installer?.process === child) {
			const log = parseInstallerLog(await readFile(logPath, 'utf8').catch(() => ''));

			if (log.staged) {
				return { type: 'staged' };
			}

			if (log.exitCode !== undefined) {
				if (!log.started && elevate && log.exitCode === PKEXEC_DISMISSED) {
					return { type: 'dismissed' };
				}
				if (!log.started && elevate) {
					this.elevationFailed = true;
				}
				return {
					type: 'failed',
					message: log.error ?? (log.started || !elevate
						? `Installing the update failed with exit code ${log.exitCode}`
						: `Could not get administrator rights to install the update in ${install.installDir}`),
				};
			}

			if (hasExited) {
				// The launcher exits only after writing the exit code, so read the log once more.
				const finalLog = parseInstallerLog(await readFile(logPath, 'utf8').catch(() => ''));
				if (finalLog.staged || finalLog.exitCode !== undefined) {
					continue;
				}
				return { type: 'failed', message: exitedEarly?.message ?? 'The installer of the update quit unexpectedly' };
			}

			await timeout(200);
		}

		return { type: 'failed', message: 'Installing the update was cancelled' };
	}

	/** Stops the installer before it replaced the installation, which removes the update it extracted. */
	private async stopInstaller(): Promise<void> {
		const installer = this.installer;
		if (!installer) {
			return;
		}
		this.installer = undefined;

		try {
			await writeFile(installer.cancelPath, 'cancel');
		} catch (error) {
			this.logService.warn('update#stopInstaller - failed to write the cancel file', error);
		}

		// The installer may still wait for administrator rights, so it would never see the cancel file.
		const log = parseInstallerLog(await readFile(installer.logPath, 'utf8').catch(() => ''));
		if (!log.started && installer.process.pid && installer.process.exitCode === null) {
			try {
				process.kill(-installer.process.pid, 'SIGTERM');
			} catch (error) {
				this.logService.trace('update#stopInstaller - failed to stop the installer', error);
			}
		}

		// Keep the cancel file while the installer runs, which reads it once it prepared the update.
		const exited = await Promise.race([installer.exited.then(() => true), timeout(30 * 1000).then(() => false)]);
		if (exited) {
			await this.unlink(installer.logPath);
			await this.unlink(installer.cancelPath);
		}
	}

	protected override onQuitAndInstallAborted(): void {
		this.logService.info('update#onQuitAndInstallAborted - stopping the installer');
		this.stopInstaller().catch(error => this.logService.error('update#onQuitAndInstallAborted - failed to stop the installer', error));
	}

	protected override doQuitAndInstall(): void {
		// The installer started before quitting, and replaces the installation once this process exited.
		this.logService.trace('update#doQuitAndInstall(): the installer installs the update once the application quit');
	}

	protected override async cancelUpdate(): Promise<void> {
		// Abort an in-flight check/download so it never reaches the installer.
		const hadInFlightCheck = !!this.checkCancellationTokenSource;
		this.checkCancellationTokenSource?.dispose(true);
		this.checkCancellationTokenSource = undefined;

		if (hadInFlightCheck) {
			try {
				await this.checkPromise;
			} catch {
				// the chain swallows its own errors; ignore
			}
		}

		await this.cancelPendingUpdate();
	}

	protected override async cancelPendingUpdate(): Promise<void> {
		await this.stopInstaller();
		this.availableUpdate = undefined;
	}

	private async unlink(filePath: string): Promise<void> {
		try {
			await unlink(filePath);
		} catch (error) {
			if ((error as NodeJS.ErrnoException)?.code !== 'ENOENT') {
				this.logService.warn(`update#unlink: failed to unlink ${path.basename(filePath)}`, error);
			}
		}
	}
}
