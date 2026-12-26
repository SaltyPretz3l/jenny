'use strict';

/* A smaller copy of an attached picture (row 275, "Make them smaller"): the longest side at most `maxEdge` pixels, as a
 * PNG for a PNG and a JPEG otherwise. The size is read from the header before anything is decoded (JB-361). */

const fs = require('fs');

const { isSafeToDecode } = require('./image-pixel-guard');

const MIN_EDGE = 256;
const MAX_EDGE = 4096;
const JPEG_QUALITY = 88;

// A phone photo is stored sideways with its turn in the EXIF block, which re-encoding drops: carry the block over.
function withExif(jpeg, original) {
  if (original[0] !== 0xff || original[1] !== 0xd8) return jpeg;
  for (let at = 2; at + 10 < original.length && original[at] === 0xff && original[at + 1] !== 0xda;) {
    const end = at + 2 + original.readUInt16BE(at + 2);
    if (original[at + 1] === 0xe1 && original.toString('latin1', at + 4, at + 8) === 'Exif') {
      return Buffer.concat([jpeg.subarray(0, 2), original.subarray(at, end), jpeg.subarray(2)]);
    }
    at = end;
  }
  return jpeg;
}

async function smallerPicture(filePath, maxEdge, {
  readImage = (target) => require('electron').nativeImage.createFromPath(target),
} = {}) {
  const edge = Math.min(Math.max(Math.round(Number(maxEdge)) || 0, MIN_EDGE), MAX_EDGE);
  const original = await fs.promises.readFile(filePath);
  if (!isSafeToDecode(original)) throw new Error('Picture cannot be opened.');
  const image = readImage(filePath);
  if (!image || image.isEmpty()) throw new Error('Picture cannot be opened.');
  const { width, height } = image.getSize();
  const resized = Math.max(width, height) <= edge ? image
    : image.resize({ ...(width >= height ? { width: edge } : { height: edge }), quality: 'best' });
  return /\.png$/i.test(filePath)
    ? { bytes: resized.toPNG(), mimeType: 'image/png' }
    : { bytes: withExif(resized.toJPEG(JPEG_QUALITY), original), mimeType: 'image/jpeg' };
}

module.exports = { smallerPicture, withExif };
