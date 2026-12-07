package com.suprring.devices

import com.facebook.react.bridge.Arguments
import com.facebook.react.bridge.Promise
import com.facebook.react.bridge.ReactApplicationContext
import com.facebook.react.bridge.ReactContextBaseJavaModule
import com.facebook.react.bridge.ReactMethod
import com.facebook.react.bridge.ReadableMap
import okhttp3.Call
import okhttp3.Callback
import okhttp3.HttpUrl.Companion.toHttpUrl
import okhttp3.MediaType.Companion.toMediaTypeOrNull
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.RequestBody.Companion.toRequestBody
import okhttp3.Response
import okio.BufferedSource
import org.json.JSONObject
import java.io.IOException
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.TimeUnit

class SpurMcpHttp(context: ReactApplicationContext) : ReactContextBaseJavaModule(context) {
  override fun getName() = "SpurMcpHttp"
  private val client = OkHttpClient.Builder().followRedirects(false).followSslRedirects(false)
    .callTimeout(18, TimeUnit.SECONDS).retryOnConnectionFailure(false).build()
  private val modelClient = client.newBuilder().readTimeout(120, TimeUnit.SECONDS)
    .callTimeout(120, TimeUnit.SECONDS).build()
  private val pending = ConcurrentHashMap<String, Call>()
  private val limit = 2L * 1024 * 1024

  private fun readEvent(source: BufferedSource, rpcId: Int): String {
    var remaining = limit
    val data = mutableListOf<String>()
    while (!source.exhausted() && remaining > 0) {
      val line = source.readUtf8LineStrict(remaining)
      remaining -= line.toByteArray().size + 1
      if (line.isEmpty()) {
        val message = data.joinToString("\n")
        data.clear()
        if (message.isBlank()) continue
        val json = JSONObject(message)
        if (json.opt("id") == rpcId && !json.has("method")) return message
      } else if (line == "data" || line.startsWith("data:")) {
        data.add(line.removePrefix("data").removePrefix(":").removePrefix(" "))
      }
    }
    throw IOException("Incomplete MCP response")
  }

  @ReactMethod
  fun request(key: String, url: String, method: String, headers: ReadableMap, body: String?, rpcId: Int, promise: Promise) {
    try {
      val target = url.toHttpUrl()
      require(target.isHttps && target.username.isEmpty() && target.password.isEmpty())
      require(method in setOf("POST", "GET", "DELETE"))
      val builder = Request.Builder().url(target)
      val keys = headers.keySetIterator()
      while (keys.hasNextKey()) {
        val name = keys.nextKey()
        builder.header(name, requireNotNull(headers.getString(name)))
      }
      val mediaType = if (headers.hasKey("Content-Type")) headers.getString("Content-Type")?.toMediaTypeOrNull() else null
      val transport = if (method == "POST" && url == "https://api.poe.com/v1/chat/completions") modelClient else client
      val call = transport.newCall(builder.method(method, body?.toRequestBody(mediaType)).build())
      pending[key] = call
      call.enqueue(object : Callback {
        override fun onFailure(call: Call, e: IOException) {
          pending.remove(key)
          promise.reject("MCP_NETWORK", "The server could not be reached. Check your connection and try again.")
        }
        override fun onResponse(call: Call, response: Response) {
          try {
            response.use {
              var contentType = it.header("Content-Type").orEmpty()
              val source = it.body?.source()
              val text = when {
                source == null -> ""
                it.isSuccessful && rpcId >= 0 && contentType.substringBefore(';').trim().equals("text/event-stream", true) -> {
                  contentType = "application/json"
                  readEvent(source, rpcId)
                }
                source.request(limit + 1) -> throw IOException("Response too large")
                else -> source.readUtf8()
              }
              promise.resolve(Arguments.createMap().apply {
                putInt("status", it.code)
                putString("contentType", contentType)
                putString("sessionId", it.header("Mcp-Session-Id").orEmpty())
                putString("body", text)
              })
            }
          } catch (_: Exception) {
            promise.reject("MCP_RESPONSE", "The server response was incomplete or too large. Try again.")
          } finally { pending.remove(key) }
        }
      })
    } catch (_: Exception) {
      pending.remove(key)
      promise.reject("MCP_REQUEST", "The HTTPS request could not be started.")
    }
  }

  @ReactMethod fun cancel(key: String) { pending.remove(key)?.cancel() }
  override fun invalidate() {
    client.dispatcher.cancelAll()
    super.invalidate()
  }
}
