import {
  createCipheriv,
  createDecipheriv,
  createHash,
  createHmac,
  hkdfSync,
} from 'node:crypto';

const LAN_AEAD_AAD = Buffer.from('coopanion-lan-v2', 'utf8');

export type LanQosPriority = 0 | 1 | 2;

export interface LanSessionKeyMaterial {
  keyId: string;
  sessionKeyBase64: string;
  expiresAt: number;
}

export interface CipherDirectionState {
  key: Buffer;
  ivSalt: Buffer;
  seq: bigint;
}

export function decodeSessionMasterKey(sessionKeyBase64?: string): Buffer | null {
  if (!sessionKeyBase64) return null;
  try {
    const raw = Buffer.from(sessionKeyBase64, 'base64');
    return raw.byteLength === 32 ? raw : null;
  } catch {
    return null;
  }
}

export function computeAuthMac(
  masterKey: Buffer,
  sessionId: string,
  fromDeviceId: string,
  keyId: string,
  nonce: string,
  ts: number,
): string {
  return createHmac('sha256', masterKey)
    .update(`${sessionId}|${fromDeviceId}|${keyId}|${nonce}|${ts}`, 'utf8')
    .digest('hex');
}

export function computeServerAuthMac(
  masterKey: Buffer,
  sessionId: string,
  clientNonce: string,
  serverNonce: string,
): string {
  return createHmac('sha256', masterKey)
    .update(`auth_ok|${sessionId}|${clientNonce}|${serverNonce}`, 'utf8')
    .digest('hex');
}

export function deriveSessionCiphers(
  masterKey: Buffer,
  clientNonce: string,
  serverNonce: string,
  role: 'client' | 'server',
): { tx: CipherDirectionState; rx: CipherDirectionState } {
  const salt = createHash('sha256').update(`${clientNonce}|${serverNonce}`, 'utf8').digest();
  const c2s = Buffer.from(hkdfSync('sha256', masterKey, salt, Buffer.from('coopanion-lan-c2s', 'utf8'), 36));
  const s2c = Buffer.from(hkdfSync('sha256', masterKey, salt, Buffer.from('coopanion-lan-s2c', 'utf8'), 36));
  const c2sState: CipherDirectionState = { key: c2s.subarray(0, 32), ivSalt: c2s.subarray(32, 36), seq: 0n };
  const s2cState: CipherDirectionState = { key: s2c.subarray(0, 32), ivSalt: s2c.subarray(32, 36), seq: 0n };
  return role === 'client' ? { tx: c2sState, rx: s2cState } : { tx: s2cState, rx: c2sState };
}

/** 单帧打包：`[4B uint32BE headerLen][UTF-8 JSON header][raw binary]`。 */
export function encodeSingleFrame(header: Record<string, unknown>, payload?: Uint8Array): Buffer {
  const headerBuf = Buffer.from(JSON.stringify(header), 'utf8');
  const bodyLen = payload ? payload.byteLength : 0;
  const out = Buffer.allocUnsafe(4 + headerBuf.byteLength + bodyLen);
  out.writeUInt32BE(headerBuf.byteLength, 0);
  headerBuf.copy(out, 4);
  if (payload && bodyLen > 0) {
    Buffer.from(payload.buffer, payload.byteOffset, payload.byteLength).copy(out, 4 + headerBuf.byteLength);
  }
  return out;
}

/** 单帧解包：`[4B uint32BE headerLen][UTF-8 JSON header][raw binary]`。 */
export function decodeSingleFrame(buf: Buffer): { header: Record<string, unknown>; payload: Uint8Array } | null {
  if (buf.byteLength < 4) return null;
  const headerLen = buf.readUInt32BE(0);
  if (headerLen <= 0 || 4 + headerLen > buf.byteLength) return null;
  try {
    const header = JSON.parse(buf.subarray(4, 4 + headerLen).toString('utf8')) as Record<string, unknown>;
    if (!header || typeof header !== 'object') return null;
    const body = buf.subarray(4 + headerLen);
    return { header, payload: new Uint8Array(body.buffer, body.byteOffset, body.byteLength) };
  } catch {
    return null;
  }
}

export function encryptLanFrame(cipherState: CipherDirectionState, plaintext: Buffer): Buffer {
  cipherState.seq += 1n;
  const seq = cipherState.seq;
  const iv = Buffer.allocUnsafe(12);
  cipherState.ivSalt.copy(iv, 0);
  iv.writeBigUInt64BE(seq, 4);
  const cipher = createCipheriv('aes-256-gcm', cipherState.key, iv);
  cipher.setAAD(LAN_AEAD_AAD);
  const ct = Buffer.concat([cipher.update(plaintext), cipher.final()]);
  const tag = cipher.getAuthTag();
  const out = Buffer.allocUnsafe(8 + 16 + ct.byteLength);
  out.writeBigUInt64BE(seq, 0);
  tag.copy(out, 8);
  ct.copy(out, 24);
  return out;
}

export function decryptLanFrame(
  rxCipher: CipherDirectionState,
  lastRecvSeq: bigint,
  frame: Buffer,
): { seq: bigint; plaintext: Buffer } | null {
  if (frame.byteLength < 24) return null;
  const seq = frame.readBigUInt64BE(0);
  if (seq <= lastRecvSeq) return null; // 严格单调递增防重放
  const tag = frame.subarray(8, 24);
  const ct = frame.subarray(24);
  const iv = Buffer.allocUnsafe(12);
  rxCipher.ivSalt.copy(iv, 0);
  iv.writeBigUInt64BE(seq, 4);
  try {
    const decipher = createDecipheriv('aes-256-gcm', rxCipher.key, iv);
    decipher.setAAD(LAN_AEAD_AAD);
    decipher.setAuthTag(tag);
    const plaintext = Buffer.concat([decipher.update(ct), decipher.final()]);
    return { seq, plaintext };
  } catch {
    return null;
  }
}
