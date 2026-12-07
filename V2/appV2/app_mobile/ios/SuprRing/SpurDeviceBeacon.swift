import CryptoKit
import Foundation

/// An authenticated, display-only snapshot. Bonjour carries only a random instance name.
@objc(SpurDeviceBeacon)
public final class SpurDeviceBeacon: NSObject {
  private struct Inventory: Codable {
    let id: String
    let name: String
    let platform: String
    let apps: [String]
    let mcps: [String]

    var valid: Bool {
      SpurDeviceBeacon.isHex(id, length: 32) && Self.validName(name) &&
        ["android", "ios", "windows", "macos", "linux"].contains(platform) &&
        [apps, mcps].allSatisfy { $0.count <= 512 && $0.allSatisfy(Self.validName) }
    }

    private static func validName(_ value: String) -> Bool {
      !value.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty &&
        value.unicodeScalars.count <= 100 && value.rangeOfCharacter(from: .controlCharacters) == nil
    }

    func fields() -> [String: Any] {
      ["id": id, "name": name, "platform": platform, "apps": apps, "mcps": mcps]
    }
  }

  private struct Presence: Decodable {
    let ts: Int64
    let wantReply: Bool?
  }

  private struct Peer {
    let inventory: Inventory
    let timestamp: Int64
    let lastSeen: Int64
  }

  private static let prefix = Data("SPURD1".utf8)
  private static let maxPacket = 48 * 1024
  private static func isHex(_ value: String, length: Int) -> Bool {
    value.utf8.count == length && value.utf8.allSatisfy { (48...57).contains($0) || (97...102).contains($0) }
  }
  private var key: SymmetricKey?
  private var own: Inventory?
  private var peers: [String: Peer] = [:]
  private var now: Int64 { Int64(Date().timeIntervalSince1970 * 1000) }

  @objc(configureWithCode:inventory:)
  public func configure(code: String, inventory json: String) -> Bool {
    guard Self.isHex(code, length: 64), json.utf8.count <= Self.maxPacket,
          let inventory = try? JSONDecoder().decode(Inventory.self, from: Data(json.utf8)),
          inventory.valid, inventory.platform == "ios" else { return false }
    let digest = SHA256.hash(data: Data(("spur-lan-device-v1:" + code).utf8))
    let newKey = SymmetricKey(data: digest)
    if newKey != key || own?.id != inventory.id { peers.removeAll() }
    key = newKey
    own = inventory
    return true
  }

  @objc(packetWantingReply:)
  public func packet(wantReply: Bool) -> Data? {
    guard let own = own, let key = key else { return nil }
    var fields = own.fields()
    fields["ts"] = now
    if wantReply { fields["wantReply"] = true }
    guard let json = try? JSONSerialization.data(withJSONObject: fields),
          json.count + Self.prefix.count + 28 <= Self.maxPacket,
          let sealed = try? AES.GCM.seal(json, using: key), let combined = sealed.combined else { return nil }
    return Self.prefix + combined
  }

  // Only an authenticated, fresh request may trigger a unicast reply.
  @objc(acceptPacket:)
  public func accept(packet: Data) -> Bool {
    let received = now
    guard let key = key, packet.count <= Self.maxPacket, packet.starts(with: Self.prefix),
          let box = try? AES.GCM.SealedBox(combined: packet.dropFirst(Self.prefix.count)),
          let json = try? AES.GCM.open(box, using: key),
          let item = try? JSONDecoder().decode(Inventory.self, from: json), item.valid, item.id != own?.id,
          let presence = try? JSONDecoder().decode(Presence.self, from: json),
          presence.ts > received - 90_000, presence.ts <= received + 15_000 else { return false }
    if let previous = peers[item.id] {
      guard presence.ts > previous.timestamp else { return false }
    } else if peers.count >= 128 {
      prune(received)
      guard peers.count < 128 else { return false }
    }
    peers[item.id] = Peer(inventory: item, timestamp: presence.ts, lastSeen: min(received, presence.ts))
    return presence.wantReply == true
  }

  private func prune(_ time: Int64) {
    peers = peers.filter { $0.value.lastSeen > time - 90_000 && $0.value.timestamp > time - 90_000 }
  }

  @objc public func snapshot() -> String {
    prune(now)
    let list = peers.keys.sorted().compactMap { id -> [String: Any]? in
      guard let peer = peers[id] else { return nil }
      var fields = peer.inventory.fields()
      fields["lastSeen"] = peer.lastSeen
      return fields
    }
    guard let json = try? JSONSerialization.data(withJSONObject: list) else { return "[]" }
    return String(decoding: json, as: UTF8.self)
  }
}
