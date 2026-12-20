/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

/** What the Linux installer (`LINUX_INSTALL_SCRIPT` and its launcher) wrote to its log. */
export interface IInstallerLog {
	readonly started: boolean;
	readonly staged: boolean;
	readonly done: boolean;
	readonly cancelled: boolean;
	readonly error: string | undefined;
	readonly exitCode: number | undefined;
}

export function parseInstallerLog(log: string): IInstallerLog {
	const lines = log.split('\n').map(line => line.trim());
	const errors = lines.filter(line => line.startsWith('error: ')).map(line => line.slice('error: '.length));
	const exitLine = lines.find(line => /^exit \d+$/.test(line));
	return {
		started: lines.includes('status: started'),
		staged: lines.includes('status: staged'),
		done: lines.includes('status: done'),
		cancelled: lines.includes('status: cancelled'),
		error: errors.at(-1),
		exitCode: exitLine ? parseInt(exitLine.slice('exit '.length), 10) : undefined,
	};
}
