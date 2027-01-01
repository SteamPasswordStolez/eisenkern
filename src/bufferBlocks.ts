/** Where a stretch of a block lies. `open`: the block's bytes, while the page can still write into it as it is. */
export interface Stretch {
  buffer: GPUBuffer;
  at: number;
  open: Uint8Array<ArrayBuffer> | null;
}

/** Bytes a block has. */
const BLOCK = 1 << 23;
/** What is larger has a buffer of its own: a block's end that nothing fits into any more is lost. */
const MOST = BLOCK >> 2;
/** Every stretch begins at a multiple of this. */
const STEP = 256;

/**
 * Large buffers that many attributes share, a stretch each.
 *
 * With a buffer an attribute a pass touches hundreds. The browser keeps a list of all a pass touches: it looks each of a bundle's
 * buffers up in it, asks each once whether it may be used when the commands are handed over, and tells the card what state each is
 * to be in, all of that on the one thread of its graphics process that hands on every command. "Approaching Zero Driver Overhead"
 * (GDC 2014) asked the same of OpenGL: what is checked for every buffer is best checked for few.
 *
 * A stretch is never given back, and a block goes when nobody points to it any more: this is for what stays (`Resources.shares`).
 */
export class BufferBlocks {
  private block: GPUBuffer | null = null;
  private open: Uint8Array<ArrayBuffer> | null = null;
  private used = 0;

  constructor(private readonly device: GPUDevice, private readonly usage: number) {}

  /** Room for so many bytes; null: too many to share. */
  take(size: number): Stretch | null {
    if (size > MOST) return null;
    if (!this.block || this.used + size > BLOCK) {
      this.close();
      this.block = this.device.createBuffer({ size: BLOCK, usage: this.usage | GPUBufferUsage.COPY_DST, mappedAtCreation: true });
      this.open = new Uint8Array(this.block.getMappedRange());
      this.used = 0;
    }
    const at = this.used;
    this.used = Math.ceil((at + size) / STEP) * STEP;
    return { buffer: this.block, at, open: this.open };
  }

  /** Before anything is read from it, or sent to it (`of`: if that is the open one): what comes later is sent (`writeBuffer`). */
  close(of = this.block): void {
    if (!this.open || of !== this.block) return;
    this.open = null;
    this.block!.unmap();
  }
}
