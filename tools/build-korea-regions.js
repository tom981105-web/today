#!/usr/bin/env node

/*
  Build assets/korea_regions.json from official administrative-region CSV files.

  Developer notes:
  - 전국 법정동/행정동 원본 데이터는 행정안전부 행정표준코드 또는 공공데이터포털에서 받아야 합니다.
  - 읍면동 중심 좌표는 브이월드 SHP/GeoJSON 또는 신뢰 가능한 지오코딩으로 생성해야 합니다.
  - 최종 assets/korea_regions.json만 같은 구조로 교체하면 index.html 코드 수정 없이 전국 지역이 작동합니다.
  - API 서비스키가 필요한 원천 데이터 수집 로직은 이 정적 웹앱에 넣지 마세요.
*/

const fs = require("fs");
const path = require("path");

const ROOT = path.resolve(__dirname, "..");
const DEFAULT_RAW = path.join(ROOT, "data", "regions_raw.csv");
const DEFAULT_CENTROIDS = path.join(ROOT, "data", "region_centroids.csv");
const DEFAULT_OUTPUT = path.join(ROOT, "assets", "korea_regions.json");
const DEFAULT_WARNINGS = path.join(ROOT, "assets", "warnings_missing_coords.json");

const collator = new Intl.Collator("ko-KR", {
  numeric: true,
  sensitivity: "base"
});

const args = parseArgs(process.argv.slice(2));
const rawPath = path.resolve(ROOT, args.raw || DEFAULT_RAW);
const centroidPath = path.resolve(ROOT, args.centroids || DEFAULT_CENTROIDS);
const outputPath = path.resolve(ROOT, args.output || DEFAULT_OUTPUT);
const warningsPath = path.resolve(ROOT, args.warnings || DEFAULT_WARNINGS);

try {
  main();
} catch (error) {
  console.error(`생성 실패: ${error.message}`);
  process.exitCode = 1;
}

function main() {
  const rawRows = readCsv(rawPath);
  const centroidRows = readCsv(centroidPath);

  assertHeaders(rawRows.headers, ["sido", "sigungu", "dong", "code"], rawPath);
  assertHeaders(centroidRows.headers, ["code", "lat", "lng"], centroidPath);

  const centroids = buildCentroidMap(centroidRows.rows);
  const regions = {};
  const missingCoords = [];
  const duplicateKeys = new Set();
  const stats = {
    deprecatedSkipped: 0,
    emptyDongSkipped: 0,
    duplicateSkipped: 0,
    missingCoords: 0
  };

  rawRows.rows.forEach((row, index) => {
    const sourceRowNumber = index + 2;
    const sido = clean(row.sido);
    const sigungu = clean(row.sigungu);
    const dong = clean(row.dong);
    const code = clean(row.code);

    if (isDeprecatedRegion(row)) {
      stats.deprecatedSkipped += 1;
      return;
    }

    if (!dong) {
      stats.emptyDongSkipped += 1;
      return;
    }

    if (!sido || !sigungu || !code) {
      missingCoords.push({
        row: sourceRowNumber,
        sido,
        sigungu,
        dong,
        code,
        reason: "sido, sigungu, code 중 비어 있는 값이 있어 좌표를 연결할 수 없습니다."
      });
      stats.missingCoords += 1;
      return;
    }

    const dedupeKey = `${sido}\u0000${sigungu}\u0000${dong}\u0000${code}`;
    if (duplicateKeys.has(dedupeKey)) {
      stats.duplicateSkipped += 1;
      return;
    }
    duplicateKeys.add(dedupeKey);

    const centroid = centroids.get(code);
    const item = { name: dong, code };

    if (centroid) {
      item.lat = centroid.lat;
      item.lng = centroid.lng;
    } else {
      missingCoords.push({
        row: sourceRowNumber,
        sido,
        sigungu,
        dong,
        code,
        reason: "region_centroids.csv에 code와 매칭되는 lat/lng가 없습니다."
      });
      stats.missingCoords += 1;
    }

    if (!regions[sido]) regions[sido] = {};
    if (!regions[sido][sigungu]) regions[sido][sigungu] = [];
    regions[sido][sigungu].push(item);
  });

  const sortedRegions = sortRegions(regions);
  const summary = countRegions(sortedRegions);

  ensureDir(path.dirname(outputPath));
  ensureDir(path.dirname(warningsPath));

  fs.writeFileSync(outputPath, `${JSON.stringify(sortedRegions, null, 2)}\n`, "utf8");
  fs.writeFileSync(
    warningsPath,
    `${JSON.stringify({
      generatedAt: new Date().toISOString(),
      source: {
        regions: relativeFromRoot(rawPath),
        centroids: relativeFromRoot(centroidPath)
      },
      count: missingCoords.length,
      rows: missingCoords
    }, null, 2)}\n`,
    "utf8"
  );

  console.log("korea_regions.json 생성 완료");
  console.log(`시/도 수: ${summary.sidoCount}`);
  console.log(`시/군/구 수: ${summary.sigunguCount}`);
  console.log(`읍/면/동 수: ${summary.dongCount}`);
  console.log(`좌표 누락 경고: ${missingCoords.length}`);
  console.log(`폐지 지역 제외: ${stats.deprecatedSkipped}`);
  console.log(`동 값 없음 제외: ${stats.emptyDongSkipped}`);
  console.log(`중복 행 제외: ${stats.duplicateSkipped}`);
  console.log(`출력: ${relativeFromRoot(outputPath)}`);
  console.log(`좌표 누락 목록: ${relativeFromRoot(warningsPath)}`);
}

function parseArgs(argv) {
  const parsed = {};
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (!arg.startsWith("--")) continue;
    const key = arg.slice(2);
    const next = argv[i + 1];
    if (!next || next.startsWith("--")) {
      parsed[key] = true;
    } else {
      parsed[key] = next;
      i += 1;
    }
  }
  return parsed;
}

function readCsv(filePath) {
  if (!fs.existsSync(filePath)) {
    throw new Error(`${relativeFromRoot(filePath)} 파일이 없습니다.`);
  }

  const text = stripBom(fs.readFileSync(filePath, "utf8"));
  const records = parseCsv(text);
  if (!records.length) {
    throw new Error(`${relativeFromRoot(filePath)} 파일이 비어 있습니다.`);
  }

  const headers = records[0].map((header) => clean(header));
  const rows = records.slice(1)
    .filter((record) => record.some((value) => clean(value)))
    .map((record) => {
      const row = {};
      headers.forEach((header, index) => {
        row[header] = record[index] ?? "";
      });
      return row;
    });

  return { headers, rows };
}

function parseCsv(text) {
  const rows = [];
  let row = [];
  let value = "";
  let quoted = false;

  for (let i = 0; i < text.length; i += 1) {
    const char = text[i];
    const next = text[i + 1];

    if (quoted) {
      if (char === "\"" && next === "\"") {
        value += "\"";
        i += 1;
      } else if (char === "\"") {
        quoted = false;
      } else {
        value += char;
      }
      continue;
    }

    if (char === "\"") {
      quoted = true;
    } else if (char === ",") {
      row.push(value);
      value = "";
    } else if (char === "\n") {
      row.push(value);
      rows.push(row);
      row = [];
      value = "";
    } else if (char !== "\r") {
      value += char;
    }
  }

  row.push(value);
  if (row.some((cell) => cell !== "") || text.endsWith(",")) {
    rows.push(row);
  }

  return rows;
}

function assertHeaders(headers, required, filePath) {
  const missing = required.filter((header) => !headers.includes(header));
  if (missing.length) {
    throw new Error(`${relativeFromRoot(filePath)}에 필수 헤더가 없습니다: ${missing.join(", ")}`);
  }
}

function buildCentroidMap(rows) {
  const map = new Map();
  rows.forEach((row) => {
    const code = clean(row.code);
    const lat = Number(clean(row.lat));
    const lng = Number(clean(row.lng));
    if (!code || !Number.isFinite(lat) || !Number.isFinite(lng)) return;
    map.set(code, { lat, lng });
  });
  return map;
}

function isDeprecatedRegion(row) {
  const statusValues = [
    row.status,
    row.status_name,
    row.상태
  ].map(normalizeFlag);

  const deprecatedValues = [
    row.deprecated,
    row.is_deprecated,
    row.deleted,
    row.is_deleted,
    row.폐지여부,
    row.폐지
  ].map(normalizeFlag);

  const useValues = [
    row.use_yn,
    row.useYn,
    row.use,
    row.사용여부
  ].map(normalizeFlag);

  return statusValues.some((value) => [
    "폐지",
    "폐지됨",
    "말소",
    "삭제",
    "deprecated",
    "deleted",
    "inactive",
    "미사용"
  ].includes(value)) ||
    deprecatedValues.some((value) => [
      "y",
      "yes",
      "true",
      "1",
      "폐지",
      "폐지됨",
      "말소",
      "삭제",
      "deprecated",
      "deleted"
    ].includes(value)) ||
    useValues.some((value) => [
      "n",
      "no",
      "false",
      "0",
      "미사용",
      "사용안함",
      "폐지"
    ].includes(value));
}

function sortRegions(regions) {
  const sorted = {};
  Object.keys(regions).sort(compareKo).forEach((sido) => {
    sorted[sido] = {};
    Object.keys(regions[sido]).sort(compareKo).forEach((sigungu) => {
      sorted[sido][sigungu] = [...regions[sido][sigungu]].sort((a, b) => {
        const byName = compareKo(a.name, b.name);
        return byName || compareKo(a.code, b.code);
      });
    });
  });
  return sorted;
}

function countRegions(regions) {
  const sidoCount = Object.keys(regions).length;
  let sigunguCount = 0;
  let dongCount = 0;

  Object.values(regions).forEach((sigunguMap) => {
    const sigunguNames = Object.keys(sigunguMap);
    sigunguCount += sigunguNames.length;
    sigunguNames.forEach((sigungu) => {
      dongCount += sigunguMap[sigungu].length;
    });
  });

  return { sidoCount, sigunguCount, dongCount };
}

function clean(value) {
  return String(value ?? "").trim();
}

function normalizeFlag(value) {
  return clean(value).toLowerCase();
}

function compareKo(a, b) {
  return collator.compare(String(a), String(b));
}

function stripBom(text) {
  return text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
}

function ensureDir(dirPath) {
  fs.mkdirSync(dirPath, { recursive: true });
}

function relativeFromRoot(filePath) {
  return path.relative(ROOT, filePath).replace(/\\/g, "/");
}
