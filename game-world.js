/*
 * Echelon Rush - procedural Three.js coast world.
 *
 * No models, textures or audio files: the sky, sea, road, neon props, rider
 * and obstacles are all built from primitives at mount time. The exported
 * createWorld(canvas) returns a small renderer facade used by game.js.
 */
import * as THREE from './vendor/three.module.min.js?v=94403e3e39';

const ENGINE = window.EchelonGameEngine;
const clamp = (value, min, max) => Math.min(max, Math.max(min, value));
const ROAD_TILE_LENGTH = 8;
const wrapZ = (offset, distance) => {
  const value = (((offset + distance) % 240) + 240) % 240;
  return value - 230;
};

function seeded(i) {
  const x = Math.sin(i * 127.1 + 311.7) * 43758.5453;
  return x - Math.floor(x);
}

function glowTexture(inner, outer) {
  const canvas = document.createElement('canvas');
  canvas.width = 128;
  canvas.height = 128;
  const ctx = canvas.getContext('2d');
  const gradient = ctx.createRadialGradient(64, 64, 0, 64, 64, 64);
  gradient.addColorStop(0, inner);
  gradient.addColorStop(0.38, inner);
  gradient.addColorStop(0.68, outer.replace(/[\d.]+\)$/, '0.28)'));
  gradient.addColorStop(1, outer);
  ctx.fillStyle = gradient;
  ctx.fillRect(0, 0, 128, 128);
  const texture = new THREE.CanvasTexture(canvas);
  texture.colorSpace = THREE.SRGBColorSpace;
  return texture;
}

function roadTexture(maxAnisotropy) {
  const canvas = document.createElement('canvas');
  canvas.width = 256;
  canvas.height = 512;
  const ctx = canvas.getContext('2d');
  ctx.fillStyle = '#15112c';
  ctx.fillRect(0, 0, 256, 512);
  // Subtle asphalt flecks so the road does not read as one flat colour.
  for (let i = 0; i < 240; i += 1) {
    const light = i % 2 === 0;
    ctx.fillStyle = light ? 'rgba(255,255,255,0.035)' : 'rgba(0,0,0,0.16)';
    const x = (seeded(i) * 256) | 0;
    const y = (seeded(i + 70) * 512) | 0;
    ctx.fillRect(x, y, 2 + ((i % 3) | 0), 2);
  }
  // Dashed lane dividers: one tile is 8 m, one dash is ~4.2 m.
  ctx.fillStyle = 'rgba(255, 191, 112, 0.92)';
  for (const x of [80, 168]) {
    ctx.fillRect(x, 72, 8, 268);
  }
  // Solid glowing shoulders.
  const left = ctx.createLinearGradient(0, 0, 16, 0);
  left.addColorStop(0, 'rgba(100,235,255,0.25)');
  left.addColorStop(0.5, 'rgba(100,235,255,0.95)');
  left.addColorStop(1, 'rgba(100,235,255,0)');
  ctx.fillStyle = left;
  ctx.fillRect(0, 0, 16, 512);
  const right = ctx.createLinearGradient(240, 0, 256, 0);
  right.addColorStop(0, 'rgba(255,110,160,0)');
  right.addColorStop(0.5, 'rgba(255,110,160,0.95)');
  right.addColorStop(1, 'rgba(255,110,160,0.25)');
  ctx.fillStyle = right;
  ctx.fillRect(240, 0, 16, 512);
  const texture = new THREE.CanvasTexture(canvas);
  texture.colorSpace = THREE.SRGBColorSpace;
  texture.wrapS = THREE.RepeatWrapping;
  texture.wrapT = THREE.RepeatWrapping;
  texture.repeat.set(1, 260 / 8);
  texture.anisotropy = Math.min(8, maxAnisotropy || 1);
  return texture;
}

function stripeTexture() {
  const canvas = document.createElement('canvas');
  canvas.width = 128;
  canvas.height = 64;
  const ctx = canvas.getContext('2d');
  ctx.fillStyle = '#ff2e63';
  ctx.fillRect(0, 0, 128, 64);
  ctx.fillStyle = '#ffe7d4';
  for (let x = -64; x < 160; x += 34) {
    ctx.beginPath();
    ctx.moveTo(x, 64);
    ctx.lineTo(x + 15, 64);
    ctx.lineTo(x + 47, 0);
    ctx.lineTo(x + 32, 0);
    ctx.closePath();
    ctx.fill();
  }
  const texture = new THREE.CanvasTexture(canvas);
  texture.colorSpace = THREE.SRGBColorSpace;
  return texture;
}

export function createWorld(canvas) {
  const renderer = new THREE.WebGLRenderer({
    canvas,
    antialias: true,
    alpha: false,
    powerPreference: 'high-performance',
  });
  renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 2));
  renderer.outputColorSpace = THREE.SRGBColorSpace;
  renderer.toneMapping = THREE.ACESFilmicToneMapping;
  renderer.toneMappingExposure = 1.12;

  const scene = new THREE.Scene();
  scene.fog = new THREE.Fog(0x3a2266, 46, 190);
  const camera = new THREE.PerspectiveCamera(58, 16 / 9, 0.1, 700);
  camera.position.set(0, 3.7, 7.2);
  camera.lookAt(0, 1.2, -9);

  let portrait = false;
  let envDistance = 0;
  let riderX = 0;
  let shake = 0;
  let nextBurst = 0;
  const bursts = [];
  const objectMeshes = new Map();

  /* --- lights ----------------------------------------------------------- */
  scene.add(new THREE.HemisphereLight(0x9dbbff, 0x28134a, 1.2));
  const sunLight = new THREE.DirectionalLight(0xffc38f, 2.35);
  sunLight.position.set(-20, 24, 12);
  scene.add(sunLight);
  const rimLight = new THREE.DirectionalLight(0x7d63ff, 1.0);
  rimLight.position.set(22, 12, -8);
  scene.add(rimLight);

  /* --- sky, sun, stars -------------------------------------------------- */
  const skyUniforms = {
    topColor: { value: new THREE.Color(0x070a2c) },
    midColor: { value: new THREE.Color(0x52217e) },
    horizonColor: { value: new THREE.Color(0xff7a5c) },
    bottomColor: { value: new THREE.Color(0x190f38) },
  };
  const sky = new THREE.Mesh(
    new THREE.SphereGeometry(320, 32, 18),
    new THREE.ShaderMaterial({
      side: THREE.BackSide,
      depthWrite: false,
      fog: false,
      uniforms: skyUniforms,
      vertexShader: 'varying vec3 vPos; void main() { vPos = position; gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0); }',
      fragmentShader: [
        'uniform vec3 topColor; uniform vec3 midColor; uniform vec3 horizonColor; uniform vec3 bottomColor;',
        'varying vec3 vPos;',
        'void main() {',
        '  float h = normalize(vPos).y;',
        '  vec3 color;',
        '  if (h > 0.0) {',
        '    vec3 upper = mix(midColor, topColor, smoothstep(0.16, 0.72, h));',
        '    color = mix(horizonColor, upper, smoothstep(0.0, 0.26, h));',
        '  } else {',
        '    color = mix(bottomColor, horizonColor, smoothstep(-0.28, 0.0, h));',
        '  }',
        '  gl_FragColor = vec4(color, 1.0);',
        '  #include <tonemapping_fragment>',
        '  #include <colorspace_fragment>',
        '}',
      ].join('\n'),
    }),
  );
  scene.add(sky);

  const sunTexture = glowTexture('rgba(255,238,190,1)', 'rgba(255,120,60,0)');
  const sunGlow = new THREE.Sprite(new THREE.SpriteMaterial({
    map: sunTexture,
    color: 0xffd49a,
    transparent: true,
    opacity: 0.95,
    blending: THREE.AdditiveBlending,
    depthWrite: false,
    fog: false,
  }));
  sunGlow.position.set(31, 29, -196);
  sunGlow.scale.set(96, 96, 1);
  scene.add(sunGlow);
  const sunHalo = new THREE.Sprite(new THREE.SpriteMaterial({
    map: sunTexture,
    color: 0xff7f6a,
    transparent: true,
    opacity: 0.36,
    blending: THREE.AdditiveBlending,
    depthWrite: false,
    fog: false,
  }));
  sunHalo.position.set(31, 29, -198);
  sunHalo.scale.set(160, 160, 1);
  scene.add(sunHalo);
  const sunDisc = new THREE.Mesh(
    new THREE.CircleGeometry(10.5, 48),
    new THREE.MeshBasicMaterial({ color: 0xffd48a, fog: false }),
  );
  sunDisc.position.set(31, 29, -194);
  scene.add(sunDisc);

  const starPositions = new Float32Array(280 * 3);
  for (let i = 0; i < 280; i += 1) {
    const angle = seeded(i) * Math.PI * 2;
    const radius = 170 + seeded(i + 11) * 90;
    starPositions[i * 3] = Math.cos(angle) * radius;
    starPositions[i * 3 + 1] = 18 + seeded(i + 29) * 120;
    starPositions[i * 3 + 2] = -60 - seeded(i + 47) * 120 - Math.abs(Math.sin(angle)) * 90;
  }
  const starGeometry = new THREE.BufferGeometry();
  starGeometry.setAttribute('position', new THREE.BufferAttribute(starPositions, 3));
  const starMaterial = new THREE.PointsMaterial({
    color: 0xcfe2ff,
    size: 0.75,
    transparent: true,
    opacity: 0.78,
    depthWrite: false,
    fog: false,
    sizeAttenuation: true,
  });
  const stars = new THREE.Points(starGeometry, starMaterial);
  scene.add(stars);

  /* --- distant mountains ------------------------------------------------ */
  const mountainSpecs = [
    [-98, -158, 32, 32, 0x21164d], [-63, -142, 26, 26, 0x291b58], [-36, -134, 18, 19, 0x322063],
    [-15, -152, 13, 18, 0x24174f], [12, -160, 10, 15, 0x28194f], [55, -145, 22, 28, 0x251956],
    [82, -155, 31, 34, 0x20164b], [108, -140, 22, 26, 0x2a1b58], [-125, -146, 26, 30, 0x1f1548],
  ];
  const mountainMaterials = new Map();
  for (const [x, z, height, radius, color] of mountainSpecs) {
    if (!mountainMaterials.has(color)) {
      mountainMaterials.set(color, new THREE.MeshStandardMaterial({
        color, roughness: 1, metalness: 0, flatShading: true,
      }));
    }
    const peak = new THREE.Mesh(
      new THREE.ConeGeometry(radius, height, 5, 1),
      mountainMaterials.get(color),
    );
    peak.position.set(x, height / 2 - 1.5, z);
    peak.rotation.y = seeded(x) * 2.4;
    scene.add(peak);
  }

  /* --- sea, road, shoulders --------------------------------------------- */
  const sea = new THREE.Mesh(
    new THREE.PlaneGeometry(640, 640),
    new THREE.MeshStandardMaterial({ color: 0x122654, roughness: 0.32, metalness: 0.55 }),
  );
  sea.rotation.x = -Math.PI / 2;
  sea.position.set(0, -0.4, -150);
  scene.add(sea);

  const shoulderMaterial = new THREE.MeshStandardMaterial({ color: 0x1d163b, roughness: 0.9, metalness: 0.12 });
  for (const side of [-1, 1]) {
    const shoulder = new THREE.Mesh(new THREE.PlaneGeometry(3.3, 260), shoulderMaterial);
    shoulder.rotation.x = -Math.PI / 2;
    shoulder.position.set(side * 6.45, -0.025, -110);
    scene.add(shoulder);
    const rail = new THREE.Mesh(
      new THREE.BoxGeometry(0.1, 0.1, 260),
      new THREE.MeshBasicMaterial({ color: side < 0 ? 0x5bccff : 0xff6fa8, transparent: true, opacity: 0.62 }),
    );
    rail.position.set(side * 7.98, 0.02, -110);
    scene.add(rail);
  }

  const roadMap = roadTexture(renderer.capabilities.getMaxAnisotropy());
  const road = new THREE.Mesh(
    new THREE.PlaneGeometry(9.6, 260),
    new THREE.MeshStandardMaterial({ map: roadMap, color: 0xffffff, roughness: 0.7, metalness: 0.18 }),
  );
  road.rotation.x = -Math.PI / 2;
  road.position.set(0, 0, -110);
  scene.add(road);

  /* --- recycled seaside glints ------------------------------------------ */
  const glints = [];
  const glintGeo = new THREE.PlaneGeometry(1, 1);
  for (let i = 0; i < 28; i += 1) {
    const side = i % 2 === 0 ? -1 : 1;
    const material = new THREE.MeshBasicMaterial({
      color: i % 4 === 0 ? 0xffb36b : 0x74e9ff,
      transparent: true,
      opacity: 0.2,
      blending: THREE.AdditiveBlending,
      depthWrite: false,
    });
    const mesh = new THREE.Mesh(glintGeo, material);
    mesh.rotation.x = -Math.PI / 2;
    mesh.position.set(side * (9.5 + seeded(i + 3) * 38), -0.36, 0);
    mesh.scale.set(2 + seeded(i + 9) * 5, 0.075, 1);
    scene.add(mesh);
    glints.push({
      mesh,
      material,
      offset: seeded(i + 17) * 240,
      baseOpacity: 0.13 + seeded(i + 21) * 0.2,
      phase: seeded(i + 31) * Math.PI * 2,
      baseWidth: 2 + seeded(i + 9) * 5,
    });
  }

  /* --- recycled roadside lights ----------------------------------------- */
  const poleGeo = new THREE.CylinderGeometry(0.045, 0.075, 3.0, 5);
  const lampGeo = new THREE.BoxGeometry(0.32, 0.13, 0.95);
  const poleMat = new THREE.MeshStandardMaterial({ color: 0x2b2152, roughness: 0.7, metalness: 0.4 });
  const lampColors = [0x64ecff, 0xff6aa8, 0xffc66d];
  const lampMats = lampColors.map((color) => new THREE.MeshBasicMaterial({ color }));
  const lampGlowTex = glowTexture('rgba(255,255,255,0.9)', 'rgba(120,200,255,0)');
  const lamps = [];
  for (const side of [-1, 1]) {
    for (let i = 0; i < 15; i += 1) {
      const group = new THREE.Group();
      const pole = new THREE.Mesh(poleGeo, poleMat);
      pole.position.y = 1.5;
      group.add(pole);
      const colorIndex = (i + (side > 0 ? 1 : 0)) % 3;
      const lamp = new THREE.Mesh(lampGeo, lampMats[colorIndex]);
      lamp.position.y = 3.03;
      group.add(lamp);
      const glow = new THREE.Sprite(new THREE.SpriteMaterial({
        map: lampGlowTex,
        color: lampColors[colorIndex],
        transparent: true,
        opacity: 0.42,
        blending: THREE.AdditiveBlending,
        depthWrite: false,
      }));
      glow.position.y = 3.03;
      glow.scale.set(2.2, 2.2, 1);
      group.add(glow);
      group.position.x = side * 5.48;
      scene.add(group);
      lamps.push({ group, offset: i * 16 + (side < 0 ? 3 : 9) });
    }
  }

  /* --- recycled neon arches --------------------------------------------- */
  const archMatA = new THREE.MeshBasicMaterial({ color: 0x61e8ff });
  const archMatB = new THREE.MeshBasicMaterial({ color: 0xff64a6 });
  const archPoleGeo = new THREE.CylinderGeometry(0.08, 0.08, 5.6, 6);
  const archTopGeo = new THREE.BoxGeometry(10.9, 0.22, 0.28);
  const arches = [];
  for (let i = 0; i < 2; i += 1) {
    const group = new THREE.Group();
    const material = i === 0 ? archMatA : archMatB;
    for (const side of [-1, 1]) {
      const pole = new THREE.Mesh(archPoleGeo, material);
      pole.position.set(side * 5.28, 2.8, 0);
      group.add(pole);
    }
    const top = new THREE.Mesh(archTopGeo, material);
    top.position.y = 5.62;
    group.add(top);
    scene.add(group);
    arches.push({ group, offset: 38 + i * 120 });
  }

  /* --- recycled crystal islets ------------------------------------------ */
  const rockGeo = new THREE.DodecahedronGeometry(0.85, 0);
  const crystalGeo = new THREE.ConeGeometry(0.3, 2.1, 5);
  const crystalMats = [
    new THREE.MeshStandardMaterial({ color: 0x42e8ff, emissive: 0x1cc7ff, emissiveIntensity: 1.25, roughness: 0.25, flatShading: true }),
    new THREE.MeshStandardMaterial({ color: 0xff6fb5, emissive: 0xff2f8f, emissiveIntensity: 1.1, roughness: 0.3, flatShading: true }),
    new THREE.MeshStandardMaterial({ color: 0xa98bff, emissive: 0x6b45ff, emissiveIntensity: 1.1, roughness: 0.3, flatShading: true }),
  ];
  const crystals = [];
  for (let i = 0; i < 14; i += 1) {
    const side = i % 2 === 0 ? -1 : 1;
    const group = new THREE.Group();
    const rock = new THREE.Mesh(rockGeo, shoulderMaterial);
    rock.position.y = 0.06;
    rock.scale.set(1, 0.82, 1);
    rock.rotation.y = seeded(i + 5) * 3;
    group.add(rock);
    const material = crystalMats[i % crystalMats.length];
    for (let j = 0; j < 3; j += 1) {
      const shard = new THREE.Mesh(crystalGeo, material);
      shard.position.set((seeded(i * 7 + j) - 0.5) * 0.75, 0.65 + seeded(i + j * 5) * 0.65, (seeded(i * 3 + j + 9) - 0.5) * 0.6);
      const scale = 0.55 + seeded(i * 11 + j) * 0.65;
      shard.scale.set(scale, scale, scale);
      shard.rotation.z = (seeded(i + j * 13) - 0.5) * 0.55;
      shard.rotation.x = (seeded(i + j * 17) - 0.5) * 0.3;
      group.add(shard);
    }
    group.position.set(side * (8.5 + seeded(i + 41) * 5.2), 0, 0);
    scene.add(group);
    crystals.push({ group, offset: i * 17.1 + seeded(i + 59) * 8 });
  }

  /* --- surge speed lines ------------------------------------------------ */
  const speedLines = new THREE.Group();
  const speedLineGeo = new THREE.BoxGeometry(0.035, 0.035, 3.0);
  const speedLineMat = new THREE.MeshBasicMaterial({
    color: 0xd5fbff,
    transparent: true,
    opacity: 0.7,
    blending: THREE.AdditiveBlending,
    depthWrite: false,
  });
  const lineOffsets = [];
  for (let i = 0; i < 26; i += 1) {
    const side = i % 2 === 0 ? -1 : 1;
    const line = new THREE.Mesh(speedLineGeo, speedLineMat);
    line.position.x = side * (1.8 + seeded(i + 2) * 4.2);
    line.position.y = 0.25 + seeded(i + 8) * 4.4;
    speedLines.add(line);
    lineOffsets.push(seeded(i + 14) * 92);
  }
  speedLines.visible = false;
  scene.add(speedLines);

  /* --- the rider and bike ----------------------------------------------- */
  const UP = new THREE.Vector3(0, 1, 0);
  const rider = new THREE.Group();
  scene.add(rider);

  const material = (color, emissive, intensity, roughness, metalness) => new THREE.MeshStandardMaterial({
    color,
    emissive: emissive || 0x000000,
    emissiveIntensity: intensity || 0,
    roughness: roughness === undefined ? 0.55 : roughness,
    metalness: metalness === undefined ? 0.2 : metalness,
    flatShading: true,
  });
  const frameMat = material(0xff7b3d, 0xff4d1f, 0.25, 0.4, 0.35);
  const tireMat = material(0x0b0a18, 0x000000, 0, 0.85, 0.1);
  const hubMat = material(0x9af5ff, 0x39d8ff, 0.75, 0.3, 0.4);
  const pantsMat = material(0x25284b, 0x000000, 0, 0.75, 0.1);
  const jerseyMat = material(0xf4ede2, 0x443355, 0.12, 0.65, 0.05);
  const skinMat = material(0xf0b38d, 0x000000, 0, 0.7, 0.05);
  const helmetMat = material(0x5feaff, 0x27d7ff, 0.6, 0.3, 0.25);
  const shoeMat = material(0xf8f4ff, 0x604070, 0.1, 0.5, 0.1);
  const packMat = material(0xff6f9f, 0xff3c83, 0.35, 0.45, 0.15);
  const saddleMat = material(0x141227, 0x000000, 0, 0.7, 0.15);

  const wheels = [];
  const wheelGeo = new THREE.TorusGeometry(0.36, 0.055, 8, 22);
  const hubGeo = new THREE.CylinderGeometry(0.055, 0.055, 0.12, 8);
  hubGeo.rotateZ(Math.PI / 2);
  const spokeGeo = new THREE.BoxGeometry(0.024, 0.66, 0.024);
  for (const z of [0.65, -0.65]) {
    const root = new THREE.Group();
    root.position.set(0, 0.38, z);
    const spin = new THREE.Group();
    root.add(spin);
    const tire = new THREE.Mesh(wheelGeo, tireMat);
    tire.rotation.y = Math.PI / 2;
    spin.add(tire);
    const hub = new THREE.Mesh(hubGeo, hubMat);
    spin.add(hub);
    const spokeA = new THREE.Mesh(spokeGeo, hubMat);
    spin.add(spokeA);
    const spokeB = new THREE.Mesh(spokeGeo, hubMat);
    spokeB.rotation.x = Math.PI / 2;
    spin.add(spokeB);
    rider.add(root);
    wheels.push(spin);
  }

  function makeTube(tubeMaterial, radius) {
    const mesh = new THREE.Mesh(new THREE.CylinderGeometry(radius, radius, 1, 7), tubeMaterial);
    rider.add(mesh);
    return mesh;
  }
  const aimDirection = new THREE.Vector3();
  function aimTube(mesh, a, b) {
    aimDirection.subVectors(b, a);
    const length = aimDirection.length();
    mesh.position.copy(a).addScaledVector(aimDirection, 0.5);
    mesh.scale.set(1, length, 1);
    aimDirection.normalize();
    mesh.quaternion.setFromUnitVectors(UP, aimDirection);
    return mesh;
  }

  const rearAxle = new THREE.Vector3(0, 0.38, 0.65);
  const frontAxle = new THREE.Vector3(0, 0.38, -0.65);
  const bottomBracket = new THREE.Vector3(0, 0.44, 0.08);
  const seatTop = new THREE.Vector3(0, 1.07, 0.37);
  const headBottom = new THREE.Vector3(0, 0.96, -0.42);
  const headTop = new THREE.Vector3(0, 1.15, -0.38);
  const saddlePoint = new THREE.Vector3(0, 1.16, 0.41);
  const stemPoint = new THREE.Vector3(0, 1.29, -0.48);

  const framePairs = [
    [bottomBracket, rearAxle], [seatTop, bottomBracket], [seatTop, rearAxle],
    [bottomBracket, headBottom], [seatTop, headTop], [headTop, headBottom],
    [headBottom, frontAxle], [seatTop, saddlePoint], [headTop, stemPoint],
  ];
  for (const [a, b] of framePairs) aimTube(makeTube(frameMat, 0.034), a, b);

  const saddle = new THREE.Mesh(new THREE.BoxGeometry(0.2, 0.06, 0.34), saddleMat);
  saddle.position.set(0, 1.15, 0.44);
  rider.add(saddle);
  const handlebar = new THREE.Mesh(new THREE.BoxGeometry(0.58, 0.045, 0.045), saddleMat);
  handlebar.position.copy(stemPoint);
  rider.add(handlebar);
  const crankAxle = new THREE.Mesh(new THREE.CylinderGeometry(0.045, 0.045, 0.31, 8), saddleMat);
  crankAxle.rotation.z = Math.PI / 2;
  crankAxle.position.copy(bottomBracket);
  rider.add(crankAxle);

  const hip = new THREE.Vector3(0, 1.16, 0.35);
  const shoulder = new THREE.Vector3(0, 1.73, -0.17);
  const torso = new THREE.Mesh(new THREE.CapsuleGeometry(0.17, 0.38, 4, 8), jerseyMat);
  torso.position.copy(hip).add(shoulder).multiplyScalar(0.5);
  torso.quaternion.setFromUnitVectors(UP, shoulder.clone().sub(hip).normalize());
  rider.add(torso);
  const pack = new THREE.Mesh(new THREE.BoxGeometry(0.28, 0.34, 0.16), packMat);
  pack.position.set(0, 1.55, 0.08);
  pack.rotation.x = -0.45;
  rider.add(pack);

  const head = new THREE.Mesh(new THREE.SphereGeometry(0.165, 12, 10), skinMat);
  head.position.set(0, 1.95, -0.28);
  rider.add(head);
  const helmet = new THREE.Mesh(
    new THREE.SphereGeometry(0.2, 12, 8, 0, Math.PI * 2, 0, Math.PI * 0.62),
    helmetMat,
  );
  helmet.position.set(0, 1.98, -0.29);
  helmet.rotation.x = -0.16;
  rider.add(helmet);
  const visor = new THREE.Mesh(new THREE.BoxGeometry(0.25, 0.055, 0.13), saddleMat);
  visor.position.set(0, 1.97, -0.45);
  rider.add(visor);

  for (const side of [-1, 1]) {
    aimTube(
      makeTube(jerseyMat, 0.06),
      new THREE.Vector3(side * 0.2, 1.72, -0.13),
      new THREE.Vector3(side * 0.265, 1.32, -0.43),
    );
    const glove = new THREE.Mesh(new THREE.SphereGeometry(0.062, 8, 6), saddleMat);
    glove.position.set(side * 0.27, 1.3, -0.46);
    rider.add(glove);
  }

  const legs = [];
  for (const side of [-1, 1]) {
    legs.push({
      x: side * 0.115,
      phase: side < 0 ? Math.PI : 0,
      thigh: makeTube(pantsMat, 0.078),
      shin: makeTube(pantsMat, 0.057),
      shoe: (() => {
        const mesh = new THREE.Mesh(new THREE.BoxGeometry(0.11, 0.085, 0.27), shoeMat);
        rider.add(mesh);
        return mesh;
      })(),
    });
  }

  const blobMat = new THREE.MeshBasicMaterial({
    map: glowTexture('rgba(255,180,110,0.9)', 'rgba(255,90,60,0)'),
    transparent: true,
    opacity: 0.5,
    blending: THREE.AdditiveBlending,
    depthWrite: false,
  });
  const blob = new THREE.Mesh(new THREE.PlaneGeometry(3.3, 4.6), blobMat);
  blob.rotation.x = -Math.PI / 2;
  blob.position.set(0, 0.032, -0.1);
  rider.add(blob);

  /* --- obstacle and core meshes ----------------------------------------- */
  const orbCoreGeo = new THREE.IcosahedronGeometry(0.34, 0);
  const orbRingGeo = new THREE.TorusGeometry(0.56, 0.048, 8, 24);
  const orbCoreMat = new THREE.MeshStandardMaterial({
    color: 0xffc84a, emissive: 0xff9200, emissiveIntensity: 2.2, roughness: 0.3, metalness: 0.3, flatShading: true,
  });
  const orbRingMat = new THREE.MeshBasicMaterial({ color: 0xfff1b8 });
  const orbGlowMat = new THREE.SpriteMaterial({
    map: glowTexture('rgba(255,205,100,0.8)', 'rgba(255,140,30,0)'),
    transparent: true,
    opacity: 0.7,
    blending: THREE.AdditiveBlending,
    depthWrite: false,
  });
  const barrierMap = stripeTexture();
  const barrierBarGeo = new THREE.BoxGeometry(1.85, 0.78, 0.3);
  const barrierBarMat = new THREE.MeshStandardMaterial({
    map: barrierMap, emissive: 0xff245f, emissiveIntensity: 0.55, roughness: 0.45, metalness: 0.15,
  });
  const barrierTopGeo = new THREE.BoxGeometry(1.98, 0.14, 0.36);
  const barrierTopMat = new THREE.MeshBasicMaterial({ color: 0xff8ab0 });
  const barrierFootGeo = new THREE.BoxGeometry(0.26, 0.24, 0.56);
  const barrierFootMat = new THREE.MeshStandardMaterial({ color: 0x1c1738, roughness: 0.7, metalness: 0.2 });
  const barrierGlowMat = new THREE.SpriteMaterial({
    map: glowTexture('rgba(255,80,130,0.7)', 'rgba(255,40,100,0)'),
    transparent: true,
    opacity: 0.4,
    blending: THREE.AdditiveBlending,
    depthWrite: false,
  });

  function createObjectEntry(object) {
    const group = new THREE.Group();
    if (object.type === 'orb') {
      const spin = new THREE.Group();
      const core = new THREE.Mesh(orbCoreGeo, orbCoreMat);
      spin.add(core);
      const ringA = new THREE.Mesh(orbRingGeo, orbRingMat);
      spin.add(ringA);
      const ringB = new THREE.Mesh(orbRingGeo, orbRingMat);
      ringB.rotation.x = Math.PI / 2;
      spin.add(ringB);
      group.add(spin);
      const glow = new THREE.Sprite(orbGlowMat);
      glow.scale.set(2.1, 2.1, 1);
      group.add(glow);
      return { type: 'orb', group, spin };
    }
    const bar = new THREE.Mesh(barrierBarGeo, barrierBarMat);
    bar.position.y = 0.58;
    group.add(bar);
    const top = new THREE.Mesh(barrierTopGeo, barrierTopMat);
    top.position.y = 1.045;
    group.add(top);
    for (const side of [-1, 1]) {
      const foot = new THREE.Mesh(barrierFootGeo, barrierFootMat);
      foot.position.set(side * 0.72, 0.12, 0);
      group.add(foot);
    }
    const glow = new THREE.Sprite(barrierGlowMat);
    glow.position.y = 0.58;
    glow.scale.set(2.9, 2.4, 1);
    group.add(glow);
    return { type: 'barrier', group, bar };
  }

  function clearObjects() {
    for (const entry of objectMeshes.values()) scene.remove(entry.group);
    objectMeshes.clear();
  }

  function syncObjects(objects, time) {
    const seen = new Set();
    if (objects) {
      for (const object of objects) {
        let entry = objectMeshes.get(object.id);
        if (!entry) {
          entry = createObjectEntry(object);
          objectMeshes.set(object.id, entry);
          scene.add(entry.group);
        }
        seen.add(object.id);
        const x = ENGINE.LANES[object.lane] || 0;
        if (entry.type === 'orb') {
          entry.group.position.set(x, 1.26 + Math.sin(time * 3.1 + object.id) * 0.09, -object.dz);
          entry.spin.rotation.y = time * 2.4 + object.id;
          entry.spin.rotation.x = 0.42 + Math.sin(time * 1.7 + object.id) * 0.3;
        } else {
          entry.group.position.set(x, 0, -object.dz);
          entry.bar.scale.y = 1 + Math.sin(time * 5.2 + object.id) * 0.025;
        }
      }
    }
    for (const [id, entry] of objectMeshes) {
      if (!seen.has(id)) {
        scene.remove(entry.group);
        objectMeshes.delete(id);
      }
    }
  }

  /* --- particle bursts --------------------------------------------------- */
  const particleTexture = glowTexture('rgba(255,255,255,1)', 'rgba(255,255,255,0)');
  function spawnBurst(x, y, z, color, count) {
    const total = Math.max(4, Math.floor(count || 14));
    const positions = new Float32Array(total * 3);
    const velocities = [];
    for (let i = 0; i < total; i += 1) {
      positions[i * 3] = x + (Math.random() - 0.5) * 0.35;
      positions[i * 3 + 1] = y + (Math.random() - 0.5) * 0.35;
      positions[i * 3 + 2] = z + (Math.random() - 0.5) * 0.35;
      velocities.push({
        x: (Math.random() - 0.5) * 5.2,
        y: 1.1 + Math.random() * 4.4,
        z: -1.4 + (Math.random() - 0.5) * 3.2,
      });
    }
    const geometry = new THREE.BufferGeometry();
    geometry.setAttribute('position', new THREE.BufferAttribute(positions, 3));
    const burstMaterial = new THREE.PointsMaterial({
      color,
      size: 0.26,
      map: particleTexture,
      transparent: true,
      opacity: 1,
      blending: THREE.AdditiveBlending,
      depthWrite: false,
      sizeAttenuation: true,
    });
    const points = new THREE.Points(geometry, burstMaterial);
    points.frustumCulled = false;
    scene.add(points);
    bursts.push({ points, geometry, material: burstMaterial, positions, velocities, life: 0.58, maxLife: 0.58 });
  }

  function updateBursts(dt) {
    for (let index = bursts.length - 1; index >= 0; index -= 1) {
      const burst = bursts[index];
      burst.life -= dt;
      if (burst.life <= 0) {
        scene.remove(burst.points);
        burst.geometry.dispose();
        burst.material.dispose();
        bursts.splice(index, 1);
        continue;
      }
      for (let i = 0; i < burst.velocities.length; i += 1) {
        const velocity = burst.velocities[i];
        velocity.y -= 4.2 * dt;
        burst.positions[i * 3] += velocity.x * dt;
        burst.positions[i * 3 + 1] += velocity.y * dt;
        burst.positions[i * 3 + 2] += velocity.z * dt;
      }
      burst.geometry.attributes.position.needsUpdate = true;
      burst.material.opacity = clamp(burst.life / burst.maxLife, 0, 1);
    }
  }

  function clearBursts() {
    for (const burst of bursts) {
      scene.remove(burst.points);
      burst.geometry.dispose();
      burst.material.dispose();
    }
    bursts.length = 0;
  }

  /* --- per-frame updates ------------------------------------------------- */
  function updateRider(dt, view, time) {
    const targetX = view.lane !== undefined && ENGINE.LANES[view.lane] !== undefined ? ENGINE.LANES[view.lane] : 0;
    riderX += (targetX - riderX) * (1 - Math.exp(-dt * 15));
    const deltaX = targetX - riderX;
    rider.position.x = riderX;
    rider.position.y = Math.sin(envDistance * 0.8) * 0.012 + Math.sin(time * 1.7) * 0.006;
    rider.rotation.z = clamp(-deltaX * 0.34, -0.34, 0.34);
    rider.rotation.y = clamp(deltaX * 0.16, -0.14, 0.14);

    const wheelAngle = -envDistance / 0.36;
    for (const spin of wheels) spin.rotation.x = wheelAngle;

    const crank = envDistance * 2.15;
    for (const leg of legs) {
      const angle = crank + leg.phase;
      const pedal = new THREE.Vector3(leg.x * 1.05, bottomBracket.y + Math.sin(angle) * 0.17, bottomBracket.z + Math.cos(angle) * 0.17);
      const hipPoint = new THREE.Vector3(leg.x, 1.15, 0.32);
      const knee = new THREE.Vector3(
        leg.x * 1.16,
        (hipPoint.y + pedal.y) / 2 + 0.16,
        (hipPoint.z + pedal.z) / 2 - 0.24,
      );
      aimTube(leg.thigh, hipPoint, knee);
      aimTube(leg.shin, knee, pedal);
      leg.shoe.position.copy(pedal);
      leg.shoe.position.y += 0.03;
      leg.shoe.rotation.x = Math.sin(angle) * 0.25;
    }

    if (view.surge) {
      blobMat.color.setHex(0x65eaff);
      blobMat.opacity = 0.66 + Math.sin(time * 12) * 0.08;
    } else {
      blobMat.color.setHex(0xffa35b);
      blobMat.opacity = 0.48 + Math.sin(time * 3) * 0.04;
    }
  }

  function render(dt, view) {
    const options = view || {};
    const time = Number(options.time) || 0;
    envDistance += Math.max(0, Number(options.speed) || 0) * dt;

    roadMap.offset.y = -envDistance / ROAD_TILE_LENGTH;
    for (const lamp of lamps) lamp.group.position.z = wrapZ(lamp.offset, envDistance);
    for (const arch of arches) arch.group.position.z = wrapZ(arch.offset, envDistance);
    for (const crystal of crystals) crystal.group.position.z = wrapZ(crystal.offset, envDistance);
    for (const glint of glints) {
      glint.mesh.position.z = wrapZ(glint.offset, envDistance);
      const twinkle = 0.62 + 0.38 * Math.sin(time * 1.4 + glint.phase);
      glint.mesh.scale.x = glint.baseWidth * twinkle;
      glint.material.opacity = glint.baseOpacity * twinkle;
    }

    starMaterial.opacity = 0.68 + Math.sin(time * 0.7) * 0.08;
    const sunScale = 96 + Math.sin(time * 0.6) * 4;
    sunGlow.scale.set(sunScale, sunScale, 1);
    sunHalo.scale.set(sunScale * 1.68, sunScale * 1.68, 1);
    sunHalo.material.opacity = 0.32 + Math.sin(time * 0.45) * 0.04;

    if (options.surge) {
      speedLines.visible = true;
      speedLineMat.opacity = 0.52 + Math.sin(time * 18) * 0.18;
      for (let i = 0; i < lineOffsets.length; i += 1) {
        const child = speedLines.children[i];
        child.position.z = -92 + (((lineOffsets[i] + envDistance * 2.7) % 98) + 98) % 98;
      }
    } else {
      speedLines.visible = false;
    }

    updateRider(dt, options, time);
    syncObjects(options.objects || null, time);
    updateBursts(dt);

    const baseFov = portrait ? 69 : 58;
    const targetFov = baseFov + (options.surge ? 7 : 0);
    camera.fov += (targetFov - camera.fov) * Math.min(1, dt * 4);
    camera.updateProjectionMatrix();

    shake = Math.max(0, shake - dt * 2.6);
    const tremor = shake > 0 ? shake * shake : 0;
    const shakeX = Math.sin(time * 93) * tremor * 0.55;
    const shakeY = Math.cos(time * 71) * tremor * 0.36;
    const baseY = portrait ? 4.15 : 3.7;
    const baseZ = portrait ? 8.6 : 7.2;
    camera.position.set(
      riderX * 0.32 + shakeX,
      baseY + Math.sin(time * 0.55) * 0.05 + shakeY,
      baseZ,
    );
    camera.lookAt(riderX * 0.22, 1.15 + Math.sin(time * 0.4) * 0.03, -9);

    renderer.render(scene, camera);
  }

  function resize() {
    const width = canvas.clientWidth;
    const height = canvas.clientHeight;
    if (!width || !height) return;
    renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 2));
    renderer.setSize(width, height, false);
    camera.aspect = width / height;
    portrait = width / height < 0.9;
    camera.fov = portrait ? 69 : 58;
    camera.updateProjectionMatrix();
  }

  function reset() {
    envDistance = 0;
    riderX = 0;
    shake = 0;
    camera.fov = portrait ? 69 : 58;
    camera.updateProjectionMatrix();
    roadMap.offset.y = 0;
    clearObjects();
    clearBursts();
    speedLines.visible = false;
  }

  resize();
  return {
    render,
    reset,
    resize,
    burst: spawnBurst,
    impact: (amount) => { shake = Math.max(shake, Number(amount) || 0); },
    clearObjects,
    get distance() { return envDistance; },
  };
}
