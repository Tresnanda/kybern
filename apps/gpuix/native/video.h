// Between `webview.m` and `video.m`, the two halves of `kybern-webview.dylib`.
#import <Foundation/Foundation.h>
/// Queues an event for JS.
void kybernEmit(NSDictionary *event);
BOOL kybernLoopbackHost(NSString *host);
/// Runs a command that is about a video; false when it is not.
BOOL kybernVideoCommand(NSDictionary *command);
