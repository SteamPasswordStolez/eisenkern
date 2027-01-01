/**
 * Small scenes, one thing each, for both renderers to draw. Three kinds: a thing as it was made, a thing changed while it is
 * being drawn (after some frames, when the engine has recorded it), and a thing that was frozen.
 */
import * as THREE from 'three';
import { RoomEnvironment } from 'three/addons/environments/RoomEnvironment.js';
import { RectAreaLightUniformsLib } from 'three/addons/lights/RectAreaLightUniformsLib.js';
import { Line2 } from 'three/addons/lines/Line2.js';
import { LineGeometry } from 'three/addons/lines/LineGeometry.js';
import { LineMaterial } from 'three/addons/lines/LineMaterial.js';
import { Eisenkern, freeze } from 'eisenkern';

export type Renderer = Eisenkern | THREE.WebGLRenderer;

export interface Comparison {
  scene: THREE.Scene;
  camera: THREE.Camera;
  /** Changes something ahead of frame `n`. */
  step?(n: number): void;
  /** How many frames are drawn and compared (6). */
  frames?: number;
  /** What each renderer needs of its own: a tone mapping, a texture made in its own context. */
  each?(renderer: Renderer): void;
  /** Lines and points lie a pixel to one side or the other from card to card: compared with that in mind. */
  thin?: boolean;
  /** Something the engine is known not to draw: the difference is shown, and doesn't count. */
  gap?: boolean;
  /** Something the pictures don't show; what is wrong, or nothing. */
  check?(engine: Eisenkern, n: number): string | void;
}

// ------------------------------------------------------------------------------------------------------- what they are made of

const viewer = (x = 0, y = 1.2, z = 4.2): THREE.PerspectiveCamera => {
  const c = new THREE.PerspectiveCamera(45, 1, 0.1, 100);
  c.position.set(x, y, z);
  c.lookAt(0, 0.2, 0);
  return c;
};

/** A picture drawn on a canvas. */
function picture(draw: (c: CanvasRenderingContext2D) => void, colours = true, size = 128): THREE.CanvasTexture {
  const canvas = Object.assign(document.createElement('canvas'), { width: size, height: size });
  draw(canvas.getContext('2d')!);
  const t = new THREE.CanvasTexture(canvas);
  if (colours) t.colorSpace = THREE.SRGBColorSpace;
  t.wrapS = t.wrapT = THREE.RepeatWrapping;
  return t;
}
const squares = (a = '#cc8844', b = '#4488cc', n = 8, colours = true): THREE.CanvasTexture =>
  picture((c) => {
    for (let y = 0; y < n; y++)
      for (let x = 0; x < n; x++) {
        c.fillStyle = (x + y) % 2 ? a : b;
        c.fillRect((x * 128) / n, (y * 128) / n, 128 / n, 128 / n);
      }
  }, colours);
const greys = (n = 8): THREE.CanvasTexture => squares('#fff', '#333', n, false);
const holes = (): THREE.CanvasTexture =>
  picture((c) => {
    c.fillStyle = '#9c6';
    for (let i = 0; i < 16; i++) {
      c.beginPath();
      c.arc((i % 4) * 32 + 16, Math.floor(i / 4) * 32 + 16, 12, 0, 7);
      c.fill();
    }
  });
const normals = (): THREE.CanvasTexture =>
  picture((c) => {
    const ways = ['rgb(180,128,220)', 'rgb(128,180,220)', 'rgb(76,128,220)', 'rgb(128,76,220)'];
    for (let y = 0; y < 8; y++)
      for (let x = 0; x < 8; x++) {
        c.fillStyle = ways[(x + y * 3) % 4]!;
        c.fillRect(x * 16, y * 16, 16, 16);
      }
  }, false);

/** An equirectangular sky with a bright patch in it. `w`: another size makes another shader. */
function sky(r = 0.3, g = 0.5, b = 0.4, w = 64): THREE.DataTexture {
  const h = w / 2;
  const d = new Float32Array(w * h * 4);
  for (let y = 0; y < h; y++)
    for (let x = 0; x < w; x++) {
      const up = y / h;
      const sun = up > 0.62 && up < 0.78 && x / w > 0.47 && x / w < 0.55;
      d.set(sun ? [14, 14, 14, 1] : [r + 0.5 * up, g, b + 0.6 * up, 1], (y * w + x) * 4);
    }
  const t = new THREE.DataTexture(d, w, h, THREE.RGBAFormat, THREE.FloatType);
  t.mapping = THREE.EquirectangularReflectionMapping;
  t.minFilter = t.magFilter = THREE.LinearFilter;
  t.needsUpdate = true;
  return t;
}
const SKY = sky();

const standard = (o: THREE.MeshStandardMaterialParameters = {}): THREE.MeshStandardMaterial => new THREE.MeshStandardMaterial(o);
const basic = (o: THREE.MeshBasicMaterialParameters = {}): THREE.MeshBasicMaterial => new THREE.MeshBasicMaterial(o);
const ball = (m: THREE.Material): THREE.Mesh => new THREE.Mesh(new THREE.SphereGeometry(1.2, 48, 32), m);
const box = (m: THREE.Material | THREE.Material[], size = 1): THREE.Mesh => new THREE.Mesh(new THREE.BoxGeometry(size, size, size), m);
const pane = (x: number, z: number, m: THREE.Material, w = 1, h = 2): THREE.Mesh => {
  const p = new THREE.Mesh(new THREE.PlaneGeometry(w, h), m);
  p.position.set(x, 0, z);
  return p;
};

/** Things under a sun and a sky. */
function lit(things: THREE.Object3D | THREE.Object3D[], more: Partial<Comparison> & { sky?: boolean } = {}): Comparison {
  const scene = new THREE.Scene();
  scene.background = new THREE.Color(0x334455);
  if (more.sky !== false) scene.environment = SKY;
  const sun = new THREE.DirectionalLight(0xffffff, 2);
  sun.position.set(2, 4, 3);
  scene.add(sun, new THREE.HemisphereLight(0xaaccff, 0x554433, 0.6), ...(Array.isArray(things) ? things : [things]));
  return { scene, camera: viewer(), ...more };
}

/** A box on a floor, in the light of one lamp that throws shadows. */
function shaded(light: THREE.Light, more: Partial<Comparison> = {}): Comparison & { floor: THREE.Mesh; thing: THREE.Mesh } {
  const scene = new THREE.Scene();
  scene.background = new THREE.Color(0x223344);
  light.castShadow = true;
  const floor = new THREE.Mesh(new THREE.PlaneGeometry(8, 8).rotateX(-Math.PI / 2), standard({ color: 0xaaaaaa }));
  floor.position.y = -1;
  floor.receiveShadow = true;
  const thing = box(standard({ color: 0xcc8844 }));
  thing.castShadow = thing.receiveShadow = true;
  thing.rotation.y = 0.5;
  scene.add(light, new THREE.AmbientLight(0xffffff, 0.3), floor, thing);
  return { scene, camera: viewer(2, 2.5, 4), floor, thing, ...more };
}
const at = <T extends THREE.Light>(light: T, x = 3, y = 5, z = 2): T => {
  light.position.set(x, y, z);
  return light;
};
const sun = (): THREE.DirectionalLight => at(new THREE.DirectionalLight(0xffffff, 2));

const m4 = new THREE.Matrix4();
/** Forty boxes and balls in one BatchedMesh. */
function batch(material: THREE.Material = standard({ map: squares() }), coloured = true): THREE.BatchedMesh {
  const b = new THREE.BatchedMesh(64, 500, 2000, material);
  const shapes = [b.addGeometry(new THREE.BoxGeometry(0.5, 0.5, 0.5)), b.addGeometry(new THREE.SphereGeometry(0.3, 12, 8))];
  for (let i = 0; i < 40; i++) {
    const k = b.addInstance(shapes[i % 2]!);
    b.setMatrixAt(k, m4.makeRotationY(i).setPosition((i % 7) * 0.7 - 2.1, Math.floor(i / 7) * 0.7 - 1.6, -((i * 7) % 5) * 0.5));
    if (coloured) b.setColorAt(k, new THREE.Color().setHSL(i / 40, 0.6, 0.6));
  }
  return b;
}
function crowd(n = 60, coloured = true, material: THREE.Material = standard()): THREE.InstancedMesh {
  const k = new THREE.InstancedMesh(new THREE.BoxGeometry(0.3, 0.3, 0.3), material, n);
  for (let i = 0; i < n; i++) {
    k.setMatrixAt(i, m4.makeRotationX(i).setPosition((i % 10) * 0.4 - 1.8, Math.floor(i / 10) * 0.4 - 1, 0));
    if (coloured) k.setColorAt(i, new THREE.Color().setHSL(i / n, 0.7, 0.5));
  }
  return k;
}
/** Corners on a ring, as many as asked for. */
const ring = (n: number, r = 1.3): THREE.Vector3[] => Array.from({ length: n }, (_, i) => new THREE.Vector3(Math.cos((i / n) * Math.PI * 2 + 0.4) * r, Math.sin((i / n) * Math.PI * 2 + 0.4) * r, 0));
const path = (points: THREE.Vector3[]): THREE.BufferGeometry => new THREE.BufferGeometry().setFromPoints(points);
const line = (colour = 0xffee88): THREE.LineBasicMaterial => new THREE.LineBasicMaterial({ color: colour });
const spiral = (): THREE.BufferGeometry => path(Array.from({ length: 60 }, (_, i) => new THREE.Vector3(Math.cos(i * 0.4) * i * 0.025, Math.sin(i * 0.4) * i * 0.025, 0)));
function dust(n = 300): THREE.BufferGeometry {
  const p = Array.from({ length: n }, (_, i) => [Math.sin(i * 1.7) * 1.5, Math.sin(i * 2.9) * 1.2, Math.sin(i * 0.9)]).flat();
  return new THREE.BufferGeometry().setAttribute('position', new THREE.Float32BufferAttribute(p, 3));
}
const colours = (g: THREE.BufferGeometry, size: 3 | 4): THREE.BufferAttribute =>
  new THREE.Float32BufferAttribute(Array.from({ length: g.attributes.position!.count }, (_, i) => [Math.abs(Math.sin(i)), Math.abs(Math.cos(i * 0.3)), 0.5, 0.35 + 0.65 * Math.abs(Math.sin(i * 0.1))].slice(0, size)).flat(), size);

function bent(): { mesh: THREE.SkinnedMesh; bones: THREE.Bone[] } {
  const g = new THREE.CylinderGeometry(0.5, 0.5, 3, 16, 12);
  const p = g.attributes.position!;
  const index: number[] = [];
  const weight: number[] = [];
  for (let i = 0; i < p.count; i++) {
    const y = p.getY(i) + 1.5;
    const part = Math.min(1, Math.floor(y / 1.5));
    index.push(part, part + 1, 0, 0);
    weight.push(1 - (y % 1.5) / 1.5, (y % 1.5) / 1.5, 0, 0);
  }
  g.setAttribute('skinIndex', new THREE.Uint16BufferAttribute(index, 4));
  g.setAttribute('skinWeight', new THREE.Float32BufferAttribute(weight, 4));
  const bones = [new THREE.Bone(), new THREE.Bone(), new THREE.Bone()];
  bones[0]!.position.y = -1.5;
  bones[1]!.position.y = bones[2]!.position.y = 1.5;
  bones[0]!.add(bones[1]!);
  bones[1]!.add(bones[2]!);
  const mesh = new THREE.SkinnedMesh(g, standard({ color: 0x66aa88 }));
  mesh.add(bones[0]!);
  mesh.bind(new THREE.Skeleton(bones));
  return { mesh, bones };
}
/** A box that can turn into a ball. */
function rounding(): THREE.BoxGeometry {
  const g = new THREE.BoxGeometry(1.5, 1.5, 1.5, 8, 8, 8);
  const p = g.attributes.position!;
  const v = new THREE.Vector3();
  const round: number[] = [];
  for (let i = 0; i < p.count; i++) round.push(...v.fromBufferAttribute(p, i).normalize().multiplyScalar(1.2).toArray());
  g.morphAttributes.position = [new THREE.Float32BufferAttribute(round, 3)];
  return g;
}
/** Small quads, each in a place of its own, drawn by a shader of the page's. */
function scattered(offsets: THREE.InstancedBufferAttribute, count?: number): THREE.Mesh {
  const g = new THREE.InstancedBufferGeometry().copy(new THREE.PlaneGeometry(0.25, 0.25) as unknown as THREE.InstancedBufferGeometry);
  g.setAttribute('offset', offsets);
  g.instanceCount = count ?? Infinity;
  const m = new THREE.ShaderMaterial({
    vertexShader: 'attribute vec3 offset; varying vec3 vTint; void main() { vTint = offset * 0.3 + 0.5; gl_Position = projectionMatrix * modelViewMatrix * vec4( position + offset, 1.0 ); }',
    fragmentShader: 'varying vec3 vTint; void main() { gl_FragColor = vec4( vTint, 1.0 ); }',
    side: THREE.DoubleSide,
  });
  const mesh = new THREE.Mesh(g, m);
  mesh.frustumCulled = false;
  return mesh;
}
const places = (n: number, each = 1): THREE.InstancedBufferAttribute => {
  const a = new THREE.InstancedBufferAttribute(new Float32Array(Array.from({ length: n }, (_, i) => [(i % 8) * 0.4 - 1.4, Math.floor(i / 8) * 0.4 - 0.8, 0]).flat()), 3);
  a.meshPerAttribute = each;
  return a;
};

// ------------------------------------------------------------------------------------------------------- things as they were made

const MADE: Record<string, () => Comparison> = {
  'standard material with six maps': () =>
    lit(ball(standard({ map: squares(), normalMap: normals(), roughnessMap: greys(4), metalnessMap: greys(6), metalness: 1, aoMap: greys(3), emissiveMap: squares('#300', '#000'), emissive: 0xffffff }))),
  'texture repeat, offset and rotation': () => {
    const t = squares();
    t.repeat.set(3, 2);
    t.offset.set(0.2, 0.1);
    t.rotation = 0.6;
    return lit(ball(standard({ map: t })));
  },
  'phong with a specular map': () => lit(ball(new THREE.MeshPhongMaterial({ color: 0xaa6644, specular: 0xffffff, shininess: 60, specularMap: greys() })), { sky: false }),
  'phong under a sky': () => lit(ball(new THREE.MeshPhongMaterial({ color: 0xaa6644, specular: 0x888888, shininess: 60 }))),
  'lambert under a sky': () => lit(ball(new THREE.MeshLambertMaterial({ color: 0xaa6644, map: squares() }))),
  'basic with holes, both sides': () => lit(ball(basic({ map: holes(), alphaTest: 0.5, side: THREE.DoubleSide }))),
  'transparent with an alpha map': () => lit([ball(basic({ color: 0xffcc88, alphaMap: greys(), transparent: true })), box(standard({ color: 0x44aa66 }))]),
  'transparent, both sides': () => lit(ball(standard({ color: 0x88ccff, transparent: true, opacity: 0.4, side: THREE.DoubleSide, map: squares() }))),
  'physical with clearcoat, sheen and iridescence': () =>
    lit(ball(new THREE.MeshPhysicalMaterial({ color: 0x884422, roughness: 0.4, clearcoat: 1, clearcoatRoughness: 0.1, sheen: 0.5, sheenColor: new THREE.Color(0x4466ff), iridescence: 0.6 }))),
  toon: () => lit(ball(new THREE.MeshToonMaterial({ color: 0x66aacc })), { sky: false }),
  'normal material': () => lit(ball(new THREE.MeshNormalMaterial()), { sky: false }),
  matcap: () => lit(ball(new THREE.MeshMatcapMaterial({ matcap: squares('#eee', '#865', 2) })), { sky: false }),
  'shadow material': () => {
    const s = shaded(sun());
    s.floor.material = new THREE.ShadowMaterial({ opacity: 0.6 });
    return s;
  },
  'flat shading': () => lit(new THREE.Mesh(new THREE.IcosahedronGeometry(1.2, 1), standard({ flatShading: true, color: 0xcc9966 }))),
  'vertex colours': () => {
    const b = ball(standard({ vertexColors: true }));
    b.geometry.setAttribute('color', colours(b.geometry, 3));
    return lit(b);
  },
  'displacement and bump map': () => lit(ball(standard({ color: 0xbbbbbb, displacementMap: greys(4), displacementScale: 0.2, bumpMap: greys(8), bumpScale: 2 })), { thin: true }),
  'light map': () => lit(ball(standard({ color: 0xbbbbbb, lightMap: squares('#fff', '#222', 4), lightMapIntensity: 1.5 }))),
  'six materials on one mesh': () => {
    const c = lit(box([standard({ color: 0xff4444 }), standard({ color: 0x44ff44 }), standard({ color: 0x4444ff }), standard({ map: squares() }), standard({ color: 0xffff44 }), standard({ color: 0x44ffff })], 1.6));
    c.camera = viewer(2, 2, 3);
    return c;
  },
  'level of detail': () => {
    const l = new THREE.LOD();
    l.addLevel(ball(standard({ color: 0xff8888 })), 0);
    l.addLevel(box(standard({ color: 0x88ff88 }), 1.5), 3);
    return lit(l);
  },
  'line and line segments': () => lit([new THREE.Line(spiral(), line()), new THREE.LineSegments(new THREE.EdgesGeometry(new THREE.BoxGeometry(2, 2, 2)), line(0xffffff))], { thin: true }),
  'line loop, four corners': () => lit(new THREE.LineLoop(path(ring(4)), line(0xff8888)), { thin: true }),
  'line loop with an index': () => lit(new THREE.LineLoop(path([...ring(5), new THREE.Vector3()]).setIndex([0, 2, 4, 1, 3]), line(0x88ff88)), { thin: true }),
  'line loop, a part of it': () => {
    const g = path(ring(12));
    g.setDrawRange(2, 7);
    return lit(new THREE.LineLoop(g, line(0x88ccff)), { thin: true });
  },
  'line loops in two materials': () => {
    const g = path([...ring(6), ...ring(5, 0.7)]);
    g.addGroup(0, 6, 0);
    g.addGroup(6, 5, 1);
    return lit(new THREE.LineLoop(g, [line(0xff8888), line(0x88ff88)]), { thin: true });
  },
  'dashed line and dashed loop': () => {
    const dashes = new THREE.LineDashedMaterial({ color: 0x88ffee, dashSize: 0.15, gapSize: 0.1 });
    const a = new THREE.Line(path(ring(9, 0.8)), dashes);
    const b = new THREE.LineLoop(path(ring(5)), dashes);
    a.computeLineDistances();
    b.computeLineDistances();
    return lit([a, b], { thin: true });
  },
  'wide lines (Line2)': () => {
    const g = new LineGeometry();
    g.setPositions(ring(7).flatMap((p) => p.toArray()));
    return lit(new Line2(g, new LineMaterial({ color: 0xffcc66, linewidth: 9 })), { thin: true });
  },
  points: () => lit(new THREE.Points(dust(), new THREE.PointsMaterial({ color: 0xffcc66, size: 0.12, map: holes(), alphaTest: 0.4 })), { thin: true }),
  'mirrored lines, points and sprites': () => {
    const g = new THREE.Group();
    g.scale.x = -1;
    g.add(new THREE.Line(spiral(), line()), new THREE.Points(dust(60), new THREE.PointsMaterial({ color: 0xffcc66, size: 0.15 })), new THREE.Sprite(new THREE.SpriteMaterial({ map: holes(), transparent: true })));
    return lit(g, { thin: true });
  },
  sprites: () => {
    const a = new THREE.Sprite(new THREE.SpriteMaterial({ map: holes(), transparent: true }));
    const b = new THREE.Sprite(new THREE.SpriteMaterial({ color: 0xff8844, rotation: 0.5 }));
    a.position.x = -0.8;
    a.scale.setScalar(1.6);
    b.position.x = 1;
    return lit([a, b]);
  },
  'shader material': () =>
    lit(ball(new THREE.ShaderMaterial({
      uniforms: { t: { value: 0.7 }, tint: { value: new THREE.Color(0x66ccff) }, pic: { value: squares() } },
      vertexShader: 'varying vec2 vUv; uniform float t; void main() { vUv = uv; vec3 p = position * ( 1.0 + 0.1 * sin( position.y * 8.0 + t ) ); gl_Position = projectionMatrix * modelViewMatrix * vec4( p, 1.0 ); }',
      fragmentShader: 'varying vec2 vUv; uniform vec3 tint; uniform sampler2D pic; void main() { gl_FragColor = vec4( tint * texture2D( pic, vUv * 3.0 ).rgb, 1.0 ); }',
    }))),
  'onBeforeCompile with a uniform of its own': () => {
    const m = standard({ color: 0x999999 });
    const glow = { value: 0.8 };
    m.onBeforeCompile = (s) => {
      s.uniforms.glow = glow;
      s.fragmentShader = s.fragmentShader
        .replace('void main() {', 'uniform float glow;\nvoid main() {')
        .replace('#include <opaque_fragment>', 'outgoingLight += vec3( glow, 0.1, 0.0 ) * step( 0.5, fract( vViewPosition.y * 4.0 ) );\n#include <opaque_fragment>');
    };
    return lit(ball(m), { step: (n) => void (glow.value = 0.8 - n * 0.1) });
  },
  'a shader that asks where on the screen it is': () =>
    lit(ball(new THREE.ShaderMaterial({
      vertexShader: 'void main() { gl_Position = projectionMatrix * modelViewMatrix * vec4( position, 1.0 ); }',
      fragmentShader: 'void main() { gl_FragColor = vec4( fract( gl_FragCoord.xy / 32.0 ), step( 0.5, fract( gl_FragCoord.y / 100.0 ) ), 1.0 ); }',
    }))),
  'instanced geometry, as many as it has places for': () => lit(scattered(places(40))),
  'instanced geometry, three to a place': () => lit(scattered(places(12, 3), 20)),
  'attributes side by side in one buffer': () => {
    const g = new THREE.SphereGeometry(1.2, 24, 16);
    const [p, nrm, uv] = [g.attributes.position!, g.attributes.normal!, g.attributes.uv!];
    const all = new THREE.InterleavedBuffer(new Float32Array(p.count * 8), 8);
    for (let i = 0; i < p.count; i++) all.array.set([p.getX(i), p.getY(i), p.getZ(i), nrm.getX(i), nrm.getY(i), nrm.getZ(i), uv.getX(i), uv.getY(i)], i * 8);
    g.setAttribute('position', new THREE.InterleavedBufferAttribute(all, 3, 0));
    g.setAttribute('normal', new THREE.InterleavedBufferAttribute(all, 3, 3));
    g.setAttribute('uv', new THREE.InterleavedBufferAttribute(all, 2, 6));
    return lit(new THREE.Mesh(g, standard({ map: squares() })));
  },
  'data texture, upside down': () => {
    const t = new THREE.DataTexture(new Uint8Array(Array.from({ length: 64 }, (_, i) => [i * 4, 255 - i * 4, i < 16 ? 255 : 0, 255]).flat()), 8, 8);
    t.flipY = true;
    t.colorSpace = THREE.SRGBColorSpace;
    t.needsUpdate = true;
    return lit(box(standard({ map: t }), 1.6));
  },
  FogExp2: () => {
    const c = lit(ball(standard({ color: 0xffaa66 })));
    c.scene.fog = new THREE.FogExp2(0x8899aa, 0.22);
    return c;
  },
  'directional light with a shadow': () => shaded(sun()),
  'spot light with a shadow': () => shaded(at(new THREE.SpotLight(0xffffff, 120, 0, 0.5, 0.4))),
  'spot light through a picture': () => {
    const s = at(new THREE.SpotLight(0xffffff, 160, 0, 0.5, 0.2));
    s.map = squares('#ffcc44', '#2266ff', 6);
    return shaded(s);
  },
  'rect area light': () => {
    RectAreaLightUniformsLib.init();
    const c = lit(ball(standard({ color: 0xcccccc, roughness: 0.3 })), { sky: false });
    const r = new THREE.RectAreaLight(0xff8844, 6, 2, 2);
    r.position.set(-2, 1, 2.5);
    r.lookAt(0, 0, 0);
    c.scene.add(r);
    return c;
  },
  'light probe': () => {
    const c = lit(ball(standard({ color: 0xcccccc })), { sky: false });
    const p = new THREE.LightProbe();
    p.sh.coefficients.forEach((v, i) => v.set(0.3 / (i + 1), 0.2, 0.1 * i));
    c.scene.add(p);
    return c;
  },
  'layers and renderOrder': () => {
    const unseen = ball(standard({ color: 0xff0000 }));
    unseen.layers.set(3);
    const last = box(standard({ color: 0x00ff88, depthTest: false }));
    last.renderOrder = 5;
    return lit([unseen, last, ball(standard({ color: 0x8888ff }))]);
  },
  'no depth written where none is tested': () => {
    const over = box(standard({ color: 0x00ff88, depthTest: false }), 1.4);
    over.renderOrder = -1;
    const behind = pane(0, -2, standard({ color: 0xff8844 }), 4, 1);
    return lit([over, behind]);
  },
  'renderOrder of groups': () => {
    const see = (c: number): THREE.MeshBasicMaterial => basic({ color: c, transparent: true, opacity: 0.6, depthWrite: false });
    const first = new THREE.Group();
    const second = new THREE.Group();
    first.renderOrder = 1;
    const far = pane(0.2, -0.5, see(0xff4444), 2, 2);
    far.renderOrder = 9;
    first.add(pane(-0.2, 0.5, see(0x4444ff), 2, 2));
    second.add(far);
    return lit([first, second]);
  },
  'transparent things far from their own origin': () => {
    const see = (c: number): THREE.MeshBasicMaterial => basic({ color: c, transparent: true, opacity: 0.6 });
    const moved = (z: number, c: number, x: number): THREE.Mesh => new THREE.Mesh(new THREE.PlaneGeometry(1.6, 1.6).translate(x, 0, z), see(c));
    return lit([moved(1, 0xff4444, 0.3), moved(-1, 0x44ff44, -0.3), moved(0, 0x4444ff, 0)]);
  },
  'additive, multiply and custom blending': () =>
    lit([
      ball(standard({ map: squares() })),
      pane(-1, 1.3, basic({ transparent: true, color: 0x663311, blending: THREE.AdditiveBlending })),
      pane(0.05, 1.3, basic({ transparent: true, color: 0xffaa88, opacity: 0.7, blending: THREE.MultiplyBlending, premultipliedAlpha: true })),
      pane(1.1, 1.3, basic({ transparent: true, color: 0x446688, opacity: 0.5, blending: THREE.CustomBlending, blendSrc: THREE.OneFactor, blendDst: THREE.OneMinusSrcAlphaFactor })),
    ]),
  'blending by the alpha that is there already': () =>
    lit([
      ball(standard({ map: squares() })),
      pane(-0.6, 1.3, basic({ transparent: true, color: 0x66ccff, opacity: 0.4, blending: THREE.CustomBlending, blendSrcAlpha: THREE.OneFactor, blendDstAlpha: THREE.ZeroFactor })),
      pane(0.3, 1.5, basic({ transparent: true, color: 0xff8844, blending: THREE.CustomBlending, blendSrc: THREE.DstAlphaFactor, blendDst: THREE.OneMinusDstAlphaFactor })),
    ]),
  'blending with a constant': () =>
    lit([
      ball(standard({ map: squares() })),
      pane(-0.7, 1.3, basic({ transparent: true, color: 0xffffff, blending: THREE.CustomBlending, blendSrc: THREE.ConstantColorFactor, blendDst: THREE.OneMinusConstantColorFactor, blendColor: new THREE.Color(0.8, 0.3, 0.1) })),
      pane(0.7, 1.3, basic({ transparent: true, color: 0x33ff88, blending: THREE.CustomBlending, blendSrc: THREE.ConstantAlphaFactor, blendDst: THREE.OneMinusConstantAlphaFactor, blendAlpha: 0.4 })),
    ]),
  'mirrored (negative scale)': () => {
    const k = new THREE.Mesh(new THREE.TorusKnotGeometry(0.7, 0.25, 80, 12), standard({ map: squares() }));
    k.scale.set(-1, 1, 1);
    return lit(k);
  },
  'orthographic camera': () => {
    const camera = new THREE.OrthographicCamera(-2, 2, 2, -2, 0.1, 50);
    camera.position.set(3, 3, 5);
    camera.lookAt(0, 0, 0);
    return lit([ball(standard({ map: squares() })), batch()], { camera });
  },
  'instanced mesh with colours': () => lit(crowd()),
  'batched mesh with colours': () => lit(batch()),
  'batched mesh, transparent': () => lit(batch(standard({ transparent: true, opacity: 0.6, map: squares() }))),
  'batched mesh, turned and scaled as a whole': () => {
    const b = batch();
    b.rotation.set(0.2, 0.5, 0.1);
    b.scale.set(0.8, 1.3, 1);
    return lit(b);
  },
  'environment made by PMREMGenerator': () => {
    const c = lit(ball(standard({ metalness: 1, roughness: 0.25 })), { sky: false });
    const own = new Map<Renderer, THREE.Texture>();
    c.each = (r) => {
      let t = own.get(r);
      if (!t) own.set(r, (t = new THREE.PMREMGenerator(r instanceof Eisenkern ? r.webgl : r).fromScene(new RoomEnvironment(), 0.04).texture));
      c.scene.environment = t;
    };
    return c;
  },
};
for (const [name, value] of Object.entries({ none: THREE.NoToneMapping, linear: THREE.LinearToneMapping, reinhard: THREE.ReinhardToneMapping, cineon: THREE.CineonToneMapping, agx: THREE.AgXToneMapping, neutral: THREE.NeutralToneMapping }))
  MADE[`tone mapping, ${name}`] = () => lit(ball(standard({ map: squares() })), { each: (r) => void (r.toneMapping = value) });

// ------------------------------------------------------------------------------------------------------- things changed while they are drawn

/** Draws something for a while, changes it, and changes it back. */
const turned = (change: (on: boolean) => void): Pick<Comparison, 'step' | 'frames'> => ({
  frames: 18,
  step: (n) => {
    if (n === 7 || n === 14) change(n === 7);
  },
});

/** A pane in front of a ball, with a material of which something is changed without a word (no `needsUpdate`). */
function pane2(o: THREE.MeshBasicMaterialParameters, change: (m: THREE.MeshBasicMaterial, on: boolean) => void): Comparison {
  const m = basic({ color: 0x66aaff, ...o });
  return lit([ball(standard({ map: squares() })), pane(0.3, 0.6, m, 1.6, 1.6)], turned((on) => change(m, on)));
}

const CHANGED: Record<string, () => Comparison> = {
  'colorWrite, without a word': () => pane2({}, (m, on) => void (m.colorWrite = !on)),
  'depthTest, without a word': () => pane2({}, (m, on) => void (m.depthTest = !on)),
  'depthWrite, without a word': () => {
    const c = pane2({}, (m, on) => void (m.depthWrite = !on));
    c.scene.children.at(-1)!.renderOrder = -1;
    return c;
  },
  'depthFunc, without a word': () => pane2({}, (m, on) => void (m.depthFunc = on ? THREE.GreaterDepth : THREE.LessEqualDepth)),
  'transparent, without a word': () => pane2({ opacity: 0.5 }, (m, on) => void (m.transparent = on)),
  'blending, without a word': () => pane2({ transparent: true, opacity: 0.5 }, (m, on) => void (m.blending = on ? THREE.AdditiveBlending : THREE.NormalBlending)),
  'factors of custom blending, without a word': () =>
    pane2({ transparent: true, opacity: 0.5, blending: THREE.CustomBlending }, (m, on) => {
      m.blendSrc = on ? THREE.OneFactor : THREE.SrcAlphaFactor;
      m.blendDst = on ? THREE.OneFactor : THREE.OneMinusSrcAlphaFactor;
      m.blendEquation = on ? THREE.ReverseSubtractEquation : THREE.AddEquation;
    }),
  'constant of custom blending, without a word': () =>
    pane2({ transparent: true, blending: THREE.CustomBlending, blendSrc: THREE.ConstantAlphaFactor, blendDst: THREE.OneMinusConstantAlphaFactor, blendAlpha: 0.2 }, (m, on) => void (m.blendAlpha = on ? 0.8 : 0.2)),
  'premultipliedAlpha, without a word': () => pane2({ transparent: true, opacity: 0.5 }, (m, on) => void (m.premultipliedAlpha = on)),
  'polygonOffset, without a word': () => {
    const m = basic({ color: 0x66aaff });
    // (Two in the very same place: the later one shows, unless the first is brought nearer.)
    const [first, second] = [pane(0, 0, m, 1.9, 1.9), pane(0, 0, standard({ color: 0xff8844 }), 1.9, 1.9)];
    second.renderOrder = 1;
    return lit([first, second], turned((on) => {
      m.polygonOffset = on;
      m.polygonOffsetFactor = -2;
      m.polygonOffsetUnits = -20;
    }));
  },
  'side, without a word': () => {
    const m = basic({ map: squares() });
    return lit(box(m, 1.6), { frames: 18, step: (n) => void (n % 6 === 5 && (m.side = [THREE.BackSide, THREE.DoubleSide, THREE.FrontSide][(n - 5) / 6]!)) });
  },
  'toneMapped, without a word': () => pane2({}, (m, on) => void (m.toneMapped = !on)),
  'colour, opacity and alphaTest': () =>
    pane2({ map: holes(), transparent: true }, (m, on) => {
      m.color.set(on ? 0xff4444 : 0x44ff44);
      m.opacity = on ? 0.4 : 0.9;
      m.alphaTest = on ? 0.3 : 0;
    }),
  'points and dashes: their size': () => {
    const p = new THREE.PointsMaterial({ color: 0xffcc66, size: 0.1 });
    const d = new THREE.LineDashedMaterial({ color: 0x88ffee, dashSize: 0.15, gapSize: 0.1 });
    const l = new THREE.LineLoop(path(ring(5)), d);
    l.computeLineDistances();
    return lit([new THREE.Points(dust(90), p), l], {
      thin: true,
      ...turned((on) => {
        p.size = on ? 0.3 : 0.15;
        p.sizeAttenuation = true;
        d.dashSize = on ? 0.4 : 0.2;
        d.color.set(on ? 0xff88ee : 0x88ff88);
      }),
    });
  },
  'map: another, moved, and none': () => {
    const m = standard({ map: squares() });
    return lit(ball(m), {
      frames: 16,
      step: (n) => {
        if (n === 4) m.map = squares('#4c8', '#222', 4);
        if (n === 7) m.map!.offset.x = 0.3;
        if (n === 10) Object.assign(m, { map: null, needsUpdate: true });
        if (n === 13) Object.assign(m, { map: squares(), needsUpdate: true });
      },
    });
  },
  'material: another on the same mesh': () => {
    const b = ball(standard({ color: 0xff8844 }));
    return lit(b, turned((on) => void (b.material = on ? new THREE.MeshPhongMaterial({ color: 0x44ff88 }) : standard({ color: 0x8844ff }))));
  },
  'first colour of an instanced mesh': () => {
    const k = crowd(60, false);
    return lit(k, turned((on) => {
      for (let i = 0; i < 60; i += on ? 2 : 3) k.setColorAt(i, new THREE.Color(on ? 0x22cc66 : 0xcc2266));
      k.instanceColor!.needsUpdate = true;
    }));
  },
  'first colour of a batched mesh': () => {
    const b = batch(standard(), false);
    return lit(b, turned((on) => {
      for (let i = 0; i < 40; i += on ? 2 : 3) b.setColorAt(i, new THREE.Color(on ? 0x22cc66 : 0xcc2266));
    }));
  },
  'first colour of a transparent batched mesh': () => {
    const b = batch(standard({ transparent: true, opacity: 0.7 }), false);
    return lit(b, turned((on) => {
      for (let i = 0; i < 40; i += on ? 2 : 3) b.setColorAt(i, new THREE.Color(on ? 0x22cc66 : 0xcc2266));
    }));
  },
  'morph targets of an instanced mesh': () => {
    const g = rounding().scale(0.4, 0.4, 0.4);
    (g.morphAttributes.position![0] as THREE.BufferAttribute).applyMatrix4(m4.makeScale(0.4, 0.4, 0.4));
    const k = new THREE.InstancedMesh(g, standard({ color: 0xaa88cc }), 9);
    const one = new THREE.Mesh(g);
    const shape = (on: boolean): void => {
      for (let i = 0; i < 9; i++) {
        k.setMatrixAt(i, m4.makeTranslation((i % 3) - 1, Math.floor(i / 3) - 1, 0));
        one.morphTargetInfluences![0] = on ? i / 8 : 1 - i / 8;
        k.setMorphAt(i, one);
      }
      k.morphTexture!.needsUpdate = true;
    };
    shape(false);
    return lit(k, turned(shape));
  },
  'instances: fewer, moved, more': () => {
    const k = crowd();
    return lit(k, {
      frames: 14,
      step: (n) => {
        if (n === 5) k.count = 25;
        if (n === 8) {
          k.setMatrixAt(3, m4.makeTranslation(0, 1, 1));
          k.instanceMatrix.needsUpdate = true;
        }
        if (n === 11) k.count = 60;
      },
    });
  },
  'batched mesh: instances moving, coming and going': () => {
    const b = batch();
    return lit(b, {
      frames: 10,
      step: (n) => {
        b.setMatrixAt(3, m4.makeTranslation(Math.sin(n) * 1.5, 0.5, 1));
        b.setVisibleAt(5, n % 2 === 0);
        if (n === 3) b.deleteInstance(8);
        if (n === 4) {
          const k = b.addInstance(1);
          b.setMatrixAt(k, m4.makeTranslation(0, 1.2, 1));
          b.setColorAt(k, new THREE.Color(0xffffff));
        }
        if (n === 5) b.setGeometryIdAt(10, 1);
      },
    });
  },
  'batched mesh that grows': () => {
    const b = batch();
    return lit(b, {
      step: (n) => {
        if (n !== 2) return;
        b.setInstanceCount(200);
        b.setGeometrySize(2000, 8000);
        const g = b.addGeometry(new THREE.TorusGeometry(0.3, 0.1, 8, 16));
        for (let i = 0; i < 90; i++) {
          const k = b.addInstance(g);
          b.setMatrixAt(k, m4.makeTranslation((i % 10) * 0.45 - 2, Math.floor(i / 10) * 0.35 - 1.5, 0.8));
          b.setColorAt(k, new THREE.Color(0xffffff));
        }
      },
    });
  },
  'skinned mesh, moving': () => {
    const { mesh, bones } = bent();
    return lit(mesh, {
      step: (n) => {
        bones[1]!.rotation.z = 0.5 + n * 0.05;
        bones[2]!.rotation.x = 0.4;
      },
    });
  },
  'morph targets, moving': () => {
    const m = new THREE.Mesh(rounding(), standard({ color: 0xaa88cc }));
    return lit(m, { frames: 10, step: (n) => void (m.morphTargetInfluences![0] = n * 0.1) });
  },
  'level of detail, coming nearer': () => {
    const l = new THREE.LOD();
    l.addLevel(ball(standard({ color: 0xff8888 })), 0);
    l.addLevel(box(standard({ color: 0x88ff88 }), 1.5), 6);
    l.addLevel(new THREE.Mesh(new THREE.ConeGeometry(1, 2), standard({ color: 0x8888ff })), 9);
    const c = lit(l, { frames: 14 });
    c.step = (n) => void (c.camera.position.z = 12 - n * 0.7);
    return c;
  },
  'colours with an alpha put on a shape': () => {
    const b = ball(standard({ vertexColors: true, transparent: true }));
    b.geometry.setAttribute('color', colours(b.geometry, 3));
    return lit(b, turned((on) => void b.geometry.setAttribute('color', colours(b.geometry, on ? 4 : 3))));
  },
  'another attribute put in the place of one': () => {
    const b = ball(standard({ map: squares() }));
    const flat = new THREE.SphereGeometry(1.2, 48, 32).scale(1, 0.5, 1).attributes;
    const was = { ...b.geometry.attributes };
    return lit(b, turned((on) => void Object.assign(b.geometry.attributes, on ? { position: flat.position, normal: flat.normal } : was)));
  },
  'another index put in the place of one': () => {
    const b = ball(standard({ color: 0xcc8844, side: THREE.DoubleSide }));
    const all = b.geometry.index!;
    const some = new THREE.Uint16BufferAttribute(Array.from(all.array).filter((_, i) => Math.floor(i / 6) % 2 === 0), 1);
    return lit(b, turned((on) => void (b.geometry.index = on ? some : all)));
  },
  'corners moved, a part of them sent': () => {
    const b = ball(standard({ color: 0xcc8844 }));
    const p = b.geometry.attributes.position as THREE.BufferAttribute;
    return lit(b, {
      frames: 10,
      step: (n) => {
        for (let i = 200; i < 400; i++) p.setY(i, p.getY(i) + Math.sin(i + n) * 0.01);
        p.addUpdateRange(600, 600);
        p.needsUpdate = true;
      },
    });
  },
  'drawRange and groups': () => {
    const b = box([standard({ color: 0xff8844 }), standard({ color: 0x4488ff })], 1.6);
    const g = b.geometry;
    return lit(b, {
      frames: 14,
      step: (n) => {
        if (n === 0) {
          g.clearGroups();
          g.addGroup(0, 36, 0);
        }
        if (n === 5) g.setDrawRange(0, 18);
        if (n === 8) {
          g.setDrawRange(0, Infinity);
          g.clearGroups();
          g.addGroup(0, 12, 1);
          g.addGroup(12, 24, 0);
        }
        if (n === 11) g.groups[0]!.count = 6;
      },
    });
  },
  'line loop: its stretch, and one more corner': () => {
    const g = path(ring(12));
    return lit(new THREE.LineLoop(g, line()), {
      thin: true,
      frames: 14,
      step: (n) => {
        if (n === 5) g.setDrawRange(1, 6);
        if (n === 8) g.setDrawRange(0, Infinity);
        if (n === 11) g.attributes.position!.setXYZ(4, 0, 0, 0);
        if (n === 11) g.attributes.position!.needsUpdate = true;
      },
    });
  },
  'mirrored on the way': () => {
    const k = new THREE.Mesh(new THREE.TorusKnotGeometry(0.7, 0.25, 80, 12), standard({ map: squares() }));
    return lit(k, turned((on) => void (k.scale.x = on ? -1 : 1)));
  },
  'visible, layers and renderOrder': () => {
    const a = ball(standard({ color: 0xff8844 }));
    const b = box(standard({ color: 0x4488ff, depthTest: false }));
    return lit([a, b], {
      frames: 16,
      step: (n) => {
        if (n === 4) a.visible = false;
        if (n === 7) a.visible = true;
        if (n === 7) b.renderOrder = -1;
        if (n === 10) b.layers.set(2);
        if (n === 13) b.layers.set(0);
      },
    });
  },
  'matrices worked out by the page': () => {
    const [a, b] = [ball(standard({ color: 0xff8844 })), box(standard({ color: 0x4488ff }))];
    a.scale.setScalar(0.5);
    return lit([a, b], {
      frames: 16,
      step: (n) => {
        if (n === 4) {
          a.matrixAutoUpdate = false;
          a.matrix.makeTranslation(-1, 0.5, 0);
        }
        if (n === 8) {
          b.matrixWorldAutoUpdate = false;
          b.matrixWorld.makeTranslation(1, -0.5, 0);
        }
        if (n === 12) b.matrixWorld.makeTranslation(1, 0.5, 0);
      },
    });
  },
  'turned round a point of its own': () => {
    const b = box(standard({ map: squares() }));
    return lit(b, {
      frames: 14,
      step: (n) => {
        b.rotation.z = n * 0.1;
        if (n === 7) (b as unknown as { pivot: THREE.Vector3 | null }).pivot = new THREE.Vector3(0.5, 0.5, 0);
      },
    });
  },
  'two scenes by turns, with one material': () => {
    const m = standard({ metalness: 0.5, roughness: 0.3, map: squares() });
    const [one, two] = [lit(ball(m)), lit([box(m, 1.5), new THREE.PointLight(0xff4444, 10)])];
    one.scene.fog = new THREE.Fog(0x556677, 2, 8);
    two.scene.environment = sky(0.9, 0.2, 0.1);
    const c: Comparison = { ...one, frames: 14 };
    c.step = (n) => void (c.scene = (n % 2 ? two : one).scene);
    return c;
  },
  'things taken out and put in': () => {
    const a = ball(standard({ color: 0xff8844 }));
    const b = box(standard({ color: 0x4488ff }));
    b.position.x = 1.4;
    const c = lit([a, b], { frames: 14 });
    c.step = (n) => {
      if (n === 4) c.scene.remove(b);
      if (n === 7) a.add(b);
      if (n === 10) a.geometry = new THREE.TorusGeometry(0.9, 0.3, 16, 40);
    };
    return c;
  },
  'sprite: its centre and its turn': () => {
    const s = new THREE.Sprite(new THREE.SpriteMaterial({ map: squares() }));
    (s as THREE.Object3D).castShadow = true;
    return lit(s, turned((on) => {
      s.center.set(on ? 0 : 1, on ? 1 : 0.5);
      s.material.rotation = on ? 0.7 : 0.2;
    }));
  },
  'lights: brighter, moved, one more, one less': () => {
    const c = lit(ball(standard({ color: 0xcccccc })), { frames: 18 });
    const [s] = c.scene.children as [THREE.DirectionalLight];
    const p = new THREE.PointLight(0xff4444, 30);
    p.position.set(-2, 1, 2);
    c.step = (n) => {
      if (n === 4) s.intensity = 4;
      if (n === 7) s.position.set(-3, 1, 1);
      if (n === 10) c.scene.add(p);
      if (n === 13) s.visible = false;
      if (n === 16) c.scene.remove(p);
    };
    return c;
  },
  'spot light through another picture': () => {
    const s = at(new THREE.SpotLight(0xffffff, 160, 0, 0.5, 0.2));
    s.map = squares('#ffcc44', '#2266ff', 6);
    return Object.assign(shaded(s), turned((on) => void (s.map = on ? squares('#ff4444', '#44ff44', 3) : squares('#ffffff', '#222222', 8))));
  },
  'shadows: on, off, and only when asked': () => {
    const light = sun();
    const c = shaded(light, { frames: 22 });
    c.step = (n) => {
      if (n === 4) c.thing.castShadow = false;
      if (n === 7) c.thing.castShadow = true;
      if (n === 7) c.floor.receiveShadow = false;
      if (n === 10) c.floor.receiveShadow = true;
      if (n === 13) light.castShadow = false;
      if (n === 16) light.castShadow = true;
      if (n === 18) light.shadow.autoUpdate = false;
      if (n === 19) c.thing.position.x = 1;
      asked = n === 21;
    };
    // (Whoever has drawn the map takes that back: the other one has to be asked as well.)
    let asked = false;
    c.each = () => void (light.shadow.needsUpdate = asked);
    return c;
  },
  'shadow of a thing whose sides change': () => {
    const c = shaded(sun());
    const m = standard({ color: 0xcc8844 });
    c.thing.geometry = new THREE.PlaneGeometry(1.5, 1.5).rotateX(-1);
    c.thing.material = m;
    return Object.assign(c, { frames: 18, step: (n: number) => void (n % 6 === 5 && (m.shadowSide = [THREE.FrontSide, THREE.BackSide, THREE.DoubleSide][(n - 5) / 6]!)) });
  },
  'sky: another, a larger one, the first again': () => {
    const c = lit(ball(standard({ metalness: 0.8, roughness: 0.2 })), { frames: 18 });
    const [red, large] = [sky(0.9, 0.2, 0.1), sky(0.1, 0.3, 0.9, 512)];
    c.step = (n) => {
      if (n === 4) c.scene.environment = red;
      if (n === 8) c.scene.environment = large;
      if (n === 12) c.scene.environment = SKY;
      if (n === 15) c.scene.environment = null;
    };
    return c;
  },
  'sky: brighter and turned': () => {
    const c = lit(ball(standard({ metalness: 0.8, roughness: 0.2 })));
    Object.assign(c, turned((on) => {
      c.scene.environmentIntensity = on ? 2 : 0.5;
      c.scene.environmentRotation.y = on ? 1.5 : 3;
    }));
    return c;
  },
  'sky whose picture comes late': () => {
    const late = sky(0.8, 0.6, 0.2);
    const { image } = late;
    late.image = { data: null, width: 0, height: 0 } as unknown as typeof image;
    const c = lit(ball(standard({ metalness: 0.8, roughness: 0.2 })), { sky: false, frames: 10 });
    c.scene.environment = late;
    c.step = (n) => {
      if (n !== 5) return;
      late.image = image;
      late.needsUpdate = true;
    };
    return c;
  },
  'an environment map of the material itself': () => {
    const m = standard({ metalness: 0.8, roughness: 0.2, envMap: SKY });
    const [red, blue] = [sky(0.9, 0.2, 0.1), sky(0.1, 0.3, 0.9)];
    return lit(ball(m), {
      sky: false,
      frames: 14,
      step: (n) => {
        if (n === 4) m.envMap = red;
        if (n === 8) m.envMap = blue;
        if (n === 11) m.envMapIntensity = 2;
      },
    });
  },
  'fog, background and exposure': () => {
    const c = lit(ball(standard({ color: 0xffaa66 })), { frames: 20 });
    let bright = 1;
    c.each = (r) => void (r.toneMappingExposure = bright);
    c.step = (n) => {
      if (n === 4) c.scene.fog = new THREE.Fog(0x556677, 2, 8);
      if (n === 7) c.scene.fog!.color.set(0xff2200);
      if (n === 10) c.scene.fog = new THREE.FogExp2(0x8899aa, 0.3);
      if (n === 13) c.scene.fog = null;
      if (n === 15) (c.scene.background as THREE.Color).set(0xddccbb);
      bright = n < 17 ? 1 : 1.8;
    };
    return c;
  },
  'colour space of the picture': () => {
    let space: string = THREE.SRGBColorSpace;
    return lit(ball(standard({ map: squares() })), { frames: 10, step: (n) => void (n === 5 && (space = THREE.LinearSRGBColorSpace)), each: (r) => void (r.outputColorSpace = space) });
  },
  'tone mapping, another on the way': () => {
    let kind: THREE.ToneMapping = THREE.ACESFilmicToneMapping;
    return lit(ball(standard({ map: squares() })), { frames: 10, step: (n) => void (n === 5 && (kind = THREE.AgXToneMapping)), each: (r) => void (r.toneMapping = kind) });
  },
  'a hook that changes a uniform between two things': () => {
    const m = new THREE.ShaderMaterial({
      uniforms: { tint: { value: new THREE.Color() } },
      vertexShader: 'void main() { gl_Position = projectionMatrix * modelViewMatrix * vec4( position, 1.0 ); }',
      fragmentShader: 'uniform vec3 tint; void main() { gl_FragColor = vec4( tint, 1.0 ); }',
    });
    const things = [0xff4444, 0x44ff44, 0x4444ff].map((c, i) => {
      const b = box(m, 0.8);
      b.position.x = i - 1;
      b.onBeforeRender = () => {
        (m.uniforms.tint!.value as THREE.Color).set(c);
        m.uniformsNeedUpdate = true;
      };
      return b;
    });
    return lit(things);
  },
  'hooks that move a thing and count its draws': () => {
    const b = box(standard({ color: 0x4488ff }));
    const late = ball(standard({ color: 0xff8844 }));
    b.onBeforeRender = (_r, _s, camera) => void b.matrixWorld.copyPosition(m4.makeTranslation(camera.position.x + 0.5, 0.5, 1));
    let [before, after] = [0, 0];
    late.onBeforeRender = () => void before++;
    late.onAfterRender = () => void after++;
    return lit([b, late], { check: (_engine, n) => (before !== 2 * n + 1 || after !== before ? `${before} calls before and ${after} after, in ${n + 1} frames` : undefined) });
  },
  'textures given back and used again': () => {
    const t = squares();
    const a = ball(standard({ map: t }));
    const b = batch();
    return lit([a, b], {
      frames: 8,
      step: (n) => {
        if (n === 3 || n === 5) t.dispose();
        if (n === 5) (a.material as THREE.MeshStandardMaterial).map = squares('#4c8', '#222');
        if (n !== 6) return;
        b.removeFromParent();
        b.dispose();
      },
    });
  },
  'canvas texture of another size': () => {
    const t = squares();
    const canvas = t.image as HTMLCanvasElement;
    return lit(ball(standard({ map: t })), turned((on) => {
      canvas.width = canvas.height = on ? 64 : 200;
      const c = canvas.getContext('2d')!;
      c.fillStyle = on ? '#c33' : '#3c3';
      c.fillRect(0, 0, canvas.width, canvas.height / 2);
      t.dispose();
      t.needsUpdate = true;
    }));
  },
};

// ------------------------------------------------------------------------------------------------------- frozen things

/** Everything under `things` frozen, looked at from a camera that moves. */
function still(things: THREE.Object3D[], more: Partial<Comparison> = {}): Comparison {
  const g = new THREE.Group();
  g.add(...things);
  const c = lit(g, { frames: 30, ...more });
  freeze(g);
  c.step = (n) => {
    c.camera.position.x = Math.sin(n * 0.1);
    c.camera.lookAt(0, 0, 0);
    more.step?.(n);
  };
  return c;
}

const FROZEN: Record<string, () => Comparison> = {
  'frozen: draw calls are counted as before': () => {
    let first = 0;
    return still([ball(standard({ color: 0xff8844 })), crowd(), batch()], {
      check: (engine, n) => {
        const { calls } = engine.info;
        if (n === 1) first = calls;
        if (n > 1 && calls !== first) return `${calls} draw calls in frame ${n + 1}, ${first} at first`;
      },
    });
  },
  'frozen: a material, with needsUpdate': () => {
    const m = standard({ color: 0xff8844 });
    return still([ball(m)], { step: (n) => void (n === 12 && Object.assign(m, { color: new THREE.Color(0x33ccff), needsUpdate: true })) });
  },
  'frozen: how a material is laid on, with needsUpdate': () => {
    const m = basic({ color: 0x66aaff });
    return still([ball(standard({ map: squares() })), pane(0.3, 1.3, m, 1.4, 1.4)], {
      step: (n) => {
        if (n === 12) Object.assign(m, { colorWrite: false, needsUpdate: true });
        if (n === 20) Object.assign(m, { colorWrite: true, transparent: true, opacity: 0.5, needsUpdate: true });
      },
    });
  },
  'frozen: hidden, shown, and in another order': () => {
    const [a, b] = [ball(standard({ color: 0xff8844 })), box(standard({ color: 0x4488ff, depthTest: false }))];
    return still([a, b], {
      step: (n) => {
        if (n === 12) a.visible = false;
        if (n === 16) a.visible = true;
        if (n === 20) b.renderOrder = -1;
      },
    });
  },
  'frozen: instances moved and coloured': () => {
    const k = crowd(60, false);
    return still([k], {
      step: (n) => {
        if (n === 12) {
          k.setMatrixAt(3, m4.makeTranslation(0, 1.4, 1));
          k.instanceMatrix.needsUpdate = true;
        }
        if (n !== 20) return;
        for (let i = 0; i < 60; i++) k.setColorAt(i, new THREE.Color().setHSL(i / 60, 0.7, 0.5));
      },
    });
  },
  'frozen: a batch, its instances and its first colour': () => {
    const b = batch(standard(), false);
    return still([b], {
      step: (n) => {
        if (n === 10) b.setVisibleAt(5, false);
        if (n === 14) b.setMatrixAt(3, m4.makeTranslation(0, 1.4, 1));
        if (n === 20) for (let i = 0; i < 40; i++) b.setColorAt(i, new THREE.Color().setHSL(i / 40, 0.6, 0.6));
      },
    });
  },
  'frozen: a thing moved with updateMatrix': () => {
    const a = ball(standard({ color: 0xff8844 }));
    return still([a, box(standard({ color: 0x4488ff }), 1.8)], {
      step: (n) => {
        if (n !== 12) return;
        a.position.x = 1;
        a.updateMatrix();
      },
    });
  },
  'frozen: a texture drawn anew, another shape': () => {
    const t = squares();
    const a = ball(standard({ map: t }));
    return still([a], {
      step: (n) => {
        if (n === 12) {
          const c = (t.image as HTMLCanvasElement).getContext('2d')!;
          c.fillStyle = '#c33';
          c.fillRect(0, 0, 128, 64);
          t.needsUpdate = true;
        }
        if (n === 20) a.geometry = new THREE.TorusGeometry(0.9, 0.3, 16, 40);
      },
    });
  },
  'frozen: another sky, fog and light': () => {
    const c = still([ball(standard({ metalness: 0.6, roughness: 0.3 })), batch()]);
    const red = sky(0.9, 0.2, 0.1);
    const turn = c.step!;
    c.step = (n) => {
      turn(n);
      if (n === 10) c.scene.environment = red;
      if (n === 15) c.scene.fog = new THREE.Fog(0x556677, 2, 8);
      if (n === 20) (c.scene.children[0] as THREE.Light).intensity = 5;
      if (n === 25) c.scene.environment = SKY;
    };
    return c;
  },
};

// ------------------------------------------------------------------------------------------------------- what is known to be missing

const GAPS: Record<string, () => Comparison> = {
  'not supported: transmission': () => lit([ball(new THREE.MeshPhysicalMaterial({ color: 0xffffff, roughness: 0.1, transmission: 1, thickness: 0.5 })), box(standard({ color: 0x44aa66 }))], { gap: true }),
  'not supported: shadow of a point light': () => shaded(at(new THREE.PointLight(0xffffff, 60), 2, 3, 2), { gap: true }),
  'not supported: wireframe': () => lit(new THREE.Mesh(new THREE.SphereGeometry(1.2, 12, 8), basic({ color: 0xffffff, wireframe: true })), { gap: true }),
  'not supported: cube texture': () => {
    const faces = ['#f88', '#8f8', '#88f', '#ff8', '#8ff', '#f8f'].map((c) => picture((x) => {
      x.fillStyle = c;
      x.fillRect(0, 0, 32, 32);
    }, true, 32).image as HTMLCanvasElement);
    const t = new THREE.CubeTexture(faces as unknown as HTMLImageElement[]);
    t.needsUpdate = true;
    return lit(ball(basic({ envMap: t })), { gap: true });
  },
};

export const SCENES: Record<string, () => Comparison> = { ...MADE, ...CHANGED, ...FROZEN, ...GAPS };
