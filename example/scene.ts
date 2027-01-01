import * as THREE from 'three';
import { mergeGeometries } from 'three/addons/utils/BufferGeometryUtils.js';

/** Numbers that look like chance and are the same on every visit. */
function dice(seed: number): () => number {
  let a = seed;
  return () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const SKY_HIGH = new THREE.Color(0x3f6fa8);
const SKY_LOW = new THREE.Color(0xd8c3a5);
const EARTH = new THREE.Color(0x4a4237);
const SUN_FROM = new THREE.Vector3(-0.55, 0.42, 0.35).normalize();

/** The light from all round, as an equirectangular picture: a sky, the earth, and a wide glow where the sun is. */
function surroundings(): THREE.DataTexture {
  const [w, h] = [256, 128];
  const data = new Uint16Array(w * h * 4);
  const c = new THREE.Color();
  const v = new THREE.Vector3();
  for (let y = 0; y < h; y++)
    for (let x = 0; x < w; x++) {
      const up = ((y + 0.5) / h - 0.5) * Math.PI;
      const round = ((x + 0.5) / w - 0.5) * Math.PI * 2;
      v.set(Math.cos(up) * Math.cos(round), Math.sin(up), Math.cos(up) * Math.sin(round));
      if (v.y >= 0) c.lerpColors(SKY_LOW, SKY_HIGH, Math.sqrt(v.y));
      else c.lerpColors(SKY_LOW, EARTH, Math.min(1, -v.y * 6));
      const glow = 6 * Math.pow(Math.max(0, v.dot(SUN_FROM)), 60);
      const at = (y * w + x) * 4;
      data[at] = THREE.DataUtils.toHalfFloat(c.r + glow);
      data[at + 1] = THREE.DataUtils.toHalfFloat(c.g + glow * 0.85);
      data[at + 2] = THREE.DataUtils.toHalfFloat(c.b + glow * 0.6);
      data[at + 3] = THREE.DataUtils.toHalfFloat(1);
    }
  const t = new THREE.DataTexture(data, w, h, THREE.RGBAFormat, THREE.HalfFloatType);
  t.mapping = THREE.EquirectangularReflectionMapping;
  t.minFilter = t.magFilter = THREE.LinearFilter;
  t.needsUpdate = true;
  return t;
}

/** A square picture drawn on a canvas, to be laid side by side. */
function drawn(size: number, colours: boolean, draw: (c: CanvasRenderingContext2D, size: number) => void): THREE.CanvasTexture {
  const canvas = Object.assign(document.createElement('canvas'), { width: size, height: size });
  draw(canvas.getContext('2d')!, size);
  const t = new THREE.CanvasTexture(canvas);
  t.wrapS = t.wrapT = THREE.RepeatWrapping;
  t.anisotropy = 8;
  if (colours) t.colorSpace = THREE.SRGBColorSpace;
  return t;
}

/** Stone in courses: a colour and a bump map that fit one another. */
function masonry(random: () => number, size: number, rows: number, light: string, dark: string): { map: THREE.Texture; bumpMap: THREE.Texture } {
  const stones: { x: number; y: number; w: number; h: number; tone: number }[] = [];
  for (let r = 0; r < rows; r++) {
    const h = size / rows;
    for (let x = r % 2 ? -h : 0; x < size; ) {
      const w = h * (1.4 + random() * 0.9);
      stones.push({ x, y: r * h, w, h, tone: random() });
      x += w;
    }
  }
  const speckle = (c: CanvasRenderingContext2D, n: number, alpha: number): void => {
    for (let i = 0; i < n; i++) {
      c.fillStyle = random() < 0.5 ? `rgb(0 0 0 / ${alpha})` : `rgb(255 255 255 / ${alpha})`;
      const r = 1 + random() * 3;
      c.fillRect(random() * size, random() * size, r, r);
    }
  };
  const map = drawn(size, true, (c) => {
    c.fillStyle = dark;
    c.fillRect(0, 0, size, size);
    for (const s of stones) {
      c.globalAlpha = 0.72 + s.tone * 0.28;
      c.fillStyle = light;
      c.fillRect(s.x + 2, s.y + 2, s.w - 4, s.h - 4);
    }
    c.globalAlpha = 1;
    speckle(c, 9000, 0.06);
  });
  const bumpMap = drawn(size, false, (c) => {
    c.fillStyle = '#000';
    c.fillRect(0, 0, size, size);
    for (const s of stones) {
      const v = Math.round(150 + s.tone * 90);
      c.fillStyle = `rgb(${v} ${v} ${v})`;
      c.fillRect(s.x + 3, s.y + 3, s.w - 6, s.h - 6);
    }
    speckle(c, 5000, 0.12);
  });
  return { map, bumpMap };
}

/** A solid with its corners at y = 0, as the shapes of the town are. */
const standing = (g: THREE.BufferGeometry): THREE.BufferGeometry => {
  g.computeBoundingBox();
  return g.translate(0, -g.boundingBox!.min.y, 0);
};

/** Indexed, with the same attributes, as a batch wants its shapes. */
const batchable = (g: THREE.BufferGeometry): THREE.BufferGeometry => {
  if (g.index) return g;
  return g.setIndex(Array.from({ length: g.attributes.position!.count }, (_, i) => i));
};

export interface Scenery {
  scene: THREE.Scene;
  /** How many things stand in it. */
  objects: number;
  /** Puts what moves where it is at `t` seconds. */
  move(t: number): void;
}

/** A town of stone, all of it made here: one BatchedMesh of 12,000 stones, a wood of instances, a few things that move. */
export function scenery(): Scenery {
  const random = dice(7);
  const scene = new THREE.Scene();
  scene.background = new THREE.Color(0xcbbca6);
  scene.fog = new THREE.Fog(0xcbbca6, 60, 420);
  scene.environment = surroundings();
  scene.environmentIntensity = 0.55;

  const sun = new THREE.DirectionalLight(0xfff0d8, 3.2);
  sun.position.copy(SUN_FROM).multiplyScalar(220);
  sun.castShadow = true;
  sun.shadow.mapSize.set(4096, 4096);
  Object.assign(sun.shadow.camera, { left: -150, right: 150, top: 150, bottom: -150, near: 20, far: 460 });
  sun.shadow.bias = -0.0004;
  sun.shadow.normalBias = 0.06;
  scene.add(sun, new THREE.HemisphereLight(0x9fc0e6, 0x6b5d48, 0.5));

  const ground = masonry(random, 1024, 8, '#a59a86', '#5f574a');
  ground.map.repeat.set(70, 70);
  ground.bumpMap.repeat.set(70, 70);
  const floor = new THREE.Mesh(new THREE.PlaneGeometry(900, 900).rotateX(-Math.PI / 2), new THREE.MeshStandardMaterial({ ...ground, bumpScale: 2, roughness: 0.95 }));
  floor.name = 'the ground';
  floor.receiveShadow = true;
  scene.add(floor);

  // The town: one mesh, ten shapes, twelve thousand stones with a place and a colour each.
  const wall = masonry(random, 512, 6, '#c9bda6', '#76694f');
  const shapes = [
    new THREE.BoxGeometry(1, 1, 1, 2, 2, 2),
    new THREE.BoxGeometry(0.7, 1.9, 0.7),
    new THREE.CylinderGeometry(0.42, 0.5, 2.2, 20, 1),
    new THREE.CylinderGeometry(0.5, 0.5, 0.7, 6, 1),
    new THREE.ConeGeometry(0.75, 1.1, 4, 1),
    new THREE.SphereGeometry(0.55, 16, 10),
    new THREE.TorusGeometry(0.62, 0.18, 8, 18, Math.PI),
    new THREE.DodecahedronGeometry(0.62, 0),
    mergeGeometries([new THREE.BoxGeometry(1.4, 0.35, 1), new THREE.BoxGeometry(1, 0.35, 1).translate(0.2, 0.35, 0), new THREE.BoxGeometry(0.6, 0.35, 1).translate(0.4, 0.7, 0)]),
    new THREE.IcosahedronGeometry(0.6, 1),
  ].map((g) => batchable(standing(g)));
  const corners = shapes.reduce((n, g) => n + g.attributes.position!.count, 0);
  const entries = shapes.reduce((n, g) => n + g.index!.count, 0);
  const STONES = 12000;
  const town = new THREE.BatchedMesh(STONES, corners, entries, new THREE.MeshStandardMaterial({ ...wall, bumpScale: 1.5, roughness: 0.85 }));
  town.name = 'the town';
  town.castShadow = town.receiveShadow = true;
  const ids = shapes.map((g) => town.addGeometry(g));
  const [m, q, p, s, c] = [new THREE.Matrix4(), new THREE.Quaternion(), new THREE.Vector3(), new THREE.Vector3(), new THREE.Color()];
  const UP = new THREE.Vector3(0, 1, 0);
  for (let i = 0; i < STONES; i++) {
    // In rings round an open place, higher the farther out.
    const ring = Math.floor(Math.sqrt(random()) * 34);
    const r = 15 + ring * 5.4 + random() * 2.6;
    const a = random() * Math.PI * 2;
    const tall = random() < 0.25;
    const size = (0.8 + random() * 1.5) * (1 + ring * 0.035);
    p.set(Math.cos(a) * r, 0, Math.sin(a) * r);
    q.setFromAxisAngle(UP, -a + (random() < 0.8 ? 0 : random() * 3));
    s.set(size, size * (tall ? 2.2 + random() * 2.4 : 1), size);
    const stone = town.addInstance(ids[tall ? Math.floor(random() * 3) : Math.floor(random() * ids.length)]!);
    town.setMatrixAt(stone, m.compose(p, q, s));
    town.setColorAt(stone, c.setHSL(0.07 + random() * 0.05, 0.12 + random() * 0.22, 0.55 + random() * 0.35));
  }
  scene.add(town);

  // The wood: two meshes of 2,600 instances.
  const TREES = 2600;
  const crowns = new THREE.InstancedMesh(
    mergeGeometries([new THREE.ConeGeometry(1.5, 2.6, 9).translate(0, 2.6, 0), new THREE.ConeGeometry(1.15, 2.2, 9).translate(0, 4, 0), new THREE.ConeGeometry(0.75, 1.8, 9).translate(0, 5.3, 0)]),
    new THREE.MeshLambertMaterial({ color: 0x6f8a4e }),
    TREES,
  );
  const trunks = new THREE.InstancedMesh(new THREE.CylinderGeometry(0.16, 0.24, 1.6, 7).translate(0, 0.8, 0), new THREE.MeshLambertMaterial({ color: 0x6a5038 }), TREES);
  for (let i = 0; i < TREES; i++) {
    const a = random() * Math.PI * 2;
    const r = 205 + Math.sqrt(random()) * 130;
    const size = 1.1 + random() * 1.5;
    m.compose(p.set(Math.cos(a) * r, 0, Math.sin(a) * r), q.setFromAxisAngle(UP, random() * 6), s.setScalar(size));
    crowns.setMatrixAt(i, m);
    trunks.setMatrixAt(i, m);
    crowns.setColorAt(i, c.setHSL(0.2 + random() * 0.1, 0.35, 0.45 + random() * 0.3));
  }
  crowns.name = 'the crowns';
  trunks.name = 'the trunks';
  for (const wood of [crowns, trunks]) {
    wood.castShadow = wood.receiveShadow = true;
    scene.add(wood);
  }

  // What moves: knots of metal over the open place, lanterns round it, and the light two of them give.
  const movers = new THREE.Group();
  const knots = Array.from({ length: 7 }, (_, i) => {
    const knot = new THREE.Mesh(
      new THREE.TorusKnotGeometry(i ? 1 : 2.2, i ? 0.3 : 0.62, i ? 90 : 160, 16, 2, i % 2 ? 3 : 5),
      new THREE.MeshStandardMaterial({ color: i ? c.setHSL(i / 7, 0.55, 0.6).clone() : 0xffd9a0, metalness: 1, roughness: i ? 0.08 + i * 0.06 : 0.16 }),
    );
    knot.castShadow = knot.receiveShadow = true;
    movers.add(knot);
    return knot;
  });
  const LANTERNS = 48;
  const lanterns = new THREE.InstancedMesh(new THREE.OctahedronGeometry(0.3), new THREE.MeshBasicMaterial({ color: 0xffc46b }), LANTERNS);
  lanterns.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
  lanterns.frustumCulled = false;
  const lamps = [0xff9a4a, 0x6ab4ff].map((colour) => new THREE.PointLight(colour, 260, 40));
  const beam = new THREE.SpotLight(0xffe2b8, 900, 60, 0.5, 0.6);
  beam.position.set(0, 24, 0.01);
  beam.castShadow = true;
  beam.shadow.mapSize.set(1024, 1024);
  beam.shadow.bias = -0.0005;
  const plinth = new THREE.Mesh(standing(new THREE.CylinderGeometry(4.4, 5, 1.1, 40)), new THREE.MeshStandardMaterial({ map: wall.map, bumpMap: wall.bumpMap, bumpScale: 1, roughness: 0.7 }));
  plinth.castShadow = plinth.receiveShadow = true;
  const glass = new THREE.Mesh(new THREE.SphereGeometry(4.1, 48, 24), new THREE.MeshStandardMaterial({ color: 0x9fd4ff, transparent: true, opacity: 0.22, roughness: 0.05, metalness: 0.1 }));
  glass.position.y = 5;
  movers.add(lanterns, ...lamps, beam, beam.target);
  scene.add(plinth, movers, glass);

  const move = (t: number): void => {
    knots.forEach((knot, i) => {
      const a = (i / 6) * Math.PI * 2 + t * 0.3;
      if (i) knot.position.set(Math.cos(a) * 10, 2.6 + Math.sin(t * 0.9 + i) * 0.7, Math.sin(a) * 10);
      else knot.position.set(0, 5, 0);
      knot.rotation.set(t * 0.4 + i, t * 0.55, 0);
    });
    for (let i = 0; i < LANTERNS; i++) {
      const a = (i / LANTERNS) * Math.PI * 2 - t * 0.08;
      m.makeRotationY(t + i).setPosition(Math.cos(a) * 13.4, 1.7 + Math.sin(t * 1.3 + i * 0.7) * 0.25, Math.sin(a) * 13.4);
      lanterns.setMatrixAt(i, m);
    }
    lanterns.instanceMatrix.needsUpdate = true;
    lamps.forEach((lamp, i) => lamp.position.set(Math.cos(t * 0.5 + i * Math.PI) * 8, 3, Math.sin(t * 0.5 + i * Math.PI) * 8));
  };
  move(0);
  return { scene, objects: STONES + TREES * 2 + LANTERNS + knots.length + 3, move };
}
