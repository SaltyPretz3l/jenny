'use strict';

// Row 143 S3: the smallest JPEG main accepts as a video still: SOI, one SOF0 frame header giving
// the size, EOI. Main reads the size from the header and never decodes a still. `tag` varies a
// byte after the header so two stills differ.
function jpegStill({ width = 640, height = 360, tag = 0 } = {}) {
  const sof = [0xff, 0xc0, 0x00, 0x11, 0x08, height >> 8, height & 0xff, width >> 8, width & 0xff, 0x03,
    0x01, 0x22, 0x00, 0x02, 0x11, 0x01, 0x03, 0x11, 0x01];
  return Buffer.from([0xff, 0xd8, ...sof, 0xff, 0xfe, 0x00, 0x03, tag & 0xff, 0xff, 0xd9]);
}

module.exports = { jpegStill };
