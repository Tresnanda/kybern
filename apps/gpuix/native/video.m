// A video in a reply (`src/transcript/videoPlayer.ts`) on macOS, and its thumbnail; part of `kybern-webview.dylib`.
// AVFoundation decodes and plays it. Its picture is no view: `<videosurface>` in the GPUIX fork (`videosurface.rs`) takes the
// frames through the C functions at the end and draws them in the window's own scene.
#import <Cocoa/Cocoa.h>
#import <AVFoundation/AVFoundation.h>
#import <CoreVideo/CoreVideo.h>
#import <QuartzCore/QuartzCore.h>
#import "video.h"

@interface KybernVideo : NSObject
@property NSString *identifier;
@property NSNumber *generation;
@property AVPlayer *player;
@property AVPlayerItemVideoOutput *output;
@property id timeObserver;
@property BOOL ended;
/// Where a seek is on its way to, shown until it is there: the player still says the old time meanwhile.
@property NSNumber *seekingTo;
@property BOOL seekExact;
@property BOOL seeking;
/// The newest frame, and its number. Read and written on the main thread, which draws the window.
@property uint64_t serial;
@property (nonatomic) CVPixelBufferRef frame;
@property CGAffineTransform turn;
/// Until then there may be a frame to come although nothing plays: a seek or a pause shows one more.
@property CFTimeInterval settling;
@end

/// By id. Filled before the command's own turn on the main queue: the element that draws a video may come first.
static NSMutableDictionary<NSString *, KybernVideo *> *videos;

@implementation KybernVideo
- (void)setFrame:(CVPixelBufferRef)frame { CVPixelBufferRetain(frame); CVPixelBufferRelease(_frame); _frame = frame; }
- (void)dealloc { CVPixelBufferRelease(_frame); }
// What the controls show: sent when playback changes and ten times a second while it runs.
- (void)report {
  AVPlayerItem *item = self.player.currentItem;
  if (!item) return;
  double time = self.seekingTo ? self.seekingTo.doubleValue : CMTimeGetSeconds(item.currentTime), duration = CMTimeGetSeconds(item.duration);
  NSString *state = item.status == AVPlayerItemStatusFailed ? @"failed" : self.ended ? @"ended"
    : self.player.timeControlStatus == AVPlayerTimeControlStatusPlaying ? @"playing"
    : self.player.timeControlStatus == AVPlayerTimeControlStatusWaitingToPlayAtSpecifiedRate ? @"waiting" : @"paused";
  kybernEmit(@{@"id":self.identifier,@"generation":self.generation,@"type":@"video",@"state":state,@"time":@(isfinite(time) ? MAX(0, time) : 0),@"duration":@(isfinite(duration) ? duration : 0),
    @"muted":@(self.player.muted),@"width":@(item.presentationSize.width),@"height":@(item.presentationSize.height),@"message":item.error.localizedDescription ?: @""});
}
- (void)observeValueForKeyPath:(NSString *)keyPath ofObject:(id)object change:(NSDictionary *)change context:(void *)context {
  dispatch_async(dispatch_get_main_queue(), ^{ self.settling = CACurrentMediaTime() + 1; [self listen]; [self report]; });
}
/// Asks the item for its frames, once what is in the file is known.
- (void)listen {
  AVPlayerItem *item = self.player.currentItem;
  if (self.output || item.status != AVPlayerItemStatusReadyToPlay) return;
  AVAssetTrack *track = [item.asset tracksWithMediaType:AVMediaTypeVideo].firstObject;
  // Filmed on a turned phone: the frames come as they are stored.
  self.turn = track ? track.preferredTransform : CGAffineTransformIdentity;
  NSMutableDictionary *settings = [@{(id)kCVPixelBufferPixelFormatTypeKey:@(kCVPixelFormatType_420YpCbCr8BiPlanarFullRange),
    (id)kCVPixelBufferMetalCompatibilityKey:@YES, (id)kCVPixelBufferIOSurfacePropertiesKey:@{}} mutableCopy];
  // The window is SDR: a phone's HDR recording is brought into its range, as in the thumbnail, instead of looking washed out.
  if ([track hasMediaCharacteristic:AVMediaCharacteristicContainsHDRVideo])
    settings[AVVideoColorPropertiesKey] = @{AVVideoColorPrimariesKey:AVVideoColorPrimaries_ITU_R_709_2, AVVideoTransferFunctionKey:AVVideoTransferFunction_ITU_R_709_2, AVVideoYCbCrMatrixKey:AVVideoYCbCrMatrix_ITU_R_709_2};
  self.output = [[AVPlayerItemVideoOutput alloc] initWithOutputSettings:settings];
  self.output.suppressesPlayerRendering = YES;
  [item addOutput:self.output];
}
/// Asked by the window on every display refresh while the video is in view, so it needs no clock of its own and is not
/// asked at all while it is out of view or the window is hidden.
- (void)pull {
  CFTimeInterval now = CACurrentMediaTime();
  if (!self.output || (self.player.timeControlStatus != AVPlayerTimeControlStatusPlaying && now > self.settling)) return;
  // What is drawn now is seen a refresh later.
  CMTime at = [self.output itemTimeForHostTime:now + 1.0 / 60];
  if (![self.output hasNewPixelBufferForItemTime:at]) return;
  CVPixelBufferRef frame = [self.output copyPixelBufferForItemTime:at itemTimeForDisplay:NULL];
  if (!frame) return;
  self.frame = frame; self.serial++;
  CVPixelBufferRelease(frame);
}
/// One seek at a time, each followed by the newest wish: a press and its release ask twice within a millisecond, and
/// AVPlayer can drop a seek that starts while another runs and carry on from the old place.
- (void)seekTo:(double)seconds exact:(BOOL)exact {
  self.ended = NO; self.seekingTo = @(seconds); self.seekExact = exact;
  if (!self.seeking) [self chaseSeek:0];
}
- (void)chaseSeek:(int)tries {
  if (!self.player || !self.seekingTo) { self.seeking = NO; return; }
  self.seeking = YES; self.settling = DBL_MAX;
  double to = self.seekingTo.doubleValue; BOOL exact = self.seekExact;
  // A drag asks for the nearest frame that is quick to show; letting go asks for the exact one.
  CMTime slack = exact ? kCMTimeZero : CMTimeMakeWithSeconds(0.25, 600);
  __weak KybernVideo *weak = self;
  [self.player seekToTime:CMTimeMakeWithSeconds(to, 600) toleranceBefore:slack toleranceAfter:slack completionHandler:^(BOOL finished) {
    dispatch_async(dispatch_get_main_queue(), ^{
      KybernVideo *video = weak; if (!video) return;
      BOOL newer = video.seekingTo.doubleValue != to || video.seekExact != exact;
      if (newer || (!finished && tries < 3)) { [video chaseSeek:newer ? 0 : tries + 1]; return; }
      video.seeking = NO; video.seekingTo = nil; video.settling = CACurrentMediaTime() + 1; [video report];
    });
  }];
}
- (void)videoEnded:(NSNotification *)note { self.ended = YES; self.settling = CACurrentMediaTime() + 1; [self report]; }
- (void)open:(NSURL *)url mime:(NSString *)mime {
  NSMutableDictionary *options = [NSMutableDictionary new];
  if (@available(macOS 14.0, *)) if (mime.length) options[AVURLAssetOverrideMIMETypeKey] = mime;
  AVPlayerItem *item = [AVPlayerItem playerItemWithAsset:[AVURLAsset URLAssetWithURL:url options:options]];
  self.player = [AVPlayer playerWithPlayerItem:item];
  [item addObserver:self forKeyPath:@"status" options:0 context:NULL];
  [item addObserver:self forKeyPath:@"presentationSize" options:0 context:NULL];
  [self.player addObserver:self forKeyPath:@"timeControlStatus" options:0 context:NULL];
  [NSNotificationCenter.defaultCenter addObserver:self selector:@selector(videoEnded:) name:AVPlayerItemDidPlayToEndTimeNotification object:item];
  __weak KybernVideo *weak = self;
  self.timeObserver = [self.player addPeriodicTimeObserverForInterval:CMTimeMakeWithSeconds(0.1, 600) queue:dispatch_get_main_queue() usingBlock:^(CMTime time) { [weak report]; }];
}
- (void)close {
  self.frame = NULL;
  if (!self.player) return;
  [NSNotificationCenter.defaultCenter removeObserver:self];
  [self.player pause];
  [self.player removeTimeObserver:self.timeObserver]; self.timeObserver = nil;
  [self.player removeObserver:self forKeyPath:@"timeControlStatus"];
  AVPlayerItem *item = self.player.currentItem;
  [item removeObserver:self forKeyPath:@"status"];
  [item removeObserver:self forKeyPath:@"presentationSize"];
  if (self.output) [item removeOutput:self.output];
  self.output = nil;
  [self.player replaceCurrentItemWithPlayerItem:nil]; self.player = nil;
}
- (void)command:(NSDictionary *)cmd {
  NSString *action = cmd[@"action"];
  if ([action isEqual:@"play"]) {
    if (self.ended) [self seekTo:0 exact:YES];
    [self.player play];
  } else if ([action isEqual:@"pause"]) [self.player pause];
  else if ([action isEqual:@"mute"]) self.player.muted = [cmd[@"muted"] boolValue];
  else if ([action isEqual:@"seek"]) [self seekTo:[cmd[@"time"] doubleValue] exact:[cmd[@"exact"] boolValue]];
  [self report];
}
@end

/// A video's address: a file, or a ticket route on this computer (another machine's comes through a loopback relay).
static NSURL *videoURL(NSString *address) {
  NSURL *url = [address isKindOfClass:NSString.class] ? [NSURL URLWithString:address] : nil;
  return url.isFileURL || ([url.scheme isEqual:@"http"] && kybernLoopbackHost(url.host)) ? url : nil;
}
/// One frame of a video as a JPEG at `path`, its size and its length: the reply's thumbnail. A frame a little way in: many
/// videos open on black.
static void videoPoster(NSURL *url, NSString *mime, NSString *path, double width, void (^done)(NSDictionary *value, NSString *error)) {
  NSMutableDictionary *options = [NSMutableDictionary new];
  if (@available(macOS 14.0, *)) if (mime.length) options[AVURLAssetOverrideMIMETypeKey] = mime;
  AVURLAsset *asset = [AVURLAsset URLAssetWithURL:url options:options];
  [asset loadValuesAsynchronouslyForKeys:@[@"duration", @"tracks"] completionHandler:^{
    NSError *error = nil;
    if ([asset statusOfValueForKey:@"tracks" error:&error] != AVKeyValueStatusLoaded || ![asset tracksWithMediaType:AVMediaTypeVideo].count) { done(nil, error.localizedDescription ?: @"No picture in this file."); return; }
    double duration = CMTimeGetSeconds(asset.duration); if (!isfinite(duration)) duration = 0;
    AVAssetImageGenerator *generator = [AVAssetImageGenerator assetImageGeneratorWithAsset:asset];
    generator.appliesPreferredTrackTransform = YES;
    // That very moment: left to itself the generator takes the nearest keyframe, often the black first one.
    generator.requestedTimeToleranceBefore = kCMTimeZero; generator.requestedTimeToleranceAfter = CMTimeMakeWithSeconds(0.5, 600);
    generator.maximumSize = CGSizeMake(width, width);
    CMTime at = CMTimeMakeWithSeconds(MIN(3, duration / 4), 600);
    [generator generateCGImagesAsynchronouslyForTimes:@[[NSValue valueWithCMTime:at]] completionHandler:^(CMTime requested, CGImageRef image, CMTime actual, AVAssetImageGeneratorResult result, NSError *failure) {
      if (generator && result != AVAssetImageGeneratorSucceeded) { done(nil, failure.localizedDescription ?: @"No frame."); return; }
      NSData *jpeg = [[[NSBitmapImageRep alloc] initWithCGImage:image] representationUsingType:NSBitmapImageFileTypeJPEG properties:@{NSImageCompressionFactor: @0.85}];
      if (![jpeg writeToFile:path atomically:YES]) { done(nil, @"The frame could not be saved."); return; }
      done(@{@"width":@(CGImageGetWidth(image)),@"height":@(CGImageGetHeight(image)),@"duration":@(duration)}, nil);
    }];
  }];
}

BOOL kybernVideoCommand(NSDictionary *cmd) {
  NSString *op = cmd[@"op"], *identifier = cmd[@"id"];
  if ([op isEqual:@"poster"]) {
    NSString *rid = cmd[@"rid"]; NSURL *url = videoURL(cmd[@"url"]);
    void (^done)(NSDictionary *, NSString *) = ^(NSDictionary *value, NSString *error) {
      kybernEmit(value ? @{@"id":identifier,@"type":@"frameResult",@"rid":rid,@"ok":@YES,@"value":value} : @{@"id":identifier,@"type":@"frameResult",@"rid":rid,@"ok":@NO,@"message":error});
    };
    if (url) videoPoster(url, cmd[@"mime"], cmd[@"path"], [cmd[@"width"] doubleValue], done); else done(nil, @"Not a video address.");
    return YES;
  }
  KybernVideo *video;
  @synchronized(KybernVideo.class) {
    if (!videos) videos = [NSMutableDictionary new];
    video = videos[identifier];
    if ([op isEqual:@"videoCreate"]) {
      NSURL *url = videoURL(cmd[@"url"]);
      if (video || !url) { kybernEmit(@{@"id":identifier,@"generation":cmd[@"generation"],@"type":@"failed",@"message":@"The video can’t play here."}); return YES; }
      video = [KybernVideo new]; video.identifier = identifier; video.generation = cmd[@"generation"]; video.turn = CGAffineTransformIdentity;
      videos[identifier] = video;
      dispatch_async(dispatch_get_main_queue(), ^{ [video open:url mime:cmd[@"mime"]]; });
      return YES;
    }
    if (!video) return NO;
    if ([op isEqual:@"destroy"]) [videos removeObjectForKey:identifier];
  }
  dispatch_async(dispatch_get_main_queue(), ^{ if ([op isEqual:@"destroy"]) [video close]; else if ([op isEqual:@"video"]) [video command:cmd]; });
  return YES;
}

// For `videosurface.rs`, on the main thread. A video stays readable after its player closed, without a frame.
typedef struct { uint64_t serial; void *pixels; uint64_t texture; float width, height, turn[4]; } KybernVideoFrame;
void *kybern_video_open(const char *identifier) {
  @autoreleasepool { @synchronized(KybernVideo.class) { return (void *)CFBridgingRetain(videos[[NSString stringWithUTF8String:identifier]]); } }
}
void kybern_video_close(void *video) { if (video) CFRelease(video); }
uint64_t kybern_video_serial(void *handle) {
  @autoreleasepool { KybernVideo *video = (__bridge KybernVideo *)handle; [video pull]; return video.serial; }
}
int32_t kybern_video_frame(void *handle, KybernVideoFrame *frame) {
  @autoreleasepool {
    KybernVideo *video = (__bridge KybernVideo *)handle;
    if (!video.frame) return 0;
    CGSize size = CVImageBufferGetDisplaySize(video.frame);
    CGAffineTransform t = video.turn;
    // The track's transform turns the stored picture upright; drawing goes the other way, so it is transposed. Lengths
    // are fractions of a side, so only the quarter turn and the mirroring count.
    BOOL sideways = fabs(t.b) > fabs(t.a);
    float a = sideways ? 0 : t.a < 0 ? -1 : 1, b = sideways ? (t.b < 0 ? -1 : 1) : 0, c = sideways ? (t.c < 0 ? -1 : 1) : 0, d = sideways ? 0 : t.d < 0 ? -1 : 1;
    *frame = (KybernVideoFrame){.serial = video.serial, .pixels = CVPixelBufferRetain(video.frame), .width = sideways ? size.height : size.width, .height = sideways ? size.width : size.height, .turn = {a, b, c, d}};
    return 1;
  }
}
