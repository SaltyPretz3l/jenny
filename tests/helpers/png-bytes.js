'use strict';

/** A PNG's header and end around any body: enough for a check that reads the size and never decodes. */
function pngBytes(body = '', { width = 32, height = 16 } = {}) {
  const header = Buffer.alloc(25);
  header.writeUInt32BE(13, 0);
  header.write('IHDR', 4, 'latin1');
  header.writeUInt32BE(width, 8);
  header.writeUInt32BE(height, 12);
  const end = Buffer.from('0000000049454e44ae426082', 'hex');
  return Buffer.concat([Buffer.from('89504e470d0a1a0a', 'hex'), header, Buffer.from(body), end]);
}

module.exports = { pngBytes };
