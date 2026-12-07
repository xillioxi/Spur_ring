package com.suprring.yanqiang;

import android.media.AudioFormat;
import android.media.MediaCodec;
import android.media.MediaFormat;
import android.os.SystemClock;
import java.nio.ByteBuffer;
import java.nio.ByteOrder;
import java.util.function.Consumer;

/** One platform Opus decoder per physical take. Output is mono PCM16LE at 16 kHz. */
public final class RingOpusDecoder implements AutoCloseable {
  private final MediaCodec codec;
  private final MediaCodec.BufferInfo info = new MediaCodec.BufferInfo();
  private final Consumer<byte[]> output;
  private final int durationMs;
  private long timeUs;
  private int channels, rate = 48000, phase, samples, sum, size;
  private final byte[] block = new byte[3200];

  public RingOpusDecoder(int channels, int durationMs, Consumer<byte[]> output) throws java.io.IOException {
    this.output = output;
    this.durationMs = durationMs;
    this.channels = channels;
    MediaFormat format = MediaFormat.createAudioFormat("audio/opus", rate, channels);
    byte[] head = {79,112,117,115,72,101,97,100, 1,(byte)channels,0,0, (byte)0x80,(byte)0xbb,0,0, 0,0,0};
    format.setByteBuffer("csd-0", ByteBuffer.wrap(head));
    format.setByteBuffer("csd-1", ByteBuffer.allocate(8).order(ByteOrder.nativeOrder()).putLong(0, 0));
    format.setByteBuffer("csd-2", ByteBuffer.allocate(8).order(ByteOrder.nativeOrder()).putLong(0, 80_000_000));
    codec = MediaCodec.createDecoderByType("audio/opus");
    try { codec.configure(format, null, null, 0); codec.start(); }
    catch (RuntimeException e) { codec.release(); throw e; }
  }

  public void decode(byte[] frame) {
    submit(frame);
    drain(0);
  }

  private void submit(byte[] frame) {
    long deadline = SystemClock.elapsedRealtime() + 1000;
    while (SystemClock.elapsedRealtime() < deadline) {
      int slot = codec.dequeueInputBuffer(10_000);
      if (slot >= 0) {
        if (frame != null) codec.getInputBuffer(slot).put(frame);
        codec.queueInputBuffer(slot, 0, frame == null ? 0 : frame.length, timeUs,
            frame == null ? MediaCodec.BUFFER_FLAG_END_OF_STREAM : 0);
        timeUs += durationMs * 1000L;
        return;
      }
      drain(0);
    }
    throw new IllegalStateException("Opus decoder input timed out");
  }

  private boolean drain(long waitUs) {
    for (;;) {
      int slot = codec.dequeueOutputBuffer(info, waitUs);
      if (slot == MediaCodec.INFO_OUTPUT_FORMAT_CHANGED) {
        MediaFormat f = codec.getOutputFormat();
        rate = f.getInteger(MediaFormat.KEY_SAMPLE_RATE);
        channels = f.getInteger(MediaFormat.KEY_CHANNEL_COUNT);
        if (rate < 16000 || channels < 1 || channels > 2 ||
            (f.containsKey(MediaFormat.KEY_PCM_ENCODING) && f.getInteger(MediaFormat.KEY_PCM_ENCODING) != AudioFormat.ENCODING_PCM_16BIT))
          throw new IllegalStateException("Unsupported PCM decoder output");
        continue;
      }
      if (slot < 0) return false;
      try {
        if (info.size > 0) {
          ByteBuffer b = codec.getOutputBuffer(slot).order(ByteOrder.LITTLE_ENDIAN);
          b.position(info.offset); b.limit(info.offset + info.size);
          while (b.remaining() >= channels * 2) {
            int mono = b.getShort();
            if (channels == 2) mono = (mono + b.getShort()) / 2;
            sum += mono; samples++; phase += 16000;
            if (phase >= rate) {
              int value = sum / samples;
              phase -= rate; sum = samples = 0;
              block[size++] = (byte)value; block[size++] = (byte)(value >> 8);
              if (size == block.length) flush();
            }
          }
        }
      } finally { codec.releaseOutputBuffer(slot, false); }
      if ((info.flags & MediaCodec.BUFFER_FLAG_END_OF_STREAM) != 0) return true;
      waitUs = 0;
    }
  }

  private void flush() {
    if (size > 0) { output.accept(java.util.Arrays.copyOf(block, size)); size = 0; }
  }
  public void finish() {
    submit(null);
    long deadline = SystemClock.elapsedRealtime() + 1500;
    while (SystemClock.elapsedRealtime() < deadline) {
      if (drain(10_000)) { flush(); return; }
    }
    throw new IllegalStateException("Opus decoder output timed out");
  }
  @Override public void close() { codec.release(); }
}
