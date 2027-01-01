import * as THREE from 'three';
import { BlockWriter, mat3, type BlockMember, type Uniform } from './blockWriter';
import { putFloat, type Words } from './layout';

const OPACITY = 0;
const DIFFUSE = 1;
const EMISSIVE = 2;
const ROUGHNESS = 3;
const METALNESS = 4;
const ALPHA_TEST = 5;
const BUMP_SCALE = 6;
const NORMAL_SCALE = 7;
const ENV_INTENSITY = 8;
const ENV_ROTATION = 9;
const AO_INTENSITY = 10;
const LIGHTMAP_INTENSITY = 11;
/** A texture's place on the surface; which texture is in `maps`. */
const TRANSFORM = 12;

/** By the uniform's name: how it is written, and the property it comes from. */
const VALUES: Record<string, readonly [number, string]> = {
  opacity: [OPACITY, 'opacity'], diffuse: [DIFFUSE, 'color'], emissive: [EMISSIVE, 'emissive'], roughness: [ROUGHNESS, 'roughness'], metalness: [METALNESS, 'metalness'],
  alphaTest: [ALPHA_TEST, 'alphaTest'], bumpScale: [BUMP_SCALE, 'bumpScale'], normalScale: [NORMAL_SCALE, 'normalScale'], envMapIntensity: [ENV_INTENSITY, 'envMapIntensity'],
  envMapRotation: [ENV_ROTATION, 'envMapRotation'], aoMapIntensity: [AO_INTENSITY, 'aoMapIntensity'], lightMapIntensity: [LIGHTMAP_INTENSITY, 'lightMapIntensity'],
};
const MAPS = ['map', 'alphaMap', 'bumpMap', 'normalMap', 'emissiveMap', 'specularMap', 'lightMap', 'aoMap', 'metalnessMap', 'roughnessMap', 'displacementMap'];


/** What else three copies from these materials: seldom in a shader, left to three. */
const OTHERS = new Set(['displacementScale', 'displacementBias', 'reflectivity', 'ior', 'refractionRatio']);

/** The texture under one of the MAPS' names, by its number: a name looked up as a string costs more than all the rest of a member. */
function mapOf(material: THREE.Material, map: number): THREE.Texture | null | undefined {
  const m = material as THREE.MeshPhongMaterial & THREE.MeshStandardMaterial;
  switch (map) {
    case 0: return m.map;
    case 1: return m.alphaMap;
    case 2: return m.bumpMap;
    case 3: return m.normalMap;
    case 4: return m.emissiveMap;
    case 5: return m.specularMap;
    case 6: return m.lightMap;
    case 7: return m.aoMap;
    case 8: return m.metalnessMap;
    case 9: return m.roughnessMap;
    default: return m.displacementMap;
  }
}

/** three's record of a material: the sky it reflects and how that is turned. */
export interface Reflected {
  envMap?: THREE.Texture;
  envMapRotation?: THREE.Euler;
}

/**
 * Writes the block of one of three's plain materials (standard, basic, Lambert, depth) from the material itself.
 * three's `refreshMaterialUniforms` copies everything a material has into uniform objects first, with six sines for
 * the sky's turn and two for each texture's place, for materials that hardly ever change. This reads what the shader
 * has a place for. The values are the ones three gives.
 */
export class MaterialWriter {
  private readonly op: Uint8Array;
  private readonly word: Uint32Array;
  /** By member: the texture a transform is of (its number in MAPS). */
  private readonly of: Uint8Array;
  /** The textures the shader samples (numbers in MAPS) and the uniforms three keeps them in. */
  private readonly maps: Uint8Array;
  private readonly mapUniforms: Uniform[];
  /** What `onBeforeCompile` patches brought, and what this kind of material has no property for (three's defaults). */
  private readonly rest: BlockWriter;
  /**
   * The block last written to, and what its larger members were worked out from: the turn of the sky (`Turn.n`; -1: none)
   * and by member the seven numbers of a texture's place. The same ones make the same nine floats again.
   */
  private at = -1;
  private turned = NaN;
  private readonly from: Float64Array;
  /** From here on `op` holds what follows the scene: its sky's brightness and turn. */
  private readonly late: number;
  /** The sky's brightness is the scene's, or the material's own. */
  private byScene = false;
  private dim = 1;
  /** Whether the last `write` found the material's own part (all but the sky and what patches brought) another than the one before. */
  changed = false;
  /** Whether what patches brought may be another in every frame. */
  readonly loose: boolean;

  /** A writer for the material, or null where three has to do it. */
  static for(material: THREE.Material, members: readonly BlockMember[], bindings: readonly { name: string }[], uniforms: Record<string, Uniform>): MaterialWriter | null {
    const m = material as THREE.MeshStandardMaterial & THREE.MeshBasicMaterial & THREE.MeshLambertMaterial & THREE.MeshDepthMaterial & THREE.MeshPhysicalMaterial;
    if (!(m.isMeshStandardMaterial && !m.isMeshPhysicalMaterial) && !m.isMeshBasicMaterial && !m.isMeshLambertMaterial && !m.isMeshDepthMaterial) return null;
    if (members.some((x) => OTHERS.has(x.name))) return null;
    return new MaterialWriter(m, members, bindings, uniforms);
  }

  private constructor(material: THREE.Material, members: readonly BlockMember[], bindings: readonly { name: string }[], uniforms: Record<string, Uniform>) {
    const placed = (name: string) => (name.endsWith('Transform') && MAPS.includes(name.slice(0, -9)) ? name.slice(0, -9) : '');
    const has = (property: string | undefined) => !!property && (material as unknown as Record<string, unknown>)[property] !== undefined;
    const follows = (x: BlockMember) => (x.name === 'envMapIntensity' || x.name === 'envMapRotation' ? 1 : 0);
    const own = members.filter((x) => has(VALUES[x.name]?.[1] ?? placed(x.name))).sort((a, b) => follows(a) - follows(b));
    this.late = own.filter((x) => !follows(x)).length;
    this.op = Uint8Array.from(own, (x) => VALUES[x.name]?.[0] ?? TRANSFORM);
    this.word = Uint32Array.from(own, (x) => x.offset >> 2);
    this.of = Uint8Array.from(own, (x) => Math.max(0, MAPS.indexOf(placed(x.name))));
    const sampled = [...new Set(bindings.map((b) => b.name))].filter((name) => MAPS.includes(name) && uniforms[name]);
    this.maps = Uint8Array.from(sampled, (name) => MAPS.indexOf(name));
    this.mapUniforms = sampled.map((name) => uniforms[name]!);
    this.rest = new BlockWriter(members.filter((x) => !own.includes(x)), uniforms);
    this.loose = this.rest.loose;
    this.from = new Float64Array(own.length * 7).fill(NaN);
  }

  /** Whether the texture lies on the surface as it did when member `i` was last written. */
  private lies(i: number, t: THREE.Texture | null | undefined): boolean {
    const { from } = this;
    const k = i * 7;
    if (!t || !t.matrixAutoUpdate) {
      from[k] = NaN;
      return false;
    }
    const { offset, repeat, center, rotation } = t;
    if (from[k] === offset.x && from[k + 1] === offset.y && from[k + 2] === repeat.x && from[k + 3] === repeat.y && from[k + 4] === center.x && from[k + 5] === center.y && from[k + 6] === rotation) return true;
    from[k] = offset.x;
    from[k + 1] = offset.y;
    from[k + 2] = repeat.x;
    from[k + 3] = repeat.y;
    from[k + 4] = center.x;
    from[k + 5] = center.y;
    from[k + 6] = rotation;
    return false;
  }

  /**
   * `at`: the block's first byte. Writes over what is there (`Words.other`: whether any of it is new). `stays`: nobody
   * else writes there, so what it wrote last time still stands.
   */
  write(w: Words, at: number, material: THREE.Material, reflected: Reflected, scene: THREE.Scene, stays = false): void {
    const { op, word, maps, mapUniforms } = this;
    const m = material as THREE.MeshStandardMaterial;
    // As three: a texture taken away without a new program leaves the last one in its place.
    let swapped = false;
    for (let i = 0; i < maps.length; i++) {
      const t = mapOf(m, maps[i]!);
      if (!t || mapUniforms[i]!.value === t) continue;
      mapUniforms[i]!.value = t;
      swapped = true;
    }
    const base = at >> 2;
    const again = stays && at === this.at;
    this.at = stays ? at : -1;
    const before = w.other;
    w.other = false;
    for (let i = 0; i < this.late; i++) {
      const o = base + word[i]!;
      switch (op[i]) {
        case OPACITY:
          putFloat(w, o, m.opacity);
          break;
        case DIFFUSE:
          colour(w, o, m.color, 1);
          break;
        case EMISSIVE:
          colour(w, o, m.emissive, m.emissiveIntensity);
          break;
        case ROUGHNESS:
          putFloat(w, o, m.roughness);
          break;
        case METALNESS:
          putFloat(w, o, m.metalness);
          break;
        case ALPHA_TEST:
          putFloat(w, o, m.alphaTest);
          break;
        case BUMP_SCALE:
          putFloat(w, o, m.side === THREE.BackSide ? -m.bumpScale : m.bumpScale);
          break;
        case NORMAL_SCALE: {
          const s = m.side === THREE.BackSide ? -1 : 1;
          putFloat(w, o, m.normalScale.x * s);
          putFloat(w, o + 1, m.normalScale.y * s);
          break;
        }
        case AO_INTENSITY:
          putFloat(w, o, m.aoMapIntensity);
          break;
        case LIGHTMAP_INTENSITY:
          putFloat(w, o, m.lightMapIntensity);
          break;
        default: {
          const t = mapOf(m, this.of[i]!);
          if (this.lies(i, t) && again) break;
          place(w, o, t);
        }
      }
    }
    this.changed = again && (swapped || w.other);
    w.other ||= before;
    // A lit material without a sky of its own takes the scene's, as bright as the scene has it.
    this.byScene = !m.envMap && (m.isMeshStandardMaterial || (material as THREE.MeshLambertMaterial).isMeshLambertMaterial);
    this.dim = m.envMapIntensity;
    this.sky(w, base, reflected, scene, again);
    this.rest.write(w, at);
  }

  /** The same place again, for a material that is as it was (settled.ts): only what follows the scene, and what patches brought. */
  rewrite(w: Words, at: number, reflected: Reflected, scene: THREE.Scene): void {
    this.sky(w, at >> 2, reflected, scene, true);
    this.rest.write(w, at, true);
  }

  private sky(w: Words, base: number, reflected: Reflected, scene: THREE.Scene, again: boolean): void {
    for (let i = this.late; i < this.op.length; i++) {
      const o = base + this.word[i]!;
      if (this.op[i] === ENV_INTENSITY) {
        putFloat(w, o, this.byScene && scene.environment ? scene.environmentIntensity : this.dim);
        continue;
      }
      const turn = reflected.envMap && reflected.envMapRotation ? skyTurn(reflected.envMapRotation, reflected.envMap) : NO_TURN;
      if (again && this.turned === turn.n) continue;
      this.turned = turn.n;
      mat3(w, o, turn.matrix.elements);
    }
  }
}

function colour(w: Words, o: number, c: THREE.Color, k: number): void {
  putFloat(w, o, c.r * k);
  putFloat(w, o + 1, c.g * k);
  putFloat(w, o + 2, c.b * k);
}

const AS_IT_IS = [1, 0, 0, 0, 1, 0, 0, 0, 1];

/** The texture's `Matrix3.setUvTransform`, each column on four words. */
function place(w: Words, o: number, t: THREE.Texture | null | undefined): void {
  if (!t || !t.matrixAutoUpdate) {
    mat3(w, o, t ? t.matrix.elements : AS_IT_IS);
    return;
  }
  const { offset, repeat, center, rotation } = t;
  const c = rotation === 0 ? 1 : Math.cos(rotation);
  const s = rotation === 0 ? 0 : Math.sin(rotation);
  putFloat(w, o, repeat.x * c);
  putFloat(w, o + 1, -repeat.y * s);
  putFloat(w, o + 2, 0);
  putFloat(w, o + 4, repeat.x * s);
  putFloat(w, o + 5, repeat.y * c);
  putFloat(w, o + 6, 0);
  putFloat(w, o + 8, -repeat.x * (c * center.x + s * center.y) + center.x + offset.x);
  putFloat(w, o + 9, -repeat.y * (-s * center.x + c * center.y) + center.y + offset.y);
  putFloat(w, o + 10, 1);
}

const _turn = new THREE.Matrix4();
const MIRROR = new THREE.Matrix3().set(-1, 0, 0, 0, 1, 0, 0, 0, 1);
/** A turn of the sky, and a number no other one has. */
interface Turn {
  n: number;
  x: number;
  y: number;
  z: number;
  order: string;
  cube: boolean;
  matrix: THREE.Matrix3;
  used: number;
}
const NO_TURN: Turn = { n: -1, used: 0, x: NaN, y: 0, z: 0, order: '', cube: false, matrix: new THREE.Matrix3().set(0, 0, 0, 0, 0, 0, 0, 0, 0) };
/** The last ones asked for: nearly every material of a scene asks for the same one. */
const turns: Turn[] = [0, 1, 2, 3].map(() => ({ ...NO_TURN, matrix: new THREE.Matrix3() }));
let made = 0;
let asked = 0;

function skyTurn(e: THREE.Euler, sky: THREE.Texture): Turn {
  const cube = (sky as THREE.CubeTexture).isCubeTexture === true && !sky.isRenderTargetTexture;
  let oldest = turns[0]!;
  for (let i = 0; i < turns.length; i++) {
    const t = turns[i]!;
    if (e.x === t.x && e.y === t.y && e.z === t.z && e.order === t.order && cube === t.cube) {
      t.used = ++asked;
      return t;
    }
    if (t.used < oldest.used) oldest = t;
  }
  oldest.matrix.setFromMatrix4(_turn.makeRotationFromEuler(e)).transpose();
  if (cube) oldest.matrix.premultiply(MIRROR);
  return Object.assign(oldest, { n: made++, used: ++asked, x: e.x, y: e.y, z: e.z, order: e.order, cube });
}
