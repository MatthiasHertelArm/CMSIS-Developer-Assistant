/**
 * Copyright 2026 Arm Limited
 *
 * Licensed under the Apache License, Version 2.0 (the "License");
 * you may not use this file except in compliance with the License.
 * You may obtain a copy of the License at
 *
 *     https://www.apache.org/licenses/LICENSE-2.0
 *
 * Unless required by applicable law or agreed to in writing, software
 * distributed under the License is distributed on an "AS IS" BASIS,
 * WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
 * See the License for the specific language governing permissions and
 * limitations under the License.
 */

import * as assert from 'assert';
import { CmsisJobTracker } from '../cmsisJobTracker';
import {
    commandLineMatches,
    OUTPUT_KEPT_CHARS,
    outputData,
    renderOutput,
    RESULT_CHARS,
    RESULT_LINES,
    TerminalOutput,
    terminalLines,
} from '../core/runOutput';
import { flashFailedHint, idleStatus, jobResult, loadWarnings, sessionTaskLine, stopConsequences } from '../handler/jobText';
import {
    attachRunOutput,
    KEPT_RESULTS,
    KEPT_RUNS,
    MATCH_WINDOW_MS,
    OUTPUT_SETTLE_MS,
    RunOutputCapture,
    runOutputOf,
    runOutputsOf,
    ShellExecutionLike,
    ShellExecutionSource,
    TASK_RESULT_SETTLE_MS,
} from '../runOutputCapture';
import { ToolError } from '../core/toolResult';
import { logger } from '../utils/logger';
import type { ExecutionLike } from '../cmsisJobTracker';
import { FakeShell, FakeTasks, FixtureTask, ManualClock, settle } from './cmsisTaskFixtures';

/**
 * The output of CMSIS Run tasks (#134): what a terminal received turned into
 * the lines a reader sees, kept within a limit and shown in a reply; and the
 * capture that pairs a terminal's command, as VS Code reports it, with the
 * CMSIS Run the tracker sees, over fake shell executions and a hand-moved
 * clock.
 */

/** What the stand-in model of a local VS Code 1.146 run printed: ANSI colour, CRLF, CR CRLF, the EOT byte. */
const FVP_OUTPUT = 'telnetterminal0: Listening for serial connection on port 5000\r\n\x1b[32mBoot\x1b[0m\r\r\nTest 1: ok\r\nTest 2: ok\r\n'
    + 'Test_result: PASS\r\n\x04\r\nInfo: Simulation is stopping. Reason: EOT received.\r\n';
const FVP_WORDS = ['FVP_Corstone_SSE-300', '-f', 'fvp_config.txt', '-a', 'out/Blinky/SSE-300-MPS3/Debug/Blinky.axf'];
/** The command line VS Code reports for that shell task. */
const FVP_COMMAND_LINE = FVP_WORDS.join(' ');

const runTask = (words: readonly string[]): FixtureTask => ({
    name: 'CMSIS Run', source: 'Workspace', definition: { type: 'shell' }, execution: { command: words[0], args: words.slice(1) },
});

suite('CMSIS Run output', () => {

    suite('terminalLines', () => {
        test('escape sequences, the EOT byte and other controls go; CRLF and CR CRLF are one break', () => {
            assert.deepStrictEqual(terminalLines(FVP_OUTPUT), [
                'telnetterminal0: Listening for serial connection on port 5000', 'Boot', 'Test 1: ok', 'Test 2: ok', 'Test_result: PASS', '',
                'Info: Simulation is stopping. Reason: EOT received.',
            ]);
        });

        test('OSC strings (a window title, shell integration), cursor moves, a line a carriage return rewrote, a last line without its break', () => {
            const raw = '\x1b]0;FVP\x07\x1b]633;C\x07\x1b[?25l\x1b[2K\x1b[1;1HProgress 10%\rProgress 100%\r\nDone\x1b(B\tok\x07\nlast';
            assert.deepStrictEqual(terminalLines(raw), ['Progress 100%', 'Done\tok', 'last']);
        });

        test('a sequence cut at the end of the data is left out, not shown half', () => {
            assert.deepStrictEqual(terminalLines('one\r\ntwo\x1b[3'), ['one', 'two3'], 'a CSI without its final byte stays visible as text');
            assert.deepStrictEqual(terminalLines('one\r\ntwo\x1b]633;E;cmd'), ['one', 'two']);
            assert.deepStrictEqual(terminalLines('one\x1b'), ['one']);
            assert.deepStrictEqual(terminalLines(''), []);
        });
    });

    suite('TerminalOutput', () => {
        test('counts what arrived, keeps the last of it, and leaves out the cut line once data was dropped', () => {
            const output = new TerminalOutput();
            output.append('');
            assert.deepStrictEqual(output.view(10, 1_000), { lines: [], totalLines: 0, receivedChars: 0, droppedChars: 0, complete: false });
            const line = `${'x'.repeat(99)}\n`;
            const count = Math.ceil((OUTPUT_KEPT_CHARS * 2) / line.length);
            for (let index = 0; index < count; index++) {
                output.append(line);
            }
            output.append('tail without a break');
            const view = output.view(3, 1_000);
            assert.strictEqual(view.receivedChars, count * line.length + 20);
            assert.strictEqual(view.droppedChars, view.receivedChars - OUTPUT_KEPT_CHARS);
            assert.strictEqual(view.totalLines, count + 1);
            assert.deepStrictEqual(view.lines.slice(-1), ['tail without a break']);
            assert.strictEqual(view.lines.length, 3);
            assert.strictEqual(view.complete, false);
            output.finish();
            assert.strictEqual(output.complete, true);
        });

        test('the view fits its line and character limits, keeps at least the last line, and clips a long one', () => {
            const output = new TerminalOutput();
            output.append(Array.from({ length: 100 }, (_, index) => `line ${index}`).join('\r\n'));
            const shown = output.view(RESULT_LINES, RESULT_CHARS);
            assert.strictEqual(shown.lines.length, RESULT_LINES);
            assert.strictEqual(shown.lines[shown.lines.length - 1], 'line 99');
            assert.strictEqual(output.view(10, 20).lines.join('\n').length <= 20, true);
            const long = new TerminalOutput();
            long.append('y'.repeat(5_000));
            const clipped = long.view(5, 50).lines;
            assert.strictEqual(clipped.length, 1, 'one line is shown even when it alone is over the limit');
            assert.ok(clipped[0].startsWith('yyy') && clipped[0].endsWith('… (+4700 chars)'), clipped[0]);
        });
    });

    suite('the reply block', () => {
        test('which lines these are: all, the last of more, so far, or possibly incomplete; and the data', () => {
            const output = new TerminalOutput();
            output.append(FVP_OUTPUT);
            output.finish();
            assert.strictEqual(renderOutput('CMSIS Run', output.view(RESULT_LINES, RESULT_CHARS), false),
                'Output of \'CMSIS Run\' (7 lines):\ntelnetterminal0: Listening for serial connection on port 5000\nBoot\nTest 1: ok\nTest 2: ok\n'
                + 'Test_result: PASS\n\nInfo: Simulation is stopping. Reason: EOT received.');
            assert.ok(renderOutput('CMSIS Run', output.view(2, RESULT_CHARS), false).startsWith('Output of \'CMSIS Run\' (the last 2 of 7 lines):\n\nInfo:'));
            const live = new TerminalOutput();
            live.append('Booting\r\n');
            assert.strictEqual(renderOutput('CMSIS Run', live.view(5, 100), true), 'Output of \'CMSIS Run\' so far (1 line):\nBooting');
            assert.strictEqual(renderOutput('CMSIS Run', live.view(5, 100), false),
                'Output of \'CMSIS Run\' (1 line; VS Code reported no end of it, so the last lines may be missing):\nBooting');
            assert.strictEqual(renderOutput('CMSIS Run', new TerminalOutput().view(5, 100), true), '\'CMSIS Run\' has printed nothing yet.');
            const silent = new TerminalOutput();
            silent.finish();
            assert.strictEqual(renderOutput('CMSIS Run', silent.view(5, 100), false), '\'CMSIS Run\' printed nothing.');
            assert.deepStrictEqual(outputData('CMSIS Run', live.view(5, 100)),
                { task: 'CMSIS Run', shownLines: 1, totalLines: 1, receivedChars: 9, droppedChars: 0, complete: false });
        });

        test('dropped data is named in kB', () => {
            const output = new TerminalOutput();
            output.append(`${'z'.repeat(OUTPUT_KEPT_CHARS + 12 * 1024)}\nend\n`);
            output.finish();
            assert.strictEqual(renderOutput('CMSIS Run', output.view(1, 100), false), 'Output of \'CMSIS Run\' (the last 1 of 2 lines; the first 12 kB were not kept):\nend');
        });
    });

    suite('commandLineMatches', () => {
        test('a shell task\'s command line, quoted for its shell, and a process task\'s after VS Code\'s "Executing task:" text', () => {
            assert.ok(commandLineMatches(FVP_COMMAND_LINE, FVP_WORDS));
            assert.ok(commandLineMatches('"C:\\Arm FVP\\FVP_MPS2_Cortex-M3.exe" -f "C:\\w\\fvp config.txt"', ['C:\\Arm FVP\\FVP_MPS2_Cortex-M3.exe', '-f', 'C:\\w\\fvp config.txt']));
            assert.ok(commandLineMatches('/opt/fvp/FVP_x -f my\\ config.txt', ['/opt/fvp/FVP_x', '-f', 'my config.txt']), 'a space escaped for bash');
            assert.ok(commandLineMatches(' *  Executing task: ./FVP_Fake_Model -f fvp_config.txt ', ['./FVP_Fake_Model', '-f', 'fvp_config.txt']));
        });

        test('a VS Code variable in a word matches what VS Code resolved it to', () => {
            assert.ok(commandLineMatches('pyocd gdbserver --cbuild-run /w/out/Blinky+F401.cbuild-run.yml --quiet',
                ['pyocd', 'gdbserver', '--cbuild-run', '${command:cmsis-csolution.getCbuildRunFile}', '--quiet']));
        });

        test('another command, a longer program name or no words do not match', () => {
            assert.ok(!commandLineMatches('FVP_Corstone_SSE-300 -f other.txt', FVP_WORDS));
            assert.ok(!commandLineMatches('FVP_Corstone_SSE-300_Ethos-U55 -f fvp_config.txt', ['FVP_Corstone_SSE-300', '-f', 'fvp_config.txt']));
            assert.ok(!commandLineMatches('ls -la', ['ls']), 'a word must stand alone: "ls -la" is not "ls"');
            assert.ok(!commandLineMatches(FVP_COMMAND_LINE, []));
            assert.ok(!commandLineMatches('', FVP_WORDS));
        });
    });

    suite('RunOutputCapture', () => {
        function world(): { tasks: FakeTasks; clock: ManualClock; tracker: CmsisJobTracker; shell: FakeShell; capture: RunOutputCapture } {
            const tasks = new FakeTasks();
            const clock = new ManualClock(1_000);
            const tracker = new CmsisJobTracker(tasks, clock);
            const shell = new FakeShell();
            return { tasks, clock, tracker, shell, capture: new RunOutputCapture(tracker, shell, clock) };
        }

        test('the terminal command that starts just before its CMSIS Run is its output, to the end of its stream', async () => {
            const { tasks, tracker, shell, capture } = world();
            const command = shell.start(FVP_COMMAND_LINE);
            const run = tasks.start(tasks.execution(runTask(FVP_WORDS)));
            const key = tracker.liveExecutions()[0].key;
            command.write(FVP_OUTPUT);
            await settle();
            assert.strictEqual(capture.outputOf(key)?.view(RESULT_LINES, RESULT_CHARS).lines[4], 'Test_result: PASS');
            tasks.finish(run, 0);
            const waited = capture.whenComplete(key, 1_000);
            command.write('late line\r\n');
            command.end();
            await waited;
            const view = capture.outputOf(key)?.view(RESULT_LINES, RESULT_CHARS);
            assert.strictEqual(view?.complete, true);
            assert.strictEqual(view?.lines[view.lines.length - 1], 'late line', 'what arrives after the task\'s end is part of it');
        });

        test('pairing a Run logs no part of its command line, which may hold a resolved secret', async () => {
            const { tasks, tracker, shell, capture } = world();
            const words = [...FVP_WORDS, '--token', 'SECRET123'];
            const messages: string[] = [];
            const spied = logger as unknown as { debug: (message: string, detail?: unknown) => void };
            const debug = spied.debug;
            spied.debug = (message: string, detail?: unknown) => {
                messages.push(`${message} ${String(detail ?? '')}`);
            };
            try {
                shell.start(words.join(' '));
                tasks.start(tasks.execution(runTask(words)));
                await settle();
                assert.ok(capture.outputOf(tracker.liveExecutions()[0].key), 'the Run was paired');
            } finally {
                spied.debug = debug;
            }
            assert.ok(messages.length > 0, 'the pairing was logged');
            assert.deepStrictEqual(messages.filter((message) => message.includes('SECRET123') || message.includes('FVP_Corstone')), []);
        });

        test('the terminal command that starts just after its CMSIS Run is paired too; another command is not', async () => {
            const { tasks, clock, tracker, shell, capture } = world();
            const unrelated = shell.start('npm run watch');
            tasks.start(tasks.execution(runTask(FVP_WORDS)));
            const key = tracker.liveExecutions()[0].key;
            clock.advance(clock.now() + 150);
            const command = shell.start(FVP_COMMAND_LINE);
            command.write('Hello\r\n');
            unrelated.write('compiled\r\n');
            await settle();
            assert.deepStrictEqual(capture.outputOf(key)?.view(5, 100).lines, ['Hello']);
        });

        test('a command and a Run more than the window apart are not paired, and a Run without a command line has no terminal to read', async () => {
            const { tasks, clock, tracker, shell, capture } = world();
            shell.start(FVP_COMMAND_LINE).write('stale\r\n');
            clock.advance(clock.now() + MATCH_WINDOW_MS + 1);
            tasks.start(tasks.execution(runTask(FVP_WORDS)));
            await settle();
            assert.strictEqual(capture.outputOf(tracker.liveExecutions()[0].key), undefined);
            const managed: FixtureTask = { name: 'CMSIS Run', source: 'Workspace', definition: { type: 'cmsis-csolution.pyocd', command: 'pyocd', args: ['gdbserver'] } };
            const other = world();
            other.shell.start('pyocd gdbserver');
            other.tasks.start(other.tasks.execution(managed));
            assert.strictEqual(other.capture.outputOf(other.tracker.liveExecutions()[0].key), undefined, 'CMSIS Solution runs it in its own pseudoterminal');
        });

        test(`the output of the last ${KEPT_RUNS} Runs is kept; Load and other kinds are never read`, async () => {
            const { tasks, tracker, shell, capture } = world();
            const keys: number[] = [];
            for (let index = 0; index <= KEPT_RUNS; index++) {
                shell.start(FVP_COMMAND_LINE).write(`run ${index}\r\n`);
                const run = tasks.start(tasks.execution(runTask(FVP_WORDS)));
                keys.push(tracker.liveExecutions().find((live) => live.kind === 'run')?.key ?? -1);
                tasks.finish(run, 0);
            }
            await settle();
            assert.strictEqual(capture.outputOf(keys[0]), undefined, 'the oldest went');
            assert.deepStrictEqual(capture.outputOf(keys[KEPT_RUNS])?.view(5, 100).lines, [`run ${KEPT_RUNS}`]);
            shell.start('pyocd load --cbuild-run x.yml');
            tasks.start(tasks.execution({ name: 'CMSIS Load', source: 'Workspace', definition: { type: 'shell' }, execution: { command: 'pyocd', args: ['load', '--cbuild-run', 'x.yml'] } }));
            assert.strictEqual(capture.outputOf(tracker.liveExecutions()[0].key), undefined);
        });

        test('the tracker\'s capture is found by the tracker; a reply waits for the rest of an ended Run\'s output, at most as long as it is told', async () => {
            const tasks = new FakeTasks();
            const clock = new ManualClock(1_000);
            const tracker = new CmsisJobTracker(tasks, clock);
            const shell = new FakeShell();
            assert.strictEqual(await runOutputsOf(tracker, [], clock.now(), 0), undefined, 'a tracker without a capture has no output');
            const attached = attachRunOutput(tracker, shell, clock);
            const job = tracker.begin('run', undefined);
            const command = shell.start(FVP_COMMAND_LINE);
            const run = tasks.start(tasks.execution(runTask(FVP_WORDS)));
            command.write('partial\r\n');
            tasks.finish(run, 0);
            const settled = tracker.job(job.id) ?? job;
            assert.strictEqual(settled.state, 'ok', 'the model ended by itself with exit 0: a completed run');
            let answered = false;
            const pending = runOutputsOf(tracker, [settled], clock.now(), 5 * OUTPUT_SETTLE_MS).then((outputs) => {
                answered = true;
                return outputs;
            });
            await settle();
            assert.strictEqual(answered, false, 'the stream has not ended: the reply waits');
            clock.advance(clock.now() + OUTPUT_SETTLE_MS);
            const outputs = await pending;
            const runExecution = settled.executions.find((execution) => execution.role === 'run');
            assert.ok(runExecution);
            const output = outputs?.(runExecution);
            assert.strictEqual(output?.complete, false, 'given up after OUTPUT_SETTLE_MS, not the longer wait it was offered');
            assert.deepStrictEqual(output?.view(5, 100).lines, ['partial']);
            let again = false;
            void runOutputsOf(tracker, [settled], clock.now(), 5 * OUTPUT_SETTLE_MS).then(() => {
                again = true;
            });
            await settle();
            assert.strictEqual(again, true, 'a Run that ended more than OUTPUT_SETTLE_MS ago is not waited for again');
            command.end();
            await settle();
            assert.strictEqual(output?.complete, true, 'it completes when the stream ends after all');
            attached.dispose();
            assert.strictEqual(runOutputOf(tracker), undefined);
            assert.strictEqual(shell.listenerCount(), 0, 'dispose drops the subscription');
        });

        test('a reply with less time left than the settlement grace waits only that long for an ended Run\'s output', async () => {
            const tasks = new FakeTasks();
            const clock = new ManualClock(1_000);
            const tracker = new CmsisJobTracker(tasks, clock);
            const shell = new FakeShell();
            const attached = attachRunOutput(tracker, shell, clock);
            const job = tracker.begin('run', undefined);
            const command = shell.start(FVP_COMMAND_LINE);
            const run = tasks.start(tasks.execution(runTask(FVP_WORDS)));
            command.write('partial\r\n');
            tasks.finish(run, 0);
            const settled = tracker.job(job.id) ?? job;
            const began = clock.now();
            let answered = false;
            const pending = runOutputsOf(tracker, [settled], began, 100).then((outputs) => {
                answered = true;
                return outputs;
            });
            clock.advance(began + 99);
            await settle();
            assert.strictEqual(answered, false, 'the caller\'s 100 ms have not passed');
            clock.advance(began + 100);
            await settle();
            assert.strictEqual(answered, true, 'the reply came when the caller\'s 100 ms were up');
            const outputs = await pending;
            const runExecution = settled.executions.find((execution) => execution.role === 'run');
            assert.ok(runExecution);
            const output = outputs?.(runExecution);
            assert.ok(100 < OUTPUT_SETTLE_MS, 'the caller\'s wait is the shorter one');
            assert.strictEqual(output?.complete, false, 'given up after the caller\'s 100 ms, not after OUTPUT_SETTLE_MS');
            assert.deepStrictEqual(output?.view(5, 100).lines, ['partial']);
            command.end();
            await settle();
            attached.dispose();
        });

        /** A terminal command that prints without end; it ends after `cap` chunks so that a reader that never stops cannot hang the suite. */
        function endless(cap: number): { execution: ShellExecutionLike; pulled: () => number; returned: () => boolean; drained: () => Promise<void> } {
            let pulled = 0;
            let returned = false;
            const stream: AsyncIterable<string> = {
                [Symbol.asyncIterator]: () => ({
                    next: async (): Promise<IteratorResult<string>> => {
                        pulled++;
                        await new Promise<void>((resolve) => setImmediate(resolve));
                        return pulled > cap ? { value: undefined, done: true } : { value: 'compiled\r\n', done: false };
                    },
                    return: async (): Promise<IteratorResult<string>> => {
                        returned = true;
                        return { value: undefined, done: true };
                    },
                }),
            };
            const drained = async (): Promise<void> => {
                while (!returned && pulled <= cap) {
                    await new Promise<void>((resolve) => setImmediate(resolve));
                }
            };
            return { execution: { commandLine: { value: 'npm run watch' }, read: () => stream }, pulled: () => pulled, returned: () => returned, drained };
        }

        /** A capture over a source of its own, and the way to start a command in it. */
        function captureOf(): { clock: ManualClock; capture: RunOutputCapture; start: (execution: ShellExecutionLike) => void } {
            const tasks = new FakeTasks();
            const clock = new ManualClock(1_000);
            let started: ((event: { execution: ShellExecutionLike }) => unknown) | undefined;
            const source: ShellExecutionSource = {
                onDidStartTerminalShellExecution: (listener) => {
                    started = listener;
                    return { dispose: () => undefined };
                },
            };
            const capture = new RunOutputCapture(new CmsisJobTracker(tasks, clock), source, clock);
            return { clock, capture, start: (execution) => started?.({ execution }) };
        }

        test('a terminal command no Run claimed is no longer read once the window has passed', async () => {
            const { clock, start } = captureOf();
            const command = endless(500);
            start(command.execution);
            await new Promise<void>((resolve) => setImmediate(resolve));
            clock.advance(clock.now() + MATCH_WINDOW_MS + 1);
            await command.drained();
            assert.strictEqual(command.returned(), true, `read to its end instead (${command.pulled()} chunks)`);
            assert.ok(command.pulled() < 500);
        });

        test('dispose stops the reading of every terminal command', async () => {
            const { capture, start } = captureOf();
            const command = endless(500);
            start(command.execution);
            await new Promise<void>((resolve) => setImmediate(resolve));
            capture.dispose();
            await command.drained();
            assert.strictEqual(command.returned(), true, `read to its end instead (${command.pulled()} chunks)`);
        });
    });

    suite('managed pyOCD task results (#756)', () => {
        const PROBE_WAIT = 'Waiting for a debug probe matching unique ID \'stlink:\' to be connected...\r\n';
        const managed = (name: string, args: readonly string[]): FixtureTask => ({
            name, source: 'Workspace', definition: { type: 'cmsis-csolution.pyocd', command: 'pyocd', args: [...args] },
        });
        const LOAD = managed('CMSIS Load', ['load', '--cbuild-run', 'x.cbuild-run.yml']);

        /** CMSIS Solution's `getPyocdTaskResult` over a hand-held promise per execution, or a refusal. */
        class FakeResults {
            readonly asked: ExecutionLike[] = [];
            private readonly pending = new Map<ExecutionLike, { resolve(value: unknown): void; reject(reason: unknown): void }>();
            refuse = false;
            readonly lookup = (execution: ExecutionLike): PromiseLike<unknown> => {
                this.asked.push(execution);
                if (this.refuse) {
                    return Promise.reject(new Error('No captured task result is available for this task execution'));
                }
                return new Promise((resolve, reject) => this.pending.set(execution, { resolve, reject }));
            };
            answer(execution: ExecutionLike, value: unknown): void {
                this.pending.get(execution)?.resolve(value);
            }
        }

        function world(): { tasks: FakeTasks; clock: ManualClock; tracker: CmsisJobTracker; shell: FakeShell; results: FakeResults; capture: RunOutputCapture } {
            const tasks = new FakeTasks();
            const clock = new ManualClock(1_000);
            const tracker = new CmsisJobTracker(tasks, clock);
            const shell = new FakeShell();
            const results = new FakeResults();
            return { tasks, clock, tracker, shell, results, capture: new RunOutputCapture(tracker, shell, clock, results.lookup) };
        }

        test('a managed Load\'s result is asked for at its start and is its output once CMSIS Solution answers', async () => {
            const { tasks, tracker, results, capture } = world();
            const load = tasks.start(tasks.execution(LOAD));
            const key = tracker.liveExecutions()[0].key;
            assert.deepStrictEqual(results.asked, [load]);
            assert.strictEqual(capture.settleMs(key), TASK_RESULT_SETTLE_MS);
            assert.strictEqual(capture.outputOf(key), undefined, 'nothing until the task has ended');
            tasks.finish(load, 1);
            results.answer(load, { exitCode: 1, output: `0001 I Loading x.hex\r\n${PROBE_WAIT}0002 C No connected debug probe\r\n` });
            await settle();
            const view = capture.outputOf(key)?.view(RESULT_LINES, RESULT_CHARS);
            assert.strictEqual(view?.complete, true);
            assert.deepStrictEqual(view?.lines.slice(-1), ['0002 C No connected debug probe']);
        });

        test('a refusal, a result of another shape or no method leaves the task without output; a shell Run keeps its terminal', async () => {
            const refused = world();
            refused.results.refuse = true;
            refused.shell.start(FVP_COMMAND_LINE).write('Hello\r\n');
            refused.tasks.start(refused.tasks.execution(runTask(FVP_WORDS)));
            const runKey = refused.tracker.liveExecutions()[0].key;
            await settle();
            assert.strictEqual(refused.results.asked.length, 1, 'every Load and Run is asked for');
            assert.strictEqual(refused.capture.settleMs(runKey), OUTPUT_SETTLE_MS, 'a refused result waits no longer than a terminal');
            assert.deepStrictEqual(refused.capture.outputOf(runKey)?.view(5, 100).lines, ['Hello']);

            const odd = world();
            const load = odd.tasks.start(odd.tasks.execution(LOAD));
            odd.results.answer(load, { exitCode: '1', output: 'x' });
            await settle();
            assert.strictEqual(odd.capture.outputOf(odd.tracker.liveExecutions()[0].key), undefined);

            const tasks = new FakeTasks();
            const clock = new ManualClock(1_000);
            const tracker = new CmsisJobTracker(tasks, clock);
            const without = new RunOutputCapture(tracker, new FakeShell(), clock, () => undefined);
            tasks.start(tasks.execution(LOAD));
            assert.strictEqual(without.settleMs(tracker.liveExecutions()[0].key), OUTPUT_SETTLE_MS, 'no method: nothing is waited for');

            const erase = world();
            erase.tasks.start(erase.tasks.execution(managed('CMSIS Erase', ['erase', '--chip'])));
            assert.deepStrictEqual(erase.results.asked, [], 'Erase is not CMSIS Solution\'s to capture');
        });

        test(`a reply waits up to ${TASK_RESULT_SETTLE_MS} ms after a stopped Load ends for its result; the results of the last ${KEPT_RESULTS} tasks are kept`, async () => {
            const { tasks, clock, tracker, shell, results } = world();
            const attached = attachRunOutput(tracker, shell, clock, results.lookup);
            const job = tracker.begin('load', undefined);
            const load = tasks.start(tasks.execution(LOAD));
            tasks.finish(load, 130);
            const settled = tracker.job(job.id) ?? job;
            let answered = false;
            const pending = runOutputsOf(tracker, [settled], clock.now(), 60_000).then((outputs) => {
                answered = true;
                return outputs;
            });
            clock.advance(clock.now() + 2 * OUTPUT_SETTLE_MS);
            await settle();
            assert.strictEqual(answered, false, 'pyOCD is still shutting down: the reply waits longer than for a terminal');
            results.answer(load, { exitCode: 130, output: PROBE_WAIT });
            const outputs = await pending;
            const execution = settled.executions[0];
            assert.deepStrictEqual(outputs?.(execution)?.view(5, 300).lines, ['Waiting for a debug probe matching unique ID \'stlink:\' to be connected...']);

            let error: unknown;
            try {
                jobResult(settled, { tag: '', now: clock.now(), output: outputs, program: () => ({ kind: 'pyocd' }) });
            } catch (caught) {
                error = caught;
            }
            assert.ok(error instanceof ToolError);
            assert.strictEqual(error.message,
                `CMSIS 'load' — task 'CMSIS Load' was stopped after 0.0 s (job ${job.id}, exit code 130), `
                + 'so the flash may hold only a part of the image: cmsis_action load programs it again.\n'
                + 'Output of \'CMSIS Load\' (1 line):\nWaiting for a debug probe matching unique ID \'stlink:\' to be connected...');
            assert.strictEqual(error.hint, flashFailedHint('CMSIS Load', { kind: 'pyocd' }, true));
            assert.ok(error.hint?.startsWith('Its last lines are above. "Waiting for a debug probe" there means'), error.hint);
            assert.strictEqual((error.data?.output as { shownLines?: number } | undefined)?.shownLines, 1);
            assert.strictEqual((error.data?.load as { exitCode?: number } | undefined)?.exitCode, 130);
            const status = idleStatus(tracker.recent(), [], clock.now(), outputs);
            assert.ok(status.includes('Output of \'CMSIS Load\' (1 line):'), 'status shows the last lines of the newest stopped Load');
            assert.ok(status.includes(`Last results: load stopped 2 s ago (job ${job.id}, 'CMSIS Load').`), status);
            assert.ok(status.includes(`\n'CMSIS Load' of load job ${job.id} was stopped 2 s ago after 0.0 s (exit code 130), `
                + 'so the flash may hold only a part of the image: cmsis_action load programs it again.\nOutput of \'CMSIS Load\' (1 line):'), status);
            assert.ok(!idleStatus(tracker.recent(), [], clock.now()).includes('Output of'), 'without the output the line on the stop stays');
            assert.ok(idleStatus(tracker.recent(), [], clock.now()).includes('so the flash may hold only a part of the image'));
            assert.ok(!status.includes('❌'), 'a stop is no failure');
            assert.strictEqual(sessionTaskLine(tracker.recent(), [], clock.now()), 'CMSIS tasks: last load stopped 2 s ago');

            for (let index = 0; index < KEPT_RESULTS; index++) {
                const next = tasks.start(tasks.execution(LOAD));
                tasks.finish(next, 0);
                results.answer(next, { exitCode: 0, output: `load ${index}\r\n` });
            }
            await settle();
            assert.strictEqual(outputs?.(execution), undefined, 'the oldest result went');
            attached.dispose();
        });

        test('a Run that stop_run ended reads as stopped in status, with its last lines; one that ended by itself keeps its exit code', async () => {
            const RUN = managed('CMSIS Run', ['gdbserver', '--persist', '--cbuild-run', 'x.cbuild-run.yml']);
            const SERVER = '0000742 I Server 0: Listening on port 3334 [gdbserver]\r\n0007935 I Ctrl-C received; shutting down all GDB servers [gdbserver_cmd]\r\n';
            const { tasks, clock, tracker, shell, results } = world();
            const attached = attachRunOutput(tracker, shell, clock, results.lookup);
            const job = tracker.begin('run', undefined);
            tracker.issued(job.id);
            const run = tasks.start(tasks.execution(RUN));
            clock.advance(clock.now() + 8_000);
            assert.strictEqual(tracker.job(job.id)?.state, 'running-ok');
            tracker.requestStop([run]);
            tasks.finish(run, 130);
            results.answer(run, { exitCode: 130, output: SERVER });
            await settle();
            const outputs = await runOutputsOf(tracker, tracker.recent(), clock.now(), 1_000);
            const status = idleStatus(tracker.recent(), [], clock.now(), outputs);
            assert.ok(status.includes(`'CMSIS Run' of run job ${job.id} was stopped 0.0 s ago after 8 s (exit code 130).`), status);
            assert.ok(status.includes('Output of \'CMSIS Run\' (2 lines):\n0000742 I Server 0: Listening on port 3334 [gdbserver]'), status);

            const other = world();
            const second = other.tracker.begin('run', undefined);
            other.tracker.issued(second.id);
            const gone = other.tasks.start(other.tasks.execution(RUN));
            other.clock.advance(other.clock.now() + 8_000);
            other.tasks.finish(gone, 1);
            assert.ok(idleStatus(other.tracker.recent(), [], other.clock.now())
                .includes(`'CMSIS Run' of run job ${second.id} ended 0.0 s ago after 8 s, with exit code 1.`));
            attached.dispose();
        });

        test('stop_run names what a Load or Erase that it cut short left in the flash; a Run it ends adds nothing', () => {
            const ERASE = managed('CMSIS Erase', ['erase', '--chip', '--cbuild-run', 'x.cbuild-run.yml']);
            const RUN = managed('CMSIS Run', ['gdbserver', '--persist', '--cbuild-run', 'x.cbuild-run.yml']);
            const { tasks, clock, tracker } = world();
            const erasing = tracker.begin('erase', undefined);
            const erase = tasks.start(tasks.execution(ERASE));
            clock.advance(clock.now() + 2_000);
            const cut = tracker.requestStop([erase]);
            assert.deepStrictEqual(cut.map((job) => job.id), [erasing.id], 'the open job of the Erase');
            tasks.finish(erase, 130);
            assert.strictEqual(stopConsequences(cut.map((job) => tracker.job(job.id) ?? job), clock.now()),
                ` 'CMSIS Erase' of erase job ${erasing.id} was stopped after 2 s (exit code 130), so the flash may be erased only in part.`);

            const loading = tracker.begin('load', undefined);
            const load = tasks.start(tasks.execution(LOAD));
            const cutLoad = tracker.requestStop([load]);
            tasks.finish(load, undefined);
            assert.strictEqual(stopConsequences(cutLoad.map((job) => tracker.job(job.id) ?? job), clock.now()),
                ` 'CMSIS Load' of load job ${loading.id} was stopped after 0.0 s, `
                + 'so the flash may hold only a part of the image: cmsis_action load programs it again.',
                'no exit code came with the end of the task: none is named');

            // The image of a finished load_and_run is programmed; the job of a Run that stays up is settled.
            const running = tracker.begin('load_and_run', undefined);
            tracker.issued(running.id);
            tasks.finish(tasks.start(tasks.execution(LOAD)), 0);
            const run = tasks.start(tasks.execution(RUN));
            clock.advance(clock.now() + 8_000);
            assert.strictEqual(tracker.job(running.id)?.state, 'running-ok');
            assert.deepStrictEqual(tracker.requestStop([run]), []);
            tasks.finish(run, 130);
            assert.strictEqual(stopConsequences([tracker.job(running.id) ?? running], clock.now()), '', 'a stopped Run leaves the flash as it was');
        });

        test('a Load that exited 0 says what pyOCD warned of, and is ⚠️ when pyOCD left out a data chunk of the image', async () => {
            const INFO = '0000295 I Target device: nRF52833_xxAA [cbuild_run]\r\n'
                + '0001203 I Erased 4096 bytes (1 sector), programmed 4096 bytes (1 page), skipped 0 bytes (0 pages) at 3.83 kB/s [loader]\r\n';
            const CONFIG = '0000210 W Error attempting to access config file \'/proj/pyocd.yaml\': [Errno 13] Permission denied [session]';
            const CHUNK = '0000420 W Failed to add data chunk: no memory region defined for address 0x90000000 [file_programmer]';
            const loaded = async (output: string): Promise<{ text: unknown; status: string; job: string; warned: ReturnType<typeof loadWarnings> }> => {
                const { tasks, clock, tracker, shell, results } = world();
                const attached = attachRunOutput(tracker, shell, clock, results.lookup);
                const job = tracker.begin('load', 'microbit-v2');
                tracker.issued(job.id);
                const load = tasks.start(tasks.execution(LOAD));
                tasks.finish(load, 0);
                results.answer(load, { exitCode: 0, output });
                await settle();
                const settled = tracker.job(job.id) ?? job;
                const outputs = await runOutputsOf(tracker, [settled], clock.now(), 1_000);
                const reply = { text: jobResult(settled, { tag: ' on microbit-v2', now: clock.now(), output: outputs }),
                    status: idleStatus(tracker.recent(), [], clock.now(), outputs), job: job.id, warned: loadWarnings(settled.executions[0], outputs) };
                attached.dispose();
                return reply;
            };

            const quiet = await loaded(INFO);
            assert.strictEqual(quiet.text, `✅ CMSIS 'load' succeeded on microbit-v2 (task 'CMSIS Load' exited 0 after 0.0 s, job ${quiet.job}). `
                + 'Firmware flashed. Use cmsis_action attach or load_and_debug to start a debug session.', 'info lines are no news: the text is as without an output');
            assert.strictEqual(quiet.warned, undefined);
            assert.ok(!quiet.status.includes('pyOCD warned'), quiet.status);

            const warned = await loaded(`${CONFIG}\r\n${INFO}`);
            assert.deepStrictEqual(warned.text, {
                text: `✅ CMSIS 'load' succeeded on microbit-v2 (task 'CMSIS Load' exited 0 after 0.0 s, job ${warned.job}). `
                    + `Firmware flashed. Use cmsis_action attach or load_and_debug to start a debug session.\npyOCD warned in 'CMSIS Load':\n  ${CONFIG}`,
                status: 'ok',
                data: (warned.text as { data: unknown }).data,
            });
            assert.deepStrictEqual((warned.text as { data: { warnings: unknown } }).data.warnings, { task: 'CMSIS Load', lines: 1, droppedChunks: 0 });
            assert.ok(warned.status.endsWith(`pyOCD warned in 'CMSIS Load':\n  ${CONFIG}`), warned.status);

            const dropped = await loaded(`${INFO}\x1b[33m${CHUNK}\x1b[0m\r\n`);
            const text = (dropped.text as { text: string }).text;
            assert.strictEqual(text, `⚠️ CMSIS 'load' on microbit-v2: task 'CMSIS Load' exited 0 after 0.0 s (job ${dropped.job}), `
                + `but a part of the image is not on the target.\npyOCD warned in 'CMSIS Load':\n  ${CHUNK}\n`
                + 'pyOCD could not add a data chunk of the image, so the target does not hold the image as built. Check which sections load at the '
                + 'addresses pyOCD names, for example with get_section_layout or lookup_symbol {address}, before you debug it.');
            assert.deepStrictEqual(dropped.warned, { lines: [CHUNK], droppedChunks: 1 });
            assert.ok(dropped.status.includes(`load on microbit-v2 ✅ 0.0 s ago (job ${dropped.job}, 'CMSIS Load')`), 'the mark stays the task\'s exit code');
            assert.ok(dropped.status.includes('pyOCD could not add a data chunk of the image'), dropped.status);
        });

        test('what pyOCD warned of is read only of a Load that exited 0 and whose output CMSIS Solution handed over', () => {
            const output = new TerminalOutput();
            output.append('0000420 W Failed to add data chunk: no memory region defined for address 0x90000000 [file_programmer]\r\n');
            output.finish();
            const load = { key: 1, name: 'CMSIS Load', kind: 'load' as const, role: 'main' as const, startedAt: 0, exitCode: 0 };
            assert.strictEqual(loadWarnings(load, () => output)?.droppedChunks, 1);
            assert.strictEqual(loadWarnings(load, () => undefined), undefined, 'no output: nothing is known');
            assert.strictEqual(loadWarnings(load), undefined);
            assert.strictEqual(loadWarnings({ ...load, exitCode: 1 }, () => output), undefined, 'a failed Load shows its last lines instead');
            assert.strictEqual(loadWarnings({ ...load, kind: 'run' }, () => output), undefined);
            assert.strictEqual(loadWarnings(undefined, () => output), undefined);
            assert.deepStrictEqual(output.lines(), ['0000420 W Failed to add data chunk: no memory region defined for address 0x90000000 [file_programmer]']);
        });

        test('without a captured output a failed Load keeps the flash hint and its text', () => {
            const tasks = new FakeTasks();
            const clock = new ManualClock(1_000);
            const tracker = new CmsisJobTracker(tasks, clock);
            const job = tracker.begin('load', undefined);
            tasks.finish(tasks.start(tasks.execution(LOAD)), 1);
            let error: unknown;
            try {
                jobResult(tracker.job(job.id) ?? job, { tag: '', now: clock.now() });
            } catch (caught) {
                error = caught;
            }
            assert.ok(error instanceof ToolError);
            assert.strictEqual(error.message, `❌ CMSIS 'load' FAILED — task 'CMSIS Load' exited with code 1 after 0.0 s (job ${job.id}).`);
            assert.strictEqual(error.hint, flashFailedHint('CMSIS Load'));
            assert.strictEqual(error.data, undefined);
        });
    });
});
