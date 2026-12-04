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
 * Chooses the device of the window's owned port at each open, and the
 * source of `serial_list_ports` at each call: the CMSIS Serial Monitor
 * (src/core/serialMonitorPort.ts) while it is available (installed, active,
 * `serial.useCmsisSerialMonitor` on), serialport otherwise. All three are
 * read at each call, so none needs a reload.
 */

import * as vscode from 'vscode';
import { OwnedPort, PortListing, PortOptions, SerialController, serialController } from './core/serialController';
import { MonitorPort, SERIAL_MONITOR_EXTENSION_ID, SERIAL_MONITOR_OWNER, SerialMonitorApi } from './core/serialMonitorPort';

const SETTING = 'serial.useCmsisSerialMonitor';

/** What the choice reads; VS Code by default. */
export interface SerialMonitorHost {
    enabled(): boolean;
    extension(): { isActive: boolean; exports: unknown; activate(): Thenable<unknown> } | undefined;
}

const VSCODE_HOST: SerialMonitorHost = {
    enabled: () => vscode.workspace.getConfiguration('cmsis-developer-assistant').get<boolean>(SETTING, true),
    extension: () => vscode.extensions.getExtension(SERIAL_MONITOR_EXTENSION_ID),
};

/**
 * The CMSIS Serial Monitor's API version 1 when it is available now: the
 * extension is installed, active and offers `getApi(1)`. An installed one
 * that is not active yet is activated for the next call, and this one is
 * answered without it (serialport): an open never waits on another
 * extension's activation, and never fails because of it.
 */
export function availableMonitorApi(host: SerialMonitorHost = VSCODE_HOST): SerialMonitorApi | undefined {
    if (!host.enabled()) {
        return undefined;
    }
    const extension = host.extension();
    if (!extension) {
        return undefined;
    }
    if (!extension.isActive) {
        void Promise.resolve(extension.activate()).catch(() => undefined);
        return undefined;
    }
    try {
        const exported = extension.exports as { getApi?: (version: number) => unknown } | undefined;
        const api = typeof exported?.getApi === 'function' ? exported.getApi.call(exported, 1) : undefined;
        return api !== null && typeof api === 'object' && typeof (api as SerialMonitorApi).open === 'function' ? api as SerialMonitorApi : undefined;
    } catch {
        return undefined;
    }
}

/** The port factory: the monitor's port while it is available, else undefined (serialport). */
export function monitorPortFactory(host: SerialMonitorHost = VSCODE_HOST): (options: PortOptions) => OwnedPort | undefined {
    return (options) => {
        const api = availableMonitorApi(host);
        return api === undefined ? undefined : new MonitorPort(async () => api, options);
    };
}

/** The port lister: the monitor's ports and which of them it has open, while it is available. */
export function monitorPortLister(host: SerialMonitorHost = VSCODE_HOST): () => Promise<PortListing> | undefined {
    return () => {
        const api = availableMonitorApi(host);
        if (api === undefined || typeof api.listPorts !== 'function') {
            return undefined;
        }
        const listPorts = api.listPorts.bind(api);
        return (async () => {
            const ports = await listPorts();
            const open = (api.list?.() ?? []).filter((c) => c.state !== 'closed' && c.state !== 'error');
            return {
                via: 'CMSIS Serial Monitor',
                ports: ports.map((p) => {
                    const shownBy = open.filter((c) => c.details.path === p.path).flatMap((c) => c.owners).filter((o) => o !== SERIAL_MONITOR_OWNER);
                    return { ...p, shownBy: shownBy.length > 0 ? [...new Set(shownBy)] : undefined };
                }),
            };
        })();
    };
}

/** Makes `controller` open and list its ports through the CMSIS Serial Monitor where it can, through serialport otherwise. */
export function registerSerialMonitorBackend(controller: SerialController = serialController, host: SerialMonitorHost = VSCODE_HOST): void {
    const monitor = monitorPortFactory(host);
    controller.usePortFactory((options) => monitor(options) ?? controller.serialPort(options));
    controller.usePortLister(monitorPortLister(host));
}
