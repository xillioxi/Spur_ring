package com.suprring.devices

import org.json.JSONArray
import org.json.JSONObject
import java.nio.ByteBuffer
import java.security.MessageDigest
import java.security.SecureRandom
import javax.crypto.Cipher
import javax.crypto.spec.GCMParameterSpec
import javax.crypto.spec.SecretKeySpec

internal const val MAX_PACKET = 48 * 1024
internal const val PEER_LIFETIME = 90_000L
private val magic = "SPURD1".toByteArray(Charsets.US_ASCII)
private val validId = Regex("[0-9a-f]{32}")
private val platforms = setOf("android", "ios", "windows", "macos", "linux")
private val controls = Regex("[\\x00-\\x1f\\x7f]")

internal fun String.deviceLabel(): String {
  val label = replace(controls, " ").trim()
  val count = label.codePointCount(0, label.length)
  return if (count > 100) label.substring(0, label.offsetByCodePoints(0, 100)) else label
}

private fun validLabel(value: Any?): Boolean = value is String && value.isNotBlank() &&
  !controls.containsMatchIn(value) && value.codePointCount(0, value.length) <= 100

/** Authenticated UDP inventory frames shared with the desktop and iOS clients. */
internal class DevicePresence(code: String) {
  private val random = SecureRandom()
  private val key: SecretKeySpec

  init {
    require(code.matches(Regex("[0-9a-f]{64}")))
    val material = ("spur-lan-device-v1:" + code).toByteArray(Charsets.UTF_8)
    key = SecretKeySpec(MessageDigest.getInstance("SHA-256").digest(material), "AES")
  }

  fun localInventory(json: String): JSONObject {
    val input = JSONObject(json)
    val normalized = fields(input)
    require(normalized.getString("platform") == "android")
    // Reserve the nonce/tag, timestamp and optional reply flag before fitting list entries.
    var budget = MAX_PACKET - 128 - normalized.toString().toByteArray(Charsets.UTF_8).size
    for (field in listOf("mcps", "apps")) {
      val values = input.getJSONArray(field)
      val output = normalized.getJSONArray(field)
      for (index in 0 until minOf(values.length(), 512)) {
        val value = (values.opt(index) as? String)?.deviceLabel().orEmpty()
        if (value.isEmpty()) continue
        val bytes = JSONObject.quote(value).toByteArray(Charsets.UTF_8).size + 1
        if (bytes > budget) continue
        budget -= bytes
        output.put(value)
      }
    }
    return normalized
  }

  fun encrypt(inventory: JSONObject, now: Long, wantReply: Boolean): ByteArray {
    val payload = JSONObject(inventory.toString()).put("ts", now)
    if (wantReply) payload.put("wantReply", true)
    val nonce = ByteArray(12).also(random::nextBytes)
    val cipher = Cipher.getInstance("AES/GCM/NoPadding")
    cipher.init(Cipher.ENCRYPT_MODE, key, GCMParameterSpec(128, nonce))
    val frame = magic + nonce + cipher.doFinal(payload.toString().toByteArray(Charsets.UTF_8))
    require(frame.size <= MAX_PACKET)
    return frame
  }

  fun decrypt(bytes: ByteArray, size: Int, now: Long): JSONObject {
    require(size in 35..MAX_PACKET && magic.indices.all { bytes[it] == magic[it] })
    val cipher = Cipher.getInstance("AES/GCM/NoPadding")
    cipher.init(Cipher.DECRYPT_MODE, key, GCMParameterSpec(128, bytes, magic.size, 12))
    val plaintext = cipher.doFinal(bytes, 18, size - 18)
    val input = JSONObject(Charsets.UTF_8.newDecoder().decode(ByteBuffer.wrap(plaintext)).toString())
    val stamp = input.opt("ts")
    require(stamp is Long || stamp is Int)
    val ts = (stamp as Number).toLong()
    require(ts in (now - PEER_LIFETIME)..(now + 15_000))
    val output = fields(input)
    for (field in listOf("apps", "mcps")) {
      val values = input.getJSONArray(field)
      require(values.length() <= 512)
      for (index in 0 until values.length()) {
        val value = values.opt(index)
        require(validLabel(value))
      }
      output.put(field, values)
    }
    val wantReply = input.opt("wantReply")
    require(wantReply == null || wantReply is Boolean)
    return output.put("ts", ts).put("wantReply", wantReply == true)
  }

  private fun fields(input: JSONObject): JSONObject {
    val id = input.opt("id")
    val name = input.opt("name")
    val platform = input.opt("platform")
    require(id is String && validId.matches(id))
    require(validLabel(name))
    require(platform is String && platform in platforms)
    return JSONObject().put("id", id).put("name", name).put("platform", platform)
      .put("apps", JSONArray()).put("mcps", JSONArray())
  }
}
