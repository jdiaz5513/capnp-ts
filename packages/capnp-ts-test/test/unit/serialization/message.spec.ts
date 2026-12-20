import tap from "tap";

import * as C from "capnp-ts/src/constants";
import { Message } from "capnp-ts/src/serialization";
import { MultiSegmentArena } from "capnp-ts/src/serialization/arena";
import { getFramedSegments, preallocateSegments, unpackFramedSegments } from "capnp-ts/src/serialization/message";
import { pack } from "capnp-ts/src/serialization/packing";
import { padToWord } from "capnp-ts/src/util";
import { Person } from "../../integration/serialization-demo";
import { compareBuffers, readFileBuffer } from "../../util";

const SEGMENTED_PACKED = readFileBuffer("test/data/segmented-packed.bin");
const SEGMENTED_UNPACKED = readFileBuffer("test/data/segmented.bin");

/** Build an unpacked stream frame holding `segmentCount` segments of `segmentWords`, zero words each. */

function makeFrame(segmentCount: number, segmentWords = 1): ArrayBuffer {
  const frame = new ArrayBuffer(padToWord(4 + segmentCount * 4) + segmentCount * segmentWords * 8);
  const dv = new DataView(frame);

  dv.setUint32(0, segmentCount - 1, true);

  for (let i = 0; i < segmentCount; i++) {
    dv.setUint32(4 + i * 4, segmentWords, true);
  }

  return frame;
}

function fromHex(hex: string): ArrayBuffer {
  const bytes = Buffer.from(hex, "hex");
  return bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer;
}

void tap.test("new Message(ArrayBuffer, false)", (t) => {
  const message = new Message(SEGMENTED_UNPACKED, false);

  compareBuffers(t, message.toArrayBuffer(), SEGMENTED_UNPACKED, "should read segmented messages");

  t.end();
});

void tap.test("new Message(Buffer, false)", (t) => {
  const message = new Message(Buffer.from(SEGMENTED_UNPACKED), false);

  compareBuffers(t, message.toArrayBuffer(), SEGMENTED_UNPACKED, "should read messages from a Buffer");

  t.end();
});

void tap.test("new Message(ArrayBuffer)", (t) => {
  const message = new Message(SEGMENTED_PACKED);

  compareBuffers(t, message.toArrayBuffer(), SEGMENTED_UNPACKED, "should read packed messages");

  t.end();
});

void tap.test("new Message(Buffer)", (t) => {
  const message = new Message(Buffer.from(SEGMENTED_PACKED));

  compareBuffers(t, message.toArrayBuffer(), SEGMENTED_UNPACKED, "should read packed messages from a Buffer");

  t.end();
});

void tap.test("new Message(packed) handles runs and spans across segment boundaries", (t) => {
  // Two segments of two and three words. A three-word zero run starts in segment 0 and ends in segment 1.
  const zeroMessage = new Message(Buffer.from("1101020103000201420143", "hex"));

  compareBuffers(
    t,
    zeroMessage.getSegment(0).buffer,
    fromHex("00".repeat(16)),
    "should decode a zero run that fills the first segment"
  );
  compareBuffers(
    t,
    zeroMessage.getSegment(1).buffer,
    fromHex("000000000000000042000000000000004300000000000000"),
    "should carry the rest of the zero run into the next segment"
  );

  // Three one-word segments. A span begins in segment 0 and its payload continues across segments 1 and 2.
  const spanMessage = new Message(
    Buffer.from("110201110101" + "ff" + "ab".repeat(8) + "02" + "ab".repeat(16), "hex")
  );

  for (let i = 0; i < 3; i++) {
    compareBuffers(
      t,
      spanMessage.getSegment(i).buffer,
      fromHex("ab".repeat(8)),
      `should carry the rest of the span across segment boundary ${i + 1}`
    );
  }

  t.end();
});

void tap.test("getFramedSegments()", (t) => {
  t.throws(
    () =>
      getFramedSegments(
        new Uint8Array([
          0x00,
          0x00,
          0x00,
          0x00, // need at least 4 more bytes for an empty message
        ]).buffer
      ),
    "should throw when segment counts are missing"
  );

  t.throws(
    () =>
      getFramedSegments(
        new Uint8Array([
          0x00,
          0x00,
          0x00,
          0x01,
          0x00,
          0x00,
          0x00,
          0x00, // need at least 4 more bytes for the second segment length
        ]).buffer
      ),
    "should throw when there are not enough segment counts"
  );

  t.throws(
    () =>
      getFramedSegments(
        new Uint8Array([
          0x00,
          0x00,
          0x00,
          0x00,
          0x10,
          0x00,
          0x00,
          0x00, // should have 16 words in a single segment
          0x00,
          0x00,
          0x00,
          0x00,
          0x00,
          0x00,
          0x00,
          0x00,
          0x00,
          0x00,
          0x00,
          0x00,
          0x00,
          0x00,
          0x00,
          0x00, // but only get 2
        ]).buffer
      ),
    "should throw when message is truncated"
  );

  t.doesNotThrow(
    () => getFramedSegments(makeFrame(C.MAX_STREAM_SEGMENTS)),
    "should accept the maximum number of segments",
  );

  t.throws(
    () => getFramedSegments(makeFrame(C.MAX_STREAM_SEGMENTS + 1)),
    /CAPNP-TS001/,
    "should throw when there are too many segments",
  );

  t.end();
});

void tap.test("unpackFramedSegments()", (t) => {
  const packed = new Message(makeFrame(C.MAX_STREAM_SEGMENTS), false).toPackedArrayBuffer();

  t.equal(
    unpackFramedSegments(new Uint8Array(packed)).length,
    C.MAX_STREAM_SEGMENTS,
    "should accept the maximum number of segments",
  );

  t.throws(
    () => unpackFramedSegments(new Uint8Array(pack(makeFrame(C.MAX_STREAM_SEGMENTS + 1)))),
    /CAPNP-TS001/,
    "should throw when there are too many segments",
  );

  // Each of these is a single packed word claiming an enormous number of segments, with no header or segment data
  // behind it. The reader used to make up zeroes for everything past the end of the buffer, so the segment loop ran for
  // as many iterations as an attacker asked for, allocating two objects per segment until the process died.

  const BOMBS: [number[], string][] = [
    [[0x07, 0xff, 0xff, 0x7f], "2^23"],
    [[0x07, 0xff, 0xff, 0xff], "2^24"],
    [[0x0f, 0xff, 0xff, 0xff, 0xff], "2^32"],
  ];

  BOMBS.forEach(([word, segments]) => {
    t.throws(
      () => new Message(Buffer.from(word)),
      /CAPNP-TS001/,
      `should reject a claim of ${segments} segments the buffer cannot supply`,
    );
  });

  t.throws(
    () => new Message(new Uint8Array([0x10, 0x01])), // one segment of one word, with no data
    /CAPNP-TS050/,
    "should throw when the segment data is truncated",
  );

  t.throws(
    () => new Message(new Uint8Array([0xf0, 0xff, 0xff, 0xff, 0xff])), // one segment of 2^32 words
    /CAPNP-TS001/,
    "should throw when a segment is larger than the buffer could supply, before allocating it",
  );

  t.throws(
    () => new Message(new Uint8Array([0x01, 0x02])), // three segments, with the rest of the header missing
    /CAPNP-TS050/,
    "should throw when the packed header is truncated",
  );

  t.end();
});

void tap.test("Message.allocateSegment()", (t) => {
  const length = C.DEFAULT_BUFFER_SIZE;

  const m1 = new Message();

  m1.allocateSegment(length);
  m1.allocateSegment(length);

  t.throws(() => m1.getSegment(1));

  // Single segment arenas always grow by slightly more than what was allocated.

  t.equal(
    m1.getSegment(0).buffer.byteLength,
    length * 2 + C.MIN_SINGLE_SEGMENT_GROWTH,
    "should replace existing segments"
  );

  const m2 = new Message(new MultiSegmentArena());

  m2.allocateSegment(length);
  m2.allocateSegment(length);

  t.equal(m2.getSegment(1).buffer.byteLength, length, "should allocate new segments");

  t.end();
});

void tap.test("Message.dump()", (t) => {
  const m1 = new Message(new MultiSegmentArena());

  t.equal(
    m1.dump(),
    `================
No Segments
================
`,
    "should print an empty message"
  );

  const m2 = new Message();

  m2.allocateSegment(16).allocate(16);

  t.equal(
    m2.dump(),
    `================
Segment #0
================

=== buffer[16] ===
00000000: 00 00 00 00 00 00 00 00  00 00 00 00 00 00 00 00    ················
`,
    "should print messages"
  );

  t.end();
});

void tap.test("Message.getSegment()", (t) => {
  const s = new Message(new MultiSegmentArena()).getSegment(0);

  t.equal(s.byteLength, 8, "should preallocate segment 0");

  t.throws(() => new Message().getSegment(1), "should throw when getting out of range segments");

  const m = new Message(new MultiSegmentArena([new ArrayBuffer(2)])); // this is too small to hold the root pointer

  t.throws(() => m.getSegment(0), "should throw when segment 0 is too small");

  t.end();
});

void tap.test("Message.onCreatePointer()", (t) => {
  // This is why you should cache the result of `getList()` calls and use `List.toArray()` liberally...

  const m = new Message();
  const p = m.initRoot(Person);

  t.throws(
    () => {
      for (let i = 0; i < C.DEFAULT_TRAVERSE_LIMIT + 1; i++) p.getPhones();
    },
    "should throw when exceeding the pointer traversal limit"
  );

  t.end();
});

void tap.test("Message.toArrayBuffer()", (t) => {
  t.equal(new Message().toArrayBuffer().byteLength, 16, "should allocate segment 0 before converting");

  t.end();
});

void tap.test("Message.toPackedArrayBuffer()", (t) => {
  const message = new Message(SEGMENTED_UNPACKED, false);

  compareBuffers(t, message.toPackedArrayBuffer(), SEGMENTED_PACKED, "should pack messages properly");

  t.end();
});

void tap.test("preallocateSegments()", (t) => {
  t.throws(
    () => {
      const message = new Message(new MultiSegmentArena());

      preallocateSegments(message);
    },
    "should throw when preallocating an empty arena"
  );

  t.end();
});
