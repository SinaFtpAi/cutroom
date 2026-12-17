import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';

import { expect } from 'vitest';

import type { LoadedBlock } from '../src/registry.js';
import { discoverBlocks } from '../src/registry.js';

/**
 * Test harness for the series 3D blocks (task P5.08): a recording fake
 * three.js runtime and vm loader. The fake counts renderer creations and
 * render calls, and records geometries, materials, objects, view offsets,
 * label text and GLB URLs, so every block's cue wiring, seeded randomness,
 * once-created renderer and seek-driven frame are pinned without a browser.
 * The browser suite in `series-3d.test.ts` owns the golden stills and the
 * byte-identical CPU render proof.
 */

/** Repository root, from `packages/graphics/test/`. */
export const REPO_ROOT = fileURLToPath(new URL('../../../', import.meta.url));

/** The eight 3D blocks, in sorted discovery order. */
export const EXPECTED_SERIES_3D_BLOCK_NAMES = [
  'series/3d-bar',
  'series/3d-box',
  'series/3d-card',
  'series/3d-cylinder',
  'series/3d-grid',
  'series/3d-prop',
  'series/3d-ram',
  'series/3d-scatter',
];

/** Golden still stem per block: the block name after `series/3d-`. */
export function goldenStemOf(blockName: string): string {
  return blockName.slice('series/3d-'.length);
}

/** One recorded geometry construction and its translations. */
export interface FakeGeometryRecord {
  /** Constructor name, such as BoxGeometry or PlaneGeometry. */
  kind: string;
  /** Numeric constructor arguments. */
  args: number[];
  /** Every `translate` call on the geometry. */
  translations: number[][];
  /** BufferGeometry position attribute, when one was set. */
  position?: { array: number[]; itemSize: number };
}

/** One recorded material with the fields the block kit mutates. */
export interface FakeMaterialRecord {
  /** Colour value as passed, usually a palette hex or THREE constant. */
  color?: unknown;
  /** Whether the material is rendered transparent. */
  transparent: boolean;
  /** Current opacity. */
  opacity: number;
  /** Material side, when set. */
  side?: unknown;
  /** Per-material user data such as the grid base opacity. */
  userData: Record<string, unknown>;
  /** Whether the material was marked for update. */
  needsUpdate: boolean;
  /** Map texture, for label planes. */
  map?: unknown;
}

/** Minimal Object3D shape used by the kit, with every field recorded. */
export interface FakeObject {
  /** Kind marker: Group, Mesh, LineSegments, Light, GLBModel or Scene. */
  kind: string;
  /** Child objects. */
  children: FakeObject[];
  /** World position. */
  position: FakeVector;
  /** Euler rotation in radians. */
  rotation: { x: number; y: number; z: number };
  /** Scale. */
  scale: FakeVector;
  /** User data bag. */
  userData: Record<string, unknown>;
  /** Mesh or line material, when present. */
  material?: FakeMaterialRecord;
  /** Geometry record, when present. */
  geometry?: FakeGeometryRecord;
  /** Adds a child object. */
  add: (child: FakeObject) => FakeObject;
  /** Visits this object and all descendants. */
  traverse: (visitor: (object: FakeObject) => void) => void;
}

/** Minimal Vector3 shape with the mutators the kit uses. */
export interface FakeVector {
  /** X component. */
  x: number;
  /** Y component. */
  y: number;
  /** Z component. */
  z: number;
  /** Sets all three components. */
  set: (x: number, y: number, z: number) => FakeVector;
  /** Sets all three components to one value. */
  setScalar: (value: number) => FakeVector;
  /** Scales all three components in place. */
  multiplyScalar: (value: number) => FakeVector;
}

/** One label canvas and the last draw state the kit set on its context. */
export interface FakeLabelCanvas {
  /** Canvas pixel width set by the kit. */
  width: number;
  /** Canvas pixel height set by the kit. */
  height: number;
  /** Last font shorthand set on the 2D context. */
  font: string;
  /** Last text direction set on the 2D context. */
  direction: string;
  /** Width passed to the last `clearRect` call. */
  clearedWidth: number;
  /** Height passed to the last `clearRect` call. */
  clearedHeight: number;
  /** Every text passed to `fillText` on this canvas, in draw order. */
  drawnTexts: string[];
}

/** A recorded PerspectiveCamera. */
export interface FakeCamera extends FakeObject {
  /** Field of view in degrees. */
  fov: number;
  /** Aspect ratio. */
  aspect: number;
  /** Last lookAt target. */
  lookAtTarget?: [number, number, number];
  /** Last view offset call. */
  viewOffset:
    | {
        fullWidth: number;
        fullHeight: number;
        x: number;
        y: number;
        width: number;
        height: number;
      }
    | undefined;
}

/** Observable state of one fake three.js environment. */
export interface FakeThreeState {
  /** Number of `new WebGLRenderer` calls. */
  rendererCreations: number;
  /** Number of render calls. */
  renderCalls: number;
  /** Scene passed to the last render call. */
  lastScene?: FakeObject;
  /** Camera passed to the last render call. */
  lastCamera?: FakeCamera;
  /** All recorded objects, in creation order. */
  objects: FakeObject[];
  /** All geometries, in creation order. */
  geometries: FakeGeometryRecord[];
  /** All materials, in creation order. */
  materials: FakeMaterialRecord[];
  /** All cameras, in creation order. */
  cameras: FakeCamera[];
  /** Every `setViewOffset` call. */
  viewOffsets: NonNullable<FakeCamera['viewOffset']>[];
  /** Every label `fillText` string, in draw order. */
  labelTexts: string[];
  /** Every label canvas created by the kit, in creation order. */
  labelCanvases: FakeLabelCanvas[];
  /** Every font shorthand passed to `document.fonts.load`. */
  loadedFonts: string[];
  /** Every GLB URL passed to GLTFLoader.loadAsync. */
  loadedGlbUrls: string[];
  /** Every GLB scene returned by the fake loader. */
  gltfModels: FakeObject[];
  /** Bounds the fake Box3 returns for a loaded GLB. */
  glbBounds: { min: [number, number, number]; max: [number, number, number] };
}

/** Fake three.js runtime handed to block inline module scripts. */
export interface FakeThreeEnvironment {
  /** Observable state, reset per environment creation. */
  state: FakeThreeState;
  /** THREE namespace object exposed to the block script. */
  three: Record<string, unknown>;
  /** GLTFLoader constructor exposed to the 3d-prop block script. */
  gltfLoaderClass: new () => { loadAsync: (url: string) => Promise<{ scene: FakeObject }> };
}

/** Result of running one block's module script in the fake runtime. */
export interface LoadedBlockRun {
  /** The block's registered timeline. */
  timeline: {
    /** Returns the block duration in seconds. */
    duration: () => number;
    /** Seeks to a time in seconds and renders one frame. */
    seek: (timeSeconds: number) => void;
    /** Returns or sets the current time. */
    totalTime: (timeSeconds?: number) => number;
  };
  /** Observable fake runtime state. */
  state: FakeThreeState;
  /** Composition id as declared in the block page. */
  compositionId: string;
  /** Build-ready promise registered by the stage, when present. */
  ready: Promise<void> | undefined;
  /** Awaits the build-ready promise and one microtask flush. */
  settle: () => Promise<void>;
}

/**
 * Creates the recording fake three.js runtime and GLTFLoader used by the
 * series 3D harness. Every class records its construction; only the API
 * surface the 3D block kit calls is implemented.
 */
export function createFakeThreeEnvironment(): FakeThreeEnvironment {
  const state: FakeThreeState = {
    rendererCreations: 0,
    renderCalls: 0,
    objects: [],
    geometries: [],
    materials: [],
    cameras: [],
    viewOffsets: [],
    labelTexts: [],
    labelCanvases: [],
    loadedFonts: [],
    loadedGlbUrls: [],
    gltfModels: [],
    glbBounds: { min: [0, 0, 0], max: [1, 2, 1] },
  };

  class Vector3 implements FakeVector {
    x: number;
    y: number;
    z: number;
    constructor(x = 0, y = 0, z = 0) {
      this.x = x;
      this.y = y;
      this.z = z;
    }
    set(x: number, y: number, z: number): this {
      this.x = x;
      this.y = y;
      this.z = z;
      return this;
    }
    setScalar(value: number): this {
      this.x = value;
      this.y = value;
      this.z = value;
      return this;
    }
    multiplyScalar(value: number): this {
      this.x *= value;
      this.y *= value;
      this.z *= value;
      return this;
    }
  }

  class FakeBaseObject implements FakeObject {
    kind: string;
    children: FakeObject[] = [];
    position: Vector3 = new Vector3();
    rotation = { x: 0, y: 0, z: 0 };
    scale: Vector3 = new Vector3(1, 1, 1);
    userData: Record<string, unknown> = {};
    material?: FakeMaterialRecord;
    geometry?: FakeGeometryRecord;
    constructor(kind = 'Object3D') {
      this.kind = kind;
      state.objects.push(this);
    }
    add(child: FakeObject): FakeObject {
      this.children.push(child);
      return this;
    }
    traverse(visitor: (object: FakeObject) => void): void {
      visitor(this);
      for (const child of this.children) {
        child.traverse(visitor);
      }
    }
  }

  class Group extends FakeBaseObject {
    override kind = 'Group';
  }

  class Mesh extends FakeBaseObject {
    constructor(geometry: FakeGeometryRecord, material: FakeMaterialRecord) {
      super('Mesh');
      this.geometry = geometry;
      this.material = material;
    }
  }

  class LineSegments extends FakeBaseObject {
    constructor(geometry: FakeGeometryRecord, material: FakeMaterialRecord) {
      super('LineSegments');
      this.geometry = geometry;
      this.material = material;
    }
  }

  class AmbientLight extends FakeBaseObject {
    constructor() {
      super('AmbientLight');
    }
  }

  class DirectionalLight extends FakeBaseObject {
    constructor() {
      super('DirectionalLight');
    }
  }

  class PerspectiveCamera extends FakeBaseObject implements FakeCamera {
    fov: number;
    aspect: number;
    lookAtTarget?: [number, number, number];
    viewOffset: NonNullable<FakeCamera['viewOffset']> | undefined;
    constructor(fov: number, aspect: number) {
      super('PerspectiveCamera');
      this.fov = fov;
      this.aspect = aspect;
      state.cameras.push(this);
    }
    lookAt(x: number, y: number, z: number): void {
      this.lookAtTarget = [x, y, z];
    }
    setViewOffset(
      fullWidth: number,
      fullHeight: number,
      x: number,
      y: number,
      width: number,
      height: number,
    ): void {
      const offset = { fullWidth, fullHeight, x, y, width, height };
      this.viewOffset = offset;
      state.viewOffsets.push(offset);
    }
  }

  class WebGLRenderer {
    outputColorSpace = '';
    constructor() {
      state.rendererCreations += 1;
    }
    setPixelRatio(): void {
      return undefined;
    }
    setSize(): void {
      return undefined;
    }
    setClearColor(): void {
      return undefined;
    }
    render(scene: FakeObject, camera: FakeCamera): void {
      state.renderCalls += 1;
      state.lastScene = scene;
      state.lastCamera = camera;
    }
  }

  class Geometry implements FakeGeometryRecord {
    kind: string;
    args: number[];
    translations: number[][] = [];
    position?: { array: number[]; itemSize: number };
    constructor(kind: string, args: number[]) {
      this.kind = kind;
      this.args = args;
      state.geometries.push(this);
    }
    translate(x: number, y: number, z: number): void {
      this.translations.push([x, y, z]);
    }
  }

  class BoxGeometry extends Geometry {
    constructor(width: number, height: number, depth: number) {
      super('BoxGeometry', [width, height, depth]);
    }
  }
  class CylinderGeometry extends Geometry {
    constructor(radiusTop: number, radiusBottom: number, height: number, sides: number) {
      super('CylinderGeometry', [radiusTop, radiusBottom, height, sides]);
    }
  }
  class PlaneGeometry extends Geometry {
    constructor(width: number, height: number) {
      super('PlaneGeometry', [width, height]);
    }
  }
  class EdgesGeometry extends Geometry {
    constructor() {
      super('EdgesGeometry', []);
    }
  }
  class BufferGeometry extends Geometry {
    constructor() {
      super('BufferGeometry', []);
    }
    setAttribute(name: string, attribute: { array: number[]; itemSize: number }): void {
      if (name === 'position') {
        this.position = attribute;
      }
    }
  }
  class Float32BufferAttribute {
    array: number[];
    itemSize: number;
    constructor(array: number[], itemSize: number) {
      this.array = array;
      this.itemSize = itemSize;
    }
  }

  class Material {
    color?: unknown;
    transparent: boolean;
    opacity: number;
    side?: unknown;
    userData: Record<string, unknown> = {};
    needsUpdate = false;
    map?: unknown;
    constructor(parameters: Record<string, unknown> = {}) {
      this.color = parameters.color;
      this.transparent = parameters.transparent === true;
      this.opacity = typeof parameters.opacity === 'number' ? parameters.opacity : 1;
      this.side = parameters.side;
      this.map = parameters.map;
      state.materials.push(this);
    }
  }
  class MeshStandardMaterial extends Material {}
  class MeshBasicMaterial extends Material {}
  class LineBasicMaterial extends Material {}

  class CanvasTexture {
    image: unknown;
    colorSpace = '';
    needsUpdate = false;
    constructor(canvas: unknown) {
      this.image = canvas;
    }
  }

  class Box3 {
    min: Vector3;
    max: Vector3;
    constructor() {
      this.min = new Vector3();
      this.max = new Vector3();
    }
    setFromObject(): this {
      this.min.set(...state.glbBounds.min);
      this.max.set(...state.glbBounds.max);
      return this;
    }
    getSize(target: Vector3): Vector3 {
      return target.set(this.max.x - this.min.x, this.max.y - this.min.y, this.max.z - this.min.z);
    }
    getCenter(target: Vector3): Vector3 {
      return target.set(
        (this.max.x + this.min.x) / 2,
        (this.max.y + this.min.y) / 2,
        (this.max.z + this.min.z) / 2,
      );
    }
  }

  class Scene extends FakeBaseObject {
    constructor() {
      super('Scene');
    }
  }

  const three: Record<string, unknown> = {
    Vector3,
    Scene,
    Group,
    Mesh,
    LineSegments,
    AmbientLight,
    DirectionalLight,
    PerspectiveCamera,
    WebGLRenderer,
    BoxGeometry,
    CylinderGeometry,
    PlaneGeometry,
    EdgesGeometry,
    BufferGeometry,
    Float32BufferAttribute,
    MeshStandardMaterial,
    MeshBasicMaterial,
    LineBasicMaterial,
    CanvasTexture,
    Box3,
    SRGBColorSpace: 'srgb',
    DoubleSide: 2,
  };

  class FakeGLTFLoader {
    loadAsync(url: string): Promise<{ scene: FakeObject }> {
      state.loadedGlbUrls.push(url);
      const model = new Group();
      model.kind = 'GLBModel';
      state.gltfModels.push(model);
      return Promise.resolve({ scene: model });
    }
  }

  return { state, three, gltfLoaderClass: FakeGLTFLoader };
}

/** Fake 2D canvas context that records drawn label text and font state. */
interface FakeLabelContext {
  fillStyle: string;
  textAlign: string;
  textBaseline: string;
  font: string;
  direction: string;
  clearRect: (x: number, y: number, width: number, height: number) => void;
  measureText: (text: string) => { width: number };
  fillText: (text: string) => void;
}

/**
 * Builds a minimal fake document for one block page: any element id returns
 * a canvas-like object, and createElement('canvas') returns a recording
 * label canvas so label text, dimensions, font and direction are observable
 * in the fake state.
 */
function createFakeDocument(state: FakeThreeState): Record<string, unknown> {
  const markerCanvas = {
    getContext: (): Record<string, unknown> => ({}),
  };
  const createLabelCanvas = (): Record<string, unknown> => {
    const record: FakeLabelCanvas = {
      width: 0,
      height: 0,
      font: '',
      direction: '',
      clearedWidth: 0,
      clearedHeight: 0,
      drawnTexts: [],
    };
    const context: FakeLabelContext = {
      fillStyle: '',
      textAlign: '',
      textBaseline: '',
      get font() {
        return record.font;
      },
      set font(value: string) {
        record.font = value;
      },
      get direction() {
        return record.direction;
      },
      set direction(value: string) {
        record.direction = value;
      },
      clearRect: (_x: number, _y: number, width: number, height: number) => {
        record.clearedWidth = width;
        record.clearedHeight = height;
      },
      measureText: (text: string) => ({ width: text.length * 60 }),
      fillText: (text: string) => {
        record.drawnTexts.push(text);
        state.labelTexts.push(text);
      },
    };
    state.labelCanvases.push(record);
    return {
      get width() {
        return record.width;
      },
      set width(value: number) {
        record.width = value;
      },
      get height() {
        return record.height;
      },
      set height(value: number) {
        record.height = value;
      },
      getContext: () => context,
    };
  };
  return {
    getElementById: (): typeof markerCanvas => markerCanvas,
    createElement: (tagName: string): Record<string, unknown> =>
      tagName === 'canvas' ? createLabelCanvas() : {},
    fonts: {
      load: (font: string) => {
        state.loadedFonts.push(font);
        return Promise.resolve([]);
      },
    },
  };
}

/**
 * Discovers the built-in series 3D blocks and pins the exact set.
 *
 * @returns The eight discovered 3D blocks, sorted by name.
 */
export function discoverSeries3dBlocks(): LoadedBlock[] {
  const discovered = discoverBlocks({ builtinBlocksDir: join(REPO_ROOT, 'blocks') }, {});
  expect(discovered.findings).toEqual([]);
  const blocks = discovered.blocks.filter((block) => block.name.startsWith('series/3d-'));
  expect(blocks.map((block) => block.name)).toEqual(EXPECTED_SERIES_3D_BLOCK_NAMES);
  return blocks;
}

/**
 * Runs one series 3D block page in a vm sandbox using the recording fake
 * three.js runtime: its shared kit, then its inline module script with
 * import lines stripped (the fake runtime provides THREE and GLTFLoader).
 *
 * @param block - Discovered 3D block.
 * @param cueVars - Cue values layered over the manifest defaults.
 * @param environment - Fake runtime; a fresh one is created when omitted.
 * @returns The timeline, fake state, and build-ready promise.
 * @throws When the block carries no manifest, module script or timeline.
 */
export function loadSeries3dBlockAt(
  block: LoadedBlock,
  cueVars: Readonly<Record<string, unknown>>,
  environment: FakeThreeEnvironment = createFakeThreeEnvironment(),
): LoadedBlockRun {
  if (block.manifest === undefined) {
    throw new Error(`expected manifest for ${block.name}`);
  }
  const defaults: Record<string, unknown> = {};
  for (const variable of block.manifest.variables) {
    if (Object.hasOwn(variable, 'default')) {
      defaults[variable.id] = variable.default;
    }
  }
  const merged = { ...defaults, ...cueVars };
  const sandbox: Record<string, unknown> = {};
  sandbox.window = sandbox;
  sandbox.document = createFakeDocument(environment.state);
  sandbox.__hyperframes = {
    getVariables: (): Record<string, unknown> => ({ ...merged }),
  };
  sandbox.THREE = environment.three;
  sandbox.GLTFLoader = environment.gltfLoaderClass;
  const context = vm.createContext(sandbox);
  const libraryPath = join(block.directory, 'props3d.js');
  vm.runInContext(readFileSync(libraryPath, 'utf8'), context, { filename: libraryPath });
  const compositionText = readFileSync(join(block.directory, 'index.html'), 'utf8');
  const moduleMatch = /<script type="module">([\s\S]*?)<\/script>/.exec(compositionText);
  if (moduleMatch?.[1] === undefined) {
    throw new Error(`expected a module script in ${block.name}/index.html`);
  }
  const script = moduleMatch[1].replace(/^\s*import\s.*?;\s*$/gm, '');
  if (/^\s*import\b/m.test(script)) {
    throw new Error(`unhandled import line in ${block.name}/index.html`);
  }
  vm.runInContext(script, context, { filename: `${block.name}/index.html` });
  const compositionId = /data-composition-id="([^"]+)"/.exec(compositionText)?.[1] ?? '';
  const timelines = sandbox.__timelines as
    | Record<
        string,
        {
          duration: () => number;
          seek: (timeSeconds: number) => void;
          totalTime: (timeSeconds?: number) => number;
        }
      >
    | undefined;
  const timeline = timelines?.[compositionId];
  if (timeline === undefined) {
    throw new Error(`expected timeline ${compositionId} for ${block.name}`);
  }
  const hf = sandbox.__hf as { buildReady?: Record<string, Promise<void>> } | undefined;
  const ready = hf?.buildReady?.[compositionId];
  return {
    timeline,
    state: environment.state,
    compositionId,
    ready,
    settle: async (): Promise<void> => {
      if (ready !== undefined) {
        await ready;
      }
      await Promise.resolve();
    },
  };
}

/**
 * Writes a small valid cube GLB fixture for the workspace-relative GLB
 * asset test and golden render. The geometry is a 1 by 1 by 1 metre cube
 * with normals and a blue PBR material, matching a Sculta prop's GLB shape.
 *
 * @param filePath - Where to write the `.glb` fixture (parents created).
 */
export function writeFixtureGlb(filePath: string): void {
  const faces: { normal: [number, number, number]; vertices: [number, number, number][] }[] = [
    {
      normal: [0, 0, 1],
      vertices: [
        [-0.5, -0.5, 0.5],
        [0.5, -0.5, 0.5],
        [0.5, 0.5, 0.5],
        [-0.5, 0.5, 0.5],
      ],
    },
    {
      normal: [0, 0, -1],
      vertices: [
        [0.5, -0.5, -0.5],
        [-0.5, -0.5, -0.5],
        [-0.5, 0.5, -0.5],
        [0.5, 0.5, -0.5],
      ],
    },
    {
      normal: [1, 0, 0],
      vertices: [
        [0.5, -0.5, 0.5],
        [0.5, -0.5, -0.5],
        [0.5, 0.5, -0.5],
        [0.5, 0.5, 0.5],
      ],
    },
    {
      normal: [-1, 0, 0],
      vertices: [
        [-0.5, -0.5, -0.5],
        [-0.5, -0.5, 0.5],
        [-0.5, 0.5, 0.5],
        [-0.5, 0.5, -0.5],
      ],
    },
    {
      normal: [0, 1, 0],
      vertices: [
        [-0.5, 0.5, 0.5],
        [0.5, 0.5, 0.5],
        [0.5, 0.5, -0.5],
        [-0.5, 0.5, -0.5],
      ],
    },
    {
      normal: [0, -1, 0],
      vertices: [
        [-0.5, -0.5, -0.5],
        [0.5, -0.5, -0.5],
        [0.5, -0.5, 0.5],
        [-0.5, -0.5, 0.5],
      ],
    },
  ];
  const positions: number[] = [];
  const normals: number[] = [];
  const indices: number[] = [];
  for (const [faceIndex, face] of faces.entries()) {
    const base = faceIndex * 4;
    for (const vertex of face.vertices) {
      positions.push(...vertex);
      normals.push(...face.normal);
    }
    indices.push(base, base + 1, base + 2, base, base + 2, base + 3);
  }
  const positionBytes = Buffer.from(new Float32Array(positions).buffer);
  const normalBytes = Buffer.from(new Float32Array(normals).buffer);
  const indexBytes = Buffer.from(new Uint16Array(indices).buffer);
  const binary = Buffer.concat([positionBytes, normalBytes, indexBytes]);
  const json = {
    asset: { version: '2.0', generator: 'cutwright-series-3d-test-fixture' },
    scene: 0,
    scenes: [{ nodes: [0] }],
    nodes: [{ mesh: 0 }],
    meshes: [{ primitives: [{ attributes: { POSITION: 0, NORMAL: 1 }, indices: 2, material: 0 }] }],
    materials: [
      {
        pbrMetallicRoughness: {
          baseColorFactor: [0.3, 0.61, 1, 1],
          metallicFactor: 0.15,
          roughnessFactor: 0.5,
        },
      },
    ],
    buffers: [{ byteLength: binary.length }],
    bufferViews: [
      { buffer: 0, byteOffset: 0, byteLength: positionBytes.length, target: 34962 },
      {
        buffer: 0,
        byteOffset: positionBytes.length,
        byteLength: normalBytes.length,
        target: 34962,
      },
      {
        buffer: 0,
        byteOffset: positionBytes.length + normalBytes.length,
        byteLength: indexBytes.length,
        target: 34963,
      },
    ],
    accessors: [
      {
        bufferView: 0,
        componentType: 5126,
        count: 24,
        type: 'VEC3',
        min: [-0.5, -0.5, -0.5],
        max: [0.5, 0.5, 0.5],
      },
      { bufferView: 1, componentType: 5126, count: 24, type: 'VEC3' },
      { bufferView: 2, componentType: 5123, count: 36, type: 'SCALAR' },
    ],
  };
  let jsonBytes = Buffer.from(JSON.stringify(json), 'utf8');
  const jsonPadding = (4 - (jsonBytes.length % 4)) % 4;
  if (jsonPadding > 0) {
    jsonBytes = Buffer.concat([jsonBytes, Buffer.alloc(jsonPadding, 0x20)]);
  }
  const binaryPadding = (4 - (binary.length % 4)) % 4;
  const binaryPadded = Buffer.concat([binary, Buffer.alloc(binaryPadding, 0)]);
  const header = Buffer.alloc(12);
  header.writeUInt32LE(0x46546c67, 0);
  header.writeUInt32LE(2, 4);
  header.writeUInt32LE(12 + 8 + jsonBytes.length + 8 + binaryPadded.length, 8);
  const jsonHeader = Buffer.alloc(8);
  jsonHeader.writeUInt32LE(jsonBytes.length, 0);
  jsonHeader.writeUInt32LE(0x4e4f534a, 4);
  const binaryHeader = Buffer.alloc(8);
  binaryHeader.writeUInt32LE(binaryPadded.length, 0);
  binaryHeader.writeUInt32LE(0x004e4942, 4);
  const glb = Buffer.concat([header, jsonHeader, jsonBytes, binaryHeader, binaryPadded]);
  mkdirSync(dirname(filePath), { recursive: true });
  writeFileSync(filePath, glb);
}
