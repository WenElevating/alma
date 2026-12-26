// Vendored from test-client/public/qr.mjs: the same ECC-L byte-mode encoder (versions 1-12).
// v9/v10 exist because a TLS pairing URI (https endpoint + 43-char `tls_fp`) is ~240 bytes,
// which is past the 192-byte ceiling of v8-L. v11/v12 exist because adding the public relay
// candidate (`relay`) pushes the same URI to ~280 bytes, past v10-L's 271-byte ceiling.
// Keep both copies in sync.
// Kept dependency-free so the client bundle needs no QR library.
// oxlint-disable
/**
 * 极简 QR 编码器（联调验证页专用）：byte 模式、ECC 级别 L、版本 1-8、自动掩码。
 * 产物为布尔矩阵（true=暗模块），由页面直接渲染成 SVG/Canvas。
 * 自检测试 test/qr.test.mjs 用 RS 还原与格式信息解码校验编码正确性。
 */

// GF(256) 上的指数/对数表（本原多项式 0x11D）。
const EXP = new Uint8Array(512);
const LOG = new Uint8Array(256);
for (let i = 0, x = 1; i < 255; i++) {
    EXP[i] = x;
    LOG[x] = i;
    x <<= 1;
    if (x & 0x100) x ^= 0x11d;
}
for (let i = 255; i < 512; i++) EXP[i] = EXP[i - 255];
const mul = (a, b) => (a === 0 || b === 0 ? 0 : EXP[LOG[a] + LOG[b]]);

/// RS 生成多项式（次数 ecCount）。
function generator(ecCount) {
    let poly = [1];
    for (let i = 0; i < ecCount; i++) {
        const next = new Array(poly.length + 1).fill(0);
        for (let j = 0; j < poly.length; j++) {
            next[j] ^= poly[j];
            next[j + 1] ^= mul(poly[j], EXP[i]);
        }
        poly = next;
    }
    return poly;
}

/// 对数据码字计算 RS 纠错码字。
function rsEncode(data, ecCount) {
    const gen = generator(ecCount);
    const remainder = new Array(ecCount).fill(0);
    for (const byte of data) {
        const factor = byte ^ remainder[0];
        remainder.shift();
        remainder.push(0);
        if (factor !== 0) for (let i = 0; i < ecCount; i++) remainder[i] ^= mul(gen[i + 1], factor);
    }
    return remainder;
}

// ECC 级别 L 的块结构：(块数, 每块数据码字, 每块纠错码字)。总码字 = Σ(数据+纠错)。
// v11/v12 是给「局域网 + 公网中继 + tls_fp」三件套留的余量：那种配对 URI 约 280 字节，
// 已经超过 v10-L 的 271 字节上限（此前就是在这里抛错、二维码变空白）。
const ECC_L_BLOCKS = {
    1: [[1, 19, 7]],
    2: [[1, 34, 10]],
    3: [[1, 55, 15]],
    4: [[1, 80, 20]],
    5: [[1, 108, 26]],
    6: [[2, 68, 18]],
    7: [[2, 78, 20]],
    8: [[2, 97, 24]],
    9: [[2, 116, 30]],
    10: [
        [2, 68, 18],
        [2, 69, 18],
    ],
    11: [[4, 81, 20]],
    12: [
        [2, 92, 24],
        [2, 93, 24],
    ],
};
// 各版本的剩余位（总模块容量 - 总码字×8），以 0 填充。
const REMAINDER_BITS = { 1: 0, 2: 7, 3: 7, 4: 7, 5: 7, 6: 7, 7: 0, 8: 0, 9: 0, 10: 0, 11: 0, 12: 0 };

function dataCapacity(version) {
    return ECC_L_BLOCKS[version].reduce((sum, [count, data]) => sum + count * data, 0);
}

/// byte 模式编码数据段：模式指示 0100 + 字符数（v1-9 为 8 位，v10-26 为 16 位）+ 数据。
function byteSegment(bytes, version) {
    const bits = [];
    const push = (value, length) => {
        for (let i = length - 1; i >= 0; i--) bits.push((value >> i) & 1);
    };
    push(0b0100, 4);
    push(bytes.length, version <= 9 ? 8 : 16);
    for (const byte of bytes) push(byte, 8);
    return bits;
}

/// 选择能容纳给定字节数的最小版本（按位精确记账：模式 4 位 + 计数 + 数据）。
function pickVersion(byteLength) {
    for (let version = 1; version <= 12; version++) {
        const headerBits = 4 + (version <= 9 ? 8 : 16);
        if (headerBits + byteLength * 8 <= dataCapacity(version) * 8) return version;
    }
    throw new Error(`QR payload too large: ${byteLength} bytes`);
}

/// 组装最终码字序列（数据码字 + 纠错码字，多块时交织）。
function assembleCodewords(version, bytes) {
    const blocks = ECC_L_BLOCKS[version];
    const capacityBits = dataCapacity(version) * 8;
    const bits = byteSegment(bytes, version);
    // 终止符 0000（容量只剩不到 4 位时按剩余位补），再补齐到字节边界。
    for (let i = 0; i < 4 && bits.length < capacityBits; i++) bits.push(0);
    while (bits.length % 8 !== 0) bits.push(0);
    const dataCodewords = [];
    for (let i = 0; i < bits.length; i += 8) {
        let byte = 0;
        for (let j = 0; j < 8; j++) byte = (byte << 1) | bits[i + j];
        dataCodewords.push(byte);
    }
    // 填充码字 11101100 / 00010001 交替，直到各块数据配额填满。
    const totalData = dataCapacity(version);
    const pads = [0xec, 0x11];
    for (let i = 0; dataCodewords.length < totalData; i++) dataCodewords.push(pads[i % 2]);

    // 分块并生成纠错码字。
    const dataBlocks = [];
    const ecBlocks = [];
    let offset = 0;
    for (const [count, dataPerBlock] of blocks) {
        for (let b = 0; b < count; b++) {
            const block = dataCodewords.slice(offset, offset + dataPerBlock);
            offset += dataPerBlock;
            dataBlocks.push(block);
            ecBlocks.push(rsEncode(block, blocks[0][2]));
        }
    }
    // 交织：数据按块内下标交错，纠错同理。
    const interleaved = [];
    const maxData = Math.max(...dataBlocks.map(b => b.length));
    for (let i = 0; i < maxData; i++) {
        for (const block of dataBlocks) if (i < block.length) interleaved.push(block[i]);
    }
    const maxEc = ecBlocks[0].length;
    for (let i = 0; i < maxEc; i++) {
        for (const block of ecBlocks) interleaved.push(block[i]);
    }
    // 剩余位补 0（位级填充在放置阶段处理）。
    return { codewords: interleaved, remainderBits: REMAINDER_BITS[version] };
}

/// 功能图形：finder/timing/alignment/format/version 区域记入保留位图；
/// 数据矩阵仅承载数据位，恒暗模块在写入阶段单独处理。
function buildMatrix(version) {
    const size = 21 + (version - 1) * 4;
    const matrix = Array.from({ length: size }, () => new Array(size).fill(false));
    const reserved = Array.from({ length: size }, () => new Array(size).fill(false));
    const reserve = (row, col) => {
        if (row >= 0 && row < size && col >= 0 && col < size) reserved[row][col] = true;
    };
    const finder = (row, col) => {
        for (let r = -1; r <= 7; r++) for (let c = -1; c <= 7; c++) reserve(row + r, col + c);
    };
    finder(0, 0);
    finder(0, size - 7);
    finder(size - 7, 0);
    // timing 行列。
    for (let i = 8; i < size - 8; i++) {
        reserved[6][i] = true;
        reserved[i][6] = true;
    }
    // alignment 图形（v2+，标准中心位置表）。
    const centers = alignmentCenters(version);
    for (const r of centers)
        for (const c of centers) {
            if ((r === 6 && c === 6) || (r === 6 && c === size - 7) || (r === size - 7 && c === 6)) continue;
            for (let dr = -2; dr <= 2; dr++) for (let dc = -2; dc <= 2; dc++) reserve(r + dr, c + dc);
        }
    // format 信息区（两份），version 信息区（v7+），恒暗模块。
    for (let i = 0; i < 9; i++) {
        reserve(8, i);
        reserve(i, 8);
    }
    for (let i = 0; i < 8; i++) {
        reserve(8, size - 1 - i);
        reserve(size - 1 - i, 8);
    }
    reserve(size - 8, 8);
    if (version >= 7) {
        for (let i = 0; i < 6; i++)
            for (let j = 0; j < 3; j++) {
                reserve(i, size - 11 + j);
                reserve(size - 11 + j, i);
            }
    }
    return { matrix, reserved };
}

/// 依据保留位图绘制 finder/timing/alignment 与恒暗模块（掩码不作用于功能图形）。
function drawFunctionPatterns(matrix, reserved, size) {
    const finderPattern = [
        [1, 1, 1, 1, 1, 1, 1],
        [1, 0, 0, 0, 0, 0, 1],
        [1, 0, 1, 1, 1, 0, 1],
        [1, 0, 1, 1, 1, 0, 1],
        [1, 0, 1, 1, 1, 0, 1],
        [1, 0, 0, 0, 0, 0, 1],
        [1, 1, 1, 1, 1, 1, 1],
    ];
    const stamp = (row, col, pattern) => {
        for (let r = 0; r < pattern.length; r++)
            for (let c = 0; c < pattern.length; c++) {
                matrix[row + r][col + c] = pattern[r][c] === 1;
            }
    };
    stamp(0, 0, finderPattern);
    stamp(0, size - 7, finderPattern);
    stamp(size - 7, 0, finderPattern);
    for (let i = 8; i < size - 8; i++) {
        matrix[6][i] = i % 2 === 0;
        matrix[i][6] = i % 2 === 0;
    }
    const centers = alignmentCenters(size === 21 ? 1 : (size - 21) / 4 + 1);
    const alignmentPattern = [
        [1, 1, 1, 1, 1],
        [1, 0, 0, 0, 1],
        [1, 0, 1, 0, 1],
        [1, 0, 0, 0, 1],
        [1, 1, 1, 1, 1],
    ];
    for (const r of centers)
        for (const c of centers) {
            if ((r === 6 && c === 6) || (r === 6 && c === size - 7) || (r === size - 7 && c === 6)) continue;
            stamp(r - 2, c - 2, alignmentPattern);
        }
    matrix[size - 8][8] = true;
}

function alignmentCenters(version) {
    if (version === 1) return [];
    const table = {
        2: [6, 18],
        3: [6, 22],
        4: [6, 26],
        5: [6, 30],
        6: [6, 34],
        7: [6, 22, 38],
        8: [6, 24, 42],
        9: [6, 26, 46],
        10: [6, 28, 50],
        11: [6, 30, 54],
        12: [6, 32, 58],
    };
    return table[version];
}

/// 格式信息：ECC L(01) + 掩码号，BCH(15,5) 编码并异或掩码 0x5412。
function formatBits(mask) {
    const data = (0b01 << 3) | mask;
    let rem = data << 10;
    const gen = 0b10100110111;
    for (let i = 14; i >= 10; i--) if ((rem >> i) & 1) rem ^= gen << (i - 10);
    const value = ((data << 10) | rem) ^ 0b101010000010010;
    const bits = [];
    for (let i = 14; i >= 0; i--) bits.push((value >> i) & 1);
    return bits;
}

/// 版本信息（v7+）：BCH(18,6)。
function versionBits(version) {
    let rem = version << 12;
    const gen = 0b1111100100101;
    for (let i = 17; i >= 12; i--) if ((rem >> i) & 1) rem ^= gen << (i - 12);
    const value = (version << 12) | rem;
    const bits = [];
    for (let i = 17; i >= 0; i--) bits.push((value >> i) & 1);
    return bits;
}

/// 掩码函数（标准 8 种）。
const MASKS = [
    (r, c) => (r + c) % 2 === 0,
    (r, _c) => r % 2 === 0,
    (_r, c) => c % 3 === 0,
    (r, c) => (r + c) % 3 === 0,
    (r, c) => (Math.floor(r / 2) + Math.floor(c / 3)) % 2 === 0,
    (r, c) => ((r * c) % 2) + ((r * c) % 3) === 0,
    (r, c) => (((r * c) % 2) + ((r * c) % 3)) % 2 === 0,
    (r, c) => (((r + c) % 2) + ((r * c) % 3)) % 2 === 0,
];

/// 把位流沿两列宽的蛇形路径放入非功能模块（自右向左）。
function placeBits(matrix, reserved, size, bits, remainderBits) {
    const total = bits.length + remainderBits;
    let index = 0;
    const bitFor = i => (i < bits.length ? bits[i] : 0);
    let upward = true;
    for (let col = size - 1; col > 0; col -= 2) {
        if (col === 6) col--;
        for (let step = 0; step < size; step++) {
            const row = upward ? size - 1 - step : step;
            for (const c of [col, col - 1]) {
                if (reserved[row][c]) continue;
                const dark = index < total ? bitFor(index) === 1 : false;
                matrix[row][c] = dark;
                index++;
            }
        }
        upward = !upward;
    }
}

/// 应用掩码到非功能模块（先记录功能位，再统一翻转数据位）。
function applyMask(matrix, reserved, size, maskFn) {
    for (let row = 0; row < size; row++) {
        for (let col = 0; col < size; col++) {
            if (reserved[row][col]) continue;
            if (maskFn(row, col)) matrix[row][col] = !matrix[row][col];
        }
    }
}

/// 写入 format 信息（两份）与版本信息。
function writeFormatAndVersion(matrix, size, version, mask) {
    const bits = formatBits(mask);
    // 第一份：左上角。
    const place1 = [
        [8, 0],
        [8, 1],
        [8, 2],
        [8, 3],
        [8, 4],
        [8, 5],
        [8, 7],
        [8, 8],
        [7, 8],
        [5, 8],
        [4, 8],
        [3, 8],
        [2, 8],
        [1, 8],
        [0, 8],
    ];
    place1.forEach(([r, c], i) => {
        matrix[r][c] = bits[i] === 1;
    });
    // 第二份：右上 + 左下，位序与第一份相反（标准 §8.9）：bit0..7 沿列自下而上，
    // bit8..14 沿行自右向左。按 bits[k++] 顺序照抄会把这一份写成位序颠倒——第一份
    // 仍可读，但第二份 15 位里有 6 位是错的，靠合并两份冗余的解码器会受影响。
    for (let i = 0; i < 8; i++) matrix[8][size - 1 - i] = bits[14 - i] === 1;
    for (let i = 0; i < 7; i++) matrix[size - 1 - i][8] = bits[i] === 1;
    if (version >= 7) {
        // 版本信息是两块 6×3 区域，每块写**同一组** 18 位；顺序是低位在前（bit0 落在
        // 区块左上角），写成高位在前解码器会直接判废——这是 v7/v8 扫不出来的真因。
        const vbits = versionBits(version);
        for (let i = 0; i < 18; i++) {
            const bit = vbits[17 - i] === 1;
            const row = Math.floor(i / 3);
            const col = size - 11 + (i % 3);
            matrix[row][col] = bit;
            matrix[col][row] = bit;
        }
    }
}

/// 主入口：文本（UTF-8）→ 布尔矩阵（自动版本与掩码，选惩罚分最低者）。
export function encodeQr(text) {
    const bytes = [...new TextEncoder().encode(text)];
    const version = pickVersion(bytes.length);
    const { codewords, remainderBits } = assembleCodewords(version, bytes);
    const size = 21 + (version - 1) * 4;
    const bitStream = [];
    for (const word of codewords) for (let i = 7; i >= 0; i--) bitStream.push((word >> i) & 1);

    let best = null;
    for (let mask = 0; mask < 8; mask++) {
        const { matrix, reserved } = buildMatrix(version);
        placeBits(matrix, reserved, size, bitStream, remainderBits);
        drawFunctionPatterns(matrix, reserved, size);
        applyMask(matrix, reserved, size, MASKS[mask]);
        writeFormatAndVersion(matrix, size, version, mask);
        const penalty = maskPenalty(matrix, size);
        if (best === null || penalty < best.penalty) best = { matrix, penalty };
    }
    return { version, size, matrix: best.matrix, codewords };
}

/// 标准惩罚分（N1-N4 简化实现，仅用于掩码择优）。
function maskPenalty(matrix, size) {
    let penalty = 0;
    // 规则 1：行/列连续同色 ≥5。
    for (let axis = 0; axis < 2; axis++) {
        for (let i = 0; i < size; i++) {
            let run = 1;
            for (let j = 1; j <= size; j++) {
                const current = j < size ? (axis === 0 ? matrix[i][j] : matrix[j][i]) : null;
                const previous = axis === 0 ? matrix[i][j - 1] : matrix[j - 1][i];
                if (current !== null && current === previous) run++;
                else {
                    if (run >= 5) penalty += 3 + (run - 5);
                    run = 1;
                }
            }
        }
    }
    // 规则 3：1011101 两侧各 4 亮模块（简化为模式计数）。
    const pattern = [true, false, true, true, true, false, true];
    for (let row = 0; row < size; row++)
        for (let col = 0; col <= size - 7; col++) {
            if (pattern.every((p, i) => matrix[row][col + i] === p)) penalty += 40;
            if (pattern.every((p, i) => matrix[col + i][row] === p)) penalty += 40;
        }
    // 规则 4：暗模块比例偏离 50%。
    let dark = 0;
    for (const row of matrix) for (const cell of row) if (cell) dark++;
    const percent = (dark * 100) / (size * size);
    penalty += Math.floor(Math.abs(percent - 50) / 5) * 10;
    return penalty;
}
