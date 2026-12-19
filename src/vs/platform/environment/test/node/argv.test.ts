/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import assert from 'assert';
import { ensureNoDisposablesAreLeakedInTestSuite } from '../../../../base/test/common/utils.js';
import { formatOptions, Option, OptionDescriptions, Subcommand, parseArgs, ErrorReporter } from '../../node/argv.js';
import { addArg, getEnvironmentForWindow, isLaunchedFromCliWithShellEnvironment, markCliShellEnvironment } from '../../node/argvHelper.js';
import { IProcessEnvironment, OperatingSystem } from '../../../../base/common/platform.js';

function o(description: string, type: 'boolean' | 'string' | 'string[]' = 'string'): Option<any> {
	return {
		description, type
	};
}
function c(description: string, options: OptionDescriptions<any>): Subcommand<any> {
	return {
		description, type: 'subcommand', options
	};
}

suite('formatOptions', () => {

	test('Text should display small columns correctly', () => {
		assert.deepStrictEqual(
			formatOptions({
				'add': o('bar')
			}, 80),
			['  --add        bar']
		);
		assert.deepStrictEqual(
			formatOptions({
				'add': o('bar'),
				'wait': o('ba'),
				'trace': o('b')
			}, 80),
			[
				'  --add        bar',
				'  --wait       ba',
				'  --trace      b'
			]);
	});

	test('Text should wrap', () => {
		assert.deepStrictEqual(
			formatOptions({
				// eslint-disable-next-line local/code-no-any-casts
				'add': o((<any>'bar ').repeat(9))
			}, 40),
			[
				'  --add        bar bar bar bar bar bar',
				'               bar bar bar'
			]);
	});

	test('Text should revert to the condensed view when the terminal is too narrow', () => {
		assert.deepStrictEqual(
			formatOptions({
				// eslint-disable-next-line local/code-no-any-casts
				'add': o((<any>'bar ').repeat(9))
			}, 30),
			[
				'  --add',
				'      bar bar bar bar bar bar bar bar bar '
			]);
	});

	test('addArg', () => {
		assert.deepStrictEqual(addArg([], 'foo'), ['foo']);
		assert.deepStrictEqual(addArg([], 'foo', 'bar'), ['foo', 'bar']);
		assert.deepStrictEqual(addArg(['foo'], 'bar'), ['foo', 'bar']);
		assert.deepStrictEqual(addArg(['--wait'], 'bar'), ['--wait', 'bar']);
		assert.deepStrictEqual(addArg(['--wait', '--', '--foo'], 'bar'), ['--wait', 'bar', '--', '--foo']);
		assert.deepStrictEqual(addArg(['--', '--foo'], 'bar'), ['bar', '--', '--foo']);
	});

	test('subcommands', () => {
		assert.deepStrictEqual(
			formatOptions({
				'testcmd': c('A test command', { add: o('A test command option') })
			}, 30),
			[
				'  --testcmd',
				'      A test command'
			]);
	});

	ensureNoDisposablesAreLeakedInTestSuite();
});

suite('parseArgs', () => {
	function newErrorReporter(result: string[] = [], command = ''): ErrorReporter & { result: string[] } {
		const commandPrefix = command ? command + '-' : '';
		return {
			onDeprecatedOption: (deprecatedId) => result.push(`${commandPrefix}onDeprecatedOption ${deprecatedId}`),
			onUnknownOption: (id) => result.push(`${commandPrefix}onUnknownOption ${id}`),
			onEmptyValue: (id) => result.push(`${commandPrefix}onEmptyValue ${id}`),
			onMultipleValues: (id, usedValue) => result.push(`${commandPrefix}onMultipleValues ${id} ${usedValue}`),
			getSubcommandReporter: (c) => newErrorReporter(result, commandPrefix + c),
			result
		};
	}

	function assertParse<T>(options: OptionDescriptions<T>, input: string[], expected: T, expectedErrors: string[]) {
		const errorReporter = newErrorReporter();
		assert.deepStrictEqual(parseArgs(input, options, errorReporter), expected);
		assert.deepStrictEqual(errorReporter.result, expectedErrors);
	}

	test('--no-KEY with boolean no-KEY and string KEY does not trigger empty value error', () => {
		// Regression test for https://github.com/microsoft/vscode/issues/199664
		// '--no-proxy-server' should set 'no-proxy-server=true' without triggering
		// an empty value error for 'proxy-server'
		interface TestArgs {
			'no-proxy-server'?: boolean;
			'proxy-server'?: string;
			_: string[];
		}
		const options = {
			'no-proxy-server': { type: 'boolean' as const },
			'proxy-server': { type: 'string' as const },
			_: { type: 'string[]' as const }
		} as OptionDescriptions<TestArgs>;

		assertParse(options, ['--no-proxy-server'], { 'no-proxy-server': true, _: [] }, []);
		assertParse(options, ['--proxy-server=http://proxy.example.com:8080'], { 'no-proxy-server': false, 'proxy-server': 'http://proxy.example.com:8080', _: [] }, []);
		assertParse(options, ['--no-proxy-server', '--proxy-server=http://proxy.example.com:8080'], { 'no-proxy-server': true, 'proxy-server': 'http://proxy.example.com:8080', _: [] }, []);
		assertParse(options, [], { 'no-proxy-server': false, _: [] }, []);
	});

	test('--no-KEY with boolean no-KEY correctly sets the value to true', () => {
		interface TestArgs {
			'no-foo'?: boolean;
			_: string[];
		}
		const options = {
			'no-foo': { type: 'boolean' as const },
			_: { type: 'string[]' as const }
		} as OptionDescriptions<TestArgs>;

		assertParse(options, ['--no-foo'], { 'no-foo': true, _: [] }, []);
		assertParse(options, [], { 'no-foo': false, _: [] }, []);
	});

	test('subcommands', () => {

		interface TestArgs1 {
			testcmd?: {
				testArg?: string;
				_: string[];
			};
			_: string[];
		}

		const options1 = {
			'testcmd': c('A test command', {
				testArg: o('A test command option'),
				_: { type: 'string[]' }
			}),
			_: { type: 'string[]' }
		} as OptionDescriptions<TestArgs1>;
		assertParse(
			options1,
			['testcmd', '--testArg=foo'],
			{ testcmd: { testArg: 'foo', '_': [] }, '_': [] },
			[]
		);
		assertParse(
			options1,
			['testcmd', '--testArg=foo', '--testX'],
			{ testcmd: { testArg: 'foo', '_': [] }, '_': [] },
			['testcmd-onUnknownOption testX']
		);

		assertParse(
			options1,
			['--testArg=foo', 'testcmd', '--testX'],
			{ testcmd: { testArg: 'foo', '_': [] }, '_': [] },
			['testcmd-onUnknownOption testX']
		);

		assertParse(
			options1,
			['--testArg=foo', 'testcmd'],
			{ testcmd: { testArg: 'foo', '_': [] }, '_': [] },
			[]
		);

		assertParse(
			options1,
			['--testArg', 'foo', 'testcmd'],
			{ testcmd: { testArg: 'foo', '_': [] }, '_': [] },
			[]
		);

		interface TestArgs2 {
			testcmd?: {
				testArg?: string;
				testX?: boolean;
				_: string[];
			};
			testX?: boolean;
			_: string[];
		}

		const options2 = {
			'testcmd': c('A test command', {
				testArg: o('A test command option')
			}),
			testX: { type: 'boolean', global: true, description: '' },
			_: { type: 'string[]' }
		} as OptionDescriptions<TestArgs2>;
		assertParse(
			options2,
			['testcmd', '--testArg=foo', '--testX'],
			{ testcmd: { testArg: 'foo', testX: true, '_': [] }, '_': [] },
			[]
		);
	});

	ensureNoDisposablesAreLeakedInTestSuite();
});

suite('CLI shell environment', () => {

	/**
	 * Runs a CLI with the given environment, and returns whether the app takes that
	 * environment to hold the shell environment and what it passes on to a window.
	 */
	function launch(env: IProcessEnvironment, options: { hasTerminal?: boolean; preserveEnv?: boolean; forceDisableUserEnv?: boolean; os?: OperatingSystem } = {}) {
		const cliEnv: IProcessEnvironment = { VSCODE_CLI: '1', PATH: '/usr/bin:/bin', ...env };
		markCliShellEnvironment(cliEnv, !!options.hasTerminal, !!(options.preserveEnv || options.forceDisableUserEnv), options.os ?? OperatingSystem.Macintosh);
		const windowEnv = getEnvironmentForWindow(cliEnv, !!options.preserveEnv);
		return { hasShellEnvironment: isLaunchedFromCliWithShellEnvironment(cliEnv), windowEnv: windowEnv === cliEnv ? 'all' : windowEnv };
	}

	test('only a CLI without a terminal on macOS or Linux lacks the shell environment', () => {
		const all = { hasShellEnvironment: true, windowEnv: 'all' };
		const withoutShellEnvironment = { hasShellEnvironment: false, windowEnv: 'all' };

		// The app merges a window's environment over the environment of the running instance
		const runningGuiInstanceEnv: IProcessEnvironment = { VSCODE_CLI: '1' };
		markCliShellEnvironment(runningGuiInstanceEnv, false, false, OperatingSystem.Macintosh);
		const terminalWindowEnv: IProcessEnvironment = { VSCODE_CLI: '1' };
		markCliShellEnvironment(terminalWindowEnv, true, false, OperatingSystem.Macintosh);

		assert.deepStrictEqual({
			terminal: launch({ TERM: 'xterm-256color' }, { hasTerminal: true }),
			terminalWithoutTerm: launch({}, { hasTerminal: true }),
			pipedWithTerm: launch({ TERM: 'xterm-256color' }, { os: OperatingSystem.Linux }),
			guiApp: launch({}),
			guiAppWithDumbTerm: launch({ TERM: 'dumb' }, { os: OperatingSystem.Linux }),
			guiAppWithPreserveEnv: launch({}, { preserveEnv: true }),
			guiAppWithForceDisableUserEnv: launch({}, { forceDisableUserEnv: true }),
			shellStartupFileWhileResolving: launch({ VSCODE_RESOLVING_ENVIRONMENT: '1' }),
			guiAppOnWindows: launch({}, { os: OperatingSystem.Windows }),
			terminalInheritingMarker: launch({ VSCODE_CLI_WITHOUT_SHELL_ENV: '1' }, { hasTerminal: true }),
			terminalOverRunningGuiInstance: isLaunchedFromCliWithShellEnvironment({ ...runningGuiInstanceEnv, ...terminalWindowEnv }),
			launcherWithoutMarkerOverRunningGuiInstance: isLaunchedFromCliWithShellEnvironment({ ...runningGuiInstanceEnv, ...getEnvironmentForWindow({ VSCODE_CLI: '1' }, false) }),
			preserveEnvWithoutCliOverRunningGuiInstance: isLaunchedFromCliWithShellEnvironment({ ...runningGuiInstanceEnv, ...getEnvironmentForWindow({ PATH: '/custom/bin' }, true) }),
			desktop: getEnvironmentForWindow({ PATH: '/usr/bin:/bin' }, false),
			notCli: isLaunchedFromCliWithShellEnvironment({ TERM: 'xterm-256color' }),
		}, {
			terminal: all,
			terminalWithoutTerm: all,
			pipedWithTerm: all,
			guiApp: withoutShellEnvironment,
			guiAppWithDumbTerm: withoutShellEnvironment,
			guiAppWithPreserveEnv: all,
			guiAppWithForceDisableUserEnv: all,
			shellStartupFileWhileResolving: all,
			guiAppOnWindows: all,
			terminalInheritingMarker: all,
			terminalOverRunningGuiInstance: true,
			launcherWithoutMarkerOverRunningGuiInstance: true,
			preserveEnvWithoutCliOverRunningGuiInstance: true,
			desktop: undefined,
			notCli: false,
		});
	});

	ensureNoDisposablesAreLeakedInTestSuite();
});
