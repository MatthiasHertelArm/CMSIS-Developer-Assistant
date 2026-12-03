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
 * Chooses the device of the window's owned port at each open: the CMSIS
 * Serial Monitor (src/core/serialMonitorPort.ts) while it is installed and
 * `serial.useCmsisSerialMonitor` is on, serialport otherwise. The setting
 * and the installation are read at each open, so neither needs a reload.
 */

import * as vscode from 'vscode';
import { OwnedPort, PortOptions, SerialController, serialController } from './core/serialController';
import { MonitorPort, SERIAL_MONITOR_EXTENSION_ID, SerialMonitorApi } from './core/serialMonitorPort';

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

/** The CMSIS Serial Monitor's API version 1; it activates the extension when it is not active yet. */
export async function serialMonitorApi(host: SerialMonitorHost = VSCODE_HOST): Promise<SerialMonitorApi> {
    const extension = host.extension();
    if (!extension) {
        throw new Error('the CMSIS Serial Monitor is not installed');
    }
    // VS Code throws for the exports of an extension that is not active: they are read only once it is.
    const exported = extension.isActive ? extension.exports : await extension.activate();
    const getApi = (exported as { getApi?: (version: number) => unknown } | undefined)?.getApi;
    if (typeof getApi !== 'function') {
        throw new Error('the CMSIS Serial Monitor offers no getApi');
    }
    return getApi.call(exported, 1) as SerialMonitorApi;
}

/** The port factory: the monitor's port when it is installed and allowed, else undefined (serialport). */
export function monitorPortFactory(host: SerialMonitorHost = VSCODE_HOST): (options: PortOptions) => OwnedPort | undefined {
    let api: Promise<SerialMonitorApi> | undefined;
    return (options) => {
        if (!host.enabled() || !host.extension()) {
            api = undefined;
            return undefined;
        }
        const resolve = (): Promise<SerialMonitorApi> => {
            api ??= serialMonitorApi(host).catch((err: unknown) => {
                api = undefined;
                throw err;
            });
            return api;
        };
        return new MonitorPort(resolve, options);
    };
}

/** Makes `controller` open its ports through the CMSIS Serial Monitor where it can. */
export function registerSerialMonitorBackend(controller: SerialController = serialController, host: SerialMonitorHost = VSCODE_HOST): void {
    const monitor = monitorPortFactory(host);
    controller.usePortFactory((options) => monitor(options) ?? controller.serialPort(options));
}
