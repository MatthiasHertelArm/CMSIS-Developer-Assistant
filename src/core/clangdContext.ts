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

/**
 * `cmsis_action {action:'clangd_context'}`: which project of the loaded
 * solution clangd serves, as CMSIS Solution's API version 3 reports it
 * (`getClangdContext()`, vscode-cmsis-solution #760, after 1.74.0), and,
 * with `project`, the switch to another one (`setClangdContext()`). The
 * switch writes that project's `.clangd` and `clangd.arguments` and restarts
 * clangd, so the editor's IntelliSense moves with it: it is an action of its
 * own, never a side effect of the read-only source tools.
 *
 * No `vscode`: the methods arrive bound, the clock as `Clock`.
 */

import * as path from 'path';
import { samePath } from './bootstrapState';
import { Clock, settleWithin } from './solutionApi';
import type { SolutionClangdContext, SolutionClangdMethods } from './sourceBrowse/host';
import { ToolError } from './toolResult';

const WHAT = "CMSIS 'clangd_context'";
const UPDATE_HINT = 'A CMSIS Solution release after 1.74.0 offers getClangdContext() and setClangdContext(); until then the user chooses the '
    + 'project in the CMSIS view (Activate Clangd Information).';
/** What a switch's wait keeps back from the call's deadline, for the answer after it. */
const MARGIN_MS = 2_000;

/** The real path where there is one, else the path as given. */
function canonical(file: string, realpath: (file: string) => string): string {
    try {
        return realpath(file);
    } catch {
        return file;
    }
}

/**
 * Whether `given` names the project file `current`: an absolute path the
 * same file, a relative one the same file below `solutionDir` or the tail of
 * `current` (CMSIS Solution resolves it against the csolution's folder).
 */
export function sameProject(current: string, given: string, solutionDir: string | undefined, realpath: (file: string) => string = (f) => f): boolean {
    const have = canonical(current, realpath);
    if (path.isAbsolute(given)) {
        return samePath(have, canonical(given, realpath));
    }
    const tail = path.normalize(given).replace(/^(\.[\\/])+/, '');
    const parent = have.slice(0, Math.max(0, have.length - tail.length - 1));
    return (solutionDir !== undefined && samePath(have, canonical(path.resolve(solutionDir, given), realpath)))
        || (parent.length > 0 && samePath(have, path.join(parent, tail)));
}

/** The context as a reply names it: the context name, the project relative to the solution, the compile database. */
function contextText(context: SolutionClangdContext, solutionDir: string | undefined): string {
    const relative = (file: string) => (solutionDir !== undefined && !path.relative(solutionDir, file).startsWith('..') ? path.relative(solutionDir, file) : file).split(path.sep).join('/');
    return `${context.context} (project ${relative(context.projectFile)}, compile database ${relative(context.compileCommandsDir)})`;
}

/**
 * The action: without `project` the context clangd serves; with it, the
 * switch to that project unless it is the context already. `solutionDir` is
 * the folder of the loaded csolution, `deadline` the call's end on `clock`.
 */
export async function clangdContextAction(
    methods: SolutionClangdMethods,
    project: string | undefined,
    solutionDir: string | undefined,
    clock: Clock,
    deadline: number,
    realpath?: (file: string) => string,
): Promise<string> {
    if (methods.get === undefined) {
        throw new ToolError('TOOL_DISABLED', `${WHAT} not attempted: the CMSIS Solution extension offers no getClangdContext() (API version 3).`, UPDATE_HINT);
    }
    const ask = async (): Promise<SolutionClangdContext | undefined> => {
        const answered = await settleWithin(methods.get!(), Math.max(0, Math.min(5_000, deadline - clock.now())), clock);
        if (answered === undefined) {
            throw new ToolError('TIMEOUT', `${WHAT}: CMSIS Solution did not answer getClangdContext() in time.`, 'Repeat the call in a few seconds.');
        }
        return answered.value ?? undefined;
    };
    const current = await ask();
    if (project === undefined) {
        return current === undefined
            ? `${WHAT}: CMSIS Solution has set up no clangd context: no solution is loaded, cmsis-csolution.generateClangSetup is off, `
                + 'or it has chosen no project yet. It chooses one after its own convert, not after cmsis_action convert or refresh: '
                + 'a solution whose convert failed when it was loaded, and that one of the two repaired, has none. '
                + (methods.set === undefined
                    ? 'The user chooses the project in the CMSIS view (Activate Clangd Information).'
                    : 'cmsis_action {action:\'clangd_context\', project} with a *.cproject.yml of the solution sets it.')
            : `clangd serves ${contextText(current, solutionDir)}; source_find and source_get answer from it. `
                + `cmsis_action {action:'clangd_context', project} switches to another project of the solution.`;
    }
    if (current !== undefined && sameProject(current.projectFile, project, solutionDir, realpath)) {
        return `clangd serves ${contextText(current, solutionDir)} already: nothing was switched.`;
    }
    if (methods.set === undefined) {
        throw new ToolError('TOOL_DISABLED', `${WHAT} not attempted: the CMSIS Solution extension offers no setClangdContext() (API version 3).`, UPDATE_HINT);
    }
    let answered: { value: void } | undefined;
    try {
        answered = await settleWithin(methods.set(project), Math.max(0, deadline - clock.now() - MARGIN_MS), clock);
    } catch (caught) {
        const message = caught instanceof Error ? caught.message : String(caught);
        if (/requires a loaded solution/i.test(message)) {
            throw new ToolError('TOOL_DISABLED', `${WHAT} not attempted: CMSIS Solution has no solution loaded, so it has no project '${project}' to set up for clangd.`,
                "cmsis_action {action:'open_solution'} loads one.");
        }
        if (/unknown project/i.test(message)) {
            throw new ToolError('INVALID_ARGUMENT', `${WHAT} not attempted: '${project}' is no project of the loaded solution's active target set (${message}).`,
                'Pass the *.cproject.yml of one of its projects, absolute or relative to the solution folder.');
        }
        if (/disabled/i.test(message)) {
            throw new ToolError('TOOL_DISABLED', `${WHAT} not attempted: CMSIS Solution sets up no clangd context while cmsis-csolution.generateClangSetup is off.`,
                'Ask the user to switch the setting on.');
        }
        throw new ToolError('TASK_FAILED', `${WHAT} failed: CMSIS Solution could not make '${project}' clangd's context (${message}).`,
            'get_recent_problems shows what CMSIS Solution reported.');
    }
    if (answered === undefined) {
        throw new ToolError('TIMEOUT', `${WHAT}: CMSIS Solution did not finish making '${project}' clangd's context in time; it may still be restarting clangd.`,
            "cmsis_action {action:'clangd_context'} without project says which context clangd serves.");
    }
    const now = await ask().catch(() => undefined);
    return `Switched clangd to ${now === undefined ? project : contextText(now, solutionDir)}${current === undefined ? '' : ` from ${current.context}`}: `
        + 'CMSIS Solution rewrote its .clangd and clangd.arguments and restarted clangd, so the editor\'s IntelliSense follows that project too. '
        + 'source_find answers from it once clangd has loaded its index.';
}
