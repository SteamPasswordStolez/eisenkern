/** EXT_disjoint_timer_query_webgl2's two constants. */
const TIME_ELAPSED = 0x88bf;
const DISJOINT = 0x8fbb;

/** What the graphics card takes for what is drawn with WebGL (ms, a few frames late); null where the browser doesn't tell. */
export class CardTime {
  ms: number | null = null;
  private readonly told: boolean;
  private readonly asked: WebGLQuery[] = [];

  constructor(private readonly gl: WebGL2RenderingContext) {
    this.told = !!gl.getExtension('EXT_disjoint_timer_query_webgl2');
  }

  measure(draw: () => void): void {
    const { gl, asked } = this;
    const query = this.told && asked.length < 8 ? gl.createQuery() : null;
    if (query) gl.beginQuery(TIME_ELAPSED, query);
    draw();
    if (query) {
      gl.endQuery(TIME_ELAPSED);
      asked.push(query);
    }
    while (asked.length && gl.getQueryParameter(asked[0]!, gl.QUERY_RESULT_AVAILABLE)) {
      const done = asked.shift()!;
      if (!gl.getParameter(DISJOINT)) this.ms = Number(gl.getQueryParameter(done, gl.QUERY_RESULT)) / 1e6;
      gl.deleteQuery(done);
    }
  }
}
