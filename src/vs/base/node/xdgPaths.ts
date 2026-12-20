/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { homedir } from 'os';
import { isAbsolute, join } from '../common/path.js';

/**
 * The base directories of the XDG Base Directory Specification, which an unset, empty or relative
 * variable leaves at its default.
 */

/** `$XDG_DATA_HOME`, by default `~/.local/share`, where the user's own applications and MIME types are. */
export function getXdgDataHome(env: NodeJS.ProcessEnv = process.env, home: string = homedir()): string {
	const dataHome = env['XDG_DATA_HOME'];
	return dataHome && isAbsolute(dataHome) ? dataHome : join(home, '.local', 'share');
}

/** `$XDG_DATA_DIRS`, by default `/usr/local/share` and `/usr/share`, where the system's applications and MIME types are. */
export function getXdgDataDirs(env: NodeJS.ProcessEnv = process.env): string[] {
	const dataDirs = (env['XDG_DATA_DIRS'] ?? '').split(':').filter(dir => isAbsolute(dir));
	return dataDirs.length ? dataDirs : ['/usr/local/share', '/usr/share'];
}

/** `$XDG_CACHE_HOME`, by default `~/.cache`. */
export function getXdgCacheHome(env: NodeJS.ProcessEnv = process.env, home: string = homedir()): string {
	const cacheHome = env['XDG_CACHE_HOME'];
	return cacheHome && isAbsolute(cacheHome) ? cacheHome : join(home, '.cache');
}
