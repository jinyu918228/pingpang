import {createRequire} from 'node:module';

const jpeg = createRequire(new URL('../../cloudrun/package.json', import.meta.url))('jpeg-js');

// Draw from fixed coordinates and RGBA colors. No device images, fonts or timestamps.
const blue = {back: 0x123869ff, table: 0x2675cbff, net: 0x08254aff, ball: 0xff842eff, side: -1};
const green = {back: 0x084838ff, table: 0x109665ff, net: 0x052d25ff, ball: 0xffda32ff, side: 1};
const white = 0xfffdf4ff;

function draw(width, height, palette) {
  const {back, table, net, ball, side} = palette;
  const data = Buffer.alloc(width * height * 4);
  const radius = 76;
  const ballX = width / 2 + side * Math.round(width * 0.19);
  for (let y = 0; y < height; y++) {
    const half = Math.round(width * 0.3) + (y - 224) * 0.4;
    for (let x = 0; x < width; x++) {
      const offset = Math.abs(x - width / 2);
      let color = back;
      // Trapezoidal table, center line and the raised net.
      if (y >= 224 && y < 392 && offset <= half) {
        color = y < 232 || y >= 384 || offset > half - 7 || offset < 3 ? white : table;
      }
      if (y >= 256 && y < 304 && offset < width * 0.3 + 45) color = y < 264 ? white : net;
      const dx = x - ballX, dy = y - 128;
      if (dx * dx + dy * dy <= radius * radius) color = ball;
      if ((dx + 26) ** 2 + (dy + 28) ** 2 <= 15 ** 2) color = white;
      data.writeUInt32BE(color, (y * width + x) * 4);
    }
  }
  return jpeg.encode({width, height, data}, 60).data.toString('base64');
}

export function fixtures() {
  return {
    avatarA: draw(440, 440, blue), avatarB: draw(440, 440, green),
    posterA: draw(800, 450, blue), posterB: draw(800, 450, green),
  };
}
