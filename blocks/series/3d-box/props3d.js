// Series 3D props library (task P5.08): deterministic three.js port of the
// Studio Production Ready stage pseudo-3D prop kit (`stage/props3d.js`).
// The kit draws boxes, bars, cylinders, cards, RAM sticks and floor grids
// as real three.js meshes plus GLB props loaded from the workspace. Every
// pixel is a pure function of the frame handed to `seek`: no wall clock,
// no unseeded randomness, no network during render (constitution C3).
// Random placement uses a seeded 32-bit PRNG (`mulberry32`). The renderer
// is created once per block page; `seek` only updates transforms, opacity
// and uniforms, then renders. The file is copied byte-identical beside
// each `blocks/series/3d-*` composition because HyperFrames refuses
// parent-folder assets and the composition generator copies one block
// folder at a time; the series-3d suite pins every copy.
(function (global) {
  'use strict';

  const FPS = 30;
  const WIDTH = 1080;
  const HEIGHT = 1920;
  const TAU = Math.PI * 2;

  // Camera from the Studio kit: yaw about y, pitch about x, then a 1600 px
  // focal projection at distance 1600, so one world unit is one scene pixel
  // at depth zero (props3d.js view defaults).
  const VIEW = {
    yaw: -0.55,
    pitch: 0.42,
    distance: 1600,
    focal: 1600,
  };

  // Series palette, exact hex values from blocks/series/_lib/engine.js.
  const C = {
    band: '#0E0E11',
    panel: '#1B1B22',
    panel2: '#23232C',
    line: '#2C2C36',
    line2: '#3A3A46',
    text: '#F2F2F4',
    dim: '#8C8C98',
    faint: '#55555F',
    red: '#FF4D4D',
    green: '#2BD67B',
    blue: '#4C9BFF',
    ember: '#FF5A1F',
    emberHi: '#FF8A4C',
    amber: '#FFB020',
  };

  const TONE_COLORS = {
    bad: C.red,
    ok: C.green,
    blue: C.blue,
    brand: C.ember,
    dim: C.dim,
  };

  // Label textures: size each canvas from its plane's world aspect so the
  // text is never stretched; the longest edge stays 512 px like the old
  // 512x256 canvas. The Persian face is Vazirmatn 800, the same OFL font
  // the series counter and paper-sheet blocks load for Persian text.
  const LABEL_TEXTURE_LONG_EDGE = 512;
  const LABEL_MAX_FONT_PX = 96;
  const LABEL_MIN_FONT_PX = 4;
  const LABEL_FONT_STEP_PX = 4;
  const LABEL_FONT_PADDING_PX = 24;
  const LABEL_LATIN_FONT = '"Geist Mono"';
  const LABEL_PERSIAN_FONT = '"Vazirmatn"';
  const ARABIC_SCRIPT_PATTERN =
    /[\u0600-\u06FF\u0750-\u077F\u08A0-\u08FF\uFB50-\uFDFF\uFE70-\uFEFF]/;

  // Registered graphics finding codes (the plain-JS library carries the
  // finding shape itself, like blocks/series/_lib/engine.js and the
  // graphics runtime bundle): invalid argument, failed lookup.
  const INVALID_ARGUMENT_CODE = 'CR-E6103';
  const LOOKUP_FAILED_CODE = 'CR-E6104';

  /** Narrows a cue value to a finite number inside a range. */
  function finiteNumber(rawValue, fallbackValue, minValue, maxValue) {
    const value =
      typeof rawValue === 'number' && Number.isFinite(rawValue) ? rawValue : fallbackValue;
    return Math.min(maxValue, Math.max(minValue, value));
  }

  /** Narrows a cue value to a string, else the declared default. */
  function stringValue(rawValue, fallbackValue) {
    return typeof rawValue === 'string' ? rawValue : fallbackValue;
  }

  /** Resolves a tone name to its series palette colour. */
  function toneColor(rawValue, fallbackTone) {
    const name =
      typeof rawValue === 'string' && Object.prototype.hasOwnProperty.call(TONE_COLORS, rawValue)
        ? rawValue
        : fallbackTone;
    return TONE_COLORS[name] || C.ember;
  }

  /** Appear entrance from the series engine: opacity 0 to 1, scale 0.9 to 1. */
  function appear(frame, start, duration) {
    const startFrame = start === undefined ? 0 : start;
    const durationFrames = duration === undefined ? 7 : duration;
    if (frame < startFrame) return { a: 0, s: 0.9 };
    const t = Math.min(1, Math.max(0, (frame - startFrame) / durationFrames));
    const eased = 1 - Math.pow(1 - t, 3);
    return { a: eased, s: 0.9 + 0.1 * eased };
  }

  /**
   * Deterministic 32-bit seeded PRNG (mulberry32). The same seed always
   * produces the same sequence, so scattered props render byte-identical
   * on every worker and every run.
   */
  function mulberry32(seed) {
    let state = Math.floor(Number(seed)) >>> 0 || 0x9e3779b9;
    return function nextRandom() {
      state = (state + 0x6d2b79f5) >>> 0;
      let mixed = Math.imul(state ^ (state >>> 15), 1 | state);
      mixed = (mixed + Math.imul(mixed ^ (mixed >>> 7), 61 | mixed)) ^ mixed;
      return ((mixed ^ (mixed >>> 14)) >>> 0) / 4294967296;
    };
  }

  /**
   * Resolves a workspace-relative GLB path for HyperFrames: strips leading
   * slashes and dot segments, refuses URL schemes and parent escapes, and
   * returns a root-relative URL (the workspace root is the stage root).
   * Returns null when the value is empty or unsafe.
   */
  function workspaceAssetUrl(rawPath) {
    if (typeof rawPath !== 'string') return null;
    const trimmed = rawPath.trim();
    if (trimmed === '') return null;
    if (/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(trimmed)) return null;
    const segments = trimmed.split(/[\\/]+/);
    if (segments.some((segment) => segment === '..')) return null;
    const cleaned = segments.filter((segment) => segment !== '' && segment !== '.').join('/');
    return cleaned === '' ? null : '/' + cleaned;
  }

  /** Reports whether label text contains Arabic or Persian script. */
  function hasRightToLeftScript(text) {
    return ARABIC_SCRIPT_PATTERN.test(text);
  }

  /**
   * Bidi-isolates Latin runs inside an RTL label with FSI/PDI marks (the
   * same boundaries starter and caption text use) so a mixed label keeps
   * one LTR run. Existing isolates are stripped first, so repeated draws
   * never nest them; pure LTR labels pass through unchanged.
   */
  function isolateLabelText(rawText) {
    const text = typeof rawText === 'string' ? rawText : '';
    if (!hasRightToLeftScript(text)) return text;
    return text
      .replace(/[\u2066-\u2069]/g, '')
      .replace(/[A-Za-z][A-Za-z0-9._%+/-]*/g, '\u2068$&\u2069');
  }

  /**
   * Builds the coded runtime failure this plain-JavaScript kit throws: an
   * Error carrying `code` and the finding-shaped record a host can render
   * (the same shape as blocks/series/_lib/engine.js and the runtime bundle).
   */
  function runtimeError(code, message, hint) {
    const error = new Error(message);
    error.name = 'CutwrightRuntimeError';
    error.code = code;
    error.finding = {
      code,
      severity: 'error',
      message,
      hint,
      docs: `docs/findings/${code}.md`,
    };
    return error;
  }

  /** Degrees to radians for variable angles. */
  function degToRad(degrees) {
    return (degrees * Math.PI) / 180;
  }

  /** Camera direction for VIEW: from the scene origin toward the camera. */
  function cameraDirection() {
    const cp = Math.cos(VIEW.pitch);
    const sp = Math.sin(VIEW.pitch);
    const sy = Math.sin(VIEW.yaw);
    const cy = Math.cos(VIEW.yaw);
    const vector = [-cp * sy, sp, cp * cy];
    const length =
      Math.sqrt(vector[0] * vector[0] + vector[1] * vector[1] + vector[2] * vector[2]) || 1;
    return [vector[0] / length, vector[1] / length, vector[2] / length];
  }

  function createKit(THREE) {
    const cameraDir = cameraDirection();

    /** Faces a material so the appear fade can vary its opacity. */
    function makeMaterial(parameters) {
      return new THREE.MeshStandardMaterial({
        roughness: 0.55,
        metalness: 0.12,
        transparent: true,
        ...parameters,
      });
    }

    /**
     * Draws a text label onto a transparent canvas texture plane sized to
     * the plane's world aspect, so glyph width and height scale equally.
     * Latin text uses Geist Mono and Arabic/Persian text uses the pinned
     * Vazirmatn fallback with RTL direction and bidi-isolated Latin runs.
     * The returned `ready` promise keeps HyperFrames from capturing an
     * unloaded font; the fallback draw already exists if fonts are absent.
     */
    function createLabelPlane(text, worldWidth, worldHeight, color) {
      const displayText = isolateLabelText(text);
      const rtl = hasRightToLeftScript(displayText);
      const textureScale = LABEL_TEXTURE_LONG_EDGE / Math.max(1, Math.max(worldWidth, worldHeight));
      const canvasWidth = Math.max(1, Math.round(worldWidth * textureScale));
      const canvasHeight = Math.max(1, Math.round(worldHeight * textureScale));
      const canvas = global.document.createElement('canvas');
      canvas.width = canvasWidth;
      canvas.height = canvasHeight;
      const context = canvas.getContext('2d');
      const texture = new THREE.CanvasTexture(canvas);
      texture.colorSpace = THREE.SRGBColorSpace;
      const material = new THREE.MeshBasicMaterial({
        map: texture,
        transparent: true,
        depthWrite: false,
        side: THREE.DoubleSide,
      });
      const mesh = new THREE.Mesh(new THREE.PlaneGeometry(worldWidth, worldHeight), material);
      // Persian faces Vazirmatn first and mixed labels fall back to Geist
      // Mono for their isolated Latin runs; pure Latin labels do the reverse.
      const fontWeight = rtl ? 800 : 700;
      const fontFamily = rtl
        ? LABEL_PERSIAN_FONT + ', ' + LABEL_LATIN_FONT
        : LABEL_LATIN_FONT + ', ' + LABEL_PERSIAN_FONT;
      const maxTextWidth = Math.max(1, canvasWidth - LABEL_FONT_PADDING_PX * 2);
      function setLabelFont(fontSize) {
        context.font = fontWeight + ' ' + fontSize + 'px ' + fontFamily;
      }
      function paintLabel() {
        context.clearRect(0, 0, canvasWidth, canvasHeight);
        context.fillStyle = color || C.text;
        context.textAlign = 'center';
        context.textBaseline = 'middle';
        // Explicit direction keeps an RTL host page from flipping an
        // English label and gives Persian labels their RTL paragraph base.
        context.direction = rtl ? 'rtl' : 'ltr';
        let fontSize = Math.max(
          LABEL_MIN_FONT_PX,
          Math.min(LABEL_MAX_FONT_PX, Math.floor(canvasHeight * 0.75)),
        );
        setLabelFont(fontSize);
        while (
          context.measureText(displayText).width > maxTextWidth &&
          fontSize > LABEL_MIN_FONT_PX
        ) {
          fontSize = Math.max(LABEL_MIN_FONT_PX, fontSize - LABEL_FONT_STEP_PX);
          setLabelFont(fontSize);
        }
        context.fillText(displayText, canvasWidth / 2, canvasHeight / 2);
        texture.needsUpdate = true;
      }
      paintLabel();
      let ready = Promise.resolve();
      if (
        global.document &&
        global.document.fonts &&
        typeof global.document.fonts.load === 'function'
      ) {
        const fontLoads = [global.document.fonts.load('700 64px ' + LABEL_LATIN_FONT, displayText)];
        if (rtl) {
          fontLoads.push(global.document.fonts.load('800 64px ' + LABEL_PERSIAN_FONT, displayText));
        }
        ready = Promise.all(fontLoads)
          .then(function redrawLabel() {
            paintLabel();
          })
          .catch(function keepFallbackFont() {
            return undefined;
          });
      }
      return { mesh, material, ready };
    }

    function addLabel(group, options) {
      if (!options.label) return [];
      const top = options.labelFace === 'top';
      const labelWidth = top
        ? Math.min(options.width * 0.78, options.depth * 1.4)
        : Math.min(options.width * 0.82, options.height * 1.6);
      const labelHeight = top
        ? Math.min(options.depth * 0.55, options.width * 0.9)
        : Math.min(options.height * 0.45, options.width * 0.9);
      const label = createLabelPlane(
        options.label,
        Math.max(10, labelWidth),
        Math.max(10, labelHeight),
        options.labelColor,
      );
      if (top) {
        label.mesh.position.set(0, options.height + 0.8, 0);
        label.mesh.rotation.x = -Math.PI / 2;
      } else if (options.centered) {
        label.mesh.position.set(0, 0, options.depth / 2 + 0.9);
      } else {
        label.mesh.position.set(0, options.height / 2, options.depth / 2 + 0.9);
      }
      group.add(label.mesh);
      return [label.ready];
    }

    /** A box anchored at its bottom centre, with the old kit's optional face label. */
    function createBoxGroup(options) {
      const group = new THREE.Group();
      const geometry = new THREE.BoxGeometry(options.width, options.height, options.depth);
      geometry.translate(0, options.height / 2, 0);
      const material = makeMaterial({ color: options.color });
      group.add(new THREE.Mesh(geometry, material));
      const readyParts = addLabel(group, options);
      return { group, ready: Promise.all(readyParts).then(() => undefined) };
    }

    function createCylinderGroup(options) {
      const group = new THREE.Group();
      const geometry = new THREE.CylinderGeometry(
        options.radius,
        options.radius,
        options.height,
        options.sides,
      );
      geometry.translate(0, options.height / 2, 0);
      const material = makeMaterial({ color: options.color });
      group.add(new THREE.Mesh(geometry, material));
      return { group, ready: Promise.resolve() };
    }

    function createCardGroup(options) {
      const group = new THREE.Group();
      const geometry = new THREE.PlaneGeometry(options.width, options.height);
      const material = new THREE.MeshStandardMaterial({
        color: C.panel,
        roughness: 0.7,
        metalness: 0.05,
        side: THREE.DoubleSide,
        transparent: true,
      });
      group.add(new THREE.Mesh(geometry, material));
      const edgeGeometry = new THREE.EdgesGeometry(geometry);
      const edgeMaterial = new THREE.LineBasicMaterial({
        color: options.color,
        transparent: true,
      });
      group.add(new THREE.LineSegments(edgeGeometry, edgeMaterial));
      const readyParts = addLabel(group, {
        label: options.label,
        labelFace: 'front',
        centered: true,
        width: options.width,
        height: options.height,
        depth: 1,
        labelColor: C.text,
      });
      return { group, ready: Promise.all(readyParts).then(() => undefined) };
    }

    /**
     * RAM stick from props3d.js: dark green board, eight black chips, forty
     * gold pins, and a glow bar filled to `fill` of its track.
     */
    function createRamGroup(options) {
      const group = new THREE.Group();
      const length = options.length;
      const height = options.height;
      const boardGeometry = new THREE.BoxGeometry(length, height, 10);
      boardGeometry.translate(0, height / 2, 0);
      group.add(
        new THREE.Mesh(
          boardGeometry,
          makeMaterial({ color: '#1F3B2A', roughness: 0.65, metalness: 0.1 }),
        ),
      );

      const chipWidth = (length / 8) * 0.72;
      const chipHeight = height * 0.64;
      const chipGeometry = new THREE.BoxGeometry(chipWidth, chipHeight, 8);
      const chipMaterial = makeMaterial({ color: '#0B0B0E', roughness: 0.5, metalness: 0.2 });
      for (let i = 0; i < 8; i += 1) {
        const chip = new THREE.Mesh(chipGeometry, chipMaterial);
        chip.position.set(
          -length / 2 + (i + 0.5) * (length / 8),
          height * 0.28 + chipHeight / 2,
          9,
        );
        group.add(chip);
      }

      const pinGeometry = new THREE.BoxGeometry((length / 40) * 0.6, height * 0.1, 2);
      const pinMaterial = makeMaterial({ color: '#C9A227', roughness: 0.4, metalness: 0.55 });
      for (let i = 0; i < 40; i += 1) {
        const pin = new THREE.Mesh(pinGeometry, pinMaterial);
        pin.position.set(-length / 2 + (i + 0.5) * (length / 40), height * 0.05, 6);
        group.add(pin);
      }

      const trackWidth = 0.96 * length;
      const trackHeight = 0.07 * height;
      const trackY = height * 0.185;
      const trackMaterial = new THREE.MeshBasicMaterial({
        color: C.line2,
        transparent: true,
      });
      const track = new THREE.Mesh(new THREE.PlaneGeometry(trackWidth, trackHeight), trackMaterial);
      track.position.set(0, trackY, 5.2);
      group.add(track);
      if (options.fill > 0) {
        const fillWidth = trackWidth * options.fill;
        const fillMaterial = new THREE.MeshBasicMaterial({
          color: options.color,
          transparent: true,
        });
        const fill = new THREE.Mesh(
          new THREE.PlaneGeometry(Math.max(0.5, fillWidth), trackHeight),
          fillMaterial,
        );
        fill.position.set(-trackWidth / 2 + fillWidth / 2, trackY, 5.4);
        group.add(fill);
      }
      return { group, ready: Promise.resolve() };
    }

    function createGridGroup(options) {
      const group = new THREE.Group();
      const half = options.size / 2;
      // Allow zero lines either side of the centre when step > half, so
      // every line stays inside the declared grid square (Studio grid).
      const lineCount = Math.floor(half / options.step);
      const positions = [];
      for (let k = -lineCount; k <= lineCount; k += 1) {
        const offset = k === 0 ? 0 : k * options.step;
        positions.push(-half, 0, offset, half, 0, offset);
        positions.push(offset, 0, -half, offset, 0, half);
      }
      const geometry = new THREE.BufferGeometry();
      geometry.setAttribute('position', new THREE.Float32BufferAttribute(positions, 3));
      const material = new THREE.LineBasicMaterial({
        color: options.color,
        transparent: true,
        opacity: options.alpha,
      });
      material.userData = { baseOpacity: options.alpha };
      group.add(new THREE.LineSegments(geometry, material));
      return { group, ready: Promise.resolve() };
    }

    /** Builds one primitive prop at the origin for a block or scatter item. */
    function createPrimitive(kind, options) {
      if (kind === 'bar') {
        return createBoxGroup({
          width: options.width,
          height: Math.max(1, options.height * options.grow),
          depth: options.depth,
          color: options.color,
          label: options.label,
          labelFace: options.labelFace,
          labelColor: options.labelColor,
        });
      }
      if (kind === 'cylinder') {
        return createCylinderGroup(options);
      }
      if (kind === 'card') {
        return createCardGroup(options);
      }
      if (kind === 'ram') {
        return createRamGroup(options);
      }
      return createBoxGroup(options);
    }

    function buildBox(options) {
      const built = createBoxGroup(options);
      built.anchor = { x: options.x, y: options.y };
      built.group.rotation.y = degToRad(options.rotYDeg);
      return built;
    }

    function buildBar(options) {
      const grown = {
        width: options.width,
        height: Math.max(1, options.height * options.grow),
        depth: options.depth,
        color: options.color,
        label: options.label,
        labelFace: options.labelFace,
        labelColor: options.labelColor,
      };
      const built = createBoxGroup(grown);
      built.anchor = { x: options.x, y: options.y };
      built.group.rotation.y = degToRad(options.rotYDeg);
      return built;
    }

    function buildCylinder(options) {
      const built = createCylinderGroup(options);
      built.anchor = { x: options.x, y: options.y };
      return built;
    }

    function buildCard(options) {
      const built = createCardGroup(options);
      built.anchor = { x: options.x, y: options.y };
      built.group.rotation.x = degToRad(options.rotXDeg);
      built.group.rotation.y = degToRad(options.rotYDeg);
      return built;
    }

    function buildRam(options) {
      const built = createRamGroup(options);
      built.anchor = { x: options.x, y: options.y };
      built.group.rotation.y = degToRad(options.rotYDeg);
      return built;
    }

    function buildGrid(options) {
      const built = createGridGroup(options);
      built.anchor = { x: options.x, y: options.y };
      return built;
    }

    /**
     * Seeded scatter of `count` primitive props: seeded PRNG picks each
     * item's disc position, elevation, scale, initial rotation and spin.
     * Seek advances rotation from the frame alone; the same seed reproduces
     * the identical cluster.
     */
    function buildScatter(options) {
      const group = new THREE.Group();
      const random = mulberry32(options.seed);
      const items = [];
      const baseSizes = {
        box: { width: 170, height: 140, depth: 170 },
        bar: { width: 78, height: 230, depth: 78 },
        cylinder: { radius: 68, height: 190, sides: 24 },
        card: { width: 150, height: 190 },
        ram: { length: 230, height: 78, fill: 1 },
      };
      for (let index = 0; index < options.count; index += 1) {
        const angle = random() * TAU;
        const radius = Math.sqrt(random()) * options.spread;
        const elevation = random() * 130;
        const scale = 0.42 + random() * 0.52;
        const initialRotation = random() * TAU;
        const spinPerFrame = (random() - 0.5) * 0.02;
        const sizes = baseSizes[options.kind] || baseSizes.box;
        const built = createPrimitive(options.kind, {
          ...sizes,
          color: options.color,
          grow: 1,
          label: '',
          labelFace: 'front',
          labelColor: C.text,
        });
        built.group.position.set(Math.cos(angle) * radius, elevation, Math.sin(angle) * radius);
        built.group.scale.setScalar(scale);
        built.group.rotation.y = initialRotation;
        group.add(built.group);
        items.push({ group: built.group, initialRotation, spinPerFrame, ready: built.ready });
      }
      const ready = Promise.all(items.map((item) => item.ready)).then(() => undefined);
      function update(frame) {
        for (const item of items) {
          item.group.rotation.y = item.initialRotation + frame * item.spinPerFrame;
        }
      }
      return { group, ready, update, anchor: { x: options.x, y: options.y } };
    }

    /**
     * Mounts a workspace GLB with three's GLTFLoader, scaled to heightPx and
     * anchored at its bottom centre. `workspaceAssetUrl` turns the cue's
     * workspace-relative path into a root-relative URL; empty values render
     * nothing, unsafe or non-.glb paths reject with a coded CR-E6103 finding,
     * and loader failures reject with a coded CR-E6104 finding. `spinDeg`
     * spreads over the block duration so seek drives the turntable.
     */
    function buildGlbProp(options) {
      const group = new THREE.Group();
      const anchor = { x: options.x, y: options.y };
      const raw = options.src;
      if (raw.trim() === '') {
        return {
          group,
          ready: Promise.resolve(),
          anchor,
          update: function updateStaticGlb() {
            group.rotation.y = degToRad(options.rotYDeg);
          },
        };
      }
      const pathHint =
        'Set glb to a workspace-relative path ending in .glb that stays inside the workspace, for example 3d/props/cube.glb.';
      const url = workspaceAssetUrl(raw);
      let invalidPathError = null;
      if (url === null) {
        invalidPathError = runtimeError(
          INVALID_ARGUMENT_CODE,
          `3d-prop: cue glb '${raw}' must be a workspace-relative path without a URL scheme or parent '..' segments.`,
          pathHint,
        );
      } else if (!/\.glb$/i.test(url)) {
        invalidPathError = runtimeError(
          INVALID_ARGUMENT_CODE,
          `3d-prop: cue glb '${raw}' must point to a .glb file.`,
          pathHint,
        );
      }
      if (invalidPathError !== null) {
        return {
          group,
          ready: Promise.reject(invalidPathError),
          anchor,
          update: function updateRejectedGlb() {
            group.rotation.y = degToRad(options.rotYDeg);
          },
        };
      }
      const ready = options.loader
        .loadAsync(url)
        .then(function placeModel(gltf) {
          const model = gltf.scene || (gltf.scenes && gltf.scenes[0]) || new THREE.Group();
          const bounds = new THREE.Box3().setFromObject(model);
          const size = bounds.getSize(new THREE.Vector3());
          const center = bounds.getCenter(new THREE.Vector3());
          const sourceHeight = size.y > 1e-6 ? size.y : Math.max(size.x, size.z, 1e-6);
          const uniformScale = options.heightPx / Math.max(sourceHeight, 1e-6);
          model.scale.multiplyScalar(uniformScale);
          model.position.set(
            -center.x * uniformScale,
            -bounds.min.y * uniformScale,
            -center.z * uniformScale,
          );
          group.add(model);
        })
        .catch(function wrapGlbFailure(cause) {
          const detail =
            cause && typeof cause.message === 'string' && cause.message !== ''
              ? cause.message
              : 'unknown loader error';
          throw runtimeError(
            LOOKUP_FAILED_CODE,
            `3d-prop: failed to load GLB '${raw}': ${detail}`,
            `Check that '${raw}' exists in the workspace and is a valid binary glTF (.glb) file.`,
          );
        });
      return {
        group,
        ready,
        anchor,
        update: function updateGlb(frame, timeSeconds) {
          const progress =
            options.durationSeconds > 0
              ? Math.min(1, Math.max(0, timeSeconds / options.durationSeconds))
              : 0;
          group.rotation.y = degToRad(options.rotYDeg + options.spinDeg * progress);
        },
      };
    }

    /** Sets opacity on every material under a group so the entrance fades in. */
    function setGroupOpacity(object, alpha) {
      if (typeof object.traverse !== 'function') return;
      object.traverse(function applyOpacity(child) {
        const material = child.material;
        if (!material) return;
        const materials = Array.isArray(material) ? material : [material];
        for (const entry of materials) {
          if (entry.transparent !== true) {
            entry.transparent = true;
            entry.needsUpdate = true;
          }
          const baseOpacity =
            entry.userData && typeof entry.userData.baseOpacity === 'number'
              ? entry.userData.baseOpacity
              : 1;
          entry.opacity = baseOpacity * alpha;
        }
      });
    }

    /**
     * Creates the one WebGLRenderer, scene, camera and lights for a block,
     * registers the seek-driven timeline on window.__timelines, and mounts
     * the built prop. The renderer is never recreated on seek.
     */
    function createStage(options) {
      const renderer = new THREE.WebGLRenderer({
        canvas: options.canvas,
        antialias: true,
        alpha: true,
        preserveDrawingBuffer: true,
      });
      renderer.setPixelRatio(1);
      renderer.setSize(WIDTH, HEIGHT, false);
      renderer.setClearColor(0x000000, 0);
      renderer.outputColorSpace = THREE.SRGBColorSpace;

      const scene = new THREE.Scene();
      const verticalFov = (2 * Math.atan(HEIGHT / (2 * VIEW.focal)) * 180) / Math.PI;
      const camera = new THREE.PerspectiveCamera(verticalFov, WIDTH / HEIGHT, 1, 20000);
      camera.position.set(
        cameraDir[0] * VIEW.distance,
        cameraDir[1] * VIEW.distance,
        cameraDir[2] * VIEW.distance,
      );
      camera.lookAt(0, 0, 0);

      scene.add(new THREE.AmbientLight(0xffffff, 0.72));
      const keyLight = new THREE.DirectionalLight(0xfff1e0, 2.1);
      keyLight.position.set(-700, 1100, 900);
      scene.add(keyLight);
      const rimLight = new THREE.DirectionalLight(0x86bcff, 0.85);
      rimLight.position.set(900, 600, -1000);
      scene.add(rimLight);

      const prop = options.build({ THREE, scene, camera });
      scene.add(prop.group);
      // Lens shift the projection so the world origin lands on the cue's
      // scene pixel anchor while the camera keeps its authored three-quarter
      // view of the prop (no yaw or pitch drift between placements).
      const anchor = prop.anchor || { x: WIDTH / 2, y: HEIGHT / 2 };
      if (typeof camera.setViewOffset === 'function') {
        camera.setViewOffset(
          WIDTH,
          HEIGHT,
          WIDTH / 2 - anchor.x,
          HEIGHT / 2 - anchor.y,
          WIDTH,
          HEIGHT,
        );
      }
      let currentTimeSeconds = 0;

      function applySeek(timeSeconds) {
        currentTimeSeconds = timeSeconds;
        const frame = Math.floor(timeSeconds * FPS);
        const entrance = appear(frame, 0, 7);
        prop.group.scale.set(entrance.s, entrance.s, entrance.s);
        setGroupOpacity(prop.group, entrance.a);
        if (typeof prop.update === 'function') {
          prop.update(frame, timeSeconds);
        }
        renderer.render(scene, camera);
      }

      const timeline = {
        duration: function duration() {
          return options.durationSeconds;
        },
        seek: function seek(timeSeconds) {
          applySeek(timeSeconds);
        },
        totalTime: function totalTime(timeSeconds) {
          if (typeof timeSeconds === 'number') {
            applySeek(timeSeconds);
            return timeSeconds;
          }
          return currentTimeSeconds;
        },
        paused: function paused() {
          return true;
        },
        pause: function pause() {
          return undefined;
        },
        play: function play() {
          return undefined;
        },
        timeScale: function timeScale() {
          return 1;
        },
      };
      global.__timelines = global.__timelines || {};
      global.__timelines[options.compositionId] = timeline;
      applySeek(0);

      global.__hf = global.__hf || {};
      global.__hf.buildReady = global.__hf.buildReady || {};
      global.__hf.buildReady[options.compositionId] = Promise.resolve(prop.ready).then(
        function redrawWhenReady() {
          applySeek(currentTimeSeconds);
        },
      );
      return timeline;
    }

    /** Finds a block's canvas and mounts one built prop on a seek timeline. */
    function mountProp(options) {
      const canvas = global.document ? global.document.getElementById(options.canvasId) : undefined;
      if (!canvas) {
        global.__timelines = global.__timelines || {};
        global.__timelines[options.compositionId] = {
          duration: function duration() {
            return options.durationSeconds;
          },
          seek: function seek() {
            return undefined;
          },
          totalTime: function totalTime() {
            return 0;
          },
          paused: function paused() {
            return true;
          },
          pause: function pause() {
            return undefined;
          },
          play: function play() {
            return undefined;
          },
          timeScale: function timeScale() {
            return 1;
          },
        };
        return null;
      }
      return createStage({
        canvas,
        compositionId: options.compositionId,
        durationSeconds: options.durationSeconds,
        build: function buildStage() {
          return {
            group: options.prop.group,
            ready: options.prop.ready,
            anchor: options.prop.anchor,
            update: function updateStage(frame, timeSeconds) {
              if (typeof options.prop.update === 'function') {
                options.prop.update(frame, timeSeconds);
              }
            },
          };
        },
      });
    }

    return {
      C,
      TONE_COLORS,
      FPS,
      VIEW,
      WIDTH,
      HEIGHT,
      buildBox,
      buildBar,
      buildCylinder,
      buildCard,
      buildRam,
      buildGrid,
      buildScatter,
      buildGlbProp,
      createStage,
      finiteNumber,
      mountProp,
      stringValue,
      toneColor,
    };
  }

  global.Series3dKit = {
    C,
    TONE_COLORS,
    FPS,
    VIEW,
    WIDTH,
    HEIGHT,
    appear,
    create: createKit,
    finiteNumber,
    mulberry32,
    stringValue,
    toneColor,
    workspaceAssetUrl,
  };
})(typeof window !== 'undefined' ? window : globalThis);
