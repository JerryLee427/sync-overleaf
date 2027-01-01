// The browser and the desktop extension use the same Web Crypto implementation
// of the wire protocol. Only the extension endpoints hold these keys.
const algorithm = { name: 'ECDH', namedCurve: 'P-256' } as const;
const encoder = new TextEncoder();
const decoder = new TextDecoder('utf-8', { fatal: true });

export function base64(bytes: Uint8Array) {
  let text = '';
  for (let offset = 0; offset < bytes.length; offset += 32768)
    text += String.fromCharCode(...bytes.subarray(offset, offset + 32768));
  return btoa(text);
}

export function fromBase64(text: unknown, size: number) {
  if (typeof text !== 'string' || text.length !== Math.ceil(size / 3) * 4) throw Error('无效的连接数据。');
  const bytes = Uint8Array.from(atob(text), (char) => char.charCodeAt(0));
  if (bytes.length !== size || base64(bytes) !== text) throw Error('无效的连接数据。');
  return bytes;
}

export function credential() {
  return base64(crypto.getRandomValues(new Uint8Array(32)));
}

export function validCredential(value: unknown): value is string {
  try { fromBase64(value, 32); return true; } catch { return false; }
}

export async function exchangeKey() {
  const pair = await crypto.subtle.generateKey(algorithm, false, ['deriveBits']);
  const publicKey = base64(new Uint8Array(await crypto.subtle.exportKey('raw', pair.publicKey)));
  return { publicKey, privateKey: pair.privateKey, nonce: credential() };
}

export async function commitment(publicKey: string, nonce: string) {
  return base64(new Uint8Array(await crypto.subtle.digest('SHA-256', encoder.encode(
    JSON.stringify(['overleaf-sync-v7/server-key', publicKey, nonce]),
  ))));
}

type Role = 'code' | 'chrome';

export async function secureChannel(
  role: Role, key: CryptoKey, remoteKey: string, context: readonly unknown[], secret?: string,
) {
  const peer = await crypto.subtle.importKey('raw', fromBase64(remoteKey, 65), algorithm, false, []);
  const shared = await crypto.subtle.deriveBits({ name: 'ECDH', public: peer }, key, 256);
  const root = await crypto.subtle.importKey('raw', shared, 'HKDF', false, ['deriveKey', 'deriveBits']);
  const params = (purpose: string) => ({
    name: 'HKDF',
    hash: 'SHA-256',
    salt: secret === undefined ? new Uint8Array(32) : fromBase64(secret, 32),
    info: encoder.encode(JSON.stringify(['overleaf-sync-v7', purpose, ...context])),
  });
  const derive = (sender: Role, usage: KeyUsage) =>
    crypto.subtle.deriveKey(params(sender), root, { name: 'AES-GCM', length: 256 }, false, [usage]);
  const [outbound, inbound] = await Promise.all([
    derive(role, 'encrypt'),
    derive(role === 'code' ? 'chrome' : 'code', 'decrypt'),
  ]);
  let sent = 0, received = 0;
  let sending = Promise.resolve();
  function iv(sequence: number) {
    const nonce = new Uint8Array(12);
    new DataView(nonce.buffer).setBigUint64(4, BigInt(sequence));
    return nonce;
  }
  return {
    async comparison(choice: { site: string; projectId: string; scope: string }) {
      const fingerprint = await crypto.subtle.deriveBits(params(
        JSON.stringify(['comparison', choice.site, choice.projectId, choice.scope]),
      ), root, 40);
      const groups = Array.from(new Uint8Array(fingerprint), (byte) => byte.toString(16).padStart(2, '0')).join('');
      return groups.slice(0, 5).toUpperCase() + ' ' + groups.slice(5).toUpperCase();
    },
    send(value: unknown, output: (wire: string) => void, maximum: number) {
      const data = encoder.encode(JSON.stringify(value));
      if (data.length > maximum) return Promise.reject(Error('消息超过限制。'));
      const next = sending.then(async () => {
        if (sent > 0xffffffff) throw Error('连接消息达到上限。');
        const encrypted = await crypto.subtle.encrypt({ name: 'AES-GCM', iv: iv(sent++) }, outbound, data);
        output(base64(new Uint8Array(encrypted)));
      });
      sending = next;
      // An earlier send must complete before the next nonce can be used.
      void next.catch(() => {});
      return next;
    },
    async receive(wire: string, maximum: number): Promise<unknown> {
      if (wire.length > Math.ceil((maximum + 16) / 3) * 4 || received > 0xffffffff)
        throw Error('消息超过限制。');
      const encrypted = Uint8Array.from(atob(wire), (char) => char.charCodeAt(0));
      if (encrypted.length < 16 || encrypted.length > maximum + 16)
        throw Error('消息超过限制。');
      const clear = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: iv(received) }, inbound, encrypted);
      received++;
      return JSON.parse(decoder.decode(clear));
    },
  };
}

export type SecureChannel = Awaited<ReturnType<typeof secureChannel>>;

// Keep decryptions ordered, including when a successor arrives while Web
// Crypto is waiting for the previous frame. Cap the queue before allocating.
export function orderedFrames(read: (data: string) => Promise<void>, fail: () => void) {
  let receiving = Promise.resolve(), queued = 0, stopped = false;
  return (data: string) => {
    if (stopped) return;
    if (queued >= 4) {
      stopped = true;
      fail();
      return;
    }
    queued++;
    receiving = receiving.then(async () => {
      try {
        if (!stopped) await read(data);
      } catch {
        stopped = true;
        fail();
      } finally {
        queued--;
      }
    });
  };
}
