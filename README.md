# Cembly

Cembly lets you inspect the assembly generated from C code without leaving VS Code. It provides per-function instruction and branch counts, a peek into generated assembly, and inline previews for the current source line.

## Requirements

- VS Code 1.85 or later
- GCC or Clang on your `PATH` (or configure `cembly.compilerPath`)

## Use

1. Open a `.c` file in VS Code and wait for analysis.
2. Use the function CodeLens to view instruction and branch counts, then select **Peek Assembly** to inspect the generated code.
3. Move the cursor through a function to see mapped instructions inline. Dense lines and source lines without mapped instructions are highlighted.
4. Click the **Cembly** status-bar item to cycle optimization levels. Compiler, optimization, and x86 assembly syntax settings are available under **Cembly** in Settings.

Compiler failures appear in the **Cembly** output channel. Assembly syntax selection applies to x86 targets; other architectures use the compiler's default syntax.

Function boundaries are inferred from source text, and per-line metrics depend on compiler debug-line information. Unusual C declaration forms or compiler output may not produce a function CodeLens or inline mapping.

## Try it locally

From the project directory:

```sh
npm test
code --extensionDevelopmentPath="$PWD" "$PWD"
```

In the new Extension Development Host window, open a `.c` file. Local testing does not require packaging or publishing. To create a VSIX later, first replace the `publisher` placeholder in `package.json` with your actual Marketplace publisher ID and add your repository URL.

`npm test` compiles the extension and runs focused compiler regression tests.
