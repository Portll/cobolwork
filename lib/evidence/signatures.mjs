// SPDX-License-Identifier: AGPL-3.0-or-later
// DSSE signature entries by algorithm: `sshsig` (an SSHSIG blob, sshsig.mjs) and `ml-dsa-65`
// (FIPS 204 through node:crypto, the namespace as its context string). The entry names its
// algorithm; which algorithms a verdict requires is the verifier's policy. docs/spec/evidence.md §7, §9.
import { createPrivateKey, createPublicKey, generateKeyPairSync, sign as cryptoSign, verify as cryptoVerify } from 'node:crypto';
import { readFileSync, statSync, writeFileSync } from 'node:fs';
import { EvidenceRefusal } from './store.mjs';
import { fingerprint, verifySshsig } from './sshsig.mjs';

export const PQ_ALG = 'ml-dsa-65';
export const SSHSIG_ALG = 'sshsig';

const spkiOf = (key) => (key.type === 'public' ? key : createPublicKey(key)).export({ format: 'der', type: 'spki' });

// A private key file cobolwork reads itself, so it holds the line ssh-keygen holds: no other reader.
function readPqKey(file) {
  if (process.platform !== 'win32' && (statSync(file).mode & 0o077)) throw new EvidenceRefusal(`${file} is readable by others; an ML-DSA-65 signing key is kept 0600`);
  let key;
  try { key = createPrivateKey(readFileSync(file, 'utf8')); } catch (e) { throw new EvidenceRefusal(`${file} is not a PKCS#8 private key (${e.message})`); }
  if (key.asymmetricKeyType !== PQ_ALG) throw new EvidenceRefusal(`${file} is an ${key.asymmetricKeyType} key, not ${PQ_ALG}`);
  return key;
}

export function signPq(bytes, { file, namespace, expectKeyid = null }) {
  const key = readPqKey(file);
  const spki = spkiOf(key);
  const keyid = fingerprint(spki);
  if (expectKeyid && keyid !== expectKeyid) throw new EvidenceRefusal(`the ${PQ_ALG} key is ${keyid}, not the expected ${expectKeyid}`);
  const sig = cryptoSign(null, bytes, { key, context: Buffer.from(namespace) });
  if (!cryptoVerify(null, bytes, { key: createPublicKey(key), context: Buffer.from(namespace) }, sig)) throw new EvidenceRefusal(`the ${PQ_ALG} signature does not verify over what was signed`);
  return { alg: PQ_ALG, keyid, sig: sig.toString('base64') };
}

// A new key: PKCS#8 PEM at `out` (0600, never overwritten) and its allowed_signers key fields at `out.pub`.
export function keygenPq(out) {
  const { privateKey, publicKey } = generateKeyPairSync(PQ_ALG);
  try {
    writeFileSync(out, privateKey.export({ format: 'pem', type: 'pkcs8' }), { flag: 'wx', mode: 0o600 });
  } catch (e) {
    throw new EvidenceRefusal(e.code === 'EEXIST' ? `${out} exists; a signing key is never overwritten` : `${out}: ${e.message}`);
  }
  const spki = spkiOf(publicKey);
  const pub = `${PQ_ALG} ${spki.toString('base64')}`;
  writeFileSync(`${out}.pub`, `${pub}\n`, { flag: 'wx', mode: 0o644 });
  return { key: out, pub: `${out}.pub`, keyid: fingerprint(spki), allowedSignersFields: pub };
}

function verifyPq(entry, { message, namespace, allowed }) {
  const base = { alg: PQ_ALG, keyType: PQ_ALG, keyid: typeof entry.keyid === 'string' ? entry.keyid : null };
  const matches = (allowed || []).filter((a) => a.keyType === PQ_ALG && !a.certAuthority && (!a.namespaces || a.namespaces.includes(namespace)) && fingerprint(a.keyBlob) === base.keyid);
  if (!matches.length) return { ...base, valid: false, reason: 'the signing key is not in allowed signers for this namespace' };
  const principals = matches.flatMap((m) => m.principals);
  let key;
  try { key = createPublicKey({ key: matches[0].keyBlob, format: 'der', type: 'spki' }); } catch (e) { return { ...base, principals, valid: null, reason: `the allowed ${PQ_ALG} key does not load (${e.message})` }; }
  if (key.asymmetricKeyType !== PQ_ALG) return { ...base, principals, valid: false, reason: `the allowed signers line says ${PQ_ALG} and holds ${key.asymmetricKeyType}` };
  const ok = cryptoVerify(null, message, { key, context: Buffer.from(namespace) }, Buffer.from(String(entry.sig), 'base64'));
  return { ...base, principals, valid: ok, reason: ok ? null : 'the signature does not match the signed bytes' };
}

// One envelope signature: { alg, keyid, valid: true|false|null, reason, principals?, keyType? }.
// `requireAlg` is set for records whose version promises every entry names its algorithm.
export function verifyEntry(entry, { message, namespace, allowed, requireAlg = false }) {
  const alg = entry && entry.alg;
  if (alg === undefined && requireAlg) return { alg: null, keyid: entry.keyid || null, valid: false, reason: 'the signature names no algorithm, which this record version requires' };
  if (!allowed) return { alg: alg || SSHSIG_ALG, keyid: entry.keyid || null, valid: null, reason: 'no allowed signers were given' };
  if (alg === undefined || alg === SSHSIG_ALG) {
    let blob;
    try { blob = Buffer.from(String(entry.sig), 'base64'); } catch { return { alg: SSHSIG_ALG, keyid: entry.keyid || null, valid: false, reason: 'the signature is not base64' }; }
    return { alg: SSHSIG_ALG, ...verifySshsig({ blob, message, namespace, allowed }) };
  }
  if (alg === PQ_ALG) return verifyPq(entry, { message, namespace, allowed });
  return { alg: String(alg), keyid: entry.keyid || null, valid: null, reason: `${String(alg).slice(0, 40)} signatures are not verified here` };
}

// The verdict over every signature of one envelope. A signature that fails is never outweighed by
// one that passes; `requirePq` also asks for a valid ML-DSA-65 signature. Unchecked ones (null)
// neither pass nor fail.
export function judgeSignatures(results, { requirePq = false } = {}) {
  const pq = results.some((r) => r.alg === PQ_ALG && r.valid === true);
  const failed = results.find((r) => r.valid === false);
  if (failed) return { ok: false, pq, reason: `a signature does not verify: ${failed.reason}` };
  if (requirePq && !pq) {
    return results.some((r) => r.valid === true)
      ? { ok: false, pq, reason: `no valid ${PQ_ALG} signature, and --require-pq asks for one` }
      : { ok: null, pq, reason: `no valid ${PQ_ALG} signature` };
  }
  if (results.some((r) => r.valid === true)) return { ok: true, pq, legacy: !pq };
  return { ok: null, pq, reason: results.length ? results.map((r) => r.reason).filter(Boolean)[0] || 'no signature verified' : 'unsigned' };
}
