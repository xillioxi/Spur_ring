package com.suprring.devices

import android.content.Context
import android.net.ConnectivityManager
import android.net.LinkAddress
import android.net.Network
import android.net.NetworkCapabilities
import android.net.nsd.NsdManager
import android.net.nsd.NsdServiceInfo
import android.net.wifi.WifiManager
import android.os.Build
import org.json.JSONArray
import org.json.JSONObject
import java.io.Closeable
import java.io.IOException
import java.net.DatagramPacket
import java.net.InetAddress
import java.net.InetSocketAddress
import java.net.MulticastSocket
import java.net.NetworkInterface
import java.util.UUID
import kotlin.concurrent.thread

internal data class LanInterface(
  val network: Network,
  val device: NetworkInterface,
  val addresses: List<LinkAddress>,
  val wifi: Boolean,
) {
  /** Only answer unicast requests from an address on this LAN. */
  fun contains(address: InetAddress): Boolean {
    if (address.isAnyLocalAddress || address.isMulticastAddress || address.isLoopbackAddress) return false
    val a = address.address
    return addresses.any { local ->
      val b = local.address.address
      a.size == b.size && local.prefixLength > 0 && (0 until local.prefixLength).all { bit ->
        val mask = 0x80 ushr (bit % 8)
        ((a[bit / 8].toInt() xor b[bit / 8].toInt()) and mask) == 0
      }
    }
  }

  companion object {
    @Suppress("DEPRECATION")
    fun find(context: Context): LanInterface {
      val manager = context.getSystemService(ConnectivityManager::class.java)
      val networks = (listOfNotNull(manager.activeNetwork) + manager.allNetworks.toList()).distinct()
      for (network in networks) {
        val caps = manager.getNetworkCapabilities(network) ?: continue
        val wifi = caps.hasTransport(NetworkCapabilities.TRANSPORT_WIFI)
        if (caps.hasTransport(NetworkCapabilities.TRANSPORT_VPN) ||
          (!wifi && !caps.hasTransport(NetworkCapabilities.TRANSPORT_ETHERNET))) continue
        val links = manager.getLinkProperties(network) ?: continue
        val name = links.interfaceName ?: continue
        val device = NetworkInterface.getByName(name) ?: continue
        return LanInterface(network, device, links.linkAddresses, wifi)
      }
      throw IOException("Connect to Wi-Fi or Ethernet to discover devices.")
    }
  }
}

internal class DeviceLan(
  private val context: Context,
  val code: String,
  val lan: LanInterface,
) : Closeable {
  private val codec = DevicePresence(code)
  private val group = InetAddress.getByName("239.255.83.82")
  private val port = 45832
  private val socket = MulticastSocket(null)
  val isClosed: Boolean get() = socket.isClosed
  private val peers = linkedMapOf<String, Peer>()
  @Volatile private var inventory: JSONObject? = null
  private var lock: WifiManager.MulticastLock? = null
  private val nsd = context.getSystemService(NsdManager::class.java)
  private var registration: NsdManager.RegistrationListener? = null

  private data class Peer(val data: JSONObject, val timestamp: Long, val lastReply: Long)

  init {
    try {
      if (lan.wifi) {
        lock = context.getSystemService(WifiManager::class.java)
          .createMulticastLock("spur-device-presence").apply { acquire() }
      }
      socket.reuseAddress = true
      lan.network.bindSocket(socket)
      socket.bind(InetSocketAddress(port))
      socket.networkInterface = lan.device
      socket.timeToLive = 1
      socket.joinGroup(InetSocketAddress(group, port), lan.device)
      thread(name = "Spur LAN devices", isDaemon = true) { receive() }
    } catch (error: Exception) {
      close()
      throw error
    }
  }

  fun heartbeat(json: String): String {
    val local = codec.localInventory(json)
    inventory = local
    advertise()
    val now = System.currentTimeMillis()
    send(local, group, port, wantReply = true)
    return synchronized(peers) {
      prune(now)
      JSONArray(peers.values.map { it.data }.filter { it.getLong("lastSeen") >= now - PEER_LIFETIME }).toString()
    }
  }

  private fun send(local: JSONObject, address: InetAddress, targetPort: Int, wantReply: Boolean) {
    val bytes = codec.encrypt(local, System.currentTimeMillis(), wantReply)
    socket.send(DatagramPacket(bytes, bytes.size, address, targetPort))
  }

  private fun receive() {
    val buffer = ByteArray(MAX_PACKET + 1)
    val packet = DatagramPacket(buffer, buffer.size)
    while (!socket.isClosed) {
      try {
        packet.length = buffer.size
        socket.receive(packet)
      } catch (_: IOException) {
        // A later heartbeat will reopen a failed socket.
        close()
        return
      }
      try {
        val local = inventory ?: continue
        if (!lan.contains(packet.address)) continue
        val now = System.currentTimeMillis()
        val remote = codec.decrypt(buffer, packet.length, now)
        val id = remote.getString("id")
        if (id == local.getString("id")) continue
        val timestamp = remote.remove("ts") as Long
        val wantReply = remote.remove("wantReply") == true
        remote.put("lastSeen", minOf(now, timestamp))
        val reply = synchronized(peers) {
          prune(now)
          val previous = peers[id]
          if (previous != null && timestamp <= previous.timestamp) return@synchronized false
          if (previous == null && peers.size >= 128) return@synchronized false
          val respond = previous == null || (wantReply && now - previous.lastReply >= 1_000)
          peers[id] = Peer(remote, timestamp, if (respond) now else previous?.lastReply ?: 0L)
          respond
        }
        if (reply) send(local, packet.address, packet.port, wantReply = false)
      } catch (_: Exception) {
        // LAN datagrams can be malformed, unauthenticated, for a different workspace, or stale.
      }
    }
  }

  private fun prune(now: Long) {
    // Keep the replay watermark until this timestamp would fail authentication-time checks,
    // including packets sent by a peer whose clock runs a few seconds ahead of us.
    peers.entries.removeAll { it.value.timestamp < now - PEER_LIFETIME }
  }

  @Synchronized
  private fun advertise() {
    if (registration != null || socket.isClosed) return
    val service = NsdServiceInfo().apply {
      serviceName = "Spur-" + UUID.randomUUID().toString().take(12)
      serviceType = "_spurdevices._udp"
      port = this@DeviceLan.port
      if (Build.VERSION.SDK_INT >= 33) network = lan.network
    }
    val listener = object : NsdManager.RegistrationListener {
      override fun onServiceRegistered(info: NsdServiceInfo) {
        if (socket.isClosed) runCatching { nsd.unregisterService(this) }
      }
      override fun onRegistrationFailed(info: NsdServiceInfo, error: Int) {
        synchronized(this@DeviceLan) {
          if (registration === this) registration = null
        }
      }
      override fun onServiceUnregistered(info: NsdServiceInfo) {}
      override fun onUnregistrationFailed(info: NsdServiceInfo, error: Int) {}
    }
    registration = listener
    try {
      nsd.registerService(service, NsdManager.PROTOCOL_DNS_SD, listener)
    } catch (_: RuntimeException) {
      // Multicast discovery can continue if the system Bonjour service is unavailable.
      registration = null
    }
  }

  @Synchronized
  override fun close() {
    socket.close()
    inventory = null
    registration?.let { listener -> runCatching { nsd.unregisterService(listener) } }
    registration = null
    lock?.let { if (it.isHeld) it.release() }
    lock = null
    synchronized(peers) { peers.clear() }
  }
}
