"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.CAssemblyCompiler = void 0;
const child_process_1 = require("child_process");
const fs = require("fs");
const os = require("os");
const path = require("path");
const BRANCH_REGEX = /^(j[a-z]+|b\.[a-z]+|beq|bne|blt|bgt|ble|bge|cbz|cbnz|loop)\b/i;
const SIMD_REGEX = /\b(xmm\d+|ymm\d+|zmm\d+|vmov|vadd|vmul|vsub|vfma|movaps|movups|addps|mulps|neon|v\d+\.[24816][bhsd])\b/i;
function maskCommentsAndLiterals(source) {
    let result = '';
    let state = 'code';
    let escaped = false;
    for (let i = 0; i < source.length; i++) {
        const character = source[i];
        const next = source[i + 1];
        if (state === 'line-comment') {
            result += character === '\n' ? '\n' : ' ';
            if (character === '\n') {
                state = 'code';
            }
            continue;
        }
        if (state === 'block-comment') {
            if (character === '*' && next === '/') {
                result += '  ';
                i++;
                state = 'code';
            }
            else {
                result += character === '\n' ? '\n' : ' ';
            }
            continue;
        }
        if (state === 'string' || state === 'character') {
            result += character === '\n' ? '\n' : ' ';
            if (escaped) {
                escaped = false;
            }
            else if (character === '\\') {
                escaped = true;
            }
            else if ((state === 'string' && character === '"') ||
                (state === 'character' && character === "'")) {
                state = 'code';
            }
            continue;
        }
        if (character === '/' && next === '/') {
            result += '  ';
            i++;
            state = 'line-comment';
        }
        else if (character === '/' && next === '*') {
            result += '  ';
            i++;
            state = 'block-comment';
        }
        else if (character === '"') {
            result += ' ';
            state = 'string';
        }
        else if (character === "'") {
            result += ' ';
            state = 'character';
        }
        else {
            result += character;
        }
    }
    return result;
}
class CAssemblyCompiler {
    /**
     * Finds extra compiler flags (-I, -D, target flags) from compile_commands.json if available.
     */
    getProjectFlags(sourceFilePath, workspaceRoot) {
        if (!workspaceRoot) {
            return { flags: [] };
        }
        const candidates = [
            path.join(workspaceRoot, 'compile_commands.json'),
            path.join(workspaceRoot, 'build', 'compile_commands.json')
        ];
        for (const dbPath of candidates) {
            if (!fs.existsSync(dbPath)) {
                continue;
            }
            const entries = JSON.parse(fs.readFileSync(dbPath, 'utf8'));
            if (!Array.isArray(entries)) {
                throw new Error(`Invalid compilation database: expected an array in ${dbPath}`);
            }
            const match = entries.find((entry) => {
                if (typeof entry !== 'object' || entry === null) {
                    return false;
                }
                const candidate = entry;
                if (typeof candidate.file !== 'string') {
                    return false;
                }
                const directory = typeof candidate.directory === 'string'
                    ? path.resolve(workspaceRoot, candidate.directory)
                    : workspaceRoot;
                return path.resolve(directory, candidate.file) === path.resolve(sourceFilePath);
            });
            if (!match) {
                continue;
            }
            const workingDirectory = match.directory
                ? path.resolve(workspaceRoot, match.directory)
                : workspaceRoot;
            let tokens;
            if (Array.isArray(match.arguments) && match.arguments.every((argument) => typeof argument === 'string')) {
                tokens = match.arguments;
            }
            else if (typeof match.command === 'string') {
                tokens = this.tokenizeCommand(match.command);
            }
            else {
                throw new Error(`Compilation database entry for ${sourceFilePath} has no valid arguments or command`);
            }
            return {
                flags: this.filterProjectFlags(tokens.slice(1)),
                workingDirectory
            };
        }
        return { flags: [], workingDirectory: workspaceRoot };
    }
    tokenizeCommand(command) {
        const tokens = [];
        let token = '';
        let quote;
        let started = false;
        for (let i = 0; i < command.length; i++) {
            const character = command[i];
            const next = command[i + 1];
            if (character === '\\' &&
                quote !== "'" &&
                next !== undefined &&
                (/\s/.test(next) || next === quote || next === '\\')) {
                token += next;
                i++;
                started = true;
            }
            else if (quote) {
                if (character === quote) {
                    quote = undefined;
                }
                else {
                    token += character;
                }
            }
            else if (character === "'" || character === '"') {
                quote = character;
                started = true;
            }
            else if (/\s/.test(character)) {
                if (started) {
                    tokens.push(token);
                    token = '';
                    started = false;
                }
            }
            else {
                token += character;
                started = true;
            }
        }
        if (quote) {
            throw new Error('Unterminated quote in compilation database command');
        }
        if (started) {
            tokens.push(token);
        }
        return tokens;
    }
    filterProjectFlags(tokens) {
        const pairedFlags = new Set([
            '-I',
            '-D',
            '-U',
            '-isystem',
            '-iquote',
            '-include',
            '-include-pch',
            '-target',
            '--target',
            '-arch',
            '-isysroot',
            '--sysroot'
        ]);
        const valuePrefixes = [
            '-I',
            '-D',
            '-U',
            '-isystem',
            '-iquote',
            '-include',
            '-include-pch',
            '-target=',
            '--target=',
            '-arch=',
            '-isysroot',
            '--sysroot=',
            '-march=',
            '-mcpu=',
            '-mabi=',
            '-std='
        ];
        const flags = [];
        for (let i = 0; i < tokens.length; i++) {
            const token = tokens[i];
            if (pairedFlags.has(token) && tokens[i + 1] !== undefined) {
                flags.push(token, tokens[++i]);
            }
            else if (valuePrefixes.some((prefix) => token.startsWith(prefix))) {
                flags.push(token);
            }
        }
        return flags;
    }
    async compileAndAnalyze(sourceCode, fileName, options) {
        let tmpDir;
        try {
            tmpDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'cembly-'));
            const sourceBaseName = path.basename(fileName) || 'temp';
            const tmpCFile = path.join(tmpDir, path.extname(sourceBaseName) ? sourceBaseName : `${sourceBaseName}.c`);
            const tmpSFile = path.join(tmpDir, 'out.s');
            await fs.promises.writeFile(tmpCFile, sourceCode, 'utf8');
            const projectSettings = this.getProjectFlags(fileName, options.workspaceRoot);
            const args = [
                '-x',
                'c',
                '-S',
                '-g',
                options.optLevel,
                '-fno-asynchronous-unwind-tables',
                '-fno-dwarf2-cfi-asm',
                '-iquote',
                path.dirname(path.resolve(fileName)),
                ...projectSettings.flags
            ];
            if (options.syntax === 'intel' && (process.arch === 'x64' || process.arch === 'ia32')) {
                args.push('-masm=intel');
            }
            args.push(tmpCFile, '-o', tmpSFile);
            const stderr = await new Promise((resolve, reject) => {
                (0, child_process_1.execFile)(options.compilerPath, args, { timeout: 15000, cwd: projectSettings.workingDirectory }, (err, _stdout, errOut) => {
                    if (err) {
                        reject(new Error(errOut.trim() || err.message));
                    }
                    else {
                        resolve(errOut || '');
                    }
                });
            });
            const rawAsm = await fs.promises.readFile(tmpSFile, 'utf8');
            return this.parseAssembly(rawAsm, sourceCode, stderr);
        }
        catch (err) {
            const message = err instanceof Error ? err.message : String(err);
            return {
                rawAssembly: `; Compilation failed:\n${message.split(/\r?\n/).map((line) => `; ${line}`).join('\n')}`,
                lineMap: new Map(),
                functions: [],
                nonCodeLines: new Set(),
                error: message
            };
        }
        finally {
            if (tmpDir) {
                await fs.promises.rm(tmpDir, { recursive: true, force: true });
            }
        }
    }
    parseAssembly(rawAsm, sourceCode, _stderr) {
        const asmLines = rawAsm.split(/\r?\n/);
        const cleanOutputLines = [];
        const lineMap = new Map();
        let mainFileId = '1';
        let currentCLine = null;
        // Identify which .file ID corresponds to our C file
        for (const line of asmLines) {
            const trimmed = line.trim();
            const fileMatch = trimmed.match(/^\.file\s+(\d+)\s+"([^"]+)"/);
            if (fileMatch && !fileMatch[2].includes('<built-in>')) {
                mainFileId = fileMatch[1];
                break;
            }
        }
        const labelAsmLineIndex = new Map();
        for (const line of asmLines) {
            const trimmed = line.trim();
            if (/^[A-Za-z_$][A-Za-z0-9_.$]*\s*=/.test(trimmed)) {
                continue;
            }
            // Track .loc <file_id> <line_number> <col>
            const locMatch = trimmed.match(/^\.loc\s+(\d+)\s+(\d+)/);
            if (locMatch) {
                if (locMatch[1] === mainFileId) {
                    currentCLine = parseInt(locMatch[2], 10) - 1; // Convert to 0-based
                }
                else {
                    currentCLine = null; // Header file instruction
                }
                continue;
            }
            // Skip assembler noise directives for clean display
            if (trimmed.startsWith('.') &&
                !trimmed.startsWith('.L') &&
                !trimmed.endsWith(':')) {
                continue;
            }
            const outputLineIdx = cleanOutputLines.length;
            cleanOutputLines.push(line);
            // Record function/label start line in cleaned assembly
            const labelMatch = trimmed.match(/^([a-zA-Z_.$][a-zA-Z0-9_.$]*):(?:\s*[#;].*)?$/);
            if (labelMatch && !labelMatch[1].startsWith('.L')) {
                labelAsmLineIndex.set(labelMatch[1], outputLineIdx);
                if (labelMatch[1].startsWith('_')) {
                    labelAsmLineIndex.set(labelMatch[1].slice(1), outputLineIdx);
                }
            }
            // Skip labels and comments when counting real instructions
            if (!trimmed ||
                labelMatch ||
                trimmed.endsWith(':') ||
                trimmed.startsWith('#') ||
                trimmed.startsWith('//') ||
                trimmed.startsWith(';')) {
                continue;
            }
            if (currentCLine !== null && currentCLine >= 0) {
                let info = lineMap.get(currentCLine);
                if (!info) {
                    info = { instructions: [], branches: 0, hasSimd: false };
                    lineMap.set(currentCLine, info);
                }
                info.instructions.push(trimmed);
                if (BRANCH_REGEX.test(trimmed)) {
                    info.branches++;
                }
                if (SIMD_REGEX.test(trimmed)) {
                    info.hasSimd = true;
                }
            }
        }
        const sourceLines = maskCommentsAndLiterals(sourceCode).split(/\r?\n/);
        const nonCodeLines = new Set();
        sourceLines.forEach((line, index) => {
            if (!line.trim()) {
                nonCodeLines.add(index);
            }
        });
        const functions = this.extractFunctionMetrics(sourceLines, lineMap, labelAsmLineIndex);
        return {
            rawAssembly: cleanOutputLines.join('\n'),
            lineMap,
            functions,
            nonCodeLines
        };
    }
    extractFunctionMetrics(lines, lineMap, labelAsmLineIndex) {
        const functions = [];
        // Lightweight C function signature matcher
        const funcRegex = /^\s*(?:(?:static|inline|extern)\s+)*[\w\s*]+\b([a-zA-Z_]\w*)\s*\([^;]*\)\s*(?=\{|$)/;
        for (let i = 0; i < lines.length; i++) {
            let signature = '';
            let match = null;
            for (let j = i; j < lines.length && j - i < 100; j++) {
                signature += `${j === i ? '' : '\n'}${lines[j]}`;
                match = signature.match(funcRegex);
                if (match || /[;{}]/.test(lines[j])) {
                    break;
                }
            }
            if (!match) {
                continue;
            }
            const funcName = match[1];
            if (['if', 'for', 'while', 'switch'].includes(funcName)) {
                continue;
            }
            // Find matching closing brace for the function body
            let braceDepth = 0;
            let foundOpen = false;
            let endLine = i;
            for (let j = i; j < lines.length; j++) {
                for (const ch of lines[j]) {
                    if (ch === '{') {
                        braceDepth++;
                        foundOpen = true;
                    }
                    else if (ch === '}') {
                        braceDepth--;
                    }
                }
                if (foundOpen && braceDepth === 0) {
                    endLine = j;
                    break;
                }
            }
            if (!foundOpen) {
                continue;
            }
            let instructionCount = 0;
            let branchCount = 0;
            let isVectorized = false;
            for (let lineIdx = i; lineIdx <= endLine; lineIdx++) {
                const info = lineMap.get(lineIdx);
                if (info) {
                    instructionCount += info.instructions.length;
                    branchCount += info.branches;
                    if (info.hasSimd) {
                        isVectorized = true;
                    }
                }
            }
            functions.push({
                name: funcName,
                startLine: i,
                endLine,
                asmStartLine: labelAsmLineIndex.get(funcName) ?? null,
                instructionCount,
                branchCount,
                isVectorized,
                deltaFromPrevious: null
            });
            i = endLine;
        }
        return functions;
    }
}
exports.CAssemblyCompiler = CAssemblyCompiler;
//# sourceMappingURL=compiler.js.map