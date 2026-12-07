package com.suprring.yanqiang

import android.content.Context
import android.security.keystore.KeyGenParameterSpec
import android.security.keystore.KeyProperties
import android.util.Base64
import com.facebook.react.bridge.Arguments
import com.facebook.react.bridge.Promise
import com.facebook.react.bridge.ReactApplicationContext
import com.facebook.react.bridge.ReactContextBaseJavaModule
import com.facebook.react.bridge.ReactMethod
import com.facebook.react.bridge.ReadableArray
import java.security.KeyStore
import java.security.MessageDigest
import java.util.UUID
import javax.crypto.Cipher
import javax.crypto.KeyGenerator
import javax.crypto.Mac
import javax.crypto.SecretKey
import javax.crypto.spec.GCMParameterSpec
import javax.crypto.spec.SecretKeySpec

/** Stores device bearer credentials encrypted by a non-exportable Android Keystore key. */
class SpurIdentityModule(context: ReactApplicationContext) : ReactContextBaseJavaModule(context) {
  override fun getName() = "SpurIdentity"

  private val preferences = context.getSharedPreferences("spur_identity_v1", Context.MODE_PRIVATE)
  private val keyAlias = "com.suprring.identity.aes.v1"

  private companion object {
    // Derive a domain-specific signing key once. Comparing a screenful of controls
    // then needs no additional Android Keystore round trips.
    val workflowMacKey by lazy {
      val alias = "com.suprring.workflow.hmac.v1"
      val store = KeyStore.getInstance("AndroidKeyStore").apply { load(null) }
      val key = store.getKey(alias, null) as? SecretKey ?: KeyGenerator.getInstance(
        KeyProperties.KEY_ALGORITHM_HMAC_SHA256, "AndroidKeyStore",
      ).run {
        init(KeyGenParameterSpec.Builder(alias, KeyProperties.PURPOSE_SIGN)
          .setDigests(KeyProperties.DIGEST_SHA256).build())
        generateKey()
      }
      val mac = Mac.getInstance("HmacSHA256").apply { init(key) }
      SecretKeySpec(mac.doFinal("Spur phone workflow fingerprints v1".toByteArray(Charsets.UTF_8)), "HmacSHA256")
    }
    const val hex = "0123456789abcdef"
  }

  @ReactMethod
  fun phoneWorkflowFingerprints(values: ReadableArray, promise: Promise) {
    try {
      require(values.size() in 1..256)
      val mac = Mac.getInstance("HmacSHA256").apply { init(workflowMacKey) }
      val result = Arguments.createArray()
      for (index in 0 until values.size()) {
        val value = requireNotNull(values.getString(index))
        require(value.length <= 4096)
        val digest = mac.doFinal(value.toByteArray(Charsets.UTF_8))
        result.pushString(buildString(64) {
          for (byte in digest) {
            val n = byte.toInt() and 255
            append(hex[n ushr 4])
            append(hex[n and 15])
          }
        })
      }
      promise.resolve(result)
    } catch (_: Exception) {
      promise.reject("WORKFLOW_FINGERPRINT", "Local workflow fingerprint unavailable.")
    }
  }

  private fun encryptionKey(): SecretKey {
    val store = KeyStore.getInstance("AndroidKeyStore").apply { load(null) }
    (store.getKey(keyAlias, null) as? SecretKey)?.let { return it }
    val generator = KeyGenerator.getInstance(KeyProperties.KEY_ALGORITHM_AES, "AndroidKeyStore")
    generator.init(
      KeyGenParameterSpec.Builder(
        keyAlias,
        KeyProperties.PURPOSE_ENCRYPT or KeyProperties.PURPOSE_DECRYPT,
      )
        .setBlockModes(KeyProperties.BLOCK_MODE_GCM)
        .setEncryptionPaddings(KeyProperties.ENCRYPTION_PADDING_NONE)
        .setRandomizedEncryptionRequired(true)
        .build(),
    )
    return generator.generateKey()
  }

  private fun preferenceKey(scope: String): String =
    MessageDigest.getInstance("SHA-256")
      .digest(scope.toByteArray(Charsets.UTF_8))
      .joinToString("") { "%02x".format(it) }

  @ReactMethod
  fun read(scope: String, promise: Promise) {
    try {
      if (scope.isBlank() || scope.length > 512) throw IllegalArgumentException("Invalid secure scope")
      val stored = preferences.getString(preferenceKey(scope), null)
      if (stored == null) {
        promise.resolve(null)
        return
      }
      val bytes = Base64.decode(stored, Base64.NO_WRAP)
      if (bytes.size <= 12) throw IllegalStateException("Invalid secure value")
      val iv = bytes.copyOfRange(0, 12)
      val ciphertext = bytes.copyOfRange(12, bytes.size)
      val cipher = Cipher.getInstance("AES/GCM/NoPadding")
      cipher.init(Cipher.DECRYPT_MODE, encryptionKey(), GCMParameterSpec(128, iv))
      promise.resolve(String(cipher.doFinal(ciphertext), Charsets.UTF_8))
    } catch (error: Exception) {
      promise.reject("KEYSTORE_READ", "Couldn’t read secure credentials. Action stopped.", error)
    }
  }

  // These assets are present only in privately provisioned builds.
  @ReactMethod
  fun memoryTestKey(promise: Promise) {
    readTestKey("memory-test/elevenlabs", "MEMORY_TEST_KEY", promise)
  }

  @ReactMethod
  fun poeTestKey(promise: Promise) {
    readTestKey("spur-private/poe", "POE_TEST_KEY", promise)
  }

  @ReactMethod
  fun deviceGroupTestCode(promise: Promise) {
    readTestKey("spur-private/device-group", "DEVICE_GROUP_TEST_CODE", promise)
  }

  private fun readTestKey(asset: String, code: String, promise: Promise) {
    try {
      val value = reactApplicationContext.assets.open(asset)
        .bufferedReader(Charsets.UTF_8).use { it.readText().trim() }
      promise.resolve(value.ifEmpty { null })
    } catch (_: java.io.FileNotFoundException) {
      promise.resolve(null)
    } catch (error: java.io.IOException) {
      promise.reject(code, "Couldn’t read the test configuration.", error)
    }
  }

  @ReactMethod
  fun write(scope: String, value: String, promise: Promise) {
    try {
      if (scope.isBlank() || scope.length > 512 || value.toByteArray(Charsets.UTF_8).size >= 1_000_000) {
        throw IllegalArgumentException("Invalid secure value")
      }
      val cipher = Cipher.getInstance("AES/GCM/NoPadding")
      cipher.init(Cipher.ENCRYPT_MODE, encryptionKey())
      val ciphertext = cipher.doFinal(value.toByteArray(Charsets.UTF_8))
      val stored = Base64.encodeToString(cipher.iv + ciphertext, Base64.NO_WRAP)
      val saved = preferences.edit().putString(preferenceKey(scope), stored).commit()
      if (!saved) throw IllegalStateException("Secure value was not persisted")
      promise.resolve(true)
    } catch (error: Exception) {
      promise.reject("KEYSTORE_WRITE", "Couldn’t save credentials. Action stopped.", error)
    }
  }

  @ReactMethod
  fun newId(promise: Promise) {
    promise.resolve(UUID.randomUUID().toString().lowercase())
  }
}
