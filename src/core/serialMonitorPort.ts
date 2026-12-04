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
 * The owned port through the CMSIS Serial Monitor (`Arm.vscode-serial-monitor`,
 * API version 1). That extension owns the devices of the window and shares a
 * connection between its owners: the user's monitor tab and this extension
 * read the same port at once, where the serialport backend makes one of them
 * fail with `PORT_HELD`. Unlike the Microsoft Serial Monitor's API version 0,
 * its API passes on the bytes it receives (`onData`).
 *
 * `MonitorPort` is an `OwnedPort`, so the controller's lease, turns, capture
 * and release rules stay as they are; only the device underneath changes:
 *
 * - `open` asks the monitor to open the port for the owner
 *   `cmsis-developer-assistant`, or attaches to the connection a tab has
 *   open already; then the port's settings are the tab's, and `baudRate`
 *   reports them. The bytes start at that moment: what the tab received
 *   before is not replayed.
 * - `close` gives up this extension's share; a tab that shows the port keeps
 *   it open.
 * - The monitor's connection ending, failing or waiting for the device to
 *   come back (an unplug) is the port's own close, as serialport reports it:
 *   the controller releases the lease and names the reason.
 *
 * Nothing here imports VS Code: `serialMonitorApi()` in extension.ts finds
 * the extension and hands the API in.
 */

import { EventEmitter } from 'events';
import type { OwnedPort, PortOptions } from './serialController';

/** The extension id of the CMSIS Serial Monitor. */
export const SERIAL_MONITOR_EXTENSION_ID = 'Arm.vscode-serial-monitor';
/** The owner this extension opens its connections under. */
export const SERIAL_MONITOR_OWNER = 'cmsis-developer-assistant';

interface Disposable { dispose(): void }

/** The connection the monitor reports; the fields this extension reads. */
export interface MonitorConnection {
    id: string;
    state: 'opening' | 'open' | 'reconnecting' | 'closed' | 'error';
    error?: string;
    owners: string[];
    details: Record<string, unknown>;
}

/** The part of the CMSIS Serial Monitor's API version 1 the port uses. */
export interface SerialMonitorApi {
    open(options: {
        kind: 'serial';
        serial: { path: string; baudRate: number; dataBits: number; stopBits: number; parity: string };
        owner: string;
        reconnect?: boolean;
    }): Promise<MonitorConnection>;
    get(id: string): MonitorConnection | undefined;
    write(id: string, data: Uint8Array, owner?: string): Promise<void>;
    onData(id: string, listener: (e: { id: string; data: Uint8Array }) => void): Disposable;
    onDidChangeConnections(listener: (connections: MonitorConnection[]) => void): Disposable;
    close(id: string, owner?: string): Promise<boolean>;
    /** The serial ports the monitor finds. */
    listPorts?(): Promise<Array<{ path: string; serialNumber?: string; manufacturer?: string; vendorId?: string; productId?: string; pnpId?: string; friendlyName?: string }>>;
    /** Its open connections. */
    list?(): Array<MonitorConnection & { kind?: string }>;
}

/** An `OwnedPort` whose device the CMSIS Serial Monitor holds. */
export class MonitorPort extends EventEmitter implements OwnedPort {
    readonly via = 'CMSIS Serial Monitor';
    private id: string | undefined;
    private opened = false;
    private subscriptions: Disposable[] = [];
    /** The baud rate of the connection: the tab's when the port was open there already. */
    baudRate: number;

    constructor(private readonly api: () => Promise<SerialMonitorApi>, private readonly options: PortOptions) {
        super();
        this.baudRate = options.baudRate;
    }

    get isOpen(): boolean {
        return this.opened;
    }

    open(callback: (err: Error | null) => void): void {
        void this.openAsync().then(() => callback(null), (err: unknown) => callback(err instanceof Error ? err : new Error(String(err))));
    }

    private async openAsync(): Promise<void> {
        const api = await this.api();
        const { path, baudRate, dataBits, stopBits, parity } = this.options;
        const info = await api.open({ kind: 'serial', serial: { path, baudRate, dataBits, stopBits, parity }, owner: SERIAL_MONITOR_OWNER, reconnect: false });
        if (info.state === 'closed' || info.state === 'error') {
            await api.close(info.id, SERIAL_MONITOR_OWNER).catch(() => false);
            throw new Error(info.error ?? `the CMSIS Serial Monitor could not open ${path}`);
        }
        this.id = info.id;
        const shared = info.details.baudRate;
        if (typeof shared === 'number') {
            this.baudRate = shared;
        }
        this.subscriptions.push(
            api.onData(info.id, (e) => this.emit('data', Buffer.from(e.data.buffer, e.data.byteOffset, e.data.byteLength))),
            api.onDidChangeConnections((connections) => this.follow(connections.find((c) => c.id === this.id))),
        );
        this.opened = true;
    }

    /** The monitor's connection changed: an end, a failure or a lost device is the port's own close. */
    private follow(connection: MonitorConnection | undefined): void {
        if (!this.opened) {
            return;
        }
        if (connection && connection.state !== 'closed' && connection.state !== 'error' && connection.state !== 'reconnecting'
            && connection.owners.includes(SERIAL_MONITOR_OWNER)) {
            return;
        }
        this.finish();
        const reason = !connection ? 'the CMSIS Serial Monitor closed the port'
            : !connection.owners.includes(SERIAL_MONITOR_OWNER) ? 'the CMSIS Serial Monitor released the port'
                : connection.error ?? `the port is ${connection.state} in the CMSIS Serial Monitor`;
        const err = Object.assign(new Error(reason), { disconnected: connection?.state === 'reconnecting' });
        this.emit('close', err);
    }

    private finish(): void {
        this.opened = false;
        this.subscriptions.forEach((s) => s.dispose());
        this.subscriptions = [];
    }

    close(callback: (err: Error | null) => void): void {
        const id = this.id;
        const wasOpen = this.opened;
        this.finish();
        if (id === undefined || !wasOpen) {
            callback(null);
            return;
        }
        void this.api()
            .then((api) => api.close(id, SERIAL_MONITOR_OWNER))
            .then(() => callback(null), (err: unknown) => callback(err instanceof Error ? err : new Error(String(err))));
    }

    write(data: Buffer, callback: (err: Error | null | undefined) => void): boolean {
        const id = this.id;
        if (id === undefined || !this.opened) {
            callback(new Error('Port is not open'));
            return false;
        }
        void this.api()
            .then((api) => api.write(id, new Uint8Array(data), SERIAL_MONITOR_OWNER))
            .then(() => callback(null), (err: unknown) => callback(err instanceof Error ? err : new Error(String(err))));
        return true;
    }

    /** The monitor's write resolves once the bytes are out: nothing waits. */
    drain(callback: (err: Error | null) => void): void {
        callback(null);
    }
}
