// Polyfills mínimos para AudioWorkletGlobalScope (TextDecoder/TextEncoder e crypto.getRandomValues),
// necessários antes da inicialização do glue wasm-bindgen de DeepFilterNet3.
if (typeof globalThis.TextDecoder === 'undefined') {
  globalThis.TextDecoder = class {
    decode(bytes) {
      if (!bytes) return '';
      const u8 = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes.buffer || bytes);
      let out = '';
      for (let i = 0; i < u8.length;) {
        const c = u8[i++];
        if (c < 0x80) out += String.fromCharCode(c);
        else if (c < 0xe0) out += String.fromCharCode(((c & 0x1f) << 6) | (u8[i++] & 0x3f));
        else if (c < 0xf0) out += String.fromCharCode(((c & 0x0f) << 12) | ((u8[i++] & 0x3f) << 6) | (u8[i++] & 0x3f));
        else {
          const cp = (((c & 0x07) << 18) | ((u8[i++] & 0x3f) << 12) | ((u8[i++] & 0x3f) << 6) | (u8[i++] & 0x3f)) - 0x10000;
          out += String.fromCharCode(0xd800 + (cp >> 10), 0xdc00 + (cp & 0x3ff));
        }
      }
      return out;
    }
  };
}

if (typeof globalThis.TextEncoder === 'undefined') {
  globalThis.TextEncoder = class {
    encode(str) {
      const out = [];
      for (let i = 0; i < str.length; i++) {
        let c = str.charCodeAt(i);
        if (c < 0x80) out.push(c);
        else if (c < 0x800) out.push(0xc0 | (c >> 6), 0x80 | (c & 0x3f));
        else if (c >= 0xd800 && c < 0xdc00) {
          const c2 = str.charCodeAt(++i);
          c = 0x10000 + ((c & 0x3ff) << 10) + (c2 & 0x3ff);
          out.push(0xf0 | (c >> 18), 0x80 | ((c >> 12) & 0x3f), 0x80 | ((c >> 6) & 0x3f), 0x80 | (c & 0x3f));
        } else {
          out.push(0xe0 | (c >> 12), 0x80 | ((c >> 6) & 0x3f), 0x80 | (c & 0x3f));
        }
      }
      return new Uint8Array(out);
    }
    encodeInto(str, dst) {
      const enc = this.encode(str);
      dst.set(enc);
      return { read: str.length, written: enc.length };
    }
  };
}

if (!globalThis.crypto || typeof globalThis.crypto.getRandomValues !== 'function') {
  const existing = globalThis.crypto || {};
  let seed = (Date.now() ^ 0x9e3779b9) >>> 0;
  const fallback = {
    getRandomValues(array) {
      for (let i = 0; i < array.length; i++) {
        seed = (seed * 1664525 + 1013904223) >>> 0;
        array[i] = seed & 0xff;
      }
      return array;
    }
  };
  try {
    Object.defineProperty(globalThis, 'crypto', {
      value: Object.assign(Object.create(existing), fallback),
      configurable: true
    });
  } catch {
    if (existing && typeof existing === 'object') {
      try { existing.getRandomValues = fallback.getRandomValues; } catch { /* ignore */ }
    }
  }
}
