import { wordsOf, type Words } from './layout';

/** Dynamic offsets are multiples of this. */
export const UBO_ALIGN = 256;
/**
 * Changed blocks this many cells apart (or nearer) go up in one write: fewer calls for a few unchanged bytes. A call
 * takes the main thread about 2 us, as long as 16 kB more in one that is made anyway.
 */
const GAP = 64;

/**
 * The uniform blocks of a frame's draws, in one buffer. With the next free place for every block of every draw, a
 * draw's offsets would never be those of the frame before. So:
 *  - kept blocks (`keep`) have a place for good. The offsets a draw is recorded with stay right, so its commands
 *    need no recording again, and what was not drawn is not sent. They are written over in place, and only one that
 *    holds something else afterwards (`Words.other`) is sent (`mark`): nine in ten hold what they held;
 *  - frame blocks (`block`) are good until the frame ends: values changed between two draws of one pass.
 *
 * Kept blocks that hold something else in nearly every frame (`busy`: what follows the camera) lie together at the end of
 * the kept ones. Among the others, one here and one there, they would have four times as much go up as is new: Unity's
 * SRP Batcher keeps what changes and what stays in buffers of their own for the same reason.
 */
export class UniformStore {
  readonly buffer: GPUBuffer;
  readonly data: ArrayBuffer;
  readonly words: Words;
  /** Kept blocks lie before it, the frame's after it (bytes). */
  private readonly split: number;
  /** Among the kept ones, where the busy ones begin. */
  private readonly rush: number;
  private at: number;
  private top = 0;
  private busyTop: number;
  /** Given back, by size, and the busy ones. */
  private readonly free = new Map<number, number[]>();
  private readonly freeBusy = new Map<number, number[]>();
  private readonly changed: Uint8Array;

  constructor(private readonly device: GPUDevice, bytes = 1 << 22, frameBytes = 1 << 20, busyBytes = Math.floor((bytes - frameBytes) / 6 / UBO_ALIGN) * UBO_ALIGN) {
    this.data = new ArrayBuffer(bytes);
    this.words = wordsOf(this.data);
    this.split = this.at = bytes - frameBytes;
    this.rush = this.busyTop = this.split - busyBytes;
    this.changed = new Uint8Array(this.split / UBO_ALIGN);
    this.buffer = device.createBuffer({ size: bytes, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST });
  }

  /** The next frame's blocks start over. */
  begin(): void {
    this.at = this.split;
  }

  /** A zeroed block for this frame (-1: no room left). */
  block(size: number): number {
    const at = this.at;
    if (at + size > this.data.byteLength) return -1;
    this.zero(at, size);
    this.at = at + roundUp(size);
    return at;
  }

  /** A block of zeros with a place for good (-1: no room left: use `block`). `busy`: it will hold something else in most frames. */
  keep(size: number, busy = false): number {
    const bytes = roundUp(size);
    const at = (busy ? this.freeBusy : this.free).get(bytes)?.pop();
    if (at !== undefined) {
      this.rewrite(at, bytes);
      return at;
    }
    if (busy && this.busyTop + bytes <= this.split) {
      this.busyTop += bytes;
      return this.busyTop - bytes;
    }
    if (this.top + bytes > this.rush) return -1;
    this.top += bytes;
    return this.top - bytes;
  }

  /** Whoever it was kept for is gone. */
  release(at: number, size: number): void {
    const bytes = roundUp(size);
    const free = at >= this.rush ? this.freeBusy : this.free;
    const list = free.get(bytes);
    if (list) list.push(at);
    else free.set(bytes, [at]);
  }

  /** Empties a kept block to be written again; it goes up with this frame. */
  rewrite(at: number, size: number): void {
    this.zero(at, size);
    this.mark(at, size);
  }

  /** A kept block holds something else than it did: it goes up with this frame. */
  mark(at: number, size: number): void {
    const end = Math.ceil((at + size) / UBO_ALIGN);
    for (let i = at / UBO_ALIGN; i < end; i++) this.changed[i] = 1;
  }

  private zero(at: number, size: number): void {
    this.words.u32.fill(0, at >> 2, (at + size) >> 2);
  }

  /** Sends what this frame wrote (before its commands are submitted). */
  upload(): void {
    this.send(0, this.top);
    this.send(this.rush, this.busyTop);
    if (this.at > this.split) this.device.queue.writeBuffer(this.buffer, this.split, this.data, this.split, this.at - this.split);
  }

  private send(begin: number, end: number): void {
    const { changed } = this;
    const { queue } = this.device;
    const cells = end / UBO_ALIGN;
    let from = -1;
    let to = 0;
    for (let i = begin / UBO_ALIGN; i < cells; i++) {
      if (!changed[i]) continue;
      changed[i] = 0;
      if (from >= 0 && i - to > GAP) {
        queue.writeBuffer(this.buffer, from * UBO_ALIGN, this.data, from * UBO_ALIGN, (to - from) * UBO_ALIGN);
        from = -1;
      }
      if (from < 0) from = i;
      to = i + 1;
    }
    if (from >= 0) queue.writeBuffer(this.buffer, from * UBO_ALIGN, this.data, from * UBO_ALIGN, (to - from) * UBO_ALIGN);
  }
}

function roundUp(size: number): number {
  return Math.max(1, Math.ceil(size / UBO_ALIGN)) * UBO_ALIGN;
}
