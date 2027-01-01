// What the page of a remote screen calls: an access unit in, a picture in a canvas's own format out. The decoder is h264bsd (`build.ts`).
#include <stdlib.h>
#include <string.h>
#include <wasi/api.h>
#include "h264bsd_decoder.h"
#include "h264bsd_dpb.h"
#include "h264bsd_seq_param_set.h"
#include "h264bsd_storage.h"

// Only `h264bsd_decoder.c` declares it.
u32 h264bsdDecodeInternal(storage_t *storage, u8 *bytes, u32 length, u32 *read);

// The C library seeds its allocator with this. Nothing here needs chance, and so the module imports nothing.
__wasi_errno_t __wasi_random_get(uint8_t *at, __wasi_size_t size) { memset(at, 0, size); return 0; }

#define EXPORT(name) __attribute__((export_name(#name))) name

static storage_t *decoder;
static u8 *input, *output;
static u32 input_size, output_size;

/** Forget every picture: another stream begins. */
int EXPORT(reset)(void) {
  if (decoder) { h264bsdShutdown(decoder); free(decoder); }
  decoder = calloc(1, sizeof(storage_t));
  // Each picture comes out as soon as it is decoded.
  return decoder && h264bsdInit(decoder, 1) == 0;
}

/** Where to put an access unit of this many bytes. */
u8 *EXPORT(room)(u32 size) {
  if (size > input_size) { free(input); input = malloc(size); input_size = input ? size : 0; }
  return input;
}

static inline u8 clip(i32 value) { return value < 0 ? 0 : value > 255 ? 255 : (u8)value; }

/** BT.709 in video range, which the engine writes, as RGBA. */
static void paint(const u8 *picture, u32 stride, u32 rows, u32 width, u32 height) {
  const u8 *cb = picture + stride * rows, *cr = cb + (stride / 2) * (rows / 2);
  for (u32 y = 0; y < height; y++) {
    const u8 *line = picture + y * stride, *b = cb + (y / 2) * (stride / 2), *r = cr + (y / 2) * (stride / 2);
    u32 *out = (u32 *)(output + y * width * 4);
    for (u32 x = 0; x < width; x += 2) {
      i32 d = b[x / 2] - 128, e = r[x / 2] - 128;
      i32 red = 459 * e + 128, green = -55 * d - 136 * e + 128, blue = 541 * d + 128;
      for (u32 i = 0; i < 2 && x + i < width; i++) {
        i32 c = 298 * (line[x + i] - 16);
        out[x + i] = 0xff000000u | (u32)clip((c + blue) >> 8) << 16 | (u32)clip((c + green) >> 8) << 8 | clip((c + red) >> 8);
      }
    }
  }
}

/** Decode what was put into `room`. The picture's `width` x `height` pixels, or 0 when it can't be read: then only a new key frame
 *  helps. The coded picture is larger, in whole blocks of 16. */
u8 *EXPORT(decode)(u32 length, u32 width, u32 height) {
  u8 *at = input;
  while (decoder && length) {
    u32 read = 0, result = h264bsdDecodeInternal(decoder, at, length, &read);
    if (result != H264BSD_RDY && result != H264BSD_HDRS_RDY && result != H264BSD_PIC_RDY) return 0;
    if (result == H264BSD_PIC_RDY) {
      u32 stride = decoder->activeSps->picWidthInMbs * 16, rows = decoder->activeSps->picHeightInMbs * 16;
      dpbOutPicture_t *picture = h264bsdDpbOutputPicture(decoder->dpb);
      // It fills what it couldn't read with grey or with what is around it. That is no picture of anybody's screen.
      if (picture && picture->numErrMbs) return 0;
      if (!picture || !width || !height || width > stride || height > rows) return 0;
      if (width * height * 4 > output_size) { free(output); output_size = width * height * 4; output = malloc(output_size); }
      if (!output) { output_size = 0; return 0; }
      paint(picture->data, stride, rows, width, height);
      return output;
    }
    if (read > length) return 0;
    at += read;
    length -= read;
  }
  return 0;
}
