"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.activate = activate;
exports.deactivate = deactivate;
const vscode = require("vscode");
const compiler_1 = require("./compiler");
const ASM_SCHEME = 'cembly-asm';
class AsmVirtualDocumentProvider {
    _onDidChange = new vscode.EventEmitter();
    onDidChange = this._onDidChange.event;
    contents = new Map();
    update(uri, content) {
        this.contents.set(uri.toString(), content);
        this._onDidChange.fire(uri);
    }
    delete(uri) {
        this.contents.delete(uri.toString());
        this._onDidChange.fire(uri);
    }
    dispose() {
        this._onDidChange.dispose();
    }
    provideTextDocumentContent(uri) {
        return this.contents.get(uri.toString()) ?? '; Compiling...';
    }
}
class AsmCodeLensProvider {
    _onDidChangeCodeLenses = new vscode.EventEmitter();
    onDidChangeCodeLenses = this._onDidChangeCodeLenses.event;
    analyses = new Map();
    setAnalysis(docUri, analysis) {
        this.analyses.set(docUri.toString(), analysis);
        this._onDidChangeCodeLenses.fire();
    }
    clearAnalysis(docUri) {
        this.analyses.delete(docUri.toString());
        this._onDidChangeCodeLenses.fire();
    }
    dispose() {
        this._onDidChangeCodeLenses.dispose();
    }
    provideCodeLenses(document) {
        const analysis = this.analyses.get(document.uri.toString());
        if (!analysis) {
            return [];
        }
        const lenses = [];
        for (const fn of analysis.functions) {
            if (fn.startLine >= document.lineCount) {
                continue;
            }
            const range = new vscode.Range(fn.startLine, 0, fn.startLine, 0);
            let deltaBadge = '';
            if (fn.deltaFromPrevious !== null && fn.deltaFromPrevious !== 0) {
                const sign = fn.deltaFromPrevious > 0 ? '+' : '';
                deltaBadge = ` (${sign}${fn.deltaFromPrevious})`;
            }
            const simdBadge = fn.isVectorized ? ' | ⚡ SIMD' : '';
            const peekCommand = fn.asmStartLine === null
                ? undefined
                : {
                    title: 'Peek Assembly',
                    command: 'cembly.peekAssembly',
                    arguments: [document.uri, fn.startLine, fn.asmStartLine]
                };
            const title = `$(cpu) ${fn.instructionCount} instrs${deltaBadge} | ${fn.branchCount} branches${simdBadge}${peekCommand ? ' — Peek Assembly' : ''}`;
            lenses.push(new vscode.CodeLens(range, peekCommand && { ...peekCommand, title }));
        }
        return lenses;
    }
}
function activate(context) {
    const compiler = new compiler_1.CAssemblyCompiler();
    const virtualProvider = new AsmVirtualDocumentProvider();
    const codeLensProvider = new AsmCodeLensProvider();
    const analysisCache = new Map();
    const debounceTimers = new Map();
    const activeCompileRequests = new Map();
    const activeCompileVersions = new Map();
    const outputChannel = vscode.window.createOutputChannel('Cembly');
    let nextCompileRequest = 0;
    context.subscriptions.push(outputChannel);
    // Status bar optimization toggle
    const statusBarItem = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Right, 100);
    statusBarItem.command = 'cembly.cycleOptLevel';
    context.subscriptions.push(statusBarItem);
    const updateStatusBar = () => {
        const cfg = vscode.workspace.getConfiguration('cembly');
        statusBarItem.text = `$(chip) Cembly: ${cfg.get('optimizationLevel', '-O2')}`;
        statusBarItem.tooltip = 'Click to cycle Cembly optimization level';
        statusBarItem.show();
    };
    updateStatusBar();
    // Editor Decorations
    const cursorGhostDecoration = vscode.window.createTextEditorDecorationType({
        after: {
            margin: '0 0 0 24px',
            color: new vscode.ThemeColor('editorCodeLens.foreground'),
            fontStyle: 'italic'
        }
    });
    const hotLineDecoration = vscode.window.createTextEditorDecorationType({
        isWholeLine: true,
        backgroundColor: 'rgba(255, 165, 0, 0.08)',
        overviewRulerColor: 'rgba(255, 165, 0, 0.6)',
        overviewRulerLane: vscode.OverviewRulerLane.Right
    });
    const eliminatedLineDecoration = vscode.window.createTextEditorDecorationType({
        opacity: '0.55'
    });
    context.subscriptions.push(cursorGhostDecoration, hotLineDecoration, eliminatedLineDecoration, virtualProvider, codeLensProvider, vscode.workspace.registerTextDocumentContentProvider(ASM_SCHEME, virtualProvider), vscode.languages.registerCodeLensProvider({ language: 'c' }, codeLensProvider));
    const getVirtualAsmUri = (cUri) => {
        return vscode.Uri.from({
            scheme: ASM_SCHEME,
            authority: cUri.authority,
            path: `${cUri.path}.s`,
            query: cUri.toString()
        });
    };
    const applyDecorations = (editor) => {
        if (editor.document.languageId !== 'c') {
            return;
        }
        const analysis = analysisCache.get(editor.document.uri.toString());
        if (!analysis) {
            return;
        }
        // 1. Cursor-line ghost assembly preview
        const cursorLine = editor.selection.active.line;
        const lineInfo = analysis.lineMap.get(cursorLine);
        if (lineInfo && lineInfo.instructions.length > 0) {
            const preview = lineInfo.instructions.slice(0, 3).join(' ; ');
            const extra = lineInfo.instructions.length > 3 ? ` (+${lineInfo.instructions.length - 3} more)` : '';
            const lineEnd = editor.document.lineAt(cursorLine).range.end;
            editor.setDecorations(cursorGhostDecoration, [
                {
                    range: new vscode.Range(lineEnd, lineEnd),
                    renderOptions: {
                        after: { contentText: `// ${preview}${extra}` }
                    }
                }
            ]);
        }
        else {
            editor.setDecorations(cursorGhostDecoration, []);
        }
        // 2. Heat-map & dead-code decorations inside function bodies
        const hotRanges = [];
        const eliminatedRanges = [];
        for (const fn of analysis.functions) {
            const lastLine = Math.min(fn.endLine, editor.document.lineCount - 1);
            for (let line = fn.startLine + 1; line < lastLine; line++) {
                const sourceLine = editor.document.lineAt(line).text;
                const text = sourceLine.trim();
                if (analysis.nonCodeLines.has(line) ||
                    !text ||
                    text === '{' ||
                    text === '}') {
                    continue;
                }
                const info = analysis.lineMap.get(line);
                if (!info || info.instructions.length === 0) {
                    eliminatedRanges.push({
                        range: new vscode.Range(line, 0, line, sourceLine.length),
                        hoverMessage: 'No assembly instructions were mapped to this source line.'
                    });
                }
                else if (info.instructions.length >= 6 || info.branches >= 2) {
                    hotRanges.push({
                        range: new vscode.Range(line, 0, line, sourceLine.length),
                        hoverMessage: `High instruction density: ${info.instructions.length} instructions, ${info.branches} branches`
                    });
                }
            }
        }
        editor.setDecorations(hotLineDecoration, hotRanges);
        editor.setDecorations(eliminatedLineDecoration, eliminatedRanges);
    };
    const triggerCompile = async (document, force = false) => {
        if (document.languageId !== 'c') {
            return;
        }
        const key = document.uri.toString();
        const documentVersion = document.version;
        if (!force && activeCompileVersions.get(key) === documentVersion) {
            return;
        }
        const requestId = ++nextCompileRequest;
        activeCompileRequests.set(key, requestId);
        activeCompileVersions.set(key, documentVersion);
        try {
            const cfg = vscode.workspace.getConfiguration('cembly');
            const workspaceFolder = vscode.workspace.getWorkspaceFolder(document.uri);
            const analysis = await compiler.compileAndAnalyze(document.getText(), document.fileName, {
                compilerPath: cfg.get('compilerPath', 'gcc'),
                optLevel: cfg.get('optimizationLevel', '-O2'),
                syntax: cfg.get('syntax', 'intel'),
                workspaceRoot: workspaceFolder?.uri.fsPath
            });
            if (activeCompileRequests.get(key) !== requestId || document.version !== documentVersion) {
                return;
            }
            const previousCounts = new Map((analysisCache.get(key)?.functions ?? []).map((fn) => [fn.name, fn.instructionCount]));
            for (const fn of analysis.functions) {
                const previousCount = previousCounts.get(fn.name);
                fn.deltaFromPrevious =
                    previousCount === undefined ? null : fn.instructionCount - previousCount;
            }
            analysisCache.set(key, analysis);
            codeLensProvider.setAnalysis(document.uri, analysis);
            virtualProvider.update(getVirtualAsmUri(document.uri), analysis.rawAssembly);
            if (analysis.error) {
                outputChannel.appendLine(`${document.fileName}: ${analysis.error}`);
                statusBarItem.text = '$(warning) Cembly: Compile failed';
                statusBarItem.tooltip = `Compilation failed. See the Cembly output channel.\n${analysis.error}`;
            }
            else {
                updateStatusBar();
            }
            const activeEditor = vscode.window.activeTextEditor;
            if (activeEditor && activeEditor.document.uri.toString() === key) {
                applyDecorations(activeEditor);
            }
        }
        catch (error) {
            if (activeCompileRequests.get(key) === requestId) {
                const message = error instanceof Error ? error.message : String(error);
                outputChannel.appendLine(`${document.fileName}: ${message}`);
                statusBarItem.text = '$(warning) Cembly: Compile failed';
                statusBarItem.tooltip = `Compilation failed. See the Cembly output channel.\n${message}`;
            }
        }
        finally {
            if (activeCompileRequests.get(key) === requestId) {
                activeCompileRequests.delete(key);
                activeCompileVersions.delete(key);
            }
        }
    };
    const scheduleCompile = (document) => {
        const key = document.uri.toString();
        const existing = debounceTimers.get(key);
        if (existing) {
            clearTimeout(existing);
        }
        const timer = setTimeout(() => {
            if (debounceTimers.get(key) === timer) {
                debounceTimers.delete(key);
            }
            void triggerCompile(document);
        }, 500);
        debounceTimers.set(key, timer);
    };
    // Command: Open inline Peek widget directly beneath the C function
    context.subscriptions.push(vscode.commands.registerCommand('cembly.peekAssembly', async (cUri, cLine, asmLine) => {
        const asmUri = getVirtualAsmUri(cUri);
        const pos = new vscode.Position(cLine, 0);
        const targetLocation = new vscode.Location(asmUri, new vscode.Position(asmLine, 0));
        await vscode.commands.executeCommand('editor.action.peekLocations', cUri, pos, [targetLocation], 'peek');
    }));
    // Command: Cycle optimization flags (-O0 -> -O1 -> -O2 -> -O3 -> -Os)
    context.subscriptions.push(vscode.commands.registerCommand('cembly.cycleOptLevel', async () => {
        const levels = ['-O0', '-O1', '-O2', '-O3', '-Os'];
        const activeDocument = vscode.window.activeTextEditor?.document;
        const cfg = vscode.workspace.getConfiguration('cembly', activeDocument?.uri);
        const current = cfg.get('optimizationLevel', '-O2');
        const next = levels[(levels.indexOf(current) + 1) % levels.length];
        const configured = cfg.inspect('optimizationLevel');
        const target = configured?.workspaceFolderValue !== undefined
            ? vscode.ConfigurationTarget.WorkspaceFolder
            : configured?.workspaceValue !== undefined
                ? vscode.ConfigurationTarget.Workspace
                : vscode.ConfigurationTarget.Global;
        await cfg.update('optimizationLevel', next, target);
    }));
    // Event listeners
    context.subscriptions.push(vscode.workspace.onDidChangeTextDocument((e) => scheduleCompile(e.document)), vscode.workspace.onDidOpenTextDocument((doc) => {
        void triggerCompile(doc);
    }), vscode.workspace.onDidCloseTextDocument((doc) => {
        const key = doc.uri.toString();
        const timer = debounceTimers.get(key);
        if (timer) {
            clearTimeout(timer);
            debounceTimers.delete(key);
        }
        analysisCache.delete(key);
        activeCompileRequests.delete(key);
        activeCompileVersions.delete(key);
        codeLensProvider.clearAnalysis(doc.uri);
        virtualProvider.delete(getVirtualAsmUri(doc.uri));
    }), vscode.workspace.onDidChangeConfiguration((event) => {
        if (event.affectsConfiguration('cembly')) {
            updateStatusBar();
            for (const doc of vscode.workspace.textDocuments) {
                if (doc.languageId === 'c') {
                    void triggerCompile(doc, true);
                }
            }
        }
    }), vscode.window.onDidChangeActiveTextEditor((editor) => {
        if (editor) {
            if (!analysisCache.has(editor.document.uri.toString())) {
                void triggerCompile(editor.document);
            }
            else {
                applyDecorations(editor);
            }
        }
    }), vscode.window.onDidChangeTextEditorSelection((e) => applyDecorations(e.textEditor)));
    // Initial compile if a C file is already open
    if (vscode.window.activeTextEditor) {
        void triggerCompile(vscode.window.activeTextEditor.document);
    }
    context.subscriptions.push(new vscode.Disposable(() => {
        for (const timer of debounceTimers.values()) {
            clearTimeout(timer);
        }
        debounceTimers.clear();
    }));
}
function deactivate() { }
//# sourceMappingURL=extension.js.map