'use strict';

const fs = require('node:fs');
const path = require('node:path');
const zlib = require('node:zlib');

const EXTENSION_FILES = [
  'manifest.json',
  'background.js',
  'popup.html',
  'popup.js',
  'popup.css',
  'cookie-core.js',
  'credits-core.js',
  'agent-blocker.js',
  'anti-inspect.js',
  'flow-brand.js',
  'flow-controls.js',
  'flow-credits.js',
  'generation-observer.js',
  'omni-lite.js',
  'portal-bridge.js',
  'video-routing.js',
  'icon16.png',
  'icon32.png',
  'icon48.png',
  'icon128.png',
  'logo.png'
];

// Standard IEEE 802.3 CRC-32 fallback if zlib.crc32 is unavailable
const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let c = i;
    for (let k = 0; k < 8; k++) {
      c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
    }
    table[i] = c >>> 0;
  }
  return table;
})();

function crc32(buf) {
  if (typeof zlib.crc32 === 'function') return zlib.crc32(buf) >>> 0;
  let crc = 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    crc = CRC_TABLE[(crc ^ buf[i]) & 0xff] ^ (crc >>> 8);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function dosTimeDate(date = new Date()) {
  const year = Math.max(1980, date.getFullYear());
  const dosTime = ((date.getHours() & 0x1f) << 11) | ((date.getMinutes() & 0x3f) << 5) | ((date.getSeconds() >> 1) & 0x1f);
  const dosDate = (((year - 1980) & 0x7f) << 9) | (((date.getMonth() + 1) & 0x0f) << 5) | (date.getDate() & 0x1f);
  return { dosTime, dosDate };
}

function createZipBuffer(entries) {
  const localParts = [];
  const centralParts = [];
  let offset = 0;
  const { dosTime, dosDate } = dosTimeDate();

  for (const entry of entries) {
    const nameBuf = Buffer.from(entry.name, 'utf8');
    const rawBuf = entry.data;
    const compressed = zlib.deflateRawSync(rawBuf, { level: 6 });
    const useDeflate = compressed.length < rawBuf.length;
    const payload = useDeflate ? compressed : rawBuf;
    const method = useDeflate ? 8 : 0;
    const crc = crc32(rawBuf);

    const localHeader = Buffer.alloc(30);
    localHeader.writeUInt32LE(0x04034b50, 0);
    localHeader.writeUInt16LE(20, 4);
    localHeader.writeUInt16LE(0x0800, 6); // UTF-8 filename flag
    localHeader.writeUInt16LE(method, 8);
    localHeader.writeUInt16LE(dosTime, 10);
    localHeader.writeUInt16LE(dosDate, 12);
    localHeader.writeUInt32LE(crc, 14);
    localHeader.writeUInt32LE(payload.length, 18);
    localHeader.writeUInt32LE(rawBuf.length, 22);
    localHeader.writeUInt16LE(nameBuf.length, 26);
    localHeader.writeUInt16LE(0, 28);

    localParts.push(localHeader, nameBuf, payload);

    const centralHeader = Buffer.alloc(46);
    centralHeader.writeUInt32LE(0x02014b50, 0);
    centralHeader.writeUInt16LE(20, 4);
    centralHeader.writeUInt16LE(20, 6);
    centralHeader.writeUInt16LE(0x0800, 8);
    centralHeader.writeUInt16LE(method, 10);
    centralHeader.writeUInt16LE(dosTime, 12);
    centralHeader.writeUInt16LE(dosDate, 14);
    centralHeader.writeUInt32LE(crc, 16);
    centralHeader.writeUInt32LE(payload.length, 20);
    centralHeader.writeUInt32LE(rawBuf.length, 24);
    centralHeader.writeUInt16LE(nameBuf.length, 28);
    centralHeader.writeUInt16LE(0, 30);
    centralHeader.writeUInt16LE(0, 32);
    centralHeader.writeUInt16LE(0, 34);
    centralHeader.writeUInt16LE(0, 36);
    centralHeader.writeUInt32LE(0, 38);
    centralHeader.writeUInt32LE(offset, 42);

    centralParts.push(centralHeader, nameBuf);
    offset += localHeader.length + nameBuf.length + payload.length;
  }

  const centralDirBuf = Buffer.concat(centralParts);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(0, 4);
  eocd.writeUInt16LE(0, 6);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(centralDirBuf.length, 12);
  eocd.writeUInt32LE(offset, 16);
  eocd.writeUInt16LE(0, 20);

  return Buffer.concat([...localParts, centralDirBuf, eocd]);
}

function normalizeServerOrigin(serverUrl) {
  if (!serverUrl) return '';
  try {
    const parsed = new URL(serverUrl);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return '';
    return parsed.origin;
  } catch {
    return '';
  }
}

function buildExtensionZipBuffer({ extensionDir, serverUrl = '' } = {}) {
  const extRoot = extensionDir || path.resolve(__dirname, '../..');
  const origin = normalizeServerOrigin(serverUrl);
  const entries = [];
  let version = '1.0.0';

  for (const relName of EXTENSION_FILES) {
    const fullPath = path.join(extRoot, relName);
    if (!fs.existsSync(fullPath)) continue;
    let data = fs.readFileSync(fullPath);

    if (relName === 'manifest.json') {
      const manifest = JSON.parse(data.toString('utf8'));
      version = manifest.version || version;
      if (origin && Array.isArray(manifest.host_permissions)) {
        const pattern = `${origin}/*`;
        if (!manifest.host_permissions.includes(pattern)) {
          manifest.host_permissions.push(pattern);
        }
      }
      if (origin && Array.isArray(manifest.content_scripts)) {
        for (const cs of manifest.content_scripts) {
          if (Array.isArray(cs.js) && cs.js.includes('portal-bridge.js')) {
            const pattern = `${origin}/*`;
            if (!cs.matches.includes(pattern)) cs.matches.push(pattern);
          }
        }
      }
      data = Buffer.from(JSON.stringify(manifest, null, 2), 'utf8');
    } else if (origin && relName === 'background.js') {
      const text = data.toString('utf8').replace(
        /const DEFAULT_PORTAL = '[^']*';/,
        `const DEFAULT_PORTAL = '${origin}';`
      );
      data = Buffer.from(text, 'utf8');
    } else if (origin && relName === 'popup.js') {
      const text = data.toString('utf8').replace(
        /const DEFAULT_BACKEND = '[^']*';/,
        `const DEFAULT_BACKEND = '${origin}';`
      );
      data = Buffer.from(text, 'utf8');
    } else if (origin && relName === 'popup.html') {
      const text = data.toString('utf8').replace(
        /(<input id="serverUrlInput"[^>]*placeholder=")[^"]*(")/,
        `$1${origin}$2`
      );
      data = Buffer.from(text, 'utf8');
    }

    entries.push({ name: relName, data });
  }

  return {
    filename: `FlowbyAura-extension-v${version}.zip`,
    version,
    fileCount: entries.length,
    buffer: createZipBuffer(entries)
  };
}

if (require.main === module) {
  const serverUrl = process.argv[2] || 'https://flowbyrizi.site';
  const extRoot = path.resolve(__dirname, '../..');
  const distDir = path.resolve(__dirname, '../dist');
  fs.mkdirSync(distDir, { recursive: true });
  const built = buildExtensionZipBuffer({ extensionDir: extRoot, serverUrl });
  const outPath = path.join(distDir, 'FlowbyAura-extension.zip');
  fs.writeFileSync(outPath, built.buffer);
  console.log(`Built ${outPath} (${built.fileCount} files, ${built.buffer.length} bytes, default server: ${serverUrl})`);
}

module.exports = {
  EXTENSION_FILES,
  buildExtensionZipBuffer
};
