package main

// 本文件由 server/hongguo-v5.js 逐行移植而来。
// JS 中所有 32 位运算用 |0 / >>>0 复现 Java 有符号 int；本文件统一使用 Go 的
// uint32（位模式一致）以保证对同样输入产生与 JS 完全一致的字节输出。
// 仅使用 Go 标准库。

import (
	"crypto/md5"
	crand "crypto/rand"
	"encoding/base64"
	"encoding/binary"
	"encoding/hex"
	"fmt"
	"math"
	"math/bits"
	"sort"
	"strconv"
	"strings"
	"time"
)

// ---------------------------------------------------------------------------
// 常量（与 hongguo-v5.js 逐字一致）
// ---------------------------------------------------------------------------

const (
	LayoutVeyra        = 1
	LayoutOpenEmulator = 2
)

var (
	magic      = mustHex("2d4b4fca49750d433fb5ae2c226dcc56")
	license    = "646637794"
	signKey    = mustHex("b23c2a470a20d105dc3f8c4438f8272ed46d6c89ffdcdedd5108698d26e9489d")
	ohgMagic   = mustHex("f7e85ffad7d7dc3bd62ac87057cf6118")
	ohgLicense = "AXYQOS6n2m60x1fVZHIrH3iol"
	ohgSignKey = mustHex("8ebdfa3806ecc5cee79423e6029ed82540bc2218bb7eaef71cb691f7aa8aa2f5")
	ohgFlags   = mustHex("0800000000000000")
	veyraFlags = mustHex("4480000000000000")
	ohgStatus  = 369
	ohgJSON    = `{"cmr":16777216,"cmr2":16777216,"un_h":2398682137,"vpn":0,"sts":27,"kd":0,"fkd":1963693275,"pd":1442983616,"lp":"2|520830913092|521433182354|2078052786776|1081701896","fl":"0|0|2523408538|2586339478|997724116|0|0|0|0|606600138","dyn":"","do":0,"tk":true}`
	veyraJSON  = `{"cmr":16777216,"cmr2":16777216,"un_h":11,"vpn":0,"kd":0,"dyn":"","do":1,"tk":true}`
)

const sboxHex = "53290fe9e51f316f90f74a7e034d367784ab49237cd0135cdc632c322fd3be0e2624a417ecd9151a7ff64f60730a87f9445ec6ada2f865d22b696c4188f24c0d" +
	"f37b75510b939f6bc2fe6883e68bc8c722181ba0bdb08c9871b50c9a16b46eea8eed20ba4b8a14e0fcf1468dbbef05a93e5a9d7dcf06898635c1fd99f5de287a" +
	"80c594daaab19b6279fbd75070cb52eb2555c456e39e7839853874e2f0013ac0b64742d8ca10e4b79c955de8b843ce4ed464a6a72ed508091c92e7b3eedd1e1d" +
	"d12afac321618fa3d65f9167c982f43d66a53c6a1997585b346dbf9672ff37cdbc073b2dae11453304df00815476b2a13fccdb30b957a8acafe1274002485912" +
	"38922563e36406d37a24100b7902a028044e218453c2a399199c9d13dc40c55ba67e502273850ebdc1a2e2188b8f2d9e3cb909b8c46a2a9f4a6dd93007eafa65" +
	"b7b3a881aa908cc74f0ad76bbbb58617c37012ca05a469fd44e62eecf1e4272ce860c0ae5eadf99b20d8f0234174006f3f110d7657d01645d4eff8f71471cbfe" +
	"1cb2f52648727bf3c9de55153e031b4d61757db63dbf7782eeafe9018a8891362fb14759ac32bab03b349aeb5a377c5156be4c8dfbe13a684bda39cf836697c8" +
	"94545fe0f2491acea9fc6252f4ff1e0fe72bd2df6e67a7f635e5bcc6d1a5dd951d89960887a18eb40c785cdb1f80ed42299333ab98cdd67f316cd54346585dcc" +
	"d759fb722789b08807cc0fda293f7e5e1819bb0353517020b31d3d00374952bea2c421e862040a9ec892a05b266b7a0d0cc316f483b81af39715657ffe32ad8d" +
	"e0c13077646035236ee5363e5f900e9a7cf850a81cd9960b6df73317226f99eaa6fff15cec34acb98246639b918ab2851466a7cdfc4ad1b52c2ae95a58d3734e" +
	"47ddd5b7560193f644ef9c408b7dee39b4d6aabf4de761e3252d4c7ba3843187745d55e6a5db05d42b45caed43c0c5d0b64bfa9d94a4a9d8f2f0e1a108dcfd28" +
	"8fd2bc1fc7bd675412138169cb09249875ba3b68cfb11180afae104fc9789571c6dfce02413886796ae21e3c488cc21b9f423a066c2eabf98e2fdeeb5776e4f5" +
	"d09a515ba58cbbab3e37b09fd4f6d9244df80512e84cd7956be301cf64f1429d58577cc241f3a2c655144f81aaf95a4e108da894b38970561ae9002619fbbac9" +
	"1fa922ed202bfc62cb08e0de2a7f3631435f8b47c8a3c563b4db4071ce74c46da6fa696a9e282d1e825d663b93bfd56c48dce1884bb10fccea063929f746443f" +
	"d830a4232e53da21a1f2d1bdfebc3a02c10a1b8ad31d04fd616590d272ac737e98eb33af60528716bee78ec0ee8699031177277d9cff32542c67caf5f4459168" +
	"1335ae0e178f3409a7803db83892dde5b9b7f0c750e24aef077badd678a09b850b84ec1597e4963cb5e675df1c0d6fb618496ecd76c35c798325590c2fb27a5e"

var sbox = mustHex(sboxHex)

var hashTable = [64]uint32{
	0xebb64faf, 0x07aadcc2, 0xcf3187bf, 0xe01138ff, 0x6d0bfcff, 0x5a30a3be, 0xb41ad638, 0x34180eb8,
	0xf233eb6f, 0xb1a584cc, 0xccc30dc7, 0x47d1db51, 0xd55653de, 0x70a84fa1, 0x57473c12, 0xf76f0288,
	0x2c077f0a, 0xda0dcad0, 0xfbb86f6c, 0xfdc4cf00, 0x688a020d, 0xe676c6a6, 0x8cd6338b, 0x1a3c8d0e,
	0xcce8b06b, 0x6ad0ed0b, 0xa0522717, 0xdc71ac83, 0x2285db71, 0xd5b4dda6, 0x736f8650, 0x6560306c,
	0x617ce2a6, 0xe423417e, 0x0a40e143, 0x544e4032, 0x88dffb2a, 0x716c1ae0, 0x4c467a88, 0x05b23bb3,
	0xe1d0b866, 0xbaa3dcb8, 0xae3374d3, 0xc3381a50, 0x1702f75b, 0xfe6da368, 0xf0b4cf48, 0x4e0ffbb8,
	0x72aad10d, 0x26c53a3d, 0xf2bce0f6, 0xb4557581, 0x4a257fdd, 0x8c3182a2, 0xab0b3b86, 0x3d5dfb14,
	0x4f103634, 0xd37b52d7, 0x444eff16, 0xeb0a33d1, 0x6ca86f6e, 0x00284ba7, 0x08387cfa, 0x5fb37586,
}

var aesCon = [4][4]int{{2, 0, 3, 1}, {1, 3, 2, 0}, {3, 2, 1, 0}, {2, 3, 1, 0}}

var aesOrder = [4][16]int{
	{0, 9, 14, 15, 4, 13, 2, 7, 8, 1, 6, 3, 12, 5, 10, 11},
	{0, 9, 14, 11, 4, 13, 2, 3, 8, 1, 6, 15, 12, 5, 10, 7},
	{0, 9, 14, 3, 4, 13, 2, 15, 8, 1, 6, 11, 12, 5, 10, 7},
	{0, 9, 14, 15, 4, 13, 2, 3, 8, 1, 6, 11, 12, 5, 10, 7},
}

var aesInitial = [4]uint32{0xbbb5de72, 0xd4638d5b, 0x92a5f73b, 0x89f8a1c9}
var aesWire = [8]uint{6, 5, 3, 4, 2, 7, 1, 0}
var aesCompact = [8]uint{1, 7, 3, 6, 2, 0, 4, 5}

var sm3IV = [8]uint32{0x7380166f, 0x4914b2b9, 0x172442d7, 0xda8a0600, 0xa96f30bc, 0x163138aa, 0xe38dee4d, 0xb0fb0e4e}

var (
	openIV    = [4]uint32{0x79e0f2fb, 0xc8b52570, 0xebc2f8cd, 0x7c104d93}
	openFinal = [4]uint32{0x19be4866, 0xe85986b4, 0xe19b326e, 0x71d1d7d4}
	openPad   = mustHex("8496779dd4150bf8")
)

var openK = [64]uint32{
	0xa7aefe20, 0x7149f1d6, 0x47e4ca07, 0xe9b58f67, 0x93b924de, 0xc614d0f5, 0x38afe0ef, 0xb2bbad73,
	0xe24444c3, 0x9d3aec9b, 0xdf7b37e4, 0xd8b16d40, 0xf8ac31b8, 0x76b9a90b, 0x31d833ee, 0x953fce64,
	0x6a6b2b48, 0x8c138276, 0x6d24a010, 0x18da124b, 0xbbeb82ee, 0x39f7ea56, 0x149f4fe1, 0x229946bc,
	0x0327f309, 0xf4f50e66, 0x62d569aa, 0x78419f92, 0x4db088a7, 0x7430a018, 0xf31d88f4, 0x2f4ed651,
	0x9b13fe59, 0x45c5910d, 0x374bf0ec, 0xd5a5b69e, 0xefaceb16, 0x714f4811, 0x4c98233b, 0xc9e6e7b1,
	0xd0623b3f, 0xdf5e4f6f, 0xccb31244, 0xaddab856, 0x6faf9c9e, 0x62804e10, 0x6fa7e29d, 0x7e429d51,
	0xcdb31e01, 0xb339e419, 0xe497a8a3, 0xebeca6bc, 0x1746cd57, 0xfbf4f54a, 0xd5ea2a8b, 0xb4f02ed2,
	0x0512b192, 0xefad4d29, 0xd59bec05, 0x2a1436e2, 0xfaea73c1, 0x1ebdbae8, 0x8ff257bd, 0x2d59351d,
}

var openOrder = [64]int{
	0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15,
	0, 10, 5, 14, 3, 4, 15, 13, 6, 1, 12, 8, 9, 7, 11, 2,
	8, 10, 3, 1, 14, 3, 7, 2, 5, 0, 13, 9, 11, 4, 15, 12,
	8, 9, 15, 10, 2, 6, 5, 13, 13, 1, 7, 3, 11, 14, 4, 12,
}

var openShift = [64]int{
	7, 12, 17, 22, 7, 12, 17, 22, 7, 12, 17, 22, 7, 12, 17, 22,
	5, 9, 14, 20, 5, 9, 14, 20, 5, 9, 14, 20, 5, 9, 14, 20,
	4, 11, 16, 23, 4, 11, 16, 23, 4, 11, 16, 23, 4, 11, 16, 23,
	6, 10, 15, 21, 6, 10, 15, 21, 6, 10, 15, 21, 6, 10, 15, 21,
}

const appUA = "com.phoenix.read/72232 (Linux; U; Android 16; zh_CN; 25053RT47C; Build/BP2A.250605.031.A3)"

// ---------------------------------------------------------------------------
// 基础工具
// ---------------------------------------------------------------------------

func mustHex(s string) []byte {
	b, err := hex.DecodeString(s)
	if err != nil {
		panic("sign: bad hex constant: " + err.Error())
	}
	return b
}

func hexText(d []byte) string { return hex.EncodeToString(d) }

// Md5 计算 MD5 摘要（JS 版同名函数）。
func Md5(data []byte) [16]byte { return md5.Sum(data) }

func md5Bytes(d []byte) []byte {
	h := md5.Sum(d)
	return h[:]
}

func md5Sum(d []byte) [16]byte { return md5.Sum(d) }

func concat(parts ...[]byte) []byte {
	var total int
	for _, p := range parts {
		total += len(p)
	}
	out := make([]byte, 0, total)
	for _, p := range parts {
		out = append(out, p...)
	}
	return out
}

func reverseBytes(d []byte) []byte {
	out := make([]byte, len(d))
	for i, j := 0, len(d)-1; i < j; i, j = i+1, j-1 {
		out[i], out[j] = d[j], d[i]
	}
	if len(d)%2 == 1 {
		mid := len(d) / 2
		out[mid] = d[mid]
	}
	return out
}

func rol32(v, b uint32) uint32 { return bits.RotateLeft32(v, int(b&31)) }
func ror32(v, b uint32) uint32 { return bits.RotateLeft32(v, -int(b&31)) }

func le32(v uint32) []byte {
	b := make([]byte, 4)
	binary.LittleEndian.PutUint32(b, v)
	return b
}

func be32(v uint32) []byte {
	b := make([]byte, 4)
	binary.BigEndian.PutUint32(b, v)
	return b
}

func le64(v uint64) []byte {
	b := make([]byte, 8)
	binary.LittleEndian.PutUint64(b, v)
	return b
}

func i32le(d []byte, at int) uint32 { return binary.LittleEndian.Uint32(d[at:]) }

func i64le(d []byte, at int) uint64 { return binary.LittleEndian.Uint64(d[at:]) }

func xorKey(data, key []byte) []byte {
	out := make([]byte, len(data))
	for i := range data {
		out[i] = data[i] ^ key[i%len(key)]
	}
	return out
}

// ---------------------------------------------------------------------------
// SM3
// ---------------------------------------------------------------------------

func sm3P0(x uint32) uint32 { return x ^ rol32(x, 9) ^ rol32(x, 17) }
func sm3P1(x uint32) uint32 { return x ^ rol32(x, 15) ^ rol32(x, 23) }

// Sm3 计算 SM3 摘要（JS 版同名函数）。
func Sm3(data []byte) [32]byte {
	total := (len(data) + 9 + 63) / 64 * 64
	message := make([]byte, total)
	copy(message, data)
	message[len(data)] = 0x80
	msgBits := uint64(len(data)) * 8
	for i := 0; i < 8; i++ {
		message[total-1-i] = byte(msgBits >> (8 * uint(i)))
	}
	v := sm3IV
	w := make([]uint32, 68)
	w1 := make([]uint32, 64)
	for off := 0; off < total; off += 64 {
		for i := 0; i < 16; i++ {
			w[i] = binary.BigEndian.Uint32(message[off+i*4:])
		}
		for i := 16; i < 68; i++ {
			w[i] = sm3P1(w[i-16]^w[i-9]^rol32(w[i-3], 15)) ^ rol32(w[i-13], 7) ^ w[i-6]
		}
		for i := 0; i < 64; i++ {
			w1[i] = w[i] ^ w[i+4]
		}
		a, b, c, d := v[0], v[1], v[2], v[3]
		e, f, g, h := v[4], v[5], v[6], v[7]
		for j := 0; j < 64; j++ {
			t := uint32(0x79cc4519)
			ff, gg := a^b^c, e^f^g
			if j >= 16 {
				t = 0x7a879d8a
				ff = (a & b) | (a & c) | (b & c)
				gg = (e & f) | (^e & g)
			}
			ss1 := rol32(rol32(a, 12)+e+rol32(t, uint32(j)), 7)
			ss2 := ss1 ^ rol32(a, 12)
			tt1 := ff + d + ss2 + w1[j]
			tt2 := gg + h + ss1 + w[j]
			d, c, b, a = c, rol32(b, 9), a, tt1
			h, g, f, e = g, rol32(f, 19), e, sm3P0(tt2)
		}
		v[0] ^= a
		v[1] ^= b
		v[2] ^= c
		v[3] ^= d
		v[4] ^= e
		v[5] ^= f
		v[6] ^= g
		v[7] ^= h
	}
	var out [32]byte
	for i, x := range v {
		binary.BigEndian.PutUint32(out[i*4:], x)
	}
	return out
}

// ---------------------------------------------------------------------------
// getIv / branch / hashF13
// ---------------------------------------------------------------------------

func getIv(initial uint32, data []byte) uint32 {
	value := initial
	for i := 0; i < len(data); i++ {
		item := uint32(data[i])
		if i&1 == 0 {
			value = (value >> 4) ^ value ^ (value << 6) ^ item
		} else {
			value = ^((value >> 7) ^ value ^ (item | (value << 12)))
		}
	}
	return value
}

func ivOf(query, body []byte, ts uint32) uint32 {
	return getIv(getIv(getIv(0x20230928, query), body), le32(ts))
}

func branch(query string, body []byte, ts uint32) int {
	var bodyHash []byte
	if body == nil {
		bodyHash = make([]byte, 16)
	} else {
		bodyHash = md5Bytes(body)
	}
	qh := Sm3([]byte(query))
	low := ivOf(qh[:], bodyHash, ts) & 15
	if low == 12 {
		return 0
	}
	return 1
}

func sumMd5(data []byte) uint32 {
	check := uint32(0x20220420)
	for i := 0; i < 12; i++ {
		shift := uint(3)
		if i&1 == 1 {
			shift = 5
		}
		temp := (check >> shift) ^ check
		if i&1 == 0 {
			check = uint32(data[i]) ^ (check << 7)
		} else {
			check = ^(uint32(data[i]) | (check << 11))
		}
		check ^= temp
	}
	return (check | 4) ^ 0x1000000
}

// HashF13 计算 20 字节摘要，querySm3/bodyMd5 为已算好的哈希字节。
func HashF13(querySm3, bodyMd5 []byte, ts uint32) [20]byte {
	seedBase := uint32(0x9d4a97c2)
	count := seedBase + ts

	var table [64]uint32
	for i := 0; i < 64; i++ {
		table[i] = ror32(hashTable[i], (count+1)&255)
	}
	shift := (count + 2) & 7
	pads := [4]byte{0xfa, 0x45, 0x61, 0xd7}
	pad := make([]byte, 4)
	for i := 0; i < 4; i++ {
		pad[i] = byte(((uint32(pads[i]) | (uint32(pads[i]) << 8)) >> shift) & 255)
	}
	data := concat(querySm3, bodyMd5, le32(ts), pad, mustHex("00000000000001a0"))
	words := len(data) / 4
	di := make([]uint32, words+112)
	for i := 0; i < words; i++ {
		di[i] = binary.BigEndian.Uint32(data[i*4:])
	}
	for i := 0; i < 112; i++ {
		x, y := di[i+1], di[i+14]
		di[words+i] = di[i] + di[i+9] + (rol32(x, 14) ^ rol32(x, 25) ^ (x >> 3)) + (rol32(y, 13) ^ rol32(y, 15) ^ (y >> 10))
	}
	initial := [8]uint32{0x7aba4fc8, 0x67166507, 0x6403fa00, 0x340f512f, 984304912, 3005047866, 2874125293, 2152413264}
	for i := 0; i < 8; i++ {
		initial[i] = ror32(initial[i], count)
	}
	chosen := [11]int{96, 1, 3, 4, 0, 6, 5, 2, 0, 7, 7}
	state := initial
	for i := 0; i < chosen[0]; i++ {
		base := seedBase + uint32(i)
		n1 := ((state[chosen[3]] ^ state[chosen[4]]) & state[chosen[1]]) ^ state[chosen[3]]
		n2 := rol32(state[chosen[1]], 26) ^ rol32(state[chosen[1]], 21) ^ rol32(state[chosen[1]], 7)
		n4 := di[base&127] + n1 + n2 + table[base&63] + state[chosen[5]]
		n5 := rol32(state[chosen[2]], 30) ^ rol32(state[chosen[2]], 19) ^ rol32(state[chosen[2]], 10)
		n6 := (state[chosen[2]] & state[chosen[6]]) | (state[chosen[2]]|state[chosen[6]])&state[chosen[7]]
		moved := state[chosen[9]]
		var next [8]uint32
		next[0] = moved
		copy(next[1:], state[0:7])
		state = next
		state[chosen[10]] = n5 + n6 + n4
		state[chosen[8]] = moved + n4
	}
	var ret [32]byte
	for i := 0; i < 8; i++ {
		binary.BigEndian.PutUint32(ret[i*4:], state[i]+initial[i])
	}
	var folded [16]byte
	for i := 0; i < 16; i++ {
		folded[i] = ret[i] ^ ret[i+16]
	}
	var out [20]byte
	copy(out[:16], folded[:])
	binary.LittleEndian.PutUint32(out[16:], sumMd5(folded[:])|0x20)
	return out
}

// ---------------------------------------------------------------------------
// 自研 AES 变体 Cipher
// ---------------------------------------------------------------------------

type Cipher struct {
	box   []byte
	con   [4]int
	order [16]int
	keys  [12][4]byte
}

func newCipher(key []byte, ts uint32) *Cipher {
	word := ts & 3
	c := &Cipher{}
	c.box = make([]byte, 256)
	for i := 0; i < 256; i++ {
		c.box[i] = sbox[int(word)*256+i]
	}
	c.con = aesCon[word]
	c.order = aesOrder[word]
	initial := aesInitial[word]
	seed := le32(initial)
	var expanded [48]byte
	for i := 0; i < 16; i++ {
		expanded[i] = seed[i%4] ^ key[i]
	}
	rounds := uint32(8)
	for i := 4; i < 12; i++ {
		at := 4 * (i - 1)
		a, b, cc, d := expanded[at], expanded[at+1], expanded[at+2], expanded[at+3]
		if i&3 == 0 {
			swap := byte((initial>>(rounds&24))^uint32(c.box[b])) & 0xff
			b = c.box[cc]
			cc = c.box[d]
			d = c.box[a]
			a = swap
		}
		rounds += 2
		expanded[at+4] = a ^ expanded[at-12]
		expanded[at+5] = b ^ expanded[at-11]
		expanded[at+6] = cc ^ expanded[at-10]
		expanded[at+7] = d ^ expanded[at-9]
	}
	for i := 0; i < 12; i++ {
		c.keys[i] = [4]byte{expanded[i*4], expanded[i*4+1], expanded[i*4+2], expanded[i*4+3]}
	}
	return c
}

func (c *Cipher) xt(v byte) byte {
	x := uint16(v) << 1
	if v&128 != 0 {
		x ^= 0x1b
	}
	return byte(x & 0xff)
}

func (c *Cipher) addCon(rows *[4][4]byte, offset int) {
	for i := 0; i < 4; i++ {
		for j := 0; j < 4; j++ {
			rows[i][j] ^= c.keys[offset+i][c.con[j]]
		}
	}
}

func (c *Cipher) block(value []byte) []byte {
	var rows [4][4]byte
	for i := 0; i < 4; i++ {
		for j := 0; j < 4; j++ {
			rows[i][j] = value[i*4+j]
		}
	}
	c.addCon(&rows, 0)
	for round := 1; round <= 2; round++ {
		for i := 0; i < 4; i++ {
			for j := 0; j < 4; j++ {
				rows[i][j] = c.box[rows[i][j]]
			}
		}
		before := rows
		for i := 0; i < 4; i++ {
			rows[i] = before[c.con[i]]
		}
		var flat [16]byte
		for i := 0; i < 4; i++ {
			for j := 0; j < 4; j++ {
				flat[i*4+j] = rows[i][j]
			}
		}
		for i := 0; i < 16; i++ {
			rows[i/4][i%4] = flat[c.order[i]]
		}
		if round == 1 {
			for i := 0; i < 4; i++ {
				old := rows[i]
				for j := 0; j < 4; j++ {
					rows[i][j] = old[c.con[j]]
				}
			}
			for i := 0; i < 4; i++ {
				t := rows[0][i] ^ rows[1][i] ^ rows[2][i] ^ rows[3][i]
				head := rows[0][i]
				rows[0][i] ^= t ^ c.xt(rows[0][i]^rows[1][i])
				rows[1][i] ^= t ^ c.xt(rows[1][i]^rows[2][i])
				rows[2][i] ^= t ^ c.xt(rows[2][i]^rows[3][i])
				rows[3][i] ^= t ^ c.xt(rows[3][i]^head)
			}
		}
		c.addCon(&rows, round*4)
	}
	out := make([]byte, 16)
	for i := 0; i < 4; i++ {
		for j := 0; j < 4; j++ {
			out[i*4+j] = rows[i][j] ^ c.keys[4+i][j]
		}
	}
	return out
}

func (c *Cipher) encrypt(source, iv []byte) []byte {
	plain := make([]byte, 32)
	for i := 0; i < 31; i++ {
		for j := 0; j < 8; j++ {
			bit := (source[i*8+j] >> aesWire[j]) & 1
			plain[i] |= bit << aesCompact[j]
		}
	}
	plain[31] = 1
	first := c.block(xorKey(plain[:16], iv))
	second := c.block(xorKey(plain[16:32], first))
	key := concat(first, second)
	out := make([]byte, len(source))
	copy(out, source)
	for i := 0; i < 31; i++ {
		for j := 0; j < 8; j++ {
			at := i*8 + j
			bit := (key[i] >> aesCompact[j]) & 1
			out[at] = (out[at] & ^(byte(1) << aesWire[j])) | (bit << aesWire[j])
		}
	}
	return concat([]byte{key[31]}, out)
}

// ---------------------------------------------------------------------------
// 字节混淆 xmxor
// ---------------------------------------------------------------------------

func xmxor(data, key []byte) []byte {
	size := len(data)
	encoded := make([]byte, size)
	for i := 0; i < size; i++ {
		at := (i * 4) & 28
		d0, d1 := key[at], key[at+1]
		value := data[i]
		mixed := ((((value << 4) | (value >> 4)) & 0xff) + d0) & 0xff
		mixed = (^mixed ^ d1) & 0xff
		mixed = ((mixed << 3) | (mixed >> 5)) & 0xff
		mixed = (mixed + d1) & 0xff
		mixed = (mixed ^ d0) & 0xff
		encoded[size-i-1] = ^mixed
	}
	last := encoded[size-1] ^ encoded[size-2]
	first := encoded[0]
	encoded[0] = (^last) + first
	encoded[1] = (encoded[0] ^ encoded[size-1] ^ 254) + encoded[1]
	encoded[2] = encoded[2] + ((last - first) ^ (((encoded[1] << 3) | (encoded[1] >> 5)) & 0xff) ^ 2)
	for i := 0; i < size-4; i++ {
		temp := (((encoded[i+2] << 3) | (encoded[i+2] >> 5)) & 0xff) ^ encoded[i+1] ^ byte(i+3)
		encoded[i+3] = (^temp) + encoded[i+3]
	}
	encoded[size-1] ^= encoded[size-2]
	var sum byte
	for i := 1; i < size; i++ {
		sum += encoded[i]
	}
	encoded[0] = (encoded[0] ^ encoded[1]) + sum
	return encoded
}

// ---------------------------------------------------------------------------
// protobuf 构造
// ---------------------------------------------------------------------------

type Proto struct {
	parts [][]byte
}

func appendVarint(out []byte, value uint64) []byte {
	for value > 127 {
		out = append(out, byte(value&127)|0x80)
		value >>= 7
	}
	return append(out, byte(value))
}

func (p *Proto) writeVarint(value uint64) {
	p.parts = append(p.parts, appendVarint(nil, value))
}

func zigzag(v int64) uint64 { return uint64(v<<1) ^ uint64(v>>63) }

func (p *Proto) sint(tag int, value int64) *Proto {
	p.writeVarint(uint64(tag) << 3)
	p.writeVarint(zigzag(value))
	return p
}

func (p *Proto) text(tag int, value string) *Proto {
	if value == "" {
		return p
	}
	return p.bytes(tag, []byte(value))
}

func (p *Proto) f32(tag int, value float32) *Proto {
	p.writeVarint((uint64(tag) << 3) | 5)
	b := make([]byte, 4)
	binary.LittleEndian.PutUint32(b, math.Float32bits(value))
	p.parts = append(p.parts, b)
	return p
}

func (p *Proto) bytes(tag int, value []byte) *Proto {
	if len(value) == 0 {
		return p
	}
	p.writeVarint((uint64(tag) << 3) | 2)
	p.writeVarint(uint64(len(value)))
	p.parts = append(p.parts, value)
	return p
}

func (p *Proto) empty(tag int) *Proto {
	p.writeVarint((uint64(tag) << 3) | 2)
	p.writeVarint(0)
	return p
}

func (p *Proto) done() []byte { return concat(p.parts...) }

// ---------------------------------------------------------------------------
// Helios
// ---------------------------------------------------------------------------

func rotR64(v uint64, n uint) uint64 { return bits.RotateLeft64(v, -int(n)) }

func helios(ts uint32, random uint32, lic string) string {
	h := md5.Sum(concat(le32(random), []byte("8662")))
	ascii := []byte(hex.EncodeToString(h[:]))
	w0, w1, w2, w3 := i64le(ascii, 0), i64le(ascii, 8), i64le(ascii, 16), i64le(ascii, 24)

	table := []uint64{w0}
	queue := []uint64{w2, w3}
	b0, b8 := w0, w1
	for i := 0; i < 34; i++ {
		x8 := (rotR64(b8, 8) + b0) ^ uint64(i)
		queue = append(queue, x8)
		x8 ^= rotR64(b0, 61)
		table = append(table, x8)
		b0 = x8
		b8 = queue[0]
		queue = queue[1:]
	}

	text := []byte(fmt.Sprintf("%d-%s-8662", ts, lic))
	padding := byte(16 - len(text)%16)
	data := make([]byte, len(text)+int(padding))
	copy(data, text)
	for i := len(text); i < len(data); i++ {
		data[i] = padding
	}
	chunks := [][]byte{le32(random)}
	for at := 0; at < len(data); at += 16 {
		a, b := i64le(data, at), i64le(data, at+8)
		for i := 0; i < 34; i++ {
			b = table[i] ^ (a + rotR64(b, 8))
			a = b ^ rotR64(a, 61)
		}
		chunks = append(chunks, le64(a), le64(b))
	}
	return base64.StdEncoding.EncodeToString(concat(chunks...))
}

// ---------------------------------------------------------------------------
// openhongguo 摘要族
// ---------------------------------------------------------------------------

func openVariant(querySm3, bodyMd5 []byte, ts uint32) uint32 {
	return ivOf(querySm3, bodyMd5, ts) & 15
}

func openDigestSupported(query string, body []byte, ts uint32) bool {
	var bodyHash []byte
	if body == nil {
		bodyHash = make([]byte, 16)
	} else {
		bodyHash = md5Bytes(body)
	}
	qh := Sm3([]byte(query))
	v := openVariant(qh[:], bodyHash, ts)
	return v == 5 || v == 12
}

func ror8(value byte, count uint32) byte {
	c := count & 7
	v := uint32(value)
	return byte(((v >> c) | (v << (8 - c))) & 255)
}

func openHeadMd5(querySm3, bodyMd5 []byte, ts uint32) []byte {
	inb := make([]byte, 52)
	copy(inb[0:32], querySm3)
	copy(inb[32:48], bodyMd5)
	copy(inb[48:52], le32(ts))
	rot := (ts - 1) & 7
	var pw0, pw1 uint32
	for i := 0; i < 4; i++ {
		pw0 |= uint32(ror8(openPad[i], rot)) << (8 * uint(i))
		pw1 |= uint32(ror8(openPad[4+i], rot)) << (8 * uint(i))
	}
	m := [16]uint32{
		i32le(inb, 36), i32le(inb, 32), pw0, i32le(inb, 24),
		i32le(inb, 40), i32le(inb, 28), pw1, i32le(inb, 44),
		i32le(inb, 0), i32le(inb, 4), i32le(inb, 8), 0x1a0,
		i32le(inb, 48), i32le(inb, 16), i32le(inb, 20), i32le(inb, 12),
	}
	var ivv [4]uint32
	for i := 0; i < 4; i++ {
		ivv[i] = ror32(openIV[i], (ts+2)&31)
	}
	a, b, c, d := ivv[0], ivv[1], ivv[2], ivv[3]
	for i := 0; i < 64; i++ {
		q := i / 16
		var f uint32
		switch q {
		case 0:
			f = d ^ (b & (c ^ d))
		case 1:
			f = c ^ (d & (b ^ c))
		case 2:
			f = b ^ c ^ d
		default:
			f = c ^ (b | ^d)
		}
		k := ror32(openK[i], (ts+3+uint32(q))&31)
		x := a + f + m[openOrder[i]] + k
		na, nb, nc, nd := d, b+rol32(x, uint32(openShift[i])), b, c
		a, b, c, d = na, nb, nc, nd
	}
	state := [4]uint32{a, b, c, d}
	out := make([]byte, 16)
	for i := 0; i < 4; i++ {
		word := (ivv[i] + state[i]) ^ ror32(openFinal[i], (ts+8)&31)
		binary.LittleEndian.PutUint32(out[i*4:], word)
	}
	return out
}

func openTail(head []byte) []byte {
	h := uint32(0x20220420)
	for i := 0; i < 8; i++ {
		cb := uint32(head[i])
		if i&1 == 0 {
			h = (h << 7) ^ cb ^ (h >> 3) ^ h
		} else {
			h = ^((h<<11 | cb) ^ (h >> 5) ^ h)
		}
	}
	out := le32(h)
	out[0] &= 0xdb
	out[3] ^= 1
	return out
}

func openDigest(querySm3, bodyMd5 []byte, ts uint32) []byte {
	variant := openVariant(querySm3, bodyMd5, ts)
	var head []byte
	if variant == 5 {
		head = openHeadMd5(querySm3, bodyMd5, ts)
	} else {
		d := HashF13(querySm3, bodyMd5, ts)
		head = d[:16]
	}
	return concat(head, openTail(head))
}

// ---------------------------------------------------------------------------
// 模拟器设备 / 环境 protobuf
// ---------------------------------------------------------------------------

func openEmulatorDevice(deviceId string, launchMillis int64) []byte {
	p := &Proto{}
	p.sint(1, 1).text(3, "8662").text(4, deviceId)
	for tag := 5; tag <= 40; tag++ {
		switch {
		case tag == 5 || tag == 6 || (tag >= 11 && tag <= 13) || tag == 15 || tag == 22 || (tag >= 30 && tag <= 37):
			p.text(tag, "!notset!")
		case (tag >= 7 && tag <= 10) || tag == 14 || (tag >= 23 && tag <= 25) || tag == 27 || tag == 29 || tag == 38:
			p.sint(tag, -999999)
		case tag >= 16 && tag <= 21:
			p.f32(tag, -999999)
		case tag == 26 || tag == 28 || tag == 40:
			p.sint(tag, launchMillis)
		}
	}
	return p.done()
}

func openEmulatorEnv(ts uint32, deviceId string, launchMillis int64) []byte {
	p := &Proto{}
	p.text(6, "v04.10.03.04-bugfix").sint(7, 4321).text(8, "xiaomi_8662_64")
	p.bytes(12, openEmulatorDevice(deviceId, launchMillis))
	p.empty(13).text(14, "!notset!").sint(15, 1234)
	p.sint(18, int64(ts)+766353820).sint(19, int64(ts)+16).sint(20, int64(ts)-1072050540)
	return p.done()
}

// ---------------------------------------------------------------------------
// Medusa
// ---------------------------------------------------------------------------

type identity struct {
	versionName string
	deviceID    string
	deviceType  string
	osVersion   string
	channel     string
	deviceBrand string
}

var deviceIdentity = identity{
	versionName: "7.1.3.32",
	deviceID:    "1905892595378490",
	deviceType:  "25053RT47C",
	osVersion:   "16",
	channel:     "update_64",
	deviceBrand: "Redmi",
}

func identityFromMap(values map[string]string) identity {
	return identity{
		versionName: values["version_name"],
		deviceID:    values["device_id"],
		deviceType:  values["device_type"],
		osVersion:   values["os_version"],
		channel:     values["channel"],
		deviceBrand: values["device_brand"],
	}
}

func medusa(urlStr string, body []byte, ts uint32, id identity, nonce, randField, packedRand uint32, processNonce string, processStarted int64, layout int) string {
	ohg := layout == LayoutOpenEmulator
	magicV, signKeyValue, licenseV, flagsV := magic, signKey, license, veyraFlags
	if ohg {
		magicV, signKeyValue, licenseV, flagsV = ohgMagic, ohgSignKey, ohgLicense, ohgFlags
	}

	query := ""
	if idx := strings.IndexByte(urlStr, '?'); idx >= 0 {
		query = urlStr[idx+1:]
	} else {
		query = urlStr
	}
	qh := Sm3([]byte(query))
	var bodyHash []byte
	if body == nil {
		bodyHash = make([]byte, 16)
	} else {
		bodyHash = md5Bytes(body)
	}
	var digest []byte
	if ohg {
		digest = openDigest(qh[:], bodyHash, ts)
	} else {
		d := HashF13(qh[:], bodyHash, ts)
		digest = d[:]
	}

	version := id.versionName
	deviceId := id.deviceID
	deviceType := id.deviceType
	osVersion := id.osVersion
	channel := id.channel
	brand := id.deviceBrand
	if brand == "" {
		brand = "HONOR"
	}
	deviceToken := "A" + processNonce
	envLaunch := 100 + nonce%21
	envPid := 10001 + packedRand%2000

	deviceInfo := (&Proto{}).
		sint(1, 1).sint(2, 2).text(3, "8662").text(4, deviceId).
		text(5, deviceToken).text(6, "!noperm!").
		sint(7, -888888).sint(8, -888888).sint(9, 3).sint(10, -888888).
		text(11, "!notset!").text(12, "Asia/Shanghai,8").text(13, "zh_CN").sint(14, 4).
		f32(16, 0).f32(17, 0).f32(18, 0).f32(19, 0).f32(20, 0).f32(21, 0).
		text(22, osVersion).sint(23, 41).sint(24, 36).
		sint(25, processStarted).sint(26, processStarted).sint(27, processStarted).
		sint(28, nowMillis()).sint(29, -1).
		text(30, deviceType).text(31, brand).text(32, deviceType).text(33, deviceType).
		text(34, brand).text(35, brand).text(36, brand).sint(38, 31).done()

	var env []byte
	if ohg {
		env = openEmulatorEnv(ts, deviceId, processStarted)
	} else {
		inner := (&Proto{}).sint(1, int64(ts)).sint(2, -2).sint(4, 200).done()
		env = (&Proto{}).
			sint(1, int64(envLaunch)).sint(2, 247235599).sint(3, 247235596).sint(5, 7).
			text(6, "v04.10.03.04-bugfix").sint(7, int64(envPid)).text(8, channel).
			bytes(12, deviceInfo).bytes(13, inner).text(14, version).done()
	}

	var counters []byte
	if ohg {
		counters = (&Proto{}).sint(1, 694367).sint(2, 694367).sint(3, 694367).sint(5, 694367).done()
	} else {
		counters = (&Proto{}).sint(1, 305).sint(2, 4).sint(3, 694367).sint(5, 1621072674).done()
	}

	msg := &Proto{}
	msg.bytes(1, magicV).sint(2, 5).sint(3, int64(int32(randField)))
	msg.text(4, "8662").text(5, deviceId).text(6, licenseV)
	if !ohg {
		msg.text(7, version)
	}
	msg.text(8, "v04.10.03-ml-android").sint(9, 0x040a0300)
	msg.bytes(10, flagsV).sint(12, int64(ts)).bytes(13, digest)
	msg.bytes(14, qh[:6])
	msg.bytes(15, counters)
	if !ohg {
		msg.text(16, deviceToken)
	}
	msg.sint(17, int64(ts)).text(20, "none")
	if ohg {
		msg.sint(21, int64(ohgStatus))
	} else {
		msg.sint(21, 312)
	}
	msg.bytes(23, env)
	if ohg {
		msg.text(24, ohgJSON)
	} else {
		msg.text(24, veyraJSON)
	}
	message := msg.done()

	keyHash := Sm3(concat(signKeyValue, le32(nonce), signKeyValue))
	high := (nonce >> 16) & 255
	mixed := ((high << 11) | (nonce >> 24)) ^ (high >> 5) ^ high
	seed := le32(^mixed)
	transformed := reverseBytes(concat(flagsV, xmxor(message, keyHash[:])))
	for i := 0; i < len(transformed); i++ {
		transformed[i] ^= seed[(^i)&3]
	}
	check := uint32(0x18000001) | uint32(qh[0]&63)<<14 | uint32(digest[0]&63)<<8
	packed := concat(
		[]byte{0xca}, le32(packedRand), le32(check), transformed,
		[]byte{byte((nonce >> 16) & 255), byte((nonce >> 24) & 255)},
	)
	cipherKey := md5Sum(signKeyValue[:16])
	cipherIv := md5Sum(signKeyValue[16:32])
	encrypted := newCipher(cipherKey[:], ts).encrypt(packed, cipherIv[:])
	prefix := concat(le32(5), magicV)
	tsBytes := le32(ts)
	for i := range prefix {
		prefix[i] ^= tsBytes[i&3]
	}
	out := concat(prefix, []byte{byte(nonce & 255), byte((nonce >> 8) & 255), 0, 1}, encrypted)
	return base64.StdEncoding.EncodeToString(out)
}

// ---------------------------------------------------------------------------
// gorgon（非播放接口签名）
// ---------------------------------------------------------------------------

func gorgon(queryStr string, body []byte, ts uint32, random uint32) string {
	queryDigest := md5.Sum([]byte(queryStr))
	input := make([]byte, 20)
	copy(input[:4], queryDigest[:4])
	if body == nil {
		copy(input[4:8], make([]byte, 16))
	} else {
		bodyDigest := md5.Sum(body)
		copy(input[4:8], bodyDigest[:4])
	}
	copy(input[12:16], le32(67503104))
	binary.BigEndian.PutUint32(input[16:], ts)

	key := []byte{0x4a, 0x40, 0x16, byte((random >> 8) & 255), 0x47, 0x6c, 1, byte(random & 255)}
	state := make([]int, 256)
	for i := range state {
		state[i] = i
	}
	j := 0
	for i := 0; i < 256; i++ {
		j = (j + state[i] + int(key[i%8])) & 255
		state[i], state[j] = state[j], state[i]
	}
	j = 0
	out := make([]byte, len(input))
	for n := 0; n < len(input); n++ {
		i := n + 1
		j = (j + state[i]) & 255
		y := state[j&255]
		state[i] = y
		out[n] = byte((int(input[n]) ^ state[(y+y)&255]) & 255)
	}
	for i := range out {
		value := ((int(out[i]) >> 4) | (int(out[i]) << 4)) & 255
		next := int(out[(i+1)%len(out)])
		rev := uint32((next ^ value) & 255)
		rev = ((rev & 0x55555555) << 1) | ((rev >> 1) & 0x55555555)
		rev = ((rev & 0x33333333) << 2) | ((rev >> 2) & 0x33333333)
		rev = ((rev & 0x0f0f0f0f) << 4) | ((rev >> 4) & 0x0f0f0f0f)
		rev = (rev << 8) | (rev >> 24)
		rev = (rev << 16) | (rev >> 16)
		reversed := rev >> 24
		out[i] = byte((^(reversed ^ 20)) & 255)
	}
	return "8404" + hexText([]byte{byte(random & 255), byte((random >> 8) & 255), 0x40, 1}) + hexText(out)
}

// ---------------------------------------------------------------------------
// query 编码
// ---------------------------------------------------------------------------

func encodeValue(value string) string {
	var b strings.Builder
	for i := 0; i < len(value); i++ {
		c := value[i]
		switch {
		case c >= 0x41 && c <= 0x5a, c >= 0x61 && c <= 0x7a, c >= 0x30 && c <= 0x39,
			c == '-', c == '.', c == '*', c == '_':
			b.WriteByte(c)
		case c == 0x20:
			b.WriteString("%20")
		default:
			b.WriteByte('%')
			b.WriteByte("0123456789ABCDEF"[c>>4])
			b.WriteByte("0123456789ABCDEF"[c&15])
		}
	}
	return strings.ReplaceAll(b.String(), "%7E", "~")
}

func encodeQuery(values map[string]string) string {
	keys := make([]string, 0, len(values))
	for k := range values {
		keys = append(keys, k)
	}
	sort.Strings(keys)
	parts := make([]string, 0, len(keys))
	for _, k := range keys {
		parts = append(parts, encodeValue(k)+"="+encodeValue(values[k]))
	}
	return strings.Join(parts, "&")
}

func cloneValues(values map[string]string) map[string]string {
	out := make(map[string]string, len(values)+2)
	for k, v := range values {
		out[k] = v
	}
	return out
}

// ---------------------------------------------------------------------------
// 进程级随机源与对拍钩子
// ---------------------------------------------------------------------------

var (
	randForTest    func() uint32
	nowForTest     func() int64
	processNonce   string
	processStarted int64
)

func init() {
	buf := make([]byte, 18)
	_, _ = crand.Read(buf)
	processNonce = base64.RawURLEncoding.EncodeToString(buf)
	processStarted = time.Now().UnixMilli()
}

// rnd 对齐 JS 的 rnd()：默认真随机（uint32），可用钩子注入确定性值。
func rnd() uint32 {
	if randForTest != nil {
		return randForTest()
	}
	var b [4]byte
	_, _ = crand.Read(b[:])
	return binary.BigEndian.Uint32(b[:])
}

// nowMillis 对齐 JS 的 Date.now()（毫秒）。
func nowMillis() int64 {
	if nowForTest != nil {
		return nowForTest()
	}
	return time.Now().UnixMilli()
}

// SetRandomForTest 设置确定性随机源（nil 恢复真随机）。
func SetRandomForTest(fn func() uint32) { randForTest = fn }

// SetNowForTest 设置 Date.now() 的替身（nil 恢复真实时钟）。
func SetNowForTest(fn func() int64) { nowForTest = fn }

// SetProcessForTest 设置进程级 nonce / 启动时间，便于与 JS 逐字节对拍。
func SetProcessForTest(nonce string, started int64) {
	processNonce = nonce
	processStarted = started
}

// ---------------------------------------------------------------------------
// 对外签名接口
// ---------------------------------------------------------------------------

// Sign 非播放接口签名。now 为 Unix 秒；内部换算成毫秒以对齐 JS 的
// ticket(now+offset, 毫秒) 与 ts(=now)。
func Sign(base string, values map[string]string, body []byte, now int64) (string, map[string]string) {
	return signWithMillis(base, values, body, now*1000)
}

// SignWithMillis 与 JS sign(base, values, body, now) 完全等价，now 为毫秒，
// 供逐字节对拍使用。
func SignWithMillis(base string, values map[string]string, body []byte, nowMs int64) (string, map[string]string) {
	return signWithMillis(base, values, body, nowMs)
}

func signWithMillis(base string, values map[string]string, body []byte, nowMs int64) (string, map[string]string) {
	ts := uint32(nowMs / 1000)
	for offset := int64(0); offset <= 127; offset++ {
		ticket := nowMs + offset
		all := cloneValues(values)
		all["ts"] = strconv.FormatInt(int64(ts), 10)
		all["_rticket"] = strconv.FormatInt(ticket, 10)
		query := encodeQuery(all)
		if branch(query, body, ts) != 0 {
			continue
		}
		url := base + "?" + query
		gorgonRandom := rnd() & 0xffff
		heliosRandom := rnd()
		medusaNonce, medusaField, medusaPacked := rnd(), rnd(), rnd()
		headers := map[string]string{
			"User-Agent":           appUA,
			"Accept":               "application/json; charset=utf-8,application/x-protobuf",
			"x-ss-req-ticket":      strconv.FormatInt(ticket, 10),
			"x-tt-request-tag":     "t=0;n=0",
			"passport-sdk-version": "50561",
			"sdk-version":          "2",
			"x-xs-from-web":        "0",
			"x-khronos":            strconv.FormatInt(int64(ts), 10),
			"x-ladon":              base64.StdEncoding.EncodeToString(be32(ts)),
			"x-argus":              base64.StdEncoding.EncodeToString(le32(ts)),
			"x-gorgon":             gorgon(query, body, ts, gorgonRandom),
			"x-helios":             helios(ts, heliosRandom, license),
			"x-medusa":             medusa(url, body, ts, deviceIdentity, medusaNonce, medusaField, medusaPacked, processNonce, processStarted, LayoutVeyra),
			"x-tt-dt":              "",
		}
		if body != nil {
			headers["Content-Type"] = "application/json; charset=UTF-8"
			headers["x-vc-bdturing-sdk-version"] = "3.7.2.cn"
			headers["x-ss-stub"] = strings.ToUpper(hexText(md5Bytes(body)))
		}
		return url, headers
	}
	return "", nil
}

// SignPlayback 播放/评论/弹幕接口签名。now 为 Unix 秒；layout 取
// LayoutVeyra 或 LayoutOpenEmulator。
func SignPlayback(base string, values map[string]string, body []byte, now int64, layout int) (string, map[string]string) {
	return signPlaybackWithMillis(base, values, body, now*1000, layout)
}

// SignPlaybackWithMillis 与 JS signPlayback 完全等价，now 为毫秒，供对拍使用。
func SignPlaybackWithMillis(base string, values map[string]string, body []byte, nowMs int64, layout int) (string, map[string]string) {
	return signPlaybackWithMillis(base, values, body, nowMs, layout)
}

func signPlaybackWithMillis(base string, values map[string]string, body []byte, nowMs int64, layout int) (string, map[string]string) {
	ts := uint32(nowMs / 1000)
	if layout != LayoutVeyra {
		layout = LayoutOpenEmulator
	}
	lic := license
	if layout == LayoutOpenEmulator {
		lic = ohgLicense
	}
	for offset := int64(0); offset <= 1023; offset++ {
		ticket := nowMs + offset
		all := cloneValues(values)
		all["_rticket"] = strconv.FormatInt(ticket, 10)
		query := encodeQuery(all)
		if layout == LayoutOpenEmulator {
			if !openDigestSupported(query, body, ts) {
				continue
			}
		} else if branch(query, body, ts) != 0 {
			continue
		}
		url := base + "?" + query
		heliosRandom := rnd()
		medusaNonce, medusaField, medusaPacked := rnd(), rnd(), rnd()
		headers := map[string]string{
			"x-khronos": strconv.FormatInt(int64(ts), 10),
			"x-helios":  helios(ts, heliosRandom, lic),
			"x-medusa":  medusa(url, body, ts, identityFromMap(all), medusaNonce, medusaField, medusaPacked, processNonce, processStarted, layout),
		}
		return url, headers
	}
	return "", nil
}
