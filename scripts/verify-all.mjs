#!/usr/bin/env node
/**
 * OpenWayline 7-Gate Deterministic Verification Harness (`npm run verify`)
 * Gates: 1) Doctor/Parity 2) Build/Typecheck/Artifacts 3) Tests 4) 288 DJI Matrix + Round-Trips
 *        5) 250-Iter Seeded Fuzzer + Empty/<2-WP Checks 6) npm pack Tarballs 7) Clean-Room/SPDX/Links
 */

import { execFileSync, execSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const ROOT_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
process.chdir(ROOT_DIR);
const RESERVED_PORTS = Object.freeze([4173, 3100]);
const WORKSPACES = ['packages/core', 'packages/worker', 'packages/sdk', 'apps/server', 'apps/web'];
const MISSION_TYPES = [
  'waypoint', 'mapping2d', 'mapping3d', 'mappingStrip', 'facade',
  'mappingPrism', 'mappingCylinder', 'surfaceInspect', 'targetDetection',
];
const npmCmd = process.platform === 'win32' ? 'npm.cmd' : 'npm';
const stageResults = [];
const suiteStartMs = performance.now();

const assert = (cond, msg) => { if (!cond) throw new Error(msg); };
const readText = (rel) => fs.readFileSync(path.join(ROOT_DIR, rel), 'utf8');
const readJson = (rel) => JSON.parse(readText(rel));
const isNonEmpty = (rel) => { const p = path.join(ROOT_DIR, rel); return fs.existsSync(p) && fs.statSync(p).size > 0; };
const runNpm = (args) => execFileSync(npmCmd, args, {
  cwd: ROOT_DIR, stdio: 'inherit',
  env: { ...process.env, OPENWAYLINE_RESERVED_PORTS: RESERVED_PORTS.join(',') },
});

async function runStage(name, fn) {
  const t0 = performance.now();
  const bar = '='.repeat(70);
  console.log(`\n${bar}\n[VERIFY] ${name}\n${bar}`);
  const detail = await fn();
  const elapsedSec = ((performance.now() - t0) / 1000).toFixed(2);
  stageResults.push({ name, elapsedSec, detail: detail || 'PASS' });
  console.log(`[PASS] ${name} (${elapsedSec}s)${detail ? ` — ${detail}` : ''}`);
}

function assertCompliant(res, expectedRules, ctx) {
  const c = res.djiCompliance;
  const rulesOk = expectedRules == null || (c.checkedRules === expectedRules && c.passedRules === expectedRules);
  assert(c.compliant && c.score === 100 && rulesOk, `DJI compliance failed for ${ctx}: ${JSON.stringify(c.issues)}`);
}

function assertRoundTrip(core, exp, parsed, label, tol = 0.05) {
  const [ew, pw] = [exp.compiled.waypoints, parsed.compiled.waypoints];
  assert(pw.length === ew.length, `${label} WP count mismatch: ${ew.length} -> ${pw.length}`);
  const [ep, pp] = [exp.stats.photoCount, parsed.compiled.stats.photoCount];
  assert(pp === ep, `${label} photoCount mismatch: ${ep} -> ${pp}`);
  const wp0Shift = core.haversineDistanceM(ew[0], pw[0]);
  const alt0Diff = Math.abs(ew[0].alt - pw[0].alt);
  assert(wp0Shift <= tol && alt0Diff <= tol, `${label} drift: shift=${wp0Shift.toFixed(3)}m, alt=${alt0Diff.toFixed(3)}m`);
}

function assertUnflyable(res, safetyCode, label, expectCount) {
  assert(res.safety.passed === false, `${label}: expected safety.passed=false`);
  if (safetyCode) assert(res.safety.issues.some((i) => i.code === safetyCode), `${label}: missing ${safetyCode}`);
  const badIdx = res.djiCompliance.issues.some(
    (i) => i.ruleId === 'CONTIGUOUS_WAYPOINT_INDEX' && (expectCount == null || i.actualValue === expectCount),
  );
  assert(res.djiCompliance.compliant === false && badIdx, `${label}: missing CONTIGUOUS_WAYPOINT_INDEX error`);
}

function createMulberry32(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

// Stage 1: Doctor & Workspace Freshness Check
await runStage('1/7 Doctor & Workspace Freshness Check', async () => {
  const nodeVersion = process.versions.node;
  const major = Number(nodeVersion.split('.')[0]);
  assert(Number.isInteger(major) && major >= 20, `Node.js >= 20.0.0 is required (found v${nodeVersion}).`);

  const requiredFiles = ['package.json', ...WORKSPACES.map((w) => `${w}/package.json`), 'package-lock.json', 'tsconfig.base.json', 'apps/server/openapi.yaml'];
  for (const rel of requiredFiles) assert(fs.existsSync(path.join(ROOT_DIR, rel)), `Missing required workspace file: ${rel}`);

  const rootVersion = readJson('package.json').version;
  for (const w of WORKSPACES) {
    const ver = readJson(`${w}/package.json`).version;
    assert(ver === rootVersion, `Version mismatch: ${w}/package.json is ${ver}, expected ${rootVersion}.`);
  }
  assert(readText('apps/server/openapi.yaml').includes(`version: ${rootVersion}`), `apps/server/openapi.yaml version != ${rootVersion}.`);

  const lock = readJson('package-lock.json');
  assert(lock.version === rootVersion, `package-lock.json version (${lock.version}) != ${rootVersion}.`);
  for (const wsKey of ['', ...WORKSPACES]) {
    assert(lock.packages?.[wsKey]?.version === rootVersion, `package-lock.json packages["${wsKey}"].version !== ${rootVersion}.`);
  }
  assert(!(process.env.PORT && RESERVED_PORTS.includes(Number(process.env.PORT))), `Refusing PORT=${process.env.PORT}; reserved ${RESERVED_PORTS.join('/')}.`);
  return `Node v${nodeVersion}, 6 manifests + OpenAPI aligned at v${rootVersion}, ports ${RESERVED_PORTS.join('/')} isolated`;
});

// Stage 2: Topological Build, Typecheck & Build Artifacts
await runStage('2/7 Topological Build, Typecheck & Build Artifacts', async () => {
  runNpm(['run', 'build']);
  runNpm(['run', 'typecheck']);
  const requiredArtifacts = [
    'packages/core/dist/index.js', 'packages/worker/dist/index.js',
    'packages/sdk/dist/open-wayline-sdk.es.js', 'packages/sdk/dist/open-wayline-sdk.umd.js',
    'apps/server/dist/cli.js', 'apps/web/dist/index.html',
    'apps/web/dist/cesium/Workers/combineGeometry.js', 'apps/web/dist/cesium/Assets/approximateTerrainHeights.json',
  ];
  for (const rel of requiredArtifacts) assert(isNonEmpty(rel), `Missing or empty build artifact: ${rel}`);
  return `${requiredArtifacts.length}/${requiredArtifacts.length} build artifacts verified`;
});

// Stage 3: Full Workspace Unit & Integration Suite
await runStage('3/7 Full Workspace Unit & Integration Test Suite', async () => {
  runNpm(['test']);
  return 'All 5 workspace test suites passed';
});

// Stage 4: 288/288 DJI Real-Hardware Matrix + Strict/AGL/Legacy Round-Trip
const core = await import(pathToFileURL(path.join(ROOT_DIR, 'packages/core/dist/index.js')).href);

await runStage('4/7 288/288 DJI Real-Hardware Matrix & Strict Round-Trip', async () => {
  const realDjiDrones = core.DRONE_CATALOG.filter((d) => d.id !== 'generic');
  assert(realDjiDrones.length === 16, `Expected 16 real DJI aircraft profiles, found ${realDjiDrones.length}.`);

  let matrixCount = 0;
  for (const drone of realDjiDrones) {
    for (const missionType of MISSION_TYPES) {
      const mission = core.createDefaultMission(missionType, core.DEFAULT_DEMO_CENTER, drone.id);
      for (const strict of [false, true]) {
        const res = core.compileMissionToKmz(mission, { djiStrictMode: strict });
        assertCompliant(res, strict ? 19 : 18, `${drone.id}/${missionType} (strict=${strict})`);
        if (strict) assert(!res.templateKml.includes('<ExtendedData>'), `djiStrictMode leaked <ExtendedData> for ${drone.id}/${missionType}`);
        matrixCount += 1;
      }
    }
  }
  assert(matrixCount === 288, `Expected 288 matrix combinations, executed ${matrixCount}.`);

  // 9/9 strict round-trip across all mission modes + custom facade & segmented strip
  const FACADE_CUSTOM = { side: 'left', standoffDistanceM: 28, bottomHeightM: 22, topHeightM: 78, inclinationDeg: 12, scanPattern: 'vertical' };
  for (const mode of MISSION_TYPES) {
    const m = core.createDefaultMission(mode, core.DEFAULT_DEMO_CENTER, 'm4e');
    if (mode === 'mappingStrip') m.stripParams.cuttingDistanceM = 120;
    else if (mode === 'facade') Object.assign(m.facadeParams, FACADE_CUSTOM);
    const exported = core.compileMissionToKmz(m, { djiStrictMode: true });
    const parsed = core.parseKmzToMission(exported.kmzBytes);
    assertRoundTrip(core, exported, parsed, `Strict round-trip ${mode}`, 0.05);
    assertCompliant(core.compileMissionToKmz(parsed.mission, { djiStrictMode: true }), null, `strict round-trip recompile ${mode}`);
  }

  // 3/3 Mountain DEM + aboveGroundLevel strict round-trip
  const hillDem = core.createSyntheticDemGrid(core.DEFAULT_DEMO_CENTER, { spanDeg: 0.02, resolution: 48, baseElevationM: 320, hillHeightM: 110 });
  for (const aglType of ['waypoint', 'mapping2d', 'mapping3d']) {
    const mAgl = core.createDefaultMission(aglType, core.DEFAULT_DEMO_CENTER, 'm4e');
    mAgl.config.heightMode = 'aboveGroundLevel';
    const expAgl = core.compileMissionToKmz(mAgl, { elevationGrid: hillDem, djiStrictMode: true });
    const parsedAgl = core.parseKmzToMission(expAgl.kmzBytes);
    const recompAgl = core.compileMissionToKmz(parsedAgl.mission, { djiStrictMode: true });
    const altDrift = Math.abs(expAgl.compiled.waypoints[0].ellipsoidAlt - recompAgl.compiled.waypoints[0].ellipsoidAlt);
    const sameCount = parsedAgl.compiled.waypoints.length === expAgl.compiled.waypoints.length;
    assert(sameCount && altDrift <= 0.05 && recompAgl.djiCompliance.compliant, `AGL+DEM round-trip failed for ${aglType}: altDrift=${altDrift}`);
  }

  // 3/3 Cross-version legacy v1.1.0 strict-mode format round-trip
  const { zipSync, strToU8 } = await import(pathToFileURL(path.join(ROOT_DIR, 'node_modules/fflate/esm/index.mjs')).href);
  for (const legacyMode of ['mapping2d', 'mapping3d', 'mappingStrip']) {
    const mLeg = core.createDefaultMission(legacyMode, core.DEFAULT_DEMO_CENTER, 'm30');
    if (legacyMode === 'mappingStrip') mLeg.stripParams.cuttingDistanceM = 120;
    const expLeg = core.compileMissionToKmz(mLeg, { djiStrictMode: true });
    let legacyTpl = expLeg.templateKml;
    for (const tag of ['globalShootHeight', 'surfaceRelativeHeight', 'globalHeight']) {
      legacyTpl = legacyTpl.replace(new RegExp(`<wpml:${tag}>[^<]+</wpml:${tag}>`), `<wpml:${tag}>60.00</wpml:${tag}>`);
    }
    const legacyKmz = zipSync({ 'wpmz/template.kml': strToU8(legacyTpl), 'wpmz/waylines.wpml': strToU8(expLeg.waylinesWpml) });
    assertRoundTrip(core, expLeg, core.parseKmzToMission(legacyKmz), `Legacy v1.1.0 strict ${legacyMode}`, 0.02);
  }

  return `${matrixCount}/288 matrix 100/100 + 9/9 strict, 3/3 legacy-v1.1.0 & 3/3 mountain-AGL round-trips exact`;
});

// Stage 5: Deterministic Seeded Property-Based Fuzzer (250 iterations)
await runStage('5/7 Deterministic Seeded Property-Based Fuzzer (250 iterations)', async () => {
  const rng = createMulberry32(0x57504d4c); // "WPML"
  const pick = (arr) => arr[Math.floor(rng() * arr.length)];
  const randRange = (lo, hi) => lo + rng() * (hi - lo);
  const round1 = (v) => Number(v.toFixed(1));

  const heightModes = ['relativeToStartPoint', 'EGM96', 'WGS84', 'aboveGroundLevel', 'realTimeFollowSurface'];
  const trickyNames = [
    'Bridge to Infinity', 'NaN Valley Survey', ' Dam & Spillway <West> "A1" ',
    'CDATA ]]> Stress Test', '深圳南山航线 🚀 #42', 'Pacific Antimeridian Patrol', 'Tower\x07Survey\x0b\uFFFF',
  ];
  const statKeys = [
    'totalDistanceM', 'horizontalDistanceM', 'verticalDistanceM', 'estimatedDurationSec',
    'photoCount', 'estimatedGsdCm', 'areaSqm', 'estimatedBatteryPct',
  ];
  const FUZZ_ITERATIONS = 250;
  let compiledCount = 0;
  let emptyCheckedCount = 0;

  // 7 empty-wayline blocking checks
  const emptyMutators = [
    ['waypoint', (m) => { m.waypoints = []; }],
    ['mapping2d', (m) => { m.areaParams.polygon = []; }],
    ['mapping3d', (m) => { m.areaParams.polygon = []; }],
    ['mappingStrip', (m) => { m.stripParams.polyline = []; }],
    ['facade', (m) => { m.facadeParams.baseline = []; }],
    ['surfaceInspect', (m) => { m.surfaceInspectParams.volumes = []; m.surfaceInspectParams.samplePoints = []; }],
    ['targetDetection', (m) => { m.patrolParams.route = []; m.patrolParams.polygon = []; }],
  ];
  for (const [emptyType, clearFn] of emptyMutators) {
    const emptyM = core.createDefaultMission(emptyType, core.DEFAULT_DEMO_CENTER, 'm4e');
    clearFn(emptyM);
    const plan = core.planMission(emptyM);
    assert(
      plan.waypoints.length === 0 && plan.safety.passed === false &&
        plan.safety.domainStatus.BATTERY_ENDURANCE === 'error' &&
        plan.safety.issues.some((i) => i.code === 'EMPTY_WAYLINE'),
      `0-waypoint ${emptyType} mission failed EMPTY_WAYLINE safety check!`,
    );
    assertUnflyable(core.compileMissionToKmz(emptyM, { djiStrictMode: true }), null, `0-waypoint ${emptyType}`);
    emptyCheckedCount += 1;
  }

  // 1-WP & 2-coincident-1.5mm-WP blocking checks
  const wpBase = core.createDefaultMission('waypoint', core.DEFAULT_DEMO_CENTER, 'm30').waypoints[0];
  const wpNear15mm = core.enuToWgs84({ east: 0.0015, north: 0, up: 0 }, wpBase);
  for (const [label, wps] of [
    ['1-waypoint', [wpBase]],
    ['2-coincident-1.5mm', [{ ...wpBase, index: 0 }, { ...wpBase, id: 'wp_15mm', index: 1, lng: wpNear15mm.lng, lat: wpNear15mm.lat }]],
  ]) {
    const mSub2 = core.createDefaultMission('waypoint', core.DEFAULT_DEMO_CENTER, 'm30');
    mSub2.waypoints = wps;
    assertUnflyable(core.compileMissionToKmz(mSub2, { djiStrictMode: true }), 'INSUFFICIENT_WAYPOINTS', label, 1);
    emptyCheckedCount += 1;
  }

  for (let iter = 0; iter < FUZZ_ITERATIONS; iter++) {
    const drone = pick(core.DRONE_CATALOG);
    const mode = MISSION_TYPES[iter % MISSION_TYPES.length];
    const nearAntimeridian = iter % 9 === 0;
    const center = nearAntimeridian
      ? { lng: rng() < 0.5 ? randRange(179.99, 179.999) : randRange(-179.999, -179.99), lat: randRange(-60, 60) }
      : { lng: randRange(-175, 175), lat: randRange(-70, 70) };

    const m = core.createDefaultMission(mode, center, drone.id);
    m.name = pick(trickyNames);
    m.author = iter % 5 === 0 ? 'Team Infinity & NaN' : 'OpenWayline Fuzzer';
    m.config.heightMode = pick(heightModes);
    m.config.takeoffPoint.alt = round1(randRange(0, 2500));
    m.config.globalAltitudeM = round1(randRange(12, 160));
    m.config.globalSpeedMs = round1(randRange(1, drone.flight.maxHorizontalSpeedMs));

    if (mode === 'mapping2d' || mode === 'mapping3d') {
      Object.assign(m.areaParams, {
        altitudeM: round1(randRange(15, 140)), marginM: round1(randRange(-25, 25)),
        flightAngleDeg: Math.round(randRange(0, 359)), shootMode: rng() < 0.5 ? 'distance' : 'time',
      });
      if (iter % 7 === 0 && m.areaParams.polygon.length >= 3) m.areaParams.polygon.splice(1, 0, { ...m.areaParams.polygon[1] });
    } else if (mode === 'mappingStrip') {
      Object.assign(m.stripParams, {
        leftExtendM: round1(randRange(0, 60)), rightExtendM: round1(randRange(5, 60)),
        cuttingDistanceM: rng() < 0.4 ? 120 : 0, shootMode: rng() < 0.5 ? 'distance' : 'time',
      });
    } else if (mode === 'facade') {
      const fp = m.facadeParams;
      fp.side = rng() < 0.5 ? 'left' : 'right';
      fp.scanPattern = rng() < 0.5 ? 'vertical' : 'horizontal';
      fp.inclinationDeg = round1(randRange(-35, 45));
      fp.standoffDistanceM = round1(randRange(5, 35));
      fp.bottomHeightM = round1(randRange(5, 30));
      fp.topHeightM = round1(fp.bottomHeightM + randRange(8, 55));
    }

    const dem = !nearAntimeridian && iter % 4 === 0
      ? core.createSyntheticDemGrid(center, { spanDeg: 0.02, resolution: 24, baseElevationM: randRange(10, 400), hillHeightM: randRange(20, 120) })
      : undefined;
    if (dem && iter % 8 === 0) { dem.noDataValue = -9999; dem.data[0] = -9999; }

    const origin = { lng: center.lng, lat: center.lat, alt: 0 };
    const nfz = {
      id: `nfz_fuzz_${iter}`, name: 'Fuzz NFZ', minAltM: 0, maxAltM: 90,
      severity: rng() < 0.5 ? 'warning' : 'prohibited',
      polygon: [[-30, -30], [30, -30], [30, 30], [-30, 30]].map(([east, north]) => {
        const p = core.enuToWgs84({ east, north, up: 0 }, origin);
        return { lng: p.lng, lat: p.lat };
      }),
    };

    assert(Number.isFinite(core.getEgm96UndulationM(center.lat, center.lng)), `Non-finite EGM96 at iter ${iter}`);
    assert(core.pointInPolygon(center, nfz.polygon), `pointInPolygon failed at iter ${iter}`);

    const opts = { elevationGrid: dem, noFlyZones: [nfz] };
    const planned = core.planMission(m, opts);
    for (const k of statKeys) assert(Number.isFinite(planned.stats[k]), `Non-finite stats.${k} at iter ${iter} (${mode})`);

    const distinctWps = core.countDistinctExecutableWaypoints(planned.waypoints, m.config.heightMode);
    if (planned.waypoints.length === 0 || distinctWps < 2) {
      const code = planned.waypoints.length === 0 ? 'EMPTY_WAYLINE' : 'INSUFFICIENT_WAYPOINTS';
      assert(planned.safety.passed === false && planned.safety.issues.some((i) => i.code === code), `Iter ${iter} (${mode}) missing ${code}`);
      assertUnflyable(core.compileMissionToKmz(m, { ...opts, djiStrictMode: drone.id !== 'generic' }), null, `Iter ${iter} (${mode})`);
      emptyCheckedCount += 1;
      continue;
    }

    const strict = drone.id !== 'generic' && iter % 2 === 0;
    const compiled = core.compileMissionToKmz(m, { ...opts, djiStrictMode: strict });
    compiledCount += 1;
    assertCompliant(compiled, null, `fuzzer iter ${iter} (${drone.id}/${mode}/strict=${strict})`);
    assert(core.parseKmzToMission(compiled.kmzBytes).compiled.waypoints.length > 0, `Iter ${iter} (${mode}) reparsed to 0 WPs.`);
  }
  return `${FUZZ_ITERATIONS}/${FUZZ_ITERATIONS} seeded fuzz + ${emptyCheckedCount} empty/<2-WP checks passed (${compiledCount} round-trips)`;
});

// Stage 6: Consumer `npm pack` Tarball & Package Exports Resolution
await runStage('6/7 Consumer npm pack Tarball & Exports/.d.ts Resolution', async () => {
  const publishablePackages = ['packages/core', 'packages/worker', 'packages/sdk', 'apps/server'];
  const collectTargets = (label, val, out) => {
    if (typeof val === 'string') out.push([label, val]);
    else if (val && typeof val === 'object') for (const [k, v] of Object.entries(val)) collectTargets(`${label}[${k}]`, v, out);
  };
  let checkedTargets = 0;
  for (const pkgDir of publishablePackages) {
    const absDir = path.join(ROOT_DIR, pkgDir);
    const pkg = readJson(`${pkgDir}/package.json`);
    const targets = [];
    for (const field of ['main', 'module', 'types', 'bin', 'exports']) collectTargets(field, pkg[field], targets);
    if (pkgDir === 'apps/server') targets.push(['openapi.yaml', './openapi.yaml']);

    const packInfo = JSON.parse(execFileSync(npmCmd, ['pack', '--dry-run', '--json'], { cwd: absDir, encoding: 'utf8' }));
    const packedPaths = (packInfo[0]?.files || []).map((f) => f.path);
    const packedSet = new Set(packedPaths.map((p) => `./${p}`));
    for (const rel of packedPaths) assert(!/^(?:src|tests?)\//.test(rel), `${pkg.name} tarball leaked: ${rel}`);
    for (const [label, relTarget] of targets) {
      const norm = relTarget.startsWith('./') ? relTarget : `./${relTarget}`;
      assert(isNonEmpty(path.join(pkgDir, norm)), `${pkg.name} ${label} -> ${relTarget} missing or empty.`);
      assert(packedSet.has(norm), `${pkg.name} ${label} -> ${relTarget} excluded from tarball!`);
      checkedTargets += 1;
    }
  }
  return `${publishablePackages.length} publishable packages packed cleanly (${checkedTargets} entrypoints, bins, OpenAPI & .d.ts verified)`;
});

// Stage 7: Clean-Room, Binary, SPDX License & Markdown Link Audit (CI Parity)
await runStage('7/7 Clean-Room, Binary, SPDX License & Docs Audit', async () => {
  const errors = [];
  const requiredDocs = [
    'LICENSE', 'README.md', 'CLEAN_ROOM_STATEMENT.md', 'THIRD_PARTY_NOTICES.md',
    'CHANGELOG.md', 'CONTRIBUTING.md', 'SECURITY.md', 'CODE_OF_CONDUCT.md',
    'docs/architecture.md', 'docs/wpml-spec-coverage.md', 'docs/sdk-embedding.md', 'apps/server/openapi.yaml',
  ];
  for (const doc of requiredDocs) if (!isNonEmpty(doc)) errors.push(`Missing or empty required document: ${doc}`);
  if (fs.existsSync('LICENSE') && !readText('LICENSE').includes('MIT License')) errors.push('LICENSE does not declare MIT License.');

  const listGit = (cmd) => execSync(cmd, { encoding: 'utf8' }).split(/\r?\n/).filter(Boolean);
  const allRepoFiles = [...new Set([...listGit('git ls-files'), ...listGit('git ls-files --others --exclude-standard')])]
    .filter((rel) => fs.existsSync(rel));

  const forbiddenBinRe = /\.(?:wasm|so|dll|dylib|exe|glb|gltf|tar|tgz|zip|kmz|tiff?)$/i;
  const rfc1918Re = /\b(?:10\.\d{1,3}\.\d{1,3}\.\d{1,3}|192\.168\.\d{1,3}\.\d{1,3}|172\.(?:1[6-9]|2\d|3[01])\.\d{1,3}\.\d{1,3})\b/;
  const contentRules = [
    [rfc1918Re, 'Private RFC 1918 IP address literal found in'],
    [new RegExp('defaultAccessToken\\s*=\\s*' + '[\'"][^\'"]+[\'"]'), 'Hardcoded non-empty Cesium Ion token found in'],
    [new RegExp('-----BEGIN (?:RSA |EC |OPENSSH )?' + 'PRIVATE KEY-----'), 'Private key header detected in'],
    [new RegExp('\\bAK' + 'IA[0-9A-Z]{16}\\b'), 'Potential AWS access key ID detected in'],
    ...(process.env.CLEAN_ROOM_DENY_REGEX ? [[new RegExp(process.env.CLEAN_ROOM_DENY_REGEX, 'i'), 'Custom deny pattern matched in']] : []),
  ];
  for (const rel of allRepoFiles) {
    if (forbiddenBinRe.test(rel)) errors.push(`Forbidden binary asset detected: ${rel}`);
    if (rel === 'package-lock.json' || rel === '.github/workflows/ci.yml' || /\.png$/i.test(rel)) continue;
    const content = fs.readFileSync(rel, 'utf8');
    for (const [re, msg] of contentRules) if (re.test(content)) errors.push(`${msg} ${rel}`);
  }

  const allowSingle = new Set([
    'MIT', 'MIT-0', 'Apache-2.0', 'ISC', 'BSD-2-Clause', 'BSD-3-Clause',
    '0BSD', 'CC0-1.0', 'Unlicense', 'Zlib', 'BlueOak-1.0.0', 'Python-2.0',
  ]);
  const copyleftRe = /\b(?:A?GPL|LGPL|SSPL|BUSL|PROPRIETARY|UNLICENSED)\b/i;
  const isPermissiveSpdx = (expr) => {
    if (!expr || typeof expr !== 'string') return false;
    const clean = expr.trim().replace(/^\((.*)\)$/, '$1').trim();
    if (allowSingle.has(clean)) return true;
    if (clean.includes(' OR ')) return clean.split(' OR ').some(isPermissiveSpdx);
    if (clean.includes(' AND ')) return clean.split(' AND ').every(isPermissiveSpdx);
    return false;
  };
  let thirdPartyCount = 0;
  const seen = new Set();
  for (const [pkgPath, info] of Object.entries(readJson('package-lock.json').packages || {})) {
    if (!pkgPath || !pkgPath.startsWith('node_modules/') || info.link) continue;
    const key = `${pkgPath.split('node_modules/').pop()}@${info.version || ''}`;
    if (seen.has(key)) continue;
    seen.add(key);
    thirdPartyCount += 1;
    const lic = typeof info.license === 'string' ? info.license : '';
    if (!lic) errors.push(`Missing license metadata in package-lock.json for ${key}`);
    else if (!isPermissiveSpdx(lic)) errors.push(`${copyleftRe.test(lic) ? 'Disallowed copyleft/proprietary' : 'Non-allowlisted'} license for ${key}: ${lic}`);
  }

  for (const rel of allRepoFiles.filter((f) => f.endsWith('.md') && (!f.includes('/') || f.startsWith('docs/')))) {
    for (const [, rawTarget] of fs.readFileSync(rel, 'utf8').matchAll(/\]\(([^)]+)\)/g)) {
      const target = rawTarget.trim();
      if (/^(?:https?:|mailto:|#)/.test(target)) continue;
      const pathOnly = target.split('#')[0];
      if (pathOnly && !fs.existsSync(path.resolve(path.dirname(rel), pathOnly))) errors.push(`Broken relative link in ${rel}: ${target}`);
    }
  }
  assert(errors.length === 0, `Clean-room & license audit failed:\n  - ${errors.join('\n  - ')}`);
  return `${allRepoFiles.length} repo files, ${thirdPartyCount} permissive third-party packages, 0 violations`;
});

const totalSec = ((performance.now() - suiteStartMs) / 1000).toFixed(2);
const bar = '='.repeat(70);
console.log(`\n${bar}\nOPENWAYLINE VERIFICATION SUITE PASSED (7/7 gates in ${totalSec}s)\n${bar}`);
for (const r of stageResults) console.log(`  [PASS] ${r.name} (${r.elapsedSec}s) -> ${r.detail}`);
