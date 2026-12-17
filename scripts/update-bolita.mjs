#!/usr/bin/env node
/**
 * Actualizador automático de tiros de La Bolita (Florida Lottery Pick 3 + Pick 4)
 * para el repositorio `anonimouscubacon-gif/Hermes-config` (`bolita.json`).
 *
 * Reglas de conversión (La Bolita cubana desde Florida Lottery):
 *   - Pick 3 (XYZ)  -> centena = X (1er dígito), fijo = YZ (últimos 2 dígitos)
 *   - Pick 4 (ABCD) -> corr1   = AB (primeros 2 dígitos), corr2 = CD (últimos 2 dígitos)
 *
 * Nota técnica sobre fuentes verificadas desde la nube (GitHub Actions):
 *   1. `floridalottery.com/games/draw-games/pick-3` y `pick-4` sirven un shell SPA (Vue)
 *      sin los números en el HTML inicial.
 *   2. `floridalottery.com/exptkt/p3.htm` y `p4.htm` quedaron congelados en agosto de 2025.
 *   3. El backend interno Azure APIM de Florida Lottery responde HTTP 401 ("Missing header")
 *      ante peticiones automatizadas desde servidores cloud.
 *   Por ello se utilizan dos fuentes públicas SSR estables (HTTP 200 sin bloqueo ni CAPTCHA),
 *   verificadas dígito a dígito entre sí:
 *     - Fuente primaria:  LotteryUSA (`lotteryusa.com/florida/...`)
 *     - Fuente respaldo:  Lottery.net (`lottery.net/florida/...`)
 *
 * Nunca modifica `config.json`; únicamente escribe `bolita.json` cuando detecta un sorteo nuevo.
 */

import fs from 'node:fs/promises';
import path from 'node:path';
import {fileURLToPath} from 'node:url';

const MONTHS_EN = {
  jan: 1,
  january: 1,
  feb: 2,
  february: 2,
  mar: 3,
  march: 3,
  apr: 4,
  april: 4,
  may: 5,
  jun: 6,
  june: 6,
  jul: 7,
  july: 7,
  aug: 8,
  august: 8,
  sep: 9,
  sept: 9,
  september: 9,
  oct: 10,
  october: 10,
  nov: 11,
  november: 11,
  dec: 12,
  december: 12,
};

const MONTHS_ES_SHORT = [
  '',
  'Ene',
  'Feb',
  'Mar',
  'Abr',
  'May',
  'Jun',
  'Jul',
  'Ago',
  'Sep',
  'Oct',
  'Nov',
  'Dic',
];

const USER_AGENT =
  'Mozilla/5.0 (compatible; HermesConfigBolitaUpdater/1.0; +https://github.com/anonimouscubacon-gif/Hermes-config)';

const SOURCES = {
  lotteryusa: {
    name: 'lotteryusa',
    tarde: {
      hora: '1:30 PM',
      pick3Url: 'https://www.lotteryusa.com/florida/midday-pick-3/',
      pick4Url: 'https://www.lotteryusa.com/florida/midday-pick-4/',
    },
    noche: {
      hora: '9:45 PM',
      pick3Url: 'https://www.lotteryusa.com/florida/pick-3/',
      pick4Url: 'https://www.lotteryusa.com/florida/pick-4/',
    },
    parser: parseLotteryUsaRows,
  },
  lotterynet: {
    name: 'lotterynet',
    tarde: {
      hora: '1:30 PM',
      pick3Url: 'https://www.lottery.net/florida/pick-3-midday/numbers',
      pick4Url: 'https://www.lottery.net/florida/pick-4-midday/numbers',
    },
    noche: {
      hora: '9:45 PM',
      pick3Url: 'https://www.lottery.net/florida/pick-3-evening/numbers',
      pick4Url: 'https://www.lottery.net/florida/pick-4-evening/numbers',
    },
    parser: parseLotteryNetRows,
  },
};

/**
 * Convierte textos como "Dec 16, 2026" o "December 16, 2026" o "2026-12-16"
 * a `{ isoDate: "2026-12-16", fechaEs: "16 Dic 2026" }`.
 */
export function parseEnglishOrIsoDate(rawText) {
  if (!rawText || typeof rawText !== 'string') {
    return null;
  }
  const clean = rawText.replace(/\s+/g, ' ').trim();

  const isoMatch = clean.match(/\b(\d{4})-(\d{2})-(\d{2})\b/);
  if (isoMatch) {
    const year = Number(isoMatch[1]);
    const month = Number(isoMatch[2]);
    const day = Number(isoMatch[3]);
    if (month >= 1 && month <= 12 && day >= 1 && day <= 31) {
      return {
        isoDate: `${String(year)}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`,
        fechaEs: `${day} ${MONTHS_ES_SHORT[month]} ${year}`,
      };
    }
  }

  const enMatch = clean.match(/\b([A-Za-z]{3,9})\.?\s+(\d{1,2}),?\s+(\d{4})\b/);
  if (enMatch) {
    const month = MONTHS_EN[enMatch[1].toLowerCase()];
    const day = Number(enMatch[2]);
    const year = Number(enMatch[3]);
    if (month && day >= 1 && day <= 31) {
      return {
        isoDate: `${String(year)}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`,
        fechaEs: `${day} ${MONTHS_ES_SHORT[month]} ${year}`,
      };
    }
  }

  return null;
}

/**
 * Aplica la regla oficial de La Bolita a los dígitos de Pick 3 y Pick 4:
 *   Pick 3: [d1, d2, d3] -> centena = d1, fijo = d2+d3
 *   Pick 4: [e1, e2, e3, e4] -> corr1 = e1+e2, corr2 = e3+e4
 */
export function splitBolitaDigits(pick3Digits, pick4Digits) {
  if (
    !Array.isArray(pick3Digits) ||
    pick3Digits.length !== 3 ||
    !pick3Digits.every(d => /^\d$/.test(String(d)))
  ) {
    throw new Error(
      `Pick 3 inválido (se esperaban 3 dígitos): ${JSON.stringify(pick3Digits)}`,
    );
  }
  if (
    !Array.isArray(pick4Digits) ||
    pick4Digits.length !== 4 ||
    !pick4Digits.every(d => /^\d$/.test(String(d)))
  ) {
    throw new Error(
      `Pick 4 inválido (se esperaban 4 dígitos): ${JSON.stringify(pick4Digits)}`,
    );
  }

  return {
    centena: String(pick3Digits[0]),
    fijo: `${pick3Digits[1]}${pick3Digits[2]}`,
    corr1: `${pick4Digits[0]}${pick4Digits[1]}`,
    corr2: `${pick4Digits[2]}${pick4Digits[3]}`,
  };
}

/**
 * Extrae las últimas filas de resultados desde el HTML SSR de LotteryUSA.
 * Excluye automáticamente el dígito Fireball (`<span class="c-ball c-ball--fire ...">`).
 */
export function parseLotteryUsaRows(html, expectedDigits) {
  if (typeof html !== 'string' || !html) {
    return [];
  }
  const tbodyMatch = html.match(
    /<tbody[^>]*id=["']js-state-results-table["'][^>]*>([\s\S]*?)<\/tbody>/i,
  );
  const scope = tbodyMatch ? tbodyMatch[1] : html;
  const rowRegex = /<tr[^>]*c-draw-card[^>]*>([\s\S]*?)<\/tr>/gi;
  const results = [];

  let rowMatch;
  while ((rowMatch = rowRegex.exec(scope)) !== null && results.length < 6) {
    const rowHtml = rowMatch[1];
    const dateSubMatch =
      rowHtml.match(
        /<span[^>]*c-draw-card__draw-date-sub[^>]*>([\s\S]*?)<\/span>/i,
      ) || rowHtml.match(/<time[^>]*datetime=["']([^"']+)["']/i);

    const rawDate = dateSubMatch
      ? dateSubMatch[1].replace(/<[^>]+>/g, ' ').trim()
      : '';
    const parsedDate = parseEnglishOrIsoDate(rawDate);
    if (!parsedDate) {
      continue;
    }

    // Solo `<li class="c-ball ...">D</li>` (Fireball está en `<li class="c-result__bonus"><span class="c-ball--fire">`)
    const ballRegex =
      /<li[^>]*class=["'][^"']*\bc-ball\b(?![^"']*fire)[^"']*["'][^>]*>\s*(\d)\s*<\/li>/gi;
    const digits = [];
    let ballMatch;
    while ((ballMatch = ballRegex.exec(rowHtml)) !== null) {
      digits.push(ballMatch[1]);
    }

    if (digits.length === expectedDigits) {
      results.push({
        isoDate: parsedDate.isoDate,
        fechaEs: parsedDate.fechaEs,
        digits,
      });
    }
  }

  return results;
}

/**
 * Extrae las últimas filas de resultados desde el HTML SSR de Lottery.net (fuente de respaldo).
 * Excluye automáticamente la bola `fireball`.
 */
export function parseLotteryNetRows(html, expectedDigits) {
  if (typeof html !== 'string' || !html) {
    return [];
  }
  const rowRegex = /<tr[^>]*>([\s\S]*?)<\/tr>/gi;
  const results = [];

  let rowMatch;
  while ((rowMatch = rowRegex.exec(html)) !== null && results.length < 6) {
    const rowHtml = rowMatch[1];
    if (!/class=["'][^"']*balls[^"']*["']/i.test(rowHtml)) {
      continue;
    }

    const textOnly = rowHtml.replace(/<[^>]+>/g, ' ');
    const parsedDate = parseEnglishOrIsoDate(textOnly);
    if (!parsedDate) {
      continue;
    }

    const ulMatch = rowHtml.match(
      /<ul[^>]*class=["'][^"']*balls[^"']*["'][^>]*>([\s\S]*?)<\/ul>/i,
    );
    if (!ulMatch) {
      continue;
    }

    const liRegex = /<li([^>]*)>\s*(\d)\s*<\/li>/gi;
    const digits = [];
    let liMatch;
    while ((liMatch = liRegex.exec(ulMatch[1])) !== null) {
      const attrs = liMatch[1] || '';
      if (/fireball|bonus/i.test(attrs)) {
        continue;
      }
      digits.push(liMatch[2]);
    }

    if (digits.length === expectedDigits) {
      results.push({
        isoDate: parsedDate.isoDate,
        fechaEs: parsedDate.fechaEs,
        digits,
      });
    }
  }

  return results;
}

/**
 * Empareja Pick 3 y Pick 4 garantizando que ambos correspondan exactamente a la misma fecha
 * (evita mezclar Pick 3 de hoy con Pick 4 de ayer si un sorteo tarda unos minutos más en publicarse).
 */
export function matchSameDateDraw(pick3Rows, pick4Rows, hora) {
  for (const p3 of pick3Rows) {
    const p4 = pick4Rows.find(item => item.isoDate === p3.isoDate);
    if (p4) {
      const nums = splitBolitaDigits(p3.digits, p4.digits);
      return {
        isoDate: p3.isoDate,
        draw: {
          fecha: p3.fechaEs,
          hora,
          ...nums,
        },
      };
    }
  }
  return null;
}

async function fetchHtml(url, timeoutMs = 15000) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await fetch(url, {
      method: 'GET',
      headers: {
        'User-Agent': USER_AGENT,
        Accept: 'text/html,application/xhtml+xml',
        'Cache-Control': 'no-cache',
      },
      signal: controller.signal,
    });
    if (!response.ok) {
      throw new Error(`HTTP ${response.status} al consultar ${url}`);
    }
    return await response.text();
  } finally {
    clearTimeout(timer);
  }
}

async function fetchSessionFromSource(sourceConfig, sessionKey) {
  const sessionCfg = sourceConfig[sessionKey];
  const [pick3Html, pick4Html] = await Promise.all([
    fetchHtml(sessionCfg.pick3Url),
    fetchHtml(sessionCfg.pick4Url),
  ]);

  const pick3Rows = sourceConfig.parser(pick3Html, 3);
  const pick4Rows = sourceConfig.parser(pick4Html, 4);

  if (pick3Rows.length === 0 || pick4Rows.length === 0) {
    throw new Error(
      `[${sourceConfig.name}/${sessionKey}] No se encontraron filas válidas (p3=${pick3Rows.length}, p4=${pick4Rows.length}).`,
    );
  }

  const matched = matchSameDateDraw(pick3Rows, pick4Rows, sessionCfg.hora);
  if (!matched) {
    throw new Error(
      `[${sourceConfig.name}/${sessionKey}] Las fechas de Pick 3 (${pick3Rows[0]?.isoDate}) y Pick 4 (${pick4Rows[0]?.isoDate}) aún no coinciden.`,
    );
  }

  return {
    source: sourceConfig.name,
    isoDate: matched.isoDate,
    draw: matched.draw,
  };
}

async function fetchBestSession(sessionKey) {
  const candidates = [];
  const errors = [];

  for (const key of ['lotteryusa', 'lotterynet']) {
    try {
      const result = await fetchSessionFromSource(SOURCES[key], sessionKey);
      candidates.push(result);
      // Si la fuente primaria respondió con éxito, verificamos también la secundaria
      // solo si la primaria tuviera fecha atrasada o fallara; para rapidez y menor carga,
      // consultamos la secundaria si la primaria falla o para desempatar la fecha más reciente.
    } catch (err) {
      errors.push(err instanceof Error ? err.message : String(err));
    }
  }

  if (candidates.length === 0) {
    throw new Error(
      `Fallaron todas las fuentes para "${sessionKey}": ${errors.join(' | ')}`,
    );
  }

  // Elegir siempre la fecha ISO más reciente entre las fuentes disponibles
  candidates.sort((a, b) => b.isoDate.localeCompare(a.isoDate));
  return candidates[0];
}

function isSameDraw(a, b) {
  if (!a || !b) {
    return false;
  }
  return (
    a.fecha === b.fecha &&
    a.hora === b.hora &&
    a.centena === b.centena &&
    a.fijo === b.fijo &&
    a.corr1 === b.corr1 &&
    a.corr2 === b.corr2
  );
}

export function hasBolitaChanged(previousPayload, nextPayload) {
  if (!previousPayload || typeof previousPayload !== 'object') {
    return true;
  }
  return (
    !isSameDraw(previousPayload.tarde, nextPayload.tarde) ||
    !isSameDraw(previousPayload.noche, nextPayload.noche)
  );
}

async function readExistingBolita(filePath) {
  try {
    const raw = await fs.readFile(filePath, 'utf8');
    return JSON.parse(raw);
  } catch {
    return null;
  }
}

export async function runUpdateBolita(options = {}) {
  const scriptDir = path.dirname(fileURLToPath(import.meta.url));
  const defaultOutPath = path.resolve(scriptDir, '..', 'bolita.json');
  const outPath = options.outPath
    ? path.resolve(options.outPath)
    : defaultOutPath;
  const forceWrite = Boolean(options.force);

  const existing = await readExistingBolita(outPath);

  let tardeResult = null;
  let nocheResult = null;

  try {
    tardeResult = await fetchBestSession('tarde');
  } catch (err) {
    console.warn(
      `[WARN] No se pudo actualizar Tarde: ${err instanceof Error ? err.message : String(err)}`,
    );
  }

  try {
    nocheResult = await fetchBestSession('noche');
  } catch (err) {
    console.warn(
      `[WARN] No se pudo actualizar Noche: ${err instanceof Error ? err.message : String(err)}`,
    );
  }

  if (!tardeResult && !nocheResult) {
    throw new Error(
      'No se pudo obtener ningún sorteo válido (ni Tarde ni Noche).',
    );
  }

  const nextTarde = tardeResult?.draw ?? existing?.tarde ?? null;
  const nextNoche = nocheResult?.draw ?? existing?.noche ?? null;

  const candidatePayload = {
    updatedAt: new Date().toISOString(),
    source:
      tardeResult?.source === nocheResult?.source
        ? tardeResult?.source || nocheResult?.source
        : [tardeResult?.source, nocheResult?.source].filter(Boolean).join('+'),
    tarde: nextTarde,
    noche: nextNoche,
  };

  const changed = hasBolitaChanged(existing, candidatePayload);
  if (!changed && !forceWrite) {
    console.log(
      '[OK] Sin sorteos nuevos respecto a bolita.json actual; no se modifica el archivo.',
    );
    return {changed: false, outPath, payload: existing};
  }

  await fs.mkdir(path.dirname(outPath), {recursive: true});
  await fs.writeFile(
    outPath,
    `${JSON.stringify(candidatePayload, null, 2)}\n`,
    'utf8',
  );
  console.log(`[OK] bolita.json actualizado en ${outPath}`);
  console.log(
    `     Tarde: ${nextTarde ? `${nextTarde.fecha} (${nextTarde.centena}-${nextTarde.fijo} / ${nextTarde.corr1}-${nextTarde.corr2})` : 'N/D'}`,
  );
  console.log(
    `     Noche: ${nextNoche ? `${nextNoche.fecha} (${nextNoche.centena}-${nextNoche.fijo} / ${nextNoche.corr1}-${nextNoche.corr2})` : 'N/D'}`,
  );

  return {changed: true, outPath, payload: candidatePayload};
}

// Ejecución directa por CLI
const isCliEntry =
  process.argv[1] &&
  path.resolve(process.argv[1]) ===
    path.resolve(fileURLToPath(import.meta.url));

if (isCliEntry) {
  const args = process.argv.slice(2);
  const outIdx = args.indexOf('--out');
  const outPath = outIdx >= 0 ? args[outIdx + 1] : undefined;
  const force = args.includes('--force');

  runUpdateBolita({outPath, force}).catch(err => {
    console.error(
      '[ERROR] Falló la actualización de bolita.json:',
      err instanceof Error ? err.message : err,
    );
    process.exitCode = 1;
  });
}
