'use strict';
/*
 * 红果 Android v5 播放签名（协议 v04.10.03 / openhongguo 模拟器布局）。
 * 从 HongguoV5.java 逐字节移植，算法、常量与 Java 版同源。
 * 纯 Node 实现，不依赖任何 so / 外部服务，供桌面端离线取址。
 *
 * 移植要点：Java int 是 32 位有符号，所有运算用 |0 / >>> 0 复现；
 * byte[] 用 Buffer，取字节一律 & 255 还原成无符号再运算。
 */

const crypto = require('crypto');

// ---------------- 基础工具 ----------------
const hex = s => Buffer.from(s, 'hex');
const hexText = d => Buffer.from(d).toString('hex');
const md5 = d => crypto.createHash('md5').update(Buffer.from(d)).digest();
const concat = (...parts) => Buffer.concat(parts.map(p => Buffer.from(p)));
const reverse = d => { const o = Buffer.from(d); /* reverse in place */ for (let i = 0, j = o.length - 1; i < j; i++, j--) { const t = o[i]; o[i] = o[j]; o[j] = t; } return o; };
const rol = (v, b) => { v |= 0; b &= 31; return ((v << b) | (v >>> (32 - b))) | 0; };
const ror = (v, b) => rol(v, (32 - (b & 31)) & 31);
const le32 = v => { const b = Buffer.alloc(4); b.writeUInt32LE(v >>> 0, 0); return b; };
const be32 = v => { const b = Buffer.alloc(4); b.writeUInt32BE(v >>> 0, 0); return b; };
const le64 = v => { const b = Buffer.alloc(8); b.writeBigUInt64LE(BigInt.asUintN(64, BigInt(v)), 0); return b; };
const i32 = (d, at) => (((d[at] & 255) << 24) | ((d[at + 1] & 255) << 16) | ((d[at + 2] & 255) << 8) | (d[at + 3] & 255)) | 0;
const i32le = (d, at) => ((d[at] & 255) | ((d[at + 1] & 255) << 8) | ((d[at + 2] & 255) << 16) | ((d[at + 3] & 255) << 24)) | 0;
const i64le = (d, at) => { let v = 0n; for (let i = 7; i >= 0; i--) v = (v << 8n) | BigInt(d[at + i] & 255); return v; };
const xorKey = (data, key) => { const o = Buffer.alloc(data.length); for (let i = 0; i < data.length; i++) o[i] = (data[i] ^ key[i % key.length]) & 255; return o; };
const slice = (d, from, to) => Buffer.from(d.subarray(from, to));

// ---------------- 常量 ----------------
const MAGIC = hex('2d4b4fca49750d433fb5ae2c226dcc56');
const LICENSE = '646637794';
const SIGN_KEY = hex('b23c2a470a20d105dc3f8c4438f8272ed46d6c89ffdcdedd5108698d26e9489d');
const OHG_MAGIC = hex('f7e85ffad7d7dc3bd62ac87057cf6118');
const OHG_LICENSE = 'AXYQOS6n2m60x1fVZHIrH3iol';
const OHG_SIGN_KEY = hex('8ebdfa3806ecc5cee79423e6029ed82540bc2218bb7eaef71cb691f7aa8aa2f5');
const OHG_FLAGS = hex('0000000000000000');
const VEYRA_FLAGS = hex('4480000000000000');
const OHG_STATUS = 369;
const OHG_JSON = '{"cmr":16777216,"cmr2":16777216,"un_h":2398682137,"vpn":0,"sts":27,"kd":0,"fkd":1963693275,"pd":1442983616,"lp":"2|520830913092|521433182354|2078052786776|1081701896","fl":"0|0|2523408538|2586339478|997724116|0|0|0|0|606600138","dyn":"","do":0,"tk":true}';
const VEYRA_JSON = '{"cmr":16777216,"cmr2":16777216,"un_h":11,"vpn":0,"kd":0,"dyn":"","do":1,"tk":true}';
const LAYOUT_VEYRA = 1, LAYOUT_OPEN_EMULATOR = 2;

const SBOX_HEX =
  '53290fe9e51f316f90f74a7e034d367784ab49237cd0135cdc632c322fd3be0e2624a417ecd9151a7ff64f60730a87f9445ec6ada2f865d22b696c4188f24c0d' +
  'f37b75510b939f6bc2fe6883e68bc8c722181ba0bdb08c9871b50c9a16b46eea8eed20ba4b8a14e0fcf1468dbbef05a93e5a9d7dcf06898635c1fd99f5de287a' +
  '80c594daaab19b6279fbd75070cb52eb2555c456e39e7839853874e2f0013ac0b64742d8ca10e4b79c955de8b843ce4ed464a6a72ed508091c92e7b3eedd1e1d' +
  'd12afac321618fa3d65f9167c982f43d66a53c6a1997585b346dbf9672ff37cdbc073b2dae11453304df00815476b2a13fccdb30b957a8acafe1274002485912' +
  '38922563e36406d37a24100b7902a028044e218453c2a399199c9d13dc40c55ba67e502273850ebdc1a2e2188b8f2d9e3cb909b8c46a2a9f4a6dd93007eafa65' +
  'b7b3a881aa908cc74f0ad76bbbb58617c37012ca05a469fd44e62eecf1e4272ce860c0ae5eadf99b20d8f0234174006f3f110d7657d01645d4eff8f71471cbfe' +
  '1cb2f52648727bf3c9de55153e031b4d61757db63dbf7782eeafe9018a8891362fb14759ac32bab03b349aeb5a377c5156be4c8dfbe13a684bda39cf836697c8' +
  '94545fe0f2491acea9fc6252f4ff1e0fe72bd2df6e67a7f635e5bcc6d1a5dd951d89960887a18eb40c785cdb1f80ed42299333ab98cdd67f316cd54346585dcc' +
  'd759fb722789b08807cc0fda293f7e5e1819bb0353517020b31d3d00374952bea2c421e862040a9ec892a05b266b7a0d0cc316f483b81af39715657ffe32ad8d' +
  'e0c13077646035236ee5363e5f900e9a7cf850a81cd9960b6df73317226f99eaa6fff15cec34acb98246639b918ab2851466a7cdfc4ad1b52c2ae95a58d3734e' +
  '47ddd5b7560193f644ef9c408b7dee39b4d6aabf4de761e3252d4c7ba3843187745d55e6a5db05d42b45caed43c0c5d0b64bfa9d94a4a9d8f2f0e1a108dcfd28' +
  '8fd2bc1fc7bd675412138169cb09249875ba3b68cfb11180afae104fc9789571c6dfce02413886796ae21e3c488cc21b9f423a066c2eabf98e2fdeeb5776e4f5' +
  'd09a515ba58cbbab3e37b09fd4f6d9244df80512e84cd7956be301cf64f1429d58577cc241f3a2c655144f81aaf95a4e108da894b38970561ae9002619fbbac9' +
  '1fa922ed202bfc62cb08e0de2a7f3631435f8b47c8a3c563b4db4071ce74c46da6fa696a9e282d1e825d663b93bfd56c48dce1884bb10fccea063929f746443f' +
  'd830a4232e53da21a1f2d1bdfebc3a02c10a1b8ad31d04fd616590d272ac737e98eb33af60528716bee78ec0ee8699031177277d9cff32542c67caf5f4459168' +
  '1335ae0e178f3409a7803db83892dde5b9b7f0c750e24aef077badd678a09b850b84ec1597e4963cb5e675df1c0d6fb618496ecd76c35c798325590c2fb27a5e';
const SBOX = hex(SBOX_HEX);

const HASH_TABLE = [
  0xebb64faf, 0x07aadcc2, 0xcf3187bf, 0xe01138ff, 0x6d0bfcff, 0x5a30a3be, 0xb41ad638, 0x34180eb8,
  0xf233eb6f, 0xb1a584cc, 0xccc30dc7, 0x47d1db51, 0xd55653de, 0x70a84fa1, 0x57473c12, 0xf76f0288,
  0x2c077f0a, 0xda0dcad0, 0xfbb86f6c, 0xfdc4cf00, 0x688a020d, 0xe676c6a6, 0x8cd6338b, 0x1a3c8d0e,
  0xcce8b06b, 0x6ad0ed0b, 0xa0522717, 0xdc71ac83, 0x2285db71, 0xd5b4dda6, 0x736f8650, 0x6560306c,
  0x617ce2a6, 0xe423417e, 0x0a40e143, 0x544e4032, 0x88dffb2a, 0x716c1ae0, 0x4c467a88, 0x05b23bb3,
  0xe1d0b866, 0xbaa3dcb8, 0xae3374d3, 0xc3381a50, 0x1702f75b, 0xfe6da368, 0xf0b4cf48, 0x4e0ffbb8,
  0x72aad10d, 0x26c53a3d, 0xf2bce0f6, 0xb4557581, 0x4a257fdd, 0x8c3182a2, 0xab0b3b86, 0x3d5dfb14,
  0x4f103634, 0xd37b52d7, 0x444eff16, 0xeb0a33d1, 0x6ca86f6e, 0x00284ba7, 0x08387cfa, 0x5fb37586,
];
const AES_CON = [[2,0,3,1],[1,3,2,0],[3,2,1,0],[2,3,1,0]];
const AES_ORDER = [
  [0,9,14,15,4,13,2,7,8,1,6,3,12,5,10,11],
  [0,9,14,11,4,13,2,3,8,1,6,15,12,5,10,7],
  [0,9,14,3,4,13,2,15,8,1,6,11,12,5,10,7],
  [0,9,14,15,4,13,2,3,8,1,6,11,12,5,10,7],
];
const AES_INITIAL = [0xbbb5de72, 0xd4638d5b, 0x92a5f73b, 0x89f8a1c9];
const AES_WIRE = [6,5,3,4,2,7,1,0];
const AES_COMPACT = [1,7,3,6,2,0,4,5];

// ---------------- SM3 ----------------
const SM3_IV = [0x7380166f,0x4914b2b9,0x172442d7,0xda8a0600,0xa96f30bc,0x163138aa,0xe38dee4d,0xb0fb0e4e];
const p0 = x => (x ^ rol(x,9) ^ rol(x,17)) | 0;
const p1 = x => (x ^ rol(x,15) ^ rol(x,23)) | 0;
function sm3(input) {
  input = Buffer.from(input);
  const total = Math.floor((input.length + 9 + 63) / 64) * 64;
  const message = Buffer.alloc(total);
  input.copy(message, 0);
  message[input.length] = 0x80;
  const bits = BigInt(input.length) * 8n;
  for (let i = 0; i < 8; i++) message[total - 1 - i] = Number((bits >> BigInt(8 * i)) & 255n);
  const v = SM3_IV.slice();
  const w = new Int32Array(68), w1 = new Int32Array(64);
  for (let off = 0; off < total; off += 64) {
    for (let i = 0; i < 16; i++) w[i] = i32(message, off + i * 4);
    for (let i = 16; i < 68; i++) w[i] = (p1((w[i-16] ^ w[i-9] ^ rol(w[i-3],15)) | 0) ^ rol(w[i-13],7) ^ w[i-6]) | 0;
    for (let i = 0; i < 64; i++) w1[i] = (w[i] ^ w[i+4]) | 0;
    let a=v[0],b=v[1],c=v[2],d=v[3],e=v[4],f=v[5],g=v[6],h=v[7];
    for (let j = 0; j < 64; j++) {
      const t = j < 16 ? 0x79cc4519 : 0x7a879d8a;
      const ss1 = rol((rol(a,12) + e + rol(t,j)) | 0, 7);
      const ss2 = (ss1 ^ rol(a,12)) | 0;
      const ff = j < 16 ? (a^b^c) : ((a&b)|(a&c)|(b&c));
      const gg = j < 16 ? (e^f^g) : ((e&f)|(~e&g));
      const tt1 = (ff + d + ss2 + w1[j]) | 0;
      const tt2 = (gg + h + ss1 + w[j]) | 0;
      d=c; c=rol(b,9); b=a; a=tt1; h=g; g=rol(f,19); f=e; e=p0(tt2);
    }
    v[0]=(v[0]^a)|0; v[1]=(v[1]^b)|0; v[2]=(v[2]^c)|0; v[3]=(v[3]^d)|0;
    v[4]=(v[4]^e)|0; v[5]=(v[5]^f)|0; v[6]=(v[6]^g)|0; v[7]=(v[7]^h)|0;
  }
  const out = Buffer.alloc(32);
  for (let i = 0; i < 8; i++) out.writeUInt32BE(v[i] >>> 0, i * 4);
  return out;
}

// ---------------- hashF13 ----------------
function getIv(initial, data) {
  let value = initial | 0;
  for (let i = 0; i < data.length; i++) {
    const item = data[i] & 255;
    if ((i & 1) === 0) value = ((value >>> 4) ^ value ^ (value << 6) ^ item) | 0;
    else value = ~(((value >>> 7) ^ value ^ (item | (value << 12))) | 0);
  }
  return value | 0;
}
const iv = (query, body, ts) => getIv(getIv(getIv(0x20230928, query), body), le32(ts));
function branch(queryStr, body, ts) {
  const low = iv(sm3(Buffer.from(queryStr, 'utf8')), body == null ? Buffer.alloc(16) : md5(body), ts) & 15;
  return low === 12 ? 0 : 1;
}
function sumMd5(data) {
  let check = 0x20220420;
  for (let i = 0; i < 12; i++) {
    const temp = (check >>> ((i & 1) === 0 ? 3 : 5)) ^ check;
    if ((i & 1) === 0) check = ((data[i] & 255) ^ (check << 7)) | 0;
    else check = (~(((data[i] & 255) | (check << 11)) | 0)) | 0;
    check = (check ^ temp) | 0;
  }
  return (((check | 4) ^ 0x1000000) | 0);
}
function hashF13(query, body, ts) {
  const ivv = iv(query, body, ts);
  const seedBase = 0x9d4a97c2;
  const count = (seedBase + ts) | 0;
  const table = new Int32Array(64);
  for (let i = 0; i < 64; i++) table[i] = ror(HASH_TABLE[i], (count + 1) & 255);
  const shift = (count + 2) & 7;
  const pads = [0xfa,0x45,0x61,0xd7];
  const pad = Buffer.alloc(4);
  for (let i = 0; i < 4; i++) pad[i] = ((pads[i] | (pads[i] << 8)) >> shift) & 255;
  const data = concat(query, body, le32(ts), pad, hex('00000000000001a0'));
  const words = data.length / 4;
  const di = new Int32Array(words + 112);
  for (let i = 0; i < words; i++) di[i] = i32(data, i * 4);
  for (let i = 0; i < 112; i++) {
    const x = di[i+1], y = di[i+14];
    di[words+i] = (di[i] + di[i+9] + (rol(x,14) ^ rol(x,25) ^ (x >>> 3)) + (rol(y,13) ^ rol(y,15) ^ (y >>> 10))) | 0;
  }
  const initial = [0x7aba4fc8, 0x67166507, 0x6403fa00, 0x340f512f, 984304912|0, 3005047866|0, 2874125293|0, 2152413264|0];
  for (let i = 0; i < 8; i++) initial[i] = ror(initial[i], count);
  const chosen = [96,1,3,4,0,6,5,2,0,7,7];
  const state = [];
  for (const val of initial) state.push(val | 0);
  for (let i = 0; i < chosen[0]; i++) {
    const base = seedBase + i;
    const n1 = (((state[chosen[3]] ^ state[chosen[4]]) & state[chosen[1]]) ^ state[chosen[3]]) | 0;
    const n2 = (rol(state[chosen[1]],26) ^ rol(state[chosen[1]],21) ^ rol(state[chosen[1]],7)) | 0;
    const n4 = (di[base & 127] + n1 + n2 + table[base & 63] + state[chosen[5]]) | 0;
    const n5 = (rol(state[chosen[2]],30) ^ rol(state[chosen[2]],19) ^ rol(state[chosen[2]],10)) | 0;
    const n6 = ((state[chosen[2]] & state[chosen[6]]) | ((state[chosen[2]] | state[chosen[6]]) & state[chosen[7]])) | 0;
    const moved = state[chosen[9]];
    state.splice(0, 0, state.splice(chosen[9], 1)[0]);
    state[chosen[10]] = (n5 + n6 + n4) | 0;
    state[chosen[8]] = (moved + n4) | 0;
  }
  const ret = Buffer.alloc(32);
  for (let i = 0; i < 8; i++) ret.writeUInt32BE((state[i] + initial[i]) >>> 0, i * 4);
  const folded = Buffer.alloc(16);
  for (let i = 0; i < 16; i++) folded[i] = (ret[i] ^ ret[i+16]) & 255;
  const out = Buffer.alloc(20);
  folded.copy(out, 0, 0, 16);
  out.writeUInt32LE((sumMd5(folded) | 0x20) >>> 0, 16);
  return out;
}

// ---------------- 自研 AES 变体 ----------------
class Cipher {
  constructor(key, ts) {
    const word = ts & 3;
    this.box = new Int32Array(256);
    for (let i = 0; i < 256; i++) this.box[i] = SBOX[word * 256 + i] & 255;
    this.con = AES_CON[word];
    this.order = AES_ORDER[word];
    const initial = AES_INITIAL[word];
    const seed = le32(initial);
    const expanded = new Int32Array(48);
    for (let i = 0; i < 16; i++) expanded[i] = (seed[i % 4] ^ key[i]) & 255;
    let rounds = 8;
    for (let i = 4; i < 12; i++) {
      const at = 4 * (i - 1);
      let a = expanded[at], b = expanded[at+1], c = expanded[at+2], d = expanded[at+3];
      if ((i & 3) === 0) {
        const swap = ((initial >>> (rounds & 24)) ^ this.box[b]) & 255;
        b = this.box[c]; c = this.box[d]; d = this.box[a]; a = swap;
      }
      rounds += 2;
      expanded[at+4] = a ^ expanded[at-12];
      expanded[at+5] = b ^ expanded[at-11];
      expanded[at+6] = c ^ expanded[at-10];
      expanded[at+7] = d ^ expanded[at-9];
    }
    this.keys = [];
    for (let i = 0; i < 12; i++) this.keys.push([expanded[i*4], expanded[i*4+1], expanded[i*4+2], expanded[i*4+3]]);
  }
  _xt(v) { return ((v << 1) ^ ((v & 128) !== 0 ? 0x1b : 0)) & 255; }
  _addCon(rows, offset) {
    for (let i = 0; i < 4; i++) for (let j = 0; j < 4; j++) rows[i][j] ^= this.keys[offset+i][this.con[j]];
  }
  block(value) {
    const rows = [[],[],[],[]];
    for (let i = 0; i < 4; i++) for (let j = 0; j < 4; j++) rows[i][j] = value[i*4+j] & 255;
    this._addCon(rows, 0);
    for (let round = 1; round <= 2; round++) {
      for (let i = 0; i < 4; i++) for (let j = 0; j < 4; j++) rows[i][j] = this.box[rows[i][j]];
      const before = rows.map(r => r.slice());
      for (let i = 0; i < 4; i++) rows[i] = before[this.con[i]].slice();
      const flat = [];
      for (let i = 0; i < 4; i++) for (let j = 0; j < 4; j++) flat.push(rows[i][j]);
      for (let i = 0; i < 16; i++) rows[(i/4)|0][i%4] = flat[this.order[i]];
      if (round === 1) {
        for (let i = 0; i < 4; i++) { const old = rows[i].slice(); for (let j = 0; j < 4; j++) rows[i][j] = old[this.con[j]]; }
        for (let i = 0; i < 4; i++) {
          const t = rows[0][i] ^ rows[1][i] ^ rows[2][i] ^ rows[3][i];
          const head = rows[0][i];
          rows[0][i] ^= t ^ this._xt(rows[0][i] ^ rows[1][i]);
          rows[1][i] ^= t ^ this._xt(rows[1][i] ^ rows[2][i]);
          rows[2][i] ^= t ^ this._xt(rows[2][i] ^ rows[3][i]);
          rows[3][i] ^= t ^ this._xt(rows[3][i] ^ head);
        }
      }
      this._addCon(rows, round * 4);
    }
    const out = Buffer.alloc(16);
    for (let i = 0; i < 4; i++) for (let j = 0; j < 4; j++) out[i*4+j] = (rows[i][j] ^ this.keys[4+i][j]) & 255;
    return out;
  }
  encrypt(source, iv) {
    const plain = Buffer.alloc(32);
    for (let i = 0; i < 31; i++) for (let j = 0; j < 8; j++) {
      const bit = ((source[i*8+j] & 255) >>> AES_WIRE[j]) & 1;
      plain[i] = (plain[i] & 255) | (bit << AES_COMPACT[j]);
    }
    plain[31] = 1;
    const first = this.block(xorKey(slice(plain,0,16), iv));
    const second = this.block(xorKey(slice(plain,16,32), first));
    const key = concat(first, second);
    const out = Buffer.from(source);
    for (let i = 0; i < 31; i++) for (let j = 0; j < 8; j++) {
      const at = i*8+j;
      const bit = ((key[i] & 255) >>> AES_COMPACT[j]) & 1;
      out[at] = ((out[at] & ~(1 << AES_WIRE[j])) | (bit << AES_WIRE[j])) & 255;
    }
    return concat(Buffer.from([key[31]]), out);
  }
}

// ---------------- 字节混淆 ----------------
function xmxor(data, key) {
  const size = data.length;
  const encoded = new Int32Array(size);
  for (let i = 0; i < size; i++) {
    const at = (i * 4) & 28;
    const d0 = key[at] & 255, d1 = key[at+1] & 255;
    const value = data[i] & 255;
    let mixed = ((((value << 4) | (value >>> 4)) & 255) + d0) & 255;
    mixed = ((~mixed) ^ d1) & 255;
    mixed = ((((mixed & 255) << 3) | ((mixed & 255) >>> 5)) & 255);
    mixed = ((mixed + d1) & 255);
    mixed = ((mixed ^ d0) & 255);
    encoded[size - i - 1] = (~mixed) & 255;
  }
  const last = encoded[size-1] ^ encoded[size-2];
  const first = encoded[0];
  encoded[0] = ((~last) + first) & 255;
  encoded[1] = ((encoded[0] ^ encoded[size-1] ^ 254) + encoded[1]) & 255;
  encoded[2] = (encoded[2] + ((last - first) ^ (((encoded[1] << 3) | (encoded[1] >>> 5)) & 255) ^ 2)) & 255;
  for (let i = 0; i < size - 4; i++) {
    const temp = ((((encoded[i+2] << 3) | (encoded[i+2] >>> 5)) & 255) ^ encoded[i+1] ^ (i+3)) & 255;
    encoded[i+3] = ((~temp) + encoded[i+3]) & 255;
  }
  encoded[size-1] = encoded[size-1] ^ encoded[size-2];
  let sum = 0;
  for (let i = 1; i < size; i++) sum += encoded[i];
  encoded[0] = ((encoded[0] ^ encoded[1]) + sum) & 255;
  const out = Buffer.alloc(size);
  for (let i = 0; i < size; i++) out[i] = encoded[i] & 255;
  return out;
}

// ---------------- protobuf ----------------
function varint(value) {
  const out = [];
  let remaining = BigInt.asUintN(64, BigInt(value));
  while (remaining > 127n) { out.push(Number((remaining & 127n) | 128n)); remaining >>= 7n; }
  out.push(Number(remaining));
  return Buffer.from(out);
}
class Proto {
  constructor() { this.parts = []; }
  sint(tag, value) {
    this.parts.push(varint(BigInt(tag) << 3n));
    const v = BigInt(value);
    this.parts.push(varint(v < 0n ? (-v * 2n - 1n) : (v * 2n)));
    return this;
  }
  text(tag, value) { if (value == null || value === '') return this; return this.bytes(tag, Buffer.from(String(value), 'utf8')); }
  f32(tag, value) {
    this.parts.push(varint((BigInt(tag) << 3n) | 5n));
    const b = Buffer.alloc(4); b.writeFloatLE(value, 0); this.parts.push(b);
    return this;
  }
  bytes(tag, value) {
    if (value == null || value.length === 0) return this;
    this.parts.push(varint((BigInt(tag) << 3n) | 2n));
    this.parts.push(varint(value.length));
    this.parts.push(Buffer.from(value));
    return this;
  }
  empty(tag) { this.parts.push(varint((BigInt(tag) << 3n) | 2n)); this.parts.push(varint(0)); return this; }
  done() { return concat(...this.parts); }
}

// ---------------- Helios ----------------
function helios(ts, random, license = LICENSE) {
  const ascii = Buffer.from(hexText(md5(concat(le32(random), Buffer.from('8662','utf8')))), 'ascii');
  const w0 = i64le(ascii,0), w1 = i64le(ascii,8), w2 = i64le(ascii,16), w3 = i64le(ascii,24);
  const MASK = (1n << 64n) - 1n;
  const rotR64 = (v,n) => ((v >> BigInt(n)) | (v << BigInt(64-n))) & MASK;
  const table = [w0];
  const queue = [w2, w3];
  let b0 = w0, b8 = w1;
  for (let i = 0; i < 34; i++) {
    let x8 = (((rotR64(b8,8) + b0) & MASK) ^ BigInt(i)) & MASK;
    queue.push(x8);
    x8 = x8 ^ rotR64(b0,61);
    table.push(x8);
    b0 = x8;
    b8 = queue.shift();
  }
  const text = Buffer.from(`${ts}-${license}-8662`, 'ascii');
  const padding = 16 - (text.length % 16);
  const data = Buffer.alloc(text.length + padding);
  text.copy(data, 0);
  for (let i = text.length; i < data.length; i++) data[i] = padding;
  const chunks = [le32(random)];
  for (let at = 0; at < data.length; at += 16) {
    let a = i64le(data,at), b = i64le(data,at+8);
    for (let i = 0; i < 34; i++) {
      b = (table[i] ^ (a + rotR64(b,8))) & MASK;
      a = (b ^ rotR64(a,61)) & MASK;
    }
    chunks.push(le64(a), le64(b));
  }
  return concat(...chunks).toString('base64');
}

// ---------------- openhongguo f13V5 摘要 ----------------
function openVariant(querySm3, bodyMd5, ts) { return getIv(getIv(getIv(0x20230928, querySm3), bodyMd5), le32(ts)) & 15; }
function openDigestSupported(query, body, ts) {
  const v = openVariant(sm3(Buffer.from(query,'utf8')), body == null ? Buffer.alloc(16) : md5(body), ts);
  return v === 5 || v === 12;
}
function openTail(head) {
  let h = 0x20220420;
  for (let i = 0; i < 8; i++) {
    const cb = head[i] & 255;
    if ((i & 1) === 0) h = (h << 7) ^ cb ^ (h >>> 3) ^ h;
    else h = ~(((h << 11) | cb) ^ (h >>> 5) ^ h);
    h |= 0;
  }
  const out = le32(h);
  out[0] &= 0xdb;
  out[3] ^= 1;
  return out;
}
const OPEN_IV=[0x79e0f2fb,0xc8b52570,0xebc2f8cd,0x7c104d93];
const OPEN_FINAL=[0x19be4866,0xe85986b4,0xe19b326e,0x71d1d7d4];
const OPEN_PAD=hex('8496779dd4150bf8');
const OPEN_K=[
  0xa7aefe20,0x7149f1d6,0x47e4ca07,0xe9b58f67,0x93b924de,0xc614d0f5,0x38afe0ef,0xb2bbad73,
  0xe24444c3,0x9d3aec9b,0xdf7b37e4,0xd8b16d40,0xf8ac31b8,0x76b9a90b,0x31d833ee,0x953fce64,
  0x6a6b2b48,0x8c138276,0x6d24a010,0x18da124b,0xbbeb82ee,0x39f7ea56,0x149f4fe1,0x229946bc,
  0x0327f309,0xf4f50e66,0x62d569aa,0x78419f92,0x4db088a7,0x7430a018,0xf31d88f4,0x2f4ed651,
  0x9b13fe59,0x45c5910d,0x374bf0ec,0xd5a5b69e,0xefaceb16,0x714f4811,0x4c98233b,0xc9e6e7b1,
  0xd0623b3f,0xdf5e4f6f,0xccb31244,0xaddab856,0x6faf9c9e,0x62804e10,0x6fa7e29d,0x7e429d51,
  0xcdb31e01,0xb339e419,0xe497a8a3,0xebeca6bc,0x1746cd57,0xfbf4f54a,0xd5ea2a8b,0xb4f02ed2,
  0x0512b192,0xefad4d29,0xd59bec05,0x2a1436e2,0xfaea73c1,0x1ebdbae8,0x8ff257bd,0x2d59351d,
];
const OPEN_ORDER=[
  0,1,2,3,4,5,6,7,8,9,10,11,12,13,14,15,
  0,10,5,14,3,4,15,13,6,1,12,8,9,7,11,2,
  8,10,3,1,14,3,7,2,5,0,13,9,11,4,15,12,
  8,9,15,10,2,6,5,13,13,1,7,3,11,14,4,12,
];
const OPEN_SHIFT=[
  7,12,17,22,7,12,17,22,7,12,17,22,7,12,17,22,
  5,9,14,20,5,9,14,20,5,9,14,20,5,9,14,20,
  4,11,16,23,4,11,16,23,4,11,16,23,4,11,16,23,
  6,10,15,21,6,10,15,21,6,10,15,21,6,10,15,21,
];
function ror8(value, count) { const c = count & 7, v = value & 255; return ((v >>> c) | (v << (8 - c))) & 255; }
function openHeadMd5(querySm3, bodyMd5, ts) {
  const inb = Buffer.alloc(52);
  querySm3.copy(inb, 0, 0, 32); bodyMd5.copy(inb, 32, 0, 16); le32(ts).copy(inb, 48);
  const rot = (ts - 1) & 7;
  let pw0 = 0, pw1 = 0;
  for (let i = 0; i < 4; i++) { pw0 |= (ror8(OPEN_PAD[i], rot) & 255) << (8*i); pw1 |= (ror8(OPEN_PAD[4+i], rot) & 255) << (8*i); }
  const m = [
    i32le(inb,36), i32le(inb,32), pw0, i32le(inb,24),
    i32le(inb,40), i32le(inb,28), pw1, i32le(inb,44),
    i32le(inb,0), i32le(inb,4), i32le(inb,8), 0x1a0,
    i32le(inb,48), i32le(inb,16), i32le(inb,20), i32le(inb,12),
  ];
  const ivv = new Int32Array(4);
  for (let i = 0; i < 4; i++) ivv[i] = ror(OPEN_IV[i], (ts + 2) & 31);
  let a=ivv[0],b=ivv[1],c=ivv[2],d=ivv[3];
  for (let i = 0; i < 64; i++) {
    let f;
    const q = (i/16)|0;
    if (q===0) f = d ^ (b & (c ^ d));
    else if (q===1) f = c ^ (d & (b ^ c));
    else if (q===2) f = b ^ c ^ d;
    else f = c ^ (b | ~d);
    const k = ror(OPEN_K[i], (ts + 3 + q) & 31);
    const x = (a + f + m[OPEN_ORDER[i]] + k) | 0;
    const na=d, nb=(b + rol(x, OPEN_SHIFT[i]))|0, nc=b, nd=c;
    a=na;b=nb;c=nc;d=nd;
  }
  const state=[a,b,c,d];
  const out=Buffer.alloc(16);
  for (let i = 0; i < 4; i++) {
    const word = (((ivv[i] + state[i]) | 0) ^ ror(OPEN_FINAL[i], (ts+8)&31)) >>> 0;
    out.writeUInt32LE(word, i*4);
  }
  return out;
}
function openDigest(querySm3, bodyMd5, ts) {
  const variant = openVariant(querySm3, bodyMd5, ts);
  const head = variant === 5 ? openHeadMd5(querySm3, bodyMd5, ts) : slice(hashF13(querySm3, bodyMd5, ts), 0, 16);
  return concat(head, openTail(head));
}

// ---------------- Medusa ----------------
function openEmulatorDevice(deviceId, launchMillis) {
  const p = new Proto().sint(1,1).text(3,'8662').text(4,deviceId);
  for (let tag = 5; tag <= 40; tag++) {
    if (tag===5||tag===6||(tag>=11&&tag<=13)||tag===15||tag===22||(tag>=30&&tag<=37)) p.text(tag,'!notset!');
    else if ((tag>=7&&tag<=10)||tag===14||(tag>=23&&tag<=25)||tag===27||tag===29||tag===38) p.sint(tag,-999999);
    else if (tag>=16&&tag<=21) p.f32(tag,-999999);
    else if (tag===26||tag===28||tag===40) p.sint(tag,launchMillis);
  }
  return p.done();
}
function openEmulatorEnv(ts, deviceId, launchMillis) {
  return new Proto()
    .text(6,'v04.10.03.04-bugfix').sint(7,4321).text(8,'xiaomi_8662_64')
    .bytes(12, openEmulatorDevice(deviceId, launchMillis))
    .empty(13).text(14,'!notset!').sint(15,1234)
    .sint(18, ts + 766353820).sint(19, ts + 16).sint(20, ts - 1072050540)
    .done();
}
/* openhongguo 0.4.2 真机布局：2026-12 起服务端查签名设备风险标志，
   模拟器布局（flags 0800 + !notset! 信封）详情/播放一律 200 空正文。
   改走干净真机：flags 全零 + medusaV5DeviceBlock，机型/品牌/系统取自请求。 */
let medusaCount = 20 + (Date.now() % 100);
function openDeviceOf(identity) {
  const h = crypto.createHash('sha256').update(Buffer.concat([Buffer.from('medusa-device\0','utf8'), Buffer.from(String(identity.device_id),'utf8')])).digest();
  const pick = (i,n) => h.readUInt32LE(i*4) % n;
  const storage = [106.83,108.57,229.36,233.91,487.62][pick(0,5)] + pick(1,400)/1000;
  const memory = [5.37,7.42,11.18,15.07][pick(2,4)] + pick(3,90)/1000;
  const day = 24*3600*1000;
  return {
    appVersion: identity.version_name || '', model: identity.device_type || '',
    brand: identity.device_brand || '', osVersion: identity.os_version || '',
    installMillis: 1795440816000 - day - pick(4, 20*day),
    storage, storageFree: storage*(0.25+pick(5,500)/1000),
    memory, memoryFree: 0.35+pick(6,900)/1000,
  };
}
function openDeviceBlock(deviceId, d, launchMillis, nowMillis) {
  const str = (p,tag,v) => p.text(tag, v || '!notset!');
  const p = new Proto()
    .sint(1,1).text(3,'8662').text(4,deviceId).text(5,'!notset!').text(6,'!noperm!')
    .sint(7,-888888).sint(8,-888888).sint(9,2).sint(10,-888888)
    .text(11,'!notset!').text(12,'Asia/Shanghai,8').text(13,'zh_CN').sint(14,8)
    .f32(16,d.storage).f32(17,d.storageFree).f32(18,d.memory).f32(19,d.memoryFree)
    .f32(20,d.storage*2).f32(21,d.storageFree*2);
  str(p,22,d.osVersion);
  p.sint(23,60).sint(24,10).sint(25,d.installMillis).sint(26,launchMillis+540)
    .sint(27,d.installMillis).sint(28,nowMillis).sint(29,1);
  str(p,30,d.model); str(p,31,d.brand);
  p.text(32,'!notset!').text(33,'!notset!').text(34,'!notset!');
  str(p,35,d.brand);
  p.text(36,'!notset!').sint(38,3).sint(40,launchMillis);
  return p.done();
}
function openDeviceEnv(ts, deviceId, launchMillis, d, randField) {
  const uptime = Math.max(1, ts - Math.floor(launchMillis/1000));
  return new Proto()
    .sint(1,uptime)
    .text(6,'v04.10.03.04-bugfix').sint(7,4321).text(8,'xiaomi_8662_64')
    .bytes(12, openDeviceBlock(deviceId, d, launchMillis, ts*1000 + ((randField>>>0)%1000)))
    .empty(13).text(14, d.appVersion || '!notset!').sint(15,1234)
    .sint(18, ts + 766353820).sint(19, ts + 16).sint(20, ts - 1072050540)
    .done();
}

function b64(std) { return std ? buf => buf.toString('base64') : buf => buf.toString('base64url'); }

function medusa(url, body, ts, identity, nonce, randField, packedRand, processNonce, processStarted, layout) {
  const ohg = layout === LAYOUT_OPEN_EMULATOR;
  const magic = MAGIC;
  const signKey = SIGN_KEY;
  const license = LICENSE;
  const flags = ohg ? OHG_FLAGS : VEYRA_FLAGS;
  const query = url.substring(url.indexOf('?') + 1);
  const queryHash = sm3(Buffer.from(query, 'utf8'));
  const bodyHash = body == null ? Buffer.alloc(16) : md5(body);
  const digest = ohg ? openDigest(queryHash, bodyHash, ts) : hashF13(queryHash, bodyHash, ts);
  const version = identity.version_name;
  const deviceId = identity.device_id;
  const deviceType = identity.device_type;
  const osVersion = identity.os_version;
  const channel = identity.channel;
  let brand = identity.device_brand;
  if (!brand) brand = 'HONOR';
  const deviceToken = 'A' + processNonce;
  // Java 版这里用 RANDOM.nextInt()，但 OHG 布局 env/device 不用 envLaunch/envPid，
  // Veyra 布局会用到——对拍 Veyra 布局需要传固定值，这里用 processNonce 派生确定性值。
  const envLaunch = 100 + ((nonce >>> 0) % 21);
  const envPid = 10001 + ((packedRand >>> 0) % 2000);

  const deviceInfo = new Proto()
    .sint(1,1).sint(2,2).text(3,'8662').text(4,deviceId)
    .text(5,deviceToken).text(6,'!noperm!')
    .sint(7,-888888).sint(8,-888888).sint(9,3).sint(10,-888888)
    .text(11,'!notset!').text(12,'Asia/Shanghai,8').text(13,'zh_CN').sint(14,4)
    .f32(16,0).f32(17,0).f32(18,0).f32(19,0).f32(20,0).f32(21,0)
    .text(22,osVersion).sint(23,41).sint(24,36)
    .sint(25,processStarted).sint(26,processStarted).sint(27,processStarted)
    .sint(28, Date.now())
    .sint(29,-1)
    .text(30,deviceType).text(31,brand).text(32,deviceType).text(33,deviceType)
    .text(34,brand).text(35,brand).text(36,brand).sint(38,31)
    .done();

  const ohgDevice = ohg ? openDeviceOf(identity) : null;
  const env = ohg ? openDeviceEnv(ts, deviceId, processStarted, ohgDevice, randField) : new Proto()
    .sint(1,envLaunch).sint(2,247235599).sint(3,247235596).sint(5,7)
    .text(6,'v04.10.03.04-bugfix').sint(7,envPid).text(8,channel)
    .bytes(12,deviceInfo)
    .bytes(13, new Proto().sint(1,ts).sint(2,-2).sint(4,200).done())
    .text(14,version).done();

  const counters = ohg
    ? new Proto().sint(1,++medusaCount).sint(2,5).sint(3,694367).sint(5,694367).done()
    : new Proto().sint(1,305).sint(2,4).sint(3,694367).sint(5,1621072674).done();

  const message = new Proto()
    .bytes(1,magic).sint(2,5).sint(3, randField & 0xFFFFFFFF)
    .text(4,'8662').text(5,deviceId).text(6,license)
    .text(7, version)
    .text(8,'v04.10.03-ml-android').sint(9, 0x040a0300)
    .bytes(10,flags).sint(12,ts).bytes(13,digest)
    .bytes(14, slice(queryHash,0,6))
    .bytes(15,counters)
    .text(16, ohg ? '' : deviceToken)
    .sint(17,ts).text(20,'none').sint(21, ohg ? OHG_STATUS : 312)
    .bytes(23,env)
    .text(24, ohg ? OHG_JSON : VEYRA_JSON)
    .done();

  const keyHash = sm3(concat(signKey, le32(nonce>>>0), signKey));
  const high = (nonce >>> 16) & 255;
  const mixed = ((high << 11) | (nonce >>> 24)) ^ (high >>> 5) ^ high;
  const seed = le32((~mixed) >>> 0);
  let transformed = reverse(concat(flags, xmxor(message, keyHash)));
  for (let i = 0; i < transformed.length; i++) transformed[i] ^= seed[(~i) & 3];
  const check = (0x18000001 | ((queryHash[0] & 63) << 14) | ((digest[0] & 63) << 8)) >>> 0;
  const packed = concat(
    Buffer.from([0xca]), le32(packedRand>>>0), le32(check),
    transformed, Buffer.from([(nonce>>>16)&255, (nonce>>>24)&255])
  );
  const cipherKey = md5(slice(signKey,0,16));
  const cipherIv = md5(slice(signKey,16,32));
  const encrypted = new Cipher(cipherKey, ts).encrypt(packed, cipherIv);
  const prefix = concat(le32(5), magic);
  const tsBytes = le32(ts);
  for (let i = 0; i < prefix.length; i++) prefix[i] ^= tsBytes[i & 3];
  const out = concat(prefix, Buffer.from([nonce&255,(nonce>>>8)&255,0,1]), encrypted);
  return out.toString('base64');
}

// ---------------- gorgon（非播放接口签名） ----------------
function gorgon(queryStr, body, ts, random) {
  const queryDigest = md5(Buffer.from(queryStr, 'utf8'));
  const bodyDigest = body == null ? Buffer.alloc(16) : md5(body);
  const input = Buffer.alloc(20);
  queryDigest.copy(input, 0, 0, 4);
  bodyDigest.copy(input, 4, 0, 4);
  le32(67503104).copy(input, 12);
  be32(ts).copy(input, 16);
  const key = [0x4a, 0x40, 0x16, (random >> 8) & 255, 0x47, 0x6c, 1, random & 255];
  const state = new Int32Array(256);
  for (let i = 0; i < 256; i++) state[i] = i;
  let j = 0;
  for (let i = 0; i < 256; i++) { j = (j + state[i] + key[i % 8]) & 255; const t = state[i]; state[i] = state[j]; state[j] = t; }
  j = 0;
  const out = Buffer.alloc(input.length);
  for (let n = 0; n < input.length; n++) {
    const i = n + 1;
    j = (j + state[i]) & 255;
    const y = state[j & 255];
    state[i] = y;
    out[n] = ((input[n] & 255) ^ state[(y + y) & 255]) & 255;
  }
  for (let i = 0; i < out.length; i++) {
    const value = (((out[i] & 255) >> 4) | ((out[i] & 255) << 4)) & 255;
    const next = out[i + 1 < out.length ? i + 1 : 0] & 255;
    // Java Integer.reverse((next^value)&255) >>> 24 —— 对一个 byte 值反转 32 位再取高 8 位
    let rev = (((next ^ value) & 255) & 0xffffffff) >>> 0;
    rev = ((rev & 0x55555555) << 1) | ((rev >>> 1) & 0x55555555);
    rev = ((rev & 0x33333333) << 2) | ((rev >>> 2) & 0x33333333);
    rev = ((rev & 0x0f0f0f0f) << 4) | ((rev >>> 4) & 0x0f0f0f0f);
    rev = ((rev << 8) | (rev >>> 24)) & 0xffffffff;
    rev = ((rev << 16) | (rev >>> 16)) & 0xffffffff;
    const reversed = rev >>> 24;
    out[i] = (~(reversed ^ 20)) & 255;
  }
  return '8404' + hexText(Buffer.from([random & 255, (random >> 8) & 255, 0x40, 1])) + hexText(out);
}

// ---------------- 设备参数 / query 编码 ----------------
const APP_UA = 'com.phoenix.read/72232 (Linux; U; Android 16; zh_CN; 25053RT47C; Build/BP2A.250605.031.A3)';
const DEVICE = {
  iid: '1905892595382586', device_id: '1905892595378490', ac: 'wifi', channel: 'update_64',
  aid: '8662', app_name: 'novelread', version_code: '71332', version_name: '7.1.3.32',
  device_platform: 'android', os: 'android', ssmix: 'a', device_type: '25053RT47C',
  device_brand: 'Redmi', language: 'zh', os_api: '36', os_version: '16',
  manifest_version_code: '71332', resolution: '1280*2772', dpi: '520',
  update_version_code: '71332', host_abi: 'arm64-v8a', dragon_device_type: 'phone',
  pv_player: '71332', compliance_status: '0', need_personal_recommend: '1',
  player_so_load: '1', is_android_pad_screen: '0',
};
// Java URLEncoder.encode(value, UTF-8)：字母数字 . - * _ 保留，空格→+，其余 %XX（大写），再把 +→%20、%7E→~
function encode(value) {
  let out = '';
  for (const byte of Buffer.from(String(value), 'utf8')) {
    const c = byte;
    if ((c >= 0x41 && c <= 0x5a) || (c >= 0x61 && c <= 0x7a) || (c >= 0x30 && c <= 0x39)
        || c === 0x2d || c === 0x2e || c === 0x2a || c === 0x5f) out += String.fromCharCode(c);
    else if (c === 0x20) out += '%20';
    else out += '%' + c.toString(16).toUpperCase().padStart(2, '0');
  }
  return out.replace(/%7E/g, '~');
}
function encodeQuery(values) {
  const parts = [];
  for (const [k, v] of Object.entries(values)) parts.push(encode(k) + '=' + encode(v));
  return parts.join('&');
}

// 可控随机源：默认真随机；对拍时可注入固定值
let _rand = n => crypto.randomBytes(4).readUInt32BE(0) >>> 0;
function setRandom(fn) { _rand = fn; }
function rnd() { return _rand(); }

let playbackLayout = LAYOUT_OPEN_EMULATOR;
function setPlaybackLayout(l) { playbackLayout = l === LAYOUT_VEYRA ? LAYOUT_VEYRA : LAYOUT_OPEN_EMULATOR; }
function getPlaybackLayout() { return playbackLayout; }

// 进程级 nonce / 启动时间（对齐 Java 静态初始化）
const PROCESS_NONCE = crypto.randomBytes(18).toString('base64url');
const PROCESS_STARTED = Date.now();

function sign(base, values, body, now, opts = {}) {
  const ts = Math.floor(now / 1000);
  const rand = opts.rand || rnd;
  for (let offset = 0; offset <= 127; offset++) {
    const ticket = now + offset;
    const all = { ...values, ts: String(ts), _rticket: String(ticket) };
    const query = encodeQuery(all);
    if (branch(query, body, ts) !== 0) continue;
    const url = base + '?' + query;
    const headers = {
      'User-Agent': APP_UA,
      'Accept': 'application/json; charset=utf-8,application/x-protobuf',
      'x-ss-req-ticket': String(ticket), 'x-tt-request-tag': 't=0;n=0',
      'passport-sdk-version': '50561', 'sdk-version': '2', 'x-xs-from-web': '0',
      'x-khronos': String(ts),
      'x-ladon': be32(ts).toString('base64'),
      'x-argus': le32(ts).toString('base64'),
      'x-gorgon': gorgon(query, body, ts, rand() & 0xffff),
      'x-helios': helios(ts, rand()),
      'x-medusa': medusa(url, body, ts, DEVICE, rand(), rand(), rand(), PROCESS_NONCE, PROCESS_STARTED, LAYOUT_VEYRA),
      'x-tt-dt': '',
    };
    if (body != null) {
      headers['Content-Type'] = 'application/json; charset=UTF-8';
      headers['x-vc-bdturing-sdk-version'] = '3.7.2.cn';
      headers['x-ss-stub'] = hexText(md5(body)).toUpperCase();
    }
    return { url, headers };
  }
  throw new Error('无法生成接口签名');
}

function signPlayback(base, values, body, now, opts = {}) {
  const ts = Math.floor(now / 1000);
  const rand = opts.rand || rnd;
  const layout = opts.layout != null ? (opts.layout === LAYOUT_VEYRA ? LAYOUT_VEYRA : LAYOUT_OPEN_EMULATOR) : playbackLayout;
  for (let offset = 0; offset <= 1023; offset++) {
    const ticket = now + offset;
    const all = { ...values, _rticket: String(ticket) };
    const query = encodeQuery(all);
    if (layout === LAYOUT_OPEN_EMULATOR) {
      if (!openDigestSupported(query, body, ts)) continue;
    } else if (branch(query, body, ts) !== 0) continue;
    const url = base + '?' + query;
    const headers = {
      'x-khronos': String(ts),
      'x-helios': helios(ts, rand(), LICENSE),
      'x-medusa': medusa(url, body, ts, all, rand(), rand(), rand(), PROCESS_NONCE, PROCESS_STARTED, layout),
    };
    return { url, headers };
  }
  throw new Error('无法生成播放签名');
}

// ---------------- 导出（对拍 + 上层调用） ----------------
module.exports = {
  hex, hexText, md5, sm3, hashF13, branch, helios, xmxor, Cipher, openDigest, openDigestSupported,
  medusa, gorgon, encode, encodeQuery, sign, signPlayback, setRandom, setPlaybackLayout, getPlaybackLayout,
  DEVICE, APP_UA, LAYOUT_VEYRA, LAYOUT_OPEN_EMULATOR,
};
