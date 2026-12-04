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
import type { ProblemInput } from '../core/problemJournal';
import { PortOptions, SerialController } from '../core/serialController';
import { MonitorConnection, MonitorPort, SERIAL_MONITOR_OWNER, SerialMonitorApi } from '../core/serialMonitorPort';
import { ToolError } from '../core/toolResult';
import { SerialHandler } from '../serialHandler';
import { monitorPortFactory, registerSerialMonitorBackend, SerialMonitorHost } from '../serialMonitorBackend';

/**
 * A stand-in for the CMSIS Serial Monitor's API version 1: connections keyed
 * by path and shared between owners, as the extension keeps them.
 */
class FakeMonitor implements SerialMonitorApi {
    readonly connections = new Map<string, MonitorConnection & { path: string }>();
    readonly written: Array<{ id: string; text: string; owner?: string }> = [];
    readonly closed: Array<{ id: string; owner?: string }> = [];
    private next = 1;
    private readonly dataListeners = new Set<{ id: string; fn: (e: { id: string; data: Uint8Array }) => void }>();
    private readonly changeListeners = new Set<(c: MonitorConnection[]) => void>();
    refuse: string | undefined;

    async open(options: Parameters<SerialMonitorApi['open']>[0]): Promise<MonitorConnection> {
        if (this.refuse) {
            throw new Error(this.refuse);
        }
        const path = options.serial.path;
        const shared = [...this.connections.values()].find((c) => c.path === path && c.state === 'open');
        if (shared) {
            shared.owners.push(options.owner);
            return { ...shared, owners: [...shared.owners] };
        }
        const c = { id: `c${this.next++}`, path, state: 'open' as const, owners: [options.owner], details: { path, baudRate: options.serial.baudRate } };
        this.connections.set(c.id, c);
        return { ...c, owners: [...c.owners] };
    }

    /** A tab already shows `path` at `baudRate`. */
    tab(path: string, baudRate: number): string {
        const c = { id: `c${this.next++}`, path, state: 'open' as const, owners: ['ui:0'], details: { path, baudRate } };
        this.connections.set(c.id, c);
        return c.id;
    }

    get(id: string): MonitorConnection | undefined {
        return this.connections.get(id);
    }

    async listPorts(): Promise<Array<{ path: string; serialNumber?: string; manufacturer?: string }>> {
        return [{ path: '/dev/ttyACM0', serialNumber: 'L5', manufacturer: 'SEGGER' }, { path: '/dev/ttyACM1' }];
    }

    list(): MonitorConnection[] {
        return [...this.connections.values()];
    }

    async write(id: string, data: Uint8Array, owner?: string): Promise<void> {
        this.written.push({ id, text: Buffer.from(data).toString(), owner });
    }

    onData(id: string, fn: (e: { id: string; data: Uint8Array }) => void): { dispose(): void } {
        const entry = { id, fn };
        this.dataListeners.add(entry);
        return { dispose: () => this.dataListeners.delete(entry) };
    }

    onDidChangeConnections(fn: (c: MonitorConnection[]) => void): { dispose(): void } {
        this.changeListeners.add(fn);
        return { dispose: () => this.changeListeners.delete(fn) };
    }

    async close(id: string, owner?: string): Promise<boolean> {
        this.closed.push({ id, owner });
        const c = this.connections.get(id);
        if (!c) {
            return false;
        }
        c.owners = c.owners.filter((o) => o !== owner);
        if (c.owners.length === 0) {
            c.state = 'closed';
        }
        this.changed();
        return true;
    }

    /** The board sends `text` on connection `id`. */
    receive(id: string, text: string): void {
        for (const l of this.dataListeners) {
            if (l.id === id) {
                l.fn({ id, data: new TextEncoder().encode(text) });
            }
        }
    }

    setState(id: string, state: MonitorConnection['state'], error?: string): void {
        const c = this.connections.get(id);
        if (c) {
            c.state = state;
            c.error = error;
            this.changed();
        }
    }

    get listeners(): number {
        return this.dataListeners.size + this.changeListeners.size;
    }

    private changed(): void {
        const list = [...this.connections.values()];
        this.changeListeners.forEach((fn) => fn(list));
    }
}

suite('the owned port through the CMSIS Serial Monitor', () => {
    let monitor: FakeMonitor;
    let journal: ProblemInput[];

    setup(() => {
        monitor = new FakeMonitor();
        journal = [];
    });

    function controller(): SerialController {
        return new SerialController({
            createPort: (options: PortOptions) => new MonitorPort(async () => monitor, options),
            journal: (problem) => journal.push(problem),
        });
    }

    test('open, data, write and close go through the monitor under the owner cmsis-developer-assistant', async () => {
        const c = controller();
        await c.open({ path: '/dev/ttyACM0', baudRate: 115200 });
        const [conn] = [...monitor.connections.values()];
        assert.deepStrictEqual(conn.owners, [SERIAL_MONITOR_OWNER]);
        monitor.receive(conn.id, 'tick 1\r\n');
        assert.strictEqual((await c.read()).toString(), 'tick 1\r\n');
        assert.strictEqual(await c.write('help\n'), 5);
        assert.deepStrictEqual(monitor.written, [{ id: conn.id, text: 'help\n', owner: SERIAL_MONITOR_OWNER }]);
        assert.strictEqual(await c.close(), true);
        assert.deepStrictEqual(monitor.closed, [{ id: conn.id, owner: SERIAL_MONITOR_OWNER }]);
        assert.strictEqual(monitor.listeners, 0, 'the subscriptions end with the port');
        assert.strictEqual(c.status().lastRelease, null, 'closing on purpose is not a release');
    });

    test('a port a monitor tab shows is shared, at the tab\'s baud rate; closing leaves the tab\'s connection open', async () => {
        const id = monitor.tab('/dev/ttyACM0', 9600);
        const c = controller();
        await c.open({ path: '/dev/ttyACM0', baudRate: 115200 });
        assert.strictEqual(c.status().baudRate, 9600);
        monitor.receive(id, 'shared');
        assert.strictEqual((await c.read()).toString(), 'shared');
        await c.close();
        assert.strictEqual(monitor.get(id)?.state, 'open');
        assert.deepStrictEqual(monitor.get(id)?.owners, ['ui:0']);
    });

    test('a lost device (reconnecting) is an unplug: released as disconnected, the bytes stay readable', async () => {
        const c = controller();
        await c.open({ path: '/dev/ttyACM0', baudRate: 115200 });
        const [conn] = [...monitor.connections.values()];
        monitor.receive(conn.id, 'last words');
        monitor.setState(conn.id, 'reconnecting', 'device gone');
        assert.strictEqual(c.isOpen(), false);
        assert.strictEqual(c.status().lastRelease?.reason, 'disconnected');
        assert.strictEqual((await c.read()).toString(), 'last words');
        await assert.rejects(() => c.write('x'), (err: unknown) => err instanceof ToolError && err.code === 'PORT_CLOSED');
    });

    test('the connection failing is the port closing by itself', async () => {
        const c = controller();
        await c.open({ path: '/dev/ttyACM0', baudRate: 115200 });
        const [conn] = [...monitor.connections.values()];
        monitor.setState(conn.id, 'error', 'read failed');
        assert.strictEqual(c.status().lastRelease?.reason, 'closed-unexpectedly');
    });

    test('another program holding the device is PORT_HELD, as with serialport', async () => {
        monitor.refuse = 'Error: Resource busy, cannot open /dev/ttyACM0';
        const c = controller();
        await assert.rejects(() => c.open({ path: '/dev/ttyACM0', baudRate: 115200 }), (err: unknown) => err instanceof ToolError && err.code === 'PORT_HELD');
        assert.strictEqual(c.isOpen(), false);
    });

    test('the factory: the monitor while it is installed and the setting is on, serialport otherwise', async () => {
        let enabled = true;
        let installed = true;
        const host: SerialMonitorHost = {
            enabled: () => enabled,
            extension: () => installed ? { isActive: true, exports: { getApi: (v: number) => (v === 1 ? monitor : undefined) }, activate: async () => undefined } : undefined,
        };
        const options: PortOptions = { path: '/dev/ttyACM0', baudRate: 115200, dataBits: 8, parity: 'none', stopBits: 1, rtscts: false, autoOpen: false };
        const factory = monitorPortFactory(host);
        assert.ok(factory(options) instanceof MonitorPort);
        enabled = false;
        assert.strictEqual(factory(options), undefined);
        enabled = true;
        installed = false;
        assert.strictEqual(factory(options), undefined);

        installed = true;
        const c = new SerialController({ journal: () => undefined });
        registerSerialMonitorBackend(c, host);
        await c.open({ path: '/dev/ttyACM0', baudRate: 115200 });
        assert.strictEqual(monitor.connections.size, 1, 'the registered controller opened through the monitor');
        await c.close();
    });

    test('installed but not active yet: this open goes through serialport, and the monitor is activated for the next', () => {
        let activated = 0;
        const host: SerialMonitorHost = {
            enabled: () => true,
            extension: () => ({ isActive: false, exports: undefined, activate: async () => { activated++; return undefined; } }),
        };
        const options: PortOptions = { path: '/dev/ttyACM0', baudRate: 115200, dataBits: 8, parity: 'none', stopBits: 1, rtscts: false, autoOpen: false };
        assert.strictEqual(monitorPortFactory(host)(options), undefined);
        assert.strictEqual(activated, 1);
    });

    test('serial_list_ports and serial_open name the CMSIS Serial Monitor while it is available', async () => {
        const host: SerialMonitorHost = { enabled: () => true, extension: () => ({ isActive: true, exports: { getApi: () => monitor }, activate: async () => undefined }) };
        const c = new SerialController({ journal: () => undefined });
        registerSerialMonitorBackend(c, host);
        monitor.tab('/dev/ttyACM0', 115200);
        const handler = new SerialHandler(c, { idleCloseSeconds: () => 0 });
        const listed = await handler.handleListPorts();
        assert.match(listed, /^Available serial ports \(2, via CMSIS Serial Monitor\):\n {2}\/dev\/ttyACM0 {2}— SEGGER \/ L5 {2}\(open in the CMSIS Serial Monitor: ui:0; serial_open shares it\)\n {2}\/dev\/ttyACM1\n/);
        const opened = await handler.handleOpen({ path: '/dev/ttyACM0', baudRate: 115200 });
        assert.match(opened, /Opened through the CMSIS Serial Monitor: a monitor tab that shows this port shares it/);
        assert.ok(!opened.includes('MS Serial Monitor'));
        await c.close();
        const off = new SerialController({ journal: () => undefined });
        registerSerialMonitorBackend(off, { enabled: () => false, extension: host.extension });
        assert.strictEqual((await off.listing()).via, 'serialport', 'the setting off: serialport lists');
    });
});
