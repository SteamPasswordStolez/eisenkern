/**
 * Opens the canvas the pictures go to (`seenThrough`: one that what lies behind it is to be seen through).
 *
 * Chrome lays alpha 1 over every picture of an 'opaque' canvas before it shows it: an encoder, a pass over the whole canvas
 * (loaded and stored again) and a submit of its own in every frame (blink, webgpu_texture_alpha_clearer.cc). A 'premultiplied'
 * canvas is taken as it is. With an opaque colour behind it (CSS) its layer counts as opaque all the same, so that nothing is
 * mixed (cc, TextureLayerImpl::AppendQuads); and black adds nothing to a colour, whatever alpha a pixel was left with: the same
 * picture to the last bit. Safari and Firefox have no such pass: theirs stays opaque.
 */
export function openCanvas(canvas: HTMLCanvasElement, ctx: GPUCanvasContext, how: GPUCanvasConfiguration, seenThrough: boolean): void {
  const asItIs = !seenThrough && /\bChrom(e|ium)\//.test(navigator.userAgent);
  if (asItIs) canvas.style.backgroundColor = '#000';
  ctx.configure({ ...how, alphaMode: seenThrough || asItIs ? 'premultiplied' : 'opaque' });
}
