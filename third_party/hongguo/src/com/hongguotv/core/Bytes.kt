// SPDX-License-Identifier: GPL-3.0-only
package com.hongguotv.core

import java.nio.ByteBuffer
import java.nio.ByteOrder
import java.security.MessageDigest
import javax.crypto.Cipher
import javax.crypto.spec.IvParameterSpec
import javax.crypto.spec.SecretKeySpec

internal fun Byte.u() = toInt() and 255
internal fun hex(value: String): ByteArray {
    require(value.length % 2 == 0)
    return ByteArray(value.length / 2) { value.substring(it * 2, it * 2 + 2).toInt(16).toByte() }
}
internal fun ByteArray.hex() = joinToString("") { "%02x".format(it.u()) }
/* java.util.Base64 是 API 26 才进 Android 的，老电视包（API 22）取流时在
   MediaCrypto/Signer 上抛 NoClassDefFoundError（Failed resolution of Ljava/util/Base64;）。
   用纯 Kotlin 实现标准 base64（+ 号表 + padding），行为与 java.util.Base64 一致，
   不依赖任何高 API 类。输入 decode64 先做 -→+、_→/ 的 url-safe 归一化，与原实现相同。 */
private val B64_STD = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/".toCharArray()
private val B64_INDEX = IntArray(128) { -1 }.also { t ->
    for (i in B64_STD.indices) t[B64_STD[i].code] = i
}
internal fun decode64(s: String): ByteArray {
    val text = s.replace('-', '+').replace('_', '/')
    val out = IntArray(text.length)          // 上界：每字符最多贡献 1 字节，实际只会更少
    var acc = 0
    var bits = 0
    var n = 0
    for (ch in text) {
        if (ch == '=') break
        val v = if (ch.code < 128) B64_INDEX[ch.code] else -1
        if (v < 0) continue                  // 跳过空白/非法字符，与 java.util.Base64 的宽松解码一致
        acc = (acc shl 6) or v
        bits += 6
        if (bits >= 8) {
            bits -= 8
            out[n++] = (acc ushr bits) and 0xff
        }
    }
    val result = ByteArray(n)
    for (i in 0 until n) result[i] = out[i].toByte()
    return result
}
internal fun ByteArray.base64(): String {
    val sb = StringBuilder((size + 2) / 3 * 4)
    var i = 0
    while (i < size) {
        val b0 = this[i].u()
        val b1 = if (i + 1 < size) this[i + 1].u() else 0
        val b2 = if (i + 2 < size) this[i + 2].u() else 0
        sb.append(B64_STD[b0 ushr 2])
        sb.append(B64_STD[((b0 and 3) shl 4) or (b1 ushr 4)])
        sb.append(if (i + 1 < size) B64_STD[((b1 and 15) shl 2) or (b2 ushr 6)] else '=')
        sb.append(if (i + 2 < size) B64_STD[b2 and 63] else '=')
        i += 3
    }
    return sb.toString()
}
internal fun le32(n: Int) = ByteBuffer.allocate(4).order(ByteOrder.LITTLE_ENDIAN).putInt(n).array()
internal fun be32(n: Int) = ByteBuffer.allocate(4).putInt(n).array()
internal fun le64(n: Long) = ByteBuffer.allocate(8).order(ByteOrder.LITTLE_ENDIAN).putLong(n).array()
internal fun ByteArray.i32(at: Int, little: Boolean = false) = ByteBuffer.wrap(this, at, 4).order(if (little) ByteOrder.LITTLE_ENDIAN else ByteOrder.BIG_ENDIAN).int
internal fun ByteArray.u32(at: Int) = i32(at).toLong() and 0xffffffffL
internal fun ByteArray.i64(at: Int, little: Boolean = false) = ByteBuffer.wrap(this, at, 8).order(if (little) ByteOrder.LITTLE_ENDIAN else ByteOrder.BIG_ENDIAN).long
internal fun digest(algorithm: String, value: ByteArray): ByteArray = MessageDigest.getInstance(algorithm).digest(value)
/* 自研 SM3（与 app 侧 HongguoV5.sm3 同一份算法逐行对应）：红果核心 jar 在 app 的
   Java 源码之前单独编译，够不到 HongguoV5；以前为这一处摘要拖整个 BouncyCastle
   进每个 APK。一次性输入、32 字节输出，与原 SM3Digest 的 update+doFinal 等价。 */
private val SM3_IV = intArrayOf(
    0x7380166f, 0x4914b2b9, 0x172442d7, 0xda8a0600.toInt(),
    0xa96f30bc.toInt(), 0x163138aa, 0xe38dee4d.toInt(), 0xb0fb0e4e.toInt()
)
private fun sm3P0(x: Int) = x xor rol(x, 9) xor rol(x, 17)
private fun sm3P1(x: Int) = x xor rol(x, 15) xor rol(x, 23)
internal fun sm3(value: ByteArray): ByteArray {
    val total = ((value.size + 9 + 63) / 64) * 64
    val message = ByteArray(total)
    value.copyInto(message)
    message[value.size] = 0x80.toByte()
    val bits = value.size.toLong() * 8
    for (i in 0 until 8) message[total - 1 - i] = (bits ushr (8 * i)).toByte()
    val v = SM3_IV.copyOf()
    val w = IntArray(68)
    val w1 = IntArray(64)
    var off = 0
    while (off < total) {
        for (i in 0 until 16) {
            w[i] = ((message[off + i * 4].u()) shl 24) or ((message[off + i * 4 + 1].u()) shl 16) or
                ((message[off + i * 4 + 2].u()) shl 8) or message[off + i * 4 + 3].u()
        }
        for (i in 16 until 68) {
            w[i] = sm3P1(w[i - 16] xor w[i - 9] xor rol(w[i - 3], 15)) xor rol(w[i - 13], 7) xor w[i - 6]
        }
        for (i in 0 until 64) w1[i] = w[i] xor w[i + 4]
        var a = v[0]; var b = v[1]; var c = v[2]; var d = v[3]
        var e = v[4]; var f = v[5]; var g = v[6]; var h = v[7]
        for (j in 0 until 64) {
            val t = if (j < 16) 0x79cc4519 else 0x7a879d8a
            val ss1 = rol(rol(a, 12) + e + rol(t, j), 7)
            val ss2 = ss1 xor rol(a, 12)
            val ff = if (j < 16) a xor b xor c else (a and b) or (a and c) or (b and c)
            val gg = if (j < 16) e xor f xor g else (e and f) or (e.inv() and g)
            val tt1 = ff + d + ss2 + w1[j]
            val tt2 = gg + h + ss1 + w[j]
            d = c; c = rol(b, 9); b = a; a = tt1
            h = g; g = rol(f, 19); f = e; e = sm3P0(tt2)
        }
        v[0] = v[0] xor a; v[1] = v[1] xor b; v[2] = v[2] xor c; v[3] = v[3] xor d
        v[4] = v[4] xor e; v[5] = v[5] xor f; v[6] = v[6] xor g; v[7] = v[7] xor h
        off += 64
    }
    val out = ByteArray(32)
    for (i in 0 until 8) {
        out[i * 4] = (v[i] ushr 24).toByte()
        out[i * 4 + 1] = (v[i] ushr 16).toByte()
        out[i * 4 + 2] = (v[i] ushr 8).toByte()
        out[i * 4 + 3] = v[i].toByte()
    }
    return out
}
internal fun aes(mode: String, key: ByteArray, iv: ByteArray, data: ByteArray): ByteArray = Cipher.getInstance("AES/$mode/NoPadding").run {
    init(Cipher.DECRYPT_MODE, SecretKeySpec(key, "AES"), IvParameterSpec(iv)); doFinal(data)
}
internal fun xor(a: ByteArray, b: ByteArray) = ByteArray(a.size) { (a[it].u() xor b[it % b.size].u()).toByte() }
internal fun rol(v: Int, n: Int) = Integer.rotateLeft(v, n)
internal fun ror(v: Int, n: Int) = Integer.rotateRight(v, n)
