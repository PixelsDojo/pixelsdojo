// tests/companion-unit.test.js — runs the companion's own unit tests
// (companion/tests/*.test.ts, carried over from the pixels-assistant repo).
//
// Each .ts test is turned into plain JS with the TypeScript compiler, pointed
// at the built companion (companion/dist, made by `npm run build`) instead of
// companion/src, and run in its own process. A test file passes when it exits
// with code 0.

var test = require('node:test');
var assert = require('node:assert');
var fs = require('node:fs');
var path = require('node:path');
var spawnSync = require('node:child_process').spawnSync;
var ts = require('typescript');

var ROOT = path.resolve(__dirname, '..');
var SRC_DIR = path.join(ROOT, 'companion', 'tests');
var OUT_DIR = path.join(ROOT, 'companion', 'tests-build');

fs.rmSync(OUT_DIR, { recursive: true, force: true });
fs.mkdirSync(OUT_DIR, { recursive: true });

var files = fs.readdirSync(SRC_DIR).filter(function(f) { return /\.test\.ts$/.test(f); }).sort();

test('companion unit tests were carried over (the 7 from pixels-assistant, plus any added here)', function() {
  assert.ok(files.length >= 7, files.join(', '));
  ['catalogPage', 'coinStrategyFilters', 'craftingHaveCounts', 'honeySource', 'inventoryPhrasing', 'marketDemand', 'taskboardExtraction'].forEach(function(n) {
    assert.ok(files.indexOf(n + '.test.ts') !== -1, n + '.test.ts is missing');
  });
});

files.forEach(function(file) {
  test('companion unit: ' + file, function() {
    var source = fs.readFileSync(path.join(SRC_DIR, file), 'utf8');
    var js = ts.transpileModule(source, {
      compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, esModuleInterop: true }
    }).outputText;
    js = js.split('"../src/').join('"../dist/');
    var outFile = path.join(OUT_DIR, file.replace(/\.ts$/, '.js'));
    fs.writeFileSync(outFile, js);

    var run = spawnSync(process.execPath, [outFile], {
      cwd: path.join(ROOT, 'companion'),
      env: { PATH: process.env.PATH, HOME: process.env.HOME || OUT_DIR, DATABASE_PATH: ':memory:' },
      encoding: 'utf8',
      timeout: 120000
    });
    var output = (run.stdout || '') + (run.stderr || '');
    assert.strictEqual(run.status, 0, file + ' failed:\n' + output.slice(-4000));
  });
});
