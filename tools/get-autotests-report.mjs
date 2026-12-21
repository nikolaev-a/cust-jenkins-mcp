// Tool: jenkins_get_autotests_report
// Перенос Java-отчёта JenkinsErrorAggregator: по последнему билду каждой джобы стенда
// собирает статистику и группирует упавшие тесты по причине падения из лога (стек-трейс шага Cucumber).

import { cpus } from 'node:os';
import { jenkinsGet, jenkinsGetText, jenkinsGetBuffer, jenkinsUrl, folderToPath } from '../jenkins-client.mjs';

// Стенд -> папка Jenkins (как в selectStand() Java-реализации)
export const STAND_FOLDERS = {
  Servicing: '223/223-2 Servicing Tests',
  Stable: '223/223-3 Stable Tests',
  Trunk: '223/223-1 Trunk Tests',
  Integration: '223/223-6 Integration Tests',
};

const NO_ERROR_TEXT = 'Ошибка не найдена';

// Скриншоты упавших тестов лежат в артефактах билда (вложения Cucumber-отчёта): embedded0.png, embedded1.png…
// Последний по номеру — полный скриншот на момент падения. У успешных тестов их, как правило, нет.
const SCREENSHOT_NAME = /^embedded(\d+)\.png$/;
// По умолчанию (maxScreenshots не задан) прикладываем по одному скриншоту на КАЖДУЮ группу ошибок:
// одна общая ошибка -> 1 скриншот, N разных ошибок -> N скриншотов. Ограничить можно через maxScreenshots.
const MAX_SCREENSHOT_BYTES = 3 * 1024 * 1024; // больше одного файла не тянем
// Защита от переполнения контекста: ограничиваем не число скриншотов, а суммарный размер base64.
// Группы сверх бюджета остаются в отчёте со ссылкой и явной пометкой, почему картинка не приложена.
const TOTAL_SCREENSHOT_BASE64_BYTES = 24 * 1024 * 1024;

// LogErrorExtractor
const ERROR_PATTERNS = [
  'Exception',
  'Element should',
  '[ОШИБКА]:',
  'Не удалось создать сессию драйвера',
  'Could not connect',
  '(checkContractStatus) Некорректный статус договора:',
  'ERROR',
];

const EXCLUSION_PATTERNS = [
  'ERROR: Failed to launch',
  'KubernetesClientTimeoutException',
  'ERROR Log4j2',
  '[ОШИБКА]: искомое значение задублировано в колонке [Тема]',
  '[ОШИБКА]: результаты поиска содержат более одного уведомления',
  '[ОШИБКА]: запись о действии [Публикация процедуры] в диалоговом окне [История]',
  '[ОШИБКА]: записи в диалоговом окне [История] отсутствуют',
  '[ОШИБКА]: заголовок содержит не корректное значение',
  '[ОШИБКА]: SHA1 Hash не найден в ответе',
  'Cannot contact',
  // шум, присутствующий в логах практически любого билда, причиной падения не является:
  'BiDiException', // Selenide не смог собрать логи браузера через BiDi
  'getUserId()', // NPE pipeline'а при отправке письма (stage Send Email)
  '[ОШИБКА]: окно браузера не было максимизировано', // служебное сообщение о настройке браузера, не причина падения
];

// ConfigurableErrorProcessor (порядок важен: берётся первое совпадение)
const ERROR_MESSAGES = [
  ['ERROR: Failed to launch', 'Не удалось запустить агента'],
  ['Could not connect', 'Сбой работы контейнера (Could not connect...)'],
  [
    'AssertionError: [ОШИБКА]: загруженный файл [',
    'Не удалось загрузить файл, архив или файл отсутствует в архиве',
  ],
];

// Упавший шаг Cucumber печатает в консоль стек-трейс исключения (между шагами сценария):
//       java.lang.AssertionError: [ОШИБКА]: сообщение
//	at ru.PageObjects.Customer.SomePage.method(SomePage.java:560)
//	at ✽.'Заказчик' переходит по ссылке "..." для лота "1"(file:src/test/resources/features/X.feature:640)
// Именно он говорит, что реально упало, поэтому ищем его раньше любых «подозрительных» строк лога.
const STEP_FRAME = /^\s*at ✽\.(.*)\(file:([^)]*)\)\s*$/;
const STACK_FRAME = /^\s*at\s/;
const PROJECT_FRAME = /^\s*at (ru\.\S+)/;
const EXCEPTION_HEADER = /^\s*[\w.$]+(?:Exception|Error)\b/;

/**
 * Причина падения из стек-трейса упавшего шага: { message, step, location } или null,
 * если трейса в логе нет (агент не запустился, билд прерван и т.п.).
 */
export function extractFailure(logs) {
  const lines = logs.split('\n');
  const stepIdx = lines.findIndex((l) => STEP_FRAME.test(l));
  if (stepIdx === -1) return null;

  // поднимаемся по кадрам стека до первого из них
  let firstFrame = stepIdx;
  while (firstFrame > 0 && STACK_FRAME.test(lines[firstFrame - 1])) firstFrame--;

  // заголовок исключения; сообщение может занимать несколько строк (AssertJ и др.)
  let headerIdx = firstFrame - 1;
  for (let i = firstFrame - 1; i >= Math.max(0, firstFrame - 10); i--) {
    if (EXCEPTION_HEADER.test(lines[i])) {
      headerIdx = i;
      break;
    }
  }
  if (headerIdx < 0) return null;
  const message = lines.slice(headerIdx, firstFrame).map((l) => l.trim()).filter(Boolean).join(' ').slice(0, 300);

  const [, step, file] = lines[stepIdx].match(STEP_FRAME);
  const projectFrame = lines.slice(firstFrame, stepIdx).find((l) => PROJECT_FRAME.test(l));
  return {
    message,
    step: `${step.trim()} (${file.split('/').pop()})`,
    location: projectFrame?.trim().replace(/^at /, '') ?? null,
  };
}

/** Первая строка лога, содержащая паттерн ошибки и не содержащая исключений; иначе null. */
export function extractFirstError(logs) {
  const line = logs
      .split('\n')
      .find((l) => ERROR_PATTERNS.some((p) => l.includes(p)) && !EXCLUSION_PATTERNS.some((p) => l.includes(p)));
  return line ?? null;
}

/** Заменяет известные ошибки понятным текстом; null -> «Ошибка не найдена». */
export function processError(error) {
  if (error == null) return NO_ERROR_TEXT;
  const known = ERROR_MESSAGES.find(([pattern]) => error.includes(pattern));
  return known ? known[1] : error;
}

/** Путь последнего скриншота билда (embeddedN.png с наибольшим N, относительно artifact/) или null. */
export function pickScreenshot(artifacts = []) {
  let best = null;
  for (const a of artifacts) {
    const m = SCREENSHOT_NAME.exec(a.fileName ?? '');
    if (m && (best === null || Number(m[1]) > best.n)) best = { n: Number(m[1]), path: a.relativePath ?? a.fileName };
  }
  return best?.path ?? null;
}

// JobProcessor.call(): статус последнего билда + ошибка из лога для всех, кроме SUCCESS.
// Любая ошибка обработки одной джобы не валит отчёт: джоба получает статус ERROR.
async function processJob({ name, displayName }, folderPath) {
  const jobPath = `${folderPath}/job/${encodeURIComponent(name)}`;
  try {
    const lastBuild = await jenkinsGet(`${jobPath}/lastBuild/api/json`, { tree: 'number,result,artifacts[fileName,relativePath]' });
    if (lastBuild == null) return { name, displayName, status: 'UNKNOWN', buildNumber: 0, error: null };

    // asInt()/asText("UNKNOWN") в Java: отсутствующее/null значение -> 0 / "UNKNOWN"
    // (result == null у билда, который ещё выполняется)
    const buildNumber = lastBuild.number ?? 0;
    const status = lastBuild.result ?? 'UNKNOWN';

    let error = null;
    let failure = null; // шаг и место падения, если в логе есть стек-трейс
    let heuristic = false; // true: причина подобрана по строке лога, а не по стек-трейсу
    if (status !== 'SUCCESS') {
      const logs = await jenkinsGetText(`${jobPath}/${buildNumber}/consoleText`);
      failure = extractFailure(logs);
      heuristic = failure === null;
      error = processError(failure ? failure.message : extractFirstError(logs));
    }
    const screenshot = status === 'SUCCESS' ? null : pickScreenshot(lastBuild.artifacts);
    return { name, displayName, status, buildNumber, error, failure, heuristic, screenshot };
  } catch (e) {
    return { name, displayName, status: 'ERROR', buildNumber: 0, error: null, problem: e.message };
  }
}

// Пул фиксированного размера (аналог newFixedThreadPool); fn не должна бросать исключения.
async function mapPool(items, limit, fn) {
  const results = new Array(items.length);
  let next = 0;
  const worker = async () => {
    while (next < items.length) {
      const i = next++;
      results[i] = await fn(items[i]);
    }
  };
  await Promise.all(Array.from({ length: limit }, worker));
  return results;
}

const pct = (part, total) => Math.floor((part * 100) / total); // целочисленное деление, как в Java
const pad = (n) => String(n).padStart(2, '0');
const formatDate = (d) => `${pad(d.getDate())}.${pad(d.getMonth() + 1)}.${d.getFullYear()}`;

const HEURISTIC_NOTE =
    '⚠ Стек-трейс теста в логе не найден: текст ошибки подобран по эвристике (первая подходящая строка лога) ' +
    'и может не быть причиной падения. Для точного вывода нужен сам лог билда.';

// Шаг сценария и место в коде, на которых упал тест (из стек-трейса)
function failureLines(jobs) {
  const withFailure = jobs.filter((j) => j.failure);
  if (jobs.length === 1) {
    const f = jobs[0].failure;
    return f ? [`Шаг: ${f.step}`, ...(f.location ? [`Место: ${f.location}`] : [])] : [];
  }
  return withFailure.map((j) => `Шаг (${j.title}): ${j.failure.step}`);
}

// printResults(): та же структура и тексты, что в консольном выводе Java
function renderReport({ stand, results, folderPath }) {
  const total = results.length;
  let success = 0;
  let failed = 0;
  let other = 0;
  const groups = new Map(); // текст ошибки -> [{ title, url }]
  const addToGroup = (r) => {
    const key = r.error ?? NO_ERROR_TEXT;
    if (!groups.has(key)) groups.set(key, []);
    const buildPath = `${folderPath}/job/${encodeURIComponent(r.name)}/${r.buildNumber}`;
    const screenshotPath = r.screenshot
        ? `${buildPath}/artifact/${r.screenshot.split('/').map(encodeURIComponent).join('/')}`
        : null;
    groups.get(key).push({
      title: `${r.displayName}#${r.buildNumber}`,
      failure: r.failure,
      heuristic: r.heuristic,
      url: jenkinsUrl(`${buildPath}/`),
      screenshotPath,
      screenshotUrl: screenshotPath && jenkinsUrl(screenshotPath),
    });
  };

  for (const r of results) {
    if (r.status === 'SUCCESS') {
      success++;
    } else if (r.status === 'FAILURE') {
      failed++;
      if (r.error != null) addToGroup(r);
    } else {
      other++;
      addToGroup(r); // в Java здесь null-ключ приводил к NPE; такие джобы идут в «Ошибка не найдена»
    }
  }

  const lines = [
    '=== Общая статистика ===',
    '',
    `Всего тестов: ${total}`,
    `Успешных: ${success} (${pct(success, total)}%)`,
    `Упавших: ${failed} (${pct(failed, total)}%)`,
    `Других статусов: ${other} (${pct(other, total)}%)`,
    '',
    '=== Группировка упавших тестов по ошибкам ===',
    `Всего групп ошибок: ${groups.size}`,
    '',
    '=== Отчет по шаблону 223 ===',
    `Разбор и анализ автотестов на ${stand} [${formatDate(new Date())}] `,
    `из ${total} тестов `,
    `${failed + other} упало `,
    `${success} прошло успешно `,
    '-------------------------------------------------------------------',
  ];

  const shots = []; // по одному скриншоту на группу ошибок: их увидит модель
  for (const [error, jobs] of groups) {
    if (jobs.length !== 1) {
      // группа из нескольких тестов: у каждого теста своя ссылка на билд
      lines.push(...jobs.map((j) => `${j.title} — ${j.url}`));
    } else {
      lines.push(jobs[0].title, jobs[0].url);
    }
    lines.push('❌', `Ошибка: ${error}`, ...failureLines(jobs));
    // скриншот последнего теста группы, у которого он есть (в отчёте только ссылка)
    const shot = jobs.findLast((j) => j.screenshotUrl);
    lines.push(shot ? `Скриншот${jobs.length > 1 ? ` (${shot.title})` : ''}: ${shot.screenshotUrl}` : 'Скриншот: нет');
    if (shot) shots.push({ error, title: shot.title, url: shot.screenshotUrl, path: shot.screenshotPath, size: jobs.length });
    if (jobs.some((j) => j.heuristic)) lines.push(HEURISTIC_NOTE);
    lines.push(`Количество тестов: ${jobs.length}`, '');
  }

  // Джобы, которые не удалось обработать, не должны маскироваться под «обычные» статусы
  const problems = results.filter((r) => r.problem);
  if (problems.length) {
    lines.push(
        `=== ВНИМАНИЕ: данные неполные, не удалось обработать джоб: ${problems.length} (учтены как «Других статусов») ===`,
        ...problems.map((r) => `${r.displayName} (${r.name}): ${r.problem}`),
        '',
    );
  }
  // самые многочисленные группы первыми: если картинок приложим меньше, чем групп, важнее они
  return { text: lines.join('\n'), shots: shots.sort((a, b) => b.size - a.size) };
}

// Скачивает скриншот для модели. Сбой (403, таймаут, слишком большой файл) не валит отчёт: он попадёт в примечание.
async function loadScreenshot(shot) {
  try {
    const bytes = await jenkinsGetBuffer(shot.path);
    if (bytes.length > MAX_SCREENSHOT_BYTES) throw new Error(`файл ${toMb(bytes.length)} МБ больше лимита ${toMb(MAX_SCREENSHOT_BYTES)} МБ`);
    return { shot, data: bytes.toString('base64') };
  } catch (e) {
    return { shot, problem: e.message };
  }
}

const toMb = (bytes) => (bytes / 1024 / 1024).toFixed(2);

const truncate = (s, n) => (s.length > n ? `${s.slice(0, n)}…` : s);

export default {
  name: 'jenkins_get_autotests_report',
  description:
      'Формирует отчёт по результатам прогона автотестов 223 на выбранном стенде Jenkins: ' +
      'статистика (всего/успешных/упавших/других статусов) и группировка упавших тестов по причине падения ' +
      'из лога последнего билда каждой джобы, в формате шаблона «Разбор и анализ автотестов». ' +
      'Причина — исключение из стек-трейса упавшего шага Cucumber, плюс «Шаг» сценария и «Место» в коде. ' +
      'Если стек-трейса в логе нет, причина подбирается по строке лога и помечается ⚠ как неточная. ' +
      'К ответу приложены скриншоты упавших тестов: по одному на КАЖДУЮ группу ошибок ' +
      '(одна общая ошибка — один скриншот; N разных ошибок — N скриншотов), самые многочисленные группы первыми. ' +
      'Ссылка на скриншот есть и в тексте отчёта. Сопоставляй причину из лога со скриншотом: на экране может быть ошибка, ' +
      'которая и является причиной (например, «не найден элемент» — следствие). ' +
      'Выводы о причинах делай по тексту отчёта (Ошибка/Шаг/Место) и скриншоту, не по догадкам об окружении; ' +
      'если скриншота нет или он не загрузился, не придумывай его содержимое. ' +
      'Вызывай, когда нужен разбор прогона автотестов целиком. Для простого списка упавших джоб используй jenkins_get_failed_jobs.',
  inputSchema: {
    type: 'object',
    properties: {
      stand: {
        type: 'string',
        enum: Object.keys(STAND_FOLDERS),
        default: 'Stable',
        description: 'Стенд, по которому строится отчёт. По умолчанию Stable',
      },
      maxScreenshots: {
        type: 'integer',
        maximum: 40,
        minimum: 0,
        description:
            'Ограничение числа скриншотов (по одному на группу ошибок, начиная с самых многочисленных). ' +
            'Не задано — прикладываются скриншоты ВСЕХ групп ошибок в пределах суммарного размера: ' +
            '0 — только ссылки, без картинок',
      },
    },
  },

  async handler({ stand = 'Stable', maxScreenshots } = {}) {
    const folder = STAND_FOLDERS[stand];
    if (!folder) throw new Error(`Неизвестное значение: ${stand}`);
    const folderPath = folderToPath(folder);

    // 1. Все джобы стенда с displayName
    const { jobs = [] } = await jenkinsGet(`${folderPath}/api/json`, { tree: 'jobs[name,displayName]' });
    if (jobs.length === 0) throw new Error(`В папке "${folder}" нет джоб`);

    // 2. Параллельная обработка (размер пула как в Java: число ядер * 2, но не больше числа джоб)
    const poolSize = Math.min(jobs.length, (cpus().length || 1) * 2);
    const results = await mapPool(jobs, poolSize, (job) => processJob(job, folderPath));

    // 3. Итоговый отчёт
    const { text, shots } = renderReport({ stand, results, folderPath });

    // 4. Скриншоты для анализа моделью (в тексте отчёта только ссылки)
    // Ограничение — по суммарному размеру base64, а не по количеству групп:
    // так при 7 группах уйдут все 7, а при аномально тяжёлых файлах ответ не разорвёт транспорт.
    const requested = maxScreenshots == null ? NaN : Number(maxScreenshots);
    const limit = Number.isFinite(requested) ? Math.max(0, Math.floor(requested)) : shots.length;
    if (limit === 0 || shots.length === 0) return text;

    const downloaded = await Promise.all(shots.slice(0, limit).map(loadScreenshot));
    const loaded = [];
    let totalBase64 = 0;
    for (const item of downloaded) {
      if (item.data) {
        if (totalBase64 + item.data.length > TOTAL_SCREENSHOT_BASE64_BYTES) {
          loaded.push({
            shot: item.shot,
            problem:
                `пропущен: ${toMb(item.data.length)} МБ (base64) не помещается в остаток ` +
                `${toMb(TOTAL_SCREENSHOT_BASE64_BYTES - totalBase64)} МБ из ${toMb(TOTAL_SCREENSHOT_BASE64_BYTES)} МБ`,
          });
          continue;
        }
        totalBase64 += item.data.length;
      }
      loaded.push(item);
    }
    const failed = loaded.filter((l) => l.problem);
    const note = failed.length
        ? `\n=== Скриншоты, которые не удалось загрузить: ${failed.length} (ссылки выше) ===\n` +
        failed.map((l) => `${l.shot.title}: ${l.problem}`).join('\n') + '\n'
        : '';
    const images = loaded.filter((l) => l.data);
    if (images.length === 0) return text + note;

    return {
      content: [
        { type: 'text', text: text + note },
        ...images.flatMap(({ shot, data }) => [
          {
            type: 'text',
            text:
                `Скриншот упавшего теста ${shot.title} (группа ошибки: «${truncate(shot.error, 100)}»). ` +
                'Сравни с логом: ошибка на экране может быть причиной, а ошибка поиска элемента — следствием.',
          },
          { type: 'image', data, mimeType: 'image/png' },
        ]),
      ],
    };
  },
};
