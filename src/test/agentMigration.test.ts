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

// The migration of an agent's entry for this server when the endpoint moved (a new
// serverPort): the endpoint is compared whichever documented field holds it.

import * as assert from 'assert';
import { MCPServerConfig, migrateServers, SERVER_KEY } from '../utils/agentConfigurationManager';

const OLD = 'http://localhost:3001/mcp';
const NEW = 'http://localhost:4555/mcp';
/** What Gemini CLI is given for the new port. */
const GEMINI_WANTED: MCPServerConfig = { httpUrl: NEW, timeout: 630_000 };

suite('agent configuration: migration of an entry to a new endpoint', () => {
    test('a Gemini CLI entry in the type http and url form moves to the new port', () => {
        const servers: Record<string, unknown> = { [SERVER_KEY]: { type: 'http', url: OLD, timeout: 630_000 } };
        const step = migrateServers(servers, GEMINI_WANTED);
        assert.strictEqual(step.changed, true);
        assert.deepStrictEqual(servers[SERVER_KEY], GEMINI_WANTED);
    });

    test('an entry already at the wanted endpoint, in either field, is left alone', () => {
        for (const present of [{ httpUrl: NEW, timeout: 630_000 }, { type: 'http', url: NEW, timeout: 630_000 }]) {
            const servers: Record<string, unknown> = { [SERVER_KEY]: { ...present } };
            const step = migrateServers(servers, GEMINI_WANTED);
            assert.strictEqual(step.changed, false, JSON.stringify(present));
            assert.deepStrictEqual(servers[SERVER_KEY], present);
        }
    });

    test('an entry in the wanted field at the old port moves, as before', () => {
        const servers: Record<string, unknown> = { [SERVER_KEY]: { httpUrl: OLD, timeout: 630_000 } };
        assert.strictEqual(migrateServers(servers, GEMINI_WANTED).changed, true);
        assert.deepStrictEqual(servers[SERVER_KEY], GEMINI_WANTED);
    });
});
