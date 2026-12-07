// SPDX-License-Identifier: GPL-3.0-only
package com.hongguotv.core

import java.nio.ByteBuffer
import java.nio.ByteOrder
import java.security.MessageDigest
import javax.crypto.Cipher
import javax.crypto.spec.IvParameterSpec
import javax.crypto.spec.SecretKeySpec
import org.bouncycastle.crypto.digests.SM3Digest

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
internal fun sm3(value: ByteArray): ByteArray = SM3Digest().let { d -> d.update(value, 0, value.size); ByteArray(32).also { d.doFinal(it, 0) } }
internal fun aes(mode: String, key: ByteArray, iv: ByteArray, data: ByteArray): ByteArray = Cipher.getInstance("AES/$mode/NoPadding").run {
    init(Cipher.DECRYPT_MODE, SecretKeySpec(key, "AES"), IvParameterSpec(iv)); doFinal(data)
}
internal fun xor(a: ByteArray, b: ByteArray) = ByteArray(a.size) { (a[it].u() xor b[it % b.size].u()).toByte() }
internal fun rol(v: Int, n: Int) = Integer.rotateLeft(v, n)
internal fun ror(v: Int, n: Int) = Integer.rotateRight(v, n)
