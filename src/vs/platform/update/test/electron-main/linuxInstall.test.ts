/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import assert from 'assert';
import { ensureNoDisposablesAreLeakedInTestSuite } from '../../../../base/test/common/utils.js';
import { NativeParsedArgs } from '../../../environment/common/argv.js';
import { IProductService } from '../../../product/common/productService.js';
import { fillLinuxDesktopTemplate, getGeneratedForExecutable, quoteDesktopExecArgument } from '../../electron-main/linuxInstall.js';
import { getPosixRelaunchArguments } from '../../electron-main/updateRelaunchArguments.js';
import { parseInstallerLog } from '../../electron-main/linuxInstallerLog.js';

suite('LinuxUpdateService - installations', () => {

	ensureNoDisposablesAreLeakedInTestSuite();

	const productService = {
		nameLong: 'Unbroken Code',
		nameShort: 'Unbroken Code',
		applicationName: 'uc',
		linuxDesktopName: 'se.unbroken.UnbrokenCode',
		urlProtocol: 'unbroken-code',
	} as IProductService;

	test('quoteDesktopExecArgument', () => {
		assert.strictEqual(quoteDesktopExecArgument('/usr/local/App/uc'), '/usr/local/App/uc');
		assert.strictEqual(quoteDesktopExecArgument('/home/me/My Apps/uc'), '"/home/me/My Apps/uc"');
		assert.strictEqual(quoteDesktopExecArgument('/opt/100%/uc'), '/opt/100%%/uc');
		// Quoted for the Exec key with backslashes before `$`, then each backslash escaped as a string value.
		assert.strictEqual(quoteDesktopExecArgument('/opt/a$b/uc'), '"/opt/a\\\\$b/uc"');
	});

	test('fillLinuxDesktopTemplate fills the template and marks the file', () => {
		const template = [
			'[Desktop Entry]',
			'Name=@@NAME_LONG@@',
			'Exec=@@EXEC@@ %F',
			'Icon=@@ICON@@',
			'StartupWMClass=@@DESKTOP_NAME@@',
			'MimeType=application/x-@@NAME@@-workspace;',
			'',
			'[Desktop Action new-empty-window]',
			'Exec=@@EXEC@@ --new-window %F',
		].join('\n');
		const executable = '/home/me/My Apps/uc';

		const content = fillLinuxDesktopTemplate(template, productService, { executable }, '/home/me/My Apps/resources/app/resources/linux/code.png');

		assert.strictEqual(content, [
			'[Desktop Entry]',
			'X-Archive-Install-Executable=/home/me/My Apps/uc',
			'Name=Unbroken Code',
			'Exec="/home/me/My Apps/uc" %F',
			'Icon=/home/me/My Apps/resources/app/resources/linux/code.png',
			'StartupWMClass=se.unbroken.UnbrokenCode',
			'MimeType=application/x-uc-workspace;',
			'',
			'[Desktop Action new-empty-window]',
			'Exec="/home/me/My Apps/uc" --new-window %F',
			'',
		].join('\n'));
		assert.strictEqual(getGeneratedForExecutable(content), executable);
		assert.strictEqual(getGeneratedForExecutable('[Desktop Entry]\nName=Unbroken Code\n'), undefined);
	});

	test('getGeneratedForExecutable reads back escaped paths', () => {
		const executable = '/opt/back\\slash/uc';
		const content = fillLinuxDesktopTemplate('[Desktop Entry]\nExec=@@EXEC@@\n', productService, { executable }, '/icon.png');
		assert.strictEqual(getGeneratedForExecutable(content), executable);
	});

	test('parseInstallerLog', () => {
		assert.deepStrictEqual(parseInstallerLog(''), { started: false, staged: false, done: false, cancelled: false, error: undefined, exitCode: undefined });
		assert.deepStrictEqual(parseInstallerLog('exit 126\n'), { started: false, staged: false, done: false, cancelled: false, error: undefined, exitCode: 126 });
		assert.deepStrictEqual(parseInstallerLog('status: started\nstatus: staged\n'), { started: true, staged: true, done: false, cancelled: false, error: undefined, exitCode: undefined });
		assert.deepStrictEqual(parseInstallerLog('status: started\nerror: The downloaded update is damaged\nexit 1\n'), { started: true, staged: false, done: false, cancelled: false, error: 'The downloaded update is damaged', exitCode: 1 });
		assert.deepStrictEqual(parseInstallerLog('status: started\nstatus: staged\nstatus: done\nexit 0\n'), { started: true, staged: true, done: true, cancelled: false, error: undefined, exitCode: 0 });
	});

	test('parseInstallerLog ignores the output of package managers', () => {
		const log = [
			'status: started',
			'status: staged',
			'Reading package lists... Done',
			'done',
			'error: Failed dependencies:',
			'error: apt-get could not install the update',
			'exit 1',
		].join('\n');
		assert.deepStrictEqual(parseInstallerLog(log), { started: true, staged: true, done: false, cancelled: false, error: 'apt-get could not install the update', exitCode: 1 });
	});

	test('getPosixRelaunchArguments resolves paths against the working directory', () => {
		const args = { _: [], 'user-data-dir': 'data', 'extensions-dir': '/abs/ext', 'disable-gpu': true } as Partial<NativeParsedArgs> as NativeParsedArgs;
		assert.deepStrictEqual(getPosixRelaunchArguments(args, ['--no-sandbox', '--', '--no-proxy-server'], '/home/me'), [
			'--user-data-dir=/home/me/data',
			'--extensions-dir=/abs/ext',
			'--disable-gpu',
			'--no-sandbox',
		]);
	});
});
