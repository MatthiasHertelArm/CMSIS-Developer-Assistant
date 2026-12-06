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
 * The knowledge of a workspace folder in the window: which Problems entries
 * belong to a folder's units, so that a build clears its earlier findings.
 */

import * as assert from 'assert';
import * as path from 'path';

import { isUnitFileIn } from '../workspaceKnowledge';

suite('Workspace knowledge in the window', () => {
    test('a Problems entry is a unit\'s of the folder also when Windows spells the drive letter in lower case; the home folder\'s workspaces are not', () => {
        const units = path.win32.join('C:\\Users\\a', '.cmsis', 'kb');
        assert.deepStrictEqual([
            isUnitFileIn(units, 'c:\\Users\\a\\.cmsis\\kb\\x.md', path.win32),
            isUnitFileIn(units, 'C:\\Users\\a\\.cmsis\\kb\\sub\\y.md', path.win32),
            isUnitFileIn(units, 'c:\\users\\a\\project\\.cmsis\\kb\\x.md', path.win32),
            isUnitFileIn(units, 'c:\\Users\\a\\.cmsis\\kb-old\\x.md', path.win32),
        ], [true, true, false, false]);
        assert.deepStrictEqual([
            isUnitFileIn('/home/a/.cmsis/kb', '/home/a/.cmsis/kb/x.md', path.posix),
            isUnitFileIn('/home/a/.cmsis/kb', '/home/a/.CMSIS/kb/x.md', path.posix),
            isUnitFileIn('/home/a/.cmsis/kb', '/home/a/project/.cmsis/kb/x.md', path.posix),
        ], [true, false, false]);
    });

    test('the units folder itself is the folder\'s: the error of a folder that could not be read goes with the next good build', () => {
        assert.deepStrictEqual([
            isUnitFileIn('/home/a/.cmsis/kb', '/home/a/.cmsis/kb', path.posix),
            isUnitFileIn('/home/a/.cmsis/kb', '/home/a/.cmsis/kb/sub', path.posix),
            isUnitFileIn(path.win32.join('C:\\Users\\a', '.cmsis', 'kb'), 'c:\\Users\\a\\.cmsis\\kb', path.win32),
            isUnitFileIn('/home/a/.cmsis/kb', '/home/a/.cmsis', path.posix),
        ], [true, true, true, false]);
    });
});
