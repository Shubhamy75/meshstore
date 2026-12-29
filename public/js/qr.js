/**
 * Minimal Zero-Dependency QR Code Generator (ISO/IEC 18004)
 * Byte mode, Error Correction Level M, Versions 1–8 (up to 152 UTF-8 bytes).
 * Renders as a crisp SVG string with quiet zone.
 */

// GF(256) log / antilog tables with primitive polynomial 0x11d
const GF_EXP = new Uint8Array(512);
const GF_LOG = new Uint8Array(256);
{
  let x = 1;
  for (let i = 0; i < 255; i++) {
    GF_EXP[i] = x;
    GF_LOG[x] = i;
    x <<= 1;
    if (x & 0x100) x ^= 0x11d;
  }
  for (let i = 255; i < 512; i++) GF_EXP[i] = GF_EXP[i - 255];
}

function gfMul(a, b) {
  return a === 0 || b === 0 ? 0 : GF_EXP[GF_LOG[a] + GF_LOG[b]];
}

function polyMul(p, q) {
  const r = new Uint8Array(p.length + q.length - 1);
  for (let i = 0; i < p.length; i++) {
    for (let j = 0; j < q.length; j++) {
      r[i + j] ^= gfMul(p[i], q[j]);
    }
  }
  return r;
}

function rsGeneratorPoly(ecLen) {
  let g = new Uint8Array([1]);
  for (let i = 0; i < ecLen; i++) {
    g = polyMul(g, new Uint8Array([1, GF_EXP[i]]));
  }
  return g;
}

function rsCompute(data, ecLen) {
  const gen = rsGeneratorPoly(ecLen);
  const res = new Uint8Array(data.length + ecLen);
  res.set(data);
  for (let i = 0; i < data.length; i++) {
    const coef = res[i];
    if (coef !== 0) {
      for (let j = 0; j < gen.length; j++) {
        res[i + j] ^= gfMul(gen[j], coef);
      }
    }
  }
  return res.subarray(data.length);
}

// Version specs for EC Level M:
// [version, dataCodewords, ecPerBlock, blocksG1, dcG1, blocksG2, dcG2, alignCenters]
const VERSION_SPECS = [
  null,
  [1, 16, 10, 1, 16, 0, 0, []],
  [2, 28, 16, 1, 28, 0, 0, [6, 18]],
  [3, 44, 26, 1, 44, 0, 0, [6, 22]],
  [4, 64, 18, 2, 32, 0, 0, [6, 26]],
  [5, 86, 24, 2, 43, 0, 0, [6, 30]],
  [6, 108, 16, 4, 27, 0, 0, [6, 34]],
  [7, 124, 18, 4, 31, 0, 0, [6, 22, 38]],
  [8, 154, 22, 2, 38, 2, 39, [6, 24, 42]],
];

function chooseVersion(byteLen) {
  for (let v = 1; v < VERSION_SPECS.length; v++) {
    const cap = VERSION_SPECS[v][1];
    // 4-bit mode + 8-bit length (versions 1-9) = 12 bits -> 2 bytes overhead
    if (byteLen + 2 <= cap) return VERSION_SPECS[v];
  }
  throw new Error('Text too long for QR code');
}

function buildCodewords(bytes, spec) {
  const [, totalDC, ecPerBlock, b1, dc1, b2, dc2] = spec;
  const bits = [];
  const pushBits = (val, len) => {
    for (let i = len - 1; i >= 0; i--) bits.push((val >>> i) & 1);
  };

  // Byte mode indicator (0100) + length (8 bits for versions 1-9)
  pushBits(0b0100, 4);
  pushBits(bytes.length, 8);
  for (const b of bytes) pushBits(b, 8);

  // Terminator (up to 4 zero bits)
  const maxBits = totalDC * 8;
  const termLen = Math.min(4, maxBits - bits.length);
  pushBits(0, termLen);

  // Pad to byte boundary
  while (bits.length % 8 !== 0) bits.push(0);

  const data = [];
  for (let i = 0; i < bits.length; i += 8) {
    let byte = 0;
    for (let j = 0; j < 8; j++) byte = (byte << 1) | bits[i + j];
    data.push(byte);
  }

  // Pad codewords 0xEC, 0x11
  let toggle = 0;
  while (data.length < totalDC) {
    data.push(toggle === 0 ? 0xec : 0x11);
    toggle ^= 1;
  }

  // Split into blocks & compute EC
  const dataBlocks = [];
  const ecBlocks = [];
  let offset = 0;
  for (let i = 0; i < b1; i++) {
    const blk = Uint8Array.from(data.slice(offset, offset + dc1));
    offset += dc1;
    dataBlocks.push(blk);
    ecBlocks.push(rsCompute(blk, ecPerBlock));
  }
  for (let i = 0; i < b2; i++) {
    const blk = Uint8Array.from(data.slice(offset, offset + dc2));
    offset += dc2;
    dataBlocks.push(blk);
    ecBlocks.push(rsCompute(blk, ecPerBlock));
  }

  // Interleave data then EC
  const out = [];
  const maxDataLen = Math.max(dc1, dc2);
  for (let i = 0; i < maxDataLen; i++) {
    for (const blk of dataBlocks) if (i < blk.length) out.push(blk[i]);
  }
  for (let i = 0; i < ecPerBlock; i++) {
    for (const ec of ecBlocks) if (i < ec.length) out.push(ec[i]);
  }
  return out;
}

function bchFormatInfo(ecLevelBits, mask) {
  const data = (ecLevelBits << 3) | mask;
  let d = data << 10;
  const g = 0b10100110111;
  for (let i = 14; i >= 10; i--) {
    if ((d >>> i) & 1) d ^= g << (i - 10);
  }
  return ((data << 10) | d) ^ 0b101010000010010;
}

function bchVersionInfo(version) {
  let d = version << 12;
  const g = 0b1111100100101;
  for (let i = 17; i >= 12; i--) {
    if ((d >>> i) & 1) d ^= g << (i - 12);
  }
  return (version << 12) | d;
}

function createMatrix(size) {
  return Array.from({ length: size }, () => new Int8Array(size).fill(-1));
}

function placeFinder(mat, r0, c0) {
  const size = mat.length;
  for (let r = -1; r <= 7; r++) {
    for (let c = -1; c <= 7; c++) {
      const rr = r0 + r;
      const cc = c0 + c;
      if (rr < 0 || rr >= size || cc < 0 || cc >= size) continue;
      if (r >= 0 && r <= 6 && c >= 0 && c <= 6) {
        const dark =
          r === 0 || r === 6 || c === 0 || c === 6 || (r >= 2 && r <= 4 && c >= 2 && c <= 4);
        mat[rr][cc] = dark ? 1 : 0;
      } else {
        mat[rr][cc] = 0;
      }
    }
  }
}

function placeAlignment(mat, r0, c0) {
  for (let r = -2; r <= 2; r++) {
    for (let c = -2; c <= 2; c++) {
      const dark = Math.max(Math.abs(r), Math.abs(c)) !== 1;
      mat[r0 + r][c0 + c] = dark ? 1 : 0;
    }
  }
}

function buildBaseMatrix(spec) {
  const [version, , , , , , , align] = spec;
  const size = version * 4 + 17;
  const mat = createMatrix(size);

  placeFinder(mat, 0, 0);
  placeFinder(mat, 0, size - 7);
  placeFinder(mat, size - 7, 0);

  // Alignment patterns
  for (let i = 0; i < align.length; i++) {
    for (let j = 0; j < align.length; j++) {
      const r = align[i];
      const c = align[j];
      if (mat[r][c] !== -1) continue;
      placeAlignment(mat, r, c);
    }
  }

  // Timing patterns
  for (let i = 8; i < size - 8; i++) {
    const val = i % 2 === 0 ? 1 : 0;
    if (mat[6][i] === -1) mat[6][i] = val;
    if (mat[i][6] === -1) mat[i][6] = val;
  }

  // Dark module
  mat[size - 8][8] = 1;

  // Reserve format info slots with 0 temporarily
  for (let i = 0; i <= 8; i++) {
    if (mat[8][i] === -1) mat[8][i] = 0;
    if (mat[i][8] === -1) mat[i][8] = 0;
  }
  for (let i = size - 8; i < size; i++) {
    if (mat[8][i] === -1) mat[8][i] = 0;
    if (mat[i][8] === -1) mat[i][8] = 0;
  }

  // Version info for >= 7
  if (version >= 7) {
    const vInfo = bchVersionInfo(version);
    for (let i = 0; i < 18; i++) {
      const bit = (vInfo >>> i) & 1;
      const a = size - 11 + (i % 3);
      const b = Math.floor(i / 3);
      mat[b][a] = bit;
      mat[a][b] = bit;
    }
  }

  return mat;
}

function applyFormatInfo(mat, ecLevelBits, mask) {
  const size = mat.length;
  const info = bchFormatInfo(ecLevelBits, mask);
  for (let i = 0; i <= 5; i++) mat[8][i] = (info >>> (14 - i)) & 1;
  mat[8][7] = (info >>> 8) & 1;
  mat[8][8] = (info >>> 7) & 1;
  mat[7][8] = (info >>> 6) & 1;
  for (let i = 0; i <= 5; i++) mat[5 - i][8] = (info >>> i) & 1;

  for (let i = 0; i <= 7; i++) mat[8][size - 1 - i] = (info >>> i) & 1;
  for (let i = 0; i <= 6; i++) mat[size - 7 + i][8] = (info >>> (14 - i)) & 1;
}

function maskBit(mask, r, c) {
  switch (mask) {
    case 0: return (r + c) % 2 === 0;
    case 1: return r % 2 === 0;
    case 2: return c % 3 === 0;
    case 3: return (r + c) % 3 === 0;
    case 4: return (Math.floor(r / 2) + Math.floor(c / 3)) % 2 === 0;
    case 5: return ((r * c) % 2) + ((r * c) % 3) === 0;
    case 6: return (((r * c) % 2) + ((r * c) % 3)) % 2 === 0;
    case 7: return (((r + c) % 2) + ((r * c) % 3)) % 2 === 0;
    default: return false;
  }
}

export function encodeQrMatrix(text) {
  const bytes = new TextEncoder().encode(text);
  const spec = chooseVersion(bytes.length);
  const codewords = buildCodewords(bytes, spec);
  const base = buildBaseMatrix(spec);
  const size = base.length;

  // Map data bits using standard zigzag order
  const dataPositions = [];
  let up = true;
  for (let col = size - 1; col > 0; col -= 2) {
    if (col === 6) col--;
    for (let i = 0; i < size; i++) {
      const r = up ? size - 1 - i : i;
      for (let dc = 0; dc < 2; dc++) {
        const c = col - dc;
        if (base[r][c] === -1) dataPositions.push([r, c]);
      }
    }
    up = !up;
  }

  // EC Level M indicator bits = 00
  const ecLevelBits = 0b00;
  let bestMat = null;
  let bestPenalty = Infinity;

  for (let mask = 0; mask < 8; mask++) {
    const mat = base.map((row) => new Int8Array(row));
    let bitIdx = 0;
    for (const [r, c] of dataPositions) {
      let bit = 0;
      if (bitIdx < codewords.length * 8) {
        bit = (codewords[bitIdx >>> 3] >>> (7 - (bitIdx & 7))) & 1;
        bitIdx++;
      }
      mat[r][c] = maskBit(mask, r, c) ? bit ^ 1 : bit;
    }
    applyFormatInfo(mat, ecLevelBits, mask);

    // Simple penalty evaluation (runs + 2x2 blocks + dark ratio)
    let penalty = 0;
    for (let r = 0; r < size; r++) {
      let run = 1;
      for (let c = 1; c < size; c++) {
        if (mat[r][c] === mat[r][c - 1]) {
          run++;
        } else {
          if (run >= 5) penalty += run - 2;
          run = 1;
        }
      }
      if (run >= 5) penalty += run - 2;
    }
    for (let c = 0; c < size; c++) {
      let run = 1;
      for (let r = 1; r < size; r++) {
        if (mat[r][c] === mat[r - 1][c]) {
          run++;
        } else {
          if (run >= 5) penalty += run - 2;
          run = 1;
        }
      }
      if (run >= 5) penalty += run - 2;
    }
    for (let r = 0; r < size - 1; r++) {
      for (let c = 0; c < size - 1; c++) {
        const v = mat[r][c];
        if (v === mat[r][c + 1] && v === mat[r + 1][c] && v === mat[r + 1][c + 1]) {
          penalty += 3;
        }
      }
    }

    if (penalty < bestPenalty) {
      bestPenalty = penalty;
      bestMat = mat;
    }
  }

  return bestMat;
}

export function renderQrSvg(text, quietZone = 3) {
  const mat = encodeQrMatrix(text);
  const size = mat.length;
  const full = size + quietZone * 2;
  const rects = [];
  for (let r = 0; r < size; r++) {
    for (let c = 0; c < size; c++) {
      if (mat[r][c] === 1) {
        rects.push(`<rect x="${c + quietZone}" y="${r + quietZone}" width="1" height="1"/>`);
      }
    }
  }
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${full} ${full}" shape-rendering="crispEdges" width="220" height="220" role="img" aria-label="QR code"><rect width="${full}" height="${full}" fill="#ffffff"/><g fill="#0b0f17">${rects.join('')}</g></svg>`;
}
