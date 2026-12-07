#import <React/RCTBridgeModule.h>
#import <React/RCTInvalidating.h>
#import <Security/Security.h>
#import <CommonCrypto/CommonDigest.h>
#import <UIKit/UIKit.h>
#import <arpa/inet.h>
#import <fcntl.h>
#import <ifaddrs.h>
#import <net/if.h>
#import <string.h>
#import <sys/socket.h>
#import <unistd.h>
#import "SuprRing-Swift.h"

static NSString *const serviceType = @"_spurdevices._udp.";
static const size_t maximumPacketLength = 48 * 1024;

// Bonjour results can contain several addresses. Only use directly attached Wi-Fi or Ethernet
// subnets, including scoped IPv6 links. A service record alone does not authorize a WAN target.
static BOOL onLocalLink(const struct sockaddr *address, socklen_t length) {
  BOOL v4 = address->sa_family == AF_INET;
  if (v4 ? length < sizeof(struct sockaddr_in) :
      (address->sa_family != AF_INET6 || length < sizeof(struct sockaddr_in6))) return NO;
  const struct sockaddr_in *ip4 = (const struct sockaddr_in *)address;
  const struct sockaddr_in6 *ip6 = (const struct sockaddr_in6 *)address;
  if (v4) {
    uint32_t host = ntohl(ip4->sin_addr.s_addr);
    if (!host || IN_MULTICAST(host) || host == INADDR_BROADCAST || (host >> 24) == 127) return NO;
  } else if (IN6_IS_ADDR_UNSPECIFIED(&ip6->sin6_addr) || IN6_IS_ADDR_MULTICAST(&ip6->sin6_addr) ||
             IN6_IS_ADDR_LOOPBACK(&ip6->sin6_addr) || IN6_IS_ADDR_V4MAPPED(&ip6->sin6_addr)) {
    return NO;
  }
  struct ifaddrs *interfaces = NULL;
  if (getifaddrs(&interfaces) != 0) return NO;
  BOOL matched = NO;
  for (struct ifaddrs *entry = interfaces; entry && !matched; entry = entry->ifa_next) {
    if (!entry->ifa_addr || !entry->ifa_netmask || entry->ifa_addr->sa_family != address->sa_family ||
        !(entry->ifa_flags & IFF_UP) || (entry->ifa_flags & (IFF_LOOPBACK | IFF_POINTOPOINT))) continue;
    if (strncmp(entry->ifa_name, "en", 2) && strncmp(entry->ifa_name, "bridge", 6)) continue;
    if (v4) {
      uint32_t local = ((struct sockaddr_in *)entry->ifa_addr)->sin_addr.s_addr;
      uint32_t mask = ((struct sockaddr_in *)entry->ifa_netmask)->sin_addr.s_addr;
      uint32_t peer = ip4->sin_addr.s_addr;
      BOOL hasBroadcast = ntohl(mask) < 0xfffffffe;
      matched = mask && (local & mask) == (peer & mask) && (!hasBroadcast || (peer | mask) != INADDR_BROADCAST);
    } else {
      if (ip6->sin6_scope_id && ip6->sin6_scope_id != if_nametoindex(entry->ifa_name)) continue;
      const uint8_t *local = ((struct sockaddr_in6 *)entry->ifa_addr)->sin6_addr.s6_addr;
      const uint8_t *mask = ((struct sockaddr_in6 *)entry->ifa_netmask)->sin6_addr.s6_addr;
      if (!mask[0]) continue;
      matched = YES;
      for (size_t i = 0; i < 16; i++) {
        if ((local[i] & mask[i]) != (ip6->sin6_addr.s6_addr[i] & mask[i])) { matched = NO; break; }
      }
    }
  }
  freeifaddrs(interfaces);
  return matched;
}

// Both families listen on the port published in DNS-SD. Replies to a heartbeat arrive at
// the same bound socket used for sendto. No application socket joins a multicast group.
static int boundSocket(int family, uint16_t *port) {
  int fd = socket(family, SOCK_DGRAM, IPPROTO_UDP);
  if (fd < 0) return -1;
  int one = 1;
  if (fcntl(fd, F_SETFL, O_NONBLOCK) < 0 ||
      setsockopt(fd, SOL_SOCKET, SO_DONTROUTE, &one, sizeof(one)) < 0) goto fail;
  if (family == AF_INET) {
    struct sockaddr_in addr = { .sin_len = sizeof(addr), .sin_family = AF_INET, .sin_port = htons(*port) };
    socklen_t len = sizeof(addr);
    if (setsockopt(fd, IPPROTO_IP, IP_TTL, &one, sizeof(one)) < 0 ||
        bind(fd, (struct sockaddr *)&addr, len) < 0 || getsockname(fd, (struct sockaddr *)&addr, &len) < 0) goto fail;
    *port = ntohs(addr.sin_port);
  } else {
    struct sockaddr_in6 addr = { .sin6_len = sizeof(addr), .sin6_family = AF_INET6, .sin6_port = htons(*port) };
    socklen_t len = sizeof(addr);
    if (setsockopt(fd, IPPROTO_IPV6, IPV6_V6ONLY, &one, sizeof(one)) < 0 ||
        setsockopt(fd, IPPROTO_IPV6, IPV6_UNICAST_HOPS, &one, sizeof(one)) < 0 ||
        bind(fd, (struct sockaddr *)&addr, len) < 0 || getsockname(fd, (struct sockaddr *)&addr, &len) < 0) goto fail;
    *port = ntohs(addr.sin6_port);
  }
  return fd;
fail:
  close(fd);
  return -1;
}

@interface SpurDevices : NSObject <RCTBridgeModule, RCTInvalidating, NSNetServiceDelegate, NSNetServiceBrowserDelegate>
@end

@implementation SpurDevices {
  SpurDeviceBeacon *_beacon;
  NSNetService *_published;
  NSNetServiceBrowser *_browser;
  NSMutableDictionary<NSString *, NSNetService *> *_services;
  dispatch_source_t _read4, _read6;
  int _fd4, _fd6;
  NSString *_networkError;
}

RCT_EXPORT_MODULE(SpurDevices)
+ (BOOL)requiresMainQueueSetup { return NO; }
- (dispatch_queue_t)methodQueue { return dispatch_get_main_queue(); }

RCT_EXPORT_METHOD(inventory:(RCTPromiseResolveBlock)resolve rejecter:(RCTPromiseRejectBlock)reject) {
  NSDictionary *schemes = @{@"googledrive": @"Google Drive", @"googlegmail": @"Gmail", @"instagram": @"Instagram",
    @"ms-outlook": @"Outlook", @"notion": @"Notion", @"slack": @"Slack", @"tg": @"Telegram",
    @"weixin": @"WeChat", @"whatsapp": @"WhatsApp", @"youtube": @"YouTube"};
  NSMutableArray *apps = [NSMutableArray arrayWithObject:@"Spur"];
  for (NSString *scheme in schemes) {
    NSURL *url = [NSURL URLWithString:[scheme stringByAppendingString:@"://"]];
    if (url && [UIApplication.sharedApplication canOpenURL:url]) [apps addObject:schemes[scheme]];
  }
  [apps sortUsingSelector:@selector(localizedCaseInsensitiveCompare:)];
  NSString *name = UIDevice.currentDevice.name;
  if (name.length == 0 || name.length > 100 || [name rangeOfCharacterFromSet:NSCharacterSet.controlCharacterSet].location != NSNotFound)
    name = UIDevice.currentDevice.model;
  resolve(@{@"name": name, @"platform": @"ios", @"apps": apps, @"mcps": @[]});
}

RCT_EXPORT_METHOD(mcpPkceChallenge:(NSString *)verifier resolver:(RCTPromiseResolveBlock)resolve rejecter:(RCTPromiseRejectBlock)reject) {
  NSData *data = [verifier dataUsingEncoding:NSASCIIStringEncoding];
  if (!data) { reject(@"PKCE_UNAVAILABLE", @"Invalid sign-in verifier.", nil); return; }
  unsigned char digest[CC_SHA256_DIGEST_LENGTH];
  CC_SHA256(data.bytes, (CC_LONG)data.length, digest);
  NSString *base64 = [[NSData dataWithBytes:digest length:sizeof(digest)] base64EncodedStringWithOptions:0];
  resolve([[[base64 stringByReplacingOccurrencesOfString:@"+" withString:@"-"]
    stringByReplacingOccurrencesOfString:@"/" withString:@"_"] stringByReplacingOccurrencesOfString:@"=" withString:@""]);
}

RCT_EXPORT_METHOD(randomHex:(NSInteger)count resolver:(RCTPromiseResolveBlock)resolve rejecter:(RCTPromiseRejectBlock)reject) {
  uint8_t bytes[32];
  if ((count != 16 && count != 32) || SecRandomCopyBytes(kSecRandomDefault, count, bytes) != errSecSuccess) {
    reject(@"RANDOM_FAILED", @"Could not generate a device identity or pairing code.", nil);
    return;
  }
  NSMutableString *hex = [[NSMutableString alloc] initWithCapacity:count * 2];
  for (NSInteger i = 0; i < count; i++) [hex appendFormat:@"%02x", (unsigned int)bytes[i]];
  resolve(hex);
}

- (dispatch_source_t)readSourceForSocket:(int)fd {
  dispatch_source_t source = dispatch_source_create(DISPATCH_SOURCE_TYPE_READ, fd, 0, dispatch_get_main_queue());
  __weak SpurDevices *weakSelf = self;
  dispatch_source_set_event_handler(source, ^{ [weakSelf receiveFromSocket:fd]; });
  dispatch_source_set_cancel_handler(source, ^{ close(fd); });
  dispatch_resume(source);
  return source;
}

- (BOOL)startDiscovery {
  uint16_t port = 0;
  _fd4 = boundSocket(AF_INET, &port);
  _fd6 = boundSocket(AF_INET6, &port);
  if (_fd4 < 0 && _fd6 < 0) return NO;
  if (_fd4 >= 0) _read4 = [self readSourceForSocket:_fd4];
  if (_fd6 >= 0) _read6 = [self readSourceForSocket:_fd6];
  _services = [NSMutableDictionary new];
  _published = [[NSNetService alloc] initWithDomain:@"local." type:serviceType name:NSUUID.UUID.UUIDString port:port];
  _published.delegate = self;
  [_published publish];
  _browser = [NSNetServiceBrowser new];
  _browser.delegate = self;
  [_browser searchForServicesOfType:serviceType inDomain:@"local."];
  return YES;
}

- (void)sendPacket:(NSData *)packet address:(const struct sockaddr *)address length:(socklen_t)length {
  if (!packet || !onLocalLink(address, length)) return;
  int fd = address->sa_family == AF_INET ? _fd4 : _fd6;
  if (fd >= 0) sendto(fd, packet.bytes, packet.length, 0, address, length);
}

- (void)sendPacket:(NSData *)packet toService:(NSNetService *)service {
  // Some DNS-SD implementations resolve to both A and AAAA. Authenticated timestamps
  // deduplicate a heartbeat arriving via both interfaces.
  for (NSData *address in service.addresses) {
    if (address.length < sizeof(struct sockaddr) || address.length > sizeof(struct sockaddr_storage)) continue;
    [self sendPacket:packet address:address.bytes length:(socklen_t)address.length];
  }
}

- (void)receiveFromSocket:(int)fd {
  if (!_beacon || (fd != _fd4 && fd != _fd6)) return;
  uint8_t buffer[48 * 1024 + 1];
  for (NSUInteger i = 0; i < 8; i++) {
    struct sockaddr_storage remote = {0};
    socklen_t length = sizeof(remote);
    ssize_t size = recvfrom(fd, buffer, sizeof(buffer), 0, (struct sockaddr *)&remote, &length);
    if (size < 0) break;
    if (size < 34 || size > maximumPacketLength || memcmp(buffer, "SPURD1", 6) != 0 ||
        !onLocalLink((struct sockaddr *)&remote, length)) continue;
    if ([_beacon acceptPacket:[NSData dataWithBytes:buffer length:(NSUInteger)size]]) {
      [self sendPacket:[_beacon packetWantingReply:NO] address:(struct sockaddr *)&remote length:length];
    }
  }
}

- (void)netServiceBrowser:(NSNetServiceBrowser *)browser didFindService:(NSNetService *)service moreComing:(BOOL)more {
  if (browser != _browser || [service.name isEqualToString:_published.name] || _services[service.name] || _services.count >= 128) return;
  _services[service.name] = service;
  service.delegate = self;
  [service resolveWithTimeout:5];
}

- (void)netServiceBrowser:(NSNetServiceBrowser *)browser didRemoveService:(NSNetService *)service moreComing:(BOOL)more {
  if (browser != _browser) return;
  NSNetService *current = _services[service.name];
  current.delegate = nil;
  [current stop];
  [_services removeObjectForKey:service.name];
}

- (void)netServiceDidResolveAddress:(NSNetService *)service {
  if (_services[service.name] == service) [self sendPacket:[_beacon packetWantingReply:YES] toService:service];
}

- (void)netServiceBrowser:(NSNetServiceBrowser *)browser didNotSearch:(NSDictionary<NSString *, NSNumber *> *)error {
  if (browser == _browser) _networkError = @"Local discovery is unavailable. Check Wi-Fi and allow Local Network access for Spur in Settings.";
}
- (void)netService:(NSNetService *)service didNotPublish:(NSDictionary<NSString *, NSNumber *> *)error {
  if (service == _published) _networkError = @"Could not advertise this device. Check Wi-Fi and allow Local Network access for Spur in Settings.";
}

RCT_EXPORT_METHOD(lanHeartbeat:(NSString *)code device:(NSString *)json resolver:(RCTPromiseResolveBlock)resolve rejecter:(RCTPromiseRejectBlock)reject) {
  if (_networkError) {
    NSString *error = _networkError;
    [self stopDiscovery];
    reject(@"LAN_UNAVAILABLE", error, nil);
    return;
  }
  if (!_beacon) _beacon = [SpurDeviceBeacon new];
  if (![_beacon configureWithCode:code inventory:json]) {
    [self stopDiscovery];
    reject(@"INVALID_INVENTORY", @"The device inventory or pairing code is invalid.", nil);
    return;
  }
  NSData *packet = [_beacon packetWantingReply:YES];
  if (!packet) {
    [self stopDiscovery];
    reject(@"INVALID_INVENTORY", @"The device inventory exceeds the local discovery packet limit.", nil);
    return;
  }
  if (!_browser && ![self startDiscovery]) {
    [self stopDiscovery];
    reject(@"LAN_UNAVAILABLE", @"Could not open a local device discovery socket.", nil);
    return;
  }
  for (NSNetService *service in _services.allValues) {
    if (service.addresses.count) [self sendPacket:packet toService:service];
    else [service resolveWithTimeout:5];
  }
  // Allow a refresh to include unicast responses on this trip around the LAN.
  SpurDeviceBeacon *session = _beacon;
  dispatch_after(dispatch_time(DISPATCH_TIME_NOW, 650 * NSEC_PER_MSEC), dispatch_get_main_queue(), ^{
    if (session != self->_beacon) { resolve(@"[]"); return; }
    if (self->_networkError) {
      NSString *error = self->_networkError;
      [self stopDiscovery];
      reject(@"LAN_UNAVAILABLE", error, nil);
    } else resolve([session snapshot]);
  });
}

- (void)stopDiscovery {
  _browser.delegate = nil;
  [_browser stop];
  _browser = nil;
  _published.delegate = nil;
  [_published stop];
  _published = nil;
  for (NSNetService *service in _services.allValues) { service.delegate = nil; [service stop]; }
  _services = nil;
  if (_read4) { dispatch_source_cancel(_read4); _read4 = nil; }
  if (_read6) { dispatch_source_cancel(_read6); _read6 = nil; }
  _fd4 = _fd6 = -1;
  _networkError = nil;
  _beacon = nil;
}

RCT_EXPORT_METHOD(stopLan) { [self stopDiscovery]; }
- (void)invalidate {
  if ([NSThread isMainThread]) [self stopDiscovery];
  else dispatch_async(dispatch_get_main_queue(), ^{ [self stopDiscovery]; });
}
@end
