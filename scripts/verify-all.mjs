#!/usr/bin/env node
/**
 * OpenWayline One-Command Deterministic Verification Harness (`npm run verify`)
 *
 * Executes 7 end-to-end verification gates without touching live preview ports (4173 / 3100):
 *  1. Doctor & Workspace Freshness Check (Node >= 20, workspace version parity, port safety)
 *  2. Topological Build & Typecheck + Required Artifact Verification
 *  3. Full 5-Workspace Unit & Integration Test Suite (`npm test`)
 *  4. 288/288 DJI Real-Hardware Matrix (16 aircraft x 9 modes x [normal, strict]) + Round-Trip
 *  5. Deterministic Seeded Property-Based Fuzzer (250 iterations across planners/geodesy/WPML)
 *  6. Consumer `npm pack` Tarball & Package Exports / `.d.ts` Resolution Check
 *  7. Clean-Room Hygiene, Binary Asset, Permissive SPDX License & Markdown Link Audit (CI parity)
 */

import { execFileSync, execSync } from 'node:child_process';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT_DIR = path.resolve(__dirname, '..');

process.chdir(ROOT_DIR);

const RESERVED_PREVIEW_PORTS = Object.freeze([4173, 3100]);
const npmCmd = process.platform === 'win32' ? 'npm.cmd' : 'npm';

const stageResults = [];
const suiteStartMs = performance.now();

function runNpm(args) {
  execFileSync(npmCmd, args, {
    cwd: ROOT_DIR,
    stdio: 'inherit',
    env: {
      ...process.env,
      OPENWAYLINE_RESERVED_PORTS: RESERVED_PREVIEW_PORTS.join(','),
    },
  });
}

async function runStage(name, fn) {
  const t0 = performance.now();
  console.log(`\n======================================================================`);
  console.log(`[VERIFY] ${name}`);
  console.log(`======================================================================`);
  const detail = await fn();
  const elapsedSec = ((performance.now() - t0) / 1000).toFixed(2);
  stageResults.push({ name, elapsedSec, detail: detail || 'PASS' });
  console.log(`[PASS] ${name} (${elapsedSec}s)${detail ? ` — ${detail}` : ''}`);
}

// ---------------------------------------------------------------------------
// Stage 1: Doctor & Freshness Check
// ---------------------------------------------------------------------------
await runStage('1/7 Doctor & Workspace Freshness Check', async () => {
  const nodeVersion = process.versions.node;
  const major = Number(nodeVersion.split('.')[0]);
  if (!Number.isInteger(major) || major < 20) {
    throw new Error(`Node.js >= 20.0.0 is required (found v${nodeVersion}).`);
  }

  const manifestPaths = [
    'package.json',
    'packages/core/package.json',
    'packages/worker/package.json',
    'packages/sdk/package.json',
    'apps/server/package.json',
    'apps/web/package.json',
  ];

  const versions = new Map();
  for (const rel of manifestPaths) {
    const abs = path.join(ROOT_DIR, rel);
    if (!fs.existsSync(abs)) {
      throw new Error(`Missing workspace manifest: ${rel}`);
    }
    const pkg = JSON.parse(fs.readFileSync(abs, 'utf8'));
    versions.set(rel, pkg.version);
  }

  const rootVersion = versions.get('package.json');
  for (const [rel, ver] of versions.entries()) {
    if (ver !== rootVersion) {
      throw new Error(
        `Version mismatch: ${rel} is ${ver}, expected ${rootVersion} to match root package.json.`,
      );
    }
  }

  for (const requiredPath of ['package-lock.json', 'tsconfig.base.json', 'apps/server/openapi.yaml']) {
    if (!fs.existsSync(path.join(ROOT_DIR, requiredPath))) {
      throw new Error(`Missing required workspace file: ${requiredPath}`);
    }
  }

  const openApiText = fs.readFileSync(path.join(ROOT_DIR, 'apps/server/openapi.yaml'), 'utf8');
  if (!openApiText.includes(`version: ${rootVersion}`)) {
    throw new Error(`apps/server/openapi.yaml version is not aligned with ${rootVersion}.`);
  }

  const lockJson = JSON.parse(fs.readFileSync(path.join(ROOT_DIR, 'package-lock.json'), 'utf8'));
  if (lockJson.version !== rootVersion || lockJson.packages?.['']?.version !== rootVersion) {
    throw new Error(
      `package-lock.json version (${lockJson.version}) is not synced with root package.json (${rootVersion}).`,
    );
  }
  for (const wsKey of ['packages/core', 'packages/worker', 'packages/sdk', 'apps/server', 'apps/web']) {
    if (lockJson.packages?.[wsKey]?.version !== rootVersion) {
      throw new Error(
        `package-lock.json packages["${wsKey}"].version (${lockJson.packages?.[wsKey]?.version}) !== ${rootVersion}.`,
      );
    }
  }

  if (process.env.PORT && RESERVED_PREVIEW_PORTS.includes(Number(process.env.PORT))) {
    throw new Error(
      `Refusing to run with PORT=${process.env.PORT}; ports ${RESERVED_PREVIEW_PORTS.join('/')} are reserved for live preview.`,
    );
  }

  return `Node v${nodeVersion}, 6 manifests + OpenAPI aligned at v${rootVersion}, ports ${RESERVED_PREVIEW_PORTS.join('/')} isolated`;
});

// ---------------------------------------------------------------------------
// Stage 2: Topological Build & Typecheck
// ---------------------------------------------------------------------------
await runStage('2/7 Topological Build, Typecheck & Build Artifacts', async () => {
  runNpm(['run', 'build']);
  runNpm(['run', 'typecheck']);

  const requiredArtifacts = [
    'packages/core/dist/index.js',
    'packages/worker/dist/index.js',
    'packages/sdk/dist/open-wayline-sdk.es.js',
    'packages/sdk/dist/open-wayline-sdk.cjs',
    'packages/sdk/dist/open-wayline-sdk.umd.js',
    'apps/server/dist/cli.js',
    'apps/web/dist/index.html',
    'apps/web/dist/cesium/Workers/combineGeometry.js',
    'apps/web/dist/cesium/Assets/approximateTerrainHeights.json',
  ];

  for (const rel of requiredArtifacts) {
    const abs = path.join(ROOT_DIR, rel);
    if (!fs.existsSync(abs) || fs.statSync(abs).size === 0) {
      throw new Error(`Missing or empty build artifact: ${rel}`);
    }
  }

  return `${requiredArtifacts.length}/${requiredArtifacts.length} build artifacts verified`;
});

// ---------------------------------------------------------------------------
// Stage 3: Full Workspace Unit & Integration Suite
// ---------------------------------------------------------------------------
await runStage('3/7 Full Workspace Unit & Integration Test Suite', async () => {
  runNpm(['test']);
  return 'All 5 workspace test suites passed';
});

// ---------------------------------------------------------------------------
// Stage 4: 288/288 DJI Real-Hardware Matrix + Strict Round-Trip Check
// ---------------------------------------------------------------------------
const coreModuleUrl = pathToFileURL(
  path.join(ROOT_DIR, 'packages/core/dist/index.js'),
).href;
const core = await import(coreModuleUrl);

const MISSION_TYPES = [
  'waypoint',
  'mapping2d',
  'mapping3d',
  'mappingStrip',
  'facade',
  'mappingPrism',
  'mappingCylinder',
  'surfaceInspect',
  'targetDetection',
];

await runStage('4/7 288/288 DJI Real-Hardware Matrix & Strict Round-Trip', async () => {
  const realDjiDrones = core.DRONE_CATALOG.filter((d) => d.id !== 'generic');
  if (realDjiDrones.length !== 16) {
    throw new Error(`Expected 16 real DJI aircraft profiles, found ${realDjiDrones.length}.`);
  }

  let matrixCount = 0;
  for (const drone of realDjiDrones) {
    for (const missionType of MISSION_TYPES) {
      const mission = core.createDefaultMission(
        missionType,
        core.DEFAULT_DEMO_CENTER,
        drone.id,
      );

      for (const strict of [false, true]) {
        const res = core.compileMissionToKmz(mission, { djiStrictMode: strict });
        const expectedRules = strict ? 19 : 18;
        if (
          !res.djiCompliance.compliant ||
          res.djiCompliance.score !== 100 ||
          res.djiCompliance.checkedRules !== expectedRules ||
          res.djiCompliance.passedRules !== expectedRules
        ) {
          throw new Error(
            `DJI compliance failed for ${drone.id} / ${missionType} (strict=${strict}): ` +
              JSON.stringify(res.djiCompliance.issues),
          );
        }
        if (strict && res.templateKml.includes('<ExtendedData>')) {
          throw new Error(
            `djiStrictMode leaked <ExtendedData> for ${drone.id} / ${missionType}`,
          );
        }
        matrixCount += 1;
      }
    }
  }

  if (matrixCount !== 288) {
    throw new Error(`Expected 288 matrix combinations, executed ${matrixCount}.`);
  }

  // Strict round-trip across all 9 mission modes + custom facade & segmented strip
  for (const mode of MISSION_TYPES) {
    const m = core.createDefaultMission(mode, core.DEFAULT_DEMO_CENTER, 'm4e');
    if (mode === 'mappingStrip') {
      m.stripParams.cuttingDistanceM = 120;
    } else if (mode === 'facade') {
      m.facadeParams.side = 'left';
      m.facadeParams.standoffDistanceM = 28;
      m.facadeParams.bottomHeightM = 22;
      m.facadeParams.topHeightM = 78;
      m.facadeParams.inclinationDeg = 12;
      m.facadeParams.scanPattern = 'vertical';
    }

    const exported = core.compileMissionToKmz(m, { djiStrictMode: true });
    const parsed = core.parseKmzToMission(exported.kmzBytes);
    const recompiled = core.compileMissionToKmz(parsed.mission, {
      djiStrictMode: true,
    });

    if (parsed.compiled.waypoints.length !== exported.compiled.waypoints.length) {
      throw new Error(
        `Strict round-trip WP count mismatch for ${mode}: ${exported.compiled.waypoints.length} -> ${parsed.compiled.waypoints.length}`,
      );
    }
    if (parsed.compiled.stats.photoCount !== exported.stats.photoCount) {
      throw new Error(
        `Strict round-trip photoCount mismatch for ${mode}: ${exported.stats.photoCount} -> ${parsed.compiled.stats.photoCount}`,
      );
    }
    const wp0Shift = core.haversineDistanceM(
      exported.compiled.waypoints[0],
      parsed.compiled.waypoints[0],
    );
    const alt0Diff = Math.abs(
      exported.compiled.waypoints[0].alt - parsed.compiled.waypoints[0].alt,
    );
    if (wp0Shift > 0.05 || alt0Diff > 0.05) {
      throw new Error(
        `Strict round-trip geometry drift for ${mode}: wp0Shift=${wp0Shift.toFixed(3)}m, alt0Diff=${alt0Diff.toFixed(3)}m`,
      );
    }
    if (!recompiled.djiCompliance.compliant || recompiled.djiCompliance.score !== 100) {
      throw new Error(`Strict round-trip recompile failed compliance for ${mode}`);
    }
  }

  // Mountain DEM + aboveGroundLevel strict round-trip check
  const hillDem = core.createSyntheticDemGrid(core.DEFAULT_DEMO_CENTER, {
    spanDeg: 0.02,
    resolution: 48,
    baseElevationM: 320,
    hillHeightM: 110,
  });
  for (const aglType of ['waypoint', 'mapping2d', 'mapping3d']) {
    const mAgl = core.createDefaultMission(aglType, core.DEFAULT_DEMO_CENTER, 'm4e');
    mAgl.config.heightMode = 'aboveGroundLevel';
    const expAgl = core.compileMissionToKmz(mAgl, {
      elevationGrid: hillDem,
      djiStrictMode: true,
    });
    const parsedAgl = core.parseKmzToMission(expAgl.kmzBytes);
    const recompAgl = core.compileMissionToKmz(parsedAgl.mission, {
      djiStrictMode: true,
    });
    const altDrift = Math.abs(
      expAgl.compiled.waypoints[0].ellipsoidAlt -
        recompAgl.compiled.waypoints[0].ellipsoidAlt,
    );
    if (
      parsedAgl.compiled.waypoints.length !== expAgl.compiled.waypoints.length ||
      altDrift > 0.05 ||
      !recompAgl.djiCompliance.compliant
    ) {
      throw new Error(
        `AGL+DEM strict round-trip failed for ${aglType}: WPs ${expAgl.compiled.waypoints.length}->${parsedAgl.compiled.waypoints.length}, altDrift=${altDrift}`,
      );
    }
  }

  // Cross-version v1.1.0 strict-mode format round-trip check (D1: globalHeight=60.00 vs survey executeHeight=80/75)
  const { zipSync: zipKmz, strToU8: toU8 } = await import(
    pathToFileURL(path.join(ROOT_DIR, 'node_modules/fflate/esm/index.mjs')).href
  );
  for (const legacyMode of ['mapping2d', 'mapping3d', 'mappingStrip']) {
    const mLeg = core.createDefaultMission(legacyMode, core.DEFAULT_DEMO_CENTER, 'm30');
    if (legacyMode === 'mappingStrip') mLeg.stripParams.cuttingDistanceM = 120;
    const expLeg = core.compileMissionToKmz(mLeg, { djiStrictMode: true });
    const legacyTpl = expLeg.templateKml
      .replace(
        /<wpml:globalShootHeight>[^<]+<\/wpml:globalShootHeight>/,
        '<wpml:globalShootHeight>60.00</wpml:globalShootHeight>',
      )
      .replace(
        /<wpml:surfaceRelativeHeight>[^<]+<\/wpml:surfaceRelativeHeight>/,
        '<wpml:surfaceRelativeHeight>60.00</wpml:surfaceRelativeHeight>',
      )
      .replace(
        /<wpml:globalHeight>[^<]+<\/wpml:globalHeight>/,
        '<wpml:globalHeight>60.00</wpml:globalHeight>',
      );
    const legacyKmz = zipKmz({
      'wpmz/template.kml': toU8(legacyTpl),
      'wpmz/waylines.wpml': toU8(expLeg.waylinesWpml),
    });
    const parsedLeg = core.parseKmzToMission(legacyKmz);
    if (
      parsedLeg.compiled.waypoints.length !== expLeg.compiled.waypoints.length ||
      parsedLeg.compiled.stats.photoCount !== expLeg.stats.photoCount ||
      core.haversineDistanceM(
        expLeg.compiled.waypoints[0],
        parsedLeg.compiled.waypoints[0],
      ) > 0.02 ||
      Math.abs(expLeg.compiled.waypoints[0].alt - parsedLeg.compiled.waypoints[0].alt) >
        0.02
    ) {
      throw new Error(
        `Legacy v1.1.0 strict survey round-trip distorted for ${legacyMode}: WPs ${expLeg.compiled.waypoints.length}->${parsedLeg.compiled.waypoints.length}, photos ${expLeg.stats.photoCount}->${parsedLeg.compiled.stats.photoCount}`,
      );
    }
  }

  return `${matrixCount}/288 matrix 100/100 + 9/9 strict, 3/3 legacy-v1.1.0 & 3/3 mountain-AGL round-trips exact`;
});

// ---------------------------------------------------------------------------
// Stage 5: Deterministic Seeded Property-Based Fuzzer (250 iterations)
// ---------------------------------------------------------------------------
function createMulberry32(seed) {
  let a = seed >>> 0;
  return function nextRand() {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

await runStage('5/7 Deterministic Seeded Property-Based Fuzzer (250 iterations)', async () => {
  const rng = createMulberry32(0x57504d4c); // "WPML"
  const pick = (arr) => arr[Math.floor(rng() * arr.length)];
  const randRange = (lo, hi) => lo + rng() * (hi - lo);

  const heightModes = [
    'relativeToStartPoint',
    'EGM96',
    'WGS84',
    'aboveGroundLevel',
    'realTimeFollowSurface',
  ];
  const trickyNames = [
    'Bridge to Infinity',
    'NaN Valley Survey',
    ' Dam & Spillway <West> "A1" ',
    'CDATA ]]> Stress Test',
    '深圳南山航线 🚀 #42',
    'Pacific Antimeridian Patrol',
    'Tower\x07Survey\x0b\uFFFF',
  ];

  const FUZZ_ITERATIONS = 250;
  let compiledCount = 0;
  let emptyCheckedCount = 0;

  // Deterministically verify 0-waypoint / empty-geometry behavior across modes (R3-01)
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
    const emptyPlan = core.planMission(emptyM);
    if (
      emptyPlan.waypoints.length !== 0 ||
      emptyPlan.safety.passed !== false ||
      emptyPlan.safety.domainStatus.BATTERY_ENDURANCE !== 'error' ||
      !emptyPlan.safety.issues.some((i) => i.code === 'EMPTY_WAYLINE')
    ) {
      throw new Error(
        `0-waypoint ${emptyType} mission failed to emit blocking EMPTY_WAYLINE safety error!`,
      );
    }
    const emptyKmz = core.compileMissionToKmz(emptyM, { djiStrictMode: true });
    if (
      emptyKmz.safety.passed !== false ||
      emptyKmz.djiCompliance.compliant !== false ||
      !emptyKmz.djiCompliance.issues.some((i) => i.ruleId === 'CONTIGUOUS_WAYPOINT_INDEX')
    ) {
      throw new Error(
        `0-waypoint ${emptyType} KMZ failed to report safety=false and CONTIGUOUS_WAYPOINT_INDEX compliance error!`,
      );
    }
    emptyCheckedCount += 1;
  }

  // Deterministically verify 1-waypoint & 2-coincident-1.5mm-waypoint rejection across safety & compliance (D2)
  const baseOneM = core.createDefaultMission('waypoint', core.DEFAULT_DEMO_CENTER, 'm30');
  const wpBase = baseOneM.waypoints[0];
  const wpNear15mm = core.enuToWgs84({ east: 0.0015, north: 0, up: 0 }, wpBase);
  for (const [caseLabel, wps] of [
    ['1-waypoint', [wpBase]],
    [
      '2-coincident-1.5mm',
      [
        { ...wpBase, index: 0 },
        { ...wpBase, id: 'wp_15mm', index: 1, lng: wpNear15mm.lng, lat: wpNear15mm.lat },
      ],
    ],
  ]) {
    const mSub2 = core.createDefaultMission('waypoint', core.DEFAULT_DEMO_CENTER, 'm30');
    mSub2.waypoints = wps;
    const sub2Res = core.compileMissionToKmz(mSub2, { djiStrictMode: true });
    if (
      sub2Res.safety.passed !== false ||
      !sub2Res.safety.issues.some((i) => i.code === 'INSUFFICIENT_WAYPOINTS') ||
      sub2Res.djiCompliance.compliant !== false ||
      !sub2Res.djiCompliance.issues.some(
        (i) => i.ruleId === 'CONTIGUOUS_WAYPOINT_INDEX' && i.actualValue === 1,
      )
    ) {
      throw new Error(
        `${caseLabel} mission failed to block with INSUFFICIENT_WAYPOINTS & CONTIGUOUS_WAYPOINT_INDEX!`,
      );
    }
    emptyCheckedCount += 1;
  }

  for (let iter = 0; iter < FUZZ_ITERATIONS; iter++) {
    const drone = pick(core.DRONE_CATALOG);
    const mode = MISSION_TYPES[iter % MISSION_TYPES.length];
    const nearAntimeridian = iter % 9 === 0;
    const center = nearAntimeridian
      ? {
          lng: rng() < 0.5 ? randRange(179.99, 179.999) : randRange(-179.999, -179.99),
          lat: randRange(-60, 60),
        }
      : {
          lng: randRange(-175, 175),
          lat: randRange(-70, 70),
        };

    const m = core.createDefaultMission(mode, center, drone.id);
    m.name = pick(trickyNames);
    m.author = iter % 5 === 0 ? 'Team Infinity & NaN' : 'OpenWayline Fuzzer';
    m.config.heightMode = pick(heightModes);
    m.config.takeoffPoint.alt = Number(randRange(0, 2500).toFixed(1));
    m.config.globalAltitudeM = Number(randRange(12, 160).toFixed(1));
    m.config.globalSpeedMs = Number(
      randRange(1, drone.flight.maxHorizontalSpeedMs).toFixed(1),
    );

    if (mode === 'mapping2d' || mode === 'mapping3d') {
      m.areaParams.altitudeM = Number(randRange(15, 140).toFixed(1));
      m.areaParams.marginM = Number(randRange(-25, 25).toFixed(1));
      m.areaParams.flightAngleDeg = Math.round(randRange(0, 359));
      m.areaParams.shootMode = rng() < 0.5 ? 'distance' : 'time';
      if (iter % 7 === 0 && m.areaParams.polygon.length >= 3) {
        // Inject consecutive duplicate vertex to stress bufferPolygonEnu
        m.areaParams.polygon.splice(1, 0, { ...m.areaParams.polygon[1] });
      }
    } else if (mode === 'mappingStrip') {
      m.stripParams.leftExtendM = Number(randRange(0, 60).toFixed(1));
      m.stripParams.rightExtendM = Number(randRange(5, 60).toFixed(1));
      m.stripParams.cuttingDistanceM = rng() < 0.4 ? 120 : 0;
      m.stripParams.shootMode = rng() < 0.5 ? 'distance' : 'time';
    } else if (mode === 'facade') {
      m.facadeParams.side = rng() < 0.5 ? 'left' : 'right';
      m.facadeParams.scanPattern = rng() < 0.5 ? 'vertical' : 'horizontal';
      m.facadeParams.inclinationDeg = Number(randRange(-35, 45).toFixed(1));
      m.facadeParams.standoffDistanceM = Number(randRange(5, 35).toFixed(1));
      m.facadeParams.bottomHeightM = Number(randRange(5, 30).toFixed(1));
      m.facadeParams.topHeightM = Number(
        (m.facadeParams.bottomHeightM + randRange(8, 55)).toFixed(1),
      );
    }

    const useDem = !nearAntimeridian && iter % 4 === 0;
    const dem = useDem
      ? core.createSyntheticDemGrid(center, {
          spanDeg: 0.02,
          resolution: 24,
          baseElevationM: randRange(10, 400),
          hillHeightM: randRange(20, 120),
        })
      : undefined;

    if (dem && iter % 8 === 0) {
      dem.noDataValue = -9999;
      dem.data[0] = -9999;
    }

    const origin = { lng: center.lng, lat: center.lat, alt: 0 };
    const nfz = {
      id: `nfz_fuzz_${iter}`,
      name: 'Fuzz NFZ',
      minAltM: 0,
      maxAltM: 90,
      severity: rng() < 0.5 ? 'warning' : 'prohibited',
      polygon: [
        core.enuToWgs84({ east: -30, north: -30, up: 0 }, origin),
        core.enuToWgs84({ east: 30, north: -30, up: 0 }, origin),
        core.enuToWgs84({ east: 30, north: 30, up: 0 }, origin),
        core.enuToWgs84({ east: -30, north: 30, up: 0 }, origin),
      ].map((p) => ({ lng: p.lng, lat: p.lat })),
    };

    // Exercise geodesy & EGM96 directly
    const und = core.getEgm96UndulationM(center.lat, center.lng);
    if (!Number.isFinite(und)) {
      throw new Error(`Non-finite EGM96 undulation at iter ${iter}`);
    }
    if (!core.pointInPolygon(center, nfz.polygon)) {
      throw new Error(`pointInPolygon failed center containment at iter ${iter}`);
    }

    const planned = core.planMission(m, {
      elevationGrid: dem,
      noFlyZones: [nfz],
    });

    for (const statKey of [
      'totalDistanceM',
      'horizontalDistanceM',
      'verticalDistanceM',
      'estimatedDurationSec',
      'photoCount',
      'estimatedGsdCm',
      'areaSqm',
      'estimatedBatteryPct',
    ]) {
      if (!Number.isFinite(planned.stats[statKey])) {
        throw new Error(
          `Non-finite stats.${statKey}=${planned.stats[statKey]} at iter ${iter} (${mode})`,
        );
      }
    }

    const distinctWpCount = core.countDistinctExecutableWaypoints(
      planned.waypoints,
      m.config.heightMode,
    );
    if (planned.waypoints.length === 0 || distinctWpCount < 2) {
      const expectedCode =
        planned.waypoints.length === 0 ? 'EMPTY_WAYLINE' : 'INSUFFICIENT_WAYPOINTS';
      if (
        planned.safety.passed !== false ||
        !planned.safety.issues.some((i) => i.code === expectedCode)
      ) {
        throw new Error(
          `Fuzzer iter ${iter} (${mode}) produced ${distinctWpCount} distinct waypoints (raw=${planned.waypoints.length}) but safety.passed=${planned.safety.passed} without ${expectedCode}!`,
        );
      }
      const unflyableCompiled = core.compileMissionToKmz(m, {
        elevationGrid: dem,
        noFlyZones: [nfz],
        djiStrictMode: drone.id !== 'generic',
      });
      if (
        unflyableCompiled.djiCompliance.compliant !== false ||
        !unflyableCompiled.djiCompliance.issues.some(
          (i) => i.ruleId === 'CONTIGUOUS_WAYPOINT_INDEX',
        )
      ) {
        throw new Error(
          `Fuzzer iter ${iter} (${mode}) <2-waypoint KMZ falsely passed djiCompliance!`,
        );
      }
      emptyCheckedCount += 1;
      continue;
    }

    const strict = drone.id !== 'generic' && iter % 2 === 0;
    const compiled = core.compileMissionToKmz(m, {
      elevationGrid: dem,
      noFlyZones: [nfz],
      djiStrictMode: strict,
    });
    compiledCount += 1;

    if (!compiled.djiCompliance.compliant || compiled.djiCompliance.score !== 100) {
      throw new Error(
        `Fuzzer iter ${iter} (${drone.id}/${mode}/strict=${strict}) failed DJI compliance: ` +
          JSON.stringify(compiled.djiCompliance.issues),
      );
    }

    const reparsed = core.parseKmzToMission(compiled.kmzBytes);
    if (reparsed.compiled.waypoints.length === 0) {
      throw new Error(`Fuzzer iter ${iter} (${mode}) reparsed to 0 waypoints.`);
    }
  }

  return `${FUZZ_ITERATIONS}/${FUZZ_ITERATIONS} seeded fuzz cases + ${emptyCheckedCount} 0-WP safety/compliance checks passed (${compiledCount} KMZ round-trips, 0 NaN/compliance errors)`;
});

// ---------------------------------------------------------------------------
// Stage 6: Consumer `npm pack` Tarball & Package Exports Resolution Check
// ---------------------------------------------------------------------------
await runStage('6/7 Consumer npm pack Tarball & Exports/.d.ts Resolution', async () => {
  const publishablePackages = [
    'packages/core',
    'packages/worker',
    'packages/sdk',
    'apps/server',
  ];

  let checkedTargets = 0;
  for (const pkgDir of publishablePackages) {
    const absDir = path.join(ROOT_DIR, pkgDir);
    const pkg = JSON.parse(
      fs.readFileSync(path.join(absDir, 'package.json'), 'utf8'),
    );

    const candidateTargets = [];
    for (const field of ['main', 'module', 'types']) {
      if (typeof pkg[field] === 'string') {
        candidateTargets.push([field, pkg[field]]);
      }
    }
    if (typeof pkg.bin === 'string') {
      candidateTargets.push(['bin', pkg.bin]);
    } else if (pkg.bin && typeof pkg.bin === 'object') {
      for (const [binName, binPath] of Object.entries(pkg.bin)) {
        if (typeof binPath === 'string') {
          candidateTargets.push([`bin["${binName}"]`, binPath]);
        }
      }
    }
    if (pkg.exports && typeof pkg.exports === 'object') {
      for (const [subpath, target] of Object.entries(pkg.exports)) {
        if (typeof target === 'string') {
          candidateTargets.push([`exports["${subpath}"]`, target]);
        } else if (target && typeof target === 'object') {
          for (const [cond, condPath] of Object.entries(target)) {
            if (typeof condPath === 'string') {
              candidateTargets.push([`exports["${subpath}"].${cond}`, condPath]);
            }
          }
        }
      }
    }
    if (pkgDir === 'apps/server') {
      candidateTargets.push(['openapi.yaml', './openapi.yaml']);
    }

    const dryRunJson = execFileSync(
      npmCmd,
      ['pack', '--dry-run', '--json'],
      { cwd: absDir, encoding: 'utf8' },
    );
    const packInfo = JSON.parse(dryRunJson);
    const packedPaths = (packInfo[0]?.files || []).map((f) => f.path);
    const packedSet = new Set(packedPaths.map((p) => `./${p}`));

    for (const packedRel of packedPaths) {
      if (packedRel.startsWith('src/') || packedRel.startsWith('test/') || packedRel.startsWith('tests/')) {
        throw new Error(
          `${pkg.name} npm pack tarball leaked uncompiled source/test file: ${packedRel}`,
        );
      }
    }

    for (const [label, relTarget] of candidateTargets) {
      const normalized = relTarget.startsWith('./') ? relTarget : `./${relTarget}`;
      const absTarget = path.join(absDir, normalized);
      if (!fs.existsSync(absTarget) || fs.statSync(absTarget).size === 0) {
        throw new Error(
          `${pkg.name} ${label} -> ${relTarget} is missing or empty on disk.`,
        );
      }
      if (!packedSet.has(normalized)) {
        throw new Error(
          `${pkg.name} ${label} -> ${relTarget} is excluded from npm pack tarball!`,
        );
      }
      checkedTargets += 1;
    }
  }

  // Live CommonJS require() resolution check for @open-wayline/sdk
  const cjsRequire = createRequire(import.meta.url);
  const sdkCjs = cjsRequire('@open-wayline/sdk');
  const sdkProtoCjs = cjsRequire('@open-wayline/sdk/protocol');
  const sdkChildCjs = cjsRequire('@open-wayline/sdk/child-bridge');
  if (
    typeof sdkCjs.OpenWaylineEditor !== 'function' ||
    typeof sdkProtoCjs.normalizeOrigin !== 'function' ||
    typeof sdkChildCjs.attachChildBridge !== 'function'
  ) {
    throw new Error('@open-wayline/sdk CommonJS require() exports check failed!');
  }

  return `${publishablePackages.length} publishable packages packed cleanly (${checkedTargets} entrypoints, CJS/ESM exports, bins, OpenAPI & .d.ts declarations verified)`;
});

// ---------------------------------------------------------------------------
// Stage 7: Clean-Room, Binary, SPDX License & Markdown Link Audit (CI Parity)
// ---------------------------------------------------------------------------
await runStage('7/7 Clean-Room, Binary, SPDX License & Docs Audit', async () => {
  const errors = [];

  const requiredDocs = [
    'LICENSE',
    'README.md',
    'CLEAN_ROOM_STATEMENT.md',
    'THIRD_PARTY_NOTICES.md',
    'CHANGELOG.md',
    'CONTRIBUTING.md',
    'SECURITY.md',
    'CODE_OF_CONDUCT.md',
    'docs/architecture.md',
    'docs/wpml-spec-coverage.md',
    'docs/sdk-embedding.md',
    'apps/server/openapi.yaml',
  ];
  for (const doc of requiredDocs) {
    if (!fs.existsSync(doc) || fs.statSync(doc).size === 0) {
      errors.push(`Missing or empty required document: ${doc}`);
    }
  }
  if (fs.existsSync('LICENSE')) {
    const licText = fs.readFileSync('LICENSE', 'utf8');
    if (!licText.includes('MIT License')) {
      errors.push('LICENSE file does not declare the MIT License.');
    }
  }

  const trackedFiles = execSync('git ls-files', { encoding: 'utf8' })
    .split(/\r?\n/)
    .filter(Boolean);
  const untrackedFiles = execSync(
    'git ls-files --others --exclude-standard',
    { encoding: 'utf8' },
  )
    .split(/\r?\n/)
    .filter(Boolean);
  const allRepoFiles = Array.from(new Set([...trackedFiles, ...untrackedFiles]))
    .filter((rel) => fs.existsSync(rel));

  const forbiddenBinaryExts = [
    '.wasm', '.so', '.dll', '.dylib', '.exe',
    '.glb', '.gltf', '.tar', '.tgz', '.zip', '.kmz',
    '.tif', '.tiff',
  ];
  for (const rel of allRepoFiles) {
    const lower = rel.toLowerCase();
    if (forbiddenBinaryExts.some((ext) => lower.endsWith(ext))) {
      errors.push(`Forbidden binary asset detected: ${rel}`);
    }
  }

  const privateIpRe =
    /\b(?:10\.\d{1,3}\.\d{1,3}\.\d{1,3}|192\.168\.\d{1,3}\.\d{1,3}|172\.(?:1[6-9]|2\d|3[01])\.\d{1,3}\.\d{1,3})\b/;
  const nonEmptyIonTokenRe = new RegExp(
    'defaultAccessToken\\s*=\\s*' + '[\'"][^\'"]+[\'"]',
  );
  const privateKeyHeaderRe = new RegExp(
    '-----BEGIN (?:RSA |EC |OPENSSH )?' + 'PRIVATE KEY-----',
  );
  const awsKeyRe = new RegExp('\\bAK' + 'IA[0-9A-Z]{16}\\b');
  const customDenyRe = process.env.CLEAN_ROOM_DENY_REGEX
    ? new RegExp(process.env.CLEAN_ROOM_DENY_REGEX, 'i')
    : null;

  for (const rel of allRepoFiles) {
    if (
      rel === 'package-lock.json' ||
      rel === '.github/workflows/ci.yml' ||
      rel.toLowerCase().endsWith('.png')
    ) {
      continue;
    }
    const content = fs.readFileSync(rel, 'utf8');
    if (privateIpRe.test(content)) {
      errors.push(`Private RFC 1918 IP address literal found in ${rel}`);
    }
    if (nonEmptyIonTokenRe.test(content)) {
      errors.push(`Hardcoded non-empty Cesium Ion token found in ${rel}`);
    }
    if (privateKeyHeaderRe.test(content)) {
      errors.push(`Private key header detected in ${rel}`);
    }
    if (awsKeyRe.test(content)) {
      errors.push(`Potential AWS access key ID detected in ${rel}`);
    }
    if (customDenyRe && customDenyRe.test(content)) {
      errors.push(`Custom clean-room deny pattern matched in ${rel}`);
    }
  }

  const lock = JSON.parse(fs.readFileSync('package-lock.json', 'utf8'));
  const allowSingle = new Set([
    'MIT',
    'MIT-0',
    'Apache-2.0',
    'ISC',
    'BSD-2-Clause',
    'BSD-3-Clause',
    '0BSD',
    'CC0-1.0',
    'Unlicense',
    'Zlib',
    'BlueOak-1.0.0',
    'Python-2.0',
  ]);
  const copyleftRe = /\b(?:A?GPL|LGPL|SSPL|BUSL|PROPRIETARY|UNLICENSED)\b/i;

  function isPermissiveSpdx(expr) {
    if (!expr || typeof expr !== 'string') return false;
    const clean = expr.trim().replace(/^\((.*)\)$/, '$1').trim();
    if (allowSingle.has(clean)) return true;
    if (clean.includes(' OR ')) {
      return clean.split(' OR ').some((branch) => isPermissiveSpdx(branch));
    }
    if (clean.includes(' AND ')) {
      return clean.split(' AND ').every((part) => isPermissiveSpdx(part));
    }
    return false;
  }

  let thirdPartyCount = 0;
  const seen = new Set();
  for (const [pkgPath, info] of Object.entries(lock.packages || {})) {
    if (!pkgPath || !pkgPath.startsWith('node_modules/') || info.link) continue;
    const name = pkgPath.split('node_modules/').pop();
    const key = `${name}@${info.version || ''}`;
    if (seen.has(key)) continue;
    seen.add(key);
    thirdPartyCount += 1;

    const license = typeof info.license === 'string' ? info.license : '';
    if (!license) {
      errors.push(`Missing license metadata in package-lock.json for ${key}`);
    } else if (copyleftRe.test(license) && !isPermissiveSpdx(license)) {
      errors.push(`Disallowed copyleft/proprietary license for ${key}: ${license}`);
    } else if (!isPermissiveSpdx(license)) {
      errors.push(`Non-allowlisted license for ${key}: ${license}`);
    }
  }

  const mdFiles = allRepoFiles.filter(
    (f) => f.endsWith('.md') && (f.indexOf('/') === -1 || f.startsWith('docs/')),
  );
  const linkRe = /\]\(([^)]+)\)/g;
  for (const rel of mdFiles) {
    const text = fs.readFileSync(rel, 'utf8');
    let match;
    while ((match = linkRe.exec(text)) !== null) {
      const target = match[1].trim();
      if (
        target.startsWith('http://') ||
        target.startsWith('https://') ||
        target.startsWith('mailto:') ||
        target.startsWith('#')
      ) {
        continue;
      }
      const pathOnly = target.split('#')[0];
      if (!pathOnly) continue;
      const resolved = path.resolve(path.dirname(rel), pathOnly);
      if (!fs.existsSync(resolved)) {
        errors.push(`Broken relative link in ${rel}: ${target}`);
      }
    }
  }

  if (errors.length > 0) {
    throw new Error(
      `Clean-room & license audit failed:\n  - ${errors.join('\n  - ')}`,
    );
  }

  return `${allRepoFiles.length} repo files, ${thirdPartyCount} permissive third-party packages, 0 violations`;
});

const totalSec = ((performance.now() - suiteStartMs) / 1000).toFixed(2);
console.log(`\n======================================================================`);
console.log(`OPENWAYLINE VERIFICATION SUITE PASSED (7/7 gates in ${totalSec}s)`);
console.log(`======================================================================`);
for (const r of stageResults) {
  console.log(`  [PASS] ${r.name} (${r.elapsedSec}s) -> ${r.detail}`);
}
