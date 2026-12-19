// 能力实测用到的素材：图片理解用的数字图（纯 Node 编 PNG，不依赖第三方库），长上下文用的填充文本。

import { deflateSync } from "node:zlib";

// 5×7 点阵数字。
const DIGITS = {
  0: ["01110", "10001", "10011", "10101", "11001", "10001", "01110"],
  1: ["00100", "01100", "00100", "00100", "00100", "00100", "01110"],
  2: ["01110", "10001", "00001", "00010", "00100", "01000", "11111"],
  3: ["11110", "00001", "00001", "01110", "00001", "00001", "11110"],
  4: ["00010", "00110", "01010", "10010", "11111", "00010", "00010"],
  5: ["11111", "10000", "11110", "00001", "00001", "10001", "01110"],
  6: ["00110", "01000", "10000", "11110", "10001", "10001", "01110"],
  7: ["11111", "00001", "00010", "00100", "01000", "01000", "01000"],
  8: ["01110", "10001", "10001", "01110", "10001", "10001", "01110"],
  9: ["01110", "10001", "10001", "01111", "00001", "00010", "01100"],
};

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c >>> 0;
  }
  return table;
})();

function crc32(buffer) {
  let c = 0xffffffff;
  for (const byte of buffer) c = CRC_TABLE[(c ^ byte) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function chunk(type, data) {
  const length = Buffer.alloc(4);
  length.writeUInt32BE(data.length);
  const body = Buffer.concat([Buffer.from(type, "ascii"), data]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(body));
  return Buffer.concat([length, body, crc]);
}

/** 画一张白底深色数字的 PNG：→ { mime, b64 } */
export function digitsPng(text, { scale = 14, pad = 3, color = [30, 41, 90] } = {}) {
  const glyphs = [...String(text)].map((char) => DIGITS[char] || DIGITS[0]);
  const cols = glyphs.length * 6 - 1 + pad * 2;
  const rows = 7 + pad * 2;
  const width = cols * scale;
  const height = rows * scale;
  const raw = Buffer.alloc((width * 3 + 1) * height, 255);
  for (let y = 0; y < height; y++) {
    raw[y * (width * 3 + 1)] = 0; // 每行的过滤类型
    const gy = Math.floor(y / scale) - pad;
    for (let x = 0; x < width; x++) {
      const gx = Math.floor(x / scale) - pad;
      if (gy < 0 || gy >= 7 || gx < 0) continue;
      const index = Math.floor(gx / 6);
      const col = gx % 6;
      if (index >= glyphs.length || col === 5 || glyphs[index][gy][col] !== "1") continue;
      const at = y * (width * 3 + 1) + 1 + x * 3;
      raw[at] = color[0];
      raw[at + 1] = color[1];
      raw[at + 2] = color[2];
    }
  }
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width, 0);
  header.writeUInt32BE(height, 4);
  header[8] = 8; // 位深
  header[9] = 2; // RGB
  const png = Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk("IHDR", header),
    chunk("IDAT", deflateSync(raw)),
    chunk("IEND", Buffer.alloc(0)),
  ]);
  return { mime: "image/png", b64: png.toString("base64"), width, height };
}

// 填充文本：确定性的伪随机英文句子（同一个种子得到同一段文字），每段都不一样，模型没法靠重复压缩。
const SUBJECTS = ["The harbor master", "A quiet librarian", "The night baker", "An old surveyor", "The river pilot", "A traveling tailor", "The orchard keeper", "A young cartographer", "The station clerk", "An amateur astronomer", "The ferry captain", "A retired teacher"];
const VERBS = ["recorded", "noticed", "described", "measured", "remembered", "painted", "counted", "repaired", "studied", "collected", "sketched", "arranged"];
const OBJECTS = ["the color of the morning tide", "a crate of copper lanterns", "the weight of the winter grain", "three letters from the coast", "the shadow of the bell tower", "a map of the northern marsh", "the sound of distant trains", "a row of chipped teacups", "the patterns in the frost", "a ledger of borrowed books", "the path of migrating geese", "a drawer of brass keys"];
const PLACES = ["near the eastern pier", "behind the market hall", "under the stone bridge", "beside the flour mill", "along the canal road", "inside the glass house", "at the edge of the forest", "on the hill above the town", "next to the signal box", "in the attic of the inn"];
const TIMES = ["before sunrise", "late in the afternoon", "during the long rain", "on the first day of spring", "after the festival", "while the fog lifted", "as the bells rang noon", "in the middle of the night"];

export function seeded(seed) {
  let state = seed >>> 0 || 1;
  return () => {
    state ^= state << 13;
    state ^= state >>> 17;
    state ^= state << 5;
    return (state >>> 0) / 4294967296;
  };
}

/** 约 chars 个字符的填充文本，按句子切开。 */
export function fillerText(chars, seed = 1) {
  const random = seeded(seed);
  const pick = (list) => list[Math.floor(random() * list.length)];
  const out = [];
  let length = 0;
  let count = 0;
  while (length < chars) {
    const sentence = `${pick(SUBJECTS)} ${pick(VERBS)} ${pick(OBJECTS)} ${pick(PLACES)} ${pick(TIMES)}, entry ${++count}.`;
    out.push(sentence);
    length += sentence.length + 1;
  }
  return out;
}

/** 把一句话插到填充文本的 depth%（0–100）处。 */
export function withNeedle(sentences, needle, depth) {
  const at = Math.min(sentences.length, Math.max(0, Math.round((sentences.length * depth) / 100)));
  return [...sentences.slice(0, at), needle, ...sentences.slice(at)].join(" ");
}
