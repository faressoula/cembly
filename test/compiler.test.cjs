const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { test } = require('node:test');
const { CAssemblyCompiler } = require('../out/compiler.js');

const compilerPath = ['clang', 'gcc'].find(
  (compiler) => spawnSync(compiler, ['--version'], { stdio: 'ignore' }).status === 0
);

test(
  'analyzes single-line functions and ignores braces in comments and literals',
  { skip: !compilerPath },
  async () => {
    const source = [
      'int one_line(int x) { return x + 1; }',
      'int braces_in_comment(int x) {',
      '  // } this is not the end of the function',
      '  const char *text = \"}\";',
      '  return x + 2;',
      '}',
      'int multi_line(',
      '  int x',
      ') {',
      '  return x + 3;',
      '}',
      ''
    ].join('\n');
    const result = await new CAssemblyCompiler().compileAndAnalyze(source, '/tmp/cembly-review.c', {
      compilerPath,
      optLevel: '-O0',
      syntax: 'intel'
    });

    assert.equal(result.error, undefined, result.error);
    assert.deepEqual(result.functions.map((fn) => fn.name), [
      'one_line',
      'braces_in_comment',
      'multi_line'
    ]);
    assert.equal(result.functions[0].startLine, 0);
    assert.equal(result.functions[0].endLine, 0);
    assert.equal(result.functions[1].endLine, 5);
    assert.equal(result.functions[2].startLine, 6);
    assert.equal(result.functions[2].endLine, 10);
    assert.ok(result.nonCodeLines.has(2));
    assert.ok(result.functions.every((fn) => fn.instructionCount > 0));
    assert.ok(result.functions[1].asmStartLine > result.functions[0].asmStartLine);
    assert.ok(!result.rawAssembly.includes('Lset0 ='));
  }
);

test(
  'uses quoted relative include paths from compile_commands.json',
  { skip: !compilerPath },
  async () => {
    const workspaceRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'cembly-test-'));
    const buildDirectory = path.join(workspaceRoot, 'build');
    const sourceDirectory = path.join(workspaceRoot, 'src');
    const includeDirectory = path.join(workspaceRoot, 'include dir');
    const sourceFile = path.join(sourceDirectory, 'sample.c');

    try {
      await Promise.all([
        fs.mkdir(buildDirectory, { recursive: true }),
        fs.mkdir(sourceDirectory, { recursive: true }),
        fs.mkdir(includeDirectory, { recursive: true })
      ]);
      await fs.writeFile(path.join(includeDirectory, 'value.h'), '#define VALUE 42\n');
      await fs.writeFile(sourceFile, '#include "value.h"\nint answer(void) { return VALUE; }\n');
      await fs.writeFile(
        path.join(workspaceRoot, 'compile_commands.json'),
        JSON.stringify([
          {
            directory: buildDirectory,
            file: '../src/sample.c',
            command: `${compilerPath} -I "../include dir" -c ../src/sample.c`
          }
        ])
      );

      const result = await new CAssemblyCompiler().compileAndAnalyze(
        await fs.readFile(sourceFile, 'utf8'),
        sourceFile,
        {
          compilerPath,
          optLevel: '-O0',
          syntax: 'intel',
          workspaceRoot
        }
      );

      assert.equal(result.error, undefined, result.error);
      assert.equal(result.functions[0].name, 'answer');
      assert.ok(result.functions[0].instructionCount > 0);
    } finally {
      await fs.rm(workspaceRoot, { recursive: true, force: true });
    }
  }
);

test(
  'does not invent an assembly location for a compiler-eliminated function',
  { skip: !compilerPath },
  async () => {
    const result = await new CAssemblyCompiler().compileAndAnalyze(
      'static int never_used(int x) { return x * 2; }\n',
      '/tmp/cembly-eliminated.c',
      {
        compilerPath,
        optLevel: '-O2',
        syntax: 'intel'
      }
    );

    assert.equal(result.error, undefined, result.error);
    assert.equal(result.functions[0].name, 'never_used');
    assert.equal(result.functions[0].asmStartLine, null);
  }
);
