// ESLint, correctness rules only (npm run lint).
//
// WHY. `npm run check` only proves each file parses. This catches the mistakes
// a compiler would - a name that is not defined anywhere, a variable assigned
// and never read, unreachable code, a duplicated key or case - before they
// reach a running app. Style is deliberately not linted: the code has its own
// consistent style and rewriting it would bury real changes in noise.
//
// THE RENDERER. index.html loads the renderer scripts as classic scripts that
// share one global scope (DEVELOPMENT.md, "Renderer scripts"), so a function
// defined at the top of core.js is used, undeclared, in app.js. Linting each
// file alone would report every such use as undefined. The renderer's shared
// names are therefore collected from the top-level declarations of every
// renderer script and given to all of them as globals. That cannot check the
// load-order rule (a name used while a file loads must come from that file or
// an earlier one); `npm run smoke` still catches that as a load-time error.
'use strict';

const fs = require('fs');
const path = require('path');
const js = require('@eslint/js');
const globals = require('globals');

const RENDERER = path.join(__dirname, 'src', 'renderer');

// Top-level `function name`, `class name`, and `const|let|var name` (including
// simple destructuring) in each renderer script. Column 0 only: the scripts
// indent everything nested, so this is the file's own scope.
function rendererGlobals() {
  const names = {};
  for (const f of fs.readdirSync(RENDERER).filter((n) => n.endsWith('.js'))) {
    const src = fs.readFileSync(path.join(RENDERER, f), 'utf8');
    for (const m of src.matchAll(/^(?:async\s+)?(?:function\*?|class)\s+([A-Za-z_$][\w$]*)/gm)) names[m[1]] = 'writable';
    for (const m of src.matchAll(/^(?:const|let|var)\s+([A-Za-z_$][\w$]*)/gm)) names[m[1]] = 'writable';
    for (const m of src.matchAll(/^(?:const|let|var)\s+\{([^}]*)\}\s*=/gm)) {
      for (const part of m[1].split(',')) {
        const name = part.split(':').pop().split('=')[0].trim();
        if (/^[A-Za-z_$][\w$]*$/.test(name)) names[name] = 'writable';
      }
    }
  }
  return names;
}

// Correctness rules: ESLint's recommended set, with the few choices this code
// base has made on purpose spelled out.
const rules = {
  ...js.configs.recommended.rules,
  // `catch {}` is used deliberately, with a comment saying why, wherever a
  // failure must not raise (logging, best-effort cleanup).
  'no-empty': ['error', { allowEmptyCatch: true }],
  // An unused function argument is often part of a callback's signature
  // (Electron's event handlers); unused variables are not. A variable named
  // with a leading underscore is unused on purpose (`for await (const _ of q)`
  // drains a stream).
  'no-unused-vars': ['error', { args: 'none', caughtErrors: 'none', ignoreRestSiblings: true, varsIgnorePattern: '^_' }],
  // Off: the code initializes before a try on purpose (`let token = null;`
  // then set inside it), so a later edit that adds a path out of the try still
  // reads a defined value. 72 such places when this config was added, none a
  // bug.
  'no-useless-assignment': 'off',
  // Off: stripping control characters from outside-written text (names,
  // documents, API input) is deliberate, and those regexes must name them.
  'no-control-regex': 'off',
  // Off: style only. `\[` inside a character class is harmless and often
  // clearer than the bare bracket.
  'no-useless-escape': 'off',
};
const rendererRules = {
  ...rules,
  // A top-level name in one renderer script is meant for the others, so it
  // is never "unused" or a redeclaration of a browser global from here.
  'no-unused-vars': ['error', { vars: 'local', args: 'none', caughtErrors: 'none', ignoreRestSiblings: true, varsIgnorePattern: '^_' }],
  'no-redeclare': ['error', { builtinGlobals: false }],
};

module.exports = [
  { ignores: ['node_modules/**', 'dist/**', 'vendor/**', 'build/**'] },
  {
    // The main process, its modules, tests and scripts: CommonJS on Node.
    files: ['**/*.js'],
    ignores: ['src/renderer/**'],
    languageOptions: { ecmaVersion: 'latest', sourceType: 'commonjs', globals: { ...globals.node } },
    rules,
  },
  {
    // The smoke tests evaluate strings in the page; their own code is Node.
    // The preload runs in the page's sandbox with a CommonJS require.
    files: ['src/preload.js', 'src/no-passkeys-preload.js'],
    languageOptions: { globals: { ...globals.node, ...globals.browser } },
  },
  {
    // The renderer: classic browser scripts sharing one global scope, plus
    // xterm.js and its fit addon, which index.html loads before them.
    files: ['src/renderer/**/*.js'],
    languageOptions: {
      ecmaVersion: 'latest',
      sourceType: 'script',
      // `module` only behind `typeof module !== 'undefined'`: a few scripts
      // export their pure helpers to the unit tests that way.
      globals: { ...globals.browser, ...rendererGlobals(), Terminal: 'readonly', FitAddon: 'readonly', module: 'readonly' },
    },
    rules: rendererRules,
  },
];
