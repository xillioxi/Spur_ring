#import <Foundation/Foundation.h>
#import <React/RCTBridgeModule.h>

// The serial NSURLSession delegate queue owns response buffering and promise completion.
@interface SpurMcpHttp : NSObject <RCTBridgeModule, NSURLSessionDataDelegate>
@end

@interface SpurMcpRequest : NSObject
@property (nonatomic, copy) NSString *key;
@property (nonatomic) NSInteger rpcId;
@property (nonatomic) NSUInteger lineStart;
@property (nonatomic, strong) NSMutableData *bytes;
@property (nonatomic, strong) NSMutableArray<NSString *> *eventData;
@property (nonatomic, copy) RCTPromiseResolveBlock resolve;
@property (nonatomic, copy) RCTPromiseRejectBlock reject;
@property (nonatomic, strong) NSURLSessionDataTask *task;
@end
@implementation SpurMcpRequest
@end

@implementation SpurMcpHttp {
  NSURLSession *_session;
  NSMutableDictionary<NSString *, SpurMcpRequest *> *_pending;
}
RCT_EXPORT_MODULE(SpurMcpHttp)
+ (BOOL)requiresMainQueueSetup { return NO; }
- (dispatch_queue_t)methodQueue { return dispatch_get_main_queue(); }

RCT_EXPORT_METHOD(request:(NSString *)key url:(NSString *)url method:(NSString *)method
                  headers:(NSDictionary<NSString *, NSString *> *)headers body:(NSString *)body
                  rpcId:(NSInteger)rpcId resolve:(RCTPromiseResolveBlock)resolve reject:(RCTPromiseRejectBlock)reject) {
  NSURL *target = [NSURL URLWithString:url];
  if (![target.scheme.lowercaseString isEqual:@"https"] || !target.host.length || target.user || target.password ||
      ![@[@"POST", @"GET", @"DELETE"] containsObject:method]) {
    reject(@"MCP_REQUEST", @"The HTTPS request could not be started.", nil);
    return;
  }
  if (!_session) {
    NSURLSessionConfiguration *config = NSURLSessionConfiguration.ephemeralSessionConfiguration;
    config.HTTPShouldSetCookies = NO;
    config.URLCredentialStorage = nil;
    config.URLCache = nil;
    config.timeoutIntervalForResource = 18;
    _session = [NSURLSession sessionWithConfiguration:config delegate:self delegateQueue:NSOperationQueue.mainQueue];
    _pending = [NSMutableDictionary new];
  }
  NSMutableURLRequest *request = [NSMutableURLRequest requestWithURL:target];
  request.HTTPMethod = method;
  request.allHTTPHeaderFields = headers;
  request.HTTPBody = [body dataUsingEncoding:NSUTF8StringEncoding];
  SpurMcpRequest *state = [SpurMcpRequest new];
  state.key = key;
  state.rpcId = rpcId;
  state.bytes = [NSMutableData new];
  state.eventData = [NSMutableArray new];
  state.resolve = resolve;
  state.reject = reject;
  state.task = [_session dataTaskWithRequest:request];
  state.task.taskDescription = key;
  _pending[key] = state;
  [state.task resume];
}

RCT_EXPORT_METHOD(cancel:(NSString *)key) { [_pending[key].task cancel]; }

- (void)URLSession:(NSURLSession *)session task:(NSURLSessionTask *)task
    willPerformHTTPRedirection:(NSHTTPURLResponse *)response newRequest:(NSURLRequest *)request
    completionHandler:(void (^)(NSURLRequest *))completionHandler {
  completionHandler(nil);
}

- (void)finish:(SpurMcpRequest *)state text:(NSString *)text jsonEvent:(BOOL)jsonEvent {
  NSHTTPURLResponse *response = (NSHTTPURLResponse *)state.task.response;
  [_pending removeObjectForKey:state.key];
  if (!text || !response) {
    state.reject(@"MCP_RESPONSE", @"The server response was incomplete or too large. Check your connection and try again.", nil);
  } else {
    state.resolve(@{@"status": @(response.statusCode), @"body": text,
      @"contentType": jsonEvent ? @"application/json" : ([response valueForHTTPHeaderField:@"Content-Type"] ?: @""),
      @"sessionId": [response valueForHTTPHeaderField:@"Mcp-Session-Id"] ?: @""});
  }
  [state.task cancel];
}

- (BOOL)requiresEvent:(SpurMcpRequest *)state {
  NSHTTPURLResponse *res = (NSHTTPURLResponse *)state.task.response;
  return state.rpcId >= 0 && res.statusCode >= 200 && res.statusCode < 300 &&
    [res.MIMEType.lowercaseString isEqual:@"text/event-stream"];
}

- (void)URLSession:(NSURLSession *)session dataTask:(NSURLSessionDataTask *)task didReceiveData:(NSData *)data {
  SpurMcpRequest *state = _pending[task.taskDescription];
  if (!state) return;
  NSUInteger previousSize = state.bytes.length;
  if (previousSize + data.length > 2 * 1024 * 1024) { [self finish:state text:nil jsonEvent:NO]; return; }
  [state.bytes appendData:data];
  if (![self requiresEvent:state]) return;
  const uint8_t *bytes = state.bytes.bytes;
  for (NSUInteger i = previousSize; i < state.bytes.length; i++) {
    if (bytes[i] != '\n') continue;
    NSUInteger len = i - state.lineStart;
    if (len && bytes[i - 1] == '\r') len--;
    NSString *line = [[NSString alloc] initWithBytes:bytes + state.lineStart length:len encoding:NSUTF8StringEncoding];
    state.lineStart = i + 1;
    if (!line) { [self finish:state text:nil jsonEvent:NO]; return; }
    if ([line hasPrefix:@"data:"]) {
      NSString *value = [line substringFromIndex:5];
      [state.eventData addObject:[value hasPrefix:@" "] ? [value substringFromIndex:1] : value];
    } else if (!line.length && state.eventData.count) {
      NSString *message = [state.eventData componentsJoinedByString:@"\n"];
      [state.eventData removeAllObjects];
      if (!message.length) continue;
      id json = [NSJSONSerialization JSONObjectWithData:[message dataUsingEncoding:NSUTF8StringEncoding] options:0 error:nil];
      if ([json isKindOfClass:NSDictionary.class] && [json[@"id"] isEqual:@(state.rpcId)] && !json[@"method"]) {
        [self finish:state text:message jsonEvent:YES];
        return;
      }
    }
  }
}

- (void)URLSession:(NSURLSession *)session task:(NSURLSessionTask *)task didCompleteWithError:(NSError *)error {
  SpurMcpRequest *state = _pending[task.taskDescription];
  if (!state) return;
  NSString *text = error || [self requiresEvent:state] ? nil :
    [[NSString alloc] initWithData:state.bytes encoding:NSUTF8StringEncoding];
  [self finish:state text:text jsonEvent:NO];
}
- (void)invalidate {
  [_session invalidateAndCancel];
}
@end
