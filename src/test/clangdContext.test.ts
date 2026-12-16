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
import { clangdContextAction, sameProject } from '../core/clangdContext';
import type { Clock } from '../core/solutionApi';
import type { SolutionClangdContext, SolutionClangdMethods } from '../core/sourceBrowse/host';
import { ToolError } from '../core/toolResult';

/** A clock whose timers fire at once: a wait that is not answered ends right away. */
const clock: Clock = {
    now: () => 0,
    startTimer: (_ms, fire) => {
        const handle = setImmediate(fire);
        return () => clearImmediate(handle);
    },
};
const DEADLINE = 60_000;
const SOLUTION = '/work/sol';
const ctx = (project: string, context: string): SolutionClangdContext =>
    ({ projectFile: `${SOLUTION}/${project}`, context, compileCommandsDir: `${SOLUTION}/out/${context}` });

async function refusal(call: Promise<unknown>): Promise<ToolError> {
    try {
        await call;
    } catch (caught) {
        assert.ok(caught instanceof ToolError, String(caught));
        return caught;
    }
    throw new assert.AssertionError({ message: 'expected a refusal' });
}

suite('cmsis_action clangd_context (CMSIS Solution #760)', () => {
    test('without project: the context clangd serves, or that there is none', async () => {
        const methods: SolutionClangdMethods = { get: async () => ctx('app/app.cproject.yml', 'app.Debug+E8') };
        assert.strictEqual(await clangdContextAction(methods, undefined, SOLUTION, clock, DEADLINE),
            'clangd serves app.Debug+E8 (project app/app.cproject.yml, compile database out/app.Debug+E8); source_find and source_get answer from it. '
            + "cmsis_action {action:'clangd_context', project} switches to another project of the solution.");
        // No context: the three reasons, and the way out of the third as far as this CMSIS Solution offers it.
        const none = await clangdContextAction({ get: async () => undefined, set: async () => undefined }, undefined, SOLUTION, clock, DEADLINE);
        assert.strictEqual(none, "CMSIS 'clangd_context': CMSIS Solution has set up no clangd context: no solution is loaded, cmsis-csolution.generateClangSetup is off, "
            + 'or it has chosen no project yet. It chooses one after its own convert, not after cmsis_action convert or refresh: '
            + 'a solution whose convert failed when it was loaded, and that one of the two repaired, has none. '
            + "cmsis_action {action:'clangd_context', project} with a *.cproject.yml of the solution sets it.");
        assert.match(await clangdContextAction({ get: async () => undefined }, undefined, SOLUTION, clock, DEADLINE),
            /has set up no clangd context: [\s\S]* has none\. The user chooses the project in the CMSIS view \(Activate Clangd Information\)\.$/);
    });

    test('project switches through setClangdContext and says what changes; the same project switches nothing', async () => {
        let current = ctx('app/app.cproject.yml', 'app.Debug+E8');
        const asked: string[] = [];
        const methods: SolutionClangdMethods = {
            get: async () => current,
            set: async (project) => {
                asked.push(project);
                current = ctx('boot/boot.cproject.yml', 'boot.Debug+E8');
            },
        };
        const switched = await clangdContextAction(methods, 'boot/boot.cproject.yml', SOLUTION, clock, DEADLINE);
        assert.deepStrictEqual(asked, ['boot/boot.cproject.yml']);
        assert.match(switched, /^Switched clangd to boot\.Debug\+E8 \(project boot\/boot\.cproject\.yml, compile database out\/boot\.Debug\+E8\) from app\.Debug\+E8: CMSIS Solution rewrote its \.clangd and clangd\.arguments and restarted clangd, so the editor's IntelliSense follows that project too\./);
        assert.match(await clangdContextAction(methods, 'boot/boot.cproject.yml', SOLUTION, clock, DEADLINE), /already: nothing was switched\.$/);
        assert.match(await clangdContextAction(methods, `${SOLUTION}/boot/boot.cproject.yml`, SOLUTION, clock, DEADLINE), /already/);
        assert.deepStrictEqual(asked, ['boot/boot.cproject.yml']);
    });

    test('refusals: no API, an unknown project, no solution, generateClangSetup off, another failure, no answer in time', async () => {
        assert.strictEqual((await refusal(clangdContextAction({}, undefined, SOLUTION, clock, DEADLINE))).code, 'TOOL_DISABLED');
        const get = async () => ctx('app/app.cproject.yml', 'app.Debug+E8');
        assert.strictEqual((await refusal(clangdContextAction({ get }, 'x.cproject.yml', SOLUTION, clock, DEADLINE))).code, 'TOOL_DISABLED');
        const cases: Array<[string, string]> = [
            ['Unknown project file: x.cproject.yml', 'INVALID_ARGUMENT'],
            ['Setting the clangd context requires a loaded solution', 'TOOL_DISABLED'],
            ['Clangd setup generation is disabled', 'TOOL_DISABLED'],
            ['something else', 'TASK_FAILED'],
        ];
        for (const [message, code] of cases) {
            const refused = await refusal(clangdContextAction({ get, set: async () => { throw new Error(message); } }, 'x.cproject.yml', SOLUTION, clock, DEADLINE));
            assert.strictEqual(refused.code, code, message);
        }
        const hang = await refusal(clangdContextAction({ get, set: () => new Promise<void>(() => undefined) }, 'x.cproject.yml', SOLUTION, clock, DEADLINE));
        assert.strictEqual(hang.code, 'TIMEOUT');
    });

    test('sameProject: absolute, relative to the solution, or the tail of the project path', () => {
        assert.ok(sameProject('/work/sol/app/app.cproject.yml', '/work/sol/app/app.cproject.yml', SOLUTION));
        assert.ok(sameProject('/work/sol/app/app.cproject.yml', 'app/app.cproject.yml', SOLUTION));
        assert.ok(sameProject('/work/sol/app/app.cproject.yml', './app/app.cproject.yml', undefined));
        assert.ok(!sameProject('/work/sol/app/app.cproject.yml', 'boot/boot.cproject.yml', SOLUTION));
    });
});
