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
 * The two source-browsing tools (experimental): `source_find` says what a
 * symbol is and what can be asked about it, `source_get` returns one of
 * those things. Both answer from the editor's clangd, through the clangd
 * extension's language client: the index CMSIS Solution set up for the
 * active context, and no second clangd.
 *
 * One call: read which compile database clangd runs with (CMSIS Solution's
 * `getClangdContext()` where it offers one, else the setting it wrote), take the running
 * client (a restart of clangd makes a new one, so it is asked for every
 * time), open a translation unit when this client has none yet (clangd loads
 * the compile database and its index with the first document), open the
 * units that changed on disk since they were indexed, then ask. Nothing is
 * written and nothing is repaired: a missing extension, language server or
 * compile database is a refusal that says what is missing. Switching the
 * context is `cmsis_action {action:'clangd_context', project}`
 * (src/core/clangdContext.ts), never a side effect of these tools.
 *
 * No `vscode` import: the window arrives as a `SourceBrowseHost`.
 */

import * as fs from 'fs';
import * as path from 'path';
import { liesInside, noWorkspaceRefusal, samePath } from './core/bootstrapState';
import type { PackDocsLog } from './core/packDocs/host';
import { settleWithin } from './core/solutionApi';
import { LanguageClientLike, acquireClangdClient, isRunning } from './core/sourceBrowse/clangdApi';
import { CompileDatabase, compileCommandsDirOf, contextNameOf, indexCoverage, readCompileDatabase, substituteVariables } from './core/sourceBrowse/context';
import { canonicalPath, mayProbe, networkShareOf } from './core/sourceBrowse/filePaths';
import type { SolutionClangdContext, SourceBrowseHost } from './core/sourceBrowse/host';
import { isCallable, isRecord } from './core/sourceBrowse/hoverText';
import { LspError, OpenedDocument, ServerInfo, SourceIndex } from './core/sourceBrowse/protocol';
import {
    CallDirection, TypeDirection, callHierarchy, definitionExtent, implementationsOf, referencesOf, typeHierarchy,
} from './core/sourceBrowse/relations';
import type { HierarchyNode } from './core/sourceBrowse/relations';
import {
    Candidate, DEFAULT_MAX_CHARS, IndexState, LineReader, RelationCounts, fitBudget, outsideNote, renderCandidates, renderCard, renderDefinition,
    renderHierarchy, renderImplementations, renderIndexState, renderNotFound, renderOutline, renderReferences,
} from './core/sourceBrowse/render';
import { PACK_ROOT_VARIABLE, PathRoots, displayPath, findNear, occurrences, parseSymbolId, positionOf, resolvePath, unqualified } from './core/sourceBrowse/symbolId';
import {
    FilePlace, Lookup, QUALIFIED_USE_SITE_LIMITS, RankedHits, ResolvedSymbol, USE_SITE_LIMITS, describeAt, isQualified, isSymbolNamed, outlineOf, placeInFile,
    placeInOutline, placeOfHit, placeOfUseSite, rankHits, searchUseSites,
} from './core/sourceBrowse/symbolQuery';
import { Refusal, ToolError, ToolText } from './core/toolResult';
import { runTool } from './core/toolRun';
import { secondsText } from './core/windowHealth';

export interface SourceBrowseHandlerOptions {
    /** The deadline of a call. */
    timeoutMs: number;
}

export interface SourceFindArgs {
    /** A symbol name, plain or qualified. */
    name?: string;
    /** A source file: with `line` a use site, alone the file to outline. */
    fileFullPath?: string;
    /** A line of that file, counted from 1. */
    line?: number;
    limit?: number;
}

export interface SourceGetArgs {
    /** An id of `source_find`, or a name that is unique. */
    symbol?: string;
    what?: string;
    depth?: number;
    limit?: number;
    maxChars?: number;
}

/** What `source_get` returns. */
export const SOURCE_RELATIONS = ['definition', 'references', 'callers', 'callees', 'supertypes', 'subtypes', 'implementations'] as const;
export type SourceRelation = typeof SOURCE_RELATIONS[number];

const TIMEOUT_NOTE = 'clangd may be starting, indexing or parsing a large file; repeat the call.';
/** The languages the clangd extension serves. */
const C_FAMILY: ReadonlySet<string> = new Set(['c', 'cpp', 'cuda-cpp', 'objective-c', 'objective-cpp']);
/** Source files a translation unit can be primed with. */
const SOURCE_UNIT = /\.(c|cc|cpp|cxx|c\+\+|m|mm)$/i;
/** How long a name is asked again while a new client loads its index from the shards on disk. */
const INDEX_LOAD_MS = 1_000;
/** How long a name is asked again while clangd builds an index it does not have yet. */
const INDEX_BUILD_MS = 8_000;
/** A client is young this long after its first document: its index may still be loading. */
const YOUNG_MS = 5_000;
/** Changed units opened before a call at most. */
const REFRESH_UNITS = 8;
/** Files whose lines one reply quotes at most. */
const QUOTED_FILES = 80;
/** JSON-RPC "method not found". */
const METHOD_NOT_FOUND = -32601;
/** CMSIS Solution's `getClangdContext()` is waited for this long; then the setting is read. */
const CONTEXT_ASK_MS = 2_000;
/** Units looked into for the served context's own definition of a name the index has in another context's unit. */
const OWN_DEFINITION_UNITS = 8;

/** What one call works with. */
interface Session {
    client: LanguageClientLike;
    lookup: Lookup;
    roots: PathRoots;
    database: CompileDatabase;
    state: IndexState;
    /** The database's source files, the solution's own first. */
    units: string[];
    /** True while the index of this client may still be loading from disk. */
    young: boolean;
    /** True while clangd has not written a shard for every unit: it is still building the index. */
    building: boolean;
    deadline: number;
    /** The places the project already uses: every workspace folder, the pack root, the units under both spellings. */
    places: string[];
    /** The canonical paths of the database's source files. */
    unitPaths: string[];
    /** The folders of the active target's other images: its other contexts have their compile databases there. */
    others: string[];
    /** The source files of those folders' compile databases, canonical, each read when first asked about. */
    otherUnits: Map<string, string[] | undefined>;
}

/** The workspace folder that holds `file`, the innermost of several; undefined when none does. */
function ownerFolder(folders: readonly string[], file: string): string | undefined {
    const target = canonicalPath(file);
    return folders.filter((folder) => liesInside(target, canonicalPath(folder)) && !samePath(target, canonicalPath(folder)))
        .sort((a, b) => b.length - a.length)[0];
}

/** A trimmed string argument; undefined when it is empty or no string. */
function textOf(value: unknown): string | undefined {
    const text = typeof value === 'string' ? value.trim() : '';
    return text.length > 0 ? text : undefined;
}

/** A whole number within bounds, or the default. */
function bounded(value: unknown, fallback: number, least: number, most: number): number {
    return typeof value === 'number' && Number.isFinite(value) ? Math.min(Math.max(Math.round(value), least), most) : fallback;
}

/** A caught value's message. */
function messageOf(caught: unknown): string {
    return caught instanceof Error ? caught.message : String(caught);
}

/** The language client of the clangd extension as a `SourceIndex`. */
class ClientIndex implements SourceIndex {
    constructor(private readonly client: LanguageClientLike, private readonly host: SourceBrowseHost) { }

    get generation(): object {
        return this.client;
    }

    get server(): ServerInfo {
        const result = this.client.initializeResult;
        return {
            name: result?.serverInfo?.name,
            version: result?.serverInfo?.version,
            callHierarchy: Boolean(result?.capabilities?.callHierarchyProvider),
            typeHierarchy: Boolean(result?.capabilities?.typeHierarchyProvider),
        };
    }

    async request<T>(method: string, params: unknown, deadline: number): Promise<T> {
        const remaining = deadline - this.host.clock.now();
        if (remaining <= 0) {
            throw new ToolError('TIMEOUT', `clangd was not asked (${method}): the call's time is up.`, TIMEOUT_NOTE);
        }
        const cancellation = this.host.cancellation?.();
        try {
            const answered = await settleWithin(this.client.sendRequest(method, params, cancellation?.token), remaining, this.host.clock);
            if (answered === undefined) {
                cancellation?.cancel();
                throw new ToolError('TIMEOUT', `clangd did not answer ${method} within ${secondsText(remaining)}.`, TIMEOUT_NOTE);
            }
            return answered.value as T;
        } catch (caught) {
            const code = (caught as { code?: unknown } | null | undefined)?.code;
            if (!(caught instanceof ToolError) && typeof code === 'number') {
                throw new LspError(code, messageOf(caught));
            }
            throw caught;
        } finally {
            cancellation?.dispose();
        }
    }

    async open(file: string): Promise<OpenedDocument> {
        const document = await this.host.openDocument(file);
        if (!C_FAMILY.has(document.languageId)) {
            throw new Refusal('INVALID_ARGUMENT',
                `${file} is no C or C++ document for VS Code (language '${document.languageId}'), so clangd does not serve it.`,
                'A symbol of an assembler file is not in the source index: lookup_symbol reads it from the image.');
        }
        return document;
    }
}

export class SourceBrowseHandler {
    private callCounter = 0;
    private database: { key: string; value: CompileDatabase } | undefined;
    /** Per client: the compile database folders a document was opened for, and when the first one was. */
    private readonly primed = new WeakMap<object, { folders: Set<string>; at: number }>();

    constructor(private readonly host: SourceBrowseHost, private readonly options: SourceBrowseHandlerOptions) { }

    // ------------------------------------------------------------------ tools

    public handleSourceFind(args: SourceFindArgs = {}): Promise<ToolText> {
        return this.run('source_find', args, async (log, deadline) => {
            const name = textOf(args.name);
            const given = textOf(args.fileFullPath);
            const line = typeof args.line === 'number' ? Math.round(args.line) : undefined;
            if (line !== undefined && given === undefined) {
                return 'line needs fileFullPath: the file the line is in.';
            }
            if (name === undefined && given === undefined) {
                return 'Pass name (a symbol, e.g. osThreadNew), or fileFullPath with line (and name) for a symbol used there, or fileFullPath alone for the outline of the file.';
            }
            if (line !== undefined && line < 1) {
                return 'line counts from 1.';
            }
            const limit = bounded(args.limit, 20, 1, 100);
            const session = await this.connect('source_find', deadline, log);
            const { lookup, roots } = session;
            let body: string;
            if (given !== undefined) {
                const file = this.fileArgument(given, session);
                const shown = displayPath(file, roots);
                if (line === undefined && name === undefined) {
                    body = renderOutline(shown, await outlineOf(lookup, file), limit);
                } else {
                    const place = line !== undefined ? await placeOfUseSite(lookup, file, line - 1, name, shown) : await placeInFile(lookup, file, name ?? '', shown);
                    const symbol = await describeAt(lookup, place);
                    body = symbol === undefined
                        ? `clangd knows nothing at ${shown}:${place.position.line + 1}: the place may lie in a comment, a string, or a region the preprocessor leaves out for this target.`
                        : renderCard(symbol, roots, await this.counts(lookup, symbol));
                }
            } else {
                const found = await this.byName(session, name ?? '', limit);
                body = typeof found === 'string' ? found : renderCard(found, roots, await this.counts(lookup, found), session.state);
            }
            return this.reply(session, body, DEFAULT_MAX_CHARS);
        });
    }

    public handleSourceGet(args: SourceGetArgs = {}): Promise<ToolText> {
        return this.run('source_get', args, async (log, deadline) => {
            const given = textOf(args.symbol);
            const what = textOf(args.what);
            if (given === undefined || what === undefined) {
                return `Pass symbol (an id of source_find, or a name that is unique) and what (${SOURCE_RELATIONS.join(', ')}).`;
            }
            if (!(SOURCE_RELATIONS as readonly string[]).includes(what)) {
                return `what '${what}' is none of ${SOURCE_RELATIONS.join(', ')}.`;
            }
            const limit = bounded(args.limit, 30, 1, 200);
            const depth = bounded(args.depth, 1, 1, 3);
            const maxChars = bounded(args.maxChars, DEFAULT_MAX_CHARS, 500, 60_000);
            const session = await this.connect('source_get', deadline, log);
            const symbol = await this.symbolOf(session, given, limit);
            const body = typeof symbol === 'string' ? symbol : await this.relation(session, symbol, what as SourceRelation, depth, limit);
            // A name that led to a definition another context builds: the answer says which definition it is about.
            const note = typeof symbol === 'string' ? undefined : outsideNote(symbol, session.state, session.roots);
            return this.reply(session, note === undefined ? body : `Note: ${note}\n${body}`, maxChars);
        });
    }

    // --------------------------------------------------------------- one call

    /** The reply: the state of the index as it is now, after the call's own requests, then the answer, within the budget. */
    private reply(session: Session, body: string, maxChars: number): string {
        const state: IndexState = { ...session.state, coverage: indexCoverage(session.database) ?? session.state.coverage };
        return fitBudget(`${renderIndexState(state, session.roots)}\n\n${body}`, maxChars);
    }

    /**
     * Refuses a path on a network share the project does not use, before
     * anything looks at it: on Windows even a check that it exists contacts
     * the server, and may send the user's credentials (`mayProbe`).
     */
    private refuseForeignShare(file: string, session: Session, what: string): void {
        if (!mayProbe(file, session.places)) {
            throw new ToolError('INVALID_ARGUMENT',
                `${what} lies on the network share ${networkShareOf(file)}, which holds neither the first workspace folder, the pack root nor a unit of the compile database: it is not opened.`,
                'Pass a file of the project; a file of another share is read only when the user opens a folder there.');
        }
    }

    /** The absolute, existing file a path argument names. */
    private fileArgument(given: string, session: Session): string {
        const { roots } = session;
        const file = resolvePath(given, roots);
        if (file !== undefined) {
            this.refuseForeignShare(file, session, `fileFullPath '${given}'`);
        }
        if (file === undefined || !fs.existsSync(file)) {
            throw new Refusal('INVALID_ARGUMENT', `fileFullPath '${given}' is not a file${file !== undefined && file !== given ? ` (${file})` : ''}.`,
                `Pass an absolute path, a path relative to the first workspace folder, or ${PACK_ROOT_VARIABLE}/… as the replies write it.`);
        }
        return canonicalPath(file);
    }

    /** The folder `clangd.arguments` names, variables substituted; undefined when it names none. */
    private settingFolder(folder: string): string | undefined {
        const written = compileCommandsDirOf(this.host.clangdSettings().arguments);
        if (written === undefined) {
            return undefined;
        }
        const substituted = substituteVariables(written, (name) => this.host.variable(name));
        return path.resolve(folder, substituted);
    }

    /** The folder clangd reads its compile database from, as far as the window's settings and folders say. */
    private databaseFolder(what: string, folder: string): string {
        const written = this.settingFolder(folder);
        if (written !== undefined) {
            return written;
        }
        // What clangd finds by itself for a file in the folder: the folder, then its build folder.
        for (const candidate of [folder, path.join(folder, 'build')]) {
            if (fs.existsSync(path.join(candidate, 'compile_commands.json'))) {
                return candidate;
            }
        }
        // CMSIS Solution writes the setting after its own convert; a solution that an API convert repaired has none until a project is chosen.
        const choose = this.host.solutionClangd?.().set !== undefined
            ? 'cmsis_action {action:\'clangd_context\', project} with a *.cproject.yml of the solution makes it write the setting now. '
            : '';
        throw new Refusal('TOOL_DISABLED',
            `${what} not attempted: clangd is not pointed at a compile database (no --compile-commands-dir in the setting clangd.arguments, `
            + 'and no compile_commands.json in the workspace folder).',
            'CMSIS Solution writes the setting for a loaded solution when cmsis-csolution.generateClangSetup is on (the default), after its own convert. '
            + choose
            + 'If the solution does not convert, cmsis_action {action:\'convert\'} shows why; '
            + 'the Arm Environment Manager may be waiting for the user to allow the activation of the tools.');
    }

    /** The compile database of `folder`, read again when its file changed. */
    private databaseOf(what: string, folder: string, roots: PathRoots): CompileDatabase {
        const file = path.join(folder, 'compile_commands.json');
        let key: string | undefined;
        let absent = false;
        try {
            const stat = fs.statSync(file);
            key = `${file}:${stat.size}:${stat.mtimeMs}`;
        } catch (caught) {
            key = undefined;
            const code = (caught as { code?: unknown } | null)?.code;
            absent = code === 'ENOENT' || code === 'ENOTDIR';
        }
        if (key !== undefined && this.database?.key === key) {
            return this.database.value;
        }
        const value = key === undefined ? undefined : readCompileDatabase(folder);
        if (key === undefined || value === undefined) {
            // Only a file that is not there is a routine state; one that is there and cannot be read or parsed is an error.
            throw new (absent ? Refusal : ToolError)('TOOL_DISABLED',
                `${what} not attempted: the folder clangd is pointed at, ${displayPath(folder, roots)}, has no compile_commands.json.`,
                'cbuild writes it without a build (the setup CMSIS Solution runs for a loaded solution) and with every build: '
                + 'cmsis_action {action:\'convert\'} shows why the setup failed, cmsis_action {action:\'build\'} writes it too. '
                + 'The Arm Environment Manager may be waiting for the user to allow the activation of the tools.');
        }
        this.database = { key, value };
        return value;
    }

    /**
     * CMSIS Solution's clangd context: undefined when it offers no
     * `getClangdContext()`, answers none, fails or does not answer within
     * `CONTEXT_ASK_MS`. Then the setting is read, as before that API.
     */
    private async solutionContext(deadline: number, log: PackDocsLog): Promise<SolutionClangdContext | undefined> {
        const get = this.host.solutionClangd?.().get;
        if (get === undefined) {
            return undefined;
        }
        try {
            const answered = await settleWithin(get(), Math.max(0, Math.min(CONTEXT_ASK_MS, deadline - this.host.clock.now())), this.host.clock);
            if (answered === undefined) {
                log.debug('CMSIS Solution did not answer getClangdContext() in time: the setting clangd.arguments is read');
            }
            const context = answered?.value;
            return typeof context?.compileCommandsDir === 'string' && context.compileCommandsDir.length > 0 ? context : undefined;
        } catch (caught) {
            log.debug(`getClangdContext() failed (${messageOf(caught)}): the setting clangd.arguments is read`);
            return undefined;
        }
    }

    /** Everything a call needs, or the refusal that says what is missing. */
    private async connect(what: string, deadline: number, log: PackDocsLog): Promise<Session> {
        const folders = this.host.workspaceFolders();
        if (folders.length === 0) {
            const refused = noWorkspaceRefusal(what);
            throw new Refusal(refused.code, refused.message, refused.hint, refused.data);
        }
        const notes: string[] = [];
        const fromSolution = await this.solutionContext(deadline, log);
        // The workspace folder that holds the context's project, else the first: relative paths and ids start there.
        const owner = fromSolution === undefined ? undefined : ownerFolder(folders, fromSolution.projectFile);
        const solution = canonicalPath(owner ?? folders[0]);
        const packRoot = await this.host.packRoot().catch(() => undefined);
        const roots: PathRoots = { solution, packRoot: packRoot === undefined ? undefined : canonicalPath(packRoot) };
        // The running clangd reads the folder the setting named when it started; CMSIS Solution can be a step ahead of it.
        const setting = this.settingFolder(folders[0]);
        let folder: string;
        let contextName: string | undefined;
        if (fromSolution !== undefined && (setting === undefined || samePath(canonicalPath(setting), canonicalPath(fromSolution.compileCommandsDir)))) {
            folder = fromSolution.compileCommandsDir;
            contextName = fromSolution.context;
        } else {
            folder = setting ?? this.databaseFolder(what, folders[0]);
            contextName = contextNameOf(folder);
            if (fromSolution !== undefined) {
                notes.push(`CMSIS Solution has set up ${fromSolution.context} for clangd, but the setting clangd.arguments still names this folder: `
                    + 'the answers are from it until clangd restarts with the new setup.');
            }
        }
        const database = this.databaseOf(what, folder, roots);
        const settings = this.host.clangdSettings();
        const client = await acquireClangdClient(this.host.clangdExtension(), settings, what, this.host.clock, deadline);
        const index = new ClientIndex(client, this.host);
        const lookup = new Lookup(index, this.host.clock, deadline, (file, maxChars) => this.host.readText(file, maxChars), canonicalPath);

        const sources = database.units.filter((unit) => SOURCE_UNIT.test(unit));
        const canonicalSources = sources.map(canonicalPath);
        const own = sources.filter((unit, at) => canonicalSources[at].startsWith(solution + path.sep));
        const units = [...own, ...sources.filter((unit) => !own.includes(unit))];
        const youngSince = await this.prime(lookup, client, folder, units, log);
        let coverage = indexCoverage(database);
        if (coverage !== undefined && coverage.stale.length > 0) {
            await this.refresh(lookup, coverage.stale, log);
            coverage = indexCoverage(database);
        }
        const state: IndexState = {
            context: contextName, folder: canonicalPath(folder), coverage, server: index.server.version,
            notes: notes.length > 0 ? notes : undefined, canSwitch: this.host.solutionClangd?.().set !== undefined,
        };
        const images = ((await this.host.activeImageFolders?.().catch(() => undefined)) ?? []).map(canonicalPath);
        if (images.length > 0 && !images.some((image) => image === state.folder)) {
            state.otherThanActive = images;
        }
        const others = [...new Set(images.filter((image) => !samePath(image, state.folder)))];
        const building = coverage === undefined || coverage.indexed < coverage.total;
        const young = this.host.clock.now() - youngSince < YOUNG_MS;
        const places = [...folders, solution, ...(roots.packRoot === undefined ? [] : [roots.packRoot]), ...database.units, ...canonicalSources];
        return { client, lookup, roots, database, state, units, young, building, deadline, places, unitPaths: canonicalSources, others, otherUnits: new Map() };
    }

    /**
     * clangd loads a compile database and its index with the first document
     * it is told about, so a client that has none yet is given one unit.
     * Returns when this client got its first document.
     */
    private async prime(lookup: Lookup, client: LanguageClientLike, folder: string, units: readonly string[], log: PackDocsLog): Promise<number> {
        let state = this.primed.get(client);
        if (state === undefined) {
            state = { folders: new Set(), at: this.host.clock.now() };
            this.primed.set(client, state);
        }
        if (state.folders.has(folder)) {
            return state.at;
        }
        for (const unit of units.filter((candidate) => fs.existsSync(candidate)).slice(0, 3)) {
            try {
                await lookup.document(unit);
                state.folders.add(folder);
                log.debug(`opened ${unit}: clangd loads ${folder} and its index with it`);
                break;
            } catch (caught) {
                log.debug(`${unit} could not be opened for clangd: ${messageOf(caught)}`);
            }
        }
        return state.at;
    }

    /** Units that changed on disk after clangd indexed them are opened, so that it reads them again. */
    private async refresh(lookup: Lookup, stale: readonly string[], log: PackDocsLog): Promise<void> {
        for (const unit of stale.slice(0, REFRESH_UNITS)) {
            if (!lookup.hasTime(3_000)) {
                return;
            }
            try {
                // The outline is answered when the file is parsed, and with that its part of the index is new.
                await outlineOf(lookup, unit);
                log.debug(`${unit} is newer than its index: opened for clangd`);
            } catch (caught) {
                log.debug(`${unit} is newer than its index and could not be opened: ${messageOf(caught)}`);
            }
        }
    }

    /**
     * The index's hits for a name, asked again with a growing pause for at
     * most `forMs` while none is the name. With `untilBuilt` the asking also
     * ends once every unit has its shard: then the index has nothing more to
     * bring.
     */
    private async awaited(session: Session, name: string, first: RankedHits, forMs: number, untilBuilt: boolean): Promise<RankedHits> {
        const clock = this.host.clock;
        const until = Math.min(session.deadline - 2_000, clock.now() + forMs);
        let ranked = first;
        let wait = 100;
        while (ranked.exact.length === 0 && clock.now() + wait < until) {
            await new Promise<void>((resolve) => {
                clock.startTimer(wait, resolve);
            });
            wait = Math.min(wait * 2, 1_000);
            ranked = rankHits(await session.lookup.symbols(name), name);
            const coverage = untilBuilt ? indexCoverage(session.database) : undefined;
            if (coverage !== undefined && coverage.indexed >= coverage.total) {
                break;
            }
        }
        return ranked;
    }

    /**
     * The context of the active target that compiles `file` as a translation
     * unit while the context clangd serves does not; undefined for every
     * other file. A header is no unit. A file both contexts compile is the
     * served one's too. A source file no compile database names is built with
     * the unit that includes it. None of these is outside the context, so a
     * symbol in them gets no remark.
     */
    private outsideOwner(session: Session, file: string): string | undefined {
        if (session.others.length === 0 || !SOURCE_UNIT.test(file) || session.unitPaths.some((unit) => samePath(unit, file))) {
            return undefined;
        }
        for (const folder of session.others) {
            if (!session.otherUnits.has(folder)) {
                session.otherUnits.set(folder, readCompileDatabase(folder)?.units.filter((unit) => SOURCE_UNIT.test(unit)).map(canonicalPath));
            }
            if (session.otherUnits.get(folder)?.some((unit) => samePath(unit, file))) {
                return contextNameOf(folder) ?? displayPath(folder, session.roots);
            }
        }
        return undefined;
    }

    /** The other contexts of the active target, by name: the ones whose folder has a compile database and says which context it is. */
    private otherContexts(session: Session): string[] {
        const names = session.others.filter((folder) => fs.existsSync(path.join(folder, 'compile_commands.json'))).map((folder) => contextNameOf(folder));
        return [...new Set(names.filter((context): context is string => context !== undefined && context !== session.state.context))];
    }

    /** True when clangd restarted since `client` was the one in use, or is not running. */
    private restartedSince(client: LanguageClientLike | undefined): boolean {
        return client !== undefined && (!isRunning(client) || this.currentClient() !== client);
    }

    /**
     * The definition of `name` in the served context's own units, looked for
     * in the units whose text has the name: at a place of such a unit clangd
     * answers from the unit itself, not from the index. The place asked
     * about is the unit's outline entry of the name where it has one, since
     * the first place the name stands can lie in a branch the preprocessor
     * leaves out (`SystemCoreClock`, defined once per compiler), where
     * clangd knows nothing; else that first place, which leads to the
     * definition when the unit has it further down. Without a definition,
     * the first place the name stands in a unit is handed back, for the
     * reply to tell a use without a definition from no use. The units with the file
     * name of `elsewhere`, the file of the other context's definition, come
     * first: each project has its copy of such a file (the device's system
     * file, a configuration file).
     */
    private async ownDefinition(session: Session, name: string, elsewhere: string): Promise<{ own?: ResolvedSymbol; usedAt?: FilePlace }> {
        const { lookup } = session;
        const sameName = (unit: string): boolean => path.basename(unit).toLowerCase() === path.basename(elsewhere).toLowerCase();
        const units = [...session.units.filter(sameName), ...session.units.filter((unit) => !sameName(unit))];
        const limits = { ...(isQualified(name) ? QUALIFIED_USE_SITE_LIMITS : USE_SITE_LIMITS), places: OWN_DEFINITION_UNITS, perFile: 1 };
        const client = this.currentClient();
        // The index's answer stands when a place cannot be asked about; only a restart ends the call, for run() to repeat it.
        const unlessRestarted = (caught: unknown): undefined => {
            if (this.restartedSince(client)) {
                throw caught;
            }
            return undefined;
        };
        const sites = await searchUseSites(lookup, units, name, limits);
        for (const site of sites) {
            if (!lookup.hasTime(3_000)) {
                break;
            }
            const listed = await placeInOutline(lookup, site.file, name).catch(unlessRestarted);
            const symbol = await describeAt(lookup, listed ?? site).catch(unlessRestarted);
            if (symbol?.definition !== undefined && isSymbolNamed(symbol, name) && this.outsideOwner(session, symbol.definition.file) === undefined) {
                return { own: symbol };
            }
        }
        return { usedAt: sites[0] };
    }

    /**
     * A symbol the index answered by name, held against the served context.
     * clangd keeps one index entry for a name two projects define (`main`,
     * the symbols of a file each project has a copy of), and the entry's
     * place can be in the other project's file once clangd has read it. When
     * the definition lies in a unit only another context of the active
     * target compiles, the served context's own definition is answered
     * instead where its units have one; `outside` says which of the two the
     * reply shows.
     */
    private async inContext(session: Session, name: string, symbol: ResolvedSymbol): Promise<ResolvedSymbol> {
        const place = symbol.definition;
        const owner = place === undefined ? undefined : this.outsideOwner(session, place.file);
        if (place === undefined || owner === undefined) {
            return symbol;
        }
        const { own, usedAt } = await this.ownDefinition(session, name, place.file);
        if (own !== undefined) {
            own.outside = { place, owner, shown: false };
            return own;
        }
        symbol.outside = { place, owner, shown: true, usedAt };
        return symbol;
    }

    /**
     * What the hits that are the name answer: a symbol for one, a list for
     * several, nothing for none. A hit in a unit only another context of the
     * active target compiles counts only while the served context has no hit
     * of the name.
     */
    private async fromHits(session: Session, name: string, ranked: RankedHits, limit: number): Promise<ResolvedSymbol | string | undefined> {
        const { lookup, roots } = session;
        const placed: Candidate[] = ranked.exact.map((hit) => {
            const place: FilePlace = placeOfHit(lookup, hit);
            return { hit, place, owner: this.outsideOwner(session, place.file) };
        });
        const inside = placed.filter((entry) => entry.owner === undefined);
        const taken = inside.length > 0 ? inside : placed;
        const leftOut = inside.length > 0 ? placed.filter((entry) => entry.owner !== undefined) : [];
        if (taken.length === 1) {
            const { hit, place } = taken[0];
            const asked = ranked.caseInsensitive ? hit.name : name;
            const resolved = await describeAt(lookup, place, hit);
            // A stale place of the index holds another symbol now: the search for a use goes on, as for a name the index lacks.
            if (resolved === undefined || !isSymbolNamed(resolved, asked)) {
                return undefined;
            }
            if (leftOut.length > 0) {
                resolved.outside = { place: leftOut[0].place, owner: leftOut[0].owner ?? '', shown: false };
                return resolved;
            }
            return this.inContext(session, asked, resolved);
        }
        if (taken.length > 1) {
            return renderCandidates(name, taken, roots, limit, ranked.caseInsensitive, leftOut);
        }
        return undefined;
    }

    /**
     * The symbol a name means: the one the index has, else the one a use in
     * the translation units leads to. A text when there are several, or none.
     *
     * The index of a client that just got its first document loads within a
     * second from the shards on disk, so the name is asked again that long.
     * A use site is looked for next, since it answers at once for a macro,
     * which the index never has by name. Only when clangd is still building
     * its index is the name then waited for longer.
     */
    private async byName(session: Session, name: string, limit: number): Promise<ResolvedSymbol | string> {
        const { lookup, roots } = session;
        let ranked = rankHits(await lookup.symbols(name), name);
        if (ranked.exact.length === 0 && session.young) {
            ranked = await this.awaited(session, name, ranked, INDEX_LOAD_MS, false);
        }
        const indexed = await this.fromHits(session, name, ranked, limit);
        if (indexed !== undefined) {
            return indexed;
        }
        // A macro, a local, or a symbol the index does not have: any place that uses the name leads to it.
        // For a qualified name the place has to be the symbol of that scope, where clangd names one.
        const client = this.currentClient();
        for (const site of await searchUseSites(lookup, session.units, name)) {
            // Only clangd's own refusal at that place means nothing is there; a lost connection, a restart
            // and a timeout go to run(), which asks the new client once or answers as for any call.
            const symbol = await describeAt(lookup, site).catch((caught: unknown) => {
                if (caught instanceof LspError && !this.restartedSince(client)) {
                    return undefined;
                }
                throw caught;
            });
            if (symbol !== undefined && isSymbolNamed(symbol, name)) {
                symbol.foundBy = `from its use at ${displayPath(site.file, roots)}:${site.position.line + 1} (not in the index by name)`;
                return symbol;
            }
        }
        if (session.building) {
            ranked = await this.awaited(session, name, ranked, INDEX_BUILD_MS, true);
            const late = await this.fromHits(session, name, ranked, limit);
            if (late !== undefined) {
                return late;
            }
        }
        return renderNotFound(name, ranked.near, { ...session.state, otherContexts: this.otherContexts(session) }, roots);
    }

    /** The symbol an id or a name means; a text when it cannot be told. */
    private async symbolOf(session: Session, given: string, limit: number): Promise<ResolvedSymbol | string> {
        const { lookup, roots } = session;
        const id = parseSymbolId(given, roots);
        if (id === undefined) {
            return this.byName(session, given, limit);
        }
        this.refuseForeignShare(id.file, session, `The id ${given}`);
        if (fs.existsSync(id.file)) {
            const file = canonicalPath(id.file);
            const lines = (await lookup.document(file)).text.split(/\r?\n/);
            const stated = positionOf(id);
            const word = unqualified(id.name);
            // The id is the place of the name, which has to stand there as a whole name: a longer name that begins
            // with it is another symbol. When the file changed since, the name is looked for nearby.
            const position = occurrences(lines[stated.line] ?? '', word).includes(stated.character) ? stated : findNear(lines, stated.line, word, 30);
            if (position !== undefined) {
                const symbol = await describeAt(lookup, { file, position });
                if (symbol !== undefined) {
                    return symbol;
                }
            }
        }
        const found = await this.byName(session, id.name, limit);
        return typeof found === 'string' ? `The id ${given} no longer names a place where '${id.name}' stands.\n${found}` : found;
    }

    /** How often each relation of the symbol occurs; a count that fails or would take too long is left out. */
    private async counts(lookup: Lookup, symbol: ResolvedSymbol): Promise<RelationCounts> {
        const counts: RelationCounts = {};
        if (!lookup.hasTime(2_000)) {
            return counts;
        }
        const server = lookup.index.server;
        const total = (direction: CallDirection | TypeDirection, calls: boolean): Promise<number | undefined> =>
            (calls ? callHierarchy(lookup, symbol.at, direction as CallDirection, 1, 1_000) : typeHierarchy(lookup, symbol.at, direction as TypeDirection, 1, 1_000))
                .then((hierarchy) => (hierarchy.applies ? hierarchy.count : undefined), () => undefined);
        const callable = isCallable(symbol.kind) && server.callHierarchy;
        const record = isRecord(symbol.kind) && server.typeHierarchy;
        const [references, callers, callees, supertypes, subtypes] = await Promise.all([
            referencesOf(lookup, symbol.at).then((found) => ({ count: found.places.length, files: found.files }), () => undefined),
            callable ? total('callers', true) : undefined,
            callable ? total('callees', true) : undefined,
            record ? total('supertypes', false) : undefined,
            record ? total('subtypes', false) : undefined,
        ]);
        return { references, callers, callees, supertypes, subtypes };
    }

    /** The lines of the files a reply quotes. */
    private async reader(lookup: Lookup, files: Iterable<string>): Promise<LineReader> {
        const texts = new Map<string, string[] | undefined>();
        for (const file of new Set(files)) {
            if (texts.size >= QUOTED_FILES || !lookup.hasTime(500)) {
                break;
            }
            texts.set(file, await lookup.lines(file));
        }
        return (file, line) => texts.get(file)?.[line];
    }

    /** One relation of a symbol, as text. */
    private async relation(session: Session, symbol: ResolvedSymbol, what: SourceRelation, depth: number, limit: number): Promise<string> {
        const { lookup, roots } = session;
        const server = lookup.index.server;
        switch (what) {
            case 'definition': {
                const place = symbol.definition ?? symbol.declaration;
                if (place === undefined) {
                    return `clangd knows no definition and no declaration of ${symbol.name}.`;
                }
                const extent = await definitionExtent(lookup, place).catch(() => undefined);
                const defined = symbol.definition !== undefined ? 'defined' : 'declared (the index has no definition)';
                return renderDefinition(symbol, place, extent, await lookup.lines(place.file), roots, defined);
            }
            case 'references': {
                const references = await referencesOf(lookup, symbol.at);
                return renderReferences(symbol, references, roots, await this.reader(lookup, references.places.map((place) => place.file)), limit);
            }
            case 'callers':
            case 'callees': {
                if (!server.callHierarchy) {
                    return `This clangd (${server.version ?? 'unknown version'}) offers no call hierarchy.`;
                }
                try {
                    const hierarchy = await callHierarchy(lookup, symbol.at, what, depth, limit);
                    return renderHierarchy(symbol, what, hierarchy, roots, await this.reader(lookup, siteFiles(hierarchy.nodes)), depth);
                } catch (caught) {
                    if (caught instanceof LspError && caught.code === METHOD_NOT_FOUND) {
                        return `This clangd (${server.version ?? 'unknown version'}) does not answer ${what}; callees came with clangd 20.`;
                    }
                    throw caught;
                }
            }
            case 'supertypes':
            case 'subtypes': {
                if (!server.typeHierarchy) {
                    return `This clangd (${server.version ?? 'unknown version'}) offers no type hierarchy.`;
                }
                const hierarchy = await typeHierarchy(lookup, symbol.at, what, depth, limit);
                return renderHierarchy(symbol, what, hierarchy, roots, () => undefined, depth);
            }
            case 'implementations': {
                const places = await implementationsOf(lookup, symbol.at);
                return renderImplementations(symbol, places, roots, await this.reader(lookup, places.map((place) => place.file)), limit);
            }
        }
    }

    /**
     * The timeout fence and trace of one call, as for the build-artefact
     * tools. A call that lost its client to a restart of clangd is made once
     * more with the new one; a refusal of clangd becomes a `ToolError`.
     */
    private run(tool: string, args: object, body: (log: PackDocsLog, deadline: number) => Promise<string>): Promise<ToolText> {
        return runTool(tool, ++this.callCounter, args, this.host.log, { defaultTimeoutMs: this.options.timeoutMs, timeoutNote: TIMEOUT_NOTE }, async (log, deadline) => {
            for (let attempt = 1; ; attempt++) {
                const before = this.currentClient();
                try {
                    return await body(log, deadline);
                } catch (caught) {
                    if (caught instanceof ToolError) {
                        throw caught;
                    }
                    if (attempt === 1 && this.restartedSince(before) && this.host.clock.now() + 1_000 < deadline) {
                        log.info(`clangd restarted during the call (${messageOf(caught)}): asking the new client`);
                        continue;
                    }
                    if (caught instanceof LspError) {
                        throw new ToolError('TASK_FAILED', `clangd refused the request: ${caught.message} (${caught.code}).`,
                            'The Output channel "clangd" has its log; if it persists, "clangd: Restart language server" starts it again.');
                    }
                    throw caught;
                }
            }
        });
    }

    /** The client the clangd extension has now, without activating it or waiting. */
    private currentClient(): LanguageClientLike | undefined {
        try {
            const extension = this.host.clangdExtension();
            const surface = extension?.isActive ? extension.exports as { getApi?: (version: number) => { languageClient?: LanguageClientLike } } : undefined;
            return surface?.getApi?.(1)?.languageClient ?? undefined;
        } catch {
            return undefined;
        }
    }
}

/** The files the call sites of a hierarchy lie in. */
function siteFiles(nodes: readonly HierarchyNode[]): string[] {
    const files: string[] = [];
    for (const node of nodes) {
        files.push(...node.sites.map((site) => site.file), ...siteFiles(node.children));
    }
    return files;
}
