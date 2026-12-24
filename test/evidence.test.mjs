// SPDX-License-Identifier: AGPL-3.0-or-later
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, unlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { JOURNAL_KINDS, KINDS, LEDGER_KINDS, canonical, makeRecord, newChain, recordHash } from '../lib/evidence/record.mjs';
import { EvidenceRefusal, breakStale, createExclusive, openAppend, prepareDir, readLines, syncClose, writeAll } from '../lib/evidence/store.mjs';
import { LEDGER, LOCK, openJournal } from '../lib/evidence/journal.mjs';
import { PAYLOAD_TYPE, SEAL_PREDICATE, SEAL_PREDICATE_V1, STATEMENT_TYPE, anchorGit, pae, seal, timeStampRequest } from '../lib/evidence/seal.mjs';
import { parseAllowedSigners } from '../lib/evidence/sshsig.mjs';
import { verifyEvidence } from '../lib/evidence/verify.mjs';
import { ZOWE_RULES, scanZowe } from '../lib/sets/zowe.mjs';
import { scanJcl } from '../lib/sets/jcl.mjs';
import { applyEstateFacts } from '../lib/scan.mjs';
import { machineAuthored } from '../lib/equivalence.mjs';
import { slsaStatement } from '../lib/evidence/slsa.mjs';
import { SINK_KINDS } from '../lib/dataflow.mjs';
import './pin-machine.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const CLI = join(HERE, '..', 'bin', 'cobolwork.mjs');
const SPEC = readFileSync(join(HERE, '..', 'docs', 'spec', 'evidence.md'), 'utf8');
const SELF = readFileSync(fileURLToPath(import.meta.url), 'utf8');

const sha256 = (b) => createHash('sha256').update(b).digest('hex');
const tmp = (t) => {
  const d = mkdtempSync(join(tmpdir(), 'cw-evidence-'));
  t.after(() => rmSync(d, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }));
  return d;
};
const have = (cmd) => !spawnSync(cmd, ['-V'], { timeout: 5000 }).error;
const SSH = have('ssh-keygen') ? {} : { skip: 'ssh-keygen is not on PATH' };
const GIT = have('git') ? {} : { skip: 'git is not on PATH' };

const FINDING = { fingerprint: 'fp1', rule: 'r1', tier: 'high', path: 'A.cbl', line: 10 };
function run(dir, findings = [FINDING]) {
  const j = openJournal(dir, { command: 'scan', argv: ['scan'], roots: ['src'], toolVersion: '0.0.0' });
  for (const f of findings) j.append('finding', f);
  const r = j.close({ exit: 0 });
  return { ...j, result: r };
}

function sshKey(dir, type = 'ed25519', name = `key-${type}`) {
  const path = join(dir, name);
  const args = ['-q', '-t', type, '-N', '', '-C', name, '-f', path];
  if (type === 'ecdsa') args.splice(3, 0, '-b', '256');
  const r = spawnSync('ssh-keygen', args, { timeout: 20000 });
  assert.equal(r.status, 0, String(r.stderr));
  const [keyType, base64] = readFileSync(`${path}.pub`, 'utf8').trim().split(/\s+/);
  return { path, line: `${keyType} ${base64}` };
}
const allowedFor = (...entries) => parseAllowedSigners(entries.map(([who, key]) => `${who} namespaces="cobolwork-evidence" ${key.line}`).join('\n'));

function gitRepo(dir) {
  const run = (...args) => {
    const r = spawnSync('git', ['-C', dir, ...args], { timeout: 20000 });
    assert.equal(r.status, 0, `git ${args.join(' ')}: ${r.stderr}`);
    return String(r.stdout).trim();
  };
  mkdirSync(dir, { recursive: true });
  run('init', '-q');
  run('config', 'user.name', 'evidence-test');
  run('config', 'user.email', 'evidence-test@example.invalid');
  run('config', 'commit.gpgsign', 'false');
  run('commit', '-q', '--allow-empty', '-m', 'init');
  return run;
}
const ledgerChainOf = (s) => s.statement.subject[0].name.slice('ledger:'.length);

function cli(args, env = {}) {
  const e = { ...process.env, ...env };
  delete e.COBOLWORK_EVIDENCE;
  Object.assign(e, env);
  return spawnSync(process.execPath, [CLI, ...args], { encoding: 'utf8', env: e, timeout: 120000 });
}

// V1 - Records and journals

test('V1.1 Without an evidence directory nothing is written', (t) => {
  const d = tmp(t);
  const src = join(d, 'src');
  mkdirSync(src);
  writeFileSync(join(src, 'P.cbl'), '       IDENTIFICATION DIVISION.\n       PROGRAM-ID. P.\n       PROCEDURE DIVISION.\n           GOBACK.\n');
  const before = readdirSync(d).sort();
  const r = cli(['scan', src, '--quiet']);
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(readdirSync(d).sort(), before);
  assert.deepEqual(readdirSync(src), ['P.cbl']);
});

test('V1.2 A run journal opens, records inputs and findings, and closes', (t) => {
  const d = tmp(t);
  const src = join(d, 'src');
  mkdirSync(src);
  writeFileSync(join(src, 'RUNJ.jcl'), '//RUNJ JOB 1\n//S1 EXEC PGM=FTP,PARM=\'host.example.com\'\n//INPUT DD *\nuser anon anon\nput A.B\n/*\n');
  const r = cli(['scan', src, '--quiet', '--evidence', join(d, 'ev')]);
  assert.equal(r.status, 0, r.stderr);
  const [file] = readdirSync(join(d, 'ev', 'runs'));
  const kinds = readLines(join(d, 'ev', 'runs', file)).lines.map((l) => JSON.parse(l).kind);
  assert.equal(kinds[0], 'open');
  assert.equal(kinds[kinds.length - 1], 'close');
  assert.ok(kinds.includes('input'), 'the file read is recorded');
  assert.ok(kinds.includes('finding'), 'the finding is recorded');
  const order = ['open', 'input', 'finding', 'output', 'close'];
  const firsts = order.map((k) => kinds.indexOf(k));
  assert.deepEqual([...firsts].sort((a, b) => a - b), firsts, `kinds in order: ${kinds.join(',')}`);
});

test('V1.3 Every record hashes over its canonical form', (t) => {
  const d = tmp(t);
  const j = run(d);
  for (const path of [j.path, join(d, LEDGER)]) {
    for (const line of readLines(path).lines) {
      const rec = JSON.parse(line);
      assert.equal(line, canonical(rec));
      assert.equal(recordHash(rec), rec.hash);
      const { hash, ...body } = rec;
      assert.equal(hash, sha256(`cobolwork-evidence/v1\n${canonical(body)}`));
    }
  }
});

test('V1.4 A record carries no source text and no secret value', (t) => {
  const d = tmp(t);
  const src = join(d, 'src');
  mkdirSync(src);
  writeFileSync(join(src, 'LOGON.jcl'), "//LOGON JOB 1\n//S1 EXEC PGM=FTP,PARM='host.example.com'\n//INPUT DD *\nuser alice ZQ7VXWPD\nput A.B\n/*\n");
  writeFileSync(join(src, 'PW.cbl'), [
    '       IDENTIFICATION DIVISION.', '       PROGRAM-ID. PW.', '       DATA DIVISION.', '       WORKING-STORAGE SECTION.',
    "       01 WS-RACF-PASSWORD PIC X(8) VALUE 'KJ4MNB7Q'.", '       PROCEDURE DIVISION.', '           GOBACK.', '',
  ].join('\n'));
  const r = cli(['scan', src, '--quiet', '--evidence', join(d, 'ev')]);
  assert.equal(r.status, 0, r.stderr);
  const dump = [join(d, 'ev', LEDGER), ...readdirSync(join(d, 'ev', 'runs')).map((f) => join(d, 'ev', 'runs', f))].map((p) => readFileSync(p, 'utf8')).join('');
  assert.ok(dump.includes('"kind":"finding"'), 'the scan found something to record');
  assert.ok(dump.includes('jcl-instream-credential'), 'the credential finding is recorded');
  for (const secret of ['ZQ7VXWPD', 'KJ4MNB7Q', 'WORKING-STORAGE', 'user alice']) assert.ok(!dump.includes(secret), `${secret} is not in the evidence`);
});

test('V1.5 An evidence directory inside the scanned tree is refused', (t) => {
  const d = tmp(t);
  const src = join(d, 'src');
  mkdirSync(src);
  const r = cli(['scan', src, '--quiet', '--evidence', join(src, 'ev', 'deeper')]);
  assert.equal(r.status, 2);
  assert.match(r.stderr, /inside/);
  assert.ok(!existsSync(join(src, 'ev')), 'nothing is created in the tree');
  assert.throws(() => prepareDir(join(src, 'x'), [src]), EvidenceRefusal);
});

test('V1.6 An evidence file reached through a symbolic link is refused', (t) => {
  const d = tmp(t);
  const target = join(d, 'elsewhere.jsonl');
  writeFileSync(target, 'untouched\n');
  const ev = join(d, 'ev');
  prepareDir(ev);
  try { symlinkSync(target, join(ev, LEDGER)); } catch (e) { t.skip(`this platform will not create a symbolic link here (${e.code})`); return; }
  const j = openJournal(ev, { command: 'scan', argv: [], roots: [], toolVersion: '0.0.0' });
  const r = j.close({ exit: 0 });
  assert.equal(r.ledger, 'unrecorded');
  assert.match(r.reason, /symbolic link/);
  assert.equal(readFileSync(target, 'utf8'), 'untouched\n');
  assert.throws(() => openAppend(join(ev, LEDGER)), EvidenceRefusal);
});

test('V1.7 A record with an unknown key is refused by the writer', () => {
  assert.throws(() => makeRecord({ chain: newChain(), prev: null, kind: 'finding', fields: { ...FINDING, snippet: 'MOVE X TO Y' }, at: '2026-09-30T00:00:00.000Z' }), /no field snippet/);
});

test('V1.8 A non-integer number is refused by the writer', () => {
  assert.throws(() => makeRecord({ chain: newChain(), prev: null, kind: 'finding', fields: { ...FINDING, line: 1.5 }, at: '2026-09-30T00:00:00.000Z' }), TypeError);
  assert.throws(() => canonical({ n: 1.5 }), /integers only/);
});

test('V1.9 An ironwork run journal verifies with the same verifier', (t) => {
  const d = tmp(t);
  prepareDir(d);
  const chain = newChain();
  const at = '2026-09-30T03:39:36.241Z';
  const records = [
    ['open', { tool: 'ironwork', toolVersion: '0.1.1', command: 'run', argv: ['run', 'PAYROLL.cbl'], roots: ['src'], platform: 'macos' }],
    ['input', { root: 0, path: 'PAYROLL.cbl', sha256: 'a'.repeat(64), bytes: 701 }],
    ['dd', { dd: 'INFILE', event: 'open', mode: 'INPUT', sha256: 'b'.repeat(64), bytes: 11 }],
    ['call', { program: 'HELPER', from: 'HELPER.cbl', sha256: 'c'.repeat(64) }],
    ['dd', { dd: 'INFILE', event: 'end', sha256: 'b'.repeat(64), bytes: 11 }],
    ['abend', { code: 'S0C7', file: 'PAYROLL.cbl', line: 42 }],
    ['sink', { sink: 'dynamic-program-load', file: 'PAYROLL.cbl', line: 40, marker: 'CWVRFY01', reached: true }],
    ['sink', { sink: 'os-command', file: 'PAYROLL.cbl', line: 44, input: true }],
    ['sink', { sink: 'os-command', file: 'PAYROLL.cbl', line: 46, input: null }],
    ['sink', { sink: 'dynamic-program-load', file: 'PAYROLL.cbl', line: 40, marker: 'CWVRFY01', reached: false, input: false }],
    ['statement', { file: 'PAYROLL.cbl', line: 41 }],
    ['statement', { file: 'HELPER.cbl', line: 12, capped: true }],
    ['step', { step: 'PAY.CALC', pgm: 'PAYROLL', outcome: 'ABEND S0C7: a data exception' }],
    ['close', { exit: 240, counts: { dd: 2 }, durationMs: 5, ledger: 'unrecorded' }],
  ];
  let prev = null;
  let text = '';
  for (const [kind, fields] of records) {
    const r = makeRecord({ chain, prev, kind, fields, at });
    text += r.line;
    prev = r.record;
  }
  const id = '20260930T033936Z-dddddddddddddddd';
  writeFileSync(join(d, 'runs', `${id}.jsonl`), text);
  let v = verifyEvidence(d);
  assert.equal(v.verified, true, JSON.stringify(v.broken));
  assert.deepEqual(v.unrecorded, [id]);
  assert.doesNotThrow(() => makeRecord({ chain, prev, kind: 'close', fields: { exit: -4, counts: {}, durationMs: 1, ledger: 'unrecorded' }, at }));
  assert.throws(() => makeRecord({ chain, prev, kind: 'dd', fields: { dd: 'X', event: 'rewind' }, at }), TypeError);
  assert.throws(() => makeRecord({ chain, prev, kind: 'step', fields: { step: 'S1', pgm: 'A' }, at }), TypeError);
  assert.throws(() => makeRecord({ chain, prev, kind: 'sink', fields: { sink: 'os-command', file: 'A.cbl', line: 1, marker: 'CWVRFY01', reached: 'yes' }, at }), TypeError);
  assert.throws(() => makeRecord({ chain, prev, kind: 'sink', fields: { sink: 'os-command', file: 'A.cbl', line: 1, input: 'yes' }, at }), TypeError);
  assert.throws(() => makeRecord({ chain, prev, kind: 'sink', fields: { sink: 'os-command', file: 'A.cbl', line: 1, marker: 'CWVRFY01' }, at }), /marker and reached come together/);
  assert.throws(() => makeRecord({ chain, prev, kind: 'sink', fields: { sink: 'os-command', file: 'A.cbl', line: 1, reached: true, input: true }, at }), /marker and reached come together/);
  assert.throws(() => makeRecord({ chain, prev, kind: 'sink', fields: { sink: 'os-command', file: 'A.cbl', line: 1 }, at }), /needs marker and reached, or input/);
  assert.throws(() => makeRecord({ chain, prev, kind: 'statement', fields: { file: 'A.cbl' }, at }), TypeError);
  assert.throws(() => makeRecord({ chain, prev, kind: 'statement', fields: { file: 'A.cbl', line: 1, capped: false }, at }), TypeError);
});

// The tables diag/generate-evidence-kinds.mjs writes, each against the committed copy.
function generatedTables(t) {
  const d = tmp(t);
  const gen = spawnSync(process.execPath, [join(HERE, '..', 'diag', 'generate-evidence-kinds.mjs'), d], { encoding: 'utf8' });
  assert.equal(gen.status, 0, gen.stderr);
  const lf = (p) => readFileSync(p, 'utf8').replace(/\r\n/g, '\n');
  return (name) => [lf(join(HERE, 'fixtures', 'evidence', name)), lf(join(d, name)), `regenerate test/fixtures/evidence/${name} with diag/generate-evidence-kinds.mjs`];
}

test("V1.10 The kinds table ironwork vendors is the writer's", (t) => {
  assert.equal(...generatedTables(t)('kinds.tsv'));
  for (const kind of Object.keys(KINDS)) assert.ok(JOURNAL_KINDS.has(kind) !== LEDGER_KINDS.has(kind), kind);
});

test("V1.11 The sink kinds ironwork vendors are the flow engine's", (t) => {
  const [committed, generated, message] = generatedTables(t)('sinks.tsv');
  assert.equal(committed, generated, message);
  assert.deepEqual(committed.split('\n').filter((l) => l && !l.startsWith('#')), Object.keys(SINK_KINDS).sort());
});

// V2 - The ledger

test('V2.1 Each closed run adds one ledger record carrying its tip', (t) => {
  const d = tmp(t);
  const j = run(d);
  const recs = readLines(join(d, LEDGER)).lines.map((l) => JSON.parse(l));
  assert.deepEqual(recs.map((r) => r.kind), ['genesis', 'run']);
  const last = recs[1];
  assert.equal(last.run, j.id);
  assert.equal(last.runChain, j.chain);
  assert.equal(last.runLength, j.tip.seq + 1);
  assert.equal(last.runTip, j.tip.hash);
});

test('V2.2 A held lock leaves the run unrecorded, not lost', (t) => {
  const d = tmp(t);
  prepareDir(d);
  writeFileSync(join(d, LOCK), `${process.pid} ${Date.now()}\n`);
  const j = openJournal(d, { command: 'scan', argv: [], roots: [], toolVersion: '0.0.0', lock: { waitMs: 100 } });
  j.append('finding', FINDING);
  const r = j.close({ exit: 0 });
  assert.equal(r.ledger, 'unrecorded');
  const close = JSON.parse(readLines(j.path).lines.at(-1));
  assert.equal(close.kind, 'close');
  assert.equal(close.ledger, 'unrecorded');
  assert.ok(!existsSync(join(d, LEDGER)));
});

test('V2.4 A ledger whose last line is no record is not extended', (t) => {
  const d = tmp(t);
  run(d);
  const good = readFileSync(join(d, LEDGER), 'utf8');
  const last = JSON.parse(good.trimEnd().split('\n').at(-1));
  for (const bad of [{ ...last, chain: undefined }, { ...last, runTip: '0'.repeat(64) }]) {
    const tail = `${good}${JSON.stringify(bad)}\n`;
    writeFileSync(join(d, LEDGER), tail);
    assert.equal(run(d).result.ledger, 'unrecorded');
    assert.equal(readFileSync(join(d, LEDGER), 'utf8'), tail);
  }
});

test('V2.3 A stale lock is broken and the break is recorded', (t) => {
  const d = tmp(t);
  prepareDir(d);
  const dead = spawnSync(process.execPath, ['-e', '0']).pid;
  writeFileSync(join(d, LOCK), `${dead} ${Date.now() - 120000}\n`);
  const j = run(d);
  assert.equal(j.result.ledger, 'recorded');
  const kinds = readLines(join(d, LEDGER)).lines.map((l) => JSON.parse(l));
  const broken = kinds.findIndex((r) => r.kind === 'lock-broken');
  assert.ok(broken >= 0);
  assert.equal(kinds[broken].holderPid, dead);
  assert.ok(broken < kinds.findIndex((r) => r.kind === 'run'));
});

test('V2.5 An empty lock is aged from its modification time', (t) => {
  const d = tmp(t);
  prepareDir(d);
  writeFileSync(join(d, LOCK), '');
  const fresh = openJournal(d, { command: 'scan', argv: [], roots: [], toolVersion: '0.0.0', lock: { waitMs: 100 } });
  assert.equal(fresh.close({ exit: 0 }).ledger, 'unrecorded');
  const old = (Date.now() - 120000) / 1000;
  utimesSync(join(d, LOCK), old, old);
  assert.equal(run(d).result.ledger, 'recorded');
  const records = readLines(join(d, LEDGER)).lines.map((l) => JSON.parse(l));
  const broken = records.find((r) => r.kind === 'lock-broken');
  assert.equal(broken.holderPid, null);
  assert.ok(broken.ageMs >= 119000);
  assert.equal(verifyEvidence(d).verified, true);
});

test('V2.6 A lock taken after a stale one was read is left alone', (t) => {
  const d = tmp(t);
  prepareDir(d);
  const lock = join(d, LOCK);
  const staleText = `999999 ${Date.now() - 120000}\n`;
  writeFileSync(lock, staleText);
  const seen = { text: staleText, ino: statSync(lock).ino };
  unlinkSync(lock);
  const peer = `${process.pid} ${Date.now()}\n`;
  writeFileSync(lock, peer);
  // A rename or a link changes a file's ctime, so an unchanged one shows the lock never left its path.
  const before = statSync(lock, { bigint: true });
  assert.equal(breakStale(lock, seen), false);
  const after = statSync(lock, { bigint: true });
  assert.equal(readFileSync(lock, 'utf8'), peer);
  assert.deepEqual([after.ino, after.ctimeNs], [before.ino, before.ctimeNs]);
  assert.deepEqual(readdirSync(d).filter((n) => n.startsWith(LOCK)), [LOCK]);
  assert.equal(breakStale(lock, { text: peer, ino: statSync(lock).ino }), true);
  assert.match(readFileSync(lock, 'utf8'), new RegExp(`^${process.pid} \\d+\\n$`));
  assert.deepEqual(readdirSync(d).filter((n) => n.startsWith(LOCK)), [LOCK]);
});

test("V2.7 A breaker's claim is held while it breaks, and removed once stale", (t) => {
  const d = tmp(t);
  prepareDir(d);
  const dead = spawnSync(process.execPath, ['-e', '0']).pid;
  const staleText = `${dead} ${Date.now() - 120000}\n`;
  writeFileSync(join(d, LOCK), staleText);
  writeFileSync(join(d, `${LOCK}.break`), `${process.pid} ${Date.now()}\n`);
  const waiting = openJournal(d, { command: 'scan', argv: [], roots: [], toolVersion: '0.0.0', lock: { waitMs: 100 } });
  assert.equal(waiting.close({ exit: 0 }).ledger, 'unrecorded');
  assert.equal(readFileSync(join(d, LOCK), 'utf8'), staleText);
  writeFileSync(join(d, `${LOCK}.break`), `${dead} ${Date.now() - 120000}\n`);
  assert.equal(run(d).result.ledger, 'recorded');
  assert.ok(readLines(join(d, LEDGER)).lines.some((l) => JSON.parse(l).kind === 'lock-broken'));
  assert.deepEqual(readdirSync(d).filter((n) => n.startsWith(LOCK)), []);
});

// V3 - Verify

test('V3.1 An untouched evidence directory verifies', (t) => {
  const d = tmp(t);
  run(d);
  run(d, []);
  const v = verifyEvidence(d);
  assert.equal(v.verified, true);
  assert.deepEqual(v.broken, []);
  assert.deepEqual(v.unrecorded, []);
  assert.deepEqual(v.open, []);
});

test('V3.2 An edited field breaks the chain at that record', (t) => {
  const d = tmp(t);
  const j = run(d);
  const lines = readLines(j.path).lines;
  const i = lines.findIndex((l) => JSON.parse(l).kind === 'finding');
  const rec = JSON.parse(lines[i]);
  rec.line = 11;
  lines[i] = canonical(rec);
  writeFileSync(j.path, `${lines.join('\n')}\n`);
  const v = verifyEvidence(d);
  assert.equal(v.verified, false);
  assert.deepEqual(v.broken[0], { file: `runs/${j.id}.jsonl`, line: i + 1, check: 'hash' });
  assert.equal(v.exit, 1);
});

test('V3.3 A deleted record breaks the chain at the next one', (t) => {
  const d = tmp(t);
  const j = run(d, [FINDING, { ...FINDING, fingerprint: 'fp2', line: 20 }]);
  const lines = readLines(j.path).lines;
  lines.splice(1, 1);
  writeFileSync(j.path, `${lines.join('\n')}\n`);
  const v = verifyEvidence(d);
  const b = v.broken.find((x) => x.file === `runs/${j.id}.jsonl`);
  assert.equal(b.line, 2);
  assert.ok(['seq', 'prev'].includes(b.check), b.check);
});

test('V3.4 A record spliced from another journal is caught by chain', (t) => {
  const d = tmp(t);
  const a = run(d);
  const b = run(d, [{ ...FINDING, fingerprint: 'other' }]);
  const la = readLines(a.path).lines;
  la[1] = readLines(b.path).lines[1];
  writeFileSync(a.path, `${la.join('\n')}\n`);
  const v = verifyEvidence(d);
  assert.ok(v.broken.some((x) => x.file === `runs/${a.id}.jsonl` && x.line === 2 && x.check === 'chain'), JSON.stringify(v.broken));
});

test('V3.5 A run journal the ledger does not name is unrecorded', (t) => {
  const d = tmp(t);
  run(d);
  const id = '20260930T000000Z-aaaaaaaaaaaaaaaa';
  const chain = newChain();
  const open = makeRecord({ chain, prev: null, kind: 'open', fields: { tool: 'cobolwork', toolVersion: '0', command: 'scan', argv: [], roots: [] }, at: '2026-09-30T00:00:00.000Z' });
  const close = makeRecord({ chain, prev: open.record, kind: 'close', fields: { exit: 0 }, at: '2026-09-30T00:00:01.000Z' });
  const fd = createExclusive(join(d, 'runs', `${id}.jsonl`));
  try { writeAll(fd, open.line + close.line); } finally { syncClose(fd); }
  const v = verifyEvidence(d);
  assert.deepEqual(v.unrecorded, [id]);
  assert.equal(v.verified, true);
});

test('V3.6 A journal with no close is open, not broken', (t) => {
  const d = tmp(t);
  run(d);
  const id = '20260930T000000Z-bbbbbbbbbbbbbbbb';
  const chain = newChain();
  const open = makeRecord({ chain, prev: null, kind: 'open', fields: { tool: 'cobolwork', toolVersion: '0', command: 'scan', argv: [], roots: [] }, at: '2026-09-30T00:00:00.000Z' });
  const finding = makeRecord({ chain, prev: open.record, kind: 'finding', fields: FINDING, at: '2026-09-30T00:00:01.000Z' });
  const fd = createExclusive(join(d, 'runs', `${id}.jsonl`));
  try { writeAll(fd, open.line + finding.line); } finally { syncClose(fd); }
  const v = verifyEvidence(d);
  assert.deepEqual(v.open, [id]);
  assert.equal(v.verified, true);
});

test('V3.7 A ledger rewritten from genesis verifies but is not sealed', GIT, (t) => {
  const d = tmp(t);
  const first = run(d);
  const second = run(d);
  const s = seal(d, { toolVersion: '0.0.0' });
  const repo = join(d, 'anchor');
  gitRepo(repo);
  anchorGit(s.path, { repo, chain: ledgerChainOf(s), seq: s.seq });
  // Rewritten consistently, under the same chain, with the second run removed.
  const recs = readLines(join(d, LEDGER)).lines.map((l) => JSON.parse(l));
  const g = makeRecord({ chain: recs[0].chain, prev: null, kind: 'genesis', fields: { createdAt: recs[0].createdAt }, at: recs[0].at });
  const r1 = recs.find((r) => r.run === first.id);
  const one = makeRecord({ chain: recs[0].chain, prev: g.record, kind: 'run', fields: { run: r1.run, runChain: r1.runChain, runLength: r1.runLength, runTip: r1.runTip }, at: r1.at });
  writeFileSync(join(d, LEDGER), g.line + one.line);
  unlinkSync(join(d, 'runs', `${second.id}.jsonl`));
  rmSync(join(d, 'seals'), { recursive: true });
  const v = verifyEvidence(d, { anchorGit: repo, anchorRef: 'HEAD' });
  assert.equal(v.verified, true, JSON.stringify(v.broken));
  assert.equal(v.sealed, false);
  assert.equal(v.exit, 1);
});

test('V3.8 A truncated ledger is caught by the seal', GIT, (t) => {
  const d = tmp(t);
  run(d);
  run(d);
  const s = seal(d, { toolVersion: '0.0.0' });
  const repo = join(d, 'anchor');
  gitRepo(repo);
  anchorGit(s.path, { repo, chain: ledgerChainOf(s), seq: s.seq });
  const lines = readLines(join(d, LEDGER)).lines;
  writeFileSync(join(d, LEDGER), `${lines.slice(0, -1).join('\n')}\n`);
  const v = verifyEvidence(d, { anchorGit: repo, anchorRef: 'HEAD' });
  assert.equal(v.sealed, false);
  assert.match(v.sealedReason, /records/);
});

test('V3.9 No witness leaves sealed null and the exit status 3', (t) => {
  const d = tmp(t);
  run(d);
  seal(d, { toolVersion: '0.0.0' });
  const v = verifyEvidence(d);
  assert.equal(v.sealed, null);
  assert.equal(v.anchored, true);
  assert.match(v.sealedReason, /witness/);
  assert.equal(v.exit, 3);
});

test('V3.10 Verify names the clauses a run journal and its chain answer', (t) => {
  const d = tmp(t);
  run(d);
  const r = cli(['evidence', 'verify', '--evidence', d]);
  const answered = JSON.parse(r.stdout).compliance.map((c) => `${c.evidenceId} ${c.framework} ${c.clause}`);
  assert.deepEqual(answered, [
    'journal-records nist-800-53r5 AU-3',
    'journal-records cobit-2019 DSS06.05',
    'journal-chain nist-800-53r5 AU-9(3)',
    'journal-chain cobit-2019 DSS06.05',
  ]);
});

test('V3.11 A broken chain answers no clause for the chain', (t) => {
  const d = tmp(t);
  const j = run(d);
  const lines = readLines(j.path).lines;
  const i = lines.findIndex((l) => JSON.parse(l).kind === 'finding');
  lines[i] = canonical({ ...JSON.parse(lines[i]), line: 11 });
  writeFileSync(j.path, `${lines.join('\n')}\n`);
  const r = cli(['evidence', 'verify', '--evidence', d]);
  assert.deepEqual([...new Set(JSON.parse(r.stdout).compliance.map((c) => c.evidenceId))], ['journal-records']);
});

// V4 - Seals and signatures

test('V4.1 A seal is an in-toto statement over the ledger tip in a DSSE envelope', (t) => {
  const d = tmp(t);
  run(d);
  const s = seal(d, { toolVersion: '0.0.0' });
  const env = JSON.parse(readFileSync(s.path, 'utf8'));
  assert.equal(env.payloadType, PAYLOAD_TYPE);
  const st = JSON.parse(Buffer.from(env.payload, 'base64').toString('utf8'));
  const tip = JSON.parse(readLines(join(d, LEDGER)).lines.at(-1));
  assert.equal(st._type, STATEMENT_TYPE);
  assert.equal(st.predicateType, SEAL_PREDICATE);
  assert.deepEqual(st.subject, [{ name: `ledger:${tip.chain}`, digest: { sha256: tip.hash } }]);
  assert.equal(st.predicate.ledgerLength, tip.seq + 1);
  assert.deepEqual(env.signatures, []);
});

test('V4.2 A seal names the seal before it', (t) => {
  const d = tmp(t);
  run(d);
  const first = seal(d, { toolVersion: '0.0.0' });
  run(d);
  const second = seal(d, { toolVersion: '0.0.0' });
  assert.equal(first.statement.predicate.previousSeal, null);
  assert.equal(second.statement.predicate.previousSeal.sha256, sha256(readFileSync(first.path)));
});

test('V4.3 An SSH-signed seal verifies against allowed signers', SSH, (t) => {
  for (const type of ['ed25519', 'ecdsa']) {
    const d = tmp(t);
    const key = sshKey(d, type);
    run(d);
    const s = seal(d, { sshKey: key.path, toolVersion: '0.0.0' });
    assert.equal(s.signed, true);
    const v = verifyEvidence(d, { allowed: allowedFor(['ci@example.invalid', key]) });
    const [sig] = v.signatures[0].results;
    assert.equal(sig.valid, true, `${type}: ${sig.reason}`);
    assert.deepEqual(sig.principals, ['ci@example.invalid']);
  }
});

test('V4.4 A signature over a different ledger does not verify', SSH, (t) => {
  const d = tmp(t);
  const key = sshKey(d);
  run(d);
  const s = seal(d, { sshKey: key.path, toolVersion: '0.0.0' });
  const env = JSON.parse(readFileSync(s.path, 'utf8'));
  const st = JSON.parse(Buffer.from(env.payload, 'base64').toString('utf8'));
  st.subject[0].digest.sha256 = 'f'.repeat(64);
  env.payload = Buffer.from(canonical(st)).toString('base64');
  writeFileSync(s.path, `${canonical(env)}\n`);
  const v = verifyEvidence(d, { allowed: allowedFor(['ci', key]) });
  assert.equal(v.signatures[0].results[0].valid, false);
  assert.equal(v.anchored, false);
});

test('V4.5 A signer outside allowed signers does not seal', { ...SSH, ...GIT }, (t) => {
  const d = tmp(t);
  const trusted = sshKey(d, 'ed25519', 'trusted');
  const other = sshKey(d, 'ed25519', 'other');
  run(d);
  const s = seal(d, { sshKey: other.path, toolVersion: '0.0.0' });
  const repo = join(d, 'anchor');
  gitRepo(repo);
  anchorGit(s.path, { repo, chain: ledgerChainOf(s), seq: s.seq });
  const v = verifyEvidence(d, { allowed: allowedFor(['ci', trusted]), anchorGit: repo, anchorRef: 'HEAD' });
  assert.equal(v.signatures[0].results[0].valid, false);
  assert.equal(v.sealed, false);
});

test('V4.6 A signer program is run with the PAE on standard input', process.platform === 'win32' ? { skip: 'the signer here is a shell script' } : SSH, (t) => {
  const d = tmp(t);
  const key = sshKey(d);
  const signer = join(d, 'signer.sh');
  writeFileSync(signer, `#!/bin/sh\n[ "$1" = cobolwork-evidence ] || exit 9\nexec ssh-keygen -Y sign -f '${key.path}' -n "$1"\n`);
  chmodSync(signer, 0o755);
  run(d);
  const s = seal(d, { signer, toolVersion: '0.0.0' });
  assert.equal(s.signed, true);
  const v = verifyEvidence(d, { allowed: allowedFor(['kms', key]) });
  assert.equal(v.signatures[0].results[0].valid, true);
  assert.throws(() => seal(d, { signer, expectKeyid: 'SHA256:not-this-key', toolVersion: '0.0.0' }), /expected/);
});

test('V4.7 A deleted seal breaks the seal chain', (t) => {
  const d = tmp(t);
  run(d);
  const first = seal(d, { toolVersion: '0.0.0' });
  run(d);
  const second = seal(d, { toolVersion: '0.0.0' });
  unlinkSync(first.path);
  const v = verifyEvidence(d);
  assert.ok(v.broken.some((b) => b.file === `seals/${second.seq}.dsse.json` && b.check === 'seal-chain'), JSON.stringify(v.broken));
});

// An ML-DSA-65 key from `evidence keygen`, and its allowed_signers key fields.
function pqKey(dir, name = 'pq') {
  const out = join(dir, name);
  const r = cli(['evidence', 'keygen', '--out', out, '--quiet']);
  assert.equal(r.status, 0, r.stderr);
  return { path: out, line: readFileSync(`${out}.pub`, 'utf8').trim(), keyid: JSON.parse(r.stdout).keyid };
}
const envelopeAt = (p) => JSON.parse(readFileSync(p, 'utf8'));
const rewrite = (p, env) => writeFileSync(p, `${canonical(env)}\n`);
const flipB64 = (s, at = 20) => { const b = Buffer.from(s, 'base64'); b[at] ^= 1; return b.toString('base64'); };
function witnessed(d, s) {
  const repo = join(d, 'anchor');
  gitRepo(repo);
  anchorGit(s.path, { repo, chain: ledgerChainOf(s), seq: s.seq });
  return repo;
}

test('V4.8 An ML-DSA-65 seal verifies against allowed signers', GIT, (t) => {
  const d = tmp(t);
  const key = pqKey(d);
  assert.equal(statSync(key.path).mode & 0o777, process.platform === 'win32' ? statSync(key.path).mode & 0o777 : 0o600);
  assert.notEqual(cli(['evidence', 'keygen', '--out', key.path, '--quiet']).status, 0, 'keygen never overwrites a key');
  run(d);
  const s = seal(d, { mldsaKey: key.path, toolVersion: '0.0.0' });
  assert.deepEqual(s.envelope.signatures.map((x) => [x.alg, x.keyid]), [['ml-dsa-65', key.keyid]]);
  const repo = witnessed(d, s);
  const v = verifyEvidence(d, { allowed: allowedFor(['ci@example.invalid', key]), anchorGit: repo, anchorRef: 'HEAD', requirePq: true });
  const [sig] = v.signatures[0].results;
  assert.equal(sig.valid, true, sig.reason);
  assert.deepEqual(sig.principals, ['ci@example.invalid']);
  assert.equal(v.signatures[0].pq, 'valid');
  assert.equal(v.sealed, true, v.sealedReason);
  if (process.platform !== 'win32') {
    chmodSync(key.path, 0o644);
    assert.throws(() => seal(d, { mldsaKey: key.path, toolVersion: '0.0.0' }), /readable by others/);
  }
});

test('V4.9 Every signature a seal carries must verify', { ...SSH, ...GIT }, (t) => {
  const tampers = {
    'the ML-DSA-65 signature': (env) => { env.signatures[0].sig = flipB64(env.signatures[0].sig); },
    'the SSH signature': (env) => { env.signatures[1].sig = flipB64(env.signatures[1].sig, 60); },
    'the ML-DSA-65 algorithm id': (env) => { env.signatures[0].alg = 'sshsig'; },
    'the payload': (env) => { const st = JSON.parse(Buffer.from(env.payload, 'base64')); st.predicate.sealedAt = '1970-01-01T00:00:00Z'; env.payload = Buffer.from(canonical(st)).toString('base64'); },
  };
  for (const [what, tamper] of Object.entries(tampers)) {
    const d = tmp(t);
    const pq = pqKey(d);
    const ssh = sshKey(d);
    run(d);
    const s = seal(d, { mldsaKey: pq.path, sshKey: ssh.path, toolVersion: '0.0.0' });
    assert.deepEqual(s.envelope.signatures.map((x) => x.alg), ['ml-dsa-65', 'sshsig']);
    const allowed = allowedFor(['ci', pq], ['ci', ssh]);
    const env = envelopeAt(s.path);
    tamper(env);
    rewrite(s.path, env);
    const v = verifyEvidence(d, { allowed, anchorGit: witnessed(d, s), anchorRef: 'HEAD' });
    assert.ok(v.signatures[0].results.some((r) => r.valid === false), `${what}: ${JSON.stringify(v.signatures[0].results)}`);
    assert.equal(v.sealed, false, `${what} tampered must not seal: ${v.sealedReason}`);
  }
});

test('V4.10 Under --require-pq a seal without a valid ML-DSA-65 signature does not seal', { ...SSH, ...GIT }, (t) => {
  const d = tmp(t);
  const pq = pqKey(d);
  const ssh = sshKey(d);
  run(d);
  const s = seal(d, { mldsaKey: pq.path, sshKey: ssh.path, toolVersion: '0.0.0' });
  const env = envelopeAt(s.path);
  env.signatures = env.signatures.filter((x) => x.alg !== 'ml-dsa-65');
  rewrite(s.path, env);
  const repo = witnessed(d, s);
  const allowed = allowedFor(['ci', pq], ['ci', ssh]);
  const legacy = verifyEvidence(d, { allowed, anchorGit: repo, anchorRef: 'HEAD' });
  assert.equal(legacy.sealed, true, legacy.sealedReason);
  assert.equal(legacy.signatures[0].pq, 'absent');
  const strict = verifyEvidence(d, { allowed, anchorGit: repo, anchorRef: 'HEAD', requirePq: true });
  assert.equal(strict.sealed, false);
  assert.match(strict.sealedReason, /no valid ml-dsa-65 signature/);
  const file = join(d, 'allowed_signers');
  writeFileSync(file, [pq, ssh].map((k) => `ci namespaces="cobolwork-evidence" ${k.line}`).join('\n'));
  const r = cli(['evidence', 'verify', '--evidence', d, '--allowed-signers', file, '--anchor-git', repo, '--ref', 'HEAD', '--require-pq', '--quiet']);
  assert.equal(r.status, 1, r.stdout);
});

test('V4.11 A version 1 seal still verifies', SSH, (t) => {
  const d = tmp(t);
  const key = sshKey(d);
  run(d);
  const tip = JSON.parse(readLines(join(d, LEDGER)).lines.at(-1));
  const st = { _type: STATEMENT_TYPE, subject: [{ name: `ledger:${tip.chain}`, digest: { sha256: tip.hash } }], predicateType: SEAL_PREDICATE_V1,
    predicate: { ledgerLength: tip.seq + 1, sealedAt: '2026-01-01T00:00:00.000Z', previousSeal: null, tool: { name: 'cobolwork', version: '0.0.0' } } };
  const payload = Buffer.from(canonical(st));
  const signed = spawnSync('ssh-keygen', ['-Y', 'sign', '-f', key.path, '-n', 'cobolwork-evidence'], { input: pae(PAYLOAD_TYPE, payload), timeout: 20000 });
  assert.equal(signed.status, 0, String(signed.stderr));
  const blob = Buffer.from(String(signed.stdout).replace(/-----[A-Z ]+-----|\s+/g, ''), 'base64');
  mkdirSync(join(d, 'seals'), { recursive: true });
  writeFileSync(join(d, 'seals', '0.dsse.json'), `${canonical({ payloadType: PAYLOAD_TYPE, payload: payload.toString('base64'), signatures: [{ keyid: 'SHA256:legacy', sig: blob.toString('base64') }] })}\n`);
  const v = verifyEvidence(d, { allowed: allowedFor(['ci', key]) });
  assert.deepEqual(v.broken, []);
  assert.equal(v.signatures[0].version, 1);
  assert.equal(v.signatures[0].results[0].valid, true, v.signatures[0].results[0].reason);
  assert.equal(v.signatures[0].results[0].alg, 'sshsig');
});

test('V4.12 A version 2 signature that names no algorithm, or one not verified here, is not a pass', { ...SSH, ...GIT }, (t) => {
  const cases = { 'no alg': [(e) => { delete e.signatures[0].alg; }, false], 'an unknown alg': [(e) => { e.signatures[0].alg = 'ml-dsa-87'; }, null] };
  for (const [what, [tamper, expected]] of Object.entries(cases)) {
    const d = tmp(t);
    const pq = pqKey(d);
    run(d);
    const s = seal(d, { mldsaKey: pq.path, toolVersion: '0.0.0' });
    const env = envelopeAt(s.path);
    tamper(env);
    rewrite(s.path, env);
    const v = verifyEvidence(d, { allowed: allowedFor(['ci', pq]), anchorGit: witnessed(d, s), anchorRef: 'HEAD' });
    assert.equal(v.signatures[0].results[0].valid, expected, what);
    assert.notEqual(v.sealed, true, what);
  }
});

// V5 - Witnesses

test('V5.1 A git anchor commits the envelope to the anchor repository', GIT, (t) => {
  const d = tmp(t);
  run(d);
  const s = seal(d, { toolVersion: '0.0.0' });
  const repo = join(d, 'anchor');
  const git = gitRepo(repo);
  const a = anchorGit(s.path, { repo, chain: ledgerChainOf(s), seq: s.seq });
  assert.equal(a.pushed, false);
  assert.equal(git('show', `HEAD:${ledgerChainOf(s)}/${s.seq}.dsse.json`), readFileSync(s.path, 'utf8').trim());
  assert.throws(() => anchorGit(s.path, { repo, chain: '../escape', seq: 0 }), EvidenceRefusal);
});

test('V5.2 An anchor not pushed does not seal', { ...SSH, ...GIT }, (t) => {
  const d = tmp(t);
  const key = sshKey(d);
  run(d);
  const s = seal(d, { sshKey: key.path, toolVersion: '0.0.0' });
  const repo = join(d, 'anchor');
  const git = gitRepo(repo);
  const branch = git('rev-parse', '--abbrev-ref', 'HEAD');
  git('remote', 'add', 'origin', join(d, 'nowhere.git'));
  git('update-ref', `refs/remotes/origin/${branch}`, 'HEAD');
  git('config', `branch.${branch}.remote`, 'origin');
  git('config', `branch.${branch}.merge`, `refs/heads/${branch}`);
  anchorGit(s.path, { repo, chain: ledgerChainOf(s), seq: s.seq });
  const v = verifyEvidence(d, { allowed: allowedFor(['ci', key]), anchorGit: repo });
  assert.equal(v.sealed, null);
  assert.match(v.sealedReason, /not on @\{upstream\}/);
});

test('V5.3 An RFC 3161 request is DER over the envelope digest', () => {
  const bytes = Buffer.from('an envelope');
  const req = timeStampRequest(bytes);
  const der = req.der;
  // SEQUENCE { INTEGER 1, SEQUENCE { SEQUENCE { OID sha256, NULL }, OCTET STRING digest }, INTEGER nonce, BOOLEAN TRUE }
  assert.equal(der[0], 0x30);
  const body = der.subarray(2);
  assert.deepEqual([...body.subarray(0, 3)], [0x02, 0x01, 0x01]);
  const digest = createHash('sha256').update(bytes).digest();
  assert.ok(body.includes(Buffer.from([0x06, 0x09, 0x60, 0x86, 0x48, 0x01, 0x65, 0x03, 0x04, 0x02, 0x01])), 'SHA-256 OID');
  assert.ok(body.includes(Buffer.concat([Buffer.from([0x04, 0x20]), digest])), 'the digest as an OCTET STRING');
  assert.deepEqual([...der.subarray(-3)], [0x01, 0x01, 0xff]);
  assert.equal(req.digest, digest.toString('hex'));
  assert.notEqual(timeStampRequest(bytes).nonce, req.nonce);
});

// A TimeStampResp holding only what verify reads: status, the TSTInfo's imprint, genTime and nonce.
function timeStampResponse(digestHex, nonceHex) {
  const der = (tag, ...parts) => {
    const body = Buffer.concat(parts);
    const len = body.length < 128 ? Buffer.from([body.length]) : Buffer.from([0x82, body.length >> 8, body.length & 0xff]);
    return Buffer.concat([Buffer.from([tag]), len, body]);
  };
  const oid = (...bytes) => der(0x06, Buffer.from(bytes));
  const sha256Oid = oid(0x60, 0x86, 0x48, 0x01, 0x65, 0x03, 0x04, 0x02, 0x01);
  const tst = der(0x30, der(0x02, Buffer.from([1])), oid(0x2a, 0x03), der(0x30, der(0x30, sha256Oid, Buffer.from([0x05, 0x00])), der(0x04, Buffer.from(digestHex, 'hex'))),
    der(0x02, Buffer.from([7])), der(0x18, Buffer.from('20261002120000Z')), der(0x02, Buffer.from(nonceHex, 'hex')));
  const encapsulated = der(0x30, oid(0x2a, 0x86, 0x48, 0x86, 0xf7, 0x0d, 0x01, 0x09, 0x10, 0x01, 0x04), der(0xa0, der(0x04, tst)));
  const signed = der(0x30, der(0x02, Buffer.from([3])), der(0x31), encapsulated, der(0x31));
  return der(0x30, der(0x30, der(0x02, Buffer.from([0]))), der(0x30, oid(0x2a, 0x86, 0x48, 0x86, 0xf7, 0x0d, 0x01, 0x07, 0x02), der(0xa0, signed)));
}

test('V5.4 A time-stamp response for another digest does not seal', (t) => {
  const d = tmp(t);
  run(d);
  seal(d, { toolVersion: '0.0.0' });
  const a = cli(['evidence', 'anchor', '--evidence', d, '--tsq', join(d, 'req.tsq'), '--quiet']);
  assert.equal(a.status, 0, a.stderr);
  const { nonce } = JSON.parse(a.stdout).tsq;
  assert.ok(existsSync(join(d, 'seals', '0.tsq')), 'the request is kept beside the seal');
  writeFileSync(join(d, 'resp.tsr'), timeStampResponse('ab'.repeat(32), nonce));
  const v = cli(['evidence', 'verify', '--evidence', d, '--tsr', join(d, 'resp.tsr'), '--quiet']);
  assert.equal(v.status, 1, v.stderr);
  const verdict = JSON.parse(v.stdout);
  assert.equal(verdict.sealed, false);
  assert.match(verdict.sealedReason, /message imprint/);
});

// A time-stamp authority made with the openssl on PATH: a CA, a TSA certificate it signed, and a
// configuration `openssl ts -reply` reads. Null when that openssl cannot make one.
function testAuthority(d) {
  const cnf = join(d, 'tsa.cnf');
  writeFileSync(join(d, 'serial'), '01\n');
  writeFileSync(cnf, [
    '[ req ]', 'distinguished_name = dn', 'prompt = no', '[ dn ]', 'CN = test',
    '[ ca ]', 'basicConstraints = critical,CA:TRUE', 'keyUsage = critical,keyCertSign',
    '[ tsa ]', 'basicConstraints = critical,CA:FALSE', 'extendedKeyUsage = critical,timeStamping', 'keyUsage = critical,digitalSignature',
    '[ tsa1 ]', `serial = ${join(d, 'serial')}`, `signer_cert = ${join(d, 'tsa.pem')}`, `certs = ${join(d, 'ca.pem')}`, `signer_key = ${join(d, 'tsa.key')}`,
    'default_policy = 1.2.3.4.1', 'digests = sha256', 'signer_digest = sha256', 'accuracy = secs:1', '',
  ].join('\n'));
  const ok = (...args) => spawnSync('openssl', args, { cwd: d, timeout: 20000 }).status === 0;
  const made = ok('ecparam', '-name', 'prime256v1', '-genkey', '-noout', '-out', 'ca.key')
    && ok('req', '-new', '-x509', '-key', 'ca.key', '-out', 'ca.pem', '-days', '2', '-config', cnf, '-extensions', 'ca', '-subj', '/CN=Evidence Test CA')
    && ok('ecparam', '-name', 'prime256v1', '-genkey', '-noout', '-out', 'tsa.key')
    && ok('req', '-new', '-key', 'tsa.key', '-out', 'tsa.csr', '-config', cnf, '-subj', '/CN=Evidence Test TSA')
    && ok('x509', '-req', '-in', 'tsa.csr', '-CA', 'ca.pem', '-CAkey', 'ca.key', '-CAcreateserial', '-out', 'tsa.pem', '-days', '2', '-extfile', cnf, '-extensions', 'tsa');
  return made ? { ca: join(d, 'ca.pem'), reply: (query, out) => ok('ts', '-reply', '-config', cnf, '-section', 'tsa1', '-queryfile', query, '-out', out) } : null;
}

test('V5.7 A time-stamp response for the seal and the nonce of its kept request seals', { ...SSH, ...(have('openssl') ? {} : { skip: 'openssl is not on PATH' }) }, (t) => {
  const d = tmp(t);
  const tsa = testAuthority(d);
  if (!tsa) return t.skip('the openssl on PATH cannot make a test time-stamp authority');
  const key = sshKey(d);
  writeFileSync(join(d, 'allowed'), `ci namespaces="cobolwork-evidence" ${key.line}\n`);
  const ev = join(d, 'ev');
  run(ev);
  seal(ev, { sshKey: key.path, toolVersion: '0.0.0' });
  assert.equal(cli(['evidence', 'anchor', '--evidence', ev, '--tsq', join(d, 'req.tsq')]).status, 0);
  if (!tsa.reply(join(d, 'req.tsq'), join(d, 'resp.tsr'))) return t.skip('the openssl on PATH does not answer a time-stamp request');
  const verify = (...extra) => {
    const r = cli(['evidence', 'verify', '--evidence', ev, '--allowed-signers', join(d, 'allowed'), '--tsr', join(d, 'resp.tsr'), '--quiet', ...extra]);
    return { status: r.status, ...JSON.parse(r.stdout) };
  };
  const good = verify('--tsa-ca', tsa.ca);
  assert.equal(good.sealed, true, good.sealedReason);
  assert.equal(good.status, 0);
  assert.equal(good.timeStamp.seal, '0.dsse.json');
  assert.equal(verify().sealed, null, 'without the CA the signature is unchecked');
  mkdirSync(join(d, 'stranger'));
  const stranger = testAuthority(join(d, 'stranger'));
  assert.equal(verify('--tsa-ca', stranger.ca).sealed, false, 'another CA does not vouch for the response');
});

test('V5.8 A cosign bundle over a seal seals', { ...SSH, ...(have('cosign') ? {} : { skip: 'cosign is not on PATH' }) }, (t) => {
  const d = tmp(t);
  const env = { ...process.env, COSIGN_PASSWORD: '' };
  const cosign = (...args) => spawnSync('cosign', args, { cwd: d, env, timeout: 60000 });
  if (cosign('generate-key-pair').status !== 0) return t.skip('cosign cannot make a key pair here');
  const key = sshKey(d);
  writeFileSync(join(d, 'allowed'), `ci namespaces="cobolwork-evidence" ${key.line}\n`);
  const ev = join(d, 'ev');
  run(ev);
  const s = seal(ev, { sshKey: key.path, toolVersion: '0.0.0' });
  writeFileSync(join(d, 'other'), 'not a seal\n');
  for (const [blob, bundle] of [[s.path, 'seal.bundle'], [join(d, 'other'), 'other.bundle']]) {
    const r = cosign('sign-blob', '--key', 'cosign.key', '--bundle', bundle, '--tlog-upload=false', '--use-signing-config=false', '--yes', blob);
    if (r.status !== 0) return t.skip(`cosign cannot sign offline here: ${String(r.stderr).trim().split('\n').pop()}`);
  }
  const verify = (bundle) => {
    const r = cli(['evidence', 'verify', '--evidence', ev, '--allowed-signers', join(d, 'allowed'), '--cosign-bundle', join(d, bundle), '--cosign-key', join(d, 'cosign.pub'), '--insecure-ignore-tlog', '--quiet']);
    return JSON.parse(r.stdout);
  };
  const good = verify('seal.bundle');
  assert.equal(good.sealed, true, good.sealedReason);
  assert.deepEqual(good.transparencyLog, { seal: '0.dsse.json', tlogChecked: false });
  const other = verify('other.bundle');
  assert.equal(other.sealed, false);
  assert.match(other.sealedReason, /verifies against no seal/);
});

// Two signed seals, each anchored in its own commit of a witness read at HEAD; the ledger then cut
// back to the first seal's length, as someone hiding the second run would cut it.
function twoWitnessedSeals(t) {
  const d = tmp(t);
  const key = sshKey(d);
  run(d);
  const first = seal(d, { sshKey: key.path, toolVersion: '0.0.0' });
  run(d);
  const second = seal(d, { sshKey: key.path, toolVersion: '0.0.0' });
  const repo = join(d, 'anchor');
  const git = gitRepo(repo);
  for (const s of [first, second]) anchorGit(s.path, { repo, chain: ledgerChainOf(s), seq: s.seq });
  const pin = git('rev-parse', 'HEAD');
  const lines = readFileSync(join(d, LEDGER), 'utf8').split('\n');
  writeFileSync(join(d, LEDGER), `${lines.slice(0, first.statement.predicate.ledgerLength).join('\n')}\n`);
  unlinkSync(second.path);
  const allowed = allowedFor(['ci', key]);
  const verify = (opts = {}) => verifyEvidence(d, { allowed, anchorGit: repo, anchorRef: 'HEAD', ...opts });
  return { d, git, pin, second, verify };
}

test('V5.5 A witness rewritten past its pinned commit does not seal', { ...SSH, ...GIT }, (t) => {
  const { git, pin, verify } = twoWitnessedSeals(t);
  assert.equal(verify().sealed, false, 'the witness still holds the newer seal');
  git('reset', '-q', '--hard', 'HEAD~1');
  const unpinned = verify();
  assert.equal(unpinned.sealed, true, 'without a pin the rewrite and the cut agree');
  const pinned = verify({ anchorPin: pin });
  assert.equal(pinned.sealed, false);
  assert.match(pinned.sealedReason, /rewritten/);
  assert.equal(pinned.exit, 1);
});

test('V5.6 A seal deleted from the witness after its pinned commit does not seal', { ...SSH, ...GIT }, (t) => {
  const { git, pin, second, verify } = twoWitnessedSeals(t);
  const rel = `${ledgerChainOf(second)}/${second.seq}.dsse.json`;
  git('rm', '-q', rel);
  git('commit', '-q', '-m', 'tidy');
  assert.equal(verify().sealed, true, 'without a pin the deletion goes unseen');
  const pinned = verify({ anchorPin: pin });
  assert.equal(pinned.sealed, false);
  assert.match(pinned.sealedReason, new RegExp(`${rel.replace('.', '\\.')}.*no longer holds it`));
  assert.equal(verify({ anchorPin: pin }).witnessCommit, git('rev-parse', 'HEAD'));
});

// V6 - Provenance

function buildTree(t) {
  const d = tmp(t);
  const src = join(d, 'repo');
  mkdirSync(join(src, 'copy'), { recursive: true });
  writeFileSync(join(src, 'PAY.cbl'), ['       IDENTIFICATION DIVISION.', '       PROGRAM-ID. PAY.', '       DATA DIVISION.', '       WORKING-STORAGE SECTION.', '       COPY PAYREC.', '       PROCEDURE DIVISION.', '           GOBACK.', ''].join('\n'));
  writeFileSync(join(src, 'copy', 'PAYREC.cpy'), '       01 PAY-REC PIC X(10).\n');
  writeFileSync(join(src, 'PAY.obj'), 'object bytes');
  return { d, src };
}
const buildWith = (src, args, env = {}) => cli(['build', src, '--quiet', ...args], env);

test('V6.1 SLSA provenance is a Statement v1 with the SLSA v1 predicate', (t) => {
  const { d, src } = buildTree(t);
  const r = buildWith(src, ['--provenance', join(d, 'prov.json'), '--provenance-format', 'slsa', '--artifact', join(src, 'PAY.obj'), '--out', join(d, 'build.json')]);
  assert.ok([0, 3].includes(r.status), r.stderr);
  const st = JSON.parse(readFileSync(join(d, 'prov.json'), 'utf8'));
  assert.equal(st._type, 'https://in-toto.io/Statement/v1');
  assert.equal(st.predicateType, 'https://slsa.dev/provenance/v1');
  assert.deepEqual(st.subject[0], { name: 'build.json', digest: { sha256: sha256(readFileSync(join(d, 'build.json'))) } });
  assert.deepEqual(st.subject[1], { name: 'PAY.obj', digest: { sha256: sha256('object bytes') } });
  assert.equal(st.predicate.buildDefinition.buildType, 'https://github.com/Portll/cobolwork/blob/main/docs/spec/evidence.md#build-v1');
  assert.equal(st.predicate.runDetails.builder.id, 'https://github.com/Portll/cobolwork/local');
  assert.ok(!JSON.stringify(st).includes(d), 'no absolute path of this machine');
});

test('V6.2 Every source read is a resolved dependency with its digest', (t) => {
  const { d, src } = buildTree(t);
  buildWith(src, ['--provenance', join(d, 'plain.json')]);
  buildWith(src, ['--provenance', join(d, 'slsa.json'), '--provenance-format', 'slsa']);
  const plain = JSON.parse(readFileSync(join(d, 'plain.json'), 'utf8'));
  const deps = JSON.parse(readFileSync(join(d, 'slsa.json'), 'utf8')).predicate.buildDefinition.resolvedDependencies;
  assert.ok(plain.sources.length >= 2, 'the program and its copybook were hashed');
  for (const s of plain.sources) assert.ok(deps.some((x) => x.uri === `file:${s.path}` && x.digest.sha256 === s.sha256), s.path);
  assert.ok(deps.some((x) => x.name === 'copy/PAYREC.cpy'));
});

test("V6.3 The run journal's tip is a byproduct", (t) => {
  const { d, src } = buildTree(t);
  buildWith(src, ['--provenance', join(d, 'slsa.json'), '--provenance-format', 'slsa', '--evidence', join(d, 'ev')]);
  const st = JSON.parse(readFileSync(join(d, 'slsa.json'), 'utf8'));
  const [run] = readdirSync(join(d, 'ev', 'runs'));
  const records = readLines(join(d, 'ev', 'runs', run)).lines.map((l) => JSON.parse(l));
  const [byproduct] = st.predicate.runDetails.byproducts;
  assert.equal(byproduct.name, `evidence:run:${run.replace(/\.jsonl$/, '')}`);
  assert.ok(records.some((r) => r.hash === byproduct.digest.sha256), 'the byproduct names a record of the run');
  const out = records.find((r) => r.kind === 'output' && r.name === 'provenance');
  assert.equal(out.sha256, sha256(readFileSync(join(d, 'slsa.json'))), 'and the journal records the statement by digest');
});

test('V6.4 The default provenance record is unchanged', (t) => {
  const { d, src } = buildTree(t);
  buildWith(src, ['--provenance', join(d, 'plain.json')], { SOURCE_DATE_EPOCH: '1790700000' });
  const plain = JSON.parse(readFileSync(join(d, 'plain.json'), 'utf8'));
  assert.equal(plain.tool, 'cobolwork-build-provenance');
  assert.ok(Array.isArray(plain.sources));
  assert.equal(plain.builtAt, new Date(1790700000 * 1000).toISOString());
  const r = cli(['build', src, '--provenance-format', 'slsa']);
  assert.equal(r.status, 2, 'a format with no --provenance file is refused');
});

// V7 - The bill of materials

function estate(t) {
  const d = tmp(t);
  const src = join(d, 'estate');
  mkdirSync(join(src, 'copy'), { recursive: true });
  mkdirSync(join(src, 'jcl'), { recursive: true });
  writeFileSync(join(src, 'PAYMAIN.cbl'), ['       CBL TRUNC(OPT),ARITH(EXTEND)', '       IDENTIFICATION DIVISION.', '       PROGRAM-ID. PAYMAIN.', '       DATA DIVISION.', '       WORKING-STORAGE SECTION.', '       COPY PAYREC.', "       01 WS-PGM PIC X(8) VALUE 'PAYCALC'.", '       PROCEDURE DIVISION.', "           CALL 'PAYCALC' USING PAY-REC.", '           CALL WS-PGM USING PAY-REC.', '           EXEC CICS RETURN END-EXEC.', '           GOBACK.', ''].join('\n'));
  writeFileSync(join(src, 'PAYCALC.cbl'), ['       IDENTIFICATION DIVISION.', '       PROGRAM-ID. PAYCALC.', '       DATA DIVISION.', '       LINKAGE SECTION.', '       COPY PAYREC.', '       PROCEDURE DIVISION USING PAY-REC.', '           GOBACK.', ''].join('\n'));
  writeFileSync(join(src, 'copy', 'PAYREC.cpy'), '       01 PAY-REC PIC X(10).\n');
  writeFileSync(join(src, 'jcl', 'PAYJOB.jcl'), '//PAYJOB JOB 1\n//S1 EXEC PGM=PAYMAIN\n');
  return { d, src };
}
const bomOf = (src, env = {}) => JSON.parse(cli(['sbom', src, '--quiet'], env).stdout);
const comp = (bom, ref) => bom.components.find((c) => c['bom-ref'] === ref);
const prop = (c, name) => (c.properties || []).find((p) => p.name === name)?.value;
const deps = (bom, ref) => (bom.dependencies.find((x) => x.ref === ref) || { dependsOn: [] }).dependsOn;

test('V6.5 The compiler arguments are recorded without their values', (t) => {
  const argv = ['-x', '-I', '/home/someone/copy', '-DKEY=hunter2', '-I/opt/lib', 'PAY.cbl'];
  const st = slsaStatement({ provenance: { sources: [], revisions: {}, policy: { sha256: 'b'.repeat(64), setBy: 'floor' }, compiler: { path: '/usr/bin/cobc', sha256: 'a'.repeat(64), argv } }, docBytes: Buffer.from('{}'), root: tmp(t) });
  const p = st.predicate.buildDefinition.externalParameters;
  assert.deepEqual(p.compilerArguments, ['-x', '-I', '<value>', '-DKEY=<value>', '-I<value>', '<value>']);
  assert.equal(p.compilerArgumentsSha256, sha256(argv.join('\0')));
  assert.ok(!JSON.stringify(st).includes('hunter2') && !JSON.stringify(st).includes('/home/someone'));
});

test('V7.10 A PROGRAM-ID two files hold is an edge to each, and each says where the other is', (t) => {
  const { src } = estate(t);
  writeFileSync(join(src, 'OLDCALC.cbl'), ['       IDENTIFICATION DIVISION.', '       PROGRAM-ID. PAYCALC.', '       PROCEDURE DIVISION.', '           GOBACK.', ''].join('\n'));
  const bom = bomOf(src);
  const dependsOn = bom.dependencies.find((x) => x.ref === 'PAYMAIN.cbl').dependsOn;
  assert.ok(dependsOn.includes('PAYCALC.cbl') && dependsOn.includes('OLDCALC.cbl'), dependsOn.join(','));
  assert.equal(prop(comp(bom, 'PAYCALC.cbl'), 'cobolwork:program-id-also-in'), 'OLDCALC.cbl');
  assert.equal(prop(comp(bom, 'OLDCALC.cbl'), 'cobolwork:program-id-also-in'), 'PAYCALC.cbl');
});

test('V7.1 The SBOM is CycloneDX 1.6 with one file component per source', (t) => {
  const { src } = estate(t);
  const bom = bomOf(src);
  assert.equal(bom.bomFormat, 'CycloneDX');
  assert.equal(bom.specVersion, '1.6');
  assert.match(bom.serialNumber, /^urn:uuid:[0-9a-f]{8}-[0-9a-f]{4}-5[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
  for (const [ref, kind] of [['PAYMAIN.cbl', 'program'], ['PAYCALC.cbl', 'program'], ['copy/PAYREC.cpy', 'copybook'], ['jcl/PAYJOB.jcl', 'jcl']]) {
    const c = comp(bom, ref);
    assert.equal(c.type, 'file', ref);
    assert.equal(prop(c, 'cobolwork:kind'), kind, ref);
    assert.deepEqual(c.hashes, [{ alg: 'SHA-256', content: sha256(readFileSync(join(src, ref))) }], ref);
  }
  assert.equal(prop(comp(bom, 'PAYMAIN.cbl'), 'cobolwork:options'), 'TRUNC(OPT) ARITH(EXTEND)');
});

test('V7.2 A COPY is a dependency from the program to the copybook it resolved to', (t) => {
  const { src } = estate(t);
  const bom = bomOf(src);
  assert.ok(deps(bom, 'PAYMAIN.cbl').includes('copy/PAYREC.cpy'));
  assert.ok(deps(bom, 'PAYCALC.cbl').includes('copy/PAYREC.cpy'));
  assert.ok(deps(bom, 'PAYMAIN.cbl').includes('PAYCALC.cbl'), 'a static CALL is an edge');
  assert.deepEqual(deps(bom, 'jcl/PAYJOB.jcl'), ['PAYMAIN.cbl'], 'a job depends on the program its step runs');
});

test('V7.3 A dynamic CALL is a property, not a dependency', (t) => {
  const { src } = estate(t);
  const bom = bomOf(src);
  assert.equal(prop(comp(bom, 'PAYMAIN.cbl'), 'cobolwork:unresolved-call'), 'WS-PGM');
  assert.ok(!deps(bom, 'PAYMAIN.cbl').some((r) => /WS-PGM/.test(r)));
});

function runEstate(t) {
  const d = tmp(t);
  const src = join(d, 'estate');
  for (const dir of ['jcl', 'proc', 'bms']) mkdirSync(join(src, dir), { recursive: true });
  const program = (id, lines) => ['       IDENTIFICATION DIVISION.', `       PROGRAM-ID. ${id}.`, '       DATA DIVISION.', '       WORKING-STORAGE SECTION.',
    "       01 WS-NEXT PIC X(8) VALUE 'PAYCALC'.", '       PROCEDURE DIVISION.', ...lines, '           GOBACK.', ''].join('\n');
  writeFileSync(join(src, 'PAYMAIN.cbl'), program('PAYMAIN', []));
  writeFileSync(join(src, 'PAYCALC.cbl'), program('PAYCALC', []));
  writeFileSync(join(src, 'PAYMENU.cbl'), program('PAYMENU', [
    "           EXEC CICS XCTL PROGRAM('PAYMAIN') END-EXEC",
    '           EXEC CICS LINK PROGRAM(WS-NEXT) END-EXEC',
    "           EXEC CICS SEND MAP('PAYM1') MAPSET('PAYSET') END-EXEC",
    "           CALL 'EXTPGM'",
    "           CALL 'MQPUT1'",
  ]));
  writeFileSync(join(src, 'bms', 'PAYSET.bms'), 'PAYSET   DFHMSD TYPE=MAP,LANG=COBOL\nPAYM1    DFHMDI SIZE=(24,80)\n         DFHMSD TYPE=FINAL\n         END\n');
  writeFileSync(join(src, 'jcl', 'TSO.jcl'), '//TSO JOB 1\n//S1 EXEC PGM=IKJEFT01\n//SYSTSIN DD *\n  DSN SYSTEM(DB2A)\n  RUN PROGRAM(PAYMAIN) PLAN(PAYPLAN)\n/*\n');
  writeFileSync(join(src, 'jcl', 'IMS.jcl'), "//IMS JOB 1\n//S1 EXEC PGM=DFSRRC00,PARM='BMP,PAYCALC,PAYPSB'\n");
  writeFileSync(join(src, 'jcl', 'PROCJOB.jcl'), '//PROCJOB JOB 1\n//S1 EXEC PAYPROC\n//S2 EXEC NOSUCH\n');
  writeFileSync(join(src, 'proc', 'PAYPROC.prc'), '//PAYPROC PROC\n//S EXEC PGM=IDCAMS\n');
  return src;
}

test('V7.6 A job depends on the program a TSO batch step or an IMS region runs, and on the procedure it calls', (t) => {
  const bom = bomOf(runEstate(t));
  assert.deepEqual(deps(bom, 'jcl/TSO.jcl'), ['PAYMAIN.cbl', 'program:IKJEFT01']);
  assert.deepEqual(deps(bom, 'jcl/IMS.jcl'), ['PAYCALC.cbl', 'program:DFSRRC00']);
  assert.deepEqual(deps(bom, 'jcl/PROCJOB.jcl'), ['proc/PAYPROC.prc']);
  assert.equal(prop(comp(bom, 'jcl/PROCJOB.jcl'), 'cobolwork:unresolved-proc'), 'NOSUCH');
  assert.deepEqual(deps(bom, 'proc/PAYPROC.prc'), ['program:IDCAMS']);
});

test('V7.7 A program outside the estate is a component, marked system or external; a platform routine is not', (t) => {
  const bom = bomOf(runEstate(t));
  assert.equal(comp(bom, 'program:IDCAMS').type, 'application');
  assert.equal(prop(comp(bom, 'program:IDCAMS'), 'cobolwork:kind'), 'system-program');
  assert.equal(prop(comp(bom, 'program:EXTPGM'), 'cobolwork:kind'), 'external-program');
  assert.ok(deps(bom, 'PAYMENU.cbl').includes('program:EXTPGM'));
  assert.equal(comp(bom, 'program:MQPUT1'), undefined, 'MQPUT1 is the MQ platform');
  assert.ok(deps(bom, 'PAYMENU.cbl').includes('platform:MQ'));
});

test('V7.8 CICS XCTL and LINK by literal are edges, through a field a property; SEND MAP depends on its mapset', (t) => {
  const bom = bomOf(runEstate(t));
  const d = deps(bom, 'PAYMENU.cbl');
  assert.ok(d.includes('PAYMAIN.cbl'), 'XCTL PROGRAM literal');
  assert.ok(d.includes('bms/PAYSET.bms'), 'SEND MAP MAPSET');
  assert.ok(!d.includes('PAYCALC.cbl'), 'LINK through a field is not an edge');
  assert.equal(prop(comp(bom, 'PAYMENU.cbl'), 'cobolwork:unresolved-call'), 'WS-NEXT');
});

test('V7.9 The estate carries the commit it was read at, and no version outside a repository', (t) => {
  const src = runEstate(t);
  assert.equal(bomOf(src).metadata.component.version, undefined);
  const git = (args) => spawnSync('git', ['-C', src, ...args], { encoding: 'utf8' });
  git(['init', '-q']);
  for (const [k, v] of [['user.email', 't@example.com'], ['user.name', 't'], ['core.autocrlf', 'false']]) git(['config', k, v]);
  git(['add', '-A']);
  git(['commit', '-qm', 'estate']);
  const head = git(['rev-parse', 'HEAD']).stdout.trim();
  const c = bomOf(src).metadata.component;
  assert.equal(c.version, head);
  assert.deepEqual(c.properties, [{ name: 'cobolwork:dirty', value: 'false' }]);
});

test('V7.4 The same tree gives the same SBOM bytes', (t) => {
  const { src } = estate(t);
  const a = cli(['sbom', src], { SOURCE_DATE_EPOCH: '1790700000' }).stdout;
  const b = cli(['sbom', src], { SOURCE_DATE_EPOCH: '1790700000' }).stdout;
  assert.equal(a, b);
  assert.equal(JSON.parse(a).metadata.timestamp, new Date(1790700000 * 1000).toISOString());
  assert.equal(JSON.parse(cli(['sbom', src]).stdout).metadata.timestamp, undefined, 'no clock without SOURCE_DATE_EPOCH');
});

test('V7.5 A platform has no version', (t) => {
  const { src } = estate(t);
  const bom = bomOf(src);
  assert.deepEqual(comp(bom, 'platform:CICS'), { 'bom-ref': 'platform:CICS', type: 'platform', name: 'CICS' });
  assert.ok(deps(bom, 'PAYMAIN.cbl').includes('platform:CICS'));
  assert.ok(!deps(bom, 'PAYCALC.cbl').includes('platform:CICS'));
});

// V8 - Zowe and agent configuration

function zoweTree(t, files) {
  const d = tmp(t);
  for (const [name, value] of Object.entries(files)) {
    mkdirSync(dirname(join(d, name)), { recursive: true });
    writeFileSync(join(d, name), typeof value === 'string' ? value : JSON.stringify(value, null, 2));
  }
  return scanZowe(d);
}
const zosmf = (properties, secure) => ({ profiles: { lpar1: { profiles: { zosmf: { type: 'zosmf', properties: { host: 'lpar1.example.invalid', port: 443, ...properties }, secure } } } } });
const mcp = (server) => ({ mcpServers: { zowe: { command: 'npx', args: ['@zowe/mcp-server@0.9.0', '--stdio', '--native', '--system', 'OPER@lpar1.example.invalid'], ...server } } });
const rules = (r) => r.findings.map((f) => f.rule).sort();

test('V8.1 A team-config password outside secure is reported and not echoed', (t) => {
  const r = zoweTree(t, { 'zowe.config.json': zosmf({ user: 'OPER', password: 'TW9XQ2RP' }, ['user']) });
  assert.deepEqual(rules(r), ['zowe-config-secret-in-clear']);
  assert.match(r.findings[0].detail, /lpar1\.zosmf.*properties\.password/);
  assert.ok(!JSON.stringify(r).includes('TW9XQ2RP'));
});

test('V8.2 A password listed in secure is not reported', (t) => {
  assert.deepEqual(rules(zoweTree(t, { 'zowe.config.json': zosmf({ user: 'OPER', password: 'TW9XQ2RP' }, ['user', 'password']) })), []);
});

test('V8.3 rejectUnauthorized false is reported', (t) => {
  assert.deepEqual(rules(zoweTree(t, { 'zowe.config.user.json': `// comments and a trailing comma, as JSONC allows\n${JSON.stringify(zosmf({ rejectUnauthorized: false }, ['user', 'password'])).replace(/}$/, ',}')}` })), ['zowe-config-tls-verify-off']);
});

test('V8.4 A Zowe MCP password in an MCP client env block is reported', (t) => {
  const r = zoweTree(t, {
    '.mcp.json': mcp({ env: { ZOWE_MCP_PASSWORD_OPER_LPAR1_EXAMPLE_INVALID: 'R8KD3VNQ' } }),
    '.vscode/mcp.json': { servers: { zowe: { type: 'stdio', command: 'npx', args: ['@zowe/mcp-server@0.9.0'], env: { ZOWE_MCP_PASSWORD_OPER_LPAR1: '${input:zowePassword}' } } } },
  });
  assert.deepEqual(rules(r), ['zowe-mcp-password-in-config']);
  assert.equal(r.findings[0].path, '.mcp.json');
  assert.match(r.findings[0].detail, /server zowe sets ZOWE_MCP_PASSWORD_OPER_LPAR1_EXAMPLE_INVALID/);
  assert.ok(!JSON.stringify(r).includes('R8KD3VNQ'));
});

test('V8.5 A capability tier of full is high', (t) => {
  const r = zoweTree(t, { '.cursor/mcp.json': mcp({ args: ['@zowe/mcp-server@0.9.0', '--capability-tier', 'full'] }), '.vscode/settings.json': { 'zoweMCP.capabilityTier': 'update' } });
  assert.deepEqual(rules(r), ['zowe-mcp-tier-full', 'zowe-mcp-tier-writes']);
  assert.equal(ZOWE_RULES['zowe-mcp-tier-full'].sev, 'high');
});

test('V8.6 read-strict and read are not reported', (t) => {
  assert.deepEqual(rules(zoweTree(t, { '.mcp.json': mcp({ env: { ZOWE_MCP_CAPABILITY_TIER: 'read' } }), '.vscode/settings.json': { 'zoweMCP.capabilityTier': 'read-strict' } })), []);
});

test('V8.7 Data marking turned off is reported', (t) => {
  assert.deepEqual(rules(zoweTree(t, { '.mcp.json': mcp({ env: { ZOWE_MCP_DATA_MARKING: '0' } }) })), ['zowe-mcp-data-marking-off']);
});

test('V8.9 A comment after a trailing comma does not hide the file', (t) => {
  const text = `{ "mcpServers": { "zowe": ${JSON.stringify(mcp({ env: { ZOWE_MCP_DATA_MARKING: '0' } }).mcpServers.zowe)},\n  // reserved\n  /* and a block */\n} }`;
  assert.deepEqual(rules(zoweTree(t, { '.mcp.json': text })), ['zowe-mcp-data-marking-off']);
});

test('V8.10 The server is known by its ZOWE_MCP_ variables and by any registry runner', (t) => {
  const r = zoweTree(t, {
    '.mcp.json': { mcpServers: { local: { command: 'node', args: ['/opt/agents/server/index.js'], env: { ZOWE_MCP_CAPABILITY_TIER: 'full' } }, bun: { command: 'bunx', args: ['@zowe/mcp-server'] } } },
  });
  assert.deepEqual(rules(r), ['zowe-mcp-tier-full', 'zowe-mcp-unpinned']);
});

test('V8.11 native-config.json is read for passwords and TLS verification', (t) => {
  const r = zoweTree(t, { 'server/native-config.json': { systems: [{ host: 'lpar1.example.invalid', password: 'Q7WX2KPL', rejectUnauthorized: false }, { host: 'lpar2.example.invalid', password: '${env:PW}' }] } });
  assert.deepEqual(rules(r), ['zowe-config-secret-in-clear', 'zowe-config-tls-verify-off']);
  assert.ok(!JSON.stringify(r).includes('Q7WX2KPL'));
});

test('V10.5 A change that deletes a program fails requireEquivalence always', GIT, (t) => {
  const { repo } = changeRepo(t);
  writeFileSync(join(repo, 'GONE.cbl'), payProgram(null, 'GOBACK'));
  spawnSync('git', ['-C', repo, 'add', 'GONE.cbl']);
  spawnSync('git', ['-C', repo, 'commit', '-q', '-m', 'add a program']);
  spawnSync('git', ['-C', repo, 'rm', '-q', 'GONE.cbl']);
  spawnSync('git', ['-C', repo, 'commit', '-q', '-m', 'delete it']);
  const { doc } = buildChange(repo, []);
  assert.equal(doc.checks.equivalence, false);
  const gone = doc.equivalence.programs.find((p) => p.path === 'GONE.cbl');
  assert.equal(gone.deleted, true);
  assert.match(gone.because, /deletes this program/);
});

test('V10.6 A commit message holding a record separator still shows its trailers', GIT, (t) => {
  const d = tmp(t);
  const repo = join(d, 'repo');
  const git = gitRepo(repo);
  writeFileSync(join(repo, 'A.cbl'), 'x\n');
  git('add', '.');
  git('commit', '-q', '-m', 'base');
  writeFileSync(join(repo, 'A.cbl'), 'y\n');
  git('commit', '-q', '-am', 'fix a thing\n\n\x1eCo-authored-by: Claude <noreply@anthropic.com>');
  const r = machineAuthored(repo, 'HEAD~1', 'HEAD');
  assert.equal(r.known, true);
  assert.equal(r.commits.length, 1);
});

test('V10.7 Coverage whose unreached is not a list of names is inconclusive', GIT, (t) => {
  const { d, repo, base, head } = changeRepo(t);
  for (const [i, unreached] of ['', 0, {}, 'CALC'].entries()) {
    const f = statementFile(d, `odd${i}.json`, { base, head, coverage: { paragraphs: 1, reached: 1, unreached } });
    const { doc } = buildChange(repo, ['--equivalence', f]);
    assert.equal(doc.checks.equivalence, false, JSON.stringify(unreached));
    assert.match(doc.equivalence.programs[0].because, /measured no coverage/);
  }
});

test('V10.8 Every statement naming a program must pass', GIT, (t) => {
  const { d, repo, base, head } = changeRepo(t);
  const good = statementFile(d, 'good.json', { base, head });
  const bad = statementFile(d, 'bad.json', { base, head, verdict: 'diverged' });
  for (const order of [[good, bad], [bad, good]]) {
    const { doc } = buildChange(repo, order.flatMap((f) => ['--equivalence', f]));
    assert.equal(doc.checks.equivalence, false);
    assert.match(doc.equivalence.programs[0].because, /verdict is diverged/);
  }
});

// V11 - Execution coverage

function executionTree(t, report) {
  const d = tmp(t);
  const src = join(d, 'src');
  mkdirSync(src);
  writeFileSync(join(src, 'TWO.cbl'), ['       IDENTIFICATION DIVISION.', '       PROGRAM-ID. TWO.', '       PROCEDURE DIVISION.', '       MAIN-LINE.', '           PERFORM USED-PARA.', '           GOBACK.', '       USED-PARA.', '           DISPLAY 1.', '       UNUSED-PARA.', '           DISPLAY 2.', ''].join('\n'));
  const feed = join(d, 'coverage.json');
  writeFileSync(feed, typeof report === 'string' ? report : JSON.stringify(report));
  const findings = [{ rule: 'r', path: 'TWO.cbl', line: 8 }, { rule: 'r', path: 'TWO.cbl', line: 10 }, { rule: 'r', path: 'TWO.cbl', line: 2 }];
  const summary = applyEstateFacts(findings, [], src, { executionFeeds: [feed] });
  return { findings, summary };
}
const IRONWORK_REPORT = { called: [], programs: [{ program: 'TWO', paragraphs: 3, reached: 2, detail: [{ name: 'MAIN-LINE', line: 4, section: false, entered: 1 }, { name: 'USED-PARA', line: 7, section: false, entered: 1 }, { name: 'UNUSED-PARA', line: 9, section: false, entered: 0 }] }] };

test('V11.1 A finding in a paragraph the runs entered says so', (t) => {
  const { findings } = executionTree(t, IRONWORK_REPORT);
  assert.deepEqual(findings[0].executed, { paragraph: 'USED-PARA', entered: 1 });
  assert.equal(findings[2].executed, undefined);
});

test('V11.2 A finding in a paragraph no run entered says never entered', (t) => {
  const { findings, summary } = executionTree(t, IRONWORK_REPORT);
  assert.deepEqual(findings[1].executed, { paragraph: 'UNUSED-PARA', entered: 0 });
  assert.deepEqual(summary.byExecution, { entered: 1, 'never-entered': 1 });
});

test('V11.3 A report not written by ironwork is named, and no finding changes', (t) => {
  const { findings, summary } = executionTree(t, '{"programs":[{"program":"TWO"}]}');
  assert.ok(findings.every((f) => f.executed === undefined));
  assert.match(summary.executionFeedProblems[0], /coverage\.json: a program's paragraphs are not/);
});

// V9 - Control cards, shadowing and options

function jclRules(t, text) {
  const d = tmp(t);
  writeFileSync(join(d, 'JOB.jcl'), text);
  return scanJcl(d).findings;
}

test('V9.1 SYSTSIN from a cataloged data set is reported', (t) => {
  const f = jclRules(t, '//J1 JOB 1\n//S1 EXEC PGM=IKJEFT01\n//SYSTSPRT DD SYSOUT=*\n//SYSTSIN DD DSN=PROD.CNTL(RUNDSN),DISP=SHR\n').filter((x) => x.rule === 'control-cards-from-dataset');
  assert.equal(f.length, 1);
  assert.equal(f[0].line, 4);
  assert.match(f[0].detail, /step S1 runs IKJEFT01 with its SYSTSIN commands in PROD\.CNTL\(RUNDSN\)/);
});

test('V9.2 In-stream SYSTSIN is not control-cards-from-dataset', (t) => {
  const f = jclRules(t, '//J1 JOB 1\n//S1 EXEC PGM=IKJEFT01\n//SYSTSIN DD *\n DSN SYSTEM(DB2P)\n RUN PROGRAM(DSNTEP2) PLAN(DSNTEP2)\n END\n/*\n//SYSIN DD *\n SELECT 1 FROM SYSIBM.SYSDUMMY1;\n/*\n');
  assert.deepEqual(f.filter((x) => x.rule === 'control-cards-from-dataset'), []);
  const runs = f.filter((x) => x.rule === 'tso-batch-runs-program');
  assert.equal(runs.length, 1);
  assert.match(runs[0].detail, /RUN/);
  const sql = jclRules(t, '//J1 JOB 1\n//S1 EXEC PGM=IKJEFT01\n//SYSTSIN DD *\n RUN PROGRAM(DSNTIAD)\n/*\n//SYSIN DD DSN=PROD.SQL(GRANTS),DISP=SHR\n').filter((x) => x.rule === 'control-cards-from-dataset');
  assert.equal(sql.length, 1, 'SYSIN read by DSNTIAD under RUN PROGRAM is commands too');
});

test('V9.3 A DFSORT MODS statement naming an exit is reported', (t) => {
  const f = jclRules(t, '//J1 JOB 1\n//S1 EXEC PGM=SORT\n//SORTIN DD DSN=A.B,DISP=SHR\n//SORTOUT DD DSN=A.C,DISP=OLD\n//SYSIN DD *\n  SORT FIELDS=(1,10,CH,A)\n  MODS E15=(XIT15,4096,EXITLIB,C),E35=(XIT35,4096,EXITLIB)\n/*\n');
  assert.deepEqual(f.filter((x) => x.rule === 'sort-exit-named').map((x) => [x.line, x.detail.match(/E\d\d exit \w+/)[0]]), [[7, 'E15 exit XIT15'], [7, 'E35 exit XIT35']]);
  assert.deepEqual(jclRules(t, '//J1 JOB 1\n//S1 EXEC PGM=SORT\n//SYSIN DD *\n  SORT FIELDS=(1,10,CH,A)\n/*\n').filter((x) => x.rule === 'sort-exit-named'), []);
});

test('V9.4 A copybook in two copy directories is shadowed', (t) => {
  const d = tmp(t);
  const src = join(d, 'estate');
  const prog = (id) => ['       IDENTIFICATION DIVISION.', `       PROGRAM-ID. ${id}.`, '       DATA DIVISION.', '       WORKING-STORAGE SECTION.', '       COPY CUSTREC.', '       PROCEDURE DIVISION.', '           GOBACK.', ''].join('\n');
  for (const [dir, layout, id] of [['north', 'PIC X(10)', 'NPROG'], ['south', 'PIC X(20)', 'SPROG']]) {
    mkdirSync(join(src, dir), { recursive: true });
    writeFileSync(join(src, dir, 'CUSTREC.cpy'), `       01 CUST-REC ${layout}.\n`);
    writeFileSync(join(src, dir, `${id}.cbl`), prog(id));
  }
  const scan = JSON.parse(cli(['scan', src, '--only', 'copybook', '--quiet']).stdout);
  assert.equal(scan.summary.byRule['copybook-shadowed'], 1);
  const bom = bomOf(src);
  assert.ok(deps(bom, 'north/NPROG.cbl').includes('north/CUSTREC.cpy'));
  assert.ok(deps(bom, 'south/SPROG.cbl').includes('south/CUSTREC.cpy'));
});

function gitWithProgram(t, base, head) {
  const d = tmp(t);
  const repo = join(d, 'repo');
  const git = gitRepo(repo);
  writeFileSync(join(repo, 'PAY.cbl'), base);
  git('add', 'PAY.cbl');
  git('commit', '-q', '-m', 'base');
  writeFileSync(join(repo, 'PAY.cbl'), head);
  git('commit', '-q', '-am', 'head');
  return repo;
}
const payProgram = (card, statement = 'GOBACK') => [...(card ? [`       ${card}`] : []), '       IDENTIFICATION DIVISION.', '       PROGRAM-ID. PAY.', '       DATA DIVISION.', '       WORKING-STORAGE SECTION.', '       01 WS-AMT PIC S9(4) COMP.', '       PROCEDURE DIVISION.', `           ${statement}.`, ''].join('\n');

test('V9.5 An option card changing TRUNC between base and head is reported', GIT, (t) => {
  const repo = gitWithProgram(t, payProgram('CBL TRUNC(STD),ARITH(C)'), payProgram('CBL TRUNC(OPT),AR(COMPAT)'));
  const doc = JSON.parse(cli(['build', repo, '--base', 'HEAD~1', '--head', 'HEAD', '--quiet']).stdout);
  assert.deepEqual(doc.optionsChanged, [{ path: 'PAY.cbl', option: 'TRUNC', base: 'TRUNC(STD)', head: 'TRUNC(OPT)', line: 1 }], 'ARITH(C) and AR(COMPAT) are one setting');
  assert.ok(doc.reasons.some((r) => /changes TRUNC from TRUNC\(STD\) to TRUNC\(OPT\)/.test(r)));
});

test('V9.6 A change that leaves the options alone reports nothing', GIT, (t) => {
  const repo = gitWithProgram(t, payProgram('PROCESS NUMPROC(PFD)'), payProgram('PROCESS NUMPROC(PFD)', 'MOVE 1 TO WS-AMT GOBACK'));
  const doc = JSON.parse(cli(['build', repo, '--base', 'HEAD~1', '--head', 'HEAD', '--quiet']).stdout);
  assert.deepEqual(doc.optionsChanged, []);
});

// V10 - Change assurance in the build

function changeRepo(t) {
  const d = tmp(t);
  const repo = join(d, 'repo');
  const git = gitRepo(repo);
  writeFileSync(join(repo, 'cobolwork.policy.json'), JSON.stringify({ policyVersion: 1, requireEquivalence: 'always' }));
  writeFileSync(join(repo, 'PAY.cbl'), payProgram(null, 'COMPUTE WS-AMT ROUNDED = WS-AMT * 1 GOBACK'));
  git('add', '.');
  git('commit', '-q', '-m', 'base');
  const base = sha256(readFileSync(join(repo, 'PAY.cbl')));
  writeFileSync(join(repo, 'PAY.cbl'), payProgram(null, 'COMPUTE WS-AMT = WS-AMT * 1 GOBACK'));
  git('commit', '-q', '-am', 'head');
  const head = sha256(readFileSync(join(repo, 'PAY.cbl')));
  return { d, repo, base, head };
}
function statementFile(d, name, { base, head, verdict = 'equivalent', coverage = { paragraphs: 1, reached: 1, unreached: [] }, inconclusive = [] }) {
  const st = {
    _type: 'https://in-toto.io/Statement/v1',
    subject: [{ name: 'base:PAY.cbl', digest: { sha256: base } }, { name: 'head:PAY.cbl', digest: { sha256: head } }],
    predicateType: 'https://github.com/Portll/ironwork/blob/main/docs/evidence.md#equivalence-v1',
    predicate: { verdict, coverage, inconclusive, results: [], inputs: [], limit: 'test' },
  };
  const path = join(d, name);
  writeFileSync(path, JSON.stringify(st));
  return path;
}
const buildChange = (repo, extra) => {
  const r = cli(['build', repo, '--base', 'HEAD~1', '--head', 'HEAD', '--quiet', ...extra]);
  return { status: r.status, doc: JSON.parse(r.stdout || '{}'), stderr: r.stderr };
};

test('V10.1 An equivalence statement for other sources is refused', GIT, (t) => {
  const { d, repo, base } = changeRepo(t);
  const other = statementFile(d, 'other.json', { base, head: 'f'.repeat(64) });
  const { doc } = buildChange(repo, ['--equivalence', other]);
  assert.equal(doc.checks.equivalence, false);
  assert.equal(doc.verdict, 'fail');
  assert.ok(doc.reasons.some((r) => /match no program this change edits/.test(r)), doc.reasons.join('\n'));
});

test('V10.2 An inconclusive statement does not satisfy requireEquivalence always', GIT, (t) => {
  const { d, repo, base, head } = changeRepo(t);
  const unmeasured = statementFile(d, 'unmeasured.json', { base, head, coverage: null });
  let { doc } = buildChange(repo, ['--equivalence', unmeasured]);
  assert.equal(doc.checks.equivalence, false);
  assert.match(doc.equivalence.programs[0].because, /measured no coverage/);
  const unreached = statementFile(d, 'unreached.json', { base, head, coverage: { paragraphs: 3, reached: 2, unreached: ['CALC-INTEREST'] } });
  ({ doc } = buildChange(repo, ['--equivalence', unreached]));
  assert.equal(doc.verdict, 'fail');
  assert.ok(doc.reasons.some((r) => /never reached CALC-INTEREST/.test(r)), doc.reasons.join('\n'));
  ({ doc } = buildChange(repo, []));
  assert.equal(doc.checks.equivalence, false, 'no statement at all fails a requirement of always');
});

test('V10.3 An equivalent, signed statement satisfies requireEquivalence always', { ...SSH, ...GIT }, (t) => {
  const { d, repo, base, head } = changeRepo(t);
  const key = sshKey(d);
  writeFileSync(join(d, 'allowed'), `assurance namespaces="cobolwork-evidence" ${key.line}\n`);
  const plain = statementFile(d, 'plain.json', { base, head });
  const signed = join(d, 'signed.json');
  const r = cli(['evidence', 'sign', plain, '--ssh-key', key.path, '--out', signed]);
  assert.equal(r.status, 0, r.stderr);
  const { doc } = buildChange(repo, ['--equivalence', signed, '--allowed-signers', join(d, 'allowed')]);
  assert.equal(doc.checks.equivalence, true, doc.reasons.join('\n'));
  assert.deepEqual(doc.equivalence.programs[0].signer, ['assurance']);
  const unsigned = buildChange(repo, ['--equivalence', plain, '--allowed-signers', join(d, 'allowed')]).doc;
  assert.equal(unsigned.checks.equivalence, false, 'an unsigned statement does not satisfy a build that names signers');
});

test('V10.9 Without allowed signers a required statement does not pass', GIT, (t) => {
  const { d, repo, base, head } = changeRepo(t);
  const { doc } = buildChange(repo, ['--equivalence', statementFile(d, 'plain.json', { base, head })]);
  assert.equal(doc.checks.equivalence, false);
  assert.match(doc.equivalence.programs[0].because, /no --allowed-signers were given/);
});

test('V10.10 An allowed-signers file inside the repository is refused', GIT, (t) => {
  const { d, repo, base, head } = changeRepo(t);
  writeFileSync(join(repo, 'allowed'), 'anyone namespaces="cobolwork-evidence" ssh-ed25519 AAAA\n');
  const r = cli(['build', repo, '--base', 'HEAD~1', '--head', 'HEAD', '--quiet', '--equivalence', statementFile(d, 'plain.json', { base, head }), '--allowed-signers', join(repo, 'allowed')]);
  assert.equal(r.status, 2, r.stderr);
  assert.match(r.stderr, /inside the repository/);
});

test('V10.11 A statement whose coverage leaves out an edited paragraph does not pass', GIT, (t) => {
  const d = tmp(t);
  const repo = join(d, 'repo');
  const git = gitRepo(repo);
  const program = (rate) => ['       IDENTIFICATION DIVISION.', '       PROGRAM-ID. PAY.', '       DATA DIVISION.', '       WORKING-STORAGE SECTION.', '       01 WS-AMT PIC S9(4) COMP.', '       PROCEDURE DIVISION.', '       CALC.', `           COMPUTE WS-AMT = WS-AMT * ${rate}.`, '       REPORT-IT.', '           DISPLAY WS-AMT.', '           GOBACK.', ''].join('\n');
  writeFileSync(join(repo, 'PAY.cbl'), program(2));
  git('add', '.');
  git('commit', '-q', '-m', 'base');
  const base = sha256(readFileSync(join(repo, 'PAY.cbl')));
  writeFileSync(join(repo, 'PAY.cbl'), `      * the rate moves to 3\n${program(3)}`);
  git('commit', '-q', '-am', 'head');
  const head = sha256(readFileSync(join(repo, 'PAY.cbl')));
  const judged = (changed) => buildChange(repo, ['--equivalence', statementFile(d, `${changed.join('-')}.json`, { base, head, coverage: { paragraphs: 2, reached: 2, scope: 'changed', changed, unreached: [] } })]).doc.equivalence.programs[0];
  const narrow = judged(['REPORT-IT']);
  assert.equal(narrow.ok, false);
  assert.match(narrow.because, /does not list CALC as changed/);
  assert.equal(judged(['CALC']).ok, true, 'a comment line and the move it causes change no other paragraph');
});

test('V10.4 A change to a copybook alone needs a statement for each program that copies it', GIT, (t) => {
  const d = tmp(t);
  const repo = join(d, 'repo');
  const git = gitRepo(repo);
  writeFileSync(join(repo, 'cobolwork.policy.json'), JSON.stringify({ policyVersion: 1, requireEquivalence: 'always' }));
  writeFileSync(join(repo, 'RATES.cpy'), '       01 WS-RATE PIC 9V999 VALUE 1.035.\n');
  writeFileSync(join(repo, 'PAY.cbl'), ['       IDENTIFICATION DIVISION.', '       PROGRAM-ID. PAY.', '       DATA DIVISION.', '       WORKING-STORAGE SECTION.', '       COPY RATES.', '       PROCEDURE DIVISION.', '           GOBACK.', ''].join('\n'));
  git('add', '.');
  git('commit', '-q', '-m', 'base');
  writeFileSync(join(repo, 'RATES.cpy'), '       01 WS-RATE PIC 9V999 VALUE 1.045.\n');
  git('commit', '-q', '-am', 'the rate changes and no program does');
  const { doc } = buildChange(repo, []);
  assert.equal(doc.checks.equivalence, false);
  assert.deepEqual(doc.equivalence.programs.map((p) => [p.path, p.via]), [['PAY.cbl', ['RATES.cpy']]]);
  assert.match(doc.equivalence.programs[0].because, /copybook RATES\.cpy the change edits/);
});

test('V8.8 An unpinned npx launch is reported', (t) => {
  assert.deepEqual(rules(zoweTree(t, { 'claude_desktop_config.json': { mcpServers: { zowe: { command: 'npx', args: ['@zowe/mcp-server'] } } } })), ['zowe-mcp-unpinned']);
  assert.deepEqual(rules(zoweTree(t, { 'claude_desktop_config.json': { mcpServers: { zowe: { command: 'npx', args: ['@zowe/mcp-server@0.9.0'] } } } })), []);
});

// V6 - V10: built in later steps of spec §16.

const PENDING = {
};
const specScenarios = [...SPEC.matchAll(/^#### (V\d+\.\d+) (.+)$/gm)].map((m) => ({ id: m[1], title: m[2].trim() }));
const writtenHere = new Set([...SELF.matchAll(/^test\(['"](V\d+\.\d+) /gm)].map((m) => m[1]));
for (const s of specScenarios) {
  const group = s.id.split('.')[0];
  if (!writtenHere.has(s.id) && PENDING[group]) test(`${s.id} ${s.title}`, { todo: PENDING[group] }, () => {});
}

test('V0.1 The spec and the suite name the same scenarios', () => {
  const ids = specScenarios.map((s) => s.id);
  assert.ok(ids.length >= 50, 'the spec holds scenarios');
  assert.equal(new Set(ids).size, ids.length, 'no scenario id is used twice');
  const covered = new Set([...writtenHere, ...specScenarios.filter((s) => PENDING[s.id.split('.')[0]] && !writtenHere.has(s.id)).map((s) => s.id)]);
  assert.deepEqual(ids.filter((id) => !covered.has(id)), [], 'every scenario has a test or a registered todo');
  assert.deepEqual([...writtenHere].filter((id) => id !== 'V0.1' && !ids.includes(id)), [], 'every test has a scenario');
  for (const id of writtenHere) {
    if (id === 'V0.1') continue;
    const title = specScenarios.find((s) => s.id === id).title;
    assert.ok(SELF.includes(`test('${id} ${title}'`) || SELF.includes(`test("${id} ${title}"`), `${id} is titled as the spec writes it`);
  }
});
